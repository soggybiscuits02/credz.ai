/**
 * Standalone V2 demo seeder — boots a temporary stack (or targets a running
 * devnet when CREDZ_API_URL is set) and populates it with realistic V2 data:
 * cloud-credits + local supply sessions with real zkTLS proofs, an attested
 * node, a funded buyer, chat, canary and epoch settlement.
 *
 *   npm run seed
 *
 * Env:
 *   CREDZ_API_URL        if set, use an already running router API instead of booting one
 *   CREDZ_MOCK_URL       mock provider URL (required with CREDZ_API_URL)
 *   CREDZ_NOTARY_URL     notary URL (required with CREDZ_API_URL)
 *   CREDZ_EXTERNAL_CHAIN=1 use CREDZ_RPC_URL/CREDZ_CLEARINGHOUSE as the settlement chain
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { defineChain, type Address, type Chain, type Hex } from 'viem';
import { createLogger, demoSigner, CLEARINGHOUSE_ABI } from '@credz/shared';
import { MockProviderState, createMockProviderServer } from '@credz/mock-provider';
import { NotaryService, createNotaryServer } from '@credz/notary';
import { LocalEnclave, loadEnclaveFixtures, signExecutionReceipt, makeReceiptBody, receiptKeyIdForCert } from '@credz/attest';
import { StakerNode } from '@credz/node';
import { RouterCore, createApiServer, ChainSettlementChain } from '@credz/router';
import { seedDemo } from './seed-helpers.js';
import { HARDHAT_ACCOUNTS } from './deploy.js';

const logger = createLogger('credz-seed', 'info');
const ROOT = resolve(import.meta.dirname ?? '.', '..');
const FIXTURES = join(ROOT, 'packages/attest/test/fixtures');

async function main() {
  if (process.env.CREDZ_API_URL) {
    const providerUrl = process.env.CREDZ_MOCK_URL;
    const notaryUrl = process.env.CREDZ_NOTARY_URL;
    if (!providerUrl) throw new Error('CREDZ_MOCK_URL required when seeding a running devnet (mock provider URL)');
    if (!notaryUrl) throw new Error('CREDZ_NOTARY_URL required when seeding a running devnet (notary URL)');
    const result = await seedRemote({ apiUrl: process.env.CREDZ_API_URL, providerUrl, notaryUrl });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  // Self-contained mode: boot a temporary stack, seed, report, tear down.
  const providerState = new MockProviderState();
  const providerServer = createMockProviderServer({ state: providerState, chunkDelayMs: 0 });
  const providerUrl = (await providerServer.listen(0, '127.0.0.1')).url;
  const notaryService = new NotaryService({ logId: 'credz-seed-notary' });
  const notaryServer = createNotaryServer(notaryService);
  const notaryUrl = (await notaryServer.listen(0, '127.0.0.1')).url;

  // Optional live settlement chain (external RPC + deployed clearinghouse).
  let settlementChain: ChainSettlementChain | undefined;
  let manifest: { chainId: number; clearinghouse: string; usdc: string; enclaveRegistry?: string } | undefined;
  let rpcUrl: string | undefined;
  if (
    process.env.CREDZ_RPC_URL &&
    process.env.CREDZ_CLEARINGHOUSE &&
    process.env.CREDZ_USDC_ADDRESS
  ) {
    rpcUrl = process.env.CREDZ_RPC_URL;
    const chainId = Number(process.env.CREDZ_CHAIN_ID ?? 31337);
    const chain: Chain = defineChain({
      id: chainId,
      name: `credz-${chainId}`,
      nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
      rpcUrls: { default: { http: [rpcUrl] } },
    });
    settlementChain = new ChainSettlementChain({
      rpcUrl,
      chain,
      clearinghouse: process.env.CREDZ_CLEARINGHOUSE as Address,
      privateKey: (process.env.CREDZ_DEPLOYER_KEY ?? HARDHAT_ACCOUNTS[0].privateKey) as Hex,
      ...(process.env.CREDZ_ENCLAVE_REGISTRY ? { enclaveRegistry: process.env.CREDZ_ENCLAVE_REGISTRY as Address } : {}),
      logger,
    });
    manifest = {
      chainId,
      clearinghouse: process.env.CREDZ_CLEARINGHOUSE,
      usdc: process.env.CREDZ_USDC_ADDRESS,
      ...(process.env.CREDZ_ENCLAVE_REGISTRY ? { enclaveRegistry: process.env.CREDZ_ENCLAVE_REGISTRY } : {}),
    };
  }

  const enclave = new LocalEnclave({ ...loadEnclaveFixtures(FIXTURES), imageTag: 'credz-router-enclave-v1' });
  const core = new RouterCore({
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    chain: manifest
      ? { chainId: manifest.chainId, verifyingContract: manifest.clearinghouse as Address, ...(rpcUrl ? { rpcUrl } : {}) }
      : { chainId: 8453, verifyingContract: '0x1111111111111111111111111111111111111111' },
    ...(settlementChain ? { settlementChain } : {}),
    notary: { service: notaryService, requireZk: true },
    treasuryWallet: demoSigner('treasury').signer.address,
    auditWallet: demoSigner('audit-reserve').signer.address,
    allowUnverifiedSessions: false,
    canaryRate: 0,
    toplocAuditRate: 0.5,
    toplocOracle: { baseUrl: `${providerUrl}/local/v1`, defaultModel: 'llama-3.3-70b' },
    tee: { rootCert: readFileSync(join(FIXTURES, 'root.der')), expectedPcr0: enclave.measurements.pcr0 },
    providerQuotas: {
      cloud: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 },
      local: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 },
      mock: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 },
    },
    logger,
  });
  const gw = await core.startGateway(0, '127.0.0.1');
  const api = createApiServer({ core, logger });
  const apiUrl = (await api.listen(0, '127.0.0.1')).url;

  const PROFILE_ID = `0x${'ab'.repeat(32)}`;
  const leafCertDer = readFileSync(join(FIXTURES, 'leaf.der'));
  const leafKeyDer = readFileSync(join(FIXTURES, 'leaf-test-signing.key'));
  const keyId = receiptKeyIdForCert(new Uint8Array(leafCertDer));
  const node = new StakerNode({
    wallet: demoSigner('staker-dev').signer.address,
    gatewayHost: '127.0.0.1',
    gatewayPort: gw.port,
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
    openSealedPrompt: (sealed: { info: string; aad: string }) =>
      enclave.openJson<{ messages?: unknown[]; prompt?: string }>(sealed as never, sealed.info, sealed.aad),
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
      return signExecutionReceipt(body, new Uint8Array(leafKeyDer));
    },
  });
  await node.start();
  for (let i = 0; i < 100 && !node.isConnected; i++) await new Promise((r) => setTimeout(r, 20));
  if (!node.isConnected) throw new Error('staker node failed to connect to gateway');

  try {
    const result = await seedDemo({
      core,
      apiUrl,
      providerUrl,
      notaryUrl,
      notaryService,
      logger,
      ...(manifest ? { manifest, ...(rpcUrl ? { rpcUrl } : {}) } : {}),
    });
    console.log('\nSeed complete:');
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await node.stop().catch(() => {});
    await api.close().catch(() => {});
    await notaryServer.close().catch(() => {});
    await providerServer.close().catch(() => {});
    core.close();
  }
}

/** Seed a running devnet strictly over HTTP (no in-process core). */
async function seedRemote(args: { apiUrl: string; providerUrl: string; notaryUrl: string }) {
  const { apiUrl, providerUrl, notaryUrl } = args;
  const { demoSigner, voucherDomain, signVoucher, encodeVoucherHeader, HEADER_VOUCHER, epochIdAt } = await import('@credz/shared');
  const { NotaryClient, sessionRegistrationStatement } = await import('@credz/notary');
  const minter = demoSigner('minter-demo').signer.address;
  const buyer = demoSigner('buyer-demo');
  const notary = new NotaryClient(notaryUrl);
  const accounts: Array<{ id: string; provider: string; sessionId?: string }> = [];

  const registerWithProof = async (provider: 'cloud' | 'local', providerUserId: string, models: string[], creds: Record<string, string>) => {
    const statement = sessionRegistrationStatement({
      provider,
      url: `https://provider.credz.local/${provider}/v1/whoami`,
      status: 200,
      responseBody: JSON.stringify({ activeSubscription: true, account: providerUserId }),
      serverCertSpkiHash: `0x${'11'.repeat(32)}`,
      providerUserId,
      activeSubscription: true,
      plan: provider === 'cloud' ? 'enterprise' : 'owned-gpu',
      salt: 'credz-remote-seed',
    });
    const { proof } = await notary.notarize(statement);
    const res = await fetch(`${apiUrl}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider,
        minter_wallet: minter,
        credentials: creds,
        provider_user_id: providerUserId,
        models,
        quota_requests: 500,
        quota_window_seconds: 3600,
        min_jitter_ms: 0,
        zk_proof: { statement, proof },
      }),
    });
    const body = (await res.json().catch(() => ({}))) as { sessionId?: string; error?: string };
    accounts.push({ id: providerUserId, provider, ...(body.sessionId ? { sessionId: body.sessionId } : {}) });
    return res.status;
  };

  const acct = (await fetch(`${providerUrl}/admin/accounts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'cloud' }),
  }).then((r) => r.json())) as { account: { id: string; sessionToken: string } };
  const cloudStatus = await registerWithProof('cloud', acct.account.id, ['gpt-4o', 'gpt-4o-mini', 'claude-3-5-sonnet', 'o3-mini'], {
    apiKey: acct.account.sessionToken,
    baseUrl: providerUrl,
  });
  const localStatus = await registerWithProof('local', 'local-vllm-1', ['llama-3.3-70b', 'qwen-2.5-coder', 'deepseek-r1'], {});

  await fetch(`${apiUrl}/v1/deposit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ buyer: buyer.signer.address, amount_usdc: 100 }),
  });
  const chain = (await fetch(`${apiUrl}/v1/stats`).then((r) => r.json())) as { chain?: { chainId: number; verifyingContract: `0x${string}` } };
  const domain = voucherDomain(chain.chain?.chainId ?? 8453, chain.chain?.verifyingContract ?? ('0x1111111111111111111111111111111111111111' as `0x${string}`));
  const message = { buyer: buyer.signer.address, epochId: BigInt(epochIdAt()), cumulativeUsdc: 5_000_000n, nonce: 1n };
  const sig = await signVoucher(buyer.signer, domain, message);
  const res = await fetch(`${apiUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [HEADER_VOUCHER]: encodeVoucherHeader(message, sig) },
    body: JSON.stringify({ model: 'gpt-4o', stream: false, messages: [{ role: 'user', content: 'Demo request: explain credz.ai in one sentence.' }] }),
  });
  const text = await res.text();
  return { accounts, cloudStatus, localStatus, chatStatus: res.status, chatPreview: text.slice(0, 160) };
}

void CLEARINGHOUSE_ABI;

main().catch((err) => {
  logger.error(`seed failed: ${(err as Error).stack ?? err}`);
  process.exit(1);
});
