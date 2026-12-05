"use strict";
/*
 * Solana (`SOL`, SPL `USDT`, SPL `USDC`) `no1dinv1:` v: 3 invitation codec & validator.
 *
 * Self-contained zero-dependency module (Node.js built-ins + `./bech32.js` only) with exact
 * cryptographic, cap, mint, and address parity against:
 *   - `swap-cli/src/sol_params.rs` (profiles, genesis hashes, mints, caps, 890,880 rent floor, mainnet fail-closed)
 *   - `swap-cli/src/solkey.rs` & `sol/src/codec.js` (reserved Solana program/sysvar/mint denylist)
 *   - `sol/src/base58.js` (canonical bijective 32-byte Base58 codec)
 *   - `sol/src/ed25519.js` (exact `curve25519-dalek` `CompressedEdwardsY::decompress` parity)
 *   - `ui/app/lib/invitation.js` (`no1dinv1:` prefix + 4-byte SHA-256 checksum framing)
 *
 * Untrusted input is treated fail-closed throughout: strict size limit (2048 B), BOM refusal,
 * canonical base64url + 4-byte SHA-256 checksum, strict JSON scan rejecting duplicate keys,
 * prototype-pollution keys, forbidden secret fields, unknown/cross-version keys, off-curve PDAs,
 * reserved Solana IDs, and unpinned mainnet deployments.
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
const SOL_INVITE_VERSION = 3;
const SOL_CHAIN = "solana";
const CODE_PREFIX = "no1dinv1:";
const CHECKSUM_BYTES = 4;
const MAX_CODE_BYTES = 2048;
const MAX_JSON_DEPTH = 4;

const SOL_INVITE_KEYS = Object.freeze([
  "kind",
  "v",
  "chain",
  "network",
  "asset",
  "mint",
  "program",
  "contract_version",
  "noid_micronoid",
  "sol_amount_units",
  "bob_noid",
  "bob_sol",
]);
const SOL_INVITE_KEY_SET = new Set(SOL_INVITE_KEYS);

const BUILD_PARAM_KEY_SET = new Set([
  "network",
  "asset",
  "mint",
  "program",
  "contract_version",
  "noid_micronoid",
  "sol_amount_units",
  "bob_noid",
  "bob_sol",
  "kind",
  "v",
  "chain",
]);

const FORBIDDEN_PROTO_KEYS = Object.freeze(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_PROTO_KEY_SET = new Set(FORBIDDEN_PROTO_KEYS);

// Reject any key carrying secret/key/preimage/seed material at any JSON depth.
const FORBIDDEN_SECRET_KEY_RE =
  /(?:^|[_-])(?:secret|seed|preimage|mnemonic|passphrase|password|keypair|privkey|wif|xprv|nsec)(?:$|[_-])|secret|preimage|mnemonic|passphrase|private[_-]?key|priv[_-]?key|secret[_-]?key|signing[_-]?key|sol[_-]?key|eth[_-]?key|swap[_-]?key|seed[_-]?hex|seedhex|keypair/i;

const POSITIVE_INT_RE = /^[1-9][0-9]{0,29}$/;
const NONNEG_INT_RE = /^(?:0|[1-9][0-9]*)$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const MAX_U64 = (1n << 64n) - 1n;

// ------------------------------------------------------------------ Pinned Solana Constants

const SYSTEM_PROGRAM_ID_B58 = "11111111111111111111111111111111";
const NATIVE_SOL_MINT_B58 = SYSTEM_PROGRAM_ID_B58;
const SPL_TOKEN_PROGRAM_ID_B58 = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const SPL_TOKEN_2022_PROGRAM_ID_B58 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const ASSOCIATED_TOKEN_PROGRAM_ID_B58 = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const COMPUTE_BUDGET_PROGRAM_ID_B58 = "ComputeBudget111111111111111111111111111111";
const BPF_LOADER_UPGRADEABLE_ID_B58 = "BPFLoaderUpgradeab1e11111111111111111111111";

const MAINNET_USDT_MINT_B58 = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const MAINNET_USDC_MINT_B58 = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const DEVNET_USDC_MINT_B58 = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const WRAPPED_SOL_MINT_B58 = "So11111111111111111111111111111111111111112";

const MAINNET_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

const SOLANA_RENT_EXEMPT_ZERO_BYTES = 890_880n;
const MIN_NATIVE_SOL_LAMPORTS = SOLANA_RENT_EXEMPT_ZERO_BYTES;
const MIN_NOID_MICRO = 10_000n;

// Exact 9 reserved IDs mirrored from `swap-cli/src/sol_params.rs`, `swap-cli/src/solkey.rs`,
// and `sol/src/codec.js`.
const SOL_RESERVED_CORE_IDS = Object.freeze([
  SYSTEM_PROGRAM_ID_B58,
  SPL_TOKEN_PROGRAM_ID_B58,
  SPL_TOKEN_2022_PROGRAM_ID_B58,
  ASSOCIATED_TOKEN_PROGRAM_ID_B58,
  COMPUTE_BUDGET_PROGRAM_ID_B58,
  BPF_LOADER_UPGRADEABLE_ID_B58,
  MAINNET_USDT_MINT_B58,
  MAINNET_USDC_MINT_B58,
  DEVNET_USDC_MINT_B58,
]);

const SOL_RESERVED_BUILTIN_IDS = Object.freeze([
  WRAPPED_SOL_MINT_B58,
  "BPFLoader1111111111111111111111111111111111",
  "BPFLoader2111111111111111111111111111111111",
  "NativeLoader1111111111111111111111111111111",
  "Vote111111111111111111111111111111111111111",
  "Stake11111111111111111111111111111111111111",
  "Ed25519SigVerify111111111111111111111111111",
  "KeccakSecp256k11111111111111111111111111111",
]);

const SOL_RESERVED_SYSVAR_IDS = Object.freeze([
  "Sysvar1111111111111111111111111111111111111",
  "SysvarC1ock11111111111111111111111111111111",
  "SysvarRent111111111111111111111111111111111",
  "Sysvar1nstructions1111111111111111111111111",
  "SysvarRecentB1ockHashes11111111111111111111",
  "SysvarS1otHashes111111111111111111111111111",
  "SysvarS1otHistory11111111111111111111111111",
  "SysvarStakeHistory1111111111111111111111111",
  "SysvarEpochSchedu1e111111111111111111111111",
  "SysvarFees111111111111111111111111111111111",
  "SysvarRewards111111111111111111111111111111",
  "SysvarEpochRewards1111111111111111111111111",
  "SysvarLastRestartS1ot1111111111111111111111",
]);

const SOL_RESERVED_PUBKEYS = Object.freeze([
  ...SOL_RESERVED_CORE_IDS,
  ...SOL_RESERVED_BUILTIN_IDS,
  ...SOL_RESERVED_SYSVAR_IDS,
]);
const SOL_RESERVED_PUBKEY_SET = new Set(SOL_RESERVED_PUBKEYS);

const SOL_GENESIS_HASHES = nullProtoMap({
  mainnet: MAINNET_GENESIS_HASH,
  devnet: DEVNET_GENESIS_HASH,
  localnet: null,
});

// Program pins: mainnet is pinned to the live immutable Mainnet-Beta HTLC program (`--final`, dual-RPC ELF-verified).
const SOL_PINNED_PROGRAMS = nullProtoMap({
  mainnet: "28uXQfRZ6XRRMDbet4XCPKvikuigLwxyz4uKLNucL1TW",
  devnet: null,
  localnet: null,
});

// Exact profile caps mirrored from `swap-cli/src/sol_params.rs` (`SOL_MAINNET`, `SOL_DEVNET`, `SOL_REHEARSAL`).
const SOL_NETWORK_SPECS = nullProtoMap({
  mainnet: Object.freeze({
    network: "mainnet",
    profile: "sol-mainnet",
    cluster: "mainnet-beta",
    genesisHash: MAINNET_GENESIS_HASH,
    pinnedProgram: SOL_PINNED_PROGRAMS.mainnet,
    minNoidMicro: MIN_NOID_MICRO,
    maxNoidMicro: 500_000_000n,
    maxSolLamports: 25_000_000_000n,
    maxSplUnits: 2_500_000_000n,
    minNativeSolLamports: SOLANA_RENT_EXEMPT_ZERO_BYTES,
  }),
  devnet: Object.freeze({
    network: "devnet",
    profile: "sol-devnet",
    cluster: "devnet",
    genesisHash: DEVNET_GENESIS_HASH,
    pinnedProgram: SOL_PINNED_PROGRAMS.devnet,
    minNoidMicro: MIN_NOID_MICRO,
    maxNoidMicro: 20_000_000n,
    maxSolLamports: 500_000_000n,
    maxSplUnits: 25_000_000n,
    minNativeSolLamports: SOLANA_RENT_EXEMPT_ZERO_BYTES,
  }),
  localnet: Object.freeze({
    network: "localnet",
    profile: "sol-rehearsal",
    cluster: "localnet",
    genesisHash: null,
    pinnedProgram: SOL_PINNED_PROGRAMS.localnet,
    minNoidMicro: MIN_NOID_MICRO,
    maxNoidMicro: 20_000_000n,
    maxSolLamports: 500_000_000n,
    maxSplUnits: 25_000_000n,
    minNativeSolLamports: SOLANA_RENT_EXEMPT_ZERO_BYTES,
  }),
});

// Exact allowlisted Solana assets per network (USDT strictly listed before USDC where allowed).
const SOL_ASSET_SPECS = nullProtoMap({
  mainnet: nullProtoMap({
    SOL: Object.freeze({
      asset: "SOL",
      symbol: "SOL",
      decimals: 9,
      isNative: true,
      mint: null,
      issuer: null,
      hasFreezeAuthority: false,
      minBaseUnits: SOLANA_RENT_EXEMPT_ZERO_BYTES,
      maxBaseUnits: SOL_NETWORK_SPECS.mainnet.maxSolLamports,
    }),
    USDT: Object.freeze({
      asset: "USDT",
      symbol: "USDT",
      decimals: 6,
      isNative: false,
      mint: MAINNET_USDT_MINT_B58,
      issuer: "Tether",
      hasFreezeAuthority: true,
      minBaseUnits: 1n,
      maxBaseUnits: SOL_NETWORK_SPECS.mainnet.maxSplUnits,
    }),
    USDC: Object.freeze({
      asset: "USDC",
      symbol: "USDC",
      decimals: 6,
      isNative: false,
      mint: MAINNET_USDC_MINT_B58,
      issuer: "Circle",
      hasFreezeAuthority: true,
      minBaseUnits: 1n,
      maxBaseUnits: SOL_NETWORK_SPECS.mainnet.maxSplUnits,
    }),
  }),
  devnet: nullProtoMap({
    SOL: Object.freeze({
      asset: "SOL",
      symbol: "SOL",
      decimals: 9,
      isNative: true,
      mint: null,
      issuer: null,
      hasFreezeAuthority: false,
      minBaseUnits: SOLANA_RENT_EXEMPT_ZERO_BYTES,
      maxBaseUnits: SOL_NETWORK_SPECS.devnet.maxSolLamports,
    }),
    USDC: Object.freeze({
      asset: "USDC",
      symbol: "USDC",
      decimals: 6,
      isNative: false,
      mint: DEVNET_USDC_MINT_B58,
      issuer: "Circle",
      hasFreezeAuthority: true,
      minBaseUnits: 1n,
      maxBaseUnits: SOL_NETWORK_SPECS.devnet.maxSplUnits,
    }),
  }),
  localnet: nullProtoMap({
    SOL: Object.freeze({
      asset: "SOL",
      symbol: "SOL",
      decimals: 9,
      isNative: true,
      mint: null,
      issuer: null,
      hasFreezeAuthority: false,
      minBaseUnits: SOLANA_RENT_EXEMPT_ZERO_BYTES,
      maxBaseUnits: SOL_NETWORK_SPECS.localnet.maxSolLamports,
    }),
    USDC: Object.freeze({
      asset: "USDC",
      symbol: "USDC",
      decimals: 6,
      isNative: false,
      mint: DEVNET_USDC_MINT_B58,
      issuer: "Circle",
      hasFreezeAuthority: true,
      minBaseUnits: 1n,
      maxBaseUnits: SOL_NETWORK_SPECS.localnet.maxSplUnits,
    }),
  }),
});

// ------------------------------------------------------------------ Canonical Base58 (sol/src/base58.js parity)

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_PUBKEY_MAX_LEN = 44;
const MAX_U256 = (1n << 256n) - 1n;

const DIGIT_MAP = new Int8Array(128).fill(-1);
for (let i = 0; i < BASE58_ALPHABET.length; i++) {
  DIGIT_MAP[BASE58_ALPHABET.charCodeAt(i)] = i;
}

/**
 * Encode an arbitrary byte buffer into canonical Bitcoin/Solana Base58.
 * @param {Buffer | Uint8Array} buf
 * @returns {string}
 */
