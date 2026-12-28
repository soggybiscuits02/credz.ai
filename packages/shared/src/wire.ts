/**
 * Wire protocol between the router and staker nodes.
 *
 * Transport: a single outbound TLS (or plain in dev) TCP connection dialed by
 * the staker node (works behind CGNAT/NAT), multiplexed with streams. Each
 * stream carries exactly one request/response exchange:
 *
 *   client→server (one line of JSON, newline terminated):
 *     { type: "hello", ... }            — session registration (slot announcer)
 *     { type: "task",  payload: {...} } — dispatch a task
 *     { type: "ping" }                  — application-level liveness probe
 *   server→client:
 *     newline-delimited JSON frames:
 *     { type: "hello_ack", ... }
 *     { type: "chunk", seq, data, ...}  — streamed response bytes
 *     { type: "usage", inputTokens, outputTokens }
 *     { type: "error", code, message, httpStatus?, retryAfterMs? }
 *     { type: "done" }
 *     { type: "pong" }
 *
 * All frames are JSON-encoded lines terminated with '\n'.
 */
import { z } from 'zod';

export const ExecutionModeSchema = z.enum([
  'SESSION_PROXY', // consumer web session via internal backend API (Engine A)
  'COPILOT', // GitHub Copilot ghu_ token path (Engine B)
  'CLOUD_CREDITS', // enterprise cloud credit sub-key (Engine C)
  'LOCAL_WEBGPU', // local open-weight model (Engine D)
  'PTU_SIDECAR', // enterprise in-VPC PTU connector (pull-only, OpenAI-native passthrough)
  'BYOK', // bring-your-own-key OpenAI-compatible endpoint (Engine F)
  'MOCK', // development/demo engine inside the node (no external calls)
]);
export type ExecutionMode = z.infer<typeof ExecutionModeSchema>;

export const EngineKindSchema = z.enum(['openai_web', 'anthropic_web', 'copilot', 'cloud', 'local', 'ptu', 'byok', 'mock']);
export type EngineKind = z.infer<typeof EngineKindSchema>;

export const HelloFrameSchema = z.object({
  type: z.literal('hello'),
  nodeId: z.string().min(1),
  wallet: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  version: z.string().default('1.0.0'),
  capabilities: z
    .object({
      engines: z.array(EngineKindSchema).default([]),
      hasWebgpu: z.boolean().default(false),
      vramGb: z.number().nonnegative().default(0),
      maxConcurrentStreams: z.number().int().min(1).max(64).default(2),
      models: z.array(z.string()).default([]),
      /** Simulated residential IP metadata when running in a sandbox. */
      region: z.string().optional(),
      asnType: z.enum(['residential', 'datacenter', 'unknown']).default('unknown'),
      /** Canonical TOPLOC execution profiles this node can serve (weight+quant+engine+arch). */
      profiles: z.array(z.string()).default([]),
      /** Whether this node supports token logprobs (TOPLOC commitments). */
      logprobs: z.boolean().default(false),
      /** Base64url CBOR COSE_Sign1 attestation document (Nitro/TDX enclave), if the node runs a TEE sidecar. */
      attestation: z.string().optional(),
      /** Base64url 32-byte nonce the node signed over (freshness); proof of liveness is the fresh timestamp. */
      attestationNonce: z.string().optional(),
    })
    .default({ engines: [], hasWebgpu: false, vramGb: 0, maxConcurrentStreams: 2, models: [], asnType: 'unknown', profiles: [], logprobs: false }),
  /** Lease slots: (sessionNullifier, engine) pairs this node is serving. */
  slots: z
    .array(
      z.object({
        slotId: z.string().min(1),
        sessionId: z.string().min(1),
        engine: EngineKindSchema,
        models: z.array(z.string()).default([]),
        /** Proof the node is authorised to lease this slot (hmac from the router). */
        leaseSig: z.string().optional(),
        /** When true, the node's local key will decrypt the sealed session blob. */
        sealed: z.boolean().default(false),
      }),
    )
    .default([]),
});
export type HelloFrame = z.infer<typeof HelloFrameSchema>;

