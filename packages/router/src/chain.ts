/**
 * On-chain settlement adapter (full blueprint, end-to-end).
 *
 * `ChainSettlementChain` implements the `SettlementChain` interface with real
 * `viem` wallet calls against a deployed `CredzClearinghouse`:
 *
 *   submitSettlement(input):
 *     1. `settleVouchersWithAmounts(vouchers, signatures, cumulativeSpends)` —
 *        consume each buyer's EIP-712 SpendVoucher up to their METERED
 *        cumulative spend (bounded by the signed cap). The contract debits the
 *        buyer exactly what was spent, accrues 18% to the treasury fee escrow,
 *        and routes 82% into the supplier claim pool.
 *        Vouchers that are already consumed (stale nonce / non-increasing cap)
 *        or exceed the buyer's current on-chain deposit are skipped so a single
 *        bad voucher can never brick an epoch settlement.
 *     2. `slash(wallet, nullifier)` for every queued nullifier burn — the
 *        contract marks the wallet slashed and burns the bound nullifier.
 *     3. `proposeEpoch(epochId, merkleRoot, total)` — post the bonded supplier
 *        payout root. After the challenge window anyone can `finalizeEpoch`;
 *        suppliers then `claim(epochId, cumulativeEarned, proof)`.
 *
 * `slashWithToplocReceipt` is the companion write path: an owner-signed
 * `slashWithToplocReceipt(wallet, receiptHash, divergenceKl, minKl)` that
 * seizes a cheating staker's bond + escrowed yield.
 *
 * The adapter is chain-agnostic: it takes a viem `Chain` object (Base mainnet
 * in production, the local hardhat chain 31337 in devnet/tests) so the same
 * code path runs end-to-end on a real EVM.
 */
