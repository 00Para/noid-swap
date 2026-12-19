#!/usr/bin/env node
"use strict";

/**
 * Fail-closed Solana HTLC off-chain CLI for No1d Swap (zero npm dependencies).
 *
 *   node sol/scripts/live.js <command> [flags]
 *
 * Commands:
 *   keygen, address, sign-message, verify-message, balance, deposit-plan, status, watch, lock, claim, refund, close, check-program, sweep
 *
 * Safety invariants (enforced in BOTH dry-run and --send; --send is the ONLY thing that broadcasts):
 *   - Dual-RPC consensus (>= 2 distinct endpoints by default) + mandatory `getGenesisHash` chain
 *     identity verification on every endpoint before any RPC call. API keys/paths/queries are
 *     stripped from all endpoint URLs in logs, errors, and JSON output.
 *   - Program immutability gate (`verifyProgramImmutable`): Mainnet FAILS CLOSED if the HTLC
 *     program is upgradeable (`upgradeAuthority !== null`) or `--program-id` is omitted, and pins
 *     program verification to `finalized`. `--commitment processed` is forbidden on Mainnet.
 *   - Asset allowlist (`sol`, `usdt`, `usdc`): pinned SPL Token v1 mints only (Token-2022 and
 *     arbitrary mints rejected; Devnet allows `sol` + Devnet `usdc` only — fails closed on USDT).
 *   - Public test-vector `lock_addr` refusal (all-zero + 4 published KAT digests).
 *   - Dynamic dual-RPC cluster rent (`getMinimumBalanceForRentExemption` for `0`/`165`/`228` bytes,
 *     conservative `max` across endpoints): enforces live Native SOL zero-balance receiver floor,
 *     fee-payer post-tx rent-exemption floor (`assertFeePayerRentSafe`), SPL auto-ATA rent, and
 *     Native SOL `escrow_pda.lamports >= amount + max(lock.rentLamports, liveEscrowRent)` solvency
 *     check before revealing `secret`.
 *   - Durable nonce ban (audit INFO-1): refuses `--durable-nonce` / `--nonce-account` flags.
 *   - Secret hygiene: secret is NEVER accepted on argv (`--secret`, `--preimage`, `--s`, `--x`),
 *     NEVER accepted from TTY stdin, NEVER transmitted to any remote RPC during dry-run `claim`,
 *     NEVER printed without `--print-secret` (which fails closed unless stdout is verified non-file),
 *     and `"Program data:"` log lines are redacted on `claim` outputs.
 *   - Non-broadcastable dry-runs: dry-run `lock`/`refund`/`close` simulate ONLY dummy-signed
 *     (all-zero 64-byte signature) transactions with `{ sigVerify: false, replaceRecentBlockhash: true }`.
 *   - Conservative consensus clocks: `maxUnixTimestamp` for `claim` expiry/cutoff, `lock` window,
 *     and `status` remaining time; `minUnixTimestamp` for `refund` maturity.
 *   - Pre-reveal Claim guards (all run BEFORE signing or broadcast): local Poseidon2b verification,
 *     role check, `Open` status check, claim cutoff (`timelock - 300s`), CU budget
 *     (`[600_000, 1_400_000]`, default `700_000`), SPL `vault_pda` & `receiver_ta` freeze guard,
 *     auto-ATA creation rent check, Native SOL rent + escrow solvency checks.
 *   - `claim --send` broadcasts directly in parallel across all RPCs (zero single-RPC `simulateTransaction`
 *     veto that could both steal `secret` and block honest RPC broadcast).
 */

const nodeFs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const sol = require("../src/index");

const {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  BPF_LOADER_UPGRADEABLE_ID,
  COMPUTE_BUDGET_PROGRAM_ID,
  DEVNET_USDC_MINT,
  DEVNET_USDC_MINT_B58,
  ESCROW_RENT_LAMPORTS,
  LOCK_ACCOUNT_SIZE,
  LOCK_STATUS_NAMES,
  LockStatus,
  MAINNET_GENESIS_HASH,
  MAINNET_USDC_MINT,
  MAINNET_USDC_MINT_B58,
  MAINNET_USDT_MINT,
  MAINNET_USDT_MINT_B58,
  MIN_CLAIM_COMPUTE_UNITS,
  NATIVE_SOL_MINT,
  NATIVE_SOL_MINT_B58,
  RECOMMENDED_CLAIM_COMPUTE_UNITS,
  SOLANA_MAX_COMPUTE_UNITS,
  SOLANA_MAX_TX_BYTES,
  SOLANA_RENT_EXEMPT_ZERO_BYTES,
  SPL_TOKEN_2022_PROGRAM_ID,
  SPL_TOKEN_ACCOUNT_SIZE,
  SPL_TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  SplAccountState,
  VAULT_RENT_LAMPORTS,
  buildClaimIx,
  buildCloseIx,
  buildCreateAtaIdempotentIx,
  buildDummySignedTransaction,
  buildInitLockIx,
  buildRefundIx,
  buildSetComputeUnitLimitIx,
  buildSetComputeUnitPriceIx,
  buildSplCloseAccountIx,
  buildSplTransferCheckedIx,
  buildSystemTransferIx,
  computeLockId,
  createSolanaRpcClient,
  decodePubkey,
  deriveEscrowPda,
  deriveVaultPda,
  encodePubkey,
  findAssociatedTokenAddressSync,
  generateKeypair,
  isOnEd25519Curve,
  isPublicTestVectorLockAddr,
  keypairFromSeed,
  keypairFromSolanaJson,
  poseidon2bAddrRaw,
  redactEndpointUrl,
  scrubUrlText,
  signEd25519,
  signTransaction,
  validateCommitment,
  verifyEd25519,
} = sol;

// ------------------------------------------------------------------ Constants

function nullProtoMap(entries) {
  return Object.freeze(Object.assign(Object.create(null), entries));
}

const DEFAULT_CLUSTER = "devnet";
const MIN_LOCK_SECS = 600;
const DEFAULT_CLAIM_CUTOFF_SECS = 300;
const DEFAULT_COMPUTE_UNITS = RECOMMENDED_CLAIM_COMPUTE_UNITS; // 700_000
const DEFAULT_LOCK_CU_ESTIMATE = 203_000;
const DEFAULT_REFUND_CU_ESTIMATE = 203_000;
const DEFAULT_REFUND_AND_CLOSE_CU_ESTIMATE = 403_000;
const DEFAULT_CLOSE_CU_ESTIMATE = 203_000;
const DEFAULT_SWEEP_SOL_CU = 50_000;
const DEFAULT_SWEEP_SPL_CU = 100_000;
const DEFAULT_SWEEP_SPL_CREATE_ATA_CU = 150_000;
const DEFAULT_PRIORITY_FEE_MICRO_LAMPORTS = 1_000n;
const DEFAULT_MAX_PRIORITY_FEE_MICRO_LAMPORTS = 100_000n;
const MAX_SWEEP_PRIORITY_FEE_MICRO_LAMPORTS = 10_000_000n;
const DEFAULT_MAX_SEND_ATTEMPTS = 3;
const DEFAULT_WATCH_INTERVAL_SECS = 2;
const DEFAULT_WATCH_TIMEOUT_SECS = 600;
const DEFAULT_WATCH_MAX_CONSECUTIVE_ERRORS = 5;
const DEFAULT_CONFIRM_TIMEOUT_SECS = 60;
const DEFAULT_CONFIRM_POLL_MS = 1_000;
const ATA_RENT_LAMPORTS = VAULT_RENT_LAMPORTS; // 2_039_280n (165-byte SPL Token v1 account)
const BASE_TX_FEE_LAMPORTS = 5_000n;
const MAX_STDIN_SECRET_BYTES = 4096;
const MAX_STDIN_KEY_BYTES = 4096;

// Strict domain-locked handover message signing/verification constants (NO arbitrary signing oracle!).
const SOL_HANDOVER_DOMAIN_PREFIX = "no1d-swap-sol-v1 ";
const SOL_HANDOVER_DOMAIN_ADDRESSES = "no1d-swap-sol-v1 addresses";
const SOL_HANDOVER_DOMAIN_CHECKED = "no1d-swap-sol-v1 checked";
const SOL_HANDOVER_MAX_BYTES = 512;
const SOL_HANDOVER_HEX64_RE = /^[0-9a-f]{64}$/;
const SOL_HANDOVER_NOID_RE = /^o1[0-9a-z]{20,100}$/;
const SOL_HANDOVER_SIG_RE = /^0x[0-9a-fA-F]{128}$/;
// RFC 8032 Ed25519 subgroup order L = 2^252 + 27742317777372353535851937790883648493.
const ED25519_L = (1n << 252n) + 27742317777372353535851937790883648493n;

const SOL_SWAP_FILE_VERSION = 1;
const SOL_SWAP_FILE_CHAIN = "solana";
const NO_SWAP_WARNING = "no --swap FILE given; terms are not bound to a swap-cli swap file";

const SOL_PHASES = Object.freeze(
  new Set([
    "created",
    "noid_funded",
    "sol_locked",
    "sol_claimed",
    "settled",
    "refunded",
    "aborted",
    "lost",
  ])
);

const SOL_INTENT_KINDS = Object.freeze(
  new Set(["lock_sol", "reveal_sol", "refund_sol", "close_sol"])
);

const SOL_PROFILE_CLUSTER = nullProtoMap({
  "sol-mainnet": "mainnet-beta",
  "sol-devnet": "devnet",
  "sol-rehearsal": "devnet",
});

// Exact parity with `swap-cli/src/sol_params.rs` (`m_a_s` per SolProfileName).
const SOL_PROFILE_CLAIM_CUTOFF_SECS = nullProtoMap({
  "sol-mainnet": 300,
  "sol-devnet": 300,
  "sol-rehearsal": 180,
});

// P0-1: Hard maximum Solana refund window (seconds above consensus blockTime) matching `sol_params.rs`
// (strictly below each profile's absolute (I1) ceiling `(d_offset - b_post) * tau_fast_s - (delta_detect + two_p_auth)`).
const SOL_PROFILE_MAX_LOCK_SECS = nullProtoMap({
  "sol-mainnet": 5_400,
  "sol-devnet": 2_100,
  "sol-rehearsal": 1_500,
});
const DEFAULT_MAX_LOCK_SECS_BY_CLUSTER = nullProtoMap({
  "mainnet-beta": 5_400,
  devnet: 7_200,
  localnet: 7_200,
});
const SOL_PROFILE_I1_PARAMS = nullProtoMap({
  "sol-mainnet": Object.freeze({ tauFastS: 20n, deltaDetectS: 120n, twoPAuthS: 40n, bPost: 254n }),
  "sol-devnet": Object.freeze({ tauFastS: 20n, deltaDetectS: 60n, twoPAuthS: 40n, bPost: 34n }),
  "sol-rehearsal": Object.freeze({ tauFastS: 20n, deltaDetectS: 60n, twoPAuthS: 40n, bPost: 34n }),
});

function computeSolRhsI1Blocks(profile, windowSecsBigInt) {
  const p = SOL_PROFILE_I1_PARAMS[profile];
  if (!p) return null;
  const num = windowSecsBigInt + p.deltaDetectS + p.twoPAuthS;
  const blocks = (num + p.tauFastS - 1n) / p.tauFastS;
  return blocks + p.bPost;
}

const SWAP_REQUIRED_ROLE = nullProtoMap({
  lock: "bob",
  claim: "alice",
  refund: "bob",
  close: "bob",
  status: null,
  watch: null,
  "deposit-plan": null,
});

const SWAP_REFUSED_PHASES = nullProtoMap({
  lock: Object.freeze(
    new Set(["created", "settled", "refunded", "aborted", "lost", "sol_locked", "sol_claimed"])
  ),
  claim: Object.freeze(new Set(["settled", "refunded", "aborted", "lost"])),
  refund: Object.freeze(new Set(["settled", "refunded", "sol_claimed"])),
  close: Object.freeze(new Set(["created", "noid_funded", "sol_locked"])),
  status: Object.freeze(new Set()),
  watch: Object.freeze(new Set()),
  "deposit-plan": Object.freeze(new Set()),
});

const SWAP_EXPECTED_INTENT = nullProtoMap({
  lock: "lock_sol",
  claim: "reveal_sol",
  refund: "refund_sol",
  close: "close_sol",
  status: null,
  watch: null,
  "deposit-plan": null,
});

const MAX_U64 = (1n << 64n) - 1n;
const MAX_I64 = (1n << 63n) - 1n;

const DEFAULT_RPC_ENDPOINTS = nullProtoMap({
  devnet: Object.freeze([
    "https://api.devnet.solana.com",
    "https://rpc.ankr.com/solana_devnet",
  ]),
  "mainnet-beta": Object.freeze([
    "https://api.mainnet-beta.solana.com",
    "https://solana-rpc.publicnode.com",
  ]),
});

const RESERVED_PROGRAM_IDS = Object.freeze([
  SYSTEM_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
  SPL_TOKEN_2022_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  COMPUTE_BUDGET_PROGRAM_ID,
  BPF_LOADER_UPGRADEABLE_ID,
]);

const RESERVED_PARTY_PUBKEYS = Object.freeze([
  ...RESERVED_PROGRAM_IDS,
  MAINNET_USDT_MINT,
  MAINNET_USDC_MINT,
  DEVNET_USDC_MINT,
]);

const CLUSTER_ASSETS = nullProtoMap({
  "mainnet-beta": nullProtoMap({
    sol: Object.freeze({
      asset: "sol",
      symbol: "SOL",
      mint: NATIVE_SOL_MINT,
      mintB58: NATIVE_SOL_MINT_B58,
      decimals: 9,
      isNative: true,
    }),
    usdt: Object.freeze({
      asset: "usdt",
      symbol: "USDT",
      mint: MAINNET_USDT_MINT,
      mintB58: MAINNET_USDT_MINT_B58,
      decimals: 6,
      isNative: false,
    }),
    usdc: Object.freeze({
      asset: "usdc",
      symbol: "USDC",
      mint: MAINNET_USDC_MINT,
      mintB58: MAINNET_USDC_MINT_B58,
      decimals: 6,
      isNative: false,
    }),
  }),
  devnet: nullProtoMap({
    sol: Object.freeze({
      asset: "sol",
      symbol: "SOL",
      mint: NATIVE_SOL_MINT,
      mintB58: NATIVE_SOL_MINT_B58,
      decimals: 9,
      isNative: true,
    }),
    usdc: Object.freeze({
      asset: "usdc",
      symbol: "USDC",
      mint: DEVNET_USDC_MINT,
      mintB58: DEVNET_USDC_MINT_B58,
      decimals: 6,
      isNative: false,
    }),
  }),
});

class UserError extends Error {
  constructor(message) {
    super(message);
    this.name = "UserError";
  }
}

// ------------------------------------------------------------------ Helpers & Validation

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/**
 * Awaited sleep timer — MUST stay referenced so standalone CLI `watch` polling keeps the
 * event loop alive across poll ticks instead of exiting early with code 0.
 */
function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function jsonOut(obj) {
  return JSON.stringify(
    obj,
    (_k, v) => {
      if (typeof v === "bigint") return v.toString();
      if (Buffer.isBuffer(v)) return v.toString("hex");
      return v;
    },
    2
  );
}

function formatUnits(amountBigInt, decimals) {
  const neg = amountBigInt < 0n;
  const abs = neg ? -amountBigInt : amountBigInt;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  const frac = (abs % scale).toString().padStart(decimals, "0");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

function need(args, key, flag) {
  if (args[key] === undefined || args[key] === null || args[key] === "") {
    const flagName = flag || key.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
    throw new UserError(`missing required --${flagName}`);
  }
  return args[key];
}

function parseHex32(name, raw) {
  if (typeof raw !== "string") {
    throw new UserError(`${name} must be 64 hex chars (32 bytes), with or without 0x`);
  }
  const s = raw.trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(s)) {
    throw new UserError(`${name} must be 64 hex chars (32 bytes), with or without 0x`);
  }
  return Buffer.from(s, "hex");
}

function parsePubkeyArg(name, raw) {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new UserError(`${name} must be a valid canonical Base58 Solana pubkey`);
  }
  try {
    return decodePubkey(raw.trim());
  } catch (e) {
    throw new UserError(`invalid ${name}: ${e.message}`);
  }
}

function parseSafeUint(name, raw, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) {
    throw new UserError(`${name} must be a non-negative integer`);
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new UserError(`${name} must be an integer in [${min}, ${max}] (got ${s})`);
  }
  return n;
}

function parseU64Arg(name, raw, { min = 0n, max = MAX_U64 } = {}) {
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) {
    throw new UserError(`${name} must be a non-negative base-10 integer`);
  }
  const v = BigInt(s);
  if (v < min || v > max) {
    throw new UserError(`${name} must be in [${min}, ${max}] (got ${s})`);
  }
  return v;
}

function parsePositiveI64Arg(name, raw) {
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) {
    throw new UserError(`${name} must be a positive Unix timestamp integer`);
  }
  const v = BigInt(s);
  if (v <= 0n || v > MAX_I64) {
    throw new UserError(`${name} out of positive i64 range: ${s}`);
  }
  return v;
}

function scrubSensitiveToken(tok) {
  const s = String(tok);
  if (!s.includes("://") && !s.includes("?") && !s.includes("@")) {
    return s;
  }
  if (s.includes(",")) {
    return s
      .split(",")
      .map((part) => scrubSensitiveToken(part.trim()))
      .join(",");
  }
  if (/^[a-z][a-z0-9+.-]*:\/\/\S/i.test(s)) {
    return redactEndpointUrl(s);
  }
  if (s.includes("://")) {
    const scrubbed = scrubUrlText(s);
    if (!scrubbed.includes("?") && !scrubbed.includes("@")) {
      return scrubbed;
    }
    return "<redacted-url>";
  }
  try {
    const u = new URL(`https://${s}`);
    if (u.host && !u.host.includes("?") && !u.host.includes("@")) {
      return `${u.host}/<redacted>`;
    }
  } catch {
    // Fall through to generic redaction.
  }
  return "<redacted-url>";
}

function extractCandidateUrls(argv) {
  if (!Array.isArray(argv)) return [];
  const out = [];
  const addValue = (val) => {
    if (typeof val !== "string") return;
    for (const part of val.split(",")) {
      const item = part.trim();
      if (!item) continue;
      if (item.includes("://") || item.includes("?") || item.includes("@")) {
        out.push(item);
      }
    }
  };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (typeof tok !== "string") continue;
    if (tok.startsWith("--rpc=")) {
      addValue(tok.slice("--rpc=".length));
    } else if (tok.startsWith("--rpc-2=")) {
      addValue(tok.slice("--rpc-2=".length));
    } else if (tok.startsWith("--rpc-fallback=")) {
      addValue(tok.slice("--rpc-fallback=".length));
    } else if (tok === "--rpc" || tok === "--rpc-2" || tok === "--rpc-fallback") {
      if (i + 1 < argv.length && typeof argv[i + 1] === "string") {
        addValue(argv[i + 1]);
      }
    } else {
      if (tok.startsWith("--")) {
        const eq = tok.indexOf("=");
        if (eq >= 0) {
          addValue(tok.slice(eq + 1));
        }
      }
      addValue(tok);
    }
  }
  return out;
}

function scrubCliErrorText(msg, argv = []) {
  const candidates = extractCandidateUrls(argv);
  let out = scrubUrlText(msg, candidates);
  if (candidates.length > 0) {
    const schemeless = Array.from(
      new Set(
        candidates.filter(
          (raw) =>
            typeof raw === "string" &&
            raw.length >= 4 &&
            !raw.includes("://") &&
            (raw.includes("?") || raw.includes("@"))
        )
      )
    ).sort((a, b) => b.length - a.length);
    for (const raw of schemeless) {
      out = out.split(raw).join(scrubSensitiveToken(raw));
    }
  }
  return out;
}

function normalizeCluster(rawCluster, env = {}) {
  const c = String(rawCluster !== undefined ? rawCluster : env.SOL_CLUSTER || DEFAULT_CLUSTER)
    .trim()
    .toLowerCase();
  if (c === "devnet") return "devnet";
  if (c === "mainnet-beta" || c === "mainnet") return "mainnet-beta";
  throw new UserError(
    `unsupported --cluster "${scrubSensitiveToken(c)}": expected "devnet" or "mainnet-beta"`
  );
}

function resolveCommitment(cluster, rawCommitment, warnings = null) {
  const commitment = rawCommitment !== undefined ? String(rawCommitment).trim() : "finalized";
  try {
    validateCommitment(commitment);
  } catch (e) {
    throw new UserError(e.message);
  }
  if (cluster === "mainnet-beta" && commitment === "processed") {
    throw new UserError(
      '--commitment processed is forbidden on mainnet-beta (reorgable unconfirmed state); use "finalized" (recommended) or "confirmed"'
    );
  }
  if (cluster === "mainnet-beta" && commitment === "confirmed" && Array.isArray(warnings)) {
    warnings.push(
      'WARNING: using --commitment confirmed on mainnet-beta (lower finality than "finalized"; program immutability gate remains pinned to "finalized")'
    );
  }
  return commitment;
}

function resolveAsset(cluster, rawAsset) {
  if (typeof rawAsset !== "string" || rawAsset.trim().length === 0) {
    throw new UserError("missing required --asset (sol|usdt|usdc)");
  }
  const key = rawAsset.trim().toLowerCase();
  if (key !== "sol" && key !== "usdt" && key !== "usdc") {
    throw new UserError(
      `unsupported --asset "${rawAsset}": only allowlisted assets sol, usdt, usdc are permitted (arbitrary mints and Token-2022 are rejected)`
    );
  }
  if (!Object.prototype.hasOwnProperty.call(CLUSTER_ASSETS, cluster)) {
    throw new UserError(`unsupported cluster "${cluster}"`);
  }
  const table = CLUSTER_ASSETS[cluster];
  if (!Object.prototype.hasOwnProperty.call(table, key)) {
    throw new UserError(
      `asset "${key}" is not allowlisted on ${cluster} (no pinned ${key.toUpperCase()} mint on ${cluster}; devnet supports sol and usdc ${DEVNET_USDC_MINT_B58} only)`
    );
  }
  return table[key];
}

function lookupAssetByMint(cluster, mintBuf) {
  if (!Object.prototype.hasOwnProperty.call(CLUSTER_ASSETS, cluster)) return null;
  const table = CLUSTER_ASSETS[cluster];
  for (const entry of Object.values(table)) {
    if (entry.mint.equals(mintBuf)) {
      return entry;
    }
  }
  return null;
}

function validateProgramIdArg(args, env = {}) {
  const raw = args.programId !== undefined ? args.programId : env.SOL_HTLC_PROGRAM_ID;
  if (!raw || String(raw).trim().length === 0) {
    throw new UserError(
      "missing required --program-id (or SOL_HTLC_PROGRAM_ID); refusing to proceed without an explicit HTLC program ID"
    );
  }
  const buf = parsePubkeyArg("--program-id", String(raw));
  for (const reserved of RESERVED_PROGRAM_IDS) {
    if (buf.equals(reserved)) {
      throw new UserError(
        `refusing reserved Solana system/token/loader ID as --program-id: ${encodePubkey(buf)}`
      );
    }
  }
  return { buf, b58: encodePubkey(buf) };
}

function resolveKeyPathArg(args) {
  const candidates = [];
  if (args.key !== undefined) candidates.push(["--key", path.resolve(args.key)]);
  if (args.keyFile !== undefined) candidates.push(["--key-file", path.resolve(args.keyFile)]);
  if (args.keypair !== undefined) candidates.push(["--keypair", path.resolve(args.keypair)]);
  for (let i = 1; i < candidates.length; i++) {
    if (candidates[i][1] !== candidates[0][1]) {
      throw new UserError(
        `${candidates[0][0]} and ${candidates[i][0]} disagree; provide only one key file`
      );
    }
  }
  if (candidates.length === 0) {
    throw new UserError("missing required --key FILE (or pass --key-stdin)");
  }
  return candidates[0][1];
}

function zeroizeKeypair(kp) {
  if (!kp || typeof kp !== "object") return;
  if (kp.secretKey32 instanceof Uint8Array) kp.secretKey32.fill(0);
  if (kp.keypair64 instanceof Uint8Array) kp.keypair64.fill(0);
}

/**
 * Refuse group/world-accessible regular files containing private keys or swap secrets on POSIX.
 */
function assertSecureFilePerms(resolvedPath, label, fsMod = nodeFs) {
  if (process.platform === "win32") return;
  if (typeof fsMod.statSync !== "function") return;
  let st;
  try {
    st = fsMod.statSync(resolvedPath);
  } catch {
    return;
  }
  if (st && typeof st.isFile === "function" && st.isFile() && typeof st.mode === "number") {
    if ((st.mode & 0o077) !== 0) {
      const oct = (st.mode & 0o777).toString(8).padStart(4, "0");
      throw new UserError(
        `refusing ${label} ${resolvedPath} with loose permissions (${oct}); run \`chmod 600 ${resolvedPath}\` first`
      );
    }
  }
}

/**
 * Load and strictly validate a 64-byte Solana CLI JSON keypair file.
 * Refuses group/world-readable key files on POSIX and NEVER leaks file contents or private key bytes.
 */
function loadKeypair(keyPath, fsMod = nodeFs) {
  const resolved = path.resolve(keyPath);
  if (!fsMod.existsSync(resolved)) {
    throw new UserError(`key file not found: ${resolved}`);
  }
  assertSecureFilePerms(resolved, "key file", fsMod);
  let rawText;
  try {
    rawText = fsMod.readFileSync(resolved, "utf8");
  } catch {
    throw new UserError(`unable to read key file: ${resolved}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new UserError(`invalid Solana JSON keypair file (${resolved}): malformed JSON`);
  }
  let kp;
  try {
    kp = keypairFromSolanaJson(parsed);
  } catch (e) {
    if (e && /all-zero/i.test(String(e.message || ""))) {
      throw new UserError(
        `invalid Solana JSON keypair file (${resolved}): all-zero Ed25519 seed refused`
      );
    }
    throw new UserError(
      `invalid Solana JSON keypair file (${resolved}): must be a 64-byte [u8; 64] array whose pubkey bytes [32..64] match seed [0..32]`
    );
  } finally {
    if (Array.isArray(parsed)) parsed.fill(0);
  }
  if (kp.secretKey32.every((b) => b === 0)) {
    zeroizeKeypair(kp);
    throw new UserError(
      `invalid Solana JSON keypair file (${resolved}): all-zero Ed25519 seed refused`
    );
  }
  return kp;
}

/**
 * Parse a Solana Ed25519 keypair from piped text (`--key-stdin`).
 * Accepts EITHER:
 *   - 64-hex Ed25519 seed (optional `0x` prefix — exact output of `swap-cli sol solkey emit`), OR
 *   - standard 64-byte Solana CLI JSON array `[b0, ..., b63]`.
 * Refuses all-zero seeds, zeroizes temporary buffers, and NEVER echoes key text on error.
 */
function parseKeypairText(rawText, label = "--key-stdin") {
  const trimmed = String(rawText || "").trim();
  if (trimmed.length === 0) {
    throw new UserError(
      `invalid Solana key from ${label}: empty input (expected 64-hex Ed25519 seed or 64-byte Solana JSON array; key text not shown)`
    );
  }

  if (trimmed.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new UserError(
        `invalid Solana key from ${label}: malformed JSON keypair array (key text not shown)`
      );
    }
    let kp;
    try {
      kp = keypairFromSolanaJson(parsed);
    } catch (e) {
      if (e && /all-zero/i.test(String(e.message || ""))) {
        throw new UserError(
          `invalid Solana key from ${label}: all-zero Ed25519 seed refused (key text not shown)`
        );
      }
      throw new UserError(
        `invalid Solana key from ${label}: must be a valid 64-byte [u8; 64] Solana CLI JSON keypair array (key text not shown)`
      );
    } finally {
      if (Array.isArray(parsed)) parsed.fill(0);
    }
    if (kp.secretKey32.every((b) => b === 0)) {
      zeroizeKeypair(kp);
      throw new UserError(
        `invalid Solana key from ${label}: all-zero Ed25519 seed refused (key text not shown)`
      );
    }
    return kp;
  }

  const hex = trimmed.replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new UserError(
      `invalid Solana key from ${label}: must be a 64-hex Ed25519 seed (optional 0x) or 64-byte Solana CLI JSON array (key text not shown)`
    );
  }
  const seed32 = Buffer.from(hex, "hex");
  try {
    if (seed32.every((b) => b === 0)) {
      throw new UserError(
        `invalid Solana key from ${label}: all-zero Ed25519 seed refused (key text not shown)`
      );
    }
    return keypairFromSeed(seed32);
  } finally {
    seed32.fill(0);
  }
}

/**
 * Fail-closed check asserting stdout is verified NOT to be a regular file (shell redirection).
 * Used for `--print-secret`, `--emit-signed-tx` on `claim`, and `keygen --stdout`.
 */
function assertStdoutNotFile(stat, what) {
  if (!stat || typeof stat.isFile !== "function") {
    throw new UserError(
      `${what} contains sensitive secret material and stdout type could not be verified (fstat unavailable); refusing to print secret`
    );
  }
  if (stat.isFile()) {
    throw new UserError(
      `${what} contains sensitive secret material and stdout is a regular file; refuse to write secret to disk (pipe instead of redirecting)`
    );
  }
}

function resolveStdoutStat(ctx) {
  if (ctx && typeof ctx.stdoutStat === "function") {
    return ctx.stdoutStat();
  }
  if (ctx && Object.prototype.hasOwnProperty.call(ctx, "stdoutStat")) {
    return ctx.stdoutStat;
  }
  const fsMod = (ctx && ctx.fs) || nodeFs;
  try {
    return fsMod.fstatSync(1);
  } catch {
    return null;
  }
}

async function readStdinLimited(ctx, { maxBytes, label, ttyMessage }) {
  if (ctx && ctx.stdinIsTTY === true) {
    throw new UserError(ttyMessage);
  }
  if (ctx && ctx.stdin !== undefined) {
    const raw = typeof ctx.stdin === "function" ? await ctx.stdin() : String(ctx.stdin);
    if (Buffer.byteLength(raw, "utf8") > maxBytes) {
      throw new UserError(`stdin ${label} input exceeds maximum allowed ${maxBytes} bytes`);
    }
    return raw;
  }
  const stream = (ctx && ctx.stdinStream) || process.stdin;
  const isTTY =
    ctx && ctx.stdinIsTTY !== undefined ? Boolean(ctx.stdinIsTTY) : Boolean(stream.isTTY);
  if (isTTY) {
    throw new UserError(ttyMessage);
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    const zeroChunks = () => {
      for (const c of chunks) {
        if (c instanceof Uint8Array) c.fill(0);
      }
      chunks.length = 0;
    };
    const cleanup = () => {
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onError);
    };
    const onData = (chunk) => {
      if (settled) return;
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      totalBytes += b.length;
      if (totalBytes > maxBytes) {
        settled = true;
        cleanup();
        if (typeof stream.pause === "function") stream.pause();
        b.fill(0);
        zeroChunks();
        reject(new UserError(`stdin ${label} input exceeds maximum allowed ${maxBytes} bytes`));
        return;
      }
      chunks.push(b);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const combined = Buffer.concat(chunks);
      zeroChunks();
      const text = combined.toString("utf8");
      combined.fill(0);
      resolve(text);
    };
    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      zeroChunks();
      reject(new UserError(`failed to read ${label} from stdin`));
    };
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
  });
}

async function readStdinSecret(ctx) {
  return readStdinLimited(ctx, {
    maxBytes: MAX_STDIN_SECRET_BYTES,
    label: "secret",
    ttyMessage:
      "refusing interactive TTY stdin for secret: pass --secret-file FILE or pipe secret on non-TTY stdin (never on argv)",
  });
}

async function readStdinKey(ctx, label = "--key-stdin") {
  return readStdinLimited(ctx, {
    maxBytes: MAX_STDIN_KEY_BYTES,
    label: "key",
    ttyMessage:
      `refusing interactive TTY stdin for ${label}: pipe key from \`swap-cli sol solkey emit\` on non-TTY stdin or pass --key FILE`,
  });
}

