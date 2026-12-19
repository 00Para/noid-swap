"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const sol = require("../src/index");
const live = require("../scripts/live");

const {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  COMPUTE_BUDGET_PROGRAM_ID,
  DEVNET_GENESIS_HASH,
  DEVNET_USDC_MINT,
  DEVNET_USDC_MINT_B58,
  ESCROW_RENT_LAMPORTS,
  MAINNET_GENESIS_HASH,
  MAINNET_USDC_MINT,
  MAINNET_USDC_MINT_B58,
  MAINNET_USDT_MINT,
  MAINNET_USDT_MINT_B58,
  SOLANA_RENT_EXEMPT_ZERO_BYTES,
  SPL_TOKEN_2022_PROGRAM_ID_B58,
  SPL_TOKEN_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID_B58,
  SYSTEM_PROGRAM_ID,
  SYSTEM_PROGRAM_ID_B58,
  SplAccountState,
  VAULT_RENT_LAMPORTS,
  decodeTransaction,
  encodePubkey,
  encodeSplMint,
  encodeSplTokenAccount,
  findAssociatedTokenAddressSync,
  findProgramAddressSync,
  isOnEd25519Curve,
  keypairFromSeed,
} = sol;

const RPC_A = "https://rpc-a.solana.mock";
const RPC_B = "https://rpc-b.solana.mock";

const FROM_KP = keypairFromSeed(Buffer.alloc(32, 0x31));
const TO_KP = keypairFromSeed(Buffer.alloc(32, 0x32));
const OTHER_KP = keypairFromSeed(Buffer.alloc(32, 0x33));
const FREEZE_AUTH_KP = keypairFromSeed(Buffer.alloc(32, 0x34));

const FROM_B58 = encodePubkey(FROM_KP.publicKey32);
const TO_B58 = encodePubkey(TO_KP.publicKey32);
const OTHER_B58 = encodePubkey(OTHER_KP.publicKey32);
const FROM_SEED_HEX = FROM_KP.secretKey32.toString("hex");
const FROM_JSON_STR = JSON.stringify(Array.from(FROM_KP.keypair64));

const BH_1 = encodePubkey(Buffer.alloc(32, 0xb1));
const BH_2 = encodePubkey(Buffer.alloc(32, 0xb2));

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "no1d-sol-sweep-test-"));
}

function writeKeyFile(dir, name, kp) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, JSON.stringify(Array.from(kp.keypair64)) + "\n", { mode: 0o600 });
  return p;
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

function nullAccountResp() {
  return { context: { slot: 310_000_000 }, value: null };
}

class MockSweepCluster {
  constructor({
    cluster = "devnet",
    rpcA = RPC_A,
    rpcB = RPC_B,
    rentProfile = null,
    priorityFees = null,
  } = {}) {
    this.cluster = cluster;
    this.rpcA = rpcA;
    this.rpcB = rpcB;
    const expectedGenesis = cluster === "mainnet-beta" ? MAINNET_GENESIS_HASH : DEVNET_GENESIS_HASH;
    this.genesisHash = { [rpcA]: expectedGenesis, [rpcB]: expectedGenesis };
    this.slot = { [rpcA]: 310_000_000, [rpcB]: 310_000_000 };
    this.blockHeight = { [rpcA]: 290_000_000, [rpcB]: 290_000_000 };
    const defaultRent = {
      0: Number(SOLANA_RENT_EXEMPT_ZERO_BYTES),
      165: Number(VAULT_RENT_LAMPORTS),
      228: Number(ESCROW_RENT_LAMPORTS),
      ...(rentProfile || {}),
    };
    this.rentA = new Map(Object.entries(defaultRent).map(([k, v]) => [Number(k), Number(v)]));
    this.rentB = new Map(Object.entries(defaultRent).map(([k, v]) => [Number(k), Number(v)]));
    this.accountsA = new Map();
    this.accountsB = new Map();
    this.balancesA = new Map();
    this.balancesB = new Map();
    this.blockhashes = [
      { blockhash: BH_1, lastValidBlockHeight: 290_000_100 },
      { blockhash: BH_2, lastValidBlockHeight: 290_000_250 },
    ];
    this.blockhashIdx = 0;
    this.priorityFees = priorityFees || [{ slot: 310_000_000, prioritizationFee: 2_000 }];
    this.simResult = { err: null, unitsConsumed: 40_000, logs: ["Program log: ok"] };
    this.sendResultsQueue = null;
    this.onSend = null;
    this.calls = [];
    this.simulatedTxs = [];
    this.simulatedOpts = [];
    this.sentTxs = [];

    this.setBalance(FROM_B58, 10_000_000n);
    this.setBalance(TO_B58, 5_000_000n);

    const mintData = encodeSplMint({
      decimals: 6,
      isInitialized: true,
      freezeAuthority: FREEZE_AUTH_KP.publicKey32,
    });
    this.setAccount(DEVNET_USDC_MINT_B58, SPL_TOKEN_PROGRAM_ID_B58, mintData, { lamports: 1_461_600 });
    this.setAccount(MAINNET_USDC_MINT_B58, SPL_TOKEN_PROGRAM_ID_B58, mintData, { lamports: 1_461_600 });
    this.setAccount(MAINNET_USDT_MINT_B58, SPL_TOKEN_PROGRAM_ID_B58, mintData, { lamports: 1_461_600 });
  }

  setAccount(pubkeyB58, ownerB58, dataBuf, opts = {}) {
    const resp = accountResp(ownerB58, dataBuf, opts);
    this.accountsA.set(pubkeyB58, resp);
    this.accountsB.set(pubkeyB58, resp);
  }

  deleteAccount(pubkeyB58) {
    this.accountsA.delete(pubkeyB58);
    this.accountsB.delete(pubkeyB58);
  }

  setBalance(pubkeyB58, lamports) {
    const n = typeof lamports === "bigint" ? Number(lamports) : lamports;
    this.balancesA.set(pubkeyB58, n);
    this.balancesB.set(pubkeyB58, n);
  }

  setSplTokenAccount(
    taB58,
    {
      mint,
      owner,
      amount,
      state = SplAccountState.Initialized,
      closeAuthority = null,
      ownerProgram = SPL_TOKEN_PROGRAM_ID_B58,
      lamports = Number(VAULT_RENT_LAMPORTS),
    }
  ) {
    const buf = encodeSplTokenAccount({ mint, owner, amount, state, closeAuthority });
    this.setAccount(taB58, ownerProgram, buf, { lamports });
  }

