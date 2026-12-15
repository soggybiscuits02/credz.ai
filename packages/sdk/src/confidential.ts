/**
 * V2.2 confidential-routing client verification: the SDK three-step dual-pin
 * check performed BEFORE any HPKE prompt sealing is allowed.
 *
 *   1. COSE_Sign1 attestation signature verifies against the pinned AWS Nitro
 *      root (the Nitro root cert is compiled into the SDK, not fetched).
 *   2. The attested PCR0 is present in the on-chain `EnclaveRegistry` on Base
 *      L2 (read-only `eth_call`, no keys). Publishing on-chain is subject to
 *      the contract's 48h public timelock; revocation is immediate.
 *   3. The attested PCR0 is byte-equal to `HARDCODED_SDK_RELEASE_PCR0` — the
 *      measurement shipped with *this* SDK release. An operator (or even a
 *      compromised registry admin) cannot silently swap the enclave image out
 *      from under an existing SDK build: the client literally doesn't trust it.
 *
 * Any mismatch throws `SecurityAttestationMismatchError` and the client never
 * sees the HPKE public key, so no prompt material can be sealed to it.
 */
import { verifyNitroAttestation, sealPromptToEnclave } from '@credz/attest';

/**
 * The enclave image measurement (Nitro PCR0, 48-byte SHA-384 hex) compiled into
 * this SDK release. Bump this constant in the same PR that bumps the enclave
 * image; the on-chain registry must approve the same value after its 48h
 * timelock. `sha384("credz-enclave-image:v1:credz-router-enclave-v1")`.
 */
export const HARDCODED_SDK_RELEASE_PCR0 =
  '4c49a9083f4f314e36c50f2c645eef2f0ea7564df7052972ae28599c337ef4c4fc7f868853047f2c03188fb40b8f665f' as const;

/** Default: the registry deployed on Base mainnet (chain 8453). Override per environment. */
export const DEFAULT_ENCLAVE_REGISTRY_ADDRESS = '0x0000000000000000000000000000000000000000' as const;

export type DualPinFailureStep = 'cose_verification' | 'onchain_registry' | 'sdk_release_pin';

export class SecurityAttestationMismatchError extends Error {
  readonly step: DualPinFailureStep;
  readonly pcr0?: string;
  constructor(step: DualPinFailureStep, message: string, pcr0?: string) {
    super(`[${step}] ${message}`);
    this.name = 'SecurityAttestationMismatchError';
    this.step = step;
    if (pcr0) this.pcr0 = pcr0;
  }
}

/** Reads `EnclaveRegistry.isValidPcr0(bytes)` on Base L2 via `eth_call`. */
export interface RegistryReader {
  isValidPcr0(pcr0Hex: string): Promise<boolean>;
}

/** Build a `RegistryReader` backed by a plain JSON-RPC `eth_call` (no viem dependency needed). */
export function createRpcRegistryReader(args: {
  rpcUrl: string;
  registryAddress: `0x${string}`;
  fetchImpl?: typeof fetch;
}): RegistryReader {
  const f = args.fetchImpl ?? fetch;
  // isValidPcr0(bytes) selector = keccak256("isValidPcr0(bytes)")[0:4]
  const selector = '0x6ac8bd70'; // keccak256("isValidPcr0(bytes)").slice(0,10)
  const encodeBytes = (hex: string): string => {
    const clean = hex.replace(/^0x/, '');
    const lenBytes = clean.length / 2;
    const padded = clean.padEnd(Math.ceil(lenBytes / 32) * 64, '0');
    // offset (32) + length + data
    return `${selector}${(32).toString(16).padStart(64, '0')}${lenBytes.toString(16).padStart(64, '0')}${padded}`;
  };
  return {
    async isValidPcr0(pcr0Hex: string): Promise<boolean> {
      const data = encodeBytes(pcr0Hex);
      const res = await f(args.rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: args.registryAddress, data }, 'latest'] }),
      });
      if (!res.ok) throw new SecurityAttestationMismatchError('onchain_registry', `registry RPC HTTP ${res.status}`);
      const body = (await res.json()) as { result?: string; error?: { message?: string } };
      if (body.error) throw new SecurityAttestationMismatchError('onchain_registry', `registry eth_call error: ${body.error.message ?? 'unknown'}`);
      const word = (body.result ?? '0x').replace(/^0x/, '').padStart(64, '0');
      return BigInt(`0x${word}`) === 1n;
    },
  };
}

export interface VerifyDualPinArgs {
  /** Raw CBOR COSE_Sign1 Nitro attestation document. */
  attestation: Uint8Array;
  /** Pinned AWS Nitro root certificate (PEM or DER). */
  rootCert: string | Uint8Array;
  /** On-chain registry reader (Base L2). */
  registry: RegistryReader;
  /** Expected measurement pin; defaults to `HARDCODED_SDK_RELEASE_PCR0`. */
  sdkReleasePcr0?: string;
  /** Optional freshness nonce challenge echoed in the attestation. */
  nonce?: Uint8Array;
  /** Optional HPKE public key expected in user_data. */
  expectedHpkePublicKey?: Uint8Array;
  nowMs?: number;
  maxTimeSkewMs?: number;
}