/**
 * Resolve signing keypair from either `--key`/`--key-file`/`--keypair` OR `--key-stdin`/`--keypair-stdin` (mutually exclusive).
 */
async function resolveKeypair(ctx, args, fsMod = nodeFs) {
  const hasKeyFile =
    args.key !== undefined || args.keyFile !== undefined || args.keypair !== undefined;
  const hasKeyStdin = Boolean(args.keyStdin);
  const hasKeypairStdin = Boolean(args.keypairStdin);
  if (hasKeyStdin && hasKeypairStdin) {
    throw new UserError(
      "refusing both --key-stdin and --keypair-stdin: provide only one stdin key flag"
    );
  }
  const anyStdinKey = hasKeyStdin || hasKeypairStdin;
  const stdinFlagLabel = hasKeypairStdin ? "--keypair-stdin" : "--key-stdin";
  if (anyStdinKey && hasKeyFile) {
    const label =
      args.key !== undefined || args.keyFile !== undefined ? "--key/--key-file" : "--keypair";
    throw new UserError(
      `refusing both ${label} and ${stdinFlagLabel}: provide exactly one key source`
    );
  }
  if (anyStdinKey) {
    const raw = await readStdinKey(ctx, stdinFlagLabel);
    const kp = parseKeypairText(raw, stdinFlagLabel);
    return { kp, source: "stdin", keyPath: null, keyLabel: stdinFlagLabel };
  }
  const keyPath = resolveKeyPathArg(args);
  const kp = loadKeypair(keyPath, fsMod);
  return {
    kp,
    source: "file",
    keyPath,
    keyLabel: args.keypair !== undefined ? "--keypair" : "--key",
  };
}

/**
 * Read 32-byte swap secret from `--secret-file FILE` or non-TTY stdin.
 * Requires exact 64 hex chars (optional `0x` prefix) after `.trim()` — rejects trailing tokens!
 * NEVER echoes the secret input in error messages.
 */
async function readSecret(ctx, args) {
  const fsMod = (ctx && ctx.fs) || nodeFs;
  let text;
  if (args.secretFile !== undefined) {
    const resolved = path.resolve(args.secretFile);
    if (!fsMod.existsSync(resolved)) {
      throw new UserError(`secret file not found: ${resolved}`);
    }
    assertSecureFilePerms(resolved, "secret file", fsMod);
    try {
      text = fsMod.readFileSync(resolved, "utf8");
    } catch {
      throw new UserError(`unable to read secret file: ${resolved}`);
    }
  } else {
    text = await readStdinSecret(ctx);
  }
  const trimmed = String(text || "").trim();
  const hex = trimmed.replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new UserError("invalid secret: must be exactly 64 hex characters (32 bytes)");
  }
  return Buffer.from(hex, "hex");
}

// ------------------------------------------------------------------ Read-Only --swap FILE Binding

function parseSwapU64(name, raw) {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 1) {
      throw new UserError(`${name} must be a positive safe integer (got ${String(raw)})`);
    }
    return BigInt(raw);
  }
  if (typeof raw === "string") {
    return parseU64Arg(name, raw, { min: 1n });
  }
  throw new UserError(`${name} must be a positive integer`);
}

function parseSwapPositiveI64(name, raw) {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw <= 0) {
      throw new UserError(`${name} must be a positive Unix timestamp integer (got ${String(raw)})`);
    }
    const v = BigInt(raw);
    if (v > MAX_I64) {
      throw new UserError(`${name} out of positive i64 range`);
    }
    return v;
  }
  if (typeof raw === "string") {
    return parsePositiveI64Arg(name, raw);
  }
  throw new UserError(`${name} must be a positive Unix timestamp integer`);
}

function isReservedPartyPubkey(buf) {
  return RESERVED_PARTY_PUBKEYS.some((r) => buf.equals(r));
}

/**
 * Read and strictly validate a `swap-cli sol` persisted swap file (`version = 1`, `chain = "solana"`).
 * Strictly read-only: NEVER writes to `filePath`, NEVER reads `sealed_secret`, `revealed_secret_hex`,
 * or `sol_key.sealed`.
 */
function readSolSwapFile(filePath, fsMod = nodeFs) {
  const abs = path.resolve(String(filePath));
  if (!fsMod.existsSync(abs)) {
    throw new UserError(`--swap: swap file not found: ${abs}`);
  }
  let raw;
  try {
    raw = fsMod.readFileSync(abs, "utf8");
  } catch {
    throw new UserError(`--swap: unable to read swap file: ${abs}`);
  }
  let j;
  try {
    j = JSON.parse(raw);
  } catch (e) {
    throw new UserError(`--swap: ${abs} is not valid JSON (${e.message})`);
  }
  if (!j || typeof j !== "object" || Array.isArray(j)) {
    throw new UserError(`--swap: ${abs} must be a JSON object`);
  }

  if (j.version !== SOL_SWAP_FILE_VERSION) {
    throw new UserError(
      `--swap: ${abs} has unsupported version ${JSON.stringify(j.version)}, expected ${SOL_SWAP_FILE_VERSION}`
    );
  }
  if (j.chain !== SOL_SWAP_FILE_CHAIN) {
    throw new UserError(
      `--swap: ${abs} has chain ${JSON.stringify(j.chain)}, expected "${SOL_SWAP_FILE_CHAIN}" (refusing non-Solana / Ethereum swap file)`
    );
  }
  if (j.role !== "alice" && j.role !== "bob") {
    throw new UserError(
      `--swap: ${abs} has invalid role ${JSON.stringify(j.role)}, expected "alice" or "bob"`
    );
  }
  if (typeof j.phase !== "string" || !SOL_PHASES.has(j.phase)) {
    throw new UserError(
      `--swap: ${abs} has unknown Solana phase ${JSON.stringify(j.phase)}`
    );
  }

  if (!j.public || typeof j.public !== "object" || Array.isArray(j.public)) {
    throw new UserError(`--swap: ${abs} is missing "public" object`);
  }
  if (!j.public.sol || typeof j.public.sol !== "object" || Array.isArray(j.public.sol)) {
    throw new UserError(`--swap: ${abs} is missing "public.sol" object`);
  }

  const pub = j.public;
  const solParams = pub.sol;

  const hashlockBuf = parseHex32(`--swap ${abs} public.hashlock`, pub.hashlock);
  if (isPublicTestVectorLockAddr(hashlockBuf)) {
    throw new UserError(
      `--swap ${abs}: refusing PUBLIC TEST-VECTOR public.hashlock`
    );
  }
  const hashlockHex = hashlockBuf.toString("hex");

  if (
    typeof solParams.profile !== "string" ||
    !Object.prototype.hasOwnProperty.call(SOL_PROFILE_CLUSTER, solParams.profile)
  ) {
    throw new UserError(
      `--swap ${abs}: unknown public.sol.profile ${JSON.stringify(solParams.profile)} (expected sol-mainnet, sol-devnet, or sol-rehearsal)`
    );
  }
  const profile = solParams.profile;
  const cluster = SOL_PROFILE_CLUSTER[profile];

  if (typeof solParams.asset !== "string") {
    throw new UserError(`--swap ${abs}: missing public.sol.asset`);
  }
  const assetInfo = resolveAsset(cluster, solParams.asset);

  const mintBuf = parsePubkeyArg(`--swap ${abs} public.sol.mint`, solParams.mint);
  if (!mintBuf.equals(assetInfo.mint)) {
    throw new UserError(
      `--swap ${abs}: public.sol.mint ${encodePubkey(mintBuf)} does not match allowlisted mint ${assetInfo.mintB58} for ${assetInfo.asset} on ${cluster}`
    );
  }

  const amountUnits = parseSwapU64(`--swap ${abs} public.sol.amount_units`, solParams.amount_units);

  const programIdBuf = parsePubkeyArg(`--swap ${abs} public.sol.program_id`, solParams.program_id);
  if (isReservedPartyPubkey(programIdBuf)) {
    throw new UserError(
      `--swap ${abs}: refusing reserved Solana system/token/mint ID as public.sol.program_id (${encodePubkey(programIdBuf)})`
    );
  }
  const programIdB58 = encodePubkey(programIdBuf);

  const aliceReceiverBuf = parsePubkeyArg(
    `--swap ${abs} public.sol.alice_receiver`,
    solParams.alice_receiver
  );
  const bobSenderBuf = parsePubkeyArg(
    `--swap ${abs} public.sol.bob_sender`,
    solParams.bob_sender
  );
  if (isReservedPartyPubkey(aliceReceiverBuf) || isReservedPartyPubkey(bobSenderBuf)) {
    throw new UserError(
      `--swap ${abs}: refusing reserved Solana pubkey as alice_receiver or bob_sender`
    );
  }
  if (aliceReceiverBuf.equals(bobSenderBuf)) {
    throw new UserError(
      `--swap ${abs}: public.sol.alice_receiver and public.sol.bob_sender must be distinct`
    );
  }
  if (aliceReceiverBuf.equals(programIdBuf) || bobSenderBuf.equals(programIdBuf)) {
    throw new UserError(
      `--swap ${abs}: party pubkey must not equal public.sol.program_id`
    );
  }
  const aliceReceiverB58 = encodePubkey(aliceReceiverBuf);
  const bobSenderB58 = encodePubkey(bobSenderBuf);

  let agreedTimelock = null;
  if (solParams.timelock !== undefined && solParams.timelock !== null) {
    agreedTimelock = parseSwapPositiveI64(`--swap ${abs} public.sol.timelock`, solParams.timelock);
  }

  // Optional sol_key record: read ONLY `sol_key.pubkey` (NEVER touch `sol_key.sealed`!).
  let solKeyPubkeyBuf = null;
  let solKeyPubkeyB58 = null;
  if (j.sol_key !== undefined && j.sol_key !== null) {
    if (typeof j.sol_key !== "object" || Array.isArray(j.sol_key)) {
      throw new UserError(`--swap ${abs}: invalid sol_key record`);
    }
    solKeyPubkeyBuf = parsePubkeyArg(`--swap ${abs} sol_key.pubkey`, j.sol_key.pubkey);
    solKeyPubkeyB58 = encodePubkey(solKeyPubkeyBuf);
    const expectedRolePk = j.role === "alice" ? aliceReceiverBuf : bobSenderBuf;
    if (!solKeyPubkeyBuf.equals(expectedRolePk)) {
      throw new UserError(
        `--swap ${abs}: sol_key.pubkey ${solKeyPubkeyB58} does not match ${j.role} party pubkey ${encodePubkey(expectedRolePk)}`
      );
    }
  }

  let observedLockIdBuf = null;
  let observedLockIdHex = null;
  if (j.observed_lock_id !== undefined && j.observed_lock_id !== null) {
    observedLockIdBuf = parseHex32(`--swap ${abs} observed_lock_id`, j.observed_lock_id);
    observedLockIdHex = observedLockIdBuf.toString("hex");
  }

  let observedTimelock = null;
  if (j.observed_timelock !== undefined && j.observed_timelock !== null) {
    observedTimelock = parseSwapPositiveI64(
      `--swap ${abs} observed_timelock`,
      j.observed_timelock
    );
    if (agreedTimelock !== null && observedTimelock !== agreedTimelock) {
      throw new UserError(
        `--swap ${abs}: observed_timelock (${observedTimelock}) disagrees with public.sol.timelock (${agreedTimelock})`
      );
    }
  }

  let pendingIntent = null;
  if (j.pending_intent !== undefined && j.pending_intent !== null) {
    const pi = j.pending_intent;
    if (typeof pi !== "object" || Array.isArray(pi)) {
      throw new UserError(`--swap ${abs}: invalid pending_intent object`);
    }
    if (typeof pi.kind !== "string" || !SOL_INTENT_KINDS.has(pi.kind)) {
      throw new UserError(
        `--swap ${abs}: unknown pending_intent.kind ${JSON.stringify(pi.kind)}`
      );
    }
    const intentLockIdBuf = parseHex32(
      `--swap ${abs} pending_intent.lock_id_hex`,
      pi.lock_id_hex
    );
    const intentEscrowPdaBuf = parsePubkeyArg(
      `--swap ${abs} pending_intent.escrow_pda`,
      pi.escrow_pda
    );
    const intentTimelock = parseSwapPositiveI64(
      `--swap ${abs} pending_intent.timelock`,
      pi.timelock
    );
    pendingIntent = {
      kind: pi.kind,
      lockIdBuf: intentLockIdBuf,
      lockIdHex: intentLockIdBuf.toString("hex"),
      escrowPdaBuf: intentEscrowPdaBuf,
      escrowPdaB58: encodePubkey(intentEscrowPdaBuf),
      timelock: intentTimelock,
    };
  }

  const deadlineHeight =
    Number.isSafeInteger(j.public.deadline_height) && j.public.deadline_height > 0
      ? j.public.deadline_height
      : null;
  const lockByHeight =
    Number.isSafeInteger(j.public.lock_by_height) && j.public.lock_by_height > 0
      ? j.public.lock_by_height
      : null;
  const wAS =
    Number.isSafeInteger(j.public.w_a_s) && j.public.w_a_s > 0 ? j.public.w_a_s : null;
  let lastVerdict = null;
  if (j.last_verdict && typeof j.last_verdict === "object" && !Array.isArray(j.last_verdict)) {
    lastVerdict = {
      action: typeof j.last_verdict.action === "string" ? j.last_verdict.action.trim() : null,
      noidTip:
        Number.isSafeInteger(j.last_verdict.noid_tip) && j.last_verdict.noid_tip >= 0
          ? j.last_verdict.noid_tip
          : null,
      checkedAt:
        Number.isSafeInteger(j.last_verdict.checked_at) && j.last_verdict.checked_at > 0
          ? j.last_verdict.checked_at
          : null,
      blockers: Array.isArray(j.last_verdict.blockers)
        ? j.last_verdict.blockers.filter((b) => typeof b === "string" && b.trim().length > 0)
        : [],
    };
  }

  return {
    file: abs,
    version: j.version,
    chain: j.chain,
    role: j.role,
    phase: j.phase,
    profile,
    cluster,
    asset: assetInfo.asset,
    assetInfo,
    mintBuf,
    mintB58: assetInfo.mintB58,
    amountUnits,
    programIdBuf,
    programIdB58,
    aliceReceiverBuf,
    aliceReceiverB58,
    bobSenderBuf,
    bobSenderB58,
    hashlockBuf,
    hashlockHex,
    agreedTimelock,
    deadlineHeight,
    lockByHeight,
    wAS,
    lastVerdict,
    solKeyPubkeyBuf,
    solKeyPubkeyB58,
    observedLockIdBuf,
    observedLockIdHex,
    observedTimelock,
    pendingIntent,
  };
}

/**
 * Bind a command (`status`, `watch`, `lock`, `claim`, `refund`, `close`) to `--swap FILE`.
 * Enforces cluster, role, phase, pending_intent kind (on spend commands), fills omitted terms,
 * and strictly refuses ANY explicit CLI flag that disagrees with `FILE`.
 */
function bindSwap(args, command, { env = {}, fsMod = nodeFs } = {}) {
  if (args.swap === undefined) {
    const cluster = normalizeCluster(args.cluster, env);
    return { args, sw: null, cluster };
  }

  const sw = readSolSwapFile(args.swap, fsMod);

  // 1. Cluster consistency against swap file profile.
  if (args.cluster !== undefined) {
    const givenCluster = normalizeCluster(args.cluster, {});
    if (givenCluster !== sw.cluster) {
      throw new UserError(
        `--cluster ${givenCluster} disagrees with --swap profile "${sw.profile}" (expected cluster "${sw.cluster}"); refusing`
      );
    }
  } else if (env.SOL_CLUSTER !== undefined && String(env.SOL_CLUSTER).trim().length > 0) {
    const envCluster = normalizeCluster(env.SOL_CLUSTER, {});
    if (envCluster !== sw.cluster) {
      throw new UserError(
        `SOL_CLUSTER=${envCluster} disagrees with --swap profile "${sw.profile}" (expected cluster "${sw.cluster}"); refusing`
      );
    }
  }
  const cluster = sw.cluster;

  // 1b. Refuse --genesis-hash on sol-mainnet (and MAINNET_GENESIS_HASH on non-mainnet) before any network call.
  if (args.genesisHash !== undefined) {
    resolveDevnetGenesisOverride(cluster, args.genesisHash, sw.profile);
  }

  // 2. Role consistency.
  const requiredRole = SWAP_REQUIRED_ROLE[command];
  if (requiredRole !== null && sw.role !== requiredRole) {
    throw new UserError(
      `--swap ${sw.file}: "${command}" requires a "${requiredRole}" swap file, but file role is "${sw.role}"; refusing`
    );
  }

  // 3. Phase consistency.
  const refusedPhases = SWAP_REFUSED_PHASES[command];
  if (refusedPhases && refusedPhases.has(sw.phase)) {
    throw new UserError(
      `--swap ${sw.file}: refusing "${command}" in swap phase "${sw.phase}"`
    );
  }

  // 4. Fail-fast pending_intent.kind check on spending commands before merging intent-derived fields.
  const expectedIntentKind = SWAP_EXPECTED_INTENT[command];
  if (expectedIntentKind !== null && sw.pendingIntent !== null) {
    if (sw.pendingIntent.kind !== expectedIntentKind) {
      throw new UserError(
        `--swap ${sw.file}: pending_intent.kind is "${sw.pendingIntent.kind}", expected "${expectedIntentKind}" for ${command}; refusing`
      );
    }
  }

  const merged = { ...args, cluster };

  // --program-id
  if (args.programId !== undefined) {
    const givenProg = parsePubkeyArg("--program-id", String(args.programId));
    if (!givenProg.equals(sw.programIdBuf)) {
      throw new UserError(
        `--program-id ${encodePubkey(givenProg)} disagrees with --swap public.sol.program_id ${sw.programIdB58}; refusing`
      );
    }
  } else if (
    env.SOL_HTLC_PROGRAM_ID !== undefined &&
    String(env.SOL_HTLC_PROGRAM_ID).trim().length > 0
  ) {
    const envProg = parsePubkeyArg("SOL_HTLC_PROGRAM_ID", String(env.SOL_HTLC_PROGRAM_ID));
    if (!envProg.equals(sw.programIdBuf)) {
      throw new UserError(
        `SOL_HTLC_PROGRAM_ID ${encodePubkey(envProg)} disagrees with --swap public.sol.program_id ${sw.programIdB58}; refusing`
      );
    }
  }
  merged.programId = sw.programIdB58;

  // --asset
  if (args.asset !== undefined) {
    const givenAsset = resolveAsset(cluster, args.asset);
    if (givenAsset.asset !== sw.asset) {
      throw new UserError(
        `--asset ${givenAsset.asset} disagrees with --swap public.sol.asset ${sw.asset}; refusing`
      );
    }
  }
  merged.asset = sw.asset;

  // --amount-units
  if (args.amountUnits !== undefined) {
    const givenAmt = parseU64Arg("--amount-units", args.amountUnits, { min: 1n });
    if (givenAmt !== sw.amountUnits) {
      throw new UserError(
        `--amount-units ${givenAmt} disagrees with --swap public.sol.amount_units ${sw.amountUnits}; refusing`
      );
    }
  }
  merged.amountUnits = sw.amountUnits.toString();

  // --lock-addr (from public.hashlock)
  if (args.lockAddr !== undefined) {
    const givenLockAddr = parseHex32("--lock-addr", args.lockAddr);
    if (!crypto.timingSafeEqual(givenLockAddr, sw.hashlockBuf)) {
      throw new UserError(
        `--lock-addr ${givenLockAddr.toString("hex")} disagrees with --swap public.hashlock ${sw.hashlockHex}; refusing`
      );
    }
  }
  merged.lockAddr = sw.hashlockHex;

  // --receiver (public.sol.alice_receiver)
  if (args.receiver !== undefined) {
    const givenReceiver = parsePubkeyArg("--receiver", args.receiver);
    if (!givenReceiver.equals(sw.aliceReceiverBuf)) {
      throw new UserError(
        `--receiver ${encodePubkey(givenReceiver)} disagrees with --swap public.sol.alice_receiver ${sw.aliceReceiverB58}; refusing`
      );
    }
  }
  merged.receiver = sw.aliceReceiverB58;

  // --sender (public.sol.bob_sender; applicable to status/watch/claim/refund/close)
  if (command !== "lock") {
    if (args.sender !== undefined) {
      const givenSender = parsePubkeyArg("--sender", args.sender);
      if (!givenSender.equals(sw.bobSenderBuf)) {
        throw new UserError(
          `--sender ${encodePubkey(givenSender)} disagrees with --swap public.sol.bob_sender ${sw.bobSenderB58}; refusing`
        );
      }
    }
    merged.sender = sw.bobSenderB58;
  }

  // Internal consistency check between pending_intent and agreed/observed fields on spend commands
  if (expectedIntentKind !== null && sw.pendingIntent !== null) {
    if (sw.agreedTimelock !== null && sw.pendingIntent.timelock !== sw.agreedTimelock) {
      throw new UserError(
        `--swap ${sw.file}: pending_intent.timelock (${sw.pendingIntent.timelock}) disagrees with public.sol.timelock (${sw.agreedTimelock}); refusing`
      );
    }
    if (sw.observedTimelock !== null && sw.pendingIntent.timelock !== sw.observedTimelock) {
      throw new UserError(
        `--swap ${sw.file}: pending_intent.timelock (${sw.pendingIntent.timelock}) disagrees with observed_timelock (${sw.observedTimelock}); refusing`
      );
    }
    if (
      sw.observedLockIdBuf !== null &&
      !sw.pendingIntent.lockIdBuf.equals(sw.observedLockIdBuf)
    ) {
      throw new UserError(
        `--swap ${sw.file}: pending_intent.lock_id_hex (${sw.pendingIntent.lockIdHex}) disagrees with observed_lock_id (${sw.observedLockIdHex}); refusing`
      );
    }
  }

  // --timelock
  if (args.timelock !== undefined) {
    const givenTl = parsePositiveI64Arg("--timelock", args.timelock);
    if (sw.agreedTimelock !== null && givenTl !== sw.agreedTimelock) {
      throw new UserError(
        `--timelock ${givenTl} disagrees with --swap public.sol.timelock ${sw.agreedTimelock}; refusing`
      );
    }
    if (sw.observedTimelock !== null && givenTl !== sw.observedTimelock) {
      throw new UserError(
        `--timelock ${givenTl} disagrees with --swap observed_timelock ${sw.observedTimelock}; refusing`
      );
    }
    if (sw.pendingIntent !== null && givenTl !== sw.pendingIntent.timelock) {
      throw new UserError(
        `--timelock ${givenTl} disagrees with --swap pending_intent.timelock ${sw.pendingIntent.timelock}; refusing`
      );
    }
    merged.timelock = givenTl.toString();
  } else {
    const swapTl =
      sw.agreedTimelock !== null
        ? sw.agreedTimelock
        : sw.observedTimelock !== null
          ? sw.observedTimelock
          : sw.pendingIntent !== null
            ? sw.pendingIntent.timelock
            : null;
    if (swapTl !== null) {
      merged.timelock = swapTl.toString();
    }
  }

  // --lock-id (applicable to status/watch/claim/refund/close)
  if (command !== "lock") {
    if (args.lockId !== undefined) {
      const givenLockId = parseHex32("--lock-id", args.lockId);
      if (sw.observedLockIdBuf !== null && !givenLockId.equals(sw.observedLockIdBuf)) {
        throw new UserError(
          `--lock-id ${givenLockId.toString("hex")} disagrees with --swap observed_lock_id ${sw.observedLockIdHex}; refusing`
        );
      }
      if (sw.pendingIntent !== null && !givenLockId.equals(sw.pendingIntent.lockIdBuf)) {
        throw new UserError(
          `--lock-id ${givenLockId.toString("hex")} disagrees with --swap pending_intent.lock_id_hex ${sw.pendingIntent.lockIdHex}; refusing`
        );
      }
      merged.lockId = givenLockId.toString("hex");
    } else {
      const swapLockIdHex =
        sw.observedLockIdHex !== null
          ? sw.observedLockIdHex
          : sw.pendingIntent !== null
            ? sw.pendingIntent.lockIdHex
            : null;
      if (swapLockIdHex !== null) {
        merged.lockId = swapLockIdHex;
      }
    }
  }

  return { args: merged, sw, cluster };
}

/**
 * Verify signing keypair pubkey equals the swap file's role pubkey (`bob_sender` for lock/refund/close,
 * `alice_receiver` for claim) AND `sol_key.pubkey` when present.
 */
function assertSignerMatchesSwap(sw, command, signerBuf, keyLabel = "--key") {
  if (!sw) return;
  const signerB58 = encodePubkey(signerBuf);
  if (command === "claim") {
    if (!signerBuf.equals(sw.aliceReceiverBuf)) {
      throw new UserError(
        `--swap ${sw.file}: ${keyLabel} pubkey ${signerB58} does not match public.sol.alice_receiver ${sw.aliceReceiverB58}; refusing`
      );
    }
  } else if (command === "lock" || command === "refund" || command === "close") {
    if (!signerBuf.equals(sw.bobSenderBuf)) {
      throw new UserError(
        `--swap ${sw.file}: ${keyLabel} pubkey ${signerB58} does not match public.sol.bob_sender ${sw.bobSenderB58}; refusing`
      );
    }
  }
  if (sw.solKeyPubkeyBuf !== null && !signerBuf.equals(sw.solKeyPubkeyBuf)) {
    throw new UserError(
      `--swap ${sw.file}: ${keyLabel} pubkey ${signerB58} does not match sol_key.pubkey ${sw.solKeyPubkeyB58}; refusing`
    );
  }
}

/**
 * Enforce `pending_intent` binding when `--swap FILE` is used on `lock`/`claim`/`refund`/`close`:
 * - If `pending_intent` exists in `FILE`: ALWAYS enforce exact `kind`, `lock_id_hex`, `escrow_pda`,
 *   and (when known) `timelock` match (both dry-run and `--send`).
 * - If `pending_intent` is absent AND `--send` is set: REFUSE unless `--allow-no-intent` is passed.
 */
function assertSwapPendingIntent(
  sw,
  command,
  { lockId, escrowPdaBuf, timelock = null, send = false, allowNoIntent = false, warnings = null }
) {
  if (!sw) return;
  const expectedKind = SWAP_EXPECTED_INTENT[command];
  if (!expectedKind) return;

  if (sw.pendingIntent !== null) {
    const pi = sw.pendingIntent;
    if (pi.kind !== expectedKind) {
      throw new UserError(
        `--swap ${sw.file}: pending_intent.kind is "${pi.kind}", expected "${expectedKind}" for ${command}; refusing`
      );
    }
    if (!pi.lockIdBuf.equals(lockId)) {
      throw new UserError(
        `--swap ${sw.file}: pending_intent.lock_id_hex (${pi.lockIdHex}) disagrees with computed lock_id (${lockId.toString("hex")}); refusing`
      );
    }
    if (!pi.escrowPdaBuf.equals(escrowPdaBuf)) {
      throw new UserError(
        `--swap ${sw.file}: pending_intent.escrow_pda (${pi.escrowPdaB58}) disagrees with derived escrow_pda (${encodePubkey(escrowPdaBuf)}); refusing`
      );
    }
    if (timelock !== null && timelock !== undefined && pi.timelock !== timelock) {
      throw new UserError(
        `--swap ${sw.file}: pending_intent.timelock (${pi.timelock}) disagrees with timelock (${timelock}); refusing`
      );
    }
    return;
  }

  if (send) {
    if (!allowNoIntent) {
      throw new UserError(
        `--swap ${sw.file}: refusing ${command} --send without a matching pending_intent (kind "${expectedKind}") in swap file; run \`swap-cli sol intent set\` first or pass --allow-no-intent`
      );
    }
    if (Array.isArray(warnings)) {
      warnings.push(
        `WARNING [--allow-no-intent]: proceeding with ${command} --send without pending_intent recorded in ${sw.file}`
      );
    }
  }
}

function resolveClaimCutoffSecs(args, sw) {
  const defaultSecs =
    sw && Object.prototype.hasOwnProperty.call(SOL_PROFILE_CLAIM_CUTOFF_SECS, sw.profile)
      ? SOL_PROFILE_CLAIM_CUTOFF_SECS[sw.profile]
      : DEFAULT_CLAIM_CUTOFF_SECS;
  return parseSafeUint(
    "--claim-cutoff-secs",
    args.claimCutoffSecs !== undefined ? args.claimCutoffSecs : defaultSecs,
    { min: 0, max: 86_400 * 30 }
  );
}

function formatSwapSummary(sw) {
  if (!sw) return null;
  return {
    file: sw.file,
    role: sw.role,
    phase: sw.phase,
    profile: sw.profile,
    cluster: sw.cluster,
    asset: sw.asset,
    pendingIntentKind: sw.pendingIntent ? sw.pendingIntent.kind : null,
  };
}

function estimateTxFeeLamports(computeUnits, priorityFeeMicroLamports, numSigners = 1) {
  const base = BASE_TX_FEE_LAMPORTS * BigInt(numSigners);
  const priority =
    (BigInt(computeUnits) * priorityFeeMicroLamports + 999_999n) / 1_000_000n;
  return base + priority;
}

/**
 * Query live cluster rent-exemption floors for 0-byte System accounts, 165-byte SPL Token v1
 * accounts (vault/ATA), and 228-byte `LockAccount` escrows across all configured RPCs
 * (taking the conservative `max` per size via `getMinimumBalanceForRentExemption`).
 */
async function getClusterRentProfile(client, { commitment = "finalized" } = {}) {
  const [zeroByteRent, ataRent, escrowRent] = await Promise.all([
    client.getMinimumBalanceForRentExemption(0, { commitment }),
    client.getMinimumBalanceForRentExemption(SPL_TOKEN_ACCOUNT_SIZE, { commitment }),
    client.getMinimumBalanceForRentExemption(LOCK_ACCOUNT_SIZE, { commitment }),
  ]);
  if (
    typeof zeroByteRent !== "bigint" ||
    zeroByteRent <= 0n ||
    typeof ataRent !== "bigint" ||
    ataRent <= 0n ||
    typeof escrowRent !== "bigint" ||
    escrowRent <= 0n
  ) {
    throw new UserError(
      `invalid cluster rent profile returned by RPC (0B=${String(zeroByteRent)}, 165B=${String(ataRent)}, 228B=${String(escrowRent)})`
    );
  }
  return { zeroByteRent, ataRent, escrowRent };
}

