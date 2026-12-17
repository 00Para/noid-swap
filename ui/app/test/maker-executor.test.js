"use strict";
/*
 * Offline unit, adversarial, crash-recovery, and end-to-end tests for:
 *   - `ui/app/lib/maker-executor-state.js`
 *   - `ui/app/lib/maker-executor.js`
 *   - `ui/app/lib/maker-executor-cli.js`
 *
 * Runs 100% offline with zero network sockets and zero external dependencies.
 * Uses real BIP-340 Nostr Schnorr signatures, real NIP-59 giftwraps, real EIP-191
 * Ethereum signatures, real `HandoverV2` state machines, and real `0600` lockfiles
 * and atomic state files under `os.tmpdir()`.
 */

const rawTest = require("node:test");
const UNIX_DAEMON_SKIP = process.platform === "win32"
  ? "MakerExecutor daemon requires POSIX 0600/0700 permissions (tested on Linux and macOS CI)"
  : false;
const test = UNIX_DAEMON_SKIP
  ? (name, optsOrFn, maybeFn) =>
      rawTest(
        name,
        { ...(typeof optsOrFn === "object" && optsOrFn ? optsOrFn : {}), skip: UNIX_DAEMON_SKIP },
        typeof optsOrFn === "function" ? optsOrFn : maybeFn,
      )
  : rawTest;
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ob = require("../lib/orderbook");
const HV2 = require("../lib/board/handover-v2");
const N = require("../lib/board/note");
const solInv = require("../lib/sol-invitation");
const { keccak256 } = require("../lib/keccak");
const { toChecksum } = require("../lib/walletrun");
const { secp256k1 } = require("../vendor");
const { noidAddress, ALICE_NOID, BOB_NOID } = require("./steps-fixtures/settings");

const obView = require("../lib/orderbook-view");
const stateStore = require("../lib/maker-executor-state");
const {
  MakerExecutor,
  createCliAdapters,
  deriveEthLockApproval,
  isProvablyUnstartedAbort,
  redactUrls,
  buildMinimalChildEnv,
  writeFileAtomic0600,
  REQUIRED_LIVE_ADAPTERS,
  DEFAULT_TIMEOUTS_MS,
} = require("../lib/maker-executor");
const cli = require("../lib/maker-executor-cli");

const BASE_NOW = 1_800_000_000;
const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

const sha256Hex = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");

// ------------------------------------------------------------------ Crypto & Fixture Helpers

function eip191Digest(text) {
  const msgBuf = Buffer.from(text, "utf8");
  const prefix = Buffer.from(`\x19Ethereum Signed Message:\n${msgBuf.length}`, "ascii");
  return keccak256(Buffer.concat([prefix, msgBuf]));
}

function makeEthKeypair(label) {
  const priv = crypto.createHash("sha256").update(`maker-exec-eth:${label}`).digest();
  const uncompressed = secp256k1.getPublicKey(priv, false).slice(1);
  const addrHex = "0x" + keccak256(uncompressed).subarray(12).toString("hex");
  return { priv, address: toChecksum(addrHex) };
}

function signEthEip191(text, priv) {
  const digest = eip191Digest(text);
  const sig = secp256k1.sign(digest, priv, { lowS: true });
  const r = sig.r.toString(16).padStart(64, "0");
  const s = sig.s.toString(16).padStart(64, "0");
  const v = (27 + sig.recovery).toString(16).padStart(2, "0");
  return "0x" + r + s + v;
}

function verifyEthEip191(text, sigHex, expectedAddr) {
  try {
    if (typeof sigHex !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(sigHex)) return false;
    const v = parseInt(sigHex.slice(130), 16);
    if (v !== 27 && v !== 28) return false;
    const r = BigInt("0x" + sigHex.slice(2, 66));
    const s = BigInt("0x" + sigHex.slice(66, 130));
    if (r <= 0n || r >= SECP_N || s <= 0n || s > SECP_N / 2n) return false;
    const digest = eip191Digest(text);
    const sig = new secp256k1.Signature(r, s).addRecoveryBit(v - 27);
    const pub = sig.recoverPublicKey(digest).toRawBytes(false).slice(1);
    const rec = toChecksum("0x" + keccak256(pub).subarray(12).toString("hex"));
    return rec.toLowerCase() === expectedAddr.toLowerCase();
  } catch {
    return false;
  }
}

function makeSolKeypair(label) {
  const seed = crypto.createHash("sha256").update(`maker-exec-sol:${label}`).digest();
  const pkcs8 = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
  const privKey = crypto.createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  const pubKey = crypto.createPublicKey(privKey);
  const spki = pubKey.export({ format: "der", type: "spki" });
  const pub32 = Buffer.from(spki.subarray(ED25519_SPKI_PREFIX.length));
  return { seed, privKey, pub32, address: solInv.encodePubkey(pub32) };
}

function makeTempDir(prefix = "no1d-maker-exec-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmrf(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

const MAKER_NOID = ALICE_NOID;
const MAKER_NOID_SWAP = noidAddress(0x41);
const TAKER_NOID = BOB_NOID;
const TAKER_NOID_2 = noidAddress(0x52);

const MAKER_ETH = makeEthKeypair("maker-payout");
const MAKER_ETH_SWAP = makeEthKeypair("maker-swap");
const TAKER_ETH = makeEthKeypair("taker-swap");
const TAKER_ETH_2 = makeEthKeypair("taker-swap-2");
const SOL_DEVNET_PROG = makeSolKeypair("sol-devnet-prog").address;

function makeRelayMock() {
  const all = [];
  const orders = [];
  const deletes = [];
  const wraps = [];
  return {
    all,
    orders,
    deletes,
    wraps,
    async publish(ev) {
      all.push(ev);
      if (ev.kind === ob.ORDERBOOK_KIND) orders.push(ev);
      else if (ev.kind === ob.DELETE_KIND) deletes.push(ev);
      else if (ev.kind === N.KINDS.WRAP) wraps.push(ev);
      return { accepted: 3, results: [] };
    },
  };
}

function makeQuoteSnapshot({
  now = BASE_NOW,
  mode = "live",
  simulated = false,
  halted = false,
  halt_reasons = [],
  quotes = [],
  withdraw_quote_ids = [],
} = {}) {
  return {
    version: 1,
    mode,
    simulated,
    generated_at: now,
    halted,
    halt_reasons,
    quotes,
    withdraw_quote_ids,
  };
}

function makeQuoteItem({
  quote_id = "eth-eth-sell-t0-abcdef123456",
  side = "sell-noid",
  chain = "eth",
  network = "sepolia",
  asset = "ETH",
  noid_micro = "1000000",
  quote_units = "100000000000000",
  tier_index = 0,
  tier_usd_cents = 500,
  eff_price_e8 = 5_000_000,
  expires_at = BASE_NOW + 3600,
} = {}) {
  return {
    quote_id,
    side,
    chain,
    network,
    asset,
    noid_micro,
    quote_units,
    tier_index,
    tier_usd_cents,
    eff_price_e8,
    expires_at,
  };
}

function buildEthBundle({
  hashlockHex = "11".repeat(32),
  hCreate = 1010,
  fillNoidMicro,
  lockedQuoteUnits,
  aliceNoid = MAKER_NOID_SWAP,
  bobNoid = TAKER_NOID,
  aliceEth = MAKER_ETH_SWAP.address,
  bobEth = TAKER_ETH.address,
  network = "sepolia",
}) {
  const pinnedContract = ob.CHAIN_SPECS.eth.networks[network].pinnedContract;
  const obj = {
    hashlock: "0x" + hashlockHex,
    claim_authority: aliceNoid,
    opening_hex: "00".repeat(32),
    contract_root: aliceNoid,
    params: {
      amount_micronoid: Number(fillNoidMicro),
      max_fee_micronoid: 1000,
      h_create: hCreate,
      deadline_height: hCreate + 2000,
      lock_by_height: hCreate + 1000,
      w_a_s: 3600,
      alice_noid: aliceNoid,
      bob_noid: bobNoid,
      eth: {
        chain_id: network === "mainnet" ? 1 : 11155111,
        contract: pinnedContract,
        amount_wei: String(lockedQuoteUnits),
        alice_receiver: aliceEth,
        bob_sender: bobEth,
      },
    },
  };
  const text = JSON.stringify(obj);
  return { text, digest: sha256Hex(text), hashlock: hashlockHex, obj };
}

const DEFAULT_LIVE_LIMITS = Object.freeze({
  maxSwapNoidMicro: "5000000",
  maxHourlyNoidOutflowMicro: "50000000",
  maxDailyNoidOutflowMicro: "100000000",
  maxHourlyQuoteOutflowByAsset: { ETH: "5000000000000000", USDT: "500000000", USDC: "500000000" },
  maxDailyQuoteOutflowByAsset: { ETH: "10000000000000000", USDT: "1000000000", USDC: "1000000000" },
});

/** A complete `mm-vault status/sync --json` answer (the keys the executor now REQUIRES: N-8) with room for any test take. */
function fullVaultStatus(over = {}) {
  return {
    ok: true,
    synced_live: true,
    persisted: true,
    vault_id: "unit-shard-0",
    busy_pending_tx: false,
    closed: false,
    in_recovery_phase: false,
    balance_micronoid: 900_000_000_000,
    remaining_budget_micronoid: 900_000_000_000,
    max_sell_payout_micronoid: 900_000_000_000,
    tip_height: 1000,
    ...over,
  };
}

function makeLiveAdapters(overrides = {}) {
  return {
    walletSetup: async (args) =>
      args && args.role === "bob"
        ? { bob_counter_addr: MAKER_ETH_SWAP.address }
        : { alice_noid: MAKER_NOID_SWAP, alice_counter_addr: MAKER_ETH_SWAP.address },
    signMessage: async (args) => ({ signature: signEthEip191(args.text, MAKER_ETH_SWAP.priv) }),
    checkBobReady: async () => ({ depositCovered: true, approvalInForce: true }),
    checkAliceGas: async () => ({ covered: true }),
    prepareAlice: async (args) => {
      const b = buildEthBundle({
        hashlockHex: "11".repeat(32),
        hCreate: 1010,
        fillNoidMicro: args.fill_noid_micro,
        lockedQuoteUnits: args.locked_quote_units,
        bobNoid: args.bob_noid,
        bobEth: args.bob_counter_addr,
      });
      return { bundle_text: b.text, digest: b.digest, hashlock: b.hashlock };
    },
    joinBob: async (_args, swap) => {
      const text = fs.readFileSync(swap.bundle_file, "utf8");
      return { exit_code: 0, digest: sha256Hex(text) };
    },
    tickSwap: async () => ({ phase: "watching", action: "Wait" }),
    fundHtlc: async () => ({ ok: true, txid: "aa".repeat(32), submit: { verdict: "sent" } }),
    lockCounter: async () => ({ txHash: "0x" + "bb".repeat(32) }),
    revealCounter: async () => ({ txHash: "0x" + "cc".repeat(32) }),
    claimNoid: async () => ({ txid: "dd".repeat(32) }),
    mmVaultSync: async () => fullVaultStatus(),
    mmVaultStatus: async () => fullVaultStatus(),
    ...overrides,
  };
}

function makeSignedTakeWrap({
  takerSk,
  makerPub,
  orderD,
  swapId = HV2.newSwapId(),
  chain = "eth",
  network = "sepolia",
  asset = "ETH",
  side = "sell-noid",
  fillNoidMicro = "1000000",
  quoteUnits = "100000000000000",
  minPowBits = 16,
  badPowNonce = null,
  now = BASE_NOW,
}) {
  const takerPub = N.getPublicKey(takerSk);
  const powNonce =
    badPowNonce !== null
      ? badPowNonce
      : HV2.computeTakePow(
          {
            order_d: orderD,
            swap: swapId,
            taker: takerPub,
            chain,
            network,
            asset,
            side,
            fill_noid_micro: fillNoidMicro,
            quote_units: quoteUnits,
          },
          minPowBits,
        ).pow_nonce;
  const content = HV2.serializeMessageV2({
    swap: swapId,
    taker: takerPub,
    seq: 1,
    type: "take",
    body: {
      order_d: orderD,
      chain,
      network,
      asset,
      side,
      fill_noid_micro: fillNoidMicro,
      quote_units: quoteUnits,
      pow_nonce: powNonce,
    },
  });
  const { wrap } = HV2.wrapMessageV2(content, takerSk, makerPub, { now, backdateS: 0 });
  return { wrap, swapId, takerPub };
}

function unwrapLatestFor(wraps, recipientSk, fromIndex = 0) {
  const out = [];
  for (let i = fromIndex; i < wraps.length; i++) {
    const res = HV2.unwrapMessageV2(wraps[i], recipientSk);
    if (res.ok) out.push(res);
  }
  return out;
}

// ------------------------------------------------------------------ 1. Dry-Run Default & CLI Hygiene

test("1a. Dry-run default never broadcasts, never funds, and records structured dry-run logs", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const takerSk = N.generateSecretKey();
    const relay = makeRelayMock();
    let fundCalls = 0;
    let lockCalls = 0;

    const quote = makeQuoteItem();
    const exec = new MakerExecutor({
      // live omitted -> must default to false (dry-run)
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => BASE_NOW,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: { maxSwapNoidMicro: "5000000" },
      readQuotes: () => makeQuoteSnapshot({ quotes: [quote] }),
      relay,
      ethVerify: verifyEthEip191,
      adapters: {
        fundHtlc: async () => {
          fundCalls++;
          return { txid: "aa".repeat(32) };
        },
        lockCounter: async () => {
          lockCalls++;
          return { txid: "bb".repeat(32) };
        },
      },
    });

    assert.equal(exec.live, false);
    assert.equal(exec.mode, "dry-run");
    await exec.start(BASE_NOW);

    const pollRes = await exec.pollQuotes(BASE_NOW);
    assert.equal(pollRes.ok, true);
    assert.equal(pollRes.published.length, 1);
    assert.equal(pollRes.published[0].dryRun, true);
    assert.equal(relay.all.length, 0, "dry-run must perform zero relay publishes");
    assert.equal(fundCalls, 0);
    assert.equal(lockCalls, 0);
    assert.ok(exec.dryRunLog.some((e) => e.action === "would_publish"));

    // Seed a quote entry in memory to test dry-run take evaluation (must emit zero wraps).
    const orderD = pollRes.published[0].order_d;
    exec.state.quoteMap[quote.quote_id] = {
      d: orderD,
      side: quote.side,
      chain: quote.chain,
      network: quote.network,
      asset: quote.asset,
      contract_version: 2,
      noid_micro: quote.noid_micro,
      quote_units: quote.quote_units,
      maker_noid: MAKER_NOID,
      maker_quote_addr: MAKER_ETH.address,
      expires_at: quote.expires_at,
      created_at: BASE_NOW,
      last_created_at: BASE_NOW,
      event_ids: [],
      status: "open",
    };

    const { wrap } = makeSignedTakeWrap({ takerSk, makerPub: exec.makerPub, orderD });
    const takeRes = await exec.handleGiftwrap(wrap, BASE_NOW + 1);
    assert.equal(takeRes.ok, true);
    assert.equal(takeRes.dryRun, true);
    assert.equal(relay.all.length, 0, "dry-run must emit zero giftwraps");
    assert.ok(exec.dryRunLog.some((e) => e.action === "would_accept"));
    assert.equal(Object.keys(exec.state.activeSwaps).length, 0);

    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("1b. CLI parser defaults to dry-run, refuses secret-bearing flags, and enforces 0600 keyfile", () => {
  const parsed = cli.parseCliArgs(["--quotes-file", "q.json", "--state-dir", "st", "--preset", "miner-auto-sell", "--once"]);
  assert.equal(parsed.live, false);
  assert.equal(parsed.once, true);
  assert.equal(parsed.preset, "miner-auto-sell");

  for (const badFlag of [
    ["--secret", "abc"],
    ["--secret=abc"],
    ["--passphrase", "pw"],
    ["--passphrase=pw"],
    ["--private-key", "deadbeef"],
    ["--private-key=deadbeef"],
    ["--nostr-secret", "11".repeat(32)],
    ["--spending-secret", "22".repeat(32)],
    ["--key", "foo"],
    ["--KEY=bar"],
  ]) {
    assert.throws(
      () => cli.parseCliArgs(badFlag),
      (err) => err && err.code === "FORBIDDEN_SECRET_FLAG",
      `must refuse ${badFlag.join(" ")}`,
    );
  }

  assert.throws(
    () => cli.parseCliArgs(["--unknown-flag"]),
    (err) => err && err.code === "UNKNOWN_FLAG",
  );

  // Keyfile permission & symlink checks
  const dir = makeTempDir();
  try {
    const skHex = N.generateSecretKey().toString("hex");
    const goodPath = path.join(dir, "nostr.key");
    fs.writeFileSync(goodPath, skHex + "\n", { mode: 0o600 });
    fs.chmodSync(goodPath, 0o600);
    const loaded = cli.loadNostrSecretFromEnvOrFile({ NO1D_MAKER_NOSTR_SECRET_FILE: goodPath });
    assert.equal(loaded.toString("hex"), skHex);
    loaded.fill(0);

    // Group/world-readable 0644 must be refused
    const loosePath = path.join(dir, "loose.key");
    fs.writeFileSync(loosePath, skHex + "\n", { mode: 0o644 });
    fs.chmodSync(loosePath, 0o644);
    assert.throws(
      () => cli.loadNostrSecretFromEnvOrFile({ NO1D_MAKER_NOSTR_SECRET_FILE: loosePath }),
      (err) => err && err.code === "INSECURE_SECRET_PERMISSIONS",
    );

    // Symlinked keyfile must be refused
    const symPath = path.join(dir, "link.key");
    fs.symlinkSync(goodPath, symPath);
    assert.throws(
      () => cli.loadNostrSecretFromEnvOrFile({ NO1D_MAKER_NOSTR_SECRET_FILE: symPath }),
      (err) => err && err.code === "SYMLINK_REFUSED",
    );
  } finally {
    rmrf(dir);
  }
});

test("1c. Live mode refuses simulated/dry-run quote snapshots fail-closed", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const relay = makeRelayMock();
    const exec = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => BASE_NOW,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: DEFAULT_LIVE_LIMITS,
      readQuotes: () => makeQuoteSnapshot({ mode: "dry-run", simulated: true, quotes: [makeQuoteItem()] }),
      relay,
      ethVerify: verifyEthEip191,
      adapters: makeLiveAdapters(),
    });

    await exec.start(BASE_NOW);
    const res = await exec.pollQuotes(BASE_NOW);
    assert.equal(res.ok, false);
    assert.equal(res.code, "SIMULATED_QUOTES_IN_LIVE");
    assert.equal(relay.all.length, 0);
    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("1d. A halted producer snapshot (no quotes, labelled dry-run as swap-cli writes it) WAITS with the producer's own reasons (soak D2), is never SIMULATED_QUOTES_IN_LIVE, and resumes by itself on a healthy snapshot; a kill switch still halts", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const relay = makeRelayMock();
    const exec = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => BASE_NOW,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: DEFAULT_LIVE_LIMITS,
      readQuotes: () => snap,
      relay,
      ethVerify: verifyEthEip191,
      adapters: makeLiveAdapters(),
    });
    let snap = makeQuoteSnapshot({ mode: "dry-run", simulated: true, halted: true, halt_reasons: ["price feed error: noid book stale"], quotes: [] });
    const events = [];
    exec.on("waiting", (e) => events.push(["waiting", e.code]));
    exec.on("resumed", (e) => events.push(["resumed", e.code]));

    await exec.start(BASE_NOW);
    const res = await exec.pollQuotes(BASE_NOW);
    assert.equal(res.ok, false);
    assert.equal(res.code, "PRODUCER_PAUSED");
    assert.equal(res.waiting, true);
    assert.equal(exec.state.halted, false, "a producer's own pause is not a sticky halt");
    assert.deepEqual(exec.waiting.reasons, ["price feed error: noid book stale"]);
    assert.equal(relay.all.length, 0);
    // healthy again: offering resumes on the next poll with no click
    snap = makeQuoteSnapshot({ quotes: [makeQuoteItem({ quote_id: "eth-eth-sell-t0-resume000001" })] });
    const back = await exec.pollQuotes(BASE_NOW + 1);
    assert.equal(exec.waiting, null);
    assert.equal(back.ok, true, JSON.stringify(back));
    assert.equal(exec.state.quoteMap["eth-eth-sell-t0-resume000001"].status, "open");
    assert.deepEqual(events, [["waiting", "PRODUCER_PAUSED"], ["resumed", "PRODUCER_PAUSED"]]);
    // a kill switch the producer reports stays a halt with its reasons
    snap = makeQuoteSnapshot({ mode: "dry-run", simulated: true, halted: true, halt_reasons: ["kill switch file present on disk: quoting and new locks halted"], quotes: [] });
    const k = await exec.pollQuotes(BASE_NOW + 2);
    assert.equal(k.code, "SNAPSHOT_HALTED");
    assert.equal(exec.state.halted, true);
    assert.equal(exec.state.quoteMap["eth-eth-sell-t0-resume000001"].status, "closed");
    assert.ok(!exec.state.haltReasons.includes("SIMULATED_QUOTES_IN_LIVE"));
    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("1f. F5 node lag (Sepolia soak): a lagging Parano1d node is a wait, never a breaker count: no new offers until a fresh block lands, then offers resume with no click; only 30 minutes of unbroken lag halts", async () => {
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    const relay = makeRelayMock();
    let lag = false;
    let n = 0;
    const LAG = "swap-cli failed: error: Parano1d preflight failed (refusing sync): tip block header timestamp 1797041783 trails wall clock 1797042146 by 363 s (limit 300 s): node lags (F5)";
    const exec = nExecutor(
      dir,
      {
        mmVaultSync: async () => {
          if (lag) throw new Error(LAG);
          return fullVaultStatus();
        },
      },
      clock,
      {
        relay,
        vaultIdleSyncIntervalS: 0,
        readQuotes: () => {
          n += 1;
          return makeQuoteSnapshot({ now: clock.t, quotes: [makeQuoteItem({ quote_id: `eth-eth-sell-t0-lag${String(n).padStart(8, "0")}`, valid_from: clock.t, expires_at: clock.t + 3600 })] });
        },
      },
    );
    exec.on("error", () => {});
    exec.on("degraded", () => {});
    const cleared = [];
    exec.on("node-lag-cleared", () => cleared.push(clock.t));
    await exec.start(clock.t);
    const first = await exec.pollQuotes(clock.t);
    assert.equal(first.ok, true, JSON.stringify(first));
    const openNow = () => Object.values(exec.state.quoteMap).filter((q) => q.status === "open").length;
    assert.equal(openNow(), 1);

    // a 6-minute gap between blocks: the sync is refused; nothing counts towards the breaker; new offers are withdrawn and held
    lag = true;
    for (let i = 0; i < 6; i++) {
      clock.t += 30;
      await exec.tickActiveSwaps(clock.t);
    }
    assert.equal(exec.state.consecutiveSettlementErrors, 0);
    assert.equal(exec.state.halted, false);
    assert.equal(exec.nodeLag().since, BASE_NOW + 30);
    assert.match(exec.nodeLag().reason, /node lags/);
    const held = await exec.pollQuotes(clock.t);
    assert.equal(held.code, "NODE_LAG");
    assert.equal(held.waiting, true);
    assert.equal(exec.waiting.code, "NODE_LAG");
    assert.equal(openNow(), 0, "the offer was withdrawn");

    // the next block lands: the sync is clean, the lag is over, and offers come back on the next poll with no click
    lag = false;
    clock.t += 30;
    await exec.tickActiveSwaps(clock.t);
    assert.equal(exec.nodeLag(), null);
    assert.deepEqual(cleared, [clock.t]);
    const back = await exec.pollQuotes(clock.t);
    assert.equal(back.ok, true, JSON.stringify(back));
    assert.equal(exec.waiting, null);
    assert.equal(openNow(), 1);

    // lag again, unbroken: a wait until 30 minutes, then a halt the person clears
    lag = true;
    clock.t += 60;
    await exec.tickActiveSwaps(clock.t);
    const from = exec.nodeLag().since;
    assert.equal(from, clock.t);
    while (clock.t + 60 < from + 1800) {
      clock.t += 60;
      await exec.tickActiveSwaps(clock.t);
      const r = await exec.pollQuotes(clock.t);
      assert.equal(r.code, "NODE_LAG", `still a wait at ${clock.t - from} s`);
    }
    assert.equal(exec.state.halted, false);
    clock.t = from + 1800;
    const h = await exec.pollQuotes(clock.t);
    assert.equal(h.code, "NODE_LAG_PERSISTENT");
    assert.equal(exec.state.halted, true);
    assert.ok(exec.state.haltReasons.includes("NODE_LAG_PERSISTENT"));
    assert.equal(exec.state.consecutiveSettlementErrors, 0);
    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("1e. Safety reasons from the producer (contract code hash / I11, T21, wrong chain, checkpoint, successor, corrupt records) stay a sticky halt; node lag stays a wait", async () => {
  const sticky = [
    "dual-RPC Ethereum HTLC bytecode hash disagreement: primary=0xaa vs second=0xbb",
    "pinned HTLC_CODE_HASH (0x01) or HTLC_POSEIDON_V2_CODE_HASH (0x02) does not match",
    "T21 producer disagreement marker tripped: quoting and new locks halted",
    "remote Parano1d mode: parano1d preflight: node reports testnet=true (isolated test network); quoting halted (active swaps keep running)",
    "remote Parano1d mode: preflight or checkpoint check failed; quoting halted (active swaps keep running)",
    "vault successor opening does not match embedded receipt successor",
    "corrupt open_swaps accounting: unexpected end of file",
  ];
  const waits = [
    "remote Parano1d mode: parano1d preflight: tip block header timestamp 1 trails wall clock 400 by 399 s (limit 300 s): node lags (F5); quoting halted (active swaps keep running)",
    "price feed error: noid book stale",
    // P2-1: the producer's own words for its Ethereum-type node (watchers.rs): a lag of that node, not a price problem
    "stale Ethereum finalized block timestamp: lag 700s exceeds max 600s (block_time=1, now=701)",
  ];
  for (const reason of [...sticky, ...waits]) {
    const dir = makeTempDir();
    try {
      const exec = new MakerExecutor({
        live: true,
        stateDir: dir,
        nostrSecret: N.generateSecretKey(),
        now: () => BASE_NOW,
        powBits: 0,
        minTakePowBits: 16,
        wrapBackdateS: 0,
        addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
        limits: DEFAULT_LIVE_LIMITS,
        readQuotes: () => makeQuoteSnapshot({ mode: "dry-run", simulated: true, halted: true, halt_reasons: [reason], quotes: [] }),
        relay: makeRelayMock(),
        ethVerify: verifyEthEip191,
        adapters: makeLiveAdapters(),
      });
      await exec.start(BASE_NOW);
      const r = await exec.pollQuotes(BASE_NOW);
      if (sticky.includes(reason)) {
        assert.equal(r.code, "SNAPSHOT_HALTED", reason);
        assert.equal(exec.state.halted, true, `sticky: ${reason}`);
        assert.equal(exec.waiting, null);
        // the same reason gone on the next snapshot does NOT resume: a human clears the halt
        await exec.pollQuotes(BASE_NOW + 1);
        assert.equal(exec.state.halted, true, `still halted: ${reason}`);
      } else {
        assert.equal(r.code, "PRODUCER_PAUSED", reason);
        assert.equal(exec.state.halted, false, `a wait: ${reason}`);
        const lag = exec.nodeLag();
        if (/node lags/.test(reason)) assert.equal(lag.kind, "noid", reason);
        else if (/stale Ethereum finalized/.test(reason)) assert.deepEqual({ kind: lag.kind, chain: lag.chain }, { kind: "evm", chain: null }, reason);
        else assert.equal(lag, null, reason);
      }
      await exec.stop();
    } finally {
      rmrf(dir);
    }
  }
});

// ------------------------------------------------------------------ 2. Full Mocked E2E sell-noid

test("2. Full E2E sell-noid: publish -> take -> accept -> bob_addresses -> bundle -> checked -> fund-htlc (tombstone-first) -> reveal -> settle", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const takerSk = N.generateSecretKey();
    const takerPub = N.getPublicKey(takerSk);
    const relay = makeRelayMock();
    let clock = BASE_NOW;

    const quote = makeQuoteItem({
      quote_id: "eth-eth-sell-t0-112233445566",
      side: "sell-noid",
      noid_micro: "2000000",
      quote_units: "200000000000000",
    });
    const hashlockHex = "a1".repeat(32);
    const fundTxid = "f1".repeat(32);
    let tombstoneSeenOnDiskBeforeFund = false;
    let fundCalls = 0;
    let revealCalls = 0;
    let tickStage = 0;

    const exec = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => clock,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      vaultPath: path.join(dir, "mm-vault.json"),
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: {
        maxSwapNoidMicro: "5000000",
        maxHourlyNoidOutflowMicro: "10000000",
        maxDailyNoidOutflowMicro: "20000000",
      },
      readQuotes: () => makeQuoteSnapshot({ now: clock, quotes: [quote] }),
      relay,
      ethVerify: verifyEthEip191,
      adapters: makeLiveAdapters({
        walletSetup: async () => ({ alice_noid: MAKER_NOID_SWAP, alice_counter_addr: MAKER_ETH_SWAP.address }),
        prepareAlice: async (args) => {
          const b = buildEthBundle({
            hashlockHex,
            hCreate: 1010,
            fillNoidMicro: args.fill_noid_micro,
            lockedQuoteUnits: args.locked_quote_units,
            bobNoid: args.bob_noid,
            bobEth: args.bob_counter_addr,
          });
          return { bundle_text: b.text, digest: b.digest, hashlock: b.hashlock };
        },
        fundHtlc: async ({ swap, retryPending }) => {
          fundCalls += 1;
          assert.equal(retryPending, false);
          // N-3: NO permanent tombstone and no consumed cap exist while the vault call is still running; they are burnt only
          // once the CLI confirms a persisted pending_tx / accepted send (asserted below, after the handover).
          const persisted = stateStore.loadExecutorState(dir);
          tombstoneSeenOnDiskBeforeFund =
            Boolean(persisted.fundedSwapIds[swap.swap_id]) ||
            Boolean(persisted.fundedHashlocks[hashlockHex]) ||
            persisted.activeSwaps[swap.swap_id].funding_intent_recorded === true ||
            persisted.outflowLedger.entries.some((e) => e.swap_id === swap.swap_id);
          return { ok: true, status: "submitted", txid: fundTxid, submit: { verdict: "sent" } };
        },
        tickSwap: async () => {
          tickStage += 1;
          if (tickStage === 1) return { phase: "eth_locked", action: "RevealEth" };
          return { phase: "settled", action: "Wait" };
        },
        revealCounter: async () => {
          revealCalls += 1;
          return { txHash: "0x" + "e1".repeat(32) };
        },
      }),
    });

    await exec.start(clock);
    const pollRes = await exec.pollQuotes(clock);
    assert.equal(pollRes.ok, true);
    assert.equal(pollRes.published.length, 1);
    const orderD = pollRes.published[0].order_d;

    // Verify published kind 32871 event passes strict orderbook.parseOrderEvent!
    assert.equal(relay.orders.length, 1);
    const parsedEv = ob.parseOrderEvent(relay.orders[0], { minPowBits: 0, now: clock });
    assert.equal(parsedEv.ok, true, `order event invalid: ${parsedEv.reason}`);
    assert.equal(parsedEv.order.d, orderD);
    assert.equal(parsedEv.order.side, "sell-noid");
    assert.equal(exec.state.quoteMap[quote.quote_id].d, orderD);

    // Real Taker (Bob) HandoverV2 drives the counterparty half over real NIP-59 giftwraps.
    const taker = new HV2.HandoverV2({
      maker: false,
      order: {
        d: orderD,
        pubkey: exec.makerPub,
        side: "sell-noid",
        chain: "eth",
        network: "sepolia",
        asset: "ETH",
        noid_micro: quote.noid_micro,
        quote_units: quote.quote_units,
        maker_noid: MAKER_NOID,
        maker_quote_addr: MAKER_ETH.address,
      },
      ourKey: takerPub,
      own: { bobNoid: TAKER_NOID },
      hcLeadMax: 50,
      minTakePowBits: 16,
      sessionsDir: path.join(dir, "taker-sessions"),
    });
    taker.fact("nothing_funded", true, clock);
    const tStart = taker.start(clock);
    const swapId = taker.snapshot().swapId;

    // Helper: deliver taker outbound messages to MakerExecutor and maker wraps back to taker.
    let wrapCursor = 0;
    const sendTakerOut = async (out) => {
      for (const m of out.send) {
        clock += 1;
        const { wrap } = HV2.wrapMessageV2(m.content, takerSk, m.to, { now: clock, backdateS: 0 });
        await exec.handleGiftwrap(wrap, clock);
      }
    };
    const pumpMakerWrapsToTaker = async () => {
      while (wrapCursor < relay.wraps.length) {
        const w = relay.wraps[wrapCursor++];
        const u = HV2.unwrapMessageV2(w, takerSk);
        assert.equal(u.ok, true);
        clock += 1;
        const out = taker.receive({ from: u.author, content: u.content, at: clock });
        await sendTakerOut(out);
        for (const a of out.actions) {
          if (a.action === "wallet_setup") {
            const o2 = taker.helperResult("wallet_setup_bob", { bob_counter_addr: TAKER_ETH.address }, clock);
            await sendTakerOut(o2);
            for (const a2 of o2.actions) {
              if (a2.action === "sign_message") {
                const sig = signEthEip191(a2.args.text, TAKER_ETH.priv);
                const o3 = taker.helperResult("sign_message", { purpose: a2.args.purpose, signature: sig }, clock);
                await sendTakerOut(o3);
              }
            }
          } else if (a.action === "read_tip") {
            const o2 = taker.fact("tip", 1000, clock);
            await sendTakerOut(o2);
            for (const a2 of o2.actions) {
              if (a2.action === "join_bob") {
                const digest = sha256Hex(taker.snapshot().bundle.text);
                const o3 = taker.helperResult("join_bob", { exit_code: 0, digest }, clock);
                await sendTakerOut(o3);
                const o4 = taker.fact("bob_deposit_covered", true, clock);
                await sendTakerOut(o4);
                const o5 = taker.fact("bob_approval_in_force", true, clock);
                await sendTakerOut(o5);
                for (const a5 of o5.actions) {
                  if (a5.action === "sign_message") {
                    const sig = signEthEip191(a5.args.text, TAKER_ETH.priv);
                    const o6 = taker.helperResult("sign_message", { purpose: a5.args.purpose, signature: sig }, clock);
                    await sendTakerOut(o6);
                  }
                }
              }
            }
          }
        }
      }
    };

    // Execute full handover: take -> accept -> bob_addresses -> bundle -> checked -> fund-htlc -> funded
    await sendTakerOut(tStart);
    await pumpMakerWrapsToTaker();

    assert.equal(fundCalls, 1, "fundHtlc must be called exactly once");
    assert.equal(tombstoneSeenOnDiskBeforeFund, false, "N-3: no tombstone/cap may be burnt before the vault confirms a persisted pending_tx");
    {
      const persistedAfter = stateStore.loadExecutorState(dir);
      assert.ok(persistedAfter.fundedSwapIds[swapId], "tombstone is burnt once the funding is confirmed");
      assert.equal(persistedAfter.fundedSwapIds[swapId].txid, fundTxid);
      assert.ok(persistedAfter.outflowLedger.entries.some((e) => e.swap_id === swapId), "outflow cap is consumed on confirmation");
    }
    assert.equal(exec.state.activeSwaps[swapId].funded_txid, fundTxid);
    assert.equal(exec.state.fundedSwapIds[swapId].txid, fundTxid);
    assert.equal(exec.state.fundedHashlocks[hashlockHex].txid, fundTxid);
    assert.equal(exec.state.quoteMap[quote.quote_id].status, "taken");
    assert.equal(taker.phase, "watching", "taker should have received funded advisory");

    // Tick 1: RevealEth
    clock += 10;
    const t1 = await exec.tickActiveSwaps(clock);
    assert.equal(t1.ok, true);
    assert.equal(revealCalls, 1);

    // Tick 2: Settled
    clock += 10;
    const t2 = await exec.tickActiveSwaps(clock);
    assert.equal(t2.ok, true);
    assert.equal(exec.state.activeSwaps[swapId].terminal_phase, "settled");
    assert.equal(exec.activeSwapCount(), 0);
    assert.equal(exec.takerGuard.status(takerPub, clock).inFlightCount, 0);

    const outflow = exec.computeRollingOutflow(clock);
    assert.equal(outflow.hourlyNoidMicro, 2_000_000n);
    assert.equal(outflow.dailyNoidMicro, 2_000_000n);

    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

// ------------------------------------------------------------------ 2b / 2c. No tick, no funding before Bob's checked (found by the v0.8.0 taker real-binary E2E)

/** A sell-noid take driven by a real taker HandoverV2 up to the maker's bundle: the maker's swap file exists, Bob has not joined. */
async function upToBundle(dir, { reservation = false } = {}) {
  const w = { clock: BASE_NOW, fundCalls: 0, fundTries: 0, fundLag: 0, ticks: 0, released: [], hashlockHex: "b2".repeat(32) };
  const makerSk = N.generateSecretKey();
  const takerSk = N.generateSecretKey();
  const relay = makeRelayMock();
  const quote = makeQuoteItem({ quote_id: "eth-eth-sell-t0-2b2b2b2b2b2b", side: "sell-noid", noid_micro: "2000000", quote_units: "200000000000000" });
  const swapFile = path.join(dir, "alice.swap.json");
  w.makeExec = () =>
    new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => w.clock,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      vaultPath: path.join(dir, "mm-vault.json"),
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: { maxSwapNoidMicro: "5000000", maxHourlyNoidOutflowMicro: "10000000", maxDailyNoidOutflowMicro: "20000000" },
      readQuotes: () => makeQuoteSnapshot({ now: w.clock, quotes: [quote] }),
      relay,
      ethVerify: verifyEthEip191,
      requireReservation: reservation,
      adapters: makeLiveAdapters({
        reserveSwap: async () => ({ ok: true }),
        releaseSwap: async (a) => {
          w.released.push({ id: a.swap.swap_id, outcome: a.outcome });
          return { ok: true };
        },
        ledgerStatus: async () => ({ ok: true, reservations: [] }),
        walletSetup: async () => ({ alice_noid: MAKER_NOID_SWAP, alice_counter_addr: MAKER_ETH_SWAP.address }),
        prepareAlice: async (args) => {
          const b = buildEthBundle({ hashlockHex: w.hashlockHex, hCreate: 1010, fillNoidMicro: args.fill_noid_micro, lockedQuoteUnits: args.locked_quote_units, bobNoid: args.bob_noid, bobEth: args.bob_counter_addr });
          fs.writeFileSync(swapFile, "{}");
          return { bundle_text: b.text, digest: b.digest, hashlock: b.hashlock, swap_file: swapFile };
        },
        fundHtlc: async () => {
          w.fundTries += 1;
          // F5: swap-cli refuses fund-htlc while the Parano1d node lags (nothing is sent)
          if (w.fundLag > 0) {
            w.fundLag -= 1;
            throw new Error("swap-cli failed: error: Parano1d preflight failed (refusing fund-htlc): tip block header timestamp 1797041783 trails wall clock 1797042146 by 363 s (limit 300 s): node lags (F5)");
          }
          w.fundCalls += 1;
          return { ok: true, status: "submitted", txid: "f2".repeat(32), submit: { verdict: "sent" } };
        },
        // swap-cli's tick for Alice in `created` (applied: it records the intent): fund the NOID; it cannot know whether Bob checked
        tickSwap: async () => {
          if (w.tickImpl) return w.tickImpl();
          w.ticks += 1;
          return { phase: "created", action: "FundNoid" };
        },
      }),
    });
  w.exec = w.makeExec();
  await w.exec.start(w.clock);
  const orderD = (await w.exec.pollQuotes(w.clock)).published[0].order_d;
  w.taker = new HV2.HandoverV2({
    maker: false,
    order: { d: orderD, pubkey: w.exec.makerPub, side: "sell-noid", chain: "eth", network: "sepolia", asset: "ETH", noid_micro: quote.noid_micro, quote_units: quote.quote_units, maker_noid: MAKER_NOID, maker_quote_addr: MAKER_ETH.address },
    ourKey: N.getPublicKey(takerSk),
    own: { bobNoid: TAKER_NOID },
    hcLeadMax: 50,
    minTakePowBits: 16,
    sessionsDir: path.join(dir, "taker-sessions"),
  });
  w.taker.fact("nothing_funded", true, w.clock);
  w.send = async (out) => {
    for (const m of out.send) {
      w.clock += 1;
      const { wrap } = HV2.wrapMessageV2(m.content, takerSk, m.to, { now: w.clock, backdateS: 0 });
      await w.exec.handleGiftwrap(wrap, w.clock);
    }
  };
  let cursor = 0;
  w.nextFromMaker = () => {
    const u = HV2.unwrapMessageV2(relay.wraps[cursor++], takerSk);
    assert.equal(u.ok, true);
    w.clock += 1;
    return w.taker.receive({ from: u.author, content: u.content, at: w.clock });
  };
  w.signAll = async (out) => {
    for (const a of out.actions) {
      if (a.action !== "sign_message") continue;
      const o = w.taker.helperResult("sign_message", { purpose: a.args.purpose, signature: signEthEip191(a.args.text, TAKER_ETH.priv) }, w.clock);
      await w.send(o);
      await w.signAll(o);
    }
  };
  await w.send(w.taker.start(w.clock));
  w.swapId = w.taker.snapshot().swapId;
  // accept -> Bob's addresses -> the maker prepares (its swap file is made) and sends the bundle
  await w.send(w.nextFromMaker());
  const oWallet = w.taker.helperResult("wallet_setup_bob", { bob_counter_addr: TAKER_ETH.address }, w.clock);
  await w.send(oWallet);
  await w.signAll(oWallet);
  assert.equal(w.exec.state.activeSwaps[w.swapId].swap_file_ready, true, "the maker's swap file exists: the settlement tick would run");
  assert.equal(relay.wraps.length, 2, "accept and bundle were sent");
  return w;
}

test("2b. sell-noid: no applied tick and no funding before Bob's signed checked (also across a restart, and with the hand-over snapshot lost); after checked, exactly one funding", async () => {
  const dir = makeTempDir();
  try {
    const w = await upToBundle(dir);
    const { swapId } = w;
    for (let i = 0; i < 3; i++) {
      w.clock += 5;
      const r = await w.exec.tickActiveSwaps(w.clock);
      assert.equal(r.ok, true);
      assert.equal(r.results.find((x) => x.swap_id === swapId).skipped, "awaiting_handover_check");
    }
    assert.equal(w.ticks, 0, "no applied tick (it would record a fund_noid intent) before Bob's checked");
    await w.exec.stop();
    w.exec = w.makeExec();
    await w.exec.start(w.clock);
    w.clock += 5;
    await w.exec.tickActiveSwaps(w.clock);
    assert.equal(w.fundCalls, 0, "no funding before Bob's checked, before or after a restart");
    assert.equal(w.ticks, 0);
    const sw = w.exec.state.activeSwaps[swapId];
    assert.equal(sw.funding_intent_recorded, false);
    assert.equal(sw.handover_checked, false);
    // a lost snapshot fails closed: the funding gate alone (second line) still refuses
    const machine = w.exec._handovers.get(swapId);
    w.exec._handovers.delete(swapId);
    try {
      assert.equal(w.exec._awaitingHandoverCheck({ ...sw, handover_snapshot: null }, null), true, "flagged, no machine, no snapshot: gated");
      const res = await w.exec._executeFreshFunding({ ...sw, handover_snapshot: null }, null, w.hashlockHex, w.clock);
      assert.equal(res.dispatched, "awaiting_handover_check");
      assert.equal(w.fundCalls, 0);
    } finally {
      w.exec._handovers.set(swapId, machine);
    }

    // Bob joins and checks: the maker funds once; later ticks do not fund again
    const oBundle = w.nextFromMaker();
    assert.ok(oBundle.actions.some((a) => a.action === "read_tip"));
    const oTip = w.taker.fact("tip", 1000, w.clock);
    await w.send(oTip);
    assert.ok(oTip.actions.some((a) => a.action === "join_bob"));
    await w.send(w.taker.helperResult("join_bob", { exit_code: 0, digest: sha256Hex(w.taker.snapshot().bundle.text) }, w.clock));
    await w.send(w.taker.fact("bob_deposit_covered", true, w.clock));
    const oReady = w.taker.fact("bob_approval_in_force", true, w.clock);
    await w.send(oReady);
    await w.signAll(oReady);
    assert.equal(w.fundCalls, 1, "funded once Bob's checked arrived");
    assert.equal(w.exec.state.activeSwaps[swapId].handover_checked, true);
    for (let i = 0; i < 2; i++) {
      w.clock += 5;
      await w.exec.tickActiveSwaps(w.clock);
    }
    assert.ok(w.ticks >= 1, "the settlement tick runs once checked");
    assert.equal(w.fundCalls, 1, "exactly one funding");
    assert.equal(w.exec.state.halted, false);
    await w.exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("2d. sell-noid, F5: fund-htlc refused on a lagging Parano1d node after Bob's check is a wait: no breaker count, no halt; the settlement tick funds exactly once when a fresh block lands", async () => {
  const dir = makeTempDir();
  try {
    const w = await upToBundle(dir);
    const swapId = w.swapId;
    w.fundLag = 1000;
    const oBundle = w.nextFromMaker();
    assert.ok(oBundle.actions.some((a) => a.action === "read_tip"));
    await w.send(w.taker.fact("tip", 1000, w.clock));
    await w.send(w.taker.helperResult("join_bob", { exit_code: 0, digest: sha256Hex(w.taker.snapshot().bundle.text) }, w.clock));
    await w.send(w.taker.fact("bob_deposit_covered", true, w.clock));
    const oReady = w.taker.fact("bob_approval_in_force", true, w.clock);
    await w.send(oReady);
    await w.signAll(oReady);
    assert.ok(w.fundTries >= 1, "the funding was tried on Bob's check");
    assert.equal(w.fundCalls, 0, "and refused: the node lags");
    assert.equal(w.exec.state.activeSwaps[swapId].handover_checked, true);
    assert.ok(w.exec.nodeLag(), "the lag is on record");
    for (let i = 0; i < 2; i++) {
      w.clock += 5;
      const r = await w.exec.tickActiveSwaps(w.clock);
      assert.ok(r.results.some((x) => x.swap_id === swapId && x.skipped === "node_lag"), JSON.stringify(r.results));
    }
    assert.equal(w.exec.state.consecutiveSettlementErrors, 0, "a lag never counts towards the breaker");
    assert.equal(w.exec.state.halted, false);
    // the next block: fund-htlc goes through, once
    w.fundLag = 0;
    for (let i = 0; i < 3; i++) {
      w.clock += 5;
      await w.exec.tickActiveSwaps(w.clock);
    }
    assert.equal(w.fundCalls, 1, "funded exactly once");
    assert.equal(Object.keys(w.exec.state.fundedSwapIds).length, 1);
    assert.equal(w.exec.state.halted, false);
    await w.exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("2e. P2-1 (v0.8.0 audit): an Ethereum node that lags is its own clock: clean NOID vault syncs never end it, a clean tick of that chain does; 30 unbroken minutes halt from the settlement tick (no price engine polling, as while draining)", async () => {
  const dir = makeTempDir();
  try {
    const w = await upToBundle(dir);
    const swapId = w.swapId;
    const oBundle = w.nextFromMaker();
    assert.ok(oBundle.actions.some((a) => a.action === "read_tip"));
    await w.send(w.taker.fact("tip", 1000, w.clock));
    await w.send(w.taker.helperResult("join_bob", { exit_code: 0, digest: sha256Hex(w.taker.snapshot().bundle.text) }, w.clock));
    await w.send(w.taker.fact("bob_deposit_covered", true, w.clock));
    const oReady = w.taker.fact("bob_approval_in_force", true, w.clock);
    await w.send(oReady);
    await w.signAll(oReady);
    assert.equal(w.fundCalls, 1, "funded on Bob's check");
    let syncs = 0;
    const realSync = w.exec.adapters.mmVaultSync;
    w.exec.adapters.mmVaultSync = async (a) => {
      syncs += 1;
      return realSync(a);
    };
    const ETH_LAG = "eth latest block time trails the clock by 700 s (limit 600 s): the node lags (F5)";
    // swap-cli's tick JSON carries "now" and the Ethereum observation ("eth": latest_timestamp, and "second" with two nodes)
    const lagTick = () => ({ phase: "funded", now: w.clock, eth: { latest_timestamp: w.clock - 700 }, action: { action: "wait", reason: ETH_LAG } });
    const cleanTick = () => ({ phase: "funded", now: w.clock, eth: { latest_timestamp: w.clock - 12, second: { latest_timestamp: w.clock - 14 } }, action: { action: "wait", reason: "waiting for Bob's lock" } });
    // a phase where swap-cli does not judge the head time (no lag in its words) is no clean read when the head is old
    const quietLagTick = () => ({ phase: "funded", now: w.clock, eth: { latest_timestamp: w.clock - 12, second: { latest_timestamp: w.clock - 900 } }, action: { action: "wait", reason: "waiting for Bob's lock" } });
    const cleared = [];
    w.exec.on("node-lag-cleared", () => cleared.push(w.clock));

    // a lag that no ticked swap reads any more (a hand-over read that lagged once) does not hold offers forever: it ends at the cycle's end
    w.exec._noteNodeLag("engine:evm:base", "eth latest block time trails the clock by 700 s (limit 600 s): the node lags (F5)", w.clock);
    w.tickImpl = cleanTick;
    w.clock += 30;
    await w.exec.tickActiveSwaps(w.clock);
    assert.equal(w.exec.nodeLag(), null, "no Base swap was ticked: the Base lag ended");
    cleared.length = 0;

    // the Ethereum node lags; every tick syncs the NOID vault cleanly, and that never ends the Ethereum lag
    w.tickImpl = lagTick;
    w.clock += 30;
    const first = w.clock;
    await w.exec.tickActiveSwaps(w.clock);
    for (let i = 0; i < 5; i++) {
      w.clock += 30;
      await w.exec.tickActiveSwaps(w.clock);
    }
    assert.ok(syncs >= 6, `the vault synced cleanly on every tick (${syncs})`);
    assert.deepEqual({ ...w.exec.nodeLag(), reason: "" }, { since: first, reason: "", kind: "evm", chain: "eth" });
    assert.deepEqual(cleared, []);
    assert.equal(w.exec.state.consecutiveSettlementErrors, 0);
    // swap-cli's words say nothing, but the second node's head is 900 s old: the lag goes on, its clock is not restarted
    w.tickImpl = quietLagTick;
    w.clock += 30;
    await w.exec.tickActiveSwaps(w.clock);
    assert.equal(w.exec.nodeLag().since, first);
    assert.match(w.exec.nodeLag().reason, /second Ethereum node: eth latest block time trails the clock by 900 s/);

    // a clean tick of the Ethereum swap: the lag is over
    w.tickImpl = cleanTick;
    w.clock += 30;
    await w.exec.tickActiveSwaps(w.clock);
    assert.equal(w.exec.nodeLag(), null);
    assert.deepEqual(cleared, [w.clock]);

    // a NOID lag and an Ethereum lag are kept apart: a clean NOID sync ends only the NOID one
    w.tickImpl = lagTick;
    w.exec.adapters.mmVaultSync = async () => {
      throw new Error("swap-cli failed: error: Parano1d preflight failed (refusing sync): tip block header timestamp 1797041783 trails wall clock 1797042146 by 363 s (limit 300 s): node lags (F5)");
    };
    w.clock += 30;
    const from = w.clock;
    await w.exec.tickActiveSwaps(w.clock);
    assert.equal(w.exec.nodeLag().since, from);
    w.exec.adapters.mmVaultSync = realSync;
    w.clock += 30;
    await w.exec.tickActiveSwaps(w.clock);
    assert.deepEqual({ ...w.exec.nodeLag(), reason: "" }, { since: from, reason: "", kind: "evm", chain: "eth" }, "the NOID lag ended, the Ethereum one goes on");

    // unbroken: still a wait just before 30 minutes, then the settlement tick itself halts (with the Ethereum reason) and keeps ticking
    while (w.clock + 60 < from + 1800) {
      w.clock += 60;
      const r = await w.exec.tickActiveSwaps(w.clock);
      assert.notEqual(r.nodeLagHalted, true);
    }
    assert.equal(w.exec.state.halted, false);
    w.clock = from + 1800;
    const h = await w.exec.tickActiveSwaps(w.clock);
    assert.equal(h.nodeLagHalted, true);
    assert.equal(w.exec.state.halted, true);
    assert.ok(w.exec.state.haltReasons.includes("NODE_LAG_PERSISTENT"));
    assert.ok(w.exec.state.haltReasons.some((r) => /eth latest block time trails the clock by 700 s/.test(r)), JSON.stringify(w.exec.state.haltReasons));
    assert.equal(w.exec.state.consecutiveSettlementErrors, 0);
    w.clock += 30;
    const after = await w.exec.tickActiveSwaps(w.clock);
    assert.ok(after.results.some((x) => x.swap_id === swapId), "the halted engine still ticks the active swap");
    await w.exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("2f. P2-1: lagKindOf files every swap-cli lag message under its own node (wrapped or not); evmHeadLagOf judges the tick's head times", () => {
  const { lagKindOf, evmHeadLagOf } = require("../lib/maker-executor");
  const noid = [
    "Parano1d tip header time trails wall clock by 400s (limit 300s)", // sol_engine.rs
    "second Parano1d RPC tip header time trails wall clock by 400s (limit 300s)",
    "swap-cli failed: error: Parano1d preflight failed (refusing sync): tip block header timestamp 1797041783 trails wall clock 1797042146 by 363 s (limit 300 s): node lags (F5)", // preflight.rs
    "F5 second Parano1d node is not synced (synced = false)", // mm_vault_cli.rs
    "F5 dual-node tip skew too large: primary tip=10, secondary tip=20 (skew=10 > 2)",
    "F5 second node tip block header timestamp 1 trails wall clock 400 by 399 s (limit 300 s)",
    "Parano1d tip header timestamp trails wall clock by 400s (limit 300s)", // main.rs
    "second Parano1d RPC (--noid-rpc-2) tip header timestamp trails wall clock by 400s (limit 300s)",
    "second Parano1d node is not synced (synced = false)", // maker/cli.rs
    "noid tip header time trails the clock by 301 s (limit 300 s): the node lags (F5)", // engine.rs
    "remote Parano1d mode: parano1d preflight: tip block header timestamp 1 trails wall clock 400 by 399 s (limit 300 s): node lags (F5); quoting halted (active swaps keep running)",
    "swap-cli tick --eth-rpc on eth-sepolia: Parano1d tip header timestamp trails wall clock by 400s (limit 300s)",
  ];
  const evm = [
    "eth latest block time trails the clock by 601 s (limit 600 s): the node lags (F5)", // engine.rs
    "the Ethereum node lags, so its answer proves nothing: first Ethereum node: eth latest block time trails the clock by 601 s (limit 600 s): the node lags (F5)",
    "the Ethereum node lags, so its empty answer proves nothing about a lock of ours: second Ethereum node: no head block time reported",
    "waiting for the secret (or T_reveal); ALARM, THE ETHEREUM NODE LAGS: first Ethereum node: eth latest block time trails the clock by 700 s (limit 600 s): the node lags (F5). Bob cannot see Alice's reveal through it, and the NOID claim branch closes at D 5",
    "stale Ethereum finalized block timestamp: lag 700s exceeds max 600s (block_time=1, now=701)", // maker/watchers.rs
    "swap-cli failed: error: stale Ethereum finalized block timestamp: lag 700s exceeds max 600s",
  ];
  for (const m of noid) assert.equal(lagKindOf(m), "noid", m);
  for (const m of evm) assert.equal(lagKindOf(m), "evm", m);
  const swap = { chain: "base", network: "mainnet" };
  assert.equal(evmHeadLagOf({ action: "Wait" }, swap), null, "no observation: no judgement");
  assert.equal(evmHeadLagOf({ now: 1000, eth: { latest_timestamp: 1000 - 12 } }, { chain: "sol", network: "mainnet" }), null);
  assert.deepEqual(evmHeadLagOf({ now: 1000, eth: { latest_timestamp: 400 } }, swap), { lag: null }, "600 s is the limit, not a lag");
  assert.match(evmHeadLagOf({ now: 1000, eth: { latest_timestamp: 399 } }, swap).lag, /^first Ethereum node: eth latest block time trails the clock by 601 s/);
  assert.match(evmHeadLagOf({ now: 1000, eth: { latest_timestamp: 990, second: { latest_timestamp: 0 } } }, swap).lag, /^second Ethereum node: no head block time reported/);
  assert.deepEqual(evmHeadLagOf({ now: 1000, eth: { latest_timestamp: 1 } }, { chain: "eth", network: "rehearsal" }), { lag: null }, "a local chain makes no blocks while idle");
});

test("2g. P2-3 (v0.8.0 audit): a swap funded by a build from before the hand-over gate (no handover_checked, a snapshot short of checked) is still ticked, so it claims or refunds; an unfunded one stays gated", async () => {
  const dir = makeTempDir();
  try {
    const w = await upToBundle(dir);
    const { swapId } = w;
    const sw = w.exec.state.activeSwaps[swapId];
    const hv = w.exec._handovers.get(swapId);
    assert.notEqual(hv.snapshot().checkedReached, true, "Bob has not checked");
    // each funding marker on its own ends the gate, with the flag absent (old builds) or false
    const legacy = { ...sw };
    delete legacy.handover_checked;
    assert.equal(w.exec._awaitingHandoverCheck(legacy, hv), true, "no marker: gated (fail closed)");
    for (const mark of [{ funding_intent_recorded: true }, { funded_txid: "f2".repeat(32) }, { funding_attempt_kind: "fund_htlc" }, { counter_lock_recorded: true }]) {
      assert.equal(w.exec._awaitingHandoverCheck({ ...legacy, ...mark }, hv), false, JSON.stringify(mark));
      assert.equal(w.exec._awaitingHandoverCheck({ ...sw, ...mark, handover_snapshot: null }, null), false, `${JSON.stringify(mark)}, snapshot lost`);
    }
    // end to end: the old build funded it (intent recorded and a txid) without the flag: the settlement tick runs
    w.clock += 5;
    let r = await w.exec.tickActiveSwaps(w.clock);
    assert.equal(r.results.find((x) => x.swap_id === swapId).skipped, "awaiting_handover_check");
    delete sw.handover_checked;
    sw.funding_intent_recorded = true;
    sw.funded_txid = "f2".repeat(32);
    w.clock += 5;
    r = await w.exec.tickActiveSwaps(w.clock);
    assert.notEqual(r.results.find((x) => x.swap_id === swapId).skipped, "awaiting_handover_check", JSON.stringify(r.results));
    assert.ok(w.ticks >= 1, "the funded legacy swap is ticked");
    assert.equal(w.fundCalls, 0, "and never funded again");
    await w.exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("2c. sell-noid: a taker who cancels after the bundle ends the swap aborted, its reservation released, nothing funded, no tick", async () => {
  const dir = makeTempDir();
  try {
    const w = await upToBundle(dir, { reservation: true });
    w.clock += 5;
    await w.exec.tickActiveSwaps(w.clock);
    await w.send(w.taker.cancel("user", w.clock));
    for (let i = 0; i < 2; i++) {
      w.clock += 5;
      await w.exec.tickActiveSwaps(w.clock);
    }
    await new Promise((r) => setImmediate(r));
    const sw = w.exec.state.activeSwaps[w.swapId];
    assert.equal(sw.terminal_phase, "aborted");
    assert.equal(w.fundCalls, 0);
    assert.equal(w.ticks, 0);
    assert.deepEqual(w.released, [{ id: w.swapId, outcome: "aborted" }]);
    assert.equal(w.exec.activeSwapCount(), 0);
    assert.equal(w.exec.state.halted, false);
    await w.exec.stop();
  } finally {
    rmrf(dir);
  }
});

// ------------------------------------------------------------------ 3. Full Mocked E2E buy-noid + ETH Nonce Serialization

test("3. Full E2E buy-noid with serialized ETH nonce queue across concurrent counter-locks", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const takerSk = N.generateSecretKey();
    const takerPub = N.getPublicKey(takerSk);
    const relay = makeRelayMock();
    let clock = BASE_NOW;

    const quote = makeQuoteItem({
      quote_id: "eth-eth-buy-t0-abcdef012345",
      side: "buy-noid",
      noid_micro: "1500000",
      quote_units: "150000000000000",
    });
    const hashlockHex = "b2".repeat(32);
    let lockCalls = 0;
    let claimCalls = 0;
    let tickStep = 0;

    const exec = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => clock,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: {
        maxSwapNoidMicro: "5000000",
        maxHourlyNoidOutflowMicro: "10000000",
        maxDailyNoidOutflowMicro: "20000000",
        maxHourlyQuoteOutflowByAsset: { ETH: "500000000000000" },
        maxDailyQuoteOutflowByAsset: { ETH: "1000000000000000" },
      },
      buyCapConfig: {
        maxSingleBuyNoidMicro: "5000000",
        maxDailyBuyNoidMicro: "10000000",
      },
      readQuotes: () => makeQuoteSnapshot({ now: clock, quotes: [quote] }),
      relay,
      ethVerify: verifyEthEip191,
      adapters: makeLiveAdapters({
        walletSetup: async () => ({ bob_counter_addr: MAKER_ETH_SWAP.address }),
        signMessage: async (args) => signEthEip191(args.text, MAKER_ETH_SWAP.priv),
        readTip: async () => 1000,
        joinBob: async (_args, swap) => {
          const text = fs.readFileSync(swap.bundle_file, "utf8");
          return { exit_code: 0, digest: sha256Hex(text) };
        },
        checkBobReady: async () => ({ depositCovered: true, approvalInForce: true }),
        tickSwap: async () => {
          tickStep += 1;
          if (tickStep === 1) return { phase: "noid_funded", action: "LockEth" };
          if (tickStep === 2) return { phase: "eth_claimed", action: "ClaimNoid" };
          return { phase: "settled", action: "Wait" };
        },
        lockCounter: async () => {
          lockCalls += 1;
          return { txHash: "0x" + "c2".repeat(32) };
        },
        claimNoid: async () => {
          claimCalls += 1;
          return { txid: "d2".repeat(32) };
        },
      }),
    });

    await exec.start(clock);
    const pollRes = await exec.pollQuotes(clock);
    assert.equal(pollRes.ok, true);
    const orderD = pollRes.published[0].order_d;

    // Taker is Alice on buy-noid!
    const taker = new HV2.HandoverV2({
      maker: false,
      order: {
        d: orderD,
        pubkey: exec.makerPub,
        side: "buy-noid",
        chain: "eth",
        network: "sepolia",
        asset: "ETH",
        noid_micro: quote.noid_micro,
        quote_units: quote.quote_units,
        maker_noid: MAKER_NOID,
        maker_quote_addr: MAKER_ETH.address,
      },
      ourKey: takerPub,
      own: { noidPayout: TAKER_NOID, counterPayout: TAKER_ETH.address },
      ethVerify: verifyEthEip191,
      minTakePowBits: 16,
      sessionsDir: path.join(dir, "taker-sessions"),
    });
    taker.fact("nothing_funded", true, clock);
    const tStart = taker.start(clock);
    const swapId = taker.snapshot().swapId;

    let wrapCursor = 0;
    const sendTakerOut = async (out) => {
      for (const m of out.send) {
        clock += 1;
        const { wrap } = HV2.wrapMessageV2(m.content, takerSk, m.to, { now: clock, backdateS: 0 });
        await exec.handleGiftwrap(wrap, clock);
      }
    };
    const pump = async () => {
      while (wrapCursor < relay.wraps.length) {
        const w = relay.wraps[wrapCursor++];
        const u = HV2.unwrapMessageV2(w, takerSk);
        assert.equal(u.ok, true);
        clock += 1;
        const out = taker.receive({ from: u.author, content: u.content, at: clock });
        await sendTakerOut(out);
        for (const a of out.actions) {
          if (a.action === "wallet_setup") {
            const o2 = taker.helperResult(
              "wallet_setup_alice",
              { alice_noid: TAKER_NOID_2, alice_counter_addr: TAKER_ETH_2.address },
              clock,
            );
            await sendTakerOut(o2);
            for (const a2 of o2.actions) {
              if (a2.action === "prepare_alice") {
                const b = buildEthBundle({
                  hashlockHex,
                  hCreate: 1010,
                  fillNoidMicro: a2.args.fill_noid_micro,
                  lockedQuoteUnits: a2.args.locked_quote_units,
                  aliceNoid: TAKER_NOID_2,
                  bobNoid: a2.args.bob_noid,
                  aliceEth: TAKER_ETH_2.address,
                  bobEth: a2.args.bob_counter_addr,
                });
                const o3 = taker.helperResult("prepare_alice", { bundle_text: b.text, digest: b.digest }, clock);
                await sendTakerOut(o3);
              }
            }
          } else if (a.action === "record_handover_check") {
            const o2 = taker.fact("funding_sent", { txid: "99".repeat(32) }, clock);
            await sendTakerOut(o2);
          }
        }
      }
    };

    await sendTakerOut(tStart);
    await pump();

    assert.equal(exec.state.activeSwaps[swapId].phase, "watching");
    assert.equal(exec.state.activeSwaps[swapId].hashlock, hashlockHex);

    // Verify serialized ETH nonce queue strictly serializes overlapping ETH broadcasts.
    const order = [];
    await Promise.all([
      exec.enqueueEthTx(async () => {
        order.push("start-1");
        await new Promise((r) => setTimeout(r, 15));
        order.push("end-1");
      }),
      exec.enqueueEthTx(async () => {
        order.push("start-2");
        await new Promise((r) => setTimeout(r, 5));
        order.push("end-2");
      }),
    ]);
    assert.deepEqual(order, ["start-1", "end-1", "start-2", "end-2"]);
    assert.equal(exec.ethTxMaxConcurrentObserved, 1);

    // Tick 1: LockEth -> Tick 2: ClaimNoid -> Tick 3: Settled
    clock += 10;
    await exec.tickActiveSwaps(clock);
    assert.equal(lockCalls, 1);
    assert.equal(exec.state.activeSwaps[swapId].counter_lock_recorded, true);
    assert.ok(exec.state.fundedHashlocks[hashlockHex]);

    clock += 10;
    await exec.tickActiveSwaps(clock);
    assert.equal(claimCalls, 1);

    clock += 10;
    await exec.tickActiveSwaps(clock);
    assert.equal(exec.state.activeSwaps[swapId].terminal_phase, "settled");

    const outflow = exec.computeRollingOutflow(clock);
    assert.equal(outflow.hourlyQuoteByAsset.ETH, 150_000_000_000_000n);
    assert.equal(exec.buyCaps.rollingUsed(clock), 1_500_000n);

    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

// ------------------------------------------------------------------ 4. Miner Auto-Sell Preset (#4)

test("4. Miner Auto-Sell preset publishes sell-noid only, skips buy-noid quotes, and declines buy-noid takes", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const takerSk = N.generateSecretKey();
    const relay = makeRelayMock();

    const sellQ = makeQuoteItem({ quote_id: "eth-eth-sell-t0-111111111111", side: "sell-noid", quote_units: "101000000000000" });
    const buyQ = makeQuoteItem({ quote_id: "eth-eth-buy-t0-222222222222", side: "buy-noid", quote_units: "99000000000000" });

    const exec = new MakerExecutor({
      live: true,
      preset: "miner-auto-sell",
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => BASE_NOW,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: DEFAULT_LIVE_LIMITS,
      readQuotes: () => makeQuoteSnapshot({ quotes: [sellQ, buyQ] }),
      relay,
      ethVerify: verifyEthEip191,
      adapters: makeLiveAdapters(),
    });

    await exec.start(BASE_NOW);
    const pollRes = await exec.pollQuotes(BASE_NOW);
    assert.equal(pollRes.ok, true);
    assert.equal(pollRes.published.length, 1);
    assert.equal(pollRes.published[0].quote_id, sellQ.quote_id);
    assert.equal(relay.orders.length, 1);
    assert.equal(exec.state.quoteMap[buyQ.quote_id], undefined);

    // Even if a buy-noid quote entry existed in quoteMap, a buy-noid take must be declined.
    const buyD = ob.newOrderId();
    exec.state.quoteMap[buyQ.quote_id] = {
      d: buyD,
      side: "buy-noid",
      chain: "eth",
      network: "sepolia",
      asset: "ETH",
      contract_version: 2,
      noid_micro: buyQ.noid_micro,
      quote_units: buyQ.quote_units,
      maker_noid: MAKER_NOID,
      maker_quote_addr: MAKER_ETH.address,
      expires_at: BASE_NOW + 3600,
      created_at: BASE_NOW,
      last_created_at: BASE_NOW,
      event_ids: [],
      status: "open",
    };

    const { wrap } = makeSignedTakeWrap({
      takerSk,
      makerPub: exec.makerPub,
      orderD: buyD,
      side: "buy-noid",
    });
    const res = await exec.handleGiftwrap(wrap, BASE_NOW + 1);
    assert.equal(res.declined, "closed");
    const replies = unwrapLatestFor(relay.wraps, takerSk);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].msg.type, "decline");
    assert.equal(replies[0].msg.body.reason, "closed");

    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

// ------------------------------------------------------------------ 5. Crash-Restart, Lockfile & Anti-Double-Fund

test("5a. Single-instance 0600 lockfile refuses second instance and refuses symlinked lockfile", () => {
  const dir = makeTempDir();
  try {
    const lock1 = stateStore.acquireExecutorLock(dir, { now: () => BASE_NOW });
    const st = fs.lstatSync(lock1.lockPath);
    assert.equal(st.mode & 0o777, 0o600);

    // Second instance fails closed with LOCK_HELD
    assert.throws(
      () => stateStore.acquireExecutorLock(dir, { now: () => BASE_NOW + 1 }),
      (err) => err && err.code === "LOCK_HELD",
    );

    // Even with allowStaleReclaim=true, live PID refuses reclaim
    assert.throws(
      () => stateStore.acquireExecutorLock(dir, { allowStaleReclaim: true, now: () => BASE_NOW + 1 }),
      (err) => err && err.code === "LOCK_HELD",
    );

    lock1.release();
    assert.equal(fs.existsSync(lock1.lockPath), false);

    // Symlinked lockfile is strictly refused
    const target = path.join(dir, "decoy.txt");
    fs.writeFileSync(target, "decoy");
    fs.symlinkSync(target, path.join(dir, stateStore.LOCK_FILENAME));
    assert.throws(
      () => stateStore.acquireExecutorLock(dir, { allowStaleReclaim: true, now: () => BASE_NOW + 2 }),
      (err) => err && err.code === "SYMLINK_REFUSED",
    );
  } finally {
    rmrf(dir);
  }
});

test("5b. Crash right after fund-htlc tombstone -> restart enters active-swap-first recovery, blocks new quotes/takes, retries pending without double-fund, then resumes", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const takerSk1 = N.generateSecretKey();
    const takerSk2 = N.generateSecretKey();
    const relay = makeRelayMock();
    let clock = BASE_NOW;

    const quote = makeQuoteItem({ quote_id: "eth-eth-sell-t0-crash0000001" });
    const hashlockHex = "c3".repeat(32);
    const swapId1 = HV2.newSwapId();
    const retryTxid = "aa".repeat(32);

    // Instance 1: publish quote, simulate swap reaching funding tombstone, then crash BEFORE txid recorded!
    const exec1 = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => clock,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      vaultPath: path.join(dir, "vault.json"),
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: DEFAULT_LIVE_LIMITS,
      readQuotes: () => makeQuoteSnapshot({ now: clock, quotes: [quote] }),
      relay,
      ethVerify: verifyEthEip191,
      adapters: makeLiveAdapters(),
    });

    await exec1.start(clock);
    const p1 = await exec1.pollQuotes(clock);
    const orderD = p1.published[0].order_d;

    exec1.state.activeSwaps[swapId1] = {
      swap_id: swapId1,
      order_d: orderD,
      quote_id: quote.quote_id,
      side: "sell-noid",
      chain: "eth",
      network: "sepolia",
      asset: "ETH",
      fill_noid_micro: quote.noid_micro,
      locked_quote_units: quote.quote_units,
      taker_pubkey: N.getPublicKey(takerSk1),
      role: "alice",
      phase: "checked",
      terminal_phase: null,
      handover_snapshot: null,
      order_snapshot: null,
      session_dir: path.join(dir, "sessions", swapId1),
      swap_file: path.join(dir, "sessions", swapId1, `${swapId1}.swap.json`),
      swap_file_ready: true,
      bundle_file: path.join(dir, "sessions", swapId1, `${swapId1}.bundle.json`),
      vault_path: path.join(dir, "vault.json"),
      hashlock: hashlockHex,
      funding_intent_recorded: false,
      funded_txid: null,
      counter_lock_recorded: false,
      counter_lock_txid: null,
      board_stopped: false,
      board_released: false,
      unstarted_spends_revoked: false,
      created_at: clock,
      updated_at: clock,
      pre_restart: false,
    };
    // Persist tombstone BEFORE simulated crash (no funded_txid yet).
    exec1.reserveFundingOnce(swapId1, hashlockHex, "fund_htlc", clock);
    await exec1.stop();

    // Instance 2: restart from persisted state!
    let freshFundCalls = 0;
    let retryPendingCalls = 0;
    let tickCount = 0;
    const relay2 = makeRelayMock();
    const quote2 = makeQuoteItem({ quote_id: "eth-eth-sell-t0-post00000002" });

    const exec2 = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => clock,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      vaultPath: path.join(dir, "vault.json"),
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: DEFAULT_LIVE_LIMITS,
      readQuotes: () => makeQuoteSnapshot({ now: clock, quotes: [quote, quote2] }),
      relay: relay2,
      ethVerify: verifyEthEip191,
      adapters: makeLiveAdapters({
        fundHtlc: async ({ retryPending }) => {
          if (retryPending) {
            retryPendingCalls += 1;
            return { txid: retryTxid };
          }
          freshFundCalls += 1;
          return { txid: "ff".repeat(32) };
        },
        tickSwap: async () => {
          tickCount += 1;
          if (tickCount === 1) return { phase: "noid_funded", action: "Wait" };
          return { phase: "settled", action: "Wait" };
        },
      }),
    });

    await exec2.start(clock + 5);
    assert.equal(exec2.recoveryPending, true, "must enter active-swap-first recovery mode");
    assert.equal(exec2.state.activeSwaps[swapId1].pre_restart, true);

    // While recoveryPending === true: pollQuotes withdraws stale pre-crash open quote and MUST NOT publish any open quotes.
    const pollDuringRec = await exec2.pollQuotes(clock + 6);
    assert.equal(pollDuringRec.recoveryPending, true);
    assert.equal(pollDuringRec.published.length, 0);
    assert.equal(pollDuringRec.withdrawn.length, 1);
    assert.equal(
      relay2.orders.filter((ev) => N.oneTag(ev, "status") === "open").length,
      0,
      "must publish zero open quotes during recoveryPending",
    );
    assert.equal(
      relay2.orders.filter((ev) => N.oneTag(ev, "status") === "closed").length,
      1,
      "must withdraw stale pre-crash open quote during recoveryPending",
    );

    // While recoveryPending === true: new incoming take MUST be declined ("busy").
    const { wrap: blockedTake } = makeSignedTakeWrap({
      takerSk: takerSk2,
      makerPub: exec2.makerPub,
      orderD,
      now: clock + 7,
    });
    const blockedRes = await exec2.handleGiftwrap(blockedTake, clock + 7);
    assert.equal(blockedRes.declined, "busy");

    // Tick 1: retries pending ONLY (never fresh fund-htlc!), records txid.
    await exec2.tickActiveSwaps(clock + 10);
    assert.equal(freshFundCalls, 0, "must NEVER call fresh fundHtlc on restart");
    assert.equal(retryPendingCalls, 1, "must call retryPending once");
    assert.equal(exec2.state.activeSwaps[swapId1].funded_txid, retryTxid);
    assert.equal(exec2.recoveryPending, true);

    // Tick 2: pre-restart swap settles -> recoveryPending clears!
    await exec2.tickActiveSwaps(clock + 20);
    assert.equal(exec2.state.activeSwaps[swapId1].terminal_phase, "settled");
    assert.equal(exec2.recoveryPending, false, "recoveryPending must clear once all pre_restart swaps terminate");

    // Now pollQuotes publishes both quote (fresh d, clean event_ids) and quote2, and new takes are accepted!
    const pollAfterRec = await exec2.pollQuotes(clock + 25);
    assert.equal(pollAfterRec.ok, true);
    assert.equal(pollAfterRec.published.length, 2);
    const pubQ2 = pollAfterRec.published.find((p) => p.quote_id === quote2.quote_id);
    assert.ok(pubQ2);
    // [LOW-1] Re-opening previously closed quote_id mints a fresh `d` and does not inherit prior `event_ids`.
    const reopenedQ1 = exec2.state.quoteMap[quote.quote_id];
    assert.notEqual(reopenedQ1.d, orderD);
    assert.equal(reopenedQ1.event_ids.length, 1);
    const orderD2 = pubQ2.order_d;

    const { wrap: okTake } = makeSignedTakeWrap({
      takerSk: takerSk2,
      makerPub: exec2.makerPub,
      orderD: orderD2,
      now: clock + 26,
    });
    const okRes = await exec2.handleGiftwrap(okTake, clock + 26);
    assert.equal(okRes.accepted, true);

    await exec2.stop();
  } finally {
    rmrf(dir);
  }
});

test("5c. Explicit double-fund attack blocked fail-closed by both swapId AND reused hashlock across a brand-new swapId", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const relay = makeRelayMock();
    const exec = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => BASE_NOW,
      powBits: 0,
      limits: DEFAULT_LIVE_LIMITS,
      relay,
      adapters: makeLiveAdapters(),
    });
    await exec.start(BASE_NOW);

    const swapA = HV2.newSwapId();
    const swapB = HV2.newSwapId();
    const sharedHashlock = "d4".repeat(32);

    exec.reserveFundingOnce(swapA, sharedHashlock, "fund_htlc", BASE_NOW);

    // Replaying exact same swapId fails closed
    assert.throws(
      () => exec.reserveFundingOnce(swapA, "e5".repeat(32), "fund_htlc", BASE_NOW + 1),
      (err) => err && err.code === "DOUBLE_FUND_BLOCKED",
    );

    // Reusing the SAME hashlock under a brand-new swapId (even with uppercase 0x prefix!) fails closed
    assert.throws(
      () => exec.reserveFundingOnce(swapB, "0x" + sharedHashlock.toUpperCase(), "fund_htlc", BASE_NOW + 2),
      (err) => err && err.code === "DOUBLE_FUND_BLOCKED",
    );
    assert.throws(
      () => exec.reserveFundingOnce(swapB, sharedHashlock, "lock_counter", BASE_NOW + 3),
      (err) => err && err.code === "DOUBLE_FUND_BLOCKED",
    );

    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

// ------------------------------------------------------------------ 6. Hard Circuit Breakers

test("6a. Per-swap ceiling, rolling hourly/daily outflow caps (immune to clock-back glitch), and maxConcurrentSwaps", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const takerSk1 = N.generateSecretKey();
    const takerSk2 = N.generateSecretKey();
    const takerSk3 = N.generateSecretKey();
    const relay = makeRelayMock();
    let clock = BASE_NOW;

    const qSmall = makeQuoteItem({
      quote_id: "eth-eth-sell-t0-cap100000001",
      noid_micro: "1000000",
      quote_units: "100000000000000",
      expires_at: BASE_NOW + 86_400,
    });

    const exec = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => clock,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: {
        maxSwapNoidMicro: "1500000",
        maxHourlyNoidOutflowMicro: "1000000",
        maxDailyNoidOutflowMicro: "2000000",
        maxConcurrentSwaps: 1,
        maxQuoteAgeS: 3600,
      },
      readQuotes: () => makeQuoteSnapshot({ now: clock, quotes: [qSmall] }),
      relay,
      ethVerify: verifyEthEip191,
      adapters: makeLiveAdapters(),
    });

    await exec.start(clock);
    const pollRes = await exec.pollQuotes(clock);
    const orderD = pollRes.published[0].order_d;

    // 1. Per-swap ceiling check on oversized quote manually present in quoteMap
    const bigD = ob.newOrderId();
    exec.state.quoteMap["eth-eth-sell-t0-oversize0001"] = {
      d: bigD,
      side: "sell-noid",
      chain: "eth",
      network: "sepolia",
      asset: "ETH",
      contract_version: 2,
      noid_micro: "2000000",
      quote_units: "200000000000000",
      maker_noid: MAKER_NOID,
      maker_quote_addr: MAKER_ETH.address,
      expires_at: clock + 3600,
      created_at: clock,
      last_created_at: clock,
      event_ids: [],
      status: "open",
    };
    const { wrap: bigWrap } = makeSignedTakeWrap({
      takerSk: takerSk1,
      makerPub: exec.makerPub,
      orderD: bigD,
      fillNoidMicro: "2000000",
      quoteUnits: "200000000000000",
      now: clock,
    });
    assert.equal((await exec.handleGiftwrap(bigWrap, clock)).declined, "cap_exceeded");

    // 2. Accept 1st fill (1_000_000 micro-NOID) -> fills maxConcurrentSwaps=1 AND hourly cap=1_000_000
    const { wrap: w1, swapId: sid1 } = makeSignedTakeWrap({
      takerSk: takerSk1,
      makerPub: exec.makerPub,
      orderD,
      fillNoidMicro: "1000000",
      quoteUnits: "100000000000000",
      now: clock,
    });
    assert.equal((await exec.handleGiftwrap(w1, clock)).accepted, true);

    // Re-open quote to test concurrent take rejection
    exec.state.quoteMap[qSmall.quote_id].status = "open";

    // 3. Second concurrent take while 1st swap is active -> declined ("busy") by maxConcurrentSwaps=1
    const { wrap: wBusy } = makeSignedTakeWrap({
      takerSk: takerSk2,
      makerPub: exec.makerPub,
      orderD,
      fillNoidMicro: "1000000",
      quoteUnits: "100000000000000",
      now: clock + 1,
    });
    assert.equal((await exec.handleGiftwrap(wBusy, clock + 1)).declined, "busy");

    // Record funding + settle swap 1 so concurrency drops to 0, leaving hourly outflow = 1_000_000
    exec.reserveFundingOnce(sid1, "f1".repeat(32), "fund_htlc", clock + 2);
    await exec._finalizeSwapTerminal(exec.state.activeSwaps[sid1], "settled", clock + 3);
    exec.state.quoteMap[qSmall.quote_id].status = "open";

    // 4. Within 3600s -> hourly cap blocks 2nd fill ("cap_exceeded")
    const { wrap: wHourBlock } = makeSignedTakeWrap({
      takerSk: takerSk2,
      makerPub: exec.makerPub,
      orderD,
      fillNoidMicro: "1000000",
      quoteUnits: "100000000000000",
      now: clock + 100,
    });
    assert.equal((await exec.handleGiftwrap(wHourBlock, clock + 100)).declined, "cap_exceeded");

    // Backward clock glitch must NEVER wipe rolling usage!
    const glitchOutflow = exec.computeRollingOutflow(clock - 5000);
    assert.equal(glitchOutflow.hourlyNoidMicro, 1_000_000n);
    assert.equal(glitchOutflow.dailyNoidMicro, 1_000_000n);

    // 5. Advance past 3600s -> hourly cap resets, 2nd fill succeeds (daily now reaches 2_000_000)
    clock += 3700;
    exec.state.quoteMap[qSmall.quote_id].expires_at = clock + 86_400;
    exec.state.quoteMap[qSmall.quote_id].snapshot_generated_at = clock;
    exec.lastQuoteGeneratedAt = clock;
    const { wrap: w2, swapId: sid2 } = makeSignedTakeWrap({
      takerSk: takerSk2,
      makerPub: exec.makerPub,
      orderD,
      fillNoidMicro: "1000000",
      quoteUnits: "100000000000000",
      now: clock,
    });
    assert.equal((await exec.handleGiftwrap(w2, clock)).accepted, true);
    exec.reserveFundingOnce(sid2, "f2".repeat(32), "fund_htlc", clock + 2);
    await exec._finalizeSwapTerminal(exec.state.activeSwaps[sid2], "settled", clock + 3);
    exec.state.quoteMap[qSmall.quote_id].status = "open";

    // 6. Advance another 3700s (hourly resets again, STILL within 86400s) -> daily cap (2_000_000) blocks 3rd fill!
    clock += 3700;
    exec.state.quoteMap[qSmall.quote_id].expires_at = clock + 86_400;
    exec.state.quoteMap[qSmall.quote_id].snapshot_generated_at = clock;
    exec.lastQuoteGeneratedAt = clock;
    const { wrap: wDayBlock } = makeSignedTakeWrap({
      takerSk: takerSk3,
      makerPub: exec.makerPub,
      orderD,
      fillNoidMicro: "1000000",
      quoteUnits: "100000000000000",
      now: clock,
    });
    assert.equal((await exec.handleGiftwrap(wDayBlock, clock)).declined, "cap_exceeded");

    // 7. Advance past 86400s from swap 1 -> daily cap frees up and 3rd fill succeeds!
    clock = BASE_NOW + 86_500;
    exec.state.quoteMap[qSmall.quote_id].expires_at = clock + 3600;
    exec.state.quoteMap[qSmall.quote_id].snapshot_generated_at = clock;
    exec.lastQuoteGeneratedAt = clock;
    const { wrap: w3 } = makeSignedTakeWrap({
      takerSk: takerSk3,
      makerPub: exec.makerPub,
      orderD,
      fillNoidMicro: "1000000",
      quoteUnits: "100000000000000",
      now: clock,
    });
    assert.equal((await exec.handleGiftwrap(w3, clock)).accepted, true);

    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("6b. Consecutive errors, stale price feed, and snapshot halted=true each halt and withdraw ALL quotes without deleting closed tombstone", async () => {
  // Sub-case A: Consecutive settlement/RPC errors
  {
    const dir = makeTempDir();
    try {
      const makerSk = N.generateSecretKey();
      const relay = makeRelayMock();
      let clock = BASE_NOW;
      const q = makeQuoteItem({ quote_id: "eth-eth-sell-t0-err000000001" });

      const exec = new MakerExecutor({
        live: true,
        stateDir: dir,
        nostrSecret: makerSk,
        now: () => clock,
        powBits: 0,
        addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
        limits: { ...DEFAULT_LIVE_LIMITS, maxConsecutiveErrors: 3 },
        readQuotes: () => makeQuoteSnapshot({ now: clock, quotes: [q] }),
        relay,
        adapters: makeLiveAdapters({
          tickSwap: async () => {
            throw new Error("engine refused: tick produced an inconsistent swap file");
          },
        }),
      });

      await exec.start(clock);
      await exec.pollQuotes(clock);
      const openEventId = relay.orders[0].id;

      // Seed an active swap to trigger 3 consecutive tickSwap errors
      const sid = HV2.newSwapId();
      exec.state.activeSwaps[sid] = {
        swap_id: sid,
        order_d: exec.state.quoteMap[q.quote_id].d,
        quote_id: q.quote_id,
        side: "sell-noid",
        chain: "eth",
        network: "sepolia",
        asset: "ETH",
        fill_noid_micro: q.noid_micro,
        locked_quote_units: q.quote_units,
        taker_pubkey: "ab".repeat(32),
        role: "alice",
        phase: "watching",
        terminal_phase: null,
        handover_snapshot: null,
        order_snapshot: null,
        session_dir: null,
        swap_file: path.join(dir, `${sid}.swap.json`),
        swap_file_ready: true,
        bundle_file: null,
        vault_path: null,
        hashlock: null,
        funding_intent_recorded: false,
        funded_txid: null,
        counter_lock_recorded: false,
        counter_lock_txid: null,
        board_stopped: false,
        board_released: false,
        unstarted_spends_revoked: false,
        created_at: clock,
        updated_at: clock,
        pre_restart: false,
      };

      await exec.tickActiveSwaps(clock + 1);
      assert.equal(exec.state.halted, false);
      await exec.tickActiveSwaps(clock + 2);
      assert.equal(exec.state.halted, false);
      await exec.tickActiveSwaps(clock + 3);
      assert.equal(exec.state.halted, true);
      assert.ok(exec.state.haltReasons.includes("CONSECUTIVE_ERRORS"));

      // Verify closed tombstone + NIP-09 deletion excluding the closed tombstone ID!
      assert.equal(relay.orders.length, 2);
      const closedEv = relay.orders[1];
      assert.equal(N.oneTag(closedEv, "status"), "closed");
      assert.ok(closedEv.created_at > relay.orders[0].created_at);
      assert.equal(relay.deletes.length, 1);
      const delETags = N.tagsNamed(relay.deletes[0], "e").map((x) => x[0]);
      assert.ok(delETags.includes(openEventId), "NIP-09 must reference prior open event");
      assert.ok(!delETags.includes(closedEv.id), "NIP-09 must NEVER delete the closed tombstone");

      await exec.stop();
    } finally {
      rmrf(dir);
    }
  }

  // Sub-case B: Stale price feed -> immediate halt + withdraw all
  {
    const dir = makeTempDir();
    try {
      const makerSk = N.generateSecretKey();
      const relay = makeRelayMock();
      let clock = BASE_NOW;
      let snapTs = BASE_NOW;
      const q = makeQuoteItem({ quote_id: "eth-eth-sell-t0-stale0000001" });

      const exec = new MakerExecutor({
        live: true,
        stateDir: dir,
        nostrSecret: makerSk,
        now: () => clock,
        powBits: 0,
        addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
        limits: { ...DEFAULT_LIVE_LIMITS, maxQuoteAgeS: 60 },
        readQuotes: () => makeQuoteSnapshot({ now: snapTs, quotes: [q] }),
        relay,
        adapters: makeLiveAdapters(),
      });

      await exec.start(clock);
      await exec.pollQuotes(clock);
      assert.equal(exec.state.quoteMap[q.quote_id].status, "open");

      // Advance clock 120s while snapshot generated_at stays stale
      clock += 120;
      const staleRes = await exec.pollQuotes(clock);
      assert.equal(staleRes.ok, false);
      assert.equal(staleRes.code, "SNAPSHOT_STALE", "an old snapshot (the producer stopped) withdraws and waits (soak D2)");
      assert.equal(exec.state.halted, false);
      assert.equal(exec.state.quoteMap[q.quote_id].status, "closed");
      assert.equal(relay.deletes.length, 1);
      // a fresh snapshot resumes
      snapTs = clock;
      const fresh = await exec.pollQuotes(clock);
      assert.equal(fresh.ok, true);
      assert.equal(exec.waiting, null);
      // a snapshot from the future is a clock problem: that still halts
      snapTs = clock + 400;
      const skew = await exec.pollQuotes(clock);
      assert.equal(skew.code, "STALE_PRICE_FEED");
      assert.equal(exec.state.halted, true);

      await exec.stop();
    } finally {
      rmrf(dir);
    }
  }

  // Sub-case C: Upstream snapshot halted=true -> immediate halt + withdraw all
  {
    const dir = makeTempDir();
    try {
      const makerSk = N.generateSecretKey();
      const relay = makeRelayMock();
      let clock = BASE_NOW;
      let upstreamHalted = false;
      const q = makeQuoteItem({ quote_id: "eth-eth-sell-t0-halt00000001" });

      const exec = new MakerExecutor({
        live: true,
        stateDir: dir,
        nostrSecret: makerSk,
        now: () => clock,
        powBits: 0,
        addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
        limits: DEFAULT_LIVE_LIMITS,
        readQuotes: () =>
          upstreamHalted
            ? makeQuoteSnapshot({ now: clock, halted: true, halt_reasons: ["price_divergence"], quotes: [] })
            : makeQuoteSnapshot({ now: clock, quotes: [q] }),
        relay,
        adapters: makeLiveAdapters(),
      });

      await exec.start(clock);
      await exec.pollQuotes(clock);
      assert.equal(exec.state.quoteMap[q.quote_id].status, "open");

      upstreamHalted = true;
      clock += 5;
      const haltRes = await exec.pollQuotes(clock);
      assert.equal(haltRes.ok, false);
      assert.equal(haltRes.code, "PRODUCER_PAUSED", "the producer's own halt waits (soak D2)");
      assert.equal(exec.state.halted, false);
      assert.deepEqual(exec.waiting.reasons, ["price_divergence"]);
      assert.equal(exec.state.quoteMap[q.quote_id].status, "closed");
      assert.equal(relay.deletes.length, 1);

      await exec.stop();
    } finally {
      rmrf(dir);
    }
  }
});

// ------------------------------------------------------------------ 7. Hostile Take Rejection & Unpinned Mainnet Fail-Closed

test("7. Hostile takes: zero-PoW & foreign order_d silent drop, tampered sig + ghost cooldown, unpinned mainnet fail-closed", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const attackerSk = N.generateSecretKey();
    const attackerPub = N.getPublicKey(attackerSk);
    const relay = makeRelayMock();
    let clock = BASE_NOW;

    const q = makeQuoteItem({ quote_id: "eth-eth-sell-t0-hostile00001" });

    const exec = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => clock,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      allowProduction: true,
      pinnedPrograms: { devnet: SOL_DEVNET_PROG },
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: DEFAULT_LIVE_LIMITS,
      readQuotes: () => makeQuoteSnapshot({ now: clock, quotes: [q] }),
      relay,
      ethVerify: verifyEthEip191,
      adapters: makeLiveAdapters(),
    });

    await exec.start(clock);
    const pollRes = await exec.pollQuotes(clock);
    const orderD = pollRes.published[0].order_d;

    // 7a. Zero/low PoW take silently dropped (zero decline, zero TakerGuard slot consumed)
    const { wrap: lowPowWrap } = makeSignedTakeWrap({
      takerSk: attackerSk,
      makerPub: exec.makerPub,
      orderD,
      badPowNonce: "0",
      now: clock,
    });
    const lowPowRes = await exec.handleGiftwrap(lowPowWrap, clock);
    assert.equal(lowPowRes.dropped, "invalid_pow");
    assert.equal(relay.wraps.length, 0, "low-PoW take must not trigger a decline wrap");
    assert.equal(exec.takerGuard.size, 0, "low-PoW take must not consume TakerGuard slots");

    // 7b. Foreign order_d silently dropped (zero decline, zero TakerGuard slot consumed)
    const foreignD = "deadbeef".repeat(4);
    const { wrap: foreignWrap } = makeSignedTakeWrap({
      takerSk: attackerSk,
      makerPub: exec.makerPub,
      orderD: foreignD,
      now: clock,
    });
    const foreignRes = await exec.handleGiftwrap(foreignWrap, clock);
    assert.equal(foreignRes.dropped, "foreign_order_d");
    assert.equal(relay.wraps.length, 0);
    assert.equal(exec.takerGuard.size, 0);

    // 7c. Tampered counterparty signature rejected + TakerGuard ghost cooldown enforced!
    const { wrap: realTake, swapId } = makeSignedTakeWrap({
      takerSk: attackerSk,
      makerPub: exec.makerPub,
      orderD,
      now: clock,
    });
    const acceptRes = await exec.handleGiftwrap(realTake, clock);
    assert.equal(acceptRes.accepted, true);

    // Send bob_addresses signed by WRONG key (tampered signature)
    const bogusSig = signEthEip191("no1d-swap-v2 wrong-text", TAKER_ETH_2.priv);
    const badAddrContent = HV2.serializeMessageV2({
      swap: swapId,
      taker: attackerPub,
      seq: 2,
      type: "bob_addresses",
      body: {
        bob_noid: TAKER_NOID,
        bob_counter_addr: TAKER_ETH.address,
        sig: bogusSig,
      },
    });
    const { wrap: badAddrWrap } = HV2.wrapMessageV2(badAddrContent, attackerSk, exec.makerPub, {
      now: clock + 2,
      backdateS: 0,
    });
    await exec.handleGiftwrap(badAddrWrap, clock + 2);

    assert.equal(exec.state.activeSwaps[swapId].terminal_phase, "aborted");
    const guardStatus = exec.takerGuard.status(attackerPub, clock + 2);
    assert.equal(guardStatus.ghostCount, 1);
    assert.equal(guardStatus.coolingDown, true);

    // Subsequent take from the ghosted attacker during cooldown is declined ("rate_limited")
    exec.state.quoteMap[q.quote_id].status = "open";
    const { wrap: retryTake } = makeSignedTakeWrap({
      takerSk: attackerSk,
      makerPub: exec.makerPub,
      orderD,
      now: clock + 10,
    });
    const cooledRes = await exec.handleGiftwrap(retryTake, clock + 10);
    assert.equal(cooledRes.declined, "rate_limited");

    // 7d. Production opt-in gate (sol/mainnet, btc/mainnet without allowProduction) + unpinned network (sol/localnet) fail closed!
    for (const [chain, network, asset] of [
      ["sol", "mainnet", "SOL"],
      ["btc", "mainnet", "BTC"],
    ]) {
      const gateNoOptIn = HV2.validateProductionGate({ chain, network, asset }, {});
      assert.equal(gateNoOptIn.ok, false, `${chain}/${network} without allowProduction must fail closed`);
      assert.equal(gateNoOptIn.code, "PRODUCTION_OPT_IN_REQUIRED");
    }

    // Unpinned sol/localnet (not in exec.pinnedPrograms) fails closed at both validateProductionGate and handleGiftwrap!
    const unpinnedSolGate = HV2.validateProductionGate(
      { chain: "sol", network: "localnet", asset: "SOL" },
      { allowProduction: true, pinnedPrograms: { devnet: SOL_DEVNET_PROG } },
    );
    assert.equal(unpinnedSolGate.ok, false, "unpinned sol/localnet must fail closed");
    assert.equal(unpinnedSolGate.code, "UNPINNED_PROGRAM");

    const unpinnedD = ob.newOrderId();
    const qid = "sol-sol-sell-t0-unpinned0001";
    exec.state.quoteMap[qid] = {
      d: unpinnedD,
      side: "sell-noid",
      chain: "sol",
      network: "localnet",
      asset: "SOL",
      contract_version: 2,
      noid_micro: "1000000",
      quote_units: "100000",
      maker_noid: MAKER_NOID,
      maker_quote_addr: makeSolKeypair("sol-local-test").address,
      expires_at: clock + 3600,
      created_at: clock,
      last_created_at: clock,
      event_ids: [],
      status: "open",
    };
    const cleanTakerSk = N.generateSecretKey();
    const { wrap: unpinnedWrap } = makeSignedTakeWrap({
      takerSk: cleanTakerSk,
      makerPub: exec.makerPub,
      orderD: unpinnedD,
      chain: "sol",
      network: "localnet",
      asset: "SOL",
      fillNoidMicro: "1000000",
      quoteUnits: "100000",
      now: clock + 15,
    });
    const unpinnedRes = await exec.handleGiftwrap(unpinnedWrap, clock + 15);
    assert.equal(unpinnedRes.declined, "closed", "unpinned sol/localnet take must fail closed");

    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

// ------------------------------------------------------------------ 8. Hardened State Store, Wrap Dedupe & Clean Shutdown

test("8a. State store rejects symlinks, group/world-writable files, duplicate keys, prototype pollution, and unknown keys", () => {
  const dir = makeTempDir();
  try {
    const statePath = path.join(dir, stateStore.STATE_FILENAME);
    const valid = stateStore.createEmptyExecutorState();
    stateStore.saveExecutorState(dir, valid);

    // Permissions check: atomic write creates 0600
    const st = fs.lstatSync(statePath);
    assert.equal(st.mode & 0o777, 0o600);

    // Group/world-writable state file must fail closed
    fs.chmodSync(statePath, 0o664);
    assert.throws(
      () => stateStore.loadExecutorState(dir),
      (err) => err && err.code === "INSECURE_PERMISSIONS",
    );
    fs.chmodSync(statePath, 0o600);

    // Duplicate JSON key must fail closed
    fs.writeFileSync(statePath, '{"schema":"no1d-maker-executor-state-v1","schema":"x","version":1}', { mode: 0o600 });
    assert.throws(
      () => stateStore.loadExecutorState(dir),
      (err) => err && err.code === "DUPLICATE_KEY",
    );

    // Prototype pollution key must fail closed
    fs.writeFileSync(statePath, '{"__proto__":{"polluted":true}}', { mode: 0o600 });
    assert.throws(
      () => stateStore.loadExecutorState(dir),
      (err) => err && err.code === "PROTOTYPE_POLLUTION",
    );

    // Unknown top-level key must fail closed
    fs.writeFileSync(
      statePath,
      JSON.stringify({ ...valid, unexpectedField: 123 }),
      { mode: 0o600 },
    );
    assert.throws(
      () => stateStore.loadExecutorState(dir),
      (err) => err && err.code === "UNKNOWN_KEY",
    );

    // Symlinked state file must fail closed
    fs.unlinkSync(statePath);
    const decoy = path.join(dir, "decoy.json");
    fs.writeFileSync(decoy, JSON.stringify(valid), { mode: 0o600 });
    fs.symlinkSync(decoy, statePath);
    assert.throws(
      () => stateStore.loadExecutorState(dir),
      (err) => err && err.code === "SYMLINK_REFUSED",
    );
  } finally {
    rmrf(dir);
  }
});

test("8b. Duplicate NIP-59 wrapId deduplication survives restart and clean shutdown withdraws open quotes", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const takerSk = N.generateSecretKey();
    const relay = makeRelayMock();
    let clock = BASE_NOW;
    const q = makeQuoteItem({ quote_id: "eth-eth-sell-t0-dedupe000001" });

    const exec1 = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => clock,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: DEFAULT_LIVE_LIMITS,
      readQuotes: () => makeQuoteSnapshot({ now: clock, quotes: [q] }),
      relay,
      ethVerify: verifyEthEip191,
      adapters: makeLiveAdapters(),
    });

    await exec1.start(clock);
    const p1 = await exec1.pollQuotes(clock);
    const orderD = p1.published[0].order_d;

    const { wrap } = makeSignedTakeWrap({
      takerSk,
      makerPub: exec1.makerPub,
      orderD,
      now: clock,
    });
    const first = await exec1.handleGiftwrap(wrap, clock);
    assert.equal(first.accepted, true);

    // Immediate replay ignored
    const replay1 = await exec1.handleGiftwrap(wrap, clock + 1);
    assert.equal(replay1.ignored, "duplicate_wrap");

    // Clean shutdown withdraws quotes (taken -> closed + NIP-09 delete) and releases lockfile
    await exec1.stop({ withdrawQuotes: true, at: clock + 2 });
    assert.equal(relay.deletes.length, 1);
    assert.equal(fs.existsSync(path.join(dir, stateStore.LOCK_FILENAME)), false);

    // Restart: replayed wrapId from disk processedWrapIds is STILL ignored!
    const relay2 = makeRelayMock();
    const exec2 = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => clock + 5,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: DEFAULT_LIVE_LIMITS,
      readQuotes: () => makeQuoteSnapshot({ now: clock + 5, quotes: [] }),
      relay: relay2,
      ethVerify: verifyEthEip191,
      adapters: makeLiveAdapters(),
    });
    await exec2.start(clock + 5);
    const replay2 = await exec2.handleGiftwrap(wrap, clock + 6);
    assert.equal(replay2.ignored, "duplicate_wrap");
    assert.equal(relay2.wraps.length, 0);
    await exec2.stop();
  } finally {
    rmrf(dir);
  }
});

// ------------------------------------------------------------------ 9. Audit Regression Tests (CRITICAL-1, CRITICAL-2, CRITICAL-3)

test("9a. [CRITICAL-1] reserveFundingOnce refuses null/missing hashlock fail-closed and resolves bundle/tick fallbacks", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const exec = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => BASE_NOW,
      powBits: 0,
      limits: DEFAULT_LIVE_LIMITS,
      relay: makeRelayMock(),
      adapters: makeLiveAdapters(),
    });
    await exec.start(BASE_NOW);

    const sid = HV2.newSwapId();
    assert.throws(
      () => exec.reserveFundingOnce(sid, null, "fund_htlc", BASE_NOW),
      (err) => err && err.code === "MISSING_HASHLOCK",
    );
    assert.throws(
      () => exec.reserveFundingOnce(sid, undefined, "lock_counter", BASE_NOW),
      (err) => err && err.code === "MISSING_HASHLOCK",
    );
    assert.equal(exec.state.fundedSwapIds[sid], undefined, "failed reserve must leave zero tombstone");

    // Fallback extraction from bundle_file on disk and tickRes.swap_terms.hashlock
    const bundlePath = path.join(dir, "test.bundle.json");
    const hlDisk = "e7".repeat(32);
    const b = buildEthBundle({ hashlockHex: hlDisk, fillNoidMicro: "1000000", lockedQuoteUnits: "100000000000000" });
    fs.writeFileSync(bundlePath, b.text, { mode: 0o600 });

    const swapObj = { hashlock: null, bundle_file: bundlePath, contract_root: null };
    assert.equal(exec._resolveSwapHashlock(swapObj, null, null), hlDisk);
    assert.equal(swapObj.contract_root, MAKER_NOID_SWAP);

    const hlTick = "e8".repeat(32);
    assert.equal(
      exec._resolveSwapHashlock({ hashlock: null, bundle_file: null }, null, { swap_terms: { hashlock: "0x" + hlTick } }),
      hlTick,
    );

    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("9b. [CRITICAL-2] Concurrent takes serialize with immediate taken flip; retryPending verifies vault attribution", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const takerSk1 = N.generateSecretKey();
    const takerSk2 = N.generateSecretKey();
    let clock = BASE_NOW;

    // Relay with artificial async delay to expose any concurrent take race!
    const relay = makeRelayMock();
    const origPub = relay.publish.bind(relay);
    relay.publish = async (ev) => {
      await new Promise((r) => setTimeout(r, 15));
      return origPub(ev);
    };

    const q = makeQuoteItem({ quote_id: "eth-eth-sell-t0-race00000001" });
    const exec = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => clock,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: { ...DEFAULT_LIVE_LIMITS, maxConcurrentSwaps: 4 },
      readQuotes: () => makeQuoteSnapshot({ now: clock, quotes: [q] }),
      relay,
      ethVerify: verifyEthEip191,
      adapters: makeLiveAdapters(),
    });
    await exec.start(clock);
    const p = await exec.pollQuotes(clock);
    const orderD = p.published[0].order_d;

    const t1 = makeSignedTakeWrap({ takerSk: takerSk1, makerPub: exec.makerPub, orderD, now: clock });
    const t2 = makeSignedTakeWrap({ takerSk: takerSk2, makerPub: exec.makerPub, orderD, now: clock });

    // Fire both takes simultaneously!
    const [r1, r2] = await Promise.all([
      exec.handleGiftwrap(t1.wrap, clock + 1),
      exec.handleGiftwrap(t2.wrap, clock + 1),
    ]);

    const acceptedCount = [r1, r2].filter((r) => r.accepted === true).length;
    const declinedCount = [r1, r2].filter((r) => r.declined === "closed").length;
    assert.equal(acceptedCount, 1, "exactly one concurrent take must be accepted");
    assert.equal(declinedCount, 1, "second concurrent take must be declined because status flipped to taken synchronously");
    assert.equal(exec.activeSwapCount(), 1);

    // Multi-swap retryPending attribution checks
    const swap = Object.values(exec.state.activeSwaps)[0];
    swap.contract_root = MAKER_NOID_SWAP;
    assert.equal(
      exec._verifyRetryPendingAttribution(swap, { pending: false }).ok,
      false,
      "no-pending vault state must be handled cleanly without attributing a txid",
    );
    assert.equal(
      exec._verifyRetryPendingAttribution(swap, {
        txid: "aa".repeat(32),
        payout_recipient: TAKER_NOID,
        payout_micronoid: Number(swap.fill_noid_micro),
      }).reason,
      "payout_recipient_mismatch",
    );
    assert.equal(
      exec._verifyRetryPendingAttribution(swap, {
        txid: "aa".repeat(32),
        payout_recipient: MAKER_NOID_SWAP,
        payout_micronoid: 999_999,
      }).reason,
      "payout_amount_mismatch",
    );
    assert.equal(
      exec._verifyRetryPendingAttribution(swap, {
        txid: "aa".repeat(32),
        payout_recipient: MAKER_NOID_SWAP,
        payout_micronoid: Number(swap.fill_noid_micro),
      }).ok,
      true,
    );

    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("9c. [CRITICAL-3] createCliAdapters exact argv flags, dry-run observe-only, phase_after/next_phase & protocol.tip_height", async () => {
  const dir = makeTempDir();
  try {
    const calls = [];
    const solBundlePath = path.join(dir, "sol.bundle.json");
    const ethSwapPath = path.join(dir, "eth.swap.json");
    const ethBundlePath = path.join(dir, "eth.bundle.json");
    const solSwapPath = path.join(dir, "sol.swap.json");
    const hlHex = "ab".repeat(32);

    const execFn = async (bin, args, execOpts) => {
      calls.push({ bin, args, env: execOpts && execOpts.env });
      if (args[0] === "noid-preflight") {
        return { stdout: "", stderr: "", json: { protocol: { tip_height: 295_123 } } };
      }
      if (args[0] === "tick") {
        return { stdout: "", stderr: "", json: { phase_after: "eth_locked", action: "RevealEth", intent: { status: "none", intent: null } } };
      }
      if (args[0] === "sol" && args[1] === "tick") {
        return { stdout: "", stderr: "", json: { next_phase: "settled", action: "Wait" } };
      }
      if (args[0] === "sol" && args[1] === "new-alice") {
        const bText = JSON.stringify({ hashlock: "0x" + hlHex, contract_root: MAKER_NOID_SWAP });
        fs.writeFileSync(solBundlePath, bText, { mode: 0o600 });
        return {
          stdout: "",
          stderr: "",
          json: { public_digest: "0x" + "cd".repeat(32), hashlock: "0x" + hlHex, contract_root: MAKER_NOID_SWAP },
        };
      }
      if (args[0] === "new-alice") {
        const bText = JSON.stringify({ hashlock: "0x" + hlHex, contract_root: MAKER_NOID_SWAP });
        return {
          stdout: bText,
          stderr: `bundle check: deadbeef\nbundle digest: ${"ef".repeat(32)}\n`,
          json: null,
        };
      }
      return { stdout: "{}", stderr: "", json: { txHash: "0x" + "12".repeat(32) } };
    };

    const adapters = createCliAdapters({
      live: false,
      noidRpc: "http://127.0.0.1:8332",
      ethRpc: "http://127.0.0.1:8545",
      solRpc: "http://127.0.0.1:8899",
      ethKeyFile: path.join(dir, "eth.key"),
      solKeyFile: path.join(dir, "sol.key"),
      pinnedPrograms: { devnet: SOL_DEVNET_PROG },
      hCreate: 295_123,
      execFn,
    });

    // readTip reads nested protocol.tip_height
    assert.equal(await adapters.readTip(), 295_123);

    // ETH tick: positional FILE (never --swap), no --apply in dry-run, --apply in live, normalizes phase_after -> phase
    const ethTickDry = await adapters.tickSwap({ chain: "eth", swap_file: ethSwapPath }, BASE_NOW, { live: false });
    assert.equal(ethTickDry.phase, "eth_locked");
    const lastEthDry = calls[calls.length - 1].args;
    assert.equal(lastEthDry[0], "tick");
    assert.equal(lastEthDry[1], ethSwapPath);
    assert.ok(!lastEthDry.includes("--swap"));
    assert.ok(!lastEthDry.includes("--apply"));

    await adapters.tickSwap({ chain: "eth", swap_file: ethSwapPath }, BASE_NOW, { live: true });
    assert.ok(calls[calls.length - 1].args.includes("--apply"));

    // SOL tick: --swap FILE, no --write in dry-run, --write in live, normalizes next_phase -> phase
    const solTickDry = await adapters.tickSwap({ chain: "sol", swap_file: solSwapPath }, BASE_NOW, { live: false });
    assert.equal(solTickDry.phase, "settled");
    assert.ok(calls[calls.length - 1].args.includes("--swap"));
    assert.ok(!calls[calls.length - 1].args.includes("--write"));

    await adapters.tickSwap({ chain: "sol", swap_file: solSwapPath }, BASE_NOW, { live: true });
    assert.ok(calls[calls.length - 1].args.includes("--write"));

    // SOL prepareAlice passes exact required flags and reads bundle_text from disk + strips 0x on public_digest
    const solPrep = await adapters.prepareAlice(
      {
        alice_noid: MAKER_NOID,
        alice_counter_addr: makeSolKeypair("sol-alice").address,
        bob_noid: TAKER_NOID,
        bob_counter_addr: makeSolKeypair("sol-bob").address,
        fill_noid_micro: "1000000",
        locked_quote_units: "10000000",
      },
      {
        swap_id: "11".repeat(32),
        chain: "sol",
        network: "devnet",
        asset: "SOL",
        swap_file: solSwapPath,
        bundle_file: solBundlePath,
      },
    );
    assert.equal(solPrep.digest, "cd".repeat(32));
    assert.equal(solPrep.hashlock, hlHex);
    const solPrepArgs = calls[calls.length - 1].args;
    for (const reqFlag of ["--profile", "--program-id", "--alice-receiver", "--bob-sender", "--alice-noid", "--bob-noid", "--fee-estimate", "--h-create"]) {
      assert.ok(solPrepArgs.includes(reqFlag), `sol new-alice missing ${reqFlag}`);
    }

    // ETH prepareAlice parses bundle digest from stderr and writes bundle_file
    const ethPrep = await adapters.prepareAlice(
      {
        alice_noid: MAKER_NOID,
        alice_counter_addr: MAKER_ETH.address,
        bob_noid: TAKER_NOID,
        bob_counter_addr: TAKER_ETH.address,
        fill_noid_micro: "1000000",
        locked_quote_units: "100000000000000",
      },
      {
        swap_id: "22".repeat(32),
        chain: "eth",
        network: "sepolia",
        asset: "ETH",
        swap_file: ethSwapPath,
        bundle_file: ethBundlePath,
      },
    );
    assert.equal(ethPrep.digest, "ef".repeat(32));
    assert.ok(fs.existsSync(ethBundlePath));

    // ETH lockCounter fails closed without approval params, passes ETH_RPC_URL in env when provided
    await assert.rejects(
      () => adapters.lockCounter({ chain: "eth", network: "sepolia", swap_file: ethSwapPath }, {}),
      (err) => err && err.code === "MISSING_APPROVAL",
    );
    await adapters.lockCounter(
      { chain: "eth", network: "sepolia", swap_file: ethSwapPath },
      { approved_intent: 123, approved_terms: "aa".repeat(32), approved_at: BASE_NOW },
    );
    assert.equal(calls[calls.length - 1].env.ETH_RPC_URL, "http://127.0.0.1:8545");

    // Missing RPC URLs fail closed before spawning (never push null into argv)
    const noRpcAdapters = createCliAdapters({ execFn });
    await assert.rejects(
      () => noRpcAdapters.readTip(),
      (err) => err && err.code === "INVALID_CONFIG",
    );
  } finally {
    rmrf(dir);
  }
});

// ------------------------------------------------------------------ 10. Audit Regression Tests (HIGH-1..HIGH-6)

test("10a. [HIGH-1 & MEDIUM-1] Atomic lockfile creation, stale dead-PID reclaim, loose-mode refusal, and hardened config loader", () => {
  const dir = makeTempDir();
  try {
    // Write a dead-PID 0600 lockfile and verify allowStaleReclaim reclaims it cleanly
    const lockPath = path.join(dir, stateStore.LOCK_FILENAME);
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999999999, nonce: "aa".repeat(16), acquired_at: BASE_NOW - 100 }) + "\n",
      { mode: 0o600 },
    );
    fs.chmodSync(lockPath, 0o600);

    const reclaimed = stateStore.acquireExecutorLock(dir, { allowStaleReclaim: true, now: () => BASE_NOW });
    assert.equal(reclaimed.pid, process.pid);
    reclaimed.release();
    assert.equal(fs.existsSync(lockPath), false);

    // Group-readable 0640 lockfile is refused fail-closed
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999999999, nonce: "bb".repeat(16), acquired_at: BASE_NOW - 100 }) + "\n",
      { mode: 0o640 },
    );
    fs.chmodSync(lockPath, 0o640);
    assert.throws(
      () => stateStore.acquireExecutorLock(dir, { allowStaleReclaim: true, now: () => BASE_NOW }),
      (err) => err && err.code === "INSECURE_PERMISSIONS",
    );
    fs.unlinkSync(lockPath);

    // [MEDIUM-1] State file with 0640 (group-readable) must be refused
    const statePath = path.join(dir, stateStore.STATE_FILENAME);
    stateStore.saveExecutorState(dir, stateStore.createEmptyExecutorState());
    fs.chmodSync(statePath, 0o640);
    assert.throws(
      () => stateStore.loadExecutorState(dir),
      (err) => err && err.code === "INSECURE_PERMISSIONS",
    );
    fs.chmodSync(statePath, 0o600);

    // [MEDIUM-1] loadConfigFile enforces 0600 and refuses 0640 / symlinks
    const cfgPath = path.join(dir, "config.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ preset: "standard" }), { mode: 0o640 });
    fs.chmodSync(cfgPath, 0o640);
    assert.throws(
      () => cli.loadConfigFile(cfgPath),
      (err) => err && err.code === "INSECURE_CONFIG_PERMISSIONS",
    );
    fs.chmodSync(cfgPath, 0o600);
    assert.equal(cli.loadConfigFile(cfgPath).preset, "standard");
  } finally {
    rmrf(dir);
  }
});

test("10b. [HIGH-2] Separate consecutiveErrors counters: broken tickActiveSwaps halts even while pollQuotes succeeds every cycle", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const relay = makeRelayMock();
    let clock = BASE_NOW;
    const q = makeQuoteItem({ quote_id: "eth-eth-sell-t0-subsys000001" });

    const exec = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => clock,
      powBits: 0,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: { ...DEFAULT_LIVE_LIMITS, maxConsecutiveErrors: 3 },
      readQuotes: () => makeQuoteSnapshot({ now: clock, quotes: [q] }),
      relay,
      adapters: makeLiveAdapters({
        tickSwap: async () => {
          throw new Error("eth node unreachable");
        },
      }),
    });

    await exec.start(clock);
    await exec.pollQuotes(clock);

    // Seed an active swap
    const sid = HV2.newSwapId();
    exec.state.activeSwaps[sid] = {
      swap_id: sid,
      order_d: exec.state.quoteMap[q.quote_id].d,
      quote_id: q.quote_id,
      side: "sell-noid",
      chain: "eth",
      network: "sepolia",
      asset: "ETH",
      fill_noid_micro: q.noid_micro,
      locked_quote_units: q.quote_units,
      taker_pubkey: "cc".repeat(32),
      role: "alice",
      phase: "watching",
      terminal_phase: null,
      handover_snapshot: null,
      order_snapshot: null,
      session_dir: null,
      swap_file: path.join(dir, `${sid}.swap.json`),
      swap_file_ready: true,
      bundle_file: null,
      vault_path: null,
      hashlock: "cc".repeat(32),
      contract_root: null,
      funding_intent_recorded: false,
      funded_txid: null,
      counter_lock_recorded: false,
      counter_lock_txid: null,
      board_stopped: false,
      board_released: false,
      unstarted_spends_revoked: false,
      created_at: clock,
      updated_at: clock,
      pre_restart: false,
    };

    // Interleave clean pollQuotes between EVERY failing tickActiveSwaps!
    await exec.tickActiveSwaps(clock + 1);
    assert.equal(exec.state.consecutiveSettlementErrors, 1);
    await exec.pollQuotes(clock + 2);
    assert.equal(exec.state.consecutiveSettlementErrors, 1, "pollQuotes must NOT reset settlement error counter");

    await exec.tickActiveSwaps(clock + 3);
    assert.equal(exec.state.consecutiveSettlementErrors, 2);
    await exec.pollQuotes(clock + 4);
    assert.equal(exec.state.consecutiveSettlementErrors, 2);

    await exec.tickActiveSwaps(clock + 5);
    assert.equal(exec.state.halted, true, "3rd settlement error must halt despite clean pollQuotes");
    assert.equal(exec.state.quoteMap[q.quote_id].status, "closed");

    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("10c. [HIGH-3] Strictly read-only dry-run leaves existing state file byte-for-byte unchanged on disk", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const takerSk = N.generateSecretKey();
    const relay = makeRelayMock();
    const q = makeQuoteItem({ quote_id: "eth-eth-sell-t0-readonly0001" });

    // Create a real live state on disk first
    const liveExec = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => BASE_NOW,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: DEFAULT_LIVE_LIMITS,
      readQuotes: () => makeQuoteSnapshot({ now: BASE_NOW, quotes: [q] }),
      relay,
      ethVerify: verifyEthEip191,
      adapters: makeLiveAdapters(),
    });
    await liveExec.start(BASE_NOW);
    const pub = await liveExec.pollQuotes(BASE_NOW);
    const orderD = pub.published[0].order_d;
    await liveExec.stop();

    const statePath = path.join(dir, stateStore.STATE_FILENAME);
    const bytesBefore = fs.readFileSync(statePath);

    // Run default dry-run against the SAME stateDir: pollQuotes + handleGiftwrap + tickActiveSwaps
    let tickLiveArg = null;
    const dryExec = new MakerExecutor({
      // live defaults to false
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => BASE_NOW + 10,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: { maxSwapNoidMicro: "5000000" },
      readQuotes: () => makeQuoteSnapshot({ now: BASE_NOW + 10, quotes: [q] }),
      relay,
      adapters: {
        tickSwap: async (_swap, _now, opts) => {
          tickLiveArg = opts && opts.live;
          return { phase: "settled", action: "FundNoid" };
        },
      },
    });
    await dryExec.start(BASE_NOW + 10);
    await dryExec.pollQuotes(BASE_NOW + 10);
    const { wrap } = makeSignedTakeWrap({ takerSk, makerPub: dryExec.makerPub, orderD, now: BASE_NOW + 11 });
    await dryExec.handleGiftwrap(wrap, BASE_NOW + 11);
    await dryExec.tickActiveSwaps(BASE_NOW + 12);

    assert.throws(
      () => dryExec.reserveFundingOnce(HV2.newSwapId(), "aa".repeat(32), "fund_htlc", BASE_NOW + 12),
      (err) => err && err.code === "DRY_RUN_REFUSED",
    );

    await dryExec.stop();

    const bytesAfter = fs.readFileSync(statePath);
    assert.ok(bytesBefore.equals(bytesAfter), "dry-run must leave maker-executor-state.json byte-for-byte unchanged");
    assert.equal(tickLiveArg, null);
  } finally {
    rmrf(dir);
  }
});

test("10d. [HIGH-5 & MEDIUM-3] Withdraw retries after accepted=0, per-quote resilience, and SIMULATED_QUOTES_IN_LIVE halts + withdraws", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    let clock = BASE_NOW;
    let rejectFirstClosed = true;
    const closedAttempts = [];
    const relay = {
      orders: [],
      deletes: [],
      wraps: [],
      async publish(ev) {
        if (ev.kind === ob.ORDERBOOK_KIND) {
          this.orders.push(ev);
          if (N.oneTag(ev, "status") === "closed") {
            closedAttempts.push(N.oneTag(ev, "d"));
            if (rejectFirstClosed) {
              rejectFirstClosed = false;
              return { accepted: 0, results: [] };
            }
          }
        } else if (ev.kind === ob.DELETE_KIND) {
          this.deletes.push(ev);
        }
        return { accepted: 3, results: [] };
      },
    };

    const qA = makeQuoteItem({ quote_id: "eth-eth-sell-t0-aaaa00000001" });
    const qB = makeQuoteItem({ quote_id: "eth-eth-sell-t0-bbbb00000002" });
    let returnSimulated = false;

    const exec = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => clock,
      powBits: 0,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: DEFAULT_LIVE_LIMITS,
      readQuotes: () =>
        returnSimulated
          ? makeQuoteSnapshot({ now: clock, mode: "dry-run", simulated: true, quotes: [] })
          : makeQuoteSnapshot({ now: clock, quotes: [qA, qB] }),
      relay,
      adapters: makeLiveAdapters(),
    });

    await exec.start(clock);
    await exec.pollQuotes(clock);
    assert.equal(exec.state.quoteMap[qA.quote_id].status, "open");
    assert.equal(exec.state.quoteMap[qB.quote_id].status, "open");

    // Simulated snapshot in live mode MUST halt AND attempt withdrawing BOTH quotes!
    returnSimulated = true;
    clock += 5;
    const simRes = await exec.pollQuotes(clock);
    assert.equal(simRes.ok, false);
    assert.equal(simRes.code, "SIMULATED_QUOTES_IN_LIVE");
    assert.equal(exec.state.halted, true);

    // Quote A got accepted=0 so it MUST stay open for retry; Quote B succeeded and is closed!
    assert.equal(exec.state.quoteMap[qA.quote_id].status, "open", "accepted=0 must NOT mark quote closed");
    assert.equal(exec.state.quoteMap[qB.quote_id].status, "closed", "failure on quote A must NOT skip withdrawing quote B");

    // Next pollQuotes while halted retries withdrawing Quote A and succeeds!
    returnSimulated = false;
    clock += 5;
    const retryPoll = await exec.pollQuotes(clock);
    assert.equal(retryPoll.code, "EXECUTOR_HALTED");
    assert.equal(exec.state.quoteMap[qA.quote_id].status, "closed", "retry must close previously failed quote A");
    assert.equal(closedAttempts.length, 3);

    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("10e. [HIGH-6 & MEDIUM-2 & LOW-2] Compact state, snapshot pruning, zero-disk-write silent drop, and case-insensitive asset caps", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const attackerSk = N.generateSecretKey();
    const relay = makeRelayMock();
    let clock = BASE_NOW;
    const q = makeQuoteItem({ quote_id: "eth-eth-sell-t0-compact00001" });

    const exec = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => clock,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: {
        ...DEFAULT_LIVE_LIMITS,
        maxHourlyQuoteOutflowByAsset: { ETH: "100000000000000" },
        maxDailyQuoteOutflowByAsset: { ETH: "500000000000000" },
      },
      readQuotes: () => makeQuoteSnapshot({ now: clock, quotes: [q] }),
      relay,
      adapters: makeLiveAdapters(),
    });

    await exec.start(clock);
    const p = await exec.pollQuotes(clock);
    const orderD = p.published[0].order_d;

    // [HIGH-6] Persisted JSON is compact (no 2-space pretty-print indentation)
    const statePath = path.join(dir, stateStore.STATE_FILENAME);
    const rawBefore = fs.readFileSync(statePath, "utf8");
    assert.equal(rawBefore.trim().includes("\n"), false, "state JSON must be compact single-line");

    // [MEDIUM-2] Zero-PoW & foreign order_d silent drops do NOT write disk or pollute processedWrapIds!
    const mtimeBefore = fs.statSync(statePath).mtimeMs;
    const wrapCountBefore = exec.state.processedWrapIds.length;
    const { wrap: zeroPow } = makeSignedTakeWrap({
      takerSk: attackerSk,
      makerPub: exec.makerPub,
      orderD,
      badPowNonce: "0",
      now: clock + 1,
    });
    const { wrap: foreign } = makeSignedTakeWrap({
      takerSk: attackerSk,
      makerPub: exec.makerPub,
      orderD: "00112233".repeat(4),
      now: clock + 1,
    });
    assert.equal((await exec.handleGiftwrap(zeroPow, clock + 1)).dropped, "invalid_pow");
    assert.equal((await exec.handleGiftwrap(foreign, clock + 1)).dropped, "foreign_order_d");
    assert.equal(exec.state.processedWrapIds.length, wrapCountBefore, "silent drops must not consume processedWrapIds");
    assert.equal(fs.statSync(statePath).mtimeMs, mtimeBefore, "silent drops must perform zero disk writes");

    // [HIGH-6] Prune expired closed quotes & cap retained terminal swaps at 64 while preserving permanent tombstones
    exec.state.quoteMap["eth-eth-sell-t0-oldclosed001"] = {
      ...exec.state.quoteMap[q.quote_id],
      d: "12345678".repeat(4),
      status: "closed",
      expires_at: clock - 90_000,
    };
    for (let i = 0; i < 70; i++) {
      const sid = i.toString(16).padStart(64, "0");
      const hl = (i + 1000).toString(16).padStart(64, "0");
      exec.state.activeSwaps[sid] = {
        swap_id: sid,
        order_d: orderD,
        quote_id: q.quote_id,
        side: "sell-noid",
        chain: "eth",
        network: "sepolia",
        asset: "ETH",
        fill_noid_micro: "1000000",
        locked_quote_units: "100000000000000",
        taker_pubkey: "aa".repeat(32),
        role: "alice",
        phase: "settled",
        terminal_phase: "settled",
        handover_snapshot: { huge: "blob" },
        order_snapshot: { huge: "blob" },
        session_dir: null,
        swap_file: null,
        bundle_file: null,
        vault_path: null,
        hashlock: hl,
        contract_root: null,
        funding_intent_recorded: true,
        funded_txid: "bb".repeat(32),
        counter_lock_recorded: false,
        counter_lock_txid: null,
        board_stopped: false,
        board_released: true,
        unstarted_spends_revoked: false,
        created_at: clock - 100 + i,
        updated_at: clock - 100 + i,
        pre_restart: false,
      };
      exec.state.fundedSwapIds[sid] = { recorded_at: clock, kind: "fund_htlc", txid: "bb".repeat(32), hashlock: hl };
      exec.state.fundedHashlocks[hl] = { swap_id: sid, recorded_at: clock, kind: "fund_htlc", txid: "bb".repeat(32) };
    }
    exec._persistState(clock);
    assert.equal(exec.state.quoteMap["eth-eth-sell-t0-oldclosed001"], undefined, "expired closed quote must be pruned");
    assert.equal(Object.keys(exec.state.activeSwaps).length, stateStore.MAX_TERMINAL_SWAPS_RETAINED);
    for (const s of Object.values(exec.state.activeSwaps)) {
      assert.equal(s.handover_snapshot, null, "terminal swap handover_snapshot must be stripped");
      assert.equal(s.order_snapshot, null, "terminal swap order_snapshot must be stripped");
    }
    assert.equal(Object.keys(exec.state.fundedSwapIds).length, 70, "permanent tombstones must NEVER be pruned");
    assert.equal(Object.keys(exec.state.fundedHashlocks).length, 70, "permanent hashlock tombstones must NEVER be pruned");

    // [LOW-2] Case-insensitive asset matching in checkOutflowCaps
    const lowAssetChk = exec.checkOutflowCaps("buy-noid", "eth", "1000000", "200000000000000", clock);
    assert.equal(lowAssetChk.ok, false);
    assert.equal(lowAssetChk.code, "HOURLY_QUOTE_OUTFLOW_EXCEEDED");

    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("10f. [HIGH-4 & MEDIUM-4] CLI --once dry-run runs cleanly with 0600 config and cleans up on startup failure", async () => {
  const dir = makeTempDir();
  try {
    const quotesPath = path.join(dir, "quotes.json");
    const stateDir = path.join(dir, "state");
    const cfgPath = path.join(dir, "config.json");

    fs.writeFileSync(
      quotesPath,
      JSON.stringify(
        makeQuoteSnapshot({
          now: Math.floor(Date.now() / 1000),
          mode: "dry-run",
          simulated: true,
          quotes: [makeQuoteItem({ expires_at: Math.floor(Date.now() / 1000) + 3600 })],
        }),
      ),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        preset: "miner-auto-sell",
        addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
        limits: { maxSwapNoidMicro: "5000000" },
      }),
      { mode: 0o600 },
    );
    fs.chmodSync(cfgPath, 0o600);

    const outLines = [];
    const errLines = [];
    const res = await cli.runCli(
      ["--config", cfgPath, "--quotes-file", quotesPath, "--state-dir", stateDir, "--once", "--json"],
      {
        stdout: { write: (s) => outLines.push(s) },
        stderr: { write: (s) => errLines.push(s) },
        env: {},
      },
    );
    assert.equal(res.code, 0);
    assert.equal(errLines.length, 0);
    assert.ok(outLines.length >= 2);
    // Dry-run --once must NOT create maker-executor-state.json on disk!
    assert.equal(fs.existsSync(path.join(stateDir, stateStore.STATE_FILENAME)), false);
    // Lockfile must be released cleanly.
    assert.equal(fs.existsSync(path.join(stateDir, stateStore.LOCK_FILENAME)), false);
  } finally {
    rmrf(dir);
  }
});

// ------------------------------------------------------------------ 11. Wave 3 Security Remediation Regression Tests

test("11a. [C-1] Live start fails closed on missing required adapters, mainnet buy-noid requires buyCaps, built-in defaultEthVerify works, and bad wraps never trip settlement breaker", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const relay = makeRelayMock();
    relay.listeners = new Map();
    relay.subscribe = () => ({ close() {} });
    relay.on = (ev, fn) => relay.listeners.set(ev, fn);
    relay.off = (ev) => relay.listeners.delete(ev);

    // 1. Missing any required adapter fails closed on start() in live mode
    for (const omitted of ["walletSetup", "signMessage", "checkBobReady", "checkAliceGas", "mmVaultSync", "mmVaultStatus"]) {
      const partial = makeLiveAdapters();
      delete partial[omitted];
      const badExec = new MakerExecutor({
        live: true,
        stateDir: dir,
        nostrSecret: makerSk,
        now: () => BASE_NOW,
        powBits: 0,
        limits: DEFAULT_LIVE_LIMITS,
        relay,
        adapters: partial,
      });
      await assert.rejects(
        () => badExec.start(BASE_NOW),
        (err) => err && err.code === "MISSING_ADAPTER" && err.message.includes(omitted),
        `start() must fail closed when ${omitted} is missing`,
      );
      assert.equal(fs.existsSync(path.join(dir, stateStore.LOCK_FILENAME)), false, "lockfile must not leak on failed start");
    }

    // 2. pollQuotes refuses mainnet buy-noid when buyCapConfig is unset (never waits until handleGiftwrap)
    const mainnetBuyQ = makeQuoteItem({
      quote_id: "eth-eth-buy-t0-mainnocap001",
      side: "buy-noid",
      chain: "eth",
      network: "mainnet",
      asset: "ETH",
      noid_micro: "1000000",
      quote_units: "1000000000000000",
    });
    const execNoBuyCaps = new MakerExecutor({
      live: true,
      allowProduction: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => BASE_NOW,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: DEFAULT_LIVE_LIMITS,
      // No buyCapConfig and NO ethVerify passed (uses built-in defaultEthVerify!)
      readQuotes: () => makeQuoteSnapshot({ now: BASE_NOW, quotes: [mainnetBuyQ] }),
      relay,
      adapters: makeLiveAdapters(),
    });
    await execNoBuyCaps.start(BASE_NOW);
    const pollRes = await execNoBuyCaps.pollQuotes(BASE_NOW);
    assert.equal(pollRes.ok, true);
    assert.equal(pollRes.published.length, 0);
    assert.ok(pollRes.skipped.some((s) => s.quote_id === mainnetBuyQ.quote_id && s.reason === "BUY_CAPS_REQUIRED"));

    // 3. Untrusted bad giftwraps via relay handler NEVER increment consecutiveSettlementErrors (no 3-take halt DoS!)
    const handler = relay.listeners.get("event");
    assert.equal(typeof handler, "function");
    for (let i = 0; i < 5; i++) {
      handler({ kind: N.KINDS.WRAP, id: (i + 1).toString(16).padStart(64, "0"), pubkey: "11".repeat(32), content: "corrupt" });
    }
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(execNoBuyCaps.state.consecutiveSettlementErrors, 0);
    assert.equal(execNoBuyCaps.state.halted, false);

    await execNoBuyCaps.stop();
  } finally {
    rmrf(dir);
  }
});

test("11b. [C-2, C-3, H-9, M-8, LOW-5] CLI adapter contracts: approval precheck before tombstone, secret stdin + exit-code-3 + --replace, timeouts, non-JSON fail-closed, SOL flags, cold refund, sweep", async () => {
  const dir = makeTempDir();
  try {
    const swapFile = path.join(dir, "swap.json");
    const bundleFile = path.join(dir, "bundle.json");
    fs.writeFileSync(swapFile, JSON.stringify({ role: "alice", wallet: null }), { mode: 0o600 });

    const calls = [];
    const revertedTx = "0x" + "99".repeat(32);
    const secretHex = "0x" + "42".repeat(32);
    let returnBadJson = false;
    let simulateExit3 = false;

    const fakePrecheckTick = {
      now: BASE_NOW,
      phase_after: "created",
      notes: ["held: fresh decision was lock_eth"],
      action: { action: "wait", reason: "holding lock_eth intent" },
      intent: {
        status: "held",
        intent: {
          action: "lock_eth",
          decided_at: BASE_NOW - 5,
          params: {
            receiver: MAKER_ETH.address,
            amount_wei: "100000000000000",
            hashlock: "0x" + "ab".repeat(32),
            t_reveal: BASE_NOW + 3600,
          },
        },
      },
      swap_terms: {
        hashlock: "0x" + "ab".repeat(32),
        eth: {
          chain_id: 11155111,
          contract: ob.CHAIN_SPECS.eth.networks.sepolia.pinnedContract,
          lock_kind: "poseidon",
          code_hash: "0x" + "cd".repeat(32),
          bob_sender: TAKER_ETH.address,
        },
      },
    };

    const execFn = async (bin, args, opts) => {
      calls.push({ bin, args, env: opts && opts.env, timeoutMs: opts && opts.timeoutMs, stdinData: opts && opts.stdinData ? opts.stdinData.toString("utf8") : null });
      if (returnBadJson) {
        return { stdout: "not valid json\n", stderr: "", json: null };
      }
      if (args[0] === "secret") {
        return { stdout: secretHex + "\n", stderr: "", json: null };
      }
      if (args[0] === "sol" && args[1] === "secret") {
        return { stdout: "42".repeat(32) + "\n", stderr: "", json: null };
      }
      if (args[0] === "tick") {
        return { stdout: JSON.stringify(fakePrecheckTick), stderr: "", json: fakePrecheckTick };
      }
      if (args[0] === "new-alice") {
        return { stdout: JSON.stringify({ hashlock: "0x" + "11".repeat(32) }), stderr: "no digest line here\n", json: null };
      }
      if (args[1] === "claim" && simulateExit3) {
        const err = new Error("claim reverted");
        err.exitCode = 3;
        err.json = { reverted: true, secretPublic: true, txHash: revertedTx };
        throw err;
      }
      return { stdout: "{}", stderr: "", json: { ok: true, txHash: "0x" + "77".repeat(32) } };
    };

    const adapters = createCliAdapters({
      live: true,
      noidRpc: "https://noid1.example/key123",
      noidRpc2: "https://noid2.example/key456",
      ethRpc: "https://eth1.example/key789",
      ethRpc2: "https://eth2.example/key000",
      ethFromBlock: 7_000_000,
      solRpc: "https://sol1.example",
      solRpc2: "https://sol2.example",
      ethKeyFile: path.join(dir, "eth.key"),
      solKeyFile: path.join(dir, "sol.key"),
      ethSweepTo: MAKER_ETH.address,
      ethGasPriceGwei: "5",
      pinnedPrograms: { devnet: SOL_DEVNET_PROG },
      hCreate: 1000,
      execFn,
    });

    // 1. deriveEthLockApproval matches v1 (ETH) and v2 (ERC-20)
    const v1Approval = deriveEthLockApproval(fakePrecheckTick);
    assert.equal(v1Approval.approved_intent, String(BASE_NOW - 5));
    assert.equal(v1Approval.approved_at, String(BASE_NOW));
    assert.match(v1Approval.approved_terms, /^[0-9a-f]{64}$/);

    const erc20Tick = JSON.parse(JSON.stringify(fakePrecheckTick));
    erc20Tick.swap_terms.eth.lock_kind = "poseidon_erc20";
    erc20Tick.swap_terms.eth.asset = "usdc";
    erc20Tick.swap_terms.eth.token = ob.CHAIN_SPECS.eth.networks.sepolia.assets.USDC.tokenAddress;
    const v2Approval = deriveEthLockApproval(erc20Tick);
    assert.notEqual(v2Approval.approved_terms, v1Approval.approved_terms);

    // 2. tickSwap passes --eth-from-block, dual RPCs, --transport curl on https://, and read timeout
    await adapters.tickSwap({ chain: "eth", swap_file: swapFile }, BASE_NOW, { live: true });
    const tickCall = calls[calls.length - 1];
    assert.ok(tickCall.args.includes("--eth-from-block"));
    assert.ok(tickCall.args.includes("7000000"));
    assert.ok(tickCall.args.includes("--transport") && tickCall.args.includes("curl"));
    assert.equal(tickCall.args.filter((a) => a === "--noid-rpc").length, 2);
    assert.equal(tickCall.args.filter((a) => a === "--eth-rpc").length, 2);
    assert.equal(tickCall.timeoutMs, DEFAULT_TIMEOUTS_MS.read);

    // 3. revealCounter pipes secret on stdin (NEVER argv), handles exit code 3 -> immediately ticks --apply --reveal-tx!
    simulateExit3 = true;
    const revExit3 = await adapters.revealCounter({ chain: "eth", network: "sepolia", swap_file: swapFile }, {}, BASE_NOW, { live: true });
    assert.equal(revExit3.reverted, true);
    assert.equal(revExit3.secretPublic, true);
    assert.equal(revExit3.revealRecorded, true);
    const claimCall = calls.find((c) => c.args[1] === "claim");
    assert.ok(claimCall.args.includes("--secret-stdin"), "ETH reveal MUST pass --secret-stdin");
    assert.ok(!claimCall.args.some((a) => a.includes("42".repeat(16))), "secret must NEVER appear on argv");
    assert.equal(claimCall.stdinData.trim(), secretHex);
    assert.equal(claimCall.timeoutMs, DEFAULT_TIMEOUTS_MS.broadcast);
    const recordTickCall = calls[calls.length - 1];
    assert.equal(recordTickCall.args[0], "tick");
    assert.ok(recordTickCall.args.includes("--apply"));
    assert.ok(recordTickCall.args.includes("--reveal-tx") && recordTickCall.args.includes(revertedTx));

    // 4. revealCounter supports --replace --replace-tx
    simulateExit3 = false;
    await adapters.revealCounter({ chain: "eth", network: "sepolia", swap_file: swapFile }, {}, BASE_NOW, {
      live: true,
      replace: true,
      replaceTx: revertedTx,
    });
    const repCall = calls[calls.length - 1];
    assert.ok(repCall.args.includes("--replace"));
    assert.ok(repCall.args.includes("--replace-tx") && repCall.args.includes(revertedTx));

    // 5. SOL adapters use --key-file (NEVER --keypair), dual --rpc, and secret stdin on claim
    await adapters.lockCounter({ chain: "sol", network: "devnet", swap_file: swapFile }, { lock_id: "aa".repeat(32), escrow_pda: SOL_DEVNET_PROG, timelock: BASE_NOW + 3600 });
    const solIntentCall = calls[calls.length - 2];
    assert.deepEqual(solIntentCall.args.slice(0, 3), ["sol", "intent", "set"]);
    const solLockCall = calls[calls.length - 1];
    assert.ok(solLockCall.args.includes("--key-file"));
    assert.ok(!solLockCall.args.includes("--keypair"), "SOL adapter must NEVER pass --keypair");
    assert.equal(solLockCall.args.filter((a) => a === "--rpc").length, 2);

    await adapters.revealCounter({ chain: "sol", network: "devnet", swap_file: swapFile }, {}, BASE_NOW, { live: true });
    const solClaimCall = calls[calls.length - 1];
    assert.ok(solClaimCall.args.includes("--key-file"));
    assert.ok(!solClaimCall.args.includes("--keypair"));
    assert.equal(solClaimCall.stdinData.trim(), "42".repeat(32));

    // 6. claimNoid uses prove timeout (15 min)
    await adapters.claimNoid({ chain: "eth", swap_file: swapFile }, {}, BASE_NOW);
    assert.equal(calls[calls.length - 1].timeoutMs, DEFAULT_TIMEOUTS_MS.prove);

    // 7. refundNoid returns cold_recovery_required when swap file has no embedded swap wallet (mm-vault)
    const coldRes = await adapters.refundNoid({ chain: "eth", swap_file: swapFile });
    assert.equal(coldRes.cold_recovery_required, true);
    assert.equal(coldRes.status, "cold_recovery_required");

    // 8. [M-8] sweepCounter calls eth/scripts/live.js sweep
    await adapters.sweepCounter({ chain: "eth", network: "sepolia", swap_file: swapFile });
    assert.equal(calls[calls.length - 1].args[1], "sweep");
    assert.ok(calls[calls.length - 1].args.includes("--to"));

    // 9. [LOW-5] prepareAlice fails closed when bundle digest is missing (NO silent SHA-256 fallback!)
    await assert.rejects(
      () =>
        adapters.prepareAlice(
          {
            alice_noid: MAKER_NOID,
            alice_counter_addr: MAKER_ETH.address,
            bob_noid: TAKER_NOID,
            bob_counter_addr: TAKER_ETH.address,
            fill_noid_micro: "1000000",
            locked_quote_units: "100000000000000",
          },
          { swap_id: "11".repeat(32), chain: "eth", network: "sepolia", asset: "ETH", swap_file: swapFile, bundle_file: bundleFile },
        ),
      /bundle digest/,
    );

    // 10. [H-9] Non-JSON stdout fails closed (NEVER returns {} -> "wait")
    returnBadJson = true;
    await assert.rejects(
      () => adapters.tickSwap({ chain: "eth", swap_file: swapFile }, BASE_NOW, { live: false }),
      /non-JSON/,
    );

    // 11. [C-2] Approval failure BEFORE reserveFundingOnce NEVER burns anti-double-fund tombstone!
    const execDir = makeTempDir();
    try {
      const makerSk = N.generateSecretKey();
      const exec = new MakerExecutor({
        live: true,
        stateDir: execDir,
        nostrSecret: makerSk,
        now: () => BASE_NOW,
        powBits: 0,
        limits: DEFAULT_LIVE_LIMITS,
        relay: makeRelayMock(),
        adapters: makeLiveAdapters({
          prepareLockApproval: async () => {
            throw new stateStore.ExecutorStateError("MISSING_APPROVAL", "fresh tick refused lock");
          },
        }),
      });
      await exec.start(BASE_NOW);
      const sid = HV2.newSwapId();
      const hl = "fe".repeat(32);
      exec.state.activeSwaps[sid] = {
        swap_id: sid,
        order_d: "12345678".repeat(4),
        quote_id: "eth-eth-buy-t0-precheck0001",
        side: "buy-noid",
        chain: "eth",
        network: "sepolia",
        asset: "ETH",
        fill_noid_micro: "1000000",
        locked_quote_units: "100000000000000",
        taker_pubkey: "aa".repeat(32),
        role: "bob",
        phase: "noid_funded",
        terminal_phase: null,
        handover_snapshot: null,
        order_snapshot: null,
        session_dir: null,
        swap_file: swapFile,
        swap_file_ready: true,
        bundle_file: null,
        vault_path: null,
        hashlock: hl,
        contract_root: null,
        funding_intent_recorded: false,
        funded_txid: null,
        counter_lock_recorded: false,
        counter_lock_txid: null,
        board_stopped: false,
        board_released: false,
        unstarted_spends_revoked: false,
        created_at: BASE_NOW,
        updated_at: BASE_NOW,
        pre_restart: false,
      };
      await assert.rejects(
        () => exec._dispatchSettlementAction(exec.state.activeSwaps[sid], { action: "LockEth" }, BASE_NOW),
        (e) => e && e.code === "MISSING_APPROVAL",
      );
      assert.equal(exec.state.fundedSwapIds[sid], undefined, "failed lock precheck must NOT burn swap tombstone");
      assert.equal(exec.state.fundedHashlocks[hl], undefined, "failed lock precheck must NOT burn hashlock tombstone");
      await exec.stop();
    } finally {
      rmrf(execDir);
    }
  } finally {
    rmrf(dir);
  }
});

test("11c. [C-4] Pre-file handover swap (silent taker) skips tickSwap across 10 consecutive ticks with 0 errors and NO halt", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const takerSk = N.generateSecretKey();
    const relay = makeRelayMock();
    let clock = BASE_NOW;
    let tickSwapCalls = 0;

    const q = makeQuoteItem({ quote_id: "eth-eth-sell-t0-silent000001" });
    const exec = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => clock,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: { ...DEFAULT_LIVE_LIMITS, maxConsecutiveErrors: 3 },
      readQuotes: () => makeQuoteSnapshot({ now: clock, quotes: [q] }),
      relay,
      adapters: makeLiveAdapters({
        tickSwap: async () => {
          tickSwapCalls += 1;
          throw new Error("ENOENT: swap file does not exist");
        },
      }),
    });

    await exec.start(clock);
    const p = await exec.pollQuotes(clock);
    const { wrap, swapId } = makeSignedTakeWrap({
      takerSk,
      makerPub: exec.makerPub,
      orderD: p.published[0].order_d,
      now: clock,
    });
    const acc = await exec.handleGiftwrap(wrap, clock);
    assert.equal(acc.accepted, true);
    assert.equal(exec.state.activeSwaps[swapId].swap_file_ready, false);

    // Taker goes completely silent -> tick 10 consecutive times!
    for (let i = 1; i <= 10; i++) {
      clock += 5;
      const tRes = await exec.tickActiveSwaps(clock);
      assert.equal(tRes.ok, true);
      assert.equal(tRes.errors, 0);
      assert.equal(exec.state.halted, false);
      assert.equal(exec.state.consecutiveSettlementErrors, 0);
    }
    assert.equal(tickSwapCalls, 0, "tickSwap MUST NOT be called while swap_file_ready === false");

    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("11d. [C-5] mmVaultSync on start/tick, single-shard busy deferral before tombstone, maybe_sent reconciliation, Wave 1 --retry-pending, and dry-run --dry-run", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const relay = makeRelayMock();
    let clock = BASE_NOW;
    const vaultPath = path.join(dir, "mm-vault.json");
    let syncCalls = 0;
    let vaultBusy = true;
    let fundAttempt = 0;

    const exec = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => clock,
      powBits: 0,
      vaultPath,
      limits: DEFAULT_LIVE_LIMITS,
      relay,
      adapters: makeLiveAdapters({
        mmVaultSync: async () => {
          syncCalls += 1;
          return fullVaultStatus({ busy_pending_tx: vaultBusy });
        },
        mmVaultStatus: async () => fullVaultStatus({ busy_pending_tx: vaultBusy }),
        fundHtlc: async ({ retryPending }) => {
          fundAttempt += 1;
          if (!retryPending) {
            // First fresh attempt returns maybe_sent!
            return {
              ok: true,
              status: "submitted",
              txid: "aa".repeat(32),
              submit: { verdict: "maybe_sent" },
            };
          }
          // Retry-pending sees awaiting_finality (Wave 1 exit 0 JSON)
          return {
            ok: true,
            pending: true,
            status: "awaiting_finality",
            txid: "aa".repeat(32),
            payout_recipient: MAKER_NOID_SWAP,
            payout_micronoid: 1_000_000,
          };
        },
        tickSwap: async () => ({ phase: "checked", action: "FundNoid" }),
      }),
    });

    await exec.start(clock);
    assert.equal(syncCalls, 1, "start() must call mmVaultSync when vaultPath is set");

    const sid = HV2.newSwapId();
    const hl = "b5".repeat(32);
    exec.state.activeSwaps[sid] = {
      swap_id: sid,
      order_d: "12345678".repeat(4),
      quote_id: "eth-eth-sell-t0-shard0000001",
      side: "sell-noid",
      chain: "eth",
      network: "sepolia",
      asset: "ETH",
      fill_noid_micro: "1000000",
      locked_quote_units: "100000000000000",
      taker_pubkey: "ab".repeat(32),
      role: "alice",
      phase: "checked",
      terminal_phase: null,
      handover_snapshot: null,
      order_snapshot: null,
      session_dir: null,
      swap_file: path.join(dir, `${sid}.swap.json`),
      swap_file_ready: true,
      bundle_file: path.join(dir, `${sid}.bundle.json`),
      vault_path: vaultPath,
      hashlock: hl,
      contract_root: MAKER_NOID_SWAP,
      funding_intent_recorded: false,
      funded_txid: null,
      funding_quarantined: false,
      funding_pending_reconciliation: false,
      counter_lock_recorded: false,
      counter_lock_txid: null,
      board_stopped: false,
      board_released: false,
      unstarted_spends_revoked: false,
      created_at: clock,
      updated_at: clock,
      pre_restart: false,
    };

    // Tick 1: vault is busy -> MUST defer WITHOUT burning tombstone!
    const t1 = await exec.tickActiveSwaps(clock + 5);
    assert.equal(syncCalls, 2);
    assert.equal(t1.results[0].dispatched, "deferred_vault_busy_pending_tx");
    assert.equal(exec.state.fundedSwapIds[sid], undefined, "busy shard must NOT burn tombstone");
    assert.equal(fundAttempt, 0);

    // Tick 2: vault clears -> fresh fundHtlc returns maybe_sent -> funded_txid stays NULL & pending_reconciliation = true!
    vaultBusy = false;
    await exec.tickActiveSwaps(clock + 10);
    assert.equal(fundAttempt, 1);
    assert.equal(exec.state.activeSwaps[sid].funding_intent_recorded, true);
    assert.equal(exec.state.activeSwaps[sid].funded_txid, null, "maybe_sent MUST NOT record funded_txid");
    assert.equal(exec.state.activeSwaps[sid].funding_pending_reconciliation, true);

    // Tick 3: pending reconciliation runs --retry-pending -> awaiting_finality records funded_txid cleanly!
    await exec.tickActiveSwaps(clock + 15);
    assert.equal(fundAttempt, 2);
    assert.equal(exec.state.activeSwaps[sid].funded_txid, "aa".repeat(32));
    assert.equal(exec.state.activeSwaps[sid].funding_pending_reconciliation, false);

    await exec.stop();

    // Verify createCliAdapters.fundHtlc ALWAYS passes --dry-run when !live
    const dryCalls = [];
    const dryAdapters = createCliAdapters({
      live: false,
      vaultPath,
      noidRpc: "http://127.0.0.1:9601",
      spendingWallet: path.join(dir, "spend.wallet"),
      execFn: async (bin, args) => {
        dryCalls.push(args);
        return { stdout: '{"ok":true,"dry_run":true,"status":"dry_run"}', stderr: "", json: { ok: true, dry_run: true, status: "dry_run" } };
      },
    });
    await dryAdapters.fundHtlc({ bundleFile: path.join(dir, "b.json") });
    assert.ok(dryCalls[0].includes("--dry-run"), "dry-run fundHtlc MUST pass --dry-run");
  } finally {
    rmrf(dir);
  }
});

test("11e. [H-2] Amendment F: reserveFundingOnce flips nothing_funded=false on HandoverV2 and post-checked cancel never aborts swap", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const takerSk = N.generateSecretKey();
    const takerPub = N.getPublicKey(takerSk);
    const relay = makeRelayMock();
    let clock = BASE_NOW;
    const q = makeQuoteItem({ quote_id: "eth-eth-buy-t0-amendf000001", side: "buy-noid" });

    const exec = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => clock,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: DEFAULT_LIVE_LIMITS,
      buyCapConfig: { maxSingleBuyNoidMicro: "5000000", maxDailyBuyNoidMicro: "10000000" },
      readQuotes: () => makeQuoteSnapshot({ now: clock, quotes: [q] }),
      relay,
      adapters: makeLiveAdapters(),
    });
    await exec.start(clock);
    const p = await exec.pollQuotes(clock);
    const orderD = p.published[0].order_d;

    const { wrap, swapId } = makeSignedTakeWrap({
      takerSk,
      makerPub: exec.makerPub,
      orderD,
      side: "buy-noid",
      now: clock,
    });
    await exec.handleGiftwrap(wrap, clock);

    // Simulate funding reservation -> immediately sets nothing_funded = false on HandoverV2!
    const hv = exec._handovers.get(swapId);
    assert.equal(hv.snapshot().facts.nothingFunded, true);
    exec.reserveFundingOnce(swapId, "aa".repeat(32), "lock_counter", clock + 1);
    assert.equal(hv.snapshot().facts.nothingFunded, false, "reserveFundingOnce MUST flip nothing_funded=false");

    // Hostile cancel after funding reservation triggers board_stop, but swap MUST NOT be marked aborted!
    const cancelContent = HV2.serializeMessageV2({
      swap: swapId,
      taker: takerPub,
      seq: 2,
      type: "cancel",
      body: { code: "user" },
    });
    const { wrap: cancelWrap } = HV2.wrapMessageV2(cancelContent, takerSk, exec.makerPub, { now: clock + 2, backdateS: 0 });
    await exec.handleGiftwrap(cancelWrap, clock + 2);
    assert.equal(exec.state.activeSwaps[swapId].board_stopped, true);
    assert.equal(exec.state.activeSwaps[swapId].terminal_phase, null, "funded swap MUST NOT be marked aborted on cancel");

    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("11f. [H-3] DOUBLE_FUND_BLOCKED / MISSING_HASHLOCK on swap #1 quarantines & halts WITHOUT starving swap #2 reveal", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const relay = makeRelayMock();
    let clock = BASE_NOW;
    const q = makeQuoteItem({ quote_id: "eth-eth-sell-t0-starve000001" });
    let swap2RevealCalls = 0;

    // Deterministic swapIds: swap1 sorts strictly BEFORE swap2!
    const swap1 = "00".repeat(31) + "01";
    const swap2 = "ff".repeat(31) + "02";

    const exec = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => clock,
      powBits: 0,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: DEFAULT_LIVE_LIMITS,
      readQuotes: () => makeQuoteSnapshot({ now: clock, quotes: [q] }),
      relay,
      adapters: makeLiveAdapters({
        tickSwap: async (swap) => {
          if (swap.swap_id === swap1) return { phase: "checked", action: "FundNoid" };
          return { phase: "eth_locked", action: "RevealEth" };
        },
        revealCounter: async (swap) => {
          if (swap.swap_id === swap2) swap2RevealCalls += 1;
          return { txHash: "0x" + "ee".repeat(32) };
        },
      }),
    });
    await exec.start(clock);
    await exec.pollQuotes(clock);

    const makeSeededSwap = (sid, hl) => ({
      swap_id: sid,
      order_d: exec.state.quoteMap[q.quote_id].d,
      quote_id: q.quote_id,
      side: "sell-noid",
      chain: "eth",
      network: "sepolia",
      asset: "ETH",
      fill_noid_micro: q.noid_micro,
      locked_quote_units: q.quote_units,
      taker_pubkey: "ab".repeat(32),
      role: "alice",
      phase: "watching",
      terminal_phase: null,
      handover_snapshot: null,
      order_snapshot: null,
      session_dir: null,
      swap_file: path.join(dir, `${sid}.swap.json`),
      swap_file_ready: true,
      bundle_file: null,
      vault_path: null,
      hashlock: hl,
      contract_root: null,
      funding_intent_recorded: false,
      funded_txid: null,
      funding_quarantined: false,
      counter_lock_recorded: false,
      counter_lock_txid: null,
      board_stopped: false,
      board_released: false,
      unstarted_spends_revoked: false,
      created_at: clock,
      updated_at: clock,
      pre_restart: false,
    });

    // swap1 has null hashlock -> triggers MISSING_HASHLOCK!
    exec.state.activeSwaps[swap1] = makeSeededSwap(swap1, null);
    exec.state.activeSwaps[swap2] = makeSeededSwap(swap2, "22".repeat(32));

    const tRes = await exec.tickActiveSwaps(clock + 5);
    assert.equal(exec.state.halted, true, "MISSING_HASHLOCK must halt maker & withdraw quotes");
    assert.ok(exec.state.haltReasons.includes("MISSING_HASHLOCK"));
    assert.equal(exec.state.activeSwaps[swap1].funding_quarantined, true, "swap1 must be quarantined");
    assert.equal(swap2RevealCalls, 1, "swap2 urgent RevealEth MUST NOT be starved by swap1 MISSING_HASHLOCK!");
    assert.equal(tRes.results.length, 2);

    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("11g. [H-4] Single-PoW replay DoS: zero fsyncSync disk writes & zero processedWrapIds growth on declined takes, plus decline cap & minWrapPowBits config", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const attackerSk = N.generateSecretKey();
    const relay = makeRelayMock();
    let clock = BASE_NOW;
    const q = makeQuoteItem({ quote_id: "eth-eth-sell-t0-replay000001" });

    const exec = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => clock,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: DEFAULT_LIVE_LIMITS,
      readQuotes: () => makeQuoteSnapshot({ now: clock, quotes: [q] }),
      relay,
      adapters: makeLiveAdapters(),
    });
    await exec.start(clock);
    const p = await exec.pollQuotes(clock);
    const orderD = p.published[0].order_d;

    const statePath = path.join(dir, stateStore.STATE_FILENAME);
    const statBefore = fs.statSync(statePath);
    const wrapsBefore = exec.state.processedWrapIds.length;

    // Craft ONE valid 16-bit PoW take with wrong quote_units (declined bad_amount) and re-wrap it 15 times!
    const swapId = HV2.newSwapId();
    const takerPub = N.getPublicKey(attackerSk);
    const pow = HV2.computeTakePow(
      {
        order_d: orderD,
        swap: swapId,
        taker: takerPub,
        chain: "eth",
        network: "sepolia",
        asset: "ETH",
        side: "sell-noid",
        fill_noid_micro: "1000000",
        quote_units: "99999999999999",
      },
      16,
    );
    const content = HV2.serializeMessageV2({
      swap: swapId,
      taker: takerPub,
      seq: 1,
      type: "take",
      body: {
        order_d: orderD,
        chain: "eth",
        network: "sepolia",
        asset: "ETH",
        side: "sell-noid",
        fill_noid_micro: "1000000",
        quote_units: "99999999999999",
        pow_nonce: pow.pow_nonce,
      },
    });

    const r0 = await exec.handleGiftwrap(HV2.wrapMessageV2(content, attackerSk, exec.makerPub, { now: clock + 1, backdateS: 0 }).wrap, clock + 1);
    assert.equal(r0.declined, "bad_amount");
    for (let i = 0; i < 15; i++) {
      const freshWrap = HV2.wrapMessageV2(content, attackerSk, exec.makerPub, { now: clock + 2 + i, backdateS: 0 }).wrap;
      const ri = await exec.handleGiftwrap(freshWrap, clock + 2 + i);
      assert.equal(ri.ignored, "duplicate_declined_take");
    }

    assert.equal(relay.wraps.length, 1, "replayed declined take must emit at most 1 decline wrap");
    assert.equal(exec.state.processedWrapIds.length, wrapsBefore, "declined takes must NOT pollute processedWrapIds");
    assert.equal(fs.statSync(statePath).mtimeMs, statBefore.mtimeMs, "declined takes must perform ZERO disk writes");

    // Verify minWrapPowBits is allowed in CLI config
    const cfgPath = path.join(dir, "cfg.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ minWrapPowBits: 12 }), { mode: 0o600 });
    fs.chmodSync(cfgPath, 0o600);
    assert.equal(cli.loadConfigFile(cfgPath).minWrapPowBits, 12);

    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("11h. [H-8] Minimal allowlisted child env, immediate NOSTR secret env scrubbing, and URL API-key redaction", () => {
  const prevNostr = process.env.NO1D_MAKER_NOSTR_SECRET;
  const prevPass = process.env.SWAP_PASSPHRASE;
  try {
    process.env.NO1D_MAKER_NOSTR_SECRET = "11".repeat(32);
    process.env.SWAP_PASSPHRASE = "super-secret-passphrase";
    const childEnv = buildMinimalChildEnv({ ETH_RPC_URL: "http://127.0.0.1:8545" });
    assert.equal(childEnv.NO1D_MAKER_NOSTR_SECRET, undefined, "child env MUST NOT inherit NO1D_MAKER_NOSTR_SECRET");
    assert.equal(childEnv.SWAP_PASSPHRASE, undefined, "child env MUST NOT inherit SWAP_PASSPHRASE by default");
    assert.equal(childEnv.ETH_RPC_URL, "http://127.0.0.1:8545");

    // loadNostrSecretFromEnvOrFile scrubs secret env var when scrubEnv=true
    const fakeEnv = { NO1D_MAKER_NOSTR_SECRET: "22".repeat(32) };
    const buf = cli.loadNostrSecretFromEnvOrFile(fakeEnv, { scrubEnv: true });
    assert.equal(buf.toString("hex"), "22".repeat(32));
    assert.equal(fakeEnv.NO1D_MAKER_NOSTR_SECRET, undefined, "secret env var MUST be deleted immediately after read");
    buf.fill(0);

    // redactUrls strips credentials and API keys from URLs
    const redacted = redactUrls("RPC failed at https://eth-mainnet.g.alchemy.com/v2/SECRET_API_KEY_12345 timeout");
    assert.ok(!redacted.includes("SECRET_API_KEY_12345"));
    assert.ok(redacted.includes("https://<redacted>"));
  } finally {
    if (prevNostr === undefined) delete process.env.NO1D_MAKER_NOSTR_SECRET;
    else process.env.NO1D_MAKER_NOSTR_SECRET = prevNostr;
    if (prevPass === undefined) delete process.env.SWAP_PASSPHRASE;
    else process.env.SWAP_PASSPHRASE = prevPass;
  }
});

test("11i. [H-10] quotesFile 0600/hardlink enforcement, spread-inversion halt, mandatory live outflow caps, and buy-noid hot-balance gate", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const takerSk = N.generateSecretKey();
    const relay = makeRelayMock();

    // 1. parseMakerQuotesFile refuses 0644 and hardlinked files on POSIX
    if (process.platform !== "win32") {
      const qPath = path.join(dir, "quotes.json");
      const snap = makeQuoteSnapshot({ quotes: [makeQuoteItem()] });
      fs.writeFileSync(qPath, JSON.stringify(snap), { mode: 0o644 });
      fs.chmodSync(qPath, 0o644);
      assert.equal(obView.parseMakerQuotesFile(qPath).code, "INSECURE_PERMISSIONS");

      fs.chmodSync(qPath, 0o600);
      assert.equal(obView.parseMakerQuotesFile(qPath).ok, true);

      const hardPath = path.join(dir, "quotes-hard.json");
      fs.linkSync(qPath, hardPath);
      assert.equal(obView.parseMakerQuotesFile(qPath).code, "HARDLINK_REFUSED");
      fs.unlinkSync(hardPath);
    }

    // 2. Live mode refuses construction when hourly/daily outflow caps are omitted
    assert.throws(
      () =>
        new MakerExecutor({
          live: true,
          stateDir: dir,
          nostrSecret: makerSk,
          limits: { maxSwapNoidMicro: "5000000" },
          relay,
          adapters: makeLiveAdapters(),
        }),
      (err) => err && err.code === "MISSING_OUTFLOW_CAPS",
    );

    // 3. Spread inversion (bid >= ask on same pair) halts & withdraws all quotes!
    const crossedBid = makeQuoteItem({ quote_id: "eth-eth-buy-t0-cross0000001", side: "buy-noid", quote_units: "105000000000000" });
    const crossedAsk = makeQuoteItem({ quote_id: "eth-eth-sell-t0-cross0000002", side: "sell-noid", quote_units: "100000000000000" });
    const execCross = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => BASE_NOW,
      powBits: 0,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: DEFAULT_LIVE_LIMITS,
      readQuotes: () => makeQuoteSnapshot({ now: BASE_NOW, quotes: [crossedBid, crossedAsk] }),
      relay,
      adapters: makeLiveAdapters(),
    });
    await execCross.start(BASE_NOW);
    const crossRes = await execCross.pollQuotes(BASE_NOW);
    assert.equal(crossRes.ok, false);
    assert.equal(crossRes.code, "SPREAD_INVERSION");
    assert.equal(execCross.state.halted, true);
    await execCross.stop();

    // 4. Hot-balance check via checkBobReady declines buy-noid take when depositCovered === false
    const dir2 = makeTempDir();
    try {
      const buyQ = makeQuoteItem({ quote_id: "eth-eth-buy-t0-hotbal000001", side: "buy-noid" });
      const execBal = new MakerExecutor({
        live: true,
        stateDir: dir2,
        nostrSecret: makerSk,
        now: () => BASE_NOW,
        powBits: 0,
        minTakePowBits: 16,
        wrapBackdateS: 0,
        addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
        limits: DEFAULT_LIVE_LIMITS,
        buyCapConfig: { maxSingleBuyNoidMicro: "5000000", maxDailyBuyNoidMicro: "10000000" },
        readQuotes: () => makeQuoteSnapshot({ now: BASE_NOW, quotes: [buyQ] }),
        relay: makeRelayMock(),
        adapters: makeLiveAdapters({
          checkBobReady: async () => ({ depositCovered: false, approvalInForce: false }),
        }),
      });
      await execBal.start(BASE_NOW);
      const pub = await execBal.pollQuotes(BASE_NOW);
      const { wrap } = makeSignedTakeWrap({
        takerSk,
        makerPub: execBal.makerPub,
        orderD: pub.published[0].order_d,
        side: "buy-noid",
        now: BASE_NOW + 1,
      });
      const res = await execBal.handleGiftwrap(wrap, BASE_NOW + 1);
      assert.equal(res.declined, "busy");
      assert.equal(execBal.activeSwapCount(), 0);
      await execBal.stop();
    } finally {
      rmrf(dir2);
    }
  } finally {
    rmrf(dir);
  }
});

test("11j. [H-11] Headless Linux lockfile safety: boot_id reboot reclaim, pid_starttime reuse reclaim, nlink===2 orphan cleanup, and stale .reclaim.lock recovery", () => {
  const dir = makeTempDir();
  try {
    const lockPath = path.join(dir, stateStore.LOCK_FILENAME);
    const reclaimPath = path.join(dir, stateStore.RECLAIM_LOCK_FILENAME);

    // 1. Reboot PID reuse: lock holds process.pid (alive!) with OLD boot_id -> MUST reclaim cleanly!
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, nonce: "11".repeat(16), acquired_at: BASE_NOW - 10, boot_id: "boot-old" }) + "\n",
      { mode: 0o600 },
    );
    fs.chmodSync(lockPath, 0o600);
    const recBoot = stateStore.acquireExecutorLock(dir, {
      allowStaleReclaim: true,
      now: () => BASE_NOW,
      bootIdFn: () => "boot-new",
    });
    assert.equal(recBoot.pid, process.pid);
    recBoot.release();

    // 2. Same-boot PID reuse: lock holds process.pid (alive!) with OLD pid_starttime -> MUST reclaim cleanly!
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        nonce: "22".repeat(16),
        acquired_at: BASE_NOW - 10,
        boot_id: "boot-same",
        pid_starttime: "10001",
      }) + "\n",
      { mode: 0o600 },
    );
    fs.chmodSync(lockPath, 0o600);
    const recStart = stateStore.acquireExecutorLock(dir, {
      allowStaleReclaim: true,
      now: () => BASE_NOW,
      bootIdFn: () => "boot-same",
      pidStartTimeFn: () => "99999",
    });
    recStart.release();

    // 3. Crash mid linkSync/unlinkSync (nlink === 2 with matching dead-PID orphan tmp) -> MUST recover cleanly!
    const orphanTmp = path.join(dir, `.${stateStore.LOCK_FILENAME}.999999999.aabbccddeeff.tmp`);
    fs.writeFileSync(
      orphanTmp,
      JSON.stringify({ pid: 999999999, nonce: "33".repeat(16), acquired_at: BASE_NOW - 50 }) + "\n",
      { mode: 0o600 },
    );
    fs.chmodSync(orphanTmp, 0o600);
    fs.linkSync(orphanTmp, lockPath);
    assert.equal(fs.lstatSync(lockPath).nlink, 2);
    const recNlink2 = stateStore.acquireExecutorLock(dir, { allowStaleReclaim: true, now: () => BASE_NOW });
    assert.equal(fs.existsSync(orphanTmp), false, "orphan lock tmp must be unlinked");
    recNlink2.release();

    // 4. Stale `.maker-executor.reclaim.lock` left behind by dead PID -> MUST recover cleanly!
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999999999, nonce: "44".repeat(16), acquired_at: BASE_NOW - 50 }) + "\n",
      { mode: 0o600 },
    );
    fs.chmodSync(lockPath, 0o600);
    fs.writeFileSync(
      reclaimPath,
      JSON.stringify({ pid: 999999998, nonce: "55".repeat(16), acquired_at: BASE_NOW - 50 }) + "\n",
      { mode: 0o600 },
    );
    fs.chmodSync(reclaimPath, 0o600);
    const recReclaim = stateStore.acquireExecutorLock(dir, { allowStaleReclaim: true, now: () => BASE_NOW });
    assert.equal(fs.existsSync(reclaimPath), false);
    recReclaim.release();
  } finally {
    rmrf(dir);
  }
});

test("11k. [H-12, M-2, M-3, M-4, M-7, LOW-2] Handover snapshot validation, stale-price snipe rejection, quoteMap closed transition + TOO_LARGE halt withdraw, swapId collision & EEXIST guard, nested config allowlists", async () => {
  const dir = makeTempDir();
  try {
    // 1. [H-12] validateExecutorState rejects tampered handover_snapshot via HV2.validateHandoverState
    const badState = stateStore.createEmptyExecutorState();
    const sid = HV2.newSwapId();
    badState.activeSwaps[sid] = {
      swap_id: sid,
      order_d: "12345678".repeat(4),
      quote_id: "eth-eth-sell-t0-badhv0000001",
      side: "sell-noid",
      chain: "eth",
      network: "sepolia",
      asset: "ETH",
      fill_noid_micro: "1000000",
      locked_quote_units: "100000000000000",
      taker_pubkey: "ab".repeat(32),
      role: "alice",
      phase: "idle",
      terminal_phase: null,
      handover_snapshot: { phase: "evil_corrupted_phase" },
      order_snapshot: null,
      session_dir: null,
      swap_file: null,
      bundle_file: null,
      vault_path: null,
      hashlock: null,
      contract_root: null,
      funding_intent_recorded: false,
      funded_txid: null,
      counter_lock_recorded: false,
      counter_lock_txid: null,
      board_stopped: false,
      board_released: false,
      unstarted_spends_revoked: false,
      created_at: BASE_NOW,
      updated_at: BASE_NOW,
      pre_restart: false,
    };
    assert.throws(
      () => stateStore.validateExecutorState(badState),
      (err) => err && err.code === "INVALID_SCHEMA" && err.message.includes("handover_snapshot"),
    );

    // 2. [M-4] writeFileAtomic0600 exclusive throws FILE_COLLISION on differing existing bytes, succeeds on identical bytes
    const exPath = path.join(dir, "bundle.json");
    writeFileAtomic0600(exPath, '{"a":1}\n', { exclusive: true });
    writeFileAtomic0600(exPath, '{"a":1}\n', { exclusive: true }); // idempotent
    assert.throws(
      () => writeFileAtomic0600(exPath, '{"a":2}\n', { exclusive: true }),
      (err) => err && err.code === "FILE_COLLISION",
    );

    // 3. [LOW-2] loadConfigFile rejects unknown nested keys in cli / limits / addresses / takerGuardConfig / buyCapConfig
    const badCfgPath = path.join(dir, "bad-nested.json");
    for (const payload of [
      { cli: { bogusCliKey: 1 } },
      { cli: { timeouts: { bogusTimeout: 1000 } } },
      { limits: { bogusLimitKey: "1" } },
      { addresses: { bogusAddrKey: "x" } },
      { takerGuardConfig: { bogusGuardKey: 1 } },
      { buyCapConfig: { bogusBuyKey: 1 } },
    ]) {
      fs.writeFileSync(badCfgPath, JSON.stringify(payload), { mode: 0o600 });
      fs.chmodSync(badCfgPath, 0o600);
      assert.throws(
        () => cli.loadConfigFile(badCfgPath),
        (err) => err && err.code === "UNKNOWN_CONFIG_KEY",
        `must reject ${JSON.stringify(payload)}`,
      );
    }

    // 4. [M-2, M-3, M-4, M-7] Stale-price take declined, reused fundedSwapId rejected, terminal closes quoteMap, _haltUnlocked withdraws even when _persistState throws TOO_LARGE
    const makerSk = N.generateSecretKey();
    const takerSk = N.generateSecretKey();
    const relay = makeRelayMock();
    let clock = BASE_NOW;
    const q = makeQuoteItem({ quote_id: "eth-eth-sell-t0-m23470000001" });

    const exec = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => clock,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: { ...DEFAULT_LIVE_LIMITS, maxQuoteAgeS: 60 },
      readQuotes: () => makeQuoteSnapshot({ now: clock, quotes: [q] }),
      relay,
      adapters: makeLiveAdapters(),
    });
    await exec.start(clock);
    const pub = await exec.pollQuotes(clock);
    const orderD = pub.published[0].order_d;

    // [M-2] Take arriving past maxQuoteAgeS (60s) from lastQuoteGeneratedAt is declined "stale_price"!
    const { wrap: staleWrap } = makeSignedTakeWrap({ takerSk, makerPub: exec.makerPub, orderD, now: clock + 90 });
    const staleRes = await exec.handleGiftwrap(staleWrap, clock + 90);
    assert.equal(staleRes.declined, "stale_price");

    // [M-4] Take reusing a swapId already in fundedSwapIds is declined!
    const reusedSid = HV2.newSwapId();
    exec.state.fundedSwapIds[reusedSid] = { recorded_at: clock, kind: "fund_htlc", txid: "aa".repeat(32), hashlock: "bb".repeat(32) };
    const { wrap: reuseWrap } = makeSignedTakeWrap({ takerSk, makerPub: exec.makerPub, orderD, swapId: reusedSid, now: clock + 5 });
    const reuseRes = await exec.handleGiftwrap(reuseWrap, clock + 5);
    assert.equal(reuseRes.declined, "busy");

    // [M-3] _haltUnlocked MUST still withdraw open quotes even if _persistState throws TOO_LARGE!
    const origPersist = exec._persistState.bind(exec);
    exec._persistState = () => {
      throw new stateStore.ExecutorStateError("TOO_LARGE", "simulated 4 MiB overflow");
    };
    const haltRes = await exec.halt("TEST_OVERFLOW", clock + 10);
    assert.equal(haltRes.halted, true);
    assert.equal(haltRes.withdrawn.length, 1, "_haltUnlocked must withdraw open quotes despite TOO_LARGE");
    exec._persistState = origPersist;

    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

// ====================================================================================================================
// Re-audit batch N-1 .. N-12: regression tests with fake adapters (the real-binary behaviour is in Wave 4's E2E).
// ====================================================================================================================

/** Seed `dir` with an executor state holding `swaps` (each merged over a valid live swap entry), then return the stateDir. */
function seedNSwapState(dir, swaps, extra = {}) {
  const st = stateStore.createEmptyExecutorState();
  for (const sw of swaps) {
    st.activeSwaps[sw.swap_id] = {
      swap_id: sw.swap_id,
      order_d: "12345678".repeat(4),
      quote_id: "eth-eth-sell-t0-nbatch0000001",
      side: "sell-noid",
      chain: "eth",
      network: "sepolia",
      asset: "ETH",
      fill_noid_micro: "5000000",
      locked_quote_units: "500000000000000",
      taker_pubkey: "aa".repeat(32),
      role: "alice",
      phase: "lock_final",
      terminal_phase: null,
      handover_snapshot: null,
      order_snapshot: null,
      session_dir: dir,
      swap_file: path.join(dir, `${sw.swap_id}.swap.json`),
      swap_file_ready: true,
      bundle_file: path.join(dir, `${sw.swap_id}.bundle.json`),
      vault_path: path.join(dir, "mm-vault.json"),
      hashlock: "ab".repeat(32),
      contract_root: MAKER_NOID,
      funding_intent_recorded: false,
      funded_txid: null,
      funding_quarantined: false,
      funding_pending_reconciliation: false,
      counter_lock_recorded: false,
      counter_lock_txid: null,
      eth_from_block: null,
      reveal_tx_hash: null,
      reveal_reverted: false,
      counter_swept: false,
      counter_sweep_txid: null,
      board_stopped: false,
      board_released: false,
      unstarted_spends_revoked: false,
      created_at: BASE_NOW - 1000,
      updated_at: BASE_NOW - 1000,
      pre_restart: false,
      ...sw,
    };
  }
  Object.assign(st, extra);
  stateStore.saveExecutorState(dir, st);
}

function nExecutor(dir, adapters, clockRef, extraOpts = {}) {
  return new MakerExecutor({
    live: true,
    stateDir: dir,
    nostrSecret: N.generateSecretKey(),
    now: () => clockRef.t,
    powBits: 0,
    vaultPath: path.join(dir, "mm-vault.json"),
    addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
    limits: DEFAULT_LIVE_LIMITS,
    relay: makeRelayMock(),
    adapters: makeLiveAdapters(adapters),
    ...extraOpts,
  });
}

const heldTick = (kind, decidedAt, params = {}, extra = {}) => ({
  phase: "lock_final",
  phase_after: "lock_final",
  action: { action: "wait", reason: `intent ${kind} pending` },
  intent: { status: "held", intent: { action: kind, decided_at: decidedAt, params } },
  ...extra,
});

test("N-2. held intents: re-dispatch lock only when nothing is in flight, cancel a held fund with no pending_tx, fee-bump a stuck reveal", async () => {
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    const sBob = "b1".repeat(32);
    const sBobTx = "b2".repeat(32);
    const sBobPend = "b3".repeat(32);
    const sAlice = "a1".repeat(32);
    const sRev = "c1".repeat(32);
    const sLate = "c2".repeat(32);
    const common = { role: "bob", side: "buy-noid", counter_lock_recorded: false };
    seedNSwapState(dir, [
      { swap_id: sBob, ...common },
      { swap_id: sBobTx, ...common, counter_lock_recorded: true, counter_lock_txid: "0x" + "ee".repeat(32) },
      { swap_id: sBobPend, ...common },
      { swap_id: sAlice, role: "alice" },
      { swap_id: sRev, role: "alice", reveal_tx_hash: "0x" + "d1".repeat(32), reveal_sent_at: BASE_NOW - 400 },
      { swap_id: sLate, role: "alice", reveal_tx_hash: "0x" + "d2".repeat(32), reveal_sent_at: BASE_NOW - 400 },
    ]);
    const calls = { lock: [], cancel: [], reveal: [], fund: [] };
    const pendingFor = new Set([sBobPend]);
    const exec = nExecutor(
      dir,
      {
        tickSwap: async (swap) => {
          if (swap.swap_id === sBob || swap.swap_id === sBobTx || swap.swap_id === sBobPend) {
            return heldTick("lock_eth", BASE_NOW - 100);
          }
          if (swap.swap_id === sAlice) return heldTick("fund_noid", BASE_NOW - 100);
          if (swap.swap_id === sRev) return heldTick("reveal_eth", BASE_NOW - 500, { late_cutoff: BASE_NOW + 600 });
          return heldTick("reveal_eth", BASE_NOW - 500, { late_cutoff: BASE_NOW - 1 });
        },
        prepareLockApproval: async () => ({ approved_intent: "1", approved_terms: "00".repeat(32), approved_at: "2" }),
        ethSignerPending: async (swap) => ({ pending: pendingFor.has(swap.swap_id) }),
        lockCounter: async (swap) => {
          calls.lock.push(swap.swap_id);
          return { txHash: "0x" + "99".repeat(32) };
        },
        cancelIntent: async (swap) => {
          calls.cancel.push(swap.swap_id);
          return { cancelled: true };
        },
        fundHtlc: async ({ swap, retryPending }) => {
          calls.fund.push({ id: swap.swap_id, retryPending });
          return { ok: true, status: "no_pending_tx", pending: false };
        },
        revealCounter: async (swap, _t, _n, o) => {
          calls.reveal.push({ id: swap.swap_id, ...o });
          return { txHash: "0x" + "d9".repeat(32) };
        },
      },
      clock,
    );
    exec.on("alert", () => {});
    await exec.start(clock.t);
    await exec.tickActiveSwaps(clock.t);

    // a held lock with no hash and nothing in the mempool is sent again; with a hash, or with a signer tx pending, it is not.
    assert.deepEqual(calls.lock, [sBob]);
    assert.equal(exec.state.activeSwaps[sBob].counter_lock_txid, "0x" + "99".repeat(32));
    assert.ok(exec.state.fundedSwapIds[sBob], "tombstone is burnt when the lock hash is booked");
    // a held fund_noid whose vault holds nothing is a definite pre-send state: the intent is cancelled, no fresh funding, no tombstone.
    assert.deepEqual(calls.cancel, [sAlice]);
    assert.deepEqual(calls.fund, [{ id: sAlice, retryPending: true }]);
    assert.equal(exec.state.fundedSwapIds[sAlice], undefined);
    // a stuck reveal is replaced with an escalated fee; one past T_reveal - DE is NOT, and raises an alert instead.
    assert.deepEqual(calls.reveal.map((c) => [c.id, c.replace, c.feeEscalation, c.replaceTx]), [[sRev, true, 1, "0x" + "d1".repeat(32)]]);
    assert.equal(exec.state.activeSwaps[sRev].reveal_bump_count, 1);
    assert.equal(exec.state.activeSwaps[sRev].reveal_tx_hash, "0x" + "d9".repeat(32));
    assert.equal(exec.state.activeSwaps[sLate].needs_operator_attention, true);
    assert.equal(exec.state.activeSwaps[sLate].operator_attention_parked, undefined, "a stuck reveal alerts but keeps being ticked");

    // grace: nothing is re-sent again within `intentRedispatchGraceS` of the last attempt.
    calls.lock.length = 0;
    await exec.tickActiveSwaps(clock.t + 1);
    assert.deepEqual(calls.lock, []);
    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("N-3. a refusal before persist burns no tombstone and no cap, backs off, then a confirmed funding burns both", async () => {
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    const sid = "d1".repeat(32);
    seedNSwapState(dir, [{ swap_id: sid, role: "alice", phase: "checked" }]);
    let calls = 0;
    let answer = { ok: false, status: "refused_before_persist", pending: false, refused_reason: "exceeds remaining period budget" };
    const exec = nExecutor(
      dir,
      {
        tickSwap: async () => ({ phase: "checked", phase_after: "checked", action: { action: "fund_noid" }, intent: { status: "recorded" } }),
        fundHtlc: async () => {
          calls += 1;
          return answer;
        },
      },
      clock,
    );
    exec.on("alert", () => {});
    await exec.start(clock.t);
    const r1 = await exec.tickActiveSwaps(clock.t);
    assert.equal(r1.results[0].dispatched, "fund_noid_refused");
    assert.equal(r1.ok, true, "a clean refusal is not a settlement error");
    const sw = exec.state.activeSwaps[sid];
    assert.equal(exec.state.fundedSwapIds[sid], undefined);
    assert.equal(exec.state.fundedHashlocks["ab".repeat(32)], undefined);
    assert.equal(sw.funding_intent_recorded, false);
    assert.equal(sw.funding_attempt_kind, null, "the durable attempt marker is released");
    assert.equal(exec.state.outflowLedger.entries.length, 0, "no outflow cap consumed");
    assert.equal(sw.funding_refusal_count, 1);
    assert.ok(sw.funding_retry_after > clock.t);
    assert.match(sw.funding_last_refusal, /remaining period budget/);

    // inside the back-off: no CLI call
    const r2 = await exec.tickActiveSwaps(clock.t + 1);
    assert.equal(r2.results[0].dispatched, "fund_noid_backoff");
    assert.equal(calls, 1);

    // after the back-off the vault accepts: now (and only now) the tombstone and the cap are booked
    answer = { ok: true, status: "submitted", txid: "ab".repeat(32), submit: { verdict: "sent" }, pending: true };
    clock.t += 600;
    await exec.tickActiveSwaps(clock.t);
    assert.equal(calls, 2);
    assert.equal(exec.state.fundedSwapIds[sid].txid, "ab".repeat(32));
    assert.equal(exec.state.outflowLedger.entries.length, 1);
    assert.equal(exec.state.activeSwaps[sid].funded_txid, "ab".repeat(32));
    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("N-3. a crash between the CLI persisting pending_tx and the commit is ADOPTED on restart (never funded twice); a refusal is never read as 'nothing persisted'", async () => {
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    const sid = "d2".repeat(32);
    // the durable marker a crashed executor left behind: attempt started, no tombstone, no funded_txid
    seedNSwapState(dir, [{ swap_id: sid, role: "alice", phase: "checked", funding_attempt_kind: "fund_htlc", funding_attempt_at: BASE_NOW - 50 }]);
    const calls = [];
    const exec = nExecutor(
      dir,
      {
        tickSwap: async () => ({ phase: "checked", phase_after: "checked", action: { action: "wait" }, intent: { status: "held", intent: { action: "fund_noid", decided_at: BASE_NOW - 60, params: {} } } }),
        fundHtlc: async ({ retryPending }) => {
          calls.push(retryPending);
          return { ok: true, status: "awaiting_finality", pending: true, txid: "cd".repeat(32), payout_recipient: MAKER_NOID, payout_micronoid: 5000000 };
        },
      },
      clock,
    );
    await exec.start(clock.t);
    await exec.tickActiveSwaps(clock.t);
    assert.deepEqual(calls, [true], "only --retry-pending is ever called over a leftover marker");
    assert.equal(exec.state.fundedSwapIds[sid].txid, "cd".repeat(32));
    assert.equal(exec.state.activeSwaps[sid].funding_attempt_kind, null);
    await exec.stop();

    // _adoptPersistedFunding: a refusal body is UNKNOWN, a no_pending_tx body is KNOWN
    const dir2 = makeTempDir();
    try {
      const sid2 = "d3".repeat(32);
      seedNSwapState(dir2, [{ swap_id: sid2, role: "alice" }]);
      let body = { ok: false, status: "refused_before_persist", pending: false };
      const ex2 = nExecutor(dir2, { fundHtlc: async () => body }, clock);
      await ex2.start(clock.t);
      const sw2 = ex2.state.activeSwaps[sid2];
      assert.deepEqual(await ex2._adoptPersistedFunding(sw2, null, "ab".repeat(32), clock.t), { adopted: false, known: false });
      body = { ok: true, status: "no_pending_tx", pending: false };
      assert.deepEqual(await ex2._adoptPersistedFunding(sw2, null, "ab".repeat(32), clock.t), { adopted: false, known: true });
      await ex2.stop();
    } finally {
      rmrf(dir2);
    }
  } finally {
    rmrf(dir);
  }
});

test("N-3. a sell-noid take the vault shard cannot cover is declined at acceptance; one it can cover is accepted", async () => {
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    let status = fullVaultStatus({ remaining_budget_micronoid: 1_000_000, balance_micronoid: 900_000_000_000 });
    const takerSk = N.generateSecretKey();
    const exec = nExecutor(
      dir,
      { mmVaultStatus: async () => status, mmVaultSync: async () => status },
      clock,
      {
        minTakePowBits: 16,
        wrapBackdateS: 0,
        readQuotes: () => makeQuoteSnapshot({ now: clock.t, quotes: [makeQuoteItem({ quote_id: "eth-eth-sell-t0-budget0000001" })] }),
      },
    );
    await exec.start(clock.t);
    const p = await exec.pollQuotes(clock.t);
    const { wrap, swapId } = makeSignedTakeWrap({ takerSk, makerPub: exec.makerPub, orderD: p.published[0].order_d, side: "sell-noid", now: clock.t });
    const res = await exec.handleGiftwrap(wrap, clock.t);
    assert.equal(res.declined, "cap_exceeded", JSON.stringify(res));
    assert.equal(exec.state.activeSwaps[swapId], undefined);
    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("N-4. one vault mutex, idle throttle, clean-idle breaker reset, transient errors stay out of the breaker, non-fatal startup sync", async () => {
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    let active = 0;
    let maxActive = 0;
    let syncs = 0;
    let failMode = null;
    const exec = nExecutor(
      dir,
      {
        mmVaultSync: async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          syncs += 1;
          await new Promise((r) => setTimeout(r, 15));
          active -= 1;
          if (failMode === "transient") throw new Error("mm-vault sync failed: transport: timed out waiting for the reply");
          // Sepolia soak: a lagging node is transient too (it was a sticky CONSECUTIVE_ERRORS halt)
          if (failMode === "lag") throw new Error("swap-cli failed: error: Parano1d preflight failed (refusing sync): tip block header timestamp 1796996807 trails wall clock 1796997139 by 332 s (limit 300 s): node lags (F5)");
          if (failMode === "hard") throw new Error("engine refused: state file is inconsistent");
          return fullVaultStatus();
        },
        mmVaultStatus: async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, 15));
          active -= 1;
          return fullVaultStatus();
        },
      },
      clock,
      { vaultIdleSyncIntervalS: 45 },
    );
    exec.on("error", () => {});
    exec.on("degraded", () => {});

    // startup sync failure is NOT fatal: the executor starts degraded
    failMode = "transient";
    await exec.start(clock.t);
    assert.equal(exec.started, true);
    assert.equal(exec.status().degraded.subsystem, "vault_sync_startup");
    // while degraded it takes no new swap
    assert.equal(exec.state.consecutiveSettlementErrors, 0);

    // transient read errors never count towards the permanent breaker, however many there are
    for (let i = 0; i < 6; i++) {
      clock.t += 1;
      await exec.tickActiveSwaps(clock.t);
    }
    assert.equal(exec.state.consecutiveSettlementErrors, 0);
    assert.equal(exec.state.halted, false);
    assert.ok(exec.status().degraded);
    failMode = "lag";
    for (let i = 0; i < 6; i++) {
      clock.t += 1;
      await exec.tickActiveSwaps(clock.t);
    }
    assert.equal(exec.state.consecutiveSettlementErrors, 0, "node lag never feeds the breaker");
    assert.equal(exec.state.halted, false);

    // recovery: a clean sync clears the degraded state; the idle heartbeat is throttled to one per 45 s
    failMode = null;
    clock.t += 1;
    await exec.tickActiveSwaps(clock.t);
    assert.equal(exec.status().degraded, null);
    const base = syncs;
    for (let i = 0; i < 10; i++) {
      clock.t += 2;
      await exec.tickActiveSwaps(clock.t);
    }
    assert.equal(syncs, base, "idle ticks inside the throttle window do not sync");
    clock.t += 45;
    await exec.tickActiveSwaps(clock.t);
    assert.equal(syncs, base + 1);

    // a clean idle sync resets a stale settlement counter
    exec.state.consecutiveSettlementErrors = 2;
    clock.t += 46;
    await exec.tickActiveSwaps(clock.t);
    assert.equal(exec.state.consecutiveSettlementErrors, 0);

    // a NON-transient sync failure still trips the breaker after maxConsecutiveErrors
    failMode = "hard";
    for (let i = 0; i < 3; i++) {
      clock.t += 46;
      await exec.tickActiveSwaps(clock.t);
    }
    assert.equal(exec.state.halted, true);

    // the vault mutex: concurrent calls never overlap
    failMode = null;
    maxActive = 0;
    await Promise.all([exec._vaultCall("mmVaultSync", {}), exec._vaultCall("mmVaultStatus", {}), exec._vaultCall("mmVaultSync", {})]);
    assert.equal(maxActive, 1);
    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("N-4/N-9. --clear-halt clears only the latch and keeps every tombstone; the CLI reclaims a provably-dead stale lock by default", async () => {
  const dir = makeTempDir();
  try {
    const sid = "f1".repeat(32);
    seedNSwapState(dir, [{ swap_id: sid, funding_quarantined: true }], {
      halted: true,
      haltReasons: ["CONSECUTIVE_ERRORS", "DOUBLE_FUND_BLOCKED"],
      consecutiveErrors: 3,
      consecutiveSettlementErrors: 3,
      fundedSwapIds: { [sid]: { recorded_at: BASE_NOW - 10, kind: "fund_htlc", txid: null, hashlock: "ab".repeat(32) } },
      fundedHashlocks: { ["ab".repeat(32)]: { swap_id: sid, recorded_at: BASE_NOW - 10, kind: "fund_htlc", txid: null } },
    });
    // a lockfile whose holder died (a child that took the lock and exited without releasing it)
    const { spawnSync } = require("node:child_process");
    const stateJs = path.resolve(__dirname, "../lib/maker-executor-state.js");
    const child = spawnSync(
      process.execPath,
      ["-e", `require(${JSON.stringify(stateJs)}).acquireExecutorLock(${JSON.stringify(dir)}); process.exit(0);`],
      { encoding: "utf8" },
    );
    assert.equal(child.status, 0, child.stderr);
    assert.equal(fs.existsSync(path.join(dir, stateStore.LOCK_FILENAME)), true, "the dead holder left its lockfile");

    const lines = [];
    const res = await cli.runCli(["--clear-halt", "--state-dir", dir, "--json"], { stdout: { write: (x) => lines.push(x) }, stderr: { write() {} } });
    assert.equal(res.code, 0);
    assert.equal(res.clearHalt.cleared, true);
    assert.equal(res.clearHalt.tombstonedSwaps, 1);
    const after = stateStore.loadExecutorState(dir);
    assert.equal(after.halted, false);
    assert.deepEqual(after.haltReasons, []);
    assert.equal(after.consecutiveSettlementErrors, 0);
    assert.ok(after.fundedSwapIds[sid], "tombstones survive --clear-halt");
    assert.ok(after.fundedHashlocks["ab".repeat(32)]);
    assert.equal(after.activeSwaps[sid].funding_quarantined, true, "a quarantined swap stays quarantined");
    assert.equal(fs.existsSync(path.join(dir, stateStore.LOCK_FILENAME)), false, "the lock is released");
    assert.throws(() => cli.parseCliArgs(["--clear-halt=1"]), /takes no value/);
    // opt-out: config allowStaleReclaim=false leaves the stale lock in place and refuses
  } finally {
    rmrf(dir);
  }
});

test("N-7/N-8. a dry-run answer is never a funding; real-CLI answers without a verdict are not recorded; `{}` is rejected by the real adapters", async () => {
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    const sid = "e1".repeat(32);
    seedNSwapState(dir, [{ swap_id: sid, role: "alice", phase: "checked" }]);
    let answer = { ok: true, dry_run: true, status: "dry_run", txid: "ab".repeat(32) };
    const exec = nExecutor(
      dir,
      {
        tickSwap: async () => ({ phase: "checked", phase_after: "checked", action: { action: "fund_noid" }, intent: { status: "recorded" } }),
        fundHtlc: async () => answer,
      },
      clock,
    );
    await exec.start(clock.t);
    await exec.tickActiveSwaps(clock.t);
    assert.equal(exec.state.activeSwaps[sid].funded_txid, null, "dry_run === true is never recorded");
    assert.equal(exec.state.fundedSwapIds[sid], undefined);
    // an answer with a txid but no submit verdict, from the real CLI adapters, is not a send either
    exec.adapters.realCli = true;
    answer = { ok: true, status: "submitted", txid: "ab".repeat(32) };
    clock.t += 1;
    await exec.tickActiveSwaps(clock.t);
    assert.equal(exec.state.activeSwaps[sid].funded_txid, null, "verdict === null in real CLI mode is never recorded");
    assert.equal(exec.state.fundedSwapIds[sid], undefined);
    await exec.stop();

    // N-8: the real adapters refuse an empty object for every call the executor decides on
    const adapters = createCliAdapters({
      live: true,
      noidRpc: "http://127.0.0.1:8332",
      ethRpc: "http://127.0.0.1:8545",
      vaultPath: path.join(dir, "v.json"),
      spendingWallet: path.join(dir, "w.json"),
      ethKeyFile: path.join(dir, "e.key"),
      execFn: async () => ({ stdout: "{}", stderr: "", json: {} }),
    });
    await assert.rejects(adapters.mmVaultSync({}), /missing mandatory key/);
    await assert.rejects(adapters.mmVaultStatus({}), /missing mandatory key/);
    await assert.rejects(adapters.fundHtlc({ bundleFile: path.join(dir, "b.json") }), /missing mandatory key/);
    await assert.rejects(adapters.tickSwap({ chain: "eth", swap_file: path.join(dir, "s.json") }, clock.t, { live: true }), /missing mandatory key/);
  } finally {
    rmrf(dir);
  }
});

test("N-10. a new eth swap pins eth_from_block (live tip minus lookback) at take acceptance", async () => {
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    const takerSk = N.generateSecretKey();
    const exec = nExecutor(
      dir,
      { readEthTip: async () => 5000 },
      clock,
      {
        ethFromBlockLookback: 1000,
        minTakePowBits: 16,
        wrapBackdateS: 0,
        readQuotes: () => makeQuoteSnapshot({ now: clock.t, quotes: [makeQuoteItem({ quote_id: "eth-eth-sell-t0-fromblk000001" })] }),
      },
    );
    await exec.start(clock.t);
    const p = await exec.pollQuotes(clock.t);
    const { wrap, swapId } = makeSignedTakeWrap({ takerSk, makerPub: exec.makerPub, orderD: p.published[0].order_d, side: "sell-noid", now: clock.t });
    const res = await exec.handleGiftwrap(wrap, clock.t);
    assert.equal(res.accepted, true, JSON.stringify(res));
    assert.equal(exec.state.activeSwaps[swapId].eth_from_block, 4000);
    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("N-12. cold_recovery_required raises a loud alert, parks the swap outside maxConcurrentSwaps and stops re-dispatching it", async () => {
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    const sid = "f2".repeat(32);
    seedNSwapState(dir, [{ swap_id: sid, role: "alice", phase: "refund_due" }]);
    let refunds = 0;
    const exec = nExecutor(
      dir,
      {
        tickSwap: async () => ({ phase: "refund_due", phase_after: "refund_due", action: { action: "refund_noid" }, intent: { status: "none" } }),
        refundNoid: async () => {
          refunds += 1;
          return { ok: true, status: "cold_recovery_required", cold_recovery_required: true, message: "recover with the cold key" };
        },
      },
      clock,
      { limits: { ...DEFAULT_LIVE_LIMITS, maxConcurrentSwaps: 1 } },
    );
    const alerts = [];
    const errors = [];
    exec.on("alert", (a) => alerts.push(a));
    exec.on("error", (e) => errors.push(e.message));
    await exec.start(clock.t);
    assert.equal(exec.activeSwapCount(), 1);
    const r = await exec.tickActiveSwaps(clock.t);
    assert.equal(r.results[0].dispatched, "cold_recovery_required");
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].code, "COLD_RECOVERY_REQUIRED");
    assert.match(errors[0], /ALERT COLD_RECOVERY_REQUIRED/);
    assert.equal(exec.activeSwapCount(), 0, "the parked swap holds no concurrency slot");
    assert.equal(exec.status().operatorAttention[0].parked, true);
    assert.equal(exec.state.activeSwaps[sid].terminal_phase, null, "it stays in state for the operator");
    await exec.tickActiveSwaps(clock.t + 10);
    assert.equal(refunds, 1, "a parked swap is not dispatched again");
    // hourly reminder, then the operator closes it
    await exec.tickActiveSwaps(clock.t + 3700);
    assert.equal(alerts.length, 2);
    const ack = await exec.acknowledgeOperatorAttention(sid, { terminalPhase: "recovered", at: clock.t + 3701 });
    assert.equal(ack.ok, true);
    assert.equal(exec.state.activeSwaps[sid].terminal_phase, "recovered");
    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("N-12b. --ack-attention parses strictly and never combines with --live/--once/--clear-halt", async () => {
  const id = "f2".repeat(32);
  assert.equal(cli.parseCliArgs([]).ackAttention, null);
  assert.equal(cli.parseCliArgs(["--ack-attention", id]).ackAttention, id);
  assert.equal(cli.parseCliArgs([`--ack-attention=${id.slice(0, 12)}`]).ackAttention, id.slice(0, 12));
  for (const bad of ["f2f2f2", "F2".repeat(32), "zz".repeat(12), `${id}00`]) {
    assert.throws(() => cli.parseCliArgs(["--ack-attention", bad]), (e) => e.code === "INVALID_SWAP_ID", bad);
  }
  assert.throws(() => cli.parseCliArgs(["--ack-attention"]), (e) => e.code === "MISSING_VALUE");
  assert.throws(() => cli.parseCliArgs(["--ack-attention", "--live"]), (e) => e.code === "MISSING_VALUE");
  const dir = makeTempDir();
  try {
    for (const extra of [["--live"], ["--once"], ["--clear-halt"]]) {
      await assert.rejects(
        () => cli.runCli(["--ack-attention", id, "--state-dir", dir, ...extra], { stdout: { write() {} }, stderr: { write() {} }, env: {} }),
        (e) => e.code === "INVALID_COMBINATION",
        extra[0],
      );
    }
    assert.match(cli.USAGE, /--ack-attention SWAP_ID/);
  } finally {
    rmrf(dir);
  }
});

test("N-13. takerGuardConfig.maxInFlight reaches TakerGuard (legacy alias maps, typos and bad values fail closed)", async () => {
  const dir = makeTempDir();
  try {
    const cfgPath = path.join(dir, "cfg.json");
    const load = (payload) => {
      fs.writeFileSync(cfgPath, JSON.stringify(payload), { mode: 0o600 });
      fs.chmodSync(cfgPath, 0o600);
      return cli.loadConfigFile(cfgPath);
    };
    // Canonical key passes through untouched.
    assert.deepEqual(load({ takerGuardConfig: { maxInFlight: 3, maxTakers: 50 } }).takerGuardConfig, {
      maxInFlight: 3,
      maxTakers: 50,
    });
    // Legacy alias is normalized to the name TakerGuard actually reads.
    assert.deepEqual(load({ takerGuardConfig: { maxInFlightPerTaker: 2 } }).takerGuardConfig, { maxInFlight: 2 });
    // Both spellings at once, typos, and out-of-range / non-integer values are refused.
    for (const [guard, code] of [
      [{ maxInFlight: 2, maxInFlightPerTaker: 2 }, "INVALID_CONFIG_JSON"],
      [{ maxInFlights: 2 }, "UNKNOWN_CONFIG_KEY"],
      [{ maxInflight: 2 }, "UNKNOWN_CONFIG_KEY"],
      [{ maxInFlight: 0 }, "INVALID_CONFIG_JSON"],
      [{ maxInFlight: 65 }, "INVALID_CONFIG_JSON"],
      [{ maxInFlight: 1.5 }, "INVALID_CONFIG_JSON"],
      [{ maxInFlight: "2" }, "INVALID_CONFIG_JSON"],
      [{ maxTakers: 0 }, "INVALID_CONFIG_JSON"],
      [{ cooldownScheduleS: [] }, "INVALID_CONFIG_JSON"],
      [{ cooldownScheduleS: [60, -1] }, "INVALID_CONFIG_JSON"],
    ]) {
      assert.throws(
        () => load({ takerGuardConfig: guard }),
        (err) => err && err.code === code,
        `must refuse ${JSON.stringify(guard)} with ${code}`,
      );
    }
    // End to end: the loaded value (via either spelling) is the limit the live guard enforces.
    for (const guardCfg of [{ maxInFlight: 2 }, { maxInFlightPerTaker: 2 }]) {
      const loaded = load({ takerGuardConfig: guardCfg }).takerGuardConfig;
      const stateDir = fs.mkdtempSync(path.join(dir, "state-"));
      const exec = nExecutor(stateDir, {}, { t: BASE_NOW }, { takerGuardConfig: loaded });
      await exec.start();
      try {
        assert.equal(exec.takerGuard.maxInFlight, 2);
        const taker = "bb".repeat(32);
        assert.equal(exec.takerGuard.beginSwap(taker, "c1".repeat(32), BASE_NOW).ok, true);
        assert.equal(exec.takerGuard.beginSwap(taker, "c2".repeat(32), BASE_NOW).ok, true);
        assert.equal(exec.takerGuard.beginSwap(taker, "c3".repeat(32), BASE_NOW).ok, false);
      } finally {
        await exec.stop();
      }
    }
  } finally {
    rmrf(dir);
  }
});

test("N-12c. --ack-attention closes ONLY a parked swap, offline, under the executor lock, and refuses everything else", async () => {
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    const parked = "f2".repeat(32);
    const running = "f3".repeat(32);
    const sibling = "f3".repeat(6) + "0".repeat(52); // shares the 12-char prefix of `running`
    const takerPub = "aa".repeat(32);
    const guard = new HV2.TakerGuard({ maxInFlight: 4 });
    for (const sid of [parked, running]) assert.equal(guard.beginSwap(takerPub, sid, BASE_NOW).ok, true);
    seedNSwapState(
      dir,
      [
        { swap_id: parked, role: "alice", phase: "refund_due" },
        { swap_id: running, role: "alice", phase: "lock_final" },
        { swap_id: sibling, role: "alice", phase: "lock_final" },
      ],
      {
        takerGuard: guard.snapshot(),
        fundedSwapIds: { [parked]: { recorded_at: BASE_NOW - 10, kind: "fund_htlc", txid: null, hashlock: "ab".repeat(32) } },
        fundedHashlocks: { ["ab".repeat(32)]: { swap_id: parked, recorded_at: BASE_NOW - 10, kind: "fund_htlc", txid: null } },
      },
    );
    const exec = nExecutor(
      dir,
      {
        tickSwap: async (swap) =>
          swap.swap_id === parked
            ? { phase: "refund_due", phase_after: "refund_due", action: { action: "refund_noid" }, intent: { status: "none" } }
            : { phase: "lock_final", phase_after: "lock_final", action: { action: "wait", reason: "waiting" }, intent: { status: "none" } },
        refundNoid: async () => ({ ok: true, status: "cold_recovery_required", cold_recovery_required: true, message: "recover with the cold key" }),
      },
      clock,
    );
    exec.on("alert", () => {});
    exec.on("error", () => {});
    await exec.start(clock.t);
    await exec.tickActiveSwaps(clock.t);
    await exec.stop();
    const parkedState = stateStore.loadExecutorState(dir);
    assert.equal(parkedState.activeSwaps[parked].operator_attention_parked, true, "the executor parked it");

    const statePath = path.join(dir, stateStore.STATE_FILENAME);
    const before = fs.readFileSync(statePath, "utf8");
    const run = (argv, deps = {}) =>
      cli.runCli(["--state-dir", dir, "--json", ...argv], { stdout: { write() {} }, stderr: { write() {} }, env: {}, ...deps });

    // Refusals leave the state file byte-for-byte unchanged.
    await assert.rejects(() => run(["--ack-attention", running]), (e) => e.code === "NOT_PARKED", "an unparked swap is still handled automatically");
    await assert.rejects(() => run(["--ack-attention", "ee".repeat(6)]), (e) => e.code === "NO_SUCH_SWAP");
    await assert.rejects(() => run(["--ack-attention", "f3".repeat(6)]), (e) => e.code === "AMBIGUOUS_SWAP_ID");
    // A daemon that holds the lock is never edited underneath.
    const lock = stateStore.acquireExecutorLock(dir);
    try {
      await assert.rejects(() => run(["--ack-attention", parked]));
    } finally {
      lock.release();
    }
    assert.equal(fs.readFileSync(statePath, "utf8"), before, "no refusal touched the state");

    // The alert prints 12 characters: that is enough.
    const out = [];
    const res = await run(["--ack-attention", parked.slice(0, 12)], { stdout: { write: (s) => out.push(s) } });
    assert.equal(res.code, 0);
    assert.deepEqual(JSON.parse(out.join("")), {
      event: "attention_acknowledged",
      detail: { swap_id: parked, chain: "eth", terminal_phase: "recovered" },
    });

    const after = stateStore.loadExecutorState(dir);
    const closed = after.activeSwaps[parked];
    assert.equal(closed.terminal_phase, "recovered");
    assert.equal(closed.phase, "recovered");
    assert.equal(closed.needs_operator_attention, false);
    assert.equal(closed.operator_attention_parked, false);
    assert.equal(after.activeSwaps[running].terminal_phase, null, "other swaps are untouched");
    assert.equal(after.activeSwaps[sibling].terminal_phase, null);
    assert.ok(after.fundedSwapIds[parked], "the funding tombstone survives");
    assert.ok(after.fundedHashlocks["ab".repeat(32)]);
    assert.deepEqual(
      new HV2.TakerGuard({ state: after.takerGuard }).status(takerPub, clock.t).inFlight,
      [running],
      "its taker-guard slot is freed, the other swap keeps its own",
    );
    assert.equal(fs.statSync(statePath).mode & 0o077, 0, "state stays 0600");
    assert.equal(fs.existsSync(path.join(dir, stateStore.LOCK_FILENAME)), false, "the lock is released");

    // Closed means closed: a second ack finds nothing, and a restart no longer sees it as active or attention-worthy.
    await assert.rejects(() => run(["--ack-attention", parked]), (e) => e.code === "NO_SUCH_SWAP");
    const clock2 = { t: clock.t + 60 };
    const exec2 = nExecutor(dir, { tickSwap: async () => ({ phase: "lock_final", phase_after: "lock_final", action: { action: "wait", reason: "waiting" }, intent: { status: "none" } }) }, clock2);
    exec2.on("error", () => {});
    await exec2.start(clock2.t);
    assert.deepEqual(exec2.operatorAttentionSwaps(), []);
    await exec2.stop();
  } finally {
    rmrf(dir);
  }
});

test("N-2. --i-checked-the-wallet is given ONLY after a LIVE mmVaultSync shows an idle vault (never the offline status), and only for a vault-backed fund_noid", async () => {
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    const sid = "e2".repeat(32);
    const noVault = "e3".repeat(32);
    seedNSwapState(dir, [
      { swap_id: sid, role: "alice" },
      { swap_id: noVault, role: "alice", vault_path: null },
    ]);
    const log = { sync: 0, status: 0, cancel: [] };
    let syncAnswer = fullVaultStatus({ busy_pending_tx: true });
    const exec = nExecutor(
      dir,
      {
        tickSwap: async () => heldTick("fund_noid", BASE_NOW - 100),
        fundHtlc: async () => ({ ok: true, status: "no_pending_tx", pending: false }),
        mmVaultSync: async () => {
          log.sync += 1;
          return syncAnswer;
        },
        mmVaultStatus: async () => {
          log.status += 1;
          return fullVaultStatus(); // an idle OFFLINE status must never be what vouches for the wallet
        },
        cancelIntent: async (swap, _now, opts) => {
          log.cancel.push([swap.swap_id, opts && opts.walletChecked === true]);
          return { cancelled: true };
        },
      },
      clock,
    );
    await exec.start(clock.t);
    const startSyncs = log.sync;
    // the live sync says the shard is busy: no attestation, no cancel
    await exec.tickActiveSwaps(clock.t);
    assert.ok(log.sync > startSyncs, "a LIVE mmVaultSync was asked");
    assert.deepEqual(log.cancel, [], "a busy vault never vouches for the wallet");
    // the live sync says idle: the vault-backed swap is cancelled WITH the attestation; the vault-less swap never is
    syncAnswer = fullVaultStatus({ busy_pending_tx: false });
    clock.t += 60;
    await exec.tickActiveSwaps(clock.t);
    assert.deepEqual(log.cancel, [[sid, true]]);
    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("board_stop: a cancel with nothing funded aborts the swap and frees the HandoverV2 (M-7) and the quote (M-3); a funding attempt in flight blocks the abort (Amendment F)", async () => {
  for (const mode of ["abort", "attempt_marker"]) {
    const dir = makeTempDir();
    try {
      const makerSk = N.generateSecretKey();
      const takerSk = N.generateSecretKey();
      const takerPub = N.getPublicKey(takerSk);
      const relay = makeRelayMock();
      const clock = BASE_NOW;
      const q = makeQuoteItem({ quote_id: `eth-eth-sell-t0-bstop${mode.slice(0, 6)}01`, side: "sell-noid" });
      const exec = new MakerExecutor({
        live: true,
        stateDir: dir,
        nostrSecret: makerSk,
        now: () => clock,
        powBits: 0,
        minTakePowBits: 16,
        wrapBackdateS: 0,
        addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
        limits: DEFAULT_LIVE_LIMITS,
        readQuotes: () => makeQuoteSnapshot({ now: clock, quotes: [q] }),
        relay,
        adapters: makeLiveAdapters(),
      });
      exec.on("error", () => {});
      await exec.start(clock);
      const p = await exec.pollQuotes(clock);
      const { wrap, swapId } = makeSignedTakeWrap({ takerSk, makerPub: exec.makerPub, orderD: p.published[0].order_d, side: "sell-noid", now: clock });
      const took = await exec.handleGiftwrap(wrap, clock);
      assert.equal(took.accepted, true, JSON.stringify(took));
      const quoteId = exec.state.activeSwaps[swapId].quote_id;
      assert.equal(exec._handovers.has(swapId), true);
      if (mode === "attempt_marker") {
        exec.state.activeSwaps[swapId].funding_attempt_kind = "fund_htlc"; // a funding attempt has started and is unconfirmed
      }
      const cancelContent = HV2.serializeMessageV2({ swap: swapId, taker: takerPub, seq: 2, type: "cancel", body: { code: "user" } });
      const { wrap: cancelWrap } = HV2.wrapMessageV2(cancelContent, takerSk, exec.makerPub, { now: clock + 2, backdateS: 0 });
      await exec.handleGiftwrap(cancelWrap, clock + 2);
      const sw = exec.state.activeSwaps[swapId];
      assert.equal(sw.board_stopped, true);
      if (mode === "abort") {
        assert.equal(sw.terminal_phase, "aborted");
        assert.equal(exec._handovers.has(swapId), false, "M-7: the HandoverV2 machine is released");
        assert.equal(exec.state.quoteMap[quoteId].status, "closed", "M-3: the quote is closed so _pruneState can reclaim it");
        assert.equal(sw.handover_snapshot, null);
      } else {
        assert.equal(sw.terminal_phase, null, "a funding attempt in flight: a late cancel NEVER aborts the swap");
        assert.equal(exec._handovers.has(swapId), true);
      }
      await exec.stop();
    } finally {
      rmrf(dir);
    }
  }
});

// ------------------------------------------------------------------ regression: the approval of a REAL swap-cli ERC-20 swap (chaos suite finding)

test("deriveEthLockApproval: a tick shaped exactly like swap-cli's (ERC-20 swap file = lock_kind \"poseidon\" + asset + token) hashes the v2 approval live.js checks", () => {
  // `swap-cli tick` copies `public.params.eth.lock_kind` into swap_terms.eth.lock_kind, and an ERC-20 swap file carries "poseidon" there;
  // only `eth/scripts/live.js` maps it to its own kind `poseidon_erc20`. Hashing the v1 text (no asset/token lines) for such a swap made
  // every real USDT/USDC lock of the executor refuse with "--approved-terms ... is not the hash ...".
  const token = "0x5fbdb2315678afecb367f032d93f642f64180aa3";
  const mk = (eth) => ({
    now: BASE_NOW,
    notes: ["held: fresh decision was lock_eth"],
    action: { action: "wait", reason: "held: a lock_eth intent is pending" },
    intent: {
      status: "held",
      intent: {
        action: "lock_eth",
        decided_at: BASE_NOW - 5,
        params: { action: "lock_eth", hashlock: "0x" + "ab".repeat(32), receiver: "0x" + "a1".repeat(20), amount_wei: "5000000", t_reveal: BASE_NOW + 3600 },
      },
    },
    swap_terms: { hashlock: "0x" + "ab".repeat(32), eth },
  });
  const base = { chain_id: 31337, contract: "0x" + "c0".repeat(20), code_hash: "0x" + "cd".repeat(32), bob_sender: "0x" + "b0".repeat(20) };
  const expectedV2 = (asset) =>
    sha256Hex(
      [
        "noid-swap lock approval v2",
        "chain_id=31337",
        `contract=0x${"c0".repeat(20)}`,
        "lock_kind=poseidon_erc20",
        `code_hash=0x${"cd".repeat(32)}`,
        `asset=${asset}`,
        `token=${token}`,
        `bob_sender=0x${"b0".repeat(20)}`,
        `receiver=0x${"a1".repeat(20)}`,
        "amount_wei=5000000",
        `lock_word=0x${"ab".repeat(32)}`,
        `t_reveal=${BASE_NOW + 3600}`,
        `decided_at=${BASE_NOW - 5}`,
      ].join("\n") + "\n",
    );
  for (const asset of ["usdt", "usdc"]) {
    const real = deriveEthLockApproval(mk({ ...base, lock_kind: "poseidon", asset, token }));
    assert.equal(real.approved_terms, expectedV2(asset), `${asset}: swap-cli's own shape is the v2 text`);
    const aliased = deriveEthLockApproval(mk({ ...base, lock_kind: "poseidon_erc20", asset, token }));
    assert.equal(aliased.approved_terms, real.approved_terms, "the poseidon_erc20 spelling hashes identically");
  }
  // native ETH is unchanged (v1), with or without an explicit asset
  const v1 = deriveEthLockApproval(mk({ ...base, lock_kind: "poseidon" }));
  assert.equal(deriveEthLockApproval(mk({ ...base, lock_kind: "poseidon", asset: "eth" })).approved_terms, v1.approved_terms);
  // fail closed: an ERC-20 asset with no token, with an unknown asset, or on the sha256 lock is refused, never hashed as v1
  assert.throws(() => deriveEthLockApproval(mk({ ...base, lock_kind: "poseidon", asset: "usdt" })), /token/);
  assert.throws(() => deriveEthLockApproval(mk({ ...base, lock_kind: "poseidon", asset: "dai", token })), /usdt or usdc/);
  assert.throws(() => deriveEthLockApproval(mk({ ...base, lock_kind: "sha256", asset: "usdt", token })), /needs lock_kind poseidon/);
  assert.throws(() => deriveEthLockApproval(mk({ ...base, lock_kind: "poseidon_erc20" })), /usdt or usdc/);
});


// ------------------------------------------------------------------ Track 3B Audit Regression: CRITICAL-1 + HIGH-1

test("Track 3B Audit [CRITICAL-1 + HIGH-1]: real-CLI MakerExecutor (supportedChains=['eth']) skips sol/btc quotes in syncQuotes and declines sol/btc takes in handleGiftwrap even with allowProduction=true", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const relay = makeRelayMock();
    let clock = BASE_NOW;
    let fundHtlcCalls = 0;

    // 1. Verify createCliAdapters exposes supportedChains: the EVM chains (frozen) and realCli: true
    const realCliAdapters = createCliAdapters({
      live: false,
      swapCliBin: "/bin/false",
      ethLiveScript: "/bin/false",
      noidRpc: "http://127.0.0.1:9601",
      ethRpc: "http://127.0.0.1:8545",
      singleNodeOk: true,
    });
    assert.equal(realCliAdapters.realCli, true);
    assert.deepEqual(realCliAdapters.supportedChains, ["eth", "base", "arbitrum"]);
    assert.equal(Object.isFrozen(realCliAdapters.supportedChains), true);

    const solAddr = makeSolKeypair("audit-sol-main").address;
    const btcPub = "02" + "11".repeat(32);

    const solMainQuote = makeQuoteItem({
      quote_id: "sol-sol-sell-t0-audit00001",
      side: "sell-noid",
      chain: "sol",
      network: "mainnet",
      asset: "SOL",
      contract_version: 2,
      noid_micro: "1000000",
      quote_units: "100000000",
      maker_noid: MAKER_NOID,
      maker_quote_addr: solAddr,
    });
    const btcMainQuote = makeQuoteItem({
      quote_id: "btc-btc-sell-t0-audit00001",
      side: "sell-noid",
      chain: "btc",
      network: "mainnet",
      asset: "BTC",
      contract_version: 2,
      noid_micro: "1000000",
      quote_units: "100000",
      maker_noid: MAKER_NOID,
      maker_quote_addr: btcPub,
      btc_pubkey: btcPub,
    });

    const spyAdapters = {
      ...makeLiveAdapters(),
      realCli: true,
      supportedChains: Object.freeze(["eth"]),
      async fundHtlc() {
        fundHtlcCalls += 1;
        throw new Error("fundHtlc must NEVER be called for unsupported sol/btc chains");
      },
    };

    const exec = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => clock,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      allowProduction: true,
      addresses: {
        makerNoid: MAKER_NOID,
        quoteAddresses: { eth: MAKER_ETH.address, sol: solAddr, btc: btcPub },
      },
      limits: DEFAULT_LIVE_LIMITS,
      readQuotes: () => makeQuoteSnapshot({ now: clock, quotes: [solMainQuote, btcMainQuote] }),
      relay,
      ethVerify: verifyEthEip191,
      adapters: spyAdapters,
    });

    assert.deepEqual([...exec.supportedChains], ["eth"]);

    await exec.start(clock);

    // 2. syncQuotes MUST skip both sol/mainnet and btc/mainnet with UNSUPPORTED_EXECUTOR_CHAIN and publish ZERO Nostr events!
    const pollRes = await exec.pollQuotes(clock);
    assert.equal(pollRes.published.length, 0, "must publish zero sol/btc quotes");
    assert.equal(relay.all.length, 0, "zero Nostr events published");
    assert.deepEqual(
      pollRes.skipped.map((s) => [s.quote_id, s.reason]),
      [
        ["sol-sol-sell-t0-audit00001", "UNSUPPORTED_EXECUTOR_CHAIN"],
        ["btc-btc-sell-t0-audit00001", "UNSUPPORTED_EXECUTOR_CHAIN"],
      ],
    );

    // 3. Even if a stale/injected open sol/mainnet or btc/mainnet quote exists in quoteMap,
    //    handleGiftwrap MUST decline ("closed") with zero active swaps created and zero fundHtlc calls!
    for (const [chain, network, asset, addr] of [
      ["sol", "mainnet", "SOL", solAddr],
      ["btc", "mainnet", "BTC", btcPub],
    ]) {
      const injectedD = ob.newOrderId();
      const qid = `${chain}-${asset.toLowerCase()}-sell-t0-injected01`;
      exec.state.quoteMap[qid] = {
        d: injectedD,
        side: "sell-noid",
        chain,
        network,
        asset,
        contract_version: 2,
        noid_micro: "1000000",
        quote_units: "100000",
        maker_noid: MAKER_NOID,
        maker_quote_addr: addr,
        expires_at: clock + 3600,
        created_at: clock,
        last_created_at: clock,
        event_ids: [],
        status: "open",
      };
      const takerSk = N.generateSecretKey();
      const { wrap } = makeSignedTakeWrap({
        takerSk,
        makerPub: exec.makerPub,
        orderD: injectedD,
        chain,
        network,
        asset,
        fillNoidMicro: "1000000",
        quoteUnits: "100000",
        now: clock + 5,
      });
      const res = await exec.handleGiftwrap(wrap, clock + 5);
      assert.equal(res.declined, "closed", `${chain}/${network} take must be declined fail-closed`);
    }

    assert.equal(Object.keys(exec.state.activeSwaps).length, 0, "zero active swaps created for sol/btc");
    assert.equal(fundHtlcCalls, 0, "zero fundHtlc calls for sol/btc");

    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

// ------------------------------------------------------------------ v0.8.0 P1: deadline slack (T_slack) and per-swap gas

test("v0.8.0 T_slack: a take the slack check refuses, cannot answer, or a power pause holds is declined as closed; no halt, no reservation", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const relay = makeRelayMock();
    const clock = BASE_NOW;
    const q = makeQuoteItem({ quote_id: "eth-eth-sell-t0-slack0000001", noid_micro: "1000000", quote_units: "100000000000000", expires_at: BASE_NOW + 86_400 });
    let answer = { ok: false, code: "deadline_slack", reason: "the reveal cutoff is 3400 s away" };
    const reserved = [];
    const slackCalls = [];
    const exec = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => clock,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: { maxSwapNoidMicro: "1500000", maxHourlyNoidOutflowMicro: "5000000", maxDailyNoidOutflowMicro: "5000000", maxConcurrentSwaps: 2, maxQuoteAgeS: 3600 },
      readQuotes: () => makeQuoteSnapshot({ now: clock, quotes: [q] }),
      relay,
      ethVerify: verifyEthEip191,
      requireReservation: true,
      requireTakeSlack: true,
      adapters: makeLiveAdapters({
        takeSlackCheck: async (a) => {
          slackCalls.push(a.swap);
          if (answer instanceof Error) throw answer;
          return answer;
        },
        reserveSwap: async (a) => {
          reserved.push(a.swap.swap_id);
          return { ok: true };
        },
        releaseSwap: async () => ({ ok: true }),
      }),
    });
    const refused = [];
    exec.on("take-slack-refused", (d) => refused.push(d));
    await exec.start(clock);
    const orderD = (await exec.pollQuotes(clock)).published[0].order_d;
    const take = () => makeSignedTakeWrap({ takerSk: N.generateSecretKey(), makerPub: exec.makerPub, orderD, fillNoidMicro: "1000000", quoteUnits: "100000000000000", now: clock });

    assert.equal((await exec.handleGiftwrap(take().wrap, clock)).declined, "closed");
    assert.deepEqual(slackCalls[0], { chain: "eth", network: q.network });
    assert.equal(refused.at(-1).code, "deadline_slack");
    answer = new Error("node unreachable");
    assert.equal((await exec.handleGiftwrap(take().wrap, clock)).declined, "closed");
    assert.equal(refused.at(-1).code, "unchecked");
    answer = { ok: false, code: "Bad Code!" };
    assert.equal((await exec.handleGiftwrap(take().wrap, clock)).declined, "closed");
    assert.equal(refused.at(-1).code, "unchecked", "an odd code is not passed on");
    assert.deepEqual(reserved, [], "nothing is reserved for a refused take");
    assert.equal(Boolean(exec.state.halted), false, "a refused take never trips the halt latch");

    // battery / suspend / lock screen reach the executor as new-work pauses: declined closed before any check
    answer = { ok: true, window: {} };
    await exec.pauseNewWork("battery");
    const before = slackCalls.length;
    assert.equal((await exec.handleGiftwrap(take().wrap, clock)).declined, "closed");
    assert.equal(slackCalls.length, before, "a paused maker does not even ask");
    exec.resumeNewWork("battery");

    // with the slack there (and the quote published again after the pause withdrew it), the take goes on to its reservation
    const re = await exec.pollQuotes(clock);
    const d2 = re.published.length ? re.published[0].order_d : orderD;
    const t = makeSignedTakeWrap({ takerSk: N.generateSecretKey(), makerPub: exec.makerPub, orderD: d2, fillNoidMicro: "1000000", quoteUnits: "100000000000000", now: clock });
    const res = await exec.handleGiftwrap(t.wrap, clock);
    assert.equal(res.accepted, true, JSON.stringify(res));
    assert.deepEqual(reserved, [t.swapId]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v0.8.0 P1-5: a swap's Ethereum gas is summed from live.js results and released with its reservation, after the sweep", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const relay = makeRelayMock();
    const clock = BASE_NOW;
    const q = makeQuoteItem({ quote_id: "eth-eth-sell-t0-gas000000001", noid_micro: "1000000", quote_units: "100000000000000", expires_at: BASE_NOW + 86_400 });
    const released = [];
    const order = [];
    const exec = new MakerExecutor({
      live: true,
      autoSweepEth: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => clock,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: { maxSwapNoidMicro: "1500000", maxHourlyNoidOutflowMicro: "5000000", maxDailyNoidOutflowMicro: "5000000", maxConcurrentSwaps: 2, maxQuoteAgeS: 3600 },
      readQuotes: () => makeQuoteSnapshot({ now: clock, quotes: [q] }),
      relay,
      ethVerify: verifyEthEip191,
      requireReservation: true,
      adapters: makeLiveAdapters({
        reserveSwap: async () => ({ ok: true }),
        releaseSwap: async (a) => {
          order.push("release");
          released.push({ id: a.swap.swap_id, outcome: a.outcome, gasWeiSpent: a.gasWeiSpent });
          return { ok: true };
        },
        sweepCounter: async () => {
          order.push("sweep");
          return { txHash: "0x" + "cc".repeat(32), gasCostWei: "7" };
        },
        ledgerStatus: async () => ({ ok: true, reservations: [] }),
      }),
    });
    await exec.start(clock);
    const orderD = (await exec.pollQuotes(clock)).published[0].order_d;
    const t = makeSignedTakeWrap({ takerSk: N.generateSecretKey(), makerPub: exec.makerPub, orderD, fillNoidMicro: "1000000", quoteUnits: "100000000000000", now: clock });
    assert.equal((await exec.handleGiftwrap(t.wrap, clock)).accepted, true);
    const swap = exec.state.activeSwaps[t.swapId];
    exec._addGasSpent(swap, { gasCostWei: "21000000000000" }); // the claim
    exec._addGasSpent(swap, { gasCostWei: "5" }); // a fee bump
    for (const bad of [{ gasCostWei: "-1" }, { gasCostWei: "1e9" }, { gasCostWei: 12 }, { gasCostWei: "01" }, {}, null]) exec._addGasSpent(swap, bad);
    assert.equal(swap.gas_wei_spent, "21000000000005");
    // the state file schema takes it, and refuses anything but decimal wei
    const st = require("../lib/maker-executor-state");
    st.validateExecutorState(JSON.parse(JSON.stringify(exec.state)));
    const broken = JSON.parse(JSON.stringify(exec.state));
    broken.activeSwaps[t.swapId].gas_wei_spent = "0x10";
    assert.throws(() => st.validateExecutorState(broken), /gas_wei_spent/);

    swap.swap_file_ready = true;
    await exec._finalizeSwapTerminal(swap, "settled", clock + 10);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(order, ["sweep", "release"], "released once its own transactions are done");
    assert.deepEqual(released, [{ id: t.swapId, outcome: "settled", gasWeiSpent: "21000000000012" }]);

    // reconcile after a restart passes what the swap record holds
    exec.adapters.ledgerStatus = async () => ({ ok: true, reservations: [{ id: t.swapId, status: "open" }] });
    const r = await exec.reconcileReservations();
    assert.deepEqual(r.released, [{ id: t.swapId, outcome: "settled" }]);
    assert.equal(released.at(-1).gasWeiSpent, "21000000000012");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v0.8.0 L2: a live Base or Arbitrum quote (with its gas reservation) is published at the maker's Ethereum address, on its own chain", async () => {
  for (const [chain, asset, units] of [["base", "USDC", "5000000"], ["arbitrum", "ETH", "100000000000000"]]) {
    const dir = makeTempDir();
    try {
      const relay = makeRelayMock();
      const clock = BASE_NOW;
      const quote = { ...makeQuoteItem({ quote_id: `${chain}-sell-t0-l2test0001`, chain, network: "mainnet", asset, quote_units: units }), gas_reserved_wei: "20000000000000" };
      const exec = new MakerExecutor({
        live: true,
        stateDir: dir,
        nostrSecret: N.generateSecretKey(),
        now: () => clock,
        powBits: 0,
        minTakePowBits: 16,
        wrapBackdateS: 0,
        allowProduction: true,
        addresses: { makerNoid: MAKER_NOID, ethAddress: MAKER_ETH.address },
        limits: DEFAULT_LIVE_LIMITS,
        readQuotes: () => makeQuoteSnapshot({ now: clock, quotes: [quote] }),
        relay,
        ethVerify: verifyEthEip191,
        adapters: { ...makeLiveAdapters(), realCli: true, supportedChains: Object.freeze(["eth", "base", "arbitrum"]) },
      });
      await exec.start(clock);
      const res = await exec.pollQuotes(clock);
      assert.deepEqual(res.skipped, [], `${chain}: ${JSON.stringify(res)}`);
      assert.equal(res.published.length, 1, chain);
      const entry = Object.values(exec.state.quoteMap)[0];
      assert.equal(entry.chain, chain);
      assert.equal(entry.network, "mainnet");
      assert.equal(entry.maker_quote_addr.toLowerCase(), MAKER_ETH.address.toLowerCase(), "the maker's one EVM address");
      assert.equal(entry.gas_reserved_wei, "20000000000000");
      await exec.stop();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("soak P0: live sell-noid MakerExecutor.start() and prepareAlice() fail closed if makerNoid/aliceNoid disagrees with on-disk vault recovery_key_hex", async () => {
  const dir = makeTempDir();
  try {
    const vaultPath = path.join(dir, "mm-vault.json");
    const coldNoid = "o1" + "c".repeat(58);
    const hotNoid = "o1" + "h".repeat(58);
    fs.writeFileSync(
      vaultPath,
      JSON.stringify({ params: { spending_key_hex: hotNoid, recovery_key_hex: coldNoid } }),
      { mode: 0o600 },
    );

    const execBad = new MakerExecutor({
      live: true,
      preset: "miner-auto-sell",
      stateDir: path.join(dir, "state-bad"),
      nostrSecret: N.generateSecretKey(),
      now: () => BASE_NOW,
      vaultPath,
      addresses: { makerNoid: hotNoid, ethAddress: MAKER_ETH.address },
      limits: DEFAULT_LIVE_LIMITS,
      relay: makeRelayMock(),
      adapters: makeLiveAdapters(),
    });
    await assert.rejects(
      execBad.start(BASE_NOW),
      (e) => e && e.code === "VAULT_RECOVERY_MISMATCH" && /does not match vault cold recovery_key/.test(e.message),
    );

    const execGood = new MakerExecutor({
      live: true,
      preset: "miner-auto-sell",
      stateDir: path.join(dir, "state-good"),
      nostrSecret: N.generateSecretKey(),
      now: () => BASE_NOW,
      vaultPath,
      addresses: { makerNoid: coldNoid, ethAddress: MAKER_ETH.address },
      limits: DEFAULT_LIVE_LIMITS,
      relay: makeRelayMock(),
      adapters: makeLiveAdapters(),
    });
    await execGood.start(BASE_NOW);
    await execGood.stop();

    const cli = createCliAdapters({
      live: true,
      vaultPath,
      execFn: async () => {
        throw new Error("should not invoke subprocess on recovery mismatch");
      },
    });
    await assert.rejects(
      cli.prepareAlice(
        {
          alice_noid: hotNoid,
          alice_counter_addr: MAKER_ETH.address,
          bob_noid: "o1" + "b".repeat(58),
          bob_counter_addr: "0x" + "22".repeat(20),
          fill_noid_micro: "5000000",
          locked_quote_units: "100000000000000",
          h_create: 1000,
        },
        {
          swap_id: "aa".repeat(16),
          chain: "eth",
          network: "sepolia",
          asset: "ETH",
          swap_file: path.join(dir, "s.swap.json"),
          bundle_file: path.join(dir, "s.bundle.json"),
          vault_path: vaultPath,
        },
      ),
      (e) => e && e.code === "VAULT_RECOVERY_MISMATCH",
    );
  } finally {
    rmrf(dir);
  }
});

test("soak P1: backoff ticks observe read-only; held fund_noid retries after funding_retry_after when cancel is refused only for min_cancel_age_s", async () => {
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    const sid = "e5".repeat(32);
    seedNSwapState(dir, [{ swap_id: sid, role: "alice", phase: "created" }]);

    const tickCalls = [];
    const fundCalls = [];
    let heldSince = null;
    let fundAnswer = {
      ok: false,
      status: "refused_before_persist",
      pending: false,
      refused_reason: "exceeds remaining period budget",
    };

    const exec = nExecutor(
      dir,
      {
        tickSwap: async (_swap, ts, opts) => {
          tickCalls.push({ ts, readOnly: opts && opts.readOnly === true });
          if (heldSince !== null) {
            return {
              phase: "created",
              phase_after: "created",
              action: { action: "wait", reason: "fund_noid intent pending" },
              intent: { status: "held", intent: { action: "fund_noid", decided_at: heldSince, params: {} } },
              notes: ["held: fresh decision was fund_noid"],
            };
          }
          if (!(opts && opts.readOnly === true)) heldSince = ts;
          return {
            phase: "created",
            phase_after: "created",
            action: { action: "fund_noid" },
            intent: { status: opts && opts.readOnly ? "none" : "recorded" },
          };
        },
        fundHtlc: async ({ retryPending }) => {
          fundCalls.push({ retryPending, t: clock.t });
          if (retryPending) return { ok: true, status: "no_pending_tx", pending: false };
          return fundAnswer;
        },
        cancelIntent: async () => ({
          cancelled: false,
          refused: true,
          message: "not cancelling: the fund_noid intent is 35 s old, younger than 600 s (REVIEW-3 F3)",
        }),
      },
      clock,
    );
    exec.on("alert", () => {});
    await exec.start(clock.t);

    // 1. First tick records pending_intent on disk, attempts fresh fund, gets transient refusal -> count=1, retry_after=t+30
    const r1 = await exec.tickActiveSwaps(clock.t);
    assert.equal(r1.results[0].dispatched, "fund_noid_refused");
    assert.equal(exec.state.activeSwaps[sid].funding_refusal_count, 1);
    assert.equal(exec.state.activeSwaps[sid].needs_operator_attention, undefined, "transient refusal #1 does not immediately flag");

    // 2. Inside backoff (t+5): tickSwap is called readOnly=true and no fresh fund runs
    clock.t += 5;
    const r2 = await exec.tickActiveSwaps(clock.t);
    assert.equal(tickCalls.at(-1).readOnly, true, "tick during funding backoff uses readOnly: true");
    assert.equal(r2.results[0].dispatched, "fund_noid_backoff");
    assert.equal(fundCalls.filter((c) => !c.retryPending).length, 1);

    // 3. Past funding_retry_after (t+35, STILL < 600s min_cancel_age_s!): held intent reconciler proves vault idle,
    //    cancelIntent refuses for min_cancel_age_s, and fresh decision is still fund_noid -> retries funding!
    clock.t += 30;
    const r3 = await exec.tickActiveSwaps(clock.t);
    assert.equal(tickCalls.at(-1).readOnly, false);
    assert.equal(r3.results[0].dispatched, "fund_noid_refused");
    assert.equal(exec.state.activeSwaps[sid].funding_refusal_count, 2, "funding retried past funding_retry_after without waiting 600s");
    assert.equal(fundCalls.filter((c) => !c.retryPending).length, 2);

    // 4. Once the vault accepts after next backoff (t+60 more), funding commits cleanly and clears refusal fields
    fundAnswer = { ok: true, status: "submitted", txid: "ef".repeat(32), submit: { verdict: "sent" }, pending: true };
    clock.t += 65;
    const r4 = await exec.tickActiveSwaps(clock.t);
    assert.equal(r4.results[0].dispatched, "fund_noid");
    assert.equal(exec.state.activeSwaps[sid].funded_txid, "ef".repeat(32));
    assert.equal(exec.state.activeSwaps[sid].funding_refusal_count, 0);
    assert.equal(exec.state.activeSwaps[sid].funding_last_refusal, null);
    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("soak P1: deterministic permanent funding refusal flags needs_operator_attention immediately on refusal #1 and redacts paths/URLs", async () => {
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    const sid = "e6".repeat(32);
    seedNSwapState(dir, [{ swap_id: sid, role: "alice", phase: "created" }]);
    const alerts = [];
    const exec = nExecutor(
      dir,
      {
        tickSwap: async () => ({ phase: "created", phase_after: "created", action: { action: "fund_noid" }, intent: { status: "recorded" } }),
        fundHtlc: async () => ({
          ok: false,
          status: "refused_before_persist",
          pending: false,
          refused_reason:
            "HTLC recovery_recipient (o1lyvz) does not match vault cold recovery_key (o10sf2) in /Users/cash/maker/mm-vault.json via https://node.example/rpc",
        }),
      },
      clock,
    );
    exec.on("alert", (a) => alerts.push(a));
    await exec.start(clock.t);
    const r1 = await exec.tickActiveSwaps(clock.t);
    assert.equal(r1.results[0].dispatched, "fund_noid_refused");
    const sw = exec.state.activeSwaps[sid];
    assert.equal(sw.funding_refusal_count, 1);
    assert.equal(sw.needs_operator_attention, true, "permanent refusal flags operator attention immediately on refusal #1");
    assert.match(sw.operator_attention_reason, /permanently refused/i);
    assert.doesNotMatch(sw.funding_last_refusal, /\/Users\/cash|node\.example/);
    assert.match(sw.funding_last_refusal, /<path>/);
    assert.match(sw.funding_last_refusal, /https:\/\/<redacted>/);
    assert.ok(alerts.some((a) => a.code === "FUNDING_REFUSED"));
    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("expired fund_htlc cleared by 18-block-finality mmVaultSync releases tombstones, retries under held intent (<600s), and survives restart schema check", async () => {
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    const sid = "e7".repeat(32);
    const hl = "b7".repeat(32);
    const tx1 = "11".repeat(32);
    const tx2 = "22".repeat(32);
    seedNSwapState(dir, [{ swap_id: sid, role: "alice", side: "sell-noid", phase: "created", hashlock: hl }]);
    let heldSince = null;
    let syncRes = {
      ok: true,
      vault_id: "v1",
      busy_pending_tx: false,
      closed: false,
      remaining_budget_micronoid: 100_000_000,
      tip_height: 500_000,
    };
    let nextTx = tx1;
    const fundCalls = [];
    const expiredEvents = [];

    const exec = nExecutor(
      dir,
      {
        mmVaultSync: async () => syncRes,
        tickSwap: async (_swap, ts, opts) => {
          if (heldSince !== null) {
            return {
              phase: "created",
              phase_after: "created",
              action: { action: "wait", reason: "fund_noid intent pending" },
              intent: { status: "held", intent: { action: "fund_noid", decided_at: heldSince, params: {} } },
              notes: ["held: fresh decision was fund_noid"],
            };
          }
          if (!(opts && opts.readOnly === true)) heldSince = ts;
          return {
            phase: "created",
            phase_after: "created",
            action: { action: "fund_noid" },
            intent: { status: "recorded" },
          };
        },
        fundHtlc: async ({ retryPending }) => {
          fundCalls.push({ retryPending, t: clock.t });
          if (retryPending) return { ok: true, status: "no_pending_tx", pending: false };
          return { ok: true, status: "submitted", txid: nextTx, submit: { verdict: "sent" }, pending: true };
        },
        cancelIntent: async () => ({
          cancelled: false,
          refused: true,
          message: "not cancelling: the fund_noid intent is 540 s old, younger than 600 s (REVIEW-3 F3)",
        }),
      },
      clock,
    );
    exec.on("funding-expired-retry", (ev) => expiredEvents.push(ev));
    await exec.start(clock.t);

    // 1. First funding succeeds with tx1 and burns tombstones + outflowLedger entry.
    const r1 = await exec.tickActiveSwaps(clock.t);
    assert.equal(r1.results[0].dispatched, "fund_noid");
    assert.equal(exec.state.activeSwaps[sid].funded_txid, tx1);
    assert.equal(exec.state.fundedSwapIds[sid].txid, tx1);
    assert.equal(exec.state.fundedHashlocks[hl].txid, tx1);
    assert.equal(exec.state.outflowLedger.entries.filter((e) => e.swap_id === sid).length, 1);

    // 2. 18 blocks later (540s, still < 600s min_cancel_age_s): mmVaultSync reports cleared_expired_pending_tx for tx1.
    clock.t += 540;
    nextTx = tx2;
    let firstTickSync = true;
    exec.adapters.mmVaultSync = async () => {
      if (firstTickSync) {
        firstTickSync = false;
        return {
          ...syncRes,
          reconciled_action: "cleared_expired_pending_tx",
          cleared_pending_txid: tx1.toUpperCase(),
          cleared_pending_kind: "fund_htlc",
        };
      }
      return syncRes;
    };

    const r2 = await exec.tickActiveSwaps(clock.t);
    assert.equal(expiredEvents.length, 1);
    assert.deepEqual(expiredEvents[0], { swap_id: sid, expired_txid: tx1, retries: 1 });
    assert.equal(r2.results[0].dispatched, "fund_noid", "retried fresh funding under held intent without waiting 600s");
    assert.equal(exec.state.activeSwaps[sid].funded_txid, tx2);
    assert.equal(exec.state.activeSwaps[sid].funding_expired_retries, 1);
    assert.equal(exec.state.activeSwaps[sid].funding_last_expired_txid, tx1);
    assert.equal(exec.state.fundedSwapIds[sid].txid, tx2);
    assert.equal(exec.state.fundedHashlocks[hl].txid, tx2);
    assert.equal(exec.state.outflowLedger.entries.filter((e) => e.swap_id === sid).length, 1);
    assert.equal(fundCalls.filter((c) => !c.retryPending).length, 2);
    await exec.stop();

    // 3. Restart strict schema validation preserves funding_expired_retries and funding_last_expired_txid.
    const exec2 = nExecutor(dir, { mmVaultSync: async () => syncRes }, clock);
    await exec2.start(clock.t + 10);
    assert.equal(exec2.state.activeSwaps[sid].funding_expired_retries, 1);
    assert.equal(exec2.state.activeSwaps[sid].funding_last_expired_txid, tx1);
    assert.equal(exec2.state.activeSwaps[sid].funded_txid, tx2);
    await exec2.stop();
  } finally {
    rmrf(dir);
  }
});

test("expired funding reconciliation preserves double-fund safety when txid/kind/action/vault/hashlock do not match", async () => {
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    const sid = "e8".repeat(32);
    const otherSid = "e9".repeat(32);
    const hl = "b8".repeat(32);
    const tx1 = "33".repeat(32);
    const otherTx = "44".repeat(32);
    seedNSwapState(dir, [{ swap_id: sid, role: "alice", side: "sell-noid", phase: "created", hashlock: hl, funded_txid: tx1, funding_intent_recorded: true }]);
    const exec = nExecutor(dir, {}, clock);
    await exec.start(clock.t);

    // Seed matching tombstones for sid + hashlock.
    exec.state.fundedSwapIds[sid] = { recorded_at: clock.t, kind: "fund_htlc", txid: tx1, hashlock: hl };
    exec.state.fundedHashlocks[hl] = { swap_id: sid, recorded_at: clock.t, kind: "fund_htlc", txid: tx1 };

    const assertUntouched = (msg) => {
      assert.equal(exec.state.activeSwaps[sid].funded_txid, tx1, msg);
      assert.equal(exec.state.activeSwaps[sid].funding_intent_recorded, true, msg);
      assert.equal(exec.state.fundedSwapIds[sid].txid, tx1, msg);
      assert.equal(exec.state.fundedHashlocks[hl].txid, tx1, msg);
    };

    // Wrong txid -> never release.
    exec._reconcileExpiredFundingFromSync(exec.vaultPath, {
      reconciled_action: "cleared_expired_pending_tx",
      cleared_pending_kind: "fund_htlc",
      cleared_pending_txid: otherTx,
    }, clock.t);
    assertUntouched("mismatched txid must not release");

    // Wrong kind ("recover") -> never release.
    exec._reconcileExpiredFundingFromSync(exec.vaultPath, {
      reconciled_action: "cleared_expired_pending_tx",
      cleared_pending_kind: "recover",
      cleared_pending_txid: tx1,
    }, clock.t);
    assertUntouched("recover kind must not release");

    // Wrong action -> never release.
    exec._reconcileExpiredFundingFromSync(exec.vaultPath, {
      reconciled_action: "pending_in_flight",
      cleared_pending_kind: "fund_htlc",
      cleared_pending_txid: tx1,
    }, clock.t);
    assertUntouched("non-cleared action must not release");

    // Wrong vault path -> never release.
    exec._reconcileExpiredFundingFromSync("/tmp/other-vault.json", {
      reconciled_action: "cleared_expired_pending_tx",
      cleared_pending_kind: "fund_htlc",
      cleared_pending_txid: tx1,
    }, clock.t);
    assertUntouched("different vaultPath must not release");

    // Mismatched tombstone txid -> fail closed, never release!
    exec.state.fundedSwapIds[sid].txid = otherTx;
    exec._reconcileExpiredFundingFromSync(exec.vaultPath, {
      reconciled_action: "cleared_expired_pending_tx",
      cleared_pending_kind: "fund_htlc",
      cleared_pending_txid: tx1,
    }, clock.t);
    assert.equal(exec.state.activeSwaps[sid].funded_txid, tx1, "mismatched fundedSwapIds.txid must not release");
    assert.equal(exec.state.fundedSwapIds[sid].txid, otherTx);

    // Another swap's hashlock entry must NEVER be clobbered even when sid itself releases!
    exec.state.fundedSwapIds[sid].txid = tx1;
    exec.state.fundedHashlocks[hl] = { swap_id: otherSid, recorded_at: clock.t, kind: "fund_htlc", txid: otherTx };
    exec._reconcileExpiredFundingFromSync(exec.vaultPath, {
      reconciled_action: "cleared_expired_pending_tx",
      cleared_pending_kind: "fund_htlc",
      cleared_pending_txid: tx1,
    }, clock.t);
    assert.equal(exec.state.activeSwaps[sid].funded_txid, null);
    assert.equal(exec.state.fundedSwapIds[sid], undefined);
    assert.equal(exec.state.fundedHashlocks[hl].swap_id, otherSid, "another swap's hashlock tombstone must remain intact");
    assert.equal(exec.state.fundedHashlocks[hl].txid, otherTx);
    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("expired funding retry cap (MAX_EXPIRED_FUNDING_RETRIES=3) flags FUNDING_EXPIRED and startup sync reconciles cleanly", async () => {
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    const sidCap = "ea".repeat(32);
    const sidStart = "eb".repeat(32);
    const hlCap = "ba".repeat(32);
    const hlStart = "bb".repeat(32);
    const txCap = "55".repeat(32);
    const txStart = "66".repeat(32);
    seedNSwapState(dir, [
      {
        swap_id: sidCap,
        role: "alice",
        side: "sell-noid",
        phase: "created",
        hashlock: hlCap,
        funded_txid: txCap,
        funding_intent_recorded: true,
        funding_expired_retries: 3,
      },
      {
        swap_id: sidStart,
        role: "alice",
        side: "sell-noid",
        phase: "created",
        hashlock: hlStart,
        funded_txid: txStart,
        funding_intent_recorded: true,
      },
    ]);
    // Seed tombstones on disk before startup sync runs.
    const stPath = path.join(dir, "maker-executor-state.json");
    const raw = JSON.parse(fs.readFileSync(stPath, "utf8"));
    raw.fundedSwapIds[sidCap] = { recorded_at: clock.t, kind: "fund_htlc", txid: txCap, hashlock: hlCap };
    raw.fundedHashlocks[hlCap] = { swap_id: sidCap, recorded_at: clock.t, kind: "fund_htlc", txid: txCap };
    raw.fundedSwapIds[sidStart] = { recorded_at: clock.t, kind: "fund_htlc", txid: txStart, hashlock: hlStart };
    raw.fundedHashlocks[hlStart] = { swap_id: sidStart, recorded_at: clock.t, kind: "fund_htlc", txid: txStart };
    fs.writeFileSync(stPath, JSON.stringify(raw), { mode: 0o600 });

    const alerts = [];
    const retries = [];
    const exec = nExecutor(
      dir,
      {
        mmVaultSync: async () => ({
          ok: true,
          vault_id: "v1",
          busy_pending_tx: false,
          closed: false,
          remaining_budget_micronoid: 100_000_000,
          tip_height: 500_000,
          reconciled_action: "cleared_expired_pending_tx",
          cleared_pending_kind: "fund_htlc",
          cleared_pending_txid: txStart,
        }),
      },
      clock,
    );
    exec.on("alert", (a) => alerts.push(a));
    exec.on("funding-expired-retry", (e) => retries.push(e));
    // Startup sync must reconcile sidStart cleanly without throwing NOT_STARTED.
    await exec.start(clock.t);
    assert.equal(exec.state.activeSwaps[sidStart].funded_txid, null);
    assert.equal(exec.state.activeSwaps[sidStart].funding_expired_retries, 1);
    assert.equal(exec.state.activeSwaps[sidStart].funding_last_expired_txid, txStart);
    assert.equal(exec.state.fundedSwapIds[sidStart], undefined);
    assert.equal(retries.length, 1);

    // Retry cap: sidCap already at 3 retries -> flag FUNDING_EXPIRED, do NOT release tombstones.
    exec._reconcileExpiredFundingFromSync(exec.vaultPath, {
      reconciled_action: "cleared_expired_pending_tx",
      cleared_pending_kind: "fund_htlc",
      cleared_pending_txid: txCap,
    }, clock.t + 10);
    assert.equal(exec.state.activeSwaps[sidCap].funded_txid, txCap, "capped swap keeps funded_txid");
    assert.equal(exec.state.fundedSwapIds[sidCap].txid, txCap, "capped swap keeps tombstone");
    assert.equal(exec.state.activeSwaps[sidCap].needs_operator_attention, true);
    assert.match(exec.state.activeSwaps[sidCap].operator_attention_reason, /^FUNDING_EXPIRED:/);
    assert.ok(alerts.some((a) => a.code === "FUNDING_EXPIRED" && a.swap_id === sidCap));
    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("createCliAdapters passes --submit-rpc to mm-vault fund-htlc for every configured submitRpcs URL", async () => {
  const seen = [];
  const adapters = createCliAdapters({
    live: true,
    noidRpc: "http://127.0.0.1:9601",
    noidRpc2: "https://rpc2.example/noid",
    submitRpcs: [" https://rpc2.example/noid "],
    vaultPath: "/tmp/v.json",
    spendingWallet: "/tmp/s.wallet",
    execFn: async (bin, args) => {
      seen.push({ bin, args });
      return {
        stdout: JSON.stringify({ ok: true, status: "submitted", txid: "aa".repeat(32), submit: { verdict: "sent" } }),
        stderr: "",
        json: { ok: true, status: "submitted", txid: "aa".repeat(32), submit: { verdict: "sent" } },
      };
    },
  });
  await adapters.fundHtlc({ bundleFile: "/tmp/alice.bundle.json" });
  assert.equal(seen.length, 1);
  const args = seen[0].args;
  const idx = args.indexOf("--submit-rpc");
  assert.ok(idx >= 0, "fund-htlc receives --submit-rpc");
  assert.equal(args[idx + 1], "https://rpc2.example/noid");
  assert.ok(args.includes("--transport") && args[args.indexOf("--transport") + 1] === "curl");
});

test("P0 #1A: dropped reveal tx (nothing to replace / no pending transaction) clears stale hash and immediately resends without --replace, bounded by retry cap", async () => {
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    const sidDrop = "f1".repeat(32);
    const sidClaimed = "f2".repeat(32);
    const sidMined = "f3".repeat(32);
    const sidCap = "f4".repeat(32);
    const txDrop1 = "0x" + "11".repeat(32);
    const txDropFresh = "0x" + "12".repeat(32);
    const txClaimed = "0x" + "21".repeat(32);
    const txMined = "0x" + "31".repeat(32);
    const txCap = "0x" + "41".repeat(32);

    seedNSwapState(dir, [
      { swap_id: sidDrop, role: "alice", phase: "lock_final", reveal_tx_hash: txDrop1, reveal_sent_at: BASE_NOW - 200 },
      { swap_id: sidClaimed, role: "alice", phase: "lock_final", reveal_tx_hash: txClaimed, reveal_sent_at: BASE_NOW - 200 },
      { swap_id: sidMined, role: "alice", phase: "lock_final", reveal_tx_hash: txMined, reveal_sent_at: BASE_NOW - 200 },
      { swap_id: sidCap, role: "alice", phase: "lock_final", reveal_tx_hash: txCap, reveal_sent_at: BASE_NOW - 200, reveal_resend_count: 4 },
    ]);

    const calls = [];
    const resentEvents = [];
    const alerts = [];
    const exec = nExecutor(
      dir,
      {
        tickSwap: async () => heldTick("reveal_eth", BASE_NOW - 300, { late_cutoff: BASE_NOW + 1800 }),
        revealCounter: async (swap, _t, _n, opts) => {
          calls.push({ id: swap.swap_id, replace: opts.replace, replaceTx: opts.replaceTx, feeEscalation: opts.feeEscalation });
          if (swap.swap_id === sidDrop) {
            if (opts.replace) {
              throw new Error("--replace: 0xabc has no pending transaction (latest nonce 4 = pending nonce 4); nothing to replace; refusing (send the claim without --replace)");
            }
            return { txHash: txDropFresh };
          }
          if (swap.swap_id === sidClaimed) {
            if (opts.replace) {
              throw new Error("--replace: 0xabc has no pending transaction; nothing to replace; refusing");
            }
            throw new Error("lock is already claimed");
          }
          if (swap.swap_id === sidMined) {
            throw new Error("tx already mined in block 12345");
          }
          if (swap.swap_id === sidCap) {
            throw new Error("--replace: 0xabc has no pending transaction; nothing to replace; refusing");
          }
          return { txHash: "0x" + "ff".repeat(32) };
        },
      },
      clock,
    );
    exec.on("reveal-resent", (ev) => resentEvents.push(ev));
    exec.on("alert", (a) => alerts.push(a));
    await exec.start(clock.t);
    const res = await exec.tickActiveSwaps(clock.t);

    assert.equal(res.ok, true, "dropped/mined reveal handling must never count as settlement error");
    assert.equal(exec.state.halted, false);
    assert.equal(exec.state.consecutiveSettlementErrors, 0);

    // 1. sidDrop: --replace failed with nothing to replace -> cleared hash & immediately resent fresh with replace: false!
    const dropCalls = calls.filter((c) => c.id === sidDrop);
    assert.equal(dropCalls.length, 2);
    assert.equal(dropCalls[0].replace, true);
    assert.equal(dropCalls[0].replaceTx, txDrop1);
    assert.equal(dropCalls[1].replace, false);
    assert.equal(dropCalls[1].replaceTx, null);
    assert.equal(exec.state.activeSwaps[sidDrop].reveal_tx_hash, txDropFresh);
    assert.equal(exec.state.activeSwaps[sidDrop].reveal_resend_count, 1);
    assert.equal(exec.state.activeSwaps[sidDrop].reveal_bump_count, 0);
    assert.equal(resentEvents.length, 1);
    assert.equal(resentEvents[0].previous_tx_hash, txDrop1);
    assert.equal(resentEvents[0].tx_hash, txDropFresh);

    // 2. sidClaimed: dropped-tx fresh retry hit "lock is already claimed" -> clean no-op, hash cleared, zero engine errors.
    const claimedCalls = calls.filter((c) => c.id === sidClaimed);
    assert.equal(claimedCalls.length, 2);
    assert.equal(claimedCalls[1].replace, false);
    assert.equal(exec.state.activeSwaps[sidClaimed].reveal_tx_hash, null);
    assert.equal(exec.state.activeSwaps[sidClaimed].reveal_resend_count, 1);

    // 3. sidMined: "already mined" keeps reveal_tx_hash and does NOT resend.
    const minedCalls = calls.filter((c) => c.id === sidMined);
    assert.equal(minedCalls.length, 1);
    assert.equal(exec.state.activeSwaps[sidMined].reveal_tx_hash, txMined);
    assert.equal(exec.state.activeSwaps[sidMined].reveal_sent_at, clock.t);

    // 4. sidCap: at MAX_REVEAL_RESEND_RETRIES (4) -> stops resending and flags REVEAL_RESEND_EXHAUSTED!
    const capCalls = calls.filter((c) => c.id === sidCap);
    assert.equal(capCalls.length, 1, "capped swap must not fire a 5th fresh resend");
    assert.equal(exec.state.activeSwaps[sidCap].reveal_tx_hash, null);
    assert.equal(exec.state.activeSwaps[sidCap].needs_operator_attention, true);
    assert.match(exec.state.activeSwaps[sidCap].operator_attention_reason, /^REVEAL_RESEND_EXHAUSTED:/);
    assert.ok(alerts.some((a) => a.code === "REVEAL_RESEND_EXHAUSTED" && a.swap_id === sidCap));

    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("P0 #1B: mined & reverted reveal_eth (secretPublic: true) retries fresh without --replace under held intent and flags REVEAL_REVERTED_EXHAUSTED at cap", async () => {
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    const sidOk = "f5".repeat(32);
    const sidExhaust = "f6".repeat(32);
    const revTx0 = "0x" + "51".repeat(32);
    const revTxFresh = "0x" + "52".repeat(32);
    const exhTx0 = "0x" + "61".repeat(32);

    seedNSwapState(dir, [
      { swap_id: sidOk, role: "alice", phase: "lock_final", reveal_tx_hash: revTx0, reveal_reverted: true, reveal_sent_at: BASE_NOW - 10 },
      { swap_id: sidExhaust, role: "alice", phase: "lock_final", reveal_tx_hash: exhTx0, reveal_reverted: true, reveal_sent_at: BASE_NOW - 10 },
    ]);

    const calls = [];
    const alerts = [];
    const revertedResends = [];
    let exhCounter = 0;
    const exec = nExecutor(
      dir,
      {
        tickSwap: async () => heldTick("reveal_eth", BASE_NOW - 15, { late_cutoff: BASE_NOW + 1800 }),
        revealCounter: async (swap, _t, _n, opts) => {
          calls.push({ id: swap.swap_id, replace: opts.replace, replaceTx: opts.replaceTx });
          if (swap.swap_id === sidOk) {
            return { txHash: revTxFresh, reverted: false };
          }
          exhCounter += 1;
          return { txHash: "0x" + String(70 + exhCounter).padStart(2, "0").repeat(32), reverted: true, secretPublic: true };
        },
      },
      clock,
    );
    exec.on("alert", (a) => alerts.push(a));
    exec.on("reveal-reverted-resend", (ev) => revertedResends.push(ev));
    await exec.start(clock.t);

    // Tick 1: sidOk immediately resends without --replace and succeeds; sidExhaust resends (#1) and reverts again.
    await exec.tickActiveSwaps(clock.t);
    assert.equal(exec.state.activeSwaps[sidOk].reveal_tx_hash, revTxFresh);
    assert.equal(exec.state.activeSwaps[sidOk].reveal_reverted, false);
    assert.equal(exec.state.activeSwaps[sidOk].reveal_reverted_seen, true, "history flag stays true after recovery");
    assert.equal(exec.state.activeSwaps[sidOk].reveal_resend_count, 1);

    // Ticks 2..4: sidExhaust retries #2, #3, #4 (all non-replace), each reverting.
    for (let i = 2; i <= 4; i++) {
      clock.t += 5;
      await exec.tickActiveSwaps(clock.t);
      assert.equal(exec.state.activeSwaps[sidExhaust].reveal_resend_count, i);
      assert.equal(exec.state.activeSwaps[sidExhaust].reveal_reverted, true);
      assert.equal(exec.state.activeSwaps[sidExhaust].reveal_reverted_seen, true);
    }

    // Tick 5: cap reached (4) -> flags REVEAL_REVERTED_EXHAUSTED, stops calling revealCounter, engine stays running!
    const callsBeforeCap = calls.filter((c) => c.id === sidExhaust).length;
    clock.t += 5;
    await exec.tickActiveSwaps(clock.t);
    const callsAfterCap = calls.filter((c) => c.id === sidExhaust).length;
    assert.equal(callsAfterCap, callsBeforeCap, "must not resend past MAX_REVEAL_RESEND_RETRIES");
    assert.equal(exec.state.activeSwaps[sidExhaust].needs_operator_attention, true);
    assert.match(exec.state.activeSwaps[sidExhaust].operator_attention_reason, /^REVEAL_REVERTED_EXHAUSTED:/);
    assert.match(exec.state.activeSwaps[sidExhaust].operator_attention_reason, /ALREADY PUBLIC/i);
    assert.ok(alerts.some((a) => a.code === "REVEAL_REVERTED_EXHAUSTED" && a.swap_id === sidExhaust));
    assert.equal(exec.state.halted, false);
    assert.equal(exec.state.consecutiveSettlementErrors, 0);
    assert.ok(calls.every((c) => c.replace === false && c.replaceTx === null), "reverted reveal resends must never pass --replace");
    assert.equal(revertedResends.length, 5); // 1 for sidOk + 4 for sidExhaust
    await exec.stop();

    // Restart schema round-trip preserves reveal_resend_count and reveal_reverted_seen.
    const exec2 = nExecutor(dir, {}, clock);
    await exec2.start(clock.t + 10);
    assert.equal(exec2.state.activeSwaps[sidOk].reveal_reverted_seen, true);
    assert.equal(exec2.state.activeSwaps[sidOk].reveal_resend_count, 1);
    assert.equal(exec2.state.activeSwaps[sidExhaust].reveal_reverted_seen, true);
    assert.equal(exec2.state.activeSwaps[sidExhaust].reveal_resend_count, 4);
    await exec2.stop();
  } finally {
    rmrf(dir);
  }
});

test("P1 #2: reveal fee ceiling at bump #6 (3x ceiling) and load-balanced RPC 'not known to this node' never halt the maker engine", async () => {
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    const sidCeil = "f7".repeat(32);
    const sidRpc = "f8".repeat(32);
    seedNSwapState(dir, [
      { swap_id: sidCeil, role: "alice", phase: "lock_final", reveal_tx_hash: "0x" + "71".repeat(32), reveal_sent_at: BASE_NOW - 200, reveal_bump_count: 5 },
      { swap_id: sidRpc, role: "alice", phase: "lock_final", reveal_tx_hash: "0x" + "81".repeat(32), reveal_sent_at: BASE_NOW - 200, reveal_bump_count: 0 },
    ]);

    const calls = [];
    const alerts = [];
    const exec = nExecutor(
      dir,
      {
        // Expose ethFeeConfig exactly as createCliAdapters({ ethMaxFeeGwei: "30", ethFeeCeilingFactor: 3 }) does.
        ethFeeConfig: Object.freeze({ baseCapGwei: "30", ceilingFactor: 3 }),
        tickSwap: async () => heldTick("reveal_eth", BASE_NOW - 1000, { late_cutoff: BASE_NOW + 3600 }),
        revealCounter: async (swap, _t, _n, opts) => {
          calls.push({ id: swap.swap_id, escalation: opts.feeEscalation });
          if (swap.swap_id === sidRpc) {
            throw new Error(`--replace-tx ${swap.reveal_tx_hash} is not known to this node; refusing`);
          }
          return { txHash: "0x" + "99".repeat(32) };
        },
      },
      clock,
    );
    exec.on("alert", (a) => alerts.push(a));
    await exec.start(clock.t);

    // Run 5 bump intervals (well past consecutiveSettlementErrors breaker threshold of 3).
    for (let i = 0; i < 5; i++) {
      const res = await exec.tickActiveSwaps(clock.t);
      assert.equal(res.ok, true, `cycle ${i} must not error`);
      assert.equal(exec.state.halted, false, `cycle ${i} must not halt engine`);
      assert.equal(exec.state.consecutiveSettlementErrors, 0);
      clock.t += 150;
    }

    // sidCeil hit 3x ceiling at bump 5 -> bump 6 (90 vs 90*1.125) NEVER called revealCounter, flagged REVEAL_BUMPS_EXHAUSTED!
    assert.equal(calls.filter((c) => c.id === sidCeil).length, 0, "bump #6 at 3x ceiling must not invoke live.js");
    assert.equal(exec.state.activeSwaps[sidCeil].reveal_bump_count, exec.revealBumpMax);
    assert.equal(exec.state.activeSwaps[sidCeil].needs_operator_attention, true);
    assert.match(exec.state.activeSwaps[sidCeil].operator_attention_reason, /^REVEAL_BUMPS_EXHAUSTED:/);
    assert.ok(alerts.some((a) => a.code === "REVEAL_BUMPS_EXHAUSTED" && a.swap_id === sidCeil));

    // sidRpc hit "is not known to this node" 5 times -> noted degraded, advanced reveal_sent_at, NEVER halted engine!
    assert.equal(calls.filter((c) => c.id === sidRpc).length, 5);
    assert.equal(exec.degraded && exec.degraded.subsystem, "reveal_bump");
    assert.equal(exec.state.activeSwaps[sidRpc].reveal_tx_hash, "0x" + "81".repeat(32));
    assert.equal(exec.state.activeSwaps[sidRpc].reveal_sent_at, clock.t - 150);

    // Also verify createCliAdapters attaches ethFeeConfig accurately.
    const cliAd = createCliAdapters({ ethMaxFeeGwei: "2", ethFeeCeilingFactor: 3 });
    assert.deepEqual(cliAd.ethFeeConfig, { baseCapGwei: "2", ceilingFactor: 3 });
    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("P1 #3 Trap 1: crash-durable cleared_pending_txid on idle mmVaultSync (busy_pending_tx === false) releases expired funding tombstones after restart", async () => {
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    const sid = "f9".repeat(32);
    const hl = "c9".repeat(32);
    const tx1 = "77".repeat(32);
    seedNSwapState(dir, [
      { swap_id: sid, role: "alice", side: "sell-noid", phase: "created", hashlock: hl, funded_txid: tx1, funding_intent_recorded: true },
    ]);
    const stPath = path.join(dir, "maker-executor-state.json");
    const raw = JSON.parse(fs.readFileSync(stPath, "utf8"));
    raw.fundedSwapIds[sid] = { recorded_at: clock.t, kind: "fund_htlc", txid: tx1, hashlock: hl };
    raw.fundedHashlocks[hl] = { swap_id: sid, recorded_at: clock.t, kind: "fund_htlc", txid: tx1 };
    fs.writeFileSync(stPath, JSON.stringify(raw), { mode: 0o600 });

    // Simulate restart AFTER mm-vault sync already cleared pending_tx: next sync has reconciled_action: null, busy_pending_tx: false,
    // and still surfaces cleared_pending_txid + cleared_pending_kind from MmVaultState.last_cleared_pending_*.
    const exec = nExecutor(
      dir,
      {
        mmVaultSync: async () => ({
          ok: true,
          vault_id: "v1",
          busy_pending_tx: false,
          closed: false,
          remaining_budget_micronoid: 100_000_000,
          tip_height: 500_020,
          reconciled_action: null,
          cleared_pending_kind: "fund_htlc",
          cleared_pending_txid: tx1,
        }),
      },
      clock,
    );
    await exec.start(clock.t);
    assert.equal(exec.state.activeSwaps[sid].funded_txid, null, "startup idle sync must release expired tx tombstone");
    assert.equal(exec.state.activeSwaps[sid].funding_expired_retries, 1);
    assert.equal(exec.state.activeSwaps[sid].funding_last_expired_txid, tx1);
    assert.equal(exec.state.fundedSwapIds[sid], undefined);
    assert.equal(exec.state.fundedHashlocks[hl], undefined);

    // Safety guard: ok: false or busy_pending_tx: true must still be ignored.
    const tx2 = "88".repeat(32);
    exec.state.activeSwaps[sid].funded_txid = tx2;
    exec.state.activeSwaps[sid].funding_intent_recorded = true;
    exec.state.fundedSwapIds[sid] = { recorded_at: clock.t, kind: "fund_htlc", txid: tx2, hashlock: hl };
    exec._reconcileExpiredFundingFromSync(exec.vaultPath, {
      ok: true,
      busy_pending_tx: true,
      reconciled_action: null,
      cleared_pending_kind: "fund_htlc",
      cleared_pending_txid: tx2,
    }, clock.t + 1);
    assert.equal(exec.state.activeSwaps[sid].funded_txid, tx2, "busy_pending_tx: true must never release");
    exec._reconcileExpiredFundingFromSync(exec.vaultPath, {
      ok: false,
      busy_pending_tx: false,
      reconciled_action: null,
      cleared_pending_kind: "fund_htlc",
      cleared_pending_txid: tx2,
    }, clock.t + 2);
    assert.equal(exec.state.activeSwaps[sid].funded_txid, tx2, "ok: false must never release");
    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("soak critical: provably-unstarted action === 'abort' with phase_after: 'created' finalizes as aborted and frees reservation/slot", async () => {
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    const sid = "fa".repeat(32);
    seedNSwapState(dir, [{ swap_id: sid, role: "alice", side: "sell-noid", phase: "created", pre_restart: true }]);
    const stPath = path.join(dir, "maker-executor-state.json");
    const raw = JSON.parse(fs.readFileSync(stPath, "utf8"));
    raw.activeSwaps[sid].quote_id = "eth-eth-sell-t0-abort000001";
    raw.quoteMap["eth-eth-sell-t0-abort000001"] = {
      d: "12345678".repeat(4),
      side: "sell-noid",
      chain: "eth",
      network: "sepolia",
      asset: "ETH",
      contract_version: 2,
      noid_micro: "5000000",
      quote_units: "500000000000000",
      expires_at: clock.t + 600,
      created_at: clock.t - 100,
      event_ids: [],
      status: "taken",
    };
    fs.writeFileSync(stPath, JSON.stringify(raw), { mode: 0o600 });

    const released = [];
    const terminalEvents = [];
    const exec = nExecutor(
      dir,
      {
        releaseSwap: async ({ swap, outcome }) => {
          released.push({ id: swap.swap_id, outcome });
          return { ok: true };
        },
        tickSwap: async () => ({
          action: { action: "abort", reason: "too late to fund: tip 1000 + 24 > lock-by 1010" },
          intent: { intent: null, status: "none" },
          phase_after: "created",
          observe_only: false,
          noid: { instance: null, pending_calls: [], confirmed_tx: null, tracked_tx_pending: null },
          eth: { lock: null },
        }),
      },
      clock,
    );
    exec.requireReservation = true;
    exec.on("swap-terminal", (ev) => terminalEvents.push(ev));
    await exec.start(clock.t);
    assert.equal(exec.hasActivePreRestartSwaps(), true);

    const res = await exec.tickActiveSwaps(clock.t);
    await new Promise((r) => setImmediate(r));
    assert.equal(res.ok, true);
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].phase, "aborted");
    assert.equal(res.results[0].terminal_phase, "aborted");

    const sw = exec.state.activeSwaps[sid];
    assert.equal(sw.phase, "aborted");
    assert.equal(sw.terminal_phase, "aborted");
    assert.equal(sw.pre_restart, false);
    assert.equal(exec.hasActivePreRestartSwaps(), false);
    assert.equal(exec.recoveryPending, false);
    assert.equal(exec.state.quoteMap["eth-eth-sell-t0-abort000001"].status, "closed");
    assert.deepEqual(terminalEvents, [{ swap_id: sid, terminal_phase: "aborted" }]);
    assert.equal(released.length, 1);
    assert.deepEqual(released[0], { id: sid, outcome: "aborted" });
    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("soak critical: action === 'abort' fail-closed guards refuse auto-finalization whenever any safety invariant fails", async () => {
  const cleanSwap = {
    swap_id: "fb".repeat(32),
    funded_txid: null,
    funding_intent_recorded: false,
    funding_attempt_kind: null,
    funding_pending_reconciliation: false,
    counter_lock_recorded: false,
    counter_lock_txid: null,
  };
  const cleanTick = {
    action: { action: "abort", reason: "too late to fund" },
    intent: { intent: null, status: "none" },
    phase_after: "created",
    observe_only: false,
    noid: { instance: null, pending_calls: [], confirmed_tx: null, tracked_tx_pending: null },
    eth: { lock: null },
    sol: { lock: null },
    btc: { htlc: null, lock: null },
  };
  const cleanOpts = { live: true, inFundingBackoff: false, inFlightFunding: new Set() };
  assert.equal(isProvablyUnstartedAbort(cleanSwap, cleanTick, cleanOpts), true, "baseline provably-unstarted abort passes");

  // 1. Live & backoff guards
  assert.equal(isProvablyUnstartedAbort(cleanSwap, cleanTick, { ...cleanOpts, live: false }), false, "dry-run must not finalize");
  assert.equal(isProvablyUnstartedAbort(cleanSwap, cleanTick, { ...cleanOpts, inFundingBackoff: true }), false, "funding backoff must not finalize");

  // 2. observe_only guard
  assert.equal(isProvablyUnstartedAbort(cleanSwap, { ...cleanTick, observe_only: true }, cleanOpts), false, "observe_only must not finalize");

  // 3. Action must be abort
  assert.equal(isProvablyUnstartedAbort(cleanSwap, { ...cleanTick, action: { action: "wait" } }, cleanOpts), false, "wait must not finalize");

  // 4. Held intent / pending_intent guards
  assert.equal(
    isProvablyUnstartedAbort(cleanSwap, { ...cleanTick, intent: { status: "held", intent: { action: "fund_noid" } } }, cleanOpts),
    false,
    "held intent must not finalize",
  );
  assert.equal(
    isProvablyUnstartedAbort(cleanSwap, { ...cleanTick, intent: { status: "recorded" } }, cleanOpts),
    false,
    "recorded intent must not finalize",
  );
  assert.equal(
    isProvablyUnstartedAbort(cleanSwap, { ...cleanTick, pending_intent: { action: "lock_btc" } }, cleanOpts),
    false,
    "BTC pending_intent must not finalize",
  );

  // 5. Local executor state guards
  assert.equal(isProvablyUnstartedAbort({ ...cleanSwap, funded_txid: "aa".repeat(32) }, cleanTick, cleanOpts), false, "funded_txid must block");
  assert.equal(isProvablyUnstartedAbort({ ...cleanSwap, funding_intent_recorded: true }, cleanTick, cleanOpts), false, "funding_intent_recorded must block");
  assert.equal(isProvablyUnstartedAbort({ ...cleanSwap, funding_attempt_kind: "fund_htlc" }, cleanTick, cleanOpts), false, "funding_attempt_kind must block");
  assert.equal(isProvablyUnstartedAbort({ ...cleanSwap, funding_pending_reconciliation: true }, cleanTick, cleanOpts), false, "funding_pending_reconciliation must block");
  assert.equal(isProvablyUnstartedAbort({ ...cleanSwap, counter_lock_recorded: true }, cleanTick, cleanOpts), false, "counter_lock_recorded must block");
  assert.equal(isProvablyUnstartedAbort({ ...cleanSwap, counter_lock_txid: "0x" + "11".repeat(32) }, cleanTick, cleanOpts), false, "counter_lock_txid must block");
  assert.equal(
    isProvablyUnstartedAbort(cleanSwap, cleanTick, { ...cleanOpts, inFlightFunding: new Set([cleanSwap.swap_id]) }),
    false,
    "_inFlightFunding must block",
  );

  // 6. On-chain read guards (NOID, ETH, SOL, BTC)
  assert.equal(isProvablyUnstartedAbort(cleanSwap, { ...cleanTick, noid: { ...cleanTick.noid, instance: { amount: 5000000 } } }, cleanOpts), false, "noid.instance must block");
  assert.equal(isProvablyUnstartedAbort(cleanSwap, { ...cleanTick, noid: { ...cleanTick.noid, instances: [{ slot: 0 }] } }, cleanOpts), false, "noid.instances must block");
  assert.equal(isProvablyUnstartedAbort(cleanSwap, { ...cleanTick, noid: { ...cleanTick.noid, pending_calls: [{ txid: "ab" }] } }, cleanOpts), false, "noid.pending_calls must block");
  assert.equal(isProvablyUnstartedAbort(cleanSwap, { ...cleanTick, noid: { ...cleanTick.noid, confirmed_tx: { txid: "ab", height: 10 } } }, cleanOpts), false, "noid.confirmed_tx must block");
  assert.equal(isProvablyUnstartedAbort(cleanSwap, { ...cleanTick, noid: { ...cleanTick.noid, tracked_tx_pending: true } }, cleanOpts), false, "noid.tracked_tx_pending=true must block");
  assert.equal(isProvablyUnstartedAbort(cleanSwap, { ...cleanTick, noid: { ...cleanTick.noid, tracked_tx_pending: false } }, cleanOpts), false, "noid.tracked_tx_pending=false must block");
  assert.equal(isProvablyUnstartedAbort(cleanSwap, { ...cleanTick, noid: { ...cleanTick.noid, second: { instance: { amount: 5000000 } } } }, cleanOpts), false, "noid.second.instance must block");
  assert.equal(isProvablyUnstartedAbort(cleanSwap, { ...cleanTick, eth: { lock: { lock_id: "0x01" } } }, cleanOpts), false, "eth.lock must block");
  assert.equal(isProvablyUnstartedAbort(cleanSwap, { ...cleanTick, sol: { lock: { pda: "So111" } } }, cleanOpts), false, "sol.lock must block");
  assert.equal(isProvablyUnstartedAbort(cleanSwap, { ...cleanTick, btc: { htlc: { txid: "00" }, lock: null } }, cleanOpts), false, "btc.htlc must block");
  assert.equal(isProvablyUnstartedAbort(cleanSwap, { ...cleanTick, btc: { htlc: null, lock: { txid: "00" } } }, cleanOpts), false, "btc.lock must block");
  assert.equal(isProvablyUnstartedAbort(cleanSwap, { ...cleanTick, observed_funding_txid: "aa".repeat(32) }, cleanOpts), false, "BTC observed_funding_txid must block");
  assert.equal(isProvablyUnstartedAbort(cleanSwap, { ...cleanTick, observed_noid_final: true }, cleanOpts), false, "BTC observed_noid_final must block");

  // End-to-end executor tick verification: guarded swaps (funded_txid, held intent, observe_only, on-chain noid.instance / eth.lock) MUST NOT finalize.
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    const cases = [
      { id: "c1".repeat(32), swapPatch: { funded_txid: "aa".repeat(32), funding_intent_recorded: true }, tick: cleanTick },
      { id: "c2".repeat(32), swapPatch: {}, tick: { ...cleanTick, intent: { status: "held", intent: { action: "fund_noid", decided_at: BASE_NOW - 10, params: {} } } } },
      { id: "c3".repeat(32), swapPatch: {}, tick: { ...cleanTick, observe_only: true } },
      { id: "c4".repeat(32), swapPatch: {}, tick: { ...cleanTick, noid: { instance: { amount_micronoid: 5_000_000 }, pending_calls: [] } } },
      { id: "c5".repeat(32), swapPatch: {}, tick: { ...cleanTick, eth: { lock: { lock_id: "0x" + "12".repeat(32) } } } },
    ];
    seedNSwapState(
      dir,
      cases.map((c) => ({ swap_id: c.id, role: "alice", side: "sell-noid", phase: "created", ...c.swapPatch })),
    );
    const byId = new Map(cases.map((c) => [c.id, c.tick]));
    const terminalEvents = [];
    const exec = nExecutor(
      dir,
      {
        tickSwap: async (swap) => byId.get(swap.swap_id),
        fundHtlc: async () => ({ ok: true, status: "no_pending_tx", pending: false }),
        cancelIntent: async () => ({ cancelled: false, refused: true, message: "younger than 600 s" }),
      },
      clock,
    );
    exec.on("swap-terminal", (ev) => terminalEvents.push(ev));
    await exec.start(clock.t);
    const res = await exec.tickActiveSwaps(clock.t);
    assert.equal(res.ok, true);
    assert.equal(terminalEvents.length, 0, "none of the guarded swaps may auto-finalize");
    for (const c of cases) {
      assert.equal(exec.state.activeSwaps[c.id].terminal_phase, null, `${c.id} must remain non-terminal`);
      assert.equal(exec.state.activeSwaps[c.id].phase, "created", `${c.id} must keep phase created`);
    }
    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("Pre-accept ETH claim-gas check (checkAliceGas): declines sell-noid take on low balance or error without halting, accepts when covered", async () => {
  const makerSk = N.generateSecretKey();
  const takerSk = N.generateSecretKey();

  // 1. checkAliceGas returns covered: false -> declines as busy, emits sanitized error, creates 0 swaps, does NOT halt
  {
    const dir = makeTempDir();
    try {
      const sellQ = makeQuoteItem({ quote_id: "eth-eth-sell-t0-alicegas0001", side: "sell-noid" });
      const errors = [];
      let gasCall = null;
      const exec = new MakerExecutor({
        live: true,
        stateDir: dir,
        nostrSecret: makerSk,
        now: () => BASE_NOW,
        powBits: 0,
        minTakePowBits: 16,
        wrapBackdateS: 0,
        addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
        limits: DEFAULT_LIVE_LIMITS,
        readQuotes: () => makeQuoteSnapshot({ now: BASE_NOW, quotes: [sellQ] }),
        relay: makeRelayMock(),
        adapters: makeLiveAdapters({
          checkAliceGas: async (req) => {
            gasCall = req;
            return { covered: false, balanceWei: "0", requiredWei: "5000000000000000" };
          },
        }),
      });
      exec.on("error", (e) => errors.push(e.message));
      await exec.start(BASE_NOW);
      const pub = await exec.pollQuotes(BASE_NOW);
      const { wrap } = makeSignedTakeWrap({
        takerSk,
        makerPub: exec.makerPub,
        orderD: pub.published[0].order_d,
        side: "sell-noid",
        now: BASE_NOW + 1,
      });
      const res = await exec.handleGiftwrap(wrap, BASE_NOW + 1);
      assert.equal(res.declined, "busy");
      assert.equal(exec.activeSwapCount(), 0);
      assert.equal(exec.state.halted, false);
      assert.equal(exec.state.consecutiveSettlementErrors, 0);
      assert.ok(gasCall && gasCall.maker_quote_addr === MAKER_ETH.address && gasCall.chain === "eth" && gasCall.asset === "ETH");
      assert.equal(errors.length, 1);
      assert.match(errors[0], /insufficient ETH claim-gas reserve/i);
      assert.match(errors[0], /balance 0 wei < required 5000000000000000 wei/);
      await exec.stop();
    } finally {
      rmrf(dir);
    }
  }

  // 2. checkAliceGas throws with an RPC URL -> declines as busy, redacts URL in error, does NOT halt
  {
    const dir = makeTempDir();
    try {
      const sellQ = makeQuoteItem({ quote_id: "eth-eth-sell-t0-alicegas0002", side: "sell-noid" });
      const errors = [];
      const exec = new MakerExecutor({
        live: true,
        stateDir: dir,
        nostrSecret: makerSk,
        now: () => BASE_NOW,
        powBits: 0,
        minTakePowBits: 16,
        wrapBackdateS: 0,
        addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
        limits: DEFAULT_LIVE_LIMITS,
        readQuotes: () => makeQuoteSnapshot({ now: BASE_NOW, quotes: [sellQ] }),
        relay: makeRelayMock(),
        adapters: makeLiveAdapters({
          checkAliceGas: async () => {
            throw new Error("RPC failed at https://secret-provider.example/v2/APIKEY123 from /Users/cash/key");
          },
        }),
      });
      exec.on("error", (e) => errors.push(e.message));
      await exec.start(BASE_NOW);
      const pub = await exec.pollQuotes(BASE_NOW);
      const { wrap } = makeSignedTakeWrap({
        takerSk,
        makerPub: exec.makerPub,
        orderD: pub.published[0].order_d,
        side: "sell-noid",
        now: BASE_NOW + 1,
      });
      const res = await exec.handleGiftwrap(wrap, BASE_NOW + 1);
      assert.equal(res.declined, "busy");
      assert.equal(exec.activeSwapCount(), 0);
      assert.equal(exec.state.halted, false);
      assert.equal(errors.length, 1);
      assert.match(errors[0], /insufficient ETH claim-gas reserve/i);
      assert.doesNotMatch(errors[0], /secret-provider\.example|APIKEY123|\/Users\/cash/);
      assert.match(errors[0], /https:\/\/<redacted>/);
      await exec.stop();
    } finally {
      rmrf(dir);
    }
  }

  // 3. checkAliceGas returns covered: true -> sell-noid take is accepted
  {
    const dir = makeTempDir();
    try {
      const sellQ = makeQuoteItem({ quote_id: "eth-eth-sell-t0-alicegas0003", side: "sell-noid" });
      const errors = [];
      const exec = new MakerExecutor({
        live: true,
        stateDir: dir,
        nostrSecret: makerSk,
        now: () => BASE_NOW,
        powBits: 0,
        minTakePowBits: 16,
        wrapBackdateS: 0,
        addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
        limits: DEFAULT_LIVE_LIMITS,
        readQuotes: () => makeQuoteSnapshot({ now: BASE_NOW, quotes: [sellQ] }),
        relay: makeRelayMock(),
        adapters: makeLiveAdapters({
          checkAliceGas: async () => ({ covered: true, balanceWei: "10000000000000000", requiredWei: "5000000000000000" }),
        }),
      });
      exec.on("error", (e) => errors.push(e.message));
      await exec.start(BASE_NOW);
      const pub = await exec.pollQuotes(BASE_NOW);
      const { wrap } = makeSignedTakeWrap({
        takerSk,
        makerPub: exec.makerPub,
        orderD: pub.published[0].order_d,
        side: "sell-noid",
        now: BASE_NOW + 1,
      });
      const res = await exec.handleGiftwrap(wrap, BASE_NOW + 1);
      assert.equal(res.accepted, true);
      assert.equal(exec.activeSwapCount(), 1);
      assert.equal(errors.length, 0);
      await exec.stop();
    } finally {
      rmrf(dir);
    }
  }
});

test("createCliAdapters.checkAliceGas computes 3x scaled ETH claim-gas reserve + L2 L1-data fee buffer + committed gas subtraction across Sepolia, mainnet, L2s, ERC-20, explicit reserve, and non-EVM", async () => {
  const mk = (balanceWei, extra = {}) => {
    const calls = [];
    const adapters = createCliAdapters({
      live: true,
      ethRpc: "https://eth.example",
      execFn: async (bin, args, opts) => {
        calls.push({ bin, args, opts });
        const body = { address: MAKER_ETH.address, balanceWei: String(balanceWei), blockNumber: 123 };
        return { stdout: JSON.stringify(body), stderr: "", json: body };
      },
      ...extra,
    });
    return { adapters, calls };
  };

  // 0. Default ethFeeCeilingFactor is aligned at 3 for both fee escalation and gas reserve (no silent 8 vs 3 mismatch)
  {
    const { adapters } = mk("0", { ethMaxFeeGwei: "30" });
    assert.equal(adapters.ethFeeConfig.ceilingFactor, 3);
    assert.equal(adapters.ethGasReserveConfig.gasReserveCeilingFactor, 3);
  }

  // 1. Sepolia / rehearsal (no ethMaxFeeGwei) -> 0.005 ETH * 3 = 0.015 ETH default
  {
    const { adapters, calls } = mk("14999999999999999");
    const r = await adapters.checkAliceGas({ chain: "eth", network: "sepolia", asset: "ETH", maker_quote_addr: MAKER_ETH.address });
    assert.equal(r.covered, false);
    assert.equal(r.requiredWei, "15000000000000000");
    assert.equal(r.balanceWei, "14999999999999999");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.env.ETH_RPC_URL, "https://eth.example");
    assert.ok(calls[0].args.includes("balance") && calls[0].args.includes("--address") && calls[0].args.includes(MAKER_ETH.address));

    const { adapters: okA } = mk("15000000000000000");
    const okR = await okA.checkAliceGas({ chain: "eth", network: "sepolia", asset: "ETH", maker_quote_addr: MAKER_ETH.address });
    assert.equal(okR.covered, true);
    assert.equal(okR.requiredWei, "15000000000000000");
  }

  // 2. ETH mainnet (30 gwei, 3x ceiling): ETH = 1.0M * 30 gwei * 3 = 0.09 ETH; ERC-20 = 2.05M * 30 gwei * 3 = 0.1845 ETH
  {
    const { adapters } = mk("90000000000000000", { ethMaxFeeGwei: "30" });
    const ethRes = await adapters.checkAliceGas({ chain: "eth", network: "mainnet", asset: "ETH", maker_quote_addr: MAKER_ETH.address });
    assert.equal(ethRes.requiredWei, "90000000000000000");
    assert.equal(ethRes.covered, true);

    const usdcRes = await adapters.checkAliceGas({ chain: "eth", network: "mainnet", asset: "USDC", maker_quote_addr: MAKER_ETH.address });
    assert.equal(usdcRes.requiredWei, "184500000000000000");
    assert.equal(usdcRes.covered, false);

    const usdtRes = await adapters.checkAliceGas({ chain: "eth", network: "mainnet", asset: "USDT", order_snapshot: { maker_quote_addr: MAKER_ETH.address } });
    assert.equal(usdtRes.requiredWei, "184500000000000000");
    assert.equal(usdtRes.covered, false);
  }

  // 3. Base / Arbitrum (2 gwei, 3x ceiling + 0.0005 ETH L2 L1-data buffer):
  //    Base ETH = 1.0M * 2 gwei * 3 + 0.0005 ETH = 0.0065 ETH; Base USDC = 2.05M * 2 gwei * 3 + 0.0005 ETH = 0.0128 ETH
  //    Arbitrum ETH = 2.65M * 2 gwei * 3 + 0.0005 ETH = 0.0164 ETH; Arbitrum USDC = 3.75M * 2 gwei * 3 + 0.0005 ETH = 0.023 ETH
  {
    const { adapters } = mk("6500000000000000", { ethMaxFeeGwei: "2" });
    const baseEth = await adapters.checkAliceGas({ chain: "base", network: "mainnet", asset: "ETH", maker_quote_addr: MAKER_ETH.address });
    assert.equal(baseEth.requiredWei, "6500000000000000");
    assert.equal(baseEth.covered, true);

    const baseUsdc = await adapters.checkAliceGas({ chain: "base", network: "mainnet", asset: "USDC", maker_quote_addr: MAKER_ETH.address });
    assert.equal(baseUsdc.requiredWei, "12800000000000000");
    assert.equal(baseUsdc.covered, false);

    const arbEth = await adapters.checkAliceGas({ chain: "arbitrum", network: "mainnet", asset: "ETH", maker_quote_addr: MAKER_ETH.address });
    assert.equal(arbEth.requiredWei, "16400000000000000");
    assert.equal(arbEth.covered, false);

    const arbUsdc = await adapters.checkAliceGas({ chain: "arbitrum", network: "mainnet", asset: "USDC", maker_quote_addr: MAKER_ETH.address });
    assert.equal(arbUsdc.requiredWei, "23000000000000000");
    assert.equal(arbUsdc.covered, false);
  }

  // 4. Decimal gwei & 0.002 ETH floor clamp + 0.0005 ETH L2 L1-data buffer (0.0025 ETH on Base)
  {
    const { adapters: lowA } = mk("2499999999999999", { ethMaxFeeGwei: "0.5" });
    const lowR = await lowA.checkAliceGas({ chain: "base", network: "mainnet", asset: "ETH", maker_quote_addr: MAKER_ETH.address });
    assert.equal(lowR.requiredWei, "2500000000000000", "clamped below by 0.002 ETH floor + 0.0005 ETH L2 L1-data buffer");
    assert.equal(lowR.covered, false);

    // Arbitrum USDT: 2.5 gwei * 3.75M * 3 + 0.0005 ETH = 0.028625 ETH
    const { adapters: decA } = mk("28625000000000000", { ethMaxFeeGwei: "2.5" });
    const decR = await decA.checkAliceGas({ chain: "arbitrum", network: "mainnet", asset: "USDT", maker_quote_addr: MAKER_ETH.address });
    assert.equal(decR.requiredWei, "28625000000000000");
    assert.equal(decR.covered, true);
  }

  // 5. Explicit ethMinGasReserveWei acts as a floor and NEVER bypasses computed scaled reserve (plus committedEthWei subtraction)
  {
    const { adapters: smallExplicit } = mk("184500000000000000", { ethMaxFeeGwei: "30", ethMinGasReserveWei: "8000000000000000" });
    const rSmall = await smallExplicit.checkAliceGas({ chain: "eth", network: "mainnet", asset: "USDC", maker_quote_addr: MAKER_ETH.address });
    assert.equal(rSmall.requiredWei, "184500000000000000", "smaller explicit ethMinGasReserveWei must NOT undercut computed scaled reserve");
    assert.equal(rSmall.covered, true);

    const { adapters: largeExplicit } = mk("250000000000000000", { ethMaxFeeGwei: "30", ethMinGasReserveWei: "250000000000000000" });
    const rLarge = await largeExplicit.checkAliceGas({ chain: "eth", network: "mainnet", asset: "USDC", maker_quote_addr: MAKER_ETH.address });
    assert.equal(rLarge.requiredWei, "250000000000000000", "larger explicit ethMinGasReserveWei raises the reserve floor");
    assert.equal(rLarge.covered, true);

    const rCommitted = await largeExplicit.checkAliceGas({
      chain: "eth",
      network: "mainnet",
      asset: "USDC",
      maker_quote_addr: MAKER_ETH.address,
      committedEthWei: "1",
    });
    assert.equal(rCommitted.covered, false);
    assert.equal(rCommitted.availableWei, "249999999999999999");
  }

  // 6. Non-EVM chain returns { covered: true } without invoking live.js
  {
    const { adapters, calls } = mk("0");
    assert.deepEqual(await adapters.checkAliceGas({ chain: "sol", network: "devnet", asset: "SOL" }), { covered: true });
    assert.deepEqual(await adapters.checkAliceGas({ chain: "btc", network: "testnet", asset: "BTC" }), { covered: true });
    assert.equal(calls.length, 0);
  }
});

test("H2: concurrent EVM sell-noid and buy-noid takes subtract committed gas and quote units; low gas emits INSUFFICIENT_CLAIM_GAS alert + coded error", async () => {
  const makerSk = N.generateSecretKey();
  const takerSk1 = N.generateSecretKey();
  const takerSk2 = N.generateSecretKey();

  // A. sell-noid: balance covers 1 swap (0.015 ETH) + headroom (0.02 ETH total), NOT 2 concurrent swaps (0.03 ETH)
  {
    const dir = makeTempDir();
    try {
      const q1 = makeQuoteItem({ quote_id: "eth-eth-sell-t0-h2gas0000001", side: "sell-noid" });
      const q2 = makeQuoteItem({ quote_id: "eth-eth-sell-t0-h2gas0000002", side: "sell-noid" });
      const alerts = [];
      const errors = [];
      const gasReqs = [];
      const cliCheck = createCliAdapters({
        live: true,
        ethRpc: "https://eth.example",
        execFn: async () => {
          const body = { address: MAKER_ETH.address, balanceWei: "20000000000000000", blockNumber: 100 };
          return { stdout: JSON.stringify(body), stderr: "", json: body };
        },
      });
      const exec = new MakerExecutor({
        live: true,
        stateDir: dir,
        nostrSecret: makerSk,
        now: () => BASE_NOW,
        powBits: 0,
        minTakePowBits: 16,
        wrapBackdateS: 0,
        addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
        limits: { ...DEFAULT_LIVE_LIMITS, maxConcurrentSwaps: 4 },
        readQuotes: () => makeQuoteSnapshot({ now: BASE_NOW, quotes: [q1, q2] }),
        relay: makeRelayMock(),
        adapters: makeLiveAdapters({
          checkAliceGas: async (req) => {
            gasReqs.push(req);
            return cliCheck.checkAliceGas(req);
          },
        }),
      });
      exec.on("alert", (a) => alerts.push(a));
      exec.on("error", (e) => errors.push(e));
      await exec.start(BASE_NOW);
      const pub = await exec.pollQuotes(BASE_NOW);
      assert.equal(pub.published.length, 2);

      const t1 = makeSignedTakeWrap({ takerSk: takerSk1, makerPub: exec.makerPub, orderD: pub.published[0].order_d, side: "sell-noid", now: BASE_NOW + 1 });
      const r1 = await exec.handleGiftwrap(t1.wrap, BASE_NOW + 1);
      assert.equal(r1.accepted, true);
      assert.equal(gasReqs[0].committedEthWei, "0");

      const t2 = makeSignedTakeWrap({ takerSk: takerSk2, makerPub: exec.makerPub, orderD: pub.published[1].order_d, side: "sell-noid", now: BASE_NOW + 2 });
      const r2 = await exec.handleGiftwrap(t2.wrap, BASE_NOW + 2);
      assert.equal(r2.declined, "busy", "second concurrent take must be declined once open swap commits 0.015 ETH gas");
      assert.equal(gasReqs[1].committedEthWei, "15000000000000000");
      assert.equal(exec.activeSwapCount(), 1);
      assert.equal(alerts.length, 1);
      assert.equal(alerts[0].code, "INSUFFICIENT_CLAIM_GAS");
      assert.equal(alerts[0].swap_id, t2.swapId);
      assert.equal(errors.length, 1);
      assert.equal(errors[0].code, "INSUFFICIENT_CLAIM_GAS");
      await exec.stop();
    } finally {
      rmrf(dir);
    }
  }

  // B. buy-noid: checkBobReady subtracts committed quote units AND committed EVM gas for open pre-counter-locked buy-noid swaps
  {
    const dir = makeTempDir();
    try {
      const q1 = makeQuoteItem({
        quote_id: "eth-eth-buy-t0-h2bob00000001",
        side: "buy-noid",
        quote_units: "1000000000000000", // 0.001 ETH
      });
      const q2 = makeQuoteItem({
        quote_id: "eth-eth-buy-t0-h2bob00000002",
        side: "buy-noid",
        quote_units: "1000000000000000", // 0.001 ETH
      });
      const bobReqs = [];
      // Balance = 0.02 ETH: covers 1 buy-noid (0.001 quote + 0.015 gas = 0.016 ETH) but NOT 2 (0.032 ETH)
      const cliCheck = createCliAdapters({
        live: true,
        ethRpc: "https://eth.example",
        execFn: async () => {
          const body = { address: MAKER_ETH.address, balanceWei: "20000000000000000", blockNumber: 100 };
          return { stdout: JSON.stringify(body), stderr: "", json: body };
        },
      });
      const exec = new MakerExecutor({
        live: true,
        stateDir: dir,
        nostrSecret: makerSk,
        now: () => BASE_NOW,
        powBits: 0,
        minTakePowBits: 16,
        wrapBackdateS: 0,
        addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
        limits: { ...DEFAULT_LIVE_LIMITS, maxConcurrentSwaps: 4 },
        readQuotes: () => makeQuoteSnapshot({ now: BASE_NOW, quotes: [q1, q2] }),
        relay: makeRelayMock(),
        adapters: makeLiveAdapters({
          checkBobReady: async (req) => {
            bobReqs.push(req);
            return cliCheck.checkBobReady(req);
          },
        }),
      });
      await exec.start(BASE_NOW);
      const pub = await exec.pollQuotes(BASE_NOW);
      assert.equal(pub.published.length, 2);

      const t1 = makeSignedTakeWrap({
        takerSk: takerSk1,
        makerPub: exec.makerPub,
        orderD: pub.published[0].order_d,
        side: "buy-noid",
        quoteUnits: "1000000000000000",
        now: BASE_NOW + 1,
      });
      const r1 = await exec.handleGiftwrap(t1.wrap, BASE_NOW + 1);
      assert.equal(r1.accepted, true);
      assert.equal(bobReqs[0].committedEthWei, "0");
      assert.equal(bobReqs[0].committedQuoteUnits, "0");

      const t2 = makeSignedTakeWrap({
        takerSk: takerSk2,
        makerPub: exec.makerPub,
        orderD: pub.published[1].order_d,
        side: "buy-noid",
        quoteUnits: "1000000000000000",
        now: BASE_NOW + 2,
      });
      const r2 = await exec.handleGiftwrap(t2.wrap, BASE_NOW + 2);
      assert.equal(r2.declined, "busy", "second concurrent buy-noid take must be declined after subtracting committed quote + gas");
      assert.equal(bobReqs[1].committedEthWei, "15000000000000000");
      assert.equal(bobReqs[1].committedQuoteUnits, "1000000000000000");
      assert.equal(exec.activeSwapCount(), 1);
      await exec.stop();
    } finally {
      rmrf(dir);
    }
  }

  // C. H2: post-joinBob checkBobReady subtracts OTHER open swaps' committed quote & gas, AND lockCounter sentTxHash stays committed until on-chain lock confirmation
  {
    const dir = makeTempDir();
    try {
      const clock = { t: BASE_NOW };
      const s1 = "11".repeat(32);
      const s2 = "22".repeat(32);
      const hl1 = "31".repeat(32);
      const hl2 = "32".repeat(32);
      seedNSwapState(dir, [
        { swap_id: s1, role: "bob", side: "buy-noid", chain: "eth", network: "sepolia", asset: "ETH", hashlock: hl1, locked_quote_units: "2000000000000000", counter_lock_recorded: false },
        { swap_id: s2, role: "bob", side: "buy-noid", chain: "eth", network: "sepolia", asset: "ETH", hashlock: hl2, locked_quote_units: "2000000000000000", counter_lock_recorded: false },
      ]);
      const cliCheck = createCliAdapters({
        live: true,
        ethRpc: "https://eth.example",
        ethKeyFile: "/tmp/dummy-eth.key",
        execFn: async () => {
          // Raw balance 0.025 ETH covers 1 swap (0.002 quote + 0.015 gas = 0.017 ETH) on its own,
          // but NOT after subtracting s1's committed 0.002 quote + 0.015 gas = 0.017 ETH!
          const body = { covered: true, balanceWei: "25000000000000000", requiredWei: "17000000000000000" };
          return { stdout: JSON.stringify(body), stderr: "", json: body };
        },
      });
      const postJoinReqs = [];
      let lockThrowsSent = true;
      let tickPhaseForS1 = "created";
      const exec = nExecutor(
        dir,
        {
          checkBobReady: async (req) => {
            postJoinReqs.push(req);
            return cliCheck.checkBobReady(req);
          },
          prepareLockApproval: async () => ({ approved_intent: "1", approved_terms: "00".repeat(32), approved_at: "2" }),
          lockCounter: async () => {
            if (lockThrowsSent) {
              const e = new Error("receipt wait timed out");
              e.sentTxHash = "0x" + "aa".repeat(32);
              throw e;
            }
            return { txHash: "0x" + "bb".repeat(32) };
          },
          tickSwap: async (sw) => {
            if (sw.swap_id === s1) {
              if (tickPhaseForS1 === "created") {
                return { phase: "created", phase_after: "created", action: { action: "lock_eth" }, intent: { status: "recorded" } };
              }
              return {
                phase: "lock_seen",
                phase_after: "lock_seen",
                action: { action: "wait" },
                intent: { status: "resolved", intent: { action: "lock_eth" } },
                eth: { lock: { amount: "2000000000000000" } },
              };
            }
            return { phase: "created", phase_after: "created", action: { action: "wait" }, intent: { status: "none" } };
          },
        },
        clock,
      );
      await exec.start(clock.t);

      // Post-joinBob checkBobReady for s2 sees s1's committed gas (0.015 ETH) + quote (0.002 ETH) and excludes s2 itself!
      const sw2 = exec.state.activeSwaps[s2];
      const facts = [];
      const fakeHv = {
        phase: "await_ready",
        snapshot: () => null,
        helperResult: () => ({ send: [], actions: [] }),
        fact: (k, v) => {
          facts.push([k, v]);
          return { send: [], actions: [] };
        },
      };
      await exec.driveHandover(sw2, fakeHv, { send: [], actions: [{ action: "join_bob", args: {} }] }, clock.t);
      assert.equal(postJoinReqs.length, 1);
      assert.equal(postJoinReqs[0].committedEthWei, "15000000000000000");
      assert.equal(postJoinReqs[0].committedQuoteUnits, "2000000000000000");
      assert.deepEqual(facts, [], "post-joinBob checkBobReady must NOT mark depositCovered when concurrent commitments exceed balance");

      // Now s1 sends lockCounter which throws with sentTxHash (tx in mempool, receipt not yet confirmed).
      // s1's locked_quote_units MUST remain counted in _committedBuyQuoteUnits until on-chain confirmation is observed!
      await exec.tickActiveSwaps(clock.t + 1);
      const sw1 = exec.state.activeSwaps[s1];
      assert.equal(sw1.counter_lock_recorded, true);
      assert.equal(sw1.counter_lock_txid, "0x" + "aa".repeat(32));
      assert.equal(sw1.funding_pending_reconciliation, true);
      assert.equal(
        exec._committedBuyQuoteUnits("eth", "ETH", { excludeSwapId: s2 }),
        2000000000000000n,
        "mempool-unconfirmed sentTxHash lock MUST stay counted in _committedBuyQuoteUnits",
      );

      // Once tickSwap observes on-chain lock confirmation, _committedBuyQuoteUnits releases s1's quote units.
      tickPhaseForS1 = "lock_seen";
      await exec.tickActiveSwaps(clock.t + 2);
      assert.equal(exec.state.activeSwaps[s1].funding_pending_reconciliation, false);
      assert.equal(exec._committedBuyQuoteUnits("eth", "ETH", { excludeSwapId: s2 }), 0n);
      await exec.stop();
    } finally {
      rmrf(dir);
    }
  }
});

test("M3: mmVaultSync real VaultStatusReport confirmed_fund_htlc attribution and no premature 1-conf tombstones on tickSwap", async () => {
  // 1. Real Rust VaultStatusReport fields (reconciled_action, confirmed_txid, confirmed_payout_recipient, confirmed_payout_micronoid)
  //    accurately attribute among multiple active swaps on the same vault and avoid double-subtracting vault budget.
  {
    const dir = makeTempDir();
    try {
      const clock = { t: BASE_NOW };
      const sid1 = "a3".repeat(32);
      const sid2 = "a4".repeat(32);
      const hl1 = "b3".repeat(32);
      const hl2 = "b4".repeat(32);
      const root1 = "11".repeat(32);
      const root2 = "22".repeat(32);
      const confirmedTx = "c3".repeat(32);
      seedNSwapState(dir, [
        {
          swap_id: sid1,
          role: "alice",
          side: "sell-noid",
          phase: "created",
          hashlock: hl1,
          contract_root: root1,
          fill_noid_micro: "5000000",
          funding_attempt_kind: "fund_htlc",
          funding_attempt_at: clock.t - 600,
          funding_intent_recorded: false,
          funded_txid: null,
          funding_pending_reconciliation: true,
        },
        {
          swap_id: sid2,
          role: "alice",
          side: "sell-noid",
          phase: "created",
          hashlock: hl2,
          contract_root: root2,
          fill_noid_micro: "5000000",
          funding_attempt_kind: "fund_htlc",
          funding_attempt_at: clock.t - 500,
          funding_intent_recorded: false,
          funded_txid: null,
          funding_pending_reconciliation: true,
        },
      ]);
      // Vault already deducted sid1 (5_000_000), leaving 11_000_000 remaining (enough for sid2's 5_000_000 + a new 5_000_000 take + 50_000 fee).
      const vaultStatusAfterConfirm = fullVaultStatus({
        remaining_budget_micronoid: 11_000_000,
        balance_micronoid: 11_000_000,
        max_sell_payout_micronoid: 11_000_000,
        busy_pending_tx: false,
        reconciled_action: "confirmed_fund_htlc",
        confirmed_txid: confirmedTx,
        confirmed_payout_recipient: root1,
        confirmed_payout_micronoid: 5_000_000,
      });
      const reconciledEvents = [];
      const exec = nExecutor(
        dir,
        {
          mmVaultSync: async () => vaultStatusAfterConfirm,
          mmVaultStatus: async () => vaultStatusAfterConfirm,
        },
        clock,
      );
      exec.on("funding-reconciled", (e) => reconciledEvents.push(e));
      await exec.start(clock.t);

      const sw1 = exec.state.activeSwaps[sid1];
      const sw2 = exec.state.activeSwaps[sid2];
      assert.equal(sw1.funded_txid, confirmedTx);
      assert.equal(sw1.funding_attempt_kind, null);
      assert.equal(sw1.funding_intent_recorded, true);
      assert.equal(sw1.funding_pending_reconciliation, false);
      assert.equal(exec.state.fundedSwapIds[sid1].txid, confirmedTx);
      assert.equal(exec.state.fundedHashlocks[hl1].txid, confirmedTx);
      assert.equal(exec.state.outflowLedger.entries.filter((e) => e.swap_id === sid1).length, 1);
      assert.equal(reconciledEvents.length, 1);
      assert.equal(reconciledEvents[0].swap_id, sid1);

      // sid2 MUST NOT be touched!
      assert.equal(sw2.funded_txid, null);
      assert.equal(exec.state.fundedSwapIds[sid2], undefined);

      // Must NOT subtract already-confirmed sid1 a second time (only sid2's 5_000_000 is reserved -> 11_000_000 >= 5_000_000 + 5_000_000 + 50_000).
      const fit = await exec._vaultCoversTake(5_000_000n);
      assert.deepEqual(fit, { ok: true });
      await exec.stop();
    } finally {
      rmrf(dir);
    }
  }

  // 2. tickSwap proving 18-block finality (real AlicePhase "funding_final" / instance_final: true) reconciles cleanly,
  //    preferring real 64-hex txid when present and falling back to "confirmed-via-chain" only once finality is proven.
  {
    const dir = makeTempDir();
    try {
      const clock = { t: BASE_NOW };
      const sid = "d3".repeat(32);
      const hl = "e3".repeat(32);
      seedNSwapState(dir, [
        {
          swap_id: sid,
          role: "alice",
          side: "sell-noid",
          phase: "created",
          hashlock: hl,
          fill_noid_micro: "5000000",
          funding_attempt_kind: "fund_htlc",
          funding_attempt_at: clock.t - 600,
          funding_intent_recorded: false,
          funded_txid: null,
          funding_pending_reconciliation: true,
        },
      ]);
      const vaultStatus = fullVaultStatus({
        remaining_budget_micronoid: 6_000_000,
        balance_micronoid: 6_000_000,
        max_sell_payout_micronoid: 6_000_000,
        busy_pending_tx: false,
      });
      const exec = nExecutor(
        dir,
        {
          mmVaultSync: async () => vaultStatus,
          mmVaultStatus: async () => vaultStatus,
          fundHtlc: async () => ({ ok: true, status: "no_pending_tx", pending: false }),
          tickSwap: async () => ({
            action: { action: "wait" },
            intent: { status: "none" },
            phase_after: "funding_final",
            noid: { instance: { slot_index: 1, amount_micronoid: 5_000_000 }, instance_final: true },
          }),
        },
        clock,
      );
      await exec.start(clock.t);
      await exec.tickActiveSwaps(clock.t + 1);
      const sw = exec.state.activeSwaps[sid];
      assert.equal(sw.funded_txid, "confirmed-via-chain");
      assert.equal(sw.funding_attempt_kind, null);
      assert.equal(sw.funding_intent_recorded, true);
      assert.equal(sw.funding_pending_reconciliation, false);
      assert.equal(exec.state.fundedSwapIds[sid].txid, "confirmed-via-chain");
      assert.equal(exec.state.fundedHashlocks[hl].txid, "confirmed-via-chain");
      assert.deepEqual(await exec._vaultCoversTake(5_000_000n), { ok: true });
      await exec.stop();
    } finally {
      rmrf(dir);
    }
  }

  // 3. CRITICAL M3 regression: 0/1-conf "funded" tick (instance != null, instance_final: false) MUST NOT burn a synthetic
  //    "confirmed-via-chain" tombstone, so a subsequent pre-finality reorg + cleared_expired_pending_tx cleans up and retries!
  {
    const dir = makeTempDir();
    try {
      const clock = { t: BASE_NOW };
      const sid = "d4".repeat(32);
      const hl = "e4".repeat(32);
      const realTx = "f4".repeat(32);
      seedNSwapState(dir, [
        {
          swap_id: sid,
          role: "alice",
          side: "sell-noid",
          phase: "created",
          hashlock: hl,
          fill_noid_micro: "5000000",
          funding_attempt_kind: "fund_htlc",
          funding_attempt_at: clock.t - 60,
          funding_intent_recorded: false,
          funded_txid: null,
          funding_pending_reconciliation: true,
        },
      ]);
      let phaseAfter = "funded";
      let syncResp = fullVaultStatus({ busy_pending_tx: true });
      const exec = nExecutor(
        dir,
        {
          mmVaultSync: async () => syncResp,
          mmVaultStatus: async () => syncResp,
          fundHtlc: async ({ retryPending }) => {
            if (retryPending) return { ok: true, status: "awaiting_finality", txid: realTx, payout_micronoid: 5_000_000 };
            return { ok: true, status: "submitted", txid: realTx, submit: { verdict: "sent" } };
          },
          tickSwap: async () => ({
            action: { action: "wait" },
            intent: { status: "none" },
            phase_after: phaseAfter,
            noid: phaseAfter === "funded" ? { instance: { slot_index: 1, amount_micronoid: 5_000_000 }, instance_final: false } : {},
          }),
        },
        clock,
      );
      await exec.start(clock.t);

      // Tick 1: 0/1-conf "funded" with instance != null, before realTx adopted (simulate no_pending_tx first on unfunded swap)
      const sidUnadopted = "d5".repeat(32);
      const hlUnadopted = "e5".repeat(32);
      exec.state.activeSwaps[sidUnadopted] = {
        ...exec.state.activeSwaps[sid],
        swap_id: sidUnadopted,
        hashlock: hlUnadopted,
        funded_txid: null,
        funding_intent_recorded: false,
        funding_attempt_kind: "fund_htlc",
        funding_pending_reconciliation: true,
        pre_restart: false,
      };
      // Call _bookResolvedFunding directly on a 0/1-conf "funded" tick for sidUnadopted: MUST NOT write "confirmed-via-chain"!
      exec._bookResolvedFunding(
        exec.state.activeSwaps[sidUnadopted],
        null,
        {
          action: { action: "wait" },
          intent: { status: "none" },
          phase_after: "funded",
          noid: { instance: { slot_index: 1, amount_micronoid: 5_000_000 }, instance_final: false },
        },
        clock.t + 1,
      );
      assert.equal(exec.state.activeSwaps[sidUnadopted].funded_txid, null, "0/1-conf funded tick must NOT burn synthetic confirmed-via-chain tombstone");
      assert.equal(exec.state.fundedSwapIds[sidUnadopted], undefined);
      assert.equal(exec.state.fundedHashlocks[hlUnadopted], undefined);
      delete exec.state.activeSwaps[sidUnadopted];

      // Tick 2: sid adopts real 64-hex txid via retryPending, then gets 0/1-conf "funded" tick -> real 64-hex txid MUST be preserved (never overwritten)
      await exec.tickActiveSwaps(clock.t + 2);
      assert.equal(exec.state.activeSwaps[sid].funded_txid, realTx);
      assert.equal(exec.state.fundedSwapIds[sid].txid, realTx);

      // Pre-finality reorg: swap returns to phase "created", then mmVaultSync reports cleared_expired_pending_tx for realTx
      phaseAfter = "created";
      await exec.tickActiveSwaps(clock.t + 3);
      assert.equal(exec.state.activeSwaps[sid].phase, "created");

      syncResp = fullVaultStatus({
        busy_pending_tx: false,
        reconciled_action: "cleared_expired_pending_tx",
        cleared_pending_kind: "fund_htlc",
        cleared_pending_txid: realTx,
      });
      const released = exec._reconcileExpiredFundingFromSync(exec.vaultPath, syncResp, clock.t + 4);
      assert.deepEqual(released, [sid], "pre-finality reorg expiry MUST release real 64-hex tombstone and allow retry");
      assert.equal(exec.state.activeSwaps[sid].funded_txid, null);
      assert.equal(exec.state.fundedSwapIds[sid], undefined);
      assert.equal(exec.state.fundedHashlocks[hl], undefined);
      assert.equal(exec.state.activeSwaps[sid].funding_expired_retries, 1);
      await exec.stop();
    } finally {
      rmrf(dir);
    }
  }
});

test("M4: dropped wraps call relay.forget(ev.id), set _wrapDropsInWindow, and cycle _wrapSub once window resets", async () => {
  const dir = makeTempDir();
  try {
    let clock = BASE_NOW;
    const makerSk = N.generateSecretKey();
    const { EventEmitter } = require("node:events");
    const relay = new EventEmitter();
    relay.forgotten = [];
    relay.subs = [];
    relay.forget = (id) => relay.forgotten.push(id);
    relay.subscribe = (filters) => {
      const sub = { filters, closed: false, close() { this.closed = true; } };
      relay.subs.push(sub);
      return sub;
    };
    relay.publish = async () => ({ accepted: 1 });

    const exec = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => clock,
      powBits: 0,
      maxWrapsPerMinute: 2,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: DEFAULT_LIVE_LIMITS,
      relay,
      adapters: makeLiveAdapters(),
    });
    await exec.start(clock);
    assert.equal(relay.subs.length, 1);

    // Emit 3 wraps within the same minute -> 3rd exceeds maxWrapsPerMinute=2 and must be forgotten.
    const mkBadWrap = (n) => ({ id: String(n).padStart(64, "0"), kind: N.KINDS.WRAP, content: "x", tags: [] });
    relay.emit("event", mkBadWrap(1));
    relay.emit("event", mkBadWrap(2));
    relay.emit("event", mkBadWrap(3));
    assert.deepEqual(relay.forgotten, [mkBadWrap(3).id]);
    assert.equal(exec._wrapDropsInWindow, true);
    assert.equal(relay.subs[0].closed, false);

    // Still inside the 60s window -> tick does not cycle yet.
    clock += 30;
    await exec.tickActiveSwaps(clock);
    assert.equal(relay.subs.length, 1);
    assert.equal(exec._wrapDropsInWindow, true);

    // Window rolls over (+60s) -> tick cycles _wrapSub and clears _wrapDropsInWindow.
    clock += 31;
    await exec.tickActiveSwaps(clock);
    assert.equal(relay.subs[0].closed, true);
    assert.equal(relay.subs.length, 2);
    assert.equal(exec._wrapDropsInWindow, false);
    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("M5: record_handover_check exempts transient read errors and stale finalized block timestamp from breaker", async () => {
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    const sid = "f5".repeat(32);
    const hl = "a5".repeat(32);
    seedNSwapState(dir, [{ swap_id: sid, role: "alice", side: "sell-noid", phase: "created", hashlock: hl }]);
    const transientMsgs = [
      "transport failed: connection reset by peer",
      "stale Base finalized block timestamp: lag 900s",
      "vault is in use by another swap-cli command",
    ];
    let idx = 0;
    const exec = nExecutor(
      dir,
      {
        fundHtlc: async ({ retryPending }) => {
          if (retryPending) throw new Error("RPC timed out");
          throw new Error(transientMsgs[idx++]);
        },
      },
      clock,
    );
    await exec.start(clock.t);
    const sw = exec.state.activeSwaps[sid];
    const fakeHv = { phase: "checked", snapshot: () => null };

    for (let i = 0; i < transientMsgs.length; i++) {
      await exec.driveHandover(sw, fakeHv, { send: [], actions: [{ action: "record_handover_check", args: {} }] }, clock.t + i);
      assert.equal(exec.state.halted, false, `must not halt on transient error #${i + 1}`);
      assert.equal(exec.state.consecutiveSettlementErrors, 0, `must not feed breaker on transient error #${i + 1}`);
      assert.equal(exec.degraded && exec.degraded.subsystem, "handover_check");
    }
    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("M5: outer swap catch in _tickActiveSwapsCycleUnlocked exempts transient RPC/lock errors from breaker and recovers cleanly", async () => {
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    const sid = "f6".repeat(32);
    const hl = "a6".repeat(32);
    seedNSwapState(dir, [{ swap_id: sid, role: "alice", side: "sell-noid", phase: "lock_final", hashlock: hl }]);
    const transientErrs = [
      "transport failed: connection reset by peer at https://rpc.priv/key reading /Users/cash/Library/Application Support/No1d Swap/vault.json",
      "vault is in use by another swap-cli command",
      "stale Arbitrum finalized block timestamp: lag 800s",
      "HTTP 503 service temporarily unavailable",
    ];
    let idx = 0;
    const exec = nExecutor(
      dir,
      {
        tickSwap: async () => ({
          phase: "lock_final",
          phase_after: "lock_final",
          action: { action: "reveal_eth" },
          intent: { status: "recorded" },
        }),
        revealCounter: async () => {
          if (idx < transientErrs.length) {
            throw new Error(transientErrs[idx++]);
          }
          return { txHash: "0x" + "77".repeat(32) };
        },
      },
      clock,
    );
    await exec.start(clock.t);

    for (let i = 0; i < transientErrs.length; i++) {
      const r = await exec.tickActiveSwaps(clock.t + i);
      assert.equal(r.ok, true, `transient outer catch #${i + 1} must not count as cycleError`);
      assert.equal(exec.state.halted, false, `must not halt on transient outer catch #${i + 1}`);
      assert.equal(exec.state.consecutiveSettlementErrors, 0);
      assert.equal(exec.degraded && exec.degraded.subsystem, "swap_tick");
      if (i === 0) {
        assert.doesNotMatch(r.results[0].error, /rpc\.priv|Application Support|No1d Swap|vault\.json/);
      }
    }

    // Next clean tick clears degraded ("swap_tick")
    const clean = await exec.tickActiveSwaps(clock.t + 10);
    assert.equal(clean.ok, true);
    assert.equal(exec.degraded, null);
    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("M6: stop() drains in-flight handleGiftwrap before zeroing _secretBuf, and bounds wedged promises with safety timeout", async () => {
  // 1. In-flight handleGiftwrap completes and uses _secretBuf cleanly before stop() zeroes it
  {
    const dir = makeTempDir();
    try {
      const makerSk = N.generateSecretKey();
      const takerSk = N.generateSecretKey();
      const sellQ = makeQuoteItem({ quote_id: "eth-eth-sell-t0-m6drain00001", side: "sell-noid" });
      let releaseGasCheck;
      const gasCheckStarted = new Promise((r) => {
        // resolved inside adapter
        releaseGasCheck = r;
      });
      let finishGasCheck;
      const gasGate = new Promise((r) => {
        finishGasCheck = r;
      });
      const relay = makeRelayMock();
      const exec = new MakerExecutor({
        live: true,
        stateDir: dir,
        nostrSecret: makerSk,
        now: () => BASE_NOW,
        powBits: 0,
        minTakePowBits: 16,
        wrapBackdateS: 0,
        addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
        limits: DEFAULT_LIVE_LIMITS,
        readQuotes: () => makeQuoteSnapshot({ now: BASE_NOW, quotes: [sellQ] }),
        relay,
        adapters: makeLiveAdapters({
          checkAliceGas: async () => {
            releaseGasCheck();
            await gasGate;
            return { covered: true };
          },
        }),
      });
      await exec.start(BASE_NOW);
      const pub = await exec.pollQuotes(BASE_NOW);
      const { wrap } = makeSignedTakeWrap({
        takerSk,
        makerPub: exec.makerPub,
        orderD: pub.published[0].order_d,
        side: "sell-noid",
        now: BASE_NOW + 1,
      });

      const wrapPromise = exec.handleGiftwrap(wrap, BASE_NOW + 1);
      await gasCheckStarted;

      // Initiate stop() while handleGiftwrap is paused inside checkAliceGas!
      let stopResolved = false;
      const stopPromise = exec.stop().then(() => {
        stopResolved = true;
      });
      // Give event loop a turn: stop() must NOT have zeroed _secretBuf yet while wrap is in flight.
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(stopResolved, false, "stop() must wait for in-flight handleGiftwrap");
      assert.ok(exec._secretBuf && exec._secretBuf.some((b) => b !== 0), "_secretBuf must stay intact while in-flight wrap drains");

      // New handleGiftwrap calls while stopping are refused cleanly.
      const rejected = await exec.handleGiftwrap(wrap, BASE_NOW + 2);
      assert.equal(rejected.ok, false);
      assert.equal(rejected.code, "STOPPING");

      // Release in-flight wrap: it finishes sending accept wrap using intact _secretBuf, then stop() zeroes _secretBuf.
      finishGasCheck();
      const wrapRes = await wrapPromise;
      assert.equal(wrapRes.accepted, true);
      await stopPromise;
      assert.equal(stopResolved, true);
      assert.equal(exec._secretBuf, null);
      assert.equal(exec.started, false);
    } finally {
      rmrf(dir);
    }
  }

  // 2. Wedged promise does not hang stop() past stopDrainTimeoutMs
  {
    const dir = makeTempDir();
    try {
      const makerSk = N.generateSecretKey();
      const exec = new MakerExecutor({
        live: true,
        stateDir: dir,
        nostrSecret: makerSk,
        now: () => BASE_NOW,
        stopDrainTimeoutMs: 50,
        addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
        limits: DEFAULT_LIVE_LIMITS,
        relay: makeRelayMock(),
        adapters: makeLiveAdapters(),
      });
      await exec.start(BASE_NOW);
      exec._inFlightWrapPromises.add(new Promise(() => {})); // never settles
      const t0 = Date.now();
      await exec.stop();
      assert.ok(Date.now() - t0 < 2000, "stop() must not hang on a wedged promise");
      assert.equal(exec.started, false);
      assert.equal(exec._secretBuf, null);
    } finally {
      rmrf(dir);
    }
  }

  // 3. M6 regression: stop({ withdrawQuotes: true }) with a WEDGED _cycleTail MUST NOT deadlock,
  //    must bound shutdown withdrawal, zero _secretBuf, and release _lock so a new instance can start!
  {
    const dir = makeTempDir();
    try {
      const makerSk = N.generateSecretKey();
      const sellQ = makeQuoteItem({ quote_id: "eth-eth-sell-t0-m6wedge00001", side: "sell-noid" });
      const relay = makeRelayMock();
      const exec = new MakerExecutor({
        live: true,
        stateDir: dir,
        nostrSecret: makerSk,
        now: () => BASE_NOW,
        powBits: 0,
        stopDrainTimeoutMs: 60,
        addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
        limits: DEFAULT_LIVE_LIMITS,
        readQuotes: () => makeQuoteSnapshot({ now: BASE_NOW, quotes: [sellQ] }),
        relay,
        adapters: makeLiveAdapters(),
      });
      await exec.start(BASE_NOW);
      const pub = await exec.pollQuotes(BASE_NOW);
      assert.equal(pub.published.length, 1);

      const secretRef = exec._secretBuf;
      assert.ok(secretRef && secretRef.some((b) => b !== 0));

      // Wedge _cycleTail permanently (never settles!)
      exec._withCycleLock(() => new Promise(() => {}));

      const t0 = Date.now();
      await exec.stop({ withdrawQuotes: true });
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 2000, `stop({ withdrawQuotes: true }) must not deadlock on wedged _cycleTail (took ${elapsed}ms)`);
      assert.equal(exec.started, false);
      assert.equal(exec._secretBuf, null);
      assert.ok(secretRef.every((b) => b === 0), "_secretBuf bytes MUST be zeroed in finally");
      assert.equal(exec._lock, null, "_lock MUST be released in finally");
      assert.equal(exec.state.quoteMap[sellQ.quote_id].status, "closed", "best-effort direct withdrawal closed open quote");

      // Prove lockfile was genuinely released: a fresh MakerExecutor starts on the same stateDir cleanly.
      const exec2 = new MakerExecutor({
        live: true,
        stateDir: dir,
        nostrSecret: makerSk,
        now: () => BASE_NOW + 10,
        powBits: 0,
        addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
        limits: DEFAULT_LIVE_LIMITS,
        relay: makeRelayMock(),
        adapters: makeLiveAdapters(),
      });
      await exec2.start(BASE_NOW + 10);
      await exec2.stop();
    } finally {
      rmrf(dir);
    }
  }

  // 4. M6: _releaseReservationBestEffort promises tracked in _pendingReleases are drained during stop()
  {
    const dir = makeTempDir();
    try {
      const makerSk = N.generateSecretKey();
      let releaseFinished = false;
      let finishRelease;
      const releaseGate = new Promise((r) => {
        finishRelease = r;
      });
      const exec = new MakerExecutor({
        live: true,
        stateDir: dir,
        nostrSecret: makerSk,
        now: () => BASE_NOW,
        requireReservation: true,
        stopDrainTimeoutMs: 500,
        addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
        limits: DEFAULT_LIVE_LIMITS,
        relay: makeRelayMock(),
        adapters: makeLiveAdapters({
          ledgerStatus: async () => ({ ok: true, ledger: null, reservations: [] }),
          releaseSwap: async () => {
            await releaseGate;
            releaseFinished = true;
            return { ok: true, ledger: {} };
          },
        }),
      });
      await exec.start(BASE_NOW);
      exec._releaseReservationBestEffort({ swap_id: "aa".repeat(32) }, "settled");
      assert.equal(exec._pendingReleases.size, 1);
      let stopDone = false;
      const stopP = exec.stop().then(() => {
        stopDone = true;
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(stopDone, false, "stop() must drain _pendingReleases");
      finishRelease();
      await stopP;
      assert.equal(releaseFinished, true);
      assert.equal(exec._pendingReleases.size, 0);
    } finally {
      rmrf(dir);
    }
  }
});

test("M8: _flagOperatorAttention, haltReasons, and hardened PATH_REDACT_RE scrub URLs, forward-slash Windows paths, UNC paths, and spaced paths", async () => {
  const dir = makeTempDir();
  try {
    const clock = { t: BASE_NOW };
    const sid = "88".repeat(32);
    seedNSwapState(dir, [{ swap_id: sid, role: "alice", side: "sell-noid", phase: "funded", hashlock: "99".repeat(32) }]);
    const alerts = [];
    const errors = [];
    const exec = nExecutor(dir, {}, clock);
    exec.on("alert", (a) => alerts.push(a));
    exec.on("error", (e) => errors.push(e));
    await exec.start(clock.t);

    const sw = exec.state.activeSwaps[sid];
    const dirty =
      "failed at https://secret-rpc.example/v2/APIKEY and wss://relay.priv/tok reading /Users/cash/Library/Application Support/No1d Swap/vault.json /home/op/k /tmp/x /var/run/s C:\\Program Files (x86)\\No1d Swap\\bin\\swap-cli.exe C:/Users/op/AppData/key.txt and \\\\fileserver\\share\\No1d Swap\\secret.json";
    exec._flagOperatorAttention(sw, "COLD_RECOVERY_REQUIRED", dirty, clock.t, { park: true });

    const sensitive = /secret-rpc\.example|APIKEY|relay\.priv|\/Users\/cash|Application Support|No1d Swap|\/home\/op|\/tmp\/x|\/var\/run|Program Files|C:\\Users|C:\/Users|fileserver|secret\.json/;
    assert.doesNotMatch(sw.operator_attention_reason, sensitive);
    assert.match(sw.operator_attention_reason, /https:\/\/<redacted>/);
    assert.match(sw.operator_attention_reason, /wss:\/\/<redacted>/);
    assert.match(sw.operator_attention_reason, /<path>/);

    const list = exec.operatorAttentionSwaps();
    assert.equal(list.length, 1);
    assert.doesNotMatch(list[0].reason, sensitive);

    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].code, "COLD_RECOVERY_REQUIRED");
    assert.doesNotMatch(alerts[0].message, sensitive);
    assert.doesNotMatch(alerts[0].reason, sensitive);

    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, "COLD_RECOVERY_REQUIRED");
    assert.doesNotMatch(errors[0].message, sensitive);

    // M8: haltReasons must ALSO be scrubbed of URLs and all OS paths (including spaced/forward-slash/UNC)
    await exec.halt("HALT_TEST", clock.t, [
      "rpc https://priv.node/token failed opening /Users/cash/Library/Application Support/No1d Swap/maker/mm-vault.json and \\\\nas\\vaults\\No1d Swap\\k.json",
    ]);
    const st = exec.status();
    assert.equal(st.halted, true);
    assert.ok(st.haltReasons.length >= 2);
    for (const r of st.haltReasons) {
      assert.doesNotMatch(r, /priv\.node|\/Users\/cash|Application Support|No1d Swap|nas\\vaults/);
    }
    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("L4: pollQuotes while halted ALWAYS returns halted=true and never waiting=true with halted=false", async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    let clock = BASE_NOW;
    let snap = makeQuoteSnapshot({ now: BASE_NOW, quotes: [makeQuoteItem({ quote_id: "eth-eth-sell-t0-l4halt000001" })] });
    const exec = new MakerExecutor({
      live: true,
      stateDir: dir,
      nostrSecret: makerSk,
      now: () => clock,
      powBits: 0,
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
      limits: DEFAULT_LIVE_LIMITS,
      readQuotes: () => snap,
      relay: makeRelayMock(),
      adapters: makeLiveAdapters(),
    });
    await exec.start(clock);
    await exec.halt("MANUAL_TEST_HALT", clock);
    assert.equal(exec.state.halted, true);

    // 1. Stale snapshot while already halted -> must return halted: true (never waiting: true, halted: false)
    clock += 300;
    const stalePoll = await exec.pollQuotes(clock);
    assert.equal(stalePoll.ok, false);
    assert.equal(stalePoll.halted, true);
    assert.notEqual(stalePoll.waiting, true);
    assert.equal(exec.waiting, null);

    // 2. Paused producer snapshot while already halted -> must return halted: true (never waiting: true, halted: false)
    snap = makeQuoteSnapshot({ now: clock, halted: true, halt_reasons: ["price feed stale"], quotes: [] });
    const pausedPoll = await exec.pollQuotes(clock);
    assert.equal(pausedPoll.ok, false);
    assert.equal(pausedPoll.halted, true);
    assert.notEqual(pausedPoll.waiting, true);
    assert.equal(exec.waiting, null);

    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

test("Final RC Sign-Off: M8 execFileRaw timeout+redactPaths & pollQuotes withdraw-error, H2 phases+ethGasPriceGwei, M3 no txid:null tombstone, M5 cleanTickedCount, H4 requiredTotalWei", async () => {
  const ME = require("../lib/maker-executor");
  // 1. M8 execFileRaw: timeout with non-empty stderr still includes "subprocess timed out" (recognized as transient) & redacts paths+URLs in message and stderr
  {
    const script =
      "process.stderr.write('reading /Users/cash/Library/Application Support/No1d Swap/vault.json via https://u:p@secret.rpc.example/k\\n'); setTimeout(() => {}, 5000);";
    await assert.rejects(
      () => ME.execFileRaw(process.execPath, ["-e", script], { timeoutMs: 120 }),
      (err) => {
        assert.match(err.message, /subprocess timed out/i, "timeout with non-empty stderr must include 'subprocess timed out'");
        assert.equal(ME.isTransientReadError(err), true, "timed out subprocess must be recognized by isTransientReadError");
        assert.doesNotMatch(err.message, /\/Users\/cash|Application Support|No1d Swap|secret\.rpc\.example/);
        assert.doesNotMatch(err.stderr, /\/Users\/cash|Application Support|No1d Swap|secret\.rpc\.example/);
        assert.match(err.message, /<path>/);
        assert.match(err.stderr, /<path>/);
        assert.match(err.stderr, /https:\/\/<redacted>/);
        return true;
      },
    );
  }

  // 2. M8 pollQuotes: "withdraw-error" emits scrub URLs and OS paths
  {
    const dir = makeTempDir();
    try {
      const makerSk = N.generateSecretKey();
      const q1 = makeQuoteItem({ quote_id: "eth-eth-sell-t0-m8werr000001", side: "sell-noid" });
      let snap = makeQuoteSnapshot({ now: BASE_NOW, quotes: [q1] });
      let failWithdraw = false;
      const relay = makeRelayMock();
      const origPublish = relay.publish.bind(relay);
      relay.publish = async (ev) => {
        if (failWithdraw) {
          throw new Error("relay wss://user:pw@relay.priv.example/tok failed at /Users/cash/Library/Application Support/No1d Swap/q.json");
        }
        return origPublish(ev);
      };
      const withdrawErrors = [];
      const exec = new MakerExecutor({
        live: true,
        stateDir: dir,
        nostrSecret: makerSk,
        now: () => BASE_NOW,
        powBits: 0,
        addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
        limits: DEFAULT_LIVE_LIMITS,
        readQuotes: () => snap,
        relay,
        adapters: makeLiveAdapters(),
      });
      exec.on("withdraw-error", (ev) => withdrawErrors.push(ev));
      await exec.start(BASE_NOW);
      await exec.pollQuotes(BASE_NOW);
      failWithdraw = true;
      // (a) explicit withdraw_quote_ids path (L4570)
      snap = makeQuoteSnapshot({ now: BASE_NOW + 1, quotes: [q1], withdraw_quote_ids: [q1.quote_id] });
      await exec.pollQuotes(BASE_NOW + 1);
      assert.equal(withdrawErrors.length, 1, "explicit withdraw_quote_ids emits scrubbed withdraw-error");
      // (b) recoveryPending path (L4597)
      exec.recoveryPending = true;
      snap = makeQuoteSnapshot({ now: BASE_NOW + 2, quotes: [], withdraw_quote_ids: [] });
      await exec.pollQuotes(BASE_NOW + 2);
      assert.equal(withdrawErrors.length, 2, "recoveryPending emits scrubbed withdraw-error");
      // (c) superseded/expired path (L4626)
      exec.recoveryPending = false;
      snap = makeQuoteSnapshot({ now: BASE_NOW + 3, quotes: [], withdraw_quote_ids: [] });
      await exec.pollQuotes(BASE_NOW + 3);
      assert.equal(withdrawErrors.length, 3, "superseded/expired emits scrubbed withdraw-error");
      for (const we of withdrawErrors) {
        assert.doesNotMatch(we.reason, /relay\.priv\.example|user:pw|\/Users\/cash|Application Support|No1d Swap|q\.json/);
        assert.match(we.reason, /wss:\/\/<redacted>/);
        assert.match(we.reason, /<path>/);
      }
      await exec.stop();
    } finally {
      rmrf(dir);
    }
  }

  // 3. H2: ethGasPriceGwei-only config feeds checkAliceGas & checkBobReady; POST_LOCK_BOB_PHASES includes locked/claim_included/refund_mined; POST_FUND_NOID_PHASES includes lost
  {
    const adapters = ME.createCliAdapters({
      swapCliBin: "/bin/swap-cli",
      ethRpc: "https://rpc.sepolia.example",
      ethGasPriceGwei: "10",
      execFn: async () => ({
        stdout: JSON.stringify({ balanceWei: "100000000000000000", tokenBalance: "1000000000" }),
        stderr: "",
        json: { balanceWei: "100000000000000000", tokenBalance: "1000000000" },
      }),
    });
    // 10 gwei * 1.0M * 3 = 0.03 ETH (NOT fallback 0.015 ETH!)
    const aliceGas = await adapters.checkAliceGas({ chain: "eth", network: "sepolia", asset: "ETH", maker_quote_addr: MAKER_ETH.address });
    assert.equal(aliceGas.requiredWei, "30000000000000000", "checkAliceGas must use ethGasPriceGwei when ethMaxFeeGwei is unset");
    const bobReady = await adapters.checkBobReady({
      chain: "eth",
      network: "sepolia",
      asset: "ETH",
      locked_quote_units: "10000000000000000",
      maker_quote_addr: MAKER_ETH.address,
    });
    assert.equal(bobReady.requiredGasWei, "30000000000000000", "checkBobReady must use ethGasPriceGwei when ethMaxFeeGwei is unset");
  }
  {
    const dir = makeTempDir();
    try {
      const clock = { t: BASE_NOW };
      const bobSid = "b1".repeat(32);
      const aliceSid = "a1".repeat(32);
      seedNSwapState(dir, [
        { swap_id: bobSid, role: "bob", side: "buy-noid", phase: "funding_final", hashlock: "b2".repeat(32), funding_pending_reconciliation: true },
        { swap_id: aliceSid, role: "alice", side: "sell-noid", phase: "created", hashlock: "a2".repeat(32), funded_txid: null },
      ]);
      const exec = nExecutor(dir, {}, clock);
      await exec.start(clock.t);
      // Real BobPhase::Locked clears funding_pending_reconciliation even without tickRes.eth.lock
      exec._bookResolvedFunding(exec.state.activeSwaps[bobSid], null, { phase_after: "locked" }, clock.t + 1);
      assert.equal(exec.state.activeSwaps[bobSid].funding_pending_reconciliation, false, "BobPhase::Locked must clear funding_pending_reconciliation");
      // Also verify claim_included and refund_mined
      for (const ph of ["claim_included", "refund_mined"]) {
        exec.state.activeSwaps[bobSid].funding_pending_reconciliation = true;
        exec._bookResolvedFunding(exec.state.activeSwaps[bobSid], null, { phase_after: ph }, clock.t + 2);
        assert.equal(exec.state.activeSwaps[bobSid].funding_pending_reconciliation, false, `BobPhase ${ph} must clear funding_pending_reconciliation`);
      }
      // AlicePhase::Lost proves NOID was funded past finality
      exec._bookResolvedFunding(exec.state.activeSwaps[aliceSid], null, { phase_after: "lost" }, clock.t + 3);
      assert.equal(exec.state.activeSwaps[aliceSid].funded_txid, "confirmed-via-chain", "AlicePhase::Lost must be in POST_FUND_NOID_PHASES");
      await exec.stop();
    } finally {
      rmrf(dir);
    }
  }

  // 4. M3: intentResolved && !noidFinalProven && !resolvedHexTxid MUST NOT burn a txid:null permanent tombstone
  {
    const dir = makeTempDir();
    try {
      const clock = { t: BASE_NOW };
      const sid = "c3".repeat(32);
      const hl = "d3".repeat(32);
      seedNSwapState(dir, [
        {
          swap_id: sid,
          role: "alice",
          side: "sell-noid",
          phase: "created",
          hashlock: hl,
          funded_txid: null,
          funding_intent_recorded: false,
          funding_pending_reconciliation: false,
        },
      ]);
      const exec = nExecutor(dir, {}, clock);
      await exec.start(clock.t);
      exec._bookResolvedFunding(
        exec.state.activeSwaps[sid],
        null,
        { phase_after: "funded", intent: { status: "resolved", intent: { action: "fund_noid" } }, noid: { instance: { slot_index: 1 }, instance_final: false } },
        clock.t + 1,
      );
      assert.equal(exec.state.fundedSwapIds[sid], undefined, "must NOT burn a txid:null permanent tombstone before finality");
      assert.equal(exec.state.fundedHashlocks[hl], undefined, "must NOT burn a hashlock tombstone before finality");
      assert.equal(exec.state.activeSwaps[sid].funding_intent_recorded, true, "funding_intent_recorded stays true to prevent double fund");
      assert.equal(exec.state.activeSwaps[sid].funding_pending_reconciliation, true, "funding_pending_reconciliation stays true for retryPending/sync");
      await exec.stop();
    } finally {
      rmrf(dir);
    }
  }

  // 5. M5: all-transient-skipped swap cycle MUST NOT reset consecutiveSettlementErrors
  {
    const dir = makeTempDir();
    try {
      const clock = { t: BASE_NOW };
      const sid = "e5".repeat(32);
      seedNSwapState(dir, [{ swap_id: sid, role: "alice", side: "sell-noid", phase: "funding_final", hashlock: "f5".repeat(32) }]);
      let transient = true;
      const exec = nExecutor(
        dir,
        {
          tickSwap: async () => {
            if (transient) throw new Error("RPC timed out");
            return { phase_after: "funding_final", action: { action: "wait" }, intent: { status: "none" } };
          },
        },
        clock,
      );
      await exec.start(clock.t);
      exec.state.consecutiveSettlementErrors = 2;
      await exec.tickActiveSwaps(clock.t + 1);
      assert.equal(exec.state.consecutiveSettlementErrors, 2, "all-transient-skipped swap cycle must NOT reset consecutiveSettlementErrors");
      transient = false;
      await exec.tickActiveSwaps(clock.t + 2);
      assert.equal(exec.state.consecutiveSettlementErrors, 0, "clean swap tick resets consecutiveSettlementErrors");
      await exec.stop();
    } finally {
      rmrf(dir);
    }
  }

  // 6. H4: INSUFFICIENT_CLAIM_GAS alert & error attach structured requiredTotalWei = committedEthWei + requiredWei
  {
    const dir = makeTempDir();
    try {
      const makerSk = N.generateSecretKey();
      const takerSk = N.generateSecretKey();
      const sellQ = makeQuoteItem({ quote_id: "eth-eth-sell-t0-h4reqtot0001", side: "sell-noid" });
      const alerts = [];
      const errors = [];
      const exec = new MakerExecutor({
        live: true,
        stateDir: dir,
        nostrSecret: makerSk,
        now: () => BASE_NOW,
        powBits: 0,
        minTakePowBits: 16,
        wrapBackdateS: 0,
        ethMaxFeeGwei: "5",
        addresses: { makerNoid: MAKER_NOID, quoteAddresses: { eth: MAKER_ETH.address } },
        limits: DEFAULT_LIVE_LIMITS,
        readQuotes: () => makeQuoteSnapshot({ now: BASE_NOW, quotes: [sellQ] }),
        relay: makeRelayMock(),
        adapters: makeLiveAdapters({
          checkAliceGas: async (sw) => ({
            covered: false,
            balanceWei: "20000000000000000",
            committedWei: sw.committedEthWei || "0",
            availableWei: "5000000000000000",
            requiredWei: "15000000000000000",
          }),
        }),
      });
      seedNSwapState(dir, [
        {
          swap_id: "aa".repeat(32),
          chain: "eth",
          asset: "ETH",
          role: "alice",
          side: "sell-noid",
          phase: "funding_final",
          hashlock: "bb".repeat(32),
        },
      ]);
      exec.on("alert", (a) => alerts.push(a));
      exec.on("error", (e) => errors.push(e));
      await exec.start(BASE_NOW);
      exec.recoveryPending = false;
      const pub = await exec.pollQuotes(BASE_NOW);
      const { wrap } = makeSignedTakeWrap({
        takerSk,
        makerPub: exec.makerPub,
        orderD: pub.published[0].order_d,
        side: "sell-noid",
        now: BASE_NOW + 1,
      });
      await exec.handleGiftwrap(wrap, BASE_NOW + 1);
      const gasAlert = alerts.find((a) => a.code === "INSUFFICIENT_CLAIM_GAS");
      assert.ok(gasAlert, "expected INSUFFICIENT_CLAIM_GAS alert");
      assert.equal(gasAlert.requiredTotalWei, "30000000000000000", "requiredTotalWei = committed (15e15) + required (15e15)");
      const gasErr = errors.find((e) => e.code === "INSUFFICIENT_CLAIM_GAS");
      assert.ok(gasErr, "expected INSUFFICIENT_CLAIM_GAS error");
      assert.equal(gasErr.requiredTotalWei, "30000000000000000");
      await exec.stop();
    } finally {
      rmrf(dir);
    }
  }
});

test("pollQuotes reuses NIP-33 order_d in-place across 30s quote_id refreshes with zero closed tombstone churn", async () => {
  const dir = makeTempDir();
  try {
    const publishedEvents = [];
    const relay = {
      openCount: () => 2,
      publish: async (ev) => {
        publishedEvents.push(ev);
        return { accepted: 2, total: 2 };
      },
      subscribe: () => ({ close: () => {} }),
      stop: () => {},
    };
    const mkQuote = (id, exp) =>
      makeQuoteItem({
        quote_id: id,
        side: "sell-noid",
        chain: "arbitrum",
        network: "mainnet",
        asset: "ETH",
        tier_index: 0,
        noid_micro: "5000000",
        quote_units: "200000000000000",
        expires_at: exp,
      });
    let snap = makeQuoteSnapshot({ now: BASE_NOW, quotes: [mkQuote("q-tick-1", BASE_NOW + 300)], withdraw_quote_ids: [] });
    const exec = new MakerExecutor({
      stateDir: dir,
      live: true,
      allowProduction: true,
      nostrSecret: N.generateSecretKey(),
      addresses: { makerNoid: MAKER_NOID, quoteAddresses: { arbitrum: MAKER_ETH.address } },
      limits: DEFAULT_LIVE_LIMITS,
      relay,
      readQuotes: () => snap,
      powBits: 4,
      policyOpts: { minPowBits: 4 },
      now: () => BASE_NOW,
      adapters: makeLiveAdapters(),
    });
    await exec.start(BASE_NOW);
    exec.recoveryPending = false;

    const r1 = await exec.pollQuotes(BASE_NOW);
    assert.equal(r1.published.length, 1);
    const firstD = r1.published[0].order_d;

    // +30s tick with tiny <10 bps price wiggle while TTL >= 120s: holds steady so takers aren't bumped!
    snap = makeQuoteSnapshot({
      now: BASE_NOW + 30,
      quotes: [mkQuote("q-tick-2", BASE_NOW + 330)],
      withdraw_quote_ids: ["q-tick-1"],
    });
    const r2 = await exec.pollQuotes(BASE_NOW + 30);
    assert.equal(r2.published.length, 0, "tiny wiggle with >=120s TTL left keeps published offer steady");
    assert.equal(r2.withdrawn.length, 0, "must NOT publish a closed tombstone");

    // +190s tick (TTL < 120s): republishes in-place on the EXACT same NIP-33 order_d with zero closed tombstones!
    snap = makeQuoteSnapshot({
      now: BASE_NOW + 190,
      quotes: [mkQuote("q-tick-3", BASE_NOW + 490)],
      withdraw_quote_ids: ["q-tick-1", "q-tick-2"],
    });
    const r3 = await exec.pollQuotes(BASE_NOW + 190);
    assert.equal(r3.published.length, 1);
    assert.equal(r3.withdrawn.length, 0, "must NOT publish a closed tombstone when replacing same slot in-place");
    assert.equal(r3.published[0].order_d, firstD, "must reuse the exact same NIP-33 d tag across ticks");
    assert.equal(exec.state.quoteMap["q-tick-1"], undefined, "old quote_id entry must be atomically replaced");
    assert.equal(exec.state.quoteMap["q-tick-3"].d, firstD);
    assert.equal(Object.values(exec.state.quoteMap).filter((e) => e.status === "open").length, 1);
    assert.equal(
      publishedEvents.filter((ev) => ev.tags.some((t) => t[0] === "status" && t[1] === "closed")).length,
      0,
      "zero closed tombstones emitted across quote refreshes",
    );
    await exec.stop();
  } finally {
    rmrf(dir);
  }
});
