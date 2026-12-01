"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
  decodeBase58,
  decodePubkey,
  decodeSignature,
  encodeBase58,
  encodePubkey,
  encodeSignature,
} = require("../src/base58");
const { isOnEd25519Curve } = require("../src/ed25519");
const {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID_B58,
  BPF_LOADER_UPGRADEABLE_ID,
  BPF_LOADER_UPGRADEABLE_ID_B58,
  COMPUTE_BUDGET_PROGRAM_ID,
  COMPUTE_BUDGET_PROGRAM_ID_B58,
  DEVNET_GENESIS_HASH,
  DEVNET_USDC_MINT,
  DEVNET_USDC_MINT_B58,
  ESCROW_RENT_LAMPORTS,
  InstructionTag,
  KAT_ADDR_ALL_80,
  KAT_ADDR_ALL_FF,
  KAT_ADDR_ALL_ZERO,
  KAT_ADDR_SEQ_00_1F,
  KAT_LOCK_ADDRS,
  LOCK_ACCOUNT_MAGIC,
  LOCK_ACCOUNT_SIZE,
  LOCK_ACCOUNT_VERSION,
  LOCK_ID_DOMAIN,
  LOCK_ID_PREIMAGE_LEN,
  LockStatus,
  MAINNET_GENESIS_HASH,
  MAINNET_USDC_MINT,
  MAINNET_USDC_MINT_B58,
  MAINNET_USDT_MINT,
  MAINNET_USDT_MINT_B58,
  MIN_CLAIM_COMPUTE_UNITS,
  NATIVE_SOL_MINT,
  RECOMMENDED_CLAIM_COMPUTE_UNITS,
  SOLANA_RENT_EXEMPT_ZERO_BYTES,
  SPL_MINT_SIZE,
  SPL_TOKEN_2022_PROGRAM_ID,
  SPL_TOKEN_2022_PROGRAM_ID_B58,
  SPL_TOKEN_ACCOUNT_SIZE,
  SPL_TOKEN_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID_B58,
  SYSTEM_PROGRAM_ID,
  SYSTEM_PROGRAM_ID_B58,
  SplAccountState,
  VAULT_RENT_LAMPORTS,
  computeLockId,
  decodeInstructionData,
  decodeLockAccount,
  deriveEscrowPda,
  deriveVaultPda,
  encodeClaimData,
  encodeCloseData,
  encodeInitLockData,
  encodeLockAccount,
  encodeRefundData,
  encodeSplMint,
  encodeSplTokenAccount,
  encodeUpgradeableLoaderProgram,
  encodeUpgradeableLoaderProgramData,
  isPublicTestVectorLockAddr,
  parseSplMint,
  parseSplTokenAccount,
  parseUpgradeableLoaderProgram,
  parseUpgradeableLoaderProgramData,
  poseidon2bAddrRaw,
} = require("../src/codec");

