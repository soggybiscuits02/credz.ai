import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { privateKeyToAccount } from 'viem/accounts';
import { createLogger, demoSigner } from '@credz/shared';
import {
  CredzClient,
  CredzApiError,
  VoucherManager,
  createClientFromPrivateKey,
  parseSseChunks,
  verifyMerkleProof,
  verifyEpochSummary,
  getEpoch,
  getLatestEpoch,
  getProof,
  FileVoucherStore,
  SPEND_VOUCHER_TYPES,
} from '../src/index.js';
import { MockProviderState, createMockProviderServer, type MockProviderServer } from '../../mock-provider/src/index.js';
import { StakerNode } from '../../node/src/index.js';
import { RouterCore, createApiServer, type ApiServer } from '../../router/src/index.js';

const logger = createLogger('sdk-test', 'silent');
const VERIFYING_CONTRACT = '0x3333333333333333333333333333333333333333' as const;
const CHAIN_ID = 8453;

let providerState: MockProviderState;
let providerServer: MockProviderServer;
let providerUrl: string;
let core: RouterCore;
let api: ApiServer;
let apiUrl: string;
let node: StakerNode;
let minterWallet: `0x${string}`;

before(async () => {
  providerState = new MockProviderState();
  providerServer = createMockProviderServer({ state: providerState, chunkDelayMs: 0, wordsPerChunk: 4 });
  providerUrl = (await providerServer.listen(0, '127.0.0.1')).url;
  minterWallet = demoSigner('sdk-minter').signer.address;
  core = new RouterCore({
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    chain: { chainId: CHAIN_ID, verifyingContract: VERIFYING_CONTRACT },
    treasuryWallet: demoSigner('sdk-treasury').signer.address,
    auditWallet: demoSigner('sdk-audit').signer.address,
    allowUnverifiedSessions: true,
    allowLegacyConsumerEngines: true,
    providerQuotas: {
      openai: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 },
      anthropic: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 },
      copilot: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 },
      cloud: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 },
      mock: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 },
    },
    logger,
    canaryRate: 0,
  });
  const gw = await core.startGateway(0, '127.0.0.1');
  api = createApiServer({ core, logger });
  apiUrl = (await api.listen(0, '127.0.0.1')).url;
  node = new StakerNode({
    wallet: demoSigner('sdk-node').signer.address,
    gatewayHost: '127.0.0.1',
    gatewayPort: gw.port,
    engines: ['mock', 'openai_web', 'anthropic_web'],
    slots: [],
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    logger,
  });
  await node.start();
  for (let i = 0; i < 100 && !node.isConnected; i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(node.isConnected);
  // Register a mock session so gpt-4o is routable without a provider account.
  const res = await fetch(`${apiUrl}/v1/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'mock', minter_wallet: minterWallet, credentials: { sessionToken: 'mock-sdk' }, provider_user_id: 'sdk-mock', models: ['gpt-4o', 'claude-3-5-sonnet'] }),
  });
  assert.equal(res.status, 200, await res.clone().text());
});

after(async () => {
  await node.stop();
  await api.close();
  core.close();
  await providerServer.close();
});

const buyerKey = `0x${'91'.repeat(32)}` as const;

test('sdk: VoucherManager signs EIP-712 vouchers verifiable via shared decode', async () => {
  const account = privateKeyToAccount(buyerKey);
  const { decodeVoucherHeader } = await import('@credz/shared');
  const vm = new VoucherManager({ account, chainId: CHAIN_ID, verifyingContract: VERIFYING_CONTRACT });
  const v1 = await vm.raiseCap(1_000_000n);
  const decoded = decodeVoucherHeader(v1.header);
  assert.ok(decoded);
  assert.equal(decoded.message.buyer.toLowerCase(), account.address.toLowerCase());
  assert.equal(decoded.message.cumulativeUsdc, 1_000_000n);
  assert.equal(decoded.message.nonce, 1n);
  assert.equal(v1.epochId > 0, true);
  const v2 = await vm.raiseCap(500_000n);
  assert.equal(decodeVoucherHeader(v2.header)!.message.cumulativeUsdc, 1_500_000n);
  assert.equal(decodeVoucherHeader(v2.header)!.message.nonce, 2n);
  assert.notEqual(v1.header, v2.header);
  await assert.rejects(() => vm.signFor(100n), /cannot decrease/);
});

test('sdk: CredzClient auto-signs voucher, tops up, and completes chat (non-stream + stream)', async () => {
  const account = privateKeyToAccount(buyerKey);
  const client = new CredzClient({ baseUrl: apiUrl, account, chainId: CHAIN_ID, verifyingContract: VERIFYING_CONTRACT, autoCapStepMicroUsdc: 5_000_000n });

  // Deposit buyer funds
  const dep = await client.deposit(20_000_000n) as { deposit_micro: string; deposit_usdc: string };
  assert.equal(dep.deposit_micro, '20000000');
  assert.equal(dep.deposit_usdc, '20.000000');

  const me0 = await client.me();
  assert.equal(me0.buyer.toLowerCase(), account.address.toLowerCase());
  assert.equal(me0.available_micro, '20000000');

  // Non-streaming completion
  const { text, raw, usage } = await client.complete('gpt-4o', [{ role: 'user', content: 'Hello SDK, say a few words about clearinghouses.' }]);
  assert.ok(text.length > 0, 'completion must return text');
  assert.equal(raw.object, 'chat.completion');
  assert.ok(usage);
  assert.ok(usage.prompt_tokens > 0);
  assert.ok(raw.usage.total_tokens === raw.usage.prompt_tokens + raw.usage.completion_tokens);
  assert.ok(me0.available_micro);

  // Streaming completion
  let deltas = 0;
  const { text: streamed, finishReason } = await client.completeStream('gpt-4o', [{ role: 'user', content: 'Stream me a short poem about Merkle roots.' }], {}, () => deltas++);
  assert.ok(streamed.length > 0);
  assert.ok(deltas > 0);
  assert.equal(finishReason, 'stop');

  // Bonus: the initial $5 auto-cap might be exceeded by 2 long replies; top up explicitly and continue.
  await client.topUpCap(5_000_000n);
  const again = await client.complete('gpt-4o', [{ role: 'user', content: 'One more short sentence please.' }]);
  assert.ok(again.text.length > 0);

  // Balance decreased by spend
  const me1 = await client.me();
  assert.ok(BigInt(me1.spent_micro) > 0n);
  assert.ok(BigInt(me1.available_micro) < 20_000_000n);
  assert.equal(BigInt(me1.deposit_micro) - BigInt(me1.spent_micro), BigInt(me1.available_micro));
});

test('sdk: insufficient balance surfaces a typed CredzApiError', async () => {
  const account = privateKeyToAccount(`0x${'92'.repeat(32)}` as const);
  const client = new CredzClient({ baseUrl: apiUrl, account, chainId: CHAIN_ID, verifyingContract: VERIFYING_CONTRACT, autoCapStepMicroUsdc: 50_000_000n });
  // No deposit at all -> 402 (voucher exceeds deposit balance)
  await assert.rejects(
    () => client.complete('gpt-4o', [{ role: 'user', content: 'hi' }]),
    (err: unknown) => err instanceof CredzApiError && err.status === 402,
  );
});

test('sdk: createClientFromPrivateKey + topUpCap + explicit signFor works', async () => {
  const client = createClientFromPrivateKey({ privateKey: `0x${'93'.repeat(32)}`, baseUrl: apiUrl, verifyingContract: VERIFYING_CONTRACT, chainId: CHAIN_ID, autoCapStepMicroUsdc: 2_000_000n });
  await client.deposit(2_000_000n);
  const h = await client.topUpCap(2_000_000n);
  assert.ok(h.length > 20);
  const { text } = await client.complete('gpt-4o', [{ role: 'user', content: 'Say hi.' }]);
  assert.ok(text.includes('gpt-4o') || text.length > 0);
  const health = await client.health();
  assert.equal(health.ok, true);
});

test('sdk: parseSseChunks parses an OpenAI SSE body and stops at [DONE]', async () => {
  const sse = [
    'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"Hel"},"finish_reason":null}]}',
    '',
    ': keep-alive comment',
    'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"lo"},"finish_reason":"stop"}]}',
    '',
    'data: [DONE]',
    '',
  ].join('\n');
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      // Deliver in awkward 7-byte slices to exercise buffering
      for (let i = 0; i < sse.length; i += 7) controller.enqueue(encoder.encode(sse.slice(i, i + 7)));
      controller.close();
    },
  });
  const chunks = [];
  for await (const c of parseSseChunks(stream)) chunks.push(c);
  assert.equal(chunks.length, 2);
  assert.equal(chunks.map((c) => c.choices[0]?.delta?.content).join(''), 'Hello');
  assert.equal(chunks[1].choices[0]?.finish_reason, 'stop');
});

test('sdk: settlement epoch fetch + local proof verification + single-wallet proof', async () => {
  const account = privateKeyToAccount(`0x${'94'.repeat(32)}` as const);
  const client = new CredzClient({ baseUrl: apiUrl, account, chainId: CHAIN_ID, verifyingContract: VERIFYING_CONTRACT, autoCapStepMicroUsdc: 2_000_000n });
  await client.deposit(2_000_000n);
  await client.complete('gpt-4o', [{ role: 'user', content: 'generate earnings for settlement' }]);

  const run = await core.settlement.settleEpoch();
  assert.ok(run.treeSize >= 1);
  const epoch = await getEpoch(client, run.epochId);
  assert.equal(epoch.merkle_root, run.merkleRoot);
  assert.ok(epoch.proofs.length >= 1);
  const res = verifyEpochSummary(epoch);
  assert.equal(res.ok, true);
  assert.equal(res.checked, epoch.proofs.length);

  // Latest epoch helper
  const latest = await getLatestEpoch(client);
  assert.ok(latest.epoch_id >= run.epochId);

  // Single-wallet proof endpoint matches local verification
  const someLeaf = epoch.proofs[0];
  const p = await getProof(client, epoch.epoch_id, someLeaf.wallet);
  assert.equal(p.epoch_id, epoch.epoch_id);
  assert.equal(p.cumulative_earned, someLeaf.cumulativeEarned);
  const ok = verifyMerkleProof(
    (await import('@credz/shared')).settlementLeaf(someLeaf.wallet, BigInt(someLeaf.cumulativeEarned)),
    p.proof,
    p.root,
  );
  assert.equal(ok, true);
  // Tampered cumulative value fails
  const bad = verifyMerkleProof(
    (await import('@credz/shared')).settlementLeaf(someLeaf.wallet, BigInt(someLeaf.cumulativeEarned) + 1n),
    p.proof,
    p.root,
  );
  assert.equal(bad, false);
});

test('sdk: FileVoucherStore persists and restores state, rejecting mismatched identity', () => {
  const dir = mkdtempSync(join(tmpdir(), 'credz-vs-'));
  try {
    const path = join(dir, 'voucher.json');
    const store = new FileVoucherStore(path, { buyer: '0xAbC0000000000000000000000000000000000001', chainId: 8453, verifyingContract: VERIFYING_CONTRACT });
    assert.equal(store.load(), null);
    store.persist({ cumulativeUsdc: 7_000_000n, nonce: 3n, epochId: 123n });
    const loaded = store.load();
    assert.deepEqual(loaded, { cumulativeUsdc: 7_000_000n, nonce: 3n, epochId: 123n });
    // case-insensitive buyer match
    const store2 = new FileVoucherStore(path, { buyer: '0xabc0000000000000000000000000000000000001', chainId: 8453, verifyingContract: VERIFYING_CONTRACT });
    assert.deepEqual(store2.load(), loaded);
    // identity mismatch -> null
    const other = new FileVoucherStore(path, { buyer: '0xdef0000000000000000000000000000000000002', chainId: 8453, verifyingContract: VERIFYING_CONTRACT });
    assert.equal(other.load(), null);
    // corrupt file -> null
    const badPath = join(dir, 'bad.json');
    writeFileSync(badPath, '{not json');
    assert.equal(new FileVoucherStore(badPath, { buyer: '0xabc0000000000000000000000000000000000001', chainId: 8453, verifyingContract: VERIFYING_CONTRACT }).load(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sdk: VoucherManager persistence hook fires with monotonic state', async () => {
  const account = privateKeyToAccount(`0x${'95'.repeat(32)}` as const);
  const states: Array<{ c: bigint; n: bigint }> = [];
  const vm = new VoucherManager({
    account,
    chainId: CHAIN_ID,
    verifyingContract: VERIFYING_CONTRACT,
    onPersist: (s) => states.push({ c: s.cumulativeUsdc, n: s.nonce }),
  });
  await vm.raiseCap(100n);
  await vm.raiseCap(200n);
  await vm.signFor(1000n);
  assert.deepEqual(states, [
    { c: 100n, n: 1n },
    { c: 300n, n: 2n },
    { c: 1000n, n: 3n },
  ]);
  assert.deepEqual(SPEND_VOUCHER_TYPES.SpendVoucher.map((f) => f.name), ['buyer', 'epochId', 'cumulativeUsdc', 'nonce']);
});
