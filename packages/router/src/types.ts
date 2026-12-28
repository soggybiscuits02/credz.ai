import type { Address, Hex } from 'viem';
import type { CascadeTier, Logger, ToplocObservation } from '@credz/shared';

export interface ProviderEndpoints {
  openai: string;
  anthropic: string;
  copilot: string;
  cloud: string;
}

export interface ChainConfig {
  /** L2 chain id (Base = 8453). */
  chainId: number;
  /** Deployed DePINComputeClearinghouse address. */
  verifyingContract: Address;
  /** Optional RPC URL for on-chain settlement submission. */
  rpcUrl?: string;
  /** Orchestrator private key for submitting settlements (0x-prefixed). */
  orchestratorPrivateKey?: string;
}

export interface SettlementChain {
  submitSettlement(input: SettlementSubmission): Promise<{ txHash: string }>;
  /**
   * Optional on-chain bond seizure for a verified TOPLOC divergence receipt
   * (`CredzClearinghouse.slashWithToplocReceipt`). Implemented by
   * `ChainSettlementChain`; mock setters may implement it to capture calls.
   */
  slashWithToplocReceipt?(args: { wallet: Address; receiptHash: Hex; divergenceKl: number; minKl?: number }): Promise<{ txHash: string }>;
  /** Optional owner slash that also burns the bound nullifier (`slash(wallet, nullifier)`). */
  slashWallet?(args: { wallet: Address; nullifier?: Hex }): Promise<{ txHash: string }>;
  /** Optional: finalize a proposed epoch after the challenge window. */
  finalizeEpoch?(epochId: bigint): Promise<{ txHash: string }>;
}

export interface SettlementVoucherInput {
  buyer: Address;
  /** cumulativeUsdc signed by the buyer (authorization ceiling) */
  authorizedCumulative: bigint;
  nonce: bigint;
  signature: string;
  /** Epoch id the voucher was signed for (part of the EIP-712 payload). */
  epochId?: bigint;
}

export interface SlashedWalletNotice {
  wallet: Address;
  /** Burned nullifier bound to this wallet (if any). */
  nullifier?: Hex;
  reason?: string;
}

export interface SettlementSubmission {
  epochId: bigint;
  merkleRoot: string;
  buyers: Address[];
  /** Spend in this epoch only (informational / audit). */
  actualSpends: bigint[];
  /**
   * Metered cumulative spend per buyer through this epoch — what the chain
   * consumes via `settleVouchersWithAmounts` (bounded by the signed voucher
   * ceiling). If omitted, falls back to summing with `actualSpends`.
   */
  cumulativeSpends?: bigint[];
  vouchers: SettlementVoucherInput[];
  slashedNullifiers: string[];
  /** Wallets slashed by audits during/for this epoch (on-chain `slash(wallet, nullifier)`). */
  slashedWallets?: SlashedWalletNotice[];
}

export interface NotaryConfig {
  /** Base URL of the notary HTTP service (if separate). */
  url?: string;
  /** Embedded notary service instance (dev mode runs it in-process). */
  service?: unknown;
  /** Notary public address for verifying checkpoints. */
  address?: Address;
  /** EIP-712 verifyingContract of the notary domain (defaults to `address`). */
  verifyingContract?: Address;
  /** Notary EIP-712 domain chain id (defaults to the service's chain id / 8453). */
  chainId?: number;
  /** Require zkTLS proofs for session registration (production). */
  requireZk: boolean;
}

