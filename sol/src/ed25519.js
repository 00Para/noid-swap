"use strict";

/**
 * Zero-dependency Ed25519 curve check, Solana PDA / ATA derivation, and Ed25519 keypair /
 * signing helpers using Node's built-in `node:crypto`.
 *
 * `isOnEd25519Curve` matches `curve25519-dalek` `CompressedEdwardsY::decompress().is_some()`
 * (used by Solana's `Pubkey::is_on_curve` / `bytes_are_curve_point`) identically across all
 * 2^256 possible 32-byte inputs.
 */

const crypto = require("node:crypto");
const { decodePubkey, toPubkeyBuffer } = require("./base58");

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
    if (e & 1n) {
      result = (result * b) % ED25519_P;
    }
    b = (b * b) % ED25519_P;
    e >>= 1n;
  }
  return result;
}

// Twisted Edwards constant d = -121665 * 121666^(-1) mod p.
// Hex: 0x52036cee2b6ffe738cc740797779e89800700a4d4141d8ab75eb4dca135978a3
const ED25519_D = modP(-121665n * powModP(121666n, ED25519_P - 2n));
// Principal square root of -1 mod p: sqrt(-1) = 2^((p - 1) / 4) mod p.
const ED25519_SQRT_M1 = powModP(2n, (ED25519_P - 1n) >> 2n);

// Standard Solana PDA limits & marker matching `solana-program`.
const MAX_SEEDS = 16;
const MAX_SEED_LEN = 32;
const PDA_MARKER = Buffer.from("ProgramDerivedAddress", "ascii");

const SPL_TOKEN_PROGRAM_ID_DEFAULT = decodePubkey(
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
);
const ASSOCIATED_TOKEN_PROGRAM_ID_DEFAULT = decodePubkey(
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
);

// RFC 8410 ASN.1 DER prefixes for Ed25519 PKCS#8 private key and SPKI public key.
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/**
 * Exact `curve25519-dalek` `CompressedEdwardsY::decompress().is_some()` parity check.
 *
 * Decodes `y` from little-endian 32 bytes clearing bit 255, reduces `y mod p` (matching
 * `FieldElement::from_bytes`), computes `u = y^2 - 1` and `v = d*y^2 + 1`, and tests whether
 * `x^2 = u / v (mod p)` has a square root in `F_p` via `sqrt_ratio_i`:
 *   `r = u * v^3 * (u * v^7)^((p - 5) / 8) mod p`
 *   valid iff `v * r^2 === u (mod p)` or `v * r^2 === -u (mod p)`.
 *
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

function validateSeeds(seeds, maxCount) {
  if (!Array.isArray(seeds)) {
    throw new TypeError("PDA seeds must be an Array of Buffer/Uint8Array");
  }
  if (seeds.length > maxCount) {
    throw new Error(`Too many PDA seeds: ${seeds.length} > ${maxCount}`);
  }
  const normalized = new Array(seeds.length);
  for (let i = 0; i < seeds.length; i++) {
    const s = seeds[i];
    if (!(s instanceof Uint8Array)) {
      throw new TypeError(`PDA seed[${i}] must be a Buffer or Uint8Array`);
    }
    if (s.length > MAX_SEED_LEN) {
      throw new Error(`PDA seed[${i}] length ${s.length} exceeds ${MAX_SEED_LEN} bytes`);
    }
    normalized[i] = Buffer.isBuffer(s) ? s : Buffer.from(s);
  }
  return normalized;
}

function hashPdaSeeds(normalizedSeeds, programIdBuf) {
  const hash = crypto.createHash("sha256");
  for (let i = 0; i < normalizedSeeds.length; i++) {
    hash.update(normalizedSeeds[i]);
  }
  hash.update(programIdBuf);
  hash.update(PDA_MARKER);
  return hash.digest();
}

/**
 * Derive a Program Derived Address from complete seeds (including bump).
 * Throws if seeds are invalid OR if the resulting 32-byte digest lies on the Ed25519 curve.
 * @param {Array<Buffer | Uint8Array>} seeds
 * @param {Buffer | Uint8Array | string} programId
 * @returns {Buffer} 32-byte off-curve PDA
 */
