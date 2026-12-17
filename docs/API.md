# credz.ai HTTP API (V3 / protocol 2.3.0)

Base URL in dev: `http://localhost:8787` (see `npm run dev`). All amounts in `micro-USDC` strings unless noted. JSON in/out. OpenAI-compatible routes accept any standard SDK.

## Authentication

Buyers sign an EIP-712 **spend voucher** (`CredzClearinghouse`, version `1`, chain `8453`):

```json
{ "buyer": "0x…", "epochId": "12345", "cumulativeUsdc": "5000000", "nonce": "7" }
```

and send it in the `x-credz-voucher` header as base64url JSON `{message, signature}` (see `encodeVoucherHeader` in `@credz/shared` and `VoucherManager` in `@credz/sdk`).

Optional header:

| Header | Values | Meaning |
|---|---|---|
| `x-credz-confidential` | `1` / `true` | Route only to TEE-attested nodes with the prompt HPKE-sealed to the enclave key. No attested route → `503` (never downgrades to plaintext). |

### Security (V3)

- **Admin routes** (`/v1/admin/*`) require `Authorization: Bearer <token>` or `x-credz-admin-token: <token>`, compared in constant time. The token comes from the `adminToken` option to `createApiServer` or `process.env.CREDZ_ADMIN_TOKEN`. When neither is set the routes stay open (dev/test) and the router logs a warning on boot. Failure: `401` `{ "error": { "type": "authentication_error" } }`.
- **Security headers** on every response: `x-content-type-options: nosniff`, `x-frame-options: DENY`, `referrer-policy: no-referrer`, a `content-security-policy`, and `x-credz-version: 2.3.0`.
- **Rate limiting** — opt-in per-IP token bucket passed as `rateLimit: { capacity, refillPerSecond }`; applies to mutating methods (not GET/HEAD/OPTIONS and not `/v1/internal/*`). Exceeding returns `429` `{ "error": { "type": "rate_limit_error", "code": "rate_limited" } }`.
- **Signed deposits** — with `requireSignedDeposits: true` on `RouterCore`, `POST /v1/deposit` requires an EIP-712 `DepositAuth { buyer, amountMicro, nonce, deadline }` signature (domain `CredzClearinghouse` / version `1` / chain id / clearinghouse address). Errors: `401` `deposit_signature_required`, `deposit_signature_expired`, `deposit_signature_invalid`. A supplied signature is always verified even when not required.
- **Dev faucet** — `POST /v1/dev/voucher` (devnet playground) only answers when `CREDZ_DEV_FAUCET=1` **and** the request is from loopback (`127.0.0.1` / `::1`); otherwise `404`. It signs a spend voucher for the deterministic `buyer-demo` address.

---

## Buyer surface (OpenAI-compatible)

### `POST /v1/chat/completions`

Request body: standard OpenAI chat completion (`model`, `messages`, `stream`, `temperature`, `max_tokens`, `tools`, `response_format`, `stream_options`, …).

- `response_format: {type:"json_schema", json_schema:{name, schema}}` enables XGrammar constrained decoding on Tier-1 drafts and schema validation of the accepted draft.
- Streaming responses use SSE data chunks; a post-commit preemption ends with `finish_reason: "upstream_preempted"` (charge $0; retry the request).

Non-streaming response extras (under `credz`, when a route was used):

```json
"credz": { "engine": "cloud|local|ptu|…", "task_id": "chatcmpl_…", "discount_bps": 7000,
           "tier": "tier1|tier2|direct", "escalated": false, "draft_model": "llama-3.3-70b" }
```

Errors use OpenAI error shape `{error:{message,type,code,param}}`. Notable statuses: `401` invalid voucher, `402` insufficient balance, `404` unknown model, `503` no capacity (or no attested route when confidential).

### `GET /v1/models`

OpenAI list shape.

### `POST /v1/completions`

Legacy prompt→chat shim (`{model, prompt, max_tokens, temperature, stream}`).

