/**
 * Synchronous zkTLS statement verification (full blueprint, end-to-end).
 *
 * `NotaryService.verifyStatement` is async (viem `verifyTypedData`). Session
 * registration on the router is synchronous, so this module re-implements the
 * exact same checks with synchronous primitives:
 *
 *   1. statement schema (`validateStatement`)
 *   2. leaf binding: leafHashOf(statement) === proof.leafHash
 *   3. RFC-6962 inclusion: leaf → audit path → root === proof.root
 *   4. checkpoint root binding: proof.checkpoint.root === proof.root
 *   5. EIP-712 checkpoint signature recovers to the pinned notary address
 *      (domain = CredzNotary v1, chainId, verifyingContract = notary address)
 *
 * Recovery uses `@noble/curves` secp256k1 + viem's `hashTypedData`, so it is
 * bit-for-bit compatible with signatures produced by viem's
 * `signTypedData`/`privateKeyToAccount` in the notary service.
 */
import { hashTypedData, keccak256, type Address, type Hex } from 'viem';
import { secp256k1 } from '@noble/curves/secp256k1';
import { NOTARY_DOMAIN_NAME, NOTARY_DOMAIN_VERSION } from '@credz/shared';
import { leafHashOf } from './hash.js';
import { verifyInclusion } from './merkle.js';
import { CHECKPOINT_TYPES, validateStatement, type NotaryDomain } from './service.js';
import type { InclusionProof, NotaryCheckpoint, TranscriptStatement } from './types.js';

const HEX_RE = /^0x[0-9a-fA-F]+$/;

/** Recover the signer address of an EIP-712 digest from a 65-byte signature (sync). */
export function recoverDigestAddressSync(digest: Hex, signature: Hex): Address | null {
  if (!HEX_RE.test(signature)) return null;
  const raw = signature.slice(2);
  if (raw.length < 128) return null;
  const r = raw.slice(0, 64);
  const s = raw.slice(64, 128);
  const vHex = raw.slice(128, 130);
  let v = parseInt(vHex || '0', 16);
  if (v >= 27) v -= 27;
  if (v !== 0 && v !== 1) return null;
  try {
    const sig = new secp256k1.Signature(BigInt(`0x${r}`), BigInt(`0x${s}`)).addRecoveryBit(v);
    const pub = sig.recoverPublicKey(digest.slice(2)).toRawBytes(false); // 65 bytes: 0x04 || X || Y
    const uncompressed = pub.length === 65 && pub[0] === 4 ? pub.slice(1) : pub;
    const hash = keccak256(uncompressed);
    return `0x${hash.slice(-40)}` as Address;
  } catch {
    return null;
  }
}

/** Compute the EIP-712 digest of a notary checkpoint (sync; same as signTypedData). */
export function checkpointDigest(cp: NotaryCheckpoint, domain: NotaryDomain): Hex {
  return hashTypedData({
    domain: {
      name: domain.name ?? NOTARY_DOMAIN_NAME,
      version: domain.version ?? NOTARY_DOMAIN_VERSION,
      chainId: domain.chainId,
      verifyingContract: domain.verifyingContract,
    },
    types: CHECKPOINT_TYPES,
    primaryType: 'Checkpoint',
    message: {
      logId: cp.logId,
      seq: BigInt(cp.seq),
      root: cp.root,
      treeSize: BigInt(cp.treeSize),
    },
  });
}

/** Synchronous checkpoint signature verification against a pinned notary address. */
export function verifyCheckpointSync(cp: NotaryCheckpoint, domain: NotaryDomain, expectedAddress?: Address): boolean {
  if (!cp || typeof cp.signature !== 'string' || !HEX_RE.test(cp.signature)) return false;
  if (!cp.root || !HEX_RE.test(cp.root)) return false;
  const digest = checkpointDigest(cp, domain);
  const recovered = recoverDigestAddressSync(digest, cp.signature as Hex);
  if (!recovered) return false;
  const want = (expectedAddress ?? domain.verifyingContract).toLowerCase();
  return recovered.toLowerCase() === want;
}

export interface VerifyStatementSyncArgs {
  statement: TranscriptStatement;
  proof: InclusionProof;
  /** Notary EIP-712 domain (chainId + verifyingContract = notary address). */
  domain: NotaryDomain;
  /** Pinned notary address (defaults to `domain.verifyingContract`). */
  notaryAddress?: Address;
}

export interface VerifyStatementSyncResult {
  ok: boolean;
  /** Machine-readable failure reason when `ok` is false. */
  reason?: string;
}

/**
 * Full synchronous verification: statement → leaf → inclusion → root →
 * checkpoint signature. Equivalent to `NotaryService.verifyStatement`.
 */
export function verifyStatementSync(args: VerifyStatementSyncArgs): VerifyStatementSyncResult {
  const { statement, proof, domain } = args;
  const invalid = validateStatement(statement);
  if (invalid) return { ok: false, reason: `invalid_statement:${invalid}` };
  if (!proof || typeof proof !== 'object') return { ok: false, reason: 'missing_proof' };
  if (!proof.leafHash || !proof.root || !Array.isArray(proof.auditPath)) return { ok: false, reason: 'malformed_proof' };
  const leaf = leafHashOf(statement);
  if (leaf.toLowerCase() !== proof.leafHash.toLowerCase()) return { ok: false, reason: 'leaf_hash_mismatch' };
  if (!proof.checkpoint || proof.checkpoint.root?.toLowerCase() !== proof.root.toLowerCase()) {
    return { ok: false, reason: 'checkpoint_root_mismatch' };
  }
  if (!verifyInclusion(proof.leafHash, proof.auditPath, proof.leafIndex, proof.root)) {
    return { ok: false, reason: 'inclusion_failed' };
  }
  if (!verifyCheckpointSync(proof.checkpoint, domain, args.notaryAddress)) {
    return { ok: false, reason: 'checkpoint_signature_invalid' };
  }
  return { ok: true };
}
