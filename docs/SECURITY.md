# credz.ai — Security, Privacy & Compliance Model (V3 / protocol 2.3.0)

This document describes the threat model, the guarantees each mechanism provides, what is *not* guaranteed, and the compliance boundaries of the protocol.

---

## 1. Compliance boundary (read first)

credz.ai trades **only capacity that its owner is authorized to resell**:

- **Enterprise PTU / provisioned throughput** with idle headroom, connected through the pull-only sidecar inside the owner's VPC.
- **Enterprise cloud credits** (AWS Bedrock / Azure OpenAI / Vertex) through a tenant sub-key scoped to `chat.completions`.
- **Open-weight models on GPUs owned or leased by the operator.**

Out of scope and intentionally unsupported:
- Consumer subscription seats (ChatGPT Plus, Claude Pro, GitHub Copilot individual) rented or shared for API resale.
- Browser automation, session-cookie reuse, IDE-header spoofing, telemetry forgery, residential-proxy rotation, or any anti-bot evasion.
- Circumventing rate limits, quotas, bans, or geo-restrictions of a provider.

The legacy V1 consumer-web engines remain in the code tree only because unit tests exercise their error-classification paths; they are not part of V2 supply routing and must not be enabled on production nodes.

`packages/attest`, `packages/router`, `packages/node` implement the controls below; audits and deployment reviews should confirm no production config registers `openai_web`, `anthropic_web`, or `copilot` sessions.

---

## 2. Threat model

| # | Actor & capability | Goal | Mitigation |
|---|---|---|---|
| T1 | Malicious **node** operator | Get paid without running the claimed model (swap to a cheap model, or fabricate output) | (a) Canary honeypots with deterministic exact answers, `similarity`/numeric checks, slash on failure; (b) **TOPLOC** logit-distribution verification on sampled tasks; (c) Tier-1 draft confidence makes cheap-model substitution detectable via KL. |
| T2 | Malicious node | Lie about provider ban / rate-limit to shift blame (fake coroner results) | Provider errors are signed by the **TEE enclave** on the egress path (`ExecutionReceipt`: status + token counts + request/response digests); the enclave terminates TLS inside the attested boundary — no TOCTOU, no node-controlled evidence. |
| T3 | Malicious node | Read buyer prompts (data exfiltration) | `x-credz-confidential`: prompts HPKE-sealed to an ephemeral X25519 key generated in enclave RAM and bound in the attestation `user_data`; only the attested enclave holds the private key. Plaintext prompts are never sent on the tunnel. |
| T4 | Malicious router / relay | Read prompts, tamper with responses | Path is end-to-end encrypted to the enclave; the router only sees HPKE ciphertext and sees attestation documents (public). Response integrity: enclave-signed receipts + per-token logprobs commitment bound to `HMAC_SHA256(taskId, prompt‖Y)`. |
| T5 | Malicious node | Forge attestation / replay old attestation / use a different enclave image | Verification: ES384 COSE_Sign1 over `Sig_structure`, chain to **pinned Nitro root**, leaf validity window, timestamp skew ≤10 min, PCR0 == reproducible build hash (sha384 of image tag in the local simulator), nonce binding (`expectedNonce`), `user_data` == 32-byte HPKE key. Wrong root/rogue cert/PCR/nonce/skew all throw distinct `AttestationError` codes. |
| T6 | Malicious buyer | Underpay / replay vouchers | EIP-712 vouchers with cumulative ceiling + nonce; `verifyVoucherHeader` checks signer, epoch, cumulative spend; ledger debits enforce balance; settlement `claim` capped by `totalConsumed` on-chain. |
| T7 | Malicious minter | Register the same account under two sessions to double-earn | Nullifier = `computeNullifier(provider, providerUserId, salt)`; one nullifier per provider account; burned nullifiers reject re-registration. |
| T8 | Griefing / economic attack | Submit junk work / spam free retries | Quota windows per session, cooldowns, preemption charge $0 only after commit with no continuation route, audit reserve funded from revenue split (2%). |
| T9 | Cascading exposure | Relay operator correlates prompts | Confidential mode sends sealed prompt; unsealed mode (default) has prompt in node memory — customers needing privacy must opt in or use `requireConfidential: true` on the router. |
| T10 | Supply shock | Enterprise revokes PTU or hits local utilization | Sidecar reports `utilization`; ≥0.5 triggers `preempt: true` and lease preemption; router falls back to other capacity or returns `upstream_preempted` ($0). |

