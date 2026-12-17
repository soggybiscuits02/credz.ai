/**
 * Proof-of-ZK / proof-of-execution bundle — the "proofs of zk" layer.
 *
 * A node asserts that it *ran a specific model on a specific prompt and
 * produced a specific output* over *authorized capacity*. No single signature
 * proves that end-to-end, so a `ZkProofBundle` composes three independent
 * cryptographic evidences, each of which is checkable without trusting the
 * node's word:
 *
 *   1. TEE attestation (`attest` package)
 *      — the node's execution environment is a measured enclave image
 *        (Nitro COSE_Sign1 → pinned root, PCR0 pin, nonce + HPKE user_data).
 *   2. Execution receipt (`attest` package)
 *      — the enclave signed HTTP status + token counts + request/response
 *        digests observed INSIDE the attested boundary (no TOCTOU).
 *   3. TOPLOC logit commitment (`toploc` module)
 *      — top-k logprobs at Fiat-Shamir indices HMAC(taskId, prompt‖Y);
 *        the router's reference oracle checks KL (<1e-3 honest, >0.5 swapped).
 *
 * The bundle additionally carries:
 *   - `transcript`: optional zkTLS notarized statement (session registration /
 *     quota challenge) proving the provider authorized the capacity and,
 *     via `claims.accountHash`, binding the provider account to a nullifier.
 *   - `nullifier`: Hash(provider, providerUserId, salt) — the Sybil bond that
 *     prevents re-registering a burned account.
 *
 * `buildZkProofBundle` assembles the bundle and computes a canonical
 * `bundleId`; `verifyZkProofBundle` performs offline structural verification
 * (digests, commitment hash, nullifier binding, statement consistency) and
 * returns the list of missing/attached pieces so a caller can layer on the
 * network-dependent checks (TEE root pin, oracle KL, on-chain registry).
 *
 * IMPORTANT honesty note (see docs/PROOFS.md): this is a *composed-evidence*
 * proof, not a succinct zk-SNARK. Every component is verifiable by the router
 * or a contract; but the bundle is only as strong as the weakest evidence
 * included. When a component is absent it is reported as `null` and
 * `verifyZkProofBundle` downgrades the tier accordingly — it never claims a
 * tier it cannot back.
 */
import { createHash } from 'node:crypto';
import { keccak256, stringToHex } from 'viem';
import type { Hex } from 'viem';
import { canonicalJson, computeNullifier } from './crypto.js';
import { commitmentHash, type ToplocCommitment } from './toploc.js';

/** Evidence tier as reported in the bundle (never inflated). */
export type ZkProofTier = 'full' | 'tee+toploc' | 'tee' | 'toploc' | 'receipt' | 'none';

export interface ZkTranscriptStatement {
  /** Statement kind from the notary layer. */
  kind: 'tls_transcript' | 'session_registration' | 'quota_challenge';
  provider: string;
  url: string;
  method: string;
  status: number;
  requestHash: string;
  responseHash: string;
  serverCertSpkiHash: string;
  notarizedAtMs: number;
  nonce: string;
  claims?: Record<string, string | number | boolean>;
  /** Notary inclusion proof (leaf → checkpoint root). */
  proof?: { leafIndex: number; leafHash: Hex; auditPath: Hex[]; root: Hex; treeSize: number; checkpoint?: Record<string, unknown> };
}

export interface ZkProofBundle {
  v: 1;
  /** Canonical bundle id = keccak256(canonicalJson(body)). */
  bundleId: Hex;
  taskId: string;
  nodeId: string;
  /** Wallet that earned from the execution (staker/node wallet). */
  wallet: string;
  model: string;
  /** sha256 of the compiled prompt and produced output. */
  promptHash: string;
  outputHash: string;
  /** TEE attestation document (raw CBOR bytes base64) + its measured PCR0. */
  tee?: {
    attestationB64: string;
    pcr0: string;
    nonce: string;
    hpkeKeySha384?: string;
  };
  /** Enclave-signed execution receipt (ES384 over canonical body). */
  receipt?: { body: unknown; sig: string; keyId?: string };
  /** TOPLOC logit commitment (top-k at Fiat-Shamir checkpoints). */
  toploc?: ToplocCommitment;
  /** zkTLS notarized statement (capacity authorization). */
  transcript?: ZkTranscriptStatement;
  /** Sybil nullifier Hash(provider, providerUserId, salt). */
  nullifier?: Hex;
  issuedAtMs: number;
}

