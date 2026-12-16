# credz.ai — V2.3 Production Architecture

This document is the authoritative design reference for the V2.3 architecture (the full blueprint, wired end-to-end): a compliant clearinghouse for **authorized** AI compute capacity.

---

## 1. Why V2 exists

The V1 prototype rented consumer subscription seats (OpenAI Plus, Claude Pro, GitHub Copilot) and routed API traffic through them with session proxies, IDE-header spoofing and residential IPs. That design fails on six axes:

1. **Consumer subscription caps** — 40 messages/5h per seat; unusable for API workloads.
2. **Anti-bot fragility** — every spoofed header or telemetry gap triggers account bans; supply is unstable by construction.
3. **ToS / account risk** — renting consumer accounts for third-party API resale violates provider terms; the protocol cannot be a durable business.
4. **Virtual-API translation lossiness** — flattening chat into one text box loses tools, system prompts, JSON mode, context windows.
5. **Verification & economics failure modes** — canary honeypots and "coroner" probe heuristics don't prove which model ran; margins were fictional.
6. **Buyer data exposure** — the node (and its operator) saw every prompt in plaintext.

V2.1 fixes each concern with a distinct mechanism, all implemented in this repository. The legacy consumer engines still exist in the code tree for reference/test coverage but are **not part of supply routing** for new sessions; new deployments use enterprise cloud credits, PTU, and local open-weight capacity.

---

## 2. System overview

```
                       ┌───────────────────────────────┐
  buyer SDK / curl ───►│  Router HTTP API (Fastify)     │
  (OpenAI-compatible)  │  /v1/chat/completions etc.     │
                       └──────────────┬────────────────┘
                                      │ voucher verify (EIP-712)
                                      ▼
      ┌──────────────────────── RouterCore ────────────────────────┐
      │  compiler ─► cascade planner ─► dispatchTask               │
      │      │                            │                         │
      │      │                            ├─ Tier-1 draft route    │
      │      │                            │    (local / ptu)       │
      │      │                            ├─ Tier-2 frontier route │
      │      │                            │    (cloud / ptu)       │
      │      │                            └─ commit-boundary logic │
      │      ├─ TOPLOC audit sampler + verifier                    │
      │      ├─ TEE attestation verifier (hello)                   │
      │      ├─ PTU lease broker (/v1/internal/ptu/*)              │
      │      ├─ QuotaManager · Ledger · AuditEngine · Coroner      │
      │      ├─ SettlementEngine (Merkle epochs)                   │
      │      └─ TunnelGateway ──────────────┬──────────────────────┘
      └──────────────────────────────────────┼────────────────────────
                                             │ mux tunnel (TLS)
                    ┌────────────────────────┼──────────────────────┐
                    ▼                        ▼                      ▼
            staker node (local)       staker node (cloud)     staker node (TEE)
            - vLLM engine              - cloud-credits engine   - enclave attested
            - logprobs + commitments   - OpenAI-native pass-through  in `hello`
            - XGrammar guided_json     - assistant-prefill cont. - opens HPKE prompts
                    │
                    ▼
            PTU sidecar (enterprise VPC) ── outbound poll only ──► /v1/internal/ptu/poll
```

Every buyer request produces: a `tasks` row (tier, escalation, confidence, preemption), zero or more `DispatchAttemptRecord`s, a ledger set of entries on success, and optionally a `toploc_audits` row and a `canary` row.

---

## 3. Request lifecycle (cascade + commit boundary)