function encodeBase58(buf) {
  if (!(buf instanceof Uint8Array)) {
    throw new TypeError("encodeBase58 input must be a Buffer or Uint8Array");
  }
  if (buf.length === 0) return "";

  let zeros = 0;
  while (zeros < buf.length && buf[zeros] === 0) zeros++;
  if (zeros === buf.length) return "1".repeat(zeros);

  let value = 0n;
  for (let i = zeros; i < buf.length; i++) {
    value = (value << 8n) | BigInt(buf[i]);
  }

  const chars = [];
  while (value > 0n) {
    chars.push(BASE58_ALPHABET[Number(value % 58n)]);
    value /= 58n;
  }
  chars.reverse();
  return "1".repeat(zeros) + chars.join("");
}

/**
 * Decode a non-empty canonical Base58 string into a Buffer.
 * @param {string} str
 * @returns {Buffer}
 */
function decodeBase58(str) {
  if (typeof str !== "string") {
    throw new TypeError("Base58 input must be a string");
  }
  const n = str.length;
  if (n === 0) {
    throw new Error("Invalid Base58: empty input");
  }

  let zeros = 0;
  while (zeros < n && str.charCodeAt(zeros) === 0x31 /* '1' */) zeros++;
  if (zeros === n) return Buffer.alloc(zeros, 0);

  let value = 0n;
  for (let i = zeros; i < n; i++) {
    const code = str.charCodeAt(i);
    if (code >= 128) {
      throw new Error(`Invalid Base58: non-ASCII character at index ${i}`);
    }
    const digit = DIGIT_MAP[code];
    if (digit < 0) {
      throw new Error(`Invalid Base58: disallowed character at index ${i}`);
    }
    value = value * 58n + BigInt(digit);
  }

  const bytes = [];
  while (value > 0n) {
    bytes.push(Number(value & 0xffn));
    value >>= 8n;
  }
  bytes.reverse();

  const out = Buffer.alloc(zeros + bytes.length, 0);
  for (let i = 0; i < bytes.length; i++) {
    out[zeros + i] = bytes[i];
  }

  if (encodeBase58(out) !== str) {
    throw new Error("Invalid Base58: non-canonical encoding");
  }
  return out;
}

