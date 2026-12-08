"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const btcInv = require("../lib/btc-invitation");

const BOB_NOID = "o125qayvgtmvqnlhqmqwe08dza3acaax5mct3u5h4uen3qtrds3jfset7wlk";
const PUB_G = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const PUB_2G = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const PUB_3G = "02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9";
const PUB_NEG_G = "0379be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";

function frameRawJson(jsonText) {
  const payload = Buffer.from(jsonText, "utf8");
  const csum = crypto.createHash("sha256").update(payload).digest().subarray(0, 4);
  return "no1dinv1:" + Buffer.concat([payload, csum]).toString("base64url");
}

function sampleParams(overrides = {}) {
  return {
    network: "signet",
    contract_version: 1,
    noid_micronoid: "10000000",
    btc_sats: "100000",
    bob_noid: BOB_NOID,
    bob_btc_pubkey: PUB_2G,
    ...overrides,
  };
}

test("strict zero-dependency rule: btc-invitation.js requires ONLY ./bech32 and node:crypto", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "lib", "btc-invitation.js"), "utf8");
  const requires = [...src.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]).sort();
  assert.deepEqual(requires, ["./bech32", "node:crypto"]);
});

test("profile constants and caps mirror swap-cli/src/btc_params.rs exactly", () => {
  assert.equal(btcInv.BTC_MAINNET_ENABLED, true);
  assert.equal(btcInv.BTC_P2WSH_DUST_SATS, 330n);
  assert.equal(btcInv.BTC_MAX_LOCKTIME_HEIGHT, 499_999_999);
  assert.equal(btcInv.MIN_NOID_MICRO, 10_000n);

  const m = btcInv.BTC_NETWORK_SPECS.mainnet;
  assert.equal(m.profile, "btc-mainnet");
  assert.equal(m.minLockSats, 10_000n);
  assert.equal(m.maxLockSats, 25_000_000n);
  assert.equal(m.maxNoidMicro, 500_000_000n);
  assert.equal(m.dOffset, 2_150);
  assert.equal(m.tBOffsetBlocks, 24);
  assert.equal(m.kRefund, 5);
  assert.equal(m.aliceCutoffBlocks, 6);
  assert.equal(m.minConfirmations, 3);
  assert.equal(m.rhsI1, 2_011);

  const s = btcInv.BTC_NETWORK_SPECS.signet;
  assert.equal(s.profile, "btc-signet");
  assert.equal(s.minLockSats, 5_000n);
  assert.equal(s.maxLockSats, 2_000_000n);
  assert.equal(s.maxNoidMicro, 20_000_000n);
  assert.equal(s.dOffset, 1_500);
  assert.equal(s.tBOffsetBlocks, 18);
  assert.equal(s.aliceCutoffBlocks, 6);
  assert.equal(s.minConfirmations, 3);
  assert.equal(s.rhsI1, 1_422);

  const r = btcInv.BTC_NETWORK_SPECS.regtest;
  assert.equal(r.profile, "btc-regtest");
  assert.equal(r.minLockSats, 5_000n);
  assert.equal(r.maxLockSats, 50_000_000n);
  assert.equal(r.maxNoidMicro, 20_000_000n);
  assert.equal(r.dOffset, 200);
  assert.equal(r.tBOffsetBlocks, 12);
  assert.equal(r.aliceCutoffBlocks, 3);
  assert.equal(r.minConfirmations, 1);
  assert.equal(r.rhsI1, 141);
});

test("exact BigInt decimal formatting, parsing, and implied NOID/BTC rate", () => {
  assert.equal(btcInv.formatSatsToBtc(0n), "0");
  assert.equal(btcInv.formatSatsToBtc(1n), "0.00000001");
  assert.equal(btcInv.formatSatsToBtc(5_000n), "0.00005");
  assert.equal(btcInv.formatSatsToBtc("100000"), "0.001");
  assert.equal(btcInv.formatSatsToBtc(100_000_000n), "1");
  assert.equal(btcInv.formatSatsToBtc(25_000_000n), "0.25");

  assert.equal(btcInv.parseBtcToSats("0"), 0n);
  assert.equal(btcInv.parseBtcToSats("0.00000001"), 1n);
  assert.equal(btcInv.parseBtcToSats("0.001"), 100_000n);
  assert.equal(btcInv.parseBtcToSats("1.23456789"), 123_456_789n);
  assert.equal(btcInv.parseBtcToSats("  0.02  "), 2_000_000n);

  for (const bad of ["0.000000001", "-0.001", "1e-5", "", "abc", ".5", "1.", "1.2.3", 123, null]) {
    assert.throws(() => btcInv.parseBtcToSats(bad), `expected parseBtcToSats(${JSON.stringify(bad)}) to throw`);
  }

  // 10 NOID for 0.001 BTC -> 10,000 NOID/BTC
  assert.equal(btcInv.impliedNoidPerBtc("10000000", "100000"), "10000");
  // 1 NOID for 300,000 sats (0.003 BTC) -> 333.333333 NOID/BTC
  assert.equal(btcInv.impliedNoidPerBtc(1_000_000n, 300_000n, 6), "333.333333");
  assert.equal(btcInv.impliedNoidPerBtc("0", "100000"), null);
  assert.equal(btcInv.impliedNoidPerBtc("10000000", "0"), null);
});

