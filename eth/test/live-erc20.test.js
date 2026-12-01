"use strict";
/*
 * live.js with the poseidon_erc20 lock kind (HTLCPoseidonERC20: allowlisted 6-decimal USDT + USDC):
 * tests every command (deploy, balance, reserve, lock --dry-run, lock 2-tx approve+newLock,
 * lock crash-resume at nonce 1, claim + secret-free pre-reveal pause/blacklist safety preflight,
 * refund, status, and strict ERC-20-first sweep including --token-only and dust-skip) against
 * the REAL HTLCPoseidonERC20 contract on Hardhat's local chain.
 *
 * On each fresh Hardhat chain (after hardhat_reset):
 *   - Account #0 nonce 0 deploys NoReturnToken -> LOCAL_USDT (0x5FbDB2315678afecb367f032d93F642f64180aa3)
 *   - Account #0 nonce 1 deploys MockERC20     -> LOCAL_USDC (0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512)
 *   - Account #0 nonce 2 deploys HTLCPoseidonERC20 (codeHash 0x8826b200...f72c4f)
 */
const chai = require("chai");
chai.config.truncateThreshold = 0;
const { expect } = chai;
const hre = require("hardhat");
const { ethers } = require("ethers");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const solc = require("solc");

const isolated = require("./helpers/isolated-home"); // before anything else: per-user lock records never touch real home
const { live } = require("./helpers/live-module");

const HOUR = 3600;
const GWEI = 10n ** 9n;
const SCRIPT = path.join(__dirname, "..", "scripts", "live.js");
const PINNED_ERC20_HASH = "0x8826b200d28dae314d1f1c0b8c67550d382912699066f45b76ed7b3ce3f72c4f";
const LOCAL_USDT = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const LOCAL_USDC = "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512";

const rand32 = () => "0x" + crypto.randomBytes(32).toString("hex");