/**
 * Enforce Solana's two-phase fee-payer rent-exemption rules BEFORE signing/broadcasting:
 * 1. `validate_fee_payer` deducts `feeLamports` BEFORE instruction execution:
 *    `balance >= feeLamports` AND `(balance - feeLamports === 0n || balance - feeLamports >= zeroByteRent)`.
 * 2. Post-transaction rent check after spending `spendLamports`:
 *    `balance >= spendLamports + feeLamports` AND `(rem === 0n || rem >= zeroByteRent)`.
 */
function assertFeePayerRentSafe(
  balance,
  spendLamports,
  feeLamports,
  label,
  zeroByteRent = SOLANA_RENT_EXEMPT_ZERO_BYTES
) {
  if (typeof zeroByteRent !== "bigint" || zeroByteRent <= 0n) {
    throw new UserError(`invalid zero-byte rent-exemption minimum: ${String(zeroByteRent)}`);
  }
  if (balance < feeLamports) {
    throw new UserError(
      `insufficient ${label} SOL balance for tx fee: have ${balance} lamports, need at least ${feeLamports}`
    );
  }
  const afterFee = balance - feeLamports;
  if (afterFee !== 0n && afterFee < zeroByteRent) {
    throw new UserError(
      `${label} post-fee SOL balance (${afterFee} lamports) is below rent-exemption minimum ${zeroByteRent} lamports (Solana validate_fee_payer would reject the transaction)`
    );
  }
  const totalNeeded = spendLamports + feeLamports;
  if (balance < totalNeeded) {
    throw new UserError(
      `insufficient ${label} SOL balance: have ${balance} lamports, need at least ${totalNeeded} (spend ${spendLamports} + fee ${feeLamports})`
    );
  }
  const rem = balance - totalNeeded;
  if (rem !== 0n && rem < zeroByteRent) {
    throw new UserError(
      `${label} post-tx SOL balance (${rem} lamports) is below rent-exemption minimum ${zeroByteRent} lamports (Solana rent-exemption check would reject the transaction)`
    );
  }
}

/**
 * Strip/redact `"Program data:"` log lines so `HtlcEvent::Claimed` secret bytes can NEVER leak
 * into stdout JSON or error outputs on `claim`.
 */
function redactProgramDataLogs(logs) {
  if (!Array.isArray(logs)) return [];
  return logs.map((line) =>
    /Program data:/i.test(String(line)) ? "Program data: <redacted>" : String(line)
  );
}

function sanitizeClaimErrorText(text) {
  return String(text || "").replace(/Program data:\s*\S+/gi, "Program data: <redacted>");
}

function resolveRpcEndpoints(cluster, args, env = {}) {
  const list = [];
  if (Array.isArray(args.rpcList) && args.rpcList.length > 0) {
    list.push(...args.rpcList);
  } else if (typeof args.rpc === "string" && args.rpc.trim().length > 0) {
    list.push(...args.rpc.split(",").map((s) => s.trim()).filter(Boolean));
  }
  if (typeof args.rpc2 === "string" && args.rpc2.trim().length > 0) {
    list.push(args.rpc2.trim());
  }
  if (typeof args.rpcFallback === "string" && args.rpcFallback.trim().length > 0) {
    list.push(args.rpcFallback.trim());
  }

  if (list.length === 0) {
    if (env.SOL_RPC_URLS && env.SOL_RPC_URLS.trim().length > 0) {
      list.push(...env.SOL_RPC_URLS.split(",").map((s) => s.trim()).filter(Boolean));
    } else {
      if (env.SOL_RPC_URL && env.SOL_RPC_URL.trim().length > 0) {
        list.push(env.SOL_RPC_URL.trim());
      }
      if (env.SOL_RPC_URL_2 && env.SOL_RPC_URL_2.trim().length > 0) {
        list.push(env.SOL_RPC_URL_2.trim());
      }
    }
  }

  if (list.length === 0) {
    return DEFAULT_RPC_ENDPOINTS[cluster].slice();
  }
  return list;
}

function resolveDevnetGenesisOverride(cluster, rawGenesisHash, profile = null) {
  if (profile === "sol-mainnet" || cluster === "mainnet-beta") {
    throw new UserError(
      "--genesis-hash is forbidden on mainnet-beta: Mainnet genesis hash is strictly pinned"
    );
  }
  const canonical = encodePubkey(parsePubkeyArg("--genesis-hash", String(rawGenesisHash)));
  if (canonical === MAINNET_GENESIS_HASH) {
    throw new UserError(
      "--genesis-hash cannot be set to MAINNET_GENESIS_HASH on non-mainnet clusters; use --cluster mainnet-beta"
    );
  }
  return canonical;
}

function buildRpcClient(
  ctx,
  args,
  cluster,
  { maxPriorityFeeMicroLamports, timeoutMs, warnings = null } = {}
) {
  let expectedGenesisHash;
  if (args.genesisHash !== undefined) {
    expectedGenesisHash = resolveDevnetGenesisOverride(cluster, args.genesisHash);
    if (Array.isArray(warnings)) {
      warnings.push(
        `WARNING: overriding expected devnet genesis hash with ${expectedGenesisHash} (devnet/local validator only)`
      );
    }
  }
  if (ctx && ctx.rpcClient) {
    return ctx.rpcClient;
  }
  const env = (ctx && ctx.env) || process.env;
  const allowSingleRpc = Boolean(args.allowSingleRpc);
  if (allowSingleRpc && cluster === "mainnet-beta") {
    throw new UserError(
      "--allow-single-rpc is forbidden on mainnet-beta: dual-RPC consensus (>= 2 distinct endpoints) is mandatory"
    );
  }
  const endpoints = resolveRpcEndpoints(cluster, args, env);
  const maxFee =
    maxPriorityFeeMicroLamports !== undefined
      ? maxPriorityFeeMicroLamports
      : DEFAULT_MAX_PRIORITY_FEE_MICRO_LAMPORTS;
  const defaultFee =
    DEFAULT_PRIORITY_FEE_MICRO_LAMPORTS <= maxFee
      ? DEFAULT_PRIORITY_FEE_MICRO_LAMPORTS
      : maxFee;

  try {
    const clientOpts = {
      endpoints,
      cluster,
      expectedGenesisHash,
      allowSingleRpc,
      fetchFn: ctx && ctx.fetchFn ? ctx.fetchFn : globalThis.fetch,
      defaultPriorityFeeMicroLamports: defaultFee,
      maxPriorityFeeMicroLamports: maxFee,
    };
    if (timeoutMs !== undefined) {
      clientOpts.timeoutMs = timeoutMs;
    }
    return createSolanaRpcClient(clientOpts);
  } catch (e) {
    throw new UserError(e.message);
  }
}

function parseFeeLimits(args) {
  const maxPriorityFee =
    args.maxPriorityFee !== undefined
      ? parseU64Arg("--max-priority-fee", args.maxPriorityFee)
      : DEFAULT_MAX_PRIORITY_FEE_MICRO_LAMPORTS;
  let explicitPriorityFee = null;
  if (args.priorityFee !== undefined) {
    explicitPriorityFee = parseU64Arg("--priority-fee", args.priorityFee);
    if (explicitPriorityFee > maxPriorityFee) {
      throw new UserError(
        `--priority-fee ${explicitPriorityFee} microLamports/CU exceeds --max-priority-fee cap ${maxPriorityFee}`
      );
    }
  }
  return { maxPriorityFee, explicitPriorityFee };
}

async function resolveInitialPriorityFee(client, explicitPriorityFee, maxPriorityFee, accounts) {
  if (explicitPriorityFee !== null) {
    return {
      microLamports: explicitPriorityFee,
      source: "explicit",
      estimate: null,
    };
  }
  const est = await client.getRecentPrioritizationFees(accounts);
  const clamped = est.microLamports > maxPriorityFee ? maxPriorityFee : est.microLamports;
  return {
    microLamports: clamped,
    source: est.capped || est.microLamports > maxPriorityFee ? "rpc-estimate-capped" : "rpc-estimate",
    estimate: {
      medianMicroLamports: est.medianMicroLamports.toString(),
      sampleCount: est.sampleCount,
      capMicroLamports: maxPriorityFee.toString(),
    },
  };
}

function bumpPriorityFee(currentFee, maxPriorityFee) {
  if (currentFee >= maxPriorityFee) return maxPriorityFee;
  const doubled = currentFee === 0n ? DEFAULT_PRIORITY_FEE_MICRO_LAMPORTS : currentFee * 2n;
  return doubled > maxPriorityFee ? maxPriorityFee : doubled;
}

const TRANSIENT_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const TRANSIENT_NET_CODES = new Set([
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

function isRetryableError(err) {
  if (!err) return false;
  if (err.name === "AbortError") return true;
  if (typeof err.httpStatus === "number" && TRANSIENT_HTTP_STATUSES.has(err.httpStatus)) {
    return true;
  }
  if (typeof err.code === "string" && TRANSIENT_NET_CODES.has(err.code)) {
    return true;
  }
  const msg = String(err.message || "");
  const txErr = err.transactionError ? JSON.stringify(err.transactionError) : "";
  const rpcErr = err.rpcError ? JSON.stringify(err.rpcError) : "";
  const simErr = err.simulation && err.simulation.err ? JSON.stringify(err.simulation.err) : "";
  const combined = `${msg} ${txErr} ${rpcErr} ${simErr}`;
  return /BlockhashNotFound|blockhash not found|block height exceeded|TransactionExpiredBlockheightExceeded|Timeout after \d+ms waiting for|status (429|500|502|503|504)\b|AbortError|aborted|ECONNRESET|ETIMEDOUT|ECONNREFUSED|fetch failed|network|rate limit|too many requests|temporarily unavailable/i.test(
    combined
  );
}

function isAlreadySettledHint(err) {
  if (!err) return false;
  const msg = String(err.message || "");
  const txErr = err.transactionError ? JSON.stringify(err.transactionError) : "";
  const rpcErr = err.rpcError ? JSON.stringify(err.rpcError) : "";
  const simErr = err.simulation && err.simulation.err ? JSON.stringify(err.simulation.err) : "";
  const combined = `${msg} ${txErr} ${rpcErr} ${simErr}`;
  return /AlreadyProcessed|AccountAlreadyInitialized|AccountInUse|LockAlreadyClaimed|LockAlreadyRefunded/i.test(
    combined
  );
}

/**
 * Two-stage settled-state checker for retry safety:
 * 1. Check `confirmed` first — if already settled at `confirmed`, NEVER resend a duplicate tx!
 * 2. Poll briefly for `finalized` when `targetCommitment === "finalized"`; return
 *    `{ settled: true, commitment: "finalized" }` once finalized, or
 *    `{ settled: true, commitment: "confirmed" }` if still confirmed at end of grace poll.
 */
function makeSettledChecker({
  client,
  programIdB58,
  lockId,
  targetCommitment,
  evalState,
  confirmTimeoutMs,
  confirmPollMs,
  sleepFn = defaultSleep,
}) {
  return async () => {
    const confirmedLock = await client.getEscrowLock(programIdB58, lockId, {
      commitment: "confirmed",
    });
    const confirmedEval = evalState(confirmedLock);
    if (!confirmedEval || !confirmedEval.settled) {
      return { settled: false };
    }

    if (targetCommitment !== "finalized") {
      return { settled: true, commitment: "confirmed" };
    }

    const graceMs = Math.min(confirmTimeoutMs || 15_000, 15_000);
    const pollInterval = confirmPollMs !== undefined ? confirmPollMs : DEFAULT_CONFIRM_POLL_MS;
    const deadline = Date.now() + graceMs;

    while (true) {
      try {
        const finalizedLock = await client.getEscrowLock(programIdB58, lockId, {
          commitment: "finalized",
        });
        const finEval = evalState(finalizedLock);
        if (finEval && finEval.settled) {
          return { settled: true, commitment: "finalized" };
        }
      } catch (e) {
        if (e instanceof UserError) throw e;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return { settled: true, commitment: "confirmed" };
      }
      await sleepFn(Math.min(pollInterval, remaining));
    }
  };
}

/**
 * Parse lock identifier from `--lock-id` and/or full lock params (`--sender`, `--receiver`,
 * `--asset`, `--amount-units`, `--lock-addr`, `--timelock`), enforcing strict consistency whenever
 * both are provided.
 */
function parseLockQuery(args, cluster) {
  const hasLockId = args.lockId !== undefined;
  const paramKeys = ["sender", "receiver", "asset", "amountUnits", "lockAddr", "timelock"];
  const presentParams = paramKeys.filter((k) => args[k] !== undefined);
  const hasAnyParam = presentParams.length > 0;
  const hasAllParams = presentParams.length === paramKeys.length;

  if (!hasLockId && !hasAllParams) {
    throw new UserError(
      "provide either --lock-id HEX or all 6 lock parameters (--sender, --receiver, --asset, --amount-units, --lock-addr, --timelock)"
    );
  }

  const parsedParams = {};
  if (args.sender !== undefined) {
    parsedParams.sender = parsePubkeyArg("--sender", args.sender);
  }
  if (args.receiver !== undefined) {
    parsedParams.receiver = parsePubkeyArg("--receiver", args.receiver);
  }
  if (args.asset !== undefined) {
    parsedParams.assetInfo = resolveAsset(cluster, args.asset);
    parsedParams.mint = parsedParams.assetInfo.mint;
  }
  if (args.amountUnits !== undefined) {
    parsedParams.amount = parseU64Arg("--amount-units", args.amountUnits, { min: 1n });
  }
  if (args.lockAddr !== undefined) {
    parsedParams.lockAddr = parseHex32("--lock-addr", args.lockAddr);
  }
  if (args.timelock !== undefined) {
    parsedParams.timelock = parsePositiveI64Arg("--timelock", args.timelock);
  }

  let derivedLockId = null;
  if (hasAllParams) {
    derivedLockId = computeLockId({
      sender: parsedParams.sender,
      receiver: parsedParams.receiver,
      mint: parsedParams.mint,
      amount: parsedParams.amount,
      lockAddr: parsedParams.lockAddr,
      timelock: parsedParams.timelock,
    });
  }

  let lockId;
  if (hasLockId) {
    lockId = parseHex32("--lock-id", args.lockId);
    if (derivedLockId !== null && !derivedLockId.equals(lockId)) {
      throw new UserError(
        `--lock-id ${lockId.toString("hex")} disagrees with lock_id derived from lock parameters (${derivedLockId.toString("hex")})`
      );
    }
  } else {
    lockId = derivedLockId;
  }

  return {
    lockId,
    lockIdHex: lockId.toString("hex"),
    parsedParams: hasAnyParam ? parsedParams : null,
  };
}

function assertLockMatchesParams(lock, parsedParams) {
  if (!parsedParams) return;
  if (parsedParams.sender && !lock.sender.equals(parsedParams.sender)) {
    throw new UserError(
      `--sender ${encodePubkey(parsedParams.sender)} disagrees with on-chain LockAccount.sender ${encodePubkey(lock.sender)}`
    );
  }
  if (parsedParams.receiver && !lock.receiver.equals(parsedParams.receiver)) {
    throw new UserError(
      `--receiver ${encodePubkey(parsedParams.receiver)} disagrees with on-chain LockAccount.receiver ${encodePubkey(lock.receiver)}`
    );
  }
  if (parsedParams.mint && !lock.mint.equals(parsedParams.mint)) {
    throw new UserError(
      `--asset mint ${encodePubkey(parsedParams.mint)} disagrees with on-chain LockAccount.mint ${encodePubkey(lock.mint)}`
    );
  }
  if (parsedParams.amount !== undefined && lock.amount !== parsedParams.amount) {
    throw new UserError(
      `--amount-units ${parsedParams.amount} disagrees with on-chain LockAccount.amount ${lock.amount}`
    );
  }
  if (parsedParams.lockAddr && !lock.lockAddr.equals(parsedParams.lockAddr)) {
    throw new UserError(
      `--lock-addr ${parsedParams.lockAddr.toString("hex")} disagrees with on-chain LockAccount.lockAddr ${lock.lockAddr.toString("hex")}`
    );
  }
  if (parsedParams.timelock !== undefined && lock.timelock !== parsedParams.timelock) {
    throw new UserError(
      `--timelock ${parsedParams.timelock} disagrees with on-chain LockAccount.timelock ${lock.timelock}`
    );
  }
}

function formatClock(clock) {
  return {
    slot: clock.slot,
    maxSlot: clock.maxSlot,
    slotSkew: clock.slotSkew,
    blockTime: clock.unixTimestamp,
    unixTimestamp: clock.unixTimestamp,
    minUnixTimestamp: clock.minUnixTimestamp ?? clock.unixTimestamp,
    maxUnixTimestamp: clock.maxUnixTimestamp ?? clock.unixTimestamp,
    timeSkew: clock.timeSkew,
  };
}

function formatProgramInfo(programInfo) {
  return {
    programId: programInfo.programIdB58,
    programDataAddress: programInfo.programDataAddressB58,
    slot: programInfo.slot.toString(),
    immutable: programInfo.immutable,
    upgradeAuthority: programInfo.upgradeAuthorityB58,
    warning: programInfo.warning,
  };
}

async function verifyProgramGate(client, programIdB58, cluster, commitment = "finalized") {
  // Always pin program immutability verification to "finalized" on mainnet-beta.
  const effectiveCommitment = cluster === "mainnet-beta" ? "finalized" : commitment;
  const info = await client.verifyProgramImmutable(programIdB58, {
    commitment: effectiveCommitment,
  });
  if (cluster === "mainnet-beta" && !info.immutable) {
    throw new UserError(
      `Refusing mutable HTLC program ${programIdB58} on mainnet-beta (upgradeAuthority=${info.upgradeAuthorityB58})`
    );
  }
  return info;
}

/**
 * Shared transaction execution & hardened blockhash-refresh / priority-fee retry ladder.
 *
 * Security behavior by mode:
 * - Dry-run `lock`/`refund`/`close` (`!send && !skipRemoteSimulation`):
 *   NEVER signs with private keys! Builds non-broadcastable dummy-signed tx (all-zero 64-byte
 *   signatures) and calls `simulateTransaction(..., { sigVerify: false, replaceRecentBlockhash: true })`.
 * - Dry-run `claim` (`!send && skipRemoteSimulation`):
 *   NEVER calls remote `simulateTransaction` or transmits `secret` to any RPC!
 * - `--send` for `lock`/`refund`/`close`:
 *   Signs with real keypair, runs `simulateTransaction(..., { sigVerify: true, replaceRecentBlockhash: false })`,
 *   broadcasts via parallel `sendTransaction`, confirms via `confirmSignature`.
 * - `--send` for `claim` (`send && skipRemoteSimulation`):
 *   Skips all-endpoints-must-pass `simulateTransaction` veto gate so one malicious RPC can NEVER
 *   read `secret` AND veto broadcast to the honest RPC; broadcasts directly in parallel via
 *   `sendTransaction(..., { skipSimulation: true })`.
 */
async function executeSignedTransaction(
  ctx,
  {
    client,
    send,
    feePayer,
    signers,
    buildInstructions,
    skipRemoteSimulation = false,
    redactSecretLogs = false,
    emitSignedTxOnDryRun = false,
    initialPriorityFee,
    maxPriorityFee,
    maxAttempts,
    confirmCommitment = "finalized",
    confirmTimeoutMs,
    confirmPollMs,
    checkSettledOnRetry,
    onBeforeRetry,
  }
) {
  let priorityFee = initialPriorityFee;

  // -------------------- DRY-RUN PATH (`!send`) --------------------
  if (!send) {
    const bh = await client.getLatestBlockhash({ commitment: "confirmed" });
    const instructions = buildInstructions({ priorityFeeMicroLamports: priorityFee });

    if (skipRemoteSimulation) {
      // Dry-run `claim`: NEVER transmit secret or live-signed tx to any remote RPC!
      const localTx = emitSignedTxOnDryRun
        ? signTransaction({
            feePayer,
            recentBlockhash: bh.blockhashBytes,
            instructions,
            signers,
          })
        : buildDummySignedTransaction({
            feePayer,
            recentBlockhash: bh.blockhashBytes,
            instructions,
          });

      const simSummary = {
        skipped: true,
        reason: "dry-run claim never transmits secret to remote RPCs",
      };

      return {
        dryRun: true,
        sent: false,
        confirmed: false,
        dummySigned: !emitSignedTxOnDryRun,
        signature: emitSignedTxOnDryRun ? localTx.signature : null,
        signed: localTx,
        simulation: simSummary,
        recentBlockhash: bh.blockhash,
        lastValidBlockHeight: bh.lastValidBlockHeight,
        priorityFeeMicroLamports: priorityFee.toString(),
        attempts: 1,
        attemptHistory: [
          {
            attempt: 1,
            signature: emitSignedTxOnDryRun ? localTx.signature : null,
            recentBlockhash: bh.blockhash,
            priorityFeeMicroLamports: priorityFee.toString(),
            outcome: "dry-run-local-verified",
          },
        ],
      };
    }

    // Dry-run `lock` / `refund` / `close`: build cryptographically NON-BROADCASTABLE
    // dummy-signed transaction (all-zero 64-byte signatures) and simulate with
    // `{ sigVerify: false, replaceRecentBlockhash: true }`.
    const dummy = buildDummySignedTransaction({
      feePayer,
      recentBlockhash: bh.blockhashBytes,
      instructions,
    });

    const sim = await client.simulateTransaction(dummy.base64, {
      commitment: "confirmed",
      sigVerify: false,
      replaceRecentBlockhash: true,
    });

    if (!sim.ok) {
      throw new UserError(
        `preflight simulation failed (refusing broadcast): ${JSON.stringify(sim.err)}`
      );
    }

    const simSummary = {
      ok: sim.ok,
      err: sim.err,
      unitsConsumed: sim.unitsConsumed,
      logs: redactSecretLogs ? redactProgramDataLogs(sim.logs) : sim.logs,
    };

    return {
      dryRun: true,
      sent: false,
      confirmed: false,
      dummySigned: true,
      signature: null,
      signed: dummy,
      simulation: simSummary,
      recentBlockhash: bh.blockhash,
      lastValidBlockHeight: bh.lastValidBlockHeight,
      priorityFeeMicroLamports: priorityFee.toString(),
      attempts: 1,
      attemptHistory: [
        {
          attempt: 1,
          signature: null,
          recentBlockhash: bh.blockhash,
          priorityFeeMicroLamports: priorityFee.toString(),
          outcome: "dry-run-dummy-simulated",
        },
      ],
    };
  }

  // -------------------- LIVE BROADCAST PATH (`--send`) --------------------
  const attemptsLog = [];
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1 && typeof onBeforeRetry === "function") {
      await onBeforeRetry({ attempt, priorityFeeMicroLamports: priorityFee });
    }

    let bh = null;
    let signed = null;
    let simSummary = null;

    try {
      bh = await client.getLatestBlockhash({ commitment: "confirmed" });
      const instructions = buildInstructions({ priorityFeeMicroLamports: priorityFee });
      signed = signTransaction({
        feePayer,
        recentBlockhash: bh.blockhashBytes,
        instructions,
        signers,
      });

      if (skipRemoteSimulation) {
        simSummary = {
          skipped: true,
          reason:
            "claim --send broadcasts directly in parallel without single-RPC simulateTransaction veto",
        };
      } else {
        const sim = await client.simulateTransaction(signed.base64, {
          commitment: "confirmed",
          sigVerify: true,
          replaceRecentBlockhash: false,
        });

        if (!sim.ok) {
          const simErr = new UserError(
            `preflight simulation failed (refusing broadcast): ${JSON.stringify(sim.err)}`
          );
          simErr.isSimulationFailure = true;
          simErr.simulation = sim;
          throw simErr;
        }

        simSummary = {
          ok: sim.ok,
          err: sim.err,
          unitsConsumed: sim.unitsConsumed,
          logs: redactSecretLogs ? redactProgramDataLogs(sim.logs) : sim.logs,
        };
      }

      const broadcastRes = await client.sendTransaction(signed.base64, {
        skipSimulation: true,
        preflightCommitment: "confirmed",
      });

      const confirmRes = await client.confirmSignature(broadcastRes.signature, {
        commitment: confirmCommitment,
        timeoutMs: confirmTimeoutMs,
        pollMs: confirmPollMs,
      });

      attemptsLog.push({
        attempt,
        signature: broadcastRes.signature,
        recentBlockhash: bh.blockhash,
        priorityFeeMicroLamports: priorityFee.toString(),
        outcome: "confirmed",
      });

      return {
        dryRun: false,
        sent: true,
        confirmed: true,
        confirmationCommitment: confirmRes.commitment,
        broadcastSuccessCount: broadcastRes.broadcastSuccessCount,
        broadcastErrors: (broadcastRes.errors || []).map((e) =>
          redactSecretLogs ? sanitizeClaimErrorText(e) : e
        ),
        signature: broadcastRes.signature,
        signed,
        simulation: simSummary,
        recentBlockhash: bh.blockhash,
        lastValidBlockHeight: bh.lastValidBlockHeight,
        priorityFeeMicroLamports: priorityFee.toString(),
        attempts: attempt,
        attemptHistory: attemptsLog,
      };
    } catch (err) {
      lastError = err;
      const rawErrMsg = err && err.message ? err.message : String(err);
      const safeErrMsg = redactSecretLogs ? sanitizeClaimErrorText(rawErrMsg) : rawErrMsg;

      attemptsLog.push({
        attempt,
        signature: signed ? signed.signature : null,
        recentBlockhash: bh ? bh.blockhash : null,
        priorityFeeMicroLamports: priorityFee.toString(),
        outcome: err && err.isSimulationFailure ? "simulation-failed" : "failed",
        error: safeErrMsg,
      });

      const retryable = isRetryableError(err);
      const alreadySettledHint = isAlreadySettledHint(err);
      const shouldCheckSettled =
        typeof checkSettledOnRetry === "function" &&
        (attempt > 1 || retryable || alreadySettledHint);

      if (shouldCheckSettled) {
        let settled = null;
        try {
          settled = await checkSettledOnRetry();
        } catch (stateErr) {
          if (stateErr instanceof UserError) {
            throw stateErr;
          }
          settled = null;
        }
        if (settled && settled.settled) {
          const candidateSigs = attemptsLog.map((a) => a.signature).filter(Boolean);
          // After attempt > 1, NEVER falsely claim the last attempt's signature won;
          // report signature: null with all candidate signatures preserved in attemptHistory!
          const reportedSig = attempt === 1 && candidateSigs.length === 1 ? candidateSigs[0] : null;
          return {
            dryRun: false,
            sent: true,
            confirmed: true,
            settledViaStateCheck: true,
            confirmationCommitment: settled.commitment || confirmCommitment,
            signature: reportedSig,
            signed,
            simulation: simSummary,
            recentBlockhash: bh ? bh.blockhash : null,
            lastValidBlockHeight: bh ? bh.lastValidBlockHeight : null,
            priorityFeeMicroLamports: priorityFee.toString(),
            attempts: attempt,
            attemptHistory: attemptsLog,
          };
        }
      }

      if ((err && err.isSimulationFailure && !retryable) || !retryable) {
        if (redactSecretLogs && err && err.message) {
          const sanitized = new UserError(safeErrMsg);
          throw sanitized;
        }
        throw err;
      }

      if (attempt >= maxAttempts) {
        break;
      }

      priorityFee = bumpPriorityFee(priorityFee, maxPriorityFee);
    }
  }

  const finalMsg = lastError ? lastError.message : "unknown error";
  throw new UserError(
    `transaction failed after ${maxAttempts} blockhash-refresh attempt(s): ${
      redactSecretLogs ? sanitizeClaimErrorText(finalMsg) : finalMsg
    }`
  );
}

function resolveConfirmTiming(ctx, args) {
  const timeoutMs =
    ctx && ctx.confirmTimeoutMs !== undefined
      ? ctx.confirmTimeoutMs
      : parseSafeUint(
          "--confirm-timeout-secs",
          args.confirmTimeoutSecs !== undefined
            ? args.confirmTimeoutSecs
            : DEFAULT_CONFIRM_TIMEOUT_SECS,
          { min: 1, max: 3600 }
        ) * 1000;
  const pollMs =
    ctx && ctx.confirmPollMs !== undefined
      ? ctx.confirmPollMs
      : parseSafeUint(
          "--confirm-poll-ms",
          args.confirmPollMs !== undefined ? args.confirmPollMs : DEFAULT_CONFIRM_POLL_MS,
          { min: 0, max: 60_000 }
        );
  return { confirmTimeoutMs: timeoutMs, confirmPollMs: pollMs };
}

/**
 * Shared snapshot formatter for `status` and `watch`.
 * Uses conservative `maxUnixTimestamp` for `secondsRemaining`/`claimCutoffReached` and
 * `minUnixTimestamp` for `refundReady`.
 */
function buildStatusSnapshot({
  cluster,
  commitment,
  claimCutoffSecs,
  lockIdHex,
  escrowPdaB58,
  programInfo,
  clock,
  lock,
  vaultSummary,
  mintSummary,
  warnings,
  printSecret,
  stderr,
}) {
  if (lock === null) {
    return {
      cluster,
      commitment,
      exists: false,
      lockId: lockIdHex,
      escrowPda: escrowPdaB58,
      program: formatProgramInfo(programInfo),
      consensusClock: formatClock(clock),
      status: null,
      secondsRemaining: null,
      claimCutoffSecs,
      claimCutoffReached: null,
      refundReady: null,
      preimageFound: false,
      revealedSecretHash: null,
      warnings,
    };
  }

  const assetInfo = lookupAssetByMint(cluster, lock.mint);
  const minNow = BigInt(clock.minUnixTimestamp ?? clock.unixTimestamp);
  const maxNow = BigInt(clock.maxUnixTimestamp ?? clock.unixTimestamp);
  const secondsRemaining = lock.timelock > maxNow ? Number(lock.timelock - maxNow) : 0;
  const claimCutoffTimestamp = lock.timelock - BigInt(claimCutoffSecs);
  const claimCutoffReached = maxNow >= lock.timelock || maxNow > claimCutoffTimestamp;
  const refundReady = minNow >= lock.timelock;

  let preimageFound = false;
  let revealedSecretHash = null;
  let revealedSecretHex = undefined;

  if (lock.status === LockStatus.Claimed) {
    const derivedAddr = poseidon2bAddrRaw(lock.revealedSecret);
    if (!crypto.timingSafeEqual(derivedAddr, lock.lockAddr)) {
      throw new UserError(
        "corrupt on-chain LockAccount: poseidon2bAddrRaw(revealed_secret) does not match lock.lockAddr"
      );
    }
    preimageFound = true;
    revealedSecretHash = sha256Hex(lock.revealedSecret);
    if (printSecret) {
      stderr.write(
        "warning: --print-secret writes the revealed swap secret to stdout; do not log or redirect it\n"
      );
      revealedSecretHex = lock.revealedSecret.toString("hex");
    }
  }

  const out = {
    cluster,
    commitment,
    exists: true,
    lockId: lockIdHex,
    escrowPda: lock.escrowPdaB58,
    escrowLamports: lock.lamports.toString(),
    program: formatProgramInfo(programInfo),
    consensusClock: formatClock(clock),
    status: lock.statusName,
    statusCode: lock.status,
    asset: assetInfo ? assetInfo.asset : null,
    symbol: assetInfo ? assetInfo.symbol : null,
    isNative: lock.isNative,
    sender: encodePubkey(lock.sender),
    receiver: encodePubkey(lock.receiver),
    mint: encodePubkey(lock.mint),
    lockAddr: lock.lockAddr.toString("hex"),
    amountUnits: lock.amount.toString(),
    amount: assetInfo ? formatUnits(lock.amount, assetInfo.decimals) : null,
    timelock: lock.timelock.toString(),
    rentLamports: lock.rentLamports.toString(),
    secondsRemaining,
    claimCutoffSecs,
    claimCutoffTimestamp: claimCutoffTimestamp.toString(),
    claimCutoffReached,
    refundReady,
    vault: vaultSummary,
    mintState: mintSummary,
    preimageFound,
    revealedSecretHash,
    warnings,
  };

  if (revealedSecretHex !== undefined) {
    out.revealedSecret = revealedSecretHex;
  }

  return out;
}

