"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");

const btcOps = require("../lib/btc-ops");
const btcInv = require("../lib/btc-invitation");

const ALICE_NOID = "o1lqvrmvsyl7mkt3cptkz3c965ujt5ce6mjawxwwxe7mgn36mjzt8sn69xw2";
const BOB_NOID = "o125qayvgtmvqnlhqmqwe08dza3acaax5mct3u5h4uen3qtrds3jfset7wlk";
const CONTRACT_ROOT = "o1myesz750uxepkx3hfekln7pp7h0f7prn2lu5taswn940g3mws0yqedcswg";
const CLAIM_AUTH = "o1qjnr505ua8gg63enxsjq9a4rsvlfg3nkx7zy5pfsdudy9ktuajlq786367";
const PUB_G = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const PUB_2G = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const SIGNET_P2WSH = "tb1q050pzk5rhgck75kyvymgeva80pka5g005mh6fz7vv6qxhaml3ajscrlwxt";
const SIGNET_P2WPKH = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
const FAKE_SECRET_HEX = "42".repeat(32);
const FAKE_PASS = "correct horse battery staple btc";
const FAKE_SIGNET_WIF = "cVt4o7BGAig1UXywgGSmARhxMdzP5qvQsxKkSsc1XEkw3tDTQFpy";
const FAKE_MAINNET_WIF = "KwDiBf89QgGbjEhKnhXJuH7LrciVrZi3qYjgd9M7rFU73sVHnoWn";

const tmpDirs = [];
function mkTmp(prefix = "noid-btc-ops-test-") {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

test.after(() => {
  for (const d of tmpDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function makeBtcSwapJson(overrides = {}) {
  const profile = overrides.profile || "btc-signet";
  const network = profile === "btc-mainnet" ? "mainnet" : profile === "btc-regtest" ? "regtest" : "signet";
  const role = overrides.role || "alice";
  const base = {
    version: 1,
    chain: "btc",
    role,
    phase: overrides.phase || "created",
    created_at: 1700000000,
    public: {
      profile,
      network,
      variant: "raw",
      contract_version: 1,
      hashlock: "0x" + "ab".repeat(32),
      noid_claim_authority: CLAIM_AUTH,
      contract_opening_hex: "de".repeat(120),
      contract_root: CONTRACT_ROOT,
      alice_noid: ALICE_NOID,
      bob_noid: BOB_NOID,
      amount_micronoid: 10_000_000,
      max_fee_micronoid: 50_000,
      h_create: 300_000,
      deadline_height: 301_500,
      lock_by_height: 300_078,
      sats: 100_000,
      locktime: 250_000,
      alice_btc_pubkey: PUB_G,
      bob_btc_pubkey: PUB_2G,
      redeem_script_hex: "6382012088a820" + "ab".repeat(32) + "8821" + PUB_G + "6703a02526b17521" + PUB_2G + "68ac",
      p2wsh_address: SIGNET_P2WSH,
    },
    sealed_secret:
      role === "alice"
        ? { kdf: { N: 131072, r: 8, p: 1 }, nonce_hex: "11".repeat(12), ciphertext: "22".repeat(48), sealed_to: "33".repeat(32) }
        : null,
    sealed_btc_key: { kdf: { N: 131072, r: 8, p: 1 }, nonce_hex: "44".repeat(12), ciphertext: "55".repeat(48) },
    observed_funding_txid: overrides.observed_funding_txid ?? null,
    observed_funding_vout: overrides.observed_funding_vout ?? null,
    revealed_secret_hex: overrides.revealed_secret_hex ?? null,
    pending_intent: overrides.pending_intent ?? null,
    noid_funded_at_height: overrides.noid_funded_at_height ?? null,
    noid_funded_slot: overrides.noid_funded_slot ?? null,
    noid_funded_creation_id: overrides.noid_funded_creation_id ?? null,
    noid_funded_final: overrides.noid_funded_final ?? false,
    last_verdict: overrides.last_verdict ?? null,
    equiv_receipt_sha256: overrides.equiv_receipt_sha256 ?? null,
    equiv_image_id: overrides.equiv_image_id ?? null,
    equiv_verified: overrides.equiv_verified ?? false,
    submitted_noid_txid: overrides.submitted_noid_txid ?? null,
    noid_closed_at_height: overrides.noid_closed_at_height ?? null,
    wallet:
      overrides.wallet ??
      (role === "alice"
        ? { address: ALICE_NOID, payout: null, secret: { nonce_hex: "66".repeat(12), ciphertext: "77".repeat(48) } }
        : null),
    history: [{ at: 1700000001, event: "created", from: "created", to: "created" }],
  };
  return base;
}

function writeSwap(dir, id, overrides = {}) {
  const file = path.join(dir, `${id}.btc.json`);
  fs.writeFileSync(file, JSON.stringify(makeBtcSwapJson(overrides), null, 2), { mode: 0o600 });
  return file;
}

function writeWif(dir, name, mode = 0o600) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, FAKE_SIGNET_WIF + "\n", { mode });
  if (process.platform !== "win32") fs.chmodSync(file, mode);
  return file;
}

function makeFakeChild({ stdout = "", stderr = "", code = 0, delayMs = 2, error = null } = {}) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killedWith = [];
  child.kill = (sig) => {
    child.killedWith.push(sig);
    return true;
  };
  setTimeout(() => {
    if (error) {
      child.emit("error", error);
      return;
    }
    if (stdout) child.stdout.write(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout, "utf8"));
    child.stdout.end();
    if (stderr) child.stderr.write(Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr, "utf8"));
    child.stderr.end();
    child.emit("exit", code, null);
    child.emit("close", code, null);
  }, delayMs);
  return child;
}

// ------------------------------------------------------------------ 1. Containment & Permissions

test("containBtcSwapPath, containSiblingFile, and containWifKeyPath enforce strict containment, symlink refusal, size cap, and 0600 mode", () => {
  const dir = mkTmp();
  const swapFile = writeSwap(dir, "swap-1");
  assert.equal(btcOps.containBtcSwapPath(dir, "swap-1", { mustExist: true }), fs.realpathSync(swapFile));
  assert.equal(btcOps.containBtcSwapPath(dir, "swap-1.btc.json", { mustExist: true }), fs.realpathSync(swapFile));

  // Traversal, separators, control bytes, wrong extension refused
  for (const bad of ["../escape", "sub/a", "a\\b", "a\0b", "other.sol.json", "foo.json", ""]) {
    assert.throws(() => btcOps.containBtcSwapPath(dir, bad), /status|Swap|invalid|must/i);
  }

  // Oversize swap file (> 1 MiB) refused
  const bigFile = path.join(dir, "big.btc.json");
  fs.writeFileSync(bigFile, Buffer.alloc(1024 * 1024 + 5, 0x20));
  assert.throws(() => btcOps.containBtcSwapPath(dir, "big", { mustExist: true }), /maximum allowed size/);

  // WIF containment and POSIX owner-only mode check (0600 and read-only 0400 accepted; group/world refused)
  const goodWif = writeWif(dir, "bob.wif", 0o600);
  assert.equal(btcOps.containWifKeyPath(dir, "bob.wif", { mustExist: true }), fs.realpathSync(goodWif));
  assert.equal(btcOps.containWifKeyPath(dir, "bob", { mustExist: true }), fs.realpathSync(goodWif));
  if (process.platform !== "win32") {
    const roWif = writeWif(dir, "bob-ro.wif", 0o400);
    assert.equal(btcOps.containWifKeyPath(dir, "bob-ro.wif", { mustExist: true }), fs.realpathSync(roWif));
  }
  assert.throws(() => btcOps.containWifKeyPath(dir, "../bob.wif"), /path separators/);

  if (process.platform !== "win32") {
    for (const badMode of [0o644, 0o640, 0o660, 0o604, 0o444]) {
      const name = `bad-${badMode.toString(8)}.wif`;
      writeWif(dir, name, badMode);
      assert.throws(
        () => btcOps.containWifKeyPath(dir, name, { mustExist: true }),
        (err) => err && err.code === "INSECURE_KEY_PERMS"
      );
    }

    // Symlink swap file, symlink WIF file, symlink btcDir all refused
    const outside = mkTmp();
    const extSwap = writeSwap(outside, "ext");
    fs.symlinkSync(extSwap, path.join(dir, "link.btc.json"));
    assert.throws(() => btcOps.containBtcSwapPath(dir, "link", { mustExist: true }), /symlink/i);

    const extWif = writeWif(outside, "ext.wif", 0o600);
    fs.symlinkSync(extWif, path.join(dir, "link.wif"));
    assert.throws(() => btcOps.containWifKeyPath(dir, "link.wif", { mustExist: true }), /symlink/i);

    const symDir = path.join(outside, "sym-btc");
    fs.symlinkSync(dir, symDir);
    assert.throws(() => btcOps.containBtcSwapPath(symDir, "swap-1", { mustExist: true }), /symlink/i);
  }
});

// ------------------------------------------------------------------ 2. scrubUrlCreds ordering & redaction

test("scrubUrlCreds scrubs URL creds & non-root paths BEFORE opts.secrets, plus multi-word passphrase, WIF, 64-hex, and control/bidi chars", () => {
  // Secret substring embedded inside URL path — URL scrubbing MUST run before secret replacement so the
  // entire non-root path is redacted cleanly without breaking URL boundaries!
  const url = "https://alice:topsecret@api.example.com/v1/key-mySecretToken/signet/api?api_key=abc123";
  const raw =
    `Error contacting ${url} (also path /v1/key-mySecretToken/signet/api) ` +
    `SWAP_PASSPHRASE=correct horse battery staple\n` +
    `wif=${FAKE_SIGNET_WIF} main=${FAKE_MAINNET_WIF} hex=${FAKE_SECRET_HEX} ` +
    `allow=${"cc".repeat(32)} bidi=\u202Eevil\x07`;

  const scrubbed = btcOps.scrubUrlCreds(raw, {
    urls: [url],
    secrets: ["mySecretToken", "correct horse battery staple"],
    allowHex: new Set(["cc".repeat(32)]),
  });

  assert.ok(!scrubbed.includes("topsecret"));
  assert.ok(!scrubbed.includes("mySecretToken"));
  assert.ok(!scrubbed.includes("abc123"));
  assert.ok(!scrubbed.includes("/v1/key-"));
  assert.ok(!scrubbed.includes("correct horse battery staple"));
  assert.ok(!scrubbed.includes(FAKE_SIGNET_WIF));
  assert.ok(!scrubbed.includes(FAKE_MAINNET_WIF));
  assert.ok(!scrubbed.includes(FAKE_SECRET_HEX));
  assert.ok(!scrubbed.includes("\u202E"));
  assert.ok(!scrubbed.includes("\x07"));
  assert.ok(scrubbed.includes("https://api.example.com"));
  assert.ok(scrubbed.includes("<redacted-wif>"));
  assert.ok(scrubbed.includes("<redacted-hex>"));
  assert.ok(scrubbed.includes("cc".repeat(32)), "allowlisted hex preserved");
});

// ------------------------------------------------------------------ 3. readBtcSwapPublic zero-secret projection

