/**
 * Enclave abstraction: an attested execution boundary holding an ephemeral
 * HPKE keypair. In production this is an AWS Nitro Enclave (or Intel TDX
 * workload) whose image measurement is pinned by the buyer; for local
 * development and tests `LocalEnclave` implements the exact same interface
 * with an in-process keypair and a locally-signed attestation document.
 *
 * Protocol:
 *   1. Enclave boots → generates ephemeral X25519 HPKE keypair in memory.
 *   2. `attest(nonce)` → COSE_Sign1 document with PCRs + user_data = HPKE pk.
 *   3. Buyer verifies document against the pinned root + expected PCRs,
 *      extracts the HPKE pk from `user_data`, and seals the prompt to it.
 *   4. Enclave opens with its private key (`open`) — nobody outside the
 *      attested boundary ever sees the plaintext.
 */
import { readFileSync } from 'node:fs';
import {
  hpkeGenerateKeyPair,
  hpkeOpen,
  hpkeSeal,
  hpkeSealJson,
  hpkeOpenJson,
  HPKE_SUITE_X25519_SHA256_CHACHA20POLY1305,
  HPKE_INFO,
  type HpkeSealed,
  type HpkeSuiteId,
} from '@credz/shared';
import { createHash, randomBytes } from 'node:crypto';
import {
  buildAttestationDocument,
  fromHex,
  toHex,
  verifyNitroAttestation,
  type NitroAttestationPayload,
} from './nitro.js';
import { AttestationError, type VerifiedAttestation } from './types.js';

export interface EnclaveMeasurements {
  /** SHA-384 hex of the enclave image (PCR0). */
  pcr0: string;
  /** SHA-384 hex of the Linux kernel/ramdisk (PCR1). */
  pcr1: string;
  /** SHA-384 hex of the parent application (PCR2). */
  pcr2: string;
}

/** Deterministic measurement stub for the local simulator (hash of the image tag). */
export function measurementForImage(imageTag: string): string {
  return createHash('sha384').update(`credz-enclave-image:v1:${imageTag}`).digest('hex');
}

export interface LocalEnclaveOptions {
  /** Enclave image tag (hashed to produce PCRs). */
  imageTag?: string;
  /** Pinned root certificate (PEM or DER bytes). */
  rootCert: string | Uint8Array;
  /** Leaf certificate (DER bytes). */
  leafCertDer: Uint8Array;
  /** Leaf signing key (PKCS#8 DER bytes). */
  leafKeyPkcs8Der: Uint8Array;
  /** Intermediates between leaf and root (DER). */
  intermediatesDer?: Uint8Array[];
  /** Explicit PCR overrides. */
  measurements?: Partial<EnclaveMeasurements>;
  /** Injectable clock. */
  nowMs?: () => number;
}

/**
 * In-process enclave simulator: same API surface as the production enclave
 * sidecar, with locally verifiable attestations.
 */
export class LocalEnclave {
  readonly hpke = hpkeGenerateKeyPair();
  readonly measurements: EnclaveMeasurements;
  private readonly opts: LocalEnclaveOptions;

  constructor(opts: LocalEnclaveOptions) {
    this.opts = opts;
    this.measurements = {
      pcr0: opts.measurements?.pcr0 ?? measurementForImage(opts.imageTag ?? 'credz-router-enclave-v1'),
      pcr1: opts.measurements?.pcr1 ?? measurementForImage('linux-6.1-nitro'),
      pcr2: opts.measurements?.pcr2 ?? measurementForImage('credz-parent-app-v1'),
    };
  }

  /** Public key a buyer seals prompts to. */
  get publicKey(): Uint8Array {
    return new Uint8Array(this.hpke.pk);
  }

  /** Produce a Nitro-shaped attestation document binding the HPKE public key. */
  attest(nonce?: Uint8Array): Uint8Array {
    const payload: NitroAttestationPayload = {
      module_id: 'i-local-enclave-sim',
      digest: 'SHA384',
      timestamp: (this.opts.nowMs ?? Date.now)(),
      pcrs: {
        '0': fromHex(this.measurements.pcr0),
        '1': fromHex(this.measurements.pcr1),
        '2': fromHex(this.measurements.pcr2),
      },
      certificate: this.opts.leafCertDer,
      cabundle: this.opts.intermediatesDer ?? [],
      user_data: new Uint8Array(this.hpke.pk),
      ...(nonce ? { nonce } : {}),
    };
    return buildAttestationDocument({ payload, leafKeyPkcs8Der: Buffer.from(this.opts.leafKeyPkcs8Der) });
  }

