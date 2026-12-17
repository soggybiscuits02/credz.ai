/**
 * On-chain client for buyers, suppliers and stakers (full blueprint, e2e).
 *
 * Wraps the deployed `CredzClearinghouse` + `MockUSDC/USDC` + `EnclaveRegistry`
 * contracts with a viem wallet + public client so the whole money path works
 * end-to-end against a real EVM:
 *
 *   buyer:     approveUsdc → depositUsdc → (spend via vouchers) → withdrawDeposit
 *   supplier:  claim(epochId, cumulativeEarned, proof) from the router's
 *              `/v1/settlements/:epoch/proof/:wallet` Merkle proof
 *   staker:    postStakerBond → (earn escrowed yield) → withdrawStakerBond
 *   auditor:   epochOf / enclavePcr0Valid / isSlashed / stakerBondOf views
 */
import {
  createPublicClient,
  createWalletClient,
  http,
  parseEventLogs,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { CLEARINGHOUSE_ABI, ENCLAVE_REGISTRY_ABI, ERC20_ABI } from '@credz/shared';

export interface CredzChainClientOptions {
  /** JSON-RPC URL (Base mainnet, or a local devnet/hardhat node). */
  rpcUrl: string;
  /** viem Chain descriptor matching the RPC (e.g. `base` or local chain 31337). */
  chain: Chain;
  /** Deployed CredzClearinghouse address. */
  clearinghouse: Address;
  /** Deployed USDC / MockUSDC address. */
  usdc: Address;
  /** Optional deployed EnclaveRegistry. */
  enclaveRegistry?: Address;
  /** Signer private key (0x-prefixed 32 bytes). */
  privateKey: Hex;
}

export interface ChainEpochView {
  merkleRoot: Hex;
  totalAmount: bigint;
  proposedAt: bigint;
  proposer: Address;
  /** 0 none, 1 pending, 2 finalized, 3 voided. */
  status: number;
}

/** Buyer/supplier/staker chain client. */
export class CredzChainClient {
  readonly account: ReturnType<typeof privateKeyToAccount>;
  readonly publicClient: PublicClient;
  readonly walletClient: WalletClient;
  readonly chain: Chain;
  readonly clearinghouse: Address;
  readonly usdc: Address;
  readonly enclaveRegistry?: Address;

  constructor(opts: CredzChainClientOptions) {
    this.chain = opts.chain;
    this.clearinghouse = opts.clearinghouse;
    this.usdc = opts.usdc;
    this.enclaveRegistry = opts.enclaveRegistry;
    this.account = privateKeyToAccount(opts.privateKey);
    const transport = http(opts.rpcUrl);
    this.publicClient = createPublicClient({ chain: opts.chain, transport }) as PublicClient;
    this.walletClient = createWalletClient({ chain: opts.chain, transport, account: this.account });
  }

  // ---- USDC + buyer deposit ------------------------------------------------

  /** Approve the clearinghouse to pull `amount` micro-USDC from this account. */
  async approveUsdc(amount: bigint): Promise<Hex> {
    const tx = await this.walletClient.writeContract({
      address: this.usdc,
      abi: ERC20_ABI,
      functionName: 'approve',
      args: [this.clearinghouse, amount],
      chain: this.chain,
      account: this.account,
    });
    await this.publicClient.waitForTransactionReceipt({ hash: tx });
    return tx;
  }

  /** Approve (if needed) and deposit `amount` micro-USDC into the clearinghouse. */
  async depositUsdc(amount: bigint): Promise<{ approveTx?: Hex; depositTx: Hex }> {
    const allowance = await this.publicClient.readContract({
      address: this.usdc,
      abi: ERC20_ABI,
      functionName: 'allowance',
      args: [this.account.address, this.clearinghouse],
    });
    let approveTx: Hex | undefined;
    if (allowance < amount) {
      approveTx = await this.approveUsdc(amount);
    }
    const depositTx = await this.walletClient.writeContract({
      address: this.clearinghouse,
      abi: CLEARINGHOUSE_ABI,
      functionName: 'deposit',
      args: [amount],
      chain: this.chain,
      account: this.account,
    });
    await this.publicClient.waitForTransactionReceipt({ hash: depositTx });
    return approveTx ? { approveTx, depositTx } : { depositTx };
  }

  /** Withdraw unspent buyer deposit. */
  async withdrawDeposit(amount: bigint): Promise<Hex> {
    const tx = await this.walletClient.writeContract({
      address: this.clearinghouse,
      abi: CLEARINGHOUSE_ABI,
      functionName: 'withdrawDeposit',
      args: [amount],
      chain: this.chain,
      account: this.account,
    });
    await this.publicClient.waitForTransactionReceipt({ hash: tx });
    return tx;
  }

  // ---- Staker bond ---------------------------------------------------------

  /** Post the $25 USDC staker bond (approve + postStakerBond). */
  async postStakerBond(): Promise<{ approveTx: Hex; bondTx: Hex }> {
    const bond = await this.publicClient.readContract({
      address: this.clearinghouse,
      abi: CLEARINGHOUSE_ABI,
      functionName: 'stakerBondOf',
      args: [this.account.address],
    });
    void bond;
    const approveTx = await this.approveUsdc(25_000_000n);
    const bondTx = await this.walletClient.writeContract({
      address: this.clearinghouse,
      abi: CLEARINGHOUSE_ABI,
      functionName: 'postStakerBond',
      args: [],
      chain: this.chain,
      account: this.account,
    });
    await this.publicClient.waitForTransactionReceipt({ hash: bondTx });
    return { approveTx, bondTx };
  }

  /** Withdraw the staker bond (non-slashed bonded staker only). */
  async withdrawStakerBond(): Promise<Hex> {
    const tx = await this.walletClient.writeContract({
      address: this.clearinghouse,
      abi: CLEARINGHOUSE_ABI,
      functionName: 'withdrawStakerBond',
      args: [],
      chain: this.chain,
      account: this.account,
    });
    await this.publicClient.waitForTransactionReceipt({ hash: tx });
    return tx;
  }

  // ---- Settlement claims ---------------------------------------------------

  /** Claim a wallet's cumulative supplier earnings from a finalized epoch. */
  async claim(epochId: bigint, cumulativeEarned: bigint, proof: Hex[]): Promise<Hex> {
    const tx = await this.walletClient.writeContract({
      address: this.clearinghouse,
      abi: CLEARINGHOUSE_ABI,
      functionName: 'claim',
      args: [epochId, cumulativeEarned, proof],
      chain: this.chain,
      account: this.account,
    });
    await this.publicClient.waitForTransactionReceipt({ hash: tx });
    return tx;
  }

  /** Finalize a proposed epoch once the challenge window has elapsed. */
  async finalizeEpoch(epochId: bigint): Promise<Hex> {
    const tx = await this.walletClient.writeContract({
      address: this.clearinghouse,
      abi: CLEARINGHOUSE_ABI,
      functionName: 'finalizeEpoch',
      args: [epochId],
      chain: this.chain,
      account: this.account,
    });
    await this.publicClient.waitForTransactionReceipt({ hash: tx });
    return tx;
  }

  /**
   * Fetch the Merkle proof for this account from the router API and claim it.
   * Returns null if the wallet has no earnings in the epoch.
   */
  async claimFromRouter(args: { apiUrl: string; epochId: number }): Promise<{ tx: Hex; cumulativeEarned: bigint } | null> {
    const url = `${args.apiUrl.replace(/\/$/, '')}/v1/settlements/${args.epochId}/proof/${this.account.address}`;
    const res = await fetch(url);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`proof fetch failed: HTTP ${res.status}`);
    const body = (await res.json()) as { cumulative_earned: string; proof: Hex[] };
    const cumulative = BigInt(body.cumulative_earned);
    const tx = await this.claim(BigInt(args.epochId), cumulative, body.proof);
    return { tx, cumulativeEarned: cumulative };
  }

  // ---- Views ---------------------------------------------------------------

  async epochOf(epochId: bigint): Promise<ChainEpochView> {
    const [merkleRoot, totalAmount, proposedAt, proposer, status] = await this.publicClient.readContract({
      address: this.clearinghouse,
      abi: CLEARINGHOUSE_ABI,
      functionName: 'epochOf',
      args: [epochId],
    });
    return { merkleRoot, totalAmount, proposedAt, proposer, status: Number(status) };
  }

  async depositOf(address?: Address): Promise<bigint> {
    return this.publicClient.readContract({
      address: this.clearinghouse,
      abi: CLEARINGHOUSE_ABI,
      functionName: 'depositOf',
      args: [address ?? this.account.address],
    });
  }

  async withdrawnOf(address?: Address): Promise<bigint> {
    return this.publicClient.readContract({
      address: this.clearinghouse,
      abi: CLEARINGHOUSE_ABI,
      functionName: 'withdrawnOf',
      args: [address ?? this.account.address],
    });
  }

  async isSlashed(address?: Address): Promise<boolean> {
    return this.publicClient.readContract({
      address: this.clearinghouse,
      abi: CLEARINGHOUSE_ABI,
      functionName: 'slashed',
      args: [address ?? this.account.address],
    });
  }

  async challengeWindow(): Promise<bigint> {
    return this.publicClient.readContract({ address: this.clearinghouse, abi: CLEARINGHOUSE_ABI, functionName: 'challengeWindow', args: [] });
  }

  /** Whether an enclave image measurement (48-byte PCR0 hex) is approved on-chain. */
  async enclavePcr0Valid(pcr0Hex: string): Promise<boolean> {
    if (!this.enclaveRegistry) throw new Error('enclaveRegistry address not configured');
    return this.publicClient.readContract({
      address: this.enclaveRegistry,
      abi: ENCLAVE_REGISTRY_ABI,
      functionName: 'isValidPcr0',
      args: [pcr0Hex as Hex],
    });
  }

  async usdcBalance(address?: Address): Promise<bigint> {
    return this.publicClient.readContract({
      address: this.usdc,
      abi: ERC20_ABI,
      functionName: 'balanceOf',
      args: [address ?? this.account.address],
    });
  }

  // ---- V3 protocol-fee escrow ------------------------------------------------

  /** Immutable protocol fee rate in bps (18% = 1800 on the deployed contract). */
  async protocolFeeBps(): Promise<bigint> {
    return this.publicClient.readContract({ address: this.clearinghouse, abi: CLEARINGHOUSE_ABI, functionName: 'PROTOCOL_FEE_BPS', args: [] });
  }

  /** Fee escrow owed to the treasury (18% of consumed voucher volume) not yet withdrawn. */
  async pendingProtocolFees(): Promise<bigint> {
    return this.publicClient.readContract({ address: this.clearinghouse, abi: CLEARINGHOUSE_ABI, functionName: 'pendingProtocolFees', args: [] });
  }

  /** Cumulative protocol fees accrued (lifetime). */
  async totalProtocolFeesAccrued(): Promise<bigint> {
    return this.publicClient.readContract({ address: this.clearinghouse, abi: CLEARINGHOUSE_ABI, functionName: 'totalProtocolFeesAccrued', args: [] });
  }

  /** Cumulative protocol fees withdrawn by the treasury (lifetime). */
  async totalProtocolFeesWithdrawn(): Promise<bigint> {
    return this.publicClient.readContract({ address: this.clearinghouse, abi: CLEARINGHOUSE_ABI, functionName: 'totalProtocolFeesWithdrawn', args: [] });
  }

  /** The 82% supplier claim pool funded by consumed vouchers. */
  async totalSupplierPoolFunded(): Promise<bigint> {
    return this.publicClient.readContract({ address: this.clearinghouse, abi: CLEARINGHOUSE_ABI, functionName: 'totalSupplierPoolFunded', args: [] });
  }

  /** Treasury address (the ONLY account allowed to withdraw protocol fees). */
  async treasury(): Promise<Address> {
    return this.publicClient.readContract({ address: this.clearinghouse, abi: CLEARINGHOUSE_ABI, functionName: 'treasury', args: [] });
  }

  /**
   * Withdraw accrued protocol fees to the treasury. Only the treasury account
   * can call this on-chain; other accounts revert `NotAuthorized`.
   */
  async withdrawProtocolFees(amount: bigint): Promise<Hex> {
    return this.walletClient.writeContract({
      address: this.clearinghouse,
      abi: CLEARINGHOUSE_ABI,
      functionName: 'withdrawProtocolFees',
      args: [amount],
      chain: this.chain,
      account: this.account,
    });
  }

  /**
   * Consume buyer vouchers with METERED cumulative spends (debits only what was
   * spent, bounded by the signed voucher caps) — the router's production path.
   */
  async settleVouchersWithAmounts(
    vouchers: Array<{ buyer: Address; epochId: bigint; cumulativeUsdc: bigint; nonce: bigint }>,
    signatures: Hex[],
    cumulativeSpends: bigint[],
  ): Promise<Hex> {
    return this.walletClient.writeContract({
      address: this.clearinghouse,
      abi: CLEARINGHOUSE_ABI,
      functionName: 'settleVouchersWithAmounts',
      args: [vouchers, signatures, cumulativeSpends],
      chain: this.chain,
      account: this.account,
    });
  }

  /** Decode `EpochProposed` logs for an epoch (helper for indexers). */
  async epochProposedEvents(fromBlock = 0n): Promise<Array<{ epochId: bigint; merkleRoot: Hex; totalAmount: bigint; proposer: Address }>> {
    const logs = await this.publicClient.getLogs({
      address: this.clearinghouse,
      event: CLEARINGHOUSE_ABI.find((x) => x.type === 'event' && x.name === 'EpochProposed') as never,
      fromBlock,
      toBlock: 'latest',
    });
    return parseEventLogs({ abi: CLEARINGHOUSE_ABI, logs, eventName: 'EpochProposed' }).map((l) => l.args as never);
  }
}