1. **Auth** — `x-credz-voucher` carries `{buyer, epochId, cumulativeUsdc, nonce}` + EIP-712 signature; `verifyVoucherHeader` checks signer, epoch, and cumulative ceiling.
2. **Compile** — `compileRequest` produces native OpenAI payloads for `cloud`/`copilot`/`local`/`ptu` engines (`wrapper: RAW`). JSON Schema is extracted via `schemaFromRequest`.
3. **Tier-1 draft** (when the requested model has a cascade tier: `DEFAULT_CASCADE_TIERS`):
   - Route to `local` or `ptu` capacity serving the draft model, with `guided_json` + `logprobs: true, top_logprobs: 8`.
   - Response is buffered (draft is not streamed to the buyer yet).
   - `validateJsonText(draft, schema)` + `evaluateDraftConfidence(logprobs)` → `decideCascade`.
   - Optional TOPLOC audit (`Math.random() < toplocAuditRate`): `deriveCheckpointIndices(taskId, prompt, output, n, 8)`; structural/index checks always; KL check when a `toplocReference` provider is configured. Failed audits call `audit.slashNode`.
   - Accept → forward draft as one chunk, record `route_tier='tier1'`, meter normal earnings on the buyer's requested model.
4. **Tier-2 escalation** — low confidence / schema invalid / audit fail / draft error → the frontier model on the buyer's requested route. Records `route_tier='tier2'`, `escalated=1`, `draft_model`.
5. **Commit boundary (V2.2 policy)** — `onChunk` flips `commitSeen` on first forwarded byte:
   - Before commit: retries/failover exclude tried sessions/nodes; account-level failures run Coroner probe.
   - After commit, the **default is a CLEAN ABORT**: never stitch two streams. A post-commit failure on a reasoning model (`o1`/`o3`/`deepseek-r1`), a closed API (`cloud`/`openai_web`/`anthropic_web`/`copilot`), or heterogeneous nodes always aborts: task → `status='preempted'`, `preempted=1`, SSE closes with `finish_reason: "upstream_preempted"` / an `event: error` `{"code":"stream_interrupted","charged_usd":0.0}`, **no ledger entries**, buyer charged $0.
   - **Strict exception — token-ID resumption**: only open-weight vLLM nodes (`local`) sharing the *exact* same `ProfileID` (tokenizer + weights + engine version + GPU arch) may take over, resumed via raw integer token IDs (`compiled.promptTokenIds` → upstream `prompt_token_ids`). No detokenize/retokenize of the committed stream, so BPE drift is impossible. The node that dropped the stream is excluded from the retry; any candidate without the same ProfileID fails closed (clean abort).
   - Reasoning models are never resumed even on `local` nodes (their hidden state cannot be reconstructed from token IDs).
6. **Confidential routing** — `x-credz-confidential: 1` (or `config.requireConfidential`) forces attested routes: sealed prompt via HPKE (`hpkeSealJson({messages, prompt}, attestation.userData, info='credz-task:<taskId>', aad=<nodeId>)`), node opens inside enclave (`openSealedPrompt`), no plaintext prompt travels the wire. No attested node → 503 (no downgrade).
7. **Accounting** — success records `ledger.recordTaskEarnings` (50/30/2/18 split, 70% buyer discount default) and `quota.addUsage`.

---

## 4. Shared protocol (`packages/shared`)

### 4.1 Wire frames (`wire.ts`)

`ClientFrame`: `hello | task | ping`. `ServerFrame`: `chunk | logprobs | usage | done | error | pong | meta | logprob_commitment`.

- `HelloFrame.capabilities`: `engines`, `hasWebgpu`, `vramGb`, `maxConcurrentStreams`, `models`, `asnType`, **`profiles[]`**, **`logprobs`**, **`attestation` (base64url CBOR)**, **`attestationNonce`**.
- `TaskPayload.compiled`: `messages`, `prompt`, `tools`, `temperature`, `maxOutputTokens`, `responseFormat`, `wrapper`, `stream`, `localModel`, **`jsonSchema`**, **`logprobs`**, **`topLogprobs`**, **`profileId`**, **`assistantPrefix`**, **`continueFinalMessage`**, **`sealedPrompt`**.
- `DoneFrame.finishReason` includes **`upstream_preempted`**.
- `ErrorFrame` carries optional **`committed`** flag; `providerErrorType` includes **`preempted`**.
- `ExecutionMode`: `SESSION_PROXY | COPILOT | CLOUD_CREDITS | LOCAL_WEBGPU | PTU_SIDECAR | MOCK`.
- `EngineKind`: adds **`ptu`**.

