"use strict";
/*
 * The derivation of every key and passphrase from the install secret S (piece 4, spec 6.3). Pure functions over bytes; standard library only.
 *
 *   K(L, R)       = HMAC-SHA256(key = S, message = ASCII("no1d-swap/v1/" + L + "/" + R))
 *                   L is "swap-passphrase", "board" or "migrated-passphrase"; R is the run id (32 lower-case hex characters)
 *   passphrase(R) = lower-case hex of K("swap-passphrase", R)           64 characters, handed to swap-cli as SWAP_PASSPHRASE
 *   boardKey(R)   = K("board", R)                                        32 bytes, an AES-256-GCM key (sealed.js)
 *   migratedKey(R)= K("migrated-passphrase", R)                          32 bytes, an AES-256-GCM key (sealed.js)
 *   inviteKey     = HMAC-SHA256(S, "no1d-swap/v1/board-invite/install")  32 bytes
 *   historyKey    = HMAC-SHA256(S, "no1d-swap/v1/payout-history/install") 32 bytes, an AES-256-GCM key for payout-history.sealed (sealed.js)
 *   keyCheck      = first 8 bytes of HMAC-SHA256(S, "no1d-swap/v1/key-check"), as 16 lower-case hex characters
 *   makerKey(L)   = HMAC-SHA256(S, "no1d-swap/v1/" + L + "/install")    32 bytes; L is one of MAKER_LABELS ("Provide Liquidity", v0.8.0):
 *                   maker-eth (the hot wallet's secp256k1 key), maker-sol, maker-btc, maker-nostr (the maker's Nostr key),
 *                   maker-vault-pass (the mm_vault passphrase bytes). The run id of these labels is the fixed word "install".
 *
 * The run id is read from run.json, never from the folder name. The same thing by hand (no program needed) is written in desktop/README.md and
 * done by desktop/tools/recovery.js. Appendix A of the build spec holds the test vectors; desktop/test/derive.test.js checks them.
 *
 * No function here keeps S: the caller owns the buffer and zero-fills it. Strings made from it (the passphrase) are the caller's to keep short.
 */

const crypto = require("crypto");

const LABELS = Object.freeze(["swap-passphrase", "board", "migrated-passphrase", "swap-backup"]);
const RUN_ID_RE = /^[0-9a-f]{32}$/;
// The in-app liquidity provider's keys. Never part of LABELS: K(L, R) refuses them, they exist for the fixed run id "install" only.
const MAKER_LABELS = Object.freeze(["maker-eth", "maker-sol", "maker-btc", "maker-nostr", "maker-vault-pass"]);
const MAKER_RUN_ID = "install";

class DeriveError extends Error {}

function isRunId(x) {
  return typeof x === "string" && RUN_ID_RE.test(x);
}

function checkSecret(S) {
  if (!Buffer.isBuffer(S) || S.length !== 32) throw new DeriveError("the install secret is not 32 bytes");
}

function mac(S, text) {
  checkSecret(S);
  return crypto.createHmac("sha256", S).update(Buffer.from(text, "ascii")).digest();
}

/** K(L, R): 32 bytes. */
function K(S, label, runId) {
  if (!LABELS.includes(label)) throw new DeriveError("unknown derivation label");
  if (!isRunId(runId)) throw new DeriveError("the run id must be 32 lower-case hex characters");
  return mac(S, `no1d-swap/v1/${label}/${runId}`);
}

/** The swap's passphrase: a 64-character lower-case hex string. */
function passphrase(S, runId) {
  return K(S, "swap-passphrase", runId).toString("hex");
}

function boardKey(S, runId) {
  return K(S, "board", runId);
}

function migratedKey(S, runId) {
  return K(S, "migrated-passphrase", runId);
}

/** K("swap-backup", R): 32 bytes, AES-256-GCM key for a per-swap sealed backup file. */
function backupKey(S, runId) {
  return K(S, "swap-backup", runId);
}

function inviteKey(S) {
  return mac(S, "no1d-swap/v1/board-invite/install");
}

/** K("payout-history", "install"): the key of the sealed history of payout addresses. The run id of this label is the fixed word "install". */
function historyKey(S) {
  return mac(S, "no1d-swap/v1/payout-history/install");
}

/** makerKey(L): 32 bytes for one of MAKER_LABELS. The caller owns the buffer and zero-fills it. */
function makerKey(S, label) {
  if (!MAKER_LABELS.includes(label)) throw new DeriveError("unknown maker derivation label");
  return mac(S, `no1d-swap/v1/${label}/${MAKER_RUN_ID}`);
}

/** Every maker key at once: { eth, sol, btc, nostr, vaultPass }, five fresh 32-byte buffers the caller zero-fills. */
function makerSecrets(S) {
  checkSecret(S);
  return {
    eth: makerKey(S, "maker-eth"),
    sol: makerKey(S, "maker-sol"),
    btc: makerKey(S, "maker-btc"),
    nostr: makerKey(S, "maker-nostr"),
    vaultPass: makerKey(S, "maker-vault-pass"),
  };
}

/** 16 lower-case hex characters. It tells an install apart from another one; it reveals nothing of S. */
function keyCheck(S) {
  return mac(S, "no1d-swap/v1/key-check").subarray(0, 8).toString("hex");
}

module.exports = { LABELS, MAKER_LABELS, MAKER_RUN_ID, DeriveError, isRunId, K, passphrase, boardKey, migratedKey, backupKey, inviteKey, historyKey, keyCheck, makerKey, makerSecrets };
