/**
 * TOPLOC — logit-distribution verification for untrusted GPU workers.
 *
 * A worker that ran model M on prompt X must return, for a Fiat-Shamir–chosen
 * set of checkpoint indices over the *finished* output Y, the top-k token IDs
 * and log-probabilities it observed at those positions. Because the indices
 * depend on HMAC(taskId, prompt || Y), the worker cannot know which tokens
 * will be audited until after generation is complete.
 *
 * The verifier re-runs a prefill-only forward pass on the buyer prompt +
 * worker output with its own reference implementation of the same
 * *execution profile* (weights hash + quantization + engine version + GPU
 * arch) and compares the distributions by KL divergence:
 *
 *   - honest GPU floating-point jitter   → KL < 1e-3
 *   - swapped / heavily quantized model  → KL > 0.5
 *
 * Comparing across different quantization profiles is invalid (an FP16
 * reference vs an INT4 worker legitimately diverges), so every commitment
 * carries a canonical `profileId` and the verifier must use the same profile.
 */
import { createHash, createHmac } from 'node:crypto';

export interface TokenLogprob {
  tokenId: number;
  /** Natural-log probability reported by the worker. */
  logprob: number;
}

export interface ToplocCheckpoint {
  /** Token index in the generated output (0-based). */
  index: number;
  /** Top-k (tokenId, logprob) at this position, sorted desc by logprob. */
  top: TokenLogprob[];
}

export interface ToplocCommitment {
  v: 1;
  /** Canonical execution profile the worker claims to have run. */
  profileId: string;
  /** Number of generated output tokens (N); checkpoint indices are in [0, N). */
  outputTokenCount: number;
  checkpoints: ToplocCheckpoint[];
  /** sha256 over the canonical commitment body (excluding this field). */
  commitmentHash?: string;
}

/** Game-theoretic inputs for the audit sampling rate (all USD or micro-USDC, same unit). */
export interface AuditEconomics {
  /** Legit cost of running the claimed model on the task. */
  cGen: number;
  /** Cost of faking with a cheaper model. */
  cCheat: number;
  /** Reward paid to the worker for the task. */
  reward: number;
  /** Slashable bond / forfeited yield if caught. */
  slash: number;
}

export interface ToplocThresholds {
  /** KL above which the commitment is rejected as fraudulent. */
  maxKlDivergence: number;
  /** Absolute tolerance for quantization noise on the top-1 token. */
  top1LogprobTolerance: number;
}

export const DEFAULT_TOPLOC_THRESHOLDS: ToplocThresholds = {
  maxKlDivergence: 0.05,
  top1LogprobTolerance: 0.25,
};

/** Number of checkpoint positions audited per commitment (spec: 8). */
export const TOPLOC_CHECKPOINTS_PER_COMMITMENT = 8;
/** Maximum top-k entries per checkpoint (spec: top-8). */
export const TOPLOC_TOP_K = 8;

/**
 * Canonical execution profile id:
 *   ProfileID = sha256(Weights_Hash || Quantization_Format || vLLM_Engine_Version || GPU_Arch_Family)
 * Nodes must register against a profile; the verifier compares logits only
 * within the same profile.
 */
export function computeProfileId(args: {
  weightsHash: string;
  quantization: string;
  engineVersion: string;
  gpuArch: string;
}): string {
  const material = `${args.weightsHash}|${args.quantization}|${args.engineVersion}|${args.gpuArch}`;
  return `0x${createHash('sha256').update(material).digest('hex')}`;
}

/** Convenience profile builder from named identifiers (e.g. `llama-3.3-70b:fp8-e4m3:vllm-0.7.2:hopper-sm90`). */
export function profileIdFromTags(tag: string): string {
  return `0x${createHash('sha256').update(`credz-profile:v1:${tag}`).digest('hex')}`;
}

/**
 * Fiat-Shamir checkpoint index derivation.
 *
 *   I = PRNG_Indices(HMAC_SHA256(taskId, prompt || Y), count)
 *
 * Deterministic given (taskId, prompt, finished output), uniformly distributed
 * over [0, n), and (practically) collision-free. Uses rejection sampling to
 * avoid modulo bias.
 */
