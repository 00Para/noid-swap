"use strict";

/**
 * Domain-locked Ed25519 handover message signing & verification tests for `sol/scripts/live.js`.
 *
 * Covers:
 *   1. Round-trip sign + verify for both `no1d-swap-sol-v1 addresses` and `no1d-swap-sol-v1 checked`
 *      (pure JS API + real child-process CLI with `--keypair-stdin`, `--key-stdin`, `--keypair`,
 *      `--message`, `--message-hex`, `--message-file`, `--message-stdin`).
 *   2. Strict domain-gate refusals: arbitrary strings, cross-chain EVM `no1d-swap-v1` domain,
 *      empty strings, raw Solana legacy & v0 transaction wire bytes, extra/missing lines,
 *      control chars (`\x00`, `\r`, `\t`, `\x1b`, `\x7f`), non-ASCII, >512 bytes, malformed fields.
 *   3. Cryptographic negative checks: tampered message, wrong signer, flipped signature bit,
 *      non-canonical signature lengths, malleable `S >= L` Ed25519 scalar, off-curve signer -> `valid: false` & non-zero exit.
 *   4. Zero private key / seed leakage in stdout, stderr, or thrown error messages on success or error.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const sol = require("../src/index");
const live = require("../scripts/live");

const {
  SYSTEM_PROGRAM_ID_B58,
  SPL_TOKEN_PROGRAM_ID_B58,
  buildSystemTransferIx,
  decodePubkey,
  deriveEscrowPda,
  encodePubkey,
  keypairFromSeed,
  signTransaction,
  verifyEd25519,
} = sol;

const {
  SOL_HANDOVER_DOMAIN_ADDRESSES,
  SOL_HANDOVER_DOMAIN_CHECKED,
  SOL_HANDOVER_DOMAIN_PREFIX,
  SOL_HANDOVER_MAX_BYTES,
  UserError,
  isCanonicalEd25519Signature,
  runCli,
  signHandoverMessage,
  validateSolHandoverMessage,
  verifyHandoverMessage,
} = live;

const SCRIPT = path.join(__dirname, "..", "scripts", "live.js");

const OFFER_HEX = "a1".repeat(32);
const TAKE_HEX = "b2".repeat(32);
const DIGEST_HEX = "c3".repeat(32);
const BOB_NOID = "o1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq23456";

const BOB_SEED = Buffer.from(
  "7f6e5d4c3b2a1908f7e6d5c4b3a291807f6e5d4c3b2a1908f7e6d5c4b3a29180",
  "hex"
);
const OTHER_SEED = Buffer.from(
  "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff",
  "hex"
);
const BOB_KP = keypairFromSeed(BOB_SEED);
const OTHER_KP = keypairFromSeed(OTHER_SEED);
const BOB_B58 = encodePubkey(BOB_KP.publicKey32);
const OTHER_B58 = encodePubkey(OTHER_KP.publicKey32);

const VALID_ADDRESSES_MSG = [
  SOL_HANDOVER_DOMAIN_ADDRESSES,
  OFFER_HEX,
  TAKE_HEX,
  BOB_NOID,
  BOB_B58,
].join("\n");

const VALID_CHECKED_MSG = [
  SOL_HANDOVER_DOMAIN_CHECKED,
  OFFER_HEX,
  TAKE_HEX,
  DIGEST_HEX,
].join("\n");

function hexOf(text) {
  return `0x${Buffer.from(text, "utf8").toString("hex")}`;
}

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "no1d-sol-signmsg-"));
}

function writeSolanaJsonKeypair(dir, name, kp, mode = 0o600) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, JSON.stringify(Array.from(kp.keypair64)), { mode });
  if (process.platform !== "win32") {
    fs.chmodSync(filePath, mode);
  }
  return filePath;
}

/**
 * Spawn `node sol/scripts/live.js ...` with closed-port RPC env vars to prove 100% offline operation.
 */
function runChild(args, stdinInput = undefined) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      env: {
        ...process.env,
        SOL_RPC_URL: "http://127.0.0.1:1",
        SOL_RPC_URL_2: "http://127.0.0.1:2",
        SOL_RPC_URLS: "http://127.0.0.1:1,http://127.0.0.1:2",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
    if (stdinInput !== undefined) {
      child.stdin.end(stdinInput);
    } else {
      child.stdin.end();
    }
  });
}

function assertNoKeyLeak(seedBuf, kp, ...outputs) {
  const seedHex = Buffer.from(seedBuf).toString("hex");
  const seedHalf = seedHex.slice(0, 32);
  const jsonPrefix = JSON.stringify(Array.from(kp.secretKey32)).slice(1, 25);
  for (const text of outputs) {
    const s = String(text || "");
    assert.equal(
      s.toLowerCase().includes(seedHex),
      false,
      "full Ed25519 private seed hex must NEVER appear in output"
    );
    assert.equal(
      s.toLowerCase().includes(seedHalf),
      false,
      "partial Ed25519 private seed hex must NEVER appear in output"
    );
    assert.equal(
      s.includes(jsonPrefix),
      false,
      "Ed25519 JSON keypair bytes must NEVER appear in output"
    );
  }
}

