/**
 * Coroner Probe — fault vs. fraud isolation.
 *
 * When a node reports an upstream error (401/403/429/timeout), the router
 * pauses the session (CORONER_PENDING) and re-tests the credentials directly
 * from a trusted edge (the Coroner Worker) using the same session vault:
 *
 *   Verdict BAN       — provider says account_deactivated (401/403/429 w/ ban)
 *                        → session EXHAUSTED, nobody slashed, accrued yield kept.
 *   Verdict RATE_LIMIT— provider says 429 / retry-after
 *                        → session COOLDOWN until retryAfter, nobody slashed.
 *   Verdict ALIVE     — the credentials still work (HTTP 200)
 *                        → the node lied/dropped the task → SLASH the node.
 *
 * The probe is a single lightweight account-status call per provider
 * (never a full completion), so it is cheap and safe.
 */
import {
  newId,
  type Logger,
} from '@credz/shared';
import type { Store } from './store.js';
import type { QuotaManager } from './quota.js';
import type { SessionVault, SessionCredentials } from './vault.js';
import type { ResolvedRouterConfig, SessionRow, ProviderEndpoints } from './types.js';
import type { AuditEngine } from './audit.js';

export type CoronerVerdict = 'ALIVE' | 'RATE_LIMIT' | 'BANNED' | 'UNKNOWN';

export interface CoronerOutcome {
  probeId: string;
  sessionId: string;
  nodeId: string | null;
  verdict: CoronerVerdict;
  httpStatus: number | null;
  providerErrorType: string | null;
  detail: string;
  slashed: boolean;
  action: 'REACTIVATED' | 'COOLDOWN' | 'EXHAUSTED' | 'NO_ACTION';
}

interface ProbeResponse {
  status: number;
  bodyText: string;
  retryAfterMs?: number;
}

