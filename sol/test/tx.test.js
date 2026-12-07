"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const { encodeBase58 } = require("../src/base58");
const {
  findAssociatedTokenAddressSync,
  keypairFromSeed,
  verifyEd25519,
} = require("../src/ed25519");
const {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  COMPUTE_BUDGET_PROGRAM_ID,
  MAINNET_USDC_MINT,
  MAINNET_USDT_MINT,
  NATIVE_SOL_MINT,
  RECOMMENDED_CLAIM_COMPUTE_UNITS,
  SPL_TOKEN_2022_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  decodeInstructionData,
  poseidon2bAddrRaw,
} = require("../src/codec");
const {
  buildClaimIx,
  buildCloseIx,
  buildCreateAtaIdempotentIx,
  buildInitLockIx,
  buildRefundIx,
  buildSetComputeUnitLimitIx,
  buildSetComputeUnitPriceIx,
  buildSplCloseAccountIx,
  buildSplTransferCheckedIx,
  buildSystemTransferIx,
  buildDummySignedTransaction,
  buildTransaction,
  decodeShortVec,
  decodeTransaction,
  encodeShortVec,
  signTransaction,
  SOLANA_MAX_TX_BYTES,
} = require("../src/tx");

test("compact-u16 (short_vec) boundary encodings and non-canonical rejections", () => {
  const vectors = [
    [0, [0x00]],
    [1, [0x01]],
    [127, [0x7f]],
    [128, [0x80, 0x01]],
    [16383, [0xff, 0x7f]],
    [16384, [0x80, 0x80, 0x01]],
    [65535, [0xff, 0xff, 0x03]],
  ];

  for (const [val, expectedBytes] of vectors) {
    const enc = encodeShortVec(val);
    assert.deepEqual(Array.from(enc), expectedBytes, `encodeShortVec(${val})`);
    const dec = decodeShortVec(enc, 0);
    assert.equal(dec.value, val);
    assert.equal(dec.bytesRead, expectedBytes.length);
    assert.equal(dec.nextOffset, expectedBytes.length);
  }

  // Offset decoding inside a larger buffer
  const padded = Buffer.concat([Buffer.from([0xaa, 0xbb]), encodeShortVec(16384), Buffer.from([0xcc])]);
  const decMid = decodeShortVec(padded, 2);
  assert.equal(decMid.value, 16384);
  assert.equal(decMid.bytesRead, 3);
  assert.equal(decMid.nextOffset, 5);

  // Reject invalid encode inputs
  for (const bad of [-1, 65536, 1.5, NaN, "1"]) {
    assert.throws(() => encodeShortVec(bad));
  }

  // Reject non-canonical, overflow, and truncated short_vec encodings
  const invalidEncoded = [
    Buffer.from([0x80, 0x00]), // non-canonical 0 (2 bytes)
    Buffer.from([0xff, 0x00]), // non-canonical 127 (2 bytes)
    Buffer.from([0x80, 0x80, 0x00]), // non-canonical 0 (3 bytes)
    Buffer.from([0xff, 0xff, 0x04]), // overflow > 65535
    Buffer.from([0x80, 0x80, 0x80]), // 3rd byte continuation bit set
    Buffer.from([0x80]), // truncated 2-byte
    Buffer.from([0x80, 0x80]), // truncated 3-byte
  ];
  for (const buf of invalidEncoded) {
    assert.throws(() => decodeShortVec(buf, 0), `expected reject for ${buf.toString("hex")}`);
  }
  assert.throws(() => decodeShortVec(Buffer.alloc(0), 0));
});

