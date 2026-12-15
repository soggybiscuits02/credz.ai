/**
 * OpenAI-Sentinel-style pre-flight challenge (proof-of-work + requirements
 * token) used by Engine A for consumer web sessions.
 *
 * Shape mirrors the real ChatGPT web flow:
 *   1. GET  .../sentinel/chat-requirements  → { token, proofofwork: { required, seed, difficulty } }
 *   2. client finds nonce such that sha3_512(seed + nonce) starts with `difficulty`
 *   3. POST .../conversation with headers:
 *        openai-sentinel-chat-requirements-token: <token>
 *        openai-sentinel-proof-token: base64url({ seed, difficulty, nonce, ts })
 */
import { createHash } from 'node:crypto';
import { sha3_512Hex } from './util.js';

export interface PowChallenge {
  required: boolean;
  seed: string;
  difficulty: string;
}

export interface PowSolution {
  seed: string;
  difficulty: string;
  nonce: string;
  ts: number;
}

export function makePowChallenge(seed: string, difficulty = '0000'): PowChallenge {
  return { required: true, seed, difficulty };
}

/** Solve the proof-of-work: smallest nonce (decimal string) whose digest has the prefix. */
export function solvePow(seed: string, difficulty: string, maxIterations = 5_000_000): string {
  for (let i = 0; i < maxIterations; i++) {
    const nonce = i.toString();
    if (sha3_512Hex(seed + nonce).startsWith(difficulty)) return nonce;
  }
  throw new Error(`failed to solve pow for difficulty ${difficulty}`);
}

export function verifyPow(seed: string, difficulty: string, nonce: string): boolean {
  if (!/^\d+$/.test(nonce)) return false;
  return sha3_512Hex(seed + nonce).startsWith(difficulty);
}

export function encodePowToken(sol: PowSolution): string {
  return Buffer.from(JSON.stringify(sol), 'utf8').toString('base64url');
}

export function decodePowToken(token: string): PowSolution | null {
  try {
    const raw = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as Partial<PowSolution>;
    if (typeof raw.seed !== 'string' || typeof raw.difficulty !== 'string' || typeof raw.nonce !== 'string') return null;
    if (typeof raw.ts !== 'number') return null;
    return { seed: raw.seed, difficulty: raw.difficulty, nonce: raw.nonce, ts: raw.ts };
  } catch {
    return null;
  }
}

/** Verify a sentinel proof token against the expected seed/difficulty and freshness. */
export function verifySentinelProof(
  token: string,
  expectedSeed: string,
  expectedDifficulty: string,
  maxAgeMs = 10 * 60 * 1000,
): boolean {
  const sol = decodePowToken(token);
  if (!sol) return false;
  if (sol.seed !== expectedSeed || sol.difficulty !== expectedDifficulty) return false;
  if (Date.now() - sol.ts > maxAgeMs) return false;
  return verifyPow(sol.seed, sol.difficulty, sol.nonce);
}

/** Random challenge seed. */
export function randomSeed(): string {
  return createHash('sha256').update(`${Date.now()}:${Math.random()}`).digest('hex').slice(0, 32);
}
