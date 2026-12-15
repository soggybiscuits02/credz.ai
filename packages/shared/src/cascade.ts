/**
 * Two-tier constrained cascade (V2.1 Part 2).
 *
 * Tier 1 (draft/workhorse): a cheap open-weight model with XGrammar-enforced
 * JSON schema decoding. If the draft is both schema-valid and confident on
 * its *semantic* tokens, the result is accepted at Tier-1 cost. Otherwise
 * the request escalates to Tier 2 (frontier model via PTU/API passthrough).
 *
 * Confidence is evaluated only over tokens the grammar did NOT force: under
 * XGrammar, structural JSON tokens (`{`, `"`, `:`, ...) have probability 1.0
 * and would otherwise inflate the score.
 *
 * Escalation rule:
 *   ACCEPT TIER 1  iff  mean semantic logprob >= tau_global
 *                    && min token margin on critical fields >= tau_margin
 *                    && schema valid
 *   ESCALATE       otherwise
 */
import type { TokenLogprob } from './toploc.js';

/** Minimal logprob record shape (matches OpenAI `logprobs.content[]`). */
export interface LogprobToken {
  token: string;
  logprob: number;
  top_logprobs?: Array<{ token: string; logprob: number }>;
}

export interface CascadeThresholds {
  /** Mean semantic log-probability threshold (default -0.22 ≈ 80.2% mean confidence). */
  tauGlobal: number;
  /** Minimum probability margin between top-1 and top-2 on critical tokens. */
  tauMargin: number;
  /**
   * Tokens whose textual form is purely structural JSON syntax are skipped
   * when computing confidence (they are forced by the grammar).
   */
  structuralTokens: Set<string>;
}

export const DEFAULT_STRUCTURAL_TOKENS: Set<string> = new Set([
  '{', '}', '[', ']', ':', ',', '"', ' ', '\n', '\t', '" :', '",', '":', '": ', ', "', '},', '],', '{\n', '\n}', '": {',
]);

export const DEFAULT_CASCADE_THRESHOLDS: CascadeThresholds = {
  tauGlobal: -0.22,
  tauMargin: 0.35,
  structuralTokens: DEFAULT_STRUCTURAL_TOKENS,
};

export interface DraftConfidence {
  /** Mean logprob over semantic (non-forced) tokens; 0 if none. */
  meanLogprob: number;
  /** Minimum top1−top2 probability margin over semantic tokens; 1 if none. */
  minMargin: number;
  /** Number of semantic tokens evaluated. */
  semanticTokenCount: number;
  /** Number of tokens recognized as structural/forced and skipped. */
  structuralTokenCount: number;
}

/**
 * Evaluate draft confidence, skipping XGrammar-forced structural tokens.
 * Matches the Phase-0 reference: a token with p1 > 0.9999 (forced by the
 * grammar) is excluded from the uncertainty check.
 */
export function evaluateDraftConfidence(content: LogprobToken[], structural: Set<string> = DEFAULT_STRUCTURAL_TOKENS): DraftConfidence {
  const semanticLogprobs: number[] = [];
  const margins: number[] = [];
  let structuralCount = 0;
  for (const item of content) {
    const tok = item.token.trim();
    if (!tok || structural.has(item.token) || structural.has(tok)) {
      structuralCount++;
      continue;
    }
    const top = item.top_logprobs;
    if (!top || top.length < 2) {
      // No alternative distribution: use the token logprob itself, margin unknown (treat as 1).
      if (Number.isFinite(item.logprob)) {
        semanticLogprobs.push(item.logprob);
        margins.push(1);
      }
      continue;
    }
    const p1 = Math.exp(top[0].logprob);
    const p2 = Math.exp(top[1].logprob);
    if (p1 > 0.9999) {
      // Grammar forced this token.
      structuralCount++;
      continue;
    }
    semanticLogprobs.push(top[0].logprob);
    margins.push(p1 - p2);
  }
  if (semanticLogprobs.length === 0) {
    return { meanLogprob: 0, minMargin: 1, semanticTokenCount: 0, structuralTokenCount: structuralCount };
  }
  const meanLogprob = semanticLogprobs.reduce((a, b) => a + b, 0) / semanticLogprobs.length;
  const minMargin = Math.min(...margins);
  return { meanLogprob, minMargin, semanticTokenCount: semanticLogprobs.length, structuralTokenCount: structuralCount };
}

export interface CascadeDecision {
  /** True when Tier 1 can be accepted without calling Tier 2. */
  acceptTier1: boolean;
  escalate: boolean;
  confidence: DraftConfidence;
  /** Human-readable reason for the decision. */
  reason: string;
  threshold: { tauGlobal: number; tauMargin: number };
}

/**
 * The escalation decision rule:
 *   accept iff meanLogprob >= tauGlobal && minMargin >= tauMargin && schemaValid
 */
