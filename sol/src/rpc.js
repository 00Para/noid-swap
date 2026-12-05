"use strict";

/**
 * Strict Dual-RPC Solana JSON-RPC Client (zero npm dependencies).
 *
 * Security invariants (fail-closed):
 * - Requires >= 2 distinct RPC endpoints by default (distinct host:port on non-localhost;
 *   unless `allowSingleRpc: true`).
 * - Redacts endpoint paths, queries, and credentials (`redactEndpointUrl`) in all logs,
 *   errors, and structured outputs.
 * - Mandatory Chain Identity Gate (`verifyCluster`): queries `getGenesisHash` on EVERY endpoint
 *   before any RPC operation and verifies exact match against the pinned cluster genesis hash.
 *   Never trusts URL substrings. Deduplicates concurrent initial verification via `_verifyPromise`.
 * - Program Immutability Gate (`verifyProgramImmutable`): verifies `owner == BPF_LOADER_UPGRADEABLE_ID`,
 *   `executable === true`, canonical `ProgramData` PDA derivation, `pdInfo.executable === false`,
 *   valid `\x7fELF` binary header at offset 45, and FAILS CLOSED on Mainnet if `upgradeAuthority !== null`.
 * - Dual-RPC consensus on `getConsensusClock` (with skipped-slot backoff), `getEscrowLock`
 *   (re-verifying `computeLockId` + canonical `vaultBump`), `getSplAccountState`,
 *   `getSplMintState`, `getBalance`, `getMinimumBalanceForRentExemption` (conservative `max`),
 *   and `getLatestBlockhash` (freshest-first + cross-RPC
 *   `isBlockhashValid` + `lastValidBlockHeight > currentBlockHeight`).
 * - Per-endpoint capped median (<= 150 samples/endpoint) in `getRecentPrioritizationFees`.
 * - Signature verification in `sendTransaction` against decoded `expectedSignature`.
 * - Hardened `confirmSignature` requiring strictly `err === null`, valid positive integer `slot`,
 *   and valid own-property `confirmationStatus`.
 */

const { decodePubkey, decodeSignature, encodePubkey, toPubkeyBuffer } = require("./base58");
const { findProgramAddressSync } = require("./ed25519");
const {
  BPF_LOADER_UPGRADEABLE_ID,
  BPF_LOADER_UPGRADEABLE_ID_B58,
  DEVNET_GENESIS_HASH,
  MAINNET_GENESIS_HASH,
  SPL_TOKEN_2022_PROGRAM_ID_B58,
  SPL_TOKEN_PROGRAM_ID_B58,
  SYSTEM_PROGRAM_ID_B58,
  UPGRADEABLE_PROGRAMDATA_HEADER_SIZE,
  computeLockId,
  decodeLockAccount,
  deriveEscrowPda,
  deriveVaultPda,
  parseSplMint,
  parseSplTokenAccount,
  parseUpgradeableLoaderProgram,
  parseUpgradeableLoaderProgramData,
  toBytes32,
  toU64BigInt,
} = require("./codec");
const { decodeTransaction } = require("./tx");

function nullProtoMap(entries) {
  return Object.freeze(Object.assign(Object.create(null), entries));
}

/**
 * Normalize an uninitialized 0-byte non-executable System-owned account (e.g. an attacker
 * pre-funding a future PDA or uncreated ATA with SOL dust) to `null` prior to consensus checks.
 */
function normalizeUninitializedSystemAccount(acct) {
  if (
    acct !== null &&
    acct.owner === SYSTEM_PROGRAM_ID_B58 &&
    acct.data.length === 0 &&
    !acct.executable
  ) {
    return null;
  }
  return acct;
}

const CLUSTER_CONFIG = nullProtoMap({
  "mainnet-beta": Object.freeze({
    cluster: "mainnet-beta",
    genesisHash: MAINNET_GENESIS_HASH,
    isMainnet: true,
  }),
  mainnet: Object.freeze({
    cluster: "mainnet-beta",
    genesisHash: MAINNET_GENESIS_HASH,
    isMainnet: true,
  }),
  devnet: Object.freeze({
    cluster: "devnet",
    genesisHash: DEVNET_GENESIS_HASH,
    isMainnet: false,
  }),
});

const COMMITMENT_RANK = nullProtoMap({
  processed: 1,
  confirmed: 2,
  finalized: 3,
});

const DEFAULT_MAX_SLOT_SKEW = 50;
const DEFAULT_MAX_TIME_SKEW_SECS = 30;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_PRIORITY_FEE_MICRO_LAMPORTS = 1_000n;
const DEFAULT_MAX_PRIORITY_FEE_MICRO_LAMPORTS = 500_000n;
const MAX_PRIORITY_FEE_SAMPLES_PER_ENDPOINT = 150;
const MAX_SKIPPED_SLOT_BACKOFF = 5;
const MAX_RENT_DATA_LEN = 10_485_760; // 10 MiB (Solana MAX_PERMITTED_DATA_LENGTH)

const SKIPPED_SLOT_RPC_CODES = Object.freeze(new Set([-32004, -32009]));
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]); // "\x7fELF"

function validateCommitment(commitment) {
  if (
    typeof commitment !== "string" ||
    !Object.prototype.hasOwnProperty.call(COMMITMENT_RANK, commitment)
  ) {
    throw new Error(
      `Invalid Solana commitment "${String(commitment)}": expected processed, confirmed, or finalized`
    );
  }
  return commitment;
}

/**
 * Strip path, query string, fragment, and userinfo credentials from an RPC endpoint URL
 * so API keys (e.g. `?api-key=...` or `/v2/<secret>`) NEVER appear in errors or stdout JSON.
 * @param {string} raw
 * @returns {string}
 */
function redactEndpointUrl(raw) {
  try {
    const u = new URL(String(raw));
    return `${u.protocol}//${u.host}`;
  } catch {
    return "<invalid-endpoint-url>";
  }
}

const SCHEME_URL_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
const FULL_SCHEME_URL_START_RE = /^[a-z][a-z0-9+.-]*:\/\/\S/i;

/**
 * Scrub full RPC URLs (paths, queries, credentials) from error/diagnostic text.
 * Runs scheme-URL regex scrubbing FIRST and then scrubs any remaining full `rawUrls`
 * entries longest-first so short prefixes like `"https://"` or `"://"` can NEVER clobber
 * longer URLs or produce `<invalid-endpoint-url>` leaks.
 * @param {unknown} text
 * @param {string[]} [rawUrls]
 * @returns {string}
 */
function scrubUrlText(text, rawUrls = []) {
  let out = typeof text === "string" ? text : String(text ?? "");

  // Pass 1: scrub any scheme URL (`https://`, `http://`, `wss://`, `ws://`, etc.) first.
  out = out.replace(SCHEME_URL_RE, (match) => {
    const m = match.match(/^(.*?)([),.;]+)$/);
    if (m && FULL_SCHEME_URL_START_RE.test(m[1])) {
      return `${redactEndpointUrl(m[1])}${m[2]}`;
    }
    return redactEndpointUrl(match);
  });

  // Pass 2: scrub any remaining full rawUrls longest-first (deduplicated) plus verbatim
  // sensitive query/userinfo components (length >= 4) without corrupting normal prose.
  if (Array.isArray(rawUrls) && rawUrls.length > 0) {
    const candidates = Array.from(
      new Set(
        rawUrls.filter(
          (raw) => typeof raw === "string" && FULL_SCHEME_URL_START_RE.test(raw)
        )
      )
    ).sort((a, b) => b.length - a.length);

    for (const raw of candidates) {
      out = out.split(raw).join(redactEndpointUrl(raw));
      try {
        const u = new URL(raw);
        if (u.username || u.password) {
          const userinfo = u.password
            ? `${u.username}:${u.password}@`
            : `${u.username}@`;
          if (userinfo.length >= 4) {
            out = out.split(userinfo).join("<redacted>@");
          }
        }
        if (u.search && u.search.length >= 4) {
          out = out.split(u.search).join("?<redacted>");
        }
      } catch {
        // Unparseable URL already replaced verbatim above.
      }
    }
  }

  return out;
}

