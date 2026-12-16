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
import { epochIdAt, PROTOCOL_FEE_BPS } from '@credz/shared';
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
  /** Gross buyer spend metered through this epoch (equals on-chain `totalConsumed`). */
  buyerSpendMicro?: bigint;
  /** Protocol fee (18% of buyer spend) — accrued on-chain to the treasury escrow. */
  protocolFeeMicro?: bigint;
  /** Supplier pool (82% of buyer spend) — funds every Merkle claim. */
  supplierPoolMicro?: bigint;
  /** Per-buyer metered cumulative spend submitted on-chain (`settleVouchersWithAmounts`). */
  cumulativeSpends?: Record<string, string>;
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
    // Supplier claim tree: every earning wallet EXCEPT the treasury. The
    // treasury's 18% protocol fee is accrued on-chain when vouchers are
    // consumed and withdrawn via `withdrawProtocolFees` — putting it in the
    // supplier tree too would double-pay it and break the 82% pool cap.
    const cumulative = this.ledger.supplierCumulativeEarnings(epochId);
    const entries = cumulative.map((c) => ({
      wallet: c.wallet as Address,
      cumulativeEarned: c.earnedMicro,
      leaf: settlementLeaf(c.wallet as Address, c.earnedMicro),
    }));
    const tree = buildMerkleTree(entries.map((e) => e.leaf));

    // Buyers: highest-nonce voucher on file, with actual spends for this epoch
    // and their metered cumulative spend through `epochId` (what the chain
    // consumes via `settleVouchersWithAmounts` — never the whole signed cap).
    const vouchers = this.store.all<{ buyer: string; epoch_id: number; cumulative_micro: number; nonce: number; signature: string }>(
      'SELECT * FROM vouchers ORDER BY buyer',
    );
    const spendByBuyer = new Map<string, bigint>();
    for (const s of this.ledger.buyerSpendInEpoch(epochId)) {
      spendByBuyer.set(s.buyer.toLowerCase(), (spendByBuyer.get(s.buyer.toLowerCase()) ?? 0n) + s.amountMicro);
    }
    const meteredCumulative = new Map<string, bigint>();
    for (const c of this.ledger.buyerCumulativeSpends(epochId)) {
      meteredCumulative.set(c.buyer.toLowerCase(), c.cumulativeMicro);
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

    // Fee accounting snapshot (the on-chain contract splits each consumed delta
    // into 18% protocol fee + 82% supplier pool; these mirror that arithmetic).
    const buyerSpendMicro = this.ledger.buyerSpendCumulative(epochId);
    const protocolFeeMicro = (buyerSpendMicro * BigInt(PROTOCOL_FEE_BPS)) / 10_000n;
    const supplierPoolMicro = buyerSpendMicro - protocolFeeMicro;
    const cumulativeSpends: Record<string, string> = {};
    for (const b of buyers) cumulativeSpends[b.buyer.toLowerCase()] = (meteredCumulative.get(b.buyer.toLowerCase()) ?? 0n).toString();
    const totalLeafMicro = entries.reduce((s, e) => s + e.cumulativeEarned, 0n);

    // Slashed nullifiers queued for burn (with the wallet that was bound to them).
    const slashedRows = this.store.all<{ nullifier: string; session_id: string | null; provider: string | null; minter_wallet: string | null; burned_reason: string | null }>(
      'SELECT nullifier, session_id, provider, minter_wallet, burned_reason FROM nullifiers WHERE burned = 1',
    );
    const slashedNullifiers = slashedRows.map((r) => r.nullifier as Hex);

    const totalAmountMicro = totalLeafMicro;
    const now = Date.now();

    this.store.tx(() => {
      this.store.run(
        `INSERT INTO settlements (epoch_id, merkle_root, leaves_json, tree_size, total_amount_micro, buyers_json, slashed_nullifiers, tx_hash, created_at, buyer_spend_micro, protocol_fee_micro, supplier_pool_micro, cumulative_spends_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(epoch_id) DO UPDATE SET
           merkle_root = excluded.merkle_root,
           leaves_json = excluded.leaves_json,
           tree_size = excluded.tree_size,
           total_amount_micro = excluded.total_amount_micro,
           buyers_json = excluded.buyers_json,
           slashed_nullifiers = excluded.slashed_nullifiers,
           tx_hash = COALESCE(excluded.tx_hash, settlements.tx_hash),
           created_at = excluded.created_at,
           buyer_spend_micro = excluded.buyer_spend_micro,
           protocol_fee_micro = excluded.protocol_fee_micro,
           supplier_pool_micro = excluded.supplier_pool_micro,
           cumulative_spends_json = excluded.cumulative_spends_json`,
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
        Number(buyerSpendMicro),
        Number(protocolFeeMicro),
        Number(supplierPoolMicro),
        JSON.stringify(cumulativeSpends),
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
        cumulativeSpends: buyers.map((b) => meteredCumulative.get(b.buyer.toLowerCase()) ?? 0n),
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
      buyerSpendMicro,
      protocolFeeMicro,
      supplierPoolMicro,
      cumulativeSpends,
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
      buyer_spend_micro: number | null;
      protocol_fee_micro: number | null;
      supplier_pool_micro: number | null;
      cumulative_spends_json: string | null;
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
      ...(row.buyer_spend_micro !== null ? { buyerSpendMicro: BigInt(row.buyer_spend_micro), protocolFeeMicro: BigInt(row.protocol_fee_micro ?? 0), supplierPoolMicro: BigInt(row.supplier_pool_micro ?? 0) } : {}),
      ...(row.cumulative_spends_json ? { cumulativeSpends: JSON.parse(row.cumulative_spends_json) as Record<string, string> } : {}),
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
    return this.store.all('SELECT epoch_id, merkle_root, tree_size, total_amount_micro, tx_hash, created_at, buyer_spend_micro, protocol_fee_micro, supplier_pool_micro FROM settlements ORDER BY epoch_id DESC LIMIT ?', limit);
  }
}
