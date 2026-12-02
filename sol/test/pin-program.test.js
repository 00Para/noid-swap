"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  ASSOCIATED_TOKEN_PROGRAM_ID_B58,
  BPF_LOADER_UPGRADEABLE_ID,
  BPF_LOADER_UPGRADEABLE_ID_B58,
  COMPUTE_BUDGET_PROGRAM_ID_B58,
  DEVNET_GENESIS_HASH,
  DEVNET_USDC_MINT_B58,
  MAINNET_GENESIS_HASH,
  MAINNET_USDC_MINT_B58,
  MAINNET_USDT_MINT_B58,
  NATIVE_SOL_MINT_B58,
  SPL_TOKEN_2022_PROGRAM_ID_B58,
  SPL_TOKEN_PROGRAM_ID_B58,
  SYSTEM_PROGRAM_ID_B58,
  UPGRADEABLE_PROGRAMDATA_HEADER_SIZE,
  decodePubkey,
  encodePubkey,
  encodeUpgradeableLoaderProgram,
  encodeUpgradeableLoaderProgramData,
  findProgramAddressSync,
  keypairFromSeed,
} = require("../src/index");
const pin = require("../scripts/pin-program");

const RPC_A = "https://rpc-a.mainnet.mock";
const RPC_B = "https://rpc-b.mainnet.mock";

const PROG_KP = keypairFromSeed(Buffer.alloc(32, 0x71));
const PROG_ID_BUF = PROG_KP.publicKey32;
const PROG_ID_B58 = encodePubkey(PROG_ID_BUF);
const PROG_DATA_B58 = encodePubkey(
  findProgramAddressSync([PROG_ID_BUF], BPF_LOADER_UPGRADEABLE_ID).pubkey
);
const UPGRADE_AUTH_B58 = encodePubkey(keypairFromSeed(Buffer.alloc(32, 0x72)).publicKey32);

function makeFakeElfBytes(size = 4096) {
  const buf = Buffer.alloc(size);
  buf[0] = 0x7f;
  buf[1] = 0x45; // 'E'
  buf[2] = 0x4c; // 'L'
  buf[3] = 0x46; // 'F'
  buf[4] = 0x02; // ELF64
  buf[5] = 0x01; // little-endian
  buf[6] = 0x01;
  crypto.createHash("sha256").update("no1d-htlc-test-elf-body").digest().copy(buf, 32);
  for (let i = 64; i < size; i++) {
    buf[i] = (i * 31 + 7) & 0xff;
  }
  return buf;
}

function accountResp(ownerB58, dataBuf, { executable = false, lamports = 1_000_000_000 } = {}) {
  return {
    context: { slot: 350_000_000 },
    value: {
      owner: ownerB58,
      executable,
      lamports,
      data: [dataBuf.toString("base64"), "base64"],
      rentEpoch: 0,
    },
  };
}

