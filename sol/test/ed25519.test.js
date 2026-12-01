"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const { decodePubkey, encodePubkey } = require("../src/base58");
const {
  ED25519_D,
  ED25519_P,
  ED25519_SQRT_M1,
  PDA_MARKER,
  createProgramAddressSync,
  findAssociatedTokenAddressSync,
  findProgramAddressSync,
  generateKeypair,
  isOnEd25519Curve,
  keypairFromSeed,
  keypairFromSolanaJson,
  signEd25519,
  verifyEd25519,
} = require("../src/ed25519");
const {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  MAINNET_USDC_MINT,
  MAINNET_USDT_MINT,
  SPL_TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
} = require("../src/codec");

function modP(a) {
  const r = a % ED25519_P;
  return r >= 0n ? r : r + ED25519_P;
}

function powModP(base, exp) {
  let res = 1n;
  let b = modP(base);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) res = (res * b) % ED25519_P;
    b = (b * b) % ED25519_P;
    e >>= 1n;
  }
  return res;
}

function decodeY(buf) {
  let y = 0n;
  for (let i = 31; i >= 0; i--) {
    y = (y << 8n) | BigInt(i === 31 ? buf[i] & 0x7f : buf[i]);
  }
  return modP(y);
}

/**
 * Independent algebraic curve-equation & Legendre-symbol oracle:
 * - If on curve: explicitly reconstructs x and asserts (-x^2 + y^2) === (1 + d*x^2*y^2) (mod p).
 * - If off curve: asserts Euler's criterion (u * v^-1)^((p-1)/2) === p - 1 (mod p).
 */
function assertAlgebraicCurveOracle(buf, expectedOnCurve) {
  const y = decodeY(buf);
  const y2 = (y * y) % ED25519_P;
  const u = modP(y2 - 1n);
  const v = modP(ED25519_D * y2 + 1n);
  const vInv = powModP(v, ED25519_P - 2n);
  const x2 = (u * vInv) % ED25519_P;

  if (expectedOnCurve) {
    let x = powModP(x2, (ED25519_P + 3n) >> 3n);
    if ((x * x) % ED25519_P !== x2) {
      x = (x * ED25519_SQRT_M1) % ED25519_P;
    }
    assert.equal((x * x) % ED25519_P, x2, "reconstructed x^2 != u/v");
    const lhs = modP(-(x * x) + y2);
    const rhs = modP(1n + ((ED25519_D * ((x * x) % ED25519_P)) % ED25519_P) * y2);
    assert.equal(lhs, rhs, "reconstructed (x, y) failed twisted Edwards equation");
  } else {
    assert.notEqual(u, 0n);
    const legendre = powModP(x2, (ED25519_P - 1n) >> 1n);
    assert.equal(legendre, ED25519_P - 1n, "off-curve point must be a quadratic non-residue");
  }
}

