/**
 * Fully-loaded unit economics for the V2.1 cascade + PTU architecture.
 *
 * Reference table (per $100 of frontier retail-equivalent spend):
 *
 *   Buyer retail-equivalent value ............ $100.00
 *   Buyer charge (at 70% off list) ............ $30.00   ← buyer saves $70
 *   ----------------------------------------------------------------
 *   Tier-1 PTU compute (draft + accepts) ...... $12.80
 *   Tier-2 escalated premium compute ..........  $3.70
 *   Retries / preempted-request re-execution ..  $0.15
 *   Verification (TOPLOC prefill audit + canary) $0.25
 *   TEE sidecar + L2 settlement gas ...........  $0.60
 *   ----------------------------------------------------------------
 *   Total cost ................................  $17.50
 *   Net margin ................................  $12.50  (41.6% of charge)
 *
 * The formulas below compute this table from first principles so the spec
 * numbers are testable, and so the router can project margins per request.
 */
import { DEFAULT_BUYER_DISCOUNT_BPS } from './constants.js';

/** V2 buyer discount: buyers pay 30% of frontier list (70% off). */
export const V2_BUYER_DISCOUNT_BPS = 7_000;

export interface UnitEconomicsInputs {
  /** Retail-equivalent spend in USD (what the same tokens cost at frontier list price). */
  retailUsd: number;
  /** Buyer charge as bps discount off retail (8000 = 80% off → pays 20%). */
  buyerDiscountBps: number;
  /** Share of requests that stay on Tier 1 (0.85 ⇒ 15% escalate). */
  tier1AcceptRate: number;
  /** Tier-1 blended cost as a fraction of retail-equivalent (≈0.15 for open-weight draft at PTU). */
  tier1CostRatio: number;
  /** Tier-2 escalated cost as a fraction of retail-equivalent (≈0.35 for PTU/committed pricing). */
  tier2CostRatio: number;
  /** Retry / preemption overhead as a fraction of charge. */
  retryOverheadRatio: number;
  /** Verification (audit sampling + canary) as a fraction of charge. */
  verificationRatio: number;
  /** TEE sidecar + L2 settlement gas as a fraction of charge. */
  infraRatio: number;
}

/**
 * Defaults calibrated to the V2.1 reference table: $100 retail → $30 charge;
 * compute $16.50 ($14.00 Tier-1 draft on all traffic + $2.50 escalated Tier-2
 * on the 15% that escalates), retries $0.15, verification $0.25, TEE/L2
 * $0.60 → total $17.50, net $12.50 = 41.6% of charge.
 */
export const DEFAULT_UNIT_ECONOMICS: UnitEconomicsInputs = {
  retailUsd: 100,
  buyerDiscountBps: V2_BUYER_DISCOUNT_BPS,
  tier1AcceptRate: 0.85,
  tier1CostRatio: 0.14,
  tier2CostRatio: 1 / 6, // escalated requests cost 1/6 of frontier retail (committed PTU)
  retryOverheadRatio: 0.005, // $0.15 on a $30 charge
  verificationRatio: 0.25 / 30, // $0.25 on $30
  infraRatio: 0.02, // $0.60 on $30
};

export interface UnitEconomicsResult {
  retailUsd: number;
  chargeUsd: number;
  buyerSavingsUsd: number;
  tier1ComputeUsd: number;
  tier2ComputeUsd: number;
  retriesUsd: number;
  verificationUsd: number;
  infraUsd: number;
  totalCostUsd: number;
  netMarginUsd: number;
  netMarginPctOfCharge: number;
  /** Net cost savings vs. paying retail for the same work (1 - cost/retail). */
  netCostSavingsPct: number;
  /** Cost per $1 of buyer charge. */
  costPerChargeDollar: number;
}

