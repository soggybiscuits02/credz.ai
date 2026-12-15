/**
 * Staker node execution engines.
 *
 * A node receives a `TaskPayload` over its tunnel stream, picks the engine
 * matching `payload.executionMode`, streams text deltas back via `events`
 * and classifies upstream failures so the router's Coroner probe can tell an
 * honest account ban from a lying node.
 */
import type { TaskPayload, ExecutionMode, ErrorFrame } from '@credz/shared';

export type ProviderErrorType = NonNullable<ErrorFrame['providerErrorType']>;

export interface EngineUsage {
  inputTokens: number;
  outputTokens: number;
  model?: string;
  upstreamModel?: string;
}

export interface EngineMeta {
  conversationId?: string;
  /** Whether post-execution history cleanup ran (ephemeral garbage collection). */
  ephemeralCleaned?: boolean;
  /** Non-fatal notes for logs / diagnostics. */
  notes?: string[];
}

export interface EngineLogprobToken {
  token: string;
  logprob: number;
  top_logprobs?: Array<{ token: string; logprob: number }>;
}

export interface EngineEvents {
  onChunk(text: string): void;
  /** Optional: exact token ids for the chunk (enables V2.2 token-ID continuation). */
  onChunkTokens?(text: string, tokenIds: number[]): void;
  onUsage(usage: EngineUsage): void;
  onMeta(meta: EngineMeta): void;
  /** Per-token logprobs (when the task requested `compiled.logprobs`). */
  onLogprobs?(tokens: EngineLogprobToken[]): void;
}

export interface EngineOutcome {
  finishReason: 'stop' | 'length' | 'tool_calls' | 'content_filter';
  ttftMs: number;
  totalMs: number;
}

export class EngineError extends Error {
  readonly code: string;
  readonly httpStatus?: number;
  readonly providerErrorType: ProviderErrorType;
  readonly retryAfterMs?: number;
  readonly retryable: boolean;

  constructor(args: {
    code: string;
    message: string;
    httpStatus?: number;
    providerErrorType?: ProviderErrorType;
    retryAfterMs?: number;
    retryable?: boolean;
  }) {
    super(args.message);
    this.name = 'EngineError';
    this.code = args.code;
    this.httpStatus = args.httpStatus;
    this.providerErrorType = args.providerErrorType ?? 'unknown';
    this.retryAfterMs = args.retryAfterMs;
    this.retryable = args.retryable ?? true;
  }
}

export interface EngineContext {
  /** Base URLs of the upstream providers (mock providers in dev). */
  endpoints: {
    openai: string;
    anthropic: string;
    copilot: string;
    cloud: string;
  };
  /** Injectable fetch for tests. */
  fetchImpl?: typeof fetch;
}

export interface Engine {
  readonly mode: ExecutionMode;
  execute(task: TaskPayload, events: EngineEvents, signal: AbortSignal): Promise<EngineOutcome>;
}

/** Classify an upstream HTTP error body into a provider error type. */
export function classifyHttpError(status: number, bodyText: string): { type: ProviderErrorType; message: string } {
  let message = bodyText.slice(0, 500);
  let errType = '';
  try {
    const parsed = JSON.parse(bodyText) as { error?: { type?: string; message?: string; code?: string } | string; detail?: string };
    if (typeof parsed.error === 'string') {
      errType = parsed.error.toLowerCase();
      message = parsed.error;
    } else if (parsed.error && typeof parsed.error === 'object') {
      errType = String(parsed.error.type ?? parsed.error.code ?? '').toLowerCase();
      if (parsed.error.message) message = parsed.error.message;
    } else if (parsed.detail) {
      message = parsed.detail;
    }
  } catch {
    /* non-JSON body */
  }
  const lowered = `${errType} ${message}`.toLowerCase();
  if (
    lowered.includes('account_deactivated') ||
    lowered.includes('deactivated') ||
    lowered.includes('suspended') ||
    lowered.includes('banned')
  ) {
    return { type: 'account_deactivated', message };
  }
  if (status === 429 || lowered.includes('rate_limit') || lowered.includes('rate limit') || lowered.includes('too many requests') || lowered.includes('message limit')) {
    return { type: 'rate_limit', message };
  }
  if (lowered.includes('token_revoked') || lowered.includes('revoked') || lowered.includes('invalidated')) {
    return { type: 'auth', message };
  }
  if (status === 401 || lowered.includes('unauthorized') || lowered.includes('invalid_session') || lowered.includes('invalid_token') || lowered.includes('invalid_api_key')) {
    return { type: 'auth', message };
  }
  if (status === 403) return { type: 'forbidden', message };
  if (status >= 500) return { type: 'server_error', message };
  if (status === 408 || status === 504) return { type: 'timeout', message };
  if (status >= 400) return { type: 'bad_request', message };
  return { type: 'unknown', message };
}

export function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const secs = Number(header);
  if (Number.isFinite(secs) && secs >= 0) return Math.ceil(secs * 1000);
  const date = Date.parse(header);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return undefined;
}

/** Read a streaming response body line-by-line (SSE friendly). */
export async function* readLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        yield buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
      }
    }
    if (buf.length > 0) yield buf.replace(/\r$/, '');
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
}