---

## 3. Cryptographic primitives

| Purpose | Primitive | Where |
|---|---|---|
| Prompt confidentiality | HPKE Base, RFC 9180: suite `0x0020` (X25519/HKDF-SHA256/ChaCha20-Poly1305), suite `0x0001` (X25519/HKDF-SHA256/AES-128-GCM). `info = HPKE_INFO.prompt(taskId, pcr0)`; `aad = nodeId`. | `packages/shared/src/hpke.ts` |
| Enclave attestation | COSE_Sign1 with ES384 over `Sig_structure`, X.509 P-384 chain, Nitro root pinning, PCR/nonce/user_data bindings. | `packages/attest/src/nitro.ts` |
| Node ↔ enclave identity | Leaf cert SPKI sha384 (`leafSpkiSha384`) recorded in `VerifiedAttestation`. | `attest` |
| TOPLOC commitments | Fiat-Shamir indices `HMAC_SHA256(taskId, prompt‖Y)`; KL over top-k with ε-floor; sha256 commitment hash. | `shared/src/toploc.ts` |
| Execution receipts | ES384 over canonical JSON (sorted keys) of status/tokens/digests/ts/nonce. | `attest/src/receipt.ts` |
| Vouchers | EIP-712 `CredzClearinghouse` domain (chain 8453). | `shared/src/crypto.ts` |
| Session credentials at rest | X25519 + HKDF-SHA256 + AES-256-GCM sealed envelope, AAD = `session:<id>`. | `router/src/vault.ts` |
| Settlement | Merkle tree of cumulative earnings leaves; EIP-712 epoch proposals, bonded challenge window, slashing. | `contracts/CredzClearinghouse.sol`, `router/src/settlement.ts` |
| Transport | TLS (optional in dev) between node and gateway over the mux tunnel; outbound dial by nodes (no inbound ports). | `packages/tunnel`, `router/src/gateway.ts` |

---

## 4. TEE / attestation guarantees (and limits)

### 4.0 V2.2 enclave image registry + SDK three-step dual pin

Enclave image publications are governed by `EnclaveRegistry.sol` (Base L2):

- `scheduleMeasurement(pcr0, metadata)` → **48-hour public timelock** (`TIMELOCK = 48 hours`) before `approveMeasurement(pcr0)` can succeed; anyone can observe the pending change for two days, so a compromised operator key cannot silently whitelist a malicious image.
- `revokeMeasurement(pcr0, reason)` is **immediate** (a compromised image must be denylisted at once).
- `isValidPcr0(bytes)` accepts the 48-byte SHA-384 Nitro PCR0 (length-checked); mappings are keyed by `keccak256(pcr0)` with the raw PCR0 retained in `pcr0Of`.

Before any HPKE sealing, the **Buyer SDK** performs the three-step dual-pin check (`packages/sdk/src/confidential.ts`):

1. **COSE** — the Nitro attestation document's COSE_Sign1 signature verifies to the pinned AWS Nitro root (`verifyNitroAttestation`, ES384, certificate chain, timestamp skew, nonce).
2. **On-chain registry** — the attested PCR0 is approved and not revoked in `EnclaveRegistry` (`isValidPcr0` via read-only `eth_call`).
3. **SDK release pin** — the attested PCR0 is byte-equal to the SDK's compiled-in `HARDCODED_SDK_RELEASE_PCR0`.

Any mismatch throws `SecurityAttestationMismatchError` (with `step` = `cose_verification` | `onchain_registry` | `sdk_release_pin`) and **no HPKE public key / sealed prompt envelope is ever produced**. This means even a registry admin who manages to approve a rogue image after the timelock cannot make an existing SDK release seal prompts to it.

**Guaranteed by software + pinned roots when deployed on real Nitro:**
- The document was signed by a leaf certificate chaining to the pinned root.
- The PCRs equal the reproducible build hash (image integrity).
- `user_data` contains the ephemeral HPKE key the buyer seals to; nonce freshness binds the session to the buyer's challenge.
- The enclave's TLS client terminates the upstream connection: HTTP status and digests are observed inside the boundary.

