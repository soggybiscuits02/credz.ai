/**
 * Economics: buyer pricing at a discount to retail, and the exact revenue
 * split across Minter / Staker / Audit reserve / Treasury.
 *
 * All amounts are integer micro-USDC. Rounding is always done in favour of
 * conservation: parts sum exactly to the total (treasury absorbs the dust).
 */
import { BPS, DEFAULT_BUYER_DISCOUNT_BPS, MICRO_USDC_PER_USDC, REVENUE_SPLIT_BPS } from './constants.js';
import type { ModelSpec } from './models.js';

export interface TokenUsage { inputTokens: number; outputTokens: number }
export type Usage = TokenUsage;

export interface EarningsBreakdown {
  /** Total billed to buyer, micro-USDC. */
  totalMicroUsdc: bigint;
  /** Retail value of the same usage, micro-USDC. */
  retailMicroUsdc: bigint;
  /** Buyer savings, micro-USDC. */
  savingsMicroUsdc: bigint;
  minterMicroUsdc: bigint;
  stakerMicroUsdc: bigint;
  auditMicroUsdc: bigint;
  treasuryMicroUsdc: bigint;
}

/** USD (float) price of usage at retail. */
export function retailPriceUsd(spec: Pick<ModelSpec, 'inputPerM' | 'outputPerM'>, usage: TokenUsage): number {
  return (usage.inputTokens / 1_000_000) * spec.inputPerM + (usage.outputTokens / 1_000_000) * spec.outputPerM;
}

/** Retail price in micro-USDC integer. */
export function retailPriceMicroUsdc(spec: Pick<ModelSpec, 'inputPerM' | 'outputPerM'>, usage: TokenUsage): bigint {
  return BigInt(Math.round(retailPriceUsd(spec, usage) * 1_000_000));
}

/**
 * Buyer price for usage at a discount (default 80% off retail), floored to
 * a minimum of 1 micro-USDC per non-empty usage so that every request is
 * metered and receipted.
 */
export function buyerPriceMicroUsdc(
  spec: Pick<ModelSpec, 'inputPerM' | 'outputPerM'>,
  usage: TokenUsage,
  discountBps: number = DEFAULT_BUYER_DISCOUNT_BPS,
): bigint {
  const retail = retailPriceMicroUsdc(spec, usage);
  const price = (retail * BigInt(BPS - discountBps)) / BigInt(BPS);
  if (usage.inputTokens + usage.outputTokens > 0 && price === 0n) return 1n;
  return price;
}

/** Split a micro-USDC amount across the protocol roles with exact conservation. */
export function splitRevenue(totalMicroUsdc: bigint): EarningsBreakdown {
  const minter = (totalMicroUsdc * BigInt(REVENUE_SPLIT_BPS.minter)) / BigInt(BPS);
  const staker = (totalMicroUsdc * BigInt(REVENUE_SPLIT_BPS.staker)) / BigInt(BPS);
  const audit = (totalMicroUsdc * BigInt(REVENUE_SPLIT_BPS.audit)) / BigInt(BPS);
  const treasury = totalMicroUsdc - minter - staker - audit;
  return {
    totalMicroUsdc,
    retailMicroUsdc: 0n,
    savingsMicroUsdc: 0n,
    minterMicroUsdc: minter,
    stakerMicroUsdc: staker,
    auditMicroUsdc: audit,
    treasuryMicroUsdc: treasury,
  };
}

/** Full breakdown for a request. */
export function computeEarnings(
  spec: Pick<ModelSpec, 'inputPerM' | 'outputPerM'>,
  usage: TokenUsage,
  discountBps: number = DEFAULT_BUYER_DISCOUNT_BPS,
): EarningsBreakdown {
  const retail = retailPriceMicroUsdc(spec, usage);
  const total = buyerPriceMicroUsdc(spec, usage, discountBps);
  return {
    ...splitRevenue(total),
    retailMicroUsdc: retail,
    savingsMicroUsdc: retail - total,
  };
}

export function usdcToMicro(usdc: number | string): bigint {
  return BigInt(Math.round(Number(usdc) * 1_000_000));
}

export function microToUsdcString(micro: bigint): string {
  const neg = micro < 0n;
  const abs = neg ? -micro : micro;
  const whole = abs / MICRO_USDC_PER_USDC;
  const frac = (abs % MICRO_USDC_PER_USDC).toString().padStart(6, '0');
  return `${neg ? '-' : ''}${whole}.${frac}`;
}

export function microToUsdcNumber(micro: bigint): number {
  return Number(micro) / 1_000_000;
}

/** Conservative pre-authorisation estimate for a request (max_tokens aware). */
export function estimateRequestCostMicroUsdc(
  spec: Pick<ModelSpec, 'inputPerM' | 'outputPerM'>,
  inputTokens: number,
  maxOutputTokens: number,
  discountBps: number = DEFAULT_BUYER_DISCOUNT_BPS,
): bigint {
  const retail = retailPriceMicroUsdc(spec, { inputTokens, outputTokens: maxOutputTokens });
  const price = (retail * BigInt(BPS - discountBps)) / BigInt(BPS);
  return price > 0n ? price : 1n;
}