### 4.2 HPKE (`hpke.ts`)

RFC 9180 Base mode, single-shot, suites:
- `0x0020` X25519 / HKDF-SHA256 / ChaCha20-Poly1305 (default),
- `0x0001` X25519 / HKDF-SHA256 / AES-128-GCM.

Interoperability with the `@hpke/core` reference implementation is covered by `tmp/hpke-xcheck2.ts` (both directions, AAD mismatch, tamper, DeriveKeyPair). `HPKE_INFO.prompt(taskId, pcr0)` binds context to the task and enclave image.

### 4.3 TOPLOC (`toploc.ts`)

- `computeProfileId({weightsHash, quantization, engineVersion, gpuArch})` → `0x` + sha256 hex.
- `deriveCheckpointIndices` — HMAC-SHA256 keyed by `taskId` over `prompt ‖ 0x00 ‖ output`, rejection-sampled in `[0, n)`, sorted unique.
- `computeKlDivergence` — renormalized over the union support with ε=1e-6 tail floor; max threshold `0.05` (defaults), honest <1e-3, fake >0.5.
- `verifyToplocCommitment` — exact index coverage, sorted negative logprobs, ≤2×top-k entries, per-checkpoint KL ≤ threshold.
- `minAuditProbability` + `cheatExpectedValue` (V2.2 exact sunk-cost algebra) — `E[Honest] = R − C_gen`, `E[Cheat] = (1−p)R − pS − C_cheat` ⇒ **p > (C_gen − C_cheat)/(R + S)** (the revenue R cancels; the denominator is the total loss when caught = forfeited revenue + slash). Enforceability: a $25 USDC staker bond + rolling 7-day yield escrow in `CredzClearinghouse` (`postStakerBond`, `accrueEscrowedYield`, `slashWithToplocReceipt`). `tokenizeToIds`/`detokenizeIds` provide the byte-level mock tokenizer used for token-ID continuation.
- `buildCommitmentFromLogprobs` — worker-side builder with `tokenIdForText` for text-only upstreams.
- `quantizeLogprob/dequantizeLogprob` — compact 16-bit fixed point.

### 4.4 Cascade (`cascade.ts`)

- `evaluateDraftConfidence` — skips structural tokens and tokens with p₁>0.9999; computes mean logprob and min top1−top2 margin.
- `decideCascade` — accept iff schemaValid ∧ mean ≥ τ_global ∧ minMargin ≥ τ_margin; defaults −0.22 / 0.35 are the shipped starting point, **replaced by `calibrateCascadeThresholds(samples, {targetRelativeAccuracy: 0.99})`** — an automated 2D grid search over (τ_global, τ_margin) returning the cheapest pair meeting the accuracy target plus the top-10 Pareto front. The bench `--calibrate` mode collects 200–500 prompts, calibrates, and validates on 1,000 holdout prompts (target ≥70% net savings).
- `heuristicLogprobs` — deterministic confidence for mock/local stand-ins (confident for solved arithmetic/structured JSON, low otherwise).
- `DEFAULT_CASCADE_TIERS` — draft→frontier mappings for gpt-4o, claude-3-5-sonnet, o3-mini, gpt-4o-mini.

### 4.5 Constrained decoding (`constrained.ts`)

- `validateJsonSchema` — types, required, properties, additionalProperties, items, enum, const, bounds, pattern, uniqueItems, anyOf/oneOf/allOf, nullable.
- `validateJsonText` — parse + validate.
- `schemaFromRequest` — response_format json_schema / json_object / single tool.
- `buildGuidedDecoding` — vLLM `guided_json` + `guided_decoding_backend: xgrammar`; OpenAI `response_format json_schema strict`; Anthropic tool.
- `compileGrammarDescriptor` — structural compile check + fingerprint.