function isLocalhostHostname(hostname) {
  const h = hostname.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1";
}

function endpointDistinctKey(raw) {
  const u = new URL(raw);
  const host = u.hostname.toLowerCase();
  const effectivePort = u.port || (u.protocol === "https:" ? "443" : "80");
  if (isLocalhostHostname(host)) {
    const normPath = u.pathname.replace(/\/+$/, "") || "/";
    return `${host}:${effectivePort}${normPath}`;
  }
  // On non-localhost endpoints, require distinct host:port so trailing slashes,
  // different paths, or query params (?a=1 vs ?a=2) on the same host are ALWAYS rejected.
  return `${host}:${effectivePort}`;
}

function validateEndpointUrl(raw, idx) {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new TypeError(`endpoints[${idx}] must be a non-empty URL string`);
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`endpoints[${idx}] is not a valid URL`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`endpoints[${idx}] must use http:// or https:// protocol`);
  }
  return raw;
}

const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * Strict RFC 4648 canonical Base64 decoder: rejects invalid syntax AND non-canonical padding bits.
 */
function decodeStrictBase64(str, label) {
  if (typeof str !== "string" || !STRICT_BASE64_RE.test(str)) {
    throw new Error(`Invalid base64 encoding for ${label}`);
  }
  const buf = Buffer.from(str, "base64");
  if (buf.toString("base64") !== str) {
    throw new Error(`Non-canonical base64 encoding for ${label}`);
  }
  return buf;
}

function normalizeBase64Tx(base64Tx) {
  if (base64Tx instanceof Uint8Array) {
    if (base64Tx.length === 0) {
      throw new Error("Transaction bytes cannot be empty");
    }
    return Buffer.from(base64Tx).toString("base64");
  }
  if (typeof base64Tx === "string") {
    const trimmed = base64Tx.trim();
    if (trimmed.length === 0) {
      throw new Error("Transaction must be a valid non-empty base64 string");
    }
    const buf = decodeStrictBase64(trimmed, "transaction");
    if (buf.length === 0) {
      throw new Error("Transaction bytes cannot be empty");
    }
    return trimmed;
  }
  throw new TypeError("Transaction must be a non-empty base64 string or Buffer");
}

function medianBigInt(sortedValues) {
  if (sortedValues.length === 0) return null;
  const mid = sortedValues.length >> 1;
  return sortedValues.length % 2 === 1
    ? sortedValues[mid]
    : (sortedValues[mid - 1] + sortedValues[mid]) / 2n;
}

/**
 * Awaited sleep timer — MUST remain referenced so standalone CLI polling (`confirmSignature`)
 * keeps the Node event loop alive across poll ticks.
 */
function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

class SolanaDualRpcClient {
  /**
   * @param {{
   *   endpoints: string[],
   *   cluster?: "mainnet-beta" | "mainnet" | "devnet",
   *   expectedGenesisHash?: string,
   *   allowSingleRpc?: boolean,
   *   fetchFn?: Function,
   *   timeoutMs?: number,
   *   maxSlotSkew?: number,
   *   maxTimeSkewSecs?: number,
   *   defaultPriorityFeeMicroLamports?: bigint | number,
   *   maxPriorityFeeMicroLamports?: bigint | number,
   * }} options
   */
  constructor(options = {}) {
    if (!options || typeof options !== "object") {
      throw new TypeError("SolanaDualRpcClient options must be an object");
    }

    const {
      endpoints,
      cluster = "mainnet-beta",
      expectedGenesisHash,
      allowSingleRpc = false,
      fetchFn = globalThis.fetch,
      timeoutMs = DEFAULT_TIMEOUT_MS,
      maxSlotSkew = DEFAULT_MAX_SLOT_SKEW,
      maxTimeSkewSecs = DEFAULT_MAX_TIME_SKEW_SECS,
      defaultPriorityFeeMicroLamports = DEFAULT_PRIORITY_FEE_MICRO_LAMPORTS,
      maxPriorityFeeMicroLamports = DEFAULT_MAX_PRIORITY_FEE_MICRO_LAMPORTS,
    } = options;

    if (!Array.isArray(endpoints) || endpoints.length === 0) {
      throw new Error("SolanaDualRpcClient requires an endpoints array");
    }
    if (!allowSingleRpc && endpoints.length < 2) {
      throw new Error(
        `SolanaDualRpcClient requires at least 2 independent RPC endpoints (got ${endpoints.length}); set allowSingleRpc: true only for single-endpoint rehearsals`
      );
    }

    const validatedEndpoints = endpoints.map(validateEndpointUrl);
    if (!allowSingleRpc) {
      const distinctKeys = new Set(validatedEndpoints.map(endpointDistinctKey));
      if (distinctKeys.size < 2 || distinctKeys.size !== validatedEndpoints.length) {
        throw new Error(
          "SolanaDualRpcClient requires distinct RPC endpoints (distinct host:port on non-localhost; duplicate/aliased endpoints refused)"
        );
      }
    }

    if (typeof fetchFn !== "function") {
      throw new TypeError("fetchFn must be a function");
    }

    const hasClusterPreset =
      typeof cluster === "string" &&
      Object.prototype.hasOwnProperty.call(CLUSTER_CONFIG, cluster);

    if (expectedGenesisHash !== undefined) {
      if (hasClusterPreset && CLUSTER_CONFIG[cluster].isMainnet) {
        throw new Error(
          "expectedGenesisHash override is forbidden on mainnet-beta: Mainnet genesis hash is strictly pinned"
        );
      }
      // Custom cluster override must still provide a valid 32-byte canonical Base58 genesis hash,
      // and must never impersonate Mainnet-Beta on a non-mainnet cluster.
      const canonicalGenesis = encodePubkey(decodePubkey(expectedGenesisHash));
      if (canonicalGenesis === MAINNET_GENESIS_HASH) {
        throw new Error(
          'expectedGenesisHash cannot be set to MAINNET_GENESIS_HASH on non-mainnet clusters; use cluster "mainnet-beta"'
        );
      }
      const preset = hasClusterPreset ? CLUSTER_CONFIG[cluster] : null;
      this.cluster = preset ? preset.cluster : String(cluster);
      this.expectedGenesisHash = canonicalGenesis;
      this.isMainnet = false;
    } else {
      if (!hasClusterPreset) {
        throw new Error(
          `Unknown Solana cluster "${String(cluster)}": expected "mainnet-beta" or "devnet"`
        );
      }
      const preset = CLUSTER_CONFIG[cluster];
      this.cluster = preset.cluster;
      this.expectedGenesisHash = preset.genesisHash;
      this.isMainnet = preset.isMainnet;
    }

    if (!Number.isInteger(maxSlotSkew) || maxSlotSkew < 0) {
      throw new RangeError("maxSlotSkew must be a non-negative integer");
    }
    if (!Number.isInteger(maxTimeSkewSecs) || maxTimeSkewSecs < 0) {
      throw new RangeError("maxTimeSkewSecs must be a non-negative integer");
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError("timeoutMs must be a positive integer");
    }

    this.endpoints = Object.freeze(validatedEndpoints);
    this.allowSingleRpc = Boolean(allowSingleRpc);
    this._fetchFn = fetchFn;
    this.timeoutMs = timeoutMs;
    this.maxSlotSkew = maxSlotSkew;
    this.maxTimeSkewSecs = maxTimeSkewSecs;
    this.defaultPriorityFeeMicroLamports = toU64BigInt(
      defaultPriorityFeeMicroLamports,
      "defaultPriorityFeeMicroLamports"
    );
    this.maxPriorityFeeMicroLamports = toU64BigInt(
      maxPriorityFeeMicroLamports,
      "maxPriorityFeeMicroLamports"
    );
    if (this.defaultPriorityFeeMicroLamports > this.maxPriorityFeeMicroLamports) {
      throw new RangeError(
        "defaultPriorityFeeMicroLamports cannot exceed maxPriorityFeeMicroLamports"
      );
    }

    this._nextRpcId = 1;
    this._clusterVerified = false;
    this._verifyPromise = null;
  }

