# Setup & Operations Guide

Everything you need to run credz.ai locally, on a devnet, and in a
production-shaped configuration.

- [Requirements](#requirements)
- [Install](#install)
- [Test matrix](#test-matrix)
- [Run the live devnet](#run-the-live-devnet)
- [Deploy contracts to a real chain](#deploy-contracts-to-a-real-chain)
- [Run the router standalone](#run-the-router-standalone)
- [Run a staker node](#run-a-staker-node)
- [Run the browser seller node (extension)](#run-the-browser-seller-node-extension)
- [Environment variables](#environment-variables)
- [Production hardening checklist](#production-hardening-checklist)
- [Troubleshooting](#troubleshooting)

## Requirements

| Tool | Version | Notes |
|---|---|---|
| Node.js | ≥ 22.5.0 | Uses `node:sqlite` (`DatabaseSync`) and native `--import tsx`. |
| npm | ≥ 10 | Workspaces (`packages/*`). |
| git | any | |
| zip | optional | `npm run extension:zip` falls back to a store-only zip writer when missing. |
| Hardhat | vendored (`2.30.0`) | Only for `npm run test:contracts` / `npm run compile:contracts`; solc 0.8.30 is vendored. |

No external services are required for tests: a deterministic mock provider, a
local notary, an in-process tunnel and an in-memory SQLite store stand in for
the real world. On-chain tests spawn a local Hardhat node.

## Install

```bash
npm install --legacy-peer-deps
```

`--legacy-peer-deps` is required because the workspace mixes `viem` (router,
sdk, notary, shared) with the vendored Hardhat toolchain.

## Test matrix

```bash
npm run typecheck          # tsc -p tsconfig.json (all packages + scripts)
npm run test               # unit + contracts + extension (the default gate)
npm run test:unit          # shared, attest, tunnel, node, mock-provider, notary, sdk, router
npm run test:contracts     # Hardhat: CredzClearinghouse + EnclaveRegistry
npm run test:extension     # node:test on the MV3 connector logic
npm run smoke              # boot a real stack in-process, 25 HTTP-level checks
```

On the current tree the suites are:

| Suite | Count | Covers |
|---|---|---|
| `test:unit` | 170 | shared (wire, crypto, HPKE, TOPLOC, cascade, constrained, economics, zk), attest (Nitro COSE, enclave, receipts), tunnel, node engines (local/cloud/mock/**ptu**), mock-provider, notary (log + verify), sdk (client, confidential, chain), router (e2e, cascade, commit-boundary, two-pool, audit, receipt, units, chain-e2e, **v3**). |
| `test:contracts` | 47 | `CredzClearinghouse` (deposits, vouchers, **18/82 fee split**, bonded epochs, challenges, claims, staker bond, TOPLOC slash), `EnclaveRegistry` (48h timelock, revocation). |
| `test:extension` | 4 | pull-connector loop: poll → execute → complete, preemption abort, upstream error, loop stop/utilization. |
| `smoke` | 25 | full HTTP buyer journey: voucher auth, streaming, JSON schema, files, batches, canaries, settlement, dashboard, nullifiers. |
| router e2e (`test:unit`) | 8 | end-to-end buyer/supplier flows. |
| chain-e2e (`test:unit`) | 5 | real Hardhat node: TOPLOC KL audit, metered voucher settlement, staker bond slash, epoch finalize + claim. |

`npm run test:unit` includes `packages/router/test/*.test.ts` (which contains the
e2e and chain-e2e files). To run a single file:

```bash
node --disable-warning=ExperimentalWarning --import tsx --test packages/router/test/v3.test.ts
```

## Run the live devnet

```bash
npm run dev
```

This boots, in one process, with child processes for the chain:

| Component | Default address | Notes |
|---|---|---|
| Router API + dashboard | `http://0.0.0.0:8787` | `/` serves the SPA dashboard, `/v1/*` the API |
| Tunnel gateway (WS) | `ws://0.0.0.0:8788` | nodes dial out to this |
| Mock provider | `http://0.0.0.0:8790` | OpenAI/Anthropic/Copilot/cloud/local stand-ins |
| Notary | `http://0.0.0.0:8791` | append-only transparency log |
| Hardhat RPC | `http://127.0.0.1:8545` (child) | local EVM; disable with `CREDZ_NO_CHAIN=1` |

On boot it deploys `MockUSDC`, `EnclaveRegistry` (schedules + approves the
reference PCR0 through the 48h timelock), and `CredzClearinghouse`; seeds two
authorized supply sessions (cloud credits + local open-weight) with real zkTLS
proofs; connects an attested TEE staker node (local + cloud engines, execution
receipts, TOPLOC profile) and a pull-only PTU node with a live
`PtuSidecarConnector`; funds a buyer; sends one demo chat; runs one canary;
settles the epoch on-chain; and prints the dashboard summary.

Open `http://localhost:8787/` for the dashboard. It polls `/v1/dashboard` every
3 s and has views for **Overview, Cascade, Supply, Audits, Settlement,
Protocol, Playground**.

### Devnet demo wallets

| Role | Wallet | Key |
|---|---|---|
| Buyer | `0x07cE8635975949e29d94BFE30422403913D08acB` (`buyer-demo`) | deterministic `keccak256("credz-demo:buyer-demo")` |
| Staker node | `demoSigner("staker-dev")` | deterministic |
| Deployer | Hardhat #0 `0xf39F…2266` | Hardhat default |
| Demo buyer (Hardhat #1) | printed by devnet | `0x59c6995e…78690d` |

`demoSigner(label)` derives the key as
`keccak256("credz-demo:" + label)` — deterministic across runs, so tests and
the devnet share addresses.

### Playground

The dashboard's **Playground** view calls `POST /v1/chat/completions`. On a
devnet the router exposes `POST /v1/dev/voucher`, which only answers when
`CREDZ_DEV_FAUCET=1` **and** the request arrives from loopback; it signs a
spend voucher for `buyer-demo` so the browser can send a real completion
without a wallet. In production the env var is unset and the route 404s.

## Deploy contracts to a real chain

```bash
CREDZ_RPC_URL=https://mainnet.base.org \
CREDZ_CHAIN_ID=8453 \
CREDZ_DEPLOYER_KEY=0x... \
CREDZ_TREASURY=0x... \
CREDZ_CHALLENGE_WINDOW=86400 \
npm run deploy
```

`scripts/deploy.ts` deploys `MockUSDC` (only on local chains), `EnclaveRegistry`
and `CredzClearinghouse`, schedules + approves the reference PCR0 (48h timelock),
optionally funds test wallets, and writes a manifest JSON
(`CREDZ_DATA_DIR/deployments.local.json` by default). The router's
`ChainSettlementChain` reads the manifest to wire `settlementChain`.
`deployContracts` accepts a `treasury` option — the address allowed to call
`withdrawProtocolFees`. By default it is the deployer; set it explicitly for
production.

## Run the router standalone

```bash
CREDZ_DATA_DIR=./data/prod \
CREDZ_ADMIN_TOKEN=$(openssl rand -hex 32) \
CREDZ_PORT=8787 CREDZ_GATEWAY_PORT=8788 \
node --disable-warning=ExperimentalWarning --import tsx scripts/dev.ts
```

For a minimal programmatic boot use `RouterCore` + `createApiServer` from
`@credz/router`:

```ts
import { RouterCore, createApiServer } from '@credz/router';

const core = new RouterCore({
  endpoints: { openai, anthropic, copilot, cloud },
  chain: { chainId: 8453, verifyingContract },
  treasuryWallet, auditWallet,
  requireSignedDeposits: true,          // production: require EIP-712 DepositAuth
  settlementChain,                      // optional: on-chain settlement
  logger,
});
const gw = await core.startGateway(8788, '0.0.0.0');
const api = createApiServer({
  core, logger,
  adminToken: process.env.CREDZ_ADMIN_TOKEN,
  rateLimit: { capacity: 60, refillPerSecond: 5 },
});
await api.listen(8787, '0.0.0.0');
```

## Run a staker node

The node is a daemon that dials the gateway **outbound** (no inbound ports).

```ts
import { StakerNode } from '@credz/node';

const node = new StakerNode({
  wallet,                                // node payout wallet
  gatewayHost: 'router.example.com',
  gatewayPort: 443,
  engines: ['local', 'cloud', 'ptu'],
  localBaseUrl: 'http://127.0.0.1:8000/v1',   // vLLM / Ollama
  endpoints: { openai, anthropic, copilot, cloud },
  ptuBaseUrl: 'https://my-ptu.deployments.example.com/v1',
  profileId: '0x…',                      // TOPLOC execution profile
  logprobs: true,
  attestation: () => ({ attestation, nonce, hpkePublicKey }),  // Nitro enclave
});
await node.start();
```

Engines:

| Engine | Mode | Attaches |
|---|---|---|
| `local` | vLLM/Ollama on owned GPU | `localBaseUrl` |
| `cloud` | OpenAI-native cloud-credits passthrough | session credentials |
| `ptu` | Enterprise PTU endpoint — new in V3 via `makePtuEngine` (`PTU_SIDECAR`) | `ptuBaseUrl` + PTU key |

The `ptu` engine sends `{base}{pathPrefix}/chat/completions` where `base =
credentials.baseUrl ?? opts.baseUrl ?? ctx.endpoints.cloud` and `pathPrefix`
defaults to `/cloud/v1`. It reports `missing_credentials` loudly rather than
faking a response.

## Run the browser seller node (extension)

```bash
npm run extension:zip          # → packages/extension/dist/credz-seller-node-3.0.0.zip
```

Load `packages/extension/` (or the unzipped dist) via
`chrome://extensions → Load unpacked`. The popup lets you pick `local` /
`cloud` / `ptu`, set the router URL, node id, concurrency, models, and the
upstream base URL + key (for cloud/PTU). The MV3 service worker keeps an
offscreen document alive (reason `WORKERS`) that runs the pull loop:

```
POST /v1/internal/ptu/poll      { nodeId, utilization, inFlight, maxConcurrent, models }
   → { lease, preempt, pollAfterMs }
POST /v1/internal/ptu/complete  { leaseId, result | preempted | error }
```

See [`packages/extension/README.md`](../packages/extension/README.md) for the
full architecture and compliance boundary.

## Environment variables

| Variable | Used by | Default | Meaning |
|---|---|---|---|
| `CREDZ_PORT` | `scripts/dev.ts` | `8787` | Router API port |
| `CREDZ_GATEWAY_PORT` | `scripts/dev.ts` | `8788` | Tunnel gateway port |
| `CREDZ_MOCK_PORT` | `scripts/dev.ts` | `8790` | Mock provider port |
| `CREDZ_NOTARY_PORT` | `scripts/dev.ts` | `8791` | Notary port |
| `CREDZ_CHAIN_PORT` | `scripts/dev.ts` | `8545` | Hardhat RPC port |
| `CREDZ_DATA_DIR` | `scripts/dev.ts` | `./data/devnet` | SQLite + manifest dir |
| `CREDZ_NO_CHAIN` | `scripts/dev.ts` | unset | `1` = run off-chain only |
| `CREDZ_NO_SEED` | `scripts/dev.ts` | unset | `1` = skip demo seed |
| `CREDZ_NO_DEMO` | `scripts/dev.ts` | unset | `1` = skip dashboard probe |
| `CREDZ_DEV_FAUCET` | router API | unset (devnet sets `1`) | enables loopback-only `POST /v1/dev/voucher` |
| `CREDZ_ADMIN_TOKEN` | router API | unset | bearer token for `/v1/admin/*`; unset ⇒ open + warning |
| `CREDZ_RPC_URL` | `scripts/deploy.ts` | — | target chain RPC |
| `CREDZ_CHAIN_ID` | deploy/dev | — | chain id |
| `CREDZ_DEPLOYER_KEY` | deploy/dev | Hardhat #0 | deployer private key |
| `CREDZ_TREASURY` | deploy | deployer | treasury address receiving 18% fee + slashes |
| `CREDZ_CHALLENGE_WINDOW` | deploy/dev | `60` (dev) | optimistic epoch challenge window (seconds) |

## Production hardening checklist

- [ ] **Admin auth is mandatory.** Set `CREDZ_ADMIN_TOKEN` (or pass `adminToken` to
      `createApiServer`). Without it `/v1/admin/*` is open and the router logs a warning on boot.
- [ ] **Signed deposits.** Set `requireSignedDeposits: true` on `RouterCore` so
      `POST /v1/deposit` requires an EIP-712 `DepositAuth` signature (buyer, amountMicro, nonce, deadline).
- [ ] **Rate limiting.** Pass `rateLimit: { capacity, refillPerSecond }` to
      `createApiServer`; only mutating methods are limited.
- [ ] **Settlement chain wired.** Configure `settlementChain` against a deployed
      `CredzClearinghouse`; verify `/v1/chain/fees` reports `on_chain: true` with the expected treasury.
- [ ] **TEE policy.** Set `tee: { rootCert, expectedPcr0 }` so only attested nodes serve
      confidential traffic; approve PCR0 in `EnclaveRegistry` (48h timelock).
- [ ] **zkTLS required.** `allowUnverifiedSessions: false` (the devnet default) so every
      session carries a notarized registration statement; legacy consumer engines stay off
      (`allowLegacyConsumerEngines` unset).
- [ ] **Treasury is a multisig.** `setTreasury` is `onlyOwner`; the 18% fee rate itself is an
      immutable constant (`PROTOCOL_FEE_BPS = 1800`).
- [ ] **TLS terminates in front of the router**; security headers are emitted by the API
      (`nosniff`, `DENY`, `no-referrer`, CSP, `x-credz-version`).
- [ ] **Backups** for the SQLite store (`CREDZ_DATA_DIR`) — it holds ledger, settlements, sessions.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `Cannot find module '@credz/shared'` when running a script from `/tmp` | tsx resolves project imports relative to cwd | keep scratch files inside the repo (e.g. `tmp/`) |
| Hardhat compile error `HH502` / offline solc | solc is vendored; run `npm run compile:contracts` from the repo root | check `packages/contracts/artifacts` is present |
| `chain-e2e` fails with missing artifacts | run `npm run compile:contracts` first | |
| `withdrawProtocolFees` reverts `NotAuthorized()` | caller is not the clearinghouse treasury | pass `treasury` to `deployContracts` in the test or deploy |
| `InsufficientSettlementPool` when proposing an epoch | supplier pool not funded for the root total | fund via consumed vouchers / `fundSupplierPool` (gross-up helper) |
| `admin routes are unauthenticated` warning | `CREDZ_ADMIN_TOKEN` unset | set it (see checklist) |
| Dashboard shows "offline" | router not reachable at the same origin | serve the dashboard from the router (`/`) or proxy `/v1/*` |
| Playground `401 invalid_voucher` | no voucher header on a prod-shaped router | paste a signed `x-credz-voucher`, or run on devnet with `CREDZ_DEV_FAUCET=1` |
| Ports busy from a previous devnet | hardhat child still running | stop the dev process; the devnet reuses a running node if the port responds |
| Coroner says `BANNED … Invalid API key` right after restart | `CREDZ_DATA_DIR` kept sessions from a previous run whose mock-provider account no longer exists | use a fresh `CREDZ_DATA_DIR` (e.g. `rm -rf data/devnet-test`) or `CREDZ_NO_SEED=1` for a clean devnet |
