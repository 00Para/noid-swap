"use strict";

/**
 * Exact binary codecs & pinned Solana constants matching `sol/htlc/src/` byte-for-byte
 * (zero npm dependencies).
 */

const crypto = require("node:crypto");
const poseidon2b = require("../../eth/scripts/poseidon/poseidon2b.js");
const { decodePubkey, encodePubkey, toPubkeyBuffer } = require("./base58");
const { findProgramAddressSync } = require("./ed25519");

// ------------------------------------------------------------------ Pinned Solana IDs

const SYSTEM_PROGRAM_ID_B58 = "11111111111111111111111111111111";
const NATIVE_SOL_MINT_B58 = "11111111111111111111111111111111";
const SPL_TOKEN_PROGRAM_ID_B58 = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const SPL_TOKEN_2022_PROGRAM_ID_B58 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const ASSOCIATED_TOKEN_PROGRAM_ID_B58 = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const COMPUTE_BUDGET_PROGRAM_ID_B58 = "ComputeBudget111111111111111111111111111111";
const BPF_LOADER_UPGRADEABLE_ID_B58 = "BPFLoaderUpgradeab1e11111111111111111111111";

const MAINNET_USDT_MINT_B58 = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const MAINNET_USDC_MINT_B58 = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const DEVNET_USDC_MINT_B58 = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";

const SYSTEM_PROGRAM_ID = decodePubkey(SYSTEM_PROGRAM_ID_B58);
const NATIVE_SOL_MINT = decodePubkey(NATIVE_SOL_MINT_B58);
const SPL_TOKEN_PROGRAM_ID = decodePubkey(SPL_TOKEN_PROGRAM_ID_B58);
const SPL_TOKEN_2022_PROGRAM_ID = decodePubkey(SPL_TOKEN_2022_PROGRAM_ID_B58);
const ASSOCIATED_TOKEN_PROGRAM_ID = decodePubkey(ASSOCIATED_TOKEN_PROGRAM_ID_B58);
const COMPUTE_BUDGET_PROGRAM_ID = decodePubkey(COMPUTE_BUDGET_PROGRAM_ID_B58);
const BPF_LOADER_UPGRADEABLE_ID = decodePubkey(BPF_LOADER_UPGRADEABLE_ID_B58);

const MAINNET_USDT_MINT = decodePubkey(MAINNET_USDT_MINT_B58);
const MAINNET_USDC_MINT = decodePubkey(MAINNET_USDC_MINT_B58);
const DEVNET_USDC_MINT = decodePubkey(DEVNET_USDC_MINT_B58);

const MAINNET_HTLC_PROGRAM_ID_B58 = "28uXQfRZ6XRRMDbet4XCPKvikuigLwxyz4uKLNucL1TW";
const MAINNET_HTLC_PROGRAM_ID = decodePubkey(MAINNET_HTLC_PROGRAM_ID_B58);

const MAINNET_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

// ------------------------------------------------------------------ Protocol & Rent Constants

const RECOMMENDED_CLAIM_COMPUTE_UNITS = 700_000;
const MIN_CLAIM_COMPUTE_UNITS = 600_000;

const SOLANA_RENT_EXEMPT_ZERO_BYTES = 890_880n;
const LOCK_ACCOUNT_SIZE = 228;
const ESCROW_RENT_LAMPORTS = 2_477_760n;
const VAULT_RENT_LAMPORTS = 2_039_280n;

const LOCK_ACCOUNT_MAGIC = Buffer.from("N1DHTLC1", "ascii");
const LOCK_ACCOUNT_VERSION = 1;

const LOCK_ID_DOMAIN = Buffer.from("no1d-sol-htlc-v1", "ascii");
const LOCK_ID_PREIMAGE_LEN = 160;

const ESCROW_PDA_SEED = Buffer.from("htlc_v1", "ascii");
const VAULT_PDA_SEED = Buffer.from("vault_v1", "ascii");

const SPL_TOKEN_ACCOUNT_SIZE = 165;
const SPL_MINT_SIZE = 82;

const UPGRADEABLE_PROGRAM_SIZE = 36;
const UPGRADEABLE_PROGRAMDATA_HEADER_SIZE = 45;
const UPGRADEABLE_TAG_PROGRAM = 2;
const UPGRADEABLE_TAG_PROGRAMDATA = 3;

function nullProtoMap(entries) {
  return Object.freeze(Object.assign(Object.create(null), entries));
}

const LockStatus = nullProtoMap({
  Open: 1,
  Claimed: 2,
  Refunded: 3,
});

const LOCK_STATUS_NAMES = nullProtoMap({
  1: "Open",
  2: "Claimed",
  3: "Refunded",
});

