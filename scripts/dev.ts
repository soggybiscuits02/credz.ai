/**
 * credz.ai V2 devnet — one command to boot the WHOLE blueprint locally:
 *
 *   mock-provider  : simulated OpenAI/Anthropic/Copilot/cloud upstreams + local vLLM + admin API
 *   notary         : append-only transcript log (EIP-712 checkpoints) — real zkTLS proofs
 *   chain          : optional local EVM (Hardhat node) with MockUSDC +
 *                    EnclaveRegistry + CredzClearinghouse deployed, funded and
 *                    wired as the router's live settlement submitter
 *   router         : tunnel gateway + HTTP API (OpenAI-compatible /v1),
 *                    TOPLOC reference oracle, TEE policy, PTU broker
 *   staker node    : TUNNEL CLIENT with `local` (vLLM stand-in) + `cloud`
 *                    engines, a Nitro-style TEE attestation (root+Pcr0 pinned),
 *                    execution receipts, and a TOPLOC execution profile
 *   PTU sidecar    : pull-only enterprise sidecar (in-VPC stand-in) executing
 *                    leased work against the local upstream — key never leaves
 *   demo data      : cloud-credits + local sessions with real zkTLS proofs,
 *                    funded buyer, chat request, canary, epoch settlement
 *
 * Env:
 *   CREDZ_PORT          API port (default 8787)
 *   CREDZ_GATEWAY_PORT  tunnel gateway port (default 8788)
 *   CREDZ_MOCK_PORT     mock provider port (default 8790)
 *   CREDZ_NOTARY_PORT   notary port (default 8791)
 *   CREDZ_DATA_DIR      data directory (default ./data)
 *   CREDZ_NO_SEED=1     skip demo data seeding
 *   CREDZ_NO_CHAIN=1    skip booting a local Hardhat chain even if available
 *   CREDZ_CHAIN_PORT    local hardhat RPC port (default 8545)
 *   CREDZ_RPC_URL       use an EXTERNAL chain instead of spawning hardhat
 *   CREDZ_DEPLOYER_KEY  deployer/settler key for an external chain
 *   CREDZ_CLEARINGHOUSE existing clearinghouse address (skips deployment)
 *   CREDZ_USDC_ADDRESS  existing USDC address (skips MockUSDC deployment)
 *   CREDZ_ENCLAVE_REGISTRY existing EnclaveRegistry address
 *   CREDZ_CHALLENGE_WINDOW settlement challenge window seconds (default 60)
 *   CREDZ_LOG_LEVEL     debug | info | warn | error (default info)
 *   CREDZ_ADMIN_TOKEN   admin bearer token for /v1/admin/* (unset = open + warning)
 *   CREDZ_REQUIRE_ADMIN_TOKEN=1  fail closed: refuse to boot without an admin token
 *   CREDZ_TLS_KEY / CREDZ_TLS_CERT  PEM file paths to serve the API over HTTPS
 *   CREDZ_REQUIRE_SIGNED_DEPOSITS=1  require EIP-712 DepositAuth on POST /v1/deposit
 *   CREDZ_VAULT_PUBLIC_KEY / CREDZ_VAULT_PRIVATE_KEY  inject the vault key pair
 *                       (KMS/HSM-loaded by the operator) instead of persisting in kv
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { createPublicClient, createWalletClient, defineChain, http, type Address, type Chain, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { createLogger, demoSigner, epochIdAt, microToUsdcString, CLEARINGHOUSE_ABI, ERC20_ABI } from '@credz/shared';
import { MockProviderState, createMockProviderServer } from '@credz/mock-provider';
import { NotaryService, createNotaryServer } from '@credz/notary';
import { StakerNode, PtuSidecarConnector } from '@credz/node';
import { LocalEnclave, loadEnclaveFixtures, signExecutionReceipt, makeReceiptBody, receiptKeyIdForCert } from '@credz/attest';
import { RouterCore, createApiServer, ChainSettlementChain } from '@credz/router';
import { seedDemo } from './seed-helpers.js';
import { deployContracts, HARDHAT_ACCOUNTS, type DeployManifest } from './deploy.js';

const logger = createLogger('credz-dev', (process.env.CREDZ_LOG_LEVEL as 'debug' | 'info' | 'warn' | 'error' | undefined) ?? 'info');

const PORT = Number(process.env.CREDZ_PORT ?? 8787);
const GATEWAY_PORT = Number(process.env.CREDZ_GATEWAY_PORT ?? 8788);
const MOCK_PORT = Number(process.env.CREDZ_MOCK_PORT ?? 8790);
const NOTARY_PORT = Number(process.env.CREDZ_NOTARY_PORT ?? 8791);
const CHAIN_PORT = Number(process.env.CREDZ_CHAIN_PORT ?? 8545);
const DATA_DIR = resolve(process.env.CREDZ_DATA_DIR ?? './data');
const HOST = process.env.CREDZ_HOST ?? '0.0.0.0';
const ROOT = resolve(import.meta.dirname ?? '.', '..');
const FIXTURES = join(ROOT, 'packages/attest/test/fixtures');

mkdirSync(DATA_DIR, { recursive: true });

function rpcUp(url: string): Promise<boolean> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
  })
    .then(async (r) => {
      if (!r.ok) return false;
      const b = (await r.json()) as { result?: string };
      return !!b.result;
    })
    .catch(() => false);
}

/** Boot a local Hardhat node (if available) or attach to an external RPC. */
async function ensureChain(): Promise<{ rpcUrl: string; proc: ChildProcess | null; external: boolean } | null> {
  if (process.env.CREDZ_NO_CHAIN === '1') return null;
  const external = process.env.CREDZ_RPC_URL;
  if (external) return { rpcUrl: external, proc: null, external: true };
  const cli = join(ROOT, 'node_modules/hardhat/internal/cli/cli.js');
  if (!existsSync(cli)) {
    logger.warn('hardhat not installed — running WITHOUT on-chain settlement (off-chain record only)');
    return null;
  }
  // Reuse an already-running dev node on the port if present.
  const url = `http://127.0.0.1:${CHAIN_PORT}`;
  if (await rpcUp(url)) {
    logger.info(`chain          reusing local EVM at ${url}`);
    return { rpcUrl: url, proc: null, external: false };
  }
  const proc = spawn(process.execPath, [cli, 'node', '--port', String(CHAIN_PORT), '--hostname', '127.0.0.1'], {
    cwd: join(ROOT, 'packages/contracts'),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  });
  proc.stderr?.on('data', () => undefined);
  proc.stdout?.on('data', () => undefined);
  for (let i = 0; i < 100; i++) {
    if (await rpcUp(url)) {
      logger.info(`chain          local hardhat node at ${url} (pid ${proc.pid})`);
      return { rpcUrl: url, proc, external: false };
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  logger.warn('chain          hardhat node did not start in time — continuing off-chain');
  proc.kill('SIGKILL');
  return null;
}

async function deployIfNeeded(rpcUrl: string): Promise<DeployManifest | null> {
  if (process.env.CREDZ_CLEARINGHOUSE) {
    const chainId = Number(
      await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      })
        .then((r) => r.json())
        .then((b: { result?: string }) => (b.result ? Number(BigInt(b.result)) : 31337)),
    );
    return {
      chainId,
      rpcUrl,
      deployedAt: Date.now(),
      deployer: HARDHAT_ACCOUNTS[0].address,
      usdc: (process.env.CREDZ_USDC_ADDRESS ?? '0x0000000000000000000000000000000000000000') as Address,
      clearinghouse: process.env.CREDZ_CLEARINGHOUSE as Address,
      enclaveRegistry: (process.env.CREDZ_ENCLAVE_REGISTRY ?? '0x0000000000000000000000000000000000000000') as Address,
      approvedPcr0: '0x',
      challengeWindow: Number(process.env.CREDZ_CHALLENGE_WINDOW ?? 60),
      settlerBond: '25000000',
    };
  }
  // Fresh deployment (local chain). Reuse a manifest if it points at this RPC
  // and the contracts still exist.
  try {
    const manifestPath = join(DATA_DIR, 'deployments.local.json');
    if (existsSync(manifestPath)) {
      const m = JSON.parse(readFileSync(manifestPath, 'utf8')) as DeployManifest;
      if (m.rpcUrl === rpcUrl || m.rpcUrl.includes(`:${CHAIN_PORT}`)) {
        const code = await fetch(rpcUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getCode', params: [m.clearinghouse, 'latest'] }),
        })
          .then((r) => r.json())
          .then((b: { result?: string }) => b.result ?? '0x');
        if (code && code !== '0x') {
          logger.info(`chain          reusing deployment ${m.clearinghouse} (${manifestPath})`);
          return { ...m, rpcUrl };
        }
      }
    }
  } catch {
    /* redeploy */
  }
  const deployerKey = (process.env.CREDZ_DEPLOYER_KEY ?? HARDHAT_ACCOUNTS[0].privateKey) as Hex;
  const manifest = await deployContracts({
    rpcUrl,
    privateKey: deployerKey,
    ...(process.env.CREDZ_CHAIN_ID ? { chainId: Number(process.env.CREDZ_CHAIN_ID) } : {}),
    challengeWindowSeconds: Number(process.env.CREDZ_CHALLENGE_WINDOW ?? 60),
    treasury: demoSigner('treasury').signer.address,
    fundAddresses: [
      demoSigner('buyer-demo').signer.address,
      demoSigner('staker-dev').signer.address,
      demoSigner('ptu-staker').signer.address,
      demoSigner('treasury').signer.address,
    ],
    logger: (m) => logger.info(`chain          ${m}`),
  });
  writeFileSync(join(DATA_DIR, 'deployments.local.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

async function main() {
  // 1. Mock provider (simulated upstream accounts/APIs + local vLLM endpoint)
  const providerState = new MockProviderState();
  const providerServer = createMockProviderServer({ state: providerState, chunkDelayMs: 12, wordsPerChunk: 4 });
  const provider = await providerServer.listen(MOCK_PORT, HOST);
  logger.info(`mock-provider  ${provider.url}`);

  // 2. Notary (append-only transcript log) — proofs are verified synchronously
  //    by the router at session registration.
  const notaryService = new NotaryService({ logId: 'credz-dev-notary', chainId: 8453 });
  const notaryServer = createNotaryServer(notaryService);
  const notary = await notaryServer.listen(NOTARY_PORT, HOST);
  logger.info(`notary         ${notary.url} (address ${notaryService.address})`);

  // 3. Chain (optional): real EVM + deployed contracts + live settlement chain
  const chainBoot = await ensureChain();
  let manifest: DeployManifest | null = null;
  let settlementChain: ChainSettlementChain | undefined;
  if (chainBoot) {
    manifest = await deployIfNeeded(chainBoot.rpcUrl);
    if (manifest) {
      const chain: Chain = defineChain({
        id: manifest.chainId,
        name: `credz-${manifest.chainId}`,
        nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
        rpcUrls: { default: { http: [chainBoot.rpcUrl] } },
      });
      settlementChain = new ChainSettlementChain({
        rpcUrl: chainBoot.rpcUrl,
        chain,
        clearinghouse: manifest.clearinghouse,
        privateKey: (process.env.CREDZ_DEPLOYER_KEY ?? HARDHAT_ACCOUNTS[0].privateKey) as Hex,
        ...(manifest.enclaveRegistry && manifest.enclaveRegistry !== '0x0000000000000000000000000000000000000000'
          ? { enclaveRegistry: manifest.enclaveRegistry }
          : {}),
        logger,
      });
      logger.info(`chain          clearinghouse ${manifest.clearinghouse} usdc ${manifest.usdc} registry ${manifest.enclaveRegistry}`);
    }
  }

  // 4. TEE enclave fixtures: the devnet staker node runs a real Nitro-shaped
  //    attestation whose PCR0 the router pins (and the EnclaveRegistry approved).
  const enclave = existsSync(join(FIXTURES, 'root.der'))
    ? new LocalEnclave({ ...loadEnclaveFixtures(FIXTURES), imageTag: 'credz-router-enclave-v1' })
    : null;
  if (!enclave) logger.warn('enclave fixtures missing — devnet runs without TEE attestation');

  // 5. Router core + HTTP API + tunnel gateway
  const treasury = demoSigner('treasury').signer.address;
  const auditWallet = demoSigner('audit-reserve').signer.address;
  const core = new RouterCore({
    storePath: join(DATA_DIR, 'router.sqlite'),
    endpoints: { openai: provider.url, anthropic: provider.url, copilot: provider.url, cloud: provider.url },
    chain: manifest
      ? { chainId: manifest.chainId, verifyingContract: manifest.clearinghouse as Address, rpcUrl: chainBoot?.rpcUrl ?? manifest.rpcUrl }
      : { chainId: 8453, verifyingContract: '0x1111111111111111111111111111111111111111' },
    ...(settlementChain ? { settlementChain } : {}),
    notary: { service: notaryService, requireZk: true },
    treasuryWallet: treasury,
    auditWallet,
    allowUnverifiedSessions: false, // production posture: zkTLS proofs required
    canaryRate: 0.05,
    cascadeEnabled: true,
    toplocAuditRate: 0.5, // visible TOPLOC KL audits in devnet (production default 0.005)
    toplocOracle: { baseUrl: `${provider.url}/local/v1`, defaultModel: 'llama-3.3-70b' },
    ...(enclave
      ? { tee: { rootCert: readFileSync(join(FIXTURES, 'root.der')), expectedPcr0: enclave.measurements.pcr0 } }
      : {}),
    providerQuotas: {
      cloud: { requests: 5000, windowSeconds: 3600, minJitterMs: 0 },
      local: { requests: 5000, windowSeconds: 3600, minJitterMs: 0 },
      ptu: { requests: 5000, windowSeconds: 3600, minJitterMs: 0 },
      mock: { requests: 5000, windowSeconds: 3600, minJitterMs: 0 },
    },
    logger,
    autoSettle: true,
    requireSignedDeposits: process.env.CREDZ_REQUIRE_SIGNED_DEPOSITS === '1',
    ...(process.env.CREDZ_VAULT_PUBLIC_KEY && process.env.CREDZ_VAULT_PRIVATE_KEY
      ? { vaultKey: { publicKey: process.env.CREDZ_VAULT_PUBLIC_KEY, privateKey: process.env.CREDZ_VAULT_PRIVATE_KEY } }
      : {}),
  });
  const gw = await core.startGateway(GATEWAY_PORT, HOST);
  logger.info(`gateway        ws://${HOST}:${gw.port} (tunnel mux)`);

  // Dev convenience: enable the loopback-only voucher faucet so the web
  // playground can send chat completions without a wallet. Set
  // CREDZ_DEV_FAUCET=0 to disable.
  if (process.env.CREDZ_DEV_FAUCET === undefined) process.env.CREDZ_DEV_FAUCET = '1';
  const tlsKeyPath = process.env.CREDZ_TLS_KEY;
  const tlsCertPath = process.env.CREDZ_TLS_CERT;
  const api = createApiServer({
    core,
    logger,
    requireAdminToken: process.env.CREDZ_REQUIRE_ADMIN_TOKEN === '1',
    ...(tlsKeyPath && tlsCertPath
      ? { tls: { key: readFileSync(tlsKeyPath), cert: readFileSync(tlsCertPath) } }
      : {}),
  });
  const apiSrv = await api.listen(PORT, HOST);
  logger.info(`router api     ${apiSrv.url}  (OpenAI-compatible base: ${apiSrv.url}/v1)`);

  // 6. Staker node: local vLLM stand-in + cloud-credits engines, attested TEE
  //    enclave, execution receipts, TOPLOC execution profile.
  const PROFILE_ID = `0x${'ab'.repeat(32)}`;
  const node = new StakerNode({
    wallet: demoSigner('staker-dev').signer.address,
    gatewayHost: '127.0.0.1',
    gatewayPort: gw.port,
    engines: ['local', 'cloud'],
    localBaseUrl: `${provider.url}/local/v1`,
    slots: [],
    endpoints: { openai: provider.url, anthropic: provider.url, copilot: provider.url, cloud: provider.url },
    profileId: PROFILE_ID,
    logprobs: true,
    logger,
    ...(enclave
      ? {
          attestation: () => {
            const nonce = randomBytes(32);
            return { attestation: enclave.attest(nonce), nonce, hpkePublicKey: enclave.publicKey };
          },
          openSealedPrompt: (sealed: { info: string; aad: string }) =>
            enclave.openJson<{ messages?: unknown[]; prompt?: string }>(sealed as never, sealed.info, sealed.aad),
          signExecutionReceipt: (() => {
            const leafCertDer = readFileSync(join(FIXTURES, 'leaf.der'));
            const leafKeyDer = readFileSync(join(FIXTURES, 'leaf-test-signing.key'));
            const keyId = receiptKeyIdForCert(new Uint8Array(leafCertDer));
            return (args: { taskId: string; upstreamStatus: number; inputTokens: number; outputTokens: number; requestBody: string; responseBody: string }) => {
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
            };
          })(),
        }
      : {}),
  });
  await node.start();
  for (let i = 0; i < 100 && !node.isConnected; i++) await new Promise((r) => setTimeout(r, 25));
  logger.info(`staker node    connected=${node.isConnected} wallet=${node.config.wallet} attested=${core.isNodeAttested(node.nodeId)}`);

  // 7. PTU pull-only sidecar: a second node identity with the `ptu` engine and
  //    an outbound connector simulating an enterprise VPC executing leases
  //    against the local upstream (the API key never leaves the "VPC").
  const ptuNode = new StakerNode({
    wallet: demoSigner('ptu-staker').signer.address,
    gatewayHost: '127.0.0.1',
    gatewayPort: gw.port,
    engines: ['ptu'],
    slots: [],
    endpoints: { openai: provider.url, anthropic: provider.url, copilot: provider.url, cloud: provider.url },
    logger,
  });
  await ptuNode.start();
  for (let i = 0; i < 100 && !ptuNode.isConnected; i++) await new Promise((r) => setTimeout(r, 25));
  const cloudAcctForPtu = (await fetch(`${provider.url}/admin/accounts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'cloud' }),
  }).then((r) => r.json())) as { account: { sessionToken: string } };
  const ptuConnector = new PtuSidecarConnector({
    routerUrl: apiSrv.url,
    nodeId: ptuNode.nodeId,
    models: ['gpt-4o', 'gpt-4o-mini', 'llama-3.3-70b'],
    upstreamBaseUrl: `${provider.url}/cloud`,
    upstreamApiKey: cloudAcctForPtu.account.sessionToken,
    utilization: () => Number(process.env.PTU_UTILIZATION ?? '0'),
    maxConcurrent: 4,
    logger,
  });
  await ptuConnector.start();
  logger.info(`ptu sidecar    node=${ptuNode.nodeId} connected=${ptuNode.isConnected} (pull-only connector polling ${apiSrv.url}/v1/internal/ptu/poll)`);

  // 8. Demo data (V2 supply sessions with zkTLS proofs, buyer, chat, canary, settlement)
  let seedResult: unknown = null;
  if (process.env.CREDZ_NO_SEED !== '1') {
    seedResult = await seedDemo({
      core,
      apiUrl: apiSrv.url,
      providerUrl: provider.url,
      notaryUrl: notary.url,
      notaryService,
      logger,
      ...(manifest
        ? {
            manifest: {
              chainId: manifest.chainId,
              clearinghouse: manifest.clearinghouse,
              usdc: manifest.usdc,
              ...(manifest.enclaveRegistry ? { enclaveRegistry: manifest.enclaveRegistry } : {}),
              rpcUrl: chainBoot?.rpcUrl ?? manifest.rpcUrl,
            },
            rpcUrl: chainBoot?.rpcUrl ?? manifest.rpcUrl,
          }
        : {}),
    });
  }

  // 9. Dashboard probe
  if (process.env.CREDZ_NO_DEMO !== '1') {
    try {
      const out = (await fetch(`${apiSrv.url}/v1/dashboard`).then((r) => r.json())) as Record<string, unknown>;
      const stats = (out.stats ?? {}) as Record<string, unknown>;
      logger.info(`dashboard      ${JSON.stringify({ epoch: epochIdAt(), tasks: stats.tasks, sessions: stats.sessions, buyers: stats.buyers })}`);
    } catch (err) {
      logger.warn(`dashboard probe failed: ${(err as Error).message}`);
    }
  }

  logger.info('──────────────────────────────────────────────────────────────');
  logger.info(`credz.ai V2 devnet ready.  API: ${apiSrv.url}`);
  logger.info(`  OpenAI-compatible base_url = ${apiSrv.url}/v1`);
  logger.info(`  Dashboard: ${apiSrv.url}/v1/dashboard`);
  logger.info(`  Mock provider admin: ${provider.url}/admin/health`);
  logger.info(`  Data dir: ${DATA_DIR}`);
  if (manifest) logger.info(`  Clearinghouse (chain ${manifest.chainId}): ${manifest.clearinghouse}`);
  logger.info('  Demo buyer key: 0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d (hardhat #1)');
  logger.info('  Ctrl-C to stop');
  logger.info('──────────────────────────────────────────────────────────────');
  void seedResult;

  const shutdown = async () => {
    logger.info('shutting down…');
    await ptuConnector.stop().catch(() => undefined);
    await ptuNode.stop().catch(() => undefined);
    await node.stop().catch(() => undefined);
    await api.close().catch(() => undefined);
    await notaryServer.close().catch(() => undefined);
    await providerServer.close().catch(() => undefined);
    core.close();
    if (chainBoot?.proc) chainBoot.proc.kill('SIGKILL');
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  // Keep alive
  await new Promise(() => {});
}

void microToUsdcString;
void CLEARINGHOUSE_ABI;
void ERC20_ABI;
void createPublicClient;
void createWalletClient;
void http;
void privateKeyToAccount;

main().catch((err) => {
  logger.error(`devnet failed: ${(err as Error).stack ?? err}`);
  process.exit(1);
});