test("buildTransaction enforces feePayer at index 0, privilege merging, deduplication, and 4-bucket sorting", () => {
  const feePayer = keypairFromSeed(Buffer.alloc(32, 0x01)).publicKey32;
  const roSigner = keypairFromSeed(Buffer.alloc(32, 0x02)).publicKey32;
  const escalatedSigner = keypairFromSeed(Buffer.alloc(32, 0x03)).publicKey32;
  const writableNs = Buffer.alloc(32, 0x04);
  const readonlyNs = Buffer.alloc(32, 0x05);
  const progA = Buffer.alloc(32, 0x06);
  const progB = Buffer.alloc(32, 0x07);
  const blockhash = crypto.createHash("sha256").update("bh-sort-test").digest();

  const built = buildTransaction({
    feePayer,
    recentBlockhash: blockhash,
    instructions: [
      {
        programId: progA,
        keys: [
          // Reference feePayer as readonly non-signer -> MUST still remain index 0 (S, W)
          { pubkey: feePayer, isSigner: false, isWritable: false },
          // escalatedSigner starts readonly non-signer...
          { pubkey: escalatedSigner, isSigner: false, isWritable: false },
          { pubkey: readonlyNs, isSigner: false, isWritable: false },
        ],
        data: Buffer.from([1, 2]),
      },
      {
        programId: progB,
        keys: [
          // ...then becomes writable...
          { pubkey: escalatedSigner, isSigner: false, isWritable: true },
          // ...and roSigner stays readonly signer
          { pubkey: roSigner, isSigner: true, isWritable: false },
          { pubkey: writableNs, isSigner: false, isWritable: true },
        ],
        data: Buffer.from([3]),
      },
      {
        programId: progA,
        keys: [
          // ...and finally becomes signer -> merged privilege MUST be (S, W)!
          { pubkey: escalatedSigner, isSigner: true, isWritable: false },
        ],
        data: Buffer.from([4]),
      },
    ],
  });

  // Expected buckets:
  // Writable signers (2): [feePayer, escalatedSigner]
  // Readonly signers (1): [roSigner]
  // Writable non-signers (1): [writableNs]
  // Readonly non-signers (3): [readonlyNs, progA, progB]
  assert.equal(built.header.numRequiredSignatures, 3);
  assert.equal(built.header.numReadonlySignedAccounts, 1);
  assert.equal(built.header.numReadonlyUnsignedAccounts, 3);
  assert.equal(built.accountKeys.length, 7);

  assert.deepEqual(built.accountKeys[0], feePayer);
  assert.deepEqual(built.accountKeys[1], escalatedSigner);
  assert.deepEqual(built.accountKeys[2], roSigner);
  assert.deepEqual(built.accountKeys[3], writableNs);
  assert.deepEqual(built.accountKeys[4], readonlyNs);
  assert.deepEqual(built.accountKeys[5], progA);
  assert.deepEqual(built.accountKeys[6], progB);
});

