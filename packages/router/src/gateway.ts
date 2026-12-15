/**
 * TunnelGateway — accepts staker-node connections (outbound-dialed by nodes,
 * NAT/CGNAT friendly), tracks their multiplexed sessions and dispatches
 * tasks as individual streams.
 *
 * Each dispatch opens a mux stream, writes a `task` frame and resolves a
 * `TaskExecution` that collects streamed `chunk` / `usage` / `done` / `error`
 * frames. Multiple tasks may be in flight per node (bounded by the node's
 * advertised `maxConcurrentStreams`).
 */
import net from 'node:net';
import tls from 'node:tls';
import {
  acceptMux,
  JsonLineStream,
  MuxSession,
  type MuxStream,
} from '@credz/tunnel';
import {
  createLogger,
  type HelloFrame,
  type Logger,
  type TaskPayload,
  type UsageFrame,
  type ErrorFrame,
  type DoneFrame,
  type MetaFrame,
  type LogprobsFrame,
  type LogprobCommitmentFrame,
} from '@credz/shared';
import type { SignedExecutionReceipt } from '@credz/attest';

/** Wire form of the enclave-signed receipt (same shape as the attest package). */
type SignedReceipt = SignedExecutionReceipt & { type?: string };

export interface ConnectedNode {
  nodeId: string;
  wallet: string;
  session: MuxSession;
  hello: HelloFrame;
  connectedAt: number;
  lastSeenAt: number;
  inFlight: number;
  remoteAddress: string;
  /** Streams opened since connect. */
  streamsOpened: number;
}

export interface TaskStreamHandlers {
  onChunk(text: string): void;
  onMeta?(meta: MetaFrame): void;
}

export interface TaskStreamResult {
  chunks: string;
  /** Concatenated token ids emitted by the node, when it supplied them. */
  tokenIds?: number[];
  usage: UsageFrame | null;
  done: DoneFrame | null;
  meta: MetaFrame | null;
  error: ErrorFrame | null;
  ttftMs: number | null;
  /** Cascade confidence stream (top-k logprobs per token), when requested. */
  logprobs: LogprobsFrame | null;
  /** TOPLOC logit commitment over Fiat-Shamir checkpoint indices, when supplied. */
  commitment: LogprobCommitmentFrame | null;
  /** Enclave-signed execution receipt (V2.2), when the node runs a TEE sidecar. */
  receipt?: SignedReceipt | null;
}

export interface DispatchOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  onChunk?: (text: string) => void;
  /** Called with exact token ids when the node supplies them (V2.2 continuation). */
  onChunkTokens?: (text: string, tokenIds: number[] | undefined) => void;
  onMeta?: (meta: MetaFrame) => void;
  /** Fired when the router has received the first chunk (for slot quota accounting). */
  onFirstChunk?: () => void;
}

export interface GatewayConfig {
  host?: string;
  port: number;
  tls?: { key: string | Buffer; cert: string | Buffer };
  logger?: Logger;
  /** Heartbeat interval used to consider a connection stale. */
  staleAfterMs?: number;
  onHello?: (node: ConnectedNode) => void;
  onDisconnect?: (nodeId: string) => void;
}

export class TunnelGateway {
  private readonly config: GatewayConfig;
  private readonly logger: Logger;
  private readonly server: net.Server;
  private readonly nodes = new Map<string, ConnectedNode>();
  private readonly pendingByRemote = new Map<net.Socket, ConnectedNode>();
  private listening = false;
  private actualPort = 0;

  constructor(config: GatewayConfig) {
    this.config = config;
    this.logger = config.logger ?? createLogger('gateway', 'info');
    if (config.tls) {
      this.server = tls.createServer({ key: config.tls.key, cert: config.tls.cert }, (sock) => this.onConnection(sock as net.Socket & tls.TLSSocket));
    } else {
      this.server = net.createServer((sock) => this.onConnection(sock));
    }
    this.server.on('error', (err) => this.logger.warn(`gateway server error: ${err.message}`));
  }

  get port(): number {
    return this.actualPort || this.config.port;
  }

  start(): Promise<{ port: number }> {
    return this.startOn(this.config.port, this.config.host ?? '0.0.0.0');
  }