/** Compile an in-memory Solidity mock with paused(), USDC isBlacklisted(address), USDT isBlackListed(address), and drain(). */
let cachedPauseMock = null;
function compilePauseBlacklistMock() {
  if (cachedPauseMock) return cachedPauseMock;
  const source = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
contract PauseBlacklistERC20 {
    uint256[8] private __gap;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    bool public paused;
    mapping(address => bool) private _blUsdc;
    mapping(address => bool) private _blUsdt;

    function mint(address to, uint256 v) external { balanceOf[to] += v; }
    function drain(address from, uint256 v) external { balanceOf[from] -= v; }
    function setPaused(bool p) external { paused = p; }
    function setUsdcBlacklisted(address a, bool b) external { _blUsdc[a] = b; }
    function setUsdtBlackListed(address a, bool b) external { _blUsdt[a] = b; }
    function isBlacklisted(address a) external view returns (bool) { return _blUsdc[a]; }
    function isBlackListed(address a) external view returns (bool) { return _blUsdt[a]; }

    function approve(address s, uint256 v) external returns (bool) {
        allowance[msg.sender][s] = v;
        return true;
    }
    function transfer(address to, uint256 v) external returns (bool) {
        require(!paused, "paused");
        require(!_blUsdc[msg.sender] && !_blUsdc[to], "usdc blacklisted");
        require(!_blUsdt[msg.sender] && !_blUsdt[to], "usdt blacklisted");
        balanceOf[msg.sender] -= v;
        balanceOf[to] += v;
        return true;
    }
    function transferFrom(address from, address to, uint256 v) external returns (bool) {
        require(!paused, "paused");
        require(!_blUsdc[from] && !_blUsdc[to], "usdc blacklisted");
        require(!_blUsdt[from] && !_blUsdt[to], "usdt blacklisted");
        allowance[from][msg.sender] -= v;
        balanceOf[from] -= v;
        balanceOf[to] += v;
        return true;
    }
}`;
  const input = {
    language: "Solidity",
    sources: { "PauseBlacklistERC20.sol": { content: source } },
    settings: {
      evmVersion: "cancun",
      outputSelection: { "*": { "*": ["abi", "evm.deployedBytecode.object"] } },
    },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter((e) => e.severity === "error");
  if (errors.length > 0) throw new Error("solc compile failed: " + errors.map((e) => e.formattedMessage).join("\n"));
  const c = out.contracts["PauseBlacklistERC20.sol"].PauseBlacklistERC20;
  cachedPauseMock = { abi: c.abi, deployedBytecode: "0x" + c.evm.deployedBytecode.object };
  return cachedPauseMock;
}

/** Tiny local JSON-RPC HTTP bridge forwarding to hre.network.provider (for CLI subprocess tests). */
async function startLocalRpcBridge() {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const handleOne = async (rpc) => {
          try {
            const result = await hre.network.provider.send(rpc.method, rpc.params || []);
            return { jsonrpc: "2.0", id: rpc.id, result };
          } catch (err) {
            return { jsonrpc: "2.0", id: rpc.id, error: { code: err.code || -32000, message: err.message || String(err), data: err.data } };
          }
        };
        const out = Array.isArray(body) ? await Promise.all(body.map(handleOne)) : await handleOne(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(out));
      } catch (e) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: e.message } }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function runCli(args, { env = {}, stdin = null } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    if (stdin !== null) child.stdin.write(stdin);
    child.stdin.end();
  });
}

describe("live.js with the poseidon_erc20 lock kind (HTLCPoseidonERC20: USDT + USDC)", function () {
  this.timeout(600000);

  let provider, funder, htlcAddr, codeHash, usdt, usdc, dir, nSwap;

  const latestTs = async () => (await provider.getBlock("latest")).timestamp;
  const increaseTime = async (s) => {
    await hre.network.provider.send("evm_increaseTime", [s]);
    await hre.network.provider.send("evm_mine", []);
  };
  const freshParty = () => {
    const w = new ethers.Wallet(rand32(), provider);
    return { w, address: w.address, privateKey: w.privateKey };
  };

  async function resetAndDeployAll() {
    await hre.network.provider.send("hardhat_reset", []);
    provider = new ethers.BrowserProvider(hre.network.provider, undefined, { cacheTimeout: -1 });
    funder = await provider.getSigner(0);
    const [hh0] = await hre.ethers.getSigners();
    // Nonce 0 -> LOCAL_USDT (NoReturnToken: USDT void-return semantics)
    const NoReturn = await hre.ethers.getContractFactory("NoReturnToken", hh0);
    usdt = await NoReturn.deploy();
    await usdt.waitForDeployment();
    expect(await usdt.getAddress()).to.equal(LOCAL_USDT);
    // Nonce 1 -> LOCAL_USDC (MockERC20: standard bool-return semantics)
    const Mock = await hre.ethers.getContractFactory("MockERC20", hh0);
    usdc = await Mock.deploy();
    await usdc.waitForDeployment();
    expect(await usdc.getAddress()).to.equal(LOCAL_USDC);
    // Nonce 2 -> HTLCPoseidonERC20 via live.deploy
    const deployed = await live.deploy(provider, funder, { contractKind: "poseidon_erc20" });
    htlcAddr = deployed.contract;
    codeHash = deployed.codeHash;
    expect(codeHash).to.equal(PINNED_ERC20_HASH);
    expect(deployed.matchesArtifact).to.equal(true);
  }

  function writeSwapFile({
    role,
    asset = "usdt",
    token = LOCAL_USDT,
    amountUnits = 10_000_000n,
    lockAddr,
    aliceAddr,
    bobAddr,
    payoutAddr,
    profile = "rehearsal",
    chainId = 31337,
    contract = htlcAddr,
    pinHash = codeHash,
    lockKind = "poseidon",
    phase = "created",
    intent = null,
    history = [],
  }) {
    const own = role === "alice" ? aliceAddr : bobAddr;
    const ethObj = {
      chain_id: chainId,
      contract: contract.toLowerCase(),
      code_hash: pinHash,
      lock_kind: lockKind,
      amount_wei: amountUnits.toString(),
      alice_receiver: aliceAddr.toLowerCase(),
      bob_sender: bobAddr.toLowerCase(),
    };
    if (asset !== undefined && asset !== null) ethObj.asset = asset;
    if (token !== undefined && token !== null) ethObj.token = token.toLowerCase();
    const j = {
      version: 1,
      role,
      phase: { role, phase },
      public: {
        hashlock: lockAddr,
        claim_authority: "o1test",
        params: {
          ...(profile !== null ? { profile } : {}),
          eth: ethObj,
        },
      },
      secret: { ciphertext: "not-read-by-live.js" },
      eth_key: {
        address: own.toLowerCase(),
        payout: payoutAddr.toLowerCase(),
        secret: { ciphertext: "not-read-by-live.js" },
      },
      history,
    };
    if (intent) j.pending_intent = intent;
    const file = path.join(dir, `swap-${nSwap++}.json`);
    fs.writeFileSync(file, JSON.stringify(j, null, 2), { mode: 0o600 });
    return file;
  }

  const wrapIntent = (action, params, decidedAt = Math.floor(Date.now() / 1000) - 5) => ({
    action,
    params: { action, ...params },
    decided_at: decidedAt,
    phase_at_decision: "funding_final",
    noid_tip: 100,
    eth_block: 1,
  });

  function approvalV2For(file, over = {}, at = Math.floor(Date.now() / 1000)) {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    const eth = j.public.params.eth;
    const it = j.pending_intent;
    const p = it.params;
    const terms = {
      chainId: eth.chain_id,
      contract: eth.contract,
      lockKind: "poseidon_erc20",
      codeHash: eth.code_hash,
      asset: eth.asset,
      token: eth.token,
      bobSender: eth.bob_sender,
      receiver: p.receiver,
      amountWei: p.amount_wei,
      lockWord: p.hashlock,
      tReveal: p.t_reveal,
      decidedAt: it.decided_at,
      ...over,
    };
    return {
      approvedIntent: String(it.decided_at),
      approvedTerms: live.approvalTermsHash(terms),
      approvedAt: String(at),
    };
  }

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "live-erc20-"));
    nSwap = 0;
    isolated.clearRecords();
    await resetAndDeployAll();
  });

  after(async () => {
    fs.rmSync(dir, { recursive: true, force: true });
    isolated.clearRecords();
    await hre.network.provider.send("hardhat_reset", []);
  });

  describe("constants, allowlist, lockId, parseArgs, explain, and approvalText v2", () => {
    it("exports frozen constants, allowlist, and code hash matching HTLCPoseidonERC20.sol byte-for-byte", async () => {
      expect(live.artifactCodeHash("poseidon_erc20")).to.equal(PINNED_ERC20_HASH);
      expect(live.POSEIDON_ERC20_CLAIM_GAS_LIMIT).to.equal(1_200_000n);
      expect(live.APPROVE_GAS_RESERVE).to.equal(100_000n);
      expect(live.LOCK_GAS_RESERVE.poseidon_erc20).to.equal(300_000n);
      expect(live.REFUND_GAS_RESERVE.poseidon_erc20).to.equal(200_000n);
      expect(live.ERC20_SWEEP_GAS_CAP).to.equal(200_000n);
      expect(live.ETH_SWEEP_GAS_RESERVE).to.equal(30_000n);
      expect(live.PROFILE_MAX_ERC20_UNITS).to.deep.equal({
        production: 2_500_000_000n,
        sepolia: 25_000_000n,
        rehearsal: 25_000_000n,
      });

      expect(live.allowedErc20Tokens(1)).to.deep.equal({
        usdt: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
        usdc: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
      });
      expect(live.allowedErc20Tokens(11155111)).to.deep.equal({
        usdt: "0x5E9011a000000000000000000000000000005D70",
        usdc: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
      });
      expect(live.allowedErc20Tokens(31337)).to.deep.equal({ usdt: LOCAL_USDT, usdc: LOCAL_USDC });
      expect(live.allowedErc20Tokens(1337)).to.deep.equal({ usdt: LOCAL_USDT, usdc: LOCAL_USDC });
      expect(live.allowedErc20Tokens(17000)).to.equal(null);

      expect(live.tokenSymbolFor(1, "0xdac17f958d2ee523a2206206994597c13d831ec7")).to.equal("usdt");
      expect(live.tokenSymbolFor(1, "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48")).to.equal("usdc");
      expect(live.tokenSymbolFor(31337, LOCAL_USDT.toLowerCase())).to.equal("usdt");
      expect(live.tokenSymbolFor(31337, LOCAL_USDC.toLowerCase())).to.equal("usdc");
      expect(live.tokenSymbolFor(31337, ethers.ZeroAddress)).to.equal(null);
      expect(live.tokenSymbolFor(31337, "0x1111111111111111111111111111111111111111")).to.equal(null);

      expect(live.isPoseidonKind("poseidon")).to.equal(true);
      expect(live.isPoseidonKind("poseidon_erc20")).to.equal(true);
      expect(live.isPoseidonKind("sha256")).to.equal(false);
      expect(live.isErc20Kind("poseidon_erc20")).to.equal(true);
      expect(live.isErc20Kind("poseidon")).to.equal(false);
      expect(live.isErc20Kind("sha256")).to.equal(false);

      // Verify 6-arg computeLockIdErc20Local matches on-chain HTLCPoseidonERC20.computeLockId()
      const c = new ethers.Contract(htlcAddr, live.htlcInterface("poseidon_erc20"), provider);
      const s = freshParty().address;
      const r = freshParty().address;
      const w = live.localAddr(rand32());
      const onChainId = await c.computeLockId(s, r, LOCAL_USDT, 12_345_678n, w, 1_800_000_000n);
      expect(live.computeLockIdErc20Local(s, r, LOCAL_USDT, 12_345_678n, w, 1_800_000_000n)).to.equal(onChainId);

      // Verify explain() decodes HTLCPoseidonERC20 custom errors
      const iface = live.htlcInterface("poseidon_erc20");
      expect(live.explain({ data: iface.encodeErrorResult("TokenNotAllowed") })).to.equal("contract reverted: TokenNotAllowed()");
      expect(live.explain({ data: iface.encodeErrorResult("UnsupportedToken") })).to.equal("contract reverted: UnsupportedToken()");
    });

    it("parses new CLI flags (--token on balance/lock/claim/refund, --token-only on sweep, --lock-kind poseidon_erc20)", () => {
      const b = live.parseArgs(["balance", freshParty().address, "--token", LOCAL_USDT]);
      expect(b.args.token).to.equal(LOCAL_USDT);
      const l = live.parseArgs(["lock", "--lock-kind", "poseidon_erc20", "--token", LOCAL_USDC]);
      expect(l.args.lockKind).to.equal("poseidon_erc20");
      expect(l.args.token).to.equal(LOCAL_USDC);
      const sw = live.parseArgs(["sweep", "--swap", "/tmp/x.json", "--to", freshParty().address, "--token-only"]);
      expect(sw.args.tokenOnly).to.equal(true);
      const d = live.parseArgs(["deploy", "--contract-kind", "poseidon_erc20"]);
      expect(d.args.lockKind).to.equal("poseidon_erc20");
    });

    it("keeps approvalText v1 byte-identical for sha256/poseidon and emits v2 binding asset + token for poseidon_erc20", () => {
      const base = {
        chainId: "11155111",
        contract: "0x" + "11".repeat(20),
        codeHash: "0x" + "22".repeat(32),
        bobSender: "0x" + "33".repeat(20),
        receiver: "0x" + "44".repeat(20),
        amountWei: "10000000",
        lockWord: "0x" + "55".repeat(32),
        tReveal: "1762007200",
        decidedAt: "1762000000",
      };
      // v1 unchanged
      expect(live.approvalText({ ...base, lockKind: "sha256", amountWei: "1000000000000000" })).to.match(/^noid-swap lock approval v1\n/);
      expect(live.approvalTermsHash({ ...base, lockKind: "sha256", amountWei: "1000000000000000" })).to.equal(
        "c49c5c1f57ed1e347403ffa1e4ea25167b0132aa7b6f705d5996acaf8cb09761"
      );
      expect(live.approvalText({ ...base, lockKind: "poseidon" })).to.match(/^noid-swap lock approval v1\n/);

      // v2 for poseidon_erc20
      const v2Text = live.approvalText({ ...base, lockKind: "poseidon_erc20", asset: "USDT", token: LOCAL_USDT });
      expect(v2Text).to.equal(
        [
          "noid-swap lock approval v2",
          "chain_id=11155111",
          `contract=0x${"11".repeat(20)}`,
          "lock_kind=poseidon_erc20",
          `code_hash=0x${"22".repeat(32)}`,
          "asset=usdt",
          `token=${LOCAL_USDT.toLowerCase()}`,
          `bob_sender=0x${"33".repeat(20)}`,
          `receiver=0x${"44".repeat(20)}`,
          "amount_wei=10000000",
          `lock_word=0x${"55".repeat(32)}`,
          "t_reveal=1762007200",
          "decided_at=1762000000",
        ].join("\n") + "\n"
      );
      const hUsdt = live.approvalTermsHash({ ...base, lockKind: "poseidon_erc20", asset: "usdt", token: LOCAL_USDT });
      const hUsdc = live.approvalTermsHash({ ...base, lockKind: "poseidon_erc20", asset: "usdc", token: LOCAL_USDC });
      expect(hUsdt).to.not.equal(hUsdc);
      expect(() => live.approvalText({ ...base, lockKind: "poseidon_erc20", asset: "dai", token: LOCAL_USDT })).to.throw(/asset/);
      expect(() => live.approvalText({ ...base, lockKind: "poseidon_erc20", asset: "usdt", token: "0x1234" })).to.throw(/token/);
    });
  });

  describe("full USDT (NoReturnToken, void-return) lifecycle: reserve -> dry-run -> lock -> status -> claim -> strict ERC-20-first sweep", () => {
    it("executes the complete Bob+Alice USDT atomic swap and sweeps ERC-20 strictly before ETH", async () => {
      const bob = freshParty();
      const alice = freshParty();
      const bobPayout = freshParty();
      const alicePayout = freshParty();
      const secret = rand32();
      const lockAddr = live.localAddr(secret);
      const amountUnits = 10_000_000n; // 10 USDT
      const tReveal = (await latestTs()) + 2 * HOUR;

      const bobSwap = writeSwapFile({
        role: "bob",
        asset: "usdt",
        token: LOCAL_USDT,
        amountUnits,
        lockAddr,
        aliceAddr: alice.address,
        bobAddr: bob.address,
        payoutAddr: bobPayout.address,
        phase: "funding_final",
        intent: wrapIntent("lock_eth", {
          hashlock: lockAddr,
          receiver: alice.address.toLowerCase(),
          amount_wei: amountUnits.toString(),
          t_reveal: tReveal,
          asset: "usdt",
          token: LOCAL_USDT.toLowerCase(),
        }),
      });

      // 1. Bob reserve: initially short on both ETH and USDT
      const rBob0 = await live.reserve(provider, bob.w, { role: "bob", swap: bobSwap, gasPriceGwei: "10" });
      expect(rBob0.lockKind).to.equal("poseidon_erc20");
      expect(rBob0.amountWei).to.equal("0");
      expect(rBob0.approveGasCeiling).to.equal("100000");
      expect(rBob0.lockGasCeiling).to.equal("300000");
      expect(rBob0.refundGasCeiling).to.equal("200000");
      expect(rBob0.erc20SweepGasCeiling).to.equal("200000");
      expect(rBob0.ethSweepGasReserve).to.equal("30000");
      expect(rBob0.gasTotal).to.equal("830000");
      expect(rBob0.token).to.equal(LOCAL_USDT);
      expect(rBob0.asset).to.equal("usdt");
      expect(rBob0.tokenRequired).to.equal("10000000");
      expect(rBob0.tokenBalance).to.equal("0");
      expect(rBob0.tokenShortfall).to.equal("10000000");
      expect(rBob0.ethCovered).to.equal(false);
      expect(rBob0.tokenCovered).to.equal(false);
      expect(rBob0.covered).to.equal(false);

      // Fund Bob ETH only -> ethCovered true, tokenCovered false, covered STILL false
      await (await funder.sendTransaction({ to: bob.address, value: ethers.parseEther("0.05") })).wait();
      const rBobEthOnly = await live.reserve(provider, bob.w, { role: "bob", swap: bobSwap, gasPriceGwei: "10" });
      expect(rBobEthOnly.ethCovered).to.equal(true);
      expect(rBobEthOnly.tokenCovered).to.equal(false);
      expect(rBobEthOnly.covered).to.equal(false);

      // Verify CLI `reserve` exits with status 3 when Bob is short on tokens
      const bridge = await startLocalRpcBridge();
      try {
        const cliRes = await runCli(["reserve", "--role", "bob", "--swap", bobSwap, "--key-stdin", "--gas-price-gwei", "10"], {
          env: { ETH_RPC_URL: bridge.url },
          stdin: `${bob.privateKey}\n`,
        });
        expect(cliRes.code).to.equal(3);
        const parsed = JSON.parse(cliRes.stdout);
        expect(parsed.ethCovered).to.equal(true);
        expect(parsed.tokenCovered).to.equal(false);
        expect(parsed.covered).to.equal(false);
        expect(cliRes.stderr).to.match(/USDT/);
      } finally {
        await bridge.close();
      }

      // Mint 10 USDT to Bob -> now covered = true
      await (await usdt.mint(bob.address, amountUnits)).wait();
      const rBobOk = await live.reserve(provider, bob.w, { role: "bob", swap: bobSwap, gasPriceGwei: "10" });
      expect(rBobOk.ethCovered).to.equal(true);
      expect(rBobOk.tokenCovered).to.equal(true);
      expect(rBobOk.tokenShortfall).to.equal("0");
      expect(rBobOk.covered).to.equal(true);

      // 2. balance --token reports USDT balance & 6-dec formatting
      const balBob = await live.balance(provider, null, { address: bob.address, token: LOCAL_USDT });
      expect(balBob.token).to.equal(LOCAL_USDT);
      expect(balBob.asset).to.equal("usdt");
      expect(balBob.tokenBalance).to.equal("10000000");
      expect(balBob.tokenFormatted).to.equal("10.0");

      // 3. Bob lock --dry-run (allowance 0): must NOT fail on unapproved newLock estimateGas!
      const dryLock = await live.lock(provider, bob.w, { swap: bobSwap, dryRun: true, gasPriceGwei: "10" });
      expect(dryLock.dryRun).to.equal(true);
      expect(dryLock.sent).to.equal(false);
      expect(dryLock.lockKind).to.equal("poseidon_erc20");
      expect(dryLock.valueWei).to.equal("0");
      expect(dryLock.token).to.equal(LOCAL_USDT);
      expect(dryLock.asset).to.equal("usdt");
      expect(dryLock.tokenAmount).to.equal("10000000");
      expect(dryLock.currentAllowance).to.equal("0");
      expect(dryLock.needsApprove).to.equal(true);
      expect(dryLock.newLockGasEstimate).to.equal("300000");
      expect(BigInt(dryLock.approveGasEstimate)).to.be.gt(0n);
      expect(fs.existsSync(live.lockSentPath(bobSwap))).to.equal(false);

      // 4. Bob real lock (2-tx: approve at nonce 0 + newLock at nonce 1 on void-return NoReturnToken)
      const locked = await live.lock(provider, bob.w, {
        swap: bobSwap,
        keyStdin: true,
        gasPriceGwei: "10",
        ...approvalV2For(bobSwap),
      });
      expect(locked.lockKind).to.equal("poseidon_erc20");
      expect(locked.token).to.equal(LOCAL_USDT);
      expect(locked.asset).to.equal("usdt");
      expect(locked.approveTxHash).to.match(/^0x[0-9a-f]{64}$/i);
      expect(locked.txHash).to.match(/^0x[0-9a-f]{64}$/i);
      expect(locked.approveTxHash).to.not.equal(locked.txHash);
      expect(locked.lockId).to.equal(live.computeLockIdErc20Local(bob.address, alice.address, LOCAL_USDT, amountUnits, lockAddr, BigInt(tReveal)));
      expect(await provider.getTransactionCount(bob.address, "latest")).to.equal(2);
      expect(await usdt.balanceOf(htlcAddr)).to.equal(amountUnits);
      expect(await usdt.balanceOf(bob.address)).to.equal(0n);
      // Verify FILE.lock-sent and per-user lock record carry nonce 1 and token metadata
      const lockRec = JSON.parse(fs.readFileSync(locked.lockRecord, "utf8"));
      expect(lockRec.nonce).to.equal(1);
      expect(lockRec.token).to.equal(LOCAL_USDT);
      const userRec = JSON.parse(fs.readFileSync(locked.userLockRecord, "utf8"));
      expect(userRec.nonce).to.equal(1);
      expect(userRec.token).to.equal(LOCAL_USDT);
      expect(userRec.lock_kind).to.equal("poseidon_erc20");

      // 5. status auto-detects poseidon_erc20 from code hash (no --lock-kind flag)
      const stOpen = await live.status(provider, null, { contract: htlcAddr, lockId: locked.lockId, chainId: "31337" });
      expect(stOpen.lockKind).to.equal("poseidon_erc20");
      expect(stOpen.state).to.equal("open (claimable)");
      expect(stOpen.lock.token).to.equal(LOCAL_USDT);
      expect(stOpen.lock.asset).to.equal("usdt");
      expect(stOpen.lock.amountWei).to.equal("10000000");
      expect(stOpen.events[0].token).to.equal(LOCAL_USDT);

      // 6. Alice reserve + fund + claim
      const aliceSwapClaim = writeSwapFile({
        role: "alice",
        asset: "usdt",
        token: LOCAL_USDT,
        amountUnits,
        lockAddr,
        aliceAddr: alice.address,
        bobAddr: bob.address,
        payoutAddr: alicePayout.address,
        phase: "lock_final",
        intent: wrapIntent("reveal_eth", {
          lock_id: locked.lockId,
          t_reveal: tReveal,
          cutoff: tReveal - 1800,
          late_cutoff: tReveal - 60,
        }),
      });
      const rAlice0 = await live.reserve(provider, alice.w, { role: "alice", swap: aliceSwapClaim, gasPriceGwei: "10" });
      expect(rAlice0.lockKind).to.equal("poseidon_erc20");
      expect(rAlice0.claimGasLimit).to.equal("1200000");
      expect(rAlice0.erc20SweepGasCeiling).to.equal("200000");
      expect(rAlice0.ethSweepGasReserve).to.equal("30000");
      expect(rAlice0.gasTotal).to.equal("1430000");
      expect(rAlice0.token).to.equal(LOCAL_USDT);
      expect(rAlice0.asset).to.equal("usdt");
      expect(rAlice0.covered).to.equal(false);

      await (await funder.sendTransaction({ to: alice.address, value: ethers.parseEther("0.05") })).wait();
      const rAliceOk = await live.reserve(provider, alice.w, { role: "alice", swap: aliceSwapClaim, gasPriceGwei: "10" });
      expect(rAliceOk.covered).to.equal(true);
      expect(rAliceOk.ethCovered).to.equal(true);

      // Alice claim --dry-run (no secret)
      const dryClaim = await live.claim(provider, alice.w, { swap: aliceSwapClaim, dryRun: true, gasPriceGwei: "10" });
      expect(dryClaim.dryRun).to.equal(true);
      expect(dryClaim.gasLimit).to.equal("1200000");
      expect(dryClaim.token).to.equal(LOCAL_USDT);
      expect(dryClaim.asset).to.equal("usdt");

      // Alice real claim (REAL CLAIM 1)
      const claimed = await live.claim(provider, alice.w, { swap: aliceSwapClaim, secret, gasPriceGwei: "10" });
      expect(claimed.txHash).to.match(/^0x[0-9a-f]{64}$/i);
      expect(claimed.token).to.equal(LOCAL_USDT);
      expect(claimed.asset).to.equal("usdt");
      expect(await usdt.balanceOf(alice.address)).to.equal(amountUnits);
      expect(await usdt.balanceOf(htlcAddr)).to.equal(0n);

      const stClaimed = await live.status(provider, null, { contract: htlcAddr, lockId: locked.lockId, chainId: "31337" });
      expect(stClaimed.state).to.equal("claimed");
      expect(stClaimed.preimageMatchesHashlock).to.equal(true);

      // 7. Alice sweep (default strict ERC-20-first: Phase 1 USDT -> confirm balanceOf == 0 -> Phase 2 ETH)
      const aliceSwapDone = writeSwapFile({
        role: "alice",
        asset: "usdt",
        token: LOCAL_USDT,
        amountUnits,
        lockAddr,
        aliceAddr: alice.address,
        bobAddr: bob.address,
        payoutAddr: alicePayout.address,
        phase: "done",
      });
      const drySweep = await live.sweep(provider, alice.w, { swap: aliceSwapDone, to: alicePayout.address, dryRun: true, gasPriceGwei: "10" });
      expect(drySweep.dryRun).to.equal(true);
      expect(drySweep.tokenSweep.skipped).to.equal(false);
      expect(drySweep.tokenSweep.amount).to.equal("10000000");
      expect(drySweep.ethSweep.skipped).to.equal(false);

      const swept = await live.sweep(provider, alice.w, { swap: aliceSwapDone, to: alicePayout.address, gasPriceGwei: "10" });
      expect(swept.tokenSweep.skipped).to.equal(false);
      expect(swept.tokenSweep.amount).to.equal("10000000");
      expect(swept.tokenSweep.remainingTokenBalance).to.equal("0");
      expect(swept.ethSweep.skipped).to.equal(false);
      expect(await usdt.balanceOf(alicePayout.address)).to.equal(amountUnits);
      expect(await usdt.balanceOf(alice.address)).to.equal(0n);
      expect(await provider.getBalance(alicePayout.address)).to.equal(BigInt(swept.ethSweep.valueWei));
      // Strict ordering: ERC-20 sweep tx nonce < ETH sweep tx nonce!
      const tokenTxObj = await provider.getTransaction(swept.tokenSweep.txHash);
      const ethTxObj = await provider.getTransaction(swept.ethSweep.txHash);
      expect(tokenTxObj.nonce).to.equal(1); // claim was nonce 0
      expect(ethTxObj.nonce).to.equal(2);
    });
  });

  describe("full USDC (MockERC20, bool-return) lifecycle with explicit --token-only then ETH sweep", () => {
    it("locks and claims USDC, then sweeps via --token-only followed by native ETH sweep", async () => {
      const bob = freshParty();
      const alice = freshParty();
      const bobPayout = freshParty();
      const alicePayout = freshParty();
      const secret = rand32();
      const lockAddr = live.localAddr(secret);
      const amountUnits = 15_000_000n; // 15 USDC
      const tReveal = (await latestTs()) + 2 * HOUR;

      await (await funder.sendTransaction({ to: bob.address, value: ethers.parseEther("0.05") })).wait();
      await (await funder.sendTransaction({ to: alice.address, value: ethers.parseEther("0.05") })).wait();
      await (await usdc.mint(bob.address, amountUnits)).wait();

      const bobSwap = writeSwapFile({
        role: "bob",
        asset: "usdc",
        token: LOCAL_USDC,
        amountUnits,
        lockAddr,
        aliceAddr: alice.address,
        bobAddr: bob.address,
        payoutAddr: bobPayout.address,
        phase: "funding_final",
        intent: wrapIntent("lock_eth", {
          hashlock: lockAddr,
          receiver: alice.address.toLowerCase(),
          amount_wei: amountUnits.toString(),
          t_reveal: tReveal,
          asset: "usdc",
          token: LOCAL_USDC.toLowerCase(),
        }),
      });

      const locked = await live.lock(provider, bob.w, {
        swap: bobSwap,
        keyStdin: true,
        gasPriceGwei: "10",
        ...approvalV2For(bobSwap),
      });
      expect(locked.token).to.equal(LOCAL_USDC);
      expect(locked.asset).to.equal("usdc");
      expect(locked.approveTxHash).to.match(/^0x[0-9a-f]{64}$/i);
      expect(await usdc.balanceOf(htlcAddr)).to.equal(amountUnits);

      const aliceSwapClaim = writeSwapFile({
        role: "alice",
        asset: "usdc",
        token: LOCAL_USDC,
        amountUnits,
        lockAddr,
        aliceAddr: alice.address,
        bobAddr: bob.address,
        payoutAddr: alicePayout.address,
        phase: "lock_final",
        intent: wrapIntent("reveal_eth", {
          lock_id: locked.lockId,
          t_reveal: tReveal,
          cutoff: tReveal - 1800,
          late_cutoff: tReveal - 60,
        }),
      });
      // REAL CLAIM 2 — wrap provider to prove secret NEVER appears in any eth_call or eth_estimateGas (only in signed raw tx)
      const secretNo0x = secret.slice(2).toLowerCase();
      const claimSpyProvider = new Proxy(provider, {
        get(target, prop) {
          if (prop === "call") {
            return async (req) => {
              const serialized = JSON.stringify(req, (_k, v) => (typeof v === "bigint" ? v.toString() : v)).toLowerCase();
              expect(serialized, "secret must never be sent in eth_call").to.not.include(secretNo0x);
              return target.call(req);
            };
          }
          if (prop === "estimateGas") {
            return async (req) => {
              throw new Error("claim must NEVER call estimateGas (would leak secret): " + JSON.stringify(req));
            };
          }
          if (prop === "send") {
            return async (method, params) => {
              if (method === "eth_call" || method === "eth_estimateGas") {
                const serialized = JSON.stringify(params || []).toLowerCase();
                expect(serialized, `secret must never appear in ${method}`).to.not.include(secretNo0x);
              }
              return target.send(method, params);
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const aliceSpySigner = new ethers.Wallet(alice.privateKey, claimSpyProvider);
      const claimed = await live.claim(claimSpyProvider, aliceSpySigner, { swap: aliceSwapClaim, secret, gasPriceGwei: "10" });
      expect(claimed.token).to.equal(LOCAL_USDC);
      expect(claimed.asset).to.equal("usdc");
      expect(await usdc.balanceOf(alice.address)).to.equal(amountUnits);

      const aliceSwapDone = writeSwapFile({
        role: "alice",
        asset: "usdc",
        token: LOCAL_USDC,
        amountUnits,
        lockAddr,
        aliceAddr: alice.address,
        bobAddr: bob.address,
        payoutAddr: alicePayout.address,
        phase: "done",
      });

      // Step 1: explicit --token-only sweep (ETH stays on Alice's key!)
      const ethBeforeTokenOnly = await provider.getBalance(alice.address);
      const tokSweep = await live.sweep(provider, alice.w, {
        swap: aliceSwapDone,
        to: alicePayout.address,
        tokenOnly: true,
        gasPriceGwei: "10",
      });
      expect(tokSweep.tokenOnly).to.equal(true);
      expect(tokSweep.tokenSweep.skipped).to.equal(false);
      expect(tokSweep.tokenSweep.amount).to.equal("15000000");
      expect(tokSweep.ethSweep).to.deep.equal({ skipped: true, reason: "--token-only" });
      expect(await usdc.balanceOf(alicePayout.address)).to.equal(amountUnits);
      expect(await usdc.balanceOf(alice.address)).to.equal(0n);
      expect(await provider.getBalance(alicePayout.address)).to.equal(0n);
      expect(await provider.getBalance(alice.address)).to.be.lt(ethBeforeTokenOnly);
      expect(await provider.getBalance(alice.address)).to.be.gt(ethers.parseEther("0.01"));

      // Repeating --token-only when token balance is 0 refuses
      await expect(
        live.sweep(provider, alice.w, { swap: aliceSwapDone, to: alicePayout.address, tokenOnly: true, gasPriceGwei: "10" })
      ).to.be.rejectedWith(/nothing to sweep/);

      // Step 2: native ETH sweep (sees 0 USDC -> tokenSweep.skipped = true, sweeps remaining ETH)
      const ethSweep = await live.sweep(provider, alice.w, {
        swap: aliceSwapDone,
        to: alicePayout.address,
        gasPriceGwei: "10",
      });
      expect(ethSweep.tokenSweep.skipped).to.equal(true);
      expect(ethSweep.ethSweep.skipped).to.equal(false);
      expect(await provider.getBalance(alicePayout.address)).to.equal(BigInt(ethSweep.valueWei));
    });
  });

  describe("Bob lock crash-resume at nonce 1 and non-fresh USDT allowance reset", () => {
    it("resumes fresh-key lock at nonce 1 when allowance === amount without sending a second approve", async () => {
      const bob = freshParty();
      const alice = freshParty();
      const bobPayout = freshParty();
      const lockAddr = live.localAddr(rand32());
      const amountUnits = 5_000_000n;
      const tReveal = (await latestTs()) + 2 * HOUR;

      await (await funder.sendTransaction({ to: bob.address, value: ethers.parseEther("0.05") })).wait();
      await (await usdt.mint(bob.address, amountUnits)).wait();

      // Simulate crash right after approve(htlcAddr, amountUnits) was mined at nonce 0 (no lock-sent record written)
      await (
        await bob.w.sendTransaction({
          to: LOCAL_USDT,
          data: live.ERC20_IFACE.encodeFunctionData("approve", [htlcAddr, amountUnits]),
          gasPrice: 10n * GWEI,
        })
      ).wait();
      expect(await provider.getTransactionCount(bob.address, "latest")).to.equal(1);
      expect(await usdt.allowance(bob.address, htlcAddr)).to.equal(amountUnits);

      const bobSwap = writeSwapFile({
        role: "bob",
        asset: "usdt",
        token: LOCAL_USDT,
        amountUnits,
        lockAddr,
        aliceAddr: alice.address,
        bobAddr: bob.address,
        payoutAddr: bobPayout.address,
        phase: "funding_final",
        intent: wrapIntent("lock_eth", {
          hashlock: lockAddr,
          receiver: alice.address.toLowerCase(),
          amount_wei: amountUnits.toString(),
          t_reveal: tReveal,
        }),
      });

      // Dry-run sees exact allowance -> needsApprove = false, estimates newLock directly
      const dry = await live.lock(provider, bob.w, { swap: bobSwap, dryRun: true, gasPriceGwei: "10" });
      expect(dry.needsApprove).to.equal(false);
      expect(dry.approveGasEstimate).to.equal("0");
      expect(BigInt(dry.newLockGasEstimate)).to.be.gt(0n);

      // Real send resumes at nonce 1, skips approve, mines newLock!
      const res = await live.lock(provider, bob.w, {
        swap: bobSwap,
        keyStdin: true,
        gasPriceGwei: "10",
        ...approvalV2For(bobSwap),
      });
      expect(res.approveTxHash).to.equal(null);
      expect(res.txHash).to.match(/^0x[0-9a-f]{64}$/i);
      expect(await provider.getTransactionCount(bob.address, "latest")).to.equal(2);
      expect(await usdt.balanceOf(htlcAddr)).to.equal(amountUnits);
    });

    it("refuses fresh key if nonceLatest === 1 with 0 allowance, or if allowance > 0 && allowance !== amount", async () => {
      const bob1 = freshParty();
      const bob2 = freshParty();
      const alice = freshParty();
      const payout = freshParty();
      const amountUnits = 5_000_000n;
      const tReveal = (await latestTs()) + 2 * HOUR;

      await (await funder.sendTransaction({ to: bob1.address, value: ethers.parseEther("0.05") })).wait();
      await (await funder.sendTransaction({ to: bob2.address, value: ethers.parseEther("0.05") })).wait();
      await (await usdt.mint(bob1.address, amountUnits)).wait();
      await (await usdt.mint(bob2.address, amountUnits)).wait();

      // bob1 sent an unrelated nonce-0 tx (allowance is still 0)
      await (await bob1.w.sendTransaction({ to: funder.address, value: 1n })).wait();
      const sw1 = writeSwapFile({
        role: "bob",
        asset: "usdt",
        token: LOCAL_USDT,
        amountUnits,
        lockAddr: live.localAddr(rand32()),
        aliceAddr: alice.address,
        bobAddr: bob1.address,
        payoutAddr: payout.address,
        phase: "funding_final",
        intent: wrapIntent("lock_eth", {
          hashlock: live.localAddr(rand32()),
          receiver: alice.address.toLowerCase(),
          amount_wei: amountUnits.toString(),
          t_reveal: tReveal,
        }),
      });
      // Fix intent hashlock to match file
      const j1 = JSON.parse(fs.readFileSync(sw1, "utf8"));
      j1.pending_intent.params.hashlock = j1.public.hashlock;
      fs.writeFileSync(sw1, JSON.stringify(j1, null, 2));

      await expect(
        live.lock(provider, bob1.w, { swap: sw1, keyStdin: true, gasPriceGwei: "10", ...approvalV2For(sw1) })
      ).to.be.rejectedWith(/latest nonce 1 \(expected 0 with 0 allowance\)/);

      // bob2 has mismatched non-zero allowance (1_000_000 != 5_000_000)
      await (
        await bob2.w.sendTransaction({
          to: LOCAL_USDT,
          data: live.ERC20_IFACE.encodeFunctionData("approve", [htlcAddr, 1_000_000n]),
        })
      ).wait();
      const w2 = live.localAddr(rand32());
      const sw2 = writeSwapFile({
        role: "bob",
        asset: "usdt",
        token: LOCAL_USDT,
        amountUnits,
        lockAddr: w2,
        aliceAddr: alice.address,
        bobAddr: bob2.address,
        payoutAddr: payout.address,
        phase: "funding_final",
        intent: wrapIntent("lock_eth", {
          hashlock: w2,
          receiver: alice.address.toLowerCase(),
          amount_wei: amountUnits.toString(),
          t_reveal: tReveal,
        }),
      });
      await expect(
        live.lock(provider, bob2.w, { swap: sw2, keyStdin: true, gasPriceGwei: "10", ...approvalV2For(sw2) })
      ).to.be.rejectedWith(/unexpected allowance 1000000/);
    });

    it("on a manual non-fresh key with mismatched allowance, performs USDT-safe approve(0) -> approve(amount) -> newLock", async () => {
      const bob = freshParty();
      const alice = freshParty();
      const lockAddr = live.localAddr(rand32());
      const amountUnits = 6_000_000n;
      const tReveal = (await latestTs()) + 2 * HOUR;

      await (await funder.sendTransaction({ to: bob.address, value: ethers.parseEther("0.05") })).wait();
      await (await usdt.mint(bob.address, amountUnits)).wait();
      // Stale non-zero allowance (2 USDT != 6 USDT)
      await (
        await bob.w.sendTransaction({
          to: LOCAL_USDT,
          data: live.ERC20_IFACE.encodeFunctionData("approve", [htlcAddr, 2_000_000n]),
        })
      ).wait();

      const res = await live.lock(provider, bob.w, {
        lockKind: "poseidon_erc20",
        chainId: "31337",
        contract: htlcAddr,
        codeHash,
        token: LOCAL_USDT,
        lockAddr,
        receiver: alice.address,
        amountWei: amountUnits.toString(),
        tReveal: String(tReveal),
        gasPriceGwei: "10",
      });
      expect(res.approveResetTxHash).to.match(/^0x[0-9a-f]{64}$/i);
      expect(res.approveTxHash).to.match(/^0x[0-9a-f]{64}$/i);
      expect(res.txHash).to.match(/^0x[0-9a-f]{64}$/i);
      expect(await usdt.allowance(bob.address, htlcAddr)).to.equal(0n);
      expect(await usdt.balanceOf(bob.address)).to.equal(0n);
    });
  });

  describe("Bob refund + sweep (normal and dust-skip cases)", () => {
    it("refunds expired USDC lock and sweeps USDC first then native ETH", async () => {
      const bob = freshParty();
      const alice = freshParty();
      const bobPayout = freshParty();
      const lockAddr = live.localAddr(rand32());
      const amountUnits = 8_000_000n;
      const tReveal = (await latestTs()) + HOUR;

      await (await funder.sendTransaction({ to: bob.address, value: ethers.parseEther("0.05") })).wait();
      await (await usdc.mint(bob.address, amountUnits)).wait();

      const bobSwapLock = writeSwapFile({
        role: "bob",
        asset: "usdc",
        token: LOCAL_USDC,
        amountUnits,
        lockAddr,
        aliceAddr: alice.address,
        bobAddr: bob.address,
        payoutAddr: bobPayout.address,
        phase: "funding_final",
        intent: wrapIntent("lock_eth", {
          hashlock: lockAddr,
          receiver: alice.address.toLowerCase(),
          amount_wei: amountUnits.toString(),
          t_reveal: tReveal,
        }),
      });
      const locked = await live.lock(provider, bob.w, {
        swap: bobSwapLock,
        keyStdin: true,
        gasPriceGwei: "10",
        ...approvalV2For(bobSwapLock),
      });

      await increaseTime(HOUR + 10);

      // Swap file pinning wrong token (LOCAL_USDT vs on-chain LOCAL_USDC) must be refused by refund
      const wrongTokenRefundSwap = writeSwapFile({
        role: "bob",
        asset: "usdt",
        token: LOCAL_USDT,
        amountUnits,
        lockAddr,
        aliceAddr: alice.address,
        bobAddr: bob.address,
        payoutAddr: bobPayout.address,
        phase: "lock_final",
        intent: wrapIntent("refund_eth", { lock_id: locked.lockId }),
      });
      await expect(live.refund(provider, bob.w, { swap: wrongTokenRefundSwap, gasPriceGwei: "10" })).to.be.rejectedWith(
        /the lock's token on chain is .* but the swap file's token is/
      );

      const bobSwapRefund = writeSwapFile({
        role: "bob",
        asset: "usdc",
        token: LOCAL_USDC,
        amountUnits,
        lockAddr,
        aliceAddr: alice.address,
        bobAddr: bob.address,
        payoutAddr: bobPayout.address,
        phase: "lock_final",
        intent: wrapIntent("refund_eth", { lock_id: locked.lockId }),
      });
      const refunded = await live.refund(provider, bob.w, { swap: bobSwapRefund, gasPriceGwei: "10" });
      expect(refunded.txHash).to.match(/^0x[0-9a-f]{64}$/i);
      expect(refunded.token).to.equal(LOCAL_USDC);
      expect(refunded.asset).to.equal("usdc");
      expect(await usdc.balanceOf(bob.address)).to.equal(amountUnits);

      const bobSwapDone = writeSwapFile({
        role: "bob",
        asset: "usdc",
        token: LOCAL_USDC,
        amountUnits,
        lockAddr,
        aliceAddr: alice.address,
        bobAddr: bob.address,
        payoutAddr: bobPayout.address,
        phase: "refunded",
      });
      const swept = await live.sweep(provider, bob.w, { swap: bobSwapDone, to: bobPayout.address, gasPriceGwei: "10" });
      expect(swept.tokenSweep.skipped).to.equal(false);
      expect(swept.ethSweep.skipped).to.equal(false);
      expect(await usdc.balanceOf(bobPayout.address)).to.equal(amountUnits);
      expect(await usdc.balanceOf(bob.address)).to.equal(0n);
      expect(await provider.getBalance(bobPayout.address)).to.equal(BigInt(swept.ethSweep.valueWei));
    });

    it("handles partial-dust gracefully when remaining ETH after ERC-20 sweep cannot cover native ETH sweep fee", async () => {
      const bob = freshParty();
      const alice = freshParty();
      const bobPayout = freshParty();
      const lockAddr = live.localAddr(rand32());
      const amountUnits = 4_000_000n;
      const tReveal = (await latestTs()) + HOUR;

      await (await funder.sendTransaction({ to: bob.address, value: ethers.parseEther("0.05") })).wait();
      await (await usdt.mint(bob.address, amountUnits)).wait();

      const bobSwapLock = writeSwapFile({
        role: "bob",
        asset: "usdt",
        token: LOCAL_USDT,
        amountUnits,
        lockAddr,
        aliceAddr: alice.address,
        bobAddr: bob.address,
        payoutAddr: bobPayout.address,
        phase: "funding_final",
        intent: wrapIntent("lock_eth", {
          hashlock: lockAddr,
          receiver: alice.address.toLowerCase(),
          amount_wei: amountUnits.toString(),
          t_reveal: tReveal,
        }),
      });
      const locked = await live.lock(provider, bob.w, {
        swap: bobSwapLock,
        keyStdin: true,
        gasPriceGwei: "10",
        ...approvalV2For(bobSwapLock),
      });

      await increaseTime(HOUR + 10);
      const bobSwapRefund = writeSwapFile({
        role: "bob",
        asset: "usdt",
        token: LOCAL_USDT,
        amountUnits,
        lockAddr,
        aliceAddr: alice.address,
        bobAddr: bob.address,
        payoutAddr: bobPayout.address,
        phase: "lock_final",
        intent: wrapIntent("refund_eth", { lock_id: locked.lockId }),
      });
      await live.refund(provider, bob.w, { swap: bobSwapRefund, gasPriceGwei: "10" });

      // Drain Bob's ETH down to exactly enough for Phase 1 ERC-20 sweep at 100 gwei cap, leaving dust <= 21,000 * 100 gwei
      const capGwei = 100n;
      const capWei = capGwei * GWEI;
      const estTok = await provider.estimateGas({
        from: bob.address,
        to: LOCAL_USDT,
        data: live.ERC20_IFACE.encodeFunctionData("transfer", [bobPayout.address, amountUnits]),
      });
      const tokLimit = live.erc20SweepGasLimit(estTok);
      // Leave Bob with exactly tokLimit * capWei (enough for ERC-20 sweep at cap, but after ERC-20 sweep actual cost, remaining < 21,000 * capWei?
      // To make sure remaining after ERC-20 sweep <= 21,000 * capWei regardless of baseFee, use Hardhat's hardhat_setBalance!)
      // At cap = 100 gwei and baseFee ~1 gwei, Phase 1 spends ~50k * 2 gwei = 0.0001 ETH.
      // If Bob starts with tokLimit * capWei = ~62k * 100 gwei = 0.0062 ETH, remaining is ~0.0061 ETH > 0.0021 ETH.
      // Instead, set gasPriceGwei high enough OR set balance = tokLimit * capWei and ensure remaining <= 21k * capWei by using gasPriceGwei = 100 and balance = tokLimit * capWei?
      // Wait: Phase 1 actual fee is gasUsed * min(cap, baseFee + tip) where tip = 1 gwei. If we pass priorityFeeGwei = 100 (same as cap), actual fee = gasUsed * 100 gwei (~51k * 100 gwei),
      // so starting with tokLimit * 100 gwei (~62k * 100 gwei) leaves ~11k * 100 gwei < 21k * 100 gwei!
      const exactStartEth = tokLimit * capWei;
      await hre.network.provider.send("hardhat_setBalance", [bob.address, "0x" + exactStartEth.toString(16)]);

      const bobSwapDone = writeSwapFile({
        role: "bob",
        asset: "usdt",
        token: LOCAL_USDT,
        amountUnits,
        lockAddr,
        aliceAddr: alice.address,
        bobAddr: bob.address,
        payoutAddr: bobPayout.address,
        phase: "refunded",
      });

      const swept = await live.sweep(provider, bob.w, {
        swap: bobSwapDone,
        to: bobPayout.address,
        gasPriceGwei: String(capGwei),
        priorityFeeGwei: String(capGwei),
      });
      expect(swept.tokenSweep.skipped).to.equal(false);
      expect(swept.tokenSweep.amount).to.equal("4000000");
      expect(swept.ethSweep.skipped).to.equal(true);
      expect(swept.ethSweep.reason).to.match(/dust|does not exceed/i);
      expect(await usdt.balanceOf(bobPayout.address)).to.equal(amountUnits);
      expect(await usdt.balanceOf(bob.address)).to.equal(0n);
      expect(await provider.getBalance(bobPayout.address)).to.equal(0n);
    });
  });

  describe("security refusals: non-allowlisted token, over-cap, payout == token, approvalText v2 mismatch, insufficient gas/token", () => {
    it("refuses non-allowlisted tokens locally BEFORE touching RPCs", async () => {
      const throwingProvider = new Proxy(
        {},
        {
          get(_t, prop) {
            return () => {
              throw new Error(`RPC should NEVER be touched for non-allowlisted token (called ${String(prop)})`);
            };
          },
        }
      );
      const fakeBob = new ethers.Wallet(rand32());
      const aliceAddr = freshParty().address;
      const fakeToken = "0x1111111111111111111111111111111111111111";

      // 1. Direct lock without swap file -> rejected locally before verifyTarget
      await expect(
        live.lock(throwingProvider, fakeBob, {
          lockKind: "poseidon_erc20",
          chainId: "31337",
          contract: htlcAddr,
          codeHash,
          token: fakeToken,
          lockAddr: live.localAddr(rand32()),
          receiver: aliceAddr,
          amountWei: "1000000",
          tReveal: String(Math.floor(Date.now() / 1000) + 3600),
        })
      ).to.be.rejectedWith(/not an allowlisted ERC-20 token/);

      // 2. Swap file with non-allowlisted token -> rejected locally in readSwapFile
      const badSwap = writeSwapFile({
        role: "bob",
        asset: "usdt",
        token: fakeToken,
        amountUnits: 1_000_000n,
        lockAddr: live.localAddr(rand32()),
        aliceAddr,
        bobAddr: fakeBob.address,
        payoutAddr: freshParty().address,
        intent: wrapIntent("lock_eth", {
          hashlock: live.localAddr(rand32()),
          receiver: aliceAddr.toLowerCase(),
          amount_wei: "1000000",
          t_reveal: Math.floor(Date.now() / 1000) + 3600,
        }),
      });
      await expect(live.lock(throwingProvider, fakeBob, { swap: badSwap })).to.be.rejectedWith(/not an allowlisted ERC-20 token/);

      // 3. Swap file where asset "usdt" disagrees with LOCAL_USDC -> rejected locally
      const mismatchSwap = writeSwapFile({
        role: "bob",
        asset: "usdt",
        token: LOCAL_USDC,
        amountUnits: 1_000_000n,
        lockAddr: live.localAddr(rand32()),
        aliceAddr,
        bobAddr: fakeBob.address,
        payoutAddr: freshParty().address,
      });
      await expect(live.reserve(throwingProvider, fakeBob, { role: "bob", swap: mismatchSwap })).to.be.rejectedWith(/disagrees with asset/);

      // 4. balance --token rejects non-allowlisted token
      await expect(live.balance(provider, null, { address: fakeBob.address, token: fakeToken })).to.be.rejectedWith(/not an allowlisted ERC-20 token/);
    });

    it("enforces per-profile ERC-20 caps (> 25 USDT on sepolia/rehearsal, > 2,500 USDT on production)", async () => {
      const bob = freshParty();
      const alice = freshParty();
      const payout = freshParty();
      const lockAddr = live.localAddr(rand32());
      const tReveal = (await latestTs()) + 2 * HOUR;

      // > 25 USDT on rehearsal (25_000_001)
      const overRehearsal = writeSwapFile({
        role: "bob",
        profile: "rehearsal",
        asset: "usdt",
        token: LOCAL_USDT,
        amountUnits: 25_000_001n,
        lockAddr,
        aliceAddr: alice.address,
        bobAddr: bob.address,
        payoutAddr: payout.address,
        intent: wrapIntent("lock_eth", {
          hashlock: lockAddr,
          receiver: alice.address.toLowerCase(),
          amount_wei: "25000001",
          t_reveal: tReveal,
        }),
      });
      await expect(live.lock(provider, bob.w, { swap: overRehearsal, dryRun: true })).to.be.rejectedWith(/exceeds the rehearsal profile cap/);

      // > 25 USDC on sepolia (25_000_001)
      const sepoliaUsdc = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
      const overSepolia = writeSwapFile({
        role: "bob",
        profile: "sepolia",
        chainId: 11155111,
        asset: "usdc",
        token: sepoliaUsdc,
        amountUnits: 25_000_001n,
        lockAddr,
        aliceAddr: alice.address,
        bobAddr: bob.address,
        payoutAddr: payout.address,
        intent: wrapIntent("lock_eth", {
          hashlock: lockAddr,
          receiver: alice.address.toLowerCase(),
          amount_wei: "25000001",
          t_reveal: tReveal,
        }),
      });
      await expect(live.lock(provider, bob.w, { swap: overSepolia, dryRun: true })).to.be.rejectedWith(/exceeds the sepolia profile cap/);

      // > 2,500 USDT on production (2_500_000_001)
      const mainnetUsdt = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
      const overProd = writeSwapFile({
        role: "bob",
        profile: "production",
        chainId: 1,
        asset: "usdt",
        token: mainnetUsdt,
        amountUnits: 2_500_000_001n,
        lockAddr,
        aliceAddr: alice.address,
        bobAddr: bob.address,
        payoutAddr: payout.address,
        intent: wrapIntent("lock_eth", {
          hashlock: lockAddr,
          receiver: alice.address.toLowerCase(),
          amount_wei: "2500000001",
          t_reveal: tReveal,
        }),
      });
      await expect(
        live.lock(provider, bob.w, { swap: overProd, mainnet: true, maxFeeGwei: "20", dryRun: true })
      ).to.be.rejectedWith(/exceeds the production profile cap/);
    });

    it("refuses sweep when payout == token address", async () => {
      const bob = freshParty();
      const alice = freshParty();
      const sw = writeSwapFile({
        role: "bob",
        asset: "usdt",
        token: LOCAL_USDT,
        amountUnits: 1_000_000n,
        lockAddr: live.localAddr(rand32()),
        aliceAddr: alice.address,
        bobAddr: bob.address,
        payoutAddr: LOCAL_USDT,
        phase: "aborted",
      });
      await expect(live.sweep(provider, bob.w, { swap: sw, to: LOCAL_USDT, gasPriceGwei: "10" })).to.be.rejectedWith(
        /ERC-20 token contract address itself/
      );
    });

    it("refuses approvalText v2 mismatch (v1 hash, wrong token, or wrong asset) BEFORE sending approve", async () => {
      const bob = freshParty();
      const alice = freshParty();
      const payout = freshParty();
      const lockAddr = live.localAddr(rand32());
      const amountUnits = 5_000_000n;
      const tReveal = (await latestTs()) + 2 * HOUR;

      await (await funder.sendTransaction({ to: bob.address, value: ethers.parseEther("0.05") })).wait();
      await (await usdt.mint(bob.address, amountUnits)).wait();

      const bobSwap = writeSwapFile({
        role: "bob",
        asset: "usdt",
        token: LOCAL_USDT,
        amountUnits,
        lockAddr,
        aliceAddr: alice.address,
        bobAddr: bob.address,
        payoutAddr: payout.address,
        phase: "funding_final",
        intent: wrapIntent("lock_eth", {
          hashlock: lockAddr,
          receiver: alice.address.toLowerCase(),
          amount_wei: amountUnits.toString(),
          t_reveal: tReveal,
        }),
      });

      // Wrong token in approval v2
      await expect(
        live.lock(provider, bob.w, {
          swap: bobSwap,
          keyStdin: true,
          gasPriceGwei: "10",
          ...approvalV2For(bobSwap, { token: LOCAL_USDC }),
        })
      ).to.be.rejectedWith(/--approved-terms .* is not the hash/);

      // Wrong asset in approval v2
      await expect(
        live.lock(provider, bob.w, {
          swap: bobSwap,
          keyStdin: true,
          gasPriceGwei: "10",
          ...approvalV2For(bobSwap, { asset: "usdc" }),
        })
      ).to.be.rejectedWith(/--approved-terms .* is not the hash/);

      // v1 hash (poseidon without asset/token) rejected
      const j = JSON.parse(fs.readFileSync(bobSwap, "utf8"));
      const v1Hash = live.approvalTermsHash({
        chainId: 31337,
        contract: htlcAddr,
        lockKind: "poseidon",
        codeHash,
        bobSender: bob.address,
        receiver: alice.address,
        amountWei: amountUnits.toString(),
        lockWord: lockAddr,
        tReveal: String(tReveal),
        decidedAt: j.pending_intent.decided_at,
      });
      await expect(
        live.lock(provider, bob.w, {
          swap: bobSwap,
          keyStdin: true,
          gasPriceGwei: "10",
          approvedIntent: String(j.pending_intent.decided_at),
          approvedTerms: v1Hash,
          approvedAt: String(Math.floor(Date.now() / 1000)),
        })
      ).to.be.rejectedWith(/--approved-terms .* is not the hash/);

      // Neither approve nor newLock was sent!
      expect(await provider.getTransactionCount(bob.address, "latest")).to.equal(0);
      expect(await usdt.allowance(bob.address, htlcAddr)).to.equal(0n);
    });

    it("refuses lock BEFORE approve when tokenBalance < amount or ETH cannot cover combined approve + newLock gas", async () => {
      const bob = freshParty();
      const alice = freshParty();
      const payout = freshParty();
      const lockAddr = live.localAddr(rand32());
      const amountUnits = 5_000_000n;
      const tReveal = (await latestTs()) + 2 * HOUR;

      const bobSwap = writeSwapFile({
        role: "bob",
        asset: "usdt",
        token: LOCAL_USDT,
        amountUnits,
        lockAddr,
        aliceAddr: alice.address,
        bobAddr: bob.address,
        payoutAddr: payout.address,
        phase: "funding_final",
        intent: wrapIntent("lock_eth", {
          hashlock: lockAddr,
          receiver: alice.address.toLowerCase(),
          amount_wei: amountUnits.toString(),
          t_reveal: tReveal,
        }),
      });

      // Short on tokens (has ETH, 0 USDT)
      await (await funder.sendTransaction({ to: bob.address, value: ethers.parseEther("0.05") })).wait();
      await expect(live.lock(provider, bob.w, { swap: bobSwap, dryRun: true, gasPriceGwei: "10" })).to.be.rejectedWith(/holds 0\.0 USDT/);
      await expect(
        live.lock(provider, bob.w, { swap: bobSwap, keyStdin: true, gasPriceGwei: "10", ...approvalV2For(bobSwap) })
      ).to.be.rejectedWith(/holds 0\.0 USDT/);
      expect(await provider.getTransactionCount(bob.address, "latest")).to.equal(0);

      // Now mint tokens, but drain ETH so it covers approve (~46k) but NOT combined approve + newLock (~346k) at 100 gwei
      await (await usdt.mint(bob.address, amountUnits)).wait();
      await hre.network.provider.send("hardhat_setBalance", [bob.address, "0x" + (100_000n * 100n * GWEI).toString(16)]);
      await expect(live.lock(provider, bob.w, { swap: bobSwap, dryRun: true, gasPriceGwei: "100" })).to.be.rejectedWith(/combined gas/);
      await expect(
        live.lock(provider, bob.w, { swap: bobSwap, keyStdin: true, gasPriceGwei: "100", ...approvalV2For(bobSwap) })
      ).to.be.rejectedWith(/combined gas/);
      expect(await provider.getTransactionCount(bob.address, "latest")).to.equal(0);
      expect(await usdt.allowance(bob.address, htlcAddr)).to.equal(0n);
    });
  });

  describe("secret-free pre-reveal safety pre-flight (paused, USDC isBlacklisted, USDT isBlackListed, insufficient HTLC balance)", () => {
    it("hard-refuses first claim on paused token, USDC isBlacklisted, USDT isBlackListed (receiver or contract), or drained contract without leaking secret", async () => {
      // Fresh chain so PauseBlacklistERC20 replaces LOCAL_USDC cleanly
      await resetAndDeployAll();
      const mock = compilePauseBlacklistMock();
      await hre.network.provider.send("hardhat_setCode", [LOCAL_USDC, mock.deployedBytecode]);
      const tok = new ethers.Contract(LOCAL_USDC, mock.abi, funder);

      const bob = freshParty();
      const alice = freshParty();
      const bobPayout = freshParty();
      const alicePayout = freshParty();
      const secret = rand32();
      const lockAddr = live.localAddr(secret);
      const amountUnits = 5_000_000n;
      const tReveal = (await latestTs()) + 2 * HOUR;

      await (await funder.sendTransaction({ to: bob.address, value: ethers.parseEther("0.05") })).wait();
      await (await funder.sendTransaction({ to: alice.address, value: ethers.parseEther("0.05") })).wait();
      await (await tok.mint(bob.address, amountUnits)).wait();

      const bobSwap = writeSwapFile({
        role: "bob",
        asset: "usdc",
        token: LOCAL_USDC,
        amountUnits,
        lockAddr,
        aliceAddr: alice.address,
        bobAddr: bob.address,
        payoutAddr: bobPayout.address,
        phase: "funding_final",
        intent: wrapIntent("lock_eth", {
          hashlock: lockAddr,
          receiver: alice.address.toLowerCase(),
          amount_wei: amountUnits.toString(),
          t_reveal: tReveal,
        }),
      });
      const locked = await live.lock(provider, bob.w, {
        swap: bobSwap,
        keyStdin: true,
        gasPriceGwei: "10",
        ...approvalV2For(bobSwap),
      });

      const aliceSwap = writeSwapFile({
        role: "alice",
        asset: "usdc",
        token: LOCAL_USDC,
        amountUnits,
        lockAddr,
        aliceAddr: alice.address,
        bobAddr: bob.address,
        payoutAddr: alicePayout.address,
        phase: "lock_final",
        intent: wrapIntent("reveal_eth", {
          lock_id: locked.lockId,
          t_reveal: tReveal,
          cutoff: tReveal - 1800,
          late_cutoff: tReveal - 60,
        }),
      });

      // 1. paused() === true
      await (await tok.setPaused(true)).wait();
      await expect(live.claim(provider, alice.w, { swap: aliceSwap, dryRun: true, gasPriceGwei: "10" })).to.be.rejectedWith(/paused\(\) == true/);
      await expect(live.claim(provider, alice.w, { swap: aliceSwap, secret, gasPriceGwei: "10" })).to.be.rejectedWith(/paused\(\) == true/);
      await (await tok.setPaused(false)).wait();

      // 2. USDC isBlacklisted(receiver) === true
      await (await tok.setUsdcBlacklisted(alice.address, true)).wait();
      await expect(live.claim(provider, alice.w, { swap: aliceSwap, secret, gasPriceGwei: "10" })).to.be.rejectedWith(/isBlacklisted == true/);
      await (await tok.setUsdcBlacklisted(alice.address, false)).wait();

      // 3. USDT isBlackListed(receiver) === true (capital L!)
      await (await tok.setUsdtBlackListed(alice.address, true)).wait();
      await expect(live.claim(provider, alice.w, { swap: aliceSwap, secret, gasPriceGwei: "10" })).to.be.rejectedWith(/isBlackListed == true/);
      await (await tok.setUsdtBlackListed(alice.address, false)).wait();

      // 4. USDC isBlacklisted(contractAddr) === true
      await (await tok.setUsdcBlacklisted(htlcAddr, true)).wait();
      await expect(live.claim(provider, alice.w, { swap: aliceSwap, secret, gasPriceGwei: "10" })).to.be.rejectedWith(/HTLC contract .* is blacklisted .*\(isBlacklisted == true\)/);
      await (await tok.setUsdcBlacklisted(htlcAddr, false)).wait();

      // 5. USDT isBlackListed(contractAddr) === true (capital L!)
      await (await tok.setUsdtBlackListed(htlcAddr, true)).wait();
      await expect(live.claim(provider, alice.w, { swap: aliceSwap, secret, gasPriceGwei: "10" })).to.be.rejectedWith(/HTLC contract .* is blacklisted .*\(isBlackListed == true\)/);
      await (await tok.setUsdtBlackListed(htlcAddr, false)).wait();

      // 6. Contract token balance < lock amount
      await (await tok.drain(htlcAddr, 1n)).wait();
      await expect(live.claim(provider, alice.w, { swap: aliceSwap, secret, gasPriceGwei: "10" })).to.be.rejectedWith(/less than lock amount/);
      await (await tok.mint(htlcAddr, 1n)).wait();

      // Verify Alice NEVER broadcast a transaction or wrote a reveal sidecar during ANY of the 6 refusals!
      expect(await provider.getTransactionCount(alice.address, "latest")).to.equal(0);
      expect(await provider.getTransactionCount(alice.address, "pending")).to.equal(0);
      expect(fs.existsSync(live.revealSidecarPath(aliceSwap))).to.equal(false);

      // 7. --replace when a pending claim ALREADY carries this secret warns (tokenPreflightWarning) instead of hard-refusing on paused token
      await (await tok.setPaused(true)).wait();
      const pendingHash = rand32();
      const pendingClaimData = live.htlcInterface("poseidon_erc20").encodeFunctionData("claim", [locked.lockId, secret]);
      const replaceProvider = new Proxy(provider, {
        get(target, prop) {
          if (prop === "getTransactionCount") {
            return async (addr, tag) => {
              if (addr.toLowerCase() === alice.address.toLowerCase() && tag === "pending") return 1;
              return target.getTransactionCount(addr, tag);
            };
          }
          if (prop === "getTransaction") {
            return async (h) => {
              if (h.toLowerCase() === pendingHash.toLowerCase()) {
                return {
                  hash: pendingHash,
                  from: alice.address,
                  to: htlcAddr,
                  nonce: 0,
                  data: pendingClaimData,
                  maxFeePerGas: 10n * GWEI,
                  maxPriorityFeePerGas: 1n * GWEI,
                  blockNumber: null,
                };
              }
              return target.getTransaction(h);
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const aliceReplaceSigner = new ethers.Wallet(alice.privateKey, replaceProvider);
      const dryRep = await live.claim(replaceProvider, aliceReplaceSigner, {
        swap: aliceSwap,
        dryRun: true,
        replace: true,
        replaceTx: pendingHash,
        gasPriceGwei: "20",
      });
      expect(dryRep.dryRun).to.equal(true);
      expect(dryRep.tokenPreflightWarning).to.match(/paused\(\) == true/);
      expect(dryRep.tokenPreflightWarning).to.match(/secret is already public/);
      await (await tok.setPaused(false)).wait();
    });
  });
});