**Not provided by this codebase alone:**
- Reproducible-build provenance of the enclave image (must be produced by the build pipeline; PCR0 pin is the anchor).
- Protection against a malicious *operator of the enclave host* beyond the TEE's memory isolation and the attestation measurements (side-channel / physical attacks are out of scope).
- Attestation of GPUs used for inference; TOPLOC covers model substitution on the verification axis.
- Production Nitro root certificate distribution and revocation; the dev fixtures in `packages/attest/test/fixtures` are test-only.

**Local simulator (`LocalEnclave`)**: implements the same interface with locally-signed documents using the fixture chain. It is for dev/CI and for tests that assert the verification paths (wrong PCR, rogue chain, stale timestamp, nonce mismatch, tampered payload).

---

## 5. TOPLOC: economic soundness

Audit probability per Tier-1 task defaults to `toplocAuditRate = 0.005` (0.5%). The minimum probability that makes cheating EV-negative is:

```
E[Honest] = R − C_gen
E[Cheat]  = (1 − p)·R − p·S − C_cheat
⇒ p > (C_gen − C_cheat) / (R + S)
```

With `C_gen = $0.0010`, `C_cheat = $0.0001`, `R = $0.0014`, `S = $25`, `p_min ≈ 3.6e-5` (0.0036%) — `p = 0.5%` is ~138× above the floor while costing <0.15% of revenue (prefill is much cheaper than decode). Note the V2.2 algebra: revenue `R` cancels between the two expectations, and the denominator is the **total loss when caught** (`R + S`: forfeited revenue plus the slash). `minAuditProbability`, `cheatExpectedValue`, and the byte tokenizer (`tokenizeToIds`/`detokenizeIds`) in `shared/src/toploc.ts` are unit-tested.

**Enforceability (V2.2).** The bound is only real if `S` is actually collectable. `CredzClearinghouse` makes it so with two mechanisms:

1. **Staker bond** — every supplier posts an upfront **$25 USDC** bond (`postStakerBond`) before accruing yield. `slashWithToplocReceipt(wallet, receiptHash, divergenceKl, minKl)` seizes bond + escrow to the treasury on a TOPLOC divergence receipt (KL above threshold); receipts are replay-protected (`slashReceiptUsed`).
2. **Rolling 7-day yield escrow** — accrued supplier yield sits in `escrowedYieldOf` for **7 days** (`YIELD_ESCROW_WINDOW`) after accrual; each accrual rolls the unlock date forward 7 days. Within that window a TOPLOC divergence slash can seize un-withdrawn yield (`escrowedYieldOf` → treasury) in addition to the bond.

Detection sensitivity: KL divergence < 1e-3 for honest GPU float jitter, > 0.5 for a swapped model (different top token / flatter distribution). The verifier must use the same `ProfileID = SHA256(Weights_Hash ‖ Quantization ‖ vLLM_Version ‖ GPU_Arch)` because logits legitimately differ across quantization/arch; cross-profile comparison is invalid by construction and the commitment carries its `profileId`.

---

## 6. Data handling / privacy

- **Default mode**: prompts are sent in plaintext to the node chosen by the router; the node's engine passes them to the upstream provider. Operators must expose this to buyers.
- **Confidential mode** (`x-credz-confidential: 1` or `requireConfidential: true`): only attested nodes; the router seals the compiled prompt to the enclave HPKE key; the node opens the envelope inside the enclave boundary and calls the upstream from within the enclave's network identity. The router's store keeps task metadata and `response_text` (max 16 KB) for ops — configure retention or disable storage for confidential traffic in production.
- **ZDR**: the enclave path is designed to be paired with upstream zero-data-retention agreements (enterprise PTU); credz does not guarantee provider-side retention by itself.
- **Logprobs/commitments**: contain token text (draft confidence) or token ids/logprobs at 8 sampled positions. Commitment content is stored in `toploc_audits` for auditability (contains token ids and logprobs, not full text unless the profile maps ids).
- **API keys**: PTU enterprise keys never leave the VPC (not sent to the router). Cloud session keys are sealed in the router vault until dispatch. `local`/`mock` sessions store no secrets.

---

## 7. Commit-boundary semantics as a safety property

Streaming responses can fail after bytes have been delivered. The implementation guarantees:

