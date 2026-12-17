# Benchmarks

Two benchmark surfaces ship with the repo:

1. **Phase 0 cascade benchmark** (`scripts/bench-phase0.ts`) — the go/no-go gate
   for the draft-and-verify cascade on a synthetic 5-category prompt corpus.
2. **Test suites** — deterministic counts and what each layer covers.

Everything below is reproducible locally; commands are given verbatim.

---

## 1. Phase 0 cascade benchmark

The corpus is generated deterministically (`seed` default 7) across five task
categories (`arithmetic`, `structured_extraction`, `record_sorting`,
`filtering`, `string_transform`), each with a reference answer and (where
applicable) a JSON schema. The benchmark runs the cascade router against
deterministic mock engines, so the *semantics* of the draft/verify path are
exercised without a GPU: draft model emits logprobs → `decideCascade` accepts or
escalates → schema validation → answer comparison against the reference.

### Commands

```bash
# small validation run
node --disable-warning=ExperimentalWarning --import tsx scripts/bench-phase0.ts --prompts=200 --concurrency=8

# full 10k-prompt gate run (writes tmp/phase0-report.json, exit 2 on NO-GO)
node --disable-warning=ExperimentalWarning --import tsx scripts/bench-phase0.ts --prompts=10000 --concurrency=32

# V2.2 automated Pareto calibration (200-500 calibration + 1,000 holdout)
node --disable-warning=ExperimentalWarning --import tsx scripts/bench-phase0.ts --calibrate
```

Flags: `--prompts`, `--seed`, `--concurrency`, `--baseline` (`1` = also run a
direct-to-frontier baseline for overhead), `--report`, `--calibrate`,
`--calib-prompts`, `--holdout`, `--target-accuracy`, `--calibration-report`.

### Gates (`PHASE0_GATES` / `evaluatePhase0Gates`)

| Gate | Threshold | Report field |
|---|---|---|
| Escalation rate | ≤ 18% | `report.escalationRate` |
| Net cost savings | ≥ 72% | `report.netCostSavingsPct` |
| Relative accuracy | ≥ 99% | `report.relativeAccuracy` |
| Schema pass rate | 100% | `report.schemaPassPct` |
| p95 latency overhead | ≤ +450 ms vs direct-to-frontier | `report.p95OverheadMs` |

Exit code is `2` on any failed gate (CI-friendly).

### Reference run (200 prompts, concurrency 8, this repo)

```
Phase 0 cascade benchmark
  prompts:             200  (81.6 rps, 2.5s)
  latency p50/p95/p99: 90 / 131 / 206 ms
  escalation rate:     0.00%  (gate <= 18%)   PASS
  net cost savings:    85.00%  (gate >= 72%)   PASS
  relative accuracy:   100.00%  (gate >= 99%)   PASS
  schema pass:         100.00%  (gate == 100%)  PASS
  baseline p95:        55 ms  (direct-to-frontier)
  p95 overhead:        +76 ms  (gate <= +450ms) PASS
  GO/NO-GO:             GO
  report:              tmp/phase0-report.json
```

The 200-prompt run lands at 100% Tier-1 acceptance because the deterministic
synthetic corpus is confidently answerable by the draft path; the full 10k run
with the production calibration is the one that exercises the escalation tail
(the `--calibrate` mode picks thresholds that keep relative accuracy ≥ 99% while
minimising total cost).

### Report schema (`tmp/phase0-report.json`)

```jsonc
{
  "generatedAt": "…",
  "prompts": 200, "seed": 7, "concurrency": 8, "elapsedMs": 2452,
  "throughputRps": 81.6,
  "latencyMs": { "p50": 90, "p95": 131, "p99": 206 },
  "baselineP95Ms": 55, "p95OverheadMs": 76,
  "tiers": { "tier1": 200, "tier2": 0 },
  "gates": { "pass": true, "gates": { "escalationRate": { "value": 0, "threshold": 0.18, "pass": true }, … } },
  "report": { "escalationRate": 0, "netCostSavingsPct": 85, "relativeAccuracy": 1, "schemaPassPct": 100, "p95OverheadMs": 75.77 },
  "economics": { "retailUsd": 100, "chargeUsd": 30, … "netMarginPctOfCharge": … },
  "byCategory": { "arithmetic": { "n": 29, "escalated": 0, "correct": 29 }, … },
  "rows": [ { "promptId": 0, "category": "arithmetic", "tier": "tier1", "escalated": false, "schemaValid": true, "correct": true, "latencyMs": 130.6, "retailUsd": 0.0001875, "chargeUsd": 0.00005625 }, … ]
}
```

### Calibration reference run (`--calibrate --calib-prompts=200 --holdout=200`)

```
Phase 0 threshold calibration (V2.2)
  calibration prompts:   200 (grid evaluated 2500 pairs)
  chosen thresholds:     tau_global=-1  tau_margin=0.05
  calib config:          accuracy 100%  escalation 0%  savings 61.81%
  holdout prompts:       200 (87.9 rps, 2.3s)
  holdout accuracy:      100.00%  (target >= 99.00%) PASS
  holdout savings:       85.00%  (target >= 70%) PASS
  holdout schema:        100.00%  PASS
  holdout escalation:    0.00%
  GO/NO-GO:              GO
  report:                tmp/phase0-calibration.json
```

