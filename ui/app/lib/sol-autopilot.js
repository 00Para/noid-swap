"use strict";
/*
 * Solana Background Watcher & Terms-Bound Autopilot (zero Electron imports, pure Node).
 *
 * Fail-closed security invariants (matching ETH `ui/app/lib/autopilot.js`):
 *   - Per-swap approval persisted atomically at `<solDir>/<id>.sol.autopilot.json` (mode 0600,
 *     unique temp file + renameSync, lstatSync symlink refusal on both directory and target file).
 *   - Approval bound to `terms_sha256` covering ALL immutable swap terms, pinned `auto_sweep` /
 *     `sweep_to` payout destination, AND a fresh SHA-256 of `sol/scripts/live.js`. Any mismatch
 *     or unreadable/symlinked `live.js` IMMEDIATELY invalidates & disarms autopilot.
 *   - NEVER skips Bob's `selftest`; NEVER overrides timelock/cutoff safety checks; NEVER retries
 *     a broadcast whose outcome is `maybeSent` / HTTP 504 / timeout / unknown (immediately latches
 *     `needs_you: true`, persists to disk, notifies `"needs_you"`, and refuses all further sends
 *     until the user explicitly calls `clearNeedsYou`).
 *   - NEVER auto-sends if `mainnetBlocked` is true or dual-RPC / HTTPS rules are unmet on mainnet.
 *   - Auto-sweep strictly runs SPL (`USDC`/`USDT`) + ATA close BEFORE SOL sweep, strictly to the
 *     approval-pinned, Base58 on-curve, non-reserved, non-self `sweep_to` address.
 *   - Strict per-swap concurrency serialization (`inFlight` Set): never two ticks/spends running
 *     simultaneously for the same swap.
 *   - Zero secrets, private keys, passphrases, or RPC credentials in any status payload, approval
 *     file, notification, or error string.
 */

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const solOps = require("./sol-ops");
const solInvitation = require("./sol-invitation");
const secrets = require("./secrets");
const NR = require("./noidremote");

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const DEFAULT_LIVE_JS_PATH = path.join(REPO_ROOT, "sol", "scripts", "live.js");
const SOL_AUTOPILOT_VERSION = 1;
const DEFAULT_INTERVAL_MS = 10_000;
const MAX_APPROVAL_BYTES = 65_536;
const MAX_RECOVER_RECORD_BYTES = 1024 * 1024;
const MAX_REASON_LEN = 400;
const MIN_SOL_SWEEP_FEE_LAMPORTS = 5_000n;
const DEFAULT_ZERO_BYTE_RENT_LAMPORTS = 890_880n;

const SWAP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HEX64_RE = /^[0-9a-f]{64}$/i;
const UINT_RE = /^(?:0|[1-9][0-9]{0,29})$/;
const TYPED_AMOUNT_RE = /^\s*(\d{1,12})(?:\.(\d{1,18}))?\s*([A-Za-z]{3,4})\s*$/;

const SOL_TERMINAL_PHASES = solOps.SOL_TERMINAL_PHASES;

const SOL_STATEMENTS = Object.freeze({
  stay_on: "This computer stays on and awake until the swap is over.",
  no_manual_steps:
    "No step of this swap is sent by hand outside No1d Swap while Solana autopilot is on.",
  spl_freeze_risk:
    "I understand that while the Solana escrow program has no admin key, the token issuer holds freeze authority on {ASSET} and can freeze token accounts mid-swap.",
  remote_noid_nodes: NR.REMOTE_STATEMENT,
});

// ------------------------------------------------------------------ Helpers

function apError(message, extra = {}) {
  const err = new Error(solOps.stripControlChars(String(message || "Solana autopilot error")));
  Object.assign(err, extra);
  return err;
}

function iso(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function sha256Hex(bufOrStr) {
  return crypto.createHash("sha256").update(bufOrStr).digest("hex");
}

function validateSwapId(swapId) {
  if (typeof swapId !== "string" || swapId.length === 0) {
    throw apError("swapId is required", { status: 400 });
  }
  if (
    swapId.includes("\0") ||
    swapId.includes("/") ||
    swapId.includes("\\") ||
    swapId.includes("..") ||
    /[\x00-\x1f\x7f]/.test(swapId)
  ) {
    throw apError("Invalid Solana swapId", { status: 400 });
  }
  const stem = swapId.endsWith(".sol.json") ? swapId.slice(0, -".sol.json".length) : swapId;
  if (!stem || !SWAP_ID_RE.test(stem) || stem.toLowerCase().endsWith(".json")) {
    throw apError("Invalid Solana swapId", { status: 400 });
  }
  return stem;
}

function trimFrac(whole, frac) {
  const f = frac.replace(/0+$/, "");
  return f ? `${whole}.${f}` : String(whole);
}

function formatUnitsTrimmed(units, decimals) {
  const s = typeof units === "bigint" ? units.toString() : String(units ?? "").trim();
  if (!UINT_RE.test(s)) return null;
  const v = BigInt(s);
  const scale = 10n ** BigInt(decimals);
  return trimFrac(v / scale, String(v % scale).padStart(decimals, "0"));
}

function parseBigIntSafe(raw, fallback = 0n) {
  if (typeof raw === "bigint") return raw >= 0n ? raw : fallback;
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) return BigInt(raw);
  if (typeof raw === "string") {
    const s = raw.trim();
    if (UINT_RE.test(s)) return BigInt(s);
  }
  return fallback;
}

function collectRpcUrls(rpcCfg) {
  if (!rpcCfg || typeof rpcCfg !== "object") return [];
  return [rpcCfg.noidRpc, rpcCfg.noidRpc2, rpcCfg.solRpc, rpcCfg.solRpc2].filter(
    (u) => typeof u === "string" && u.length > 0
  );
}

function scrubErrorText(errOrText, rpcCfg) {
  const raw =
    errOrText && typeof errOrText === "object" && typeof errOrText.message === "string"
      ? errOrText.message
      : String(errOrText ?? "Unknown error");
  const scrubbed = solOps.scrubUrlCreds(raw, { urls: collectRpcUrls(rpcCfg) });
  return solOps.stripControlChars(scrubbed).slice(0, MAX_REASON_LEN);
}

function isMainnetSwap(swap) {
  if (!swap || typeof swap !== "object") return false;
  const p = String(swap.profile || "").trim().toLowerCase();
  const c = String(swap.cluster || "").trim().toLowerCase();
  return p === "sol-mainnet" || c === "mainnet-beta" || c === "mainnet";
}

function normalizeSwapFields(swap) {
  if (!swap || typeof swap !== "object") return null;
  const pub = swap.public && typeof swap.public === "object" ? swap.public : null;
  const sol = pub && pub.sol && typeof pub.sol === "object" ? pub.sol : null;

  const pickStr = (...vals) => {
    for (const v of vals) {
      if (typeof v === "string" && v.trim().length > 0) return v.trim();
    }
    return null;
  };
  const pickUintStr = (...vals) => {
    for (const v of vals) {
      if (typeof v === "bigint" && v >= 0n) return v.toString();
      if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return String(v);
      if (typeof v === "string" && UINT_RE.test(v.trim())) return v.trim();
    }
    return null;
  };

  const id = pickStr(swap.id);
  const role = pickStr(swap.role);
  const profile = pickStr(swap.profile, sol && sol.profile);
  const cluster = pickStr(
    swap.cluster,
    profile === "sol-mainnet" ? "mainnet-beta" : profile ? "devnet" : null
  );
  const program_id = pickStr(swap.programId, swap.program_id, sol && sol.program_id);
  const rawAsset = pickStr(swap.asset, swap.symbol, sol && sol.asset);
  const asset = rawAsset ? rawAsset.toLowerCase() : null;
  const mint = pickStr(swap.mint, sol && sol.mint);
  const amount_micronoid = pickUintStr(
    swap.amountMicronoid,
    swap.amount_micronoid,
    pub && pub.amount_micronoid
  );
  const sol_amount_units = pickUintStr(
    swap.solAmountUnits,
    swap.sol_amount_units,
    sol && sol.amount_units
  );
  const alice_receiver = pickStr(swap.aliceReceiver, swap.alice_receiver, sol && sol.alice_receiver);
  const bob_sender = pickStr(swap.bobSender, swap.bob_sender, sol && sol.bob_sender);
  const alice_noid = pickStr(swap.aliceNoid, swap.alice_noid, pub && pub.alice_noid);
  const bob_noid = pickStr(swap.bobNoid, swap.bob_noid, pub && pub.bob_noid);
  const hashlock = pickStr(swap.hashlock, pub && pub.hashlock);
  const contract_root = pickStr(swap.contractRoot, swap.contract_root, pub && pub.contract_root);

  // Bind timelock, sol_key_pubkey, and max_fee_micronoid into the terms digest (fail-closed if malformed or inconsistent).
  const timelockCandidates = [swap.timelock, sol && sol.timelock].filter(
    (v) => v !== undefined && v !== null && v !== ""
  );
  let timelock = null;
  for (const v of timelockCandidates) {
    const u = pickUintStr(v);
    if (u === null) return null;
    if (timelock !== null && timelock !== u) return null;
    timelock = u;
  }

  const solKeyObj = swap.sol_key && typeof swap.sol_key === "object" ? swap.sol_key : null;
  const solKeyCandidates = [swap.solKeyPubkey, swap.sol_key_pubkey, solKeyObj && solKeyObj.pubkey].filter(
    (v) => v !== undefined && v !== null && v !== ""
  );
  let sol_key_pubkey = null;
  for (const v of solKeyCandidates) {
    if (typeof v !== "string" || v.trim().length === 0) return null;
    const trimmed = v.trim();
    if (sol_key_pubkey !== null && sol_key_pubkey !== trimmed) return null;
    sol_key_pubkey = trimmed;
  }

  const maxFeeCandidates = [
    swap.maxFeeMicronoid,
    swap.max_fee_micronoid,
    pub && pub.max_fee_micronoid,
  ].filter((v) => v !== undefined && v !== null && v !== "");
  let max_fee_micronoid = null;
  for (const v of maxFeeCandidates) {
    const u = pickUintStr(v);
    if (u === null) return null;
    if (max_fee_micronoid !== null && max_fee_micronoid !== u) return null;
    max_fee_micronoid = u;
  }

  // Bind embedded Parano1d swap-wallet metadata into terms digest (fail-closed if malformed or inconsistent).
  const walletObj = swap.wallet && typeof swap.wallet === "object" && !Array.isArray(swap.wallet) ? swap.wallet : null;
  const noidWalletAddrCandidates = [
    swap.noidWalletAddress,
    swap.noid_wallet_address,
    walletObj && walletObj.address,
  ].filter((v) => v !== undefined && v !== null && v !== "");
  let noid_wallet_address = null;
  for (const v of noidWalletAddrCandidates) {
    if (typeof v !== "string" || v.trim().length === 0) return null;
    const trimmed = v.trim();
    if (noid_wallet_address !== null && noid_wallet_address !== trimmed) return null;
    noid_wallet_address = trimmed;
  }

  const noidPayoutCandidates = [
    swap.noidPayout,
    swap.noid_payout,
    walletObj && walletObj.payout,
  ].filter((v) => v !== undefined && v !== null && v !== "");
  let noid_payout = null;
  for (const v of noidPayoutCandidates) {
    if (typeof v !== "string" || v.trim().length === 0) return null;
    const trimmed = v.trim();
    if (noid_payout !== null && noid_payout !== trimmed) return null;
    noid_payout = trimmed;
  }

  const rawHasNoidWallet =
    swap.hasNoidWallet !== undefined
      ? swap.hasNoidWallet
      : swap.has_noid_wallet !== undefined
        ? swap.has_noid_wallet
        : noid_wallet_address !== null;
  if (typeof rawHasNoidWallet !== "boolean") return null;
  const has_noid_wallet = rawHasNoidWallet;
  if (has_noid_wallet && !noid_wallet_address) return null;
  if (!has_noid_wallet && (noid_wallet_address !== null || noid_payout !== null)) return null;

  if (
    !id ||
    (role !== "alice" && role !== "bob") ||
    !profile ||
    !cluster ||
    !program_id ||
    (asset !== "sol" && asset !== "usdc" && asset !== "usdt") ||
    !mint ||
    !amount_micronoid ||
    !sol_amount_units ||
    !alice_receiver ||
    !bob_sender ||
    !alice_noid ||
    !bob_noid ||
    !hashlock ||
    !contract_root
  ) {
    return null;
  }

  return {
    id,
    role,
    profile,
    cluster,
    program_id,
    asset,
    mint,
    amount_micronoid,
    sol_amount_units,
    max_fee_micronoid,
    timelock,
    sol_key_pubkey,
    has_noid_wallet,
    noid_wallet_address,
    noid_payout,
    alice_receiver,
    bob_sender,
    alice_noid,
    bob_noid,
    hashlock,
    contract_root,
  };
}