### Files & batches

| Method | Path | Notes |
|---|---|---|
| `POST` | `/v1/files` | multipart, JSON or raw body; stores content + metadata. |
| `GET` | `/v1/files` | list files. |
| `GET` | `/v1/files/:id/content` | file body. |
| `POST` | `/v1/batches` | `{input_file_id, endpoint, completion_window, buyer?}` or `x-credz-buyer` header. |
| `GET` | `/v1/batches/:id` | batch status/counters. |
| `POST` | `/v1/batches/:id/cancel` | cancel. |
| `GET` | `/v1/batches/:id/output` | JSONL results file. |
| `GET` | `/v1/batches/:id/error_output` | JSONL errors file. |

---


### `POST /v1/deposit`

Body: `{ "buyer": "0x…", "amount_usdc" | "amount_micro": …, "nonce"?, "deadline"?, "signature"? }`.
With `requireSignedDeposits: true` (or whenever `signature` is supplied) the EIP-712 `DepositAuth`
signature is verified; `deadline` is a unix-ms timestamp and is rejected if in the past.
Response: `{ buyer, deposit_micro, deposit_usdc, spent_usdc }`.

## Buyer accounting

| Method | Path | Description |
|---|---|---|
| `POST` | `/v1/deposit` | `{buyer, amount_micro}` — dev ledger credit (on-chain in production). |
| `GET` | `/v1/me` | `x-credz-buyer` header → balance, spend. |
| `GET` | `/v1/me/usage` | ledger summary for the buyer. |
| `GET` | `/v1/earnings/:wallet` | cumulative earnings + Merkle proofs (minter/staker). |
| `GET` | `/v1/settlements`, `/v1/settlements/:epoch`, `/v1/settlements/:epoch/proof/:wallet` | epoch settlement records + proofs. |

---

## Supply (minter / staker)

### zkTLS session proofs (V2.3)

`POST /v1/sessions` accepts `zk_proof: { statement, proof }` where `statement` is a notarized
`session_registration` statement and `proof` is the notary inclusion proof (RFC-6962 audit path +
EIP-712 signed checkpoint). When the router has a notary pinned (`notary.service`/`notary.address`,
always true in the V2.3 devnet and production), the proof is verified **synchronously** at registration:
statement schema → provider binding → leaf hash → Merkle inclusion → checkpoint root → checkpoint
signature recovers to the pinned notary address. Invalid/tampered proofs are rejected with HTTP 400
(`zkTLS proof rejected: <reason>`); a missing proof is rejected when `requireZk` is set.
For the devnet, `scripts/seed-helpers.ts` generates real notarized proofs for every seeded session.

### `POST /v1/sessions`

Register a capacity session.

```json
{
  "provider": "openai|anthropic|copilot|cloud|local|ptu|mock",
  "minter_wallet": "0x…",
  "credentials": { "sessionToken": "…", "ghuToken": "…", "apiKey": "…", "baseUrl": "…" },
  "models": ["gpt-4o"],
  "plan": "plus",
  "provider_user_id": "usr_…",
  "quota_requests": 200,
  "quota_window_seconds": 3600,
  "min_jitter_ms": 25,
  "zkProof": { "statement": {…}, "proof": {…} }
}
```

Notes:
- `cloud`: credentials `{apiKey, baseUrl}` (tenant sub-key). `local`: credentials `{}` (node runs open weights). `ptu`: credentials `{}` — the API key never leaves the enterprise VPC; the sidecar pulls leases.
- Response: `{sessionId, nullifier, provider, engine, status, quotaRequests, quotaWindowSeconds, minJitterMs, models}`.

Other supply routes: `GET /v1/sessions`, `GET /v1/sessions/:id`, `DELETE /v1/sessions/:id`, `GET /v1/sessions/:id/credentials` (sealed blob), `GET /v1/slots`, `GET /v1/nodes`.

