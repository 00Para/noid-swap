"use strict";

/**
 * Zero-dependency Solana Legacy Transaction, Message, compact-u16 (short_vec),
 * and HTLC / ComputeBudget / ATA instruction builder & decoder.
 *
 * Every HTLC instruction account order, signer flag, writable flag, and payload
 * matches `sol/htlc/src/processor.rs` 100% byte-for-byte.
 */

const crypto = require("node:crypto");
const { encodeBase58, toPubkeyBuffer } = require("./base58");
const {
  findAssociatedTokenAddressSync,
  keypairFromSeed,
  signEd25519,
  verifyEd25519,
} = require("./ed25519");
const {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  COMPUTE_BUDGET_PROGRAM_ID,
  NATIVE_SOL_MINT,
  SPL_TOKEN_2022_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  computeLockId,
  deriveEscrowPda,
  deriveVaultPda,
  encodeClaimData,
  encodeCloseData,
  encodeInitLockData,
  encodeRefundData,
  toBytes32,
  toU64BigInt,
} = require("./codec");

const MAX_SHORT_VEC_U16 = 0xffff;
const SOLANA_MAX_COMPUTE_UNITS = 1_400_000;
const SOLANA_MAX_TX_BYTES = 1232;

// ------------------------------------------------------------------ compact-u16 (short_vec)

/**
 * Encode an unsigned 16-bit integer (0..65535) into Solana canonical `compact-u16` (1..3 bytes).
 * @param {number} len
 * @returns {Buffer}
 */
function encodeShortVec(len) {
  if (typeof len !== "number" || !Number.isInteger(len) || len < 0 || len > MAX_SHORT_VEC_U16) {
    throw new RangeError(`short_vec length must be an integer in 0..65535, got ${len}`);
  }
  const bytes = [];
  let rem = len;
  while (true) {
    let elem = rem & 0x7f;
    rem >>= 7;
    if (rem === 0) {
      bytes.push(elem);
      break;
    }
    elem |= 0x80;
    bytes.push(elem);
  }
  return Buffer.from(bytes);
}

/**
 * Decode a canonical Solana `compact-u16` at `offset` in `buf`.
 * Strictly rejects truncated inputs, >3 bytes, overflow (>65535), and non-canonical overlong forms.
 * @param {Buffer | Uint8Array} buf
 * @param {number} [offset=0]
 * @returns {{ value: number, bytesRead: number, nextOffset: number }}
 */
function decodeShortVec(buf, offset = 0) {
  if (!(buf instanceof Uint8Array)) {
    throw new TypeError("decodeShortVec input must be a Buffer or Uint8Array");
  }
  if (!Number.isInteger(offset) || offset < 0 || offset >= buf.length) {
    throw new RangeError(`decodeShortVec offset ${offset} out of bounds (len=${buf.length})`);
  }

  let value = 0;
  let shift = 0;
  let bytesRead = 0;

  while (true) {
    if (offset + bytesRead >= buf.length) {
      throw new Error("Invalid short_vec: unexpected end of buffer");
    }
    const byte = buf[offset + bytesRead];
    bytesRead++;

    if (bytesRead === 3) {
      // 3rd byte carries at most 2 bits (values 1..3); continuation bit and values >= 4 are invalid.
      if ((byte & 0x80) !== 0 || byte > 0x03) {
        throw new Error(`Invalid short_vec: overflow or continuation on 3rd byte (0x${byte.toString(16)})`);
      }
      if (byte === 0) {
        throw new Error("Invalid short_vec: non-canonical 3-byte encoding");
      }
      value |= byte << 14;
      break;
    }

    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      if (bytesRead === 2 && byte === 0) {
        throw new Error("Invalid short_vec: non-canonical 2-byte encoding");
      }
      break;
    }
    shift += 7;
  }

  return { value, bytesRead, nextOffset: offset + bytesRead };
}

// ------------------------------------------------------------------ Legacy Message & Transaction

function normalizeInstruction(ix, idx) {
  if (!ix || typeof ix !== "object") {
    throw new TypeError(`instructions[${idx}] must be an object`);
  }
  const programId = toPubkeyBuffer(ix.programId, `instructions[${idx}].programId`);
  if (!Array.isArray(ix.keys)) {
    throw new TypeError(`instructions[${idx}].keys must be an Array`);
  }
  const keys = ix.keys.map((k, kIdx) => {
    if (!k || typeof k !== "object") {
      throw new TypeError(`instructions[${idx}].keys[${kIdx}] must be an object`);
    }
    return {
      pubkey: toPubkeyBuffer(k.pubkey, `instructions[${idx}].keys[${kIdx}].pubkey`),
      isSigner: Boolean(k.isSigner),
      isWritable: Boolean(k.isWritable),
    };
  });
  if (!(ix.data instanceof Uint8Array)) {
    throw new TypeError(`instructions[${idx}].data must be a Buffer or Uint8Array`);
  }
  const data = Buffer.from(ix.data);
  return { programId, keys, data };
}

