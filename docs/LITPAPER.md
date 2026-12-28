# credz.ai — Litepaper

**A clearinghouse for AI compute liquidity.**

Version 3.0 · Protocol version 2.3.0 · Base L2 settlement (USDC, 6 decimals)

---

## Abstract

Frontier model APIs are expensive because they are priced for guaranteed
capacity. A large fraction of that capacity is idle — enterprise Provisioned
Throughput Units (PTU) with unused headroom, cloud-credit quotas that expire
unspent, and open-weight GPUs that sit at low utilization between jobs.

credz.ai turns that idle, **authorized** capacity into an OpenAI-compatible
endpoint at a steep discount (default 70% off frontier list). It does this with
three mechanisms that reinforce each other:

1. **A draft-and-verify cascade.** A cheap draft model (open-weight, on owned or
   PTU capacity) answers first; a confidence gate on its log-probability
   distribution decides whether to accept or escalate to the frontier model.
   Because the gate is conservative, the buyer keeps frontier accuracy while
   most traffic never touches frontier pricing.
2. **Verifiable execution.** Untrusted workers cannot cheaply fake work: TEE
   attestation (AWS Nitro / Intel TDX) measures the execution image, enclave-signed
   execution receipts bind status and token counts inside that boundary,
   TOPLOC logit-distribution commitments make model substitution detectable, and
   zkTLS-notarized session transcripts prove the capacity was authorized.
   Micro-tasks and canaries keep the verification overhead low; slashing makes
   cheating EV-negative.
3. **On-chain settlement.** Buyers escrow USDC in a clearinghouse contract and
   pay per request against EIP-712 spend vouchers. Every consumed delta is split
   on-chain: an immutable 18% protocol fee accrues to the treasury escrow and
   the remaining 82% funds a supplier Merkle claim pool. Suppliers claim their
   cumulative earnings with a proof; a bonded optimistic challenge window
   protects each epoch root.

The result is a market where a buyer gets a real OpenAI-compatible API at a
discount, a supplier earns yield on capacity it already owns, and the protocol
takes a transparent, immutable fee on settled volume — with no consumer-web
scraping, no shared-account renting, and no anti-bot evasion anywhere in the
system.

---

## 1. The problem

| Problem | Why it exists |
|---|---|
| **Idle authorized capacity** | Enterprise PTU contracts are provisioned for peak load; off-peak headroom is paid for and unused. Cloud credits expire. Owned GPUs idle. |
| **Discount resale is unverifiable** | A reseller can claim a task ran on a frontier model while running a cheap one. Without evidence, buyers cannot trust a discount endpoint. |
| **Proxy translation breaks fidelity** | Virtual-API shims lose tool calls, JSON schemas and context windows. |
| **Failures corrupt streams** | Mid-stream preemption either double-charges or emits truncated output. |
| **Consumer resale is non-compliant** | Renting consumer subscriptions via browser automation and cookie reuse violates provider terms, breaks anti-bot systems, and cannot be attested. |

credz.ai addresses the first four with a verifiable clearinghouse and excludes
the fifth by construction: only capacity the supplier is authorized to resell is
routable.

---

## 2. Actors

| Actor | Role | Trust assumption |
|---|---|---|
| **Buyer** | Deposits USDC, signs spend vouchers, calls `/v1/chat/completions` | Dishonest buyers can only overspend up to their signed cap and deposit. |
| **Minter** | Registers a capacity session (provider account, quota) with a zkTLS registration proof | Minter must prove the session is live and not a burned Sybil (nullifier). |
| **Staker node** | Runs engines (local vLLM, cloud-credits passthrough, PTU), executes tasks, produces outputs + TOPLOC commitments | Untrusted for correctness; bonded 25 USDC + 7-day yield escrow; slashable on a verified divergence. |
| **Router** | OpenAI-compatible API, dispatch, cascade, metering, audits, settlement submitter | Semi-trusted: cannot forge vouchers or move funds (contract-enforced); all accounting is published. |
| **Notary** | Append-only transparency log of zkTLS session statements | Provides inclusion proofs; key pinning anchors trust. |
| **Clearinghouse** | On-chain escrow, voucher consumption, 18/82 split, bonded epoch proposals, claims, slashing | Fully trusted for the rules it encodes; immutable fee constant; `onlyOwner` limited to treasury/settler/window config. |
| **Audit authority** | Slashes wallets/nullifiers, approves enclave measurements | Multi-sig in production; timelocked on the enclave registry. |