1. **Before commit** (zero buyer-visible bytes): failures are indistinguishable from a normal retry — silent reroute across sessions/nodes, excluded by tried-set.
2. **After commit**:
   - **Default: clean abort.** After commit, a reasoning model (`o1`/`o3`/`deepseek-r1`), a closed API (`cloud`/`openai_web`/`anthropic_web`/`copilot`), or any heterogeneous node emits `finish_reason: "upstream_preempted"` (SSE `event: error` with `{"code":"stream_interrupted","charged_usd":0.0}`), records `preempted=1`, writes **no ledger entries** and charges **$0**. Stitching two independently-generated streams is never attempted (it can corrupt output — BPE drift, reasoning-trace discontinuity — and would be unauditable).
   - **Strict exception: token-ID continuation.** Only open-weight vLLM nodes (`local`) sharing the *exact same* `ProfileID` (tokenizer + weights + engine version + GPU arch) may resume the stream, and only via **raw integer token IDs** (`compiled.promptTokenIds` → upstream `prompt_token_ids`) — never via an assistant text prefill, which would re-tokenize the emitted text and risk BPE drift. The failed node is excluded from the retry; a candidate without the same ProfileID fails closed (clean abort). Reasoning models are never resumed, even on `local` nodes.
   - If no continuation route succeeds, the stream closes with the explicit sentinel **`finish_reason: "upstream_preempted"`**, the task row records `status='preempted'`, `committed=1`, and **no ledger entries are written** — the buyer is charged $0 and standard SDK retry logic resends the request.
   - The router never silently returns a partial answer as `finish_reason: "stop"`.

---

## 8. Operational hardening checklist (production)

- [ ] Pin the **real** AWS Nitro root certificate and a reproducible PCR0 build hash in `RouterConfig.tee`; never ship test fixtures.
- [ ] Disable `allowUnverifiedSessions`; require zkTLS notarized statements for session registration.
- [ ] Require `x-credz-confidential` for regulated customers (or `requireConfidential: true`).
- [ ] Supply a `toplocReference` implementation for the profiles you serve; otherwise only structural audits run.
- [ ] Enable TLS on the gateway (`config.tls`) and terminate HTTP behind TLS (reverse proxy).
- [ ] Move the vault key to KMS/HSM (currently generated/persisted in the store kv in dev).
- [ ] Set `toplocAuditRate` per risk appetite; monitor `/v1/toploc/audits` and `/v1/audit` for failures/slashes.
- [ ] Cap `response_text` retention; scrub confidential responses from the store if required.
- [ ] Monitor PTU connector utilization/preempt counts (`/v1/ptu/leases`).
- [ ] Confirm no `openai_web`/`anthropic_web`/`copilot` sessions exist in production (`GET /v1/sessions`).
- [ ] Run the Phase 0 benchmark on real hardware and record the gate results before launch.
- [ ] **V3:** set `CREDZ_ADMIN_TOKEN` (or pass `adminToken` to `createApiServer`) so `/v1/admin/*` is
      authenticated; without it admin routes are open and a boot warning is logged.
- [ ] **V3:** pass a `rateLimit: { capacity, refillPerSecond }` token bucket to `createApiServer`.
- [ ] **V3:** set `requireSignedDeposits: true` so `POST /v1/deposit` needs an EIP-712 `DepositAuth`
      signature; confirm the dev faucet is off (`CREDZ_DEV_FAUCET` unset) — it 404s outside devnet.
- [ ] **V3:** confirm `GET /v1/chain/fees` shows `on_chain: true` with the expected treasury and
      `withdrawProtocolFees` is reachable only by that treasury.

---

## 8b. V2.3 verification changes (what is now cryptographically enforced)

- **zkTLS proofs are verified, not structurally checked.** `verifyStatementSync` runs at
  `POST /v1/sessions` before any session is registered. It recomputes the statement leaf
  (`sha256(0x00 || canonicalJson(statement))`), folds the RFC-6962 audit path to the checkpoint root,
  and recovers the checkpoint signer from the EIP-712 `CredzNotary` digest (synchronous secp256k1
  recovery via `@noble/curves` + viem `hashTypedData`), pinning the notary address. Tampered
  statements, swapped proofs, wrong chain ids and wrong notary addresses are rejected with HTTP 400.
  The devnet runs `requireZk: true` and `allowUnverifiedSessions: false`; every seeded session carries
  a real notarized proof.
- **TOPLOC audits compare against a real reference pass.** `createToplocOracle` teacher-forces the
  worker's exact output on the reference runtime (`score_output`) and verifies the top-k logprob
  distribution at the Fiat-Shamir checkpoint indices with `computeKlDivergence` (threshold 0.05). An
  honest node measures KL ≈ 0; a node serving a different model measures > 0.5 and is slashed. Failed
  audits persist a deterministic `receipt_hash` bound to (wallet, task, node, KL, reason).
