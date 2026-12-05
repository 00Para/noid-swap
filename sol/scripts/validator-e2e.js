#!/usr/bin/env node
/**
 * Live `solana-test-validator` end-to-end verification harness for `sol-htlc-program`.
 *
 * Intentionally lives in `scripts/` (NOT `test/*.test.js`) so offline `npm test` stays fast and
 * free of external toolchain / localhost TCP requirements. Run explicitly with:
 *   npm --prefix sol run test:validator
 * or:
 *   node sol/scripts/validator-e2e.js [--program-so PATH] [--v0-so PATH] [--swap-cli PATH] [--keep-temp]
 *
 * Exercises live on-chain execution against the compiled sBPF `.so` binary:
 *  (a) Native SOL InitLock -> `swap-cli sol tick` -> Claim -> `swap-cli sol tick` (verified revealed
 *      secret matches Alice's sealed secret) + `swap-cli sol claim --dry-run` (real `noid_gkr`
 *      SNARK intent proof) -> Close (100% rent reclaimed).
 *  (b) Native SOL pre-funded `escrow_pda` -> InitLock -> wrong secret (`0x6038`) -> premature Refund
 *      (`0x6037`) -> wait past timelock -> `Refund --and-close` (reclaims principal + pre-funded + rent).
 *  (c) SPL USDC (`4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`) InitLock -> 1 micro-USDC dust
 *      donation to `vault_pda` -> Alice Claim (auto-creating absent ATA via `--fee-payer-key` with
 *      readonly `receiver` signer) -> `amount + 1` received, vault closed into escrow (`escrowRent + ataRent`),
 *      Bob Close reclaims all `escrowRent + ataRent` lamports (queried dynamically from cluster rent).
 *  (d) SPL USDC InitLock -> wait past timelock -> `Refund --and-close`.
 *  (e) `solana program set-upgrade-authority --final` -> `live.js check-program` reports `immutable: true`
 *      -> `pin-program.js` verifies on-chain `ProgramData` ELF bytes SHA-256 against local `.so`.
 */

"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const {
  DEVNET_USDC_MINT,
  DEVNET_USDC_MINT_B58,
  LOCK_ACCOUNT_SIZE,
  NATIVE_SOL_MINT,
  RECOMMENDED_CLAIM_COMPUTE_UNITS,
  SPL_MINT_SIZE,
  SPL_TOKEN_ACCOUNT_SIZE,
  SPL_TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  LockStatus,
  buildClaimIx,
  buildRefundIx,
  buildSetComputeUnitLimitIx,
  computeLockId,
  decodeLockAccount,
  deriveEscrowPda,
  deriveVaultPda,
  encodePubkey,
  encodeSplMint,
  findAssociatedTokenAddressSync,
  keypairFromSolanaJson,
  parseSplTokenAccount,
  poseidon2bAddrRaw,
  signTransaction,
} = require("../src/index");
const live = require("./live");
const { runPinProgram } = require("./pin-program");

const DEFAULT_SOLANA_BIN_DIR = path.join(os.homedir(), ".local", "share", "solana", "install", "active_release", "bin");
const DEFAULT_V3_SO = path.resolve(__dirname, "../program/target/deploy-devnet/sol_htlc_program.so");
const DEFAULT_V0_SO = path.resolve(
  __dirname,
  "../program/target/deploy-devnet-v0/sol_htlc_program.so"
);
const DEFAULT_SWAP_CLI = path.resolve(__dirname, "../../swap-cli/target/debug/swap-cli");

const ALICE_NOID_TEST = "o1qjnr505ua8gg63enxsjq9a4rsvlfg3nkx7zy5pfsdudy9ktuajlq786367";
const BOB_NOID_TEST = "o1myesz750uxepkx3hfekln7pp7h0f7prn2lu5taswn940g3mws0yqedcswg";

const ERROR_TIMELOCK_NOT_REACHED = 0x6037; // 24631
const ERROR_INVALID_SECRET = 0x6038; // 24632
const GENESIS_SPL_MINT_LAMPORTS = 1_461_600; // >= 82-byte rent-exempt floor on both Agave 4.4.2 and >= 4.5.0
const SPL_TOKEN_PROGRAM_ID_B58 = encodePubkey(SPL_TOKEN_PROGRAM_ID);