### 4.6 Economics (`economics.ts`, `unit-economics.ts`)

- `DEFAULT_BUYER_DISCOUNT_BPS = 7000` → buyers pay 30% of list.
- Revenue split (unchanged): minter 50 / staker 30 / audit 2 / treasury 18.
- `computeUnitEconomics` → $30 charge, $16.50 compute, $0.15 retries, $0.25 verification, $0.60 infra → $17.50 cost, $12.50 margin (41.6%), 82.5% net savings.
- `PHASE0_GATES` + `evaluatePhase0Gates`.

---

## 5. Attestation (`packages/attest`)

### 5.1 Nitro document verification (`nitro.ts`)

- COSE_Sign1 parse/build via `cbor-x` with maps preserved.
- ES384 verification: node `crypto.verify('sha384', Sig_structure, {dsaEncoding:'der'})` over `Sig_structure = ["Signature1", protected, external_aad(""), payload]`.
- Certificate chain: leaf → `cabundle[0..]` → pinned root; each link checked with `X509Certificate.verify(issuer.publicKey)`; leaf validity window checked against injectable clock.
- Freshness: `|now − timestamp| ≤ maxTimeSkewMs` (default 10 min).
- PCRs: hex case-insensitive compare (`expectedPcrs`); `user_data` (HPKE pk) and `nonce` bindings by constant-content equality.
- `VerifiedAttestation`: `moduleId`, `timestampMs`, `pcrs`, `leafSpkiSha384`, `userData?`, `nonce?`, `publicKey?`.
- Errors: `AttestationError` with codes `malformed | bad_signature | untrusted_chain | expired | time_skew | pcr_mismatch | user_data_mismatch | nonce_mismatch | unsupported_alg`.

### 5.2 Enclave simulator (`enclave.ts`)

`LocalEnclave` has an ephemeral HPKE keypair, `measurementForImage(tag) = sha384("credz-enclave-image:v1:" + tag)`, `attest(nonce)` emitting a signed document with `user_data = hpkePublicKey`, `openJson(sealed, info, aad)`, plus `verifyEnclaveAttestation` and `sealPromptToEnclave` used by buyers/tests.

### 5.3 Execution receipts (`receipt.ts`) — wired end-to-end in V2.2

- Node: `NodeConfig.signExecutionReceipt` (configured with the enclave leaf key via `signExecutionReceipt` + `makeReceiptBody` / `receiptKeyIdForCert`) emits a `receipt {body, sig}` frame after `usage` and before `done`.
- Router: `TunnelGateway.dispatch` collects `receipt`; `RouterCore.verifyNodeReceipt` verifies it against the node's **attested leaf certificate** (`verifyExecutionReceipt`, `expectedKeyId = leafSpkiSha384`, freshness window, signature). Results are audited (`receipt_verified` / `receipt_invalid` / `receipt_unverifiable`) and on **confidential routes a forged receipt fails closed** (502, no failover to an unverified claim).

`ExecutionReceiptBody` — canonical JSON (`v, taskId, upstreamStatus, inputTokens, outputTokens, requestDigest, responseDigest, enclaveKeyId, ts, nonce`) signed ES384 with the enclave leaf key (`signExecutionReceipt`), verified against the attested leaf certificate (`verifyExecutionReceipt`). In production the enclave terminates TLS to the provider so the receipt is an observation **inside** the attested boundary; tests can substitute it for the Coroner on status disputes.

---

## 6. Node (`packages/node`)