  methodCount(method) {
    return this.calls.filter((c) => c.method === method).length;
  }

  fetchFn() {
    let bhEndpointCount = 0;
    let bhCached = null;
    let sendEndpointCount = 0;
    let sendCached = null;

    return async (url, init) => {
      const req = JSON.parse(init.body);
      this.calls.push({ url, method: req.method, params: req.params });

      const respond = (result) => ({
        ok: true,
        status: 200,
        json: async () => ({ jsonrpc: "2.0", id: req.id, result }),
      });
      const respondErr = (code, message) => ({
        ok: true,
        status: 200,
        json: async () => ({ jsonrpc: "2.0", id: req.id, error: { code, message } }),
      });

      switch (req.method) {
        case "getGenesisHash":
          return respond(this.genesisHash[url]);
        case "getSlot":
          return respond(this.slot[url]);
        case "getBlockHeight":
          return respond(this.blockHeight[url]);
        case "getBalance": {
          const pk = req.params[0];
          const map = url === this.rpcA ? this.balancesA : this.balancesB;
          return respond({ context: { slot: this.slot[url] }, value: map.has(pk) ? map.get(pk) : 0 });
        }
        case "getMinimumBalanceForRentExemption": {
          const len = req.params[0];
          const map = url === this.rpcA ? this.rentA : this.rentB;
          return respond(map.has(len) ? map.get(len) : Number(SOLANA_RENT_EXEMPT_ZERO_BYTES));
        }
        case "getAccountInfo": {
          const pk = req.params[0];
          const map = url === this.rpcA ? this.accountsA : this.accountsB;
          return respond(map.has(pk) ? map.get(pk) : nullAccountResp());
        }
        case "getLatestBlockhash": {
          if (bhEndpointCount === 0) {
            bhCached = this.blockhashes[Math.min(this.blockhashIdx, this.blockhashes.length - 1)];
            this.blockhashIdx++;
          }
          bhEndpointCount = (bhEndpointCount + 1) % 2;
          return respond({ context: { slot: this.slot[url] }, value: bhCached });
        }
        case "isBlockhashValid":
          return respond({ context: { slot: this.slot[url] }, value: true });
        case "getRecentPrioritizationFees":
          return respond(this.priorityFees);
        case "simulateTransaction": {
          this.simulatedTxs.push({ url, txBase64: req.params[0] });
          this.simulatedOpts.push(req.params[1]);
          return respond({ context: { slot: this.slot[url] }, value: this.simResult });
        }
        case "sendTransaction": {
          const txBase64 = req.params[0];
          this.sentTxs.push({ url, txBase64 });
          if (sendEndpointCount === 0) {
            sendCached =
              this.sendResultsQueue && this.sendResultsQueue.length > 0
                ? this.sendResultsQueue.shift()
                : null;
          }
          sendEndpointCount = (sendEndpointCount + 1) % 2;
          if (sendCached && sendCached.error) {
            return respondErr(sendCached.error.code ?? -32002, sendCached.error.message);
          }
          const decoded = decodeTransaction(Buffer.from(txBase64, "base64"));
          if (this.onSend) {
            this.onSend(url, decoded);
          }
          return respond(decoded.signature);
        }
        case "getSignatureStatuses": {
          return respond({
            context: { slot: this.slot[url] },
            value: [{ slot: this.slot[url], confirmations: null, err: null, confirmationStatus: "finalized" }],
          });
        }
        default:
          return respondErr(-32601, `unsupported mock RPC method ${req.method}`);
      }
    };
  }
}

function baseSweepArgs(extra = [], { rpcA = RPC_A, rpcB = RPC_B } = {}) {
  return [
    "sweep",
    "--cluster",
    "devnet",
    "--rpc",
    rpcA,
    "--rpc",
    rpcB,
    "--to",
    TO_B58,
    "--key-stdin",
    ...extra,
  ];
}

test("01. SOL sweep dry-run simulates dummy-signed tx without broadcasting and returns exact JSON shape", async () => {
  const mock = new MockSweepCluster({ cluster: "devnet" });
  mock.setBalance(FROM_B58, 10_000_000n);
  mock.setBalance(TO_B58, 5_000_000n);
  const stdout = makeCaptureStream();
  const stderr = makeCaptureStream();

  const res = await live.runCli(baseSweepArgs(["--priority-fee", "1000", "--json"]), {
    fetchFn: mock.fetchFn(),
    stdin: FROM_SEED_HEX,
    stdout,
    stderr,
  });

  // fee = 5000 + ceil(50000 * 1000 / 1_000_000) = 5050
  assert.equal(res.ok, true);
  assert.equal(res.command, "sweep");
  assert.equal(res.cluster, "devnet");
  assert.equal(res.asset, "sol");
  assert.equal(res.from, FROM_B58);
  assert.equal(res.to, TO_B58);
  assert.equal(res.balanceLamports, "10000000");
  assert.equal(res.feeLamports, "5050");
  assert.equal(res.sweepLamports, "9994950");
  assert.equal(res.destinationBalanceLamports, "5000000");
  assert.equal(res.computeUnits, 50_000);
  assert.equal(res.priorityFeeMicroLamports, "1000");
  assert.equal(res.simulated, true);
  assert.equal(res.sent, false);
  assert.equal(res.signature, null);

  assert.equal(mock.methodCount("sendTransaction"), 0);
  assert.equal(mock.simulatedTxs.length, 2);
  assert.equal(mock.simulatedOpts[0].sigVerify, false);
  assert.equal(mock.simulatedOpts[0].replaceRecentBlockhash, true);

  // Verify dummy-signed wire tx instructions: [SetComputeUnitLimit(50000), SetComputeUnitPrice(1000), SystemTransfer(9994950)]
  const decoded = decodeTransaction(Buffer.from(mock.simulatedTxs[0].txBase64, "base64"));
  assert.equal(decoded.signaturesValid, false);
  assert.deepEqual(decoded.signatures[0], Buffer.alloc(64, 0));
  assert.equal(decoded.instructions.length, 3);
  assert.deepEqual(decoded.instructions[0].programId, COMPUTE_BUDGET_PROGRAM_ID);
  assert.equal(decoded.instructions[0].data.readUInt32LE(1), 50_000);
  assert.deepEqual(decoded.instructions[1].programId, COMPUTE_BUDGET_PROGRAM_ID);
  assert.equal(decoded.instructions[1].data.readBigUInt64LE(1), 1_000n);
  assert.deepEqual(decoded.instructions[2].programId, SYSTEM_PROGRAM_ID);
  assert.equal(decoded.instructions[2].data.readUInt32LE(0), 2);
  assert.equal(decoded.instructions[2].data.readBigUInt64LE(4), 9_994_950n);

  // Stdout JSON parses cleanly and never contains seed bytes
  const parsedOut = JSON.parse(stdout.text());
  assert.equal(parsedOut.sweepLamports, "9994950");
  assert.equal(stdout.text().includes(FROM_SEED_HEX), false);
});