test("isOnEd25519Curve matches curve25519-dalek edge cases and algebraic oracle", () => {
  // Exact RFC 8032 constant d
  assert.equal(
    ED25519_D.toString(16),
    "52036cee2b6ffe738cc740797779e89800700a4d4141d8ab75eb4dca135978a3"
  );

  // Identity (0, 1) with sign bit 0 and sign bit 1 (curve25519-dalek accepts both)
  const id0 = Buffer.alloc(32, 0);
  id0[0] = 1;
  assert.equal(isOnEd25519Curve(id0), true);
  assertAlgebraicCurveOracle(id0, true);

  const id1 = Buffer.from(id0);
  id1[31] = 0x80;
  assert.equal(isOnEd25519Curve(id1), true);
  assertAlgebraicCurveOracle(id1, true);

  // Order-2 point (0, -1): y = p - 1 = 2^255 - 20
  const ord2 = Buffer.alloc(32, 0xff);
  ord2[0] = 0xec;
  ord2[31] = 0x7f;
  assert.equal(isOnEd25519Curve(ord2), true);
  assertAlgebraicCurveOracle(ord2, true);

  // Order-4 point (±sqrt(-1), 0): [0; 32] = SYSTEM_PROGRAM_ID
  assert.equal(isOnEd25519Curve(SYSTEM_PROGRAM_ID), true);
  assertAlgebraicCurveOracle(SYSTEM_PROGRAM_ID, true);

  // Non-canonical y = p = 2^255 - 19 reduces mod p to y = 0 (exact curve25519-dalek parity)
  const yEqP = Buffer.alloc(32, 0xff);
  yEqP[0] = 0xed;
  yEqP[31] = 0x7f;
  assert.equal(isOnEd25519Curve(yEqP), true);

  // RFC 8032 Ed25519 base point B (y = 4/5 mod p)
  const basePoint = Buffer.from(
    "5866666666666666666666666666666666666666666666666666666666666666",
    "hex"
  );
  assert.equal(isOnEd25519Curve(basePoint), true);
  assertAlgebraicCurveOracle(basePoint, true);

  // Off-curve y = 2
  const off2 = Buffer.alloc(32, 0);
  off2[0] = 2;
  assert.equal(isOnEd25519Curve(off2), false);
  assertAlgebraicCurveOracle(off2, false);

  // 40 freshly generated Node Ed25519 public keys MUST all be on-curve
  for (let i = 0; i < 40; i++) {
    const kp = generateKeypair();
    assert.equal(isOnEd25519Curve(kp.publicKey32), true);
    assertAlgebraicCurveOracle(kp.publicKey32, true);
  }

  // 150 deterministic SHA-256 digests cross-checked against independent algebraic oracle
  let onCount = 0;
  let offCount = 0;
  for (let i = 0; i < 150; i++) {
    const digest = crypto.createHash("sha256").update(`curve-oracle-${i}`).digest();
    const res = isOnEd25519Curve(digest);
    assertAlgebraicCurveOracle(digest, res);
    if (res) onCount++;
    else offCount++;
  }
  assert.ok(onCount > 40 && offCount > 40, `unexpected split: on=${onCount}, off=${offCount}`);

  // Reject wrong lengths
  assert.throws(() => isOnEd25519Curve(Buffer.alloc(31)));
  assert.throws(() => isOnEd25519Curve(Buffer.alloc(33)));
});

test("createProgramAddressSync matches official solana-sdk PDA test vectors", () => {
  // Official vectors from agave/sdk/pubkey/src/lib.rs::tests::test_create_program_address
  const bpfLoader = decodePubkey("BPFLoader1111111111111111111111111111111111");

  // On-curve vector MUST be rejected
  assert.throws(
    () => createProgramAddressSync([Buffer.from(""), Buffer.from([0])], bpfLoader),
    /on the Ed25519 curve/i
  );

  // Off-curve official vectors MUST match byte-for-byte
  assert.equal(
    encodePubkey(createProgramAddressSync([Buffer.from(""), Buffer.from([1])], bpfLoader)),
    "3gF2KMe9KiC6FNVBmfg9i267aMPvK37FewCip4eGBFcT"
  );
  assert.equal(
    encodePubkey(createProgramAddressSync([Buffer.from("☉", "utf8")], bpfLoader)),
    "7ytmC1nT1xY4RfxCV2ZgyA7UakC93do5ZdyhdF3EtPj7"
  );
  assert.equal(
    encodePubkey(
      createProgramAddressSync([Buffer.from("Talking"), Buffer.from("Squirrels")], bpfLoader)
    ),
    "HwRVBufQ4haG5XSgpspwKtNd3PC9GM9m1196uJW36vds"
  );

  // Seed limit & type enforcement
  assert.throws(() => createProgramAddressSync([Buffer.alloc(33)], bpfLoader), /exceeds 32/);
  assert.throws(
    () => createProgramAddressSync(Array.from({ length: 17 }, () => Buffer.from([1])), bpfLoader),
    /Too many PDA seeds/
  );
  assert.throws(() => createProgramAddressSync(["not-a-buffer"], bpfLoader), TypeError);
});

