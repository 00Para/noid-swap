"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");

const sol = require("../src/index");
const live = require("../scripts/live");

const {
  DEVNET_GENESIS_HASH,
  DEVNET_USDC_MINT,
  DEVNET_USDC_MINT_B58,
  ESCROW_RENT_LAMPORTS,
  LOCK_ACCOUNT_SIZE,
  LockStatus,
  MAINNET_GENESIS_HASH,
  MAINNET_USDC_MINT,
  MAINNET_USDC_MINT_B58,
  MAINNET_USDT_MINT,
  MAINNET_USDT_MINT_B58,
  NATIVE_SOL_MINT,
  NATIVE_SOL_MINT_B58,
  SOLANA_RENT_EXEMPT_ZERO_BYTES,
  SPL_TOKEN_ACCOUNT_SIZE,
  SPL_TOKEN_PROGRAM_ID_B58,
  SYSTEM_PROGRAM_ID_B58,
  SplAccountState,
  VAULT_RENT_LAMPORTS,
  computeLockId,
  deriveEscrowPda,
  deriveVaultPda,
  encodeLockAccount,
  encodePubkey,
  encodeSplMint,
  encodeSplTokenAccount,
  findAssociatedTokenAddressSync,
  keypairFromSeed,
  poseidon2bAddrRaw,
} = sol;

const RPC_A = "https://rpc-a.deposit-plan.mock";
const RPC_B = "https://rpc-b.deposit-plan.mock";

const BOB_KP = keypairFromSeed(Buffer.alloc(32, 0x41));
const ALICE_KP = keypairFromSeed(Buffer.alloc(32, 0x42));
const PROG_KP = keypairFromSeed(Buffer.alloc(32, 0x43));
const FREEZE_KP = keypairFromSeed(Buffer.alloc(32, 0x44));
const ALT_KP = keypairFromSeed(Buffer.alloc(32, 0x45));

const BOB_B58 = encodePubkey(BOB_KP.publicKey32);
const ALICE_B58 = encodePubkey(ALICE_KP.publicKey32);
const PROG_B58 = encodePubkey(PROG_KP.publicKey32);
const ALT_B58 = encodePubkey(ALT_KP.publicKey32);

const NON_KAT_SECRET = Buffer.from(
  "9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d1e0f9a8b",
  "hex"
);
const LOCK_ADDR_BUF = poseidon2bAddrRaw(NON_KAT_SECRET);
const LOCK_ADDR_HEX = LOCK_ADDR_BUF.toString("hex");
const TIMELOCK = 1_900_000_000n;

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "no1d-sol-deposit-plan-"));
}

function makeCaptureStream() {
  const chunks = [];
  return {
    write(s) {
      chunks.push(String(s));
    },
    text() {
      return chunks.join("");
    },
  };
}

function sumBreakdown(plan) {
  return plan.breakdown.reduce((acc, item) => acc + BigInt(item.lamports), 0n);
}

function writeSwapFile(
  dir,
  name,
  {
    role = "bob",
    phase = "noid_funded",
    profile = "sol-devnet",
    asset = "sol",
    amountUnits = "500000000",
    timelock = Number(TIMELOCK),
    includeSolKey = false,
    includeSealedSecrets = true,
  } = {}
) {
  const mintMap = {
    "sol-devnet": { sol: NATIVE_SOL_MINT_B58, usdc: DEVNET_USDC_MINT_B58 },
    "sol-rehearsal": { sol: NATIVE_SOL_MINT_B58, usdc: DEVNET_USDC_MINT_B58 },
    "sol-mainnet": {
      sol: NATIVE_SOL_MINT_B58,
      usdc: MAINNET_USDC_MINT_B58,
      usdt: MAINNET_USDT_MINT_B58,
    },
  };
  const obj = {
    version: 1,
    chain: "solana",
    role,
    phase,
    public: {
      contract_version: 2,
      contract_root: "aa".repeat(32),
      claim_authority: "bb".repeat(32),
      hashlock: LOCK_ADDR_HEX,
      alice_noid: "o1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq234567",
      bob_noid: "o1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq765432",
      amount_micronoid: "50000000",
      max_fee_micronoid: "10000",
      h_create: 1000,
      deadline_height: 2000,
      lock_by_height: 1500,
      w_a_s: 3600,
      sol: {
        profile,
        asset,
        mint: mintMap[profile][asset],
        amount_units: String(amountUnits),
        program_id: PROG_B58,
        alice_receiver: ALICE_B58,
        bob_sender: BOB_B58,
        timelock,
      },
    },
  };
  if (includeSolKey) {
    obj.sol_key = {
      pubkey: role === "bob" ? BOB_B58 : ALICE_B58,
      sealed: "SUPER_SECRET_SEALED_SOL_KEY_DO_NOT_LEAK",
    };
  }
  if (includeSealedSecrets) {
    obj.sealed_secret = "SUPER_SECRET_SEALED_PREIMAGE_DO_NOT_LEAK";
    obj.revealed_secret_hex = NON_KAT_SECRET.toString("hex");
  }
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600 });
  return file;
}

