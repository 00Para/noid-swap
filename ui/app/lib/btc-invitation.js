"use strict";
/*
 * Bitcoin (`BTC`) `no1dinv1:` v: 4 invitation codec & validator.
 *
 * Self-contained zero-dependency module (ONLY `node:crypto` and `./bech32`) with exact
 * cryptographic, cap, locktime, and address parity against:
 *   - `swap-cli/src/btc_params.rs` (`BTC_MAINNET_ENABLED = true`, `BTC_MAINNET`, `BTC_SIGNET`, `BTC_REGTEST`)
 *   - `swap-cli/src/btckey.rs` (compressed 33-byte secp256k1 pubkey curve check, BIP-173 Bech32 P2WSH/P2WPKH)
 *   - `ui/app/lib/invitation.js` (`no1dinv1:` prefix + 4-byte SHA-256 checksum framing)
 *
 * Untrusted input is treated fail-closed throughout:
 *   - `BTC_MAINNET_ENABLED = true`: `mainnet` / `btc-mainnet` is enabled with strict mainnet caps
 *     and Bech32 `bc1...` validation (while remaining fail-closed if `BTC_MAINNET_ENABLED` is ever flipped false).
 *   - Strict size limit (2048 B), BOM refusal, canonical base64url + 4-byte SHA-256 checksum,
 *     strict JSON token scan rejecting duplicate keys, prototype-pollution keys, forbidden secret
 *     fields, unknown/cross-version keys, off-curve secp256k1 pubkeys, and invalid Bech32/Bech32m addresses.
 */

const crypto = require("node:crypto");
const { decodeBech32m } = require("./bech32");

// ------------------------------------------------------------------ Helpers

function nullProtoMap(entries) {
  return Object.freeze(Object.assign(Object.create(null), entries));
}

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

// ------------------------------------------------------------------ Envelope & Schema Constants

const KIND = "no1d-swap-invitation";
const BTC_INVITE_VERSION = 4;
const BTC_CHAIN = "bitcoin";
const CODE_PREFIX = "no1dinv1:";
const CHECKSUM_BYTES = 4;
const MAX_CODE_BYTES = 2048;
const MAX_JSON_DEPTH = 4;

const BTC_INVITE_KEYS = Object.freeze([
  "kind",
  "v",
  "chain",
  "network",
  "contract_version",
  "noid_micronoid",
  "btc_sats",
  "bob_noid",
  "bob_btc_pubkey",
]);
const BTC_INVITE_KEY_SET = new Set(BTC_INVITE_KEYS);

const BUILD_PARAM_KEY_SET = new Set([
  "kind",
  "v",
  "chain",
  "network",
  "contract_version",
  "noid_micronoid",
  "btc_sats",
  "bob_noid",
  "bob_btc_pubkey",
]);

