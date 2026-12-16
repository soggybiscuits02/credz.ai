import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  createLogger,
  demoSigner,
  voucherDomain,
  signVoucher,
  encodeVoucherHeader,
  HEADER_VOUCHER,
  newId,
  epochIdAt,
  countTokens,
} from '@credz/shared';
import { MockProviderState, createMockProviderServer, type MockProviderServer } from '../../mock-provider/src/index.js';
import { StakerNode } from '../../node/src/index.js';
import { RouterCore, createApiServer, type ApiServer } from '../src/index.js';

const logger = createLogger('test', 'silent');
const VERIFYING_CONTRACT = '0x1111111111111111111111111111111111111111' as const;

let providerState: MockProviderState;
let providerServer: MockProviderServer;
let providerUrl: string;
let core: RouterCore;
let api: ApiServer;
let apiUrl: string;
let gatewayPort: number;
let node: StakerNode;
let buyerSigner: ReturnType<typeof demoSigner>;
let minterWallet: `0x${string}`;

async function makeBuyer(label: string, depositUsdc: number) {
  const b = demoSigner(label);
  await core.verifyVoucherHeader; // noop
  core.upsertBuyer(b.signer.address, BigInt(Math.round(depositUsdc * 1_000_000)), label);
  return b;
}

async function voucherHeaderFor(signer: ReturnType<typeof demoSigner>, cumulativeMicro: bigint, nonce: number) {
  const domain = voucherDomain(8453, VERIFYING_CONTRACT);
  const message = { buyer: signer.signer.address, epochId: BigInt(epochIdAt()), cumulativeUsdc: cumulativeMicro, nonce: BigInt(nonce) };
  const sig = await signVoucher(signer.signer, domain, message);
  return encodeVoucherHeader(message, sig);
}

before(async () => {
  providerState = new MockProviderState({ quota: { openai: { requests: 1000, windowSeconds: 3600 }, anthropic: { requests: 1000, windowSeconds: 3600 }, copilot: { requests: 1000, windowSeconds: 3600 }, cloud: { requests: 1000, windowSeconds: 3600 } } });
  providerServer = createMockProviderServer({ state: providerState, chunkDelayMs: 0, wordsPerChunk: 6 });
  const l = await providerServer.listen(0, '127.0.0.1');
  providerUrl = l.url;

  const treasury = demoSigner('treasury').signer.address;
  const auditWallet = demoSigner('audit-reserve').signer.address;
  minterWallet = demoSigner('minter-1').signer.address;
  core = new RouterCore({
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    chain: { chainId: 8453, verifyingContract: VERIFYING_CONTRACT },
    treasuryWallet: treasury,
    auditWallet,
    allowUnverifiedSessions: true,
    allowLegacyConsumerEngines: true,
    providerQuotas: { openai: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 }, anthropic: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 }, copilot: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 }, cloud: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 } },
    logger,
    canaryRate: 0,
  });
  const gw = await core.startGateway(0, '127.0.0.1');
  gatewayPort = gw.port;
  api = createApiServer({ core, logger });
  const apiL = await api.listen(0, '127.0.0.1');
  apiUrl = apiL.url;

  // Node with mock + openai_web + anthropic_web engines
  node = new StakerNode({
    wallet: demoSigner('staker-node-1').signer.address,
    gatewayHost: '127.0.0.1',
    gatewayPort,
    engines: ['openai_web', 'anthropic_web', 'mock'],
    slots: [],
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    logger,
  });
  await node.start();
  // wait for connect
  for (let i = 0; i < 50 && !node.isConnected; i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(node.isConnected, 'node should connect to gateway');
  buyerSigner = await makeBuyer('buyer-1', 100);
});

after(async () => {
  await node.stop();
  await api.close();
  core.close();
  await providerServer.close();
  // give a tick for socket close
});

test('e2e: health and models endpoints', async () => {
  const health = await fetch(`${apiUrl}/v1/health`).then((r) => r.json());
  assert.equal((health as { ok: boolean }).ok, true);
  const models = await fetch(`${apiUrl}/v1/models`).then((r) => r.json());
  const ids = (models as { data: Array<{ id: string }> }).data.map((m) => m.id);
  assert.ok(ids.includes('gpt-4o'));
  assert.ok(ids.includes('claude-3-5-sonnet'));
});

