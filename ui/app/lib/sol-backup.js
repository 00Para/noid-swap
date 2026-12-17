"use strict";
/*
 * Solana swap and offer `.no1dbackup` payload builder and fail-closed restorer.
 *
 * Pure Node.js built-ins only (no Electron import, no child-process spawns, no secret decryption).
 *
 * Security invariants:
 *   - Never decrypts, logs, or exposes any Solana private key, sealed key ciphertext, or passphrase.
 *   - Uses the exact canonical vault `run_id = solBackupRunId(swapName)` matching
 *     `ui/app/server.js:solVaultRunId`, `desktop/tools/recovery.js:solPassphraseOf`, and
 *     `desktop/lib/backupfile.js:solBackupRunId` byte-for-byte.
 *   - Never follows symlinks (`lstatSync` + `realpathSync` containment checks on dirs and files).
 *   - Never allows path traversal, subdirectories, or unlisted filenames.
 *   - Never overwrites existing swap or offer files on restore: fails closed with
 *     `{ ok: false, code: "already_exists", error }` BEFORE writing anything.
 *   - Two-phase atomic writes (`.tmp.<hex>` mode `0o600` + `fsyncSync` + `renameSync`) and
 *     zero-fills temporary buffers after use.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const SOL_SWAP_KIND = "no1d-sol-swap-backup";
const SOL_OFFER_KIND = "no1d-sol-offer-backup";
const SOL_PROFILES = Object.freeze(["sol-mainnet", "sol-devnet", "sol-rehearsal"]);
const SOL_ROLES = Object.freeze(["alice", "bob"]);

const MAX_FILE_BYTES = 512 * 1024;
const DEFAULT_VERSION = "0.5.0";

const SWAP_ID_STEM_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const OFFER_ID_RE = /^[0-9a-f]{32}$/;
const RUN_ID_RE = /^[0-9a-f]{32}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const PHASE_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const VERSION_RE = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})$/;
const UTC_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const B64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const OFFER_FILE = "offer.json";
const KEY_FILE = "sol-key.json";
const OFFER_POST_FILE = "offer-post.json";

const SOL_SWAP_ALICE_ONLY_SUFFIXES = Object.freeze([
  ".sol.json.wallet-fund.json",
  ".sol.json.wallet-recover.json",
  ".sol.json.wallet-sweep.json",
]);

const SOL_SWAP_COMMON_SUFFIXES = Object.freeze([
  ".sol.json",
  ".sol.json.solkey.json",
  ".sol.handover.json",
  ".bundle.json",
]);

const SOL_SWAP_CANDIDATE_SUFFIXES = Object.freeze([
  ...SOL_SWAP_COMMON_SUFFIXES,
  ...SOL_SWAP_ALICE_ONLY_SUFFIXES,
]);

const SOL_OFFER_CANDIDATE_FILES = Object.freeze([
  OFFER_FILE,
  KEY_FILE,
  OFFER_POST_FILE,
]);
const SOL_OFFER_CANDIDATE_SET = new Set(SOL_OFFER_CANDIDATE_FILES);

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function isValidSwapStem(stem) {
  if (typeof stem !== "string" || !SWAP_ID_STEM_RE.test(stem)) return false;
  if (stem === "." || stem === ".." || stem.includes("..")) return false;
  if (stem.toLowerCase().endsWith(".json")) return false;
  return true;
}

function swapNameOfOffer(offerId) {
  if (typeof offerId !== "string" || !OFFER_ID_RE.test(offerId)) {
    throw new Error("Invalid Solana offer id");
  }
  return `offer-${offerId.slice(0, 12)}`;
}

/**
 * Canonical 32-hex vault `run_id` for a Solana swap or offer name.
 * Matches `ui/app/server.js:solVaultRunId`, `desktop/tools/recovery.js:solPassphraseOf`,
 * and `desktop/lib/backupfile.js:solBackupRunId` byte-for-byte.
 */
