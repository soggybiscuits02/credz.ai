/**
 * Attestation types — AWS Nitro Enclave attestation documents and the
 * verified view of them.
 */

/** Raw Nitro attestation document payload (decoded CBOR). */
export interface NitroAttestationPayload {
  module_id: string;
  digest: 'SHA384';
  timestamp: number;
  /** PCR index (0..) → measurement bytes. */
  pcrs: Record<string, Uint8Array>;
  /** Leaf certificate (DER). */
  certificate: Uint8Array;
  /** Intermediate certificates, DER, ordered toward the root. */
  cabundle: Uint8Array[];
  /** Optional request-bound public key (e.g. the enclave's ephemeral HPKE key). */
  user_data?: Uint8Array | null;
  nonce?: Uint8Array | null;
  public_key?: Uint8Array | null;
}

export interface VerifyAttestationOptions {
  /** Trusted root certificate (PEM or DER). */
  rootCert: string | Uint8Array;
  /** Expected PCR values, e.g. { '0': 'hex…', '1': 'hex…' }. */
  expectedPcrs?: Record<string, string>;
  /** Expected `user_data` bytes (e.g. the HPKE public key the buyer sealed to). */
  expectedUserData?: Uint8Array;
  /** Expected `nonce` bytes (freshness challenge the buyer supplied). */
  expectedNonce?: Uint8Array;
  /** Max allowed |now - timestamp| in ms (default 10 minutes). */
  maxTimeSkewMs?: number;
  /** Injectable clock for tests. */
  nowMs?: number;
}

export interface VerifiedAttestation {
  moduleId: string;
  timestampMs: number;
  pcrs: Record<string, string>;
  /** Hex of the leaf cert public key SPKI (identity of the enclave image). */
  leafSpkiSha384: string;
  userData?: Uint8Array;
  nonce?: Uint8Array;
  publicKey?: Uint8Array;
}

export class AttestationError extends Error {
  constructor(
    message: string,
    public readonly code:
      | 'malformed'
      | 'bad_signature'
      | 'untrusted_chain'
      | 'expired'
      | 'time_skew'
      | 'pcr_mismatch'
      | 'user_data_mismatch'
      | 'nonce_mismatch'
      | 'unsupported_alg',
  ) {
    super(message);
    this.name = 'AttestationError';
  }
}