test("readBtcSwapPublic returns allowlisted public fields, fundNoid, equivStatus, nextAction, expectedConfirms and ZERO secrets", () => {
  const dir = mkTmp();
  const fAlice = writeSwap(dir, "alice-1", {
    role: "alice",
    phase: "btc_locked",
    observed_funding_txid: "99".repeat(32),
    observed_funding_vout: 0,
    revealed_secret_hex: FAKE_SECRET_HEX,
  });
  const pubAlice = btcOps.readBtcSwapPublic(fAlice);
  const serialized = JSON.stringify(pubAlice);

  // Zero secret leakage
  assert.ok(!serialized.includes(FAKE_SECRET_HEX));
  assert.ok(!serialized.includes("de".repeat(20)), "contract_opening_hex must never appear");
  assert.ok(!serialized.includes("22".repeat(16)), "sealed_secret ciphertext must never appear");
  assert.ok(!serialized.includes("55".repeat(16)), "sealed_btc_key ciphertext must never appear");
  assert.ok(!serialized.includes("77".repeat(16)), "wallet secret ciphertext must never appear");
  assert.equal(pubAlice.hasSealedSecret, true);
  assert.equal(pubAlice.hasSealedBtcKey, true);
  assert.equal(pubAlice.hasRevealedSecret, true);
  assert.equal(pubAlice.hasSealedWallet, true);

  // fundNoid fields
  assert.equal(pubAlice.fundNoid.contract_root, CONTRACT_ROOT);
  assert.equal(pubAlice.fundNoid.amount_micronoid, "10000000");
  assert.equal(pubAlice.fundNoid.lock_by_height, 300_078);
  assert.equal(pubAlice.fundNoid.deadline_height, 301_500);

  // Distinct expectedConfirms
  const confirms = Object.values(pubAlice.expectedConfirms);
  assert.equal(confirms.length, 5);
  assert.equal(new Set(confirms).size, 5);
  assert.equal(pubAlice.expectedConfirms.lock, "SEND LOCK 0.001 BTC ON SIGNET");
  assert.equal(pubAlice.expectedConfirms.claim, "SEND CLAIM 0.001 BTC ON SIGNET");
  assert.equal(pubAlice.expectedConfirms.refund, "SEND REFUND 0.001 BTC ON SIGNET");
  assert.equal(pubAlice.expectedConfirms.claim_noid, "SEND CLAIM_NOID 10 NOID ON SIGNET");
  assert.equal(pubAlice.expectedConfirms.refund_noid, "SEND REFUND_NOID 10 NOID ON SIGNET");
  assert.equal(pubAlice.nextAction.kind, "claim");

  // Bob equivStatus pinned EQUIV_IMAGE_ID verification
  const fBobUnver = writeSwap(dir, "bob-unver", {
    role: "bob",
    phase: "noid_funded",
    noid_funded_final: true,
    equiv_verified: false,
  });
  const pubBobUnver = btcOps.readBtcSwapPublic(fBobUnver);
  assert.equal(pubBobUnver.equivStatus.validForProfile, false);
  assert.equal(pubBobUnver.nextAction.kind, "verify_equiv");

  // Wrong image ID fails validForProfile
  const fBobWrongImg = writeSwap(dir, "bob-wrong-img", {
    role: "bob",
    phase: "noid_funded",
    noid_funded_final: true,
    equiv_verified: true,
    equiv_receipt_sha256: "aa".repeat(32),
    equiv_image_id: "ff".repeat(32),
  });
  assert.equal(btcOps.readBtcSwapPublic(fBobWrongImg).equivStatus.validForProfile, false);

  // Pinned EQUIV_IMAGE_ID + fresh lock_btc verdict passes -> nextAction is lock
  const nowSec = Math.floor(Date.now() / 1000);
  const fBobOk = writeSwap(dir, "bob-ok", {
    role: "bob",
    phase: "noid_funded",
    noid_funded_final: true,
    equiv_verified: true,
    equiv_receipt_sha256: "aa".repeat(32),
    equiv_image_id: btcOps.EQUIV_IMAGE_ID_HEX,
    last_verdict: {
      action: "lock_btc",
      reason: null,
      blockers: [],
      noid_tip: 300050,
      btc_tip: 249990,
      checked_at: nowSec,
    },
  });
  const pubBobOk = btcOps.readBtcSwapPublic(fBobOk);
  assert.equal(pubBobOk.equivStatus.validForProfile, true);
  assert.equal(pubBobOk.equivStatus.imageIdMatchesPinned, true);
  assert.equal(pubBobOk.lastVerdict.action, "lock_btc");
  assert.equal(pubBobOk.lastVerdict.fresh, true);
  assert.equal(pubBobOk.nextAction.kind, "lock");
});

// ------------------------------------------------------------------ 4. Explorer & Fee Rate Validation

test("explorer URL /signet/ guard, HTTPS non-loopback, dual distinct hosts, and --max-fee-rate", () => {
  // Default dual signet explorers
  const def = btcOps.validateBtcExplorers({});
  assert.equal(def.primary, btcOps.DEFAULT_PRIMARY_EXPLORER);
  assert.equal(def.fallback, btcOps.DEFAULT_FALLBACK_EXPLORER);
  assert.equal(def.urls.length, 2);

  // Non-signet (mainnet!) explorer refused
  assert.throws(
    () => btcOps.validateSignetExplorerUrl("https://mempool.space/api"),
    (e) => e && e.code === "NON_SIGNET_EXPLORER"
  );
  assert.throws(
    () => btcOps.validateSignetExplorerUrl("https://blockstream.info/api"),
    (e) => e && e.code === "NON_SIGNET_EXPLORER"
  );

  // Plain HTTP non-loopback refused, loopback allowed
  assert.throws(() => btcOps.validateSignetExplorerUrl("http://mempool.space/signet/api"), /https:\/\//);
  assert.equal(
    btcOps.validateSignetExplorerUrl("http://127.0.0.1:8080/signet/api/"),
    "http://127.0.0.1:8080/signet/api"
  );

  // Same-origin dual explorers refused
  assert.throws(
    () =>
      btcOps.validateBtcExplorers({
        apiUrl: "https://mempool.space/signet/api",
        apiFallbackUrl: "https://mempool.space/signet/v2/api",
      }),
    /distinct/
  );

  // --require-dual fails when fallback explicitly disabled
  assert.throws(
    () => btcOps.validateBtcExplorers({ apiUrl: "https://mempool.space/signet/api", apiFallbackUrl: "", requireDual: true }),
    /--require-dual/
  );

  // Fee rate limits (1..2000, default 50)
  assert.deepEqual(btcOps.validateFeeRateOptions({}), { feeRate: null, maxFeeRate: 50 });
  assert.deepEqual(btcOps.validateFeeRateOptions({ maxFeeRate: 150, feeRate: 75 }), { feeRate: 75, maxFeeRate: 150 });
  assert.throws(() => btcOps.validateFeeRateOptions({ maxFeeRate: 0 }), /max_fee_rate/);
  assert.throws(() => btcOps.validateFeeRateOptions({ maxFeeRate: 2001 }), /max_fee_rate/);
  assert.throws(() => btcOps.validateFeeRateOptions({ maxFeeRate: 50, feeRate: 51 }), /fee_rate/);
});

// ------------------------------------------------------------------ 5. Mainnet fail-closed across ALL operations

test("v0.6.0 Mainnet activation & security guards: dual explorers/RPCs mandatory, single-node/plain-http/unsafe HTLC flags refused, --network mainnet passed", async () => {
  const dir = mkTmp();
  const nowSecMain = Math.floor(Date.now() / 1000);
  writeSwap(dir, "main-alice", { profile: "btc-mainnet", role: "alice", phase: "btc_locked" });
  writeSwap(dir, "main-bob", {
    profile: "btc-mainnet",
    role: "bob",
    phase: "noid_funded",
    noid_funded_final: true,
    equiv_verified: true,
    equiv_receipt_sha256: "aa".repeat(32),
    equiv_image_id: btcOps.EQUIV_IMAGE_ID_HEX,
    last_verdict: {
      action: "lock_btc",
      reason: null,
      blockers: [],
      noid_tip: 300050,
      btc_tip: 850000,
      checked_at: nowSecMain,
    },
  });
  writeWif(dir, "main.wif", 0o600);
  const MAINNET_P2WPKH = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";

  assert.equal(btcOps.BTC_MAINNET_ENABLED, true);
  assert.equal(btcOps.MAINNET_PRIMARY_EXPLORER, "https://mempool.space/api");
  assert.equal(btcOps.MAINNET_FALLBACK_EXPLORER, "https://blockstream.info/api");
  assert.equal(btcOps.MAINNET_DEFAULT_MAX_FEE_RATE, 200);

  // Mainnet explorer validation: refuses non-mainnet paths, plain HTTP non-loopback, traversal, creds, query, fragment
  assert.equal(btcOps.validateBtcExplorerUrl("https://mempool.space/api/", "mainnet"), "https://mempool.space/api");
  for (const badNet of [
    "https://mempool.space/signet/api",
    "https://mempool.space/testnet/api",
    "https://mempool.space/testnet4/api",
    "https://mempool.space/regtest/api",
    "https://blockstream.info/liquid/api",
  ]) {
    assert.throws(
      () => btcOps.validateBtcExplorerUrl(badNet, "mainnet"),
      (e) => e && e.status === 400 && e.code === "NON_MAINNET_EXPLORER",
      badNet
    );
  }
  assert.throws(() => btcOps.validateBtcExplorerUrl("http://mempool.space/api", "mainnet"), /https:\/\//);
  assert.throws(() => btcOps.validateBtcExplorerUrl("https://mempool.space/api/../signet", "mainnet"), /traversal/i);

  // Mainnet validateBtcExplorers ALWAYS forces requireDual=true & distinct explorers
  const mExp = btcOps.validateBtcExplorers({ network: "mainnet", requireDual: false });
  assert.equal(mExp.primary, "https://mempool.space/api");
  assert.equal(mExp.fallback, "https://blockstream.info/api");
  assert.equal(mExp.requireDual, true);
  assert.throws(
    () => btcOps.validateBtcExplorers({ network: "mainnet", apiUrl: "https://mempool.space/api", apiFallbackUrl: null }),
    (e) => e && e.status === 400
  );

  // Mainnet default maxFeeRate is 200 vs Signet 50
  assert.deepEqual(btcOps.validateFeeRateOptions({ network: "mainnet" }), { feeRate: null, maxFeeRate: 200 });
  assert.deepEqual(btcOps.validateFeeRateOptions({ profile: "btc-signet" }), { feeRate: null, maxFeeRate: 50 });

  // validateRpcPair strictly refuses allowSingleNode & allowPlainHttp on btc-mainnet
  assert.throws(
    () => btcOps.validateRpcPair({ profile: "btc-mainnet", rpc: "https://n1.example.com", allowSingleNode: true }),
    (e) => e && e.status === 400
  );
  assert.throws(
    () =>
      btcOps.validateRpcPair({
        profile: "btc-mainnet",
        rpc: "https://n1.example.com",
        rpc2: "https://n2.example.com",
        allowPlainHttp: true,
      }),
    (e) => e && e.status === 400
  );

  // Capabilities report mainnetEnabled=true, mainnetBlocked=false, liveJsSupported=true
  const cap = btcOps.getCapabilities(dir, {});
  assert.equal(cap.mainnetEnabled, true);
  assert.equal(cap.mainnetBlocked, false);
  assert.equal(cap.profiles["btc-mainnet"].mainnetBlocked, false);
  assert.equal(cap.profiles["btc-mainnet"].liveJsSupported, true);
  assert.equal(cap.mainnetPrimaryExplorer, "https://mempool.space/api");
  assert.equal(cap.mainnetFallbackExplorer, "https://blockstream.info/api");
  assert.equal(cap.mainnetDefaultMaxFeeRate, 200);

  const calls = [];
  const deps = {
    btcDir: dir,
    passphrase: FAKE_PASS,
    swapCliPath: "/fake/swap-cli",
    liveJsPath: "/fake/live.js",
    spawn: (bin, args, opts) => {
      calls.push({ bin, args, env: { ...(opts.env || {}) } });
      if (args.includes("tip")) return makeFakeChild({ stdout: JSON.stringify({ network: "mainnet", tipHeight: 900000 }) });
      if (args.includes("keygen")) {
        return makeFakeChild({ stdout: JSON.stringify({ network: "mainnet", address: MAINNET_P2WPKH, pubkey: PUB_2G }) });
      }
      if (args.includes("status")) return makeFakeChild({ stdout: JSON.stringify({ network: "mainnet", funded: true }) });
      if (args[0] === "btc" && args[1] === "tick") return makeFakeChild({ stdout: JSON.stringify({ phase_after: "noid_funded" }) });
      if (args[0] === "btc" && args[1] === "claim") return makeFakeChild({ stdout: JSON.stringify({ submitted: false }) });
      return makeFakeChild({ stdout: JSON.stringify({ dryRun: true, sent: false, txid: "aa".repeat(32) }) });
    },
  };

  // Tip passes --network mainnet + --require-dual and mainnet explorers
  const tipRes = await btcOps.runBtcTip({ profile: "btc-mainnet", requireDual: false }, deps);
  assert.equal(tipRes.ok, true);
  assert.equal(tipRes.network, "mainnet");
  assert.ok(calls[0].args.includes("--network") && calls[0].args[calls[0].args.indexOf("--network") + 1] === "mainnet");
  assert.ok(calls[0].args.includes("--require-dual"));
  assert.equal(calls[0].env.BTC_API_URL, "https://mempool.space/api");
  assert.equal(calls[0].env.BTC_API_FALLBACK_URL, "https://blockstream.info/api");

  // Keygen passes --network mainnet and validates bc1... address
  calls.length = 0;
  const kgRes = await btcOps.keygenBtcWif({ btcDir: dir, profile: "btc-mainnet", name: "m.wif" }, deps);
  assert.equal(kgRes.ok, true);
  assert.equal(kgRes.network, "mainnet");
  assert.equal(kgRes.address, MAINNET_P2WPKH);
  assert.ok(calls[0].args.includes("--network") && calls[0].args[calls[0].args.indexOf("--network") + 1] === "mainnet");

  // runBtcTick routes btc-mainnet through validateBtcExplorers (2 mainnet explorers), refuses single-node / plain-http
  calls.length = 0;
  await assert.rejects(
    () =>
      btcOps.runBtcTick(
        { btcDir: dir, id: "main-bob", noidRpc: "https://n1.example.com", allowSingleNode: true },
        deps
      ),
    (e) => e && e.status === 400
  );
  await assert.rejects(
    () =>
      btcOps.runBtcTick(
        {
          btcDir: dir,
          id: "main-bob",
          noidRpc: "https://n1.example.com",
          noidRpc2: "https://n2.example.com",
          allowPlainHttp: true,
        },
        deps
      ),
    (e) => e && e.status === 400
  );
  await btcOps.runBtcTick(
    {
      btcDir: dir,
      id: "main-bob",
      noidRpc: "https://n1.example.com",
      noidRpc2: "https://n2.example.com",
    },
    deps
  );
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].args.includes("--single-node-ok"));
  assert.ok(!calls[0].args.includes("--allow-plain-http"));
  assert.equal(calls[0].args[calls[0].args.indexOf("--btc-esplora") + 1], "https://mempool.space/api");
  assert.equal(calls[0].args[calls[0].args.indexOf("--btc-esplora-2") + 1], "https://blockstream.info/api");

  // runBtcClaimNoid refuses single-node and plain-http on mainnet
  await assert.rejects(
    () =>
      btcOps.runBtcClaimNoid(
        { btcDir: dir, id: "main-bob", noidRpc: "https://n1.example.com", allowSingleNode: true },
        deps
      ),
    (e) => e && e.status === 400
  );
  await assert.rejects(
    () =>
      btcOps.runBtcClaimNoid(
        {
          btcDir: dir,
          id: "main-bob",
          noidRpc: "https://n1.example.com",
          noidRpc2: "https://n2.example.com",
          allowPlainHttp: true,
        },
        deps
      ),
    (e) => e && e.status === 400
  );

  // Defense-in-depth on mainnet in runBtcHtlcAction before spawning live.js
  calls.length = 0;
  await assert.rejects(
    () => btcOps.runBtcHtlcAction({ btcDir: dir, id: "main-bob", action: "lock", keyFile: "main.wif", allowSmallLock: true }, deps),
    (e) => e && e.status === 400
  );
  await assert.rejects(
    () =>
      btcOps.runBtcHtlcAction(
        { btcDir: dir, id: "main-alice", action: "claim", keyFile: "main.wif", to: MAINNET_P2WPKH, allowUnconfirmed: true },
        deps
      ),
    (e) => e && e.status === 400
  );
  await assert.rejects(
    () =>
      btcOps.runBtcHtlcAction(
        { btcDir: dir, id: "main-alice", action: "claim", keyFile: "main.wif", to: MAINNET_P2WPKH, ignoreCutoff: true },
        deps
      ),
    (e) => e && e.status === 400
  );
  await assert.rejects(
    () =>
      btcOps.runBtcHtlcAction(
        { btcDir: dir, id: "main-alice", action: "claim", keyFile: "main.wif", to: MAINNET_P2WPKH, minConfirmations: 2 },
        deps
      ),
    (e) => e && e.status === 400
  );
  await assert.rejects(
    () =>
      btcOps.runBtcHtlcAction(
        { btcDir: dir, id: "main-alice", action: "claim", keyFile: "main.wif", to: SIGNET_P2WPKH },
        deps
      ),
    (e) => e && e.status === 400 && e.code === "WRONG_NETWORK_ADDRESS"
  );
  assert.equal(calls.length, 0, "rejected mainnet HTLC calls must never spawn live.js");

  // Valid mainnet lock dry-run spawns with --network mainnet, --require-dual, --max-fee-rate 200
  const lockDry = await btcOps.runBtcHtlcAction({ btcDir: dir, id: "main-bob", action: "lock", keyFile: "main.wif" }, deps);
  assert.equal(lockDry.ok, true);
  assert.equal(lockDry.network, "mainnet");
  assert.ok(calls[0].args.includes("--network") && calls[0].args[calls[0].args.indexOf("--network") + 1] === "mainnet");
  assert.ok(calls[0].args.includes("--require-dual"));
  assert.equal(calls[0].args[calls[0].args.indexOf("--max-fee-rate") + 1], "200");
});