const SplAccountState = nullProtoMap({
  Uninitialized: 0,
  Initialized: 1,
  Frozen: 2,
});

const SPL_ACCOUNT_STATE_NAMES = nullProtoMap({
  0: "Uninitialized",
  1: "Initialized",
  2: "Frozen",
});

const InstructionTag = nullProtoMap({
  InitLock: 0,
  Claim: 1,
  Refund: 2,
  Close: 3,
});

const INIT_LOCK_LEN = 113;
const CLAIM_LEN = 65;
const REFUND_LEN = 33;
const CLOSE_LEN = 33;

// ------------------------------------------------------------------ Public Test-Vector KAT Guard

const ZERO_BYTES32 = Buffer.alloc(32, 0);

const KAT_ADDR_ALL_ZERO = Buffer.from(
  "ce26bb184080764568cbf9fee066c3b973e2e143999b05bfe4aa4d7e84be5035",
  "hex"
);
const KAT_ADDR_SEQ_00_1F = Buffer.from(
  "f8183db204ffb765c7015d851c1754e4974c675b975c6738d9f6d138eb7212cf",
  "hex"
);
const KAT_ADDR_ALL_FF = Buffer.from(
  "8a86bdfd341e5811d76c35ec3b4f45045cad636db9348e1571c55e7543994274",
  "hex"
);
const KAT_ADDR_ALL_80 = Buffer.from(
  "6d8ef9804a7ffcfd4ca8a3dfb4fe15b74e34210394654784b5418370c190805b",
  "hex"
);

// Exact 5 blocked public test-vector lock_addrs matching `sol/htlc/src/constants.rs`.
const KAT_LOCK_ADDRS = Object.freeze([
  ZERO_BYTES32,
  KAT_ADDR_ALL_ZERO,
  KAT_ADDR_SEQ_00_1F,
  KAT_ADDR_ALL_FF,
  KAT_ADDR_ALL_80,
]);

// ------------------------------------------------------------------ Internal Validation Helpers

const MAX_U64 = (1n << 64n) - 1n;
const MIN_I64 = -(1n << 63n);
const MAX_I64 = (1n << 63n) - 1n;

function toBytes32(input, label) {
  if (!(input instanceof Uint8Array) || input.length !== 32) {
    throw new TypeError(`${label} must be a 32-byte Buffer or Uint8Array`);
  }
  return Buffer.from(input);
}

function toU8(value, label) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 255) {
    throw new RangeError(`${label} must be an integer in 0..255`);
  }
  return value;
}

function toU64BigInt(value, label) {
  let out;
  if (typeof value === "bigint") {
    out = value;
  } else if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    out = BigInt(value);
  } else {
    throw new TypeError(`${label} must be a non-negative BigInt or safe integer`);
  }
  if (out < 0n || out > MAX_U64) {
    throw new RangeError(`${label} out of u64 range: ${out}`);
  }
  return out;
}

function toI64BigInt(value, label) {
  let out;
  if (typeof value === "bigint") {
    out = value;
  } else if (typeof value === "number" && Number.isSafeInteger(value)) {
    out = BigInt(value);
  } else {
    throw new TypeError(`${label} must be a BigInt or safe integer`);
  }
  if (out < MIN_I64 || out > MAX_I64) {
    throw new RangeError(`${label} out of i64 range: ${out}`);
  }
  return out;
}

function isZero32(buf) {
  return crypto.timingSafeEqual(buf, ZERO_BYTES32);
}

// ------------------------------------------------------------------ Poseidon2b & KAT Guard

/**
 * Compute Parano1d's `Addr(secret)` for a 32-byte raw secret via `eth/scripts/poseidon/poseidon2b.js`.
 * @param {Buffer | Uint8Array} secret32
 * @returns {Buffer} 32-byte lock_addr
 */
function poseidon2bAddrRaw(secret32) {
  const buf = toBytes32(secret32, "secret32");
  const digest = poseidon2b.addr(buf);
  if (!(digest instanceof Buffer) || digest.length !== 32) {
    throw new Error("poseidon2b.addr returned unexpected output");
  }
  return digest;
}

/**
 * Constant-time O(1) guard matching `sol/htlc/src/constants.rs::is_public_test_vector_lock_addr`.
 * Returns `true` if `buf32` is `[0; 32]` or any of the 4 published KAT lock_addrs.
 * @param {Buffer | Uint8Array} buf32
 * @returns {boolean}
 */
function isPublicTestVectorLockAddr(buf32) {
  const b = toBytes32(buf32, "lockAddr");
  let matched = false;
  for (let i = 0; i < KAT_LOCK_ADDRS.length; i++) {
    if (crypto.timingSafeEqual(b, KAT_LOCK_ADDRS[i])) {
      matched = true;
    }
  }
  return matched;
}

