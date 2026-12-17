"use strict";
/*
 * The shared world of the maker chaos / soak suite (ui/app/test/maker-chaos-soak.test.js). Not a test file.
 *
 * Everything here is REAL except the two things the Wave 4 suite also stands in for: the loopback Parano1d node
 * (helpers/mock-parano1d.js, real JSON-RPC over real HTTP) and the other side of each swap (the "taker bots" below drive the
 * REAL `swap-cli` / `eth/scripts/live.js` binaries exactly as the Wave 4 tests do). The Ethereum side is a real
 * `hardhat node` with the REAL HTLCPoseidonV2 and HTLCPoseidonERC20 contracts and, at the allowlisted rehearsal addresses
 * (the `rehearsal` profile pins them), the REAL test tokens (NoReturnToken = USDT-style void returns, MockERC20 = USDC-style).
 * Every network endpoint is 127.0.0.1. No wallet, key or state directory of a real installation is ever read: all keys are
 * generated in a temp dir.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cp = require("node:child_process");
const { createRequire } = require("node:module");

const HV2 = require("../../lib/board/handover-v2");
const { createCliAdapters } = require("../../lib/maker-executor");
const { noidAddress } = require("../steps-fixtures/settings");
const { MockParano1d } = require("./mock-parano1d");
const { startHardhat, newFundedKey, execAsync, LIVE_JS } = require("./hardhat-node");

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const ETH_DIR = path.join(REPO_ROOT, "eth");
const SWAP_CLI_BIN =
  process.env.SWAP_CLI_BIN ||
  path.join(
    process.env.CARGO_TARGET_DIR || path.join(REPO_ROOT, "swap-cli/target"),
    "debug",
    process.platform === "win32" ? "swap-cli.exe" : "swap-cli",
  );
const ETH_LIVE_SCRIPT = LIVE_JS;
const TEST_PASS = "chaos-soak-passphrase-00";
const START_HEIGHT = 300_000;
const BASE_TIP = 300_100;

// The allowlisted rehearsal-profile token addresses (eth/scripts/live.js ALLOWED_ERC20_TOKENS["31337"]; Hardhat account #0's first two CREATEs).
const LOCAL_USDT = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const LOCAL_USDC = "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512";
const TOKEN_ADDR = { USDT: LOCAL_USDT, USDC: LOCAL_USDC };

const ETH_AMOUNT_WEI = 500_000_000_000_000n; // 0.0005 ETH per ETH swap
const ERC20_UNITS = 5_000_000n; // 5 USDT / 5 USDC (6 decimals) per token swap
const NOID_FILL = 5_000_000n; // micro-NOID per swap (5 NOID)
const NOID_FILL_STR = NOID_FILL.toString();

const requireEth = createRequire(path.join(ETH_DIR, "package.json"));
const { ethers } = requireEth("ethers");
const ERC20_IFACE = new ethers.Interface([
  "function mint(address to, uint256 v)",
  "function balanceOf(address a) view returns (uint256)",
]);

const makeTempDir = (prefix = "no1d-chaos-") => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const rmrf = (d) => {
  try {
    fs.rmSync(d, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));

const CHILD_ENV = () => ({ PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR });

function runChecked(bin, args, env = {}) {
  const res = cp.spawnSync(bin, args, { encoding: "utf8", timeout: 300_000, env: { ...CHILD_ENV(), ...env } });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`${path.basename(bin)} ${args.slice(0, 3).join(" ")} exited ${res.status}: ${res.stderr || res.stdout}`);
  return { stdout: res.stdout || "", stderr: res.stderr || "" };
}

/** Async (the in-process mock node must keep serving while the real binary runs). */
function runCheckedAsync(bin, args, env = {}) {
  return new Promise((resolve, reject) => {
    cp.execFile(bin, args, { encoding: "utf8", timeout: 300_000, maxBuffer: 8 * 1024 * 1024, env: { ...CHILD_ENV(), ...env } }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`${path.basename(bin)} ${args.slice(0, 3).join(" ")} failed: ${stderr || stdout || err.message}`));
      resolve({ stdout: stdout || "", stderr: stderr || "" });
    });
  });
}