// ------------------------------------------------------------------ Commands

/**
 * 1. `keygen`: generate a fresh Ed25519 Solana CLI 64-byte JSON keypair with mode 0600 (`--out FILE`),
 * or emit `{ address, seedHex }` over a non-TTY non-file pipe (`--stdout`) for `swap-cli sol solkey new`.
 * Refuses to overwrite existing file unless `--force`; with `--force`, writes to a `0600` temp
 * file in the same directory and `renameSync`s atomically (zero POSIX `0644` TOCTOU window).
 * NEVER prints private key bytes when using `--out`.
 */
async function keygen(ctx, args) {
  const fsMod = (ctx && ctx.fs) || nodeFs;
  const stderr = (ctx && ctx.stderr) || process.stderr;

  if (args.stdout) {
    if (args.out !== undefined) {
      throw new UserError("refusing both --out and --stdout on keygen: choose one");
    }
    if (args.force) {
      throw new UserError("--force is only valid with --out FILE, not --stdout");
    }
    const stdoutObj = (ctx && ctx.stdout) || process.stdout;
    const stdoutIsTTY =
      ctx && ctx.stdoutIsTTY !== undefined ? Boolean(ctx.stdoutIsTTY) : Boolean(stdoutObj.isTTY);
    if (stdoutIsTTY) {
      throw new UserError(
        "keygen --stdout contains sensitive Ed25519 private seed and stdout is a terminal; pipe it (refusing to print raw key to a terminal)"
      );
    }
    assertStdoutNotFile(
      resolveStdoutStat(ctx),
      "keygen --stdout output (contains Ed25519 private seed)"
    );
    const kp = generateKeypair();
    try {
      const addressB58 = encodePubkey(kp.publicKey32);
      const seedHex = kp.secretKey32.toString("hex");
      stderr.write(
        "warning: keygen --stdout writes a raw Ed25519 seed to stdout; pipe it into swap-cli sol solkey new and never log or redirect it\n"
      );
      return {
        address: addressB58,
        seedHex,
      };
    } finally {
      zeroizeKeypair(kp);
    }
  }

  const outPath = path.resolve(need(args, "out"));
  const force = Boolean(args.force);

  if (!force && fsMod.existsSync(outPath)) {
    throw new UserError(
      `refusing to overwrite existing key file ${outPath} (pass --force to overwrite)`
    );
  }

  const kp = generateKeypair();
  let addressB58;
  try {
    addressB58 = encodePubkey(kp.publicKey32);
    const payload = JSON.stringify(Array.from(kp.keypair64)) + "\n";

    const dir = path.dirname(outPath);
    fsMod.mkdirSync(dir, { recursive: true });

    if (force) {
      const tmpName = `.${path.basename(outPath)}.tmp-${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
      const tmpPath = path.join(dir, tmpName);
      try {
        fsMod.writeFileSync(tmpPath, payload, { flag: "wx", mode: 0o600 });
        if (typeof fsMod.chmodSync === "function") {
          fsMod.chmodSync(tmpPath, 0o600);
        }
        fsMod.renameSync(tmpPath, outPath);
      } catch (e) {
        try {
          if (typeof fsMod.unlinkSync === "function" && fsMod.existsSync(tmpPath)) {
            fsMod.unlinkSync(tmpPath);
          }
        } catch {
          // best-effort temp cleanup
        }
        throw e;
      }
    } else {
      try {
        fsMod.writeFileSync(outPath, payload, { flag: "wx", mode: 0o600 });
      } catch (e) {
        if (e && e.code === "EEXIST") {
          throw new UserError(
            `refusing to overwrite existing key file ${outPath} (pass --force to overwrite)`
          );
        }
        throw e;
      }
      if (typeof fsMod.chmodSync === "function") {
        fsMod.chmodSync(outPath, 0o600);
      }
    }
  } finally {
    zeroizeKeypair(kp);
  }

  return {
    address: addressB58,
    outPath,
  };
}

/**
 * 2. `address`: validate Solana keypair (`--key FILE` or `--key-stdin`) and return Base58 public key,
 * optionally asserting exact equality with `--expect BASE58`.
 */
async function address(ctx, args) {
  const fsMod = (ctx && ctx.fs) || nodeFs;
  let expectedBuf = null;
  let expectedB58 = null;
  if (args.expect !== undefined) {
    expectedBuf = parsePubkeyArg("--expect", args.expect);
    expectedB58 = encodePubkey(expectedBuf);
  }

  const { kp, source, keyPath } = await resolveKeypair(ctx, args, fsMod);
  let derivedB58;
  try {
    derivedB58 = encodePubkey(kp.publicKey32);
    if (expectedBuf !== null && !crypto.timingSafeEqual(kp.publicKey32, expectedBuf)) {
      throw new UserError(
        `address mismatch: derived pubkey ${derivedB58} does not match --expect ${expectedB58}`
      );
    }
  } finally {
    zeroizeKeypair(kp);
  }

  const out =
    source === "file"
      ? { address: derivedB58, keyPath }
      : { address: derivedB58, keySource: "stdin" };
  if (expectedB58 !== null) {
    out.expected = expectedB58;
    out.matched = true;
  }
  return out;
}

// ------------------------------------------------------------------ Domain-Locked Handover Signing & Verification

/**
 * Strict domain gate for Solana handover Ed25519 signing & verification.
 *
 * SECURITY: NEVER allow `sign-message` to become an arbitrary message or Solana transaction
 * signing oracle! Only these two exact multi-line UTF-8 handover tuples are accepted:
 *
 *   1) `no1d-swap-sol-v1 addresses\n<64-hex offer>\n<64-hex take>\n<o1... bob_noid>\n<base58 bob_sender>` (5 lines)
 *   2) `no1d-swap-sol-v1 checked\n<64-hex offer>\n<64-hex take>\n<64-hex digest>` (4 lines)
 *
 * Enforces:
 *   - UTF-8 string, 1..=512 bytes
 *   - Printable ASCII (`0x20..=0x7e`) and LF (`0x0a`) ONLY — rejects NUL, CR, TAB, ESC, DEL, and all binary/non-ASCII bytes
 *   - Exact domain header (`no1d-swap-sol-v1 addresses` or `no1d-swap-sol-v1 checked`)
 *   - Exact line count (no trailing newline, no extra lines) and strict per-field format validation
 */
function validateSolHandoverMessage(text) {
  if (typeof text !== "string") {
    throw new UserError("refusing handover message: expected a UTF-8 string");
  }
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length === 0) {
    throw new UserError("refusing handover message: empty message");
  }
  if (bytes.length > SOL_HANDOVER_MAX_BYTES) {
    throw new UserError(
      `refusing handover message: ${bytes.length} bytes exceeds maximum allowed ${SOL_HANDOVER_MAX_BYTES} bytes`
    );
  }
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b !== 0x0a && (b < 0x20 || b > 0x7e)) {
      throw new UserError(
        `refusing handover message: forbidden control or non-ASCII byte (0x${b.toString(16).padStart(2, "0")}) at offset ${i}; only printable ASCII and \\n are permitted`
      );
    }
  }
  if (
    !text.startsWith(`${SOL_HANDOVER_DOMAIN_ADDRESSES}\n`) &&
    !text.startsWith(`${SOL_HANDOVER_DOMAIN_CHECKED}\n`)
  ) {
    throw new UserError(
      `refusing handover message: must start with "${SOL_HANDOVER_DOMAIN_ADDRESSES}\\n" or "${SOL_HANDOVER_DOMAIN_CHECKED}\\n" (domain-locked; arbitrary messages and Solana transactions are never signed)`
    );
  }

  const lines = text.split("\n");
  if (lines[0] === SOL_HANDOVER_DOMAIN_ADDRESSES) {
    if (lines.length !== 5) {
      throw new UserError(
        `refusing handover message (addresses): expected exactly 5 lines, got ${lines.length}`
      );
    }
    const [, offer, take, bobNoid, bobSender] = lines;
    if (!SOL_HANDOVER_HEX64_RE.test(offer)) {
      throw new UserError(
        "refusing handover message (addresses): line 2 (offer) must be 64 lowercase hex characters"
      );
    }
    if (!SOL_HANDOVER_HEX64_RE.test(take)) {
      throw new UserError(
        "refusing handover message (addresses): line 3 (take) must be 64 lowercase hex characters"
      );
    }
    if (!SOL_HANDOVER_NOID_RE.test(bobNoid)) {
      throw new UserError(
        "refusing handover message (addresses): line 4 (bob_noid) must be a valid Parano1d o1... address"
      );
    }
    if (bobSender.trim() !== bobSender) {
      throw new UserError(
        "refusing handover message (addresses): line 5 (bob_sender) must not contain leading or trailing whitespace"
      );
    }
    let bobSenderBuf;
    try {
      bobSenderBuf = decodePubkey(bobSender);
    } catch {
      throw new UserError(
        "refusing handover message (addresses): line 5 (bob_sender) must be a valid canonical Base58 Solana pubkey"
      );
    }
    for (const reserved of RESERVED_PARTY_PUBKEYS) {
      if (bobSenderBuf.equals(reserved)) {
        throw new UserError(
          "refusing handover message (addresses): line 5 (bob_sender) must not be a reserved Solana program or mint pubkey"
        );
      }
    }
    if (!isOnEd25519Curve(bobSenderBuf)) {
      throw new UserError(
        "refusing handover message (addresses): line 5 (bob_sender) must lie on the Ed25519 curve (off-curve PDAs refused)"
      );
    }
    return {
      purpose: "addresses",
      domain: SOL_HANDOVER_DOMAIN_ADDRESSES,
      offer,
      take,
      bobNoid,
      bobSender,
      bytes,
      sha256: sha256Hex(bytes),
    };
  }

  if (lines[0] === SOL_HANDOVER_DOMAIN_CHECKED) {
    if (lines.length !== 4) {
      throw new UserError(
        `refusing handover message (checked): expected exactly 4 lines, got ${lines.length}`
      );
    }
    const [, offer, take, digest] = lines;
    if (!SOL_HANDOVER_HEX64_RE.test(offer)) {
      throw new UserError(
        "refusing handover message (checked): line 2 (offer) must be 64 lowercase hex characters"
      );
    }
    if (!SOL_HANDOVER_HEX64_RE.test(take)) {
      throw new UserError(
        "refusing handover message (checked): line 3 (take) must be 64 lowercase hex characters"
      );
    }
    if (!SOL_HANDOVER_HEX64_RE.test(digest)) {
      throw new UserError(
        "refusing handover message (checked): line 4 (digest) must be 64 lowercase hex characters"
      );
    }
    return {
      purpose: "checked",
      domain: SOL_HANDOVER_DOMAIN_CHECKED,
      offer,
      take,
      digest,
      bytes,
      sha256: sha256Hex(bytes),
    };
  }

  throw new UserError(
    `refusing handover message: unsupported domain header (expected "${SOL_HANDOVER_DOMAIN_ADDRESSES}" or "${SOL_HANDOVER_DOMAIN_CHECKED}")`
  );
}

/**
 * RFC 8032 canonical Ed25519 signature scalar check: 64 bytes and little-endian `S < L`.
 */
function isCanonicalEd25519Signature(sig64) {
  if (!(sig64 instanceof Uint8Array) || sig64.length !== 64) {
    return false;
  }
  let s = 0n;
  for (let i = 63; i >= 32; i--) {
    s = (s << 8n) | BigInt(sig64[i]);
  }
  return s < ED25519_L;
}

/**
 * Pure domain-locked Ed25519 handover message signer.
 * Enforces `validateSolHandoverMessage(text)` BEFORE touching key material, self-verifies the
 * produced signature against the derived pubkey, and zeroes temporary secret buffers in `finally`.
 *
 * @param {string} text
 * @param {{ secretKey32: Uint8Array, publicKey32?: Uint8Array } | Uint8Array} keypairOrSeed
 * @returns {{ ok: true, signer: string, signature: string }}
 */
function signHandoverMessage(text, keypairOrSeed) {
  const parsed = validateSolHandoverMessage(text);

  let rawSeed;
  let claimedPub = null;
  if (keypairOrSeed instanceof Uint8Array) {
    rawSeed = keypairOrSeed;
  } else if (
    keypairOrSeed &&
    typeof keypairOrSeed === "object" &&
    keypairOrSeed.secretKey32 instanceof Uint8Array
  ) {
    rawSeed = keypairOrSeed.secretKey32;
    if (keypairOrSeed.publicKey32 !== undefined) {
      claimedPub = keypairOrSeed.publicKey32;
    }
  } else {
    throw new UserError(
      "invalid Ed25519 signing key: expected keypair object or 32-byte seed (key material not shown)"
    );
  }
  if (rawSeed.length !== 32) {
    throw new UserError(
      "invalid Ed25519 signing seed: expected exactly 32 bytes (key material not shown)"
    );
  }

  const seed32 = Buffer.from(rawSeed);
  let derived = null;
  try {
    if (seed32.every((b) => b === 0)) {
      throw new UserError("refusing all-zero Ed25519 seed (key material not shown)");
    }
    derived = keypairFromSeed(seed32);
    if (claimedPub !== null) {
      if (
        !(claimedPub instanceof Uint8Array) ||
        claimedPub.length !== 32 ||
        !crypto.timingSafeEqual(claimedPub, derived.publicKey32)
      ) {
        throw new UserError(
          "keypair publicKey32 does not match derived pubkey for seed (key material not shown)"
        );
      }
    }
    const signer = encodePubkey(derived.publicKey32);
    if (parsed.purpose === "addresses" && parsed.bobSender !== signer) {
      throw new UserError(
        `refusing handover message (addresses): signing key ${signer} does not match claimed bob_sender ${parsed.bobSender}`
      );
    }
    const sig64 = signEd25519(parsed.bytes, derived.secretKey32);
    if (
      !isCanonicalEd25519Signature(sig64) ||
      !verifyEd25519(parsed.bytes, sig64, derived.publicKey32)
    ) {
      throw new Error("internal error: generated Ed25519 signature failed self-verification");
    }
    return {
      ok: true,
      signer,
      signature: `0x${sig64.toString("hex")}`,
    };
  } finally {
    seed32.fill(0);
    zeroizeKeypair(derived);
  }
}

/**
 * Pure, read-only, key-free Ed25519 handover message verifier.
 * Re-validates `validateSolHandoverMessage(text)` (fail closed) and verifies canonical Ed25519
 * signature against `signerB58`. Never throws on invalid inputs; returns `{ ok, valid, ... }`.
 *
 * @param {string} text
 * @param {string} signerB58
 * @param {string} signatureHex
 * @returns {{ ok: true, valid: true, signer: string } | { ok: false, valid: false, error: string }}
 */
function verifyHandoverMessage(text, signerB58, signatureHex) {
  let parsed;
  try {
    parsed = validateSolHandoverMessage(text);
  } catch (e) {
    return {
      ok: false,
      valid: false,
      error: e && typeof e.message === "string" ? e.message : "invalid handover message",
    };
  }

  if (typeof signerB58 !== "string" || signerB58.length === 0 || signerB58.trim() !== signerB58) {
    return {
      ok: false,
      valid: false,
      error: "invalid signer: must be a canonical Base58 Solana pubkey without whitespace",
    };
  }
  let signer32;
  try {
    signer32 = decodePubkey(signerB58);
  } catch {
    return {
      ok: false,
      valid: false,
      error: "invalid signer: must be a canonical Base58 32-byte Solana pubkey",
    };
  }
  for (const reserved of RESERVED_PARTY_PUBKEYS) {
    if (signer32.equals(reserved)) {
      return {
        ok: false,
        valid: false,
        error: "invalid signer: reserved Solana program or mint pubkey refused",
      };
    }
  }
  if (!isOnEd25519Curve(signer32)) {
    return {
      ok: false,
      valid: false,
      error: "invalid signer: pubkey does not lie on the Ed25519 curve",
    };
  }
  const signerCanonical = encodePubkey(signer32);
  if (parsed.purpose === "addresses" && parsed.bobSender !== signerCanonical) {
    return {
      ok: false,
      valid: false,
      error: "invalid signer: signer pubkey does not match claimed bob_sender in addresses message",
    };
  }

  if (typeof signatureHex !== "string" || !SOL_HANDOVER_SIG_RE.test(signatureHex)) {
    return {
      ok: false,
      valid: false,
      error: "invalid signature: must be 0x followed by exactly 128 hex characters (64 bytes)",
    };
  }
  const sig64 = Buffer.from(signatureHex.slice(2), "hex");
  if (!isCanonicalEd25519Signature(sig64)) {
    return {
      ok: false,
      valid: false,
      error: "invalid signature: non-canonical Ed25519 signature scalar (S >= L)",
    };
  }

  const verified = verifyEd25519(parsed.bytes, sig64, signer32);
  if (!verified) {
    return {
      ok: false,
      valid: false,
      error: "Ed25519 signature verification failed",
    };
  }
  return {
    ok: true,
    valid: true,
    signer: signerCanonical,
  };
}

function decodeStrictAsciiMessageBytes(buf, label) {
  if (!(buf instanceof Uint8Array) || buf.length === 0) {
    throw new UserError(`${label}: empty message`);
  }
  if (buf.length > SOL_HANDOVER_MAX_BYTES) {
    throw new UserError(
      `${label}: ${buf.length} bytes exceeds maximum allowed ${SOL_HANDOVER_MAX_BYTES} bytes`
    );
  }
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b !== 0x0a && (b < 0x20 || b > 0x7e)) {
      throw new UserError(
        `${label}: forbidden control or non-ASCII byte (0x${b.toString(16).padStart(2, "0")}) at offset ${i}; only printable ASCII and \\n are permitted`
      );
    }
  }
  return Buffer.from(buf).toString("utf8");
}

function countMessageSources(args) {
  let n = 0;
  if (args.message !== undefined) n++;
  if (args.messageHex !== undefined) n++;
  if (args.messageFile !== undefined) n++;
  if (args.messageStdin === true) n++;
  return n;
}

async function readHandoverMessageArg(ctx, args, fsMod = nodeFs) {
  const count = countMessageSources(args);
  if (count === 0) {
    throw new UserError(
      "missing message: provide exactly one of --message, --message-hex, --message-file, or --message-stdin"
    );
  }
  if (count > 1) {
    throw new UserError(
      "provide exactly one of --message, --message-hex, --message-file, or --message-stdin"
    );
  }
  if (args.message !== undefined) {
    return String(args.message);
  }
  if (args.messageHex !== undefined) {
    const raw = String(args.messageHex);
    if (!/^0x([0-9a-fA-F]{2})+$/.test(raw)) {
      throw new UserError(
        "--message-hex must be 0x followed by non-empty whole bytes in hex"
      );
    }
    const byteLen = (raw.length - 2) / 2;
    if (byteLen > SOL_HANDOVER_MAX_BYTES) {
      throw new UserError(
        `--message-hex is ${byteLen} bytes; exceeds maximum allowed ${SOL_HANDOVER_MAX_BYTES} bytes`
      );
    }
    const buf = Buffer.from(raw.slice(2), "hex");
    return decodeStrictAsciiMessageBytes(buf, "--message-hex");
  }
  if (args.messageFile !== undefined) {
    const resolved = path.resolve(String(args.messageFile));
    if (!fsMod.existsSync(resolved)) {
      throw new UserError(`message file not found: ${resolved}`);
    }
    let st;
    try {
      st = fsMod.statSync(resolved);
    } catch {
      throw new UserError(`unable to stat message file: ${resolved}`);
    }
    if (!st || typeof st.isFile !== "function" || !st.isFile()) {
      throw new UserError(`--message-file is not a regular file: ${resolved}`);
    }
    if (st.size > SOL_HANDOVER_MAX_BYTES) {
      throw new UserError(
        `--message-file (${st.size} bytes) exceeds maximum allowed ${SOL_HANDOVER_MAX_BYTES} bytes`
      );
    }
    let buf;
    try {
      buf = fsMod.readFileSync(resolved);
    } catch {
      throw new UserError(`unable to read message file: ${resolved}`);
    }
    return decodeStrictAsciiMessageBytes(buf, "--message-file");
  }
  return readStdinLimited(ctx, {
    maxBytes: SOL_HANDOVER_MAX_BYTES,
    label: "message",
    ttyMessage:
      "refusing interactive TTY stdin for --message-stdin: pipe message on non-TTY stdin or pass --message / --message-hex / --message-file",
  });
}

/**
 * `sign-message`: offline, domain-locked Ed25519 handover message signing.
 * Accepts `--keypair-stdin` (preferred zero-disk pipe from `swap-cli sol solkey emit`) /
 * `--key-stdin` OR `--keypair` / `--key` / `--key-file`, plus exactly one of
 * `--message`, `--message-hex`, `--message-file`, or `--message-stdin`.
 * Never signs arbitrary text or Solana transactions; zeroes keypair in `finally`.
 */
async function signMessage(ctx, args) {
  const fsMod = (ctx && ctx.fs) || nodeFs;
  const hasKeyFile =
    args.key !== undefined || args.keyFile !== undefined || args.keypair !== undefined;
  const hasKeyStdin = Boolean(args.keyStdin);
  const hasKeypairStdin = Boolean(args.keypairStdin);
  if (hasKeyStdin && hasKeypairStdin) {
    throw new UserError(
      "refusing both --key-stdin and --keypair-stdin: provide only one stdin key flag"
    );
  }
  const usesStdinKey = hasKeyStdin || hasKeypairStdin;
  if (usesStdinKey && hasKeyFile) {
    throw new UserError(
      "refusing both key file and stdin key flag: provide exactly one key source"
    );
  }
  if (!usesStdinKey && !hasKeyFile) {
    throw new UserError(
      "missing required key source: pass --keypair-stdin (preferred) or --keypair FILE"
    );
  }
  if (usesStdinKey && args.messageStdin === true) {
    throw new UserError(
      "refusing --keypair-stdin/--key-stdin with --message-stdin: key and message must NEVER both be read from stdin"
    );
  }

  // Enforce strict domain gate BEFORE reading or loading any private key!
  const messageText = await readHandoverMessageArg(ctx, args, fsMod);
  validateSolHandoverMessage(messageText);

  const { kp } = await resolveKeypair(ctx, args, fsMod);
  try {
    return signHandoverMessage(messageText, kp);
  } finally {
    zeroizeKeypair(kp);
  }
}

/**
 * `verify-message`: 100% read-only, offline, key-free Ed25519 handover message verification.
 * Accepts `--signer <base58>`, `--signature <0x+128hex>`, and one of `--message`,
 * `--message-hex`, `--message-file`, or `--message-stdin`.
 */
async function verifyMessage(ctx, args) {
  const fsMod = (ctx && ctx.fs) || nodeFs;
  if (args.signer === undefined) {
    throw new UserError("missing required --signer <base58 pubkey>");
  }
  if (args.signature === undefined) {
    throw new UserError("missing required --signature <0x + 128 hex>");
  }
  const msgSourceCount = countMessageSources(args);
  if (msgSourceCount === 0) {
    throw new UserError(
      "missing message: provide exactly one of --message, --message-hex, --message-file, or --message-stdin"
    );
  }
  if (msgSourceCount > 1) {
    throw new UserError(
      "provide exactly one of --message, --message-hex, --message-file, or --message-stdin"
    );
  }

  let messageText;
  try {
    messageText = await readHandoverMessageArg(ctx, args, fsMod);
  } catch (e) {
    return {
      ok: false,
      valid: false,
      error: e && typeof e.message === "string" ? e.message : "invalid handover message",
    };
  }
  return verifyHandoverMessage(messageText, String(args.signer), String(args.signature));
}

/**
 * 3. `balance`: dual-RPC SOL lamport balance + optional SPL USDT/USDC ATA balance & frozen status.
 */
async function balance(ctx, args) {
  const fsMod = (ctx && ctx.fs) || nodeFs;
  const env = (ctx && ctx.env) || process.env;
  const cluster = normalizeCluster(args.cluster, env);
  const warnings = [];
  const commitment = resolveCommitment(cluster, args.commitment, warnings);

  let targetBuf;
  if (args.address !== undefined) {
    targetBuf = parsePubkeyArg("--address", args.address);
  } else if (args.key !== undefined || args.keyFile !== undefined) {
    const kp = loadKeypair(resolveKeyPathArg(args), fsMod);
    try {
      targetBuf = Buffer.from(kp.publicKey32);
    } finally {
      zeroizeKeypair(kp);
    }
  } else {
    throw new UserError("provide --address BASE58 (or positional address or --key FILE)");
  }
  const targetB58 = encodePubkey(targetBuf);

  let assetInfo = null;
  if (args.asset !== undefined) {
    assetInfo = resolveAsset(cluster, args.asset);
  }

  const client = buildRpcClient(ctx, args, cluster, { warnings });
  const bal = await client.getBalance(targetB58, { commitment });

  const result = {
    cluster,
    address: targetB58,
    solLamports: bal.lamports.toString(),
    sol: formatUnits(bal.lamports, 9),
    commitment,
    warnings,
  };

  if (assetInfo && !assetInfo.isNative) {
    const { pubkey: ataBuf } = findAssociatedTokenAddressSync(targetBuf, assetInfo.mint);
    const ataB58 = encodePubkey(ataBuf);
    const [taState, mintState] = await Promise.all([
      client.getSplAccountState(ataB58, { commitment }),
      client.getSplMintState(assetInfo.mintB58, { commitment }),
    ]);

    if (taState && taState.isFrozen) {
      warnings.push(
        `CRITICAL: ${assetInfo.symbol} ATA ${ataB58} is FROZEN (transfers will fail on-chain)`
      );
    }
    if (mintState && mintState.hasFreezeAuthority) {
      warnings.push(
        `WARNING: ${assetInfo.symbol} mint ${assetInfo.mintB58} has active freezeAuthority ${mintState.freezeAuthorityB58}`
      );
    }

    result.token = {
      asset: assetInfo.asset,
      symbol: assetInfo.symbol,
      mint: assetInfo.mintB58,
      decimals: assetInfo.decimals,
      ata: ataB58,
      exists: taState !== null,
      amountUnits: taState ? taState.amount.toString() : "0",
      amount: formatUnits(taState ? taState.amount : 0n, assetInfo.decimals),
      state: taState ? taState.stateName : "Missing",
      isFrozen: taState ? taState.isFrozen : false,
      mintFreezeAuthority: mintState ? mintState.freezeAuthorityB58 : null,
      stablecoinIssuerFreezeRisk: Boolean(mintState && mintState.hasFreezeAuthority),
    };
  }

  return result;
}

function isLoopbackHostname(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/\.+$/, "");
  return h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
}

function toNonNegBigInt(name, raw) {
  if (typeof raw === "bigint") {
    if (raw < 0n) throw new UserError(`${name} must be a non-negative integer`);
    return raw;
  }
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new UserError(`${name} must be a non-negative safe integer`);
    }
    return BigInt(raw);
  }
  if (typeof raw === "string") {
    const s = raw.trim();
    if (!/^\d+$/.test(s)) {
      throw new UserError(`${name} must be a non-negative base-10 integer`);
    }
    return BigInt(s);
  }
  throw new UserError(`${name} must be a non-negative integer or BigInt`);
}

/**
 * Pure exact-BigInt deposit & rent planner for Solana HTLC swaps (100% read-only, zero I/O).
 *
 * Formulas (all exact BigInt lamports / token base units):
 * - Bob (SOL): swap_amount + escrowRent + txFee + zeroByteRent (0 if escrowAlreadyLocked)
 * - Bob (USDC/USDT): token = swap_amount; SOL = escrowRent + ataRent + txFee + zeroByteRent (0 if escrowAlreadyLocked)
 * - Alice (SOL): SOL = txFee + zeroByteRent (validates fee-payer rent safety before Claim)
 * - Alice (USDC/USDT): SOL = (ataExists ? 0 : ataRent) + txFee + zeroByteRent
 */
function computeDepositPlan(input) {
  if (!input || typeof input !== "object") {
    throw new UserError("computeDepositPlan requires an options object");
  }
  const role = String(input.role || "").trim().toLowerCase();
  if (role !== "bob" && role !== "alice") {
    throw new UserError(`invalid role "${role}": expected "bob" or "alice"`);
  }
  const asset = String(input.asset || "").trim().toLowerCase();
  if (asset !== "sol" && asset !== "usdc" && asset !== "usdt") {
    throw new UserError(`invalid asset "${asset}": expected "sol", "usdc", or "usdt"`);
  }
  const isNative = asset === "sol";
  const symbol = asset.toUpperCase();
  const decimals = Number.isInteger(input.decimals) ? input.decimals : isNative ? 9 : 6;
  const cluster = input.cluster ? String(input.cluster) : DEFAULT_CLUSTER;
  const depositAddress =
    typeof input.depositAddress === "string" ? input.depositAddress : null;

  const swapAmount = toNonNegBigInt("swapAmountUnits", input.swapAmountUnits ?? 0n);
  const solBalance = toNonNegBigInt("solBalanceLamports", input.solBalanceLamports ?? 0n);
  const tokenBalance = isNative
    ? 0n
    : toNonNegBigInt("tokenBalanceUnits", input.tokenBalanceUnits ?? 0n);
  const zeroByteRent = toNonNegBigInt(
    "zeroByteRent",
    input.zeroByteRent !== undefined ? input.zeroByteRent : SOLANA_RENT_EXEMPT_ZERO_BYTES
  );
  const escrowRent = toNonNegBigInt(
    "escrowRent",
    input.escrowRent !== undefined ? input.escrowRent : ESCROW_RENT_LAMPORTS
  );
  const ataRent = toNonNegBigInt(
    "ataRent",
    input.ataRent !== undefined ? input.ataRent : ATA_RENT_LAMPORTS
  );
  const txFee = toNonNegBigInt("txFeeLamports", input.txFeeLamports ?? BASE_TX_FEE_LAMPORTS);

  const escrowAlreadyLocked = Boolean(input.escrowAlreadyLocked);
  const ataExists = isNative ? null : Boolean(input.ataExists);
  const ataFrozen = isNative ? false : Boolean(input.ataFrozen);
  const warnings = Array.isArray(input.warnings) ? input.warnings.slice() : [];

  let solRequired = 0n;
  let tokenRequired = 0n;
  const breakdown = [];
  const addLine = (label, lamports) => {
    breakdown.push({
      label,
      lamports: lamports.toString(),
      sol: formatUnits(lamports, 9),
    });
  };

  if (role === "bob") {
    if (escrowAlreadyLocked) {
      solRequired = 0n;
      tokenRequired = 0n;
    } else if (isNative) {
      solRequired = swapAmount + escrowRent + txFee + zeroByteRent;
      addLine("Swap amount (SOL)", swapAmount);
      addLine("Escrow PDA rent (228 bytes)", escrowRent);
      addLine("Estimated lock transaction fee", txFee);
      addLine("Fee-payer rent-exempt buffer (0 bytes)", zeroByteRent);
    } else {
      tokenRequired = swapAmount;
      solRequired = escrowRent + ataRent + txFee + zeroByteRent;
      addLine("Escrow PDA rent (228 bytes)", escrowRent);
      addLine("Escrow vault ATA rent (165 bytes)", ataRent);
      addLine("Estimated lock transaction fee", txFee);
      addLine("Fee-payer rent-exempt buffer (0 bytes)", zeroByteRent);
    }
  } else {
    tokenRequired = 0n;
    if (isNative) {
      solRequired = txFee + zeroByteRent;
      addLine("Estimated claim transaction fee", txFee);
      addLine("Fee-payer rent-exempt buffer (0 bytes)", zeroByteRent);
    } else if (!ataExists) {
      solRequired = ataRent + txFee + zeroByteRent;
      addLine("Destination ATA rent (165 bytes)", ataRent);
      addLine("Estimated claim transaction fee", txFee);
      addLine("Fee-payer rent-exempt buffer (0 bytes)", zeroByteRent);
    } else {
      solRequired = txFee + zeroByteRent;
      addLine("Estimated claim transaction fee", txFee);
      addLine("Fee-payer rent-exempt buffer (0 bytes)", zeroByteRent);
    }
  }

  const solShortfall = solBalance >= solRequired ? 0n : solRequired - solBalance;
  const tokenShortfall = tokenBalance >= tokenRequired ? 0n : tokenRequired - tokenBalance;
  const ready =
    role === "bob" && escrowAlreadyLocked
      ? true
      : solShortfall === 0n && tokenShortfall === 0n && !ataFrozen;

  const checkedAt =
    typeof input.checkedAt === "string" && input.checkedAt.length > 0
      ? input.checkedAt
      : new Date().toISOString();

  const priorityFeeStr =
    input.priorityFeeMicroLamports !== undefined && input.priorityFeeMicroLamports !== null
      ? toNonNegBigInt("priorityFeeMicroLamports", input.priorityFeeMicroLamports).toString()
      : null;

  return {
    ok: true,
    command: "deposit-plan",
    ready,
    role,
    asset,
    symbol,
    decimals,
    is_native: isNative,
    cluster,
    deposit_address: depositAddress,
    sol_required_lamports: solRequired.toString(),
    sol_required: formatUnits(solRequired, 9),
    sol_balance_lamports: solBalance.toString(),
    sol_balance: formatUnits(solBalance, 9),
    sol_shortfall_lamports: solShortfall.toString(),
    sol_shortfall: formatUnits(solShortfall, 9),
    token_required_units: tokenRequired.toString(),
    token_required: isNative ? "0" : formatUnits(tokenRequired, decimals),
    token_balance_units: tokenBalance.toString(),
    token_balance: isNative ? "0" : formatUnits(tokenBalance, decimals),
    token_shortfall_units: tokenShortfall.toString(),
    token_shortfall: isNative ? "0" : formatUnits(tokenShortfall, decimals),
    breakdown,
    escrow_already_locked: escrowAlreadyLocked,
    escrow_pda: input.escrowPda || null,
    escrow_status: input.escrowStatus || null,
    ata: isNative ? null : input.ataAddress || null,
    ata_exists: ataExists,
    ata_frozen: ataFrozen,
    mint: input.tokenMint || null,
    rent_profile: {
      zero_byte_rent_lamports: zeroByteRent.toString(),
      ata_rent_lamports: ataRent.toString(),
      escrow_rent_lamports: escrowRent.toString(),
    },
    tx_fee_lamports: txFee.toString(),
    compute_units: Number.isInteger(input.computeUnits) ? input.computeUnits : null,
    priority_fee_micro_lamports: priorityFeeStr,
    checked_at: checkedAt,
    warnings,
  };
}

/**
 * 3b. `deposit-plan`: 100% read-only dual-RPC deposit & rent requirement calculator for a swap.
 * NEVER loads a private key, NEVER signs, and NEVER broadcasts transactions.
 */
async function depositPlan(ctx, rawArgs) {
  const fsMod = (ctx && ctx.fs) || nodeFs;
  const env = (ctx && ctx.env) || process.env;
  const nowFn = (ctx && ctx.nowFn) || Date.now;

  need(rawArgs, "swap");
  const { args, sw, cluster } = bindSwap(rawArgs, "deposit-plan", { env, fsMod });
  const warnings = [];
  const commitment = resolveCommitment(cluster, args.commitment, warnings);
  const allowPlainHttp = Boolean(args.allowPlainHttp);

  if (args.allowSingleRpc && cluster === "mainnet-beta") {
    throw new UserError(
      "--allow-single-rpc is forbidden on mainnet-beta: dual-RPC consensus (>= 2 distinct endpoints) is mandatory"
    );
  }
  if (allowPlainHttp && cluster === "mainnet-beta") {
    throw new UserError(
      "--allow-plain-http is forbidden on mainnet-beta: https:// RPC endpoints are mandatory"
    );
  }
  if (!(ctx && ctx.rpcClient)) {
    const endpoints = resolveRpcEndpoints(cluster, args, env);
    for (const rawEp of endpoints) {
      let parsedEp;
      try {
        parsedEp = new URL(rawEp);
      } catch {
        throw new UserError(`invalid RPC URL: ${redactEndpointUrl(rawEp)}`);
      }
      if (parsedEp.protocol === "http:") {
        if (cluster === "mainnet-beta") {
          throw new UserError(
            `refusing plain http:// RPC endpoint ${redactEndpointUrl(rawEp)} on mainnet-beta (https:// required)`
          );
        }
        if (!allowPlainHttp && !isLoopbackHostname(parsedEp.hostname)) {
          throw new UserError(
            `refusing plain http:// RPC endpoint ${redactEndpointUrl(rawEp)} without --allow-plain-http (https:// required)`
          );
        }
      }
    }
  }

  const { maxPriorityFee, explicitPriorityFee } = parseFeeLimits(args);

  // Determine deposit / fee-payer public key strictly from --wallet-pubkey or public swap fields (NEVER private keys).
  const swapRoleBuf =
    sw.solKeyPubkeyBuf !== null
      ? sw.solKeyPubkeyBuf
      : sw.role === "bob"
        ? sw.bobSenderBuf
        : sw.aliceReceiverBuf;
  let walletBuf;
  if (args.walletPubkey !== undefined) {
    walletBuf = parsePubkeyArg("--wallet-pubkey", args.walletPubkey);
    if (isReservedPartyPubkey(walletBuf)) {
      throw new UserError(
        `refusing reserved Solana system/program/mint address as --wallet-pubkey: ${encodePubkey(walletBuf)}`
      );
    }
    if (!walletBuf.equals(swapRoleBuf)) {
      warnings.push(
        `WARNING: --wallet-pubkey ${encodePubkey(walletBuf)} differs from swap ${sw.role} address ${encodePubkey(swapRoleBuf)}`
      );
    }
  } else {
    walletBuf = swapRoleBuf;
  }
  const walletB58 = encodePubkey(walletBuf);

  // Derive lockId / escrow PDA if timelock or observed/intent lock_id is available so we can check if already locked.
  let lockIdBuf = null;
  if (sw.observedLockIdBuf !== null) {
    lockIdBuf = sw.observedLockIdBuf;
  } else if (sw.pendingIntent !== null) {
    lockIdBuf = sw.pendingIntent.lockIdBuf;
  } else if (sw.agreedTimelock !== null) {
    lockIdBuf = computeLockId({
      sender: sw.bobSenderBuf,
      receiver: sw.aliceReceiverBuf,
      mint: sw.mintBuf,
      amount: sw.amountUnits,
      lockAddr: sw.hashlockBuf,
      timelock: sw.agreedTimelock,
    });
  }
  const escrowPdaB58 =
    lockIdBuf !== null ? encodePubkey(deriveEscrowPda(sw.programIdBuf, lockIdBuf).pubkey) : null;

  const client = buildRpcClient(ctx, args, cluster, {
    maxPriorityFeeMicroLamports: maxPriorityFee,
    warnings,
  });

  const computeUnits = sw.role === "bob" ? DEFAULT_LOCK_CU_ESTIMATE : DEFAULT_COMPUTE_UNITS;
  const priorityAccounts = [sw.programIdB58, walletB58];
  if (escrowPdaB58) priorityAccounts.push(escrowPdaB58);

  const ataB58 = sw.assetInfo.isNative
    ? null
    : encodePubkey(findAssociatedTokenAddressSync(walletBuf, sw.assetInfo.mint).pubkey);

  const [rentProfile, feeChoice, solBal, lockState, splState, mintState] = await Promise.all([
    getClusterRentProfile(client, { commitment }),
    resolveInitialPriorityFee(client, explicitPriorityFee, maxPriorityFee, priorityAccounts),
    client.getBalance(walletB58, { commitment }),
    lockIdBuf !== null
      ? client.getEscrowLock(sw.programIdB58, lockIdBuf, { commitment })
      : Promise.resolve(null),
    ataB58 !== null
      ? client.getSplAccountState(ataB58, { commitment })
      : Promise.resolve(null),
    !sw.assetInfo.isNative
      ? client.getSplMintState(sw.assetInfo.mintB58, { commitment })
      : Promise.resolve(null),
  ]);

  let tokenBalanceUnits = 0n;
  let ataExists = false;
  let ataFrozen = false;

  if (!sw.assetInfo.isNative) {
    if (mintState && mintState.hasFreezeAuthority) {
      warnings.push(
        `WARNING [stablecoinIssuerFreezeRisk]: ${sw.assetInfo.symbol} mint ${sw.assetInfo.mintB58} has active freezeAuthority ${mintState.freezeAuthorityB58}`
      );
    }
    if (splState !== null) {
      if (!splState.mint.equals(sw.assetInfo.mint)) {
        throw new UserError(
          `ATA ${ataB58} mint mismatch: expected ${sw.assetInfo.mintB58}, got ${encodePubkey(splState.mint)}`
        );
      }
      if (!splState.owner.equals(walletBuf)) {
        throw new UserError(
          `ATA ${ataB58} owner mismatch: expected ${walletB58}, got ${encodePubkey(splState.owner)}`
        );
      }
      ataExists = true;
      tokenBalanceUnits = splState.amount;
      ataFrozen = Boolean(splState.isFrozen);
      if (ataFrozen) {
        warnings.push(
          `CRITICAL: ${sw.assetInfo.symbol} ATA ${ataB58} is FROZEN (transfers will fail on-chain)`
        );
      }
    }
  }

  const txFeeLamports = estimateTxFeeLamports(computeUnits, feeChoice.microLamports, 1);

  const plan = computeDepositPlan({
    role: sw.role,
    asset: sw.asset,
    decimals: sw.assetInfo.decimals,
    cluster,
    depositAddress: walletB58,
    swapAmountUnits: sw.amountUnits,
    solBalanceLamports: solBal.lamports,
    tokenBalanceUnits,
    ataExists,
    ataFrozen,
    ataAddress: ataB58,
    tokenMint: sw.assetInfo.mintB58,
    escrowAlreadyLocked: lockState !== null,
    escrowPda: lockState ? lockState.escrowPdaB58 : escrowPdaB58,
    escrowStatus: lockState ? lockState.statusName : null,
    zeroByteRent: rentProfile.zeroByteRent,
    escrowRent: rentProfile.escrowRent,
    ataRent: rentProfile.ataRent,
    txFeeLamports,
    computeUnits,
    priorityFeeMicroLamports: feeChoice.microLamports,
    checkedAt: new Date(nowFn()).toISOString(),
    warnings,
  });

  plan.commitment = commitment;
  plan.priority_fee_source = feeChoice.source;
  plan.swap = formatSwapSummary(sw);
  return plan;
}

