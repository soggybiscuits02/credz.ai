/**
 * Quota + Session Status manager.
 *
 * Consumer subscriptions have rolling-window request caps (e.g. 40 messages
 * / 5h for ChatGPT Plus, 40 / 5h for Claude Pro) and need human-like pacing
 * between requests. This manager:
 *   - tracks each session's sliding window atomically in SQLite
 *   - enforces `min_jitter_ms` between requests on the same account
 *   - exposes session status transitions: ACTIVE → COOLDOWN → CORONER_PENDING
 *     → EXHAUSTED / ACTIVE (see types.SessionRow.status)
 *   - balances a task across all eligible sessions for a model/engine
 */
import type { SessionRow } from './types.js';
import type { Store } from './store.js';
import type { Logger } from '@credz/shared';

export type SessionStatus = 'ACTIVE' | 'COOLDOWN' | 'CORONER_PENDING' | 'EXHAUSTED' | 'DISABLED';

export interface SessionCandidate {
  session: SessionRow;
  slotId: string;
  nodeId: string;
  engine: string;
  models: string[];
  score: number;
}

export interface ClaimResult {
  ok: true;
  session: SessionRow;
  windowRemaining: number;
  windowResetAtMs: number;
}

export interface ClaimRejection {
  ok: false;
  reason: 'not_found' | 'not_active' | 'cooldown' | 'jitter' | 'quota_exhausted' | 'no_models';
}

export class QuotaManager {
  constructor(
    private readonly store: Store,
    private readonly logger: Logger,
  ) {}

  /** Effective status accounting for time-bounded COOLDOWN. */
  effectiveStatus(session: SessionRow, now = Date.now()): SessionStatus {
    const status = session.status as SessionStatus;
    if ((status === 'COOLDOWN' || status === 'CORONER_PENDING') && session.status_until !== null && session.status_until <= now) {
      return 'ACTIVE';
    }
    return status;
  }

  /** Record a request against the session's rolling window (atomic check+increment). */
  tryConsume(sessionId: string, now = Date.now()): ClaimResult | ClaimRejection {
    return this.store.tx(() => {
      const s = this.store.get<SessionRow>('SELECT * FROM sessions WHERE id = ?', sessionId);
      if (!s) return { ok: false, reason: 'not_found' } as ClaimRejection;
      const status = this.effectiveStatus(s, now);
      if (status === 'COOLDOWN') return { ok: false, reason: 'cooldown' } as ClaimRejection;
      if (status !== 'ACTIVE') return { ok: false, reason: 'not_active' } as ClaimRejection;
      if (s.last_request_at !== null && s.min_jitter_ms > 0 && now - s.last_request_at < s.min_jitter_ms) {
        return { ok: false, reason: 'jitter' } as ClaimRejection;
      }
      const windowMs = s.quota_window_seconds * 1000;
      let windowStart = s.window_start;
      let windowCount = s.window_count;
      if (now - windowStart >= windowMs) {
        windowStart = now;
        windowCount = 0;
      }
      if (windowCount >= s.quota_requests) {
        return { ok: false, reason: 'quota_exhausted' } as ClaimRejection;
      }
      windowCount += 1;
      this.store.run(
        'UPDATE sessions SET window_start = ?, window_count = ?, last_request_at = ?, updated_at = ? WHERE id = ?',
        windowStart,
        windowCount,
        now,
        now,
        sessionId,
      );
      const updated: SessionRow = {
        ...s,
        status: 'ACTIVE',
        status_until: null,
        window_start: windowStart,
        window_count: windowCount,
        last_request_at: now,
        updated_at: now,
      };
      return {
        ok: true,
        session: updated,
        windowRemaining: Math.max(0, s.quota_requests - windowCount),
        windowResetAtMs: windowStart + windowMs,
      } as ClaimResult;
    });
  }

  /** Set COOLDOWN until `untilMs` (after a 429). */
  setCooldown(sessionId: string, untilMs: number): void {
    const now = Date.now();
    this.store.run('UPDATE sessions SET status = ?, status_until = ?, updated_at = ? WHERE id = ?', 'COOLDOWN', untilMs, now, sessionId);
  }