---

## 3. Supply: authorized capacity only

credz.ai routes **three and only three** capacity types:

| Type | What it is | How it connects | Where the credential lives |
|---|---|---|---|
| `local` | Open-weight model (vLLM / Ollama / llama.cpp) on GPU the operator owns or leases | Direct endpoint | none (local) |
| `cloud` | Enterprise cloud credits (Bedrock / Azure OpenAI / Vertex) scoped to `chat.completions` | OpenAI-native passthrough | sub-key, sealed at rest |
| `ptu` | Enterprise Provisioned Throughput Units with idle headroom | **Pull-only** connector inside the owner's VPC | stays in the VPC |

### 3.1 The PTU pull-only connector

The enterprise sidecar never accepts inbound connections. It long-polls the
router:

```
POST /v1/internal/ptu/poll      { nodeId, utilization, inFlight, maxConcurrent, models }
   → { lease, preempt, pollAfterMs }
POST /v1/internal/ptu/complete  { leaseId, result | preempted | error }
```

The router's `PtuLeaseBroker` queues leases with two pools: **Pool 1 spot**
(batches and pre-first-byte Tier-2 escalations; preemptable) and **Pool 2
baseload** (synchronous chat; ≥ 30% headroom reserve; never preempted). When a
connector reports utilization above the threshold (0.5 default) the broker
answers `preempt: true` and flips in-flight leases to preempted; the router then
falls back per the commit-boundary rules (§6).

The same protocol drives the **browser extension** (`packages/extension`, MV3):
an offscreen document holds the poll loop while the service worker keeps it
alive. The extension attaches only local open-weight endpoints, tenant-scoped
cloud credits, or enterprise PTU — never consumer web UIs.

### 3.2 Session registration and the Sybil nullifier

A session registers with provider, quota profile, models, sealed credentials and
— in production posture — a zkTLS notarized statement proving the account is
live and paid. The account is bound to a **nullifier**:

```
nullifier = keccak256( abi.encode( provider, providerUserId, salt ) )
```

One session per provider account; a burned nullifier (slashed for cheating)
cannot be re-registered. The notary's append-only log makes the registration
statement auditable offline (`verifyStatementSync`: schema → leaf hash → RFC-6962
inclusion → checkpoint root → EIP-712 checkpoint signature).

---

## 4. Demand: OpenAI-compatible with metered vouchers

Buyers point any OpenAI-compatible client at `base_url = https://…/v1`. On top
of the standard surface (chat, completions, files, batches, models) the router
adds protocol routes: deposit, balance, usage, earnings, settlements, chain
state, proof verification.

### 4.1 Payment: deposits and EIP-712 spend vouchers

1. Deposit USDC into `CredzClearinghouse` (on-chain) — the router mirrors the
   balance (and can require an EIP-712 `DepositAuth` signature in production).
2. Sign a **SpendVoucher**: `{ buyer, epochId, cumulativeUsdc, nonce }`, sent as
   the `x-credz-voucher` header (base64url envelope).
3. The voucher is a **monotone ceiling** — authorization to charge up to the
   signed cumulative amount, never a charge by itself. The router meters the
   actual metered cumulative spend; the on-chain settler consumes only
   `min(signed cap, metered cumulative)` per voucher, skipping stale
   (older than 7 days), non-increasing, or over-deposit vouchers.

The signed cap bounds risk: a compromised router can never charge more than the
buyer signed.