function accountResp(ownerB58, dataBuf, { lamports = 2_039_280, executable = false } = {}) {
  return {
    context: { slot: 310_000_000 },
    value: {
      owner: ownerB58,
      executable,
      lamports: typeof lamports === "bigint" ? Number(lamports) : lamports,
      data: [dataBuf.toString("base64"), "base64"],
      rentEpoch: 0,
    },
  };
}

class MockDepositCluster {
  constructor({ cluster = "devnet", rpcA = RPC_A, rpcB = RPC_B, rentA = null, rentB = null } = {}) {
    this.cluster = cluster;
    this.rpcA = rpcA;
    this.rpcB = rpcB;
    const expectedGenesis = cluster === "mainnet-beta" ? MAINNET_GENESIS_HASH : DEVNET_GENESIS_HASH;
    this.genesisHash = { [rpcA]: expectedGenesis, [rpcB]: expectedGenesis };
    this.slot = { [rpcA]: 310_000_000, [rpcB]: 310_000_000 };
    const defaultRent = {
      0: Number(SOLANA_RENT_EXEMPT_ZERO_BYTES),
      [SPL_TOKEN_ACCOUNT_SIZE]: Number(VAULT_RENT_LAMPORTS),
      [LOCK_ACCOUNT_SIZE]: Number(ESCROW_RENT_LAMPORTS),
    };
    this.rentA = new Map(Object.entries({ ...defaultRent, ...(rentA || {}) }).map(([k, v]) => [Number(k), Number(v)]));
    this.rentB = new Map(Object.entries({ ...defaultRent, ...(rentB || {}) }).map(([k, v]) => [Number(k), Number(v)]));
    this.balancesA = new Map();
    this.balancesB = new Map();
    this.accountsA = new Map();
    this.accountsB = new Map();
    this.priorityFees = [{ slot: 310_000_000, prioritizationFee: 1_000 }];
    this.calls = [];

    const mintData = encodeSplMint({
      decimals: 6,
      isInitialized: true,
      freezeAuthority: FREEZE_KP.publicKey32,
    });
    this.setAccount(DEVNET_USDC_MINT_B58, SPL_TOKEN_PROGRAM_ID_B58, mintData, { lamports: 1_461_600 });
    this.setAccount(MAINNET_USDC_MINT_B58, SPL_TOKEN_PROGRAM_ID_B58, mintData, { lamports: 1_461_600 });
    this.setAccount(MAINNET_USDT_MINT_B58, SPL_TOKEN_PROGRAM_ID_B58, mintData, { lamports: 1_461_600 });
  }

  setBalance(pk, lamports) {
    const n = typeof lamports === "bigint" ? Number(lamports) : lamports;
    this.balancesA.set(pk, n);
    this.balancesB.set(pk, n);
  }

  setAccount(pk, ownerB58, dataBuf, opts = {}) {
    const resp = accountResp(ownerB58, dataBuf, opts);
    this.accountsA.set(pk, resp);
    this.accountsB.set(pk, resp);
  }

  setSplAta(ataB58, { mint, owner, amount, state = SplAccountState.Initialized }) {
    const buf = encodeSplTokenAccount({ mint, owner, amount, state, closeAuthority: null });
    this.setAccount(ataB58, SPL_TOKEN_PROGRAM_ID_B58, buf, { lamports: Number(VAULT_RENT_LAMPORTS) });
  }