const FORBIDDEN_PROTO_KEYS = Object.freeze(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_PROTO_KEY_SET = new Set(FORBIDDEN_PROTO_KEYS);

// Reject any key carrying secret/key/preimage/seed/wif material at any JSON depth.
const FORBIDDEN_SECRET_KEY_RE =
  /(?:^|[_-])(?:secret|seed|preimage|mnemonic|passphrase|password|keypair|privkey|wif|xprv|nsec)(?:$|[_-])|secret|preimage|mnemonic|passphrase|private[_-]?key|priv[_-]?key|secret[_-]?key|signing[_-]?key|btc[_-]?key|sol[_-]?key|eth[_-]?key|swap[_-]?key|seed[_-]?hex|seedhex|keypair|revealed[_-]?secret/i;

const POSITIVE_INT_RE = /^[1-9][0-9]{0,29}$/;
const NONNEG_INT_RE = /^(?:0|[1-9][0-9]*)$/;
const DECIMAL_RE = /^\d+(?:\.\d+)?$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const MAX_U64 = (1n << 64n) - 1n;

// ------------------------------------------------------------------ Pinned Bitcoin Constants (swap-cli/src/btc_params.rs parity)

/**
 * Mainnet activation guard mirroring `swap-cli/src/btc_params.rs::BTC_MAINNET_ENABLED`.
 * Enabled for v0.6.0 Bitcoin Mainnet; fails closed with `code: "MAINNET_DISABLED"` if ever set to `false`.
 */
const BTC_MAINNET_ENABLED = true;

const BTC_P2WSH_DUST_SATS = 330n;
const BTC_MAX_LOCKTIME_HEIGHT = 499_999_999;
const MIN_NOID_MICRO = 10_000n;
const SATS_PER_BTC = 100_000_000n;

const BTC_MAINNET_GENESIS = "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f";
const BTC_SIGNET_GENESIS = "00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6";
const BTC_REGTEST_GENESIS = "0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206";

const BTC_GENESIS_HASHES = nullProtoMap({
  mainnet: BTC_MAINNET_GENESIS,
  signet: BTC_SIGNET_GENESIS,
  regtest: BTC_REGTEST_GENESIS,
});

// Exact profile caps & timing gates mirrored from `swap-cli/src/btc_params.rs` (`BTC_MAINNET`, `BTC_SIGNET`, `BTC_REGTEST`).
const BTC_NETWORK_SPECS = nullProtoMap({
  mainnet: Object.freeze({
    network: "mainnet",
    profile: "btc-mainnet",
    genesisHash: BTC_MAINNET_GENESIS,
    bech32Hrp: "bc",
    p2wshPrefix: "bc1q",
    minNoidMicro: MIN_NOID_MICRO,
    maxNoidMicro: 500_000_000n,
    minLockSats: 10_000n,
    maxLockSats: 25_000_000n,
    dOffset: 2_150,
    tBOffsetBlocks: 24,
    kRefund: 5,
    aliceCutoffBlocks: 6,
    minConfirmations: 3,
    maxTipSkew: 2,
    maxTipAgeS: 3_600,
    requiresSecondNode: true,
    rhsI1: 2_011,
  }),
  signet: Object.freeze({
    network: "signet",
    profile: "btc-signet",
    genesisHash: BTC_SIGNET_GENESIS,
    bech32Hrp: "tb",
    p2wshPrefix: "tb1q",
    minNoidMicro: MIN_NOID_MICRO,
    maxNoidMicro: 20_000_000n,
    minLockSats: 5_000n,
    maxLockSats: 2_000_000n,
    dOffset: 1_500,
    tBOffsetBlocks: 18,
    kRefund: 5,
    aliceCutoffBlocks: 6,
    minConfirmations: 3,
    maxTipSkew: 2,
    maxTipAgeS: 3_600,
    requiresSecondNode: true,
    rhsI1: 1_422,
  }),
  regtest: Object.freeze({
    network: "regtest",
    profile: "btc-regtest",
    genesisHash: BTC_REGTEST_GENESIS,
    bech32Hrp: "bcrt",
    p2wshPrefix: "bcrt1q",
    minNoidMicro: MIN_NOID_MICRO,
    maxNoidMicro: 20_000_000n,
    minLockSats: 5_000n,
    maxLockSats: 50_000_000n,
    dOffset: 200,
    tBOffsetBlocks: 12,
    kRefund: 5,
    aliceCutoffBlocks: 3,
    minConfirmations: 1,
    maxTipSkew: 2,
    maxTipAgeS: 3_600,
    requiresSecondNode: false,
    rhsI1: 141,
  }),
});

const BTC_PROFILE_SPECS = nullProtoMap({
  "btc-mainnet": BTC_NETWORK_SPECS.mainnet,
  "btc-signet": BTC_NETWORK_SPECS.signet,
  "btc-regtest": BTC_NETWORK_SPECS.regtest,
});

// ------------------------------------------------------------------ Secp256k1 Compressed Pubkey Validation (Pure BigInt)

// Secp256k1 prime p = 2^256 - 2^32 - 977
const SECP256K1_P = (1n << 256n) - (1n << 32n) - 977n;
const SECP256K1_LEGENDRE_EXP = (SECP256K1_P - 1n) >> 1n;

function powMod(base, exp, mod) {
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

/**
 * Validate a 33-byte compressed secp256k1 public key (66-char hex string or 33-byte Uint8Array).
 * Enforces:
 *   - prefix is `0x02` or `0x03`,
 *   - `0 < x < SECP256K1_P` (rejects point at infinity, all-zero, x >= p),
 *   - `y^2 = x^3 + 7 (mod p)` is non-zero and a quadratic residue mod `p` (Euler/Legendre symbol == 1).
 *
 * When `opts.requireCanonicalLowerHex === true` (used for invitations), also requires
 * an exact 66-character lowercase hex string starting with `02` or `03` (no `0x`, no uppercase).
 *
 * @param {string | Uint8Array} pubkey
 * @param {{ requireCanonicalLowerHex?: boolean }} [opts]
 * @returns {{ ok: true, hex: string, bytes: Buffer } | { ok: false, reason: string }}
 */
function validateCompressedPubkey(pubkey, opts = {}) {
  let bytes;
  let hex;

  if (typeof pubkey === "string") {
    if (opts.requireCanonicalLowerHex) {
      if (!/^(?:02|03)[0-9a-f]{64}$/.test(pubkey)) {
        return {
          ok: false,
          reason: "Compressed secp256k1 pubkey must be 66 lowercase hex chars starting with 02 or 03.",
        };
      }
      hex = pubkey;
      bytes = Buffer.from(hex, "hex");
    } else {
      const s = pubkey.startsWith("0x") || pubkey.startsWith("0X") ? pubkey.slice(2) : pubkey;
      if (!/^[0-9a-fA-F]{66}$/.test(s)) {
        return {
          ok: false,
          reason: "Compressed secp256k1 pubkey must be 66 hex characters (33 bytes).",
        };
      }
      hex = s.toLowerCase();
      bytes = Buffer.from(hex, "hex");
    }
  } else if (pubkey instanceof Uint8Array) {
    if (opts.requireCanonicalLowerHex) {
      return {
        ok: false,
        reason: "Compressed secp256k1 pubkey must be a 66-char lowercase hex string.",
      };
    }
    if (pubkey.length !== 33) {
      return {
        ok: false,
        reason: `Compressed secp256k1 pubkey must be 33 bytes (got ${pubkey.length}).`,
      };
    }
    bytes = Buffer.from(pubkey);
    hex = bytes.toString("hex");
  } else {
    return { ok: false, reason: "Compressed secp256k1 pubkey must be a hex string or 33-byte buffer." };
  }

  const prefix = bytes[0];
  if (prefix !== 0x02 && prefix !== 0x03) {
    return {
      ok: false,
      reason: `Compressed secp256k1 pubkey must start with 02 or 03 (got 0x${prefix.toString(16).padStart(2, "0")}).`,
    };
  }

  const x = BigInt("0x" + hex.slice(2));
  if (x === 0n) {
    return { ok: false, reason: "Compressed secp256k1 pubkey x-coordinate must be non-zero." };
  }
  if (x >= SECP256K1_P) {
    return { ok: false, reason: "Compressed secp256k1 pubkey x-coordinate is >= curve prime p." };
  }

  // y^2 = x^3 + 7 (mod p)
  const x2 = (x * x) % SECP256K1_P;
  const rhs = (x2 * x + 7n) % SECP256K1_P;
  if (rhs === 0n) {
    return { ok: false, reason: "Compressed secp256k1 pubkey has y^2 == 0." };
  }
  const legendre = powMod(rhs, SECP256K1_LEGENDRE_EXP, SECP256K1_P);
  if (legendre !== 1n) {
    return {
      ok: false,
      reason: "Compressed secp256k1 pubkey is not on the secp256k1 curve (x^3 + 7 is not a quadratic residue mod p).",
    };
  }

  return { ok: true, hex, bytes };
}

/**
 * Boolean convenience wrapper for `validateCompressedPubkey`.
 * @param {string | Uint8Array} pubkey
 * @param {{ requireCanonicalLowerHex?: boolean }} [opts]
 * @returns {boolean}
 */
function isValidCompressedSecp256k1Pubkey(pubkey, opts) {
  return validateCompressedPubkey(pubkey, opts).ok;
}

// ------------------------------------------------------------------ BIP-173 / BIP-350 Bitcoin Bech32 Address Validation

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const BECH32_CONST = 1;
const BECH32M_CONST = 0x2bc830a3;

const BTC_HRP_TO_NETWORK = nullProtoMap({
  bc: "mainnet",
  tb: "signet",
  bcrt: "regtest",
});

function bech32Polymod(values) {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) {
      if ((top >>> i) & 1) chk ^= BECH32_GEN[i];
    }
  }
  return chk >>> 0;
}