### 4.2 Pricing

Buyer price = frontier list price × (1 − discount), default discount
`DEFAULT_BUYER_DISCOUNT_BPS = 7000` (70% off → pay 30%). List prices are in
`packages/shared/src/models.ts`. Local open-weight models are listed at $0.

### 4.3 The 70% discount is funded by the cascade, not by subsidy

The discount is payable because most requests are answered by a draft model on
cheap capacity. The reference unit-economics table per $100 of frontier
retail-equivalent:

| Line | $ |
|---|---|
| Buyer retail-equivalent | 100.00 |
| Buyer charge (70% off) | 30.00 |
| Tier-1 compute (draft on all traffic) | 14.00 |
| Tier-2 escalated premium (15% share at 1/6 retail) | 2.50 |
| Retries / preemptions | 0.15 |
| Verification (TOPLOC + canary) | 0.25 |
| TEE sidecar + L2 gas | 0.60 |
| **Total cost** | **17.50** |
| **Net margin** | **12.50 (41.6% of charge)** |

Net cost savings vs retail: **82.5%**.

---

## 5. The draft-and-verify cascade

For models with a configured cheap draft (`DEFAULT_CASCADE_TIERS`: gpt-4o ←
llama-3.3-70b, claude-3-5-sonnet ← qwen-2.5-coder, o3-mini ← deepseek-r1,
gpt-4o-mini ← llama-3.3-70b), the router:

1. Runs the **draft** on Tier-1 capacity (local / PTU) with `guided_json` and
   `logprobs: true`.
2. Computes over non-structural ("semantic") tokens:
   - `meanLogprob = mean(logprob_i)`
   - `minMargin = min(p₁(i) − p₂(i))`
3. **Accepts** iff the schema validates and
   `meanLogprob ≥ τ_global` **and** `minMargin ≥ τ_margin`
   (defaults `τ_global = −0.22`, `τ_margin = 0.35`), else **escalates** to the
   buyer's frontier model with normal billing.

The thresholds are not guesses: `calibrateCascadeThresholds` grid-searches
`τ_global × τ_margin` to hold relative accuracy ≥ 99% at minimum cost, then
validates on 1,000 holdout prompts (Phase-0 benchmark gates: escalation ≤ 18%,
net savings ≥ 72%, relative accuracy ≥ 99%, 100% schema pass, p95 overhead
≤ +450 ms).

Because the decision depends on the draft's own logits, a draft cannot "guess
lucky": low-confidence answers always escalate.

---

## 6. Execution, failover and the commit boundary

Tasks flow from the router over an outbound-dialed multiplexed tunnel (nodes sit
behind NAT; the router never dials in).

Streaming has a **commit point**: the moment the first content delta is
forwarded to the buyer.

- **Before commit** (`commitSeen = false`): any failure (preemption, upstream
  error) reroutes silently to another node/session — invisible to the buyer.
- **After commit**: the default is a **clean abort** — the stream closes with
  `finish_reason: "upstream_preempted"`, task `status = 'preempted'`, and **$0
  charged** (no ledger entries). The SDK retries the whole request.
- **Strict exception — token-ID continuation**: only open-weight vLLM nodes
  sharing the exact same `ProfileID` may resume from raw integer token IDs
  (`prompt_token_ids`) so the final text is `detokenize(prefix_ids ‖ suffix_ids)`
  with no BPE boundary drift. Reasoning models and heterogeneous profiles are
  never resumed.

Health of upstream sessions is watched by **canaries**: a canary prompt with a
known answer (arithmetic, structured extraction, record sorting, filtering,
string transform) is dispatched periodically; a failing canary triggers a
**coroner probe** — a live check that decides whether the upstream is dead
(retire gracefully) or alive-but-cheating (slash). Coroner heuristics are
replaced by TEE receipts in the V2 posture: the enclave reports the real HTTP
status.

---

## 7. Verifiability