  /** Mark CORONER_PENDING (paused, awaiting a diagnostic probe). */
  setCoronerPending(sessionId: string): void {
    this.store.run('UPDATE sessions SET status = ?, status_until = NULL, updated_at = ? WHERE id = ?', 'CORONER_PENDING', Date.now(), sessionId);
  }

  /** Mark EXHAUSTED (account deactivated/retired) — never routed again. */
  setExhausted(sessionId: string, note?: string): void {
    this.store.run(
      'UPDATE sessions SET status = ?, status_until = NULL, note = COALESCE(?, note), updated_at = ? WHERE id = ?',
      'EXHAUSTED',
      note ?? null,
      Date.now(),
      sessionId,
    );
  }

  setDisabled(sessionId: string, note?: string): void {
    this.store.run('UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?', 'DISABLED', Date.now(), sessionId);
    if (note) this.store.run('UPDATE sessions SET note = ? WHERE id = ?', note, sessionId);
  }

  reactivate(sessionId: string): void {
    this.store.run('UPDATE sessions SET status = ?, status_until = NULL, updated_at = ? WHERE id = ?', 'ACTIVE', Date.now(), sessionId);
  }

  bumpTrust(sessionId: string, delta: number): void {
    this.store.run(
      'UPDATE sessions SET trust_score = MIN(1.5, MAX(0.0, trust_score + ?)), updated_at = ? WHERE id = ?',
      delta,
      Date.now(),
      sessionId,
    );
  }

  addUsage(sessionId: string, outputTokens: number): void {
    this.store.run(
      'UPDATE sessions SET total_requests = total_requests + 1, total_output_tokens = total_output_tokens + ?, updated_at = ? WHERE id = ?',
      outputTokens,
      Date.now(),
      sessionId,
    );
  }

  /** Find eligible sessions for a model & engine, ordered by least-recently-used + trust. */
  findEligible(args: { model: string; engine?: string; now?: number; limit?: number }): SessionRow[] {
    const now = args.now ?? Date.now();
    const rows = this.store.all<SessionRow>(
      `SELECT * FROM sessions WHERE status IN ('ACTIVE', 'COOLDOWN', 'CORONER_PENDING') ORDER BY COALESCE(last_request_at, 0) ASC`,
    );
    const out: SessionRow[] = [];
    for (const s of rows) {
      if (args.engine && s.engine !== args.engine) continue;
      const status = this.effectiveStatus(s, now);
      if (status !== 'ACTIVE') continue;
      let models: string[] = [];
      try {
        models = JSON.parse(s.models) as string[];
      } catch {
        models = [];
      }
      if (!models.includes(args.model) && !models.includes('*')) continue;
      const windowMs = s.quota_window_seconds * 1000;
      const effectiveCount = now - s.window_start >= windowMs ? 0 : s.window_count;
      if (effectiveCount >= s.quota_requests) continue;
      if (s.last_request_at !== null && s.min_jitter_ms > 0 && now - s.last_request_at < s.min_jitter_ms) continue;
      out.push(s);
    }
    // Prefer sessions with more remaining window and higher trust.
    const score = (s: SessionRow): number => {
      const windowMs = s.quota_window_seconds * 1000;
      const count = now - s.window_start >= windowMs ? 0 : s.window_count;
      const remaining = Math.max(0, s.quota_requests - count);
      const recency = s.last_request_at ? (now - s.last_request_at) / 1000_000 : 1000;
      return remaining * 10 + s.trust_score * 5 + Math.min(recency, 1000) * 0.01;
    };
    out.sort((a, b) => score(b) - score(a));
    return args.limit ? out.slice(0, args.limit) : out;
  }

  /** Reset all session windows (admin/dev helper). */
  resetAllWindows(): void {
    this.store.run('UPDATE sessions SET status = ?, status_until = NULL, window_start = 0, window_count = 0, last_request_at = NULL, updated_at = ?', 'ACTIVE', Date.now());
  }
}