// ------------------------------------------------------------------ 6. Real PassThrough stdin wipe & timeout escalation

test("runSpawnCaptured wipes stdinBuf AFTER PassThrough drains and escalates SIGTERM -> SIGKILL on timeout", async () => {
  const payload = Buffer.from("super-secret-stdin-payload-1234567890", "utf8");
  const expectedCopy = payload.toString("utf8");
  let received = "";

  const res = await btcOps.runSpawnCaptured("mock-bin", ["arg1"], {
    env: {},
    stdinBuf: payload,
    spawnFn: () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      child.stdin.on("data", (chunk) => {
        received += chunk.toString("utf8");
      });
      child.stdin.on("end", () => {
        child.stdout.end("ok");
        child.stderr.end();
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
      });
      return child;
    },
  });

  assert.equal(res.code, 0);
  assert.equal(received, expectedCopy, "stream received complete payload before wipe");
  assert.ok(payload.every((b) => b === 0), "stdinBuf must be zero-filled after draining");

  // Timeout escalation SIGTERM -> SIGKILL
  const signals = [];
  const timeoutRes = await btcOps.runSpawnCaptured("hang-bin", [], {
    env: {},
    timeoutMs: 25,
    killGraceMs: 25,
    spawnFn: () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = (sig) => {
        signals.push(sig);
        return true;
      };
      return child;
    },
  });
  assert.equal(timeoutRes.timedOut, true);
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);

  // buildChildEnv invariant: liveJs must NEVER accept passphrase
  assert.throws(() => btcOps.buildChildEnv("liveJs", { passphrase: FAKE_PASS }), /must NEVER receive SWAP_PASSPHRASE/);
});

// ------------------------------------------------------------------ 7. pending_intent auto-set, reuse, and 409 conflict

test("runBtcHtlcAction auto-sets pending_intent before --send, reuses matching intent, and refuses conflicting intent with 409", async () => {
  const dir = mkTmp();
  const nowSec = Math.floor(Date.now() / 1000);
  const swapPath = writeSwap(dir, "bob-lock", {
    role: "bob",
    phase: "noid_funded",
    noid_funded_final: true,
    equiv_verified: true,
    equiv_receipt_sha256: "aa".repeat(32),
    equiv_image_id: btcOps.EQUIV_IMAGE_ID_HEX,
    last_verdict: {
      action: "lock_btc",
      reason: null,
      blockers: [],
      noid_tip: 300050,
      btc_tip: 249990,
      checked_at: nowSec,
    },
  });
  writeWif(dir, "bob.wif", 0o600);

  const calls = [];
  const mockSpawn = (bin, args, opts) => {
    calls.push({ bin, args, envKeys: Object.keys(opts.env || {}), env: { ...(opts.env || {}) } });
    if (args[0] === "btc" && args[1] === "intent" && args[2] === "set") {
      // Mutate swap file just like swap-cli btc intent set does
      const j = JSON.parse(fs.readFileSync(swapPath, "utf8"));
      j.pending_intent = { kind: args[args.indexOf("--kind") + 1], created_at: 1700000100, note: "txid:" + "aa".repeat(32) };
      fs.writeFileSync(swapPath, JSON.stringify(j, null, 2));
      return makeFakeChild({ stdout: JSON.stringify({ phase: "noid_funded", pending_intent: j.pending_intent }) });
    }
    const isSend = args.includes("--send");
    return makeFakeChild({
      stdout: JSON.stringify({
        dryRun: !isSend,
        sent: isSend,
        txid: "aa".repeat(32),
        vout: 0,
        amountSats: 100_000,
        fee: 300,
        feeRate: 2,
        hex: "0200000001",
      }),
    });
  };

  const deps = { btcDir: dir, spawn: mockSpawn, swapCliPath: "/fake/swap-cli", liveJsPath: "/fake/live.js" };

  // 1) Dry-run default: does NOT call intent set, does NOT pass --send, and ALWAYS withholds hex/rawTx (H-2)
  const dry = await btcOps.runBtcHtlcAction({ id: "bob-lock", action: "lock", keyFile: "bob.wif", maxFeeRate: 120 }, deps);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.sent, false);
  assert.equal(dry.result.hex, undefined, "lock dry-run must withhold signed tx hex");
  assert.equal(dry.result.rawTx, undefined);
  assert.equal(dry.result.hexWithheld, true);
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].args.includes("--send"));
  assert.ok(calls[0].args.includes("--max-fee-rate"));
  assert.equal(calls[0].args[calls[0].args.indexOf("--max-fee-rate") + 1], "120");
  assert.equal(calls[0].env.SWAP_PASSPHRASE, undefined, "live.js never receives SWAP_PASSPHRASE");

  // 2) Send without typedConfirm fails with CONFIRM_REQUIRED
  await assert.rejects(
    () => btcOps.runBtcHtlcAction({ id: "bob-lock", action: "lock", keyFile: "bob.wif", send: true }, deps),
    (e) => e && e.code === "CONFIRM_REQUIRED" && e.expectedConfirm === "SEND LOCK 0.001 BTC ON SIGNET"
  );

  // 3) Send with exact typedConfirm & no pending_intent -> pre-intent dry-run -> intent set -> live.js --send
  calls.length = 0;
  const sent1 = await btcOps.runBtcHtlcAction(
    {
      id: "bob-lock",
      action: "lock",
      keyFile: "bob.wif",
      send: true,
      typedConfirm: "SEND LOCK 0.001 BTC ON SIGNET",
      requireDual: true,
    },
    deps
  );
  assert.equal(sent1.sent, true);
  assert.equal(sent1.result.hex, undefined, "lock live send must withhold signed tx hex");
  assert.equal(sent1.result.hexWithheld, true);
  assert.equal(calls.length, 3);
  assert.ok(calls[0].args.includes("lock") && !calls[0].args.includes("--send"));
  assert.ok(calls[0].args.includes("--require-dual"));
  assert.deepEqual(calls[1].args.slice(0, 3), ["btc", "intent", "set"]);
  assert.equal(calls[1].args[calls[1].args.indexOf("--kind") + 1], "lock_btc");
  assert.ok(calls[2].args.includes("--send"));

  // 4) Subsequent send with matching pending_intent reuses it (no second intent set)
  calls.length = 0;
  const sent2 = await btcOps.runBtcHtlcAction(
    {
      id: "bob-lock",
      action: "lock",
      keyFile: "bob.wif",
      send: true,
      typedConfirm: "SEND LOCK 0.001 BTC ON SIGNET",
    },
    deps
  );
  assert.equal(sent2.sent, true);
  assert.equal(calls.length, 1, "matching pending_intent must be reused");
  assert.ok(calls[0].args.includes("--send"));

  // 5) Conflicting pending_intent (`lock_btc` present when calling `refund --send`) -> 409 PENDING_INTENT_CONFLICT
  calls.length = 0;
  await assert.rejects(
    () =>
      btcOps.runBtcHtlcAction(
        {
          id: "bob-lock",
          action: "refund",
          keyFile: "bob.wif",
          to: SIGNET_P2WPKH,
          send: true,
          typedConfirm: "SEND REFUND 0.001 BTC ON SIGNET",
        },
        deps
      ),
    (e) => e && e.status === 409 && e.code === "PENDING_INTENT_CONFLICT" && e.maybeSent === false
  );
  assert.equal(calls.length, 0);
});

// ------------------------------------------------------------------ 8. Alice claim: 0600 temp secret file wipe + claim.hex redaction

test("Alice claim streams secret into 0600 temp file, withholds claim.hex, keeps SWAP_PASSPHRASE out of live.js, and wipes temp file on success & failure", async () => {
  const dir = mkTmp();
  writeSwap(dir, "alice-claim", {
    role: "alice",
    phase: "btc_locked",
    observed_funding_txid: "77".repeat(32),
    observed_funding_vout: 0,
  });
  writeWif(dir, "alice.wif", 0o600);

  let observedSecretFile = null;
  let observedSecretMode = null;
  let observedSecretContent = null;
  let cliSawPassphrase = false;
  let liveSawPassphrase = true;
  let shouldFailLive = false;

  const mockSpawn = (bin, args, opts) => {
    if (args[0] === "btc" && args[1] === "secret") {
      cliSawPassphrase = opts.env && opts.env.SWAP_PASSPHRASE === FAKE_PASS;
      return makeFakeChild({ stdout: Buffer.from(`0x${FAKE_SECRET_HEX}\n`, "utf8") });
    }
    liveSawPassphrase = Boolean(opts.env && opts.env.SWAP_PASSPHRASE !== undefined);
    const sfIdx = args.indexOf("--secret-file");
    assert.ok(sfIdx >= 0, "live.js claim must receive --secret-file");
    observedSecretFile = args[sfIdx + 1];
    const st = fs.lstatSync(observedSecretFile);
    observedSecretMode = st.mode & 0o777;
    observedSecretContent = fs.readFileSync(observedSecretFile, "utf8");
    if (shouldFailLive) {
      return makeFakeChild({ code: 1, stderr: `claim failed with secret ${FAKE_SECRET_HEX}` });
    }
    return makeFakeChild({
      stdout: JSON.stringify({
        dryRun: true,
        sent: false,
        branch: "claim",
        txid: "88".repeat(32),
        outputSats: 99_500,
        fee: 500,
        hex: "020000000001" + FAKE_SECRET_HEX + "deadbeef",
      }),
    });
  };

  const deps = {
    btcDir: dir,
    passphrase: FAKE_PASS,
    spawn: mockSpawn,
    swapCliPath: "/fake/swap-cli",
    liveJsPath: "/fake/live.js",
  };

  const res = await btcOps.runBtcHtlcAction(
    { id: "alice-claim", action: "claim", keyFile: "alice.wif", to: SIGNET_P2WPKH },
    deps
  );

  assert.equal(cliSawPassphrase, true);
  assert.equal(liveSawPassphrase, false, "live.js must NEVER receive SWAP_PASSPHRASE");
  if (process.platform !== "win32") {
    assert.equal(observedSecretMode, 0o600, "temp secret file must be 0600");
  }
  assert.equal(observedSecretContent.trim(), `0x${FAKE_SECRET_HEX}`);
  // Temp file AND parent temp dir MUST be removed in finally
  assert.equal(fs.existsSync(observedSecretFile), false);
  assert.equal(fs.existsSync(path.dirname(observedSecretFile)), false);
  assert.equal(btcOps.ACTIVE_TEMP_SECRET_FILES.size, 0);

  // claim.hex MUST be withheld & secret MUST NEVER appear anywhere in response
  assert.equal(res.result.hex, undefined);
  assert.equal(res.result.hexWithheld, true);
  assert.ok(!JSON.stringify(res).includes(FAKE_SECRET_HEX));
  assert.ok(!JSON.stringify(res).includes(FAKE_PASS));

  // Verify cleanup and scrubbing ALSO occur when live.js fails!
  shouldFailLive = true;
  observedSecretFile = null;
  await assert.rejects(
    () => btcOps.runBtcHtlcAction({ id: "alice-claim", action: "claim", keyFile: "alice.wif", to: SIGNET_P2WPKH }, deps),
    (err) => !err.message.includes(FAKE_SECRET_HEX) && !err.message.includes(FAKE_PASS)
  );
  assert.ok(observedSecretFile);
  assert.equal(fs.existsSync(observedSecretFile), false);
  assert.equal(fs.existsSync(path.dirname(observedSecretFile)), false);
  assert.equal(btcOps.ACTIVE_TEMP_SECRET_FILES.size, 0);
});

