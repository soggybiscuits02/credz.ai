/**
 * Settlement helpers for buyers, minters and stakers: read epochs, verify
 * Merkle proofs locally with the same leaf encoding the on-chain
 * `CredzClearinghouse` contract uses, and fetch proofs for a wallet.
 */
import type { Address, Hex } from 'viem';
import { hashPair, settlementLeaf } from '@credz/shared';
import type { CredzClient } from './client.js';

export interface EpochLeaf {
  wallet: Address;
  cumulativeEarned: string;
  proof: Hex[];
}

export interface EpochSummary {
  epoch_id: number;
  merkle_root: Hex;
  tree_size: number;
  total_amount_micro: string;
  total_amount_usdc: string;
  tx_hash: string | null;
  submitted_on_chain?: boolean;
  proofs: EpochLeaf[];
}

/** Fetch a settlement epoch (root, tree size, and every wallet's proof). */
export async function getEpoch(client: CredzClient, epochId: number): Promise<EpochSummary> {
  return client.get<EpochSummary>(`/v1/settlements/${epochId}`);
}

/** Fetch the most recent settled epoch (throws if none has been settled). */
export async function getLatestEpoch(client: CredzClient): Promise<EpochSummary> {
  const list = await client.get<{ data: Array<{ epoch_id: number }> }>('/v1/settlements');
  const latest = list.data[0];
  if (!latest) throw new Error('no settlements have been produced yet');
  return getEpoch(client, latest.epoch_id);
}

/** Fetch the proof for a wallet in a given epoch. */
export async function getProof(
  client: CredzClient,
  epochId: number,
  wallet: Address,
): Promise<{ epoch_id: number; wallet: Address; cumulative_earned: string; cumulative_usdc: string; proof: Hex[]; root: Hex }> {
  return client.get(`/v1/settlements/${epochId}/proof/${wallet}`);
}

/**
 * Verify a Merkle proof against a root using sorted-pair hashing
 * (OpenZeppelin `MerkleProof` compatible — the same algorithm the contract
 * uses). `proof` is the audit path from leaf to root.
 */
export function verifyMerkleProof(leaf: Hex, proof: Hex[], root: Hex): boolean {
  let computed = leaf;
  for (const p of proof) computed = hashPair(computed, p);
  return computed.toLowerCase() === root.toLowerCase();
}

/**
 * Locally verify every proof in an epoch summary against its root using the
 * shared leaf encoding (same as the contract). Throws on the first mismatch.
 */
export function verifyEpochSummary(summary: EpochSummary): { ok: boolean; checked: number } {
  let checked = 0;
  for (let i = 0; i < summary.proofs.length; i++) {
    const p = summary.proofs[i];
    const leaf = settlementLeaf(p.wallet, BigInt(p.cumulativeEarned));
    if (!verifyMerkleProof(leaf, p.proof, summary.merkle_root)) {
      throw new Error(`proof ${i} for ${p.wallet} does not verify against root ${summary.merkle_root}`);
    }
    checked++;
  }
  return { ok: true, checked };
}

/** Verify a single wallet proof from `getProof`. */
export function verifyWalletProof(wallet: Address, cumulativeEarned: bigint, proof: Hex[], root: Hex): boolean {
  return verifyMerkleProof(settlementLeaf(wallet, cumulativeEarned), proof, root);
}