- `StakerNode` dials the gateway, sends `hello` (capabilities incl. profiles/logprobs/attestation), serves task streams.
- Engines: `makeLocalEngine` (vLLM-compatible; `guided_json`, `logprobs/top_logprobs`, `continue_final_message`, `assistantPrefix` suffix handling, missing-`[DONE]` → `stream_closed`), `makeCloudCreditsEngine` (OpenAI-native passthrough with same features), `makeMockEngine` (deterministic; heuristic logprobs, prefix stripping), plus legacy `openai-web`, `anthropic-web`, `copilot` engines.
- Runner collects logprobs → emits `logprobs` frame; with `profileId` set emits `logprob_commitment` (from `buildCommitmentFromLogprobs` over the finished output); sets `committed: true` on errors after the first chunk.
- `NodeConfig.attestation()` produced on every hello; `openSealedPrompt` decrypts `sealedPrompt` inside the enclave boundary before execution.
- `PtuSidecarConnector` (outbound only) polls `/v1/internal/ptu/poll` with `{nodeId, utilization, inFlight, maxConcurrent, models}`; executes leases against the in-VPC OpenAI-compatible upstream using the local API key; posts `{leaseId, result|preempted|error}` to `/complete`; aborts in-flight leases when `preempt` is returned or utilization ≥ 0.5. Reports `upstreamStatus`, usage, finishReason, and (if requested) logprobs.

---

## 7. Router (`packages/router`)

### 7.1 Core & gateway

- `TunnelGateway`: hello/ack, node registry, `dispatch` collecting `chunks|usage|done|meta|error|ttftMs|logprobs|commitment`.
- `RouterCore.dispatchTask`: see §3. Additional state: `attestations` map (verified per node), `ptu` lease broker, `toplocAudits` table, tasks V2 columns.
- `pickRoute` options: `requireAttested`, `continuationCapable` (engines cloud/local/ptu/copilot).
- `verifyNodeAttestation` on hello using `config.tee.{rootCert, expectedPcr0/1/2, maxAgeMs}`; attestation rejected/absent → node not confidential-eligible; disconnect clears attestations.
- `recordToplocAudit`, `listAttestations`, `isNodeAttested`, `getNodeAttestation`.

### 7.2 PTU lease broker (`ptu.ts`) — V2.2 two-pool SLA isolation

The lease broker separates PTU supply into two SLA pools:

- **Pool 1 (`pool1`, `spot`)** — volatile spot PTU capacity: async `/v1/batches` jobs and pre-first-byte Tier-2 escalations. Preemptable at any time when the tenant's utilization ≥ threshold; a preempted lease is re-routed to Pool 2 in <5ms (nothing has been committed to the buyer yet, so no retokenization is involved).
- **Pool 2 (`pool2`, `baseload`)** — dedicated baseload capacity for synchronous `/v1/chat/completions` plus overflow. The broker keeps a **≥30% headroom reserve** (`baseloadHeadroomReserve = 0.3`): leases are handed out only while in-flight baseload stays at or below `floor(maxConcurrent × 0.7)`. Pool-2 leases are **never preempted** by utilization; when utilization crosses the threshold the sidecar simply stops pulling new work (`preempt: true`), which only preempts Pool-1 leases.

`submit({... pool: 'pool1' | 'pool2' })` persists `pool`/`sla_class` on the lease row; `stats()` exposes per-pool queued/leased counts. Core pool routing: batch draft + Tier-2 → `pool1`; sync chat draft + Tier-2 → `pool2`; pre-first-byte escalated Tier-2 → `pool1`; post-commit continuation never lands in a preemptable pool.

#### Legacy PTU notes

`submit` → queue row with TTL; `poll` expires stale leases, preempts at util ≥ threshold (default 0.5), hands out oldest queued lease honoring `inFlight < maxConcurrent`; `complete` writes result/preempted/error and resolves waiters; `waitForLeaseResult` supports timeout + abort + re-check race; `stats()`.

### 7.3 Store (`store.ts`)

Additive migration for `tasks` (`route_tier, escalated, draft_model, cascade_confidence, committed, finish_reason, preempted, profile_id`) plus `ptu_leases` and `toploc_audits` tables.