test("multi-instruction SPL Claim (SetComputeUnitLimit + SetComputeUnitPrice + Claim) signs, verifies, and round-trips", () => {
  const relayerKp = keypairFromSeed(Buffer.alloc(32, 0xaa));
  const senderKp = keypairFromSeed(Buffer.alloc(32, 0xbb));
  const receiverKp = keypairFromSeed(Buffer.alloc(32, 0xcc));
  const programId = Buffer.alloc(32, 0xdd);
  const secret = Buffer.alloc(32, 0x42);
  const lockAddr = poseidon2bAddrRaw(secret);
  const blockhash = crypto.createHash("sha256").update("recent-bh-1").digest();

  const senderTa = findAssociatedTokenAddressSync(senderKp.publicKey32, MAINNET_USDT_MINT).pubkey;
  const receiverTa = findAssociatedTokenAddressSync(
    receiverKp.publicKey32,
    MAINNET_USDT_MINT
  ).pubkey;

  const initIx = buildInitLockIx({
    programId,
    sender: senderKp.publicKey32,
    receiver: receiverKp.publicKey32,
    mint: MAINNET_USDT_MINT,
    amount: 25_000_000n,
    lockAddr,
    timelock: 1_900_000_000n,
    senderTokenAccount: senderTa,
  });

  // Relayed SPL Claim: relayer pays fees, receiver is readonly signer by default!
  const cuLimitIx = buildSetComputeUnitLimitIx(RECOMMENDED_CLAIM_COMPUTE_UNITS);
  const cuPriceIx = buildSetComputeUnitPriceIx(25_000n);
  const claimIx = buildClaimIx({
    programId,
    lockId: initIx.lockId,
    secret,
    receiver: receiverKp.publicKey32,
    mint: MAINNET_USDT_MINT,
    receiverTokenAccount: receiverTa,
  });

  assert.equal(claimIx.keys.length, 5);
  assert.equal(claimIx.keys[0].isSigner, true);
  assert.equal(claimIx.keys[0].isWritable, false); // readonly receiver by default!

  const signed = signTransaction({
    feePayer: relayerKp.publicKey32,
    recentBlockhash: blockhash,
    instructions: [cuLimitIx, cuPriceIx, claimIx],
    signers: [relayerKp, receiverKp],
  });

  // Header: 2 signers (relayer W, receiver RO)
  assert.equal(signed.header.numRequiredSignatures, 2);
  assert.equal(signed.header.numReadonlySignedAccounts, 1);
  assert.equal(signed.signatures.length, 2);
  assert.equal(signed.signature, encodeBase58(signed.signatures[0]));
  assert.deepEqual(Buffer.from(signed.base64, "base64"), signed.txBytes);

  // Independent Ed25519 signature check against serialized messageBytes
  assert.equal(
    verifyEd25519(signed.messageBytes, signed.signatures[0], relayerKp.publicKey32),
    true
  );
  assert.equal(
    verifyEd25519(signed.messageBytes, signed.signatures[1], receiverKp.publicKey32),
    true
  );

  // Exact wire round-trip decode
  const decoded = decodeTransaction(signed.txBytes);
  assert.equal(decoded.signaturesValid, true);
  assert.equal(decoded.signature, signed.signature);
  assert.deepEqual(decoded.feePayer, relayerKp.publicKey32);
  assert.deepEqual(decoded.recentBlockhash, blockhash);
  assert.deepEqual(decoded.messageBytes, signed.messageBytes);
  assert.equal(decoded.instructions.length, 3);

  // Verify ix[0]: SetComputeUnitLimit(700_000)
  assert.deepEqual(decoded.instructions[0].programId, COMPUTE_BUDGET_PROGRAM_ID);
  assert.equal(decoded.instructions[0].keys.length, 0);
  assert.equal(decoded.instructions[0].data[0], 2);
  assert.equal(decoded.instructions[0].data.readUInt32LE(1), RECOMMENDED_CLAIM_COMPUTE_UNITS);

  // Verify ix[1]: SetComputeUnitPrice(25_000n)
  assert.deepEqual(decoded.instructions[1].programId, COMPUTE_BUDGET_PROGRAM_ID);
  assert.equal(decoded.instructions[1].data[0], 3);
  assert.equal(decoded.instructions[1].data.readBigUInt64LE(1), 25_000n);

  // Verify ix[2]: SPL Claim with readonly receiver signer
  assert.deepEqual(decoded.instructions[2].programId, programId);
  assert.equal(decoded.instructions[2].keys.length, 5);
  assert.deepEqual(decoded.instructions[2].keys[0], {
    pubkey: receiverKp.publicKey32,
    isSigner: true,
    isWritable: false,
  });
  assert.deepEqual(decoded.instructions[2].keys[1], {
    pubkey: initIx.escrowPda,
    isSigner: false,
    isWritable: true,
  });
  assert.deepEqual(decoded.instructions[2].keys[2], {
    pubkey: initIx.vaultPda,
    isSigner: false,
    isWritable: true,
  });
  assert.deepEqual(decoded.instructions[2].keys[3], {
    pubkey: receiverTa,
    isSigner: false,
    isWritable: true,
  });
  assert.deepEqual(decoded.instructions[2].keys[4], {
    pubkey: SPL_TOKEN_PROGRAM_ID,
    isSigner: false,
    isWritable: false,
  });
  const decClaim = decodeInstructionData(decoded.instructions[2].data);
  assert.equal(decClaim.type, "Claim");
  assert.deepEqual(decClaim.lockId, initIx.lockId);
  assert.deepEqual(decClaim.secret, secret);

  // Tampering a single bit invalidates signaturesValid
  const tampered = Buffer.from(signed.txBytes);
  tampered[tampered.length - 1] ^= 1;
  assert.equal(decodeTransaction(tampered).signaturesValid, false);

  // Reject missing signer, extra/unexpected signer, mismatched signer keypair, trailing bytes, and versioned prefix
  assert.throws(
    () =>
      signTransaction({
        feePayer: relayerKp.publicKey32,
        recentBlockhash: blockhash,
        instructions: [claimIx],
        signers: [relayerKp], // missing receiverKp!
      }),
    /Missing required signer/
  );
  assert.throws(
    () =>
      signTransaction({
        feePayer: relayerKp.publicKey32,
        recentBlockhash: blockhash,
        instructions: [cuLimitIx],
        signers: [relayerKp, senderKp], // senderKp not required!
      }),
    /Unexpected signer/
  );
  assert.throws(
    () =>
      signTransaction({
        feePayer: relayerKp.publicKey32,
        recentBlockhash: blockhash,
        instructions: [cuLimitIx],
        signers: [{ secretKey32: relayerKp.secretKey32, publicKey32: receiverKp.publicKey32 }],
      }),
    /does not match/
  );
  assert.throws(
    () => decodeTransaction(Buffer.concat([signed.txBytes, Buffer.from([0])])),
    /Trailing bytes/
  );
  const versioned = Buffer.from(signed.txBytes);
  versioned[1 + 2 * 64] |= 0x80; // set versioned message bit on header[0]
  assert.throws(() => decodeTransaction(versioned), /Versioned/i);
});

