import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveCheckpointIndices,
  computeKlDivergence,
  verifyToplocCommitment,
  computeProfileId,
  profileIdFromTags,
  minAuditProbability,
  cheatExpectedValue,
  commitmentHash,
  softmaxFromLogprobs,
  quantizeLogprob,
  dequantizeLogprob,
  evaluateDraftConfidence,
  decideCascade,
  calibrateCascadeThresholds,
  tokenizeToIds,
  detokenizeIds,
  syntheticLogprobs,
  toLogprobTokens,
  DEFAULT_CASCADE_THRESHOLDS,
  DEFAULT_TOPLOC_THRESHOLDS,
  type ToplocCommitment,
  type LogprobToken,
} from '../src/index.js';

// ---------------------------------------------------------------------------
// TOPLOC
// ---------------------------------------------------------------------------

test('toploc: checkpoint indices are deterministic, uniform-looking, in range, and unique', () => {
  const args = { taskId: 'tsk_abc', prompt: 'hello world', output: 'the answer is 42', outputTokenCount: 50, count: 8 };
  const a = deriveCheckpointIndices(args);
  const b = deriveCheckpointIndices(args);
  assert.deepEqual(a, b, 'deterministic for same inputs');
  assert.equal(a.length, 8);
  assert.ok(a.every((i) => Number.isInteger(i) && i >= 0 && i < 50));
  assert.equal(new Set(a).size, 8, 'indices are unique');
  assert.deepEqual(a, [...a].sort((x, y) => x - y), 'sorted ascending');

  // Changing the output changes the indices (Fiat-Shamir over finished output)
  const c = deriveCheckpointIndices({ ...args, output: 'the answer is 43' });
  assert.notDeepEqual(a, c, 'different output → different checkpoint set');
  // Changing taskId changes indices
  const d = deriveCheckpointIndices({ ...args, taskId: 'tsk_other' });
  assert.notDeepEqual(a, d);
  // Fewer tokens than count → all tokens selected
  const tiny = deriveCheckpointIndices({ ...args, outputTokenCount: 3 });
  assert.deepEqual(tiny, [0, 1, 2]);
  // Zero tokens → empty
  assert.deepEqual(deriveCheckpointIndices({ ...args, outputTokenCount: 0 }), []);
});

test('toploc: checkpoint distribution is roughly uniform across positions', () => {
  const counts = new Array<number>(10).fill(0);
  for (let i = 0; i < 2000; i++) {
    const idx = deriveCheckpointIndices({ taskId: `tsk_${i}`, prompt: 'p', output: `o${i}`, outputTokenCount: 10, count: 1 });
    counts[idx[0]]++;
  }
  const min = Math.min(...counts);
  const max = Math.max(...counts);
  assert.ok(min > 2000 / 10 / 3, `min bucket ${min} should be far from zero`);
  assert.ok(max < (2000 / 10) * 3, `max bucket ${max} should not dominate`);
});

test('toploc: KL divergence is zero for identical distributions and large for a swapped model', () => {
  const honest: Array<{ tokenId: number; logprob: number }> = [
    { tokenId: 101, logprob: -0.05 },
    { tokenId: 202, logprob: -2.1 },
    { tokenId: 303, logprob: -3.4 },
    { tokenId: 404, logprob: -4.9 },
  ];
  assert.equal(computeKlDivergence(honest, honest), 0);
  // Tiny numeric jitter (honest GPU noise) stays far under the threshold
  const jitter = honest.map((t, i) => ({ tokenId: t.tokenId, logprob: t.logprob + (i === 1 ? 0.01 : 0) }));
  assert.ok(computeKlDivergence(honest, jitter) < DEFAULT_TOPLOC_THRESHOLDS.maxKlDivergence);
  // Swapped cheap model: different top token & flatter distribution → large KL
  const fake = [
    { tokenId: 999, logprob: -0.2 },
    { tokenId: 101, logprob: -1.8 },
    { tokenId: 555, logprob: -2.2 },
    { tokenId: 777, logprob: -3.0 },
  ];
  const kl = computeKlDivergence(honest, fake);
  assert.ok(kl > 0.5, `KL for swapped model should exceed 0.5, got ${kl}`);
});

