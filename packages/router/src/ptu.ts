/**
 * PTU lease broker — pull-only enterprise capacity connector (V2.1).
 *
 * Enterprise customers with idle Provisioned Throughput Units (Azure OpenAI
 * PTU / Bedrock provisioned throughput / self-hosted vLLM clusters) run a
 * small *sidecar* connector inside their VPC. The connector only makes
 * OUTBOUND requests: it long-polls this broker for work and posts results
 * back. The enterprise API key never leaves the VPC — the broker never sees
 * network access into the customer network.
 *
 * The sidecar reports its current PTU utilization on every poll. If local
 * utilization is >= 50% the broker MUST NOT hand out spot work, and any work
 * already leased is preempted (the sidecar returns the 499/503 preemption
 * marker and the router fails over / re-queues).
 */
import { newId } from '@credz/shared';
import type { Store } from './store.js';

/**
 * V2.2 two-pool SLA isolation.
 *
 *   Pool 1 (`spot`)  — volatile spot PTU capacity. Carries async batch jobs
 *                      (`/v1/batches`) and pre-first-byte Tier-2 escalations.
 *                      Preemptable at any time when the enterprise tenant's
 *                      utilization crosses the threshold; preempted work is
 *                      re-routed to Pool 2 in <5ms (no retokenization needed
 *                      because nothing has been committed to the buyer yet).
 *   Pool 2 (`baseload`) — dedicated baseload PTU capacity for synchronous
 *                      `/v1/chat/completions` and overflow. The broker keeps a
 *                      >=30% headroom reserve so sync traffic is never starved
 *                      by spot work; pool-2 leases are only handed out while
 *                      in-flight baseload leases stay at or below 70% of
 *                      `maxConcurrent`.
 */
export type PtuPool = 'pool1' | 'pool2';
export type PtuSlaClass = 'spot' | 'baseload';

export interface PtuLease {
  leaseId: string;
  model: string;
  prompt: Record<string, unknown>;
  status: 'queued' | 'leased' | 'completed' | 'failed' | 'preempted' | 'expired';
  createdAt: number;
  expiresAt: number;
  /** Which SLA pool the lease belongs to (V2.2). */
  pool?: PtuPool;
  /** 'spot' for pool1, 'baseload' for pool2. */
  slaClass?: PtuSlaClass;
  result?: PtuLeaseResult | null;
  error?: string | null;
}

export interface PtuLeaseLogprobToken {
  token: string;
  logprob: number;
  top_logprobs?: Array<{ token: string; logprob: number }>;
}

export interface PtuLeaseResult {
  text: string;
  usage?: { inputTokens?: number; outputTokens?: number };
  finishReason?: string;
  /** HTTP status returned by the in-VPC upstream (used for status receipts). */
  upstreamStatus?: number;
  /** Per-token logprobs when the lease requested confidence scoring (cascade). */
  logprobs?: PtuLeaseLogprobToken[];
}

export interface PtuConnectorInfo {
  connectorId: string;
  nodeId: string;
  /** Utilization 0..1 reported on the last poll. */
  utilization: number;
  lastPollAt: number;
  inFlight: number;
  maxConcurrent: number;
  models: string[];
}

interface LeaseRow {
  lease_id: string;
  node_id: string | null;
  session_id: string | null;
  model: string;
  prompt_json: string;
  status: string;
  created_at: number;
  leased_at: number | null;
  expires_at: number;
  result_json: string | null;
  error: string | null;
  pool?: string | null;
  sla_class?: string | null;
}

export interface PtuConfig {
  /** Utilization at/above which the sidecar must be preempted (0.5 per spec). */
  preemptUtilizationThreshold: number;
  /** Lease TTL before the broker re-queues work. */
  leaseTtlMs: number;
  /** Maximum queue age before a lease expires. */
  maxAgeMs: number;
  /** Max wait for long-polling (ms). */
  longPollMs: number;
  /**
   * V2.2 Pool 2 (baseload) headroom reserve: baseload leases are only handed
   * out while in-flight baseload leases stay at or below
   * `floor(maxConcurrent * (1 - baseloadHeadroomReserve))`, keeping >= 30% of
   * the sidecar's concurrency free for sync `/v1/chat/completions` bursts.
   */
  baseloadHeadroomReserve: number;
  /** Max number of concurrent spot (pool1) leases per sidecar; spot always yields to baseload. */
  spotMaxConcurrent: number;
}