/**
 * 4. `status`: dual-RPC consensus clock, program immutability, escrow lock state, SPL vault &
 * mint freeze authority, timing gates, and verified `revealed_secret` hash (raw secret NEVER
 * printed unless `--print-secret` on verified non-file stdout).
 */
async function status(ctx, rawArgs) {
  const fsMod = (ctx && ctx.fs) || nodeFs;
  const env = (ctx && ctx.env) || process.env;
  const { args, sw, cluster } = bindSwap(rawArgs, "status", { env, fsMod });
  const warnings = [];
  const commitment = resolveCommitment(cluster, args.commitment, warnings);
  const claimCutoffSecs = resolveClaimCutoffSecs(args, sw);

  if (args.printSecret) {
    assertStdoutNotFile(resolveStdoutStat(ctx), "--print-secret output");
  }

  const { b58: programIdB58 } = validateProgramIdArg(args, env);
  const { lockId, lockIdHex, parsedParams } = parseLockQuery(args, cluster);
  const { pubkey: escrowPdaBuf } = deriveEscrowPda(programIdB58, lockId);
  const escrowPdaB58 = encodePubkey(escrowPdaBuf);

  const client = buildRpcClient(ctx, args, cluster, { warnings });
  const clock = await client.getConsensusClock({ commitment });
  const programInfo = await verifyProgramGate(client, programIdB58, cluster, commitment);
  const lock = await client.getEscrowLock(programIdB58, lockId, { commitment });

  if (programInfo.warning) warnings.push(programInfo.warning);

  let vaultSummary = null;
  let mintSummary = null;
  if (lock !== null) {
    assertLockMatchesParams(lock, parsedParams);
    if (!lock.isNative) {
      const { pubkey: vaultPdaBuf } = deriveVaultPda(programIdB58, lockId);
      const vaultPdaB58 = encodePubkey(vaultPdaBuf);
      const [vaultState, mintState] = await Promise.all([
        client.getSplAccountState(vaultPdaB58, { commitment }),
        client.getSplMintState(lock.mint, { commitment }),
      ]);

      if (vaultState && vaultState.isFrozen) {
        warnings.push(
          `CRITICAL: SPL vault PDA ${vaultPdaB58} is FROZEN (Claim and Refund will fail until thawed)`
        );
      }
      if (mintState && mintState.hasFreezeAuthority) {
        warnings.push(
          `WARNING: SPL mint ${encodePubkey(lock.mint)} has active freezeAuthority ${mintState.freezeAuthorityB58} (stablecoinIssuerFreezeRisk)`
        );
      }

      vaultSummary = {
        vaultPda: vaultPdaB58,
        exists: vaultState !== null,
        amountUnits: vaultState ? vaultState.amount.toString() : "0",
        state: vaultState ? vaultState.stateName : "ClosedOrMissing",
        isFrozen: vaultState ? vaultState.isFrozen : false,
      };
      mintSummary = {
        mint: encodePubkey(lock.mint),
        exists: mintState !== null,
        decimals: mintState ? mintState.decimals : null,
        freezeAuthority: mintState ? mintState.freezeAuthorityB58 : null,
        stablecoinIssuerFreezeRisk: Boolean(mintState && mintState.hasFreezeAuthority),
      };
    }
  }

  const snap = buildStatusSnapshot({
    cluster,
    commitment,
    claimCutoffSecs,
    lockIdHex,
    escrowPdaB58,
    programInfo,
    clock,
    lock,
    vaultSummary,
    mintSummary,
    warnings,
    printSecret: Boolean(args.printSecret),
    stderr: (ctx && ctx.stderr) || process.stderr,
  });
  if (sw) snap.swap = formatSwapSummary(sw);
  return snap;
}

/**
 * 5. `watch`: verify program immutability & static mint state ONCE, then poll dual-RPC
 * `getEscrowLock` (+ `getConsensusClock`) with zero archival calls and zero fs writes until
 * `Claimed` (verifying `poseidon2bAddrRaw`), `Refunded`, or `--timeout-secs` / `--max-polls`.
 * Tolerates up to `maxConsecutiveErrors` (default 5) transient RPC/429 errors before aborting.
 */
async function watch(ctx, rawArgs) {
  if (rawArgs.printSecret) {
    assertStdoutNotFile(resolveStdoutStat(ctx), "--print-secret output");
  }

  const fsMod = (ctx && ctx.fs) || nodeFs;
  const env = (ctx && ctx.env) || process.env;
  const { args, sw, cluster } = bindSwap(rawArgs, "watch", { env, fsMod });
  const baseWarnings = [];
  const commitment = resolveCommitment(cluster, args.commitment, baseWarnings);
  const claimCutoffSecs = resolveClaimCutoffSecs(args, sw);

  const intervalMs =
    args.pollMs !== undefined
      ? parseSafeUint("--poll-ms", args.pollMs, { min: 0, max: 3_600_000 })
      : parseSafeUint(
          "--interval-secs",
          args.intervalSecs !== undefined ? args.intervalSecs : DEFAULT_WATCH_INTERVAL_SECS,
          { min: 0, max: 3600 }
        ) * 1000;

  const timeoutSecs = parseSafeUint(
    "--timeout-secs",
    args.timeoutSecs !== undefined ? args.timeoutSecs : DEFAULT_WATCH_TIMEOUT_SECS,
    { min: 0, max: 86_400 * 30 }
  );
  const maxPolls =
    args.maxPolls !== undefined
      ? parseSafeUint("--max-polls", args.maxPolls, { min: 1 })
      : Infinity;
  const maxConsecutiveErrors = parseSafeUint(
    "--max-consecutive-errors",
    args.maxConsecutiveErrors !== undefined
      ? args.maxConsecutiveErrors
      : DEFAULT_WATCH_MAX_CONSECUTIVE_ERRORS,
    { min: 1, max: 100 }
  );

  const { b58: programIdB58 } = validateProgramIdArg(args, env);
  const { lockId, lockIdHex, parsedParams } = parseLockQuery(args, cluster);
  const { pubkey: escrowPdaBuf } = deriveEscrowPda(programIdB58, lockId);
  const escrowPdaB58 = encodePubkey(escrowPdaBuf);

  const nowFn = (ctx && ctx.nowFn) || Date.now;
  const sleepFn = (ctx && ctx.sleepFn) || defaultSleep;
  const stderr = (ctx && ctx.stderr) || process.stderr;

  const client = buildRpcClient(ctx, args, cluster, { warnings: baseWarnings });

  // Verify program immutability ONCE before the poll loop (do NOT re-verify every 2s!).
  const programInfo = await verifyProgramGate(client, programIdB58, cluster, commitment);
  if (programInfo.warning) baseWarnings.push(programInfo.warning);

  // Cache static SPL mint state ONCE if asset is known up front or on first SPL lock observation.
  let cachedMintB58 = null;
  let cachedMintState = null;
  if (parsedParams && parsedParams.assetInfo && !parsedParams.assetInfo.isNative) {
    cachedMintB58 = parsedParams.assetInfo.mintB58;
    cachedMintState = await client.getSplMintState(cachedMintB58, { commitment });
  }

  const startMs = nowFn();
  let polls = 0;
  let consecutiveErrors = 0;
  let totalTransientErrors = 0;

  while (true) {
    polls++;
    let snap;
    try {
      const [clock, lock] = await Promise.all([
        client.getConsensusClock({ commitment }),
        client.getEscrowLock(programIdB58, lockId, { commitment }),
      ]);

      const pollWarnings = baseWarnings.slice();
      let vaultSummary = null;
      let mintSummary = null;

      if (lock !== null) {
        assertLockMatchesParams(lock, parsedParams);
        if (!lock.isNative) {
          const mintB58 = encodePubkey(lock.mint);
          if (cachedMintB58 !== mintB58) {
            cachedMintState = await client.getSplMintState(mintB58, { commitment });
            cachedMintB58 = mintB58;
          }
          const { pubkey: vaultPdaBuf } = deriveVaultPda(programIdB58, lockId);
          const vaultPdaB58 = encodePubkey(vaultPdaBuf);
          const vaultState = await client.getSplAccountState(vaultPdaB58, { commitment });

          if (vaultState && vaultState.isFrozen) {
            pollWarnings.push(
              `CRITICAL: SPL vault PDA ${vaultPdaB58} is FROZEN (Claim and Refund will fail until thawed)`
            );
          }
          if (cachedMintState && cachedMintState.hasFreezeAuthority) {
            pollWarnings.push(
              `WARNING: SPL mint ${mintB58} has active freezeAuthority ${cachedMintState.freezeAuthorityB58} (stablecoinIssuerFreezeRisk)`
            );
          }
          vaultSummary = {
            vaultPda: vaultPdaB58,
            exists: vaultState !== null,
            amountUnits: vaultState ? vaultState.amount.toString() : "0",
            state: vaultState ? vaultState.stateName : "ClosedOrMissing",
            isFrozen: vaultState ? vaultState.isFrozen : false,
          };
          mintSummary = {
            mint: mintB58,
            exists: cachedMintState !== null,
            decimals: cachedMintState ? cachedMintState.decimals : null,
            freezeAuthority: cachedMintState ? cachedMintState.freezeAuthorityB58 : null,
            stablecoinIssuerFreezeRisk: Boolean(
              cachedMintState && cachedMintState.hasFreezeAuthority
            ),
          };
        }
      }

      snap = buildStatusSnapshot({
        cluster,
        commitment,
        claimCutoffSecs,
        lockIdHex,
        escrowPdaB58,
        programInfo,
        clock,
        lock,
        vaultSummary,
        mintSummary,
        warnings: pollWarnings,
        printSecret: Boolean(args.printSecret),
        stderr,
      });
      if (sw) snap.swap = formatSwapSummary(sw);
      consecutiveErrors = 0;
    } catch (err) {
      // Never swallow integrity / validation failures (e.g. corrupt revealed_secret or param mismatch).
      if (err instanceof UserError) {
        throw err;
      }
      consecutiveErrors++;
      totalTransientErrors++;
      stderr.write(
        `[watch] poll ${polls}: transient RPC error (${consecutiveErrors}/${maxConsecutiveErrors}): ${err && err.message ? err.message : String(err)}\n`
      );
      if (consecutiveErrors >= maxConsecutiveErrors) {
        throw new UserError(
          `watch aborted after ${consecutiveErrors} consecutive RPC errors: ${err && err.message ? err.message : String(err)}`
        );
      }
      const elapsedSecs = Math.max(0, Math.floor((nowFn() - startMs) / 1000));
      if (polls >= maxPolls || elapsedSecs >= timeoutSecs) {
        throw new UserError(
          `watch ended during transient RPC error: ${err && err.message ? err.message : String(err)}`
        );
      }
      await sleepFn(intervalMs);
      continue;
    }

    const elapsedSecs = Math.max(0, Math.floor((nowFn() - startMs) / 1000));

    if (snap.exists && snap.statusCode === LockStatus.Claimed) {
      stderr.write(
        `[watch] lock ${snap.lockId} CLAIMED (preimageFound=${snap.preimageFound}, sha256=${snap.revealedSecretHash})\n`
      );
      return {
        ...snap,
        watch: {
          polls,
          stoppedBecause: "claimed",
          elapsedSecs,
          transientErrors: totalTransientErrors,
        },
      };
    }

    if (snap.exists && snap.statusCode === LockStatus.Refunded) {
      stderr.write(`[watch] lock ${snap.lockId} REFUNDED\n`);
      return {
        ...snap,
        watch: {
          polls,
          stoppedBecause: "refunded",
          elapsedSecs,
          transientErrors: totalTransientErrors,
        },
      };
    }

    if (polls >= maxPolls) {
      return {
        ...snap,
        watch: {
          polls,
          stoppedBecause: "max-polls",
          elapsedSecs,
          transientErrors: totalTransientErrors,
        },
      };
    }

    if (elapsedSecs >= timeoutSecs) {
      return {
        ...snap,
        watch: {
          polls,
          stoppedBecause: "timeout",
          elapsedSecs,
          transientErrors: totalTransientErrors,
        },
      };
    }

    stderr.write(
      `[watch] poll ${polls}: status=${snap.exists ? snap.status : "Missing"}, blockTime=${snap.consensusClock.blockTime}, remaining=${snap.secondsRemaining ?? "n/a"}s\n`
    );
    await sleepFn(intervalMs);
  }
}

/**
 * 6. `lock`: build, simulate (dummy-signed on dry-run; live-signed on `--send`), and
 * (only with `--send`) broadcast `InitLock`.
 */
