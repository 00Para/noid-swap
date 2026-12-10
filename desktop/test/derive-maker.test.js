"use strict";
// v0.8.0 "Provide Liquidity": the maker labels (fixed run id "install") and the byte-identical outputs of every older label.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const derive = require("../lib/derive");
const makerkeys = require("../lib/makerkeys");

const S = Buffer.from([...Array(32).keys()]); // the public test vector: never a real install
const R = "0123456789abcdef0123456789abcdef";

test("older labels are unchanged (the Appendix A vectors, byte for byte)", () => {
  assert.equal(derive.passphrase(S, R), "1390979abfa070d153819225d0f04fe3dba89cd5c662d7bdb845ed2b534fe8b1");
  assert.equal(derive.boardKey(S, R).toString("hex"), "c975bc412f50ddc463ae4e42c210a5f66afff65b2868d49adfbbfa771d1d5b67");
  assert.equal(derive.migratedKey(S, R).toString("hex"), "8843ab4c55972fb21ffc867db6c614748bde21413c4f0d88cd290f30f3610bd3");
  assert.equal(derive.backupKey(S, R).toString("hex"), "e2531f47d865db5e7ee06cbc770a5266097ce3d9f47f22f63418e941c07939f1");
  assert.equal(derive.inviteKey(S).toString("hex"), "b7dfde707306fb24ee84c6d804fc5233ad191112dd1a21080dd955b01b475aec");
  assert.equal(derive.historyKey(S).toString("hex"), "5c9c917a08988123b632d429696e657f2366b58f47139c880178ee52f2f102c5");
  assert.equal(derive.keyCheck(S), "3b25908f21bea838");
  assert.deepEqual([...derive.LABELS], ["swap-passphrase", "board", "migrated-passphrase", "swap-backup"]);
});

test("maker labels: fixed vectors for the run id \"install\"", () => {
  const want = {
    "maker-eth": "f03cc2e59c1ea024808b570081fba5ac817f5536c979ce69e6a067c25d9c5a01",
    "maker-sol": "3ac9875df23e6d883a62efe8d5da652b20816270f4201c1d405801357010c164",
    "maker-btc": "a43bad668b241fb5dce262529b307d42b0fc8bdea7b332003d5ed5fcb0cebc5f",
    "maker-nostr": "aa94d91ec79298396d8b7cd435562fbd8615a0c875ca55623598a6d4721784e4",
    "maker-vault-pass": "319bdf3c02a61b8cfe9113731d47d211d4ae37d48c04a69bb4ec06a133188372",
  };
  assert.deepEqual([...derive.MAKER_LABELS], Object.keys(want));
  for (const [label, hex] of Object.entries(want)) {
    assert.equal(derive.makerKey(S, label).toString("hex"), hex, label);
    // the plain HMAC of the named message
    assert.equal(crypto.createHmac("sha256", S).update(`no1d-swap/v1/${label}/install`).digest("hex"), hex, label);
  }
  const all = derive.makerSecrets(S);
  assert.deepEqual(Object.keys(all).sort(), ["btc", "eth", "nostr", "sol", "vaultPass"]);
  assert.equal(all.eth.toString("hex"), want["maker-eth"]);
  assert.equal(all.nostr.toString("hex"), want["maker-nostr"]);
  assert.equal(all.vaultPass.toString("hex"), want["maker-vault-pass"]);
});

test("maker labels are refused by K(L, R) and unknown maker labels are refused", () => {
  for (const l of derive.MAKER_LABELS) assert.throws(() => derive.K(S, l, R), derive.DeriveError);
  for (const bad of ["maker", "maker-eth ", "maker-ETH", "maker-l2", "swap-passphrase", "", null]) assert.throws(() => derive.makerKey(S, bad), derive.DeriveError);
  assert.throws(() => derive.makerKey(Buffer.alloc(31), "maker-eth"), derive.DeriveError);
  assert.throws(() => derive.makerSecrets(Buffer.alloc(31)), derive.DeriveError);
  // every maker key differs from every older one
  const keys = new Set([
    ...derive.MAKER_LABELS.map((l) => derive.makerKey(S, l).toString("hex")),
    derive.inviteKey(S).toString("hex"),
    derive.historyKey(S).toString("hex"),
  ]);
  assert.equal(keys.size, derive.MAKER_LABELS.length + 2);
});

test("the hot wallet address of the maker-eth key (secp256k1 + keccak256), and zeroing", () => {
  // the well-known vector: private key 1 is the generator's address
  const one = Buffer.alloc(32);
  one[31] = 1;
  assert.equal(makerkeys.ethAddressOf(one), "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf");
  const addr = makerkeys.ethAddressOf(derive.makerKey(S, "maker-eth"));
  assert.match(addr, /^0x[0-9a-f]{40}$/);
  assert.throws(() => makerkeys.ethAddressOf(Buffer.alloc(32)), /not a valid/);
  assert.throws(() => makerkeys.ethAddressOf(Buffer.alloc(31)), /32 bytes/);
  const secrets = derive.makerSecrets(S);
  makerkeys.zeroSecrets(secrets);
  for (const k of Object.keys(secrets)) assert.ok(secrets[k].every((b) => b === 0), k);
});

test("hexInto encodes a buffer into a buffer without making a string", () => {
  const src = Buffer.from([0, 1, 0xab, 0xff]);
  const out = Buffer.alloc(8);
  makerkeys.hexInto(out, 0, src);
  assert.equal(out.toString("ascii"), "0001abff");
});
