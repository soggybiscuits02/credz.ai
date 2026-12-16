/**
 * Settlement — 24-hour epoch clearing.
 *
 * At epoch end the router:
 *   1. snapshots cumulative lifetime earnings per wallet (minter/staker/audit/treasury)
 *   2. builds the settlement Merkle tree over
 *        leaf_i = keccak256(bytes.concat(keccak256(abi.encode(wallet_i, cumulativeEarned_i))))
 *      (OpenZeppelin MerkleProof-compatible, sorted pairs)
 *   3. collects each buyer's highest-nonce EIP-712 SpendVoucher from the epoch
 *      and the list of slashed nullifiers
 *   4. persists the epoch (root, leaves, vouchers) and, if an on-chain
 *      submitter is configured, submits `settleEpoch(...)` to the clearinghouse.
 *
 * Sellers/stakers later claim with `claimYield(epochId, cumulativeEarned, proof)`
 * and the contract pays out `cumulativeEarned - cumulativeClaimed`.
 */
import type { Address, Hex } from 'viem';
import {
  buildMerkleTree,
  settlementLeaf,
  type Logger,
  type MerkleTree,
} from '@credz/shared';
import { epochIdAt } from '@credz/shared';
import type { Store } from './store.js';
import type { Ledger } from './ledger.js';
import type { ResolvedRouterConfig, SettlementSubmission, SettlementVoucherInput, SlashedWalletNotice } from './types.js';
import { computeNullifier } from '@credz/shared';

export interface SettlementEpochRecord {
  epochId: number;
  merkleRoot: Hex;
  leaves: Array<{ wallet: string; cumulativeEarned: string; leaf: Hex }>;
  treeSize: number;
  totalAmountMicro: bigint;
  buyers: Array<{ buyer: Address; authorizedCumulative: bigint; nonce: bigint; signature: string }>;
  slashedNullifiers: Hex[];
  txHash: string | null;
  createdAt: number;
}

export interface SettlementResult extends SettlementEpochRecord {
  /** Per-wallet proofs for the epoch's tree (same as tree.getProof(i)). */
  proofs: Array<{ wallet: string; cumulativeEarned: string; proof: Hex[] }>;
  submittedOnChain: boolean;
}

export class SettlementEngine {
  constructor(
    private readonly store: Store,
    private readonly ledger: Ledger,
    private readonly config: ResolvedRouterConfig,
    private readonly logger: Logger,
  ) {}