export function decideCascade(args: {
  logprobs: LogprobToken[];
  schemaValid: boolean;
  thresholds?: Partial<CascadeThresholds>;
}): CascadeDecision {
  const t: CascadeThresholds = { ...DEFAULT_CASCADE_THRESHOLDS, ...(args.thresholds ?? {}) };
  const confidence = evaluateDraftConfidence(args.logprobs, t.structuralTokens);
  const threshold = { tauGlobal: t.tauGlobal, tauMargin: t.tauMargin };
  if (!args.schemaValid) {
    return { acceptTier1: false, escalate: true, confidence, reason: 'schema validation failed', threshold };
  }
  if (confidence.semanticTokenCount === 0) {
    // No semantic tokens to judge (e.g. empty/structural-only answer): trust schema validity.
    return { acceptTier1: true, escalate: false, confidence, reason: 'no semantic tokens; schema valid', threshold };
  }
  if (confidence.meanLogprob < t.tauGlobal) {
    return { acceptTier1: false, escalate: true, confidence, reason: `mean semantic logprob ${confidence.meanLogprob.toFixed(4)} < ${t.tauGlobal}`, threshold };
  }
  if (confidence.minMargin < t.tauMargin) {
    return { acceptTier1: false, escalate: true, confidence, reason: `min token margin ${confidence.minMargin.toFixed(4)} < ${t.tauMargin}`, threshold };
  }
  return { acceptTier1: true, escalate: false, confidence, reason: 'draft confident and schema-valid', threshold };
}

/** Convert an OpenAI `top_logprobs` response into our internal logprob tokens (for tests/adapters). */
export function toLogprobTokens(top: TokenLogprob[], tokenTexts?: string[]): LogprobToken[] {
  return top.map((t, i) => ({
    token: tokenTexts?.[i] ?? `tok${t.tokenId}`,
    logprob: t.logprob,
    top_logprobs: [{ token: tokenTexts?.[i] ?? `tok${t.tokenId}`, logprob: t.logprob }, { token: 'alt', logprob: t.logprob - 1.5 }],
  }));
}

/** Build a synthetic confidence list for tests / mock providers. */
export function syntheticLogprobs(spec: { count: number; meanLogprob: number; margin: number; structural?: number }): LogprobToken[] {
  const out: LogprobToken[] = [];
  for (let i = 0; i < (spec.structural ?? 4); i++) {
    out.push({ token: '{', logprob: 0, top_logprobs: [{ token: '{', logprob: 0 }, { token: '}', logprob: -20 }] });
  }
  const p1 = Math.exp(spec.meanLogprob);
  const p2 = Math.max(0, p1 - spec.margin);
  for (let i = 0; i < spec.count; i++) {
    out.push({ token: `sem${i}`, logprob: spec.meanLogprob, top_logprobs: [{ token: `sem${i}`, logprob: spec.meanLogprob }, { token: 'alt', logprob: Math.log(Math.max(p2, 1e-12)) }] });
  }
  return out;
}

/** Model tiers for cascade routing. */
export interface CascadeTier {
  /** Tier-1 draft model id (open-weight). */
  draftModel: string;
  /** Tier-2 frontier model id (the buyer-visible model). */
  frontierModel: string;
  /** Draft input/output price USD per 1M tokens (used for cost accounting). */
  draftInputPerM: number;
  draftOutputPerM: number;
}

/** Default cascade tiers: open-weight draft → frontier model. */
export const DEFAULT_CASCADE_TIERS: Record<string, CascadeTier> = {
  'gpt-4o': { draftModel: 'llama-3.3-70b', frontierModel: 'gpt-4o', draftInputPerM: 0.14, draftOutputPerM: 0.28 },
  'claude-3-5-sonnet': { draftModel: 'qwen-2.5-coder', frontierModel: 'claude-3-5-sonnet', draftInputPerM: 0.14, draftOutputPerM: 0.28 },
  'o3-mini': { draftModel: 'deepseek-r1', frontierModel: 'o3-mini', draftInputPerM: 0.14, draftOutputPerM: 0.28 },
  'gpt-4o-mini': { draftModel: 'llama-3.3-70b', frontierModel: 'gpt-4o-mini', draftInputPerM: 0.14, draftOutputPerM: 0.28 },
};

/**
 * Deterministic heuristic logprobs for mock engines / tests: confident for
 * arithmetic-solvable or JSON outputs, low-confidence otherwise, so cascade
 * accept/escalate branches can be exercised end-to-end without a GPU.
 */
export function heuristicLogprobs(answer: string, prompt: string): LogprobToken[] {
  const words = answer.match(/\S+\s*|\s+/g) ?? [answer];
  // A deterministic solved answer (arithmetic or a structured JSON object with real
  // fields — not the generic "processed the request" fallback) is high-confidence;
  // the generic fallback is low-confidence and escalates in the cascade.
  let confident = /\d+\s*[+*\-\/]\s*\d+/.test(prompt) || /answer is \d+/i.test(answer);
  if (!confident) {
    try {
      const parsed = JSON.parse(answer) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const keys = Object.keys(parsed as Record<string, unknown>);
        const generic = keys.length === 1 && keys[0] === 'result' && typeof (parsed as { result?: unknown }).result === 'string' && (parsed as { result: string }).result.includes('processed the request');
        if (keys.length > 0 && !generic) confident = true;
      }
    } catch {
      /* not JSON → low confidence */
    }
  }
  const base = confident ? -0.08 : -0.6;
  const margin = confident ? 0.6 : 0.1;
  return words.map((tok, i) => {
    const lp = base - 0.02 * ((i * 7) % 5);
    const p2 = Math.max(1e-9, Math.exp(lp) - margin);
    return {
      token: tok,
      logprob: lp,
      top_logprobs: [
        { token: tok, logprob: lp },
        { token: `<alt${i}>`, logprob: Math.log(p2) },
      ],
    };
  });
}