  setOpenEscrow({ asset = "sol", amount = 500_000_000n, timelock = TIMELOCK }) {
    const mintBuf =
      asset === "sol"
        ? NATIVE_SOL_MINT
        : asset === "usdc"
          ? this.cluster === "mainnet-beta"
            ? MAINNET_USDC_MINT
            : DEVNET_USDC_MINT
          : MAINNET_USDT_MINT;
    const lockId = computeLockId({
      sender: BOB_KP.publicKey32,
      receiver: ALICE_KP.publicKey32,
      mint: mintBuf,
      amount,
      lockAddr: LOCK_ADDR_BUF,
      timelock,
    });
    const { pubkey: escrowPda, bump: escrowBump } = deriveEscrowPda(PROG_KP.publicKey32, lockId);
    const vaultBump = asset === "sol" ? 0 : deriveVaultPda(PROG_KP.publicKey32, lockId).bump;
    const lockData = encodeLockAccount({
      status: LockStatus.Open,
      escrowBump,
      vaultBump,
      lockId,
      sender: BOB_KP.publicKey32,
      receiver: ALICE_KP.publicKey32,
      mint: mintBuf,
      lockAddr: LOCK_ADDR_BUF,
      amount,
      timelock,
      rentLamports: ESCROW_RENT_LAMPORTS,
      revealedSecret: Buffer.alloc(32, 0),
    });
    const escrowB58 = encodePubkey(escrowPda);
    this.setAccount(escrowB58, PROG_B58, lockData, {
      lamports: asset === "sol" ? amount + ESCROW_RENT_LAMPORTS : ESCROW_RENT_LAMPORTS,
    });
    return { lockId, escrowB58 };
  }

  handleRpc(url, req) {
    this.calls.push({ url, method: req.method, params: req.params });
    const isA = url === this.rpcA;
    switch (req.method) {
      case "getGenesisHash":
        return { result: this.genesisHash[url] };
      case "getSlot":
        return { result: this.slot[url] };
      case "getBalance": {
        const pk = req.params[0];
        const map = isA ? this.balancesA : this.balancesB;
        return { result: { context: { slot: this.slot[url] }, value: map.has(pk) ? map.get(pk) : 0 } };
      }
      case "getMinimumBalanceForRentExemption": {
        const len = req.params[0];
        const map = isA ? this.rentA : this.rentB;
        return { result: map.has(len) ? map.get(len) : Number(SOLANA_RENT_EXEMPT_ZERO_BYTES) };
      }
      case "getAccountInfo": {
        const pk = req.params[0];
        const map = isA ? this.accountsA : this.accountsB;
        return { result: map.has(pk) ? map.get(pk) : { context: { slot: this.slot[url] }, value: null } };
      }
      case "getRecentPrioritizationFees":
        return { result: this.priorityFees };
      default:
        return { error: { code: -32601, message: `unexpected RPC method ${req.method}` } };
    }
  }

  fetchFn() {
    return async (url, init) => {
      const req = JSON.parse(init.body);
      const out = this.handleRpc(url, req);
      return {
        ok: true,
        status: 200,
        json: async () => ({ jsonrpc: "2.0", id: req.id, ...out }),
      };
    };
  }
}

// ================================================================== Pure BigInt Unit Tests