  /** Build and persist the settlement for `epochId` (default: current epoch). */
  async settleEpoch(epochId: number = epochIdAt()): Promise<SettlementResult> {
    const cumulative = this.ledger.cumulativeEarnings(epochId);
    const entries = cumulative.map((c) => ({
      wallet: c.wallet as Address,
      cumulativeEarned: c.earnedMicro,
      leaf: settlementLeaf(c.wallet as Address, c.earnedMicro),
    }));
    const tree = buildMerkleTree(entries.map((e) => e.leaf));

    // Buyers: highest-nonce voucher on file, with actual spends for this epoch.
    const vouchers = this.store.all<{ buyer: string; epoch_id: number; cumulative_micro: number; nonce: number; signature: string }>(
      'SELECT * FROM vouchers ORDER BY buyer',
    );
    const spendByBuyer = new Map<string, bigint>();
    for (const s of this.ledger.buyerSpendInEpoch(epochId)) {
      spendByBuyer.set(s.buyer.toLowerCase(), (spendByBuyer.get(s.buyer.toLowerCase()) ?? 0n) + s.amountMicro);
    }
    const buyers = vouchers
      .filter((v) => spendByBuyer.has(v.buyer.toLowerCase()) || v.epoch_id === epochId)
      .map((v) => ({
        buyer: v.buyer as Address,
        authorizedCumulative: BigInt(v.cumulative_micro),
        nonce: BigInt(v.nonce),
        signature: v.signature,
        epochId: BigInt(v.epoch_id),
      }));

    // Slashed nullifiers queued for burn (with the wallet that was bound to them).
    const slashedRows = this.store.all<{ nullifier: string; session_id: string | null; provider: string | null; minter_wallet: string | null; burned_reason: string | null }>(
      'SELECT nullifier, session_id, provider, minter_wallet, burned_reason FROM nullifiers WHERE burned = 1',
    );
    const slashedNullifiers = slashedRows.map((r) => r.nullifier as Hex);

    const totalAmountMicro = entries.reduce((s, e) => s + e.cumulativeEarned, 0n);
    const now = Date.now();

    this.store.tx(() => {
      this.store.run(
        `INSERT INTO settlements (epoch_id, merkle_root, leaves_json, tree_size, total_amount_micro, buyers_json, slashed_nullifiers, tx_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(epoch_id) DO UPDATE SET
           merkle_root = excluded.merkle_root,
           leaves_json = excluded.leaves_json,
           tree_size = excluded.tree_size,
           total_amount_micro = excluded.total_amount_micro,
           buyers_json = excluded.buyers_json,
           slashed_nullifiers = excluded.slashed_nullifiers,
           tx_hash = COALESCE(excluded.tx_hash, settlements.tx_hash),
           created_at = excluded.created_at`,
        epochId,
        tree.root,
        JSON.stringify(entries.map((e) => ({ wallet: e.wallet, cumulativeEarned: e.cumulativeEarned.toString(), leaf: e.leaf }))),
        entries.length,
        Number(totalAmountMicro),
        JSON.stringify(
          buyers.map((b) => ({ buyer: b.buyer, authorizedCumulative: b.authorizedCumulative.toString(), nonce: b.nonce.toString(), signature: b.signature })),
          null,
        ),
        JSON.stringify(slashedNullifiers),
        null,
        now,
      );
      this.ledger.markSettled(epochId);
    });

    // Wallets bound to burned nullifiers (via their session) or slashed nodes.
    const slashedWallets: SlashedWalletNotice[] = [];
    for (const r of slashedRows) {
      let wallet: string | null = r.minter_wallet;
      if (r.session_id) {
        const sess = this.store.get<{ minter_wallet: string }>('SELECT minter_wallet FROM sessions WHERE id = ?', r.session_id);
        if (sess?.minter_wallet) wallet = sess.minter_wallet;
      }
      if (wallet && /^0x[0-9a-fA-F]{40}$/.test(wallet)) {
        slashedWallets.push({ wallet: wallet as Address, nullifier: r.nullifier as Hex, reason: r.burned_reason ?? 'burn' });
      }
    }
    // Slashed nodes: bind the node wallet to `slash(wallet, 0)`.
    const slashedNodes = this.store.all<{ wallet: string; slashed: number }>('SELECT wallet, slashed FROM nodes WHERE slashed = 1');
    const slashWalletAddrs = new Set(slashedWallets.map((s) => s.wallet.toLowerCase()));
    for (const n of slashedNodes) {
      if (!n.wallet || !/^0x[0-9a-fA-F]{40}$/.test(n.wallet)) continue;
      if (slashWalletAddrs.has(n.wallet.toLowerCase())) continue;
      slashWalletAddrs.add(n.wallet.toLowerCase());
      slashedWallets.push({ wallet: n.wallet as Address, reason: 'slashed_node' });
    }

    let txHash: string | null = null;
    let submittedOnChain = false;
    if (this.config.settlementChain && (entries.length > 0 || slashedWallets.length > 0)) {
      const submission: SettlementSubmission = {
        epochId: BigInt(epochId),
        merkleRoot: tree.root,
        buyers: buyers.map((b) => b.buyer),
        actualSpends: buyers.map((b) => spendByBuyer.get(b.buyer.toLowerCase()) ?? 0n),
        vouchers: buyers.map((b) => ({ ...b }) as SettlementVoucherInput),
        slashedNullifiers,
        slashedWallets,
      };
      try {
        const res = await this.config.settlementChain.submitSettlement(submission);
        txHash = res.txHash;
        submittedOnChain = true;
        this.store.run('UPDATE settlements SET tx_hash = ? WHERE epoch_id = ?', txHash, epochId);
      } catch (err) {
        this.logger.error(`on-chain settlement submit failed for epoch ${epochId}: ${(err as Error).message}`);
      }
    } else if (this.config.settlementChain && entries.length === 0) {
      this.logger.info(`epoch ${epochId}: no earnings to settle on-chain`);
    }

    const proofs = entries.map((e, i) => ({
      wallet: e.wallet,
      cumulativeEarned: e.cumulativeEarned.toString(),
      proof: tree.getProof(i),
    }));

    this.store.audit('settlement', `epoch ${epochId} settled: ${entries.length} leaves, root ${tree.root.slice(0, 12)}…${submittedOnChain ? ' (on-chain)' : ' (off-chain record)'}`, { epochId, treeSize: entries.length, totalAmountMicro: totalAmountMicro.toString() });

    return {
      epochId,
      merkleRoot: tree.root,
      leaves: entries.map((e) => ({ wallet: e.wallet, cumulativeEarned: e.cumulativeEarned.toString(), leaf: e.leaf })),
      treeSize: entries.length,
      totalAmountMicro,
      buyers,
      slashedNullifiers,
      txHash,
      createdAt: now,
      proofs,
      submittedOnChain,
    };
  }