/**
 * Encode an exact 32-byte Solana pubkey into canonical Base58.
 * @param {Buffer | Uint8Array} buf
 * @returns {string}
 */
function encodePubkey(buf) {
  if (!(buf instanceof Uint8Array)) {
    throw new TypeError("encodePubkey input must be a Buffer or Uint8Array");
  }
  if (buf.length !== 32) {
    throw new Error(`Solana pubkey must be exactly 32 bytes, got ${buf.length}`);
  }
  return encodeBase58(buf);
}

/**
 * Strictly decode a canonical Base58-encoded 32-byte Solana pubkey.
 * Exact parity with `sol/src/base58.js::decodePubkey` and `sol/htlc/src/constants.rs::decode_base58_32`.
 * @param {string} str
 * @returns {Buffer} 32-byte Buffer
 */
function decodePubkey(str) {
  if (typeof str !== "string") {
    throw new TypeError("Pubkey must be a Base58 string");
  }
  const n = str.length;
  if (n === 0 || n > BASE58_PUBKEY_MAX_LEN) {
    throw new Error(`Invalid Solana pubkey Base58 length: ${n}`);
  }

  let zeros = 0;
  while (zeros < n && str.charCodeAt(zeros) === 0x31 /* '1' */) zeros++;
  if (zeros > 32) {
    throw new Error("Invalid Solana pubkey: > 32 leading zero bytes");
  }
  if (zeros === n) {
    if (zeros === 32) return Buffer.alloc(32, 0);
    throw new Error(`Invalid Solana pubkey: decoded length ${zeros} != 32`);
  }

  let value = 0n;
  for (let i = zeros; i < n; i++) {
    const code = str.charCodeAt(i);
    if (code >= 128) {
      throw new Error(`Invalid Solana pubkey: non-ASCII character at index ${i}`);
    }
    const digit = DIGIT_MAP[code];
    if (digit < 0) {
      throw new Error(`Invalid Solana pubkey: disallowed character at index ${i}`);
    }
    value = value * 58n + BigInt(digit);
    if (value > MAX_U256) {
      throw new Error("Invalid Solana pubkey: value overflows 32 bytes (>= 2^256)");
    }
  }

  const out = Buffer.alloc(32, 0);
  let v = value;
  for (let j = 31; j >= 0; j--) {
    out[j] = Number(v & 0xffn);
    v >>= 8n;
  }

  let firstNz = 0;
  while (firstNz < 32 && out[firstNz] === 0) firstNz++;
  if (firstNz !== zeros) {
    throw new Error(`Invalid Solana pubkey: decoded byte length ${zeros + (32 - firstNz)} != 32`);
  }

  if (encodePubkey(out) !== str) {
    throw new Error("Invalid Solana pubkey: non-canonical Base58 encoding");
  }
  return out;
}