test("02. SOL sweep --send signs with real keypair, broadcasts across both RPCs, and confirms", async () => {
  const mock = new MockSweepCluster({ cluster: "devnet" });
  mock.setBalance(FROM_B58, 2_000_000n);
  mock.setBalance(TO_B58, 0n);

  const res = await live.runCli(
    baseSweepArgs(["--priority-fee", "2000", "--send", "--confirm-timeout-s", "10", "--max-send-attempts", "2"]),
    {
      fetchFn: mock.fetchFn(),
      stdin: FROM_JSON_STR,
      stdout: makeCaptureStream(),
      stderr: makeCaptureStream(),
      confirmPollMs: 0,
    }
  );

  // fee = 5000 + ceil(50000 * 2000 / 1_000_000) = 5100
  assert.equal(res.ok, true);
  assert.equal(res.command, "sweep");
  assert.equal(res.asset, "sol");
  assert.equal(res.feeLamports, "5100");
  assert.equal(res.sweepLamports, "1994900");
  assert.equal(res.simulated, true);
  assert.equal(res.sent, true);
  assert.equal(typeof res.signature, "string");
  assert.equal(mock.sentTxs.length, 2);
  assert.equal(mock.simulatedOpts[0].sigVerify, true);
  assert.equal(mock.simulatedOpts[0].replaceRecentBlockhash, false);

  const decoded = decodeTransaction(Buffer.from(mock.sentTxs[0].txBase64, "base64"));
  assert.equal(decoded.signaturesValid, true);
  assert.equal(decoded.signature, res.signature);
  assert.equal(decoded.instructions[2].data.readBigUInt64LE(4), 1_994_900n);
});

test("03. SOL sweep refuses when wallet holds non-zero USDC/USDT unless --force-sol-with-tokens is set", async () => {
  // Devnet with non-zero USDC
  const mockDev = new MockSweepCluster({ cluster: "devnet" });
  const devUsdcAta = encodePubkey(findAssociatedTokenAddressSync(FROM_KP.publicKey32, DEVNET_USDC_MINT).pubkey);
  mockDev.setSplTokenAccount(devUsdcAta, {
    mint: DEVNET_USDC_MINT,
    owner: FROM_KP.publicKey32,
    amount: 5_000_000n,
  });

  await assert.rejects(
    () =>
      live.runCli(baseSweepArgs(["--priority-fee", "1000"]), {
        fetchFn: mockDev.fetchFn(),
        stdin: FROM_SEED_HEX,
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
      }),
    /sweep USDC\/USDT first before sweeping SOL/i
  );
  assert.equal(mockDev.methodCount("simulateTransaction"), 0);

  // Override with --force-sol-with-tokens succeeds and emits warning
  const forced = await live.runCli(
    baseSweepArgs(["--priority-fee", "1000", "--force-sol-with-tokens"]),
    {
      fetchFn: mockDev.fetchFn(),
      stdin: FROM_SEED_HEX,
      stdout: makeCaptureStream(),
      stderr: makeCaptureStream(),
    }
  );
  assert.equal(forced.ok, true);
  assert.equal(forced.asset, "sol");
  assert.ok(forced.warnings.some((w) => /--force-sol-with-tokens/.test(w)));

  // Mainnet with non-zero USDT (USDC zero) refuses
  const mockMain = new MockSweepCluster({ cluster: "mainnet-beta" });
  const mainUsdcAta = encodePubkey(findAssociatedTokenAddressSync(FROM_KP.publicKey32, MAINNET_USDC_MINT).pubkey);
  const mainUsdtAta = encodePubkey(findAssociatedTokenAddressSync(FROM_KP.publicKey32, MAINNET_USDT_MINT).pubkey);
  mockMain.setSplTokenAccount(mainUsdcAta, {
    mint: MAINNET_USDC_MINT,
    owner: FROM_KP.publicKey32,
    amount: 0n,
  });
  mockMain.setSplTokenAccount(mainUsdtAta, {
    mint: MAINNET_USDT_MINT,
    owner: FROM_KP.publicKey32,
    amount: 100n,
  });

  await assert.rejects(
    () =>
      live.runCli(
        [
          "sweep",
          "--cluster",
          "mainnet-beta",
          "--rpc",
          RPC_A,
          "--rpc",
          RPC_B,
          "--to",
          TO_B58,
          "--key-stdin",
          "--priority-fee",
          "1000",
        ],
        {
          fetchFn: mockMain.fetchFn(),
          stdin: FROM_SEED_HEX,
          stdout: makeCaptureStream(),
          stderr: makeCaptureStream(),
        }
      ),
    /USDT.*sweep USDC\/USDT first/i
  );

  // Zero-balance ATA does NOT block SOL sweep
  mockMain.setSplTokenAccount(mainUsdtAta, {
    mint: MAINNET_USDT_MINT,
    owner: FROM_KP.publicKey32,
    amount: 0n,
  });
  const okZero = await live.runCli(
    [
      "sweep",
      "--cluster",
      "mainnet-beta",
      "--rpc",
      RPC_A,
      "--rpc",
      RPC_B,
      "--to",
      TO_B58,
      "--key-stdin",
      "--priority-fee",
      "1000",
    ],
    {
      fetchFn: mockMain.fetchFn(),
      stdin: FROM_SEED_HEX,
      stdout: makeCaptureStream(),
      stderr: makeCaptureStream(),
    }
  );
  assert.equal(okZero.ok, true);
});

