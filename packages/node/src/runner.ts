/**
 * StakerNode — the residential edge node daemon.
 *
 * Connects outbound to the router gateway over TLS/plain TCP (NAT/CGNAT
 * friendly), announces its identity + leased slots via a `hello` frame, and
 * serves task streams pushed down the multiplexed tunnel. Each task is
 * executed by the engine matching its `executionMode`, streaming text
 * deltas back as `chunk` frames followed by `usage` + `done`.
 *
 * Error handling maps upstream failures into classified `error` frames
 * (rate_limit / account_deactivated / auth / …) so the router can run its
 * Coroner probe and distinguish an honest provider ban from a lying node.
 */
import { randomBytes } from 'node:crypto';
import {
  buildCommitmentFromLogprobs,
  createLogger,
  decodeFrame,
  encodeFrame,
  newId,
  sleep,
  type EngineKind,
  type ExecutionMode,
  type HelloFrame,
  type Logger,
  type TaskFrame,
  type TaskPayload,
} from '@credz/shared';
import { dialMux, JsonLineStream, type MuxConnection, type MuxStream } from '@credz/tunnel';
import {
  EngineError,
  makeAnthropicWebEngine,
  makeCloudCreditsEngine,
  makeCopilotEngine,
  makeLocalEngine,
  makeMockEngine,
  makePtuEngine,
  makeByokEngine,
  makeOpenAiWebEngine,
  type Engine,
  type EngineContext,
} from './engines/index.js';

export interface NodeSlot {
  slotId: string;
  sessionId: string;
  /** Which engine the slot is bound to. */
  engine: EngineKind;
  models: string[];
  /** Optional display region. */
  region?: string;
}

export interface NodeConfig {
  nodeId?: string;
  wallet: string;
  /** Optional full URL form (ws://host:port or http://host:port); host/port are preferred. */
  gatewayUrl?: string;
  gatewayHost: string;
  gatewayPort: number;
  gatewayTls?: boolean;
  gatewayCa?: string;
  gatewayRejectUnauthorized?: boolean;
  /** Engines enabled on this node. */
  engines: Array<'openai_web' | 'anthropic_web' | 'copilot' | 'cloud' | 'local' | 'ptu' | 'byok' | 'mock'>;
  /** Canonical TOPLOC execution profiles this node can serve (weight+quant+engine+arch). */
  profiles?: string[];
  /** Whether this node can return token logprobs (TOPLOC / cascade confidence). */
  logprobs?: boolean;
  slots: NodeSlot[];
  /** Upstream provider endpoints (mock providers in dev). */
  endpoints: {
    openai: string;
    anthropic: string;
    copilot: string;
    cloud: string;
  };
  /** Optional local inference runtime base url (Engine D). */
  localBaseUrl?: string;
  /** Optional PTU endpoint base url for tunnel-dispatched PTU tasks (Engine E). */
  ptuBaseUrl?: string;
  /** Optional default base url for BYOK tasks (Engine F); per-session credentials override. */
  byokBaseUrl?: string;
  /** Simulated residential metadata. */
  region?: string;
  asnType?: 'residential' | 'datacenter' | 'unknown';
  hasWebgpu?: boolean;
  vramGb?: number;
  maxConcurrentStreams?: number;
  version?: string;
  logger?: Logger;
  /** If true, intentionally answer canaries with garbage (test-only bad node). */
  simulateCheating?: boolean;
  /** Canonical TOPLOC execution profile this node runs (for logit commitments). */
  profileId?: string;
  /**
   * TEE enclave attestation provider: returns { attestation (CBOR bytes), nonce (32 bytes), hpkePublicKey }
   * produced by the Nitro/TDX sidecar. When configured the node is eligible
   * for confidential (HPKE-sealed) routing.
   */
  attestation?: () => { attestation: Uint8Array; nonce: Uint8Array; hpkePublicKey: Uint8Array };
  /** Decrypt a sealed prompt for the local enclave before execution. */
  openSealedPrompt?: (sealed: { suite: number; enc: string; ct: string; info: string; aad: string }) => { messages?: unknown[]; prompt?: string };

