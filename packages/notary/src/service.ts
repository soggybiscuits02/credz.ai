/**
 * NotaryService — append-only, signed transcript log.
 *
 * The notary key signs checkpoints (EIP-712 `NotaryCheckpoint`) over the
 * Merkle root of all notarized statements, and issues receipts that bind a
 * statement hash to a leaf in the log. Anyone holding only the notary's
 * public address and a statement can re-verify: (1) receipt signature,
 * (2) Merkle inclusion, (3) statement fields (e.g. `activeSubscription`).
 */
import {
  type Address,
  type Hex,
  recoverTypedDataAddress,
  verifyTypedData,
} from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { NOTARY_DOMAIN_NAME, NOTARY_DOMAIN_VERSION, canonicalJson } from '@credz/shared';
import { MerkleLog, verifyInclusion } from './merkle.js';
import { leafHashOf, statementHash } from './hash.js';
import type {
  InclusionProof,
  NotarizeRequest,
  NotaryCheckpoint,
  NotaryReceipt,
  TranscriptStatement,
} from './types.js';

export const CHECKPOINT_TYPES = {
  Checkpoint: [
    { name: 'logId', type: 'string' },
    { name: 'seq', type: 'uint256' },
    { name: 'root', type: 'bytes32' },
    { name: 'treeSize', type: 'uint256' },
  ],
} as const;

export const RECEIPT_TYPES = {
  Receipt: [
    { name: 'logId', type: 'string' },
    { name: 'leafIndex', type: 'uint256' },
    { name: 'leafHash', type: 'bytes32' },
    { name: 'checkpointSeq', type: 'uint256' },
  ],
} as const;

export interface NotaryDomain {
  name: string;
  version: string;
  chainId: number;
  verifyingContract: Address;
}

export function notaryTypedDomain(chainId: number, verifyingContract: Address): NotaryDomain {
  return { name: NOTARY_DOMAIN_NAME, version: NOTARY_DOMAIN_VERSION, chainId, verifyingContract };
}

export interface NotaryConfig {
  privateKey?: Hex;
  logId?: string;
  chainId?: number;
  /** Address used as the EIP-712 verifyingContract (the notary wallet address by default). */
  address?: Address;
}

const STATEMENT_KINDS = new Set(['tls_transcript', 'session_registration', 'quota_challenge']);
const HEX32 = /^0x?[0-9a-fA-F]{64}$/;