/**
 * Compile a Solana Legacy Message wire payload.
 *
 * Account sorting strictly obeys Solana Legacy MessageHeader rules:
 * 1. Writable signers (`feePayer` ALWAYS at index 0)
 * 2. Readonly signers
 * 3. Writable non-signers
 * 4. Readonly non-signers
 * Deduplicates accounts across instructions with privilege merging (`isSigner |=`, `isWritable |=`).
 *
 * @param {{ feePayer: Buffer|Uint8Array|string, recentBlockhash: Buffer|Uint8Array|string, instructions: Array<{ programId: any, keys: Array<{ pubkey: any, isSigner: boolean, isWritable: boolean }>, data: Buffer|Uint8Array }> }} params
 */
function buildTransaction({ feePayer, recentBlockhash, instructions }) {
  const feePayerBuf = toPubkeyBuffer(feePayer, "feePayer");
  const blockhashBuf = toPubkeyBuffer(recentBlockhash, "recentBlockhash");
  if (!Array.isArray(instructions) || instructions.length === 0) {
    throw new Error("instructions must be a non-empty Array");
  }

  const normalizedIxs = instructions.map(normalizeInstruction);

  // Deduplicate accounts with privilege promotion (`|=`), pinning feePayer as writable signer.
  const metaMap = new Map();
  const feePayerHex = feePayerBuf.toString("hex");
  metaMap.set(feePayerHex, {
    pubkey: feePayerBuf,
    isSigner: true,
    isWritable: true,
    isFeePayer: true,
  });

  function upsertAccount(pubkeyBuf, isSigner, isWritable) {
    const hex = pubkeyBuf.toString("hex");
    const existing = metaMap.get(hex);
    if (existing) {
      existing.isSigner = existing.isSigner || isSigner;
      existing.isWritable = existing.isWritable || isWritable;
    } else {
      metaMap.set(hex, {
        pubkey: pubkeyBuf,
        isSigner,
        isWritable,
        isFeePayer: false,
      });
    }
  }

  for (let i = 0; i < normalizedIxs.length; i++) {
    const ix = normalizedIxs[i];
    if (ix.programId.equals(feePayerBuf)) {
      throw new Error(`instructions[${i}].programId cannot equal feePayer`);
    }
    upsertAccount(ix.programId, false, false);
    for (const k of ix.keys) {
      upsertAccount(k.pubkey, k.isSigner, k.isWritable);
    }
  }

  for (let i = 0; i < normalizedIxs.length; i++) {
    const ix = normalizedIxs[i];
    const progMeta = metaMap.get(ix.programId.toString("hex"));
    if (progMeta && progMeta.isWritable) {
      throw new Error(
        `instructions[${i}].programId (${encodeBase58(ix.programId)}) cannot be marked writable`
      );
    }
  }

  // Partition into the 4 canonical Solana privilege buckets (lexicographically ordered within each
  // bucket after pinning feePayer at index 0, matching `solana-sdk` `CompiledKeys::compile`).
  const writableSigners = [];
  const readonlySigners = [];
  const writableNonSigners = [];
  const readonlyNonSigners = [];

  for (const entry of metaMap.values()) {
    if (entry.isFeePayer) continue;
    if (entry.isSigner && entry.isWritable) {
      writableSigners.push(entry);
    } else if (entry.isSigner && !entry.isWritable) {
      readonlySigners.push(entry);
    } else if (!entry.isSigner && entry.isWritable) {
      writableNonSigners.push(entry);
    } else {
      readonlyNonSigners.push(entry);
    }
  }

  const byPubkey = (a, b) => Buffer.compare(a.pubkey, b.pubkey);
  writableSigners.sort(byPubkey);
  readonlySigners.sort(byPubkey);
  writableNonSigners.sort(byPubkey);
  readonlyNonSigners.sort(byPubkey);

  const orderedMetas = [
    metaMap.get(feePayerHex),
    ...writableSigners,
    ...readonlySigners,
    ...writableNonSigners,
    ...readonlyNonSigners,
  ];

  if (orderedMetas.length > 255) {
    throw new Error(`Legacy transaction supports at most 255 unique accounts, got ${orderedMetas.length}`);
  }

  const numRequiredSignatures = 1 + writableSigners.length + readonlySigners.length;
  const numReadonlySignedAccounts = readonlySigners.length;
  const numReadonlyUnsignedAccounts = readonlyNonSigners.length;

  // High bit (0x80) of first message byte signals a Versioned (v0) transaction in Solana!
  if (numRequiredSignatures > 127) {
    throw new Error(
      `Legacy transaction supports at most 127 required signers, got ${numRequiredSignatures}`
    );
  }

  const indexMap = new Map();
  const accountKeys = orderedMetas.map((m, idx) => {
    indexMap.set(m.pubkey.toString("hex"), idx);
    return Buffer.from(m.pubkey);
  });

  const compiledInstructions = normalizedIxs.map((ix) => {
    const programIdIndex = indexMap.get(ix.programId.toString("hex"));
    const accounts = ix.keys.map((k) => indexMap.get(k.pubkey.toString("hex")));
    return { programIdIndex, accounts, data: ix.data };
  });

  const parts = [
    Buffer.from([
      numRequiredSignatures,
      numReadonlySignedAccounts,
      numReadonlyUnsignedAccounts,
    ]),
    encodeShortVec(accountKeys.length),
    ...accountKeys,
    blockhashBuf,
    encodeShortVec(compiledInstructions.length),
  ];

  for (const cix of compiledInstructions) {
    parts.push(
      Buffer.from([cix.programIdIndex]),
      encodeShortVec(cix.accounts.length),
      Buffer.from(cix.accounts),
      encodeShortVec(cix.data.length),
      cix.data
    );
  }

  const messageBytes = Buffer.concat(parts);
  return {
    messageBytes,
    accountKeys,
    header: {
      numRequiredSignatures,
      numReadonlySignedAccounts,
      numReadonlyUnsignedAccounts,
    },
    compiledInstructions,
  };
}