function solBackupRunId(swapName) {
  if (typeof swapName !== "string" || !swapName) {
    throw new Error("Invalid Solana swap name");
  }
  const stem = swapName.endsWith(".sol.json") ? swapName.slice(0, -".sol.json".length) : swapName;
  if (!isValidSwapStem(stem)) {
    throw new Error("Invalid Solana swap name");
  }
  if (RUN_ID_RE.test(stem)) return stem;
  return crypto.createHash("sha256").update(`no1d-swap/sol/v1\0${stem}`).digest("hex").slice(0, 32);
}

function solSwapCandidateSuffixesForRole(role) {
  if (role === "alice") return SOL_SWAP_CANDIDATE_SUFFIXES;
  if (role === "bob") return SOL_SWAP_COMMON_SUFFIXES;
  throw new Error("Invalid Solana swap role");
}

function isSolSwapAliceOnlyFilename(name, swapName) {
  if (typeof name !== "string" || !name || !isValidSwapStem(swapName)) return false;
  if (name.includes("/") || name.includes("\\") || name.includes("\0") || name.includes("..") || /^[A-Za-z]:/.test(name)) return false;
  if (path.basename(name) !== name) return false;
  return SOL_SWAP_ALICE_ONLY_SUFFIXES.some((s) => name === `${swapName}${s}`);
}

function isAllowedSolSwapFilename(name, swapName, role) {
  if (typeof name !== "string" || !name || !isValidSwapStem(swapName)) return false;
  if (name.includes("/") || name.includes("\\") || name.includes("\0") || name.includes("..") || /^[A-Za-z]:/.test(name)) return false;
  if (path.basename(name) !== name) return false;
  if (role !== undefined && role !== "alice" && isSolSwapAliceOnlyFilename(name, swapName)) return false;
  return SOL_SWAP_CANDIDATE_SUFFIXES.some((s) => name === `${swapName}${s}`);
}

function isAllowedSolOfferFilename(name) {
  if (typeof name !== "string" || !name) return false;
  if (name.includes("/") || name.includes("\\") || name.includes("\0") || name.includes("..") || /^[A-Za-z]:/.test(name)) return false;
  if (path.basename(name) !== name) return false;
  return SOL_OFFER_CANDIDATE_SET.has(name);
}

function normalizeVersion(version) {
  const v = version === undefined || version === null || version === "" ? DEFAULT_VERSION : version;
  if (typeof v !== "string" || !VERSION_RE.test(v)) {
    throw new Error("version must be a valid x.y.z version string");
  }
  return v;
}

function normalizeSeq(seq) {
  const s = seq === undefined || seq === null ? 1 : seq;
  if (!Number.isSafeInteger(s) || s < 0) {
    throw new Error("seq must be a non-negative safe integer");
  }
  return s;
}

function formatMadeAt(now) {
  if (typeof now === "string") {
    if (!UTC_ISO_RE.test(now) || Number.isNaN(Date.parse(now))) {
      throw new Error("now must be a valid UTC ISO timestamp");
    }
    return now;
  }
  const ms = typeof now === "function" ? now() : typeof now === "number" ? now : Date.now();
  if (!Number.isFinite(ms)) {
    throw new Error("now must produce a valid timestamp");
  }
  return new Date(ms).toISOString();
}

function assertPlainDirectory(dirPath, label, fsm = fs) {
  if (typeof dirPath !== "string" || dirPath.trim() === "" || dirPath.includes("\0")) {
    throw new Error(`${label} must be a valid directory path`);
  }
  const resolved = path.resolve(dirPath);
  let st;
  try {
    st = fsm.lstatSync(resolved);
  } catch (e) {
    if (e && e.code === "ENOENT") {
      throw new Error(`${label} does not exist`);
    }
    throw new Error(`${label} cannot be inspected`);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`${label} must be a plain non-symlink directory`);
  }
  return fsm.realpathSync(resolved);
}