test("01. computeDepositPlan — Bob SOL: underfunded vs exact vs overfunded vs already locked", () => {
  const swapAmount = 500_000_000n; // 0.5 SOL
  const escrowRent = ESCROW_RENT_LAMPORTS; // 2_478_240n
  const zeroByteRent = SOLANA_RENT_EXEMPT_ZERO_BYTES; // 890_880n
  const txFee = live.estimateTxFeeLamports(live.DEFAULT_LOCK_CU_ESTIMATE, 1_000n, 1); // 5_203n
  const expectedReq = swapAmount + escrowRent + txFee + zeroByteRent;

  // Underfunded by 1 lamport
  const under = live.computeDepositPlan({
    role: "bob",
    asset: "sol",
    cluster: "devnet",
    depositAddress: BOB_B58,
    swapAmountUnits: swapAmount,
    solBalanceLamports: expectedReq - 1n,
    zeroByteRent,
    escrowRent,
    ataRent: VAULT_RENT_LAMPORTS,
    txFeeLamports: txFee,
    checkedAt: "2026-12-06T12:00:00.000Z",
  });
  assert.equal(under.ready, false);
  assert.equal(under.sol_required_lamports, expectedReq.toString());
  assert.equal(under.sol_balance_lamports, (expectedReq - 1n).toString());
  assert.equal(under.sol_shortfall_lamports, "1");
  assert.equal(under.token_required_units, "0");
  assert.equal(under.token_shortfall_units, "0");
  assert.equal(under.breakdown.length, 4);
  assert.equal(sumBreakdown(under), expectedReq);
  assert.equal(under.deposit_address, BOB_B58);
  assert.equal(under.asset, "sol");
  assert.equal(under.role, "bob");
  assert.equal(under.cluster, "devnet");
  assert.equal(under.checked_at, "2026-12-06T12:00:00.000Z");

  // Exact match
  const exact = live.computeDepositPlan({
    role: "bob",
    asset: "sol",
    cluster: "devnet",
    depositAddress: BOB_B58,
    swapAmountUnits: swapAmount,
    solBalanceLamports: expectedReq,
    zeroByteRent,
    escrowRent,
    ataRent: VAULT_RENT_LAMPORTS,
    txFeeLamports: txFee,
  });
  assert.equal(exact.ready, true);
  assert.equal(exact.sol_shortfall_lamports, "0");
  assert.equal(exact.sol_required_lamports, expectedReq.toString());
  assert.equal(sumBreakdown(exact), expectedReq);

  // Overfunded
  const over = live.computeDepositPlan({
    role: "bob",
    asset: "sol",
    cluster: "devnet",
    depositAddress: BOB_B58,
    swapAmountUnits: swapAmount,
    solBalanceLamports: expectedReq + 25_000_000n,
    zeroByteRent,
    escrowRent,
    ataRent: VAULT_RENT_LAMPORTS,
    txFeeLamports: txFee,
  });
  assert.equal(over.ready, true);
  assert.equal(over.sol_shortfall_lamports, "0");

  // Already locked on-chain -> ready with 0 shortfall
  const locked = live.computeDepositPlan({
    role: "bob",
    asset: "sol",
    cluster: "devnet",
    depositAddress: BOB_B58,
    swapAmountUnits: swapAmount,
    solBalanceLamports: 0n,
    escrowAlreadyLocked: true,
    escrowStatus: "Open",
    zeroByteRent,
    escrowRent,
    ataRent: VAULT_RENT_LAMPORTS,
    txFeeLamports: txFee,
  });
  assert.equal(locked.ready, true);
  assert.equal(locked.escrow_already_locked, true);
  assert.equal(locked.sol_required_lamports, "0");
  assert.equal(locked.sol_shortfall_lamports, "0");
});

test("02. computeDepositPlan — Bob USDC: missing SOL rent vs missing USDC vs frozen ATA vs ready", () => {
  const swapUsdc = 100_000_000n; // 100 USDC
  const escrowRent = ESCROW_RENT_LAMPORTS;
  const ataRent = VAULT_RENT_LAMPORTS;
  const zeroByteRent = SOLANA_RENT_EXEMPT_ZERO_BYTES;
  const txFee = 5_203n;
  const expectedSol = escrowRent + ataRent + txFee + zeroByteRent;

  // Missing SOL rent (has full USDC)
  const missSol = live.computeDepositPlan({
    role: "bob",
    asset: "usdc",
    cluster: "devnet",
    depositAddress: BOB_B58,
    swapAmountUnits: swapUsdc,
    solBalanceLamports: 1_000_000n,
    tokenBalanceUnits: swapUsdc,
    ataExists: true,
    zeroByteRent,
    escrowRent,
    ataRent,
    txFeeLamports: txFee,
  });
  assert.equal(missSol.ready, false);
  assert.equal(missSol.sol_required_lamports, expectedSol.toString());
  assert.equal(missSol.sol_shortfall_lamports, (expectedSol - 1_000_000n).toString());
  assert.equal(missSol.token_required_units, swapUsdc.toString());
  assert.equal(missSol.token_shortfall_units, "0");
  assert.equal(sumBreakdown(missSol), expectedSol);

  // Missing USDC (has full SOL rent)
  const missToken = live.computeDepositPlan({
    role: "bob",
    asset: "usdc",
    cluster: "devnet",
    depositAddress: BOB_B58,
    swapAmountUnits: swapUsdc,
    solBalanceLamports: expectedSol,
    tokenBalanceUnits: 40_000_000n,
    ataExists: true,
    zeroByteRent,
    escrowRent,
    ataRent,
    txFeeLamports: txFee,
  });
  assert.equal(missToken.ready, false);
  assert.equal(missToken.sol_shortfall_lamports, "0");
  assert.equal(missToken.token_shortfall_units, "60000000");
  assert.equal(missToken.token_shortfall, "60.000000");

  // Ready (exact SOL + exact USDC)
  const ready = live.computeDepositPlan({
    role: "bob",
    asset: "usdc",
    cluster: "devnet",
    depositAddress: BOB_B58,
    swapAmountUnits: swapUsdc,
    solBalanceLamports: expectedSol,
    tokenBalanceUnits: swapUsdc,
    ataExists: true,
    zeroByteRent,
    escrowRent,
    ataRent,
    txFeeLamports: txFee,
  });
  assert.equal(ready.ready, true);
  assert.equal(ready.sol_shortfall_lamports, "0");
  assert.equal(ready.token_shortfall_units, "0");

  // Frozen ATA -> NOT ready even with full balances
  const frozen = live.computeDepositPlan({
    role: "bob",
    asset: "usdc",
    cluster: "devnet",
    depositAddress: BOB_B58,
    swapAmountUnits: swapUsdc,
    solBalanceLamports: expectedSol + 1_000_000n,
    tokenBalanceUnits: swapUsdc,
    ataExists: true,
    ataFrozen: true,
    zeroByteRent,
    escrowRent,
    ataRent,
    txFeeLamports: txFee,
  });
  assert.equal(frozen.ready, false);
  assert.equal(frozen.ata_frozen, true);
});

