/**
 * AuditEngine — canary honeypot evaluation and node/session accountability.
 *
 * Canary tasks are compiled like buyer tasks and dispatched down the same
 * tunnel streams; the node cannot distinguish them. When the response comes
 * back:
 *   - pass → trust bump, canary task paid out of the audit reserve
 *   - fail → the node is slashed (unpaid epoch staker earnings zeroed),
 *            disconnected, and the session's nullifier is queued for burning
 *
 * The engine also owns the slash ledger adjustment so the staker's payable
 * balance is reduced atomically.
 */
import type { Address } from 'viem';
import {
  buildCanary,
  evaluateCanary,
  type CanaryCase,
  type CanaryEvaluation,
  type Logger,
  type Usage,
} from '@credz/shared';
import type { Store } from './store.js';
import type { Ledger } from './ledger.js';
import type { QuotaManager } from './quota.js';
import type { ResolvedRouterConfig, NodeRow, SessionRow } from './types.js';
import type { TunnelGateway } from './gateway.js';
import { newId } from '@credz/shared';

export interface CanaryRecord {
  id: string;
  taskId: string;
  category: string;
  seed: number;
  slotId: string | null;
  sessionId: string | null;
  nodeId: string | null;
  expected: unknown;
  responseText: string | null;
  passed: boolean | null;
  similarity: number | null;
  reason: string | null;
  createdAt: number;
  evaluatedAt: number | null;
}

export class AuditEngine {
  constructor(
    private readonly store: Store,
    private readonly ledger: Ledger,
    private readonly quota: QuotaManager,
    private readonly gateway: TunnelGateway,
    private readonly config: ResolvedRouterConfig,
    private readonly logger: Logger,
  ) {}

  /** Insert a canary record (pending evaluation) and return the record id + case. */
  createCanary(args: { taskId: string; seed: number; slotId?: string; sessionId?: string; nodeId?: string; category?: CanaryCase['category'] | 'mixed' }): { canaryId: string; case: CanaryCase } {
    const c = buildCanary(args.category ?? 'mixed', args.seed);
    const id = newId('can', 10);
    this.store.run(
      'INSERT INTO canaries (id, task_id, category, seed, slot_id, session_id, node_id, expected_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      args.taskId,
      c.category,
      c.seed,
      args.slotId ?? null,
      args.sessionId ?? null,
      args.nodeId ?? null,
      JSON.stringify(c.expected),
      Date.now(),
    );
    return { canaryId: id, case: c };
  }

  /** Evaluate a response, persist the outcome, and apply incentives/penalties. */
  evaluate(args: {
    canaryId: string;
    nodeId: string;
    sessionId: string | null;
    case: CanaryCase;
    responseText: string;
    usage: Usage;
  }): { evaluation: CanaryEvaluation; slashed: boolean } {
    const ev = evaluateCanary(args.case, args.responseText);
    const now = Date.now();
    this.store.run(
      'UPDATE canaries SET response_text = ?, passed = ?, similarity = ?, reason = ?, evaluated_at = ? WHERE id = ?',
      args.responseText.slice(0, 8000),
      ev.passed ? 1 : 0,
      ev.similarity,
      ev.reason,
      now,
      args.canaryId,
    );

    if (ev.passed) {
      this.quota.bumpTrust(args.sessionId ?? '', 0.02);
      this.bumpNodeTrust(args.nodeId, 0.05);
      this.store.audit('canary_pass', `canary ${args.case.id} passed on node ${args.nodeId}`, { similarity: ev.similarity });
      return { evaluation: ev, slashed: false };
    }

    // Failure: slash node, disconnect, queue nullifier burn.
    const slashed = this.slashNode({ nodeId: args.nodeId, reason: `canary_failed:${args.case.id}`, sessionId: args.sessionId ?? undefined });
    this.store.audit(
      'canary_fail',
      `canary ${args.case.id} FAILED on node ${args.nodeId} (similarity ${ev.similarity.toFixed(3)})`,
      { mismatches: ev.mismatches.slice(0, 10), reason: ev.reason },
      'error',
    );
    return { evaluation: ev, slashed };
  }

  private bumpNodeTrust(nodeId: string, delta: number): void {
    this.store.run('UPDATE nodes SET trust_score = MIN(1.5, MAX(0, trust_score + ?)) WHERE id = ?', delta, nodeId);
  }

  /**
   * Slash a node: zero out its unpaid epoch staker earnings by writing a
   * negative 'slash' ledger entry, mark node slashed and disconnect it.
   * Also queues the offending session nullifier for on-chain burn.
   */
  slashNode(args: { nodeId: string; reason: string; sessionId?: string; epochId?: number }): boolean {
    const node = this.store.get<NodeRow>('SELECT * FROM nodes WHERE id = ?', args.nodeId);
    if (!node) return false;
    const wallet = node.wallet.toLowerCase();
    const now = Date.now();
    const epochId = args.epochId ?? Math.floor(now / 1000 / 86_400);
    const unpaid = this.store.get<{ total: number }>(
      "SELECT COALESCE(SUM(amount_micro), 0) AS total FROM ledger WHERE wallet = ? AND role = 'staker' AND epoch_id = ? AND kind = 'earn' AND settled = 0",
      wallet,
      epochId,
    );
    const amount = Number(unpaid?.total ?? 0);
    this.store.tx(() => {
      if (amount > 0) {
        this.store.run(
          "INSERT INTO ledger (epoch_id, task_id, kind, wallet, role, amount_micro, created_at, settled) VALUES (?, NULL, 'slash', ?, 'staker', ?, ?, 0)",
          epochId,
          wallet,
          -amount,
          now,
        );
      }
      this.store.run('UPDATE nodes SET slashed = 1, trust_score = 0, connected = 0 WHERE id = ?', args.nodeId);
      if (args.sessionId) {
        this.quota.setExhausted(args.sessionId, `slashed:${args.reason}`);
      }
      this.store.audit('slash', `node ${args.nodeId} slashed ${amount} micro-USDC: ${args.reason}`, { wallet, amount, reason: args.reason }, 'error');
    });
    // Disconnect the node and burn nullifier
    const connected = this.gateway.getNode(args.nodeId);
    if (connected) {
      try {
        connected.session.close();
      } catch {
        /* ignore */
      }
    }
    if (args.sessionId) {
      const session = this.store.get<SessionRow>('SELECT * FROM sessions WHERE id = ?', args.sessionId);
      if (session) this.queueNullifierBurn(session.nullifier, `slashed_node:${args.nodeId}`, session.id, session.provider);
    }
    return true;
  }

  /** Queue a session nullifier for permanent on-chain burn at next settlement. */
  queueNullifierBurn(nullifier: string, reason: string, sessionId: string, provider: string): void {
    const existing = this.store.get<{ nullifier: string }>('SELECT nullifier FROM nullifiers WHERE nullifier = ?', nullifier);
    if (existing) {
      this.store.run('UPDATE nullifiers SET burned = 1, burned_reason = ? WHERE nullifier = ?', reason, nullifier);
    } else {
      this.store.run(
        'INSERT INTO nullifiers (nullifier, session_id, provider, provider_user_id, minter_wallet, burned, burned_reason, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
        nullifier,
        sessionId,
        provider,
        null,
        null,
        reason,
        Date.now(),
      );
    }
  }

  listCanaries(limit = 100): Array<Record<string, unknown>> {
    const rows = this.store.all('SELECT * FROM canaries ORDER BY created_at DESC LIMIT ?', limit);
    return rows.map((r) => ({ ...r, expected: JSON.parse(String((r as { expected_json: string }).expected_json)) }));
  }
}
