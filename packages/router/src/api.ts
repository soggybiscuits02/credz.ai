/**
 * Router HTTP API (Fastify) — OpenAI-compatible surface + protocol APIs.
 *
 *   Buyer (OpenAI-compatible):
 *     POST /v1/chat/completions
 *     GET  /v1/models
 *     POST /v1/completions                 (legacy text completions shim)
 *     POST /v1/files        GET /v1/files  GET /v1/files/:id/content
 *     POST /v1/batches      GET /v1/batches/:id ... (see batch.ts)
 *   Buyer (protocol):
 *     POST /v1/deposit                     (demo ledger credit; on-chain in prod)
 *     GET  /v1/me                          (balance & spend)
 *     GET  /v1/me/usage                    (ledger summary)
 *   Supply (minter / staker):
 *     POST /v1/sessions                    (register a quota session)
 *     GET  /v1/sessions                    GET /v1/sessions/:id
 *     DELETE /v1/sessions/:id              (disable)
 *     GET  /v1/sessions/:id/credentials    (sealed blob handle, requires owner sig in prod)
 *     GET  /v1/slots                       (slots registry)
 *     GET  /v1/earnings/:wallet            (cumulative + proofs)
 *     GET  /v1/settlements                 GET /v1/settlements/:epoch
 *     GET  /v1/settlements/:epoch/proof/:wallet
 *   Ops / transparency:
 *     GET  /v1/health  GET /v1/stats  GET /v1/nodes  GET /v1/tasks
 *     GET  /v1/canaries  GET /v1/coroners  GET /v1/ledger  GET /v1/audit
 *     POST /v1/admin/sessions/:id/status   POST /v1/admin/settlement/run
 *     POST /v1/admin/canary/run            POST /v1/admin/quota/reset
 *     GET  /v1/nullifiers
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import {
  HEADER_VOUCHER,
  PROTOCOL_FEE_BPS,
  SUPPLIER_POOL_BPS,
  REVENUE_SPLIT_BPS,
  demoSigner,
  encodeVoucherHeader,
  signVoucher,
  verifyZkProofBundle,
  zkProofTier,
  recoverDepositAuthSigner,
  voucherDomain,
  buildCanary,
  buildMerkleTree,
  chatCompletionId,
  contentToText,
  epochIdAt,
  errorBody,
  microToUsdcString,
  modelListForApi,
  newId,
  resolveModel,
  sseChunkLine,
  SSE_DONE,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type Logger,
  type ModelSpec,
} from '@credz/shared';
import type { RouterCore } from './core.js';
import { BatchEngine } from './batch.js';
import {
  FenceStripper,
  makeDeltaChunk,
  makeFinishChunk,
  makeToolCallsChunk,
  makeUsageChunk,
} from './sse.js';

export interface ApiServerOptions {
  core: RouterCore;
  logger: Logger;
  /** Route path prefix for the OpenAI-compatible surface (default /v1). */
  prefix?: string;
  /**
   * Shared secret required on every `/v1/admin/*` route via
   * `Authorization: Bearer <token>` or `x-credz-admin-token`. When unset the
   * router falls back to `process.env.CREDZ_ADMIN_TOKEN`; when neither is set
   * admin routes stay open (dev/test convenience) but log a warning on boot.
   */
  adminToken?: string;
  /**
   * Fail closed: when true (or `CREDZ_REQUIRE_ADMIN_TOKEN=1`), the server
   * refuses to start unless an admin token is configured. Production
   * deployments should set this so admin routes can never boot open.
   */
  requireAdminToken?: boolean;
  /** Optional per-IP token bucket for mutating routes (disabled by default). */
  rateLimit?: { capacity: number; refillPerSecond: number };
  /**
   * TLS for the API server itself (key/cert PEM strings or buffers). When
   * set, `listen()` serves HTTPS. The gateway has its own `tls` option;
   * in production terminate TLS here or behind a reverse proxy.
   */
  tls?: { key: string | Buffer; cert: string | Buffer };
}

export interface ApiServer {
  app: FastifyInstance;
  batch: BatchEngine;
  listen(port?: number, host?: string): Promise<{ port: number; url: string }>;
  close(): Promise<void>;
}

/** Buyer opt-in for confidential (HPKE-to-enclave) routing: `x-credz-confidential: 1`. */
const HEADER_CONFIDENTIAL = 'x-credz-confidential';

function sendError(reply: FastifyReply, status: number, message: string, type = 'invalid_request_error', code: string | null = null, param: string | null = null) {
  return reply.code(status).send(errorBody(message, type, code, param));
}

