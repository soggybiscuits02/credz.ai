/**
 * V3 integration tests: API security hardening (admin token, security headers,
 * rate limit), EIP-712 signed deposits, the 18% protocol-fee surface
 * (/v1/chain/fees + dashboard protocol block), and the PTU tunnel engine.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger, demoSigner, voucherDomain, signDepositAuth, resolveModel, buildZkProofBundle, zkNullifierFor, PROTOCOL_FEE_BPS, SUPPLIER_POOL_BPS, REVENUE_SPLIT_BPS } from '@credz/shared';
import { MockProviderState, createMockProviderServer, type MockProviderServer } from '../../mock-provider/src/index.js';
import { StakerNode } from '../../node/src/index.js';
import { RouterCore, createApiServer, type ApiServer } from '../src/index.js';

const logger = createLogger('test-v3', 'silent');
const VERIFYING_CONTRACT = '0x1111111111111111111111111111111111111111' as const;
const ADMIN_TOKEN = 'test-admin-secret-123';
const CHAIN_ID = 8453;

let providerState: MockProviderState;
let providerServer: MockProviderServer;
let providerUrl: string;

let core: RouterCore;
let api: ApiServer;
let apiUrl: string;
let gw: { port: number };
let node: StakerNode;

let core2: RouterCore;
let api2: ApiServer;
let api2Url: string;
let gw2: { port: number };
let node2: StakerNode;

const buyer = demoSigner('v3-buyer');
const minter = demoSigner('v3-minter');

before(async () => {
  providerState = new MockProviderState({ quota: { cloud: { requests: 10000, windowSeconds: 3600 } } });
  providerServer = createMockProviderServer({ state: providerState, chunkDelayMs: 0, wordsPerChunk: 16 });
  providerUrl = (await providerServer.listen(0, '127.0.0.1')).url;

  // ---- Stack 1: admin token + signed deposits + rate limit -------------------
  core = new RouterCore({
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    chain: { chainId: CHAIN_ID, verifyingContract: VERIFYING_CONTRACT },
    treasuryWallet: demoSigner('v3-treasury').signer.address,
    auditWallet: demoSigner('v3-audit').signer.address,
    allowUnverifiedSessions: true,
    canaryRate: 0,
    providerQuotas: { cloud: { requests: 10000, windowSeconds: 3600, minJitterMs: 0 } },
    requireSignedDeposits: true,
    logger,
  });
  const g1 = await core.startGateway(0, '127.0.0.1');
  gw = { port: g1.port };
  api = createApiServer({ core, logger, adminToken: ADMIN_TOKEN });
  apiUrl = (await api.listen(0, '127.0.0.1')).url;

  // ---- Stack 2: unauthenticated admin (dev default) + rate limiting ---------
  core2 = new RouterCore({
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    chain: { chainId: CHAIN_ID, verifyingContract: VERIFYING_CONTRACT },
    treasuryWallet: demoSigner('v3-treasury').signer.address,
    auditWallet: demoSigner('v3-audit').signer.address,
    allowUnverifiedSessions: true,
    canaryRate: 0,
    providerQuotas: { cloud: { requests: 10000, windowSeconds: 3600, minJitterMs: 0 } },
    logger,
  });
  const g2 = await core2.startGateway(0, '127.0.0.1');
  gw2 = { port: g2.port };
  api2 = createApiServer({ core: core2, logger, rateLimit: { capacity: 3, refillPerSecond: 0.001 } });
  api2Url = (await api2.listen(0, '127.0.0.1')).url;

  // A cloud session + node so a request can be served and fees accounted.
  const acct = (await fetch(`${providerUrl}/admin/accounts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'cloud' }),
  }).then((r) => r.json())) as { account: { id: string; sessionToken: string } };
  core.registerSession({
    provider: 'cloud',
    minterWallet: minter.signer.address,
    credentials: { apiKey: acct.account.sessionToken, baseUrl: providerUrl },
    providerUserId: acct.account.id,
    models: ['gpt-4o'],
    quotaRequests: 10_000,
    quotaWindowSeconds: 3600,
    minJitterMs: 0,
  });
  core2.registerSession({
    provider: 'cloud',
    minterWallet: minter.signer.address,
    credentials: { apiKey: acct.account.sessionToken, baseUrl: providerUrl },
    providerUserId: acct.account.id,
    models: ['gpt-4o'],
    quotaRequests: 10_000,
    quotaWindowSeconds: 3600,
    minJitterMs: 0,
  });
  node = new StakerNode({
    wallet: demoSigner('v3-node').signer.address,
    gatewayHost: '127.0.0.1',
    gatewayPort: gw.port,
    engines: ['cloud'],
    slots: [],
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    logger,
  });
  await node.start();
  for (let i = 0; i < 100 && !node.isConnected; i++) await new Promise((r) => setTimeout(r, 20));
  node2 = new StakerNode({
    wallet: demoSigner('v3-node-2').signer.address,
    gatewayHost: '127.0.0.1',
    gatewayPort: gw2.port,
    engines: ['cloud'],
    slots: [],
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    logger,
  });
  await node2.start();
  for (let i = 0; i < 100 && !node2.isConnected; i++) await new Promise((r) => setTimeout(r, 20));
});

after(async () => {
  await node?.stop().catch(() => undefined);
  await node2?.stop().catch(() => undefined);
  await api?.close().catch(() => undefined);
  await api2?.close().catch(() => undefined);
  core?.close();
  core2?.close();
  await providerServer?.close().catch(() => undefined);
});

// ---------------------------------------------------------------------------
// Security hardening
// ---------------------------------------------------------------------------

test('v3 security: admin routes require the bearer token when configured', async () => {
  // No token → 401
  const noAuth = await fetch(`${apiUrl}/v1/admin/quota/reset`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(noAuth.status, 401);
  const body = (await noAuth.json()) as { error?: { type?: string } };
  assert.equal(body.error?.type, 'authentication_error');

  // Wrong token → 401
  const bad = await fetch(`${apiUrl}/v1/admin/quota/reset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token' },
    body: '{}',
  });
  assert.equal(bad.status, 401);

  // Correct bearer → 200
  const ok = await fetch(`${apiUrl}/v1/admin/quota/reset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN_TOKEN}` },
    body: '{}',
  });
  assert.equal(ok.status, 200);

  // x-credz-admin-token header is accepted too
  const okHeader = await fetch(`${apiUrl}/v1/admin/quota/reset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-credz-admin-token': ADMIN_TOKEN },
    body: '{}',
  });
  assert.equal(okHeader.status, 200);

  // Public routes stay open (no token needed)
  const health = await fetch(`${apiUrl}/v1/health`);
  assert.equal(health.status, 200);
  const dash = await fetch(`${apiUrl}/v1/dashboard`);
  assert.equal(dash.status, 200);
});

test('v3 security: security headers are present on every response', async () => {
  const res = await fetch(`${apiUrl}/v1/health`);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'self'/);
  assert.equal(res.headers.get('x-credz-version'), '2.3.0');
});

test('v3 security: rate limiter throttles mutating traffic when enabled', async () => {
  // Stack 2 has capacity 3 refilling at 0.001/s.
  const statuses: number[] = [];
  for (let i = 0; i < 5; i++) {
    const r = await fetch(`${api2Url}/v1/deposit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ buyer: buyer.signer.address, amount_micro: '1000000' }),
    });
    statuses.push(r.status);
  }
  assert.ok(statuses.some((s) => s === 429), `expected a 429 in ${JSON.stringify(statuses)}`);
  assert.ok(statuses.some((s) => s === 200), 'first requests succeed');
  // GET is never rate-limited
  const health = await fetch(`${api2Url}/v1/health`);
  assert.equal(health.status, 200);
});

// ---------------------------------------------------------------------------
// Signed deposits
// ---------------------------------------------------------------------------

test('v3 deposits: DepositAuth signature is required when configured', async () => {
  // Missing signature → 401
  const unsigned = await fetch(`${apiUrl}/v1/deposit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ buyer: buyer.signer.address, amount_micro: '5000000' }),
  });
  assert.equal(unsigned.status, 401);
  const ub = (await unsigned.json()) as { error?: { code?: string } };
  assert.equal(ub.error?.code, 'deposit_signature_required');

  // Valid signature → 200 + buyer credited
  const domain = voucherDomain(CHAIN_ID, VERIFYING_CONTRACT);
  const message = { buyer: buyer.signer.address, amountMicro: 5_000_000n, nonce: 1n, deadline: BigInt(Date.now() + 60_000) };
  const sig = await signDepositAuth(buyer.signer, domain, message);
  const signed = await fetch(`${apiUrl}/v1/deposit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      buyer: buyer.signer.address,
      amount_micro: '5000000',
      nonce: '1',
      deadline: message.deadline.toString(),
      signature: sig,
    }),
  });
  assert.equal(signed.status, 200, await signed.clone().text());
  const j = (await signed.json()) as { deposit_micro: string };
  assert.equal(j.deposit_micro, '5000000');
  const me = (await fetch(`${apiUrl}/v1/me?buyer=${buyer.signer.address}`).then((r) => r.json())) as { available_micro: string };
  assert.equal(me.available_micro, '5000000');

  // A signature from a different signer is rejected
  const wrongSig = await signDepositAuth(demoSigner('v3-attacker').signer, domain, message);
  const forged = await fetch(`${apiUrl}/v1/me?buyer=${buyer.signer.address}`);
  assert.equal(forged.status, 200);
  const forgedDep = await fetch(`${apiUrl}/v1/deposit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ buyer: buyer.signer.address, amount_micro: '5000000', nonce: '2', deadline: message.deadline.toString(), signature: wrongSig }),
  });
  assert.equal(forgedDep.status, 401);
});

// ---------------------------------------------------------------------------
// 18% fee surface
// ---------------------------------------------------------------------------

test('v3 fee: /v1/chain/fees reports the immutable 18% fee + off-chain mirror', async () => {
  const res = await fetch(`${apiUrl}/v1/chain/fees`);
  assert.equal(res.status, 200);
  const j = (await res.json()) as { fee_bps: number; supplier_pool_bps: number; offchain: { protocol_fee_earnings_micro: string; buyer_spend_micro: string } };
  assert.equal(j.fee_bps, 1800);
  assert.equal(j.supplier_pool_bps, 8200);
  assert.equal(j.fee_bps, PROTOCOL_FEE_BPS);
  assert.equal(j.supplier_pool_bps, SUPPLIER_POOL_BPS);
  assert.equal(j.fee_bps + j.supplier_pool_bps, 10_000);
  assert.equal(REVENUE_SPLIT_BPS.treasury, PROTOCOL_FEE_BPS);
  assert.equal(typeof j.offchain.protocol_fee_earnings_micro, 'string');
});

test('v3 fee: dashboard exposes the protocol block and 18/82 split', async () => {
  const d = (await fetch(`${apiUrl}/v1/dashboard`).then((r) => r.json())) as {
    v2: { protocol: { fee_bps: number; supplier_pool_bps: number; split_bps: Record<string, number> }; chain_fees: { available: boolean } };
  };
  assert.equal(d.v2.protocol.fee_bps, 1800);
  assert.equal(d.v2.protocol.supplier_pool_bps, 8200);
  assert.equal(d.v2.protocol.split_bps.treasury, 1800);
  assert.equal(typeof d.v2.protocol.fee_model, 'string');
  assert.equal(typeof d.v2.chain_fees.available, 'boolean');
});

test('v3 fee: ledger computes supplier-excluded cumulative + fee earnings', () => {
  const treasury = demoSigner('v3-treasury').signer.address;
  const audit = demoSigner('v3-audit').signer.address;
  // Record one task and verify ledger helpers agree with the 18/82 split.
  const taskId = `tsk_v3_${Date.now()}`;
  const spec = resolveModel('gpt-4o');
  assert.ok(spec, 'gpt-4o is in the model registry');
  const breakdown = core.ledger.recordTaskEarnings({
    epochId: 1,
    taskId,
    buyer: buyer.signer.address,
    minterWallet: minter.signer.address,
    stakerWallet: node.config.wallet as `0x${string}`,
    spec: spec!,
    usage: { inputTokens: 1000, outputTokens: 500 } as never,
  });
  const supplierCum = core.ledger.supplierCumulativeEarnings();
  assert.ok(!supplierCum.some((c) => c.wallet.toLowerCase() === treasury.toLowerCase()), 'treasury excluded from supplier leaves');
  const fee = core.ledger.protocolFeeEarnings();
  assert.equal(fee, breakdown.treasuryMicroUsdc, 'protocol fee earnings equal the treasury share');
  const total = breakdown.minterMicroUsdc + breakdown.stakerMicroUsdc + breakdown.auditMicroUsdc + breakdown.treasuryMicroUsdc;
  assert.equal(total, breakdown.totalMicroUsdc, 'revenue split conserves exactly');
  assert.ok(core.ledger.buyerSpendCumulative() >= breakdown.totalMicroUsdc);
  void audit;
});

// ---------------------------------------------------------------------------
// Proof-of-ZK bundle endpoints
// ---------------------------------------------------------------------------

test('v3 proofs: /v1/proofs/verify checks a bundle and /v1/proofs/summary describes the layers', async () => {
  const bundle = buildZkProofBundle({
    taskId: 'tsk_proof_1',
    nodeId: 'node_proof',
    wallet: node.config.wallet as string,
    model: 'gpt-4o',
    prompt: 'prove it',
    output: 'proven',
    tee: { attestationB64: 'aGVsbG8=', pcr0: 'ab'.repeat(24), nonce: 'nonce-1' },
    nullifier: zkNullifierFor('cloud', 'acct_1', 'credz-salt'),
  });
  const res = await fetch(`${apiUrl}/v1/proofs/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ bundle }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  const j = (await res.json()) as { verified: boolean; tier: string; checked: { tee: boolean; nullifier: boolean }; pending: string[]; errors: string[] };
  assert.equal(j.verified, true, JSON.stringify(j.errors));
  assert.equal(j.tier, 'tee');
  assert.equal(j.checked.tee, true);
  assert.equal(j.checked.nullifier, true);
  assert.ok(j.pending.length > 0);

  // Invalid body → 400
  const bad = await fetch(`${apiUrl}/v1/proofs/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nope: true }),
  });
  assert.equal(bad.status, 400);

  // Tampered bundle → verified false with an error, still HTTP 200 (the check ran)
  const tampered = { ...bundle, outputHash: ('0x' + '00'.repeat(32)) };
  const res2 = await fetch(`${apiUrl}/v1/proofs/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ bundle: tampered }),
  });
  const j2 = (await res2.json()) as { verified: boolean; errors: string[] };
  assert.equal(j2.verified, false);
  assert.ok(j2.errors.length > 0);

  const summary = (await fetch(`${apiUrl}/v1/proofs/summary`).then((r) => r.json())) as {
    object: string;
    components: Record<string, string>;
    observed: { commitments: number };
    verify_endpoint: string;
  };
  assert.equal(summary.object, 'zk_proof_summary');
  assert.equal(summary.verify_endpoint, 'POST /v1/proofs/verify');
  assert.equal(summary.components.tee_attestation.includes('Nitro'), true);
  assert.equal(typeof summary.observed.commitments, 'number');
});