### 7.4 API (`api.ts`)

- `/` and `/dashboard` serve the dashboard HTML.
- `/v1/cascade/stats`, `/v1/toploc/audits`, `/v1/attestations`, `/v1/ptu/leases`, `/v1/internal/ptu/{poll,complete}`.
- `/v1/chat/completions` honors `x-credz-confidential`, emits `upstream_preempted` finish frame when `res.preempted`, includes `credz.{tier, escalated, draft_model}` in non-stream responses.
- `/v1/sessions` accepts `local` and `ptu` providers.

---

## 8. Mock provider (`packages/mock-provider`)

Deterministic upstream stand-ins:
- OpenAI/Anthropic/Copilot web shapes (legacy), cloud-credits endpoints, and `/local/v1/chat/completions` (vLLM stand-in).
- Local endpoint supports `guided_json` (emulates XGrammar by forcing the solved structured answer / schema-conformant JSON), `logprobs`/`top_logprobs` (OpenAI chunk shape), and `continue_final_message` with a trailing assistant message.
- Cloud endpoint supports `response_format`, `logprobs`, and assistant-prefill continuation.

---

## 9. Phase 0 benchmark (`scripts/bench-phase0.ts`)

Runs the real stack (router + PTU sidecar as Tier-1 draft + cloud node as Tier-2 + mock provider) over N canary-derived prompts with JSON Schemas. Measures:
- escalation rate, net cost savings (`computeUnitEconomics`), relative accuracy (`evaluateCanary`), schema pass (JSON.parse + schema), p50/p95/p99 latency, throughput.
Writes a JSON report (default `tmp/phase0-report.json`); exits 2 on NO-GO.

---

## 10. Testing

- `packages/shared/test/*`: hpke, toploc, cascade, economics, canary, wire, crypto.
- `packages/attest/test`: 11 attestation/enclave/receipt tests (chain, rogue cert, PCR, nonce, skew, tamper, HPKE roundtrip).
- `packages/router/test/v2.test.ts`: attestation in hello, cascade accept/escalate, confidential routing (+ no-downgrade), PTU lease/preempt, TOPLOC audit, enclave seal/open.
- `packages/router/test/commit-boundary.test.ts`: pre-first-byte reroute; V2.2 clean abort for closed APIs and reasoning models; token-ID continuation on same-ProfileID `local` nodes (asserts `prompt_token_ids` integer array and no assistant text prefill); `upstream_preempted` + zero charge.
- `packages/router/test/two-pool.test.ts`: two-pool SLA isolation (baseload first, ≥30% headroom, spot-only preemption, per-pool stats).
- `packages/sdk/test/confidential.test.ts`: SDK three-step dual-pin check (`SecurityAttestationMismatchError` at each of COSE → on-chain registry → `HARDCODED_SDK_RELEASE_PCR0`).
- `packages/router/test/receipt.test.ts`: node-signed TEE execution receipt verified against the attested leaf cert; forged receipt fails closed on confidential routes.
- `packages/contracts/test/enclave-registry.test.js` + `staker-bond.test.js`: 48h timelock / immediate revocation; $25 bond + rolling 7-day escrow + TOPLOC-receipt slash.
- Contract suite: `packages/contracts` Hardhat.
- `scripts/smoke.ts`: 25 end-to-end checks.

---

## 10a. Full blueprint (V2.3) — what is wired end-to-end