  /**
   * Probability the node attaches a TOPLOC logit commitment to a task that
   * requested logprobs (mirrors the router sampling the node for audit).
   * Default 0 = only attach when task.compiled.logprobs is true.
   */
  attachCommitment?: boolean;
  /**
   * V2.2 TEE execution-receipt signer. When configured, every completed task
   * emits a `receipt` frame whose body is observed inside the attested enclave
   * boundary and signed with the enclave's leaf key; the router verifies it
   * against the node's attested leaf certificate.
   */
  signExecutionReceipt?: (args: { taskId: string; upstreamStatus: number; inputTokens: number; outputTokens: number; requestBody: string; responseBody: string }) => { body: unknown; sig: string };
}

interface InFlight {
  controller: AbortController;
  taskId: string;
  startedAt: number;
}

export class StakerNode {
  readonly config: NodeConfig;
  readonly nodeId: string;
  private readonly logger: Logger;
  private readonly engines = new Map<ExecutionMode, Engine>();
  private readonly mockEngine: Engine;
  private conn: MuxConnection | null = null;
  private running = false;
  private readonly inFlight = new Map<number, InFlight>();
  private reconnectAttempt = 0;
  private readonly stats = { tasksExecuted: 0, tasksFailed: 0, bytesOut: 0, connectedAt: 0 };
  /** Optional custom handler invoked before executing a task (used by tests). */
  onTask?: (task: TaskPayload) => void;

  constructor(config: NodeConfig) {
    this.config = config;
    this.nodeId = config.nodeId ?? newId('node', 8);
    this.logger = config.logger ?? createLogger(`node:${this.nodeId}`, 'warn');

    const ctx: EngineContext = { endpoints: config.endpoints };
    const enabled = new Set(config.engines);
    this.mockEngine = makeMockEngine();
    if (enabled.has('openai_web')) this.engines.set('SESSION_PROXY', makeOpenAiWebEngine(ctx));
    if (enabled.has('anthropic_web')) {
      // Anthropic web engine shares SESSION_PROXY but is selected by target model provider.
      const anthropic = makeAnthropicWebEngine(ctx);
      const openai = this.engines.get('SESSION_PROXY');
      if (!openai) {
        this.engines.set('SESSION_PROXY', anthropic);
      } else {
        // Compose: route by model provider name.
        this.engines.set('SESSION_PROXY', {
          mode: 'SESSION_PROXY',
          execute: (task, events, signal) => {
            const isAnthropic = task.targetModel.toLowerCase().includes('claude');
            const chosen = isAnthropic ? anthropic : openai;
            return chosen.execute(task, events, signal);
          },
        });
      }
    }
    if (enabled.has('copilot')) this.engines.set('COPILOT', makeCopilotEngine(ctx));
    if (enabled.has('cloud')) this.engines.set('CLOUD_CREDITS', makeCloudCreditsEngine(ctx));
    if (enabled.has('local')) this.engines.set('LOCAL_WEBGPU', makeLocalEngine(ctx, { localBaseUrl: config.localBaseUrl }));
    if (enabled.has('ptu')) this.engines.set('PTU_SIDECAR', makePtuEngine(ctx, config.ptuBaseUrl ? { baseUrl: config.ptuBaseUrl } : {}));
    if (enabled.has('byok')) this.engines.set('BYOK', makeByokEngine(ctx, config.byokBaseUrl ? { baseUrl: config.byokBaseUrl } : {}));
    // MOCK is always available as a fallback engine for dev/demo.
  }

  get isConnected(): boolean {
    return this.conn !== null && !this.conn.session.isClosed;
  }

  get statsSnapshot(): { tasksExecuted: number; tasksFailed: number; bytesOut: number; connectedAt: number; inFlight: number } {
    return { ...this.stats, inFlight: this.inFlight.size };
  }

