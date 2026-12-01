"use strict";
/*
 * Offline Hardhat test suite for the Sepolia ERC-20 deployment & re-pinning toolkit:
 *   - eth/contracts/test/SepoliaMockUSDT.sol
 *   - eth/scripts/deploy-erc20.js (deploy-mock-usdt, repin-sepolia, deploy-htlc, canary, CLI key hygiene)
 */

const chai = require("chai");
chai.config.truncateThreshold = 0;
const { expect } = chai;
const hre = require("hardhat");
const { ethers } = hre;
const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { PassThrough } = require("stream");

const deployTool = require("../scripts/deploy-erc20.js");
const codehashCheck = require("../../desktop/scripts/codehash-check.js");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const ARTIFACTS_DIR = path.resolve(__dirname, "..", "artifacts");
const SCRIPT_PATH = path.resolve(__dirname, "..", "scripts", "deploy-erc20.js");
const SITE_REPO_REAL = "/Users/cash/No1dSwap.github.io";

const PINNED_ERC20_CODE_HASH = "0x8826b200d28dae314d1f1c0b8c67550d382912699066f45b76ed7b3ce3f72c4f";
const LOCAL_USDT = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const LOCAL_USDC = "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512";

// Valid EIP-55 synthetic deployment addresses for repin-sepolia tests (never placeholders or canonical tokens)
const NEW_SEPOLIA_USDT = ethers.getAddress("0x1234567890abcdef1234567890abcdef12345678");
const NEW_SEPOLIA_HTLC = ethers.getAddress("0xabcdef1234567890abcdef1234567890abcdef12");
const NEW_CODE_HASH = "0x11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff";

// Deterministic dummy private key for key-hygiene unit tests (never funded, never broadcast).
const TEST_DUMMY_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

function makeFakeProvider(chainIdBigInt, { nonce = 7, gasEstimate = 1_500_000n } = {}) {
  let txBroadcastCount = 0;
  return {
    getNetwork: async () => ({ chainId: chainIdBigInt }),
    getTransactionCount: async () => nonce,
    estimateGas: async () => gasEstimate,
    broadcastTransaction: async () => {
      txBroadcastCount += 1;
      throw new Error("Unexpected transaction broadcast during test");
    },
    get txBroadcastCount() {
      return txBroadcastCount;
    },
  };
}

function makeMemoryStreams(stdinText = "") {
  const stdin = new PassThrough();
  if (stdinText) stdin.end(stdinText);
  else stdin.end();
  let stdoutBuf = "";
  let stderrBuf = "";
  const stdout = { write: (s) => { stdoutBuf += String(s); } };
  const stderr = { write: (s) => { stderrBuf += String(s); } };
  return {
    stdin,
    stdout,
    stderr,
    get out() {
      return stdoutBuf;
    },
    get err() {
      return stderrBuf;
    },
  };
}

function copyFileInto(srcBase, dstBase, relPath) {
  const src = path.join(srcBase, relPath);
  const dst = path.join(dstBase, relPath);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  return dst;
}

const REPO_REPIN_FILES = [
  path.join("eth", "contracts", "HTLCPoseidonERC20.sol"),
  path.join("swap-cli", "src", "params.rs"),
  path.join("eth", "scripts", "live.js"),
  path.join("desktop", "scripts", "codehash-check.js"),
  path.join("desktop", "test", "codehash.test.js"),
  path.join("ui", "app", "lib", "swapform.js"),
  path.join("ui", "app", "test", "erc20-backend.test.js"),
  path.join("eth", "test", "live-erc20.test.js"),
  path.join("eth", "test", "HTLCPoseidonERC20.test.js"),
];

const SITE_REPIN_FILES = [
  path.join("js", "invite-codec.js"),
  path.join("test", "invite-codec.test.js"),
];

function createSyntheticSiteFixture(siteDir) {
  const codecPath = path.join(siteDir, "js", "invite-codec.js");
  const testPath = path.join(siteDir, "test", "invite-codec.test.js");
  fs.mkdirSync(path.dirname(codecPath), { recursive: true });
  fs.mkdirSync(path.dirname(testPath), { recursive: true });
  fs.writeFileSync(
    codecPath,
    [
      "export const ERC20_HTLC_CODE_HASH =",
      `  "${PINNED_ERC20_CODE_HASH}";`,
      "export const NETWORK_SPECS = Object.freeze({",
      "  sepolia: Object.freeze({",
      "    // TODO(sepolia-deploy): swap in real deployed Sepolia HTLCPoseidonERC20 address.",
      `    pinnedErc20Contract: "${deployTool.PLACEHOLDER_SEPOLIA_ERC20_HTLC}",`,
      "  }),",
      "});",
      "export const ASSET_SPECS = Object.freeze({",
      "  sepolia: Object.freeze({",
      "    USDT: Object.freeze({",
      '      network: "sepolia",',
      '      asset: "USDT",',
      '      symbol: "USDT",',
      "      decimals: 6,",
      "      isErc20: true,",
      "      inviteVersion: 2,",
      "      // TODO(sepolia-deploy): swap in real deployed Sepolia test USDT address.",
      `      token: "${deployTool.PLACEHOLDER_SEPOLIA_USDT}",`,
      "    }),",
      "  }),",
      "});",
      "",
    ].join("\r\n"),
    "utf8"
  );
  fs.writeFileSync(
    testPath,
    [
      "assert.equal(",
      "  ERC20_HTLC_CODE_HASH,",
      `  "${PINNED_ERC20_CODE_HASH}",`,
      ");",
      `assert.equal(ASSET_SPECS.sepolia.USDT.token, "${deployTool.PLACEHOLDER_SEPOLIA_USDT}");`,
      `assert.equal(ASSET_SPECS.sepolia.USDT.pinnedContract, "${deployTool.PLACEHOLDER_SEPOLIA_ERC20_HTLC}");`,
      `assert.equal(ASSET_SPECS.sepolia.USDC.pinnedContract, "${deployTool.PLACEHOLDER_SEPOLIA_ERC20_HTLC}");`,
      "",
    ].join("\n"),
    "utf8"
  );
}