test("findProgramAddressSync returns highest off-curve bump and verifies all skipped bumps are on-curve", () => {
  const programId = decodePubkey("BPFLoader1111111111111111111111111111111111");
  let sawBump255 = false;
  let sawLowerBump = false;

  for (let i = 0; i < 30; i++) {
    const seed = Buffer.from(`htlc_v1_test_${i}`);
    const { pubkey, bump } = findProgramAddressSync([seed], programId);
    assert.ok(bump >= 0 && bump <= 255);
    if (bump === 255) sawBump255 = true;
    if (bump < 255) sawLowerBump = true;

    // Canonical bump matches createProgramAddressSync and is algebraically off-curve
    assert.deepEqual(createProgramAddressSync([seed, Buffer.from([bump])], programId), pubkey);
    assert.equal(isOnEd25519Curve(pubkey), false);
    assertAlgebraicCurveOracle(pubkey, false);

    // Every higher bump > bump MUST have landed on-curve!
    for (let higher = 255; higher > bump; higher--) {
      const h = crypto
        .createHash("sha256")
        .update(seed)
        .update(Buffer.from([higher]))
        .update(programId)
        .update(PDA_MARKER)
        .digest();
      assert.equal(isOnEd25519Curve(h), true);
      assertAlgebraicCurveOracle(h, true);
      assert.throws(() => createProgramAddressSync([seed, Buffer.from([higher])], programId));
    }
  }

  assert.equal(sawBump255, true, "expected at least one bump == 255 case");
  assert.equal(sawLowerBump, true, "expected at least one multi-step bump < 255 case");

  // Input validation errors throw immediately (not masked as bump failure)
  assert.throws(
    () => findProgramAddressSync(Array.from({ length: 16 }, () => Buffer.from([1])), programId),
    /Too many PDA seeds/
  );
  assert.throws(() => findProgramAddressSync([Buffer.alloc(33)], programId), /exceeds 32/);
});

test("findAssociatedTokenAddressSync derives canonical off-curve SPL ATAs", () => {
  const owner = keypairFromSeed(Buffer.alloc(32, 0x11)).publicKey32;
  const ataUsdt = findAssociatedTokenAddressSync(owner, MAINNET_USDT_MINT);
  const direct = findProgramAddressSync(
    [owner, SPL_TOKEN_PROGRAM_ID, MAINNET_USDT_MINT],
    ASSOCIATED_TOKEN_PROGRAM_ID
  );

  assert.deepEqual(ataUsdt.pubkey, direct.pubkey);
  assert.equal(ataUsdt.bump, direct.bump);
  assert.equal(isOnEd25519Curve(ataUsdt.pubkey), false);
  assertAlgebraicCurveOracle(ataUsdt.pubkey, false);

  // Base58 string inputs produce identical ATA
  const ataFromB58 = findAssociatedTokenAddressSync(
    encodePubkey(owner),
    encodePubkey(MAINNET_USDT_MINT)
  );
  assert.deepEqual(ataFromB58, ataUsdt);

  // Different mint yields distinct ATA
  const ataUsdc = findAssociatedTokenAddressSync(owner, MAINNET_USDC_MINT);
  assert.equal(ataUsdc.pubkey.equals(ataUsdt.pubkey), false);
});

test("Ed25519 keypairFromSeed, signEd25519, and verifyEd25519 match RFC 8032 test vectors", () => {
  // RFC 8032 Section 7.1 TEST 1 (empty message)
  const seed1 = Buffer.from(
    "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
    "hex"
  );
  const kp1 = keypairFromSeed(seed1);
  assert.equal(
    kp1.publicKey32.toString("hex"),
    "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"
  );
  assert.deepEqual(kp1.keypair64, Buffer.concat([seed1, kp1.publicKey32]));

  const sig1 = signEd25519(Buffer.alloc(0), kp1.secretKey32);
  assert.equal(
    sig1.toString("hex"),
    "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155" +
      "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"
  );
  assert.equal(verifyEd25519(Buffer.alloc(0), sig1, kp1.publicKey32), true);

  // RFC 8032 Section 7.1 TEST 2 (1-byte message 0x72)
  const seed2 = Buffer.from(
    "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
    "hex"
  );
  const kp2 = keypairFromSeed(seed2);
  assert.equal(
    kp2.publicKey32.toString("hex"),
    "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c"
  );
  const msg2 = Buffer.from("72", "hex");
  const sig2 = signEd25519(msg2, kp2.secretKey32);
  assert.equal(
    sig2.toString("hex"),
    "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da" +
      "085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"
  );
  assert.equal(verifyEd25519(msg2, sig2, kp2.publicKey32), true);

  // Tampered message, tampered signature, wrong key, and off-curve key MUST return false
  assert.equal(verifyEd25519(Buffer.from("73", "hex"), sig2, kp2.publicKey32), false);
  const badSig = Buffer.from(sig2);
  badSig[0] ^= 1;
  assert.equal(verifyEd25519(msg2, badSig, kp2.publicKey32), false);
  assert.equal(verifyEd25519(msg2, sig2, kp1.publicKey32), false);
  const offCurve = Buffer.alloc(32, 0);
  offCurve[0] = 2;
  assert.equal(verifyEd25519(msg2, sig2, offCurve), false);
});

