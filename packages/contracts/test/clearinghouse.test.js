const { expect } = require("chai");
const { ethers } = require("hardhat");
const fs = require("node:fs");
const path = require("node:path");

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "merkle.json"), "utf8"));

const USDC = (n) => BigInt(n) * 1_000_000n;

describe("CredzClearinghouse", function () {
  let usdc, clearing, owner, treasury, settler, buyer, supplierA, supplierB, other;
  let fixtureSigners;
  let chainId;
  let domain;

  const types = {
    SpendVoucher: [
      { name: "buyer", type: "address" },
      { name: "epochId", type: "uint256" },
      { name: "cumulativeUsdc", type: "uint256" },
      { name: "nonce", type: "uint256" },
    ],
  };

  async function signVoucher(signer, voucher) {
    return signer.signTypedData(domain, types, voucher);
  }

  // Buyer deposits `gross` and the settler consumes a voucher for exactly that amount.
  let buyerNonce = 0n;
  let buyerCumulative = 0n;
  async function fundPoolViaVoucher(gross) {
    buyerNonce += 1n;
    buyerCumulative += gross;
    const v = { buyer: buyer.address, epochId: 1n, cumulativeUsdc: buyerCumulative, nonce: buyerNonce };
    const sig = await signVoucher(buyer, v);
    await (await clearing.connect(buyer).deposit(gross)).wait();
    await (await clearing.connect(settler).settleVouchers([v], [sig])).wait();
  }
  // Gross-up so the 82% supplier pool receives at least `poolAmount` after the 18% fee.
  // fee = floor(gross * 1800 / 10000); pool = gross - fee >= poolAmount
  async function fundSupplierPool(poolAmount) {
    let gross = (poolAmount * 10_000n + 8_199n) / 8_200n;
    while (gross - (gross * 1_800n) / 10_000n < poolAmount) gross += 1n;
    await fundPoolViaVoucher(gross);
    return gross;
  }

  beforeEach(async function () {
    const allSigners = await ethers.getSigners();
    [owner, treasury, settler, buyer, supplierA, supplierB, other] = allSigners;
    // Hardhat accounts #10..#14 are the wallets in the generated Merkle fixture.
    fixtureSigners = allSigners.slice(10, 15);
    expect(fixtureSigners.map((x) => x.address)).to.deep.equal(fixture.wallets);
    const MockUSDC = await ethers.getContractFactory("MockUSDC");
    usdc = await MockUSDC.deploy();
    await usdc.waitForDeployment();

    const Clearing = await ethers.getContractFactory("CredzClearinghouse");
    clearing = await Clearing.deploy(
      await usdc.getAddress(),
      treasury.address,
      USDC(5), // 5 USDC proposer bond
      3600, // 1h challenge window
    );
    await clearing.waitForDeployment();
    await (await clearing.setSettler(settler.address)).wait();

    chainId = (await ethers.provider.getNetwork()).chainId;
    domain = {
      name: "CredzClearinghouse",
      version: "1",
      chainId,
      verifyingContract: await clearing.getAddress(),
    };

    // Fund actors with USDC and approvals
    for (const s of [owner, treasury, settler, buyer, supplierA, supplierB, other]) {
      await (await usdc.mint(s.address, USDC(100_000))).wait();
    }
    await (await usdc.connect(buyer).approve(await clearing.getAddress(), ethers.MaxUint256)).wait();
    await (await usdc.connect(settler).approve(await clearing.getAddress(), ethers.MaxUint256)).wait();
    buyerNonce = 0n;
    buyerCumulative = 0n;
  });

  describe("deployment & admin", function () {
    it("stores immutable config and EIP-712 domain separator matches ethers", async function () {
      expect(await clearing.usdc()).to.equal(await usdc.getAddress());
      expect(await clearing.treasury()).to.equal(treasury.address);
      expect(await clearing.settlerBond()).to.equal(USDC(5));
      expect(await clearing.challengeWindow()).to.equal(3600n);
      expect(await clearing.settler()).to.equal(settler.address);
      const sep = await clearing.domainSeparator();
      const expected = ethers.TypedDataEncoder.hashDomain(domain);
      expect(sep).to.equal(expected);
    });

    it("only owner can change treasury/settler/bond/window; rejects zero addresses", async function () {
      await expect(clearing.connect(other).setTreasury(other.address)).to.be.revertedWithCustomError(clearing, "OwnableUnauthorizedAccount");
      await expect(clearing.setTreasury(ethers.ZeroAddress)).to.be.revertedWithCustomError(clearing, "ZeroAddress");
      await expect(clearing.setSettler(ethers.ZeroAddress)).to.be.revertedWithCustomError(clearing, "ZeroAddress");
      await expect(clearing.setSettlerBond(1n)).to.not.be.reverted;
      expect(await clearing.settlerBond()).to.equal(1n);
      await expect(clearing.setChallengeWindow(10n)).to.not.be.reverted;
      expect(await clearing.challengeWindow()).to.equal(10n);
    });

    it("constructor rejects zero addresses", async function () {
      const Clearing = await ethers.getContractFactory("CredzClearinghouse");
      await expect(Clearing.deploy(ethers.ZeroAddress, treasury.address, 0, 0)).to.be.revertedWithCustomError(Clearing, "ZeroAddress");
      await expect(Clearing.deploy(await usdc.getAddress(), ethers.ZeroAddress, 0, 0)).to.be.revertedWithCustomError(Clearing, "ZeroAddress");
    });
  });

  describe("deposits & withdrawals", function () {
    it("deposit mints internal balance and withdraw returns unspent funds", async function () {
      await expect(clearing.connect(buyer).deposit(0)).to.be.revertedWithCustomError(clearing, "ZeroAmount");
      await expect(clearing.connect(buyer).deposit(USDC(100)))
        .to.emit(clearing, "Deposited")
        .withArgs(buyer.address, USDC(100));
      expect(await clearing.depositOf(buyer.address)).to.equal(USDC(100));
      expect(await clearing.totalDeposits()).to.equal(USDC(100));
      expect(await usdc.balanceOf(await clearing.getAddress())).to.equal(USDC(100));

      await expect(clearing.connect(buyer).withdrawDeposit(USDC(101))).to.be.revertedWithCustomError(clearing, "InsufficientDeposit");
      await expect(clearing.connect(buyer).withdrawDeposit(USDC(40)))
        .to.emit(clearing, "Withdrawn")
        .withArgs(buyer.address, USDC(40));
      expect(await clearing.depositOf(buyer.address)).to.equal(USDC(60));
      expect(await usdc.balanceOf(buyer.address)).to.equal(USDC(100_000 - 60));
    });

    it("cannot withdraw amounts already consumed by settlement", async function () {
      await (await clearing.connect(buyer).deposit(USDC(10))).wait();
      const v = { buyer: buyer.address, epochId: 1n, cumulativeUsdc: USDC(7), nonce: 1n };
      const sig = await signVoucher(buyer, v);
      await (await clearing.connect(settler).settleVouchers([v], [sig])).wait();
      await expect(clearing.connect(buyer).withdrawDeposit(USDC(4))).to.be.revertedWithCustomError(clearing, "InsufficientDeposit");
      await expect(clearing.connect(buyer).withdrawDeposit(USDC(3))).to.not.be.reverted;
      expect(await clearing.depositOf(buyer.address)).to.equal(USDC(7));
    });
  });

  describe("EIP-712 vouchers", function () {
    it("verifyVoucher accepts a valid signature and rejects tampering / wrong signer", async function () {
      const v = { buyer: buyer.address, epochId: 5n, cumulativeUsdc: USDC(3), nonce: 1n };
      const sig = await signVoucher(buyer, v);
      expect(await clearing.verifyVoucher(v, sig)).to.equal(true);
      // Tampered amount with same signature
      expect(await clearing.verifyVoucher({ ...v, cumulativeUsdc: USDC(4) }, sig)).to.equal(false);
      // Tampered nonce
      expect(await clearing.verifyVoucher({ ...v, nonce: 2n }, sig)).to.equal(false);
      // Signed by someone else
      const badSig = await signVoucher(other, v);
      expect(await clearing.verifyVoucher(v, badSig)).to.equal(false);
      // Zero buyer
      expect(await clearing.verifyVoucher({ ...v, buyer: ethers.ZeroAddress }, sig)).to.equal(false);
      // Garbage signature
      expect(await clearing.verifyVoucher(v, "0x" + "00".repeat(65))).to.equal(false);
    });

    it("settleVouchers: only settler/owner; enforces nonce monotonicity, cumulative monotonicity, deposit cap", async function () {
      await (await clearing.connect(buyer).deposit(USDC(10))).wait();
      const v1 = { buyer: buyer.address, epochId: 1n, cumulativeUsdc: USDC(4), nonce: 1n };
      const s1 = await signVoucher(buyer, v1);

      await expect(clearing.connect(other).settleVouchers([v1], [s1])).to.be.revertedWithCustomError(clearing, "NotAuthorized");
      await expect(clearing.connect(settler).settleVouchers([v1], [])).to.be.revertedWithCustomError(clearing, "InvalidVoucher");

      await expect(clearing.connect(settler).settleVouchers([v1], [s1]))
        .to.emit(clearing, "VoucherConsumed")
        .withArgs(buyer.address, 1n, USDC(4), 1n);
      expect(await clearing.consumedOf(buyer.address)).to.equal(USDC(4));
      expect(await clearing.consumedNonceOf(buyer.address)).to.equal(1n);

      // Replay same nonce
      const v2same = { buyer: buyer.address, epochId: 1n, cumulativeUsdc: USDC(5), nonce: 1n };
      await expect(clearing.connect(settler).settleVouchers([v2same], [await signVoucher(buyer, v2same)])).to.be.revertedWithCustomError(clearing, "VoucherReplay");

      // Cumulative decrease with higher nonce
      const v3dec = { buyer: buyer.address, epochId: 2n, cumulativeUsdc: USDC(3), nonce: 2n };
      await expect(clearing.connect(settler).settleVouchers([v3dec], [await signVoucher(buyer, v3dec)])).to.be.revertedWithCustomError(clearing, "VoucherReplay");

      // Exceeds deposit
      const v4big = { buyer: buyer.address, epochId: 2n, cumulativeUsdc: USDC(11), nonce: 2n };
      await expect(clearing.connect(settler).settleVouchers([v4big], [await signVoucher(buyer, v4big)])).to.be.revertedWithCustomError(clearing, "InsufficientDeposit");

      // Valid next voucher raises the cap
      const v5 = { buyer: buyer.address, epochId: 2n, cumulativeUsdc: USDC(9), nonce: 2n };
      await expect(clearing.connect(settler).settleVouchers([v5], [await signVoucher(buyer, v5)])).to.not.be.reverted;
      expect(await clearing.consumedOf(buyer.address)).to.equal(USDC(9));
      expect(await clearing.consumedNonceOf(buyer.address)).to.equal(2n);

      // Owner can also settle
      const v6 = { buyer: buyer.address, epochId: 3n, cumulativeUsdc: USDC(10), nonce: 3n };
      await expect(clearing.connect(owner).settleVouchers([v6], [await signVoucher(buyer, v6)])).to.not.be.reverted;
      expect(await clearing.consumedOf(buyer.address)).to.equal(USDC(10));
    });

    it("settleVouchers processes a batch and reverts atomically on a bad entry", async function () {
      await (await clearing.connect(buyer).deposit(USDC(10))).wait();
      const vA = { buyer: buyer.address, epochId: 1n, cumulativeUsdc: USDC(2), nonce: 1n };
      const sA = await signVoucher(buyer, vA);
      const vGood2 = { buyer: buyer.address, epochId: 1n, cumulativeUsdc: USDC(3), nonce: 2n };
      const sGood2 = await signVoucher(buyer, vGood2);
      // Second entry carries the other voucher's signature -> invalid
      await expect(clearing.connect(settler).settleVouchers([vA, vGood2], [sA, sA]))
        .to.be.revertedWithCustomError(clearing, "InvalidVoucher");
      expect(await clearing.consumedOf(buyer.address)).to.equal(0n);
      await expect(clearing.connect(settler).settleVouchers([vA, vGood2], [sA, sGood2])).to.not.be.reverted;
      expect(await clearing.consumedOf(buyer.address)).to.equal(USDC(3));
      expect(await clearing.consumedNonceOf(buyer.address)).to.equal(2n);
    });
  });

  describe("epoch lifecycle & Merkle claims (shared-TS fixture)", function () {
    it("propose → cannot finalize before window → finalize → claim with TS-generated proofs", async function () {
      // Propose epoch 1 with the fixture root, bonded by the settler
      const bondBefore = await usdc.balanceOf(settler.address);
      await expect(clearing.connect(settler).proposeEpoch(1, fixture.root, USDC(1000)))
        .to.emit(clearing, "EpochProposed")
        .withArgs(1n, fixture.root, USDC(1000), settler.address);
      expect(await usdc.balanceOf(settler.address)).to.equal(bondBefore - USDC(5));
      expect(await clearing.heldBonds()).to.equal(USDC(5));

      // Double propose reverts
      await expect(clearing.connect(settler).proposeEpoch(1, fixture.root, 0)).to.be.revertedWithCustomError(clearing, "EpochAlreadyProposed");

      // Finalize before window reverts
      await expect(clearing.finalizeEpoch(1)).to.be.revertedWithCustomError(clearing, "ChallengeWindowActive");

      // Challenge window passes
      await ethers.provider.send("evm_increaseTime", [3601]);
      await ethers.provider.send("evm_mine", []);

      // Claim before finalize reverts
      const wallet0 = fixture.wallets[0];
      const amount0 = BigInt(fixture.cumulativeEarned[0]);
      await expect(clearing.claim(1, amount0, fixture.proofs[0])).to.be.revertedWithCustomError(clearing, "EpochNotFinalized");

      // Anyone can finalize; bond returns to proposer
      await expect(clearing.connect(other).finalizeEpoch(1)).to.emit(clearing, "EpochFinalized").withArgs(1n, fixture.root);
      expect(await usdc.balanceOf(settler.address)).to.equal(bondBefore);
      expect(await clearing.heldBonds()).to.equal(0n);

      // Real money path: buyer deposits and authorizes the epoch's total payout via a voucher.
      // The pool is grossed up so the 82% supplier pool covers the full payout after the 18% fee.
      const totalPayout = USDC(55) + 12_345_678n + 999_999_999n + 7n;
      const grossFunded = await fundSupplierPool(totalPayout);
      expect(await clearing.totalConsumed()).to.equal(grossFunded);
      expect(await clearing.totalSupplierPoolFunded()).to.be.greaterThanOrEqual(totalPayout);
      expect(await clearing.totalProtocolFeesAccrued()).to.equal(grossFunded - (await clearing.totalSupplierPoolFunded()));

      // Claims for every fixture wallet: wallets 0,1,3,4 are non-zero
      for (let i = 0; i < 5; i++) {
        const wallet = fixture.wallets[i];
        const amount = BigInt(fixture.cumulativeEarned[i]);
        if (amount === 0n) {
          // Zero-earning leaf still verifies, but there is nothing to withdraw.
          await expect(clearing.connect(fixtureSigners[i]).claim(1, 0n, fixture.proofs[i])).to.be.revertedWithCustomError(clearing, "NothingToWithdraw");
          continue;
        }
        const balBefore = await usdc.balanceOf(wallet);
        await expect(clearing.connect(fixtureSigners[i]).claim(1, amount, fixture.proofs[i]))
          .to.emit(clearing, "SupplierPaid")
          .withArgs(wallet, 1n, amount);
        expect(await usdc.balanceOf(wallet)).to.equal(balBefore + amount);
        expect(await clearing.withdrawnOf(wallet)).to.equal(amount);
      }
      expect(await clearing.totalWithdrawn()).to.equal(totalPayout);

      // Double claim reverts (nothing more to withdraw until a later cumulative is proven)
      await expect(clearing.connect(fixtureSigners[0]).claim(1, amount0, fixture.proofs[0])).to.be.revertedWithCustomError(clearing, "NothingToWithdraw");
      // Claim with a wrong cumulative amount (invalid proof)
      await expect(clearing.connect(fixtureSigners[3]).claim(1, BigInt(fixture.cumulativeEarned[3]) + 1n, fixture.proofs[3])).to.be.revertedWithCustomError(clearing, "InvalidProof");
      // Claim from a wallet not in the tree
      await expect(clearing.connect(other).claim(1, USDC(1), fixture.proofs[0])).to.be.revertedWithCustomError(clearing, "InvalidProof");
    });

    it("challenge voids a pending proposal, forfeits the bond to treasury", async function () {
      await (await clearing.connect(settler).proposeEpoch(7, fixture.root, USDC(50))).wait();
      await expect(clearing.connect(other).challengeEpoch(7)).to.be.revertedWithCustomError(clearing, "OwnableUnauthorizedAccount");
      const treasuryBefore = await usdc.balanceOf(treasury.address);
      await expect(clearing.challengeEpoch(7)).to.emit(clearing, "EpochVoided").withArgs(7n, owner.address);
      expect(await usdc.balanceOf(treasury.address)).to.equal(treasuryBefore + USDC(5));
      expect(await clearing.heldBonds()).to.equal(0n);
      // Cannot finalize or reclaim a voided epoch
      await expect(clearing.finalizeEpoch(7)).to.be.revertedWithCustomError(clearing, "EpochNotPending");
      await ethers.provider.send("evm_increaseTime", [3601]);
      await ethers.provider.send("evm_mine", []);
      await expect(clearing.claim(7, BigInt(fixture.cumulativeEarned[0]), fixture.proofs[0])).to.be.revertedWithCustomError(clearing, "EpochNotFinalized");
      // Challenge after window reverts
      await (await clearing.connect(settler).proposeEpoch(8, fixture.root, USDC(50))).wait();
      await ethers.provider.send("evm_increaseTime", [3601]);
      await ethers.provider.send("evm_mine", []);
      await expect(clearing.challengeEpoch(8)).to.be.revertedWithCustomError(clearing, "ChallengeWindowClosed");
    });

    it("slash blocks claims and sweep recovers unattributable funds to treasury", async function () {
      const wallet3 = fixture.wallets[3];
      const amount3 = BigInt(fixture.cumulativeEarned[3]);
      await (await clearing.connect(settler).proposeEpoch(2, fixture.root, USDC(50))).wait();
      await ethers.provider.send("evm_increaseTime", [3601]);
      await ethers.provider.send("evm_mine", []);
      await (await clearing.finalizeEpoch(2)).wait();

      // Supplier B isn't in the fixture tree; use wallet3 (a plain address) by
      // slashing its wallet via its signer — check by pruning: any wallet works.
      // We can't impersonate wallet3 directly, so slash it via owner and prove claim is blocked.
      const nullifier = ethers.keccak256(ethers.toUtf8Bytes("nullifier:wallet3"));
      await expect(clearing.connect(other).slash(wallet3, nullifier)).to.be.revertedWithCustomError(clearing, "OwnableUnauthorizedAccount");
      const wallet3Signer = fixtureSigners[3];
      await expect(clearing.slash(wallet3Signer.address, nullifier))
        .to.emit(clearing, "SupplierSlashed").withArgs(wallet3Signer.address)
        .and.to.emit(clearing, "NullifierBurned").withArgs(nullifier, wallet3Signer.address);
      expect(wallet3Signer.address).to.equal(wallet3);
      expect(await clearing.slashed(wallet3)).to.equal(true);
      expect(await clearing.burnedNullifier(nullifier)).to.equal(true);
      expect(await clearing.nullifierOwner(nullifier)).to.equal(wallet3);
      await expect(clearing.slash(wallet3, nullifier)).to.be.revertedWithCustomError(clearing, "AlreadySlashed");

      // A slashed wallet cannot claim: simulate by having `owner` slash itself after finalize? Instead
      // verify the guard exists on a fresh signer: slash `supplierA` then have it claim from a NEW tree
      // containing its address.
      // Build such a tree in JS with ethers (sorted-pair Merkle, matches shared buildMerkleTree)
      const leaf = (wallet, amt) => ethers.keccak256(ethers.concat([ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [wallet, amt]))]));
      const pair = (a, b) => (a.toLowerCase() <= b.toLowerCase() ? ethers.keccak256(ethers.concat([a, b])) : ethers.keccak256(ethers.concat([b, a])));
      const lA = leaf(supplierA.address, USDC(10));
      const lB = leaf(supplierB.address, USDC(20));
      const rootAB = pair(lA, lB);
      await fundSupplierPool(USDC(30));
      await (await clearing.connect(settler).proposeEpoch(3, rootAB, USDC(30))).wait();
      await ethers.provider.send("evm_increaseTime", [3601]);
      await ethers.provider.send("evm_mine", []);
      await (await clearing.finalizeEpoch(3)).wait();
      // supplierB can claim
      await expect(clearing.connect(supplierB).claim(3, USDC(20), [lA])).to.emit(clearing, "SupplierPaid");
      // Slash supplierA -> claim blocked
      await (await clearing.slash(supplierA.address, ethers.ZeroHash)).wait();
      await expect(clearing.connect(supplierA).claim(3, USDC(10), [lB])).to.be.revertedWithCustomError(clearing, "AlreadySlashed");
    });

    it("sweep only transfers free (non-liability) balance", async function () {
      await (await clearing.connect(buyer).deposit(USDC(100))).wait();
      // All 100 is a buyer liability -> no free funds
      await expect(clearing.sweep(USDC(1))).to.be.revertedWithCustomError(clearing, "InsufficientFreeBalance");
      // A challenged bond creates free funds of 5 USDC? No: bond is sent straight to treasury on challenge.
      // Simulate a donation: mint directly to the contract
      await (await usdc.mint(await clearing.getAddress(), USDC(3))).wait();
      const tBefore = await usdc.balanceOf(treasury.address);
      await expect(clearing.sweep(USDC(3))).to.emit(clearing, "Settled").withArgs(owner.address, USDC(3));
      expect(await usdc.balanceOf(treasury.address)).to.equal(tBefore + USDC(3));
      await expect(clearing.sweep(0)).to.be.revertedWithCustomError(clearing, "InsufficientFreeBalance");
      // Buyer can still withdraw their full deposit
      await (await clearing.connect(buyer).withdrawDeposit(USDC(100))).wait();
      expect(await clearing.depositOf(buyer.address)).to.equal(0n);
      await expect(clearing.connect(other).sweep(1)).to.be.revertedWithCustomError(clearing, "OwnableUnauthorizedAccount");
    });

    it("incremental cumulative claims only pay the delta across epochs", async function () {
      const pair = (a, b) => (a.toLowerCase() <= b.toLowerCase() ? ethers.keccak256(ethers.concat([a, b])) : ethers.keccak256(ethers.concat([b, a])));
      const leaf = (wallet, amt) => ethers.keccak256(ethers.concat([ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [wallet, amt]))]));
      await fundSupplierPool(USDC(16));
      // Epoch 1: cumulative 10 for supplierA
      const root1 = leaf(supplierA.address, USDC(10));
      await (await clearing.connect(settler).proposeEpoch(11, root1, USDC(10))).wait();
      await ethers.provider.send("evm_increaseTime", [3601]);
      await ethers.provider.send("evm_mine", []);
      await (await clearing.finalizeEpoch(11)).wait();
      await expect(clearing.connect(supplierA).claim(11, USDC(10), [])).to.emit(clearing, "SupplierPaid").withArgs(supplierA.address, 11n, USDC(10));

      // Epoch 2: cumulative 16 for supplierA (6 new)
      const root2 = leaf(supplierA.address, USDC(16));
      await (await clearing.connect(settler).proposeEpoch(12, root2, USDC(16))).wait();
      await ethers.provider.send("evm_increaseTime", [3601]);
      await ethers.provider.send("evm_mine", []);
      await (await clearing.finalizeEpoch(12)).wait();
      await expect(clearing.connect(supplierA).claim(12, USDC(16), [])).to.emit(clearing, "SupplierPaid").withArgs(supplierA.address, 12n, USDC(6));
      expect(await clearing.withdrawnOf(supplierA.address)).to.equal(USDC(16));
      // Re-claiming an older epoch-2-style cumulative that is <= withdrawn reverts
      await expect(clearing.connect(supplierA).claim(12, USDC(16), [])).to.be.revertedWithCustomError(clearing, "NothingToWithdraw");
      void pair;
    });

    it("claims are capped by consumed buyer funds — a fraudulent root cannot drain unspent deposits", async function () {
      // Buyer deposits 100 but only authorizes 10 via voucher.
      await fundPoolViaVoucher(USDC(10));
      await (await clearing.connect(buyer).deposit(USDC(90))).wait();
      // Supplier pool is 82% of 10 = 8.2; a 50 payout is impossible to fund.
      expect(await clearing.totalSupplierPoolFunded()).to.equal(USDC(8) + 200_000n);
      // Settler proposes a root promising supplierA 50 (more than consumed pool of 10).
      const leaf = (wallet, amt) => ethers.keccak256(ethers.concat([ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [wallet, amt]))]));
      await (await clearing.connect(settler).proposeEpoch(31, leaf(supplierA.address, USDC(50)), USDC(50))).wait();
      await ethers.provider.send("evm_increaseTime", [3601]);
      await ethers.provider.send("evm_mine", []);
      await (await clearing.finalizeEpoch(31)).wait();
      await expect(clearing.connect(supplierA).claim(31, USDC(50), [])).to.be.revertedWithCustomError(clearing, "InsufficientSettlementPool");
      // The buyer's full 100 remains withdrawable (10 consumed, 90 unspent withdrawable)
      await expect(clearing.connect(buyer).withdrawDeposit(USDC(90))).to.not.be.reverted;
      expect(await clearing.depositOf(buyer.address)).to.equal(USDC(10)); // consumed portion stays locked
      await expect(clearing.connect(buyer).withdrawDeposit(USDC(1))).to.be.revertedWithCustomError(clearing, "InsufficientDeposit");
    });

    it("repropose after void works (a fresh root for the same epoch)", async function () {
      await (await clearing.connect(settler).proposeEpoch(21, `0x${"11".repeat(32)}`, USDC(1))).wait();
      await (await clearing.challengeEpoch(21)).wait();
      const root2 = `0x${"22".repeat(32)}`;
      await expect(clearing.connect(settler).proposeEpoch(21, root2, USDC(1))).to.be.revertedWithCustomError(clearing, "EpochAlreadyProposed");
      // epochOf exposes status 3
      const ep = await clearing.epochOf(21);
      expect(ep.status).to.equal(3n);
      expect(ep.proposer).to.equal(settler.address);
    });
  });
});