// ------------------------------------------------------------------ Ed25519 Curve Check (sol/src/ed25519.js parity)

// RFC 8032 / curve25519-dalek field prime p = 2^255 - 19 (p === 5 mod 8).
const ED25519_P = (1n << 255n) - 19n;
const ED25519_P_MINUS_5_OVER_8 = (ED25519_P - 5n) >> 3n;

function modP(a) {
  const r = a % ED25519_P;
  return r >= 0n ? r : r + ED25519_P;
}

function powModP(base, exp) {
  let result = 1n;
  let b = modP(base);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % ED25519_P;
    b = (b * b) % ED25519_P;
    e >>= 1n;
  }
  return result;
}

// Twisted Edwards constant d = -121665 * 121666^(-1) mod p.
const ED25519_D = modP(-121665n * powModP(121666n, ED25519_P - 2n));

/**
 * Exact `curve25519-dalek` `CompressedEdwardsY::decompress().is_some()` parity check.
 * Rejects off-curve PDAs and accepts valid compressed Ed25519 curve points identically to Solana.
 * @param {Buffer | Uint8Array} bytes32
 * @returns {boolean}
 */
function isOnEd25519Curve(bytes32) {
  if (!(bytes32 instanceof Uint8Array) || bytes32.length !== 32) {
    throw new TypeError("isOnEd25519Curve requires a 32-byte Buffer or Uint8Array");
  }

  let y = 0n;
  for (let i = 31; i >= 0; i--) {
    const byte = i === 31 ? bytes32[i] & 0x7f : bytes32[i];
    y = (y << 8n) | BigInt(byte);
  }
  y = modP(y);

  const y2 = (y * y) % ED25519_P;
  const u = modP(y2 - 1n);
  const v = modP(ED25519_D * y2 + 1n);

  const v2 = (v * v) % ED25519_P;
  const v3 = (v2 * v) % ED25519_P;
  const v6 = (v3 * v3) % ED25519_P;
  const v7 = (v6 * v) % ED25519_P;

  const uv3 = (u * v3) % ED25519_P;
  const uv7 = (u * v7) % ED25519_P;
  const r = (uv3 * powModP(uv7, ED25519_P_MINUS_5_OVER_8)) % ED25519_P;

  const check = (v * ((r * r) % ED25519_P)) % ED25519_P;
  return check === u || check === modP(-u);
}

// ------------------------------------------------------------------ Address & Reserved Pubkey Checks

function isAllZero32(buf) {
  let acc = 0;
  for (let i = 0; i < 32; i++) acc |= buf[i];
  return acc === 0;
}

/**
 * Returns `true` if `pubkey` (canonical Base58 string or 32-byte Buffer/Uint8Array) is a
 * reserved Solana system, token program, loader, built-in, sysvar, or pinned mint pubkey.
 * @param {string | Buffer | Uint8Array} pubkey
 * @returns {boolean}
 */
