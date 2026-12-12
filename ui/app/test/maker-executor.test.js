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
    for (const omitted of ["walletSetup", "signMessage", "checkBobReady", "mmVaultSync", "mmVaultStatus"]) {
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