export const HelloAckSchema = z.object({
  type: z.literal('hello_ack'),
  nodeId: z.string(),
  accepted: z.boolean(),
  heartbeatIntervalMs: z.number().int().positive().default(15_000),
  serverTimeMs: z.number(),
  reason: z.string().optional(),
});
export type HelloAck = z.infer<typeof HelloAckSchema>;

export const TaskPayloadSchema = z.object({
  /** Router-assigned unique task id */
  taskId: z.string().min(1),
  executionMode: ExecutionModeSchema,
  /** Canonical model id requested */
  targetModel: z.string().min(1),
  /** Slot the task runs on (binds account/session + quota window) */
  slotId: z.string().min(1),
  sessionId: z.string().min(1),
  /** Sealed session credentials (envelope JSON) — only when node holds the key */
  sealedCredentials: z.unknown().optional(),
  /** Raw provider credentials for cloud-credit engine (router-encrypted at rest, decrypted for dispatch) */
  credentials: z
    .object({
      provider: z.string().optional(),
      sessionToken: z.string().optional(),
      ghuToken: z.string().optional(),
      baseUrl: z.string().optional(),
      apiKey: z.string().optional(),
      orgId: z.string().optional(),
      extra: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
  /** The provider-ready payload (already compiled by the router's Virtual API Compiler). */
  compiled: z.object({
    /** Chat messages in the provider's native shape (or OpenAI shape for copilot/cloud) */
    messages: z.array(z.record(z.string(), z.unknown())).default([]),
    /** Plain prompt string for single-box consumer web endpoints */
    prompt: z.string().optional(),
    /** OpenAI-compatible tools (passed through for engines that support them) */
    tools: z.array(z.record(z.string(), z.unknown())).optional(),
    temperature: z.number().optional(),
    maxOutputTokens: z.number().int().positive().optional(),
    responseFormat: z.record(z.string(), z.unknown()).optional(),
    /** Whether the compiled prompt was wrapped in XML_SCHEMA_ENFORCED */
    wrapper: z.enum(['RAW', 'XML_SCHEMA_ENFORCED', 'OPENAI_NATIVE']).default('RAW'),
    stream: z.boolean().default(true),
    /** For LOCAL_WEBGPU: a local model id (llama etc.) */
    localModel: z.string().optional(),
    /** JSON Schema for constrained decoding (XGrammar FSM on vLLM/local engines). */
    jsonSchema: z.record(z.string(), z.unknown()).optional(),
    /** Ask the engine to return top-k token logprobs (for cascade confidence / TOPLOC). */
    logprobs: z.boolean().optional(),
    topLogprobs: z.number().int().min(0).max(20).optional(),
    /** Canonical execution profile the node must run (TOPLOC verification is profile-bound). */
    profileId: z.string().optional(),
    /**
     * Assistant prefill for deterministic prefix continuation (Mode A): the
     * engine continues generation after this exact text without re-emitting it.
     * V2.2 policy: this text path is only used on the SAME node (retry after
     * pre-first-byte or non-reasoning single-engine cases); cross-node
     * continuation uses `promptTokenIds` instead.
     */
    assistantPrefix: z.string().optional(),
    continueFinalMessage: z.boolean().optional(),
    /**
     * V2.2 strict token-ID continuation: raw integer token ids already emitted
     * to the buyer. Only set for cross-node resumption inside the same
     * ProfileID (identical tokenizer/weights/engine). Engines pass these
     * directly as `prompt_token_ids`, bypassing detokenize/retokenize.
     */
    promptTokenIds: z.array(z.number().int().nonnegative()).optional(),
    /**
     * Confidential task envelope: HPKE-sealed prompt material to the node's
     * attested enclave key. When present the node decrypts inside the enclave
     * and the router sends no plaintext prompt on the wire.
     */
    sealedPrompt: z
      .object({
        suite: z.number(),
        enc: z.string(),
        ct: z.string(),
        info: z.string(),
        aad: z.string(),
      })
      .optional(),
  }),
  timeoutMs: z.number().int().positive().default(120_000),
  /** Wall-clock ms when the task was created (for journaling) */
  createdAtMs: z.number().int().nonnegative(),
  /** Whether this is a canary task (always stripped by router before node sees; never set true over the wire) */
  isCanary: z.literal(false).default(false),
});
export type TaskPayload = z.infer<typeof TaskPayloadSchema>;

export const TaskFrameSchema = z.object({
  type: z.literal('task'),
  payload: TaskPayloadSchema,
});
export type TaskFrame = z.infer<typeof TaskFrameSchema>;

export const PingFrameSchema = z.object({ type: z.literal('ping'), ts: z.number().optional() });
export type PingFrame = z.infer<typeof PingFrameSchema>;

export const ClientFrameSchema = z.discriminatedUnion('type', [HelloFrameSchema, TaskFrameSchema, PingFrameSchema]);
export type ClientFrame = z.infer<typeof ClientFrameSchema>;

export const ChunkFrameSchema = z.object({
  type: z.literal('chunk'),
  seq: z.number().int().nonnegative(),
  /** Text delta (already provider text, e.g. SSE `data:` payload or raw token text) */
  data: z.string(),
  /** Optional provider SSE event pass-through (raw) */
  raw: z.string().optional(),
  /**
   * V2.2 token-ID continuation: exact token ids emitted in this delta when the
   * engine can supply them (vLLM nodes). Enables lossless mid-stream
   * resumption on another node with the SAME ProfileID (same tokenizer) by
   * passing `prompt_token_ids` — no text detokenize/retokenize roundtrip and
   * therefore no BPE boundary drift.
   */
  tokenIds: z.array(z.number().int().nonnegative()).optional(),
});
export type ChunkFrame = z.infer<typeof ChunkFrameSchema>;

/**
 * Per-token logprob stream for cascade confidence scoring (Tier-1 draft pass):
 * the node reports the top-k distribution for every generated token. Only
 * requested for draft/cascade tasks (not for every buyer request).
 */
export const LogprobsFrameSchema = z.object({
  type: z.literal('logprobs'),
  content: z
    .array(
      z.object({
        token: z.string(),
        logprob: z.number(),
        top_logprobs: z.array(z.object({ token: z.string(), logprob: z.number() })).optional(),
      }),
    )
    .max(8192),
});
export type LogprobsFrame = z.infer<typeof LogprobsFrameSchema>;

export const UsageFrameSchema = z.object({
  type: z.literal('usage'),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  /** Engine-reported model actually used */
  model: z.string().optional(),
  /** Fingerprint of the actual upstream (e.g. model slug in SSE) */
  upstreamModel: z.string().optional(),
});
export type UsageFrame = z.infer<typeof UsageFrameSchema>;

export const ErrorFrameSchema = z.object({
  type: z.literal('error'),
  code: z.string(),
  message: z.string(),
  httpStatus: z.number().int().optional(),
  /** Provider classification for the Coroner: rate limit vs ban vs other */
  providerErrorType: z.enum(['rate_limit', 'account_deactivated', 'auth', 'forbidden', 'server_error', 'timeout', 'bad_request', 'unknown', 'preempted']).optional(),
  retryAfterMs: z.number().int().nonnegative().optional(),
  /** True if failure occurred before any token was streamed (safe to retry elsewhere) */
  retryable: z.boolean().default(true),
  /** True when the node had already streamed at least one chunk before failing (commit boundary crossed). */
  committed: z.boolean().optional(),
});
export type ErrorFrame = z.infer<typeof ErrorFrameSchema>;

export const DoneFrameSchema = z.object({
  type: z.literal('done'),
  finishReason: z.enum(['stop', 'length', 'tool_calls', 'content_filter', 'error', 'upstream_preempted']).default('stop'),
  /** Duration breakdown for timing fingerprint checks */
  ttftMs: z.number().int().nonnegative().optional(),
  totalMs: z.number().int().nonnegative().optional(),
});
export type DoneFrame = z.infer<typeof DoneFrameSchema>;

export const PongFrameSchema = z.object({ type: z.literal('pong'), ts: z.number().optional() });
export type PongFrame = z.infer<typeof PongFrameSchema>;

/**
 * TOPLOC logit commitment: top-k token ids + logprobs at Fiat-Shamir–chosen
 * checkpoint indices over the finished output. Emitted by the node after
 * generation completes (before `usage`).
 */
export const ToplocCheckpointSchema = z.object({
  index: z.number().int().nonnegative(),
  top: z.array(z.object({ tokenId: z.number().int(), logprob: z.number() })).max(20),
});
export const LogprobCommitmentFrameSchema = z.object({
  type: z.literal('logprob_commitment'),
  v: z.literal(1).default(1),
  profileId: z.string(),
  outputTokenCount: z.number().int().nonnegative(),
  checkpoints: z.array(ToplocCheckpointSchema).max(32),
});
export type LogprobCommitmentFrame = z.infer<typeof LogprobCommitmentFrameSchema>;

export const MetaFrameSchema = z.object({
  type: z.literal('meta'),
  conversationId: z.string().optional(),
  ephemeralCleaned: z.boolean().optional(),
  notes: z.array(z.string()).optional(),
});
export type MetaFrame = z.infer<typeof MetaFrameSchema>;

/**
 * Enclave-signed execution receipt (V2.2): the TEE sidecar observes the
 * upstream HTTP call inside the attested boundary and signs the observation.
 * The router verifies the signature against the attested leaf certificate.
 */
export const ReceiptFrameSchema = z.object({
  type: z.literal('receipt'),
  body: z.object({
    v: z.literal(1),
    taskId: z.string(),
    upstreamStatus: z.number().int(),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    requestDigest: z.string(),
    responseDigest: z.string(),
    enclaveKeyId: z.string(),
    ts: z.number(),
    nonce: z.string(),
  }),
  sig: z.string(),
});
export type ReceiptFrame = z.infer<typeof ReceiptFrameSchema>;

export const ServerFrameSchema = z.discriminatedUnion('type', [
  ChunkFrameSchema,
  LogprobsFrameSchema,
  UsageFrameSchema,
  ErrorFrameSchema,
  DoneFrameSchema,
  PongFrameSchema,
  HelloAckSchema,
  MetaFrameSchema,
  LogprobCommitmentFrameSchema,
  ReceiptFrameSchema,
]);
export type ServerFrame = z.infer<typeof ServerFrameSchema>;

export function encodeFrame(frame: unknown): string {
  return JSON.stringify(frame) + '\n';
}

export function decodeFrame(line: string): ClientFrame | ServerFrame | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const obj = JSON.parse(trimmed) as { type?: string };
    if (!obj || typeof obj.type !== 'string') return null;
    if (obj.type === 'hello' || obj.type === 'task' || obj.type === 'ping' || obj.type === 'pong') {
      const r = ClientFrameSchema.safeParse(obj);
      return r.success ? r.data : (obj as ClientFrame);
    }
    const r = ServerFrameSchema.safeParse(obj);
    return r.success ? r.data : (obj as ServerFrame);
  } catch {
    return null;
  }
}

/** Line-buffered frame reader for a Node stream. */
export function createLineReader(onLine: (line: string) => void): { push(chunk: Buffer | string): void; flush(): void } {
  let buf = '';
  return {
    push(chunk: Buffer | string) {
      buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        onLine(line);
      }
    },
    flush() {
      if (buf.trim()) {
        onLine(buf);
        buf = '';
      }
    },
  };
}