// ------------------------------------------------------------------ lock_id & PDA Derivation

/**
 * Compute the exact 32-byte `lock_id` matching `sol/htlc/src/crypto.rs::compute_lock_id`.
 *
 * Preimage (160 bytes):
 * `LOCK_ID_DOMAIN (16) || sender (32) || receiver (32) || mint (32) || amount_le (8) || lock_addr (32) || timelock_le (8)`
 *
 * @param {{ sender: Buffer|Uint8Array|string, receiver: Buffer|Uint8Array|string, mint: Buffer|Uint8Array|string, amount: bigint|number, lockAddr: Buffer|Uint8Array, timelock: bigint|number }} params
 * @returns {Buffer} 32-byte SHA-256 digest
 */
function computeLockId({ sender, receiver, mint, amount, lockAddr, timelock }) {
  const senderBuf = toPubkeyBuffer(sender, "sender");
  const receiverBuf = toPubkeyBuffer(receiver, "receiver");
  const mintBuf = toPubkeyBuffer(mint, "mint");
  const lockAddrBuf = toBytes32(lockAddr, "lockAddr");
  const amountBig = toU64BigInt(amount, "amount");
  const timelockBig = toI64BigInt(timelock, "timelock");

  const preimage = Buffer.alloc(LOCK_ID_PREIMAGE_LEN);
  LOCK_ID_DOMAIN.copy(preimage, 0);
  senderBuf.copy(preimage, 16);
  receiverBuf.copy(preimage, 48);
  mintBuf.copy(preimage, 80);
  preimage.writeBigUInt64LE(amountBig, 112);
  lockAddrBuf.copy(preimage, 120);
  preimage.writeBigInt64LE(timelockBig, 152);

  return crypto.createHash("sha256").update(preimage).digest();
}

/**
 * Derive canonical escrow PDA: `findProgramAddressSync(["htlc_v1", lockId], programId)`.
 * @param {Buffer | Uint8Array | string} programId
 * @param {Buffer | Uint8Array} lockId
 * @returns {{ pubkey: Buffer, bump: number }}
 */
function deriveEscrowPda(programId, lockId) {
  const lockIdBuf = toBytes32(lockId, "lockId");
  return findProgramAddressSync([ESCROW_PDA_SEED, lockIdBuf], programId);
}

/**
 * Derive canonical SPL vault PDA: `findProgramAddressSync(["vault_v1", lockId], programId)`.
 * @param {Buffer | Uint8Array | string} programId
 * @param {Buffer | Uint8Array} lockId
 * @returns {{ pubkey: Buffer, bump: number }}
 */
function deriveVaultPda(programId, lockId) {
  const lockIdBuf = toBytes32(lockId, "lockId");
  return findProgramAddressSync([VAULT_PDA_SEED, lockIdBuf], programId);
}

// ------------------------------------------------------------------ LockAccount (228 B) Codec

/**
 * Encode a `LockAccount` into the exact 228-byte fixed-offset layout of `sol/htlc/src/state.rs`.
 * @param {{ status: number, escrowBump: number, vaultBump?: number, lockId: Buffer|Uint8Array, sender: Buffer|Uint8Array|string, receiver: Buffer|Uint8Array|string, mint: Buffer|Uint8Array|string, lockAddr: Buffer|Uint8Array, amount: bigint|number, timelock: bigint|number, rentLamports: bigint|number, revealedSecret?: Buffer|Uint8Array }} lock
 * @returns {Buffer} 228-byte Buffer
 */
function encodeLockAccount(lock) {
  if (!lock || typeof lock !== "object") {
    throw new TypeError("lock must be an object");
  }
  const status = toU8(lock.status, "status");
  if (!LOCK_STATUS_NAMES[status]) {
    throw new RangeError(`Invalid LockStatus: ${status}`);
  }
  const escrowBump = toU8(lock.escrowBump, "escrowBump");
  const vaultBump = toU8(lock.vaultBump ?? 0, "vaultBump");
  const lockId = toBytes32(lock.lockId, "lockId");
  const sender = toPubkeyBuffer(lock.sender, "sender");
  const receiver = toPubkeyBuffer(lock.receiver, "receiver");
  const mint = toPubkeyBuffer(lock.mint, "mint");
  const lockAddr = toBytes32(lock.lockAddr, "lockAddr");
  const amount = toU64BigInt(lock.amount, "amount");
  const timelock = toI64BigInt(lock.timelock, "timelock");
  const rentLamports = toU64BigInt(lock.rentLamports, "rentLamports");
  const revealedSecret =
    lock.revealedSecret === undefined
      ? Buffer.alloc(32, 0)
      : toBytes32(lock.revealedSecret, "revealedSecret");

  const out = Buffer.alloc(LOCK_ACCOUNT_SIZE);
  LOCK_ACCOUNT_MAGIC.copy(out, 0);
  out[8] = LOCK_ACCOUNT_VERSION;
  out[9] = status;
  out[10] = escrowBump;
  out[11] = vaultBump;
  lockId.copy(out, 12);
  sender.copy(out, 44);
  receiver.copy(out, 76);
  mint.copy(out, 108);
  lockAddr.copy(out, 140);
  out.writeBigUInt64LE(amount, 172);
  out.writeBigInt64LE(timelock, 180);
  out.writeBigUInt64LE(rentLamports, 188);
  revealedSecret.copy(out, 196);
  return out;
}