import {
  createPublicClient,
  createWalletClient,
  http,
  keccak256,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { Logger } from '@credz/shared';
import type { SettlementChain, SettlementSubmission } from './types.js';

import { CLEARINGHOUSE_ABI, ENCLAVE_REGISTRY_ABI } from '@credz/shared';
export { CLEARINGHOUSE_ABI, ENCLAVE_REGISTRY_ABI };

export interface ChainSettlementChainOptions {
  /** JSON-RPC URL of the chain hosting CredzClearinghouse. */
  rpcUrl: string;
  /** viem Chain descriptor (e.g. `base` or a local chain with id 31337). */
  chain: Chain;
  /** Deployed CredzClearinghouse address. */
  clearinghouse: Address;
  /** Orchestrator/settler private key (0x-prefixed 32 bytes). */
  privateKey: Hex;
  /** Optional deployed EnclaveRegistry address for image-measurement checks. */
  enclaveRegistry?: Address;
  logger?: Logger;
}

/** Real `SettlementChain`: consumes vouchers and proposes the payout root on-chain. */
export class ChainSettlementChain implements SettlementChain {
  readonly rpcUrl: string;
  readonly chain: Chain;
  readonly clearinghouse: Address;
  readonly enclaveRegistry?: Address;
  readonly account: ReturnType<typeof privateKeyToAccount>;
  readonly publicClient: PublicClient;
  readonly walletClient: WalletClient;
  private readonly logger?: Logger;
  /** Hash of the last settleVouchers tx, for observability. */
  lastVoucherTxHash: string | null = null;
  /** Hash of the last proposeEpoch tx. */
  lastProposeTxHash: string | null = null;

  constructor(opts: ChainSettlementChainOptions) {
    this.rpcUrl = opts.rpcUrl;
    this.chain = opts.chain;
    this.clearinghouse = opts.clearinghouse;
    this.enclaveRegistry = opts.enclaveRegistry;
    this.account = privateKeyToAccount(opts.privateKey);
    this.logger = opts.logger;
    const transport = http(opts.rpcUrl);
    this.publicClient = createPublicClient({ chain: opts.chain, transport }) as PublicClient;
    this.walletClient = createWalletClient({ chain: opts.chain, transport, account: this.account });
  }

  /**
   * Submit an epoch settlement (vouchers → nullifier burns → propose root).
   * Returns the proposeEpoch tx hash (or the settleVouchers tx hash if only
   * vouchers were consumable and the epoch was already proposed).
   */
  async submitSettlement(input: SettlementSubmission): Promise<{ txHash: string }> {
    // 1. Consume vouchers — skipping any that would revert (stale nonce, cap
    //    not increasing, or exceeding the buyer's current deposit).
    const voucherArgs: Array<{ buyer: Address; epochId: bigint; cumulativeUsdc: bigint; nonce: bigint }> = [];
    const signatures: Hex[] = [];
    const consumeAmounts: bigint[] = [];
    const seen = new Set<string>();
    // Metered cumulative spend per buyer (parallel to input.vouchers). If the
    // caller didn't provide cumulativeSpends, fall back to the epoch's actual
    // spend (the old full-cap behavior is never the default anymore).
    for (let vi = 0; vi < input.vouchers.length; vi++) {
      const v = input.vouchers[vi];
      if (v.authorizedCumulative <= 0n) continue;
      if (!v.signature || !v.signature.startsWith('0x')) continue;
      const key = v.buyer.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const [deposit, consumed, consumedNonce] = await Promise.all([
        this.publicClient.readContract({ address: this.clearinghouse, abi: CLEARINGHOUSE_ABI, functionName: 'depositOf', args: [v.buyer] }),
        this.publicClient.readContract({ address: this.clearinghouse, abi: CLEARINGHOUSE_ABI, functionName: 'consumedOf', args: [v.buyer] }),
        this.publicClient.readContract({ address: this.clearinghouse, abi: CLEARINGHOUSE_ABI, functionName: 'consumedNonceOf', args: [v.buyer] }),
      ]);
      if (v.nonce <= consumedNonce) {
        this.logger?.debug(`skip voucher for ${key}: nonce ${v.nonce} already consumed (>= ${consumedNonce})`);
        continue;
      }
      // Metered cumulative spend for this buyer (provided by SettlementEngine).
      // Fallback: the per-epoch actual spend (never the whole voucher cap).
      const metered = input.cumulativeSpends?.[vi] ?? (input.actualSpends[vi] ?? 0n);
      const target = metered < v.authorizedCumulative ? metered : v.authorizedCumulative;
      if (target <= consumed) {
        this.logger?.debug(`skip voucher for ${key}: metered cumulative spend ${target} not above consumed ${consumed}`);
        continue;
      }
      if (v.authorizedCumulative > deposit) {
        this.logger?.debug(`skip voucher for ${key}: cap ${v.authorizedCumulative} exceeds on-chain deposit ${deposit}`);
        continue;
      }
      voucherArgs.push({
        buyer: v.buyer,
        epochId: v.epochId ?? input.epochId,
        cumulativeUsdc: v.authorizedCumulative,
        nonce: v.nonce,
      });
      signatures.push(v.signature as Hex);
      consumeAmounts.push(target);
    }
    if (voucherArgs.length > 0) {
      const tx = await this.walletClient.writeContract({
        address: this.clearinghouse,
        abi: CLEARINGHOUSE_ABI,
        functionName: 'settleVouchersWithAmounts',
        args: [voucherArgs, signatures, consumeAmounts],
        chain: this.chain,
        account: this.account,
      });
      await this.publicClient.waitForTransactionReceipt({ hash: tx });
      this.lastVoucherTxHash = tx;
      this.logger?.info(`settleVouchersWithAmounts(${voucherArgs.length} vouchers) mined: ${tx}`);
    }

    // 2. Burn queued nullifiers and slash their bound wallet.
    for (const sw of input.slashedWallets ?? []) {
      await this.slashWallet({ wallet: sw.wallet, nullifier: sw.nullifier }).catch((err: unknown) => {
        this.logger?.warn(`on-chain slash(${sw.wallet}) skipped: ${(err as Error).message}`);
      });
    }

    // 3. Propose the bonded supplier payout root (idempotent per epoch).
    const existing = await this.epochOf(input.epochId);
    if (existing.status === 1 || existing.status === 2) {
      // Already proposed (or finalized): nothing more to do on-chain.
      return { txHash: this.lastProposeTxHash ?? ('0x' as string) };
    }
    // `totalAmount` is informational metadata on the proposal; the payout cap
    // is enforced against on-chain `totalSupplierPoolFunded` (82% of consumed).
    const total = input.actualSpends.reduce((s, v) => s + v, 0n);
    const txHash = await this.walletClient.writeContract({
      address: this.clearinghouse,
      abi: CLEARINGHOUSE_ABI,
      functionName: 'proposeEpoch',
      args: [input.epochId, input.merkleRoot as Hex, total],
      chain: this.chain,
      account: this.account,
    });
    await this.publicClient.waitForTransactionReceipt({ hash: txHash });
    this.lastProposeTxHash = txHash;
    this.logger?.info(`proposeEpoch(${input.epochId}, root ${input.merkleRoot.slice(0, 14)}…) mined: ${txHash}`);
    return { txHash };
  }

  /** Finalize a proposed epoch once the challenge window has elapsed. */
  async finalizeEpoch(epochId: bigint): Promise<{ txHash: string }> {
    const txHash = await this.walletClient.writeContract({
      address: this.clearinghouse,
      abi: CLEARINGHOUSE_ABI,
      functionName: 'finalizeEpoch',
      args: [epochId],
      chain: this.chain,
      account: this.account,
    });
    await this.publicClient.waitForTransactionReceipt({ hash: txHash });
    return { txHash };
  }

  /**
   * Slash a staker on a verified TOPLOC divergence receipt.
   * `divergenceKl` and `minKl` are fixed-point scaled by 1e6.
   */
  async slashWithToplocReceipt(args: {
    wallet: Address;
    receiptHash: Hex;
    divergenceKl: number;
    minKl?: number;
  }): Promise<{ txHash: string }> {
    if (!Number.isFinite(args.divergenceKl)) throw new Error('divergenceKl must be finite');
    const divergenceScaled = BigInt(Math.round(args.divergenceKl * 1_000_000));
    const minKl = args.minKl !== undefined ? BigInt(Math.round(args.minKl * 1_000_000)) : 50_000n; // 0.05 default threshold
    if (divergenceScaled <= minKl) throw new Error(`divergenceKl ${args.divergenceKl} does not exceed minKl ${Number(minKl) / 1e6}`);
    const txHash = await this.walletClient.writeContract({
      address: this.clearinghouse,
      abi: CLEARINGHOUSE_ABI,
      functionName: 'slashWithToplocReceipt',
      args: [args.wallet, args.receiptHash, divergenceScaled, minKl],
      chain: this.chain,
      account: this.account,
    });
    await this.publicClient.waitForTransactionReceipt({ hash: txHash });
    return { txHash };
  }

  /** Owner slash of a wallet with an optional bound nullifier burn (`slash`). */
  async slashWallet(args: { wallet: Address; nullifier?: Hex }): Promise<{ txHash: string }> {
    const nullifier = (args.nullifier ?? (`0x${'0'.repeat(64)}` as Hex)) as Hex;
    if (nullifier !== `0x${'0'.repeat(64)}`) {
      const burned = await this.publicClient.readContract({
        address: this.clearinghouse,
        abi: CLEARINGHOUSE_ABI,
        functionName: 'burnedNullifier',
        args: [nullifier],
      });
      if (burned) return { txHash: '0x' };
    }
    const already = await this.publicClient.readContract({
      address: this.clearinghouse,
      abi: CLEARINGHOUSE_ABI,
      functionName: 'slashed',
      args: [args.wallet],
    });
    if (already) return { txHash: '0x' };
    const txHash = await this.walletClient.writeContract({
      address: this.clearinghouse,
      abi: CLEARINGHOUSE_ABI,
      functionName: 'slash',
      args: [args.wallet, nullifier],
      chain: this.chain,
      account: this.account,
    });
    await this.publicClient.waitForTransactionReceipt({ hash: txHash });
    return { txHash };
  }

  /**
   * Supplier claim: pays `cumulativeEarned - withdrawnOf[wallet]` if the proof
   * verifies against the finalized epoch root. The signer of this adapter is
   * the settler — suppliers claim from their own wallet via the SDK
   * (`CredzClaimer.claim`); this helper exists for settlement-authority checks.
   */
  async claimFor(args: { epochId: bigint; cumulativeEarned: bigint; proof: Hex[] }): Promise<{ txHash: string }> {
    const txHash = await this.walletClient.writeContract({
      address: this.clearinghouse,
      abi: CLEARINGHOUSE_ABI,
      functionName: 'claim',
      args: [args.epochId, args.cumulativeEarned, args.proof],
      chain: this.chain,
      account: this.account,
    });
    await this.publicClient.waitForTransactionReceipt({ hash: txHash });
    return { txHash };
  }

  /** Read an epoch proposal from the chain (status: 0 none, 1 pending, 2 finalized, 3 voided). */
  async epochOf(epochId: bigint): Promise<{ merkleRoot: Hex; totalAmount: bigint; proposedAt: bigint; proposer: Address; status: number }> {
    const [merkleRoot, totalAmount, proposedAt, proposer, status] = await this.publicClient.readContract({
      address: this.clearinghouse,
      abi: CLEARINGHOUSE_ABI,
      functionName: 'epochOf',
      args: [epochId],
    });
    return { merkleRoot, totalAmount, proposedAt, proposer, status: Number(status) };
  }

  /** Verify that a wallet's matching receipt hash was used to slash it. */
  async isSlashed(wallet: Address): Promise<boolean> {
    return this.publicClient.readContract({
      address: this.clearinghouse,
      abi: CLEARINGHOUSE_ABI,
      functionName: 'slashed',
      args: [wallet],
    });
  }

  /** Staker bond posted for a wallet (micro-USDC). */
  async stakerBondOf(wallet: Address): Promise<bigint> {
    return this.publicClient.readContract({
      address: this.clearinghouse,
      abi: CLEARINGHOUSE_ABI,
      functionName: 'stakerBondOf',
      args: [wallet],
    });
  }

  // ---- V3 protocol fee (18% on-chain escrow) views -------------------------

  /** Immutable on-chain protocol fee rate (bps; 1800 = 18%). */
  async protocolFeeBps(): Promise<bigint> {
    return this.publicClient.readContract({ address: this.clearinghouse, abi: CLEARINGHOUSE_ABI, functionName: 'PROTOCOL_FEE_BPS', args: [] });
  }

  /** Accrued 18% protocol fee not yet withdrawn by the treasury. */
  async pendingProtocolFees(): Promise<bigint> {
    return this.publicClient.readContract({ address: this.clearinghouse, abi: CLEARINGHOUSE_ABI, functionName: 'pendingProtocolFees', args: [] });
  }

  /** Lifetime protocol fees accrued. */
  async totalProtocolFeesAccrued(): Promise<bigint> {
    return this.publicClient.readContract({ address: this.clearinghouse, abi: CLEARINGHOUSE_ABI, functionName: 'totalProtocolFeesAccrued', args: [] });
  }

  /** Lifetime protocol fees withdrawn by the treasury. */
  async totalProtocolFeesWithdrawn(): Promise<bigint> {
    return this.publicClient.readContract({ address: this.clearinghouse, abi: CLEARINGHOUSE_ABI, functionName: 'totalProtocolFeesWithdrawn', args: [] });
  }

  /** The 82% supplier claim pool funded by consumed voucher volume. */
  async totalSupplierPoolFunded(): Promise<bigint> {
    return this.publicClient.readContract({ address: this.clearinghouse, abi: CLEARINGHOUSE_ABI, functionName: 'totalSupplierPoolFunded', args: [] });
  }

  /** Treasury address (only account allowed to withdraw protocol fees). */
  async treasury(): Promise<Address> {
    return this.publicClient.readContract({ address: this.clearinghouse, abi: CLEARINGHOUSE_ABI, functionName: 'treasury', args: [] });
  }

  /** Whether the router's enclave measurement is approved in the EnclaveRegistry. */
  async isValidPcr0(pcr0Hex: string): Promise<boolean> {
    if (!this.enclaveRegistry) return false;
    return this.publicClient.readContract({
      address: this.enclaveRegistry,
      abi: ENCLAVE_REGISTRY_ABI,
      functionName: 'isValidPcr0',
      args: [pcr0Hex as Hex],
    });
  }
}

/**
 * Deterministic receipt hash binding a TOPLOC divergence slash to the audit
 * record: keccak256 of the canonical JSON {wallet, taskId, nodeId, maxKl, reason}.
 * Stored in the router's audit log and passed on-chain, so a receipt can only
 * ever be used once (contract enforces `slashReceiptUsed`).
 */
export function toplocSlashReceiptHash(args: {
  wallet: Address;
  taskId: string;
  nodeId: string;
  maxKl: number;
  reason: string;
}): Hex {
  return keccak256(
    new TextEncoder().encode(
      JSON.stringify({
        v: 1,
        kind: 'toploc_divergence',
        wallet: args.wallet.toLowerCase(),
        taskId: args.taskId,
        nodeId: args.nodeId,
        maxKl: Math.round(args.maxKl * 1_000_000) / 1_000_000,
        reason: args.reason,
      }),
    ),
  );
}