function makeMockClusterFetch({
  genesisA = MAINNET_GENESIS_HASH,
  genesisB = MAINNET_GENESIS_HASH,
  rpcUrlA = RPC_A,
  rpcUrlB = RPC_B,
  programDataA,
  programDataB,
  calls = [],
}) {
  const progAcctBytes = encodeUpgradeableLoaderProgram(PROG_DATA_B58);
  const handler = (endpointTag, genesis, pdBytes) => (method, params) => {
    calls.push({ endpoint: endpointTag, method, params });
    if (method === "getGenesisHash") return genesis;
    if (method === "getAccountInfo") {
      const addr = params[0];
      if (addr === PROG_ID_B58) {
        return accountResp(BPF_LOADER_UPGRADEABLE_ID_B58, progAcctBytes, { executable: true });
      }
      if (addr === PROG_DATA_B58) {
        return accountResp(BPF_LOADER_UPGRADEABLE_ID_B58, pdBytes, { executable: false });
      }
      return { context: { slot: 350_000_000 }, value: null };
    }
    throw new Error(`Unexpected RPC method ${method}`);
  };

  const map = new Map([
    [rpcUrlA, handler("A", genesisA, programDataA)],
    [rpcUrlB, handler("B", genesisB, programDataB)],
  ]);

  return async (url, init) => {
    const req = JSON.parse(init.body);
    const fn = map.get(url);
    if (!fn) {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    const result = fn(req.method, req.params);
    return {
      ok: true,
      status: 200,
      json: async () => ({ jsonrpc: "2.0", id: req.id, result }),
    };
  };
}

async function runPin(argv, opts = {}) {
  let out = "";
  let err = "";
  const result = await pin.runPinProgram(argv, {
    stdout: { write: (s) => (out += s) },
    stderr: { write: (s) => (err += s) },
    ...opts,
  });
  return { result, stdout: out, stderr: err };
}

test("1. Exact ELF match (zero padding and trailing 0x00 padding) + Rust [u8; 32] snippet & API-key redaction", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-pin-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const localElf = makeFakeElfBytes(2048);
  const soPath = path.join(tmpDir, "sol_htlc_program.so");
  fs.writeFileSync(soPath, localElf);
  const expectedSha256 = crypto.createHash("sha256").update(localElf).digest("hex");

  // (a) Exact length, zero trailing padding, API keys in RPC URLs -> redacted in output
  const secretRpcA = "https://rpc-a.mainnet.example/v2/SUPER_SECRET_KEY_AAA?api-key=DO_NOT_LEAK";
  const secretRpcB = "https://user:pass@rpc-b.mainnet.example/token/SECRET_BBB";
  const pdExact = encodeUpgradeableLoaderProgramData({
    slot: 123_456n,
    upgradeAuthority: null,
    elfBytes: localElf,
  });

  const { result: resExact, stdout: outExact } = await runPin(
    [
      "--program-id", PROG_ID_B58,
      "--so", soPath,
      "--cluster", "mainnet-beta",
      "--rpc", secretRpcA,
      "--rpc", secretRpcB,
      "--commitment", "confirmed", // must pin back to finalized + warn on mainnet-beta
    ],
    {
      fetchFn: makeMockClusterFetch({
        rpcUrlA: secretRpcA,
        rpcUrlB: secretRpcB,
        programDataA: pdExact,
        programDataB: pdExact,
      }),
    }
  );

  assert.equal(resExact.ok, true);
  assert.equal(resExact.cluster, "mainnet-beta");
  assert.equal(resExact.genesisHash, MAINNET_GENESIS_HASH);
  assert.equal(resExact.programId, PROG_ID_B58);
  assert.equal(resExact.programDataAddress, PROG_DATA_B58);
  assert.equal(resExact.slot, "123456");
  assert.equal(resExact.immutable, true);
  assert.equal(resExact.upgradeAuthority, null);
  assert.equal(resExact.commitment, "finalized");
  assert.equal(resExact.localSoBytes, localElf.length);
  assert.equal(resExact.onChainElfSlotBytes, localElf.length);
  assert.equal(resExact.trailingZeroPaddingBytes, 0);
  assert.equal(resExact.elfSha256, expectedSha256);
  assert.equal(resExact.elfVerified, true);
  assert.ok(resExact.warnings.some((w) => /pins commitment to "finalized"/i.test(w)));

  // API-key / basic-auth redaction verified
  assert.deepEqual(resExact.endpoints, [
    "https://rpc-a.mainnet.example",
    "https://rpc-b.mainnet.example",
  ]);
  assert.equal(outExact.includes("SUPER_SECRET"), false);
  assert.equal(outExact.includes("DO_NOT_LEAK"), false);
  assert.equal(outExact.includes("SECRET_BBB"), false);
  assert.equal(outExact.includes("user:pass"), false);

  // Exact Rust [u8; 32] snippet parity with decodePubkey(PROG_ID_B58)
  const hexMatches = [...resExact.pinSnippets.swapCliSolParamsRs.matchAll(/0x([0-9a-f]{2})/g)].map(
    (m) => parseInt(m[1], 16)
  );
  assert.equal(hexMatches.length, 32);
  assert.deepEqual(Buffer.from(hexMatches), decodePubkey(PROG_ID_B58));
  assert.equal(resExact.pinSnippets.uiSolInvitationJs, `mainnet: "${PROG_ID_B58}",`);
  assert.equal(
    resExact.pinSnippets.solCodecJs,
    `const MAINNET_HTLC_PROGRAM_ID_B58 = "${PROG_ID_B58}";\nconst MAINNET_HTLC_PROGRAM_ID = decodePubkey(MAINNET_HTLC_PROGRAM_ID_B58);`
  );

  // (b) Trailing 0x00 padding (e.g. reallocated / larger ProgramData slot) passes cleanly
  //     and fetches ProgramData in a single dual-RPC pass (1 getAccountInfo per RPC endpoint).
  const paddedTrailer = Buffer.concat([localElf, Buffer.alloc(512, 0)]);
  const pdPadded = encodeUpgradeableLoaderProgramData({
    slot: 200_000n,
    upgradeAuthority: null,
    elfBytes: paddedTrailer,
  });
  const paddedCalls = [];
  const { result: resPadded } = await runPin(
    [
      "--program-id", PROG_ID_B58,
      "--so", soPath,
      "--cluster", "mainnet-beta",
      "--rpc", RPC_A,
      "--rpc", RPC_B,
    ],
    {
      fetchFn: makeMockClusterFetch({
        programDataA: pdPadded,
        programDataB: pdPadded,
        calls: paddedCalls,
      }),
    }
  );
  assert.equal(resPadded.onChainElfSlotBytes, localElf.length + 512);
  assert.equal(resPadded.trailingZeroPaddingBytes, 512);
  assert.equal(resPadded.elfSha256, expectedSha256);
  assert.equal(resPadded.elfVerified, true);
  const pdFetches = paddedCalls.filter(
    (c) => c.method === "getAccountInfo" && c.params[0] === PROG_DATA_B58
  );
  assert.equal(pdFetches.length, 2, "ProgramData must be fetched once per RPC endpoint (no TOCTOU double-fetch)");
});