/**
 * Decode and strictly validate a 228-byte `LockAccount` matching `sol/htlc/src/state.rs::LockAccount::decode`.
 * @param {Buffer | Uint8Array} input
 */
function decodeLockAccount(input) {
  if (!(input instanceof Uint8Array)) {
    throw new TypeError("LockAccount data must be a Buffer or Uint8Array");
  }
  const data = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (data.length !== LOCK_ACCOUNT_SIZE) {
    throw new Error(
      `Invalid LockAccount length: expected ${LOCK_ACCOUNT_SIZE}, got ${data.length}`
    );
  }
  if (!data.subarray(0, 8).equals(LOCK_ACCOUNT_MAGIC)) {
    throw new Error("Invalid LockAccount magic header (expected N1DHTLC1)");
  }
  const version = data[8];
  if (version !== LOCK_ACCOUNT_VERSION) {
    throw new Error(`Unsupported LockAccount version: ${version}`);
  }
  const status = data[9];
  const statusName = LOCK_STATUS_NAMES[status];
  if (!statusName) {
    throw new Error(`Invalid LockAccount status: ${status}`);
  }
  const escrowBump = data[10];
  const vaultBump = data[11];
  const lockId = Buffer.from(data.subarray(12, 44));
  const sender = Buffer.from(data.subarray(44, 76));
  const receiver = Buffer.from(data.subarray(76, 108));
  const mint = Buffer.from(data.subarray(108, 140));
  const lockAddr = Buffer.from(data.subarray(140, 172));
  const amount = data.readBigUInt64LE(172);
  const timelock = data.readBigInt64LE(180);
  const rentLamports = data.readBigUInt64LE(188);
  const revealedSecret = Buffer.from(data.subarray(196, 228));

  const isNative = mint.equals(NATIVE_SOL_MINT);

  if (status !== LockStatus.Claimed && !isZero32(revealedSecret)) {
    throw new Error("Corrupt LockAccount state: non-zero revealedSecret while not Claimed");
  }
  if (isNative && vaultBump !== 0) {
    throw new Error("Corrupt LockAccount state: non-zero vaultBump for native SOL lock");
  }
  if (amount === 0n || timelock <= 0n || isZero32(lockAddr)) {
    throw new Error("Corrupt LockAccount state: invalid amount, timelock, or lockAddr");
  }

  return {
    version,
    status,
    statusName,
    escrowBump,
    vaultBump,
    lockId,
    sender,
    receiver,
    mint,
    lockAddr,
    amount,
    timelock,
    rentLamports,
    revealedSecret,
    isNative,
  };
}

// ------------------------------------------------------------------ Instruction Wire Codecs

/**
 * Encode `InitLock` instruction data (exact 113 bytes).
 */
function encodeInitLockData({ receiver, mint, lockAddr, amount, timelock }) {
  const receiverBuf = toPubkeyBuffer(receiver, "receiver");
  const mintBuf = toPubkeyBuffer(mint, "mint");
  const lockAddrBuf = toBytes32(lockAddr, "lockAddr");
  const amountBig = toU64BigInt(amount, "amount");
  const timelockBig = toI64BigInt(timelock, "timelock");

  const out = Buffer.alloc(INIT_LOCK_LEN);
  out[0] = InstructionTag.InitLock;
  receiverBuf.copy(out, 1);
  mintBuf.copy(out, 33);
  lockAddrBuf.copy(out, 65);
  out.writeBigUInt64LE(amountBig, 97);
  out.writeBigInt64LE(timelockBig, 105);
  return out;
}

/**
 * Encode `Claim` instruction data (exact 65 bytes).
 */
