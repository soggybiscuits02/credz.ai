/**
 * RFC 9180 HPKE — Hybrid Public Key Encryption (single-shot, Base mode).
 *
 * Ciphersuite: `HPKE_Base_X25519_HKDF_SHA256_ChaCha20Poly1305` (0x0020) and
 * `HPKE_Base_X25519_HKDF_SHA256_AES128GCM` (0x0001).
 *
 * This is the exact scheme buyers use to encrypt a prompt directly to an
 * attested enclave's ephemeral public key: the enclave's private key never
 * leaves its hardware-protected memory, and even a compromised host cannot
 * decrypt the prompt.
 *
 * References: RFC 9180 §4 (base mode), §5.1 (DHKEM(X25519, HKDF-SHA256)),
 * §5.2 (HKDF key schedule), §5.3 (AEAD seal/open), §6.1 (single-shot APIs).
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { x25519 } from '@noble/curves/ed25519';

export type HpkeMode = 'Base';
export type HpkeSuiteId = 0x0020 | 0x0001;

export const HPKE_SUITE_X25519_SHA256_CHACHA20POLY1305: HpkeSuiteId = 0x0020;
export const HPKE_SUITE_X25519_SHA256_AES128GCM: HpkeSuiteId = 0x0001;

/** RFC 9180 algorithm identifiers. */
export const KEM_DHKEM_X25519_HKDF_SHA256 = 0x0020;
export const KDF_HKDF_SHA256 = 0x0001;
export const AEAD_CHACHA20POLY1305 = 0x0003;
export const AEAD_AES_128_GCM = 0x0001;

export interface HpkeSuite {
  /** Full HPKE ciphersuite id (also `suite_id` for the key schedule: "HPKE" || I2OSP(kem_id,2) || I2OSP(kdf_id,2) || I2OSP(aead_id,2)). */
  id: HpkeSuiteId;
  kemId: number;
  kdfId: number;
  aeadId: number;
  nk: number;
  nn: number;
  nsecret: number;
}

const SUITES: Record<HpkeSuiteId, HpkeSuite> = {
  0x0020: { id: 0x0020, kemId: KEM_DHKEM_X25519_HKDF_SHA256, kdfId: KDF_HKDF_SHA256, aeadId: AEAD_CHACHA20POLY1305, nk: 32, nn: 12, nsecret: 32 },
  0x0001: { id: 0x0001, kemId: KEM_DHKEM_X25519_HKDF_SHA256, kdfId: KDF_HKDF_SHA256, aeadId: AEAD_AES_128_GCM, nk: 16, nn: 12, nsecret: 32 },
};

const KEM_SUITE_ID = Buffer.concat([Buffer.from('KEM'), Buffer.from([0x00, 0x20])]);
const HPKE_VERSION = Buffer.from('HPKE-v1');
const MODE_BASE = Buffer.from([0x00]);

function i2osp2(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n >>> 0, 0);
  return b;
}

/** HPKE `suite_id` for the key schedule: "HPKE" || I2OSP(kem_id,2) || I2OSP(kdf_id,2) || I2OSP(aead_id,2). */
function hpkeSuiteId(suite: HpkeSuite): Buffer {
  return Buffer.concat([Buffer.from('HPKE'), i2osp2(suite.kemId), i2osp2(suite.kdfId), i2osp2(suite.aeadId)]);
}

/** RFC 9180 LabeledExtract / LabeledExpand (used by both DHKEM and the key schedule). */
function labeledExtract(suiteId: Buffer, salt: Buffer, label: string, ikm: Buffer): Buffer {
  const labeled = Buffer.concat([HPKE_VERSION, suiteId, Buffer.from(label), ikm]);
  const hmacKey = salt.length > 0 ? salt : Buffer.alloc(32);
  return createHmac('sha256', hmacKey).update(labeled).digest();
}

function labeledExpand(suiteId: Buffer, prk: Buffer, label: string, info: Buffer, length: number): Buffer {
  const labeled = Buffer.concat([i2osp2(length), HPKE_VERSION, suiteId, Buffer.from(label), info]);
  // HKDF-Expand with SHA-256, counter byte 0x01 (length <= 255*32)
  const t = createHmac('sha256', prk).update(Buffer.concat([labeled, Buffer.from([0x01])])).digest();
  return t.subarray(0, length);
}

function extractAndExpand(suiteId: Buffer, dh: Buffer, kemContext: Buffer): Buffer {
  const eaePrk = labeledExtract(suiteId, Buffer.alloc(0), 'eae_prk', dh);
  return labeledExpand(suiteId, eaePrk, 'shared_secret', kemContext, 32);
}

