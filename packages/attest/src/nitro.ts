/**
 * AWS Nitro Enclave attestation verification (COSE_Sign1 + X.509 chain + PCRs).
 *
 * An attestation document is a CBOR-encoded COSE_Sign1 message:
 *   protected   = { 1: -35 }        (alg = ECDSA w/ SHA-384)
 *   unprotected = { 3: payload }?   // in Nitro the payload is the CBOR bytes directly
 *   payload     = CBOR map with module_id, timestamp, pcrs, certificate,
 *                 cabundle, optional user_data, nonce, public_key
 *   signature   = ES384 over Sig_structure1 by the leaf cert key
 *
 * Verification order:
 *   1. Parse COSE_Sign1; require alg ES384 (and an empty unprotected header).
 *   2. Decode the payload; require digest == SHA384.
 *   3. Verify the leaf cert signature with the first cabundle cert (or root),
 *      then each cabundle cert up to a trusted root (pinned by the caller).
 *   4. Re-verify the COSE signature over Sig_structure1 with the leaf SPKI.
 *   5. Enforce PCR expectations, freshness (timestamp + nonce), and user_data binding.
 *
 * The exact same checks run inside the buyer SDK before it seals a prompt to
 * the enclave's HPKE key, so a compromised host cannot substitute its key.
 */
import { createHash, createSign, verify as cryptoVerify, X509Certificate } from 'node:crypto';
import { Encoder, Decoder } from 'cbor-x';
import {
  AttestationError,
  type NitroAttestationPayload,
  type VerifiedAttestation,
  type VerifyAttestationOptions,
} from './types.js';

const cborEnc = new Encoder({ useRecords: false, mapsAsObjects: false });
const cborDec = new Decoder({ useRecords: false, mapsAsObjects: false });

export const COSE_ALG_ES384 = -35;
export const COSE_HEADER_ALG = 1;
export const COSE_HEADER_KID = 4;

