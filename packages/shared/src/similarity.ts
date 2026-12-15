/**
 * Similarity metrics used by the Canary audit engine.
 * Deterministic, dependency-free, and stable across platforms.
 */

/** Normalized Levenshtein similarity in [0,1]. */
export function levenshteinSimilarity(a: string, b: string): number {
  const s = a.length === 0 ? '' : a;
  const t = b.length === 0 ? '' : b;
  if (s.length === 0 && t.length === 0) return 1;
  if (s.length === 0 || t.length === 0) return 0;
  const m = s.length;
  const n = t.length;
  let prev = new Array<number>(n + 1);
  let cur = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    const si = s.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = si === t.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  const dist = prev[n];
  return 1 - dist / Math.max(m, n);
}

function normalizeText(s: string): string {
  return s
    .toLowerCase()
    .replace(/```[a-z0-9_-]*\n?/g, '')
    .replace(/[#*_`>]/g, '')
    .replace(/[^a-z0-9\s{}[\]:,."'+\-/]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Token-set cosine similarity in [0,1], robust to reordering. */
export function tokenCosineSimilarity(a: string, b: string): number {
  const bag = (s: string) => {
    const map = new Map<string, number>();
    const toks = normalizeText(s).split(/\s+/).filter(Boolean);
    for (const t of toks) map.set(t, (map.get(t) ?? 0) + 1);
    return { map, norm: Math.sqrt(toks.length) || 1 };
  };
  const A = bag(a);
  const B = bag(b);
  let dot = 0;
  for (const [k, v] of A.map) {
    const w = B.map.get(k);
    if (w) dot += v * w;
  }
  return dot / (A.norm * B.norm);
}

/** Combined normalized similarity used for canary comparison. */
export function textSimilarity(a: string, b: string): number {
  const na = normalizeText(a);
  const nb = normalizeText(b);
  if (na === nb) return 1;
  const lev = levenshteinSimilarity(na, nb);
  const cos = tokenCosineSimilarity(na, nb);
  return Math.max(lev, 0.5 * lev + 0.5 * cos);
}

function deepNormalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(deepNormalize);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = deepNormalize((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  if (typeof value === 'string') {
    const t = value.trim();
    // numeric strings become numbers for comparison
    if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
    return t.replace(/\s+/g, ' ');
  }
  return value;
}

/** Extract the first JSON value from a model response (handles ```json fences). */
export function extractJsonValue(text: string): unknown | null {
  const trimmed = text.trim();
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fence ? fence[1].trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    // Try to locate the outermost {...} or [...]
    const startObj = trimmed.indexOf('{');
    const endObj = trimmed.lastIndexOf('}');
    if (startObj >= 0 && endObj > startObj) {
      try {
        return JSON.parse(trimmed.slice(startObj, endObj + 1));
      } catch {
        /* fall through */
      }
    }
    const startArr = trimmed.indexOf('[');
    const endArr = trimmed.lastIndexOf(']');
    if (startArr >= 0 && endArr > startArr) {
      try {
        return JSON.parse(trimmed.slice(startArr, endArr + 1));
      } catch {
        /* fall through */
      }
    }
    return null;
  }
}

export interface JsonCompareResult {
  equal: boolean;
  similarity: number;
  mismatches: string[];
}

/** Structural JSON comparison with numeric tolerance. */
export function compareJson(expected: unknown, actual: unknown, path = '$'): JsonCompareResult {
  const normExpected = deepNormalize(expected);
  const normActual = deepNormalize(actual);
  const mismatches: string[] = [];

  const walk = (e: unknown, a: unknown, p: string): void => {
    if (typeof e === 'number' && typeof a === 'number') {
      const tol = Math.max(1e-6, Math.abs(e) * 1e-6);
      if (Math.abs(e - a) > tol) mismatches.push(`${p}: expected ${e}, got ${a}`);
      return;
    }
    if (typeof e === 'boolean' || typeof a === 'boolean' || e === null || a === null) {
      if (!Object.is(e, a)) mismatches.push(`${p}: expected ${String(e)}, got ${String(a)}`);
      return;
    }
    if (typeof e === 'string' && typeof a === 'string') {
      if (e !== a) {
        const s = textSimilarity(e, a);
        if (s < 0.9) mismatches.push(`${p}: expected "${e}", got "${a}"`);
      }
      return;
    }
    if (Array.isArray(e) || Array.isArray(a)) {
      if (!Array.isArray(e) || !Array.isArray(a)) {
        mismatches.push(`${p}: type mismatch`);
        return;
      }
      if (e.length !== a.length) mismatches.push(`${p}: expected array length ${e.length}, got ${a.length}`);
      const n = Math.min(e.length, a.length);
      for (let i = 0; i < n; i++) walk(e[i], a[i], `${p}[${i}]`);
      return;
    }
    if (e && typeof e === 'object' && a && typeof a === 'object') {
      const ek = Object.keys(e as Record<string, unknown>);
      const ak = Object.keys(a as Record<string, unknown>);
      for (const k of ek) {
        if (!(k in (a as Record<string, unknown>))) {
          mismatches.push(`${p}.${k}: missing`);
        } else {
          walk((e as Record<string, unknown>)[k], (a as Record<string, unknown>)[k], `${p}.${k}`);
        }
      }
      for (const k of ak) {
        if (!(k in (e as Record<string, unknown>))) mismatches.push(`${p}.${k}: unexpected`);
      }
      return;
    }
    if (!Object.is(e, a)) mismatches.push(`${p}: expected ${JSON.stringify(e)}, got ${JSON.stringify(a)}`);
  };

  walk(normExpected, normActual, path);
  return { equal: mismatches.length === 0, similarity: mismatches.length === 0 ? 1 : 0, mismatches };
}

export interface NumericCompareResult {
  equal: boolean;
  similarity: number;
  delta: number;
}

/** Compare a numeric answer (e.g. arithmetic canaries) with absolute tolerance. */
export function compareNumber(expected: number, actualText: string): NumericCompareResult {
  const json = extractJsonValue(actualText);
  let actual: number | null = null;
  if (json && typeof json === 'object' && 'answer' in (json as Record<string, unknown>)) {
    const a = (json as Record<string, unknown>).answer;
    if (typeof a === 'number') actual = a;
    else if (typeof a === 'string' && /^-?\d+(\.\d+)?$/.test(a.trim())) actual = Number(a);
  }
  if (actual === null) {
    const m = actualText.match(/-?\d+(?:\.\d+)?/);
    if (m) actual = Number(m[0]);
  }
  if (actual === null) return { equal: false, similarity: 0, delta: Infinity };
  const delta = Math.abs(actual - expected);
  const equal = delta <= 1e-6;
  const similarity = equal ? 1 : Math.max(0, 1 - delta / Math.max(1, Math.abs(expected)));
  return { equal, similarity, delta };
}