export interface RouterConfig {
  storePath?: string;
  /** Vault key pair (PEM). If omitted, generated and persisted in store kv. */
  vaultKey?: { publicKey: string; privateKey: string };
  endpoints: ProviderEndpoints;
  chain: ChainConfig;
  notary?: NotaryConfig;
  /** Protocol salt for direct-probe nullifiers. */
  nullifierSalt?: string;
  /** Buyer discount vs retail list price, bps. */
  buyerDiscountBps?: number;
  /** Probability a buyer task triggers an extra canary audit task. */
  canaryRate?: number;
  /** Max concurrent tasks per batch worker. */
  batchConcurrency?: number;
  /** Max dispatch attempts across nodes before failing a task. */
  maxAttempts?: number;
  /** Consumer web engines silently truncate above this token count. */
  consumerEffectiveContext?: number;
  /** Wallet receiving treasury share. */
  treasuryWallet: Address;
  /** Wallet funding audit reserve; defaults to treasury. */
  auditWallet?: Address;
  /** Provider quota profile overrides. */
  providerQuotas?: Record<string, { requests: number; windowSeconds: number; minJitterMs?: number }>;
  logger?: Logger;
  /** On-chain settlement submitter (optional in dev). */
  settlementChain?: SettlementChain;
  /** Default per-request max output tokens when buyer doesn't set max_tokens. */
  defaultMaxOutputTokens?: number;
  /** Allow session registration without zkTLS proof (dev only). */
  allowUnverifiedSessions?: boolean;
  /**
   * V2.2: allow registering legacy V1 consumer-subscription providers
   * (`openai`, `anthropic`, `copilot`). Default FALSE — V2 supply routing is
   * authorized capacity only (enterprise cloud credits, PTU, local open-weight).
   * The legacy engines remain in the tree for reference/tests, but a production
   * router refuses to register consumer sessions unless this is explicitly set
   * (tests that exercise the legacy paths opt in).
   */
  allowLegacyConsumerEngines?: boolean;
  /** Auto-settle at epoch boundary (24h cron). */
  autoSettle?: boolean;
  /** Minimum deposit required for buyers (micro-USDC). */
  minDepositMicro?: number;
  // ---- V2: cascade + verification + PTU + TEE ----
  /** Enable the two-tier draft/verify cascade (default true; needs tier-1 capacity). */
  cascadeEnabled?: boolean;
  /** Per-model cascade tiers (default DEFAULT_CASCADE_TIERS). */
  cascadeTiers?: Record<string, CascadeTier>;
  /** Mean semantic logprob threshold below which the draft escalates (default -0.22). */
  cascadeTauGlobal?: number;
  /** Min token margin below which the draft escalates (default 0.35). */
  cascadeTauMargin?: number;
  /** Probability a tier-1 accepted task is sampled for TOPLOC logit verification (default 0.005). */
  toplocAuditRate?: number;
  /**
   * Optional reference-logprob provider for TOPLOC KL checks. Receives the
   * task/prompt/output and audited checkpoint indices; returns the reference
   * top-k distributions at those indices on the same execution profile.
   * Without it, audits verify structure + Fiat-Shamir indices only.
   */
  toplocReference?: (args: {
    profileId: string;
    prompt: string;
    output: string;
    indices: number[];
    /** Extra context for reference providers that replay the exact compiled request. */
    model?: string;
    messages?: Array<Record<string, unknown>>;
    jsonSchema?: Record<string, unknown>;
  }) => Promise<ToplocObservation[]>;
  /**
   * TEE verification policy: pinned Nitro root certificate + expected PCR0
   * (reproducible image build hash). Nodes that submit an attestation are
   * verified at hello; confidential routing only uses verified nodes.
   */
  tee?: {
    /** PEM or DER root certificate (path or bytes). */
    rootCert: string | Buffer;
    /** Expected PCR0 hex (sha384 of the reproducible enclave image). */
    expectedPcr0: string;
    /** Optional expected PCR1/PCR2. */
    expectedPcr1?: string;
    expectedPcr2?: string;
    /** Max attestation age in ms (default 10 min). */
    maxAgeMs?: number;
  };
  /** Require confidential (HPKE-to-enclave) routing for every request (default false; per-request header opts in). */
  requireConfidential?: boolean;
  /**
   * Require an EIP-712 DepositAuth signature from the buyer on POST /v1/deposit
   * (default false for dev/test; production deployments should set true or run
   * deposits exclusively through on-chain `CredzClearinghouse.deposit`).
   */
  requireSignedDeposits?: boolean;
  /**
   * Built-in TOPLOC reference oracle. When set, the router creates a reference
   * provider that teacher-forces the audited output against this runtime
   * (`POST <baseUrl>/chat/completions` with `score_output`). Useful when the
   * local vLLM/mock endpoint lives at a known URL. Explicit `toplocReference`
   * takes precedence.
   */
  toplocOracle?: {
    /** Base URL of the trusted reference runtime (OpenAI-compatible). */
    baseUrl: string;
    apiKey?: string;
    defaultModel?: string;
    profileModels?: Record<string, string>;
    timeoutMs?: number;
  };
}

export interface ResolvedRouterConfig extends Required<Omit<RouterConfig, 'logger' | 'notary' | 'settlementChain' | 'vaultKey' | 'storePath' | 'providerQuotas' | 'nullifierSalt' | 'auditWallet' | 'cascadeTiers' | 'toplocReference' | 'toplocOracle' | 'tee'>> {
  logger: Logger;
  notary: NotaryConfig;
  settlementChain?: SettlementChain;
  storePath: string;
  providerQuotas: Record<string, { requests: number; windowSeconds: number; minJitterMs?: number }>;
  nullifierSalt: string;
  auditWallet: Address;
}

export interface SessionRow {
  id: string;
  provider: string;
  engine: string;
  minter_wallet: string;
  nullifier: string;
  plan: string | null;
  models: string;
  status: string;
  status_until: number | null;
  credentials_sealed: string;
  quota_requests: number;
  quota_window_seconds: number;
  min_jitter_ms: number;
  window_start: number;
  window_count: number;
  last_request_at: number | null;
  assigned_node: string | null;
  trust_score: number;
  total_requests: number;
  total_output_tokens: number;
  created_at: number;
  updated_at: number;
  note: string | null;
}

export interface NodeRow {
  id: string;
  wallet: string;
  version: string | null;
  engines: string | null;
  models: string | null;
  region: string | null;
  asn_type: string | null;
  has_webgpu: number;
  vram_gb: number;
  max_streams: number;
  connected: number;
  connected_at: number | null;
  last_seen_at: number | null;
  trust_score: number;
  slashed: number;
  stats: string | null;
  created_at: number;
}

export interface SlotRow {
  slot_id: string;
  node_id: string;
  session_id: string;
  engine: string;
  models: string;
  active: number;
  created_at: number;
}

/** Maps a session provider to the node execution mode + node engine kind. */
export const PROVIDER_ENGINE: Record<string, { mode: 'SESSION_PROXY' | 'COPILOT' | 'CLOUD_CREDITS' | 'LOCAL_WEBGPU' | 'PTU_SIDECAR' | 'BYOK' | 'MOCK'; engine: string }> = {
  openai: { mode: 'SESSION_PROXY', engine: 'openai_web' },
  anthropic: { mode: 'SESSION_PROXY', engine: 'anthropic_web' },
  copilot: { mode: 'COPILOT', engine: 'copilot' },
  cloud: { mode: 'CLOUD_CREDITS', engine: 'cloud' },
  mock: { mode: 'MOCK', engine: 'mock' },
  local: { mode: 'LOCAL_WEBGPU', engine: 'local' },
  ptu: { mode: 'PTU_SIDECAR', engine: 'ptu' },
  byok: { mode: 'BYOK', engine: 'byok' },
};