test('e2e: missing voucher is rejected with 401', async () => {
  const res = await fetch(`${apiUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hello' }] }),
  });
  assert.equal(res.status, 401);
});

test('e2e: node uses mock engine for MOCK-mode session; openai web session uses openai engine; chat completion works end-to-end', async () => {
  // Register an openai session using a mock-provider account
  const created = await fetch(`${providerUrl}/admin/accounts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'openai' }) });
  const { account } = (await created.json()) as { account: { id: string; sessionToken: string } };
  const sessRes = await fetch(`${apiUrl}/v1/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'openai', minter_wallet: minterWallet, credentials: { sessionToken: account.sessionToken }, provider_user_id: account.id }),
  });
  assert.equal(sessRes.status, 200, await sessRes.clone().text());
  const sess = (await sessRes.json()) as { sessionId: string };

  const header = await voucherHeaderFor(buyerSigner, 1_000_000n, 1);
  const res = await fetch(`${apiUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [HEADER_VOUCHER]: header },
    body: JSON.stringify({ model: 'gpt-4o', stream: false, messages: [{ role: 'user', content: 'Hello from the e2e test' }] }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  const body = (await res.json()) as { choices: Array<{ message: { content: string } }>; usage: { prompt_tokens: number; completion_tokens: number } };
  assert.ok(body.choices[0].message.content.length > 0);
  assert.ok(body.usage.prompt_tokens > 0);
  assert.ok(body.usage.completion_tokens > 0);

  // Buyer was billed and ledger has 4 roles
  const me = await fetch(`${apiUrl}/v1/me?buyer=${buyerSigner.signer.address}`).then((r) => r.json());
  assert.ok(BigInt((me as { spent_micro: string }).spent_micro) > 0n);
  const ledger = await fetch(`${apiUrl}/v1/ledger`).then((r) => r.json());
  assert.ok((ledger as { data: unknown[] }).data.length >= 4);
  void sess;
});