test('toploc: softmaxFromLogprobs normalizes and respects ordering', () => {
  const p = softmaxFromLogprobs([Math.log(0.7), Math.log(0.2), Math.log(0.1)]);
  assert.ok(Math.abs(p.reduce((a, b) => a + b, 0) - 1) < 1e-9);
  assert.ok(p[0] > p[1] && p[1] > p[2]);
});

test('toploc: derive → verify round-trip accepts an honest commitment and rejects tampered/misaligned ones', () => {
  const output = '{"answer": 42, "items": ["a", "b"]}';
  const n = 24;
  const indices = deriveCheckpointIndices({ taskId: 'tsk_1', prompt: 'p', output, outputTokenCount: n, count: 8 });
  const makeTop = (base: number) => [
    { tokenId: 100 + base, logprob: -0.02 },
    { tokenId: 200 + base, logprob: -1.5 },
    { tokenId: 300 + base, logprob: -2.8 },
  ];
  const commitment: ToplocCommitment = {
    v: 1,
    profileId: profileIdFromTags('qwen-2.5-72b:awq-int4:vllm-0.7.2:ada-sm89'),
    outputTokenCount: n,
    checkpoints: indices.map((index) => ({ index, top: makeTop(index) })),
  };
  commitment.commitmentHash = commitmentHash(commitment);
  const reference = indices.map((index) => ({ index, reference: makeTop(index) }));

  const ok = verifyToplocCommitment({ commitment, expectedIndices: indices, reference });
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.indicesValid, true);
  assert.ok(ok.maxKl < 1e-9);

  // Reject: commitment omits one Fiat-Shamir index (cherry-picking)
  const cherry: ToplocCommitment = { ...commitment, checkpoints: commitment.checkpoints.slice(1) };
  const bad1 = verifyToplocCommitment({ commitment: cherry, expectedIndices: indices, reference });
  assert.equal(bad1.ok, false);
  assert.equal(bad1.indicesValid, false);

  // Reject: swaps in a fake distribution at one checkpoint
  const fakeCheckpoints = commitment.checkpoints.map((c, i) =>
    i === 2 ? { index: c.index, top: [{ tokenId: 99999, logprob: -0.01 }, { tokenId: 12345, logprob: -1.0 }] } : c,
  );
  const bad2 = verifyToplocCommitment({ commitment: { ...commitment, checkpoints: fakeCheckpoints }, expectedIndices: indices, reference });
  assert.equal(bad2.ok, false);
  assert.match(bad2.reason, /KL divergence/);

  // Reject: unsorted logprobs / positive logprob / missing profile
  const unsorted = commitment.checkpoints.map((c, i) => (i === 0 ? { index: c.index, top: [c.top[1], c.top[0], c.top[2]] } : c));
  assert.equal(verifyToplocCommitment({ commitment: { ...commitment, checkpoints: unsorted }, expectedIndices: indices, reference }).ok, false);
  const positive = commitment.checkpoints.map((c, i) => (i === 0 ? { index: c.index, top: [{ tokenId: 1, logprob: 0.5 }] } : c));
  assert.equal(verifyToplocCommitment({ commitment: { ...commitment, checkpoints: positive }, expectedIndices: indices, reference }).ok, false);
  assert.equal(verifyToplocCommitment({ commitment: { ...commitment, profileId: '' }, expectedIndices: indices, reference }).ok, false);
  assert.equal(verifyToplocCommitment({ commitment: { ...commitment, v: 2 as never }, expectedIndices: indices, reference }).ok, false);
});

test('toploc: profile ids are canonical and depend on all four inputs', () => {
  const base = { weightsHash: '0xabc', quantization: 'fp8-e4m3', engineVersion: 'vllm-0.7.2', gpuArch: 'hopper-sm90' };
  const id = computeProfileId(base);
  assert.match(id, /^0x[0-9a-f]{64}$/);
  assert.equal(id, computeProfileId({ ...base }));
  // Same model in a different quantization is a DIFFERENT profile — verified separately.
  assert.notEqual(id, computeProfileId({ ...base, quantization: 'awq-int4' }));
  assert.notEqual(id, computeProfileId({ ...base, gpuArch: 'ada-sm89' }));
  assert.notEqual(id, computeProfileId({ ...base, engineVersion: 'vllm-0.7.3' }));
  assert.notEqual(id, computeProfileId({ ...base, weightsHash: '0xdef' }));
});