test("keypairFromSolanaJson strictly validates bytes and pubkey consistency", () => {
  const kp = generateKeypair();
  const jsonArr = Array.from(kp.keypair64);
  const parsed = keypairFromSolanaJson(jsonArr);
  assert.deepEqual(parsed.secretKey32, kp.secretKey32);
  assert.deepEqual(parsed.publicKey32, kp.publicKey32);
  assert.deepEqual(parsed.keypair64, kp.keypair64);

  // Tampered pubkey byte in [32..64] MUST be rejected
  const tamperedPub = jsonArr.slice();
  tamperedPub[63] ^= 1;
  assert.throws(() => keypairFromSolanaJson(tamperedPub), /do not match/i);

  // Structural & byte-range rejections
  assert.throws(() => keypairFromSolanaJson(kp.keypair64), TypeError); // Buffer, not Array
  assert.throws(() => keypairFromSolanaJson(jsonArr.slice(0, 63)), /length 64/);
  assert.throws(() => keypairFromSolanaJson([...jsonArr, 0]), /length 64/);

  const withNeg = jsonArr.slice();
  withNeg[0] = -1;
  assert.throws(() => keypairFromSolanaJson(withNeg));

  const with256 = jsonArr.slice();
  with256[5] = 256;
  assert.throws(() => keypairFromSolanaJson(with256));

  const withFloat = jsonArr.slice();
  withFloat[10] = 1.5;
  assert.throws(() => keypairFromSolanaJson(withFloat));

  const withStr = jsonArr.slice();
  withStr[12] = "12";
  assert.throws(() => keypairFromSolanaJson(withStr));

  // LOW-1: Explicitly reject all-zero 32-byte Ed25519 seed (both with matching derived pubkey and all-64 zeros)
  const zeroSeedKp = keypairFromSeed(Buffer.alloc(32, 0));
  const zeroSeedWithValidPub = Array.from(zeroSeedKp.keypair64);
  assert.throws(() => keypairFromSolanaJson(zeroSeedWithValidPub), /all-zero Ed25519 seed refused/i);
  assert.throws(() => keypairFromSolanaJson(new Array(64).fill(0)), /all-zero Ed25519 seed refused/i);
});

test("LOW-7/INFO-3: createPrivateKeyObject zeroes temporary PKCS#8 DER buffer after key creation", () => {
  const seed = Buffer.from(
    "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20",
    "hex"
  );
  const captured = [];
  const origConcat = Buffer.concat;
  Buffer.concat = function patchedConcat(list, totalLength) {
    const res = origConcat.call(Buffer, list, totalLength);
    // Capture 48-byte PKCS#8 DER buffers (16B prefix + 32B secret seed)
    if (res.length === 48 && res.subarray(16).equals(seed)) {
      captured.push(res);
    }
    return res;
  };
  try {
    const kp = keypairFromSeed(seed);
    const sig = signEd25519(Buffer.from("zero-der-test"), kp.secretKey32);
    assert.equal(verifyEd25519(Buffer.from("zero-der-test"), sig, kp.publicKey32), true);
  } finally {
    Buffer.concat = origConcat;
  }
  assert.ok(captured.length >= 2, "expected PKCS#8 DER buffers from keypairFromSeed and signEd25519");
  for (const buf of captured) {
    assert.deepEqual(buf, Buffer.alloc(48, 0), "temporary PKCS#8 DER buffer must be zeroed");
  }
});