function bech32HrpExpand(hrp) {
  const out = [];
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) >> 5);
  out.push(0);
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) & 31);
  return out;
}

function convertBits5To8(data) {
  let acc = 0;
  let bits = 0;
  const out = [];
  for (const v of data) {
    if (v < 0 || v > 31) return null;
    acc = (acc << 5) | v;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
    acc &= (1 << bits) - 1;
  }
  if (bits >= 5 || acc !== 0) return null;
  return Buffer.from(out);
}

/**
 * Strictly decode a Bitcoin SegWit Bech32/Bech32m address (`tb1...`, `bcrt1...`, or `bc1...`).
 * Enforces BIP-173 single-case, exact checksum (`BECH32_CONST` for witness v0, `BECH32M_CONST` for v1..16),
 * valid witness program lengths (20 or 32 bytes for v0; 32 bytes for v1 P2TR; 2..40 for v2..16), and zero padding.
 * Refuses legacy addresses (`1...`, `3...`, `m...`, `n...`, `2...`).
 *
 * @param {unknown} addr
 * @returns {{ ok: true, network: string, hrp: string, witnessVersion: number, program: Buffer, kind: string, address: string } | { ok: false, code: string, reason: string }}
 */
function decodeBtcBech32Address(addr) {
  if (typeof addr !== "string" || addr.length === 0) {
    return { ok: false, code: "INVALID_BTC_ADDRESS", reason: "Bitcoin address must be a non-empty string." };
  }
  if (addr !== addr.trim() || /[\x00-\x1f\x7f]/.test(addr)) {
    return { ok: false, code: "INVALID_BTC_ADDRESS", reason: "Bitcoin address must not contain whitespace or control characters." };
  }
  if (addr.length < 14 || addr.length > 90) {
    return { ok: false, code: "INVALID_BTC_ADDRESS", reason: "Bitcoin Bech32 address length is out of range." };
  }
  if (/^[13mn2]/.test(addr)) {
    return { ok: false, code: "INVALID_BTC_ADDRESS", reason: "Legacy Bitcoin addresses are not supported; use a SegWit Bech32 address." };
  }
  if (/[a-z]/.test(addr) && /[A-Z]/.test(addr)) {
    return { ok: false, code: "INVALID_BTC_ADDRESS", reason: "Bitcoin Bech32 address mixes upper and lower case (invalid per BIP-173)." };
  }

  const lower = addr.toLowerCase();
  const sep = lower.lastIndexOf("1");
  if (sep < 1 || sep + 7 > lower.length) {
    return { ok: false, code: "INVALID_BTC_ADDRESS", reason: "Bitcoin Bech32 address is missing separator '1' or truncated." };
  }

  const hrp = lower.slice(0, sep);
  if (!Object.prototype.hasOwnProperty.call(BTC_HRP_TO_NETWORK, hrp)) {
    return {
      ok: false,
      code: "INVALID_BTC_ADDRESS",
      reason: `Unsupported Bitcoin Bech32 HRP "${hrp}" (expected tb, bcrt, or bc).`,
    };
  }
  const network = BTC_HRP_TO_NETWORK[hrp];

  const data = [];
  for (const ch of lower.slice(sep + 1)) {
    const idx = BECH32_CHARSET.indexOf(ch);
    if (idx < 0) {
      return { ok: false, code: "INVALID_BTC_ADDRESS", reason: `Invalid Bech32 character "${ch}".` };
    }
    data.push(idx);
  }
  if (data.length < 7) {
    return { ok: false, code: "INVALID_BTC_ADDRESS", reason: "Bitcoin Bech32 address is too short." };
  }

  const witnessVersion = data[0];
  if (witnessVersion < 0 || witnessVersion > 16) {
    return { ok: false, code: "INVALID_BTC_ADDRESS", reason: `Invalid SegWit witness version ${witnessVersion}.` };
  }

  const expectedConst = witnessVersion === 0 ? BECH32_CONST : BECH32M_CONST;
  const check = bech32Polymod(bech32HrpExpand(hrp).concat(data));
  if (check !== expectedConst) {
    return {
      ok: false,
      code: "INVALID_BTC_ADDRESS",
      reason:
        witnessVersion === 0
          ? "Bitcoin Bech32 (BIP-173) checksum mismatch."
          : "Bitcoin Bech32m (BIP-350) checksum mismatch.",
    };
  }

  const program = convertBits5To8(data.slice(1, -6));
  if (!program) {
    return { ok: false, code: "INVALID_BTC_ADDRESS", reason: "Bitcoin Bech32 address has invalid bit padding." };
  }
  if (program.length < 2 || program.length > 40) {
    return { ok: false, code: "INVALID_BTC_ADDRESS", reason: `Invalid SegWit witness program length (${program.length} bytes).` };
  }
  if (witnessVersion === 0 && program.length !== 20 && program.length !== 32) {
    return {
      ok: false,
      code: "INVALID_BTC_ADDRESS",
      reason: `SegWit v0 witness program must be 20 bytes (P2WPKH) or 32 bytes (P2WSH), got ${program.length}.`,
    };
  }
  if (witnessVersion === 1 && program.length !== 32) {
    return {
      ok: false,
      code: "INVALID_BTC_ADDRESS",
      reason: `SegWit v1 Taproot witness program must be 32 bytes, got ${program.length}.`,
    };
  }

  const kind =
    witnessVersion === 0
      ? program.length === 20
        ? "p2wpkh"
        : "p2wsh"
      : witnessVersion === 1
        ? "p2tr"
        : `segwit_v${witnessVersion}`;

  return {
    ok: true,
    network,
    hrp,
    witnessVersion,
    program,
    kind,
    address: lower,
  };
}

