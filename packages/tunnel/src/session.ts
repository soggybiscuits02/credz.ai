/**
 * MuxSession — yamux-compatible session (see protocol.ts framing).
 *
 * The dialer of the TCP/TLS connection is the session *client* (odd stream
 * ids) and the acceptor is the session *server* (even stream ids). Opening a
 * stream is always local; accepting happens via the `onStream` callback.
 *
 * The transport is injected as a Duplex (a `tls.TLSSocket` in production).
 */
import { Duplex } from 'node:stream';
import {
  HEADER_LEN,
  MAX_FRAME_PAYLOAD,
  PROTOCOL_VERSION,
  Type,
  Flag,
  GoAwayCode,
  decodeHeader,
  encodeFrame,
  encodeHeader,
  isFlagSet,
  type FrameType,
} from './protocol.js';
import { MuxStream, type StreamState } from './stream.js';

export interface MuxOptions {
  /** True for the side that initiated the TCP/TLS connection. */
  isClient: boolean;
  /** Inactivity keepalive ping interval (ms). 0 disables. */
  keepAliveIntervalMs?: number;
  /** Time to wait for a ping ACK before declaring the session dead. */
  keepAliveTimeoutMs?: number;
  /** Maximum number of concurrently tracked streams before RST. */
  acceptBacklog?: number;
  onStream?: (stream: MuxStream) => void;
  onClose?: (error?: Error) => void;
}

const DEFAULT_KEEPALIVE_MS = 15_000;
const DEFAULT_KEEPALIVE_TIMEOUT_MS = 10_000;
const DEFAULT_BACKLOG = 1024;

export class MuxSession {
  readonly isClient: boolean;
  /** Set by the facade once constructed. */
  transport!: Duplex;

  private nextStreamID: number;
  private readonly streams = new Map<number, MuxStream>();
  private readonly options: Required<Omit<MuxOptions, 'onStream' | 'onClose'>> & Pick<MuxOptions, 'onStream' | 'onClose'>;

  private closed = false;
  private buffer: Buffer = Buffer.alloc(0);
  private pingSeq = 0;
  private lastPongAt = Date.now();
  private keepAliveTimer: NodeJS.Timeout | null = null;
  private keepAlivePending: { seq: number; sentAt: number } | null = null;

  constructor(options: MuxOptions) {
    this.isClient = options.isClient;
    this.nextStreamID = options.isClient ? 1 : 2;
    this.options = {
      isClient: options.isClient,
      keepAliveIntervalMs: options.keepAliveIntervalMs ?? DEFAULT_KEEPALIVE_MS,
      keepAliveTimeoutMs: options.keepAliveTimeoutMs ?? DEFAULT_KEEPALIVE_TIMEOUT_MS,
      acceptBacklog: options.acceptBacklog ?? DEFAULT_BACKLOG,
      onStream: options.onStream,
      onClose: options.onClose,
    };
    this.lastPongAt = Date.now();
  }

  /** Wire up the transport and start processing frames + keepalive. */
  attach(transport: Duplex): void {
    this.transport = transport;
    transport.on('data', (chunk: Buffer) => this.onBytes(chunk));
    transport.on('error', (err) => this.teardown(err));
    transport.on('close', () => this.teardown(new Error('transport closed')));
    transport.on('end', () => this.teardown(new Error('transport ended')));
    this.startKeepAlive();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get streamCount(): number {
    return this.streams.size;
  }

  /** Open a new stream (local-initiated). */
  open(): MuxStream {
    const id = this.nextStreamID;
    this.nextStreamID += 2;
    const stream = new MuxStream(this, id, 'init');
    this.streams.set(id, stream);
    stream.once('close', () => {
      if (this.streams.get(id) === stream && stream.state === 'closed') this.streams.delete(id);
    });
    return stream;
  }

  /** Low-level frame writer (used by streams). Never throws on closed transport. */
  sendFrame(type: FrameType, flags: number, streamID: number, length: number, payload?: Buffer): void {
    if (this.closed || !this.transport || this.transport.destroyed || this.transport.writableEnded) return;
    try {
      this.transport.write(encodeFrame(type, flags, streamID, length, payload));
    } catch {
      /* transport errors surface through the error listener */
    }
  }

  removeStream(id: number, rst: boolean): void {
    const s = this.streams.get(id);
    if (!s) return;
    this.streams.delete(id);
    if (rst) this.sendFrame(Type.WindowUpdate, Flag.RST, id, 0);
  }

  private onBytes(chunk: Buffer): void {
    if (this.closed) return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= HEADER_LEN) {
      const hdr = decodeHeader(this.buffer);
      if (hdr.version !== PROTOCOL_VERSION) {
        this.protocolError(`unsupported protocol version ${hdr.version}`);
        return;
      }
      if (hdr.type === Type.Data && hdr.length > MAX_FRAME_PAYLOAD) {
        this.protocolError(`frame payload ${hdr.length} exceeds max ${MAX_FRAME_PAYLOAD}`);
        return;
      }
      // Only Data frames carry a payload; for other types `length` is a value
      // (window delta, ping sequence, goaway code) and occupies no wire bytes.
      const payloadLen = hdr.type === Type.Data ? hdr.length : 0;
      const total = HEADER_LEN + payloadLen;
      if (this.buffer.length < total) return;
      const payload = payloadLen > 0 ? Buffer.from(this.buffer.subarray(HEADER_LEN, total)) : Buffer.alloc(0);
      this.buffer = this.buffer.subarray(total);
      this.handleFrame(hdr.type, hdr.flags, hdr.streamID, hdr.length, payload);
      if (this.closed) return;
    }
  }