// ------------------------------------------------------------------ 9. runBtcClaimNoid: Alice refund_noid vs Bob claim_noid + maybe_sent

test("runBtcClaimNoid handles Bob claim_noid, Alice refund_noid with 0600 wallet check, and propagates maybe_sent=true", async () => {
  const dir = mkTmp();
  writeSwap(dir, "bob-claim-noid", {
    role: "bob",
    phase: "btc_claimed",
    revealed_secret_hex: FAKE_SECRET_HEX,
  });
  writeSwap(dir, "alice-refund-noid", {
    role: "alice",
    phase: "btc_locked",
    wallet: null,
  });

  const walletDir = mkTmp();
  const badWallet = path.join(walletDir, "bad.wallet.json");
  fs.writeFileSync(badWallet, "{}", { mode: 0o644 });
  if (process.platform !== "win32") fs.chmodSync(badWallet, 0o644);
  const goodWallet = path.join(walletDir, "good.wallet.json");
  fs.writeFileSync(goodWallet, "{}", { mode: 0o600 });
  if (process.platform !== "win32") fs.chmodSync(goodWallet, 0o600);

  // Ambiguous submit error propagates maybeSent: true
  await assert.rejects(
    () =>
      btcOps.runBtcClaimNoid(
        {
          btcDir: dir,
          id: "bob-claim-noid",
          send: true,
          typedConfirm: "SEND CLAIM_NOID 10 NOID ON SIGNET",
          noidRpc: "http://127.0.0.1:9601",
          allowSingleNode: true,
        },
        {
          btcDir: dir,
          swapCliPath: "/fake/swap-cli",
          spawn: () =>
            makeFakeChild({
              code: 1,
              stderr: "ambiguous submit outcome (maybe_sent=true; persisted submitted_noid_txid=" + "11".repeat(32) + ")",
            }),
        }
      ),
    (e) => e && e.maybeSent === true
  );

  // Alice refund_noid rejects non-0600 wallet file on POSIX
  if (process.platform !== "win32") {
    await assert.rejects(
      () =>
        btcOps.runBtcClaimNoid(
          {
            btcDir: dir,
            id: "alice-refund-noid",
            noidRpc: "http://127.0.0.1:9601",
            allowSingleNode: true,
          },
          { btcDir: dir, walletPath: badWallet, passphrase: FAKE_PASS, swapCliPath: "/fake/swap-cli" }
        ),
      /mode 0600/
    );
  }

  // Alice refund_noid requires REFUND_NOID confirm (not CLAIM_NOID!) when send=true
  await assert.rejects(
    () =>
      btcOps.runBtcClaimNoid(
        {
          btcDir: dir,
          id: "alice-refund-noid",
          send: true,
          typedConfirm: "SEND CLAIM_NOID 10 NOID ON SIGNET",
          noidRpc: "http://127.0.0.1:9601",
          allowSingleNode: true,
        },
        { btcDir: dir, walletPath: goodWallet, passphrase: FAKE_PASS, swapCliPath: "/fake/swap-cli" }
      ),
    (e) => e && e.code === "CONFIRM_REQUIRED" && e.expectedConfirm === "SEND REFUND_NOID 10 NOID ON SIGNET"
  );

  let aliceArgs = null;
  let aliceEnvPass = null;
  const aliceRes = await btcOps.runBtcClaimNoid(
    {
      btcDir: dir,
      id: "alice-refund-noid",
      send: true,
      typedConfirm: "SEND REFUND_NOID 10 NOID ON SIGNET",
      noidRpc: "http://127.0.0.1:9601",
      allowSingleNode: true,
    },
    {
      btcDir: dir,
      walletPath: goodWallet,
      passphrase: FAKE_PASS,
      swapCliPath: "/fake/swap-cli",
      spawn: (_bin, args, opts) => {
        aliceArgs = args;
        aliceEnvPass = opts.env.SWAP_PASSPHRASE;
        return makeFakeChild({
          stdout: JSON.stringify({
            mode: "submit",
            submitted: true,
            maybe_sent: false,
            role: "alice",
            branch: "recovery",
            txid: "22".repeat(32),
          }),
        });
      },
    }
  );
  assert.equal(aliceRes.ok, true);
  assert.equal(aliceRes.confirmKind, "refund_noid");
  assert.equal(aliceRes.sent, true);
  assert.equal(aliceEnvPass, FAKE_PASS);
  assert.ok(aliceArgs.includes("--wallet"));
  assert.ok(aliceArgs.includes("--submit"));
});

// ------------------------------------------------------------------ 10. Real offline contract test with real btc/scripts/live.js!

test("real offline contract check: keygenBtcWif spawns real btc/scripts/live.js keygen, creates 0600 WIF, never returns WIF bytes, refuses overwrite", async () => {
  const dir = mkTmp("noid-btc-live-contract-");
  let beforeCalled = false;
  let guardCalled = false;

  const out = await btcOps.keygenBtcWif(
    { btcDir: dir, name: "alice-signet.wif" },
    {
      btcDir: dir,
      beforeCreate: async () => {
        beforeCalled = true;
      },
      checkFolderGuard: async () => {
        guardCalled = true;
      },
    }
  );

  assert.equal(beforeCalled, true);
  assert.equal(guardCalled, true);
  assert.equal(out.ok, true);
  assert.equal(out.network, "signet");
  assert.equal(out.keyFile, "alice-signet.wif");
  assert.equal(btcInv.isValidCompressedSecp256k1Pubkey(out.pubkey, { requireCanonicalLowerHex: true }), true);
  assert.equal(btcInv.validateBtcAddress(out.address, "signet").ok, true);
  assert.deepEqual(Object.keys(out).sort(), ["address", "keyFile", "network", "ok", "pubkey"]);

  const wifPath = path.join(dir, "alice-signet.wif");
  const st = fs.lstatSync(wifPath);
  assert.equal(st.isFile(), true);
  assert.equal(st.isSymbolicLink(), false);
  if (process.platform !== "win32") {
    assert.equal(st.mode & 0o777, 0o600);
  }
  const wifContents = fs.readFileSync(wifPath, "utf8").trim();
  assert.match(wifContents, /^[c9][1-9A-HJ-NP-Za-km-z]{49,51}$/);
  assert.ok(!JSON.stringify(out).includes(wifContents), "WIF bytes must NEVER appear in keygenBtcWif response");

  // Second call to same filename MUST refuse overwrite with 409
  await assert.rejects(
    () => btcOps.keygenBtcWif({ btcDir: dir, name: "alice-signet.wif" }, { btcDir: dir }),
    (e) => e && e.status === 409
  );
});

// ------------------------------------------------------------------ 11. Orchestrated tip, create, verify-equiv, tick, status

test("runBtcTip, createBtcSwap (Alice & Bob), runBtcVerifyEquiv, runBtcTick, and runBtcStatus enforce hooks, env isolation, and redaction", async () => {
  const dir = mkTmp("noid-btc-orch-");
  const hooks = [];

  // 1) runBtcTip passes --require-dual and BTC_API_URL/BTC_API_FALLBACK_URL, never SWAP_PASSPHRASE
  let tipSeen = null;
  const tipRes = await btcOps.runBtcTip(
    { requireDual: true },
    {
      liveJsPath: "/fake/live.js",
      spawn: (_bin, args, opts) => {
        tipSeen = { args, env: { ...opts.env } };
        return makeFakeChild({ stdout: JSON.stringify({ network: "signet", tipHeight: 331234, dualVerified: true }) });
      },
    }
  );
  assert.equal(tipRes.ok, true);
  assert.equal(tipRes.tip.tipHeight, 331234);
  assert.ok(tipSeen.args.includes("--require-dual"));
  assert.equal(tipSeen.env.BTC_API_URL, btcOps.DEFAULT_PRIMARY_EXPLORER);
  assert.equal(tipSeen.env.BTC_API_FALLBACK_URL, btcOps.DEFAULT_FALLBACK_EXPLORER);
  assert.equal(tipSeen.env.SWAP_PASSPHRASE, undefined);

  // 2) createBtcSwap (Alice): runs beforeCreate & checkFolderGuard, passes SWAP_PASSPHRASE in env only
  let aliceSeen = null;
  const createdAlice = await btcOps.createBtcSwap(
    {
      btcDir: dir,
      id: "alice-new",
      role: "alice",
      profile: "btc-signet",
      aliceBtcPubkey: PUB_G,
      bobBtcPubkey: PUB_2G,
      aliceNoid: ALICE_NOID,
      bobNoid: BOB_NOID,
      noidAmount: "10",
      btcAmount: "0.001",
      hCreate: "300000",
      locktime: "250000",
    },
    {
      btcDir: dir,
      passphrase: FAKE_PASS,
      swapCliPath: "/fake/swap-cli",
      beforeCreate: async (info) => hooks.push(["beforeCreate", info.swapId, info.role]),
      checkFolderGuard: async (_d, info) => hooks.push(["guard", info.swapId, info.action]),
      spawn: (_bin, args, opts) => {
        aliceSeen = { args, env: { ...opts.env } };
        const outPath = args[args.indexOf("--out") + 1];
        const bundlePath = args[args.indexOf("--bundle") + 1];
        fs.writeFileSync(outPath, JSON.stringify(makeBtcSwapJson({ role: "alice", phase: "created" })), { mode: 0o600 });
        fs.writeFileSync(bundlePath, JSON.stringify({ sats: 100_000, bundle_check: { v: 1 } }), { mode: 0o600 });
        return makeFakeChild({ stdout: JSON.stringify({ role: "alice", phase: "created", p2wsh_address: SIGNET_P2WSH }) });
      },
    }
  );
  assert.equal(createdAlice.ok, true);
  assert.equal(createdAlice.bundleFile, "alice-new.bundle.json");
  assert.equal(aliceSeen.env.SWAP_PASSPHRASE, FAKE_PASS);
  assert.ok(!aliceSeen.args.includes(FAKE_PASS));
  assert.deepEqual(hooks, [
    ["beforeCreate", "alice-new", "alice"],
    ["guard", "alice-new", "create"],
  ]);

  // 3) createBtcSwap (Bob): refuses skipEquivCheckRegtestOnly on btc-signet, accepts bundle JSON object
  await assert.rejects(
    () =>
      btcOps.createBtcSwap(
        {
          btcDir: dir,
          id: "bob-bad-skip",
          role: "bob",
          profile: "btc-signet",
          aliceBtcPubkey: PUB_G,
          bobBtcPubkey: PUB_2G,
          bobNoid: BOB_NOID,
          amountMicronoid: "10000000",
          sats: "100000",
          locktime: "250000",
          bundle: { sats: 100_000 },
          skipEquivCheckRegtestOnly: true,
        },
        { btcDir: dir, swapCliPath: "/fake/swap-cli" }
      ),
    /regtest only/
  );

  let bobTmpBundle = null;
  const createdBob = await btcOps.createBtcSwap(
    {
      btcDir: dir,
      id: "bob-new",
      role: "bob",
      profile: "btc-signet",
      aliceBtcPubkey: PUB_G,
      bobBtcPubkey: PUB_2G,
      bobNoid: BOB_NOID,
      amountMicronoid: "10000000",
      sats: "100000",
      locktime: "250000",
      bundle: { sats: 100_000 },
    },
    {
      btcDir: dir,
      swapCliPath: "/fake/swap-cli",
      spawn: (_bin, args) => {
        bobTmpBundle = args[args.indexOf("--bundle") + 1];
        assert.equal(fs.existsSync(bobTmpBundle), true);
        const outPath = args[args.indexOf("--out") + 1];
        fs.writeFileSync(outPath, JSON.stringify(makeBtcSwapJson({ role: "bob", phase: "created" })), { mode: 0o600 });
        return makeFakeChild({ stdout: JSON.stringify({ role: "bob", equiv_verified: false }) });
      },
    }
  );
  assert.equal(createdBob.ok, true);
  assert.equal(fs.existsSync(bobTmpBundle), false, "temp bundle file must be cleaned up in finally");

  // 4) runBtcVerifyEquiv uses server equivProvePath and rejects Alice swaps
  fs.writeFileSync(path.join(dir, "alice.receipt.bin"), Buffer.from("zk-receipt-bytes"));
  await assert.rejects(
    () => btcOps.runBtcVerifyEquiv({ btcDir: dir, id: "alice-new", receiptFile: "alice.receipt.bin" }, { btcDir: dir }),
    /Bob's BTC swap file/
  );
  let equivSeen = null;
  const eqRes = await btcOps.runBtcVerifyEquiv(
    { btcDir: dir, id: "bob-new", receiptFile: "alice.receipt.bin" },
    {
      btcDir: dir,
      swapCliPath: "/fake/swap-cli",
      equivProvePath: "/trusted/equiv-prove",
      spawn: (_bin, args) => {
        equivSeen = args;
        const sw = args[args.indexOf("--swap") + 1];
        const j = JSON.parse(fs.readFileSync(sw, "utf8"));
        j.equiv_verified = true;
        j.equiv_receipt_sha256 = "aa".repeat(32);
        j.equiv_image_id = btcOps.EQUIV_IMAGE_ID_HEX;
        fs.writeFileSync(sw, JSON.stringify(j, null, 2));
        return makeFakeChild({ stdout: JSON.stringify({ equiv_verified: true, equiv_image_id: btcOps.EQUIV_IMAGE_ID_HEX }) });
      },
    }
  );
  assert.equal(eqRes.ok, true);
  assert.equal(eqRes.swap.equivStatus.validForProfile, true);
  assert.equal(equivSeen[equivSeen.indexOf("--equiv-prove") + 1], "/trusted/equiv-prove");

  // 5) runBtcTick requires dual nodes on signet unless allowSingleNode=true, scrubs URLs in notes
  await assert.rejects(
    () =>
      btcOps.runBtcTick(
        { btcDir: dir, id: "bob-new", noidRpc: "http://127.0.0.1:9601" },
        { btcDir: dir, swapCliPath: "/fake/swap-cli" }
      ),
    /2 distinct/
  );
  const tickRes = await btcOps.runBtcTick(
    {
      btcDir: dir,
      id: "bob-new",
      noidRpc: "http://127.0.0.1:9601",
      allowSingleNode: true,
      write: false,
    },
    {
      btcDir: dir,
      swapCliPath: "/fake/swap-cli",
      spawn: (_bin, args, opts) => {
        assert.equal(opts.env.SWAP_PASSPHRASE, undefined);
        assert.ok(args.includes("--single-node-ok"));
        assert.ok(args.includes("--btc-esplora"));
        return makeFakeChild({
          stdout: JSON.stringify({
            phase_before: "created",
            phase_after: "created",
            action: { action: "wait", reason: "waiting" },
            notes: ["polled https://user:secretpass@mempool.space/signet/api ok"],
          }),
        });
      },
    }
  );
  assert.equal(tickRes.ok, true);
  assert.ok(!tickRes.tick.notes[0].includes("secretpass"));

  // 6) runBtcStatus never passes --print-secret and strips any preimage
  const stRes = await btcOps.runBtcStatus(
    { btcDir: dir, id: "bob-new", requireDual: true },
    {
      btcDir: dir,
      liveJsPath: "/fake/live.js",
      spawn: (_bin, args, opts) => {
        assert.equal(opts.env.SWAP_PASSPHRASE, undefined);
        assert.ok(!args.includes("--print-secret"));
        assert.ok(args.includes("--require-dual"));
        return makeFakeChild({
          stdout: JSON.stringify({
            funded: true,
            confirmations: 4,
            preimageFound: true,
            preimage: "0x" + FAKE_SECRET_HEX,
          }),
        });
      },
    }
  );
  assert.equal(stRes.ok, true);
  assert.equal(stRes.status.preimage, undefined);
  assert.ok(!JSON.stringify(stRes).includes(FAKE_SECRET_HEX));
});

