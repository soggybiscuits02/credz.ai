/**
 * Ledger — double-entry micro-USDC accounting.
 *
 * Every completed (non-canary) task produces one ledger entry per role:
 *   minter  (session.minter_wallet)  50%
 *   staker  (node.wallet)            30%
 *   audit   (audit reserve wallet)    2%
 *   treasury(treasury wallet)        18%
 * and a buyer debit of the full price. Sum(credits) == debit exactly.
 *
 * Earnings are cumulative per wallet and converted into Merkle leaves at
 * epoch settlement (settlement.ts).
 */
import type { Address } from 'viem';
import { computeEarnings, splitRevenue, type EarningsBreakdown, type Usage } from '@credz/shared';
import type { ModelSpec } from '@credz/shared';
import type { Store } from './store.js';

export interface LedgerConfig {
  treasuryWallet: Address;
  auditWallet: Address;
  buyerDiscountBps: number;
}

export interface RecordTaskEarningsArgs {
  epochId: number;
  taskId: string;
  buyer: Address;
  minterWallet: Address;
  stakerWallet: Address;
  spec: ModelSpec;
  usage: Usage;
}

export interface LedgerStats {
  totalBuyerSpendMicro: bigint;
  totalRetailMicro: bigint;
  totalSavingsMicro: bigint;
  totalMinterMicro: bigint;
  totalStakerMicro: bigint;
  totalAuditMicro: bigint;
  totalTreasuryMicro: bigint;
  tasks: number;
}

export class Ledger {
  constructor(
    private readonly store: Store,
    private readonly config: LedgerConfig,
  ) {}

  /** Record earnings for a task; returns the breakdown (exact conservation). */
  recordTaskEarnings(args: RecordTaskEarningsArgs): EarningsBreakdown {
    const breakdown = computeEarnings(args.spec, args.usage, this.config.buyerDiscountBps);
    const now = Date.now();
    this.store.tx(() => {
      const ins = 'INSERT INTO ledger (epoch_id, task_id, kind, wallet, role, amount_micro, created_at, settled) VALUES (?, ?, ?, ?, ?, ?, ?, 0)';
      this.store.run(ins, args.epochId, args.taskId, 'earn', args.minterWallet.toLowerCase(), 'minter', Number(breakdown.minterMicroUsdc), now);
      this.store.run(ins, args.epochId, args.taskId, 'earn', args.stakerWallet.toLowerCase(), 'staker', Number(breakdown.stakerMicroUsdc), now);
      this.store.run(ins, args.epochId, args.taskId, 'earn', this.config.auditWallet.toLowerCase(), 'audit', Number(breakdown.auditMicroUsdc), now);
      this.store.run(ins, args.epochId, args.taskId, 'earn', this.config.treasuryWallet.toLowerCase(), 'treasury', Number(breakdown.treasuryMicroUsdc), now);
      this.store.run(ins, args.epochId, args.taskId, 'spend', args.buyer.toLowerCase(), 'buyer', -Number(breakdown.totalMicroUsdc), now);
      // Buyer aggregate accounting
      this.store.run(
        'UPDATE buyers SET spent_micro = spent_micro + ? WHERE address = ?',
        Number(breakdown.totalMicroUsdc),
        args.buyer.toLowerCase(),
      );
    });
    return breakdown;
  }

  /** Credit the audit reserve for the cost of a canary task (paid by the protocol). */
  recordCanaryTask(args: { epochId: number; taskId: string; stakerWallet: Address; minterWallet: Address; spec: ModelSpec; usage: Usage; passed: boolean }): EarningsBreakdown {
    // Canary tokens are billed at retail to the audit reserve (protocol pays itself);
    // the staker & minter still earn on audits so honest nodes are not penalised.
    const e = computeEarnings(args.spec, args.usage, 0); // full retail value from audit reserve
    const now = Date.now();
    this.store.tx(() => {
      const ins = 'INSERT INTO ledger (epoch_id, task_id, kind, wallet, role, amount_micro, created_at, settled) VALUES (?, ?, ?, ?, ?, ?, ?, 0)';
      this.store.run(ins, args.epochId, args.taskId, 'earn', args.minterWallet.toLowerCase(), 'minter', Number(e.minterMicroUsdc), now);
      this.store.run(ins, args.epochId, args.taskId, 'earn', args.stakerWallet.toLowerCase(), 'staker', Number(e.stakerMicroUsdc), now);
      this.store.run(ins, args.epochId, args.taskId, 'reserve', this.config.auditWallet.toLowerCase(), 'audit', -Number(e.totalMicroUsdc), now);
      this.store.run(ins, args.epochId, args.taskId, 'reserve', this.config.treasuryWallet.toLowerCase(), 'treasury', Number(e.totalMicroUsdc - e.minterMicroUsdc - e.stakerMicroUsdc), now);
    });
    return e;
  }