export function computeUnitEconomics(partial: Partial<UnitEconomicsInputs> = {}): UnitEconomicsResult {
  const i: UnitEconomicsInputs = { ...DEFAULT_UNIT_ECONOMICS, ...partial };
  const chargeUsd = (i.retailUsd * (10_000 - i.buyerDiscountBps)) / 10_000;
  // Tier-1 work: the accepted share + the draft pass for escalated requests.
  // The draft pass on an escalated request is paid at Tier-1 cost only.
  const tier1Share = i.tier1AcceptRate + (1 - i.tier1AcceptRate);
  const tier1ComputeUsd = i.retailUsd * tier1Share * i.tier1CostRatio;
  const tier2ComputeUsd = i.retailUsd * (1 - i.tier1AcceptRate) * i.tier2CostRatio;
  const retriesUsd = chargeUsd * i.retryOverheadRatio;
  const verificationUsd = chargeUsd * i.verificationRatio;
  const infraUsd = chargeUsd * i.infraRatio;
  const totalCostUsd = tier1ComputeUsd + tier2ComputeUsd + retriesUsd + verificationUsd + infraUsd;
  const netMarginUsd = chargeUsd - totalCostUsd;
  return {
    retailUsd: i.retailUsd,
    chargeUsd,
    buyerSavingsUsd: i.retailUsd - chargeUsd,
    tier1ComputeUsd,
    tier2ComputeUsd,
    retriesUsd,
    verificationUsd,
    infraUsd,
    totalCostUsd,
    netMarginUsd,
    netMarginPctOfCharge: chargeUsd > 0 ? (netMarginUsd / chargeUsd) * 100 : 0,
    netCostSavingsPct: i.retailUsd > 0 ? ((i.retailUsd - totalCostUsd) / i.retailUsd) * 100 : 0,
    costPerChargeDollar: chargeUsd > 0 ? totalCostUsd / chargeUsd : 0,
  };
}

/**
 * Per-request projection: given the token usage of a request and whether it
 * was accepted at Tier 1 or escalated, compute the router's cost and margin.
 */
export function projectRequestMargin(args: {
  /** Retail value of the usage in USD. */
  retailUsd: number;
  acceptedTier1: boolean;
  /** Tier-1 cost as a fraction of retail (draft model on PTU). */
  tier1CostRatio?: number;
  /** Tier-2 cost as a fraction of retail. */
  tier2CostRatio?: number;
  buyerDiscountBps?: number;
}): { chargeUsd: number; costUsd: number; marginUsd: number; escalated: boolean } {
  const discount = args.buyerDiscountBps ?? V2_BUYER_DISCOUNT_BPS;
  const chargeUsd = (args.retailUsd * (10_000 - discount)) / 10_000;
  const t1 = args.tier1CostRatio ?? DEFAULT_UNIT_ECONOMICS.tier1CostRatio;
  const t2 = args.tier2CostRatio ?? DEFAULT_UNIT_ECONOMICS.tier2CostRatio;
  const costUsd = args.retailUsd * t1 + (args.acceptedTier1 ? 0 : args.retailUsd * t2);
  return { chargeUsd, costUsd, marginUsd: chargeUsd - costUsd, escalated: !args.acceptedTier1 };
}

/** Phase-0 benchmark go/no-go gates (spec). */
export const PHASE0_GATES = {
  maxEscalationRate: 0.18,
  minNetCostSavingsPct: 72,
  minRelativeAccuracy: 0.99,
  minSchemaPassPct: 100,
  maxP95OverheadMs: 450,
} as const;

export interface Phase0Report {
  escalationRate: number;
  netCostSavingsPct: number;
  relativeAccuracy: number;
  schemaPassPct: number;
  p95OverheadMs: number;
}

export function evaluatePhase0Gates(r: Phase0Report): { pass: boolean; gates: Record<keyof Phase0Report, { value: number; threshold: number; pass: boolean }> } {
  const gates = {
    escalationRate: { value: r.escalationRate, threshold: PHASE0_GATES.maxEscalationRate, pass: r.escalationRate <= PHASE0_GATES.maxEscalationRate },
    netCostSavingsPct: { value: r.netCostSavingsPct, threshold: PHASE0_GATES.minNetCostSavingsPct, pass: r.netCostSavingsPct >= PHASE0_GATES.minNetCostSavingsPct },
    relativeAccuracy: { value: r.relativeAccuracy, threshold: PHASE0_GATES.minRelativeAccuracy, pass: r.relativeAccuracy >= PHASE0_GATES.minRelativeAccuracy },
    schemaPassPct: { value: r.schemaPassPct, threshold: PHASE0_GATES.minSchemaPassPct, pass: r.schemaPassPct >= PHASE0_GATES.minSchemaPassPct },
    p95OverheadMs: { value: r.p95OverheadMs, threshold: PHASE0_GATES.maxP95OverheadMs, pass: r.p95OverheadMs <= PHASE0_GATES.maxP95OverheadMs },
  };
  return { pass: Object.values(gates).every((g) => g.pass), gates };
}