  getSettlement(epochId: number): SettlementEpochRecord | null {
    const row = this.store.get<{
      epoch_id: number;
      merkle_root: string;
      leaves_json: string;
      tree_size: number;
      total_amount_micro: number;
      buyers_json: string;
      slashed_nullifiers: string;
      tx_hash: string | null;
      created_at: number;
    }>('SELECT * FROM settlements WHERE epoch_id = ?', epochId);
    if (!row) return null;
    const leaves = JSON.parse(row.leaves_json) as Array<{ wallet: string; cumulativeEarned: string; leaf: Hex }>;
    const buyersRaw = JSON.parse(row.buyers_json ?? '[]') as Array<{ buyer: Address; authorizedCumulative: string; nonce: string; signature: string }>;
    return {
      epochId: row.epoch_id,
      merkleRoot: row.merkle_root as Hex,
      leaves,
      treeSize: row.tree_size,
      totalAmountMicro: BigInt(row.total_amount_micro),
      buyers: buyersRaw.map((b) => ({ buyer: b.buyer, authorizedCumulative: BigInt(b.authorizedCumulative), nonce: BigInt(b.nonce), signature: b.signature })),
      slashedNullifiers: JSON.parse(row.slashed_nullifiers ?? '[]') as Hex[],
      txHash: row.tx_hash,
      createdAt: row.created_at,
    };
  }

  /** Rebuild the tree for an epoch to compute a proof for one wallet. */
  getProof(epochId: number, wallet: string): { cumulativeEarned: bigint; proof: Hex[]; root: Hex } | null {
    const rec = this.getSettlement(epochId);
    if (!rec) return null;
    const idx = rec.leaves.findIndex((l) => l.wallet.toLowerCase() === wallet.toLowerCase());
    if (idx < 0) return null;
    const tree: MerkleTree = buildMerkleTree(rec.leaves.map((l) => l.leaf));
    return { cumulativeEarned: BigInt(rec.leaves[idx].cumulativeEarned), proof: tree.getProof(idx), root: rec.merkleRoot };
  }

  listSettlements(limit = 30): Array<Record<string, unknown>> {
    return this.store.all('SELECT epoch_id, merkle_root, tree_size, total_amount_micro, tx_hash, created_at FROM settlements ORDER BY epoch_id DESC LIMIT ?', limit);
  }
}