function createProgramAddressSync(seeds, programId) {
  const normalizedSeeds = validateSeeds(seeds, MAX_SEEDS);
  const programIdBuf = toPubkeyBuffer(programId, "programId");
  const candidate = hashPdaSeeds(normalizedSeeds, programIdBuf);
  if (isOnEd25519Curve(candidate)) {
    throw new Error("Invalid seeds: derived address lies on the Ed25519 curve");
  }
  return candidate;
}

/**
 * Find the canonical Program Derived Address by searching bump from 255 down to 0.
 * Input validation errors throw immediately rather than being swallowed by the bump loop.
 * @param {Array<Buffer | Uint8Array>} seeds
 * @param {Buffer | Uint8Array | string} programId
 * @returns {{ pubkey: Buffer, bump: number }}
 */
function findProgramAddressSync(seeds, programId) {
  const normalizedSeeds = validateSeeds(seeds, MAX_SEEDS - 1);
  const programIdBuf = toPubkeyBuffer(programId, "programId");
  const bumpBuf = Buffer.alloc(1);
  const fullSeeds = normalizedSeeds.concat(bumpBuf);

  for (let bump = 255; bump >= 0; bump--) {
    bumpBuf[0] = bump;
    const candidate = hashPdaSeeds(fullSeeds, programIdBuf);
    if (!isOnEd25519Curve(candidate)) {
      return { pubkey: candidate, bump };
    }
  }
  throw new Error("Unable to find a viable Program Derived Address bump seed");
}

/**
 * Derive the canonical SPL Associated Token Account (ATA) PDA:
 * `findProgramAddressSync([owner, tokenProgramId, mint], ASSOCIATED_TOKEN_PROGRAM_ID)`.
 * @param {Buffer | Uint8Array | string} owner
 * @param {Buffer | Uint8Array | string} mint
 * @param {Buffer | Uint8Array | string} [tokenProgramId]
 * @returns {{ pubkey: Buffer, bump: number }}
 */
function findAssociatedTokenAddressSync(
  owner,
  mint,
  tokenProgramId = SPL_TOKEN_PROGRAM_ID_DEFAULT
) {
  const ownerBuf = toPubkeyBuffer(owner, "owner");
  const mintBuf = toPubkeyBuffer(mint, "mint");
  const tokenProgramBuf = toPubkeyBuffer(tokenProgramId, "tokenProgramId");
  return findProgramAddressSync(
    [ownerBuf, tokenProgramBuf, mintBuf],
    ASSOCIATED_TOKEN_PROGRAM_ID_DEFAULT
  );
}

// ------------------------------------------------------------------ Ed25519 Keypair & Signing

function createPrivateKeyObject(secretKey32) {
  if (!(secretKey32 instanceof Uint8Array) || secretKey32.length !== 32) {
    throw new TypeError("secretKey32 must be a 32-byte Buffer or Uint8Array");
  }
  const der = Buffer.concat([ED25519_PKCS8_PREFIX, secretKey32]);
  try {
    return crypto.createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  } finally {
    der.fill(0);
  }
}

function createPublicKeyObject(publicKey32) {
  if (!(publicKey32 instanceof Uint8Array) || publicKey32.length !== 32) {
    throw new TypeError("publicKey32 must be a 32-byte Buffer or Uint8Array");
  }
  const der = Buffer.concat([ED25519_SPKI_PREFIX, publicKey32]);
  return crypto.createPublicKey({ key: der, format: "der", type: "spki" });
}

/**
 * Derive a deterministic Ed25519 Solana keypair from a 32-byte seed.
 * @param {Buffer | Uint8Array} seed32
 * @returns {{ secretKey32: Buffer, publicKey32: Buffer, keypair64: Buffer }}
 */
function keypairFromSeed(seed32) {
  if (!(seed32 instanceof Uint8Array) || seed32.length !== 32) {
    throw new TypeError("seed32 must be a 32-byte Buffer or Uint8Array");
  }
  const secretKey32 = Buffer.from(seed32);
  const privKey = createPrivateKeyObject(secretKey32);
  const pubKey = crypto.createPublicKey(privKey);
  const spki = pubKey.export({ format: "der", type: "spki" });
  if (
    spki.length !== ED25519_SPKI_PREFIX.length + 32 ||
    !spki.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)
  ) {
    throw new Error("Unexpected Ed25519 SPKI DER header from node:crypto");
  }
  const publicKey32 = Buffer.from(spki.subarray(ED25519_SPKI_PREFIX.length));
  const keypair64 = Buffer.concat([secretKey32, publicKey32]);
  return { secretKey32, publicKey32, keypair64 };
}