test("compressed 33-byte secp256k1 pubkey validation (BigInt y^2 = x^3 + 7 mod p Legendre check)", () => {
  for (const okPk of [PUB_G, PUB_2G, PUB_3G, PUB_NEG_G, "02" + "00".repeat(31) + "01"]) {
    assert.equal(btcInv.isValidCompressedSecp256k1Pubkey(okPk, { requireCanonicalLowerHex: true }), true, okPk);
  }
  // Buffer form works when canonical string not demanded
  assert.equal(btcInv.isValidCompressedSecp256k1Pubkey(Buffer.from(PUB_G, "hex")), true);

  // Uppercase rejected when requireCanonicalLowerHex=true
  assert.equal(btcInv.isValidCompressedSecp256k1Pubkey(PUB_G.toUpperCase(), { requireCanonicalLowerHex: true }), false);

  // All-zero / point at infinity / x = 0
  assert.equal(btcInv.isValidCompressedSecp256k1Pubkey("00".repeat(33)), false);
  assert.equal(btcInv.isValidCompressedSecp256k1Pubkey("02" + "00".repeat(32)), false);
  assert.equal(btcInv.isValidCompressedSecp256k1Pubkey("03" + "00".repeat(32)), false);

  // Wrong prefix (04, 01, 00) and uncompressed 65-byte key
  assert.equal(btcInv.isValidCompressedSecp256k1Pubkey("04" + PUB_G.slice(2)), false);
  assert.equal(btcInv.isValidCompressedSecp256k1Pubkey("01" + PUB_G.slice(2)), false);
  assert.equal(btcInv.isValidCompressedSecp256k1Pubkey("04" + PUB_G.slice(2) + PUB_2G.slice(2)), false);

  // x == SECP256K1_P (not reduced mod p) and x > p
  const pHex = btcInv.SECP256K1_P.toString(16).padStart(64, "0");
  assert.equal(btcInv.isValidCompressedSecp256k1Pubkey("02" + pHex), false);
  assert.equal(btcInv.isValidCompressedSecp256k1Pubkey("02" + "ff".repeat(32)), false);

  // Non-curve x coordinate: x = 5 -> 5^3 + 7 = 132 (not a quadratic residue mod p; matches btckey.rs test!)
  assert.equal(btcInv.isValidCompressedSecp256k1Pubkey("02" + "00".repeat(31) + "05"), false);
  assert.equal(btcInv.isValidCompressedSecp256k1Pubkey("03" + "00".repeat(31) + "05"), false);
});