### Node registration (tunnel)

Nodes dial the gateway TCP port and send a `hello` frame on the first mux stream:

```json
{
  "type": "hello", "nodeId": "node_…", "wallet": "0x…", "version": "2.2.0",
  "capabilities": {
    "engines": ["local", "cloud", "ptu", "mock"], "hasWebgpu": false, "vramGb": 0,
    "maxConcurrentStreams": 4, "models": [], "asnType": "datacenter",
    "profiles": ["0x…"], "logprobs": true,
    "attestation": "<base64url CBOR COSE_Sign1>", "attestationNonce": "<base64url 32B>"
  },
  "slots": []
}
```

Attestation documents are verified at hello against the router's pinned root + PCR policy (`config.tee`); only verified nodes are eligible for confidential routing.

### Task stream frames (router → node → router)

- Router → node: `{type:'task', payload: TaskPayload}`.
- Node → router: `chunk {seq, data}`, `logprobs {content:[{token, logprob, top_logprobs?}]}`, `logprob_commitment {v, profileId, outputTokenCount, checkpoints, commitmentHash}`, `usage {inputTokens, outputTokens, model, upstreamModel}`, `meta {…}`, `done {finishReason, ttftMs, totalMs}`, `error {code, message, httpStatus?, providerErrorType?, retryAfterMs?, retryable, committed?}`.

`TaskPayload.compiled` supports `jsonSchema`, `logprobs`, `topLogprobs`, `profileId`, `assistantPrefix`, `continueFinalMessage`, `promptTokenIds` (V2.2 token-ID continuation), and `sealedPrompt {suite, enc, ct, info, aad}`.

`ChunkFrame` may carry `tokenIds: number[]` — the exact integer token ids emitted for that chunk, accumulated by the router for `prompt_token_ids` resumption on same-`ProfileID` local nodes.

---

## PTU pull-only connector protocol

The in-VPC sidecar only makes outbound HTTP calls to the router.

### `POST /v1/internal/ptu/poll`

```json
{ "nodeId": "node_…", "utilization": 0.12, "inFlight": 1, "maxConcurrent": 4, "models": ["llama-3.3-70b"] }
```

Response:

```json
{ "lease": { "leaseId": "lease_…", "model": "llama-3.3-70b", "pool": "pool2", "slaClass": "baseload",
             "prompt": { "messages": […], "temperature": 0, "json_schema": {…}, "logprobs": true, "top_logprobs": 8 } },
  "preempt": false, "pollAfterMs": 0 }
```

- **V2.2 two-pool SLA isolation**: `pool: "pool1"` = spot (async batches + pre-first-byte Tier-2 escalations, preemptable); `pool: "pool2"` = baseload (sync `/v1/chat/completions` + overflow, protected by a ≥30% headroom reserve, never preempted). Baseload is always handed out before spot.
- `utilization >= 0.5` → `lease: null, preempt: true`, **Pool-1 spot leases only** become `preempted` (router fails over / re-routes to Pool 2 in <5ms); Pool-2 baseload leases stay `leased`.
- `inFlight >= maxConcurrent` → no lease, `pollAfterMs: 500`.
- No queued work → `lease: null`, `pollAfterMs: 250`.
- Legacy sidecars that omit `pool` default to `pool2` (baseload).

### `POST /v1/internal/ptu/complete`

```json
{ "leaseId": "lease_…",
  "result": { "text": "…", "usage": {"inputTokens": 12, "outputTokens": 40}, "finishReason": "stop", "upstreamStatus": 200,
              "logprobs": [{"token":"{", "logprob": -0.01, "top_logprobs":[…]}] } }
```

or `{ "leaseId": "…", "preempted": true, "error": "local_utilization_threshold" }` or `{ "leaseId": "…", "error": "…" }`.

### `GET /v1/ptu/leases`