  async _rpcCall(endpoint, method, params = []) {
    const id = this._nextRpcId++;
    const redactedEndpoint = redactEndpointUrl(endpoint);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }

    try {
      let response;
      try {
        response = await this._fetchFn(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
          signal: controller.signal,
        });
      } catch (err) {
        const cleanMsg = scrubUrlText(
          err && err.message ? err.message : String(err),
          [endpoint]
        );
        const wrapped = new Error(
          `RPC transport error to ${redactedEndpoint} (${method}): ${cleanMsg}`
        );
        if (err && typeof err.name === "string" && err.name.length > 0) {
          wrapped.name = err.name;
        }
        if (err && typeof err.httpStatus === "number") {
          wrapped.httpStatus = err.httpStatus;
        }
        throw wrapped;
      }

      if (!response || !response.ok) {
        const status = response ? response.status : "unknown";
        const err = new Error(
          `RPC HTTP error from ${redactedEndpoint} (${method}): status ${status}`
        );
        err.httpStatus = typeof status === "number" ? status : undefined;
        throw err;
      }

      let payload;
      try {
        payload = await response.json();
      } catch (err) {
        const cleanMsg = scrubUrlText(
          err && err.message ? err.message : String(err),
          [endpoint]
        );
        const wrapped = new Error(
          `Invalid JSON response from ${redactedEndpoint} (${method}): ${cleanMsg}`
        );
        if (err && typeof err.name === "string" && err.name.length > 0) {
          wrapped.name = err.name;
        }
        if (typeof response.status === "number") {
          wrapped.httpStatus = response.status;
        }
        throw wrapped;
      }

      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new Error(`Invalid JSON-RPC response from ${redactedEndpoint} (${method})`);
      }
      if (payload.jsonrpc !== "2.0") {
        throw new Error(
          `Invalid JSON-RPC version from ${redactedEndpoint} (${method}): expected "2.0", got ${String(payload.jsonrpc)}`
        );
      }
      if (payload.id !== id) {
        throw new Error(
          `JSON-RPC response id mismatch from ${redactedEndpoint} (${method}): expected ${id}, got ${String(payload.id)}`
        );
      }
      if (payload.error) {
        const code = payload.error.code !== undefined ? payload.error.code : "unknown";
        const msg = scrubUrlText(payload.error.message || JSON.stringify(payload.error), [endpoint]);
        const err = new Error(
          `RPC error from ${redactedEndpoint} (${method}) [${code}]: ${msg}`
        );
        err.rpcError = payload.error;
        throw err;
      }
      if (!Object.prototype.hasOwnProperty.call(payload, "result")) {
        throw new Error(
          `Missing result in JSON-RPC response from ${redactedEndpoint} (${method})`
        );
      }
      return payload.result;
    } finally {
      clearTimeout(timer);
    }
  }

  async _callAll(method, params = []) {
    return Promise.all(
      this.endpoints.map((endpoint) => this._rpcCall(endpoint, method, params))
    );
  }

  async _ensureClusterVerified() {
    if (this._clusterVerified) {
      return;
    }
    if (!this._verifyPromise) {
      this._verifyPromise = this.verifyCluster().finally(() => {
        this._verifyPromise = null;
      });
    }
    await this._verifyPromise;
  }

  /**
   * Mandatory Chain Identity Gate: calls `getGenesisHash` on EVERY endpoint and fails closed
   * if any endpoint returns an unexpected genesis hash or endpoints disagree.
   */
  async verifyCluster() {
    this._clusterVerified = false;
    const hashes = await this._callAll("getGenesisHash", []);

    for (let i = 0; i < hashes.length; i++) {
      const h = hashes[i];
      const ep = redactEndpointUrl(this.endpoints[i]);
      if (typeof h !== "string" || h.length === 0) {
        throw new Error(
          `Cluster verification failed: endpoint[${i}] (${ep}) returned invalid genesis hash`
        );
      }
      if (h !== this.expectedGenesisHash) {
        throw new Error(
          `Cluster genesis hash mismatch on endpoint[${i}] (${ep}): expected ${this.expectedGenesisHash} (${this.cluster}), got ${h}`
        );
      }
    }

    for (let i = 1; i < hashes.length; i++) {
      if (hashes[i] !== hashes[0]) {
        throw new Error(
          `Dual-RPC genesis hash disagreement: endpoint[0]=${hashes[0]} vs endpoint[${i}]=${hashes[i]}`
        );
      }
    }

    this._clusterVerified = true;
    return {
      verified: true,
      cluster: this.cluster,
      genesisHash: hashes[0],
      endpoints: this.endpoints.map(redactEndpointUrl),
    };
  }

  async _getConsensusAccountInfo(pubkeyB58, { commitment = "finalized", normalize = null } = {}) {
    await this._ensureClusterVerified();
    validateCommitment(commitment);

    const results = await this._callAll("getAccountInfo", [
      pubkeyB58,
      { encoding: "base64", commitment },
    ]);

    let parsed = results.map((res, idx) => {
      const ep = redactEndpointUrl(this.endpoints[idx]);
      if (!res || typeof res !== "object" || !Object.prototype.hasOwnProperty.call(res, "value")) {
        throw new Error(`Malformed getAccountInfo response from endpoint[${idx}] (${ep})`);
      }
      const val = res.value;
      if (val === null) {
        return null;
      }
      if (typeof val !== "object") {
        throw new Error(`Malformed getAccountInfo.value from endpoint[${idx}] (${ep})`);
      }
      if (typeof val.owner !== "string") {
        throw new Error(`Missing account owner from endpoint[${idx}] (${ep})`);
      }
      // Enforce canonical Base58 owner pubkey.
      decodePubkey(val.owner);
      if (typeof val.executable !== "boolean") {
        throw new Error(`Missing executable boolean from endpoint[${idx}] (${ep})`);
      }
      if (
        !Array.isArray(val.data) ||
        val.data.length < 2 ||
        typeof val.data[0] !== "string" ||
        val.data[1] !== "base64"
      ) {
        throw new Error(
          `Expected [base64String, "base64"] account data from endpoint[${idx}] (${ep})`
        );
      }
      const lamports = toU64BigInt(val.lamports, `account.lamports[${idx}]`);
      const data = decodeStrictBase64(val.data[0], `account.data[${idx}]`);
      return {
        owner: val.owner,
        executable: val.executable,
        lamports,
        data,
      };
    });

    if (typeof normalize === "function") {
      parsed = parsed.map((acct) => normalize(acct));
    }

    const first = parsed[0];
    for (let i = 1; i < parsed.length; i++) {
      const other = parsed[i];
      if ((first === null) !== (other === null)) {
        throw new Error(
          `Dual-RPC account existence disagreement for ${pubkeyB58}: endpoint[0]=${first !== null} vs endpoint[${i}]=${other !== null}`
        );
      }
      if (first !== null && other !== null) {
        if (first.owner !== other.owner) {
          throw new Error(
            `Dual-RPC account owner disagreement for ${pubkeyB58}: ${first.owner} vs ${other.owner}`
          );
        }
        if (first.executable !== other.executable) {
          throw new Error(
            `Dual-RPC account executable disagreement for ${pubkeyB58}: ${first.executable} vs ${other.executable}`
          );
        }
        if (!first.data.equals(other.data)) {
          throw new Error(
            `Dual-RPC account data disagreement for ${pubkeyB58}: byte mismatch between endpoint[0] and endpoint[${i}]`
          );
        }
      }
    }

    if (first === null) {
      return null;
    }

    let minLamports = first.lamports;
    for (let i = 1; i < parsed.length; i++) {
      if (parsed[i].lamports < minLamports) {
        minLamports = parsed[i].lamports;
      }
    }

    return {
      owner: first.owner,
      executable: first.executable,
      lamports: minLamports,
      data: first.data,
    };
  }

  /**
   * Public dual-RPC consensus account info reader.
   */
  async getAccountInfo(pubkey, { commitment = "finalized" } = {}) {
    const pkBuf = toPubkeyBuffer(pubkey, "pubkey");
    return this._getConsensusAccountInfo(encodePubkey(pkBuf), { commitment });
  }

  /**
   * Program Immutability Gate:
   * - Fetches `programId` across all RPCs, requires `owner == BPF_LOADER_UPGRADEABLE_ID` & `executable === true`.
   * - Parses `programDataAddress`, verifies it equals canonical `findProgramAddressSync([programId], BPF_LOADER_UPGRADEABLE_ID)`.
   * - Fetches `ProgramData` across all RPCs, requires `owner == BPF_LOADER_UPGRADEABLE_ID`,
   *   `executable === false`, and valid sBPF `\x7fELF` header at offset 45.
   * - On Mainnet: FAILS CLOSED if `upgradeAuthority !== null`.
   * - On Devnet: returns `{ immutable, upgradeAuthority, warning, ... }`.
   */
  async verifyProgramImmutable(
    programId,
    { commitment = "finalized", includeProgramData = false } = {}
  ) {
    await this._ensureClusterVerified();
    const programIdBuf = toPubkeyBuffer(programId, "programId");
    const programIdB58 = encodePubkey(programIdBuf);

    const progInfo = await this._getConsensusAccountInfo(programIdB58, { commitment });
    if (progInfo === null) {
      throw new Error(`Program account ${programIdB58} does not exist`);
    }
    if (progInfo.owner !== BPF_LOADER_UPGRADEABLE_ID_B58) {
      throw new Error(
        `Program ${programIdB58} owner is ${progInfo.owner}, expected BPF Loader Upgradeable (${BPF_LOADER_UPGRADEABLE_ID_B58})`
      );
    }
    if (!progInfo.executable) {
      throw new Error(`Program account ${programIdB58} is not executable`);
    }

    const parsedProgram = parseUpgradeableLoaderProgram(progInfo.data);
    const { pubkey: canonicalPdAddr } = findProgramAddressSync(
      [programIdBuf],
      BPF_LOADER_UPGRADEABLE_ID
    );
    if (!parsedProgram.programDataAddress.equals(canonicalPdAddr)) {
      throw new Error(
        `Program ${programIdB58} programDataAddress ${parsedProgram.programDataAddressB58} does not match canonical PDA ${encodePubkey(canonicalPdAddr)}`
      );
    }

    const pdInfo = await this._getConsensusAccountInfo(parsedProgram.programDataAddressB58, {
      commitment,
    });
    if (pdInfo === null) {
      throw new Error(
        `ProgramData account ${parsedProgram.programDataAddressB58} for program ${programIdB58} does not exist`
      );
    }
    if (pdInfo.owner !== BPF_LOADER_UPGRADEABLE_ID_B58) {
      throw new Error(
        `ProgramData ${parsedProgram.programDataAddressB58} owner is ${pdInfo.owner}, expected ${BPF_LOADER_UPGRADEABLE_ID_B58}`
      );
    }
    if (pdInfo.executable) {
      throw new Error(
        `ProgramData account ${parsedProgram.programDataAddressB58} must not be executable`
      );
    }

    const parsedPd = parseUpgradeableLoaderProgramData(pdInfo.data);
    if (
      pdInfo.data.length < UPGRADEABLE_PROGRAMDATA_HEADER_SIZE + ELF_MAGIC.length ||
      !pdInfo.data
        .subarray(
          UPGRADEABLE_PROGRAMDATA_HEADER_SIZE,
          UPGRADEABLE_PROGRAMDATA_HEADER_SIZE + ELF_MAGIC.length
        )
        .equals(ELF_MAGIC)
    ) {
      throw new Error(
        `ProgramData account ${parsedProgram.programDataAddressB58} missing valid sBPF ELF header (\\x7fELF at offset ${UPGRADEABLE_PROGRAMDATA_HEADER_SIZE})`
      );
    }

    if (!parsedPd.immutable && this.isMainnet) {
      throw new Error(
        `Refusing mutable program ${programIdB58} on ${this.cluster}: upgradeAuthority is ${parsedPd.upgradeAuthorityB58} (must be null/immutable on mainnet)`
      );
    }

    const warning = parsedPd.immutable
      ? null
      : `WARNING: Program ${programIdB58} on ${this.cluster} is mutable (upgradeAuthority=${parsedPd.upgradeAuthorityB58})`;

    const out = {
      programId: programIdBuf,
      programIdB58,
      programDataAddress: parsedProgram.programDataAddress,
      programDataAddressB58: parsedProgram.programDataAddressB58,
      slot: parsedPd.slot,
      immutable: parsedPd.immutable,
      upgradeAuthority: parsedPd.upgradeAuthority,
      upgradeAuthorityB58: parsedPd.upgradeAuthorityB58,
      warning,
    };
    if (includeProgramData) {
      out.programData = {
        owner: pdInfo.owner,
        executable: pdInfo.executable,
        data: pdInfo.data,
      };
    }
    return out;
  }

  async _fetchBlockTimeWithSkippedSlotBackoff(endpoint, startSlot, idx) {
    const ep = redactEndpointUrl(endpoint);
    for (let offset = 0; offset <= MAX_SKIPPED_SLOT_BACKOFF; offset++) {
      const candidateSlot = startSlot - offset;
      if (candidateSlot < 0) break;
      let bt;
      try {
        bt = await this._rpcCall(endpoint, "getBlockTime", [candidateSlot]);
      } catch (err) {
        if (err && err.rpcError && SKIPPED_SLOT_RPC_CODES.has(err.rpcError.code)) {
          continue;
        }
        throw err;
      }
      if (bt === null) {
        continue;
      }
      if (typeof bt !== "number" || !Number.isSafeInteger(bt) || bt <= 0) {
        throw new Error(
          `Dual-RPC blockTime invalid for slot ${candidateSlot} on endpoint[${idx}] (${ep}): ${bt}`
        );
      }
      return { slot: candidateSlot, blockTime: bt };
    }
    throw new Error(
      `Dual-RPC blockTime unavailable for slot ${startSlot} (and ${MAX_SKIPPED_SLOT_BACKOFF} preceding slots) on endpoint[${idx}] (${ep})`
    );
  }

  /**
   * Dual-RPC clock consensus: fetches `getSlot({ commitment })` + `getBlockTime(slot)` from
   * every RPC (stepping back up to 5 slots on skipped tip slots returning `null` or `-32004`/`-32009`).
   * Refuses if slot skew > `maxSlotSkew`, blockTime unavailable, or blockTime skew > `maxTimeSkewSecs`.
   */
  async getConsensusClock({ commitment = "finalized" } = {}) {
    await this._ensureClusterVerified();
    validateCommitment(commitment);

    const rawSlots = await this._callAll("getSlot", [{ commitment }]);
    for (let i = 0; i < rawSlots.length; i++) {
      const ep = redactEndpointUrl(this.endpoints[i]);
      if (
        typeof rawSlots[i] !== "number" ||
        !Number.isSafeInteger(rawSlots[i]) ||
        rawSlots[i] < 0
      ) {
        throw new Error(`Invalid slot from endpoint[${i}] (${ep}): ${rawSlots[i]}`);
      }
    }

    const rawMinSlot = Math.min(...rawSlots);
    const rawMaxSlot = Math.max(...rawSlots);
    if (rawMaxSlot - rawMinSlot > this.maxSlotSkew) {
      throw new Error(
        `Dual-RPC slot skew ${rawMaxSlot - rawMinSlot} exceeds maximum allowed ${this.maxSlotSkew} (slots: ${rawSlots.join(", ")})`
      );
    }

    const resolved = await Promise.all(
      this.endpoints.map((endpoint, idx) =>
        this._fetchBlockTimeWithSkippedSlotBackoff(endpoint, rawSlots[idx], idx)
      )
    );

    const slots = resolved.map((r) => r.slot);
    const blockTimes = resolved.map((r) => r.blockTime);

    const minSlot = Math.min(...slots);
    const maxSlot = Math.max(...slots);
    const slotSkew = maxSlot - minSlot;
    if (slotSkew > this.maxSlotSkew) {
      throw new Error(
        `Dual-RPC slot skew ${slotSkew} exceeds maximum allowed ${this.maxSlotSkew} (slots: ${slots.join(", ")})`
      );
    }

    const minUnixTimestamp = Math.min(...blockTimes);
    const maxUnixTimestamp = Math.max(...blockTimes);
    const timeSkew = maxUnixTimestamp - minUnixTimestamp;
    if (timeSkew > this.maxTimeSkewSecs) {
      throw new Error(
        `Dual-RPC blockTime skew ${timeSkew}s exceeds maximum allowed ${this.maxTimeSkewSecs}s (times: ${blockTimes.join(", ")})`
      );
    }

    return {
      slot: minSlot,
      maxSlot,
      slotSkew,
      unixTimestamp: minUnixTimestamp,
      minUnixTimestamp,
      maxUnixTimestamp,
      timeSkew,
      perEndpoint: this.endpoints.map((endpoint, i) => ({
        endpoint: redactEndpointUrl(endpoint),
        slot: slots[i],
        blockTime: blockTimes[i],
      })),
    };
  }

  /**
   * Dual-RPC escrow lock read: derives `escrow_pda`, requires byte-for-byte agreement across
   * all RPCs on existence, `owner == programId`, non-executable, decoded 228-byte `LockAccount`,
   * recomputed `computeLockId` === `lock.lockId`, and canonical `escrowBump`/`vaultBump`.
   * Returns `null` when the escrow account does not exist OR holds an uninitialized 0-byte
   * System-owned pre-funded balance (`owner == SYSTEM_PROGRAM_ID_B58 && data.length === 0 && !executable`),
   * matching `sol/htlc` anti-griefing initialization semantics across split RPC timing.
   */
  async getEscrowLock(programId, lockId, { commitment = "finalized" } = {}) {
    await this._ensureClusterVerified();
    const programIdBuf = toPubkeyBuffer(programId, "programId");
    const programIdB58 = encodePubkey(programIdBuf);
    const lockIdBuf = toBytes32(lockId, "lockId");

    const { pubkey: escrowPda, bump: escrowBump } = deriveEscrowPda(programIdBuf, lockIdBuf);
    const escrowPdaB58 = encodePubkey(escrowPda);

    // An attacker can pre-fund the deterministic `escrow_pda` with System lamports before
    // `InitLock`; `sol/htlc` initializes safely over 0-byte System-owned accounts via
    // Transfer+Allocate+Assign, so normalize uninitialized System accounts to `null` per-RPC
    // prior to consensus checks while preserving strict checks on initialized/tampered accounts.
    const info = await this._getConsensusAccountInfo(escrowPdaB58, {
      commitment,
      normalize: normalizeUninitializedSystemAccount,
    });
    if (info === null) {
      return null;
    }

    if (info.owner !== programIdB58) {
      throw new Error(
        `Escrow PDA ${escrowPdaB58} owner mismatch: expected ${programIdB58}, got ${info.owner}`
      );
    }
    if (info.executable) {
      throw new Error(`Escrow PDA ${escrowPdaB58} must not be executable`);
    }

    const lock = decodeLockAccount(info.data);
    if (!lock.lockId.equals(lockIdBuf)) {
      throw new Error("Decoded LockAccount.lockId does not match requested lockId");
    }
    const recomputedLockId = computeLockId({
      sender: lock.sender,
      receiver: lock.receiver,
      mint: lock.mint,
      amount: lock.amount,
      lockAddr: lock.lockAddr,
      timelock: lock.timelock,
    });
    if (!recomputedLockId.equals(lock.lockId)) {
      throw new Error(
        "Decoded LockAccount.lockId does not match computeLockId(fields) (corrupt or tampered LockAccount)"
      );
    }
    if (lock.escrowBump !== escrowBump) {
      throw new Error(
        `Decoded LockAccount.escrowBump (${lock.escrowBump}) does not match canonical bump (${escrowBump})`
      );
    }
    if (!lock.isNative) {
      const { bump: expectedVaultBump } = deriveVaultPda(programIdBuf, lockIdBuf);
      if (lock.vaultBump !== expectedVaultBump) {
        throw new Error(
          `Decoded LockAccount.vaultBump (${lock.vaultBump}) does not match canonical vault bump (${expectedVaultBump})`
        );
      }
    }

    return {
      escrowPda,
      escrowPdaB58,
      owner: info.owner,
      lamports: info.lamports,
      ...lock,
      rawData: info.data,
    };
  }

  /**
   * Dual-RPC SPL Token v1 Account state read (explicitly rejecting Token-2022 and surfacing `isFrozen`).
   * Uninitialized 0-byte non-executable System-owned accounts (pre-funded `vault_pda` or uncreated
   * canonical ATA receiving SOL dust) normalize to `null` cleanly across unanimous and split timing.
   */
  async getSplAccountState(tokenAccount, { commitment = "finalized" } = {}) {
    await this._ensureClusterVerified();
    const taBuf = toPubkeyBuffer(tokenAccount, "tokenAccount");
    const taB58 = encodePubkey(taBuf);

    const info = await this._getConsensusAccountInfo(taB58, {
      commitment,
      normalize: normalizeUninitializedSystemAccount,
    });
    if (info === null) {
      return null;
    }
    if (info.owner === SPL_TOKEN_2022_PROGRAM_ID_B58) {
      throw new Error(`Token account ${taB58} is owned by SPL Token-2022, which is not supported`);
    }
    if (info.owner !== SPL_TOKEN_PROGRAM_ID_B58) {
      throw new Error(
        `Token account ${taB58} owner mismatch: expected SPL Token v1 (${SPL_TOKEN_PROGRAM_ID_B58}), got ${info.owner}`
      );
    }

    const parsed = parseSplTokenAccount(info.data);
    return {
      address: taBuf,
      addressB58: taB58,
      ownerProgram: info.owner,
      lamports: info.lamports,
      ...parsed,
    };
  }

  /**
   * Dual-RPC SPL Token v1 Mint state read (explicitly rejecting Token-2022 and surfacing `freezeAuthority`).
   */
  async getSplMintState(mint, { commitment = "finalized" } = {}) {
    await this._ensureClusterVerified();
    const mintBuf = toPubkeyBuffer(mint, "mint");
    const mintB58 = encodePubkey(mintBuf);

    const info = await this._getConsensusAccountInfo(mintB58, { commitment });
    if (info === null) {
      return null;
    }
    if (info.owner === SPL_TOKEN_2022_PROGRAM_ID_B58) {
      throw new Error(`Mint ${mintB58} is owned by SPL Token-2022, which is not supported`);
    }
    if (info.owner !== SPL_TOKEN_PROGRAM_ID_B58) {
      throw new Error(
        `Mint ${mintB58} owner mismatch: expected SPL Token v1 (${SPL_TOKEN_PROGRAM_ID_B58}), got ${info.owner}`
      );
    }

    const parsed = parseSplMint(info.data);
    return {
      address: mintBuf,
      addressB58: mintB58,
      ownerProgram: info.owner,
      lamports: info.lamports,
      ...parsed,
      hasFreezeAuthority: parsed.freezeAuthority !== null,
      freezeAuthorityB58: parsed.freezeAuthority ? encodePubkey(parsed.freezeAuthority) : null,
      mintAuthorityB58: parsed.mintAuthority ? encodePubkey(parsed.mintAuthority) : null,
    };
  }

  /**
   * Dual-RPC lamport balance read.
   */
  async getBalance(pubkey, { commitment = "finalized", allowSkew = false } = {}) {
    await this._ensureClusterVerified();
    validateCommitment(commitment);
    const pkBuf = toPubkeyBuffer(pubkey, "pubkey");
    const pkB58 = encodePubkey(pkBuf);

    const results = await this._callAll("getBalance", [pkB58, { commitment }]);
    const values = results.map((res, idx) => {
      const ep = redactEndpointUrl(this.endpoints[idx]);
      if (!res || typeof res !== "object" || !Object.prototype.hasOwnProperty.call(res, "value")) {
        throw new Error(`Malformed getBalance response from endpoint[${idx}] (${ep})`);
      }
      return toU64BigInt(res.value, `balance[${idx}]`);
    });

    let agreed = true;
    let minLamports = values[0];
    let maxLamports = values[0];
    for (let i = 1; i < values.length; i++) {
      if (values[i] !== values[0]) agreed = false;
      if (values[i] < minLamports) minLamports = values[i];
      if (values[i] > maxLamports) maxLamports = values[i];
    }

    if (!agreed && !allowSkew) {
      throw new Error(
        `Dual-RPC balance disagreement for ${pkB58}: ${values.map((v) => v.toString()).join(" vs ")}`
      );
    }

    return {
      pubkey: pkBuf,
      pubkeyB58: pkB58,
      lamports: minLamports,
      maxLamports,
      agreed,
      perEndpoint: this.endpoints.map((endpoint, i) => ({
        endpoint: redactEndpointUrl(endpoint),
        lamports: values[i],
      })),
    };
  }

  /**
   * Dual-RPC live rent-exemption floor query (`getMinimumBalanceForRentExemption`).
   * Validates every endpoint returns a strictly positive safe integer and returns the
   * **conservative `max` (`BigInt`)** across endpoints (so during a SIMD-0437 epoch step
   * boundary or if one RPC lies low, the honest higher rent dominates; fails closed if
   * any endpoint fails, returns `<= 0`, or returns a non-integer).
   * @param {number} dataLen
   * @param {{ commitment?: "processed" | "confirmed" | "finalized" }} [options]
   * @returns {Promise<bigint>}
   */
  async getMinimumBalanceForRentExemption(dataLen, { commitment = "finalized" } = {}) {
    await this._ensureClusterVerified();
    validateCommitment(commitment);
    if (
      typeof dataLen !== "number" ||
      !Number.isSafeInteger(dataLen) ||
      dataLen < 0 ||
      dataLen > MAX_RENT_DATA_LEN
    ) {
      throw new RangeError(
        `dataLen must be a non-negative safe integer <= ${MAX_RENT_DATA_LEN} (got ${String(dataLen)})`
      );
    }

    const results = await this._callAll("getMinimumBalanceForRentExemption", [
      dataLen,
      { commitment },
    ]);

    let maxLamports = 0n;
    for (let i = 0; i < results.length; i++) {
      const val = results[i];
      const ep = redactEndpointUrl(this.endpoints[i]);
      if (typeof val !== "number" || !Number.isSafeInteger(val) || val <= 0) {
        throw new Error(
          `Invalid getMinimumBalanceForRentExemption(${dataLen}) response from endpoint[${i}] (${ep}): expected strictly positive safe integer, got ${String(val)}`
        );
      }
      const bi = BigInt(val);
      if (bi > maxLamports) {
        maxLamports = bi;
      }
    }
    return maxLamports;
  }

  /**
   * Dual-RPC `getLatestBlockhash` preferring the freshest (highest `lastValidBlockHeight`)
   * candidate verified via cross-RPC `isBlockhashValid` and `lastValidBlockHeight > currentBlockHeight`.
   * Fails closed if height skew exceeds `maxSlotSkew`, no candidate exceeds current block height,
   * or no candidate is mutually valid across endpoints.
   */
  async getLatestBlockhash({ commitment = "confirmed" } = {}) {
    await this._ensureClusterVerified();
    validateCommitment(commitment);

    const [bhResults, heightResults] = await Promise.all([
      this._callAll("getLatestBlockhash", [{ commitment }]),
      this._callAll("getBlockHeight", [{ commitment }]),
    ]);

    for (let i = 0; i < heightResults.length; i++) {
      const h = heightResults[i];
      const ep = redactEndpointUrl(this.endpoints[i]);
      if (typeof h !== "number" || !Number.isSafeInteger(h) || h < 0) {
        throw new Error(`Invalid getBlockHeight response from endpoint[${i}] (${ep}): ${h}`);
      }
    }
    const minCurrentHeight = Math.min(...heightResults);
    const maxCurrentHeight = Math.max(...heightResults);
    if (maxCurrentHeight - minCurrentHeight > this.maxSlotSkew) {
      throw new Error(
        `Dual-RPC blockHeight skew ${maxCurrentHeight - minCurrentHeight} exceeds ${this.maxSlotSkew}`
      );
    }

    const parsed = bhResults.map((res, idx) => {
      const ep = redactEndpointUrl(this.endpoints[idx]);
      const val = res && res.value;
      if (!val || typeof val.blockhash !== "string") {
        throw new Error(`Malformed getLatestBlockhash response from endpoint[${idx}] (${ep})`);
      }
      const blockhashBytes = decodePubkey(val.blockhash);
      if (
        typeof val.lastValidBlockHeight !== "number" ||
        !Number.isSafeInteger(val.lastValidBlockHeight) ||
        val.lastValidBlockHeight <= 0
      ) {
        throw new Error(`Invalid lastValidBlockHeight from endpoint[${idx}] (${ep})`);
      }
      return {
        endpointIdx: idx,
        endpoint: ep,
        blockhash: val.blockhash,
        blockhashBytes,
        lastValidBlockHeight: val.lastValidBlockHeight,
      };
    });

    const heights = parsed.map((p) => p.lastValidBlockHeight);
    const minHeight = Math.min(...heights);
    const maxHeight = Math.max(...heights);
    if (maxHeight - minHeight > this.maxSlotSkew) {
      throw new Error(
        `Dual-RPC lastValidBlockHeight skew ${maxHeight - minHeight} exceeds ${this.maxSlotSkew}`
      );
    }

    // Group unique blockhash candidates and sort freshest-first (highest lastValidBlockHeight).
    const candidateMap = new Map();
    for (const p of parsed) {
      const existing = candidateMap.get(p.blockhash);
      if (existing) {
        existing.proposedBy.add(p.endpointIdx);
        if (p.lastValidBlockHeight < existing.lastValidBlockHeight) {
          existing.lastValidBlockHeight = p.lastValidBlockHeight;
        }
        if (p.lastValidBlockHeight > existing.sortHeight) {
          existing.sortHeight = p.lastValidBlockHeight;
        }
      } else {
        candidateMap.set(p.blockhash, {
          blockhash: p.blockhash,
          blockhashBytes: p.blockhashBytes,
          lastValidBlockHeight: p.lastValidBlockHeight,
          sortHeight: p.lastValidBlockHeight,
          proposedBy: new Set([p.endpointIdx]),
        });
      }
    }

    const candidates = Array.from(candidateMap.values()).sort(
      (a, b) => b.sortHeight - a.sortHeight
    );

    let chosen = null;
    for (const cand of candidates) {
      if (cand.lastValidBlockHeight <= maxCurrentHeight) {
        continue;
      }
      const otherIndices = [];
      for (let i = 0; i < this.endpoints.length; i++) {
        if (!cand.proposedBy.has(i)) {
          otherIndices.push(i);
        }
      }
      if (otherIndices.length === 0) {
        chosen = cand;
        break;
      }

      const checks = await Promise.all(
        otherIndices.map(async (idx) => {
          const res = await this._rpcCall(this.endpoints[idx], "isBlockhashValid", [
            cand.blockhash,
            { commitment },
          ]);
          const ep = redactEndpointUrl(this.endpoints[idx]);
          if (!res || typeof res !== "object" || typeof res.value !== "boolean") {
            throw new Error(`Malformed isBlockhashValid response from endpoint[${idx}] (${ep})`);
          }
          return res.value === true;
        })
      );

      if (checks.every(Boolean)) {
        chosen = cand;
        break;
      }
    }

    if (!chosen) {
      throw new Error(
        `No mutually valid fresh blockhash agreed across RPC endpoints (currentBlockHeight=${maxCurrentHeight}, lastValidBlockHeights=${heights.join(", ")})`
      );
    }

    return {
      blockhash: chosen.blockhash,
      blockhashBytes: chosen.blockhashBytes,
      lastValidBlockHeight: chosen.lastValidBlockHeight,
      currentBlockHeight: maxCurrentHeight,
      minLastValidBlockHeight: minHeight,
      maxLastValidBlockHeight: maxHeight,
      perEndpoint: parsed.map((p) => ({
        endpoint: p.endpoint,
        blockhash: p.blockhash,
        blockhashBytes: p.blockhashBytes,
        lastValidBlockHeight: p.lastValidBlockHeight,
      })),
    };
  }

  /**
   * Anti-manipulation per-endpoint median + capped priority fee estimator over
   * `getRecentPrioritizationFees`: caps each endpoint to <= 150 recent entries, computes each
   * endpoint's median first, then takes the median across endpoints so a single malicious RPC
   * flooding thousands of high-fee entries cannot hijack the estimate.
   * @param {Array<Buffer | Uint8Array | string>} [accounts=[]]
   */
  async getRecentPrioritizationFees(accounts = []) {
    await this._ensureClusterVerified();
    if (!Array.isArray(accounts)) {
      throw new TypeError("accounts must be an Array");
    }
    if (accounts.length > 128) {
      throw new RangeError(
        `getRecentPrioritizationFees supports at most 128 accounts, got ${accounts.length}`
      );
    }
    const accountB58s = accounts.map((a, idx) =>
      encodePubkey(toPubkeyBuffer(a, `accounts[${idx}]`))
    );

    const results = await this._callAll("getRecentPrioritizationFees", [accountB58s]);
    const endpointMedians = [];
    let totalSampleCount = 0;

    for (let i = 0; i < results.length; i++) {
      const ep = redactEndpointUrl(this.endpoints[i]);
      const list = results[i];
      if (!Array.isArray(list)) {
        throw new Error(`Malformed getRecentPrioritizationFees response from endpoint[${i}] (${ep})`);
      }

      // Take at most the 150 most recent entries per endpoint.
      const bounded =
        list.length > MAX_PRIORITY_FEE_SAMPLES_PER_ENDPOINT
          ? list.slice(-MAX_PRIORITY_FEE_SAMPLES_PER_ENDPOINT)
          : list;

      const epSamples = [];
      for (const entry of bounded) {
        if (entry && typeof entry === "object" && entry.prioritizationFee !== undefined) {
          epSamples.push(toU64BigInt(entry.prioritizationFee, "prioritizationFee"));
        }
      }
      totalSampleCount += epSamples.length;
      if (epSamples.length > 0) {
        epSamples.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        endpointMedians.push(medianBigInt(epSamples));
      }
    }

    endpointMedians.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const medianMicroLamports = endpointMedians.length > 0 ? medianBigInt(endpointMedians) : 0n;

    const recommended =
      medianMicroLamports < this.defaultPriorityFeeMicroLamports
        ? this.defaultPriorityFeeMicroLamports
        : medianMicroLamports;
    const capped = recommended > this.maxPriorityFeeMicroLamports;
    const microLamports = capped ? this.maxPriorityFeeMicroLamports : recommended;

    return {
      microLamports,
      medianMicroLamports,
      capMicroLamports: this.maxPriorityFeeMicroLamports,
      capped,
      sampleCount: totalSampleCount,
      perEndpointMedians: endpointMedians,
    };
  }

  /**
   * Preflight transaction simulation across all endpoints.
   * Defaults to `{ sigVerify: true, replaceRecentBlockhash: false }` for real `--send` preflight;
   * callers running non-broadcastable dummy-signed dry-runs pass
   * `{ sigVerify: false, replaceRecentBlockhash: true }`.
   */
  async simulateTransaction(
    base64Tx,
    { commitment = "confirmed", sigVerify = true, replaceRecentBlockhash = false } = {}
  ) {
    await this._ensureClusterVerified();
    validateCommitment(commitment);
    const sigVerifyBool = Boolean(sigVerify);
    const replaceBhBool = Boolean(replaceRecentBlockhash);
    if (sigVerifyBool && replaceBhBool) {
      throw new RangeError(
        "simulateTransaction cannot combine sigVerify: true with replaceRecentBlockhash: true"
      );
    }
    const txB64 = normalizeBase64Tx(base64Tx);

    const results = await this._callAll("simulateTransaction", [
      txB64,
      {
        encoding: "base64",
        commitment,
        sigVerify: sigVerifyBool,
        replaceRecentBlockhash: replaceBhBool,
      },
    ]);

    let firstErr = null;
    let maxUnitsConsumed = null;
    let chosenLogs = [];

    const perEndpoint = results.map((res, idx) => {
      const ep = redactEndpointUrl(this.endpoints[idx]);
      const val = res && res.value;
      if (!val || typeof val !== "object") {
        throw new Error(`Malformed simulateTransaction response from endpoint[${idx}] (${ep})`);
      }
      const err = val.err === undefined ? null : val.err;
      const unitsConsumed =
        typeof val.unitsConsumed === "number" && Number.isSafeInteger(val.unitsConsumed)
          ? val.unitsConsumed
          : null;
      const logs = Array.isArray(val.logs) ? val.logs : [];

      if (err !== null && firstErr === null) {
        firstErr = err;
        chosenLogs = logs;
      }
      if (unitsConsumed !== null) {
        maxUnitsConsumed =
          maxUnitsConsumed === null ? unitsConsumed : Math.max(maxUnitsConsumed, unitsConsumed);
      }
      if (firstErr === null && chosenLogs.length === 0 && logs.length > 0) {
        chosenLogs = logs;
      }
      return {
        endpoint: ep,
        ok: err === null,
        err,
        unitsConsumed,
        logs,
      };
    });

    return {
      ok: firstErr === null,
      err: firstErr,
      unitsConsumed: maxUnitsConsumed,
      logs: chosenLogs,
      perEndpoint,
    };
  }

  /**
   * Broadcast a signed Solana transaction across all endpoints in parallel.
   * Decodes the transaction locally BEFORE sending to extract `expectedSignature` and verify
   * Ed25519 signature validity; verifies every endpoint response equals `expectedSignature`,
   * recording lying/malformed endpoints in `errors` while succeeding if >= 1 endpoint accepts
   * `expectedSignature`.
   */
  async sendTransaction(
    base64Tx,
    { skipSimulation = false, preflightCommitment = "confirmed", maxRetries = 0 } = {}
  ) {
    await this._ensureClusterVerified();
    validateCommitment(preflightCommitment);
    const txB64 = normalizeBase64Tx(base64Tx);
    const txBytes = decodeStrictBase64(txB64, "sendTransaction tx");
    const decoded = decodeTransaction(txBytes);
    if (!decoded.signaturesValid) {
      throw new Error("Refusing to broadcast transaction with invalid Ed25519 signature(s)");
    }
    const expectedSignature = decoded.signature;

    let simulation = null;
    if (!skipSimulation) {
      simulation = await this.simulateTransaction(txB64, {
        commitment: preflightCommitment,
        sigVerify: true,
        replaceRecentBlockhash: false,
      });
      if (!simulation.ok) {
        const err = new Error(
          `Preflight simulation failed; refusing to broadcast transaction: ${JSON.stringify(simulation.err)}`
        );
        err.simulation = simulation;
        throw err;
      }
    }

    const settled = await Promise.allSettled(
      this.endpoints.map((endpoint) =>
        this._rpcCall(endpoint, "sendTransaction", [
          txB64,
          {
            encoding: "base64",
            skipPreflight: false,
            preflightCommitment,
            maxRetries,
          },
        ])
      )
    );

    let acceptedCount = 0;
    const errors = [];
    for (let i = 0; i < settled.length; i++) {
      const s = settled[i];
      const ep = redactEndpointUrl(this.endpoints[i]);
      if (s.status === "fulfilled") {
        try {
          if (typeof s.value !== "string") {
            throw new Error(`Malformed signature from endpoint[${i}] (${ep})`);
          }
          decodeSignature(s.value);
          if (s.value !== expectedSignature) {
            throw new Error(
              `Signature mismatch from endpoint[${i}] (${ep}): expected ${expectedSignature}, got ${s.value}`
            );
          }
          acceptedCount++;
        } catch (err) {
          errors.push(err instanceof Error ? err : new Error(String(err)));
        }
      } else {
        errors.push(s.reason instanceof Error ? s.reason : new Error(String(s.reason)));
      }
    }

    if (acceptedCount === 0) {
      const err = new Error(
        `sendTransaction failed on all endpoints: ${errors.map((e) => e.message).join("; ")}`
      );
      err.errors = errors;
      throw err;
    }

    return {
      signature: expectedSignature,
      simulation,
      broadcastSuccessCount: acceptedCount,
      errors: errors.map((e) => e.message),
    };
  }

  /**
   * Poll `getSignatureStatuses` across ALL endpoints until EVERY endpoint confirms the signature
   * at the required commitment level (or fails immediately if ANY endpoint reports on-chain `err`
   * or a malformed status entry). Tolerates transient RPC transport errors until `deadline`.
   */
  async confirmSignature(
    signature,
    { commitment = "finalized", timeoutMs = 60_000, pollMs = 1_000 } = {}
  ) {
    await this._ensureClusterVerified();
    decodeSignature(signature);
    validateCommitment(commitment);

    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError("timeoutMs must be a positive integer");
    }
    if (!Number.isInteger(pollMs) || pollMs < 0) {
      throw new RangeError("pollMs must be a non-negative integer");
    }

    const requiredRank = COMMITMENT_RANK[commitment];
    const deadline = Date.now() + timeoutMs;
    let lastTransientError = null;

    while (true) {
      let results;
      try {
        results = await this._callAll("getSignatureStatuses", [
          [signature],
          { searchTransactionHistory: true },
        ]);
        lastTransientError = null;
      } catch (pollErr) {
        lastTransientError = pollErr;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(
            `Timeout after ${timeoutMs}ms waiting for ${commitment} confirmation of ${signature} (last RPC error: ${pollErr && pollErr.message ? pollErr.message : String(pollErr)})`
          );
        }
        await sleep(Math.min(pollMs, remaining));
        continue;
      }

      let allConfirmed = true;
      const statuses = results.map((res, idx) => {
        const ep = redactEndpointUrl(this.endpoints[idx]);
        if (!res || !Array.isArray(res.value) || res.value.length !== 1) {
          throw new Error(`Malformed getSignatureStatuses response from endpoint[${idx}] (${ep})`);
        }
        const status = res.value[0];
        if (status === null) {
          allConfirmed = false;
          return null;
        }
        if (typeof status !== "object" || Array.isArray(status)) {
          throw new Error(`Malformed signature status object from endpoint[${idx}] (${ep})`);
        }
        if (status.err === undefined) {
          throw new Error(
            `Malformed signature status from endpoint[${idx}] (${ep}): missing err field (must be strictly null)`
          );
        }
        if (status.err !== null) {
          const err = new Error(
            `Transaction ${signature} failed on-chain (endpoint[${idx}] ${ep}): ${JSON.stringify(status.err)}`
          );
          err.transactionError = status.err;
          throw err;
        }
        if (
          typeof status.slot !== "number" ||
          !Number.isSafeInteger(status.slot) ||
          status.slot <= 0
        ) {
          throw new Error(
            `Malformed signature status from endpoint[${idx}] (${ep}): invalid slot ${String(status.slot)}`
          );
        }
        if (
          typeof status.confirmationStatus !== "string" ||
          !Object.prototype.hasOwnProperty.call(COMMITMENT_RANK, status.confirmationStatus)
        ) {
          throw new Error(
            `Malformed signature status from endpoint[${idx}] (${ep}): invalid confirmationStatus ${String(status.confirmationStatus)}`
          );
        }
        const statusRank = COMMITMENT_RANK[status.confirmationStatus];
        if (statusRank < requiredRank) {
          allConfirmed = false;
        }
        return status;
      });

      if (allConfirmed) {
        return {
          signature,
          confirmed: true,
          commitment,
          statuses,
        };
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const suffix = lastTransientError
          ? ` (last RPC error: ${lastTransientError.message})`
          : "";
        throw new Error(
          `Timeout after ${timeoutMs}ms waiting for ${commitment} confirmation of ${signature}${suffix}`
        );
      }
      await sleep(Math.min(pollMs, remaining));
    }
  }
}

function createSolanaRpcClient(options) {
  return new SolanaDualRpcClient(options);
}

module.exports = {
  CLUSTER_CONFIG,
  COMMITMENT_RANK,
  DEFAULT_MAX_SLOT_SKEW,
  DEFAULT_MAX_TIME_SKEW_SECS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_PRIORITY_FEE_MICRO_LAMPORTS,
  DEFAULT_MAX_PRIORITY_FEE_MICRO_LAMPORTS,
  MAX_PRIORITY_FEE_SAMPLES_PER_ENDPOINT,
  MAX_SKIPPED_SLOT_BACKOFF,
  MAX_RENT_DATA_LEN,
  validateCommitment,
  redactEndpointUrl,
  scrubUrlText,
  isLocalhostHostname,
  decodeStrictBase64,
  SolanaDualRpcClient,
  createSolanaRpcClient,
};
