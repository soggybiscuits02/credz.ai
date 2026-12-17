/**
 * Cryptographic primitives for the credz.ai protocol.
 *
 * - Sealed envelopes for the Encrypted Session Vault (X25519 ECDH + HKDF +
 *   AES-256-GCM; libsodium "sealed box" shape without an external dependency).
 * - EIP-712 SpendVoucher signing and recovery (buyer → router metering).
 * - Canonical JSON and HMAC attestations (notary receipts, slot leases).
 * - Merkle tree compatible with OpenZeppelin's MerkleProof (sorted pairs).
 */
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  generateKeyPairSync,
  hkdfSync,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import {
  keccak256,
  encodeAbiParameters,
  parseAbiParameters,
  getAddress,
  isAddress,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import {
  NOTARY_DOMAIN_NAME,
  NOTARY_DOMAIN_VERSION,
  VOUCHER_DOMAIN_NAME,
  VOUCHER_DOMAIN_VERSION,
} from './constants.js';

// ---------------------------------------------------------------------------
// Canonical JSON
// ---------------------------------------------------------------------------

/** Deterministic JSON: object keys sorted, bigints stringified. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(v: unknown): unknown {
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return v.map(sortValue);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(v as Record<string, unknown>).sort()) {
      const val = (v as Record<string, unknown>)[key];
      if (val !== undefined) out[key] = sortValue(val);
    }
    return out;
  }
  return v;
}



// ---------------------------------------------------------------------------
// Sealed envelopes (X25519 + HKDF-SHA256 + AES-256-GCM)
// ---------------------------------------------------------------------------

export interface KeyPairPem {
  publicKey: string; // SPKI PEM
  privateKey: string; // PKCS8 PEM
}

export function generateBoxKeyPair(): KeyPairPem {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  return {
    publicKey: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
    privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
  };
}

export interface SealedEnvelope {
  v: 1;
  alg: 'x25519-hkdf-sha256-aes256gcm';
  /** Ephemeral public key, base64 SPKI DER. */
  epk: string;
  /** 12-byte nonce, base64. */
  iv: string;
  /** Ciphertext including GCM auth tag, base64. */
  ct: string;
  /** Optional AAD string (bound but not encrypted). */
  aad?: string;
}

function deriveKey(shared: Buffer, salt: Buffer, info: string): Buffer {
  return Buffer.from(hkdfSync('sha256', shared, salt, Buffer.from(info), 32));
}

export function sealEnvelope(plaintext: string | Buffer, recipientPublicKeyPem: string, aad?: string): SealedEnvelope {
  const recipientPub = createPublicKey(recipientPublicKeyPem);
  const eph = generateKeyPairSync('x25519');
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: recipientPub });
  const salt = randomBytes(32);
  const key = deriveKey(shared, salt, 'credz-sealed-box-v1');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([
    cipher.update(Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext)),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const epk = eph.publicKey.export({ format: 'der', type: 'spki' });
  // Prepend salt to the envelope payload region by embedding it in the ciphertext
  // is unnecessary — we carry it in the iv field's prefix via a composite blob.
  // To keep the schema minimal we store salt+iv together: iv = base64(salt(32) || nonce(12)).
  const ivBlob = Buffer.concat([salt, iv]);
  return {
    v: 1,
    alg: 'x25519-hkdf-sha256-aes256gcm',
    epk: epk.toString('base64'),
    iv: ivBlob.toString('base64'),
    ct: ct.toString('base64'),
    ...(aad ? { aad } : {}),
  };
}