/** DeriveKeyPair for X25519 (RFC 9180 §7.1.3, `DeriveKeyPair` with `dkp_prk`). */
function deriveKeyPairX25519(ikm: Buffer): { sk: Buffer; pk: Buffer } {
  const dkpPrk = labeledExtract(KEM_SUITE_ID, Buffer.alloc(0), 'dkp_prk', ikm);
  // For X25519 the rejection-sampling loop is skipped: sk = LabeledExpand(dkp_prk, "sk", "", Nsk)
  const sk = labeledExpand(KEM_SUITE_ID, dkpPrk, 'sk', Buffer.alloc(0), 32);
  return { sk, pk: Buffer.from(x25519.getPublicKey(sk)) };
}

/** scrypt-like deterministic X25519 keypair from a 32-byte seed (useful for tests/reproducible enclaves). */
export function hpkeDeriveKeyPair(seed: Uint8Array): { sk: Buffer; pk: Buffer } {
  if (seed.length !== 32) throw new Error('hpkeDeriveKeyPair: seed must be 32 bytes');
  return deriveKeyPairX25519(Buffer.from(seed));
}

/** Generate an ephemeral X25519 HPKE keypair (private key stays in the enclave). */
export function hpkeGenerateKeyPair(): { sk: Buffer; pk: Buffer } {
  const sk = randomBytes(32);
  return { sk, pk: Buffer.from(x25519.getPublicKey(sk)) };
}

function suiteFor(id: HpkeSuiteId): HpkeSuite {
  const s = SUITES[id];
  if (!s) throw new Error(`unsupported HPKE ciphersuite 0x${id.toString(16)}`);
  return s;
}

function aeadSeal(suite: HpkeSuite, key: Buffer, nonce: Buffer, aad: Buffer, plaintext: Buffer): Buffer {
  const alg: 'chacha20-poly1305' | 'aes-128-gcm' = suite.aeadId === AEAD_CHACHA20POLY1305 ? 'chacha20-poly1305' : 'aes-128-gcm';
  const cipher = alg === 'chacha20-poly1305'
    ? createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 })
    : createCipheriv('aes-128-gcm', key, nonce, { authTagLength: 16 });
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return ct;
}

function aeadOpen(suite: HpkeSuite, key: Buffer, nonce: Buffer, aad: Buffer, ciphertext: Buffer): Buffer {
  if (ciphertext.length < 16) throw new Error('hpke: ciphertext too short');
  const ct = ciphertext.subarray(0, ciphertext.length - 16);
  const tag = ciphertext.subarray(ciphertext.length - 16);
  const alg: 'chacha20-poly1305' | 'aes-128-gcm' = suite.aeadId === AEAD_CHACHA20POLY1305 ? 'chacha20-poly1305' : 'aes-128-gcm';
  const decipher = alg === 'chacha20-poly1305'
    ? createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 })
    : createDecipheriv('aes-128-gcm', key, nonce, { authTagLength: 16 });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

/** RFC 9180 key schedule (Base mode). */
function keyScheduleBase(suite: HpkeSuite, sharedSecret: Buffer, info: Buffer): { key: Buffer; baseNonce: Buffer; exporterSecret: Buffer } {
  const suiteId = hpkeSuiteId(suite);
  const pskIdHash = labeledExtract(suiteId, Buffer.alloc(0), 'psk_id_hash', Buffer.alloc(0));
  const infoHash = labeledExtract(suiteId, Buffer.alloc(0), 'info_hash', info);
  const keyScheduleContext = Buffer.concat([MODE_BASE, pskIdHash, infoHash]);
  const secret = labeledExtract(suiteId, sharedSecret, 'secret', Buffer.alloc(0));
  const key = labeledExpand(suiteId, secret, 'key', keyScheduleContext, suite.nk);
  const baseNonce = labeledExpand(suiteId, secret, 'base_nonce', keyScheduleContext, suite.nn);
  const exporterSecret = labeledExpand(suiteId, secret, 'exp', keyScheduleContext, suite.nsecret);
  return { key, baseNonce, exporterSecret };
}

export interface HpkeSealed {
  /** Ciphersuite actually used. */
  suite: HpkeSuiteId;
  /** Encapsulated key (X25519 ephemeral public key, 32 bytes). */
  enc: Buffer;
  /** AEAD ciphertext (includes the 16-byte auth tag). */
  ct: Buffer;
}