async function lock(ctx, rawArgs) {
  const fsMod = (ctx && ctx.fs) || nodeFs;
  const env = (ctx && ctx.env) || process.env;
  const { args, sw, cluster } = bindSwap(rawArgs, "lock", { env, fsMod });
  const warnings = [];
  if (!sw) warnings.push(NO_SWAP_WARNING);
  const commitment = resolveCommitment(cluster, args.commitment, warnings);
  const send = Boolean(args.send);
  const allowNoIntent = Boolean(args.allowNoIntent);
  const minLockSecs = parseSafeUint(
    "--min-lock-secs",
    args.minLockSecs !== undefined ? args.minLockSecs : MIN_LOCK_SECS,
    { min: 1, max: 86_400 * 365 }
  );
  const maxAttempts = parseSafeUint(
    "--max-attempts",
    args.maxAttempts !== undefined ? args.maxAttempts : DEFAULT_MAX_SEND_ATTEMPTS,
    { min: 1, max: 10 }
  );

  // Local fail-closed validation BEFORE any RPC call.
  const { maxPriorityFee, explicitPriorityFee } = parseFeeLimits(args);
  const { buf: programIdBuf, b58: programIdB58 } = validateProgramIdArg(args, env);
  const assetInfo = resolveAsset(cluster, need(args, "asset"));
  const { kp: senderKp, keyLabel } = await resolveKeypair(ctx, args, fsMod);
  try {
    const senderBuf = senderKp.publicKey32;
    const senderB58 = encodePubkey(senderBuf);

    assertSignerMatchesSwap(sw, "lock", senderBuf, keyLabel);

    const receiverBuf = parsePubkeyArg("--receiver", need(args, "receiver"));
    const receiverB58 = encodePubkey(receiverBuf);
    const amount = parseU64Arg("--amount-units", need(args, "amountUnits", "amount-units"), {
      min: 1n,
    });
    const lockAddrBuf = parseHex32("--lock-addr", need(args, "lockAddr", "lock-addr"));
    const timelock = parsePositiveI64Arg("--timelock", need(args, "timelock"));

    if (isPublicTestVectorLockAddr(lockAddrBuf)) {
      throw new UserError(
        "refusing PUBLIC TEST-VECTOR lock_addr (all-zero or published KAT digest); never lock funds under a known test secret"
      );
    }

    if (senderBuf.equals(receiverBuf)) {
      throw new UserError("refusing self-swap: sender and receiver must be distinct accounts");
    }
    if (
      receiverBuf.equals(programIdBuf) ||
      receiverBuf.equals(assetInfo.mint) ||
      RESERVED_PROGRAM_IDS.some((reserved) => receiverBuf.equals(reserved))
    ) {
      throw new UserError(`refusing invalid receiver pubkey ${receiverB58}`);
    }
    if (!isOnEd25519Curve(receiverBuf)) {
      throw new UserError(
        `refusing off-curve receiver pubkey ${receiverB58}: a PDA cannot sign Claim, which would permanently strand locked funds`
      );
    }

    if (assetInfo.isNative && args.senderAta !== undefined) {
      throw new UserError("--sender-ata must not be provided for Native SOL lock");
    }

    const lockId = computeLockId({
      sender: senderBuf,
      receiver: receiverBuf,
      mint: assetInfo.mint,
      amount,
      lockAddr: lockAddrBuf,
      timelock,
    });
    const { pubkey: escrowPdaBuf } = deriveEscrowPda(programIdBuf, lockId);
    const escrowPdaB58 = encodePubkey(escrowPdaBuf);
    const vaultPdaBuf = assetInfo.isNative ? null : deriveVaultPda(programIdBuf, lockId).pubkey;
    const vaultPdaB58 = vaultPdaBuf ? encodePubkey(vaultPdaBuf) : null;

    assertSwapPendingIntent(sw, "lock", {
      lockId,
      escrowPdaBuf,
      timelock,
      send,
      allowNoIntent,
      warnings,
    });

    const client = buildRpcClient(ctx, args, cluster, {
      maxPriorityFeeMicroLamports: maxPriorityFee,
      warnings,
    });

    // Chain identity + Program Immutability Gate.
    const programInfo = await verifyProgramGate(client, programIdB58, cluster, commitment);
    if (programInfo.warning) warnings.push(programInfo.warning);

    // Timelock sanity gate against dual-RPC consensus maxUnixTimestamp (conservative!).
    const clock = await client.getConsensusClock({ commitment });
    const maxNow = BigInt(clock.maxUnixTimestamp ?? clock.unixTimestamp);
    if (timelock <= maxNow) {
      throw new UserError(
        `timelock ${timelock} must be strictly greater than consensus blockTime ${maxNow} (maxUnixTimestamp)`
      );
    }
    const lockWindowSecs = timelock - maxNow;
    if (lockWindowSecs < BigInt(minLockSecs)) {
      throw new UserError(
        `timelock window ${lockWindowSecs}s is shorter than minimum required ${minLockSecs}s (use --min-lock-secs to lower for rehearsal)`
      );
    }
    // Direct CLI `--swap FILE` verdict gate: when `last_verdict` is persisted in the swap file,
    // fail closed if the engine verdict is not `lock_sol`, has blockers, or exceeds `lock_by_height`.
    if (sw && sw.lastVerdict) {
      const lv = sw.lastVerdict;
      if (lv.action !== "lock_sol") {
        throw new UserError(
          `refusing lock: swap file last_verdict.action is "${lv.action || "unknown"}" (expected "lock_sol")${lv.blockers && lv.blockers.length ? `: ${lv.blockers.join("; ")}` : ""}`
        );
      }
      if (Array.isArray(lv.blockers) && lv.blockers.length > 0) {
        throw new UserError(`refusing lock: swap file last_verdict has blockers: ${lv.blockers.join("; ")}`);
      }
      if (sw.lockByHeight !== null && lv.noidTip !== null && lv.noidTip > sw.lockByHeight) {
        throw new UserError(
          `refusing lock: swap file last_verdict.noid_tip ${lv.noidTip} exceeds lock_by_height ${sw.lockByHeight} ((I1) violated)`
        );
      }
    }
    const maxLockSecs =
      sw && sw.profile && SOL_PROFILE_MAX_LOCK_SECS[sw.profile]
        ? SOL_PROFILE_MAX_LOCK_SECS[sw.profile]
        : DEFAULT_MAX_LOCK_SECS_BY_CLUSTER[cluster] || 5_400;
    if (lockWindowSecs > BigInt(maxLockSecs)) {
      throw new UserError(
        `timelock window ${lockWindowSecs}s exceeds maximum safe refund window ${maxLockSecs}s for ${sw ? sw.profile : cluster}; refusing unsafe lock`
      );
    }
    if (
      sw &&
      sw.profile &&
      sw.deadlineHeight !== null &&
      sw.lastVerdict &&
      sw.lastVerdict.noidTip !== null
    ) {
      const neededBlocks = computeSolRhsI1Blocks(sw.profile, lockWindowSecs);
      if (neededBlocks !== null) {
        const availableBlocks = BigInt(Math.max(0, sw.deadlineHeight - sw.lastVerdict.noidTip));
        if (availableBlocks < neededBlocks) {
          throw new UserError(
            `(I1) Bob unsafe for timelock ${timelock} (window ${lockWindowSecs}s): Parano1d deadline slack ${availableBlocks} blocks < required ${neededBlocks} blocks; refusing unsafe lock`
          );
        }
      }
    }

    // No double-lock gate.
    const existing = await client.getEscrowLock(programIdB58, lockId, { commitment });
    if (existing !== null) {
      throw new UserError(
        `lock ${lockId.toString("hex")} already exists on-chain at escrow PDA ${existing.escrowPdaB58} with status ${existing.statusName}; refusing double-lock`
      );
    }

    // Asset-specific funding, rent-floor, executable receiver, and SPL freeze checks.
    let senderAtaB58 = null;
    let stablecoinIssuerFreezeRisk = false;
    let mintFreezeAuthority = null;
    const priorityAccounts = [programIdB58, escrowPdaB58];

    const [feeChoice, senderSol, rentProfile] = await Promise.all([
      resolveInitialPriorityFee(client, explicitPriorityFee, maxPriorityFee, priorityAccounts),
      client.getBalance(senderB58, { commitment }),
      getClusterRentProfile(client, { commitment }),
    ]);
    const estFee = estimateTxFeeLamports(DEFAULT_LOCK_CU_ESTIMATE, feeChoice.microLamports, 1);

    if (assetInfo.isNative) {
      const [receiverSol, receiverAcctInfo] = await Promise.all([
        client.getBalance(receiverB58, { commitment }),
        client.getAccountInfo(receiverB58, { commitment }),
      ]);
      if (receiverAcctInfo !== null && receiverAcctInfo.executable) {
        throw new UserError(
          `refusing executable account ${receiverB58} as Native SOL receiver (program accounts cannot receive SOL via HTLC Claim)`
        );
      }
      if (receiverSol.lamports === 0n && amount < rentProfile.zeroByteRent) {
        throw new UserError(
          `Native SOL amount < ${rentProfile.zeroByteRent} lamports for zero-balance receiver ${receiverB58} (got ${amount}); Claim would fail Solana rent-exemption rules`
        );
      }
      if (receiverSol.lamports + amount < rentProfile.zeroByteRent) {
        throw new UserError(
          `receiver post-claim SOL balance (${receiverSol.lamports + amount}) would be below Solana rent-exemption minimum ${rentProfile.zeroByteRent} lamports`
        );
      }
      assertFeePayerRentSafe(
        senderSol.lamports,
        amount + rentProfile.escrowRent,
        estFee,
        "sender",
        rentProfile.zeroByteRent
      );
    } else {
      const derivedAta = findAssociatedTokenAddressSync(senderBuf, assetInfo.mint).pubkey;
      const senderAtaBuf = args.senderAta
        ? parsePubkeyArg("--sender-ata", args.senderAta)
        : derivedAta;
      senderAtaB58 = encodePubkey(senderAtaBuf);

      const [mintState, senderTa] = await Promise.all([
        client.getSplMintState(assetInfo.mintB58, { commitment }),
        client.getSplAccountState(senderAtaB58, { commitment }),
      ]);

      if (mintState === null || !mintState.isInitialized) {
        throw new UserError(`SPL mint ${assetInfo.mintB58} does not exist or is uninitialized`);
      }
      if (mintState.hasFreezeAuthority) {
        stablecoinIssuerFreezeRisk = true;
        mintFreezeAuthority = mintState.freezeAuthorityB58;
        warnings.push(
          `WARNING [stablecoinIssuerFreezeRisk]: ${assetInfo.symbol} mint ${assetInfo.mintB58} has active freezeAuthority ${mintState.freezeAuthorityB58}`
        );
      }

      if (senderTa === null) {
        throw new UserError(
          `sender ${assetInfo.symbol} token account ${senderAtaB58} does not exist`
        );
      }
      if (senderTa.isFrozen) {
        throw new UserError(
          `refusing lock: sender ${assetInfo.symbol} token account ${senderAtaB58} is FROZEN`
        );
      }
      if (senderTa.state !== SplAccountState.Initialized) {
        throw new UserError(
          `refusing lock: sender ${assetInfo.symbol} token account ${senderAtaB58} state is ${senderTa.stateName}, expected Initialized`
        );
      }
      if (!senderTa.mint.equals(assetInfo.mint)) {
        throw new UserError(
          `sender token account ${senderAtaB58} mint mismatch: expected ${assetInfo.mintB58}, got ${encodePubkey(senderTa.mint)}`
        );
      }
      if (!senderTa.owner.equals(senderBuf)) {
        throw new UserError(
          `sender token account ${senderAtaB58} owner mismatch: expected ${senderB58}, got ${encodePubkey(senderTa.owner)}`
        );
      }
      if (senderTa.amount < amount) {
        throw new UserError(
          `insufficient sender ${assetInfo.symbol} balance in ${senderAtaB58}: have ${senderTa.amount}, need ${amount}`
        );
      }

      assertFeePayerRentSafe(
        senderSol.lamports,
        rentProfile.escrowRent + rentProfile.ataRent,
        estFee,
        "sender",
        rentProfile.zeroByteRent
      );
    }

    const initIx = buildInitLockIx({
      programId: programIdBuf,
      sender: senderBuf,
      receiver: receiverBuf,
      mint: assetInfo.mint,
      amount,
      lockAddr: lockAddrBuf,
      timelock,
      senderTokenAccount: assetInfo.isNative ? undefined : senderAtaB58,
    });

    const { confirmTimeoutMs, confirmPollMs } = resolveConfirmTiming(ctx, args);
    const sleepFn = (ctx && ctx.sleepFn) || defaultSleep;

    const exec = await executeSignedTransaction(ctx, {
      client,
      send,
      feePayer: senderBuf,
      signers: [senderKp],
      initialPriorityFee: feeChoice.microLamports,
      maxPriorityFee,
      maxAttempts,
      confirmCommitment: commitment,
      confirmTimeoutMs,
      confirmPollMs,
      buildInstructions: ({ priorityFeeMicroLamports }) => [
        buildSetComputeUnitPriceIx(priorityFeeMicroLamports),
        initIx,
      ],
      checkSettledOnRetry: makeSettledChecker({
        client,
        programIdB58,
        lockId,
        targetCommitment: commitment,
        evalState: (current) => ({ settled: current !== null }),
        confirmTimeoutMs,
        confirmPollMs,
        sleepFn,
      }),
      onBeforeRetry: async () => {
        const retryClock = await client.getConsensusClock({ commitment });
        const retryMaxNow = BigInt(retryClock.maxUnixTimestamp ?? retryClock.unixTimestamp);
        if (timelock <= retryMaxNow) {
          throw new UserError("timelock expired while retrying InitLock; aborting");
        }
      },
    });

    const out = {
      dryRun: exec.dryRun,
      sent: exec.sent,
      confirmed: exec.confirmed,
      cluster,
      action: "lock",
      program: formatProgramInfo(programInfo),
      consensusClock: formatClock(clock),
      lockId: lockId.toString("hex"),
      escrowPda: escrowPdaB58,
      vaultPda: vaultPdaB58,
      asset: assetInfo.asset,
      symbol: assetInfo.symbol,
      mint: assetInfo.mintB58,
      sender: senderB58,
      senderAta: senderAtaB58,
      receiver: receiverB58,
      lockAddr: lockAddrBuf.toString("hex"),
      amountUnits: amount.toString(),
      amount: formatUnits(amount, assetInfo.decimals),
      timelock: timelock.toString(),
      lockWindowSecs: lockWindowSecs.toString(),
      signature: exec.signature,
      txBase64: exec.signed ? exec.signed.base64 : null,
      txBytesLength: exec.signed ? exec.signed.txBytes.length : null,
      recentBlockhash: exec.recentBlockhash,
      lastValidBlockHeight: exec.lastValidBlockHeight,
      priorityFeeMicroLamports: exec.priorityFeeMicroLamports,
      maxPriorityFeeMicroLamports: maxPriorityFee.toString(),
      priorityFeeSource: feeChoice.source,
      simulation: exec.simulation,
      attempts: exec.attempts,
      attemptHistory: exec.attemptHistory,
      stablecoinIssuerFreezeRisk,
      mintFreezeAuthority,
      warnings,
    };
    if (sw) out.swap = formatSwapSummary(sw);
    if (exec.settledViaStateCheck) {
      out.settledViaStateCheck = true;
      out.confirmationCommitment = exec.confirmationCommitment;
    }
    return out;
  } finally {
    zeroizeKeypair(senderKp);
  }
}

/**
 * 7. `claim`: build and (only with `--send`) broadcast in parallel across RPCs
 * `[SetComputeUnitLimit(>=700k), SetComputeUnitPrice, (optional CreateAtaIdempotent), Claim]`.
 *
 * Zero-leak pre-reveal safety:
 * - ALL local + read-only dual-RPC guards run BEFORE signing or broadcasting `secret`.
 * - Dry-run (`!send`) NEVER calls remote `simulateTransaction` and NEVER transmits `secret`!
 * - `--send` broadcasts directly in parallel across RPCs without an all-endpoints-must-pass
 *   `simulateTransaction` veto gate (so one malicious RPC can never read `secret` AND veto broadcast).
 * - Any `"Program data:"` lines are stripped/redacted from output/error logs.
 */
async function claim(ctx, rawArgs) {
  const fsMod = (ctx && ctx.fs) || nodeFs;
  const env = (ctx && ctx.env) || process.env;

  // NEVER read both key AND secret from stdin on claim!
  if (rawArgs.keyStdin && rawArgs.secretFile === undefined) {
    throw new UserError(
      "refusing --key-stdin on claim without --secret-file FILE: key and swap secret must NEVER both be read from stdin"
    );
  }
  if (rawArgs.keyStdin && (rawArgs.key !== undefined || rawArgs.keyFile !== undefined)) {
    throw new UserError(
      "refusing both --key/--key-file and --key-stdin: provide exactly one key source"
    );
  }

  const emitSignedTx = Boolean(rawArgs.emitSignedTx);
  if (emitSignedTx) {
    assertStdoutNotFile(
      resolveStdoutStat(ctx),
      "signed Claim transaction (--emit-signed-tx, contains swap secret)"
    );
  }

  const { args, sw, cluster } = bindSwap(rawArgs, "claim", { env, fsMod });
  const warnings = [];
  if (!sw) warnings.push(NO_SWAP_WARNING);
  const commitment = resolveCommitment(cluster, args.commitment, warnings);
  const send = Boolean(args.send);
  const allowNoIntent = Boolean(args.allowNoIntent);
  const ignoreCutoff = Boolean(args.ignoreCutoff);

  // Local gates BEFORE any RPC call or secret exposure.
  const computeUnits = parseSafeUint(
    "--compute-units",
    args.computeUnits !== undefined ? args.computeUnits : DEFAULT_COMPUTE_UNITS,
    { min: 1, max: Number.MAX_SAFE_INTEGER }
  );
  if (computeUnits < MIN_CLAIM_COMPUTE_UNITS || computeUnits > SOLANA_MAX_COMPUTE_UNITS) {
    throw new UserError(
      `--compute-units ${computeUnits} out of allowed range [${MIN_CLAIM_COMPUTE_UNITS}, ${SOLANA_MAX_COMPUTE_UNITS}] (Poseidon2b requires >= ${MIN_CLAIM_COMPUTE_UNITS} CUs, recommended ${DEFAULT_COMPUTE_UNITS})`
    );
  }

  const claimCutoffSecs = resolveClaimCutoffSecs(args, sw);
  const maxAttempts = parseSafeUint(
    "--max-attempts",
    args.maxAttempts !== undefined ? args.maxAttempts : DEFAULT_MAX_SEND_ATTEMPTS,
    { min: 1, max: 10 }
  );
  const { maxPriorityFee, explicitPriorityFee } = parseFeeLimits(args);
  const { buf: programIdBuf, b58: programIdB58 } = validateProgramIdArg(args, env);
  const { lockId, lockIdHex, parsedParams } = parseLockQuery(args, cluster);
  const { pubkey: escrowPdaBuf } = deriveEscrowPda(programIdBuf, lockId);

  assertSwapPendingIntent(sw, "claim", {
    lockId,
    escrowPdaBuf,
    timelock: parsedParams && parsedParams.timelock !== undefined ? parsedParams.timelock : null,
    send,
    allowNoIntent,
    warnings,
  });

  const { kp: receiverKp, keyLabel } = await resolveKeypair(ctx, args, fsMod);
  let feePayerKp = null;
  let secretBuf = null;
  try {
    const receiverBuf = receiverKp.publicKey32;
    const receiverB58 = encodePubkey(receiverBuf);

    assertSignerMatchesSwap(sw, "claim", receiverBuf, keyLabel);

    feePayerKp =
      args.feePayerKey !== undefined ? loadKeypair(args.feePayerKey, fsMod) : receiverKp;
    const feePayerBuf = feePayerKp.publicKey32;
    const feePayerB58 = encodePubkey(feePayerBuf);
    const separateFeePayer = !feePayerBuf.equals(receiverBuf);

    // Read secret from --secret-file or non-TTY stdin, and compute Poseidon2b locally FIRST!
    secretBuf = await readSecret(ctx, args);
    const derivedLockAddr = poseidon2bAddrRaw(secretBuf);
    const secretHash = sha256Hex(secretBuf);

    // If --lock-addr was supplied (or filled from --swap), reject mismatch locally BEFORE making any RPC calls!
    if (parsedParams && parsedParams.lockAddr) {
      if (!crypto.timingSafeEqual(derivedLockAddr, parsedParams.lockAddr)) {
        throw new UserError(
          "secret does not match --lock-addr (local Poseidon2b verification failed before RPC)"
        );
      }
    }

    const client = buildRpcClient(ctx, args, cluster, {
      maxPriorityFeeMicroLamports: maxPriorityFee,
      warnings,
    });

    // Chain identity + Program Immutability Gate.
    const programInfo = await verifyProgramGate(client, programIdB58, cluster, commitment);
    if (programInfo.warning) warnings.push(programInfo.warning);

    // Fetch escrow lock & verify state + local Poseidon2b match + role BEFORE signing/broadcasting!
    const lock = await client.getEscrowLock(programIdB58, lockId, { commitment });
    if (lock === null) {
      throw new UserError(`escrow lock ${lockIdHex} does not exist on-chain`);
    }
    assertLockMatchesParams(lock, parsedParams);
    assertSwapPendingIntent(sw, "claim", {
      lockId,
      escrowPdaBuf,
      timelock: lock.timelock,
      send,
      allowNoIntent,
      warnings: null,
    });

    if (!crypto.timingSafeEqual(derivedLockAddr, lock.lockAddr)) {
      throw new UserError(
        "secret does not match on-chain lock.lockAddr (local Poseidon2b verification failed; refusing to sign or broadcast)"
      );
    }
    if (!receiverBuf.equals(lock.receiver)) {
      throw new UserError(
        `key mismatch: ${keyLabel} pubkey ${receiverB58} is not lock.receiver (${encodePubkey(lock.receiver)})`
      );
    }
    if (lock.status !== LockStatus.Open) {
      throw new UserError(
        `refusing claim: lock ${lockIdHex} status is ${lock.statusName}, expected Open`
      );
    }

    // Consensus clock + claim cutoff gate using conservative maxUnixTimestamp!
    const clock = await client.getConsensusClock({ commitment });
    const maxNow = BigInt(clock.maxUnixTimestamp ?? clock.unixTimestamp);
    if (maxNow >= lock.timelock) {
      throw new UserError(
        `lock expired: consensus max blockTime ${maxNow} >= timelock ${lock.timelock} (refusing to broadcast claim and leak secret)`
      );
    }
    const cutoffTs = lock.timelock - BigInt(claimCutoffSecs);
    if (maxNow > cutoffTs) {
      const msg = `past claim cutoff: consensus max blockTime ${maxNow} > timelock - ${claimCutoffSecs}s (${cutoffTs})`;
      if (!ignoreCutoff) {
        throw new UserError(
          `${msg}; refusing to reveal secret near refund deadline (pass --ignore-cutoff only for emergency retry after secret is already exposed)`
        );
      }
      warnings.push(`WARNING [--ignore-cutoff]: ${msg}`);
    }

    // Priority fee estimation.
    const priorityAccounts = [programIdB58, lock.escrowPdaB58];
    const feeChoice = await resolveInitialPriorityFee(
      client,
      explicitPriorityFee,
      maxPriorityFee,
      priorityAccounts
    );
    const estFee = estimateTxFeeLamports(
      computeUnits,
      feeChoice.microLamports,
      separateFeePayer ? 2 : 1
    );

    // Asset-specific pre-reveal checks (SPL freeze guard, ATA auto-create, Native SOL rent + escrow solvency).
    const assetInfo = lookupAssetByMint(cluster, lock.mint);
    let receiverAtaB58 = null;
    let createAtaIx = null;
    let vaultPdaB58 = null;
    let stablecoinIssuerFreezeRisk = false;
    let mintFreezeAuthority = null;

    const [feePayerSol, rentProfile] = await Promise.all([
      client.getBalance(feePayerB58, { commitment }),
      getClusterRentProfile(client, { commitment }),
    ]);

    if (lock.isNative) {
      if (args.receiverAta !== undefined) {
        throw new UserError("--receiver-ata must not be provided for Native SOL claim");
      }
      // Pre-reveal escrow_pda lamport solvency check!
      // Require strictly positive on-chain `lock.rentLamports` AND
      // `escrow_pda.lamports >= lock.amount + max(lock.rentLamports, live.escrowRent)`.
      // This honors SIMD-0437 (built on SIMD-0194) rent-reduced clusters (e.g. Solana
      // Devnet 4.5.0-beta.0 Step 3 = 916,700 lamports) while ALSO refusing before revealing
      // `secret` if cluster rent increased after InitLock or a mutable program wrote a low rent.
      const requiredEscrowRent =
        lock.rentLamports > rentProfile.escrowRent ? lock.rentLamports : rentProfile.escrowRent;
      if (lock.rentLamports <= 0n || lock.lamports < lock.amount + requiredEscrowRent) {
        throw new UserError(
          `Native SOL escrow_pda lamports (${lock.lamports}) below amount (${lock.amount}) + escrow rent (rentLamports=${lock.rentLamports}, liveEscrowRent=${rentProfile.escrowRent}); refusing before revealing secret`
        );
      }

      const receiverSol = separateFeePayer
        ? await client.getBalance(receiverB58, { commitment })
        : feePayerSol;
      if (receiverSol.lamports === 0n && lock.amount < rentProfile.zeroByteRent) {
        throw new UserError(
          `Native SOL claim amount ${lock.amount} < ${rentProfile.zeroByteRent} lamports rent-exemption floor for zero-balance receiver ${receiverB58}; refusing before revealing secret`
        );
      }
      assertFeePayerRentSafe(
        feePayerSol.lamports,
        0n,
        estFee,
        "fee payer",
        rentProfile.zeroByteRent
      );

      const receiverPostBalance =
        (separateFeePayer ? receiverSol.lamports : feePayerSol.lamports - estFee) + lock.amount;
      if (receiverPostBalance < rentProfile.zeroByteRent) {
        throw new UserError(
          `receiver post-claim SOL balance (${receiverPostBalance}) would be below ${rentProfile.zeroByteRent} lamports; refusing before revealing secret`
        );
      }
    } else {
      if (!assetInfo) {
        throw new UserError(
          `refusing claim: on-chain lock.mint ${encodePubkey(lock.mint)} is not allowlisted on ${cluster}`
        );
      }
      const { pubkey: vaultPdaBuf } = deriveVaultPda(programIdBuf, lockId);
      vaultPdaB58 = encodePubkey(vaultPdaBuf);

      const canonicalAta = findAssociatedTokenAddressSync(lock.receiver, lock.mint).pubkey;
      const receiverTaBuf = args.receiverAta
        ? parsePubkeyArg("--receiver-ata", args.receiverAta)
        : canonicalAta;
      receiverAtaB58 = encodePubkey(receiverTaBuf);

      const [mintState, vaultState, receiverTaState] = await Promise.all([
        client.getSplMintState(lock.mint, { commitment }),
        client.getSplAccountState(vaultPdaB58, { commitment }),
        client.getSplAccountState(receiverAtaB58, { commitment }),
      ]);

      if (mintState === null || !mintState.isInitialized) {
        throw new UserError(
          `SPL mint ${encodePubkey(lock.mint)} missing or uninitialized; refusing before revealing secret`
        );
      }
      if (mintState.hasFreezeAuthority) {
        stablecoinIssuerFreezeRisk = true;
        mintFreezeAuthority = mintState.freezeAuthorityB58;
        warnings.push(
          `WARNING [stablecoinIssuerFreezeRisk]: ${assetInfo.symbol} mint ${assetInfo.mintB58} has active freezeAuthority ${mintState.freezeAuthorityB58}`
        );
      }

      if (vaultState === null) {
        throw new UserError(
          `SPL vault PDA ${vaultPdaB58} does not exist; refusing before revealing secret`
        );
      }
      if (vaultState.isFrozen) {
        throw new UserError(
          `refusing claim BEFORE revealing secret: SPL vault PDA ${vaultPdaB58} is FROZEN`
        );
      }
      if (vaultState.state !== SplAccountState.Initialized) {
        throw new UserError(
          `refusing claim BEFORE revealing secret: SPL vault PDA ${vaultPdaB58} state is ${vaultState.stateName}, expected Initialized`
        );
      }
      if (!vaultState.mint.equals(lock.mint) || !vaultState.owner.equals(lock.escrowPda)) {
        throw new UserError(
          `SPL vault PDA ${vaultPdaB58} mint/owner mismatch; refusing before revealing secret`
        );
      }
      if (vaultState.amount < lock.amount) {
        throw new UserError(
          `SPL vault PDA ${vaultPdaB58} balance ${vaultState.amount} < lock.amount ${lock.amount}; refusing before revealing secret`
        );
      }

      if (receiverTaState !== null) {
        if (receiverTaState.isFrozen) {
          throw new UserError(
            `refusing claim BEFORE revealing secret: receiver token account ${receiverAtaB58} is FROZEN`
          );
        }
        if (receiverTaState.state !== SplAccountState.Initialized) {
          throw new UserError(
            `refusing claim BEFORE revealing secret: receiver token account ${receiverAtaB58} state is ${receiverTaState.stateName}, expected Initialized`
          );
        }
        if (!receiverTaState.owner.equals(lock.receiver)) {
          throw new UserError(
            `receiver token account ${receiverAtaB58} owner mismatch: expected ${receiverB58}, got ${encodePubkey(receiverTaState.owner)}`
          );
        }
        if (!receiverTaState.mint.equals(lock.mint)) {
          throw new UserError(
            `receiver token account ${receiverAtaB58} mint mismatch: expected ${encodePubkey(lock.mint)}, got ${encodePubkey(receiverTaState.mint)}`
          );
        }
        assertFeePayerRentSafe(
          feePayerSol.lamports,
          0n,
          estFee,
          "fee payer",
          rentProfile.zeroByteRent
        );
      } else {
        if (!receiverTaBuf.equals(canonicalAta)) {
          throw new UserError(
            `custom --receiver-ata ${receiverAtaB58} does not exist (only canonical ATA ${encodePubkey(canonicalAta)} can be auto-created); refusing before revealing secret`
          );
        }
        const neededSol = rentProfile.ataRent + estFee;
        if (feePayerSol.lamports < neededSol) {
          throw new UserError(
            `receiver ATA ${receiverAtaB58} does not exist and fee payer lacks SOL for ATA rent + tx fee: have ${feePayerSol.lamports}, need at least ${neededSol} (ATA rent ${rentProfile.ataRent} + fee ${estFee}); refusing before revealing secret`
          );
        }
        assertFeePayerRentSafe(
          feePayerSol.lamports,
          rentProfile.ataRent,
          estFee,
          "fee payer",
          rentProfile.zeroByteRent
        );
        createAtaIx = buildCreateAtaIdempotentIx({
          payer: feePayerBuf,
          owner: lock.receiver,
          mint: lock.mint,
        });
      }
    }

    const claimIx = buildClaimIx({
      programId: programIdBuf,
      lockId,
      secret: secretBuf,
      receiver: lock.receiver,
      mint: lock.mint,
      receiverTokenAccount: lock.isNative ? undefined : receiverAtaB58,
      receiverWritable: lock.isNative ? true : false,
    });

    const signers = separateFeePayer ? [feePayerKp, receiverKp] : [receiverKp];
    const { confirmTimeoutMs, confirmPollMs } = resolveConfirmTiming(ctx, args);
    const sleepFn = (ctx && ctx.sleepFn) || defaultSleep;

    const exec = await executeSignedTransaction(ctx, {
      client,
      send,
      feePayer: feePayerBuf,
      signers,
      skipRemoteSimulation: true, // NEVER simulate Claim remotely (dry-run zero leak + --send no single-RPC veto)!
      redactSecretLogs: true,
      emitSignedTxOnDryRun: emitSignedTx,
      initialPriorityFee: feeChoice.microLamports,
      maxPriorityFee,
      maxAttempts,
      confirmCommitment: commitment,
      confirmTimeoutMs,
      confirmPollMs,
      buildInstructions: ({ priorityFeeMicroLamports }) => {
        const instructions = [
          buildSetComputeUnitLimitIx(computeUnits),
          buildSetComputeUnitPriceIx(priorityFeeMicroLamports),
        ];
        if (createAtaIx) instructions.push(createAtaIx);
        instructions.push(claimIx);
        return instructions;
      },
      checkSettledOnRetry: makeSettledChecker({
        client,
        programIdB58,
        lockId,
        targetCommitment: commitment,
        evalState: (current) => {
          if (current === null) return { settled: false };
          if (current.status === LockStatus.Claimed) return { settled: true };
          if (current.status === LockStatus.Refunded) {
            throw new UserError("lock was refunded on-chain while retrying Claim");
          }
          return { settled: false };
        },
        confirmTimeoutMs,
        confirmPollMs,
        sleepFn,
      }),
      onBeforeRetry: async () => {
        const retryClock = await client.getConsensusClock({ commitment });
        const retryMaxNow = BigInt(retryClock.maxUnixTimestamp ?? retryClock.unixTimestamp);
        if (retryMaxNow >= lock.timelock) {
          throw new UserError("lock expired while retrying Claim; aborting");
        }
        if (!ignoreCutoff && retryMaxNow > cutoffTs) {
          throw new UserError(
            `past claim cutoff while retrying Claim: consensus max blockTime ${retryMaxNow} > ${cutoffTs}; aborting`
          );
        }
      },
    });

    if (emitSignedTx) {
      const stderr = (ctx && ctx.stderr) || process.stderr;
      stderr.write(
        "warning: --emit-signed-tx writes the signed Claim tx (containing the swap secret) to stdout; do not log or redirect it\n"
      );
    }

    const sanitizedSimulation =
      exec.simulation && Array.isArray(exec.simulation.logs)
        ? { ...exec.simulation, logs: redactProgramDataLogs(exec.simulation.logs) }
        : exec.simulation;

    const out = {
      dryRun: exec.dryRun,
      sent: exec.sent,
      confirmed: exec.confirmed,
      cluster,
      action: "claim",
      program: formatProgramInfo(programInfo),
      consensusClock: formatClock(clock),
      lockId: lockIdHex,
      escrowPda: lock.escrowPdaB58,
      vaultPda: vaultPdaB58,
      asset: assetInfo ? assetInfo.asset : "sol",
      symbol: assetInfo ? assetInfo.symbol : "SOL",
      mint: encodePubkey(lock.mint),
      receiver: receiverB58,
      feePayer: feePayerB58,
      receiverReadonlySigner: !lock.isNative && separateFeePayer,
      receiverAta: receiverAtaB58,
      autoCreateAta: createAtaIx !== null,
      amountUnits: lock.amount.toString(),
      amount: assetInfo ? formatUnits(lock.amount, assetInfo.decimals) : null,
      timelock: lock.timelock.toString(),
      claimCutoffSecs,
      lockAddr: lock.lockAddr.toString("hex"),
      secretHash,
      computeUnits,
      signature: exec.signature,
      txBase64: emitSignedTx && exec.signed ? exec.signed.base64 : null,
      txBase64Redacted: !emitSignedTx,
      txBytesLength: exec.signed ? exec.signed.txBytes.length : null,
      instructionCount: createAtaIx ? 4 : 3,
      recentBlockhash: exec.recentBlockhash,
      lastValidBlockHeight: exec.lastValidBlockHeight,
      priorityFeeMicroLamports: exec.priorityFeeMicroLamports,
      maxPriorityFeeMicroLamports: maxPriorityFee.toString(),
      priorityFeeSource: feeChoice.source,
      simulation: sanitizedSimulation,
      attempts: exec.attempts,
      attemptHistory: exec.attemptHistory,
      stablecoinIssuerFreezeRisk,
      mintFreezeAuthority,
      warnings,
    };

    if (sw) out.swap = formatSwapSummary(sw);

    if (exec.settledViaStateCheck) {
      out.settledViaStateCheck = true;
      out.confirmationCommitment = exec.confirmationCommitment;
    }

    if (!emitSignedTx) {
      out.note =
        "txBase64 is redacted because a signed Claim tx carries the swap secret in cleartext; pass --emit-signed-tx on non-file stdout if needed";
    }

    return out;
  } finally {
    zeroizeKeypair(receiverKp);
    if (feePayerKp && feePayerKp !== receiverKp) {
      zeroizeKeypair(feePayerKp);
    }
    if (secretBuf instanceof Uint8Array) {
      secretBuf.fill(0);
    }
  }
}

/**
 * 8. `refund`: build, simulate (dummy-signed on dry-run; live-signed on `--send`), and
 * (only with `--send`) broadcast `[SetComputeUnitPrice, Refund, (optional Close if --and-close)]`.
 */