/**
 * Compile and sign a Solana Legacy Transaction with Ed25519 signers.
 * Verifies every required signer signed and self-verifies every signature with `verifyEd25519`.
 *
 * @param {{ feePayer: Buffer|Uint8Array|string, recentBlockhash: Buffer|Uint8Array|string, instructions: Array<object>, signers: Array<{ secretKey32: Buffer|Uint8Array, publicKey32?: Buffer|Uint8Array }> }} params
 */
function signTransaction({ feePayer, recentBlockhash, instructions, signers }) {
  if (!Array.isArray(signers) || signers.length === 0) {
    throw new Error("signers must be a non-empty Array of keypairs");
  }

  const { messageBytes, accountKeys, header, compiledInstructions } = buildTransaction({
    feePayer,
    recentBlockhash,
    instructions,
  });

  // Index provided signers by derived public key, validating secret/public key consistency.
  const signerMap = new Map();
  for (let i = 0; i < signers.length; i++) {
    const s = signers[i];
    if (!s || !(s.secretKey32 instanceof Uint8Array) || s.secretKey32.length !== 32) {
      throw new TypeError(`signers[${i}].secretKey32 must be a 32-byte Buffer or Uint8Array`);
    }
    const derived = keypairFromSeed(s.secretKey32);
    if (s.publicKey32 !== undefined) {
      const claimed = toPubkeyBuffer(s.publicKey32, `signers[${i}].publicKey32`);
      if (!crypto.timingSafeEqual(derived.publicKey32, claimed)) {
        throw new Error(`signers[${i}] publicKey32 does not match secretKey32`);
      }
    }
    const hex = derived.publicKey32.toString("hex");
    if (signerMap.has(hex)) {
      throw new Error(`Duplicate signer provided for pubkey ${encodeBase58(derived.publicKey32)}`);
    }
    signerMap.set(hex, derived);
  }

  const requiredSigners = accountKeys.slice(0, header.numRequiredSignatures);
  const requiredHexSet = new Set(requiredSigners.map((pk) => pk.toString("hex")));
  for (const [hex, signer] of signerMap.entries()) {
    if (!requiredHexSet.has(hex)) {
      throw new Error(
        `Unexpected signer not required by transaction: ${encodeBase58(signer.publicKey32)}`
      );
    }
  }
  const signatures = [];

  for (let i = 0; i < requiredSigners.length; i++) {
    const pk = requiredSigners[i];
    const signer = signerMap.get(pk.toString("hex"));
    if (!signer) {
      throw new Error(`Missing required signer for account ${encodeBase58(pk)}`);
    }
    const sig = signEd25519(messageBytes, signer.secretKey32);
    if (!verifyEd25519(messageBytes, sig, pk)) {
      throw new Error(`Self-verification failed for signature[${i}]`);
    }
    signatures.push(sig);
  }

  const txBytes = Buffer.concat([
    encodeShortVec(signatures.length),
    ...signatures,
    messageBytes,
  ]);
  if (txBytes.length > SOLANA_MAX_TX_BYTES) {
    throw new Error(
      `Serialized Solana transaction exceeds packet size limit: ${txBytes.length} > ${SOLANA_MAX_TX_BYTES} bytes`
    );
  }

  const signaturesB58 = signatures.map((sig) => encodeBase58(sig));
  return {
    txBytes,
    base64: txBytes.toString("base64"),
    signature: signaturesB58[0],
    signatures,
    signaturesB58,
    messageBytes,
    accountKeys,
    header,
    compiledInstructions,
  };
}

/**
 * Compile a Solana Legacy Transaction with all-zero 64-byte dummy signatures (cryptographically
 * non-broadcastable) for dry-run simulation (`sigVerify: false, replaceRecentBlockhash: true`).
 * Never requires or touches private signing keys.
 */