test("2. Rejects non-zero trailing byte, flipped ELF byte, truncated ELF, and dual-RPC ProgramData disagreement", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-pin-bad-elf-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const localElf = makeFakeElfBytes(1024);
  const soPath = path.join(tmpDir, "htlc.so");
  fs.writeFileSync(soPath, localElf);

  // (a) Non-zero trailing byte after ELF payload
  const dirtyTrailing = Buffer.concat([localElf, Buffer.alloc(64, 0)]);
  dirtyTrailing[localElf.length + 17] = 0x01;
  const pdDirty = encodeUpgradeableLoaderProgramData({
    slot: 10n,
    upgradeAuthority: null,
    elfBytes: dirtyTrailing,
  });
  await assert.rejects(
    () =>
      runPin(
        ["--program-id", PROG_ID_B58, "--so", soPath, "--cluster", "mainnet-beta", "--rpc", RPC_A, "--rpc", RPC_B],
        { fetchFn: makeMockClusterFetch({ programDataA: pdDirty, programDataB: pdDirty }) }
      ),
    /Non-zero trailing byte/i
  );

  // (b) Single flipped byte inside on-chain ELF body
  const flipped = Buffer.from(localElf);
  flipped[700] ^= 0x80;
  const pdFlipped = encodeUpgradeableLoaderProgramData({
    slot: 10n,
    upgradeAuthority: null,
    elfBytes: flipped,
  });
  await assert.rejects(
    () =>
      runPin(
        ["--program-id", PROG_ID_B58, "--so", soPath, "--cluster", "mainnet-beta", "--rpc", RPC_A, "--rpc", RPC_B],
        { fetchFn: makeMockClusterFetch({ programDataA: pdFlipped, programDataB: pdFlipped }) }
      ),
    /On-chain ELF mismatch.*offset 700/i
  );

  // (c) Truncated on-chain ELF
  const truncated = Buffer.from(localElf.subarray(0, localElf.length - 1));
  const pdTrunc = encodeUpgradeableLoaderProgramData({
    slot: 10n,
    upgradeAuthority: null,
    elfBytes: truncated,
  });
  await assert.rejects(
    () =>
      runPin(
        ["--program-id", PROG_ID_B58, "--so", soPath, "--cluster", "mainnet-beta", "--rpc", RPC_A, "--rpc", RPC_B],
        { fetchFn: makeMockClusterFetch({ programDataA: pdTrunc, programDataB: pdTrunc }) }
      ),
    /On-chain ELF truncated/i
  );

  // (d) Dual-RPC ProgramData byte disagreement (rpcA clean, rpcB flipped)
  const pdClean = encodeUpgradeableLoaderProgramData({
    slot: 10n,
    upgradeAuthority: null,
    elfBytes: localElf,
  });
  await assert.rejects(
    () =>
      runPin(
        ["--program-id", PROG_ID_B58, "--so", soPath, "--cluster", "mainnet-beta", "--rpc", RPC_A, "--rpc", RPC_B],
        { fetchFn: makeMockClusterFetch({ programDataA: pdClean, programDataB: pdFlipped }) }
      ),
    /Dual-RPC account data disagreement/i
  );
});