function encodeClaimData({ lockId, secret }) {
  const lockIdBuf = toBytes32(lockId, "lockId");
  const secretBuf = toBytes32(secret, "secret");

  const out = Buffer.alloc(CLAIM_LEN);
  out[0] = InstructionTag.Claim;
  lockIdBuf.copy(out, 1);
  secretBuf.copy(out, 33);
  return out;
}

/**
 * Encode `Refund` instruction data (exact 33 bytes).
 * Accepts `{ lockId }` or a 32-byte `Buffer`/`Uint8Array`.
 */
function encodeRefundData(arg) {
  const lockId = arg instanceof Uint8Array ? arg : arg && arg.lockId;
  const lockIdBuf = toBytes32(lockId, "lockId");

  const out = Buffer.alloc(REFUND_LEN);
  out[0] = InstructionTag.Refund;
  lockIdBuf.copy(out, 1);
  return out;
}

/**
 * Encode `Close` instruction data (exact 33 bytes).
 * Accepts `{ lockId }` or a 32-byte `Buffer`/`Uint8Array`.
 */
function encodeCloseData(arg) {
  const lockId = arg instanceof Uint8Array ? arg : arg && arg.lockId;
  const lockIdBuf = toBytes32(lockId, "lockId");

  const out = Buffer.alloc(CLOSE_LEN);
  out[0] = InstructionTag.Close;
  lockIdBuf.copy(out, 1);
  return out;
}

/**
 * Decode an HTLC instruction payload, strictly rejecting empty data, unknown tags,
 * truncated payloads, and trailing bytes.
 * @param {Buffer | Uint8Array} input
 */
function decodeInstructionData(input) {
  if (!(input instanceof Uint8Array)) {
    throw new TypeError("Instruction data must be a Buffer or Uint8Array");
  }
  const data = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (data.length === 0) {
    throw new Error("Invalid instruction data: empty buffer");
  }
  const tag = data[0];
  switch (tag) {
    case InstructionTag.InitLock:
      if (data.length !== INIT_LOCK_LEN) {
        throw new Error(
          `Invalid InitLock instruction length: expected ${INIT_LOCK_LEN}, got ${data.length}`
        );
      }
      return {
        tag,
        type: "InitLock",
        receiver: Buffer.from(data.subarray(1, 33)),
        mint: Buffer.from(data.subarray(33, 65)),
        lockAddr: Buffer.from(data.subarray(65, 97)),
        amount: data.readBigUInt64LE(97),
        timelock: data.readBigInt64LE(105),
      };
    case InstructionTag.Claim:
      if (data.length !== CLAIM_LEN) {
        throw new Error(
          `Invalid Claim instruction length: expected ${CLAIM_LEN}, got ${data.length}`
        );
      }
      return {
        tag,
        type: "Claim",
        lockId: Buffer.from(data.subarray(1, 33)),
        secret: Buffer.from(data.subarray(33, 65)),
      };
    case InstructionTag.Refund:
      if (data.length !== REFUND_LEN) {
        throw new Error(
          `Invalid Refund instruction length: expected ${REFUND_LEN}, got ${data.length}`
        );
      }
      return {
        tag,
        type: "Refund",
        lockId: Buffer.from(data.subarray(1, 33)),
      };
    case InstructionTag.Close:
      if (data.length !== CLOSE_LEN) {
        throw new Error(
          `Invalid Close instruction length: expected ${CLOSE_LEN}, got ${data.length}`
        );
      }
      return {
        tag,
        type: "Close",
        lockId: Buffer.from(data.subarray(1, 33)),
      };
    default:
      throw new Error(`Unknown HTLC instruction tag: ${tag}`);
  }
}

// ------------------------------------------------------------------ SPL Token v1 Account & Mint

function readCOptionPubkey(buf, offset, label) {
  const tag = buf.readUInt32LE(offset);
  if (tag === 0) return null;
  if (tag === 1) return Buffer.from(buf.subarray(offset + 4, offset + 36));
  throw new Error(`Invalid COption<Pubkey> tag for ${label} at offset ${offset}: ${tag}`);
}

function writeCOptionPubkey(buf, offset, value, label) {
  if (value === null || value === undefined) {
    buf.writeUInt32LE(0, offset);
    buf.fill(0, offset + 4, offset + 36);
  } else {
    const pk = toPubkeyBuffer(value, label);
    buf.writeUInt32LE(1, offset);
    pk.copy(buf, offset + 4);
  }
}

function readCOptionU64(buf, offset, label) {
  const tag = buf.readUInt32LE(offset);
  if (tag === 0) return null;
  if (tag === 1) return buf.readBigUInt64LE(offset + 4);
  throw new Error(`Invalid COption<u64> tag for ${label} at offset ${offset}: ${tag}`);
}