function buildDummySignedTransaction({ feePayer, recentBlockhash, instructions }) {
  const { messageBytes, accountKeys, header, compiledInstructions } = buildTransaction({
    feePayer,
    recentBlockhash,
    instructions,
  });

  const signatures = Array.from({ length: header.numRequiredSignatures }, () =>
    Buffer.alloc(64, 0)
  );
  const txBytes = Buffer.concat([
    encodeShortVec(signatures.length),
    ...signatures,
    messageBytes,
  ]);
  if (txBytes.length > SOLANA_MAX_TX_BYTES) {
    throw new Error(
      `Serialized Solana transaction exceeds packet size limit: ${txBytes.length} > ${SOLANA_MAX_TX_BYTES} bytes`
    );
  }

  const signaturesB58 = signatures.map((sig) => encodeBase58(sig));
  return {
    txBytes,
    base64: txBytes.toString("base64"),
    signature: signaturesB58[0],
    signatures,
    signaturesB58,
    messageBytes,
    accountKeys,
    header,
    compiledInstructions,
    isDummySigned: true,
  };
}

/**
 * Decode a serialized Solana Legacy Transaction for exact round-trip & security inspection.
 * Strictly rejects versioned prefixes, non-canonical short_vecs, header inconsistencies,
 * out-of-range account indices, truncated buffers, and trailing bytes.
 * @param {Buffer | Uint8Array} input
 */
function decodeTransaction(input) {
  if (!(input instanceof Uint8Array)) {
    throw new TypeError("decodeTransaction input must be a Buffer or Uint8Array");
  }
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 4) {
    throw new Error("Transaction buffer too short");
  }

  let offset = 0;
  const sigCountRes = decodeShortVec(buf, offset);
  const sigCount = sigCountRes.value;
  offset = sigCountRes.nextOffset;

  if (sigCount === 0 || sigCount > 127) {
    throw new Error(`Invalid legacy transaction signature count: ${sigCount}`);
  }
  if (offset + sigCount * 64 > buf.length) {
    throw new Error("Truncated transaction signatures");
  }

  const signatures = [];
  for (let i = 0; i < sigCount; i++) {
    signatures.push(Buffer.from(buf.subarray(offset, offset + 64)));
    offset += 64;
  }

  const messageStart = offset;
  if (offset + 3 > buf.length) {
    throw new Error("Truncated transaction message header");
  }

  const numRequiredSignatures = buf[offset++];
  if ((numRequiredSignatures & 0x80) !== 0) {
    throw new Error("Versioned Solana transactions are not supported by legacy decoder");
  }
  const numReadonlySignedAccounts = buf[offset++];
  const numReadonlyUnsignedAccounts = buf[offset++];

  if (numRequiredSignatures !== sigCount) {
    throw new Error(
      `Signature count mismatch: header requires ${numRequiredSignatures}, found ${sigCount}`
    );
  }
  if (numReadonlySignedAccounts >= numRequiredSignatures) {
    throw new Error(
      "Invalid header: numReadonlySignedAccounts >= numRequiredSignatures (feePayer at index 0 must be writable)"
    );
  }

  const acctCountRes = decodeShortVec(buf, offset);
  const accountCount = acctCountRes.value;
  offset = acctCountRes.nextOffset;

  if (accountCount === 0 || accountCount > 255) {
    throw new Error(`Invalid legacy accountKeys count: ${accountCount}`);
  }
  if (numRequiredSignatures + numReadonlyUnsignedAccounts > accountCount) {
    throw new Error("Invalid header: account privilege counts exceed accountKeys length");
  }
  if (offset + accountCount * 32 > buf.length) {
    throw new Error("Truncated transaction accountKeys");
  }

  const accountKeys = [];
  const seenAccountHex = new Set();
  for (let i = 0; i < accountCount; i++) {
    const pk = Buffer.from(buf.subarray(offset, offset + 32));
    const hex = pk.toString("hex");
    if (seenAccountHex.has(hex)) {
      throw new Error(`Duplicate accountKey at index ${i}`);
    }
    seenAccountHex.add(hex);
    accountKeys.push(pk);
    offset += 32;
  }

  if (offset + 32 > buf.length) {
    throw new Error("Truncated transaction recentBlockhash");
  }
  const recentBlockhash = Buffer.from(buf.subarray(offset, offset + 32));
  offset += 32;

  const ixCountRes = decodeShortVec(buf, offset);
  const ixCount = ixCountRes.value;
  offset = ixCountRes.nextOffset;
  if (ixCount === 0) {
    throw new Error("Transaction must contain at least one instruction");
  }

  const numWritableSigned = numRequiredSignatures - numReadonlySignedAccounts;
  const numUnsigned = accountCount - numRequiredSignatures;
  const numWritableUnsigned = numUnsigned - numReadonlyUnsignedAccounts;

  function isSignerAt(idx) {
    return idx < numRequiredSignatures;
  }
  function isWritableAt(idx) {
    return (
      idx < numWritableSigned ||
      (idx >= numRequiredSignatures && idx < numRequiredSignatures + numWritableUnsigned)
    );
  }

  const compiledInstructions = [];
  const instructions = [];

  for (let i = 0; i < ixCount; i++) {
    if (offset >= buf.length) {
      throw new Error(`Truncated instruction[${i}] programIdIndex`);
    }
    const programIdIndex = buf[offset++];
    if (programIdIndex >= accountCount) {
      throw new Error(`instruction[${i}] programIdIndex ${programIdIndex} >= ${accountCount}`);
    }
    if (programIdIndex === 0) {
      throw new Error(`instruction[${i}] programIdIndex cannot be 0 (feePayer cannot be invoked as a program)`);
    }
    if (isWritableAt(programIdIndex)) {
      throw new Error(
        `instruction[${i}] programIdIndex ${programIdIndex} refers to a writable account (invoked program must be readonly)`
      );
    }

    const keysLenRes = decodeShortVec(buf, offset);
    const keysLen = keysLenRes.value;
    offset = keysLenRes.nextOffset;

    if (offset + keysLen > buf.length) {
      throw new Error(`Truncated instruction[${i}] account indices`);
    }
    const accounts = [];
    const keys = [];
    for (let k = 0; k < keysLen; k++) {
      const acctIdx = buf[offset++];
      if (acctIdx >= accountCount) {
        throw new Error(`instruction[${i}] account index ${acctIdx} >= ${accountCount}`);
      }
      accounts.push(acctIdx);
      keys.push({
        pubkey: Buffer.from(accountKeys[acctIdx]),
        isSigner: isSignerAt(acctIdx),
        isWritable: isWritableAt(acctIdx),
      });
    }

    const dataLenRes = decodeShortVec(buf, offset);
    const dataLen = dataLenRes.value;
    offset = dataLenRes.nextOffset;
    if (offset + dataLen > buf.length) {
      throw new Error(`Truncated instruction[${i}] data`);
    }
    const data = Buffer.from(buf.subarray(offset, offset + dataLen));
    offset += dataLen;

    compiledInstructions.push({ programIdIndex, accounts, data });
    instructions.push({
      programId: Buffer.from(accountKeys[programIdIndex]),
      keys,
      data,
    });
  }

  if (offset !== buf.length) {
    throw new Error(`Trailing bytes in transaction: parsed ${offset}, total ${buf.length}`);
  }

  const messageBytes = Buffer.from(buf.subarray(messageStart));
  const signaturesValid = signatures.every((sig, i) =>
    verifyEd25519(messageBytes, sig, accountKeys[i])
  );

  return {
    signatures,
    signaturesB58: signatures.map((s) => encodeBase58(s)),
    signature: encodeBase58(signatures[0]),
    signaturesValid,
    messageBytes,
    header: {
      numRequiredSignatures,
      numReadonlySignedAccounts,
      numReadonlyUnsignedAccounts,
    },
    feePayer: Buffer.from(accountKeys[0]),
    accountKeys,
    recentBlockhash,
    compiledInstructions,
    instructions,
  };
}