async function refund(ctx, rawArgs) {
  const fsMod = (ctx && ctx.fs) || nodeFs;
  const env = (ctx && ctx.env) || process.env;
  const { args, sw, cluster } = bindSwap(rawArgs, "refund", { env, fsMod });
  const warnings = [];
  if (!sw) warnings.push(NO_SWAP_WARNING);
  const commitment = resolveCommitment(cluster, args.commitment, warnings);
  const send = Boolean(args.send);
  const allowNoIntent = Boolean(args.allowNoIntent);
  const andClose = Boolean(args.andClose);
  const maxAttempts = parseSafeUint(
    "--max-attempts",
    args.maxAttempts !== undefined ? args.maxAttempts : DEFAULT_MAX_SEND_ATTEMPTS,
    { min: 1, max: 10 }
  );

  const { maxPriorityFee, explicitPriorityFee } = parseFeeLimits(args);
  const { buf: programIdBuf, b58: programIdB58 } = validateProgramIdArg(args, env);
  const { lockId, lockIdHex, parsedParams } = parseLockQuery(args, cluster);
  const { pubkey: escrowPdaBuf } = deriveEscrowPda(programIdBuf, lockId);

  assertSwapPendingIntent(sw, "refund", {
    lockId,
    escrowPdaBuf,
    timelock: parsedParams && parsedParams.timelock !== undefined ? parsedParams.timelock : null,
    send,
    allowNoIntent,
    warnings,
  });

  const { kp: senderKp, keyLabel } = await resolveKeypair(ctx, args, fsMod);
  try {
    const senderBuf = senderKp.publicKey32;
    const senderB58 = encodePubkey(senderBuf);

    assertSignerMatchesSwap(sw, "refund", senderBuf, keyLabel);

    const client = buildRpcClient(ctx, args, cluster, {
      maxPriorityFeeMicroLamports: maxPriorityFee,
      warnings,
    });

    const programInfo = await verifyProgramGate(client, programIdB58, cluster, commitment);
    if (programInfo.warning) warnings.push(programInfo.warning);

    const lock = await client.getEscrowLock(programIdB58, lockId, { commitment });
    if (lock === null) {
      throw new UserError(`escrow lock ${lockIdHex} does not exist on-chain`);
    }
    assertLockMatchesParams(lock, parsedParams);
    assertSwapPendingIntent(sw, "refund", {
      lockId,
      escrowPdaBuf,
      timelock: lock.timelock,
      send,
      allowNoIntent,
      warnings: null,
    });

    if (!senderBuf.equals(lock.sender)) {
      throw new UserError(
        `key mismatch: ${keyLabel} pubkey ${senderB58} is not lock.sender (${encodePubkey(lock.sender)})`
      );
    }
    if (lock.status !== LockStatus.Open) {
      throw new UserError(
        `refusing refund: lock ${lockIdHex} status is ${lock.statusName}, expected Open`
      );
    }

    // Maturity gate using conservative minUnixTimestamp: minNow >= lock.timelock
    const clock = await client.getConsensusClock({ commitment });
    const minNow = BigInt(clock.minUnixTimestamp ?? clock.unixTimestamp);
    if (minNow < lock.timelock) {
      throw new UserError(
        `too early to refund: consensus min blockTime ${minNow} < timelock ${lock.timelock} (${lock.timelock - minNow}s remaining)`
      );
    }

    const assetInfo = lookupAssetByMint(cluster, lock.mint);
    let senderAtaB58 = null;
    let vaultPdaB58 = null;
    let stablecoinIssuerFreezeRisk = false;
    let mintFreezeAuthority = null;

    if (lock.isNative) {
      if (args.senderAta !== undefined) {
        throw new UserError("--sender-ata must not be provided for Native SOL refund");
      }
    } else {
      if (!assetInfo) {
        throw new UserError(
          `refusing refund: on-chain lock.mint ${encodePubkey(lock.mint)} is not allowlisted on ${cluster}`
        );
      }
      const { pubkey: vaultPdaBuf } = deriveVaultPda(programIdBuf, lockId);
      vaultPdaB58 = encodePubkey(vaultPdaBuf);

      const derivedAta = findAssociatedTokenAddressSync(lock.sender, lock.mint).pubkey;
      const senderTaBuf = args.senderAta
        ? parsePubkeyArg("--sender-ata", args.senderAta)
        : derivedAta;
      senderAtaB58 = encodePubkey(senderTaBuf);

      const [mintState, vaultState, senderTaState] = await Promise.all([
        client.getSplMintState(lock.mint, { commitment }),
        client.getSplAccountState(vaultPdaB58, { commitment }),
        client.getSplAccountState(senderAtaB58, { commitment }),
      ]);

      if (mintState === null || !mintState.isInitialized) {
        throw new UserError(`SPL mint ${encodePubkey(lock.mint)} missing or uninitialized`);
      }
      if (mintState.hasFreezeAuthority) {
        stablecoinIssuerFreezeRisk = true;
        mintFreezeAuthority = mintState.freezeAuthorityB58;
        warnings.push(
          `WARNING [stablecoinIssuerFreezeRisk]: ${assetInfo.symbol} mint ${assetInfo.mintB58} has active freezeAuthority ${mintState.freezeAuthorityB58}`
        );
      }
      if (vaultState === null) {
        throw new UserError(`SPL vault PDA ${vaultPdaB58} does not exist`);
      }
      if (vaultState.isFrozen) {
        throw new UserError(`refusing refund: SPL vault PDA ${vaultPdaB58} is FROZEN`);
      }
      if (vaultState.state !== SplAccountState.Initialized) {
        throw new UserError(
          `refusing refund: SPL vault PDA ${vaultPdaB58} state is ${vaultState.stateName}, expected Initialized`
        );
      }
      if (!vaultState.mint.equals(lock.mint) || !vaultState.owner.equals(lock.escrowPda)) {
        throw new UserError(
          `refusing refund: SPL vault PDA ${vaultPdaB58} mint/owner mismatch`
        );
      }
      if (vaultState.amount < lock.amount) {
        throw new UserError(
          `refusing refund: SPL vault PDA ${vaultPdaB58} balance ${vaultState.amount} < lock.amount ${lock.amount}`
        );
      }
      if (senderTaState === null) {
        throw new UserError(`sender token account ${senderAtaB58} does not exist`);
      }
      if (senderTaState.isFrozen) {
        throw new UserError(`refusing refund: sender token account ${senderAtaB58} is FROZEN`);
      }
      if (senderTaState.state !== SplAccountState.Initialized) {
        throw new UserError(
          `refusing refund: sender token account ${senderAtaB58} state is ${senderTaState.stateName}, expected Initialized`
        );
      }
      if (!senderTaState.owner.equals(lock.sender)) {
        throw new UserError(
          `sender token account ${senderAtaB58} owner mismatch: expected ${senderB58}, got ${encodePubkey(senderTaState.owner)}`
        );
      }
      if (!senderTaState.mint.equals(lock.mint)) {
        throw new UserError(
          `sender token account ${senderAtaB58} mint mismatch: expected ${encodePubkey(lock.mint)}, got ${encodePubkey(senderTaState.mint)}`
        );
      }
    }

    const [feeChoice, senderSol, rentProfile] = await Promise.all([
      resolveInitialPriorityFee(client, explicitPriorityFee, maxPriorityFee, [
        programIdB58,
        lock.escrowPdaB58,
      ]),
      client.getBalance(senderB58, { commitment }),
      getClusterRentProfile(client, { commitment }),
    ]);

    const estFee = estimateTxFeeLamports(
      andClose ? DEFAULT_REFUND_AND_CLOSE_CU_ESTIMATE : DEFAULT_REFUND_CU_ESTIMATE,
      feeChoice.microLamports,
      1
    );
    assertFeePayerRentSafe(senderSol.lamports, 0n, estFee, "sender", rentProfile.zeroByteRent);

    const refundIx = buildRefundIx({
      programId: programIdBuf,
      lockId,
      sender: lock.sender,
      mint: lock.mint,
      senderTokenAccount: lock.isNative ? undefined : senderAtaB58,
    });
    const closeIx = andClose
      ? buildCloseIx({ programId: programIdBuf, lockId, sender: lock.sender })
      : null;

    const { confirmTimeoutMs, confirmPollMs } = resolveConfirmTiming(ctx, args);
    const sleepFn = (ctx && ctx.sleepFn) || defaultSleep;
    const stderr = (ctx && ctx.stderr) || process.stderr;

    const exec = await executeSignedTransaction(ctx, {
      client,
      send,
      feePayer: senderBuf,
      signers: [senderKp],
      initialPriorityFee: feeChoice.microLamports,
      maxPriorityFee,
      maxAttempts,
      confirmCommitment: commitment,
      confirmTimeoutMs,
      confirmPollMs,
      buildInstructions: ({ priorityFeeMicroLamports }) => {
        const instructions = [buildSetComputeUnitPriceIx(priorityFeeMicroLamports), refundIx];
        if (closeIx) instructions.push(closeIx);
        return instructions;
      },
      checkSettledOnRetry: makeSettledChecker({
        client,
        programIdB58,
        lockId,
        targetCommitment: commitment,
        evalState: (current) => {
          if (current === null) {
            return { settled: andClose };
          }
          if (current.status === LockStatus.Refunded) {
            if (andClose) {
              const msg =
                "WARNING: lock is already Refunded on-chain, but escrow_pda is NOT yet Closed (--and-close incomplete); run `close` to reclaim rent";
              warnings.push(msg);
              stderr.write(msg + "\n");
              throw new UserError(msg);
            }
            return { settled: true };
          }
          if (current.status === LockStatus.Claimed) {
            throw new UserError("lock was claimed on-chain while retrying Refund");
          }
          return { settled: false };
        },
        confirmTimeoutMs,
        confirmPollMs,
        sleepFn,
      }),
    });

    const out = {
      dryRun: exec.dryRun,
      sent: exec.sent,
      confirmed: exec.confirmed,
      cluster,
      action: "refund",
      andClose,
      instructionCount: closeIx ? 3 : 2,
      program: formatProgramInfo(programInfo),
      consensusClock: formatClock(clock),
      lockId: lockIdHex,
      escrowPda: lock.escrowPdaB58,
      vaultPda: vaultPdaB58,
      asset: assetInfo ? assetInfo.asset : "sol",
      symbol: assetInfo ? assetInfo.symbol : "SOL",
      mint: encodePubkey(lock.mint),
      sender: senderB58,
      senderAta: senderAtaB58,
      amountUnits: lock.amount.toString(),
      amount: assetInfo ? formatUnits(lock.amount, assetInfo.decimals) : null,
      timelock: lock.timelock.toString(),
      signature: exec.signature,
      txBase64: exec.signed ? exec.signed.base64 : null,
      txBytesLength: exec.signed ? exec.signed.txBytes.length : null,
      recentBlockhash: exec.recentBlockhash,
      lastValidBlockHeight: exec.lastValidBlockHeight,
      priorityFeeMicroLamports: exec.priorityFeeMicroLamports,
      maxPriorityFeeMicroLamports: maxPriorityFee.toString(),
      priorityFeeSource: feeChoice.source,
      simulation: exec.simulation,
      attempts: exec.attempts,
      attemptHistory: exec.attemptHistory,
      stablecoinIssuerFreezeRisk,
      mintFreezeAuthority,
      warnings,
    };
    if (sw) out.swap = formatSwapSummary(sw);
    if (exec.settledViaStateCheck) {
      out.settledViaStateCheck = true;
      out.confirmationCommitment = exec.confirmationCommitment;
    }
    return out;
  } finally {
    zeroizeKeypair(senderKp);
  }
}

/**
 * 9. `close`: build, simulate (dummy-signed on dry-run; live-signed on `--send`), and
 * (only with `--send`) broadcast `[SetComputeUnitPrice, Close]`, reclaiming 100% of remaining
 * `escrow_pda` lamports to `sender`.
 */
async function close(ctx, rawArgs) {
  const fsMod = (ctx && ctx.fs) || nodeFs;
  const env = (ctx && ctx.env) || process.env;
  const { args, sw, cluster } = bindSwap(rawArgs, "close", { env, fsMod });
  const warnings = [];
  if (!sw) warnings.push(NO_SWAP_WARNING);
  const commitment = resolveCommitment(cluster, args.commitment, warnings);
  const send = Boolean(args.send);
  const allowNoIntent = Boolean(args.allowNoIntent);
  const maxAttempts = parseSafeUint(
    "--max-attempts",
    args.maxAttempts !== undefined ? args.maxAttempts : DEFAULT_MAX_SEND_ATTEMPTS,
    { min: 1, max: 10 }
  );

  const { maxPriorityFee, explicitPriorityFee } = parseFeeLimits(args);
  const { buf: programIdBuf, b58: programIdB58 } = validateProgramIdArg(args, env);
  const { lockId, lockIdHex, parsedParams } = parseLockQuery(args, cluster);
  const { pubkey: escrowPdaBuf } = deriveEscrowPda(programIdBuf, lockId);

  assertSwapPendingIntent(sw, "close", {
    lockId,
    escrowPdaBuf,
    timelock: parsedParams && parsedParams.timelock !== undefined ? parsedParams.timelock : null,
    send,
    allowNoIntent,
    warnings,
  });

  const { kp: senderKp, keyLabel } = await resolveKeypair(ctx, args, fsMod);
  try {
    const senderBuf = senderKp.publicKey32;
    const senderB58 = encodePubkey(senderBuf);

    assertSignerMatchesSwap(sw, "close", senderBuf, keyLabel);

    const client = buildRpcClient(ctx, args, cluster, {
      maxPriorityFeeMicroLamports: maxPriorityFee,
      warnings,
    });

    const programInfo = await verifyProgramGate(client, programIdB58, cluster, commitment);
    if (programInfo.warning) warnings.push(programInfo.warning);

    const lock = await client.getEscrowLock(programIdB58, lockId, { commitment });
    if (lock === null) {
      throw new UserError(
        `escrow lock ${lockIdHex} does not exist on-chain (already closed or never initialized)`
      );
    }
    assertLockMatchesParams(lock, parsedParams);
    assertSwapPendingIntent(sw, "close", {
      lockId,
      escrowPdaBuf,
      timelock: lock.timelock,
      send,
      allowNoIntent,
      warnings: null,
    });

    if (!senderBuf.equals(lock.sender)) {
      throw new UserError(
        `key mismatch: ${keyLabel} pubkey ${senderB58} is not lock.sender (${encodePubkey(lock.sender)}); only sender can close escrow_pda`
      );
    }
    if (lock.status !== LockStatus.Claimed && lock.status !== LockStatus.Refunded) {
      throw new UserError(
        `refusing close: lock ${lockIdHex} status is ${lock.statusName} (must be Claimed or Refunded; never close an Open lock)`
      );
    }

    const [feeChoice, senderSol, rentProfile] = await Promise.all([
      resolveInitialPriorityFee(client, explicitPriorityFee, maxPriorityFee, [
        programIdB58,
        lock.escrowPdaB58,
      ]),
      client.getBalance(senderB58, { commitment }),
      getClusterRentProfile(client, { commitment }),
    ]);

    const estFee = estimateTxFeeLamports(DEFAULT_CLOSE_CU_ESTIMATE, feeChoice.microLamports, 1);
    assertFeePayerRentSafe(senderSol.lamports, 0n, estFee, "sender", rentProfile.zeroByteRent);

    const closeIx = buildCloseIx({
      programId: programIdBuf,
      lockId,
      sender: lock.sender,
    });

    const { confirmTimeoutMs, confirmPollMs } = resolveConfirmTiming(ctx, args);
    const sleepFn = (ctx && ctx.sleepFn) || defaultSleep;

    const exec = await executeSignedTransaction(ctx, {
      client,
      send,
      feePayer: senderBuf,
      signers: [senderKp],
      initialPriorityFee: feeChoice.microLamports,
      maxPriorityFee,
      maxAttempts,
      confirmCommitment: commitment,
      confirmTimeoutMs,
      confirmPollMs,
      buildInstructions: ({ priorityFeeMicroLamports }) => [
        buildSetComputeUnitPriceIx(priorityFeeMicroLamports),
        closeIx,
      ],
      checkSettledOnRetry: makeSettledChecker({
        client,
        programIdB58,
        lockId,
        targetCommitment: commitment,
        evalState: (current) => ({ settled: current === null }),
        confirmTimeoutMs,
        confirmPollMs,
        sleepFn,
      }),
    });

    const out = {
      dryRun: exec.dryRun,
      sent: exec.sent,
      confirmed: exec.confirmed,
      cluster,
      action: "close",
      program: formatProgramInfo(programInfo),
      lockId: lockIdHex,
      escrowPda: lock.escrowPdaB58,
      previousStatus: lock.statusName,
      sender: senderB58,
      escrowLamportsReclaimed: lock.lamports.toString(),
      signature: exec.signature,
      txBase64: exec.signed ? exec.signed.base64 : null,
      txBytesLength: exec.signed ? exec.signed.txBytes.length : null,
      recentBlockhash: exec.recentBlockhash,
      lastValidBlockHeight: exec.lastValidBlockHeight,
      priorityFeeMicroLamports: exec.priorityFeeMicroLamports,
      maxPriorityFeeMicroLamports: maxPriorityFee.toString(),
      priorityFeeSource: feeChoice.source,
      simulation: exec.simulation,
      attempts: exec.attempts,
      attemptHistory: exec.attemptHistory,
      warnings,
    };
    if (sw) out.swap = formatSwapSummary(sw);
    if (exec.settledViaStateCheck) {
      out.settledViaStateCheck = true;
      out.confirmationCommitment = exec.confirmationCommitment;
    }
    return out;
  } finally {
    zeroizeKeypair(senderKp);
  }
}

/**
 * 10. `check-program`: standalone dual-RPC cluster identity + program immutability verification.
 */
async function checkProgram(ctx, args) {
  const env = (ctx && ctx.env) || process.env;
  const cluster = normalizeCluster(args.cluster, env);
  const warnings = [];
  const commitment = resolveCommitment(cluster, args.commitment, warnings);
  const { b58: programIdB58 } = validateProgramIdArg(args, env);

  const client = buildRpcClient(ctx, args, cluster, { warnings });
  const clusterInfo = await client.verifyCluster();
  const programInfo = await verifyProgramGate(client, programIdB58, cluster, commitment);
  if (programInfo.warning) warnings.push(programInfo.warning);

  return {
    cluster: clusterInfo.cluster,
    genesisHash: clusterInfo.genesisHash,
    endpoints: clusterInfo.endpoints.map(redactEndpointUrl),
    commitment: cluster === "mainnet-beta" ? "finalized" : commitment,
    ...formatProgramInfo(programInfo),
    warnings,
  };
}

/**
 * 11. `sweep`: fail-closed wallet sweep for Native SOL (`--asset sol`, default) or allowlisted
 * SPL Token v1 stablecoins (`--asset usdc|usdt`), dry-run by default (`--send` required to sign
 * and broadcast).
 */
async function sweep(ctx, args) {
  const fsMod = (ctx && ctx.fs) || nodeFs;
  const env = (ctx && ctx.env) || process.env;
  const cluster = normalizeCluster(args.cluster, env);
  const warnings = [];
  const commitment = resolveCommitment(cluster, args.commitment, warnings);
  const send = Boolean(args.send);
  const allowPlainHttp = Boolean(args.allowPlainHttp);
  const forceSolWithTokens = Boolean(args.forceSolWithTokens);

  if (args.closeAta && args.noCloseAta) {
    throw new UserError("cannot specify both --close-ata and --no-close-ata");
  }
  const closeAta = args.noCloseAta ? false : true;

  // Mainnet dual-RPC & HTTPS transport gates (before any RPC call).
  if (args.allowSingleRpc && cluster === "mainnet-beta") {
    throw new UserError(
      "--allow-single-rpc is forbidden on mainnet-beta: dual-RPC consensus (>= 2 distinct endpoints) is mandatory"
    );
  }
  if (allowPlainHttp && cluster === "mainnet-beta") {
    throw new UserError(
      "--allow-plain-http is forbidden on mainnet-beta: https:// RPC endpoints are mandatory"
    );
  }
  if (!(ctx && ctx.rpcClient)) {
    const endpoints = resolveRpcEndpoints(cluster, args, env);
    for (const rawEp of endpoints) {
      let parsedEp;
      try {
        parsedEp = new URL(rawEp);
      } catch {
        throw new UserError(`invalid RPC URL: ${redactEndpointUrl(rawEp)}`);
      }
      if (parsedEp.protocol === "http:") {
        if (cluster === "mainnet-beta") {
          throw new UserError(
            `refusing plain http:// RPC endpoint ${redactEndpointUrl(rawEp)} on mainnet-beta (https:// required)`
          );
        }
        if (!allowPlainHttp) {
          throw new UserError(
            `refusing plain http:// RPC endpoint ${redactEndpointUrl(rawEp)} without --allow-plain-http (https:// required)`
          );
        }
      }
    }
  }

  // Validate --max-send-attempts / --max-attempts
  if (args.maxSendAttempts !== undefined && args.maxAttempts !== undefined) {
    const a = parseSafeUint("--max-send-attempts", args.maxSendAttempts, { min: 1, max: 10 });
    const b = parseSafeUint("--max-attempts", args.maxAttempts, { min: 1, max: 10 });
    if (a !== b) {
      throw new UserError("--max-send-attempts and --max-attempts disagree");
    }
  }
  const maxAttempts = parseSafeUint(
    args.maxSendAttempts !== undefined ? "--max-send-attempts" : "--max-attempts",
    args.maxSendAttempts !== undefined
      ? args.maxSendAttempts
      : args.maxAttempts !== undefined
        ? args.maxAttempts
        : DEFAULT_MAX_SEND_ATTEMPTS,
    { min: 1, max: 10 }
  );

  // Validate --confirm-timeout-s / --confirm-timeout-secs
  if (args.confirmTimeoutS !== undefined && args.confirmTimeoutSecs !== undefined) {
    const a = parseSafeUint("--confirm-timeout-s", args.confirmTimeoutS, { min: 1, max: 3600 });
    const b = parseSafeUint("--confirm-timeout-secs", args.confirmTimeoutSecs, {
      min: 1,
      max: 3600,
    });
    if (a !== b) {
      throw new UserError("--confirm-timeout-s and --confirm-timeout-secs disagree");
    }
  }
  const confirmTimeoutSecsArg =
    args.confirmTimeoutS !== undefined ? args.confirmTimeoutS : args.confirmTimeoutSecs;
  const { confirmTimeoutMs, confirmPollMs } = resolveConfirmTiming(ctx, {
    confirmTimeoutSecs: confirmTimeoutSecsArg,
    confirmPollMs: args.confirmPollMs,
  });

  const timeoutMs =
    args.timeoutMs !== undefined
      ? parseSafeUint("--timeout-ms", args.timeoutMs, { min: 1, max: 600_000 })
      : undefined;

  // Priority fee cap enforcement (default 100_000, caller may raise up to 10_000_000 microLamports/CU).
  const maxPriorityFee =
    args.maxPriorityFee !== undefined
      ? parseU64Arg("--max-priority-fee", args.maxPriorityFee, {
          min: 0n,
          max: MAX_SWEEP_PRIORITY_FEE_MICRO_LAMPORTS,
        })
      : DEFAULT_MAX_PRIORITY_FEE_MICRO_LAMPORTS;
  let explicitPriorityFee = null;
  if (args.priorityFee !== undefined) {
    explicitPriorityFee = parseU64Arg("--priority-fee", args.priorityFee);
    if (explicitPriorityFee > maxPriorityFee) {
      throw new UserError(
        `--priority-fee ${explicitPriorityFee} microLamports/CU exceeds --max-priority-fee cap ${maxPriorityFee}`
      );
    }
  }

  const explicitComputeUnits =
    args.computeUnits !== undefined
      ? parseSafeUint("--compute-units", args.computeUnits, {
          min: 1,
          max: SOLANA_MAX_COMPUTE_UNITS,
        })
      : null;

  // Resolve allowlisted asset & optional --mint cross-check.
  let assetInfo;
  if (args.asset !== undefined) {
    assetInfo = resolveAsset(cluster, args.asset);
    if (args.mint !== undefined) {
      const mintBuf = parsePubkeyArg("--mint", args.mint);
      if (!mintBuf.equals(assetInfo.mint)) {
        throw new UserError(
          `--mint ${encodePubkey(mintBuf)} does not match allowlisted ${assetInfo.symbol} mint ${assetInfo.mintB58} on ${cluster}`
        );
      }
    }
  } else if (args.mint !== undefined) {
    const mintBuf = parsePubkeyArg("--mint", args.mint);
    assetInfo = lookupAssetByMint(cluster, mintBuf);
    if (!assetInfo) {
      throw new UserError(
        `--mint ${encodePubkey(mintBuf)} is not allowlisted on ${cluster} (only pinned cluster SPL Token v1 mints are permitted)`
      );
    }
  } else {
    assetInfo = resolveAsset(cluster, "sol");
  }

  // Validate --to: canonical Base58 32-byte pubkey, not reserved/SystemProgram, strictly on Ed25519 curve.
  const toBuf = parsePubkeyArg("--to", need(args, "to"));
  const toB58 = encodePubkey(toBuf);
  if (isReservedPartyPubkey(toBuf)) {
    throw new UserError(
      `refusing reserved Solana system/program/mint address as --to destination: ${toB58}`
    );
  }
  if (!isOnEd25519Curve(toBuf)) {
    throw new UserError(
      `refusing off-curve --to pubkey ${toB58}: PDAs and off-curve program addresses cannot sign and would permanently strand swept funds`
    );
  }

  const { kp: fromKp } = await resolveKeypair(ctx, args, fsMod);
  try {
    const fromBuf = fromKp.publicKey32;
    const fromB58 = encodePubkey(fromBuf);

    if (fromBuf.equals(toBuf)) {
      throw new UserError(
        `refusing self-sweep: --to (${toB58}) must not equal signer address (${fromB58})`
      );
    }

    const client = buildRpcClient(ctx, args, cluster, {
      maxPriorityFeeMicroLamports: maxPriorityFee,
      timeoutMs,
      warnings,
    });
    const sleepFn = (ctx && ctx.sleepFn) || defaultSleep;

    // -------------------- NATIVE SOL SWEEP --------------------
    if (assetInfo.isNative) {
      const [fromSol, destSol, destAcctInfo, rentProfile] = await Promise.all([
        client.getBalance(fromB58, { commitment }),
        client.getBalance(toB58, { commitment }),
        client.getAccountInfo(toB58, { commitment }),
        getClusterRentProfile(client, { commitment }),
      ]);

      const assertPlainSystemDest = (info) => {
        if (info === null) return;
        if (info.executable) {
          throw new UserError(`refusing executable program account ${toB58} as sweep destination`);
        }
        const sysOwner = encodePubkey(SYSTEM_PROGRAM_ID);
        if (info.owner && info.owner !== sysOwner) {
          throw new UserError(
            `refusing non-System program-owned account ${toB58} (owner ${info.owner}) as sweep destination`
          );
        }
        if (info.data && info.data.length > 0) {
          throw new UserError(
            `refusing data-bearing account ${toB58} (${info.data.length} bytes) as sweep destination`
          );
        }
      };
      assertPlainSystemDest(destAcctInfo);

      if (forceSolWithTokens) {
        warnings.push(
          "WARNING [--force-sol-with-tokens]: skipping SPL token balance guard before SOL sweep"
        );
      } else {
        const splAssets = Object.values(CLUSTER_ASSETS[cluster]).filter((a) => !a.isNative);
        const ataStates = await Promise.all(
          splAssets.map(async (splAsset) => {
            const { pubkey: ataBuf } = findAssociatedTokenAddressSync(fromBuf, splAsset.mint);
            const taState = await client.getSplAccountState(encodePubkey(ataBuf), { commitment });
            return { splAsset, taState };
          })
        );
        const nonZero = ataStates.filter(({ taState }) => taState !== null && taState.amount > 0n);
        if (nonZero.length > 0) {
          const details = nonZero
            .map(
              ({ splAsset, taState }) =>
                `${splAsset.symbol} (${formatUnits(taState.amount, splAsset.decimals)}, ${taState.amount} units)`
            )
            .join(", ");
          throw new UserError(
            `refusing SOL sweep while wallet still holds SPL tokens (${details}): sweep USDC/USDT first before sweeping SOL (SOL is required to pay SPL transfer fees), or pass --force-sol-with-tokens to override`
          );
        }
        const emptyReclaimable = ataStates.filter(
          ({ taState }) =>
            taState !== null &&
            taState.amount === 0n &&
            !taState.isFrozen &&
            (taState.closeAuthority === null || taState.closeAuthority.equals(fromBuf))
        );
        for (const { splAsset, taState } of emptyReclaimable) {
          warnings.push(
            `WARNING [emptySplAtaRent]: empty ${splAsset.symbol} ATA holds ${taState.lamports} lamports of reclaimable rent; run sweep --asset ${splAsset.asset} --close-ata first to recover it`
          );
        }
      }

      const computeUnits =
        explicitComputeUnits !== null ? explicitComputeUnits : DEFAULT_SWEEP_SOL_CU;
      const feeChoice = await resolveInitialPriorityFee(
        client,
        explicitPriorityFee,
        maxPriorityFee,
        [fromB58, toB58]
      );

      const balanceLamports = fromSol.lamports;
      const destBalanceLamports = destSol.lamports;

      const computeSolAmounts = (priorityFeeMicroLamports) => {
        const feeLamports = estimateTxFeeLamports(computeUnits, priorityFeeMicroLamports, 1);
        const sweepLamports = balanceLamports - feeLamports;
        if (sweepLamports <= 0n) {
          throw new UserError(
            `insufficient SOL balance to sweep: have ${balanceLamports} lamports, tx fee requires ${feeLamports} lamports`
          );
        }
        if (destBalanceLamports === 0n && sweepLamports < rentProfile.zeroByteRent) {
          throw new UserError(
            `SOL sweep amount (${sweepLamports} lamports) is below rent-exemption minimum ${rentProfile.zeroByteRent} lamports for zero-balance destination ${toB58}`
          );
        }
        if (sweepLamports < rentProfile.zeroByteRent) {
          throw new UserError(
            `SOL balance after fee (${sweepLamports} lamports) is below rent-exemption minimum ${rentProfile.zeroByteRent} lamports (Solana validate_fee_payer requires balance - fee >= rent)`
          );
        }
        if (destBalanceLamports + sweepLamports < rentProfile.zeroByteRent) {
          throw new UserError(
            `destination post-sweep SOL balance (${destBalanceLamports + sweepLamports} lamports) would be below rent-exemption minimum ${rentProfile.zeroByteRent} lamports`
          );
        }
        return { feeLamports, sweepLamports };
      };

      let lastComputed = computeSolAmounts(feeChoice.microLamports);

      const exec = await executeSignedTransaction(ctx, {
        client,
        send,
        feePayer: fromBuf,
        signers: [fromKp],
        initialPriorityFee: feeChoice.microLamports,
        maxPriorityFee,
        maxAttempts,
        confirmCommitment: commitment,
        confirmTimeoutMs,
        confirmPollMs,
        buildInstructions: ({ priorityFeeMicroLamports }) => {
          lastComputed = computeSolAmounts(priorityFeeMicroLamports);
          return [
            buildSetComputeUnitLimitIx(computeUnits),
            buildSetComputeUnitPriceIx(priorityFeeMicroLamports),
            buildSystemTransferIx({
              fromPubkey: fromBuf,
              toPubkey: toBuf,
              lamports: lastComputed.sweepLamports,
            }),
          ];
        },
        checkSettledOnRetry: async () => {
          const curConfirmed = await client.getBalance(fromB58, { commitment: "confirmed" });
          if (curConfirmed.lamports !== 0n) {
            return { settled: false };
          }
          if (commitment !== "finalized") {
            return { settled: true, commitment: "confirmed" };
          }
          const graceMs = Math.min(confirmTimeoutMs || 15_000, 15_000);
          const pollInterval =
            confirmPollMs !== undefined ? confirmPollMs : DEFAULT_CONFIRM_POLL_MS;
          const deadline = Date.now() + graceMs;
          while (true) {
            try {
              const curFinal = await client.getBalance(fromB58, { commitment: "finalized" });
              if (curFinal.lamports === 0n) {
                return { settled: true, commitment: "finalized" };
              }
            } catch (e) {
              if (e instanceof UserError) throw e;
            }
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
              return { settled: true, commitment: "confirmed" };
            }
            await sleepFn(Math.min(pollInterval, remaining));
          }
        },
      });

      const out = {
        ok: true,
        command: "sweep",
        dryRun: exec.dryRun,
        cluster,
        asset: "sol",
        from: fromB58,
        to: toB58,
        balanceLamports: balanceLamports.toString(),
        sweepLamports: lastComputed.sweepLamports.toString(),
        feeLamports: lastComputed.feeLamports.toString(),
        destinationBalanceLamports: destBalanceLamports.toString(),
        computeUnits,
        priorityFeeMicroLamports: exec.priorityFeeMicroLamports,
        maxPriorityFeeMicroLamports: maxPriorityFee.toString(),
        priorityFeeSource: feeChoice.source,
        simulated: Boolean(exec.simulation && exec.simulation.ok),
        sent: exec.sent,
        confirmed: exec.confirmed,
        signature: exec.signature,
        simulation: exec.simulation,
        attempts: exec.attempts,
        warnings,
      };
      if (exec.settledViaStateCheck) {
        out.settledViaStateCheck = true;
        out.confirmationCommitment = exec.confirmationCommitment;
      }
      return out;
    }

    // -------------------- SPL TOKEN v1 SWEEP (USDC / USDT) --------------------
    const { pubkey: sourceAtaBuf } = findAssociatedTokenAddressSync(fromBuf, assetInfo.mint);
    const sourceAtaB58 = encodePubkey(sourceAtaBuf);
    const { pubkey: destAtaBuf } = findAssociatedTokenAddressSync(toBuf, assetInfo.mint);
    const destAtaB58 = encodePubkey(destAtaBuf);

    const [fromSol, destAcctInfo, mintState, sourceTaState, destTaState, rentProfile] =
      await Promise.all([
        client.getBalance(fromB58, { commitment }),
        client.getAccountInfo(toB58, { commitment }),
        client.getSplMintState(assetInfo.mintB58, { commitment }),
        client.getSplAccountState(sourceAtaB58, { commitment }),
        client.getSplAccountState(destAtaB58, { commitment }),
        getClusterRentProfile(client, { commitment }),
      ]);

    if (destAcctInfo !== null) {
      if (destAcctInfo.executable) {
        throw new UserError(`refusing executable program account ${toB58} as sweep destination`);
      }
      const sysOwner = encodePubkey(SYSTEM_PROGRAM_ID);
      if (destAcctInfo.owner && destAcctInfo.owner !== sysOwner) {
        throw new UserError(
          `refusing non-System program-owned account ${toB58} (owner ${destAcctInfo.owner}) as sweep destination`
        );
      }
      if (destAcctInfo.data && destAcctInfo.data.length > 0) {
        throw new UserError(
          `refusing data-bearing account ${toB58} (${destAcctInfo.data.length} bytes) as sweep destination`
        );
      }
    }

    if (mintState === null || !mintState.isInitialized) {
      throw new UserError(`SPL mint ${assetInfo.mintB58} does not exist or is uninitialized`);
    }
    if (mintState.decimals !== assetInfo.decimals) {
      throw new UserError(
        `SPL mint ${assetInfo.mintB58} decimals mismatch: expected ${assetInfo.decimals}, got ${mintState.decimals}`
      );
    }
    let stablecoinIssuerFreezeRisk = false;
    let mintFreezeAuthority = null;
    if (mintState.hasFreezeAuthority) {
      stablecoinIssuerFreezeRisk = true;
      mintFreezeAuthority = mintState.freezeAuthorityB58;
      warnings.push(
        `WARNING [stablecoinIssuerFreezeRisk]: ${assetInfo.symbol} mint ${assetInfo.mintB58} has active freezeAuthority ${mintState.freezeAuthorityB58}`
      );
    }

    if (sourceTaState === null) {
      throw new UserError(`source ${assetInfo.symbol} ATA ${sourceAtaB58} does not exist`);
    }
    if (sourceTaState.isFrozen) {
      throw new UserError(
        `refusing sweep: source ${assetInfo.symbol} ATA ${sourceAtaB58} is FROZEN`
      );
    }
    if (sourceTaState.state !== SplAccountState.Initialized) {
      throw new UserError(
        `refusing sweep: source ${assetInfo.symbol} ATA ${sourceAtaB58} state is ${sourceTaState.stateName}, expected Initialized`
      );
    }
    if (!sourceTaState.mint.equals(assetInfo.mint)) {
      throw new UserError(
        `source ATA ${sourceAtaB58} mint mismatch: expected ${assetInfo.mintB58}, got ${encodePubkey(sourceTaState.mint)}`
      );
    }
    if (!sourceTaState.owner.equals(fromBuf)) {
      throw new UserError(
        `source ATA ${sourceAtaB58} owner mismatch: expected ${fromB58}, got ${encodePubkey(sourceTaState.owner)}`
      );
    }
    // AG B-M2: Allow close-only CloseAccount when source ATA has zero balance AND closeAta === true
    // so ~0.00203928 SOL of empty SPL source ATA rent is reclaimed instead of stranded forever.
    const closeOnly = sourceTaState.amount === 0n && closeAta === true;
    if (sourceTaState.amount <= 0n && !closeOnly) {
      throw new UserError(
        `source ${assetInfo.symbol} ATA ${sourceAtaB58} has zero balance (nothing to sweep)`
      );
    }
    if (
      closeAta &&
      sourceTaState.closeAuthority !== null &&
      !sourceTaState.closeAuthority.equals(fromBuf)
    ) {
      throw new UserError(
        `cannot close source ATA ${sourceAtaB58}: closeAuthority is ${encodePubkey(sourceTaState.closeAuthority)}, not signer ${fromB58} (pass --no-close-ata to transfer without closing)`
      );
    }

    let createsDestinationAta = false;
    let createAtaIx = null;
    if (!closeOnly) {
      if (destTaState !== null) {
        if (destTaState.isFrozen) {
          throw new UserError(
            `refusing sweep: destination ${assetInfo.symbol} ATA ${destAtaB58} is FROZEN`
          );
        }
        if (destTaState.state !== SplAccountState.Initialized) {
          throw new UserError(
            `refusing sweep: destination ${assetInfo.symbol} ATA ${destAtaB58} state is ${destTaState.stateName}, expected Initialized`
          );
        }
        if (!destTaState.mint.equals(assetInfo.mint)) {
          throw new UserError(
            `destination ATA ${destAtaB58} mint mismatch: expected ${assetInfo.mintB58}, got ${encodePubkey(destTaState.mint)}`
          );
        }
        if (!destTaState.owner.equals(toBuf)) {
          throw new UserError(
            `destination ATA ${destAtaB58} owner mismatch: expected ${toB58}, got ${encodePubkey(destTaState.owner)}`
          );
        }
      } else {
        createsDestinationAta = true;
        createAtaIx = buildCreateAtaIdempotentIx({
          payer: fromBuf,
          owner: toBuf,
          mint: assetInfo.mint,
        });
        if (!createAtaIx.ata.equals(destAtaBuf)) {
          throw new UserError("internal error: derived destination ATA mismatch");
        }
      }
    }

    const computeUnits =
      explicitComputeUnits !== null
        ? explicitComputeUnits
        : createsDestinationAta
          ? DEFAULT_SWEEP_SPL_CREATE_ATA_CU
          : DEFAULT_SWEEP_SPL_CU;

    const feeChoice = await resolveInitialPriorityFee(
      client,
      explicitPriorityFee,
      maxPriorityFee,
      [sourceAtaB58, destAtaB58, assetInfo.mintB58]
    );

    const solBalanceLamports = fromSol.lamports;
    const reclaimedRentLamports = closeAta ? sourceTaState.lamports : 0n;
    const upfrontAtaRent = createsDestinationAta ? rentProfile.ataRent : 0n;

    const checkSplSolSufficiency = (priorityFeeMicroLamports) => {
      const feeLamports = estimateTxFeeLamports(computeUnits, priorityFeeMicroLamports, 1);
      const requiredUpfront = feeLamports + upfrontAtaRent;
      if (solBalanceLamports < requiredUpfront) {
        throw new UserError(
          `insufficient SOL balance for ${assetInfo.symbol} sweep: have ${solBalanceLamports} lamports, need at least ${requiredUpfront} (fee ${feeLamports}${createsDestinationAta ? ` + destination ATA rent ${upfrontAtaRent}` : ""})`
        );
      }
      const afterFee = solBalanceLamports - feeLamports;
      if (afterFee !== 0n && afterFee < rentProfile.zeroByteRent) {
        throw new UserError(
          `signer post-fee SOL balance (${afterFee} lamports) is below rent-exemption minimum ${rentProfile.zeroByteRent} lamports (Solana validate_fee_payer would reject the transaction)`
        );
      }
      const postTxSol = solBalanceLamports - requiredUpfront + reclaimedRentLamports;
      if (postTxSol !== 0n && postTxSol < rentProfile.zeroByteRent) {
        throw new UserError(
          `signer post-tx SOL balance (${postTxSol} lamports) is below rent-exemption minimum ${rentProfile.zeroByteRent} lamports (Solana rent-exemption check would reject the transaction)`
        );
      }
      return feeLamports;
    };

    let lastFeeLamports = checkSplSolSufficiency(feeChoice.microLamports);

    const transferIx = !closeOnly
      ? buildSplTransferCheckedIx({
          sourceTa: sourceAtaBuf,
          mint: assetInfo.mint,
          destinationTa: destAtaBuf,
          owner: fromBuf,
          amount: sourceTaState.amount,
          decimals: assetInfo.decimals,
        })
      : null;
    const closeSourceAtaIx = closeAta
      ? buildSplCloseAccountIx({
          account: sourceAtaBuf,
          destination: fromBuf,
          owner: fromBuf,
        })
      : null;

    const exec = await executeSignedTransaction(ctx, {
      client,
      send,
      feePayer: fromBuf,
      signers: [fromKp],
      initialPriorityFee: feeChoice.microLamports,
      maxPriorityFee,
      maxAttempts,
      confirmCommitment: commitment,
      confirmTimeoutMs,
      confirmPollMs,
      buildInstructions: ({ priorityFeeMicroLamports }) => {
        lastFeeLamports = checkSplSolSufficiency(priorityFeeMicroLamports);
        const instructions = [
          buildSetComputeUnitLimitIx(computeUnits),
          buildSetComputeUnitPriceIx(priorityFeeMicroLamports),
        ];
        if (createAtaIx) instructions.push(createAtaIx);
        if (transferIx) instructions.push(transferIx);
        if (closeSourceAtaIx) instructions.push(closeSourceAtaIx);
        return instructions;
      },
      checkSettledOnRetry: async () => {
        const isSettledState = (ta) => (closeAta ? ta === null : ta !== null && ta.amount === 0n);
        const curConfirmed = await client.getSplAccountState(sourceAtaB58, {
          commitment: "confirmed",
        });
        if (!isSettledState(curConfirmed)) {
          return { settled: false };
        }
        if (commitment !== "finalized") {
          return { settled: true, commitment: "confirmed" };
        }
        const graceMs = Math.min(confirmTimeoutMs || 15_000, 15_000);
        const pollInterval =
          confirmPollMs !== undefined ? confirmPollMs : DEFAULT_CONFIRM_POLL_MS;
        const deadline = Date.now() + graceMs;
        while (true) {
          try {
            const curFinal = await client.getSplAccountState(sourceAtaB58, {
              commitment: "finalized",
            });
            if (isSettledState(curFinal)) {
              return { settled: true, commitment: "finalized" };
            }
          } catch (e) {
            if (e instanceof UserError) throw e;
          }
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            return { settled: true, commitment: "confirmed" };
          }
          await sleepFn(Math.min(pollInterval, remaining));
        }
      },
    });

    const out = {
      ok: true,
      command: "sweep",
      dryRun: exec.dryRun,
      cluster,
      asset: assetInfo.asset,
      symbol: assetInfo.symbol,
      mint: assetInfo.mintB58,
      decimals: assetInfo.decimals,
      from: fromB58,
      to: toB58,
      sourceAta: sourceAtaB58,
      destinationAta: destAtaB58,
      amountUnits: sourceTaState.amount.toString(),
      amount: formatUnits(sourceTaState.amount, assetInfo.decimals),
      createsDestinationAta,
      closesSourceAta: closeAta,
      closeOnly,
      reclaimedRentLamports: reclaimedRentLamports.toString(),
      feeLamports: lastFeeLamports.toString(),
      solBalanceLamports: solBalanceLamports.toString(),
      computeUnits,
      priorityFeeMicroLamports: exec.priorityFeeMicroLamports,
      maxPriorityFeeMicroLamports: maxPriorityFee.toString(),
      priorityFeeSource: feeChoice.source,
      simulated: Boolean(exec.simulation && exec.simulation.ok),
      sent: exec.sent,
      confirmed: exec.confirmed,
      signature: exec.signature,
      simulation: exec.simulation,
      attempts: exec.attempts,
      stablecoinIssuerFreezeRisk,
      mintFreezeAuthority,
      warnings,
    };
    if (exec.settledViaStateCheck) {
      out.settledViaStateCheck = true;
      out.confirmationCommitment = exec.confirmationCommitment;
    }
    return out;
  } finally {
    zeroizeKeypair(fromKp);
  }
}

