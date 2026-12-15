/**
 * Token counting + slicing utilities built on gpt-tokenizer (o200k/cl100k
 * compatible BPE). Used for billing estimates, context budgeting and
 * MapReduce chunking.
 */
import { countTokens as gptCountTokens, encode, decode } from 'gpt-tokenizer';

export function countTokens(text: string): number {
  if (!text) return 0;
  try {
    return gptCountTokens(text);
  } catch {
    return Math.ceil(text.length / 4);
  }
}

export function encodeTokens(text: string): number[] {
  try {
    return encode(text);
  } catch {
    return [];
  }
}

export function decodeTokens(tokens: number[]): string {
  return decode(tokens);
}

/** Slice text to a token budget from the start (lossy on word boundaries only for huge texts). */
export function truncateToTokens(text: string, maxTokens: number): string {
  if (countTokens(text) <= maxTokens) return text;
  const tokens = encodeTokens(text);
  return decodeTokens(tokens.slice(0, Math.max(1, maxTokens)));
}

/**
 * Split text into overlapping chunks of at most `chunkTokens` tokens.
 * Overlap preserves cross-boundary context for MapReduce summarisation.
 */
export function chunkTextByTokens(text: string, chunkTokens: number, overlapTokens = 256): string[] {
  const tokens = encodeTokens(text);
  if (tokens.length <= chunkTokens) return [text];
  const chunks: string[] = [];
  const step = Math.max(1, chunkTokens - overlapTokens);
  for (let start = 0; start < tokens.length; start += step) {
    const slice = tokens.slice(start, start + chunkTokens);
    const piece = decodeTokens(slice);
    if (piece.trim().length > 0) chunks.push(piece);
    if (start + chunkTokens >= tokens.length) break;
  }
  return chunks;
}

/** Approximate tokens for a messages array (adds per-message framing overhead). */
export function estimateMessagesTokens(messages: unknown[]): number {
  let total = 0;
  for (const m of messages) {
    const content = (m as { content?: unknown }).content;
    let text = '';
    if (typeof content === 'string') text = content;
    else if (Array.isArray(content)) {
      text = content.map((p) => (typeof p === 'string' ? p : typeof (p as { text?: string })?.text === 'string' ? (p as { text: string }).text : '')).join('\n');
    } else if (content && typeof content === 'object') {
      text = JSON.stringify(content);
    }
    total += countTokens(text) + 4;
  }
  return total;
}