function readCandidateFile(realDir, filename, { required = false, maxBytes = MAX_FILE_BYTES, fs: fsm = fs } = {}) {
  if (typeof filename !== "string" || !filename || filename.includes("/") || filename.includes("\\") || filename.includes("\0") || filename.includes("..") || path.basename(filename) !== filename) {
    throw new Error(`Invalid candidate filename: ${String(filename)}`);
  }
  const abs = path.join(realDir, filename);
  if (path.dirname(abs) !== realDir) {
    throw new Error(`Candidate file path escapes directory: ${filename}`);
  }
  let st;
  try {
    st = fsm.lstatSync(abs);
  } catch (e) {
    if (e && e.code === "ENOENT") {
      if (required) throw new Error(`Required Solana backup file not found: ${filename}`);
      return null;
    }
    throw new Error(`Unable to inspect file: ${filename}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing symlink or non-regular file: ${filename}`);
  }
  if (st.size === 0) {
    throw new Error(`Refusing empty file: ${filename}`);
  }
  if (st.size > maxBytes) {
    throw new Error(`File exceeds maximum allowed backup size (${maxBytes} bytes): ${filename}`);
  }
  const realTarget = fsm.realpathSync(abs);
  if (path.dirname(realTarget) !== realDir) {
    throw new Error(`Resolved file path escapes directory: ${filename}`);
  }
  const bytes = fsm.readFileSync(realTarget);
  if (bytes.length === 0 || bytes.length > maxBytes) {
    bytes.fill(0);
    throw new Error(`File size out of bounds after read: ${filename}`);
  }
  return bytes;
}

function encodeEntryAndZero(relPath, bytes) {
  try {
    return {
      path: relPath,
      sha256: sha256Hex(bytes),
      b64: bytes.toString("base64"),
    };
  } finally {
    bytes.fill(0);
  }
}

/**
 * Builds a validated Solana swap backup payload ready for `program.sealBackup(runId, payload)`.
 * Reads ONLY allowlisted files for `swapId` inside `solDir`, refuses symlinks and oversized files,
 * and never decrypts or exposes any sealed Solana key or swap secret.
 */
