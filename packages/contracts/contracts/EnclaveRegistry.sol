// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title EnclaveRegistry
/// @notice On-chain registry of approved TEE enclave image measurements (AWS
///         Nitro PCR0 = 48-byte SHA-384 digest) for credz.ai confidential routing.
///
/// The buyer SDK performs a three-step dual-pin check before any HPKE sealing:
///   1. the Nitro attestation document verifies to the pinned AWS Nitro root (COSE),
///   2. its PCR0 is present in this registry (`isValidPcr0`), AND
///   3. the PCR0 equals the SDK's compiled-in `HARDCODED_SDK_RELEASE_PCR0`.
/// Any mismatch raises `SecurityAttestationMismatchError` and blocks HPKE.
///
/// Publishing is subject to a mandatory 48-hour public timelock: an admin can
/// only *schedule* a measurement; anyone can observe the pending change for two
/// days before it becomes valid. This prevents a compromised operator key from
/// silently whitelisting a malicious enclave image.
///
/// Revocation is immediate (a compromised image must be denylisted at once).
///
/// Storage note: Solidity only has fixed-bytes types up to `bytes32`, so the
/// 48-byte PCR0 is accepted as `bytes calldata` (length-checked == 48) and the
/// storage/mapping key is `keccak256(pcr0)` while the raw PCR0 is retained in
/// `pcr0Of` for off-chain readers.
contract EnclaveRegistry is Ownable {
    uint256 public constant TIMELOCK = 48 hours;
    uint256 public constant PCR0_LENGTH = 48;

    struct PendingMeasurement {
        uint256 readyAt;
        bool exists;
    }

    /// @notice key = keccak256(pcr0)
    mapping(bytes32 => bool) public approvedPcr0Hash;
    mapping(bytes32 => bool) public revokedPcr0Hash;
    mapping(bytes32 => PendingMeasurement) public pendingPcr0;
    /// @notice Raw 48-byte PCR0 retained per hash (for indexers / dashboards).
    mapping(bytes32 => bytes) public pcr0Of;
    /// @notice Human-readable metadata per measurement (build attestation URL, git sha, ...).
    mapping(bytes32 => string) public metadataOf;

    event MeasurementScheduled(bytes32 indexed pcr0Hash, bytes pcr0, uint64 readyAt, string metadata);
    event MeasurementApproved(bytes32 indexed pcr0Hash, bytes pcr0, string metadata);
    event MeasurementRevoked(bytes32 indexed pcr0Hash, bytes pcr0, string reason);

    error InvalidMeasurementLength(uint256 length);
    error ZeroMeasurement();
    error TimelockNotElapsed(uint256 readyAt, uint256 now_);
    error NotScheduled(bytes32 pcr0Hash);
    error AlreadyApproved(bytes32 pcr0Hash);
    error NotApproved(bytes32 pcr0Hash);

    constructor(address initialOwner) Ownable(initialOwner) {}

    function _hashPcr0(bytes calldata pcr0) internal pure returns (bytes32 h) {
        if (pcr0.length != PCR0_LENGTH) revert InvalidMeasurementLength(pcr0.length);
        bool allZero = true;
        for (uint256 i = 0; i < pcr0.length; i++) {
            if (pcr0[i] != 0) {
                allZero = false;
                break;
            }
        }
        if (allZero) revert ZeroMeasurement();
        h = keccak256(pcr0);
    }

    /// @notice Schedule a new enclave image measurement; it becomes valid after `TIMELOCK`.
    function scheduleMeasurement(bytes calldata pcr0, string calldata metadata) external onlyOwner {
        bytes32 h = _hashPcr0(pcr0);
        if (approvedPcr0Hash[h]) revert AlreadyApproved(h);
        uint64 readyAt = uint64(block.timestamp) + uint64(TIMELOCK);
        pendingPcr0[h] = PendingMeasurement({ readyAt: readyAt, exists: true });
        pcr0Of[h] = pcr0;
        metadataOf[h] = metadata;
        emit MeasurementScheduled(h, pcr0, readyAt, metadata);
    }

    /// @notice Approve a measurement whose timelock has elapsed.
    function approveMeasurement(bytes calldata pcr0) external onlyOwner {
        bytes32 h = _hashPcr0(pcr0);
        PendingMeasurement memory p = pendingPcr0[h];
        if (!p.exists) revert NotScheduled(h);
        if (block.timestamp < p.readyAt) revert TimelockNotElapsed(p.readyAt, block.timestamp);
        approvedPcr0Hash[h] = true;
        revokedPcr0Hash[h] = false;
        delete pendingPcr0[h];
        emit MeasurementApproved(h, pcr0, metadataOf[h]);
    }

    /// @notice Immediately revoke a measurement (e.g. an enclave image vulnerability).
    function revokeMeasurement(bytes calldata pcr0, string calldata reason) external onlyOwner {
        bytes32 h = _hashPcr0(pcr0);
        if (!approvedPcr0Hash[h]) revert NotApproved(h);
        approvedPcr0Hash[h] = false;
        revokedPcr0Hash[h] = true;
        emit MeasurementRevoked(h, pcr0, reason);
    }

    /// @notice The dual-pin read used by the Buyer SDK: approved AND not revoked.
    function isValidPcr0(bytes calldata pcr0) external view returns (bool) {
        if (pcr0.length != PCR0_LENGTH) return false;
        bytes32 h = keccak256(pcr0);
        return approvedPcr0Hash[h] && !revokedPcr0Hash[h];
    }

    /// @notice Hash-keyed variant for gas-free off-chain lookups (e.g. `eth_call` batching).
    function isValidPcr0Hash(bytes32 pcr0Hash) external view returns (bool) {
        return approvedPcr0Hash[pcr0Hash] && !revokedPcr0Hash[pcr0Hash];
    }
}
