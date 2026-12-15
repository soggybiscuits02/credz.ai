/**
 * Notary HTTP service (dependency-free node:http).
 *
 *   POST /v1/notarize        { statement }          → { receipt, proof }
 *   GET  /v1/checkpoint?seq= → checkpoint
 *   GET  /v1/statement/:idx  → { statement, receipt, proof }
 *   GET  /v1/health          → { ok, size, address, logId, root }
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Address } from 'viem';
import type { InclusionProof, NotarizeRequest, NotaryReceipt, TranscriptStatement } from './types.js';
import type { NotaryService } from './service.js';

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

async function readBody(req: IncomingMessage, limit = 2 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export interface NotaryServer {
  server: Server;
  /** Listen on host:port (0 picks a free port). */
  listen(port?: number, host?: string): Promise<{ port: number; url: string }>;
  close(): Promise<void>;
  service: NotaryService;
}

export function createNotaryServer(service: NotaryService): NotaryServer {
  const server = createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;

    if (req.method === 'GET' && path === '/v1/health') {
      sendJson(res, 200, {
        ok: true,
        service: 'credz-notary',
        address: service.address,
        logId: service.logId,
        chainId: service.chainId,
        size: service.size,
        root: service.size > 0 ? service.latestCheckpoint?.root ?? null : null,
      });
      return;
    }

    if (req.method === 'GET' && path === '/v1/checkpoint') {
      const seqParam = url.searchParams.get('seq');
      const cp = seqParam ? service.getCheckpoint(Number(seqParam)) : service.getCheckpoint();
      if (!cp) {
        sendJson(res, 404, { error: 'checkpoint not found' });
        return;
      }
      sendJson(res, 200, cp);
      return;
    }

    if (req.method === 'GET' && path.startsWith('/v1/statement/')) {
      const idx = Number(path.slice('/v1/statement/'.length));
      if (!Number.isInteger(idx) || idx < 0) {
        sendJson(res, 400, { error: 'invalid index' });
        return;
      }
      const statement = service.getStatement(idx);
      if (!statement) {
        sendJson(res, 404, { error: 'statement not found' });
        return;
      }
      const proof = service.buildProof(idx);
      sendJson(res, 200, { statement, proof });
      return;
    }

    if (req.method === 'POST' && path === '/v1/notarize') {
      let body: { statement?: TranscriptStatement; clientSig?: string; clientAddress?: string };
      try {
        body = JSON.parse(await readBody(req)) as typeof body;
      } catch {
        sendJson(res, 400, { error: 'invalid JSON body' });
        return;
      }
      if (!body || !body.statement) {
        sendJson(res, 400, { error: 'missing statement' });
        return;
      }
      try {
        const request: NotarizeRequest = {
          statement: body.statement,
          ...(body.clientSig ? { clientSig: body.clientSig as NotarizeRequest['clientSig'] } : {}),
          ...(body.clientAddress ? { clientAddress: body.clientAddress } : {}),
        };
        const { receipt, proof } = await service.notarize(request);
        sendJson(res, 200, { receipt, proof });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const status = message.startsWith('duplicate') ? 409 : 400;
        sendJson(res, status, { error: message });
      }
      return;
    }

    sendJson(res, 404, { error: 'not found' });
  }

  return {
    server,
    service,
    listen(port = 0, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          const addr = server.address();
          const actualPort = typeof addr === 'object' && addr ? addr.port : port;
          resolve({ port: actualPort, url: `http://${host}:${actualPort}` });
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/** Client for the notary service. */
export class NotaryClient {
  constructor(private readonly baseUrl: string) {}

  async health(): Promise<{ ok: boolean; address: Address; logId: string; size: number; root: string | null }> {
    const res = await fetch(`${this.baseUrl}/v1/health`);
    if (!res.ok) throw new Error(`notary health failed: ${res.status}`);
    return (await res.json()) as never;
  }

  async notarize(statement: TranscriptStatement): Promise<{ receipt: NotaryReceipt; proof: InclusionProof }> {
    const res = await fetch(`${this.baseUrl}/v1/notarize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ statement }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`notary notarize failed (${res.status}): ${text}`);
    return JSON.parse(text) as { receipt: NotaryReceipt; proof: InclusionProof };
  }

  async getCheckpoint(): Promise<unknown> {
    const res = await fetch(`${this.baseUrl}/v1/checkpoint`);
    if (!res.ok) throw new Error(`notary checkpoint failed: ${res.status}`);
    return res.json();
  }
}
