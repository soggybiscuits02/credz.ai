# credz.ai

*Consumer AI subscriptions are priced at flat rates ($10–$20/month) that yield $200–$600 of raw API token value under heavy usage. This project documents the engineering architecture to bridge that gap: an OAuth-based session router that translates standard API requests into consumer web sessions, with on-chain Merkle-drop settlement for micropayments. It is a technical proof-of-concept demonstrating the feasibility of subscription-to-API arbitrage, not a commercial product — provider Terms of Service prohibit account sharing and automated access, and the limitations are documented honestly alongside the architecture.*

---

<p>
  <img alt="protocol" src="https://img.shields.io/badge/protocol-v2.3.0-111827" />
  <img alt="node" src="https://img.shields.io/badge/node-%E2%89%A522.5-339933" />
  <img alt="tests" src="https://img.shields.io/badge/tests-170%20unit%20%C2%B7%2047%20contracts%20%C2%B7%204%20extension%20%C2%B7%2025%20smoke-2563eb" />
  <img alt="fee" src="https://img.shields.io/badge/protocol%20fee-18%25%20immutable-f59e0b" />
</p>
---

## Contents

- [What it does](#what-it-does)
- [Architecture at a glance](#architecture-at-a-glance)
- [Packages](#packages)
- [Quick start](#quick-start)
- [Test matrix](#test-matrix)
- [Feature deep-dives](#feature-deep-dives)
  - [1. Draft-and-verify cascade](#1-draft-and-verify-cascade)
  - [2. Constrained decoding](#2-constrained-decoding)
  - [3. TOPLOC verification](#3-toploc-verification)
  - [4. TEE attestation + confidential routing](#4-tee-attestation--confidential-routing)
  - [5. PTU pull-only connector + browser seller node](#5-ptu-pull-only-connector--browser-seller-node)
  - [6. Commit-boundary failover](#6-commit-boundary-failover)
  - [7. Proof-of-ZK evidence layer](#7-proof-of-zk-evidence-layer)
  - [8. Settlement & the immutable 18% fee](#8-settlement--the-immutable-18-fee)
  - [9. Security hardening](#9-security-hardening)
  - [10. Unit economics](#10-unit-economics)
- [API surface](#api-surface)
- [Live dashboard](#live-dashboard)
- [Browser seller node (extension)](#browser-seller-node-extension)
- [Documentation](#documentation)
- [Repository layout](#repository-layout)
- [License](#license)

---

## What it does

| Problem | Answer |
|---|---|
| Idle enterprise capacity, expiring credits, under-used GPUs | Authorized capacity only: PTU pull-only connector + cloud-credit passthrough + open-weight local inference. |
| Frontend API prices are high | Draft-and-verify cascade answers most traffic on cheap draft models; buyers pay **70% off** frontier list. |
| Virtual-API translation loses tools / JSON / context | Native OpenAI-compatible passthrough, XGrammar constrained decoding at sampling time → **0% malformed JSON**. |
| Can't tell if a worker ran the model it claimed | **TOPLOC** logit-distribution proofs: top-8 logprobs at Fiat-Shamir checkpoint indices `HMAC_SHA256(taskId, prompt‖Y)`, verified with a prefill-only KL check (<1e-3 honest, >0.5 swapped). |
| Provider status / ban attribution is he-said-she-said | **TEE sidecars** (AWS Nitro Enclave / Intel TDX) terminate the upstream connection inside an attested boundary and sign HTTP status + token receipts. |
| Buyer prompts exposed to the node | **HPKE** (RFC 9180 X25519 + HKDF-SHA256 + ChaCha20-Poly1305) to an ephemeral enclave key bound in the Nitro attestation `user_data`; buyer checks root cert + PCR0 == reproducible build hash; zero-data-retention. |
| Mid-stream failures double-charge or corrupt | **Commit-boundary failover**: pre-first-byte failures reroute invisibly; post-commit failures **abort cleanly** with `finish_reason: "upstream_preempted"` and charge **$0** (never stitch). The only exception is raw **token-ID continuation** between open-weight vLLM nodes sharing the exact same `ProfileID`. |
| "Show me the proof" | **Proof-of-ZK bundles** compose TEE attestation + enclave receipt + TOPLOC commitment + zkTLS transcript + Sybil nullifier, tiered honestly (`full` → `none`) — `POST /v1/proofs/verify`. |
| How does the protocol make money? | An **immutable 18% fee** on every consumed voucher delta, split on-chain: 18% treasury escrow (`withdrawProtocolFees`) + 82% supplier claim pool. No admin can change the take rate. |
| Unit economics don't add up | Fully-loaded model: $100 retail-equivalent → $30 charge → $17.50 cost → **+$12.50 net (41.6%)**. |
| "Does the cascade actually work?" | **Phase 0 benchmark** with go/no-go gates: escalation ≤18%, net savings ≥72%, relative accuracy ≥99%, 100% schema pass, p95 overhead ≤+450 ms. |

## Architecture at a glance

```
buyer (OpenAI SDK / LangChain / curl)
   │  POST /v1/chat/completions  + EIP-712 spend voucher (x-credz-voucher)
   ▼
┌──────────────────────────── router (Fastify) ─────────────────────────────┐
│  admin auth · rate limit · security headers · voucher auth                │
│  request compiler → cascade planner                                       │
│     Tier-1 draft  ──(mean semantic logprob ≥ −0.22 ∧ margin ≥ 0.35 ∧     │
│     │                  schema valid)──────────────────────────► accept    │
│     └─ else escalate ▼                                                    │
│     Tier-2 frontier (cloud credits / PTU pull connector)                  │
│  commit-boundary failover · TOPLOC audit sampler · HPKE confidential      │
│  routing · EIP-712 ledger · canary/coroner audits · Merkle settlement     │
│  proof-of-zk verification · 18% fee accounting · dashboard SPA            │
└───────┬──────────────────────────────┬──────────────────────────────┬──────┘
        │ tunnel (yamux-style mux)     │ HTTP (outbound only)         │ HTTP
        ▼                              ▼                              ▼
 staker node (local vLLM,        PTU sidecar (in-VPC)          mock provider
 cloud-credits passthrough,      polls /v1/internal/ptu/poll   (OpenAI/Anthropic/
 TEE enclave attestation,        leases work, API key stays     cloud/local
 TOPLOC profile)                 in the VPC                     stand-ins)
                                        ▲
                                        │ same pull protocol
                                 browser extension (MV3)
                                 local / cloud / ptu capacity
```

On-chain (Base L2, USDC):

```
CredzClearinghouse  ── deposit / withdrawDeposit
                    ── settleVouchersWithAmounts  (per-delta: 18% fee → treasury escrow, 82% → supplier pool)
                    ── proposeEpoch (bonded) → challengeEpoch | finalizeEpoch → claim (Merkle)
                    ── postStakerBond / withdrawStakerBond / slashWithToplocReceipt
                    ── withdrawProtocolFees (treasury only) · slash(wallet, nullifier)
EnclaveRegistry     ── 48h-timelocked PCR0 approval, immediate revocation
MockUSDC            ── local/devnet USDC
```

## Packages

| Package | Purpose |
|---|---|
| `packages/shared` | Wire protocol + Zod schemas, OpenAI types, crypto (vouchers, DepositAuth, nullifiers, Merkle), HPKE, TOPLOC, cascade decision rule, constrained decoding validator, economics + unit economics, model registry, canary corpus, **proof-of-zk bundles** (`zk.ts`), contract ABIs. |
| `packages/attest` | Nitro-style COSE_Sign1 attestation verification (ES384, chain walk to pinned root, PCR + nonce + `user_data` binding), local enclave simulator, enclave-signed execution receipts. |
| `packages/tunnel` | Multiplexed TLS transport between nodes and the router gateway (NAT-friendly: nodes dial out). |
| `packages/node` | Staker node daemon: engines (`local` vLLM, `cloud` OpenAI-native, `mock`, **`ptu` PTU_SIDECAR**), logprobs/commitment emission, sealed-prompt opening, PTU sidecar connector. |
| `packages/router` | Gateway + HTTP API + `RouterCore`: dispatch, cascade, commit-boundary failover, PTU lease broker, attestation verification, TOPLOC audit, ledger, canaries, settlement, chain, dashboard, admin/security. |
| `packages/sdk` | Buyer + minter TypeScript SDK (`CredzClient`, voucher manager, `CredzChainClient`, confidential three-step pin, settlement helpers). |
| `packages/notary` | Append-only transparency log (checkpoints, inclusion proofs) + offline statement verifier for session zkTLS. |
| `packages/mock-provider` | Deterministic local stand-ins for OpenAI / Anthropic / Copilot / cloud-credits / local vLLM endpoints, including guided decoding and logprobs. |
| `packages/contracts` | `CredzClearinghouse.sol` (EIP-712 voucher settlement, 18/82 fee split, bonded epoch proposals, challenges, staking, slashing) + `EnclaveRegistry.sol` + Hardhat tests. |
| `packages/extension` | **Chrome MV3 browser seller node** — pull-only connector for local / cloud / PTU capacity (no build step, plain JS). |
| `packages/web` | Single-page live operations dashboard, served by the router at `/`. |

## Quick start

Requirements: Node ≥ 22.5, npm. (Hardhat contract tests additionally use the vendored solc 0.8.30.)

```bash
npm install --legacy-peer-deps

# 1) All default gates: unit + contracts + extension
npm run test

# 2) Unit + integration tests (shared, attest, tunnel, node, mock-provider, notary, sdk, router)
npm run test:unit          # 170 passing

# 3) Contract tests (Hardhat)
npm run test:contracts     # 47 passing

# 4) Extension connector tests
npm run test:extension     # 4 passing

# 5) End-to-end smoke (25 checks: auth, streaming, JSON schema, batches, files, canary, settlement…)
npm run smoke

# 6) Live V2.3 devnet: local EVM (hardhat) + deployed contracts + mock provider + notary +
#    router (cascade + TOPLOC oracle + zkTLS) + attested staker node + PTU sidecar
#    Dashboard: http://localhost:8787/   (set CREDZ_NO_CHAIN=1 to run off-chain only)
npm run dev

# 7) Build the browser seller node zip
npm run extension:zip
```

See [`docs/SETUP.md`](docs/SETUP.md) for the full setup, operations and production hardening guide.

### Phase 0 cascade benchmark

```bash
# small validation run
node --disable-warning=ExperimentalWarning --import tsx scripts/bench-phase0.ts --prompts=200 --concurrency=8

# full 10k-prompt gate run (writes tmp/phase0-report.json, exit 2 on NO-GO)
node --disable-warning=ExperimentalWarning --import tsx scripts/bench-phase0.ts --prompts=10000 --concurrency=32

# automated Pareto threshold calibration (200–500 calib + 1,000 holdout)
node --disable-warning=ExperimentalWarning --import tsx scripts/bench-phase0.ts --calibrate
```

Gates enforced by `evaluatePhase0Gates` (`packages/shared/src/unit-economics.ts`): escalation rate ≤ 18%, net cost savings ≥ 72%, relative accuracy ≥ 99%, schema pass 100%, p95 latency overhead ≤ +450 ms. Latest reference run and report schema: [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md).

## Test matrix

| Suite | Command | Count | Notes |
|---|---|---|---|
| Unit + integration | `npm run test:unit` | **170 pass** | in-process: in-memory SQLite, ephemeral ports, mock provider, local notary; includes 8 router e2e + 5 chain-e2e (real Hardhat node) + 8 v3 + 6 zk |
| Contracts | `npm run test:contracts` | **47 passing** | Hardhat + vendored solc 0.8.30 |
| Extension connector | `npm run test:extension` | **4 pass** | `node --test` on plain-JS connector |
| Smoke | `npm run smoke` | **25/25 checks** | full HTTP buyer journey |
| Type gate | `npm run typecheck` | — | `tsc -p tsconfig.json` (all packages + scripts) |

## Feature deep-dives

### 1. Draft-and-verify cascade

`decideCascade` (`packages/shared/src/cascade.ts`) accepts the Tier-1 draft iff:

1. **schema valid** — validated against the buyer's JSON Schema (`validateJsonText`), and
2. **mean semantic logprob ≥ τ_global** over non-forced tokens, and
3. **min token margin ≥ τ_margin** on the top-1/top-2 probability gap.

Shipped defaults are τ_global = −0.22 / τ_margin = 0.35; V2.2 adds an **automated 200–500-prompt Pareto calibration** (`calibrateCascadeThresholds`, 2D grid search targeting 99% accuracy), validated on 1,000 holdout prompts (`scripts/bench-phase0.ts --calibrate`, target ≥ 70% net savings).

Structural JSON tokens (or any token the grammar forced with p₁ > 0.9999) are skipped so the score reflects semantic uncertainty. The router executes Tier 1 on `local` or `ptu` capacity with `guided_json` (XGrammar) and `logprobs: true`; escalation runs the buyer's requested frontier model with normal billing.

### 2. Constrained decoding

`packages/shared/src/constrained.ts` implements a dependency-free JSON Schema validator plus `buildGuidedDecoding` (vLLM `guided_json` / OpenAI `response_format: json_schema` / Anthropic tool schema). The local engine sends constraints on the wire; the mock local endpoint enforces the schema shape so tests see 0% malformed JSON.

### 3. TOPLOC verification

- Worker commitment: `buildCommitmentFromLogprobs` → 8 checkpoints at `deriveCheckpointIndices(HMAC_SHA256(taskId, prompt‖Y))`, each with sorted top-k (tokenId, logprob).
- Verifier: `verifyToplocCommitment` checks exact Fiat-Shamir indices, sorted valid logprobs, and `computeKlDivergence` per checkpoint against a reference prefill pass on the same `ProfileID = SHA256(Weights_Hash ‖ Quantization ‖ vLLM_Version ‖ GPU_Arch)`.
- Sampling: default `toplocAuditRate = 0.005` (0.5%); the game-theoretic floor is `minAuditProbability()` ≈ 0.0036% with realistic costs and a $25 slash. Failed audits slash the node (`/v1/toploc/audits` exposes results). Real KL is computed by the router oracle (`packages/router/src/oracle.ts`).

### 4. TEE attestation + confidential routing

- Nodes with an enclave sidecar include a base64url COSE_Sign1 attestation in `hello`.
- `verifyNodeAttestation` (router) / `verifyNitroAttestation` (attest) verify ES384 signature, certificate chain to the pinned root, leaf validity, 10-minute timestamp skew, PCR0/1/2 (PCR0 == sha384 of reproducible image build), and extract the 32-byte X25519 HPKE public key from `user_data`.
- Buyers send `x-credz-confidential: 1`; the router seals the compiled prompt with `hpkeSealJson` bound to `(taskId, nodeId)` and only routes to attested nodes. If none is available the request **fails with 503 rather than downgrading to plaintext**.
- `packages/attest/src/receipt.ts` defines enclave-signed execution receipts (HTTP status, token counts, request/response digests).

### 5. PTU pull-only connector + browser seller node

- Enterprise sidecar (`PtuSidecarConnector`) only dials out: `POST /v1/internal/ptu/poll` → `/v1/internal/ptu/complete`.
- Router-side `PtuLeaseBroker` queues leases with two pools — **Pool 1 spot** (batches + pre-first-byte Tier-2 escalations, preemptable) and **Pool 2 baseload** (sync chat, ≥30% headroom reserve, never preempted) — and exposes `/v1/ptu/leases`. When a connector reports utilization above the threshold it returns `preempt: true` and flips in-flight leases to preempted.
- The enterprise API key never leaves the VPC; the router only stores a `ptu` session row with empty credentials.
- **V3: `ptu` engine** (`packages/node/src/engines/ptu.ts`, mode `PTU_SIDECAR`) lets a staker node execute leases against an enterprise PTU endpoint (`{base}{pathPrefix}/chat/completions`, `NodeConfig.ptuBaseUrl`), reporting `missing_credentials` loudly instead of faking.
- **V3: browser extension** (`packages/extension`, MV3): offscreen document holds the poll loop, service worker keeps it alive (`chrome.alarms` 20 s), popup configures `local` / `cloud` / `ptu`. Ship with `npm run extension:zip`. See [`packages/extension/README.md`](packages/extension/README.md).

### 6. Commit-boundary failover

- **Before the first forwarded chunk** (`commitSeen = false`): failures reroute silently like V1.
- **After commit**:
  - **Default — clean abort**: the SSE stream closes with `finish_reason: "upstream_preempted"` (and an SSE `event: error` `{"code":"stream_interrupted","charged_usd":0.0}`), task row `status = 'preempted'`, **no ledger entries** (buyer charged $0), SDK retries the whole request. Applies to reasoning models (`o1`/`o3`/`deepseek-r1`), closed APIs, and heterogeneous nodes.
  - **Strict exception — token-ID continuation**: only open-weight vLLM nodes (`local`) sharing the *exact same* `ProfileID` resume via raw integer token IDs (`compiled.promptTokenIds` → upstream `prompt_token_ids`), never a text prefill. Final text = prefix + suffix, streamed continuously.

### 7. Proof-of-ZK evidence layer

`packages/shared/src/zk.ts` composes five independent evidences into a `ZkProofBundle` bound by `promptHash`, `outputHash` and a canonical `bundleId = keccak256(canonicalJson(bundle))`:

| Evidence | Answers |
|---|---|
| **TEE attestation** | is this the measured enclave image? |
| **Execution receipt** | did the enclave see this request and produce this response? |
| **TOPLOC commitment** | did it compute the tokens it claims, with the model it claims? |
| **zkTLS transcript** | was this capacity authorized by the provider? |
| **Sybil nullifier** | is this a fresh account, not a burned cheater? |

`verifyZkProofBundle` runs offline structural checks and reports a **tier** computed from what is actually present (`full`, `tee+toploc`, `tee`, `toploc`, `receipt`, `none`) plus a `pending[]` list of the network-dependent checks still owed (TEE root/PCR0 pin, oracle KL, notary inclusion, burn table). It is a composed-evidence proof, **not** a succinct zk-SNARK, and never claims a tier it cannot back. Endpoints: `POST /v1/proofs/verify`, `GET /v1/proofs/summary`. Full write-up: [`docs/PROOFS.md`](docs/PROOFS.md).

### 8. Settlement & the immutable 18% fee

**Epoch lifecycle** (`CredzClearinghouse.sol`, `packages/router/src/chain.ts`, `packages/sdk/src/chain.ts`):

1. `settleVouchersWithAmounts(vouchers, sigs, cumulativeSpends)` — consumes each buyer's signed voucher cap up to the metered cumulative spend (skips stale/non-increasing/over-deposit vouchers). Every delta `δ` is split on-chain: `fee = floor(δ · 1800 / 10000)` accrues to `pendingProtocolFees`, `δ − fee` funds the supplier pool. Dust routes to the pool; invariant `fee + pool == δ`.
2. `proposeEpoch(epochId, merkleRoot, totalAmount)` — posts the bonded supplier Merkle root (supplier leaves only; treasury excluded) and pulls the settler bond.
3. Challenge window — `challengeEpoch` voids a pending proposal and forfeits the bond to treasury.
4. `finalizeEpoch` — refunds the bond after the window.
5. `claim(epochId, cumulativeEarned, proof)` — supplier payout delta capped by `totalSupplierPoolFunded` (the 82% pool).
6. `withdrawProtocolFees(amount)` — **treasury only**; `PROTOCOL_FEE_BPS = 1800` is an immutable `constant`, so no admin can change the take rate.

Off-chain the same 18% appears in the double-entry ledger split (`REVENUE_SPLIT_BPS`: minter 50% / staker 30% / audit 2% / treasury 18% remainder — exact conservation).

Transparency: `GET /v1/chain/fees` returns the on-chain escrow views (`pending_protocol_fees_micro`, `total_protocol_fees_accrued_micro`, `total_protocol_fees_withdrawn_micro`, `total_supplier_pool_funded_micro`, `treasury`, `onchain_fee_bps`) plus an off-chain mirror; `/v1/chain` and `/v1/dashboard` (`v2.protocol`, `v2.chain_fees`) expose the same split.

### 9. Security hardening

`createApiServer` applies, on every response: `x-content-type-options: nosniff`, `x-frame-options: DENY`, `referrer-policy: no-referrer`, a CSP, and `x-credz-version`.

- **Admin auth** — `/v1/admin/*` requires `Authorization: Bearer <token>` or `x-credz-admin-token`, compared in constant time. Token from `adminToken` option or `CREDZ_ADMIN_TOKEN`; when unset, admin routes stay open (dev/test) and a warning is logged on boot.
- **Rate limiting** — optional per-IP token bucket (`rateLimit: { capacity, refillPerSecond }`) on mutating methods (GET/HEAD/OPTIONS and `/v1/internal/*` exempt) → `429 rate_limited`.
- **Signed deposits** — `requireSignedDeposits: true` requires an EIP-712 `DepositAuth { buyer, amountMicro, nonce, deadline }` signature on `POST /v1/deposit` (rejects missing/expired/invalid with `401`). Default off so dev/test flows keep working; a supplied signature is always verified.
- **Dev faucet** — `POST /v1/dev/voucher` signs a voucher for `buyer-demo` only when `CREDZ_DEV_FAUCET=1` **and** the request is from loopback; 404 otherwise. Used by the dashboard playground on devnet.

Production checklist: [`docs/SETUP.md`](docs/SETUP.md#production-hardening-checklist).

### 10. Unit economics

`computeUnitEconomics()` reproduces the reference table: $100 retail → $30 charge (70% off, `DEFAULT_BUYER_DISCOUNT_BPS = 7000`) → $14.00 Tier-1 draft + $2.50 Tier-2 escalated + $0.15 retries + $0.25 verification + $0.60 TEE/L2 = **$17.50 cost → +$12.50 net (41.6%)**, net cost savings 82.5%.

## API surface

OpenAI-compatible: `POST /v1/chat/completions`, `GET /v1/models`, `POST /v1/completions`, `/v1/files*`, `/v1/batches*`.

Protocol / ops:

| Endpoint | Description |
|---|---|
| `GET /`, `GET /dashboard` | Operations dashboard (single-page app). |
| `GET /v1/dashboard` | Aggregated snapshot: `stats`, `economy`, `nodes`, `sessions`, `recent_tasks`, `recent_canaries`, `settlements`, `ledger`, and `v2.{cascade,toploc,attestations,ptu,chain,protocol,chain_fees,code}`. |
| `GET /v1/chain/fees` | 18% fee escrow + 82% supplier pool (on-chain views + off-chain mirror). |
| `GET /v1/cascade/stats` | Tier counts, escalation rate, thresholds. |
| `GET /v1/toploc/audits` | Sampled logit audits + pass/fail stats. |
| `GET /v1/attestations` | Verified TEE attestations (PCRs, module, key hash). |
| `POST /v1/proofs/verify`, `GET /v1/proofs/summary` | Verify a proof-of-zk bundle; describe the evidence layer and observed tiers. |
| `POST /v1/internal/ptu/poll` / `complete`, `GET /v1/ptu/leases` | PTU sidecar protocol + diagnostics. |
| `POST /v1/sessions`, `GET /v1/sessions`, `GET /v1/nodes`, `GET /v1/slots` | Supply registry. |
| `POST /v1/deposit`, `GET /v1/me`, `GET /v1/earnings/:wallet`, `GET /v1/settlements*` | Buyer + supplier accounting. |
| `GET /v1/chain`, `GET /v1/chain/epoch/:id` | On-chain settlement status (contract addresses, epoch proposals/status, latest tx, fee params). |
| `POST /v1/admin/chain/finalize`, `/slash`, `/slash-toploc`, `/settlement/run`, `/quota/reset`, `/canary/run`, `/sessions/:id/status` | Operator actions (bearer-token protected when configured). |
| `GET /v1/registry/pcr0/:pcr0` | Whether an enclave image measurement is approved on-chain and pinned by the router. |
| `GET /v1/canaries`, `GET /v1/coroners`, `GET /v1/ledger`, `GET /v1/audit`, `GET /v1/nullifiers` | Transparency. |
| `POST /v1/dev/voucher` | Devnet only: loopback + `CREDZ_DEV_FAUCET=1` voucher for the demo buyer. |

See [`docs/API.md`](docs/API.md) for schemas and examples.

## Live dashboard

Served at `/` by the router (`packages/web/public/index.html`, single file, no build). It polls `/v1/dashboard` every 3 s and has views:

- **Overview** — nodes, sessions, tasks, escalation rate, TOPLOC, attested enclaves, spend split, tier-1 acceptance bar.
- **Cascade** — tier counts, thresholds, per-task route tier / draft model / confidence / latency.
- **Supply** — nodes, attested enclaves, sessions, PTU leases + connectors.
- **Audits** — TOPLOC audit rows, canaries, coroner probes, nullifiers.
- **Settlement** — chain status, **18/82 fee escrow card** (`/v1/chain/fees`), epoch table with per-epoch fee/pool, ledger.
- **Protocol** — compliance boundary, trust stack, what is/isn't guaranteed.
- **Playground** — sends a live `POST /v1/chat/completions`; on a devnet it auto-fetches a voucher from `/v1/dev/voucher`.

## Browser seller node (extension)

`packages/extension/` is a Manifest V3 Chrome extension that turns a browser into a pull-only seller node:

- **Attach only authorized capacity**: `local` open-weight endpoint, `cloud` tenant-scoped credits, or `ptu` enterprise headroom. The key stays in `chrome.storage.local` and goes only to your upstream.
- **Pull-only**: long-polls `POST /v1/internal/ptu/poll` and reports `POST /v1/internal/ptu/complete`; the router never dials you.
- **Lifecycle**: popup → messages → service worker → offscreen document (reason `WORKERS`) holds the poll loop; `chrome.alarms` keep-alive; live status badge.
- **Never** touches `chatgpt.com` / `claude.ai` or any consumer web UI.

Build the zip with `npm run extension:zip` (`→ packages/extension/dist/credz-seller-node-3.0.0.zip`), load `packages/extension/` unpacked from `chrome://extensions`. Details: [`packages/extension/README.md`](packages/extension/README.md).

## Documentation

| Doc | Contents |
|---|---|
| [`docs/LITPAPER.md`](docs/LITPAPER.md) | The technical litepaper: problem, actors, supply, demand, cascade, verifiability, settlement, governance, guarantees. |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Full system design, data flow, protocols, failure modes. |
| [`docs/API.md`](docs/API.md) | HTTP API reference with schemas and examples. |
| [`docs/SECURITY.md`](docs/SECURITY.md) | Threat model, TEE/HPKE/TOPLOC guarantees, compliance boundaries. |
| [`docs/PROOFS.md`](docs/PROOFS.md) | The proof-of-zk evidence layer: five evidences, tiers, pending checks, what is/isn't guaranteed. |
| [`docs/MATH.md`](docs/MATH.md) | Pricing, 18/82 split, unit economics, cascade rule, TOPLOC/KL, audit probability, Merkle/nullifiers, voucher metering. |
| [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) | Phase-0 benchmark gates, reference runs, report schema, test matrix, cost model. |
| [`docs/SETUP.md`](docs/SETUP.md) | Install, devnet, deployment, nodes, extension, env vars, production hardening, troubleshooting. |
| [`docs/WHY_V1_DOESNT_WORK.md`](docs/WHY_V1_DOESNT_WORK.md) | Why the OAuth-token → API-credits conversion doesn't exist: two isolated billing systems, cryptographic audience/scope isolation, the missing primitive, why session routing was ruled out — and the three legitimate bridge patterns (BYOK, enterprise SSO, open-weights) credz.ai implements. |
| [`packages/extension/README.md`](packages/extension/README.md) | MV3 extension architecture, config, protocol, compliance. |

## Repository layout

```
packages/
  shared/        wire, crypto, hpke, toploc, cascade, constrained, economics, unit-economics,
                 models, canary, solver, zk proof bundles, contract ABIs
  attest/        Nitro COSE_Sign1 verify/build, LocalEnclave, receipts, fixtures
  tunnel/        multiplexed transport
  node/          StakerNode, engines (local/cloud/mock/ptu + legacy web engines), PTU sidecar
  router/        RouterCore, TunnelGateway, API, compiler, quota, ledger, audit, coroner,
                 settlement, chain, oracle, batch, ptu broker
  sdk/           CredzClient (buyer), CredzChainClient, confidential, voucher store
  notary/        transparency log + statement verifier
  contracts/     CredzClearinghouse.sol, EnclaveRegistry.sol, MockUSDC.sol + Hardhat tests
  mock-provider/ deterministic upstream stand-ins
  extension/     Manifest V3 browser seller node (pull-only connector), popup, tests
  web/public/    live single-page dashboard
scripts/         dev.ts, smoke.ts, bench-phase0.ts, deploy.ts, seed-demo.ts, seed-helpers.ts, pack-extension.mjs
docs/            LITPAPER, ARCHITECTURE, API, SECURITY, PROOFS, MATH, BENCHMARKS, SETUP, WHY_V1_DOESNT_WORK
```

## License

Proprietary / source-available — see [`LICENSE`](LICENSE). All third-party names (OpenAI, Anthropic, etc.) are used descriptively; credz.ai is not affiliated with them.