export class Coroner {
  constructor(
    private readonly store: Store,
    private readonly quota: QuotaManager,
    private readonly vault: SessionVault,
    private readonly audit: AuditEngine,
    private readonly config: ResolvedRouterConfig,
    private readonly endpoints: ProviderEndpoints,
    private readonly logger: Logger,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** Run a diagnostic probe for a session with fresh credentials. */
  async probe(args: { sessionId: string; nodeId?: string; taskId?: string; reason: string; hintedStatus?: number }): Promise<CoronerOutcome> {
    const session = this.store.get<SessionRow>('SELECT * FROM sessions WHERE id = ?', args.sessionId);
    const probeId = newId('cor', 10);
    if (!session) {
      return { probeId, sessionId: args.sessionId, nodeId: args.nodeId ?? null, verdict: 'UNKNOWN', httpStatus: null, providerErrorType: null, detail: 'session not found', slashed: false, action: 'NO_ACTION' };
    }
    this.quota.setCoronerPending(args.sessionId);

    let creds: SessionCredentials;
    try {
      creds = this.vault.open(session.credentials_sealed, `session:${session.id}`);
    } catch (err) {
      const detail = `vault decrypt failed: ${(err as Error).message}`;
      this.recordProbe(probeId, args, session, 'UNKNOWN', null, null, detail);
      this.quota.setExhausted(session.id, 'vault_error');
      return { probeId, sessionId: session.id, nodeId: args.nodeId ?? null, verdict: 'UNKNOWN', httpStatus: null, providerErrorType: null, detail, slashed: false, action: 'EXHAUSTED' };
    }

    let probe: ProbeResponse;
    try {
      probe = await this.callStatusEndpoint(session.provider, creds);
    } catch (err) {
      // Network failure reaching the provider: cannot conclude fraud. Keep session pending & fail safe.
      const detail = `probe network error: ${(err as Error).message}`;
      this.recordProbe(probeId, args, session, 'UNKNOWN', null, null, detail);
      this.quota.setCooldown(session.id, Date.now() + 60_000);
      return { probeId, sessionId: session.id, nodeId: args.nodeId ?? null, verdict: 'UNKNOWN', httpStatus: null, providerErrorType: 'timeout', detail, slashed: false, action: 'COOLDOWN' };
    }

    // Interpret the status endpoint response.
    let verdict: CoronerVerdict = 'UNKNOWN';
    let providerErrorType: string | null = null;
    let detail = `status=${probe.status}`;
    let retryAfterMs: number | undefined = probe.retryAfterMs;

    if (probe.status >= 200 && probe.status < 300) {
      verdict = 'ALIVE';
      detail = 'credentials valid — probe succeeded';
    } else if (probe.status === 429) {
      verdict = 'RATE_LIMIT';
      providerErrorType = 'rate_limit';
      detail = 'provider reports rate limit';
    } else if (probe.status === 401 || probe.status === 403) {
      const parsed = this.classify(probe.status, probe.bodyText);
      providerErrorType = parsed;
      if (parsed === 'rate_limit') {
        verdict = 'RATE_LIMIT';
        detail = 'provider reports rate limit via 401/403 body';
      } else if (parsed === 'account_deactivated' || parsed === 'auth' || parsed === 'forbidden') {
        // Check whether this is specifically a deactivation/suspension.
        const isBan = parsed === 'account_deactivated' || /deactivated|suspended|banned/i.test(probe.bodyText);
        if (isBan) {
          verdict = 'BANNED';
          detail = 'provider reports account deactivated/suspended';
        } else {
          // Token revoked/invalid — treat as exhausted account (provider-side invalidation), not node fraud.
          verdict = 'BANNED';
          providerErrorType = parsed;
          detail = `provider rejects credentials: ${parsed}`;
        }
      } else {
        verdict = 'BANNED';
        detail = `provider returned ${probe.status}`;
      }
    } else if (probe.status >= 500) {
      verdict = 'UNKNOWN';
      providerErrorType = 'server_error';
      detail = 'provider 5xx — inconclusive';
    }

    const now = Date.now();
    let slashed = false;
    let action: CoronerOutcome['action'] = 'NO_ACTION';

    // A live status endpoint does NOT prove a node lied about a 429: rate
    // limits are per-window and invisible to the session endpoint. When the
    // node reported a rate limit (429 or rate_limit classification), an ALIVE
    // probe is treated as RATE_LIMIT: cool the session down, never slash.
    const reportedRateLimit = args.hintedStatus === 429 || /rate/i.test(args.reason);
    if (verdict === 'ALIVE' && reportedRateLimit) {
      const until = now + 15 * 60 * 1000;
      this.quota.setCooldown(session.id, until);
      verdict = 'RATE_LIMIT';
      providerErrorType = 'rate_limit';
      detail = 'node reported rate limit; status endpoint reachable — cooling down (no slash)';
      action = 'COOLDOWN';
      this.store.audit('coroner_rate_limit', `coroner: session ${session.id} cooled down after reported 429 (no slash)`, { probeId });
    } else if (verdict === 'ALIVE') {
      // The node claimed an auth/account failure, but the credentials work: the node lied or dropped the task.
      if (args.nodeId) {
        slashed = this.audit.slashNode({ nodeId: args.nodeId, reason: `coroner_alive:${args.reason}`, sessionId: session.id });
      }
      this.quota.reactivate(session.id);
      action = 'REACTIVATED';
      this.store.audit('coroner_alive', `coroner: session ${session.id} alive; node ${args.nodeId ?? '-'} slashed=${slashed}`, { probeId, reason: args.reason }, 'warn');
    } else if (verdict === 'RATE_LIMIT') {
      const until = now + (retryAfterMs ?? 15 * 60 * 1000);
      this.quota.setCooldown(session.id, until);
      action = 'COOLDOWN';
      this.store.audit('coroner_rate_limit', `coroner: session ${session.id} rate limited; cooldown ${Math.round((until - now) / 1000)}s`, { probeId });
    } else if (verdict === 'BANNED') {
      this.quota.setExhausted(session.id, `coroner:${providerErrorType ?? 'banned'}`);
      action = 'EXHAUSTED';
      this.store.audit('coroner_banned', `coroner: session ${session.id} exhausted (${providerErrorType ?? 'banned'}) — no slash applied`, { probeId });
    } else {
      this.quota.setCooldown(session.id, now + 60_000);
      action = 'COOLDOWN';
    }

    this.recordProbe(probeId, args, session, verdict, probe.status, providerErrorType ?? null, detail);
    this.logger.info(`coroner verdict=${verdict} session=${session.id} node=${args.nodeId ?? '-'} action=${action} slashed=${slashed}`);
    return { probeId, sessionId: session.id, nodeId: args.nodeId ?? null, verdict, httpStatus: probe.status, providerErrorType: providerErrorType ?? null, detail, slashed, action };
  }

  private recordProbe(
    probeId: string,
    args: { sessionId: string; nodeId?: string; taskId?: string; reason: string },
    _session: SessionRow,
    verdict: CoronerVerdict,
    httpStatus: number | null,
    providerErrorType: string | null,
    detail: string,
  ): void {
    this.store.run(
      'INSERT INTO coroner_probes (id, session_id, node_id, task_id, reason, http_status, provider_error_type, verdict, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      probeId,
      args.sessionId,
      args.nodeId ?? null,
      args.taskId ?? null,
      args.reason,
      httpStatus,
      providerErrorType,
      verdict,
      detail.slice(0, 1000),
      Date.now(),
    );
  }

  private classify(status: number, bodyText: string): string {
    if (status === 429) return 'rate_limit';
    const lowered = bodyText.toLowerCase();
    if (lowered.includes('account_deactivated') || lowered.includes('deactivated') || lowered.includes('suspended') || lowered.includes('banned')) {
      return 'account_deactivated';
    }
    if (lowered.includes('rate_limit') || lowered.includes('rate limit') || lowered.includes('message limit')) return 'rate_limit';
    if (lowered.includes('token_revoked') || lowered.includes('revoked') || lowered.includes('invalidated')) return 'auth';
    if (status === 401) return 'auth';
    if (status === 403) return 'forbidden';
    return 'unknown';
  }

  /** Provider-specific lightweight status endpoint (session/auth check, no completion). */
  private async callStatusEndpoint(provider: string, creds: SessionCredentials): Promise<ProbeResponse> {
    const ep = this.endpoints;
    const headers: Record<string, string> = { accept: 'application/json' };
    let url: string;
    let init: RequestInit = { method: 'GET', headers };

    if (provider === 'openai') {
      url = `${creds.baseUrl ?? ep.openai}/openai/api/auth/session`;
      headers.authorization = `Bearer ${creds.sessionToken ?? ''}`;
    } else if (provider === 'anthropic') {
      url = `${creds.baseUrl ?? ep.anthropic}/anthropic/api/organizations`;
      headers.authorization = `Bearer ${creds.sessionToken ?? ''}`;
    } else if (provider === 'copilot') {
      url = `${creds.baseUrl ?? ep.copilot}/copilot/user`;
      headers.authorization = `Bearer ${creds.ghuToken ?? creds.sessionToken ?? ''}`;
    } else if (provider === 'cloud') {
      url = `${creds.baseUrl ?? ep.cloud}/cloud/whoami`;
      headers.authorization = `Bearer ${creds.apiKey ?? creds.sessionToken ?? ''}`;
    } else {
      // Unknown provider: no probe possible → treat as alive to avoid wrongful slash? No: return 503.
      throw new Error(`no coroner endpoint for provider ${provider}`);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await this.fetchImpl(url, { ...init, signal: controller.signal });
      const bodyText = await res.text();
      const retryAfter = res.headers.get('retry-after');
      const retryAfterMs = retryAfter && Number.isFinite(Number(retryAfter)) ? Math.ceil(Number(retryAfter) * 1000) : undefined;
      return { status: res.status, bodyText, retryAfterMs };
    } finally {
      clearTimeout(timer);
    }
  }

  listProbes(limit = 100): Array<Record<string, unknown>> {
    return this.store.all('SELECT * FROM coroner_probes ORDER BY created_at DESC LIMIT ?', limit);
  }
}