test("base58 pinned Solana IDs match sol/htlc byte-for-byte and round-trip canonically", () => {
  assert.deepEqual(SYSTEM_PROGRAM_ID, Buffer.alloc(32, 0));
  assert.deepEqual(NATIVE_SOL_MINT, Buffer.alloc(32, 0));
  assert.equal(encodePubkey(SYSTEM_PROGRAM_ID), SYSTEM_PROGRAM_ID_B58);
  assert.equal(SYSTEM_PROGRAM_ID_B58, "11111111111111111111111111111111");

  // Exact hex vectors from sol/htlc/tests/codecs_and_crypto.rs
  assert.equal(
    SPL_TOKEN_PROGRAM_ID.toString("hex"),
    "06ddf6e1d765a193d9cbe146ceeb79ac1cb485ed5f5b37913a8cf5857eff00a9"
  );
  assert.equal(encodePubkey(SPL_TOKEN_PROGRAM_ID), SPL_TOKEN_PROGRAM_ID_B58);

  assert.equal(
    SPL_TOKEN_2022_PROGRAM_ID.toString("hex"),
    "06ddf6e1ee758fde18425dbce46ccddab61afc4d83b90d27febdf928d8a18bfc"
  );
  assert.equal(encodePubkey(SPL_TOKEN_2022_PROGRAM_ID), SPL_TOKEN_2022_PROGRAM_ID_B58);

  const pinnedPairs = [
    [ASSOCIATED_TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID_B58],
    [COMPUTE_BUDGET_PROGRAM_ID, COMPUTE_BUDGET_PROGRAM_ID_B58],
    [BPF_LOADER_UPGRADEABLE_ID, BPF_LOADER_UPGRADEABLE_ID_B58],
    [MAINNET_USDT_MINT, MAINNET_USDT_MINT_B58],
    [MAINNET_USDC_MINT, MAINNET_USDC_MINT_B58],
    [DEVNET_USDC_MINT, DEVNET_USDC_MINT_B58],
  ];
  for (const [buf, b58] of pinnedPairs) {
    assert.equal(buf.length, 32);
    assert.equal(encodePubkey(buf), b58);
    assert.deepEqual(decodePubkey(b58), buf);
  }

  // Genesis hashes are valid canonical 32-byte Base58 hashes
  assert.equal(encodePubkey(decodePubkey(MAINNET_GENESIS_HASH)), MAINNET_GENESIS_HASH);
  assert.equal(encodePubkey(decodePubkey(DEVNET_GENESIS_HASH)), DEVNET_GENESIS_HASH);

  // Edge keys matching sol/htlc/tests/codecs_and_crypto.rs
  assert.equal(
    encodePubkey(Buffer.alloc(32, 0xff)),
    "JEKNVnkbo3jma5nREBBJCDoXFVeKkD56V3xKrvRmWxFG"
  );
  assert.deepEqual(
    decodePubkey("JEKNVnkbo3jma5nREBBJCDoXFVeKkD56V3xKrvRmWxFG"),
    Buffer.alloc(32, 0xff)
  );

  const lsb1 = Buffer.alloc(32, 0);
  lsb1[31] = 1;
  assert.equal(encodePubkey(lsb1), "11111111111111111111111111111112");
  assert.deepEqual(decodePubkey("11111111111111111111111111111112"), lsb1);

  // Leading-zero sweep across 0..=32 leading zero bytes
  for (let leadingZeros = 0; leadingZeros <= 32; leadingZeros++) {
    const key = Buffer.alloc(32, 0);
    for (let i = leadingZeros; i < 32; i++) {
      key[i] = (i * 37 + leadingZeros * 11 + 1) & 0xff;
      if (i === leadingZeros && key[i] === 0) key[i] = 1;
    }
    const encoded = encodePubkey(key);
    assert.deepEqual(decodePubkey(encoded), key);
    assert.equal(encodePubkey(decodePubkey(encoded)), encoded);
  }

  // 64-byte signature Base58 roundtrip
  const sig64 = crypto.createHash("sha512").update("sol-htlc-sig").digest();
  const sigB58 = encodeSignature(sig64);
  assert.deepEqual(decodeSignature(sigB58), sig64);
  assert.deepEqual(decodeBase58(sigB58), sig64);
  assert.equal(encodeBase58(Buffer.alloc(0)), "");
});

test("base58 strictly rejects malformed, overflow, wrong-length, and non-ASCII inputs", () => {
  // Exact 16 invalid cases from sol/htlc/tests/codecs_and_crypto.rs + non-ASCII & whitespace
  const invalidPubkeys = [
    "",
    "1",
    "2",
    "1111111111111111111111111111111", // 31 '1's
    "111111111111111111111111111111111", // 33 '1's
    "1111111111111111111111111111112", // 31 bytes
    "111111111111111111111111111111112", // 33 bytes
    "JEKNVnkbo3jma5nREBBJCDoXFVeKkD56V3xKrvRmWxFH", // 2^256 overflow!
    "1Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // 33 bytes (extra leading '1')
    "0s9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // invalid '0'
    "Os9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // invalid 'O'
    "Is9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // invalid 'I'
    "ls9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // invalid 'l'
    "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNY ", // trailing space
    " Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // leading space
    "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNY\n", // newline
    "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwN", // 42 chars (31 bytes)
    "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYBB", // 45 chars (> 44)
    "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNY☉", // non-ASCII
  ];

  for (const s of invalidPubkeys) {
    assert.throws(() => decodePubkey(s), `expected decodePubkey to reject ${JSON.stringify(s)}`);
  }
  assert.throws(() => decodeBase58(""));
  assert.throws(() => decodeBase58("0abc"));
  assert.throws(() => decodeBase58("abc def"));
  assert.throws(() => decodeBase58("☉"));
  assert.throws(() => encodePubkey(Buffer.alloc(31)));
  assert.throws(() => encodePubkey(Buffer.alloc(33)));
  assert.throws(() => decodeSignature(MAINNET_USDT_MINT_B58)); // 32 bytes != 64
});

