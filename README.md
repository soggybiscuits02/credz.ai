# credz.ai

**A clearinghouse for AI compute liquidity.** Buyers get frontier-model API access at a steep discount through a draft-and-verify cascade over authorized, verifiable enterprise capacity — and every request is metered, audited, and settled on-chain.

> **Compliance note.** credz.ai only trades **authorized capacity**: enterprise Provisioned Throughput Units (PTU) with idle headroom, enterprise cloud credits (AWS Bedrock / Azure OpenAI / Vertex sub-keys scoped to `chat.completions`), and open-weight models on owned GPUs. There is **no consumer-web scraping, no shared-account renting, and no anti-bot evasion**. The earlier design that rented consumer subscriptions through browser automation was removed in the V2 architecture.

---

## What it does

| Problem | V2.1 answer |
|---|---|
| Consumer subscription caps and account bans | Authorized enterprise capacity only: PTU pull-only connector + cloud-credit passthrough + open-weight local inference. |
| Virtual-API translation loses tools / JSON / context | Native OpenAI passthrough, XGrammar constrained decoding at sampling time → **0% malformed JSON**. |
| Can't tell if a worker ran the model it claimed | **TOPLOC** logit-distribution proofs: top-8 logprobs at Fiat-Shamir checkpoint indices `HMAC_SHA256(taskId, prompt‖Y)`, verified with a prefill-only KL check (<1e-3 honest, >0.5 swapped). |
| Provider status / ban attribution is he-said-she-said | **TEE sidecars** (AWS Nitro Enclave / Intel TDX) terminate the upstream connection inside an attested boundary and sign HTTP status + token receipts. No Coroner heuristics, no TOCTOU gap. |
| Buyer prompts exposed to the node | **HPKE** (RFC 9180 X25519 + HKDF-SHA256 + ChaCha20-Poly1305) to an ephemeral enclave key bound in the Nitro attestation `user_data`; buyer checks root cert + PCR0 == reproducible build hash; zero-data-retention. |
| Mid-stream failures double-charge or corrupt | **Commit-boundary failover (V2.2)**: pre-first-byte failures reroute invisibly; post-commit failures **abort cleanly** with `finish_reason: "upstream_preempted"` and charge **$0** (never stitch). The only exception is raw **token-ID continuation** (`prompt_token_ids`) between open-weight vLLM nodes sharing the exact same `ProfileID`. |
| Unit economics don't add up | Fully-loaded model: $100 retail-equivalent → $30 charge → $17.50 cost → **+$12.50 net (41.6%)**. |
| "Does the cascade actually work?" | **Phase 0 benchmark** (10k prompts) with go/no-go gates: escalation ≤18%, net savings ≥72%, relative accuracy ≥99%, 100% schema pass, p95 overhead ≤+450 ms. |

## Architecture at a glance

```
buyer (OpenAI SDK / LangChain / curl)
   │  POST /v1/chat/completions  + EIP-712 spend voucher (x-credz-voucher)
   ▼
┌──────────────────────────── router (Fastify) ─────────────────────────────┐
│  voucher auth → request compiler → cascade planner                        │
│     Tier-1 draft  ──(mean semantic logprob ≥ −0.22 ∧ margin ≥ 0.35 ∧    │
│     │                  schema valid)──────────────────────────► accept   │
│     └─ else escalate ▼                                                    │
│     Tier-2 frontier (cloud credits / PTU pull connector)                  │
│  commit-boundary failover · TOPLOC audit sampler · HPKE confidential     │
│  routing · EIP-712 ledger · canary/coroner audits · Merkle settlement    │
└───────┬──────────────────────────────┬──────────────────────────────┬─────┘
        │ tunnel (yamux-style mux)     │ HTTP (outbound only)         │ HTTP
        ▼                              ▼                              ▼
 staker node (local vLLM,        PTU sidecar (in-VPC)          mock provider
 cloud-credits passthrough,      polls /v1/internal/ptu/poll   (OpenAI/Anthropic/
 TEE enclave attestation)        leases work, API key stays     Copilot/cloud
                                 in the VPC                     stand-in)
```