  private handleFrame(type: FrameType, flags: number, streamID: number, length: number, payload: Buffer): void {
    switch (type) {
      case Type.Data:
      case Type.WindowUpdate: {
        const existing = this.streams.get(streamID);
        if (!existing) {
          if (isFlagSet(flags, Flag.SYN) && type === Type.Data) {
            // New remote-initiated stream.
            if (this.streams.size >= this.options.acceptBacklog) {
              this.sendFrame(Type.WindowUpdate, Flag.RST, streamID, 0);
              return;
            }
            const state: StreamState = 'syn_received';
            const stream = new MuxStream(this, streamID, state);
            this.streams.set(streamID, stream);
            stream.once('close', () => {
              if (this.streams.get(streamID) === stream && stream.state === 'closed') this.streams.delete(streamID);
            });
            try {
              this.options.onStream?.(stream);
            } catch (err) {
              stream.abort(err instanceof Error ? err.message : 'onStream failed');
              return;
            }
            stream.onData(payload, flags);
            return;
          }
          // Data for an unknown/closed stream: ignore (peer raced a close).
          return;
        }
        if (type === Type.Data) existing.onData(payload, flags);
        else existing.onWindowUpdate(flags, length);
        return;
      }
      case Type.Ping: {
        if ((flags & Flag.SYN) === Flag.SYN) {
          // Reply with ACK echoing the same sequence in `length`.
          this.sendFrame(Type.Ping, Flag.ACK, 0, length);
        } else {
          if (this.keepAlivePending && this.keepAlivePending.seq === length) {
            this.keepAlivePending = null;
            this.lastPongAt = Date.now();
          }
        }
        return;
      }
      case Type.GoAway: {
        const normal = length === GoAwayCode.Normal;
        this.teardown(normal ? new Error('peer sent go away') : new Error(`peer protocol error (${length})`));
        return;
      }
      default:
        this.protocolError(`unknown frame type ${String(type)}`);
    }
  }

  private protocolError(message: string): void {
    this.sendFrame(Type.GoAway, 0, 0, GoAwayCode.ProtocolError);
    this.teardown(new Error(message));
  }

  private startKeepAlive(): void {
    if (this.options.keepAliveIntervalMs <= 0) return;
    this.keepAliveTimer = setInterval(() => {
      if (this.closed) return;
      const now = Date.now();
      if (this.keepAlivePending) {
        if (now - this.keepAlivePending.sentAt > this.options.keepAliveTimeoutMs) {
          this.teardown(new Error('keepalive timeout'));
        }
        return;
      }
      const seq = this.pingSeq++;
      this.keepAlivePending = { seq, sentAt: now };
      this.sendFrame(Type.Ping, Flag.SYN, 0, seq);
    }, this.options.keepAliveIntervalMs);
    if (typeof this.keepAliveTimer.unref === 'function') this.keepAliveTimer.unref();
  }

  /** Gracefully close the session. */
  close(): void {
    if (this.closed) return;
    this.sendFrame(Type.GoAway, 0, 0, GoAwayCode.Normal);
    this.teardown(new Error('session closed'));
  }

  private teardown(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    const streams = Array.from(this.streams.values());
    this.streams.clear();
    for (const s of streams) s.onSessionClosed(err);
    try {
      if (this.transport && !this.transport.destroyed) this.transport.destroy();
    } catch {
      /* ignore */
    }
    this.options.onClose?.(err);
  }
}

/** Serialize a header for tests/tools. */
export function encodeRawHeader(type: FrameType, flags: number, streamID: number, length: number): Buffer {
  return encodeHeader({ version: PROTOCOL_VERSION, type, flags, streamID, length });
}