/**
 * Validate a Bitcoin Bech32/Bech32m address against a required network (`"mainnet"`, `"signet"`, or `"regtest"`).
 * Fails closed on Mainnet (`bc1...`) if `BTC_MAINNET_ENABLED === false`.
 *
 * @param {unknown} addr
 * @param {"signet" | "regtest" | "mainnet"} [expectedNetwork]
 * @returns {{ ok: true, network: string, hrp: string, witnessVersion: number, program: Buffer, kind: string, address: string } | { ok: false, code: string, reason: string }}
 */
function validateBtcAddress(addr, expectedNetwork) {
  const decoded = decodeBtcBech32Address(addr);
  if (!decoded.ok) return decoded;
  if (decoded.network === "mainnet" && !BTC_MAINNET_ENABLED) {
    return {
      ok: false,
      code: "MAINNET_DISABLED",
      reason: "Bitcoin Mainnet addresses (bc1...) are refused while BTC_MAINNET_ENABLED is false.",
    };
  }
  if (expectedNetwork !== undefined) {
    const normExpected = String(expectedNetwork).trim().toLowerCase().replace(/^btc-/, "");
    if (normExpected === "mainnet" && !BTC_MAINNET_ENABLED) {
      return {
        ok: false,
        code: "MAINNET_DISABLED",
        reason: "Bitcoin Mainnet is disabled (BTC_MAINNET_ENABLED = false).",
      };
    }
    if (decoded.network !== normExpected) {
      return {
        ok: false,
        code: "WRONG_NETWORK_ADDRESS",
        reason: `Bitcoin address is for "${decoded.network}" (HRP "${decoded.hrp}"), expected "${normExpected}".`,
      };
    }
  }
  return decoded;
}

// ------------------------------------------------------------------ Parano1d Address Validation

function isAllZero32(buf) {
  let acc = 0;
  for (let i = 0; i < 32; i++) acc |= buf[i];
  return acc === 0;
}

/**
 * Validate a Parano1d `o1...` bech32m address (32-byte non-zero payload).
 * Returns an error string or `null` when valid.
 * @param {unknown} addr
 * @returns {string | null}
 */
function noidAddressProblem(addr) {
  if (typeof addr !== "string") return "bob_noid must be an o1... Parano1d bech32m address string.";
  const decoded = decodeBech32m(addr, "o", 32);
  if (!decoded.ok) return `bob_noid is not a valid Parano1d address (o1...): ${decoded.reason}.`;
  if (isAllZero32(decoded.bytes)) return "bob_noid must not be the all-zero Parano1d address.";
  return null;
}

// ------------------------------------------------------------------ Strict JSON Parser

function strictParseJson(text) {
  if (typeof text !== "string") {
    return { ok: false, code: "INVALID_JSON", why: "Invitation JSON must be a string." };
  }
  if (Buffer.byteLength(text, "utf8") > MAX_CODE_BYTES) {
    return {
      ok: false,
      code: "TOO_LARGE",
      why: `Invitation exceeds maximum allowed size (${MAX_CODE_BYTES} bytes).`,
    };
  }
  if (text.length === 0) {
    return { ok: false, code: "INVALID_JSON", why: "Invitation JSON is empty." };
  }
  if (text.charCodeAt(0) === 0xfeff || text.replace(/^[ \t\r\n]+/, "").charCodeAt(0) === 0xfeff) {
    return { ok: false, code: "BOM", why: "Invitation JSON must not start with a UTF-8 byte order mark." };
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, code: "INVALID_JSON", why: "Invitation is not valid JSON." };
  }

  let i = 0;
  const len = text.length;
  let failure = null;

  const fail = (code, why) => {
    if (!failure) failure = { ok: false, code, why };
  };
  const skipWs = () => {
    while (i < len && (text[i] === " " || text[i] === "\t" || text[i] === "\r" || text[i] === "\n")) {
      i++;
    }
  };
  const readRawStringBody = () => {
    let out = "";
    i++; // opening quote
    while (i < len && text[i] !== '"') {
      if (text[i] === "\\") {
        const step = text[i + 1] === "u" ? 6 : 2;
        out += text.slice(i, i + step);
        i += step;
      } else {
        out += text[i++];
      }
    }
    i++; // closing quote
    return out;
  };

  const scanValue = (depth) => {
    if (failure) return;
    if (depth > MAX_JSON_DEPTH) {
      fail("INVALID_JSON", "Invitation JSON is nested too deeply.");
      return;
    }
    skipWs();
    const ch = text[i];
    if (ch === "{") {
      i++;
      const seen = new Set();
      skipWs();
      if (text[i] === "}") {
        i++;
        return;
      }
      for (;;) {
        if (failure) return;
        skipWs();
        const rawKey = readRawStringBody();
        const key = JSON.parse(`"${rawKey}"`);
        if (FORBIDDEN_PROTO_KEY_SET.has(key)) {
          fail("PROTOTYPE_POLLUTION", `Invitation contains forbidden prototype key "${key}".`);
          return;
        }
        if (FORBIDDEN_SECRET_KEY_RE.test(key)) {
          fail("FORBIDDEN_SECRET_KEY", "Invitation must never carry secret, seed, WIF, private key, mnemonic, or preimage fields.");
          return;
        }
        if (seen.has(key)) {
          fail("DUPLICATE_KEY", `Invitation contains duplicate JSON key "${key}".`);
          return;
        }
        seen.add(key);
        skipWs();
        i++; // colon
        scanValue(depth + 1);
        if (failure) return;
        skipWs();
        if (text[i] === ",") {
          i++;
          continue;
        }
        i++; // closing brace
        return;
      }
    }
    if (ch === "[") {
      i++;
      skipWs();
      if (text[i] === "]") {
        i++;
        return;
      }
      for (;;) {
        scanValue(depth + 1);
        if (failure) return;
        skipWs();
        if (text[i] === ",") {
          i++;
          continue;
        }
        i++; // closing bracket
        return;
      }
    }
    if (ch === '"') {
      readRawStringBody();
      return;
    }
    while (
      i < len &&
      text[i] !== "," &&
      text[i] !== "}" &&
      text[i] !== "]" &&
      text[i] !== " " &&
      text[i] !== "\t" &&
      text[i] !== "\r" &&
      text[i] !== "\n"
    ) {
      i++;
    }
  };

  scanValue(0);
  if (failure) return failure;
  skipWs();
  if (i !== len) {
    return { ok: false, code: "INVALID_JSON", why: "Invitation JSON has unexpected trailing content." };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, code: "INVALID_JSON", why: "Invitation root value must be a JSON object." };
  }
  return { ok: true, value: parsed };
}