### Packages

| Package | Purpose |
|---|---|
| `packages/shared` | Wire protocol + Zod schemas, OpenAI types, HPKE, TOPLOC, cascade decision rule, constrained decoding validator, economics, model registry, canary corpus. |
| `packages/attest` | Nitro-style COSE_Sign1 attestation verification (ES384, chain walk to pinned root, PCR + nonce + `user_data` binding), local enclave simulator, enclave-signed execution receipts. |
| `packages/tunnel` | Multiplexed TLS transport between nodes and the router gateway (NAT-friendly: nodes dial out). |
| `packages/node` | Staker node daemon: engines (`local` vLLM, `cloud` OpenAI-native, `mock`), logprobs/commitment emission, sealed-prompt opening, PTU sidecar connector. |
| `packages/router` | Gateway + HTTP API + `RouterCore`: dispatch, cascade, commit-boundary failover, PTU lease broker, attestation verification, TOPLOC audit, ledger, canaries, settlement, dashboard. |
| `packages/sdk` | Buyer + minter TypeScript SDK (`CredzClient`, voucher manager, settlement helpers). |
| `packages/notary` | Append-only transparency log (checkpoints, inclusion proofs) for session statements. |
| `packages/mock-provider` | Deterministic local stand-ins for OpenAI / Anthropic / Copilot / cloud-credits / local vLLM endpoints, including guided decoding and logprobs. |
| `packages/contracts` | `CredzClearinghouse.sol` (EIP-712 voucher settlement, bonded epoch proposals, challenges, slashing) + Hardhat tests. |
| `packages/web` | Single-page operations dashboard (served by the router at `/`). |

## Quick start

Requirements: Node ≥ 22, npm. (Hardhat contract tests additionally use the vendored solc 0.8.30.)

```bash
npm install --legacy-peer-deps

# 1) Unit + integration tests (shared, attest, tunnel, node, mock-provider, notary, sdk, router)
npm run test:unit

# 2) Contract tests
npm run test:contracts

# 3) End-to-end smoke (25 checks: auth, streaming, JSON schema, batches, files, canary, settlement...)
npm run smoke

# 4) Live V2.3 devnet: local EVM (hardhat) + deployed contracts + mock provider + notary +
#    router (cascade + TOPLOC oracle + zkTLS) + attested staker node + PTU sidecar (+ PTU sidecar connector)
#    Dashboard: http://localhost:8787/   (set CREDZ_NO_CHAIN=1 to run off-chain only)
npm run dev
```

### Phase 0 cascade benchmark

```bash
# small validation run
node --disable-warning=ExperimentalWarning --import tsx scripts/bench-phase0.ts --prompts=200 --concurrency=8

# full 10k-prompt gate run (writes tmp/phase0-report.json, exit 2 on NO-GO)
node --disable-warning=ExperimentalWarning --import tsx scripts/bench-phase0.ts --prompts=10000 --concurrency=32
```

Gates enforced by `evaluatePhase0Gates` (`packages/shared/src/unit-economics.ts`):

| Gate | Threshold |
|---|---|
| Escalation rate | ≤ 18% |
| Net cost savings | ≥ 72% |
| Relative accuracy | ≥ 99% |
| Schema pass rate | 100% |
| p95 latency overhead | ≤ +450 ms |

## Feature deep-dives

### 1. Draft-and-verify cascade

`decideCascade` (`packages/shared/src/cascade.ts`) accepts the Tier-1 draft iff:

1. **schema valid** — validated against the buyer's JSON Schema (`validateJsonText`), and
2. **mean semantic logprob ≥ τ_global** over non-forced tokens, and
3. **min token margin ≥ τ_margin** on the top-1/top-2 probability gap.

Shipped defaults are τ_global = −0.22 / τ_margin = 0.35; V2.2 replaces them with an **automated 200–500-prompt Pareto calibration** (`calibrateCascadeThresholds`, 2D grid search targeting 99% accuracy), validated on 1,000 holdout prompts (`scripts/bench-phase0.ts --calibrate`, target ≥70% net savings).