// ------------------------------------------------------------------ 12. Audit regressions (H-1, H-2, M-8, L-2, L-3, L-4, L-5, L-6)

test("H-1: post-broadcast RBF --replace in btc_locked/btc_claimed verifies bip125.replaces, skips intent set, passes --allow-no-intent, and fails closed 409 when unverified", async () => {
  const dir = mkTmp("noid-btc-rbf-");
  const oldTxid = "11".repeat(32);
  const newTxid = "22".repeat(32);
  writeSwap(dir, "bob-locked", {
    role: "bob",
    phase: "btc_locked",
    observed_funding_txid: oldTxid,
    observed_funding_vout: 0,
    pending_intent: null,
  });
  writeSwap(dir, "alice-claimed", {
    role: "alice",
    phase: "btc_claimed",
    observed_funding_txid: oldTxid,
    observed_funding_vout: 0,
    pending_intent: null,
  });
  writeWif(dir, "bob.wif", 0o600);
  writeWif(dir, "alice.wif", 0o600);

  // 1) Bob lock --replace --send in btc_locked with verified bip125.replaces -> skips intent set, passes --allow-no-intent --send
  const calls = [];
  let includeBip125 = true;
  const makeDeps = () => ({
    btcDir: dir,
    passphrase: FAKE_PASS,
    swapCliPath: "/fake/swap-cli",
    liveJsPath: "/fake/live.js",
    spawn: (_bin, args) => {
      calls.push([...args]);
      if (args[0] === "btc" && args[1] === "secret") {
        return makeFakeChild({ stdout: Buffer.from(`0x${FAKE_SECRET_HEX}\n`, "utf8") });
      }
      if (args[0] === "btc" && args[1] === "intent") {
        throw new Error("must NOT call swap-cli btc intent set during post-broadcast RBF --replace");
      }
      const isSend = args.includes("--send");
      return makeFakeChild({
        stdout: JSON.stringify({
          dryRun: !isSend,
          sent: isSend,
          txid: newTxid,
          hex: "0200000001deadbeef",
          rawTx: "0200000001cafebabe",
          ...(includeBip125 ? { bip125: { replaces: oldTxid, oldFee: 300, minFee: 500 } } : {}),
        }),
      });
    },
  });

  const lockRbf = await btcOps.runBtcHtlcAction(
    {
      id: "bob-locked",
      action: "lock",
      keyFile: "bob.wif",
      replace: true,
      txid: oldTxid,
      send: true,
      typedConfirm: "SEND LOCK 0.001 BTC ON SIGNET",
    },
    makeDeps()
  );
  assert.equal(lockRbf.sent, true);
  assert.equal(lockRbf.result.hex, undefined);
  assert.equal(lockRbf.result.rawTx, undefined);
  assert.equal(lockRbf.result.hexWithheld, true);
  assert.equal(calls.length, 2, "must run dry-run then --send without intent set");
  assert.ok(calls[0].includes("--replace") && calls[0].includes("--txid") && !calls[0].includes("--send"));
  assert.ok(calls[1].includes("--replace") && calls[1].includes("--allow-no-intent") && calls[1].includes("--send"));

  // 2) Alice claim --replace --send in btc_claimed with verified bip125.replaces -> skips intent set, passes --allow-no-intent --send
  calls.length = 0;
  const claimRbf = await btcOps.runBtcHtlcAction(
    {
      id: "alice-claimed",
      action: "claim",
      keyFile: "alice.wif",
      to: SIGNET_P2WPKH,
      replace: true,
      send: true,
      typedConfirm: "SEND CLAIM 0.001 BTC ON SIGNET",
    },
    makeDeps()
  );
  assert.equal(claimRbf.sent, true);
  assert.equal(claimRbf.result.hex, undefined);
  assert.equal(claimRbf.result.hexWithheld, true);
  const liveCalls = calls.filter((a) => a[0] === "/fake/live.js");
  assert.equal(liveCalls.length, 2);
  assert.ok(liveCalls[0].includes("claim") && liveCalls[0].includes("--replace") && !liveCalls[0].includes("--send"));
  assert.ok(liveCalls[1].includes("claim") && liveCalls[1].includes("--allow-no-intent") && liveCalls[1].includes("--send"));

  // 3) Fail closed with 409 RBF_TARGET_UNVERIFIED when dry-run omits bip125.replaces (NEVER runs --send!)
  includeBip125 = false;
  for (const [id, action, keyFile, to, confirm] of [
    ["bob-locked", "lock", "bob.wif", undefined, "SEND LOCK 0.001 BTC ON SIGNET"],
    ["alice-claimed", "claim", "alice.wif", SIGNET_P2WPKH, "SEND CLAIM 0.001 BTC ON SIGNET"],
  ]) {
    calls.length = 0;
    await assert.rejects(
      () =>
        btcOps.runBtcHtlcAction(
          { id, action, keyFile, to, replace: true, send: true, typedConfirm: confirm },
          makeDeps()
        ),
      (err) => err && err.status === 409 && err.code === "RBF_TARGET_UNVERIFIED" && err.maybeSent === false
    );
    assert.equal(calls.some((a) => a.includes("--send")), false, "must never broadcast when bip125.replaces is missing");
  }
});

test("H-2 & L-3: refund dry-run/send withholds hex & rawTx; claim pre-intent dry-run error suppresses res.stdout", async () => {
  const dir = mkTmp("noid-btc-h2-l3-");
  writeSwap(dir, "bob-ref", { role: "bob", phase: "btc_locked" });
  writeSwap(dir, "alice-pre", { role: "alice", phase: "btc_locked" });
  writeWif(dir, "bob.wif", 0o600);
  writeWif(dir, "alice.wif", 0o600);

  // H-2: refund dry-run withholds hex and rawTx
  const refRes = await btcOps.runBtcHtlcAction(
    { id: "bob-ref", action: "refund", keyFile: "bob.wif", to: SIGNET_P2WPKH },
    {
      btcDir: dir,
      liveJsPath: "/fake/live.js",
      spawn: () =>
        makeFakeChild({
          stdout: JSON.stringify({
            dryRun: true,
            sent: false,
            txid: "33".repeat(32),
            hex: "0200000001refundhex",
            rawTx: "0200000001refundraw",
          }),
        }),
    }
  );
  assert.equal(refRes.result.hex, undefined);
  assert.equal(refRes.result.rawTx, undefined);
  assert.equal(refRes.result.hexWithheld, true);
  assert.ok(!JSON.stringify(refRes).includes("refundhex"));
  assert.ok(!JSON.stringify(refRes).includes("refundraw"));

  // L-3: claim pre-intent dry-run error with empty stderr and sensitive stdout MUST suppress stdout
  const secretCanary = "CLAIM_STDOUT_LEAK_CANARY_XYZ";
  await assert.rejects(
    () =>
      btcOps.runBtcHtlcAction(
        {
          id: "alice-pre",
          action: "claim",
          keyFile: "alice.wif",
          to: SIGNET_P2WPKH,
          send: true,
          typedConfirm: "SEND CLAIM 0.001 BTC ON SIGNET",
        },
        {
          btcDir: dir,
          passphrase: FAKE_PASS,
          swapCliPath: "/fake/swap-cli",
          liveJsPath: "/fake/live.js",
          spawn: (_bin, args) => {
            if (args[0] === "btc" && args[1] === "secret") {
              return makeFakeChild({ stdout: Buffer.from(`0x${FAKE_SECRET_HEX}\n`, "utf8") });
            }
            return makeFakeChild({ code: 1, stderr: "", stdout: `${secretCanary} ${FAKE_SECRET_HEX}` });
          },
        }
      ),
    (err) => {
      assert.equal(err.status, 400);
      assert.ok(!err.message.includes(secretCanary), "claim pre-intent error must suppress stdout");
      assert.ok(!err.message.includes(FAKE_SECRET_HEX));
      return true;
    }
  );
});