// ------------------------------------------------------------------ Exact BigInt Decimal Helpers

/**
 * Format whole base units (`bigint` or non-negative base-10 integer string) as an exact
 * decimal string with no trailing fractional zeros.
 * @param {bigint | string} unitsBigInt
 * @param {number} decimals
 * @returns {string}
 */
function formatUnits(unitsBigInt, decimals) {
  if (typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new RangeError(`decimals must be an integer in 0..18, got ${String(decimals)}`);
  }
  let n;
  if (typeof unitsBigInt === "bigint") {
    n = unitsBigInt;
  } else if (typeof unitsBigInt === "string" && NONNEG_INT_RE.test(unitsBigInt)) {
    n = BigInt(unitsBigInt);
  } else {
    throw new TypeError("unitsBigInt must be a non-negative BigInt or base-10 integer string");
  }
  if (n < 0n) {
    throw new RangeError("unitsBigInt must be non-negative");
  }
  if (decimals === 0) return n.toString();

  const unit = 10n ** BigInt(decimals);
  const whole = n / unit;
  const frac = (n % unit).toString().padStart(decimals, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/**
 * Format whole satoshis (`bigint` or non-negative base-10 integer string) into an exact
 * BTC decimal string with up to 8 decimal places and no trailing zeros:
 *   `formatSatsToBtc(100_000n) === "0.001"`
 *   `formatSatsToBtc(100_000_000n) === "1"`
 *   `formatSatsToBtc("5000") === "0.00005"`
 *
 * @param {bigint | string} sats
 * @returns {string}
 */
function formatSatsToBtc(sats) {
  return formatUnits(sats, 8);
}

/**
 * Parse a non-negative BTC decimal string into exact whole satoshis (`bigint`) without
 * floating-point arithmetic. Rejects negative numbers, >8 fractional digits, scientific notation,
 * or non-string values.
 *
 * @param {string} btcStr
 * @returns {bigint}
 */
function parseBtcToSats(btcStr) {
  if (typeof btcStr !== "string") {
    throw new TypeError("BTC amount must be a decimal string");
  }
  const trimmed = btcStr.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
  if (!DECIMAL_RE.test(trimmed)) {
    throw new RangeError("BTC amount must be a non-negative base-10 decimal string");
  }
  const [whole, frac = ""] = trimmed.split(".");
  if (frac.length > 8) {
    throw new RangeError("BTC amount cannot have more than 8 decimal places (satoshi precision)");
  }
  const sats = BigInt(whole) * SATS_PER_BTC + BigInt(frac.padEnd(8, "0") || "0");
  if (sats > MAX_U64) {
    throw new RangeError("BTC satoshi amount exceeds u64 range");
  }
  return sats;
}

/**
 * Compute implied exchange rate in NOID per 1 whole BTC using exact BigInt fixed-point arithmetic
 * (rounded half-up to `precision` decimals, default `6`, trailing zeros stripped).
 * Returns `null` on zero or invalid inputs.
 *
 *   `(noidMicro / 10^6) / (sats / 10^8) = (noidMicro * 10^8) / (sats * 10^6)`
 *
 * @param {bigint | string} noidMicro
 * @param {bigint | string} sats
 * @param {number} [precision=6]
 * @returns {string | null}
 */
function impliedNoidPerBtc(noidMicro, sats, precision = 6) {
  if (typeof precision !== "number" || !Number.isInteger(precision) || precision < 0 || precision > 18) {
    return null;
  }

  let nMicro;
  if (typeof noidMicro === "bigint") nMicro = noidMicro;
  else if (typeof noidMicro === "string" && POSITIVE_INT_RE.test(noidMicro)) nMicro = BigInt(noidMicro);
  else return null;

  let satsBig;
  if (typeof sats === "bigint") satsBig = sats;
  else if (typeof sats === "string" && POSITIVE_INT_RE.test(sats)) satsBig = BigInt(sats);
  else return null;

  if (nMicro <= 0n || satsBig <= 0n) return null;

  const num = nMicro * SATS_PER_BTC;
  const den = satsBig * 1_000_000n;
  const scale = 10n ** BigInt(precision);
  const scaled = (num * scale * 2n + den) / (den * 2n);
  return formatUnits(scaled, precision);
}

// ------------------------------------------------------------------ Canonical Framing & Validation

function encodeCanonicalEnvelope(canonicalJson) {
  const payload = Buffer.from(canonicalJson, "utf8");
  const checksum = crypto.createHash("sha256").update(payload).digest().subarray(0, CHECKSUM_BYTES);
  return CODE_PREFIX + Buffer.concat([payload, checksum]).toString("base64url");
}

function isMainnetNetworkValue(val) {
  if (typeof val !== "string") return false;
  const lower = val.trim().toLowerCase();
  return lower === "mainnet" || lower === "btc-mainnet" || lower === "bitcoin";
}

/**
 * Validate a parsed v: 4 Bitcoin invitation object and derive canonical JSON, canonical
 * `no1dinv1:` code, and normalized display fields.
 * Caller `opts` can NEVER bypass `BTC_MAINNET_ENABLED` when set to `false`.
 */
function validateBtcInvitationObject(o, _opts) {
  const fail = (code, why) => ({ ok: false, code, why });

  if (!isPlainObject(o)) {
    return fail("INVALID_JSON", "Invitation must be a plain object.");
  }

  if (Object.getOwnPropertySymbols(o).length > 0) {
    return fail("UNKNOWN_KEY", "Invitation object must not contain symbol keys.");
  }
  const keys = Object.getOwnPropertyNames(o);
  for (const k of keys) {
    if (FORBIDDEN_PROTO_KEY_SET.has(k)) {
      return fail("PROTOTYPE_POLLUTION", `Invitation contains forbidden prototype key "${k}".`);
    }
    if (FORBIDDEN_SECRET_KEY_RE.test(k)) {
      return fail("FORBIDDEN_SECRET_KEY", "Invitation must never carry secret, seed, WIF, private key, mnemonic, or preimage fields.");
    }
  }

  if (o.kind !== KIND) {
    return fail("INVALID_KIND", `Invitation kind must be "${KIND}".`);
  }

  if (typeof o.v !== "number" || !Number.isInteger(o.v) || o.v !== BTC_INVITE_VERSION) {
    const label = typeof o.v === "number" && Number.isInteger(o.v) ? `v=${o.v}` : "non-v4";
    return fail(
      "UNSUPPORTED_VERSION",
      `Unsupported invitation version (${label}): expected v=${BTC_INVITE_VERSION} for Bitcoin invitations.`
    );
  }

  // Exact 9-key schema check for v: 4 (rejects unknown keys & ETH/ERC-20/Solana cross-version bleed).
  for (const k of keys) {
    if (!BTC_INVITE_KEY_SET.has(k)) {
      return fail("UNKNOWN_KEY", `Invitation contains unexpected field "${k}".`);
    }
  }
  for (const k of BTC_INVITE_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(o, k)) {
      return fail("MISSING_KEY", `Invitation is missing required field "${k}".`);
    }
  }

  if (o.chain !== BTC_CHAIN) {
    return fail("INVALID_CHAIN", `Invitation chain must be "${BTC_CHAIN}".`);
  }

  // Fail-closed Mainnet check BEFORE generic network validation — caller opts CANNOT bypass this.
  if (isMainnetNetworkValue(o.network) && !BTC_MAINNET_ENABLED) {
    return fail(
      "MAINNET_DISABLED",
      "Bitcoin mainnet (btc-mainnet) is disabled (BTC_MAINNET_ENABLED = false): refusing fail-closed."
    );
  }

  if (typeof o.network !== "string" || !Object.prototype.hasOwnProperty.call(BTC_NETWORK_SPECS, o.network)) {
    return fail("INVALID_NETWORK", "Invitation network must be mainnet, signet, or regtest.");
  }
  const netSpec = BTC_NETWORK_SPECS[o.network];
  if (netSpec.network === "mainnet" && !BTC_MAINNET_ENABLED) {
    return fail(
      "MAINNET_DISABLED",
      "Bitcoin mainnet (btc-mainnet) is disabled (BTC_MAINNET_ENABLED = false): refusing fail-closed."
    );
  }

  if (typeof o.contract_version !== "number" || (o.contract_version !== 1 && o.contract_version !== 2)) {
    return fail(
      "INVALID_CONTRACT_VERSION",
      "contract_version must be integer 1 or 2 for Bitcoin invitations."
    );
  }

  // NOID amount validation (base-10 positive integer string, dust guard >= 10,000 micro-NOID, <= profile cap).
  if (typeof o.noid_micronoid !== "string" || !POSITIVE_INT_RE.test(o.noid_micronoid)) {
    return fail("INVALID_AMOUNT", "noid_micronoid must be a positive base-10 integer string.");
  }
  const noidMicro = BigInt(o.noid_micronoid);
  if (noidMicro < netSpec.minNoidMicro) {
    return fail(
      "BELOW_DUST_FLOOR",
      `noid_micronoid is below the minimum dust floor (${netSpec.minNoidMicro.toString()} micro-NOID).`
    );
  }
  if (noidMicro > netSpec.maxNoidMicro) {
    return fail(
      "OVER_CAP",
      `noid_micronoid exceeds the ${o.network} cap (${netSpec.maxNoidMicro.toString()} micro-NOID).`
    );
  }

  // Bitcoin satoshi amount validation (base-10 positive integer string, [minLockSats, maxLockSats]).
  if (typeof o.btc_sats !== "string" || !POSITIVE_INT_RE.test(o.btc_sats)) {
    return fail("INVALID_AMOUNT", "btc_sats must be a positive base-10 integer string.");
  }
  const satsBig = BigInt(o.btc_sats);
  if (satsBig > MAX_U64) {
    return fail("OVER_CAP", "btc_sats exceeds u64 range.");
  }
  if (satsBig < netSpec.minLockSats) {
    return fail(
      "BELOW_MIN_LOCK",
      `btc_sats is below the ${o.network} minimum lock (${netSpec.minLockSats.toString()} sats).`
    );
  }
  if (satsBig > netSpec.maxLockSats) {
    return fail(
      "OVER_CAP",
      `btc_sats exceeds the ${o.network} cap (${netSpec.maxLockSats.toString()} sats).`
    );
  }

  // Parano1d bech32m address validation.
  const noidErr = noidAddressProblem(o.bob_noid);
  if (noidErr) {
    return fail("INVALID_BOB_NOID", noidErr);
  }

  // Bob's compressed 33-byte secp256k1 pubkey validation (canonical 66 lowercase hex, on-curve Legendre check).
  const pkCheck = validateCompressedPubkey(o.bob_btc_pubkey, { requireCanonicalLowerHex: true });
  if (!pkCheck.ok) {
    return fail("INVALID_BOB_BTC_PUBKEY", `bob_btc_pubkey invalid: ${pkCheck.reason}`);
  }

  const invite = Object.freeze({
    kind: KIND,
    v: BTC_INVITE_VERSION,
    chain: BTC_CHAIN,
    network: o.network,
    contract_version: o.contract_version,
    noid_micronoid: o.noid_micronoid,
    btc_sats: o.btc_sats,
    bob_noid: o.bob_noid,
    bob_btc_pubkey: o.bob_btc_pubkey,
  });

  const canonicalJson = JSON.stringify(invite);
  const canonicalCode = encodeCanonicalEnvelope(canonicalJson);
  if (Buffer.byteLength(canonicalCode, "utf8") > MAX_CODE_BYTES) {
    return fail("TOO_LARGE", `Canonical invitation code exceeds ${MAX_CODE_BYTES} bytes.`);
  }

  const fields = Object.freeze({
    role: "alice",
    chain: BTC_CHAIN,
    network: o.network,
    profile: netSpec.profile,
    genesis_hash: netSpec.genesisHash,
    bech32_hrp: netSpec.bech32Hrp,
    p2wsh_prefix: netSpec.p2wshPrefix,
    asset: "BTC",
    symbol: "BTC",
    decimals: 8,
    contract_version: String(o.contract_version),
    noid_micronoid: o.noid_micronoid,
    noid_amount: formatUnits(noidMicro, 6),
    btc_sats: o.btc_sats,
    btc_amount: formatSatsToBtc(satsBig),
    implied_noid_per_btc: impliedNoidPerBtc(noidMicro, satsBig),
    bob_noid: o.bob_noid,
    bob_btc_pubkey: o.bob_btc_pubkey,
  });

  return { ok: true, invite, fields, canonicalJson, canonicalCode };
}

// ------------------------------------------------------------------ Public Codec API

/**
 * Build and validate a canonical `v: 4` Bitcoin invitation object.
 * Applies the exact same fail-closed validator as `parseBtcInvitationJson`.
 * Throws `Error` (with `.code`) on any violation, including `MAINNET_DISABLED`.
 *
 * @param {object} params
 * @param {object} [opts]
 * @returns {Readonly<object>}
 */
function buildBtcInvitation(params, opts) {
  if (!isPlainObject(params)) {
    throw Object.assign(new Error("Bitcoin invitation parameters must be a plain object."), { code: "INVALID_JSON" });
  }
  if (Object.getOwnPropertySymbols(params).length > 0) {
    throw Object.assign(new Error("Invitation parameters must not contain symbol keys."), { code: "UNKNOWN_KEY" });
  }
  for (const k of Object.getOwnPropertyNames(params)) {
    if (FORBIDDEN_PROTO_KEY_SET.has(k)) {
      throw Object.assign(new Error(`Invitation parameters contain forbidden prototype key "${k}".`), {
        code: "PROTOTYPE_POLLUTION",
      });
    }
    if (FORBIDDEN_SECRET_KEY_RE.test(k)) {
      throw Object.assign(
        new Error("Invitation parameters must never carry secret, seed, WIF, private key, mnemonic, or preimage fields."),
        { code: "FORBIDDEN_SECRET_KEY" }
      );
    }
    if (!BUILD_PARAM_KEY_SET.has(k)) {
      throw Object.assign(new Error(`Invitation parameters contain unexpected field "${k}".`), {
        code: "UNKNOWN_KEY",
      });
    }
  }

  const normalizeAmount = (val) => (typeof val === "bigint" ? val.toString() : val);

  const candidate = {
    kind: params.kind !== undefined ? params.kind : KIND,
    v: params.v !== undefined ? params.v : BTC_INVITE_VERSION,
    chain: params.chain !== undefined ? params.chain : BTC_CHAIN,
    network: params.network,
    contract_version: params.contract_version !== undefined ? params.contract_version : 1,
    noid_micronoid: normalizeAmount(params.noid_micronoid),
    btc_sats: normalizeAmount(params.btc_sats),
    bob_noid: params.bob_noid,
    bob_btc_pubkey: params.bob_btc_pubkey,
  };

  const checked = validateBtcInvitationObject(candidate, opts);
  if (!checked.ok) {
    throw Object.assign(new Error(checked.why), { code: checked.code });
  }
  return checked.invite;
}

/**
 * Parse and strictly validate raw `v: 4` Bitcoin invitation JSON text.
 * Never throws on untrusted input.
 *
 * @param {string} text
 * @param {object} [opts]
 * @returns {{ ok: true, invite: Readonly<object>, fields: Readonly<object>, canonicalJson: string, canonicalCode: string } | { ok: false, code: string, why: string }}
 */
function parseBtcInvitationJson(text, opts) {
  const parsed = strictParseJson(text);
  if (!parsed.ok) return parsed;
  return validateBtcInvitationObject(parsed.value, opts);
}

/**
 * Encode a validated `v: 4` Bitcoin invitation (object or raw JSON string) into the canonical
 * `no1dinv1:` compact invite string. Re-verifies via `decodeBtcInvite` before returning.
 * Throws `Error` (with `.code`) on any violation.
 *
 * @param {object | string} invite
 * @param {object} [opts]
 * @returns {string}
 */
function encodeBtcInvite(invite, opts) {
  let checked;
  if (typeof invite === "string") {
    checked = parseBtcInvitationJson(invite, opts);
  } else {
    checked = validateBtcInvitationObject(invite, opts);
  }
  if (!checked.ok) {
    throw Object.assign(new Error(checked.why), { code: checked.code });
  }
  const roundTrip = decodeBtcInvite(checked.canonicalCode, opts);
  if (!roundTrip.ok) {
    throw Object.assign(new Error(roundTrip.why), { code: roundTrip.code });
  }
  return checked.canonicalCode;
}

/**
 * Strictly decode and validate a `no1dinv1:` compact invite code as a `v: 4` Bitcoin invitation.
 * Enforces size limit (<= 2048 B), BOM rejection, exact `no1dinv1:` prefix, canonical base64url,
 * 4-byte SHA-256 checksum, fatal UTF-8 decoding, strict JSON scan, and all Bitcoin safety gates.
 * Never throws on untrusted input.
 *
 * @param {string} input
 * @param {object} [opts]
 * @returns {{ ok: true, invite: Readonly<object>, fields: Readonly<object>, canonicalJson: string, canonicalCode: string } | { ok: false, code: string, why: string }}
 */
function decodeBtcInvite(input, opts) {
  const fail = (code, why) => ({ ok: false, code, why });

  if (typeof input !== "string") {
    return fail("INVALID_PREFIX", "Invitation code must be a string.");
  }
  if (Buffer.byteLength(input, "utf8") > MAX_CODE_BYTES) {
    return fail("TOO_LARGE", `Invitation code exceeds maximum allowed size (${MAX_CODE_BYTES} bytes).`);
  }
  if (input.charCodeAt(0) === 0xfeff) {
    return fail("BOM", "Invitation code must not start with a UTF-8 byte order mark.");
  }

  const trimmed = input.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
  if (!trimmed) {
    return fail("INVALID_PREFIX", "Invitation code is empty.");
  }
  if (trimmed.charCodeAt(0) === 0xfeff) {
    return fail("BOM", "Invitation code must not contain a UTF-8 byte order mark.");
  }
  if (!trimmed.startsWith(CODE_PREFIX)) {
    return fail("INVALID_PREFIX", `Invitation code must start with "${CODE_PREFIX}".`);
  }

  const body = trimmed.slice(CODE_PREFIX.length);
  if (!body || !BASE64URL_RE.test(body)) {
    return fail("INVALID_BASE64URL", "Invitation code body is not valid base64url.");
  }

  const raw = Buffer.from(body, "base64url");
  if (raw.toString("base64url") !== body) {
    return fail("INVALID_BASE64URL", "Invitation code body is not canonical base64url.");
  }
  if (raw.length <= CHECKSUM_BYTES) {
    return fail("BAD_CHECKSUM", "Invitation code is truncated.");
  }

  const payload = raw.subarray(0, raw.length - CHECKSUM_BYTES);
  const gotChecksum = raw.subarray(raw.length - CHECKSUM_BYTES);
  const wantChecksum = crypto.createHash("sha256").update(payload).digest().subarray(0, CHECKSUM_BYTES);
  if (!crypto.timingSafeEqual(gotChecksum, wantChecksum)) {
    return fail("BAD_CHECKSUM", "Invitation code checksum mismatch.");
  }

  if (payload.length >= 3 && payload[0] === 0xef && payload[1] === 0xbb && payload[2] === 0xbf) {
    return fail("BOM", "Invitation payload must not start with a UTF-8 byte order mark.");
  }

  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(payload);
  } catch {
    return fail("INVALID_UTF8", "Invitation payload is not valid UTF-8.");
  }

  return parseBtcInvitationJson(text, opts);
}

