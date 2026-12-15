/**
 * credz.ai local devnet — one command to boot the whole clearinghouse stack:
 *
 *   mock-provider  : simulated OpenAI/Anthropic/Copilot/cloud upstreams + admin API
 *   notary         : append-only transcript log (EIP-712 checkpoints)
 *   router         : tunnel gateway + HTTP API (OpenAI-compatible /v1)
 *   staker node    : tunnel client with the mock + web engines, loads the router
 *   demo data      : provider accounts, sessions, a funded buyer, a chat request
 *
 * Env:
 *   CREDZ_PORT          API port (default 8787)
 *   CREDZ_GATEWAY_PORT  tunnel gateway port (default 8788)
 *   CREDZ_MOCK_PORT     mock provider port (default 8790)
 *   CREDZ_NOTARY_PORT   notary port (default 8791)
 *   CREDZ_DATA_DIR      data directory (default ./data)
 *   CREDZ_NO_SEED=1     skip demo data seeding
 */
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createLogger, demoSigner, epochIdAt, microToUsdcString } from '@credz/shared';
import { MockProviderState, createMockProviderServer } from '@credz/mock-provider';
import { NotaryService, createNotaryServer } from '@credz/notary';
import { StakerNode } from '@credz/node';
import { RouterCore, createApiServer } from '@credz/router';
import { seedDemo } from './seed-helpers.js';

const logger = createLogger('credz-dev', (process.env.CREDZ_LOG_LEVEL as 'debug' | 'info' | 'warn' | 'error' | undefined) ?? 'info');

const PORT = Number(process.env.CREDZ_PORT ?? 8787);
const GATEWAY_PORT = Number(process.env.CREDZ_GATEWAY_PORT ?? 8788);
const MOCK_PORT = Number(process.env.CREDZ_MOCK_PORT ?? 8790);
const NOTARY_PORT = Number(process.env.CREDZ_NOTARY_PORT ?? 8791);
const DATA_DIR = resolve(process.env.CREDZ_DATA_DIR ?? './data');
const HOST = process.env.CREDZ_HOST ?? '0.0.0.0';

mkdirSync(DATA_DIR, { recursive: true });

async function main() {
  // 1. Mock provider (simulated upstream accounts/APIs)
  const providerState = new MockProviderState();
  const providerServer = createMockProviderServer({ state: providerState, chunkDelayMs: 15, wordsPerChunk: 4 });
  const provider = await providerServer.listen(MOCK_PORT, HOST);
  logger.info(`mock-provider  ${provider.url}`);

  // 2. Notary (append-only transcript log)
  const notaryService = new NotaryService({ logId: 'credz-dev-notary', chainId: 8453 });
  const notaryServer = createNotaryServer(notaryService);
  const notary = await notaryServer.listen(NOTARY_PORT, HOST);
  logger.info(`notary         ${notary.url} (address ${notaryService.address})`);

  // 3. Router core + HTTP API + tunnel gateway
  const treasury = demoSigner('treasury').signer.address;
  const auditWallet = demoSigner('audit-reserve').signer.address;
  const core = new RouterCore({
    storePath: join(DATA_DIR, 'router.sqlite'),
    endpoints: { openai: provider.url, anthropic: provider.url, copilot: provider.url, cloud: provider.url },
    chain: { chainId: 8453, verifyingContract: (process.env.CREDZ_CLEARINGHOUSE ?? '0x1111111111111111111111111111111111111111') as `0x${string}` },
    treasuryWallet: treasury,
    auditWallet,
    allowUnverifiedSessions: true, // dev only — production requires zkTLS proofs
    canaryRate: 0.05,
    providerQuotas: {
      openai: { requests: 500, windowSeconds: 3600, minJitterMs: 50 },
      anthropic: { requests: 500, windowSeconds: 3600, minJitterMs: 50 },
      copilot: { requests: 500, windowSeconds: 3600, minJitterMs: 50 },
      cloud: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 },
      mock: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 },
    },
    logger,
    autoSettle: true,
  });
  const gw = await core.startGateway(GATEWAY_PORT, HOST);
  logger.info(`gateway        ws://${HOST}:${gw.port} (tunnel mux)`);

  const api = createApiServer({ core, logger });
  const apiSrv = await api.listen(PORT, HOST);
  logger.info(`router api     ${apiSrv.url}  (OpenAI-compatible base: ${apiSrv.url}/v1)`);

  // 4. Staker node connected over the tunnel with all engines
  const node = new StakerNode({
    wallet: demoSigner('staker-dev').signer.address,
    gatewayHost: '127.0.0.1',
    gatewayPort: gw.port,
    engines: ['mock', 'openai_web', 'anthropic_web', 'copilot'],
    slots: [],
    endpoints: { openai: provider.url, anthropic: provider.url, copilot: provider.url, cloud: provider.url },
    logger,
  });
  await node.start();
  for (let i = 0; i < 100 && !node.isConnected; i++) await new Promise((r) => setTimeout(r, 25));
  logger.info(`staker node    connected=${node.isConnected} wallet=${node.config.wallet}`);

  // 5. Demo data
  if (process.env.CREDZ_NO_SEED !== '1') {
    await seedDemo({ core, apiUrl: apiSrv.url, providerUrl: provider.url, notaryUrl: notary.url, logger });
  }

  // 6. Demo request through the public API
  if (process.env.CREDZ_NO_DEMO !== '1') {
    try {
      const out = await fetch(`${apiSrv.url}/v1/dashboard`).then((r) => r.json()) as Record<string, unknown>;
      const stats = (out.stats ?? {}) as Record<string, unknown>;
      logger.info(`dashboard      ${JSON.stringify({ epoch: epochIdAt(), tasks: stats.tasks, sessions: stats.sessions, buyers: stats.buyers })}`);
    } catch (err) {
      logger.warn(`dashboard probe failed: ${(err as Error).message}`);
    }
  }

  logger.info('──────────────────────────────────────────────────────────────');
  logger.info(`credz.ai devnet ready.  API: ${apiSrv.url}`);
  logger.info(`  OpenAI-compatible base_url = ${apiSrv.url}/v1`);
  logger.info(`  Dashboard: ${apiSrv.url}/v1/dashboard`);
  logger.info(`  Mock provider admin: ${provider.url}/admin/health`);
  logger.info(`  Data dir: ${DATA_DIR}`);
  logger.info('  Demo buyer key: 0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d (hardhat #1)');
  logger.info('  Ctrl-C to stop');
  logger.info('──────────────────────────────────────────────────────────────');

  const shutdown = async () => {
    logger.info('shutting down…');
    await node.stop().catch(() => {});
    await api.close().catch(() => {});
    await notaryServer.close().catch(() => {});
    await providerServer.close().catch(() => {});
    core.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  // Keep alive
  await new Promise(() => {});
}

main().catch((err) => {
  logger.error(`devnet failed: ${(err as Error).stack ?? err}`);
  process.exit(1);
});

void microToUsdcString;