export function validateStatement(s: TranscriptStatement): string | null {
  if (!s || s.v !== 1) return 'unsupported statement version';
  if (!STATEMENT_KINDS.has(s.kind)) return `unknown statement kind: ${String(s.kind)}`;
  if (typeof s.provider !== 'string' || s.provider.length === 0) return 'missing provider';
  if (typeof s.url !== 'string' || !/^https?:\/\//.test(s.url)) return 'invalid url';
  if (typeof s.method !== 'string' || s.method.length === 0) return 'missing method';
  if (!HEX32.test('0x' + s.requestHash.replace(/^0x/, ''))) return 'invalid requestHash';
  if (!HEX32.test('0x' + s.responseHash.replace(/^0x/, ''))) return 'invalid responseHash';
  if (!HEX32.test('0x' + s.serverCertSpkiHash.replace(/^0x/, ''))) return 'invalid serverCertSpkiHash';
  if (!Number.isInteger(s.status) || s.status < 100 || s.status > 599) return 'invalid status';
  if (typeof s.notarizedAtMs !== 'number' || s.notarizedAtMs <= 0) return 'invalid notarizedAtMs';
  if (typeof s.nonce !== 'string' || s.nonce.length < 8) return 'invalid nonce';
  return null;
}

export class NotaryService {
  readonly address: Address;
  readonly logId: string;
  readonly chainId: number;
  private readonly account: ReturnType<typeof privateKeyToAccount>;
  private readonly log = new MerkleLog();
  private readonly statements: TranscriptStatement[] = [];
  private readonly checkpoints: NotaryCheckpoint[] = [];
  /** In-memory dedupe of leaf hashes to reject replayed statements. */
  private readonly seenLeaves = new Set<string>();
  private readonly domain: NotaryDomain;

  constructor(config: NotaryConfig = {}) {
    const pk = config.privateKey ?? generatePrivateKey();
    this.account = privateKeyToAccount(pk);
    this.address = config.address ?? this.account.address;
    this.logId = config.logId ?? 'credz-notary';
    this.chainId = config.chainId ?? 8453;
    this.domain = notaryTypedDomain(this.chainId, this.address);
  }

  get size(): number {
    return this.log.size;
  }

  get latestCheckpoint(): NotaryCheckpoint | null {
    return this.checkpoints[this.checkpoints.length - 1] ?? null;
  }

  /** Notarize a transcript statement; returns a signed receipt with inclusion proof. */
  async notarize(req: NotarizeRequest): Promise<{ receipt: NotaryReceipt; proof: InclusionProof }> {
    const { statement } = req;
    const err = validateStatement(statement);
    if (err) throw new Error(`invalid statement: ${err}`);
    const leafHash = leafHashOf(statement);
    if (this.seenLeaves.has(leafHash.toLowerCase())) {
      throw new Error('duplicate statement: leaf already notarized');
    }
    this.seenLeaves.add(leafHash.toLowerCase());
    const { leafIndex } = this.log.append(statement);
    this.statements.push(statement);

    const cp = await this.issueCheckpoint();
    const receipt = await this.signReceipt(leafIndex, leafHash, cp.seq);
    const proof = this.buildProof(leafIndex);
    return { receipt, proof };
  }

  private async issueCheckpoint(): Promise<NotaryCheckpoint> {
    const seq = this.checkpoints.length + 1;
    const root = this.log.root;
    const treeSize = this.log.size;
    const signature = await this.account.signTypedData({
      domain: this.domain,
      types: CHECKPOINT_TYPES,
      primaryType: 'Checkpoint',
      message: { logId: this.logId, seq: BigInt(seq), root, treeSize: BigInt(treeSize) },
    });
    const cp: NotaryCheckpoint = {
      logId: this.logId,
      seq,
      root,
      treeSize,
      signature,
      timestampMs: Date.now(),
    };
    this.checkpoints.push(cp);
    return cp;
  }

  private async signReceipt(leafIndex: number, leafHash: Hex, checkpointSeq: number): Promise<NotaryReceipt> {
    const cp = this.checkpoints[checkpointSeq - 1];
    const signature = await this.account.signTypedData({
      domain: this.domain,
      types: RECEIPT_TYPES,
      primaryType: 'Receipt',
      message: {
        logId: this.logId,
        leafIndex: BigInt(leafIndex),
        leafHash,
        checkpointSeq: BigInt(checkpointSeq),
      },
    });
    return {
      v: 1,
      logId: this.logId,
      leafIndex,
      leafHash,
      root: cp.root,
      checkpointSeq,
      signature,
      issuedAtMs: Date.now(),
    };
  }

  buildProof(leafIndex: number): InclusionProof {
    const leafHash = this.log.leaf(leafIndex);
    const treeSize = this.log.size;
    const root = this.log.root;
    const auditPath = this.log.auditPath(leafIndex, treeSize);
    const cp: NotaryCheckpoint =
      this.latestCheckpoint && this.latestCheckpoint.treeSize === treeSize
        ? this.latestCheckpoint
        : { logId: this.logId, seq: this.checkpoints.length, root, treeSize, signature: '0x' as Hex, timestampMs: Date.now() };
    return { leafIndex, leafHash, auditPath, root, treeSize, checkpoint: cp };
  }

  getStatement(leafIndex: number): TranscriptStatement | null {
    return this.statements[leafIndex] ?? null;
  }

  getCheckpoint(seq?: number): NotaryCheckpoint | null {
    if (seq === undefined) return this.latestCheckpoint;
    return this.checkpoints[seq - 1] ?? null;
  }

  /** Verify a receipt signature and its bound leaf hash. */
  async verifyReceipt(receipt: NotaryReceipt, statement?: TranscriptStatement): Promise<boolean> {
    if (statement && leafHashOf(statement).toLowerCase() !== receipt.leafHash.toLowerCase()) return false;
    try {
      return await verifyTypedData({
        address: this.address,
        domain: this.domain,
        types: RECEIPT_TYPES,
        primaryType: 'Receipt',
        message: {
          logId: receipt.logId,
          leafIndex: BigInt(receipt.leafIndex),
          leafHash: receipt.leafHash,
          checkpointSeq: BigInt(receipt.checkpointSeq),
        },
        signature: receipt.signature,
      });
    } catch {
      return false;
    }
  }

  /** Verify a checkpoint signature. */
  async verifyCheckpoint(cp: NotaryCheckpoint): Promise<boolean> {
    try {
      return await verifyTypedData({
        address: this.address,
        domain: this.domain,
        types: CHECKPOINT_TYPES,
        primaryType: 'Checkpoint',
        message: { logId: cp.logId, seq: BigInt(cp.seq), root: cp.root, treeSize: BigInt(cp.treeSize) },
        signature: cp.signature,
      });
    } catch {
      return false;
    }
  }

  /** Full verification: statement → leaf → inclusion → root → checkpoint signature. */
  async verifyStatement(statement: TranscriptStatement, proof: InclusionProof): Promise<boolean> {
    if (validateStatement(statement)) return false;
    if (leafHashOf(statement).toLowerCase() !== proof.leafHash.toLowerCase()) return false;
    if (proof.checkpoint.root.toLowerCase() !== proof.root.toLowerCase()) return false;
    if (!verifyInclusion(proof.leafHash, proof.auditPath, proof.leafIndex, proof.root)) return false;
    return this.verifyCheckpoint(proof.checkpoint);
  }
}

export { recoverTypedDataAddress };