Diagnostics: `{queued, leased, completed, preempted, connectors:[{connectorId, nodeId, utilization, lastPollAt, inFlight, maxConcurrent, models}], pools:{pool1Queued, pool1Leased, pool2Queued, pool2Leased}}`.

---

## Commit-boundary semantics (V2.2)

- Pre-first-byte failure: invisible reroute to another healthy node.
- Post-commit failure: **clean abort** — SSE closes with `finish_reason: "upstream_preempted"` and `event: error` `{"type":"error","error":{"code":"stream_interrupted","charged_usd":0.0}}`; the buyer keeps the partial text and is charged $0 (no ledger entries).
- Strict exception: raw token-ID continuation (`prompt_token_ids`) between `local` open-weight vLLM nodes sharing the exact same `ProfileID`. Reasoning models (`o1`/`o3`/`deepseek-r1`), closed APIs, and heterogeneous nodes always clean-abort.

## V2.2 supply/security additions

- `registerSession` refuses legacy consumer providers (`openai`, `anthropic`, `copilot`) unless `allowLegacyConsumerEngines` is set (dev/tests only).
- SDK `verifyEnclaveDualPin` / `sealPromptToVerifiedEnclave`: COSE → on-chain `EnclaveRegistry.isValidPcr0` → `HARDCODED_SDK_RELEASE_PCR0`; mismatch throws `SecurityAttestationMismatchError(step)` and never yields an HPKE envelope.
- Contracts: `EnclaveRegistry` (48h `TIMELOCK`, immediate revoke, `isValidPcr0(bytes48)` via `bytes` length check); `CredzClearinghouse` V2.2 `STAKER_BOND` (25 USDC), `YIELD_ESCROW_WINDOW` (7 days), `postStakerBond`, `withdrawStakerBond`, `accrueEscrowedYield`, `withdrawEscrowedYield`, `slashWithToplocReceipt`.
- Bench: `--calibrate` emits `tmp/phase0-calibration.json` (chosen τ_global/τ_margin, Pareto top list, 1,000-prompt holdout validation, GO/NO-GO).

## Verification & observability

### `GET /v1/cascade/stats`

```json
{ "counts": { "tier1": 850, "tier2": 150, "direct": 0 }, "escalationRate": 0.15,
  "preemptedTasks": 2, "cascadeEnabled": true,
  "thresholds": { "tauGlobal": -0.22, "tauMargin": 0.35, "toplocAuditRate": 0.005 } }
  (starting defaults; the V2.2 `--calibrate` bench mode replaces them with `calibrateCascadeThresholds` output)
```

### `GET /v1/toploc/audits?limit=50`

Each row includes `receipt_hash` — the deterministic keccak256 divergence receipt binding a failed
audit to a wallet/task (`toplocSlashReceiptHash`) and used by the on-chain `slashWithToplocReceipt`.
With a reference oracle configured (`toplocOracle`, wired in the V2.3 devnet), `max_kl` is the REAL
measured KL divergence of the worker's commitment against the reference runtime; without one the
audit is structural-only (`reason: structure_ok_no_reference`).

`{object, data:[{id, task_id, node_id, profile_id, sampled, passed, max_kl, reason, created_at}], stats:{total, passed, failed}}`.

### `GET /v1/attestations`

`{object, data:[{nodeId, moduleId, pcrs, hpkeKeySha384, timestampMs, leafSpkiSha384}]}`.

### `GET /v1/dashboard`

Aggregate for the UI: `epoch_id`, `stats`, `economy`, `nodes`, `sessions`, `recent_tasks`, `recent_canaries`, `settlements`, `ledger`, plus:

- `v2.cascade` — counts, escalationRate, enabled, thresholds
- `v2.toploc` — total, passed, failed, max_kl
- `v2.attestations`
- `v2.ptu` — queue stats + connectors
- `v2.code` — version

### `GET /v1/health`, `GET /v1/stats`

`health` → `{ok:true, service:'credz-router', version:'2.2.0', time}`. `stats` includes session/node counts, settlement/economics, quotas.