export const DEFAULT_PTU_CONFIG: PtuConfig = {
  preemptUtilizationThreshold: 0.5,
  leaseTtlMs: 60_000,
  maxAgeMs: 120_000,
  longPollMs: 25_000,
  baseloadHeadroomReserve: 0.3,
  spotMaxConcurrent: 8,
};

/**
 * The pull-only lease broker. The sidecar calls `poll()` (long-poll) to
 * receive work when it has headroom; the router calls `submit()` and waits
 * for `result` via `waitForLeaseResult()`.
 */
export class PtuLeaseBroker {
  private readonly connectors = new Map<string, PtuConnectorInfo>();
  private readonly waiters = new Map<string, Array<(r: PtuLeaseResult | null) => void>>();
  private readonly config: PtuConfig;

  constructor(
    private readonly store: Store,
    config: Partial<PtuConfig> = {},
  ) {
    this.config = { ...DEFAULT_PTU_CONFIG, ...config };
  }

  /** Register or refresh a sidecar connector heartbeat. */
  heartbeat(nodeId: string, info: { utilization: number; inFlight: number; maxConcurrent: number; models: string[] }): PtuConnectorInfo {
    const existing = this.connectors.get(nodeId);
    const connector: PtuConnectorInfo = {
      connectorId: existing?.connectorId ?? newId('ptu', 8),
      nodeId,
      utilization: Math.max(0, Math.min(1, info.utilization)),
      lastPollAt: Date.now(),
      inFlight: info.inFlight,
      maxConcurrent: Math.max(1, info.maxConcurrent),
      models: info.models,
    };
    this.connectors.set(nodeId, connector);
    return connector;
  }

  getConnector(nodeId: string): PtuConnectorInfo | null {
    return this.connectors.get(nodeId) ?? null;
  }

  listConnectors(): PtuConnectorInfo[] {
    return Array.from(this.connectors.values());
  }

  /** Whether the sidecar has headroom for spot work right now. */
  hasHeadroom(nodeId: string): boolean {
    const c = this.connectors.get(nodeId);
    if (!c) return false;
    if (c.utilization >= this.config.preemptUtilizationThreshold) return false;
    return c.inFlight < c.maxConcurrent;
  }

  canServeModel(nodeId: string, model: string): boolean {
    const c = this.connectors.get(nodeId);
    if (!c) return false;
    return c.models.length === 0 || c.models.includes(model) || c.models.includes('*');
  }

  /**
   * Enqueue a leased task for a PTU sidecar to pull.
   *
   * `pool` defaults to `pool2` (baseload, sync chat); callers submitting
   * preemptable work (async batches, pre-first-byte Tier-2 escalations) pass
   * `pool: 'pool1'` (spot) so the sidecar can be preempted without violating
   * the synchronous SLA.
   */
  submit(args: { nodeId: string; model: string; prompt: Record<string, unknown>; sessionId?: string; pool?: PtuPool; slaClass?: PtuSlaClass }): PtuLease {
    const leaseId = newId('lease', 12);
    const now = Date.now();
    const pool: PtuPool = args.pool ?? 'pool2';
    const slaClass: PtuSlaClass = args.slaClass ?? (pool === 'pool1' ? 'spot' : 'baseload');
    this.store.run(
      'INSERT INTO ptu_leases (lease_id, node_id, session_id, model, prompt_json, status, created_at, expires_at, pool, sla_class) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      leaseId, args.nodeId, args.sessionId ?? null, args.model, JSON.stringify(args.prompt), 'queued', now, now + this.config.maxAgeMs, pool, slaClass,
    );
    return { leaseId, model: args.model, prompt: args.prompt, status: 'queued', createdAt: now, expiresAt: now + this.config.maxAgeMs, pool, slaClass };
  }

