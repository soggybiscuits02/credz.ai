/**
 * Tunnel facade — connection helpers used by the router gateway and the
 * staker node client.
 *
 * Wire shape: one outbound TCP (optionally TLS) connection dialed by the
 * staker node, then a yamux-compatible MuxSession on top. Each logical RPC
 * opens a fresh stream and exchanges newline-delimited JSON frames.
 */
import net from 'node:net';
import tls from 'node:tls';
import { Buffer } from 'node:buffer';
import { MuxSession, type MuxOptions } from './session.js';
import type { MuxStream } from './stream.js';

export interface DialOptions {
  host: string;
  port: number;
  /** Enable TLS. In dev pass `rejectUnauthorized: false` or a `ca`. */
  tls?: boolean;
  ca?: string | Buffer;
  rejectUnauthorized?: boolean;
  serverName?: string;
  timeoutMs?: number;
  mux?: Omit<MuxOptions, 'isClient'>;
}

export interface MuxConnection {
  session: MuxSession;
  transport: net.Socket;
  close(): void;
}

/** Dial a tunnel server from the staker node (client = odd stream ids). */
export async function dialMux(opts: DialOptions): Promise<MuxConnection> {
  const transport: net.Socket = await new Promise((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    const socket: net.Socket = opts.tls
      ? tls.connect(
          {
            host: opts.host,
            port: opts.port,
            servername: opts.serverName ?? opts.host,
            ca: opts.ca,
            rejectUnauthorized: opts.rejectUnauthorized ?? true,
          },
          () => {
            socket.off('error', onError);
            resolve(socket);
          },
        )
      : net.connect({ host: opts.host, port: opts.port }, () => {
          socket.off('error', onError);
          resolve(socket);
        });
    socket.once('error', onError);
    if (opts.timeoutMs) {
      socket.setTimeout(opts.timeoutMs, () => {
        socket.destroy(new Error(`dial timeout after ${opts.timeoutMs}ms`));
      });
    }
  });
  transport.setTimeout(0);
  transport.setNoDelay(true);
  // NOTE: no TCP keepalive here — yamux-level pings handle liveness, and
  // application-level keepalive sockets keep process exit prompt.
  transport.setKeepAlive(false);

  const session = new MuxSession({ ...opts.mux, isClient: true });
  session.attach(transport);
  return {
    session,
    transport,
    close: () => session.close(),
  };
}

/** Wrap an accepted socket (server side) into a MuxSession. */
export function acceptMux(
  transport: net.Socket,
  options: { onStream?: (s: MuxStream) => void; onClose?: (err?: Error) => void; keepAliveIntervalMs?: number },
): MuxSession {
  transport.setNoDelay(true);
  transport.setKeepAlive(false);
  const session = new MuxSession({
    isClient: false,
    onStream: options.onStream,
    onClose: options.onClose,
    keepAliveIntervalMs: options.keepAliveIntervalMs,
  });
  session.attach(transport);
  return session;
}

/** Read newline-delimited JSON objects from a mux stream. */
export class JsonLineStream {
  private buffer = '';
  private readonly queue: string[] = [];
  private readonly waiters: Array<(line: string | null) => void> = [];
  private ended = false;

  constructor(private readonly stream: MuxStream) {
    stream.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      let idx: number;
      while ((idx = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 1);
        this.pushLine(line);
      }
    });
    const finish = () => {
      if (this.ended) return;
      if (this.buffer.trim().length > 0) this.pushLine(this.buffer);
      this.ended = true;
      this.buffer = '';
      while (this.waiters.length > 0) (this.waiters.shift() as (l: string | null) => void)(null);
    };
    stream.on('end', finish);
    stream.on('close', finish);
    stream.on('error', finish);
  }

  private pushLine(line: string): void {
    if (line.trim().length === 0) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter(line);
    else this.queue.push(line);
  }

  get isEnded(): boolean {
    return this.ended && this.queue.length === 0;
  }

  /** Await the next line, or null at end-of-stream. */
  nextLine(): Promise<string | null> {
    if (this.queue.length > 0) return Promise.resolve(this.queue.shift() as string);
    if (this.ended) return Promise.resolve(null);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  /** Await the next line parsed as JSON, or null at end-of-stream. */
  async nextJson<T = unknown>(): Promise<T | null> {
    const line = await this.nextLine();
    if (line === null) return null;
    try {
      return JSON.parse(line) as T;
    } catch {
      return null;
    }
  }

  /** Write a JSON object as one line. */
  writeJson(obj: unknown): void {
    if (this.stream.writableEnded) return;
    this.stream.write(JSON.stringify(obj) + '\n');
  }

  /** End our side after flushing. */
  end(): void {
    if (!this.stream.writableEnded) this.stream.end();
  }
}

export { MuxSession } from './session.js';
export { MuxStream } from './stream.js';