  /** Per-wallet cumulative earnings (all time) up through `epochId` inclusive. */
  cumulativeEarnings(epochId?: number): Array<{ wallet: string; earnedMicro: bigint; roles: Record<string, bigint> }> {
    const where = epochId === undefined ? '' : 'WHERE epoch_id <= ?';
    const rows = this.store.all<{ wallet: string; role: string; total: number }>(
      `SELECT wallet, role, SUM(amount_micro) AS total FROM ledger ${where} GROUP BY wallet, role`,
      ...(epochId === undefined ? [] : [epochId]),
    );
    const map = new Map<string, { earnedMicro: bigint; roles: Record<string, bigint> }>();
    for (const r of rows) {
      const entry = map.get(r.wallet) ?? { earnedMicro: 0n, roles: {} };
      entry.earnedMicro += BigInt(r.total);
      entry.roles[r.role] = (entry.roles[r.role] ?? 0n) + BigInt(r.total);
      map.set(r.wallet, entry);
    }
    return Array.from(map.entries())
      .map(([wallet, v]) => ({ wallet, ...v }))
      .filter((e) => e.earnedMicro > 0n)
      .sort((a, b) => (b.earnedMicro > a.earnedMicro ? 1 : b.earnedMicro < a.earnedMicro ? -1 : 0));
  }

  /**
   * Supplier-payable cumulative earnings (all time) up through `epochId` inclusive:
   * every wallet's earnings EXCLUDING the `treasury` role. The treasury's 18%
   * protocol fee is settled ON-CHAIN at voucher consumption (`PROTOCOL_FEE_BPS`
   * accrues to `totalProtocolFeesAccrued` and the treasury withdraws it via
   * `withdrawProtocolFees`), so it must never appear in the supplier claim tree
   * (otherwise it would be paid twice and exceed the 82% supplier pool).
   */
  supplierCumulativeEarnings(epochId?: number): Array<{ wallet: string; earnedMicro: bigint; roles: Record<string, bigint> }> {
    const where = epochId === undefined ? "WHERE role != 'treasury'" : "WHERE role != 'treasury' AND epoch_id <= ?";
    const rows = this.store.all<{ wallet: string; role: string; total: number }>(
      `SELECT wallet, role, SUM(amount_micro) AS total FROM ledger ${where} GROUP BY wallet, role`,
      ...(epochId === undefined ? [] : [epochId]),
    );
    const map = new Map<string, { earnedMicro: bigint; roles: Record<string, bigint> }>();
    for (const r of rows) {
      const entry = map.get(r.wallet) ?? { earnedMicro: 0n, roles: {} };
      entry.earnedMicro += BigInt(r.total);
      entry.roles[r.role] = (entry.roles[r.role] ?? 0n) + BigInt(r.total);
      map.set(r.wallet, entry);
    }
    return Array.from(map.entries())
      .map(([wallet, v]) => ({ wallet, ...v }))
      .filter((e) => e.earnedMicro > 0n)
      .sort((a, b) => (b.earnedMicro > a.earnedMicro ? 1 : b.earnedMicro < a.earnedMicro ? -1 : 0));
  }

  /** Cumulative buyer spend (all buyers, all time) through `epochId` inclusive. */
  buyerSpendCumulative(epochId?: number): bigint {
    const where = epochId === undefined ? "WHERE kind = 'spend' AND role = 'buyer'" : "WHERE kind = 'spend' AND role = 'buyer' AND epoch_id <= ?";
    const row = this.store.get<{ total: number }>(
      `SELECT COALESCE(SUM(amount_micro), 0) AS total FROM ledger ${where}`,
      ...(epochId === undefined ? [] : [epochId]),
    );
    return -BigInt(row?.total ?? 0);
  }