function flipHexByte(sigHex, byteIndex, mask = 0x01) {
  const buf = Buffer.from(sigHex.slice(2), "hex");
  buf[byteIndex] ^= mask;
  return `0x${buf.toString("hex")}`;
}

function buildRealLegacySolanaTx() {
  const ix = buildSystemTransferIx({
    fromPubkey: BOB_KP.publicKey32,
    toPubkey: OTHER_KP.publicKey32,
    lamports: 1_000_000n,
  });
  const blockhash = encodePubkey(Buffer.alloc(32, 0x55));
  const signed = signTransaction({
    feePayer: BOB_KP.publicKey32,
    recentBlockhash: blockhash,
    instructions: [ix],
    signers: [BOB_KP],
  });
  return { txBytes: signed.txBytes, messageBytes: signed.messageBytes };
}

// ------------------------------------------------------------------ 1. JS API Round-Trips

test("JS API: round-trip sign + verify for both addresses and checked domains", () => {
  assert.equal(SOL_HANDOVER_DOMAIN_PREFIX, "no1d-swap-sol-v1 ");
  assert.equal(SOL_HANDOVER_MAX_BYTES, 512);

  for (const [purpose, msg] of [
    ["addresses", VALID_ADDRESSES_MSG],
    ["checked", VALID_CHECKED_MSG],
  ]) {
    const parsed = validateSolHandoverMessage(msg);
    assert.equal(parsed.purpose, purpose);
    assert.equal(parsed.offer, OFFER_HEX);
    assert.equal(parsed.take, TAKE_HEX);
    if (purpose === "addresses") {
      assert.equal(parsed.bobNoid, BOB_NOID);
      assert.equal(parsed.bobSender, BOB_B58);
    } else {
      assert.equal(parsed.digest, DIGEST_HEX);
    }

    // Signing with keypair object and raw 32-byte seed must be identical (deterministic RFC 8032 Ed25519).
    const signedFromKp = signHandoverMessage(msg, BOB_KP);
    const signedFromSeed = signHandoverMessage(msg, Buffer.from(BOB_SEED));
    assert.deepEqual(signedFromKp, signedFromSeed);
    assert.equal(signedFromKp.ok, true);
    assert.equal(signedFromKp.signer, BOB_B58);
    assert.match(signedFromKp.signature, /^0x[0-9a-f]{128}$/);

    // Independent cross-check with `sol/src/ed25519.js::verifyEd25519`.
    const sigBuf = Buffer.from(signedFromKp.signature.slice(2), "hex");
    assert.equal(isCanonicalEd25519Signature(sigBuf), true);
    assert.equal(verifyEd25519(Buffer.from(msg, "utf8"), sigBuf, BOB_KP.publicKey32), true);

    // Pure `verifyHandoverMessage` accepts lowercase AND uppercase hex signatures.
    const verified = verifyHandoverMessage(msg, BOB_B58, signedFromKp.signature);
    assert.deepEqual(verified, { ok: true, valid: true, signer: BOB_B58 });
    const verifiedUpper = verifyHandoverMessage(
      msg,
      BOB_B58,
      `0x${signedFromKp.signature.slice(2).toUpperCase()}`
    );
    assert.deepEqual(verifiedUpper, { ok: true, valid: true, signer: BOB_B58 });

    assertNoKeyLeak(BOB_SEED, BOB_KP, JSON.stringify(signedFromKp), JSON.stringify(verified));
  }
});

test("JS API: signHandoverMessage refuses all-zero seed, bad keypair, and pubkey mismatch without leaking key", () => {
  assert.throws(
    () => signHandoverMessage(VALID_CHECKED_MSG, Buffer.alloc(32, 0)),
    (err) => err instanceof UserError && /all-zero/i.test(err.message)
  );
  assert.throws(
    () => signHandoverMessage(VALID_CHECKED_MSG, Buffer.alloc(31, 0xaa)),
    (err) => err instanceof UserError && /32 bytes/i.test(err.message)
  );
  assert.throws(
    () =>
      signHandoverMessage(VALID_CHECKED_MSG, {
        secretKey32: Buffer.from(BOB_SEED),
        publicKey32: Buffer.from(OTHER_KP.publicKey32),
      }),
    (err) => {
      assert.ok(err instanceof UserError);
      assert.match(err.message, /does not match/i);
      assertNoKeyLeak(BOB_SEED, BOB_KP, err.message);
      return true;
    }
  );
});

// ------------------------------------------------------------------ 2. Real Child-Process CLI