test("3. Rejects non-ELF local files, symlinks, directories, empty files, and >4 MiB local .so files BEFORE RPC", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-pin-local-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const validElf = makeFakeElfBytes(512);
  const validSo = path.join(tmpDir, "valid.so");
  fs.writeFileSync(validSo, validElf);

  const symSo = path.join(tmpDir, "symlink.so");
  fs.symlinkSync(validSo, symSo);

  const nonElf = path.join(tmpDir, "not-elf.so");
  fs.writeFileSync(nonElf, Buffer.from("NOT_AN_ELF_FILE_1234"));

  const emptyFile = path.join(tmpDir, "empty.so");
  fs.writeFileSync(emptyFile, Buffer.alloc(0));

  const subDir = path.join(tmpDir, "dir.so");
  fs.mkdirSync(subDir);

  const oversized = path.join(tmpDir, "huge.so");
  fs.writeFileSync(oversized, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(pin.MAX_SO_BYTES)]));

  const calls = [];
  const fetchFn = makeMockClusterFetch({
    programDataA: encodeUpgradeableLoaderProgramData({ slot: 1n, upgradeAuthority: null, elfBytes: validElf }),
    programDataB: encodeUpgradeableLoaderProgramData({ slot: 1n, upgradeAuthority: null, elfBytes: validElf }),
    calls,
  });

  await assert.rejects(
    () => runPin(["--program-id", PROG_ID_B58, "--so", symSo, "--cluster", "mainnet-beta", "--rpc", RPC_A, "--rpc", RPC_B], { fetchFn }),
    /refusing symlink/i
  );
  await assert.rejects(
    () => runPin(["--program-id", PROG_ID_B58, "--so", nonElf, "--cluster", "mainnet-beta", "--rpc", RPC_A, "--rpc", RPC_B], { fetchFn }),
    /not a valid ELF binary/i
  );
  await assert.rejects(
    () => runPin(["--program-id", PROG_ID_B58, "--so", emptyFile, "--cluster", "mainnet-beta", "--rpc", RPC_A, "--rpc", RPC_B], { fetchFn }),
    /empty --so/i
  );
  await assert.rejects(
    () => runPin(["--program-id", PROG_ID_B58, "--so", subDir, "--cluster", "mainnet-beta", "--rpc", RPC_A, "--rpc", RPC_B], { fetchFn }),
    /non-regular file/i
  );
  await assert.rejects(
    () => runPin(["--program-id", PROG_ID_B58, "--so", oversized, "--cluster", "mainnet-beta", "--rpc", RPC_A, "--rpc", RPC_B], { fetchFn }),
    /exceeds .* byte limit/i
  );
  assert.equal(calls.length, 0, "local .so validation failures must fail BEFORE any RPC call");
});

