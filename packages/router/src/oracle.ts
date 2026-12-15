/**
 * TOPLOC reference oracle (full blueprint, end-to-end).
 *
 * A TOPLOC audit compares a worker's logit commitment against a *reference*
 * pass of the same prompt+output on the same execution profile. Nobody can
 * recompute an open-weight model's logits without running the model, so the
 * verifier (the router) replays the request against a trusted reference
 * runtime — the local vLLM / mock runtime in devnet, or an operator-run
 * reference deployment in production — and reads the top-k logprobs back.
 *
 * The oracle:
 *   1. takes the audited task's prompt, finished output, profile id, and the
 *      Fiat-Shamir checkpoint indices,
 *   2. re-issues the SAME compiled request (same messages, temperature 0,
 *      logprobs on) with assistant prefill = the output so the runtime scores
 *      the exact emitted token sequence (vLLM `logprob` mode),
 *   3. aligns the returned token logprobs with the output string (the mock /
 *      byte-level runtime tokenizes 1 token per UTF-8 byte, so alignment is
 *      exact; a tokenizer-backed runtime aligns by detokenized prefix),
 *   4. returns `ToplocObservation[]` for the requested indices.
 *
 * Honest nodes running the same profile produce the same distribution → KL ≈ 0.
 * A node that secretly served a cheaper model produces a large KL and is
 * slashed (locally + on-chain via `slashWithToplocReceipt`).
 */
import { createHash } from 'node:crypto';
import {
  tokenIdForText,
  type Logger,
  type TokenLogprob,
  type ToplocObservation,
} from '@credz/shared';

export interface ToplocOracleOptions {
  /**
   * OpenAI-compatible base URL of the trusted reference runtime
   * (e.g. `http://127.0.0.1:8790/local/v1` for the devnet mock vLLM).
   */
  baseUrl: string;
  /** Optional bearer token for the reference runtime. */
  apiKey?: string;
  /** Model id used for the reference pass when the caller doesn't pass one. */
  defaultModel?: string;
  /** Injectable fetch (tests). */
  fetchImpl?: typeof fetch;
  logger?: Logger;
  /** Max time to wait for the reference pass (default 30s). */
  timeoutMs?: number;
  /**
   * Mapping from a `ProfileID` to the reference deployment. When omitted the
   * runtime uses `defaultModel`. A production operator runs one deployment per
   * profile and pins them here so a profile can never silently change weights.
   */
  profileModels?: Record<string, string>;
  /** Optional per-profile base URLs (multi-deployment reference fleet). */
  profileBaseUrls?: Record<string, { baseUrl: string; apiKey?: string }>;
}

interface RefLogprobToken {
  token: string;
  logprob: number;
  top_logprobs?: Array<{ token: string; logprob: number }>;
}

export type ToplocReferenceFn = (args: {
  profileId: string;
  prompt: string;
  output: string;
  indices: number[];
  model?: string;
  messages?: Array<Record<string, unknown>>;
  jsonSchema?: Record<string, unknown>;
}) => Promise<ToplocObservation[]>;

/**
 * Create a reference oracle backed by an OpenAI-compatible runtime.
 *
 * The reference pass scores the finished output token-by-token. Two runtime
 * shapes are supported, matching what credz nodes emit:
 *   - byte-level (`tokenizeToIds`): each UTF-8 byte of the output is one token
 *     (the devnet mock vLLM and `prompt_token_ids` continuation use this), and
 *     token logprobs are aligned positionally with the output's byte offsets;
 *   - word-level (`heuristicLogprobs` family): tokens are whitespace-delimited
 *     pieces; indices are aligned to output UTF-8 byte offsets (the same
 *     convention the node uses when building a commitment from its token list,
 *     where the cumulative detokenized token text is the output string).
 *
 * Both reduce to the same rule: walk the returned token list, accumulate the
 * decoded text until it covers the byte offset of the requested index.
 */