### Transparency

| Path | Description |
|---|---|
| `GET /v1/canaries` | injected canary records (+ evaluate history). |
| `GET /v1/coroners` | probe records for account-level failures. |
| `GET /v1/ledger` | recent ledger lines. |
| `GET /v1/audit` | audit log events (session/task/attestation/slash/toploc). |
| `GET /v1/nullifiers` | nullifier registry for registered sessions. |

### Admin

| Method | Path | Body |
|---|---|---|
| `POST` | `/v1/admin/sessions/:id/status` | `{status, until?}` |
| `POST` | `/v1/admin/settlement/run` | `{epoch_id?}` |
| `POST` | `/v1/admin/canary/run` | `{model?, category?, seed?}` |
| `POST` | `/v1/admin/quota/reset` | — |
| `POST` | `/v1/admin/coroner/probe` | `{session_id, node_id, task_id?, reason?}` |
| `POST` | `/v1/admin/nullifiers/burn` | `{nullifier, reason?}` |
| `POST` | `/v1/admin/chain/finalize` | `{epoch_id?}` — finalize a proposed epoch after the challenge window. |
| `POST` | `/v1/admin/chain/slash` | `{wallet, nullifier?}` — owner `slash(wallet, nullifier)`. |
| `POST` | `/v1/admin/chain/slash-toploc` | `{wallet, receipt_hash, divergence_kl, min_kl?}` — seize a staker bond on a TOPLOC divergence receipt. |

### V3: protocol fee transparency

| Method | Path | Description |
|---|---|---|
| `GET` | `/v1/chain/fees` | The immutable 18/82 split and live escrow. Returns `{ fee_bps, supplier_pool_bps, offchain: { protocol_fee_earnings_micro, buyer_spend_micro }, on_chain, pending_protocol_fees_micro?, total_protocol_fees_accrued_micro?, total_protocol_fees_withdrawn_micro?, total_supplier_pool_funded_micro?, treasury?, onchain_fee_bps?, error? }`. When no settlement chain is wired (or the call fails) `on_chain` is `false` and the on-chain fields are omitted (or `error` is set). |
| `GET` | `/v1/chain` | Now also includes `protocol_fee_bps: 1800` and `supplier_pool_bps: 8200`. |
| `GET` | `/v1/dashboard` | Now includes `v2.protocol: { fee_bps, supplier_pool_bps, fee_model, split_bps: { minter, staker, audit, treasury } }` and `v2.chain_fees: { available }`. |

`GET /v1/settlements/:epoch` and `POST /v1/admin/settlement/run` expose the per-epoch fee accounting:
`buyer_spend_micro`, `protocol_fee_micro`, `supplier_pool_micro`, `cumulative_spends`.

### V3: proof-of-zk bundle verification

#### `POST /v1/proofs/verify`

Body: `{ "bundle": ZkProofBundle }` (or the bundle at the top level). A `ZkProofBundle` is
`{ v: 1, bundleId, taskId, nodeId, wallet, model, promptHash, outputHash, tee?, receipt?, toploc?, transcript?, nullifier?, issuedAtMs }`
(see `docs/PROOFS.md`). The router runs offline structural verification and returns:

```json
{
  "object": "zk_proof_verification",
  "bundle_id": "0x…",
  "task_id": "tsk_…",
  "verified": true,
  "tier": "tee",
  "checked": { "tee": true, "receipt": false, "toploc": false, "transcript": false, "nullifier": true },
  "pending": ["verify TEE attestation root chain + PCR0 pin + nonce binding …"],
  "errors": []
}
```

- `verified` is the **structural** result only; `pending[]` lists the network-dependent checks still owed.
- A tampered bundle returns HTTP `200` with `verified: false` and a non-empty `errors[]`.
- A body without `bundleId`/`taskId` returns `400` `invalid_bundle`.
- `tier` ∈ `full | tee+toploc | tee | toploc | receipt | none`, computed from which evidences are present.