export function deriveCheckpointIndices(args: {
  taskId: string;
  prompt: string;
  output: string;
  /** Number of generated output tokens. */
  outputTokenCount: number;
  count: number;
}): number[] {
  const { taskId, prompt, output, outputTokenCount, count } = args;
  if (outputTokenCount <= 0) return [];
  const want = Math.min(count, outputTokenCount);
  const seed = createHmac('sha256', taskId).update(prompt).update('\u0000').update(output).digest();
  const indices = new Set<number>();
  let counter = 0;
  while (indices.size < want) {
    const block = createHmac('sha256', seed).update(`${counter++}`).digest();
    // 4 bytes per draw, rejection-sampled against the largest multiple of n.
    const limit = Math.floor(0x1_0000_0000 / outputTokenCount) * outputTokenCount;
    for (let off = 0; off + 4 <= block.length && indices.size < want; off += 4) {
      const v = block.readUInt32BE(off);
      if (v < limit) indices.add(v % outputTokenCount);
    }
    if (counter > 10_000) break; // pathological guard (n huge / count > n handled by want)
  }
  return Array.from(indices).sort((a, b) => a - b);
}

/** Softmax over log-probabilities (returns probabilities aligned to input order). */
export function softmaxFromLogprobs(logprobs: number[]): number[] {
  if (logprobs.length === 0) return [];
  const max = Math.max(...logprobs);
  const exps = logprobs.map((l) => Math.exp(l - max));
  const sum = exps.reduce((a, b) => a + b, 0);
  return exps.map((e) => e / sum);
}

/**
 * KL divergence D_KL(P || Q) over the union of the top-k supports.
 *
 * P = reference (verifier) distribution, Q = worker-reported distribution.
 * Probabilities are renormalized over the union support (missing entries are
 * assigned a small floor ε). The floor models the tail mass the top-k list
 * cannot represent; with identical honest distributions the result is 0.
 */
export function computeKlDivergence(reference: TokenLogprob[], reported: TokenLogprob[], epsilon = 1e-6): number {
  if (reference.length === 0 || reported.length === 0) return 0;
  const refMap = new Map<number, number>();
  for (const r of reference) refMap.set(r.tokenId, r.logprob);
  const repMap = new Map<number, number>();
  for (const r of reported) repMap.set(r.tokenId, r.logprob);
  const ids = new Set<number>([...refMap.keys(), ...repMap.keys()]);
  const refLogs = Array.from(ids).map((id) => refMap.get(id) ?? Math.log(epsilon));
  const repLogs = Array.from(ids).map((id) => repMap.get(id) ?? Math.log(epsilon));
  const p = softmaxFromLogprobs(refLogs);
  const q = softmaxFromLogprobs(repLogs);
  let kl = 0;
  for (let i = 0; i < ids.size; i++) {
    if (p[i] > 0 && q[i] > 0) kl += p[i] * Math.log(p[i] / q[i]);
  }
  return kl;
}

export interface ToplocObservation {
  index: number;
  reference: TokenLogprob[];
}

export interface ToplocVerifyResult {
  ok: boolean;
  /** Max KL divergence observed across checkpoints. */
  maxKl: number;
  /** Mean KL divergence across checkpoints. */
  meanKl: number;
  /** Whether the commitment's checkpoint indices match the Fiat-Shamir derivation. */
  indicesValid: boolean;
  reason: string;
}

/**
 * Verify a worker's TOPLOC commitment against reference logprobs supplied by
 * the verifier for the same checkpoint indices.
 *
 * `expectedIndices` — computed by the verifier via `deriveCheckpointIndices`
 * from (taskId, prompt, output). The commitment must cover exactly those
 * indices (a worker cannot cherry-pick easy positions).
 */