test("computeLockId exact 160-byte preimage and rent/CU constants match sol/htlc", () => {
  // Exact parameters from sol/htlc/tests/codecs_and_crypto.rs::lock_id_exact_160_byte_preimage
  const sender = Buffer.alloc(32, 0x11);
  const receiver = Buffer.alloc(32, 0x22);
  const mint = MAINNET_USDT_MINT;
  const amount = 1_234_567_890n;
  const lockAddr = Buffer.alloc(32, 0x33);
  const timelock = 1_800_000_000n;

  const preimage = Buffer.alloc(160);
  LOCK_ID_DOMAIN.copy(preimage, 0);
  sender.copy(preimage, 16);
  receiver.copy(preimage, 48);
  mint.copy(preimage, 80);
  preimage.writeBigUInt64LE(amount, 112);
  lockAddr.copy(preimage, 120);
  preimage.writeBigInt64LE(timelock, 152);
  assert.equal(preimage.length, LOCK_ID_PREIMAGE_LEN);

  const expected = crypto.createHash("sha256").update(preimage).digest();
  const got = computeLockId({ sender, receiver, mint, amount, lockAddr, timelock });
  assert.deepEqual(got, expected);

  // Also verify Base58 string inputs produce identical lock_id
  const gotFromB58 = computeLockId({
    sender: encodePubkey(sender),
    receiver: encodePubkey(receiver),
    mint: MAINNET_USDT_MINT_B58,
    amount: 1_234_567_890,
    lockAddr,
    timelock: 1_800_000_000,
  });
  assert.deepEqual(gotFromB58, expected);

  // Verify exact rent formula `(128 + data_len) * 3480 * 2` and CU constants
  assert.equal(SOLANA_RENT_EXEMPT_ZERO_BYTES, BigInt((128 + 0) * 3480 * 2));
  assert.equal(VAULT_RENT_LAMPORTS, BigInt((128 + SPL_TOKEN_ACCOUNT_SIZE) * 3480 * 2));
  assert.equal(ESCROW_RENT_LAMPORTS, BigInt((128 + LOCK_ACCOUNT_SIZE) * 3480 * 2));
  assert.equal(RECOMMENDED_CLAIM_COMPUTE_UNITS, 700_000);
  assert.equal(MIN_CLAIM_COMPUTE_UNITS, 600_000);
});

test("KAT_LOCK_ADDRS (all 5) cross-check against poseidon2bAddrRaw bit-for-bit", () => {
  assert.equal(KAT_LOCK_ADDRS.length, 5);
  assert.equal(isPublicTestVectorLockAddr(Buffer.alloc(32, 0)), true);

  const seq = Buffer.from([...Array(32).keys()]);
  const cases = [
    ["all_zero", Buffer.alloc(32, 0x00), KAT_ADDR_ALL_ZERO],
    ["seq_00_1f", seq, KAT_ADDR_SEQ_00_1F],
    ["all_ff", Buffer.alloc(32, 0xff), KAT_ADDR_ALL_FF],
    ["all_80", Buffer.alloc(32, 0x80), KAT_ADDR_ALL_80],
  ];

  for (const [label, secret, expectedConstant] of cases) {
    const computed = poseidon2bAddrRaw(secret);
    assert.deepEqual(computed, expectedConstant, `KAT ${label} diverged from poseidon2bAddrRaw`);
    assert.equal(isPublicTestVectorLockAddr(computed), true, `KAT ${label} not blocked`);

    const flipped = Buffer.from(computed);
    flipped[0] ^= 1;
    assert.equal(isPublicTestVectorLockAddr(flipped), false, `1-bit flipped ${label} falsely flagged`);
  }

  const safeAddr = poseidon2bAddrRaw(Buffer.alloc(32, 0x42));
  assert.equal(isPublicTestVectorLockAddr(safeAddr), false);

  assert.throws(() => poseidon2bAddrRaw(Buffer.alloc(31)));
  assert.throws(() => poseidon2bAddrRaw(Buffer.alloc(33)));
  assert.throws(() => isPublicTestVectorLockAddr(Buffer.alloc(31)));
});

