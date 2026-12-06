"use strict";
/*
 * HTLCPoseidonERC20V2: multi-EVM allowlist, opcode safety, unit, security, and reentrancy tests.
 */
const { expect } = require("chai");
const hre = require("hardhat");
const { ethers } = hre;
const { createProvider } = require("hardhat/internal/core/providers/construction");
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
const V_ZERO = vec(0);
const V_ONES = vec(1);
const V_PUBLISHED = vec(2);
const V_OTHER = vec(5000);

const PINNED_V2_CODE_HASH = "0xf510d2a368c730339fa7cf5e023bcf2429d5732793f043e03025780bb7043ff3";
const PINNED_ERC20_CODE_HASH = "0xb9237752a1eaca85e0d07a24d9861a63522b74aceb0211268123de1f840dd624";
const PINNED_ERC20_V2_CODE_HASH = "0x3d9a5ca21933ca24ec323a6b46f5b6c5c061aa29d5addd3f518ae53326a36fb3";

const EXPECTED_CONSTANTS = {
  MAINNET_USDT: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
  MAINNET_USDC: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  SEPOLIA_USDC: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
  SEPOLIA_USDT: "0x1adE36a1905c705CE492c4889c0509D4F2e64467",
  BASE_USDC: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  BASE_SEPOLIA_USDC: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  OPTIMISM_USDC: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
  OPTIMISM_USDT: "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58",
  OPTIMISM_SEPOLIA_USDC: "0x5fd84259d66Cd46123540766Be93DFE6D43130D7",
  ARBITRUM_USDC: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
  ARBITRUM_USDT: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9",
  ARBITRUM_SEPOLIA_USDC: "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d",
  POLYGON_USDC: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
  POLYGON_USDT: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F",
  POLYGON_AMOY_USDC: "0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582",
  BSC_USDT: "0x55d398326f99059fF775485246999027B3197955",
  BSC_USDC: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d",
  LOCAL_USDT: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  LOCAL_USDC: "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512",
};

function scanCancunOpcodes(hexCode) {
  const bytes = Buffer.from(hexCode.replace(/^0x/, ""), "hex");
  let len = bytes.length;
  if (len >= 2) {
    const metaLen = bytes.readUInt16BE(len - 2);
    if (metaLen > 0 && metaLen + 2 < len) len = len - metaLen - 2;
  }
  const cancun = { 0x49: "BLOBHASH", 0x4a: "BLOBBASEFEE", 0x5c: "TLOAD", 0x5d: "TSTORE", 0x5e: "MCOPY" };
  const found = [];
  for (let i = 0; i < len; ) {
    const op = bytes[i];
    if (cancun[op]) found.push({ pc: i, op: "0x" + op.toString(16), name: cancun[op] });
    if (op >= 0x60 && op <= 0x7f) i += 1 + (op - 0x5f);
    else i += 1;
  }
  return found;
}

const now = async () => (await ethers.provider.getBlock("latest")).timestamp;
const increaseTime = async (s) => {
  await ethers.provider.send("evm_increaseTime", [s]);
  await ethers.provider.send("evm_mine", []);
};