test("03. computeDepositPlan — Alice SOL: fee + zeroByteRent before claim (even when escrow is locked)", () => {
  const zeroByteRent = SOLANA_RENT_EXEMPT_ZERO_BYTES;
  const txFee = live.estimateTxFeeLamports(live.DEFAULT_COMPUTE_UNITS, 1_000n, 1); // 5_700n
  const expectedSol = txFee + zeroByteRent;

  const under = live.computeDepositPlan({
    role: "alice",
    asset: "sol",
    cluster: "devnet",
    depositAddress: ALICE_B58,
    swapAmountUnits: 500_000_000n,
    solBalanceLamports: 0n,
    escrowAlreadyLocked: true,
    zeroByteRent,
    escrowRent: ESCROW_RENT_LAMPORTS,
    ataRent: VAULT_RENT_LAMPORTS,
    txFeeLamports: txFee,
  });
  assert.equal(under.ready, false);
  assert.equal(under.sol_required_lamports, expectedSol.toString());
  assert.equal(under.sol_shortfall_lamports, expectedSol.toString());
  assert.equal(under.token_required_units, "0");
  assert.equal(sumBreakdown(under), expectedSol);

  const exact = live.computeDepositPlan({
    role: "alice",
    asset: "sol",
    cluster: "devnet",
    depositAddress: ALICE_B58,
    swapAmountUnits: 500_000_000n,
    solBalanceLamports: expectedSol,
    escrowAlreadyLocked: true,
    zeroByteRent,
    escrowRent: ESCROW_RENT_LAMPORTS,
    ataRent: VAULT_RENT_LAMPORTS,
    txFeeLamports: txFee,
  });
  assert.equal(exact.ready, true);
  assert.equal(exact.sol_shortfall_lamports, "0");
});

test("04. computeDepositPlan — Alice USDC: missing ATA vs existing ATA", () => {
  const zeroByteRent = SOLANA_RENT_EXEMPT_ZERO_BYTES;
  const ataRent = VAULT_RENT_LAMPORTS;
  const txFee = 5_700n;

  const missingAtaReq = ataRent + txFee + zeroByteRent;
  const missingAta = live.computeDepositPlan({
    role: "alice",
    asset: "usdc",
    cluster: "devnet",
    depositAddress: ALICE_B58,
    swapAmountUnits: 100_000_000n,
    solBalanceLamports: txFee + zeroByteRent, // enough without ATA rent, NOT enough with missing ATA!
    ataExists: false,
    zeroByteRent,
    escrowRent: ESCROW_RENT_LAMPORTS,
    ataRent,
    txFeeLamports: txFee,
  });
  assert.equal(missingAta.ready, false);
  assert.equal(missingAta.ata_exists, false);
  assert.equal(missingAta.sol_required_lamports, missingAtaReq.toString());
  assert.equal(missingAta.sol_shortfall_lamports, ataRent.toString());
  assert.equal(missingAta.token_required_units, "0");
  assert.equal(missingAta.breakdown.length, 3);
  assert.equal(sumBreakdown(missingAta), missingAtaReq);

  const existingAtaReq = txFee + zeroByteRent;
  const existingAta = live.computeDepositPlan({
    role: "alice",
    asset: "usdc",
    cluster: "devnet",
    depositAddress: ALICE_B58,
    swapAmountUnits: 100_000_000n,
    solBalanceLamports: existingAtaReq,
    ataExists: true,
    zeroByteRent,
    escrowRent: ESCROW_RENT_LAMPORTS,
    ataRent,
    txFeeLamports: txFee,
  });
  assert.equal(existingAta.ready, true);
  assert.equal(existingAta.ata_exists, true);
  assert.equal(existingAta.sol_required_lamports, existingAtaReq.toString());
  assert.equal(existingAta.sol_shortfall_lamports, "0");
  assert.equal(existingAta.breakdown.length, 2);
  assert.equal(sumBreakdown(existingAta), existingAtaReq);
});

