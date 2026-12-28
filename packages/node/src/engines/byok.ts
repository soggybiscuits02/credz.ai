/**
 * Engine F — Bring-Your-Own-Key (BYOK) OpenAI-compatible pass-through.
 *
 * The seller supplies their own API key + base URL for any OpenAI-compatible
 * endpoint (OpenAI, Azure OpenAI, Bedrock, Vertex, Together, Fireworks,
 * OpenRouter, a self-hosted vLLM, …). The node POSTs natively to
 * `{baseUrl}{pathPrefix}/chat/completions` with `Authorization: Bearer <key>`
 * — no consumer web UI, no session cookies, no translation loss: full
 * context windows, native tool calling, JSON mode, SSE streaming.
 *
 * This is the legitimate "bridge" pattern for programmatic access: the key is
 * provisioned by the account owner on the provider's developer console, scoped
 * to `chat.completions`, and used only against official provider endpoints.
 * The router never sees the key — it stays sealed in the session vault and is
 * dispatched to the node inside the task payload.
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

export interface ByokCredentials {
  apiKey?: string;
  sessionToken?: string;
  /** OpenAI-compatible base URL, e.g. `https://api.openai.com/v1` or `http://localhost:8000/v1`. */
  baseUrl?: string;
  /** Model id to send upstream when it differs from the router's target model. */
  deployment?: string;
  /** Optional path prefix between base and `/chat/completions` (default `''`). */
  pathPrefix?: string;
  /** Optional extra headers (e.g. `api-key` for Azure-style auth). */
  extraHeaders?: Record<string, string>;
  /** Optional extra JSON body fields (provider-specific params). */
  extraBody?: Record<string, unknown>;
  extra?: Record<string, unknown>;
}

export function makeByokEngine(ctx: EngineContext, opts: { baseUrl?: string } = {}): Engine {
  return {
    mode: 'BYOK',
    async execute(task: TaskPayload, events: EngineEvents, signal: AbortSignal): Promise<EngineOutcome> {
      const creds = (task.credentials ?? {}) as ByokCredentials;
      const apiKey = creds.apiKey ?? creds.sessionToken;
      if (!apiKey) {
        throw new EngineError({ code: 'missing_credentials', message: 'No BYOK API key supplied', providerErrorType: 'auth', retryable: false });
      }
      const base = (creds.baseUrl ?? opts.baseUrl ?? '').replace(/\/$/, '');
      if (!base) {
        throw new EngineError({ code: 'missing_base_url', message: 'No BYOK base URL supplied (credentials.baseUrl or node byokBaseUrl)', providerErrorType: 'bad_request', retryable: false });
      }
      const pathPrefix = (creds.pathPrefix ?? '').replace(/\/$/, '');
      const f = ctx.fetchImpl ?? fetch;
      const started = Date.now();
      let ttftMs = 0;

      const messages = task.compiled.messages.length > 0 ? task.compiled.messages : [{ role: 'user', content: task.compiled.prompt ?? '' }];
      const wantContinue = !!(task.compiled.assistantPrefix && task.compiled.continueFinalMessage !== false);
      const outMessages = wantContinue ? [...messages, { role: 'assistant', content: task.compiled.assistantPrefix }] : messages;
      const wantLogprobs = task.compiled.logprobs === true;
      const body: Record<string, unknown> = {
        model: creds.deployment ?? task.targetModel,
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
        ...(creds.extraBody ?? {}),
      };

      let res: Response;
      try {
        res = await f(`${base}${pathPrefix}/chat/completions`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey}`,
            'content-type': 'application/json',
            accept: 'text/event-stream',
            'user-agent': 'credz-router/1.0',
            ...(creds.extraHeaders ?? {}),
          },
          body: JSON.stringify(body),
          signal,
        });
      } catch (err) {
        if (signal.aborted) throw new EngineError({ code: 'aborted', message: 'aborted', providerErrorType: 'timeout' });
        throw new EngineError({ code: 'network_error', message: `byok request failed: ${(err as Error).message}`, providerErrorType: 'timeout' });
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