// ------------------------------------------------------------------ Instruction Builders

/**
 * ComputeBudgetInstruction::SetComputeUnitLimit (tag 2 + u32 LE).
 * @param {number} units
 */
function buildSetComputeUnitLimitIx(units) {
  if (
    typeof units !== "number" ||
    !Number.isInteger(units) ||
    units <= 0 ||
    units > SOLANA_MAX_COMPUTE_UNITS
  ) {
    throw new RangeError(
      `Compute unit limit must be an integer in 1..${SOLANA_MAX_COMPUTE_UNITS}, got ${units}`
    );
  }
  const data = Buffer.alloc(5);
  data[0] = 2;
  data.writeUInt32LE(units, 1);
  return {
    programId: Buffer.from(COMPUTE_BUDGET_PROGRAM_ID),
    keys: [],
    data,
  };
}

/**
 * ComputeBudgetInstruction::SetComputeUnitPrice (tag 3 + u64 LE micro-lamports per CU).
 * @param {bigint | number} microLamports
 */
function buildSetComputeUnitPriceIx(microLamports) {
  const price = toU64BigInt(microLamports, "microLamports");
  const data = Buffer.alloc(9);
  data[0] = 3;
  data.writeBigUInt64LE(price, 1);
  return {
    programId: Buffer.from(COMPUTE_BUDGET_PROGRAM_ID),
    keys: [],
    data,
  };
}

/**
 * SystemProgram::Transfer (u32 LE tag 2 + u64 LE lamports).
 * Keys: `[fromPubkey (signer, writable), toPubkey (writable)]`.
 */
function buildSystemTransferIx({ fromPubkey, toPubkey, lamports } = {}) {
  const fromBuf = toPubkeyBuffer(fromPubkey, "fromPubkey");
  const toBuf = toPubkeyBuffer(toPubkey, "toPubkey");
  const amount = toU64BigInt(lamports, "lamports");
  if (amount <= 0n) {
    throw new RangeError("lamports must be greater than 0");
  }
  const data = Buffer.alloc(12);
  data.writeUInt32LE(2, 0);
  data.writeBigUInt64LE(amount, 4);
  return {
    programId: Buffer.from(SYSTEM_PROGRAM_ID),
    keys: [
      { pubkey: fromBuf, isSigner: true, isWritable: true },
      { pubkey: toBuf, isSigner: false, isWritable: true },
    ],
    data,
  };
}