  /**
   * Sidecar long-poll: returns the oldest queued lease for this node if the
   * sidecar reports headroom, otherwise an empty response. When utilization
   * crosses the threshold the broker returns `{ preempt: true }` telling the
   * sidecar to abort any in-flight spot lease (local preemption).
   */
  poll(nodeId: string, info: { utilization: number; inFlight: number; maxConcurrent: number; models: string[] }): { lease: PtuLease | null; preempt: boolean; pollAfterMs: number } {
    const connector = this.heartbeat(nodeId, info);
    const now = Date.now();
    // Expire stale leases first.
    this.store.run(
      "UPDATE ptu_leases SET status = 'expired' WHERE status = 'leased' AND expires_at < ?",
      now,
    );
    if (connector.utilization >= this.config.preemptUtilizationThreshold) {
      // V2.2 SLA isolation: only POOL 1 (spot) leases are preempted when the
      // enterprise tenant's own utilization crosses the threshold. Pool 2
      // (baseload, sync chat) leases are protected by the SLA and left alone;
      // the sidecar stops pulling new work (`preempt: true`) until util drops.
      const inFlight = this.store.all<LeaseRow>(
        "SELECT * FROM ptu_leases WHERE node_id = ? AND status = 'leased' AND pool = 'pool1'",
        nodeId,
      );
      for (const row of inFlight) {
        this.store.run("UPDATE ptu_leases SET status = 'preempted', error = 'ptu_utilization_threshold' WHERE lease_id = ?", row.lease_id);
        this.resolveWaiters(row.lease_id, null);
      }
      return { lease: null, preempt: true, pollAfterMs: 1_000 };
    }
    if (connector.inFlight >= connector.maxConcurrent) {
      return { lease: null, preempt: false, pollAfterMs: 500 };
    }

    // ---- V2.2 two-pool SLA isolation -------------------------------------
    // In-flight leases per pool for this sidecar.
    const inFlightRows = this.store.all<LeaseRow>(
      "SELECT * FROM ptu_leases WHERE node_id = ? AND status = 'leased'",
      nodeId,
    );
    const inFlightBasload = inFlightRows.filter((r) => (r.pool ?? 'pool2') === 'pool2').length;
    const inFlightSpot = inFlightRows.filter((r) => r.pool === 'pool1').length;
    // Pool 2 (baseload) must keep >=30% headroom for sync chat bursts.
    const baseloadCap = Math.max(1, Math.floor(connector.maxConcurrent * (1 - this.config.baseloadHeadroomReserve)));

    // 1) Baseload (pool2) work ALWAYS wins the next lease slot.
    let row: LeaseRow | undefined;
    if (inFlightBasload < baseloadCap) {
      row = this.store.get<LeaseRow>(
        "SELECT * FROM ptu_leases WHERE status = 'queued' AND node_id = ? AND expires_at >= ? AND (pool IS NULL OR pool = 'pool2') ORDER BY created_at ASC LIMIT 1",
        nodeId,
        now,
      );
    }
    // 2) Spot (pool1) work is handed out only with leftover capacity beyond the
    //    baseload headroom reserve, and never more than `spotMaxConcurrent`.
    if (!row) {
      const canTakeSpot =
        inFlightSpot < this.config.spotMaxConcurrent &&
        inFlightBasload + inFlightSpot < baseloadCap &&
        connector.inFlight < connector.maxConcurrent;
      if (canTakeSpot) {
        row = this.store.get<LeaseRow>(
          "SELECT * FROM ptu_leases WHERE status = 'queued' AND node_id = ? AND expires_at >= ? AND pool = 'pool1' ORDER BY created_at ASC LIMIT 1",
          nodeId,
          now,
        );
      }
    }
    if (!row) return { lease: null, preempt: false, pollAfterMs: 250 };
    const expiresAt = now + this.config.leaseTtlMs;
    this.store.run("UPDATE ptu_leases SET status = 'leased', leased_at = ?, expires_at = ? WHERE lease_id = ?", now, expiresAt, row.lease_id);
    let prompt: Record<string, unknown> = {};
    try {
      prompt = JSON.parse(row.prompt_json) as Record<string, unknown>;
    } catch {
      /* ignore */
    }
    const pool: PtuPool = (row.pool as PtuPool | null) ?? 'pool2';
    const slaClass: PtuSlaClass = (row.sla_class as PtuSlaClass | null) ?? (pool === 'pool1' ? 'spot' : 'baseload');
    return {
      lease: { leaseId: row.lease_id, model: row.model, prompt, status: 'leased', createdAt: row.created_at, expiresAt, pool, slaClass },
      preempt: false,
      pollAfterMs: 0,
    };
  }

