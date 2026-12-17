# The Math

Every formula below maps to a function in the codebase and is exercised by
tests. Where numbers are calibrated defaults they are named explicitly.

- [1. Buyer pricing & the 18/82 fee split](#1-buyer-pricing--the-1882-fee-split)
- [2. Unit economics](#2-unit-economics)
- [3. The cascade decision rule](#3-the-cascade-decision-rule)
- [4. TOPLOC: logprob verification math](#4-toploc-logprob-verification-math)
- [5. Audit probability & cheat expected value](#5-audit-probability--cheat-expected-value)
- [6. Token-ID continuation (prefix conservation)](#6-token-id-continuation-prefix-conservation)
- [7. Nullifiers, Merkle settlement and claims](#7-nullifiers-merkle-settlement-and-claims)
- [8. Voucher metering](#8-voucher-metering)

---

## 1. Buyer pricing & the 18/82 fee split

**List prices** (`packages/shared/src/models.ts`, per 1M tokens):

| Model | Input | Output |
|---|---|---|
| `claude-3-5-sonnet` | $3.00 | $15.00 |
| `claude-3-5-haiku` | $0.80 | $4.00 |
| `gpt-4o` | $2.50 | $10.00 |
| `gpt-4o-mini` | $0.15 | $0.60 |
| `o3-mini` | $1.10 | $4.40 |
| `llama-3.3-70b`, `deepseek-r1`, `qwen-2.5-coder` | $0.00 | $0.00 (owned/local) |

**Buyer price** — buyers pay a discount off list, expressed in bps
(`DEFAULT_BUYER_DISCOUNT_BPS = 7000`, i.e. 70% off → pay 30%):

```
retail_micro   = round( input_tokens/1e6 * inputPerM  * 1e6
                      + output_tokens/1e6 * outputPerM * 1e6 )
buyer_micro    = ceil/floor( retail_micro * (10_000 − discount_bps) / 10_000 )
```

(`buyerPriceMicroUsdc` / `retailPriceMicroUsdc` in `economics.ts`.)

**Revenue split** every micro-USDC of the buyer charge (`splitRevenue`,
`REVENUE_SPLIT_BPS`):

```
minter   = floor(total * 5000 / 10000)     # 50%
staker   = floor(total * 3000 / 10000)     # 30%
audit    = floor(total *  200 / 10000)     #  2%
treasury = total − minter − staker − audit # 18% (remainder → exact conservation)
```

`treasury == PROTOCOL_FEE_BPS = 1800` by construction, so the off-chain ledger
split is conservation-exact for any `total`.

**On-chain 18/82 escrow split** (`CredzClearinghouse.settleVouchersWithAmounts`):
for each consumed voucher *delta* `δ = consumeTo − alreadyConsumed`:

```
fee  = floor(δ * PROTOCOL_FEE_BPS / BPS)      # 18% → pendingProtocolFees (treasury)
pool = δ − fee                                # 82% → supplier claim pool
```

Per-delta flooring means dust routes to the supplier pool; the invariant
asserted in tests is `fee + pool == δ` for every voucher, and the supplier
claim cap is `totalSupplierPoolFunded = Σ pool`. The fee rate is an immutable
`constant` — no admin setter exists.

## 2. Unit economics

`computeUnitEconomics()` (`packages/shared/src/unit-economics.ts`) reproduces the
reference table per $100 of frontier retail-equivalent spend:

```
charge      = 100 * (10_000 − 7000)/10_000 = $30.00
tier1Cost   = retail * (accept + (1−accept)) * tier1CostRatio   # draft runs on all traffic
            = 100 * 1.0 * 0.14                  = $14.00
tier2Cost   = retail * (1 − acceptRate) * tier2CostRatio
            = 100 * 0.15 * (1/6)                =  $2.50
retries     = charge * 0.005                    =  $0.15
verification= charge * (0.25/30)                =  $0.25
infra       = charge * 0.02                     =  $0.60
totalCost   = 14.00 + 2.50 + 0.15 + 0.25 + 0.60 = $17.50
netMargin   = charge − totalCost                = $12.50   (41.6% of charge)
```

with `tier1AcceptRate = 0.85`, `tier1CostRatio = 0.14`, `tier2CostRatio = 1/6`,
`buyerDiscountBps = 7000`. `netCostSavingsPct = (100 − 17.50)/100 = 82.5%`.

**Per-request projection** (`projectRequestMargin`):

```
charge = retail * (1 − discount)
cost   = retail * tier1CostRatio + [escalated] retail * tier2CostRatio
margin = charge − cost
```

## 3. The cascade decision rule

`decideCascade` (`packages/shared/src/cascade.ts`). Let the draft model emit
logprob tokens `{(t_i, p_i)}` over the generated output.

**Semantic token filter** — skip tokens that are structural (JSON punctuation,
schema-forced tokens with `p₁ > 0.9999`), leaving the set `S`.

For each semantic token:

```
margin_i = p₁(i) − p₂(i)        # top-1 minus top-2 probability (softmax of logprobs)
```

Aggregate:

```
meanLogprob = (1/|S|) Σ_{i∈S} logprob_i
minMargin   = min_{i∈S} margin_i
```

**Accept Tier 1 iff** `schemaValid ∧ meanLogprob ≥ τ_global ∧ minMargin ≥ τ_margin`,
with shipped defaults `τ_global = −0.22`, `τ_margin = 0.35`. If `|S| = 0` and the
schema is valid, accept. Otherwise escalate to Tier-2 with the buyer's requested
frontier model.

**Calibration** (`calibrateCascadeThresholds`): grid search over
`τ_global ∈ [−1.0, −0.01]` × `τ_margin ∈ [0.05, 0.95]` (default 50×50), keeping
only configurations with `achievedAccuracy ≥ 0.99` (relative to the frontier
baseline on the sample set), then picking minimum total cost. `scripts/bench-phase0.ts --calibrate`
runs 200–500 calibration prompts, validates on 1,000 holdouts.

**Phase-0 gates** (`PHASE0_GATES`, enforced by `evaluatePhase0Gates`):

| Gate | Threshold |
|---|---|
| escalation rate | ≤ 0.18 |
| net cost savings | ≥ 72% |
| relative accuracy | ≥ 0.99 |
| schema pass rate | 100% |
| p95 latency overhead | ≤ 450 ms |

## 4. TOPLOC: logprob verification math

**Fiat-Shamir checkpoint indices** (`deriveCheckpointIndices`): for output
token count `N` and `C = 8` checkpoints,

```
seed  = HMAC_SHA256(key = profileId, msg = (taskId, prompt, output, N))
index_k = floor( u_k * N )   # u_k from the SHA-256 counter stream, in [0,1)
```

Because the indices depend on the *finished* output `Y`, a worker cannot know
which positions are audited before generating.

**KL divergence per checkpoint** (`computeKlDivergence`): take the union of
token IDs in the reference top-k `R` and reported top-k `Q`; unseen tokens get
`log ε` (`ε = 1e-6`); softmax the logprobs to `P` and `Q`; then

```
KL(P‖Q) = Σ_i P_i · ln(P_i / Q_i)
```

**Accept** (`verifyToplocCommitment`): the committed indices must equal the
derived indices exactly, each checkpoint's `top` must be sorted descending with
valid logprobs, and every `KL_k ≤ maxKlDivergence` (default `0.05`). Observed
separation: honest GPU floating-point jitter `KL < 1e-3`; a swapped or
over-quantized model `KL > 0.5`. Comparisons are only valid within the same

```
ProfileID = sha256( Weights_Hash ‖ Quantization ‖ vLLM_Version ‖ GPU_Arch )
```

`commitmentHash` is `0x` + sha256 of the canonical body (v, profileId,
outputTokenCount, checkpoints with logprobs rounded to 1e-6) — binds the
commitment to its task receipt.

## 5. Audit probability & cheat expected value

`AuditEconomics = { cGen, cCheat, reward, slash }` (same unit; e.g. USD).

Honest profit `= reward − cGen`. Cheating, with audit probability `p`:

```
E[cheat] = (1 − p) · reward − p · slash − cCheat
E[honest] = reward − cGen
```

Cheating is EV-negative relative to honest when `E[cheat] < E[honest]`:

```
(1 − p)·reward − p·slash − cCheat < reward − cGen
⟺  p · (reward + slash) > cGen − cCheat
⟺  p > (cGen − cCheat) / (reward + slash)
```

`minAuditProbability` returns `pMin = (cGen − cCheat)/(reward + slash)` clamped
to `[0,1]` (invalid if `> 1`: incentives cannot work). `cheatExpectedValue`
returns both EVs and the boolean `cheatUnprofitable`. With realistic costs and a
`$25` slash the floor is ≈ 0.0036%; the router's default sampling rate is
`toplocAuditRate = 0.005` (0.5%), comfortably above it; the devnet uses `0.5`
to make audits visible.

## 6. Token-ID continuation (prefix conservation)

On commit-boundary failure, continuation is permitted **only** for open-weight
vLLM nodes sharing the exact same `ProfileID`, and only with raw integer token
IDs. The resumed request supplies `prompt_token_ids = tokenize(original_prompt) ‖ generated_prefix_ids`;
the final answer is `detokenize(prefix_ids ‖ suffix_ids)`, which equals the
concatenated text **iff** the byte-level tokenizer is lossless — the mock
tokenizer maps each UTF-8 byte to one token id, so `detokenize(tokenize(x)) == x`
exactly with no BPE boundary drift. Reasoning models and heterogeneous profiles
are never resumed (clean abort, $0 charge).

## 7. Nullifiers, Merkle settlement and claims

**Nullifier** (`computeNullifier`):

```
nullifier = keccak256( abi.encode(provider, providerUserId, salt) )
```

One per provider account; burned on slash; re-registering a burned nullifier is
rejected. The Sybil bond is the staker's `25 USDC` bond plus rolling 7-day yield
escrow.

**Settlement Merkle tree** (`settlementLeaf`, `buildMerkleTree`, `hashPair`):

```
leaf_w = keccak256( abi.encode( wallet_w, cumulativeEarned_w ) )   # supplier leaves only
parent = keccak256( abi.encode( min(a,b) || max(a,b) ) )            # sorted-pair
```

A supplier's `claim(epochId, cumulativeEarned, proof)` succeeds iff the proof
reconstructs the finalized `merkleRoot`, `cumulativeEarned` increases the
wallet's claimed total, and the payout delta `≤ totalSupplierPoolFunded` (the
82% pool). The treasury (18% fee) is excluded from supplier leaves.

**Epoch lifecycle**: `settleVouchersWithAmounts` → `proposeEpoch(epochId, root, total)`
(pulls the settler bond) → challenge window (`challengeEpoch` voids the
proposal and forfeits the bond to treasury) → `finalizeEpoch` (refunds the bond)
→ `claim`. `totalLiabilities = deposits + unpaidSupplierPool + pendingProtocolFees + heldBonds + stakerBonds + escrowedYield`.

## 8. Voucher metering

A buyer signs an EIP-712 `SpendVoucher { buyer, epochId, cumulativeUsdc, nonce }`
(`x-credz-voucher` header; base64url JSON envelope). The voucher is a
**monotone ceiling**: `Σ metered_spend ≤ cumulativeUsdc`. The router meters the
actual metered cumulative spend (sum of per-request charges) and the on-chain
settler consumes only `consumeTo = min(signed cap, metered cumulative)`:

```
δ = consumeTo − consumed[buyer]     # must be ≥ 0 (monotone); else skip
```

stale vouchers (`now − signedAt > MAX_VOUCHER_AGE = 7 days`), non-increasing
caps, and caps over the buyer's deposit are skipped. The debit is the *metered*
spend, never the full signed cap — the voucher is authorization, not a charge.