test("L-2, L-4, L-5, L-6, M-8: public txid preservation, 5800 fee default, Alice sanitized bundleJson, fd-based readBtcSwapPublic, and walletConfigured capability", async () => {
  const dir = mkTmp("noid-btc-low-fixes-");
  const pubTx1 = "ab".repeat(32);
  const pubTx2 = "cd".repeat(32);
  const pubTx3 = "ef".repeat(32);
  const rawSecretHex = "55".repeat(32);

  // L-2: public txids preserved in pendingIntent.note and history[].event, while arbitrary/secret hex & URLs stay redacted
  const swapObj = makeBtcSwapJson({
    role: "bob",
    phase: "btc_claimed",
    revealed_secret_hex: rawSecretHex,
    pending_intent: { kind: "lock_btc", created_at: 1700000100, note: `txid:${pubTx1}` },
  });
  swapObj.history = [
    { at: 1700000002, event: `noid_claim_submitted:${pubTx2}`, from: "btc_claimed", to: "btc_claimed" },
    { at: 1700000003, event: `noid_recovery_ambiguous:${pubTx3}`, from: "btc_claimed", to: "btc_claimed" },
    { at: 1700000004, event: `txid:${rawSecretHex}`, from: "btc_claimed", to: "btc_claimed" },
    { at: 1700000005, event: `secret:${"99".repeat(32)} https://u:p@host.example/secret`, from: "btc_claimed", to: "btc_claimed" },
  ];
  const fTx = path.join(dir, "txid-preserve.btc.json");
  fs.writeFileSync(fTx, JSON.stringify(swapObj, null, 2), { mode: 0o600 });
  const pub = btcOps.readBtcSwapPublic(fTx);
  assert.equal(pub.pendingIntent.note, `txid:${pubTx1}`);
  assert.equal(pub.history[0].event, `noid_claim_submitted:${pubTx2}`);
  assert.equal(pub.history[1].event, `noid_recovery_ambiguous:${pubTx3}`);
  assert.ok(!pub.history[2].event.includes(rawSecretHex), "revealed_secret_hex must never be preserved even if txid-tagged");
  assert.ok(pub.history[3].event.includes("<redacted-hex>") && !pub.history[3].event.includes("99".repeat(32)));
  assert.ok(!pub.history[3].event.includes("u:p@"));

  // L-6: readBtcSwapPublic reads via openSync + fstatSync + closeSync and falls back cleanly on minimal fs mock
  let opened = false;
  let fstated = false;
  let closed = false;
  const trackedFs = {
    lstatSync: (p) => fs.lstatSync(p),
    openSync: (p, flags) => {
      opened = true;
      return fs.openSync(p, flags);
    },
    fstatSync: (fd) => {
      fstated = true;
      return fs.fstatSync(fd);
    },
    readFileSync: (fdOrPath, enc) => fs.readFileSync(fdOrPath, enc),
    closeSync: (fd) => {
      closed = true;
      return fs.closeSync(fd);
    },
  };
  const pubViaFd = btcOps.readBtcSwapPublic(fTx, { fs: trackedFs });
  assert.equal(pubViaFd.id, "txid-preserve");
  assert.equal(opened && fstated && closed, true, "must use openSync + fstatSync + closeSync");

  // TOCTOU oversize caught by fstatSync still closes fd
  let toctouClosed = false;
  assert.throws(
    () =>
      btcOps.readBtcSwapPublic(fTx, {
        fs: {
          lstatSync: () => ({ isSymbolicLink: () => false, isFile: () => true, size: 100 }),
          openSync: () => 42,
          fstatSync: () => ({ isFile: () => true, size: 2 * 1024 * 1024 }),
          readFileSync: () => {
            throw new Error("must not read oversize fd");
          },
          closeSync: () => {
            toctouClosed = true;
          },
        },
      }),
    /maximum allowed size/
  );
  assert.equal(toctouClosed, true);

  // Fallback when mock fs lacks openSync/fstatSync
  const minimalFs = {
    lstatSync: (p) => fs.lstatSync(p),
    readFileSync: (p, enc) => fs.readFileSync(p, enc),
  };
  assert.equal(btcOps.readBtcSwapPublic(fTx, { fs: minimalFs }).id, "txid-preserve");

  // L-4 + L-5: DEFAULT_FEE_ESTIMATE_MICRONOID === "5800" & Alice createBtcSwap returns sanitized public bundleJson
  assert.equal(btcOps.DEFAULT_FEE_ESTIMATE_MICRONOID, "5800");
  let feeArgSeen = null;
  const aliceSmall = await btcOps.createBtcSwap(
    {
      btcDir: dir,
      id: "alice-small",
      role: "alice",
      profile: "btc-signet",
      aliceBtcPubkey: PUB_G,
      bobBtcPubkey: PUB_2G,
      aliceNoid: ALICE_NOID,
      bobNoid: BOB_NOID,
      noidAmount: "0.02",
      btcAmount: "0.001",
      hCreate: "300000",
      locktime: "250000",
    },
    {
      btcDir: dir,
      passphrase: FAKE_PASS,
      swapCliPath: "/fake/swap-cli",
      spawn: (_bin, args) => {
        feeArgSeen = args[args.indexOf("--fee-estimate") + 1];
        const outPath = args[args.indexOf("--out") + 1];
        const bundlePath = args[args.indexOf("--bundle") + 1];
        fs.writeFileSync(outPath, JSON.stringify(makeBtcSwapJson({ role: "alice", phase: "created" })), { mode: 0o600 });
        // Inject rogue secret keys into bundle file to verify strict public projection strips them!
        fs.writeFileSync(
          bundlePath,
          JSON.stringify({
            profile: "btc-signet",
            network: "signet",
            sats: 100000,
            hashlock: "0x" + "ab".repeat(32),
            contract_opening_hex: "aa".repeat(40),
            bundle_check: { v: 1, sha256: "bb".repeat(32), opening_hex_len: 80, secret: "ROGUE" },
            sealed_secret: "MUST_BE_STRIPPED",
            preimage: FAKE_SECRET_HEX,
            wif: FAKE_SIGNET_WIF,
          }),
          { mode: 0o600 }
        );
        return makeFakeChild({ stdout: JSON.stringify({ role: "alice", phase: "created" }) });
      },
    }
  );
  assert.equal(feeArgSeen, "5800");
  assert.equal(typeof aliceSmall.bundleJson, "string");
  const parsedBundle = JSON.parse(aliceSmall.bundleJson);
  assert.equal(parsedBundle.profile, "btc-signet");
  assert.equal(parsedBundle.sats, 100000);
  assert.equal(parsedBundle.contract_opening_hex, "aa".repeat(40));
  assert.deepEqual(parsedBundle.bundle_check, { v: 1, sha256: "bb".repeat(32), opening_hex_len: 80 });
  assert.equal(parsedBundle.sealed_secret, undefined);
  assert.equal(parsedBundle.preimage, undefined);
  assert.equal(parsedBundle.wif, undefined);
  assert.ok(!aliceSmall.bundleJson.includes("MUST_BE_STRIPPED"));
  assert.ok(!aliceSmall.bundleJson.includes(FAKE_SECRET_HEX));
  assert.ok(!aliceSmall.bundleJson.includes(FAKE_SIGNET_WIF));
  assert.ok(!aliceSmall.bundleJson.includes("ROGUE"));

  // M-8: getCapabilities exposes walletConfigured
  assert.equal(btcOps.getCapabilities(dir, {}).walletConfigured, false);
  assert.equal(btcOps.getCapabilities(dir, { walletPath: "/tmp/wallet.json" }).walletConfigured, true);
});

// ------------------------------------------------------------------ 13. Live Signet E2E regression: no lock outpoint yet

test("live Signet E2E: status/claim on a swap with no recorded lock outpoint return a plain 409 NO_LOCK_OUTPOINT, not raw live.js text", async () => {
  const dir = mkTmp("noid-btc-no-outpoint-");
  writeSwap(dir, "alice-unlocked", { role: "alice", phase: "btc_locked" });
  writeSwap(dir, "alice-observed", {
    role: "alice",
    phase: "btc_locked",
    observed_funding_txid: "ab".repeat(32),
    observed_funding_vout: 0,
  });
  writeWif(dir, "alice.wif", 0o600);
  const missingTxid = () =>
    makeFakeChild({ stderr: "error: missing required --txid\n", code: 1 });
  const deps = { btcDir: dir, liveJsPath: "/fake/live.js", spawn: missingTxid, passphrase: FAKE_PASS };

  // status, nothing known: friendly 409
  await assert.rejects(
    () => btcOps.runBtcStatus({ btcDir: dir, id: "alice-unlocked" }, deps),
    (e) => {
      assert.equal(e.status, 409);
      assert.equal(e.code, "NO_LOCK_OUTPOINT");
      assert.match(e.message, /No Bitcoin lock outpoint is known/);
      assert.ok(!/--txid/.test(e.message), "raw CLI flag text must not reach the Desktop user");
      return true;
    }
  );

  // an explicit lock was given: the error is NOT remapped (a real CLI complaint stays visible)
  await assert.rejects(
    () => btcOps.runBtcStatus({ btcDir: dir, id: "alice-unlocked", lock: `${"cd".repeat(32)}:1` }, deps),
    (e) => e.code !== "NO_LOCK_OUTPOINT" && /missing required --txid/.test(e.message)
  );

  // the swap file already records the outpoint: not remapped either
  await assert.rejects(
    () => btcOps.runBtcStatus({ btcDir: dir, id: "alice-observed" }, deps),
    (e) => e.code !== "NO_LOCK_OUTPOINT"
  );

  // an unrelated live.js failure keeps its own message and status
  await assert.rejects(
    () =>
      btcOps.runBtcStatus(
        { btcDir: dir, id: "alice-unlocked" },
        { ...deps, spawn: () => makeFakeChild({ stderr: "error: tip is stale\n", code: 1 }) }
      ),
    (e) => e.code !== "NO_LOCK_OUTPOINT" && /tip is stale/.test(e.message)
  );

  // claim dry-run through the action route maps the same way and never reports a send
  await assert.rejects(
    () =>
      btcOps.runBtcHtlcAction(
        { id: "alice-unlocked", action: "claim", keyFile: "alice.wif", to: SIGNET_P2WPKH },
        {
          ...deps,
          spawn: (_bin, args) =>
            args.some((a) => String(a).endsWith("secret.hex")) || args.includes("claim")
              ? missingTxid()
              : makeFakeChild({ stdout: FAKE_SECRET_HEX + "\n" }),
        }
      ),
    (e) => e.status === 409 && e.code === "NO_LOCK_OUTPOINT" && e.maybeSent === false
  );

  // `lock --replace` with no --txid is a different complaint (the funding to replace): never remapped to the lock-outpoint text
  writeSwap(dir, "bob-replace", { role: "bob", phase: "btc_locked" });
  writeWif(dir, "bob.wif", 0o600);
  await assert.rejects(
    () =>
      btcOps.runBtcHtlcAction(
        { id: "bob-replace", action: "lock", keyFile: "bob.wif", replace: true },
        { ...deps, spawn: missingTxid }
      ),
    (e) => e.code !== "NO_LOCK_OUTPOINT" && /missing required --txid/.test(e.message)
  );
});

// ------------------------------------------------------------------ 12. equiv-prove default path + local-path scrubbing

const TEST_REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const EQUIV_EXE = process.platform === "win32" ? "equiv-prove.exe" : "equiv-prove";

test("resolveDefaultEquivProve looks in equiv/zkvm/target (not equiv/target) and keeps the NO1D_DEV_EQUIV_PROVE override", () => {
  const saved = process.env.NO1D_DEV_EQUIV_PROVE;
  delete process.env.NO1D_DEV_EQUIV_PROVE;
  try {
    const zkvmRelease = path.join(TEST_REPO_ROOT, "equiv", "zkvm", "target", "release", EQUIV_EXE);
    const zkvmDebug = path.join(TEST_REPO_ROOT, "equiv", "zkvm", "target", "debug", EQUIV_EXE);
    const staleRelease = path.join(TEST_REPO_ROOT, "equiv", "target", "release", EQUIV_EXE);

    const only = (...present) => ({ existsSync: (p) => present.includes(p) });
    assert.equal(btcOps.resolveDefaultEquivProve(only(zkvmRelease, zkvmDebug)), zkvmRelease, "release wins");
    assert.equal(btcOps.resolveDefaultEquivProve(only(zkvmDebug)), zkvmDebug, "debug fallback");
    assert.equal(btcOps.resolveDefaultEquivProve(only(staleRelease)), zkvmRelease, "the old equiv/target path is never used");
    assert.equal(btcOps.resolveDefaultEquivProve(only()), zkvmRelease, "nothing built: the (missing) release path is reported");

    process.env.NO1D_DEV_EQUIV_PROVE = "/override/equiv-prove";
    assert.equal(btcOps.resolveDefaultEquivProve(only(zkvmRelease)), "/override/equiv-prove");
  } finally {
    if (saved === undefined) delete process.env.NO1D_DEV_EQUIV_PROVE;
    else process.env.NO1D_DEV_EQUIV_PROVE = saved;
  }
});

test("scrubLocalPaths replaces labelled paths (longest first, realpath and separator variants) and ignores roots and relative paths", () => {
  const dir = mkTmp();
  const file = path.join(dir, "x.btc.json");
  fs.writeFileSync(file, "{}");
  const real = fs.realpathSync(dir);
  const text = `bad ${file} in ${dir} / ${path.join(real, "x.btc.json")} and ${dir.replace(/\//g, "\\")}`;
  const out = btcOps.scrubLocalPaths(text, [
    { path: dir, label: "<btc-dir>" },
    { path: file, label: "<swap>" },
    { path: "/", label: "<root>" },
    { path: "relative/dir", label: "<rel>" },
    { path: "", label: "<empty>" },
  ]);
  assert.ok(!out.includes(dir) && !out.includes(real), out);
  assert.ok(out.includes("<swap>") && out.includes("<btc-dir>"), out);
  assert.ok(!out.includes("<root>") && !out.includes("<rel>") && !out.includes("<empty>"), out);
  assert.equal(btcOps.scrubLocalPaths("a/b/c", [{ path: "/", label: "<root>" }]), "a/b/c");
});