test("05. computeDepositPlan — exact BigInt precision above MAX_SAFE_INTEGER and SIMD-0437 dynamic rent", () => {
  const hugeAmount = 10_000_000_000_000_001n; // > Number.MAX_SAFE_INTEGER (9_007_199_254_740_991)
  const simdZeroByte = 400_000n;
  const simdEscrow = 916_700n;
  const txFee = 5_203n;
  const expected = hugeAmount + simdEscrow + txFee + simdZeroByte;

  const res = live.computeDepositPlan({
    role: "bob",
    asset: "sol",
    cluster: "devnet",
    depositAddress: BOB_B58,
    swapAmountUnits: hugeAmount,
    solBalanceLamports: expected - 3n,
    zeroByteRent: simdZeroByte,
    escrowRent: simdEscrow,
    ataRent: 900_000n,
    txFeeLamports: txFee,
  });
  assert.equal(res.ready, false);
  assert.equal(res.sol_required_lamports, expected.toString());
  assert.equal(res.sol_shortfall_lamports, "3");
  assert.equal(sumBreakdown(res), expected);
});

// ================================================================== Dual-RPC CLI & Mock HTTP E2E Tests

test("06. live.js deposit-plan — Bob USDC via dual-RPC mock (zero private keys, conservative max rent, secret-free output)", async () => {
  const dir = makeTmpDir();
  try {
    // No sol_key at all, yet sealed_secret is present in file — deposit-plan must NEVER need private keys or leak secrets!
    const swapPath = writeSwapFile(dir, "bob-usdc.sol.json", {
      role: "bob",
      asset: "usdc",
      amountUnits: "25000000", // 25 USDC
      includeSolKey: false,
      includeSealedSecrets: true,
    });

    // Dual RPCs return slightly different rent values -> client must take conservative MAX!
    const mock = new MockDepositCluster({
      cluster: "devnet",
      rentA: { 0: 890_880, 165: 2_039_280, 228: 2_478_240 },
      rentB: { 0: 895_000, 165: 2_050_000, 228: 2_500_000 },
    });
    const bobAta = encodePubkey(findAssociatedTokenAddressSync(BOB_KP.publicKey32, DEVNET_USDC_MINT).pubkey);
    mock.setSplAta(bobAta, { mint: DEVNET_USDC_MINT, owner: BOB_KP.publicKey32, amount: 25_000_000n });
    mock.setBalance(BOB_B58, 1_000_000n);

    const stdout = makeCaptureStream();
    const res = await live.runCli(
      [
        "deposit-plan",
        "--swap",
        swapPath,
        "--rpc",
        RPC_A,
        "--rpc-2",
        RPC_B,
        "--priority-fee",
        "1000",
      ],
      {
        fetchFn: mock.fetchFn(),
        stdout,
        stderr: makeCaptureStream(),
        nowFn: () => Date.parse("2026-12-06T15:00:00.000Z"),
      }
    );

    const txFee = live.estimateTxFeeLamports(live.DEFAULT_LOCK_CU_ESTIMATE, 1_000n, 1); // 5_203n
    const expectedSolReq = 2_500_000n + 2_050_000n + txFee + 895_000n;

    assert.equal(res.ok, true);
    assert.equal(res.command, "deposit-plan");
    assert.equal(res.ready, false);
    assert.equal(res.role, "bob");
    assert.equal(res.asset, "usdc");
    assert.equal(res.deposit_address, BOB_B58);
    assert.equal(res.sol_required_lamports, expectedSolReq.toString());
    assert.equal(res.sol_balance_lamports, "1000000");
    assert.equal(res.sol_shortfall_lamports, (expectedSolReq - 1_000_000n).toString());
    assert.equal(res.token_required_units, "25000000");
    assert.equal(res.token_balance_units, "25000000");
    assert.equal(res.token_shortfall_units, "0");
    assert.equal(res.escrow_already_locked, false);
    assert.equal(res.checked_at, "2026-12-06T15:00:00.000Z");
    assert.equal(sumBreakdown(res), expectedSolReq);

    // Zero signing or broadcasting RPC calls!
    assert.equal(mock.calls.filter((c) => c.method === "sendTransaction").length, 0);
    assert.equal(mock.calls.filter((c) => c.method === "simulateTransaction").length, 0);
    assert.ok(mock.calls.filter((c) => c.method === "getGenesisHash").length === 2);

    // Output JSON parses cleanly and contains ZERO secrets
    const rawOut = stdout.text();
    const parsed = JSON.parse(rawOut);
    assert.equal(parsed.sol_required_lamports, expectedSolReq.toString());
    assert.equal(rawOut.includes("SUPER_SECRET"), false);
    assert.equal(rawOut.includes(NON_KAT_SECRET.toString("hex")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("07. live.js deposit-plan — detects already-locked escrow on-chain for Bob SOL", async () => {
  const dir = makeTmpDir();
  try {
    const swapPath = writeSwapFile(dir, "bob-sol.sol.json", {
      role: "bob",
      asset: "sol",
      amountUnits: "500000000",
    });
    const mock = new MockDepositCluster({ cluster: "devnet" });
    mock.setBalance(BOB_B58, 0n);
    const { escrowB58 } = mock.setOpenEscrow({ asset: "sol", amount: 500_000_000n });

    const res = await live.runCli(
      ["deposit-plan", "--swap", swapPath, "--rpc", RPC_A, "--rpc-2", RPC_B],
      { fetchFn: mock.fetchFn(), stdout: makeCaptureStream(), stderr: makeCaptureStream() }
    );
    assert.equal(res.ready, true);
    assert.equal(res.escrow_already_locked, true);
    assert.equal(res.escrow_pda, escrowB58);
    assert.equal(res.escrow_status, "Open");
    assert.equal(res.sol_required_lamports, "0");
    assert.equal(res.sol_shortfall_lamports, "0");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("08. live.js deposit-plan — real child process end-to-end against two local HTTP dual-RPC mock servers (Alice USDC missing ATA vs existing ATA)", async () => {
  const dir = makeTmpDir();
  const servers = [];
  const startMockServer = (handler) =>
    new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          const out = handler(parsed);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, ...out }));
        });
      });
      srv.on("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        servers.push(srv);
        resolve(`http://127.0.0.1:${srv.address().port}`);
      });
    });

  const runLiveBin = (argv) =>
    new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        [path.resolve(__dirname, "..", "scripts", "live.js"), ...argv],
        { timeout: 15_000 },
        (err, stdout, stderr) => {
          if (err) return reject(new Error(`exit ${err.code}: ${stderr || err.message}`));
          resolve(JSON.parse(stdout));
        }
      );
    });

  try {
    const swapPath = writeSwapFile(dir, "alice-usdc.sol.json", {
      role: "alice",
      phase: "sol_locked",
      asset: "usdc",
      amountUnits: "50000000",
      includeSolKey: true,
    });

    let mock;
    const urlA = await startMockServer((req) => mock.handleRpc(urlA, req));
    const urlB = await startMockServer((req) => mock.handleRpc(urlB, req));
    mock = new MockDepositCluster({ cluster: "devnet", rpcA: urlA, rpcB: urlB });

    const txFee = live.estimateTxFeeLamports(live.DEFAULT_COMPUTE_UNITS, 1_000n, 1); // 5_700n
    const needWithoutAta = txFee + SOLANA_RENT_EXEMPT_ZERO_BYTES;
    const needWithAta = VAULT_RENT_LAMPORTS + txFee + SOLANA_RENT_EXEMPT_ZERO_BYTES;

    // 1. Alice ATA missing, balance covers fee + zeroByteRent only -> shortfall === ataRent!
    mock.setBalance(ALICE_B58, needWithoutAta);
    const planMissing = await runLiveBin([
      "deposit-plan",
      "--swap",
      swapPath,
      "--rpc",
      urlA,
      "--rpc-2",
      urlB,
      "--allow-plain-http",
      "--priority-fee",
      "1000",
    ]);
    assert.equal(planMissing.ok, true);
    assert.equal(planMissing.role, "alice");
    assert.equal(planMissing.asset, "usdc");
    assert.equal(planMissing.deposit_address, ALICE_B58);
    assert.equal(planMissing.ata_exists, false);
    assert.equal(planMissing.ready, false);
    assert.equal(planMissing.sol_required_lamports, needWithAta.toString());
    assert.equal(planMissing.sol_shortfall_lamports, VAULT_RENT_LAMPORTS.toString());

    // 2. Now Alice's ATA exists on-chain -> exact same SOL balance is ready!
    const aliceAta = encodePubkey(findAssociatedTokenAddressSync(ALICE_KP.publicKey32, DEVNET_USDC_MINT).pubkey);
    mock.setSplAta(aliceAta, { mint: DEVNET_USDC_MINT, owner: ALICE_KP.publicKey32, amount: 0n });
    const planExists = await runLiveBin([
      "deposit-plan",
      "--swap",
      swapPath,
      "--rpc",
      urlA,
      "--rpc-2",
      urlB,
      "--allow-plain-http",
      "--priority-fee",
      "1000",
    ]);
    assert.equal(planExists.ata_exists, true);
    assert.equal(planExists.ready, true);
    assert.equal(planExists.sol_required_lamports, needWithoutAta.toString());
    assert.equal(planExists.sol_shortfall_lamports, "0");
  } finally {
    for (const s of servers) s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("09. live.js deposit-plan — fail-closed guards (zero key/send flags, mainnet rules, wallet-pubkey override, help text)", async () => {
  const dir = makeTmpDir();
  try {
    const devSwap = writeSwapFile(dir, "dev-bob.sol.json", { role: "bob", profile: "sol-devnet", asset: "sol" });
    const mainSwap = writeSwapFile(dir, "main-bob.sol.json", { role: "bob", profile: "sol-mainnet", asset: "usdt" });

    // Refuses private key / secret / send flags structurally
    assert.throws(() => live.parseArgs(["deposit-plan", "--swap", devSwap, "--key", "/tmp/k"]), /unknown flag/i);
    assert.throws(() => live.parseArgs(["deposit-plan", "--swap", devSwap, "--key-stdin"]), /unknown flag/i);
    assert.throws(() => live.parseArgs(["deposit-plan", "--swap", devSwap, "--send"]), /unknown flag/i);
    assert.throws(() => live.parseArgs(["deposit-plan", "--swap", devSwap, "--secret", "aa".repeat(32)]), /never accepted/i);

    // Mainnet refuses --allow-single-rpc and --allow-plain-http and http://
    await assert.rejects(
      live.runCli(["deposit-plan", "--swap", mainSwap, "--rpc", RPC_A, "--allow-single-rpc"]),
      /--allow-single-rpc is forbidden on mainnet-beta/i
    );
    await assert.rejects(
      live.runCli(["deposit-plan", "--swap", mainSwap, "--rpc", RPC_A, "--rpc-2", RPC_B, "--allow-plain-http"]),
      /--allow-plain-http is forbidden on mainnet-beta/i
    );
    await assert.rejects(
      live.runCli(["deposit-plan", "--swap", mainSwap, "--rpc", "http://127.0.0.1:8899", "--rpc-2", RPC_B]),
      /refusing plain http:\/\/ RPC endpoint.*mainnet-beta/i
    );

    // Non-loopback plain HTTP on devnet refused without --allow-plain-http
    await assert.rejects(
      live.runCli(["deposit-plan", "--swap", devSwap, "--rpc", "http://rpc.example.com", "--allow-single-rpc"]),
      /without --allow-plain-http/i
    );

    // --wallet-pubkey rejects reserved System Program ID and warns when overriding swap role pubkey
    await assert.rejects(
      live.runCli(["deposit-plan", "--swap", devSwap, "--rpc", RPC_A, "--rpc-2", RPC_B, "--wallet-pubkey", SYSTEM_PROGRAM_ID_B58]),
      /refusing reserved/i
    );

    const mock = new MockDepositCluster({ cluster: "devnet" });
    mock.setBalance(ALT_B58, 999_999_999n);
    const altRes = await live.runCli(
      ["deposit-plan", "--swap", devSwap, "--rpc", RPC_A, "--rpc-2", RPC_B, "--wallet-pubkey", ALT_B58],
      { fetchFn: mock.fetchFn(), stdout: makeCaptureStream(), stderr: makeCaptureStream() }
    );
    assert.equal(altRes.deposit_address, ALT_B58);
    assert.equal(altRes.ready, true);
    assert.ok(altRes.warnings.some((w) => w.includes("--wallet-pubkey") && w.includes("differs")));

    // formatHelp() documents deposit-plan
    assert.match(live.formatHelp(), /\bdeposit-plan\b/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