// ------------------------------------------------------------------ File Integrity & Atomic Persistence

function hashLiveJs(liveJsPath, fsMod = fs) {
  if (typeof liveJsPath !== "string" || liveJsPath.trim() === "" || liveJsPath.includes("\0")) {
    return null;
  }
  const resolved = path.resolve(liveJsPath);
  let st;
  try {
    st = fsMod.lstatSync(resolved);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size <= 0) {
    return null;
  }
  try {
    const bytes = fsMod.readFileSync(resolved);
    if (!bytes || bytes.length === 0) return null;
    return sha256Hex(bytes);
  } catch {
    return null;
  }
}

function assertPlainSolDir(solDir, fsMod = fs) {
  if (typeof solDir !== "string" || solDir.trim() === "" || solDir.includes("\0")) {
    throw apError("solDir must be a valid directory path", { status: 400 });
  }
  const resolved = path.resolve(solDir);
  let st;
  try {
    st = fsMod.lstatSync(resolved);
  } catch {
    throw apError("solDir does not exist or cannot be inspected", { status: 404 });
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw apError("solDir must be a non-symlink directory", { status: 400 });
  }
  return fsMod.realpathSync(resolved);
}

function containApprovalPath(solDir, swapId, fsMod = fs) {
  const id = validateSwapId(swapId);
  const realDir = assertPlainSolDir(solDir, fsMod);
  const filename = `${id}.sol.autopilot.json`;
  const candidate = path.join(realDir, filename);
  if (!candidate.startsWith(realDir + path.sep) || path.dirname(candidate) !== realDir) {
    throw apError("Approval path escapes solDir", { status: 400 });
  }
  return { id, realDir, filename, candidate };
}

function readApprovalFile(solDir, swapId, fsMod = fs) {
  let info;
  try {
    info = containApprovalPath(solDir, swapId, fsMod);
  } catch (e) {
    return { exists: false, value: null, error: e.message };
  }
  let st;
  try {
    st = fsMod.lstatSync(info.candidate);
  } catch (e) {
    if (e && e.code === "ENOENT") {
      return { exists: false, value: null, error: null };
    }
    return { exists: true, value: null, error: "Approval file cannot be inspected" };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return {
      exists: true,
      value: null,
      error: "Approval file is a symlink or non-regular file (refused)",
    };
  }
  if (st.size > MAX_APPROVAL_BYTES) {
    return { exists: true, value: null, error: "Approval file exceeds maximum allowed size" };
  }
  let realTarget;
  try {
    realTarget = fsMod.realpathSync(info.candidate);
  } catch {
    return { exists: true, value: null, error: "Approval file path cannot be resolved" };
  }
  if (!realTarget.startsWith(info.realDir + path.sep) || path.dirname(realTarget) !== info.realDir) {
    return { exists: true, value: null, error: "Approval file escapes solDir" };
  }
  let parsed;
  try {
    parsed = JSON.parse(fsMod.readFileSync(realTarget, "utf8"));
  } catch {
    return { exists: true, value: null, error: "Approval file is not valid JSON" };
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    parsed.v !== SOL_AUTOPILOT_VERSION ||
    parsed.swap_id !== info.id
  ) {
    return { exists: true, value: null, error: "Approval file has invalid version or swap_id" };
  }
  return { exists: true, value: parsed, error: null };
}