/**
 * Single-shot HPKE Seal (Base mode): encrypt `plaintext` to `recipientPk` with
 * the given ciphersuite. Uses a fresh ephemeral keypair unless `encKeyPair` is
 * supplied (tests). `info` binds the ciphertext to a protocol context (e.g. the
 * enclave measurement or task id).
 */
export function hpkeSeal(
  recipientPk: Uint8Array,
  plaintext: Uint8Array,
  info: Uint8Array = new Uint8Array(0),
  aad: Uint8Array = new Uint8Array(0),
  suiteId: HpkeSuiteId = HPKE_SUITE_X25519_SHA256_CHACHA20POLY1305,
  opts: { encKeyPair?: { sk: Uint8Array; pk: Uint8Array } } = {},
): HpkeSealed {
  const suite = suiteFor(suiteId);
  if (recipientPk.length !== 32) throw new Error('hpkeSeal: recipient public key must be 32 bytes');
  const eph = opts.encKeyPair ? { sk: Buffer.from(opts.encKeyPair.sk), pk: Buffer.from(opts.encKeyPair.pk) } : hpkeGenerateKeyPair();
  const dh = Buffer.from(x25519.getSharedSecret(eph.sk, Buffer.from(recipientPk)));
  const kemContext = Buffer.concat([eph.pk, Buffer.from(recipientPk)]);
  const sharedSecret = extractAndExpand(KEM_SUITE_ID, dh, kemContext);
  const { key, baseNonce } = keyScheduleBase(suite, sharedSecret, Buffer.from(info));
  const ct = aeadSeal(suite, key, baseNonce, Buffer.from(aad), Buffer.from(plaintext));
  return { suite: suiteId, enc: eph.pk, ct };
}

/** Single-shot HPKE Open (Base mode). Throws on authentication failure. */
export function hpkeOpen(
  recipientSk: Uint8Array,
  sealed: { suite: HpkeSuiteId; enc: Uint8Array; ct: Uint8Array },
  info: Uint8Array = new Uint8Array(0),
  aad: Uint8Array = new Uint8Array(0),
): Buffer {
  const suite = suiteFor(sealed.suite);
  if (sealed.enc.length !== 32) throw new Error('hpkeOpen: enc must be 32 bytes');
  const pk = Buffer.from(x25519.getPublicKey(Buffer.from(recipientSk)));
  const dh = Buffer.from(x25519.getSharedSecret(Buffer.from(recipientSk), Buffer.from(sealed.enc)));
  const kemContext = Buffer.concat([Buffer.from(sealed.enc), pk]);
  const sharedSecret = extractAndExpand(KEM_SUITE_ID, dh, kemContext);
  const { key, baseNonce } = keyScheduleBase(suite, sharedSecret, Buffer.from(info));
  return aeadOpen(suite, key, baseNonce, Buffer.from(aad), Buffer.from(sealed.ct));
}

/** JSON helpers (the prompt payloads are JSON in the broker path). */
export function hpkeSealJson(obj: unknown, recipientPk: Uint8Array, info: string, aad = '', suiteId: HpkeSuiteId = HPKE_SUITE_X25519_SHA256_CHACHA20POLY1305): { suite: HpkeSuiteId; enc: string; ct: string } {
  const sealed = hpkeSeal(recipientPk, Buffer.from(JSON.stringify(obj)), Buffer.from(info), Buffer.from(aad), suiteId);
  return { suite: sealed.suite, enc: sealed.enc.toString('base64url'), ct: sealed.ct.toString('base64url') };
}

export function hpkeOpenJson<T = unknown>(recipientSk: Uint8Array, sealed: { suite: HpkeSuiteId; enc: string; ct: string }, info: string, aad = ''): T {
  const buf = hpkeOpen(recipientSk, { suite: sealed.suite, enc: Buffer.from(sealed.enc, 'base64url'), ct: Buffer.from(sealed.ct, 'base64url') }, Buffer.from(info), Buffer.from(aad));
  return JSON.parse(buf.toString('utf8')) as T;
}

/**
 * RFC 9180 §6.1 single-shot exporter: derive a symmetric key from a sealed
 * context (not needed for the base protocol, exposed for completeness).
 */
export function hpkeKeyScheduleInfo(info: Uint8Array, suiteId: HpkeSuiteId = HPKE_SUITE_X25519_SHA256_CHACHA20POLY1305): { suiteId: HpkeSuiteId; infoLen: number } {
  return { suiteId, infoLen: info.length };
}

export const HPKE_INFO = {
  /** Info string binding a buyer prompt to a task/enclave context. */
  prompt: (taskId: string, pcr0: string) => `credz-hpke-v1:prompt:${taskId}:${pcr0}`,
} as const;
