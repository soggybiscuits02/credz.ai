/**
 * Full-blueprint router tests (no external chain):
 *
 *   - synchronous zkTLS verification at session registration (`notary.requireZk`):
 *     a real notarized `{statement, proof}` is accepted, tampered proofs are
 *     rejected with 400, and a notary-pinned router refuses unverified sessions.
 *   - built-in TOPLOC reference oracle (`toplocOracle` config): an honest local
 *     node passes a REAL KL audit (not `structure_ok_no_reference`), and a node
 *     serving a different distribution fails with a measured KL > threshold.
 *   - `/v1/chain`, `/v1/chain/epoch/:id`, `/v1/registry/pcr0/:pcr0`,
 *     `/v1/admin/chain/*` operator endpoints and the dashboard chain block.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createLogger, demoSigner, voucherDomain, signVoucher, encodeVoucherHeader, HEADER_VOUCHER, epochIdAt, resolveModel } from '@credz/shared';
import { NotaryService, sessionRegistrationStatement } from '@credz/notary';
import { MockProviderState, createMockProviderServer, type MockProviderServer } from '../../mock-provider/src/index.js';
import { StakerNode } from '../../node/src/index.js';
import { RouterCore, createApiServer, type ApiServer } from '../src/index.js';

const logger = createLogger('test-blueprint', 'silent');
const CLOUD_MODEL = 'gpt-4o';
const DRAFT_MODEL = 'llama-3.3-70b';
const PROFILE_ID = `0x${'cd'.repeat(32)}`;

let providerState: MockProviderState;
let providerServer: MockProviderServer;
let providerUrl: string;
let notaryService: NotaryService;
let core: RouterCore;
let api: ApiServer;
let apiUrl: string;
let gatewayPort: number;
let node: StakerNode;

const buyer = demoSigner('bp-buyer');
const minter = demoSigner('bp-minter');
let nonce = 1;

before(async () => {
  providerState = new MockProviderState();
  providerServer = createMockProviderServer({ state: providerState, chunkDelayMs: 0, wordsPerChunk: 64 });
  providerUrl = (await providerServer.listen(0, '127.0.0.1')).url;
  notaryService = new NotaryService({ privateKey: `0x${'6a'.repeat(32)}`, logId: 'bp-notary', chainId: 8453 });

  core = new RouterCore({
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    chain: { chainId: 8453, verifyingContract: '0x4444444444444444444444444444444444444444' },
    notary: { service: notaryService, requireZk: true },
    treasuryWallet: demoSigner('bp-treasury').signer.address,
    auditWallet: demoSigner('bp-audit').signer.address,
    allowUnverifiedSessions: false,
    providerQuotas: {},
    logger,
    canaryRate: 0,
    cascadeEnabled: true,
    toplocAuditRate: 1,
    maxAttempts: 1,
    toplocOracle: { baseUrl: `${providerUrl}/local/v1`, defaultModel: DRAFT_MODEL },
  });
  const gw = await core.startGateway(0, '127.0.0.1');
  gatewayPort = gw.port;
  api = createApiServer({ core, logger });
  apiUrl = (await api.listen(0, '127.0.0.1')).url;

  const cloudAcct = (await fetch(`${providerUrl}/admin/accounts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'cloud' }),
  }).then((r) => r.json())) as { account: { id: string; sessionToken: string } };
  const makeProof = async (provider: string, providerUserId: string) => {
    const statement = sessionRegistrationStatement({
      provider,
      url: `https://provider.credz.local/${provider}/v1/whoami`,
      status: 200,
      responseBody: JSON.stringify({ activeSubscription: true, account: providerUserId }),
      serverCertSpkiHash: `0x${'11'.repeat(32)}`,
      providerUserId,
      activeSubscription: true,
      plan: 'enterprise',
      salt: 'bp',
    });
    const { proof } = await notaryService.notarize({ statement });
    return { statement, proof };
  };
  core.registerSession({
    provider: 'cloud',
    minterWallet: minter.signer.address,
    credentials: { apiKey: cloudAcct.account.sessionToken, baseUrl: providerUrl },
    providerUserId: cloudAcct.account.id,
    models: [CLOUD_MODEL],
    quotaRequests: 10_000,
    quotaWindowSeconds: 3600,
    minJitterMs: 0,
    zkProof: await makeProof('cloud', cloudAcct.account.id),
  });
  core.registerSession({
    provider: 'local',
    minterWallet: minter.signer.address,
    credentials: {},
    models: [DRAFT_MODEL],
    quotaRequests: 10_000,
    quotaWindowSeconds: 3600,
    minJitterMs: 0,
    zkProof: await makeProof('local', 'local-1'),
  });

  node = new StakerNode({
    wallet: demoSigner('bp-staker').signer.address,
    gatewayHost: '127.0.0.1',
    gatewayPort,
    engines: ['local', 'cloud'],
    localBaseUrl: `${providerUrl}/local/v1`,
    slots: [],
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    profileId: PROFILE_ID,
    logprobs: true,
    logger,
  });
  await node.start();
  for (let i = 0; i < 100 && !node.isConnected; i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(node.isConnected);

  core.upsertBuyer(buyer.signer.address, 500_000_000n, 'bp-buyer');
});

after(async () => {
  await node?.stop().catch(() => undefined);
  await api?.close().catch(() => undefined);
  core?.close();
  await providerServer?.close().catch(() => undefined);
});

function voucherHeader(cumulativeMicro: bigint) {
  const domain = voucherDomain(8453, '0x4444444444444444444444444444444444444444');
  const message = { buyer: buyer.signer.address, epochId: BigInt(epochIdAt()), cumulativeUsdc: cumulativeMicro, nonce: BigInt(nonce++) };
  return signVoucher(buyer.signer, domain, message).then((sig) => encodeVoucherHeader(message, sig));
}

test('blueprint: session registration requires a REAL notarized zkTLS proof (valid accepted, tampered rejected)', async () => {
  const statement = sessionRegistrationStatement({
    provider: 'local',
    url: 'https://provider.credz.local/local/v1/whoami',
    status: 200,
    responseBody: JSON.stringify({ activeSubscription: true, account: 'local-api-ok' }),
    serverCertSpkiHash: `0x${'11'.repeat(32)}`,
    providerUserId: 'local-api-ok',
    activeSubscription: true,
    plan: 'owned-gpu',
    salt: 'api-test',
  });
  const { proof } = await notaryService.notarize({ statement });

  // Valid proof → 200.
  const ok = await fetch(`${apiUrl}/v1/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      provider: 'local',
      minter_wallet: minter.signer.address,
      credentials: {},
      provider_user_id: 'local-api-ok',
      models: [DRAFT_MODEL],
      zk_proof: { statement, proof },
    }),
  });
  assert.equal(ok.status, 200, await ok.clone().text());

  // Tampered provider inside the statement → proof no longer matches the leaf → rejected.
  const bad = await fetch(`${apiUrl}/v1/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      provider: 'local',
      minter_wallet: minter.signer.address,
      credentials: {},
      provider_user_id: 'local-api-bad',
      models: [DRAFT_MODEL],
      zk_proof: { statement: { ...statement, status: 401 }, proof },
    }),
  });
  assert.equal(bad.status, 400, await bad.clone().text());
  const badBody = (await bad.json()) as { error?: { message?: string } };
  assert.match(badBody.error?.message ?? '', /zkTLS proof rejected/);

  // Missing proof altogether → 400 under requireZk.
  const none = await fetch(`${apiUrl}/v1/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'local', minter_wallet: minter.signer.address, credentials: {}, models: [DRAFT_MODEL] }),
  });
  assert.equal(none.status, 400, await none.clone().text());
});

test('blueprint: built-in TOPLOC oracle performs a real KL audit on the honest node', async () => {
  const header = await voucherHeader(5_000_000n);
  const res = await fetch(`${apiUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [HEADER_VOUCHER]: header },
    body: JSON.stringify({
      model: CLOUD_MODEL,
      stream: false,
      response_format: { type: 'json_schema', json_schema: { name: 'arithmetic', schema: { type: 'object', properties: { answer: { type: 'integer' } }, required: ['answer'] } } },
      messages: [{ role: 'user', content: 'Compute the following expression step by step: (3 * 9 + 1) * 2' }],
    }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  const audit = core.store.all<{ passed: number; reason: string; max_kl: number | null; profile_id: string | null }>(
    'SELECT passed, reason, max_kl, profile_id FROM toploc_audits ORDER BY id DESC LIMIT 1',
  )[0];
  assert.ok(audit);
  assert.equal(audit.passed, 1, audit.reason);
  assert.match(audit.reason, /within KL<=0\.05/);
  assert.ok((audit.max_kl ?? 99) <= 0.05);
  assert.equal(audit.profile_id, PROFILE_ID);
});

test('blueprint: a mismatched reference distribution fails the audit with a measured KL and writes a receipt hash', async () => {
  const cfg = core.config as unknown as {
    toplocReference?: (args: { profileId: string; prompt: string; output: string; indices: number[] }) => Promise<Array<{ index: number; reference: Array<{ tokenId: number; logprob: number }> }>>;
  };
  const saved = cfg.toplocReference;
  cfg.toplocReference = async ({ indices }) =>
    indices.map((index) => ({ index, reference: [{ tokenId: 1_234_567 + index, logprob: -0.01 }, { tokenId: 7_654_321 + index, logprob: -5.0 }] }));
  try {
    const header = await voucherHeader(5_000_000n);
    const res = await fetch(`${apiUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [HEADER_VOUCHER]: header },
      body: JSON.stringify({
        model: CLOUD_MODEL,
        stream: false,
        response_format: { type: 'json_schema', json_schema: { name: 'arithmetic', schema: { type: 'object', properties: { answer: { type: 'integer' } }, required: ['answer'] } } },
        messages: [{ role: 'user', content: 'Compute the following expression step by step: (2 * 5 + 3) * 4' }],
      }),
    });
    await res.text();
    const audit = core.store.all<{ passed: number; max_kl: number | null; receipt_hash: string | null }>(
      'SELECT passed, max_kl, receipt_hash FROM toploc_audits ORDER BY id DESC LIMIT 1',
    )[0];
    assert.ok(audit);
    assert.equal(audit.passed, 0);
    assert.ok((audit.max_kl ?? 0) > 0.05, `expected max_kl > 0.05, got ${audit.max_kl}`);
    assert.ok(audit.receipt_hash && /^0x[0-9a-f]{64}$/.test(audit.receipt_hash), 'receipt hash persisted for on-chain slash');
  } finally {
    cfg.toplocReference = saved;
  }
});

test('blueprint: /v1/chain, /v1/chain/epoch/:id, /v1/registry/pcr0 and operator chain endpoints respond', async () => {
  const chain = (await fetch(`${apiUrl}/v1/chain`).then((r) => r.json())) as {
    settlement_chain_configured: boolean;
    on_chain_settlement: boolean;
    clearinghouse: string | null;
    current_epoch: number;
  };
  assert.equal(chain.settlement_chain_configured, false);
  assert.equal(chain.on_chain_settlement, false);
  assert.equal(chain.clearinghouse, null);
  assert.ok(chain.current_epoch > 0);

  // Operator endpoints explain their prerequisite rather than crashing.
  const fin = await fetch(`${apiUrl}/v1/admin/chain/finalize`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(fin.status, 400);
  const slash = await fetch(`${apiUrl}/v1/admin/chain/slash`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ wallet: buyer.signer.address }) });
  assert.equal(slash.status, 400);
  const slashToploc = await fetch(`${apiUrl}/v1/admin/chain/slash-toploc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ wallet: buyer.signer.address, receipt_hash: `0x${'ab'.repeat(32)}`, divergence_kl: 0.6 }),
  });
  assert.equal(slashToploc.status, 400);

  const stake = (await fetch(`${apiUrl}/v1/chain/stake/${buyer.signer.address}`).then((r) => r.json())) as {
    wallet: string;
    bond_micro: string | null;
    chain_configured: boolean;
    slashed_on_chain: boolean | null;
  };
  assert.equal(stake.chain_configured, false);
  assert.equal(stake.bond_micro, null);
  assert.equal((await fetch(`${apiUrl}/v1/chain/stake/0x1234`)).status, 400);

  const reg = await fetch(`${apiUrl}/v1/registry/pcr0/0x${'ab'.repeat(48)}`).then((r) => r.json()) as { pcr0: string; onchain_valid: boolean | null; router_pinned: boolean };
  assert.equal(reg.onchain_valid, null);
  assert.equal(reg.router_pinned, false);
  const badReg = await fetch(`${apiUrl}/v1/registry/pcr0/0x1234`);
  assert.equal(badReg.status, 400);

  // Dashboard includes the chain block.
  const dash = (await fetch(`${apiUrl}/v1/dashboard`).then((r) => r.json())) as { v2?: { chain?: { configured: boolean; on_chain: boolean } } };
  assert.equal(dash.v2?.chain?.configured, false);
  assert.equal(dash.v2?.chain?.on_chain, false);
  const model = resolveModel(CLOUD_MODEL);
  assert.ok(model);
});