test("Bitcoin Bech32/Bech32m and Parano1d o1... address validation", () => {
  // Valid Signet P2WPKH, P2WSH, and P2TR
  const p2wpkh = btcInv.validateBtcAddress("tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", "signet");
  assert.equal(p2wpkh.ok, true);
  assert.equal(p2wpkh.kind, "p2wpkh");
  assert.equal(p2wpkh.network, "signet");

  const p2wsh = btcInv.validateBtcAddress("tb1q050pzk5rhgck75kyvymgeva80pka5g005mh6fz7vv6qxhaml3ajscrlwxt", "signet");
  assert.equal(p2wsh.ok, true);
  assert.equal(p2wsh.kind, "p2wsh");

  const p2tr = btcInv.validateBtcAddress("tb1pqqqqp399et2xygdj5xreqhjjvcmzhxw4aywxecjdzew6hylgvsesf3hn0c", "signet");
  assert.equal(p2tr.ok, true);
  assert.equal(p2tr.kind, "p2tr");

  // Valid Regtest P2WSH (bcrt1q...)
  const regP2wsh = btcInv.validateBtcAddress("bcrt1qd4h97gj94r5tm8ye9zuyfqnnr0n24nqkljjpnha7az5yunwjd9js53tc55", "regtest");
  assert.equal(regP2wsh.ok, true);
  assert.equal(regP2wsh.kind, "p2wsh");
  assert.equal(regP2wsh.network, "regtest");
  assert.equal(
    btcInv.validateBtcAddress("bcrt1qd4h97gj94r5tm8ye9zuyfqnnr0n24nqkljjpnha7az5yunwjd9js53tc55", "signet").code,
    "WRONG_NETWORK_ADDRESS"
  );

  // Mainnet Bech32 P2WPKH/P2WSH/P2TR addresses accepted now that BTC_MAINNET_ENABLED = true,
  // while cross-network validation still rejects bc1... when signet is expected.
  const mainAddr = btcInv.validateBtcAddress("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", "mainnet");
  assert.equal(mainAddr.ok, true);
  assert.equal(mainAddr.network, "mainnet");
  assert.equal(mainAddr.kind, "p2wpkh");
  assert.equal(
    btcInv.validateBtcAddress("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", "signet").code,
    "WRONG_NETWORK_ADDRESS"
  );

  // Wrong network, mixed case, bad checksum, legacy addresses refused
  assert.equal(btcInv.validateBtcAddress("tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", "regtest").ok, false);
  assert.equal(btcInv.validateBtcAddress("Tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", "signet").ok, false);
  assert.equal(btcInv.validateBtcAddress("tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsq", "signet").ok, false);
  assert.equal(btcInv.validateBtcAddress("1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa", "signet").ok, false);
  assert.equal(btcInv.validateBtcAddress("mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn", "signet").ok, false);

  // Parano1d o1... bech32m address
  assert.equal(btcInv.noidAddressProblem(BOB_NOID), null);
  assert.ok(btcInv.noidAddressProblem(BOB_NOID.slice(0, -1) + "q"));
  assert.ok(btcInv.noidAddressProblem("tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx"));
});

test("v4 Bitcoin invitation round-trip on signet and regtest (contract_version 1 & 2)", () => {
  for (const [network, contract_version, sats, noid] of [
    ["signet", 1, "5000", "10000"],
    ["signet", 2, "2000000", "20000000"],
    ["regtest", 1, "50000000", "20000000"],
  ]) {
    const inv = btcInv.buildBtcInvitation(
      sampleParams({ network, contract_version, btc_sats: sats, noid_micronoid: noid })
    );
    assert.deepEqual(Object.keys(inv), [...btcInv.BTC_INVITE_KEYS]);
    assert.equal(inv.kind, "no1d-swap-invitation");
    assert.equal(inv.v, 4);
    assert.equal(inv.chain, "bitcoin");

    const code = btcInv.encodeBtcInvite(inv);
    assert.ok(code.startsWith("no1dinv1:"));

    const dec = btcInv.decodeBtcInvite(`  ${code}\n`);
    assert.equal(dec.ok, true);
    assert.deepEqual(dec.invite, inv);
    assert.equal(dec.canonicalCode, code);
    assert.equal(dec.fields.profile, `btc-${network}`);
    assert.equal(dec.fields.btc_sats, sats);
    assert.equal(dec.fields.noid_micronoid, noid);
    assert.equal(dec.fields.asset, "BTC");
    assert.equal(dec.fields.contract_version, String(contract_version));

    // parseBtcInvite accepts both compact code and raw JSON
    const fromCode = btcInv.parseBtcInvite(code);
    const fromJson = btcInv.parseBtcInvite(dec.canonicalJson);
    assert.equal(fromCode.ok, true);
    assert.equal(fromJson.ok, true);
    assert.deepEqual(fromJson.invite, inv);
  }

  // BigInt amount inputs accepted by buildBtcInvitation
  const bigInv = btcInv.buildBtcInvitation(sampleParams({ btc_sats: 150_000n, noid_micronoid: 15_000_000n }));
  assert.equal(bigInv.btc_sats, "150000");
  assert.equal(bigInv.noid_micronoid, "15000000");
});

