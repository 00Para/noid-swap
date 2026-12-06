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

const PINNED_ERC20_CODE_HASH = "0xb9237752a1eaca85e0d07a24d9861a63522b74aceb0211268123de1f840dd624";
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
  path.join("eth", "scripts", "evm-chains.js"),
  path.join("desktop", "scripts", "codehash-check.js"),
  path.join("desktop", "test", "codehash.test.js"),
  path.join("ui", "app", "lib", "swapform.js"),
  path.join("ui", "app", "test", "erc20-backend.test.js"),
  path.join("eth", "test", "live-erc20.test.js"),
  path.join("eth", "test", "HTLCPoseidonERC20.test.js"),
  path.join("eth", "test", "deploy-erc20.test.js"),
];

const SITE_REPIN_FILES = [
  path.join("js", "invite-codec.js"),
  path.join("test", "invite-codec.test.js"),
];

const SYNTHETIC_MAINNET_HTLC = ethers.getAddress("0x9999999999999999999999999999999999999999");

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
      "  mainnet: Object.freeze({",
      `    pinnedErc20Contract: "${SYNTHETIC_MAINNET_HTLC}",`,
      "  }),",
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

    it("exposes mainnet Tether safety-view ABI parity: paused() === false and isBlackListed(addr) === false (M-12)", async function () {
      expect(await usdt.paused()).to.equal(false);
      expect(await usdt.isBlackListed(owner.address)).to.equal(false);
      expect(await usdt.isBlackListed(alice.address)).to.equal(false);
      expect(await usdt.isBlackListed(ethers.ZeroAddress)).to.equal(false);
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

      // Build an isolated temp fixture containing the legacy SEPOLIA_USDT placeholder so this
      // guard test remains deterministic even after the real repo pins a live Sepolia MockUSDT.
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "noid-deploy-placeholder-"));
      try {
        const tmpContractsDir = path.join(tmpRoot, "eth", "contracts");
        const tmpArtifactsDir = path.join(tmpRoot, "eth", "artifacts");
        const tmpHtlcArtDir = path.join(tmpArtifactsDir, "contracts", "HTLCPoseidonERC20.sol");
        const tmpParamsDir = path.join(tmpRoot, "swap-cli", "src");
        fs.mkdirSync(tmpContractsDir, { recursive: true });
        fs.mkdirSync(tmpHtlcArtDir, { recursive: true });
        fs.mkdirSync(tmpParamsDir, { recursive: true });

        const realSol = fs.readFileSync(path.join(REPO_ROOT, "eth", "contracts", "HTLCPoseidonERC20.sol"), "utf8");
        const realPoseidon = fs.readFileSync(path.join(REPO_ROOT, "eth", "contracts", "Poseidon2b.sol"), "utf8");
        const realArtifact = JSON.parse(
          fs.readFileSync(path.join(ARTIFACTS_DIR, "contracts", "HTLCPoseidonERC20.sol", "HTLCPoseidonERC20.json"), "utf8")
        );
        const placeholderSol = realSol.replace(
          /address public constant SEPOLIA_USDT = 0x[0-9a-fA-F]{40};/,
          `address public constant SEPOLIA_USDT = ${deployTool.PLACEHOLDER_SEPOLIA_USDT};`
        );
        const placeholderHex = deployTool.PLACEHOLDER_SEPOLIA_USDT.slice(2).toLowerCase();
        const placeholderArtifact = {
          ...realArtifact,
          bytecode: realArtifact.bytecode + placeholderHex,
          deployedBytecode: realArtifact.deployedBytecode + placeholderHex,
        };
        const fixtureHash = ethers.keccak256(placeholderArtifact.deployedBytecode);
        const fixtureBytes = fixtureHash
          .slice(2)
          .match(/.{2}/g)
          .map((b) => `0x${b}`)
          .join(", ");
        const realParams = fs.readFileSync(path.join(REPO_ROOT, "swap-cli", "src", "params.rs"), "utf8");
        const placeholderParams = realParams.replace(
          /(pub const HTLC_POSEIDON_ERC20_CODE_HASH:\s*\[u8;\s*32\]\s*=\s*\[)[\s\S]*?(\];)/,
          `$1${fixtureBytes}$2`
        );

        fs.writeFileSync(path.join(tmpContractsDir, "HTLCPoseidonERC20.sol"), placeholderSol, "utf8");
        fs.writeFileSync(path.join(tmpContractsDir, "Poseidon2b.sol"), realPoseidon, "utf8");
        fs.writeFileSync(path.join(tmpParamsDir, "params.rs"), placeholderParams, "utf8");
        const artPath = path.join(tmpHtlcArtDir, "HTLCPoseidonERC20.json");
        fs.writeFileSync(artPath, JSON.stringify(placeholderArtifact), "utf8");
        // Ensure artifact mtime is newer than copied .sol sources
        const future = new Date(Date.now() + 5000);
        fs.utimesSync(artPath, future, future);

        // Sepolia refused without --allow-placeholder
        let sepoliaErr = null;
        try {
          await deployTool.deployHtlc({
            provider: fakeSepolia,
            fromAddress: deployer.address,
            artifactsDir: tmpArtifactsDir,
            repoDir: tmpRoot,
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
          artifactsDir: tmpArtifactsDir,
          repoDir: tmpRoot,
          dryRun: true,
          allowPlaceholder: true,
        });
        expect(sepoliaAllowed.mode).to.equal("dry-run");
        expect(sepoliaAllowed.chainId).to.equal(11155111);
        expect(sepoliaAllowed.placeholderDetected).to.equal(true);
        expect(sepoliaAllowed.codeHash).to.equal(fixtureHash);

        // Mainnet refused without --mainnet (even if --allow-placeholder is set)
        let mainnetNoFlagErr = null;
        try {
          await deployTool.deployHtlc({
            provider: fakeMainnet,
            fromAddress: deployer.address,
            artifactsDir: tmpArtifactsDir,
            repoDir: tmpRoot,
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
            artifactsDir: tmpArtifactsDir,
            repoDir: tmpRoot,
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
          artifactsDir: tmpArtifactsDir,
          repoDir: tmpRoot,
          dryRun: true,
          mainnet: true,
          allowPlaceholder: true,
        });
        expect(mainnetOverride.chainId).to.equal(1);
        expect(mainnetOverride.codeHash).to.equal(fixtureHash);

        // And verify the real repo has zero Sepolia placeholder remaining (Sepolia dry-run succeeds without override)
        const realSepoliaDry = await deployTool.deployHtlc({
          provider: fakeSepolia,
          fromAddress: deployer.address,
          artifactsDir: ARTIFACTS_DIR,
          repoDir: REPO_ROOT,
          dryRun: true,
        });
        expect(realSepoliaDry.placeholderDetected).to.equal(false);
        expect(realSepoliaDry.codeHash).to.equal(PINNED_ERC20_CODE_HASH);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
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
        const drifted = realParams.replace(
          /(pub const HTLC_POSEIDON_ERC20_CODE_HASH:\s*\[u8;\s*32\]\s*=\s*\[\s*)0x([0-9a-fA-F]{2})/,
          (_, pre, firstByte) => {
            const flipped = (parseInt(firstByte, 16) ^ 0xff).toString(16).padStart(2, "0");
            return `${pre}0x${flipped}`;
          }
        );
        expect(drifted).to.not.equal(realParams);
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

        // Use process.env.NOID_SITE_REPO only when explicitly configured and containing ERC20_HTLC_CODE_HASH;
        // otherwise run against the self-contained fixture (M-10).
        const siteRepoEnv = process.env.NOID_SITE_REPO ? path.resolve(process.env.NOID_SITE_REPO) : null;
        const hasRealSite = Boolean(
          siteRepoEnv &&
            fs.existsSync(path.join(siteRepoEnv, "js", "invite-codec.js")) &&
            fs.existsSync(path.join(siteRepoEnv, "test", "invite-codec.test.js")) &&
            fs.readFileSync(path.join(siteRepoEnv, "js", "invite-codec.js"), "utf8").includes("ERC20_HTLC_CODE_HASH")
        );
        if (hasRealSite) {
          for (const rel of SITE_REPIN_FILES) {
            const dst = copyFileInto(siteRepoEnv, tmpSite, rel);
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
          codeBytes: 16900,
          htlc: NEW_SEPOLIA_HTLC,
          repoDir: tmpRepo,
          siteRepoDir: tmpSite,
          write: false,
        });
        expect(dryRes.mode).to.equal("dry-run");
        expect(dryRes.codeBytes).to.equal(16900);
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

        // 3) Stage 2: --code-hash --code-bytes --write
        const stage2 = deployTool.repinSepolia({
          codeHash: NEW_CODE_HASH,
          codeBytes: 16900,
          repoDir: tmpRepo,
          siteRepoDir: tmpSite,
          write: true,
        });
        expect(stage2.mode).to.equal("write");
        expect(stage2.codeBytes).to.equal(16900);
        expect(stage2.updatedCount).to.equal(10); // 8 repo files (incl. deploy-erc20.test.js) + 2 site files

        // 4) Stage 3: --htlc --write
        const stage3 = deployTool.repinSepolia({
          htlc: NEW_SEPOLIA_HTLC,
          repoDir: tmpRepo,
          siteRepoDir: tmpSite,
          write: true,
        });
        expect(stage3.mode).to.equal("write");
        expect(stage3.updatedCount).to.equal(4); // 2 repo files + 2 site files

        // Verify ZERO leftover 5e9011 placeholders anywhere across all copied target files
        // (skip deploy-erc20.test.js itself, which contains the literal test assertion "5e9011")
        for (const filePath of originals.keys()) {
          if (path.basename(filePath) === "deploy-erc20.test.js") continue;
          const text = fs.readFileSync(filePath, "utf8");
          expect(text.toLowerCase()).to.not.include("5e9011", `leftover 5e9011 placeholder in ${filePath}`);
          expect(text.toLowerCase()).to.not.include("0x5e, 0x90, 0x11", `leftover byte placeholder in ${filePath}`);
        }

        // Verify swap-cli/src/params.rs passes desktop/scripts/codehash-check.js's parseParamsRs()!
        const updatedParamsText = fs.readFileSync(path.join(tmpRepo, "swap-cli", "src", "params.rs"), "utf8");
        const parsedByDesktop = codehashCheck.parseParamsRs(updatedParamsText);
        expect(parsedByDesktop.HTLC_POSEIDON_ERC20_CODE_HASH).to.equal(NEW_CODE_HASH.slice(2));

        // Verify our own params.rs parser recovers both SEPOLIA_USDT and HTLC_POSEIDON_ERC20_CODE_HASH + codeBytes (H-2)
        const parsedBoth = deployTool.parseParamsRsConstants(updatedParamsText);
        expect(parsedBoth.sepoliaUsdt).to.equal(NEW_SEPOLIA_USDT);
        expect(parsedBoth.codeHash).to.equal(NEW_CODE_HASH);
        expect(updatedParamsText).to.include(`assert_eq!(SEPOLIA_USDT, hex20("${NEW_SEPOLIA_USDT}"));`);
        expect(updatedParamsText).to.include(`"${NEW_CODE_HASH.slice(2)}"`);
        expect(updatedParamsText).to.include("16,900 bytes");
        expect(updatedParamsText).to.include("assert_eq!(bytes.len(), 16_900);");
        expect(updatedParamsText).to.include("assert_eq!(bytes.len(), 15_300);"); // HTLCPoseidonV2 untouched!

        // Verify HTLCPoseidonERC20.sol updated cleanly without placeholder
        const updatedSol = fs.readFileSync(
          path.join(tmpRepo, "eth", "contracts", "HTLCPoseidonERC20.sol"),
          "utf8"
        );
        expect(updatedSol).to.include(`address public constant SEPOLIA_USDT = ${NEW_SEPOLIA_USDT};`);
        expect(updatedSol).to.not.include("TODO(sepolia-deploy)");

        // Verify swapform.js, live.js, codehash-check.js, deploy-erc20.test.js, invite-codec.js, and invite-codec.test.js
        const updatedSwapform = fs.readFileSync(path.join(tmpRepo, "ui", "app", "lib", "swapform.js"), "utf8");
        expect(updatedSwapform).to.include(`const HTLC_POSEIDON_ERC20_CODE_HASH_HEX = "${NEW_CODE_HASH.slice(2)}";`);
        expect(updatedSwapform).to.include(`sepolia: "${NEW_SEPOLIA_HTLC}",`);
        expect(updatedSwapform).to.include(`token: "${NEW_SEPOLIA_USDT}"`);
        expect(updatedSwapform).to.not.include("TODO(sepolia-deploy)");

        const updatedChains = fs.readFileSync(path.join(tmpRepo, "eth", "scripts", "evm-chains.js"), "utf8");
        expect(updatedChains).to.include(`usdt: tok("${NEW_SEPOLIA_USDT}", 6, null),`);

        const updatedCodehash = fs.readFileSync(
          path.join(tmpRepo, "desktop", "scripts", "codehash-check.js"),
          "utf8"
        );
        expect(updatedCodehash).to.include(`const POSEIDON_ERC20_PIN = "${NEW_CODE_HASH.slice(2)}";`);

        const updatedDeployTest = fs.readFileSync(
          path.join(tmpRepo, "eth", "test", "deploy-erc20.test.js"),
          "utf8"
        );
        expect(updatedDeployTest).to.include(`const PINNED_ERC20_CODE_HASH = "${NEW_CODE_HASH}";`);

        const updatedSiteCodec = fs.readFileSync(path.join(tmpSite, "js", "invite-codec.js"), "utf8");
        expect(updatedSiteCodec).to.include(`"${NEW_CODE_HASH}"`);
        expect(updatedSiteCodec).to.include(`pinnedErc20Contract: "${NEW_SEPOLIA_HTLC}",`);
        expect(updatedSiteCodec).to.include(`token: "${NEW_SEPOLIA_USDT}",`);
        expect(updatedSiteCodec).to.not.include("TODO(sepolia-deploy)");
        if (!hasRealSite) {
          // M-9: mainnet pinnedErc20Contract in synthetic fixture MUST remain untouched
          expect(updatedSiteCodec).to.include(`pinnedErc20Contract: "${SYNTHETIC_MAINNET_HTLC}",`);
        }
        // Preserve CRLF if original invite-codec.js used CRLF
        if (originals.get(path.join(tmpSite, "js", "invite-codec.js")).includes("\r\n")) {
          expect(updatedSiteCodec).to.include("\r\n");
        }

        const updatedSiteTest = fs.readFileSync(path.join(tmpSite, "test", "invite-codec.test.js"), "utf8");
        expect(updatedSiteTest).to.include(`"${NEW_CODE_HASH}"`);
        expect(updatedSiteTest).to.include(`ASSET_SPECS.sepolia.USDT.token, "${NEW_SEPOLIA_USDT}"`);
        expect(updatedSiteTest).to.include(`ASSET_SPECS.sepolia.USDT.pinnedContract, "${NEW_SEPOLIA_HTLC}"`);
        expect(updatedSiteTest).to.include(`ASSET_SPECS.sepolia.USDC.pinnedContract, "${NEW_SEPOLIA_HTLC}"`);

        // H-4: Verify zero leftover .tmp files in any touched directory
        for (const filePath of originals.keys()) {
          const dirEntries = fs.readdirSync(path.dirname(filePath));
          const leftovers = dirEntries.filter((name) => name.includes(".repin-") && name.endsWith(".tmp"));
          expect(leftovers, `leftover tmp files in ${path.dirname(filePath)}`).to.deep.equal([]);
        }

        // Verify updated JS files remain syntactically valid
        for (const rel of [
          path.join("eth", "scripts", "evm-chains.js"),
          path.join("desktop", "scripts", "codehash-check.js"),
          path.join("desktop", "test", "codehash.test.js"),
          path.join("ui", "app", "lib", "swapform.js"),
          path.join("ui", "app", "test", "erc20-backend.test.js"),
          path.join("eth", "test", "live-erc20.test.js"),
          path.join("eth", "test", "HTLCPoseidonERC20.test.js"),
          path.join("eth", "test", "deploy-erc20.test.js"),
        ]) {
          const check = spawnSync(process.execPath, ["--check", path.join(tmpRepo, rel)], { encoding: "utf8" });
          expect(check.status, `node --check failed on ${rel}: ${check.stderr}`).to.equal(0);
        }

        // Verify idempotency: re-running with the same values produces updatedCount === 0
        const idempotent = deployTool.repinSepolia({
          usdt: NEW_SEPOLIA_USDT,
          codeHash: NEW_CODE_HASH,
          codeBytes: 16900,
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
        const chainsPath = path.join(tmpRepo, "eth", "scripts", "evm-chains.js");
        const solPath = path.join(tmpRepo, "eth", "contracts", "HTLCPoseidonERC20.sol");
        const solBefore = fs.readFileSync(solPath, "utf8");
        fs.writeFileSync(chainsPath, "// drifted file without expected pattern\n", "utf8");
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

  // ===============================================================================================
  // 7. Adversarial audit regression suite (H-1..H-5, M-7..M-10)
  // ===============================================================================================
  describe("Adversarial audit hardening regressions (H-1..H-5, M-7..M-10)", function () {
    beforeEach(async function () {
      await hre.network.provider.send("hardhat_reset");
    });

    it("H-1: validates flags per subcommand, enforces --mainnet chainId === 1, and enforces --chain-id guard", async function () {
      const [deployer] = await ethers.getSigners();

      // Reject --dry-run on canary
      expect(() =>
        deployTool.parseCliArgs(["canary", "--rpc", "http://127.0.0.1:8545", "--htlc", NEW_SEPOLIA_HTLC, "--token", NEW_SEPOLIA_USDT, "--dry-run"])
      ).to.throw(/--dry-run is not supported for 'canary'/i);

      // Reject --mainnet on deploy-mock-usdt and canary
      expect(() =>
        deployTool.parseCliArgs(["deploy-mock-usdt", "--rpc", "http://127.0.0.1:8545", "--mainnet"])
      ).to.throw(/Refusing --mainnet on 'deploy-mock-usdt'/i);
      expect(() =>
        deployTool.parseCliArgs(["canary", "--rpc", "http://127.0.0.1:8545", "--mainnet"])
      ).to.throw(/Refusing --mainnet on 'canary'/i);

      // Reject conflicting --dry-run + --write on repin-sepolia
      expect(() =>
        deployTool.parseCliArgs(["repin-sepolia", "--usdt", NEW_SEPOLIA_USDT, "--dry-run", "--write"])
      ).to.throw(/cannot combine --dry-run and --write/i);

      // Accept explicit --dry-run alone on repin-sepolia
      const parsedRepinDry = deployTool.parseCliArgs(["repin-sepolia", "--usdt", NEW_SEPOLIA_USDT, "--dry-run"]);
      expect(parsedRepinDry.command).to.equal("repin-sepolia");
      expect(parsedRepinDry.flags["--dry-run"]).to.equal(true);

      // Reject inapplicable cross-subcommand flags and unknown subcommands
      expect(() =>
        deployTool.parseCliArgs(["deploy-htlc", "--rpc", "http://127.0.0.1:8545", "--write"])
      ).to.throw(/not valid for subcommand 'deploy-htlc'/i);
      expect(() =>
        deployTool.parseCliArgs(["deploy-mock-usdt", "--rpc", "http://127.0.0.1:8545", "--mint"])
      ).to.throw(/not valid for subcommand 'deploy-mock-usdt'/i);
      expect(() =>
        deployTool.parseCliArgs(["repin-sepolia", "--usdt", NEW_SEPOLIA_USDT, "--rpc", "http://127.0.0.1:8545"])
      ).to.throw(/not valid for subcommand 'repin-sepolia'/i);
      expect(() => deployTool.parseCliArgs(["nonexistent-cmd"])).to.throw(/Unknown subcommand/i);

      // deployHtlc: --mainnet on non-mainnet chainId MUST throw
      let errMainnetOnSepolia = null;
      try {
        await deployTool.deployHtlc({
          provider: makeFakeProvider(11155111n),
          fromAddress: deployer.address,
          artifactsDir: ARTIFACTS_DIR,
          repoDir: REPO_ROOT,
          dryRun: true,
          mainnet: true,
          allowPlaceholder: true,
        });
      } catch (e) {
        errMainnetOnSepolia = e;
      }
      expect(errMainnetOnSepolia).to.be.an("error");
      expect(errMainnetOnSepolia.message).to.match(/--mainnet was specified.*11155111/i);

      // --chain-id mismatch refused on deployMockUsdt, deployHtlc, and runCanary
      for (const fn of [
        () =>
          deployTool.deployMockUsdt({
            provider: makeFakeProvider(31337n),
            fromAddress: deployer.address,
            artifactsDir: ARTIFACTS_DIR,
            expectedChainId: 11155111n,
            dryRun: true,
          }),
        () =>
          deployTool.deployHtlc({
            provider: makeFakeProvider(31337n),
            fromAddress: deployer.address,
            artifactsDir: ARTIFACTS_DIR,
            repoDir: REPO_ROOT,
            expectedChainId: 11155111n,
            dryRun: true,
          }),
        () =>
          deployTool.runCanary({
            provider: makeFakeProvider(31337n),
            signer: deployer,
            htlc: NEW_SEPOLIA_HTLC,
            token: NEW_SEPOLIA_USDT,
            expectedChainId: 11155111n,
          }),
      ]) {
        let chainErr = null;
        try {
          await fn();
        } catch (e) {
          chainErr = e;
        }
        expect(chainErr).to.be.an("error");
        expect(chainErr.message).to.match(/Chain ID mismatch.*11155111.*31337/i);
      }

      // Matching --chain-id succeeds
      const okDry = await deployTool.deployHtlc({
        provider: makeFakeProvider(31337n),
        fromAddress: deployer.address,
        artifactsDir: ARTIFACTS_DIR,
        repoDir: REPO_ROOT,
        expectedChainId: 31337n,
        dryRun: true,
      });
      expect(okDry.chainId).to.equal(31337);
    });

    it("H-2: repin-sepolia auto-reads deployedBytecode length when artifact matches --code-hash and rejects mismatches", function () {
      const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-h2-auto-"));
      try {
        for (const rel of REPO_REPIN_FILES) {
          copyFileInto(REPO_ROOT, tmpRepo, rel);
        }
        // Place a synthetic matching artifact with 17,123 bytes
        const synthCode = `0x${"60".repeat(17123)}`;
        const synthHash = ethers.keccak256(synthCode).toLowerCase();
        const artFile = path.join(
          tmpRepo,
          "eth",
          "artifacts",
          "contracts",
          "HTLCPoseidonERC20.sol",
          "HTLCPoseidonERC20.json"
        );
        fs.mkdirSync(path.dirname(artFile), { recursive: true });
        fs.writeFileSync(
          artFile,
          JSON.stringify({ abi: [], bytecode: "0x6000", deployedBytecode: synthCode }),
          "utf8"
        );

        // --code-bytes without --code-hash rejected
        expect(() =>
          deployTool.repinSepolia({ usdt: NEW_SEPOLIA_USDT, codeBytes: 17123, repoDir: tmpRepo })
        ).to.throw(/--code-bytes requires --code-hash/i);

        // Mismatched explicit --code-bytes against matching artifact rejected fail-closed
        expect(() =>
          deployTool.repinSepolia({ codeHash: synthHash, codeBytes: 16876, repoDir: tmpRepo })
        ).to.throw(/does not match compiled artifact deployedBytecode length \(17123\)/i);

        // Auto-detects 17123 when --code-bytes is omitted
        const res = deployTool.repinSepolia({ codeHash: synthHash, repoDir: tmpRepo, write: true });
        expect(res.codeBytes).to.equal(17123);
        const paramsText = fs.readFileSync(path.join(tmpRepo, "swap-cli", "src", "params.rs"), "utf8");
        expect(paramsText).to.include("17,123 bytes");
        expect(paramsText).to.include("assert_eq!(bytes.len(), 17_123);");
        const testText = fs.readFileSync(path.join(tmpRepo, "eth", "test", "deploy-erc20.test.js"), "utf8");
        expect(testText).to.include(`const PINNED_ERC20_CODE_HASH = "${synthHash}";`);
      } finally {
        fs.rmSync(tmpRepo, { recursive: true, force: true });
      }
    });

    it("H-3: canary pre-checks ETH balance before newLock and prints secret-free JSON recovery on post-newLock failure", async function () {
      const [deployer] = await ethers.getSigners();
      const usdtDeploy = await deployTool.deployMockUsdt({
        provider: ethers.provider,
        signer: deployer,
        artifactsDir: ARTIFACTS_DIR,
      });
      const htlcDeploy = await deployTool.deployHtlc({
        provider: ethers.provider,
        signer: deployer,
        artifactsDir: ARTIFACTS_DIR,
        repoDir: REPO_ROOT,
      });

      // 1) Insufficient ETH balance fails closed BEFORE sending approve/newLock
      const brokeProvider = Object.create(ethers.provider);
      brokeProvider.getNetwork = () => ethers.provider.getNetwork();
      brokeProvider.getCode = (a) => ethers.provider.getCode(a);
      brokeProvider.getFeeData = async () => ({ maxFeePerGas: 100_000_000_000n, gasPrice: 100_000_000_000n });
      brokeProvider.getBalance = async () => 1_000n; // tiny wei balance

      let ethErr = null;
      try {
        await deployTool.runCanary({
          provider: brokeProvider,
          signer: deployer,
          htlc: htlcDeploy.contract,
          token: usdtDeploy.contract,
          amount: 1_000_000n,
          mint: true,
        });
      } catch (e) {
        ethErr = e;
      }
      expect(ethErr).to.be.an("error");
      expect(ethErr.message).to.match(/Insufficient ETH balance for canary/i);

      // 2) Post-newLock failure emits structured JSON recovery to stderr and NEVER leaks secretHex
      const claimSelector = new ethers.Interface(deployTool.HTLC_ERC20_MINIMAL_ABI).getFunction("claim").selector;
      let capturedSecretHex = null;
      const failOnClaimSigner = {
        provider: ethers.provider,
        getAddress: () => deployer.getAddress(),
        resolveName: (n) => deployer.resolveName(n),
        call: (tx) => deployer.call(tx),
        estimateGas: (tx) => deployer.estimateGas(tx),
        populateTransaction: (tx) => deployer.populateTransaction(tx),
        sendTransaction: async (tx) => {
          if (tx && typeof tx.data === "string" && tx.data.startsWith(claimSelector)) {
            // Capture the secret from calldata (bytes 36..68) and include it in a simulated RPC error
            capturedSecretHex = `0x${tx.data.slice(10 + 64, 10 + 128)}`;
            throw new Error(`simulated RPC failure during claim with leaked secret ${capturedSecretHex}`);
          }
          return deployer.sendTransaction(tx);
        },
      };

      const streams = makeMemoryStreams();
      let postLockErr = null;
      try {
        await deployTool.runCanary({
          provider: ethers.provider,
          signer: failOnClaimSigner,
          htlc: htlcDeploy.contract,
          token: usdtDeploy.contract,
          amount: 500_000n,
          mint: false,
          timelockSecs: 3600,
          stderr: streams.stderr,
        });
      } catch (e) {
        postLockErr = e;
      }
      expect(postLockErr).to.be.an("error");
      expect(capturedSecretHex).to.match(/^0x[0-9a-f]{64}$/);
      // Secret MUST be scrubbed from error message AND absent from stderr recovery JSON
      expect(postLockErr.message).to.not.include(capturedSecretHex);
      expect(postLockErr.message).to.not.include(capturedSecretHex.slice(2));
      expect(streams.err).to.not.include(capturedSecretHex);
      expect(streams.err).to.not.include(capturedSecretHex.slice(2));

      const recObj = JSON.parse(streams.err.trim());
      expect(recObj).to.have.property("recovery");
      expect(recObj.recovery.lockId).to.match(/^0x[0-9a-f]{64}$/);
      expect(recObj.recovery.lockTxHash).to.match(/^0x[0-9a-f]{64}$/);
      expect(recObj.recovery.htlc).to.equal(htlcDeploy.contract);
      expect(recObj.recovery.token).to.equal(usdtDeploy.contract);
      expect(Number(recObj.recovery.timelock)).to.be.greaterThan(0);
      expect(recObj.recovery.refundHint).to.include(recObj.recovery.lockId);
    });

    it("H-4: repin-sepolia writes atomically preserving file mode and cleans up staged temps on failure", function () {
      const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-h4-atomic-"));
      try {
        for (const rel of REPO_REPIN_FILES) {
          copyFileInto(REPO_ROOT, tmpRepo, rel);
        }
        const checkScript = path.join(tmpRepo, "desktop", "scripts", "codehash-check.js");
        fs.chmodSync(checkScript, 0o755);

        deployTool.repinSepolia({ codeHash: NEW_CODE_HASH, repoDir: tmpRepo, write: true });
        expect(fs.statSync(checkScript).mode & 0o777).to.equal(0o755);

        // Make one later target directory read-only so staging fails after earlier files staged;
        // verify earlier targets are NOT mutated and zero temp files remain.
        const solPath = path.join(tmpRepo, "eth", "contracts", "HTLCPoseidonERC20.sol");
        const solBefore = fs.readFileSync(solPath, "utf8");
        const readonlyDir = path.join(tmpRepo, "eth", "scripts");
        fs.chmodSync(readonlyDir, 0o555);
        try {
          expect(() =>
            deployTool.repinSepolia({ usdt: NEW_SEPOLIA_USDT, repoDir: tmpRepo, write: true })
          ).to.throw();
          expect(fs.readFileSync(solPath, "utf8")).to.equal(solBefore);
          const solDirTemps = fs
            .readdirSync(path.dirname(solPath))
            .filter((n) => n.includes(".repin-") && n.endsWith(".tmp"));
          expect(solDirTemps).to.deep.equal([]);
        } finally {
          fs.chmodSync(readonlyDir, 0o755);
        }
      } finally {
        fs.rmSync(tmpRepo, { recursive: true, force: true });
      }
    });

    it("H-5: redacts unknown arg secrets & URL credentials/hex64 in stderr, enforces https RPC, refuses TTY stdin, destroys >4096B stream", async function () {
      const secretHex = "abcdef01".repeat(8);

      // 1) parseCliArgs redacts unknown flags with '=' and >=32-hex args
      let eqErr = null;
      try {
        deployTool.parseCliArgs(["deploy-htlc", `--secret-token=super_secret_${secretHex}`]);
      } catch (e) {
        eqErr = e;
      }
      expect(eqErr).to.be.an("error");
      expect(eqErr.message).to.include("--secret-token=<redacted>");
      expect(eqErr.message).to.not.include("super_secret");
      expect(eqErr.message).to.not.include(secretHex);

      let bareHexErr = null;
      try {
        deployTool.parseCliArgs(["deploy-htlc", `0x${secretHex}`]);
      } catch (e) {
        bareHexErr = e;
      }
      expect(bareHexErr).to.be.an("error");
      expect(bareHexErr.message).to.include("<redacted>");
      expect(bareHexErr.message).to.not.include(secretHex);

      // 2) validateRpcUrl enforces https:// for non-loopback and allows http:// only for 127.0.0.1, localhost, [::1]
      expect(deployTool.validateRpcUrl("https://eth-sepolia.example.com/v2/key")).to.be.a("string");
      expect(deployTool.validateRpcUrl("http://127.0.0.1:8545")).to.equal("http://127.0.0.1:8545");
      expect(deployTool.validateRpcUrl("http://localhost:8545")).to.equal("http://localhost:8545");
      expect(deployTool.validateRpcUrl("http://[::1]:8545")).to.equal("http://[::1]:8545");

      for (const badRpc of [
        "http://sepolia.infura.io/v3/abc",
        "http://127.0.0.2:8545",
        "http://0.0.0.0:8545",
        "http://localhost.evil.com:8545",
        "ws://127.0.0.1:8545",
        "https://sepolia.example.com/v2/key\n",
        " https://sepolia.example.com/v2/key",
      ]) {
        expect(() => deployTool.validateRpcUrl(badRpc), `should reject ${JSON.stringify(badRpc)}`).to.throw();
      }

      // 3) redactSensitiveText strips URL userinfo, API key path segments, query strings, and >=64-hex substrings
      const noisy = `RPC failed at https://alice:s3cr3tPass@eth-sepolia.g.alchemy.com/v2/AlchemySecretKey99?apiKey=topsecret with key 0x${secretHex} and addr ${NEW_SEPOLIA_USDT}`;
      const scrubbed = deployTool.redactSensitiveText(noisy);
      expect(scrubbed).to.not.include("alice");
      expect(scrubbed).to.not.include("s3cr3tPass");
      expect(scrubbed).to.not.include("AlchemySecretKey99");
      expect(scrubbed).to.not.include("topsecret");
      expect(scrubbed).to.not.include(secretHex);
      expect(scrubbed).to.include("https://<redacted>@eth-sepolia.g.alchemy.com/<redacted>?<redacted>");
      expect(scrubbed).to.include("<redacted-hex>");
      expect(scrubbed).to.include(NEW_SEPOLIA_USDT); // 40-hex address preserved

      // 4) readPrivateKey refuses interactive TTY stdin
      const ttyStream = new PassThrough();
      ttyStream.isTTY = true;
      let ttyErr = null;
      try {
        await deployTool.readPrivateKey({ keyStdin: true, env: {}, stdin: ttyStream });
      } catch (e) {
        ttyErr = e;
      }
      expect(ttyErr).to.be.an("error");
      expect(ttyErr.message).to.match(/never type into a TTY/i);

      // 5) readPrivateKey destroys stream and removes listeners when stdin > 4096 bytes
      const hugeStream = new PassThrough();
      const readPromise = deployTool.readPrivateKey({ keyStdin: true, env: {}, stdin: hugeStream });
      hugeStream.write("a".repeat(5000));
      let sizeErr = null;
      try {
        await readPromise;
      } catch (e) {
        sizeErr = e;
      }
      expect(sizeErr).to.be.an("error");
      expect(sizeErr.message).to.match(/exceeded 4096 bytes/i);
      expect(hugeStream.destroyed).to.equal(true);
      expect(hugeStream.listenerCount("data")).to.equal(0);
    });

    it("M-7: rejects stale artifacts, missing SEPOLIA_USDT in deployedBytecode, bad receipts, and mismatched canary HTLC codeHash", async function () {
      const [deployer] = await ethers.getSigners();
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-m7-"));
      try {
        // 1) Stale artifact check on deployMockUsdt and deployHtlc (both HTLCPoseidonERC20.sol & Poseidon2b.sol)
        const srcMock = copyFileInto(REPO_ROOT, tmpDir, path.join("eth", "contracts", "test", "SepoliaMockUSDT.sol"));
        const srcHtlc = copyFileInto(REPO_ROOT, tmpDir, path.join("eth", "contracts", "HTLCPoseidonERC20.sol"));
        const srcPos = copyFileInto(REPO_ROOT, tmpDir, path.join("eth", "contracts", "Poseidon2b.sol"));
        copyFileInto(REPO_ROOT, tmpDir, path.join("swap-cli", "src", "params.rs"));
        const artMock = copyFileInto(
          REPO_ROOT,
          tmpDir,
          path.join("eth", "artifacts", "contracts", "test", "SepoliaMockUSDT.sol", "SepoliaMockUSDT.json")
        );
        const artHtlc = copyFileInto(
          REPO_ROOT,
          tmpDir,
          path.join("eth", "artifacts", "contracts", "HTLCPoseidonERC20.sol", "HTLCPoseidonERC20.json")
        );
        const oldTime = new Date(Date.now() - 60_000);
        const newTime = new Date(Date.now() + 60_000);
        fs.utimesSync(artMock, oldTime, oldTime);
        fs.utimesSync(artHtlc, oldTime, oldTime);
        fs.utimesSync(srcMock, newTime, newTime);

        let staleMockErr = null;
        try {
          await deployTool.deployMockUsdt({
            provider: makeFakeProvider(31337n),
            fromAddress: deployer.address,
            artifactsDir: path.join(tmpDir, "eth", "artifacts"),
            repoDir: tmpDir,
            dryRun: true,
          });
        } catch (e) {
          staleMockErr = e;
        }
        expect(staleMockErr).to.be.an("error");
        expect(staleMockErr.message).to.match(/Stale compiled artifact.*SepoliaMockUSDT\.sol/i);

        fs.utimesSync(srcHtlc, oldTime, oldTime);
        fs.utimesSync(srcPos, newTime, newTime);
        let stalePosErr = null;
        try {
          await deployTool.deployHtlc({
            provider: makeFakeProvider(31337n),
            fromAddress: deployer.address,
            artifactsDir: path.join(tmpDir, "eth", "artifacts"),
            repoDir: tmpDir,
            dryRun: true,
          });
        } catch (e) {
          stalePosErr = e;
        }
        expect(stalePosErr).to.be.an("error");
        expect(stalePosErr.message).to.match(/Stale compiled artifact.*Poseidon2b\.sol/i);

        // 2) Pre-deploy Sepolia bytecode check fails if params.sepoliaUsdt is NOT in deployedBytecode
        fs.utimesSync(srcPos, oldTime, oldTime);
        const cleanCode = `0x6080604052${"00".repeat(40)}`;
        const cleanHash = ethers.keccak256(cleanCode).toLowerCase();
        fs.writeFileSync(
          artHtlc,
          JSON.stringify({ abi: [], bytecode: "0x6000", deployedBytecode: cleanCode }),
          "utf8"
        );
        fs.utimesSync(artHtlc, newTime, newTime);
        // Remove placeholder from copied HTLCPoseidonERC20.sol & update params.rs with NEW_SEPOLIA_USDT + cleanHash
        const solText = fs.readFileSync(srcHtlc, "utf8").replace(deployTool.PLACEHOLDER_SEPOLIA_USDT, NEW_SEPOLIA_USDT);
        fs.writeFileSync(srcHtlc, solText, "utf8");
        fs.utimesSync(srcHtlc, oldTime, oldTime);
        const paramsFile = path.join(tmpDir, "swap-cli", "src", "params.rs");
        const [r1, r2] = deployTool.formatRustByteArray32Rows(cleanHash.slice(2));
        let pText = fs.readFileSync(paramsFile, "utf8");
        pText = pText.replace(
          /(pub const SEPOLIA_USDT:\s*\[u8;\s*20\]\s*=\s*\[)[^\]]*(\];)/,
          `$1\n    ${deployTool.formatRustByteArray20(NEW_SEPOLIA_USDT)}\n$2`
        );
        pText = pText.replace(
          /(pub const HTLC_POSEIDON_ERC20_CODE_HASH:\s*\[u8;\s*32\]\s*=\s*\[)[^\]]*(\];)/,
          `$1\n    ${r1}\n    ${r2}\n$2`
        );
        fs.writeFileSync(paramsFile, pText, "utf8");

        let missingUsdtBytecodeErr = null;
        try {
          await deployTool.deployHtlc({
            provider: makeFakeProvider(11155111n),
            fromAddress: deployer.address,
            artifactsDir: path.join(tmpDir, "eth", "artifacts"),
            repoDir: tmpDir,
            paramsPath: paramsFile,
            dryRun: true,
          });
        } catch (e) {
          missingUsdtBytecodeErr = e;
        }
        expect(missingUsdtBytecodeErr).to.be.an("error");
        expect(missingUsdtBytecodeErr.message).to.match(/does not embed params\.rs SEPOLIA_USDT/i);

        // 3) assertTxReceipt rejects null and status !== 1
        expect(() => deployTool.assertTxReceipt(null, "test tx")).to.throw(/expected receipt\.status === 1/i);
        expect(() => deployTool.assertTxReceipt({ status: 0, hash: "0x1234" }, "test tx")).to.throw(
          /expected receipt\.status === 1, got 0/i
        );
        expect(deployTool.assertTxReceipt({ status: 1, hash: "0x1234" }, "test tx").status).to.equal(1);

        // 4) runCanary rejects HTLC with wrong runtime codeHash (e.g., passing MockUSDT address as --htlc)
        const usdtDeploy = await deployTool.deployMockUsdt({
          provider: ethers.provider,
          signer: deployer,
          artifactsDir: ARTIFACTS_DIR,
        });
        const secondContract = await deployTool.deployMockUsdt({
          provider: ethers.provider,
          signer: deployer,
          artifactsDir: ARTIFACTS_DIR,
        });
        let wrongCodeHashErr = null;
        try {
          await deployTool.runCanary({
            provider: ethers.provider,
            signer: deployer,
            htlc: secondContract.contract,
            token: usdtDeploy.contract,
            amount: 1_000_000n,
            repoDir: REPO_ROOT,
          });
        } catch (e) {
          wrongCodeHashErr = e;
        }
        expect(wrongCodeHashErr).to.be.an("error");
        expect(wrongCodeHashErr.message).to.match(/does not match HTLC_POSEIDON_ERC20_CODE_HASH/i);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("M-8: --dry-run --from ignores NOID_DEPLOY_PRIVATE_KEY and rejects mismatched signer vs --from", async function () {
      const [deployer, other] = await ethers.getSigners();
      const dummyAddr = new ethers.Wallet(TEST_DUMMY_KEY).address;

      // 1) --dry-run --from MUST NOT touch NOID_DEPLOY_PRIVATE_KEY (even if env key is garbage!)
      const resolved = await deployTool.resolveProviderAndSigner(
        { "--rpc": "http://127.0.0.1:8545", "--from": other.address },
        {
          requireSigner: false,
          env: { NOID_DEPLOY_PRIVATE_KEY: "not-even-a-valid-key" },
          stdin: makeMemoryStreams().stdin,
        }
      );
      try {
        expect(resolved.signer).to.equal(null);
        expect(resolved.fromAddress).to.equal(other.address);
      } finally {
        resolved.provider.destroy();
      }

      // 2) Mismatched signer + --from throws in resolveProviderAndSigner
      let mismatchResolveErr = null;
      try {
        await deployTool.resolveProviderAndSigner(
          { "--rpc": "http://127.0.0.1:8545", "--from": other.address },
          {
            requireSigner: true,
            env: { NOID_DEPLOY_PRIVATE_KEY: TEST_DUMMY_KEY },
            stdin: makeMemoryStreams().stdin,
          }
        );
      } catch (e) {
        mismatchResolveErr = e;
      }
      expect(mismatchResolveErr).to.be.an("error");
      expect(mismatchResolveErr.message).to.match(/--from.*does not match signer address/i);

      // Matching signer + --from succeeds
      const matched = await deployTool.resolveProviderAndSigner(
        { "--rpc": "http://127.0.0.1:8545", "--from": dummyAddr },
        {
          requireSigner: true,
          env: { NOID_DEPLOY_PRIVATE_KEY: TEST_DUMMY_KEY },
          stdin: makeMemoryStreams().stdin,
        }
      );
      try {
        expect(await matched.signer.getAddress()).to.equal(dummyAddr);
      } finally {
        matched.provider.destroy();
      }

      // 3) Programmatic mismatch in deployMockUsdt & deployHtlc throws
      for (const fn of [
        () =>
          deployTool.deployMockUsdt({
            provider: makeFakeProvider(31337n),
            signer: deployer,
            fromAddress: other.address,
            artifactsDir: ARTIFACTS_DIR,
            dryRun: true,
          }),
        () =>
          deployTool.deployHtlc({
            provider: makeFakeProvider(31337n),
            signer: deployer,
            fromAddress: other.address,
            artifactsDir: ARTIFACTS_DIR,
            repoDir: REPO_ROOT,
            dryRun: true,
          }),
      ]) {
        let progErr = null;
        try {
          await fn();
        } catch (e) {
          progErr = e;
        }
        expect(progErr).to.be.an("error");
        expect(progErr.message).to.match(/--from.*does not match signer address/i);
      }
    });

    it("M-10: deploy-erc20.test.js contains zero hardcoded local site-repo user paths", function () {
      const testSource = fs.readFileSync(__filename, "utf8");
      expect(testSource).to.not.include("/Users/" + "cash/" + "No1dSwap.github.io");
    });

    it("repin-mainnet: dry-run, atomic --write across repo + site-repo, idempotency, and forbidden-address refusals", function () {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "noid-repin-mainnet-"));
      try {
        const tmpRepo = path.join(tmpRoot, "repo");
        const tmpSite = path.join(tmpRoot, "site");
        fs.mkdirSync(path.join(tmpRepo, "ui", "app", "lib"), { recursive: true });
        fs.mkdirSync(path.join(tmpSite, "js"), { recursive: true });

        const swapformSrc = fs.readFileSync(path.join(REPO_ROOT, "ui", "app", "lib", "swapform.js"), "utf8");
        fs.writeFileSync(path.join(tmpRepo, "ui", "app", "lib", "swapform.js"), swapformSrc, "utf8");

        const syntheticCodec = [
          "export const NETWORK_SPECS = Object.freeze({",
          "  mainnet: Object.freeze({",
          '    network: "mainnet",',
          '    pinnedContract: "0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70",',
          "    // Mainnet HTLCPoseidonERC20 is not deployed yet — fail closed until pinned.",
          "    pinnedErc20Contract: null,",
          "  }),",
          "});",
          "",
        ].join("\n");
        fs.writeFileSync(path.join(tmpSite, "js", "invite-codec.js"), syntheticCodec, "utf8");

        const newMainnetHtlc = ethers.getAddress("0x111111111111111111111111111111111111aa22");

        // Refuses forbidden addresses (canonical tokens, native ETH HTLC, Sepolia HTLC, placeholders, zero)
        const forbidden = [
          ethers.ZeroAddress,
          deployTool.PLACEHOLDER_SEPOLIA_ERC20_HTLC,
          deployTool.CANONICAL_TOKENS.MAINNET_USDT,
          deployTool.CANONICAL_TOKENS.MAINNET_USDC,
          deployTool.CANONICAL_TOKENS.SEPOLIA_USDC,
          "0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70", // HTLCPoseidonV2
          "0xDD5e29c87DA2465e0Ecf7cc7805a6fBFBf608B33", // live Sepolia HTLC currently in swapform.js
          newMainnetHtlc.toLowerCase(), // bad checksum
        ];
        for (const bad of forbidden) {
          expect(() =>
            deployTool.repinMainnet({ htlc: bad, repoDir: tmpRepo, siteRepoDir: tmpSite, write: false })
          ).to.throw();
        }
        expect(() =>
          deployTool.parseCliArgs(["repin-mainnet", "--htlc", newMainnetHtlc, "--dry-run", "--write"])
        ).to.throw(/Conflicting flags/);

        // Dry-run plans 2 edits without modifying disk
        const dry = deployTool.repinMainnet({ htlc: newMainnetHtlc, repoDir: tmpRepo, siteRepoDir: tmpSite, write: false });
        expect(dry.mode).to.equal("dry-run");
        expect(dry.updatedCount).to.equal(2);
        expect(fs.readFileSync(path.join(tmpRepo, "ui", "app", "lib", "swapform.js"), "utf8")).to.equal(swapformSrc);

        // Live --write updates both files atomically
        const written = deployTool.repinMainnet({ htlc: newMainnetHtlc, repoDir: tmpRepo, siteRepoDir: tmpSite, write: true });
        expect(written.mode).to.equal("write");
        expect(written.updatedCount).to.equal(2);
        const updatedSwapform = fs.readFileSync(path.join(tmpRepo, "ui", "app", "lib", "swapform.js"), "utf8");
        const updatedCodec = fs.readFileSync(path.join(tmpSite, "js", "invite-codec.js"), "utf8");
        expect(updatedSwapform).to.include(`production: "${newMainnetHtlc}",`);
        expect(updatedCodec).to.include(`pinnedErc20Contract: "${newMainnetHtlc}",`);
        expect(updatedCodec).to.not.include("not deployed yet");

        // Second write with same address is idempotent (0 changes)
        const again = deployTool.repinMainnet({ htlc: newMainnetHtlc, repoDir: tmpRepo, siteRepoDir: tmpSite, write: true });
        expect(again.updatedCount).to.equal(0);
        expect(again.unchangedCount).to.equal(2);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  });
});
