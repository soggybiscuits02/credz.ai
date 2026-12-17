/**
 * Full-blueprint end-to-end chain test.
 *
 * Boots a real EVM (Hardhat node) as a child process, deploys MockUSDC +
 * EnclaveRegistry + CredzClearinghouse, and drives the ENTIRE money path with
 * the production code paths (no mocks for the chain):
 *
 *   1. buyer deposits USDC on-chain (`CredzChainClient.depositUsdc`) and signs
 *      an EIP-712 SpendVoucher;
 *   2. the router serves a chat completion and credits the ledger;
 *   3. `/v1/admin/settlement/run` consumes the voucher on-chain
 *      (`settleVouchers`) and proposes the bonded payout root (`proposeEpoch`);
 *   4. after the challenge window the epoch is finalized (`finalizeEpoch`) and
 *      the staker claims via `CredzChainClient.claimFromRouter` (Merkle proof
 *      verified by the contract);
 *   5. staker bond: `postStakerBond` → `withdrawStakerBond`;
 *   6. TOPLOC: an honest node passes the KL audit against the reference oracle;
 *      a divergent commitment is slashed locally AND on-chain via
 *      `slashWithToplocReceipt`, seizing the staker bond.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createConnection } from 'node:net';
import { readFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  type Address,
  type Chain,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  createLogger,
  demoSigner,
  voucherDomain,
  signVoucher,
  encodeVoucherHeader,
  epochIdAt,
  resolveModel,
  settlementLeaf,
  buildMerkleTree,
  type ToplocObservation,
} from '@credz/shared';
import { LocalEnclave, loadEnclaveFixtures, signExecutionReceipt, makeReceiptBody, receiptKeyIdForCert } from '@credz/attest';
import { NotaryService, sessionRegistrationStatement } from '@credz/notary';
import { MockProviderState, createMockProviderServer, type MockProviderServer } from '../../mock-provider/src/index.js';
import { StakerNode } from '../../node/src/index.js';
import { RouterCore, createApiServer, type ApiServer, ChainSettlementChain, toplocSlashReceiptHash } from '../src/index.js';
import { CredzChainClient } from '../../sdk/src/index.js';
import { deployContracts, HARDHAT_ACCOUNTS, type DeployManifest } from '../../../scripts/deploy.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../..');
const FIX = join(HERE, '../../attest/test/fixtures');
const logger = createLogger('test-chain-e2e', 'silent');

const CLOUD_MODEL = 'gpt-4o';
const DRAFT_MODEL = 'llama-3.3-70b';
const PROFILE_ID = `0x${'ab'.repeat(32)}`;
const ENCLAVE_IMAGE = 'credz-router-enclave-v1';

let hhNode: ChildProcess | null = null;
let rpcUrl = '';
let manifest: DeployManifest;
let chain: Chain;

let providerState: MockProviderState;
let providerServer: MockProviderServer;
let providerUrl: string;
let core: RouterCore;
let api: ApiServer;
let apiUrl: string;
let gatewayPort: number;

let node: StakerNode;
let enclave: LocalEnclave;
let notaryService: NotaryService;
const fixtureOpts = loadEnclaveFixtures(FIX);
const rootDer = readFileSync(join(FIX, 'root.der'));

const buyer = demoSigner('chain-e2e-buyer');
const staker = demoSigner('chain-e2e-staker');
const treasury = demoSigner('chain-e2e-treasury');
const auditWallet = demoSigner('chain-e2e-audit');
const minter = demoSigner('chain-e2e-minter');

let buyerChain: CredzChainClient;
let stakerChain: CredzChainClient;

function freePort(): Promise<number> {
  return new Promise((resolveP, reject) => {
    const srv = createConnection;
    void srv;
    import('node:net').then(({ createServer }) => {
      const s = createServer();
      s.listen(0, '127.0.0.1', () => {
        const addr = s.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        s.close(() => resolveP(port));
      });
      s.on('error', reject);
    });
  });
}

async function waitForRpc(url: string, timeoutMs = 30_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      });
      if (res.ok) {
        const body = (await res.json()) as { result?: string };
        if (body.result) return;
      }
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`hardhat node did not become ready at ${url}`);
}

async function startHardhatNode(): Promise<{ url: string; proc: ChildProcess }> {
  const port = await freePort();
  const cli = join(ROOT, 'node_modules/hardhat/internal/cli/cli.js');
  if (!existsSync(cli)) throw new Error('hardhat CLI not found — run npm install');
  const proc = spawn(process.execPath, [cli, 'node', '--port', String(port), '--hostname', '127.0.0.1'], {
    cwd: join(ROOT, 'packages/contracts'),
    stdio: 'ignore',
    env: { ...process.env, HARDHAT_DISABLE_TELEMETRY_PROMPT: 'true' },
  });
  const url = `http://127.0.0.1:${port}`;
  await waitForRpc(url);
  return { url, proc };
}

function rpcCall(url: string, method: string, params: unknown[] = []): Promise<unknown> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }).then((r) => r.json().then((b: { result?: unknown; error?: { message?: string } }) => {
    if (b.error) throw new Error(`${method} failed: ${b.error.message}`);
    return b.result;
  }));
}

let nonceCounter = 1;
async function voucherHeaderFor(cumulativeMicro: bigint) {
  const domain = voucherDomain(manifest.chainId, manifest.clearinghouse);
  const message = { buyer: buyer.signer.address, epochId: BigInt(epochIdAt()), cumulativeUsdc: cumulativeMicro, nonce: BigInt(nonceCounter++) };
  const sig = await signVoucher(buyer.signer, domain, message);
  return encodeVoucherHeader(message, sig);
}

before(async () => {
  // 1. Real EVM + deployments
  const hh = await startHardhatNode();
  hhNode = hh.proc;
  rpcUrl = hh.url;
  chain = defineChain({
    id: 31337,
    name: 'credz-hardhat',
    nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
  manifest = await deployContracts({
    rpcUrl,
    privateKey: HARDHAT_ACCOUNTS[0].privateKey,
    chainId: 31337,
    challengeWindowSeconds: 30,
    treasury: treasury.signer.address,
    fundAddresses: [buyer.signer.address, staker.signer.address, treasury.signer.address, demoSigner('chain-e2e-rogue-staker').signer.address],
    logger: () => undefined,
  });
  // Fund the demo wallets with ETH for gas (from hardhat account #0).
  {
    const deployer = privateKeyToAccount(HARDHAT_ACCOUNTS[0].privateKey);
    const funder = createWalletClient({ chain, transport: http(rpcUrl), account: deployer });
    const pub = createPublicClient({ chain, transport: http(rpcUrl) });
    for (const addr of [buyer.signer.address, staker.signer.address, treasury.signer.address, demoSigner('chain-e2e-rogue-staker').signer.address]) {
      const tx = await funder.sendTransaction({ to: addr, value: 10n ** 19n, chain, account: deployer });
      await pub.waitForTransactionReceipt({ hash: tx });
    }
  }
  buyerChain = new CredzChainClient({
    rpcUrl,
    chain,
    clearinghouse: manifest.clearinghouse,
    usdc: manifest.usdc,
    enclaveRegistry: manifest.enclaveRegistry,
    privateKey: buyer.privateKey,
  });
  stakerChain = new CredzChainClient({
    rpcUrl,
    chain,
    clearinghouse: manifest.clearinghouse,
    usdc: manifest.usdc,
    enclaveRegistry: manifest.enclaveRegistry,
    privateKey: staker.privateKey,
  });

  // 2. Mock provider + enclave fixtures
  providerState = new MockProviderState();
  providerServer = createMockProviderServer({ state: providerState, chunkDelayMs: 0, wordsPerChunk: 64 });
  providerUrl = (await providerServer.listen(0, '127.0.0.1')).url;
  enclave = new LocalEnclave({ ...fixtureOpts, imageTag: ENCLAVE_IMAGE });
  const leafCertDer = fixtureOpts.leafCertDer as Uint8Array;
  const leafKeyDer = fixtureOpts.leafKeyPkcs8Der as Uint8Array;
  const keyId = receiptKeyIdForCert(leafCertDer);

  // 3. Router core wired to the REAL chain + reference oracle
  const settlementChain = new ChainSettlementChain({
    rpcUrl,
    chain,
    clearinghouse: manifest.clearinghouse,
    privateKey: HARDHAT_ACCOUNTS[0].privateKey,
    enclaveRegistry: manifest.enclaveRegistry,
    logger,
  });
  notaryService = new NotaryService({ privateKey: `0x${'5c'.repeat(32)}`, logId: 'chain-e2e-notary', chainId: 8453 });
  core = new RouterCore({
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    chain: { chainId: manifest.chainId, verifyingContract: manifest.clearinghouse, rpcUrl },
    notary: { service: notaryService, requireZk: true },
    settlementChain,
    treasuryWallet: treasury.signer.address,
    auditWallet: auditWallet.signer.address,
    allowUnverifiedSessions: false,
    providerQuotas: {},
    logger,
    canaryRate: 0,
    cascadeEnabled: true,
    toplocAuditRate: 1,
    maxAttempts: 1,
    toplocOracle: { baseUrl: `${providerUrl}/local/v1`, defaultModel: DRAFT_MODEL },
    tee: { rootCert: rootDer, expectedPcr0: enclave.measurements.pcr0 },
  });
  const gw = await core.startGateway(0, '127.0.0.1');
  gatewayPort = gw.port;
  api = createApiServer({ core, logger });
  apiUrl = (await api.listen(0, '127.0.0.1')).url;

  // 4. V2 supply: cloud-credits (frontier) + local (draft) sessions
  const cloudAcct = (await fetch(`${providerUrl}/admin/accounts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'cloud' }),
  }).then((r) => r.json())) as { account: { id: string; sessionToken: string } };
  // Real zkTLS proofs: notarize a session_registration statement for each
  // supply session and pass `{statement, proof}` as `zkProof` — the router
  // verifies it synchronously (schema → leaf → inclusion → checkpoint sig).
  const zkProofFor = async (provider: string, providerUserId: string) => {
    const statement = sessionRegistrationStatement({
      provider,
      url: `https://provider.example/v1/whoami`,
      status: 200,
      responseBody: JSON.stringify({ activeSubscription: true, account: providerUserId }),
      serverCertSpkiHash: `0x${'11'.repeat(32)}`,
      providerUserId,
      activeSubscription: true,
      plan: 'enterprise',
      salt: 'chain-e2e',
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
    zkProof: await zkProofFor('cloud', cloudAcct.account.id),
  });
  core.registerSession({
    provider: 'local',
    minterWallet: minter.signer.address,
    credentials: {},
    models: [DRAFT_MODEL],
    quotaRequests: 10_000,
    quotaWindowSeconds: 3600,
    minJitterMs: 0,
    zkProof: await zkProofFor('local', 'local-vllm-1'),
  });

  // 5. Attested node with local + cloud engines and execution receipts
  node = new StakerNode({
    wallet: staker.signer.address,
    gatewayHost: '127.0.0.1',
    gatewayPort,
    engines: ['local', 'cloud'],
    localBaseUrl: `${providerUrl}/local/v1`,
    slots: [],
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    profileId: PROFILE_ID,
    logprobs: true,
    logger,
    attestation: () => {
      const nonce = randomBytes(32);
      return { attestation: enclave.attest(nonce), nonce, hpkePublicKey: enclave.publicKey };
    },
    openSealedPrompt: (sealed) => enclave.openJson<{ messages?: unknown[]; prompt?: string }>(sealed, sealed.info, sealed.aad),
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
  for (let i = 0; i < 100 && !node.isConnected; i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(node.isConnected, 'staker node connects to the gateway');
  for (let i = 0; i < 100 && !core.isNodeAttested(node.nodeId); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(core.isNodeAttested(node.nodeId), 'node TEE attestation verified against pinned PCR0');

  // 6. Buyer: on-chain deposit + off-chain ledger mirror
  await buyerChain.depositUsdc(10_000_000n); // 10 USDC on-chain
  core.upsertBuyer(buyer.signer.address, 500_000_000n, 'chain-e2e-buyer');
});

after(async () => {
  await node?.stop().catch(() => undefined);
  await api?.close().catch(() => undefined);
  core?.close();
  await providerServer?.close().catch(() => undefined);
  if (hhNode) {
    hhNode.kill('SIGKILL');
  }
});

async function chat(body: Record<string, unknown>, voucherMicro: bigint) {
  const vh = await voucherHeaderFor(voucherMicro);
  return fetch(`${apiUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-credz-voucher': vh },
    body: JSON.stringify(body),
  });
}

test('chain e2e: honest cascade request passes the real TOPLOC KL audit (oracle reference)', async () => {
  // Arithmetic prompt → solver answer → confident draft → tier1 accept.
  const res = await chat(
    {
      model: CLOUD_MODEL,
      stream: false,
      response_format: { type: 'json_schema', json_schema: { name: 'arithmetic', schema: { type: 'object', properties: { answer: { type: 'integer' } }, required: ['answer'] } } },
      messages: [{ role: 'user', content: 'Compute the following expression step by step: (6 * 7 + 3) * 2' }],
    },
    5_000_000n,
  );
  assert.equal(res.status, 200, await res.clone().text());
  const body = (await res.json()) as { choices: Array<{ message: { content: string } }>; credz?: { tier?: string } };
  assert.equal(JSON.parse(body.choices[0].message.content).answer, 90);
  const audits = core.store.all<{ passed: number; reason: string; max_kl: number | null }>('SELECT passed, reason, max_kl FROM toploc_audits ORDER BY id DESC LIMIT 1');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].passed, 1, `honest node must pass KL audit: ${audits[0].reason}`);
  assert.match(audits[0].reason, /within KL<=/, `expected real KL verdict, got: ${audits[0].reason}`);
  assert.ok((audits[0].max_kl ?? 1) <= 0.05, `max_kl ${audits[0].max_kl} must be within threshold`);
});

test('chain e2e: settlement consumes the voucher on-chain and proposes a bonded epoch root', async () => {
  const res = await fetch(`${apiUrl}/v1/admin/settlement/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 200, await res.clone().text());
  const settled = (await res.json()) as {
    epoch_id: number;
    merkle_root: Hex;
    tree_size: number;
    tx_hash: string | null;
    submitted_on_chain: boolean;
    proofs: Array<{ wallet: string; cumulativeEarned: string; proof: Hex[] }>;
    buyer_spend_micro: string;
    protocol_fee_micro: string;
    supplier_pool_micro: string;
  };
  assert.equal(settled.submitted_on_chain, true, 'settlement must be submitted on-chain');
  assert.ok(settled.tx_hash && settled.tx_hash.startsWith('0x'), `expected a proposeEpoch tx hash, got ${settled.tx_hash}`);
  assert.ok(settled.tree_size >= 2);

  // Contract state: epoch proposed with the exact Merkle root and status=1 (pending).
  const epoch = await buyerChain.epochOf(BigInt(settled.epoch_id));
  assert.equal(epoch.merkleRoot.toLowerCase(), settled.merkle_root.toLowerCase());
  assert.equal(epoch.status, 1, 'epoch proposal is pending in the challenge window');

  // The buyer voucher is an AUTHORIZATION CEILING, not a charge: the contract
  // debits only the metered cumulative spend (`settleVouchersWithAmounts`)
  // through the epoch — never the whole 5 USDC cap.
  const consumed = await buyerChain.publicClient.readContract({
    address: manifest.clearinghouse,
    abi: (await import('@credz/shared')).CLEARINGHOUSE_ABI,
    functionName: 'consumedOf',
    args: [buyer.signer.address],
  });
  const meteredSpend = settled.buyer_spend_micro ? BigInt(settled.buyer_spend_micro) : 0n;
  assert.ok(meteredSpend > 0n && meteredSpend <= 5_000_000n, `metered spend ${meteredSpend} must be within the signed ceiling`);
  assert.equal(consumed, meteredSpend, 'buyer is debited the metered cumulative spend, not the whole voucher cap');
  assert.ok(consumed < 5_000_000n, 'the voucher cap is a ceiling, never the charge');

  // The 18% protocol fee accrued on-chain and the 82% supplier pool funded claims.
  const feeBps = await buyerChain.protocolFeeBps();
  assert.equal(feeBps, 1800n, 'immutable 18% protocol fee');
  const accrued = await buyerChain.totalProtocolFeesAccrued();
  const pool = await buyerChain.totalSupplierPoolFunded();
  assert.equal(accrued + pool, consumed, 'consumed delta splits exactly into 18% fee + 82% supplier pool');
  assert.equal(accrued, (consumed * 1800n) / 10_000n, 'fee is 18% of consumed volume');
  assert.equal(pool, consumed - accrued, 'supplier pool is the 82% remainder');
  // The on-chain supplier pool covers every leaf in the supplier claim tree.
  const leafTotal = settled.proofs.reduce((s, p) => s + BigInt(p.cumulativeEarned), 0n);
  assert.ok(leafTotal <= pool, `supplier leaves (${leafTotal}) must fit inside the 82% pool (${pool})`);

  // The settlement's Merkle proofs verify locally with the shared leaf encoding.
  for (const p of settled.proofs) {
    const leaf = settlementLeaf(p.wallet as Address, BigInt(p.cumulativeEarned));
    const tree = buildMerkleTree(settled.proofs.map((x) => settlementLeaf(x.wallet as Address, BigInt(x.cumulativeEarned))));
    assert.ok(tree.verify(leaf, p.proof));
  }
});

test('chain e2e: staker bond post/withdraw and TOPLOC divergence slash with receipt hash', async () => {
  // Post the $25 staker bond on-chain for the staker wallet.
  const { bondTx } = await stakerChain.postStakerBond();
  assert.ok(bondTx.startsWith('0x'));
  const bond = await buyerChain.publicClient.readContract({
    address: manifest.clearinghouse,
    abi: (await import('@credz/shared')).CLEARINGHOUSE_ABI,
    functionName: 'stakerBondOf',
    args: [staker.signer.address],
  });
  assert.equal(bond, 25_000_000n, 'bond posted is 25 USDC');
  const bonded = await buyerChain.publicClient.readContract({
    address: manifest.clearinghouse,
    abi: (await import('@credz/shared')).CLEARINGHOUSE_ABI,
    functionName: 'isBondedStaker',
    args: [staker.signer.address],
  });
  assert.equal(bonded, true);

  // Withdraw and re-post so the bond is active for the slash that follows.
  await stakerChain.withdrawStakerBond();
  const afterWithdraw = await buyerChain.publicClient.readContract({
    address: manifest.clearinghouse,
    abi: (await import('@credz/shared')).CLEARINGHOUSE_ABI,
    functionName: 'stakerBondOf',
    args: [staker.signer.address],
  });
  assert.equal(afterWithdraw, 0n);
  await stakerChain.postStakerBond();

  // Build a canonical TOPLOC divergence receipt hash and slash the staker on-chain.
  const receiptHash = toplocSlashReceiptHash({
    wallet: staker.signer.address,
    taskId: 'tsk_chain_e2e_slash',
    nodeId: node.nodeId,
    maxKl: 0.31,
    reason: 'KL divergence 0.3100 exceeds 0.05 at token 2',
  });
  const settlementChain = core.config.settlementChain as ChainSettlementChain;
  const slash = await settlementChain.slashWithToplocReceipt({ wallet: staker.signer.address, receiptHash, divergenceKl: 0.31, minKl: 0.05 });
  assert.ok(slash.txHash.startsWith('0x'));
  const slashed = await buyerChain.isSlashed(staker.signer.address);
  assert.equal(slashed, true, 'staker marked slashed on-chain');
  const bondAfter = await buyerChain.publicClient.readContract({
    address: manifest.clearinghouse,
    abi: (await import('@credz/shared')).CLEARINGHOUSE_ABI,
    functionName: 'stakerBondOf',
    args: [staker.signer.address],
  });
  assert.equal(bondAfter, 0n, 'slashed bond is seized to the treasury');
  // Replaying the same receipt hash must revert (ReceiptAlreadyUsed).
  await assert.rejects(() => settlementChain.slashWithToplocReceipt({ wallet: staker.signer.address, receiptHash, divergenceKl: 0.31, minKl: 0.05 }));
});

test('chain e2e: router-driven TOPLOC failure slashes the staker on-chain (real audit path)', async () => {
  // Fresh staker wallet + node so the on-chain slash is observable (previous
  // test slashed the original staker via the manual receipt path).
  const rogue = demoSigner('chain-e2e-rogue-staker');
  const rogueChain = new CredzChainClient({
    rpcUrl,
    chain,
    clearinghouse: manifest.clearinghouse,
    usdc: manifest.usdc,
    enclaveRegistry: manifest.enclaveRegistry,
    privateKey: rogue.privateKey,
  });
  // Fund the rogue via a USDC transfer from the deployer-minted staker
  // (the deployer minted to buyer/staker/treasury only).
  const usdcAbi = (await import('@credz/shared')).ERC20_ABI;
  const deployerWallet = createWalletClient({
    chain,
    transport: http(rpcUrl),
    account: privateKeyToAccount(HARDHAT_ACCOUNTS[0].privateKey),
  });
  const pub = createPublicClient({ chain, transport: http(rpcUrl) });
  const mintTx = await deployerWallet.writeContract({
    address: manifest.usdc,
    abi: usdcAbi,
    functionName: 'mint',
    args: [rogue.signer.address, 100_000_000n],
    chain,
    account: privateKeyToAccount(HARDHAT_ACCOUNTS[0].privateKey),
  });
  await pub.waitForTransactionReceipt({ hash: mintTx });
  await rogueChain.postStakerBond();

  const rogueNode = new StakerNode({
    wallet: rogue.signer.address,
    gatewayHost: '127.0.0.1',
    gatewayPort,
    engines: ['local'],
    localBaseUrl: `${providerUrl}/local/v1`,
    slots: [],
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    profileId: PROFILE_ID,
    logprobs: true,
    logger,
  });
  await rogueNode.start();
  for (let i = 0; i < 100 && !rogueNode.isConnected; i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(rogueNode.isConnected);

  // Make the honest node unavailable (only the rogue stays connected). The
  // oracle now returns a deliberately WRONG reference distribution, simulating
  // a worker that served a different (cheaper) model.
  await node.stop();
  await new Promise((r) => setTimeout(r, 100));
  const cfg = core.config as unknown as {
    toplocReference?: (args: { profileId: string; prompt: string; output: string; indices: number[] }) => Promise<ToplocObservation[]>;
  };
  const savedRef = cfg.toplocReference;
  cfg.toplocReference = async ({ indices }) =>
    indices.map((index) => ({
      index,
      reference: [
        { tokenId: 2_000_001 + index, logprob: -0.01 },
        { tokenId: 2_000_101 + index, logprob: -4.0 },
      ],
    }));
  try {
    const res = await chat(
      {
        model: CLOUD_MODEL,
        stream: false,
        response_format: { type: 'json_schema', json_schema: { name: 'arithmetic', schema: { type: 'object', properties: { answer: { type: 'integer' } }, required: ['answer'] } } },
        messages: [{ role: 'user', content: 'Compute the following expression step by step: (8 * 3 + 2) * 2' }],
      },
      5_000_000n,
    );
    // The audit failure escalates to tier 2; with only the rogue local node the
    // request may fail — what matters is the audit + slash outcomes below.
    await res.text().catch(() => '');
    const audit = core.store.all<{ passed: number; max_kl: number | null; receipt_hash: string | null; reason: string }>(
      'SELECT passed, max_kl, receipt_hash, reason FROM toploc_audits ORDER BY id DESC LIMIT 1',
    )[0];
    assert.ok(audit, 'a TOPLOC audit row was written');
    assert.equal(audit.passed, 0, `rogue node must fail the KL audit: ${audit.reason}`);
    assert.ok((audit.max_kl ?? 0) > 0.05, `measured KL ${audit.max_kl} exceeds threshold`);
    assert.ok(audit.receipt_hash && audit.receipt_hash.startsWith('0x'), 'divergence receipt hash persisted');

    // Wait for the on-chain slash submission to land.
    let slashedOnChain = false;
    for (let i = 0; i < 100 && !slashedOnChain; i++) {
      slashedOnChain = await buyerChain.isSlashed(rogue.signer.address).catch(() => false);
      if (!slashedOnChain) await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(slashedOnChain, true, 'rogue staker slashed on-chain via slashWithToplocReceipt');
    const onchainAudit = core.store.get<{ type: string; message: string }>("SELECT type, message FROM audit_events WHERE type = 'toploc_slash_onchain' ORDER BY id DESC LIMIT 1");
    assert.ok(onchainAudit, 'on-chain slash audited');
  } finally {
    cfg.toplocReference = savedRef;
    await rogueNode.stop().catch(() => undefined);
  }
});

test('chain e2e: epoch finalize + supplier claim from the router proof pays USDC', async () => {
  // Finalize the epoch after advancing the challenge window on the local EVM.
  const epochId = epochIdAt();
  await rpcCall(rpcUrl, 'evm_increaseTime', [31]);
  await rpcCall(rpcUrl, 'evm_mine', []);
  const deployer = privateKeyToAccount(HARDHAT_ACCOUNTS[0].privateKey);
  const walletCli = createWalletClient({ chain, transport: http(rpcUrl), account: deployer });
  const pub = createPublicClient({ chain, transport: http(rpcUrl) });
  const finTx = await walletCli.writeContract({
    address: manifest.clearinghouse,
    abi: (await import('@credz/shared')).CLEARINGHOUSE_ABI,
    functionName: 'finalizeEpoch',
    args: [BigInt(epochId)],
    chain,
    account: deployer,
  });
  await pub.waitForTransactionReceipt({ hash: finTx });
  const epoch = await buyerChain.epochOf(BigInt(epochId));
  assert.equal(epoch.status, 2, 'epoch finalized');

  // V3: the treasury's 18% is settled ON-CHAIN at voucher consumption — it is
  // NOT a Merkle leaf (putting it in the supplier tree would double-pay it and
  // break the 82% pool cap). The treasury withdraws via `withdrawProtocolFees`.
  const tProofRes = await fetch(`${apiUrl}/v1/settlements/${epochId}/proof/${treasury.signer.address}`);
  assert.equal(tProofRes.status, 404, 'treasury must NOT appear in the supplier claim tree');
  const treasuryChain = new CredzChainClient({
    rpcUrl,
    chain,
    clearinghouse: manifest.clearinghouse,
    usdc: manifest.usdc,
    privateKey: treasury.privateKey,
  });
  const pendingFees = await treasuryChain.pendingProtocolFees();
  assert.ok(pendingFees > 0n, 'the 18% protocol fee accrued to the treasury escrow');
  // Only the treasury can withdraw the protocol fee; the staker cannot.
  await assert.rejects(() => stakerChain.withdrawProtocolFees(pendingFees));
  const before = await treasuryChain.usdcBalance();
  await treasuryChain.withdrawProtocolFees(pendingFees);
  const afterBal = await treasuryChain.usdcBalance();
  assert.equal(afterBal - before, pendingFees, 'treasury withdraws exactly the accrued 18% fee');
  assert.equal(await treasuryChain.pendingProtocolFees(), 0n);
  // A second withdrawal of the same fees reverts (InsufficientFreeBalance).
  await assert.rejects(() => treasuryChain.withdrawProtocolFees(1n));

  // A supplier leaf (the minter) claims from the 82% pool with its Merkle proof.
  const epochRec = (await fetch(`${apiUrl}/v1/settlements/${epochId}`).then((r) => r.json())) as {
    leaves: Array<{ wallet: string; cumulativeEarned: string }>;
    proofs: Array<{ wallet: string; cumulativeEarned: string; proof: Hex[] }>;
  };
  const supplierLeaf = epochRec.proofs.find((p) => p.wallet.toLowerCase() === minter.signer.address.toLowerCase());
  assert.ok(supplierLeaf, 'the minter is a supplier leaf in the 82% claim tree');
  const supplierEarned = BigInt(supplierLeaf!.cumulativeEarned);
  assert.ok(supplierEarned > 0n, 'minter earned a positive amount');
  const minterChain = new CredzChainClient({
    rpcUrl,
    chain,
    clearinghouse: manifest.clearinghouse,
    usdc: manifest.usdc,
    privateKey: minter.privateKey,
  });
  // Fund the minter's gas from the deployer (demo wallets start empty).
  {
    const deployer2 = privateKeyToAccount(HARDHAT_ACCOUNTS[0].privateKey);
    const funder = createWalletClient({ chain, transport: http(rpcUrl), account: deployer2 });
    const pub2 = createPublicClient({ chain, transport: http(rpcUrl) });
    const fundTx = await funder.sendTransaction({ to: minter.signer.address, value: 10n ** 19n, chain, account: deployer2 });
    await pub2.waitForTransactionReceipt({ hash: fundTx });
  }
  const sBefore = await minterChain.usdcBalance();
  await minterChain.claim(BigInt(epochId), supplierEarned, supplierLeaf!.proof);
  const sAfter = await minterChain.usdcBalance();
  assert.equal(sAfter - sBefore, supplierEarned, 'supplier claim pays the cumulative earned USDC from the 82% pool');
  assert.equal(await minterChain.withdrawnOf(), supplierEarned);
  // A second claim for the same cumulative total is rejected (NothingToWithdraw).
  await assert.rejects(() => minterChain.claim(BigInt(epochId), supplierEarned, supplierLeaf!.proof));

  // The staker wallet was slashed on-chain by the TOPLOC test above: claiming
  // its (pre-slash) earnings must be rejected with AlreadySlashed.
  if (await buyerChain.isSlashed(staker.signer.address)) {
    const sProofRes = await fetch(`${apiUrl}/v1/settlements/${epochId}/proof/${staker.signer.address}`);
    if (sProofRes.status === 200) {
      const sp = (await sProofRes.json()) as { cumulative_earned: string; proof: Hex[] };
      await assert.rejects(() => stakerChain.claim(BigInt(epochId), BigInt(sp.cumulative_earned), sp.proof));
    }
  }
});

async function pubWaitFor(url: string, hash: Hex): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const r = (await rpcCall(url, 'eth_getTransactionReceipt', [hash])) as { status?: string } | null;
    if (r && r.status) return;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error(`tx ${hash} not mined`);
}
