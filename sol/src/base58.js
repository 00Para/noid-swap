"use strict";

/**
 * Canonical Bitcoin / Solana Base58 encoder & decoder (zero dependencies).
 *
 * Exact parity with `sol/htlc/src/constants.rs` (`decode_base58_32` / `encode_base58_32`):
 * - Rejects empty input, invalid characters (`0`, `O`, `I`, `l`, whitespace, non-ASCII).
 * - Rejects wrong byte lengths, integer overflow above 32 bytes for pubkeys, and non-canonical
 *   encodings (verified by bijective round-trip `encodePubkey(decodePubkey(s)) === s`).
 */

const BASE58_ALPHABET =
  "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_PUBKEY_MAX_LEN = 44;
const BASE58_SIGNATURE_MAX_LEN = 88;
const MAX_U256 = (1n << 256n) - 1n;

// ASCII lookup table (-1 = invalid, 0..57 = digit value).
const DIGIT_MAP = new Int8Array(128).fill(-1);
for (let i = 0; i < BASE58_ALPHABET.length; i++) {
  DIGIT_MAP[BASE58_ALPHABET.charCodeAt(i)] = i;
}

function assertBytes(input, label) {
  if (!(input instanceof Uint8Array)) {
    throw new TypeError(`${label} must be a Buffer or Uint8Array`);
  }
}

/**
 * Encode an arbitrary byte buffer into canonical Bitcoin/Solana Base58.
 * @param {Buffer | Uint8Array} buf
 * @returns {string}
 */
function encodeBase58(buf) {
  assertBytes(buf, "encodeBase58 input");
  if (buf.length === 0) {
    return "";
  }

  let zeros = 0;
  while (zeros < buf.length && buf[zeros] === 0) {
    zeros++;
  }
  if (zeros === buf.length) {
    return "1".repeat(zeros);
  }

  let value = 0n;
  for (let i = zeros; i < buf.length; i++) {
    value = (value << 8n) | BigInt(buf[i]);
  }

  const chars = [];
  while (value > 0n) {
    const rem = Number(value % 58n);
    chars.push(BASE58_ALPHABET[rem]);
    value /= 58n;
  }
  chars.reverse();

  return "1".repeat(zeros) + chars.join("");
}

/**
 * Decode a non-empty canonical Base58 string into a Buffer.
 * Rejects empty input, invalid characters, whitespace, and non-ASCII bytes.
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
  while (zeros < n && str.charCodeAt(zeros) === 0x31 /* '1' */) {
    zeros++;
  }
  if (zeros === n) {
    return Buffer.alloc(zeros, 0);
  }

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
 * Strictly decode a canonical Base58-encoded 32-byte Solana pubkey.
 * Exact parity with `sol/htlc/src/constants.rs::decode_base58_32`.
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
  while (zeros < n && str.charCodeAt(zeros) === 0x31 /* '1' */) {
    zeros++;
  }
  if (zeros > 32) {
    throw new Error("Invalid Solana pubkey: > 32 leading zero bytes");
  }
  if (zeros === n) {
    if (zeros === 32) {
      return Buffer.alloc(32, 0);
    }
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
  while (firstNz < 32 && out[firstNz] === 0) {
    firstNz++;
  }
  // Decoded byte length is `zeros + (32 - firstNz)`, which equals 32 iff `firstNz === zeros`.
  if (firstNz !== zeros) {
    throw new Error(
      `Invalid Solana pubkey: decoded byte length ${zeros + (32 - firstNz)} != 32`
    );
  }

  if (encodePubkey(out) !== str) {
    throw new Error("Invalid Solana pubkey: non-canonical Base58 encoding");
  }
  return out;
}

/**
 * Encode an exact 32-byte Solana pubkey into canonical Base58.
 * @param {Buffer | Uint8Array} buf
 * @returns {string}
 */
function encodePubkey(buf) {
  assertBytes(buf, "encodePubkey input");
  if (buf.length !== 32) {
    throw new Error(`Solana pubkey must be exactly 32 bytes, got ${buf.length}`);
  }
  return encodeBase58(buf);
}

/**
 * Strictly decode a canonical Base58-encoded 64-byte Solana transaction signature.
 * @param {string} str
 * @returns {Buffer} 64-byte Buffer
 */
function decodeSignature(str) {
  if (typeof str !== "string") {
    throw new TypeError("Signature must be a Base58 string");
  }
  if (str.length === 0 || str.length > BASE58_SIGNATURE_MAX_LEN) {
    throw new Error(`Invalid Solana signature Base58 length: ${str.length}`);
  }
  const out = decodeBase58(str);
  if (out.length !== 64) {
    throw new Error(`Solana signature must decode to 64 bytes, got ${out.length}`);
  }
  return out;
}

/**
 * Encode an exact 64-byte Solana transaction signature into canonical Base58.
 * @param {Buffer | Uint8Array} buf
 * @returns {string}
 */
function encodeSignature(buf) {
  assertBytes(buf, "encodeSignature input");
  if (buf.length !== 64) {
    throw new Error(`Solana signature must be exactly 64 bytes, got ${buf.length}`);
  }
  return encodeBase58(buf);
}

/**
 * Normalize a 32-byte pubkey from either a canonical Base58 string or a 32-byte Buffer/Uint8Array.
 * Always returns a fresh 32-byte Buffer copy.
 * @param {string | Buffer | Uint8Array} input
 * @param {string} [label]
 * @returns {Buffer}
 */
function toPubkeyBuffer(input, label = "pubkey") {
  if (typeof input === "string") {
    return decodePubkey(input);
  }
  if (input instanceof Uint8Array) {
    if (input.length !== 32) {
      throw new Error(`${label} must be exactly 32 bytes, got ${input.length}`);
    }
    return Buffer.from(input);
  }
  throw new TypeError(`${label} must be a 32-byte Buffer/Uint8Array or Base58 string`);
}

module.exports = {
  BASE58_ALPHABET,
  BASE58_PUBKEY_MAX_LEN,
  BASE58_SIGNATURE_MAX_LEN,
  encodeBase58,
  decodeBase58,
  decodePubkey,
  encodePubkey,
  decodeSignature,
  encodeSignature,
  toPubkeyBuffer,
};