test('toploc: game-theoretic audit bound — V2.2 exact sunk-cost formula p > (C_gen - C_cheat)/(R + S)', () => {
  const econ = { cGen: 0.001, cCheat: 0.0001, reward: 0.0014, slash: 25 };
  const { pMin, valid } = minAuditProbability(econ);
  assert.equal(valid, true);
  assert.ok(pMin < 0.0001, `pMin should be ~3.6e-5, got ${pMin}`);
  // Exact algebra: R cancels, denominator is R + S (total loss when caught).
  assert.ok(Math.abs(pMin - 0.0009 / (0.0014 + 25)) < 1e-15);
  // At the spec's 0.5% sampling rate, cheating has strictly negative EV vs honest.
  const ev = cheatExpectedValue({ ...econ, p: 0.005 });
  assert.equal(ev.cheatUnprofitable, true);
  assert.ok(ev.cheatEv < ev.honestEv);
  // E[Honest] = R - C_gen; E[Cheat] = (1-p)R - pS - C_cheat (C_cheat is sunk pre-audit).
  assert.ok(Math.abs(ev.honestEv - 0.0004) < 1e-12);
  assert.ok(Math.abs(ev.cheatEv - (0.995 * 0.0014 - 0.005 * 25 - 0.0001)) < 1e-12);
  // At p = 0 (no audit), cheating is more profitable than honesty — the audit is load-bearing.
  const noAudit = cheatExpectedValue({ ...econ, p: 0 });
  assert.equal(noAudit.cheatUnprofitable, false);
  assert.ok(noAudit.cheatEv > noAudit.honestEv);
  // The exact threshold: at p = pMin + ε cheating is strictly worse than honest.
  const atThreshold = cheatExpectedValue({ ...econ, p: pMin + 1e-12 });
  assert.ok(atThreshold.cheatEv < atThreshold.honestEv);
  // If cheating costs the same as honest execution, no audit is required.
  assert.equal(minAuditProbability({ ...econ, cCheat: 0.001 }).pMin, 0);
  // If reward + slash can't dominate, the function says the incentives are broken.
  assert.equal(minAuditProbability({ cGen: 10, cCheat: 0, reward: 1, slash: 0 }).valid, false);
  // Bond enforceability: without slashable collateral (S=0) pMin is much higher.
  const noBond = minAuditProbability({ ...econ, slash: 0 });
  assert.ok(noBond.pMin > 0.5, 'with no collectable bond the audit rate must be >50%');
});

test('toploc: logprob quantization helper bounds', () => {
  assert.equal(quantizeLogprob(-0.5), -500);
  assert.equal(dequantizeLogprob(-500), -0.5);
  assert.equal(quantizeLogprob(-100000), -32768);
  assert.equal(quantizeLogprob(100000), 32767);
});

// ---------------------------------------------------------------------------
// Cascade confidence & escalation
// ---------------------------------------------------------------------------

test('cascade: evaluateDraftConfidence skips structural/forced tokens and computes mean + min margin', () => {
  const content: LogprobToken[] = [
    { token: '{', logprob: 0, top_logprobs: [{ token: '{', logprob: 0 }, { token: '[', logprob: -30 }] },
    { token: '"answer"', logprob: -0.1, top_logprobs: [{ token: '"answer"', logprob: -0.1 }, { token: '"result"', logprob: -1.1 }] },
    { token: ':', logprob: 0, top_logprobs: [{ token: ':', logprob: 0 }, { token: ',', logprob: -30 }] },
    { token: ' ', logprob: 0, top_logprobs: [{ token: ' ', logprob: 0 }, { token: '\n', logprob: -30 }] },
    { token: '42', logprob: -0.2, top_logprobs: [{ token: '42', logprob: -0.2 }, { token: '41', logprob: -0.9 }] },
    { token: '}', logprob: 0, top_logprobs: [{ token: '}', logprob: 0 }, { token: ']', logprob: -30 }] },
  ];
  const c = evaluateDraftConfidence(content);
  assert.equal(c.structuralTokenCount, 4, 'braces/colon/space are structural');
  assert.equal(c.semanticTokenCount, 2, 'only semantic value tokens counted');
  // mean of -0.1 and -0.2
  assert.ok(Math.abs(c.meanLogprob - -0.15) < 1e-9);
  // margins: exp(-0.1)-exp(-1.1) ≈ 0.5718; exp(-0.2)-exp(-0.9) ≈ 0.4123
  assert.ok(Math.abs(c.minMargin - (Math.exp(-0.2) - Math.exp(-0.9))) < 1e-9);
});

