/**
 * Local open-weight model engine (Phase B "Uber pivot") and a deterministic
 * MOCK engine for development and unit tests.
 *
 * In production, Engine D proxies the task to a local inference runtime
 * (vLLM / Ollama / WebGPU worker) listening on localhost. The interface is
 * an OpenAI-compatible `/v1/chat/completions` endpoint, so the same code
 * path works for Ollama (`OLLAMA_HOST`), vLLM (`--port 8000`), llama.cpp
 * server, or a browser WebGPU worker exposing the same API.
 *
 * The MOCK engine is a self-contained processor that emits deterministic
 * text derived from the prompt; it exercises streaming, usage accounting
 * and verification without any network dependency.
 */
import { answerPrompt, countTokens, detokenizeIds, heuristicLogprobs, solveStructured, sleep, tokenizeToIds, type TaskPayload } from '@credz/shared';
import {
  EngineError,
  classifyHttpError,
  readLines,
  type Engine,
  type EngineContext,
  type EngineEvents,
  type EngineMeta,
  type EngineOutcome,
} from './types.js';

export interface LocalEngineOptions {
  /** OpenAI-compatible local endpoint, e.g. http://127.0.0.1:11434/v1 */
  localBaseUrl?: string;
  localApiKey?: string;
  chunkDelayMs?: number;
}

/** vLLM token-ID continuation body fields (shared by local + ptu paths). */
export function tokenIdContinuationBody(task: TaskPayload): Record<string, unknown> {
  const ids = task.compiled.promptTokenIds;
  if (!ids || ids.length === 0) return {};
  // Ask the runtime to continue from the exact token prefix: prompt_token_ids
  // bypasses chat templating and detokenization entirely, so the KV-cache and
  // grammar FSM state align byte-for-byte across same-ProfileID nodes.
  return { prompt_token_ids: ids, add_generation_prompt: false, continue_final_message: false };
}