### 7.1 TEE attestation

Nodes with an enclave sidecar include a base64url COSE_Sign1 (ES384) attestation
in `hello`. The router verifies the signature, the certificate chain to a pinned
root, leaf validity, timestamp skew (10 min), PCR0/1/2 (PCR0 == sha384 of the
reproducible image build), and extracts the X25519 HPKE public key from
`user_data`. The `EnclaveRegistry` contract pins approved PCR0s behind a 48h
public timelock with immediate revocation.

### 7.2 Confidential routing (HPKE)

A buyer sets `x-credz-confidential: 1`. The router seals the compiled prompt
with HPKE (RFC 9180, X25519 + HKDF-SHA256 + ChaCha20-Poly1305) to the node's
ephemeral enclave key, bound to `(taskId, nodeId)` as AAD, and routes only to an
attested node. If none is available the request fails `503` rather than
downgrading to plaintext. The enclave opens the sealed prompt inside the
attested boundary and signs an **execution receipt** — HTTP status, token counts,
request/response digests — with its leaf key, closing the TOCTOU gap between
attestation and execution.

### 7.3 TOPLOC — logit-distribution verification

A worker's commitment contains top-k (tokenId, logprob) at 8 **Fiat-Shamir**
checkpoint indices derived from `HMAC_SHA256(profileId, taskId‖prompt‖output)`.
The worker cannot know the audit positions until generation is complete. The
router samples commitments at `toplocAuditRate` (default 0.5%), re-runs a
prefill-only reference pass on the same `ProfileID`
(`sha256(Weights_Hash‖Quantization‖vLLM_Version‖GPU_Arch)`), and computes the KL
divergence per checkpoint:

- honest floating-point jitter → KL < 1e-3
- swapped / heavily quantized model → KL > 0.5
- threshold: `maxKlDivergence = 0.05`

A failed audit writes a deterministic divergence receipt hash; the audit
authority calls `slashWithToplocReceipt(wallet, receiptHash, divergenceKl, minKl)`
which seizes the staker bond and escrowed yield.

**Audit probability.** With legit cost `c_gen`, cheat cost `c_cheat`, reward `r`
and slash `s`, cheating is EV-negative when

```
p > (c_gen − c_cheat) / (r + s)
```

With realistic costs and a $25 slash the floor is ≈ 0.0036%, below the 0.5%
default — the scheme is self-enforcing without auditing every request.

### 7.4 zkTLS notary

Session registration and quota challenges carry a notarized TLS transcript
statement. The notary logs statements in an append-only Merkle transparency log
and signs checkpoints with EIP-712. Anyone can verify a statement offline
(`verifyStatementSync`) without trusting the server that served it.

### 7.5 Proof-of-ZK bundles — the composed evidence layer

No single signature proves end-to-end "this node ran this model on this prompt
and got this output on authorized capacity". credz.ai therefore composes five
independently verifiable evidences into one `ZkProofBundle`:

1. **TEE attestation** — measured enclave image
2. **Execution receipt** — enclave-signed status/token/digest
3. **TOPLOC commitment** — logit-distribution proof
4. **zkTLS transcript** — notarized capacity authorization
5. **Sybil nullifier** — fresh, non-burned account

The bundle binds them with `promptHash`, `outputHash` and a canonical
`bundleId = keccak256(canonicalJson(bundle))`. `verifyZkProofBundle` performs
the offline structural checks and reports:

- **tier** — `full` (TEE+TOPLOC+receipt/transcript), `tee+toploc`, `tee`,
  `toploc`, `receipt`, or `none`, computed from what is actually present;
- **pending[]** — the network-dependent checks still owed (TEE root/PCR0 pin,
  oracle KL, notary inclusion, burn table).

It is a composed-evidence proof, not a succinct zk-SNARK; the verifier reports
the strongest tier it can back and never claims more. The bundle is exposed at
`POST /v1/proofs/verify`; `GET /v1/proofs/summary` describes the layer.

