/**
 * Mock upstream provider state — accounts, session tokens, quota windows,
 * sentinel PoW challenges, Copilot token exchange + IDE telemetry tracking.
 *
 * This module backs the development/CI stand-in for OpenAI, Anthropic, GitHub
 * Copilot and enterprise cloud endpoints. Behaviour (quota limits, deactivation,
 * telemetry ratio revocation) mirrors the real enforcement mechanisms the
 * protocol has to cope with.
 */
import { randomBytes } from 'node:crypto';
import { newId } from '@credz/shared';

export type MockProviderName = 'openai' | 'anthropic' | 'copilot' | 'cloud';

export interface MockAccount {
  id: string;
  provider: MockProviderName;
  email: string;
  plan: string;
  /** Bearer / session cookie secret the client must present. */
  sessionToken: string;
  /** Copilot: long-lived ghu_ token used to exchange for short-lived tid tokens. */
  ghuToken?: string;
  status: 'active' | 'deactivated' | 'token_revoked';
  /** Sliding window quota accounting (per provider session). */
  windowStartMs: number;
  windowCount: number;
  requestsPerWindow: number;
  windowSeconds: number;
  totalRequests: number;
  totalOutputTokens: number;
  createdMs: number;
  /** Copilot IDE telemetry counters (used to detect non-IDE traffic). */
  chatRequests: number;
  autocompleteRequests: number;
  telemetryChatBytes: number;
  /** Copilot short-lived tokens issued: tid -> exp */
  copilotTokens: Map<string, number>;
  /** Enforced "ghost IDE" check for copilot. */
  enforceTelemetryRatio: boolean;
}

export interface SentinelChallenge {
  token: string;
  seed: string;
  difficulty: string;
  createdAtMs: number;
  accountId: string;
}

export interface MockProviderStateOptions {
  /** Default requests per 5h window per provider. */
  quota?: Partial<Record<MockProviderName, { requests: number; windowSeconds: number }>>;
  enforceTelemetryRatio?: boolean;
}

const DEFAULT_QUOTA: Record<MockProviderName, { requests: number; windowSeconds: number }> = {
  openai: { requests: 40, windowSeconds: 5 * 3600 },
  anthropic: { requests: 40, windowSeconds: 5 * 3600 },
  copilot: { requests: 120, windowSeconds: 5 * 3600 },
  cloud: { requests: 1_000_000, windowSeconds: 3600 },
};

const SENTINEL_TTL_MS = 10 * 60 * 1000;
const COPILOT_TOKEN_TTL_MS = 25 * 60 * 1000;

export class MockProviderState {
  readonly accounts = new Map<string, MockAccount>();
  private readonly byToken = new Map<string, MockAccount>();
  private readonly byGhu = new Map<string, MockAccount>();
  readonly sentinels = new Map<string, SentinelChallenge>();
  readonly quota: Record<MockProviderName, { requests: number; windowSeconds: number }>;
  readonly enforceTelemetryRatio: boolean;
  /** Counters for diagnostics. */
  readonly stats = {
    requests: 0,
    sseStreams: 0,
    rateLimited: 0,
    deactivatedHits: 0,
    telemetryRevocations: 0,
    hiddenConversations: 0,
    conversationsCreated: 0,
  };

  constructor(opts: MockProviderStateOptions = {}) {
    this.quota = {
      openai: { ...DEFAULT_QUOTA.openai, ...opts.quota?.openai },
      anthropic: { ...DEFAULT_QUOTA.anthropic, ...opts.quota?.anthropic },
      copilot: { ...DEFAULT_QUOTA.copilot, ...opts.quota?.copilot },
      cloud: { ...DEFAULT_QUOTA.cloud, ...opts.quota?.cloud },
    };
    this.enforceTelemetryRatio = opts.enforceTelemetryRatio ?? true;
  }

  createAccount(provider: MockProviderName, opts: Partial<Pick<MockAccount, 'email' | 'plan' | 'id' | 'enforceTelemetryRatio'>> = {}): MockAccount {
    const id = opts.id ?? newId('usr', 10);
    const q = this.quota[provider];
    const account: MockAccount = {
      id,
      provider,
      email: opts.email ?? `${id}@mock.credz.local`,
      plan: opts.plan ?? (provider === 'copilot' ? 'individual' : provider === 'cloud' ? 'enterprise' : 'plus'),
      sessionToken: `${provider}_sess_${randomBytes(18).toString('hex')}`,
      ...(provider === 'copilot' ? { ghuToken: `ghu_${randomBytes(20).toString('hex')}` } : {}),
      status: 'active',
      windowStartMs: 0,
      windowCount: 0,
      requestsPerWindow: q.requests,
      windowSeconds: q.windowSeconds,
      totalRequests: 0,
      totalOutputTokens: 0,
      createdMs: Date.now(),
      chatRequests: 0,
      autocompleteRequests: 0,
      telemetryChatBytes: 0,
      copilotTokens: new Map(),
      enforceTelemetryRatio: opts.enforceTelemetryRatio ?? this.enforceTelemetryRatio,
    };
    this.accounts.set(id, account);
    this.byToken.set(account.sessionToken, account);
    if (account.ghuToken) this.byGhu.set(account.ghuToken, account);
    return account;
  }

  accountBySessionToken(token: string | undefined): MockAccount | null {
    if (!token) return null;
    return this.byToken.get(token) ?? null;
  }

  accountByGhuToken(token: string | undefined): MockAccount | null {
    if (!token) return null;
    return this.byGhu.get(token) ?? null;
  }

