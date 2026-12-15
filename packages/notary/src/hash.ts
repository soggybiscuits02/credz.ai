import { createHash } from 'node:crypto';
import type { Hex } from 'viem';
import { canonicalJson } from '@credz/shared';
import type { TranscriptStatement } from './types.js';

export function sha256hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export function emptyBodyHash(): string {
  return sha256hex('');
}

/** Hash a transcript statement without its nonce-insensitive parts (all fields). */
export function statementHash(statement: unknown): Hex {
  return (`0x${createHash('sha256').update(canonicalJson(statement)).digest('hex')}`) as Hex;
}

/** Leaf hash for the notary Merkle log: sha256(0x00 || canonicalJson(statement)) */
export function leafHashOf(statement: TranscriptStatement): Hex {
  return (`0x${sha256hex(Buffer.concat([Buffer.from([0x00]), Buffer.from(canonicalJson(statement))]))}`) as Hex;
}

/** Node hash: sha256(0x01 || left || right) — RFC 6962 domain separation. */
export function nodeHash(left: Hex, right: Hex): Hex {
  return (`0x${sha256hex(Buffer.concat([Buffer.from([0x01]), Buffer.from(left.slice(2), 'hex'), Buffer.from(right.slice(2), 'hex')]))}`) as Hex;
}