function writeCOptionU64(buf, offset, value, label) {
  if (value === null || value === undefined) {
    buf.writeUInt32LE(0, offset);
    buf.fill(0, offset + 4, offset + 12);
  } else {
    buf.writeUInt32LE(1, offset);
    buf.writeBigUInt64LE(toU64BigInt(value, label), offset + 4);
  }
}

/**
 * Parse an exact 165-byte SPL Token v1 `Account` matching `sol/htlc/src/spl.rs`.
 * Rejects non-165-byte buffers (including Token-2022 extension trailers), invalid COption tags,
 * and invalid AccountState values.
 * @param {Buffer | Uint8Array} input
 */
function parseSplTokenAccount(input) {
  if (!(input instanceof Uint8Array)) {
    throw new TypeError("SPL token account data must be a Buffer or Uint8Array");
  }
  const data = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (data.length !== SPL_TOKEN_ACCOUNT_SIZE) {
    throw new Error(
      `Invalid SPL Token v1 Account length: expected ${SPL_TOKEN_ACCOUNT_SIZE}, got ${data.length}`
    );
  }

  const mint = Buffer.from(data.subarray(0, 32));
  const owner = Buffer.from(data.subarray(32, 64));
  const amount = data.readBigUInt64LE(64);
  const delegate = readCOptionPubkey(data, 72, "delegate");
  const state = data[108];
  const stateName = SPL_ACCOUNT_STATE_NAMES[state];
  if (!stateName) {
    throw new Error(`Invalid SPL Token AccountState: ${state}`);
  }
  const isNative = readCOptionU64(data, 109, "isNative");
  const delegatedAmount = data.readBigUInt64LE(121);
  const closeAuthority = readCOptionPubkey(data, 129, "closeAuthority");

  return {
    mint,
    owner,
    amount,
    delegate,
    state,
    stateName,
    isFrozen: state === SplAccountState.Frozen,
    isInitialized: state !== SplAccountState.Uninitialized,
    isNative,
    delegatedAmount,
    closeAuthority,
  };
}

/**
 * Encode an SPL Token v1 `Account` into the canonical 165-byte layout (for tests & tooling).
 */
function encodeSplTokenAccount(view) {
  if (!view || typeof view !== "object") {
    throw new TypeError("SPL token account view must be an object");
  }
  const state = toU8(view.state ?? SplAccountState.Initialized, "state");
  if (!SPL_ACCOUNT_STATE_NAMES[state]) {
    throw new RangeError(`Invalid SPL Token AccountState: ${state}`);
  }

  const out = Buffer.alloc(SPL_TOKEN_ACCOUNT_SIZE);
  toPubkeyBuffer(view.mint, "mint").copy(out, 0);
  toPubkeyBuffer(view.owner, "owner").copy(out, 32);
  out.writeBigUInt64LE(toU64BigInt(view.amount ?? 0n, "amount"), 64);
  writeCOptionPubkey(out, 72, view.delegate ?? null, "delegate");
  out[108] = state;
  writeCOptionU64(out, 109, view.isNative ?? null, "isNative");
  out.writeBigUInt64LE(toU64BigInt(view.delegatedAmount ?? 0n, "delegatedAmount"), 121);
  writeCOptionPubkey(out, 129, view.closeAuthority ?? null, "closeAuthority");
  return out;
}

/**
 * Parse an exact 82-byte SPL Token v1 `Mint` matching `sol/htlc/src/spl.rs`.
 * @param {Buffer | Uint8Array} input
 */
function parseSplMint(input) {
  if (!(input instanceof Uint8Array)) {
    throw new TypeError("SPL mint data must be a Buffer or Uint8Array");
  }
  const data = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (data.length !== SPL_MINT_SIZE) {
    throw new Error(
      `Invalid SPL Token v1 Mint length: expected ${SPL_MINT_SIZE}, got ${data.length}`
    );
  }

  const mintAuthority = readCOptionPubkey(data, 0, "mintAuthority");
  const supply = data.readBigUInt64LE(36);
  const decimals = data[44];
  const initByte = data[45];
  if (initByte !== 0 && initByte !== 1) {
    throw new Error(`Invalid SPL Mint isInitialized byte: ${initByte}`);
  }
  const isInitialized = initByte === 1;
  const freezeAuthority = readCOptionPubkey(data, 46, "freezeAuthority");

  return {
    mintAuthority,
    supply,
    decimals,
    isInitialized,
    freezeAuthority,
  };
}

/**
 * Encode an SPL Token v1 `Mint` into the canonical 82-byte layout (for tests & tooling).
 */