test("04. SOL sweep enforces zero-balance destination rent floor and positive sweep amount", async () => {
  const mock = new MockSweepCluster({ cluster: "devnet" });
  mock.setBalance(FROM_B58, 895_000n); // minus 5050 fee = 889_950 < 890_880 zero-byte rent
  mock.setBalance(TO_B58, 0n);

  await assert.rejects(
    () =>
      live.runCli(baseSweepArgs(["--priority-fee", "1000"]), {
        fetchFn: mock.fetchFn(),
        stdin: FROM_SEED_HEX,
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
      }),
    /rent-exemption minimum 890880/i
  );

  // Even when destination already has > 0 balance, Solana validate_fee_payer requires (fromBalance - fee) >= zeroByteRent
  mock.setBalance(TO_B58, 1_000_000n);
  await assert.rejects(
    () =>
      live.runCli(baseSweepArgs(["--priority-fee", "1000"]), {
        fetchFn: mock.fetchFn(),
        stdin: FROM_SEED_HEX,
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
      }),
    /validate_fee_payer/i
  );

  // When fromBalance - fee >= zeroByteRent (896_000 - 5_050 = 890_950 >= 890_880), sweep succeeds
  mock.setBalance(FROM_B58, 896_000n);
  const okExistingDest = await live.runCli(baseSweepArgs(["--priority-fee", "1000"]), {
    fetchFn: mock.fetchFn(),
    stdin: FROM_SEED_HEX,
    stdout: makeCaptureStream(),
    stderr: makeCaptureStream(),
  });
  assert.equal(okExistingDest.sweepLamports, "890950");

  // Balance <= feeLamports refused
  mock.setBalance(FROM_B58, 5_050n);
  await assert.rejects(
    () =>
      live.runCli(baseSweepArgs(["--priority-fee", "1000"]), {
        fetchFn: mock.fetchFn(),
        stdin: FROM_SEED_HEX,
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
      }),
    /insufficient SOL balance to sweep/i
  );
});

test("05. Sweep refuses self-sweep, off-curve PDA, SystemProgram, reserved IDs, and executable accounts as --to", async () => {
  const mock = new MockSweepCluster({ cluster: "devnet" });

  // Self-sweep
  await assert.rejects(
    () =>
      live.runCli(
        ["sweep", "--cluster", "devnet", "--rpc", RPC_A, "--rpc", RPC_B, "--to", FROM_B58, "--key-stdin"],
        {
          fetchFn: mock.fetchFn(),
          stdin: FROM_SEED_HEX,
          stdout: makeCaptureStream(),
          stderr: makeCaptureStream(),
        }
      ),
    /self-sweep/i
  );

  // Off-curve PDA
  const { pubkey: pdaBuf } = findProgramAddressSync([Buffer.from("pda-seed")], SPL_TOKEN_PROGRAM_ID);
  assert.equal(isOnEd25519Curve(pdaBuf), false);
  await assert.rejects(
    () =>
      live.runCli(
        [
          "sweep",
          "--cluster",
          "devnet",
          "--rpc",
          RPC_A,
          "--rpc",
          RPC_B,
          "--to",
          encodePubkey(pdaBuf),
          "--key-stdin",
        ],
        {
          fetchFn: mock.fetchFn(),
          stdin: FROM_SEED_HEX,
          stdout: makeCaptureStream(),
          stderr: makeCaptureStream(),
        }
      ),
    /off-curve/i
  );

  // SystemProgram (on-curve all-zeros!) and SPL Token program ID
  for (const reserved of [SYSTEM_PROGRAM_ID_B58, SPL_TOKEN_PROGRAM_ID_B58, DEVNET_USDC_MINT_B58]) {
    await assert.rejects(
      () =>
        live.runCli(
          ["sweep", "--cluster", "devnet", "--rpc", RPC_A, "--rpc", RPC_B, "--to", reserved, "--key-stdin"],
          {
            fetchFn: mock.fetchFn(),
            stdin: FROM_SEED_HEX,
            stdout: makeCaptureStream(),
            stderr: makeCaptureStream(),
          }
        ),
      /reserved/i
    );
  }

  // Executable on-chain account
  mock.setAccount(TO_B58, SYSTEM_PROGRAM_ID_B58, Buffer.alloc(0), { lamports: 1_000_000, executable: true });
  await assert.rejects(
    () =>
      live.runCli(baseSweepArgs(["--priority-fee", "1000"]), {
        fetchFn: mock.fetchFn(),
        stdin: FROM_SEED_HEX,
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
      }),
    /executable/i
  );
});

