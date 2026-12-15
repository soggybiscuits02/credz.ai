/**
 * Engine A — OpenAI web subscription session.
 *
 * Flow per task (mirrors the ChatGPT web client's backend):
 *   1. GET  /backend-api/sentinel/chat-requirements     (session auth)
 *   2. Solve the SHA3-512 proof-of-work
 *   3. POST /backend-api/conversation?temporary-chat=true
 *        headers: openai-sentinel-chat-requirements-token, openai-sentinel-proof-token
 *        SSE frames come as {message:{content:{parts:[fullText]}}, ...}
 *   4. After stream end: PATCH /backend-api/conversation/{id} {is_visible:false}
 *      (ephemeral garbage collection so the burner account stays empty)
 */
import { createParser } from 'eventsource-parser';
import {
  encodePowToken,
  solvePow,
  type TaskPayload,
} from '@credz/shared';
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

interface OpenAiWebCredentials {
  sessionToken?: string;
  baseUrl?: string;
}

export function makeOpenAiWebEngine(ctx: EngineContext): Engine {
  return {
    mode: 'SESSION_PROXY',
    async execute(task: TaskPayload, events: EngineEvents, signal: AbortSignal): Promise<EngineOutcome> {
      const creds = (task.credentials ?? {}) as OpenAiWebCredentials;
      const sessionToken = creds.sessionToken;
      if (!sessionToken) {
        throw new EngineError({ code: 'missing_credentials', message: 'No session token supplied', providerErrorType: 'auth', retryable: false });
      }
      const base = (creds.baseUrl ?? ctx.endpoints.openai).replace(/\/$/, '');
      const f = ctx.fetchImpl ?? fetch;
      const started = Date.now();
      let ttftMs = 0;

      const authHeaders: Record<string, string> = {
        authorization: `Bearer ${sessionToken}`,
        'x-session-token': sessionToken,
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        accept: '*/*',
      };

      // 1 — sentinel requirements
      let reqRes: Response;
      try {
        reqRes = await f(`${base}/openai/backend-api/sentinel/chat-requirements`, { method: 'GET', headers: authHeaders, signal });
      } catch (err) {
        if (signal.aborted) throw new EngineError({ code: 'aborted', message: 'aborted', providerErrorType: 'timeout', retryable: true });
        throw new EngineError({ code: 'network_error', message: `sentinel request failed: ${(err as Error).message}`, providerErrorType: 'timeout' });
      }
      if (!reqRes.ok) {
        const text = await reqRes.text();
        const cls = classifyHttpError(reqRes.status, text);
        throw new EngineError({
          code: cls.type === 'rate_limit' ? 'rate_limited' : 'upstream_error',
          message: cls.message,
          httpStatus: reqRes.status,
          providerErrorType: cls.type,
          retryAfterMs: parseRetryAfterMs(reqRes.headers.get('retry-after')),
        });
      }
      const reqJson = (await reqRes.json()) as {
        token: string;
        proofofwork?: { required: boolean; seed: string; difficulty: string };
      };

      // 2 — solve PoW
      let proofToken: string | undefined;
      if (reqJson.proofofwork?.required) {
        const nonce = solvePow(reqJson.proofofwork.seed, reqJson.proofofwork.difficulty);
        proofToken = encodePowToken({
          seed: reqJson.proofofwork.seed,
          difficulty: reqJson.proofofwork.difficulty,
          nonce,
          ts: Date.now(),
        });
      }

      // 3 — conversation
      const prompt = task.compiled.prompt ?? '';
      const model = task.targetModel;
      const convBody = {
        action: 'next',
        model,
        conversation_mode: { kind: task.compiled.stream ? 'temporary' : 'temporary' },
        parent_message_id: 'client-created-root',
        messages: [
          {
            id: 'client-created-root',
            author: { role: 'user' },
            content: { content_type: 'text', parts: [prompt] },
          },
        ],
        timezone_offset_min: -0,
        history_and_training_disabled: true,
      };
      const convHeaders: Record<string, string> = {
        ...authHeaders,
        'content-type': 'application/json',
        accept: 'text/event-stream',
        'openai-sentinel-chat-requirements-token': reqJson.token,
        ...(proofToken ? { 'openai-sentinel-proof-token': proofToken } : {}),
      };

      let convRes: Response;
      try {
        convRes = await f(`${base}/openai/backend-api/conversation?temporary-chat=true`, {
          method: 'POST',
          headers: convHeaders,
          body: JSON.stringify(convBody),
          signal,
        });
      } catch (err) {
        if (signal.aborted) throw new EngineError({ code: 'aborted', message: 'aborted', providerErrorType: 'timeout' });
        throw new EngineError({ code: 'network_error', message: `conversation request failed: ${(err as Error).message}`, providerErrorType: 'timeout' });
      }
      if (!convRes.ok || !convRes.body) {
        const text = await convRes.text().catch(() => '');
        const cls = classifyHttpError(convRes.status, text);
        throw new EngineError({
          code: cls.type === 'rate_limit' ? 'rate_limited' : cls.type === 'account_deactivated' ? 'account_deactivated' : 'upstream_error',
          message: cls.message,
          httpStatus: convRes.status,
          providerErrorType: cls.type,
          retryAfterMs: parseRetryAfterMs(convRes.headers.get('retry-after')),
        });
      }

      let conversationId: string | undefined;
      let fullText = '';
      let streamError: { code: string; message: string } | null = null;
      const meta: EngineMeta = { notes: [] };
      if (convRes.headers.get('x-mock-truncated') === 'true') meta.notes?.push('upstream_truncated');

      const parser = createParser({
        onEvent: (ev) => {
          if (ev.data === '[DONE]') return;
          let obj: Record<string, unknown>;
          try {
            obj = JSON.parse(ev.data) as Record<string, unknown>;
          } catch {
            return;
          }
          if (typeof obj.conversation_id === 'string') conversationId = obj.conversation_id;
          if (obj.error) {
            const e = obj.error as { code?: string; message?: string };
            streamError = { code: e.code ?? 'stream_error', message: e.message ?? 'upstream stream error' };
            return;
          }
          const message = obj.message as { content?: { parts?: unknown[] }; status?: string } | undefined;
          const parts = message?.content?.parts;
          if (Array.isArray(parts)) {
            const text = parts.filter((p) => typeof p === 'string').join('');
            if (text.length > fullText.length && text.startsWith(fullText)) {
              const delta = text.slice(fullText.length);
              fullText = text;
              if (delta) {
                if (!ttftMs) ttftMs = Date.now() - started;
                events.onChunk(delta);
              }
            }
          }
        },
      });

      for await (const line of readLines(convRes.body)) {
        // SSE events are terminated by a blank line: feed every line through
        // to the parser so it dispatches on the empty separator.
        parser.feed(line + '\n');
      }
      if (signal.aborted) throw new EngineError({ code: 'aborted', message: 'aborted', providerErrorType: 'timeout' });
      if (streamError && fullText.length === 0) {
        throw new EngineError({ code: (streamError as { code: string }).code, message: (streamError as { message: string }).message, providerErrorType: 'server_error' });
      }

      // 4 — ephemeral cleanup
      if (conversationId) {
        meta.conversationId = conversationId;
        try {
          const clean = await f(`${base}/openai/backend-api/conversation/${conversationId}`, {
            method: 'PATCH',
            headers: { ...authHeaders, 'content-type': 'application/json' },
            body: JSON.stringify({ is_visible: false }),
          });
          meta.ephemeralCleaned = clean.ok;
        } catch {
          meta.ephemeralCleaned = false;
        }
      }
      events.onMeta(meta);
      const totalMs = Date.now() - started;
      events.onUsage({ inputTokens: 0, outputTokens: 0, model, upstreamModel: model });
      return { finishReason: 'stop', ttftMs: ttftMs || totalMs, totalMs };
    },
  };
}