  /** Listen on an explicit port/host (0 picks a free port). */
  startOn(port: number, host = '0.0.0.0'): Promise<{ port: number }> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => {
        this.server.off('error', reject);
        this.listening = true;
        const addr = this.server.address();
        this.actualPort = typeof addr === 'object' && addr ? addr.port : port;
        this.logger.info(`gateway listening on ${host}:${this.actualPort}${this.config.tls ? ' (TLS)' : ''}`);
        resolve({ port: this.actualPort });
      });
    });
  }

  async close(): Promise<void> {
    if (!this.listening) return;
    for (const node of this.nodes.values()) node.session.close();
    this.nodes.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.listening = false;
  }

  private onConnection(sock: net.Socket): void {
    const remoteAddress = sock.remoteAddress ?? 'unknown';
    let nodeRef: ConnectedNode | null = null;

    const session = acceptMux(sock, {
      keepAliveIntervalMs: 15_000,
      onStream: (stream) => {
        // The first stream from a new connection must be a `hello`.
        if (!nodeRef) {
          void this.handleHello(stream, sock, session, remoteAddress).then((node) => {
            if (node) nodeRef = node;
          });
        } else {
          // Unexpected router-inbound stream on node's session; ignore politely.
          stream.abort('unexpected stream');
        }
      },
      onClose: () => {
        if (nodeRef) {
          this.nodes.delete(nodeRef.nodeId);
          nodeRef.session = session;
          this.logger.debug(`node ${nodeRef.nodeId} disconnected`);
          this.config.onDisconnect?.(nodeRef.nodeId);
        }
      },
    });
    void this.pendingByRemote;
    void session;
  }

  private async handleHello(stream: MuxStream, sock: net.Socket, session: MuxSession, remoteAddress: string): Promise<ConnectedNode | null> {
    const reader = new JsonLineStream(stream);
    try {
      const frame = await reader.nextJson<Partial<HelloFrame> & { type?: string }>();
      if (!frame || frame.type !== 'hello' || !frame.nodeId || !frame.wallet) {
        reader.writeJson({ type: 'hello_ack', nodeId: '', accepted: false, heartbeatIntervalMs: 15000, serverTimeMs: Date.now(), reason: 'expected hello frame' });
        reader.end();
        return null;
      }
      const hello = frame as HelloFrame;
      // Replace any previous connection from the same node id.
      const existing = this.nodes.get(hello.nodeId);
      if (existing) {
        this.logger.info(`node ${hello.nodeId} reconnected; replacing previous session`);
        this.nodes.delete(hello.nodeId);
        existing.session.close();
      }
      const node: ConnectedNode = {
        nodeId: hello.nodeId,
        wallet: hello.wallet,
        session,
        hello,
        connectedAt: Date.now(),
        lastSeenAt: Date.now(),
        inFlight: 0,
        remoteAddress,
        streamsOpened: 0,
      };
      this.nodes.set(hello.nodeId, node);
      reader.writeJson({ type: 'hello_ack', nodeId: hello.nodeId, accepted: true, heartbeatIntervalMs: 15000, serverTimeMs: Date.now() });
      reader.end();
      this.logger.info(`node ${hello.nodeId} connected (wallet ${hello.wallet.slice(0, 10)}…, engines ${hello.capabilities?.engines?.join(',') ?? 'none'}, slots ${hello.slots?.length ?? 0})`);
      this.config.onHello?.(node);
      return node;
    } catch (err) {
      this.logger.warn(`hello failed: ${(err as Error).message}`);
      try {
        reader.end();
      } catch {
        /* ignore */
      }
      return null;
    }
  }

  getNode(nodeId: string): ConnectedNode | null {
    return this.nodes.get(nodeId) ?? null;
  }

  listNodes(): ConnectedNode[] {
    return Array.from(this.nodes.values());
  }

  hasCapacity(node: ConnectedNode): boolean {
    const max = Math.max(1, node.hello.capabilities?.maxConcurrentStreams ?? 2);
    return node.inFlight < max && !node.session.isClosed;
  }

  /**
   * Dispatch a task down a node's tunnel and collect its streamed response.
   * Resolves when the node sends `done`/`error` or the stream ends.
   */
  dispatch(node: ConnectedNode, payload: TaskPayload, opts: DispatchOptions = {}): Promise<TaskStreamResult> {
    return new Promise<TaskStreamResult>((resolve) => {
      if (node.session.isClosed || node.session.isClosed) {
        resolve({ chunks: '', usage: null, done: null, meta: null, error: { type: 'error', code: 'node_disconnected', message: 'node disconnected', retryable: true }, ttftMs: null, logprobs: null, commitment: null });
        return;
      }
      let stream: MuxStream;
      try {
        stream = node.session.open();
      } catch (err) {
        resolve({ chunks: '', usage: null, done: null, meta: null, error: { type: 'error', code: 'open_stream_failed', message: (err as Error).message, retryable: true }, ttftMs: null, logprobs: null, commitment: null });
        return;
      }
      node.inFlight++;
      node.streamsOpened++;
      node.lastSeenAt = Date.now();
      const reader = new JsonLineStream(stream);
      let chunks = '';
      let tokenIds: number[] | null = null;
      let usage: UsageFrame | null = null;
      let done: DoneFrame | null = null;
      let meta: MetaFrame | null = null;
      let logprobs: LogprobsFrame | null = null;
      let commitment: LogprobCommitmentFrame | null = null;
      let receipt: SignedReceipt | null = null;
      let error: ErrorFrame | null = null;
      let ttftMs: number | null = null;
      let finished = false;
      const started = Date.now();
      let timer: NodeJS.Timeout | null = null;

      const finish = () => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        node.inFlight = Math.max(0, node.inFlight - 1);
        try {
          if (!stream.writableEnded) stream.end();
        } catch {
          /* ignore */
        }
        if (!error && !done) {
          // Stream ended without an explicit terminator: treat as truncated success if we have text.
          if (chunks.length > 0) {
            done = { type: 'done', finishReason: 'stop', totalMs: Date.now() - started };
          } else {
            error = { type: 'error', code: 'stream_closed', message: 'node stream closed without a response', retryable: true };
          }
        }
        resolve({ chunks, ...(tokenIds ? { tokenIds } : {}), usage, done, meta, error, ttftMs, logprobs, commitment, ...(receipt ? { receipt } : {}) });
      };

      const onAbort = () => {
        error = { type: 'error', code: 'aborted', message: 'dispatch aborted', retryable: true };
        try {
          stream.abort('aborted');
        } catch {
          /* ignore */
        }
        finish();
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });

      const timeoutMs = opts.timeoutMs ?? payload.timeoutMs ?? 120_000;
      timer = setTimeout(() => {
        error = { type: 'error', code: 'timeout', message: `node did not respond within ${timeoutMs}ms`, providerErrorType: 'timeout', retryable: true };
        try {
          stream.abort('timeout');
        } catch {
          /* ignore */
        }
        finish();
      }, timeoutMs);

      void (async () => {
        try {
          reader.writeJson({ type: 'task', payload });
        } catch (err) {
          error = { type: 'error', code: 'send_failed', message: (err as Error).message, retryable: true };
          finish();
          return;
        }
        for (;;) {
          const frame = await reader.nextJson<Record<string, unknown> & { type?: string }>();
          if (frame === null) {
            finish();
            return;
          }
          switch (frame.type) {
            case 'chunk': {
              const data = typeof frame.data === 'string' ? frame.data : '';
              if (data) {
                if (ttftMs === null) {
                  ttftMs = Date.now() - started;
                  opts.onFirstChunk?.();
                }
                chunks += data;
                const tids = Array.isArray(frame.tokenIds) ? (frame.tokenIds as number[]) : undefined;
                if (tids && tids.length > 0) {
                  if (!tokenIds) tokenIds = [];
                  tokenIds.push(...tids);
                }
                opts.onChunkTokens ? opts.onChunkTokens(data, tids) : opts.onChunk?.(data);
              }
              break;
            }
            case 'meta':
              meta = frame as unknown as MetaFrame;
              opts.onMeta?.(meta);
              break;
            case 'logprobs':
              logprobs = frame as unknown as LogprobsFrame;
              break;
            case 'logprob_commitment':
              commitment = frame as unknown as LogprobCommitmentFrame;
              break;
            case 'receipt':
              receipt = frame as unknown as SignedReceipt;
              break;
            case 'usage':
              usage = frame as unknown as UsageFrame;
              break;
            case 'done':
              done = frame as unknown as DoneFrame;
              finish();
              return;
            case 'error':
              error = frame as unknown as ErrorFrame;
              finish();
              return;
            default:
              break;
          }
        }
      })();
    });
  }
}