test("v0.6.0 Mainnet v4 invitation round-trip and mainnet cap enforcement (min 10,000 sats, max 0.25 BTC, max 500 NOID)", () => {
  const inv = btcInv.buildBtcInvitation(
    sampleParams({ network: "mainnet", contract_version: 1, btc_sats: "100000", noid_micronoid: "10000000" })
  );
  assert.equal(inv.network, "mainnet");
  const code = btcInv.encodeBtcInvite(inv);
  const dec = btcInv.decodeBtcInvite(code);
  assert.equal(dec.ok, true);
  assert.equal(dec.fields.profile, "btc-mainnet");
  assert.equal(dec.fields.network, "mainnet");
  assert.equal(dec.fields.btc_sats, "100000");

  const raw = JSON.stringify({
    kind: "no1d-swap-invitation",
    v: 4,
    chain: "bitcoin",
    network: "mainnet",
    contract_version: 1,
    noid_micronoid: "10000000",
    btc_sats: "100000",
    bob_noid: BOB_NOID,
    bob_btc_pubkey: PUB_2G,
  });
  const framed = frameRawJson(raw);
  assert.equal(btcInv.parseBtcInvitationJson(raw).ok, true);
  assert.equal(btcInv.decodeBtcInvite(framed).ok, true);
  assert.equal(btcInv.parseBtcInvite(framed).ok, true);

  // Non-canonical profile string "btc-mainnet" in JSON network field is rejected with INVALID_NETWORK
  assert.throws(
    () => btcInv.buildBtcInvitation(sampleParams({ network: "btc-mainnet" })),
    (err) => err && err.code === "INVALID_NETWORK"
  );

  // Mainnet caps: below min (9,999 sats) or above max (25,000,001 sats or 500,000,001 micro-NOID) refused
  assert.throws(() =>
    btcInv.buildBtcInvitation(sampleParams({ network: "mainnet", btc_sats: "9999", noid_micronoid: "10000000" }))
  );
  assert.throws(() =>
    btcInv.buildBtcInvitation(sampleParams({ network: "mainnet", btc_sats: "25000001", noid_micronoid: "10000000" }))
  );
  assert.throws(() =>
    btcInv.buildBtcInvitation(sampleParams({ network: "mainnet", btc_sats: "100000", noid_micronoid: "500000001" }))
  );
});

test("caps, dust floors, and invalid field rejection", () => {
  // Below min lock sats (5000 on signet)
  const lowSats = btcInv.parseBtcInvitationJson(
    JSON.stringify({ kind: "no1d-swap-invitation", v: 4, chain: "bitcoin", ...sampleParams({ btc_sats: "4999" }) })
  );
  assert.equal(lowSats.ok, false);
  assert.equal(lowSats.code, "BELOW_MIN_LOCK");

  // Above max lock sats (2,000,000 on signet)
  const hiSats = btcInv.parseBtcInvitationJson(
    JSON.stringify({ kind: "no1d-swap-invitation", v: 4, chain: "bitcoin", ...sampleParams({ btc_sats: "2000001" }) })
  );
  assert.equal(hiSats.ok, false);
  assert.equal(hiSats.code, "OVER_CAP");

  // Below min NOID (10,000 micro-NOID)
  const lowNoid = btcInv.parseBtcInvitationJson(
    JSON.stringify({ kind: "no1d-swap-invitation", v: 4, chain: "bitcoin", ...sampleParams({ noid_micronoid: "9999" }) })
  );
  assert.equal(lowNoid.ok, false);
  assert.equal(lowNoid.code, "BELOW_DUST_FLOOR");

  // Above max NOID (20,000,000 micro-NOID on signet)
  const hiNoid = btcInv.parseBtcInvitationJson(
    JSON.stringify({ kind: "no1d-swap-invitation", v: 4, chain: "bitcoin", ...sampleParams({ noid_micronoid: "20000001" }) })
  );
  assert.equal(hiNoid.ok, false);
  assert.equal(hiNoid.code, "OVER_CAP");

  // Off-curve bob_btc_pubkey rejected
  const offCurve = btcInv.parseBtcInvitationJson(
    JSON.stringify({
      kind: "no1d-swap-invitation",
      v: 4,
      chain: "bitcoin",
      ...sampleParams({ bob_btc_pubkey: "02" + "00".repeat(31) + "05" }),
    })
  );
  assert.equal(offCurve.ok, false);
  assert.equal(offCurve.code, "INVALID_BOB_BTC_PUBKEY");

  // Invalid contract_version
  for (const cv of [0, 3, "1", null]) {
    const badCv = btcInv.parseBtcInvitationJson(
      JSON.stringify({ kind: "no1d-swap-invitation", v: 4, chain: "bitcoin", ...sampleParams({ contract_version: cv }) })
    );
    assert.equal(badCv.ok, false);
    assert.equal(badCv.code, "INVALID_CONTRACT_VERSION");
  }
});