/**
 * Convenience parser accepting either a `no1dinv1:` invite code or raw JSON text.
 * Never throws on untrusted input.
 *
 * @param {string} input
 * @param {object} [opts]
 */
function parseBtcInvite(input, opts) {
  if (typeof input !== "string") {
    return { ok: false, code: "INVALID_JSON", why: "Invitation input must be a string." };
  }
  if (Buffer.byteLength(input, "utf8") > MAX_CODE_BYTES) {
    return {
      ok: false,
      code: "TOO_LARGE",
      why: `Invitation exceeds maximum allowed size (${MAX_CODE_BYTES} bytes).`,
    };
  }
  if (input.charCodeAt(0) === 0xfeff) {
    return { ok: false, code: "BOM", why: "Invitation must not start with a UTF-8 byte order mark." };
  }
  const trimmed = input.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
  if (trimmed.startsWith(CODE_PREFIX)) {
    return decodeBtcInvite(input, opts);
  }
  return parseBtcInvitationJson(input, opts);
}

module.exports = {
  // Envelope & schema constants
  KIND,
  BTC_INVITE_VERSION,
  BTC_CHAIN,
  CODE_PREFIX,
  CHECKSUM_BYTES,
  MAX_CODE_BYTES,
  BTC_INVITE_KEYS,
  FORBIDDEN_PROTO_KEYS,

  // Pinned Bitcoin constants & profile specs
  BTC_MAINNET_ENABLED,
  BTC_P2WSH_DUST_SATS,
  BTC_MAX_LOCKTIME_HEIGHT,
  MIN_NOID_MICRO,
  SATS_PER_BTC,
  BTC_MAINNET_GENESIS,
  BTC_SIGNET_GENESIS,
  BTC_REGTEST_GENESIS,
  BTC_GENESIS_HASHES,
  BTC_NETWORK_SPECS,
  BTC_PROFILE_SPECS,

  // Secp256k1 & Bech32/Bech32m primitives
  SECP256K1_P,
  validateCompressedPubkey,
  isValidCompressedSecp256k1Pubkey,
  decodeBtcBech32Address,
  validateBtcAddress,
  noidAddressProblem,

  // Exact BigInt decimal helpers
  formatUnits,
  formatSatsToBtc,
  parseBtcToSats,
  impliedNoidPerBtc,

  // Codec & validator API
  buildBtcInvitation,
  encodeBtcInvite,
  decodeBtcInvite,
  parseBtcInvitationJson,
  parseBtcInvite,
};
