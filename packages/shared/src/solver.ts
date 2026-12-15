/**
 * Deterministic "LLM" answer engine for the mock provider.
 *
 * The mock provider stands in for OpenAI/Anthropic/Copilot upstreams in
 * development and CI. For known data-processing prompt shapes (which is what
 * the canary corpus emits), it computes the exact expected answer. For
 * arbitrary prompts it returns a deterministic summary so streaming,
 * tokenization, billing and verification paths are all exercised.
 */
import { extractJsonValue } from './similarity.js';

type Json = Record<string, unknown>;

function isJson(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function trySolveArithmetic(prompt: string): Json | null {
  const m = prompt.match(/Compute the following expression step by step:\s*\((\d+)\s*\*\s*(\d+)\s*\+\s*(\d+)\)\s*\*\s*(\d+)/i);
  if (!m) return null;
  const [, a, b, c, d] = m.map(Number) as unknown as [number, number, number, number, number];
  return { answer: (a * b + c) * d };
}

function trySolveExtraction(prompt: string): Json | null {
  if (!/Extract every line item from the invoice text below/i.test(prompt)) return null;
  const lines = prompt.split('\n');
  const items: Array<{ sku: string; name: string; price: number; qty: number }> = [];
  for (const line of lines) {
    const m = line.match(/^-\s*([A-Z]+-\d+):\s*([^,]+),\s*unit price \$(\d+(?:\.\d+)?),\s*quantity (\d+)/i);
    if (m) items.push({ sku: m[1], name: m[2].trim(), price: Number(m[3]), qty: Number(m[4]) });
  }
  if (items.length === 0) return null;
  const total = Math.round(items.reduce((s, it) => s + it.price * it.qty, 0) * 100) / 100;
  return { items, total };
}

function trySolveSort(prompt: string): Json | null {
  if (!/Sort the records below by score in DESCENDING order/i.test(prompt)) return null;
  const idx = prompt.indexOf('Records:');
  if (idx < 0) return null;
  const parsed = extractJsonValue(prompt.slice(idx + 'Records:'.length)) as unknown;
  if (!Array.isArray(parsed)) return null;
  const records = (parsed as Array<{ id: string; score: number }>).slice();
  records.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return { sorted: records };
}

function trySolveFilter(prompt: string): Json | null {
  const m = prompt.match(/select the cities where value is greater than (\d+) AND region equals "([a-z]+)"/i);
  if (!m) return null;
  const threshold = Number(m[1]);
  const region = m[2];
  const cities: string[] = [];
  for (const line of prompt.split('\n')) {
    const lm = line.match(/^-\s*([A-Za-z]+)\s*\|\s*([a-z]+)\s*\|\s*(\d+)/);
    if (lm && Number(lm[3]) > threshold && lm[2] === region) cities.push(lm[1]);
  }
  cities.sort();
  return { cities };
}

function trySolveString(prompt: string): Json | null {
  const m = prompt.match(/Take the string "([^"]+)"\.\s*Reverse it, then convert the result to uppercase/i);
  if (!m) return null;
  return { result: m[1].split('').reverse().join('').toUpperCase() };
}

function trySolveTransform(prompt: string): Json | null {
  const m = prompt.match(/multiply every entry amount by (\d+), uppercase the note field, and add a count field/i);
  if (!m) return null;
  const idx = prompt.indexOf('Input:');
  if (idx < 0) return null;
  const input = extractJsonValue(prompt.slice(idx + 'Input:'.length)) as Json | null;
  if (!input || !Array.isArray(input.entries)) return null;
  const factor = Number(m[1]);
  const entries = (input.entries as Array<{ key: string; amount: number }>).map((e) => ({
    key: e.key,
    amount: e.amount * factor,
  }));
  return { entries, note: String(input.note ?? '').toUpperCase(), count: entries.length };
}

function trySolveCount(prompt: string): Json | null {
  const m = prompt.match(/Count how many times the word "([^"]+)" appears in the text below/i);
  if (!m) return null;
  const idx = prompt.indexOf('Text:');
  if (idx < 0) return null;
  const word = m[1].toLowerCase();
  const text = prompt.slice(idx + 'Text:'.length).toLowerCase();
  const words = text.match(/[a-z0-9]+/g) ?? [];
  return { count: words.filter((w) => w === word).length };
}

/** Try to solve a structured task; returns null if the prompt is not a known shape. */
export function solveStructured(prompt: string): Json | null {
  return (
    trySolveArithmetic(prompt) ??
    trySolveExtraction(prompt) ??
    trySolveSort(prompt) ??
    trySolveFilter(prompt) ??
    trySolveString(prompt) ??
    trySolveTransform(prompt) ??
    trySolveCount(prompt)
  );
}

/** Determine whether a prompt asks for JSON output. */
export function wantsJson(prompt: string): boolean {
  return /Return (ONLY|exactly)[^.]*JSON|Return ONLY the transformed JSON|Return ONLY valid JSON/i.test(prompt) || /Return ONLY JSON/i.test(prompt);
}

/** Generic deterministic fallback answer for arbitrary prompts. */
export function genericAnswer(prompt: string, model: string): string {
  const words = prompt.trim().split(/\s+/).slice(0, 24).join(' ');
  const h = Array.from(prompt).reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
  return `Model ${model} processed the request (${prompt.length} chars, checksum ${h}). Summary of input: ${words}`;
}

/** Produce the full answer text for a prompt, mimicking a real model's output. */
export function answerPrompt(prompt: string, model: string, forceJson = false): string {
  const solved = solveStructured(prompt);
  if (solved) {
    return forceJson ? JSON.stringify(solved) : '```json\n' + JSON.stringify(solved) + '\n```';
  }
  if (forceJson) {
    return JSON.stringify({ result: genericAnswer(prompt, model) });
  }
  return genericAnswer(prompt, model);
}