  /** Sidecar posts the lease result (or preemption marker). */
  complete(leaseId: string, result: PtuLeaseResult | null, opts: { preempted?: boolean; error?: string } = {}): boolean {
    const row = this.store.get<LeaseRow>('SELECT * FROM ptu_leases WHERE lease_id = ?', leaseId);
    if (!row) return false;
    if (row.status === 'preempted' || row.status === 'expired') {
      this.resolveWaiters(leaseId, null);
      return false;
    }
    if (opts.preempted) {
      this.store.run("UPDATE ptu_leases SET status = 'preempted', error = ? WHERE lease_id = ?", opts.error ?? 'preempted', leaseId);
      this.resolveWaiters(leaseId, null);
      return true;
    }
    if (opts.error || !result) {
      this.store.run("UPDATE ptu_leases SET status = 'failed', error = ? WHERE lease_id = ?", opts.error ?? 'failed', leaseId);
      this.resolveWaiters(leaseId, null);
      return true;
    }
    this.store.run("UPDATE ptu_leases SET status = 'completed', result_json = ? WHERE lease_id = ?", JSON.stringify(result), leaseId);
    this.resolveWaiters(leaseId, result);
    return true;
  }

  private resolveWaiters(leaseId: string, result: PtuLeaseResult | null): void {
    const list = this.waiters.get(leaseId);
    if (!list) return;
    this.waiters.delete(leaseId);
    for (const fn of list) fn(result);
  }

  /** Router waits for a lease result (resolves null on timeout/preemption). */
  waitForLeaseResult(leaseId: string, timeoutMs: number, signal?: AbortSignal): Promise<PtuLeaseResult | null> {
    const row = this.store.get<LeaseRow>('SELECT * FROM ptu_leases WHERE lease_id = ?', leaseId);
    if (!row) return Promise.resolve(null);
    if (row.status === 'completed' && row.result_json) {
      try {
        return Promise.resolve(JSON.parse(row.result_json) as PtuLeaseResult);
      } catch {
        return Promise.resolve(null);
      }
    }
    if (row.status === 'failed' || row.status === 'preempted' || row.status === 'expired') return Promise.resolve(null);
    return new Promise<PtuLeaseResult | null>((resolve) => {
      let settled = false;
      const done = (r: PtuLeaseResult | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(r);
      };
      const timer = setTimeout(() => done(null), timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      const onAbort = () => done(null);
      signal?.addEventListener('abort', onAbort, { once: true });
      const list = this.waiters.get(leaseId) ?? [];
      list.push(done);
      this.waiters.set(leaseId, list);
      // Re-check DB in case completion happened between the read and the push.
      const fresh = this.store.get<LeaseRow>('SELECT * FROM ptu_leases WHERE lease_id = ?', leaseId);
      if (fresh && fresh.status === 'completed' && fresh.result_json) {
        try {
          done(JSON.parse(fresh.result_json) as PtuLeaseResult);
        } catch {
          done(null);
        }
      } else if (fresh && fresh.status !== 'leased' && fresh.status !== 'queued') {
        done(null);
      }
    });
  }

  /** Poll-friendly view for diagnostics. */
  stats(): {
    queued: number;
    leased: number;
    completed: number;
    preempted: number;
    connectors: number;
    pools: { pool1Queued: number; pool1Leased: number; pool2Queued: number; pool2Leased: number };
  } {
    const count = (status: string): number => this.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM ptu_leases WHERE status = ?', status)?.n ?? 0;
    const poolCount = (pool: string, status: string): number =>
      this.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM ptu_leases WHERE pool = ? AND status = ?', pool, status)?.n ?? 0;
    return {
      queued: count('queued'),
      leased: count('leased'),
      completed: count('completed'),
      preempted: count('preempted'),
      connectors: this.connectors.size,
      pools: {
        pool1Queued: poolCount('pool1', 'queued'),
        pool1Leased: poolCount('pool1', 'leased'),
        pool2Queued: poolCount('pool2', 'queued'),
        pool2Leased: poolCount('pool2', 'leased'),
      },
    };
  }
}