export function createApiServer(opts: ApiServerOptions): ApiServer {
  const { core, logger } = opts;
  const app = Fastify({
    logger: false,
    bodyLimit: 64 * 1024 * 1024,
    ...(opts.tls ? { https: { key: opts.tls.key, cert: opts.tls.cert } } : {}),
  });
  const batch = new BatchEngine(core.store, core, { concurrency: core.config.batchConcurrency, logger });
  batch.recoverOrphans();

  void app.register(cors, { origin: true });
  void app.register(multipart, { limits: { fileSize: 64 * 1024 * 1024, files: 1 } });

  const adminToken = (opts.adminToken ?? process.env.CREDZ_ADMIN_TOKEN ?? '').trim();
  const requireAdminToken = opts.requireAdminToken ?? process.env.CREDZ_REQUIRE_ADMIN_TOKEN === '1';
  if (!adminToken && requireAdminToken) {
    throw new Error('refusing to start: CREDZ_REQUIRE_ADMIN_TOKEN=1 but no admin token configured (set CREDZ_ADMIN_TOKEN or adminToken)');
  }
  if (!adminToken) logger.warn('admin routes are unauthenticated — set CREDZ_ADMIN_TOKEN or adminToken in production');

  // Baseline security headers on every response (dependency-free helmet equivalent).
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('x-credz-version', '2.3.0');
    if (!reply.getHeader('content-security-policy')) {
      reply.header(
        'content-security-policy',
        "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self' https:; frame-ancestors 'none'",
      );
    }
    return payload;
  });

  // Admin authentication: `/v1/admin/*` requires the bearer token when configured.
  // `?token=` is accepted for dashboard convenience over localhost only.
  app.addHook('onRequest', async (req, reply) => {
    const url = req.url ?? '';
    const isAdmin = url.startsWith('/v1/admin/') || url === '/v1/admin';
    if (!isAdmin || !adminToken) return;
    const auth = String(req.headers.authorization ?? '');
    const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
    const headerToken = String(req.headers['x-credz-admin-token'] ?? '').trim();
    const supplied = bearer || headerToken;
    // constant-time compare (length leak tolerated; value comparison is CT)
    const a = Buffer.from(supplied);
    const b = Buffer.from(adminToken);
    let diff = a.length ^ b.length;
    for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
    if (diff !== 0) {
      await reply.code(401).send(errorBody('admin authentication required', 'authentication_error', 'admin_unauthorized'));
    }
  });

  // Optional token-bucket rate limiter for mutating traffic, keyed by client IP.
  const rl = opts.rateLimit;
  const buckets = new Map<string, { tokens: number; last: number }>();
  if (rl && rl.capacity > 0 && rl.refillPerSecond > 0) {
    app.addHook('onRequest', async (req, reply) => {
      if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return;
      if ((req.url ?? '').startsWith('/v1/internal/')) return; // sidecar polling
      const ip = req.ip ?? 'unknown';
      const now = Date.now();
      const b = buckets.get(ip) ?? { tokens: rl.capacity, last: now };
      const elapsed = (now - b.last) / 1000;
      b.tokens = Math.min(rl.capacity, b.tokens + elapsed * rl.refillPerSecond);
      b.last = now;
      if (b.tokens < 1) {
        buckets.set(ip, b);
        await reply.code(429).header('retry-after', '1').send(errorBody('rate limit exceeded', 'rate_limit_error', 'rate_limited'));
        return;
      }
      b.tokens -= 1;
      buckets.set(ip, b);
      if (buckets.size > 10_000) buckets.clear();
    });
  }

  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    const str = typeof body === 'string' ? body : body.toString('utf8');
    if (!str || str.trim() === '') return done(null, {});
    try {
      done(null, JSON.parse(str));
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  // ---------------------------------------------------------------------
  // Health & transparency
  // ---------------------------------------------------------------------

  // Dashboard (single self-contained page served from the web package).
  // Resolution order: CREDZ_DASHBOARD_PATH env, ../../web/public/index.html relative
  // to this module, then a minimal inline fallback.
  const dashboardHtml = (() => {
    const candidates = [
      process.env.CREDZ_DASHBOARD_PATH,
      join(import.meta.dirname ?? '', '../../web/public/index.html'),
      join(process.cwd(), 'packages/web/public/index.html'),
    ].filter((p): p is string => typeof p === 'string' && p.length > 0);
    for (const p of candidates) {
      try {
        return readFileSync(p, 'utf8');
      } catch {
        /* try next */
      }
    }
    return '<!doctype html><html><body style="font-family:system-ui;background:#0b0d12;color:#e6e8ef;padding:40px"><h1>credz.ai router</h1><p>Dashboard bundle not found. See <code>packages/web/public/index.html</code>.</p></body></html>';
  })();
  app.get('/', async (_req, reply) => reply.type('text/html; charset=utf-8').send(dashboardHtml));
  app.get('/dashboard', async (_req, reply) => reply.type('text/html; charset=utf-8').send(dashboardHtml));

  app.get('/v1/health', async () => ({ ok: true, service: 'credz-router', version: '2.3.0', time: Date.now() }));

  // Prometheus-style operational metrics (monitoring / alerting). Plain text,
  // no auth — scrape from inside the deployment network like /v1/health.
  app.get('/v1/metrics', async (_req, reply) => {
    const count = (sql: string) => core.store.get<{ n: number }>(sql)?.n ?? 0;
    const lines: string[] = [
      '# HELP credz_router_up Router API is up',
      '# TYPE credz_router_up gauge',
      'credz_router_up 1',
      '# HELP credz_tasks_total Tasks by status',
      '# TYPE credz_tasks_total gauge',
    ];
    for (const row of core.store.all<{ status: string; n: number }>('SELECT status, COUNT(*) AS n FROM tasks GROUP BY status')) {
      lines.push(`credz_tasks_total{status="${row.status}"} ${row.n}`);
    }
    lines.push(
      '# HELP credz_sessions_active Active supply sessions',
      '# TYPE credz_sessions_active gauge',
      `credz_sessions_active ${count("SELECT COUNT(*) AS n FROM sessions WHERE status = 'ACTIVE'")}`,
      '# HELP credz_sessions_total Total registered sessions',
      '# TYPE credz_sessions_total gauge',
      `credz_sessions_total ${count('SELECT COUNT(*) AS n FROM sessions')}`,
      '# HELP credz_nodes_connected Connected staker nodes',
      '# TYPE credz_nodes_connected gauge',
      `credz_nodes_connected ${core.gateway.listNodes().length}`,
      '# HELP credz_buyers_total Registered buyers',
      '# TYPE credz_buyers_total gauge',
      `credz_buyers_total ${count('SELECT COUNT(*) AS n FROM buyers')}`,
      '# HELP credz_deposits_micro_usdc Total buyer deposits (micro-USDC)',
      '# TYPE credz_deposits_micro_usdc gauge',
      `credz_deposits_micro_usdc ${count('SELECT COALESCE(SUM(deposit_micro), 0) AS n FROM buyers')}`,
      '# HELP credz_settlements_total Epoch settlements submitted',
      '# TYPE credz_settlements_total gauge',
      `credz_settlements_total ${count('SELECT COUNT(*) AS n FROM settlements')}`,
      '# HELP credz_tokens_total Tokens served (input + output)',
      '# TYPE credz_tokens_total gauge',
      `credz_tokens_total ${count('SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS n FROM tasks')}`,
      '# HELP credz_canaries_failed Failed canary audits',
      '# TYPE credz_canaries_failed gauge',
      `credz_canaries_failed ${count("SELECT COUNT(*) AS n FROM canaries WHERE passed = 0")}`,
      '# HELP credz_toploc_audits_failed Failed TOPLOC audits',
      '# TYPE credz_toploc_audits_failed gauge',
      `credz_toploc_audits_failed ${count("SELECT COUNT(*) AS n FROM toploc_audits WHERE passed = 0")}`,
    );
    reply.header('content-type', 'text/plain; version=0.0.4; charset=utf-8');
    return lines.join('\n') + '\n';
  });

  app.get('/v1/stats', async () => core.stats());

  app.get('/v1/models', async () => ({
    object: 'list',
    data: modelListForApi().map((m) => ({ ...m, credz: describeModelPricing(m.id, core) })),
  }));

  function describeModelPricing(modelId: string, c: RouterCore) {
    const spec = resolveModel(modelId);
    if (!spec) return null;
    const discount = c.config.buyerDiscountBps;
    const factor = (10000 - discount) / 10000;
    return {
      retail_input_per_m: spec.inputPerM,
      retail_output_per_m: spec.outputPerM,
      buyer_input_per_m: Number((spec.inputPerM * factor).toFixed(4)),
      buyer_output_per_m: Number((spec.outputPerM * factor).toFixed(4)),
      discount_bps: discount,
      context_window: spec.contextWindow,
      engines: spec.engines,
    };
  }

  app.get('/v1/nodes', async () => ({ object: 'list', data: core.listNodes() }));

  app.get('/v1/slots', async () => ({
    object: 'list',
    data: core.store.all('SELECT * FROM slots ORDER BY created_at DESC').map((s) => {
      const row = s as { models: string };
      try {
        return { ...s, models: JSON.parse(row.models) };
      } catch {
        return s;
      }
    }),
  }));

  app.get('/v1/sessions', async () => ({ object: 'list', data: core.listSessions() }));

  app.get('/v1/sessions/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const s = core.getSession(id);
    if (!s) return sendError(reply, 404, `No such session: ${id}`, 'invalid_request_error', 'not_found');
    return { ...s, credentials_sealed: '[sealed]', models: JSON.parse(s.models), effective_status: core.quota.effectiveStatus(s) };
  });

  app.delete('/v1/sessions/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!core.disableSession(id, 'disabled_by_operator')) return sendError(reply, 404, `No such session: ${id}`);
    return { ok: true, id, status: 'DISABLED' };
  });

  app.get('/v1/tasks', async (req) => {
    const q = (req.query ?? {}) as { limit?: string; status?: string };
    const limit = Math.min(500, Number(q.limit ?? 100));
    const rows = q.status
      ? core.store.all('SELECT * FROM tasks WHERE status = ? ORDER BY created_at DESC LIMIT ?', q.status, limit)
      : core.store.all('SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?', limit);
    return { object: 'list', data: rows.map((r) => ({ ...r, response_text: undefined })) };
  });

  app.get('/v1/canaries', async () => ({ object: 'list', data: core.audit.listCanaries(200) }));

  app.get('/v1/coroners', async () => ({ object: 'list', data: core.coroner.listProbes(200) }));

  app.get('/v1/ledger', async (req) => {
    const q = (req.query ?? {}) as { limit?: string };
    return { object: 'list', data: core.ledger.recent(Math.min(500, Number(q.limit ?? 100))) };
  });

  app.get('/v1/audit', async (req) => {
    const q = (req.query ?? {}) as { limit?: string };
    return { object: 'list', data: core.store.all('SELECT * FROM audit_events ORDER BY id DESC LIMIT ?', Math.min(500, Number(q.limit ?? 100))) };
  });

  app.get('/v1/nullifiers', async () => ({ object: 'list', data: core.store.all('SELECT * FROM nullifiers ORDER BY created_at DESC LIMIT 500') }));

  // ---------------------------------------------------------------------
  // Buyer: deposit + me
  // ---------------------------------------------------------------------

  app.post('/v1/deposit', async (req, reply) => {
    const body = (req.body ?? {}) as {
      buyer?: string;
      amount_usdc?: number | string;
      amount_micro?: number | string;
      nonce?: number | string;
      deadline?: number | string;
      signature?: string;
    };
    if (!body.buyer || !/^0x[0-9a-fA-F]{40}$/.test(body.buyer)) return sendError(reply, 400, 'buyer (0x address) required');
    let micro = 0n;
    if (body.amount_micro !== undefined) micro = BigInt(body.amount_micro);
    else if (body.amount_usdc !== undefined) micro = BigInt(Math.round(Number(body.amount_usdc) * 1_000_000));
    if (micro <= 0n) return sendError(reply, 400, 'amount_usdc or amount_micro must be > 0');
    // Optional/production: verify the buyer's EIP-712 DepositAuth signature.
    // When `requireSignedDeposits` is on (production), a missing/invalid
    // signature is rejected; otherwise a supplied signature is still verified
    // so a bad one can never be silently ignored.
    const signedRequired = (core.config as unknown as { requireSignedDeposits?: boolean }).requireSignedDeposits === true;
    if (signedRequired || body.signature) {
      if (!body.signature || !/^0x[0-9a-fA-F]+$/.test(body.signature)) {
        return sendError(reply, 401, 'DepositAuth signature required', 'authentication_error', 'deposit_signature_required');
      }
      const deadline = body.deadline !== undefined ? BigInt(body.deadline) : 0n;
      if (deadline !== 0n && deadline < BigInt(Date.now())) {
        return sendError(reply, 401, 'DepositAuth signature expired', 'authentication_error', 'deposit_signature_expired');
      }
      const nonce = body.nonce !== undefined ? BigInt(body.nonce) : 0n;
      const domain = voucherDomain(core.chain.chainId, core.chain.verifyingContract);
      const recovered = await recoverDepositAuthSigner(
        domain,
        { buyer: body.buyer as `0x${string}`, amountMicro: micro, nonce, deadline },
        body.signature as `0x${string}`,
      );
      if (!recovered || recovered.toLowerCase() !== body.buyer.toLowerCase()) {
        return sendError(reply, 401, 'Invalid DepositAuth signature', 'authentication_error', 'deposit_signature_invalid');
      }
    }
    const b = core.upsertBuyer(body.buyer as `0x${string}`, micro);
    return { buyer: b.address, deposit_micro: b.depositMicro.toString(), deposit_usdc: microToUsdcString(b.depositMicro), spent_usdc: microToUsdcString(b.spentMicro) };
  });

  app.get('/v1/me', async (req, reply) => {
    const q = (req.query ?? {}) as { buyer?: string };
    const addr = q.buyer ?? (req.headers['x-credz-buyer'] as string | undefined);
    if (!addr) return sendError(reply, 400, 'buyer query param required');
    const b = core.getBuyer(addr as `0x${string}`);
    if (!b) return sendError(reply, 404, 'buyer not found');
    const voucher = core.store.get('SELECT * FROM vouchers WHERE buyer = ?', addr.toLowerCase());
    return {
      buyer: b.address,
      deposit_micro: b.depositMicro.toString(),
      spent_micro: b.spentMicro.toString(),
      available_micro: b.availableMicro.toString(),
      deposit_usdc: microToUsdcString(b.depositMicro),
      spent_usdc: microToUsdcString(b.spentMicro),
      available_usdc: microToUsdcString(b.availableMicro),
      voucher: voucher ?? null,
    };
  });

  // ---------------------------------------------------------------------
  // Supply: session registration + earnings + settlements
  // ---------------------------------------------------------------------

  app.post('/v1/sessions', async (req, reply) => {
    const body = (req.body ?? {}) as {
      provider?: string;
      minter_wallet?: string;
      credentials?: Record<string, string>;
      provider_user_id?: string;
      plan?: string;
      models?: string[];
      quota_requests?: number;
      quota_window_seconds?: number;
      min_jitter_ms?: number;
      zk_proof?: unknown;
      session_id?: string;
    };
    if (!body.provider || !['openai', 'anthropic', 'copilot', 'cloud', 'local', 'ptu', 'byok', 'mock'].includes(body.provider)) {
      return sendError(reply, 400, 'provider must be one of openai, anthropic, copilot, cloud, local, ptu, byok, mock');
    }
    if (!body.minter_wallet || !/^0x[0-9a-fA-F]{40}$/.test(body.minter_wallet)) return sendError(reply, 400, 'minter_wallet (0x address) required');
    if (!body.credentials || typeof body.credentials !== 'object') return sendError(reply, 400, 'credentials object required');
    try {
      const result = core.registerSession({
        provider: body.provider as never,
        minterWallet: body.minter_wallet as `0x${string}`,
        credentials: body.credentials,
        providerUserId: body.provider_user_id,
        plan: body.plan,
        models: body.models,
        quotaRequests: body.quota_requests,
        quotaWindowSeconds: body.quota_window_seconds,
        minJitterMs: body.min_jitter_ms,
        zkProof: body.zk_proof,
        sessionId: body.session_id,
      });
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = msg.includes('burned') ? 403 : msg.includes('zkTLS') ? 400 : 409;
      return sendError(reply, status, msg);
    }
  });

  app.get('/v1/earnings/:wallet', async (req, reply) => {
    const { wallet } = req.params as { wallet: string };
    if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) return sendError(reply, 400, 'invalid wallet');
    const cumulative = core.ledger.cumulativeEarnings().find((c) => c.wallet.toLowerCase() === wallet.toLowerCase());
    const epochId = epochIdAt();
    const settledEpochs = core.store.all<{ epoch_id: number }>('SELECT epoch_id FROM settlements ORDER BY epoch_id DESC LIMIT 12');
    const proofs: Array<{ epochId: number; cumulativeEarned: string; proof: string[]; root: string }> = [];
    for (const s of settledEpochs) {
      const p = core.settlement.getProof(s.epoch_id, wallet);
      if (p) proofs.push({ epochId: s.epoch_id, cumulativeEarned: p.cumulativeEarned.toString(), proof: p.proof, root: p.root });
    }
    const taskRows = core.store.all<{ role: string; total: number }>(
      "SELECT role, SUM(amount_micro) AS total FROM ledger WHERE wallet = ? AND epoch_id = ? GROUP BY role",
      wallet.toLowerCase(),
      epochId,
    );
    if (!cumulative && proofs.length === 0 && taskRows.length === 0) {
      return { wallet: wallet.toLowerCase(), cumulative_micro: '0', cumulative_usdc: '0.000000', epoch_id: epochId, epoch_roles: {}, proofs: [] };
    }
    return {
      wallet: wallet.toLowerCase(),
      cumulative_micro: (cumulative?.earnedMicro ?? 0n).toString(),
      cumulative_usdc: microToUsdcString(cumulative?.earnedMicro ?? 0n),
      roles: Object.fromEntries(Object.entries(cumulative?.roles ?? {}).map(([k, v]) => [k, v.toString()])),
      epoch_id: epochId,
      epoch_roles: Object.fromEntries(taskRows.map((r) => [r.role, String(r.total)])),
      proofs,
    };
  });

  app.get('/v1/settlements', async () => ({ object: 'list', data: core.settlement.listSettlements(60) }));

  app.get('/v1/settlements/:epoch', async (req, reply) => {
    const { epoch } = req.params as { epoch: string };
    const rec = core.settlement.getSettlement(Number(epoch));
    if (!rec) return sendError(reply, 404, `No settlement for epoch ${epoch}`);
    // Rebuild the tree once to expose per-wallet inclusion proofs alongside the leaves.
    const tree = buildMerkleTree(rec.leaves.map((l) => l.leaf));
    return {
      epoch_id: rec.epochId,
      merkle_root: rec.merkleRoot,
      tree_size: rec.treeSize,
      total_amount_micro: rec.totalAmountMicro.toString(),
      total_amount_usdc: microToUsdcString(rec.totalAmountMicro),
      leaves: rec.leaves,
      proofs: rec.leaves.map((l, i) => ({ wallet: l.wallet, cumulativeEarned: l.cumulativeEarned, proof: tree.getProof(i) })),
      buyers: rec.buyers.map((b) => ({ buyer: b.buyer, authorized_cumulative: b.authorizedCumulative.toString(), nonce: b.nonce.toString(), signature: b.signature })),
      slashed_nullifiers: rec.slashedNullifiers,
      tx_hash: rec.txHash,
      created_at: rec.createdAt,
      buyer_spend_micro: rec.buyerSpendMicro?.toString() ?? null,
      protocol_fee_micro: rec.protocolFeeMicro?.toString() ?? null,
      supplier_pool_micro: rec.supplierPoolMicro?.toString() ?? null,
      cumulative_spends: rec.cumulativeSpends ?? null,
    };
  });

  app.get('/v1/settlements/:epoch/proof/:wallet', async (req, reply) => {
    const { epoch, wallet } = req.params as { epoch: string; wallet: string };
    const proof = core.settlement.getProof(Number(epoch), wallet);
    if (!proof) return sendError(reply, 404, 'No earnings for wallet in that epoch');
    return { epoch_id: Number(epoch), wallet: wallet.toLowerCase(), cumulative_earned: proof.cumulativeEarned.toString(), cumulative_usdc: microToUsdcString(proof.cumulativeEarned), proof: proof.proof, root: proof.root };
  });

  // ---------------------------------------------------------------------
  // Admin
  // ---------------------------------------------------------------------

  app.post('/v1/admin/sessions/:id/status', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { status?: string; until_ms?: number };
    const s = core.getSession(id);
    if (!s) return sendError(reply, 404, 'session not found');
    if (body.status === 'ACTIVE') core.quota.reactivate(id);
    else if (body.status === 'COOLDOWN') core.quota.setCooldown(id, body.until_ms ?? Date.now() + 15 * 60 * 1000);
    else if (body.status === 'EXHAUSTED') core.quota.setExhausted(id, 'admin');
    else if (body.status === 'DISABLED') core.quota.setDisabled(id, 'admin');
    else return sendError(reply, 400, 'status must be ACTIVE|COOLDOWN|EXHAUSTED|DISABLED');
    return { ok: true, id, status: body.status };
  });

  app.post('/v1/admin/settlement/run', async (req) => {
    const body = (req.body ?? {}) as { epoch_id?: number };
    const result = await core.settlement.settleEpoch(body.epoch_id ?? epochIdAt());
    return {
      epoch_id: result.epochId,
      merkle_root: result.merkleRoot,
      tree_size: result.treeSize,
      total_amount_micro: result.totalAmountMicro.toString(),
      total_amount_usdc: microToUsdcString(result.totalAmountMicro),
      tx_hash: result.txHash,
      submitted_on_chain: result.submittedOnChain,
      proofs: result.proofs,
      slashed_nullifiers: result.slashedNullifiers,
      // V3 protocol fee (18% on-chain escrow) + metered buyer spend snapshot
      buyer_spend_micro: (result.buyerSpendMicro ?? 0n).toString(),
      protocol_fee_micro: (result.protocolFeeMicro ?? 0n).toString(),
      protocol_fee_usdc: microToUsdcString(result.protocolFeeMicro ?? 0n),
      supplier_pool_micro: (result.supplierPoolMicro ?? 0n).toString(),
      supplier_pool_usdc: microToUsdcString(result.supplierPoolMicro ?? 0n),
      cumulative_spends: result.cumulativeSpends ?? {},
    };
  });

  app.post('/v1/admin/canary/run', async (req, reply) => {
    const body = (req.body ?? {}) as { model?: string; seed?: number; category?: string };
    const spec = resolveModel(body.model ?? 'gpt-4o');
    if (!spec) return sendError(reply, 400, 'unknown model');
    const res = await core.runCanary({ model: spec, seed: body.seed, category: body.category as never });
    return res;
  });

  app.post('/v1/admin/quota/reset', async () => {
    core.quota.resetAllWindows();
    return { ok: true };
  });

  // ---------------------------------------------------------------------
  // Chain / settlement transparency + operator actions (full blueprint)
  // ---------------------------------------------------------------------

  app.get('/v1/chain', async () => {
    const chain = core.config.settlementChain as
      | {
          chain?: { id: number; name?: string };
          clearinghouse?: string;
          enclaveRegistry?: string;
          epochOf?: (epochId: bigint) => Promise<{ merkleRoot: string; totalAmount: bigint; proposedAt: bigint; proposer: string; status: number }>;
        }
      | undefined;
    const epochId = epochIdAt();
    let onchainEpoch: Record<string, unknown> | null = null;
    let epochError: string | null = null;
    if (chain?.epochOf) {
      try {
        const e = await chain.epochOf(BigInt(epochId));
        onchainEpoch = { ...e, totalAmount: e.totalAmount.toString(), proposedAt: Number(e.proposedAt), status: e.status };
      } catch (err) {
        epochError = (err as Error).message;
      }
    }
    const latest = core.settlement.getSettlement(epochId);
    const lastOnchain = core.store.get<{ epoch_id: number; tx_hash: string | null; merkle_root: string; created_at: number }>(
      'SELECT epoch_id, tx_hash, merkle_root, created_at FROM settlements WHERE tx_hash IS NOT NULL ORDER BY epoch_id DESC LIMIT 1',
    );
    return {
      chain: core.chain,
      settlement_chain_configured: !!core.config.settlementChain,
      on_chain_settlement: !!chain?.epochOf,
      clearinghouse: chain?.clearinghouse ?? null,
      enclave_registry: chain?.enclaveRegistry ?? null,
      current_epoch: epochId,
      protocol_fee_bps: PROTOCOL_FEE_BPS,
      supplier_pool_bps: SUPPLIER_POOL_BPS,
      onchain_epoch: onchainEpoch,
      onchain_epoch_error: epochError,
      latest_local_settlement: latest
        ? { epoch_id: latest.epochId, merkle_root: latest.merkleRoot, tree_size: latest.treeSize, tx_hash: latest.txHash }
        : null,
      latest_onchain_settlement: lastOnchain ?? null,
    };
  });

  // ---------------------------------------------------------------------------
  // Dev playground faucet. Signs a voucher header for the deterministic
  // `buyer-demo` key so the browser playground can send real chat completions
  // without embedding a wallet. GATED HARD: only reachable when
  // CREDZ_DEV_FAUCET=1 AND the request arrives from loopback. Production
  // deployments never set the env var; the route 404s.
  // ---------------------------------------------------------------------------
  app.post('/v1/dev/voucher', async (req, reply) => {
    if (process.env.CREDZ_DEV_FAUCET !== '1') return sendError(reply, 404, 'not found', 'invalid_request_error', 'not_found');
    const remote = (req.ip ?? '').replace('::ffff:', '');
    if (!['127.0.0.1', '::1', 'localhost'].includes(remote)) {
      return sendError(reply, 403, 'dev faucet is loopback-only', 'authentication_error', 'forbidden');
    }
    const body = (req.body ?? {}) as { cumulative_usdc?: number | string; cumulative_micro?: number | string; nonce?: number | string };
    const buyer = demoSigner('buyer-demo');
    const cumulativeMicro = body.cumulative_micro !== undefined
      ? BigInt(body.cumulative_micro)
      : body.cumulative_usdc !== undefined
        ? BigInt(Math.round(Number(body.cumulative_usdc) * 1_000_000))
        : 5_000_000n; // $5 default cap matching the seed deposit
    const nonce = body.nonce !== undefined ? BigInt(body.nonce) : BigInt(Date.now());
    const domain = voucherDomain(core.chain.chainId, core.chain.verifyingContract);
    const message = { buyer: buyer.signer.address, epochId: BigInt(epochIdAt()), cumulativeUsdc: cumulativeMicro, nonce };
    const signature = await signVoucher(buyer.signer, domain, message);
    const header = encodeVoucherHeader(message, signature);
    return {
      buyer: buyer.signer.address,
      voucher_header: header,
      cumulative_micro: cumulativeMicro.toString(),
      nonce: nonce.toString(),
      epoch_id: message.epochId.toString(),
      warning: 'loopback-dev only; CREDZ_DEV_FAUCET=1',
    };
  });

  // ---------------------------------------------------------------------------
  // Proof-of-ZK bundle verification — the "proofs of zk" transparency endpoint.
  // A node/verifier posts a composed ZkProofBundle (TEE attestation + enclave
  // execution receipt + TOPLOC logit commitment + zkTLS transcript + Sybil
  // nullifier) and the router performs the offline structural verification,
  // reporting the evidence tier and the checks still owed to the oracle root.
  // ---------------------------------------------------------------------------
  app.post('/v1/proofs/verify', async (req, reply) => {
    const body = (req.body ?? {}) as { bundle?: unknown };
    const bundle = (body.bundle ?? body) as Parameters<typeof verifyZkProofBundle>[0];
    if (!bundle || typeof bundle !== 'object' || !('bundleId' in bundle) || !('taskId' in bundle)) {
      return sendError(reply, 400, 'expected a ZkProofBundle object ({ bundleId, taskId, ... })', 'invalid_request_error', 'invalid_bundle');
    }
    const result = verifyZkProofBundle(bundle);
    return {
      object: 'zk_proof_verification',
      bundle_id: String(bundle.bundleId),
      task_id: String(bundle.taskId ?? ''),
      verified: result.ok,
      tier: result.tier,
      checked: result.checked,
      pending: result.pending,
      errors: result.errors,
    };
  });

  // Summary of proof evidence observed by the router: TOPLOC commitments
  // (count + tier histogram) plus the transparency counters posted since boot.
  app.get('/v1/proofs/summary', async () => {
    const audits = core.store.all('SELECT task_id, node_id, profile_id, sampled, passed, max_kl, created_at FROM toploc_audits ORDER BY created_at DESC LIMIT 500') as Array<Record<string, unknown>>;
    const tiers: Record<string, number> = {};
    let verified = 0;
    let sampled = 0;
    for (const c of audits) {
      // An audit row is an observed TOPLOC commitment backed by a verified
      // receipt hash when present; sampled rows were randomly drawn for audit.
      if (c.sampled) sampled += 1;
      const t = c.sampled ? (c.passed ? 'toploc' : 'toploc-failed') : 'toploc-unaudited';
      tiers[t] = (tiers[t] ?? 0) + 1;
      if (c.passed) verified += 1;
    }
    void zkProofTier;
    return {
      object: 'zk_proof_summary',
      components: {
        tee_attestation: 'attest@credz/attest — Nitro COSE_Sign1 + PCR0 pin',
        execution_receipt: 'ES384 enclave-signed receipt (request/response digests)',
        toploc_commitment: 'Fiat-Shamir top-k logprob checkpoints, KL-scored',
        zktls_transcript: 'notary inclusion proof over provider billing/session endpoint',
        sybil_nullifier: 'keccak256(provider, providerUserId, salt) burned on slash',
      },
      evidence_tiers: {
        full: 'TEE + TOPLOC + (receipt | transcript)',
        'tee+toploc': 'TEE + TOPLOC',
        tee: 'TEE attestation only',
        toploc: 'TOPLOC commitment only',
        receipt: 'enclave receipt only',
        none: 'no evidence attached',
      },
      observed: { commitments: audits.length, sampled, verified, tiers },
      verify_endpoint: 'POST /v1/proofs/verify',
      honest_note: 'Composed-evidence proof, not a succinct zk-SNARK — see docs/PROOFS.md',
    };
  });

  // Protocol fee transparency: the 18% escrow + 82% supplier pool on-chain.
  app.get('/v1/chain/fees', async () => {
    const chain = core.config.settlementChain as
      | {
          pendingProtocolFees?: () => Promise<bigint>;
          totalProtocolFeesAccrued?: () => Promise<bigint>;
          totalProtocolFeesWithdrawn?: () => Promise<bigint>;
          totalSupplierPoolFunded?: () => Promise<bigint>;
          treasury?: () => Promise<string>;
          protocolFeeBps?: () => Promise<bigint>;
        }
      | undefined;
    const base = {
      fee_bps: PROTOCOL_FEE_BPS,
      supplier_pool_bps: SUPPLIER_POOL_BPS,
      offchain: {
        protocol_fee_earnings_micro: core.ledger.protocolFeeEarnings().toString(),
        buyer_spend_micro: core.ledger.buyerSpendCumulative().toString(),
      },
    };
    if (!chain?.pendingProtocolFees) return { ...base, on_chain: false };
    try {
      const [pending, accrued, withdrawn, pool, treasury, bps] = await Promise.all([
        chain.pendingProtocolFees(),
        chain.totalProtocolFeesAccrued ? chain.totalProtocolFeesAccrued() : Promise.resolve(null),
        chain.totalProtocolFeesWithdrawn ? chain.totalProtocolFeesWithdrawn() : Promise.resolve(null),
        chain.totalSupplierPoolFunded ? chain.totalSupplierPoolFunded() : Promise.resolve(null),
        chain.treasury ? chain.treasury() : Promise.resolve(null),
        chain.protocolFeeBps ? chain.protocolFeeBps() : Promise.resolve(null),
      ]);
      return {
        ...base,
        on_chain: true,
        pending_protocol_fees_micro: pending.toString(),
        total_protocol_fees_accrued_micro: accrued !== null ? accrued.toString() : null,
        total_protocol_fees_withdrawn_micro: withdrawn !== null ? withdrawn.toString() : null,
        total_supplier_pool_funded_micro: pool !== null ? pool.toString() : null,
        treasury: treasury,
        onchain_fee_bps: bps !== null ? Number(bps) : null,
      };
    } catch (err) {
      return { ...base, on_chain: false, error: (err as Error).message };
    }
  });

  app.get('/v1/chain/epoch/:epochId', async (req, reply) => {
    const epochId = Number((req.params as { epochId: string }).epochId);
    if (!Number.isFinite(epochId)) return sendError(reply, 400, 'invalid epochId');
    const chain = core.config.settlementChain as { epochOf?: (epochId: bigint) => Promise<Record<string, unknown>> } | undefined;
    const local = core.settlement.getSettlement(epochId);
    let onchain: Record<string, unknown> | null = null;
    if (chain?.epochOf) {
      try {
        const e = await chain.epochOf(BigInt(epochId));
        onchain = JSON.parse(JSON.stringify(e, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))) as Record<string, unknown>;
      } catch (err) {
        onchain = { error: (err as Error).message };
      }
    }
    if (!local && !onchain) return sendError(reply, 404, `no settlement for epoch ${epochId}`);
    return {
      epoch_id: epochId,
      local: local
        ? { merkle_root: local.merkleRoot, tree_size: local.treeSize, total_amount_micro: local.totalAmountMicro.toString(), tx_hash: local.txHash, created_at: local.createdAt }
        : null,
      onchain,
    };
  });

  // Operator: finalize a proposed epoch after the challenge window has elapsed.
  app.post('/v1/admin/chain/finalize', async (req, reply) => {
    const body = (req.body ?? {}) as { epoch_id?: number };
    const epochId = body.epoch_id ?? epochIdAt();
    const chain = core.config.settlementChain as { finalizeEpoch?: (epochId: bigint) => Promise<{ txHash: string }> } | undefined;
    if (!chain?.finalizeEpoch) return sendError(reply, 400, 'settlement chain does not support finalizeEpoch');
    try {
      const res = await chain.finalizeEpoch(BigInt(epochId));
      core.store.audit('epoch_finalized', `epoch ${epochId} finalized on-chain (tx ${res.txHash})`, { epochId, txHash: res.txHash });
      return { ok: true, epoch_id: epochId, tx_hash: res.txHash };
    } catch (err) {
      return sendError(reply, 409, `finalize failed: ${(err as Error).message}`);
    }
  });

  // Operator: on-chain slash of a wallet (`slash(wallet, nullifier)`).
  app.post('/v1/admin/chain/slash', async (req, reply) => {
    const body = (req.body ?? {}) as { wallet?: string; nullifier?: string };
    if (!body.wallet || !/^0x[0-9a-fA-F]{40}$/.test(body.wallet)) return sendError(reply, 400, 'wallet (0x address) required');
    const chain = core.config.settlementChain as { slashWallet?: (args: { wallet: `0x${string}`; nullifier?: `0x${string}` }) => Promise<{ txHash: string }> } | undefined;
    if (!chain?.slashWallet) return sendError(reply, 400, 'settlement chain does not support on-chain slashing');
    try {
      const res = await chain.slashWallet({ wallet: body.wallet as `0x${string}`, ...(body.nullifier ? { nullifier: body.nullifier as `0x${string}` } : {}) });
      core.store.audit('wallet_slashed', `wallet ${body.wallet} slashed on-chain (tx ${res.txHash})`, { wallet: body.wallet, nullifier: body.nullifier ?? null, txHash: res.txHash });
      return { ok: true, wallet: body.wallet, tx_hash: res.txHash };
    } catch (err) {
      return sendError(reply, 409, `slash failed: ${(err as Error).message}`);
    }
  });

  // Operator: seize a staker bond on a verified TOPLOC divergence receipt.
  app.post('/v1/admin/chain/slash-toploc', async (req, reply) => {
    const body = (req.body ?? {}) as { wallet?: string; receipt_hash?: string; divergence_kl?: number; min_kl?: number };
    if (!body.wallet || !/^0x[0-9a-fA-F]{40}$/.test(body.wallet)) return sendError(reply, 400, 'wallet (0x address) required');
    if (!body.receipt_hash || !/^0x[0-9a-fA-F]{64}$/.test(body.receipt_hash)) return sendError(reply, 400, 'receipt_hash (bytes32) required');
    if (typeof body.divergence_kl !== 'number' || !Number.isFinite(body.divergence_kl)) return sendError(reply, 400, 'divergence_kl (number) required');
    const chain = core.config.settlementChain as
      | { slashWithToplocReceipt?: (args: { wallet: `0x${string}`; receiptHash: `0x${string}`; divergenceKl: number; minKl?: number }) => Promise<{ txHash: string }> }
      | undefined;
    if (!chain?.slashWithToplocReceipt) return sendError(reply, 400, 'settlement chain does not support TOPLOC receipt slashing');
    try {
      const res = await chain.slashWithToplocReceipt({
        wallet: body.wallet as `0x${string}`,
        receiptHash: body.receipt_hash as `0x${string}`,
        divergenceKl: body.divergence_kl,
        ...(typeof body.min_kl === 'number' ? { minKl: body.min_kl } : {}),
      });
      core.store.audit('toploc_slash_onchain', `staker ${body.wallet} slashed on-chain via TOPLOC receipt ${body.receipt_hash.slice(0, 12)}…`, {
        wallet: body.wallet,
        receiptHash: body.receipt_hash,
        divergenceKl: body.divergence_kl,
        txHash: res.txHash,
      });
      return { ok: true, wallet: body.wallet, receipt_hash: body.receipt_hash, tx_hash: res.txHash };
    } catch (err) {
      return sendError(reply, 409, `slash failed: ${(err as Error).message}`);
    }
  });

  // Staker bond / slash status for a wallet (on-chain view when a chain is wired).
  app.get('/v1/chain/stake/:wallet', async (req, reply) => {
    const wallet = (req.params as { wallet: string }).wallet;
    if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) return sendError(reply, 400, 'wallet must be a 0x address');
    const chain = core.config.settlementChain as
      | {
          stakerBondOf?: (w: `0x${string}`) => Promise<bigint>;
          isSlashed?: (w: `0x${string}`) => Promise<boolean>;
        }
      | undefined;
    const local = core.store.get<{ wallet: string; slashed: number; trust_score: number | null }>(
      'SELECT wallet, slashed, trust_score FROM nodes WHERE lower(wallet) = lower(?) LIMIT 1',
      wallet,
    );
    let bondMicro: string | null = null;
    let slashedOnChain: boolean | null = null;
    let error: string | null = null;
    if (chain?.stakerBondOf) {
      try {
        bondMicro = (await chain.stakerBondOf(wallet as `0x${string}`)).toString();
        if (chain.isSlashed) slashedOnChain = await chain.isSlashed(wallet as `0x${string}`);
      } catch (err) {
        error = (err as Error).message;
      }
    }
    return {
      wallet,
      bond_micro: bondMicro,
      bond_usdc: bondMicro !== null ? microToUsdcString(BigInt(bondMicro)) : null,
      slashed_on_chain: slashedOnChain,
      slashed_locally: local ? local.slashed === 1 : null,
      trust_score: local?.trust_score ?? null,
      chain_configured: !!chain?.stakerBondOf,
      error,
    };
  });

  // Enclave image registry: whether a PCR0 is approved (router-attested).
  app.get('/v1/registry/pcr0/:pcr0', async (req, reply) => {
    const pcr0 = (req.params as { pcr0: string }).pcr0;
    if (!/^0x[0-9a-fA-F]{96}$/.test(pcr0)) return sendError(reply, 400, 'pcr0 must be a 48-byte 0x hex string');
    const chain = core.config.settlementChain as { isValidPcr0?: (hex: string) => Promise<boolean> } | undefined;
    let onchain: boolean | null = null;
    let error: string | null = null;
    if (chain?.isValidPcr0) {
      try {
        onchain = await chain.isValidPcr0(pcr0);
      } catch (err) {
        error = (err as Error).message;
      }
    }
    const tee = (core.config as unknown as { tee?: { expectedPcr0?: string } }).tee;
    const routerPinned = tee?.expectedPcr0 ? tee.expectedPcr0.toLowerCase() === pcr0.toLowerCase() : false;
    return { pcr0, onchain_valid: onchain, router_pinned: routerPinned, error };
  });

  app.post('/v1/admin/coroner/probe', async (req, reply) => {
    const body = (req.body ?? {}) as { session_id?: string; node_id?: string; reason?: string };
    if (!body.session_id) return sendError(reply, 400, 'session_id required');
    const out = await core.coroner.probe({ sessionId: body.session_id, nodeId: body.node_id, reason: body.reason ?? 'manual' });
    return out;
  });

  app.post('/v1/admin/nullifiers/burn', async (req, reply) => {
    const body = (req.body ?? {}) as { nullifier?: string; reason?: string; session_id?: string };
    if (!body.nullifier) return sendError(reply, 400, 'nullifier required');
    core.audit.queueNullifierBurn(body.nullifier, body.reason ?? 'manual', body.session_id ?? '', 'manual');
    return { ok: true };
  });

  // ---------------------------------------------------------------------
  // Files + Batches (OpenAI Batch API compatible)
  // ---------------------------------------------------------------------

  app.post('/v1/files', async (req, reply) => {
    // Accepts (a) OpenAI-style multipart/form-data with `file` + owner fields,
    // (b) JSON { buyer, filename, purpose, content }, or (c) raw text body + headers.
    const ct = String(req.headers['content-type'] ?? '');
    let buyer = (req.headers['x-credz-buyer'] as string | undefined) ?? '';
    let filename = (req.headers['x-filename'] as string | undefined) ?? 'upload.jsonl';
    let purpose = (req.headers['x-purpose'] as string | undefined) ?? 'batch';
    let content = '';
    if (ct.includes('multipart/form-data')) {
      // Header-provided buyer survives plugin field parsing (used by the SDK/OpenAI client
      // which does not send form fields beyond `file`/`purpose`).
      purpose = (req.headers['x-purpose'] as string | undefined) ?? purpose;
      try {
        const parts = req.parts();
        for await (const part of parts) {
          if (part.type === 'file') {
            if (!filename || filename === 'upload.jsonl') filename = part.filename || filename;
            const chunks: Buffer[] = [];
            for await (const chunk of part.file) chunks.push(chunk as Buffer);
            content = Buffer.concat(chunks).toString('utf8');
          } else if (part.fieldname === 'buyer' || part.fieldname === 'owner') {
            buyer = String(part.value ?? buyer);
          } else if (part.fieldname === 'purpose') {
            purpose = String(part.value ?? purpose);
          } else if (part.fieldname === 'filename' || part.fieldname === 'file_name') {
            filename = String(part.value ?? filename);
          }
        }
      } catch (err) {
        return sendError(reply, 400, `invalid multipart upload: ${(err as Error).message}`);
      }
    } else if (ct.includes('application/json')) {
      const body = (req.body ?? {}) as { buyer?: string; filename?: string; purpose?: string; content?: string; owner?: string };
      buyer = body.buyer ?? body.owner ?? buyer;
      filename = body.filename ?? filename;
      purpose = body.purpose ?? purpose;
      content = typeof body.content === 'string' ? body.content : '';
    } else {
      content = typeof req.body === 'string' ? req.body : '';
    }
    if (!content) return sendError(reply, 400, 'file content required');
    if (!/^0x[0-9a-fA-F]{40}$/.test(buyer)) return sendError(reply, 400, 'buyer address required (x-credz-buyer header, multipart `buyer` field, or JSON body)');
    const id = newId('file', 12);
    const lines = content.split('\n').filter((l) => l.trim().length > 0).length;
    core.store.run(
      'INSERT INTO files (id, buyer, filename, purpose, bytes, lines, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id, buyer.toLowerCase(), filename, purpose, Buffer.byteLength(content), lines, content, Date.now(),
    );
    return { id, object: 'file', bytes: Buffer.byteLength(content), created_at: Math.floor(Date.now() / 1000), filename, purpose, status: 'processed', lines };
  });

  app.get('/v1/files', async (req) => {
    const q = (req.query ?? {}) as { buyer?: string };
    const rows = q.buyer
      ? core.store.all('SELECT id, buyer, filename, purpose, bytes, lines, created_at FROM files WHERE buyer = ? ORDER BY created_at DESC LIMIT 100', q.buyer.toLowerCase())
      : core.store.all('SELECT id, buyer, filename, purpose, bytes, lines, created_at FROM files ORDER BY created_at DESC LIMIT 100');
    return { object: 'list', data: rows };
  });

  app.get('/v1/files/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const f = core.store.get<{ id: string; buyer: string; filename: string; purpose: string; bytes: number; lines: number; created_at: number }>(
      'SELECT id, buyer, filename, purpose, bytes, lines, created_at FROM files WHERE id = ?', id);
    if (!f) return sendError(reply, 404, `No such file: ${id}`);
    return { id: f.id, object: 'file', bytes: f.bytes, created_at: Math.floor(f.created_at / 1000), filename: f.filename, purpose: f.purpose, status: 'processed', lines: f.lines };
  });

  app.get('/v1/files/:id/content', async (req, reply) => {
    const { id } = req.params as { id: string };
    const f = core.store.get<{ content: string }>('SELECT content FROM files WHERE id = ?', id);
    if (!f) return sendError(reply, 404, `No such file: ${id}`);
    reply.header('content-type', 'application/jsonl').send(f.content);
    return reply;
  });

  app.post('/v1/batches', async (req, reply) => {
    const body = (req.body ?? {}) as { input_file_id?: string; endpoint?: string; completion_window?: string; metadata?: Record<string, string>; buyer?: string };
    const buyer = body.buyer ?? (req.headers['x-credz-buyer'] as string | undefined);
    if (!buyer) return sendError(reply, 400, 'buyer address required');
    if (!body.input_file_id) return sendError(reply, 400, 'input_file_id required');
    const res = await batch.createBatch({ buyer, inputFileId: body.input_file_id, endpoint: body.endpoint, completionWindow: body.completion_window, metadata: body.metadata });
    if (!res.ok) return sendError(reply, res.status, res.message);
    return res.batch;
  });

  app.get('/v1/batches', async (req) => {
    const q = (req.query ?? {}) as { buyer?: string };
    return { object: 'list', data: batch.listBatches(q.buyer) };
  });

  app.get('/v1/batches/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const b = batch.getBatch(id);
    if (!b) return sendError(reply, 404, `No such batch: ${id}`);
    return b;
  });

  app.post('/v1/batches/:id/cancel', async (req, reply) => {
    const { id } = req.params as { id: string };
    const b = batch.cancelBatch(id);
    if (!b) return sendError(reply, 404, `No such batch: ${id}`);
    return b;
  });

  // OpenAI-compatible toolless conveniences: stream the output/error JSONL directly.
  const sendBatchFile = (reply: FastifyReply, fileId: string | null | undefined) => {
    if (!fileId) return sendError(reply, 404, 'batch has no output file yet');
    const row = core.store.get<{ content: string }>('SELECT content FROM files WHERE id = ?', fileId);
    if (!row) return sendError(reply, 404, 'output file missing');
    return reply.header('content-type', 'application/jsonl').send(row.content);
  };
  app.get('/v1/batches/:id/output', async (req, reply) => {
    const { id } = req.params as { id: string };
    const b = batch.getBatch(id);
    if (!b) return sendError(reply, 404, `No such batch: ${id}`);
    return sendBatchFile(reply, b.output_file_id);
  });
  app.get('/v1/batches/:id/error_output', async (req, reply) => {
    const { id } = req.params as { id: string };
    const b = batch.getBatch(id);
    if (!b) return sendError(reply, 404, `No such batch: ${id}`);
    return sendBatchFile(reply, b.error_file_id);
  });

  // ---------------------------------------------------------------------
  // Chat Completions (streaming + non-streaming)
  // ---------------------------------------------------------------------

  app.post('/v1/chat/completions', async (req, reply) => {
    const body = (req.body ?? {}) as Partial<ChatCompletionRequest>;
    if (!body.model || typeof body.model !== 'string') {
      return sendError(reply, 400, "you must provide a model parameter", 'invalid_request_error', 'model_required', 'model');
    }
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return sendError(reply, 400, "'messages' is required and must be a non-empty array", 'invalid_request_error', 'messages_required', 'messages');
    }
    const spec: ModelSpec | null = resolveModel(body.model);
    if (!spec) {
      return sendError(reply, 404, `The model '${body.model}' does not exist`, 'invalid_request_error', 'model_not_found', 'model');
    }
    // Verify voucher header
    const voucherHeader = req.headers[HEADER_VOUCHER] as string | undefined;
    const verified = await core.verifyVoucherHeader(voucherHeader);
    if (!verified.ok) {
      return sendError(reply, verified.status, verified.message, 'authentication_error', 'invalid_voucher');
    }
    const buyer = verified.voucher.buyer;
    void buyer;
    const request: ChatCompletionRequest = { ...(body as ChatCompletionRequest), stream: body.stream !== false };
    const streaming = request.stream === true;
    const id = chatCompletionId();
    const created = Math.floor(Date.now() / 1000);

    // Rough precheck: buyer available balance
    const buyerInfo = core.getBuyer(buyer);
    if (!buyerInfo || buyerInfo.availableMicro <= 0n) {
      return sendError(reply, 402, 'Insufficient balance — deposit USDC to continue', 'insufficient_quota', 'insufficient_quota');
    }

    const confidential = String(req.headers[HEADER_CONFIDENTIAL] ?? '') === '1' || String(req.headers[HEADER_CONFIDENTIAL] ?? '').toLowerCase() === 'true';

    if (!streaming) {
      const res = await core.dispatchTask({ request: { ...request, stream: false }, model: spec, buyer, kind: 'chat', confidential });
      if (res.error) return sendError(reply, res.error.status >= 400 && res.error.status < 600 ? res.error.status : 502, res.error.message, 'server_error', 'dispatch_failed');
      const usage = { prompt_tokens: res.usage.inputTokens, completion_tokens: res.usage.outputTokens, total_tokens: res.usage.inputTokens + res.usage.outputTokens };
      const out: ChatCompletionResponse = {
        id,
        object: 'chat.completion',
        created,
        model: spec.id,
        system_fingerprint: 'credz-router-v1',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: res.parsed.content,
              ...(res.parsed.toolCalls ? { tool_calls: res.parsed.toolCalls } : {}),
            },
            logprobs: null,
            finish_reason: res.parsed.finishReason,
          },
        ],
        usage,
        credz: res.route
          ? {
              engine: res.route.engine,
              task_id: id,
              discount_bps: core.config.buyerDiscountBps,
              ...(res.tier ? { tier: res.tier } : {}),
              ...(res.escalated !== undefined ? { escalated: res.escalated } : {}),
              ...(res.draftModel ? { draft_model: res.draftModel } : {}),
            }
          : undefined,
      };
      return out;
    }

    // Streaming path: hijack the raw response and write SSE frames.
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    raw.write(sseChunkLine(makeDeltaChunk({ id, created, model: spec.id, role: 'assistant', content: '' })));
    let closed = false;
    req.raw.on('close', () => { closed = true; });

    // On-the-fly fence stripping when the router compiled an XML wrapper.
    // We only enable it when the request asks for JSON or tools on a consumer engine;
    // the router doesn't know the engine until dispatch, so we conservatively
    // strip fences when the request asked for JSON/tools (fences are stripped
    // by finalizeCompletion for cloud too in JSON mode).
    const wantsJson = request.response_format?.type === 'json_object' || request.response_format?.type === 'json_schema';
    const wantsTools = Array.isArray(request.tools) && request.tools.length > 0;
    const stripper = new FenceStripper(wantsJson || wantsTools);

    const writeChunk = (frame: unknown) => {
      if (closed || raw.writableEnded) return;
      raw.write(sseChunkLine(frame));
    };

    try {
      const res = await core.dispatchTask({
        request,
        model: spec,
        buyer,
        kind: 'chat',
        confidential,
        onChunk: (text) => {
          const clean = stripper.push(text);
          if (clean) writeChunk(makeDeltaChunk({ id, created, model: spec.id, content: clean }));
        },
      });

      // Commit-boundary preemption (V2.1): the stream had already emitted bytes
      // and no prefix-continuation route could finish it. Close cleanly with
      // `finish_reason: "upstream_preempted"` — the buyer was charged $0 (no
      // ledger entry was recorded) and standard SDK retry logic will resend.
      if (res.preempted) {
        const tailP = stripper.end();
        if (tailP) writeChunk(makeDeltaChunk({ id, created, model: spec.id, content: tailP }));
        writeChunk(makeFinishChunk({ id, created, model: spec.id, finishReason: 'upstream_preempted' }));
        raw.write(SSE_DONE);
        raw.end();
        return;
      }

      if (res.error || (!res.parsed.content && !res.parsed.toolCalls)) {
        // If we already started a 200 stream we can only send an SSE error frame then close.
        if (!raw.writableEnded) {
          raw.write(`data: ${JSON.stringify(errorBody(res.error?.message ?? 'stream failed', 'server_error', 'dispatch_failed'))}\n\n`);
          raw.write(SSE_DONE);
          raw.end();
        }
        return;
      }

      // Flush the fence stripper's held-back tail (it retains up to 4 chars
      // to detect a closing ``` fence).
      const tail = stripper.end();
      if (tail) writeChunk(makeDeltaChunk({ id, created, model: spec.id, content: tail }));

      if (res.parsed.toolCalls) {
        writeChunk(makeToolCallsChunk({ id, created, model: spec.id, toolCalls: res.parsed.toolCalls }));
      }
      writeChunk(makeFinishChunk({ id, created, model: spec.id, finishReason: res.parsed.finishReason }));
      if (request.stream_options?.include_usage) {
        writeChunk(makeUsageChunk({ id, created, model: spec.id, promptTokens: res.usage.inputTokens, completionTokens: res.usage.outputTokens }));
      }
      raw.write(SSE_DONE);
      raw.end();
    } catch (err) {
      logger.error(`stream error: ${(err as Error).message}`);
      if (!raw.writableEnded) {
        raw.write(`data: ${JSON.stringify(errorBody((err as Error).message, 'server_error', 'stream_error'))}\n\n`);
        raw.write(SSE_DONE);
        raw.end();
      }
    }
  });

  // Legacy /v1/completions shim: maps prompt → chat.
  app.post('/v1/completions', async (req, reply) => {
    const body = (req.body ?? {}) as { model?: string; prompt?: string | string[]; max_tokens?: number; temperature?: number; stream?: boolean };
    if (!body.model) return sendError(reply, 400, 'model required');
    const prompt = Array.isArray(body.prompt) ? body.prompt.join('\n') : body.prompt ?? '';
    const chatReq: ChatCompletionRequest = {
      model: body.model,
      messages: [{ role: 'user', content: prompt }],
      ...(body.max_tokens ? { max_tokens: body.max_tokens } : {}),
      ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
      stream: false,
    };
    const voucherHeader = req.headers[HEADER_VOUCHER] as string | undefined;
    const verified = await core.verifyVoucherHeader(voucherHeader);
    if (!verified.ok) return sendError(reply, verified.status, verified.message, 'authentication_error', 'invalid_voucher');
    const spec = resolveModel(body.model);
    if (!spec) return sendError(reply, 404, `The model '${body.model}' does not exist`);
    const res = await core.dispatchTask({ request: chatReq, model: spec, buyer: verified.voucher.buyer, kind: 'chat' });
    if (res.error) return sendError(reply, 502, res.error.message, 'server_error', 'dispatch_failed');
    return {
      id: newId('cmpl', 12),
      object: 'text_completion',
      created: Math.floor(Date.now() / 1000),
      model: spec.id,
      choices: [{ text: res.parsed.content ?? '', index: 0, logprobs: null, finish_reason: res.parsed.finishReason }],
      usage: { prompt_tokens: res.usage.inputTokens, completion_tokens: res.usage.outputTokens, total_tokens: res.usage.inputTokens + res.usage.outputTokens },
    };
  });

  // ---------------------------------------------------------------------
  // V2.1: PTU pull-only connector endpoints (in-VPC sidecar → outbound poll)
  //   POST /v1/internal/ptu/poll      { nodeId, utilization, inFlight, maxConcurrent, models }
  //        → { lease: { leaseId, model, prompt } | null, preempt, pollAfterMs }
  //   POST /v1/internal/ptu/complete  { leaseId, result?, preempted?, error? }
  //   GET  /v1/internal/ptu/stats
  // The sidecar dials OUT; no inbound connectivity to the enterprise VPC is needed.
  // ---------------------------------------------------------------------

  app.post('/v1/internal/ptu/poll', async (req, reply) => {
    const body = (req.body ?? {}) as { nodeId?: string; utilization?: number; inFlight?: number; maxConcurrent?: number; models?: string[] };
    if (!body.nodeId) return sendError(reply, 400, 'nodeId required');
    const out = core.ptu.poll(body.nodeId, {
      utilization: typeof body.utilization === 'number' ? body.utilization : 0,
      inFlight: typeof body.inFlight === 'number' ? body.inFlight : 0,
      maxConcurrent: typeof body.maxConcurrent === 'number' ? body.maxConcurrent : 4,
      models: Array.isArray(body.models) ? body.models : [],
    });
    return out;
  });

  app.post('/v1/internal/ptu/complete', async (req, reply) => {
    const body = (req.body ?? {}) as {
      leaseId?: string;
      result?: { text?: string; usage?: { inputTokens?: number; outputTokens?: number }; finishReason?: string; upstreamStatus?: number; logprobs?: Array<{ token: string; logprob: number; top_logprobs?: Array<{ token: string; logprob: number }> }> };
      preempted?: boolean;
      error?: string;
    };
    if (!body.leaseId) return sendError(reply, 400, 'leaseId required');
    const ok = core.ptu.complete(
      body.leaseId,
      body.result ? { text: String(body.result.text ?? ''), usage: body.result.usage, finishReason: body.result.finishReason, upstreamStatus: body.result.upstreamStatus, ...(body.result.logprobs ? { logprobs: body.result.logprobs } : {}) } : null,
      { ...(body.preempted ? { preempted: true } : {}), ...(body.error ? { error: body.error } : {}) },
    );
    return { ok };
  });

  app.get('/v1/internal/ptu/stats', async () => ({ ...core.ptu.stats(), connectors: core.ptu.listConnectors() }));

  // ---------------------------------------------------------------------
  // V2 observability: cascade, TEE attestations, TOPLOC audits, PTU
  // ---------------------------------------------------------------------
  app.get('/v1/attestations', async () => ({ object: 'list', data: core.listAttestations() }));

  app.get('/v1/toploc/audits', async (req) => {
    const limit = Math.min(200, Number((req.query as { limit?: string }).limit ?? '50') || 50);
    const rows = core.store.all(
      'SELECT id, task_id, node_id, profile_id, sampled, passed, max_kl, reason, receipt_hash, created_at FROM toploc_audits ORDER BY id DESC LIMIT ?',
      limit,
    );
    const stats = core.store.get<{ total: number; passed: number; failed: number }>(
      'SELECT COUNT(*) AS total, SUM(CASE WHEN passed = 1 THEN 1 ELSE 0 END) AS passed, SUM(CASE WHEN passed = 0 THEN 1 ELSE 0 END) AS failed FROM toploc_audits',
    );
    return { object: 'list', data: rows, stats: stats ?? { total: 0, passed: 0, failed: 0 } };
  });

  app.get('/v1/cascade/stats', async () => {
    const rows = core.store.all<{ route_tier: string; n: number }>(
      'SELECT route_tier, COUNT(*) AS n FROM tasks WHERE kind = ? AND route_tier IS NOT NULL GROUP BY route_tier',
      'chat',
    );
    const counts: Record<string, number> = { tier1: 0, tier2: 0, direct: 0 };
    for (const r of rows) counts[r.route_tier] = r.n;
    const preempted = core.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM tasks WHERE preempted = 1')?.n ?? 0;
    const total = counts.tier1 + counts.tier2;
    return {
      counts,
      escalationRate: total > 0 ? counts.tier2 / total : 0,
      preemptedTasks: preempted,
      cascadeEnabled: core.config.cascadeEnabled,
      thresholds: { tauGlobal: core.config.cascadeTauGlobal, tauMargin: core.config.cascadeTauMargin, toplocAuditRate: core.config.toplocAuditRate },
    };
  });

  app.get('/v1/ptu/leases', async () => ({
    ...core.ptu.stats(),
    connectors: core.ptu.listConnectors(),
  }));

  // Lightweight dashboard metrics aggregation for the UI
  app.get('/v1/dashboard', async () => {
    const epochId = epochIdAt();
    const st = core.stats();
    const recentTasks = core.store.all('SELECT id, model, engine, status, input_tokens, output_tokens, total_ms, ttft_ms, is_canary, created_at FROM tasks ORDER BY created_at DESC LIMIT 40');
    const recentCanaries = core.store.all('SELECT id, category, passed, similarity, reason, node_id, created_at FROM canaries ORDER BY created_at DESC LIMIT 20');
    const nodes = core.listNodes();
    const sessions = core.listSessions();
    const settlements = core.settlement.listSettlements(10);
    const ledger = core.ledger.recent(40);
    const cascadeRows = core.store.all<{ route_tier: string; n: number }>(
      'SELECT route_tier, COUNT(*) AS n FROM tasks WHERE kind = ? AND route_tier IS NOT NULL GROUP BY route_tier',
      'chat',
    );
    const cascadeCounts: Record<string, number> = { tier1: 0, tier2: 0, direct: 0 };
    for (const r of cascadeRows) cascadeCounts[r.route_tier] = r.n;
    const toplocStats = core.store.get<{ total: number; passed: number; failed: number; max_kl: number | null }>(
      'SELECT COUNT(*) AS total, SUM(CASE WHEN passed = 1 THEN 1 ELSE 0 END) AS passed, SUM(CASE WHEN passed = 0 THEN 1 ELSE 0 END) AS failed, MAX(max_kl) AS max_kl FROM toploc_audits',
    );
    return {
      epoch_id: epochId,
      stats: st,
      v2: {
        cascade: {
          counts: cascadeCounts,
          escalationRate: cascadeCounts.tier1 + cascadeCounts.tier2 > 0 ? cascadeCounts.tier2 / (cascadeCounts.tier1 + cascadeCounts.tier2) : 0,
          enabled: core.config.cascadeEnabled,
          thresholds: { tauGlobal: core.config.cascadeTauGlobal, tauMargin: core.config.cascadeTauMargin, toplocAuditRate: core.config.toplocAuditRate },
        },
        toploc: toplocStats ?? { total: 0, passed: 0, failed: 0, max_kl: null },
        attestations: core.listAttestations(),
        ptu: { ...core.ptu.stats(), connectors: core.ptu.listConnectors() },
        chain: (() => {
          const sc = core.config.settlementChain as { chain?: { id: number; name?: string }; clearinghouse?: string; enclaveRegistry?: string } | undefined;
          const latestOnchain = core.store.get<{ epoch_id: number; tx_hash: string | null; merkle_root: string; created_at: number }>(
            'SELECT epoch_id, tx_hash, merkle_root, created_at FROM settlements WHERE tx_hash IS NOT NULL ORDER BY epoch_id DESC LIMIT 1',
          );
          return {
            configured: !!core.config.settlementChain,
            on_chain: !!sc,
            chain_id: sc?.chain?.id ?? core.chain.chainId,
            clearinghouse: sc?.clearinghouse ?? null,
            enclave_registry: sc?.enclaveRegistry ?? null,
            verified_contract: core.chain.verifyingContract,
            latest_onchain_settlement: latestOnchain ?? null,
          };
        })(),
        protocol: {
          fee_bps: PROTOCOL_FEE_BPS,
          supplier_pool_bps: SUPPLIER_POOL_BPS,
          fee_model: '18% accrued on-chain at voucher consumption -> treasury withdrawProtocolFees; 82% supplier claim pool',
          split_bps: { minter: REVENUE_SPLIT_BPS.minter, staker: REVENUE_SPLIT_BPS.staker, audit: REVENUE_SPLIT_BPS.audit, treasury: REVENUE_SPLIT_BPS.treasury },
        },
        chain_fees: (() => {
          const sc = core.config.settlementChain as
            | {
                pendingProtocolFees?: () => Promise<bigint>;
                totalProtocolFeesAccrued?: () => Promise<bigint>;
                totalSupplierPoolFunded?: () => Promise<bigint>;
              }
            | undefined;
          return sc?.pendingProtocolFees ? { available: true } : { available: false };
        })(),
        code: { version: '2.3.0', url: 'https://github.com/soggybiscuits02/credz.ai' },
      },
      economy: (() => {
        const s = (st as { settlement: Record<string, unknown> }).settlement;
        const toMicro = (v: unknown): bigint => (typeof v === 'bigint' ? v : BigInt(String(v ?? '0')));
        return {
          buyer_spend_usdc: microToUsdcString(toMicro(s.totalBuyerSpendMicro)),
          minter_usdc: microToUsdcString(toMicro(s.totalMinterMicro)),
          staker_usdc: microToUsdcString(toMicro(s.totalStakerMicro)),
          audit_usdc: microToUsdcString(toMicro(s.totalAuditMicro)),
          treasury_usdc: microToUsdcString(toMicro(s.totalTreasuryMicro)),
        };
      })(),
      nodes,
      sessions,
      recent_tasks: recentTasks,
      recent_canaries: recentCanaries,
      settlements,
      ledger,
    };
  });

  // Serialize BigInt values as strings in every JSON response.
  app.setReplySerializer((payload) => JSON.stringify(payload, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));

  // Global error handler: never leak stack traces to buyers.
  app.setErrorHandler((err: unknown, _req, reply) => {
    const e = err as { message?: string; statusCode?: number };
    logger.warn(`api error: ${e.message ?? String(err)}`);
    const status = typeof e.statusCode === 'number' ? e.statusCode : 500;
    reply.code(status).send(errorBody(e.message || 'internal error', status >= 500 ? 'server_error' : 'invalid_request_error', null));
  });

  return {
    app,
    batch,
    listen(port = 0, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        app
          .listen({ port, host })
          .then(() => {
            const addr = app.server.address();
            const actualPort = typeof addr === 'object' && addr ? addr.port : port;
            resolve({ port: actualPort, url: `${opts.tls ? 'https' : 'http'}://${host}:${actualPort}` });
          })
          .catch(reject);
      });
    },
    close: () => app.close(),
  };
}