  deactivate(id: string): boolean {
    const a = this.accounts.get(id);
    if (!a) return false;
    a.status = 'deactivated';
    return true;
  }

  reactivate(id: string): boolean {
    const a = this.accounts.get(id);
    if (!a) return false;
    a.status = 'active';
    return true;
  }

  revokeTokens(id: string): boolean {
    const a = this.accounts.get(id);
    if (!a) return false;
    a.status = 'token_revoked';
    a.copilotTokens.clear();
    return true;
  }

  /** Force the current window to be exhausted (to test 429 + coroner path). */
  exhaustWindow(id: string): boolean {
    const a = this.accounts.get(id);
    if (!a) return false;
    a.windowStartMs = Date.now();
    a.windowCount = a.requestsPerWindow;
    return true;
  }

  resetWindow(id: string): boolean {
    const a = this.accounts.get(id);
    if (!a) return false;
    a.windowStartMs = 0;
    a.windowCount = 0;
    return true;
  }

  /** Record a request against the rolling window. Returns null if allowed, or retryAfterMs if limited. */
  consumeQuota(a: MockAccount): { ok: true } | { ok: false; retryAfterMs: number } {
    const now = Date.now();
    if (now - a.windowStartMs >= a.windowSeconds * 1000) {
      a.windowStartMs = now;
      a.windowCount = 0;
    }
    if (a.windowCount >= a.requestsPerWindow) {
      this.stats.rateLimited++;
      const retryAfterMs = Math.max(1000, a.windowStartMs + a.windowSeconds * 1000 - now);
      return { ok: false, retryAfterMs };
    }
    a.windowCount++;
    a.totalRequests++;
    return { ok: true };
  }

  issueSentinel(accountId: string): SentinelChallenge {
    const token = `sentinel_${randomBytes(16).toString('hex')}`;
    const seed = randomBytes(8).toString('hex');
    const ch: SentinelChallenge = {
      token,
      seed,
      difficulty: '000', // fast in tests; real difficulty ~ 4 hex zeros
      createdAtMs: Date.now(),
      accountId,
    };
    this.sentinels.set(token, ch);
    return ch;
  }

  getSentinel(token: string | undefined): SentinelChallenge | null {
    if (!token) return null;
    const ch = this.sentinels.get(token) ?? null;
    if (!ch) return null;
    if (Date.now() - ch.createdAtMs > SENTINEL_TTL_MS) {
      this.sentinels.delete(token as string);
      return null;
    }
    return ch;
  }

  consumeSentinel(token: string): SentinelChallenge | null {
    const ch = this.getSentinel(token);
    if (ch) this.sentinels.delete(token);
    return ch;
  }

  // ---- Copilot token exchange + IDE telemetry ----

  exchangeCopilotToken(ghuToken: string): { token: string; expiresAtMs: number; account: MockAccount } | null {
    const account = this.accountByGhuToken(ghuToken);
    if (!account) return null;
    if (account.status !== 'active') return null;
    const tid = `tid_${randomBytes(12).toString('hex')}`;
    const expiresAtMs = Date.now() + COPILOT_TOKEN_TTL_MS;
    account.copilotTokens.set(tid, expiresAtMs);
    return { token: `tid=${tid};exp=${Math.floor(expiresAtMs / 1000)};sku=free_educational`, expiresAtMs, account };
  }

  accountByCopilotBearer(authHeader: string | undefined): MockAccount | null {
    if (!authHeader) return null;
    const m = authHeader.match(/tid=([^;]+);exp=(\d+)/);
    if (!m) return null;
    const tid = m[1];
    const exp = Number(m[2]) * 1000;
    if (Date.now() > exp) return null;
    for (const a of this.accounts.values()) {
      if (a.copilotTokens.has(tid)) return a;
    }
    return null;
  }

  recordCopilotAutocomplete(a: MockAccount): void {
    a.autocompleteRequests++;
  }

  /**
   * Record a Copilot chat call and enforce the IDE telemetry ratio: a real
   * VS Code session interleaves inline completions with chat requests. A
   * client that only sends chat completions is flagged and its token revoked.
   */
  recordCopilotChat(a: MockAccount): { revoked: boolean } {
    a.chatRequests++;
    if (a.enforceTelemetryRatio && a.chatRequests >= 5 && a.autocompleteRequests === 0) {
      a.status = 'token_revoked';
      a.copilotTokens.clear();
      this.stats.telemetryRevocations++;
      return { revoked: true };
    }
    return { revoked: false };
  }

  reset(): void {
    this.accounts.clear();
    this.byToken.clear();
    this.byGhu.clear();
    this.sentinels.clear();
    for (const k of Object.keys(this.stats) as Array<keyof typeof this.stats>) this.stats[k] = 0;
  }

  snapshotAccount(a: MockAccount): Record<string, unknown> {
    return {
      id: a.id,
      provider: a.provider,
      email: a.email,
      plan: a.plan,
      status: a.status,
      sessionToken: a.sessionToken,
      ...(a.ghuToken ? { ghuToken: a.ghuToken } : {}),
      windowCount: a.windowCount,
      requestsPerWindow: a.requestsPerWindow,
      windowSeconds: a.windowSeconds,
      totalRequests: a.totalRequests,
      totalOutputTokens: a.totalOutputTokens,
      chatRequests: a.chatRequests,
      autocompleteRequests: a.autocompleteRequests,
    };
  }
}