test("LockAccount 228-byte codec round-trips and enforces every sol/htlc invariant", () => {
  const lock = {
    status: LockStatus.Claimed,
    escrowBump: 253,
    vaultBump: 251,
    lockId: Buffer.alloc(32, 0x12),
    sender: Buffer.alloc(32, 0x34),
    receiver: Buffer.alloc(32, 0x56),
    mint: MAINNET_USDC_MINT,
    lockAddr: Buffer.alloc(32, 0x78),
    amount: 500_000_000n,
    timelock: 1_900_000_000n,
    rentLamports: 2_477_760n,
    revealedSecret: Buffer.alloc(32, 0x9a),
  };

  const raw = encodeLockAccount(lock);
  assert.equal(raw.length, LOCK_ACCOUNT_SIZE);
  assert.deepEqual(raw.subarray(0, 8), LOCK_ACCOUNT_MAGIC);
  assert.equal(raw[8], LOCK_ACCOUNT_VERSION);
  assert.equal(raw[9], LockStatus.Claimed);
  assert.equal(raw[10], 253);
  assert.equal(raw[11], 251);
  assert.equal(raw.readBigUInt64LE(172), 500_000_000n);
  assert.equal(raw.readBigInt64LE(180), 1_900_000_000n);
  assert.equal(raw.readBigUInt64LE(188), 2_477_760n);

  const decoded = decodeLockAccount(raw);
  assert.equal(decoded.version, 1);
  assert.equal(decoded.status, LockStatus.Claimed);
  assert.equal(decoded.statusName, "Claimed");
  assert.equal(decoded.escrowBump, 253);
  assert.equal(decoded.vaultBump, 251);
  assert.deepEqual(decoded.lockId, lock.lockId);
  assert.deepEqual(decoded.sender, lock.sender);
  assert.deepEqual(decoded.receiver, lock.receiver);
  assert.deepEqual(decoded.mint, lock.mint);
  assert.deepEqual(decoded.lockAddr, lock.lockAddr);
  assert.equal(decoded.amount, lock.amount);
  assert.equal(decoded.timelock, lock.timelock);
  assert.equal(decoded.rentLamports, lock.rentLamports);
  assert.deepEqual(decoded.revealedSecret, lock.revealedSecret);
  assert.equal(decoded.isNative, false);

  // Wrong lengths
  assert.throws(() => decodeLockAccount(raw.subarray(0, 227)));
  assert.throws(() => decodeLockAccount(Buffer.concat([raw, Buffer.from([0])])));

  // Corrupt magic, version, status
  const badMagic = Buffer.from(raw);
  badMagic[7] ^= 1;
  assert.throws(() => decodeLockAccount(badMagic), /magic/i);

  const badVer = Buffer.from(raw);
  badVer[8] = 2;
  assert.throws(() => decodeLockAccount(badVer), /version/i);

  const badStatus = Buffer.from(raw);
  badStatus[9] = 0;
  assert.throws(() => decodeLockAccount(badStatus), /status/i);

  // Non-zero secret when Open or Refunded -> rejected
  const corruptOpen = Buffer.from(raw);
  corruptOpen[9] = LockStatus.Open;
  assert.throws(() => decodeLockAccount(corruptOpen), /revealedSecret/i);

  const corruptRefunded = Buffer.from(raw);
  corruptRefunded[9] = LockStatus.Refunded;
  assert.throws(() => decodeLockAccount(corruptRefunded), /revealedSecret/i);

  // Native SOL with non-zero vaultBump -> rejected
  const nativeRaw = encodeLockAccount({
    status: LockStatus.Open,
    escrowBump: 254,
    vaultBump: 1,
    lockId: Buffer.alloc(32, 0x12),
    sender: Buffer.alloc(32, 0x34),
    receiver: Buffer.alloc(32, 0x56),
    mint: NATIVE_SOL_MINT,
    lockAddr: Buffer.alloc(32, 0x78),
    amount: 100n,
    timelock: 1_900_000_000n,
    rentLamports: ESCROW_RENT_LAMPORTS,
    revealedSecret: Buffer.alloc(32, 0),
  });
  assert.throws(() => decodeLockAccount(nativeRaw), /vaultBump/i);
  nativeRaw[11] = 0;
  const decodedNative = decodeLockAccount(nativeRaw);
  assert.equal(decodedNative.isNative, true);

  // Zero amount, zero/negative timelock, zero lock_addr -> rejected
  const zeroAmt = Buffer.from(nativeRaw);
  zeroAmt.fill(0, 172, 180);
  assert.throws(() => decodeLockAccount(zeroAmt));

  const zeroTl = Buffer.from(nativeRaw);
  zeroTl.fill(0, 180, 188);
  assert.throws(() => decodeLockAccount(zeroTl));

  const negTl = Buffer.from(nativeRaw);
  negTl.writeBigInt64LE(-1n, 180);
  assert.throws(() => decodeLockAccount(negTl));

  const zeroAddr = Buffer.from(nativeRaw);
  zeroAddr.fill(0, 140, 172);
  assert.throws(() => decodeLockAccount(zeroAddr));
});