test('cascade: grammar-forced tokens with p1 > 0.9999 are excluded even if not in the structural set', () => {
  const content: LogprobToken[] = [
    { token: 'forced_punct_but_unknown', logprob: 0, top_logprobs: [{ token: 'x', logprob: 0 }, { token: 'y', logprob: -12 }] },
    { token: 'real', logprob: -0.1, top_logprobs: [{ token: 'real', logprob: -0.1 }, { token: 'fake', logprob: -1.5 }] },
  ];
  const c = evaluateDraftConfidence(content);
  assert.equal(c.semanticTokenCount, 1);
  assert.equal(c.structuralTokenCount, 1);
  assert.ok(Math.abs(c.meanLogprob - -0.1) < 1e-9);
});

test('cascade: decideCascade accepts a confident schema-valid draft, escalates on low confidence or low margin or invalid schema', () => {
  // Confident draft: mean -0.1, margin 0.4 → accept
  const confident = syntheticLogprobs({ count: 10, meanLogprob: -0.1, margin: 0.4 });
  const d1 = decideCascade({ logprobs: confident, schemaValid: true });
  assert.equal(d1.acceptTier1, true);
  assert.equal(d1.escalate, false);
  assert.equal(d1.confidence.semanticTokenCount, 10);

  // Low global confidence: mean -0.5 < -0.22 → escalate
  const lowGlobal = syntheticLogprobs({ count: 10, meanLogprob: -0.5, margin: 0.9 });
  const d2 = decideCascade({ logprobs: lowGlobal, schemaValid: true });
  assert.equal(d2.escalate, true);
  assert.match(d2.reason, /mean semantic logprob/);

  // Low local margin: margin 0.1 < 0.35 → escalate
  const lowMargin = syntheticLogprobs({ count: 10, meanLogprob: -0.05, margin: 0.1 });
  const d3 = decideCascade({ logprobs: lowMargin, schemaValid: true });
  assert.equal(d3.escalate, true);
  assert.match(d3.reason, /min token margin/);

  // Schema invalid always escalates, even at high confidence
  const d4 = decideCascade({ logprobs: confident, schemaValid: false });
  assert.equal(d4.escalate, true);
  assert.match(d4.reason, /schema/);

  // Thresholds are configurable
  const d5 = decideCascade({ logprobs: lowGlobal, schemaValid: true, thresholds: { tauGlobal: -0.6 } });
  assert.equal(d5.acceptTier1, true);

  // Structural-only output (no semantic tokens) accepts when schema valid
  const structuralOnly: LogprobToken[] = [{ token: '{', logprob: 0 }, { token: '}', logprob: 0 }];
  const d6 = decideCascade({ logprobs: structuralOnly, schemaValid: true });
  assert.equal(d6.acceptTier1, true);
  assert.equal(d6.confidence.semanticTokenCount, 0);
});

test('cascade: default thresholds match the spec (tauGlobal=-0.22, tauMargin=0.35)', () => {
  assert.equal(DEFAULT_CASCADE_THRESHOLDS.tauGlobal, -0.22);
  assert.equal(DEFAULT_CASCADE_THRESHOLDS.tauMargin, 0.35);
});

