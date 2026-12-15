/**
 * zkTLS attestation layer — types.
 *
 * In production, a TLSNotary/Reclaim-style MPC-TLS oracle co-signs the
 * provider TLS session with the node and emits a `TranscriptStatement`
 * attesting: "this exact request was sent to this exact provider endpoint and
 * produced this exact response, under a certificate chain whose SPKI hashes
 * to `serverCertSpkiHash`". The statement never reveals session cookies or
 * message contents (only salted hashes).
 *
 * This package implements the protocol boundary: the statement schema, the
 * append-only notary log, signed receipts with Merkle inclusion proofs, and
 * the HTTP service + client. Any MPC-TLS oracle can feed statements into the
 * same interface — see `TranscriptAttestor`.
 */
import type { Hex } from 'viem';

export type StatementKind = 'tls_transcript' | 'session_registration' | 'quota_challenge';

export interface TranscriptStatement {
  v: 1;
  kind: StatementKind;
  /** Provider identifier, e.g. "openai", "anthropic", "copilot", "credz-mock". */
  provider: string;
  /** Exact request URL (scheme://host/path?query). */
  url: string;
  method: string;
  /** sha256 hex of request body (or empty-string hash for GET). */
  requestHash: string;
  /** HTTP status code observed from the provider. */
  status: number;
  /** sha256 hex of response body bytes. */
  responseHash: string;
  /** sha256 hex of the DER SPKI of the upstream TLS server leaf cert. */
  serverCertSpkiHash: string;
  /**
   * Upstream-produced proof over the transcript (e.g. the provider gateway
   * signing `requestHash|responseHash|status`). Optional for public GETs
   * where the TLS transcript itself is the evidence.
   */
  transcriptSig?: Hex;
  notarizedAtMs: number;
  /** Random 128-bit nonce to prevent receipt replay across statements. */
  nonce: string;
  /** Opaque extra claims, e.g. { activeSubscription: true, accountHash }. */
  claims?: Record<string, string | number | boolean>;
}

export interface NotaryReceipt {
  v: 1;
  logId: string;
  leafIndex: number;
  leafHash: Hex;
  /** Root at issue time (checkpoint root). */
  root: Hex;
  checkpointSeq: number;
  /** ECDSA signature by the notary key over the receipt body. */
  signature: Hex;
  issuedAtMs: number;
}

export interface NotaryCheckpoint {
  logId: string;
  seq: number;
  root: Hex;
  treeSize: number;
  /** Notary ECDSA signature over (logId, seq, root, treeSize). */
  signature: Hex;
  timestampMs: number;
}

export interface InclusionProof {
  leafIndex: number;
  leafHash: Hex;
  auditPath: Hex[];
  root: Hex;
  treeSize: number;
  checkpoint: NotaryCheckpoint;
}

export interface NotarizeRequest {
  statement: TranscriptStatement;
  /** Optional client (node/minter) signature over statement hash. */
  clientSig?: Hex;
  clientAddress?: string;
}
