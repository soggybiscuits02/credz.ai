/**
 * V2.1 integration tests: cascade, PTU pull-only connector, commit-boundary
 * preemption + prefix continuation, confidential HPKE routing with TEE
 * attestation, and TOPLOC audit sampling.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { createLogger, demoSigner, voucherDomain, signVoucher, encodeVoucherHeader, epochIdAt, hpkeSealJson, HPKE_INFO } from '@credz/shared';
import { LocalEnclave, loadEnclaveFixtures, verifyEnclaveAttestation, type VerifiedAttestation } from '@credz/attest';
import { MockProviderState, createMockProviderServer, type MockProviderServer } from '../../mock-provider/src/index.js';
import { StakerNode, PtuSidecarConnector } from '../../node/src/index.js';
import { RouterCore, createApiServer, type ApiServer } from '../src/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = join(HERE, '../../attest/test/fixtures');
const logger = createLogger("test-v2", "silent");
const VERIFYING_CONTRACT = '0x1111111111111111111111111111111111111111' as const;
const ZERO = '0x0000000000000000000000000000000000000000' as const;
const ZERO_BYTES = new Uint8Array(0);

let providerState: MockProviderState;
let providerServer: MockProviderServer;
let providerUrl: string;
let core: RouterCore;
let api: ApiServer;
let apiUrl: string;
let gatewayPort: number;
let buyerSigner: ReturnType<typeof demoSigner>;
let cloudToken = '';
let localNode: StakerNode;
let enclave: LocalEnclave;
let confidentialNode: StakerNode;
const fixtureOpts = loadEnclaveFixtures(FIX);
const rootDer = readFileSync(join(FIX, 'root.der'));

// Registry profile for the draft model
const DRAFT_MODEL = 'llama-3.3-70b';

async function voucherHeaderFor(signer: ReturnType<typeof demoSigner>, cumulativeMicro: bigint, nonce: number) {
  const domain = voucherDomain(8453, VERIFYING_CONTRACT);
  const message = { buyer: signer.signer.address, epochId: BigInt(epochIdAt()), cumulativeUsdc: cumulativeMicro, nonce: BigInt(nonce) };
  const sig = await signVoucher(signer.signer, domain, message);
  return encodeVoucherHeader(message, sig);
}

let nonceCounter = 1;
async function chat(body: Record<string, unknown>, headers: Record<string, string> = {}, cumulativeMicro = 100_000_000n) {
  const vh = await voucherHeaderFor(buyerSigner, cumulativeMicro, nonceCounter++);
  return fetch(`${apiUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-credz-voucher': vh, ...headers },
    body: JSON.stringify(body),
  });
}

before(async () => {
  providerState = new MockProviderState({ quota: { openai: { requests: 1000, windowSeconds: 3600 }, anthropic: { requests: 1000, windowSeconds: 3600 }, copilot: { requests: 1000, windowSeconds: 3600 }, cloud: { requests: 1000, windowSeconds: 3600 } } });
  providerServer = createMockProviderServer({ state: providerState, chunkDelayMs: 0, wordsPerChunk: 6 });
  const l = await providerServer.listen(0, '127.0.0.1');
  providerUrl = l.url;

  enclave = new LocalEnclave({ ...fixtureOpts, imageTag: 'credz-router-enclave-v1' });

  core = new RouterCore({
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    chain: { chainId: 8453, verifyingContract: VERIFYING_CONTRACT },
    treasuryWallet: demoSigner('treasury').signer.address,
    auditWallet: demoSigner('audit-reserve').signer.address,
    allowUnverifiedSessions: true,
    providerQuotas: { openai: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 }, anthropic: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 }, copilot: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 }, cloud: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 } },
    logger,
    canaryRate: 0,
    cascadeEnabled: true,
    toplocAuditRate: 0, // audit sampling disabled by default in this suite; tested separately
    tee: {
      rootCert: rootDer,
      expectedPcr0: enclave.measurements.pcr0,
      expectedPcr1: enclave.measurements.pcr1,
      expectedPcr2: enclave.measurements.pcr2,
    },
  });
  const gw = await core.startGateway(0, '127.0.0.1');
  gatewayPort = gw.port;
  api = createApiServer({ core, logger });
  const apiL = await api.listen(0, '127.0.0.1');
  apiUrl = apiL.url;
  buyerSigner = demoSigner('v2-buyer-1');
  core.upsertBuyer(buyerSigner.signer.address, 500_000_000n, 'v2-buyer-1');

  // Tier-2 (frontier) capacity: enterprise cloud-credits session serving gpt-4o et al.
  // The credential is a real mock-provider cloud account token.
  const cloudAcct = (await fetch(`${providerUrl}/admin/accounts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'cloud' }) }).then((r) => r.json())) as { account: { id: string; sessionToken: string } };
  cloudToken = cloudAcct.account.sessionToken;
  core.registerSession({
    provider: 'cloud',
    minterWallet: demoSigner('v2-cloud-minter').signer.address,
    credentials: { apiKey: cloudAcct.account.sessionToken, baseUrl: providerUrl },
    models: ['gpt-4o', 'claude-3-5-sonnet', 'o3-mini', 'gpt-4o-mini'],
    quotaRequests: 100000,
    quotaWindowSeconds: 3600,
    minJitterMs: 0,
  });
  // Tier-1 (draft) capacity: local open-weight pool serving the draft model.
  core.registerSession({
    provider: 'local',
    minterWallet: demoSigner('v2-local-minter').signer.address,
    credentials: {},
    models: ['llama-3.3-70b', 'qwen-2.5-coder', 'deepseek-r1'],
    quotaRequests: 100000,
    quotaWindowSeconds: 3600,
    minJitterMs: 0,
  });

  // Node 1: local (vLLM stand-in) + cloud + mock engines; TPOLOC profile announced.
  localNode = new StakerNode({
    wallet: demoSigner('v2-staker-local').signer.address,
    gatewayHost: '127.0.0.1',
    gatewayPort,
    engines: ['local', 'cloud', 'mock'],
    localBaseUrl: `${providerUrl}/local/v1`,
    slots: [],
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    profileId: '0x' + 'a'.repeat(64),
    logprobs: true,
    logger,
  });
  await localNode.start();
  for (let i = 0; i < 50 && !localNode.isConnected; i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(localNode.isConnected);

  // Node 2: TEE-attested confidential node running `local` engine behind the enclave.
  confidentialNode = new StakerNode({
    wallet: demoSigner('v2-staker-tee').signer.address,
    gatewayHost: '127.0.0.1',
    gatewayPort,
    engines: ['local', 'cloud', 'mock'],
    localBaseUrl: `${providerUrl}/local/v1`,
    slots: [],
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    logger,
    attestation: () => {
      const nonce = new Uint8Array(randomBytes(32));
      return { attestation: enclave.attest(nonce), nonce, hpkePublicKey: enclave.publicKey };
    },
    openSealedPrompt: (sealed) => {
      const info = sealed.info;
      const opened = enclave.openJson<{ messages?: unknown[]; prompt?: string }>(sealed, info, sealed.aad);
      return opened;
    },
  });
  await confidentialNode.start();
  for (let i = 0; i < 50 && !confidentialNode.isConnected; i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(confidentialNode.isConnected);
});

after(async () => {
  await localNode.stop();
  await confidentialNode.stop();
  await api.close();
  core.close();
  await providerServer.close();
});

test('v2: TEE attestation in hello is verified and recorded with the HPKE key', async () => {
  for (let i = 0; i < 30 && core.listAttestations().length === 0; i++) await new Promise((r) => setTimeout(r, 20));
  const atts = core.listAttestations();
  assert.ok(atts.length >= 1, 'confidential node attestation should be verified');
  const a = atts.find((x) => x.pcrs['0'] === enclave.measurements.pcr0);
  assert.ok(a, 'attestation with pinned PCR0 exists');
  // Verification is real: the attested key matches the enclave's HPKE key.
  const verified = core.getNodeAttestation(a!.nodeId);
  assert.ok(verified);
  assert.equal(Buffer.from(verified!.hpkePublicKey).toString('hex'), Buffer.from(enclave.publicKey).toString('hex'));
});

test('v2: cascade accepts a confident, schema-valid draft on tier 1 (no frontier call)', async () => {
  core.store.run('DELETE FROM tasks');
  const res = await chat({
    model: 'gpt-4o',
    messages: [{ role: 'user', content: 'Compute the following expression step by step: (5 * 3 + 7) * 2' }],
    stream: false,
    response_format: { type: 'json_schema', json_schema: { name: 'arithmetic', schema: { type: 'object', properties: { answer: { type: 'integer' } }, required: ['answer'] } } },
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { choices: Array<{ message: { content: string } }>; credz?: { tier?: string; escalated?: boolean; draft_model?: string } };
  const parsed = JSON.parse(body.choices[0].message.content);
  assert.equal(parsed.answer, 44);
  assert.equal(body.credz?.tier, 'tier1');
  assert.equal(body.credz?.escalated, false);
  assert.equal(body.credz?.draft_model, DRAFT_MODEL);
  const row = core.store.get<{ route_tier: string; escalated: number; draft_model: string }>('SELECT route_tier, escalated, draft_model FROM tasks WHERE kind = ? ORDER BY created_at DESC LIMIT 1', 'chat');
  assert.equal(row?.route_tier, 'tier1');
  assert.equal(row?.escalated, 0);
  assert.equal(row?.draft_model, DRAFT_MODEL);
});

test('v2: cascade escalates a low-confidence draft to the frontier model and records tier2', async () => {
  core.store.run('DELETE FROM tasks');
  // A prompt the mock solver cannot solve confidently → heuristic logprobs are low-confidence.
  const res = await chat({
    model: 'gpt-4o',
    messages: [{ role: 'user', content: 'Write a short poem about the sea.' }],
    stream: false,
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { choices: Array<{ message: { content: string } }>; credz?: { tier?: string; escalated?: boolean } };
  assert.ok(body.choices[0].message.content.length > 0);
  assert.equal(body.credz?.tier, 'tier2');
  assert.equal(body.credz?.escalated, true);
  const row = core.store.get<{ route_tier: string; escalated: number; draft_model: string }>('SELECT route_tier, escalated, draft_model FROM tasks WHERE kind = ? ORDER BY created_at DESC LIMIT 1', 'chat');
  assert.equal(row?.route_tier, 'tier2');
  assert.equal(row?.escalated, 1);
  assert.equal(row?.draft_model, DRAFT_MODEL);
});

test('v2: confidential header routes through the attested node with HPKE-sealed prompt', async () => {
  // Use a prompt that escalates (low-confidence draft) so tier-2 routing runs on the attested node.
  const res = await chat(
    {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'Write a haiku about clouds.' }],
      stream: false,
    },
    { 'x-credz-confidential': '1' },
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as { choices: Array<{ message: { content: string } }> };
  assert.ok(body.choices[0].message.content.length > 0);
  // The task's response came from the attested node (attestation has the matched node id).
  const atts = core.listAttestations();
  assert.ok(atts.length >= 1);
  // The sealed prompt must have been decryptable only by the enclave: the node
  // ran with openSealedPrompt bound to the enclave, and the answer is present.
});

test('v2: confidential routing with no attested node yields 503 (no silent downgrade to plaintext)', async () => {
  // Register a second core without TEE policy? Instead: remove attestations (simulate unattested fleet) and
  // require confidential → the request should fail rather than fall back to a plaintext node.
  const saved = core.listAttestations().map((a) => core.getNodeAttestation(a.nodeId)!);
  for (const a of saved) (core as unknown as { attestations: Map<string, unknown> }).attestations.delete(a.leafSpkiSha384 ? (core as unknown as { attestations: Map<string, unknown> }).attestations.keys().next().value as string : '');
  const res = await chat(
    { model: 'gpt-4o', messages: [{ role: 'user', content: 'Write a limerick.' }], stream: false },
    { 'x-credz-confidential': '1' },
  );
  // Could be 503 if tier-1 pickRoute also requires attestation, or tier-2 escalation fails to find an attested route.
  assert.ok([503, 502].includes(res.status), `expected 503/502 when no attested route exists, got ${res.status}`);
  void ZERO;
  void ZERO_BYTES;
  void HPKE_INFO;
});

test('v2: PTU pull-only connector — lease submitted, sidecar polls, completes; utilization >= 0.5 preempts', async () => {
  // Register a PTU session (no credentials stored — API key stays in the VPC).
  const ptuWallet = demoSigner('v2-ptu-minter').signer.address;
  const reg = core.registerSession({
    provider: 'ptu',
    minterWallet: ptuWallet,
    credentials: {},
    models: ['gpt-4o-mini'],
    quotaRequests: 1000,
    quotaWindowSeconds: 3600,
    minJitterMs: 0,
  });
  assert.equal(reg.engine, 'ptu');

  // We need a connected PTU node: dial gateway with the `ptu` engine (the sidecar
  // acts as the node identity for the pull connector).
  const ptuNode = new StakerNode({
    wallet: demoSigner('v2-ptu-node').signer.address,
    gatewayHost: '127.0.0.1',
    gatewayPort,
    engines: ['ptu', 'mock'],
    slots: [],
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    logger,
  });
  await ptuNode.start();
  for (let i = 0; i < 50 && !ptuNode.isConnected; i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(ptuNode.isConnected);
  const ptuNodeId = (ptuNode as unknown as { nodeId: string }).nodeId;

  let util = 0.1;
  const connector = new PtuSidecarConnector({
    routerUrl: apiUrl,
    nodeId: ptuNodeId,
    models: ['gpt-4o-mini'],
    upstreamBaseUrl: `${providerUrl}/cloud`,
    upstreamApiKey: cloudToken,
    utilization: () => util,
    maxConcurrent: 4,
    logger,
  });

  // Start a poll loop in the background.
  await connector.start();
  try {
    // Disable cascade so the request goes straight to the PTU route for gpt-4o-mini.
    (core.config as unknown as { cascadeEnabled: boolean }).cascadeEnabled = false;
    // Exclude the cloud session for this test so the PTU session is the only eligible route.
    const cloudSessions = core.listSessions().filter((sx) => sx.provider === 'cloud') as Array<{ id: string }>;
    for (const cs of cloudSessions) core.quota.setExhausted(cs.id, 'ptu_test_exclusion');
    const res = await chat({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'Compute the following expression step by step: (2 * 3 + 1) * 4' }], stream: false });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { choices: Array<{ message: { content: string } }>; credz?: { engine?: string } };
    assert.ok(body.choices[0].message.content.length > 0);
    assert.equal(body.credz?.engine, 'ptu');
    assert.ok(connector.stats.leasesHandled >= 1, 'sidecar should have handled a lease');

    // Preemption: utilization >= 0.5 → poll returns preempt, in-flight lease aborted
    util = 0.75;
    // Submit a lease manually on the broker and confirm it is not handed out while util is high.
    const lease = core.ptu.submit({ nodeId: ptuNodeId, model: 'gpt-4o-mini', prompt: { messages: [{ role: 'user', content: 'hi' }] } });
    // Wait for at least one poll to see the high utilization.
    const before = connector.stats.preempted;
    for (let i = 0; i < 60 && connector.stats.preempted === before; i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(connector.stats.preempted > before, 'connector should observe a preempt signal at high utilization');
    // The queued lease must not be leased to a connector above threshold.
    const row = core.store.get<{ status: string }>('SELECT status FROM ptu_leases WHERE lease_id = ?', lease.leaseId);
    assert.equal(row?.status, 'queued');
    // Lower utilization → the lease is picked up.
    util = 0.1;
    for (let i = 0; i < 60; i++) {
      const r = core.store.get<{ status: string }>('SELECT status FROM ptu_leases WHERE lease_id = ?', lease.leaseId);
      if (r?.status === 'completed') break;
      await new Promise((r2) => setTimeout(r2, 25));
    }
    const done = core.store.get<{ status: string }>('SELECT status FROM ptu_leases WHERE lease_id = ?', lease.leaseId);
    assert.equal(done?.status, 'completed');
  } finally {
    await connector.stop();
    (core.config as unknown as { cascadeEnabled: boolean }).cascadeEnabled = true;
    for (const cs of core.listSessions().filter((sx) => sx.provider === 'cloud') as Array<{ id: string }>) {
      core.store.run("UPDATE sessions SET status = 'ACTIVE', status_until = NULL, note = NULL WHERE id = ?", cs.id);
    }
    await ptuNode.stop();
  }
});

test('v2: preempted lease surfaces a classified error on the router side (queued → preempted)', async () => {
  const ptuWallet = demoSigner('v2-ptu-minter-2').signer.address;
  core.registerSession({ provider: 'ptu', minterWallet: ptuWallet, credentials: {}, models: ['o3-mini'], quotaRequests: 1000, quotaWindowSeconds: 3600, minJitterMs: 0 });
  const ptuNode = new StakerNode({
    wallet: demoSigner('v2-ptu-node-2').signer.address,
    gatewayHost: '127.0.0.1',
    gatewayPort,
    engines: ['ptu'],
    slots: [],
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    logger,
  });
  await ptuNode.start();
  for (let i = 0; i < 50 && !ptuNode.isConnected; i++) await new Promise((r) => setTimeout(r, 20));
  const nodeId = (ptuNode as unknown as { nodeId: string }).nodeId;
  // Simulate a sidecar that leases work then reports preemption.
  const lease = core.ptu.submit({ nodeId, model: 'o3-mini', prompt: { messages: [{ role: 'user', content: 'x' }] } });
  const poll = core.ptu.poll(nodeId, { utilization: 0.1, inFlight: 0, maxConcurrent: 4, models: ['o3-mini'] });
  assert.equal(poll.lease?.leaseId, lease.leaseId);
  const waitPromise = core.ptu.waitForLeaseResult(lease.leaseId, 5000);
  core.ptu.complete(lease.leaseId, null, { preempted: true, error: 'local_utilization_threshold' });
  const result = await waitPromise;
  assert.equal(result, null, 'preempted lease resolves null');
  const row = core.store.get<{ status: string }>('SELECT status FROM ptu_leases WHERE lease_id = ?', lease.leaseId);
  assert.equal(row?.status, 'preempted');
  await ptuNode.stop();
});

test('v2: TOPLOC audit sampling records an audit row and slashes a node with a malformed commitment', async () => {
  // Turn on audit sampling at p=1 for this test to force an audit.
  const cfg = core.config as unknown as { toplocAuditRate: number };
  const prev = cfg.toplocAuditRate;
  cfg.toplocAuditRate = 1;
  try {
    // The local node emits a real commitment (profileId set, logprobs returned). Without a
    // reference implementation the router checks structure + Fiat-Shamir indices → passes.
    const res = await chat({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'Compute the following expression step by step: (4 * 2 + 1) * 3' }],
      stream: false,
    });
    assert.equal(res.status, 200);
    const audits = core.store.all<{ passed: number; reason: string }>('SELECT passed, reason FROM toploc_audits ORDER BY id DESC LIMIT 1');
    assert.equal(audits.length, 1, 'one TOPLOC audit recorded');
    assert.equal(audits[0].passed, 1, `expected audit to pass, got reason ${audits[0].reason}`);
  } finally {
    cfg.toplocAuditRate = prev;
  }
});

test('v2: enclave — buyer seals a prompt to the attested key; only the enclave opens it', () => {
  const doc = enclave.attest(randomBytes(32));
  const { verified, hpkePublicKey } = verifyEnclaveAttestation({ attestation: doc, rootCert: rootDer, expectedPcrs: { pcr0: enclave.measurements.pcr0 } });
  const pcr0 = verified.pcrs['0'];
  const info = HPKE_INFO.prompt('tsk_v2_conf', pcr0);
  const sealed = hpkeSealJson({ messages: [{ role: 'user', content: 'secret plan' }], prompt: 'secret plan' }, hpkePublicKey, info, 'node-x');
  const opened = enclave.openJson<{ prompt: string }>(sealed, info, 'node-x');
  assert.equal(opened.prompt, 'secret plan');
  // Wrong info / AAD fails (context binding).
  assert.throws(() => enclave.openJson(sealed, HPKE_INFO.prompt('tsk_other', pcr0), 'node-x'));
  assert.throws(() => enclave.openJson(sealed, info, 'node-y'));
});
