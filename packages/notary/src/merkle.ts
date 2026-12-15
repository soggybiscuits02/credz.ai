/**
 * Append-only Merkle log (RFC-6962-style tree hashing with domain separation)
 * used by the notary for inclusion proofs over notarized transcript
 * statements.
 *
 * The tree is "duplicate-last" (Bitcoin style): an odd node at any layer is
 * paired with itself. Roots and audit paths for any prefix size are computed
 * on demand, so a checkpoint root for size N stays stable as the log grows.
 */
import type { Hex } from 'viem';
import { leafHashOf, nodeHash } from './hash.js';
import type { TranscriptStatement } from './types.js';

const ZERO_ROOT = `0x${'0'.repeat(64)}` as Hex;

export class MerkleLog {
  private leaves: Hex[] = [];

  get size(): number {
    return this.leaves.length;
  }

  get root(): Hex {
    return this.rootAt(this.leaves.length);
  }

  append(statement: TranscriptStatement): { leafIndex: number; leafHash: Hex } {
    const leafHash = leafHashOf(statement);
    const idx = this.leaves.length;
    this.leaves.push(leafHash);
    return { leafIndex: idx, leafHash };
  }

  /** Append a raw precomputed leaf hash (used when replaying persisted logs). */
  appendLeaf(leafHash: Hex): number {
    this.leaves.push(leafHash);
    return this.leaves.length - 1;
  }

  leaf(i: number): Hex {
    const l = this.leaves[i];
    if (!l) throw new Error(`leaf ${i} out of range`);
    return l;
  }

  private layersAt(size: number): Hex[][] {
    const first = this.leaves.slice(0, size);
    if (first.length === 0) return [[]];
    const layers: Hex[][] = [first];
    let layer = first;
    while (layer.length > 1) {
      const next: Hex[] = [];
      for (let i = 0; i < layer.length; i += 2) {
        const left = layer[i];
        const right = i + 1 < layer.length ? layer[i + 1] : layer[i];
        next.push(nodeHash(left, right));
      }
      layers.push(next);
      layer = next;
    }
    return layers;
  }

  rootAt(size: number): Hex {
    if (size <= 0) return ZERO_ROOT;
    const layers = this.layersAt(size);
    return layers[layers.length - 1][0] ?? ZERO_ROOT;
  }

  /** Merkle audit path for leaf `index` in the tree of prefix `size`. */
  auditPath(index: number, size: number = this.leaves.length): Hex[] {
    if (index < 0 || index >= size || size > this.leaves.length) {
      throw new Error(`leaf index ${index} out of range for size ${size}`);
    }
    const layers = this.layersAt(size);
    const proof: Hex[] = [];
    let idx = index;
    for (let level = 0; level < layers.length - 1; level++) {
      const layer = layers[level];
      const sib = idx % 2 === 0 ? idx + 1 : idx - 1;
      // Duplicate-last: a node with no sibling is paired with itself, so the
      // proof carries the node's own hash and the verifier folds hash(x, x).
      proof.push(sib >= 0 && sib < layer.length ? layer[sib] : layer[idx]);
      idx = Math.floor(idx / 2);
    }
    return proof;
  }
}

/**
 * Verify an inclusion proof against a root. In duplicate-last trees a node
 * whose sibling falls outside the layer carries its own hash in the proof,
 * so `hash(x, x)` is naturally produced by the left/right fold.
 */
export function verifyInclusion(leafHash: Hex, auditPath: Hex[], index: number, root: Hex): boolean {
  let computed = leafHash;
  let idx = index;
  for (const sib of auditPath) {
    computed = idx % 2 === 0 ? nodeHash(computed, sib) : nodeHash(sib, computed);
    idx = Math.floor(idx / 2);
  }
  return computed.toLowerCase() === root.toLowerCase();
}
