/**
 * Enclave-signed execution receipts (V2).
 *
 * The TEE sidecar sits on the egress path of the node's upstream HTTP call:
 * the enclave itself terminates the TLS connection to the provider, so the
 * upstream HTTP status, token counts and request/response digests are
 * observed INSIDE the attested boundary. The enclave signs that observation
 * with its leaf key, producing a receipt the router can verify against the
 * node's attested certificate (no Coroner probe, no TOCTOU gap between the
 * node's claim and what the provider actually returned).
 *
 * Receipt body is canonical JSON (sorted keys); signature is ES384 over the
 * SHA-384 of the body, DER-encoded, base64url.
 */
import { createHash, sign as cryptoSign, verify as cryptoVerify, createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { X509Certificate } from 'node:crypto';

export interface ExecutionReceiptBody {
  v: 1;
  taskId: string;
  /** Upstream HTTP status observed inside the enclave. */
  upstreamStatus: number;
  inputTokens: number;
  outputTokens: number;
  /** sha256 hex of the exact request body sent upstream (headers excluded). */
  requestDigest: string;
  /** sha256 hex of the response body bytes read from upstream. */
  responseDigest: string;
  /** sha256 hex of the node's attested certificate SPKI. */
  enclaveKeyId: string;
  /** Milliseconds since epoch (inside the enclave's clock). */
  ts: number;
  /** Unique nonce to prevent replay. */
  nonce: string;
}

export interface SignedExecutionReceipt {
  body: ExecutionReceiptBody;
  /** base64url ES384 signature over canonicalize(body). */
  sig: string;
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`)
    .join(',')}}`;
}

function bodyDigest(body: ExecutionReceiptBody): Buffer {
  return createHash('sha384').update(canonicalize(body)).digest();
}

/** Sign a receipt with the enclave's PKCS#8 P-384 private key. */
export function signExecutionReceipt(body: ExecutionReceiptBody, leafKeyPkcs8Der: Uint8Array): SignedExecutionReceipt {
  const key = createPrivateKeyFromPkcs8(leafKeyPkcs8Der);
  const sig = cryptoSign('sha384', bodyDigest(body), { key, dsaEncoding: 'der' });
  return { body, sig: Buffer.from(sig).toString('base64url') };
}

/** Verify a receipt against the leaf certificate carried in the attestation. */
export function verifyExecutionReceipt(receipt: SignedExecutionReceipt, leafCert: X509Certificate | Uint8Array, opts: { maxAgeMs?: number; nowMs?: number; expectedKeyId?: string } = {}): { ok: boolean; reason?: string } {
  const cert = leafCert instanceof X509Certificate ? leafCert : new X509Certificate(Buffer.from(leafCert));
  if (receipt.body.v !== 1) return { ok: false, reason: 'unsupported receipt version' };
  if (opts.expectedKeyId && receipt.body.enclaveKeyId !== opts.expectedKeyId) return { ok: false, reason: 'enclave key id mismatch' };
  const now = opts.nowMs ?? Date.now();
  const maxAge = opts.maxAgeMs ?? 10 * 60 * 1000;
  if (Math.abs(now - receipt.body.ts) > maxAge) return { ok: false, reason: 'receipt timestamp outside window' };
  let ok = false;
  try {
    const sig = Buffer.from(receipt.sig, 'base64url');
    ok = cryptoVerify('sha384', bodyDigest(receipt.body), { key: cert.publicKey, dsaEncoding: 'der' }, sig);
  } catch {
    ok = false;
  }
  if (!ok) return { ok: false, reason: 'receipt signature does not verify with the attested leaf certificate' };
  return { ok: true };
}

function createPrivateKeyFromPkcs8(der: Uint8Array): KeyObject {
  // Accept PEM, PKCS#8 DER, or SEC1 ("EC PRIVATE KEY") DER — fixtures and
  // HSM exports come in different encodings but all denote the leaf key.
  const buf = Buffer.from(der);
  const text = buf.toString('utf8');
  if (text.includes('-----BEGIN')) return createPrivateKey(buf);
  for (const type of ['pkcs8', 'sec1'] as const) {
    try {
      return createPrivateKey({ key: buf, format: 'der', type });
    } catch {
      /* try next encoding */
    }
  }
  throw new Error('unreadable enclave signing key (expected PEM, PKCS#8 DER, or SEC1 DER)');
}

/**
 * The `enclaveKeyId` value an enclave should put in its receipts: SHA-384 hex
 * of the leaf certificate's SubjectPublicKeyInfo — the same value the router
 * records as `leafSpkiSha384` at attestation time, so it can be pinned with
 * `verifyExecutionReceipt(..., { expectedKeyId })`.
 */
export function receiptKeyIdForCert(leafCert: X509Certificate | Uint8Array): string {
  const cert = leafCert instanceof X509Certificate ? leafCert : new X509Certificate(Buffer.from(leafCert));
  return createHash('sha384').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
}

/** Helper for tests: produce a receipt body skeleton for a task. */
export function makeReceiptBody(args: Omit<ExecutionReceiptBody, 'v' | 'ts' | 'requestDigest' | 'responseDigest'> & { requestBody: string; responseBody: string; ts?: number }): ExecutionReceiptBody {
  return {
    v: 1,
    taskId: args.taskId,
    upstreamStatus: args.upstreamStatus,
    inputTokens: args.inputTokens,
    outputTokens: args.outputTokens,
    requestDigest: createHash('sha256').update(args.requestBody).digest('hex'),
    responseDigest: createHash('sha256').update(args.responseBody).digest('hex'),
    enclaveKeyId: args.enclaveKeyId,
    ts: args.ts ?? Date.now(),
    nonce: args.nonce,
  };
}

export { createPublicKey };