  /** Per-buyer cumulative spend through `epochId` inclusive (the on-chain `consumedOf` value). */
  buyerCumulativeSpends(epochId?: number): Array<{ buyer: string; cumulativeMicro: bigint }> {
    const where = epochId === undefined ? "WHERE kind = 'spend' AND role = 'buyer'" : "WHERE kind = 'spend' AND role = 'buyer' AND epoch_id <= ?";
    const rows = this.store.all<{ wallet: string; total: number }>(
      `SELECT wallet, SUM(amount_micro) AS total FROM ledger ${where} GROUP BY wallet`,
      ...(epochId === undefined ? [] : [epochId]),
    );
    return rows.map((r) => ({ buyer: r.wallet, cumulativeMicro: -BigInt(r.total) }));
  }

  /** Treasury protocol-fee earnings (role = treasury, kind = earn) through `epochId`. */
  protocolFeeEarnings(epochId?: number): bigint {
    const where = epochId === undefined ? "WHERE role = 'treasury' AND kind = 'earn'" : "WHERE role = 'treasury' AND kind = 'earn' AND epoch_id <= ?";
    const row = this.store.get<{ total: number }>(
      `SELECT COALESCE(SUM(amount_micro), 0) AS total FROM ledger ${where}`,
      ...(epochId === undefined ? [] : [epochId]),
    );
    return BigInt(row?.total ?? 0);
  }

  /** Wallet earnings restricted to epochs strictly before `epochId` and including `epochId`. */
  earningsForEpoch(epochId: number): Array<{ wallet: string; amountMicro: bigint }> {
    const rows = this.store.all<{ wallet: string; total: number }>(
      'SELECT wallet, SUM(amount_micro) AS total FROM ledger WHERE epoch_id = ? GROUP BY wallet',
      epochId,
    );
    return rows.map((r) => ({ wallet: r.wallet, amountMicro: BigInt(r.total) }));
  }

  stats(epochId?: number): LedgerStats {
    const where = epochId === undefined ? '' : 'WHERE epoch_id = ?';
    const params = epochId === undefined ? [] : [epochId];
    const rows = this.store.all<{ kind: string; role: string; total: number; n: number }>(
      `SELECT kind, role, SUM(amount_micro) AS total, COUNT(*) AS n FROM ledger ${where} GROUP BY kind, role`,
      ...params,
    );
    const st: LedgerStats = {
      totalBuyerSpendMicro: 0n,
      totalRetailMicro: 0n,
      totalSavingsMicro: 0n,
      totalMinterMicro: 0n,
      totalStakerMicro: 0n,
      totalAuditMicro: 0n,
      totalTreasuryMicro: 0n,
      tasks: 0,
    };
    for (const r of rows) {
      const total = BigInt(r.total);
      if (r.kind === 'spend' && r.role === 'buyer') {
        st.totalBuyerSpendMicro += -total;
        st.tasks += r.n;
      }
      if (r.kind === 'earn' && r.role === 'minter') st.totalMinterMicro += total;
      if (r.kind === 'earn' && r.role === 'staker') st.totalStakerMicro += total;
      if (r.kind === 'earn' && r.role === 'audit') st.totalAuditMicro += total;
      if (r.role === 'treasury') st.totalTreasuryMicro += total;
    }
    return st;
  }

  /** Ledger rows for a buyer (spend) within an epoch. */
  buyerSpendInEpoch(epochId: number): Array<{ buyer: string; amountMicro: bigint }> {
    const rows = this.store.all<{ wallet: string; total: number }>(
      "SELECT wallet, SUM(amount_micro) AS total FROM ledger WHERE epoch_id = ? AND kind = 'spend' GROUP BY wallet",
      epochId,
    );
    return rows.map((r) => ({ buyer: r.wallet, amountMicro: -BigInt(r.total) }));
  }

  markSettled(epochId: number): void {
    this.store.run('UPDATE ledger SET settled = 1 WHERE epoch_id <= ? AND settled = 0', epochId);
  }

  /** List recent ledger rows for the dashboard. */
  recent(limit = 50): Array<Record<string, unknown>> {
    return this.store.all('SELECT * FROM ledger ORDER BY id DESC LIMIT ?', limit);
  }
}

export { splitRevenue };