Structural JSON tokens (or any token the grammar forced with p₁ > 0.9999) are skipped so the score reflects semantic uncertainty. The router executes Tier 1 on `local` or `ptu` capacity with `guided_json` (XGrammar) and `logprobs: true`; escalation runs the buyer's requested frontier model with normal billing.

### 2. Constrained decoding

`packages/shared/src/constrained.ts` implements a dependency-free JSON Schema validator plus `buildGuidedDecoding` (vLLM `guided_json` / OpenAI `response_format: json_schema` / Anthropic tool schema). The local engine sends constraints on the wire; the mock local endpoint enforces the schema shape so tests see 0% malformed JSON.

### 3. TOPLOC verification

- Worker commitment: `buildCommitmentFromLogprobs` → 8 checkpoints at `deriveCheckpointIndices(HMAC_SHA256(taskId, prompt‖Y))`, each with sorted top-k (tokenId, logprob).
- Verifier: `verifyToplocCommitment` checks exact Fiat-Shamir indices, sorted valid logprobs, and `computeKlDivergence` per checkpoint against a reference prefill pass on the same `ProfileID = SHA256(Weights_Hash ‖ Quantization ‖ vLLM_Version ‖ GPU_Arch)`.
- Sampling: default `toplocAuditRate = 0.005` (0.5%); the game-theoretic floor is `minAuditProbability()` ≈ 0.0036% with realistic costs and a $25 slash. Failed audits slash the node (`/v1/toploc/audits` exposes results).

### 4. TEE attestation + confidential routing

- Nodes with an enclave sidecar include a base64url COSE_Sign1 attestation in `hello`.
- `verifyNodeAttestation` (router) / `verifyNitroAttestation` (attest) verify ES384 signature, certificate chain to the pinned root, leaf validity, 10-minute timestamp skew, PCR0/1/2 (PCR0 == sha384 of reproducible image build), and extract the 32-byte X25519 HPKE public key from `user_data`.
- Buyers send `x-credz-confidential: 1`; the router seals the compiled prompt with `hpkeSealJson` bound to `(taskId, nodeId)` and only routes to attested nodes. If none is available the request **fails with 503 rather than downgrading to plaintext**.
- `packages/attest/src/receipt.ts` defines enclave-signed execution receipts (HTTP status, token counts, request/response digests).

### 5. PTU pull-only connector

- Enterprise sidecar (`PtuSidecarConnector`) only dials out: `POST /v1/internal/ptu/poll` → `/v1/internal/ptu/complete`.
- Router-side `PtuLeaseBroker` queues leases, respects `utilization >= 0.5` (returns `preempt: true`, flips in-flight leases to `preempted`), and exposes `/v1/ptu/leases`.
- The enterprise API key never leaves the VPC; the router only stores a `ptu` session row with empty credentials.

### 6. Commit-boundary failover

- **Before the first forwarded chunk** (`commitSeen = false`): failures reroute silently like V1.
- **After commit**:
  - **Default — clean abort**: the SSE stream closes with `finish_reason: "upstream_preempted"` (and an SSE `event: error` `{"code":"stream_interrupted","charged_usd":0.0}`), task row `status = 'preempted'`, **no ledger entries** (buyer charged $0), SDK retries the whole request. Applies to reasoning models (`o1`/`o3`/`deepseek-r1`), closed APIs, and heterogeneous nodes.
  - **Strict exception — token-ID continuation**: only open-weight vLLM nodes (`local`) sharing the *exact same* `ProfileID` resume via raw integer token IDs (`compiled.promptTokenIds` → upstream `prompt_token_ids`), never a text prefill. Final text = prefix + suffix, streamed continuously.

### 7. V2.2 additions