| Blueprint piece | Implementation |
|---|---|
| **EIP-712 voucher consumption + Merkle settlement on-chain** | `packages/router/src/chain.ts` (`ChainSettlementChain`, viem). `submitSettlement` → `settleVouchers` (stale/non-increasing/over-deposit vouchers skipped) → `slash(wallet, nullifier)` for queued burns → `proposeEpoch(epochId, root, total)` (pulls the settler bond). Challenge-window `finalizeEpoch`; suppliers `claim(epochId, cumulativeEarned, proof)` from `CredzChainClient` (`packages/sdk/src/chain.ts`). |
| **Deployable contracts** | `scripts/deploy.ts` deploys `MockUSDC` + `EnclaveRegistry` (schedule → advance 48h timelock → approve reference PCR0) + `CredzClearinghouse`, mints USDC, funds gas, approves settler bond, writes manifest. `npm run deploy`; devnet auto-deploys to a local Hardhat node. |
| **TOPLOC on-chain slashing** | Failed KL audit (`verifyToplocCommitment` against a real reference) writes a `receipt_hash` (`toplocSlashReceiptHash`) and calls `slashWithToplocReceipt(wallet, receiptHash, divergenceKl, minKl)` — seizes the staker bond + escrowed yield. `tests: packages/router/test/chain-e2e.test.ts` (real Hardhat EVM). |
| **Built-in TOPLOC reference oracle** | `packages/router/src/oracle.ts` (`createToplocOracle`): teacher-forced `score_output` pass on the reference runtime (`config.toplocOracle`), top-k alignment to the Fiat-Shamir checkpoint indices. Honest node KL ≈ 0; divergent commitments exceed 0.05 and are slashed. |
| **Real zkTLS verification** | `packages/notary/src/verify.ts` (`verifyStatementSync`): schema → leaf hash → RFC-6962 inclusion → checkpoint root → EIP-712 signature (sync recovery with `@noble/curves` + viem `hashTypedData`). Called synchronously in `RouterCore.registerSession`; devnet runs `requireZk: true` + `allowUnverifiedSessions: false` with real notarized proofs. |
| **V2-native devnet & seed** | `scripts/dev.ts` + `scripts/seed-helpers.ts`: local EVM, deployed contracts, live settlement chain, attested staker node (Nitro fixtures + execution receipts + pinned PCR0), cloud-credits + local sessions with zkTLS proofs, `ptu` node + live `PtuSidecarConnector`, real TOPLOC audits, on-chain buyer deposit + epoch proposal. No legacy consumer sessions. |
| **Chain APIs + dashboard** | `/v1/chain`, `/v1/chain/epoch/:id`, `/v1/registry/pcr0/:pcr0`, `/v1/admin/chain/{finalize,slash,slash-toploc}`, `v2.chain` in `/v1/dashboard`, dashboard chain card. |

## 10b. V3 additions — fee escrow, PTU engine, extension, proof-of-zk, hardened API