// ------------------------------------------------------------------ CLI Parsing & Dispatch

const RPC_FLAGS = {
  cluster: "v",
  rpc: "m", // repeatable or comma-separated
  "rpc-2": "v",
  "rpc-fallback": "v",
  "allow-single-rpc": "b",
  "genesis-hash": "v",
  commitment: "v",
};

const LOCK_QUERY_FLAGS = {
  "program-id": "v",
  "lock-id": "v",
  sender: "v",
  receiver: "v",
  asset: "v",
  "amount-units": "v",
  "lock-addr": "v",
  timelock: "v",
};

const TX_SEND_FLAGS = {
  "priority-fee": "v",
  "max-priority-fee": "v",
  "max-attempts": "v",
  "confirm-timeout-secs": "v",
  "confirm-poll-ms": "v",
  send: "b",
};

const SPECS = nullProtoMap({
  keygen: Object.freeze({ flags: nullProtoMap({ out: "v", force: "b", stdout: "b" }) }),
  address: Object.freeze({
    flags: nullProtoMap({ key: "v", "key-file": "v", "key-stdin": "b", expect: "v" }),
  }),
  "sign-message": Object.freeze({
    flags: nullProtoMap({
      key: "v",
      "key-file": "v",
      keypair: "v",
      "key-stdin": "b",
      "keypair-stdin": "b",
      message: "v",
      "message-hex": "v",
      "message-file": "v",
      "message-stdin": "b",
    }),
  }),
  "verify-message": Object.freeze({
    flags: nullProtoMap({
      signer: "v",
      signature: "v",
      message: "v",
      "message-hex": "v",
      "message-file": "v",
      "message-stdin": "b",
    }),
  }),
  balance: Object.freeze({
    flags: nullProtoMap({ ...RPC_FLAGS, address: "v", key: "v", "key-file": "v", asset: "v" }),
    positional: "address",
  }),
  "deposit-plan": Object.freeze({
    flags: nullProtoMap({
      ...RPC_FLAGS,
      swap: "v",
      "allow-plain-http": "b",
      "priority-fee": "v",
      "max-priority-fee": "v",
      "wallet-pubkey": "v",
    }),
  }),
  status: Object.freeze({
    flags: nullProtoMap({
      ...RPC_FLAGS,
      ...LOCK_QUERY_FLAGS,
      swap: "v",
      "claim-cutoff-secs": "v",
      "print-secret": "b",
    }),
  }),
  watch: Object.freeze({
    flags: nullProtoMap({
      ...RPC_FLAGS,
      ...LOCK_QUERY_FLAGS,
      swap: "v",
      "claim-cutoff-secs": "v",
      "print-secret": "b",
      "interval-secs": "v",
      "poll-ms": "v",
      "timeout-secs": "v",
      "max-polls": "v",
      "max-consecutive-errors": "v",
    }),
  }),
  lock: Object.freeze({
    flags: nullProtoMap({
      ...RPC_FLAGS,
      ...TX_SEND_FLAGS,
      swap: "v",
      "allow-no-intent": "b",
      key: "v",
      "key-file": "v",
      "key-stdin": "b",
      "program-id": "v",
      receiver: "v",
      asset: "v",
      "amount-units": "v",
      "lock-addr": "v",
      timelock: "v",
      "sender-ata": "v",
      "min-lock-secs": "v",
    }),
  }),
  claim: Object.freeze({
    flags: nullProtoMap({
      ...RPC_FLAGS,
      ...LOCK_QUERY_FLAGS,
      ...TX_SEND_FLAGS,
      swap: "v",
      "allow-no-intent": "b",
      key: "v",
      "key-file": "v",
      "key-stdin": "b",
      "fee-payer-key": "v",
      "secret-file": "v",
      "receiver-ata": "v",
      "compute-units": "v",
      "claim-cutoff-secs": "v",
      "ignore-cutoff": "b",
      "emit-signed-tx": "b",
    }),
  }),
  refund: Object.freeze({
    flags: nullProtoMap({
      ...RPC_FLAGS,
      ...LOCK_QUERY_FLAGS,
      ...TX_SEND_FLAGS,
      swap: "v",
      "allow-no-intent": "b",
      key: "v",
      "key-file": "v",
      "key-stdin": "b",
      "sender-ata": "v",
      "and-close": "b",
    }),
  }),
  close: Object.freeze({
    flags: nullProtoMap({
      ...RPC_FLAGS,
      ...LOCK_QUERY_FLAGS,
      ...TX_SEND_FLAGS,
      swap: "v",
      "allow-no-intent": "b",
      key: "v",
      "key-file": "v",
      "key-stdin": "b",
    }),
  }),
  "check-program": Object.freeze({
    flags: nullProtoMap({ ...RPC_FLAGS, "program-id": "v" }),
  }),
  sweep: Object.freeze({
    flags: nullProtoMap({
      ...RPC_FLAGS,
      ...TX_SEND_FLAGS,
      "allow-plain-http": "b",
      to: "v",
      asset: "v",
      mint: "v",
      "close-ata": "b",
      "no-close-ata": "b",
      "force-sol-with-tokens": "b",
      "compute-units": "v",
      key: "v",
      "key-file": "v",
      keypair: "v",
      "key-stdin": "b",
      json: "b",
      "timeout-ms": "v",
      "confirm-timeout-s": "v",
      "max-send-attempts": "v",
    }),
  }),
});

const COMMANDS = nullProtoMap({
  keygen,
  address,
  "sign-message": signMessage,
  "verify-message": verifyMessage,
  balance,
  "deposit-plan": depositPlan,
  status,
  watch,
  lock,
  claim,
  refund,
  close,
  "check-program": checkProgram,
  sweep,
});

const camel = (s) => s.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());

function formatHelp() {
  return [
    "No1d Swap — Solana HTLC Off-Chain CLI (fail-closed, dry-run by default)",
    "",
    "Usage:",
    "  node sol/scripts/live.js <command> [flags]",
    "",
    "Commands:",
    "  keygen          Generate a fresh Ed25519 Solana keypair (--out FILE mode 0600, or --stdout pipe)",
    "  address         Print canonical Base58 public key for --key FILE or --key-stdin [--expect BASE58]",
    "  sign-message    Offline domain-locked Ed25519 sign for no1d-swap-sol-v1 handover tuples (--keypair-stdin|--keypair)",
    "  verify-message  Offline read-only Ed25519 verify for no1d-swap-sol-v1 handover tuples (--signer --signature)",
    "  balance         Dual-RPC SOL balance (+ optional --asset usdt|usdc ATA balance & frozen status)",
    "  deposit-plan    Read-only dual-RPC deposit, rent & fee calculator for a --swap FILE (zero private keys)",
    "  status          Dual-RPC consensus clock, program immutability, escrow lock, SPL vault & reveal status",
    "  watch           Poll dual-RPC getEscrowLock until Claimed (Poseidon2b-verified), Refunded, or timeout",
    "  lock            Simulate non-broadcastable dry-run or (--send) broadcast InitLock (SOL / USDT / USDC)",
    "  claim           Local pre-reveal verify (zero remote secret on dry-run) or (--send) parallel broadcast Claim",
    "  refund          Simulate non-broadcastable dry-run or (--send) broadcast Refund (optional --and-close)",
    "  close           Simulate non-broadcastable dry-run or (--send) broadcast Close to reclaim escrow_pda rent",
    "  check-program   Verify dual-RPC cluster genesis hash and HTLC program immutability",
    "  sweep           Fail-closed sweep of Native SOL or allowlisted SPL USDC/USDT to an Ed25519 --to address",
    "",
    "Common flags:",
    "  --swap FILE                     Bind read-only to a swap-cli Solana swap file (never modified)",
    "  --key-stdin                     Read Ed25519 key (64-hex seed or 64-byte JSON array) from non-TTY stdin",
    "  --allow-no-intent               Permit --send with --swap FILE when pending_intent is absent",
    "  --cluster devnet|mainnet-beta   Target Solana cluster (default: devnet)",
    "  --genesis-hash BASE58           Override expected genesis hash (devnet/local validator only; forbidden on mainnet-beta)",
    "  --rpc URL [--rpc URL2]          Dual-RPC endpoints (or SOL_RPC_URL / SOL_RPC_URL_2 / SOL_RPC_URLS)",
    "  --program-id BASE58             HTLC program ID (or SOL_HTLC_PROGRAM_ID; required on mainnet-beta)",
    "  --send                          Sign and broadcast transaction",
    "  --max-priority-fee MICROLAMP    Priority fee ceiling in microLamports/CU (default: 100000)",
    "",
    "Safety rules:",
    "  - NEVER pass swap secrets on argv (--secret/--preimage/--s/--x are refused); use --secret-file or stdin.",
    "  - On claim with --key-stdin, secret MUST come from --secret-file (never both on stdin).",
    "  - Dry-run claim NEVER transmits secret or live-signed tx to any remote RPC.",
    "  - Dry-run lock/refund/close simulate only non-broadcastable dummy-signed transactions.",
    "  - Durable nonces (--durable-nonce / --nonce-account) are forbidden (audit INFO-1).",
    "  - Arbitrary --mint and SPL Token-2022 are rejected; use --asset sol|usdt|usdc.",
  ].join("\n");
}

function assertNotForbiddenFlag(rawName, command = null) {
  if (/^(secret|preimage|revealed-secret|s|x)$/.test(rawName)) {
    throw new UserError(
      "the swap secret is never accepted on the command line (argv leaks via ps/history): use --secret-file FILE or pipe it on non-TTY stdin"
    );
  }
  if (/^(durable-nonce|nonce-account|nonce|nonce-authority)$/.test(rawName)) {
    throw new UserError(
      `--${rawName} is forbidden (audit INFO-1): durable nonces must NEVER be used for HTLC transactions; always use a fresh getLatestBlockhash`
    );
  }
  if (rawName === "token-program" || (rawName === "mint" && command !== "sweep")) {
    throw new UserError(
      `--${rawName} is forbidden: arbitrary mints and custom token programs (including Token-2022) are rejected; use --asset sol|usdt|usdc`
    );
  }
}

function parseArgs(argv) {
  if (!Array.isArray(argv)) {
    throw new UserError("argv must be an Array");
  }
  if (argv.length === 0) {
    throw new UserError(`usage: node sol/scripts/live.js <${Object.keys(SPECS).join("|")}> [flags]`);
  }

  // Scan ALL tokens for forbidden secret/nonce/mint flags first so they fail closed regardless of position.
  const rawCommand = typeof argv[0] === "string" ? argv[0] : null;
  for (const tok of argv) {
    if (typeof tok !== "string") continue;
    if (tok.startsWith("--")) {
      const body = tok.slice(2);
      const eq = body.indexOf("=");
      const name = (eq >= 0 ? body.slice(0, eq) : body).toLowerCase();
      assertNotForbiddenFlag(name, rawCommand);
    } else if (/^-[sx](=|$)/i.test(tok)) {
      assertNotForbiddenFlag(tok.slice(1, 2).toLowerCase(), rawCommand);
    }
  }

  if (argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    return { command: "help", args: {} };
  }

  const [command, ...rest] = argv;
  if (!Object.prototype.hasOwnProperty.call(SPECS, command)) {
    throw new UserError(
      `unknown command "${scrubSensitiveToken(command)}"; expected one of: ${Object.keys(SPECS).join(", ")}`
    );
  }

  if (rest.includes("--help") || rest.includes("-h")) {
    return { command: "help", args: { topic: command } };
  }

  const spec = SPECS[command];
  const args = {};
  const seenFlags = new Set();

  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (tok.startsWith("--")) {
      const body = tok.slice(2);
      const eq = body.indexOf("=");
      const name = eq >= 0 ? body.slice(0, eq) : body;
      const inlineVal = eq >= 0 ? body.slice(eq + 1) : undefined;
      assertNotForbiddenFlag(name.toLowerCase(), command);

      if (!Object.prototype.hasOwnProperty.call(spec.flags, name)) {
        throw new UserError(`unknown flag --${scrubSensitiveToken(name)} for "${command}"`);
      }
      const kind = spec.flags[name];

      if (kind !== "m") {
        if (seenFlags.has(name)) {
          throw new UserError(`duplicate flag --${name} for "${command}"`);
        }
        seenFlags.add(name);
      }

      if (kind === "b") {
        if (inlineVal !== undefined) {
          throw new UserError(`boolean flag --${name} does not take a value`);
        }
        args[camel(name)] = true;
      } else {
        let v = inlineVal;
        if (v === undefined) {
          v = rest[++i];
          if (v === undefined || v.startsWith("--")) {
            throw new UserError(`--${name} requires a value`);
          }
        }
        const allowEmptyForHandover =
          (command === "verify-message" &&
            (name === "message" ||
              name === "message-hex" ||
              name === "signature" ||
              name === "signer")) ||
          (command === "sign-message" && name === "message");
        if (v.trim().length === 0 && !allowEmptyForHandover) {
          throw new UserError(`--${name} requires a non-empty value`);
        }
        if (kind === "m") {
          const items = v
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          if (items.length === 0) {
            throw new UserError(`--${name} requires a non-empty value`);
          }
          if (!args.rpcList) args.rpcList = [];
          args.rpcList.push(...items);
        } else {
          args[camel(name)] = v;
        }
      }
    } else if (spec.positional && args[spec.positional] === undefined) {
      args[spec.positional] = tok;
    } else {
      throw new UserError(`unexpected argument "${scrubSensitiveToken(tok)}" for "${command}"`);
    }
  }

  return { command, args };
}

/**
 * Programmatic CLI entrypoint (100% testable offline with injected I/O & fetch).
 */
async function runCli(argv, opts = {}) {
  const stdout = opts.stdout || process.stdout;
  const stderr = opts.stderr || process.stderr;
  const ctx = {
    fetchFn: opts.fetchFn,
    rpcClient: opts.rpcClient,
    stdin: opts.stdin,
    stdinStream: opts.stdinStream,
    stdinIsTTY: opts.stdinIsTTY,
    stdoutIsTTY: opts.stdoutIsTTY,
    stdout,
    stderr,
    env: opts.env || process.env,
    nowFn: opts.nowFn || Date.now,
    sleepFn: opts.sleepFn || defaultSleep,
    fs: opts.fs || nodeFs,
    confirmTimeoutMs: opts.confirmTimeoutMs,
    confirmPollMs: opts.confirmPollMs,
  };
  if (Object.prototype.hasOwnProperty.call(opts, "stdoutStat")) {
    ctx.stdoutStat = opts.stdoutStat;
  }

  try {
    const { command, args } = parseArgs(argv);
    if (command === "help") {
      const text = formatHelp();
      stdout.write(text + "\n");
      return { help: true, text };
    }

    const result = await COMMANDS[command](ctx, args);
    stdout.write(jsonOut(result) + "\n");
    return result;
  } catch (e) {
    if (e && typeof e === "object" && typeof e.message === "string") {
      e.message = scrubCliErrorText(e.message, argv);
    }
    throw e;
  }
}

module.exports = {
  // Entrypoint & parser
  runCli,
  parseArgs,
  formatHelp,

  // Commands
  keygen,
  address,
  signMessage,
  verifyMessage,
  balance,
  depositPlan,
  status,
  watch,
  lock,
  claim,
  refund,
  close,
  checkProgram,
  sweep,

  // Guards & helpers
  UserError,
  validateSolHandoverMessage,
  signHandoverMessage,
  verifyHandoverMessage,
  isCanonicalEd25519Signature,
  computeDepositPlan,
  loadKeypair,
  parseKeypairText,
  resolveKeypair,
  readStdinLimited,
  readStdinKey,
  readSecret,
  readSolSwapFile,
  bindSwap,
  resolveClaimCutoffSecs,
  assertSignerMatchesSwap,
  assertSwapPendingIntent,
  resolveAsset,
  lookupAssetByMint,
  assertStdoutNotFile,
  assertFeePayerRentSafe,
  getClusterRentProfile,
  scrubCliErrorText,
  scrubSensitiveToken,
  redactProgramDataLogs,
  sanitizeClaimErrorText,
  estimateTxFeeLamports,
  formatUnits,
  jsonOut,

  // Constants
  DEFAULT_CLUSTER,
  MIN_LOCK_SECS,
  DEFAULT_CLAIM_CUTOFF_SECS,
  DEFAULT_COMPUTE_UNITS,
  DEFAULT_LOCK_CU_ESTIMATE,
  DEFAULT_REFUND_CU_ESTIMATE,
  DEFAULT_REFUND_AND_CLOSE_CU_ESTIMATE,
  DEFAULT_CLOSE_CU_ESTIMATE,
  DEFAULT_SWEEP_SOL_CU,
  DEFAULT_SWEEP_SPL_CU,
  DEFAULT_SWEEP_SPL_CREATE_ATA_CU,
  MIN_CLAIM_COMPUTE_UNITS,
  SOLANA_MAX_COMPUTE_UNITS,
  DEFAULT_PRIORITY_FEE_MICRO_LAMPORTS,
  DEFAULT_MAX_PRIORITY_FEE_MICRO_LAMPORTS,
  MAX_SWEEP_PRIORITY_FEE_MICRO_LAMPORTS,
  DEFAULT_MAX_SEND_ATTEMPTS,
  DEFAULT_WATCH_MAX_CONSECUTIVE_ERRORS,
  ATA_RENT_LAMPORTS,
  BASE_TX_FEE_LAMPORTS,
  MAX_STDIN_SECRET_BYTES,
  MAX_STDIN_KEY_BYTES,
  SOL_HANDOVER_DOMAIN_PREFIX,
  SOL_HANDOVER_DOMAIN_ADDRESSES,
  SOL_HANDOVER_DOMAIN_CHECKED,
  SOL_HANDOVER_MAX_BYTES,
  SOL_SWAP_FILE_VERSION,
  SOL_SWAP_FILE_CHAIN,
  NO_SWAP_WARNING,
  SOL_PHASES,
  SOL_INTENT_KINDS,
  SOL_PROFILE_CLUSTER,
  SOL_PROFILE_CLAIM_CUTOFF_SECS,
  SWAP_REFUSED_PHASES,
  DEFAULT_RPC_ENDPOINTS,
  CLUSTER_ASSETS,
};

if (require.main === module) {
  runCli(process.argv.slice(2))
    .then((result) => {
      if (result && result.valid === false) {
        process.exitCode = 3;
      }
    })
    .catch((e) => {
      const rawMsg = e instanceof UserError ? e.message : (e && e.message) || String(e);
      const msg = scrubCliErrorText(rawMsg, process.argv.slice(2));
      process.stderr.write(`error: ${msg}\n`);
      process.exit(1);
    });
}