describe("Sepolia ERC-20 Deployment & Re-pinning Toolkit", function () {
  this.timeout(120000);

  // ===============================================================================================
  // 1. SepoliaMockUSDT contract behaviour
  // ===============================================================================================
  describe("SepoliaMockUSDT contract", function () {
    let usdt;
    let owner, alice, bob;

    beforeEach(async function () {
      await hre.network.provider.send("hardhat_reset");
      [owner, alice, bob] = await ethers.getSigners();
      const Factory = await ethers.getContractFactory("SepoliaMockUSDT", owner);
      usdt = await Factory.deploy();
      await usdt.waitForDeployment();
    });

    it("exposes exact metadata, owner, and zero initial totalSupply", async function () {
      expect(await usdt.name()).to.equal("Mock Tether USD (No1d Sepolia)");
      expect(await usdt.symbol()).to.equal("USDT");
      expect(await usdt.decimals()).to.equal(6n);
      expect(await usdt.owner()).to.equal(owner.address);
      expect(await usdt.totalSupply()).to.equal(0n);
      expect(await usdt.balanceOf(owner.address)).to.equal(0n);
    });

    it("restricts mint to owner, rejects zero address and zero amount, and emits Transfer", async function () {
      await expect(usdt.connect(alice).mint(alice.address, 1_000_000n)).to.be.revertedWith(
        "USDT: caller is not owner"
      );
      await expect(usdt.mint(ethers.ZeroAddress, 1_000_000n)).to.be.revertedWith(
        "USDT: mint to zero address"
      );
      await expect(usdt.mint(alice.address, 0n)).to.be.revertedWith("USDT: mint amount is zero");

      await expect(usdt.mint(alice.address, 5_000_000n))
        .to.emit(usdt, "Transfer")
        .withArgs(ethers.ZeroAddress, alice.address, 5_000_000n);

      expect(await usdt.totalSupply()).to.equal(5_000_000n);
      expect(await usdt.balanceOf(alice.address)).to.equal(5_000_000n);
    });

    it("returns ZERO bytes (mainnet-USDT void return) from approve, transfer, and transferFrom", async function () {
      const addr = await usdt.getAddress();
      await usdt.mint(alice.address, 2_000_000n);

      const iface = new ethers.Interface([
        "function approve(address spender, uint256 value)",
        "function transfer(address to, uint256 value)",
        "function transferFrom(address from, address to, uint256 value)",
      ]);

      // Raw eth_call return data must be strictly empty ("0x")
      const approveRet = await ethers.provider.call({
        from: alice.address,
        to: addr,
        data: iface.encodeFunctionData("approve", [bob.address, 1_000_000n]),
      });
      expect(approveRet).to.equal("0x");

      const transferRet = await ethers.provider.call({
        from: alice.address,
        to: addr,
        data: iface.encodeFunctionData("transfer", [bob.address, 500_000n]),
      });
      expect(transferRet).to.equal("0x");

      // Actually approve bob, then verify raw transferFrom returns empty bytes
      await (await usdt.connect(alice).approve(bob.address, 1_000_000n)).wait();
      const transferFromRet = await ethers.provider.call({
        from: bob.address,
        to: addr,
        data: iface.encodeFunctionData("transferFrom", [alice.address, bob.address, 400_000n]),
      });
      expect(transferFromRet).to.equal("0x");
    });

    it("enforces mainnet USDT zero-before-nonzero approve quirk and emits Approval", async function () {
      await expect(usdt.connect(alice).approve(ethers.ZeroAddress, 100n)).to.be.revertedWith(
        "USDT: approve to zero address"
      );

      // 0 -> 500 succeeds
      await expect(usdt.connect(alice).approve(bob.address, 500n))
        .to.emit(usdt, "Approval")
        .withArgs(alice.address, bob.address, 500n);
      expect(await usdt.allowance(alice.address, bob.address)).to.equal(500n);

      // 500 -> 1000 reverts (nonzero -> nonzero)
      await expect(usdt.connect(alice).approve(bob.address, 1000n)).to.be.revertedWith(
        "USDT: reset allowance to 0 first"
      );
      // 500 -> 500 also reverts (nonzero -> nonzero)
      await expect(usdt.connect(alice).approve(bob.address, 500n)).to.be.revertedWith(
        "USDT: reset allowance to 0 first"
      );

      // 500 -> 0 succeeds
      await expect(usdt.connect(alice).approve(bob.address, 0n))
        .to.emit(usdt, "Approval")
        .withArgs(alice.address, bob.address, 0n);
      expect(await usdt.allowance(alice.address, bob.address)).to.equal(0n);

      // 0 -> 1000 now succeeds
      await expect(usdt.connect(alice).approve(bob.address, 1000n))
        .to.emit(usdt, "Approval")
        .withArgs(alice.address, bob.address, 1000n);
      expect(await usdt.allowance(alice.address, bob.address)).to.equal(1000n);
    });

    it("transfers and transferFrom update balances, decrement allowance, and emit Transfer", async function () {
      await usdt.mint(alice.address, 3_000_000n);

      await expect(usdt.connect(alice).transfer(ethers.ZeroAddress, 1n)).to.be.revertedWith(
        "USDT: transfer to zero address"
      );
      await expect(usdt.connect(alice).transfer(bob.address, 3_000_001n)).to.be.revertedWith(
        "USDT: insufficient balance"
      );

      await expect(usdt.connect(alice).transfer(bob.address, 1_000_000n))
        .to.emit(usdt, "Transfer")
        .withArgs(alice.address, bob.address, 1_000_000n);
      expect(await usdt.balanceOf(alice.address)).to.equal(2_000_000n);
      expect(await usdt.balanceOf(bob.address)).to.equal(1_000_000n);

      // Self-transfer preserves balance
      await expect(usdt.connect(alice).transfer(alice.address, 250_000n))
        .to.emit(usdt, "Transfer")
        .withArgs(alice.address, alice.address, 250_000n);
      expect(await usdt.balanceOf(alice.address)).to.equal(2_000_000n);

      // transferFrom checks allowance and balance
      await expect(usdt.connect(bob).transferFrom(alice.address, bob.address, 1n)).to.be.revertedWith(
        "USDT: insufficient allowance"
      );
      await usdt.connect(alice).approve(bob.address, 1_500_000n);
      await expect(usdt.connect(bob).transferFrom(alice.address, bob.address, 1_200_000n))
        .to.emit(usdt, "Transfer")
        .withArgs(alice.address, bob.address, 1_200_000n);

      expect(await usdt.balanceOf(alice.address)).to.equal(800_000n);
      expect(await usdt.balanceOf(bob.address)).to.equal(2_200_000n);
      expect(await usdt.allowance(alice.address, bob.address)).to.equal(300_000n);
    });
  });

  // ===============================================================================================
  // 2. deploy-mock-usdt
  // ===============================================================================================
  describe("deploy-mock-usdt", function () {
    beforeEach(async function () {
      await hre.network.provider.send("hardhat_reset");
    });

    it("dry-run prediction matches live deployed address and sends zero transactions", async function () {
      const [deployer] = await ethers.getSigners();
      const nonceBefore = await ethers.provider.getTransactionCount(deployer.address);

      const dry = await deployTool.deployMockUsdt({
        provider: ethers.provider,
        signer: deployer,
        artifactsDir: ARTIFACTS_DIR,
        dryRun: true,
      });

      expect(dry.mode).to.equal("dry-run");
      expect(dry.chainId).to.equal(31337);
      expect(dry.deployer).to.equal(deployer.address);
      expect(dry.nonce).to.equal(nonceBefore);
      expect(BigInt(dry.gasEstimate)).to.be.greaterThan(0n);
      expect(dry.predictedContract).to.equal(LOCAL_USDT); // Account #0 nonce 0
      // Dry-run sent zero transactions
      expect(await ethers.provider.getTransactionCount(deployer.address)).to.equal(nonceBefore);

      const live = await deployTool.deployMockUsdt({
        provider: ethers.provider,
        signer: deployer,
        artifactsDir: ARTIFACTS_DIR,
        dryRun: false,
      });

      expect(live.mode).to.equal("live");
      expect(live.contract).to.equal(dry.predictedContract);
      expect(live.contract).to.equal(LOCAL_USDT);
      expect(live.symbol).to.equal("USDT");
      expect(live.decimals).to.equal(6);
      expect(live.owner).to.equal(deployer.address);
      expect(live.chainId).to.equal(31337);
      expect(live.txHash).to.match(/^0x[0-9a-f]{64}$/);
      expect(live.blockNumber).to.be.a("number");
      expect(live.nextStep).to.include(`repin-sepolia --usdt ${live.contract}`);
    });

    it("unconditionally refuses Ethereum mainnet (chainId 1), even with --mainnet", async function () {
      const fakeMainnet = makeFakeProvider(1n);
      const [deployer] = await ethers.getSigners();

      let errDry = null;
      try {
        await deployTool.deployMockUsdt({
          provider: fakeMainnet,
          fromAddress: deployer.address,
          artifactsDir: ARTIFACTS_DIR,
          dryRun: true,
          mainnet: true,
        });
      } catch (e) {
        errDry = e;
      }
      expect(errDry).to.be.an("error");
      expect(errDry.message).to.match(/TESTNET ONLY.*mainnet/i);

      let errLive = null;
      try {
        await deployTool.deployMockUsdt({
          provider: fakeMainnet,
          signer: deployer,
          artifactsDir: ARTIFACTS_DIR,
          dryRun: false,
          mainnet: true,
        });
      } catch (e) {
        errLive = e;
      }
      expect(errLive).to.be.an("error");
      expect(errLive.message).to.match(/TESTNET ONLY.*mainnet/i);
      expect(fakeMainnet.txBroadcastCount).to.equal(0);
    });

    it("refuses unsupported chainIds (e.g., Holesky 17000)", async function () {
      const fakeHolesky = makeFakeProvider(17000n);
      const [deployer] = await ethers.getSigners();
      let err = null;
      try {
        await deployTool.deployMockUsdt({
          provider: fakeHolesky,
          fromAddress: deployer.address,
          artifactsDir: ARTIFACTS_DIR,
          dryRun: true,
        });
      } catch (e) {
        err = e;
      }
      expect(err).to.be.an("error");
      expect(err.message).to.include("17000");
    });
  });

  // ===============================================================================================
  // 3. deploy-htlc
  // ===============================================================================================
  describe("deploy-htlc", function () {
    beforeEach(async function () {
      await hre.network.provider.send("hardhat_reset");
    });

    it("placeholder guard refuses Sepolia and Mainnet deploy while SEPOLIA_USDT is still placeholder", async function () {
      const [deployer] = await ethers.getSigners();
      const fakeSepolia = makeFakeProvider(11155111n);
      const fakeMainnet = makeFakeProvider(1n);

      // Sepolia refused without --allow-placeholder
      let sepoliaErr = null;
      try {
        await deployTool.deployHtlc({
          provider: fakeSepolia,
          fromAddress: deployer.address,
          artifactsDir: ARTIFACTS_DIR,
          repoDir: REPO_ROOT,
          dryRun: true,
        });
      } catch (e) {
        sepoliaErr = e;
      }
      expect(sepoliaErr).to.be.an("error");
      expect(sepoliaErr.message).to.match(/SEPOLIA_USDT is still the placeholder/i);

      // Sepolia allowed with explicit --allow-placeholder (dry-run)
      const sepoliaAllowed = await deployTool.deployHtlc({
        provider: fakeSepolia,
        fromAddress: deployer.address,
        artifactsDir: ARTIFACTS_DIR,
        repoDir: REPO_ROOT,
        dryRun: true,
        allowPlaceholder: true,
      });
      expect(sepoliaAllowed.mode).to.equal("dry-run");
      expect(sepoliaAllowed.chainId).to.equal(11155111);
      expect(sepoliaAllowed.placeholderDetected).to.equal(true);
      expect(sepoliaAllowed.codeHash).to.equal(PINNED_ERC20_CODE_HASH);

      // Mainnet refused without --mainnet (even if --allow-placeholder is set)
      let mainnetNoFlagErr = null;
      try {
        await deployTool.deployHtlc({
          provider: fakeMainnet,
          fromAddress: deployer.address,
          artifactsDir: ARTIFACTS_DIR,
          repoDir: REPO_ROOT,
          dryRun: true,
          mainnet: false,
          allowPlaceholder: true,
        });
      } catch (e) {
        mainnetNoFlagErr = e;
      }
      expect(mainnetNoFlagErr).to.be.an("error");
      expect(mainnetNoFlagErr.message).to.match(/without explicit --mainnet/i);

      // Mainnet with --mainnet still refused by placeholder guard unless --allow-placeholder
      let mainnetPlaceholderErr = null;
      try {
        await deployTool.deployHtlc({
          provider: fakeMainnet,
          fromAddress: deployer.address,
          artifactsDir: ARTIFACTS_DIR,
          repoDir: REPO_ROOT,
          dryRun: true,
          mainnet: true,
          allowPlaceholder: false,
        });
      } catch (e) {
        mainnetPlaceholderErr = e;
      }
      expect(mainnetPlaceholderErr).to.be.an("error");
      expect(mainnetPlaceholderErr.message).to.match(/SEPOLIA_USDT is still the placeholder/i);

      // Mainnet dry-run succeeds only when both --mainnet and --allow-placeholder are set
      const mainnetOverride = await deployTool.deployHtlc({
        provider: fakeMainnet,
        fromAddress: deployer.address,
        artifactsDir: ARTIFACTS_DIR,
        repoDir: REPO_ROOT,
        dryRun: true,
        mainnet: true,
        allowPlaceholder: true,
      });
      expect(mainnetOverride.chainId).to.equal(1);
      expect(mainnetOverride.codeHash).to.equal(PINNED_ERC20_CODE_HASH);
    });

    it("deploys on local chainId 31337 without --allow-placeholder, verifies code hash === params.rs, and verifies isAllowedToken", async function () {
      const [deployer] = await ethers.getSigners();

      const dry = await deployTool.deployHtlc({
        provider: ethers.provider,
        signer: deployer,
        artifactsDir: ARTIFACTS_DIR,
        repoDir: REPO_ROOT,
        dryRun: true,
      });
      expect(dry.mode).to.equal("dry-run");
      expect(dry.codeHash).to.equal(PINNED_ERC20_CODE_HASH);
      expect(dry.paramsCodeHash).to.equal(PINNED_ERC20_CODE_HASH);

      const live = await deployTool.deployHtlc({
        provider: ethers.provider,
        signer: deployer,
        artifactsDir: ARTIFACTS_DIR,
        repoDir: REPO_ROOT,
        dryRun: false,
      });

      expect(live.mode).to.equal("live");
      expect(live.contract).to.equal(dry.predictedContract);
      expect(live.codeHash).to.equal(PINNED_ERC20_CODE_HASH);
      expect(live.paramsCodeHash).to.equal(PINNED_ERC20_CODE_HASH);
      expect(live.allowedTokens).to.deep.equal({
        usdt: LOCAL_USDT,
        usdc: LOCAL_USDC,
      });

      // Independent verification on-chain
      const onchainCode = await ethers.provider.getCode(live.contract);
      expect(ethers.keccak256(onchainCode).toLowerCase()).to.equal(PINNED_ERC20_CODE_HASH);

      const htlc = new ethers.Contract(live.contract, deployTool.HTLC_ERC20_MINIMAL_ABI, ethers.provider);
      expect(await htlc.isAllowedToken(LOCAL_USDT)).to.equal(true);
      expect(await htlc.isAllowedToken(LOCAL_USDC)).to.equal(true);
      expect(await htlc.isAllowedToken(ethers.ZeroAddress)).to.equal(false);
    });

    it("fails loudly if params.rs HTLC_POSEIDON_ERC20_CODE_HASH is out of sync with artifact", async function () {
      const [deployer] = await ethers.getSigners();
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-params-drift-"));
      try {
        const fakeParams = path.join(tmpDir, "params.rs");
        const realParams = fs.readFileSync(path.join(REPO_ROOT, "swap-cli", "src", "params.rs"), "utf8");
        const drifted = realParams.replace("0x88, 0x26, 0xb2, 0x00", "0x99, 0x26, 0xb2, 0x00");
        fs.writeFileSync(fakeParams, drifted, "utf8");

        let err = null;
        try {
          await deployTool.deployHtlc({
            provider: ethers.provider,
            signer: deployer,
            artifactsDir: ARTIFACTS_DIR,
            repoDir: REPO_ROOT,
            paramsPath: fakeParams,
            dryRun: false,
          });
        } catch (e) {
          err = e;
        }
        expect(err).to.be.an("error");
        expect(err.message).to.match(/does not match HTLC_POSEIDON_ERC20_CODE_HASH in params\.rs/i);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  // ===============================================================================================
  // 4. canary self-test
  // ===============================================================================================
  describe("canary", function () {
    beforeEach(async function () {
      await hre.network.provider.send("hardhat_reset");
    });

    it("handles stale non-zero allowance via USDT 0-reset approve, runs full newLock + claim < 800k gas, and conserves balance", async function () {
      const [deployer] = await ethers.getSigners();

      // Nonce 0 -> SepoliaMockUSDT at LOCAL_USDT (0x5FbDB2315678afecb367f032d93F642f64180aa3)
      const usdtDeploy = await deployTool.deployMockUsdt({
        provider: ethers.provider,
        signer: deployer,
        artifactsDir: ARTIFACTS_DIR,
      });
      expect(usdtDeploy.contract).to.equal(LOCAL_USDT);

      // Nonce 1 -> HTLCPoseidonERC20
      const htlcDeploy = await deployTool.deployHtlc({
        provider: ethers.provider,
        signer: deployer,
        artifactsDir: ARTIFACTS_DIR,
        repoDir: REPO_ROOT,
      });

      // Pre-set a stale non-zero allowance (123n) on SepoliaMockUSDT to exercise 0-reset approve path!
      const token = new ethers.Contract(usdtDeploy.contract, deployTool.ERC20_MINIMAL_ABI, deployer);
      await (await token.approve(htlcDeploy.contract, 123n)).wait();
      expect(await token.allowance(deployer.address, htlcDeploy.contract)).to.equal(123n);

      // Confirm direct non-zero -> non-zero approve WOULD revert on SepoliaMockUSDT
      await expect(token.approve(htlcDeploy.contract, 1_000_000n)).to.be.revertedWith(
        "USDT: reset allowance to 0 first"
      );

      // Run full canary self-test with --mint
      const res = await deployTool.runCanary({
        provider: ethers.provider,
        signer: deployer,
        htlc: htlcDeploy.contract,
        token: usdtDeploy.contract,
        amount: 1_000_000n,
        mint: true,
        timelockSecs: 3600,
      });

      expect(res.ok).to.equal(true);
      expect(res.chainId).to.equal(31337);
      expect(res.mintTxHash).to.match(/^0x[0-9a-f]{64}$/);
      expect(res.existingAllowanceBefore).to.equal("123");
      expect(res.resetApproveTxHash).to.match(/^0x[0-9a-f]{64}$/);
      expect(res.approveTxHash).to.match(/^0x[0-9a-f]{64}$/);
      expect(res.lockTxHash).to.match(/^0x[0-9a-f]{64}$/);
      expect(res.claimTxHash).to.match(/^0x[0-9a-f]{64}$/);
      expect(BigInt(res.claimGasUsed)).to.be.lessThan(800_000n);
      expect(BigInt(res.claimGasUsed)).to.be.greaterThan(400_000n);
      expect(res.balanceBefore).to.equal("1000000");
      expect(res.balanceAfter).to.equal("1000000");
      expect(res.netDelta).to.equal("0");

      // Record exact gas used in test output for visibility
      console.log(`      [canary] claim() gasUsed = ${res.claimGasUsed} / ${res.claimGasLimit}`);

      // Second canary run with zero stale allowance and without --mint (reuses existing minted balance)
      const res2 = await deployTool.runCanary({
        provider: ethers.provider,
        signer: deployer,
        htlc: htlcDeploy.contract,
        token: usdtDeploy.contract,
        amount: 500_000n,
        mint: false,
        timelockSecs: 3600,
      });
      expect(res2.ok).to.equal(true);
      expect(res2.mintTxHash).to.equal(null);
      expect(res2.existingAllowanceBefore).to.equal("0");
      expect(res2.resetApproveTxHash).to.equal(null);
      expect(BigInt(res2.claimGasUsed)).to.be.lessThan(800_000n);
      expect(res2.netDelta).to.equal("0");
    });

    it("unconditionally refuses Ethereum mainnet (chainId 1)", async function () {
      const [deployer] = await ethers.getSigners();
      const fakeMainnet = makeFakeProvider(1n);
      let err = null;
      try {
        await deployTool.runCanary({
          provider: fakeMainnet,
          signer: deployer,
          htlc: NEW_SEPOLIA_HTLC,
          token: NEW_SEPOLIA_USDT,
          amount: 1_000_000n,
          mint: false,
        });
      } catch (e) {
        err = e;
      }
      expect(err).to.be.an("error");
      expect(err.message).to.match(/TESTNET\/LOCAL ONLY.*mainnet/i);
    });

    it("refuses a non-allowlisted token contract before sending any approval or lock", async function () {
      const [deployer] = await ethers.getSigners();

      // Nonce 0 -> deploy HTLC first, nonce 1 -> deploy MockUSDT at LOCAL_USDC, nonce 2 -> non-allowlisted token
      const htlcDeploy = await deployTool.deployHtlc({
        provider: ethers.provider,
        signer: deployer,
        artifactsDir: ARTIFACTS_DIR,
        repoDir: REPO_ROOT,
      });
      await deployTool.deployMockUsdt({
        provider: ethers.provider,
        signer: deployer,
        artifactsDir: ARTIFACTS_DIR,
      });
      const rogueToken = await deployTool.deployMockUsdt({
        provider: ethers.provider,
        signer: deployer,
        artifactsDir: ARTIFACTS_DIR,
      });
      expect(rogueToken.contract).to.not.equal(LOCAL_USDT);
      expect(rogueToken.contract).to.not.equal(LOCAL_USDC);

      let err = null;
      try {
        await deployTool.runCanary({
          provider: ethers.provider,
          signer: deployer,
          htlc: htlcDeploy.contract,
          token: rogueToken.contract,
          amount: 1_000_000n,
          mint: true,
        });
      } catch (e) {
        err = e;
      }
      expect(err).to.be.an("error");
      expect(err.message).to.match(/NOT allowlisted/i);
    });
  });

  // ===============================================================================================
  // 5. repin-sepolia
  // ===============================================================================================
  describe("repin-sepolia", function () {
    it("dry-run leaves files untouched; 3-stage --write updates all repo + site files cleanly with zero placeholders and passes parseParamsRs", async function () {
      const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-repin-test-"));
      try {
        const tmpRepo = path.join(tmpBase, "repo");
        const tmpSite = path.join(tmpBase, "site");
        fs.mkdirSync(tmpRepo, { recursive: true });
        fs.mkdirSync(tmpSite, { recursive: true });

        // Copy REAL target files from wt-noid-v030
        const originals = new Map();
        for (const rel of REPO_REPIN_FILES) {
          const dst = copyFileInto(REPO_ROOT, tmpRepo, rel);
          originals.set(dst, fs.readFileSync(dst, "utf8"));
        }

        // Copy REAL target files from /Users/cash/No1dSwap.github.io when available locally;
        // otherwise create a faithful fixture so CI remains self-contained.
        const hasRealSite =
          fs.existsSync(path.join(SITE_REPO_REAL, "js", "invite-codec.js")) &&
          fs.existsSync(path.join(SITE_REPO_REAL, "test", "invite-codec.test.js"));
        if (hasRealSite) {
          for (const rel of SITE_REPIN_FILES) {
            const dst = copyFileInto(SITE_REPO_REAL, tmpSite, rel);
            originals.set(dst, fs.readFileSync(dst, "utf8"));
          }
        } else {
          createSyntheticSiteFixture(tmpSite);
          for (const rel of SITE_REPIN_FILES) {
            const dst = path.join(tmpSite, rel);
            originals.set(dst, fs.readFileSync(dst, "utf8"));
          }
        }

        // 1) Dry-run preview (default write=false) MUST NOT touch any file on disk
        const dryRes = deployTool.repinSepolia({
          usdt: NEW_SEPOLIA_USDT,
          codeHash: NEW_CODE_HASH,
          htlc: NEW_SEPOLIA_HTLC,
          repoDir: tmpRepo,
          siteRepoDir: tmpSite,
          write: false,
        });
        expect(dryRes.mode).to.equal("dry-run");
        expect(dryRes.updatedCount).to.equal(REPO_REPIN_FILES.length + SITE_REPIN_FILES.length);
        for (const [filePath, origContent] of originals.entries()) {
          expect(fs.readFileSync(filePath, "utf8")).to.equal(origContent, `dry-run modified ${filePath}`);
        }

        // 2) Stage 1: --usdt --write
        const stage1 = deployTool.repinSepolia({
          usdt: NEW_SEPOLIA_USDT,
          repoDir: tmpRepo,
          siteRepoDir: tmpSite,
          write: true,
        });
        expect(stage1.mode).to.equal("write");
        expect(stage1.updatedCount).to.equal(9); // 7 repo files + 2 site files

        // 3) Stage 2: --code-hash --write
        const stage2 = deployTool.repinSepolia({
          codeHash: NEW_CODE_HASH,
          repoDir: tmpRepo,
          siteRepoDir: tmpSite,
          write: true,
        });
        expect(stage2.mode).to.equal("write");
        expect(stage2.updatedCount).to.equal(9); // 7 repo files + 2 site files

        // 4) Stage 3: --htlc --write
        const stage3 = deployTool.repinSepolia({
          htlc: NEW_SEPOLIA_HTLC,
          repoDir: tmpRepo,
          siteRepoDir: tmpSite,
          write: true,
        });
        expect(stage3.mode).to.equal("write");
        expect(stage3.updatedCount).to.equal(4); // 2 repo files + 2 site files

        // Verify ZERO leftover 5e9011 placeholders anywhere across all copied files
        for (const filePath of originals.keys()) {
          const text = fs.readFileSync(filePath, "utf8");
          expect(text.toLowerCase()).to.not.include("5e9011", `leftover 5e9011 placeholder in ${filePath}`);
          expect(text.toLowerCase()).to.not.include("0x5e, 0x90, 0x11", `leftover byte placeholder in ${filePath}`);
        }

        // Verify swap-cli/src/params.rs passes desktop/scripts/codehash-check.js's parseParamsRs()!
        const updatedParamsText = fs.readFileSync(path.join(tmpRepo, "swap-cli", "src", "params.rs"), "utf8");
        const parsedByDesktop = codehashCheck.parseParamsRs(updatedParamsText);
        expect(parsedByDesktop.HTLC_POSEIDON_ERC20_CODE_HASH).to.equal(NEW_CODE_HASH.slice(2));

        // Verify our own params.rs parser recovers both SEPOLIA_USDT and HTLC_POSEIDON_ERC20_CODE_HASH
        const parsedBoth = deployTool.parseParamsRsConstants(updatedParamsText);
        expect(parsedBoth.sepoliaUsdt).to.equal(NEW_SEPOLIA_USDT);
        expect(parsedBoth.codeHash).to.equal(NEW_CODE_HASH);
        expect(updatedParamsText).to.include(`assert_eq!(SEPOLIA_USDT, hex20("${NEW_SEPOLIA_USDT}"));`);
        expect(updatedParamsText).to.include(`"${NEW_CODE_HASH.slice(2)}"`);

        // Verify HTLCPoseidonERC20.sol updated cleanly without placeholder
        const updatedSol = fs.readFileSync(
          path.join(tmpRepo, "eth", "contracts", "HTLCPoseidonERC20.sol"),
          "utf8"
        );
        expect(updatedSol).to.include(`address public constant SEPOLIA_USDT = ${NEW_SEPOLIA_USDT};`);
        expect(updatedSol).to.not.include("TODO(sepolia-deploy)");

        // Verify swapform.js, live.js, codehash-check.js, invite-codec.js, and invite-codec.test.js
        const updatedSwapform = fs.readFileSync(path.join(tmpRepo, "ui", "app", "lib", "swapform.js"), "utf8");
        expect(updatedSwapform).to.include(`const HTLC_POSEIDON_ERC20_CODE_HASH_HEX = "${NEW_CODE_HASH.slice(2)}";`);
        expect(updatedSwapform).to.include(`sepolia: "${NEW_SEPOLIA_HTLC}",`);
        expect(updatedSwapform).to.include(`token: "${NEW_SEPOLIA_USDT}"`);
        expect(updatedSwapform).to.not.include("TODO(sepolia-deploy)");

        const updatedLive = fs.readFileSync(path.join(tmpRepo, "eth", "scripts", "live.js"), "utf8");
        expect(updatedLive).to.include(`usdt: ethers.getAddress("${NEW_SEPOLIA_USDT}"),`);

        const updatedCodehash = fs.readFileSync(
          path.join(tmpRepo, "desktop", "scripts", "codehash-check.js"),
          "utf8"
        );
        expect(updatedCodehash).to.include(`const POSEIDON_ERC20_PIN = "${NEW_CODE_HASH.slice(2)}";`);

        const updatedSiteCodec = fs.readFileSync(path.join(tmpSite, "js", "invite-codec.js"), "utf8");
        expect(updatedSiteCodec).to.include(`"${NEW_CODE_HASH}"`);
        expect(updatedSiteCodec).to.include(`pinnedErc20Contract: "${NEW_SEPOLIA_HTLC}",`);
        expect(updatedSiteCodec).to.include(`token: "${NEW_SEPOLIA_USDT}",`);
        expect(updatedSiteCodec).to.not.include("TODO(sepolia-deploy)");
        // Preserve CRLF if original invite-codec.js used CRLF
        if (originals.get(path.join(tmpSite, "js", "invite-codec.js")).includes("\r\n")) {
          expect(updatedSiteCodec).to.include("\r\n");
        }

        const updatedSiteTest = fs.readFileSync(path.join(tmpSite, "test", "invite-codec.test.js"), "utf8");
        expect(updatedSiteTest).to.include(`"${NEW_CODE_HASH}"`);
        expect(updatedSiteTest).to.include(`ASSET_SPECS.sepolia.USDT.token, "${NEW_SEPOLIA_USDT}"`);
        expect(updatedSiteTest).to.include(`ASSET_SPECS.sepolia.USDT.pinnedContract, "${NEW_SEPOLIA_HTLC}"`);
        expect(updatedSiteTest).to.include(`ASSET_SPECS.sepolia.USDC.pinnedContract, "${NEW_SEPOLIA_HTLC}"`);

        // Verify updated JS files remain syntactically valid
        for (const rel of [
          path.join("eth", "scripts", "live.js"),
          path.join("desktop", "scripts", "codehash-check.js"),
          path.join("desktop", "test", "codehash.test.js"),
          path.join("ui", "app", "lib", "swapform.js"),
          path.join("ui", "app", "test", "erc20-backend.test.js"),
          path.join("eth", "test", "live-erc20.test.js"),
          path.join("eth", "test", "HTLCPoseidonERC20.test.js"),
        ]) {
          const check = spawnSync(process.execPath, ["--check", path.join(tmpRepo, rel)], { encoding: "utf8" });
          expect(check.status, `node --check failed on ${rel}: ${check.stderr}`).to.equal(0);
        }

        // Verify idempotency: re-running with the same values produces updatedCount === 0
        const idempotent = deployTool.repinSepolia({
          usdt: NEW_SEPOLIA_USDT,
          codeHash: NEW_CODE_HASH,
          htlc: NEW_SEPOLIA_HTLC,
          repoDir: tmpRepo,
          siteRepoDir: tmpSite,
          write: true,
        });
        expect(idempotent.updatedCount).to.equal(0);

        // Verify detectSepoliaPlaceholder reports clean once source & bytecode drop placeholder bytes
        const cleanCheck = deployTool.detectSepoliaPlaceholder({
          artifact: {
            bytecode: `0x6080604052${NEW_SEPOLIA_USDT.slice(2).toLowerCase()}`,
            deployedBytecode: `0x6080604052${NEW_SEPOLIA_USDT.slice(2).toLowerCase()}`,
          },
          contractSourcePath: path.join(tmpRepo, "eth", "contracts", "HTLCPoseidonERC20.sol"),
        });
        expect(cleanCheck.hasPlaceholder).to.equal(false);

        // Verify CLI dry-run output emits valid JSON without touching files
        const cliStreams = makeMemoryStreams();
        const exitCode = await deployTool.runCli(
          [
            "repin-sepolia",
            "--usdt",
            NEW_SEPOLIA_USDT,
            "--repo",
            tmpRepo,
            "--site-repo",
            tmpSite,
          ],
          {
            env: {},
            stdin: cliStreams.stdin,
            stdout: cliStreams.stdout,
            stderr: cliStreams.stderr,
          }
        );
        expect(exitCode).to.equal(0);
        expect(cliStreams.err).to.equal("");
        const cliJson = JSON.parse(cliStreams.out);
        expect(cliJson.mode).to.equal("dry-run");
        expect(cliJson.usdt).to.equal(NEW_SEPOLIA_USDT);
      } finally {
        fs.rmSync(tmpBase, { recursive: true, force: true });
      }
    });

    it("rejects invalid EIP-55 checksums, all-lowercase addresses, ZeroAddress, placeholders, bad codeHash, and drifted files", function () {
      const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-repin-reject-"));
      try {
        for (const rel of REPO_REPIN_FILES) {
          copyFileInto(REPO_ROOT, tmpRepo, rel);
        }

        // Flipped EIP-55 checksum (mixed-case with corrupted single hex letter)
        const chars = NEW_SEPOLIA_USDT.split("");
        const flipIdx = chars.findIndex((ch, idx) => idx >= 2 && /[a-fA-F]/.test(ch));
        chars[flipIdx] = chars[flipIdx] === chars[flipIdx].toLowerCase()
          ? chars[flipIdx].toUpperCase()
          : chars[flipIdx].toLowerCase();
        const badChecksum = chars.join("");
        expect(badChecksum).to.not.equal(NEW_SEPOLIA_USDT);
        expect(badChecksum).to.not.equal(NEW_SEPOLIA_USDT.toLowerCase());
        expect(() =>
          deployTool.repinSepolia({ usdt: badChecksum, repoDir: tmpRepo })
        ).to.throw(/EIP-55/i);

        // Non-checksummed all-lowercase
        expect(() =>
          deployTool.repinSepolia({ usdt: NEW_SEPOLIA_USDT.toLowerCase(), repoDir: tmpRepo })
        ).to.throw(/EIP-55/i);

        // ZeroAddress
        expect(() =>
          deployTool.repinSepolia({ usdt: ethers.ZeroAddress, repoDir: tmpRepo })
        ).to.throw(/zero address/i);
        expect(() =>
          deployTool.repinSepolia({ htlc: ethers.ZeroAddress, repoDir: tmpRepo })
        ).to.throw(/zero address/i);

        // Known Sepolia placeholders
        expect(() =>
          deployTool.repinSepolia({ usdt: deployTool.PLACEHOLDER_SEPOLIA_USDT, repoDir: tmpRepo })
        ).to.throw(/placeholder/i);
        expect(() =>
          deployTool.repinSepolia({ htlc: deployTool.PLACEHOLDER_SEPOLIA_ERC20_HTLC, repoDir: tmpRepo })
        ).to.throw(/placeholder/i);
        expect(() =>
          deployTool.repinSepolia({ usdt: deployTool.PLACEHOLDER_SEPOLIA_ERC20_HTLC, repoDir: tmpRepo })
        ).to.throw(/placeholder/i);

        // Collision with SEPOLIA_USDC or usdt === htlc
        expect(() =>
          deployTool.repinSepolia({ usdt: deployTool.CANONICAL_TOKENS.SEPOLIA_USDC, repoDir: tmpRepo })
        ).to.throw(/SEPOLIA_USDC/i);
        expect(() =>
          deployTool.repinSepolia({ usdt: NEW_SEPOLIA_USDT, htlc: NEW_SEPOLIA_USDT, repoDir: tmpRepo })
        ).to.throw(/same address/i);

        // Bad code hash
        expect(() =>
          deployTool.repinSepolia({ codeHash: NEW_CODE_HASH.slice(2), repoDir: tmpRepo })
        ).to.throw(/invalid 32-byte code hash/i);
        expect(() =>
          deployTool.repinSepolia({ codeHash: "0x1234", repoDir: tmpRepo })
        ).to.throw(/invalid 32-byte code hash/i);
        expect(() =>
          deployTool.repinSepolia({ codeHash: `0x${"00".repeat(32)}`, repoDir: tmpRepo })
        ).to.throw(/all-zero code hash/i);

        // Fail-closed on drifted target file (writes NOTHING if any pattern misses)
        const livePath = path.join(tmpRepo, "eth", "scripts", "live.js");
        const solPath = path.join(tmpRepo, "eth", "contracts", "HTLCPoseidonERC20.sol");
        const solBefore = fs.readFileSync(solPath, "utf8");
        fs.writeFileSync(livePath, "// drifted file without expected pattern\n", "utf8");
        expect(() =>
          deployTool.repinSepolia({ usdt: NEW_SEPOLIA_USDT, repoDir: tmpRepo, write: true })
        ).to.throw(/Fail-closed repin mismatch/i);
        // Verify HTLCPoseidonERC20.sol was NOT partially written
        expect(fs.readFileSync(solPath, "utf8")).to.equal(solBefore);
      } finally {
        fs.rmSync(tmpRepo, { recursive: true, force: true });
      }
    });
  });

  // ===============================================================================================
  // 6. CLI key hygiene
  // ===============================================================================================
  describe("CLI key hygiene", function () {
    it("rejects --key, --private-key, --privkey (and =value forms) without echoing secret", async function () {
      const secretMarker = "deadbeef".repeat(8);
      const cases = [
        ["deploy-mock-usdt", "--key", `0x${secretMarker}`],
        ["deploy-mock-usdt", `--key=0x${secretMarker}`],
        ["deploy-htlc", "--private-key", `0x${secretMarker}`],
        ["deploy-htlc", `--private-key=0x${secretMarker}`],
        ["canary", "--privkey", `0x${secretMarker}`],
        ["canary", `--privkey=0x${secretMarker}`],
      ];

      for (const argv of cases) {
        expect(() => deployTool.parseCliArgs(argv)).to.throw(/Refusing private key flag/);

        const streams = makeMemoryStreams();
        const exitCode = await deployTool.runCli(argv, {
          env: {},
          stdin: streams.stdin,
          stdout: streams.stdout,
          stderr: streams.stderr,
        });
        expect(exitCode).to.equal(1);
        expect(streams.err).to.match(/Refusing private key flag/);
        expect(streams.err).to.not.include(secretMarker);
        expect(streams.out).to.equal("");
      }

      // Real subprocess check
      const proc = spawnSync(
        process.execPath,
        [SCRIPT_PATH, "deploy-htlc", "--private-key", `0x${secretMarker}`],
        { encoding: "utf8" }
      );
      expect(proc.status).to.equal(1);
      expect(proc.stderr).to.match(/Refusing private key flag --private-key/);
      expect(proc.stderr).to.not.include(secretMarker);
    });

    it("reads private key via --key-stdin or NOID_DEPLOY_PRIVATE_KEY and rejects invalid/missing keys", async function () {
      const streams = makeMemoryStreams(`\n  ${TEST_DUMMY_KEY}  \n`);
      const fromStdin = await deployTool.readPrivateKey({
        keyStdin: true,
        env: {},
        stdin: streams.stdin,
      });
      expect(fromStdin).to.equal(TEST_DUMMY_KEY);

      const fromEnv = await deployTool.readPrivateKey({
        keyStdin: false,
        env: { NOID_DEPLOY_PRIVATE_KEY: TEST_DUMMY_KEY.slice(2) },
      });
      expect(fromEnv).to.equal(TEST_DUMMY_KEY);

      // Missing key fails clearly
      let missingErr = null;
      try {
        await deployTool.readPrivateKey({ keyStdin: false, env: {} });
      } catch (e) {
        missingErr = e;
      }
      expect(missingErr).to.be.an("error");
      expect(missingErr.message).to.match(/--key-stdin.*NOID_DEPLOY_PRIVATE_KEY/);

      // All-zero and malformed keys rejected without echoing input
      const badSecret = "0xnot-a-valid-key-super-secret";
      let badErr = null;
      try {
        await deployTool.readPrivateKey({
          keyStdin: false,
          env: { NOID_DEPLOY_PRIVATE_KEY: badSecret },
        });
      } catch (e) {
        badErr = e;
      }
      expect(badErr).to.be.an("error");
      expect(badErr.message).to.not.include(badSecret);

      let zeroErr = null;
      try {
        await deployTool.readPrivateKey({
          keyStdin: false,
          env: { NOID_DEPLOY_PRIVATE_KEY: `0x${"00".repeat(32)}` },
        });
      } catch (e) {
        zeroErr = e;
      }
      expect(zeroErr).to.be.an("error");
      expect(zeroErr.message).to.match(/all-zero key/i);
    });
  });
});