test("all HTLC & ATA instruction builders match sol/htlc/src/processor.rs account layouts exactly", () => {
  const programId = Buffer.alloc(32, 0x99);
  const sender = keypairFromSeed(Buffer.alloc(32, 0x10)).publicKey32;
  const receiver = keypairFromSeed(Buffer.alloc(32, 0x20)).publicKey32;
  const lockAddr = poseidon2bAddrRaw(Buffer.alloc(32, 0x42));
  const secret = Buffer.alloc(32, 0x42);
  const senderTa = findAssociatedTokenAddressSync(sender, MAINNET_USDC_MINT).pubkey;
  const receiverTa = findAssociatedTokenAddressSync(receiver, MAINNET_USDC_MINT).pubkey;

  // Native SOL: InitLock (3), Claim (2, receiver W), Refund (2), Close (2)
  const natInit = buildInitLockIx({
    programId,
    sender,
    receiver,
    mint: NATIVE_SOL_MINT,
    amount: 1_000_000n,
    lockAddr,
    timelock: 1_900_000_000n,
  });
  assert.equal(natInit.keys.length, 3);
  assert.deepEqual(natInit.keys, [
    { pubkey: sender, isSigner: true, isWritable: true },
    { pubkey: natInit.escrowPda, isSigner: false, isWritable: true },
    { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
  ]);
  assert.equal(natInit.data.length, 113);
  assert.equal(natInit.vaultPda, null);

  const natClaim = buildClaimIx({
    programId,
    lockId: natInit.lockId,
    secret,
    receiver,
    mint: NATIVE_SOL_MINT,
  });
  assert.equal(natClaim.keys.length, 2);
  assert.deepEqual(natClaim.keys, [
    { pubkey: receiver, isSigner: true, isWritable: true },
    { pubkey: natInit.escrowPda, isSigner: false, isWritable: true },
  ]);
  assert.equal(natClaim.data.length, 65);
  assert.throws(() =>
    buildClaimIx({
      programId,
      lockId: natInit.lockId,
      secret,
      receiver,
      mint: NATIVE_SOL_MINT,
      receiverWritable: false,
    })
  );

  const natRefund = buildRefundIx({
    programId,
    lockId: natInit.lockId,
    sender,
    mint: NATIVE_SOL_MINT,
  });
  assert.equal(natRefund.keys.length, 2);
  assert.deepEqual(natRefund.keys, [
    { pubkey: sender, isSigner: true, isWritable: true },
    { pubkey: natInit.escrowPda, isSigner: false, isWritable: true },
  ]);
  assert.equal(natRefund.data.length, 33);

  const closeIx = buildCloseIx({ programId, lockId: natInit.lockId, sender });
  assert.equal(closeIx.keys.length, 2);
  assert.deepEqual(closeIx.keys, [
    { pubkey: sender, isSigner: true, isWritable: true },
    { pubkey: natInit.escrowPda, isSigner: false, isWritable: true },
  ]);
  assert.equal(closeIx.data.length, 33);

  // SPL Token v1: InitLock (7), Claim (5), Refund (5), Close (2)
  const splInit = buildInitLockIx({
    programId,
    sender,
    receiver,
    mint: MAINNET_USDC_MINT,
    amount: 50_000_000n,
    lockAddr,
    timelock: 1_900_000_000n,
    senderTokenAccount: senderTa,
  });
  assert.equal(splInit.keys.length, 7);
  assert.deepEqual(splInit.keys, [
    { pubkey: sender, isSigner: true, isWritable: true },
    { pubkey: splInit.escrowPda, isSigner: false, isWritable: true },
    { pubkey: splInit.vaultPda, isSigner: false, isWritable: true },
    { pubkey: senderTa, isSigner: false, isWritable: true },
    { pubkey: MAINNET_USDC_MINT, isSigner: false, isWritable: false },
    { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
  ]);

  const splClaimWritable = buildClaimIx({
    programId,
    lockId: splInit.lockId,
    secret,
    receiver,
    mint: MAINNET_USDC_MINT,
    receiverTokenAccount: receiverTa,
    receiverWritable: true,
  });
  assert.equal(splClaimWritable.keys.length, 5);
  assert.equal(splClaimWritable.keys[0].isWritable, true);

  const splRefund = buildRefundIx({
    programId,
    lockId: splInit.lockId,
    sender,
    mint: MAINNET_USDC_MINT,
    senderTokenAccount: senderTa,
  });
  assert.equal(splRefund.keys.length, 5);
  assert.deepEqual(splRefund.keys, [
    { pubkey: sender, isSigner: true, isWritable: true },
    { pubkey: splInit.escrowPda, isSigner: false, isWritable: true },
    { pubkey: splInit.vaultPda, isSigner: false, isWritable: true },
    { pubkey: senderTa, isSigner: false, isWritable: true },
    { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
  ]);

  // CreateIdempotent ATA: 6 accounts, tag 1, rejects Token-2022 and NATIVE_SOL_MINT
  const ataIx = buildCreateAtaIdempotentIx({
    payer: sender,
    owner: receiver,
    mint: MAINNET_USDC_MINT,
  });
  assert.deepEqual(ataIx.programId, ASSOCIATED_TOKEN_PROGRAM_ID);
  assert.deepEqual(ataIx.data, Buffer.from([1]));
  assert.equal(ataIx.keys.length, 6);
  assert.deepEqual(ataIx.keys, [
    { pubkey: sender, isSigner: true, isWritable: true },
    { pubkey: receiverTa, isSigner: false, isWritable: true },
    { pubkey: receiver, isSigner: false, isWritable: false },
    { pubkey: MAINNET_USDC_MINT, isSigner: false, isWritable: false },
    { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
  ]);

  assert.throws(() =>
    buildCreateAtaIdempotentIx({
      payer: sender,
      owner: receiver,
      mint: MAINNET_USDC_MINT,
      tokenProgramId: SPL_TOKEN_2022_PROGRAM_ID,
    })
  );
  assert.throws(() =>
    buildCreateAtaIdempotentIx({ payer: sender, owner: receiver, mint: NATIVE_SOL_MINT })
  );
  assert.throws(() => buildSetComputeUnitLimitIx(0));
  assert.throws(() => buildSetComputeUnitLimitIx(1_400_001));
});

test("MEDIUM-6 & INFO-3: legacy transaction sanitization parity and 1232-byte limit in signTransaction", () => {
  const feePayerKp = keypairFromSeed(Buffer.alloc(32, 0x51));
  const progA = Buffer.alloc(32, 0x52);
  const acctB = Buffer.alloc(32, 0x53);
  const blockhash = crypto.createHash("sha256").update("tx-sanitize-bh").digest();

  // 1. buildTransaction rejects programId === feePayer
  assert.throws(
    () =>
      buildTransaction({
        feePayer: feePayerKp.publicKey32,
        recentBlockhash: blockhash,
        instructions: [
          { programId: feePayerKp.publicKey32, keys: [], data: Buffer.from([1]) },
        ],
      }),
    /programId cannot equal feePayer/i
  );

  // 2. buildTransaction rejects invoked programId marked isWritable: true (even across instructions)
  assert.throws(
    () =>
      buildTransaction({
        feePayer: feePayerKp.publicKey32,
        recentBlockhash: blockhash,
        instructions: [
          { programId: progA, keys: [], data: Buffer.from([1]) },
          {
            programId: COMPUTE_BUDGET_PROGRAM_ID,
            keys: [{ pubkey: progA, isSigner: false, isWritable: true }],
            data: Buffer.from([2]),
          },
        ],
      }),
    /programId.*cannot be marked writable/i
  );

  // 3. decodeTransaction rejects numReadonlySignedAccounts >= numRequiredSignatures (readonly feePayer)
  const validSigned = signTransaction({
    feePayer: feePayerKp.publicKey32,
    recentBlockhash: blockhash,
    instructions: [
      {
        programId: progA,
        keys: [{ pubkey: acctB, isSigner: false, isWritable: true }],
        data: Buffer.from([1]),
      },
    ],
    signers: [feePayerKp],
  });
  const badReadonlyFeePayer = Buffer.from(validSigned.txBytes);
  // Offset: 1 byte sigCount + 64 bytes sig + 1 byte numRequiredSignatures => numReadonlySignedAccounts at offset 66
  badReadonlyFeePayer[66] = 1;
  assert.throws(
    () => decodeTransaction(badReadonlyFeePayer),
    /numReadonlySignedAccounts >= numRequiredSignatures/i
  );

  // 4. decodeTransaction rejects programIdIndex === 0 (invoking feePayer)
  // Layout: 1 + 64 (sigs) + 3 (header) + 1 (acctCount=3) + 96 (3 pubkeys) + 32 (blockhash) + 1 (ixCount=1) = 198
  const badProgZero = Buffer.from(validSigned.txBytes);
  assert.equal(badProgZero[198], 2); // progA is readonly unsigned at index 2
  badProgZero[198] = 0;
  assert.throws(() => decodeTransaction(badProgZero), /programIdIndex cannot be 0/i);

  // 5. decodeTransaction rejects writable programIdIndex (acctB is writable unsigned at index 1)
  const badProgWritable = Buffer.from(validSigned.txBytes);
  badProgWritable[198] = 1;
  assert.throws(() => decodeTransaction(badProgWritable), /refers to a writable account/i);

  // 6. INFO-3: signTransaction enforces SOLANA_MAX_TX_BYTES (1232) directly
  const oversizedData = Buffer.alloc(SOLANA_MAX_TX_BYTES, 0xaa);
  assert.throws(
    () =>
      signTransaction({
        feePayer: feePayerKp.publicKey32,
        recentBlockhash: blockhash,
        instructions: [{ programId: progA, keys: [], data: oversizedData }],
        signers: [feePayerKp],
      }),
    /exceeds packet size limit.*1232/i
  );

  // 7. HIGH-1: buildDummySignedTransaction builds non-broadcastable all-zero signatures
  const dummy = buildDummySignedTransaction({
    feePayer: feePayerKp.publicKey32,
    recentBlockhash: blockhash,
    instructions: [
      {
        programId: progA,
        keys: [{ pubkey: acctB, isSigner: false, isWritable: true }],
        data: Buffer.from([1]),
      },
    ],
  });
  assert.equal(dummy.isDummySigned, true);
  const decDummy = decodeTransaction(dummy.txBytes);
  assert.equal(decDummy.signaturesValid, false);
  assert.equal(decDummy.signatures.length, 1);
  assert.deepEqual(decDummy.signatures[0], Buffer.alloc(64, 0));
});

test("buildSystemTransferIx, buildSplTransferCheckedIx, and buildSplCloseAccountIx wire layouts, metas, round-trips, and validation", () => {
  const fromKp = keypairFromSeed(Buffer.alloc(32, 0x71));
  const toKp = keypairFromSeed(Buffer.alloc(32, 0x72));
  const fromPk = fromKp.publicKey32;
  const toPk = toKp.publicKey32;
  const srcTa = findAssociatedTokenAddressSync(fromPk, MAINNET_USDC_MINT).pubkey;
  const dstTa = findAssociatedTokenAddressSync(toPk, MAINNET_USDC_MINT).pubkey;
  const blockhash = crypto.createHash("sha256").update("sweep-ix-bh").digest();

  // 1. SystemProgram::Transfer (tag u32 LE = 2 + u64 LE lamports = 12 bytes)
  const lamports = 1_234_567_890n;
  const sysIx = buildSystemTransferIx({ fromPubkey: fromPk, toPubkey: toPk, lamports });
  assert.deepEqual(sysIx.programId, SYSTEM_PROGRAM_ID);
  assert.equal(sysIx.data.length, 12);
  assert.equal(sysIx.data.readUInt32LE(0), 2);
  assert.equal(sysIx.data.readBigUInt64LE(4), lamports);
  assert.deepEqual(sysIx.keys, [
    { pubkey: fromPk, isSigner: true, isWritable: true },
    { pubkey: toPk, isSigner: false, isWritable: true },
  ]);

  // Validation errors for buildSystemTransferIx
  assert.throws(() => buildSystemTransferIx({ fromPubkey: fromPk, toPubkey: toPk, lamports: 0n }), /greater than 0/i);
  assert.throws(() => buildSystemTransferIx({ fromPubkey: fromPk, toPubkey: toPk, lamports: -1n }));
  assert.throws(() => buildSystemTransferIx({ fromPubkey: fromPk, toPubkey: toPk, lamports: 1n << 64n }));
  assert.throws(() => buildSystemTransferIx({ fromPubkey: "not-base58!!!", toPubkey: toPk, lamports: 1n }));
  assert.throws(() => buildSystemTransferIx({ fromPubkey: fromPk, toPubkey: Buffer.alloc(16), lamports: 1n }));

  // 2. SPL Token v1 TransferChecked (tag u8 = 12 + u64 LE amount + u8 decimals = 10 bytes)
  const splAmount = 98_765_432n;
  const xferIx = buildSplTransferCheckedIx({
    sourceTa: srcTa,
    mint: MAINNET_USDC_MINT,
    destinationTa: dstTa,
    owner: fromPk,
    amount: splAmount,
    decimals: 6,
  });
  assert.deepEqual(xferIx.programId, SPL_TOKEN_PROGRAM_ID);
  assert.equal(xferIx.data.length, 10);
  assert.equal(xferIx.data[0], 12);
  assert.equal(xferIx.data.readBigUInt64LE(1), splAmount);
  assert.equal(xferIx.data[9], 6);
  assert.deepEqual(xferIx.keys, [
    { pubkey: srcTa, isSigner: false, isWritable: true },
    { pubkey: MAINNET_USDC_MINT, isSigner: false, isWritable: false },
    { pubkey: dstTa, isSigner: false, isWritable: true },
    { pubkey: fromPk, isSigner: true, isWritable: false },
  ]);

  // Boundary decimals 0 and 18 accepted; out-of-range decimals & bad amounts rejected
  assert.equal(
    buildSplTransferCheckedIx({
      sourceTa: srcTa,
      mint: MAINNET_USDC_MINT,
      destinationTa: dstTa,
      owner: fromPk,
      amount: 1n,
      decimals: 0,
    }).data[9],
    0
  );
  assert.equal(
    buildSplTransferCheckedIx({
      sourceTa: srcTa,
      mint: MAINNET_USDC_MINT,
      destinationTa: dstTa,
      owner: fromPk,
      amount: (1n << 64n) - 1n,
      decimals: 18,
    }).data[9],
    18
  );
  assert.throws(
    () =>
      buildSplTransferCheckedIx({
        sourceTa: srcTa,
        mint: MAINNET_USDC_MINT,
        destinationTa: dstTa,
        owner: fromPk,
        amount: 0n,
        decimals: 6,
      }),
    /greater than 0/i
  );
  assert.throws(
    () =>
      buildSplTransferCheckedIx({
        sourceTa: srcTa,
        mint: NATIVE_SOL_MINT,
        destinationTa: dstTa,
        owner: fromPk,
        amount: 1n,
        decimals: 6,
      }),
    /NATIVE_SOL_MINT/i
  );
  for (const badDec of [-1, 19, 1.5, NaN, "6"]) {
    assert.throws(() =>
      buildSplTransferCheckedIx({
        sourceTa: srcTa,
        mint: MAINNET_USDC_MINT,
        destinationTa: dstTa,
        owner: fromPk,
        amount: 1n,
        decimals: badDec,
      })
    );
  }

  // 3. SPL Token v1 CloseAccount (tag u8 = 9 = 1 byte)
  const closeTaIx = buildSplCloseAccountIx({
    account: srcTa,
    destination: fromPk,
    owner: fromPk,
  });
  assert.deepEqual(closeTaIx.programId, SPL_TOKEN_PROGRAM_ID);
  assert.deepEqual(closeTaIx.data, Buffer.from([9]));
  assert.deepEqual(closeTaIx.keys, [
    { pubkey: srcTa, isSigner: false, isWritable: true },
    { pubkey: fromPk, isSigner: false, isWritable: true },
    { pubkey: fromPk, isSigner: true, isWritable: false },
  ]);
  assert.throws(
    () => buildSplCloseAccountIx({ account: srcTa, destination: srcTa, owner: fromPk }),
    /distinct/i
  );
  assert.throws(() => buildSplCloseAccountIx({ account: "bad", destination: fromPk, owner: fromPk }));

  // 4. Full SPL sweep transaction round-trip (CU limit + CU price + CreateAtaIdempotent + TransferChecked + CloseAccount)
  const createAtaIx = buildCreateAtaIdempotentIx({
    payer: fromPk,
    owner: toPk,
    mint: MAINNET_USDC_MINT,
  });
  const signedSpl = signTransaction({
    feePayer: fromPk,
    recentBlockhash: blockhash,
    instructions: [
      buildSetComputeUnitLimitIx(150_000),
      buildSetComputeUnitPriceIx(1_000n),
      createAtaIx,
      xferIx,
      closeTaIx,
    ],
    signers: [fromKp],
  });
  const decSpl = decodeTransaction(signedSpl.txBytes);
  assert.equal(decSpl.signaturesValid, true);
  assert.equal(decSpl.header.numRequiredSignatures, 1);
  assert.equal(decSpl.instructions.length, 5);
  assert.deepEqual(decSpl.instructions[3].programId, SPL_TOKEN_PROGRAM_ID);
  assert.equal(decSpl.instructions[3].data[0], 12);
  assert.equal(decSpl.instructions[3].data.readBigUInt64LE(1), splAmount);
  assert.equal(decSpl.instructions[3].data[9], 6);
  assert.deepEqual(decSpl.instructions[4].programId, SPL_TOKEN_PROGRAM_ID);
  assert.deepEqual(decSpl.instructions[4].data, Buffer.from([9]));
  // Owner/destination merged with feePayer as writable signer
  assert.equal(decSpl.instructions[4].keys[1].isSigner, true);
  assert.equal(decSpl.instructions[4].keys[1].isWritable, true);
});