test("06. SPL USDC sweep with existing dest ATA vs auto-created dest ATA, plus --close-ata vs --no-close-ata", async () => {
  const srcAta = encodePubkey(findAssociatedTokenAddressSync(FROM_KP.publicKey32, DEVNET_USDC_MINT).pubkey);
  const dstAta = encodePubkey(findAssociatedTokenAddressSync(TO_KP.publicKey32, DEVNET_USDC_MINT).pubkey);

  // Case A: Existing dest ATA + default --close-ata (true)
  const mockA = new MockSweepCluster({ cluster: "devnet" });
  mockA.setBalance(FROM_B58, 5_000_000n);
  mockA.setSplTokenAccount(srcAta, {
    mint: DEVNET_USDC_MINT,
    owner: FROM_KP.publicKey32,
    amount: 42_500_000n,
  });
  mockA.setSplTokenAccount(dstAta, {
    mint: DEVNET_USDC_MINT,
    owner: TO_KP.publicKey32,
    amount: 1_000_000n,
  });

  const resA = await live.runCli(
    baseSweepArgs(["--asset", "usdc", "--priority-fee", "1000", "--send"]),
    {
      fetchFn: mockA.fetchFn(),
      stdin: FROM_SEED_HEX,
      stdout: makeCaptureStream(),
      stderr: makeCaptureStream(),
      confirmPollMs: 0,
    }
  );

  // default CU = 100_000, fee = 5000 + ceil(100000 * 1000 / 1_000_000) = 5100
  assert.equal(resA.ok, true);
  assert.equal(resA.command, "sweep");
  assert.equal(resA.asset, "usdc");
  assert.equal(resA.mint, DEVNET_USDC_MINT_B58);
  assert.equal(resA.decimals, 6);
  assert.equal(resA.sourceAta, srcAta);
  assert.equal(resA.destinationAta, dstAta);
  assert.equal(resA.amountUnits, "42500000");
  assert.equal(resA.createsDestinationAta, false);
  assert.equal(resA.closesSourceAta, true);
  assert.equal(resA.reclaimedRentLamports, VAULT_RENT_LAMPORTS.toString());
  assert.equal(resA.feeLamports, "5100");
  assert.equal(resA.solBalanceLamports, "5000000");
  assert.equal(resA.computeUnits, 100_000);
  assert.equal(resA.simulated, true);
  assert.equal(resA.sent, true);
  assert.equal(typeof resA.signature, "string");

  const decA = decodeTransaction(Buffer.from(mockA.sentTxs[0].txBase64, "base64"));
  assert.equal(decA.signaturesValid, true);
  assert.equal(decA.instructions.length, 4); // CU limit, CU price, TransferChecked, CloseAccount
  assert.deepEqual(decA.instructions[2].programId, SPL_TOKEN_PROGRAM_ID);
  assert.equal(decA.instructions[2].data[0], 12);
  assert.equal(decA.instructions[2].data.readBigUInt64LE(1), 42_500_000n);
  assert.equal(decA.instructions[2].data[9], 6);
  assert.deepEqual(decA.instructions[3].programId, SPL_TOKEN_PROGRAM_ID);
  assert.deepEqual(decA.instructions[3].data, Buffer.from([9]));

  // Case B: Missing dest ATA + default --close-ata (auto-prepends CreateAtaIdempotent, CU = 150_000)
  // Also test exact upfront SOL edge case: balance = fee + ataRent (drops to 0 mid-tx, CloseAccount refunds ataRent >= zeroByteRent!)
  const mockB = new MockSweepCluster({ cluster: "devnet" });
  // fee = 5000 + ceil(150_000 * 1000 / 1_000_000) = 5150
  const exactUpfrontSol = 5_150n + VAULT_RENT_LAMPORTS;
  mockB.setBalance(FROM_B58, exactUpfrontSol);
  mockB.setSplTokenAccount(srcAta, {
    mint: DEVNET_USDC_MINT,
    owner: FROM_KP.publicKey32,
    amount: 7_000_000n,
  });

  const resB = await live.runCli(baseSweepArgs(["--asset", "usdc", "--priority-fee", "1000"]), {
    fetchFn: mockB.fetchFn(),
    stdin: FROM_SEED_HEX,
    stdout: makeCaptureStream(),
    stderr: makeCaptureStream(),
  });
  assert.equal(resB.createsDestinationAta, true);
  assert.equal(resB.closesSourceAta, true);
  assert.equal(resB.computeUnits, 150_000);
  assert.equal(resB.feeLamports, "5150");
  assert.equal(resB.reclaimedRentLamports, VAULT_RENT_LAMPORTS.toString());
  assert.equal(resB.simulated, true);
  assert.equal(resB.sent, false);
  assert.equal(resB.signature, null);

  const decB = decodeTransaction(Buffer.from(mockB.simulatedTxs[0].txBase64, "base64"));
  assert.equal(decB.instructions.length, 5); // CU limit, CU price, CreateAtaIdempotent, TransferChecked, CloseAccount
  assert.deepEqual(decB.instructions[2].programId, ASSOCIATED_TOKEN_PROGRAM_ID);
  assert.deepEqual(decB.instructions[2].data, Buffer.from([1]));
  assert.deepEqual(decB.instructions[3].programId, SPL_TOKEN_PROGRAM_ID);
  assert.equal(decB.instructions[3].data[0], 12);
  assert.deepEqual(decB.instructions[4].programId, SPL_TOKEN_PROGRAM_ID);
  assert.deepEqual(decB.instructions[4].data, Buffer.from([9]));

  // One lamport short of upfront fee + ataRent fails closed!
  mockB.setBalance(FROM_B58, exactUpfrontSol - 1n);
  await assert.rejects(
    () =>
      live.runCli(baseSweepArgs(["--asset", "usdc", "--priority-fee", "1000"]), {
        fetchFn: mockB.fetchFn(),
        stdin: FROM_SEED_HEX,
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
      }),
    /insufficient SOL balance/i
  );

  // Case C: --no-close-ata omits CloseAccount and reports reclaimedRentLamports = "0"
  const mockC = new MockSweepCluster({ cluster: "devnet" });
  mockC.setBalance(FROM_B58, 5_000_000n);
  mockC.setSplTokenAccount(srcAta, {
    mint: DEVNET_USDC_MINT,
    owner: FROM_KP.publicKey32,
    amount: 3_000_000n,
  });
  mockC.setSplTokenAccount(dstAta, {
    mint: DEVNET_USDC_MINT,
    owner: TO_KP.publicKey32,
    amount: 0n,
  });

  const resC = await live.runCli(
    baseSweepArgs(["--asset", "usdc", "--no-close-ata", "--priority-fee", "1000"]),
    {
      fetchFn: mockC.fetchFn(),
      stdin: FROM_SEED_HEX,
      stdout: makeCaptureStream(),
      stderr: makeCaptureStream(),
    }
  );
  assert.equal(resC.createsDestinationAta, false);
  assert.equal(resC.closesSourceAta, false);
  assert.equal(resC.reclaimedRentLamports, "0");
  const decC = decodeTransaction(Buffer.from(mockC.simulatedTxs[0].txBase64, "base64"));
  assert.equal(decC.instructions.length, 3); // CU limit, CU price, TransferChecked (no CloseAccount)

  // Passing both --close-ata and --no-close-ata fails closed
  await assert.rejects(
    () =>
      live.runCli(baseSweepArgs(["--asset", "usdc", "--close-ata", "--no-close-ata"]), {
        fetchFn: mockC.fetchFn(),
        stdin: FROM_SEED_HEX,
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
      }),
    /cannot specify both --close-ata and --no-close-ata/i
  );
});