- **Slashing is enforceable on-chain.** `RouterCore.slashOnChainForToploc` calls
  `CredzClearinghouse.slashWithToplocReceipt(wallet, receiptHash, divergenceKl, minKl)` — the contract
  enforces `receiptHash != 0`, single-use receipts, `divergenceKl > minKl`, not-already-slashed, and
  seizes the staker bond + un-withdrawn escrowed yield to the treasury. Nullifier burns map to
  `slash(wallet, nullifier)` via the settlement submission (`slashedWallets`).
- **Settlement is on-chain and voucher-capped.** `ChainSettlementChain` consumes each buyer's EIP-712
  SpendVoucher via `settleVouchers` (the contract enforces strictly increasing nonces, non-decreasing
  cumulative caps, cap ≤ deposit) before `proposeEpoch(epochId, root, total)`; supplier payouts are
  bounded by `totalConsumed` and claimed with Merkle proofs (`claim`). Stale, non-increasing or
  over-deposit vouchers are skipped client-side so one bad voucher cannot brick an epoch.

## 8c. V3 API hardening & fee-transparency guarantees

- **Admin surface is authenticated.** `/v1/admin/*` requires `Authorization: Bearer <token>` or
  `x-credz-admin-token`; the comparison is constant-time (`crypto.timingSafeEqual`). Token = option
  `adminToken` ?? `CREDZ_ADMIN_TOKEN`; unset ⇒ routes stay open with a boot warning (dev/test only).
- **Baseline security headers** on every response: `x-content-type-options: nosniff`,
  `x-frame-options: DENY`, `referrer-policy: no-referrer`, `content-security-policy`, `x-credz-version`.
- **Per-IP rate limiting** (opt-in token bucket) on mutating routes, excluding GET/HEAD/OPTIONS and
  `/v1/internal/*` (PTU sidecar traffic); excess → `429 rate_limit_error rate_limited`.
- **Signed deposits.** `requireSignedDeposits: true` makes `/v1/deposit` verify an EIP-712
  `DepositAuth { buyer, amountMicro, nonce, deadline }` signature over the clearinghouse domain;
  missing/expired/invalid → `401` (`deposit_signature_required|expired|invalid`). A supplied signature
  is always verified so a forged one is never silently ignored.
- **Dev faucet is loopback-only.** `POST /v1/dev/voucher` returns 404 unless `CREDZ_DEV_FAUCET=1`
  **and** the request comes from loopback; it only ever signs for the deterministic `buyer-demo` key.
- **18% fee is immutable.** `PROTOCOL_FEE_BPS = 1800` and `SUPPLIER_POOL_BPS = 8200` are Solidity
  `constant`s — no admin setter exists. Per consumed voucher delta the contract accrues
  `floor(delta * 1800 / 10000)` to `pendingProtocolFees` and funds the supplier pool with the
  remainder (`fee + pool == delta`). Only the treasury can `withdrawProtocolFees`.
- **Transparency endpoints** (`GET /v1/chain/fees`, `/v1/chain`, `/v1/dashboard`) expose the take rate,
  treasury address, accrued/withdrawn fee, and funded supplier pool so the fee cannot be changed or
  hidden covertly (it can only be verified against the on-chain constants).
- **Proof-of-ZK bundles are verified honestly.** `POST /v1/proofs/verify` runs offline structural
  checks and reports a **tier** derived only from evidence actually present (`full` → `none`) plus a
  `pending[]` list of network-dependent checks (TEE root/PCR0, oracle KL, notary inclusion, burn
  table). It is composed evidence, not a succinct zk-SNARK — see `docs/PROOFS.md`.

## 9. Residual risks

- **Model substitution at Tier-1 acceptance time**: an accepted draft's quality depends on the calibrated thresholds; the Phase 0 accuracy gate (≥99% relative) is the guardrail, and TOPLOC sampling bounds substitution EV.
- **Reference implementation trust**: the KL check is only as good as the verifier's reference logits/profiles.
- **Enclave image supply chain**: PCR pinning shifts trust to the build pipeline.
- **Provider ToS evolution**: enterprise PTU/resale terms vary; customers must hold resale rights on the capacity they contribute.
- **Mock provider diverges from real providers** on exact error bodies/tokenization; production rollout must re-validate classification and usage accounting against real endpoints.
