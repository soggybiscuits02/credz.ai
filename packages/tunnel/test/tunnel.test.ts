import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { acceptMux, dialMux, JsonLineStream } from '../src/index.js';
import type { MuxStream } from '../src/stream.js';

function startServer(onStream: (s: MuxStream) => void): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = net.createServer((sock) => {
      acceptMux(sock, { onStream, keepAliveIntervalMs: 0 });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        port,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

test('yamux: opens a stream, exchanges JSON lines, clean FIN', async () => {
  const srv = await startServer((stream) => {
    const reader = new JsonLineStream(stream);
    void (async () => {
      const first = await reader.nextJson<{ n: number }>();
      reader.writeJson({ echo: first });
      reader.writeJson({ second: true });
      reader.end();
    })();
  });
  const conn = await dialMux({ host: '127.0.0.1', port: srv.port, mux: { keepAliveIntervalMs: 0 } });
  const stream = conn.session.open();
  const reader = new JsonLineStream(stream);
  reader.writeJson({ n: 42 });
  const a = await reader.nextJson<{ echo: { n: number } }>();
  assert.deepEqual(a, { echo: { n: 42 } });
  const b = await reader.nextJson<{ second: boolean }>();
  assert.deepEqual(b, { second: true });
  const end = await reader.nextJson();
  assert.equal(end, null);
  conn.close();
  await srv.close();
});

test('yamux: streams are independent and concurrent', async () => {
  const srv = await startServer((stream) => {
    const reader = new JsonLineStream(stream);
    void (async () => {
      const msg = await reader.nextJson<{ id: number }>();
      // echo back with a small delay proportional to id to interleave
      await new Promise((r) => setTimeout(r, (msg?.id ?? 0) % 5 * 3));
      reader.writeJson({ id: msg?.id ?? -1 });
      reader.end();
    })();
  });
  const conn = await dialMux({ host: '127.0.0.1', port: srv.port, mux: { keepAliveIntervalMs: 0 } });
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      new Promise<number>((resolve) => {
        const st = conn.session.open();
        const rd = new JsonLineStream(st);
        void (async () => {
          rd.writeJson({ id: i });
          const resp = await rd.nextJson<{ id: number }>();
          resolve(resp?.id ?? -1);
        })();
      }),
    ),
  );
  assert.deepEqual(results, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  conn.close();
  await srv.close();
});

test('yamux: flow control carries a 1.5 MiB payload intact (multiple windows)', async () => {
  const payload = randomBytes(1_500_000);
  let receivedLen = 0;
  let receivedHash = '';
  const { createHash } = await import('node:crypto');
  const srv = await startServer((stream) => {
    const hash = createHash('sha256');
    stream.on('data', (chunk: Buffer) => {
      receivedLen += chunk.length;
      hash.update(chunk);
    });
    stream.on('end', () => {
      receivedHash = hash.digest('hex');
      stream.write('ACK');
      stream.end();
    });
  });
  const conn = await dialMux({ host: '127.0.0.1', port: srv.port, mux: { keepAliveIntervalMs: 0 } });
  const stream = conn.session.open();
  const ack = new Promise<string>((resolve) => {
    let acc = '';
    stream.on('data', (c: Buffer) => { acc += c.toString(); });
    stream.on('end', () => resolve(acc));
  });
  stream.write(payload);
  stream.end();
  const got = await ack;
  assert.equal(got, 'ACK');
  assert.equal(receivedLen, payload.length);
  assert.equal(receivedHash, createHash('sha256').update(payload).digest('hex'));
  conn.close();
  await srv.close();
});

test('yamux: keepalive pings keep the session alive', async () => {
  const srv = await startServer(() => {});
  const conn = await dialMux({ host: '127.0.0.1', port: srv.port, mux: { keepAliveIntervalMs: 20, keepAliveTimeoutMs: 500 } });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(conn.session.isClosed, false);
  const st = conn.session.open();
  st.write('x');
  st.end();
  conn.close();
  await srv.close();
});

test('yamux: server-side accept + client sees server push on reverse stream', async () => {
  // The "server" side opens a stream to the client after accept — confirms bidirectional streams (NAT reversal).
  const srv = await startServer((stream) => {
    const rd = new JsonLineStream(stream);
    void (async () => {
      await rd.nextJson();
      const pushed = (stream.session).open(); // server-initiated stream
      const prd = new JsonLineStream(pushed);
      prd.writeJson({ push: 'hello-from-server' });
      prd.end();
    })();
  });
  let clientConn: Awaited<ReturnType<typeof dialMux>> | null = null;
  const serverPush = new Promise<unknown>((resolve) => {
    // dial with onStream to receive server-initiated streams
    void dialMux({
      host: '127.0.0.1',
      port: srv.port,
      mux: {
        keepAliveIntervalMs: 0,
        onStream: (st) => {
          const rd = new JsonLineStream(st);
          void rd.nextJson().then(resolve);
        },
      },
    }).then((conn) => {
      clientConn = conn;
      const st = conn.session.open();
      const rd = new JsonLineStream(st);
      rd.writeJson({ trigger: true });
    });
  });
  const msg = await serverPush;
  assert.deepEqual(msg, { push: 'hello-from-server' });
  clientConn?.close();
  await srv.close();
});
