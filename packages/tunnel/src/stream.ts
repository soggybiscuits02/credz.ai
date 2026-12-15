/**
 * MuxStream — a Duplex stream carried inside a MuxSession.
 *
 * Implements yamux stream state, per-stream flow-control windows
 * (sendWindow: how many bytes we may still send; recvWindow: how many bytes
 * the peer may still send us), FIN half-close and RST abort.
 */
import { Duplex } from 'node:stream';
import {
  Flag,
  INITIAL_STREAM_WINDOW,
  MAX_FRAME_PAYLOAD,
  Type,
  isFlagSet,
} from './protocol.js';
import type { MuxSession } from './session.js';

export type StreamState = 'init' | 'syn_sent' | 'syn_received' | 'established' | 'local_closed' | 'remote_closed' | 'closed';

interface PendingWrite {
  chunk: Buffer;
  cb: (err?: Error | null) => void;
}

export class MuxStream extends Duplex {
  readonly id: number;
  readonly session: MuxSession;
  state: StreamState;

  /** Bytes we may still send before the peer grants more window. */
  sendWindow: number;
  /** Bytes the peer may still send us (we granted this). */
  recvWindow: number;

  private pending: PendingWrite[] = [];
  private pendingCredit = 0;
  private pendingFinalCb: ((err?: Error | null) => void) | null = null;
  private gotFin = false;
  private finishedLocal = false;

  constructor(session: MuxSession, id: number, state: StreamState) {
    super({ allowHalfOpen: true });
    this.session = session;
    this.id = id;
    this.state = state;
    this.sendWindow = INITIAL_STREAM_WINDOW;
    this.recvWindow = INITIAL_STREAM_WINDOW;
  }

  /** Whether the SYN flag must be attached to the next outbound frame. */
  private consumeSynFlag(): number {
    if (this.state === 'init') {
      this.state = 'syn_sent';
      return Flag.SYN;
    }
    if (this.state === 'syn_received') {
      this.state = 'established';
      return Flag.ACK;
    }
    return 0;
  }

  /** Process SYN/ACK progression on inbound flags. */
  private processFlags(flags: number): boolean {
    if (isFlagSet(flags, Flag.RST)) {
      this.state = 'closed';
      this.session.removeStream(this.id, false);
      this.destroy(new Error('stream reset by peer'));
      return false;
    }
    if (isFlagSet(flags, Flag.ACK) && this.state === 'syn_sent') {
      this.state = 'established';
    }
    return true;
  }

  /** Called by the session when a Data frame arrives for this stream. */
  onData(payload: Buffer, flags: number): void {
    if (this.gotFin || (this.state as string) === 'closed') return;
    if (!this.processFlags(flags)) return;
    this.recvWindow -= payload.length;
    this.pendingCredit += payload.length;
    if (isFlagSet(flags, Flag.FIN)) {
      this.gotFin = true;
    }
    const ok = this.push(payload);
    if (!ok) {
      // Consumer is not keeping up; stop granting credit until it reads.
      return;
    }
    // Grant more receive window when we have consumed a meaningful amount.
    if (this.pendingCredit >= INITIAL_STREAM_WINDOW / 4) this.grantCredit();
    if (this.gotFin) this.push(null);
  }

  private grantCredit(): void {
    const delta = this.pendingCredit;
    if (delta <= 0) return;
    this.pendingCredit = 0;
    this.recvWindow += delta;
    // Piggyback SYN/ACK progression on the first outbound frame (yamux rule).
    const flags = this.consumeSynFlag();
    this.session.sendFrame(Type.WindowUpdate, flags, this.id, delta);
  }

  override _read(_size: number): void {
    if (this.gotFin && this.readableLength === 0) return;
    if (this.pendingCredit > 0) this.grantCredit();
    if (this.gotFin) this.push(null);
  }

  override _write(chunk: Buffer | string, encoding: BufferEncoding, callback: (err?: Error | null) => void): void {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
    if (this.finishedLocal) {
      callback(new Error('write after end'));
      return;
    }
    this.pending.push({ chunk: buf, cb: callback });
    this.flush();
  }

  override _final(callback: (err?: Error | null) => void): void {
    this.finishedLocal = true;
    this.pendingFinalCb = callback;
    this.flush();
  }

  private flush(): void {
    while (this.pending.length > 0) {
      const head = this.pending[0];
      if (this.sendWindow <= 0) break; // wait for WindowUpdate from peer
      const flags = this.consumeSynFlag();
      const n = Math.min(head.chunk.length, this.sendWindow, MAX_FRAME_PAYLOAD);
      const piece = n === head.chunk.length ? head.chunk : head.chunk.subarray(0, n);
      this.sendWindow -= n;
      this.session.sendFrame(Type.Data, flags, this.id, n, piece);
      if (n === head.chunk.length) {
        this.pending.shift();
        head.cb();
      } else {
        head.chunk = head.chunk.subarray(n);
      }
      if ((this.state as string) === 'closed') break;
    }
    if (this.pending.length === 0 && this.pendingFinalCb) {
      const cb = this.pendingFinalCb;
      this.pendingFinalCb = null;
      this.markLocalClosed();
      cb();
    }
  }

  private markLocalClosed(): void {
    if ((this.state as string) === 'closed' || this.state === 'local_closed') return;
    this.session.sendFrame(Type.WindowUpdate, Flag.FIN, this.id, 0);
    if (this.state === 'remote_closed') {
      this.state = 'closed';
      this.session.removeStream(this.id, false);
    } else {
      this.state = 'local_closed';
    }
  }

  /** Called by the session when a WindowUpdate frame arrives. */
  onWindowUpdate(flags: number, delta: number): void {
    if ((this.state as string) === 'closed') return;
    if (!this.processFlags(flags)) return;
    if (delta > 0) {
      this.sendWindow += delta;
      // Guard against a peer misbehaving with absurd windows.
      if (this.sendWindow > INITIAL_STREAM_WINDOW) this.sendWindow = INITIAL_STREAM_WINDOW;
    }
    if (isFlagSet(flags, Flag.FIN)) {
      if (this.gotFin) return;
      this.gotFin = true;
      this.recvWindow = 0;
      if (this.readableLength === 0) this.push(null);
      else this.push(null);
      if (this.state === 'local_closed') {
        this.state = 'closed';
        this.session.removeStream(this.id, false);
      } else if (this.state !== 'closed') {
        this.state = 'remote_closed';
      }
      return;
    }
    if (this.pending.length > 0) this.flush();
  }

  /** Abort the stream, informing the peer with RST. */
  abort(reason?: string): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.session.sendFrame(Type.WindowUpdate, Flag.RST, this.id, 0);
    this.session.removeStream(this.id, false);
    this.destroy(new Error(reason ?? 'stream aborted'));
  }

  /** Called when the underlying session closes. */
  onSessionClosed(err: Error): void {
    this.state = 'closed';
    for (const p of this.pending) p.cb(err);
    this.pending = [];
    if (this.pendingFinalCb) {
      const cb = this.pendingFinalCb;
      this.pendingFinalCb = null;
      cb(err);
    }
    if (this.listenerCount('error') > 0) this.destroy(err);
    else this.destroy();
  }
}
