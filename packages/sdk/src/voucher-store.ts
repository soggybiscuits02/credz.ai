/**
 * File-backed voucher state persistence.
 *
 * A buyer's voucher cap is a monotonic cumulative value per (buyer, chain,
 * contract). If the client restarts and re-signs a *lower* cumulative value,
 * the router rejects it; if it re-signs the *same* value with a reused nonce,
 * the router also rejects it. Persisting `{ cumulativeUsdc, nonce, epochId }`
 * between runs keeps auto-signed vouchers valid across restarts.
 */
import { readFileSync, writeFileSync, mkdirSync, renameSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Hex } from 'viem';

export interface PersistedVoucherState {
  v: 1;
  buyer: string;
  chainId: number;
  verifyingContract: string;
  cumulativeUsdc: string;
  nonce: string;
  epochId: string;
  updatedAtMs: number;
}

export class FileVoucherStore {
  constructor(
    private readonly path: string,
    private readonly identity: { buyer: string; chainId: number; verifyingContract: Hex },
  ) {}

  load(): { cumulativeUsdc: bigint; nonce: bigint; epochId: bigint } | null {
    if (!existsSync(this.path)) return null;
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as PersistedVoucherState;
      if (raw.v !== 1) return null;
      if (raw.buyer.toLowerCase() !== this.identity.buyer.toLowerCase()) return null;
      if (raw.chainId !== this.identity.chainId) return null;
      if (raw.verifyingContract.toLowerCase() !== this.identity.verifyingContract.toLowerCase()) return null;
      return { cumulativeUsdc: BigInt(raw.cumulativeUsdc), nonce: BigInt(raw.nonce), epochId: BigInt(raw.epochId) };
    } catch {
      return null;
    }
  }

  persist(state: { cumulativeUsdc: bigint; nonce: bigint; epochId: bigint }): void {
    const dir = dirname(this.path);
    mkdirSync(dir, { recursive: true });
    const data: PersistedVoucherState = {
      v: 1,
      buyer: this.identity.buyer,
      chainId: this.identity.chainId,
      verifyingContract: this.identity.verifyingContract,
      cumulativeUsdc: state.cumulativeUsdc.toString(),
      nonce: state.nonce.toString(),
      epochId: state.epochId.toString(),
      updatedAtMs: Date.now(),
    };
    const tmp = `${this.path}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, this.path);
  }
}