function logStep(msg) {
  process.stderr.write(`[validator-e2e] ${msg}\n`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseE2eArgs(argv) {
  const opts = {
    solanaBinDir: fs.existsSync(DEFAULT_SOLANA_BIN_DIR) ? DEFAULT_SOLANA_BIN_DIR : null,
    programSo: DEFAULT_V3_SO,
    v0So: DEFAULT_V0_SO,
    swapCli: null,
    swapCliExplicit: false,
    keepTemp: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      opts.help = true;
    } else if (a === "--keep-temp") {
      opts.keepTemp = true;
    } else if (a === "--solana-bin-dir") {
      opts.solanaBinDir = argv[++i];
    } else if (a === "--program-so") {
      opts.programSo = path.resolve(argv[++i]);
    } else if (a === "--v0-so") {
      opts.v0So = path.resolve(argv[++i]);
    } else if (a === "--swap-cli") {
      opts.swapCli = path.resolve(argv[++i]);
      opts.swapCliExplicit = true;
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }

  if (!opts.swapCliExplicit && fs.existsSync(DEFAULT_SWAP_CLI)) {
    opts.swapCli = DEFAULT_SWAP_CLI;
  }
  return opts;
}

function resolveTool(name, preferredDir) {
  if (preferredDir) {
    const candidate = path.join(preferredDir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  try {
    return execFileSync("which", [name], { encoding: "utf8" }).trim();
  } catch {
    throw new Error(
      `Required tool "${name}" not found in ${preferredDir || "PATH"} or PATH`
    );
  }
}

function runCmd(bin, args, { env = {}, input = undefined, cwd = undefined, timeoutMs = 60_000 } = {}) {
  try {
    const stdout = execFileSync(bin, args, {
      encoding: "utf8",
      env: { PATH: process.env.PATH || "/usr/bin:/bin", ...env },
      input,
      cwd,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  } catch (err) {
    const stderr = err.stderr ? String(err.stderr).trim() : "";
    const stdout = err.stdout ? String(err.stdout).trim() : "";
    throw new Error(
      `Command failed (${bin} ${args.join(" ")}): ${err.message}` +
        (stdout ? `\nstdout: ${stdout}` : "") +
        (stderr ? `\nstderr: ${stderr}` : "")
    );
  }
}

function canBindPort(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", () => resolve(false));
    srv.listen({ host: "127.0.0.1", port }, () => {
      srv.close(() => resolve(true));
    });
  });
}

async function findFreeConsecutivePorts(count, startHint = 19000) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const base = startHint + ((attempt * 29 + crypto.randomInt(0, 17)) % 22000);
    let ok = true;
    for (let offset = 0; offset < count; offset++) {
      if (!(await canBindPort(base + offset))) {
        ok = false;
        break;
      }
    }
    if (ok) return base;
  }
  throw new Error(`Could not find ${count} free consecutive localhost ports`);
}

async function allocateValidatorPorts() {
  // Reserve non-overlapping blocks: [rpc, rpc+1(ws)], faucet, gossip, and a >=27-port dynamic range (Agave 4.4.2 minimum is 26).
  const base = await findFreeConsecutivePorts(36, 20000);
  return {
    rpcPort: base, // RPC=base, WebSocket=base+1
    faucetPort: base + 2,
    gossipPort: base + 3,
    dynMin: base + 4,
    dynMax: base + 35,
  };
}

function generateKeypairFile(keygenBin, outPath, env) {
  runCmd(
    keygenBin,
    ["new", "--no-bip39-passphrase", "--force", "--silent", "--outfile", outPath],
    { env }
  );
  fs.chmodSync(outPath, 0o600);
  const arr = JSON.parse(fs.readFileSync(outPath, "utf8"));
  const kp = keypairFromSolanaJson(arr);
  return {
    path: outPath,
    kp,
    pubkey: encodePubkey(kp.publicKey32),
  };
}

function randomNonZeroSecret() {
  while (true) {
    const s = crypto.randomBytes(32);
    if (!s.every((b) => b === 0) && !s.every((b) => b === 0x42) && !s.every((b) => b === 0xaa)) {
      const secretFileHex = s.toString("hex");
      const lockAddr = poseidon2bAddrRaw(s);
      if (!lockAddr.every((b) => b === 0)) {
        return { secret: s, secretHex: secretFileHex, lockAddr, lockAddrHex: lockAddr.toString("hex") };
      }
    }
  }
}

function writeSecretFile(filePath, secretHex) {
  fs.writeFileSync(filePath, `${secretHex}\n`, { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
  return filePath;
}

class RpcError extends Error {
  constructor(message, rpcError) {
    super(message);
    this.name = "RpcError";
    this.rpcError = rpcError;
  }
}

async function rpcCall(rpcUrl, method, params = []) {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} calling ${method}: ${text}`);
  }
  const parsed = JSON.parse(text);
  if (parsed.error) {
    throw new RpcError(
      `RPC ${method} failed (${parsed.error.code}): ${parsed.error.message}`,
      parsed.error
    );
  }
  return parsed.result;
}

async function getSlot(rpcUrl, commitment = "confirmed") {
  return rpcCall(rpcUrl, "getSlot", [{ commitment }]);
}

async function getBalance(rpcUrl, pubkeyB58, commitment = "confirmed") {
  const res = await rpcCall(rpcUrl, "getBalance", [pubkeyB58, { commitment }]);
  return BigInt(res.value);
}

async function getClusterRentProfile(rpcUrl, commitment = "confirmed") {
  const [zeroByteRent, mintRent, ataRent, escrowRent] = await Promise.all(
    [0, SPL_MINT_SIZE, SPL_TOKEN_ACCOUNT_SIZE, LOCK_ACCOUNT_SIZE].map(async (len) => {
      const val = await rpcCall(rpcUrl, "getMinimumBalanceForRentExemption", [
        len,
        { commitment },
      ]);
      assert.ok(
        typeof val === "number" && Number.isSafeInteger(val) && val > 0,
        `Invalid getMinimumBalanceForRentExemption(${len}): ${String(val)}`
      );
      return BigInt(val);
    })
  );
  return {
    zeroByteRent,
    mintRent,
    ataRent,
    escrowRent,
    splTotalRent: escrowRent + ataRent,
  };
}

async function getAccountRaw(rpcUrl, pubkeyB58, commitment = "confirmed") {
  const res = await rpcCall(rpcUrl, "getAccountInfo", [
    pubkeyB58,
    { encoding: "base64", commitment },
  ]);
  return res.value;
}

async function getSplTokenAccount(rpcUrl, pubkeyB58, commitment = "confirmed") {
  const acct = await getAccountRaw(rpcUrl, pubkeyB58, commitment);
  if (!acct) return null;
  assert.strictEqual(acct.owner, SPL_TOKEN_PROGRAM_ID_B58, `Expected SPL Token v1 owner on ${pubkeyB58}`);
  return parseSplTokenAccount(Buffer.from(acct.data[0], "base64"));
}

async function getCurrentBlockTime(rpcUrl, commitment = "confirmed") {
  const slot = await getSlot(rpcUrl, commitment);
  for (let s = slot; s >= Math.max(0, slot - 16); s--) {
    try {
      const bt = await rpcCall(rpcUrl, "getBlockTime", [s]);
      if (typeof bt === "number" && bt > 0) {
        return { slot: s, blockTime: bt };
      }
    } catch {
      // Skipped or not-yet-available slot; step backwards cleanly.
    }
  }
  return { slot, blockTime: null };
}

async function waitForValidator(rpcUrl, validatorState, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (validatorState.exited) {
      throw new Error(
        `solana-test-validator exited prematurely (code=${validatorState.exitCode}, signal=${validatorState.exitSignal}):\n${validatorState.logs.join("")}`
      );
    }
    try {
      const slot = await getSlot(rpcUrl, "confirmed");
      if (slot >= 2) {
        const { blockTime } = await getCurrentBlockTime(rpcUrl, "confirmed");
        const bh = await rpcCall(rpcUrl, "getLatestBlockhash", [{ commitment: "confirmed" }]);
        if (blockTime && blockTime > 0 && bh && bh.value && bh.value.blockhash) {
          return { slot, blockTime };
        }
      }
    } catch {
      // Validator still starting up.
    }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for solana-test-validator RPC at ${rpcUrl}`);
}

async function waitBalanceAtLeast(rpcUrl, pubkeyB58, minLamports, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const bal = await getBalance(rpcUrl, pubkeyB58, "confirmed");
    if (bal >= minLamports) return bal;
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${pubkeyB58} balance >= ${minLamports}`);
}

async function waitFinalizedSlot(rpcUrl, targetSlot, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const fin = await getSlot(rpcUrl, "finalized");
    if (fin >= targetSlot) return fin;
    await sleep(300);
  }
  throw new Error(`Timed out waiting for finalized slot >= ${targetSlot}`);
}

async function waitBlockTimeAtLeast(rpcUrl, targetUnixSec, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { blockTime } = await getCurrentBlockTime(rpcUrl, "confirmed");
    if (blockTime !== null && blockTime >= targetUnixSec) {
      return blockTime;
    }
    await sleep(400);
  }
  throw new Error(`Timed out waiting for validator blockTime >= ${targetUnixSec}`);
}

async function confirmSignature(rpcUrl, signature, commitment = "confirmed", timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const statuses = await rpcCall(rpcUrl, "getSignatureStatuses", [[signature]]);
    const st = statuses && statuses.value && statuses.value[0];
    if (st) {
      if (st.err) {
        throw new Error(`Transaction ${signature} failed on-chain: ${JSON.stringify(st.err)}`);
      }
      if (
        commitment === "confirmed"
          ? st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized"
          : st.confirmationStatus === "finalized"
      ) {
        return st;
      }
    }
    await sleep(250);
  }
  throw new Error(`Timed out confirming signature ${signature} at ${commitment}`);
}

function buildSystemTransferIx({ from, to, lamports }) {
  const data = Buffer.alloc(12);
  data.writeUInt32LE(2, 0); // SystemInstruction::Transfer
  data.writeBigUInt64LE(BigInt(lamports), 4);
  return {
    programId: Buffer.from(SYSTEM_PROGRAM_ID),
    keys: [
      { pubkey: from, isSigner: true, isWritable: true },
      { pubkey: to, isSigner: false, isWritable: true },
    ],
    data,
  };
}

function buildSplTransferIx({ source, destination, owner, amount }) {
  const data = Buffer.alloc(9);
  data[0] = 3; // SplTokenInstruction::Transfer
  data.writeBigUInt64LE(BigInt(amount), 1);
  return {
    programId: Buffer.from(SPL_TOKEN_PROGRAM_ID),
    keys: [
      { pubkey: source, isSigner: false, isWritable: true },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false },
    ],
    data,
  };
}

async function sendRawTx(rpcUrl, { feePayerKp, signers, instructions, skipPreflight = false }) {
  const bh = await rpcCall(rpcUrl, "getLatestBlockhash", [{ commitment: "confirmed" }]);
  const signed = signTransaction({
    feePayer: feePayerKp.publicKey32,
    recentBlockhash: bh.value.blockhash,
    instructions,
    signers,
  });
  const sig = await rpcCall(rpcUrl, "sendTransaction", [
    signed.base64,
    { encoding: "base64", skipPreflight, preflightCommitment: "confirmed" },
  ]);
  await confirmSignature(rpcUrl, sig, "confirmed");
  return sig;
}

function containsCustomError(errVal, expectedCode) {
  if (!errVal || typeof errVal !== "object") return false;
  if (errVal.Custom === expectedCode) return true;
  if (Array.isArray(errVal)) return errVal.some((v) => containsCustomError(v, expectedCode));
  return Object.values(errVal).some((v) => containsCustomError(v, expectedCode));
}

async function sendAndExpectPreflightFailure(
  rpcUrl,
  { feePayerKp, signers, instructions },
  label
) {
  const bh = await rpcCall(rpcUrl, "getLatestBlockhash", [{ commitment: "confirmed" }]);
  const signed = signTransaction({
    feePayer: feePayerKp.publicKey32,
    recentBlockhash: bh.value.blockhash,
    instructions,
    signers,
  });

  let caught = null;
  try {
    await rpcCall(rpcUrl, "sendTransaction", [
      signed.base64,
      { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed" },
    ]);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof RpcError, `${label}: expected RPC error, succeeded instead`);
  const txErr = caught.rpcError && caught.rpcError.data && caught.rpcError.data.err;
  const logs = (caught.rpcError && caught.rpcError.data && caught.rpcError.data.logs) || [];
  return { txErr, logs };
}

async function expectPreflightCustomError(
  rpcUrl,
  txParams,
  expectedCode,
  label
) {
  const { txErr, logs } = await sendAndExpectPreflightFailure(rpcUrl, txParams, label);
  const hexTag = `0x${expectedCode.toString(16)}`;
  assert.ok(
    containsCustomError(txErr, expectedCode),
    `${label}: expected Custom error ${expectedCode} (${hexTag}), got err=${JSON.stringify(txErr)} logs=${JSON.stringify(logs)}`
  );
  assert.ok(
    logs.some((l) => String(l).includes(hexTag)),
    `${label}: expected log containing ${hexTag}, got logs=${JSON.stringify(logs)}`
  );
  return { codeHex: hexTag, codeDec: expectedCode, err: txErr };
}

async function expectPreflightComputeBudgetFailure(rpcUrl, txParams, label) {
  const { txErr, logs } = await sendAndExpectPreflightFailure(rpcUrl, txParams, label);
  const errStr = JSON.stringify(txErr);
  const logStr = logs.map(String).join("\n");
  const isComputeExhausted =
    errStr.includes("ComputationalBudgetExceeded") ||
    errStr.includes("ProgramFailedToComplete") ||
    /exceeded CUs meter|Computational budget exceeded|Program failed to complete/i.test(logStr);
  assert.ok(
    isComputeExhausted,
    `${label}: expected Solana VM compute-budget exhaustion (ComputationalBudgetExceeded / ProgramFailedToComplete), got err=${errStr} logs=${JSON.stringify(logs)}`
  );
  return { err: txErr, errStr };
}

async function getTxMetrics(rpcUrl, sig, programIdB58) {
  const tx = await rpcCall(rpcUrl, "getTransaction", [
    sig,
    { commitment: "confirmed", maxSupportedTransactionVersion: 0 },
  ]);
  assert.ok(tx && tx.meta, `Missing transaction metadata for ${sig}`);
  assert.strictEqual(tx.meta.err, null, `Transaction ${sig} has unexpected err=${JSON.stringify(tx.meta.err)}`);
  const logs = Array.isArray(tx.meta.logMessages) ? tx.meta.logMessages : [];
  const prefix = `Program ${programIdB58} consumed `;
  const programComputeUnits = [];
  for (const line of logs) {
    if (line.startsWith(prefix)) {
      const m = line.match(/consumed (\d+) of (\d+) compute units/);
      if (m) programComputeUnits.push(Number(m[1]));
    }
  }
  return {
    signature: sig,
    slot: tx.slot,
    feeLamports: Number(tx.meta.fee),
    computeUnitsConsumed: Number(tx.meta.computeUnitsConsumed),
    programComputeUnits,
    tx,
  };
}

async function runLiveCli(argv) {
  let out = "";
  let err = "";
  const result = await live.runCli(argv, {
    env: {},
    stdout: { write: (s) => (out += s) },
    stderr: { write: (s) => (err += s) },
    stdinIsTTY: false,
    stdoutIsTTY: false,
  });
  return { result, stdout: out, stderr: err };
}

function makeNoidFixture(tip, nowUnix) {
  const inst = { slot_index: 1, creation_id: 1, amount_micronoid: 10_000_000 };
  return {
    observed_at: nowUnix,
    tip,
    next_call_height: tip + 1,
    epoch_anchor: "11".repeat(32),
    fee_floor: 5_800,
    fee_estimate_1_1: 10_000,
    relay_floor: 5_800,
    instance: inst,
    instance_matches_opening: true,
    active_authority: ALICE_NOID_TEST,
    instances: [{ instance: inst, matches_opening: true, active_authority: ALICE_NOID_TEST }],
    instance_count: 1,
    instances_truncated: false,
    pending_calls: [],
    mempool_scan_truncated: false,
    confirmed_tx: null,
    tracked_tx_pending: false,
    funding_pending: false,
    tip_time: nowUnix,
  };
}

function makeNoidClaimRpcFixture({
  activeAuthority,
  slotIndex,
  creationId,
  amountMicronoid,
  tip,
  nowUnix,
}) {
  const anchor = "11".repeat(32);
  const slotObj = {
    slot_index: slotIndex,
    value: Number(amountMicronoid),
    creation_id: creationId,
    owner: "",
    empty: false,
  };
  return {
    description: "Recorded Parano1d HashTimeLockV2 RPC fixture for live sol claim proof",
    calls: [
      { method: "paranoid_blockCount", result: tip },
      { method: "paranoid_getEpochAnchor", result: anchor },
      { method: "paranoid_estimateFeeDetailed", result: { fee_micronoid: 10_000 } },
      { method: "paranoid_getMempoolStats", result: { fee_floor: 5_800 } },
      { method: "paranoid_getBlockHeader", result: { height: tip, timestamp: nowUnix } },
      {
        method: "paranoid_getObjectInstances",
        result: { height: tip, slots: [slotObj], next_slot: null },
      },
      {
        method: "paranoid_getObjectStatus",
        result: {
          matches_opening: true,
          active_authority: activeAuthority,
          tip_height: tip,
          slot: slotObj,
        },
      },
      { method: "paranoid_getMempoolInfo", result: { txs: [] } },
      { method: "paranoid_getMempoolEntry", result: null },
      { method: "paranoid_getTx", result: null },
      { method: "paranoid_getSlotHintsSalted", result: [19] },
    ],
  };
}

function writeDualNoidFixtures(dir, prefix, tip, nowUnix) {
  const f1 = path.join(dir, `${prefix}-noid1.json`);
  const f2 = path.join(dir, `${prefix}-noid2.json`);
  const body = JSON.stringify(makeNoidFixture(tip, nowUnix));
  fs.writeFileSync(f1, body);
  fs.writeFileSync(f2, body);
  return [f1, f2];
}

async function runScenarioA({
  tmpDir,
  rpc1,
  rpc2,
  genesisHash,
  programIdB58,
  programIdBuf,
  bob,
  alice,
  swapCliBin,
  cliEnv,
  rentProfile,
}) {
  logStep("Scenario (a): Native SOL InitLock -> swap-cli sol tick -> Claim -> swap-cli sol tick -> Close");
  const dirA = path.join(tmpDir, "scenario-a");
  fs.mkdirSync(dirA, { recursive: true });

  const amount = 5_000_000n;
  const { blockTime: btStart } = await getCurrentBlockTime(rpc1, "confirmed");
  const nowSec = Math.max(Math.floor(Date.now() / 1000), btStart || 0);
  const timelock = BigInt(nowSec + 700);

  let aliceSwapPath = null;
  let bobSwapPath = null;
  let bobEnv = null;
  let secretHex;
  let secretFilePath;
  let lockAddr;
  let swapCliReport = { enabled: Boolean(swapCliBin), skipped: !swapCliBin };

  if (swapCliBin) {
    const passFile = path.join(dirA, "pass.txt");
    fs.writeFileSync(passFile, "validator-e2e-passphrase\n", { mode: 0o600 });
    fs.chmodSync(passFile, 0o600);

    const bundlePath = path.join(dirA, "bundle.json");
    const aliceHome = path.join(dirA, "home-alice");
    const bobHome = path.join(dirA, "home-bob");
    fs.mkdirSync(aliceHome, { recursive: true });
    fs.mkdirSync(bobHome, { recursive: true });
    aliceSwapPath = path.join(aliceHome, "alice.swap.json");
    bobSwapPath = path.join(bobHome, "bob.swap.json");

    const aliceEnv = { ...cliEnv, HOME: aliceHome, NOID_SWAP_HOME: aliceHome };
    bobEnv = { ...cliEnv, HOME: bobHome, NOID_SWAP_HOME: bobHome };

    runCmd(
      swapCliBin,
      [
        "sol",
        "new-alice",
        "--out",
        aliceSwapPath,
        "--bundle",
        bundlePath,
        "--profile",
        "sol-rehearsal",
        "--asset",
        "sol",
        "--sol-amount-units",
        amount.toString(),
        "--program-id",
        programIdB58,
        "--alice-receiver",
        alice.pubkey,
        "--bob-sender",
        bob.pubkey,
        "--alice-noid",
        ALICE_NOID_TEST,
        "--bob-noid",
        BOB_NOID_TEST,
        "--amount-micronoid",
        "10000000",
        "--fee-estimate",
        "1000",
        "--h-create",
        "300000",
        "--timelock",
        timelock.toString(),
        "--passphrase-file",
        passFile,
      ],
      { env: aliceEnv }
    );

    runCmd(
      swapCliBin,
      [
        "sol",
        "new-bob",
        "--bundle",
        bundlePath,
        "--out",
        bobSwapPath,
        "--profile",
        "sol-rehearsal",
        "--asset",
        "sol",
        "--sol-amount-units",
        amount.toString(),
        "--amount-micronoid",
        "10000000",
        "--program-id",
        programIdB58,
        "--bob-noid",
        BOB_NOID_TEST,
        "--bob-sender",
        bob.pubkey,
        "--alice-receiver",
        alice.pubkey,
        "--timelock",
        timelock.toString(),
      ],
      { env: bobEnv }
    );

    const aliceSwap = JSON.parse(fs.readFileSync(aliceSwapPath, "utf8"));
    const hashlockHex = String(aliceSwap.public.hashlock || "")
      .replace(/^0x/i, "")
      .toLowerCase();
    assert.match(hashlockHex, /^[0-9a-f]{64}$/);
    lockAddr = Buffer.from(hashlockHex, "hex");
    secretHex = runCmd(
      swapCliBin,
      ["sol", "secret", "--swap", aliceSwapPath, "--passphrase-file", passFile],
      { env: aliceEnv }
    ).trim();
    assert.match(secretHex, /^[0-9a-f]{64}$/);
    assert.strictEqual(
      poseidon2bAddrRaw(Buffer.from(secretHex, "hex")).toString("hex"),
      hashlockHex,
      "swap-cli secret Poseidon2b hashlock parity mismatch"
    );
    secretFilePath = writeSecretFile(path.join(dirA, "alice.secret.hex"), secretHex);

    const tickNow1 = Math.floor(Date.now() / 1000);
    const [noid1a, noid1b] = writeDualNoidFixtures(dirA, "t1", 300_005, tickNow1);
    const tick1 = JSON.parse(
      runCmd(
        swapCliBin,
        [
          "sol",
          "tick",
          "--swap",
          bobSwapPath,
          "--noid-fixture",
          noid1a,
          "--noid-fixture",
          noid1b,
          "--sol-rpc",
          rpc1,
          "--sol-rpc-2",
          rpc2,
          "--sol-genesis-hash",
          genesisHash,
          "--allow-plain-http",
          "--write",
        ],
        { env: bobEnv }
      )
    );
    assert.strictEqual(tick1.next_phase, "noid_funded");

    const [noid2a, noid2b] = writeDualNoidFixtures(dirA, "t2", 300_025, Math.floor(Date.now() / 1000));
    runCmd(
      swapCliBin,
      [
        "sol",
        "tick",
        "--swap",
        bobSwapPath,
        "--noid-fixture",
        noid2a,
        "--noid-fixture",
        noid2b,
        "--sol-rpc",
        rpc1,
        "--sol-rpc-2",
        rpc2,
        "--sol-genesis-hash",
        genesisHash,
        "--allow-plain-http",
        "--write",
      ],
      { env: bobEnv }
    );

    const lockIdPre = computeLockId({
      sender: bob.kp.publicKey32,
      receiver: alice.kp.publicKey32,
      mint: NATIVE_SOL_MINT,
      amount,
      lockAddr,
      timelock,
    });
    const escrowPdaPre = encodePubkey(deriveEscrowPda(programIdBuf, lockIdPre).pubkey);

    runCmd(
      swapCliBin,
      [
        "sol",
        "intent",
        "set",
        "--swap",
        bobSwapPath,
        "--kind",
        "lock_sol",
        "--lock-id",
        lockIdPre.toString("hex"),
        "--escrow-pda",
        escrowPdaPre,
        "--timelock",
        timelock.toString(),
      ],
      { env: bobEnv }
    );
    runCmd(
      swapCliBin,
      [
        "sol",
        "intent",
        "set",
        "--swap",
        aliceSwapPath,
        "--kind",
        "reveal_sol",
        "--lock-id",
        lockIdPre.toString("hex"),
        "--escrow-pda",
        escrowPdaPre,
        "--timelock",
        timelock.toString(),
      ],
      { env: aliceEnv }
    );
  } else {
    const gen = randomNonZeroSecret();
    secretHex = gen.secretHex;
    lockAddr = gen.lockAddr;
    secretFilePath = writeSecretFile(path.join(dirA, "alice.secret.hex"), secretHex);
  }

  const lockId = computeLockId({
    sender: bob.kp.publicKey32,
    receiver: alice.kp.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount,
    lockAddr,
    timelock,
  });
  const lockIdHex = lockId.toString("hex");
  const escrowPdaB58 = encodePubkey(deriveEscrowPda(programIdBuf, lockId).pubkey);

  const lockArgs = [
    "lock",
    ...(bobSwapPath
      ? ["--swap", bobSwapPath]
      : [
          "--program-id",
          programIdB58,
          "--receiver",
          alice.pubkey,
          "--asset",
          "sol",
          "--amount-units",
          amount.toString(),
          "--lock-addr",
          lockAddr.toString("hex"),
          "--timelock",
          timelock.toString(),
          "--allow-no-intent",
        ]),
    "--key",
    bob.path,
    "--cluster",
    "devnet",
    "--genesis-hash",
    genesisHash,
    "--rpc",
    rpc1,
    "--rpc",
    rpc2,
    "--send",
  ];
  const { result: lockRes } = await runLiveCli(lockArgs);
  assert.strictEqual(lockRes.confirmed, true);
  assert.strictEqual(lockRes.lockId, lockIdHex);
  const lockMetrics = await getTxMetrics(rpc1, lockRes.signature, programIdB58);

  if (swapCliBin) {
    await waitFinalizedSlot(rpc1, lockMetrics.slot);
    const [noid3a, noid3b] = writeDualNoidFixtures(dirA, "t3", 300_025, Math.floor(Date.now() / 1000));
    const tickPostLock = JSON.parse(
      runCmd(
        swapCliBin,
        [
          "sol",
          "tick",
          "--swap",
          bobSwapPath,
          "--noid-fixture",
          noid3a,
          "--noid-fixture",
          noid3b,
          "--sol-rpc",
          rpc1,
          "--sol-rpc-2",
          rpc2,
          "--sol-genesis-hash",
          genesisHash,
          "--allow-plain-http",
          "--write",
        ],
        { env: bobEnv }
      )
    );
    const bobAfterLock = JSON.parse(fs.readFileSync(bobSwapPath, "utf8"));
    assert.strictEqual(bobAfterLock.observed_lock_id, lockIdHex);
    swapCliReport.postInitLockPhase = tickPostLock.next_phase;
    swapCliReport.observedLockId = bobAfterLock.observed_lock_id;
  }

  const aliceBalBeforeClaim = await getBalance(rpc1, alice.pubkey, "confirmed");
  const claimArgs = [
    "claim",
    ...(aliceSwapPath
      ? ["--swap", aliceSwapPath]
      : ["--program-id", programIdB58, "--lock-id", lockIdHex, "--allow-no-intent"]),
    "--secret-file",
    secretFilePath,
    "--key",
    alice.path,
    "--cluster",
    "devnet",
    "--genesis-hash",
    genesisHash,
    "--rpc",
    rpc1,
    "--rpc",
    rpc2,
    "--send",
  ];
  const { result: claimRes } = await runLiveCli(claimArgs);
  assert.strictEqual(claimRes.confirmed, true);
  const claimMetrics = await getTxMetrics(rpc1, claimRes.signature, programIdB58);
  const aliceBalAfterClaim = await getBalance(rpc1, alice.pubkey, "confirmed");
  assert.strictEqual(
    aliceBalAfterClaim - aliceBalBeforeClaim + BigInt(claimMetrics.feeLamports),
    amount,
    "Alice Native SOL claim payout mismatch"
  );

  if (swapCliBin) {
    await waitFinalizedSlot(rpc1, claimMetrics.slot);
    const [noid4a, noid4b] = writeDualNoidFixtures(dirA, "t4", 300_026, Math.floor(Date.now() / 1000));
    const tickPostClaim = JSON.parse(
      runCmd(
        swapCliBin,
        [
          "sol",
          "tick",
          "--swap",
          bobSwapPath,
          "--noid-fixture",
          noid4a,
          "--noid-fixture",
          noid4b,
          "--sol-rpc",
          rpc1,
          "--sol-rpc-2",
          rpc2,
          "--sol-genesis-hash",
          genesisHash,
          "--allow-plain-http",
          "--write",
        ],
        { env: bobEnv }
      )
    );
    assert.strictEqual(tickPostClaim.secret_learned, true);
    const bobAfterClaim = JSON.parse(fs.readFileSync(bobSwapPath, "utf8"));
    assert.strictEqual(
      bobAfterClaim.revealed_secret_hex,
      secretHex,
      "swap-cli revealed_secret_hex does not match Alice secret!"
    );

    // Prove and locally self-verify a real Parano1d `HashTimeLockV2` (`noid_gkr`) claim tx using
    // Bob's learned Solana secret (`swap-cli sol claim --dry-run --intent-out ...`).
    const [slotIndex, creationId] = bobAfterClaim.noid_funded_slot || [1, 1];
    const claimFixturePath = path.join(dirA, "claim-rpc-fixture.json");
    const bobIntentPath = path.join(dirA, "bob-noid-claim.hex");
    fs.writeFileSync(
      claimFixturePath,
      JSON.stringify(
        makeNoidClaimRpcFixture({
          activeAuthority: ALICE_NOID_TEST,
          slotIndex,
          creationId,
          amountMicronoid: bobAfterClaim.public.amount_micronoid,
          tip: 300_026,
          nowUnix: Math.floor(Date.now() / 1000),
        })
      )
    );
    const noidClaimOut = JSON.parse(
      runCmd(
        swapCliBin,
        [
          "sol",
          "claim",
          "--swap",
          bobSwapPath,
          "--noid-fixture",
          claimFixturePath,
          "--dry-run",
          "--intent-out",
          bobIntentPath,
        ],
        { env: bobEnv }
      )
    );
    assert.strictEqual(noidClaimOut.role, "bob");
    assert.strictEqual(noidClaimOut.action, "claim_noid");
    assert.strictEqual(noidClaimOut.mode, "dry_run");
    assert.strictEqual(noidClaimOut.submitted, false);
    assert.strictEqual(noidClaimOut.recipient, BOB_NOID_TEST);
    assert.strictEqual(noidClaimOut.self_verified, true);
    assert.ok(Number.isInteger(noidClaimOut.intent_bytes) && noidClaimOut.intent_bytes > 0);
    assert.match(noidClaimOut.tx_hash, /^[0-9a-f]{64}$/);
    const intentHex = fs.readFileSync(bobIntentPath, "utf8").trim();
    assert.match(intentHex, /^[0-9a-f]+$/i, "bob-noid-claim.hex must be lowercase/uppercase hex");
    assert.ok(intentHex.length % 2 === 0, "bob-noid-claim.hex must have even hex length");
    assert.strictEqual(intentHex.length / 2, noidClaimOut.intent_bytes);

    swapCliReport.postClaimPhase = tickPostClaim.next_phase;
    swapCliReport.secretLearned = true;
    swapCliReport.revealedSecretMatchesAlice = true;
    swapCliReport.noidGkrClaimVerified = true;
    swapCliReport.noidClaimTxid = noidClaimOut.tx_hash;
    swapCliReport.noidClaimIntentBytes = noidClaimOut.intent_bytes;

    runCmd(
      swapCliBin,
      [
        "sol",
        "intent",
        "set",
        "--swap",
        bobSwapPath,
        "--kind",
        "close_sol",
        "--lock-id",
        lockIdHex,
        "--escrow-pda",
        escrowPdaB58,
        "--timelock",
        timelock.toString(),
      ],
      { env: bobEnv }
    );
  }

  const bobBalBeforeClose = await getBalance(rpc1, bob.pubkey, "confirmed");
  const closeArgs = [
    "close",
    ...(bobSwapPath
      ? ["--swap", bobSwapPath]
      : ["--program-id", programIdB58, "--lock-id", lockIdHex, "--allow-no-intent"]),
    "--key",
    bob.path,
    "--cluster",
    "devnet",
    "--genesis-hash",
    genesisHash,
    "--rpc",
    rpc1,
    "--rpc",
    rpc2,
    "--send",
  ];
  const { result: closeRes } = await runLiveCli(closeArgs);
  assert.strictEqual(closeRes.confirmed, true);
  const closeMetrics = await getTxMetrics(rpc1, closeRes.signature, programIdB58);
  const bobBalAfterClose = await getBalance(rpc1, bob.pubkey, "confirmed");
  assert.strictEqual(
    bobBalAfterClose - bobBalBeforeClose + BigInt(closeMetrics.feeLamports),
    rentProfile.escrowRent,
    `Bob did not reclaim 100% of Native escrow rent (${rentProfile.escrowRent} lamports)`
  );
  assert.strictEqual(await getAccountRaw(rpc1, escrowPdaB58, "confirmed"), null);

  return {
    lockId: lockIdHex,
    escrowPda: escrowPdaB58,
    swapCli: swapCliReport,
    rentReclaimedLamports: Number(rentProfile.escrowRent),
    txs: {
      initLock: {
        signature: lockMetrics.signature,
        computeUnitsConsumed: lockMetrics.computeUnitsConsumed,
        programComputeUnits: lockMetrics.programComputeUnits,
      },
      claim: {
        signature: claimMetrics.signature,
        computeUnitsConsumed: claimMetrics.computeUnitsConsumed,
        programComputeUnits: claimMetrics.programComputeUnits,
      },
      close: {
        signature: closeMetrics.signature,
        computeUnitsConsumed: closeMetrics.computeUnitsConsumed,
        programComputeUnits: closeMetrics.programComputeUnits,
      },
    },
  };
}

async function runScenarioB({
  tmpDir,
  rpc1,
  rpc2,
  genesisHash,
  programIdB58,
  programIdBuf,
  payer,
  bob,
  alice,
  rentProfile,
}) {
  logStep("Scenario (b): Native SOL pre-funded escrow_pda -> InitLock -> 0x6038 -> 0x6037 -> Refund --and-close");
  const dirB = path.join(tmpDir, "scenario-b");
  fs.mkdirSync(dirB, { recursive: true });

  const amount = 2_000_000n;
  const goodSecret = randomNonZeroSecret();
  let wrongSecret = randomNonZeroSecret();
  while (wrongSecret.lockAddr.equals(goodSecret.lockAddr)) {
    wrongSecret = randomNonZeroSecret();
  }

  const { blockTime: bt } = await getCurrentBlockTime(rpc1, "confirmed");
  const timelock = BigInt((bt || Math.floor(Date.now() / 1000)) + 16);

  const lockId = computeLockId({
    sender: bob.kp.publicKey32,
    receiver: alice.kp.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount,
    lockAddr: goodSecret.lockAddr,
    timelock,
  });
  const lockIdHex = lockId.toString("hex");
  const { pubkey: escrowPdaBuf } = deriveEscrowPda(programIdBuf, lockId);
  const escrowPdaB58 = encodePubkey(escrowPdaBuf);

  // Attempt a sub-zero-byte-rent standalone transfer first; if Agave SVM enforces the live
  // 0-byte rent-exemption floor (`rentProfile.zeroByteRent`) with InsufficientFundsForRent,
  // fall back to a value strictly in `[zeroByteRent, escrowRent)` so `expectedRentTopup =
  // escrowRent - preFundLamports` is strictly positive on both Agave 4.4.2 and >= 4.5.0 (SIMD-0437).
  let preFundLamports =
    100_000n < rentProfile.zeroByteRent
      ? 100_000n
      : rentProfile.zeroByteRent > 1n
        ? rentProfile.zeroByteRent / 2n
        : 1n;
  const preferredFallback = rentProfile.zeroByteRent + 10_000n;
  const maxSafeFallback =
    rentProfile.escrowRent > 10_000n
      ? rentProfile.escrowRent - 10_000n
      : rentProfile.escrowRent - 1n;
  const fallbackPreFund =
    preferredFallback <= maxSafeFallback
      ? preferredFallback
      : maxSafeFallback >= rentProfile.zeroByteRent
        ? maxSafeFallback
        : rentProfile.zeroByteRent;
  assert.ok(
    fallbackPreFund >= rentProfile.zeroByteRent && fallbackPreFund < rentProfile.escrowRent,
    `Invalid fallbackPreFund=${fallbackPreFund} for zeroByteRent=${rentProfile.zeroByteRent}, escrowRent=${rentProfile.escrowRent}`
  );

  let prefund100kRejectedReason = null;
  try {
    await sendRawTx(rpc1, {
      feePayerKp: payer.kp,
      signers: [payer.kp],
      instructions: [
        buildSystemTransferIx({
          from: payer.kp.publicKey32,
          to: escrowPdaBuf,
          lamports: preFundLamports,
        }),
      ],
    });
  } catch (err) {
    prefund100kRejectedReason = err.message;
    preFundLamports = fallbackPreFund;
    await sendRawTx(rpc1, {
      feePayerKp: payer.kp,
      signers: [payer.kp],
      instructions: [
        buildSystemTransferIx({
          from: payer.kp.publicKey32,
          to: escrowPdaBuf,
          lamports: preFundLamports,
        }),
      ],
    });
  }
  assert.strictEqual(await getBalance(rpc1, escrowPdaB58, "confirmed"), preFundLamports);

  const bobPreLock = await getBalance(rpc1, bob.pubkey, "confirmed");
  const { result: lockRes } = await runLiveCli([
    "lock",
    "--program-id",
    programIdB58,
    "--receiver",
    alice.pubkey,
    "--asset",
    "sol",
    "--amount-units",
    amount.toString(),
    "--lock-addr",
    goodSecret.lockAddrHex,
    "--timelock",
    timelock.toString(),
    "--min-lock-secs",
    "5",
    "--key",
    bob.path,
    "--cluster",
    "devnet",
    "--genesis-hash",
    genesisHash,
    "--rpc",
    rpc1,
    "--rpc",
    rpc2,
    "--commitment",
    "confirmed",
    "--allow-no-intent",
    "--send",
  ]);
  assert.strictEqual(lockRes.confirmed, true);
  const lockMetrics = await getTxMetrics(rpc1, lockRes.signature, programIdB58);
  const bobPostLock = await getBalance(rpc1, bob.pubkey, "confirmed");

  const expectedRentTopup = rentProfile.escrowRent - preFundLamports;
  assert.ok(expectedRentTopup > 0n, `expected positive rent top-up, got ${expectedRentTopup}`);
  assert.strictEqual(
    bobPreLock - bobPostLock - BigInt(lockMetrics.feeLamports),
    amount + expectedRentTopup,
    "Bob pre-funded InitLock transfer should equal principal + (rent - preFund)"
  );

  // Default 200k CU budget (without SetComputeUnitLimit) must fail at Solana VM compute-budget
  // exhaustion (ComputationalBudgetExceeded / ProgramFailedToComplete), leaving LockAccount Open
  // and zero lamports moved even without `sol_remaining_compute_units` syscall enabled.
  const escrowLamportsBeforeLowCu = await getBalance(rpc1, escrowPdaB58, "confirmed");
  const aliceLamportsBeforeLowCu = await getBalance(rpc1, alice.pubkey, "confirmed");
  const lowCuErr = await expectPreflightComputeBudgetFailure(
    rpc1,
    {
      feePayerKp: alice.kp,
      signers: [alice.kp],
      instructions: [
        buildClaimIx({
          programId: programIdBuf,
          lockId,
          secret: goodSecret.secret,
          receiver: alice.kp.publicKey32,
          mint: NATIVE_SOL_MINT,
          receiverWritable: true,
        }),
      ],
    },
    "Native Claim with default 200k CU limit"
  );
  const escrowAcctAfterLowCu = await getAccountRaw(rpc1, escrowPdaB58, "confirmed");
  assert.ok(escrowAcctAfterLowCu, "escrow_pda must still exist after failed 200k CU Claim");
  assert.strictEqual(
    BigInt(escrowAcctAfterLowCu.lamports),
    escrowLamportsBeforeLowCu,
    "escrow_pda lamports must be unchanged after failed 200k CU Claim"
  );
  assert.strictEqual(
    decodeLockAccount(Buffer.from(escrowAcctAfterLowCu.data[0], "base64")).status,
    LockStatus.Open,
    "LockAccount must remain Open after failed 200k CU Claim"
  );
  assert.strictEqual(
    await getBalance(rpc1, alice.pubkey, "confirmed"),
    aliceLamportsBeforeLowCu,
    "Alice SOL balance must be unchanged after failed 200k CU Claim"
  );

  // Wrong secret with full Claim CU budget must fail on-chain with HtlcError::InvalidSecret (0x6038).
  const wrongSecretErr = await expectPreflightCustomError(
    rpc1,
    {
      feePayerKp: alice.kp,
      signers: [alice.kp],
      instructions: [
        buildSetComputeUnitLimitIx(RECOMMENDED_CLAIM_COMPUTE_UNITS),
        buildClaimIx({
          programId: programIdBuf,
          lockId,
          secret: wrongSecret.secret,
          receiver: alice.kp.publicKey32,
          mint: NATIVE_SOL_MINT,
          receiverWritable: true,
        }),
      ],
    },
    ERROR_INVALID_SECRET,
    "Native Claim with wrong secret"
  );

  // Premature Refund before timelock must fail on-chain with HtlcError::TimelockNotReached (0x6037).
  const { blockTime: btBeforeRefund } = await getCurrentBlockTime(rpc1, "confirmed");
  assert.ok(BigInt(btBeforeRefund) < timelock, "Timelock expired before premature Refund negative test");
  const prematureRefundErr = await expectPreflightCustomError(
    rpc1,
    {
      feePayerKp: bob.kp,
      signers: [bob.kp],
      instructions: [
        buildRefundIx({
          programId: programIdBuf,
          lockId,
          sender: bob.kp.publicKey32,
          mint: NATIVE_SOL_MINT,
        }),
      ],
    },
    ERROR_TIMELOCK_NOT_REACHED,
    "Native premature Refund before timelock"
  );

  // Wait until validator blockTime >= timelock, then execute Refund --and-close.
  await waitBlockTimeAtLeast(rpc1, Number(timelock));

  const bobPreRefund = await getBalance(rpc1, bob.pubkey, "confirmed");
  const { result: refundRes } = await runLiveCli([
    "refund",
    "--program-id",
    programIdB58,
    "--lock-id",
    lockIdHex,
    "--key",
    bob.path,
    "--cluster",
    "devnet",
    "--genesis-hash",
    genesisHash,
    "--rpc",
    rpc1,
    "--rpc",
    rpc2,
    "--commitment",
    "confirmed",
    "--and-close",
    "--allow-no-intent",
    "--send",
  ]);
  assert.strictEqual(refundRes.confirmed, true);
  assert.strictEqual(refundRes.andClose, true);
  const refundMetrics = await getTxMetrics(rpc1, refundRes.signature, programIdB58);
  const bobPostRefund = await getBalance(rpc1, bob.pubkey, "confirmed");

  assert.strictEqual(
    bobPostRefund - bobPreRefund + BigInt(refundMetrics.feeLamports),
    amount + preFundLamports + expectedRentTopup,
    "Refund --and-close did not reclaim principal + pre-funded lamports + rent top-up"
  );
  assert.strictEqual(await getAccountRaw(rpc1, escrowPdaB58, "confirmed"), null);

  return {
    lockId: lockIdHex,
    escrowPda: escrowPdaB58,
    preFundLamports: Number(preFundLamports),
    prefund100kRejectedReason,
    lowCuVmComputeBudgetError: lowCuErr.err,
    wrongSecretError: wrongSecretErr.codeHex,
    prematureRefundError: prematureRefundErr.codeHex,
    reclaimedTotalLamports: Number(amount + rentProfile.escrowRent),
    txs: {
      initLock: {
        signature: lockMetrics.signature,
        computeUnitsConsumed: lockMetrics.computeUnitsConsumed,
        programComputeUnits: lockMetrics.programComputeUnits,
      },
      refundAndClose: {
        signature: refundMetrics.signature,
        computeUnitsConsumed: refundMetrics.computeUnitsConsumed,
        programComputeUnits: refundMetrics.programComputeUnits,
        refundCu: refundMetrics.programComputeUnits[0] ?? null,
        closeCu: refundMetrics.programComputeUnits[1] ?? null,
      },
    },
  };
}

async function runScenarioC({
  tmpDir,
  rpc1,
  rpc2,
  genesisHash,
  programIdB58,
  programIdBuf,
  payer,
  bob,
  alice,
  bobUsdcAtaB58,
  bobUsdcAtaBuf,
  rentProfile,
}) {
  logStep("Scenario (c): SPL USDC InitLock -> 1u dust -> auto-ATA readonly Claim -> Close");
  const dirC = path.join(tmpDir, "scenario-c");
  fs.mkdirSync(dirC, { recursive: true });

  const amount = 5_000_000n;
  const gen = randomNonZeroSecret();
  const secretFilePath = writeSecretFile(path.join(dirC, "alice.secret.hex"), gen.secretHex);
  const { blockTime: bt } = await getCurrentBlockTime(rpc1, "confirmed");
  const timelock = BigInt((bt || Math.floor(Date.now() / 1000)) + 650);

  const lockId = computeLockId({
    sender: bob.kp.publicKey32,
    receiver: alice.kp.publicKey32,
    mint: DEVNET_USDC_MINT,
    amount,
    lockAddr: gen.lockAddr,
    timelock,
  });
  const lockIdHex = lockId.toString("hex");
  const { pubkey: escrowPdaBuf } = deriveEscrowPda(programIdBuf, lockId);
  const escrowPdaB58 = encodePubkey(escrowPdaBuf);
  const { pubkey: vaultPdaBuf } = deriveVaultPda(programIdBuf, lockId);
  const vaultPdaB58 = encodePubkey(vaultPdaBuf);

  const aliceAtaBuf = findAssociatedTokenAddressSync(alice.kp.publicKey32, DEVNET_USDC_MINT).pubkey;
  const aliceAtaB58 = encodePubkey(aliceAtaBuf);
  assert.strictEqual(
    await getAccountRaw(rpc1, aliceAtaB58, "confirmed"),
    null,
    "Alice USDC ATA must initially be absent to exercise Claim auto-ATA creation"
  );

  const bobPreLockSpl = (await getSplTokenAccount(rpc1, bobUsdcAtaB58, "confirmed")).amount;
  const { result: lockRes } = await runLiveCli([
    "lock",
    "--program-id",
    programIdB58,
    "--receiver",
    alice.pubkey,
    "--asset",
    "usdc",
    "--amount-units",
    amount.toString(),
    "--lock-addr",
    gen.lockAddrHex,
    "--timelock",
    timelock.toString(),
    "--key",
    bob.path,
    "--cluster",
    "devnet",
    "--genesis-hash",
    genesisHash,
    "--rpc",
    rpc1,
    "--rpc",
    rpc2,
    "--commitment",
    "confirmed",
    "--allow-no-intent",
    "--send",
  ]);
  assert.strictEqual(lockRes.confirmed, true);
  const lockMetrics = await getTxMetrics(rpc1, lockRes.signature, programIdB58);

  // Donate 1 micro-USDC dust directly to vault_pda.
  await sendRawTx(rpc1, {
    feePayerKp: bob.kp,
    signers: [bob.kp],
    instructions: [
      buildSplTransferIx({
        source: bobUsdcAtaBuf,
        destination: vaultPdaBuf,
        owner: bob.kp.publicKey32,
        amount: 1n,
      }),
    ],
  });
  const vaultPreClaim = await getSplTokenAccount(rpc1, vaultPdaB58, "confirmed");
  assert.strictEqual(vaultPreClaim.amount, amount + 1n);

  // Alice Claim with separate `--fee-payer-key` so Alice's ATA is auto-created AND `receiver` stays a readonly signer!
  const aliceSolBefore = await getBalance(rpc1, alice.pubkey, "confirmed");
  const { result: claimRes } = await runLiveCli([
    "claim",
    "--program-id",
    programIdB58,
    "--lock-id",
    lockIdHex,
    "--secret-file",
    secretFilePath,
    "--key",
    alice.path,
    "--fee-payer-key",
    payer.path,
    "--cluster",
    "devnet",
    "--genesis-hash",
    genesisHash,
    "--rpc",
    rpc1,
    "--rpc",
    rpc2,
    "--commitment",
    "confirmed",
    "--allow-no-intent",
    "--send",
  ]);
  assert.strictEqual(claimRes.confirmed, true);
  assert.strictEqual(claimRes.autoCreateAta, true);

  const claimMetrics = await getTxMetrics(rpc1, claimRes.signature, programIdB58);
  const msg = claimMetrics.tx.transaction.message;
  const numSigners = msg.header.numRequiredSignatures;
  const numReadonlySigners = msg.header.numReadonlySignedAccounts;
  const aliceIdx = msg.accountKeys.indexOf(alice.pubkey);
  assert.ok(
    aliceIdx >= numSigners - numReadonlySigners && aliceIdx < numSigners,
    `Expected Alice ${alice.pubkey} to be a readonly signer (idx=${aliceIdx}, numSigners=${numSigners}, readonly=${numReadonlySigners})`
  );
  assert.strictEqual(
    await getBalance(rpc1, alice.pubkey, "confirmed"),
    aliceSolBefore,
    "Readonly receiver Alice SOL balance must not change"
  );

  const aliceTaAfter = await getSplTokenAccount(rpc1, aliceAtaB58, "confirmed");
  assert.ok(aliceTaAfter, "Alice USDC ATA should exist after auto-ATA Claim");
  assert.strictEqual(aliceTaAfter.amount, amount + 1n, "Alice must receive principal + 1 dust");
  assert.strictEqual(await getAccountRaw(rpc1, vaultPdaB58, "confirmed"), null);
  assert.strictEqual(await getBalance(rpc1, escrowPdaB58, "confirmed"), rentProfile.splTotalRent);

  const bobSolBeforeClose = await getBalance(rpc1, bob.pubkey, "confirmed");
  const { result: closeRes } = await runLiveCli([
    "close",
    "--program-id",
    programIdB58,
    "--lock-id",
    lockIdHex,
    "--key",
    bob.path,
    "--cluster",
    "devnet",
    "--genesis-hash",
    genesisHash,
    "--rpc",
    rpc1,
    "--rpc",
    rpc2,
    "--commitment",
    "confirmed",
    "--allow-no-intent",
    "--send",
  ]);
  assert.strictEqual(closeRes.confirmed, true);
  const closeMetrics = await getTxMetrics(rpc1, closeRes.signature, programIdB58);
  const bobSolAfterClose = await getBalance(rpc1, bob.pubkey, "confirmed");
  assert.strictEqual(
    bobSolAfterClose - bobSolBeforeClose + BigInt(closeMetrics.feeLamports),
    rentProfile.splTotalRent,
    `Bob SPL Close must reclaim all ${rentProfile.splTotalRent} lamports (escrow + vault rent)`
  );
  assert.strictEqual(await getAccountRaw(rpc1, escrowPdaB58, "confirmed"), null);

  const bobPostSpl = (await getSplTokenAccount(rpc1, bobUsdcAtaB58, "confirmed")).amount;
  assert.strictEqual(bobPreLockSpl - bobPostSpl, amount + 1n);

  return {
    lockId: lockIdHex,
    escrowPda: escrowPdaB58,
    vaultPda: vaultPdaB58,
    aliceAta: aliceAtaB58,
    aliceReceivedMicroUsdc: Number(aliceTaAfter.amount),
    receiverReadonlySignerVerified: true,
    autoCreateAtaVerified: true,
    escrowPlusVaultRentReclaimedLamports: Number(rentProfile.splTotalRent),
    txs: {
      initLock: {
        signature: lockMetrics.signature,
        computeUnitsConsumed: lockMetrics.computeUnitsConsumed,
        programComputeUnits: lockMetrics.programComputeUnits,
      },
      claim: {
        signature: claimMetrics.signature,
        computeUnitsConsumed: claimMetrics.computeUnitsConsumed,
        programComputeUnits: claimMetrics.programComputeUnits,
      },
      close: {
        signature: closeMetrics.signature,
        computeUnitsConsumed: closeMetrics.computeUnitsConsumed,
        programComputeUnits: closeMetrics.programComputeUnits,
      },
    },
  };
}

async function runScenarioD({
  rpc1,
  rpc2,
  genesisHash,
  programIdB58,
  programIdBuf,
  bob,
  alice,
  bobUsdcAtaB58,
}) {
  logStep("Scenario (d): SPL USDC InitLock -> wait past timelock -> Refund --and-close");
  const amount = 3_000_000n;
  const gen = randomNonZeroSecret();
  const { blockTime: bt } = await getCurrentBlockTime(rpc1, "confirmed");
  const timelock = BigInt((bt || Math.floor(Date.now() / 1000)) + 15);

  const lockId = computeLockId({
    sender: bob.kp.publicKey32,
    receiver: alice.kp.publicKey32,
    mint: DEVNET_USDC_MINT,
    amount,
    lockAddr: gen.lockAddr,
    timelock,
  });
  const lockIdHex = lockId.toString("hex");
  const escrowPdaB58 = encodePubkey(deriveEscrowPda(programIdBuf, lockId).pubkey);
  const vaultPdaB58 = encodePubkey(deriveVaultPda(programIdBuf, lockId).pubkey);

  const bobSplBefore = (await getSplTokenAccount(rpc1, bobUsdcAtaB58, "confirmed")).amount;
  const bobSolBeforeLock = await getBalance(rpc1, bob.pubkey, "confirmed");
  const { result: lockRes } = await runLiveCli([
    "lock",
    "--program-id",
    programIdB58,
    "--receiver",
    alice.pubkey,
    "--asset",
    "usdc",
    "--amount-units",
    amount.toString(),
    "--lock-addr",
    gen.lockAddrHex,
    "--timelock",
    timelock.toString(),
    "--min-lock-secs",
    "5",
    "--key",
    bob.path,
    "--cluster",
    "devnet",
    "--genesis-hash",
    genesisHash,
    "--rpc",
    rpc1,
    "--rpc",
    rpc2,
    "--commitment",
    "confirmed",
    "--allow-no-intent",
    "--send",
  ]);
  assert.strictEqual(lockRes.confirmed, true);
  const lockMetrics = await getTxMetrics(rpc1, lockRes.signature, programIdB58);

  await waitBlockTimeAtLeast(rpc1, Number(timelock));

  const { result: refundRes } = await runLiveCli([
    "refund",
    "--program-id",
    programIdB58,
    "--lock-id",
    lockIdHex,
    "--key",
    bob.path,
    "--cluster",
    "devnet",
    "--genesis-hash",
    genesisHash,
    "--rpc",
    rpc1,
    "--rpc",
    rpc2,
    "--commitment",
    "confirmed",
    "--and-close",
    "--allow-no-intent",
    "--send",
  ]);
  assert.strictEqual(refundRes.confirmed, true);
  assert.strictEqual(refundRes.andClose, true);
  const refundMetrics = await getTxMetrics(rpc1, refundRes.signature, programIdB58);

  const bobSplAfter = (await getSplTokenAccount(rpc1, bobUsdcAtaB58, "confirmed")).amount;
  assert.strictEqual(bobSplAfter, bobSplBefore, "Bob USDC balance should return 100% after SPL Refund");
  const bobSolAfter = await getBalance(rpc1, bob.pubkey, "confirmed");
  assert.strictEqual(
    bobSolBeforeLock - bobSolAfter,
    BigInt(lockMetrics.feeLamports + refundMetrics.feeLamports),
    "Bob net SOL delta after SPL InitLock + Refund --and-close must equal tx fees only"
  );
  assert.strictEqual(await getAccountRaw(rpc1, escrowPdaB58, "confirmed"), null);
  assert.strictEqual(await getAccountRaw(rpc1, vaultPdaB58, "confirmed"), null);

  return {
    lockId: lockIdHex,
    escrowPda: escrowPdaB58,
    vaultPda: vaultPdaB58,
    txs: {
      initLock: {
        signature: lockMetrics.signature,
        computeUnitsConsumed: lockMetrics.computeUnitsConsumed,
        programComputeUnits: lockMetrics.programComputeUnits,
      },
      refundAndClose: {
        signature: refundMetrics.signature,
        computeUnitsConsumed: refundMetrics.computeUnitsConsumed,
        programComputeUnits: refundMetrics.programComputeUnits,
        refundCu: refundMetrics.programComputeUnits[0] ?? null,
        closeCu: refundMetrics.programComputeUnits[1] ?? null,
      },
    },
  };
}

async function runScenarioE({
  solanaBin,
  cliCfgPath,
  cliEnv,
  rpc1,
  rpc2,
  genesisHash,
  programIdB58,
  activeSoPath,
  payer,
}) {
  logStep("Scenario (e): Finalize upgrade authority -> check-program immutable: true -> pin-program ELF verification");
  runCmd(
    solanaBin,
    [
      "program",
      "set-upgrade-authority",
      programIdB58,
      "--final",
      "--keypair",
      payer.path,
      "--upgrade-authority",
      payer.path,
      "--url",
      rpc1,
      "-C",
      cliCfgPath,
    ],
    { env: cliEnv }
  );
  const confirmedSlot = await getSlot(rpc1, "confirmed");
  await waitFinalizedSlot(rpc1, confirmedSlot);

  const { result: checkRes } = await runLiveCli([
    "check-program",
    "--cluster",
    "devnet",
    "--genesis-hash",
    genesisHash,
    "--rpc",
    rpc1,
    "--rpc",
    rpc2,
    "--program-id",
    programIdB58,
  ]);
  assert.strictEqual(checkRes.immutable, true, "check-program must report immutable: true");
  assert.strictEqual(checkRes.upgradeAuthority, null);
  assert.strictEqual(checkRes.commitment, "finalized");

  const pinRes = await runPinProgram(
    [
      "--program-id",
      programIdB58,
      "--so",
      activeSoPath,
      "--cluster",
      "devnet",
      "--genesis-hash",
      genesisHash,
      "--rpc",
      rpc1,
      "--rpc",
      rpc2,
    ],
    { stdout: { write: () => {} } }
  );
  assert.strictEqual(pinRes.ok, true, "pin-program must pass on finalized program");
  assert.strictEqual(pinRes.commitment, "finalized", "pin-program must report finalized commitment");
  assert.strictEqual(pinRes.immutable, true, "pin-program must report immutable: true");
  assert.strictEqual(pinRes.upgradeAuthority, null, "pin-program must report null upgradeAuthority");
  assert.strictEqual(pinRes.elfVerified, true, "pin-program must report elfVerified: true");
  assert.strictEqual(pinRes.pinSnippets, null, "pin-program must omit mainnet pinSnippets on devnet");
  const expectedLocalSha256 = crypto
    .createHash("sha256")
    .update(fs.readFileSync(activeSoPath))
    .digest("hex");
  assert.strictEqual(pinRes.elfSha256, expectedLocalSha256, "pin-program ELF SHA-256 mismatch");

  return {
    ...checkRes,
    elfSha256: pinRes.elfSha256,
    elfVerified: pinRes.elfVerified,
    localSoBytes: pinRes.localSoBytes,
    onChainElfSlotBytes: pinRes.onChainElfSlotBytes,
    trailingZeroPaddingBytes: pinRes.trailingZeroPaddingBytes,
  };
}

async function main() {
  const opts = parseE2eArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      [
        "Usage: node scripts/validator-e2e.js [options]",
        "  --program-so PATH     Path to primary sBPF .so (default: sol/program/target/deploy-devnet/sol_htlc_program.so)",
        "  --v0-so PATH          Path to v0 fallback/check sBPF .so (default: sol/program/target/deploy-devnet-v0/sol_htlc_program.so)",
        "  --swap-cli PATH       Path to swap-cli binary (auto-detects swap-cli/target/debug/swap-cli if built)",
        "  --solana-bin-dir DIR  Directory with solana-test-validator, solana, spl-token, solana-keygen",
        "  --keep-temp           Preserve temp ledger/keypairs directory on exit",
      ].join("\n") + "\n"
    );
    return;
  }

  const validatorBin = resolveTool("solana-test-validator", opts.solanaBinDir);
  const solanaBin = resolveTool("solana", opts.solanaBinDir);
  const splTokenBin = resolveTool("spl-token", opts.solanaBinDir);
  const keygenBin = resolveTool("solana-keygen", opts.solanaBinDir);

  if (!fs.existsSync(opts.programSo) && !fs.existsSync(opts.v0So)) {
    throw new Error(`Missing compiled program .so: ${opts.programSo} and ${opts.v0So}`);
  }
  if (opts.swapCliExplicit && !fs.existsSync(opts.swapCli)) {
    throw new Error(`--swap-cli binary not found: ${opts.swapCli}`);
  }

  const tmpDir = fs.mkdtempSync("/tmp/no1d-sol-val-e2e.");
  const validatorHome = path.join(tmpDir, "home");
  fs.mkdirSync(validatorHome, { recursive: true });
  const cliCfgPath = path.join(tmpDir, "solana-cli.yml");

  const cliEnv = {
    HOME: validatorHome,
    PATH: [opts.solanaBinDir, process.env.PATH].filter(Boolean).join(path.delimiter),
  };

  let validatorProc = null;
  let rpcProxyProc = null;
  const validatorState = { exited: false, exitCode: null, exitSignal: null, logs: [] };

  try {
    const payer = generateKeypairFile(keygenBin, path.join(tmpDir, "payer.json"), cliEnv);
    const bob = generateKeypairFile(keygenBin, path.join(tmpDir, "bob.json"), cliEnv);
    const alice = generateKeypairFile(keygenBin, path.join(tmpDir, "alice.json"), cliEnv);
    const mintAuth = generateKeypairFile(keygenBin, path.join(tmpDir, "mint-auth.json"), cliEnv);
    const progV3 = generateKeypairFile(keygenBin, path.join(tmpDir, "program-v3.json"), cliEnv);
    const progV0 = generateKeypairFile(keygenBin, path.join(tmpDir, "program-v0.json"), cliEnv);

    // Build exact 82-byte Devnet USDC genesis SPL Token v1 Mint account.
    const mintData = encodeSplMint({
      mintAuthority: mintAuth.kp.publicKey32,
      supply: 0n,
      decimals: 6,
      isInitialized: true,
      freezeAuthority: null,
    });
    assert.strictEqual(mintData.length, SPL_MINT_SIZE);
    const mintJsonPath = path.join(tmpDir, "usdc-mint.json");
    fs.writeFileSync(
      mintJsonPath,
      JSON.stringify({
        pubkey: DEVNET_USDC_MINT_B58,
        account: {
          lamports: GENESIS_SPL_MINT_LAMPORTS,
          data: [mintData.toString("base64"), "base64"],
          owner: SPL_TOKEN_PROGRAM_ID_B58,
          executable: false,
          rentEpoch: 0,
        },
      })
    );

    const ports = await allocateValidatorPorts();
    const rpc1 = `http://127.0.0.1:${ports.rpcPort}`;
    // Run rpc2 reverse proxy in a child process so synchronous execFileSync calls never block it.
    const proxyScript = `
      const http = require("node:http");
      const target = new URL(process.argv[1]);
      const server = http.createServer((req, res) => {
        const proxyReq = http.request({
          hostname: target.hostname,
          port: target.port,
          path: req.url,
          method: req.method,
          headers: { ...req.headers, host: target.host },
        }, (proxyRes) => {
          res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
          proxyRes.pipe(res);
        });
        proxyReq.on("error", (err) => {
          if (!res.headersSent) res.writeHead(502);
          res.end(err.message);
        });
        req.pipe(proxyReq);
      });
      server.listen(0, "127.0.0.1", () => {
        process.stdout.write("RPC_PROXY_URL=http://127.0.0.1:" + server.address().port + "\\n");
      });
    `;
    const rpc2 = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["-e", proxyScript, rpc1], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      rpcProxyProc = child;
      let buf = "";
      let errBuf = "";
      const onData = (chunk) => {
        buf += chunk.toString("utf8");
        const m = buf.match(/RPC_PROXY_URL=(http:\/\/127\.0\.0\.1:\d+)/);
        if (m) {
          cleanup();
          resolve(m[1]);
        }
      };
      const onErr = (chunk) => {
        errBuf += chunk.toString("utf8");
      };
      const onExit = (code) => {
        cleanup();
        reject(new Error(`RPC proxy exited early (${code}): ${errBuf}`));
      };
      const cleanup = () => {
        child.stdout.off("data", onData);
        child.stderr.off("data", onErr);
        child.off("exit", onExit);
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onErr);
      child.once("exit", onExit);
    });
    runCmd(
      solanaBin,
      [
        "config",
        "set",
        "--config",
        cliCfgPath,
        "--url",
        rpc1,
        "--keypair",
        payer.path,
        "--commitment",
        "confirmed",
      ],
      { env: cliEnv }
    );
    const ledgerDir = path.join(tmpDir, "ledger");

    logStep(
      `Starting solana-test-validator (rpc=${ports.rpcPort}, faucet=${ports.faucetPort}, gossip=${ports.gossipPort})`
    );
    validatorProc = spawn(
      validatorBin,
      [
        "--reset",
        "--ledger",
        ledgerDir,
        "--rpc-port",
        String(ports.rpcPort),
        "--faucet-port",
        String(ports.faucetPort),
        "--gossip-port",
        String(ports.gossipPort),
        "--dynamic-port-range",
        `${ports.dynMin}-${ports.dynMax}`,
        "--account",
        DEVNET_USDC_MINT_B58,
        mintJsonPath,
        "--deactivate-feature",
        "5TuppMutoyzhUSfuYdhgzD47F92GL1g89KpCZQKqedxP",
        "--quiet",
      ],
      { env: cliEnv, stdio: ["ignore", "pipe", "pipe"] }
    );
    validatorProc.stdout.on("data", (d) => validatorState.logs.push(d.toString()));
    validatorProc.stderr.on("data", (d) => validatorState.logs.push(d.toString()));
    validatorProc.once("exit", (code, signal) => {
      validatorState.exited = true;
      validatorState.exitCode = code;
      validatorState.exitSignal = signal;
    });

    await waitForValidator(rpc1, validatorState);
    const genesisHash = await rpcCall(rpc1, "getGenesisHash", []);
    const rentProfile = await getClusterRentProfile(rpc1, "confirmed");
    assert.ok(
      BigInt(GENESIS_SPL_MINT_LAMPORTS) >= rentProfile.mintRent,
      `Genesis USDC mint lamports (${GENESIS_SPL_MINT_LAMPORTS}) below live cluster 82B rent (${rentProfile.mintRent})`
    );
    logStep(
      `Validator ready, genesisHash=${genesisHash}, rent(0B=${rentProfile.zeroByteRent}, 82B=${rentProfile.mintRent}, 165B=${rentProfile.ataRent}, 228B=${rentProfile.escrowRent})`
    );

    // Airdrop SOL to Payer, Bob, Alice, MintAuthority.
    const airdrops = [
      [payer, "15", 15_000_000_000n],
      [bob, "5", 5_000_000_000n],
      [alice, "5", 5_000_000_000n],
      [mintAuth, "1", 1_000_000_000n],
    ];
    for (const [acct, solStr, minLamports] of airdrops) {
      runCmd(
        solanaBin,
        ["airdrop", solStr, acct.pubkey, "--url", rpc1, "-C", cliCfgPath],
        { env: cliEnv }
      );
      await waitBalanceAtLeast(rpc1, acct.pubkey, minLamports);
    }

    // Deploy primary (v3) and secondary (v0) ELFs; fall back to v0 as active if validator rejects v3.
    const deployStatus = {
      v3: { path: opts.programSo, programId: progV3.pubkey, ok: false, error: null },
      v0: { path: opts.v0So, programId: progV0.pubkey, ok: false, error: null },
      activeArch: null,
      activeProgramId: null,
    };

    if (fs.existsSync(opts.programSo)) {
      try {
        runCmd(
          solanaBin,
          [
            "program",
            "deploy",
            opts.programSo,
            "--program-id",
            progV3.path,
            "--keypair",
            payer.path,
            "--upgrade-authority",
            payer.path,
            "--url",
            rpc1,
            "-C",
            cliCfgPath,
          ],
          { env: cliEnv, timeoutMs: 120_000 }
        );
        deployStatus.v3.ok = true;
      } catch (err) {
        deployStatus.v3.error = err.message;
      }
    } else {
      deployStatus.v3.error = "v3 .so file not present";
    }

    if (fs.existsSync(opts.v0So)) {
      try {
        runCmd(
          solanaBin,
          [
            "program",
            "deploy",
            opts.v0So,
            "--program-id",
            progV0.path,
            "--keypair",
            payer.path,
            "--upgrade-authority",
            payer.path,
            "--url",
            rpc1,
            "-C",
            cliCfgPath,
          ],
          { env: cliEnv, timeoutMs: 120_000 }
        );
        deployStatus.v0.ok = true;
      } catch (err) {
        deployStatus.v0.error = err.message;
      }
    } else {
      deployStatus.v0.error = "v0 .so file not present";
    }

    let activeProg = null;
    let activeSoPath = null;
    if (deployStatus.v3.ok) {
      deployStatus.activeArch = "v3";
      activeProg = progV3;
      activeSoPath = opts.programSo;
    } else if (deployStatus.v0.ok) {
      deployStatus.activeArch = "v0 (fallback; v3 deploy failed)";
      activeProg = progV0;
      activeSoPath = opts.v0So;
    } else {
      throw new Error(
        `Neither v3 (${deployStatus.v3.error}) nor v0 (${deployStatus.v0.error}) could deploy`
      );
    }
    deployStatus.activeProgramId = activeProg.pubkey;
    logStep(`Deployed active program (${deployStatus.activeArch}): ${activeProg.pubkey}`);
    const deployConfirmedSlot = await getSlot(rpc1, "confirmed");
    await waitFinalizedSlot(rpc1, deployConfirmedSlot);
    assert.ok(
      await getAccountRaw(rpc1, activeProg.pubkey, "finalized"),
      `Program ${activeProg.pubkey} not visible at finalized commitment`
    );

    // Create Bob's Devnet USDC ATA and mint 20 USDC (20,000,000 base units); leave Alice's ATA absent
    // until scenario (c) so Claim exercises live auto-ATA creation with readonly receiver signer.
    const bobUsdcAtaBuf = findAssociatedTokenAddressSync(bob.kp.publicKey32, DEVNET_USDC_MINT).pubkey;
    const bobUsdcAtaB58 = encodePubkey(bobUsdcAtaBuf);
    runCmd(
      splTokenBin,
      [
        "create-account",
        DEVNET_USDC_MINT_B58,
        "--owner",
        bob.pubkey,
        "--fee-payer",
        payer.path,
        "--url",
        rpc1,
        "-C",
        cliCfgPath,
      ],
      { env: cliEnv }
    );
    runCmd(
      splTokenBin,
      [
        "mint",
        DEVNET_USDC_MINT_B58,
        "20",
        bobUsdcAtaB58,
        "--mint-authority",
        mintAuth.path,
        "--fee-payer",
        payer.path,
        "--url",
        rpc1,
        "-C",
        cliCfgPath,
      ],
      { env: cliEnv }
    );
    const bobSplAfterMint = await getSplTokenAccount(rpc1, bobUsdcAtaB58, "confirmed");
    assert.strictEqual(bobSplAfterMint.amount, 20_000_000n);

    const scenarioA = await runScenarioA({
      tmpDir,
      rpc1,
      rpc2,
      genesisHash,
      programIdB58: activeProg.pubkey,
      programIdBuf: activeProg.kp.publicKey32,
      bob,
      alice,
      swapCliBin: opts.swapCli,
      cliEnv,
      rentProfile,
    });
    const scenarioB = await runScenarioB({
      tmpDir,
      rpc1,
      rpc2,
      genesisHash,
      programIdB58: activeProg.pubkey,
      programIdBuf: activeProg.kp.publicKey32,
      payer,
      bob,
      alice,
      rentProfile,
    });
    const scenarioC = await runScenarioC({
      tmpDir,
      rpc1,
      rpc2,
      genesisHash,
      programIdB58: activeProg.pubkey,
      programIdBuf: activeProg.kp.publicKey32,
      payer,
      bob,
      alice,
      bobUsdcAtaB58,
      bobUsdcAtaBuf,
      rentProfile,
    });
    const scenarioD = await runScenarioD({
      rpc1,
      rpc2,
      genesisHash,
      programIdB58: activeProg.pubkey,
      programIdBuf: activeProg.kp.publicKey32,
      bob,
      alice,
      bobUsdcAtaB58,
    });
    const scenarioE = await runScenarioE({
      solanaBin,
      cliCfgPath,
      cliEnv,
      rpc1,
      rpc2,
      genesisHash,
      programIdB58: activeProg.pubkey,
      activeSoPath,
      payer,
    });

    const summary = {
      ok: true,
      cluster: "solana-test-validator",
      genesisHash,
      endpoints: [rpc1, rpc2],
      rentProfile: {
        zeroByteRent: Number(rentProfile.zeroByteRent),
        mintRent: Number(rentProfile.mintRent),
        ataRent: Number(rentProfile.ataRent),
        escrowRent: Number(rentProfile.escrowRent),
        splTotalRent: Number(rentProfile.splTotalRent),
      },
      deploy: deployStatus,
      computeUnits: {
        native: {
          initLock: scenarioA.txs.initLock.computeUnitsConsumed,
          initLockProgramCu: scenarioA.txs.initLock.programComputeUnits[0] ?? null,
          initLockPrefunded: scenarioB.txs.initLock.computeUnitsConsumed,
          initLockPrefundedProgramCu: scenarioB.txs.initLock.programComputeUnits[0] ?? null,
          claim: scenarioA.txs.claim.computeUnitsConsumed,
          claimProgramCu: scenarioA.txs.claim.programComputeUnits[0] ?? null,
          refundAndCloseTx: scenarioB.txs.refundAndClose.computeUnitsConsumed,
          refund: scenarioB.txs.refundAndClose.refundCu,
          closeAfterRefund: scenarioB.txs.refundAndClose.closeCu,
          close: scenarioA.txs.close.computeUnitsConsumed,
          closeProgramCu: scenarioA.txs.close.programComputeUnits[0] ?? null,
        },
        splUsdc: {
          initLock: scenarioC.txs.initLock.computeUnitsConsumed,
          initLockProgramCu: scenarioC.txs.initLock.programComputeUnits[0] ?? null,
          claimWithAutoAta: scenarioC.txs.claim.computeUnitsConsumed,
          claimProgramCu: scenarioC.txs.claim.programComputeUnits[0] ?? null,
          refundAndCloseTx: scenarioD.txs.refundAndClose.computeUnitsConsumed,
          refund: scenarioD.txs.refundAndClose.refundCu,
          closeAfterRefund: scenarioD.txs.refundAndClose.closeCu,
          close: scenarioC.txs.close.computeUnitsConsumed,
          closeProgramCu: scenarioC.txs.close.programComputeUnits[0] ?? null,
        },
      },
      scenarios: {
        a_nativeLifecycleAndSwapCli: scenarioA,
        b_nativePrefundedAndNegativeErrors: scenarioB,
        c_splUsdcDustAndAutoAtaReadonlyClaim: scenarioC,
        d_splUsdcRefundAndClose: scenarioD,
        e_programFinalizedImmutable: {
          programId: scenarioE.programId,
          immutable: scenarioE.immutable,
          upgradeAuthority: scenarioE.upgradeAuthority,
          commitment: scenarioE.commitment,
          elfVerified: scenarioE.elfVerified,
          elfSha256: scenarioE.elfSha256,
          localSoBytes: scenarioE.localSoBytes,
          onChainElfSlotBytes: scenarioE.onChainElfSlotBytes,
          trailingZeroPaddingBytes: scenarioE.trailingZeroPaddingBytes,
        },
      },
    };

    process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
  } finally {
    if (rpcProxyProc && rpcProxyProc.exitCode === null) {
      rpcProxyProc.kill("SIGTERM");
    }
    if (validatorProc && !validatorState.exited) {
      validatorProc.kill("SIGTERM");
      const deadline = Date.now() + 5_000;
      while (!validatorState.exited && Date.now() < deadline) {
        await sleep(100);
      }
      if (!validatorState.exited) {
        validatorProc.kill("SIGKILL");
        await sleep(250);
      }
    }
    if (!opts.keepTemp) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } else {
      logStep(`Kept temporary directory: ${tmpDir}`);
    }
  }
}

main().catch((err) => {
  process.stderr.write(`[validator-e2e] FATAL: ${err.stack || err.message}\n`);
  process.exit(1);
});
