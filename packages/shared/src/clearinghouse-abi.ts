/**
 * Canonical viem ABIs for the on-chain credz.ai contracts.
 *
 * Shared by the router's `ChainSettlementChain`, the buyer/supplier SDK
 * (`CredzChainClient`), the devnet bootstrap scripts and the e2e chain test so
 * every caller talks to the exact same contract surface.
 */

/** ERC-20 subset (MockUSDC / USDC). */
export const ERC20_ABI = [
  {
    type: 'function',
    name: 'approve',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'spender', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
  {
    type: 'function',
    name: 'allowance',
    stateMutability: 'view',
    inputs: [
      { name: 'owner', type: 'address' },
      { name: 'spender', type: 'address' },
    ],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'balanceOf',
    stateMutability: 'view',
    inputs: [{ name: '', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'mint',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'to', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'decimals',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint8' }],
  },
] as const;

/** Minimal ABI subset of `CredzClearinghouse` (settlement, claims, bonds, slashes). */
export const CLEARINGHOUSE_ABI = [
  {
    type: 'function',
    name: 'settleVouchers',
    stateMutability: 'nonpayable',
    inputs: [
      {
        name: 'vouchers',
        type: 'tuple[]',
        components: [
          { name: 'buyer', type: 'address' },
          { name: 'epochId', type: 'uint256' },
          { name: 'cumulativeUsdc', type: 'uint256' },
          { name: 'nonce', type: 'uint256' },
        ],
      },
      { name: 'signatures', type: 'bytes[]' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'proposeEpoch',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'epochId', type: 'uint256' },
      { name: 'merkleRoot', type: 'bytes32' },
      { name: 'totalAmount', type: 'uint256' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'settleVouchersWithAmounts',
    stateMutability: 'nonpayable',
    inputs: [
      {
        name: 'vouchers',
        type: 'tuple[]',
        components: [
          { name: 'buyer', type: 'address' },
          { name: 'epochId', type: 'uint256' },
          { name: 'cumulativeUsdc', type: 'uint256' },
          { name: 'nonce', type: 'uint256' },
        ],
      },
      { name: 'signatures', type: 'bytes[]' },
      { name: 'cumulativeSpends', type: 'uint256[]' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'withdrawProtocolFees',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'amount', type: 'uint256' }],
    outputs: [],
  },
  {
    type: 'function',
    name: 'PROTOCOL_FEE_BPS',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'totalProtocolFeesAccrued',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'totalProtocolFeesWithdrawn',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'pendingProtocolFees',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'totalSupplierPoolFunded',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'treasury',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'address' }],
  },
  {
    type: 'function',
    name: 'finalizeEpoch',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'epochId', type: 'uint256' }],
    outputs: [],
  },
  {
    type: 'function',
    name: 'challengeEpoch',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'epochId', type: 'uint256' }],
    outputs: [],
  },
  {
    type: 'function',
    name: 'slash',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'wallet', type: 'address' },
      { name: 'nullifier', type: 'bytes32' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'slashWithToplocReceipt',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'wallet', type: 'address' },
      { name: 'receiptHash', type: 'bytes32' },
      { name: 'divergenceKl', type: 'uint256' },
      { name: 'minKl', type: 'uint256' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'claim',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'epochId', type: 'uint256' },
      { name: 'cumulativeEarned', type: 'uint256' },
      { name: 'proof', type: 'bytes32[]' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'deposit',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'amount', type: 'uint256' }],
    outputs: [],
  },
  {
    type: 'function',
    name: 'withdrawDeposit',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'amount', type: 'uint256' }],
    outputs: [],
  },
  {
    type: 'function',
    name: 'postStakerBond',
    stateMutability: 'nonpayable',
    inputs: [],
    outputs: [],
  },
  {
    type: 'function',
    name: 'withdrawStakerBond',
    stateMutability: 'nonpayable',
    inputs: [],
    outputs: [],
  },
  {
    type: 'function',
    name: 'epochOf',
    stateMutability: 'view',
    inputs: [{ name: 'epochId', type: 'uint256' }],
    outputs: [
      { name: 'merkleRoot', type: 'bytes32' },
      { name: 'totalAmount', type: 'uint256' },
      { name: 'proposedAt', type: 'uint256' },
      { name: 'proposer', type: 'address' },
      { name: 'status', type: 'uint8' },
    ],
  },
  {
    type: 'function',
    name: 'challengeWindow',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'settlerBond',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'depositOf',
    stateMutability: 'view',
    inputs: [{ name: '', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'consumedOf',
    stateMutability: 'view',
    inputs: [{ name: '', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'consumedNonceOf',
    stateMutability: 'view',
    inputs: [{ name: '', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'withdrawnOf',
    stateMutability: 'view',
    inputs: [{ name: '', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'slashed',
    stateMutability: 'view',
    inputs: [{ name: '', type: 'address' }],
    outputs: [{ name: '', type: 'bool' }],
  },
  {
    type: 'function',
    name: 'burnedNullifier',
    stateMutability: 'view',
    inputs: [{ name: '', type: 'bytes32' }],
    outputs: [{ name: '', type: 'bool' }],
  },
  {
    type: 'function',
    name: 'stakerBondOf',
    stateMutability: 'view',
    inputs: [{ name: '', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'isBondedStaker',
    stateMutability: 'view',
    inputs: [{ name: '', type: 'address' }],
    outputs: [{ name: '', type: 'bool' }],
  },
  {
    type: 'function',
    name: 'totalConsumed',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'totalWithdrawn',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'event',
    name: 'EpochProposed',
    inputs: [
      { name: 'epochId', type: 'uint256', indexed: true },
      { name: 'merkleRoot', type: 'bytes32', indexed: false },
      { name: 'totalAmount', type: 'uint256', indexed: false },
      { name: 'proposer', type: 'address', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'EpochFinalized',
    inputs: [
      { name: 'epochId', type: 'uint256', indexed: true },
      { name: 'merkleRoot', type: 'bytes32', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'SlashedWithReceipt',
    inputs: [
      { name: 'wallet', type: 'address', indexed: true },
      { name: 'bondSlashed', type: 'uint256', indexed: false },
      { name: 'escrowSlashed', type: 'uint256', indexed: false },
      { name: 'receiptHash', type: 'bytes32', indexed: false },
      { name: 'divergenceKl', type: 'uint256', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'ProtocolFeeAccrued',
    inputs: [
      { name: 'epochId', type: 'uint256', indexed: true },
      { name: 'feeAmount', type: 'uint256', indexed: false },
      { name: 'supplierPoolAmount', type: 'uint256', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'ProtocolFeesWithdrawn',
    inputs: [
      { name: 'to', type: 'address', indexed: true },
      { name: 'amount', type: 'uint256', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'SupplierPaid',
    inputs: [
      { name: 'wallet', type: 'address', indexed: true },
      { name: 'epochId', type: 'uint256', indexed: false },
      { name: 'amount', type: 'uint256', indexed: false },
    ],
  },
] as const;

/** Minimal ABI subset of `EnclaveRegistry` (measured enclave images). */
export const ENCLAVE_REGISTRY_ABI = [
  {
    type: 'function',
    name: 'scheduleMeasurement',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'pcr0', type: 'bytes' },
      { name: 'metadata', type: 'string' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'approveMeasurement',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'pcr0', type: 'bytes' }],
    outputs: [],
  },
  {
    type: 'function',
    name: 'revokeMeasurement',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'pcr0', type: 'bytes' },
      { name: 'reason', type: 'string' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'isValidPcr0',
    stateMutability: 'view',
    inputs: [{ name: 'pcr0', type: 'bytes' }],
    outputs: [{ name: '', type: 'bool' }],
  },
  {
    type: 'function',
    name: 'isValidPcr0Hash',
    stateMutability: 'view',
    inputs: [{ name: 'pcr0Hash', type: 'bytes32' }],
    outputs: [{ name: '', type: 'bool' }],
  },
  {
    type: 'function',
    name: 'TIMELOCK',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint256' }],
  },
] as const;