function isReservedSolanaPubkey(pubkey) {
  if (typeof pubkey === "string") {
    return SOL_RESERVED_PUBKEY_SET.has(pubkey);
  }
  if (pubkey instanceof Uint8Array && pubkey.length === 32) {
    return SOL_RESERVED_PUBKEY_SET.has(encodePubkey(pubkey));
  }
  return false;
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

/**
 * Validate a Solana HTLC program ID (canonical 32-byte Base58, non-zero, non-reserved).
 * Returns `{ ok: true, bytes }` or `{ ok: false, why }`.
 */
function validateProgramPubkey(program) {
  if (typeof program !== "string") {
    return { ok: false, why: "Solana HTLC program must be a canonical Base58 string." };
  }
  let bytes;
  try {
    bytes = decodePubkey(program);
  } catch {
    return { ok: false, why: "Solana HTLC program is not a valid canonical 32-byte Base58 pubkey." };
  }
  if (isAllZero32(bytes)) {
    return { ok: false, why: "Solana HTLC program must not be the all-zero System Program ID." };
  }
  if (SOL_RESERVED_PUBKEY_SET.has(program)) {
    return { ok: false, why: "Solana HTLC program cannot be a reserved Solana program, sysvar, or mint ID." };
  }
  return { ok: true, bytes };
}

/**
 * Validate `bob_sol` (canonical 32-byte Base58, non-zero, non-reserved, on-curve Ed25519 pubkey,
 * distinct from `program` and `mint`).
 * Returns `{ ok: true, bytes }` or `{ ok: false, code, why }`.
 */
function validateBobSolPubkey(bobSol, program, mint) {
  if (typeof bobSol !== "string") {
    return { ok: false, code: "INVALID_BOB_SOL", why: "bob_sol must be a canonical Base58 Solana pubkey string." };
  }
  let bytes;
  try {
    bytes = decodePubkey(bobSol);
  } catch {
    return { ok: false, code: "INVALID_BOB_SOL", why: "bob_sol is not a valid canonical 32-byte Base58 Solana pubkey." };
  }
  if (isAllZero32(bytes)) {
    return { ok: false, code: "INVALID_BOB_SOL", why: "bob_sol must not be the all-zero pubkey (System Program)." };
  }
  if (typeof program === "string" && bobSol === program) {
    return { ok: false, code: "ADDRESS_COLLISION", why: "bob_sol must not equal the Solana HTLC program ID." };
  }
  if (typeof mint === "string" && bobSol === mint) {
    return { ok: false, code: "ADDRESS_COLLISION", why: "bob_sol must not equal the SPL token mint address." };
  }
  if (SOL_RESERVED_PUBKEY_SET.has(bobSol)) {
    return { ok: false, code: "INVALID_BOB_SOL", why: "bob_sol cannot be a reserved Solana program, sysvar, or mint ID." };
  }
  if (!isOnEd25519Curve(bytes)) {
    return {
      ok: false,
      code: "OFF_CURVE_BOB_SOL",
      why: "bob_sol is off the Ed25519 curve (Program Derived Addresses cannot sign Solana transactions).",
    };
  }
  return { ok: true, bytes };
}

// ------------------------------------------------------------------ Strict JSON Parser

/**
 * Strictly parse JSON text (<= MAX_CODE_BYTES, no BOM, bounded depth, no duplicate keys,
 * no prototype-pollution keys, no forbidden secret keys at any depth).
 * Never throws; returns `{ ok: true, value }` or `{ ok: false, code, why }`.
 */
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

  // Scan the raw JSON token stream so duplicate keys, escaped prototype-pollution keys
  // (e.g. "\u005f_proto__"), and forbidden secret keys at any nesting depth are rejected.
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
          fail("FORBIDDEN_SECRET_KEY", "Invitation must never carry secret, seed, private key, mnemonic, or preimage fields.");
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

// ------------------------------------------------------------------ Display & Warning Helpers

/**
 * Format whole base units (`bigint` or non-negative base-10 integer string) as an exact
 * decimal string with no trailing fractional zeros:
 *   `formatSolUnits(890_880n, 9) === "0.00089088"`
 *   `formatSolUnits(1_000_000_000n, 9) === "1"`
 *   `formatSolUnits(25_000_000n, 6) === "25"`
 *
 * @param {bigint | string} unitsBigInt
 * @param {number} decimals
 * @returns {string}
 */
function formatSolUnits(unitsBigInt, decimals) {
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
 * Compute implied exchange rate in NOID per 1 whole unit of the Solana asset (`SOL`/`USDT`/`USDC`)
 * using exact BigInt fixed-point arithmetic (rounded half-up to `precision` decimals, default `6`,
 * trailing zeros stripped). Returns `null` on zero or invalid inputs.
 *
 *   `(noidMicro / 10^6) / (solUnits / 10^decimals) = (noidMicro * 10^decimals) / (solUnits * 10^6)`
 *
 * @param {bigint | string} noidMicro
 * @param {bigint | string} solUnits
 * @param {number} decimals
 * @param {number} [precision=6]
 * @returns {string | null}
 */
function impliedNoidPerSolAsset(noidMicro, solUnits, decimals, precision = 6) {
  if (typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    return null;
  }
  if (typeof precision !== "number" || !Number.isInteger(precision) || precision < 0 || precision > 18) {
    return null;
  }

  let nMicro;
  if (typeof noidMicro === "bigint") nMicro = noidMicro;
  else if (typeof noidMicro === "string" && POSITIVE_INT_RE.test(noidMicro)) nMicro = BigInt(noidMicro);
  else return null;

  let sUnits;
  if (typeof solUnits === "bigint") sUnits = solUnits;
  else if (typeof solUnits === "string" && POSITIVE_INT_RE.test(solUnits)) sUnits = BigInt(solUnits);
  else return null;

  if (nMicro <= 0n || sUnits <= 0n) return null;

  const num = nMicro * 10n ** BigInt(decimals);
  const den = sUnits * 1_000_000n;
  const scale = 10n ** BigInt(precision);
  const scaled = (num * scale * 2n + den) / (den * 2n);
  return formatSolUnits(scaled, precision);
}

/**
 * Stablecoin issuer freeze-authority warning for Solana SPL tokens (`USDT`/`USDC`),
 * or `null` for Native `SOL` (which has no issuer freeze authority).
 *
 * @param {string} asset
 * @returns {string | null}
 */
function issuerFreezeWarning(asset) {
  if (asset === "USDT") {
    return "USDT on Solana is issued by Tether, which retains SPL Token freeze authority and can freeze token accounts or escrow vaults at any time.";
  }
  if (asset === "USDC") {
    return "USDC on Solana is issued by Circle, which retains SPL Token freeze authority and can freeze token accounts or escrow vaults at any time.";
  }
  return null;
}

// ------------------------------------------------------------------ Canonical Framing & Validation

function resolvePinnedProgram(network, opts) {
  // Mainnet ALWAYS fails closed while SOL_PINNED_PROGRAMS.mainnet is null — caller overrides cannot bypass it.
  if (network === "mainnet") {
    if (SOL_PINNED_PROGRAMS.mainnet === null) {
      return {
        ok: false,
        code: "MAINNET_NOT_DEPLOYED",
        why: "Solana mainnet HTLC program is not yet deployed.",
      };
    }
    return { ok: true, pin: SOL_PINNED_PROGRAMS.mainnet };
  }

  let pin = SOL_PINNED_PROGRAMS[network];
  if (opts !== undefined && opts !== null) {
    if (!isPlainObject(opts)) {
      return { ok: false, code: "INVALID_OPTIONS", why: "Options must be a plain object." };
    }
    if (opts.pinnedPrograms !== undefined && opts.pinnedPrograms !== null) {
      if (typeof opts.pinnedPrograms !== "object" || Array.isArray(opts.pinnedPrograms)) {
        return { ok: false, code: "INVALID_OPTIONS", why: "pinnedPrograms override must be an object." };
      }
      if (Object.prototype.hasOwnProperty.call(opts.pinnedPrograms, network)) {
        const override = opts.pinnedPrograms[network];
        if (override !== null && override !== undefined) {
          const checked = validateProgramPubkey(override);
          if (!checked.ok) {
            return {
              ok: false,
              code: "INVALID_PROGRAM",
              why: `Invalid pinnedPrograms.${network} override: ${checked.why}`,
            };
          }
          pin = override;
        }
      }
    }
  }
  return { ok: true, pin };
}

function encodeCanonicalEnvelope(canonicalJson) {
  const payload = Buffer.from(canonicalJson, "utf8");
  const checksum = crypto.createHash("sha256").update(payload).digest().subarray(0, CHECKSUM_BYTES);
  return CODE_PREFIX + Buffer.concat([payload, checksum]).toString("base64url");
}

/**
 * Validate a parsed v: 3 Solana invitation object and derive canonical JSON, canonical
 * `no1dinv1:` code, and normalized display fields.
 */
function validateSolInvitationObject(o, opts) {
  const fail = (code, why) => ({ ok: false, code, why });

  if (!isPlainObject(o)) {
    return fail("INVALID_JSON", "Invitation must be a plain object.");
  }

  // Defense-in-depth for direct object callers (in addition to strictParseJson's token scan).
  if (Object.getOwnPropertySymbols(o).length > 0) {
    return fail("UNKNOWN_KEY", "Invitation object must not contain symbol keys.");
  }
  const keys = Object.getOwnPropertyNames(o);
  for (const k of keys) {
    if (FORBIDDEN_PROTO_KEY_SET.has(k)) {
      return fail("PROTOTYPE_POLLUTION", `Invitation contains forbidden prototype key "${k}".`);
    }
    if (FORBIDDEN_SECRET_KEY_RE.test(k)) {
      return fail("FORBIDDEN_SECRET_KEY", "Invitation must never carry secret, seed, private key, mnemonic, or preimage fields.");
    }
  }

  if (o.kind !== KIND) {
    return fail("INVALID_KIND", `Invitation kind must be "${KIND}".`);
  }

  if (typeof o.v !== "number" || !Number.isInteger(o.v) || o.v !== SOL_INVITE_VERSION) {
    const label = typeof o.v === "number" && Number.isInteger(o.v) ? `v=${o.v}` : "non-v3";
    return fail(
      "UNSUPPORTED_VERSION",
      `Unsupported invitation version (${label}): expected v=${SOL_INVITE_VERSION} for Solana invitations.`
    );
  }

  // Exact 12-key schema check for v: 3 (catches unknown keys & ETH/ERC-20 cross-version bleed).
  for (const k of keys) {
    if (!SOL_INVITE_KEY_SET.has(k)) {
      return fail("UNKNOWN_KEY", `Invitation contains unexpected field "${k}".`);
    }
  }
  for (const k of SOL_INVITE_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(o, k)) {
      return fail("MISSING_KEY", `Invitation is missing required field "${k}".`);
    }
  }

  if (o.chain !== SOL_CHAIN) {
    return fail("INVALID_CHAIN", `Invitation chain must be "${SOL_CHAIN}".`);
  }

  if (typeof o.network !== "string" || !Object.prototype.hasOwnProperty.call(SOL_NETWORK_SPECS, o.network)) {
    return fail("INVALID_NETWORK", "Invitation network must be mainnet, devnet, or localnet.");
  }
  const netSpec = SOL_NETWORK_SPECS[o.network];

  // Mainnet fail-closed gate (and devnet/localnet optional pin resolution).
  const pinRes = resolvePinnedProgram(o.network, opts);
  if (!pinRes.ok) {
    return fail(pinRes.code, pinRes.why);
  }

  if (typeof o.asset !== "string") {
    return fail("UNSUPPORTED_ASSET", "Invitation asset must be SOL, USDT, or USDC.");
  }
  const networkAssets = SOL_ASSET_SPECS[o.network];
  if (!Object.prototype.hasOwnProperty.call(networkAssets, o.asset)) {
    if (o.asset === "USDT" && (o.network === "devnet" || o.network === "localnet")) {
      return fail(
        "UNSUPPORTED_ASSET",
        `USDT is not allowlisted on Solana ${o.network} (fail-closed: ${o.network} allows SOL and USDC only).`
      );
    }
    return fail("UNSUPPORTED_ASSET", `Asset "${o.asset}" is not supported on Solana ${o.network}.`);
  }
  const assetSpec = networkAssets[o.asset];

  // Strict SPL vs Native SOL mint invariant.
  if (assetSpec.isNative) {
    if (o.mint !== null) {
      return fail("INVALID_MINT", "Native SOL invitations must set mint to null.");
    }
  } else {
    if (typeof o.mint !== "string") {
      return fail("INVALID_MINT", `SPL ${assetSpec.asset} invitation must specify its canonical pinned mint.`);
    }
    try {
      decodePubkey(o.mint);
    } catch {
      return fail("INVALID_MINT", `SPL ${assetSpec.asset} mint is not a valid canonical 32-byte Base58 pubkey.`);
    }
    if (o.mint !== assetSpec.mint) {
      return fail(
        "INVALID_MINT",
        `SPL ${assetSpec.asset} mint does not match the pinned ${o.network} mint (${assetSpec.mint}).`
      );
    }
  }

  // Program ID validation (non-zero, non-reserved, distinct from mint, matches pin if pinned).
  const progCheck = validateProgramPubkey(o.program);
  if (!progCheck.ok) {
    return fail("INVALID_PROGRAM", progCheck.why);
  }
  if (pinRes.pin !== null && o.program !== pinRes.pin) {
    return fail(
      "PROGRAM_PIN_MISMATCH",
      `Solana HTLC program does not match the pinned ${o.network} program ID.`
    );
  }
  if (o.mint !== null && o.program === o.mint) {
    return fail("INVALID_PROGRAM", "Solana HTLC program ID must not equal the SPL token mint.");
  }

  if (typeof o.contract_version !== "number" || o.contract_version !== 2) {
    return fail(
      "INVALID_CONTRACT_VERSION",
      "contract_version must be 2 (HashTimeLockV2) for Solana invitations."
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

  // Solana asset amount validation (base-10 positive integer string, rent floor for Native SOL, <= profile cap).
  if (typeof o.sol_amount_units !== "string" || !POSITIVE_INT_RE.test(o.sol_amount_units)) {
    return fail("INVALID_AMOUNT", "sol_amount_units must be a positive base-10 integer string.");
  }
  const solUnits = BigInt(o.sol_amount_units);
  if (solUnits > MAX_U64) {
    return fail("OVER_CAP", "sol_amount_units exceeds u64 range.");
  }
  if (assetSpec.isNative && solUnits < assetSpec.minBaseUnits) {
    return fail(
      "BELOW_RENT_FLOOR",
      `Native SOL amount is below Solana's 0-byte rent-exemption floor (${assetSpec.minBaseUnits.toString()} lamports).`
    );
  }
  if (solUnits < assetSpec.minBaseUnits) {
    return fail("INVALID_AMOUNT", `sol_amount_units must be at least ${assetSpec.minBaseUnits.toString()}.`);
  }
  if (solUnits > assetSpec.maxBaseUnits) {
    return fail(
      "OVER_CAP",
      `sol_amount_units exceeds the ${o.network} ${assetSpec.asset} cap (${assetSpec.maxBaseUnits.toString()} base units).`
    );
  }

  // Parano1d bech32m address validation.
  const noidErr = noidAddressProblem(o.bob_noid);
  if (noidErr) {
    return fail("INVALID_BOB_NOID", noidErr);
  }

  // Solana party pubkey validation (canonical Base58, non-zero, non-reserved, on-curve Ed25519, != program, != mint).
  const solCheck = validateBobSolPubkey(o.bob_sol, o.program, o.mint);
  if (!solCheck.ok) {
    return fail(solCheck.code, solCheck.why);
  }

  // Canonical object in exact fixed `SOL_INVITE_KEYS` order.
  const invite = Object.freeze({
    kind: KIND,
    v: SOL_INVITE_VERSION,
    chain: SOL_CHAIN,
    network: o.network,
    asset: assetSpec.asset,
    mint: assetSpec.isNative ? null : assetSpec.mint,
    program: o.program,
    contract_version: o.contract_version,
    noid_micronoid: o.noid_micronoid,
    sol_amount_units: o.sol_amount_units,
    bob_noid: o.bob_noid,
    bob_sol: o.bob_sol,
  });

  const canonicalJson = JSON.stringify(invite);
  const canonicalCode = encodeCanonicalEnvelope(canonicalJson);
  if (Buffer.byteLength(canonicalCode, "utf8") > MAX_CODE_BYTES) {
    return fail("TOO_LARGE", `Canonical invitation code exceeds ${MAX_CODE_BYTES} bytes.`);
  }

  const fields = Object.freeze({
    role: "alice",
    chain: SOL_CHAIN,
    network: o.network,
    profile: netSpec.profile,
    cluster: netSpec.cluster,
    genesis_hash: netSpec.genesisHash,
    asset: assetSpec.asset,
    mint: invite.mint,
    decimals: assetSpec.decimals,
    is_native: assetSpec.isNative,
    issuer: assetSpec.issuer,
    program: o.program,
    contract_version: String(o.contract_version),
    noid_micronoid: o.noid_micronoid,
    noid_amount: formatSolUnits(noidMicro, 6),
    sol_amount_units: o.sol_amount_units,
    sol_amount: formatSolUnits(solUnits, assetSpec.decimals),
    implied_noid_per_unit: impliedNoidPerSolAsset(noidMicro, solUnits, assetSpec.decimals),
    bob_noid: o.bob_noid,
    bob_sol: o.bob_sol,
    freeze_warning: issuerFreezeWarning(assetSpec.asset),
  });

  return { ok: true, invite, fields, canonicalJson, canonicalCode };
}

// ------------------------------------------------------------------ Public Codec API

/**
 * Build and validate a canonical `v: 3` Solana invitation object.
 * Applies the exact same fail-closed validator as `parseSolInvitationJson` so invalid invitations
 * can never be constructed. Throws `Error` on any violation.
 *
 * @param {object} params
 * @param {{ pinnedPrograms?: Record<string, string | null> }} [opts]
 * @returns {Readonly<object>}
 */
function buildSolInvitation(params, opts) {
  if (!isPlainObject(params)) {
    throw new Error("Solana invitation parameters must be a plain object.");
  }
  if (Object.getOwnPropertySymbols(params).length > 0) {
    throw new Error("Invitation parameters must not contain symbol keys.");
  }
  for (const k of Object.getOwnPropertyNames(params)) {
    if (FORBIDDEN_PROTO_KEY_SET.has(k)) {
      throw new Error(`Invitation parameters contain forbidden prototype key "${k}".`);
    }
    if (FORBIDDEN_SECRET_KEY_RE.test(k)) {
      throw new Error("Invitation parameters must never carry secret, seed, private key, mnemonic, or preimage fields.");
    }
    if (!BUILD_PARAM_KEY_SET.has(k)) {
      throw new Error(`Invitation parameters contain unexpected field "${k}".`);
    }
  }

  const network = params.network;
  const asset = params.asset;
  const netAssets =
    typeof network === "string" && Object.prototype.hasOwnProperty.call(SOL_ASSET_SPECS, network)
      ? SOL_ASSET_SPECS[network]
      : null;
  const assetSpec =
    netAssets && typeof asset === "string" && Object.prototype.hasOwnProperty.call(netAssets, asset)
      ? netAssets[asset]
      : null;

  const mint =
    params.mint !== undefined
      ? params.mint
      : assetSpec
        ? assetSpec.mint
        : null;

  let program = params.program;
  if (
    program === undefined &&
    typeof network === "string" &&
    network !== "mainnet" &&
    opts &&
    isPlainObject(opts) &&
    opts.pinnedPrograms &&
    typeof opts.pinnedPrograms === "object" &&
    Object.prototype.hasOwnProperty.call(opts.pinnedPrograms, network) &&
    typeof opts.pinnedPrograms[network] === "string"
  ) {
    program = opts.pinnedPrograms[network];
  }

  const normalizeAmount = (val) => {
    if (typeof val === "bigint") return val.toString();
    return val;
  };

  const candidate = {
    kind: params.kind !== undefined ? params.kind : KIND,
    v: params.v !== undefined ? params.v : SOL_INVITE_VERSION,
    chain: params.chain !== undefined ? params.chain : SOL_CHAIN,
    network,
    asset,
    mint,
    program,
    contract_version: params.contract_version !== undefined ? params.contract_version : 2,
    noid_micronoid: normalizeAmount(params.noid_micronoid),
    sol_amount_units: normalizeAmount(params.sol_amount_units),
    bob_noid: params.bob_noid,
    bob_sol: params.bob_sol,
  };

  const checked = validateSolInvitationObject(candidate, opts);
  if (!checked.ok) {
    throw new Error(checked.why);
  }
  return checked.invite;
}

/**
 * Parse and strictly validate raw `v: 3` Solana invitation JSON text.
 * Never throws on untrusted input.
 *
 * @param {string} text
 * @param {{ pinnedPrograms?: Record<string, string | null> }} [opts]
 * @returns {{ ok: true, invite: Readonly<object>, fields: Readonly<object>, canonicalJson: string, canonicalCode: string } | { ok: false, code: string, why: string }}
 */
function parseSolInvitationJson(text, opts) {
  const parsed = strictParseJson(text);
  if (!parsed.ok) return parsed;
  return validateSolInvitationObject(parsed.value, opts);
}

/**
 * Encode a validated `v: 3` Solana invitation (plain 12-key object from `buildSolInvitation`
 * or raw JSON string) into the canonical `no1dinv1:` compact invite string.
 * Re-verifies via `decodeSolInvite` before returning. Throws `Error` on any violation.
 *
 * @param {object | string} invite
 * @param {{ pinnedPrograms?: Record<string, string | null> }} [opts]
 * @returns {string}
 */
function encodeSolInvite(invite, opts) {
  let checked;
  if (typeof invite === "string") {
    checked = parseSolInvitationJson(invite, opts);
  } else {
    checked = validateSolInvitationObject(invite, opts);
  }
  if (!checked.ok) {
    throw new Error(checked.why);
  }
  const roundTrip = decodeSolInvite(checked.canonicalCode, opts);
  if (!roundTrip.ok) {
    throw new Error(roundTrip.why);
  }
  return checked.canonicalCode;
}

/**
 * Strictly decode and validate a `no1dinv1:` compact invite code as a `v: 3` Solana invitation.
 * Enforces size limit (<= 2048 B), BOM rejection, exact `no1dinv1:` prefix, canonical base64url,
 * 4-byte SHA-256 checksum, fatal UTF-8 decoding, strict JSON scan, and all Solana safety gates.
 * Never throws on untrusted input.
 *
 * @param {string} input
 * @param {{ pinnedPrograms?: Record<string, string | null> }} [opts]
 * @returns {{ ok: true, invite: Readonly<object>, fields: Readonly<object>, canonicalJson: string, canonicalCode: string } | { ok: false, code: string, why: string }}
 */
function decodeSolInvite(input, opts) {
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

  // Strip ASCII whitespace only (never BOM or exotic Unicode whitespace).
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

  return parseSolInvitationJson(text, opts);
}

/**
 * Convenience parser accepting either a `no1dinv1:` invite code or raw JSON text.
 * Never throws on untrusted input.
 *
 * @param {string} input
 * @param {{ pinnedPrograms?: Record<string, string | null> }} [opts]
 */
function parseSolInvite(input, opts) {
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
    return decodeSolInvite(input, opts);
  }
  return parseSolInvitationJson(input, opts);
}

module.exports = {
  // Envelope & schema constants
  KIND,
  SOL_INVITE_VERSION,
  SOL_CHAIN,
  CODE_PREFIX,
  CHECKSUM_BYTES,
  MAX_CODE_BYTES,
  SOL_INVITE_KEYS,
  FORBIDDEN_PROTO_KEYS,

  // Pinned Solana constants, caps & allowlists
  SYSTEM_PROGRAM_ID_B58,
  NATIVE_SOL_MINT_B58,
  SPL_TOKEN_PROGRAM_ID_B58,
  SPL_TOKEN_2022_PROGRAM_ID_B58,
  ASSOCIATED_TOKEN_PROGRAM_ID_B58,
  COMPUTE_BUDGET_PROGRAM_ID_B58,
  BPF_LOADER_UPGRADEABLE_ID_B58,
  MAINNET_USDT_MINT_B58,
  MAINNET_USDC_MINT_B58,
  DEVNET_USDC_MINT_B58,
  WRAPPED_SOL_MINT_B58,
  MAINNET_GENESIS_HASH,
  DEVNET_GENESIS_HASH,
  SOLANA_RENT_EXEMPT_ZERO_BYTES,
  MIN_NATIVE_SOL_LAMPORTS,
  MIN_NOID_MICRO,
  SOL_GENESIS_HASHES,
  SOL_PINNED_PROGRAMS,
  SOL_NETWORK_SPECS,
  SOL_ASSET_SPECS,
  SOL_RESERVED_CORE_IDS,
  SOL_RESERVED_BUILTIN_IDS,
  SOL_RESERVED_SYSVAR_IDS,
  SOL_RESERVED_PUBKEYS,

  // Self-contained Solana crypto & address primitives
  BASE58_ALPHABET,
  BASE58_PUBKEY_MAX_LEN,
  ED25519_P,
  ED25519_D,
  encodeBase58,
  decodeBase58,
  encodePubkey,
  decodePubkey,
  isOnEd25519Curve,
  isReservedSolanaPubkey,
  noidAddressProblem,

  // Display & warning helpers
  formatSolUnits,
  impliedNoidPerSolAsset,
  issuerFreezeWarning,

  // Codec & validator API
  buildSolInvitation,
  encodeSolInvite,
  decodeSolInvite,
  parseSolInvitationJson,
  parseSolInvite,
};