/** Engine D — local open-weight inference via an OpenAI-compatible local server. */
export function makeLocalEngine(ctx: EngineContext, opts: LocalEngineOptions = {}): Engine {
  return {
    mode: 'LOCAL_WEBGPU',
    async execute(task: TaskPayload, events: EngineEvents, signal: AbortSignal): Promise<EngineOutcome> {
      const localBase = opts.localBaseUrl;
      if (!localBase) {
        throw new EngineError({
          code: 'local_runtime_unavailable',
          message: 'No local inference runtime configured (set localBaseUrl)',
          providerErrorType: 'server_error',
          retryable: false,
        });
      }
      const f = ctx.fetchImpl ?? fetch;
      const started = Date.now();
      let ttftMs = 0;
      const base = localBase.replace(/\/$/, '');
      const model = task.compiled.localModel ?? task.targetModel;
      const messages = task.compiled.messages.length > 0 ? task.compiled.messages : [{ role: 'user', content: task.compiled.prompt ?? '' }];
      // Prefix continuation (Mode A): append the assistant prefill so vLLM
      // continues from it (`continue_final_message: true`, OpenAI chat shape).
      const wantContinue = !!(task.compiled.assistantPrefix && task.compiled.continueFinalMessage !== false);
      const outMessages = wantContinue
        ? [...messages, { role: 'assistant', content: task.compiled.assistantPrefix }]
        : messages;
      const wantLogprobs = task.compiled.logprobs === true;
      const topK = task.compiled.topLogprobs ?? 8;
      // XGrammar constrained decoding — token masking at sampling time.
      const guided = task.compiled.jsonSchema
        ? { guided_json: task.compiled.jsonSchema, guided_decoding_backend: 'xgrammar' }
        : {};
      // V2.2 strict token-ID continuation: same-ProfileID vLLM nodes resume from
      // exact token ids (`prompt_token_ids`) with no detokenize/retokenize.
      const continueIds = task.compiled.promptTokenIds && task.compiled.promptTokenIds.length > 0 ? task.compiled.promptTokenIds : undefined;
      const res = await f(`${base}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
          ...(opts.localApiKey ? { authorization: `Bearer ${opts.localApiKey}` } : {}),
        },
        body: JSON.stringify({
          model,
          messages: outMessages,
          stream: true,
          temperature: task.compiled.temperature ?? 0,
          ...(task.compiled.maxOutputTokens ? { max_tokens: task.compiled.maxOutputTokens } : {}),
          ...(wantContinue ? { continue_final_message: true, add_generation_prompt: false } : {}),
          ...(continueIds ? { prompt_token_ids: continueIds, add_generation_prompt: false } : {}),
          ...(wantLogprobs ? { logprobs: true, top_logprobs: topK } : {}),
          ...guided,
        }),
        signal,
      });
      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => '');
        const cls = classifyHttpError(res.status, text);
        throw new EngineError({ code: 'upstream_error', message: cls.message, httpStatus: res.status, providerErrorType: cls.type });
      }
      let usageIn = 0;
      let usageOut = 0;
      let buf = '';
      let sawDone = false;
      let sawFinish = false;
      const meta: EngineMeta = { notes: [] };
      const logprobTokens: Array<{ token: string; logprob: number; top_logprobs?: Array<{ token: string; logprob: number }> }> = [];
      let streamBroken = false;
      const handleLine = (line: string): void => {
        if (!line.startsWith('data:')) return;
        const data = line.slice(5).trim();
        if (data === '[DONE]') {
          sawDone = true;
          return;
        }
        try {
          const obj = JSON.parse(data) as {
            choices?: Array<{
              delta?: { content?: string };
              finish_reason?: string | null;
              logprobs?: { content?: Array<{ token: string; logprob: number; top_logprobs?: Array<{ token: string; logprob: number }> }> };
            }>;
            usage?: { prompt_tokens?: number; completion_tokens?: number };
          };
          if (obj.usage) {
            usageIn = obj.usage.prompt_tokens ?? usageIn;
            usageOut = obj.usage.completion_tokens ?? usageOut;
          }
          for (const c of obj.choices ?? []) {
            if (c.finish_reason) sawFinish = true;
            const t = c.delta?.content;
            if (t) {
              buf += t;
              if (!ttftMs) ttftMs = Date.now() - started;
              // V2.2: attach exact token ids for continuation. The mock runtime
              // is byte-tokenized; real vLLM nodes emit the model's token ids.
              if (events.onChunkTokens) events.onChunkTokens(t, tokenizeToIds(t));
              else events.onChunk(t);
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
        } catch {
          /* skip malformed line */
        }
      };
      try {
        for await (const line of readLines(res.body)) handleLine(line);
      } catch (err) {
        // A TCP reset mid-stream surfaces as a fetch/undici error ("terminated").
        // Treat it as a clean upstream stream close so the router's commit-boundary
        // policy decides between token-ID continuation (same-ProfileID local node)
        // and clean abort.
        if (signal.aborted) throw new EngineError({ code: 'aborted', message: 'aborted', providerErrorType: 'timeout' });
        streamBroken = true;
        void err;
      }
      if (wantLogprobs && logprobTokens.length > 0) events.onLogprobs?.(logprobTokens);
      if (signal.aborted) throw new EngineError({ code: 'aborted', message: 'aborted', providerErrorType: 'timeout' });
      if (streamBroken || (!sawDone && !sawFinish)) {
        throw new EngineError({
          code: 'stream_closed',
          message: streamBroken ? 'local upstream connection closed mid-stream' : 'local upstream stream ended before [DONE]',
          providerErrorType: 'timeout',
        });
      }
      events.onMeta(meta);
      const totalMs = Date.now() - started;
      events.onUsage({
        inputTokens: usageIn || countTokens(JSON.stringify(messages)),
        outputTokens: usageOut || countTokens(buf),
        model: task.targetModel,
        upstreamModel: model,
      });
      return { finishReason: 'stop', ttftMs: ttftMs || totalMs, totalMs };
    },
  };
}

/**
 * MOCK engine — deterministic local processor used in dev/tests. Computes
 * exact answers for structured prompts (so canary audits pass when a node
 * is honest) and streams them in small chunks.
 */
export function makeMockEngine(opts: { chunkDelayMs?: number; chunkWords?: number } = {}): Engine {
  const chunkDelayMs = opts.chunkDelayMs ?? 2;
  const chunkWords = opts.chunkWords ?? 8;
  return {
    mode: 'MOCK',
    async execute(task: TaskPayload, events: EngineEvents, signal: AbortSignal): Promise<EngineOutcome> {
      const started = Date.now();
      const prompt = task.compiled.prompt ?? task.compiled.messages.map((m) => String((m as { content?: unknown }).content ?? '')).join('\n');
      const structured = solveStructured(prompt);
      let answer: string;
      if (structured) {
        answer = task.compiled.wrapper === 'XML_SCHEMA_ENFORCED' || task.compiled.responseFormat
          ? JSON.stringify(structured)
          : '```json\n' + JSON.stringify(structured) + '\n```';
      } else {
        answer = answerPrompt(prompt, task.targetModel, task.compiled.wrapper === 'XML_SCHEMA_ENFORCED');
      }
      // Assistant-prefix continuation: if the task supplies a prefix (commit-boundary
      // prefix continuation) and the answer starts with it, only emit the suffix.
      const prefix = task.compiled.assistantPrefix;
      if (prefix && answer.startsWith(prefix)) answer = answer.slice(prefix.length);
      const words = answer.match(/\S+\s*/g) ?? [answer];
      let ttftMs = 0;
      let out = '';
      for (let i = 0; i < words.length; i += chunkWords) {
        if (signal.aborted) throw new EngineError({ code: 'aborted', message: 'aborted', providerErrorType: 'timeout' });
        if (chunkDelayMs > 0) await sleep(chunkDelayMs, signal).catch(() => undefined);
        const piece = words.slice(i, i + chunkWords).join('');
        out += piece;
        if (!ttftMs) ttftMs = Date.now() - started;
        if (events.onChunkTokens) events.onChunkTokens(piece, tokenizeToIds(piece));
        else events.onChunk(piece);
      }
      if (task.compiled.logprobs && events.onLogprobs) {
        events.onLogprobs(heuristicLogprobs(out, prompt));
      }
      events.onMeta({ notes: ['mock_engine'] });
      const totalMs = Date.now() - started;
      events.onUsage({
        inputTokens: countTokens(prompt),
        outputTokens: countTokens(out),
        model: task.targetModel,
        upstreamModel: task.targetModel,
      });
      return { finishReason: 'stop', ttftMs: ttftMs || totalMs, totalMs };
    },
  };
}