- **Commit boundary**: clean-abort default; token-ID continuation only on same-`ProfileID` `local` vLLM nodes; reasoning models never resumed. (`packages/router/src/core.ts`, `packages/node/src/engines/mock.ts`, `packages/router/test/commit-boundary.test.ts`)
- **Two-pool PTU SLA isolation**: Pool 1 spot (batches + pre-first-byte Tier-2 escalations, preemptable) vs Pool 2 baseload (sync chat, ≥30% headroom reserve, never preempted). (`packages/router/src/ptu.ts`, `packages/router/test/two-pool.test.ts`)
- **Sunk-cost algebra + enforceable slashing**: `p > (C_gen − C_cheat)/(R + S)`; `CredzClearinghouse` staker bond ($25 USDC), rolling 7-day yield escrow, `slashWithToplocReceipt`. (`packages/shared/src/toploc.ts`, `packages/contracts/contracts/CredzClearinghouse.sol`, `packages/contracts/test/staker-bond.test.js`)
- **`EnclaveRegistry.sol` + SDK three-step dual pin**: 48h public timelock, immediate revocation; SDK checks COSE signature → PCR0 approved on-chain → PCR0 == `HARDCODED_SDK_RELEASE_PCR0` before any HPKE, else `SecurityAttestationMismatchError`. (`packages/contracts/contracts/EnclaveRegistry.sol`, `packages/sdk/src/confidential.ts`, `packages/contracts/test/enclave-registry.test.js`, `packages/sdk/test/confidential.test.ts`)
- **Automated Pareto calibration**: `calibrateCascadeThresholds` + bench `--calibrate` (200–500 prompt calibration → grid search → 1,000 holdout validation). (`packages/shared/src/cascade.ts`, `scripts/bench-phase0.ts`)
- **Legacy consumer engines disabled by default**: `registerSession` refuses `openai`/`anthropic`/`copilot` unless `allowLegacyConsumerEngines` is explicitly set.

### 7b. V2.3 — full blueprint, wired end-to-end

Everything that was previously recorded off-chain or structurally checked is now executed against real components:

- **On-chain settlement** — `ChainSettlementChain` (`packages/router/src/chain.ts`) implements `SettlementChain` with viem against a deployed `CredzClearinghouse`: `settleVouchers` (consumes buyer EIP-712 SpendVouchers, skipping stale/non-increasing/over-deposit vouchers) → `slash(wallet, nullifier)` for queued nullifiers → `proposeEpoch(epochId, merkleRoot, total)` (pulls the settler bond). `finalizeEpoch` after the challenge window; suppliers `claim(epochId, cumulativeEarned, proof)` via `CredzChainClient` (`packages/sdk/src/chain.ts`).
- **Deployable contracts** — `scripts/deploy.ts` deploys `MockUSDC`, `EnclaveRegistry` (schedules + approves the reference PCR0 through the 48h timelock), and `CredzClearinghouse`, mints USDC, funds gas, and writes a manifest. `npm run deploy`; the devnet auto-deploys to a local Hardhat node (`CREDZ_NO_CHAIN=1` disables).
- **Real TOPLOC reference oracle** — `createToplocOracle` (`packages/router/src/oracle.ts`) teacher-forces the audited output on the reference runtime (`score_output` on the local vLLM stand-in) and returns top-k distributions for the Fiat-Shamir indices; `verifyToplocCommitment` computes the real KL (honest ≈ 0, divergent > threshold). Configured via `toplocOracle` (devnet auto-wires it). A failed audit now writes a deterministic divergence receipt hash; `slashOnChainForToploc` calls `slashWithToplocReceipt` when a settlement chain is wired.
- **Real zkTLS verification** — `verifyStatementSync` (`packages/notary/src/verify.ts`) verifies a session-registration `{statement, proof}` synchronously at `POST /v1/sessions` (schema → leaf hash → RFC-6962 inclusion → checkpoint root → EIP-712 signature recovered with `@noble/curves` + viem `hashTypedData`). The devnet runs with `notary.requireZk: true` and `allowUnverifiedSessions: false`, and seeds real notarized proofs.
- **V2-native supply everywhere** — the devnet seeds only authorized capacity (cloud-credits + local vLLM sessions, each with a real zkTLS proof), plus an attested TEE node (`LocalEnclave` Nitro fixtures + execution receipts + pinned PCR0), a `ptu` pull-only node with a live `PtuSidecarConnector` executing leases against the local upstream, and a TOPLOC execution profile. No legacy consumer sessions.
- **Chain APIs + dashboard** — `GET /v1/chain`, `GET /v1/chain/epoch/:id`, `GET /v1/registry/pcr0/:pcr0`, `POST /v1/admin/chain/{finalize,slash,slash-toploc}`; `v2.chain` in `/v1/dashboard`.

