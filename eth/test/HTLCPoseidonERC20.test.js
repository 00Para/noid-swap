"use strict";
/*
 * HTLCPoseidonERC20: unit, security, and gas tests.
 *
 * Uses the vendor Parano1d address vectors (test/vectors/addr-vectors.bin) and tests against the
 * REAL production HTLCPoseidonERC20 contract with ZERO test-only bypasses:
 *   - On each clean chain, Hardhat Account #0 deploys NoReturnToken at nonce 0 (LOCAL_USDT) and
 *     MockERC20 at nonce 1 (LOCAL_USDC), exercising the real allowlisted addresses.
 *   - Specialized token behaviours (fee-on-transfer, false/malformed return, reentrancy, EOA,
 *     EIP-1967 proxy USDC) are placed at LOCAL_USDC via `hardhat_setCode` and cleaned up on
 *     chain recycle.
 */
const { expect } = require("chai");
const hre = require("hardhat");
const { ethers } = hre;
const { createProvider } = require("hardhat/internal/core/providers/construction");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { createChainBudget } = require("./helpers/chain-budget.js");

const HOUR = 3600;
const VEC = fs.readFileSync(path.resolve(__dirname, "vectors/addr-vectors.bin"));
const hex = (b) => "0x" + Buffer.from(b).toString("hex");
const vec = (i) => ({
  secret: hex(VEC.subarray(i * 64, i * 64 + 32)),
  addr: hex(VEC.subarray(i * 64 + 32, i * 64 + 64)),
});
const V_ZERO = vec(0); // all-zero secret (cheapest calldata)
const V_ONES = vec(1); // all-0xff secret (dearest calldata)
const V_PUBLISHED = vec(2); // 00 01 .. 1f -> o1lqvrmv...9xw2
const V_OTHER = vec(5000);

const PINNED_V2_CODE_HASH = "0xf510d2a368c730339fa7cf5e023bcf2429d5732793f043e03025780bb7043ff3";
const PINNED_ERC20_CODE_HASH = "0xb9237752a1eaca85e0d07a24d9861a63522b74aceb0211268123de1f840dd624";

const EXPECTED_CONSTANTS = {
  MAINNET_USDT: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
  MAINNET_USDC: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  SEPOLIA_USDC: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
  SEPOLIA_USDT: "0x1adE36a1905c705CE492c4889c0509D4F2e64467",
  LOCAL_USDT: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  LOCAL_USDC: "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512",
};

const now = async () => (await ethers.provider.getBlock("latest")).timestamp;
const increaseTime = async (s) => {
  await ethers.provider.send("evm_increaseTime", [s]);
  await ethers.provider.send("evm_mine", []);
};
const setNextTimestamp = (t) => ethers.provider.send("evm_setNextBlockTimestamp", [t]);

