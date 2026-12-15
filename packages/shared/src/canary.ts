/**
 * Canary honeypot corpus.
 *
 * A canary is a deterministic data-processing prompt whose exact answer is
 * computed by the protocol at injection time. Canaries are compiled and
 * dispatched exactly like normal buyer tasks so a staker node cannot tell
 * which queued task is an audit. A node that swaps the frontier model for a
 * cheap local model will fail the structural / similarity check and be
 * slashed.
 *
 * Every generator is pure and deterministic given a numeric seed so the same
 * seed always yields the same prompt + ground truth (useful for replay tests).
 */
import type { ChatMessage } from './openai.js';
import { compareJson, compareNumber, extractJsonValue, textSimilarity } from './similarity.js';
import { CANARY_SIMILARITY_THRESHOLD } from './constants.js';

export type CanaryCategory =
  | 'structured_extraction'
  | 'record_sorting'
  | 'filtering'
  | 'arithmetic'
  | 'string_transform'
  | 'json_transform'
  | 'counting';

export interface CanaryCase {
  id: string;
  category: CanaryCategory;
  seed: number;
  /** Prompt messages in OpenAI chat format (compiled by the router like any task). */
  messages: ChatMessage[];
  /** Expected parsed JSON answer. */
  expected: unknown;
  /** Comparison mode. */
  compare: 'json' | 'number';
  expectedNumber?: number;
}

export interface CanaryEvaluation {
  passed: boolean;
  similarity: number;
  mismatches: string[];
  reason: string;
  /** True when the response parsed as JSON at all (structure check). */
  parsedJson: boolean;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const int = (rng: () => number, min: number, max: number): number => Math.floor(rng() * (max - min + 1)) + min;
const pick = <T>(rng: () => number, arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)];

const NOUNS = [
  'anchor', 'beacon', 'cactus', 'delta', 'ember', 'falcon', 'garnet', 'harbor', 'island', 'juniper',
  'kernel', 'lantern', 'meadow', 'nebula', 'opal', 'prairie', 'quartz', 'rivet', 'saffron', 'timber',
  'umbra', 'vessel', 'willow', 'xenon', 'yarrow', 'zephyr', 'acorn', 'bramble', 'canyon', 'drift',
] as const;

const ADJECTIVES = [
  'amber', 'brisk', 'calm', 'dusky', 'eager', 'faint', 'golden', 'hollow', 'ivory', 'jolly',
  'keen', 'lucid', 'mellow', 'noble', 'olive', 'pale', 'quick', 'round', 'silver', 'terse',
  'urban', 'vivid', 'warm', 'young', 'zesty',
] as const;

const CITIES = [
  'Alder', 'Bramwell', 'Cinder', 'Dunmore', 'Easton', 'Fairhaven', 'Glenrock', 'Hollis', 'Ivywood',
  'Jasper', 'Kestrel', 'Linden', 'Marlow', 'Northgate', 'Oakhurst', 'Pinecrest', 'Quarry', 'Redcliff',
  'Stonebridge', 'Thornfield',
] as const;

const SYSTEM_DATA_ENGINE =
  'You are a precise data processing engine. Follow the instruction exactly and return ONLY valid JSON with no prose.';

function dataPrompt(task: string): ChatMessage[] {
  return [
    { role: 'system', content: SYSTEM_DATA_ENGINE },
    { role: 'user', content: task },
  ];
}

function alnum(rng: () => number, len: number): string {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < len; i++) out += chars[Math.floor(rng() * chars.length)];
  return out;
}

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

function genStructuredExtraction(seed: number): CanaryCase {
  const rng = mulberry32(seed);
  const n = int(rng, 3, 5);
  const items: Array<{ sku: string; name: string; price: number; qty: number }> = [];
  const used = new Set<string>();
  for (let i = 0; i < n; i++) {
    let name = `${pick(rng, ADJECTIVES)} ${pick(rng, NOUNS)}`;
    while (used.has(name)) name = `${pick(rng, ADJECTIVES)} ${pick(rng, NOUNS)}`;
    used.add(name);
    items.push({
      sku: `SKU-${int(rng, 1000, 9999)}`,
      name,
      price: int(rng, 3, 90) + int(rng, 0, 99) / 100,
      qty: int(rng, 1, 9),
    });
  }
  const total = Math.round(items.reduce((s, it) => s + it.price * it.qty, 0) * 100) / 100;
  const lines = items.map((it) => `- ${it.sku}: ${it.name}, unit price $${it.price.toFixed(2)}, quantity ${it.qty}`);
  const task =
    `Extract every line item from the invoice text below into JSON. For each item return sku, name, price (unit price as a number) and qty. Also compute total as the sum of price * qty, rounded to 2 decimals.\n\n` +
    `Return exactly this shape: {"items":[{"sku":"...","name":"...","price":0,"qty":0}],"total":0}\n\n` +
    `Invoice:\n${lines.join('\n')}`;
  const expected = {
    items: items.map((it) => ({ sku: it.sku, name: it.name, price: it.price, qty: it.qty })),
    total,
  };
  return {
    id: `canary_extract_${seed}`,
    category: 'structured_extraction',
    seed,
    messages: dataPrompt(task),
    expected,
    compare: 'json',
  };
}