function buildSolSwapBackupPayload({ solDir, swapId, version, seq, now, fs: fsm = fs } = {}) {
  if (!isValidSwapStem(swapId)) {
    throw new Error("swapId must be a valid Solana swap stem without '..' or path separators");
  }
  const realDir = assertPlainDirectory(solDir, "solDir", fsm);
  const madeBy = normalizeVersion(version);
  const madeAt = formatMadeAt(now);
  const seqNum = normalizeSeq(seq);

  // Read order (matching ETH backupset.js): read SendRecord sidecars FIRST and <id>.sol.json LAST
  // so a phase never appears in a backup without the SendRecord written before it.
  // Alice-only SendRecord sidecars are only packed when role === "alice" and are zeroed/discarded for Bob.
  const preReadAliceSidecars = [];
  const preReadCommonSidecars = [];
  let primaryBytes = null;

  try {
    for (const suffix of SOL_SWAP_ALICE_ONLY_SUFFIXES) {
      const candidateName = `${swapId}${suffix}`;
      try {
        const bytes = readCandidateFile(realDir, candidateName, { required: false, maxBytes: MAX_FILE_BYTES, fs: fsm });
        if (bytes !== null) {
          preReadAliceSidecars.push({ name: candidateName, bytes, error: null });
        }
      } catch (err) {
        // Defer error until swap role is confirmed: only Alice swaps include SendRecord sidecars.
        preReadAliceSidecars.push({ name: candidateName, bytes: null, error: err });
      }
    }

    for (const suffix of SOL_SWAP_COMMON_SUFFIXES.slice(1)) {
      const candidateName = `${swapId}${suffix}`;
      const bytes = readCandidateFile(realDir, candidateName, { required: false, maxBytes: MAX_FILE_BYTES, fs: fsm });
      if (bytes !== null) {
        preReadCommonSidecars.push({ name: candidateName, bytes });
      }
    }

    const primaryName = `${swapId}.sol.json`;
    primaryBytes = readCandidateFile(realDir, primaryName, { required: true, maxBytes: MAX_FILE_BYTES, fs: fsm });

    let swapObj;
    try {
      swapObj = JSON.parse(primaryBytes.toString("utf8"));
    } catch {
      throw new Error(`Invalid JSON in Solana swap file: ${primaryName}`);
    }
    if (!swapObj || typeof swapObj !== "object" || Array.isArray(swapObj)) {
      throw new Error(`Solana swap file must be a JSON object: ${primaryName}`);
    }
    if (swapObj.chain !== undefined && swapObj.chain !== "solana") {
      throw new Error(`Swap file is not a Solana swap: ${primaryName}`);
    }
    const role = swapObj.role;
    if (!SOL_ROLES.includes(role)) {
      throw new Error(`Solana swap file has invalid or missing role: ${primaryName}`);
    }
    const profile =
      (swapObj.public && typeof swapObj.public === "object" && swapObj.public.sol && typeof swapObj.public.sol === "object" && typeof swapObj.public.sol.profile === "string"
        ? swapObj.public.sol.profile
        : typeof swapObj.profile === "string"
          ? swapObj.profile
          : null);
    if (!profile || !SOL_PROFILES.includes(profile)) {
      throw new Error(`Solana swap file has invalid or missing profile: ${primaryName}`);
    }
    const phase =
      typeof swapObj.phase === "string" && swapObj.phase
        ? swapObj.phase
        : typeof swapObj.state === "string" && swapObj.state
          ? swapObj.state
          : null;
    if (!phase || !PHASE_RE.test(phase)) {
      throw new Error(`Solana swap file has invalid or missing phase: ${primaryName}`);
    }

    const primaryEntry = encodeEntryAndZero(primaryName, primaryBytes);
    primaryBytes = null;

    const files = [primaryEntry];
    for (const item of preReadCommonSidecars) {
      files.push(encodeEntryAndZero(item.name, item.bytes));
      item.bytes = null;
    }

    if (role === "alice") {
      for (const item of preReadAliceSidecars) {
        if (item.error) throw item.error;
        if (item.bytes !== null) {
          files.push(encodeEntryAndZero(item.name, item.bytes));
          item.bytes = null;
        }
      }
    }

    const fileHashes = files
      .map((f) => [f.path, f.sha256])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const safetyDigest = sha256Hex(
      Buffer.from(
        JSON.stringify({
          v: 1,
          kind: SOL_SWAP_KIND,
          swap_name: swapId,
          role,
          profile,
          phase,
          files: fileHashes,
        }),
        "utf8",
      ),
    );

    const runId = solBackupRunId(swapId);
    const payload = {
      kind: SOL_SWAP_KIND,
      madeBy,
      madeAt,
      seq: seqNum,
      runId,
      swapName: swapId,
      role,
      profile,
      chainId: 0,
      phase,
      safetyDigest,
      files,
    };

    return { runId, payload };
  } finally {
    if (Buffer.isBuffer(primaryBytes)) primaryBytes.fill(0);
    for (const item of preReadCommonSidecars) {
      if (item && Buffer.isBuffer(item.bytes)) item.bytes.fill(0);
    }
    for (const item of preReadAliceSidecars) {
      if (item && Buffer.isBuffer(item.bytes)) item.bytes.fill(0);
    }
  }
}

/**
 * Builds a validated Solana offer backup payload ready for `program.sealBackup(runId, payload)`.
 * Reads `offer.json`, `sol-key.json` (both required), and optional `offer-post.json` inside
 * `<solOffersDir>/<offerId>`, refusing symlinks and never exposing sealed key contents.
 */
