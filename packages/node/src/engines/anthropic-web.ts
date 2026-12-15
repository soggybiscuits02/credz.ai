/**
 * Engine A (Anthropic variant) — Claude Pro web session.
 *
 * Flow:
 *   1. GET  /api/organizations                              (session auth, org uuid)
 *   2. POST /api/organizations/{org}/chat_conversations      (create conversation)
 *   3. POST /api/organizations/{org}/chat_conversations/{id}/completion
 *        SSE: event: content_block_delta → { delta: { text } }
 *   4. DELETE conversation (ephemeral garbage collection)
 */
import { createParser } from 'eventsource-parser';
import { countTokens, type TaskPayload } from '@credz/shared';
import {
  EngineError,
  classifyHttpError,
  parseRetryAfterMs,
  readLines,
  type Engine,
  type EngineContext,
  type EngineEvents,
  type EngineMeta,
  type EngineOutcome,
} from './types.js';

interface AnthropicWebCredentials {
  sessionToken?: string;
  baseUrl?: string;
  orgId?: string;
}

export function makeAnthropicWebEngine(ctx: EngineContext): Engine {
  return {
    mode: 'SESSION_PROXY',
    async execute(task: TaskPayload, events: EngineEvents, signal: AbortSignal): Promise<EngineOutcome> {
      const creds = (task.credentials ?? {}) as AnthropicWebCredentials;
      const sessionToken = creds.sessionToken;
      if (!sessionToken) {
        throw new EngineError({ code: 'missing_credentials', message: 'No session token supplied', providerErrorType: 'auth', retryable: false });
      }
      const base = (creds.baseUrl ?? ctx.endpoints.anthropic).replace(/\/$/, '');
      const f = ctx.fetchImpl ?? fetch;
      const started = Date.now();
      let ttftMs = 0;

      const authHeaders: Record<string, string> = {
        authorization: `Bearer ${sessionToken}`,
        'x-session-token': sessionToken,
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        accept: '*/*',
      };

      // 1 — organizations
      let orgId = creds.orgId;
      let orgRes: Response;
      try {
        orgRes = await f(`${base}/anthropic/api/organizations`, { headers: authHeaders, signal });
      } catch (err) {
        if (signal.aborted) throw new EngineError({ code: 'aborted', message: 'aborted', providerErrorType: 'timeout' });
        throw new EngineError({ code: 'network_error', message: `organizations request failed: ${(err as Error).message}`, providerErrorType: 'timeout' });
      }
      if (!orgRes.ok) {
        const text = await orgRes.text();
        const cls = classifyHttpError(orgRes.status, text);
        throw new EngineError({
          code: cls.type === 'rate_limit' ? 'rate_limited' : cls.type === 'account_deactivated' ? 'account_deactivated' : 'upstream_error',
          message: cls.message,
          httpStatus: orgRes.status,
          providerErrorType: cls.type,
          retryAfterMs: parseRetryAfterMs(orgRes.headers.get('retry-after')),
        });
      }
      const orgJson = (await orgRes.json()) as { organizations?: Array<{ uuid: string }> };
      if (!orgId) orgId = orgJson.organizations?.[0]?.uuid;
      if (!orgId) {
        throw new EngineError({ code: 'no_organization', message: 'No organization found for session', providerErrorType: 'forbidden', retryable: false });
      }

      // 2 — create conversation
      let convRes: Response;
      try {
        convRes = await f(`${base}/anthropic/api/organizations/${orgId}/chat_conversations`, {
          method: 'POST',
          headers: { ...authHeaders, 'content-type': 'application/json' },
          body: JSON.stringify({ name: '', model: task.targetModel }),
          signal,
        });
      } catch (err) {
        throw new EngineError({ code: 'network_error', message: `create conversation failed: ${(err as Error).message}`, providerErrorType: 'timeout' });
      }
      if (!convRes.ok) {
        const text = await convRes.text();
        const cls = classifyHttpError(convRes.status, text);
        throw new EngineError({ code: 'upstream_error', message: cls.message, httpStatus: convRes.status, providerErrorType: cls.type });
      }
      const convJson = (await convRes.json()) as { uuid: string };
      const convId = convJson.uuid;

      // 3 — completion stream
      const prompt = task.compiled.prompt ?? '';
      let compRes: Response;
      try {
        compRes = await f(`${base}/anthropic/api/organizations/${orgId}/chat_conversations/${convId}/completion`, {
          method: 'POST',
          headers: { ...authHeaders, 'content-type': 'application/json', accept: 'text/event-stream' },
          body: JSON.stringify({ prompt, model: task.targetModel, timezone: 'UTC' }),
          signal,
        });
      } catch (err) {
        if (signal.aborted) throw new EngineError({ code: 'aborted', message: 'aborted', providerErrorType: 'timeout' });
        throw new EngineError({ code: 'network_error', message: `completion request failed: ${(err as Error).message}`, providerErrorType: 'timeout' });
      }
      if (!compRes.ok || !compRes.body) {
        const text = await compRes.text().catch(() => '');
        const cls = classifyHttpError(compRes.status, text);
        throw new EngineError({
          code: cls.type === 'rate_limit' ? 'rate_limited' : cls.type === 'account_deactivated' ? 'account_deactivated' : 'upstream_error',
          message: cls.message,
          httpStatus: compRes.status,
          providerErrorType: cls.type,
          retryAfterMs: parseRetryAfterMs(compRes.headers.get('retry-after')),
        });
      }

      let fullText = '';
      let usageIn = 0;
      let usageOut = 0;
      const meta: EngineMeta = { conversationId: convId, notes: [] };
      if (compRes.headers.get('x-mock-truncated') === 'true') meta.notes?.push('upstream_truncated');

      const parser = createParser({
        onEvent: (ev) => {
          if (!ev.data || ev.data === '[DONE]') return;
          let obj: Record<string, unknown>;
          try {
            obj = JSON.parse(ev.data) as Record<string, unknown>;
          } catch {
            return;
          }
          const type = obj.type;
          if (type === 'content_block_delta') {
            const delta = obj.delta as { text?: string } | undefined;
            if (delta?.text) {
              fullText += delta.text;
              if (!ttftMs) ttftMs = Date.now() - started;
              events.onChunk(delta.text);
            }
          } else if (type === 'message_delta') {
            const usage = obj.usage as { input_tokens?: number; output_tokens?: number } | undefined;
            if (usage?.input_tokens) usageIn = usage.input_tokens;
            if (usage?.output_tokens) usageOut = usage.output_tokens;
          }
        },
      });
      for await (const line of readLines(compRes.body)) {
        parser.feed(line + '\n');
      }
      if (signal.aborted) throw new EngineError({ code: 'aborted', message: 'aborted', providerErrorType: 'timeout' });

      // 4 — ephemeral cleanup (delete conversation)
      try {
        const del = await f(`${base}/anthropic/api/organizations/${orgId}/chat_conversations/${convId}`, {
          method: 'DELETE',
          headers: authHeaders,
        });
        meta.ephemeralCleaned = del.ok;
      } catch {
        meta.ephemeralCleaned = false;
      }
      events.onMeta(meta);
      const totalMs = Date.now() - started;
      events.onUsage({
        inputTokens: usageIn || countTokens(prompt),
        outputTokens: usageOut || countTokens(fullText),
        model: task.targetModel,
        upstreamModel: task.targetModel,
      });
      return { finishReason: 'stop', ttftMs: ttftMs || totalMs, totalMs };
    },
  };
}
