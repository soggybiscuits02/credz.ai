/**
 * BYOK provider + production-hardening tests:
 *  - `byok` session registration (core + HTTP surface)
 *  - fail-closed admin auth (`requireAdminToken` refuses to boot without a token)
 *  - `GET /v1/metrics` Prometheus exposition
 *  - vault key injection (RouterConfig.vaultKey + CREDZ_VAULT_* env) — the
 *    KMS/HSM injection point; injected keys are never persisted to kv.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger, demoSigner, generateBoxKeyPair } from '@credz/shared';
import { RouterCore, createApiServer, type ApiServer } from '../src/index.js';

const logger = createLogger('test-byok-hardening', 'silent');
const VERIFYING_CONTRACT = '0x1111111111111111111111111111111111111111' as const;
const minter = demoSigner('byok-minter');

let core: RouterCore;
let api: ApiServer;
let apiUrl: string;

function makeCore(over: Record<string, unknown> = {}): RouterCore {
  return new RouterCore({
    endpoints: { openai: 'http://127.0.0.1:1', anthropic: 'http://127.0.0.1:1', copilot: 'http://127.0.0.1:1', cloud: 'http://127.0.0.1:1' },
    chain: { chainId: 8453, verifyingContract: VERIFYING_CONTRACT },
    treasuryWallet: demoSigner('byok-treasury').signer.address,
    allowUnverifiedSessions: true,
    canaryRate: 0,
    logger,
    ...over,
  } as never);
}

before(async () => {
  core = makeCore();
  api = createApiServer({ core, logger });
  apiUrl = (await api.listen(0, '127.0.0.1')).url;
});

after(async () => {
  await api.close();
});

test('byok session registration: core maps provider byok -> engine byok', () => {
  const result = core.registerSession({
    provider: 'byok',
    minterWallet: minter.signer.address,
    credentials: { apiKey: 'sk-byok-test', baseUrl: 'https://api.example.com/v1' },
    providerUserId: 'byok-user-1',
    models: ['gpt-4o'],
    quotaRequests: 1000,
    quotaWindowSeconds: 3600,
    minJitterMs: 0,
  });
  assert.equal(result.provider, 'byok');
  assert.equal(result.engine, 'byok');
  assert.equal(result.status, 'ACTIVE');
});

test('byok session registration: POST /v1/sessions accepts provider byok', async () => {
  const res = await fetch(`${apiUrl}/v1/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      provider: 'byok',
      minter_wallet: minter.signer.address,
      credentials: { apiKey: 'sk-byok-test-2', baseUrl: 'https://api.example.com/v1' },
      provider_user_id: 'byok-user-2',
      models: ['gpt-4o'],
      quota_requests: 1000,
      quota_window_seconds: 3600,
      min_jitter_ms: 0,
    }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { provider: string; engine: string; status: string };
  assert.equal(body.provider, 'byok');
  assert.equal(body.engine, 'byok');
  assert.equal(body.status, 'ACTIVE');
});

test('production hardening: requireAdminToken fails closed without a token', () => {
  const bare = makeCore();
  assert.throws(
    () => createApiServer({ core: bare, logger, requireAdminToken: true }),
    /refusing to start: CREDZ_REQUIRE_ADMIN_TOKEN=1/,
  );
  // With a token configured it boots fine.
  const ok = createApiServer({ core: bare, logger, requireAdminToken: true, adminToken: 'secret' });
  void ok.close();
});

test('production hardening: GET /v1/metrics exposes Prometheus text', async () => {
  const res = await fetch(`${apiUrl}/v1/metrics`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/plain/);
  const text = await res.text();
  assert.match(text, /credz_router_up 1/);
  assert.match(text, /credz_sessions_active \d+/);
  assert.match(text, /credz_sessions_total \d+/);
  assert.match(text, /credz_nodes_connected \d+/);
  assert.match(text, /credz_buyers_total \d+/);
  assert.match(text, /credz_deposits_micro_usdc \d+/);
  assert.match(text, /credz_settlements_total \d+/);
  assert.match(text, /credz_tokens_total \d+/);
  assert.match(text, /credz_canaries_failed \d+/);
  assert.match(text, /credz_toploc_audits_failed \d+/);
});

test('production hardening: injected vault key is used and never persisted to kv', () => {
  const kp = generateBoxKeyPair();
  const injected = makeCore({ vaultKey: kp });
  const sealed = injected.vault.seal({ apiKey: 'sk-secret' }, 'session:test');
  assert.deepEqual(injected.vault.open(sealed, 'session:test'), { apiKey: 'sk-secret' });
  // The injected private key must not land in the store kv (KMS/HSM posture).
  assert.equal(injected.store.getKv('vault.privateKey'), null);
  assert.equal(injected.store.getKv('vault.publicKey'), null);
});

test('production hardening: vault key from CREDZ_VAULT_* env is used', () => {
  const kp = generateBoxKeyPair();
  process.env.CREDZ_VAULT_PUBLIC_KEY = kp.publicKey;
  process.env.CREDZ_VAULT_PRIVATE_KEY = kp.privateKey;
  try {
    const fromEnv = makeCore();
    const sealed = fromEnv.vault.seal({ apiKey: 'sk-env' }, 'session:env');
    assert.deepEqual(fromEnv.vault.open(sealed, 'session:env'), { apiKey: 'sk-env' });
    assert.equal(fromEnv.store.getKv('vault.privateKey'), null);
  } finally {
    delete process.env.CREDZ_VAULT_PUBLIC_KEY;
    delete process.env.CREDZ_VAULT_PRIVATE_KEY;
  }
});

test('production hardening: half-configured vault env fails loudly', () => {
  process.env.CREDZ_VAULT_PUBLIC_KEY = 'only-public';
  try {
    assert.throws(() => makeCore(), /both CREDZ_VAULT_PUBLIC_KEY and CREDZ_VAULT_PRIVATE_KEY must be set together/);
  } finally {
    delete process.env.CREDZ_VAULT_PUBLIC_KEY;
  }
});
