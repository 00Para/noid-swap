"use strict";
/*
 * The in-app liquidity provider's keys, in the Electron main process (v0.8.0, invariant I5/E7).
 *
 * The keys are derived from the install secret S by derive.makerSecrets (labels maker-eth, maker-sol, maker-btc, maker-nostr, maker-vault-pass,
 * run id "install"). They live in main only for as long as it takes to hand them to the maker-host child on its stdin: never argv, never the
 * environment, never the renderer. The init line itself is built straight into a Buffer (hexInto) so the secret never becomes a JS string in main;
 * the caller zero-fills that buffer and the key buffers once the line is written.
 *
 * Pure module: no Electron, no file access.
 */

const { keccak256 } = require("../../ui/app/lib/keccak");

let vendorCache = null;
const vendor = () => {
  if (!vendorCache) vendorCache = require("../../ui/app/vendor");
  return vendorCache;
};

const HEX = Buffer.from("0123456789abcdef", "ascii");

/** Writes the lower-case hex of `src` into `out` at `offset`, two bytes per input byte. No string is made. Returns the next offset. */
function hexInto(out, offset, src) {
  if (!Buffer.isBuffer(out) || !(src instanceof Uint8Array)) throw new TypeError("hexInto needs buffers");
  if (offset + src.length * 2 > out.length) throw new RangeError("hexInto: the output is too small");
  let o = offset;
  for (let i = 0; i < src.length; i++) {
    out[o++] = HEX[src[i] >> 4];
    out[o++] = HEX[src[i] & 15];
  }
  return o;
}

/** The Ethereum address (lower-case 0x + 40 hex) of a 32-byte secp256k1 private key. Public data only. */
function ethAddressOf(priv) {
  if (!(priv instanceof Uint8Array) || priv.length !== 32) throw new Error("the hot wallet key is not 32 bytes");
  const { secp256k1 } = vendor();
  if (!secp256k1.utils.isValidPrivateKey(priv)) throw new Error("the hot wallet key is not a valid secp256k1 key");
  const pub = secp256k1.getPublicKey(priv, false); // 65 bytes, 0x04 || X || Y
  const h = keccak256(Buffer.from(pub.subarray(1)));
  return `0x${Buffer.from(h).subarray(12).toString("hex")}`;
}

/** Zero-fills every Buffer value of an object (the makerSecrets bundle). Never throws. */
function zeroSecrets(obj) {
  if (!obj || typeof obj !== "object") return;
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (v instanceof Uint8Array) {
      try {
        v.fill(0);
      } catch {
        /* nothing more to do */
      }
    }
  }
}

const SECRET_NAMES = Object.freeze(["eth", "sol", "btc", "nostr", "vaultPass"]);

/**
 * The maker-host init line as ONE Buffer ending in "\n": {"op":"init", ...publicFields, "secrets":{"eth":"<hex>",...}}.
 * `publicFields` must hold no secret (it is JSON.stringify'd). Each secret is a 32-byte buffer and is hex-encoded straight into the output buffer.
 * The caller zero-fills the returned buffer after writing it.
 */
function buildInitLine(publicFields, secrets) {
  if (!publicFields || typeof publicFields !== "object" || Array.isArray(publicFields)) throw new TypeError("init fields must be an object");
  if (Object.prototype.hasOwnProperty.call(publicFields, "secrets") || Object.prototype.hasOwnProperty.call(publicFields, "op")) throw new TypeError("init fields must not name op or secrets");
  for (const n of SECRET_NAMES) {
    if (!secrets || !(secrets[n] instanceof Uint8Array) || secrets[n].length !== 32) throw new TypeError(`the ${n} key is not 32 bytes`);
  }
  const head = Buffer.from(`{"op":"init",${JSON.stringify(publicFields).slice(1, -1)}${Object.keys(publicFields).length ? "," : ""}"secrets":{`, "utf8");
  const parts = SECRET_NAMES.map((n, i) => ({ pre: Buffer.from(`${i ? "," : ""}"${n}":"`, "ascii"), key: secrets[n] }));
  const tail = Buffer.from("}}\n", "ascii");
  const total = head.length + parts.reduce((a, p) => a + p.pre.length + 64 + 1, 0) + tail.length;
  const out = Buffer.alloc(total);
  let o = head.copy(out, 0);
  for (const p of parts) {
    o += p.pre.copy(out, o);
    o = hexInto(out, o, p.key);
    out[o++] = 0x22; // closing quote
  }
  o += tail.copy(out, o);
  if (o !== total) {
    out.fill(0);
    throw new Error("init line length mismatch");
  }
  return out;
}

module.exports = { hexInto, ethAddressOf, zeroSecrets, buildInitLine, SECRET_NAMES };