function buildSolOfferBackupPayload({ solOffersDir, offerId, version, seq, now, fs: fsm = fs } = {}) {
  if (typeof offerId !== "string" || !OFFER_ID_RE.test(offerId)) {
    throw new Error("offerId must be 32 lower-case hexadecimal characters");
  }
  const realRoot = assertPlainDirectory(solOffersDir, "solOffersDir", fsm);
  const offerDirCandidate = path.join(realRoot, offerId);
  if (path.dirname(offerDirCandidate) !== realRoot) {
    throw new Error("offerId path escapes solOffersDir");
  }
  const realOfferDir = assertPlainDirectory(offerDirCandidate, "offerDir", fsm);
  if (path.dirname(realOfferDir) !== realRoot) {
    throw new Error("Resolved offer directory escapes solOffersDir");
  }

  const madeBy = normalizeVersion(version);
  const madeAt = formatMadeAt(now);
  const seqNum = normalizeSeq(seq);

  const offerBytes = readCandidateFile(realOfferDir, OFFER_FILE, { required: true, maxBytes: MAX_FILE_BYTES, fs: fsm });
  let offerEntry;
  try {
    let offerObj;
    try {
      offerObj = JSON.parse(offerBytes.toString("utf8"));
    } catch {
      throw new Error("Invalid JSON in offer.json");
    }
    if (!offerObj || typeof offerObj !== "object" || Array.isArray(offerObj)) {
      throw new Error("offer.json must be a JSON object");
    }
    if (offerObj.v !== 1 || offerObj.id !== offerId) {
      throw new Error("offer.json header does not match offerId");
    }
    offerEntry = {
      path: OFFER_FILE,
      sha256: sha256Hex(offerBytes),
      b64: offerBytes.toString("base64"),
    };
  } finally {
    offerBytes.fill(0);
  }

  const keyBytes = readCandidateFile(realOfferDir, KEY_FILE, { required: true, maxBytes: MAX_FILE_BYTES, fs: fsm });
  let keyEntry;
  try {
    let keyObj;
    try {
      keyObj = JSON.parse(keyBytes.toString("utf8"));
    } catch {
      throw new Error("Invalid JSON in sol-key.json");
    }
    if (!keyObj || typeof keyObj !== "object" || Array.isArray(keyObj)) {
      throw new Error("sol-key.json must be a JSON object");
    }
    keyEntry = {
      path: KEY_FILE,
      sha256: sha256Hex(keyBytes),
      b64: keyBytes.toString("base64"),
    };
  } finally {
    keyBytes.fill(0);
  }

  const files = [offerEntry, keyEntry];
  const postBytes = readCandidateFile(realOfferDir, OFFER_POST_FILE, { required: false, maxBytes: MAX_FILE_BYTES, fs: fsm });
  if (postBytes !== null) {
    files.push(encodeEntryAndZero(OFFER_POST_FILE, postBytes));
  }

  const swapName = swapNameOfOffer(offerId);
  const runId = solBackupRunId(swapName);
  const fileHashes = files
    .map((f) => [f.path, f.sha256])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const safetyDigest = sha256Hex(
    Buffer.from(
      JSON.stringify({
        v: 1,
        kind: SOL_OFFER_KIND,
        offer_id: offerId,
        swap_name: swapName,
        profile: "sol-mainnet",
        files: fileHashes,
      }),
      "utf8",
    ),
  );

  const payload = {
    kind: SOL_OFFER_KIND,
    madeBy,
    madeAt,
    seq: seqNum,
    runId,
    offerId,
    swapName,
    profile: "sol-mainnet",
    chainId: 0,
    safetyDigest,
    files,
  };

  return { runId, payload };
}

function ensurePlainTargetDir(dirPath, makeDirFn, fsm) {
  if (typeof dirPath !== "string" || dirPath.trim() === "" || dirPath.includes("\0")) {
    return { ok: false, code: "invalid_target", error: "Target directory path is required." };
  }
  const resolved = path.resolve(dirPath);
  let st = null;
  try {
    st = fsm.lstatSync(resolved);
  } catch (e) {
    if (!e || e.code !== "ENOENT") {
      return { ok: false, code: "io_error", error: "Unable to inspect target directory." };
    }
  }
  if (st !== null) {
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: false, code: "symlink_refused", error: "Refusing symlink or non-directory restore target." };
    }
    return { ok: true, realDir: fsm.realpathSync(resolved), created: false };
  }
  try {
    makeDirFn(resolved);
  } catch {
    return { ok: false, code: "io_error", error: "Unable to create target directory." };
  }
  try {
    st = fsm.lstatSync(resolved);
  } catch {
    return { ok: false, code: "io_error", error: "Unable to verify created target directory." };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return { ok: false, code: "symlink_refused", error: "Created target directory is not a plain directory." };
  }
  return { ok: true, realDir: fsm.realpathSync(resolved), created: true };
}