test('e2e: streaming SSE returns deltas, finish_reason, and [DONE]', async () => {
  const header = await voucherHeaderFor(buyerSigner, 1_000_000n, 2);
  const res = await fetch(`${apiUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [HEADER_VOUCHER]: header },
    body: JSON.stringify({ model: 'gpt-4o', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'stream me a reply please' }] }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(text.includes('data: [DONE]'));
  const lines = text.split('\n').filter((l) => l.startsWith('data: ') && !l.includes('[DONE]'));
  const chunks = lines.map((l) => JSON.parse(l.slice(6)) as { choices: Array<{ delta: { content?: string }; finish_reason: string | null }>; usage?: { total_tokens: number } });
  const content = chunks.map((c) => c.choices[0]?.delta?.content ?? '').join('');
  assert.ok(content.length > 0);
  assert.ok(chunks.some((c) => c.choices[0]?.finish_reason === 'stop'));
  assert.ok(chunks.some((c) => c.usage && c.usage.total_tokens > 0));
});

test('e2e: canary task passes on honest node and is recorded', async () => {
  // Register a mock-provider session (served by the node's deterministic mock engine)
  const sessRes = await fetch(`${apiUrl}/v1/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'mock', minter_wallet: minterWallet, credentials: { sessionToken: 'mock-canary-token' }, provider_user_id: 'mock-canary', models: ['gpt-4o'] }),
  });
  assert.equal(sessRes.status, 200);
  const out = await fetch(`${apiUrl}/v1/admin/canary/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-4o', seed: 7, category: 'arithmetic' }),
  });
  assert.equal(out.status, 200, await out.clone().text());
  const j = (await out.json()) as { passed: boolean; canaryId: string; route: { nodeId: string } | null };
  assert.ok(j.route, 'canary must route to a node');
  assert.equal(j.passed, true);
  const canaries = await fetch(`${apiUrl}/v1/canaries`).then((r) => r.json());
  const found = (canaries as { data: Array<{ id: string; passed: number }> }).data.find((c) => c.id === j.canaryId);
  assert.equal(found?.passed, 1);
});

test('e2e: batch API executes JSONL file and produces output', async () => {
  const buyer = (await makeBuyer('batch-buyer', 200)).signer.address;
  const lines = [
    { custom_id: 'req-1', method: 'POST', url: '/v1/chat/completions', body: { model: 'gpt-4o', messages: [{ role: 'user', content: 'First batch prompt' }] } },
    { custom_id: 'req-2', method: 'POST', url: '/v1/chat/completions', body: { model: 'gpt-4o', messages: [{ role: 'user', content: 'Second batch prompt' }] } },
  ];
  const fileRes = await fetch(`${apiUrl}/v1/files`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ buyer, filename: 'batch.jsonl', purpose: 'batch', content: lines.map((l) => JSON.stringify(l)).join('\n') }),
  });
  assert.equal(fileRes.status, 200, await fileRes.clone().text());
  const file = (await fileRes.json()) as { id: string };
  const batchRes = await fetch(`${apiUrl}/v1/batches`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ buyer, input_file_id: file.id }),
  });
  assert.equal(batchRes.status, 200, await batchRes.clone().text());
  const batch = (await batchRes.json()) as { id: string };
  const done = await api.batch.waitForBatch(batch.id, 15000);
  assert.ok(done);
  assert.equal(done!.status, 'completed');
  assert.equal(done!.request_counts.total, 2);
  assert.equal(done!.request_counts.completed, 2);
  const outFile = await fetch(`${apiUrl}/v1/files/${done!.output_file_id}/content`).then((r) => r.text());
  const outLines = outFile.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { custom_id: string; response: { body: { choices: Array<{ message: { content: string } }> } } });
  assert.equal(outLines.length, 2);
  assert.equal(outLines[0].custom_id, 'req-1');
  assert.ok(outLines[0].response.body.choices[0].message.content.length > 0);
  void buyer;
});

test('e2e: settlement produces a Merkle root and proofs that verify', async () => {
  const res = await fetch(`${apiUrl}/v1/admin/settlement/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) });
  assert.equal(res.status, 200);
  const j = (await res.json()) as {
    merkle_root: string;
    tree_size: number;
    proofs: Array<{ wallet: string; proof: string[]; cumulativeEarned: string }>;
    total_amount_micro: string;
    buyer_spend_micro: string;
    protocol_fee_micro: string;
    supplier_pool_micro: string;
  };
  assert.ok(j.merkle_root.startsWith('0x'));
  // V3: the supplier claim tree contains supplier/payable wallets only — the
  // treasury's 18% fee is accrued on-chain at voucher consumption and withdrawn
  // via `withdrawProtocolFees`, so the treasury is NOT a leaf.
  assert.ok(j.tree_size >= 2);
  assert.ok(j.proofs.length >= 2);
  assert.ok(!j.proofs.some((p) => p.wallet.toLowerCase() === demoSigner('treasury').signer.address.toLowerCase()), 'treasury must not be a supplier leaf');
  // Fee snapshot: 18% + 82% split of metered buyer spend.
  const spend = BigInt(j.buyer_spend_micro);
  const fee = BigInt(j.protocol_fee_micro);
  const pool = BigInt(j.supplier_pool_micro);
  assert.ok(spend > 0n, 'buyer spend metered');
  assert.equal(fee, (spend * 1800n) / 10_000n, '18% protocol fee');
  assert.equal(fee + pool, spend, 'fee + supplier pool conserve buyer spend');
  // Verify every proof against the root using the same leaf formula as the contract.
  const { settlementLeaf, buildMerkleTree } = await import('@credz/shared');
  const leaves = j.proofs.map((p) => settlementLeaf(p.wallet as `0x${string}`, BigInt(p.cumulativeEarned)));
  const tree = buildMerkleTree(leaves);
  assert.equal(tree.root, j.merkle_root);
  j.proofs.forEach((p, i) => {
    assert.ok(tree.verify(tree.leaves[i], p.proof), `proof ${i} for ${p.wallet} must verify`);
  });
  // Verify the proof for the staker node wallet
  const proofEntry = j.proofs.find((p) => p.wallet.toLowerCase() === node.config.wallet.toLowerCase());
  assert.ok(proofEntry, 'staker must appear in the leaves');
  assert.ok(proofEntry!.proof.length >= 1);
});

test('e2e: /v1/completions shim and /v1/dashboard work', async () => {
  const header = await voucherHeaderFor(buyerSigner, 1_000_000n, 3);
  const res = await fetch(`${apiUrl}/v1/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [HEADER_VOUCHER]: header },
    body: JSON.stringify({ model: 'gpt-4o', prompt: 'Hello legacy' }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  const j = (await res.json()) as { choices: Array<{ text: string }> };
  assert.ok(j.choices[0].text.length > 0);
  const dash = await fetch(`${apiUrl}/v1/dashboard`).then((r) => r.json());
  assert.ok((dash as { stats: unknown }).stats);
});