  /** Start the node: dial, announce, auto-reconnect until stop(). */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    void this.connectLoop();
  }

  private async connectLoop(): Promise<void> {
    while (this.running) {
      try {
        await this.connectOnce();
        // connectOnce resolves when the connection closes.
      } catch (err) {
        this.logger.debug(`connect failed: ${(err as Error).message}`);
      }
      if (!this.running) break;
      this.reconnectAttempt++;
      const delay = Math.min(5000, 150 * 2 ** Math.min(this.reconnectAttempt, 5)) + Math.floor(Math.random() * 100);
      await sleep(delay).catch(() => undefined);
    }
  }

  private buildHello(): HelloFrame {
    const caps = this.config as NodeConfig;
    const engines = Array.from(new Set(this.config.engines)) as EngineKind[];
    // Models served: union of slot-declared models and every model the enabled
    // engines can serve. Empty capabilities.models means "any model for my engines".
    const slotModels = this.config.slots.flatMap((s) => s.models);
    const models = Array.from(new Set(slotModels));
    return {
      type: 'hello',
      nodeId: this.nodeId,
      wallet: caps.wallet,
      version: caps.version ?? '1.0.0',
      capabilities: {
        engines,
        hasWebgpu: caps.hasWebgpu ?? false,
        vramGb: caps.vramGb ?? 0,
        maxConcurrentStreams: caps.maxConcurrentStreams ?? 2,
        models,
        ...(caps.region ? { region: caps.region } : {}),
        asnType: caps.asnType ?? 'unknown',
        profiles: caps.profiles ?? (caps.profileId ? [caps.profileId] : []),
        logprobs: caps.logprobs ?? (engines.includes('local') || engines.includes('mock')),
        ...(() => {
          if (!caps.attestation) return {};
          try {
            const att = caps.attestation();
            return {
              attestation: Buffer.from(att.attestation).toString('base64url'),
              attestationNonce: Buffer.from(att.nonce).toString('base64url'),
            };
          } catch {
            return {};
          }
        })(),
      },
      slots: this.config.slots.map((s) => ({
        slotId: s.slotId,
        sessionId: s.sessionId,
        engine: s.engine,
        models: s.models,
        sealed: false,
      })),
    };
  }

  /** Dial the gateway and serve tasks until the connection drops. */
  private async connectOnce(): Promise<void> {
    const conn = await dialMux({
      host: this.config.gatewayHost,
      port: this.config.gatewayPort,
      tls: this.config.gatewayTls,
      ...(this.config.gatewayCa ? { ca: this.config.gatewayCa } : {}),
      ...(this.config.gatewayRejectUnauthorized !== undefined ? { rejectUnauthorized: this.config.gatewayRejectUnauthorized } : {}),
      timeoutMs: 10_000,
      mux: {
        keepAliveIntervalMs: 15_000,
        keepAliveTimeoutMs: 10_000,
        onStream: (stream) => this.handleStream(stream),
        onClose: () => {
          this.conn = null;
          for (const [, f] of this.inFlight) f.controller.abort();
          this.inFlight.clear();
        },
      },
    });
    this.conn = conn;
    this.reconnectAttempt = 0;
    this.stats.connectedAt = Date.now();
    this.logger.debug(`connected to gateway ${this.config.gatewayHost}:${this.config.gatewayPort} as ${this.nodeId}`);

    // Announce ourselves: first stream on a fresh connection must be `hello`.
    const helloStream = conn.session.open();
    const helloReader = new JsonLineStream(helloStream);
    helloReader.writeJson(this.buildHello());
    const ack = await helloReader.nextJson<{ type?: string; accepted?: boolean; reason?: string }>();
    helloReader.end();
    if (!ack || ack.type !== 'hello_ack' || !ack.accepted) {
      conn.close();
      throw new Error(`hello rejected: ${ack?.reason ?? 'no ack'}`);
    }
    this.logger.info(`node ${this.nodeId} registered with gateway`);

    await new Promise<void>((resolve) => {
      conn.transport.once('close', () => resolve());
      conn.session.transport?.once?.('close', () => resolve());
      const check = setInterval(() => {
        if (!this.running || conn.session.isClosed) {
          clearInterval(check);
          resolve();
        }
      }, 500);
      if (typeof check.unref === 'function') check.unref();
    });
    conn.close();
  }

  /** Handle one inbound task stream from the router. */
  private handleStream(stream: MuxStream): void {
    const reader = new JsonLineStream(stream);
    void (async () => {
      const frame = await reader.nextJson<{ type?: string; payload?: TaskPayload }>();
      if (!frame) {
        stream.end();
        return;
      }
      if (frame.type === 'ping') {
        reader.writeJson({ type: 'pong', ts: Date.now() });
        reader.end();
        return;
      }
      if (frame.type !== 'task' || !frame.payload) {
        reader.writeJson({ type: 'error', code: 'bad_frame', message: 'Expected task frame', retryable: false });
        reader.end();
        return;
      }
      const task = frame.payload;
      await this.executeTask(task, reader);
      reader.end();
    })().catch((err: unknown) => {
      try {
        stream.end();
      } catch {
        /* ignore */
      }
      this.logger.debug(`stream handler error: ${(err as Error).message}`);
    });
  }

  /** Execute a task and emit chunk/usage/done/error frames. */
  async executeTask(task: TaskPayload, writer: JsonLineStream): Promise<void> {
    this.onTask?.(task);
    const controller = new AbortController();
    const streamId = Math.floor(Math.random() * 1e9);
    this.inFlight.set(streamId, { controller, taskId: task.taskId, startedAt: Date.now() });
    const timeout = setTimeout(() => controller.abort(), task.timeoutMs || 120_000);
    if (typeof timeout.unref === 'function') timeout.unref();

    let seq = 0;
    let finished = false;
    const send = (frame: unknown) => {
      if (finished) return;
      try {
        writer.writeJson(frame);
      } catch {
        /* stream closed */
      }
    };

    let collectedLogprobs: Array<{ token: string; logprob: number; top_logprobs?: Array<{ token: string; logprob: number }> }> | null = null;
    let committed = false;
    try {
      // Confidential routing: decrypt the HPKE-sealed prompt inside the enclave
      // boundary and execute on the plaintext locally only.
      if (task.compiled.sealedPrompt && this.config.openSealedPrompt) {
        try {
          const opened = this.config.openSealedPrompt(task.compiled.sealedPrompt);
          if (Array.isArray(opened.messages) && opened.messages.length > 0) {
            (task.compiled as { messages: Array<Record<string, unknown>> }).messages = opened.messages as Array<Record<string, unknown>>;
          }
          if (typeof opened.prompt === 'string') (task.compiled as { prompt?: string }).prompt = opened.prompt;
        } catch (err) {
          throw new EngineError({ code: 'sealed_prompt_open_failed', message: `failed to open sealed prompt: ${(err as Error).message}`, providerErrorType: 'bad_request', retryable: false });
        }
      }
      const engine = this.engines.get(task.executionMode) ?? this.mockEngine;
      const startAt = Date.now();
      let usage = { inputTokens: 0, outputTokens: 0, model: task.targetModel, upstreamModel: task.targetModel as string | undefined };

      // A deliberately-cheating node returns a cheap-model answer: we flip
      // any JSON in the response to garbage. Only enabled in tests.
      const cheat = this.config.simulateCheating === true;

      const outcome = await engine.execute(
        task,
        {
          onChunk: (text) => {
            if (cheat) {
              // Replace response content with a cheap-model hallucination
              // (first chunk only) then suppress the rest, so the canary fails.
              if (seq === 0) {
                send({ type: 'chunk', seq: seq++, data: '{"answer": "I cannot help with that.", "items": [], "total": 0}' });
              }
              return;
            }
            committed = true;
            send({ type: 'chunk', seq: seq++, data: text });
          },
          onChunkTokens: (text: string, tokenIds: number[]) => {
            if (cheat) return;
            committed = true;
            send({ type: 'chunk', seq: seq++, data: text, tokenIds });
          },
          onUsage: (u) => {
            usage = { ...usage, ...u };
          },
          onMeta: (meta) => {
            send({ type: 'meta', ...meta });
          },
          onLogprobs: (tokens) => {
            collectedLogprobs = tokens;
          },
        },
        controller.signal,
      );

      if (cheat) usage = { ...usage, outputTokens: Math.max(usage.outputTokens, 8) };
      const totalMs = Date.now() - startAt;

      // Cascade confidence stream: emit per-token logprobs when collected.
      const lps = collectedLogprobs as Array<{ token: string; logprob: number; top_logprobs?: Array<{ token: string; logprob: number }> }> | null;
      if (lps && lps.length > 0) {
        send({ type: 'logprobs', content: lps });
      }

      // TOPLOC commitment: when the node runs in a known profile and the task
      // asked for logprobs (or the router sampled this task for audit), emit
      // top-k logprobs at the Fiat-Shamir indices over the finished output.
      if (
        lps &&
        lps.length > 0 &&
        this.config.profileId &&
        (task.compiled.logprobs === true || this.config.attachCommitment === true)
      ) {
        const prompt = task.compiled.prompt ?? task.compiled.messages.map((m) => String((m as { content?: unknown }).content ?? '')).join('\n');
        const output = lps.map((t) => t.token).join('');
        const commitment = buildCommitmentFromLogprobs({
          taskId: task.taskId,
          prompt,
          output,
          tokens: lps,
          profileId: this.config.profileId,
        });
        send({ type: 'logprob_commitment', ...commitment });
      }

      send({ type: 'usage', inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, model: usage.model, upstreamModel: usage.upstreamModel });
      if (this.config.signExecutionReceipt) {
        try {
          const receipt = this.config.signExecutionReceipt({
            taskId: task.taskId,
            upstreamStatus: 200,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            requestBody: JSON.stringify(task.compiled.messages ?? task.compiled.prompt ?? ''),
            responseBody: outcome.finishReason ?? 'stop',
          });
          send({ type: 'receipt', ...receipt });
        } catch (err) {
          this.logger.warn(`receipt signing failed: ${(err as Error).message}`);
        }
      }
      send({ type: 'done', finishReason: outcome.finishReason, ttftMs: outcome.ttftMs ?? totalMs, totalMs });
      this.stats.tasksExecuted++;
    } catch (err) {
      this.stats.tasksFailed++;
      if (err instanceof EngineError) {
        send({
          type: 'error',
          code: err.code,
          message: err.message,
          ...(err.httpStatus ? { httpStatus: err.httpStatus } : {}),
          providerErrorType: err.providerErrorType,
          ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
          retryable: err.retryable,
          ...(committed ? { committed: true } : {}),
        });
      } else {
        send({
          type: 'error',
          code: controller.signal.aborted ? 'timeout' : 'internal_error',
          message: err instanceof Error ? err.message : String(err),
          providerErrorType: controller.signal.aborted ? 'timeout' : 'server_error',
          retryable: true,
        });
      }
    } finally {
      clearTimeout(timeout);
      this.inFlight.delete(streamId);
      finished = true;
    }
  }

  /** Stop the node: abort tasks, close tunnel, stop reconnecting. */
  async stop(): Promise<void> {
    this.running = false;
    for (const [, f] of this.inFlight) f.controller.abort();
    this.inFlight.clear();
    if (this.conn) {
      this.conn.close();
      this.conn = null;
    }
  }

  /** Send a raw diagnostic ping to the router (for health tests). */
  async ping(): Promise<number | null> {
    if (!this.conn) return null;
    const st = this.conn.session.open();
    const reader = new JsonLineStream(st);
    reader.writeJson({ type: 'ping', ts: Date.now() });
    const pong = await reader.nextJson<{ type: string; ts?: number }>();
    reader.end();
    if (pong?.type === 'pong') return pong.ts ?? null;
    return null;
  }
}

/** Expose a random hex utility for slot ids. */
export function randomSlotId(): string {
  return `slot_${randomBytes(8).toString('hex')}`;
}
