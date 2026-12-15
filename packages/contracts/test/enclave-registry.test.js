const { expect } = require("chai");
const { ethers } = require("hardhat");

const PCR0_A = "0x" + "aa".repeat(48); // SHA-384 Nitro PCR0 = 48 bytes
const PCR0_B = "0x" + "bb".repeat(48);
const ZERO = "0x" + "00".repeat(48);
const keccak = (hex) => ethers.keccak256(hex);

describe("EnclaveRegistry", function () {
  let registry, owner, other;

  beforeEach(async function () {
    [owner, other] = await ethers.getSigners();
    const Registry = await ethers.getContractFactory("EnclaveRegistry");
    registry = await Registry.deploy(owner.address);
    await registry.waitForDeployment();
  });

  it("exposes the mandatory 48h timelock", async function () {
    expect(await registry.TIMELOCK()).to.equal(48n * 3600n);
  });

  it("only the owner can schedule a measurement", async function () {
    await expect(
      registry.connect(other).scheduleMeasurement(PCR0_A, "sha256:buildA"),
    ).to.be.revertedWithCustomError(registry, "OwnableUnauthorizedAccount");
  });

  it("rejects the zero measurement", async function () {
    await expect(registry.scheduleMeasurement(ZERO, "bad")).to.be.revertedWithCustomError(
      registry,
      "ZeroMeasurement",
    );
    await expect(
      registry.scheduleMeasurement("0x" + "aa".repeat(32), "short"),
    ).to.be.revertedWithCustomError(registry, "InvalidMeasurementLength");
  });

  it("schedules a measurement that is NOT valid until the 48h timelock elapses", async function () {
    await expect(registry.scheduleMeasurement(PCR0_A, "sha256:buildA"))
      .to.emit(registry, "MeasurementScheduled");

    expect(await registry.isValidPcr0(PCR0_A)).to.equal(false);

    // Not yet matured: approve must revert with the timelock error.
    await expect(registry.approveMeasurement(PCR0_A))
      .to.be.revertedWithCustomError(registry, "TimelockNotElapsed");

    // 47h59m: still not matured.
    await ethers.provider.send("evm_increaseTime", [48 * 3600 - 60]);
    await ethers.provider.send("evm_mine", []);
    await expect(registry.approveMeasurement(PCR0_A))
      .to.be.revertedWithCustomError(registry, "TimelockNotElapsed");
  });

  it("approves only after the full 48h and then reports valid", async function () {
    await registry.scheduleMeasurement(PCR0_A, "sha256:buildA");
    await ethers.provider.send("evm_increaseTime", [48 * 3600]);
    await ethers.provider.send("evm_mine", []);

    await expect(registry.approveMeasurement(PCR0_A)).to.emit(registry, "MeasurementApproved");
    expect(await registry.approvedPcr0Hash(keccak(PCR0_A))).to.equal(true);
    expect(await registry.revokedPcr0Hash(keccak(PCR0_A))).to.equal(false);
    expect(await registry.isValidPcr0(PCR0_A)).to.equal(true);
    expect(await registry.metadataOf(keccak(PCR0_A))).to.equal("sha256:buildA");
  });

  it("cannot approve an unscheduled measurement", async function () {
    await expect(registry.approveMeasurement(PCR0_B))
      .to.be.revertedWithCustomError(registry, "NotScheduled");
  });

  it("cannot double-schedule an already approved measurement", async function () {
    await registry.scheduleMeasurement(PCR0_A, "sha256:buildA");
    await ethers.provider.send("evm_increaseTime", [48 * 3600]);
    await ethers.provider.send("evm_mine", []);
    await registry.approveMeasurement(PCR0_A);

    await expect(registry.scheduleMeasurement(PCR0_A, "again"))
      .to.be.revertedWithCustomError(registry, "AlreadyApproved");
  });

  it("revocation is IMMEDIATE (no timelock) and flips isValidPcr0 to false", async function () {
    await registry.scheduleMeasurement(PCR0_A, "sha256:buildA");
    await ethers.provider.send("evm_increaseTime", [48 * 3600]);
    await ethers.provider.send("evm_mine", []);
    await registry.approveMeasurement(PCR0_A);
    expect(await registry.isValidPcr0(PCR0_A)).to.equal(true);

    await expect(registry.revokeMeasurement(PCR0_A, "CVE-2026-0001"))
      .to.emit(registry, "MeasurementRevoked");
    expect(await registry.approvedPcr0Hash(keccak(PCR0_A))).to.equal(false);
    expect(await registry.revokedPcr0Hash(keccak(PCR0_A))).to.equal(true);
    expect(await registry.isValidPcr0(PCR0_A)).to.equal(false);
  });

  it("only the owner can revoke", async function () {
    await registry.scheduleMeasurement(PCR0_A, "sha256:buildA");
    await ethers.provider.send("evm_increaseTime", [48 * 3600]);
    await ethers.provider.send("evm_mine", []);
    await registry.approveMeasurement(PCR0_A);

    await expect(registry.connect(other).revokeMeasurement(PCR0_A, "x")).to.be.revertedWithCustomError(
      registry,
      "OwnableUnauthorizedAccount",
    );
  });

  it("a revoked measurement cannot be re-approved without re-scheduling + full timelock", async function () {
    await registry.scheduleMeasurement(PCR0_A, "sha256:buildA");
    await ethers.provider.send("evm_increaseTime", [48 * 3600]);
    await ethers.provider.send("evm_mine", []);
    await registry.approveMeasurement(PCR0_A);
    await registry.revokeMeasurement(PCR0_A, "bad");

    // Pending was deleted at approval; must re-schedule and wait again.
    await expect(registry.approveMeasurement(PCR0_A)).to.be.revertedWithCustomError(
      registry,
      "NotScheduled",
    );
    await registry.scheduleMeasurement(PCR0_A, "sha256:buildA2");
    await expect(registry.approveMeasurement(PCR0_A)).to.be.revertedWithCustomError(
      registry,
      "TimelockNotElapsed",
    );
    await ethers.provider.send("evm_increaseTime", [48 * 3600]);
    await ethers.provider.send("evm_mine", []);
    await registry.approveMeasurement(PCR0_A);
    expect(await registry.isValidPcr0(PCR0_A)).to.equal(true);
    expect(await registry.revokedPcr0Hash(keccak(PCR0_A))).to.equal(false);
  });

  it("keeps measurements independent (approving A does not approve B)", async function () {
    await registry.scheduleMeasurement(PCR0_A, "sha256:buildA");
    await ethers.provider.send("evm_increaseTime", [48 * 3600]);
    await ethers.provider.send("evm_mine", []);
    await registry.approveMeasurement(PCR0_A);

    expect(await registry.isValidPcr0(PCR0_A)).to.equal(true);
    expect(await registry.isValidPcr0(PCR0_B)).to.equal(false);
  });
});