export function verifyToplocCommitment(args: {
  commitment: ToplocCommitment;
  expectedIndices: number[];
  /** Reference top-k logprobs at each audited index (from the verifier's prefill pass). */
  reference: ToplocObservation[];
  thresholds?: Partial<ToplocThresholds>;
}): ToplocVerifyResult {
  const t: ToplocThresholds = { ...DEFAULT_TOPLOC_THRESHOLDS, ...(args.thresholds ?? {}) };
  const { commitment, expectedIndices, reference } = args;
  const fail = (reason: string, maxKl = Infinity, meanKl = Infinity, indicesValid = true): ToplocVerifyResult => ({
    ok: false,
    maxKl,
    meanKl,
    indicesValid,
    reason,
  });
  if (!commitment || commitment.v !== 1) return fail('unsupported commitment version');
  if (!commitment.profileId || !/^0x[0-9a-f]{64}$/i.test(commitment.profileId)) return fail('missing/invalid profileId');
  if (!Number.isInteger(commitment.outputTokenCount) || commitment.outputTokenCount <= 0) return fail('invalid outputTokenCount');
  if (!Array.isArray(commitment.checkpoints) || commitment.checkpoints.length === 0) return fail('no checkpoints');

  // 1. The commitment must cover exactly the Fiat-Shamir indices.
  const got = commitment.checkpoints.map((c) => c.index).sort((a, b) => a - b);
  const want = expectedIndices.slice().sort((a, b) => a - b);
  if (got.length !== want.length || got.some((v, i) => v !== want[i])) {
    return fail('checkpoint indices do not match the Fiat-Shamir derivation', Infinity, Infinity, false);
  }
  // 2. Every checkpoint must be a valid sorted top-k probability list.
  for (const cp of commitment.checkpoints) {
    if (!Array.isArray(cp.top) || cp.top.length === 0) return fail(`checkpoint ${cp.index} has no logprobs`);
    if (cp.top.length > TOPLOC_TOP_K * 2) return fail(`checkpoint ${cp.index} exceeds top-k bound`);
    let prev = Infinity;
    for (const e of cp.top) {
      if (!Number.isFinite(e.logprob) || e.logprob > 1e-9) return fail(`checkpoint ${cp.index} has invalid logprob ${e.logprob}`);
      if (e.logprob > prev + 1e-9) return fail(`checkpoint ${cp.index} logprobs are not sorted`);
      prev = e.logprob;
    }
  }
  // 3. Compare distributions against the reference pass at the same indices.
  const refByIndex = new Map<number, TokenLogprob[]>();
  for (const r of reference) refByIndex.set(r.index, r.reference);
  let maxKl = 0;
  let sumKl = 0;
  let compared = 0;
  for (const cp of commitment.checkpoints) {
    const ref = refByIndex.get(cp.index);
    if (!ref) continue; // verifier did not cover this index (partial sample)
    const kl = computeKlDivergence(ref, cp.top);
    maxKl = Math.max(maxKl, kl);
    sumKl += kl;
    compared++;
    if (kl > t.maxKlDivergence) {
      return { ok: false, maxKl, meanKl: sumKl / compared, indicesValid: true, reason: `KL divergence ${kl.toFixed(4)} exceeds ${t.maxKlDivergence} at token ${cp.index}` };
    }
  }
  if (compared === 0) return fail('no overlapping checkpoints with the reference pass');
  return { ok: true, maxKl, meanKl: sumKl / compared, indicesValid: true, reason: `all ${compared} checkpoints within KL<=${t.maxKlDivergence}` };
}

/**
 * Minimum audit sampling probability for cheating to be strictly unprofitable.
 *
 * V2.2 exact sunk-cost derivation (C_cheat is sunk BEFORE the audit happens —
 * the node must generate a response to submit it):
 *
 *   E[Honest] = R - C_gen
 *   E[Cheat]  = (1 - p) * R - p * S - C_cheat
 *
 *   (1 - p) R - p S - C_cheat < R - C_gen
 *   R - pR - pS - C_cheat < R - C_gen
 *   -p(R + S) < C_cheat - C_gen         (R cancels on both sides)
 *   p > (C_gen - C_cheat) / (R + S)
 *
 * Numerator = compute saved by cheating (ΔC); denominator = total loss when
 * caught (forfeited reward R plus slashed bond S). With realistic numbers
 * (C_gen=$0.0010, C_cheat=$0.0001, R=$0.0014, S=$25) this is ≈ 3.6e-5
 * (0.0036%). Setting p = 0.005 (0.5%) is ~138× above the minimum while
 * costing < 0.15% of revenue (prefill is ~10–30× cheaper than decode).
 *
 * Enforceability: S must be collectable — the clearinghouse holds an upfront
 * bond / rolling escrow so a slash always has collateral behind it.
 */