function assertNoHostPaths(message, forbidden) {
  for (const f of forbidden) {
    if (typeof f === "string" && f.length > 3) assert.ok(!message.includes(f), `leaked ${f} in: ${message}`);
  }
  assert.ok(!message.includes(os.tmpdir()), `leaked tmpdir in: ${message}`);
  assert.ok(!message.includes(TEST_REPO_ROOT), `leaked repo root in: ${message}`);
}

test("runBtcVerifyEquiv never leaks absolute local paths when the verifier rejects a tampered receipt", async () => {
  const dir = mkTmp();
  writeSwap(dir, "bob-tamper", { role: "bob", phase: "created" });
  const swapPath = fs.realpathSync(path.join(dir, "bob-tamper.btc.json"));
  const equivProvePath = "/opt/private-home/bin/equiv-prove";
  const swapCliPath = "/opt/private-home/bin/swap-cli";
  const seenReceipts = [];
  const spawn = (_bin, args) => {
    const receipt = args[args.indexOf("--receipt") + 1];
    seenReceipts.push(receipt);
    assert.ok(receipt.startsWith(os.tmpdir()) || receipt.startsWith(fs.realpathSync(os.tmpdir())));
    return makeFakeChild({
      code: 1,
      stderr:
        `error: receipt ${receipt} rejected by ${args[args.indexOf("--equiv-prove") + 1]}: ` +
        `journal mismatch (swap ${args[args.indexOf("--swap") + 1]}, cwd ${dir}, tmp ${os.tmpdir()}, ` +
        `repo ${path.join(TEST_REPO_ROOT, "swap-cli", "target", "release", "swap-cli")})`,
    });
  };

  await assert.rejects(
    () =>
      btcOps.runBtcVerifyEquiv(
        { btcDir: dir, id: "bob-tamper", receiptBase64: Buffer.from("tampered-receipt").toString("base64") },
        { btcDir: dir, swapCliPath, equivProvePath, spawn }
      ),
    (e) => {
      assert.equal(e.status, 400);
      assert.match(e.message, /swap-cli btc verify-equiv failed \(exit 1\)/);
      assert.match(e.message, /journal mismatch/);
      assert.ok(e.message.includes("<receipt>") && e.message.includes("equiv-prove") && e.message.includes("<swap>"), e.message);
      assertNoHostPaths(e.message, [dir, fs.realpathSync(dir), swapPath, equivProvePath, swapCliPath, seenReceipts[0]]);
      return true;
    }
  );
  assert.equal(fs.existsSync(seenReceipts[0]), false, "temp receipt is cleaned up");

  // a receipt that lives inside the swap folder (receipt_file) is scrubbed the same way
  fs.writeFileSync(path.join(dir, "r.bin"), Buffer.from("tampered"));
  await assert.rejects(
    () =>
      btcOps.runBtcVerifyEquiv(
        { btcDir: dir, id: "bob-tamper", receiptFile: "r.bin" },
        { btcDir: dir, swapCliPath, equivProvePath, spawn }
      ),
    (e) => {
      assert.ok(e.message.includes("<receipt>"), e.message);
      assertNoHostPaths(e.message, [dir, fs.realpathSync(dir), equivProvePath]);
      return true;
    }
  );

  // a missing prover (spawn failure) also names no absolute path
  await assert.rejects(
    () =>
      btcOps.runBtcVerifyEquiv(
        { btcDir: dir, id: "bob-tamper", receiptFile: "r.bin" },
        {
          btcDir: dir,
          swapCliPath,
          equivProvePath,
          spawn: () => makeFakeChild({ error: Object.assign(new Error(`spawn ${swapCliPath} ENOENT`), { code: "ENOENT" }) }),
        }
      ),
    (e) => {
      assert.equal(e.status, 500);
      assert.ok(e.message.includes("swap-cli"), e.message);
      assertNoHostPaths(e.message, [swapCliPath]);
      return true;
    }
  );
});

test("createBtcSwap (Bob) never leaks absolute local paths when new-bob rejects a tampered receipt", async () => {
  const dir = mkTmp();
  const equivProvePath = "/opt/private-home/bin/equiv-prove";
  const swapCliPath = "/opt/private-home/bin/swap-cli";
  const seen = {};
  await assert.rejects(
    () =>
      btcOps.createBtcSwap(
        {
          btcDir: dir,
          id: "bob-tamper-new",
          role: "bob",
          profile: "btc-signet",
          aliceBtcPubkey: PUB_G,
          bobBtcPubkey: PUB_2G,
          bobNoid: BOB_NOID,
          amountMicronoid: "10000000",
          sats: "100000",
          locktime: "250000",
          bundle: { sats: 100_000 },
          receiptBase64: Buffer.from("tampered-receipt").toString("base64"),
        },
        {
          btcDir: dir,
          swapCliPath,
          equivProvePath,
          spawn: (_bin, args) => {
            seen.bundle = args[args.indexOf("--bundle") + 1];
            seen.receipt = args[args.indexOf("--receipt") + 1];
            seen.out = args[args.indexOf("--out") + 1];
            assert.equal(args[args.indexOf("--equiv-prove") + 1], equivProvePath);
            return makeFakeChild({
              code: 1,
              stderr: `receipt ${seen.receipt} (bundle ${seen.bundle}) failed ${equivProvePath}; wrote nothing to ${seen.out} in ${dir}`,
            });
          },
        }
      ),
    (e) => {
      assert.equal(e.status, 400);
      assert.match(e.message, /swap-cli btc new-bob failed \(exit 1\)/);
      for (const label of ["<receipt>", "<bundle>", "<swap>", "equiv-prove"]) assert.ok(e.message.includes(label), `${label} missing: ${e.message}`);
      assertNoHostPaths(e.message, [dir, fs.realpathSync(dir), seen.bundle, seen.receipt, seen.out, equivProvePath]);
      return true;
    }
  );
  assert.equal(fs.existsSync(seen.receipt), false, "temp receipt is cleaned up");
  assert.equal(fs.existsSync(seen.bundle), false, "temp bundle is cleaned up");
});

// ------------------------------------------------------------------ 14. Audit 6B regressions (HIGH-1, MEDIUM-1, MEDIUM-2, MEDIUM-3)

test("Audit 6B HIGH-1 & MEDIUM-1: explorerHostIdentity dedup, trailing-dot refusal, percent/backslash refusal, and mainnet host/path guards", () => {
  // HIGH-1: trailing-dot hostnames refused with 400
  for (const dotted of [
    "https://mempool.space./api",
    "https://mempool.space../api",
    "https://mempool.space./signet/api",
  ]) {
    const net = dotted.includes("/signet/") ? "signet" : "mainnet";
    assert.throws(
      () => btcOps.validateBtcExplorerUrl(dotted, net),
      (e) => e && e.status === 400 && /trailing dot/i.test(e.message),
      dotted
    );
  }

  // HIGH-1: non-loopback same-host different-port and IPv4-mapped IPv6 dedup refused in validateBtcExplorers
  assert.throws(
    () =>
      btcOps.validateBtcExplorers({
        network: "mainnet",
        apiUrl: "https://mempool.space/api",
        apiFallbackUrl: "https://mempool.space:8443/api",
      }),
    (e) => e && e.status === 400 && /distinct explorer hosts/i.test(e.message)
  );
  assert.throws(
    () =>
      btcOps.validateBtcExplorers({
        network: "mainnet",
        apiUrl: "https://192.0.2.10/api",
        apiFallbackUrl: "https://[::ffff:192.0.2.10]/api",
      }),
    (e) => e && e.status === 400 && /distinct explorer hosts/i.test(e.message)
  );
  assert.throws(
    () =>
      btcOps.validateBtcExplorers({
        network: "signet",
        apiUrl: "https://mempool.space/signet/api",
        apiFallbackUrl: "https://mempool.space:8443/signet/api",
        requireDual: true,
      }),
    (e) => e && e.status === 400 && /distinct explorer hosts/i.test(e.message)
  );

  // HIGH-1: loopback multi-port mock servers stay distinct
  const loopSignet = btcOps.validateBtcExplorers({
    network: "signet",
    apiUrl: "http://127.0.0.1:8080/signet/api",
    apiFallbackUrl: "http://127.0.0.1:8081/signet/api",
    requireDual: true,
  });
  assert.equal(loopSignet.primary, "http://127.0.0.1:8080/signet/api");
  assert.equal(loopSignet.fallback, "http://127.0.0.1:8081/signet/api");
  const loopMain = btcOps.validateBtcExplorers({
    network: "mainnet",
    apiUrl: "http://127.0.0.1:9080/api",
    apiFallbackUrl: "http://127.0.0.1:9081/api",
  });
  assert.equal(loopMain.primary, "http://127.0.0.1:9080/api");
  assert.equal(loopMain.fallback, "http://127.0.0.1:9081/api");

  // MEDIUM-1: any `%` in pathname and backslashes refused (400)
  for (const encoded of [
    "https://mempool.space/%73ignet/api",
    "https://mempool.space/api%2ftest",
    "https://mempool.space/signet/%20api",
    "https://mempool.space/api\\signet",
  ]) {
    const net = encoded.includes("/signet/") ? "signet" : "mainnet";
    assert.throws(
      () => btcOps.validateBtcExplorerUrl(encoded, net),
      (e) => e && e.status === 400,
      encoded
    );
  }

  // MEDIUM-1: non-mainnet path segments and hostname labels refused on mainnet with NON_MAINNET_EXPLORER
  for (const nonMain of [
    "https://signet.mempool.space/api",
    "https://mutinynet.com/api",
    "https://esplora.mutinynet.com/api",
    "https://testnet.blockstream.info/api",
    "https://mempool.space/testnet3/api",
    "https://blockstream.info/liquidtestnet/api",
  ]) {
    assert.throws(
      () => btcOps.validateBtcExplorerUrl(nonMain, "mainnet"),
      (e) => e && e.status === 400 && e.code === "NON_MAINNET_EXPLORER",
      nonMain
    );
  }
});

test("Audit 6B MEDIUM-2: runBtcHtlcAction refuses allowNoIntent=true on btc-mainnet for lock, claim, and refund", async () => {
  const dir = mkTmp("noid-btc-6b-m2-");
  const MAINNET_P2WPKH = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
  writeSwap(dir, "main-bob", { role: "bob", profile: "btc-mainnet", phase: "noid_funded" });
  writeSwap(dir, "main-alice", {
    role: "alice",
    profile: "btc-mainnet",
    phase: "btc_locked",
    observed_funding_txid: "aa".repeat(32),
    observed_funding_vout: 0,
  });
  writeWif(dir, "main.wif", 0o600);

  let spawned = 0;
  const deps = {
    btcDir: dir,
    passphrase: FAKE_PASS,
    swapCliPath: "/fake/swap-cli",
    liveJsPath: "/fake/live.js",
    spawn: () => {
      spawned += 1;
      return makeFakeChild({ stdout: "{}" });
    },
  };

  for (const req of [
    { btcDir: dir, id: "main-bob", action: "lock", keyFile: "main.wif", allowNoIntent: true },
    { btcDir: dir, id: "main-alice", action: "claim", keyFile: "main.wif", to: MAINNET_P2WPKH, allowNoIntent: true },
    { btcDir: dir, id: "main-bob", action: "refund", keyFile: "main.wif", to: MAINNET_P2WPKH, allowNoIntent: true },
  ]) {
    await assert.rejects(
      () => btcOps.runBtcHtlcAction(req, deps),
      (e) => e && e.status === 400 && /forbids --allow-no-intent/i.test(e.message),
      req.action
    );
  }
  assert.equal(spawned, 0, "allowNoIntent=true on btc-mainnet must refuse before spawning");
});