const successorLog = (vaultPath) => {
  const p = `${vaultPath}.successors.jsonl`;
  if (!fs.existsSync(p)) return [];
  return fs
    .readFileSync(p, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
};

// ------------------------------------------------------------------ the world

/**
 * One chaos world: a mock Parano1d node, a Hardhat chain with both HTLC contracts and both tokens, one maker Ethereum key (the executor's
 * `ethKeyFile`: it receives on sell-noid swaps and locks on buy-noid swaps) and one mm-vault shard of 50 NOID.
 */
async function createWorld({ tag = "chaos", withHardhat = true, vaultBalance = 50_000_000, mockOpts = {} } = {}) {
  const dir = makeTempDir(`no1d-${tag}-`);
  const mock = new MockParano1d({ tip: BASE_TIP, ...mockOpts });
  mock.perRecipientHints = true;
  await mock.start();
  const world = { dir, mock, hh: null, contracts: null, keys: {}, addrs: {}, vault: null, vaultBalance, takers: [] };
  world.mintTokens = (to, units) => mintTokens(world, to, units);
  world.tokenBalance = (asset, who) => tokenBalance(world, asset, who);
  world.ethBalance = async (who) => BigInt(await world.hh.rpc("eth_getBalance", [who, "latest"]));
  world.newTaker = (i) => newTaker(world, i);
  world.makerAdapterOptions = (extra = {}) => adapterOptions(world, { ethKeyFile: world.keys.maker, vaultPath: world.vault.vaultPath, spendingWallet: world.vault.spendWallet, ...extra });
  world.makerAdapters = (extra = {}) => createCliAdapters(world.makerAdapterOptions(extra));
  world.stop = async () => {
    if (world.hh) await world.hh.stop();
    await mock.stop();
    rmrf(dir);
  };
  if (withHardhat) {
    const hh = await startHardhat();
    world.hh = hh;
    // The allowlisted rehearsal tokens: runtime code planted at the pinned addresses (Hardhat account #0's CREATE addresses).
    for (const [name, art] of [
      ["USDT", "NoReturnToken.sol/NoReturnToken.json"],
      ["USDC", "MockERC20.sol/MockERC20.json"],
    ]) {
      const artifact = readJson(path.join(ETH_DIR, "artifacts/contracts/test", art));
      await hh.rpc("hardhat_setCode", [TOKEN_ADDR[name], artifact.deployedBytecode]);
    }
    const deployerKey = path.join(dir, "deployer.eth.key");
    await newFundedKey(hh, deployerKey);
    const deploy = async (kind) => {
      const out = await execAsync(process.execPath, [LIVE_JS, "deploy", "--contract-kind", kind, "--key-file", deployerKey], { env: { ETH_RPC_URL: hh.url } });
      return JSON.parse(out.stdout.slice(out.stdout.indexOf("{"))).contract;
    };
    world.contracts = { eth: await deploy("poseidon"), erc20: await deploy("poseidon_erc20") };
    world.keys.maker = path.join(dir, "maker.eth.key");
    world.addrs.makerEth = await newFundedKey(hh, world.keys.maker);
    await world.mintTokens(world.addrs.makerEth, 100_000_000n); // 100 USDT + 100 USDC for the maker's buy-noid locks
  }
  world.vault = makeVaultWorld(dir, mock, { balance: vaultBalance });
  world.makerNoid = noidAddress(0x66);
  return world;
}

async function mintTokens(world, to, units) {
  if (units === 0n) return;
  const [acct0] = await world.hh.rpc("eth_accounts", []);
  for (const t of [LOCAL_USDT, LOCAL_USDC]) {
    const hash = await world.hh.rpc("eth_sendTransaction", [{ from: acct0, to: t, data: ERC20_IFACE.encodeFunctionData("mint", [to, units]) }]);
    const rcpt = await world.hh.rpc("eth_getTransactionReceipt", [hash]);
    if (rcpt.status !== "0x1") throw new Error("token mint reverted");
  }
}

async function tokenBalance(world, asset, who) {
  const data = ERC20_IFACE.encodeFunctionData("balanceOf", [who]);
  const out = await world.hh.rpc("eth_call", [{ to: TOKEN_ADDR[asset], data }, "latest"]);
  return BigInt(out);
}

/** A real wallet, a real vault shard, and the mock chain holding its coin (the Wave 4 `makeVaultWorld`). */
function makeVaultWorld(dir, mock, { name = "shard", balance = 50_000_000, slot = 42, creationId = 7001 } = {}) {
  const spendWallet = path.join(dir, `${name}.spend.wallet.json`);
  const recoveryWallet = path.join(dir, `${name}.recovery.wallet.json`);
  const recoveryNoid = JSON.parse(runChecked(SWAP_CLI_BIN, ["wallet", "new", "--out", recoveryWallet, "--passphrase-env", "SWAP_PASSPHRASE"], { SWAP_PASSPHRASE: TEST_PASS }).stdout).address;
  runChecked(SWAP_CLI_BIN, ["wallet", "new", "--out", spendWallet, "--passphrase-env", "SWAP_PASSPHRASE"], { SWAP_PASSPHRASE: TEST_PASS });
  const vaultPath = path.join(dir, `${name}.mm-vault.json`);
  runChecked(
    SWAP_CLI_BIN,
    [
      "mm-vault", "create", "--out", vaultPath, "--vault-id", `chaos-${name}`, "--spending-wallet", spendWallet,
      "--recovery-key", recoveryNoid, "--start-height", String(START_HEIGHT), "--period-blocks", "1000",
      "--budget-micronoid", "30000000", "--max-payout-micronoid", "15000000", "--max-fee-micronoid", "50000",
      "--min-retained-micronoid", "1000000", "--recover-at", String(START_HEIGHT + 5000), "--json",
    ],
    { SWAP_PASSPHRASE: TEST_PASS },
  );
  const doc = readJson(vaultPath);
  mock.registerVault(vaultPath);
  mock.setSlot(doc.current_opening_hex, doc.current_root_address, slot, balance, creationId);
  return { vaultPath, spendWallet, recoveryNoid, doc, initialBalance: balance };
}

function adapterOptions(world, extra = {}) {
  return {
    live: true,
    swapCliBin: SWAP_CLI_BIN,
    ethLiveScript: ETH_LIVE_SCRIPT,
    noidRpc: world.mock.url,
    singleNodeOk: true,
    allowPlainHttp: true,
    transport: "tcp",
    hCreate: BASE_TIP,
    ethRpc: world.hh ? world.hh.url : undefined,
    ethMarginS: 300,
    ethGasPriceGwei: "2",
    env: { SWAP_PASSPHRASE: TEST_PASS },
    timeouts: { read: 120_000, prove: 600_000, broadcast: 120_000 },
    ...extra,
  };
}

const adaptersFor = (world, extra = {}) => createCliAdapters(adapterOptions(world, extra));

/** A taker: a fresh funded Ethereum key (ETH + both tokens), its own NOID address, and real adapters on that key. */
async function newTaker(world, i) {
  const keyFile = path.join(world.dir, `taker${i}.eth.key`);
  const addr = await newFundedKey(world.hh, keyFile);
  await world.mintTokens(addr, 100_000_000n);
  const noid = noidAddress(0x90 + (i % 0x60));
  const taker = { i, keyFile, addr, noid, adapters: adaptersFor(world, { ethKeyFile: keyFile, vaultPath: undefined }) };
  world.takers.push(taker);
  return taker;
}

// ------------------------------------------------------------------ swap files (the `rehearsal` profile, chain 31337)

/** `swap-cli new-alice` on the rehearsal profile for ETH or an allowlisted ERC-20; returns the parsed bundle too. */
async function newAlice(world, tag, { aliceNoid, bobNoid, aliceEth, bobEth, asset, hCreate }) {
  const swapFile = path.join(world.dir, `${tag}.swap.json`);
  const bundleFile = path.join(world.dir, `${tag}.bundle.json`);
  const erc20 = asset !== "ETH";
  const contract = erc20 ? world.contracts.erc20 : world.contracts.eth;
  const args = [
    "new-alice", "--out", swapFile, "--alice", aliceNoid, "--bob", bobNoid, "--amount", NOID_FILL_STR, "--fee-estimate", "10000",
    "--h-create", String(hCreate), "--eth-contract", contract, "--eth-chain-id", "31337", "--eth-receiver", aliceEth,
    "--eth-sender", bobEth, "--profile", "rehearsal", "--contract-version", "2", "--passphrase-env", "SWAP_PASSPHRASE",
    "--eth-lock-kind", "poseidon", "--variant", "raw",
  ];
  if (erc20) args.push("--eth-asset", asset.toLowerCase(), "--eth-amount-units", ERC20_UNITS.toString());
  else args.push("--eth-amount-wei", ETH_AMOUNT_WEI.toString());
  const out = await runCheckedAsync(SWAP_CLI_BIN, args, { SWAP_PASSPHRASE: TEST_PASS });
  fs.writeFileSync(bundleFile, out.stdout.trim() + "\n", { mode: 0o600 });
  const bundle = JSON.parse(out.stdout);
  return { swap_file: swapFile, bundle_file: bundleFile, bundle_text: out.stdout.trim(), hashlock: bundle.hashlock, contract_root: bundle.contract_root, bundle };
}

async function newBob(world, tag, bundleFile, { bobNoid, bobEth, asset }) {
  const swapFile = path.join(world.dir, `${tag}.bob.swap.json`);
  const erc20 = asset !== "ETH";
  const contract = erc20 ? world.contracts.erc20 : world.contracts.eth;
  const args = [
    "new-bob", "--bundle", bundleFile, "--out", swapFile, "--bob", bobNoid, "--amount", NOID_FILL_STR, "--eth-chain-id", "31337",
    "--eth-contract", contract, "--eth-sender", bobEth, "--profile", "rehearsal", "--contract-version", "2",
    "--eth-lock-kind", "poseidon", "--variant", "raw",
    // another party: its own T9 hashlock registry (the parties share one temp dir in this test)
    "--registry", path.join(world.dir, `${tag}.bob-hashlocks.txt`),
  ];
  if (erc20) args.push("--eth-asset", asset.toLowerCase(), "--eth-amount-units", ERC20_UNITS.toString());
  else args.push("--eth-amount-wei", ETH_AMOUNT_WEI.toString());
  await runCheckedAsync(SWAP_CLI_BIN, args, { SWAP_PASSPHRASE: TEST_PASS });
  return swapFile;
}

const quoteUnitsFor = (asset) => (asset === "ETH" ? ETH_AMOUNT_WEI : ERC20_UNITS).toString();

/**
 * One swap of the maker, fully created: the swap files of BOTH parties, the mock chain primed, and the executor's active-swap record.
 *   side "sell": the maker is Alice (funds NOID from the vault, receives ETH/ERC-20); the taker is Bob (locks the counter asset).
 *   side "buy" : the maker is Bob (locks ETH/ERC-20 from `world.keys.maker`, claims the NOID); the taker is Alice (funded NOID, reveals).
 */
async function createSwap(world, { index, side, asset, swapId = null, hCreate = world.mock.tip }) {
  const taker = await world.newTaker(index);
  const tag = `s${index}-${side}-${asset.toLowerCase()}`;
  const sid = swapId || HV2.newSwapId();
  const now = Math.floor(Date.now() / 1000);
  const base = {
    swap_id: sid,
    order_d: "12345678".repeat(4),
    quote_id: `eth-${asset.toLowerCase()}-${side}-t0-${sid.slice(0, 12)}`,
    chain: "eth",
    network: "rehearsal",
    asset,
    fill_noid_micro: NOID_FILL_STR,
    locked_quote_units: quoteUnitsFor(asset),
    taker_pubkey: "aa".repeat(32),
    terminal_phase: null,
    handover_snapshot: null,
    order_snapshot: null,
    session_dir: world.dir,
    swap_file_ready: true,
    funding_intent_recorded: false,
    funded_txid: null,
    funding_quarantined: false,
    funding_pending_reconciliation: false,
    counter_lock_recorded: false,
    counter_lock_txid: null,
    board_stopped: false,
    board_released: false,
    unstarted_spends_revoked: false,
    created_at: now,
    updated_at: now,
    pre_restart: false,
  };
  if (side === "sell") {
    const prep = await newAlice(world, tag, {
      aliceNoid: world.vault.recoveryNoid, bobNoid: taker.noid, aliceEth: world.addrs.makerEth, bobEth: taker.addr, asset, hCreate,
    });
    world.mock.registerHtlc(prep.bundle);
    const bobSwapFile = await newBob(world, tag, prep.bundle_file, { bobNoid: taker.noid, bobEth: taker.addr, asset });
    return {
      index, side, asset, taker, tag, sid, prep, bobSwapFile,
      exec: { ...base, side: "sell-noid", role: "alice", phase: "checked", swap_file: prep.swap_file, bundle_file: prep.bundle_file, vault_path: world.vault.vaultPath, hashlock: prep.hashlock, contract_root: prep.contract_root },
      bobSwap: { swap_id: sid, chain: "eth", network: "rehearsal", asset, role: "bob", swap_file: bobSwapFile, swap_file_ready: true },
    };
  }
  const takerNoid = noidAddress(0x40 + (index % 0x20));
  const prep = await newAlice(world, tag, { aliceNoid: takerNoid, bobNoid: world.makerNoid, aliceEth: taker.addr, bobEth: world.addrs.makerEth, asset, hCreate });
  const makerSwapFile = await newBob(world, tag, prep.bundle_file, { bobNoid: world.makerNoid, bobEth: world.addrs.makerEth, asset });
  world.mock.registerHtlc(prep.bundle);
  // the taker (Alice) funded her NOID HTLC: the mock chain simply holds that funded instance
  world.mock.addSlot(prep.bundle.opening_hex, prep.bundle.contract_root, 710 + index, Number(NOID_FILL), 9100 + index, prep.bundle.claim_authority);
  return {
    index, side, asset, taker, tag, sid, prep, makerSwapFile,
    exec: { ...base, side: "buy-noid", role: "bob", phase: "created", swap_file: makerSwapFile, bundle_file: prep.bundle_file, vault_path: null, hashlock: prep.hashlock, contract_root: prep.contract_root },
    aliceSwap: { swap_id: sid, chain: "eth", network: "rehearsal", asset, role: "alice", swap_file: prep.swap_file, swap_file_ready: true },
  };
}

function seedSwap(exec, swap) {
  exec.state.activeSwaps[swap.sid] = { ...swap.exec };
}

// ------------------------------------------------------------------ the other side of each swap ("taker bots") + the miner

/** Advances the mock chain: includes the vault's pending transaction and moves the tip. One `mine()` per round. */
class Miner {
  constructor(world, { step = 6 } = {}) {
    this.world = world;
    this.step = step;
    this.included = new Set();
  }

  mine() {
    const { mock, vault } = this.world;
    let v;
    try {
      v = readJson(vault.vaultPath);
    } catch {
      v = null; // mid-rename
    }
    if (v && v.pending_tx && !this.included.has(v.pending_tx.txid) && mock.submitted.includes(v.pending_tx.intent_hex)) {
      mock.includeVaultTx(vault.vaultPath, mock.tip + 1);
      this.included.add(v.pending_tx.txid);
    }
    mock.tip += this.step;
  }
}

/** The taker of a SELL-noid swap (Bob): sees the final NOID funding, then locks ETH / the ERC-20 for real. */
class SellTakerBot {
  constructor(world, swap) {
    this.world = world;
    this.swap = swap;
    this.lock = null;
    this.log = [];
  }

  get done() {
    return this.lock !== null;
  }

  async step() {
    if (this.lock) return;
    const { adapters } = this.swap.taker;
    const t = await adapters.tickSwap(this.swap.bobSwap, undefined, { live: true });
    this.log.push(`${t.action && (t.action.action || t.action.kind)}:${t.phase_after || t.phase}`);
    if (t.action && (t.action.action === "lock_eth" || t.action.kind === "lock_eth")) {
      const approval = await adapters.prepareLockApproval(this.swap.bobSwap, t);
      this.lock = await adapters.lockCounter(this.swap.bobSwap, { ...t, ...approval });
    }
  }
}

/**
 * The taker of a BUY-noid swap (Alice): sees her own funded NOID, waits for the maker's lock, reveals for real, and then (one buy swap at
 * a time, `gate`) prepares the maker's NOID claim on the mock node: the txid of a plain spend is body-derived, so the bot learns it
 * from the maker's own dry-run claim plan and registers it with the node, exactly as the Wave 4 buy-noid test does.
 */
class BuyTakerBot {
  constructor(world, swap, gate, makerDry) {
    this.world = world;
    this.swap = swap;
    this.gate = gate;
    this.makerDry = makerDry;
    this.stage = "see"; // see -> reveal -> claim -> done
    this.revealed = null;
    this.plan = null;
    this.hasGate = false;
    this.log = [];
  }

  get done() {
    return this.stage === "done";
  }

  /** The txid of a plain spend is body-derived: the maker's own dry-run claim plan names it, and the node is told (one claim at a time, `gate`). */
  async prepareClaim() {
    const { mock } = this.world;
    const before = mock.hintSnapshot();
    try {
      const dry = await this.makerDry.claimNoid({ swap_id: this.swap.sid, chain: "eth", network: "rehearsal", asset: this.swap.asset, role: "bob", swap_file: this.swap.makerSwapFile, swap_file_ready: true, reveal_tx_hash: null });
      if (dry && dry.plan && dry.plan.txid) this.plan = dry.plan;
    } catch {
      /* the engine does not offer claim_noid yet */
    }
    if (this.plan) {
      mock.plainTxid = this.plan.txid;
    }
    // the real submit must see the slot hints the dry run saw (only this recipient's cursor moved: claims are serial)
    mock.rewindHintsSince(before);
  }

  async step(exec) {
    const { mock } = this.world;
    const { adapters } = this.swap.taker;
    const sw = exec.state.activeSwaps[this.swap.sid];
    if (this.stage === "see" || this.stage === "reveal") {
      if (this.stage === "reveal" && !this.hasGate) {
        // reveal only while no other buy swap is between its reveal and its claim: one plain-spend txid is registered at a time
        if (this.gate.holder !== null && this.gate.holder !== this.swap.sid) return;
        this.gate.holder = this.swap.sid;
        this.hasGate = true;
      }
      const t = await adapters.tickSwap(this.swap.aliceSwap, undefined, { live: true });
      this.log.push(`${t.action && (t.action.action || t.action.kind)}:${t.phase_after || t.phase}`);
      if (this.stage === "see") this.stage = "reveal";
      // the reveal is either decided by this very tick, or was decided by an earlier tick of hers that had not yet got the gate (a HELD intent)
      const revealNow = (t.action && (t.action.action === "reveal_eth" || t.action.kind === "reveal_eth")) || (t.intent && t.intent.status === "held" && t.intent.intent && t.intent.intent.action === "reveal_eth");
      if (this.hasGate && revealNow) {
        this.revealed = await adapters.revealCounter(this.swap.aliceSwap, t, undefined, { live: true });
        this.stage = "claim";
        // learn the maker's claim txid NOW, before the executor's next tick can submit the claim (the node must know it by then)
        for (let i = 0; i < 6 && !this.plan; i++) {
          await this.prepareClaim();
          if (!this.plan) await sleep(1000);
        }
      }
      return;
    }
    if (this.stage === "claim") {
      if (!this.plan) await this.prepareClaim();
      if (this.plan && mock.mempool.has(this.plan.txid)) {
        mock.confirmTx(this.plan.txid, mock.tip + 1);
        mock.tip += 1;
        mock.clearSlots(this.swap.prep.bundle.opening_hex);
        mock.plainTxid = null;
        this.gate.holder = null;
        this.hasGate = false;
        this.stage = "settling";
      }
      return;
    }
    if (this.stage === "settling") {
      if (sw && sw.terminal_phase !== null) this.stage = "done";
    }
  }
}

// ------------------------------------------------------------------ executor + quote producer

const LIMITS = {
  maxSwapNoidMicro: "10000000",
  maxHourlyNoidOutflowMicro: "200000000",
  maxDailyNoidOutflowMicro: "400000000",
  maxConcurrentSwaps: 16,
  maxConsecutiveErrors: 5,
};

/** The options of a live MakerExecutor over this world (JSON-safe: the crash driver builds the same executor in a child process). */
function executorOptions(world, stateDir, extra = {}) {
  return {
    live: true,
    stateDir,
    powBits: 0,
    vaultPath: world.vault.vaultPath,
    limits: LIMITS,
    addresses: { makerNoid: world.makerNoid, quoteAddresses: { eth: world.addrs.makerEth } },
    intentRedispatchGraceS: 1,
    fundingRefusalRetryBaseS: 1,
    ...extra,
  };
}

/**
 * The quote producer stand-in: atomically rewrites the quotes file the executor reads (`quotesFile`), in the exact snapshot schema of
 * `swap-cli maker run --quotes-out` (live, not simulated, fresh `generated_at`, a non-crossing bid/ask pair per asset). The real
 * `swap-cli maker run` refuses `--quotes-out` for the eth-rehearsal chain (Hardhat is not on the public order book), so the snapshot is
 * written here; the executor side that consumes it (parse, stale/halt checks, publish/withdraw, recovery gating) is the real one.
 */
class QuoteProducer {
  constructor(file) {
    this.file = file;
    this.generation = 0;
  }

  snapshot(now, { halted = false } = {}) {
    this.generation += 1;
    const quotes = [];
    for (const [asset, ask, bid] of [
      ["ETH", ETH_AMOUNT_WEI, ETH_AMOUNT_WEI - 100_000_000_000_000n],
      ["USDT", ERC20_UNITS, ERC20_UNITS - 1_000_000n],
      ["USDC", ERC20_UNITS, ERC20_UNITS - 1_000_000n],
    ]) {
      const a = asset.toLowerCase();
      quotes.push({ quote_id: `eth-${a}-sell-t0-g${this.generation}`, side: "sell-noid", chain: "eth", network: "sepolia", asset, noid_micro: NOID_FILL_STR, quote_units: ask.toString(), tier_index: 0, tier_usd_cents: 500, eff_price_e8: 5_000_000, expires_at: now + 3600 });
      quotes.push({ quote_id: `eth-${a}-buy-t0-g${this.generation}`, side: "buy-noid", chain: "eth", network: "sepolia", asset, noid_micro: NOID_FILL_STR, quote_units: bid.toString(), tier_index: 0, tier_usd_cents: 500, eff_price_e8: 4_000_000, expires_at: now + 3600 });
    }
    return { version: 1, mode: "live", simulated: false, generated_at: now, halted, halt_reasons: halted ? ["producer test halt"] : [], quotes, withdraw_quote_ids: [] };
  }

  write(now = Math.floor(Date.now() / 1000), opts = {}) {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.snapshot(now, opts)) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

/**
 * Admits swaps into a running executor the way the board does: a take is accepted only while the shard can fund it. A BUY-noid swap
 * (the maker locks ETH/ERC-20) is admitted every `everyRounds` rounds; a SELL-noid swap (funded from the single mm-vault shard) only
 * while the shard is idle and every earlier sell has already funded: a second sell admitted behind a busy shard is deferred by the
 * executor and then has to wait out swap-cli's `min_cancel_age_s` (120 s on the rehearsal profile) before its held intent can be
 * re-decided, which is the board's accept-time gate doing its job, not something a soak should wait for.
 */
function makeScheduler(world, exec, specs, { everyRounds = 2 } = {}) {
  const admitted = [];
  let next = 0;
  let lastRound = -Infinity;
  const shardFree = () => {
    let v;
    try {
      v = readJson(world.vault.vaultPath);
    } catch {
      return false; // mid-rename
    }
    if (v.pending_tx) return false;
    return admitted.filter((x) => x.side === "sell").every((x) => exec.state.activeSwaps[x.sid] && exec.state.activeSwaps[x.sid].funded_txid);
  };
  return {
    admitted,
    remaining: () => specs.length - next,
    async admit(round) {
      if (next >= specs.length || round - lastRound < everyRounds) return [];
      const spec = specs[next];
      if (spec.side === "sell" && !shardFree()) return [];
      const swap = await createSwap(world, { index: next, side: spec.side, asset: spec.asset });
      seedSwap(exec, swap);
      admitted.push(swap);
      next += 1;
      lastRound = round;
      return [swap];
    },
  };
}

/**
 * Drives swaps to a terminal phase. Per round: the scheduler may admit a swap, the quote producer writes a fresh snapshot and the
 * executor polls it, the executor ticks every active swap, each taker bot plays its side, and the miner includes the vault transaction
 * and moves the tip. Returns the per-round log; never throws for a swap-level failure (the caller asserts on the end state).
 */
async function driveSwaps(world, exec, { swaps = [], scheduler = null, maxRounds = 120, producer = null, onRound = null, miner = null, gate = null, makerDry = null, deadlineMs = Infinity, stopOnTickError = false, bots: injectedBots = null } = {}) {
  const theMiner = miner || new Miner(world);
  const theGate = gate || { holder: null };
  const dry = makerDry || world.makerAdapters({ live: false, vaultPath: undefined, spendingWallet: undefined });
  const all = [...swaps];
  const bots = injectedBots ? [...injectedBots] : [];
  const botFor = (sw) => (sw.side === "sell" ? new SellTakerBot(world, sw) : new BuyTakerBot(world, sw, theGate, dry));
  if (!injectedBots) for (const sw of all) bots.push(botFor(sw));
  const rounds = [];
  const terminal = () =>
    (scheduler ? scheduler.remaining() === 0 : true) && all.every((sw) => exec.state.activeSwaps[sw.sid] && exec.state.activeSwaps[sw.sid].terminal_phase !== null);
  const started = Date.now();
  for (let r = 0; r < maxRounds && !terminal() && Date.now() - started < deadlineMs; r++) {
    const rec = { r, tip: world.mock.tip, admitted: [], quotes: null, ticks: null, bots: [], botErrors: [] };
    if (scheduler) {
      for (const sw of await scheduler.admit(r)) {
        all.push(sw);
        if (!injectedBots) bots.push(botFor(sw));
        rec.admitted.push(sw.tag);
      }
    }
    if (producer) {
      producer.write();
      const pq = await exec.pollQuotes();
      rec.quotes = { ok: pq.ok, published: (pq.published || []).length, code: pq.code || null };
    }
    let t;
    try {
      t = await exec.tickActiveSwaps();
    } catch (e) {
      if (!stopOnTickError) throw e;
      rec.tickError = String(e && e.message);
      rounds.push(rec);
      return { rounds, terminal: false, died: true, swaps: all, bots };
    }
    rec.errors = t.errors;
    rec.ticks = t.results.map((x) => `${x.swap_id.slice(0, 6)}:${x.dispatched || x.skipped || x.error || x.terminal_phase || "-"}`);
    for (const bot of bots) {
      if (bot.done) continue;
      try {
        await bot.step(exec);
        if (bot.log && bot.log.length) rec.bots.push(`${bot.swap.tag}> ${bot.stage || ""} ${bot.log[bot.log.length - 1]}`);
      } catch (e) {
        rec.botErrors.push(`${bot.swap.tag}: ${String(e && e.message).slice(0, 300)}`);
      }
    }
    theMiner.mine();
    rounds.push(rec);
    if (onRound) await onRound(rec, r);
    if (process.env.CHAOS_DEBUG) console.error(JSON.stringify(rec));
  }
  return { rounds, terminal: terminal(), swaps: all, bots };
}

// ------------------------------------------------------------------ a maker in its own process (killable)

const CHILD_SCRIPT = path.join(__dirname, "chaos-executor-child.js");

/**
 * A real MakerExecutor in a child process (helpers/chaos-executor-child.js), the leader of its own process group so that `kill()` takes
 * the executor AND whatever `swap-cli` / `live.js` it is running down at once: SIGKILL, nothing flushed, no lock released.
 */
class ChaosExecutor {
  constructor(world, { name, stateDir, execExtra = {}, adapterExtra = {}, crashAfter = null }) {
    this.world = world;
    this.name = name;
    this.stateDir = stateDir;
    this.cfgFile = path.join(world.dir, `${name}.chaos-child.json`);
    fs.writeFileSync(this.cfgFile, JSON.stringify({ execOpts: executorOptions(world, stateDir, execExtra), adapterOpts: world.makerAdapterOptions(adapterExtra), crashAfter }), { mode: 0o600 });
    this.child = null;
    this.pending = new Map();
    this.nextId = 1;
    this.stderr = "";
    this.alerts = [];
    this.exit = null; // { code, signal }
  }

  async spawn() {
    this.child = cp.spawn(process.execPath, [CHILD_SCRIPT, this.cfgFile], { detached: true, stdio: ["ignore", "ignore", "pipe", "ipc"], env: CHILD_ENV() });
    this.child.stderr.on("data", (d) => (this.stderr = (this.stderr + d).slice(-4000)));
    this.exitP = new Promise((resolve) =>
      this.child.once("exit", (code, signal) => {
        this.exit = { code, signal };
        for (const [, p] of this.pending) p.reject(new Error(`maker process ended (code ${code}, signal ${signal})`));
        this.pending.clear();
        resolve(this.exit);
      }),
    );
    await new Promise((resolve, reject) => {
      const onMsg = (m) => {
        if (m && m.event === "ready") {
          this.child.off("message", onMsg);
          resolve();
        }
      };
      this.child.on("message", onMsg);
      this.exitP.then(() => reject(new Error(`maker process died at start: ${this.stderr}`)));
    });
    this.child.on("message", (m) => {
      if (m && m.event === "alert") this.alerts.push(m.alert);
      else if (m && m.id !== undefined && this.pending.has(m.id)) {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.ok) p.resolve(m.result);
        else p.reject(Object.assign(new Error(m.error.message), { code: m.error.code }));
      }
    });
    return this;
  }

  call(cmd, extra = {}) {
    if (this.exit) return Promise.reject(new Error(`maker process already ended (signal ${this.exit.signal})`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.send({ id, cmd, ...extra });
    });
  }

  /** SIGKILL the whole process group; resolves once the leader is reaped. */
  async kill() {
    if (!this.exit) {
      try {
        process.kill(-this.child.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
    return this.exitP;
  }

  async waitExit(timeoutMs = 120_000) {
    const t = new Promise((_, rej) => setTimeout(() => rej(new Error("maker process did not end in time")), timeoutMs));
    return Promise.race([this.exitP, t]);
  }
}

/** A `driveSwaps`-compatible view of a ChaosExecutor: ticks over IPC, state read from the executor's own state file. */
function remoteExec(proc) {
  const { loadExecutorState } = require("../../lib/maker-executor-state");
  return {
    proc,
    get state() {
      return loadExecutorState(proc.stateDir);
    },
    tickActiveSwaps: () => proc.call("tick"),
    pollQuotes: () => proc.call("poll"),
  };
}

// ------------------------------------------------------------------ exact reconciliation

/** Σ gas fees (wei) paid by each address over every mined transaction of the chain. */
async function gasPaidByAddress(world) {
  const paid = new Map();
  const latest = Number(await world.hh.rpc("eth_blockNumber", []));
  for (let n = 1; n <= latest; n++) {
    const blk = await world.hh.rpc("eth_getBlockByNumber", ["0x" + n.toString(16), true]);
    for (const tx of blk.transactions) {
      const r = await world.hh.rpc("eth_getTransactionReceipt", [tx.hash]);
      const fee = BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice);
      const from = tx.from.toLowerCase();
      paid.set(from, (paid.get(from) || 0n) + fee);
    }
  }
  return paid;
}

const WEI_100_ETH = 100n * 10n ** 18n;
const INITIAL_TOKEN_UNITS = 100_000_000n;

/**
 * EXACT reconciliation of the Ethereum chain: for every party (the maker and each taker) ETH balance = 100 ETH - gas paid + net flow, and
 * each token balance = 100 + net flow, where the flows are those of the swaps that SETTLED (`outcomes[sid] === "settled"`; a refunded or
 * never-locked swap moves nothing). Both HTLC contracts and the tokens held by them must be empty: no funds stranded in a lock.
 * Returns the list of mismatches (empty = reconciled) so a test can assert on it with the whole picture.
 */
async function reconcileEthereum(world, swaps, outcomes, { extraFlows = {} } = {}) {
  const gas = await gasPaidByAddress(world);
  const parties = new Map(); // address(lower) -> { eth: bigint flow, USDT, USDC }
  const party = (a) => {
    const k = a.toLowerCase();
    if (!parties.has(k)) parties.set(k, { eth: 0n, USDT: 0n, USDC: 0n });
    return parties.get(k);
  };
  party(world.addrs.makerEth);
  for (const t of world.takers) party(t.addr);
  for (const sw of swaps) {
    if (outcomes[sw.sid] !== "settled") continue;
    const amt = sw.asset === "ETH" ? ETH_AMOUNT_WEI : ERC20_UNITS;
    const key = sw.asset === "ETH" ? "eth" : sw.asset;
    const payer = sw.side === "sell" ? sw.taker.addr : world.addrs.makerEth;
    const payee = sw.side === "sell" ? world.addrs.makerEth : sw.taker.addr;
    party(payer)[key] -= amt;
    party(payee)[key] += amt;
  }
  for (const [addr, f] of Object.entries(extraFlows)) {
    const p = party(addr);
    for (const k of Object.keys(f)) p[k] += f[k];
  }
  const problems = [];
  for (const [addr, f] of parties) {
    const wantEth = WEI_100_ETH - (gas.get(addr) || 0n) + f.eth;
    const gotEth = await world.ethBalance(addr);
    if (gotEth !== wantEth) problems.push(`ETH ${addr}: have ${gotEth}, expected ${wantEth} (gas ${gas.get(addr) || 0n}, flow ${f.eth})`);
    for (const asset of ["USDT", "USDC"]) {
      const want = INITIAL_TOKEN_UNITS + f[asset];
      const got = await world.tokenBalance(asset, addr);
      if (got !== want) problems.push(`${asset} ${addr}: have ${got}, expected ${want}`);
    }
  }
  for (const [label, c] of Object.entries(world.contracts)) {
    const eth = await world.ethBalance(c);
    if (eth !== 0n) problems.push(`HTLC ${label} ${c} still holds ${eth} wei`);
  }
  for (const asset of ["USDT", "USDC"]) {
    const held = await world.tokenBalance(asset, world.contracts.erc20);
    if (held !== 0n) problems.push(`HTLC erc20 still holds ${held} ${asset}`);
  }
  const pending = await world.hh.rpc("eth_getBlockByNumber", ["pending", false]);
  if (pending.transactions.length !== 0) problems.push(`${pending.transactions.length} transaction(s) still in the Ethereum mempool`);
  return problems;
}

const FLOCK_PROBE = "import fcntl,sys\nf=open(sys.argv[1],'rb')\ntry:\n    fcntl.flock(f, fcntl.LOCK_EX|fcntl.LOCK_NB)\nexcept OSError:\n    sys.exit(1)\n";
const hasPython = (() => {
  const r = cp.spawnSync("python3", ["-c", "pass"], { stdio: "ignore" });
  return !r.error && r.status === 0;
})();

/**
 * What a clean shutdown must leave NO trace of. The `*.lock` files of `swap-cli` (swap file, vault, hashlock registry) are advisory `flock` files
 * that stay on disk for ever (empty, and the kernel drops the lock with its process): only a lock that is still HELD is a leak, so each one is
 * probed with a non-blocking `flock` (python3's `fcntl`; skipped, with `unprobed: true`, where python3 is missing). The executor's own
 * `maker-executor.lock` is a pid file: its mere presence is a leak, and so are the reclaim lock and half-written `.tmp` files.
 * (`.lock-sent` / `.reveal-sent` are DURABLE send records, by design never removed.)
 */
function leakedLocks(dir) {
  const leaked = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      const rel = path.relative(dir, full);
      if (e.isDirectory()) {
        walk(full);
      } else if (/(^|\/)maker-executor\.lock$|\.reclaim\.lock$|\.tmp$/.test(rel)) {
        leaked.push(rel);
      } else if (/\.lock$/.test(e.name) && hasPython) {
        const r = cp.spawnSync("python3", ["-c", FLOCK_PROBE, full], { stdio: "ignore" });
        if (r.status !== 0) leaked.push(`${rel} (flock still held)`);
      }
    }
  };
  walk(dir);
  return leaked;
}

module.exports = {
  reconcileEthereum, leakedLocks, hasPython, remoteExec, WEI_100_ETH, INITIAL_TOKEN_UNITS,
  REPO_ROOT, SWAP_CLI_BIN, ETH_LIVE_SCRIPT, TEST_PASS, START_HEIGHT, BASE_TIP, LOCAL_USDT, LOCAL_USDC, TOKEN_ADDR,
  ETH_AMOUNT_WEI, ERC20_UNITS, NOID_FILL, NOID_FILL_STR,
  makeTempDir, rmrf, sleep, readJson, runChecked, runCheckedAsync, successorLog, CHILD_ENV,
  createWorld, makeVaultWorld, adaptersFor, createSwap, seedSwap, quoteUnitsFor, LIMITS, executorOptions, QuoteProducer, driveSwaps, makeScheduler, ChaosExecutor, adapterOptions,
  Miner, SellTakerBot, BuyTakerBot, gasPaidByAddress,
};