test("07. SPL sweep refuses frozen source ATA, frozen destination ATA, zero balance, missing source ATA, and foreign closeAuthority", async () => {
  const srcAta = encodePubkey(findAssociatedTokenAddressSync(FROM_KP.publicKey32, DEVNET_USDC_MINT).pubkey);
  const dstAta = encodePubkey(findAssociatedTokenAddressSync(TO_KP.publicKey32, DEVNET_USDC_MINT).pubkey);
  const mock = new MockSweepCluster({ cluster: "devnet" });

  // Missing source ATA
  await assert.rejects(
    () =>
      live.runCli(baseSweepArgs(["--asset", "usdc", "--priority-fee", "1000"]), {
        fetchFn: mock.fetchFn(),
        stdin: FROM_SEED_HEX,
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
      }),
    /does not exist/i
  );

  // Frozen source ATA
  mock.setSplTokenAccount(srcAta, {
    mint: DEVNET_USDC_MINT,
    owner: FROM_KP.publicKey32,
    amount: 10_000_000n,
    state: SplAccountState.Frozen,
  });
  await assert.rejects(
    () =>
      live.runCli(baseSweepArgs(["--asset", "usdc", "--priority-fee", "1000"]), {
        fetchFn: mock.fetchFn(),
        stdin: FROM_SEED_HEX,
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
      }),
    /source USDC ATA.*FROZEN/i
  );

  // Zero-balance source ATA is refused ONLY when --no-close-ata is set (with --close-ata default it closes to reclaim rent: AG B-M2)
  mock.setSplTokenAccount(srcAta, {
    mint: DEVNET_USDC_MINT,
    owner: FROM_KP.publicKey32,
    amount: 0n,
  });
  await assert.rejects(
    () =>
      live.runCli(baseSweepArgs(["--asset", "usdc", "--no-close-ata", "--priority-fee", "1000"]), {
        fetchFn: mock.fetchFn(),
        stdin: FROM_SEED_HEX,
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
      }),
    /zero balance/i
  );

  // Frozen destination ATA
  mock.setSplTokenAccount(srcAta, {
    mint: DEVNET_USDC_MINT,
    owner: FROM_KP.publicKey32,
    amount: 10_000_000n,
  });
  mock.setSplTokenAccount(dstAta, {
    mint: DEVNET_USDC_MINT,
    owner: TO_KP.publicKey32,
    amount: 0n,
    state: SplAccountState.Frozen,
  });
  await assert.rejects(
    () =>
      live.runCli(baseSweepArgs(["--asset", "usdc", "--priority-fee", "1000"]), {
        fetchFn: mock.fetchFn(),
        stdin: FROM_SEED_HEX,
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
      }),
    /destination USDC ATA.*FROZEN/i
  );

  // Foreign closeAuthority blocks --close-ata, succeeds with --no-close-ata
  mock.setSplTokenAccount(dstAta, {
    mint: DEVNET_USDC_MINT,
    owner: TO_KP.publicKey32,
    amount: 0n,
  });
  mock.setSplTokenAccount(srcAta, {
    mint: DEVNET_USDC_MINT,
    owner: FROM_KP.publicKey32,
    amount: 10_000_000n,
    closeAuthority: OTHER_KP.publicKey32,
  });
  await assert.rejects(
    () =>
      live.runCli(baseSweepArgs(["--asset", "usdc", "--priority-fee", "1000"]), {
        fetchFn: mock.fetchFn(),
        stdin: FROM_SEED_HEX,
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
      }),
    /closeAuthority/i
  );
  const okNoClose = await live.runCli(
    baseSweepArgs(["--asset", "usdc", "--no-close-ata", "--priority-fee", "1000"]),
    {
      fetchFn: mock.fetchFn(),
      stdin: FROM_SEED_HEX,
      stdout: makeCaptureStream(),
      stderr: makeCaptureStream(),
    }
  );
  assert.equal(okNoClose.ok, true);
  assert.equal(okNoClose.closesSourceAta, false);

  // Token-2022 source ATA refused fail-closed
  mock.setSplTokenAccount(srcAta, {
    mint: DEVNET_USDC_MINT,
    owner: FROM_KP.publicKey32,
    amount: 10_000_000n,
    ownerProgram: SPL_TOKEN_2022_PROGRAM_ID_B58,
  });
  await assert.rejects(
    () =>
      live.runCli(baseSweepArgs(["--asset", "usdc", "--priority-fee", "1000"]), {
        fetchFn: mock.fetchFn(),
        stdin: FROM_SEED_HEX,
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
      }),
    /Token-2022/i
  );
});

test("08. Priority fee cap refusal, --max-priority-fee override up to 10_000_000, and custom --compute-units", async () => {
  const mock = new MockSweepCluster({ cluster: "devnet" });

  // Above default cap (100_000) refused
  await assert.rejects(
    () =>
      live.runCli(baseSweepArgs(["--priority-fee", "250000"]), {
        fetchFn: mock.fetchFn(),
        stdin: FROM_SEED_HEX,
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
      }),
    /exceeds --max-priority-fee cap 100000/i
  );

  // Raised via --max-priority-fee succeeds up to 10_000_000
  const okHigh = await live.runCli(
    baseSweepArgs([
      "--priority-fee",
      "500000",
      "--max-priority-fee",
      "10000000",
      "--compute-units",
      "60000",
    ]),
    {
      fetchFn: mock.fetchFn(),
      stdin: FROM_SEED_HEX,
      stdout: makeCaptureStream(),
      stderr: makeCaptureStream(),
    }
  );
  // fee = 5000 + ceil(60000 * 500000 / 1_000_000) = 35000
  assert.equal(okHigh.computeUnits, 60_000);
  assert.equal(okHigh.priorityFeeMicroLamports, "500000");
  assert.equal(okHigh.feeLamports, "35000");
  assert.equal(okHigh.sweepLamports, "9965000");

  // --max-priority-fee above 10_000_000 ceiling refused
  await assert.rejects(
    () =>
      live.runCli(baseSweepArgs(["--max-priority-fee", "10000001"]), {
        fetchFn: mock.fetchFn(),
        stdin: FROM_SEED_HEX,
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
      }),
    /must be in \[0, 10000000\]/i
  );
});