function genRecordSorting(seed: number): CanaryCase {
  const rng = mulberry32(seed);
  const n = int(rng, 5, 7);
  const records: Array<{ id: string; score: number }> = [];
  const ids = new Set<string>();
  for (let i = 0; i < n; i++) {
    let id = `R${int(rng, 10, 99)}`;
    while (ids.has(id)) id = `R${int(rng, 10, 99)}`;
    ids.add(id);
    records.push({ id, score: int(rng, 10, 980) });
  }
  const sorted = [...records].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const task =
    `Sort the records below by score in DESCENDING order (highest first). If two scores tie, break the tie by id ascending. ` +
    `Return JSON: {"sorted":[{"id":"...","score":0}]}\n\n` +
    `Records: ${JSON.stringify(records)}`;
  return {
    id: `canary_sort_${seed}`,
    category: 'record_sorting',
    seed,
    messages: dataPrompt(task),
    expected: { sorted },
    compare: 'json',
  };
}

function genFiltering(seed: number): CanaryCase {
  const rng = mulberry32(seed);
  const n = int(rng, 6, 8);
  const threshold = int(rng, 40, 80);
  const rows: Array<{ city: string; region: string; value: number }> = [];
  const used = new Set<string>();
  while (rows.length < n) {
    const city = pick(rng, CITIES);
    if (used.has(city)) continue;
    used.add(city);
    rows.push({ city, region: pick(rng, ['north', 'south', 'east', 'west'] as const), value: int(rng, 10, 99) });
  }
  const targetRegion = pick(rng, ['north', 'south', 'east', 'west'] as const);
  const selected = rows
    .filter((r) => r.value > threshold && r.region === targetRegion)
    .map((r) => r.city)
    .sort();
  const task =
    `From the table below, select the cities where value is greater than ${threshold} AND region equals "${targetRegion}". ` +
    `Return the matching city names sorted alphabetically as JSON: {"cities":["..."]}\n\n` +
    `Table:\n${rows.map((r) => `- ${r.city} | ${r.region} | ${r.value}`).join('\n')}`;
  return {
    id: `canary_filter_${seed}`,
    category: 'filtering',
    seed,
    messages: dataPrompt(task),
    expected: { cities: selected },
    compare: 'json',
  };
}

function genArithmetic(seed: number): CanaryCase {
  const rng = mulberry32(seed);
  const a = int(rng, 12, 48);
  const b = int(rng, 3, 12);
  const c = int(rng, 5, 60);
  const d = int(rng, 2, 9);
  // (a*b + c) * d  → single integer answer
  const answer = (a * b + c) * d;
  const task =
    `Compute the following expression step by step: (${a} * ${b} + ${c}) * ${d}. ` +
    `Return ONLY JSON of the form {"answer": <number>}.`;
  return {
    id: `canary_math_${seed}`,
    category: 'arithmetic',
    seed,
    messages: dataPrompt(task),
    expected: { answer },
    compare: 'number',
    expectedNumber: answer,
  };
}

function genStringTransform(seed: number): CanaryCase {
  const rng = mulberry32(seed);
  const token = alnum(rng, int(rng, 8, 12));
  const reversed = token.split('').reverse().join('');
  const upper = reversed.toUpperCase();
  const task =
    `Take the string "${token}". Reverse it, then convert the result to uppercase. ` +
    `Return ONLY JSON: {"result":"..."}`;
  return {
    id: `canary_string_${seed}`,
    category: 'string_transform',
    seed,
    messages: dataPrompt(task),
    expected: { result: upper },
    compare: 'json',
  };
}

function genJsonTransform(seed: number): CanaryCase {
  const rng = mulberry32(seed);
  const factor = int(rng, 2, 5);
  const input = {
    entries: Array.from({ length: int(rng, 3, 4) }, (_, i) => ({
      key: `${pick(rng, NOUNS)}_${i + 1}`,
      amount: int(rng, 4, 40),
    })),
    note: pick(rng, ['archive', 'revision', 'draft', 'snapshot'] as const),
  };
  const expected = {
    entries: input.entries.map((e) => ({ key: e.key, amount: e.amount * factor })),
    note: input.note.toUpperCase(),
    count: input.entries.length,
  };
  const task =
    `Transform the JSON document below: multiply every entry amount by ${factor}, uppercase the note field, and add a count field with the number of entries. ` +
    `Return ONLY the transformed JSON object: {"entries":[{"key":"...","amount":0}],"note":"...","count":0}\n\n` +
    `Input: ${JSON.stringify(input)}`;
  return {
    id: `canary_transform_${seed}`,
    category: 'json_transform',
    seed,
    messages: dataPrompt(task),
    expected,
    compare: 'json',
  };
}