| Piece | Implementation |
|---|---|
| **Immutable 18/82 fee split** | `CredzClearinghouse.PROTOCOL_FEE_BPS = 1800` / `SUPPLIER_POOL_BPS = 8200` (constants). `settleVouchersWithAmounts(vouchers, sigs, cumulativeSpends)` debits the metered cumulative delta per voucher and splits it on-chain: `fee = floor(δ·1800/10000)` → `pendingProtocolFees` (treasury `withdrawProtocolFees`), remainder → supplier pool (`totalSupplierPoolFunded`, claim cap). Supplier Merkle excludes the treasury. `totalLiabilities` includes pending fees + held bonds. |
| **Router settlement accounting** | `SettlementEngine` returns `buyerSpendMicro`, `protocolFeeMicro`, `supplierPoolMicro`, `cumulativeSpends` (persisted on `settlements`: `buyer_spend_micro`, `protocol_fee_micro`, `supplier_pool_micro`, `cumulative_spends_json`); `ChainSettlementChain` exposes `protocolFeeBps`, `pendingProtocolFees`, `totalProtocolFeesAccrued`, `totalProtocolFeesWithdrawn`, `totalSupplierPoolFunded`, `treasury`. |
| **Fee transparency API** | `GET /v1/chain/fees` (off-chain mirror + on-chain escrow views, graceful `on_chain: false`), `GET /v1/chain` gains `protocol_fee_bps`/`supplier_pool_bps`, `GET /v1/dashboard` gains `v2.protocol` + `v2.chain_fees`. |
| **API hardening** | `packages/router/src/api.ts`: optional admin bearer auth (`adminToken` / `CREDZ_ADMIN_TOKEN`, constant-time) on `/v1/admin/*`; security headers on every response; optional per-IP token-bucket rate limiter on mutating routes; EIP-712 `DepositAuth` verification on `/v1/deposit` when `requireSignedDeposits` (default off) or a signature is supplied. |
| **PTU tunnel engine in the node** | `packages/node/src/engines/ptu.ts` (`makePtuEngine`, mode `PTU_SIDECAR`): `{base}{pathPrefix}/chat/completions` where `base = creds.baseUrl ?? opts.baseUrl ?? endpoints.cloud`, `pathPrefix` default `/cloud/v1`, model = `creds.deployment ?? targetModel`; missing key → `EngineError('missing_credentials')`. Registered by the runner when `'ptu'` is enabled (`NodeConfig.ptuBaseUrl`). |
| **Browser seller node** | `packages/extension` (MV3, plain JS): `service-worker.js` owns config + offscreen doc + `chrome.alarms` keep-alive; `offscreen.js` runs `connector.js`'s poll loop; `popup.html/js` configures `local`/`cloud`/`ptu`; `scripts/pack-extension.mjs` builds the zip. Same `/v1/internal/ptu/*` protocol as the VPC sidecar. |
| **Proof-of-zk evidence layer** | `packages/shared/src/zk.ts`: `ZkProofBundle`, `buildZkProofBundle`, `verifyZkProofBundle` (offline structural checks, tier `full`→`none`, `pending[]`), `zkProofTier`, `zkNullifierFor`. Router: `POST /v1/proofs/verify`, `GET /v1/proofs/summary`. See `docs/PROOFS.md`. |
| **Live multi-view dashboard** | `packages/web/public/index.html` rewritten as a 7-view SPA (overview/cascade/supply/audits/settlement/protocol/playground): 3 s `/v1/dashboard` poll, `/v1/toploc/audits`, `/v1/coroners`, `/v1/nullifiers`, `/v1/chain/fees`, `/v1/models`, and a chat playground that uses the loopback-only dev voucher faucet (`POST /v1/dev/voucher`). |
| **Dev-only voucher faucet** | `POST /v1/dev/voucher` in `api.ts`: 404 unless `CREDZ_DEV_FAUCET=1` **and** remote is loopback; signs a voucher for `buyer-demo`. Devnet sets the env var. |

## 11. Known boundaries / future work

- The mock provider stands in for a real vLLM/XGrammar runtime and real frontier APIs; the KL threshold and accuracy gates must be re-measured on real GPUs during the 7-day Phase 0.
- The default TOPLOC oracle targets the local runtime; production operators point `toplocOracle.baseUrl` at their reference vLLM deployment (one deployment pinned per `ProfileID`). Without an oracle only structural/index audit runs.
- `CredzChainClient.claim` is the supplier claim path; on-chain finalization is permissionless after the challenge window (`POST /v1/admin/chain/finalize` is the operator convenience).
- Cloud KMS/HSM for the vault key and production RPC signing/monitoring remain operational hardening (the settlement adapter signs with a local key in devnet).
- The legacy consumer engines remain compiled (and tested via existing unit tests) but are not registered for production sessions; they can be deleted in a cleanup pass.
- The proof-of-zk layer is **composed evidence**, not a succinct zk-SNARK: `verifyZkProofBundle` checks structure and reports tiers + pending network checks; the TEE root pin, oracle KL, notary inclusion and burn table remain layered on top (`docs/PROOFS.md`).
- V3 hardening defaults are opt-in (`requireSignedDeposits` off, `adminToken` unset ⇒ open with warning, `rateLimit` off) so existing dev/test flows keep working; production must enable them (`docs/SETUP.md`).