describe("HTLCPoseidonERC20 (ERC-20 USDT/USDC locked on a Parano1d address)", function () {
  this.timeout(900000);
  const amount = 1_000_000n; // 1.000000 USDT/USDC (6 decimals)
  let htlc = null;
  let usdt = null; // NoReturnToken deployed at LOCAL_USDT (Account #0 nonce 0)
  let usdc = null; // MockERC20 deployed at LOCAL_USDC (Account #0 nonce 1)
  let alice, bob, carol;
  let htlcFactory, noReturnFactory, mockErc20Factory;
  const gasReport = {};

  const chain = createChainBudget(ethers, {
    what: "HTLCPoseidonERC20 tests",
    onRecycle: () => {
      htlc = null;
      usdt = null;
      usdc = null;
    },
    probe: async (n) => {
      const H = await (await ethers.getContractFactory("Poseidon2bHarness")).deploy();
      for (let i = 0; i < n; i++) await H.addr(V_PUBLISHED.secret);
    },
  });

  /** Ensure clean deployment with NoReturnToken at LOCAL_USDT and MockERC20 at LOCAL_USDC. */
  async function need(perms, { forceFresh = false } = {}) {
    if (forceFresh) await chain.recycle();
    await chain.budget(perms);
    if (!htlc) {
      [alice, bob, carol] = await ethers.getSigners();
      // Account #0 nonce 0 -> LOCAL_USDT
      usdt = await noReturnFactory.connect(alice).deploy();
      await usdt.waitForDeployment();
      expect(await usdt.getAddress()).to.equal(EXPECTED_CONSTANTS.LOCAL_USDT);
      // Account #0 nonce 1 -> LOCAL_USDC
      usdc = await mockErc20Factory.connect(alice).deploy();
      await usdc.waitForDeployment();
      expect(await usdc.getAddress()).to.equal(EXPECTED_CONSTANTS.LOCAL_USDC);
      // Account #0 nonce 2 -> HTLCPoseidonERC20
      htlc = await htlcFactory.connect(alice).deploy();
      await htlc.waitForDeployment();

      const htlcAddr = await htlc.getAddress();
      await usdt.mint(alice.address, 100_000_000n);
      await usdt.connect(alice).approve(htlcAddr, 100_000_000n);
      await usdc.mint(alice.address, 100_000_000n);
      await usdc.connect(alice).approve(htlcAddr, 100_000_000n);
    }
    return htlc;
  }

  /** Replace LOCAL_USDC bytecode via hardhat_setCode with a freshly deployed contract's runtime bytecode. */
  async function installAtLocalUsdc(contractName) {
    const tmp = await (await ethers.getContractFactory(contractName)).connect(carol).deploy();
    await tmp.waitForDeployment();
    const runtime = await ethers.provider.getCode(await tmp.getAddress());
    await ethers.provider.send("hardhat_setCode", [EXPECTED_CONSTANTS.LOCAL_USDC, runtime]);
    return ethers.getContractAt(contractName, EXPECTED_CONSTANTS.LOCAL_USDC);
  }

  async function lockToken(tokenAddr, lockAddr, receiver, { value = amount, delta = 2 * HOUR, from = alice } = {}) {
    const timelock = (await now()) + delta;
    const rcv = receiver || bob.address;
    const tx = await htlc.connect(from).newLock(lockAddr, timelock, rcv, tokenAddr, value);
    const rc = await tx.wait();
    const lockId = await htlc.computeLockId(from.address, rcv, tokenAddr, value, lockAddr, timelock);
    return { lockId, timelock, receiver: rcv, value, token: tokenAddr, tx, rc };
  }

  const errOf = (e) => {
    if (e && e.data !== undefined && e.data !== "0x") {
      try {
        const x = htlc.interface.parseError(e.data);
        if (x) return x.name;
      } catch (_) {
        /* fall through */
      }
      return "UNKNOWN:" + String(e.data).slice(0, 10);
    }
    if (e && /out of gas/i.test(String(e.message))) return "OOG";
    if (e && e.data === "0x") return "EMPTY";
    throw e;
  };

  async function tryClaim(lockId, secret, gasLimit, from = carol) {
    try {
      const tx = await htlc.connect(from).claim(lockId, secret, { gasLimit });
      const rc = await tx.wait();
      return { ok: true, gasUsed: Number(rc.gasUsed) };
    } catch (e) {
      return { ok: false, err: errOf(e) };
    }
  }

  before(async () => {
    htlcFactory = await ethers.getContractFactory("HTLCPoseidonERC20");
    noReturnFactory = await ethers.getContractFactory("NoReturnToken");
    mockErc20Factory = await ethers.getContractFactory("MockERC20");
    [alice, bob, carol] = await ethers.getSigners();
    await chain.calibrate();
    await chain.recycle();
  });

  describe("interface, allowlist, and bytecode", () => {
    it("exposes exact expected functions, errors, and events; no Addr view selector in runtime bytecode", async () => {
      await need(0);
      const names = htlc.interface.fragments
        .filter((f) => f.type === "function")
        .map((f) => f.name)
        .sort();
      expect(names).to.deep.equal([
        "LOCAL_USDC",
        "LOCAL_USDT",
        "MAINNET_USDC",
        "MAINNET_USDT",
        "MIN_CLAIM_GAS",
        "RECOMMENDED_CLAIM_GAS_LIMIT",
        "SEPOLIA_USDC",
        "SEPOLIA_USDT",
        "claim",
        "computeLockId",
        "getLock",
        "isAllowedToken",
        "newLock",
        "refund",
      ]);

      const errs = htlc.interface.fragments
        .filter((f) => f.type === "error")
        .map((f) => f.name)
        .sort();
      expect(errs).to.deep.equal(
        [
          "AlreadyClaimed",
          "AlreadyRefunded",
          "BadCalldataLength",
          "InsufficientGas",
          "InvalidPreimage",
          "InvalidReceiver",
          "LockAlreadyExists",
          "LockNotFound",
          "NotSender",
          "Reentrancy",
          "TimelockExpired",
          "TimelockNotExpired",
          "TimelockNotInFuture",
          "TokenNotAllowed",
          "TransferFailed",
          "UnsupportedToken",
          "ZeroAmount",
          "ZeroReceiver",
        ].sort()
      );

      const evs = htlc.interface.fragments
        .filter((f) => f.type === "event")
        .map((f) => f.format("sighash"))
        .sort();
      expect(evs).to.deep.equal(
        [
          "Locked(bytes32,address,address,address,uint256,bytes32,uint256)",
          "Claimed(bytes32,bytes32)",
          "Refunded(bytes32)",
        ].sort()
      );

      const code = await ethers.provider.getCode(await htlc.getAddress());
      for (const sig of [
        "addrOf(bytes32)",
        "addr(bytes32)",
        "derive(bytes32,uint32)",
        "addrStock(bytes32)",
        "permute(uint256[4])",
      ]) {
        const sel = ethers.id(sig).slice(2, 10);
        expect(code.includes(sel), `selector of ${sig} must not be in deployed code`).to.equal(false);
      }
    });

    it("allowlist constants match spec, none is address(0), and isAllowedToken enforces chainId 31337", async () => {
      await need(0);
      for (const [key, expected] of Object.entries(EXPECTED_CONSTANTS)) {
        const actual = await htlc[key]();
        expect(actual).to.equal(expected);
        expect(actual).to.not.equal(ethers.ZeroAddress);
      }
      expect(await htlc.isAllowedToken(EXPECTED_CONSTANTS.LOCAL_USDT)).to.equal(true);
      expect(await htlc.isAllowedToken(EXPECTED_CONSTANTS.LOCAL_USDC)).to.equal(true);
      expect(await htlc.isAllowedToken(EXPECTED_CONSTANTS.MAINNET_USDT)).to.equal(false);
      expect(await htlc.isAllowedToken(EXPECTED_CONSTANTS.MAINNET_USDC)).to.equal(false);
      expect(await htlc.isAllowedToken(EXPECTED_CONSTANTS.SEPOLIA_USDT)).to.equal(false);
      expect(await htlc.isAllowedToken(EXPECTED_CONSTANTS.SEPOLIA_USDC)).to.equal(false);
      expect(await htlc.isAllowedToken(ethers.ZeroAddress)).to.equal(false);
      expect(await htlc.isAllowedToken(bob.address)).to.equal(false);
    });

    it("deploys identical runtime bytecode across chainIds 1, 11155111, 31337, 1337, 42161 and enforces exact per-chain allowlists", async () => {
      const art = await hre.artifacts.readArtifact("HTLCPoseidonERC20");
      const iface = new ethers.Interface(art.abi);
      const candidates = { ...EXPECTED_CONSTANTS, ZERO: ethers.ZeroAddress };
      const expectedAllowedByChain = {
        1: ["MAINNET_USDT", "MAINNET_USDC"],
        11155111: ["SEPOLIA_USDC", "SEPOLIA_USDT"],
        31337: ["LOCAL_USDT", "LOCAL_USDC"],
        1337: ["LOCAL_USDT", "LOCAL_USDC"],
        42161: [],
      };

      for (const [cidStr, expectedAllowed] of Object.entries(expectedAllowedByChain)) {
        const cid = Number(cidStr);
        const cfg = {
          ...hre.config,
          networks: {
            ...hre.config.networks,
            hardhat: { ...hre.config.networks.hardhat, chainId: cid },
          },
        };
        const prov = await createProvider(cfg, "hardhat", hre.artifacts);
        const [from] = await prov.request({ method: "eth_accounts" });
        const txHash = await prov.request({
          method: "eth_sendTransaction",
          params: [{ from, data: art.bytecode, gas: "0x600000" }],
        });
        const rc = await prov.request({ method: "eth_getTransactionReceipt", params: [txHash] });
        const code = await prov.request({ method: "eth_getCode", params: [rc.contractAddress, "latest"] });
        expect(ethers.keccak256(code), `chainId ${cid} runtime codehash mismatch`).to.equal(PINNED_ERC20_CODE_HASH);

        const allowed = [];
        for (const [name, addr] of Object.entries(candidates)) {
          const ret = await prov.request({
            method: "eth_call",
            params: [{ to: rc.contractAddress, data: iface.encodeFunctionData("isAllowedToken", [addr]) }, "latest"],
          });
          if (iface.decodeFunctionResult("isAllowedToken", ret)[0]) allowed.push(name);
        }
        expect(allowed.sort(), `chainId ${cid} allowlist mismatch`).to.deep.equal(expectedAllowed.slice().sort());
      }
    });

    it("runtime codehash is deterministic, distinct from HTLCPoseidonV2 (which is unchanged), and < 24,576 bytes", async () => {
      await need(0);
      const code1 = await ethers.provider.getCode(await htlc.getAddress());
      const second = await htlcFactory.connect(bob).deploy();
      await second.waitForDeployment();
      const code2 = await ethers.provider.getCode(await second.getAddress());
      expect(code1).to.equal(code2); // zero constructor args / zero immutables

      const size = (code1.length - 2) / 2;
      const hash = ethers.keccak256(code1);
      const dep = await htlc.deploymentTransaction().wait();
      console.log(
        `        HTLCPoseidonERC20 deployed size ${size} bytes, deployment gas ${dep.gasUsed}, runtime code hash ${hash}`
      );
      expect(size).to.be.lessThan(24576);
      expect(hash).to.not.equal(PINNED_V2_CODE_HASH);
      expect(hash).to.equal(PINNED_ERC20_CODE_HASH);

      // Verify HTLCPoseidonV2 runtime codehash is 100% unchanged
      const v2 = await (await ethers.getContractFactory("HTLCPoseidonV2")).connect(carol).deploy();
      await v2.waitForDeployment();
      const v2Hash = ethers.keccak256(await ethers.provider.getCode(await v2.getAddress()));
      expect(v2Hash).to.equal(PINNED_V2_CODE_HASH);
    });
  });

  describe("USDT (NoReturnToken, void-return) and USDC (MockERC20, bool-return) happy paths", () => {
    it("USDT void-return: lock -> claim happy path + computeLockId + raw Locked log (4 topics, 128B data) + raw getLock (288B)", async () => {
      await need(1);
      const htlcAddr = await htlc.getAddress();
      const tokenAddr = EXPECTED_CONSTANTS.LOCAL_USDT;
      const timelock = (await now()) + 2 * HOUR;

      const tx = await htlc.connect(alice).newLock(V_PUBLISHED.addr, timelock, bob.address, tokenAddr, amount);
      const rc = await tx.wait();

      const lockId = await htlc.computeLockId(alice.address, bob.address, tokenAddr, amount, V_PUBLISHED.addr, timelock);
      expect(lockId).to.equal(
        ethers.solidityPackedKeccak256(
          ["address", "address", "address", "uint256", "bytes32", "uint256"],
          [alice.address, bob.address, tokenAddr, amount, V_PUBLISHED.addr, timelock]
        )
      );

      // Assert raw Locked event topics (t.length === 4) and 128-byte data layout
      const lockedTopic0 = ethers.id("Locked(bytes32,address,address,address,uint256,bytes32,uint256)");
      const lockedLog = rc.logs.find(
        (l) => l.address.toLowerCase() === htlcAddr.toLowerCase() && l.topics[0] === lockedTopic0
      );
      expect(lockedLog).to.not.equal(undefined);
      expect(lockedLog.topics.length).to.equal(4);
      expect(lockedLog.topics[1]).to.equal(lockId);
      expect(lockedLog.topics[2]).to.equal(ethers.zeroPadValue(alice.address.toLowerCase(), 32));
      expect(lockedLog.topics[3]).to.equal(ethers.zeroPadValue(bob.address.toLowerCase(), 32));
      expect((lockedLog.data.length - 2) / 2).to.equal(128);
      const [evToken, evAmount, evLockAddr, evTimelock] = ethers.AbiCoder.defaultAbiCoder().decode(
        ["address", "uint256", "bytes32", "uint256"],
        lockedLog.data
      );
      expect(evToken).to.equal(tokenAddr);
      expect(evAmount).to.equal(amount);
      expect(evLockAddr).to.equal(V_PUBLISHED.addr);
      expect(evTimelock).to.equal(BigInt(timelock));

      // Assert raw getLock ABI return layout is exactly 288 bytes (9 x 32-byte words)
      const rawGetLock = await ethers.provider.call({
        to: htlcAddr,
        data: htlc.interface.encodeFunctionData("getLock", [lockId]),
      });
      expect((rawGetLock.length - 2) / 2).to.equal(288);
      const decoded = ethers.AbiCoder.defaultAbiCoder().decode(
        ["address", "address", "address", "uint256", "bytes32", "uint256", "bool", "bool", "bytes32"],
        rawGetLock
      );
      expect(decoded[0]).to.equal(alice.address);
      expect(decoded[1]).to.equal(bob.address);
      expect(decoded[2]).to.equal(tokenAddr);
      expect(decoded[3]).to.equal(amount);
      expect(decoded[4]).to.equal(V_PUBLISHED.addr);
      expect(decoded[5]).to.equal(BigInt(timelock));
      expect(decoded[6]).to.equal(false);
      expect(decoded[7]).to.equal(false);
      expect(decoded[8]).to.equal(ethers.ZeroHash);

      expect(await usdt.balanceOf(htlcAddr)).to.equal(amount);

      // Third-party claim pays fixed receiver bob
      const bobBefore = await usdt.balanceOf(bob.address);
      const claimTx = await htlc.connect(carol).claim(lockId, V_PUBLISHED.secret, { gasLimit: 1_250_000 });
      await expect(claimTx).to.emit(htlc, "Claimed").withArgs(lockId, V_PUBLISHED.secret);
      expect(await usdt.balanceOf(bob.address)).to.equal(bobBefore + amount);
      expect(await usdt.balanceOf(htlcAddr)).to.equal(0n);

      const l = await htlc.getLock(lockId);
      expect(l.claimed).to.equal(true);
      expect(l.refunded).to.equal(false);
      expect(l.preimage).to.equal(V_PUBLISHED.secret);
    });

    it("USDT void-return: lock -> refund happy path after timelock", async () => {
      await need(0);
      const htlcAddr = await htlc.getAddress();
      const aliceBefore = await usdt.balanceOf(alice.address);
      const { lockId, timelock } = await lockToken(EXPECTED_CONSTANTS.LOCAL_USDT, V_OTHER.addr, bob.address, {
        delta: HOUR,
      });
      expect(await usdt.balanceOf(alice.address)).to.equal(aliceBefore - amount);
      expect(await usdt.balanceOf(htlcAddr)).to.equal(amount);

      await setNextTimestamp(timelock);
      await expect(htlc.connect(alice).refund(lockId)).to.emit(htlc, "Refunded").withArgs(lockId);
      expect(await usdt.balanceOf(alice.address)).to.equal(aliceBefore);
      expect(await usdt.balanceOf(htlcAddr)).to.equal(0n);

      const l = await htlc.getLock(lockId);
      expect(l.refunded).to.equal(true);
      expect(l.claimed).to.equal(false);
      expect(l.preimage).to.equal(ethers.ZeroHash);
    });

    it("USDC bool-return: lock -> claim happy path", async () => {
      await need(1);
      const htlcAddr = await htlc.getAddress();
      const bobBefore = await usdc.balanceOf(bob.address);
      const { lockId } = await lockToken(EXPECTED_CONSTANTS.LOCAL_USDC, V_PUBLISHED.addr, bob.address);
      expect(await usdc.balanceOf(htlcAddr)).to.equal(amount);

      const tx = await htlc.connect(carol).claim(lockId, V_PUBLISHED.secret, { gasLimit: 1_250_000 });
      await expect(tx).to.emit(htlc, "Claimed").withArgs(lockId, V_PUBLISHED.secret);
      expect(await usdc.balanceOf(bob.address)).to.equal(bobBefore + amount);
      expect(await usdc.balanceOf(htlcAddr)).to.equal(0n);
      expect((await htlc.getLock(lockId)).preimage).to.equal(V_PUBLISHED.secret);
    });

    it("USDC bool-return: lock -> refund happy path", async () => {
      await need(0);
      const aliceBefore = await usdc.balanceOf(alice.address);
      const { lockId, timelock } = await lockToken(EXPECTED_CONSTANTS.LOCAL_USDC, V_OTHER.addr, bob.address, {
        delta: HOUR,
      });
      await setNextTimestamp(timelock);
      await expect(htlc.connect(alice).refund(lockId)).to.emit(htlc, "Refunded").withArgs(lockId);
      expect(await usdc.balanceOf(alice.address)).to.equal(aliceBefore);
    });
  });

  describe("newLock validations, allowlist, native ETH rejection, and adversarial tokens", () => {
    it("rejects zero amount, zero receiver, self receiver, past/current timelock, duplicate lock, and unknown getLock", async () => {
      await need(0);
      const htlcAddr = await htlc.getAddress();
      const tl = (await now()) + 2 * HOUR;
      const t = EXPECTED_CONSTANTS.LOCAL_USDC;

      await expect(htlc.connect(alice).newLock(V_PUBLISHED.addr, tl, bob.address, t, 0n)).to.be.revertedWithCustomError(
        htlc,
        "ZeroAmount"
      );
      await expect(
        htlc.connect(alice).newLock(V_PUBLISHED.addr, tl, ethers.ZeroAddress, t, amount)
      ).to.be.revertedWithCustomError(htlc, "ZeroReceiver");
      await expect(
        htlc.connect(alice).newLock(V_PUBLISHED.addr, tl, htlcAddr, t, amount)
      ).to.be.revertedWithCustomError(htlc, "InvalidReceiver");
      await expect(
        htlc.connect(alice).newLock(V_PUBLISHED.addr, tl, t, t, amount)
      ).to.be.revertedWithCustomError(htlc, "InvalidReceiver");
      await expect(
        htlc.connect(alice).newLock(V_PUBLISHED.addr, tl, EXPECTED_CONSTANTS.LOCAL_USDT, EXPECTED_CONSTANTS.LOCAL_USDT, amount)
      ).to.be.revertedWithCustomError(htlc, "InvalidReceiver");
      await expect(htlc.connect(alice).newLock(V_PUBLISHED.addr, 0, bob.address, t, amount)).to.be.revertedWithCustomError(
        htlc,
        "TimelockNotInFuture"
      );
      await expect(
        htlc.connect(alice).newLock(V_PUBLISHED.addr, await now(), bob.address, t, amount)
      ).to.be.revertedWithCustomError(htlc, "TimelockNotInFuture");

      await htlc.connect(alice).newLock(V_PUBLISHED.addr, tl, bob.address, t, amount);
      await expect(
        htlc.connect(alice).newLock(V_PUBLISHED.addr, tl, bob.address, t, amount)
      ).to.be.revertedWithCustomError(htlc, "LockAlreadyExists");
      await expect(htlc.getLock(ethers.ZeroHash)).to.be.revertedWithCustomError(htlc, "LockNotFound");
    });

    it("rejects non-allowlisted token with TokenNotAllowed BEFORE any external call", async () => {
      await need(0);
      const tl = (await now()) + 2 * HOUR;
      // NonAllowlistedProbe reverts ShouldNeverBeCalled() if ANY call reaches it.
      const probe = await (await ethers.getContractFactory("NonAllowlistedProbe")).connect(carol).deploy();
      await probe.waitForDeployment();
      await expect(
        htlc.connect(alice).newLock(V_PUBLISHED.addr, tl, bob.address, await probe.getAddress(), amount)
      ).to.be.revertedWithCustomError(htlc, "TokenNotAllowed");

      await expect(
        htlc.connect(alice).newLock(V_PUBLISHED.addr, tl, bob.address, ethers.ZeroAddress, amount)
      ).to.be.revertedWithCustomError(htlc, "TokenNotAllowed");
      await expect(
        htlc.connect(alice).newLock(V_PUBLISHED.addr, tl, bob.address, EXPECTED_CONSTANTS.MAINNET_USDC, amount)
      ).to.be.revertedWithCustomError(htlc, "TokenNotAllowed");
      await expect(
        htlc.connect(alice).newLock(V_PUBLISHED.addr, tl, bob.address, EXPECTED_CONSTANTS.SEPOLIA_USDC, amount)
      ).to.be.revertedWithCustomError(htlc, "TokenNotAllowed");

      // Ordering invariant: receiver == nonAllowedToken MUST still revert TokenNotAllowed (not InvalidReceiver)
      const probeAddr = await probe.getAddress();
      await expect(
        htlc.connect(alice).newLock(V_PUBLISHED.addr, tl, probeAddr, probeAddr, amount)
      ).to.be.revertedWithCustomError(htlc, "TokenNotAllowed");
      await expect(
        htlc.connect(alice).newLock(V_PUBLISHED.addr, tl, EXPECTED_CONSTANTS.MAINNET_USDC, EXPECTED_CONSTANTS.MAINNET_USDC, amount)
      ).to.be.revertedWithCustomError(htlc, "TokenNotAllowed");
      await expect(
        htlc.connect(alice).newLock(V_PUBLISHED.addr, tl, EXPECTED_CONSTANTS.SEPOLIA_USDC, EXPECTED_CONSTANTS.SEPOLIA_USDC, amount)
      ).to.be.revertedWithCustomError(htlc, "TokenNotAllowed");
    });

    it("rejects native ETH sent directly or via non-payable newLock", async () => {
      await need(0);
      const htlcAddr = await htlc.getAddress();
      await expect(alice.sendTransaction({ to: htlcAddr, value: 1n })).to.be.reverted;
      const tl = (await now()) + 2 * HOUR;
      const data = htlc.interface.encodeFunctionData("newLock", [
        V_PUBLISHED.addr,
        tl,
        bob.address,
        EXPECTED_CONSTANTS.LOCAL_USDC,
        amount,
      ]);
      await expect(alice.sendTransaction({ to: htlcAddr, data, value: 1n })).to.be.reverted;
    });

    it("rejects EOA (no code) at allowlisted token address with TransferFailed", async () => {
      await need(0, { forceFresh: true });
      await ethers.provider.send("hardhat_setCode", [EXPECTED_CONSTANTS.LOCAL_USDC, "0x"]);
      const tl = (await now()) + 2 * HOUR;
      await expect(
        htlc.connect(alice).newLock(V_PUBLISHED.addr, tl, bob.address, EXPECTED_CONSTANTS.LOCAL_USDC, amount)
      ).to.be.revertedWithCustomError(htlc, "TransferFailed");
      await chain.recycle();
    });

    it("rejects fee-on-transfer token (FeeToken at LOCAL_USDC) with UnsupportedToken", async () => {
      await need(0, { forceFresh: true });
      const feeTok = await installAtLocalUsdc("FeeToken");
      await feeTok.mint(alice.address, 10_000_000n);
      await feeTok.connect(alice).approve(await htlc.getAddress(), 10_000_000n);
      const tl = (await now()) + 2 * HOUR;
      const lockId = await htlc.computeLockId(
        alice.address,
        bob.address,
        EXPECTED_CONSTANTS.LOCAL_USDC,
        amount,
        V_PUBLISHED.addr,
        tl
      );
      await expect(
        htlc.connect(alice).newLock(V_PUBLISHED.addr, tl, bob.address, EXPECTED_CONSTANTS.LOCAL_USDC, amount)
      ).to.be.revertedWithCustomError(htlc, "UnsupportedToken");
      await expect(htlc.getLock(lockId)).to.be.revertedWithCustomError(htlc, "LockNotFound");
      await chain.recycle();
    });

    it("rejects false-returning, malformed-32B, short-return (TransferFailed) and lying/shrinking tokens (UnsupportedToken)", async () => {
      await need(1, { forceFresh: true });
      const weird = await installAtLocalUsdc("WeirdReturnToken");
      const htlcAddr = await htlc.getAddress();
      await weird.mint(alice.address, 10_000_000n);
      await weird.mint(htlcAddr, 500n); // non-zero initial balance so mode 4 can shrink it
      await weird.connect(alice).approve(htlcAddr, 10_000_000n);
      const tl = (await now()) + 2 * HOUR;

      // mode 1: transferFrom returns false -> TransferFailed
      await weird.setMode(1);
      await expect(
        htlc.connect(alice).newLock(V_PUBLISHED.addr, tl, bob.address, EXPECTED_CONSTANTS.LOCAL_USDC, amount)
      ).to.be.revertedWithCustomError(htlc, "TransferFailed");

      // mode 2: transferFrom returns uint256(2) (non-bool 32B) -> TransferFailed
      await weird.setMode(2);
      await expect(
        htlc.connect(alice).newLock(V_PUBLISHED.addr, tl, bob.address, EXPECTED_CONSTANTS.LOCAL_USDC, amount)
      ).to.be.revertedWithCustomError(htlc, "TransferFailed");

      // mode 3: transferFrom returns 1 byte -> TransferFailed
      await weird.setMode(3);
      await expect(
        htlc.connect(alice).newLock(V_PUBLISHED.addr, tl, bob.address, EXPECTED_CONSTANTS.LOCAL_USDC, amount)
      ).to.be.revertedWithCustomError(htlc, "TransferFailed");

      // mode 4: balance shrinks (afterBal < beforeBal) -> UnsupportedToken (not arithmetic Panic)
      await weird.setMode(4);
      await expect(
        htlc.connect(alice).newLock(V_PUBLISHED.addr, tl, bob.address, EXPECTED_CONSTANTS.LOCAL_USDC, amount)
      ).to.be.revertedWithCustomError(htlc, "UnsupportedToken");

      // mode 5: returns true without moving tokens -> UnsupportedToken
      await weird.setMode(5);
      await expect(
        htlc.connect(alice).newLock(V_PUBLISHED.addr, tl, bob.address, EXPECTED_CONSTANTS.LOCAL_USDC, amount)
      ).to.be.revertedWithCustomError(htlc, "UnsupportedToken");

      // Lock normally under mode 0, then verify mode 1 (false return) on outbound claim() -> TransferFailed
      await weird.setMode(0);
      const { lockId } = await lockToken(EXPECTED_CONSTANTS.LOCAL_USDC, V_PUBLISHED.addr, bob.address, { delta: HOUR });
      await weird.setMode(1);
      await expect(
        htlc.connect(carol).claim(lockId, V_PUBLISHED.secret, { gasLimit: 1_250_000 })
      ).to.be.revertedWithCustomError(htlc, "TransferFailed");
      expect((await htlc.getLock(lockId)).claimed).to.equal(false);

      // Outbound refund() with mode 1 -> TransferFailed; restoring mode 0 allows refund
      await increaseTime(HOUR + 1);
      await expect(htlc.connect(alice).refund(lockId)).to.be.revertedWithCustomError(htlc, "TransferFailed");
      await weird.setMode(0);
      await expect(htlc.connect(alice).refund(lockId)).to.emit(htlc, "Refunded").withArgs(lockId);

      await chain.recycle();
    });
  });

  describe("claim, timelock boundaries, calldata length, and refund state machine", () => {
    it("wrong secret, SHA-256 digest as lockAddr, unknown lock, double claim revert without mutating state", async () => {
      await need(4);
      const sha = "0x" + crypto.createHash("sha256").update(Buffer.from(V_OTHER.secret.slice(2), "hex")).digest("hex");
      const a = await lockToken(EXPECTED_CONSTANTS.LOCAL_USDC, V_OTHER.addr, bob.address);
      const b = await lockToken(EXPECTED_CONSTANTS.LOCAL_USDC, sha, bob.address);

      await expect(htlc.connect(bob).claim(a.lockId, V_ONES.secret, { gasLimit: 1_250_000 })).to.be.revertedWithCustomError(
        htlc,
        "InvalidPreimage"
      );
      await expect(htlc.connect(bob).claim(b.lockId, V_OTHER.secret, { gasLimit: 1_250_000 })).to.be.revertedWithCustomError(
        htlc,
        "InvalidPreimage"
      );
      await expect(htlc.claim(ethers.id("nope"), V_OTHER.secret, { gasLimit: 1_250_000 })).to.be.revertedWithCustomError(
        htlc,
        "LockNotFound"
      );
      expect((await htlc.getLock(a.lockId)).claimed).to.equal(false);

      await htlc.connect(bob).claim(a.lockId, V_OTHER.secret, { gasLimit: 1_250_000 });
      await expect(htlc.connect(bob).claim(a.lockId, V_OTHER.secret, { gasLimit: 1_250_000 })).to.be.revertedWithCustomError(
        htlc,
        "AlreadyClaimed"
      );
    });

    it("exact timelock boundary: claim succeeds at timelock-1, reverts TimelockExpired at timelock (even cheaply with wrong secret)", async () => {
      await need(2);
      const a = await lockToken(EXPECTED_CONSTANTS.LOCAL_USDT, V_ZERO.addr, bob.address);
      await setNextTimestamp(a.timelock - 1);
      await htlc.connect(bob).claim(a.lockId, V_ZERO.secret, { gasLimit: 1_250_000 });
      expect((await htlc.getLock(a.lockId)).claimed).to.equal(true);

      const b = await lockToken(EXPECTED_CONSTANTS.LOCAL_USDC, V_ONES.addr, bob.address, { delta: HOUR });
      await setNextTimestamp(b.timelock);
      await expect(htlc.connect(bob).claim(b.lockId, V_ZERO.secret, { gasLimit: 1_250_000 })).to.be.revertedWithCustomError(
        htlc,
        "TimelockExpired"
      );

      // Cheap failure check: expired claim reverts TimelockExpired even below MIN_CLAIM_GAS
      const c = await lockToken(EXPECTED_CONSTANTS.LOCAL_USDC, V_ONES.addr, bob.address, { delta: HOUR });
      await setNextTimestamp(c.timelock);
      expect(await tryClaim(c.lockId, V_ONES.secret, 80_000)).to.deep.equal({ ok: false, err: "TimelockExpired" });
    });

    it("exact refund boundary and rules: TimelockNotExpired at timelock-1, succeeds at timelock, NotSender, AlreadyClaimed, AlreadyRefunded, LockNotFound", async () => {
      await need(2);
      const a = await lockToken(EXPECTED_CONSTANTS.LOCAL_USDC, V_OTHER.addr, bob.address);
      await expect(htlc.connect(alice).refund(a.lockId)).to.be.revertedWithCustomError(htlc, "TimelockNotExpired");
      await setNextTimestamp(a.timelock - 1);
      await expect(htlc.connect(alice).refund(a.lockId)).to.be.revertedWithCustomError(htlc, "TimelockNotExpired");
      await setNextTimestamp(a.timelock);
      await expect(htlc.connect(bob).refund(a.lockId)).to.be.revertedWithCustomError(htlc, "NotSender");
      await expect(htlc.connect(carol).refund(a.lockId)).to.be.revertedWithCustomError(htlc, "NotSender");

      await expect(htlc.connect(alice).refund(a.lockId)).to.emit(htlc, "Refunded").withArgs(a.lockId);
      await expect(htlc.connect(alice).refund(a.lockId)).to.be.revertedWithCustomError(htlc, "AlreadyRefunded");
      await expect(htlc.connect(bob).claim(a.lockId, V_OTHER.secret, { gasLimit: 1_250_000 })).to.be.revertedWithCustomError(
        htlc,
        "AlreadyRefunded"
      );
      await expect(htlc.connect(alice).refund(ethers.id("none"))).to.be.revertedWithCustomError(htlc, "LockNotFound");

      // Refund after claim -> AlreadyClaimed
      const b = await lockToken(EXPECTED_CONSTANTS.LOCAL_USDT, V_PUBLISHED.addr, bob.address, { delta: HOUR });
      await htlc.connect(bob).claim(b.lockId, V_PUBLISHED.secret, { gasLimit: 1_250_000 });
      await increaseTime(HOUR + 1);
      await expect(htlc.connect(alice).refund(b.lockId)).to.be.revertedWithCustomError(htlc, "AlreadyClaimed");
    });

    it("msg.data.length == 68 strictly enforced: padded calldata reverts BadCalldataLength, short reverts in ABI decoder", async () => {
      await need(1);
      const a = await lockToken(EXPECTED_CONSTANTS.LOCAL_USDC, V_PUBLISHED.addr, bob.address);
      const sel = htlc.interface.getFunction("claim").selector;
      const to = await htlc.getAddress();
      const send = async (data) => {
        try {
          const tx = await carol.sendTransaction({ to, data, gasLimit: 1_250_000 });
          await tx.wait();
          return "ok";
        } catch (e) {
          return errOf(e);
        }
      };
      const good = sel + a.lockId.slice(2) + V_PUBLISHED.secret.slice(2);
      expect((good.length - 2) / 2).to.equal(68);
      expect(await send(good + "00")).to.equal("BadCalldataLength"); // 69 bytes
      expect(await send(good + "00".repeat(32))).to.equal("BadCalldataLength"); // 100 bytes
      expect(await send(sel + a.lockId.slice(2) + "00" + V_PUBLISHED.secret.slice(2))).to.equal("BadCalldataLength");
      expect(await send(good.slice(0, -2))).to.equal("EMPTY"); // 67 bytes
      expect(await send(sel + a.lockId.slice(2))).to.equal("EMPTY"); // 36 bytes
      expect((await htlc.getLock(a.lockId)).claimed).to.equal(false);
      expect(await send(good)).to.equal("ok");
      expect((await htlc.getLock(a.lockId)).claimed).to.equal(true);
    });
  });

  describe("reentrancy protection and blacklisted-receiver hazard", () => {
    it("malicious ERC-20 at LOCAL_USDC attempting reentrancy on newLock, claim, and refund is rejected with Reentrancy()", async () => {
      await need(2, { forceFresh: true });
      const reTok = await installAtLocalUsdc("ReentrantERC20");
      const htlcAddr = await htlc.getAddress();
      const reentrancySelector = htlc.interface.getError("Reentrancy").selector;

      await reTok.mint(alice.address, 20_000_000n);
      await reTok.connect(alice).approve(htlcAddr, 20_000_000n);

      // 1. Re-enter claim() during newLock's transferFrom
      const tl1 = (await now()) + HOUR;
      const id1 = await htlc.computeLockId(
        alice.address,
        bob.address,
        EXPECTED_CONSTANTS.LOCAL_USDC,
        amount,
        V_PUBLISHED.addr,
        tl1
      );
      const claimData1 = htlc.interface.encodeFunctionData("claim", [id1, V_PUBLISHED.secret]);
      await reTok.arm(htlcAddr, claimData1, true, false, false);
      await htlc.connect(alice).newLock(V_PUBLISHED.addr, tl1, bob.address, EXPECTED_CONSTANTS.LOCAL_USDC, amount);
      expect(await reTok.attempts()).to.equal(1n);
      expect(await reTok.successes()).to.equal(0n);
      expect(await reTok.lastRevertData()).to.equal(reentrancySelector);

      // 2. Re-enter claim() during claim's transfer -> rejected with Reentrancy(), paid exactly once
      const bobBefore = await reTok.balanceOf(bob.address);
      await reTok.arm(htlcAddr, claimData1, false, true, false);
      await htlc.connect(carol).claim(id1, V_PUBLISHED.secret, { gasLimit: 1_250_000 });
      expect(await reTok.attempts()).to.equal(1n);
      expect(await reTok.successes()).to.equal(0n);
      expect(await reTok.lastRevertData()).to.equal(reentrancySelector);
      expect(await reTok.balanceOf(bob.address)).to.equal(bobBefore + amount);

      // 3. Re-enter refund() during refund's transfer -> rejected with Reentrancy(), refunded exactly once
      await reTok.arm(htlcAddr, "0x", false, false, false);
      const lock2 = await lockToken(EXPECTED_CONSTANTS.LOCAL_USDC, V_OTHER.addr, bob.address, { delta: HOUR });
      await increaseTime(HOUR + 1);
      const refundData2 = htlc.interface.encodeFunctionData("refund", [lock2.lockId]);
      const aliceBefore = await reTok.balanceOf(alice.address);
      await reTok.arm(htlcAddr, refundData2, false, true, false);
      await htlc.connect(alice).refund(lock2.lockId);
      expect(await reTok.attempts()).to.equal(1n);
      expect(await reTok.successes()).to.equal(0n);
      expect(await reTok.lastRevertData()).to.equal(reentrancySelector);
      expect(await reTok.balanceOf(alice.address)).to.equal(aliceBefore + amount);

      // 4. Bubbling reentrancy revert causes outer newLock to revert TransferFailed with state rolled back
      const tl3 = (await now()) + HOUR;
      const newLockData = htlc.interface.encodeFunctionData("newLock", [
        V_ZERO.addr,
        tl3 + 10,
        bob.address,
        EXPECTED_CONSTANTS.LOCAL_USDC,
        1n,
      ]);
      await reTok.arm(htlcAddr, newLockData, true, false, true);
      await expect(
        htlc.connect(alice).newLock(V_ZERO.addr, tl3, bob.address, EXPECTED_CONSTANTS.LOCAL_USDC, amount)
      ).to.be.revertedWithCustomError(htlc, "TransferFailed");

      await chain.recycle();
    });

    it("blacklisted receiver on proxied USDC: claim reverts TransferFailed, state rolls back, sender refunds after timelock", async () => {
      await need(1, { forceFresh: true });
      const impl = await (await ethers.getContractFactory("ProxyMockUSDCImpl")).connect(carol).deploy();
      await impl.waitForDeployment();
      const proxyRaw = await installAtLocalUsdc("MinimalERC1967Proxy");
      await proxyRaw.setImplementation(await impl.getAddress());
      const pUsdc = await ethers.getContractAt("ProxyMockUSDCImpl", EXPECTED_CONSTANTS.LOCAL_USDC);

      const htlcAddr = await htlc.getAddress();
      await pUsdc.mint(alice.address, 10_000_000n);
      await pUsdc.connect(alice).approve(htlcAddr, 10_000_000n);

      const { lockId } = await lockToken(EXPECTED_CONSTANTS.LOCAL_USDC, V_PUBLISHED.addr, bob.address, { delta: HOUR });
      await pUsdc.setBlacklisted(bob.address, true);

      await expect(
        htlc.connect(carol).claim(lockId, V_PUBLISHED.secret, { gasLimit: 1_250_000 })
      ).to.be.revertedWithCustomError(htlc, "TransferFailed");
      expect((await htlc.getLock(lockId)).claimed).to.equal(false);

      await increaseTime(HOUR + 1);
      await expect(htlc.connect(alice).refund(lockId)).to.emit(htlc, "Refunded").withArgs(lockId);
      expect(await pUsdc.balanceOf(alice.address)).to.equal(10_000_000n);

      await chain.recycle();
    });
  });

  describe("gas floor (InsufficientGas) and worst-case empirical measurements", () => {
    it("InsufficientGas: below MIN_CLAIM_GAS claim reverts early and leaves lock claimable", async () => {
      await need(1);
      const floor = Number(await htlc.MIN_CLAIM_GAS());
      const recommended = Number(await htlc.RECOMMENDED_CLAIM_GAS_LIMIT());
      const a = await lockToken(EXPECTED_CONSTANTS.LOCAL_USDT, V_PUBLISHED.addr, bob.address);
      const r = await tryClaim(a.lockId, V_PUBLISHED.secret, floor - 60_000);
      expect(r).to.deep.equal({ ok: false, err: "InsufficientGas" });
      expect((await htlc.getLock(a.lockId)).claimed).to.equal(false);
      expect((await tryClaim(a.lockId, V_PUBLISHED.secret, recommended)).ok).to.equal(true);
    });

    it("binary-search gas floor & worst-case 0xff secret cold zero-balance receiver on USDT (NoReturnToken) and USDC (MockERC20)", async () => {
      const floor = Number(await (await need(0)).MIN_CLAIM_GAS());
      const recommended = Number(await htlc.RECOMMENDED_CLAIM_GAS_LIMIT());

      for (const [label, tokenAddr] of [
        ["USDT_NoReturn", EXPECTED_CONSTANTS.LOCAL_USDT],
        ["USDC_MockERC20", EXPECTED_CONSTANTS.LOCAL_USDC],
      ]) {
        let n = 0;
        const attempt = async (limit, secret = V_ONES, warmReceiver = null) => {
          await need(1);
          const receiver = warmReceiver || ethers.Wallet.createRandom().address; // zero balance (cold SSTORE 0 -> non-zero)
          const a = await lockToken(tokenAddr, secret.addr, receiver, { value: 1000n + BigInt(n++) });
          return tryClaim(a.lockId, secret.secret, limit);
        };

        expect((await attempt(recommended)).ok, `${label}: recommended gas limit must succeed`).to.equal(true);

        let lo = floor - 100_000;
        let hi = recommended;
        expect((await attempt(lo)).err).to.equal("InsufficientGas");
        while (hi - lo > 1) {
          const mid = (lo + hi) >> 1;
          const r = await attempt(mid);
          if (r.ok) {
            hi = mid;
          } else {
            expect(
              r.err,
              `${label} limit ${mid} failed: must revert InsufficientGas, never OOG after check`
            ).to.equal("InsufficientGas");
            lo = mid;
          }
        }

        // Measure cheapest (0x00 secret, warm non-zero receiver) and dearest (0xff secret, cold zero-balance receiver, no SSTORE-zero refund on HTLC)
        await need(2);
        const tok = tokenAddr === EXPECTED_CONSTANTS.LOCAL_USDT ? usdt : usdc;
        await tok.mint(bob.address, 1n); // ensure non-zero balance for warm-slot comparison
        const cheap = await attempt(recommended, V_ZERO, bob.address);
        await tok.mint(await htlc.getAddress(), 1n); // standing balance so HTLC slot stays non-zero (no SSTORE-zero refund)
        const dear = await attempt(recommended, V_ONES, null);
        expect(cheap.ok && dear.ok).to.equal(true);

        gasReport[label] = { minGasUsed: cheap.gasUsed, maxGasUsed: dear.gasUsed, minLimit: hi };
        console.log(
          `        [${label}] minGasUsed=${cheap.gasUsed}, maxGasUsed=${dear.gasUsed}, minLimit=${hi} (floor=${floor}, recommended=${recommended})`
        );
        expect(hi).to.be.lessThan(recommended - 50_000);
        expect(dear.gasUsed).to.be.lessThan(floor); // actual gas used is well below MIN_CLAIM_GAS floor!
      }
    });

    it("worst-case 0xff secret cold zero-balance receiver on EIP-1967 proxied USDC (pause + blacklist + fee-config reads)", async () => {
      // Fresh chain so proxy stays installed across the binary search
      let pUsdc = null;
      const ensureProxy = async (perms) => {
        const beforeRecycles = chain.mem.recycles;
        await need(perms);
        if (!pUsdc || chain.mem.recycles !== beforeRecycles) {
          const impl = await (await ethers.getContractFactory("ProxyMockUSDCImpl")).connect(carol).deploy();
          await impl.waitForDeployment();
          const proxyRaw = await installAtLocalUsdc("MinimalERC1967Proxy");
          await proxyRaw.setImplementation(await impl.getAddress());
          pUsdc = await ethers.getContractAt("ProxyMockUSDCImpl", EXPECTED_CONSTANTS.LOCAL_USDC);
          await pUsdc.mint(alice.address, 100_000_000n);
          // Seed a standing balance in HTLC so balanceOf[htlc] stays non-zero on claim (no SSTORE-zero refund)
          await pUsdc.mint(await htlc.getAddress(), 1n);
          await pUsdc.connect(alice).approve(await htlc.getAddress(), 100_000_000n);
        }
      };

      await chain.recycle();
      await ensureProxy(0);
      const floor = Number(await htlc.MIN_CLAIM_GAS());
      const recommended = Number(await htlc.RECOMMENDED_CLAIM_GAS_LIMIT());
      let n = 0;

      const attempt = async (limit) => {
        await ensureProxy(1);
        const fresh = ethers.Wallet.createRandom().address;
        const a = await lockToken(EXPECTED_CONSTANTS.LOCAL_USDC, V_ONES.addr, fresh, { value: 1000n + BigInt(n++) });
        return tryClaim(a.lockId, V_ONES.secret, limit);
      };

      const worst = await attempt(recommended);
      expect(worst.ok, "proxied USDC claim at recommended limit must succeed").to.equal(true);

      let lo = floor - 100_000;
      let hi = recommended;
      expect((await attempt(lo)).err).to.equal("InsufficientGas");
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        const r = await attempt(mid);
        if (r.ok) {
          hi = mid;
        } else {
          expect(
            r.err,
            `ProxyUSDC limit ${mid} failed: must revert InsufficientGas, never OOG after check`
          ).to.equal("InsufficientGas");
          lo = mid;
        }
      }

      gasReport.USDC_Proxy_MainnetLike = { maxGasUsed: worst.gasUsed, minLimit: hi };
      console.log(
        `        [USDC_Proxy_MainnetLike] maxGasUsed=${worst.gasUsed}, minLimit=${hi} (floor=${floor}, recommended=${recommended})`
      );
      expect(hi).to.be.lessThan(recommended - 50_000);
      expect(worst.gasUsed).to.be.lessThan(floor);

      await chain.recycle();
    });
  });

  after(async () => {
    await chain.recycle();
    console.log("\n      HTLCPoseidonERC20 claim gas summary (receipt gasUsed & binary-search minLimit):");
    for (const [k, v] of Object.entries(gasReport)) {
      console.log(`        ${k.padEnd(24)} ${JSON.stringify(v)}`);
    }
    console.log(
      `        chain recycled ${chain.mem.recycles}x in chunks of ${chain.mem.chunk} (~${Math.round(chain.mem.perPerm)} MB retained per call)\n`
    );
  });
});