test("09. Mainnet dual-RPC, plain-HTTP, commitment, genesis hash, and --mint allowlist gates", async () => {
  const mockMain = new MockSweepCluster({ cluster: "mainnet-beta" });

  // Mainnet forbids --allow-single-rpc
  await assert.rejects(
    () =>
      live.runCli(
        [
          "sweep",
          "--cluster",
          "mainnet-beta",
          "--rpc",
          RPC_A,
          "--allow-single-rpc",
          "--to",
          TO_B58,
          "--key-stdin",
        ],
        {
          fetchFn: mockMain.fetchFn(),
          stdin: FROM_SEED_HEX,
          stdout: makeCaptureStream(),
          stderr: makeCaptureStream(),
        }
      ),
    /--allow-single-rpc is forbidden on mainnet-beta/i
  );

  // Mainnet forbids --allow-plain-http
  await assert.rejects(
    () =>
      live.runCli(
        [
          "sweep",
          "--cluster",
          "mainnet-beta",
          "--rpc",
          RPC_A,
          "--rpc",
          RPC_B,
          "--allow-plain-http",
          "--to",
          TO_B58,
          "--key-stdin",
        ],
        {
          fetchFn: mockMain.fetchFn(),
          stdin: FROM_SEED_HEX,
          stdout: makeCaptureStream(),
          stderr: makeCaptureStream(),
        }
      ),
    /--allow-plain-http is forbidden on mainnet-beta/i
  );

  // Mainnet forbids plain http:// endpoint
  await assert.rejects(
    () =>
      live.runCli(
        [
          "sweep",
          "--cluster",
          "mainnet-beta",
          "--rpc",
          "http://rpc-a.mainnet.mock",
          "--rpc",
          "https://rpc-b.mainnet.mock",
          "--to",
          TO_B58,
          "--key-stdin",
        ],
        {
          fetchFn: mockMain.fetchFn(),
          stdin: FROM_SEED_HEX,
          stdout: makeCaptureStream(),
          stderr: makeCaptureStream(),
        }
      ),
    /refusing plain http:\/\/ RPC endpoint/i
  );

  // Mainnet forbids --commitment processed
  await assert.rejects(
    () =>
      live.runCli(
        [
          "sweep",
          "--cluster",
          "mainnet-beta",
          "--rpc",
          RPC_A,
          "--rpc",
          RPC_B,
          "--commitment",
          "processed",
          "--to",
          TO_B58,
          "--key-stdin",
        ],
        {
          fetchFn: mockMain.fetchFn(),
          stdin: FROM_SEED_HEX,
          stdout: makeCaptureStream(),
          stderr: makeCaptureStream(),
        }
      ),
    /--commitment processed is forbidden on mainnet-beta/i
  );

  // Devnet refuses plain http:// without --allow-plain-http, allows WITH --allow-plain-http
  const httpA = "http://rpc-a.devnet.mock";
  const httpB = "http://rpc-b.devnet.mock";
  const mockHttp = new MockSweepCluster({ cluster: "devnet", rpcA: httpA, rpcB: httpB });
  await assert.rejects(
    () =>
      live.runCli(
        baseSweepArgs(["--priority-fee", "1000"], { rpcA: httpA, rpcB: httpB }),
        {
          fetchFn: mockHttp.fetchFn(),
          stdin: FROM_SEED_HEX,
          stdout: makeCaptureStream(),
          stderr: makeCaptureStream(),
        }
      ),
    /without --allow-plain-http/i
  );
  const okHttp = await live.runCli(
    baseSweepArgs(["--allow-plain-http", "--priority-fee", "1000"], { rpcA: httpA, rpcB: httpB }),
    {
      fetchFn: mockHttp.fetchFn(),
      stdin: FROM_SEED_HEX,
      stdout: makeCaptureStream(),
      stderr: makeCaptureStream(),
    }
  );
  assert.equal(okHttp.ok, true);

  // Genesis hash mismatch fails closed
  const mockBadGen = new MockSweepCluster({ cluster: "mainnet-beta" });
  mockBadGen.genesisHash[RPC_B] = DEVNET_GENESIS_HASH;
  await assert.rejects(
    () =>
      live.runCli(
        [
          "sweep",
          "--cluster",
          "mainnet-beta",
          "--rpc",
          RPC_A,
          "--rpc",
          RPC_B,
          "--to",
          TO_B58,
          "--key-stdin",
          "--priority-fee",
          "1000",
        ],
        {
          fetchFn: mockBadGen.fetchFn(),
          stdin: FROM_SEED_HEX,
          stdout: makeCaptureStream(),
          stderr: makeCaptureStream(),
        }
      ),
    /genesis hash mismatch/i
  );

  // --mint allowlist checks: Mainnet USDT matching --mint passes; Devnet USDT fails; arbitrary --mint fails
  const mainUsdtAta = encodePubkey(findAssociatedTokenAddressSync(FROM_KP.publicKey32, MAINNET_USDT_MINT).pubkey);
  mockMain.setSplTokenAccount(mainUsdtAta, {
    mint: MAINNET_USDT_MINT,
    owner: FROM_KP.publicKey32,
    amount: 25_000_000n,
  });
  const okUsdt = await live.runCli(
    [
      "sweep",
      "--cluster",
      "mainnet-beta",
      "--rpc",
      RPC_A,
      "--rpc",
      RPC_B,
      "--to",
      TO_B58,
      "--asset",
      "usdt",
      "--mint",
      MAINNET_USDT_MINT_B58,
      "--key-stdin",
      "--priority-fee",
      "1000",
    ],
    {
      fetchFn: mockMain.fetchFn(),
      stdin: FROM_SEED_HEX,
      stdout: makeCaptureStream(),
      stderr: makeCaptureStream(),
    }
  );
  assert.equal(okUsdt.ok, true);
  assert.equal(okUsdt.asset, "usdt");
  assert.equal(okUsdt.mint, MAINNET_USDT_MINT_B58);

  // Mismatched --mint with --asset usdc refused
  await assert.rejects(
    () =>
      live.runCli(
        [
          "sweep",
          "--cluster",
          "mainnet-beta",
          "--rpc",
          RPC_A,
          "--rpc",
          RPC_B,
          "--to",
          TO_B58,
          "--asset",
          "usdc",
          "--mint",
          MAINNET_USDT_MINT_B58,
          "--key-stdin",
        ],
        {
          fetchFn: mockMain.fetchFn(),
          stdin: FROM_SEED_HEX,
          stdout: makeCaptureStream(),
          stderr: makeCaptureStream(),
        }
      ),
    /does not match allowlisted USDC mint/i
  );

  // Arbitrary unknown --mint refused
  await assert.rejects(
    () =>
      live.runCli(baseSweepArgs(["--mint", OTHER_B58]), {
        fetchFn: mockMain.fetchFn(),
        stdin: FROM_SEED_HEX,
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
      }),
    /not allowlisted/i
  );

  // Devnet USDT refused
  await assert.rejects(
    () =>
      live.runCli(baseSweepArgs(["--asset", "usdt"]), {
        fetchFn: mockMain.fetchFn(),
        stdin: FROM_SEED_HEX,
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
      }),
    /not allowlisted on devnet/i
  );

  // --mint remains strictly forbidden on non-sweep commands (e.g. lock)
  assert.throws(() => live.parseArgs(["lock", "--mint", DEVNET_USDC_MINT_B58]), /arbitrary mints.*rejected/i);
});