export function createToplocOracle(opts: ToplocOracleOptions): ToplocReferenceFn {
  const f = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const logger = opts.logger;

  return async (args): Promise<ToplocObservation[]> => {
    if (args.indices.length === 0) return [];
    const target = opts.profileBaseUrls?.[args.profileId] ?? { baseUrl: opts.baseUrl, apiKey: opts.apiKey };
    const model = opts.profileModels?.[args.profileId] ?? args.model ?? opts.defaultModel ?? 'llama-3.3-70b';
    const base = target.baseUrl.replace(/\/$/, '');

    // Teacher-forced scoring: request logprobs for the EXACT output string
    // (mock vLLM `score_output`; vLLM's `/tokenize`+`prompt_logprobs` in prod).
    const messages: Array<Record<string, unknown>> = Array.isArray(args.messages) && args.messages.length > 0
      ? args.messages
      : [{ role: 'user', content: args.prompt }];

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    let res: Response;
    try {
      res = await f(`${base}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          ...(target.apiKey ? { authorization: `Bearer ${target.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model,
          messages,
          stream: false,
          temperature: 0,
          max_tokens: 1,
          logprobs: true,
          top_logprobs: 8,
          // Teacher-forced scoring of the exact output the worker committed to.
          score_output: args.output,
          ...(args.jsonSchema ? { guided_json: args.jsonSchema } : {}),
        }),
        signal: ac.signal,
      });
    } catch (err) {
      logger?.warn(`toploc oracle: reference pass failed: ${(err as Error).message}`);
      throw new Error(`toploc reference pass failed: ${(err as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`toploc reference pass HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    const body = (await res.json()) as {
      choices?: Array<{
        message?: { content?: string };
        logprobs?: { content?: RefLogprobToken[] };
      }>;
    };
    const raw = body.choices?.[0]?.logprobs?.content ?? [];
    if (raw.length === 0) return [];

    // Align token logprobs with the output string. A scoring runtime returns
    // logprobs for the tokens covering the whole output, in order. The worker
    // commitment indexes its collected token list; when both sides use the same
    // tokenizer (byte-level vLLM / word-level mock) the lists are identical and
    // positional indexing is exact. Otherwise fall back to byte-offset mapping.
    const decoded = raw.map((t) => t.token).join('');
    const startsAtOutput = decoded === args.output || args.output.endsWith(decoded);
    const baseOffset = startsAtOutput ? Buffer.byteLength(args.output.slice(0, args.output.length - decoded.length), 'utf8') : 0;

    const offsets: number[] = [];
    let cursor = 0;
    for (const t of raw) {
      offsets.push(baseOffset + cursor);
      cursor += Buffer.byteLength(t.token, 'utf8');
    }
    const out: ToplocObservation[] = [];
    for (const index of args.indices) {
      const tokenIdx = resolveIndex(offsets, raw.length, index);
      if (tokenIdx < 0) continue;
      const t = raw[tokenIdx];
      const top = (t.top_logprobs && t.top_logprobs.length > 0 ? t.top_logprobs : [{ token: t.token, logprob: t.logprob }])
        .slice()
        .sort((a, b) => b.logprob - a.logprob)
        .slice(0, 8)
        .map((x) => ({ tokenId: tokenIdForText(x.token), logprob: x.logprob }) satisfies TokenLogprob);
      out.push({ index, reference: top });
    }
    return out;
  };
}

/**
 * Map a requested checkpoint index to a position in the reference token list.
 *
 * Two index conventions coexist:
 *   - node commitments index the *token list* the node collected (0..n-1):
 *     for a byte-level runtime n == output bytes, for the word-token mock the
 *     router derives indices against `outputTokenCount = collected token count`
 *     and the node derives the same indices from the same count, so the index
 *     is simply a position in the token list;
 *   - the reference pass may return a token list whose length differs from the
 *     worker's (e.g. a tokenizer-backed runtime vs. a byte worker). In that
 *     case fall back to the byte-offset mapping: the token covering output
 *     byte `index`.
 */
function resolveIndex(offsets: number[], tokenCount: number, index: number): number {
  if (index < 0) return -1;
  // Exact positional hit (byte-level and same-tokenizer runtimes).
  if (index < tokenCount && offsets.length === tokenCount) {
    // Prefer positional when the token list is the same length as the worker's
    // stream: the checkpoint's tokenId is compared by position.
    return index;
  }
  if (index < tokenCount && offsets[index] !== undefined && offsets[index] === index) return index;
  // Byte-offset fallback: last token whose start offset <= index.
  let lo = 0;
  let hi = offsets.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid] <= index) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/** Deterministic profile id helper for a local reference deployment. */
export function oracleProfileId(tag: string): string {
  return `0x${createHash('sha256').update(`credz-oracle-profile:v1:${tag}`).digest('hex')}`;
}