---

## 8. Settlement

### 8.1 Epoch lifecycle

Each epoch is one day (`EPOCH_SECONDS = 86_400`).

1. **Consume vouchers** — `settleVouchersWithAmounts(vouchers, sigs, cumulativeSpends)`
   debits each buyer's deposit by the metered delta, splits each delta on-chain:
   `fee = floor(δ · 1800 / 10000)` to the treasury escrow, `δ − fee` to the
   supplier pool.
2. **Propose** — `proposeEpoch(epochId, merkleRoot, totalAmount)` posts the
   supplier-payable Merkle root (supplier leaves only; treasury excluded) and
   pulls the settler bond.
3. **Challenge window** — optimistic; `challengeEpoch` voids a pending proposal
   and forfeits the bond to the treasury.
4. **Finalize** — `finalizeEpoch` after the window refunds the bond.
5. **Claim** — suppliers call `claim(epochId, cumulativeEarned, proof)`; the
   payout delta is capped by `totalSupplierPoolFunded` (the 82% pool).
6. **Withdraw fee** — the treasury calls `withdrawProtocolFees(amount)` for the
   accrued 18%; the fee rate is an immutable constant, so no admin can change
   the take rate.

Supplier leaves are `keccak256(abi.encode(wallet, cumulativeEarned))` in a
sorted-pair Merkle tree; each claim is a cumulative (not per-epoch) delta so
claims are idempotent-safe and monotone.

### 8.2 Ledger split (off-chain accounting)

Every micro-USDC a buyer pays is recorded in a double-entry ledger with an exact
split (`REVENUE_SPLIT_BPS`):

```
minter 5000  | staker 3000  | audit 200  | treasury 1800 (== PROTOCOL_FEE_BPS, remainder)
```

The treasury's 18% is the same take rate the contract enforces on-chain, so the
off-chain ledger and the on-chain escrow reconcile.

### 8.3 Slashing

- `slash(wallet, nullifier)` — burns a Sybil nullifier and seizes funds.
- `slashWithToplocReceipt(wallet, receiptHash, divergenceKl, minKl)` — requires
  `divergenceKl > minKl` (scaled ×1e6), a non-zero receipt hash, and is
  single-use. Seizes the staker bond (25 USDC) and rolling 7-day yield escrow.
- `totalLiabilities = deposits + unpaidSupplierPool + pendingProtocolFees + heldBonds + stakerBonds + escrowedYield`
  — the solvency invariant the contract maintains.

### 8.4 SDK

`@credz/sdk` ships a buyer client (`CredzClient` with voucher manager,
confidential three-step dual-pin check, settlement helpers) and a chain client
(`CredzChainClient`) covering deposit, withdraw, staker bond, claim, finalize,
challenge window, protocol-fee views and `withdrawProtocolFees`.

---

## 9. Governance and parameters

| Parameter | Value | Mutable? |
|---|---|---|
| `PROTOCOL_FEE_BPS` | 1800 (18%) | **No** — immutable contract constant |
| `SUPPLIER_POOL_BPS` | 8200 (82%) | No |
| `REVENUE_SPLIT_BPS` | 50/30/2/18 | Code constant |
| `DEFAULT_BUYER_DISCOUNT_BPS` | 7000 (70% off) | Router config |
| `STAKER_BOND` | 25 USDC | Contract constant |
| `YIELD_ESCROW_WINDOW` | 7 days | Contract constant |
| `MAX_VOUCHER_AGE` | 7 days | Contract constant |
| `challengeWindow` | 60 s devnet / configurable | `onlyOwner` |
| `treasury` / `settler` / `settlerBond` | config | `onlyOwner` |
| Cascade τ_global / τ_margin | −0.22 / 0.35 | Router config; calibrated in Phase 0 |
| TOPLOC audit rate | 0.5% (devnet 50%) | Router config |
| TOPLOC `maxKlDivergence` | 0.05 | Shared constant |

