/**
 * Engine C — enterprise cloud credits (AWS Bedrock / Azure OpenAI / Vertex).
 *
 * Native OpenAI-compatible pass-through: full context windows, native tool
 * calling, JSON mode, SSE streaming. The startup's isolated sub-key has
 * only `chat.completions` scope; the node strips tenant metadata before
 * dispatch (the router already removed customer identifiers).
 */
import { createParser } from 'eventsource-parser';
import { tokenizeToIds, type TaskPayload } from '@credz/shared';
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

export interface CloudCredentials {
  apiKey?: string;
  sessionToken?: string;
  baseUrl?: string;
  provider?: string;
  extra?: Record<string, unknown>;
}

export function makeCloudCreditsEngine(ctx: EngineContext): Engine {
  return {
    mode: 'CLOUD_CREDITS',
    async execute(task: TaskPayload, events: EngineEvents, signal: AbortSignal): Promise<EngineOutcome> {
      const creds = (task.credentials ?? {}) as CloudCredentials;
      const apiKey = creds.apiKey ?? creds.sessionToken;
      if (!apiKey) {
        throw new EngineError({ code: 'missing_credentials', message: 'No cloud API key supplied', providerErrorType: 'auth', retryable: false });
      }
      const base = (creds.baseUrl ?? ctx.endpoints.cloud).replace(/\/$/, '');
      const f = ctx.fetchImpl ?? fetch;
      const started = Date.now();
      let ttftMs = 0;

      // Strip tenant metadata: only model + messages + generation params go upstream.
      const messages = task.compiled.messages.length > 0 ? task.compiled.messages : [{ role: 'user', content: task.compiled.prompt ?? '' }];
      // Prefix continuation (Mode A): assistant prefill as the final message.
      const wantContinue = !!(task.compiled.assistantPrefix && task.compiled.continueFinalMessage !== false);
      const outMessages = wantContinue ? [...messages, { role: 'assistant', content: task.compiled.assistantPrefix }] : messages;
      const wantLogprobs = task.compiled.logprobs === true;
      const body: Record<string, unknown> = {
        model: task.targetModel,
        messages: outMessages,
        stream: true,
        ...(task.compiled.temperature !== undefined ? { temperature: task.compiled.temperature } : {}),
        ...(task.compiled.maxOutputTokens ? { max_tokens: task.compiled.maxOutputTokens } : {}),
        ...(task.compiled.tools?.length ? { tools: task.compiled.tools } : {}),
        ...(task.compiled.responseFormat ? { response_format: task.compiled.responseFormat } : {}),
        ...(wantContinue ? { continue_final_message: true, add_generation_prompt: false } : {}),
        ...(wantLogprobs ? { logprobs: true, top_logprobs: task.compiled.topLogprobs ?? 8 } : {}),
        ...(task.compiled.jsonSchema && !task.compiled.responseFormat
          ? { response_format: { type: 'json_schema', json_schema: { name: 'response', strict: true, schema: task.compiled.jsonSchema } } }
          : {}),
      };

      let res: Response;
      try {
        res = await f(`${base}/cloud/v1/chat/completions`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey}`,
            'content-type': 'application/json',
            accept: 'text/event-stream',
            'user-agent': 'credz-router/1.0',
          },
          body: JSON.stringify(body),
          signal,
        });
      } catch (err) {
        if (signal.aborted) throw new EngineError({ code: 'aborted', message: 'aborted', providerErrorType: 'timeout' });
        throw new EngineError({ code: 'network_error', message: `cloud request failed: ${(err as Error).message}`, providerErrorType: 'timeout' });
      }
      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => '');
        const cls = classifyHttpError(res.status, text);
        throw new EngineError({
          code: cls.type === 'rate_limit' ? 'rate_limited' : cls.type === 'account_deactivated' ? 'account_deactivated' : 'upstream_error',
          message: cls.message,
          httpStatus: res.status,
          providerErrorType: cls.type,
          retryAfterMs: parseRetryAfterMs(res.headers.get('retry-after')),
        });
      }

      let usageIn = 0;
      let usageOut = 0;
      let upstreamModel = task.targetModel;
      let sawDone = false;
      let sawFinish = false;
      const meta: EngineMeta = { notes: [] };
      const logprobTokens: Array<{ token: string; logprob: number; top_logprobs?: Array<{ token: string; logprob: number }> }> = [];

      const parser = createParser({
        onEvent: (ev) => {
          if (ev.data === '[DONE]') {
            sawDone = true;
            return;
          }
          if (!ev.data) return;
          let obj: Record<string, unknown>;
          try {
            obj = JSON.parse(ev.data) as Record<string, unknown>;
          } catch {
            return;
          }
          if (typeof obj.model === 'string' && obj.model) upstreamModel = obj.model;
          const usage = obj.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined;
          if (usage) {
            usageIn = usage.prompt_tokens ?? usageIn;
            usageOut = usage.completion_tokens ?? usageOut;
          }
          const choices = obj.choices as
            | Array<{
                delta?: { content?: string };
                finish_reason?: string | null;
                logprobs?: { content?: Array<{ token: string; logprob: number; top_logprobs?: Array<{ token: string; logprob: number }> }> };
              }>
            | undefined;
          for (const c of choices ?? []) {
            if (c.finish_reason) sawFinish = true;
            const text = c.delta?.content;
            if (text) {
              if (!ttftMs) ttftMs = Date.now() - started;
              if (events.onChunkTokens) events.onChunkTokens(text, tokenizeToIds(text));
              else events.onChunk(text);
            }
            if (wantLogprobs && c.logprobs?.content?.length) {
              for (const lp of c.logprobs.content) {
                logprobTokens.push({
                  token: lp.token,
                  logprob: lp.logprob,
                  ...(lp.top_logprobs ? { top_logprobs: lp.top_logprobs.map((t2) => ({ token: t2.token, logprob: t2.logprob })) } : {}),
                });
              }
            }
          }
        },
      });
      for await (const line of readLines(res.body)) {
        parser.feed(line + '\n');
      }
      if (wantLogprobs && logprobTokens.length > 0) events.onLogprobs?.(logprobTokens);
      if (signal.aborted) throw new EngineError({ code: 'aborted', message: 'aborted', providerErrorType: 'timeout' });
      // A stream that ends without [DONE] or a finish_reason was cut mid-flight
      // upstream. Surfacing it as `stream_closed` lets the router apply
      // commit-boundary semantics (prefix continuation / upstream_preempted).
      if (!sawDone && !sawFinish) {
        throw new EngineError({ code: 'stream_closed', message: 'upstream stream ended before [DONE]', providerErrorType: 'timeout' });
      }

      events.onMeta(meta);
      const totalMs = Date.now() - started;
      events.onUsage({ inputTokens: usageIn, outputTokens: usageOut, model: task.targetModel, upstreamModel });
      return { finishReason: 'stop', ttftMs: ttftMs || totalMs, totalMs };
    },
  };
}