export function minAuditProbability(e: AuditEconomics): { pMin: number; valid: boolean; reason: string } {
  const numerator = e.cGen - e.cCheat;
  const denominator = e.reward + e.slash;
  if (numerator <= 0) return { pMin: 0, valid: true, reason: 'cheating is not cheaper than honest execution — no audit needed' };
  if (denominator <= 0) return { pMin: 1, valid: false, reason: 'reward + slash cannot make cheating unprofitable — fix incentives' };
  const pMin = numerator / denominator;
  return { pMin: Math.min(1, Math.max(0, pMin)), valid: pMin <= 1, reason: `p > ${pMin.toExponential(3)} makes cheating EV-negative` };
}

/** Expected value of cheating vs honest execution given audit probability p. */
export function cheatExpectedValue(args: AuditEconomics & { p: number }): { cheatEv: number; honestEv: number; cheatUnprofitable: boolean } {
  const { p, cGen, cCheat, reward, slash } = args;
  const cheatEv = (1 - p) * reward - p * slash - cCheat;
  const honestEv = reward - cGen;
  return { cheatEv, honestEv, cheatUnprofitable: cheatEv < honestEv };
}

/** Canonical hash of a commitment body (used to bind it to a task receipt). */
export function commitmentHash(c: Omit<ToplocCommitment, 'commitmentHash'>): string {
  const body = JSON.stringify({
    v: c.v,
    profileId: c.profileId,
    outputTokenCount: c.outputTokenCount,
    checkpoints: c.checkpoints.map((cp) => ({ index: cp.index, top: cp.top.map((t) => [t.tokenId, Math.round(t.logprob * 1e6) / 1e6]) })),
  });
  return `0x${createHash('sha256').update(body).digest('hex')}`;
}

/** Quantize a logprob to a 16-bit signed fixed-point value (compact wire format). */
export function quantizeLogprob(logprob: number, scale = 1000): number {
  return Math.max(-32768, Math.min(32767, Math.round(logprob * scale)));
}
export function dequantizeLogprob(q: number, scale = 1000): number {
  return q / scale;
}

/**
 * Stable token id for engines that only expose token *text* in their logprob
 * payloads (OpenAI-compatible APIs). Both worker and verifier compute the same
 * id from the same tokenizer text, so comparisons remain well-defined.
 */
export function tokenIdForText(token: string): number {
  const h = createHash('sha256').update(token).digest();
  return h.readUInt32BE(0) % 2_000_000;
}

import type { LogprobToken } from './cascade.js';

/**
 * Build a TOPLOC commitment from a full list of per-token logprobs by
 * selecting the Fiat-Shamir checkpoint indices derived from (taskId, prompt, output).
 */
export function buildCommitmentFromLogprobs(args: {
  taskId: string;
  prompt: string;
  output: string;
  tokens: LogprobToken[];
  profileId: string;
  checkpointCount?: number;
  topK?: number;
}): ToplocCommitment {
  const { taskId, prompt, output, tokens, profileId } = args;
  const count = args.checkpointCount ?? TOPLOC_CHECKPOINTS_PER_COMMITMENT;
  const topK = args.topK ?? TOPLOC_TOP_K;
  const n = tokens.length;
  const indices = deriveCheckpointIndices({ taskId, prompt, output, outputTokenCount: n, count });
  const checkpoints: ToplocCheckpoint[] = indices.map((index) => {
    const tok = tokens[index];
    const top = (tok.top_logprobs && tok.top_logprobs.length > 0 ? tok.top_logprobs : [{ token: tok.token, logprob: tok.logprob }])
      .slice()
      .sort((a, b) => b.logprob - a.logprob)
      .slice(0, topK)
      .map((t) => ({ tokenId: tokenIdForText(t.token), logprob: t.logprob }));
    return { index, top };
  });
  const body = { v: 1 as const, profileId, outputTokenCount: n, checkpoints };
  return { ...body, commitmentHash: commitmentHash(body) };
}

/**
 * Mock byte-level tokenizer used by the local vLLM stand-in and by tests for
 * token-ID continuation. Each UTF-8 byte is one token id, so
 * `detokenize(tokenize(x)) === x` exactly — there is no BPE boundary drift.
 * Production vLLM nodes use the model's real tokenizer for the same purpose.
 */
export function tokenizeToIds(text: string): number[] {
  return Array.from(Buffer.from(text, 'utf8'));
}
export function detokenizeIds(ids: number[]): string {
  return Buffer.from(ids).toString('utf8');
}