test("Audit 6B MEDIUM-3: createBtcSwap without h_create on btc-mainnet requires dual corroborated noidRpc + noidRpc2", async () => {
  const dir = mkTmp("noid-btc-6b-m3-");
  const baseParams = {
    btcDir: dir,
    role: "alice",
    profile: "btc-mainnet",
    aliceBtcPubkey: PUB_G,
    bobBtcPubkey: PUB_2G,
    aliceNoid: ALICE_NOID,
    bobNoid: BOB_NOID,
    amountMicronoid: "10000000",
    sats: "100000",
    locktime: "900000",
  };

  const makeMockFetch = (tipsByUrl) => async (url) => {
    const tip = tipsByUrl[url];
    if (tip === undefined) throw new Error(`unexpected fetch url ${url}`);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: tip }),
    };
  };

  // 1) Single-node noidRpc without noidRpc2 is refused (400) on btc-mainnet
  await assert.rejects(
    () =>
      btcOps.createBtcSwap(
        { ...baseParams, id: "m3-single", noidRpc: "https://n1.example.com" },
        {
          btcDir: dir,
          passphrase: FAKE_PASS,
          swapCliPath: "/fake/swap-cli",
          fetch: makeMockFetch({ "https://n1.example.com": 300_000 }),
        }
      ),
    (e) => e && e.status === 400 && /2 distinct Parano1d RPC/i.test(e.message)
  );

  // 2) Same-host different-port pair is refused (400)
  await assert.rejects(
    () =>
      btcOps.createBtcSwap(
        {
          ...baseParams,
          id: "m3-samehost",
          noidRpc: "https://n1.example.com:8443",
          noidRpc2: "https://n1.example.com:9443",
        },
        {
          btcDir: dir,
          passphrase: FAKE_PASS,
          swapCliPath: "/fake/swap-cli",
          fetch: makeMockFetch({}),
        }
      ),
    (e) => e && e.status === 400 && /distinct/i.test(e.message)
  );

  // 3) Divergent tips (|tip1 - tip2| > 2) refused (502 RPC_TIP_DIVERGENCE)
  await assert.rejects(
    () =>
      btcOps.createBtcSwap(
        {
          ...baseParams,
          id: "m3-diverge",
          noidRpc: "https://n1.example.com",
          noidRpc2: "https://n2.example.com",
          remoteNoidAck: true,
        },
        {
          btcDir: dir,
          passphrase: FAKE_PASS,
          swapCliPath: "/fake/swap-cli",
          fetch: makeMockFetch({
            "https://n1.example.com": 300_000,
            "https://n2.example.com": 300_005,
          }),
        }
      ),
    (e) => e && e.status === 502 && e.code === "RPC_TIP_DIVERGENCE"
  );

  // 4) Corroborated tips within 2 blocks pass conservative Math.min(tip1, tip2) as --h-create
  let seenMainArgs = null;
  const okMain = await btcOps.createBtcSwap(
    {
      ...baseParams,
      id: "m3-ok-main",
      noidRpc: "https://n1.example.com",
      noidRpc2: "https://n2.example.com",
      remoteNoidAck: true,
    },
    {
      btcDir: dir,
      passphrase: FAKE_PASS,
      swapCliPath: "/fake/swap-cli",
      fetch: makeMockFetch({
        "https://n1.example.com": 300_002,
        "https://n2.example.com": 300_000,
      }),
      spawn: (_bin, args) => {
        seenMainArgs = args;
        const outPath = args[args.indexOf("--out") + 1];
        const bundlePath = args[args.indexOf("--bundle") + 1];
        fs.writeFileSync(outPath, JSON.stringify(makeBtcSwapJson({ role: "alice", profile: "btc-mainnet" })));
        fs.writeFileSync(bundlePath, JSON.stringify({ sats: 100_000 }));
        return makeFakeChild({ stdout: JSON.stringify({ ok: true }) });
      },
    }
  );
  assert.equal(okMain.ok, true);
  assert.equal(seenMainArgs[seenMainArgs.indexOf("--h-create") + 1], "300000");

  // 5) Non-mainnet (btc-signet) keeps single-node convenience when noidRpc2 is omitted
  let seenSignetArgs = null;
  const okSignet = await btcOps.createBtcSwap(
    {
      ...baseParams,
      id: "m3-ok-signet",
      profile: "btc-signet",
      locktime: "250000",
      noidRpc: "http://127.0.0.1:9601",
    },
    {
      btcDir: dir,
      passphrase: FAKE_PASS,
      swapCliPath: "/fake/swap-cli",
      fetch: makeMockFetch({ "http://127.0.0.1:9601": 310_000 }),
      spawn: (_bin, args) => {
        seenSignetArgs = args;
        const outPath = args[args.indexOf("--out") + 1];
        const bundlePath = args[args.indexOf("--bundle") + 1];
        fs.writeFileSync(outPath, JSON.stringify(makeBtcSwapJson({ role: "alice", profile: "btc-signet" })));
        fs.writeFileSync(bundlePath, JSON.stringify({ sats: 100_000 }));
        return makeFakeChild({ stdout: JSON.stringify({ ok: true }) });
      },
    }
  );
  assert.equal(okSignet.ok, true);
  assert.equal(seenSignetArgs[seenSignetArgs.indexOf("--h-create") + 1], "310000");
});

test("NEW-HIGH-1 regression: local-primary + remote-second-opinion Parano1d mode succeeds on BTC create/tick/claim, while rejecting IP/same-host secondary", async () => {
  const dir = mkTmp("noid-btc-local-backup-");
  const LOCAL_NOID = "http://127.0.0.1:9601";
  const BACKUP_NOID = "https://backup.example.org";

  // Rejects https://127.0.0.1:9601 (same loopback host:port) and https://10.0.0.1:9601 (IP literal) as secondary
  assert.throws(
    () => btcOps.validateRpcPair({ profile: "btc-mainnet", rpc: LOCAL_NOID, rpc2: "https://127.0.0.1:9601", label: "Parano1d" }),
    (e) => e && e.status === 400 && /distinct/i.test(e.message)
  );
  assert.throws(
    () => btcOps.validateRpcPair({ profile: "btc-mainnet", rpc: LOCAL_NOID, rpc2: "https://10.0.0.1:9601", label: "Parano1d" }),
    (e) => e && e.status === 400 && /IP address/i.test(e.message)
  );

  // Accepts local primary + valid public HTTPS secondary without triggering remoteNoid=true
  const checked = btcOps.validateRpcPair({ profile: "btc-mainnet", rpc: LOCAL_NOID, rpc2: BACKUP_NOID, label: "Parano1d" });
  assert.deepEqual(checked.urls, [LOCAL_NOID, BACKUP_NOID]);
  assert.equal(checked.remoteNoid, false);
  assert.equal(checked.noidRpc2IsRemote, true);

  // Create above REMOTE_CAPS (0.02 BTC = 2,000,000 sats > 0.005 BTC) succeeds with local primary + remote secondary & NO remoteNoidAck!
  const mockFetch = async (url) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: url === LOCAL_NOID ? 300001 : 300000 }),
  });
  const created = await btcOps.createBtcSwap(
    {
      btcDir: dir,
      id: "local-plus-backup-btc",
      role: "alice",
      profile: "btc-mainnet",
      aliceBtcPubkey: PUB_G,
      bobBtcPubkey: PUB_2G,
      aliceNoid: ALICE_NOID,
      bobNoid: BOB_NOID,
      amountMicronoid: "100000000",
      sats: "2000000", // 0.02 BTC (> 0.005 BTC remote cap, allowed because primary is local!)
      locktime: "900000",
      noidRpc: LOCAL_NOID,
      noidRpc2: BACKUP_NOID,
    },
    {
      btcDir: dir,
      passphrase: FAKE_PASS,
      swapCliPath: "/fake/swap-cli",
      fetch: mockFetch,
      spawn: (_bin, args) => {
        const outPath = args[args.indexOf("--out") + 1];
        const bundlePath = args[args.indexOf("--bundle") + 1];
        fs.writeFileSync(
          outPath,
          JSON.stringify(makeBtcSwapJson({ role: "alice", profile: "btc-mainnet", sats: "2000000" }))
        );
        fs.writeFileSync(bundlePath, JSON.stringify({ sats: 2_000_000 }));
        return makeFakeChild({ stdout: JSON.stringify({ ok: true }) });
      },
    }
  );
  assert.equal(created.ok, true);

  // Tick with local primary + remote secondary succeeds on the 0.02 BTC swap
  const tickRes = await btcOps.runBtcTick(
    {
      btcDir: dir,
      id: "local-plus-backup-btc",
      noidRpc: LOCAL_NOID,
      noidRpc2: BACKUP_NOID,
      btcEsplora: "https://mempool.space/api",
      btcEsplora2: "https://blockstream.info/api",
    },
    {
      btcDir: dir,
      passphrase: FAKE_PASS,
      swapCliPath: "/fake/swap-cli",
      spawn: () => makeFakeChild({ stdout: JSON.stringify({ ok: true, phase: "created" }) }),
    }
  );
  assert.equal(tickRes.ok, true);

  // Claim (dry-run refund_noid for Alice) with local primary + remote secondary succeeds
  const walletFile = path.join(dir, "alice-btc-local.wallet");
  fs.writeFileSync(walletFile, "{}", { mode: 0o600 });
  const claimRes = await btcOps.runBtcClaimNoid(
    {
      btcDir: dir,
      id: "local-plus-backup-btc",
      send: false,
      noidRpc: LOCAL_NOID,
      noidRpc2: BACKUP_NOID,
      walletPath: walletFile,
    },
    {
      btcDir: dir,
      passphrase: FAKE_PASS,
      swapCliPath: "/fake/swap-cli",
      spawn: () => makeFakeChild({ stdout: JSON.stringify({ ok: true, submitted: false }) }),
    }
  );
  assert.equal(claimRes.ok, true);
});

test("[P0-2 & AG B-M1] btc-ops fail-closes lock preview/send & nextAction on Bob-unsafe, missing, stale, or past-lock-by verdict, and rejects URI-tampered swap addresses", async () => {
  const dir = mkTmp("noid-btc-p02-");
  const nowSec = 1_800_000_000;
  writeWif(dir, "bob.wif", 0o600);
  let spawned = 0;
  const deps = {
    btcDir: dir,
    now: () => nowSec * 1000,
    swapCliPath: "/fake/swap-cli",
    liveJsPath: "/fake/live.js",
    spawn: () => {
      spawned += 1;
      throw new Error("spawn must NOT run when lock verdict fails");
    },
  };

  // 1. Bob unsafe ("wait" + 4000-block locktime blocker) -> nextAction is wait, preview & send refuse 409
  const unsafeFile = writeSwap(dir, "bob-unsafe", {
    role: "bob",
    phase: "noid_funded",
    noid_funded_final: true,
    equiv_verified: true,
    equiv_receipt_sha256: "aa".repeat(32),
    equiv_image_id: btcOps.EQUIV_IMAGE_ID_HEX,
    last_verdict: {
      action: "wait",
      reason: "BTC locktime span 4000 exceeds profile maximum t_b_offset_blocks 18",
      blockers: ["BTC locktime span 4000 exceeds profile maximum t_b_offset_blocks 18"],
      noid_tip: 300050,
      btc_tip: 249990,
      checked_at: nowSec,
    },
  });
  const pubUnsafe = btcOps.readBtcSwapPublic(unsafeFile, { nowSec });
  assert.equal(pubUnsafe.nextAction.kind, "wait");
  assert.equal(pubUnsafe.nextAction.verdictBlocked, true);
  assert.match(pubUnsafe.nextAction.detail, /exceeds profile maximum/i);
  await assert.rejects(
    () => btcOps.runBtcHtlcAction({ id: "bob-unsafe", action: "lock", keyFile: "bob.wif", send: false }, deps),
    (e) => e.status === 409 && e.code === "VERDICT_BLOCKED"
  );
  await assert.rejects(
    () =>
      btcOps.runBtcHtlcAction(
        {
          id: "bob-unsafe",
          action: "lock",
          keyFile: "bob.wif",
          send: true,
          typedConfirm: "SEND LOCK 0.001 BTC ON SIGNET",
        },
        deps
      ),
    (e) => e.status === 409 && e.code === "VERDICT_BLOCKED"
  );

  // 2. Stale verdict (>180s) -> nextAction is wait, preview refuses 409 VERDICT_STALE
  const staleFile = writeSwap(dir, "bob-stale", {
    role: "bob",
    phase: "noid_funded",
    noid_funded_final: true,
    equiv_verified: true,
    equiv_receipt_sha256: "aa".repeat(32),
    equiv_image_id: btcOps.EQUIV_IMAGE_ID_HEX,
    last_verdict: {
      action: "lock_btc",
      reason: null,
      blockers: [],
      noid_tip: 300050,
      btc_tip: 249990,
      checked_at: nowSec - 181,
    },
  });
  assert.equal(btcOps.readBtcSwapPublic(staleFile, { nowSec }).nextAction.kind, "wait");
  await assert.rejects(
    () => btcOps.runBtcHtlcAction({ id: "bob-stale", action: "lock", keyFile: "bob.wif" }, deps),
    (e) => e.status === 409 && e.code === "VERDICT_STALE"
  );

  // 3. Past lock_by_height (I1) despite lock_btc action -> refuses 409 LOCK_BY_EXCEEDED
  writeSwap(dir, "bob-past-lockby", {
    role: "bob",
    phase: "noid_funded",
    noid_funded_final: true,
    equiv_verified: true,
    equiv_receipt_sha256: "aa".repeat(32),
    equiv_image_id: btcOps.EQUIV_IMAGE_ID_HEX,
    last_verdict: {
      action: "lock_btc",
      reason: null,
      blockers: [],
      noid_tip: 300100, // lock_by_height is 300078
      btc_tip: 249990,
      checked_at: nowSec,
    },
  });
  await assert.rejects(
    () => btcOps.runBtcHtlcAction({ id: "bob-past-lockby", action: "lock", keyFile: "bob.wif" }, deps),
    (e) => e.status === 409 && e.code === "LOCK_BY_EXCEEDED"
  );

  // 4. AG B-M1: Tampered p2wsh_address carrying a bitcoin: payment URI is rejected at readBtcSwapPublic
  const badUriPath = path.join(dir, "bob-uri.btc.json");
  const badObj = makeBtcSwapJson({ role: "bob", phase: "created" });
  badObj.public.p2wsh_address = `bitcoin:${SIGNET_P2WSH}?amount=1.5`;
  fs.writeFileSync(badUriPath, JSON.stringify(badObj), { mode: 0o600 });
  assert.throws(() => btcOps.readBtcSwapPublic(badUriPath), /invalid Bitcoin p2wsh_address/i);

  assert.equal(spawned, 0);
});