test('cascade: toLogprobTokens adapter marks each synthetic record with a plausible margin', () => {
  const toks = toLogprobTokens([{ tokenId: 1, logprob: -0.1 }, { tokenId: 2, logprob: -0.3 }], ['a', 'b']);
  assert.equal(toks.length, 2);
  assert.equal(toks[0].token, 'a');
  assert.equal(toks[0].top_logprobs![0].logprob, -0.1);
  assert.ok(toks[0].top_logprobs![1].logprob < toks[0].top_logprobs![0].logprob);
});

test('cascade: automated threshold calibration finds a Pareto-optimal pair meeting the accuracy target', () => {
  // Synthetic validation split: 75% confident-and-correct drafts, 25% low-confidence (wrong if accepted).
  const samples = [];
  for (let i = 0; i < 400; i++) {
    if (i % 4 === 0) {
      // low-confidence draft that would be wrong if accepted
      samples.push({ taskId: `t${i}`, meanSemanticLogprob: -0.7 - (i % 7) * 0.05, minSemanticMargin: 0.05 + (i % 5) * 0.02, tier1ValidAndAccurate: false, tier1CostUsd: 0.0002, tier2CostUsd: 0.002, tier1LatencyMs: 80, tier2LatencyMs: 320 });
    } else {
      // confident and correct draft
      samples.push({ taskId: `t${i}`, meanSemanticLogprob: -0.05 - (i % 6) * 0.02, minSemanticMargin: 0.55 + (i % 5) * 0.05, tier1ValidAndAccurate: true, tier1CostUsd: 0.0002, tier2CostUsd: 0.002, tier1LatencyMs: 80, tier2LatencyMs: 320 });
    }
  }
  const res = calibrateCascadeThresholds(samples, { targetRelativeAccuracy: 0.99 });
  // The grid search picks the cheapest config meeting >= 99% accuracy; it
  // accepts most of the confident/correct cluster (75% of samples) and
  // escalates nearly all of the low-confidence/wrong cluster.
  assert.ok(res.config.achievedAccuracy >= 99, `accuracy ${res.config.achievedAccuracy}`);
  assert.ok(res.config.escalationRatePct >= 23 && res.config.escalationRatePct <= 27, `escalation ${res.config.escalationRatePct}%`);
  // 10x cheaper drafts + escalating 26% of samples ⇒ >60% net savings vs frontier-only.
  assert.ok(res.config.netCostSavingsPct > 60, `savings ${res.config.netCostSavingsPct}%`);
  // The search legitimately spends up to 1% accuracy slack (achieved 99.25%) to
  // cut cost: the relaxed config must be strictly cheaper than the 100% config.
  const strictCfg = calibrateCascadeThresholds(samples, { targetRelativeAccuracy: 1 }).config;
  assert.ok(res.config.totalCostUsd < strictCfg.totalCostUsd, 'relaxed target yields lower cost');
  // Raising the target to 100% forces escalation of every wrong draft.
  const strict = calibrateCascadeThresholds(samples, { targetRelativeAccuracy: 1 });
  assert.equal(strict.config.achievedAccuracy, 100);
  assert.ok(Math.abs(strict.config.escalationRatePct - 25) < 2, `strict escalation ${strict.config.escalationRatePct}%`);
  assert.ok(strict.config.netCostSavingsPct > 60);
  assert.ok(res.top.length > 0);
  // Impossible target → explicit error
  const bad = samples.map((s) => ({ ...s, tier1ValidAndAccurate: false, meanSemanticLogprob: -0.01, minSemanticMargin: 0.99 }));
  assert.throws(() => calibrateCascadeThresholds(bad, { targetRelativeAccuracy: 0.99 }));
});

test('cascade: token-id helpers roundtrip exactly (no BPE boundary drift in the mock tokenizer)', () => {
  const text = '{"status": "pending", "note": "héllo 🌍"}';
  const ids = tokenizeToIds(text);
  assert.ok(Array.isArray(ids) && ids.length > 0 && ids.every((x) => Number.isInteger(x) && x >= 0 && x <= 255));
  assert.equal(detokenizeIds(ids), text);
  // A partial prefix tokenizes to an exact prefix of the full token array.
  const prefix = '{"status": "pend';
  const pids = tokenizeToIds(prefix);
  assert.deepEqual(ids.slice(0, pids.length), pids);
});