/**
 * SPL Token v1 `TransferChecked` (u8 tag 12 + u64 LE amount + u8 decimals).
 * Keys: `[sourceTa (writable), mint (readonly), destinationTa (writable), owner (signer)]`.
 */
function buildSplTransferCheckedIx({
  sourceTa,
  mint,
  destinationTa,
  owner,
  amount,
  decimals,
} = {}) {
  const sourceTaBuf = toPubkeyBuffer(sourceTa, "sourceTa");
  const mintBuf = toPubkeyBuffer(mint, "mint");
  const destinationTaBuf = toPubkeyBuffer(destinationTa, "destinationTa");
  const ownerBuf = toPubkeyBuffer(owner, "owner");
  if (mintBuf.equals(NATIVE_SOL_MINT)) {
    throw new Error("Cannot build SPL TransferChecked for NATIVE_SOL_MINT");
  }
  const amountU64 = toU64BigInt(amount, "amount");
  if (amountU64 <= 0n) {
    throw new RangeError("amount must be greater than 0");
  }
  if (
    typeof decimals !== "number" ||
    !Number.isInteger(decimals) ||
    decimals < 0 ||
    decimals > 18
  ) {
    throw new RangeError(`decimals must be an integer in 0..18, got ${decimals}`);
  }
  const data = Buffer.alloc(10);
  data[0] = 12;
  data.writeBigUInt64LE(amountU64, 1);
  data[9] = decimals;
  return {
    programId: Buffer.from(SPL_TOKEN_PROGRAM_ID),
    keys: [
      { pubkey: sourceTaBuf, isSigner: false, isWritable: true },
      { pubkey: mintBuf, isSigner: false, isWritable: false },
      { pubkey: destinationTaBuf, isSigner: false, isWritable: true },
      { pubkey: ownerBuf, isSigner: true, isWritable: false },
    ],
    data,
  };
}

/**
 * SPL Token v1 `CloseAccount` (u8 tag 9).
 * Keys: `[account (writable), destination (writable), owner (signer)]`.
 */
function buildSplCloseAccountIx({ account, destination, owner } = {}) {
  const accountBuf = toPubkeyBuffer(account, "account");
  const destinationBuf = toPubkeyBuffer(destination, "destination");
  const ownerBuf = toPubkeyBuffer(owner, "owner");
  if (accountBuf.equals(destinationBuf)) {
    throw new Error("CloseAccount account and destination must be distinct");
  }
  return {
    programId: Buffer.from(SPL_TOKEN_PROGRAM_ID),
    keys: [
      { pubkey: accountBuf, isSigner: false, isWritable: true },
      { pubkey: destinationBuf, isSigner: false, isWritable: true },
      { pubkey: ownerBuf, isSigner: true, isWritable: false },
    ],
    data: Buffer.from([9]),
  };
}

/**
 * Associated Token Account `CreateIdempotent` (tag 1, 6 accounts).
 * Only permits SPL Token v1 (`SPL_TOKEN_PROGRAM_ID`); rejects native SOL sentinel & Token-2022.
 */