function decodeAndVerifyEntry(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return { ok: false, code: "invalid_backup", error: "Backup file entry is malformed." };
  }
  if (typeof entry.sha256 !== "string" || !HEX64_RE.test(entry.sha256)) {
    return { ok: false, code: "invalid_backup", error: "Backup file entry has invalid SHA-256 digest." };
  }
  let buf = null;
  if (Buffer.isBuffer(entry.bytes)) {
    if (typeof entry.b64 === "string") {
      if (!B64_RE.test(entry.b64) || entry.bytes.toString("base64") !== entry.b64) {
        return { ok: false, code: "sha256_mismatch", error: "Backup entry bytes disagree with base64 encoding." };
      }
    }
    buf = Buffer.from(entry.bytes);
  } else if (typeof entry.b64 === "string") {
    if (!B64_RE.test(entry.b64)) {
      return { ok: false, code: "invalid_backup", error: "Backup entry has invalid base64 data." };
    }
    buf = Buffer.from(entry.b64, "base64");
    if (buf.toString("base64") !== entry.b64) {
      buf.fill(0);
      return { ok: false, code: "invalid_backup", error: "Backup entry base64 is non-canonical." };
    }
  } else {
    return { ok: false, code: "invalid_backup", error: "Backup entry is missing file bytes." };
  }

  if (buf.length === 0 || buf.length > MAX_FILE_BYTES) {
    buf.fill(0);
    return { ok: false, code: "invalid_backup", error: "Backup file entry size is out of bounds." };
  }
  const actualSha = sha256Hex(buf);
  if (!crypto.timingSafeEqual(Buffer.from(actualSha, "hex"), Buffer.from(entry.sha256, "hex"))) {
    buf.fill(0);
    return { ok: false, code: "sha256_mismatch", error: `SHA-256 verification failed for ${entry.path}.` };
  }
  return { ok: true, buf };
}