### 8. Unit economics

`computeUnitEconomics()` reproduces the reference table: $100 retail → $30 charge (70% off, `DEFAULT_BUYER_DISCOUNT_BPS = 7000`) → $14.00 Tier-1 draft + $2.50 Tier-2 escalated + $0.15 retries + $0.25 verification + $0.60 TEE/L2 = **$17.50 cost → +$12.50 net (41.6%)**, net cost savings 82.5%.

## API surface (selected)

OpenAI-compatible: `POST /v1/chat/completions`, `GET /v1/models`, `POST /v1/completions`, `/v1/files*`, `/v1/batches*`.

Protocol/ops:

| Endpoint | Description |
|---|---|
| `GET /` , `GET /dashboard` | Operations dashboard. |
| `GET /v1/dashboard` | Aggregated stats incl. `v2.cascade`, `v2.toploc`, `v2.attestations`, `v2.ptu`. |
| `GET /v1/cascade/stats` | Tier counts, escalation rate, thresholds. |
| `GET /v1/toploc/audits` | Sampled logit audits + pass/fail stats. |
| `GET /v1/attestations` | Verified TEE attestations (PCRs, module, key hash). |
| `POST /v1/internal/ptu/poll` / `complete`, `GET /v1/ptu/leases` | PTU sidecar protocol + diagnostics. |
| `POST /v1/sessions`, `GET /v1/sessions`, `GET /v1/nodes`, `GET /v1/slots` | Supply registry. |
| `POST /v1/deposit`, `GET /v1/me`, `GET /v1/earnings/:wallet`, `GET /v1/settlements*` | Buyer + supplier accounting. |
| `GET /v1/canaries`, `GET /v1/coroners`, `GET /v1/ledger`, `GET /v1/audit`, `GET /v1/nullifiers` | Transparency. |
| `GET /v1/chain`, `GET /v1/chain/epoch/:id` | On-chain settlement status (contract addresses, epoch proposals/status, latest tx). |
| `POST /v1/admin/chain/finalize`, `/slash`, `/slash-toploc` | Operator chain actions: finalize an epoch after the challenge window, slash a wallet/nullifier, seize a staker bond on a TOPLOC divergence receipt. |
| `GET /v1/registry/pcr0/:pcr0` | Whether an enclave image measurement is approved on-chain and pinned by the router. |

See [`docs/API.md`](docs/API.md) for schemas and examples.

## Documentation

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — full system design, data flow, protocols, failure modes.
- [`docs/API.md`](docs/API.md) — HTTP API reference.
- [`docs/SECURITY.md`](docs/SECURITY.md) — threat model, TEE/HPKE/TOPLOC guarantees, compliance boundaries.

## Repository layout

```
packages/
  shared/        wire, hpke, toploc, cascade, constrained, economics, models, canary, solver, contract ABIs
  attest/        Nitro COSE_Sign1 verify/build, LocalEnclave, receipts, fixtures
  tunnel/        multiplexed transport
  node/          StakerNode, engines (local/cloud/mock + legacy web engines), PTU sidecar
  router/        RouterCore, TunnelGateway, API, compiler, quota, ledger, audit, coroner, settlement, ptu
  sdk/           buyer/minter SDK
  notary/        transparency log
  contracts/     CredzClearinghouse.sol + Hardhat tests
  mock-provider/ deterministic upstream stand-ins
  web/public/    dashboard
scripts/         dev.ts, smoke.ts, bench-phase0.ts, seed-*.ts
docs/            ARCHITECTURE.md, API.md, SECURITY.md
```

## License

Proprietary / source-available. All third-party names (OpenAI, Anthropic, etc.) are used descriptively; credz.ai is not affiliated with them.
