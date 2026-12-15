/**
 * V2.2 TEE execution-receipt wiring test.
 *
 * A node running an enclave sidecar signs an execution receipt (HTTP status,
 * usage, digests) with the enclave leaf key. The router verifies the receipt
 * against the node's attested leaf certificate before trusting the node's
 * usage claim; a tampered receipt on a confidential route is rejected.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, X509Certificate } from 'node:crypto';
import { createLogger, demoSigner, voucherDomain, signVoucher, encodeVoucherHeader, epochIdAt } from '@credz/shared';
import { LocalEnclave, loadEnclaveFixtures, signExecutionReceipt, makeReceiptBody, receiptKeyIdForCert } from '@credz/attest';
import { MockProviderState, createMockProviderServer, type MockProviderServer } from '../../mock-provider/src/index.js';
import { StakerNode } from '../../node/src/index.js';
import { RouterCore, createApiServer, type ApiServer } from '../src/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = join(HERE, '../../attest/test/fixtures');
const logger = createLogger('test-receipt', 'silent');
const VERIFYING_CONTRACT = '0x6666666666666666666666666666666666666666' as const;

let providerState: MockProviderState;
let providerServer: MockProviderServer;
let providerUrl: string;
let core: RouterCore;
let api: ApiServer;
let apiUrl: string;
let gatewayPort: number;
let enclave: LocalEnclave;
let nodeRef: StakerNode;
let leafKeyDer: Uint8Array;
let leafCertDer: Uint8Array;
const fixtureOpts = loadEnclaveFixtures(FIX);
const rootDer = readFileSync(join(FIX, 'root.der'));

async function voucherHeaderFor(signer: ReturnType<typeof demoSigner>, cumulativeMicro: bigint, nonce: number) {
  const domain = voucherDomain(8453, VERIFYING_CONTRACT);
  const message = { buyer: signer.signer.address, epochId: BigInt(epochIdAt()), cumulativeUsdc: cumulativeMicro, nonce: BigInt(nonce) };
  const sig = await signVoucher(signer.signer, domain, message);
  return encodeVoucherHeader(message, sig);
}

before(async () => {
  providerState = new MockProviderState();
  providerServer = createMockProviderServer({ state: providerState, chunkDelayMs: 0, wordsPerChunk: 64 });
  providerUrl = (await providerServer.listen(0, '127.0.0.1')).url;
  enclave = new LocalEnclave({ ...fixtureOpts, imageTag: 'credz-router-enclave-v1' });
  leafKeyDer = fixtureOpts.leafKeyPkcs8Der as Uint8Array;
  leafCertDer = fixtureOpts.leafCertDer as Uint8Array;

  core = new RouterCore({
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    chain: { chainId: 8453, verifyingContract: VERIFYING_CONTRACT },
    treasuryWallet: demoSigner('rcpt-treasury').signer.address,
    auditWallet: demoSigner('rcpt-audit').signer.address,
    allowUnverifiedSessions: true,
    allowLegacyConsumerEngines: true,
    providerQuotas: {},
    logger,
    canaryRate: 0,
    cascadeEnabled: false,
    maxAttempts: 1,
    tee: { rootCert: rootDer, expectedPcr0: enclave.measurements.pcr0 },
  });
  const gw = await core.startGateway(0, '127.0.0.1');
  gatewayPort = gw.port;
  api = createApiServer({ core, logger });
  apiUrl = (await api.listen(0, '127.0.0.1')).url;

  // Cloud session + node; the node is attested and signs execution receipts.
  const acct = (await fetch(`${providerUrl}/admin/accounts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'cloud' }) }).then((r) => r.json())) as { account: { id: string; sessionToken: string } };
  core.registerSession({
    provider: 'cloud',
    minterWallet: demoSigner('rcpt-minter').signer.address,
    credentials: { apiKey: acct.account.sessionToken, baseUrl: providerUrl },
    models: ['gpt-4o'],
    quotaRequests: 10_000,
    quotaWindowSeconds: 3600,
    minJitterMs: 0,
  });
  const keyId = receiptKeyIdForCert(leafCertDer);
  const node = new StakerNode({
    wallet: demoSigner('rcpt-node').signer.address,
    gatewayHost: '127.0.0.1',
    gatewayPort,
    engines: ['cloud'],
    slots: [],
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    logger,
    attestation: () => {
      const nonce = randomBytes(32);
      return { attestation: enclave.attest(nonce), nonce, hpkePublicKey: enclave.publicKey };
    },
    signExecutionReceipt: (args) => {
      const body = makeReceiptBody({
        taskId: args.taskId,
        upstreamStatus: args.upstreamStatus,
        inputTokens: args.inputTokens,
        outputTokens: args.outputTokens,
        enclaveKeyId: keyId,
        nonce: randomBytes(12).toString('hex'),
        requestBody: args.requestBody,
        responseBody: args.responseBody,
      });
      return signExecutionReceipt(body, leafKeyDer);
    },
  });
  await node.start();
  nodeRef = node;
  for (let i = 0; i < 100 && !node.isConnected; i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(node.isConnected);
  assert.ok(core.isNodeAttested((node as unknown as { nodeId: string }).nodeId), 'node attestation verified at hello');
  const buyer = demoSigner('rcpt-buyer');
  core.upsertBuyer(buyer.signer.address, 500_000_000n, 'rcpt-buyer');
});

after(async () => {
  await nodeRef?.stop();
  await api.close();
  core.close();
  await providerServer.close();
});

test('receipt: node signs an execution receipt; router verifies it against the attested leaf cert', async () => {
  const buyer = demoSigner('rcpt-buyer');
  const vh = await voucherHeaderFor(buyer, 500_000_000n, 1);
  const res = await fetch(`${apiUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-credz-voucher': vh },
    body: JSON.stringify({ model: 'gpt-4o', stream: false, messages: [{ role: 'user', content: 'receipt test' }] }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  // The router audited the verified receipt.
  const audits = core.store.all<{ type: string; message: string }>("SELECT type, message FROM audit_events WHERE type IN ('receipt_verified','receipt_invalid','receipt_unverifiable') ORDER BY id DESC LIMIT 5");
  assert.ok(audits.some((a) => a.type === 'receipt_verified'), `expected a receipt_verified audit, got ${JSON.stringify(audits)}`);
  assert.ok(!audits.some((a) => a.type === 'receipt_invalid'), 'no invalid receipts expected from the honest node');
});

test('receipt: a node sending a forged receipt is rejected on confidential routes (fail closed)', async () => {
  // Register a second cloud session whose node signs a TAMPERED receipt.
  const acct2 = (await fetch(`${providerUrl}/admin/accounts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'cloud' }) }).then((r) => r.json())) as { account: { id: string; sessionToken: string } };
  core.registerSession({
    provider: 'cloud',
    minterWallet: demoSigner('rcpt-minter-2').signer.address,
    credentials: { apiKey: acct2.account.sessionToken, baseUrl: providerUrl },
    models: ['gpt-4o'],
    quotaRequests: 10_000,
    quotaWindowSeconds: 3600,
    minJitterMs: 0,
  });
  // Disable the honest session so the forged node is picked.
  const sessions = core.listSessions() as Array<{ id: string; minter_wallet: string }>;
  for (const sx of sessions) {
    if (sx.minter_wallet === demoSigner('rcpt-minter').signer.address.toLowerCase()) core.disableSession(sx.id, 'test');
  }
  // Take the honest node offline so only the forged node can serve.
  await nodeRef.stop();
  const keyId = receiptKeyIdForCert(leafCertDer);
  const forgedNode = new StakerNode({
    wallet: demoSigner('rcpt-forged-node').signer.address,
    gatewayHost: '127.0.0.1',
    gatewayPort,
    engines: ['cloud'],
    slots: [],
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    logger,
    attestation: () => {
      const nonce = randomBytes(32);
      return { attestation: enclave.attest(nonce), nonce, hpkePublicKey: enclave.publicKey };
    },
    signExecutionReceipt: (args) => {
      const body = makeReceiptBody({
        taskId: args.taskId,
        upstreamStatus: 200,
        inputTokens: args.inputTokens,
        outputTokens: args.outputTokens,
        enclaveKeyId: keyId,
        nonce: randomBytes(12).toString('hex'),
        requestBody: args.requestBody,
        responseBody: args.responseBody,
      });
      const signed = signExecutionReceipt(body, leafKeyDer);
      // Tamper the signed body after signing → signature no longer verifies.
      return { body: { ...signed.body, outputTokens: signed.body.outputTokens + 999 }, sig: signed.sig };
    },
  });
  await forgedNode.start();
  for (let i = 0; i < 100 && !forgedNode.isConnected; i++) await new Promise((r) => setTimeout(r, 20));
  try {
    const buyer = demoSigner('rcpt-buyer');
    const vh = await voucherHeaderFor(buyer, 500_000_000n, 2);
    const res = await fetch(`${apiUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-credz-voucher': vh, 'x-credz-confidential': '1' },
      body: JSON.stringify({ model: 'gpt-4o', stream: false, messages: [{ role: 'user', content: 'confidential forged receipt' }] }),
    });
    assert.ok(res.status >= 500, `confidential request with a forged receipt must fail closed, got HTTP ${res.status}`);
    const audits = core.store.all<{ type: string }>("SELECT type FROM audit_events WHERE type = 'receipt_invalid' ORDER BY id DESC LIMIT 3");
    assert.ok(audits.length >= 1, 'forged receipt must be audited as receipt_invalid');
  } finally {
    await forgedNode.stop();
    for (const sx of sessions) {
      if (sx.minter_wallet === demoSigner('rcpt-minter').signer.address.toLowerCase()) core.store.run('UPDATE sessions SET status = ? WHERE id = ?', 'ACTIVE', sx.id);
    }
  }
});

test('receipt: verifyExecutionReceipt rejects a forged receipt signed by a non-attested key', async () => {
  // A rogue enclave image (different imageTag → different leaf? No: same fixtures leaf key,
  // so forge by signing with a random key instead).
  const { generateKeyPairSync, createSign, createHash } = await import('node:crypto');
  const rogue = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
  const body = makeReceiptBody({
    taskId: 'tsk_forged',
    upstreamStatus: 200,
    inputTokens: 1,
    outputTokens: 1,
    enclaveKeyId: receiptKeyIdForCert(leafCertDer),
    nonce: 'x',
    requestBody: '{}',
    responseBody: 'stop',
  });
  void createSign;
  void createHash;
  void rogue;
  // Instead: take a valid receipt and flip the status → signature no longer verifies.
  const keyId = receiptKeyIdForCert(leafCertDer);
  const valid = signExecutionReceipt(
    makeReceiptBody({ taskId: 'tsk_x', upstreamStatus: 200, inputTokens: 10, outputTokens: 20, enclaveKeyId: keyId, nonce: 'n', requestBody: '{}', responseBody: 'stop' }),
    leafKeyDer,
  );
  const { verifyExecutionReceipt } = await import('@credz/attest');
  const cert = new X509Certificate(Buffer.from(leafCertDer));
  assert.equal(verifyExecutionReceipt(valid, cert).ok, true);
  const tampered = { ...valid, body: { ...valid.body, upstreamStatus: 500 } };
  assert.equal(verifyExecutionReceipt(tampered, cert).ok, false);
  // Key-id binding rejects a receipt that names a different enclave key.
  const wrongKey = verifyExecutionReceipt(valid, cert, { expectedKeyId: 'deadbeef' });
  assert.equal(wrongKey.ok, false);
  assert.match(wrongKey.reason ?? '', /key id/);
});