function encodeSplMint(view) {
  if (!view || typeof view !== "object") {
    throw new TypeError("SPL mint view must be an object");
  }
  const out = Buffer.alloc(SPL_MINT_SIZE);
  writeCOptionPubkey(out, 0, view.mintAuthority ?? null, "mintAuthority");
  out.writeBigUInt64LE(toU64BigInt(view.supply ?? 0n, "supply"), 36);
  out[44] = toU8(view.decimals ?? 6, "decimals");
  out[45] = view.isInitialized === false ? 0 : 1;
  writeCOptionPubkey(out, 46, view.freezeAuthority ?? null, "freezeAuthority");
  return out;
}

// ------------------------------------------------------------------ BPF Loader Upgradeable Codecs

/**
 * Parse a 36-byte `UpgradeableLoaderState::Program` account:
 * `[0..4]` tag u32 LE == `2` | `[4..36]` `programDataAddress` (32 B).
 * @param {Buffer | Uint8Array} input
 */
function parseUpgradeableLoaderProgram(input) {
  if (!(input instanceof Uint8Array)) {
    throw new TypeError("Program account data must be a Buffer or Uint8Array");
  }
  const data = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (data.length !== UPGRADEABLE_PROGRAM_SIZE) {
    throw new Error(
      `Invalid UpgradeableLoader Program length: expected ${UPGRADEABLE_PROGRAM_SIZE}, got ${data.length}`
    );
  }
  const tag = data.readUInt32LE(0);
  if (tag !== UPGRADEABLE_TAG_PROGRAM) {
    throw new Error(
      `Invalid UpgradeableLoader Program tag: expected ${UPGRADEABLE_TAG_PROGRAM}, got ${tag}`
    );
  }
  const programDataAddress = Buffer.from(data.subarray(4, 36));
  return {
    tag,
    programDataAddress,
    programDataAddressB58: encodePubkey(programDataAddress),
  };
}

/**
 * Encode a 36-byte `UpgradeableLoaderState::Program` account (for tests & tooling).
 */
function encodeUpgradeableLoaderProgram(programDataAddress) {
  const out = Buffer.alloc(UPGRADEABLE_PROGRAM_SIZE);
  out.writeUInt32LE(UPGRADEABLE_TAG_PROGRAM, 0);
  toPubkeyBuffer(programDataAddress, "programDataAddress").copy(out, 4);
  return out;
}

/**
 * Parse a `>= 45`-byte `UpgradeableLoaderState::ProgramData` account:
 * - `[0..4]` tag u32 LE == `3`
 * - `[4..12]` `slot` (u64 LE)
 * - `[12]` `upgradeAuthorityOption` (`0` = None / immutable, `1` = Some(Pubkey))
 * - `[13..45]` `upgradeAuthority` (32 B when option === 1)
 * @param {Buffer | Uint8Array} input
 */
function parseUpgradeableLoaderProgramData(input) {
  if (!(input instanceof Uint8Array)) {
    throw new TypeError("ProgramData account data must be a Buffer or Uint8Array");
  }
  const data = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (data.length < UPGRADEABLE_PROGRAMDATA_HEADER_SIZE) {
    throw new Error(
      `Invalid UpgradeableLoader ProgramData length: expected >= ${UPGRADEABLE_PROGRAMDATA_HEADER_SIZE}, got ${data.length}`
    );
  }
  const tag = data.readUInt32LE(0);
  if (tag !== UPGRADEABLE_TAG_PROGRAMDATA) {
    throw new Error(
      `Invalid UpgradeableLoader ProgramData tag: expected ${UPGRADEABLE_TAG_PROGRAMDATA}, got ${tag}`
    );
  }
  const slot = data.readBigUInt64LE(4);
  const upgradeAuthorityOption = data[12];
  if (upgradeAuthorityOption !== 0 && upgradeAuthorityOption !== 1) {
    throw new Error(
      `Invalid UpgradeableLoader ProgramData upgradeAuthorityOption: ${upgradeAuthorityOption}`
    );
  }
  const upgradeAuthority =
    upgradeAuthorityOption === 1 ? Buffer.from(data.subarray(13, 45)) : null;

  return {
    tag,
    slot,
    upgradeAuthorityOption,
    upgradeAuthority,
    upgradeAuthorityB58: upgradeAuthority ? encodePubkey(upgradeAuthority) : null,
    immutable: upgradeAuthorityOption === 0,
  };
}

/**
 * Encode a `UpgradeableLoaderState::ProgramData` account (for tests & tooling).
 */
