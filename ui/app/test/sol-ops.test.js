"use strict";

/**
 * Comprehensive offline unit tests for `ui/app/lib/sol-ops.js` (and compatible `ui/app/lib/secrets.js` additions).
 *
 * Covers:
 *  - Constants & metadata parity (`DEVNET_SUGGESTED_PROGRAM_ID`, `SOL_PROFILES`, `SOL_ASSETS`)
 *  - Path containment (`containSolSwapPath` symlink/traversal/suffix/size guards)
 *  - Scrubbing (`scrubUrlCreds`, `stripControlChars`, `secrets.redactDeep` / `secretPathReason`)
 *  - Public swap projection (`readSolSwapPublic` allowlist, zero secret leakage, `fundNoid`, `nextAction`, `expectedConfirms`)
 *  - BigInt decimal math (`parseDecimalToUnits`, `formatUnits`)
 *  - Fail-closed policy & RPC checks (`sol-mainnet` always blocked while unpinned, `sol-devnet`/`sol-rehearsal` USDT rejected, custom/Token-2022 mint rejected, dual-RPC Mainnet vs single-RPC Devnet, `issuerFreezeWarning`)
 *  - Typed confirmation (`expectedConfirmText`, `verifyTypedConfirm`)
 *  - Invitation parse & encode (`parseSolInvitationInput`, `buildAndEncodeSolInvitation`)
 *  - Discovery (`listSolSwaps` skips symlinks/unrelated files)
 *  - Mocked CLI/live orchestration (`keygenAndCreateSwap`, `runSolSelftest`, `runSolTick`, `runSolStatus`, `runSolCheckProgram`, `runSolClaimNoid`, `runSolHtlcAction` lock/claim/refund/close, temp secret file 0700/0600 creation & zero-byte wipe on success and error, `getCapabilities`)
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough, Writable } = require("node:stream");

const solOps = require("../lib/sol-ops");
const solInv = require("../lib/sol-invitation");
const secrets = require("../lib/secrets");
const { BOB_NOID, ALICE_NOID, noidAddress } = require("./steps-fixtures/settings");

const REPO = path.resolve(__dirname, "..", "..", "..");
const solBase58 = require(path.join(REPO, "sol", "src", "base58.js"));
const solEd25519 = require(path.join(REPO, "sol", "src", "ed25519.js"));

const TEST_ALICE_SEED_HEX = "11".repeat(32);
const TEST_BOB_SEED_HEX = "22".repeat(32);
const TEST_ALICE_SOL = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x11)).publicKey32);
const TEST_BOB_SOL = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x22)).publicKey32);
const TEST_ESCROW_PDA = solBase58.encodePubkey(Buffer.alloc(32, 0x55));
const TEST_CONTRACT_ROOT = noidAddress(0xd5);
const TEST_OFF_CURVE_PDA = (() => {
  for (let i = 0; i < 255; i++) {
    const candidate = Buffer.alloc(32, i);
    if (!solInv.isOnEd25519Curve(candidate)) {
      return solBase58.encodePubkey(candidate);
    }
  }
  throw new Error("Could not find off-curve candidate");
})();

const PASSPHRASE = "test-passphrase-solana-00";
const HEX64_A = "aa".repeat(32);
const HEX64_B = "bb".repeat(32);
const HEX64_C = "cc".repeat(32);

function makeTempSolDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "noid-sol-ops-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSolSwapJson(overrides = {}) {
  const role = overrides.role || "alice";
  const profile = overrides.profile || "sol-devnet";
  const asset = overrides.asset || "sol";
  const mint =
    overrides.mint ||
    (asset === "sol"
      ? solInv.NATIVE_SOL_MINT_B58
      : solInv.SOL_ASSET_SPECS[profile === "sol-mainnet" ? "mainnet" : profile === "sol-rehearsal" ? "localnet" : "devnet"][asset.toUpperCase()].mint);
  const swap = {
    version: 1,
    chain: "solana",
    role,
    phase: overrides.phase || "created",
    created_at: 1735000000,
    public: {
      contract_version: 2,
      contract_root: TEST_CONTRACT_ROOT,
      claim_authority: ALICE_NOID,
      hashlock: "0x" + HEX64_B,
      alice_noid: ALICE_NOID,
      bob_noid: BOB_NOID,
      amount_micronoid: "10000000",
      max_fee_micronoid: "50000",
      h_create: 1000,
      lock_by_height: 1120,
      deadline_height: 1240,
      w_a_s: 120,
      sol: {
        profile,
        asset,
        mint,
        program_id: overrides.program_id || solOps.DEVNET_SUGGESTED_PROGRAM_ID,
        amount_units: overrides.sol_amount_units || (asset === "sol" ? "100000000" : "25000000"),
        alice_receiver: TEST_ALICE_SOL,
        bob_sender: TEST_BOB_SOL,
        timelock: 1735086400,
      },
      ...(overrides.publicExtra || {}),
    },
    sealed_secret: { alg: "argon2id-xchacha20poly1305", ct: "SUPER_SECRET_CT_DO_NOT_LEAK" },
    opening_hex: "deadbeef".repeat(8),
    sol_key: {
      pubkey: role === "alice" ? TEST_ALICE_SOL : TEST_BOB_SOL,
      sealed: { alg: "argon2id-xchacha20poly1305", ct: "SUPER_SECRET_KEY_CT" },
    },
    ...overrides.topExtra,
  };
  if (overrides.timelock !== undefined) swap.public.sol.timelock = overrides.timelock;
  if (overrides.noSolKey) delete swap.sol_key;
  if (overrides.revealedSecretHex) swap.revealed_secret_hex = overrides.revealedSecretHex;
  if (overrides.observedLockId) swap.observed_lock_id = overrides.observedLockId;
  if (overrides.observedEscrowPda) swap.observed_escrow_pda = overrides.observedEscrowPda;
  if (overrides.observedTimelock) swap.observed_timelock = overrides.observedTimelock;
  if (overrides.pendingIntent) swap.pending_intent = overrides.pendingIntent;
  if (overrides.noidFundedFinal !== undefined) swap.noid_funded_final = overrides.noidFundedFinal;
  if (overrides.clientRSelftest) swap.client_r_selftest = overrides.clientRSelftest;
  if (overrides.lastVerdict !== undefined) swap.last_verdict = overrides.lastVerdict;
  return swap;
}

function makeFakeSpawnChild({ code = 0, stdout = "", stderr = "", signal = null, error = null } = {}) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
  };
  queueMicrotask(() => {
    if (error) {
      child.emit("error", error);
      return;
    }
    if (stdout) child.stdout.write(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout, "utf8"));
    if (stderr) child.stderr.write(Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr, "utf8"));
    child.stdout.end();
    child.stderr.end();
    child.emit("exit", code, signal);
    child.emit("close", code, signal);
  });
  return child;
}

test("constants and metadata match spec and pin SOL_PINNED_PROGRAMS.mainnet", () => {
  assert.equal(solOps.DEVNET_SUGGESTED_PROGRAM_ID, "5EkE2FAs3WyU9DiQAsAngf5X2LCypfCmroDVqXBS8aHU");
  assert.deepEqual(solOps.SOL_PROFILES, ["sol-devnet", "sol-rehearsal", "sol-mainnet"]);
  assert.deepEqual(solOps.SOL_ASSETS, ["sol", "usdc", "usdt"]);
  assert.equal(solInv.SOL_PINNED_PROGRAMS.mainnet, "28uXQfRZ6XRRMDbet4XCPKvikuigLwxyz4uKLNucL1TW");
});

test("containSolSwapPath validates filenames, normalizes id, and blocks traversal/symlinks/size", (t) => {
  const root = makeTempSolDir(t);
  const alicePath = path.join(root, "swap-1.sol.json");
  fs.writeFileSync(alicePath, "{}", "utf8");

  assert.equal(solOps.containSolSwapPath(root, "swap-1", { mustExist: true }), fs.realpathSync(alicePath));
  assert.equal(solOps.containSolSwapPath(root, "swap-1.sol.json", { mustExist: true }), fs.realpathSync(alicePath));
  assert.equal(solOps.containSolSwapPath(root, "new-one", { mustExist: false }), path.join(fs.realpathSync(root), "new-one.sol.json"));

  // Reject traversal, separators, null bytes, wrong suffix
  for (const bad of ["../x", "a/b", "a\\b", "a\0b", ".hidden", "foo.swap.json", "", "   ", "a".repeat(65)]) {
    assert.throws(() => solOps.containSolSwapPath(root, bad, { mustExist: false }), /Invalid|Swap/i);
  }

  // Reject symlinked target file and dangling symlink
  const targetOutside = path.join(os.tmpdir(), `outside-${process.pid}.sol.json`);
  fs.writeFileSync(targetOutside, "{}", "utf8");
  t.after(() => fs.rmSync(targetOutside, { force: true }));
  const linkSwap = path.join(root, "sym.sol.json");
  fs.symlinkSync(targetOutside, linkSwap);
  assert.throws(() => solOps.containSolSwapPath(root, "sym", { mustExist: true }), /symlink/i);
  assert.throws(() => solOps.containSolSwapPath(root, "sym", { mustExist: false }), /symlink/i);

  const dangling = path.join(root, "dangling.sol.json");
  fs.symlinkSync("/nonexistent/target.sol.json", dangling);
  assert.throws(() => solOps.containSolSwapPath(root, "dangling", { mustExist: false }), /symlink/i);

  // Reject symlinked solDir
  const symDir = path.join(os.tmpdir(), `noid-sol-symdir-${process.pid}`);
  fs.symlinkSync(root, symDir);
  t.after(() => fs.rmSync(symDir, { force: true }));
  assert.throws(() => solOps.containSolSwapPath(symDir, "swap-1", { mustExist: true }), /symlink/i);

  // Reject missing when mustExist: true and oversize (> 1 MiB)
  assert.throws(() => solOps.containSolSwapPath(root, "does-not-exist", { mustExist: true }), (err) => err.status === 404);
  const bigPath = path.join(root, "big.sol.json");
  fs.writeFileSync(bigPath, Buffer.alloc(1024 * 1024 + 10, 0x20));
  assert.throws(() => solOps.containSolSwapPath(root, "big", { mustExist: true }), /exceeds/i);
});

test("scrubUrlCreds, stripControlChars, and secrets.js scrub credentials, URL path/query secrets, multi-word passphrases, and bidi overrides", () => {
  const raw =
    "RPC error https://alice:s3cr3t@api.devnet.solana.com/v2/secretApiKey99?api-key=KEY_999&token=TOK_1&ok=1 " +
    "POST /v2/secretApiKey99 failed; " +
    "SWAP_PASSPHRASE=correct horse battery staple\n" +
    `"seedHex":"${HEX64_A}" keypair=${JSON.stringify(new Array(64).fill(7))} ` +
    "Program data: Base64SecretBlob== \u202Ebidi\x07ctrl\x7f";

  const scrubbed = solOps.scrubUrlCreds(raw, {
    secrets: ["s3cr3t"],
    urls: ["https://alice:s3cr3t@api.devnet.solana.com/v2/secretApiKey99?api-key=KEY_999&token=TOK_1&ok=1"],
  });
  assert.ok(!scrubbed.includes("alice:s3cr3t"), "userinfo password must be scrubbed");
  assert.ok(!scrubbed.includes("secretApiKey99"), "URL path secret must be scrubbed both inside URL and standalone path");
  assert.ok(scrubbed.includes("POST /<redacted> failed"), "non-root pathname scrubbed to /<redacted>");
  assert.ok(!scrubbed.includes("KEY_999"), "api-key query must be scrubbed");
  assert.ok(!scrubbed.includes("TOK_1"), "token query must be scrubbed");
  assert.ok(!scrubbed.includes("ok=1"), "entire URL query string must be scrubbed (not truncated by inline secret replacement)");
  assert.ok(scrubbed.includes("https://api.devnet.solana.com"), "origin remains readable");
  for (const w of ["correct", "horse", "battery", "staple"]) {
    assert.ok(!scrubbed.includes(w), `multi-word SWAP_PASSPHRASE token "${w}" must be scrubbed`);
  }
  assert.ok(!scrubbed.includes(HEX64_A), "64-hex secret must be scrubbed");
  assert.ok(!scrubbed.includes("[7,7,7"), "64-byte keypair array must be scrubbed");
  assert.ok(!scrubbed.includes("Base64SecretBlob"), "Program data blob must be scrubbed");
  assert.ok(!/[\x00-\x08\x0b-\x1f\x7f\u202A-\u202E\u2066-\u2069]/.test(scrubbed));

  // Quoted multi-word SWAP_PASSPHRASE also scrubbed cleanly without eating trailing text
  const quoted = solOps.scrubUrlCreds('env SWAP_PASSPHRASE="alpha beta gamma" after=ok');
  assert.ok(!quoted.includes("alpha") && !quoted.includes("beta") && !quoted.includes("gamma"));
  assert.ok(quoted.includes("after=ok"));

  const cleanLine = solOps.stripControlChars("ab\ncd\u202Eef\u2066gh\x00\x7f");
  assert.equal(cleanLine, "abcdefgh");

  // Verify secrets.js updates cleanly
  assert.match(secrets.secretPathReason("/tmp/foo.sol.json"), /sealed secret/i);
  assert.match(secrets.secretPathReason("/tmp/foo.solkey.json"), /key material/i);
  const red = secrets.redactDeep({
    revealed_secret_hex: "abcd".repeat(16),
    revealedSecret: "1234".repeat(16),
    seed_hex: "00".repeat(32),
    seedHex: "11".repeat(32),
    ok: "keep-me",
  });
  assert.equal(red.revealed_secret_hex, secrets.REDACTED);
  assert.equal(red.revealedSecret, secrets.REDACTED);
  assert.equal(red.seed_hex, secrets.REDACTED);
  assert.equal(red.seedHex, secrets.REDACTED);
  assert.equal(red.ok, "keep-me");
});

test("readSolSwapPublic projects strictly allowlisted fields, never leaks secrets, and derives FundNoid & confirms", (t) => {
  const root = makeTempSolDir(t);

  const alicePath = path.join(root, "alice1.sol.json");
  fs.writeFileSync(
    alicePath,
    JSON.stringify(
      makeSolSwapJson({
        role: "alice",
        profile: "sol-devnet",
        asset: "usdc",
        phase: "created",
        revealedSecretHex: HEX64_C,
      })
    ),
    "utf8"
  );
  const alicePub = solOps.readSolSwapPublic(alicePath);
  const serialized = JSON.stringify(alicePub);
  assert.ok(!serialized.includes("SUPER_SECRET_CT_DO_NOT_LEAK"));
  assert.ok(!serialized.includes("SUPER_SECRET_KEY_CT"));
  assert.ok(!serialized.includes(HEX64_C));
  assert.ok(!serialized.includes("deadbeef".repeat(8)));
  assert.equal(secrets.hasSecretField(alicePub), false);

  assert.equal(alicePub.id, "alice1");
  assert.equal(alicePub.role, "alice");
  assert.equal(alicePub.asset, "usdc");
  assert.equal(alicePub.symbol, "USDC");
  assert.equal(alicePub.solAmount, "25");
  assert.equal(alicePub.noidAmount, "10");
  assert.equal(alicePub.hasSealedSecret, true);
  assert.equal(alicePub.hasRevealedSecret, true);
  assert.equal(alicePub.hasSolKey, true);
  assert.equal(alicePub.solKeyPubkey, TEST_ALICE_SOL);
  assert.ok(alicePub.freezeWarning && /Circle/i.test(alicePub.freezeWarning));
  assert.equal(alicePub.stablecoinIssuerFreezeRisk, true);
  assert.equal(alicePub.nextAction.kind, "fund_noid");
  assert.equal(alicePub.fundNoid.contractRoot, TEST_CONTRACT_ROOT);
  assert.equal(alicePub.fundNoid.amountMicronoid, "10000000");
  assert.equal(alicePub.fundNoid.amountNoid, "10");
  assert.equal(alicePub.expectedConfirms.claim, "SEND CLAIM 25 USDC ON DEVNET");
  assert.equal(alicePub.expectedConfirms.refund_close, "SEND REFUND_CLOSE 25 USDC ON DEVNET");
  assert.equal(alicePub.expectedConfirms.claim_noid, "SEND CLAIM_NOID 10 NOID ON DEVNET");
  assert.equal(alicePub.expectedConfirms.refund_noid, "SEND REFUND_NOID 10 NOID ON DEVNET");

  // Bob in noid_funded w/ finality + selftest + fresh lock_sol verdict -> nextAction lock
  const bobPath = path.join(root, "bob1.sol.json");
  const nowSec = Math.floor(Date.now() / 1000);
  fs.writeFileSync(
    bobPath,
    JSON.stringify(
      makeSolSwapJson({
        role: "bob",
        profile: "sol-devnet",
        asset: "sol",
        phase: "noid_funded",
        noidFundedFinal: true,
        clientRSelftest: { passed_at: 1735000010, auth_version: "R-v1", contract_version: 2, call_height: 1000, proof_ms: 42 },
        lastVerdict: {
          action: "lock_sol",
          reason: null,
          blockers: [],
          noid_tip: 1050,
          sol_time: nowSec,
          checked_at: nowSec,
        },
      })
    ),
    "utf8"
  );
  const bobPub = solOps.readSolSwapPublic(bobPath);
  assert.equal(bobPub.freezeWarning, null);
  assert.equal(bobPub.stablecoinIssuerFreezeRisk, false);
  assert.equal(bobPub.nextAction.kind, "lock");
  assert.equal(bobPub.lastVerdict.action, "lock_sol");
  assert.equal(bobPub.lastVerdict.fresh, true);
  assert.equal(bobPub.expectedConfirms.lock, "SEND LOCK 0.1 SOL ON DEVNET");
});

test("parseDecimalToUnits & formatUnits use exact BigInt math and reject floats/malformed values", () => {
  assert.equal(solOps.parseDecimalToUnits("0.1", 9), 100_000_000n);
  assert.equal(solOps.parseDecimalToUnits("123456.789012", 6), 123_456_789_012n);
  assert.equal(solOps.formatUnits("100000000", 9), "0.1");
  assert.equal(solOps.formatUnits(123_456_789_012n, 6), "123456.789012");
  assert.equal(solOps.formatUnits("1000000000", 9), "1");

  for (const bad of [0.1, "", "  ", "-1", "1e5", "1.1234567", "abc", ".5", "5."]) {
    assert.throws(() => solOps.parseDecimalToUnits(bad, 6));
  }
});

test("Mainnet pin & policy checks enforce pinned Mainnet program everywhere, USDT on Devnet/Rehearsal, custom/Token-2022 mints, and Mainnet single-RPC", async (t) => {
  const root = makeTempSolDir(t);

  // Mainnet is now pinned, so assertMainnetFailClosed passes and pinned program resolves cleanly,
  // while any non-pinned Mainnet program ID is strictly refused!
  assert.doesNotThrow(() => solOps.assertMainnetFailClosed("sol-mainnet"));
  const mainPol = solOps.resolveSolPolicy({
    profile: "sol-mainnet",
    asset: "sol",
    programId: solInv.SOL_PINNED_PROGRAMS.mainnet,
  });
  assert.equal(mainPol.programId, solInv.SOL_PINNED_PROGRAMS.mainnet);

  assert.throws(
    () =>
      solOps.resolveSolPolicy({
        profile: "sol-mainnet",
        asset: "sol",
        programId: solOps.DEVNET_SUGGESTED_PROGRAM_ID,
      }),
    /pinned|program/i
  );
  assert.throws(
    () =>
      solOps.buildAndEncodeSolInvitation({
        profile: "sol-mainnet",
        asset: "sol",
        program: solOps.DEVNET_SUGGESTED_PROGRAM_ID,
        noid_micronoid: "10000000",
        sol_amount_units: "100000000",
        bob_noid: BOB_NOID,
        bob_sol: TEST_BOB_SOL,
      }),
    /pinned|program/i
  );
  const mainInv = solOps.buildAndEncodeSolInvitation({
    profile: "sol-mainnet",
    asset: "usdt",
    program: solInv.SOL_PINNED_PROGRAMS.mainnet,
    noid_micronoid: "10000000",
    sol_amount_units: "10000000",
    bob_noid: BOB_NOID,
    bob_sol: TEST_BOB_SOL,
  });
  assert.equal(mainInv.ok, true);
  assert.equal(mainInv.fields.program, solInv.SOL_PINNED_PROGRAMS.mainnet);

  await assert.rejects(
    () =>
      solOps.keygenAndCreateSwap(
        {
          solDir: root,
          id: "mainnet-create",
          role: "alice",
          profile: "sol-mainnet",
          asset: "sol",
          programId: solOps.DEVNET_SUGGESTED_PROGRAM_ID,
          aliceNoid: ALICE_NOID,
          bobNoid: BOB_NOID,
          aliceReceiver: TEST_ALICE_SOL,
          bobSender: TEST_BOB_SOL,
          amountMicronoid: "10000000",
          solAmountUnits: "100000000",
          hCreate: 1000,
        },
        { passphrase: PASSPHRASE }
      ),
    /pinned|program/i
  );
  await assert.rejects(
    () =>
      solOps.runSolCheckProgram({
        profile: "sol-mainnet",
        programId: solOps.DEVNET_SUGGESTED_PROGRAM_ID,
        rpc: "https://rpc1.example",
        rpc2: "https://rpc2.example",
      }),
    /pinned|program/i
  );

  // Mainnet single-RPC and plain http:// are still strictly refused.
  await assert.rejects(
    () =>
      solOps.runSolCheckProgram({
        profile: "sol-mainnet",
        programId: solInv.SOL_PINNED_PROGRAMS.mainnet,
        rpc: "https://rpc1.example",
        allowSingleRpc: true,
      }),
    /single|rpc/i
  );
  await assert.rejects(
    () =>
      solOps.runSolCheckProgram({
        profile: "sol-mainnet",
        programId: solInv.SOL_PINNED_PROGRAMS.mainnet,
        rpc: "http://rpc1.example",
        rpc2: "https://rpc2.example",
        allowPlainHttp: true,
      }),
    /http/i
  );

  // Devnet & Rehearsal USDT refused
  assert.throws(() => solOps.resolveSolPolicy({ profile: "sol-devnet", asset: "usdt" }), /USDT/i);
  assert.throws(() => solOps.resolveSolPolicy({ profile: "sol-rehearsal", asset: "usdt" }), /USDT/i);

  // Custom / Token-2022 mint rejected (Token-2022 program ID and random mint)
  assert.throws(
    () =>
      solOps.resolveSolPolicy({
        profile: "sol-devnet",
        asset: "usdc",
        mint: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
      }),
    /Token-2022/i
  );
  assert.throws(
    () => solOps.resolveSolPolicy({ profile: "sol-devnet", asset: "usdc", mint: TEST_ALICE_SOL }),
    /Custom or mismatched mint/i
  );

  // Mainnet RPC validation rejects single-RPC, missing rpc2, duplicate URLs, same non-loopback host on different ports, plain HTTP & allowPlainHttp=true
  assert.throws(
    () => solOps.validateRpcList({ profile: "sol-mainnet", rpc: "https://a.example", rpc2: "https://b.example", allowSingleRpc: true }),
    /allow-single-rpc/i
  );
  assert.throws(
    () => solOps.validateRpcList({ profile: "sol-mainnet", rpc: "https://a.example", rpc2: "https://b.example", allowPlainHttp: true }),
    /allow-plain-http/i
  );
  assert.throws(
    () => solOps.validateRpcList({ profile: "sol-mainnet", rpc: "https://a.example" }),
    /at least 2/i
  );
  assert.throws(
    () => solOps.validateRpcList({ profile: "sol-mainnet", rpc: "https://a.example:443/", rpc2: "https://a.example" }),
    /distinct/i
  );
  assert.throws(
    () => solOps.validateRpcList({ profile: "sol-mainnet", rpc: "https://a.example:443/", rpc2: "https://a.example:8443/" }),
    /distinct/i
  );
  assert.throws(
    () => solOps.validateRpcList({ profile: "sol-devnet", rpc: "http://127.0.0.1:8899", rpc2: "http://localhost:8899" }),
    /distinct/i
  );
  assert.throws(
    () => solOps.validateRpcList({ profile: "sol-devnet", rpc: "http://[::1]:8899", rpc2: "http://127.0.0.1:8899" }),
    /distinct/i
  );
  // Two loopback nodes on DIFFERENT ports are distinct
  const twoLocal = solOps.validateRpcList({ profile: "sol-devnet", rpc: "http://127.0.0.1:8899", rpc2: "http://localhost:8900" });
  assert.equal(twoLocal.urls.length, 2);
  assert.equal(twoLocal.allowSingleRpc, false);

  assert.throws(
    () => solOps.validateRpcList({ profile: "sol-devnet", rpc: "http://remote.example:8899", allowSingleRpc: true }),
    /https:\/\//i
  );
  // M-4: sol-devnet respects allowSingleRpc=false (refuses single RPC unless allowSingleRpc=true)
  assert.throws(
    () => solOps.validateRpcList({ profile: "sol-devnet", rpc: "https://api.devnet.solana.com", allowSingleRpc: false }),
    /at least 2 distinct/i
  );
  assert.throws(
    () => solOps.validateRpcList({ profile: "sol-devnet", rpc: "https://api.devnet.solana.com" }),
    /at least 2 distinct/i
  );
  // Devnet / rehearsal allow single RPC (explicit on devnet, implicit on rehearsal) & loopback HTTP
  const devSingle = solOps.validateRpcList({ profile: "sol-devnet", rpc: "https://api.devnet.solana.com", allowSingleRpc: true });
  assert.deepEqual(devSingle.urls, ["https://api.devnet.solana.com"]);
  assert.equal(devSingle.allowSingleRpc, true);
  const localHttp = solOps.validateRpcList({ profile: "sol-rehearsal", rpc: "http://127.0.0.1:8899" });
  assert.deepEqual(localHttp.urls, ["http://127.0.0.1:8899"]);
  assert.equal(localHttp.allowSingleRpc, true);
  // LOW-1: sol-rehearsal / localnet must fail closed with HTTP 400 when rpc is omitted or empty
  for (const badReq of [
    { profile: "sol-rehearsal" },
    { profile: "sol-rehearsal", rpc: "" },
    { profile: "sol-rehearsal", rpc: [] },
    { profile: "localnet" },
    { profile: "sol-localnet", allowSingleRpc: true },
  ]) {
    assert.throws(
      () => solOps.validateRpcList(badReq),
      (e) => e.status === 400 && /sol-rehearsal requires an explicit localnet RPC URL/i.test(e.message)
    );
  }

  // issuerFreezeWarning
  assert.match(solOps.issuerFreezeWarning("usdc"), /Circle/i);
  assert.match(solOps.issuerFreezeWarning("usdt"), /Tether/i);
  assert.equal(solOps.issuerFreezeWarning("sol"), null);
});

test("expectedConfirmText & verifyTypedConfirm require exact canonical text", () => {
  const swap = {
    profile: "sol-devnet",
    asset: "sol",
    solAmountUnits: "100000000",
    amountMicronoid: "10000000",
  };
  assert.equal(solOps.expectedConfirmText(swap, "lock"), "SEND LOCK 0.1 SOL ON DEVNET");
  assert.equal(solOps.expectedConfirmText(swap, "refund"), "SEND REFUND 0.1 SOL ON DEVNET");
  assert.equal(solOps.expectedConfirmText(swap, "refund_close"), "SEND REFUND_CLOSE 0.1 SOL ON DEVNET");
  assert.equal(solOps.expectedConfirmText(swap, "claim_noid"), "SEND CLAIM_NOID 10 NOID ON DEVNET");
  assert.equal(solOps.expectedConfirmText(swap, "refund_noid"), "SEND REFUND_NOID 10 NOID ON DEVNET");
  assert.equal(solOps.verifyTypedConfirm(swap, "refund_close", "SEND REFUND_CLOSE 0.1 SOL ON DEVNET").ok, true);
  assert.equal(solOps.verifyTypedConfirm(swap, "refund_close", "SEND REFUND 0.1 SOL ON DEVNET").ok, false);
  assert.equal(solOps.verifyTypedConfirm(swap, "lock", "SEND LOCK 0.1 SOL ON DEVNET").ok, true);
  assert.equal(solOps.verifyTypedConfirm(swap, "lock", "send lock 0.1 sol on devnet").ok, false);
  assert.equal(solOps.verifyTypedConfirm(swap, "lock", "SEND LOCK 0.2 SOL ON DEVNET").ok, false);
  assert.equal(solOps.verifyTypedConfirm(swap, "lock", "SEND LOCK 0.1 SOL ON DEVNET\u202E").ok, false);
});

test("parseSolInvitationInput & buildAndEncodeSolInvitation round-trip Devnet SOL & USDC", () => {
  const built = solOps.buildAndEncodeSolInvitation({
    profile: "sol-devnet",
    asset: "usdc",
    noid_amount: "10",
    sol_amount: "25",
    bob_noid: BOB_NOID,
    bob_sol: TEST_BOB_SOL,
  });
  assert.ok(built.code.startsWith("no1dinv1:"));
  assert.equal(built.profile, "sol-devnet");
  assert.equal(built.asset, "USDC");
  assert.match(built.freezeWarning, /Circle/i);

  const parsed = solOps.parseSolInvitationInput(built.code);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.profile, "sol-devnet");
  assert.equal(parsed.asset, "USDC");
  assert.equal(parsed.fields.program, solOps.DEVNET_SUGGESTED_PROGRAM_ID);
  assert.equal(parsed.stablecoinIssuerFreezeRisk, true);
  assert.equal(parsed.mainnetBlocked, false);

  const bad = solOps.parseSolInvitationInput("not-an-invite\u202E");
  assert.equal(bad.ok, false);
  assert.ok(!bad.why.includes("\u202E"));
});

test("listSolSwaps scans non-recursively and skips symlinks and unrelated files", (t) => {
  const root = makeTempSolDir(t);
  fs.writeFileSync(path.join(root, "b-swap.sol.json"), JSON.stringify(makeSolSwapJson({ role: "bob" })), "utf8");
  fs.writeFileSync(path.join(root, "a-swap.sol.json"), JSON.stringify(makeSolSwapJson({ role: "alice" })), "utf8");
  fs.writeFileSync(path.join(root, "ignored.bundle.json"), "{}", "utf8");
  fs.writeFileSync(path.join(root, "ignored.swap.json"), "{}", "utf8");
  fs.mkdirSync(path.join(root, "nested"));
  fs.writeFileSync(path.join(root, "nested", "c.sol.json"), JSON.stringify(makeSolSwapJson({ role: "alice" })), "utf8");
  const outside = path.join(os.tmpdir(), `outside-list-${process.pid}.sol.json`);
  fs.writeFileSync(outside, JSON.stringify(makeSolSwapJson({ role: "alice" })), "utf8");
  t.after(() => fs.rmSync(outside, { force: true }));
  fs.symlinkSync(outside, path.join(root, "linked.sol.json"));

  const listed = solOps.listSolSwaps(root);
  assert.equal(listed.count, 2);
  assert.deepEqual(
    listed.swaps.map((s) => s.id),
    ["a-swap", "b-swap"]
  );
});

test("keygenAndCreateSwap isolates SWAP_PASSPHRASE to swap-cli env only, queries tip height when hCreate omitted, and creates Alice & Bob swaps", async (t) => {
  const root = makeTempSolDir(t);
  const calls = [];
  let createdBundleObj = null;

  const execFileFn = (bin, args, opts, cb) => {
    calls.push({ bin, args: [...args], env: { ...(opts && opts.env) } });
    assert.ok(!args.some((a) => String(a).includes(PASSPHRASE)), "passphrase MUST NEVER appear in argv");
    if (args.includes("keygen")) {
      assert.equal(opts.env.SWAP_PASSPHRASE, undefined, "live.js must NEVER receive SWAP_PASSPHRASE");
      cb(null, JSON.stringify({ address: TEST_ALICE_SOL, seedHex: HEX64_A }) + "\n", "");
      return;
    }
    if (args[0] === "sol" && args[1] === "solkey" && args[2] === "new") {
      assert.equal(opts.env.SWAP_PASSPHRASE, PASSPHRASE);
      const outIdx = args.indexOf("--out");
      fs.writeFileSync(args[outIdx + 1], JSON.stringify({ version: 1, pubkey: TEST_ALICE_SOL, sealed: { ct: "x" } }), "utf8");
      cb(null, JSON.stringify({ ok: true, pubkey: TEST_ALICE_SOL }) + "\n", "");
      return;
    }
    if (args[0] === "sol" && args[1] === "new-alice") {
      assert.equal(opts.env.SWAP_PASSPHRASE, PASSPHRASE);
      const outPath = args[args.indexOf("--out") + 1];
      const bundlePath = args[args.indexOf("--bundle") + 1];
      const hCreate = Number(args[args.indexOf("--h-create") + 1]);
      assert.equal(hCreate, 4321);
      createdBundleObj = { version: 1, chain: "solana", opening_hex: HEX64_C, h_create: hCreate };
      fs.writeFileSync(bundlePath, JSON.stringify(createdBundleObj), "utf8");
      fs.writeFileSync(outPath, JSON.stringify(makeSolSwapJson({ role: "alice", phase: "created" })), "utf8");
      cb(null, JSON.stringify({ ok: true, role: "alice" }) + "\n", "");
      return;
    }
    if (args[0] === "sol" && args[1] === "new-bob") {
      assert.equal(opts.env.SWAP_PASSPHRASE, undefined, "Bob without generateSolKey should not receive SWAP_PASSPHRASE");
      const outPath = args[args.indexOf("--out") + 1];
      fs.writeFileSync(outPath, JSON.stringify(makeSolSwapJson({ role: "bob", phase: "created", noSolKey: true })), "utf8");
      cb(null, JSON.stringify({ ok: true, role: "bob" }) + "\n", "");
      return;
    }
    cb(new Error(`Unexpected execFileFn call: ${bin} ${args.join(" ")}`));
  };

  const spawnFn = (bin, args, opts) => {
    calls.push({ bin, args: [...args], env: { ...(opts && opts.env) }, via: "spawn" });
    if (args[0] === "sol" && args[1] === "solkey" && args[2] === "new") {
      assert.equal(opts.env.SWAP_PASSPHRASE, PASSPHRASE);
      const outPath = args[args.indexOf("--out") + 1];
      fs.writeFileSync(outPath, JSON.stringify({ version: 1, pubkey: TEST_ALICE_SOL, sealed: { ct: "x" } }), "utf8");
      return makeFakeSpawnChild({ code: 0, stdout: JSON.stringify({ ok: true, pubkey: TEST_ALICE_SOL }) + "\n" });
    }
    return makeFakeSpawnChild({ code: 1, stderr: "unexpected spawn" });
  };

  const fakeFetch = async (_url, init) => {
    const req = JSON.parse(init.body);
    assert.equal(req.method, "paranoid_blockCount");
    return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: "2.0", id: req.id, result: 4321, error: null }) };
  };

  const aliceRes = await solOps.keygenAndCreateSwap(
    {
      solDir: root,
      id: "alice-swap",
      role: "alice",
      profile: "sol-devnet",
      asset: "sol",
      aliceNoid: ALICE_NOID,
      bobNoid: BOB_NOID,
      bobSender: TEST_BOB_SOL,
      noidAmount: "10",
      solAmount: "0.1",
      generateSolKey: true,
      noidRpc: "http://127.0.0.1:18443",
      allowPlainHttp: true,
    },
    { execFile: execFileFn, spawn: spawnFn, fetch: fakeFetch, passphrase: PASSPHRASE, swapCliPath: "/fake/swap-cli", liveJsPath: "/fake/live.js" }
  );
  assert.equal(aliceRes.ok, true);
  assert.equal(aliceRes.swap.id, "alice-swap");
  assert.equal(aliceRes.bundleFile, "alice-swap.bundle.json");
  assert.equal(secrets.hasSecretField(aliceRes), false);

  const bobRes = await solOps.keygenAndCreateSwap(
    {
      solDir: root,
      id: "bob-swap",
      role: "bob",
      profile: "sol-devnet",
      asset: "sol",
      bobNoid: BOB_NOID,
      bobSender: TEST_BOB_SOL,
      noidAmount: "10",
      solAmount: "0.1",
      generateSolKey: false,
      bundle: createdBundleObj,
    },
    { execFile: execFileFn, spawn: spawnFn, swapCliPath: "/fake/swap-cli", liveJsPath: "/fake/live.js" }
  );
  assert.equal(bobRes.ok, true);
  assert.equal(bobRes.swap.id, "bob-swap");
});

test("runSolSelftest, runSolTick, runSolStatus, runSolCheckProgram, and runSolClaimNoid enforce sanitization, array RPCs, wallet perms, maybeSent & dry-run", async (t) => {
  const root = makeTempSolDir(t);
  const bobPath = path.join(root, "bob-ops.sol.json");
  fs.writeFileSync(bobPath, JSON.stringify(makeSolSwapJson({ role: "bob", profile: "sol-devnet", asset: "usdc" })), "utf8");
  const alicePath = path.join(root, "alice-ops.sol.json");
  fs.writeFileSync(alicePath, JSON.stringify(makeSolSwapJson({ role: "alice", profile: "sol-devnet", asset: "usdc" })), "utf8");
  const walletPath = path.join(root, "alice.wallet");
  fs.writeFileSync(walletPath, "{}", { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") fs.chmodSync(walletPath, 0o600);

  const tickArgvLog = [];
  let claimExitMaybeSent = false;

  const execFileFn = (_bin, args, _opts, cb) => {
    if (args[0] === "sol" && args[1] === "selftest") {
      cb(null, JSON.stringify({ passed: true, auth_version: "R-v1" }), "");
      return;
    }
    if (args[0] === "sol" && args[1] === "tick") {
      tickArgvLog.push([...args]);
      cb(
        null,
        JSON.stringify({
          phase: "noid_funded",
          warnings: ["note from https://u:pw123@rpc.devnet.example?api-key=SECRETX"],
          blockers: [],
          revealed_secret_hex: HEX64_C,
        }),
        ""
      );
      return;
    }
    if (args[0] === "sol" && args[1] === "claim") {
      if (claimExitMaybeSent) {
        const err = new Error("exit 1");
        err.code = 1;
        cb(err, JSON.stringify({ submitted: false, maybe_sent: true, warnings: ["post-write error"] }), "claim not submitted: post-write transport error");
        return;
      }
      cb(
        null,
        JSON.stringify({
          submitted: args.includes("--submit"),
          txid: HEX64_A,
          warnings: [],
        }),
        ""
      );
      return;
    }
    if (args[1] === "status") {
      cb(
        null,
        JSON.stringify({
          escrowState: "locked",
          revealedSecret: HEX64_C,
          warnings: ["https://u:pw123@api.devnet.solana.com"],
        }),
        ""
      );
      return;
    }
    if (args[1] === "check-program") {
      cb(null, JSON.stringify({ ok: true, executable: true, programId: solOps.DEVNET_SUGGESTED_PROGRAM_ID }), "");
      return;
    }
    cb(new Error(`Unexpected call: ${args.join(" ")}`));
  };

  const deps = { execFile: execFileFn, swapCliPath: "/fake/swap-cli", liveJsPath: "/fake/live.js", passphrase: PASSPHRASE, walletPath };

  const st = await solOps.runSolSelftest({ solDir: root, id: "bob-ops", callHeight: 1000 }, deps);
  assert.equal(st.ok, true);

  // Embedded user:pass@ credentials in RPC inputs are rejected upfront
  await assert.rejects(
    () =>
      solOps.runSolTick(
        { solDir: root, id: "bob-ops", noidRpc: "https://u:pw123@noid.dev.example", solRpc: "https://rpc.devnet.example", allowSingleRpc: true },
        deps
      ),
    /username\/password credentials/i
  );

  // Single RPC on devnet requires explicit allowSingleRpc=true (M-4)
  await assert.rejects(
    () =>
      solOps.runSolTick(
        { solDir: root, id: "bob-ops", noidRpc: "https://noid.dev.example", solRpc: "https://rpc.devnet.example", allowSingleRpc: false },
        deps
      ),
    /at least 2 distinct/i
  );

  const tk = await solOps.runSolTick(
    { solDir: root, id: "bob-ops", noidRpc: "http://127.0.0.1:9601?token=NOIDTOK", solRpc: "https://rpc.devnet.example?api-key=SECRETX", allowSingleRpc: true },
    deps
  );
  assert.equal(tk.ok, true);
  assert.ok(tickArgvLog[tickArgvLog.length - 1].includes("--single-node-ok"));
  assert.ok(!JSON.stringify(tk).includes("pw123"));
  assert.ok(!JSON.stringify(tk).includes("SECRETX"));
  assert.ok(!JSON.stringify(tk).includes(HEX64_C));

  // M-4: Array RPCs with 2 distinct endpoints per chain MUST NOT pass --single-node-ok
  const tkDualArr = await solOps.runSolTick(
    {
      solDir: root,
      id: "bob-ops",
      noidRpc: ["https://noid1.dev.example", "https://noid2.dev.example"],
      solRpc: ["https://sol1.dev.example", "https://sol2.dev.example"],
    },
    deps
  );
  assert.equal(tkDualArr.ok, true);
  const dualArgs = tickArgvLog[tickArgvLog.length - 1];
  assert.ok(!dualArgs.includes("--single-node-ok"), "2-element array RPCs must not add --single-node-ok");
  assert.ok(dualArgs.includes("--noid-rpc-2") && dualArgs.includes("--sol-rpc-2"));

  const liveSt = await solOps.runSolStatus({ solDir: root, id: "bob-ops", rpc: "https://api.devnet.solana.com?api-key=STATUSTOK", allowSingleRpc: true }, deps);
  assert.equal(liveSt.status.revealedSecret, undefined);
  assert.ok(!JSON.stringify(liveSt).includes("pw123"));
  assert.ok(!JSON.stringify(liveSt).includes(HEX64_C));

  const cp = await solOps.runSolCheckProgram({ profile: "sol-devnet", rpc: "https://api.devnet.solana.com", allowSingleRpc: true }, deps);
  assert.equal(cp.program.programId, solOps.DEVNET_SUGGESTED_PROGRAM_ID);

  // Claim NOID defaults to dry-run; Bob uses SEND CLAIM_NOID, Alice uses SEND REFUND_NOID (H-3)
  const cnDry = await solOps.runSolClaimNoid(
    { solDir: root, id: "bob-ops", noidRpc: "http://127.0.0.1:9601", allowSingleRpc: true },
    deps
  );
  assert.equal(cnDry.dryRun, true);
  assert.equal(cnDry.sent, false);
  assert.equal(cnDry.expectedConfirm, "SEND CLAIM_NOID 10 NOID ON DEVNET");

  // Alice rejects SEND CLAIM_NOID and requires SEND REFUND_NOID
  await assert.rejects(
    () =>
      solOps.runSolClaimNoid(
        { solDir: root, id: "alice-ops", send: true, typedConfirm: "SEND CLAIM_NOID 10 NOID ON DEVNET", noidRpc: "http://127.0.0.1:9601", allowSingleRpc: true },
        deps
      ),
    (e) => e.code === "CONFIRM_REQUIRED" && e.expectedConfirm === "SEND REFUND_NOID 10 NOID ON DEVNET"
  );

  const cnSend = await solOps.runSolClaimNoid(
    {
      solDir: root,
      id: "alice-ops",
      send: true,
      typedConfirm: "SEND REFUND_NOID 10 NOID ON DEVNET",
      noidRpc: "http://127.0.0.1:9601",
      allowSingleRpc: true,
    },
    deps
  );
  assert.equal(cnSend.dryRun, false);
  assert.equal(cnSend.sent, true);

  // Bob send succeeds with SEND CLAIM_NOID and rejects SEND REFUND_NOID
  await assert.rejects(
    () =>
      solOps.runSolClaimNoid(
        { solDir: root, id: "bob-ops", send: true, typedConfirm: "SEND REFUND_NOID 10 NOID ON DEVNET", noidRpc: "http://127.0.0.1:9601", allowSingleRpc: true },
        deps
      ),
    (e) => e.code === "CONFIRM_REQUIRED" && e.expectedConfirm === "SEND CLAIM_NOID 10 NOID ON DEVNET"
  );
  const bobClaimSend = await solOps.runSolClaimNoid(
    { solDir: root, id: "bob-ops", send: true, typedConfirm: "SEND CLAIM_NOID 10 NOID ON DEVNET", noidRpc: "http://127.0.0.1:9601", allowSingleRpc: true },
    deps
  );
  assert.equal(bobClaimSend.sent, true);

  // M-5: missing wallet file throws sanitized 404 without leaking raw path; 0644 wallet refused on non-Windows
  const secretWalletPath = path.join(root, "does-not-exist-secret-dir", "missing.wallet");
  await assert.rejects(
    () =>
      solOps.runSolClaimNoid(
        { solDir: root, id: "alice-ops", noidRpc: "http://127.0.0.1:9601", allowSingleRpc: true, walletPath: secretWalletPath },
        deps
      ),
    (e) => {
      assert.equal(e.status, 404);
      assert.ok(!e.message.includes("does-not-exist-secret-dir"), "must not leak filesystem path");
      assert.ok(!e.message.includes("missing.wallet"), "must not leak wallet filename");
      return true;
    }
  );
  if (process.platform !== "win32") {
    const looseWallet = path.join(root, "loose.wallet");
    fs.writeFileSync(looseWallet, "{}", "utf8");
    fs.chmodSync(looseWallet, 0o644);
    await assert.rejects(
      () =>
        solOps.runSolClaimNoid(
          { solDir: root, id: "alice-ops", noidRpc: "http://127.0.0.1:9601", allowSingleRpc: true, walletPath: looseWallet },
          deps
        ),
      (e) => e.status === 400 && /0600|permissions/i.test(e.message)
    );
  }

  // M-5: maybe_sent: true propagates from non-zero `sol claim --submit` stdout JSON
  claimExitMaybeSent = true;
  await assert.rejects(
    () =>
      solOps.runSolClaimNoid(
        { solDir: root, id: "bob-ops", send: true, typedConfirm: "SEND CLAIM_NOID 10 NOID ON DEVNET", noidRpc: "http://127.0.0.1:9601", allowSingleRpc: true },
        deps
      ),
    (e) => e.maybeSent === true && e.status === 400
  );
});

test("runSolHtlcAction auto-records pending_intent via sol intent set, refuses conflicting intent (409), uses real 64-hex solkey emit, enforces refund_close confirm, and wipes --secret-file", async (t) => {
  const root = makeTempSolDir(t);
  const nowSec = Math.floor(Date.now() / 1000);
  const bobPath = path.join(root, "bob-htlc.sol.json");
  fs.writeFileSync(
    bobPath,
    JSON.stringify(
      makeSolSwapJson({
        role: "bob",
        profile: "sol-devnet",
        asset: "sol",
        phase: "noid_funded",
        timelock: nowSec + 1200,
        lastVerdict: {
          action: "lock_sol",
          reason: null,
          blockers: [],
          noid_tip: 1050,
          sol_time: nowSec,
          checked_at: nowSec,
        },
      })
    ),
    "utf8"
  );
  const alicePath = path.join(root, "alice-htlc.sol.json");
  fs.writeFileSync(alicePath, JSON.stringify(makeSolSwapJson({ role: "alice", profile: "sol-devnet", asset: "sol", phase: "sol_locked" })), "utf8");

  // Track temp secret files created via fs wrapper so we can verify 0700 dir, 0600 mode, and zero-byte wipe + unlink.
  const trackedWrites = [];
  let failLiveClaim = false;
  const wrappedFs = Object.create(fs);
  wrappedFs.writeSync = (fd, buf, offset, len, pos) => {
    trackedWrites.push({ fd, copy: Buffer.from(buf.subarray(offset || 0, (offset || 0) + (len ?? buf.length))) });
    return fs.writeSync(fd, buf, offset, len, pos);
  };

  let lastObservedSecretFile = null;
  let lastObservedTmpDir = null;
  const spawnLog = [];
  const intentCalls = [];

  const execFileFn = (_bin, args, _opts, cb) => {
    if (args[0] === "sol" && args[1] === "intent" && args[2] === "set") {
      intentCalls.push([...args]);
      const swPath = args[args.indexOf("--swap") + 1];
      const swObj = JSON.parse(fs.readFileSync(swPath, "utf8"));
      swObj.pending_intent = {
        kind: args[args.indexOf("--kind") + 1],
        lock_id_hex: args[args.indexOf("--lock-id") + 1],
        escrow_pda: args[args.indexOf("--escrow-pda") + 1],
        timelock: Number(args[args.indexOf("--timelock") + 1]),
        created_at: 1735000050,
        tx_signature: null,
      };
      fs.writeFileSync(swPath, JSON.stringify(swObj, null, 2), "utf8");
      cb(null, JSON.stringify({ swap: swPath, pending_intent: swObj.pending_intent }), "");
      return;
    }
    if (args[0] === "sol" && args[1] === "intent" && args[2] === "clear") {
      intentCalls.push([...args]);
      const swPath = args[args.indexOf("--swap") + 1];
      const swObj = JSON.parse(fs.readFileSync(swPath, "utf8"));
      swObj.pending_intent = null;
      fs.writeFileSync(swPath, JSON.stringify(swObj, null, 2), "utf8");
      cb(null, JSON.stringify({ swap: swPath, pending_intent: null }), "");
      return;
    }
    cb(new Error(`Unexpected execFile: ${args.join(" ")}`));
  };

  const spawnFn = (bin, args, opts) => {
    spawnLog.push({ bin, args: [...args], envKeys: Object.keys(opts.env || {}), hasPass: Boolean(opts.env && opts.env.SWAP_PASSPHRASE) });
    assert.ok(!args.some((a) => String(a).includes(PASSPHRASE)), "passphrase NEVER in argv");
    if (args[0] === "sol" && args[1] === "solkey" && args[2] === "emit") {
      assert.equal(opts.env.SWAP_PASSPHRASE, PASSPHRASE);
      // L-1: real swap-cli sol solkey emit wire output (64 lowercase hex chars + newline)
      return makeFakeSpawnChild({ code: 0, stdout: TEST_BOB_SEED_HEX + "\n" });
    }
    if (args[0] === "sol" && args[1] === "secret") {
      assert.equal(opts.env.SWAP_PASSPHRASE, PASSPHRASE);
      return makeFakeSpawnChild({ code: 0, stdout: HEX64_C + "\n" });
    }
    // live.js call
    assert.equal(opts.env.SWAP_PASSPHRASE, undefined, "live.js env MUST NOT carry SWAP_PASSPHRASE");
    const cmd = args[1];
    assert.ok(args.includes("--key-stdin"));
    if (cmd === "claim") {
      const sfIdx = args.indexOf("--secret-file");
      assert.ok(sfIdx !== -1, "live.js claim MUST ALWAYS pass --secret-file with --key-stdin");
      lastObservedSecretFile = args[sfIdx + 1];
      lastObservedTmpDir = path.dirname(lastObservedSecretFile);
      if (process.platform !== "win32") {
        const dirMode = fs.statSync(lastObservedTmpDir).mode & 0o777;
        const fileMode = fs.statSync(lastObservedSecretFile).mode & 0o777;
        assert.equal(dirMode, 0o700);
        assert.equal(fileMode, 0o600);
      }
      if (failLiveClaim) {
        return makeFakeSpawnChild({ code: 1, stderr: "simulated claim error with https://a:b@rpc.example?token=ZZZ" });
      }
    }
    const isSend = args.includes("--send");
    if (isSend && !args.includes("--allow-no-intent")) {
      const swPath = args[args.indexOf("--swap") + 1];
      const swObj = JSON.parse(fs.readFileSync(swPath, "utf8"));
      assert.ok(swObj.pending_intent, `live.js ${cmd} --send expects pending_intent already persisted in swap file`);
    }
    return makeFakeSpawnChild({
      code: 0,
      stdout: JSON.stringify({
        sent: isSend,
        confirmed: isSend,
        lockId: HEX64_A,
        escrowPda: TEST_ESCROW_PDA,
        timelock: String(nowSec + 1200),
        txBase64: "RAW_TX_SHOULD_STRIP",
        revealedSecret: HEX64_C,
        warnings: ["https://u:pw@api.devnet.solana.com?api-key=ABC"],
      }),
    });
  };

  const deps = {
    fs: wrappedFs,
    execFile: execFileFn,
    spawn: spawnFn,
    swapCliPath: "/fake/swap-cli",
    liveJsPath: "/fake/live.js",
    passphrase: PASSPHRASE,
  };

  // Dry-run lock succeeds without typedConfirm, omits --send, and does NOT set pending_intent
  const lockDry = await solOps.runSolHtlcAction(
    { solDir: root, id: "bob-htlc", action: "lock", rpc: "https://api.devnet.solana.com", allowSingleRpc: true },
    deps
  );
  assert.equal(lockDry.dryRun, true);
  assert.equal(lockDry.sent, false);
  assert.equal(intentCalls.length, 0);
  assert.equal(lockDry.result.txBase64, undefined);
  assert.equal(lockDry.result.revealedSecret, undefined);
  assert.ok(!JSON.stringify(lockDry).includes("pw"));
  assert.ok(!JSON.stringify(lockDry).includes("ABC"));

  // Send lock requires exact typedConfirm
  await assert.rejects(
    () => solOps.runSolHtlcAction({ solDir: root, id: "bob-htlc", action: "lock", send: true, rpc: "https://api.devnet.solana.com", allowSingleRpc: true }, deps),
    (e) => e.code === "CONFIRM_REQUIRED"
  );

  // C-1: Send lock derives (lockId, escrowPda, timelock) via dry-run, persists pending_intent via `sol intent set`, then broadcasts `--send`
  const lockSend = await solOps.runSolHtlcAction(
    {
      solDir: root,
      id: "bob-htlc",
      action: "lock",
      send: true,
      typedConfirm: "SEND LOCK 0.1 SOL ON DEVNET",
      rpc: "https://api.devnet.solana.com",
      allowSingleRpc: true,
    },
    deps
  );
  assert.equal(lockSend.dryRun, false);
  assert.equal(lockSend.sent, true);
  assert.equal(intentCalls.length, 1, "should call swap-cli sol intent set once before --send");
  assert.equal(lockSend.swap.pendingIntent.kind, "lock_sol");
  assert.equal(lockSend.swap.pendingIntent.lockIdHex, HEX64_A);
  assert.equal(lockSend.swap.pendingIntent.escrowPda, TEST_ESCROW_PDA);

  // C-1: Repeating send with matching pending_intent reuses it (does NOT call intent set again)
  const lockSendRetry = await solOps.runSolHtlcAction(
    {
      solDir: root,
      id: "bob-htlc",
      action: "lock",
      send: true,
      typedConfirm: "SEND LOCK 0.1 SOL ON DEVNET",
      rpc: "https://api.devnet.solana.com",
      allowSingleRpc: true,
    },
    deps
  );
  assert.equal(lockSendRetry.sent, true);
  assert.equal(intentCalls.length, 1, "matching pending_intent must be reused");

  // C-1: Attempting a DIFFERENT action (`refund` while `lock_sol` is pending) MUST refuse with 409 PENDING_INTENT_CONFLICT (never overwrite!)
  await assert.rejects(
    () =>
      solOps.runSolHtlcAction(
        {
          solDir: root,
          id: "bob-htlc",
          action: "refund",
          send: true,
          typedConfirm: "SEND REFUND 0.1 SOL ON DEVNET",
          rpc: "https://api.devnet.solana.com",
          allowSingleRpc: true,
        },
        deps
      ),
    (e) => e.status === 409 && e.code === "PENDING_INTENT_CONFLICT" && e.maybeSent === false
  );

  // Clear pending_intent explicitly via runSolIntentClear
  const cleared = await solOps.runSolIntentClear({ solDir: root, id: "bob-htlc", force: true }, deps);
  assert.equal(cleared.ok, true);
  assert.equal(cleared.swap.pendingIntent, null);

  // H-3: refund + andClose requires SEND REFUND_CLOSE (NOT SEND REFUND)
  await assert.rejects(
    () =>
      solOps.runSolHtlcAction(
        {
          solDir: root,
          id: "bob-htlc",
          action: "refund",
          andClose: true,
          send: true,
          typedConfirm: "SEND REFUND 0.1 SOL ON DEVNET",
          rpc: "https://api.devnet.solana.com",
          allowSingleRpc: true,
        },
        deps
      ),
    (e) => e.code === "CONFIRM_REQUIRED" && e.expectedConfirm === "SEND REFUND_CLOSE 0.1 SOL ON DEVNET"
  );
  const refundCloseSend = await solOps.runSolHtlcAction(
    {
      solDir: root,
      id: "bob-htlc",
      action: "refund",
      andClose: true,
      send: true,
      typedConfirm: "SEND REFUND_CLOSE 0.1 SOL ON DEVNET",
      rpc: "https://api.devnet.solana.com",
      allowSingleRpc: true,
    },
    deps
  );
  assert.equal(refundCloseSend.sent, true);
  assert.equal(refundCloseSend.confirmKind, "refund_close");
  assert.equal(refundCloseSend.swap.pendingIntent.kind, "refund_sol");

  // Claim succeeds and cleans up + zero-byte overwrites secret file, and ACTIVE_TEMP_SECRET_FILES is empty
  trackedWrites.length = 0;
  const claimRes = await solOps.runSolHtlcAction(
    { solDir: root, id: "alice-htlc", action: "claim", rpc: "https://api.devnet.solana.com", allowSingleRpc: true },
    deps
  );
  assert.equal(claimRes.ok, true);
  assert.ok(lastObservedSecretFile);
  assert.equal(fs.existsSync(lastObservedSecretFile), false, "secret file must be unlinked");
  assert.equal(fs.existsSync(lastObservedTmpDir), false, "temp secret dir must be removed");
  assert.equal(solOps.ACTIVE_TEMP_SECRET_FILES.size, 0, "tracked temp secret files set must be empty after cleanup");
  assert.ok(trackedWrites.some((w) => w.copy.equals(Buffer.alloc(w.copy.length, 0))), "must overwrite temp secret file with zero bytes before unlink");

  // Even when live.js claim fails, temp secret file is wiped and deleted AND error URL creds are scrubbed
  failLiveClaim = true;
  trackedWrites.length = 0;
  lastObservedSecretFile = null;
  lastObservedTmpDir = null;
  await assert.rejects(
    () => solOps.runSolHtlcAction({ solDir: root, id: "alice-htlc", action: "claim", rpc: "https://rpc.example?token=ZZZ", allowSingleRpc: true }, deps),
    (e) => {
      assert.ok(!e.message.includes("b@"));
      assert.ok(!e.message.includes("ZZZ"));
      return true;
    }
  );
  assert.equal(fs.existsSync(lastObservedSecretFile), false);
  assert.equal(fs.existsSync(lastObservedTmpDir), false);
  assert.equal(solOps.ACTIVE_TEMP_SECRET_FILES.size, 0);
  assert.ok(trackedWrites.some((w) => w.copy.equals(Buffer.alloc(w.copy.length, 0))));

  // Refund (--and-close) dry-run & close dry-run on bob
  failLiveClaim = false;
  await solOps.runSolIntentClear({ solDir: root, id: "bob-htlc", force: true }, deps);
  const refundRes = await solOps.runSolHtlcAction(
    { solDir: root, id: "bob-htlc", action: "refund", andClose: true, rpc: "https://api.devnet.solana.com", allowSingleRpc: true },
    deps
  );
  assert.equal(refundRes.action, "refund");
  const closeRes = await solOps.runSolHtlcAction(
    { solDir: root, id: "bob-htlc", action: "close", rpc: "https://api.devnet.solana.com", allowSingleRpc: true },
    deps
  );
  assert.equal(closeRes.action, "close");

  // Role mismatch refused (Alice cannot lock)
  await assert.rejects(
    () => solOps.runSolHtlcAction({ solDir: root, id: "alice-htlc", action: "lock", rpc: "https://api.devnet.solana.com", allowSingleRpc: true }, deps),
    /requires a "bob" swap file/i
  );

  // C-1 & UX copy: deriveNextAction explains in plain English that Send saves the safety intent record before broadcast (no CLI jargon, never claims refresh records intent)
  const aliceRead = solOps.readSolSwapPublic(alicePath);
  assert.doesNotMatch(aliceRead.nextAction.detail, /Run Tick to record reveal_sol intent/i);
  assert.doesNotMatch(aliceRead.nextAction.detail, /swap-cli|Tick --write|--wallet/i);
  assert.match(aliceRead.nextAction.detail, /Sending automatically saves a safety intent record before broadcasting/i);

  const bobCreatedPath = path.join(root, "bob-created-copy.sol.json");
  fs.writeFileSync(bobCreatedPath, JSON.stringify(makeSolSwapJson({ role: "bob", phase: "created" })), "utf8");
  const bobCreated = solOps.readSolSwapPublic(bobCreatedPath);
  assert.equal(bobCreated.nextAction.kind, "selftest");
  assert.doesNotMatch(bobCreated.nextAction.label + " " + bobCreated.nextAction.detail, /swap-cli|selftest|Tick --write/i);
});

test("H-1: runSpawnCaptured delivers exact non-zero JSON payload over PassThrough and async Writable stdin and zeroes buf after stdin finishes", async () => {
  const payload = JSON.stringify({ address: TEST_ALICE_SOL, seedHex: TEST_ALICE_SEED_HEX }) + "\n";

  // 1. Real PassThrough stream consumer
  const bufPt = Buffer.from(payload, "utf8");
  const ptChunks = [];
  const resPt = await solOps.runSpawnCaptured("/fake/swap-cli", ["sol", "solkey", "new"], {
    env: {},
    stdinBuf: bufPt,
    spawnFn: () => {
      const child = new EventEmitter();
      const pt = new PassThrough();
      pt.on("data", (chunk) => ptChunks.push(Buffer.from(chunk)));
      pt.on("end", () => {
        child.stdout.end(JSON.stringify({ ok: true }) + "\n");
        child.stderr.end();
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
      });
      child.stdin = pt;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      return child;
    },
  });
  assert.equal(resPt.code, 0);
  assert.equal(Buffer.concat(ptChunks).toString("utf8"), payload, "PassThrough consumer must receive exact non-zero JSON payload");
  assert.equal(bufPt.every((b) => b === 0), true, "PassThrough stdin buffer must be zero-filled after stdin finishes");

  // 2. Delayed async Writable stream (models libuv PipeWrap async flush; synchronous buf.fill(0) would corrupt this to all 0x00!)
  const bufAsync = Buffer.from(payload, "utf8");
  const asyncChunks = [];
  const resAsync = await solOps.runSpawnCaptured("/fake/swap-cli", ["sol", "solkey", "new"], {
    env: {},
    stdinBuf: bufAsync,
    spawnFn: () => {
      const child = new EventEmitter();
      const sink = new Writable({
        write(chunk, _enc, cb) {
          setTimeout(() => {
            asyncChunks.push(Buffer.from(chunk));
            cb();
          }, 15);
        },
      });
      sink.on("finish", () => {
        child.stdout.end(JSON.stringify({ ok: true }) + "\n");
        child.stderr.end();
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
      });
      child.stdin = sink;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      return child;
    },
  });
  assert.equal(resAsync.code, 0);
  assert.equal(Buffer.concat(asyncChunks).toString("utf8"), payload, "async Writable child must receive exact non-zero JSON payload");
  assert.equal(bufAsync.every((b) => b === 0), true, "async Writable stdin buffer must be zero-filled after stdin finishes");
});

test("M-3: runKeyPipedLiveCommand and writeSecretToFdFromCli enforce timeouts (SIGTERM -> SIGKILL), kill peer on error, and check emitRes.error", async (t) => {
  const root = makeTempSolDir(t);
  const nowSec = Math.floor(Date.now() / 1000);
  const bobPath = path.join(root, "bob-m3.sol.json");
  fs.writeFileSync(
    bobPath,
    JSON.stringify(
      makeSolSwapJson({
        role: "bob",
        profile: "sol-devnet",
        asset: "sol",
        phase: "noid_funded",
        timelock: nowSec + 1200,
        lastVerdict: {
          action: "lock_sol",
          reason: null,
          blockers: [],
          noid_tip: 1050,
          sol_time: nowSec,
          checked_at: nowSec,
        },
      })
    ),
    "utf8"
  );
  const alicePath = path.join(root, "alice-m3.sol.json");
  fs.writeFileSync(alicePath, JSON.stringify(makeSolSwapJson({ role: "alice", profile: "sol-devnet", asset: "sol", phase: "sol_locked" })), "utf8");

  // 1. Timeout escalates SIGTERM -> SIGKILL on hung piped children
  const killedSignals = { emit: [], live: [] };
  const hangSpawn = (_bin, args) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const bucket = args[0] === "sol" ? killedSignals.emit : killedSignals.live;
    child.kill = (sig) => {
      bucket.push(sig);
    };
    return child;
  };
  await assert.rejects(
    () =>
      solOps.runSolHtlcAction(
        { solDir: root, id: "bob-m3", action: "lock", rpc: "https://api.devnet.solana.com", allowSingleRpc: true },
        { spawn: hangSpawn, timeoutMs: 30, killGraceMs: 25, passphrase: PASSPHRASE, swapCliPath: "/fake/swap-cli", liveJsPath: "/fake/live.js" }
      ),
    (e) => e.status === 504 && /timed out/i.test(e.message)
  );
  assert.ok(killedSignals.emit.includes("SIGTERM") && killedSignals.emit.includes("SIGKILL"));
  assert.ok(killedSignals.live.includes("SIGTERM") && killedSignals.live.includes("SIGKILL"));

  // 2. emitChild 'error' kills peer liveChild immediately and throws explicit emit error (even if liveChild would otherwise hang)
  const peerSignals = [];
  const emitErrorSpawn = (_bin, args) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    if (args[0] === "sol" && args[1] === "solkey" && args[2] === "emit") {
      child.kill = () => {};
      queueMicrotask(() => child.emit("error", new Error("spawn ENOENT swap-cli")));
    } else {
      child.kill = (sig) => {
        peerSignals.push(sig);
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", null, sig);
        child.emit("close", null, sig);
      };
    }
    return child;
  };
  await assert.rejects(
    () =>
      solOps.runSolHtlcAction(
        { solDir: root, id: "bob-m3", action: "lock", rpc: "https://api.devnet.solana.com", allowSingleRpc: true },
        { spawn: emitErrorSpawn, timeoutMs: 2000, killGraceMs: 50, passphrase: PASSPHRASE, swapCliPath: "/fake/swap-cli", liveJsPath: "/fake/live.js" }
      ),
    (e) => e.status === 500 && /ENOENT/.test(e.message) && e.maybeSent === false
  );
  assert.ok(peerSignals.includes("SIGTERM"), "liveChild peer must be killed immediately when emitChild errors");

  // 3. writeSecretToFdFromCli timeout escalates SIGTERM -> SIGKILL and cleans up temp secret file
  const secretSignals = [];
  const hangSecretSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = (sig) => secretSignals.push(sig);
    return child;
  };
  await assert.rejects(
    () =>
      solOps.runSolHtlcAction(
        { solDir: root, id: "alice-m3", action: "claim", rpc: "https://api.devnet.solana.com", allowSingleRpc: true },
        { spawn: hangSecretSpawn, timeoutMs: 30, killGraceMs: 25, passphrase: PASSPHRASE, swapCliPath: "/fake/swap-cli", liveJsPath: "/fake/live.js" }
      ),
    (e) => e.status === 504 && /timed out/i.test(e.message)
  );
  assert.ok(secretSignals.includes("SIGTERM") && secretSignals.includes("SIGKILL"));
  assert.equal(solOps.ACTIVE_TEMP_SECRET_FILES.size, 0, "temp secret file unregistered even after timeout");
});

test("L-1: offline contract check against real sol/scripts/live.js (--help and pending_intent refusal without network)", async (t) => {
  const realLiveJs = path.join(REPO, "sol", "scripts", "live.js");
  assert.equal(fs.existsSync(realLiveJs), true);

  // 1. Real live.js --help lists all expected commands & flags
  const helpRes = await solOps.runSpawnCaptured(process.execPath, [realLiveJs, "--help"], {
    env: { PATH: process.env.PATH || "" },
    timeoutMs: 10_000,
  });
  assert.equal(helpRes.code, 0, helpRes.stderr);
  for (const token of ["lock", "claim", "refund", "close", "status", "check-program", "keygen", "--key-stdin", "--secret-file", "--allow-no-intent"]) {
    assert.ok(helpRes.stdout.includes(token), `real live.js --help should mention ${token}`);
  }

  // 2. Real live.js lock --swap FILE --key-stdin --send WITHOUT pending_intent refuses offline BEFORE any RPC call
  const root = makeTempSolDir(t);
  const swapPath = path.join(root, "real-contract.sol.json");
  fs.writeFileSync(
    swapPath,
    JSON.stringify(makeSolSwapJson({ role: "bob", profile: "sol-devnet", asset: "sol", phase: "noid_funded" })),
    "utf8"
  );
  const seedBuf = Buffer.from(TEST_BOB_SEED_HEX + "\n", "utf8");
  const lockRefused = await solOps.runSpawnCaptured(
    process.execPath,
    [
      realLiveJs,
      "lock",
      "--swap",
      swapPath,
      "--key-stdin",
      "--cluster",
      "devnet",
      "--rpc",
      "https://127.0.0.1:1",
      "--allow-single-rpc",
      "--send",
    ],
    {
      env: { PATH: process.env.PATH || "" },
      stdinBuf: seedBuf,
      timeoutMs: 10_000,
    }
  );
  assert.notEqual(lockRefused.code, 0, "real live.js lock --send without pending_intent must exit non-zero");
  assert.match(lockRefused.stderr + lockRefused.stdout, /pending_intent/i);
  assert.equal(seedBuf.every((b) => b === 0), true, "seed buffer zeroed after real child_process stdin write");
});

test("getCapabilities reports mainnetBlocked, devnetSuggestedProgramId, freeze warnings, and handles missing solDir", (t) => {
  const missingDir = path.join(os.tmpdir(), `does-not-exist-sol-${process.pid}`);
  const capsMissing = solOps.getCapabilities(missingDir);
  assert.equal(capsMissing.ok, true);
  assert.equal(capsMissing.mainnetPinned, true);
  assert.equal(capsMissing.mainnetBlocked, false);
  assert.equal(capsMissing.devnetSuggestedProgramId, solOps.DEVNET_SUGGESTED_PROGRAM_ID);
  assert.equal(capsMissing.solDirExists, false);
  assert.deepEqual(capsMissing.swaps, []);

  const usdc = capsMissing.assets.find((a) => a.asset === "usdc");
  assert.ok(usdc && /Circle/i.test(usdc.freezeWarning) && usdc.stablecoinIssuerFreezeRisk === true);
  const sol = capsMissing.assets.find((a) => a.asset === "sol");
  assert.equal(sol.freezeWarning, null);
  assert.equal(sol.stablecoinIssuerFreezeRisk, false);

  const existing = makeTempSolDir(t);
  fs.writeFileSync(path.join(existing, "s1.sol.json"), JSON.stringify(makeSolSwapJson({ role: "alice" })), "utf8");
  const caps = solOps.getCapabilities(existing);
  assert.equal(caps.solDirExists, true);
  assert.equal(caps.count, 1);
  assert.equal(caps.swaps[0].id, "s1");
});

test("LOW-1: sol-rehearsal fails closed with HTTP 400 when rpc is omitted across check-program, status, and action", async (t) => {
  const root = makeTempSolDir(t);
  const rehearsalProg = solBase58.encodePubkey(Buffer.alloc(32, 0x45));
  fs.writeFileSync(
    path.join(root, "reh-bob.sol.json"),
    JSON.stringify(makeSolSwapJson({ role: "bob", profile: "sol-rehearsal", asset: "sol", phase: "noid_funded" })),
    "utf8"
  );
  let spawned = 0;
  const failIfSpawned = () => {
    spawned += 1;
    throw new Error("live.js must not be invoked when sol-rehearsal omits rpc");
  };
  const deps = {
    solDir: root,
    passphrase: PASSPHRASE,
    execFile: failIfSpawned,
    spawn: failIfSpawned,
    swapCliPath: "/fake/swap-cli",
    liveJsPath: "/fake/live.js",
  };
  const isRehearsalMissingRpc = (e) => e && e.status === 400 && /sol-rehearsal requires an explicit localnet RPC URL/i.test(e.message);

  await assert.rejects(
    () => solOps.runSolCheckProgram({ profile: "sol-rehearsal", programId: rehearsalProg }, deps),
    isRehearsalMissingRpc
  );
  await assert.rejects(
    () => solOps.runSolStatus({ solDir: root, id: "reh-bob" }, deps),
    isRehearsalMissingRpc
  );
  await assert.rejects(
    () => solOps.runSolHtlcAction({ solDir: root, id: "reh-bob", action: "lock" }, deps),
    isRehearsalMissingRpc
  );
  assert.equal(spawned, 0, "must fail closed before spawning any child process");
});

test("0.4.1 safety: runSolSweep pipes solkey emit into live.js sweep, enforces typed confirm, refuses self-sweep/missing key, and reports noidWalletConfigured", async (t) => {
  const root = makeTempSolDir(t);
  const swapObj = makeSolSwapJson({ role: "alice", profile: "sol-devnet", asset: "usdc", phase: "settled" });
  fs.writeFileSync(path.join(root, "sw1.sol.json"), JSON.stringify(swapObj), "utf8");
  const noKeyObj = makeSolSwapJson({ role: "alice", profile: "sol-devnet", asset: "sol", phase: "settled", hasSolKey: false });
  delete noKeyObj.sol_key;
  fs.writeFileSync(path.join(root, "nokey.sol.json"), JSON.stringify(noKeyObj), "utf8");

  assert.equal(solOps.getCapabilities(root).noidWalletConfigured, false);
  assert.equal(solOps.getCapabilities(root, { walletPath: "/tmp/fake.wallet" }).noidWalletConfigured, true);

  const dest = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x77)).publicKey32);
  const pubSwap = solOps.readSolSwapPublic(path.join(root, "sw1.sol.json"));
  const expected = solOps.expectedSweepConfirmText(pubSwap, { asset: "usdc", to: dest });
  assert.equal(expected, `SWEEP USDC TO ${dest.slice(0, 6)}...${dest.slice(-6)} ON DEVNET`);

  const spawnCalls = [];
  const fakeSpawn = (bin, args) => {
    spawnCalls.push({ bin, args });
    const EventEmitter = require("node:events");
    const { PassThrough } = require("node:stream");
    const ch = new EventEmitter();
    ch.stdin = new PassThrough();
    ch.stdout = new PassThrough();
    ch.stderr = new PassThrough();
    ch.kill = () => {};
    process.nextTick(() => {
      if (args[0] === "sol" && args[1] === "solkey") {
        ch.stdout.end("ab".repeat(32) + "\n");
      } else {
        ch.stdout.end(JSON.stringify({ ok: true, command: "sweep", asset: "usdc", to: dest, sent: args.includes("--send"), feeLamports: "5100", amountUnits: "25000000" }) + "\n");
      }
      ch.stderr.end();
      ch.emit("close", 0, null);
    });
    return ch;
  };
  const deps = { solDir: root, passphrase: PASSPHRASE, spawn: fakeSpawn, swapCliPath: "/fake/swap-cli", liveJsPath: "/fake/live.js" };

  // Missing sealed key -> 409
  await assert.rejects(
    () => solOps.runSolSweep({ id: "nokey", to: dest, asset: "sol", rpc: "https://api.devnet.solana.com", allowSingleRpc: true }, deps),
    (e) => e.status === 409 && /no sealed Solana key/i.test(e.message)
  );
  // Self-sweep -> 400
  await assert.rejects(
    () => solOps.runSolSweep({ id: "sw1", to: pubSwap.solKeyPubkey, asset: "sol", rpc: "https://api.devnet.solana.com", allowSingleRpc: true }, deps),
    (e) => e.status === 400 && /must be different/i.test(e.message)
  );
  // Missing typed confirm on send=true -> 400 CONFIRM_REQUIRED
  await assert.rejects(
    () => solOps.runSolSweep({ id: "sw1", to: dest, asset: "usdc", send: true, rpc: "https://api.devnet.solana.com", allowSingleRpc: true }, deps),
    (e) => e.status === 400 && e.code === "CONFIRM_REQUIRED" && e.expectedConfirm === expected
  );
  // Dry-run succeeds without --send and forwards --max-priority-fee
  const dry = await solOps.runSolSweep(
    { id: "sw1", to: dest, asset: "usdc", send: false, rpc: "https://api.devnet.solana.com", allowSingleRpc: true, priorityFee: "250000", maxPriorityFee: "500000" },
    deps
  );
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.expectedConfirm, expected);
  const liveCall = spawnCalls.find((c) => c.args.includes("sweep"));
  assert.ok(liveCall.args.includes("--max-priority-fee") && liveCall.args.includes("500000"));
  assert.equal(liveCall.args.includes("--send"), false);
  // Live send succeeds with exact typedConfirm
  const live = await solOps.runSolSweep(
    { id: "sw1", to: dest, asset: "usdc", send: true, typedConfirm: expected, rpc: "https://api.devnet.solana.com", allowSingleRpc: true },
    deps
  );
  assert.equal(live.ok, true);
  assert.equal(live.send, true);
  assert.equal(live.result.sent, true);
});

test("0.4.1 polish: runSolBalance, readSolBundle, and runSolKeyFileSweep enforce fail-closed checks and secret hygiene", async (t) => {
  const root = makeTempSolDir(t);
  const aliceObj = makeSolSwapJson({ role: "alice", profile: "sol-devnet", asset: "usdc", phase: "created" });
  fs.writeFileSync(path.join(root, "al1.sol.json"), JSON.stringify(aliceObj), "utf8");
  const bobObj = makeSolSwapJson({ role: "bob", profile: "sol-devnet", asset: "sol", phase: "noid_funded", hasSolKey: false });
  delete bobObj.sol_key;
  fs.writeFileSync(path.join(root, "bo1.sol.json"), JSON.stringify(bobObj), "utf8");

  // 1. runSolBalance: uses solKeyPubkey when present, falls back to bobSender when absent, passes --allow-plain-http for loopback on non-mainnet, scrubs URLs
  const balCalls = [];
  const balExecFile = (_bin, args, _opts, cb) => {
    balCalls.push(args);
    const addr = args[args.indexOf("--address") + 1];
    const asset = args[args.indexOf("--asset") + 1];
    const payload = {
      cluster: "devnet",
      address: addr,
      solLamports: "12029130",
      sol: "0.01202913",
      commitment: "finalized",
      warnings: ["rpc note https://rpc.example?api-key=TOPSECRET"],
      ...(asset === "usdc"
        ? {
            token: {
              asset: "usdc",
              symbol: "USDC",
              exists: true,
              amountUnits: "25000000",
              amount: "25",
              isFrozen: false,
            },
          }
        : {}),
    };
    cb(null, JSON.stringify(payload) + "\n", "");
  };
  const balAlice = await solOps.runSolBalance(
    { solDir: root, id: "al1", rpc: "http://127.0.0.1:8899", allowSingleRpc: true },
    { execFile: balExecFile, liveJsPath: "/fake/live.js" }
  );
  assert.equal(balAlice.ok, true);
  assert.equal(balAlice.address, aliceObj.sol_key.pubkey);
  assert.equal(balAlice.asset, "usdc");
  assert.equal(balAlice.balance.solLamports, "12029130");
  assert.equal(balAlice.balance.token.amount, "25");
  assert.equal(balCalls[0].includes("--allow-plain-http"), false, "live.js balance does not accept --allow-plain-http");
  const realLive = require(path.resolve(__dirname, "..", "..", "..", "sol", "scripts", "live.js"));
  assert.doesNotThrow(() => realLive.parseArgs(balCalls[0].slice(1)), "runSolBalance args must parse cleanly in live.js");
  assert.doesNotMatch(balAlice.balance.warnings[0], /TOPSECRET/);

  const balBob = await solOps.runSolBalance(
    { solDir: root, id: "bo1", rpc: "https://api.devnet.solana.com", allowSingleRpc: true },
    { execFile: balExecFile, liveJsPath: "/fake/live.js" }
  );
  assert.equal(balBob.address, bobObj.public.sol.bob_sender);
  assert.equal(balBob.asset, "sol");
  assert.equal(balCalls[1].includes("--allow-plain-http"), false);

  // 2. readSolBundle: missing -> 404, Bob -> 400, valid Alice -> 200 preserving opening_hex, symlink/size/secret -> 400
  assert.throws(
    () => solOps.readSolBundle({ solDir: root, id: "al1" }),
    (e) => e.status === 404 && /Bundle file not found/i.test(e.message)
  );
  assert.throws(
    () => solOps.readSolBundle({ solDir: root, id: "bo1" }),
    (e) => e.status === 400 && /Only Alice/i.test(e.message)
  );
  const validBundle = { ...aliceObj.public, opening_hex: "aa".repeat(699) };
  fs.writeFileSync(path.join(root, "al1.bundle.json"), JSON.stringify(validBundle, null, 2), "utf8");
  const readRes = solOps.readSolBundle({ solDir: root, id: "al1" });
  assert.equal(readRes.ok, true);
  assert.equal(readRes.id, "al1");
  assert.equal(readRes.filename, "al1.bundle.json");
  const parsedBundle = JSON.parse(readRes.bundleText);
  assert.equal(parsedBundle.opening_hex, "aa".repeat(699));
  assert.equal(parsedBundle.hashlock, aliceObj.public.hashlock);

  // Reject secret-bearing bundle
  fs.writeFileSync(path.join(root, "al1.bundle.json"), JSON.stringify({ ...validBundle, sealed_secret: { ct: "nope" } }), "utf8");
  assert.throws(
    () => solOps.readSolBundle({ solDir: root, id: "al1" }),
    (e) => e.status === 400 && /secret/i.test(e.message)
  );
  // Reject > 64 KiB bundle
  fs.writeFileSync(path.join(root, "al1.bundle.json"), JSON.stringify({ ...validBundle, pad: "x".repeat(70000) }), "utf8");
  assert.throws(
    () => solOps.readSolBundle({ solDir: root, id: "al1" }),
    (e) => e.status === 400 && /64 KiB/i.test(e.message)
  );
  // Reject symlink bundle
  fs.unlinkSync(path.join(root, "al1.bundle.json"));
  fs.writeFileSync(path.join(root, "other.json"), JSON.stringify(validBundle), "utf8");
  fs.symlinkSync(path.join(root, "other.json"), path.join(root, "al1.bundle.json"));
  assert.throws(
    () => solOps.readSolBundle({ solDir: root, id: "al1" }),
    (e) => e.status === 400 && /symlink/i.test(e.message)
  );

  // 3. runSolKeyFileSweep: standalone sol-key.json rescue sweep
  const keyDir = makeTempSolDir(t);
  const keyFile = path.join(keyDir, solOps.OFFER_KEY_FILE);
  const offerPubkey = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x55)).publicKey32);
  const dest = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x77)).publicKey32);
  fs.writeFileSync(keyFile, JSON.stringify({ version: 1, pubkey: offerPubkey, sealed: { ct: "ok" } }), "utf8");

  const passCtxs = [];
  const spawnCalls = [];
  const fakeSpawn = (bin, args) => {
    spawnCalls.push({ bin, args });
    const EventEmitter = require("node:events");
    const { PassThrough } = require("node:stream");
    const ch = new EventEmitter();
    ch.stdin = new PassThrough();
    ch.stdout = new PassThrough();
    ch.stderr = new PassThrough();
    ch.kill = () => {};
    process.nextTick(() => {
      if (args[0] === "sol" && args[1] === "solkey") {
        ch.stdout.end("cd".repeat(32) + "\n");
      } else {
        ch.stdout.end(JSON.stringify({ ok: true, command: "sweep", asset: "sol", from: offerPubkey, to: dest, sweepLamports: "12029130", feeLamports: "5100", sent: args.includes("--send") }) + "\n");
      }
      ch.stderr.end();
      ch.emit("close", 0, null);
    });
    return ch;
  };
  const kfDeps = {
    spawn: fakeSpawn,
    swapCliPath: "/fake/swap-cli",
    liveJsPath: "/fake/live.js",
    getPassphrase: async (ctx) => {
      passCtxs.push(ctx);
      return PASSPHRASE;
    },
  };
  const expOfferSweep = solOps.expectedSweepConfirmText({ profile: "sol-mainnet", asset: "sol" }, { asset: "sol", to: dest });
  assert.equal(expOfferSweep, `SWEEP SOL TO ${dest.slice(0, 6)}...${dest.slice(-6)} ON MAINNET`);

  // Self-sweep refused
  await assert.rejects(
    () => solOps.runSolKeyFileSweep({ keyFile, pubkey: offerPubkey, swapId: "offer-aaaaaaaaaaaa", profile: "sol-mainnet", asset: "sol", to: offerPubkey }, kfDeps),
    (e) => e.status === 400 && /must be different/i.test(e.message)
  );
  // Missing typedConfirm on send=true refused
  await assert.rejects(
    () => solOps.runSolKeyFileSweep({ keyFile, pubkey: offerPubkey, swapId: "offer-aaaaaaaaaaaa", profile: "sol-mainnet", asset: "sol", to: dest, send: true }, kfDeps),
    (e) => e.status === 400 && e.code === "CONFIRM_REQUIRED" && e.expectedConfirm === expOfferSweep
  );
  // Dry-run succeeds with mainnet default RPCs and resolves passphrase for offer-aaaaaaaaaaaa
  const dryKf = await solOps.runSolKeyFileSweep(
    { keyFile, pubkey: offerPubkey, swapId: "offer-aaaaaaaaaaaa", profile: "sol-mainnet", asset: "sol", to: dest, send: false },
    kfDeps
  );
  assert.equal(dryKf.ok, true);
  assert.equal(dryKf.dryRun, true);
  assert.equal(passCtxs[0].swapId, "offer-aaaaaaaaaaaa");
  const emitCall = spawnCalls.find((c) => c.args[0] === "sol" && c.args[1] === "solkey" && c.args[2] === "emit");
  assert.ok(emitCall.args.includes(fs.realpathSync(keyFile)));
  // Live send succeeds with exact confirm
  const liveKf = await solOps.runSolKeyFileSweep(
    { keyFile, pubkey: offerPubkey, swapId: "offer-aaaaaaaaaaaa", profile: "sol-mainnet", asset: "sol", to: dest, send: true, typedConfirm: expOfferSweep },
    kfDeps
  );
  assert.equal(liveKf.ok, true);
  assert.equal(liveKf.send, true);
  assert.equal(liveKf.result.sent, true);

  // Symlink keyFile refused
  const symDir = makeTempSolDir(t);
  const symKey = path.join(symDir, solOps.OFFER_KEY_FILE);
  fs.symlinkSync(keyFile, symKey);
  await assert.rejects(
    () => solOps.runSolKeyFileSweep({ keyFile: symKey, pubkey: offerPubkey, swapId: "offer-aaaaaaaaaaaa", profile: "sol-mainnet", asset: "sol", to: dest }, kfDeps),
    (e) => e.status === 400 && /symlink/i.test(e.message)
  );
});

test("Track 2C: runSolDepositPlan verifies exact flags against real sol/scripts/live.js parseArgs, enriches display fields, and enforces fail-closed guards", async (t) => {
  const realLive = require(path.join(REPO, "sol", "scripts", "live.js"));
  const dir = makeTempSolDir(t);

  const devBobPath = path.join(dir, "bob-sol.sol.json");
  fs.writeFileSync(devBobPath, JSON.stringify(makeSolSwapJson({ role: "bob", profile: "sol-devnet", asset: "sol", phase: "noid_funded" })), "utf8");

  const devUsdcPath = path.join(dir, "bob-usdc.sol.json");
  fs.writeFileSync(devUsdcPath, JSON.stringify(makeSolSwapJson({ role: "bob", profile: "sol-devnet", asset: "usdc", phase: "noid_funded", sol_amount_units: "25500000" })), "utf8");

  const mainnetPath = path.join(dir, "main-sol.sol.json");
  fs.writeFileSync(
    mainnetPath,
    JSON.stringify(
      makeSolSwapJson({
        role: "bob",
        profile: "sol-mainnet",
        asset: "sol",
        phase: "noid_funded",
        program_id: solInv.SOL_PINNED_PROGRAMS.mainnet,
      })
    ),
    "utf8"
  );

  // Symlinked swap refused
  const symSwapPath = path.join(dir, "sym-swap.sol.json");
  fs.symlinkSync(devBobPath, symSwapPath);

  const calls = [];
  const fakeExecFile = (bin, args, opts, cb) => {
    calls.push({ bin, args: [...args], env: { ...(opts && opts.env) } });
    // Contract check: real sol/scripts/live.js parseArgs MUST accept every flag we emit!
    const parsedCli = realLive.parseArgs(args.slice(1));
    assert.equal(parsedCli.command, "deposit-plan");
    assert.ok(!args.includes("--key") && !args.includes("--key-stdin") && !args.includes("--send") && !args.includes("--secret-file"));
    assert.equal(opts && opts.env && opts.env.SWAP_PASSPHRASE, undefined, "no passphrase env for read-only deposit-plan");

    const isUsdc = parsedCli.args.swap.endsWith("bob-usdc.sol.json");
    const isMain = parsedCli.args.swap.endsWith("main-sol.sol.json");
    const rawPlan = {
      ok: true,
      command: "deposit-plan",
      ready: !isUsdc,
      role: "bob",
      asset: isUsdc ? "usdc" : "sol",
      symbol: isUsdc ? "USDC" : "SOL",
      decimals: isUsdc ? 6 : 9,
      is_native: !isUsdc,
      cluster: isMain ? "mainnet-beta" : "devnet",
      deposit_address: TEST_BOB_SOL,
      sol_required_lamports: isUsdc ? "5425160" : "103390880",
      sol_required: isUsdc ? "0.005425160" : "0.103390880",
      sol_balance_lamports: isUsdc ? "2000000" : "150000000",
      sol_balance: isUsdc ? "0.002000000" : "0.150000000",
      sol_shortfall_lamports: isUsdc ? "3425160" : "0",
      sol_shortfall: isUsdc ? "0.003425160" : "0.000000000",
      token_required_units: isUsdc ? "25500000" : "0",
      token_required: isUsdc ? "25.500000" : "0",
      token_balance_units: isUsdc ? "10000000" : "0",
      token_balance: isUsdc ? "10.000000" : "0",
      token_shortfall_units: isUsdc ? "15500000" : "0",
      token_shortfall: isUsdc ? "15.500000" : "0",
      breakdown: [
        { label: "Escrow PDA rent (228 bytes)", lamports: "2480000", sol: "0.002480000" },
        { label: "Estimated lock transaction fee", lamports: "5000", sol: "0.000005000" },
      ],
      escrow_already_locked: false,
      checked_at: "2026-12-06T12:00:00.000Z",
      warnings: ["Check https://rpc-a.example/v2/TOP_SECRET_KEY?api-key=LEAK99"],
      swap: { file: parsedCli.args.swap, role: "bob", profile: isMain ? "sol-mainnet" : "sol-devnet" },
    };
    cb(null, JSON.stringify(rawPlan) + "\n", "");
  };

  // 1. Devnet dual-RPC + priority fees -> exact flags verified by real live.parseArgs
  const resSol = await solOps.runSolDepositPlan({
    solDir: dir,
    id: "bob-sol",
    solRpc: "https://rpc-a.example/v2/TOP_SECRET_KEY?api-key=LEAK99",
    solRpc2: "https://rpc-b.example",
    priorityFee: "5000",
    maxPriorityFee: "50000",
    liveJsPath: path.join(REPO, "sol", "scripts", "live.js"),
    nodeBin: process.execPath,
    timeoutMs: 15000,
    execFile: fakeExecFile,
  });
  assert.equal(resSol.ok, true, JSON.stringify(resSol));
  assert.equal(resSol.plan.ready, true);
  assert.equal(resSol.plan.deposit_address, TEST_BOB_SOL);
  assert.equal(resSol.plan.asset, "sol");
  assert.equal(resSol.plan.role, "bob");
  assert.equal(resSol.plan.cluster, "devnet");
  assert.equal(resSol.plan.sol_required_lamports, "103390880");
  assert.equal(resSol.plan.sol_required_sol, "0.10339088");
  assert.equal(resSol.plan.sol_balance_lamports, "150000000");
  assert.equal(resSol.plan.sol_balance_sol, "0.15");
  assert.equal(resSol.plan.sol_shortfall_lamports, "0");
  assert.equal(resSol.plan.sol_shortfall_sol, "0");
  assert.equal(resSol.plan.token_required_units, "0");
  assert.equal(resSol.plan.token_required_display, "0");
  assert.equal(resSol.plan.token_balance_units, "0");
  assert.equal(resSol.plan.token_balance_display, "0");
  assert.equal(resSol.plan.token_shortfall_units, "0");
  assert.equal(resSol.plan.token_shortfall_display, "0");
  assert.equal(resSol.plan.checked_at, "2026-12-06T12:00:00.000Z");
  assert.equal(resSol.plan.breakdown.length, 2);
  assert.equal(resSol.plan.swap.file, undefined, "absolute swap file path must not leak");
  assert.ok(!JSON.stringify(resSol).includes("TOP_SECRET_KEY"), "RPC path secret must be scrubbed");
  assert.ok(!JSON.stringify(resSol).includes("LEAK99"), "RPC query secret must be scrubbed");
  assert.ok(calls[0].args.includes("--priority-fee") && calls[0].args.includes("5000"));
  assert.ok(calls[0].args.includes("--max-priority-fee") && calls[0].args.includes("50000"));

  // 2. Devnet USDC with single-RPC + allow-plain-http -> display fields & flags verified
  const resUsdc = await solOps.runSolDepositPlan({
    solDir: dir,
    id: "bob-usdc",
    solRpc: "http://10.0.0.5:8899",
    allowSingleRpc: true,
    allowPlainHttp: true,
    execFile: fakeExecFile,
  });
  assert.equal(resUsdc.ok, true, JSON.stringify(resUsdc));
  assert.equal(resUsdc.plan.ready, false);
  assert.equal(resUsdc.plan.sol_shortfall_sol, "0.00342516");
  assert.equal(resUsdc.plan.token_required_units, "25500000");
  assert.equal(resUsdc.plan.token_required_display, "25.5");
  assert.equal(resUsdc.plan.token_balance_units, "10000000");
  assert.equal(resUsdc.plan.token_balance_display, "10");
  assert.equal(resUsdc.plan.token_shortfall_units, "15500000");
  assert.equal(resUsdc.plan.token_shortfall_display, "15.5");
  assert.ok(calls[1].args.includes("--allow-single-rpc"));
  assert.ok(calls[1].args.includes("--allow-plain-http"));

  // 3. Mainnet defaults to dual HTTPS RPCs and NEVER passes --allow-single-rpc or --allow-plain-http
  const resMain = await solOps.runSolDepositPlan({
    solDir: dir,
    id: "main-sol",
    execFile: fakeExecFile,
  });
  assert.equal(resMain.ok, true, JSON.stringify(resMain));
  assert.equal(resMain.plan.cluster, "mainnet-beta");
  assert.ok(!calls[2].args.includes("--allow-single-rpc"));
  assert.ok(!calls[2].args.includes("--allow-plain-http"));

  // 4. Mainnet fails closed on allowSingleRpc, allowPlainHttp, single RPC, or plain http://
  const mainSingleFlag = await solOps.runSolDepositPlan({
    solDir: dir,
    id: "main-sol",
    solRpc: "https://rpc-a.example",
    solRpc2: "https://rpc-b.example",
    allowSingleRpc: true,
    execFile: fakeExecFile,
  });
  assert.equal(mainSingleFlag.ok, false);
  assert.equal(mainSingleFlag.code, "INVALID_RPC");

  const mainPlainFlag = await solOps.runSolDepositPlan({
    solDir: dir,
    id: "main-sol",
    solRpc: "https://rpc-a.example",
    solRpc2: "https://rpc-b.example",
    allowPlainHttp: true,
    execFile: fakeExecFile,
  });
  assert.equal(mainPlainFlag.ok, false);
  assert.equal(mainPlainFlag.code, "INVALID_RPC");

  const mainOneRpc = await solOps.runSolDepositPlan({
    solDir: dir,
    id: "main-sol",
    solRpc: "https://rpc-a.example",
    execFile: fakeExecFile,
  });
  assert.equal(mainOneRpc.ok, false);
  assert.equal(mainOneRpc.code, "INVALID_RPC");

  const mainHttpRpc = await solOps.runSolDepositPlan({
    solDir: dir,
    id: "main-sol",
    solRpc: "http://127.0.0.1:8899",
    solRpc2: "https://rpc-b.example",
    execFile: fakeExecFile,
  });
  assert.equal(mainHttpRpc.ok, false);
  assert.equal(mainHttpRpc.code, "INVALID_RPC");

  // 5. Symlink, traversal, missing swap, and invalid priority fee fail closed
  const symRes = await solOps.runSolDepositPlan({ solDir: dir, id: "sym-swap", solRpc: "https://rpc-a.example", allowSingleRpc: true, execFile: fakeExecFile });
  assert.equal(symRes.ok, false);
  assert.match(symRes.error, /symlink/i);

  const travRes = await solOps.runSolDepositPlan({ solDir: dir, id: "../etc/passwd", execFile: fakeExecFile });
  assert.equal(travRes.ok, false);

  const missingRes = await solOps.runSolDepositPlan({ solDir: dir, id: "does-not-exist", execFile: fakeExecFile });
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.code, "SWAP_NOT_FOUND");

  const badFeeRes = await solOps.runSolDepositPlan({
    solDir: dir,
    id: "bob-sol",
    solRpc: "https://rpc-a.example",
    allowSingleRpc: true,
    priorityFee: "50000",
    maxPriorityFee: "10000",
    execFile: fakeExecFile,
  });
  assert.equal(badFeeRes.ok, false);
  assert.equal(badFeeRes.code, "INVALID_FEE");

  // 6. Error redaction when child process fails with RPC credentials in stderr
  const errRes = await solOps.runSolDepositPlan({
    solDir: dir,
    id: "bob-sol",
    solRpc: "https://rpc-a.example/v2/SECRET_PATH_TOKEN?api-key=SECRET_QUERY",
    allowSingleRpc: true,
    execFile: (_bin, _args, _opts, cb) => {
      const err = new Error("exit 1");
      err.code = 1;
      cb(err, "", "RPC error https://rpc-a.example/v2/SECRET_PATH_TOKEN?api-key=SECRET_QUERY failed");
    },
  });
  assert.equal(errRes.ok, false);
  assert.ok(!errRes.error.includes("SECRET_PATH_TOKEN"));
  assert.ok(!errRes.error.includes("SECRET_QUERY"));
});

test("Track 3C: runSolBundleDigest, runSolSignMessage, runSolVerifyMessage, and solBoardReasons enforce domain lock, symlink refusal, zero-disk pipe, and Amendment F", async (t) => {
  const liveSol = require(path.join(REPO, "sol", "scripts", "live.js"));

  const dir = makeTempSolDir(t);
  const digestHex = "ab".repeat(32);
  const checkHex = digestHex.slice(0, 16);
  const swapPath = path.join(dir, "bob-handover.sol.json");
  const swapRaw = makeSolSwapJson({ role: "bob", profile: "sol-devnet", asset: "sol" });
  fs.writeFileSync(swapPath, JSON.stringify(swapRaw, null, 2), { mode: 0o600 });
  fs.symlinkSync(swapPath, path.join(dir, "sym-handover.sol.json"));

  // 1. runSolBundleDigest: invokes `swap-cli sol bundle <file> --json` passphrase-free, refuses symlinks & malformed output
  let seenBundleArgs = null;
  let seenBundleEnv = null;
  const fakeBundleExec = (_bin, args, opts, cb) => {
    seenBundleArgs = args;
    seenBundleEnv = opts && opts.env;
    cb(
      null,
      JSON.stringify({
        chain: "solana",
        bundle_digest: digestHex,
        bundle_check: checkHex,
        opening_hex_len: 128,
        public: { amount_micronoid: 50000000 },
      }),
      "",
    );
  };
  const dRes = await solOps.runSolBundleDigest(
    { solDir: dir, id: "bob-handover", swapCliBin: "/fake/swap-cli" },
    { execFile: fakeBundleExec },
  );
  assert.deepEqual(dRes, {
    ok: true,
    bundle_digest: digestHex,
    bundle_check: checkHex,
    opening_hex_len: 128,
  });
  assert.equal(seenBundleArgs[0], "sol");
  assert.equal(seenBundleArgs[1], "bundle");
  assert.equal(seenBundleArgs[3], "--json");
  assert.equal("SWAP_PASSPHRASE" in (seenBundleEnv || {}), false, "bundle digest must be passphrase-free");

  // Symlink refused
  await assert.rejects(
    () => solOps.runSolBundleDigest({ solDir: dir, id: "sym-handover" }, { execFile: fakeBundleExec }),
    (e) => e.status === 400 && /symlink/i.test(e.message),
  );
  // Malformed digest/check mismatch refused
  await assert.rejects(
    () =>
      solOps.runSolBundleDigest(
        { solDir: dir, id: "bob-handover" },
        {
          execFile: (_b, _a, _o, cb) =>
            cb(null, JSON.stringify({ bundle_digest: digestHex, bundle_check: "0000000000000000", opening_hex_len: 128 }), ""),
        },
      ),
    (e) => e.status === 500 && /malformed/i.test(e.message),
  );

  // 2. runSolSignMessage: strictly validates `"no1d-swap-sol-v1 "` domain BEFORE touching any key or passphrase!
  const { signingText } = require("../lib/board/handover");
  let keyTouched = false;
  const validAddrMsg = signingText("addresses", { offer: "aa".repeat(32), take: "bb".repeat(32), bob_noid: BOB_NOID, bob_sender: TEST_BOB_SOL }, "sol");
  const validCheckedMsg = signingText("checked", { offer: "aa".repeat(32), take: "bb".repeat(32), digest: digestHex }, "sol");
  for (const badMsg of [
    signingText("checked", { offer: "aa".repeat(32), take: "bb".repeat(32), digest: digestHex }, "evm"),
    "arbitrary Solana transaction payload",
    "",
    validAddrMsg + "\nInjected: line",
    "no1d-swap-sol-v1 evil\n" + "aa".repeat(32),
  ]) {
    await assert.rejects(
      () =>
        solOps.runSolSignMessage(
          { solDir: dir, id: "bob-handover", message: badMsg },
          {
            getPassphrase: async () => {
              keyTouched = true;
              return "super-secret-passphrase-1234";
            },
          },
        ),
      (e) => e.status === 400,
      `must reject non-domain message: ${JSON.stringify(badMsg)}`,
    );
  }
  assert.equal(keyTouched, false, "domain rejection must happen BEFORE touching key or passphrase");

  // 3. runSolSignMessage zero-disk pipe (swap-cli sol solkey emit -> live.js sign-message --keypair-stdin) + real Ed25519 sign & verify!
  const seed32 = Buffer.alloc(32, 0x42);
  const kp = solEd25519.keypairFromSeed(seed32);
  const signerB58 = solBase58.encodePubkey(kp.publicKey32);
  const seedHex64 = seed32.toString("hex");
  let pipedKeyInput = null;
  let seenEmitArgs = null;
  let seenLiveArgs = null;
  const fakeSpawn = (bin, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => {};
    if (args[0] === "sol" && args[1] === "solkey" && args[2] === "emit") {
      seenEmitArgs = args;
      setImmediate(() => {
        child.stdout.end(seedHex64 + "\n");
        child.stderr.end();
        child.emit("close", 0, null);
      });
    } else {
      seenLiveArgs = args;
      const chunks = [];
      child.stdin.on("data", (c) => chunks.push(c));
      child.stdin.on("end", () => {
        pipedKeyInput = Buffer.concat(chunks).toString("utf8").trim();
        const msgIdx = args.indexOf("--message");
        const msgText = args[msgIdx + 1];
        const signed = liveSol.signHandoverMessage(msgText, Buffer.from(pipedKeyInput, "hex"));
        child.stdout.end(JSON.stringify(signed));
        child.stderr.end();
        child.emit("close", 0, null);
      });
    }
    return child;
  };
  const signRes = await solOps.runSolSignMessage(
    {
      solDir: dir,
      id: "bob-handover",
      message: validCheckedMsg,
      passphrase: "test-vault-passphrase-1234",
      swapCliBin: "/fake/swap-cli",
    },
    { spawn: fakeSpawn },
  );
  assert.equal(signRes.ok, true);
  assert.equal(signRes.signer, signerB58);
  assert.match(signRes.signature, /^0x[0-9a-f]{128}$/);
  assert.deepEqual(seenEmitArgs.slice(0, 3), ["sol", "solkey", "emit"]);
  assert.equal(seenLiveArgs.includes("sign-message"), true);
  assert.equal(seenLiveArgs.includes("--keypair-stdin"), true);
  assert.equal(pipedKeyInput, seedHex64, "32-byte seed hex must be piped via stdin");

  // 4. runSolVerifyMessage (in-process & subprocess): accepts valid, rejects tampered/wrong signer/bad domain
  const vOk = await solOps.runSolVerifyMessage({
    signer: signRes.signer,
    signature: signRes.signature,
    message: validCheckedMsg,
  });
  assert.equal(vOk.ok, true);
  assert.equal(vOk.valid, true);
  assert.equal(vOk.signer, signerB58);

  const vTampered = await solOps.runSolVerifyMessage({
    signer: signRes.signer,
    signature: signRes.signature,
    message: validCheckedMsg.replace(digestHex, "cd".repeat(32)),
  });
  assert.equal(vTampered.valid, false);

  const otherSigner = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x99)).publicKey32);
  const vWrongSigner = await solOps.runSolVerifyMessage({
    signer: otherSigner,
    signature: signRes.signature,
    message: validCheckedMsg,
  });
  assert.equal(vWrongSigner.valid, false);

  const vBadDomain = await solOps.runSolVerifyMessage({
    signer: signRes.signer,
    signature: signRes.signature,
    message: "not a handover message",
  });
  assert.equal(vBadDomain.valid, false);

  // 5. solBoardReasons: enforces sig_verified, checked_digest === bundleDigest, !files_changed, !stopped; Amendment F never blocks exits/sweeps
  const swapPub = solOps.readSolSwapPublic(swapPath);
  const goodHandover = {
    sig_verified: true,
    checked_digest: digestHex,
    bob_sender: TEST_BOB_SOL,
    files_changed: false,
    stopped: false,
    at_ms: 1_800_000_000_000,
  };
  assert.deepEqual(
    solOps.solBoardReasons({ swap: swapPub, handover: goodHandover, bundleDigest: digestHex, spendKind: "lock_sol", nowS: 1_800_000_010 }),
    [],
  );
  assert.deepEqual(
    solOps.solBoardReasons({ swap: swapPub, handover: goodHandover, bundleDigest: digestHex, spendKind: "fund_noid", nowS: 1_800_000_010 }),
    [],
  );

  // Failure modes
  assert.ok(
    solOps.solBoardReasons({ swap: swapPub, handover: null, bundleDigest: digestHex, spendKind: "lock_sol" }).some((r) => r.code === "handover_check_missing"),
  );
  assert.ok(
    solOps.solBoardReasons({ swap: swapPub, handover: { ...goodHandover, sig_verified: false }, bundleDigest: digestHex, spendKind: "lock_sol" }).some((r) => r.code === "handover_check_sender"),
  );
  assert.ok(
    solOps.solBoardReasons({ swap: swapPub, handover: { ...goodHandover, bob_sender: otherSigner }, bundleDigest: digestHex, spendKind: "lock_sol" }).some((r) => r.code === "handover_check_sender"),
  );
  assert.ok(
    solOps.solBoardReasons({ swap: swapPub, handover: { ...goodHandover, checked_digest: "ee".repeat(32) }, bundleDigest: digestHex, spendKind: "lock_sol" }).some((r) => r.code === "handover_digest_mismatch"),
  );
  assert.ok(
    solOps.solBoardReasons({ swap: swapPub, handover: { ...goodHandover, files_changed: true }, bundleDigest: digestHex, spendKind: "lock_sol" }).some((r) => r.code === "handover_digest_stale"),
  );
  assert.ok(
    solOps.solBoardReasons({ swap: swapPub, handover: { ...goodHandover, stopped: true }, bundleDigest: digestHex, spendKind: "lock_sol" }).some((r) => r.code === "board_stopped"),
  );
  assert.ok(
    solOps.solBoardReasons({ swap: swapPub, handover: goodHandover, bundleDigest: digestHex, spendKind: "lock_sol", nowS: 1_800_000_200 }).some((r) => r.code === "handover_digest_stale"),
  );

  // [C-3 & L-2] Regression: stop-object blocks lock_sol/fund_noid, camelCase sigVerified works, omitted handoverSigner fails closed!
  const stopObject = {
    code: "cancelled_here",
    reason: "cancelled here",
    at: 1_800_000_005,
    nothingFunded: true,
    endsSwap: false,
    keepWatching: true,
    keepRecovery: true,
  };
  assert.ok(
    solOps.solBoardReasons({ swap: swapPub, handover: { ...goodHandover, stopped: stopObject }, bundleDigest: digestHex, spendKind: "lock_sol", nowS: 1_800_000_010 }).some((r) => r.code === "board_stopped"),
    "non-null stop object from OrderbookHandoverManager must block unstarted lock_sol",
  );
  assert.ok(
    solOps.solBoardReasons({ swap: swapPub, handover: { ...goodHandover, stopped: stopObject }, bundleDigest: digestHex, spendKind: "fund_noid", nowS: 1_800_000_010 }).some((r) => r.code === "board_stopped"),
    "non-null stop object from OrderbookHandoverManager must block unstarted fund_noid",
  );
  assert.deepEqual(
    solOps.solBoardReasons({
      swap: swapPub,
      handover: { ...goodHandover, stopped: stopObject, started: { lock_sol: true } },
      bundleDigest: digestHex,
      spendKind: "lock_sol",
      nowS: 1_800_000_010,
    }),
    [],
    "Amendment F: already-started lock_sol is not blocked by stop object",
  );

  // camelCase sigVerified: true (top-level and nested in check) works cleanly
  const camelTopHandover = {
    sigVerified: true,
    checked_digest: digestHex,
    bobSender: TEST_BOB_SOL,
    files_changed: false,
    stopped: null,
    at_ms: 1_800_000_000_000,
  };
  assert.deepEqual(
    solOps.solBoardReasons({ swap: swapPub, handover: camelTopHandover, bundleDigest: digestHex, spendKind: "lock_sol", nowS: 1_800_000_010 }),
    [],
    "camelCase top-level sigVerified:true must be accepted",
  );
  const managerShapeHandover = {
    stopped: null,
    check: {
      digest: digestHex,
      bobSender: TEST_BOB_SOL,
      sigVerified: true,
    },
    at_ms: 1_800_000_000_000,
  };
  assert.deepEqual(
    solOps.solBoardReasons({ swap: swapPub, handover: managerShapeHandover, bundleDigest: digestHex, spendKind: "lock_sol", nowS: 1_800_000_010 }),
    [],
    "OrderbookHandoverManager nested check.sigVerified:true must be accepted",
  );

  // L-2: Omitted or empty handoverSigner fails closed when swap.bobSender is known!
  const missingSignerHandover = {
    sig_verified: true,
    checked_digest: digestHex,
    files_changed: false,
    stopped: false,
    at_ms: 1_800_000_000_000,
  };
  assert.ok(
    solOps.solBoardReasons({ swap: swapPub, handover: missingSignerHandover, bundleDigest: digestHex, spendKind: "lock_sol", nowS: 1_800_000_010 }).some((r) => r.code === "handover_check_sender"),
    "omitted handoverSigner must fail closed when swap.bobSender is known",
  );
  assert.ok(
    solOps.solBoardReasons({ swap: swapPub, handover: { ...missingSignerHandover, bob_sender: "" }, bundleDigest: digestHex, spendKind: "lock_sol", nowS: 1_800_000_010 }).some((r) => r.code === "handover_check_sender"),
    "empty handoverSigner must fail closed when swap.bobSender is known",
  );

  // Amendment F: claim, claim_noid, refund, close, sweep are NEVER refused even when handover is stopped/unverified!
  for (const safeKind of ["claim", "claim_noid", "refund", "close", "sweep_sol", "sweep_spl"]) {
    assert.deepEqual(
      solOps.solBoardReasons({ swap: swapPub, handover: { stopped: stopObject, sig_verified: false, files_changed: true }, bundleDigest: null, spendKind: safeKind }),
      [],
      `Amendment F: ${safeKind} must never be blocked by handover`,
    );
  }
});

test("Track 4C: managed Parano1d swap wallet creation, zero-secret projection, deriveNextAction, balance, fund/recover/sweep & embedded sol claim", async (t) => {
  const root = makeTempSolDir(t);
  const NOID_PAYOUT = noidAddress(0x33);
  const NOID_WALLET_ADDR = noidAddress(0x44);
  const NOID_OTHER = noidAddress(0x55);

  // 1. keygenAndCreateSwap refuses Bob with generateNoidWallet / noidPayout, refuses noidPayout == bobNoid, refuses noidPayout without generateNoidWallet
  await assert.rejects(
    () =>
      solOps.keygenAndCreateSwap(
        {
          solDir: root,
          id: "bob-bad-wallet",
          role: "bob",
          profile: "sol-devnet",
          asset: "sol",
          bobNoid: BOB_NOID,
          bobSender: TEST_BOB_SOL,
          noidAmount: "10",
          solAmount: "0.1",
          generateNoidWallet: true,
          noidPayout: NOID_PAYOUT,
          bundle: { version: 1, opening_hex: "aa".repeat(32) },
        },
        { passphrase: PASSPHRASE }
      ),
    (e) => e.status === 400 && /only supported for Alice/i.test(e.message)
  );
  await assert.rejects(
    () =>
      solOps.keygenAndCreateSwap(
        {
          solDir: root,
          id: "alice-same-payout",
          role: "alice",
          profile: "sol-devnet",
          asset: "sol",
          bobNoid: BOB_NOID,
          aliceReceiver: TEST_ALICE_SOL,
          bobSender: TEST_BOB_SOL,
          noidAmount: "10",
          solAmount: "0.1",
          hCreate: "1000",
          generateNoidWallet: true,
          noidPayout: BOB_NOID,
        },
        { passphrase: PASSPHRASE }
      ),
    (e) => e.status === 400 && /distinct from bob_noid/i.test(e.message)
  );
  await assert.rejects(
    () =>
      solOps.keygenAndCreateSwap(
        {
          solDir: root,
          id: "alice-payout-only",
          role: "alice",
          profile: "sol-devnet",
          asset: "sol",
          aliceNoid: ALICE_NOID,
          bobNoid: BOB_NOID,
          aliceReceiver: TEST_ALICE_SOL,
          bobSender: TEST_BOB_SOL,
          noidAmount: "10",
          solAmount: "0.1",
          hCreate: "1000",
          noidPayout: NOID_PAYOUT,
        },
        { passphrase: PASSPHRASE }
      ),
    (e) => e.status === 400 && /requires generate_noid_wallet/i.test(e.message)
  );

  // 2. keygenAndCreateSwap for Alice with generateNoidWallet: true runs `wallet new`, passes `--wallet` & `--payout` (omitting `--alice-noid`), and wipes temp wallet file in finally!
  const calls = [];
  let seenTmpWalletPath = null;
  let seenTmpDir = null;
  const created = await solOps.keygenAndCreateSwap(
    {
      solDir: root,
      id: "alice-managed",
      role: "alice",
      profile: "sol-devnet",
      asset: "sol",
      bobNoid: BOB_NOID,
      aliceReceiver: TEST_ALICE_SOL,
      bobSender: TEST_BOB_SOL,
      noidAmount: "10",
      solAmount: "0.1",
      hCreate: "1000",
      generateNoidWallet: true,
      noidPayout: NOID_PAYOUT,
    },
    {
      passphrase: PASSPHRASE,
      execFile: (bin, args, opts, cb) => {
        calls.push({ bin, args: [...args], env: { ...opts.env } });
        if (args[0] === "wallet" && args[1] === "new") {
          const outPath = args[args.indexOf("--out") + 1];
          seenTmpWalletPath = outPath;
          seenTmpDir = path.dirname(outPath);
          fs.writeFileSync(outPath, JSON.stringify({ address: NOID_WALLET_ADDR, secret: { ct: "TEMP_WALLET_SECRET" } }), { mode: 0o600 });
          return cb(null, JSON.stringify({ address: NOID_WALLET_ADDR, wallet_file: outPath }), "");
        }
        if (args[0] === "sol" && args[1] === "new-alice") {
          assert.equal(args.includes("--alice-noid"), false, "sol new-alice must omit manual --alice-noid when --wallet is passed");
          assert.equal(args[args.indexOf("--payout") + 1], NOID_PAYOUT);
          assert.equal(args[args.indexOf("--wallet") + 1], seenTmpWalletPath);
          const outSwap = args[args.indexOf("--out") + 1];
          const rawSwap = makeSolSwapJson({
            role: "alice",
            profile: "sol-devnet",
            asset: "sol",
            phase: "created",
            aliceNoid: NOID_WALLET_ADDR,
          });
          rawSwap.wallet = {
            address: NOID_WALLET_ADDR,
            payout: NOID_PAYOUT,
            secret: { ciphertext: "WALLET_SEALED_SECRET_MUST_NEVER_LEAK", nonce_hex: "ab".repeat(12) },
          };
          fs.writeFileSync(outSwap, JSON.stringify(rawSwap, null, 2), { mode: 0o600 });
          fs.writeFileSync(args[args.indexOf("--bundle") + 1], JSON.stringify(rawSwap.public, null, 2), { mode: 0o600 });
          return cb(null, JSON.stringify({ role: "alice", phase: "created" }), "");
        }
        return cb(new Error(`unexpected call: ${args.join(" ")}`), "", "");
      },
    }
  );
  assert.equal(created.ok, true);
  assert.equal(fs.existsSync(seenTmpWalletPath), false, "temp noid-wallet.json must be wiped and unlinked in finally");
  assert.equal(fs.existsSync(seenTmpDir), false, "temp 0700 dir must be removed in finally");
  assert.equal(created.swap.hasNoidWallet, true);
  assert.equal(created.swap.noidWalletAddress, NOID_WALLET_ADDR);
  assert.equal(created.swap.noidPayout, NOID_PAYOUT);
  const pubJson = JSON.stringify(created.swap);
  assert.ok(!pubJson.includes("WALLET_SEALED_SECRET_MUST_NEVER_LEAK"));
  assert.equal(secrets.hasSecretField(created.swap), false);

  // 3. deriveNextAction for managed Alice: created -> fund_noid (managed), post-D -> refund_noid (aliceRefundNoWallet: false), terminal -> sweep_noid
  assert.equal(created.swap.nextAction.kind, "fund_noid");
  assert.equal(created.swap.nextAction.label, "Deposit NOID to your swap wallet, then fund the contract");
  assert.equal(created.swap.nextAction.fundNoid.managed, true);
  assert.equal(created.swap.nextAction.fundNoid.depositAddress, NOID_WALLET_ADDR);
  assert.equal(created.swap.nextAction.fundNoid.payout, NOID_PAYOUT);

  const refundNext = solOps.deriveNextAction({ ...created.swap, phase: "noid_funded", pastDeadline: true });
  assert.equal(refundNext.kind, "refund_noid");
  assert.equal(refundNext.label, "Refund NOID from swap contract");
  assert.equal(refundNext.aliceRefundNoWallet, false);

  const unmanagedRefundNext = solOps.deriveNextAction({ ...created.swap, hasNoidWallet: false, phase: "noid_funded", pastDeadline: true });
  assert.equal(unmanagedRefundNext.kind, "refund_noid");
  assert.equal(unmanagedRefundNext.aliceRefundNoWallet, true);

  for (const termPhase of ["settled", "refunded", "aborted"]) {
    const sweepNext = solOps.deriveNextAction({ ...created.swap, phase: termPhase });
    assert.equal(sweepNext.kind, "sweep_noid");
    assert.equal(sweepNext.payout, NOID_PAYOUT);
  }

  // 4. expectedConfirmText & SOL_CONFIRM_KINDS cover fund_noid, refund_noid, sweep_noid
  assert.ok(solOps.SOL_CONFIRM_KINDS.includes("fund_noid"));
  assert.ok(solOps.SOL_CONFIRM_KINDS.includes("refund_noid"));
  assert.ok(solOps.SOL_CONFIRM_KINDS.includes("sweep_noid"));
  assert.equal(solOps.expectedConfirmText(created.swap, "fund_noid"), "SEND FUND_NOID 10 NOID ON DEVNET");
  assert.equal(solOps.expectedConfirmText(created.swap, "refund_noid"), "SEND REFUND_NOID 10 NOID ON DEVNET");
  const expectedSweepPhrase = `SWEEP NOID TO ${NOID_PAYOUT.slice(0, 6)}...${NOID_PAYOUT.slice(-6)} ON DEVNET`;
  assert.equal(solOps.expectedConfirmText(created.swap, "sweep_noid"), expectedSweepPhrase);
  assert.equal(created.swap.expectedConfirms.fund_noid, "SEND FUND_NOID 10 NOID ON DEVNET");
  assert.equal(created.swap.expectedConfirms.sweep_noid, expectedSweepPhrase);

  // 5. runSolNoidWalletBalance is passphrase-free, computes exact BigInt shortfall, and enforces sol-mainnet dual-RPC
  const balRes = await solOps.runSolNoidWalletBalance(
    { solDir: root, id: "alice-managed", noidRpc: "http://127.0.0.1:9601", allowSingleRpc: true },
    {
      execFile: (_bin, args, opts, cb) => {
        assert.deepEqual(args.slice(0, 3), ["sol", "wallet", "balance"]);
        assert.equal(opts.env.SWAP_PASSPHRASE, undefined, "balance must be passphrase-free");
        assert.ok(args.includes("--single-node-ok"));
        assert.ok(args.includes("--json"));
        cb(
          null,
          JSON.stringify({
            address: NOID_WALLET_ADDR,
            payout: NOID_PAYOUT,
            plain_micronoid: 4_500_000,
            needed_micronoid: 10_050_000,
            deposit_covers: false,
            deposit_confirmed: false,
            has_pending_record: false,
          }),
          ""
        );
      },
    }
  );
  assert.equal(balRes.ok, true);
  assert.equal(balRes.balance.shortfall_micronoid, "5550000");
  assert.equal(balRes.balance.plain_noid, "4.5");
  assert.equal(balRes.balance.needed_noid, "10.05");
  assert.equal(balRes.balance.shortfall_noid, "5.55");

  // 6. runSolFundNoid / runSolRecoverNoid / runSolSweepNoid: typed confirm, maybe_sent -> maybeSent: true (504), address pre-check mismatch refused!
  await assert.rejects(
    () =>
      solOps.runSolFundNoid(
        {
          solDir: root,
          id: "alice-managed",
          send: true,
          typedConfirm: "WRONG",
          noidRpc: "http://127.0.0.1:9601",
          allowSingleRpc: true,
        },
        { passphrase: PASSPHRASE }
      ),
    (e) => e.status === 400 && e.code === "CONFIRM_REQUIRED"
  );

  await assert.rejects(
    () =>
      solOps.runSolFundNoid(
        {
          solDir: root,
          id: "alice-managed",
          send: true,
          typedConfirm: "SEND FUND_NOID 10 NOID ON DEVNET",
          noidRpc: "http://127.0.0.1:9601",
          allowSingleRpc: true,
        },
        {
          passphrase: PASSPHRASE,
          execFile: (_bin, _args, _opts, cb) => {
            const err = Object.assign(new Error("exit 1"), { code: 1 });
            cb(err, JSON.stringify({ step: "fund", outcome: "maybe_sent", summary: "uncertain broadcast" }), "MAY HAVE BEEN SENT");
          },
        }
      ),
    (e) => e.status === 504 && e.maybeSent === true && e.code === "MAYBE_SENT"
  );

  // runSolSweepNoid MUST fail closed if `sol wallet address` payout disagrees with swap.noidPayout!
  let sweepInvoked = false;
  await assert.rejects(
    () =>
      solOps.runSolSweepNoid(
        {
          solDir: root,
          id: "alice-managed",
          send: false,
          noidRpc: "http://127.0.0.1:9601",
          allowSingleRpc: true,
        },
        {
          passphrase: PASSPHRASE,
          execFile: (_bin, args, _opts, cb) => {
            if (args[2] === "address") {
              return cb(null, JSON.stringify({ address: NOID_WALLET_ADDR, payout: NOID_OTHER }), "");
            }
            sweepInvoked = true;
            return cb(null, "{}", "");
          },
        }
      ),
    (e) => e.status === 409 && e.code === "PAYOUT_MISMATCH"
  );
  assert.equal(sweepInvoked, false, "sweep must NEVER run when address pre-check payout disagrees");

  // 7. runSolClaimNoid omits `--wallet` for Alice with embedded wallet (zero deps.walletPath required!)
  const claimRes = await solOps.runSolClaimNoid(
    { solDir: root, id: "alice-managed", send: false, noidRpc: "http://127.0.0.1:9601", allowSingleRpc: true },
    {
      passphrase: PASSPHRASE,
      execFile: (_bin, args, opts, cb) => {
        assert.equal(args.includes("--wallet"), false, "embedded wallet Alice sol claim must omit --wallet");
        assert.equal(args.includes("--passphrase-env"), true);
        assert.equal(opts.env.SWAP_PASSPHRASE, PASSPHRASE);
        cb(null, JSON.stringify({ ok: true, submitted: false, role: "alice", action: "refund_noid" }), "");
      },
    }
  );
  assert.equal(claimRes.ok, true);
  assert.equal(claimRes.confirmKind, "refund_noid");
});

test("NEW-HIGH-1 regression: local-primary + remote-second-opinion Parano1d mode succeeds on create/tick/claim with --noid-rpc2-is-remote, while rejecting IP/same-host secondary", async (t) => {
  const root = makeTempSolDir(t);
  const LOCAL_NOID = "http://127.0.0.1:9601";
  const BACKUP_NOID = "https://backup.example.org";

  // Rejects https://127.0.0.1:9601 (same loopback host:port) and https://10.0.0.1:9601 (IP literal) as secondary
  assert.throws(
    () => solOps.validateRpcList({ profile: "sol-mainnet", rpc: LOCAL_NOID, rpc2: "https://127.0.0.1:9601", label: "Parano1d" }),
    (e) => e && e.status === 400 && /distinct/i.test(e.message)
  );
  assert.throws(
    () => solOps.validateRpcList({ profile: "sol-mainnet", rpc: LOCAL_NOID, rpc2: "https://10.0.0.1:9601", label: "Parano1d" }),
    (e) => e && e.status === 400 && /IP address/i.test(e.message)
  );

  // Accepts local primary + valid public HTTPS secondary without marking remoteNoid=true
  const checked = solOps.validateRpcList({ profile: "sol-mainnet", rpc: LOCAL_NOID, rpc2: BACKUP_NOID, label: "Parano1d" });
  assert.deepEqual(checked.urls, [LOCAL_NOID, BACKUP_NOID]);
  assert.equal(checked.remoteNoid, false);
  assert.equal(checked.noidRpc2IsRemote, true);

  // Create above REMOTE_CAPS (5 SOL > 1.5 SOL) succeeds with local primary + remote secondary & NO remoteNoidAck!
  const mockFetch = async (url) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: url === LOCAL_NOID ? 300001 : 300000 }),
  });
  const created = await solOps.keygenAndCreateSwap(
    {
      solDir: root,
      id: "local-plus-backup",
      role: "alice",
      profile: "sol-mainnet",
      asset: "sol",
      programId: "28uXQfRZ6XRRMDbet4XCPKvikuigLwxyz4uKLNucL1TW",
      aliceReceiver: TEST_ALICE_SOL,
      bobSender: TEST_BOB_SOL,
      aliceNoid: ALICE_NOID,
      bobNoid: BOB_NOID,
      amountMicronoid: "100000000",
      solAmountUnits: "5000000000", // 5 SOL (> 1.5 SOL remote cap, allowed because primary is local!)
      noidRpc: LOCAL_NOID,
      noidRpc2: BACKUP_NOID,
    },
    {
      solDir: root,
      passphrase: PASSPHRASE,
      swapCliPath: "/fake/swap-cli",
      fetch: mockFetch,
      execFile: (_bin, args, _opts, cb) => {
        const outPath = args[args.indexOf("--out") + 1];
        const bundlePath = args[args.indexOf("--bundle") + 1];
        fs.writeFileSync(
          outPath,
          JSON.stringify(
            makeSolSwapJson({
              role: "alice",
              profile: "sol-mainnet",
              asset: "sol",
              program_id: "28uXQfRZ6XRRMDbet4XCPKvikuigLwxyz4uKLNucL1TW",
              sol_amount_units: "5000000000",
            })
          )
        );
        fs.writeFileSync(bundlePath, JSON.stringify({ ok: true }));
        cb(null, JSON.stringify({ ok: true }), "");
      },
    }
  );
  assert.equal(created.ok, true);

  // Tick with local primary + remote secondary succeeds on the 5 SOL swap AND passes --noid-rpc2-is-remote
  const seenArgv = [];
  const tickRes = await solOps.runSolTick(
    {
      solDir: root,
      id: "local-plus-backup",
      noidRpc: LOCAL_NOID,
      noidRpc2: BACKUP_NOID,
      solRpc: "https://sol-a.example.com",
      solRpc2: "https://sol-b.example.org",
    },
    {
      solDir: root,
      passphrase: PASSPHRASE,
      execFile: (_bin, args, _opts, cb) => {
        seenArgv.push(args);
        cb(null, JSON.stringify({ ok: true, phase: "created" }), "");
      },
    }
  );
  assert.equal(tickRes.ok, true);
  assert.equal(seenArgv[0].includes("--noid-rpc2-is-remote"), true, "tick must pass --noid-rpc2-is-remote");

  // Claim with local primary + remote secondary also succeeds AND passes --noid-rpc2-is-remote
  const walletFile = path.join(root, "alice-local.wallet");
  fs.writeFileSync(walletFile, "{}", { mode: 0o600 });
  const claimRes = await solOps.runSolClaimNoid(
    {
      solDir: root,
      id: "local-plus-backup",
      send: false,
      noidRpc: LOCAL_NOID,
      noidRpc2: BACKUP_NOID,
      walletPath: walletFile,
    },
    {
      solDir: root,
      passphrase: PASSPHRASE,
      execFile: (_bin, args, _opts, cb) => {
        seenArgv.push(args);
        cb(null, JSON.stringify({ ok: true, submitted: false }), "");
      },
    }
  );
  assert.equal(claimRes.ok, true);
  assert.equal(seenArgv[1].includes("--noid-rpc2-is-remote"), true, "claim must pass --noid-rpc2-is-remote");

  // Defense-in-depth NEW-HIGH-2: executing this 5 SOL swap with primary-remote Parano1d RPCs is refused while pre-lock ("created"),
  // but allowed once post-lock ("sol_locked") so funds are never stranded!
  await assert.rejects(
    () =>
      solOps.runSolTick(
        {
          solDir: root,
          id: "local-plus-backup",
          noidRpc: "https://noid-a.example.com",
          noidRpc2: "https://noid-b.example.org",
          solRpc: "https://sol-a.example.com",
          solRpc2: "https://sol-b.example.org",
        },
        { solDir: root, passphrase: PASSPHRASE }
      ),
    (e) => e && e.status === 400 && e.code === "REMOTE_CAP_EXCEEDED"
  );
  const swapFile = path.join(root, "local-plus-backup.sol.json");
  const rawSwap = JSON.parse(fs.readFileSync(swapFile, "utf8"));
  rawSwap.phase = "sol_locked";
  fs.writeFileSync(swapFile, JSON.stringify(rawSwap));
  const postLockTick = await solOps.runSolTick(
    {
      solDir: root,
      id: "local-plus-backup",
      noidRpc: "https://noid-a.example.com",
      noidRpc2: "https://noid-b.example.org",
      solRpc: "https://sol-a.example.com",
      solRpc2: "https://sol-b.example.org",
    },
    {
      solDir: root,
      passphrase: PASSPHRASE,
      execFile: (_bin, _args, _opts, cb) => cb(null, JSON.stringify({ ok: true, phase: "sol_locked" }), ""),
    }
  );
  assert.equal(postLockTick.ok, true);
});

test("audit M9: scrubUrlCreds and scrubOsPaths redact Unix, Windows, spaced macOS/Windows, and UNC local OS paths", () => {
  const raw =
    "failed opening /Users/cash/Library/Application Support/No1d Swap/vault.json, " +
    "/home/alice/.noid-swap/sol/a.sol.json, /private/var/folders/xx/yy, " +
    "/tmp/secret-123, C:\\Program Files (x86)\\No1d Swap\\bin.exe, " +
    "C:\\Program Files\\Tool\\run.exe, \\\\fileserver\\share\\No1d Swap\\k.json, " +
    "and C:\\Users\\bob\\AppData\\Local\\No1d Swap\\swap.json via https://user:pw@api.devnet.solana.com/v2/KEY";
  const scrubbed = solOps.scrubUrlCreds(raw);
  assert.doesNotMatch(
    scrubbed,
    /\/Users\/cash|Application Support|No1d Swap|\/home\/alice|\/private\/var|\/tmp\/secret|Program Files|fileserver|C:\\Users\\bob|user:pw|\/v2\/KEY/
  );
  assert.match(scrubbed, /\[redacted-path\]/);
  assert.ok(scrubbed.includes("https://api.devnet.solana.com"), "origin remains readable");
  assert.ok(scrubbed.includes("failed opening [redacted-path]"), "surrounding prose preserved");
});

test("[P0-1 & AG B-M1] sol-ops fail-closes lock preview/send & nextAction on Bob-unsafe/missing/stale verdict, unsafe bundle import, buyer-typed timelock, and URI-tampered addresses", async (t) => {
  const root = makeTempSolDir(t);
  const nowSec = 1_800_000_000;
  const nowFn = () => nowSec * 1000;
  let spawnCount = 0;
  const neverSpawn = () => {
    spawnCount += 1;
    throw new Error("spawn must NOT be called when safety gate fails");
  };
  const baseDeps = {
    now: nowFn,
    spawn: neverSpawn,
    execFile: neverSpawn,
    passphrase: PASSPHRASE,
    swapCliPath: "/fake/swap-cli",
    liveJsPath: "/fake/live.js",
  };

  // 1. Bob unsafe verdict ("wait" + blocker) -> nextAction is "wait" (NOT "lock"), AND both preview & send refuse 409!
  const unsafePath = path.join(root, "bob-unsafe.sol.json");
  fs.writeFileSync(
    unsafePath,
    JSON.stringify(
      makeSolSwapJson({
        role: "bob",
        profile: "sol-devnet",
        asset: "sol",
        phase: "noid_funded",
        noidFundedFinal: true,
        clientRSelftest: { passed_at: nowSec - 10 },
        timelock: nowSec + 30 * 86_400,
        lastVerdict: {
          action: "wait",
          reason: "(I1) Bob unsafe: D - H_now = 127 blocks, needs >= 129640",
          blockers: ["(I1) Bob unsafe: D - H_now = 127 blocks, needs >= 129640"],
          noid_tip: 1050,
          sol_time: nowSec,
          checked_at: nowSec,
        },
      })
    ),
    "utf8"
  );
  const pubUnsafe = solOps.readSolSwapPublic(unsafePath, { nowSec });
  assert.equal(pubUnsafe.nextAction.kind, "wait");
  assert.equal(pubUnsafe.nextAction.verdictBlocked, true);
  assert.match(pubUnsafe.nextAction.detail, /Bob unsafe/i);
  await assert.rejects(
    () =>
      solOps.runSolHtlcAction(
        { solDir: root, id: "bob-unsafe", action: "lock", send: false, rpc: "https://api.devnet.solana.com", allowSingleRpc: true },
        baseDeps
      ),
    (e) => e.status === 409 && e.code === "VERDICT_BLOCKED" && /Bob unsafe/i.test(e.message)
  );
  await assert.rejects(
    () =>
      solOps.runSolHtlcAction(
        {
          solDir: root,
          id: "bob-unsafe",
          action: "lock",
          send: true,
          typedConfirm: "SEND LOCK 0.1 SOL ON DEVNET",
          rpc: "https://api.devnet.solana.com",
          allowSingleRpc: true,
        },
        baseDeps
      ),
    (e) => e.status === 409 && e.code === "VERDICT_BLOCKED"
  );

  // 2. Missing verdict & stale verdict (>120s) & future verdict (>60s) -> fail closed
  const stalePath = path.join(root, "bob-stale.sol.json");
  fs.writeFileSync(
    stalePath,
    JSON.stringify(
      makeSolSwapJson({
        role: "bob",
        profile: "sol-devnet",
        asset: "sol",
        phase: "noid_funded",
        noidFundedFinal: true,
        clientRSelftest: { passed_at: nowSec - 10 },
        timelock: nowSec + 1200,
        lastVerdict: {
          action: "lock_sol",
          reason: null,
          blockers: [],
          noid_tip: 1050,
          sol_time: nowSec - 121,
          checked_at: nowSec - 121,
        },
      })
    ),
    "utf8"
  );
  assert.equal(solOps.readSolSwapPublic(stalePath, { nowSec }).nextAction.kind, "wait");
  await assert.rejects(
    () =>
      solOps.runSolHtlcAction(
        { solDir: root, id: "bob-stale", action: "lock", rpc: "https://api.devnet.solana.com", allowSingleRpc: true },
        baseDeps
      ),
    (e) => e.status === 409 && e.code === "VERDICT_STALE"
  );

  // 3. Buyer-typed timelock violating (I1) despite fresh lock_sol verdict -> refused before live.js
  const typedPath = path.join(root, "bob-typed.sol.json");
  fs.writeFileSync(
    typedPath,
    JSON.stringify(
      makeSolSwapJson({
        role: "bob",
        profile: "sol-devnet",
        asset: "sol",
        phase: "noid_funded",
        noidFundedFinal: true,
        clientRSelftest: { passed_at: nowSec - 10 },
        timelock: null,
        lastVerdict: {
          action: "lock_sol",
          reason: null,
          blockers: [],
          noid_tip: 1120, // deadline_height=1240 -> 120 blocks available; 1900s window needs ceil(2000/20)+34=134 blocks!
          sol_time: nowSec,
          checked_at: nowSec,
        },
      })
    ),
    "utf8"
  );
  await assert.rejects(
    () =>
      solOps.runSolHtlcAction(
        {
          solDir: root,
          id: "bob-typed",
          action: "lock",
          timelock: String(nowSec + 1900),
          rpc: "https://api.devnet.solana.com",
          allowSingleRpc: true,
        },
        baseDeps
      ),
    (e) => e.status === 409 && e.code === "BOB_UNSAFE"
  );

  // 4. 30-day seller refund window refused right at bundle import (keygenAndCreateSwap for Bob)
  await assert.rejects(
    () =>
      solOps.keygenAndCreateSwap(
        {
          solDir: root,
          id: "bob-import-30d",
          role: "bob",
          profile: "sol-devnet",
          asset: "sol",
          solAmount: "0.1",
          noidAmount: "10",
          bobNoid: BOB_NOID,
          bobSender: TEST_BOB_SOL,
          generateSolKey: false,
          bundle: {
            sol: {
              profile: "sol-devnet",
              asset: "sol",
              timelock: nowSec + 30 * 86_400,
            },
          },
        },
        baseDeps
      ),
    (e) => e.status === 400 && e.code === "UNSAFE_TIMELOCK"
  );

  // 5. AG B-M1: Tampered swap file with payment URI or Bidi char in address fields is rejected
  const uriPath = path.join(root, "bob-uri.sol.json");
  const badObj = makeSolSwapJson({ role: "bob", profile: "sol-devnet", asset: "sol", phase: "created" });
  badObj.public.sol.bob_sender = `solana:${TEST_BOB_SOL}?amount=99`;
  fs.writeFileSync(uriPath, JSON.stringify(badObj), "utf8");
  assert.throws(() => solOps.readSolSwapPublic(uriPath), /invalid Solana party address/i);

  assert.equal(spawnCount, 0, "no child process should ever have spawned on refused safety gates");
});
