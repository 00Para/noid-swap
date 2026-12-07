"use strict";
/*
 * Multi-EVM support test suite for desktop (nodecheck.js, backupfile.js, codehash-check.js).
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const swapform = require("../../ui/app/lib/swapform");
const nodecheck = require("../lib/nodecheck");
const backupfile = require("../lib/backupfile");
const codehash = require("../scripts/codehash-check");
const { keccak256 } = require("../../ui/app/lib/keccak");

const NOW = 1_800_000_000_000;
const NOW_S = NOW / 1000;
const NOID = "http://127.0.0.1:9601";
const RUN_ID = "0123456789abcdef0123456789abcdef";
const HASHLOCK = "a".repeat(64);
const DIGEST = "b".repeat(64);
const SENDER = "11223344556677889900aabbccddeeff11223344";

function fakePost(handlers, log = []) {
  return async (url, body) => {
    log.push({ url, method: body.method, params: body.params });
    const h = handlers[url] && handlers[url][body.method];
    if (h === undefined) return { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "no" } };
    const v = typeof h === "function" ? h(body.params) : h;
    if (v instanceof Error) throw v;
    return { jsonrpc: "2.0", id: 1, result: v };
  };
}

const goodNoid = () => ({
  paranoid_blockCount: 300000,
  paranoid_getBlockHeader: (p) => ({ height: p[0], hash: "cd".repeat(32), timestamp: NOW_S - 20 }),
});

// =================================================================================================
// 1. nodecheck.js — Multi-EVM CHAIN_IDS, lazy polling, and BSC legacy eth_gasPrice fallback
// =================================================================================================

test("nodecheck.js CHAIN_IDS match swapform.PROGRAM_PROFILES and eth/scripts/evm-chains.js byte-for-byte", () => {
  // Zero-dependency parity against ui/app/lib/swapform.js (desktop tests run before eth/node_modules is installed in CI)
  for (const [profile, spec] of Object.entries(swapform.PROGRAM_PROFILES)) {
    assert.equal(nodecheck.CHAIN_IDS[profile], spec.chain, `nodecheck CHAIN_IDS.${profile}`);
  }
  // Also cross-check eth/scripts/evm-chains.js chainId declarations without requiring ethers
  const evmChainsSrc = fs.readFileSync(path.join(__dirname, "..", "..", "eth", "scripts", "evm-chains.js"), "utf8");
  for (const [profile, chainId] of Object.entries(nodecheck.CHAIN_IDS)) {
    const escaped = profile.replace(/-/g, "\\-");
    const re = new RegExp(`(?:"${escaped}"|\\b${escaped})\\s*:\\s*(?:Object\\.freeze\\()?\\{[\\s\\S]{0,200}?chainId\\s*:\\s*${chainId}n\\b`);
    assert.match(evmChainsSrc, re, `eth/scripts/evm-chains.js declares ${profile} chainId ${chainId}n`);
  }
});

test("nodecheck.js lazily polls configured Multi-EVM mainnet profiles only when mainnetWanted is true", async () => {
  const SEP = "https://sepolia.example.invalid";
  const BASE = "https://base.example.invalid";
  const ARB = "https://arbitrum.example.invalid";
  const log = [];
  let wantMain = false;

  const settings = () => ({
    noid_rpc: NOID,
    eth: {
      sepolia: { rpc: SEP, rpc2: null },
      base: { rpc: BASE, rpc2: null },
      arbitrum: { rpc: ARB, rpc2: null },
      optimism: { rpc: null, rpc2: null },
    },
  });
  const handlers = {
    [NOID]: goodNoid(),
    [SEP]: {
      eth_chainId: "0xaa36a7",
      eth_getBlockByNumber: { number: "0x10", baseFeePerGas: "0x64", timestamp: "0x" + (NOW_S - 5).toString(16) },
    },
    [BASE]: {
      eth_chainId: "0x2105", // 8453
      eth_getBlockByNumber: { number: "0x20", baseFeePerGas: "0x32", timestamp: "0x" + (NOW_S - 5).toString(16) },
    },
    [ARB]: {
      eth_chainId: "0xa4b1", // 42161
      eth_getBlockByNumber: { number: "0x30", baseFeePerGas: "0x19", timestamp: "0x" + (NOW_S - 5).toString(16) },
    },
  };

  const nc = nodecheck.createNodeCheck({
    post: fakePost(handlers, log),
    now: () => NOW,
    settings,
    checkpoint: null,
    mainnetWanted: () => wantMain,
    autoStart: false,
  });

  // Idle: only Sepolia is polled; Base and Arbitrum are NOT contacted
  await nc.checkOnce();
  assert.ok(!log.some((l) => l.url === BASE || l.url === ARB), "mainnet L2 RPCs must not be polled when idle");

  // Active mainnet: Base and Arbitrum are polled and report fees
  wantMain = true;
  const s = await nc.checkOnce();
  assert.equal(s.eth.state, "ok");
  assert.equal(s.eth.fees.base.base_fee_wei, "50");
  assert.equal(s.eth.fees.arbitrum.base_fee_wei, "25");
});

test("nodecheck.js handles BSC baseFeePerGas === 0 or omitted by falling back cleanly to eth_gasPrice", async () => {
  const BSC_ZERO = "https://bsc-zero.example.invalid";
  const BSC_OMIT = "https://bsc-omit.example.invalid";
  const BSC_NO_GP = "https://bsc-nogp.example.invalid";

  const makeBscCheck = (url, blockObj, gasPriceResult) => {
    const handlers = {
      [NOID]: goodNoid(),
      [url]: {
        eth_chainId: "0x38", // 56
        eth_getBlockByNumber: { number: "0x100", timestamp: "0x" + (NOW_S - 5).toString(16), ...blockObj },
        ...(gasPriceResult !== undefined ? { eth_gasPrice: gasPriceResult } : {}),
      },
    };
    return nodecheck.createNodeCheck({
      post: fakePost(handlers),
      now: () => NOW,
      settings: () => ({ noid_rpc: NOID, eth: { bsc: { rpc: url, rpc2: null } } }),
      profiles: () => ["bsc"],
      checkpoint: null,
      mainnetWanted: () => true,
      autoStart: false,
    });
  };

  // baseFeePerGas: "0x0" -> falls back to eth_gasPrice (3 gwei = 0xb2d05e00)
  const sZero = await makeBscCheck(BSC_ZERO, { baseFeePerGas: "0x0" }, "0xb2d05e00").checkOnce();
  assert.equal(sZero.eth.state, "ok");
  assert.equal(sZero.eth.fees.bsc.base_fee_wei, "3000000000");

  // baseFeePerGas omitted -> falls back to eth_gasPrice (1 gwei = 0x3b9aca00)
  const sOmit = await makeBscCheck(BSC_OMIT, {}, "0x3b9aca00").checkOnce();
  assert.equal(sOmit.eth.state, "ok");
  assert.equal(sOmit.eth.fees.bsc.base_fee_wei, "1000000000");

  // eth_gasPrice errors -> endpoint still reports ok, fee is null (never fails check)
  const sNoGp = await makeBscCheck(BSC_NO_GP, { baseFeePerGas: "0x0" }, undefined).checkOnce();
  assert.equal(sNoGp.eth.state, "ok");
  assert.equal(sNoGp.eth.fees.bsc, undefined);
});

test("nodecheck.js hasProductionRun detects all mainnet EVM profiles", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-nc-prod-"));
  try {
    for (const prof of ["base", "optimism", "arbitrum", "polygon", "bsc"]) {
      const runDir = path.join(dir, `run-${prof}`);
      fs.mkdirSync(runDir, { recursive: true });
      fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify({ profile: prof }));
      assert.equal(nodecheck.hasProductionRun(dir), true, `detects ${prof}`);
      fs.rmSync(runDir, { recursive: true, force: true });
    }
    const testDir = path.join(dir, "run-base-sepolia");
    fs.mkdirSync(testDir, { recursive: true });
    fs.writeFileSync(path.join(testDir, "run.json"), JSON.stringify({ profile: "base-sepolia" }));
    assert.equal(nodecheck.hasProductionRun(dir), false, "testnet run is not production");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =================================================================================================
// 2. backupfile.js — Multi-EVM profiles & strict profileMatchesChain()
// =================================================================================================

test("backupfile.js accepts all Multi-EVM profiles with exact chain_id and rejects cross-chain mismatches", () => {
  const PAIRS = [
    ["base", 8453],
    ["base-sepolia", 84532],
    ["optimism", 10],
    ["optimism-sepolia", 11155420],
    ["arbitrum", 42161],
    ["arbitrum-sepolia", 421614],
    ["polygon", 137],
    ["polygon-amoy", 80002],
    ["bsc", 56],
    ["bsc-testnet", 97],
  ];

  for (const [profile, chainId] of PAIRS) {
    assert.ok(backupfile.PROFILES.includes(profile), `PROFILES has ${profile}`);
    assert.equal(backupfile.profileMatchesChain(profile, chainId), true);
    assert.equal(backupfile.profileMatchesChain(profile, chainId + 1), false);

    const runJson = Buffer.from(JSON.stringify({ run_id: RUN_ID, role: "bob", profile, chain_id: chainId }) + "\n");
    const plain = backupfile.buildPlain({
      madeBy: "0.5.0",
      madeAt: "2026-12-06T12:00:00Z",
      seq: 1,
      runId: RUN_ID,
      role: "bob",
      profile,
      chainId,
      phase: "created",
      safetyDigest: DIGEST,
      registry: { hashlock: HASHLOCK, role: "bob" },
      files: [
        { path: "run.json", bytes: runJson },
        { path: "bob/bob.swap.json", bytes: Buffer.from('{"phase":"created"}\n') },
      ],
      home: [{ path: `lock-sent/${chainId}-${SENDER}-${HASHLOCK}.json`, bytes: Buffer.from('{"ok":true}\n') }],
    });
    const parsed = backupfile.parsePlain(plain, { expectedRunId: RUN_ID, currentVersion: "0.5.0", bobSender: "0x" + SENDER });
    assert.equal(parsed.profile, profile);
    assert.equal(parsed.chain_id, chainId);
  }

  // Cross-chain mismatch (Base profile with Arbitrum chainId) must fail closed
  const badObj = {
    madeBy: "0.5.0",
    madeAt: "2026-12-06T12:00:00Z",
    seq: 1,
    runId: RUN_ID,
    role: "alice",
    profile: "base",
    chainId: 42161,
    phase: "created",
    safetyDigest: DIGEST,
    registry: { hashlock: HASHLOCK, role: "alice" },
    files: [
      { path: "run.json", bytes: Buffer.from(JSON.stringify({ run_id: RUN_ID, role: "alice", profile: "base", chain_id: 42161 })) },
      { path: "alice.swap.json", bytes: Buffer.from("{}") },
    ],
    home: [],
  };
  assert.throws(
    () => backupfile.buildPlain(badObj),
    (e) => e instanceof backupfile.BackupFileError && e.code === "mismatch",
  );
});

// =================================================================================================
// 3. codehash-check.js — HTLCPoseidonERC20V2 verification
// =================================================================================================

test("codehash-check.js promotes HTLCPoseidonERC20V2 to required ARTIFACTS and verifies both 4-constant params.rs and compiled eth/artifacts", () => {
  assert.equal(codehash.POSEIDON_ERC20_V2_PIN, "3d9a5ca21933ca24ec323a6b46f5b6c5c061aa29d5addd3f518ae53326a36fb3");
  assert.equal(codehash.ARTIFACTS.length, 4);
  assert.equal(codehash.OPTIONAL_ARTIFACTS.length, 0);
  assert.ok(codehash.ARTIFACTS.some((a) => a.constant === "HTLC_POSEIDON_ERC20_V2_CODE_HASH"));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-codehash-v2-"));
  try {
    const rustBytes = (hex) => hex.match(/../g).map((b) => `0x${b}`).join(", ");
    const hashHex = (bytes) => keccak256(Buffer.from(bytes)).toString("hex");
    const A = [0x60, 0x80, 0x01];
    const B = [0x60, 0x80, 0x02];
    const C = [0x60, 0x80, 0x03];
    const D = [0x60, 0x80, 0x04];
    const [hA, hB, hC, hD] = [hashHex(A), hashHex(B), hashHex(C), hashHex(D)];

    const paramsPath = path.join(dir, "params.rs");
    fs.writeFileSync(
      paramsPath,
      [
        `pub const HTLC_CODE_HASH: [u8; 32] = [${rustBytes(hA)}];`,
        `pub const HTLC_POSEIDON_V2_CODE_HASH: [u8; 32] = [${rustBytes(hB)}];`,
        `pub const HTLC_POSEIDON_ERC20_CODE_HASH: [u8; 32] = [${rustBytes(hC)}];`,
        `pub const HTLC_POSEIDON_ERC20_V2_CODE_HASH: [u8; 32] = [${rustBytes(hD)}];`,
      ].join("\n"),
    );

    const artDir = path.join(dir, "art");
    const writeArt = (rel, bytes) => {
      const f = path.join(artDir, ...rel.split("/"));
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, JSON.stringify({ deployedBytecode: "0x" + Buffer.from(bytes).toString("hex") }));
    };
    writeArt("contracts/HTLC.sol/HTLC.json", A);
    writeArt("contracts/HTLCPoseidonV2.sol/HTLCPoseidonV2.json", B);
    writeArt("contracts/HTLCPoseidonERC20.sol/HTLCPoseidonERC20.json", C);
    writeArt("contracts/HTLCPoseidonERC20V2.sol/HTLCPoseidonERC20V2.json", D);

    const ok = codehash.check({ artifactsDir: artDir, paramsRs: paramsPath, poseidonPin: hB, poseidonErc20Pin: hC, poseidonErc20V2Pin: hD });
    assert.equal(ok.ok, true, JSON.stringify(ok.problems));
    assert.equal(ok.hashes.HTLC_POSEIDON_ERC20_V2_CODE_HASH, hD);

    // Tampered HTLCPoseidonERC20V2 artifact fails
    writeArt("contracts/HTLCPoseidonERC20V2.sol/HTLCPoseidonERC20V2.json", [...D, 0xff]);
    const bad = codehash.check({ artifactsDir: artDir, paramsRs: paramsPath, poseidonPin: hB, poseidonErc20Pin: hC, poseidonErc20V2Pin: hD });
    assert.equal(bad.ok, false);
    assert.ok(bad.problems.some((p) => /HTLCPoseidonERC20V2/.test(p)));

    // Missing HTLCPoseidonERC20V2 artifact fails closed (required artifact)
    fs.rmSync(path.join(artDir, "contracts", "HTLCPoseidonERC20V2.sol", "HTLCPoseidonERC20V2.json"));
    const missingV2 = codehash.check({ artifactsDir: artDir, paramsRs: paramsPath, poseidonPin: hB, poseidonErc20Pin: hC, poseidonErc20V2Pin: hD });
    assert.equal(missingV2.ok, false);
    assert.ok(missingV2.problems.some((p) => /HTLCPoseidonERC20V2.*is missing/.test(p)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Real compiled HTLCPoseidonERC20V2 artifact (when compiled) matches POSEIDON_ERC20_V2_PIN
  const realArt = path.join(__dirname, "..", "..", "eth", "artifacts");
  const realV2 = path.join(realArt, "contracts", "HTLCPoseidonERC20V2.sol", "HTLCPoseidonERC20V2.json");
  if (fs.existsSync(realV2)) {
    const r = codehash.check({ artifactsDir: realArt, paramsRs: path.join(__dirname, "..", "..", "swap-cli", "src", "params.rs") });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(r.hashes.HTLC_POSEIDON_ERC20_V2_CODE_HASH, codehash.POSEIDON_ERC20_V2_PIN);
  }
});

// =================================================================================================
// 4. CRIT #1 & HIGH #7 — stage.js, build.yml, and program.toolFiles() include Multi-EVM artifacts & evm-chains.js
// =================================================================================================

test("CRIT #1 & HIGH #7: stage.js stages HTLCPoseidonERC20V2.json and program.toolFiles() matches ui/app toolhash.TOOL_KEYS", () => {
  const stageSrc = fs.readFileSync(path.join(__dirname, "..", "scripts", "stage.js"), "utf8");
  assert.ok(stageSrc.includes("contracts/HTLCPoseidonERC20V2.sol/HTLCPoseidonERC20V2.json"), "stage.js ARTIFACT_FILES includes HTLCPoseidonERC20V2.json");

  const workflowSrc = fs.readFileSync(path.join(__dirname, "..", "..", ".github", "workflows", "build.yml"), "utf8");
  assert.ok(workflowSrc.includes("HTLCPoseidonERC20V2.sol/HTLCPoseidonERC20V2.json"), "build.yml collects HTLCPoseidonERC20V2.json");
  assert.ok(
    workflowSrc.includes("htlc_poseidon_erc20_v2_code_hash_is_the_local_artifacts_runtime_code_hash"),
    "build.yml checks V2 code-hash test was not skipped",
  );

  const { createProgram } = require("../lib/program");
  const { TOOL_KEYS } = require("../../ui/app/lib/toolhash");
  const prog = createProgram({
    version: "0.5.0",
    isPackaged: false,
    execPath: process.execPath,
    rootDir: path.join(__dirname, "..", ".."),
    dataDir: os.tmpdir(),
    homedir: os.homedir(),
    platform: process.platform,
    vault: {
      status: () => ({}),
      keyCheck: () => null,
      showRecoveryCode: async () => {},
      restore: async () => {},
      setInviteSecret: async () => {},
      passphraseFor: () => "x",
    },
    folderGuard: () => ({ ok: true }),
    nodeStatus: () => ({}),
    settings: () => ({ dir: os.tmpdir() }),
    env: process.env,
    fs: { existsSync: () => true, readdirSync: () => [] },
  });
  const tf = prog.toolFiles();
  assert.deepEqual(Object.keys(tf).sort(), [...TOOL_KEYS].sort(), "program.toolFiles() matches toolhash.TOOL_KEYS 1-to-1");
  assert.ok(tf.evm_chains_js.endsWith(path.join("eth", "scripts", "evm-chains.js")));
  assert.ok(tf.htlc_poseidon_erc20_v2_json.endsWith(path.join("HTLCPoseidonERC20V2.sol", "HTLCPoseidonERC20V2.json")));
});