/**
 * Generate a fresh CSPRNG Ed25519 Solana keypair.
 * @returns {{ secretKey32: Buffer, publicKey32: Buffer, keypair64: Buffer }}
 */
function generateKeypair() {
  return keypairFromSeed(crypto.randomBytes(32));
}

/**
 * Parse and strictly validate a 64-byte Solana CLI JSON keypair array `[seed32 || pubkey32]`.
 * Verifies every element is an integer in `0..255` AND the derived public key matches bytes `[32..64]`.
 * @param {number[]} arr64
 * @returns {{ secretKey32: Buffer, publicKey32: Buffer, keypair64: Buffer }}
 */
function keypairFromSolanaJson(arr64) {
  if (!Array.isArray(arr64)) {
    throw new TypeError("Solana JSON keypair must be an Array of 64 integers");
  }
  if (arr64.length !== 64) {
    throw new Error(`Solana JSON keypair must have length 64, got ${arr64.length}`);
  }
  for (let i = 0; i < 64; i++) {
    const v = arr64[i];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 255) {
      throw new Error(`Invalid byte at Solana JSON keypair index ${i}: ${String(v)}`);
    }
  }
  const seed32 = Buffer.from(arr64.slice(0, 32));
  const claimedPubkey32 = Buffer.from(arr64.slice(32, 64));
  let kp;
  try {
    if (seed32.every((b) => b === 0)) {
      throw new Error("Solana JSON keypair all-zero Ed25519 seed refused");
    }
    kp = keypairFromSeed(seed32);
  } finally {
    seed32.fill(0);
  }
  if (!crypto.timingSafeEqual(kp.publicKey32, claimedPubkey32)) {
    kp.secretKey32.fill(0);
    kp.keypair64.fill(0);
    throw new Error("Solana JSON keypair public key bytes [32..64] do not match seed [0..32]");
  }
  return kp;
}

/**
 * Sign `message` using Ed25519 with a 32-byte private seed.
 * @param {Buffer | Uint8Array} message
 * @param {Buffer | Uint8Array} secretKey32
 * @returns {Buffer} 64-byte Ed25519 signature
 */
function signEd25519(message, secretKey32) {
  if (!(message instanceof Uint8Array)) {
    throw new TypeError("message must be a Buffer or Uint8Array");
  }
  const privKey = createPrivateKeyObject(secretKey32);
  const sig = crypto.sign(null, Buffer.isBuffer(message) ? message : Buffer.from(message), privKey);
  if (sig.length !== 64) {
    throw new Error(`Unexpected Ed25519 signature length: ${sig.length}`);
  }
  return sig;
}

/**
 * Verify a 64-byte Ed25519 signature over `message` against a 32-byte public key.
 * @param {Buffer | Uint8Array} message
 * @param {Buffer | Uint8Array} signature64
 * @param {Buffer | Uint8Array} publicKey32
 * @returns {boolean}
 */
function verifyEd25519(message, signature64, publicKey32) {
  if (!(message instanceof Uint8Array)) {
    throw new TypeError("message must be a Buffer or Uint8Array");
  }
  if (!(signature64 instanceof Uint8Array) || signature64.length !== 64) {
    throw new TypeError("signature64 must be a 64-byte Buffer or Uint8Array");
  }
  if (!(publicKey32 instanceof Uint8Array) || publicKey32.length !== 32) {
    throw new TypeError("publicKey32 must be a 32-byte Buffer or Uint8Array");
  }
  try {
    const pubKey = createPublicKeyObject(publicKey32);
    return crypto.verify(
      null,
      Buffer.isBuffer(message) ? message : Buffer.from(message),
      pubKey,
      Buffer.isBuffer(signature64) ? signature64 : Buffer.from(signature64)
    );
  } catch {
    return false;
  }
}

module.exports = {
  ED25519_P,
  ED25519_D,
  ED25519_SQRT_M1,
  MAX_SEEDS,
  MAX_SEED_LEN,
  PDA_MARKER,
  isOnEd25519Curve,
  createProgramAddressSync,
  findProgramAddressSync,
  findAssociatedTokenAddressSync,
  generateKeypair,
  keypairFromSeed,
  keypairFromSolanaJson,
  signEd25519,
  verifyEd25519,
};
