/**
 * RouterCore — protocol orchestration.
 *
 * Owns the registry, vault, quota, ledger, audit/coroner/settlement engines
 * and the dispatch loop that turns an OpenAI-compatible request into a
 * verified, metered, failover-safe completion:
 *
 *   verify voucher → pick engine → compile payload → insert canary (rate)
 *   → claim an eligible session + connected node slot → dispatch down tunnel
 *   → stream chunks to buyer → on error: coroner probe / failover
 *   → on canary: evaluate → pass (credit) / fail (slash)
 *   → on success: EIP-712-metered ledger entry (minter/staker/audit/treasury)
 */
import type { Address } from 'viem';
import {
  DEFAULT_BUYER_DISCOUNT_BPS,
  DEFAULT_CANARY_RATE,
  DEFAULT_CASCADE_THRESHOLDS,
  DEFAULT_CASCADE_TIERS,
  DEFAULT_CONSUMER_EFFECTIVE_CONTEXT,
  DEFAULT_QUOTA,
  MODEL_REGISTRY,
  TOPLOC_DEFAULT_AUDIT_RATE,
  buildCanary,
  computeNullifier,
  countTokens,
  decideCascade,
  decodeVoucherHeader,
  hpkeSealJson,
  tokenizeToIds,
  deriveCheckpointIndices,
  epochIdAt,
  newId,
  recoverVoucherSigner,
  schemaFromRequest,
  sha256Hex,
  validateJsonText,
  verifyToplocCommitment,
  voucherDomain,
  type CanaryCase,
  type CascadeTier,
  type ChatCompletionRequest,
  type LogprobToken,
  type Logger,
  type ModelSpec,
  type ToplocObservation,
  type Usage,
} from '@credz/shared';
import type { ChainConfig } from './types.js';
import type { NotaryConfig } from './types.js';
import type { SessionRow, NodeRow, SlotRow, ResolvedRouterConfig, ProviderEndpoints, RouterConfig } from './types.js';
import { PROVIDER_ENGINE } from './types.js';
import { Store } from './store.js';
import { SessionVault, type SessionCredentials } from './vault.js';
import { QuotaManager } from './quota.js';
import { Ledger } from './ledger.js';
import { AuditEngine } from './audit.js';
import { Coroner } from './coroner.js';
import { SettlementEngine } from './settlement.js';
import { TunnelGateway, type ConnectedNode, type TaskStreamResult } from './gateway.js';
import { compileRequest, finalizeCompletion, type CompiledPayload, type ParsedCompletion } from './compiler.js';
import { PtuLeaseBroker } from './ptu.js';
import { verifyNitroAttestation, decodeAttestation, verifyExecutionReceipt, type VerifiedAttestation, type SignedExecutionReceipt } from '@credz/attest';
import { verifyStatementSync, notaryTypedDomain } from '@credz/notary';
import { toplocSlashReceiptHash } from './chain.js';
import { createToplocOracle } from './oracle.js';

export interface RegisterSessionInput {
  provider: 'openai' | 'anthropic' | 'copilot' | 'cloud' | 'local' | 'ptu' | 'byok' | 'mock';
  minterWallet: Address;
  credentials: SessionCredentials;
  nullifier?: string;
  providerUserId?: string;
  plan?: string;
  models?: string[];
  quotaRequests?: number;
  quotaWindowSeconds?: number;
  minJitterMs?: number;
  /** Optional zkTLS proof {statement, proof, receipt} for verified registration. */
  zkProof?: unknown;
  /** If provided, credentials are (re)sealed and stored under the given id. */
  sessionId?: string;
}

export interface RegisterSessionResult {
  sessionId: string;
  nullifier: string;
  provider: string;
  engine: string;
  status: string;
  quotaRequests: number;
  quotaWindowSeconds: number;
  minJitterMs: number;
  models: string[];
}

export interface DispatchAttemptRecord {
  slotId: string;
  sessionId: string;
  nodeId: string;
  isCanary: boolean;
  outcome: 'success' | 'failover' | 'coroner' | 'canary_pass' | 'canary_fail';
  errorCode?: string;
  detail?: string;
}

export interface VerifiedBuyer {
  buyer: Address;
  epochId: bigint;
  authorizedCumulative: bigint;
  nonce: bigint;
  signature: string;
}

export class RouterCore {
  readonly store: Store;
  readonly vault: SessionVault;
  readonly quota: QuotaManager;
  readonly ledger: Ledger;
  readonly audit: AuditEngine;
  readonly coroner: Coroner;
  readonly settlement: SettlementEngine;
  readonly gateway: TunnelGateway;
  readonly config: ResolvedRouterConfig;
  readonly logger: Logger;
  readonly endpoints: ProviderEndpoints;
  readonly chain: ChainConfig;
  readonly notaryConfig: NotaryConfig;
  readonly protocolSalt: string;
  readonly ptu: PtuLeaseBroker;
  /** Verified TEE attestations per node: HPKE public key + PCRs (from the hello frame). */
  private readonly attestations = new Map<string, VerifiedAttestation & { hpkePublicKey: Uint8Array; leafCertDer?: Uint8Array }>();
  /** Serialized per-slot dispatch queue to keep per-session concurrency == 1. */
  private readonly slotLocks = new Map<string, Promise<void>>();

  constructor(config: RouterConfig) {
    this.logger = config.logger ?? (console as unknown as Logger);
    const store = new Store({ path: config.storePath ?? ':memory:' });
    this.store = store;
    // Vault key resolution (production hardening): an explicitly supplied
    // key pair (KMS/HSM injection via RouterConfig.vaultKey or the
    // CREDZ_VAULT_* env vars) wins; otherwise fall back to the dev default
    // of generating and persisting a key in the store kv.
    const envVaultPub = (process.env.CREDZ_VAULT_PUBLIC_KEY ?? '').trim();
    const envVaultPriv = (process.env.CREDZ_VAULT_PRIVATE_KEY ?? '').trim();
    if (config.vaultKey) {
      this.vault = SessionVault.fromKeyPair(config.vaultKey, store);
    } else if (envVaultPub && envVaultPriv) {
      this.vault = SessionVault.fromKeyPair({ publicKey: envVaultPub, privateKey: envVaultPriv }, store);
    } else if (envVaultPub || envVaultPriv) {
      throw new Error('vault: both CREDZ_VAULT_PUBLIC_KEY and CREDZ_VAULT_PRIVATE_KEY must be set together');
    } else {
      this.vault = SessionVault.loadOrCreate(store).vault;
    }
    this.endpoints = config.endpoints;
    this.chain = config.chain;
    this.notaryConfig = config.notary ?? { requireZk: false };
    this.protocolSalt = config.nullifierSalt ?? 'credz-protocol-salt-v1';
    const autoLogger = this.logger;
    this.config = {
      storePath: config.storePath ?? ':memory:',
      vaultKey: undefined as never,
      endpoints: config.endpoints,
      chain: config.chain,
      notary: this.notaryConfig,
      nullifierSalt: this.protocolSalt,
      buyerDiscountBps: config.buyerDiscountBps ?? DEFAULT_BUYER_DISCOUNT_BPS,
      canaryRate: config.canaryRate ?? DEFAULT_CANARY_RATE,
      batchConcurrency: config.batchConcurrency ?? 4,
      maxAttempts: config.maxAttempts ?? 3,
      consumerEffectiveContext: config.consumerEffectiveContext ?? DEFAULT_CONSUMER_EFFECTIVE_CONTEXT,
      treasuryWallet: config.treasuryWallet,
      auditWallet: config.auditWallet ?? config.treasuryWallet,
      providerQuotas: config.providerQuotas ?? {},
      logger: autoLogger,
      settlementChain: config.settlementChain,
      defaultMaxOutputTokens: config.defaultMaxOutputTokens ?? 1024,
      allowUnverifiedSessions: config.allowUnverifiedSessions ?? true,
      allowLegacyConsumerEngines: config.allowLegacyConsumerEngines ?? false,
      autoSettle: config.autoSettle ?? true,
      minDepositMicro: config.minDepositMicro ?? 0,
      cascadeEnabled: config.cascadeEnabled ?? true,
      cascadeTauGlobal: config.cascadeTauGlobal ?? DEFAULT_CASCADE_THRESHOLDS.tauGlobal,
      cascadeTauMargin: config.cascadeTauMargin ?? DEFAULT_CASCADE_THRESHOLDS.tauMargin,
      toplocAuditRate: config.toplocAuditRate ?? TOPLOC_DEFAULT_AUDIT_RATE,
      requireConfidential: config.requireConfidential ?? false,
      requireSignedDeposits: config.requireSignedDeposits ?? false,
    } as unknown as ResolvedRouterConfig;
    // Optional config carried outside Required<> (undefined-safe).
    (this.config as unknown as { cascadeTiers?: Record<string, CascadeTier> }).cascadeTiers = config.cascadeTiers ?? DEFAULT_CASCADE_TIERS;
    // TOPLOC reference oracle: explicit provider wins; else build one from
    // `toplocOracle` (a trusted OpenAI-compatible reference runtime).
    const toplocReference =
      config.toplocReference ??
      (config.toplocOracle
        ? createToplocOracle({
            baseUrl: config.toplocOracle.baseUrl,
            ...(config.toplocOracle.apiKey ? { apiKey: config.toplocOracle.apiKey } : {}),
            ...(config.toplocOracle.defaultModel ? { defaultModel: config.toplocOracle.defaultModel } : {}),
            ...(config.toplocOracle.profileModels ? { profileModels: config.toplocOracle.profileModels } : {}),
            ...(config.toplocOracle.timeoutMs ? { timeoutMs: config.toplocOracle.timeoutMs } : {}),
            logger: autoLogger,
          })
        : undefined);
    (this.config as unknown as { toplocReference?: RouterConfig['toplocReference'] }).toplocReference = toplocReference;
    (this.config as unknown as { tee?: RouterConfig['tee'] }).tee = config.tee;

    this.quota = new QuotaManager(store, this.logger);
    this.ledger = new Ledger(store, {
      treasuryWallet: this.config.treasuryWallet,
      auditWallet: this.config.auditWallet,
      buyerDiscountBps: this.config.buyerDiscountBps,
    });
    this.gateway = new TunnelGateway({
      port: 0,
      logger: this.logger,
      onHello: (node) => this.onNodeHello(node),
      onDisconnect: (nodeId) => {
        this.store.run('UPDATE nodes SET connected = 0, last_seen_at = ? WHERE id = ?', Date.now(), nodeId);
        this.attestations.delete(nodeId);
      },
    });
    this.audit = new AuditEngine(store, this.ledger, this.quota, this.gateway, this.config, this.logger);
    this.coroner = new Coroner(store, this.quota, this.vault, this.audit, this.config, this.endpoints, this.logger);
    this.settlement = new SettlementEngine(store, this.ledger, this.config, this.logger);
    this.ptu = new PtuLeaseBroker(store);
  }