function genCounting(seed: number): CanaryCase {
  const rng = mulberry32(seed);
  const sentenceCount = int(rng, 4, 6);
  const sentences: string[] = [];
  const targetWord = pick(rng, ['maple', 'river', 'brick', 'cloud', 'stone'] as const);
  // Ensure deterministic count by explicit insertion
  const occurrences: number[] = [];
  for (let i = 0; i < sentenceCount; i++) {
    const occ = int(rng, 0, 3);
    occurrences.push(occ);
    const words = Array.from({ length: 4 }, () => pick(rng, NOUNS)).concat(Array(occ).fill(targetWord));
    // shuffle deterministically
    for (let j = words.length - 1; j > 0; j--) {
      const k = Math.floor(rng() * (j + 1));
      [words[j], words[k]] = [words[k], words[j]];
    }
    sentences.push(words.join(' ') + '.');
  }
  const total = occurrences.reduce((a, b) => a + b, 0);
  const task =
    `Count how many times the word "${targetWord}" appears in the text below (case-insensitive, whole word only). ` +
    `Return ONLY JSON: {"count": <number>}\n\nText:\n${sentences.join(' ')}`;
  return {
    id: `canary_count_${seed}`,
    category: 'counting',
    seed,
    messages: dataPrompt(task),
    expected: { count: total },
    compare: 'json',
  };
}

const GENERATORS: Array<(seed: number) => CanaryCase> = [
  genStructuredExtraction,
  genRecordSorting,
  genFiltering,
  genArithmetic,
  genStringTransform,
  genJsonTransform,
  genCounting,
];

/** Build a canary case for the given category/seed (default: hash of seed). */
export function buildCanary(category: CanaryCategory | 'mixed', seed: number): CanaryCase {
  if (category === 'mixed') {
    const idx = Math.abs(seed) % GENERATORS.length;
    return GENERATORS[idx](seed);
  }
  switch (category) {
    case 'structured_extraction':
      return genStructuredExtraction(seed);
    case 'record_sorting':
      return genRecordSorting(seed);
    case 'filtering':
      return genFiltering(seed);
    case 'arithmetic':
      return genArithmetic(seed);
    case 'string_transform':
      return genStringTransform(seed);
    case 'json_transform':
      return genJsonTransform(seed);
    case 'counting':
      return genCounting(seed);
  }
}

export const CANARY_CATEGORIES: CanaryCategory[] = [
  'structured_extraction',
  'record_sorting',
  'filtering',
  'arithmetic',
  'string_transform',
  'json_transform',
  'counting',
];

/** Evaluate a node's response against the canary ground truth. */
export function evaluateCanary(c: CanaryCase, responseText: string): CanaryEvaluation {
  if (c.compare === 'number' && typeof c.expectedNumber === 'number') {
    const num = compareNumber(c.expectedNumber, responseText);
    const passed = num.equal;
    return {
      passed,
      similarity: num.similarity,
      mismatches: passed ? [] : [`expected ${c.expectedNumber}, delta ${num.delta}`],
      reason: passed ? 'numeric match' : 'numeric mismatch',
      parsedJson: extractJsonValue(responseText) !== null,
    };
  }
  const json = extractJsonValue(responseText);
  if (json === null) {
    const sim = textSimilarity(responseText, JSON.stringify(c.expected));
    const passed = sim >= CANARY_SIMILARITY_THRESHOLD;
    return {
      passed,
      similarity: sim,
      mismatches: passed ? [] : ['response did not parse as JSON'],
      reason: passed ? 'text similarity above threshold' : 'unparseable JSON response',
      parsedJson: false,
    };
  }
  const cmp = compareJson(c.expected, json);
  if (cmp.equal) {
    return { passed: true, similarity: 1, mismatches: [], reason: 'exact structural match', parsedJson: true };
  }
  const sim = textSimilarity(JSON.stringify(json), JSON.stringify(c.expected));
  const passed = sim >= CANARY_SIMILARITY_THRESHOLD;
  return {
    passed,
    similarity: sim,
    mismatches: cmp.mismatches,
    reason: passed ? 'similarity above threshold' : 'ground-truth mismatch',
    parsedJson: true,
  };
}