function writeTempAtomic(realDir, filename, buf, fsm) {
  const tmpName = `.${filename}.tmp.${crypto.randomBytes(6).toString("hex")}`;
  const tmpPath = path.join(realDir, tmpName);
  if (path.dirname(tmpPath) !== realDir) {
    throw new Error("Temp path escapes target directory");
  }
  let fd = null;
  try {
    fd = fsm.openSync(tmpPath, "wx", 0o600);
    let offset = 0;
    while (offset < buf.length) {
      offset += fsm.writeSync(fd, buf, offset, buf.length - offset);
    }
    if (typeof fsm.fsyncSync === "function") fsm.fsyncSync(fd);
    fsm.closeSync(fd);
    fd = null;
    return tmpPath;
  } catch (e) {
    if (fd !== null) {
      try {
        fsm.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    try {
      fsm.unlinkSync(tmpPath);
    } catch {
      /* ignore */
    }
    throw e;
  }
}

/**
 * Restores a validated Solana swap or offer backup without ever overwriting existing files.
 * Returns `{ ok: true, kind, swap_name, offer_id, files }` on success (zero keys/secrets),
 * or `{ ok: false, code, error }` on any refusal.
 */
function restoreSolBackup({ parsed, solDir, solOffersDir, makeOwnerOnlyDir, fs: fsm = fs } = {}) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, code: "invalid_backup", error: "Parsed backup payload is required." };
  }
  const kind = parsed.kind;
  if (kind !== SOL_SWAP_KIND && kind !== SOL_OFFER_KIND) {
    return { ok: false, code: "invalid_kind", error: "Backup is not a Solana swap or offer backup." };
  }
  if (!isValidSwapStem(parsed.swap_name)) {
    return { ok: false, code: "invalid_backup", error: "Backup has invalid swap_name." };
  }
  if (typeof parsed.run_id !== "string" || !RUN_ID_RE.test(parsed.run_id)) {
    return { ok: false, code: "invalid_backup", error: "Backup has invalid run_id." };
  }

  let expectedRunId;
  try {
    expectedRunId = solBackupRunId(parsed.swap_name);
  } catch {
    return { ok: false, code: "invalid_backup", error: "Backup has invalid swap_name." };
  }
  if (expectedRunId !== parsed.run_id) {
    return { ok: false, code: "run_id_mismatch", error: "Backup run_id does not match swap_name." };
  }

  let offerId = null;
  if (kind === SOL_OFFER_KIND) {
    if (typeof parsed.offer_id !== "string" || !OFFER_ID_RE.test(parsed.offer_id)) {
      return { ok: false, code: "invalid_backup", error: "Offer backup has invalid offer_id." };
    }
    offerId = parsed.offer_id;
    if (parsed.swap_name !== `offer-${offerId.slice(0, 12)}`) {
      return { ok: false, code: "run_id_mismatch", error: "Offer backup swap_name does not match offer_id." };
    }
    if (parsed.profile !== "sol-mainnet") {
      return { ok: false, code: "invalid_backup", error: "Offer backup must use sol-mainnet profile." };
    }
  } else {
    if (!SOL_PROFILES.includes(parsed.profile)) {
      return { ok: false, code: "invalid_backup", error: "Swap backup has invalid Solana profile." };
    }
    if (!SOL_ROLES.includes(parsed.role)) {
      return { ok: false, code: "invalid_backup", error: "Swap backup has invalid role." };
    }
  }

  if (parsed.chain_id !== 0) {
    return { ok: false, code: "invalid_backup", error: "Solana backup chain_id must be 0." };
  }
  if (typeof parsed.safety_digest !== "string" || !HEX64_RE.test(parsed.safety_digest)) {
    return { ok: false, code: "invalid_backup", error: "Backup has invalid safety_digest." };
  }
  if (!Array.isArray(parsed.files) || parsed.files.length === 0) {
    return { ok: false, code: "invalid_backup", error: "Backup contains no files." };
  }

  // Validate allowlist, duplicates, required files, and SHA-256 of EVERY file BEFORE touching disk.
  const decoded = [];
  const seen = new Set();
  const cleanupDecoded = () => {
    for (const d of decoded) {
      if (d && Buffer.isBuffer(d.buf)) d.buf.fill(0);
    }
  };

  try {
    for (const entry of parsed.files) {
      const name = entry && entry.path;
      const allowed =
        kind === SOL_SWAP_KIND
          ? isAllowedSolSwapFilename(name, parsed.swap_name, parsed.role)
          : isAllowedSolOfferFilename(name);
      if (!allowed) {
        return { ok: false, code: "disallowed_path", error: "Backup contains a disallowed file path." };
      }
      if (seen.has(name)) {
        return { ok: false, code: "invalid_backup", error: `Backup contains duplicate file entry: ${name}.` };
      }
      seen.add(name);
      const dec = decodeAndVerifyEntry(entry);
      if (!dec.ok) return dec;
      decoded.push({ path: name, buf: dec.buf });
    }

    if (kind === SOL_SWAP_KIND) {
      if (!seen.has(`${parsed.swap_name}.sol.json`)) {
        return { ok: false, code: "invalid_backup", error: `Swap backup is missing ${parsed.swap_name}.sol.json.` };
      }
    } else {
      if (!seen.has(OFFER_FILE) || !seen.has(KEY_FILE)) {
        return { ok: false, code: "invalid_backup", error: "Offer backup is missing required offer.json or sol-key.json." };
      }
    }

    const makeDirFn =
      typeof makeOwnerOnlyDir === "function"
        ? (d) => makeOwnerOnlyDir(d)
        : (d) => fsm.mkdirSync(d, { recursive: true, mode: 0o700 });

    let realTargetDir;
    let createdOfferDir = null;
    if (kind === SOL_SWAP_KIND) {
      const dirCheck = ensurePlainTargetDir(solDir, makeDirFn, fsm);
      if (!dirCheck.ok) return dirCheck;
      realTargetDir = dirCheck.realDir;
    } else {
      const rootCheck = ensurePlainTargetDir(solOffersDir, makeDirFn, fsm);
      if (!rootCheck.ok) return rootCheck;
      const offerDirPath = path.join(rootCheck.realDir, offerId);
      if (path.dirname(offerDirPath) !== rootCheck.realDir) {
        return { ok: false, code: "invalid_target", error: "Offer restore path escapes solOffersDir." };
      }
      const offerCheck = ensurePlainTargetDir(offerDirPath, makeDirFn, fsm);
      if (!offerCheck.ok) return offerCheck;
      if (path.dirname(offerCheck.realDir) !== rootCheck.realDir) {
        return { ok: false, code: "symlink_refused", error: "Resolved offer directory escapes solOffersDir." };
      }
      realTargetDir = offerCheck.realDir;
      if (offerCheck.created) createdOfferDir = offerCheck.realDir;
    }

    // Fail closed if ANY target file already exists (including regular files, dirs, live or dangling symlinks).
    const destinations = [];
    for (const item of decoded) {
      const dst = path.join(realTargetDir, item.path);
      if (path.dirname(dst) !== realTargetDir) {
        return { ok: false, code: "disallowed_path", error: `Restore path escapes target directory: ${item.path}.` };
      }
      let st = null;
      try {
        st = fsm.lstatSync(dst);
      } catch (e) {
        if (!e || e.code !== "ENOENT") {
          return { ok: false, code: "io_error", error: `Cannot inspect destination file: ${item.path}.` };
        }
      }
      if (st !== null) {
        return {
          ok: false,
          code: "already_exists",
          error: st.isSymbolicLink()
            ? `Refusing to overwrite symlink at ${item.path}.`
            : `Refusing to overwrite existing file: ${item.path}.`,
        };
      }
      destinations.push({ path: item.path, dst, buf: item.buf });
    }

    // Phase 1: write all temp files (mode 0o600, exclusive wx, fsync) before any rename.
    const staged = [];
    try {
      for (const item of destinations) {
        const tmpPath = writeTempAtomic(realTargetDir, item.path, item.buf, fsm);
        staged.push({ path: item.path, tmpPath, dst: item.dst });
      }

      // Phase 2: re-check non-existence immediately prior to rename so nothing can be clobbered.
      for (const item of staged) {
        let st = null;
        try {
          st = fsm.lstatSync(item.dst);
        } catch (e) {
          if (!e || e.code !== "ENOENT") {
            throw Object.assign(new Error(`Cannot inspect destination file: ${item.path}.`), { code: "io_error" });
          }
        }
        if (st !== null) {
          throw Object.assign(new Error(`Refusing to overwrite existing file: ${item.path}.`), { code: "already_exists" });
        }
      }

      // Phase 3: atomic rename of every staged file into place.
      for (const item of staged) {
        fsm.renameSync(item.tmpPath, item.dst);
        item.renamed = true;
      }
    } catch (e) {
      for (const item of staged) {
        if (!item.renamed) {
          try {
            fsm.unlinkSync(item.tmpPath);
          } catch {
            /* ignore */
          }
        }
      }
      if (createdOfferDir && staged.every((s) => !s.renamed)) {
        try {
          fsm.rmdirSync(createdOfferDir);
        } catch {
          /* ignore if non-empty */
        }
      }
      if (e && (e.code === "already_exists" || e.code === "io_error")) {
        return { ok: false, code: e.code, error: e.message };
      }
      return { ok: false, code: "io_error", error: "Failed to write restored Solana backup files." };
    }

    return {
      ok: true,
      kind,
      swap_name: parsed.swap_name,
      offer_id: offerId,
      files: destinations.map((d) => d.path),
    };
  } finally {
    cleanupDecoded();
  }
}

/** Zero-fills any decoded `bytes` Buffers inside a parsed backup payload once no longer needed. */
function zeroParsedBackup(parsed) {
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.files)) return;
  for (const ent of parsed.files) {
    if (ent && Buffer.isBuffer(ent.bytes)) ent.bytes.fill(0);
  }
}

module.exports = {
  SOL_SWAP_KIND,
  SOL_OFFER_KIND,
  SOL_PROFILES,
  SOL_SWAP_COMMON_SUFFIXES,
  SOL_SWAP_ALICE_ONLY_SUFFIXES,
  SOL_SWAP_CANDIDATE_SUFFIXES,
  SOL_OFFER_CANDIDATE_FILES,
  MAX_FILE_BYTES,
  OFFER_FILE,
  KEY_FILE,
  OFFER_POST_FILE,
  solBackupRunId,
  solSwapCandidateSuffixesForRole,
  swapNameOfOffer,
  buildSolSwapBackupPayload,
  buildSolOfferBackupPayload,
  restoreSolBackup,
  zeroParsedBackup,
};