test("4. Mainnet vs Devnet immutability, genesis overrides, --allow-single-rpc, --commitment, and reserved ID gates", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-pin-gates-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const localElf = makeFakeElfBytes(512);
  const soPath = path.join(tmpDir, "htlc.so");
  fs.writeFileSync(soPath, localElf);

  const pdMutable = encodeUpgradeableLoaderProgramData({
    slot: 10n,
    upgradeAuthority: UPGRADE_AUTH_B58,
    elfBytes: localElf,
  });
  const customDevGenesis = encodePubkey(Buffer.alloc(32, 0x44));
  const calls = [];

  // (a) Mainnet rejects --genesis-hash, --allow-single-rpc, --allow-mutable, --commitment processed BEFORE RPC
  for (const badFlags of [
    ["--genesis-hash", customDevGenesis],
    ["--allow-single-rpc"],
    ["--allow-mutable"],
    ["--commitment", "processed"],
  ]) {
    await assert.rejects(
      () =>
        runPin(
          [
            "--program-id", PROG_ID_B58,
            "--so", soPath,
            "--cluster", "mainnet-beta",
            "--rpc", RPC_A,
            "--rpc", RPC_B,
            ...badFlags,
          ],
          {
            fetchFn: makeMockClusterFetch({
              programDataA: pdMutable,
              programDataB: pdMutable,
              calls,
            }),
          }
        ),
      /forbidden on mainnet-beta/i
    );
  }

  // (b) Devnet rejects MAINNET_GENESIS_HASH via --genesis-hash BEFORE RPC
  await assert.rejects(
    () =>
      runPin(
        [
          "--program-id", PROG_ID_B58,
          "--so", soPath,
          "--cluster", "devnet",
          "--genesis-hash", MAINNET_GENESIS_HASH,
          "--rpc", RPC_A,
          "--rpc", RPC_B,
        ],
        {
          fetchFn: makeMockClusterFetch({
            genesisA: MAINNET_GENESIS_HASH,
            genesisB: MAINNET_GENESIS_HASH,
            programDataA: pdMutable,
            programDataB: pdMutable,
            calls,
          }),
        }
      ),
    /cannot be set to MAINNET_GENESIS_HASH/i
  );

  // (c) Reserved Solana IDs rejected BEFORE RPC
  for (const reserved of [
    SYSTEM_PROGRAM_ID_B58,
    SPL_TOKEN_PROGRAM_ID_B58,
    SPL_TOKEN_2022_PROGRAM_ID_B58,
    ASSOCIATED_TOKEN_PROGRAM_ID_B58,
    COMPUTE_BUDGET_PROGRAM_ID_B58,
    BPF_LOADER_UPGRADEABLE_ID_B58,
    NATIVE_SOL_MINT_B58,
    MAINNET_USDT_MINT_B58,
    MAINNET_USDC_MINT_B58,
    DEVNET_USDC_MINT_B58,
    "SysvarC1ock11111111111111111111111111111111",
    "SysvarRent111111111111111111111111111111111",
  ]) {
    await assert.rejects(
      () =>
        runPin(
          [
            "--program-id", reserved,
            "--so", soPath,
            "--cluster", "mainnet-beta",
            "--rpc", RPC_A,
            "--rpc", RPC_B,
          ],
          {
            fetchFn: makeMockClusterFetch({
              programDataA: pdMutable,
              programDataB: pdMutable,
              calls,
            }),
          }
        ),
      /refusing reserved Solana ID/i
    );
  }
  assert.equal(calls.length, 0);

  // (d) Mutable program refused on mainnet-beta and on devnet without --allow-mutable
  await assert.rejects(
    () =>
      runPin(
        ["--program-id", PROG_ID_B58, "--so", soPath, "--cluster", "mainnet-beta", "--rpc", RPC_A, "--rpc", RPC_B],
        { fetchFn: makeMockClusterFetch({ programDataA: pdMutable, programDataB: pdMutable }) }
      ),
    /Refusing mutable .*program/i
  );
  await assert.rejects(
    () =>
      runPin(
        ["--program-id", PROG_ID_B58, "--so", soPath, "--cluster", "devnet", "--rpc", RPC_A, "--rpc", RPC_B],
        {
          fetchFn: makeMockClusterFetch({
            genesisA: DEVNET_GENESIS_HASH,
            genesisB: DEVNET_GENESIS_HASH,
            programDataA: pdMutable,
            programDataB: pdMutable,
          }),
        }
      ),
    /Refusing mutable HTLC program.*--allow-mutable/i
  );

  // (e) Devnet accepts mutable program ONLY with --allow-mutable (+ custom genesis + single RPC) and warns clearly
  const { result: devMutable } = await runPin(
    [
      "--program-id", PROG_ID_B58,
      "--so", soPath,
      "--cluster", "devnet",
      "--genesis-hash", customDevGenesis,
      "--allow-single-rpc",
      "--allow-mutable",
      "--commitment", "confirmed",
      "--rpc", RPC_A,
    ],
    {
      fetchFn: makeMockClusterFetch({
        genesisA: customDevGenesis,
        genesisB: customDevGenesis,
        programDataA: pdMutable,
        programDataB: pdMutable,
      }),
    }
  );
  assert.equal(devMutable.ok, true);
  assert.equal(devMutable.cluster, "devnet");
  assert.equal(devMutable.genesisHash, customDevGenesis);
  assert.equal(devMutable.immutable, false);
  assert.equal(devMutable.upgradeAuthority, UPGRADE_AUTH_B58);
  assert.equal(devMutable.elfVerified, true);
  assert.equal(devMutable.pinSnippets, null, "pinSnippets must be null on devnet");
  assert.ok(devMutable.warnings.some((w) => /WARNING \[--allow-mutable\]/i.test(w)));
  assert.ok(devMutable.warnings.some((w) => /overriding expected devnet genesis hash/i.test(w)));

  // (f) Even immutable Devnet must omit pinSnippets (pinSnippets is Mainnet-only)
  const pdImmutableDev = encodeUpgradeableLoaderProgramData({
    slot: 99_999n,
    upgradeAuthority: null,
    elfBytes: localElf,
  });
  const { result: devImmutable } = await runPin(
    [
      "--program-id", PROG_ID_B58,
      "--so", soPath,
      "--cluster", "devnet",
      "--rpc", RPC_A,
      "--rpc", RPC_B,
    ],
    {
      fetchFn: makeMockClusterFetch({
        genesisA: DEVNET_GENESIS_HASH,
        genesisB: DEVNET_GENESIS_HASH,
        programDataA: pdImmutableDev,
        programDataB: pdImmutableDev,
      }),
    }
  );
  assert.equal(devImmutable.immutable, true);
  assert.equal(devImmutable.upgradeAuthority, null);
  assert.equal(devImmutable.pinSnippets, null, "immutable devnet must omit mainnet pinSnippets");
});