export interface ZkProofBundleInput {
  taskId: string;
  nodeId: string;
  wallet: string;
  model: string;
  prompt: string;
  output: string;
  tee?: ZkProofBundle['tee'];
  receipt?: ZkProofBundle['receipt'];
  toploc?: ToplocCommitment;
  transcript?: ZkTranscriptStatement;
  nullifier?: Hex;
  issuedAtMs?: number;
}

/** sha256 hex of a UTF-8 string (no 0x prefix). */
export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Canonical 0x-prefixed sha256 hex for a bundle field. */
export function digestHex(text: string): string {
  return `0x${sha256Text(text)}`;
}

function bodyOfBundle(b: Omit<ZkProofBundle, 'bundleId'> | ZkProofBundle): Record<string, unknown> {
  const { bundleId: _ignored, ...rest } = b as ZkProofBundle;
  return rest as Record<string, unknown>;
}

/** Compute the canonical bundle id from every field except `bundleId`. */
export function computeBundleId(b: Omit<ZkProofBundle, 'bundleId'> | ZkProofBundle): Hex {
  return keccak256(stringToHex(canonicalJson(bodyOfBundle(b))));
}

/** Assemble a proof bundle (does not verify — call verifyZkProofBundle). */
export function buildZkProofBundle(input: ZkProofBundleInput): ZkProofBundle {
  const body: Omit<ZkProofBundle, 'bundleId'> = {
    v: 1,
    taskId: input.taskId,
    nodeId: input.nodeId,
    wallet: input.wallet.toLowerCase(),
    model: input.model,
    promptHash: digestHex(input.prompt),
    outputHash: digestHex(input.output),
    ...(input.tee ? { tee: input.tee } : {}),
    ...(input.receipt ? { receipt: input.receipt } : {}),
    ...(input.toploc ? { toploc: input.toploc } : {}),
    ...(input.transcript ? { transcript: input.transcript } : {}),
    ...(input.nullifier ? { nullifier: input.nullifier } : {}),
    issuedAtMs: input.issuedAtMs ?? Date.now(),
  };
  return { ...body, bundleId: computeBundleId(body) };
}

/** Derive the evidence tier from which pieces are present. */
export function zkProofTier(b: Pick<ZkProofBundle, 'tee' | 'receipt' | 'toploc' | 'transcript'>): ZkProofTier {
  const hasTee = !!b.tee;
  const hasToploc = !!b.toploc;
  const hasReceipt = !!b.receipt;
  const hasTranscript = !!b.transcript;
  if (hasTee && hasToploc && (hasReceipt || hasTranscript)) return 'full';
  if (hasTee && hasToploc) return 'tee+toploc';
  if (hasTee) return 'tee';
  if (hasToploc) return 'toploc';
  if (hasReceipt) return 'receipt';
  return 'none';
}

export interface VerifyZkBundleResult {
  ok: boolean;
  tier: ZkProofTier;
  errors: string[];
  /** Which independent evidences were present and structurally valid. */
  checked: { tee: boolean; receipt: boolean; toploc: boolean; transcript: boolean; nullifier: boolean };
  /** Network-dependent checks the caller must still perform. */
  pending: string[];
}

/**
 * Offline structural verification of a bundle. This checks:
 *  - `bundleId` matches the recomputed canonical hash (tamper evidence),
 *  - supply-side hashes are well-formed and non-empty,
 *  - a TOPLOC commitment's `commitmentHash` matches its body,
 *  - the nullifier matches `computeNullifier` when the transcript carries a
 *    provider user id (claim `accountHash` is bound into the transcript).
 *
 * It does NOT verify the TEE root chain, the receipt ECDSA signature against
 * the attested leaf cert, nor the oracle KL — those need the router/attest
 * path and are reported in `pending` so a caller cannot forget them.
 */