test("CLI: real child-process round-trip with --keypair-stdin (64-hex emit pipe & 64-byte JSON) and --keypair file", async () => {
  const dir = makeTmpDir();
  try {
    const keypairPath = writeSolanaJsonKeypair(dir, "bob.keypair.json", BOB_KP, 0o600);
    const msgFilePath = path.join(dir, "checked.msg.txt");
    fs.writeFileSync(msgFilePath, VALID_CHECKED_MSG, "utf8");

    // 1) `addresses` via `--keypair-stdin` with 64-hex seed (exact `swap-cli sol solkey emit` pipe!)
    const seedHex = BOB_SEED.toString("hex");
    const rAddr = await runChild(
      ["sign-message", "--keypair-stdin", "--message", VALID_ADDRESSES_MSG],
      `${seedHex}\n`
    );
    assert.equal(rAddr.code, 0, rAddr.stderr);
    assert.equal(rAddr.stderr, "");
    const addrOut = JSON.parse(rAddr.stdout);
    assert.deepEqual(Object.keys(addrOut).sort(), ["ok", "signature", "signer"]);
    assert.equal(addrOut.ok, true);
    assert.equal(addrOut.signer, BOB_B58);
    assert.match(addrOut.signature, /^0x[0-9a-f]{128}$/);
    assertNoKeyLeak(BOB_SEED, BOB_KP, rAddr.stdout, rAddr.stderr);

    // Verify via CLI `--message` and `--message-stdin` and `--message-hex`
    const vAddr1 = await runChild([
      "verify-message",
      "--signer",
      BOB_B58,
      "--signature",
      addrOut.signature,
      "--message",
      VALID_ADDRESSES_MSG,
    ]);
    assert.equal(vAddr1.code, 0, vAddr1.stderr);
    assert.equal(vAddr1.stderr, "");
    assert.deepEqual(JSON.parse(vAddr1.stdout), { ok: true, valid: true, signer: BOB_B58 });

    const vAddrStdin = await runChild(
      [
        "verify-message",
        "--signer",
        BOB_B58,
        "--signature",
        addrOut.signature,
        "--message-stdin",
      ],
      VALID_ADDRESSES_MSG
    );
    assert.equal(vAddrStdin.code, 0, vAddrStdin.stderr);
    assert.deepEqual(JSON.parse(vAddrStdin.stdout), { ok: true, valid: true, signer: BOB_B58 });

    // 2) `checked` via `--keypair-stdin` (0x-prefixed 64-hex) + `--message-hex`
    const rChkHex = await runChild(
      ["sign-message", "--keypair-stdin", "--message-hex", hexOf(VALID_CHECKED_MSG)],
      `0x${seedHex}\n`
    );
    assert.equal(rChkHex.code, 0, rChkHex.stderr);
    const chkOut = JSON.parse(rChkHex.stdout);
    assert.equal(chkOut.ok, true);
    assert.equal(chkOut.signer, BOB_B58);
    assert.match(chkOut.signature, /^0x[0-9a-f]{128}$/);
    assertNoKeyLeak(BOB_SEED, BOB_KP, rChkHex.stdout, rChkHex.stderr);

    // 3) `checked` via `--key-stdin` (64-byte Solana CLI JSON array) + `--message-file` -> exact same signature!
    const rChkJson = await runChild(
      ["sign-message", "--key-stdin", "--message-file", msgFilePath],
      JSON.stringify(Array.from(BOB_KP.keypair64))
    );
    assert.equal(rChkJson.code, 0, rChkJson.stderr);
    assert.deepEqual(JSON.parse(rChkJson.stdout), chkOut);
    assertNoKeyLeak(BOB_SEED, BOB_KP, rChkJson.stdout, rChkJson.stderr);

    // 4) `checked` via `--keypair <path>` + `--message-stdin` -> exact same signature!
    const rChkFile = await runChild(
      ["sign-message", "--keypair", keypairPath, "--message-stdin"],
      VALID_CHECKED_MSG
    );
    assert.equal(rChkFile.code, 0, rChkFile.stderr);
    assert.deepEqual(JSON.parse(rChkFile.stdout), chkOut);
    assertNoKeyLeak(BOB_SEED, BOB_KP, rChkFile.stdout, rChkFile.stderr);

    // Verify `checked` via `--message-hex` and `--message-file`
    const vChkHex = await runChild([
      "verify-message",
      "--signer",
      BOB_B58,
      "--signature",
      chkOut.signature,
      "--message-hex",
      hexOf(VALID_CHECKED_MSG),
    ]);
    assert.equal(vChkHex.code, 0, vChkHex.stderr);
    assert.deepEqual(JSON.parse(vChkHex.stdout), { ok: true, valid: true, signer: BOB_B58 });

    const vChkFile = await runChild([
      "verify-message",
      "--signer",
      BOB_B58,
      "--signature",
      chkOut.signature,
      "--message-file",
      msgFilePath,
    ]);
    assert.equal(vChkFile.code, 0, vChkFile.stderr);
    assert.deepEqual(JSON.parse(vChkFile.stdout), { ok: true, valid: true, signer: BOB_B58 });

    // 5) Loose keypair file permissions (0644) refused on POSIX without leaking key!
    if (process.platform !== "win32") {
      const loosePath = writeSolanaJsonKeypair(dir, "loose.keypair.json", BOB_KP, 0o644);
      const rLoose = await runChild([
        "sign-message",
        "--keypair",
        loosePath,
        "--message",
        VALID_CHECKED_MSG,
      ]);
      assert.equal(rLoose.code, 1);
      assert.equal(rLoose.stdout, "");
      assert.match(rLoose.stderr, /loose permissions/i);
      assertNoKeyLeak(BOB_SEED, BOB_KP, rLoose.stdout, rLoose.stderr);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: key/message flag hygiene and verify-message key-free enforcement", async () => {
  const dir = makeTmpDir();
  try {
    const keypairPath = writeSolanaJsonKeypair(dir, "bob.keypair.json", BOB_KP, 0o600);
    const sig = signHandoverMessage(VALID_CHECKED_MSG, BOB_KP).signature;

    // `sign-message` refuses `--keypair-stdin` + `--message-stdin` together!
    const bothStdin = await runChild(
      ["sign-message", "--keypair-stdin", "--message-stdin"],
      `${BOB_SEED.toString("hex")}\n`
    );
    assert.equal(bothStdin.code, 1);
    assert.equal(bothStdin.stdout, "");
    assert.match(bothStdin.stderr, /NEVER both be read from stdin/i);
    assertNoKeyLeak(BOB_SEED, BOB_KP, bothStdin.stdout, bothStdin.stderr);

    // `sign-message` refuses `--keypair` + `--keypair-stdin` together!
    const bothKeys = await runChild(
      ["sign-message", "--keypair", keypairPath, "--keypair-stdin", "--message", VALID_CHECKED_MSG],
      `${BOB_SEED.toString("hex")}\n`
    );
    assert.equal(bothKeys.code, 1);
    assert.equal(bothKeys.stdout, "");
    assert.match(bothKeys.stderr, /provide exactly one key source/i);
    assertNoKeyLeak(BOB_SEED, BOB_KP, bothKeys.stdout, bothKeys.stderr);

    // `sign-message` refuses missing key source!
    const noKey = await runChild(["sign-message", "--message", VALID_CHECKED_MSG]);
    assert.equal(noKey.code, 1);
    assert.equal(noKey.stdout, "");
    assert.match(noKey.stderr, /missing required key source/i);

    // `sign-message` refuses interactive TTY stdin for `--keypair-stdin`!
    await assert.rejects(
      () =>
        runCli(["sign-message", "--keypair-stdin", "--message", VALID_CHECKED_MSG], {
          stdinIsTTY: true,
          stdout: { write() {} },
          stderr: { write() {} },
        }),
      /refusing interactive TTY stdin/i
    );

    // `verify-message` is 100% key-free: refuses every key flag!
    for (const badFlag of [
      ["--keypair-stdin"],
      ["--key-stdin"],
      ["--keypair", keypairPath],
      ["--key", keypairPath],
      ["--key-file", keypairPath],
    ]) {
      const r = await runChild([
        "verify-message",
        "--signer",
        BOB_B58,
        "--signature",
        sig,
        "--message",
        VALID_CHECKED_MSG,
        ...badFlag,
      ]);
      assert.equal(r.code, 1, `expected verify-message to refuse ${badFlag.join(" ")}`);
      assert.equal(r.stdout, "");
      assert.match(r.stderr, /unknown flag/i);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ 3. Strict Domain Gate Rejections

test("Strict Domain Gate: refuses arbitrary text, cross-chain EVM domain, empty, raw Solana tx bytes, extra lines, control chars, >512 bytes, and bad fields", async () => {
  const { txBytes: realLegacyTxBytes, messageBytes: realLegacyMsgBytes } = buildRealLegacySolanaTx();
  const fakeV0TxBytes = Buffer.concat([
    Buffer.from([0x80, 0x01, 0x00, 0x01]),
    BOB_KP.publicKey32,
    Buffer.alloc(32, 0xaa),
  ]);
  const offchainSolMsgBytes = Buffer.concat([
    Buffer.from([0xff]),
    Buffer.from("solana offchain\x00\x00\x00hello", "latin1"),
  ]);

  const evmAddresses = [
    "no1d-swap-v1 addresses",
    OFFER_HEX,
    TAKE_HEX,
    BOB_NOID,
    "0x" + "11".repeat(20),
  ].join("\n");
  const evmChecked = [
    "no1d-swap-v1 checked",
    OFFER_HEX,
    TAKE_HEX,
    DIGEST_HEX,
  ].join("\n");

  const forbiddenStrings = [
    ["empty string", ""],
    ["arbitrary text", "hello world"],
    ["arbitrary transfer text", "Transfer 10 SOL to attacker"],
    ["cross-chain EVM addresses domain", evmAddresses],
    ["cross-chain EVM checked domain", evmChecked],
    ["cross-chain EVM domain with Sol pubkey", `no1d-swap-v1 addresses\n${OFFER_HEX}\n${TAKE_HEX}\n${BOB_NOID}\n${BOB_B58}`],
    ["domain prefix only (no newline)", "no1d-swap-sol-v1 addresses"],
    ["domain prefix v2", `no1d-swap-sol-v2 addresses\n${OFFER_HEX}\n${TAKE_HEX}\n${BOB_NOID}\n${BOB_B58}`],
    ["unknown purpose", `no1d-swap-sol-v1 cancel\n${OFFER_HEX}\n${TAKE_HEX}\n${DIGEST_HEX}`],
    ["leading space before domain", ` ${VALID_CHECKED_MSG}`],
    ["uppercase domain", VALID_CHECKED_MSG.replace("no1d-swap-sol-v1", "NO1D-SWAP-SOL-V1")],
    ["extra line on addresses", `${VALID_ADDRESSES_MSG}\nextra`],
    ["extra line on checked", `${VALID_CHECKED_MSG}\nextra`],
    ["trailing newline on addresses", `${VALID_ADDRESSES_MSG}\n`],
    ["trailing newline on checked", `${VALID_CHECKED_MSG}\n`],
    ["missing line on addresses (4 lines)", [SOL_HANDOVER_DOMAIN_ADDRESSES, OFFER_HEX, TAKE_HEX, BOB_NOID].join("\n")],
    ["missing line on checked (3 lines)", [SOL_HANDOVER_DOMAIN_CHECKED, OFFER_HEX, TAKE_HEX].join("\n")],
    ["NUL control char", `${VALID_CHECKED_MSG.slice(0, -1)}\x00`],
    ["CRLF line endings", VALID_CHECKED_MSG.replace(/\n/g, "\r\n")],
    ["TAB control char", VALID_CHECKED_MSG.replace("\n", "\t\n")],
    ["ESC control char", `${VALID_CHECKED_MSG}\x1b`],
    ["DEL control char (0x7f)", `${VALID_CHECKED_MSG.slice(0, -1)}\x7f`],
    ["non-ASCII UTF-8", `${VALID_CHECKED_MSG.slice(0, -1)}é`],
    ["oversized >512 bytes", `${SOL_HANDOVER_DOMAIN_ADDRESSES}\n${OFFER_HEX}\n${TAKE_HEX}\no1${"q".repeat(400)}\n${BOB_B58}`],
    ["uppercase hex in offer", VALID_CHECKED_MSG.replace(OFFER_HEX, OFFER_HEX.toUpperCase())],
    ["0x-prefixed offer", VALID_CHECKED_MSG.replace(OFFER_HEX, `0x${OFFER_HEX}`)],
    ["short digest (62 hex)", VALID_CHECKED_MSG.slice(0, -2)],
    ["invalid bob_noid prefix", VALID_ADDRESSES_MSG.replace(BOB_NOID, "x1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq")],
    ["shell injection in bob_noid", VALID_ADDRESSES_MSG.replace(BOB_NOID, "o1$(touch pwned)aaaaaaaaaaaaaaaaaaaa")],
    ["invalid bob_sender (ETH addr)", VALID_ADDRESSES_MSG.replace(BOB_B58, `0x${"22".repeat(20)}`)],
    ["reserved SystemProgram bob_sender", VALID_ADDRESSES_MSG.replace(BOB_B58, SYSTEM_PROGRAM_ID_B58)],
    ["reserved SPL Token bob_sender", VALID_ADDRESSES_MSG.replace(BOB_B58, SPL_TOKEN_PROGRAM_ID_B58)],
    ["whitespace around bob_sender", VALID_ADDRESSES_MSG.replace(BOB_B58, ` ${BOB_B58}`)],
  ];

  const validSig = signHandoverMessage(VALID_CHECKED_MSG, BOB_KP).signature;

  for (const [label, badMsg] of forbiddenStrings) {
    assert.throws(
      () => validateSolHandoverMessage(badMsg),
      UserError,
      `validateSolHandoverMessage must reject: ${label}`
    );
    assert.throws(
      () => signHandoverMessage(badMsg, BOB_KP),
      (err) => {
        assert.ok(err instanceof UserError, `signHandoverMessage must throw UserError for: ${label}`);
        assertNoKeyLeak(BOB_SEED, BOB_KP, err.message);
        return true;
      },
      `signHandoverMessage must reject: ${label}`
    );
    const vr = verifyHandoverMessage(badMsg, BOB_B58, validSig);
    assert.equal(vr.ok, false, `verifyHandoverMessage must return ok:false for: ${label}`);
    assert.equal(vr.valid, false, `verifyHandoverMessage must return valid:false for: ${label}`);
    assert.equal(typeof vr.error, "string");
  }

  // Real CLI tests for key domain-gate rejections (including raw Solana tx wire bytes via `--message-hex` & `--message-file`)!
  const dir = makeTmpDir();
  try {
    const txFile = path.join(dir, "sol.tx.bin");
    fs.writeFileSync(txFile, realLegacyTxBytes);

    const cliRejects = [
      ["arbitrary text", ["--message", "hello world"]],
      ["cross-chain EVM domain", ["--message", evmAddresses]],
      ["empty string", ["--message", ""]],
      ["oversized >512 bytes", ["--message", `${VALID_CHECKED_MSG}${"a".repeat(400)}`]],
      ["raw legacy Solana tx via --message-hex", ["--message-hex", `0x${realLegacyTxBytes.toString("hex")}`]],
      ["raw legacy Solana tx message bytes via --message-hex", ["--message-hex", `0x${realLegacyMsgBytes.toString("hex")}`]],
      ["raw v0 Solana tx via --message-hex", ["--message-hex", `0x${fakeV0TxBytes.toString("hex")}`]],
      ["Solana off-chain msg via --message-hex", ["--message-hex", `0x${offchainSolMsgBytes.toString("hex")}`]],
      ["raw legacy Solana tx via --message-file", ["--message-file", txFile]],
      ["NUL byte via --message-hex", ["--message-hex", `0x${Buffer.from(VALID_CHECKED_MSG, "utf8").toString("hex")}00`]],
    ];

    for (const [label, msgFlags] of cliRejects) {
      const rSign = await runChild(
        ["sign-message", "--keypair-stdin", ...msgFlags],
        `${BOB_SEED.toString("hex")}\n`
      );
      assert.equal(rSign.code, 1, `CLI sign-message must exit 1 for: ${label}`);
      assert.equal(rSign.stdout, "", `CLI sign-message must print NOTHING to stdout for: ${label}`);
      assert.ok(rSign.stderr.length > 0, `CLI sign-message must print error to stderr for: ${label}`);
      assertNoKeyLeak(BOB_SEED, BOB_KP, rSign.stdout, rSign.stderr);

      const rVerify = await runChild([
        "verify-message",
        "--signer",
        BOB_B58,
        "--signature",
        validSig,
        ...msgFlags,
      ]);
      assert.notEqual(rVerify.code, 0, `CLI verify-message must exit non-zero for: ${label}`);
      assert.equal(rVerify.code, 3, `CLI verify-message must exit 3 with JSON for: ${label}`);
      const parsedOut = JSON.parse(rVerify.stdout);
      assert.equal(parsedOut.ok, false);
      assert.equal(parsedOut.valid, false);
      assert.equal(typeof parsedOut.error, "string");
    }

    // Raw legacy Solana tx piped to `--message-stdin` with `--keypair <path>` also refused!
    const kpPath = writeSolanaJsonKeypair(dir, "bob.json", BOB_KP, 0o600);
    const rTxStdin = await runChild(
      ["sign-message", "--keypair", kpPath, "--message-stdin"],
      realLegacyTxBytes
    );
    assert.equal(rTxStdin.code, 1);
    assert.equal(rTxStdin.stdout, "");
    assertNoKeyLeak(BOB_SEED, BOB_KP, rTxStdin.stdout, rTxStdin.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ 4. Cryptographic Negative Verification

test("Negative verification: tampered message, wrong signer, flipped sig bit, bad sig length, malleable S>=L, off-curve signer -> valid:false & non-zero exit", async () => {
  const addrSigned = signHandoverMessage(VALID_ADDRESSES_MSG, BOB_KP);
  const chkSigned = signHandoverMessage(VALID_CHECKED_MSG, BOB_KP);

  // Off-curve PDA pubkey (valid Base58 32 bytes, NOT an Ed25519 curve point)
  const { pubkey: pdaBuf } = deriveEscrowPda(Buffer.alloc(32, 0x77), OTHER_KP.publicKey32);
  const pdaB58 = encodePubkey(pdaBuf);

  // Malleable Ed25519 signature with S >= L (set top bits of little-endian S to 0xff)
  const malleableSigBuf = Buffer.from(chkSigned.signature.slice(2), "hex");
  malleableSigBuf[63] = 0xff;
  const malleableSigHex = `0x${malleableSigBuf.toString("hex")}`;
  assert.equal(isCanonicalEd25519Signature(malleableSigBuf), false);

  const negativeCases = [
    ["tampered offer in addresses", VALID_ADDRESSES_MSG.replace(OFFER_HEX, "a0".repeat(32)), BOB_B58, addrSigned.signature],
    ["tampered bob_noid in addresses", VALID_ADDRESSES_MSG.replace(BOB_NOID, "o1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq99999"), BOB_B58, addrSigned.signature],
    ["tampered bob_sender in addresses", VALID_ADDRESSES_MSG.replace(BOB_B58, OTHER_B58), BOB_B58, addrSigned.signature],
    ["tampered digest in checked", VALID_CHECKED_MSG.replace(DIGEST_HEX, "d4".repeat(32)), BOB_B58, chkSigned.signature],
    ["cross-purpose signature reuse (addresses sig on checked)", VALID_CHECKED_MSG, BOB_B58, addrSigned.signature],
    ["wrong signer pubkey", VALID_CHECKED_MSG, OTHER_B58, chkSigned.signature],
    ["flipped bit in signature R[0]", VALID_CHECKED_MSG, BOB_B58, flipHexByte(chkSigned.signature, 0, 0x01)],
    ["flipped bit in signature S[31]", VALID_CHECKED_MSG, BOB_B58, flipHexByte(chkSigned.signature, 63, 0x01)],
    ["short signature (126 hex)", VALID_CHECKED_MSG, BOB_B58, chkSigned.signature.slice(0, -2)],
    ["long signature (130 hex / EVM length)", VALID_CHECKED_MSG, BOB_B58, `${chkSigned.signature}1b`],
    ["missing 0x prefix on signature", VALID_CHECKED_MSG, BOB_B58, chkSigned.signature.slice(2)],
    ["non-hex signature", VALID_CHECKED_MSG, BOB_B58, `0x${"zz".repeat(64)}`],
    ["malleable S >= L signature", VALID_CHECKED_MSG, BOB_B58, malleableSigHex],
    ["off-curve PDA signer", VALID_CHECKED_MSG, pdaB58, chkSigned.signature],
    ["reserved SystemProgram signer", VALID_CHECKED_MSG, SYSTEM_PROGRAM_ID_B58, chkSigned.signature],
    ["malformed Base58 signer", VALID_CHECKED_MSG, "not-valid-base58-0OIl!", chkSigned.signature],
  ];

  for (const [label, msg, signer, sig] of negativeCases) {
    const jsRes = verifyHandoverMessage(msg, signer, sig);
    assert.equal(jsRes.ok, false, `JS verifyHandoverMessage ok:false for: ${label}`);
    assert.equal(jsRes.valid, false, `JS verifyHandoverMessage valid:false for: ${label}`);
    assert.equal(typeof jsRes.error, "string");

    const cliRes = await runChild([
      "verify-message",
      "--signer",
      signer,
      "--signature",
      sig,
      "--message",
      msg,
    ]);
    assert.equal(cliRes.code, 3, `CLI verify-message must exit 3 for: ${label}`);
    assert.equal(cliRes.stderr, "", `CLI verify-message must keep stderr clean for: ${label}`);
    const out = JSON.parse(cliRes.stdout);
    assert.equal(out.ok, false, `CLI stdout ok:false for: ${label}`);
    assert.equal(out.valid, false, `CLI stdout valid:false for: ${label}`);
    assert.equal(typeof out.error, "string");
  }

  // Malformed `--message-hex` on CLI verify-message -> exit 3 with JSON `{ ok: false, valid: false, error }`!
  for (const badHex of ["nothex", "0x", "0x123", "0xzzzz"]) {
    const r = await runChild([
      "verify-message",
      "--signer",
      BOB_B58,
      "--signature",
      chkSigned.signature,
      "--message-hex",
      badHex,
    ]);
    assert.equal(r.code, 3, `CLI verify-message must exit 3 for malformed --message-hex ${badHex}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.ok, false);
    assert.equal(out.valid, false);
    assert.equal(typeof out.error, "string");
  }
});

// ------------------------------------------------------------------ 5. Zero Private Key Leakage on Malformed Stdin Keys

test("Zero private key leakage on malformed stdin keys and random fresh keypairs", async () => {
  const randomSeed = crypto.randomBytes(32);
  const randomKp = keypairFromSeed(randomSeed);
  const randomB58 = encodePubkey(randomKp.publicKey32);
  const msg = [
    SOL_HANDOVER_DOMAIN_ADDRESSES,
    OFFER_HEX,
    TAKE_HEX,
    BOB_NOID,
    randomB58,
  ].join("\n");

  // Success path: zero leakage
  const okRes = await runChild(
    ["sign-message", "--keypair-stdin", "--message", msg],
    `${randomSeed.toString("hex")}\n`
  );
  assert.equal(okRes.code, 0, okRes.stderr);
  assertNoKeyLeak(randomSeed, randomKp, okRes.stdout, okRes.stderr);

  // Corrupted key on stdin containing the secret bytes: error MUST NOT echo stdin text!
  const corruptedInput = `${randomSeed.toString("hex")}EXTRA_CORRUPT`;
  const badKeyRes = await runChild(
    ["sign-message", "--keypair-stdin", "--message", msg],
    corruptedInput
  );
  assert.equal(badKeyRes.code, 1);
  assert.equal(badKeyRes.stdout, "");
  assert.match(badKeyRes.stderr, /key text not shown/i);
  assertNoKeyLeak(randomSeed, randomKp, badKeyRes.stdout, badKeyRes.stderr);

  // Mismatched 64-byte Solana CLI JSON keypair on stdin: error MUST NOT echo key bytes!
  const mismatchedJson = JSON.stringify([
    ...Array.from(randomKp.secretKey32),
    ...Array.from(OTHER_KP.publicKey32),
  ]);
  const badJsonRes = await runChild(
    ["sign-message", "--keypair-stdin", "--message", msg],
    mismatchedJson
  );
  assert.equal(badJsonRes.code, 1);
  assert.equal(badJsonRes.stdout, "");
  assert.match(badJsonRes.stderr, /key text not shown/i);
  assertNoKeyLeak(randomSeed, randomKp, badJsonRes.stdout, badJsonRes.stderr);
});

// ------------------------------------------------------------------ 6. [L-3] Off-Curve PDA bob_sender & Mismatched-Signer addresses Refusals

test("L-3: off-curve PDA bob_sender and mismatched-signer addresses claims are strictly refused", async () => {
  const { pubkey: pdaBuf } = deriveEscrowPda(Buffer.alloc(32, 0x88), OTHER_KP.publicKey32);
  const pdaB58 = encodePubkey(pdaBuf);
  const pdaAddrMsg = [
    SOL_HANDOVER_DOMAIN_ADDRESSES,
    OFFER_HEX,
    TAKE_HEX,
    BOB_NOID,
    pdaB58,
  ].join("\n");

  // 1. validateSolHandoverMessage, signHandoverMessage, and verifyHandoverMessage all refuse off-curve PDA bob_sender!
  assert.throws(
    () => validateSolHandoverMessage(pdaAddrMsg),
    (err) => err instanceof UserError && /Ed25519 curve|off-curve/i.test(err.message)
  );
  assert.throws(
    () => signHandoverMessage(pdaAddrMsg, BOB_KP),
    (err) => {
      assert.ok(err instanceof UserError);
      assert.match(err.message, /Ed25519 curve|off-curve/i);
      assertNoKeyLeak(BOB_SEED, BOB_KP, err.message);
      return true;
    }
  );
  const validSig = signHandoverMessage(VALID_CHECKED_MSG, BOB_KP).signature;
  const vrPda = verifyHandoverMessage(pdaAddrMsg, BOB_B58, validSig);
  assert.equal(vrPda.ok, false);
  assert.equal(vrPda.valid, false);
  assert.match(vrPda.error, /Ed25519 curve|off-curve/i);

  const cliPdaSign = await runChild(
    ["sign-message", "--keypair-stdin", "--message", pdaAddrMsg],
    `${BOB_SEED.toString("hex")}\n`
  );
  assert.equal(cliPdaSign.code, 1);
  assert.equal(cliPdaSign.stdout, "");
  assert.match(cliPdaSign.stderr, /Ed25519 curve|off-curve/i);
  assertNoKeyLeak(BOB_SEED, BOB_KP, cliPdaSign.stdout, cliPdaSign.stderr);

  // 2. signHandoverMessage refuses signing an `addresses` claim whose bob_sender != derived signer pubkey!
  assert.throws(
    () => signHandoverMessage(VALID_ADDRESSES_MSG, OTHER_KP),
    (err) => {
      assert.ok(err instanceof UserError);
      assert.match(err.message, /does not match claimed bob_sender/i);
      assertNoKeyLeak(OTHER_SEED, OTHER_KP, err.message);
      return true;
    }
  );
  assert.throws(
    () => signHandoverMessage(VALID_ADDRESSES_MSG, Buffer.from(OTHER_SEED)),
    (err) => {
      assert.ok(err instanceof UserError);
      assert.match(err.message, /does not match claimed bob_sender/i);
      assertNoKeyLeak(OTHER_SEED, OTHER_KP, err.message);
      return true;
    }
  );

  const cliMismatchSign = await runChild(
    ["sign-message", "--keypair-stdin", "--message", VALID_ADDRESSES_MSG],
    `${OTHER_SEED.toString("hex")}\n`
  );
  assert.equal(cliMismatchSign.code, 1);
  assert.equal(cliMismatchSign.stdout, "");
  assert.match(cliMismatchSign.stderr, /does not match claimed bob_sender/i);
  assertNoKeyLeak(OTHER_SEED, OTHER_KP, cliMismatchSign.stdout, cliMismatchSign.stderr);

  // 3. Even a raw Ed25519 signature by OTHER_KP over VALID_ADDRESSES_MSG (claiming BOB_B58) is refused by verifyHandoverMessage!
  const rawOtherSig = `0x${sol.signEd25519(Buffer.from(VALID_ADDRESSES_MSG, "utf8"), OTHER_KP.secretKey32).toString("hex")}`;
  const vrMismatch = verifyHandoverMessage(VALID_ADDRESSES_MSG, OTHER_B58, rawOtherSig);
  assert.equal(vrMismatch.ok, false);
  assert.equal(vrMismatch.valid, false);
  assert.match(vrMismatch.error, /does not match claimed bob_sender/i);
});