/** One observation for automated cascade threshold calibration (Phase 0). */
export interface CalibrationSample {
  taskId: string;
  /** Mean semantic logprob of the Tier-1 draft. */
  meanSemanticLogprob: number;
  /** Min top1-top2 margin over semantic tokens of the Tier-1 draft. */
  minSemanticMargin: number;
  /** True if the draft output is valid and matches the frontier baseline. */
  tier1ValidAndAccurate: boolean;
  tier1CostUsd: number;
  /** Frontier cost if this task escalates. */
  tier2CostUsd: number;
  tier1LatencyMs: number;
  tier2LatencyMs: number;
}

export interface CalibrationConfig {
  tauGlobal: number;
  tauMargin: number;
  achievedAccuracy: number;
  escalationRatePct: number;
  netCostSavingsPct: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  totalCostUsd: number;
}

export interface CalibrationResult {
  tauGlobal: number;
  tauMargin: number;
  config: CalibrationConfig;
  /** Top Pareto candidates (accuracy-constrained, sorted by cost). */
  top: CalibrationConfig[];
  evaluated: number;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

/**
 * Automated 2D grid search for Pareto-optimal cascade thresholds.
 *
 * Sweeps (tau_global, tau_margin) over a grid and picks the pair minimizing
 * total cost subject to relative accuracy >= targetRelativeAccuracy (default
 * 99%). Escalated tasks pay draft + frontier and always count as correct
 * (the frontier baseline is the reference truth).
 */
export function calibrateCascadeThresholds(
  samples: CalibrationSample[],
  opts: { targetRelativeAccuracy?: number; gridSteps?: number } = {},
): CalibrationResult {
  const target = opts.targetRelativeAccuracy ?? 0.99;
  const steps = opts.gridSteps ?? 50;
  const n = samples.length;
  if (n === 0) throw new Error('calibrateCascadeThresholds: no samples');
  const baselineCost = samples.reduce((a, s) => a + s.tier2CostUsd, 0);
  const lpGrid: number[] = [];
  const marginGrid: number[] = [];
  for (let i = 0; i < steps; i++) {
    lpGrid.push(-1.0 + (0.99 * i) / (steps - 1)); // -1.0 .. -0.01
    marginGrid.push(0.05 + (0.9 * i) / (steps - 1)); // 0.05 .. 0.95
  }
  const candidates: CalibrationConfig[] = [];
  let evaluated = 0;
  for (const tauGlobal of lpGrid) {
    for (const tauMargin of marginGrid) {
      evaluated++;
      let totalCost = 0;
      let correct = 0;
      let escalated = 0;
      const latencies: number[] = [];
      for (const s of samples) {
        const accept = s.meanSemanticLogprob >= tauGlobal && s.minSemanticMargin >= tauMargin;
        if (accept) {
          totalCost += s.tier1CostUsd;
          latencies.push(s.tier1LatencyMs);
          if (s.tier1ValidAndAccurate) correct++;
        } else {
          escalated++;
          totalCost += s.tier1CostUsd + s.tier2CostUsd;
          latencies.push(s.tier1LatencyMs + s.tier2LatencyMs);
          correct++; // frontier reference
        }
      }
      const accuracy = correct / n;
      if (accuracy < target) continue;
      latencies.sort((a, b) => a - b);
      candidates.push({
        tauGlobal: Math.round(tauGlobal * 1e4) / 1e4,
        tauMargin: Math.round(tauMargin * 1e4) / 1e4,
        achievedAccuracy: Math.round(accuracy * 1e6) / 1e4,
        escalationRatePct: Math.round((escalated / n) * 1e4) / 100,
        netCostSavingsPct: Math.round((1 - totalCost / baselineCost) * 1e4) / 100,
        p50LatencyMs: Math.round(percentile(latencies, 50) * 10) / 10,
        p95LatencyMs: Math.round(percentile(latencies, 95) * 10) / 10,
        totalCostUsd: Math.round(totalCost * 1e6) / 1e6,
      });
    }
  }
  if (candidates.length === 0) {
    throw new Error(`calibrateCascadeThresholds: no threshold pair met target accuracy ${target}`);
  }
  candidates.sort((a, b) => a.totalCostUsd - b.totalCostUsd || b.achievedAccuracy - a.achievedAccuracy);
  const best = candidates[0];
  return { tauGlobal: best.tauGlobal, tauMargin: best.tauMargin, config: best, top: candidates.slice(0, 10), evaluated };
}