function encodeUpgradeableLoaderProgramData({ slot = 1n, upgradeAuthority = null, elfBytes } = {}) {
  const trailer =
    elfBytes === undefined
      ? Buffer.alloc(0)
      : elfBytes instanceof Uint8Array
        ? Buffer.from(elfBytes)
        : (() => {
            throw new TypeError("elfBytes must be a Buffer or Uint8Array");
          })();
  const out = Buffer.alloc(UPGRADEABLE_PROGRAMDATA_HEADER_SIZE + trailer.length);
  out.writeUInt32LE(UPGRADEABLE_TAG_PROGRAMDATA, 0);
  out.writeBigUInt64LE(toU64BigInt(slot, "slot"), 4);
  if (upgradeAuthority === null || upgradeAuthority === undefined) {
    out[12] = 0;
  } else {
    out[12] = 1;
    toPubkeyBuffer(upgradeAuthority, "upgradeAuthority").copy(out, 13);
  }
  if (trailer.length > 0) {
    trailer.copy(out, UPGRADEABLE_PROGRAMDATA_HEADER_SIZE);
  }
  return out;
}

module.exports = {
  // Pinned IDs (32-byte Buffers + Base58 strings)
  SYSTEM_PROGRAM_ID,
  NATIVE_SOL_MINT,
  SPL_TOKEN_PROGRAM_ID,
  SPL_TOKEN_2022_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  COMPUTE_BUDGET_PROGRAM_ID,
  BPF_LOADER_UPGRADEABLE_ID,
  MAINNET_USDT_MINT,
  MAINNET_USDC_MINT,
  DEVNET_USDC_MINT,

  SYSTEM_PROGRAM_ID_B58,
  NATIVE_SOL_MINT_B58,
  SPL_TOKEN_PROGRAM_ID_B58,
  SPL_TOKEN_2022_PROGRAM_ID_B58,
  ASSOCIATED_TOKEN_PROGRAM_ID_B58,
  COMPUTE_BUDGET_PROGRAM_ID_B58,
  BPF_LOADER_UPGRADEABLE_ID_B58,
  MAINNET_USDT_MINT_B58,
  MAINNET_USDC_MINT_B58,
  DEVNET_USDC_MINT_B58,

  MAINNET_HTLC_PROGRAM_ID,
  MAINNET_HTLC_PROGRAM_ID_B58,

  MAINNET_GENESIS_HASH,
  DEVNET_GENESIS_HASH,

  // Compute, rent, size, domain constants
  RECOMMENDED_CLAIM_COMPUTE_UNITS,
  MIN_CLAIM_COMPUTE_UNITS,
  SOLANA_RENT_EXEMPT_ZERO_BYTES,
  LOCK_ACCOUNT_SIZE,
  ESCROW_RENT_LAMPORTS,
  VAULT_RENT_LAMPORTS,
  LOCK_ACCOUNT_MAGIC,
  LOCK_ACCOUNT_VERSION,
  LOCK_ID_DOMAIN,
  LOCK_ID_PREIMAGE_LEN,
  ESCROW_PDA_SEED,
  VAULT_PDA_SEED,
  SPL_TOKEN_ACCOUNT_SIZE,
  SPL_MINT_SIZE,
  UPGRADEABLE_PROGRAM_SIZE,
  UPGRADEABLE_PROGRAMDATA_HEADER_SIZE,
  INIT_LOCK_LEN,
  CLAIM_LEN,
  REFUND_LEN,
  CLOSE_LEN,

  // Enums
  LockStatus,
  LOCK_STATUS_NAMES,
  SplAccountState,
  SPL_ACCOUNT_STATE_NAMES,
  InstructionTag,

  // KAT guard
  KAT_ADDR_ALL_ZERO,
  KAT_ADDR_SEQ_00_1F,
  KAT_ADDR_ALL_FF,
  KAT_ADDR_ALL_80,
  KAT_LOCK_ADDRS,
  isPublicTestVectorLockAddr,
  poseidon2bAddrRaw,

  // Lock ID & PDAs
  computeLockId,
  deriveEscrowPda,
  deriveVaultPda,

  // LockAccount & Instruction codecs
  encodeLockAccount,
  decodeLockAccount,
  encodeInitLockData,
  encodeClaimData,
  encodeRefundData,
  encodeCloseData,
  decodeInstructionData,

  // SPL Token v1 & Upgradeable Loader codecs
  parseSplTokenAccount,
  encodeSplTokenAccount,
  parseSplMint,
  encodeSplMint,
  parseUpgradeableLoaderProgram,
  encodeUpgradeableLoaderProgram,
  parseUpgradeableLoaderProgramData,
  encodeUpgradeableLoaderProgramData,

  // Shared helpers
  toBytes32,
  toU64BigInt,
  toI64BigInt,
};