With a real (non-mock) draft model the calibration task is to find the
threshold pair on the 2D grid (`τ_global ∈ [−1, −0.01]`, `τ_margin ∈ [0.05, 0.95]`)
that meets ≥ 99% relative accuracy at minimum total cost; on the deterministic
mock corpus every point in the grid is perfectly accurate, so the cheapest
corner is chosen.

### What "relative accuracy" means

`relativeAccuracy = (correct draft/final answers) / (correct frontier baseline answers)`
measured on the same prompts. `schemaPassPct` is the share of prompts whose
output parses as valid JSON against the prompt's schema. `netCostSavingsPct` is
`(retail_baseline_cost − actual_cost) / retail_baseline_cost`.

---

## 2. Test suites (deterministic)

| Suite | Command | Count |
|---|---|---|
| Unit + integration | `npm run test:unit` | **170 pass** |
| Contracts (Hardhat) | `npm run test:contracts` | **47 passing** |
| Extension connector | `npm run test:extension` | **4 pass** |
| Smoke (HTTP journey) | `npm run smoke` | **25/25 checks** |
| Router e2e | in `test:unit` | 8 pass |
| Chain e2e (real Hardhat node) | in `test:unit` | 5 pass |

Notable individual files:

| File | Focus |
|---|---|
| `packages/shared/test/toploc-cascade.test.ts` | TOPLOC KL thresholds (honest <1e-3, swap >0.5), Fiat-Shamir indices, cascade decision boundary, calibration |
| `packages/shared/test/zk.test.ts` | proof-bundle build/verify, tamper detection, tier downgrade, nullifier scoping, commitment-hash mismatch |
| `packages/attest/test/attest.test.ts` | Nitro COSE_Sign1 verify, PCR/nonce/user_data binding, enclave simulate, receipts |
| `packages/router/test/v2.test.ts` | cascade, PTU pull connector, commit-boundary preemption + prefix continuation, HPKE confidential routing, TOPLOC sampling |
| `packages/router/test/v3.test.ts` | admin auth, security headers, rate limiting, signed deposits, `/v1/chain/fees`, dashboard protocol block, `/v1/proofs/verify` |
| `packages/router/test/chain-e2e.test.ts` | real Hardhat: TOPLOC KL audit, metered voucher settlement, staker bond slash, epoch finalize + claim |
| `packages/contracts/test/clearinghouse.test.js` | deposits, vouchers, **18/82 fee split**, bonded epochs, challenges, claims, `withdrawProtocolFees`, conservation invariants |
| `packages/contracts/test/staker-bond.test.js` | bond post/withdraw, yield escrow, `slashWithToplocReceipt` rules |
| `packages/contracts/test/enclave-registry.test.js` | 48h timelock, revocation |

### How to read the numbers

- **Unit/integration** run in-process (in-memory SQLite, ephemeral ports, mock
  provider, local notary) — no network, no chain.
- **Contracts** run against vendored solc 0.8.30 + Hardhat's in-memory EVM.
- **Chain e2e** spawns a local Hardhat node, deploys `MockUSDC` +
  `CredzClearinghouse` + `EnclaveRegistry`, and exercises real transactions
  (requires `npm run compile:contracts` artifacts, already vendored).
- **Smoke** boots the full HTTP stack and walks the buyer journey end to end.

Run `npx tsc --noEmit` for the type gate (all packages + scripts; `packages/web`
and `packages/extension` are plain JS and excluded).

---

## 3. Cost model reference (unit economics)

From `computeUnitEconomics()` (`packages/shared/src/unit-economics.ts`), per
$100 frontier retail-equivalent spend:

| Line | $ | Share |
|---|---|---|
| Buyer retail-equivalent | 100.00 | |
| Buyer charge (70% off) | 30.00 | 100% of charge |
| Tier-1 compute (draft, all traffic) | 14.00 | 46.7% |
| Tier-2 escalated premium | 2.50 | 8.3% |
| Retries / preemptions | 0.15 | 0.5% |
| Verification (TOPLOC + canary) | 0.25 | 0.8% |
| TEE sidecar + L2 gas | 0.60 | 2.0% |
| **Total cost** | **17.50** | 58.3% |
| **Net margin** | **12.50** | **41.6%** |

Net cost savings vs paying retail: **82.5%**. On the 82.5% figure in the
benchmark's 200-prompt mock run: with zero escalation the cost is $15.00 and
savings 85% — the difference from the reference table is entirely the absent
Tier-2 share.

Fee split of the $30 charge on-chain: 18% protocol fee ($5.40) is only the
protocol's take rate on *consumed voucher deltas*; the off-chain ledger split
(`minter 50 / staker 30 / audit 2 / treasury 18`) is conservation-exact.
