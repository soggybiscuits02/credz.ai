/**
 * Transcript attestors — the pluggable boundary where an MPC-TLS oracle
 * (TLSNotary / Reclaim) or a direct HTTP capture produces a
 * `TranscriptStatement`.
 *
 * `HttpTranscriptAttestor` performs the request and records hashes of the
 * exact request/response bytes. In production the node's TLS session is
 * co-signed by the oracle so the resulting statement is trusted without
 * trusting the node. The interface stays identical.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Hex } from 'viem';
import { sha256hex, emptyBodyHash } from './hash.js';
import type { TranscriptStatement } from './types.js';

export interface AttestOptions {
  provider: string;
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** DER-encoded SPKI of the upstream server certificate (or its sha256 precomputed). */
  serverCertSpkiHash?: string;
  claims?: Record<string, string | number | boolean>;
  /** Custom fetch implementation (for tests / private gateways). */
  fetchImpl?: typeof fetch;
}

export interface TranscriptAttestor {
  attest(opts: AttestOptions): Promise<{ statement: TranscriptStatement; body: string }>;
}

export class HttpTranscriptAttestor implements TranscriptAttestor {
  async attest(opts: AttestOptions): Promise<{ statement: TranscriptStatement; body: string }> {
    const method = (opts.method ?? 'GET').toUpperCase();
    const bodyStr = opts.body ?? '';
    const f = opts.fetchImpl ?? fetch;
    const started = Date.now();
    const res = await f(opts.url, {
      method,
      headers: opts.headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : bodyStr,
    });
    const respText = await res.text();
    const notarizedAtMs = Date.now();
    void started;

    const transcriptSig = res.headers.get('x-credz-transcript-sig');
    const spkiHeader = res.headers.get('x-credz-server-spki-hash');
    const statement: TranscriptStatement = {
      v: 1,
      kind: 'tls_transcript',
      provider: opts.provider,
      url: opts.url,
      method,
      requestHash: method === 'GET' || bodyStr.length === 0 ? emptyBodyHash() : sha256hex(bodyStr),
      status: res.status,
      responseHash: sha256hex(respText),
      serverCertSpkiHash: opts.serverCertSpkiHash ?? spkiHeader ?? sha256hex(opts.url),
      ...(transcriptSig && /^0x[0-9a-fA-F]+$/.test(transcriptSig) ? { transcriptSig: transcriptSig as Hex } : {}),
      notarizedAtMs,
      nonce: randomBytes(16).toString('hex'),
      ...(opts.claims ? { claims: opts.claims } : {}),
    };
    return { statement, body: respText };
  }
}

/** Build a session-registration statement from an already-captured response. */
export function sessionRegistrationStatement(args: {
  provider: string;
  url: string;
  status: number;
  requestBody?: string;
  responseBody: string;
  serverCertSpkiHash: string;
  transcriptSig?: Hex;
  providerUserId: string;
  activeSubscription: boolean;
  plan?: string;
  salt: string;
}): TranscriptStatement {
  const accountHash = `0x${createHash('sha256').update(`${args.provider}:${args.providerUserId}:${args.salt}`).digest('hex')}`;
  return {
    v: 1,
    kind: 'session_registration',
    provider: args.provider,
    url: args.url,
    method: 'GET',
    requestHash: emptyBodyHash(),
    status: args.status,
    responseHash: sha256hex(args.responseBody),
    serverCertSpkiHash: args.serverCertSpkiHash,
    ...(args.transcriptSig ? { transcriptSig: args.transcriptSig } : {}),
    notarizedAtMs: Date.now(),
    nonce: randomBytes(16).toString('hex'),
    claims: {
      accountHash,
      activeSubscription: args.activeSubscription,
      ...(args.plan ? { plan: args.plan } : {}),
    },
  };
}