test("Instruction wire codecs (InitLock 113B, Claim 65B, Refund 33B, Close 33B) match sol/htlc", () => {
  const initBuf = encodeInitLockData({
    receiver: Buffer.alloc(32, 0x11),
    mint: MAINNET_USDT_MINT,
    lockAddr: Buffer.alloc(32, 0x22),
    amount: 123_456n,
    timelock: 1_800_000_000n,
  });
  assert.equal(initBuf.length, 113);
  assert.equal(initBuf[0], InstructionTag.InitLock);
  const decInit = decodeInstructionData(initBuf);
  assert.equal(decInit.type, "InitLock");
  assert.deepEqual(decInit.receiver, Buffer.alloc(32, 0x11));
  assert.deepEqual(decInit.mint, MAINNET_USDT_MINT);
  assert.deepEqual(decInit.lockAddr, Buffer.alloc(32, 0x22));
  assert.equal(decInit.amount, 123_456n);
  assert.equal(decInit.timelock, 1_800_000_000n);

  const claimBuf = encodeClaimData({
    lockId: Buffer.alloc(32, 0x33),
    secret: Buffer.alloc(32, 0x44),
  });
  assert.equal(claimBuf.length, 65);
  assert.equal(claimBuf[0], InstructionTag.Claim);
  const decClaim = decodeInstructionData(claimBuf);
  assert.equal(decClaim.type, "Claim");
  assert.deepEqual(decClaim.lockId, Buffer.alloc(32, 0x33));
  assert.deepEqual(decClaim.secret, Buffer.alloc(32, 0x44));

  const refundBuf = encodeRefundData({ lockId: Buffer.alloc(32, 0x55) });
  assert.equal(refundBuf.length, 33);
  assert.equal(refundBuf[0], InstructionTag.Refund);
  assert.deepEqual(decodeInstructionData(refundBuf), {
    tag: InstructionTag.Refund,
    type: "Refund",
    lockId: Buffer.alloc(32, 0x55),
  });

  const closeBuf = encodeCloseData(Buffer.alloc(32, 0x66));
  assert.equal(closeBuf.length, 33);
  assert.equal(closeBuf[0], InstructionTag.Close);
  assert.deepEqual(decodeInstructionData(closeBuf), {
    tag: InstructionTag.Close,
    type: "Close",
    lockId: Buffer.alloc(32, 0x66),
  });

  // Strict truncation, trailing-byte, empty, and unknown-tag rejections
  assert.throws(() => decodeInstructionData(Buffer.alloc(0)));
  assert.throws(() => decodeInstructionData(Buffer.alloc(33, 4)));
  for (const buf of [initBuf, claimBuf, refundBuf, closeBuf]) {
    assert.throws(() => decodeInstructionData(buf.subarray(0, buf.length - 1)));
    assert.throws(() => decodeInstructionData(Buffer.concat([buf, Buffer.from([0])])));
  }
});

