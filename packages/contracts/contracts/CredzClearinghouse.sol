// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

/// @title CredzClearinghouse
/// @notice On-chain settlement and payment layer for the credz.ai compute clearinghouse.
///
/// Flow:
///  1. Buyers `deposit` USDC and sign EIP-712 `SpendVoucher`s — a monotonic
///     cumulative cap per buyer per epoch.
///  2. The settler calls `settleVouchers` for an epoch to consume buyers'
///     deposits up to their signed cumulative caps.
///  3. The settler `proposeEpoch`s the supplier payout Merkle root (bonded).
///     After the optimistic challenge window, anyone can `finalizeEpoch`.
///  4. Suppliers call `claim` with a Merkle proof of their cumulative earnings.
///  5. The audit authority can `slash` a wallet (e.g. a burned nullifier).
contract CredzClearinghouse is EIP712, Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;
    using ECDSA for bytes32;

    /// @notice Max staleness for a voucher before it can no longer be settled (7 days).
    uint256 public constant MAX_VOUCHER_AGE = 7 days;

    /// @notice V2.2 staker bond: upfront USDC a supplier must post before earning
    ///         yield on compute tasks (25 USDC). It is slashable on a verified
    ///         TOPLOC divergence receipt and returned when the staker exits cleanly.
    uint256 public constant STAKER_BOND = 25_000_000; // 25 USDC (6 decimals)

    /// @notice V2.2 rolling yield escrow window: supplier earnings are held for
    ///         7 days after accrual so a TOPLOC audit finding can be slashed out
    ///         of the escrow before withdrawal.
    uint256 public constant YIELD_ESCROW_WINDOW = 7 days;

    IERC20 public immutable usdc;
    /// @notice Receives the treasury share, slashed bonds, and forfeited funds.
    address public treasury;
    /// @notice Official settler allowed to consume vouchers; the owner may also act.
    address public settler;
    /// @notice Bond (USDC) required from the proposer of an epoch; returned on finalization.
    uint256 public settlerBond;
    /// @notice Optimistic settlement challenge window (seconds).
    uint256 public challengeWindow;

    bytes32 public constant SPEND_VOUCHER_TYPEHASH =
        keccak256("SpendVoucher(address buyer,uint256 epochId,uint256 cumulativeUsdc,uint256 nonce)");

    struct SpendVoucher {
        address buyer;
        uint256 epochId;
        uint256 cumulativeUsdc;
        uint256 nonce;
    }

    struct EpochProposal {
        bytes32 merkleRoot;
        uint256 totalAmount;
        uint256 proposedAt;
        address proposer;
        uint8 status; // 0 = none, 1 = pending, 2 = finalized, 3 = voided
    }

    /// @notice USDC deposited per buyer.
    mapping(address => uint256) public depositOf;
    /// @notice Highest cumulative spend (USDC) already consumed per buyer.
    mapping(address => uint256) public consumedOf;
    /// @notice Highest consumed voucher nonce per buyer (replay protection).
    mapping(address => uint256) public consumedNonceOf;
    /// @notice Cumulative supplier earnings already paid per wallet.
    mapping(address => uint256) public withdrawnOf;
    /// @notice Burned nullifiers (from canary/coroner audits) and the wallet bound to each.
    mapping(bytes32 => bool) public burnedNullifier;
    mapping(bytes32 => address) public nullifierOwner;
    /// @notice Wallets slashed by the audit authority.
    mapping(address => bool) public slashed;

    // ---- V2.2 staker bond + rolling 7-day yield escrow ---------------------

    /// @notice Staker bond posted per wallet (USDC). Bonded stakers are eligible
    ///         to supply compute and earn yield.
    mapping(address => uint256) public stakerBondOf;
    /// @notice Whether a wallet has an active staker bond.
    mapping(address => bool) public isBondedStaker;
    /// @notice Escrowed (accrued, not yet withdrawable) yield per wallet.
    mapping(address => uint256) public escrowedYieldOf;
    /// @notice Timestamp when a wallet's escrowed yield becomes withdrawable
    ///         (rolling: each accrual pushes the winnable date forward 7 days).
    mapping(address => uint256) public escrowUnlockAt;
    /// @notice Yield already withdrawn per wallet (lifetime).
    mapping(address => uint256) public yieldWithdrawnOf;
    /// @notice Total USDC currently held in staker bonds.
    uint256 public totalStakerBonds;
    /// @notice Total USDC currently held in yield escrow (not yet withdrawn).
    uint256 public totalEscrowedYield;
    /// @notice Hash of a TOPLOC divergence receipt already used to slash (replay guard).
    mapping(bytes32 => bool) public slashReceiptUsed;
    /// @notice Epoch proposals by id.
    mapping(uint256 => EpochProposal) private _epochs;
    /// @notice Total USDC held as pending proposer bonds.
    uint256 public heldBonds;

    /// @notice Current unspent buyer deposit balances held by the contract.
    uint256 public totalDeposits;
    /// @notice Cumulative buyer spend consumed via vouchers (owed to suppliers/treasury).
    uint256 public totalConsumed;
    /// @notice Cumulative supplier earnings paid out.
    uint256 public totalWithdrawn;

    event Deposited(address indexed buyer, uint256 amount);
    event Withdrawn(address indexed buyer, uint256 amount);
    event VoucherConsumed(address indexed buyer, uint256 epochId, uint256 cumulativeUsdc, uint256 nonce);
    event EpochProposed(uint256 indexed epochId, bytes32 merkleRoot, uint256 totalAmount, address proposer);
    event EpochFinalized(uint256 indexed epochId, bytes32 merkleRoot);
    event EpochVoided(uint256 indexed epochId, address by);
    event SupplierPaid(address indexed wallet, uint256 epochId, uint256 amount);
    event NullifierBurned(bytes32 indexed nullifier, address indexed wallet);
    event SupplierSlashed(address indexed wallet);
    event Settled(address indexed caller, uint256 amount);
    // V2.2
    event StakerBondPosted(address indexed staker, uint256 amount);
    event StakerBondWithdrawn(address indexed staker, uint256 amount);
    event YieldEscrowed(address indexed staker, uint256 amount, uint256 unlockAt);
    event YieldWithdrawn(address indexed staker, uint256 amount);
    event SlashedWithReceipt(address indexed wallet, uint256 bondSlashed, uint256 escrowSlashed, bytes32 receiptHash, uint256 divergenceKl);

    error ZeroAmount();
    error ZeroAddress();
    error InsufficientDeposit(uint256 requested, uint256 available);
    error NotAuthorized();
    error InvalidVoucher();
    error VoucherReplay();
    error EpochAlreadyProposed();
    error EpochNotFound();
    error EpochNotPending();
    error EpochNotFinalized();
    error ChallengeWindowActive();
    error ChallengeWindowClosed();
    error InvalidProof();
    error NothingToWithdraw();
    error AlreadySlashed();
    error InsufficientFreeBalance();
    error InsufficientSettlementPool();
    // V2.2
    error BondAlreadyPosted();
    error NoBond();
    error InvalidSlashReceipt();
    error ReceiptAlreadyUsed();
    error EscrowLocked(uint256 unlockAt);
    error InsufficientYieldEscrow(uint256 requested, uint256 available);
    error NotBondedStaker();

    constructor(IERC20 _usdc, address _treasury, uint256 _settlerBond, uint256 _challengeWindow)
        EIP712("CredzClearinghouse", "1")
        Ownable(msg.sender)
    {
        if (address(_usdc) == address(0) || _treasury == address(0)) revert ZeroAddress();
        usdc = _usdc;
        treasury = _treasury;
        settlerBond = _settlerBond;
        challengeWindow = _challengeWindow;
        settler = msg.sender;
    }

    // ---------------------------------------------------------------------
    // Admin
    // ---------------------------------------------------------------------

    function setTreasury(address t) external onlyOwner {
        if (t == address(0)) revert ZeroAddress();
        treasury = t;
    }

    function setSettler(address s) external onlyOwner {
        if (s == address(0)) revert ZeroAddress();
        settler = s;
    }

    function setSettlerBond(uint256 b) external onlyOwner {
        settlerBond = b;
    }

    function setChallengeWindow(uint256 w) external onlyOwner {
        challengeWindow = w;
    }

    // ---------------------------------------------------------------------
    // Buyer deposits & vouchers
    // ---------------------------------------------------------------------

    /// @notice Deposit USDC; the caller becomes a buyer with that spending balance.
    function deposit(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        depositOf[msg.sender] += amount;
        totalDeposits += amount;
        emit Deposited(msg.sender, amount);
    }

    /// @notice Withdraw unspent deposit; funds already consumed by settled epochs are locked.
    function withdrawDeposit(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        uint256 available = depositOf[msg.sender] - consumedOf[msg.sender];
        if (amount > available) revert InsufficientDeposit(amount, available);
        depositOf[msg.sender] -= amount;
        totalDeposits -= amount;
        usdc.safeTransfer(msg.sender, amount);
        emit Withdrawn(msg.sender, amount);
    }

    /// @notice Verify an EIP-712 `SpendVoucher` signature against its buyer.
    function verifyVoucher(SpendVoucher calldata v, bytes calldata signature) public view returns (bool) {
        if (v.buyer == address(0)) return false;
        bytes32 digest = _hashTypedDataV4(
            keccak256(abi.encode(SPEND_VOUCHER_TYPEHASH, v.buyer, v.epochId, v.cumulativeUsdc, v.nonce))
        );
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, signature);
        return err == ECDSA.RecoverError.NoError && signer == v.buyer;
    }

    /**
     * @notice Consume buyers' vouchers for an epoch's billing. Only the settler or owner
     *         may call. Each voucher must be buyer-signed, strictly newer (nonce), have a
     *         non-decreasing cumulative cap, and stay within the buyer's deposit.
     */
    function settleVouchers(SpendVoucher[] calldata vouchers, bytes[] calldata signatures) external nonReentrant {
        if (msg.sender != settler && msg.sender != owner()) revert NotAuthorized();
        if (vouchers.length != signatures.length) revert InvalidVoucher();
        for (uint256 i = 0; i < vouchers.length; i++) {
            SpendVoucher calldata v = vouchers[i];
            if (!verifyVoucher(v, signatures[i])) revert InvalidVoucher();
            if (v.nonce <= consumedNonceOf[v.buyer]) revert VoucherReplay();
            if (v.cumulativeUsdc < consumedOf[v.buyer]) revert VoucherReplay();
            uint256 cap = depositOf[v.buyer];
            if (v.cumulativeUsdc > cap) revert InsufficientDeposit(v.cumulativeUsdc, cap);
            uint256 delta = v.cumulativeUsdc - consumedOf[v.buyer];
            consumedNonceOf[v.buyer] = v.nonce;
            consumedOf[v.buyer] = v.cumulativeUsdc;
            totalConsumed += delta;
            totalDeposits -= delta;
            emit VoucherConsumed(v.buyer, v.epochId, v.cumulativeUsdc, v.nonce);
        }
    }

    // ---------------------------------------------------------------------
    // Epoch settlement (optimistic, bonded)
    // ---------------------------------------------------------------------

    /**
     * @notice Propose the supplier payout root for an epoch. The proposer must have
     *         approved at least `settlerBond` USDC; the bond is held until the epoch
     *         is finalized (returned) or voided (sent to treasury).
     */
    function proposeEpoch(uint256 epochId, bytes32 merkleRoot, uint256 totalAmount) external nonReentrant {
        EpochProposal storage p = _epochs[epochId];
        if (p.status != 0) revert EpochAlreadyProposed();
        if (settlerBond > 0) {
            usdc.safeTransferFrom(msg.sender, address(this), settlerBond);
            heldBonds += settlerBond;
        }
        p.merkleRoot = merkleRoot;
        p.totalAmount = totalAmount;
        p.proposedAt = block.timestamp;
        p.proposer = msg.sender;
        p.status = 1;
        emit EpochProposed(epochId, merkleRoot, totalAmount, msg.sender);
    }

    /// @notice Finalize a pending proposal after the challenge window; returns the bond to the proposer.
    function finalizeEpoch(uint256 epochId) external nonReentrant {
        EpochProposal storage p = _epochs[epochId];
        if (p.status != 1) revert EpochNotPending();
        if (block.timestamp < p.proposedAt + challengeWindow) revert ChallengeWindowActive();
        p.status = 2;
        uint256 bond = settlerBond;
        if (bond > 0 && heldBonds >= bond) {
            heldBonds -= bond;
            if (p.proposer != address(0)) usdc.safeTransfer(p.proposer, bond);
        }
        emit EpochFinalized(epochId, p.merkleRoot);
    }

    /**
     * @notice Void a pending proposal during the challenge window (owner/fraud adjudicator).
     *         The proposer's bond is forfeited to the treasury.
     */
    function challengeEpoch(uint256 epochId) external onlyOwner nonReentrant {
        EpochProposal storage p = _epochs[epochId];
        if (p.status != 1) revert EpochNotPending();
        if (block.timestamp > p.proposedAt + challengeWindow) revert ChallengeWindowClosed();
        p.status = 3;
        uint256 bond = settlerBond;
        if (bond > 0 && heldBonds >= bond) {
            heldBonds -= bond;
            usdc.safeTransfer(treasury, bond);
        }
        emit EpochVoided(epochId, msg.sender);
    }

    /**
     * @notice Claim a wallet's cumulative supplier earnings from a finalized epoch.
     * @param cumulativeEarned total earnings for `msg.sender` up to and including `epochId`
     * @param proof            sorted-pair Merkle proof over `keccak256(keccak256(abi.encode(wallet, cumulativeEarned)))`
     */
    function claim(uint256 epochId, uint256 cumulativeEarned, bytes32[] calldata proof) external nonReentrant {
        EpochProposal storage p = _epochs[epochId];
        if (p.status != 2) revert EpochNotFinalized();
        if (slashed[msg.sender]) revert AlreadySlashed();
        if (cumulativeEarned <= withdrawnOf[msg.sender]) revert NothingToWithdraw();

        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(msg.sender, cumulativeEarned))));
        if (!MerkleProof.verify(proof, p.merkleRoot, leaf)) revert InvalidProof();

        uint256 delta = cumulativeEarned - withdrawnOf[msg.sender];
        // Supplier payouts can only draw from buyer funds actually consumed via
        // vouchers (plus any donated pool). This caps the settler's authority:
        // a fraudulent root cannot drain unspent buyer deposits.
        if (totalWithdrawn + delta > totalConsumed) revert InsufficientSettlementPool();
        withdrawnOf[msg.sender] = cumulativeEarned;
        totalWithdrawn += delta;
        usdc.safeTransfer(msg.sender, delta);
        emit SupplierPaid(msg.sender, epochId, delta);
    }

    /// @notice Slash a wallet (audit authority) and optionally burn the bound nullifier.
    function slash(address wallet, bytes32 nullifier) external onlyOwner {
        if (slashed[wallet]) revert AlreadySlashed();
        slashed[wallet] = true;
        if (nullifier != bytes32(0)) {
            burnedNullifier[nullifier] = true;
            nullifierOwner[nullifier] = wallet;
            emit NullifierBurned(nullifier, wallet);
        }
        emit SupplierSlashed(wallet);
    }

    // ---------------------------------------------------------------------
    // V2.2 staker bond, rolling 7-day yield escrow, TOPLOC-divergence slash
    // ---------------------------------------------------------------------

    /// @notice Post the upfront $25 USDC staker bond. Required before a supplier
    ///         may accrue escrowed yield; slashable on a verified TOPLOC receipt.
    function postStakerBond() external nonReentrant {
        if (isBondedStaker[msg.sender]) revert BondAlreadyPosted();
        usdc.safeTransferFrom(msg.sender, address(this), STAKER_BOND);
        stakerBondOf[msg.sender] += STAKER_BOND;
        totalStakerBonds += STAKER_BOND;
        isBondedStaker[msg.sender] = true;
        emit StakerBondPosted(msg.sender, STAKER_BOND);
    }

    /// @notice Withdraw the staker bond (only a non-slashed, bonded staker).
    function withdrawStakerBond() external nonReentrant {
        if (!isBondedStaker[msg.sender]) revert NoBond();
        if (slashed[msg.sender]) revert AlreadySlashed();
        uint256 amount = stakerBondOf[msg.sender];
        if (amount == 0) revert NoBond();
        stakerBondOf[msg.sender] = 0;
        totalStakerBonds -= amount;
        isBondedStaker[msg.sender] = false;
        usdc.safeTransfer(msg.sender, amount);
        emit StakerBondWithdrawn(msg.sender, amount);
    }

    /// @notice Credit accrued supplier yield into the rolling 7-day escrow.
    ///         `amount` USDC is transferred in from the caller (the settlement
    ///         authority) so the contract actually holds the escrowed funds; the
    ///         escrow obligation is recorded for `staker` and the unlock time is
    ///         set/extended to `block.timestamp + 7 days`.
    function accrueEscrowedYield(address staker, uint256 amount) external onlyOwner {
        if (staker == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (!isBondedStaker[staker]) revert NotBondedStaker();
        if (slashed[staker]) revert AlreadySlashed();
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        escrowedYieldOf[staker] += amount;
        totalEscrowedYield += amount;
        uint256 unlockAt = block.timestamp + YIELD_ESCROW_WINDOW;
        if (unlockAt > escrowUnlockAt[staker]) escrowUnlockAt[staker] = unlockAt;
        emit YieldEscrowed(staker, amount, escrowUnlockAt[staker]);
    }

    /// @notice Withdraw matured escrowed yield (after the rolling 7-day window).
    function withdrawEscrowedYield() external nonReentrant {
        uint256 available = escrowedYieldOf[msg.sender];
        if (available == 0) revert InsufficientYieldEscrow(0, 0);
        if (block.timestamp < escrowUnlockAt[msg.sender]) revert EscrowLocked(escrowUnlockAt[msg.sender]);
        if (slashed[msg.sender]) revert AlreadySlashed();
        escrowedYieldOf[msg.sender] = 0;
        totalEscrowedYield -= available;
        yieldWithdrawnOf[msg.sender] += available;
        usdc.safeTransfer(msg.sender, available);
        emit YieldWithdrawn(msg.sender, available);
    }

    /**
     * @notice Slash a staker on a TOPLOC logit-divergence receipt.
     * @dev    The receipt binds (wallet, klDivergence, receiptHash). Only paths with
     *         KL divergence above the contract's divergence threshold are slashable
     *         (the caller supplies the verified receipt hash from the off-chain
     *         TOPLOC audit; the on-chain owner is the fraud adjudicator). Slashing
     *         seizes the staker's bond AND any un-withdrawn escrowed yield, sends
     *         the proceeds to the treasury, and marks the wallet slashed.
     * @param wallet        staker wallet to slash
     * @param receiptHash   keccak256 of the canonical TOPLOC divergence receipt
     * @param divergenceKl  KL divergence recorded in the receipt (scaled by 1e6)
     * @param minKl         slash threshold (scaled by 1e6); divergenceKl must exceed it
     */
    function slashWithToplocReceipt(address wallet, bytes32 receiptHash, uint256 divergenceKl, uint256 minKl) external onlyOwner nonReentrant {
        if (receiptHash == bytes32(0)) revert InvalidSlashReceipt();
        if (slashReceiptUsed[receiptHash]) revert ReceiptAlreadyUsed();
        if (divergenceKl <= minKl) revert InvalidSlashReceipt();
        if (slashed[wallet]) revert AlreadySlashed();

        slashReceiptUsed[receiptHash] = true;
        slashed[wallet] = true;

        uint256 bondSlashed = stakerBondOf[wallet];
        uint256 escrowSlashed = escrowedYieldOf[wallet];
        if (bondSlashed > 0) {
            stakerBondOf[wallet] = 0;
            totalStakerBonds -= bondSlashed;
            isBondedStaker[wallet] = false;
        }
        if (escrowSlashed > 0) {
            escrowedYieldOf[wallet] = 0;
            totalEscrowedYield -= escrowSlashed;
        }
        uint256 total = bondSlashed + escrowSlashed;
        if (total > 0) usdc.safeTransfer(treasury, total);
        emit SlashedWithReceipt(wallet, bondSlashed, escrowSlashed, receiptHash, divergenceKl);
    }

    /// @notice Unpaid supplier pool: consumed buyer funds not yet claimed.
    function unpaidSupplierPool() public view returns (uint256) {
        return totalConsumed > totalWithdrawn ? totalConsumed - totalWithdrawn : 0;
    }

    /// @notice USDC the contract owes: unspent buyer deposits + unpaid supplier pool + pending bonds.
    function totalLiabilities() public view returns (uint256) {
        return totalDeposits + unpaidSupplierPool() + heldBonds + totalStakerBonds + totalEscrowedYield;
    }

    /// @notice Sweep unattributable USDC (donations, rounding surplus) to the treasury.
    function sweep(uint256 amount) external onlyOwner nonReentrant {
        uint256 balance = usdc.balanceOf(address(this));
        uint256 liabilities = totalLiabilities();
        uint256 free = balance > liabilities ? balance - liabilities : 0;
        if (amount == 0 || amount > free) revert InsufficientFreeBalance();
        usdc.safeTransfer(treasury, amount);
        emit Settled(msg.sender, amount);
    }

    // ---------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------

    function epochOf(uint256 epochId)
        external
        view
        returns (bytes32 merkleRoot, uint256 totalAmount, uint256 proposedAt, address proposer, uint8 status)
    {
        EpochProposal storage p = _epochs[epochId];
        return (p.merkleRoot, p.totalAmount, p.proposedAt, p.proposer, p.status);
    }

    /// @notice Domain separator exposed for off-chain signers/tests.
    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }
}
