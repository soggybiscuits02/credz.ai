/**
 * Standalone demo seeder — boots a temporary stack (or targets a running devnet
 * when CREDZ_API_URL is set) and populates it with realistic demo data.
 *
 *   npm run seed
 *
 * Env:
 *   CREDZ_API_URL      if set, use an already running router API instead of booting one
 *   CREDZ_NODE_ENGINES comma list of engines to load (default: mock,openai_web,anthropic_web)
 */
import { createLogger, demoSigner } from '@credz/shared';
import { MockProviderState, createMockProviderServer } from '@credz/mock-provider';
import { NotaryService, createNotaryServer } from '@credz/notary';
import { StakerNode } from '@credz/node';
import { RouterCore, createApiServer } from '@credz/router';
import { seedDemo } from './seed-helpers.js';

const logger = createLogger('credz-seed', 'info');

async function main() {
  if (process.env.CREDZ_API_URL) {
    const providerUrl = process.env.CREDZ_MOCK_URL;
    if (!providerUrl) throw new Error('CREDZ_MOCK_URL required when seeding a running devnet (mock provider URL)');
    // Remote mode can only drive HTTP-level seeding; RouterCore is needed for canary/settlement,
    // which the devnet already exposes over HTTP.
    const result = await seedRemote({ apiUrl: process.env.CREDZ_API_URL, providerUrl });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  // Self-contained mode: boot a temporary stack, seed, report, tear down.
  const providerState = new MockProviderState();
  const providerServer = createMockProviderServer({ state: providerState, chunkDelayMs: 0 });
  const providerUrl = (await providerServer.listen(0, '127.0.0.1')).url;
  const notaryServer = createNotaryServer(new NotaryService({ logId: 'credz-seed-notary' }));
  const notaryUrl = (await notaryServer.listen(0, '127.0.0.1')).url;

  const core = new RouterCore({
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    chain: { chainId: 8453, verifyingContract: '0x1111111111111111111111111111111111111111' },
    treasuryWallet: demoSigner('treasury').signer.address,
    auditWallet: demoSigner('audit-reserve').signer.address,
    allowUnverifiedSessions: true,
    canaryRate: 0,
    providerQuotas: {
      openai: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 },
      anthropic: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 },
      copilot: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 },
      cloud: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 },
      mock: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 },
    },
    logger,
  });
  const gw = await core.startGateway(0, '127.0.0.1');
  const api = createApiServer({ core, logger });
  const apiUrl = (await api.listen(0, '127.0.0.1')).url;

  const engines = (process.env.CREDZ_NODE_ENGINES?.split(',').map((s) => s.trim()).filter(Boolean) ?? ['mock', 'openai_web', 'anthropic_web']) as never[];
  const node = new StakerNode({
    wallet: demoSigner('staker-dev').signer.address,
    gatewayHost: '127.0.0.1',
    gatewayPort: gw.port,
    engines,
    slots: [],
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    logger,
  });
  await node.start();
  for (let i = 0; i < 100 && !node.isConnected; i++) await new Promise((r) => setTimeout(r, 20));
  if (!node.isConnected) throw new Error('staker node failed to connect to gateway');

  try {
    const result = await seedDemo({ core, apiUrl, providerUrl, notaryUrl, logger });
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
async function seedRemote(args: { apiUrl: string; providerUrl: string }) {
  const { apiUrl, providerUrl } = args;
  const { demoSigner, voucherDomain, signVoucher, encodeVoucherHeader, HEADER_VOUCHER, epochIdAt } = await import('@credz/shared');
  const minter = demoSigner('minter-demo').signer.address;
  const buyer = demoSigner('buyer-demo');
  const accounts: Array<{ id: string; provider: string }> = [];
  for (const provider of ['openai', 'anthropic']) {
    const acct = (await fetch(`${providerUrl}/admin/accounts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider }) }).then((r) => r.json())) as { account: { id: string; sessionToken: string } };
    const res = await fetch(`${apiUrl}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider, minter_wallet: minter, credentials: { sessionToken: acct.account.sessionToken }, provider_user_id: acct.account.id, quota_requests: 200 }),
    });
    if (res.ok) accounts.push({ id: acct.account.id, provider });
    await res.text();
  }
  await fetch(`${apiUrl}/v1/deposit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ buyer: buyer.signer.address, amount_usdc: 100 }) });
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
  return { accounts, chatStatus: res.status, chatPreview: text.slice(0, 160) };
}

main().catch((err) => {
  logger.error(`seed failed: ${(err as Error).stack ?? err}`);
  process.exit(1);
});