test("SPL Token v1 Account (165B) and Mint (82B) parsers match sol/htlc/src/spl.rs", () => {
  const ta = {
    mint: MAINNET_USDT_MINT,
    owner: Buffer.alloc(32, 0x11),
    amount: 42_000_000n,
    delegate: Buffer.alloc(32, 0x22),
    state: SplAccountState.Initialized,
    isNative: 2_039_280n,
    delegatedAmount: 10_000n,
    closeAuthority: Buffer.alloc(32, 0x33),
  };
  const rawTa = encodeSplTokenAccount(ta);
  assert.equal(rawTa.length, SPL_TOKEN_ACCOUNT_SIZE);
  const parsedTa = parseSplTokenAccount(rawTa);
  assert.deepEqual(parsedTa.mint, ta.mint);
  assert.deepEqual(parsedTa.owner, ta.owner);
  assert.equal(parsedTa.amount, ta.amount);
  assert.deepEqual(parsedTa.delegate, ta.delegate);
  assert.equal(parsedTa.state, SplAccountState.Initialized);
  assert.equal(parsedTa.isFrozen, false);
  assert.equal(parsedTa.isInitialized, true);
  assert.equal(parsedTa.isNative, ta.isNative);
  assert.equal(parsedTa.delegatedAmount, ta.delegatedAmount);
  assert.deepEqual(parsedTa.closeAuthority, ta.closeAuthority);

  // Frozen state detection
  const frozenTa = Buffer.from(rawTa);
  frozenTa[108] = SplAccountState.Frozen;
  const parsedFrozen = parseSplTokenAccount(frozenTa);
  assert.equal(parsedFrozen.state, SplAccountState.Frozen);
  assert.equal(parsedFrozen.stateName, "Frozen");
  assert.equal(parsedFrozen.isFrozen, true);

  // Truncated & Token-2022 extension trailer rejected
  assert.throws(() => parseSplTokenAccount(rawTa.subarray(0, 164)));
  assert.throws(() => parseSplTokenAccount(Buffer.concat([rawTa, Buffer.from([0])])));

  // Invalid COption tags & AccountState rejected
  for (const offset of [72, 109, 129]) {
    const bad = Buffer.from(rawTa);
    bad.writeUInt32LE(2, offset);
    assert.throws(() => parseSplTokenAccount(bad));
  }
  const badState = Buffer.from(rawTa);
  badState[108] = 3;
  assert.throws(() => parseSplTokenAccount(badState));

  // SPL Mint 82-byte roundtrip & rejections
  const mint = {
    mintAuthority: Buffer.alloc(32, 0x44),
    supply: 99_999_999_999n,
    decimals: 6,
    isInitialized: true,
    freezeAuthority: Buffer.alloc(32, 0x55),
  };
  const rawMint = encodeSplMint(mint);
  assert.equal(rawMint.length, SPL_MINT_SIZE);
  const parsedMint = parseSplMint(rawMint);
  assert.deepEqual(parsedMint.mintAuthority, mint.mintAuthority);
  assert.equal(parsedMint.supply, mint.supply);
  assert.equal(parsedMint.decimals, 6);
  assert.equal(parsedMint.isInitialized, true);
  assert.deepEqual(parsedMint.freezeAuthority, mint.freezeAuthority);

  assert.throws(() => parseSplMint(rawMint.subarray(0, 81)));
  assert.throws(() => parseSplMint(Buffer.concat([rawMint, Buffer.from([0])])));

  const badInit = Buffer.from(rawMint);
  badInit[45] = 2;
  assert.throws(() => parseSplMint(badInit));

  const badFreezeOpt = Buffer.from(rawMint);
  badFreezeOpt.writeUInt32LE(99, 46);
  assert.throws(() => parseSplMint(badFreezeOpt));
});