export function openEnvelope(env: SealedEnvelope, recipientPrivateKeyPem: string): Buffer {
  if (env.v !== 1 || env.alg !== 'x25519-hkdf-sha256-aes256gcm') {
    throw new Error(`unsupported envelope: ${env.v}/${env.alg}`);
  }
  const ephPub = createPublicKey({
    key: Buffer.from(env.epk, 'base64'),
    format: 'der',
    type: 'spki',
  });
  const priv = createPrivateKey(recipientPrivateKeyPem);
  const shared = diffieHellman({ privateKey: priv, publicKey: ephPub });
  const ivBlob = Buffer.from(env.iv, 'base64');
  const salt = ivBlob.subarray(0, 32);
  const iv = ivBlob.subarray(32, 44);
  const key = deriveKey(shared, salt, 'credz-sealed-box-v1');
  const ctAll = Buffer.from(env.ct, 'base64');
  const tag = ctAll.subarray(ctAll.length - 16);
  const ct = ctAll.subarray(0, ctAll.length - 16);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  if (env.aad) decipher.setAAD(Buffer.from(env.aad));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

export function sealJson(obj: unknown, recipientPublicKeyPem: string, aad?: string): SealedEnvelope {
  return sealEnvelope(canonicalJson(obj), recipientPublicKeyPem, aad);
}

export function openJson<T = unknown>(env: SealedEnvelope, recipientPrivateKeyPem: string): T {
  return JSON.parse(openEnvelope(env, recipientPrivateKeyPem).toString('utf8')) as T;
}

// ---------------------------------------------------------------------------
// EIP-712 SpendVoucher (buyer → router metering)
// ---------------------------------------------------------------------------

export const SPEND_VOUCHER_TYPES = {
  SpendVoucher: [
    { name: 'buyer', type: 'address' },
    { name: 'epochId', type: 'uint256' },
    { name: 'cumulativeUsdc', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
  ],
} as const;

export interface SpendVoucherMessage {
  buyer: Address;
  epochId: bigint;
  cumulativeUsdc: bigint;
  nonce: bigint;
}

export interface VoucherDomain {
  name: string;
  version: string;
  chainId: number;
  verifyingContract: Address;
}

export function voucherDomain(chainId: number, verifyingContract: Address): VoucherDomain {
  return {
    name: VOUCHER_DOMAIN_NAME,
    version: VOUCHER_DOMAIN_VERSION,
    chainId,
    verifyingContract,
  };
}

export function notaryDomain(chainId: number, verifyingContract: Address): VoucherDomain {
  return {
    name: NOTARY_DOMAIN_NAME,
    version: NOTARY_DOMAIN_VERSION,
    chainId,
    verifyingContract,
  };
}

export interface Signer {
  address: Address;
  signTypedData(args: {
    domain: VoucherDomain;
    types: typeof SPEND_VOUCHER_TYPES;
    primaryType: 'SpendVoucher';
    message: SpendVoucherMessage;
  }): Promise<Hex>;
}

/** Create an EIP-712 signer from a raw private key (0x-prefixed 32 bytes). */
export function signerFromPrivateKey(privateKey: Hex): Signer {
  const account = privateKeyToAccount(privateKey);
  return {
    address: account.address,
    signTypedData: (args) => account.signTypedData(args as never),
  };
}

/** Create an EIP-712 signer for a deterministic demo key derived from a label. */
export function demoSigner(label: string): { signer: Signer; privateKey: Hex } {
  const seed = keccak256(new TextEncoder().encode(`credz-demo:${label}`));
  const account = privateKeyToAccount(seed);
  return {
    privateKey: seed,
    signer: {
      address: account.address,
      signTypedData: (args) => account.signTypedData(args as never),
    },
  };
}

export function randomSigner(): { signer: Signer; privateKey: Hex } {
  const pk = generatePrivateKey();
  const account = privateKeyToAccount(pk);
  return {
    privateKey: pk,
    signer: {
      address: account.address,
      signTypedData: (args) => account.signTypedData(args as never),
    },
  };
}

export async function signVoucher(
  signer: Signer,
  domain: VoucherDomain,
  message: SpendVoucherMessage,
): Promise<Hex> {
  return signer.signTypedData({
    domain,
    types: SPEND_VOUCHER_TYPES,
    primaryType: 'SpendVoucher',
    message,
  });
}

/** Recover + verify a voucher signature. Returns the recovered address or null. */
export async function recoverVoucherSigner(
  domain: VoucherDomain,
  message: SpendVoucherMessage,
  signature: Hex,
): Promise<Address | null> {
  try {
    const { recoverTypedDataAddress } = await import('viem');
    const recovered = await recoverTypedDataAddress({
      domain,
      types: SPEND_VOUCHER_TYPES,
      primaryType: 'SpendVoucher',
      message,
      signature,
    });
    return recovered;
  } catch {
    return null;
  }
}

/** Synchronous-ish verification helper using viem's verifyTypedData. */
export async function verifyVoucherSignature(
  domain: VoucherDomain,
  message: SpendVoucherMessage,
  signature: Hex,
  expectedBuyer: Address,
): Promise<boolean> {
  const { verifyTypedData } = await import('viem');
  try {
    return await verifyTypedData({
      address: expectedBuyer,
      domain,
      types: SPEND_VOUCHER_TYPES,
      primaryType: 'SpendVoucher',
      message,
      signature,
    });
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// EIP-712 DepositAuth (buyer → router deposit authorization)
//
// `/v1/deposit` credits a buyer's off-chain balance. In production the router
// MUST NOT let an arbitrary caller mint someone else's deposit, so the deposit
// request carries an EIP-712 signature from the buyer over the exact
// `{ buyer, amountMicro, nonce, deadline }`. The signature shares the
// CredzClearinghouse domain (same verifyingContract) under a distinct type.
// ---------------------------------------------------------------------------

export const DEPOSIT_AUTH_TYPES = {
  DepositAuth: [
    { name: 'buyer', type: 'address' },
    { name: 'amountMicro', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

export interface DepositAuthMessage {
  buyer: Address;
  amountMicro: bigint;
  nonce: bigint;
  deadline: bigint;
}

export async function signDepositAuth(
  signer: Signer,
  domain: VoucherDomain,
  message: DepositAuthMessage,
): Promise<Hex> {
  const { signTypedData } = await import('viem/accounts');
  void signTypedData;
  return signer.signTypedData({
    domain,
    types: DEPOSIT_AUTH_TYPES as never,
    primaryType: 'DepositAuth' as never,
    message: message as never,
  });
}

export async function recoverDepositAuthSigner(
  domain: VoucherDomain,
  message: DepositAuthMessage,
  signature: Hex,
): Promise<Address | null> {
  try {
    const { recoverTypedDataAddress } = await import('viem');
    return await recoverTypedDataAddress({
      domain,
      types: DEPOSIT_AUTH_TYPES,
      primaryType: 'DepositAuth',
      message,
      signature,
    });
  } catch {
    return null;
  }
}

/** Serialize a voucher + signature for the X-Credz-Voucher header. */
export function encodeVoucherHeader(message: SpendVoucherMessage, signature: Hex): string {
  const payload = {
    buyer: message.buyer,
    epochId: message.epochId.toString(),
    cumulativeUsdc: message.cumulativeUsdc.toString(),
    nonce: message.nonce.toString(),
    signature,
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export interface DecodedVoucher {
  message: SpendVoucherMessage;
  signature: Hex;
}

export function decodeVoucherHeader(header: string): DecodedVoucher | null {
  try {
    const raw = JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) as Record<string, string>;
    if (!raw.buyer || !isAddress(raw.buyer)) return null;
    if (!/^\d+$/.test(raw.epochId) || !/^\d+$/.test(raw.cumulativeUsdc) || !/^\d+$/.test(raw.nonce)) return null;
    if (typeof raw.signature !== 'string' || !raw.signature.startsWith('0x')) return null;
    return {
      message: {
        buyer: getAddress(raw.buyer),
        epochId: BigInt(raw.epochId),
        cumulativeUsdc: BigInt(raw.cumulativeUsdc),
        nonce: BigInt(raw.nonce),
      },
      signature: raw.signature as Hex,
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// HMAC attestations (notary receipts / slot leases)
// ---------------------------------------------------------------------------

export function signAttestation(payload: unknown, secret: string): Hex {
  const mac = createHmac('sha256', secret).update(canonicalJson(payload)).digest('hex');
  return `0x${mac}`;
}

export function verifyAttestation(payload: unknown, signature: string, secret: string): boolean {
  const expected = signAttestation(payload, secret);
  const a = Buffer.from(expected.slice(2), 'hex');
  const b = Buffer.from(String(signature).replace(/^0x/, ''), 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Nullifier = keccak256("credz-nullifier:" + provider + ":" + providerUserId + ":" + salt) */
export function computeNullifier(provider: string, providerUserId: string, salt: string): Hex {
  return keccak256(new TextEncoder().encode(`credz-nullifier:v1:${provider}:${providerUserId}:${salt}`));
}

// ---------------------------------------------------------------------------
// Merkle tree (OpenZeppelin MerkleProof-compatible, sorted pairs)
// ---------------------------------------------------------------------------

/** Leaf for the settlement tree: keccak256(bytes.concat(keccak256(abi.encode(wallet, cumulativeEarned)))). */
export function settlementLeaf(wallet: Address, cumulativeEarned: bigint): Hex {
  const inner = keccak256(
    encodeAbiParameters(parseAbiParameters('address, uint256'), [wallet, cumulativeEarned]),
  );
  return keccak256(inner);
}

export function hashPair(a: Hex, b: Hex): Hex {
  const [x, y] = a.toLowerCase() <= b.toLowerCase() ? [a, b] : [b, a];
  return keccak256(`0x${x.slice(2)}${y.slice(2)}` as Hex);
}

export interface MerkleTree {
  root: Hex;
  leaves: Hex[];
  layers: Hex[][];
  getProof(index: number): Hex[];
  verify(leaf: Hex, proof: Hex[]): boolean;
}

export function buildMerkleTree(leaves: Hex[]): MerkleTree {
  if (leaves.length === 0) {
    return {
      root: `0x${'0'.repeat(64)}` as Hex,
      leaves: [],
      layers: [[]],
      getProof: () => [],
      verify: () => false,
    };
  }
  const layers: Hex[][] = [leaves.slice()];
  while (layers[layers.length - 1].length > 1) {
    const layer = layers[layers.length - 1];
    const next: Hex[] = [];
    for (let i = 0; i < layer.length; i += 2) {
      const left = layer[i];
      const right = i + 1 < layer.length ? layer[i + 1] : layer[i];
      next.push(hashPair(left, right));
    }
    layers.push(next);
  }
  const root = layers[layers.length - 1][0];

  const getProof = (index: number): Hex[] => {
    const proof: Hex[] = [];
    let idx = index;
    for (let l = 0; l < layers.length - 1; l++) {
      const layer = layers[l];
      const pairIdx = idx % 2 === 0 ? idx + 1 : idx - 1;
      const sib = pairIdx < layer.length ? layer[pairIdx] : layer[idx];
      proof.push(sib);
      idx = Math.floor(idx / 2);
    }
    return proof;
  };

  const verify = (leaf: Hex, proof: Hex[]): boolean => {
    let computed = leaf;
    for (const p of proof) computed = hashPair(computed, p);
    return computed.toLowerCase() === root.toLowerCase();
  };

  return { root, leaves: leaves.slice(), layers, getProof, verify };
}