test("5. Security polish: http:// mainnet refusal, CLI parser hardening, symlink refusal, and error-path API-key scrubbing", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-pin-sec-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const localElf = makeFakeElfBytes(1024);
  const soPath = path.join(tmpDir, "htlc.so");
  fs.writeFileSync(soPath, localElf);
  const symlinkSo = path.join(tmpDir, "symlink.so");
  fs.symlinkSync(soPath, symlinkSo);

  const pdImmutable = encodeUpgradeableLoaderProgramData({
    slot: 123n,
    upgradeAuthority: null,
    elfBytes: localElf,
  });

  // (a) Mainnet rejects plain non-loopback http:// RPC endpoints
  await assert.rejects(
    () =>
      runPin(
        [
          "--program-id", PROG_ID_B58,
          "--so", soPath,
          "--cluster", "mainnet-beta",
          "--rpc", "http://rpc-a.mainnet.mock",
          "--rpc", RPC_B,
        ],
        {
          fetchFn: makeMockClusterFetch({
            rpcUrlA: "http://rpc-a.mainnet.mock",
            programDataA: pdImmutable,
            programDataB: pdImmutable,
          }),
        }
      ),
    /refusing plain http:\/\/ RPC endpoint/i
  );

  // (b) CLI parser rejects __proto__, non-string entries, duplicate flags, empty values, and redacts URL args
  assert.throws(() => pin.parsePinArgs(["--__proto__"]), /Unknown flag --__proto__/i);
  assert.throws(() => pin.parsePinArgs([123]), /string/i);
  assert.throws(
    () => pin.parsePinArgs(["--cluster", "devnet", "--cluster", "mainnet-beta"]),
    /duplicate flag --cluster/i
  );
  assert.throws(() => pin.parsePinArgs(["--so", "   "]), /--so requires a non-empty/i);
  assert.throws(
    () => pin.parsePinArgs(["https://user:pass@rpc-a.mainnet.mock/v2/LEAK_KEY?api-key=XYZ"]),
    (err) => {
      assert.match(err.message, /Unexpected argument/i);
      assert.equal(err.message.includes("LEAK_KEY"), false);
      assert.equal(err.message.includes("XYZ"), false);
      assert.equal(err.message.includes("user:pass"), false);
      assert.match(err.message, /https:\/\/rpc-a\.mainnet\.mock/);
      return true;
    }
  );

  // (c) Symlinked .so is refused with ELOOP/symlink guard
  assert.throws(
    () => pin.readVerifiedLocalSo(symlinkSo),
    (err) => err instanceof pin.PinProgramError && /symlink/i.test(err.message)
  );

  // (d) Error-path scrubbing across fetch throw + mismatched cluster error
  const secretRpcA = "https://user:pass@rpc-a.mainnet.mock/v2/TOP_SECRET_KEY?api-key=LEAK_999";
  const secretRpcB = "https://rpc-b.mainnet.mock/token/OTHER_SECRET?k=LEAK_888";
  await assert.rejects(
    () =>
      runPin(
        [
          "--program-id", PROG_ID_B58,
          "--so", soPath,
          "--cluster", "mainnet-beta",
          "--rpc", secretRpcA,
          "--rpc", secretRpcB,
        ],
        {
          fetchFn: async (url) => {
            throw new Error(`network down for ${url}`);
          },
        }
      ),
    (err) => {
      assert.equal(err.message.includes("TOP_SECRET_KEY"), false);
      assert.equal(err.message.includes("OTHER_SECRET"), false);
      assert.equal(err.message.includes("LEAK_999"), false);
      assert.equal(err.message.includes("LEAK_888"), false);
      assert.equal(err.message.includes("user:pass"), false);
      return true;
    }
  );
});