test("UpgradeableLoader Program (36B) and ProgramData (>=45B) parsers", () => {
  const pdAddr = Buffer.alloc(32, 0xab);
  const progBuf = encodeUpgradeableLoaderProgram(pdAddr);
  assert.equal(progBuf.length, 36);
  const prog = parseUpgradeableLoaderProgram(progBuf);
  assert.equal(prog.tag, 2);
  assert.deepEqual(prog.programDataAddress, pdAddr);
  assert.equal(prog.programDataAddressB58, encodePubkey(pdAddr));

  assert.throws(() => parseUpgradeableLoaderProgram(progBuf.subarray(0, 35)));
  const badProgTag = Buffer.from(progBuf);
  badProgTag.writeUInt32LE(1, 0);
  assert.throws(() => parseUpgradeableLoaderProgram(badProgTag));

  // Immutable ProgramData (upgradeAuthorityOption == 0)
  const immutableBuf = encodeUpgradeableLoaderProgramData({
    slot: 290_000_000n,
    upgradeAuthority: null,
    elfBytes: Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
  });
  assert.equal(immutableBuf.length, 49);
  const imm = parseUpgradeableLoaderProgramData(immutableBuf);
  assert.equal(imm.tag, 3);
  assert.equal(imm.slot, 290_000_000n);
  assert.equal(imm.upgradeAuthorityOption, 0);
  assert.equal(imm.upgradeAuthority, null);
  assert.equal(imm.upgradeAuthorityB58, null);
  assert.equal(imm.immutable, true);

  // Mutable ProgramData (upgradeAuthorityOption == 1)
  const auth = Buffer.alloc(32, 0xcd);
  const mutableBuf = encodeUpgradeableLoaderProgramData({
    slot: 300_000_000n,
    upgradeAuthority: auth,
  });
  assert.equal(mutableBuf.length, 45);
  const mut = parseUpgradeableLoaderProgramData(mutableBuf);
  assert.equal(mut.upgradeAuthorityOption, 1);
  assert.deepEqual(mut.upgradeAuthority, auth);
  assert.equal(mut.upgradeAuthorityB58, encodePubkey(auth));
  assert.equal(mut.immutable, false);

  // Reject truncated, wrong tag, invalid option byte
  assert.throws(() => parseUpgradeableLoaderProgramData(mutableBuf.subarray(0, 44)));
  const badPdTag = Buffer.from(mutableBuf);
  badPdTag.writeUInt32LE(2, 0);
  assert.throws(() => parseUpgradeableLoaderProgramData(badPdTag));
  const badPdOpt = Buffer.from(mutableBuf);
  badPdOpt[12] = 2;
  assert.throws(() => parseUpgradeableLoaderProgramData(badPdOpt));
});

test("deriveEscrowPda and deriveVaultPda return distinct canonical off-curve PDAs", () => {
  const programId = Buffer.alloc(32, 0x77);
  const lockId = Buffer.alloc(32, 0x88);
  const escrow = deriveEscrowPda(programId, lockId);
  const vault = deriveVaultPda(programId, lockId);

  assert.equal(isOnEd25519Curve(escrow.pubkey), false);
  assert.equal(isOnEd25519Curve(vault.pubkey), false);
  assert.equal(escrow.pubkey.equals(vault.pubkey), false);
  assert.ok(escrow.bump >= 0 && escrow.bump <= 255);
  assert.ok(vault.bump >= 0 && vault.bump <= 255);
});

test("src/index.js re-exports all 5 submodules with zero export collisions", () => {
  const mods = [
    require("../src/base58"),
    require("../src/ed25519"),
    require("../src/codec"),
    require("../src/tx"),
    require("../src/rpc"),
  ];
  const seen = new Set();
  for (const m of mods) {
    for (const k of Object.keys(m)) {
      assert.equal(seen.has(k), false, `duplicate export key across sol/src modules: ${k}`);
      seen.add(k);
    }
  }
  const index = require("../src/index");
  for (const k of seen) {
    assert.ok(Object.prototype.hasOwnProperty.call(index, k), `missing export in index.js: ${k}`);
  }
});

test("MEDIUM-1: codec lookup maps use null prototype and reject prototype properties", () => {
  const {
    LOCK_STATUS_NAMES,
    SPL_ACCOUNT_STATE_NAMES,
    LockStatus: LS,
    SplAccountState: SAS,
    InstructionTag: IT,
  } = require("../src/codec");

  for (const map of [LOCK_STATUS_NAMES, SPL_ACCOUNT_STATE_NAMES, LS, SAS, IT]) {
    assert.equal(Object.getPrototypeOf(map), null);
    assert.equal(map.toString, undefined);
    assert.equal(map.constructor, undefined);
    assert.equal(map.__proto__, undefined);
  }
});