test("fuzz, corruption, BOM, checksum, prototype-pollution, secret-key, and cross-version rejection", () => {
  const validCode = btcInv.encodeBtcInvite(btcInv.buildBtcInvitation(sampleParams()));

  // Checksum tamper
  const lastChar = validCode.slice(-1);
  const tampered = validCode.slice(0, -1) + (lastChar === "A" ? "B" : "A");
  assert.equal(btcInv.decodeBtcInvite(tampered).code, "BAD_CHECKSUM");

  // Oversize
  assert.equal(btcInv.parseBtcInvite("no1dinv1:" + "A".repeat(3000)).code, "TOO_LARGE");

  // UTF-8 BOM (string & binary payload)
  assert.equal(btcInv.decodeBtcInvite("\uFEFF" + validCode).code, "BOM");
  const bomPayload = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("{}", "utf8")]);
  const bomCsum = crypto.createHash("sha256").update(bomPayload).digest().subarray(0, 4);
  const bomCode = "no1dinv1:" + Buffer.concat([bomPayload, bomCsum]).toString("base64url");
  assert.equal(btcInv.decodeBtcInvite(bomCode).code, "BOM");

  // Invalid UTF-8 inside valid checksum frame
  const badUtf8 = Buffer.from([0xff, 0xfe, 0xfd]);
  const badUtf8Csum = crypto.createHash("sha256").update(badUtf8).digest().subarray(0, 4);
  const badUtf8Code = "no1dinv1:" + Buffer.concat([badUtf8, badUtf8Csum]).toString("base64url");
  assert.equal(btcInv.decodeBtcInvite(badUtf8Code).code, "INVALID_UTF8");

  // Duplicate keys
  const dupJson =
    '{"kind":"no1d-swap-invitation","v":4,"chain":"bitcoin","network":"signet","network":"regtest","contract_version":1,"noid_micronoid":"10000000","btc_sats":"100000","bob_noid":"' +
    BOB_NOID +
    '","bob_btc_pubkey":"' +
    PUB_2G +
    '"}';
  assert.equal(btcInv.parseBtcInvitationJson(dupJson).code, "DUPLICATE_KEY");

  // Escaped prototype-pollution key
  const protoJson = '{"\\u005f_proto__":{"polluted":true}}';
  assert.equal(btcInv.parseBtcInvitationJson(protoJson).code, "PROTOTYPE_POLLUTION");
  assert.equal(btcInv.parseBtcInvitationJson('{"constructor":{}}').code, "PROTOTYPE_POLLUTION");

  // Secret keys rejected at JSON level
  for (const key of ["wif", "secret", "preimage", "privkey", "revealed_secret_hex", "passphrase"]) {
    const secJson = JSON.stringify({
      kind: "no1d-swap-invitation",
      v: 4,
      chain: "bitcoin",
      ...sampleParams(),
      [key]: "deadbeef",
    });
    assert.equal(btcInv.parseBtcInvitationJson(secJson).code, "FORBIDDEN_SECRET_KEY", `key=${key}`);
  }

  // Cross-version (v1/v2/v3) rejected
  const v3Sol = frameRawJson(
    JSON.stringify({
      kind: "no1d-swap-invitation",
      v: 3,
      chain: "solana",
      network: "devnet",
    })
  );
  assert.equal(btcInv.decodeBtcInvite(v3Sol).code, "UNSUPPORTED_VERSION");

  // Unknown key rejected
  const extraJson = JSON.stringify({
    kind: "no1d-swap-invitation",
    v: 4,
    chain: "bitcoin",
    ...sampleParams(),
    extra: 1,
  });
  assert.equal(btcInv.parseBtcInvitationJson(extraJson).code, "UNKNOWN_KEY");

  // Never throws on arbitrary garbage
  for (const garbage of [null, undefined, 42, {}, [], "", "   ", "no1dinv1:", "no1dinv1:!!!", "{broken"]) {
    const res = btcInv.parseBtcInvite(garbage);
    assert.equal(res.ok, false);
  }
});