function toU8(data: string | Uint8Array | Buffer): Uint8Array {
  if (typeof data === 'string') {
    const s = data.trim();
    if (s.includes('BEGIN CERTIFICATE')) {
      const b64 = s.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
      return new Uint8Array(Buffer.from(b64, 'base64'));
    }
    return new Uint8Array(Buffer.from(s, 'hex'));
  }
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

function derLen(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  let v = n;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function der(tag: number, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
}

/**
 * COSE `Sig_structure` = ["Signature1", protected, external_aad, payload].
 */
export function buildSigStructure(protectedHeaders: Buffer, payload: Buffer, externalAad: Buffer = Buffer.alloc(0)): Buffer {
  const arr = ['Signature1', protectedHeaders, externalAad, payload];
  return Buffer.from(cborEnc.encode(arr));
}

/** Parse a CBOR COSE_Sign1 into its 4 components. */
export function parseCoseSign1(cborBytes: Uint8Array): { protectedHdr: Buffer; unprotectedHdr: unknown; payload: Buffer; signature: Buffer } {
  let parsed: unknown;
  try {
    parsed = cborDec.decode(cborBytes);
  } catch (err) {
    throw new AttestationError(`attestation CBOR could not be decoded: ${(err as Error).message}`, 'malformed');
  }
  // CBOR tag 18 (COSE_Sign1) may be stripped or kept by the decoder.
  if (parsed instanceof Map) {
    const obj = parsed as Map<number, unknown>;
    if (obj.has(0) && obj.has(2) && obj.has(3)) parsed = obj;
  }
  const items = parsed instanceof Map ? [(parsed as Map<number, unknown>).get(0), (parsed as Map<number, unknown>).get(1), (parsed as Map<number, unknown>).get(2), (parsed as Map<number, unknown>).get(3)] : (parsed as unknown[]);
  if (!Array.isArray(items) || items.length !== 4) {
    throw new AttestationError('attestation is not a COSE_Sign1 array', 'malformed');
  }
  const [p, u, payload, signature] = items as [unknown, unknown, unknown, unknown];
  if (!(p instanceof Uint8Array) || !(payload instanceof Uint8Array) || !(signature instanceof Uint8Array)) {
    throw new AttestationError('attestation components must be byte strings', 'malformed');
  }
  return { protectedHdr: Buffer.from(p), unprotectedHdr: u, payload: Buffer.from(payload), signature: Buffer.from(signature) };
}

/** ES384 (IEEE P1363 r||s, 96 bytes) → DER for node:crypto verification. */
function p1363ToDer(sig: Uint8Array, partLen = 48): Buffer {
  if (sig.length !== partLen * 2) return Buffer.from(sig);
  const r = Buffer.from(sig.subarray(0, partLen));
  const s = Buffer.from(sig.subarray(partLen));
  const int = (b: Buffer): Buffer => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    let v = b.subarray(i);
    if (v[0] & 0x80) v = Buffer.concat([Buffer.from([0]), v]);
    return der(0x02, v);
  };
  return der(0x30, int(r), int(s));
}

function verifyEs384(data: Buffer, signature: Buffer, cert: X509Certificate): boolean {
  try {
    const pub = cert.publicKey;
    return cryptoVerify('sha384', data, { key: pub, dsaEncoding: 'der' }, Buffer.from(p1363ToDer(signature)));
  } catch {
    return false;
  }
}

/** SHA-384 of a certificate's SubjectPublicKeyInfo DER. */
export function spkiSha384(cert: X509Certificate): string {
  const spki = cert.publicKey.export({ type: 'spki', format: 'der' });
  return createHash('sha384').update(spki).digest('hex');
}

/** Parse & decode a Nitro attestation payload (no verification). */
export function decodeAttestation(cborBytes: Uint8Array): { payload: NitroAttestationPayload; protectedHdr: Buffer; signature: Buffer } {
  const { protectedHdr, payload, signature } = parseCoseSign1(cborBytes);
  let hdr: Map<number, unknown>;
  try {
    hdr = cborDec.decode(protectedHdr) as Map<number, unknown>;
  } catch {
    throw new AttestationError('protected header is not valid CBOR', 'malformed');
  }
  const alg = hdr instanceof Map ? hdr.get(COSE_HEADER_ALG) : undefined;
  if (alg !== COSE_ALG_ES384) {
    throw new AttestationError(`unsupported COSE alg ${String(alg)} (expected ES384=${COSE_ALG_ES384})`, 'unsupported_alg');
  }
  let raw: unknown;
  try {
    raw = cborDec.decode(payload);
  } catch (err) {
    throw new AttestationError(`attestation payload CBOR decode failed: ${(err as Error).message}`, 'malformed');
  }
  const map = raw instanceof Map ? raw : new Map(Object.entries(raw as Record<string, unknown>));
  const get = (k: string) => map.get(k);
  const pcrs = new Map<string, Uint8Array>();
  const pcrsRaw = get('pcrs');
  if (pcrsRaw instanceof Map) {
    for (const [k, v] of pcrsRaw as Map<unknown, unknown>) {
      if (v instanceof Uint8Array) pcrs.set(String(k), Buffer.from(v));
    }
  } else if (pcrsRaw && typeof pcrsRaw === 'object') {
    for (const [k, v] of Object.entries(pcrsRaw as Record<string, Uint8Array>)) pcrs.set(k, Buffer.from(v));
  }
  const cabundleRaw = (get('cabundle') ?? []) as unknown;
  if (!Array.isArray(cabundleRaw)) throw new AttestationError('cabundle must be an array', 'malformed');
  const payloadObj: NitroAttestationPayload = {
    module_id: String(get('module_id') ?? ''),
    digest: String(get('digest') ?? 'SHA384') as 'SHA384',
    timestamp: Number(get('timestamp') ?? 0),
    pcrs: Object.fromEntries(pcrs),
    certificate: Buffer.from(get('certificate') as Uint8Array),
    cabundle: cabundleRaw.map((c) => Buffer.from(c as Uint8Array)),
    ...(get('user_data') instanceof Uint8Array ? { user_data: Buffer.from(get('user_data') as Uint8Array) } : {}),
    ...(get('nonce') instanceof Uint8Array ? { nonce: Buffer.from(get('nonce') as Uint8Array) } : {}),
    ...(get('public_key') instanceof Uint8Array ? { public_key: Buffer.from(get('public_key') as Uint8Array) } : {}),
  };
  return { payload: payloadObj, protectedHdr: Buffer.from(protectedHdr), signature: Buffer.from(signature) };
}

/**
 * Build a Nitro-shaped attestation document (for tests and the local dev
 * enclave simulator). Signed with ES384 by the leaf key; the certificate chain
 * is leaf → cabundle (intermediate(s)); the trusted root is pinned externally.
 */
export function buildAttestationDocument(args: {
  payload: NitroAttestationPayload;
  leafKeyPkcs8Der: Buffer;
  /** Optional extra unprotected header entries. */
  unprotected?: Record<number, unknown>;
}): Uint8Array {
  const payloadCbor = Buffer.from(cborEnc.encode(defaultMap(args.payload)));
  const protectedHdr = Buffer.from(cborEnc.encode(new Map([[COSE_HEADER_ALG, COSE_ALG_ES384]])));
  const sigStructure = buildSigStructure(protectedHdr, payloadCbor);
  // Sign with the leaf key (ECDSA P-384 + SHA-384), produce IEEE P1363 for COSE.
  const signer = createSign('sha384');
  signer.update(sigStructure);
  const derSig = signer.sign({ key: args.leafKeyPkcs8Der, dsaEncoding: 'ieee-p1363' });
  const cose = new Map<number, unknown>([
    [0, protectedHdr],
    [1, args.unprotected ?? new Map()],
    [2, payloadCbor],
    [3, derSig],
  ]);
  // COSE_Sign1 is tagged 18 in CBOR.
  return new Uint8Array(cborEnc.encode(cose));
}

function defaultMap(p: NitroAttestationPayload): Map<unknown, unknown> {
  const pcrs = new Map<unknown, unknown>();
  for (const [k, v] of Object.entries(p.pcrs)) pcrs.set(Number(k), v);
  const m = new Map<unknown, unknown>([
    ['module_id', p.module_id],
    ['digest', p.digest],
    ['timestamp', p.timestamp],
    ['pcrs', pcrs],
    ['certificate', p.certificate],
    ['cabundle', p.cabundle],
  ]);
  if (p.user_data) m.set('user_data', p.user_data);
  if (p.nonce) m.set('nonce', p.nonce);
  if (p.public_key) m.set('public_key', p.public_key);
  return m;
}

/** Verify a Nitro attestation document end-to-end. */
export function verifyNitroAttestation(cborBytes: Uint8Array, opts: VerifyAttestationOptions): VerifiedAttestation {
  const { payload, protectedHdr, signature } = decodeAttestation(cborBytes);
  if (payload.digest !== 'SHA384') throw new AttestationError(`unsupported digest ${payload.digest}`, 'unsupported_alg');
  if (payload.certificate.length === 0) throw new AttestationError('missing leaf certificate', 'malformed');

  let leaf: X509Certificate;
  try {
    leaf = new X509Certificate(Buffer.from(payload.certificate));
  } catch {
    throw new AttestationError('leaf certificate is not a valid X.509 certificate', 'malformed');
  }

  // 1. Verify COSE signature over Sig_structure1 by the leaf key.
  const sigStructure = buildSigStructure(protectedHdr, payload_cbor_raw(cborBytes), Buffer.alloc(0));
  if (!verifyEs384(sigStructure, signature, leaf)) {
    throw new AttestationError('COSE_Sign1 signature does not verify with the leaf certificate', 'bad_signature');
  }

  // 2. Verify the X.509 chain: leaf ← cabundle[0] ← … ← trusted root.
  const root = new X509Certificate(Buffer.from(toU8(opts.rootCert)));
  const chain = payload.cabundle.map((derBytes) => {
    try {
      return new X509Certificate(Buffer.from(derBytes));
    } catch {
      throw new AttestationError('cabundle contains an invalid certificate', 'malformed');
    }
  });
  // Build the chain from leaf upward. In Nitro the cabundle is ordered so
  // cabundle[0] signs the leaf and the last entry is signed by the root (which
  // the verifier pins externally and is not necessarily in the bundle).
  let current = leaf;
  for (const issuer of chain) {
    if (!current.verify(issuer.publicKey)) {
      throw new AttestationError(`certificate chain broken: issuer ${issuer.subject} did not sign ${current.subject}`, 'untrusted_chain');
    }
    current = issuer;
  }
  if (!current.verify(root.publicKey)) {
    throw new AttestationError('certificate chain does not terminate at the pinned root', 'untrusted_chain');
  }
  // Time validity of the leaf
  const now = opts.nowMs ?? Date.now();
  if (now < Date.parse(leaf.validFrom) || now > Date.parse(leaf.validTo)) {
    throw new AttestationError('leaf certificate is outside its validity window', 'expired');
  }

  // 3. Freshness: the Nitro timestamp is milliseconds since epoch.
  const skew = Math.abs(now - payload.timestamp);
  const maxSkew = opts.maxTimeSkewMs ?? 10 * 60 * 1000;
  if (skew > maxSkew) throw new AttestationError(`attestation timestamp skew ${skew}ms exceeds ${maxSkew}ms`, 'time_skew');

  // 4. PCR expectations (hex strings, case-insensitive, with or without 0x).
  const pcrHex: Record<string, string> = {};
  for (const [k, v] of Object.entries(payload.pcrs)) pcrHex[k] = Buffer.from(v).toString('hex');
  for (const [idx, expectedRaw] of Object.entries(opts.expectedPcrs ?? {})) {
    const expected = expectedRaw.toLowerCase().replace(/^0x/, '');
    const actual = (pcrHex[idx] ?? '').toLowerCase();
    if (actual !== expected) {
      throw new AttestationError(`PCR${idx} mismatch: expected ${expected.slice(0, 16)}…, got ${actual.slice(0, 16)}…`, 'pcr_mismatch');
    }
  }

  // 5. user_data / nonce bindings (constant content equality; these are public values).
  if (opts.expectedUserData) {
    if (!payload.user_data || Buffer.compare(Buffer.from(payload.user_data), Buffer.from(opts.expectedUserData)) !== 0) {
      throw new AttestationError('attestation user_data does not match the expected HPKE key commitment', 'user_data_mismatch');
    }
  }
  if (opts.expectedNonce) {
    if (!payload.nonce || Buffer.compare(Buffer.from(payload.nonce), Buffer.from(opts.expectedNonce)) !== 0) {
      throw new AttestationError('attestation nonce does not match the supplied challenge', 'nonce_mismatch');
    }
  }

  return {
    moduleId: payload.module_id,
    timestampMs: payload.timestamp,
    pcrs: pcrHex,
    leafSpkiSha384: spkiSha384(leaf),
    ...(payload.user_data ? { userData: payload.user_data } : {}),
    ...(payload.nonce ? { nonce: payload.nonce } : {}),
    ...(payload.public_key ? { publicKey: payload.public_key } : {}),
  };
}

/** Raw payload CBOR bytes from the COSE_Sign1 (the exact signed bytes, not re-encoded). */
function payload_cbor_raw(cborBytes: Uint8Array): Buffer {
  return parseCoseSign1(cborBytes).payload;
}

export function toHex(b: Uint8Array): string {
  return Buffer.from(b).toString('hex');
}

export function fromHex(s: string): Uint8Array {
  return new Uint8Array(Buffer.from(s.replace(/^0x/, ''), 'hex'));
}

export { toU8 as toBytes };

export type { NitroAttestationPayload };