#### `GET /v1/proofs/summary`

Returns `{ object: "zk_proof_summary", components: {…}, evidence_tiers: {…}, observed: { commitments, sampled, verified, tiers }, verify_endpoint, honest_note }`.
`observed` is derived from the `toploc_audits` table.

### On-chain settlement status (V2.3)

| Method | Path | Description |
|---|---|---|
| `GET` | `/v1/chain` | Settlement chain config: chain id, clearinghouse + registry addresses, current epoch, on-chain epoch view (root/status/proposer), latest local + on-chain settlement tx. |
| `GET` | `/v1/chain/epoch/:epochId` | Local settlement record + on-chain `epochOf(epochId)` (root, total, proposedAt, status 0/1/2/3). |
| `GET` | `/v1/chain/stake/:wallet` | Staker bond + slash status: on-chain `stakerBondOf` (micro-USDC), `slashed`, and local node slash/trust state. |
| `GET` | `/v1/registry/pcr0/:pcr0` | Whether a 48-byte enclave PCR0 is approved in `EnclaveRegistry` and pinned by the router. |

`POST /v1/admin/settlement/run` now submits to the live chain when a settlement chain is configured:
`settleVouchers` (buyer EIP-712 vouchers, stale/non-increasing/over-deposit vouchers skipped) →
`slash(wallet, nullifier)` for queued burns → `proposeEpoch(epochId, merkleRoot, total)`; the response
carries `submitted_on_chain` and the propose tx hash. Suppliers claim with
`CredzChainClient.claim(epochId, cumulativeEarned, proof)` (`@credz/sdk`) using the proof served by
`GET /v1/settlements/:epoch/proof/:wallet`.

### Dashboard (`GET /v1/dashboard`)

Adds `v2.chain`: `{ configured, on_chain, chain_id, clearinghouse, enclave_registry, verified_contract, latest_onchain_settlement }`, `v2.protocol` (18/82 split + `split_bps`), and `v2.chain_fees: { available }`.

---

## Notary service (`packages/notary`)

| Method | Path | Description |
|---|---|---|
| `POST` | `/v1/notarize` | append a statement, returns receipt/checkpoint. |
| `GET` | `/v1/checkpoint?seq=` | signed checkpoint (size, root, signature). |
| `GET` | `/v1/statement/:idx` | statement + inclusion proof. |
| `GET` | `/v1/health` | liveness. |

---

## Mock provider (dev/test only)

`POST /admin/accounts {provider}` → `{account:{id, sessionToken, …}}`; `POST /admin/accounts/:id/{exhaust-window,deactivate,reactivate,revoke-tokens,reset-window}`; `GET /admin/health|stats`; `POST /admin/reset`.

Upstream stand-ins: OpenAI/Anthropic/Copilot/cloud endpoints plus `POST /local/v1/chat/completions` (vLLM shape: `guided_json`, `logprobs`, `top_logprobs`, `continue_final_message`, `prompt_token_ids`, and `score_output` — teacher-forced logprob scoring of an exact output string, used by the TOPLOC reference oracle).

---

## Example: confidential, schema-constrained request

```bash
curl -sS http://localhost:8787/v1/chat/completions \
  -H 'content-type: application/json' \
  -H "x-credz-voucher: $VOUCHER" \
  -H 'x-credz-confidential: 1' \
  -d '{
    "model": "gpt-4o",
    "stream": false,
    "messages": [{"role":"user","content":"Compute the following expression step by step: (5 * 3 + 7) * 2"}],
    "response_format": {"type":"json_schema","json_schema":{"name":"answer","schema":{"type":"object","properties":{"answer":{"type":"integer"}},"required":["answer"]}}}
  }'
```

Returns `choices[0].message.content` = `{"answer":44}` with `credz.tier` indicating `tier1` (draft accepted) or `tier2` (escalated).
