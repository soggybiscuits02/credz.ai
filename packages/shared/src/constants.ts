/**
 * @credz/shared — protocol constants
 * All monetary values are integer micro-USDC (1 USDC = 1_000_000 micro-USDC).
 */

export const PROTOCOL_NAME = 'credz.ai';
export const PROTOCOL_VERSION = 1 as const;

/** Basis points denominator */
export const BPS = 10_000;

/** Buyer discount vs. official list price (V2.1 economics): 7000 bps => buyer pays 30% of list (70% off). */
export const DEFAULT_BUYER_DISCOUNT_BPS = 7_000;

/**
 * Protocol / escrow fee on every consumed buyer voucher delta: 18%.
 * Mirrors `CredzClearinghouse.PROTOCOL_FEE_BPS` (immutable on-chain constant).
 * The contract splits each consumed delta into 18% treasury fee + 82% supplier pool.
 */
export const PROTOCOL_FEE_BPS = 1_800;
export const SUPPLIER_POOL_BPS = BPS - PROTOCOL_FEE_BPS;

/**
 * Revenue split of every micro-USDC a buyer pays.
 * Treasury takes the remainder so the split is always exact (conservation).
 * minter 50% | staker 30% | audit reserve 2% | treasury 18% (== PROTOCOL_FEE_BPS).
 */
export const REVENUE_SPLIT_BPS = {
  minter: 5_000,
  staker: 3_000,
  audit: 200,
  treasury: PROTOCOL_FEE_BPS,
} as const;

export const MICRO_USDC_PER_USDC = 1_000_000n;

/** Consumer web UIs silently truncate long prompts; router chunks above this. */
export const DEFAULT_CONSUMER_EFFECTIVE_CONTEXT = 24_000;

/** Batch/SLA constants */
export const BATCH_COMPLETION_WINDOW = '24h';
export const DEFAULT_BATCH_CONCURRENCY = 4;

/** Audit defaults */
export const DEFAULT_CANARY_RATE = 0.02; // 2% of dispatched tasks (1 in 50)
export const CANARY_SIMILARITY_THRESHOLD = 0.96;

/** Default per-session quota windows */
export const DEFAULT_QUOTA = {
  openai_web: { requestsPerWindow: 40, windowSeconds: 5 * 3600, minJitterMs: 4_500 },
  anthropic_web: { requestsPerWindow: 40, windowSeconds: 5 * 3600, minJitterMs: 4_500 },
  copilot: { requestsPerWindow: 120, windowSeconds: 5 * 3600, minJitterMs: 1_500 },
  cloud: { requestsPerWindow: 100_000, windowSeconds: 3600, minJitterMs: 0 },
  local: { requestsPerWindow: 1_000_000, windowSeconds: 3600, minJitterMs: 0 },
} as const;

/** HTTP headers used by the buyer voucher protocol */
export const HEADER_VOUCHER = 'x-credz-voucher';
export const HEADER_SIGNATURE = 'x-credz-signature';
export const HEADER_EPOCH = 'x-credz-epoch';

export const HEADER_MINTER_KEY = 'x-credz-minter-key';

/** EIP-712 domains */
export const VOUCHER_DOMAIN_NAME = 'CredzClearinghouse';
export const VOUCHER_DOMAIN_VERSION = '1';
export const NOTARY_DOMAIN_NAME = 'CredzNotary';
export const NOTARY_DOMAIN_VERSION = '1';

/** Ephemeral chat markers */
export const EPHEMERAL_CHAT = true;

// ---------------------------------------------------------------------------
// V2.1: cascade, TOPLOC, PTU, commit-boundary failover
// ---------------------------------------------------------------------------

/** Probability a Tier-1 draft task is audited with a TOPLOC logit check (spec: 0.5%). */
export const TOPLOC_DEFAULT_AUDIT_RATE = 0.005;
/** Probability a local GPU task gets a full prefill-only reference check when sampled. */
export const TOPLOC_DEFAULT_THRESHOLD = 0.05;
/** Default PTU sidecar utilization threshold below which it accepts spot work. */
export const PTU_DEFAULT_UTILIZATION_THRESHOLD = 0.5;
/** Default queue depth of a PTU sidecar. */
export const PTU_DEFAULT_MAX_CONCURRENT = 4;
/** Prefix-continuation capable engines (native assistant prefill support). */
export const PREFIX_CONTINUATION_ENGINES = ['cloud', 'local', 'ptu', 'anthropic_web', 'copilot'] as const;
/** Maximum buffered bytes before a streaming response is considered committed. */
export const STREAM_COMMIT_FIRST_DELTA = true;
