const { expect } = require("chai");
const { ethers } = require("hardhat");

const USDC = (n) => BigInt(n) * 1_000_000n;
const BOND = USDC(25);
const WEEK = 7 * 24 * 3600;

async function increaseTime(seconds) {
  await ethers.provider.send("evm_increaseTime", [seconds]);
  await ethers.provider.send("evm_mine", []);
}

describe("CredzClearinghouse V2.2 staker bond + rolling 7-day escrow + TOPLOC slash", function () {
  let usdc, clearing, owner, treasury, settler, staker, staker2, other;

  beforeEach(async function () {
    [owner, treasury, settler, staker, staker2, other] = await ethers.getSigners();
    const MockUSDC = await ethers.getContractFactory("MockUSDC");
    usdc = await MockUSDC.deploy();
    await usdc.waitForDeployment();
    const Clearing = await ethers.getContractFactory("CredzClearinghouse");
    clearing = await Clearing.deploy(await usdc.getAddress(), treasury.address, USDC(5), 3600);
    await clearing.waitForDeployment();
    for (const s of [owner, treasury, settler, staker, staker2, other]) {
      await (await usdc.mint(s.address, USDC(100_000))).wait();
      await (await usdc.connect(s).approve(await clearing.getAddress(), ethers.MaxUint256)).wait();
    }
  });

  it("exposes the V2.2 constants: $25 bond and 7-day escrow window", async function () {
    expect(await clearing.STAKER_BOND()).to.equal(BOND);
    expect(await clearing.YIELD_ESCROW_WINDOW()).to.equal(BigInt(WEEK));
  });

  it("postStakerBond pulls exactly 25 USDC and marks the wallet bonded", async function () {
    const before = await usdc.balanceOf(staker.address);
    await expect(clearing.connect(staker).postStakerBond())
      .to.emit(clearing, "StakerBondPosted")
      .withArgs(staker.address, BOND);
    expect(before - (await usdc.balanceOf(staker.address))).to.equal(BOND);
    expect(await clearing.stakerBondOf(staker.address)).to.equal(BOND);
    expect(await clearing.isBondedStaker(staker.address)).to.equal(true);
    expect(await clearing.totalStakerBonds()).to.equal(BOND);
  });

  it("cannot double-post a bond", async function () {
    await clearing.connect(staker).postStakerBond();
    await expect(clearing.connect(staker).postStakerBond()).to.be.revertedWithCustomError(clearing, "BondAlreadyPosted");
  });

  it("a non-slashed staker can withdraw their bond in full", async function () {
    await clearing.connect(staker).postStakerBond();
    const before = await usdc.balanceOf(staker.address);
    await expect(clearing.connect(staker).withdrawStakerBond())
      .to.emit(clearing, "StakerBondWithdrawn")
      .withArgs(staker.address, BOND);
    expect((await usdc.balanceOf(staker.address)) - before).to.equal(BOND);
    expect(await clearing.isBondedStaker(staker.address)).to.equal(false);
    expect(await clearing.totalStakerBonds()).to.equal(0n);
  });

  it("withdrawing without a bond reverts NoBond", async function () {
    await expect(clearing.connect(staker).withdrawStakerBond()).to.be.revertedWithCustomError(clearing, "NoBond");
  });

  it("accrueEscrowedYield requires a bonded staker and locks yield for 7 days", async function () {
    // Not bonded yet → reverts.
    await expect(clearing.accrueEscrowedYield(staker.address, USDC(10))).to.be.revertedWithCustomError(
      clearing,
      "NotBondedStaker",
    );
    await clearing.connect(staker).postStakerBond();
    await expect(clearing.accrueEscrowedYield(staker.address, USDC(10)))
      .to.emit(clearing, "YieldEscrowed");
    expect(await clearing.escrowedYieldOf(staker.address)).to.equal(USDC(10));
    expect(await clearing.totalEscrowedYield()).to.equal(USDC(10));
    const unlock = await clearing.escrowUnlockAt(staker.address);

    // Immediately withdrawable? No — locked.
    await expect(clearing.connect(staker).withdrawEscrowedYield()).to.be.revertedWithCustomError(
      clearing,
      "EscrowLocked",
    );

    // Two days in: still locked.
    await increaseTime(2 * 24 * 3600);
    await expect(clearing.connect(staker).withdrawEscrowedYield()).to.be.revertedWithCustomError(
      clearing,
      "EscrowLocked",
    );
    // After the full 7 days: withdrawable.
    await increaseTime(WEEK);
    const before = await usdc.balanceOf(staker.address);
    await expect(clearing.connect(staker).withdrawEscrowedYield())
      .to.emit(clearing, "YieldWithdrawn")
      .withArgs(staker.address, USDC(10));
    expect((await usdc.balanceOf(staker.address)) - before).to.equal(USDC(10));
    expect(await clearing.escrowedYieldOf(staker.address)).to.equal(0n);
    expect(await clearing.yieldWithdrawnOf(staker.address)).to.equal(USDC(10));
  });

  it("rolling escrow: a second accrual pushes the unlock date forward 7 days from then", async function () {
    await clearing.connect(staker).postStakerBond();
    await clearing.accrueEscrowedYield(staker.address, USDC(10));
    await increaseTime(3 * 24 * 3600); // 3 days later
    await clearing.accrueEscrowedYield(staker.address, USDC(5));
    const unlock = await clearing.escrowUnlockAt(staker.address);
    // 4 more days would be the first unlock; the second accrual extends it by 3 days.
    await increaseTime(4 * 24 * 3600);
    await expect(clearing.connect(staker).withdrawEscrowedYield()).to.be.revertedWithCustomError(clearing, "EscrowLocked");
    await increaseTime(3 * 24 * 3600);
    const before = await usdc.balanceOf(staker.address);
    await clearing.connect(staker).withdrawEscrowedYield();
    expect((await usdc.balanceOf(staker.address)) - before).to.equal(USDC(15));
    expect(unlock).to.be.greaterThan(0n);
  });

  it("slashWithToplocReceipt seizes bond + escrow to treasury and blocks withdrawal", async function () {
    await clearing.connect(staker).postStakerBond();
    await clearing.accrueEscrowedYield(staker.address, USDC(40));
    const receipt = ethers.keccak256(ethers.toUtf8Bytes("toploc-divergence-receipt-1"));
    const treasuryBefore = await usdc.balanceOf(treasury.address);
    const kl = 1500n; // 0.0015 scaled 1e6
    const minKl = 500n; // threshold
    await expect(clearing.slashWithToplocReceipt(staker.address, receipt, kl, minKl))
      .to.emit(clearing, "SlashedWithReceipt")
      .withArgs(staker.address, BOND, USDC(40), receipt, kl);
    expect((await usdc.balanceOf(treasury.address)) - treasuryBefore).to.equal(BOND + USDC(40));
    expect(await clearing.isBondedStaker(staker.address)).to.equal(false);
    expect(await clearing.escrowedYieldOf(staker.address)).to.equal(0n);
    expect(await clearing.totalStakerBonds()).to.equal(0n);
    expect(await clearing.totalEscrowedYield()).to.equal(0n);
    expect(await clearing.slashed(staker.address)).to.equal(true);

    // Bonded yield cannot be withdrawn after a slash.
    await increaseTime(WEEK);
    await expect(clearing.connect(staker).withdrawEscrowedYield()).to.be.revertedWithCustomError(
      clearing,
      "InsufficientYieldEscrow",
    );
    await expect(clearing.connect(staker).withdrawStakerBond()).to.be.revertedWithCustomError(clearing, "NoBond");
  });

  it("slashWithToplocReceipt rejects a divergence below threshold and replay of the same receipt", async function () {
    await clearing.connect(staker).postStakerBond();
    const receipt = ethers.keccak256(ethers.toUtf8Bytes("toploc-divergence-receipt-2"));
    await expect(
      clearing.slashWithToplocReceipt(staker.address, receipt, 400n, 500n),
    ).to.be.revertedWithCustomError(clearing, "InvalidSlashReceipt");
    // Equal to threshold is also rejected (must strictly exceed).
    await expect(
      clearing.slashWithToplocReceipt(staker.address, receipt, 500n, 500n),
    ).to.be.revertedWithCustomError(clearing, "InvalidSlashReceipt");

    await clearing.slashWithToplocReceipt(staker.address, receipt, 900n, 500n);
    // Replay of the same receipt against another wallet is rejected.
    await clearing.connect(staker2).postStakerBond();
    await expect(
      clearing.slashWithToplocReceipt(staker2.address, receipt, 900n, 500n),
    ).to.be.revertedWithCustomError(clearing, "ReceiptAlreadyUsed");
  });

  it("only the owner can slashWithToplocReceipt or accrue escrowed yield", async function () {
    await clearing.connect(staker).postStakerBond();
    const receipt = ethers.keccak256(ethers.toUtf8Bytes("toploc-divergence-receipt-3"));
    await expect(
      clearing.connect(other).slashWithToplocReceipt(staker.address, receipt, 900n, 500n),
    ).to.be.revertedWithCustomError(clearing, "OwnableUnauthorizedAccount");
    await expect(
      clearing.connect(other).accrueEscrowedYield(staker.address, USDC(1)),
    ).to.be.revertedWithCustomError(clearing, "OwnableUnauthorizedAccount");
  });

  it("cannot slash an already-slashed wallet", async function () {
    await clearing.connect(staker).postStakerBond();
    const r1 = ethers.keccak256(ethers.toUtf8Bytes("receipt-4a"));
    const r2 = ethers.keccak256(ethers.toUtf8Bytes("receipt-4b"));
    await clearing.slashWithToplocReceipt(staker.address, r1, 900n, 500n);
    await expect(clearing.slashWithToplocReceipt(staker.address, r2, 900n, 500n)).to.be.revertedWithCustomError(
      clearing,
      "AlreadySlashed",
    );
  });

  it("totalLiabilities includes staker bonds and escrowed yield", async function () {
    expect(await clearing.totalLiabilities()).to.equal(0n);
    await clearing.connect(staker).postStakerBond();
    expect(await clearing.totalLiabilities()).to.equal(BOND);
    await clearing.accrueEscrowedYield(staker.address, USDC(7));
    expect(await clearing.totalLiabilities()).to.equal(BOND + USDC(7));
    // Sweep cannot touch bonded/escrowed funds (they are liabilities).
    await expect(clearing.sweep(1n)).to.be.revertedWithCustomError(clearing, "InsufficientFreeBalance");
  });

  it("a slashed staker cannot withdraw their bond", async function () {
    await clearing.connect(staker).postStakerBond();
    const receipt = ethers.keccak256(ethers.toUtf8Bytes("receipt-5"));
    await clearing.slashWithToplocReceipt(staker.address, receipt, 1000n, 500n);
    await expect(clearing.connect(staker).withdrawStakerBond()).to.be.revertedWithCustomError(clearing, "NoBond");
  });
});