describe("HTLCPoseidonERC20V2 (multi-EVM ERC-20 USDT/USDC locked on a Parano1d address)", function () {
  this.timeout(900000);
  const amount = 1_000_000n;
  let htlc = null;
  let usdt = null;
  let usdc = null;
  let alice, bob, carol;
  let htlcFactory, noReturnFactory, mockErc20Factory;

  const chain = createChainBudget(ethers, {
    what: "HTLCPoseidonERC20V2 tests",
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

  async function need(perms, { forceFresh = false } = {}) {
    if (forceFresh) await chain.recycle();
    await chain.budget(perms);
    if (!htlc) {
      [alice, bob, carol] = await ethers.getSigners();
      usdt = await noReturnFactory.connect(alice).deploy();
      await usdt.waitForDeployment();
      expect(await usdt.getAddress()).to.equal(EXPECTED_CONSTANTS.LOCAL_USDT);

      usdc = await mockErc20Factory.connect(alice).deploy();
      await usdc.waitForDeployment();
      expect(await usdc.getAddress()).to.equal(EXPECTED_CONSTANTS.LOCAL_USDC);

      htlc = await htlcFactory.connect(alice).deploy();
      await htlc.waitForDeployment();

      const htlcAddr = await htlc.getAddress();
      await usdt.mint(alice.address, 100_000_000n);
      await usdt.connect(alice).approve(htlcAddr, 100_000_000n);
      await usdc.mint(alice.address, 10n ** 21n);
      await usdc.connect(alice).approve(htlcAddr, 10n ** 21n);
    }
    return htlc;
  }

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

  before(async () => {
    htlcFactory = await ethers.getContractFactory("HTLCPoseidonERC20V2");
    noReturnFactory = await ethers.getContractFactory("NoReturnToken");
    mockErc20Factory = await ethers.getContractFactory("MockERC20");
    [alice, bob, carol] = await ethers.getSigners();
    await chain.calibrate();
    await chain.recycle();
  });

  describe("interface, opcodes, bytecode pinning, and multi-chain allowlist", () => {
    it("exposes exact expected constants/functions, zero Cancun opcodes, and no Addr view selector", async () => {
      await need(0);
      const expectedFns = [
        ...Object.keys(EXPECTED_CONSTANTS),
        "MIN_CLAIM_GAS",
        "RECOMMENDED_CLAIM_GAS_LIMIT",
        "claim",
        "computeLockId",
        "getLock",
        "isAllowedToken",
        "newLock",
        "refund",
      ].sort();
      const names = htlc.interface.fragments
        .filter((f) => f.type === "function")
        .map((f) => f.name)
        .sort();
      expect(names).to.deep.equal(expectedFns);

      for (const [k, expected] of Object.entries(EXPECTED_CONSTANTS)) {
        const actual = await htlc[k]();
        expect(actual).to.equal(expected);
        expect(actual).to.not.equal(ethers.ZeroAddress);
      }

      const code = await ethers.provider.getCode(await htlc.getAddress());
      expect(scanCancunOpcodes(code)).to.deep.equal([]);
      expect((code.length - 2) / 2).to.be.lessThan(24576);
      expect(ethers.keccak256(code)).to.equal(PINNED_ERC20_V2_CODE_HASH);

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

    it("leaves HTLCPoseidonV2 and HTLCPoseidonERC20 deployed bytecode hashes 100% unchanged", async () => {
      const v2Art = await hre.artifacts.readArtifact("HTLCPoseidonV2");
      const erc20Art = await hre.artifacts.readArtifact("HTLCPoseidonERC20");
      const erc20V2Art = await hre.artifacts.readArtifact("HTLCPoseidonERC20V2");

      expect(ethers.keccak256(v2Art.deployedBytecode)).to.equal(PINNED_V2_CODE_HASH);
      expect(ethers.keccak256(erc20Art.deployedBytecode)).to.equal(PINNED_ERC20_CODE_HASH);
      expect(ethers.keccak256(erc20V2Art.deployedBytecode)).to.equal(PINNED_ERC20_V2_CODE_HASH);
    });

    it("deploys identical runtime bytecode across ALL 15 chainIds and enforces exact per-chain allowlists", async () => {
      const art = await hre.artifacts.readArtifact("HTLCPoseidonERC20V2");
      const iface = new ethers.Interface(art.abi);
      const candidates = { ...EXPECTED_CONSTANTS, ZERO: ethers.ZeroAddress };
      const expectedAllowedByChain = {
        1: ["MAINNET_USDT", "MAINNET_USDC"],
        11155111: ["SEPOLIA_USDC", "SEPOLIA_USDT"],
        8453: ["BASE_USDC"],
        84532: ["BASE_SEPOLIA_USDC"],
        10: ["OPTIMISM_USDC", "OPTIMISM_USDT"],
        11155420: ["OPTIMISM_SEPOLIA_USDC"],
        42161: ["ARBITRUM_USDC", "ARBITRUM_USDT"],
        421614: ["ARBITRUM_SEPOLIA_USDC"],
        137: ["POLYGON_USDC", "POLYGON_USDT"],
        80002: ["POLYGON_AMOY_USDC"],
        56: ["BSC_USDT", "BSC_USDC"],
        97: [],
        31337: ["LOCAL_USDT", "LOCAL_USDC"],
        1337: ["LOCAL_USDT", "LOCAL_USDC"],
        999999: [],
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
        expect(ethers.keccak256(code), `chainId ${cid} runtime codehash mismatch`).to.equal(PINNED_ERC20_V2_CODE_HASH);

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
  });

  describe("lock, claim, refund, validation, and reentrancy", () => {
    it("void-return USDT lock -> claim happy path", async () => {
      await need(1);
      const { lockId } = await lockToken(EXPECTED_CONSTANTS.LOCAL_USDT, V_PUBLISHED.addr, bob.address);
      const beforeBob = await usdt.balanceOf(bob.address);
      await (await htlc.connect(carol).claim(lockId, V_PUBLISHED.secret, { gasLimit: 1_500_000 })).wait();
      expect((await usdt.balanceOf(bob.address)) - beforeBob).to.equal(amount);
      const rec = await htlc.getLock(lockId);
      expect(rec.claimed).to.equal(true);
      expect(rec.refunded).to.equal(false);
      expect(rec.preimage).to.equal(V_PUBLISHED.secret);
    });

    it("bool-return USDC lock -> claim supports 18-decimal amounts (e.g. BSC USDT/USDC)", async () => {
      await need(1);
      const eighteenDecAmt = 2_500_000_000_000_000_000n; // 2.5e18
      const { lockId } = await lockToken(EXPECTED_CONSTANTS.LOCAL_USDC, V_ONES.addr, bob.address, { value: eighteenDecAmt });
      const beforeBob = await usdc.balanceOf(bob.address);
      await (await htlc.connect(carol).claim(lockId, V_ONES.secret, { gasLimit: 1_500_000 })).wait();
      expect((await usdc.balanceOf(bob.address)) - beforeBob).to.equal(eighteenDecAmt);
    });

    it("refund after timelock returns tokens to sender; enforces sender-only & timelock boundary", async () => {
      await need(0);
      const { lockId } = await lockToken(EXPECTED_CONSTANTS.LOCAL_USDT, V_ZERO.addr, bob.address, { delta: 120 });
      await expect(htlc.connect(alice).refund(lockId)).to.be.revertedWithCustomError(htlc, "TimelockNotExpired");
      await increaseTime(121);
      await expect(htlc.connect(bob).refund(lockId)).to.be.revertedWithCustomError(htlc, "NotSender");
      const beforeAlice = await usdt.balanceOf(alice.address);
      await (await htlc.connect(alice).refund(lockId)).wait();
      expect((await usdt.balanceOf(alice.address)) - beforeAlice).to.equal(amount);
      await expect(htlc.connect(alice).refund(lockId)).to.be.revertedWithCustomError(htlc, "AlreadyRefunded");
    });

    it("rejects non-allowlisted tokens, wrong preimage, bad calldata length, insufficient gas, and expired claims", async () => {
      await need(1);
      const tl = (await now()) + HOUR;
      await expect(
        htlc.connect(alice).newLock(V_OTHER.addr, tl, bob.address, EXPECTED_CONSTANTS.BASE_USDC, amount)
      ).to.be.revertedWithCustomError(htlc, "TokenNotAllowed");
      await expect(
        htlc.connect(alice).newLock(V_OTHER.addr, tl, bob.address, ethers.ZeroAddress, amount)
      ).to.be.revertedWithCustomError(htlc, "TokenNotAllowed");

      const { lockId } = await lockToken(EXPECTED_CONSTANTS.LOCAL_USDC, V_OTHER.addr, bob.address, { delta: 120 });
      // BadCalldataLength (trailing bytes)
      const rawClaim = htlc.interface.encodeFunctionData("claim", [lockId, V_OTHER.secret]) + "00";
      await expect(
        carol.sendTransaction({ to: await htlc.getAddress(), data: rawClaim, gasLimit: 1_500_000 })
      ).to.be.revertedWithCustomError(htlc, "BadCalldataLength");
      // InsufficientGas
      await expect(
        htlc.connect(carol).claim(lockId, V_OTHER.secret, { gasLimit: 900_000 })
      ).to.be.revertedWithCustomError(htlc, "InsufficientGas");
      // InvalidPreimage
      await expect(
        htlc.connect(carol).claim(lockId, V_ZERO.secret, { gasLimit: 1_500_000 })
      ).to.be.revertedWithCustomError(htlc, "InvalidPreimage");
      // TimelockExpired
      await increaseTime(121);
      await expect(
        htlc.connect(carol).claim(lockId, V_OTHER.secret, { gasLimit: 1_500_000 })
      ).to.be.revertedWithCustomError(htlc, "TimelockExpired");
    });

    it("rejects fee-on-transfer tokens with UnsupportedToken and false-return tokens with TransferFailed", async () => {
      await need(0, { forceFresh: true });
      const weird = await installAtLocalUsdc("WeirdReturnToken");
      const htlcAddr = await htlc.getAddress();
      await weird.mint(alice.address, 10_000_000n);
      await weird.connect(alice).approve(htlcAddr, 10_000_000n);

      // Mode 5 = returns true without moving tokens (balance delta != amount -> UnsupportedToken)
      await weird.setMode(5);
      const tl = (await now()) + HOUR;
      await expect(
        htlc.connect(alice).newLock(V_ZERO.addr, tl, bob.address, EXPECTED_CONSTANTS.LOCAL_USDC, amount)
      ).to.be.revertedWithCustomError(htlc, "UnsupportedToken");

      // Mode 1 = returns false -> TransferFailed
      await weird.setMode(1);
      await expect(
        htlc.connect(alice).newLock(V_ZERO.addr, tl, bob.address, EXPECTED_CONSTANTS.LOCAL_USDC, amount)
      ).to.be.revertedWithCustomError(htlc, "TransferFailed");

      // Mode 2 = returns uint256(2) -> TransferFailed
      await weird.setMode(2);
      await expect(
        htlc.connect(alice).newLock(V_ZERO.addr, tl, bob.address, EXPECTED_CONSTANTS.LOCAL_USDC, amount)
      ).to.be.revertedWithCustomError(htlc, "TransferFailed");

      await chain.recycle();
    });

    it("blocks reentrancy on newLock, claim, and refund with Reentrancy()", async () => {
      await need(1, { forceFresh: true });
      const reentrant = await installAtLocalUsdc("ReentrantERC20");
      const htlcAddr = await htlc.getAddress();
      await reentrant.mint(alice.address, 10_000_000n);
      await reentrant.connect(alice).approve(htlcAddr, 10_000_000n);

      const tl = (await now()) + HOUR;
      const reentrantSel = htlc.interface.getError("Reentrancy").selector;

      // 1) Reenter newLock during transferFrom
      const nestedLockData = htlc.interface.encodeFunctionData("newLock", [
        V_ZERO.addr,
        tl + 10,
        bob.address,
        EXPECTED_CONSTANTS.LOCAL_USDC,
        amount,
      ]);
      await reentrant.arm(htlcAddr, nestedLockData, true, false, false);
      await (await htlc.connect(alice).newLock(V_PUBLISHED.addr, tl, bob.address, EXPECTED_CONSTANTS.LOCAL_USDC, amount)).wait();
      expect(await reentrant.attempts()).to.equal(1n);
      expect(await reentrant.successes()).to.equal(0n);
      expect(await reentrant.lastRevertData()).to.equal(reentrantSel);

      const lockId = await htlc.computeLockId(
        alice.address,
        bob.address,
        EXPECTED_CONSTANTS.LOCAL_USDC,
        amount,
        V_PUBLISHED.addr,
        tl
      );

      // 2) Reenter claim during transfer
      const nestedClaimData = htlc.interface.encodeFunctionData("claim", [lockId, V_PUBLISHED.secret]);
      await reentrant.arm(htlcAddr, nestedClaimData, false, true, false);
      await (await htlc.connect(carol).claim(lockId, V_PUBLISHED.secret, { gasLimit: 1_500_000 })).wait();
      expect(await reentrant.attempts()).to.equal(1n);
      expect(await reentrant.successes()).to.equal(0n);
      expect(await reentrant.lastRevertData()).to.equal(reentrantSel);

      // 3) Reenter refund during transfer
      const tl2 = (await now()) + 60;
      await reentrant.arm(htlcAddr, "0x", false, false, false);
      await (await htlc.connect(alice).newLock(V_ZERO.addr, tl2, bob.address, EXPECTED_CONSTANTS.LOCAL_USDC, amount)).wait();
      const lockId2 = await htlc.computeLockId(
        alice.address,
        bob.address,
        EXPECTED_CONSTANTS.LOCAL_USDC,
        amount,
        V_ZERO.addr,
        tl2
      );
      await increaseTime(61);
      const nestedRefundData = htlc.interface.encodeFunctionData("refund", [lockId2]);
      await reentrant.arm(htlcAddr, nestedRefundData, false, true, false);
      await (await htlc.connect(alice).refund(lockId2)).wait();
      expect(await reentrant.attempts()).to.equal(1n);
      expect(await reentrant.successes()).to.equal(0n);
      expect(await reentrant.lastRevertData()).to.equal(reentrantSel);

      await chain.recycle();
    });
  });
});