  /** Decrypt a buyer-sealed payload (JSON). Throws if the AAD/info doesn't match. */
  openJson<T = unknown>(sealed: { suite: HpkeSuiteId; enc: string; ct: string }, info: string, aad = ''): T {
    return hpkeOpenJson<T>(this.hpke.sk, sealed, info, aad);
  }

  /** Decrypt raw bytes. */
  open(sealed: HpkeSealed, info: Uint8Array, aad: Uint8Array = new Uint8Array(0)): Buffer {
    return hpkeOpen(this.hpke.sk, sealed, info, aad);
  }
}

/** Load the fixture CA chain + leaf signing key from a directory (dev/test). */
export function loadEnclaveFixtures(dir: string): LocalEnclaveOptions {
  return {
    rootCert: readFileSync(`${dir}/root.der`),
    leafCertDer: new Uint8Array(readFileSync(`${dir}/leaf.der`)),
    leafKeyPkcs8Der: new Uint8Array(readFileSync(`${dir}/leaf-test-signing.key`)),
  };
}

export interface EnclaveAttestationRequest {
  /** Freshness challenge from the buyer. */
  nonce?: Uint8Array;
}

/** Buyer-side: verify an enclave's attestation and bind to its HPKE key. */
export function verifyEnclaveAttestation(args: {
  attestation: Uint8Array;
  rootCert: string | Uint8Array;
  expectedPcrs: { pcr0: string; pcr1?: string; pcr2?: string };
  nonce?: Uint8Array;
  expectedHpkePublicKey?: Uint8Array;
  nowMs?: number;
  maxTimeSkewMs?: number;
}): { verified: VerifiedAttestation; hpkePublicKey: Uint8Array } {
  const expectedPcrs: Record<string, string> = { '0': args.expectedPcrs.pcr0 };
  if (args.expectedPcrs.pcr1) expectedPcrs['1'] = args.expectedPcrs.pcr1;
  if (args.expectedPcrs.pcr2) expectedPcrs['2'] = args.expectedPcrs.pcr2;
  const verified = verifyNitroAttestation(args.attestation, {
    rootCert: args.rootCert,
    expectedPcrs,
    ...(args.nonce ? { expectedNonce: args.nonce } : {}),
    ...(args.expectedHpkePublicKey ? { expectedUserData: args.expectedHpkePublicKey } : {}),
    ...(args.nowMs !== undefined ? { nowMs: args.nowMs } : {}),
    ...(args.maxTimeSkewMs !== undefined ? { maxTimeSkewMs: args.maxTimeSkewMs } : {}),
  });
  const pk = verified.userData;
  if (!pk || pk.length !== 32) {
    throw new AttestationError('attestation does not bind a 32-byte HPKE public key in user_data', 'user_data_mismatch');
  }
  if (args.expectedHpkePublicKey && Buffer.compare(Buffer.from(pk), Buffer.from(args.expectedHpkePublicKey)) !== 0) {
    throw new AttestationError('attested HPKE public key does not match the expected key', 'user_data_mismatch');
  }
  return { verified, hpkePublicKey: new Uint8Array(pk) };
}

/**
 * Buyer-side: seal a chat prompt to a verified enclave public key.
 * Returns the wire envelope plus the HPKE `info` string the enclave needs.
 */
export function sealPromptToEnclave(args: {
  hpkePublicKey: Uint8Array;
  prompt: { messages: unknown[]; model: string; maxOutputTokens?: number; temperature?: number; taskId: string };
  pcr0: string;
  suiteId?: HpkeSuiteId;
}): { envelope: { suite: HpkeSuiteId; enc: string; ct: string }; info: string; suite: HpkeSuiteId } {
  const info = HPKE_INFO.prompt(args.prompt.taskId, args.pcr0);
  const suite = args.suiteId ?? HPKE_SUITE_X25519_SHA256_CHACHA20POLY1305;
  const envelope = hpkeSealJson(args.prompt, args.hpkePublicKey, info, '', suite);
  return { envelope, info, suite };
}

/** Convenience for tests: seal arbitrary bytes. */
export function sealBytesToKey(pk: Uint8Array, plaintext: Uint8Array, info: Uint8Array, aad: Uint8Array = new Uint8Array(0)): HpkeSealed {
  return hpkeSeal(pk, plaintext, info, aad);
}

export { toHex, fromHex, randomBytes, HPKE_INFO, hpkeSeal, hpkeOpen, hpkeSealJson, hpkeOpenJson };
export type { VerifiedAttestation };