test("10. Keypair file (--keypair), URL credential scrubbing on errors, and retry fee recomputation", async () => {
  const dir = makeTmpDir();
  const keyPath = writeKeyFile(dir, "wallet.json", FROM_KP);

  // --keypair works and --timeout-ms is accepted
  const mock = new MockSweepCluster({ cluster: "devnet" });
  const res = await live.runCli(
    [
      "sweep",
      "--cluster",
      "devnet",
      "--rpc",
      RPC_A,
      "--rpc",
      RPC_B,
      "--to",
      TO_B58,
      "--keypair",
      keyPath,
      "--priority-fee",
      "1000",
      "--timeout-ms",
      "5000",
    ],
    {
      fetchFn: mock.fetchFn(),
      stdout: makeCaptureStream(),
      stderr: makeCaptureStream(),
    }
  );
  assert.equal(res.ok, true);
  assert.equal(res.from, FROM_B58);

  // Retry on BlockhashNotFound bumps priority fee AND recomputes SOL sweepLamports cleanly
  const mockRetry = new MockSweepCluster({ cluster: "devnet" });
  mockRetry.setBalance(FROM_B58, 5_000_000n);
  mockRetry.sendResultsQueue = [{ error: { code: -32002, message: "BlockhashNotFound" } }];
  const resRetry = await live.runCli(
    baseSweepArgs(["--priority-fee", "1000", "--send", "--max-send-attempts", "3"]),
    {
      fetchFn: mockRetry.fetchFn(),
      stdin: FROM_SEED_HEX,
      stdout: makeCaptureStream(),
      stderr: makeCaptureStream(),
      confirmPollMs: 0,
    }
  );
  // Attempt 1: 1000 µL/CU (failed BlockhashNotFound); Attempt 2: bumped to 2000 µL/CU -> fee = 5100, sweep = 4_994_900
  assert.equal(resRetry.ok, true);
  assert.equal(resRetry.sent, true);
  assert.equal(resRetry.attempts, 2);
  assert.equal(resRetry.priorityFeeMicroLamports, "2000");
  assert.equal(resRetry.feeLamports, "5100");
  assert.equal(resRetry.sweepLamports, "4994900");
  const lastTx = decodeTransaction(
    Buffer.from(mockRetry.sentTxs[mockRetry.sentTxs.length - 1].txBase64, "base64")
  );
  assert.equal(lastTx.instructions[2].data.readBigUInt64LE(4), 4_994_900n);

  // RPC credentials in URLs are scrubbed from errors
  const secretRpcA = "http://user:supersecret@rpc-a.devnet.mock/v2/myapikey123?api-key=secret456";
  await assert.rejects(
    async () => {
      await live.runCli(
        [
          "sweep",
          "--cluster",
          "mainnet-beta",
          "--rpc",
          secretRpcA,
          "--rpc",
          RPC_B,
          "--to",
          TO_B58,
          "--key-stdin",
        ],
        {
          fetchFn: mock.fetchFn(),
          stdin: FROM_SEED_HEX,
          stdout: makeCaptureStream(),
          stderr: makeCaptureStream(),
        }
      );
    },
    (err) => {
      assert.equal(err.message.includes("supersecret"), false);
      assert.equal(err.message.includes("myapikey123"), false);
      assert.equal(err.message.includes("secret456"), false);
      return true;
    }
  );

  // Conflicting --keypair and --key-stdin refused
  await assert.rejects(
    () =>
      live.runCli(
        [
          "sweep",
          "--cluster",
          "devnet",
          "--rpc",
          RPC_A,
          "--rpc",
          RPC_B,
          "--to",
          TO_B58,
          "--keypair",
          keyPath,
          "--key-stdin",
        ],
        {
          fetchFn: mock.fetchFn(),
          stdin: FROM_SEED_HEX,
          stdout: makeCaptureStream(),
          stderr: makeCaptureStream(),
        }
      ),
    /refusing both --keypair and --key-stdin/i
  );

  // formatHelp() documents sweep
  assert.match(live.formatHelp(), /\bsweep\b/);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("11. [AG B-M2] Empty SPL source ATA closes via CloseAccount-only sweep to reclaim 2,039,280 lamports rent; SOL sweep warns if empty ATA remains", async () => {
  const srcAta = encodePubkey(findAssociatedTokenAddressSync(FROM_KP.publicKey32, DEVNET_USDC_MINT).pubkey);
  const mock = new MockSweepCluster({ cluster: "devnet" });
  mock.setSplTokenAccount(srcAta, {
    mint: DEVNET_USDC_MINT,
    owner: FROM_KP.publicKey32,
    amount: 0n,
    lamports: 2_039_280n,
  });

  // 1. SOL sweep warns when an empty reclaimable SPL ATA still exists
  const solDry = await live.runCli(baseSweepArgs(["--asset", "sol", "--priority-fee", "1000"]), {
    fetchFn: mock.fetchFn(),
    stdin: FROM_SEED_HEX,
    stdout: makeCaptureStream(),
    stderr: makeCaptureStream(),
  });
  assert.ok(
    solDry.warnings.some((w) => /emptySplAtaRent/i.test(w) && /2039280/.test(w)),
    `expected emptySplAtaRent warning, got: ${JSON.stringify(solDry.warnings)}`
  );

  // 2. SPL sweep with default --close-ata runs close-only (zero TransferChecked, zero dest ATA creation) and reclaims rent!
  const simBefore = mock.simulatedTxs.length;
  const closeDry = await live.runCli(
    baseSweepArgs(["--asset", "usdc", "--priority-fee", "1000"]),
    {
      fetchFn: mock.fetchFn(),
      stdin: FROM_SEED_HEX,
      stdout: makeCaptureStream(),
      stderr: makeCaptureStream(),
    }
  );
  assert.equal(closeDry.ok, true);
  assert.equal(closeDry.closeOnly, true);
  assert.equal(closeDry.closesSourceAta, true);
  assert.equal(closeDry.createsDestinationAta, false);
  assert.equal(closeDry.amountUnits, "0");
  assert.equal(closeDry.reclaimedRentLamports, "2039280");
  assert.ok(mock.simulatedTxs.length > simBefore, "expected close-only tx simulation");
  const dec = decodeTransaction(Buffer.from(mock.simulatedTxs[mock.simulatedTxs.length - 1].txBase64, "base64"));
  // Only 3 instructions: SetComputeUnitLimit, SetComputeUnitPrice, SPL CloseAccount (opcode 9)
  assert.equal(dec.instructions.length, 3);
  assert.equal(dec.instructions[2].data[0], 9, "3rd instruction must be SPL Token CloseAccount (opcode 9)");
});