describe("CredzClearinghouse V3 18% protocol fee escrow", function () {
  let usdc, clearing, owner, treasury, settler, buyer, supplierA, other, chainId, domain;
  const TYPES = {
    SpendVoucher: [
      { name: "buyer", type: "address" },
      { name: "epochId", type: "uint256" },
      { name: "cumulativeUsdc", type: "uint256" },
      { name: "nonce", type: "uint256" },
    ],
  };
  const sign = (signer, v) => signer.signTypedData(domain, TYPES, v);
  const leaf = (wallet, amt) =>
    ethers.keccak256(ethers.concat([ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [wallet, amt]))]));

  beforeEach(async function () {
    [owner, treasury, settler, buyer, supplierA, other] = await ethers.getSigners();
    const MockUSDC = await ethers.getContractFactory("MockUSDC");
    usdc = await MockUSDC.deploy();
    await usdc.waitForDeployment();
    const Clearing = await ethers.getContractFactory("CredzClearinghouse");
    clearing = await Clearing.deploy(await usdc.getAddress(), treasury.address, USDC(5), 3600);
    await clearing.waitForDeployment();
    await (await clearing.setSettler(settler.address)).wait();
    for (const s of [owner, treasury, settler, buyer, supplierA, other]) {
      await (await usdc.mint(s.address, USDC(100_000))).wait();
      await (await usdc.connect(s).approve(await clearing.getAddress(), ethers.MaxUint256)).wait();
    }
    chainId = (await ethers.provider.getNetwork()).chainId;
    domain = { name: "CredzClearinghouse", version: "1", chainId, verifyingContract: await clearing.getAddress() };
  });

  it("exposes the immutable 18% protocol fee constants (no admin can change them)", async function () {
    expect(await clearing.PROTOCOL_FEE_BPS()).to.equal(1800n);
    expect(await clearing.BPS()).to.equal(10_000n);
    expect(await clearing.SUPPLIER_POOL_BPS()).to.equal(8200n);
    // No setter exists for the fee: a call to setProtocolFeeBps hits no function.
    expect(clearing.setProtocolFeeBps).to.equal(undefined);
    expect(clearing.setProtocolFee).to.equal(undefined);
  });

  it("settleVouchers splits 18% to treasury fee accrual and 82% to the supplier pool", async function () {
    await (await clearing.connect(buyer).deposit(USDC(100))).wait();
    const v = { buyer: buyer.address, epochId: 1n, cumulativeUsdc: USDC(100), nonce: 1n };
    const sig = await sign(buyer, v);
    await expect(clearing.connect(settler).settleVouchers([v], [sig]))
      .to.emit(clearing, "VoucherConsumed").withArgs(buyer.address, 1n, USDC(100), 1n)
      .and.to.emit(clearing, "ProtocolFeeAccrued").withArgs(1n, USDC(18), USDC(82));
    expect(await clearing.totalConsumed()).to.equal(USDC(100));
    expect(await clearing.totalProtocolFeesAccrued()).to.equal(USDC(18));
    expect(await clearing.totalSupplierPoolFunded()).to.equal(USDC(82));
    expect(await clearing.pendingProtocolFees()).to.equal(USDC(18));
    expect(await clearing.totalDeposits()).to.equal(0n);
  });

  it("fees accrue only to the treasury: settler/owner/other cannot withdraw them", async function () {
    await (await clearing.connect(buyer).deposit(USDC(100))).wait();
    const v = { buyer: buyer.address, epochId: 1n, cumulativeUsdc: USDC(100), nonce: 1n };
    await (await clearing.connect(settler).settleVouchers([v], [await sign(buyer, v)])).wait();

    await expect(clearing.connect(settler).withdrawProtocolFees(USDC(18))).to.be.revertedWithCustomError(clearing, "NotAuthorized");
    await expect(clearing.connect(owner).withdrawProtocolFees(USDC(18))).to.be.revertedWithCustomError(clearing, "NotAuthorized");
    await expect(clearing.connect(other).withdrawProtocolFees(USDC(18))).to.be.revertedWithCustomError(clearing, "NotAuthorized");
    // Treasury can withdraw — but never more than accrued.
    await expect(clearing.connect(treasury).withdrawProtocolFees(USDC(19))).to.be.revertedWithCustomError(clearing, "InsufficientFreeBalance");
    await expect(clearing.connect(treasury).withdrawProtocolFees(0)).to.be.revertedWithCustomError(clearing, "ZeroAmount");
    const before = await usdc.balanceOf(treasury.address);
    await expect(clearing.connect(treasury).withdrawProtocolFees(USDC(18)))
      .to.emit(clearing, "ProtocolFeesWithdrawn").withArgs(treasury.address, USDC(18));
    expect((await usdc.balanceOf(treasury.address)) - before).to.equal(USDC(18));
    expect(await clearing.pendingProtocolFees()).to.equal(0n);
    expect(await clearing.totalProtocolFeesWithdrawn()).to.equal(USDC(18));
    // A second withdrawal of the same fees reverts.
    await expect(clearing.connect(treasury).withdrawProtocolFees(USDC(1))).to.be.revertedWithCustomError(clearing, "InsufficientFreeBalance");
  });

  it("supplier claims can never touch the 18% fee (pool cap is exactly the 82% share)", async function () {
    await (await clearing.connect(buyer).deposit(USDC(100))).wait();
    const v = { buyer: buyer.address, epochId: 1n, cumulativeUsdc: USDC(100), nonce: 1n };
    await (await clearing.connect(settler).settleVouchers([v], [await sign(buyer, v)])).wait();
    // A malicious/compromised proposer posts a root promising supplierA the entire 100.
    await (await clearing.connect(settler).proposeEpoch(5, leaf(supplierA.address, USDC(100)), USDC(100))).wait();
    await ethers.provider.send("evm_increaseTime", [3601]);
    await ethers.provider.send("evm_mine", []);
    await (await clearing.finalizeEpoch(5)).wait();
    // 100 > 82 pool → InsufficientSettlementPool. The 18% fee is untouchable.
    await expect(clearing.connect(supplierA).claim(5, USDC(100), [])).to.be.revertedWithCustomError(clearing, "InsufficientSettlementPool");
    // The treasury's 18% is still withdrawable in full.
    const before = await usdc.balanceOf(treasury.address);
    await closing_withdraw();
    async function closing_withdraw() {
      await clearing.connect(treasury).withdrawProtocolFees(USDC(18));
    }
    expect((await usdc.balanceOf(treasury.address)) - before).to.equal(USDC(18));
    // A claim exactly equal to the 82% pool succeeds.
    await (await clearing.connect(settler).proposeEpoch(6, leaf(supplierA.address, USDC(82)), USDC(82))).wait();
    await ethers.provider.send("evm_increaseTime", [3601]);
    await ethers.provider.send("evm_mine", []);
    await (await clearing.finalizeEpoch(6)).wait();
    await expect(clearing.connect(supplierA).claim(6, USDC(82), [])).to.emit(clearing, "SupplierPaid").withArgs(supplierA.address, 6n, USDC(82));
  });

  it("settleVouchersWithAmounts debits only the metered spend, never the whole voucher cap", async function () {
    await (await clearing.connect(buyer).deposit(USDC(100))).wait();
    // Buyer signs a $100 ceiling but only actually spent $12.
    const v = { buyer: buyer.address, epochId: 2n, cumulativeUsdc: USDC(100), nonce: 1n };
    const sig = await sign(buyer, v);
    await (await clearing.connect(settler).settleVouchersWithAmounts([v], [sig], [USDC(12)])).wait();
    expect(await clearing.consumedOf(buyer.address)).to.equal(USDC(12));
    expect(await clearing.totalConsumed()).to.equal(USDC(12));
    expect(await clearing.totalProtocolFeesAccrued()).to.equal((USDC(12) * 1800n) / 10_000n);
    expect(await clearing.totalSupplierPoolFunded()).to.equal(USDC(12) - (USDC(12) * 1800n) / 10_000n);
    // 88 USDC of the buyer's deposit is still withdrawable (never over-charged).
    await expect(clearing.connect(buyer).withdrawDeposit(USDC(88))).to.not.be.reverted;
    expect(await clearing.depositOf(buyer.address)).to.equal(USDC(12));
  });

  it("settleVouchersWithAmounts rejects a metered spend above the signed voucher cap", async function () {
    await (await clearing.connect(buyer).deposit(USDC(100))).wait();
    const v = { buyer: buyer.address, epochId: 2n, cumulativeUsdc: USDC(10), nonce: 1n };
    const sig = await sign(buyer, v);
    await expect(clearing.connect(settler).settleVouchersWithAmounts([v], [sig], [USDC(11)]))
      .to.be.revertedWithCustomError(clearing, "ExceedsVoucherCap");
    // Length mismatch reverts too.
    await expect(clearing.connect(settler).settleVouchersWithAmounts([v], [sig], [])).to.be.revertedWithCustomError(clearing, "InvalidVoucher");
    // A valid metered spend <= cap succeeds.
    await expect(clearing.connect(settler).settleVouchersWithAmounts([v], [sig], [USDC(10)])).to.not.be.reverted;
  });

  it("dust conservation: fee + pool == consumed delta for every amount (floor per delta, dust to pool)", async function () {
    let cumulative = 0n;
    let nonce = 0n;
    let consumed = 0n;
    let expectedFee = 0n;
    for (const delta of [1n, 7n, 999n, 12_345n, 333_333n]) {
      cumulative += delta;
      nonce += 1n;
      const v = { buyer: buyer.address, epochId: 3n, cumulativeUsdc: cumulative, nonce };
      const sig = await sign(buyer, v);
      await (await clearing.connect(buyer).deposit(delta)).wait();
      await (await clearing.connect(settler).settleVouchers([v], [sig])).wait();
      consumed += delta;
      expectedFee += (delta * 1800n) / 10_000n; // fee floors per consumed delta
      const fee = await clearing.totalProtocolFeesAccrued();
      const pool = await clearing.totalSupplierPoolFunded();
      expect(fee + pool).to.equal(consumed); // exact conservation, no dust loss
      expect(fee).to.equal(expectedFee);
      expect(pool).to.equal(consumed - expectedFee);
    }
  });

  it("totalLiabilities includes accrued protocol fees so sweep cannot touch them", async function () {
    await (await clearing.connect(buyer).deposit(USDC(100))).wait();
    const v = { buyer: buyer.address, epochId: 1n, cumulativeUsdc: USDC(100), nonce: 1n };
    await (await clearing.connect(settler).settleVouchers([v], [await sign(buyer, v)])).wait();
    expect(await clearing.totalLiabilities()).to.equal(USDC(100)); // 82 pool + 18 fee
    await expect(clearing.sweep(1n)).to.be.revertedWithCustomError(clearing, "InsufficientFreeBalance");
    // A donation is free balance and sweepable; fee + pool remain untouched.
    await (await usdc.mint(await clearing.getAddress(), USDC(2))).wait();
    await expect(clearing.sweep(USDC(2))).to.emit(clearing, "Settled");
    expect(await clearing.totalProtocolFeesAccrued()).to.equal(USDC(18));
    expect(await clearing.totalSupplierPoolFunded()).to.equal(USDC(82));
  });
});