export interface VerifiedEnclaveIdentity {
  pcr0: string;
  pcr1?: string;
  pcr2?: string;
  hpkePublicKey: Uint8Array;
  moduleId: string;
  leafSpkiSha384: string;
}

/**
 * The SDK three-step dual-pin check. Returns ONLY the verified enclave identity
 * + HPKE public key; callers must seal prompts exclusively to that key.
 */
export async function verifyEnclaveDualPin(args: VerifyDualPinArgs): Promise<VerifiedEnclaveIdentity> {
  const pinned = (args.sdkReleasePcr0 ?? HARDCODED_SDK_RELEASE_PCR0).toLowerCase().replace(/^0x/, '');

  // Step 1 — COSE signature against the pinned Nitro root. No expected PCR0 is
  // supplied here: the PCR0 is *extracted* from the verified document so it can
  // be checked against the registry and the compiled-in pin in steps 2 and 3.
  let verified: ReturnType<typeof verifyNitroAttestation>;
  let hpkePublicKey: Uint8Array;
  try {
    verified = verifyNitroAttestation(args.attestation, {
      rootCert: args.rootCert,
      expectedPcrs: {},
      ...(args.nonce ? { expectedNonce: args.nonce } : {}),
      ...(args.expectedHpkePublicKey ? { expectedUserData: args.expectedHpkePublicKey } : {}),
      ...(args.nowMs !== undefined ? { nowMs: args.nowMs } : {}),
      ...(args.maxTimeSkewMs !== undefined ? { maxTimeSkewMs: args.maxTimeSkewMs } : {}),
    });
  } catch (err) {
    throw new SecurityAttestationMismatchError('cose_verification', (err as Error).message);
  }
  const pk = verified.userData;
  if (!pk || pk.length !== 32) {
    throw new SecurityAttestationMismatchError('cose_verification', 'attestation does not bind a 32-byte HPKE public key in user_data');
  }
  hpkePublicKey = new Uint8Array(pk);

  const pcr0 = (verified.pcrs['0'] ?? '').toLowerCase().replace(/^0x/, '');
  if (!pcr0) {
    throw new SecurityAttestationMismatchError('cose_verification', 'attestation document contains no PCR0');
  }

  // Step 2 — PCR0 approved in the on-chain EnclaveRegistry (Base L2).
  let onchainValid = false;
  try {
    onchainValid = await args.registry.isValidPcr0(pcr0);
  } catch (err) {
    if (err instanceof SecurityAttestationMismatchError) throw err;
    throw new SecurityAttestationMismatchError('onchain_registry', `registry read failed: ${(err as Error).message}`, pcr0);
  }
  if (!onchainValid) {
    throw new SecurityAttestationMismatchError('onchain_registry', `PCR0 ${pcr0.slice(0, 16)}… is not approved in the on-chain EnclaveRegistry`, pcr0);
  }

  // Step 3 — PCR0 equals the SDK release pin (compiled-in constant).
  if (pcr0 !== pinned) {
    throw new SecurityAttestationMismatchError(
      'sdk_release_pin',
      `PCR0 mismatch: enclave ${pcr0.slice(0, 16)}… != SDK release pin ${pinned.slice(0, 16)}…`,
      pcr0,
    );
  }

  return {
    pcr0,
    ...(verified.pcrs['1'] ? { pcr1: verified.pcrs['1'] } : {}),
    ...(verified.pcrs['2'] ? { pcr2: verified.pcrs['2'] } : {}),
    hpkePublicKey,
    moduleId: verified.moduleId,
    leafSpkiSha384: verified.leafSpkiSha384,
  };
}

/**
 * Convenience: verify the dual pin, then seal a chat prompt to the verified
 * enclave's HPKE key. Throws `SecurityAttestationMismatchError` before sealing
 * if any of the three checks fail.
 */
export async function sealPromptToVerifiedEnclave(args: VerifyDualPinArgs & {
  taskId: string;
  model: string;
  messages: unknown[];
  maxOutputTokens?: number;
  temperature?: number;
}): Promise<{ identity: VerifiedEnclaveIdentity; envelope: { suite: ReturnType<typeof sealPromptToEnclave>['envelope']['suite']; enc: string; ct: string }; info: string }> {
  const identity = await verifyEnclaveDualPin(args);
  const sealed = sealPromptToEnclave({
    hpkePublicKey: identity.hpkePublicKey,
    pcr0: identity.pcr0,
    prompt: {
      taskId: args.taskId,
      model: args.model,
      messages: args.messages,
      ...(args.maxOutputTokens !== undefined ? { maxOutputTokens: args.maxOutputTokens } : {}),
      ...(args.temperature !== undefined ? { temperature: args.temperature } : {}),
    },
  });
  return {
    identity,
    envelope: { suite: sealed.envelope.suite, enc: sealed.envelope.enc, ct: sealed.envelope.ct },
    info: sealed.info,
  };
}