function writeApprovalFileAtomic(solDir, swapId, obj, fsMod = fs) {
  const { id, realDir, candidate } = containApprovalPath(solDir, swapId, fsMod);
  // Refuse symlink or non-regular file at destination BEFORE replacing!
  try {
    const st = fsMod.lstatSync(candidate);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw apError("Refusing to write over symlink or non-regular approval file", { status: 400 });
    }
  } catch (e) {
    if (!e || e.code !== "ENOENT") {
      throw e;
    }
  }

  const sanitized = secrets.redactDeep(obj);
  if (secrets.hasSecretField(sanitized)) {
    throw apError("Internal guard: refused to persist secret field in approval file", {
      status: 500,
    });
  }

  const text = JSON.stringify(sanitized, null, 2) + "\n";
  const tmpName = `.${id}.sol.autopilot.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = path.join(realDir, tmpName);
  try {
    fsMod.writeFileSync(tmpPath, text, { flag: "wx", mode: 0o600 });
    fsMod.renameSync(tmpPath, candidate);
  } catch (e) {
    try {
      fsMod.unlinkSync(tmpPath);
    } catch {
      /* ignore cleanup error */
    }
    throw e;
  }
}

function readRecoverRecordTxid(solDir, swapId, fsMod = fs) {
  let id;
  let realDir;
  try {
    id = validateSwapId(swapId);
    realDir = assertPlainSolDir(solDir, fsMod);
  } catch {
    return null;
  }
  const candidate = path.join(realDir, `${id}.sol.json.wallet-recover.json`);
  if (!candidate.startsWith(realDir + path.sep) || path.dirname(candidate) !== realDir) {
    return null;
  }
  let st;
  try {
    st = fsMod.lstatSync(candidate);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_RECOVER_RECORD_BYTES) {
    return null;
  }
  let realTarget;
  try {
    realTarget = fsMod.realpathSync(candidate);
  } catch {
    return null;
  }
  if (!realTarget.startsWith(realDir + path.sep) || path.dirname(realTarget) !== realDir) {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(fsMod.readFileSync(realTarget, "utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  if (parsed.kind !== undefined && parsed.kind !== "recover") {
    return null;
  }
  const rawTxid = typeof parsed.txid === "string" ? parsed.txid.trim() : "";
  if (!HEX64_RE.test(rawTxid)) {
    return null;
  }
  return rawTxid.toLowerCase();
}

function extractPendingRecoverTxid(bal) {
  const b = bal && typeof bal === "object" && bal.balance ? bal.balance : bal;
  const raw =
    b &&
    b.pending_records &&
    typeof b.pending_records === "object" &&
    b.pending_records.recover &&
    typeof b.pending_records.recover.txid === "string"
      ? b.pending_records.recover.txid.trim()
      : "";
  return HEX64_RE.test(raw) ? raw.toLowerCase() : null;
}

// ------------------------------------------------------------------ Terms Digest, Statements & Validation

/**
 * Deterministic SHA-256 digest over canonical JSON of immutable swap terms, pinned sweep config,
 * and SHA-256 of `sol/scripts/live.js`. Returns `null` (fail closed) if any required input is
 * missing, symlinked, or unreadable.
 */
function computeSolTermsDigest(swap, opts = {}) {
  const norm = normalizeSwapFields(swap);
  if (!norm) return null;

  const fsMod = (opts && opts.fs) || fs;
  let liveJsSha256 = null;
  if (typeof opts.liveJsSha256 === "string" && HEX64_RE.test(opts.liveJsSha256)) {
    liveJsSha256 = opts.liveJsSha256.toLowerCase();
  } else if (typeof opts.live_js_sha256 === "string" && HEX64_RE.test(opts.live_js_sha256)) {
    liveJsSha256 = opts.live_js_sha256.toLowerCase();
  } else {
    const livePath = opts.liveJsPath || DEFAULT_LIVE_JS_PATH;
    liveJsSha256 = hashLiveJs(livePath, fsMod);
  }
  if (!liveJsSha256) return null;

  const autoSweep = Boolean(opts.autoSweep ?? opts.auto_sweep ?? false);
  const rawSweepTo = opts.sweepTo !== undefined ? opts.sweepTo : opts.sweep_to;
  const sweepTo =
    autoSweep && typeof rawSweepTo === "string" && rawSweepTo.trim().length > 0
      ? rawSweepTo.trim()
      : null;
  if (autoSweep && sweepTo === null) return null;

  const canonical = {
    v: SOL_AUTOPILOT_VERSION,
    id: norm.id,
    role: norm.role,
    profile: norm.profile,
    cluster: norm.cluster,
    program_id: norm.program_id,
    asset: norm.asset,
    mint: norm.mint,
    amount_micronoid: norm.amount_micronoid,
    sol_amount_units: norm.sol_amount_units,
    max_fee_micronoid: norm.max_fee_micronoid,
    timelock: norm.timelock,
    sol_key_pubkey: norm.sol_key_pubkey,
    has_noid_wallet: norm.has_noid_wallet,
    noid_wallet_address: norm.noid_wallet_address,
    noid_payout: norm.noid_payout,
    alice_receiver: norm.alice_receiver,
    bob_sender: norm.bob_sender,
    alice_noid: norm.alice_noid,
    bob_noid: norm.bob_noid,
    hashlock: norm.hashlock,
    contract_root: norm.contract_root,
    sweep_to: sweepTo,
    auto_sweep: autoSweep,
    live_js_sha256: liveJsSha256,
  };

  return sha256Hex(JSON.stringify(canonical));
}

/**
 * Required confirmation statements before arming Solana autopilot for a swap.
 * Returns `[{ id, text }]`.
 * When `opts.remoteNoid === true`, appends the `remote_noid_nodes` disclosure statement.
 */
function requiredSolStatements(swap, opts = {}) {
  const rawAsset =
    swap && typeof swap.asset === "string"
      ? swap.asset
      : swap && typeof swap.symbol === "string"
        ? swap.symbol
        : "sol";
  const assetUpper = rawAsset.trim().toUpperCase();
  const list = [
    { id: "stay_on", text: SOL_STATEMENTS.stay_on },
    { id: "no_manual_steps", text: SOL_STATEMENTS.no_manual_steps },
  ];
  if (assetUpper === "USDC" || assetUpper === "USDT") {
    list.push({
      id: "spl_freeze_risk",
      text: SOL_STATEMENTS.spl_freeze_risk.replace(/\{ASSET\}/g, assetUpper),
    });
  }
  if (opts && opts.remoteNoid === true) {
    list.push({
      id: "remote_noid_nodes",
      text: SOL_STATEMENTS.remote_noid_nodes,
    });
  }
  return list;
}

function statementsConfirmed(requiredList, provided) {
  const missing = [];
  if (!provided || typeof provided !== "object") {
    return { ok: false, missing: requiredList };
  }
  if (Array.isArray(provided)) {
    const confirmedSet = new Set(provided.filter((x) => typeof x === "string"));
    for (const stmt of requiredList) {
      if (!confirmedSet.has(stmt.id)) missing.push(stmt);
    }
  } else {
    for (const stmt of requiredList) {
      if (provided[stmt.id] !== true) missing.push(stmt);
    }
  }
  return { ok: missing.length === 0, missing };
}

/**
 * Expected typed amount confirmation for arming Solana autopilot:
 *   - Bob: Solana asset amount + symbol (e.g. `"0.5 SOL"`, `"100 USDC"`, `"25.5 USDT"`)
 *   - Alice: Parano1d amount + NOID (e.g. `"50 NOID"`)
 */
function expectedSolTypedAmount(swap) {
  const norm = normalizeSwapFields(swap);
  if (!norm) return null;
  if (norm.role === "bob") {
    const decimals = norm.asset === "sol" ? 9 : 6;
    const unit = norm.asset.toUpperCase();
    const human = formatUnitsTrimmed(norm.sol_amount_units, decimals);
    if (!human) return null;
    return {
      text: `${human} ${unit}`,
      unit,
      decimals,
      units: BigInt(norm.sol_amount_units),
      scaled18: BigInt(norm.sol_amount_units) * 10n ** BigInt(18 - decimals),
    };
  }
  const human = formatUnitsTrimmed(norm.amount_micronoid, 6);
  if (!human) return null;
  return {
    text: `${human} NOID`,
    unit: "NOID",
    decimals: 6,
    units: BigInt(norm.amount_micronoid),
    scaled18: BigInt(norm.amount_micronoid) * 10n ** 12n,
  };
}

function typedSolAmountMatches(swap, typed) {
  const exp = expectedSolTypedAmount(swap);
  if (!exp || typeof typed !== "string") return false;
  if (/[\x00-\x1f\x7f\u202A-\u202E\u2066-\u2069]/.test(typed)) return false;
  const m = TYPED_AMOUNT_RE.exec(typed);
  if (!m || m[3].toUpperCase() !== exp.unit) return false;
  const scaled18 = BigInt(m[1]) * 10n ** 18n + BigInt((m[2] || "").padEnd(18, "0") || "0");
  return scaled18 === exp.scaled18;
}

/**
 * Validate a pinned auto-sweep Solana destination pubkey:
 * canonical Base58 32-byte pubkey, non-zero, non-reserved, strictly on Ed25519 curve,
 * distinct from program_id, token mint, swap's sealed key pubkey, and swap's own role address.
 */
function validateSweepTo(sweepTo, swap) {
  if (typeof sweepTo !== "string" || sweepTo.trim() !== sweepTo || sweepTo.length === 0) {
    throw apError("sweepTo must be a trimmed canonical Base58 Solana pubkey", { status: 400 });
  }
  let bytes;
  try {
    bytes = solInvitation.decodePubkey(sweepTo);
  } catch (e) {
    throw apError(`Invalid sweepTo Solana pubkey: ${e.message}`, { status: 400 });
  }
  if (bytes.every((b) => b === 0) || solInvitation.isReservedSolanaPubkey(sweepTo)) {
    throw apError("sweepTo cannot be the zero address or a reserved Solana system/program/mint ID", {
      status: 400,
    });
  }
  if (!solInvitation.isOnEd25519Curve(bytes)) {
    throw apError(
      "sweepTo must be an on-curve Ed25519 pubkey (off-curve PDAs cannot sign and would strand funds)",
      { status: 400 }
    );
  }
  const norm = normalizeSwapFields(swap);
  if (norm) {
    if (sweepTo === norm.program_id) {
      throw apError("sweepTo must not equal the swap program_id", { status: 400 });
    }
    if (norm.asset !== "sol" && sweepTo === norm.mint) {
      throw apError("sweepTo must not equal the SPL token mint", { status: 400 });
    }
    const ownRoleAddr = norm.role === "bob" ? norm.bob_sender : norm.alice_receiver;
    if (sweepTo === ownRoleAddr) {
      throw apError("Refusing self-sweep: sweepTo must not equal the swap's own Solana address", {
        status: 400,
      });
    }
  }
  const swapSolKeyPubkey =
    (norm && norm.sol_key_pubkey) ||
    (swap && typeof swap.solKeyPubkey === "string" && swap.solKeyPubkey) ||
    (swap && typeof swap.sol_key_pubkey === "string" && swap.sol_key_pubkey) ||
    null;
  if (swapSolKeyPubkey && sweepTo === swapSolKeyPubkey) {
    throw apError(
      "Refusing self-sweep: sweepTo must not equal the swap's own sealed Solana key pubkey",
      { status: 400 }
    );
  }
  return sweepTo;
}

// ------------------------------------------------------------------ RPC & Outcome Safety Guards

function checkRpcUsable(swap, rpcCfg, { requireNoid = true, requireSol = true } = {}) {
  if (!rpcCfg || typeof rpcCfg !== "object") {
    return { ok: false, reason: "RPC configuration is missing" };
  }
  if (swap.mainnetBlocked === true || rpcCfg.mainnetBlocked === true) {
    return { ok: false, reason: "Mainnet execution is blocked" };
  }
  const profile = swap.profile || (isMainnetSwap(swap) ? "sol-mainnet" : "sol-devnet");
  if (isMainnetSwap(swap)) {
    if (rpcCfg.allowSingleRpc === true) {
      return { ok: false, reason: "sol-mainnet forbids allowSingleRpc (dual-RPC mandatory)" };
    }
    if (rpcCfg.allowPlainHttp === true) {
      return { ok: false, reason: "sol-mainnet forbids allowPlainHttp (https:// mandatory)" };
    }
  }
  try {
    if (requireSol) {
      solOps.validateRpcList({
        profile,
        rpc: rpcCfg.solRpc,
        rpc2: rpcCfg.solRpc2,
        allowSingleRpc: rpcCfg.allowSingleRpc === true,
        allowPlainHttp: rpcCfg.allowPlainHttp === true,
        label: "Solana",
      });
    }
    if (requireNoid) {
      solOps.validateRpcList({
        profile,
        rpc: rpcCfg.noidRpc,
        rpc2: rpcCfg.noidRpc2,
        allowSingleRpc: rpcCfg.allowSingleRpc === true,
        allowPlainHttp: rpcCfg.allowPlainHttp === true,
        label: "Parano1d",
      });
    }
  } catch (e) {
    return { ok: false, reason: scrubErrorText(e, rpcCfg) };
  }
  return { ok: true, reason: null };
}

function isAmbiguousOutcome(err, res) {
  if (res && typeof res === "object") {
    if (res.maybeSent === true || res.maybe_sent === true || res.timedOut === true) return true;
    if (res.status === 504 || res.httpStatus === 504) return true;
    const outcome =
      (typeof res.outcome === "string" && res.outcome) ||
      (res.result && typeof res.result.outcome === "string" && res.result.outcome) ||
      null;
    if (outcome === "unknown" || outcome === "uncertain" || outcome === "maybe_sent") return true;
    if (res.ok === false && res.sent === true) return true;
    if (res.ok === false && res.maybeSent !== false && res.confirmed === false) return true;
  }
  if (err && typeof err === "object") {
    if (err.maybeSent === true || err.maybe_sent === true || err.timedOut === true) return true;
    if (err.status === 504 || err.httpStatus === 504) return true;
    if (err.code === "ETIMEDOUT" || err.name === "AbortError") return true;
    const msg = String(err.message || "");
    if (/timed?\s*out|timeout|status\s*504|\b504\b|unknown outcome|maybe[\s_-]?sent|broadcast.*uncertain/i.test(msg)) {
      return true;
    }
  }
  return false;
}

function isDustSweepError(errOrText) {
  const msg =
    errOrText && typeof errOrText === "object" && typeof errOrText.message === "string"
      ? errOrText.message
      : String(errOrText || "");
  return /insufficient SOL balance to sweep|nothing to sweep|has zero balance|below rent-exemption minimum/i.test(
    msg
  );
}

function isNoidDustSweepError(errOrText) {
  const msg =
    errOrText && typeof errOrText === "object" && typeof errOrText.message === "string"
      ? errOrText.message
      : String(errOrText || "");
  return /nothing to sweep|below the fee-share rule|no spendable coins|has zero balance|insufficient funds/i.test(msg);
}

function phaseTransitionNotification(role, prevPhase, nextPhase) {
  if (!prevPhase || !nextPhase || prevPhase === nextPhase) return null;
  if (!SOL_TERMINAL_PHASES.has(prevPhase) && (nextPhase === "settled" || nextPhase === "refunded")) {
    return "done";
  }
  if (role === "bob" && prevPhase === "created" && nextPhase === "noid_funded") {
    return "counterparty_funded";
  }
  if (
    role === "alice" &&
    (prevPhase === "created" || prevPhase === "noid_funded") &&
    nextPhase === "sol_locked"
  ) {
    return "counterparty_locked";
  }
  if (
    role === "bob" &&
    (prevPhase === "noid_funded" || prevPhase === "sol_locked") &&
    nextPhase === "sol_claimed"
  ) {
    return "secret_revealed";
  }
  return null;
}

// ------------------------------------------------------------------ Factory

/**
 * Create a Solana background watcher & terms-bound autopilot instance.
 *
 * @param {object} opts
 * @param {string} opts.solDir
 * @param {string} [opts.liveJsPath]
 * @param {() => (object[] | { swaps: object[] })} [opts.listSwaps]
 * @param {(id: string) => object} [opts.readSwap]
 * @param {(swap: object) => object} [opts.getRpcConfig]
 * @param {(swap: object, rpcCfg: object) => Promise<object>} [opts.runTick]
 * @param {(swap: object, rpcCfg: object) => Promise<object>} [opts.runSelftest]
 * @param {(swap: object, rpcCfg: object) => Promise<object>} [opts.runDepositPlan]
 * @param {(swap: object, action: string, rpcCfg: object, extra?: object) => Promise<object>} [opts.runAction]
 * @param {(swap: object, asset: string, to: string, rpcCfg: object, extra?: object) => Promise<object>} [opts.runSweep]
 * @param {(kind: string, swapId: string) => void} [opts.notify]
 * @param {() => number} [opts.now]
 * @param {number} [opts.intervalMs]
 * @param {number} [opts.tickCooldownMs]
 * @param {object} [opts.fs]
 */
function createSolAutopilot(opts = {}) {
  const fsMod = opts.fs || fs;
  const solDir = opts.solDir;
  const liveJsPath = opts.liveJsPath || DEFAULT_LIVE_JS_PATH;
  const nowFn = typeof opts.now === "function" ? opts.now : () => Date.now();
  const intervalMs =
    Number.isInteger(opts.intervalMs) && opts.intervalMs > 0 ? opts.intervalMs : DEFAULT_INTERVAL_MS;
  const tickCooldownMs =
    Number.isInteger(opts.tickCooldownMs) && opts.tickCooldownMs >= 0
      ? opts.tickCooldownMs
      : intervalMs;

  const listSwapsFn =
    typeof opts.listSwaps === "function"
      ? opts.listSwaps
      : () => {
          if (!solDir) return [];
          try {
            return solOps.listSolSwaps(solDir, { fs: fsMod }).swaps;
          } catch (e) {
            if (e && e.status === 404) return [];
            throw e;
          }
        };

  const readSwapFn =
    typeof opts.readSwap === "function"
      ? opts.readSwap
      : (id) => {
          const p = solOps.containSolSwapPath(solDir, id, { mustExist: true, fs: fsMod });
          return solOps.readSolSwapPublic(p, { fs: fsMod });
        };

  const getRpcConfigFn = typeof opts.getRpcConfig === "function" ? opts.getRpcConfig : () => null;
  const isRemoteNoidFn = typeof opts.isRemoteNoid === "function" ? opts.isRemoteNoid : null;
  const runTickFn = typeof opts.runTick === "function" ? opts.runTick : null;
  const runSelftestFn = typeof opts.runSelftest === "function" ? opts.runSelftest : null;
  const runDepositPlanFn = typeof opts.runDepositPlan === "function" ? opts.runDepositPlan : null;
  const runNoidBalanceFn = typeof opts.runNoidBalance === "function" ? opts.runNoidBalance : null;
  const runActionFn = typeof opts.runAction === "function" ? opts.runAction : null;
  const runSweepFn = typeof opts.runSweep === "function" ? opts.runSweep : null;
  const readHandoverFn = typeof opts.readHandover === "function" ? opts.readHandover : null;
  const readBundleDigestFn = typeof opts.readBundleDigest === "function" ? opts.readBundleDigest : null;
  const notifyFn = typeof opts.notify === "function" ? opts.notify : () => {};

  const inFlight = new Set();
  const lastKnownPhase = new Map(); // swapId -> phase string (seeded on first pass -> zero startup spam)
  const lastTickAt = new Map(); // swapId -> epoch ms
  const lastRefundTxid = new Map(); // swapId -> 64-hex Parano1d refund txid for `--closed-by`
  const runtimeState = new Map(); // swapId -> { last_tick_at, last_step, last_error, invalid_reason }
  let timer = null;

  function getRuntime(swapId) {
    let rt = runtimeState.get(swapId);
    if (!rt) {
      rt = { last_tick_at: null, last_step: null, last_error: null, invalid_reason: null };
      runtimeState.set(swapId, rt);
    }
    return rt;
  }

  function safeNotify(kind, swapId) {
    try {
      notifyFn(kind, `sol:${swapId}`);
    } catch {
      /* notifications must never abort state progression */
    }
  }

  function safeReadSwap(swapId) {
    try {
      const s = readSwapFn(swapId);
      if (!s || typeof s !== "object" || s.error) return null;
      return s;
    } catch {
      return null;
    }
  }

  function isMarkedHandoverSwap(swap) {
    if (!swap || typeof swap !== "object") return false;
    if (swap.handover === true || swap.isHandover === true || swap.handover === "board") return true;
    if (swap.handover && typeof swap.handover === "object" && swap.handover.on === true) return true;
    return false;
  }

  async function evaluateSolHandoverGate(swap, id, spendKind) {
    const marked = isMarkedHandoverSwap(swap);
    if (!marked && !readHandoverFn) {
      return { gated: false, reasons: [] };
    }
    let raw = null;
    if (readHandoverFn) {
      try {
        raw = await readHandoverFn(swap, id);
      } catch (err) {
        return {
          gated: true,
          reasons: [
            {
              code: "handover_check_missing",
              text: `Unable to read Solana handover verification state: ${scrubErrorText(err, null)}`,
            },
          ],
        };
      }
    }
    if (!marked && (!raw || (typeof raw === "object" && raw.on === false))) {
      return { gated: false, reasons: [] };
    }
    const handover =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? raw.handover && typeof raw.handover === "object"
          ? raw.handover
          : raw.facts && typeof raw.facts === "object"
            ? raw.facts
            : raw
        : null;
    let bundleDigest =
      raw && typeof raw === "object"
        ? typeof raw.bundleDigest === "string"
          ? raw.bundleDigest
          : typeof raw.bundle_digest === "string"
            ? raw.bundle_digest
            : null
        : null;
    if (!bundleDigest && handover && typeof handover === "object") {
      if (typeof handover.bundleDigest === "string") bundleDigest = handover.bundleDigest;
      else if (typeof handover.bundle_digest === "string") bundleDigest = handover.bundle_digest;
    }
    if (!bundleDigest && readBundleDigestFn) {
      try {
        const dRes = await readBundleDigestFn(swap, id);
        if (typeof dRes === "string") bundleDigest = dRes;
        else if (dRes && typeof dRes === "object" && typeof dRes.bundle_digest === "string") {
          bundleDigest = dRes.bundle_digest;
        }
      } catch {
        bundleDigest = null;
      }
    }
    if (!bundleDigest && swap && typeof swap === "object") {
      if (typeof swap.bundleDigest === "string") bundleDigest = swap.bundleDigest;
      else if (typeof swap.bundle_digest === "string") bundleDigest = swap.bundle_digest;
    }
    const reasons = solOps.solBoardReasons({
      swap,
      handover,
      bundleDigest,
      spendKind,
      nowS: Math.floor(nowFn() / 1000),
    });
    return { gated: true, reasons };
  }

  function hasSwapSendStarted(swap, record, id) {
    if (inFlight.has(id)) return true;
    const sent = record && Array.isArray(record.sent_actions) ? record.sent_actions : [];
    if (sent.length > 0) return true;
    if (!swap || typeof swap !== "object") return false;
    if (swap.pendingIntent) return true;
    if (swap.observedLockId) return true;
    if (swap.hasRevealedSecret === true) return true;
    if (swap.role === "bob") {
      return swap.phase !== "created" && swap.phase !== "noid_funded";
    }
    if (swap.role === "alice") {
      return swap.phase !== "created";
    }
    return true;
  }

  function isRemoteNoidActive(swap, override = false) {
    if (override === true) return true;
    if (isRemoteNoidFn) {
      try {
        if (isRemoteNoidFn(swap) === true) return true;
      } catch {
        /* fall through to rpcCfg check */
      }
    }
    if (swap) {
      try {
        const rpcCfg = getRpcConfigFn(swap);
        if (
          rpcCfg &&
          typeof rpcCfg === "object" &&
          (rpcCfg.remoteNoid === true ||
            (typeof rpcCfg.noidRpc === "string" && NR.isRemoteNoidUrl(rpcCfg.noidRpc)))
        ) {
          return true;
        }
      } catch {
        /* fail-closed handled elsewhere */
      }
    }
    return false;
  }

  function validateRecordFresh(swap, record) {
    if (!record || typeof record !== "object") {
      return { valid: false, reason: "Approval record missing" };
    }
    const liveJsHash = hashLiveJs(liveJsPath, fsMod);
    if (!liveJsHash) {
      return {
        valid: false,
        reason: "sol/scripts/live.js is missing, symlinked, or unreadable — autopilot invalidated",
      };
    }
    if (typeof record.live_js_sha256 === "string" && record.live_js_sha256 !== liveJsHash) {
      return {
        valid: false,
        reason: "sol/scripts/live.js changed since approval — autopilot invalidated",
      };
    }
    const digest = computeSolTermsDigest(swap, {
      liveJsSha256: liveJsHash,
      autoSweep: record.auto_sweep === true,
      sweepTo: record.auto_sweep === true ? record.sweep_to : null,
      fs: fsMod,
    });
    if (!digest) {
      return { valid: false, reason: "Swap terms could not be verified — autopilot invalidated" };
    }
    if (typeof record.terms_sha256 !== "string" || digest !== record.terms_sha256) {
      return {
        valid: false,
        reason: "Swap terms changed since approval — autopilot invalidated",
      };
    }
    if (record.auto_sweep === true) {
      try {
        validateSweepTo(record.sweep_to, swap);
      } catch (e) {
        return { valid: false, reason: `Pinned sweep destination invalid: ${e.message}` };
      }
    }
    if (isRemoteNoidActive(swap, false)) {
      if (!Array.isArray(record.statements) || !record.statements.includes("remote_noid_nodes")) {
        return {
          valid: false,
          reason: "Remote Parano1d mode requires confirming the remote_noid_nodes disclosure statement — autopilot invalidated",
        };
      }
    }
    return { valid: true, reason: null, digest, liveJsHash };
  }

  function persistPatch(swapId, patch) {
    const rt = getRuntime(swapId);
    if (Object.prototype.hasOwnProperty.call(patch, "last_tick_at")) rt.last_tick_at = patch.last_tick_at;
    if (Object.prototype.hasOwnProperty.call(patch, "last_step")) rt.last_step = patch.last_step;
    if (Object.prototype.hasOwnProperty.call(patch, "last_error")) rt.last_error = patch.last_error;
    if (Object.prototype.hasOwnProperty.call(patch, "invalid_reason")) {
      rt.invalid_reason = patch.invalid_reason;
    }

    const existing = readApprovalFile(solDir, swapId, fsMod);
    if (!existing.exists || !existing.value) return;
    const updated = {
      ...existing.value,
      ...patch,
      updated_at: iso(nowFn()),
    };
    try {
      writeApprovalFileAtomic(solDir, swapId, updated, fsMod);
    } catch {
      /* keep runtime state even if disk write fails */
    }
  }

  function latchNeedsYou(swapId, reason, stepLabel, errText = null) {
    const cleanReason = solOps.stripControlChars(String(reason || "Manual attention required")).slice(
      0,
      MAX_REASON_LEN
    );
    const cleanErr = errText !== null ? solOps.stripControlChars(String(errText)).slice(0, MAX_REASON_LEN) : cleanReason;
    persistPatch(swapId, {
      needs_you: true,
      needs_you_reason: cleanReason,
      last_step: stepLabel || "needs_you",
      last_error: cleanErr,
    });
    safeNotify("needs_you", swapId);
    return { swapId, action: "needs_you", reason: cleanReason };
  }

  function disarmInternal(swapId, reason, { invalidReason = null, lastStep = undefined } = {}) {
    const cleanReason = solOps.stripControlChars(String(reason || "user")).slice(0, MAX_REASON_LEN);
    const rt = getRuntime(swapId);
    rt.invalid_reason = invalidReason;
    if (lastStep !== undefined) rt.last_step = lastStep;

    const existing = readApprovalFile(solDir, swapId, fsMod);
    if (existing.exists && existing.value) {
      const updated = {
        ...existing.value,
        armed: false,
        disarmed_at: iso(nowFn()),
        disarm_reason: cleanReason,
        invalid_reason: invalidReason,
        ...(lastStep !== undefined ? { last_step: lastStep } : {}),
      };
      writeApprovalFileAtomic(solDir, swapId, updated, fsMod);
    }
  }

  // ------------------------------------------------------------------ Public API: Approval Management

  function arm({ swapId, statements, typedAmount, autoSweep = false, sweepTo = null, remoteNoid = false } = {}) {
    const id = validateSwapId(swapId);
    const swap = safeReadSwap(id);
    if (!swap) {
      throw apError(`Solana swap "${id}" not found or unreadable`, { status: 404 });
    }
    if (swap.isTerminal === true || SOL_TERMINAL_PHASES.has(swap.phase)) {
      throw apError(`Cannot arm autopilot: swap "${id}" is already in terminal phase "${swap.phase}"`, {
        status: 409,
      });
    }
    if (swap.mainnetBlocked === true) {
      throw apError("Cannot arm autopilot: sol-mainnet is blocked (program ID not pinned)", {
        status: 409,
        code: "MAINNET_NOT_DEPLOYED",
      });
    }
    if (swap.hasSolKey === false) {
      throw apError("Cannot arm autopilot: swap has no sealed Solana signing key to claim or lock funds", {
        status: 409,
        code: "SOL_KEY_MISSING",
      });
    }

    const remoteActive = isRemoteNoidActive(swap, remoteNoid === true);
    const reqStmts = requiredSolStatements(swap, { remoteNoid: remoteActive });
    const stmtCheck = statementsConfirmed(reqStmts, statements);
    if (!stmtCheck.ok) {
      throw apError(
        `All required confirmation statements must be accepted (missing: ${stmtCheck.missing.map((s) => s.id).join(", ")})`,
        { status: 422, code: "STATEMENTS_REQUIRED", missing: stmtCheck.missing }
      );
    }

    const exp = expectedSolTypedAmount(swap);
    if (!exp) {
      throw apError("Swap terms are incomplete: cannot compute expected confirmation amount", {
        status: 422,
      });
    }
    if (!typedSolAmountMatches(swap, typedAmount)) {
      throw apError(`Typed confirmation amount must match "${exp.text}"`, {
        status: 422,
        code: "TYPED_AMOUNT_MISMATCH",
        expected: exp.text,
      });
    }

    const enableSweep = autoSweep === true;
    let pinnedSweepTo = null;
    if (enableSweep) {
      if (swap.hasSolKey === false) {
        throw apError("Cannot enable auto-sweep: swap has no sealed Solana key", { status: 409 });
      }
      pinnedSweepTo = validateSweepTo(sweepTo, swap);
    }

    const liveJsSha256 = hashLiveJs(liveJsPath, fsMod);
    if (!liveJsSha256) {
      throw apError(
        "Cannot arm autopilot: sol/scripts/live.js is missing, symlinked, or unreadable",
        { status: 500 }
      );
    }

    const termsSha256 = computeSolTermsDigest(swap, {
      liveJsSha256,
      autoSweep: enableSweep,
      sweepTo: pinnedSweepTo,
      fs: fsMod,
    });
    if (!termsSha256) {
      throw apError("Cannot arm autopilot: swap terms cannot be canonically hashed", {
        status: 422,
      });
    }

    const rt = getRuntime(id);
    const nowMs = nowFn();
    const record = {
      v: SOL_AUTOPILOT_VERSION,
      swap_id: id,
      role: swap.role,
      armed: true,
      terms_sha256: termsSha256,
      live_js_sha256: liveJsSha256,
      statements: reqStmts.map((s) => s.id),
      auto_sweep: enableSweep,
      sweep_to: pinnedSweepTo,
      armed_at: iso(nowMs),
      disarmed_at: null,
      disarm_reason: null,
      invalid_reason: null,
      needs_you: false,
      needs_you_reason: null,
      last_tick_at: rt.last_tick_at,
      last_step: "armed",
      last_error: null,
      sent_actions: [],
    };

    writeApprovalFileAtomic(solDir, id, record, fsMod);
    rt.last_step = "armed";
    rt.last_error = null;
    rt.invalid_reason = null;

    return status(id, { remoteNoid: remoteActive });
  }

  function disarm(swapId, reason = "user") {
    const id = validateSwapId(swapId);
    disarmInternal(id, reason, { invalidReason: null });
    return status(id);
  }

  /**
   * Amendment F: disarms Solana autopilot ONLY if no coins-in send has started for this swap.
   * NEVER stops the background watcher, claim, claim_noid, refund, close, or post-swap auto-sweep.
   */
  function revokeUnstarted(swapId, reason = "handover_stopped") {
    const id = validateSwapId(swapId);
    const cleanReason = solOps.stripControlChars(String(reason || "handover_stopped")).slice(0, MAX_REASON_LEN);
    const fileRes = readApprovalFile(solDir, id, fsMod);
    const record = fileRes.exists && !fileRes.error ? fileRes.value : null;
    const swap = safeReadSwap(id);
    const started = hasSwapSendStarted(swap, record, id);

    if (!record || record.armed !== true) {
      return {
        ok: true,
        swap_id: id,
        revoked: false,
        started,
        reason: "not_armed",
        ends_swap: false,
        watcher_running: timer !== null,
        status: status(id),
      };
    }

    if (started || !swap) {
      return {
        ok: true,
        swap_id: id,
        revoked: false,
        started: true,
        reason: "already_started",
        ends_swap: false,
        watcher_running: timer !== null,
        status: status(id),
      };
    }

    disarmInternal(id, cleanReason, { invalidReason: null, lastStep: "revoked_unstarted" });
    return {
      ok: true,
      swap_id: id,
      revoked: true,
      started: false,
      reason: cleanReason,
      ends_swap: false,
      watcher_running: timer !== null,
      status: status(id),
    };
  }

  function clearNeedsYou(swapId) {
    const id = validateSwapId(swapId);
    persistPatch(id, {
      needs_you: false,
      needs_you_reason: null,
      last_error: null,
    });
    return status(id);
  }

  function status(swapId, statusOpts = {}) {
    const id = validateSwapId(swapId);
    const swap = safeReadSwap(id);
    const rt = getRuntime(id);
    const fileRes = readApprovalFile(solDir, id, fsMod);
    const remoteActive = isRemoteNoidActive(swap, statusOpts && statusOpts.remoteNoid === true);
    const reqStmts = swap ? requiredSolStatements(swap, { remoteNoid: remoteActive }) : [];
    const exp = swap ? expectedSolTypedAmount(swap) : null;

    let armed = false;
    let valid = false;
    let invalidReason = rt.invalid_reason || null;
    let needsYou = false;
    let needsYouReason = null;
    let autoSweep = false;
    let sweepTo = null;
    let lastTick = rt.last_tick_at;
    let lastStep = rt.last_step;
    let lastError = rt.last_error;

    if (fileRes.exists) {
      if (fileRes.error || !fileRes.value) {
        armed = false;
        valid = false;
        invalidReason = fileRes.error || "Approval file is corrupt or unreadable";
      } else {
        const rec = fileRes.value;
        needsYou = rec.needs_you === true;
        needsYouReason = typeof rec.needs_you_reason === "string" ? rec.needs_you_reason : null;
        autoSweep = rec.auto_sweep === true;
        sweepTo = typeof rec.sweep_to === "string" ? rec.sweep_to : null;
        if (lastTick === null && typeof rec.last_tick_at === "number") lastTick = rec.last_tick_at;
        if (lastStep === null && typeof rec.last_step === "string") lastStep = rec.last_step;
        if (lastError === null && typeof rec.last_error === "string") lastError = rec.last_error;
        if (typeof rec.invalid_reason === "string" && rec.invalid_reason) {
          invalidReason = rec.invalid_reason;
        }

        if (rec.armed === true) {
          if (!swap) {
            armed = false;
            valid = false;
            invalidReason = "Swap file is missing or unreadable — autopilot invalidated";
          } else {
            const check = validateRecordFresh(swap, rec);
            if (check.valid) {
              armed = true;
              valid = true;
              invalidReason = null;
            } else {
              armed = false;
              valid = false;
              invalidReason = check.reason;
            }
          }
        }
      }
    }

    const out = secrets.redactDeep({
      swap_id: id,
      armed,
      valid,
      invalid_reason: invalidReason,
      needs_you: needsYou,
      needs_you_reason: needsYouReason,
      auto_sweep: autoSweep,
      sweep_to: sweepTo,
      last_tick_at: lastTick,
      last_step: lastStep,
      last_error: lastError,
      statements_required: reqStmts,
      expected_typed: exp ? exp.text : null,
    });
    if (secrets.hasSecretField(out)) {
      throw apError("Internal guard: secret field detected in autopilot status", { status: 500 });
    }
    return out;
  }

  // ------------------------------------------------------------------ Guarded Dry-Run -> Send Executor

  function holdStepName(action) {
    if (action === "fund_noid") return "waiting_noid_fund";
    if (action === "refund_noid") return "waiting_noid_refund";
    if (action === "sweep_noid") return "waiting_noid_sweep";
    return `waiting_${action}`;
  }

  function extractOutcome(res) {
    if (!res || typeof res !== "object") return null;
    if (typeof res.outcome === "string" && res.outcome) return res.outcome;
    if (res.result && typeof res.result.outcome === "string" && res.result.outcome) return res.result.outcome;
    return null;
  }

  function extractTxid(res) {
    if (!res || typeof res !== "object") return null;
    const raw =
      (res.result && typeof res.result.txid === "string" && res.result.txid) ||
      (typeof res.txid === "string" && res.txid) ||
      null;
    return raw && HEX64_RE.test(raw) ? raw.toLowerCase() : null;
  }

  function captureRefundTxid(swapId, resOrErr) {
    const txid =
      extractTxid(resOrErr) ||
      extractTxid(resOrErr && resOrErr.body) ||
      readRecoverRecordTxid(solDir, swapId, fsMod);
    if (txid) {
      lastRefundTxid.set(swapId, txid);
      persistPatch(swapId, { refund_noid_txid: txid });
    }
    return txid;
  }

  async function executeGuardedAction(swap, action, rpcCfg, record) {
    if (!runActionFn) {
      return latchNeedsYou(swap.id, `Action runner unavailable for ${action}`, `${action}_unavailable`);
    }

    // Step A: Dry-run first (zero broadcast).
    let dryRes;
    try {
      dryRes = await runActionFn(swap, action, rpcCfg, { send: false, dryRun: true });
    } catch (err) {
      const msg = scrubErrorText(err, rpcCfg);
      if (action === "sweep_noid" && isNoidDustSweepError(msg)) {
        return { swapId: swap.id, action: "sweep_noid_nothing_left", ok: true };
      }
      if (isAmbiguousOutcome(err, null)) {
        return latchNeedsYou(
          swap.id,
          `Uncertain outcome during ${action} pre-check: ${msg}. Verify on-chain before clearing.`,
          `${action}_needs_you`,
          msg
        );
      }
      return latchNeedsYou(swap.id, `${action} dry-run failed: ${msg}`, `${action}_dry_failed`, msg);
    }
    if (dryRes && dryRes.ok === false) {
      const msg = scrubErrorText(dryRes.error || dryRes.why || `${action} dry-run refused`, rpcCfg);
      if (action === "sweep_noid" && isNoidDustSweepError(msg)) {
        return { swapId: swap.id, action: "sweep_noid_nothing_left", ok: true };
      }
      return latchNeedsYou(swap.id, `${action} dry-run refused: ${msg}`, `${action}_dry_failed`, msg);
    }
    const dryOutcome = extractOutcome(dryRes);
    if (dryOutcome === "hold") {
      const holdAction = holdStepName(action);
      persistPatch(swap.id, { last_step: holdAction, last_error: null });
      return { swapId: swap.id, action: holdAction, ok: true };
    }
    if (dryOutcome === "done") {
      let doneTxid =
        extractTxid(dryRes) ||
        (action === "refund_noid" ? readRecoverRecordTxid(solDir, swap.id, fsMod) : null);
      if (action === "refund_noid" && !doneTxid && runNoidBalanceFn) {
        try {
          const balRaw = await runNoidBalanceFn(swap, rpcCfg);
          doneTxid = extractPendingRecoverTxid(balRaw);
        } catch {
          /* best-effort txid lookup; never fail a completed dry-run */
        }
      }
      if (action === "refund_noid" && doneTxid) {
        lastRefundTxid.set(swap.id, doneTxid);
        persistPatch(swap.id, { last_step: action, last_error: null, refund_noid_txid: doneTxid });
      }
      return {
        swapId: swap.id,
        action,
        outcome: "done",
        ok: true,
        ...(doneTxid ? { txid: doneTxid } : {}),
      };
    }

    // Step B: Strictly fail-closed re-read of swap & approval + fresh terms_sha256 + live.js check right before broadcast!
    const freshSwap = safeReadSwap(swap.id);
    if (!freshSwap) {
      const reason = "Swap file disappeared, became symlinked, or unreadable before broadcast — autopilot disarmed";
      disarmInternal(swap.id, reason, { invalidReason: reason, lastStep: `${action}_disarmed` });
      return { swapId: swap.id, action: "disarmed_tamper", reason };
    }
    const freshApproval = readApprovalFile(solDir, swap.id, fsMod);
    if (
      !freshApproval.exists ||
      freshApproval.error ||
      !freshApproval.value ||
      freshApproval.value.armed !== true ||
      freshApproval.value.needs_you === true
    ) {
      const reason = freshApproval.error || "Autopilot was disarmed or latched before broadcast";
      return { swapId: swap.id, action: "disarmed_tamper", reason };
    }
    const recheck = validateRecordFresh(freshSwap, freshApproval.value);
    if (!recheck.valid) {
      disarmInternal(swap.id, recheck.reason, { invalidReason: recheck.reason });
      return { swapId: swap.id, action: "disarmed_tamper", reason: recheck.reason };
    }
    if (action === "lock" || action === "fund_noid") {
      const handoverRecheck = await evaluateSolHandoverGate(
        freshSwap,
        freshSwap.id,
        action === "lock" ? "lock_sol" : "fund_noid"
      );
      if (handoverRecheck.reasons.length > 0) {
        const codes = handoverRecheck.reasons.map((r) => r.code).join(",");
        persistPatch(freshSwap.id, { last_step: "waiting_handover", last_error: null });
        return {
          swapId: freshSwap.id,
          action: "waiting_handover",
          reasons: handoverRecheck.reasons,
          reason: codes,
        };
      }
    }

    const confirmKind = action === "claim_noid" && freshSwap.role === "alice" ? "refund_noid" : action;
    let typedConfirm = null;
    try {
      typedConfirm = solOps.expectedConfirmText(freshSwap, confirmKind);
    } catch {
      typedConfirm = null;
    }

    // Step C: Broadcast (`send: true`). ANY maybeSent / 504 / timeout / error latches needs_you immediately!
    let sendRes;
    try {
      sendRes = await runActionFn(freshSwap, action, rpcCfg, {
        send: true,
        dryRun: false,
        typedConfirm,
      });
    } catch (err) {
      if (action === "refund_noid") {
        captureRefundTxid(swap.id, err);
      }
      const msg = scrubErrorText(err, rpcCfg);
      const ambiguous = isAmbiguousOutcome(err, null) || err.maybeSent !== false;
      const reason = ambiguous
        ? `${action} broadcast outcome is uncertain (may have been sent): ${msg}. Verify on-chain before clearing.`
        : `${action} send refused: ${msg}`;
      return latchNeedsYou(swap.id, reason, `${action}_needs_you`, msg);
    }

    if (isAmbiguousOutcome(null, sendRes)) {
      if (action === "refund_noid") {
        captureRefundTxid(swap.id, sendRes);
      }
      const msg = scrubErrorText(
        (sendRes && (sendRes.error || sendRes.why)) || `${action} broadcast outcome uncertain`,
        rpcCfg
      );
      return latchNeedsYou(
        swap.id,
        `${action} broadcast outcome is uncertain (may have been sent): ${msg}. Verify on-chain before clearing.`,
        `${action}_needs_you`,
        msg
      );
    }

    if (sendRes && sendRes.ok === false) {
      if (action === "refund_noid") {
        captureRefundTxid(swap.id, sendRes);
      }
      const msg = scrubErrorText(sendRes.error || sendRes.why || `${action} send failed`, rpcCfg);
      return latchNeedsYou(swap.id, `${action} failed: ${msg}`, `${action}_needs_you`, msg);
    }

    const sendOutcome = extractOutcome(sendRes);
    if (sendOutcome === "hold") {
      const holdAction = holdStepName(action);
      persistPatch(swap.id, { last_step: holdAction, last_error: null });
      return { swapId: swap.id, action: holdAction, ok: true };
    }

    const txid =
      extractTxid(sendRes) ||
      (action === "refund_noid" ? readRecoverRecordTxid(solDir, swap.id, fsMod) : null);
    const prevSent = Array.isArray(record.sent_actions) ? record.sent_actions : [];
    const nextSent =
      action === "sweep_noid"
        ? prevSent
        : prevSent.includes(action)
          ? prevSent
          : [...prevSent, action];
    const patch = { last_step: action, last_error: null, sent_actions: nextSent };
    if (action === "refund_noid" && txid) {
      lastRefundTxid.set(swap.id, txid);
      patch.refund_noid_txid = txid;
    }
    persistPatch(swap.id, patch);
    return {
      swapId: swap.id,
      action,
      ok: true,
      ...(sendOutcome ? { outcome: sendOutcome } : {}),
      ...(txid ? { txid } : {}),
    };
  }

  async function executeGuardedSweep(swap, asset, sweepTo, rpcCfg, record, { closeAta = true } = {}) {
    if (!runSweepFn) {
      return latchNeedsYou(swap.id, "Sweep runner unavailable", "sweep_unavailable");
    }

    // Validate pinned destination address again right before sweep.
    try {
      validateSweepTo(sweepTo, swap);
    } catch (e) {
      disarmInternal(swap.id, e.message, { invalidReason: e.message });
      return { swapId: swap.id, action: "disarmed_invalid_sweep", reason: e.message };
    }

    const dryExtra = {
      send: false,
      dryRun: true,
      ...(asset !== "sol" ? { closeAta } : {}),
    };

    // Dry-run sweep first
    let dryRes;
    try {
      dryRes = await runSweepFn(swap, asset, sweepTo, rpcCfg, dryExtra);
    } catch (err) {
      if (asset === "sol" && isDustSweepError(err)) {
        return { swapId: swap.id, action: "sweep_nothing_left", ok: true };
      }
      const msg = scrubErrorText(err, rpcCfg);
      return latchNeedsYou(
        swap.id,
        `Auto-sweep (${asset.toUpperCase()}) dry-run failed: ${msg}`,
        `sweep_${asset}_needs_you`,
        msg
      );
    }
    if (dryRes && dryRes.ok === false) {
      const msg = scrubErrorText(dryRes.error || dryRes.why || "sweep dry-run refused", rpcCfg);
      if (asset === "sol" && isDustSweepError(msg)) {
        return { swapId: swap.id, action: "sweep_nothing_left", ok: true };
      }
      return latchNeedsYou(
        swap.id,
        `Auto-sweep (${asset.toUpperCase()}) dry-run refused: ${msg}`,
        `sweep_${asset}_needs_you`,
        msg
      );
    }

    // Strictly fail-closed re-read of swap & approval + fresh terms_sha256 + live.js check right before send!
    const freshSwap = safeReadSwap(swap.id);
    if (!freshSwap) {
      const reason = "Swap file disappeared, became symlinked, or unreadable before sweep broadcast — autopilot disarmed";
      disarmInternal(swap.id, reason, { invalidReason: reason, lastStep: `sweep_${asset}_disarmed` });
      return { swapId: swap.id, action: "disarmed_tamper", reason };
    }
    const freshApproval = readApprovalFile(solDir, swap.id, fsMod);
    if (
      !freshApproval.exists ||
      freshApproval.error ||
      !freshApproval.value ||
      freshApproval.value.armed !== true ||
      freshApproval.value.needs_you === true ||
      freshApproval.value.auto_sweep !== true ||
      freshApproval.value.sweep_to !== sweepTo
    ) {
      const reason = freshApproval.error || "Autopilot sweep approval changed, disarmed, or latched before broadcast";
      return { swapId: swap.id, action: "disarmed_tamper", reason };
    }
    const recheck = validateRecordFresh(freshSwap, freshApproval.value);
    if (!recheck.valid) {
      disarmInternal(swap.id, recheck.reason, { invalidReason: recheck.reason });
      return { swapId: swap.id, action: "disarmed_tamper", reason: recheck.reason };
    }

    let typedConfirm = null;
    try {
      typedConfirm = solOps.expectedSweepConfirmText(freshSwap, { asset, to: sweepTo });
    } catch {
      typedConfirm = null;
    }

    const sendExtra = {
      send: true,
      dryRun: false,
      typedConfirm,
      ...(asset !== "sol" ? { closeAta } : {}),
    };

    let sendRes;
    try {
      sendRes = await runSweepFn(freshSwap, asset, sweepTo, rpcCfg, sendExtra);
    } catch (err) {
      const msg = scrubErrorText(err, rpcCfg);
      const ambiguous = isAmbiguousOutcome(err, null) || err.maybeSent !== false;
      const reason = ambiguous
        ? `Auto-sweep (${asset.toUpperCase()}) broadcast outcome is uncertain (may have been sent): ${msg}. Verify on-chain before clearing.`
        : `Auto-sweep (${asset.toUpperCase()}) failed: ${msg}`;
      return latchNeedsYou(swap.id, reason, `sweep_${asset}_needs_you`, msg);
    }

    if (isAmbiguousOutcome(null, sendRes)) {
      const msg = scrubErrorText(
        (sendRes && (sendRes.error || sendRes.why)) || "sweep broadcast outcome uncertain",
        rpcCfg
      );
      return latchNeedsYou(
        swap.id,
        `Auto-sweep (${asset.toUpperCase()}) broadcast outcome is uncertain (may have been sent): ${msg}. Verify on-chain before clearing.`,
        `sweep_${asset}_needs_you`,
        msg
      );
    }

    if (sendRes && sendRes.ok === false) {
      const msg = scrubErrorText(sendRes.error || sendRes.why || "sweep send failed", rpcCfg);
      return latchNeedsYou(
        swap.id,
        `Auto-sweep (${asset.toUpperCase()}) failed: ${msg}`,
        `sweep_${asset}_needs_you`,
        msg
      );
    }

    return { swapId: swap.id, action: asset === "sol" ? "sweep_sol" : "sweep_spl", ok: true };
  }

  // ------------------------------------------------------------------ Single-Swap Step (Phase 1 + Phase 2)

  async function stepSwap(swapId) {
    const id = validateSwapId(swapId);
    if (inFlight.has(id)) {
      return { swapId: id, skipped: true, reason: "in_flight" };
    }
    inFlight.add(id);
    try {
      let swap = safeReadSwap(id);
      if (!swap) {
        return { swapId: id, skipped: true, reason: "not_found" };
      }

      const rpcCfg = getRpcConfigFn(swap);
      const rt = getRuntime(id);

      // Seed phase on first sight so existing swaps never emit startup spam notifications.
      if (!lastKnownPhase.has(id)) {
        lastKnownPhase.set(id, swap.phase);
      }
      const prevPhase = lastKnownPhase.get(id);

      // -------------------- Phase 1: Background Watcher (all active non-terminal swaps) --------------------
      let tickActionKind = null;
      let tickActionReason = null;
      let tickBlockers = [];
      let tickAttempted = false;
      let tickFailed = false;
      let tickError = null;
      let observedNoidTip = null;
      if (!SOL_TERMINAL_PHASES.has(swap.phase) && runTickFn) {
        const tickRpc = checkRpcUsable(swap, rpcCfg, { requireNoid: true, requireSol: true });
        const nowMs = nowFn();
        const prevTick = lastTickAt.get(id);
        const cooldownOk = prevTick === undefined || nowMs - prevTick >= tickCooldownMs;
        if (tickRpc.ok && cooldownOk) {
          tickAttempted = true;
          let closedBy = lastRefundTxid.get(id) || null;
          if (!closedBy) {
            const preAp = readApprovalFile(solDir, id, fsMod);
            if (
              preAp.exists &&
              !preAp.error &&
              preAp.value &&
              typeof preAp.value.refund_noid_txid === "string" &&
              HEX64_RE.test(preAp.value.refund_noid_txid)
            ) {
              closedBy = preAp.value.refund_noid_txid.toLowerCase();
            }
          }
          if (
            !closedBy &&
            swap.role === "alice" &&
            swap.hasNoidWallet === true &&
            (swap.phase === "noid_funded" || swap.phase === "sol_locked" || swap.phase === "sol_claimed")
          ) {
            const recTxid = readRecoverRecordTxid(solDir, id, fsMod);
            if (recTxid) {
              closedBy = recTxid;
              lastRefundTxid.set(id, recTxid);
              persistPatch(id, { refund_noid_txid: recTxid });
            }
          }
          try {
            const tickRpcCfg = closedBy ? { ...rpcCfg, closedBy } : rpcCfg;
            const tickRes = await runTickFn(swap, tickRpcCfg, closedBy ? { closedBy } : {});
            const stamped = nowFn();
            lastTickAt.set(id, stamped);
            persistPatch(id, { last_tick_at: stamped });
            if (tickRes && tickRes.tick && typeof tickRes.tick === "object") {
              if (typeof tickRes.tick.action === "string") {
                tickActionKind = tickRes.tick.action;
              } else if (tickRes.tick.action && typeof tickRes.tick.action.kind === "string") {
                tickActionKind = tickRes.tick.action.kind;
                if (typeof tickRes.tick.action.reason === "string" && tickRes.tick.action.reason.trim()) {
                  tickActionReason = tickRes.tick.action.reason.trim();
                }
              }
              if (typeof tickRes.tick.reason === "string" && tickRes.tick.reason.trim() && !tickActionReason) {
                tickActionReason = tickRes.tick.reason.trim();
              }
              if (Array.isArray(tickRes.tick.blockers)) {
                tickBlockers = tickRes.tick.blockers.filter((b) => typeof b === "string" && b.trim());
              }
              if (Number.isSafeInteger(tickRes.tick.noid_tip)) {
                observedNoidTip = tickRes.tick.noid_tip;
              }
            }
            const refreshed = safeReadSwap(id);
            swap = refreshed || (tickRes && tickRes.swap) || swap;
          } catch (err) {
            tickFailed = true;
            tickError = scrubErrorText(err, rpcCfg);
            rt.last_error = tickError;
          }
        }
      }

      if (SOL_TERMINAL_PHASES.has(swap.phase)) {
        lastRefundTxid.delete(id);
      }

      // Check phase transitions (works both after a live tick and if external updates changed swap file).
      const nextPhase = swap.phase;
      if (nextPhase !== prevPhase) {
        lastKnownPhase.set(id, nextPhase);
        const notifyKind = phaseTransitionNotification(swap.role, prevPhase, nextPhase);
        if (notifyKind) {
          safeNotify(notifyKind, id);
        }
      }

      // -------------------- Phase 2: Armed Autopilot Execution --------------------
      const fileRes = readApprovalFile(solDir, id, fsMod);
      if (!fileRes.exists) {
        return { swapId: id, action: "watched", phase: swap.phase };
      }
      if (fileRes.error || !fileRes.value) {
        rt.invalid_reason = fileRes.error || "Approval file corrupt";
        return { swapId: id, action: "invalid_approval", reason: rt.invalid_reason };
      }

      const record = fileRes.value;
      if (record.armed !== true) {
        return { swapId: id, action: "disarmed", phase: swap.phase };
      }

      // Fresh terms_sha256 + live.js integrity verification on EVERY tick!
      const check = validateRecordFresh(swap, record);
      if (!check.valid) {
        disarmInternal(id, check.reason, { invalidReason: check.reason });
        return { swapId: id, action: "disarmed_tamper", reason: check.reason };
      }

      // Hard stop if needs_you is latched!
      if (record.needs_you === true) {
        return {
          swapId: id,
          action: "needs_you",
          reason: record.needs_you_reason || "Manual attention required",
        };
      }

      // Hard stop if mainnetBlocked or dual-RPC rules unmet!
      if (swap.mainnetBlocked === true || (rpcCfg && rpcCfg.mainnetBlocked === true)) {
        rt.last_error = "Mainnet execution is blocked";
        return { swapId: id, action: "blocked_mainnet", reason: "Mainnet execution is blocked" };
      }

      const nextKind = swap.nextAction && typeof swap.nextAction.kind === "string" ? swap.nextAction.kind : null;
      const sentActions = new Set(Array.isArray(record.sent_actions) ? record.sent_actions : []);

      // ---- Step 5: Post-settlement / refund / abort auto-sweep (Solana + Alice NOID wallet) ----
      if (SOL_TERMINAL_PHASES.has(swap.phase)) {
        const needsSolSweep =
          (swap.phase === "settled" || swap.phase === "refunded") &&
          record.auto_sweep === true &&
          Boolean(record.sweep_to);
        const needsNoidSweep =
          swap.role === "alice" &&
          swap.hasNoidWallet === true &&
          typeof swap.noidPayout === "string" &&
          swap.noidPayout.length >= 16 &&
          (swap.phase === "settled" || swap.phase === "refunded" || swap.phase === "aborted");

        if (needsSolSweep) {
          const solRpcCheck = checkRpcUsable(swap, rpcCfg, { requireNoid: false, requireSol: true });
          if (!solRpcCheck.ok) {
            return { swapId: id, action: "waiting_rpc", reason: solRpcCheck.reason };
          }
          if (!runDepositPlanFn) {
            return latchNeedsYou(id, "Deposit/balance check runner unavailable for auto-sweep", "sweep_unavailable");
          }

          let plan;
          try {
            plan = await runDepositPlanFn(swap, rpcCfg);
          } catch (err) {
            rt.last_error = scrubErrorText(err, rpcCfg);
            return { swapId: id, action: "sweep_plan_error", error: rt.last_error };
          }

          const isSpl = swap.asset === "usdc" || swap.asset === "usdt";
          const tokenBal = parseBigIntSafe(
            plan && (plan.token_balance_units ?? plan.tokenBalanceUnits),
            0n
          );
          const ataExists = Boolean(plan && (plan.ata_exists ?? plan.ataExists));
          const ataFrozen = Boolean(plan && (plan.ata_frozen ?? plan.ataFrozen));
          const solBal = parseBigIntSafe(
            plan && (plan.sol_balance_lamports ?? plan.solBalanceLamports),
            0n
          );
          const zeroByteRent = parseBigIntSafe(
            plan && plan.rent_profile && plan.rent_profile.zero_byte_rent_lamports,
            DEFAULT_ZERO_BYTE_RENT_LAMPORTS
          );

          // STRICT ORDER: SPL token + ATA close FIRST, NEVER SOL on the same tick!
          if (isSpl && tokenBal > 0n) {
            if (sentActions.has("sweep_spl")) {
              return { swapId: id, action: "waiting_confirmation", pending_action: "sweep_spl" };
            }
            const splRes = await executeGuardedSweep(swap, swap.asset, record.sweep_to, rpcCfg, record, {
              closeAta: true,
            });
            if (splRes.ok) {
              const nextSent = [...sentActions, "sweep_spl"];
              persistPatch(id, { last_step: "sweep_spl", last_error: null, sent_actions: nextSent });
            }
            return splRes;
          }

          // AG B-M2: Close empty (0-balance, non-frozen) source SPL ATA to reclaim ~0.00203928 SOL rent
          // BEFORE draining SOL to 0 so rent is never permanently stranded.
          if (isSpl && tokenBal === 0n && ataExists && !ataFrozen && !sentActions.has("sweep_spl")) {
            if (sentActions.has("close_spl_ata")) {
              return { swapId: id, action: "waiting_confirmation", pending_action: "close_spl_ata" };
            }
            const closeRes = await executeGuardedSweep(swap, swap.asset, record.sweep_to, rpcCfg, record, {
              closeAta: true,
            });
            if (closeRes.ok) {
              const nextSent = [...sentActions, "close_spl_ata"];
              persistPatch(id, { last_step: "close_spl_ata", last_error: null, sent_actions: nextSent });
            }
            return closeRes;
          }

          // Once SPL token balance === 0n (or native SOL swap): sweep remaining SOL if above dust floor.
          const minSweepableSol = zeroByteRent + MIN_SOL_SWEEP_FEE_LAMPORTS;
          if (solBal >= minSweepableSol) {
            if (sentActions.has("sweep_sol")) {
              return { swapId: id, action: "waiting_confirmation", pending_action: "sweep_sol" };
            }
            const solRes = await executeGuardedSweep(swap, "sol", record.sweep_to, rpcCfg, record);
            if (solRes.ok) {
              const nextSent = [...sentActions, "sweep_sol"];
              if (!needsNoidSweep) {
                persistPatch(id, { sent_actions: nextSent });
                disarmInternal(id, "swept_done", { invalidReason: null, lastStep: "swept_done" });
                return { swapId: id, action: "swept_done", ok: true };
              }
              persistPatch(id, { last_step: "sweep_sol", last_error: null, sent_actions: nextSent });
              return { swapId: id, action: "sweep_sol", ok: true };
            }
            return solRes;
          }

          // Nothing sweepable left on Solana: if no NOID wallet sweep is needed, disarm cleanly!
          if (!needsNoidSweep) {
            disarmInternal(id, "swept_done", { invalidReason: null, lastStep: "swept_done" });
            return { swapId: id, action: "swept_done", ok: true };
          }
        }

        // Alice managed Parano1d swap wallet sweep strictly to AAD-pinned `noid_payout`
        if (needsNoidSweep) {
          const noidRpcCheck = checkRpcUsable(swap, rpcCfg, { requireNoid: true, requireSol: false });
          if (!noidRpcCheck.ok) {
            return { swapId: id, action: "waiting_rpc", reason: noidRpcCheck.reason };
          }
          if (!runNoidBalanceFn) {
            return latchNeedsYou(
              id,
              "Parano1d swap wallet balance runner unavailable for NOID sweep",
              "sweep_noid_unavailable"
            );
          }

          let balRaw;
          try {
            balRaw = await runNoidBalanceFn(swap, rpcCfg);
          } catch (err) {
            rt.last_error = scrubErrorText(err, rpcCfg);
            return { swapId: id, action: "noid_balance_error", error: rt.last_error };
          }
          const bal = balRaw && typeof balRaw === "object" && balRaw.balance ? balRaw.balance : balRaw;
          const hasPendingRecord = Boolean(bal && bal.has_pending_record === true);
          const plainMicro = parseBigIntSafe(bal && (bal.plain_micronoid ?? bal.plainMicronoid), 0n);

          if (hasPendingRecord || (bal && bal.contract_slot_open === true)) {
            persistPatch(id, { last_step: "waiting_noid_sweep", last_error: null });
            return { swapId: id, action: "waiting_noid_sweep" };
          }
          if (plainMicro > 0n) {
            const nsRes = await executeGuardedAction(swap, "sweep_noid", rpcCfg, record);
            if (
              nsRes &&
              nsRes.ok === true &&
              (nsRes.action === "sweep_noid_nothing_left" || nsRes.outcome === "done")
            ) {
              disarmInternal(id, "swept_done", { invalidReason: null, lastStep: "swept_done" });
              return { swapId: id, action: "swept_done", ok: true };
            }
            return nsRes;
          }

          // Zero dust left in managed Parano1d wallet (and Solana sweep finished if enabled) -> disarm cleanly!
          disarmInternal(id, "swept_done", { invalidReason: null, lastStep: "swept_done" });
          return { swapId: id, action: "swept_done", ok: true };
        }

        // Terminal phase without auto-sweep -> disarm cleanly.
        disarmInternal(id, "swap_terminal", { invalidReason: null, lastStep: "done" });
        return { swapId: id, action: "done", phase: swap.phase };
      }

      // ---- Step 0: Alice managed Parano1d fund_noid (handover gate -> Solana reserve ready -> NOID deposit covered & confirmed -> guarded fund_noid) ----
      if (swap.role === "alice" && swap.phase === "created" && swap.hasNoidWallet === true) {
        if (sentActions.has("fund_noid")) {
          return { swapId: id, action: "waiting_confirmation", pending_action: "fund_noid" };
        }
        const handoverGate = await evaluateSolHandoverGate(swap, id, "fund_noid");
        if (handoverGate.reasons.length > 0) {
          const codes = handoverGate.reasons.map((r) => r.code).join(",");
          persistPatch(id, { last_step: "waiting_handover", last_error: null });
          return {
            swapId: id,
            action: "waiting_handover",
            reasons: handoverGate.reasons,
            reason: codes,
          };
        }
        // ETH walletfund.js invariant: NEVER lock NOID unless Alice already has enough SOL to cover reveal tx fee + ATA rent!
        const solRpcCheck = checkRpcUsable(swap, rpcCfg, { requireNoid: false, requireSol: true });
        if (!solRpcCheck.ok) {
          return { swapId: id, action: "waiting_rpc", reason: solRpcCheck.reason };
        }
        if (!runDepositPlanFn) {
          return latchNeedsYou(id, "Deposit planner unavailable before fund_noid", "fund_noid_plan_unavailable");
        }
        let plan;
        try {
          plan = await runDepositPlanFn(swap, rpcCfg);
        } catch (err) {
          rt.last_error = scrubErrorText(err, rpcCfg);
          return { swapId: id, action: "deposit_plan_error", error: rt.last_error };
        }
        if (!plan || plan.ready !== true) {
          persistPatch(id, { last_step: "waiting_sol_reserve", last_error: null });
          return { swapId: id, action: "waiting_sol_reserve", plan };
        }
        const noidRpcCheck = checkRpcUsable(swap, rpcCfg, { requireNoid: true, requireSol: false });
        if (!noidRpcCheck.ok) {
          return { swapId: id, action: "waiting_rpc", reason: noidRpcCheck.reason };
        }
        if (!runNoidBalanceFn) {
          return latchNeedsYou(
            id,
            "Parano1d swap wallet balance runner unavailable before fund_noid",
            "fund_noid_balance_unavailable"
          );
        }
        let balRaw;
        try {
          balRaw = await runNoidBalanceFn(swap, rpcCfg);
        } catch (err) {
          rt.last_error = scrubErrorText(err, rpcCfg);
          return { swapId: id, action: "noid_balance_error", error: rt.last_error };
        }
        const bal = balRaw && typeof balRaw === "object" && balRaw.balance ? balRaw.balance : balRaw;
        if (bal && bal.contract_funded === true) {
          persistPatch(id, { last_step: "waiting_noid_sync", last_error: null });
          return { swapId: id, action: "waiting_noid_sync" };
        }
        if (
          !bal ||
          bal.deposit_covers !== true ||
          (bal.deposit_first_seen_tip != null && bal.deposit_confirmed !== true)
        ) {
          persistPatch(id, { last_step: "waiting_noid_deposit", last_error: null });
          return { swapId: id, action: "waiting_noid_deposit", balance: bal };
        }
        return await executeGuardedAction(swap, "fund_noid", rpcCfg, record);
      }

      // ---- Step 1: Bob selftest (NEVER skipped!) ----
      if (
        swap.role === "bob" &&
        (nextKind === "selftest" ||
          (!swap.clientRSelftestPassed && (swap.phase === "created" || swap.phase === "noid_funded")))
      ) {
        if (!runSelftestFn) {
          return latchNeedsYou(id, "Self-test runner unavailable", "selftest_unavailable");
        }
        const noidRpcCheck = checkRpcUsable(swap, rpcCfg, { requireNoid: true, requireSol: false });
        if (!noidRpcCheck.ok) {
          return { swapId: id, action: "waiting_rpc", reason: noidRpcCheck.reason };
        }
        try {
          const stRes = await runSelftestFn(swap, rpcCfg);
          if (stRes && stRes.ok === false) {
            const msg = scrubErrorText(stRes.error || "Security self-test failed", rpcCfg);
            return latchNeedsYou(id, `Security self-test failed: ${msg}`, "selftest_failed", msg);
          }
          persistPatch(id, { last_step: "selftest", last_error: null });
          return { swapId: id, action: "selftest", ok: true };
        } catch (err) {
          const msg = scrubErrorText(err, rpcCfg);
          return latchNeedsYou(id, `Security self-test failed: ${msg}`, "selftest_failed", msg);
        }
      }

      // ---- Step 2: Bob lock (FAIL-CLOSED tick & verdict gate -> handover gate -> deposit-plan -> dry-run then send) ----
      if (
        swap.role === "bob" &&
        swap.phase === "noid_funded" &&
        swap.noidFundedFinal === true &&
        swap.clientRSelftestPassed === true
      ) {
        if (sentActions.has("lock")) {
          return { swapId: id, action: "waiting_confirmation", pending_action: "lock" };
        }
        // Require BOTH Parano1d & Solana RPCs usable on the current tick so Autopilot never locks
        // off a prior (<120s) verdict when Parano1d RPC is missing/unusable.
        const lockRpcCheck = checkRpcUsable(swap, rpcCfg, { requireNoid: true, requireSol: true });
        if (!lockRpcCheck.ok) {
          return { swapId: id, action: "waiting_rpc", reason: lockRpcCheck.reason };
        }
        // P0-1 (Claude 03:M-1): NEVER fall through to locking when the safety refresh tick threw/failed!
        if (tickFailed) {
          persistPatch(id, { last_step: "waiting_tick_error", last_error: tickError });
          return {
            swapId: id,
            action: "waiting_tick_error",
            reason: tickError || "Safety refresh tick failed; refusing to lock",
          };
        }
        // P0-1 (Claude 03:C-1): When a live tick ran in this step, require it to explicitly return `lock_sol`
        // with empty blockers (refuse `"wait"` / `"Bob unsafe"` / `"abort"` / unknown!).
        if (tickAttempted && (tickActionKind !== "lock_sol" || tickBlockers.length > 0)) {
          const reason =
            tickActionReason ||
            (tickBlockers.length > 0 ? tickBlockers.join("; ") : null) ||
            `Engine tick returned "${tickActionKind || "unknown"}" instead of "lock_sol"`;
          persistPatch(id, { last_step: "waiting_verdict", last_error: reason });
          return {
            swapId: id,
            action: "waiting_verdict",
            verdict: tickActionKind || "unknown",
            reason,
            blockers: tickBlockers,
          };
        }
        // P0-1: ALSO require a fresh persisted `lastVerdict` with `action === "lock_sol"` and empty blockers.
        const nowSec = Math.floor(nowFn() / 1000);
        const persistedVerdict = solOps.evaluateLockVerdict(swap.lastVerdict, "lock_sol", {
          nowSec,
          maxAgeSecs: solOps.SOL_VERDICT_MAX_AGE_SECS,
        });
        if (!persistedVerdict.ok) {
          persistPatch(id, { last_step: "waiting_verdict", last_error: persistedVerdict.reason });
          return {
            swapId: id,
            action: "waiting_verdict",
            code: persistedVerdict.code,
            reason: persistedVerdict.reason,
            blockers: persistedVerdict.blockers || [],
          };
        }
        if (
          swap.lockByHeight !== null &&
          ((observedNoidTip !== null && observedNoidTip > swap.lockByHeight) ||
            (swap.lastVerdict && swap.lastVerdict.noidTip !== null && swap.lastVerdict.noidTip > swap.lockByHeight))
        ) {
          const tip = observedNoidTip !== null ? observedNoidTip : swap.lastVerdict.noidTip;
          const reason = `Parano1d tip ${tip} exceeds lock_by_height ${swap.lockByHeight} ((I1) violated)`;
          persistPatch(id, { last_step: "waiting_verdict", last_error: reason });
          return {
            swapId: id,
            action: "waiting_verdict",
            code: "LOCK_BY_EXCEEDED",
            reason,
          };
        }
        const handoverGate = await evaluateSolHandoverGate(swap, id, "lock_sol");
        if (handoverGate.reasons.length > 0) {
          const codes = handoverGate.reasons.map((r) => r.code).join(",");
          persistPatch(id, { last_step: "waiting_handover", last_error: null });
          return {
            swapId: id,
            action: "waiting_handover",
            reasons: handoverGate.reasons,
            reason: codes,
          };
        }
        const solRpcCheck = checkRpcUsable(swap, rpcCfg, { requireNoid: false, requireSol: true });
        if (!solRpcCheck.ok) {
          return { swapId: id, action: "waiting_rpc", reason: solRpcCheck.reason };
        }
        if (!runDepositPlanFn) {
          return latchNeedsYou(id, "Deposit planner unavailable before lock", "lock_plan_unavailable");
        }
        let plan;
        try {
          plan = await runDepositPlanFn(swap, rpcCfg);
        } catch (err) {
          rt.last_error = scrubErrorText(err, rpcCfg);
          return { swapId: id, action: "deposit_plan_error", error: rt.last_error };
        }
        if (plan && plan.escrow_already_locked === true) {
          persistPatch(id, { last_step: "waiting_lock_sync", last_error: null });
          return { swapId: id, action: "waiting_lock_sync" };
        }
        if (!plan || plan.ready !== true) {
          persistPatch(id, { last_step: "waiting_deposit", last_error: null });
          return { swapId: id, action: "waiting_deposit", plan };
        }
        return await executeGuardedAction(swap, "lock", rpcCfg, record);
      }

      // ---- Step 3: Alice claim (dry-run then send) ----
      if (
        swap.role === "alice" &&
        nextKind !== "refund_noid" &&
        tickActionKind !== "refund_noid" &&
        (swap.phase === "sol_locked" || nextKind === "claim")
      ) {
        if (sentActions.has("claim")) {
          return { swapId: id, action: "waiting_confirmation", pending_action: "claim" };
        }
        const solRpcCheck = checkRpcUsable(swap, rpcCfg, { requireNoid: false, requireSol: true });
        if (!solRpcCheck.ok) {
          return { swapId: id, action: "waiting_rpc", reason: solRpcCheck.reason };
        }
        return await executeGuardedAction(swap, "claim", rpcCfg, record);
      }

      // ---- Step 3B: Alice refund_noid (managed Parano1d swap wallet at or past deadline D) ----
      const aliceRefundDue =
        nextKind === "refund_noid" ||
        tickActionKind === "refund_noid" ||
        (swap.phase !== "sol_locked" &&
          observedNoidTip !== null &&
          Number.isSafeInteger(swap.deadlineHeight) &&
          observedNoidTip + 1 >= swap.deadlineHeight);
      if (
        swap.role === "alice" &&
        swap.hasNoidWallet === true &&
        (swap.phase === "noid_funded" || swap.phase === "sol_locked" || swap.phase === "sol_claimed") &&
        aliceRefundDue
      ) {
        if (sentActions.has("refund_noid")) {
          if (!lastRefundTxid.get(id) && runNoidBalanceFn) {
            const noidRpcCheck = checkRpcUsable(swap, rpcCfg, { requireNoid: true, requireSol: false });
            if (noidRpcCheck.ok) {
              try {
                const balRaw = await runNoidBalanceFn(swap, rpcCfg);
                const pendTxid = extractPendingRecoverTxid(balRaw);
                if (pendTxid) {
                  lastRefundTxid.set(id, pendTxid);
                  persistPatch(id, { refund_noid_txid: pendTxid });
                }
              } catch {
                /* best-effort lookup only */
              }
            }
          }
          return { swapId: id, action: "waiting_confirmation", pending_action: "refund_noid" };
        }
        const noidRpcCheck = checkRpcUsable(swap, rpcCfg, { requireNoid: true, requireSol: false });
        if (!noidRpcCheck.ok) {
          return { swapId: id, action: "waiting_rpc", reason: noidRpcCheck.reason };
        }
        return await executeGuardedAction(swap, "refund_noid", rpcCfg, record);
      }

      // ---- Step 4: Bob claim_noid (no Parano1d wallet required — dry-run then send) ----
      if (
        swap.role === "bob" &&
        swap.phase === "sol_claimed" &&
        swap.hasRevealedSecret === true
      ) {
        if (sentActions.has("claim_noid")) {
          return { swapId: id, action: "waiting_confirmation", pending_action: "claim_noid" };
        }
        const noidRpcCheck = checkRpcUsable(swap, rpcCfg, { requireNoid: true, requireSol: false });
        if (!noidRpcCheck.ok) {
          return { swapId: id, action: "waiting_rpc", reason: noidRpcCheck.reason };
        }
        return await executeGuardedAction(swap, "claim_noid", rpcCfg, record);
      }

      return { swapId: id, action: "wait", phase: swap.phase };
    } finally {
      inFlight.delete(id);
    }
  }

  async function stepAll() {
    const rawList = await listSwapsFn();
    const swaps = Array.isArray(rawList)
      ? rawList
      : rawList && Array.isArray(rawList.swaps)
        ? rawList.swaps
        : [];
    const results = [];
    for (const item of swaps) {
      if (!item || typeof item !== "object" || item.error || typeof item.id !== "string") continue;
      if (!SWAP_ID_RE.test(item.id)) continue;
      // Seed terminal swaps on first sight without running unnecessary work unless armed for auto-sweep.
      if (!lastKnownPhase.has(item.id)) {
        lastKnownPhase.set(item.id, item.phase);
      }
      if (SOL_TERMINAL_PHASES.has(item.phase)) {
        const apFile = readApprovalFile(solDir, item.id, fsMod);
        if (!apFile.exists || !apFile.value || apFile.value.armed !== true) {
          continue;
        }
      }
      const res = await stepSwap(item.id);
      results.push(res);
    }
    return results;
  }

  function start() {
    if (timer !== null) return;
    timer = setInterval(() => {
      stepAll().catch(() => {});
    }, intervalMs);
    if (typeof timer.unref === "function") timer.unref();
  }

  function stop() {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }

  function isRunning() {
    return timer !== null;
  }

  function isInFlight(swapId) {
    let id;
    try {
      id = validateSwapId(swapId);
    } catch {
      return false;
    }
    return inFlight.has(id);
  }

  function isArmed(swapId) {
    let id;
    try {
      id = validateSwapId(swapId);
    } catch {
      return false;
    }
    const fileRes = readApprovalFile(solDir, id, fsMod);
    return Boolean(fileRes.exists && fileRes.value && fileRes.value.armed === true);
  }

  async function withSwapLock(swapId, fn) {
    const id = validateSwapId(swapId);
    if (typeof fn !== "function") {
      throw apError("withSwapLock callback must be a function", { status: 500 });
    }
    if (inFlight.has(id)) {
      return {
        ok: false,
        busy: true,
        code: "swap_busy",
        error: "A Solana swap operation is already running for this swap.",
      };
    }
    inFlight.add(id);
    try {
      return await fn();
    } finally {
      inFlight.delete(id);
    }
  }

  return {
    arm,
    disarm,
    revokeUnstarted,
    clearNeedsYou,
    status,
    stepSwap,
    stepAll,
    start,
    stop,
    isRunning,
    isInFlight,
    isArmed,
    withSwapLock,
    computeSolTermsDigest: (swap, extra) =>
      computeSolTermsDigest(swap, { liveJsPath, fs: fsMod, ...(extra || {}) }),
    requiredSolStatements,
    expectedSolTypedAmount,
  };
}

module.exports = {
  createSolAutopilot,
  computeSolTermsDigest,
  requiredSolStatements,
  expectedSolTypedAmount,
  typedSolAmountMatches,
  validateSweepTo,
  SOL_AUTOPILOT_VERSION,
  SOL_STATEMENTS,
  DEFAULT_INTERVAL_MS,
};