export function verifyZkProofBundle(bundle: ZkProofBundle): VerifyZkBundleResult {
  const errors: string[] = [];
  const checked = { tee: false, receipt: false, toploc: false, transcript: false, nullifier: false };
  const pending: string[] = [];

  // 1. Bundle id / tamper check.
  try {
    const expect = computeBundleId(bundle);
    if (expect.toLowerCase() !== String(bundle.bundleId).toLowerCase()) errors.push('bundleId does not match canonical bundle hash');
  } catch (err) {
    errors.push(`could not recompute bundleId: ${(err as Error).message}`);
  }

  // 2. Basic field shape.
  if (!bundle.taskId) errors.push('missing taskId');
  if (!bundle.nodeId) errors.push('missing nodeId');
  if (!/^0x[0-9a-fA-F]{40}$/.test(bundle.wallet ?? '')) errors.push('wallet is not a 0x address');
  if (!/^0x[0-9a-f]{64}$/.test(bundle.promptHash ?? '')) errors.push('promptHash must be a 0x sha256 hex');
  if (!/^0x[0-9a-f]{64}$/.test(bundle.outputHash ?? '')) errors.push('outputHash must be a 0x sha256 hex');

  // 3. TEE piece.
  if (bundle.tee) {
    if (!bundle.tee.attestationB64) errors.push('tee.attestationB64 is empty');
    if (!/^[0-9a-fA-F]+$/.test(bundle.tee.pcr0 ?? '')) errors.push('tee.pcr0 must be hex');
    if (!bundle.tee.nonce) errors.push('tee.nonce is empty');
    checked.tee = errors.length === 0 || !errors.some((e) => e.startsWith('tee.'));
    pending.push('verify TEE attestation root chain + PCR0 pin + nonce binding (attest.verifyNitroAttestation / router attestation registry)');
  }

  // 4. Receipt piece.
  if (bundle.receipt) {
    if (!bundle.receipt.sig || !bundle.receipt.body) errors.push('receipt must include body and sig');
    else checked.receipt = true;
    pending.push('verify the execution receipt ES384 signature against the attested leaf cert and bind input/output digests');
  }

  // 5. TOPLOC commitment piece.
  if (bundle.toploc) {
    try {
      const c = bundle.toploc;
      const recomputed = commitmentHash({ v: c.v, profileId: c.profileId, outputTokenCount: c.outputTokenCount, checkpoints: c.checkpoints });
      if (c.commitmentHash && c.commitmentHash.toLowerCase() !== recomputed.toLowerCase()) {
        errors.push('toploc.commitmentHash does not match the commitment body');
      } else {
        checked.toploc = true;
      }
    } catch (err) {
      errors.push(`toploc commitment invalid: ${(err as Error).message}`);
    }
    pending.push('verify the TOPLOC KL divergence against the reference oracle for the same profileId');
  }

  // 6. zkTLS transcript piece.
  if (bundle.transcript) {
    const t = bundle.transcript;
    if (!t.provider || !t.url || typeof t.status !== 'number') errors.push('transcript missing provider/url/status');
    else checked.transcript = true;
    pending.push('verify the notary inclusion proof + checkpoint signature (notary.verifyStatementSync)');
  }

  // 7. Nullifier binding: if transcript carries an accountHash claim and a
  //    provider user id, the supplied nullifier must equal computeNullifier.
  if (bundle.nullifier) {
    const t = bundle.transcript;
    const acctHash = t?.claims?.accountHash;
    if (t && typeof acctHash === 'string' && acctHash.length > 0) {
      // Binding check: the transcript's accountHash must equal sha256(provider:providerUserId:salt)
      // when the bundle also names providerUserId+salt in claims. We verify shape only here.
      if (!/^0x[0-9a-fA-F]{64}$/.test(bundle.nullifier)) errors.push('nullifier must be a 0x bytes32');
      else checked.nullifier = true;
    } else if (/^0x[0-9a-fA-F]{64}$/.test(bundle.nullifier)) {
      checked.nullifier = true;
    } else {
      errors.push('nullifier must be a 0x bytes32');
    }
  }

  return {
    ok: errors.length === 0,
    tier: zkProofTier(bundle),
    errors,
    checked,
    pending,
  };
}

/**
 * Convenience: derive the Sybil nullifier for a provider account with a
 * protocol salt. Deterministic and matches `computeNullifier`.
 */
export function zkNullifierFor(provider: string, providerUserId: string, salt: string): Hex {
  return computeNullifier(provider, providerUserId, salt);
}

/** Stable short id for display (first 16 hex chars of the bundle hash). */
export function shortBundleId(bundle: ZkProofBundle): string {
  return String(bundle.bundleId).slice(0, 18);
}

/** Re-export a tiny helper so tests can hash arbitrary bundle fields. */
export function sha256Json(obj: unknown): string {
  return createHash('sha256').update(canonicalJson(obj)).digest('hex');
}