function buildCreateAtaIdempotentIx({
  payer,
  owner,
  mint,
  tokenProgramId = SPL_TOKEN_PROGRAM_ID,
}) {
  const payerBuf = toPubkeyBuffer(payer, "payer");
  const ownerBuf = toPubkeyBuffer(owner, "owner");
  const mintBuf = toPubkeyBuffer(mint, "mint");
  const tokenProgramBuf = toPubkeyBuffer(tokenProgramId, "tokenProgramId");

  if (mintBuf.equals(NATIVE_SOL_MINT)) {
    throw new Error("Cannot create ATA for NATIVE_SOL_MINT");
  }
  if (tokenProgramBuf.equals(SPL_TOKEN_2022_PROGRAM_ID)) {
    throw new Error("SPL Token-2022 is not supported");
  }
  if (!tokenProgramBuf.equals(SPL_TOKEN_PROGRAM_ID)) {
    throw new Error("Only SPL Token v1 program is supported");
  }

  const { pubkey: ata, bump } = findAssociatedTokenAddressSync(
    ownerBuf,
    mintBuf,
    tokenProgramBuf
  );

  return {
    programId: Buffer.from(ASSOCIATED_TOKEN_PROGRAM_ID),
    keys: [
      { pubkey: payerBuf, isSigner: true, isWritable: true },
      { pubkey: ata, isSigner: false, isWritable: true },
      { pubkey: ownerBuf, isSigner: false, isWritable: false },
      { pubkey: mintBuf, isSigner: false, isWritable: false },
      { pubkey: Buffer.from(SYSTEM_PROGRAM_ID), isSigner: false, isWritable: false },
      { pubkey: tokenProgramBuf, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
    ata,
    bump,
  };
}

/**
 * Build HTLC `InitLock` instruction matching `sol/htlc/src/processor.rs`:
 * - Native SOL (3 accounts): `[sender(S,W), escrow_pda(W), system_program]`
 * - SPL Token v1 (7 accounts): `[sender(S,W), escrow_pda(W), vault_pda(W), sender_token_account(W), mint, system_program, token_program]`
 */
function buildInitLockIx({
  programId,
  sender,
  receiver,
  mint = NATIVE_SOL_MINT,
  amount,
  lockAddr,
  timelock,
  senderTokenAccount,
}) {
  const programIdBuf = toPubkeyBuffer(programId, "programId");
  const senderBuf = toPubkeyBuffer(sender, "sender");
  const receiverBuf = toPubkeyBuffer(receiver, "receiver");
  const mintBuf = toPubkeyBuffer(mint, "mint");
  const lockAddrBuf = toBytes32(lockAddr, "lockAddr");

  const lockId = computeLockId({
    sender: senderBuf,
    receiver: receiverBuf,
    mint: mintBuf,
    amount,
    lockAddr: lockAddrBuf,
    timelock,
  });
  const { pubkey: escrowPda, bump: escrowBump } = deriveEscrowPda(programIdBuf, lockId);
  const data = encodeInitLockData({
    receiver: receiverBuf,
    mint: mintBuf,
    lockAddr: lockAddrBuf,
    amount,
    timelock,
  });

  const isNative = mintBuf.equals(NATIVE_SOL_MINT);
  if (isNative) {
    if (senderTokenAccount !== undefined && senderTokenAccount !== null) {
      throw new Error("senderTokenAccount must not be provided for Native SOL InitLock");
    }
    return {
      programId: programIdBuf,
      keys: [
        { pubkey: senderBuf, isSigner: true, isWritable: true },
        { pubkey: escrowPda, isSigner: false, isWritable: true },
        { pubkey: Buffer.from(SYSTEM_PROGRAM_ID), isSigner: false, isWritable: false },
      ],
      data,
      lockId,
      escrowPda,
      escrowBump,
      vaultPda: null,
      vaultBump: 0,
    };
  }

  if (senderTokenAccount === undefined || senderTokenAccount === null) {
    throw new Error("senderTokenAccount is required for SPL InitLock");
  }
  const senderTaBuf = toPubkeyBuffer(senderTokenAccount, "senderTokenAccount");
  const { pubkey: vaultPda, bump: vaultBump } = deriveVaultPda(programIdBuf, lockId);

  return {
    programId: programIdBuf,
    keys: [
      { pubkey: senderBuf, isSigner: true, isWritable: true },
      { pubkey: escrowPda, isSigner: false, isWritable: true },
      { pubkey: vaultPda, isSigner: false, isWritable: true },
      { pubkey: senderTaBuf, isSigner: false, isWritable: true },
      { pubkey: mintBuf, isSigner: false, isWritable: false },
      { pubkey: Buffer.from(SYSTEM_PROGRAM_ID), isSigner: false, isWritable: false },
      { pubkey: Buffer.from(SPL_TOKEN_PROGRAM_ID), isSigner: false, isWritable: false },
    ],
    data,
    lockId,
    escrowPda,
    escrowBump,
    vaultPda,
    vaultBump,
  };
}

/**
 * Build HTLC `Claim` instruction matching `sol/htlc/src/processor.rs`:
 * - Native SOL (2 accounts): `[receiver(S,W), escrow_pda(W)]`
 * - SPL Token v1 (5 accounts): `[receiver(S, readonly by default), escrow_pda(W), vault_pda(W), receiver_token_account(W), token_program]`
 */
function buildClaimIx({
  programId,
  lockId,
  secret,
  receiver,
  mint = NATIVE_SOL_MINT,
  receiverTokenAccount,
  receiverWritable,
}) {
  const programIdBuf = toPubkeyBuffer(programId, "programId");
  const lockIdBuf = toBytes32(lockId, "lockId");
  const secretBuf = toBytes32(secret, "secret");
  const receiverBuf = toPubkeyBuffer(receiver, "receiver");
  const mintBuf = toPubkeyBuffer(mint, "mint");

  const { pubkey: escrowPda, bump: escrowBump } = deriveEscrowPda(programIdBuf, lockIdBuf);
  const data = encodeClaimData({ lockId: lockIdBuf, secret: secretBuf });

  const isNative = mintBuf.equals(NATIVE_SOL_MINT);
  if (isNative) {
    if (receiverTokenAccount !== undefined && receiverTokenAccount !== null) {
      throw new Error("receiverTokenAccount must not be provided for Native SOL Claim");
    }
    if (receiverWritable === false) {
      throw new Error("receiver must be writable for Native SOL Claim");
    }
    return {
      programId: programIdBuf,
      keys: [
        { pubkey: receiverBuf, isSigner: true, isWritable: true },
        { pubkey: escrowPda, isSigner: false, isWritable: true },
      ],
      data,
      lockId: lockIdBuf,
      escrowPda,
      escrowBump,
      vaultPda: null,
    };
  }

  if (receiverTokenAccount === undefined || receiverTokenAccount === null) {
    throw new Error("receiverTokenAccount is required for SPL Claim");
  }
  const receiverTaBuf = toPubkeyBuffer(receiverTokenAccount, "receiverTokenAccount");
  const { pubkey: vaultPda, bump: vaultBump } = deriveVaultPda(programIdBuf, lockIdBuf);
  const isReceiverWritable = receiverWritable === true;

  return {
    programId: programIdBuf,
    keys: [
      { pubkey: receiverBuf, isSigner: true, isWritable: isReceiverWritable },
      { pubkey: escrowPda, isSigner: false, isWritable: true },
      { pubkey: vaultPda, isSigner: false, isWritable: true },
      { pubkey: receiverTaBuf, isSigner: false, isWritable: true },
      { pubkey: Buffer.from(SPL_TOKEN_PROGRAM_ID), isSigner: false, isWritable: false },
    ],
    data,
    lockId: lockIdBuf,
    escrowPda,
    escrowBump,
    vaultPda,
    vaultBump,
  };
}

/**
 * Build HTLC `Refund` instruction matching `sol/htlc/src/processor.rs`:
 * - Native SOL (2 accounts): `[sender(S,W), escrow_pda(W)]`
 * - SPL Token v1 (5 accounts): `[sender(S,W), escrow_pda(W), vault_pda(W), sender_token_account(W), token_program]`
 */
function buildRefundIx({
  programId,
  lockId,
  sender,
  mint = NATIVE_SOL_MINT,
  senderTokenAccount,
}) {
  const programIdBuf = toPubkeyBuffer(programId, "programId");
  const lockIdBuf = toBytes32(lockId, "lockId");
  const senderBuf = toPubkeyBuffer(sender, "sender");
  const mintBuf = toPubkeyBuffer(mint, "mint");

  const { pubkey: escrowPda, bump: escrowBump } = deriveEscrowPda(programIdBuf, lockIdBuf);
  const data = encodeRefundData({ lockId: lockIdBuf });

  const isNative = mintBuf.equals(NATIVE_SOL_MINT);
  if (isNative) {
    if (senderTokenAccount !== undefined && senderTokenAccount !== null) {
      throw new Error("senderTokenAccount must not be provided for Native SOL Refund");
    }
    return {
      programId: programIdBuf,
      keys: [
        { pubkey: senderBuf, isSigner: true, isWritable: true },
        { pubkey: escrowPda, isSigner: false, isWritable: true },
      ],
      data,
      lockId: lockIdBuf,
      escrowPda,
      escrowBump,
      vaultPda: null,
    };
  }

  if (senderTokenAccount === undefined || senderTokenAccount === null) {
    throw new Error("senderTokenAccount is required for SPL Refund");
  }
  const senderTaBuf = toPubkeyBuffer(senderTokenAccount, "senderTokenAccount");
  const { pubkey: vaultPda, bump: vaultBump } = deriveVaultPda(programIdBuf, lockIdBuf);

  return {
    programId: programIdBuf,
    keys: [
      { pubkey: senderBuf, isSigner: true, isWritable: true },
      { pubkey: escrowPda, isSigner: false, isWritable: true },
      { pubkey: vaultPda, isSigner: false, isWritable: true },
      { pubkey: senderTaBuf, isSigner: false, isWritable: true },
      { pubkey: Buffer.from(SPL_TOKEN_PROGRAM_ID), isSigner: false, isWritable: false },
    ],
    data,
    lockId: lockIdBuf,
    escrowPda,
    escrowBump,
    vaultPda,
    vaultBump,
  };
}

/**
 * Build HTLC `Close` instruction matching `sol/htlc/src/processor.rs`:
 * - Native SOL or SPL Token v1 (2 accounts): `[sender(S,W), escrow_pda(W)]`
 */
function buildCloseIx({ programId, lockId, sender }) {
  const programIdBuf = toPubkeyBuffer(programId, "programId");
  const lockIdBuf = toBytes32(lockId, "lockId");
  const senderBuf = toPubkeyBuffer(sender, "sender");

  const { pubkey: escrowPda, bump: escrowBump } = deriveEscrowPda(programIdBuf, lockIdBuf);
  const data = encodeCloseData({ lockId: lockIdBuf });

  return {
    programId: programIdBuf,
    keys: [
      { pubkey: senderBuf, isSigner: true, isWritable: true },
      { pubkey: escrowPda, isSigner: false, isWritable: true },
    ],
    data,
    lockId: lockIdBuf,
    escrowPda,
    escrowBump,
  };
}

module.exports = {
  MAX_SHORT_VEC_U16,
  SOLANA_MAX_COMPUTE_UNITS,
  SOLANA_MAX_TX_BYTES,
  encodeShortVec,
  decodeShortVec,
  buildTransaction,
  buildDummySignedTransaction,
  signTransaction,
  decodeTransaction,
  buildSetComputeUnitLimitIx,
  buildSetComputeUnitPriceIx,
  buildSystemTransferIx,
  buildSplTransferCheckedIx,
  buildSplCloseAccountIx,
  buildCreateAtaIdempotentIx,
  buildInitLockIx,
  buildClaimIx,
  buildRefundIx,
  buildCloseIx,
};