test("6. MEDIUM-2 URL scrubbing regressions: --rpc-2=wss://, comma-separated --rpc, schemeless ?api-key, programmatic --cluster, and CLI stderr", async () => {
  const { spawnSync } = require("node:child_process");
  const pinScript = path.resolve(__dirname, "../scripts/pin-program.js");

  // (a) --rpc-2=wss://user:pass@host/KEY extracted and scrubbed on programmatic failure
  await assert.rejects(
    () =>
      runPin([
        "--cluster", "mainnet-beta",
        "--rpc", "https://rpc-a.mainnet.mock/v2/KEY_A",
        "--rpc-2=wss://user:pass@rpc-b.mainnet.mock/v2/WSS_KEY_B",
        "--unknown-flag",
      ]),
    (err) => {
      assert.equal(err.message.includes("WSS_KEY_B"), false);
      assert.equal(err.message.includes("user:pass"), false);
      assert.equal(err.message.includes("KEY_A"), false);
      return true;
    }
  );
  const extractedRpc2 = pin.extractCandidateUrls([
    "--rpc-2=wss://user:pass@host/KEY",
    "--rpc",
    "https://a/K1,wss://b/KEY2",
    "rpc.helius.xyz/?api-key=SECRET",
  ]);
  assert.ok(extractedRpc2.includes("wss://user:pass@host/KEY"));
  assert.ok(extractedRpc2.includes("https://a/K1"));
  assert.ok(extractedRpc2.includes("wss://b/KEY2"));
  assert.ok(extractedRpc2.includes("rpc.helius.xyz/?api-key=SECRET"));
  const scrubbedCombo = pin.scrubErrorText(
    "failed on wss://user:pass@host/KEY and https://a/K1,wss://b/KEY2 and rpc.helius.xyz/?api-key=SECRET",
    extractedRpc2
  );
  for (const leak of ["user:pass", "/KEY", "K1", "KEY2", "api-key", "SECRET"]) {
    assert.equal(scrubbedCombo.includes(leak), false, `leaked "${leak}" in: ${scrubbedCombo}`);
  }

  // (b) Comma-separated --rpc https://a/K1,wss://b/KEY2 fails cleanly without leaking K1 or KEY2
  await assert.rejects(
    () =>
      runPin([
        "--cluster", "devnet",
        "--program-id", PROG_ID_B58,
        "--so", "/nonexistent/sol_htlc_program.so",
        "--rpc", "https://rpc-a.devnet.mock/v2/KEY1,wss://user:pass@rpc-b.devnet.mock/v2/KEY2",
      ]),
    (err) => {
      assert.equal(err.message.includes("KEY1"), false);
      assert.equal(err.message.includes("KEY2"), false);
      assert.equal(err.message.includes("user:pass"), false);
      return true;
    }
  );

  // (c) Schemeless unexpected argument `rpc.helius.xyz/?api-key=SECRET` never leaks SECRET
  assert.throws(
    () => pin.parsePinArgs(["rpc.helius.xyz/?api-key=SECRET"]),
    (err) => {
      assert.match(err.message, /unexpected argument/i);
      assert.equal(err.message.includes("SECRET"), false);
      assert.equal(err.message.includes("api-key"), false);
      return true;
    }
  );
  await assert.rejects(
    () => runPin(["rpc.helius.xyz/?api-key=SECRET"]),
    (err) => {
      assert.equal(err.message.includes("SECRET"), false);
      assert.equal(err.message.includes("api-key"), false);
      return true;
    }
  );

  // (d) Programmatic runPinProgram(["--cluster", "https://user:pass@host/KEY"]) scrubs inside try/catch!
  await assert.rejects(
    () => runPin(["--cluster", "https://user:pass@host/KEY"]),
    (err) => {
      assert.match(err.message, /unsupported --cluster/i);
      assert.equal(err.message.includes("user:pass"), false);
      assert.equal(err.message.includes("/KEY"), false);
      assert.match(err.message, /https:\/\/host/);
      return true;
    }
  );

  // (e) Real CLI subprocess stderr scrubbing across all 4 leak vectors
  for (const cliArgs of [
    ["--rpc-2=wss://user:pass@host/KEY"],
    ["--rpc", "https://a/K1,wss://b/KEY2", "https://a/K1,wss://b/KEY2"],
    ["rpc.helius.xyz/?api-key=SECRET"],
    ["--cluster", "https://user:pass@host/KEY"],
  ]) {
    const res = spawnSync(process.execPath, [pinScript, ...cliArgs], { encoding: "utf8" });
    assert.notEqual(res.status, 0);
    for (const leak of ["user:pass", "/KEY", "K1", "KEY2", "api-key", "SECRET"]) {
      assert.equal(
        res.stderr.includes(leak),
        false,
        `CLI stderr leaked "${leak}" for argv ${JSON.stringify(cliArgs)}: ${res.stderr}`
      );
    }
  }
});