---

## 10. What is guaranteed — and what is not

**Guaranteed by code and tests**

- Voucher-authenticated metering with a signed cumulative cap; no buyer can be
  charged beyond what they signed.
- Exact 18/82 conservation on-chain per consumed delta; supplier claims bounded
  by the funded pool; immutable fee constant.
- Merkle-proof supplier claims; bonded optimistic epochs with challenge/slash.
- TOPLOC divergence slashing tied to a deterministic receipt hash.
- Enclave measurements gated by an on-chain registry behind a 48h timelock.
- Credentials sealed at rest; PTU keys never leave the VPC; confidentially-routed
  prompts fail closed if no attested node exists.

**Not guaranteed**

- Reproducible-build provenance of the enclave image (the PCR0 pin is the
  anchor, not a proof).
- GPU attestation, physical/side-channel resistance.
- Upstream provider retention (pair with ZDR agreements; the notary proves
  authorization, not deletion).
- Succinct zk proofs of inference (the bundle is composed evidence).

---

## 11. Compliance posture

credz.ai deliberately excludes the business model that made earlier "shared AI
subscription" networks fragile and non-compliant:

- **No** consumer-subscription resale, **no** browser automation of
  `chatgpt.com` / `claude.ai` / Copilot UIs, **no** session-cookie reuse.
- **No** IDE-header spoofing, **no** residential-proxy rotation, **no** anti-bot
  evasion, **no** ghost telemetry.
- **Only** enterprise PTU headroom (pull-only connector), tenant-scoped cloud
  credits, and open-weight models on owned GPUs — each with an authorization
  statement and a clean provenance.

Legacy consumer engines remain in the tree only for reference/tests and are
refused by `registerSession` unless `allowLegacyConsumerEngines` is explicitly
set.

Why the consumer-subscription path is not merely non-compliant but
architecturally impossible — the OAuth token → API credits wall — is
written up in [`docs/WHY_V1_DOESNT_WORK.md`](WHY_V1_DOESNT_WORK.md).

---

## 12. Repository map

```
packages/shared     wire, crypto (vouchers, DepositAuth, nullifiers), HPKE, TOPLOC,
                    cascade, constrained decoding, economics, unit economics,
                    models, canary, solver, zk proof bundles, contract ABIs
packages/attest     Nitro COSE_Sign1 verify/build, LocalEnclave, execution receipts
packages/tunnel     multiplexed TLS transport (nodes dial out)
packages/node       StakerNode, engines (local/cloud/mock/ptu), PTU sidecar connector
packages/router     RouterCore, TunnelGateway, API (Fastify), compiler, quota, ledger,
                    audit, coroner, settlement, chain, oracle, batch, PTU broker
packages/sdk        CredzClient (buyer), CredzChainClient, confidential, voucher store
packages/notary     append-only transparency log + statement verifier
packages/contracts  CredzClearinghouse.sol, EnclaveRegistry.sol, MockUSDC.sol + tests
packages/mock-provider  deterministic upstream stand-ins
packages/extension  MV3 browser seller node (pull-only connector), popup, tests
packages/web        single-page live dashboard (served at /)
scripts/            dev.ts, smoke.ts, bench-phase0.ts, deploy.ts, seed-*.ts, pack-extension.mjs
docs/               ARCHITECTURE, API, SECURITY, SETUP, MATH, PROOFS, BENCHMARKS, LITPAPER
```

---

## References

- EIP-712 Typed structured data hashing and signing
- RFC 9180 HPKE (X25519, HKDF-SHA256, ChaCha20-Poly1305)
- RFC 6962 Certificate Transparency (Merkle inclusion/checkpoint)
- AWS Nitro Enclaves attestation (COSE_Sign1, ES384) / Intel TDX
- TOPLOC-style logit-distribution verification
- XGrammar guided decoding; vLLM `guided_json` / `prompt_token_ids`
- Optimistic rollup challenge windows and bonded proposals