  /** Start the tunnel gateway (nodes can connect). */
  async startGateway(port = 0, host = '0.0.0.0'): Promise<{ port: number }> {
    return this.gateway.startOn(port, host);
  }

  private onNodeHello(node: ConnectedNode): void {
    const now = Date.now();
    const caps = node.hello.capabilities;
    this.verifyNodeAttestation(node);
    const existing = this.store.get<NodeRow>('SELECT * FROM nodes WHERE id = ?', node.nodeId);
    const statsJson = JSON.stringify({ region: caps.region ?? null, maxStreams: caps.maxConcurrentStreams, vramGb: caps.vramGb });
    if (existing) {
      this.store.run(
        'UPDATE nodes SET wallet = ?, version = ?, engines = ?, models = ?, region = ?, asn_type = ?, has_webgpu = ?, vram_gb = ?, max_streams = ?, connected = 1, connected_at = ?, last_seen_at = ?, stats = ? WHERE id = ?',
        node.wallet.toLowerCase(),
        node.hello.version,
        JSON.stringify(caps.engines),
        JSON.stringify(caps.models),
        caps.region ?? null,
        caps.asnType,
        caps.hasWebgpu ? 1 : 0,
        caps.vramGb,
        caps.maxConcurrentStreams,
        now,
        now,
        statsJson,
        node.nodeId,
      );
    } else {
      this.store.run(
        'INSERT INTO nodes (id, wallet, version, engines, models, region, asn_type, has_webgpu, vram_gb, max_streams, connected, connected_at, last_seen_at, stats, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)',
        node.nodeId,
        node.wallet.toLowerCase(),
        node.hello.version,
        JSON.stringify(caps.engines),
        JSON.stringify(caps.models),
        caps.region ?? null,
        caps.asnType,
        caps.hasWebgpu ? 1 : 0,
        caps.vramGb,
        caps.maxConcurrentStreams,
        now,
        now,
        statsJson,
        now,
      );
    }
    // Upsert declared slots
    for (const slot of node.hello.slots ?? []) {
      const existingSlot = this.store.get<SlotRow>('SELECT * FROM slots WHERE slot_id = ?', slot.slotId);
      if (existingSlot) {
        this.store.run('UPDATE slots SET node_id = ?, session_id = ?, engine = ?, models = ?, active = 1 WHERE slot_id = ?', node.nodeId, slot.sessionId, slot.engine, JSON.stringify(slot.models), slot.slotId);
      } else {
        this.store.run('INSERT INTO slots (slot_id, node_id, session_id, engine, models, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)', slot.slotId, node.nodeId, slot.sessionId, slot.engine, JSON.stringify(slot.models), now);
      }
    }
    // Assign unassigned sessions that match this node's engines to this node (basic pairing).
    const sessions = this.store.all<SessionRow>("SELECT * FROM sessions WHERE assigned_node IS NULL AND status = 'ACTIVE'");
    for (const s of sessions) {
      const providerEngine = PROVIDER_ENGINE[s.provider]?.engine;
      if (providerEngine && (caps.engines as string[]).includes(providerEngine)) {
        this.store.run('UPDATE sessions SET assigned_node = ?, updated_at = ? WHERE id = ?', node.nodeId, now, s.id);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Buyers & Vouchers
  // -------------------------------------------------------------------------

  upsertBuyer(address: Address, depositMicro: bigint = 0n, label?: string): { address: string; depositMicro: bigint; spentMicro: bigint } {
    const addr = address.toLowerCase();
    const now = Date.now();
    const existing = this.store.get<{ address: string; deposit_micro: number; spent_micro: number }>('SELECT * FROM buyers WHERE address = ?', addr);
    if (existing) {
      if (depositMicro > 0n) {
        this.store.run('UPDATE buyers SET deposit_micro = deposit_micro + ? WHERE address = ?', Number(depositMicro), addr);
      }
      const updated = this.store.get<{ deposit_micro: number; spent_micro: number }>('SELECT * FROM buyers WHERE address = ?', addr)!;
      return { address: addr, depositMicro: BigInt(updated.deposit_micro), spentMicro: BigInt(updated.spent_micro) };
    }
    this.store.run('INSERT INTO buyers (address, label, deposit_micro, spent_micro, created_at) VALUES (?, ?, ?, 0, ?)', addr, label ?? null, Number(depositMicro), now);
    this.store.audit('buyer_deposit', `buyer ${addr} deposited ${depositMicro} micro-USDC`, { address: addr, depositMicro: depositMicro.toString() });
    return { address: addr, depositMicro, spentMicro: 0n };
  }

  getBuyer(address: Address): { address: string; depositMicro: bigint; spentMicro: bigint; availableMicro: bigint } | null {
    const row = this.store.get<{ address: string; deposit_micro: number; spent_micro: number }>('SELECT * FROM buyers WHERE address = ?', address.toLowerCase());
    if (!row) return null;
    const deposit = BigInt(row.deposit_micro);
    const spent = BigInt(row.spent_micro);
    return { address: row.address, depositMicro: deposit, spentMicro: spent, availableMicro: deposit - spent };
  }

  /**
   * Verify the X-Credz-Voucher header: signature, monotonic cumulative spend,
   * and available buyer balance. Persists the highest-nonce voucher.
   */
  async verifyVoucherHeader(header: string | undefined): Promise<{ ok: true; voucher: VerifiedBuyer } | { ok: false; status: number; message: string }> {
    if (!header) {
      // No voucher: allow anonymous access only if buyer isn't required (dev convenience) —
      // production policy requires vouchers. We allow addr-less demo calls by issuing a demo buyer on demand.
      return { ok: false, status: 401, message: 'Missing X-Credz-Voucher header' };
    }
    const decoded = decodeVoucherHeader(header);
    if (!decoded) return { ok: false, status: 400, message: 'Malformed voucher header' };
    const domain = voucherDomain(this.chain.chainId, this.chain.verifyingContract);
    const recovered = await recoverVoucherSigner(domain, decoded.message, decoded.signature);
    if (!recovered || recovered.toLowerCase() !== decoded.message.buyer.toLowerCase()) {
      return { ok: false, status: 401, message: 'Invalid voucher signature' };
    }
    const buyerRow = this.store.get<{ deposit_micro: number; spent_micro: number }>('SELECT deposit_micro, spent_micro FROM buyers WHERE address = ?', decoded.message.buyer.toLowerCase());
    if (!buyerRow) {
      return { ok: false, status: 402, message: 'Buyer not registered — deposit USDC first' };
    }
    const available = BigInt(buyerRow.deposit_micro) - BigInt(buyerRow.spent_micro);
    if (decoded.message.cumulativeUsdc > BigInt(buyerRow.deposit_micro)) {
      return { ok: false, status: 402, message: 'Voucher exceeds deposit balance' };
    }
    const existing = this.store.get<{ epoch_id: number; cumulative_micro: number; nonce: number; signature: string }>('SELECT * FROM vouchers WHERE buyer = ?', decoded.message.buyer.toLowerCase());
    if (existing) {
      if (decoded.message.nonce <= BigInt(existing.nonce)) {
        // Replay of an old voucher is fine (same or lower spend); reject only if cumulative decreased.
        if (decoded.message.cumulativeUsdc < BigInt(existing.cumulative_micro)) {
          return { ok: false, status: 409, message: 'Voucher cumulative amount decreased' };
        }
      } else {
        this.store.run('UPDATE vouchers SET epoch_id = ?, cumulative_micro = ?, nonce = ?, signature = ?, updated_at = ? WHERE buyer = ?',
          Number(decoded.message.epochId), Number(decoded.message.cumulativeUsdc), Number(decoded.message.nonce), decoded.signature, Date.now(), decoded.message.buyer.toLowerCase());
      }
    } else {
      this.store.run('INSERT INTO vouchers (buyer, epoch_id, cumulative_micro, nonce, signature, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        decoded.message.buyer.toLowerCase(), Number(decoded.message.epochId), Number(decoded.message.cumulativeUsdc), Number(decoded.message.nonce), decoded.signature, Date.now());
    }
    void available;
    return {
      ok: true,
      voucher: {
        buyer: decoded.message.buyer,
        epochId: decoded.message.epochId,
        authorizedCumulative: decoded.message.cumulativeUsdc,
        nonce: decoded.message.nonce,
        signature: decoded.signature,
      },
    };
  }

  // -------------------------------------------------------------------------
  // Session registry
  // -------------------------------------------------------------------------

  /**
   * Register (or re-register) a quota session.
   *
   * Sybil resistance: the nullifier is derived from the vault credentials
   * (provider + session token fingerprint when no explicit providerUserId is
   * given). Burned nullifiers are rejected.
   *
   * zkTLS verification: when `config.notary.requireZk` (or `allowUnverifiedSessions=false`),
   * a valid `zkProof` (statement+proof verified against the notary) is required.
   */
  registerSession(input: RegisterSessionInput): RegisterSessionResult {
    const provider = input.provider;
    // V2.2: supply routing is authorized capacity only. Legacy V1 consumer
    // subscription providers are refused unless explicitly opted in.
    const legacyConsumerProviders = new Set(['openai', 'anthropic', 'copilot']);
    if (legacyConsumerProviders.has(provider) && !(this.config as unknown as { allowLegacyConsumerEngines?: boolean }).allowLegacyConsumerEngines) {
      throw new Error(`provider '${provider}' is a legacy consumer-subscription engine disabled in V2; use enterprise cloud credits, PTU, or local open-weight capacity (set allowLegacyConsumerEngines to override in dev/tests)`);
    }
    const engineInfo = PROVIDER_ENGINE[provider] ?? PROVIDER_ENGINE.mock;
    const providerUserId = input.providerUserId ?? sha256Hex(`${provider}:${input.credentials.sessionToken ?? input.credentials.ghuToken ?? input.credentials.apiKey ?? newId('cred', 8)}`);
    const nullifier = input.nullifier ?? computeNullifier(provider, providerUserId, this.protocolSalt);

    if (!input.zkProof && !this.config.allowUnverifiedSessions) {
      throw new Error('zkTLS proof required for session registration');
    }
    if (input.zkProof) {
      this.verifyZkProof(input.zkProof, provider);
    }

    const burned = this.store.get<{ nullifier: string }>('SELECT nullifier FROM nullifiers WHERE nullifier = ? AND burned = 1', nullifier);
    if (burned) {
      throw new Error(`nullifier ${nullifier} is burned: account previously slashed`);
    }

    const qProfile: { requestsPerWindow?: number; windowSeconds?: number; minJitterMs?: number; requests?: number } =
      (this.config.providerQuotas[provider] as { requestsPerWindow?: number; windowSeconds?: number; minJitterMs?: number } | undefined) ??
      (DEFAULT_QUOTA as Record<string, { requestsPerWindow?: number; windowSeconds?: number; minJitterMs?: number }>)[engineInfo.engine] ??
      { requestsPerWindow: 40, windowSeconds: 5 * 3600, minJitterMs: 4500 };
    const quotaRequests: number = input.quotaRequests ?? qProfile.requestsPerWindow ?? 40;
    const quotaWindowSeconds: number = input.quotaWindowSeconds ?? qProfile.windowSeconds ?? 5 * 3600;
    const minJitterMs: number = input.minJitterMs ?? qProfile.minJitterMs ?? 0;

    // Resolve models served by this session from the engine kind.
    let models = input.models;
    if (!models || models.length === 0) {
      models = engineInfo.engine === 'mock' ? ['*'] : resolveModelsForProvider(engineInfo.engine);
    }

    const id = input.sessionId ?? newId('sess', 12);
    const sealed = this.vault.seal(input.credentials, `session:${id}`);
    const now = Date.now();
    const existing = this.store.get<SessionRow>('SELECT * FROM sessions WHERE id = ?', id);
    if (existing) {
      this.store.run(
        'UPDATE sessions SET provider = ?, engine = ?, minter_wallet = ?, nullifier = ?, plan = ?, models = ?, status = ?, status_until = NULL, credentials_sealed = ?, quota_requests = ?, quota_window_seconds = ?, min_jitter_ms = ?, updated_at = ? WHERE id = ?',
        provider, engineInfo.engine, input.minterWallet.toLowerCase(), nullifier, input.plan ?? null, JSON.stringify(models), 'ACTIVE', sealed,
        quotaRequests, quotaWindowSeconds, minJitterMs, now, id,
      );
    } else {
      this.store.run(
        `INSERT INTO sessions (id, provider, engine, minter_wallet, nullifier, plan, models, status, credentials_sealed, quota_requests, quota_window_seconds, min_jitter_ms, window_start, window_count, last_request_at, assigned_node, trust_score, total_requests, total_output_tokens, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, 0, 0, NULL, NULL, 1.0, 0, 0, ?, ?)`,
        id, provider, engineInfo.engine, input.minterWallet.toLowerCase(), nullifier, input.plan ?? null, JSON.stringify(models), sealed,
        quotaRequests, quotaWindowSeconds, minJitterMs, now, now,
      );
    }
    const nlExisting = this.store.get<{ nullifier: string }>('SELECT nullifier FROM nullifiers WHERE nullifier = ?', nullifier);
    if (!nlExisting) {
      this.store.run('INSERT INTO nullifiers (nullifier, session_id, provider, provider_user_id, minter_wallet, burned, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)',
        nullifier, id, provider, providerUserId, input.minterWallet.toLowerCase(), now);
    } else {
      this.store.run('UPDATE nullifiers SET session_id = ?, provider = ?, minter_wallet = ? WHERE nullifier = ?', id, provider, input.minterWallet.toLowerCase(), nullifier);
    }
    // Auto-pair with any connected node that supports this engine.
    const node = this.gateway.listNodes().find((n) => ((n.hello.capabilities?.engines ?? []) as string[]).includes(engineInfo.engine));
    if (node) {
      this.store.run('UPDATE sessions SET assigned_node = ? WHERE id = ?', node.nodeId, id);
    }
    this.store.audit('session_registered', `session ${id} registered for ${provider} (${models.join(',')})`, { sessionId: id, provider, nullifier, quotaRequests, quotaWindowSeconds });
    this.logger.info(`session ${id} registered: provider=${provider} engine=${engineInfo.engine} models=${models.join(',')} quota=${quotaRequests}/${quotaWindowSeconds}s`);
    return { sessionId: id, nullifier, provider, engine: engineInfo.engine, status: 'ACTIVE', quotaRequests, quotaWindowSeconds, minJitterMs, models };
  }

  /**
   * zkTLS verification (full blueprint): a proof is `{ statement, proof }` where
   * `proof` is a notary inclusion proof (RFC-6962 audit path + signed
   * checkpoint). When a notary address is configured (inline or via the
   * embedded service) the proof is verified SYNCHRONOUSLY and completely:
   * statement schema, provider binding, leaf hash, Merkle inclusion, root
   * binding and the EIP-712 checkpoint signature recovering to the pinned
   * notary address. Any mismatch throws (session registration is refused).
   */
  private verifyZkProof(zkProof: unknown, provider: string): void {
    if (!zkProof || typeof zkProof !== 'object') throw new Error('zkProof must be an object');
    const p = zkProof as {
      statement?: { provider?: string; claims?: Record<string, unknown> } & Record<string, unknown>;
      proof?: { checkpoint?: { signature?: string }; root?: string; leafHash?: string; auditPath?: unknown[]; leafIndex?: number } & Record<string, unknown>;
    };
    if (!p.statement || p.statement.provider !== provider) throw new Error('zkProof statement provider mismatch');
    if (p.statement.claims && p.statement.claims.activeSubscription === false) throw new Error('zkProof says subscription is not active');
    if (!p.proof) throw new Error('zkProof missing inclusion proof');
    const embedded = (this.notaryConfig.service ?? null) as { address?: Address; chainId?: number } | null;
    const notaryAddress =
      this.notaryConfig.address ??
      this.notaryConfig.verifyingContract ??
      embedded?.address;
    if (!notaryAddress) {
      // No notary pinned: cannot verify cryptographically. Structural check only
      // (dev default) — production must configure `notary.address`.
      if (!p.proof.checkpoint?.signature || !p.proof.root || !p.proof.leafHash) {
        throw new Error('zkProof missing inclusion proof');
      }
      return;
    }
    const chainId = this.notaryConfig.chainId ?? embedded?.chainId ?? this.chain.chainId;
    const domain = notaryTypedDomain(chainId, notaryAddress);
    const result = verifyStatementSync({
      statement: p.statement as never,
      proof: p.proof as never,
      domain,
      notaryAddress,
    });
    if (!result.ok) throw new Error(`zkTLS proof rejected: ${result.reason}`);
  }

  /** Remove/disable a session. */
  disableSession(sessionId: string, note?: string): boolean {
    const s = this.store.get<SessionRow>('SELECT id FROM sessions WHERE id = ?', sessionId);
    if (!s) return false;
    this.quota.setDisabled(sessionId, note);
    return true;
  }

  getSession(sessionId: string): SessionRow | null {
    return this.store.get<SessionRow>('SELECT * FROM sessions WHERE id = ?', sessionId) ?? null;
  }

  listSessions(): Array<Record<string, unknown>> {
    return this.store.all<SessionRow>('SELECT * FROM sessions ORDER BY created_at DESC').map((s) => ({
      ...s,
      credentials_sealed: '[sealed]',
      models: safeParseStringArray(s.models),
      effective_status: this.quota.effectiveStatus(s),
    }));
  }

  // -------------------------------------------------------------------------
  // Dispatch: choose session + node, execute with failover
  // -------------------------------------------------------------------------

  /**
   * Pick the best eligible (session, node) pair for a model. Nodes must be
   * connected, have capacity and advertise the engine; sessions must be
   * ACTIVE, within quota and jitter window.
   */
  pickRoute(args: { model: string; engine?: string; excludeSessions?: Set<string>; excludeNodes?: Set<string>; requireAttested?: boolean; continuationCapable?: boolean; profileId?: string }): { session: SessionRow; node: ConnectedNode } | null {
    const sessions = this.quota.findEligible({ model: args.model, engine: args.engine, limit: 25 });
    // Engines that support assistant-prefill prefix continuation (commit-boundary Mode A).
    const continuationEngines = new Set(['cloud', 'local', 'ptu', 'copilot']);
    for (const session of sessions) {
      if (args.excludeSessions?.has(session.id)) continue;
      const providerEngine = PROVIDER_ENGINE[session.provider]?.engine ?? session.engine;
      if (args.continuationCapable && !continuationEngines.has(providerEngine)) continue;
      const nodes = this.gateway.listNodes().filter((n) => {
        if (!this.gateway.hasCapacity(n)) return false;
        if (args.excludeNodes?.has(n.nodeId)) return false;
        if (String(n.hello.wallet).toLowerCase() === session.minter_wallet.toLowerCase()) return false; // don't pair minter's own node (avoid self-dealing)
        if (args.requireAttested && !this.isNodeAttested(n.nodeId)) return false;
        if (args.profileId) {
          const nodeProfiles = (n.hello.capabilities as { profiles?: string[] } | undefined)?.profiles ?? [];
          if (!nodeProfiles.includes(args.profileId)) return false;
        }
        const engines = (n.hello.capabilities?.engines ?? []) as string[];
        if (!engines.includes(providerEngine)) return false;
        const nodeModels = n.hello.capabilities?.models ?? [];
        if (nodeModels.length > 0 && !nodeModels.includes(args.model) && !nodeModels.includes('*')) return false;
        return true;
      });
      if (nodes.length === 0) continue;
      // Prefer nodes that explicitly lease the session slot.
      nodes.sort((a, b) => scoreNodeForSession(b, session.id) - scoreNodeForSession(a, session.id));
      return { session, node: nodes[0] };
    }
    return null;
  }

  /** Execute one task with failover across nodes/sessions. Used by both sync and batch paths. */
  async dispatchTask(args: {
    request: ChatCompletionRequest;
    model: ModelSpec;
    buyer: Address;
    kind: 'chat' | 'batch' | 'canary';
    taskId?: string;
    /** Optional canary to run instead of the buyer request (internal audit task). */
    canary?: { case: CanaryCase; canaryId: string };
    batchId?: string;
    customId?: string;
    onChunk?: (text: string) => void;
    onFirstChunk?: () => void;
    signal?: AbortSignal;
    /** Confidential routing: HPKE-seal the prompt to a verified TEE enclave (V2). */
    confidential?: boolean;
  }): Promise<{
    parsed: ParsedCompletion;
    usage: Usage;
    route: { sessionId: string; nodeId: string; engine: string; slotId: string } | null;
    attempts: DispatchAttemptRecord[];
    error?: { status: number; message: string };
    /** True when the stream committed and then failed; buyer is charged $0 (finish_reason upstream_preempted). */
    preempted?: boolean;
    /** Human-readable reason for a clean preemption (for the SSE error event). */
    preemptReason?: string;
    /** Which tier produced the accepted answer. */
    tier?: 'tier1' | 'tier2' | 'direct';
    escalated?: boolean;
    draftModel?: string;
    confidence?: { meanLogprob: number; minMargin: number } | null;
  }> {
    const taskId = args.taskId ?? newId('tsk', 12);
    const attempts: DispatchAttemptRecord[] = [];
    const request = args.canary ? canaryToRequest(args.canary.case, args.model) : args.request;
    const isCanary = !!args.canary;
    const maxAttempts = Math.max(1, this.config.maxAttempts);
    let lastError: { status: number; message: string } | undefined;

    const now = Date.now();
    const epochId = epochIdAt(now);
    this.store.run(
      `INSERT INTO tasks (id, buyer, kind, batch_id, custom_id, model, is_canary, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
      taskId, args.buyer.toLowerCase(), args.kind, args.batchId ?? null, args.customId ?? null, args.model.id, isCanary ? 1 : 0, now,
    );

    const triedSessions = new Set<string>();
    const triedNodes = new Set<string>();

    // -----------------------------------------------------------------------
    // Commit boundary (V2.1): bytes handed to the buyer are irrevocable.
    // `commitSeen` flips on the first forwarded chunk; from then on failover
    // must be prefix-continuation or a clean `upstream_preempted` (charged $0).
    // -----------------------------------------------------------------------
    let commitSeen = false;
    let committedText = '';
    let committedTokenIds: number[] = [];
    // Identity of the route that first flushed bytes — V2.2 continuation is only
    // legal on a node with the SAME ProfileID (same tokenizer/weights/engine)
    // using raw token IDs (`prompt_token_ids`), never a text re-tokenization.
    let initialEngine: string | null = null;
    let initialProfileId: string | null = null;
    const forwardChunk = (text: string, tokenIds?: number[]): void => {
      if (!args.onChunk || !text) return;
      if (!commitSeen) {
        commitSeen = true;
        args.onFirstChunk?.();
      }
      committedText += text;
      // Prefer exact ids from the node; otherwise fall back to the byte-level
      // mock tokenizer (matches the mock vLLM runtime's tokenization).
      committedTokenIds = committedTokenIds.concat(tokenIds && tokenIds.length > 0 ? tokenIds : tokenizeToIds(text));
      args.onChunk(text);
    };
    const reasoningModel = /(^|[/-])(o1|o3|deepseek-r1|r1)([-:]|$)/i.test(args.model.id);

    const schemaInfo = schemaFromRequest(request);
    const wantsJson = request.response_format?.type === 'json_object' || request.response_format?.type === 'json_schema';
    const wantsTools = Array.isArray(request.tools) && request.tools.length > 0;
    const confidential = args.confidential === true || this.config.requireConfidential === true;
    const cascadeTiers = (this.config as unknown as { cascadeTiers?: Record<string, CascadeTier> }).cascadeTiers;
    const tierCfg: CascadeTier | undefined = !isCanary && this.config.cascadeEnabled && args.kind !== 'canary' ? cascadeTiers?.[args.model.id] : undefined;

    // -----------------------------------------------------------------------
    // Helpers
    // -----------------------------------------------------------------------

    const decryptSessionCredentials = (session: SessionRow, node: ConnectedNode): Record<string, unknown> | null => {
      if (session.provider === 'ptu') return null; // PTU credentials never leave the enterprise VPC
      try {
        const creds: SessionCredentials = this.vault.open(session.credentials_sealed, `session:${session.id}`);
        return {
          provider: session.provider,
          ...(creds.sessionToken ? { sessionToken: creds.sessionToken } : {}),
          ...(creds.ghuToken ? { ghuToken: creds.ghuToken } : {}),
          ...(creds.apiKey ? { apiKey: creds.apiKey } : {}),
          ...(creds.baseUrl ? { baseUrl: creds.baseUrl } : {}),
          ...(creds.orgId ? { orgId: creds.orgId } : {}),
        };
      } catch (err) {
        this.logger.error(`vault decrypt failed for session ${session.id}: ${(err as Error).message}`);
        this.quota.setExhausted(session.id, 'vault_error');
        void node;
        return null;
      }
    };

    /** Execute a compiled payload against a chosen (session, node), including PTU leasing. */
    const executeOnRoute = async (
      route: { session: SessionRow; node: ConnectedNode },
      payload: Record<string, unknown>,
      opts: { onChunk?: (t: string, ids?: number[]) => void; signal?: AbortSignal; pool?: 'pool1' | 'pool2' },
    ): Promise<TaskStreamResult> => {
      const { session, node } = route;
      if (session.provider === 'ptu') {
        // Pull-only PTU connector: enqueue a lease; the in-VPC sidecar polls for it.
        // V2.2 two-pool SLA: async batches and pre-first-byte Tier-2 escalations
        // are preemptable SPOT (pool1); synchronous chat/baseload stays in pool2.
        const compiledPart = payload.compiled as Record<string, unknown>;
        const lease = this.ptu.submit({
          nodeId: node.nodeId,
          model: String(payload.targetModel),
          ...(opts.pool ? { pool: opts.pool, slaClass: opts.pool === 'pool1' ? 'spot' : 'baseload' } : {}),
          prompt: {
            messages: compiledPart.messages ?? [],
            prompt: compiledPart.prompt,
            temperature: compiledPart.temperature,
            max_tokens: compiledPart.maxOutputTokens,
            response_format: compiledPart.responseFormat,
            json_schema: compiledPart.jsonSchema,
            assistant_prefix: compiledPart.assistantPrefix,
            continue_final_message: compiledPart.continueFinalMessage,
            logprobs: compiledPart.logprobs,
            top_logprobs: compiledPart.topLogprobs,
            task_id: payload.taskId,
          },
          sessionId: session.id,
        });
        const startedAt = Date.now();
        const timeout = (payload.timeoutMs as number) || 120_000;
        const result = await this.ptu.waitForLeaseResult(lease.leaseId, timeout, opts.signal);
        if (!result) {
          const row = this.store.get<{ status: string; error: string | null }>('SELECT status, error FROM ptu_leases WHERE lease_id = ?', lease.leaseId);
          const preempted = row?.status === 'preempted';
          return {
            chunks: '',
            usage: null,
            done: null,
            meta: null,
            error: {
              type: 'error',
              code: preempted ? 'preempted' : 'ptu_timeout',
              message: preempted ? 'PTU sidecar preempted the lease (local utilization >= threshold)' : 'PTU sidecar did not return a result in time',
              providerErrorType: preempted ? 'preempted' : 'timeout',
              retryable: true,
            },
            ttftMs: null,
            logprobs: null,
            commitment: null,
          };
        }
        const text = result.text ?? '';
        if (text && opts.onChunk) opts.onChunk(text, tokenizeToIds(text));
        const ttftMs = text ? Date.now() - startedAt : null;
        return {
          chunks: text,
          usage: {
            type: 'usage',
            inputTokens: result.usage?.inputTokens ?? 0,
            outputTokens: result.usage?.outputTokens ?? 0,
            model: args.model.id,
            upstreamModel: String(payload.targetModel),
          },
          done: { type: 'done', finishReason: (result.finishReason as 'stop' | undefined) ?? 'stop', totalMs: Date.now() - startedAt, ttftMs: ttftMs ?? 0 },
          meta: null,
          error: null,
          ttftMs,
          logprobs: result.logprobs && result.logprobs.length > 0 ? { type: 'logprobs', content: result.logprobs } : null,
          commitment: null,
        };
      }
      return this.gateway.dispatch(node, payload as never, {
        timeoutMs: (payload.timeoutMs as number) || 120_000,
        signal: opts.signal,
        ...(opts.onChunk ? { onChunkTokens: opts.onChunk } : {}),
      });
    };

    /** Build a TaskPayload for a route + compiled payload. */
    const buildPayload = (route: { session: SessionRow; node: ConnectedNode }, compiled: CompiledPayload & { jsonSchema?: Record<string, unknown>; logprobs?: boolean; topLogprobs?: number; profileId?: string; assistantPrefix?: string; continueFinalMessage?: boolean; promptTokenIds?: number[]; sealedPrompt?: Record<string, unknown> }, opts: { targetModel: string; slotId: string; mode: TaskStreamResult['usage'] extends never ? never : string }): Record<string, unknown> => {
      const providerEngine = PROVIDER_ENGINE[route.session.provider] ?? PROVIDER_ENGINE.mock;
      const executionMode = route.session.provider === 'ptu' ? 'PTU_SIDECAR' : providerEngine.mode;
      const creds = decryptSessionCredentials(route.session, route.node);
      return {
        taskId,
        executionMode,
        targetModel: opts.targetModel,
        slotId: opts.slotId,
        sessionId: route.session.id,
        ...(creds ? { credentials: creds } : {}),
        compiled: {
          messages: compiled.messages,
          ...(compiled.prompt !== undefined ? { prompt: compiled.prompt } : {}),
          ...(compiled.tools ? { tools: compiled.tools } : {}),
          ...(compiled.temperature !== undefined ? { temperature: compiled.temperature } : {}),
          ...(compiled.maxOutputTokens !== undefined ? { maxOutputTokens: compiled.maxOutputTokens } : {}),
          ...(compiled.responseFormat ? { responseFormat: compiled.responseFormat } : {}),
          wrapper: compiled.wrapper,
          stream: true,
          ...(compiled.jsonSchema ? { jsonSchema: compiled.jsonSchema } : {}),
          ...(compiled.logprobs ? { logprobs: true, topLogprobs: compiled.topLogprobs ?? 8 } : {}),
          ...(compiled.profileId ? { profileId: compiled.profileId } : {}),
          ...(compiled.assistantPrefix ? { assistantPrefix: compiled.assistantPrefix, continueFinalMessage: true } : {}),
          ...(compiled.promptTokenIds && compiled.promptTokenIds.length > 0 ? { promptTokenIds: compiled.promptTokenIds } : {}),
          ...(compiled.sealedPrompt ? { sealedPrompt: compiled.sealedPrompt } : {}),
        },
        timeoutMs: 120_000,
        createdAtMs: Date.now(),
        isCanary: false,
      };
    };

    /** Mark a session's slot as used on success. */
    const recordSuccess = (route: { session: SessionRow; node: ConnectedNode }, usage: Usage, rawText: string, meta: { ttftMs?: number | null; totalMs?: number; finishReason?: string; routeTier: string; escalated: boolean; draftModel?: string; confidence?: unknown; profileId?: string }) => {
      this.store.run(
        'UPDATE tasks SET status = ?, finished_at = ?, input_tokens = ?, output_tokens = ?, ttft_ms = ?, total_ms = ?, response_text = ?, usage_json = ?, route_tier = ?, escalated = ?, draft_model = ?, cascade_confidence = ?, finish_reason = ?, profile_id = ? WHERE id = ?',
        'completed', Date.now(), usage.inputTokens, usage.outputTokens, meta.ttftMs ?? null, meta.totalMs ?? null, rawText.slice(0, 16000), JSON.stringify(usage),
        meta.routeTier, meta.escalated ? 1 : 0, meta.draftModel ?? null, meta.confidence !== undefined ? JSON.stringify(meta.confidence) : null, meta.finishReason ?? 'stop', meta.profileId ?? null, taskId,
      );
      this.quota.addUsage(route.session.id, usage.outputTokens);
    };

    // -----------------------------------------------------------------------
    // Tier 1: draft-and-verify cascade (cheap open-weight model + XGrammar)
    // -----------------------------------------------------------------------
    let escalated = false;
    let draftModel: string | undefined;
    let lastConfidence: { meanLogprob: number; minMargin: number } | null = null;
    let tier1Checked = false;

    if (tierCfg) {
      draftModel = tierCfg.draftModel;
      // Find tier-1 capacity: local GPU node or PTU sidecar serving the draft model.
      let draftRoute: { session: SessionRow; node: ConnectedNode } | null = null;
      let draftEngine: 'local' | 'ptu' | null = null;
      for (const eng of ['local', 'ptu'] as const) {
        const candidates = this.quota.findEligible({ model: tierCfg.draftModel, limit: 50 });
        for (const session of candidates) {
          if (triedSessions.has(session.id)) continue;
          const providerEngine = PROVIDER_ENGINE[session.provider]?.engine ?? session.engine;
          if (providerEngine !== eng) continue;
          const nodes = this.gateway.listNodes().filter((n) => {
            if (!this.gateway.hasCapacity(n)) return false;
            if (confidential && !this.isNodeAttested(n.nodeId)) return false;
            if (String(n.hello.wallet).toLowerCase() === session.minter_wallet.toLowerCase()) return false;
            if (!((n.hello.capabilities?.engines ?? []) as string[]).includes(eng)) return false;
            const nodeModels = n.hello.capabilities?.models ?? [];
            if (nodeModels.length > 0 && !nodeModels.includes(tierCfg.draftModel) && !nodeModels.includes('*')) return false;
            return true;
          });
          if (nodes.length > 0) {
            draftRoute = { session, node: nodes[0] };
            draftEngine = eng;
            break;
          }
        }
        if (draftRoute) break;
      }

      if (draftRoute && draftEngine) {
        tier1Checked = true;
        const { session: dSession, node: dNode } = draftRoute;
        const claim = this.quota.tryConsume(dSession.id, Date.now());
        if (claim.ok) {
          triedSessions.add(dSession.id);
          // Compile the draft request: same messages, guided JSON schema, logprobs on.
          const draftRequest: ChatCompletionRequest = {
            ...request,
            model: tierCfg.draftModel,
            ...(schemaInfo.schema
              ? { response_format: { type: 'json_schema', json_schema: { name: schemaInfo.name ?? 'response', schema: schemaInfo.schema } } }
              : {}),
            stream: false,
          };
          const compiled = compileRequest(draftRequest, { engine: draftEngine === 'ptu' ? 'ptu' : 'local', defaultMaxOutputTokens: this.config.defaultMaxOutputTokens });
          const slotId = `slot_${dSession.id.slice(-8)}_${dNode.nodeId.slice(-6)}`;
          const profileId = (this.config as unknown as { tee?: RouterConfig['tee'] }).tee ? undefined : undefined;
          void profileId;
          const payload = buildPayload(draftRoute, {
            ...compiled.compiled,
            ...(schemaInfo.schema ? { jsonSchema: schemaInfo.schema as Record<string, unknown> } : {}),
            logprobs: true,
            topLogprobs: 8,
          }, { targetModel: tierCfg.draftModel, slotId, mode: 'draft' });

          this.store.run('UPDATE tasks SET status = ?, engine = ?, slot_id = ?, session_id = ?, node_id = ?, started_at = ?, attempts = attempts + 1, route_tier = ? WHERE id = ?', 'running', draftEngine, slotId, dSession.id, dNode.nodeId, Date.now(), 'tier1', taskId);

          // V2.2 pool selection: async batch draft work is preemptable SPOT (pool1);
          // synchronous chat draft work is baseload (pool2).
          const draftRes = await executeOnRoute(draftRoute, payload, { signal: args.signal, pool: args.kind === 'batch' ? 'pool1' : 'pool2' });
          const draftText = draftRes.chunks.trim();
          if (!draftRes.error && draftText.length > 0) {
            // Schema validity check (constrained decoding should make this 100%).
            let schemaValid = true;
            if (schemaInfo.schema) {
              schemaValid = validateJsonText(draftText, schemaInfo.schema as never).valid;
            } else if (wantsJson) {
              try {
                JSON.parse(draftText);
              } catch {
                schemaValid = false;
              }
            }
            const logprobs: LogprobToken[] = draftRes.logprobs?.content ?? [];
            const hasConfidence = logprobs.length > 0;
            const decision = decideCascade({
              logprobs,
              schemaValid,
              thresholds: { tauGlobal: this.config.cascadeTauGlobal, tauMargin: this.config.cascadeTauMargin },
            });
            lastConfidence = { meanLogprob: decision.confidence.meanLogprob, minMargin: decision.confidence.minMargin };

            // --- TOPLOC audit (sampled) ---
            let auditFailed = false;
            const auditRate = this.config.toplocAuditRate;
            if (auditRate > 0 && Math.random() < auditRate) {
              const prompt = compiled.promptText;
              const output = draftText;
              const n = logprobs.length || countTokens(output);
              const indices = deriveCheckpointIndices({ taskId, prompt, output, outputTokenCount: Math.max(1, n), count: 8 });
              const commitment = draftRes.commitment;
              const toplocReference = (this.config as unknown as { toplocReference?: RouterConfig['toplocReference'] }).toplocReference;
              if (!commitment) {
                auditFailed = true;
                this.recordToplocAudit({ taskId, nodeId: dNode.nodeId, profileId: null, sampled: true, passed: false, maxKl: null, reason: 'missing_commitment', commitment: null });
              } else if (toplocReference) {
                const reference: ToplocObservation[] = await toplocReference({
                  profileId: commitment.profileId,
                  prompt,
                  output,
                  indices,
                  model: tierCfg.draftModel,
                  messages: compiled.compiled.messages as Array<Record<string, unknown>>,
                  ...(schemaInfo.schema ? { jsonSchema: schemaInfo.schema as Record<string, unknown> } : {}),
                });
                const verdict = verifyToplocCommitment({ commitment, expectedIndices: indices, reference });
                this.recordToplocAudit({ taskId, nodeId: dNode.nodeId, profileId: commitment.profileId, sampled: true, passed: verdict.ok, maxKl: verdict.maxKl, reason: verdict.reason, commitment, receiptHash: !verdict.ok ? toplocSlashReceiptHash({ wallet: dNode.wallet as Address, taskId, nodeId: dNode.nodeId, maxKl: verdict.maxKl, reason: verdict.reason }) : null });
                if (!verdict.ok) {
                  auditFailed = true;
                  this.audit.slashNode({ nodeId: dNode.nodeId, reason: `toploc_failed:${verdict.reason}`, sessionId: dSession.id });
                  await this.slashOnChainForToploc({ node: dNode, taskId, maxKl: verdict.maxKl, reason: verdict.reason });
                }
              } else {
                // Without a reference implementation we still check commitment structure + Fiat-Shamir indices.
                const verdict = verifyToplocCommitment({ commitment, expectedIndices: indices, reference: [] });
                // Empty reference → only structural/index checks are meaningful; a missing index mismatch is still fatal.
                const okStruct = verdict.indicesValid && !/no checkpoints|invalid|missing/.test(verdict.reason);
                this.recordToplocAudit({ taskId, nodeId: dNode.nodeId, profileId: commitment.profileId, sampled: true, passed: okStruct, maxKl: null, reason: okStruct ? 'structure_ok_no_reference' : verdict.reason, commitment });
                if (!okStruct) {
                  auditFailed = true;
                  this.audit.slashNode({ nodeId: dNode.nodeId, reason: `toploc_structure_failed:${verdict.reason}`, sessionId: dSession.id });
                }
              }
            }

            const accept = !auditFailed && hasConfidence && decision.acceptTier1;
            if (accept) {
              const usage = normalizeUsage(args.model, compiled, draftText, draftRes.usage);
              const parsed = finalizeCompletion({
                rawText: draftText,
                compiled: compiled.compiled,
                wantsTools,
                wantsJson,
                hitMaxTokens: false,
              });
              // Forward the accepted draft to the buyer as a single chunk (draft was buffered).
              forwardChunk(parsed.content ?? draftText);
              recordSuccess(draftRoute, usage, draftText, {
                ttftMs: draftRes.ttftMs,
                totalMs: draftRes.done?.totalMs,
                finishReason: parsed.finishReason,
                routeTier: 'tier1',
                escalated: false,
                draftModel,
                confidence: lastConfidence,
              });
              if (!isCanary) {
                this.ledger.recordTaskEarnings({ epochId, taskId, buyer: args.buyer, minterWallet: dSession.minter_wallet as Address, stakerWallet: dNode.wallet as Address, spec: args.model, usage });
                attempts.push({ slotId, sessionId: dSession.id, nodeId: dNode.nodeId, isCanary: false, outcome: 'success', detail: 'tier1_accept' });
              }
              return {
                parsed,
                usage,
                route: { sessionId: dSession.id, nodeId: dNode.nodeId, engine: draftEngine, slotId },
                attempts,
                tier: 'tier1',
                escalated: false,
                draftModel,
                confidence: lastConfidence,
              };
            }
            // Escalate: draft rejected (low confidence / invalid schema / audit failure).
            escalated = true;
            attempts.push({ slotId, sessionId: dSession.id, nodeId: dNode.nodeId, isCanary: false, outcome: 'failover', errorCode: auditFailed ? 'toploc_failed' : 'cascade_escalate', detail: auditFailed ? 'toploc audit failed' : decision.reason });
          } else {
            // Draft failed at the node level → treat as escalation (tier 1 was just an optimization).
            escalated = true;
            this.logger.debug(`tier1 draft failed (${draftRes.error?.code ?? 'empty'}); escalating to ${args.model.id}`);
            attempts.push({ slotId, sessionId: dSession.id, nodeId: dNode.nodeId, isCanary: false, outcome: 'failover', errorCode: draftRes.error?.code ?? 'empty_draft', detail: 'tier1 draft failed; escalate' });
          }
        } else {
          escalated = true;
          attempts.push({ slotId: '', sessionId: dSession.id, nodeId: dNode.nodeId, isCanary: false, outcome: 'failover', errorCode: `quota_${claim.reason}`, detail: claim.reason });
        }
      }
      if (tier1Checked && escalated) {
        this.store.run('UPDATE tasks SET escalated = 1, draft_model = ? WHERE id = ?', draftModel ?? null, taskId);
      }
    }

    // -----------------------------------------------------------------------
    // Tier 2 / direct dispatch: failover with commit-boundary continuation
    // -----------------------------------------------------------------------
    let preempted = false;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      // V2.2 failover policy after the commit boundary:
      //   - Default: CLEAN ABORT (never stitch). Reasoning models (o1/o3/
      //     deepseek-r1), closed APIs (cloud/openai_web/anthropic_web/copilot),
      //     and heterogeneous nodes always abort.
      //   - Strict exception: open-weight vLLM nodes (`local`) sharing the
      //     EXACT same ProfileID (tokenizer + weights + engine version), resumed
      //     via raw integer token IDs (`prompt_token_ids`) — no retokenization.
      const continuationPolicyOk =
        commitSeen &&
        !reasoningModel &&
        initialEngine === 'local' &&
        !!initialProfileId &&
        committedTokenIds.length > 0;
      if (commitSeen && !continuationPolicyOk) {
        preempted = true;
        lastError = { status: 503, message: 'stream_interrupted: post-commit failure is not eligible for continuation (clean abort, charged $0)' };
        break;
      }
      const route = this.pickRoute({
        model: args.model.id,
        excludeSessions: triedSessions,
        excludeNodes: triedNodes,
        ...(confidential ? { requireAttested: true } : {}),
        ...(commitSeen ? { continuationCapable: true, profileId: initialProfileId ?? undefined } : {}),
      });
      if (!route) {
        if (commitSeen) {
          preempted = true;
          lastError = { status: 503, message: 'stream_interrupted: no same-ProfileID continuation route available (clean abort, charged $0)' };
          break;
        }
        lastError = { status: 503, message: 'No healthy capacity available for the requested model' };
        break;
      }
      triedSessions.add(route.session.id);
      const { session, node } = route;
      const providerEngine = PROVIDER_ENGINE[session.provider] ?? PROVIDER_ENGINE.mock;
      // Same-ProfileID enforcement: a cross-node continuation may only go to a
      // node advertising the exact profile that produced the committed tokens.
      if (commitSeen) {
        const nodeProfiles = (node.hello.capabilities as { profiles?: string[] } | undefined)?.profiles ?? [];
        if (providerEngine.engine !== 'local' || !initialProfileId || !nodeProfiles.includes(initialProfileId)) {
          preempted = true;
          lastError = { status: 503, message: 'stream_interrupted: candidate node does not match the committed execution profile' };
          break;
        }
      }

      // Claim quota atomically; skip to next candidate on rejection.
      const claim = this.quota.tryConsume(session.id, Date.now());
      if (!claim.ok) {
        attempts.push({ slotId: '', sessionId: session.id, nodeId: node.nodeId, isCanary, outcome: 'failover', errorCode: `quota_${claim.reason}`, detail: claim.reason });
        continue;
      }

      const compileEngine = providerEngine.engine === 'openai_web' ? 'openai_web' : providerEngine.engine === 'anthropic_web' ? 'anthropic_web' : (providerEngine.engine as 'copilot' | 'cloud' | 'local' | 'ptu' | 'mock');
      const compiled = compileRequest(request, { engine: compileEngine as never, defaultMaxOutputTokens: this.config.defaultMaxOutputTokens });
      const slotId = `slot_${session.id.slice(-8)}_${node.nodeId.slice(-6)}`;

      // Confidential routing: seal prompt material to the attested enclave's HPKE key.
      let sealedPrompt: Record<string, unknown> | undefined;
      if (confidential) {
        const att = this.getNodeAttestation(node.nodeId);
        if (!att) {
          attempts.push({ slotId, sessionId: session.id, nodeId: node.nodeId, isCanary, outcome: 'failover', errorCode: 'no_attestation', detail: 'node has no verified attestation' });
          continue;
        }
        const sealed = hpkeSealJson({ messages: compiled.compiled.messages, prompt: compiled.compiled.prompt ?? compiled.promptText }, att.hpkePublicKey, `credz-task:${taskId}`, node.nodeId);
        sealedPrompt = { suite: sealed.suite, enc: sealed.enc, ct: sealed.ct, info: `credz-task:${taskId}`, aad: node.nodeId };
      }

      const payload = buildPayload(route, {
        ...compiled.compiled,
        ...(schemaInfo.schema ? { jsonSchema: schemaInfo.schema as Record<string, unknown> } : {}),
        ...(commitSeen ? { promptTokenIds: committedTokenIds } : {}),
        ...(sealedPrompt ? { sealedPrompt } : {}),
      }, { targetModel: args.model.id, slotId, mode: 'tier2' });

      this.store.run('UPDATE tasks SET status = ?, engine = ?, slot_id = ?, session_id = ?, node_id = ?, started_at = ?, attempts = attempts + 1, route_tier = ? WHERE id = ?', 'running', providerEngine.engine, slotId, session.id, node.nodeId, Date.now(), tierCfg ? 'tier2' : 'direct', taskId);

      const startedAt = Date.now();
      let attemptChunks = '';
      const routeProfile = ((node.hello.capabilities as { profiles?: string[] } | undefined)?.profiles ?? [])[0] ?? null;
      // V2.2 pool selection for Tier-2/direct: pre-first-byte Tier-2 escalations
      // and async batches are preemptable SPOT (pool1); synchronous baseload
      // chat goes to pool2 (>=30% headroom reserved). A post-commit continuation
      // is never preempted by pool isolation because pool1 preemption only applies
      // before the first byte reaches the buyer (commitSeen is false here).
      const tier2Pool: 'pool1' | 'pool2' = !commitSeen && (escalated || args.kind === 'batch') ? 'pool1' : 'pool2';
      const res: TaskStreamResult = await executeOnRoute(route, payload, {
        signal: args.signal,
        pool: tier2Pool,
        onChunk: (text, ids) => {
          if (!commitSeen) {
            initialEngine = providerEngine.engine;
            initialProfileId = routeProfile;
          }
          attemptChunks += text;
          forwardChunk(text, ids);
        },
      });

      if (!res.error) {
        const committedPrefix = commitSeen ? committedText.slice(0, committedText.length - attemptChunks.length) : '';
        const rawText = commitSeen ? committedPrefix + attemptChunks : attemptChunks || res.chunks;
        const usage = normalizeUsage(args.model, compiled, rawText, res.usage);
        // V2.2 TEE execution receipt: when the node runs an enclave sidecar and
        // emits a signed receipt, verify it against the node's attested leaf
        // certificate (signature + freshness + key binding) before trusting the
        // node's usage claim. Invalid receipts are audited; confidential routes
        // reject them outright.
        const receiptOutcome = this.verifyNodeReceipt(node, res.receipt);
        if (receiptOutcome === 'invalid' && confidential) {
          attempts.push({ slotId, sessionId: session.id, nodeId: node.nodeId, isCanary, outcome: 'coroner', errorCode: 'invalid_receipt', detail: 'TEE execution receipt failed verification' });
          lastError = { status: 502, message: 'TEE execution receipt failed verification' };
          if (commitSeen) {
            preempted = true;
            break;
          }
          continue;
        }
        const parsed = finalizeCompletion({
          rawText,
          compiled: compiled.compiled,
          wantsTools,
          wantsJson,
          hitMaxTokens: usage.outputTokens >= (compiled.compiled.maxOutputTokens ?? this.config.defaultMaxOutputTokens) && res.done?.finishReason !== 'stop',
        });
        const totalMs = res.done?.totalMs ?? Date.now() - startedAt;

        if (isCanary && args.canary) {
          const { evaluation } = this.audit.evaluate({ canaryId: args.canary.canaryId, nodeId: node.nodeId, sessionId: session.id, case: args.canary.case, responseText: rawText, usage });
          attempts.push({ slotId, sessionId: session.id, nodeId: node.nodeId, isCanary: true, outcome: evaluation.passed ? 'canary_pass' : 'canary_fail', detail: evaluation.reason });
          if (evaluation.passed) {
            this.store.run('UPDATE canaries SET node_id = ? WHERE id = ?', node.nodeId, args.canary.canaryId);
            this.ledger.recordCanaryTask({ epochId, taskId, stakerWallet: node.wallet as Address, minterWallet: session.minter_wallet as Address, spec: args.model, usage, passed: true });
          }
          return { parsed, usage, route: { sessionId: session.id, nodeId: node.nodeId, engine: providerEngine.engine, slotId }, attempts, tier: 'direct' };
        }

        recordSuccess(route, usage, rawText, {
          ttftMs: res.ttftMs,
          totalMs,
          finishReason: res.done?.finishReason ?? parsed.finishReason,
          routeTier: tierCfg ? 'tier2' : 'direct',
          escalated,
          draftModel,
          confidence: lastConfidence,
        });
        attempts.push({ slotId, sessionId: session.id, nodeId: node.nodeId, isCanary, outcome: 'success', ...(escalated ? { detail: 'escalated_tier2' } : {}) });
        this.ledger.recordTaskEarnings({ epochId, taskId, buyer: args.buyer, minterWallet: session.minter_wallet as Address, stakerWallet: node.wallet as Address, spec: args.model, usage });
        return {
          parsed,
          usage,
          route: { sessionId: session.id, nodeId: node.nodeId, engine: providerEngine.engine, slotId },
          attempts,
          tier: tierCfg ? 'tier2' : 'direct',
          escalated,
          draftModel,
          confidence: lastConfidence,
        };
      }

      // ---- Error path ----
      const err = res.error;
      const providerErrorType = err.providerErrorType ?? 'unknown';
      attempts.push({ slotId, sessionId: session.id, nodeId: node.nodeId, isCanary, outcome: 'coroner', errorCode: err.code, detail: err.message });
      this.logger.warn(`task ${taskId} failed on node ${node.nodeId}/session ${session.id}: ${err.code} (${providerErrorType}) ${err.message}`);

      if (args.signal?.aborted) {
        lastError = { status: 499, message: 'request aborted' };
        break;
      }

      // Commit-boundary handling: if bytes already reached the buyer, only a
      // same-model prefix continuation may take over; otherwise finish cleanly
      // with `upstream_preempted` and charge $0.
      if (commitSeen) {
        if (err.code === 'preempted' || err.code === 'ptu_timeout') {
          this.quota.setCooldown(session.id, Date.now() + 3_000);
        }
        // The node that dropped a committed stream is excluded from continuation:
        // a same-ProfileID retry must go to a DIFFERENT node.
        triedNodes.add(node.nodeId);
        lastError = { status: 503, message: `${err.code}: ${err.message}` };
        continue;
      }

      const accountLevel = providerErrorType === 'rate_limit' || providerErrorType === 'account_deactivated' || providerErrorType === 'auth' || providerErrorType === 'forbidden' || (err.httpStatus !== undefined && [401, 403, 429].includes(err.httpStatus));
      if (accountLevel) {
        const verdict = await this.coroner.probe({ sessionId: session.id, nodeId: node.nodeId, taskId, reason: err.code, hintedStatus: err.httpStatus });
        if (verdict.slashed) triedNodes.add(node.nodeId);
      } else if (err.code === 'timeout' || err.code === 'stream_closed' || err.code === 'network_error' || err.code === 'preempted' || err.code === 'ptu_timeout') {
        this.quota.setCooldown(session.id, Date.now() + 5_000);
      } else if (err.code === 'missing_credentials') {
        this.quota.setExhausted(session.id, 'missing_credentials');
      }

      lastError = { status: err.httpStatus && err.httpStatus >= 400 && err.httpStatus < 500 ? err.httpStatus : 502, message: `${err.code}: ${err.message}` };
    }

    if (commitSeen) {
      // Clean preemption: the buyer keeps the partial prefix, pays $0, and can retry.
      preempted = true;
      this.store.run(
        'UPDATE tasks SET status = ?, finished_at = ?, preempted = 1, committed = 1, error_code = ?, error_message = ?, finish_reason = ?, route_tier = ?, escalated = ?, draft_model = ? WHERE id = ?',
        'preempted', Date.now(), 'upstream_preempted', lastError?.message ?? 'stream preempted', 'upstream_preempted', tierCfg ? 'tier2' : 'direct', escalated ? 1 : 0, draftModel ?? null, taskId,
      );
      if (!isCanary) this.store.audit('stream_preempted', `task ${taskId} preempted after commit: ${lastError?.message}`, { taskId, attempts }, 'warn');
      return {
        parsed: { content: committedText, finishReason: 'stop' },
        usage: { inputTokens: 0, outputTokens: 0 },
        route: null,
        attempts,
        preempted: true,
        preemptReason: lastError?.message ?? 'upstream_preempted',
        tier: tierCfg ? 'tier2' : 'direct',
        escalated,
        draftModel,
      };
    }

    this.store.run('UPDATE tasks SET status = ?, finished_at = ?, error_code = ?, error_message = ?, escalated = ?, draft_model = ? WHERE id = ?', 'failed', Date.now(), lastError ? 'dispatch_failed' : 'no_capacity', lastError?.message ?? 'no route', escalated ? 1 : 0, draftModel ?? null, taskId);
    if (!isCanary) this.store.audit('task_failed', `task ${taskId} failed after ${attempts.length} attempts: ${lastError?.message}`, { taskId, attempts }, 'warn');
    return {
      parsed: { content: null, finishReason: 'stop' },
      usage: { inputTokens: 0, outputTokens: 0 },
      route: null,
      attempts,
      error: lastError ?? { status: 503, message: 'All dispatch attempts exhausted' },
      tier: tierCfg ? 'tier2' : 'direct',
      escalated,
      draftModel,
      confidence: lastConfidence,
    };
  }

  /** Record a TOPLOC audit outcome (sampled logit verification). */
  private recordToplocAudit(a: { taskId: string; nodeId: string; profileId: string | null; sampled: boolean; passed: boolean; maxKl: number | null; reason: string; commitment: unknown; receiptHash?: string | null }): void {
    this.store.run(
      'INSERT INTO toploc_audits (task_id, node_id, profile_id, sampled, passed, max_kl, reason, commitment_json, receipt_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      a.taskId, a.nodeId, a.profileId, a.sampled ? 1 : 0, a.passed ? 1 : 0, a.maxKl, a.reason, a.commitment ? JSON.stringify(a.commitment) : null, a.receiptHash ?? null, Date.now(),
    );
  }

  /**
   * On-chain TOPLOC slash: `CredzClearinghouse.slashWithToplocReceipt` seizes
   * the node wallet's staker bond + escrowed yield when a logit-divergence
   * receipt exceeds the threshold. Best-effort: failures are audited and never
   * block the request path (the local slash already applied).
   */
  private async slashOnChainForToploc(args: { node: ConnectedNode; taskId: string; maxKl: number; reason: string }): Promise<void> {
    const chain = this.config.settlementChain;
    if (!chain?.slashWithToplocReceipt) return;
    if (!Number.isFinite(args.maxKl)) return; // no measured divergence → nothing to attest on-chain
    const wallet = args.node.wallet as Address;
    const receiptHash = toplocSlashReceiptHash({ wallet, taskId: args.taskId, nodeId: args.node.nodeId, maxKl: args.maxKl, reason: args.reason });
    try {
      const res = await chain.slashWithToplocReceipt({ wallet, receiptHash, divergenceKl: args.maxKl });
      this.store.audit('toploc_slash_onchain', `on-chain staker slash submitted for ${wallet} (receipt ${receiptHash.slice(0, 12)}…)`, { wallet, receiptHash, txHash: res.txHash, maxKl: args.maxKl });
    } catch (err) {
      this.store.audit('toploc_slash_onchain_failed', `on-chain staker slash failed for ${wallet}: ${(err as Error).message}`, { wallet, receiptHash, maxKl: args.maxKl }, 'warn');
    }
  }

  /** Inject a canary audit task (asynchronous, fire-and-forget or awaited in tests). */
  async runCanary(args: { model: ModelSpec; seed?: number; category?: CanaryCase['category'] | 'mixed' }): Promise<{ canaryId: string; passed: boolean; route: { sessionId: string; nodeId: string; slotId: string } | null }> {
    const seed = args.seed ?? Math.floor(Math.random() * 2 ** 31);
    const taskId = newId('tsk', 12);
    // placeholder canary record first (taskId binding not strictly required)
    const rec = this.store.get<{ id: string }>('SELECT id FROM canaries WHERE task_id = ?', taskId);
    void rec;
    const c = buildCanary(args.category ?? 'mixed', seed);
    const { canaryId } = this.audit.createCanary({ taskId, seed, category: c.category });
    const res = await this.dispatchTask({
      request: { model: args.model.id, messages: [] },
      model: args.model,
      buyer: this.config.treasuryWallet,
      kind: 'canary',
      taskId,
      canary: { case: c, canaryId },
    });
    const row = this.store.get<{ passed: number | null }>('SELECT passed FROM canaries WHERE id = ?', canaryId);
    const passed = row?.passed === 1;
    return { canaryId, passed, route: res.route ? { sessionId: res.route.sessionId, nodeId: res.route.nodeId, slotId: res.route.slotId } : null };
  }

  /** List connected nodes for dashboards. */
  listNodes(): Array<Record<string, unknown>> {
    const connected = new Map(this.gateway.listNodes().map((n) => [n.nodeId, n]));
    const rows = this.store.all<NodeRow>('SELECT * FROM nodes ORDER BY connected_at DESC');
    return rows.map((r) => {
      const c = connected.get(r.id);
      return {
        ...r,
        engines: safeParseStringArray(r.engines),
        models: safeParseStringArray(r.models),
        online: !!c && !c.session.isClosed,
        inFlight: c?.inFlight ?? 0,
        remoteAddress: c?.remoteAddress,
      };
    });
  }

  /** Whether a node has a currently-valid, pinned TEE attestation. */
  isNodeAttested(nodeId: string): boolean {
    return this.attestations.has(nodeId);
  }

  /** Get a node's verified attestation (HPKE public key + PCRs). */
  getNodeAttestation(nodeId: string): (VerifiedAttestation & { hpkePublicKey: Uint8Array; leafCertDer?: Uint8Array }) | null {
    return this.attestations.get(nodeId) ?? null;
  }

  listAttestations(): Array<{ nodeId: string; moduleId: string; pcrs: Record<string, string>; hpkeKeySha384: string; timestampMs: number; leafSpkiSha384: string }> {
    return Array.from(this.attestations.entries()).map(([nodeId, a]) => ({
      nodeId,
      moduleId: a.moduleId,
      pcrs: a.pcrs,
      hpkeKeySha384: sha256Hex(Buffer.from(a.hpkePublicKey)).slice(0, 32),
      timestampMs: a.timestampMs,
      leafSpkiSha384: a.leafSpkiSha384,
    }));
  }

  /**
   * Verify the TEE attestation carried in a node's hello frame against the
   * pinned Nitro root certificate and expected PCR0 (reproducible build hash).
   * On success the attestation's `user_data` HPKE key becomes the node's
   * confidential-routing key.
   */
  private verifyNodeAttestation(node: ConnectedNode): boolean {
    const tee = (this.config as unknown as { tee?: RouterConfig['tee'] }).tee;
    const b64 = node.hello.capabilities?.attestation;
    if (!tee || !b64) {
      this.attestations.delete(node.nodeId);
      return false;
    }
    try {
      const cborBytes = new Uint8Array(Buffer.from(b64, 'base64url'));
      const verified = verifyNitroAttestation(cborBytes, {
        rootCert: tee.rootCert,
        expectedPcrs: {
          '0': tee.expectedPcr0,
          ...(tee.expectedPcr1 ? { '1': tee.expectedPcr1 } : {}),
          ...(tee.expectedPcr2 ? { '2': tee.expectedPcr2 } : {}),
        },
        ...(tee.maxAgeMs ? { maxTimeSkewMs: tee.maxAgeMs } : {}),
      });
      // Nitro binds the enclave's ephemeral HPKE public key in user_data.
      // If absent (or wrong length) the attestation cannot be used for
      // confidential routing.
      const hpkePublicKey = verified.userData ?? null;
      if (!hpkePublicKey || hpkePublicKey.length !== 32) {
        this.logger.warn(`node ${node.nodeId} attestation has no valid HPKE user_data key`);
        this.attestations.delete(node.nodeId);
        return false;
      }
      // Keep the attested leaf certificate (DER) so enclave-signed execution
      // receipts can be verified against it later (V2.2).
      let leafCertDer: Uint8Array | undefined;
      try {
        leafCertDer = decodeAttestation(cborBytes).payload.certificate;
      } catch {
        /* optional — receipt verification will be unavailable */
      }
      const record: VerifiedAttestation & { hpkePublicKey: Uint8Array; leafCertDer?: Uint8Array } = { ...verified, hpkePublicKey, ...(leafCertDer ? { leafCertDer } : {}) };
      this.attestations.set(node.nodeId, record);
      this.store.audit('node_attested', `node ${node.nodeId} TEE attestation verified (module ${verified.moduleId})`, {
        nodeId: node.nodeId,
        pcrs: verified.pcrs,
        leafSpkiSha384: verified.leafSpkiSha384,
      });
      this.logger.info(`node ${node.nodeId} TEE attestation verified: pcr0=${verified.pcrs['0']?.slice(0, 16)}…`);
      return true;
    } catch (err) {
      this.logger.warn(`node ${node.nodeId} attestation rejected: ${(err as Error).message}`);
      this.store.audit('node_attestation_rejected', `node ${node.nodeId} attestation rejected: ${(err as Error).message}`, { nodeId: node.nodeId }, 'warn');
      this.attestations.delete(node.nodeId);
      return false;
    }
  }

  /**
   * Verify an enclave-signed execution receipt against the node's attested leaf
   * certificate. Returns 'none' when no receipt was sent (non-TEE node),
   * 'valid' when the signature/freshness/key binding verify, 'invalid'
   * otherwise (audited).
   */
  private verifyNodeReceipt(node: ConnectedNode, receipt: unknown): 'none' | 'valid' | 'invalid' {
    if (!receipt || typeof receipt !== 'object') return 'none';
    const att = this.attestations.get(node.nodeId);
    if (!att || !att.leafCertDer) {
      this.store.audit('receipt_unverifiable', `node ${node.nodeId} sent a receipt without a verified attestation`, { nodeId: node.nodeId }, 'warn');
      return 'invalid';
    }
    const signed = receipt as SignedExecutionReceipt;
    if (!signed.body || typeof signed.sig !== 'string') return 'invalid';
    const verdict = verifyExecutionReceipt(signed, att.leafCertDer, { expectedKeyId: att.leafSpkiSha384 });
    if (!verdict.ok) {
      this.store.audit('receipt_invalid', `node ${node.nodeId} receipt rejected: ${verdict.reason ?? 'unknown'}`, { nodeId: node.nodeId, reason: verdict.reason }, 'warn');
      return 'invalid';
    }
    this.store.audit('receipt_verified', `node ${node.nodeId} TEE execution receipt verified`, { nodeId: node.nodeId, upstreamStatus: signed.body.upstreamStatus, taskId: signed.body.taskId });
    return 'valid';
  }

  stats(): Record<string, unknown> {
    const epochId = epochIdAt();
    const jsonSafe = <T>(v: T): T => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x))) as T;
    return {
      epochId,
      settlement: jsonSafe(this.ledger.stats()),
      epoch: jsonSafe(this.ledger.stats(epochId)),
      sessions: {
        total: (this.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM sessions')?.n ?? 0),
        active: (this.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM sessions WHERE status = 'ACTIVE'")?.n ?? 0),
      },
      nodes: {
        connected: this.gateway.listNodes().length,
        total: (this.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM nodes')?.n ?? 0),
      },
      buyers: (this.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM buyers')?.n ?? 0),
      tasks: (this.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM tasks')?.n ?? 0),
      canaries: {
        total: (this.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM canaries')?.n ?? 0),
        passed: (this.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM canaries WHERE passed = 1')?.n ?? 0),
        failed: (this.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM canaries WHERE passed = 0')?.n ?? 0),
      },
      coroner: {
        total: (this.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM coroner_probes')?.n ?? 0),
        banned: (this.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM coroner_probes WHERE verdict = 'BANNED'")?.n ?? 0),
        alive: (this.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM coroner_probes WHERE verdict = 'ALIVE'")?.n ?? 0),
        rateLimit: (this.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM coroner_probes WHERE verdict = 'RATE_LIMIT'")?.n ?? 0),
      },
      slashedNodes: (this.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM nodes WHERE slashed = 1')?.n ?? 0),
      chain: {
        chainId: this.chain.chainId,
        verifyingContract: this.chain.verifyingContract,
        rpcUrl: this.chain.rpcUrl ?? null,
        settlementChainConfigured: !!this.config.settlementChain,
      },
    };
  }

  close(): void {
    void this.gateway.close();
    this.store.close();
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function safeParseStringArray(v: unknown): string[] {
  if (Array.isArray(v)) return v as string[];
  if (typeof v === 'string') {
    try {
      const p = JSON.parse(v);
      return Array.isArray(p) ? (p as string[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function scoreNodeForSession(node: ConnectedNode, sessionId: string): number {
  const hasSlot = (node.hello.slots ?? []).some((s) => s.sessionId === sessionId);
  // Prefer nodes that hold the smallest number of in-flight streams (spread load).
  return (hasSlot ? 100 : 0) - node.inFlight * 3;
}

function resolveModelsForProvider(engine: string): string[] {
  return MODEL_REGISTRY.filter((m) => (m.engines as string[]).includes(engine)).map((m) => m.id);
}

function canaryToRequest(c: CanaryCase, model: ModelSpec): ChatCompletionRequest {
  return {
    model: model.id,
    messages: c.messages,
    temperature: 0,
    stream: true,
    response_format: c.compare === 'number' ? { type: 'json_object' } : { type: 'json_object' },
    max_tokens: 512,
  };
}

function compileResultFromPayload(p: CompiledPayload): CompiledPayload {
  return p;
}

function normalizeUsage(model: ModelSpec, compiled: { promptText: string; compiled: CompiledPayload }, rawText: string, reported: { inputTokens?: number; outputTokens?: number } | null): Usage {
  // Prefer engine-reported usage; otherwise compute from tokenizer.
  const inputTokens = reported && reported.inputTokens && reported.inputTokens > 0 ? reported.inputTokens : countTokens(compiled.promptText);
  const outputTokens = reported && reported.outputTokens && reported.outputTokens > 0 ? reported.outputTokens : countTokens(rawText);
  void model;
  return { inputTokens, outputTokens };
}

export { DEFAULT_CANARY_RATE };
