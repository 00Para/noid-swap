"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

const sol = require("../src/index");
const live = require("../scripts/live");

const {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  BPF_LOADER_UPGRADEABLE_ID,
  BPF_LOADER_UPGRADEABLE_ID_B58,
  COMPUTE_BUDGET_PROGRAM_ID,
  COMPUTE_BUDGET_PROGRAM_ID_B58,
  DEVNET_GENESIS_HASH,
  DEVNET_USDC_MINT,
  DEVNET_USDC_MINT_B58,
  ESCROW_RENT_LAMPORTS,
  InstructionTag,
  KAT_LOCK_ADDRS,
  LockStatus,
  MAINNET_GENESIS_HASH,
  MAINNET_USDC_MINT,
  MAINNET_USDC_MINT_B58,
  MAINNET_USDT_MINT,
  MAINNET_USDT_MINT_B58,
  NATIVE_SOL_MINT,
  SOLANA_RENT_EXEMPT_ZERO_BYTES,
  SPL_TOKEN_2022_PROGRAM_ID_B58,
  SPL_TOKEN_PROGRAM_ID_B58,
  SYSTEM_PROGRAM_ID_B58,
  SplAccountState,
  VAULT_RENT_LAMPORTS,
  computeLockId,
  decodeInstructionData,
  decodeTransaction,
  deriveEscrowPda,
  deriveVaultPda,
  encodeLockAccount,
  encodePubkey,
  encodeSplMint,
  encodeSplTokenAccount,
  encodeUpgradeableLoaderProgram,
  encodeUpgradeableLoaderProgramData,
  findAssociatedTokenAddressSync,
  findProgramAddressSync,
  keypairFromSeed,
  keypairFromSolanaJson,
  poseidon2bAddrRaw,
} = sol;

const LIVE_JS = path.resolve(__dirname, "../scripts/live.js");
const RPC_A = "https://rpc-a.solana.mock";
const RPC_B = "https://rpc-b.solana.mock";
const MOCK_ELF_BYTES = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);

// Deterministic test fixtures (never KAT vectors!)
const SENDER_KP = keypairFromSeed(Buffer.alloc(32, 0x11));
const RECEIVER_KP = keypairFromSeed(Buffer.alloc(32, 0x22));
const FEE_PAYER_KP = keypairFromSeed(Buffer.alloc(32, 0x33));
const PROGRAM_KP = keypairFromSeed(Buffer.alloc(32, 0x44));
const UPGRADE_AUTH_KP = keypairFromSeed(Buffer.alloc(32, 0x66));
const FREEZE_AUTH_KP = keypairFromSeed(Buffer.alloc(32, 0x77));

const SENDER_B58 = encodePubkey(SENDER_KP.publicKey32);
const RECEIVER_B58 = encodePubkey(RECEIVER_KP.publicKey32);
const FEE_PAYER_B58 = encodePubkey(FEE_PAYER_KP.publicKey32);
const PROGRAM_ID_B58 = encodePubkey(PROGRAM_KP.publicKey32);
const PROGRAM_DATA_B58 = encodePubkey(
  findProgramAddressSync([PROGRAM_KP.publicKey32], BPF_LOADER_UPGRADEABLE_ID).pubkey
);
const UPGRADE_AUTH_B58 = encodePubkey(UPGRADE_AUTH_KP.publicKey32);
const FREEZE_AUTH_B58 = encodePubkey(FREEZE_AUTH_KP.publicKey32);

const TEST_SECRET = Buffer.from(
  "a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef01122334455667788",
  "hex"
);
const TEST_LOCK_ADDR = poseidon2bAddrRaw(TEST_SECRET);
const TEST_SECRET_SHA256 = crypto.createHash("sha256").update(TEST_SECRET).digest("hex");

const WRONG_SECRET = Buffer.from(
  "99887766554433221100ffeeddccbbaa0123456789abcdef0011223344556677",
  "hex"
);

const BH_1 = encodePubkey(Buffer.alloc(32, 0xa1));
const BH_2 = encodePubkey(Buffer.alloc(32, 0xa2));
const BH_3 = encodePubkey(Buffer.alloc(32, 0xa3));

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "no1d-sol-live-test-"));
}

function writeKeyFile(dir, name, kp) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, JSON.stringify(Array.from(kp.keypair64)) + "\n", { mode: 0o600 });
  return p;
}

function writeSecretFile(dir, name, secretBuf) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, secretBuf.toString("hex") + "\n", { mode: 0o600 });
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

function accountResp(ownerB58, dataBuf, { lamports = 2_477_760, executable = false } = {}) {
  return {
    context: { slot: 300_000_000 },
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
  return { context: { slot: 300_000_000 }, value: null };
}

/**
 * Deterministic offline Dual-RPC mock cluster with per-endpoint fault injection.
 */
class MockDualCluster {
  constructor({
    cluster = "devnet",
    immutable = true,
    slot = 300_000_000,
    blockTime = 1_750_000_000,
    freezeAuthority = FREEZE_AUTH_KP.publicKey32,
    rentProfile = null,
  } = {}) {
    this.cluster = cluster;
    this.genesisHash = {
      [RPC_A]: cluster === "mainnet-beta" ? MAINNET_GENESIS_HASH : DEVNET_GENESIS_HASH,
      [RPC_B]: cluster === "mainnet-beta" ? MAINNET_GENESIS_HASH : DEVNET_GENESIS_HASH,
    };
    this.slot = { [RPC_A]: slot, [RPC_B]: slot };
    this.blockHeight = { [RPC_A]: 280_000_000, [RPC_B]: 280_000_000 };
    this.blockTime = { [RPC_A]: blockTime, [RPC_B]: blockTime };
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
      { blockhash: BH_1, lastValidBlockHeight: 280_000_100 },
      { blockhash: BH_2, lastValidBlockHeight: 280_000_250 },
      { blockhash: BH_3, lastValidBlockHeight: 280_000_400 },
    ];
    this.blockhashIdx = 0;
    this.priorityFees = [{ slot, prioritizationFee: 2_500 }];
    this.simResult = { err: null, unitsConsumed: 450_000, logs: ["Program log: ok"] };
    this.simResultsQueue = null;
    this.sendResultsQueue = null;
    this.sigStatusHandler = null; // optional (url, sig, sendCount) -> status object | null
    this.onRequest = null; // optional (url, req) -> raw fetch response | undefined
    this.calls = [];
    this.rawBodies = [];
    this.sentTxs = [];
    this.simulatedTxs = [];
    this.simulatedCallOpts = [];
    this.onGetAccountInfo = null;

    this.setProgram(PROGRAM_ID_B58, PROGRAM_DATA_B58, {
      upgradeAuthority: immutable ? null : UPGRADE_AUTH_KP.publicKey32,
    });

    this.setBalance(SENDER_B58, 10_000_000_000n);
    this.setBalance(RECEIVER_B58, 5_000_000_000n);
    this.setBalance(FEE_PAYER_B58, 5_000_000_000n);

    const mintData = encodeSplMint({ decimals: 6, isInitialized: true, freezeAuthority });
    this.setAccount(DEVNET_USDC_MINT_B58, SPL_TOKEN_PROGRAM_ID_B58, mintData, { lamports: 1_461_600 });
    this.setAccount(MAINNET_USDC_MINT_B58, SPL_TOKEN_PROGRAM_ID_B58, mintData, { lamports: 1_461_600 });
    this.setAccount(MAINNET_USDT_MINT_B58, SPL_TOKEN_PROGRAM_ID_B58, mintData, { lamports: 1_461_600 });
  }

  setProgram(programIdB58, programDataB58, { upgradeAuthority = null, slot = 100n } = {}) {
    this.setAccount(
      programIdB58,
      BPF_LOADER_UPGRADEABLE_ID_B58,
      encodeUpgradeableLoaderProgram(programDataB58),
      { lamports: 1_141_440, executable: true }
    );
    this.setAccount(
      programDataB58,
      BPF_LOADER_UPGRADEABLE_ID_B58,
      encodeUpgradeableLoaderProgramData({ slot, upgradeAuthority, elfBytes: MOCK_ELF_BYTES }),
      { lamports: 500_000_000, executable: false }
    );
  }

  setAccount(pubkeyB58, ownerB58, dataBuf, opts = {}) {
    const resp = accountResp(ownerB58, dataBuf, opts);
    this.accountsA.set(pubkeyB58, resp);
    this.accountsB.set(pubkeyB58, resp);
  }

  setBalance(pubkeyB58, lamports) {
    const n = typeof lamports === "bigint" ? Number(lamports) : lamports;
    this.balancesA.set(pubkeyB58, n);
    this.balancesB.set(pubkeyB58, n);
  }

  setRentProfile(profile, endpoint = null) {
    const entries = Object.entries(profile).map(([k, v]) => [Number(k), Number(v)]);
    if (!endpoint || endpoint === RPC_A) {
      for (const [k, v] of entries) this.rentA.set(k, v);
    }
    if (!endpoint || endpoint === RPC_B) {
      for (const [k, v] of entries) this.rentB.set(k, v);
    }
  }

  setSplTokenAccount(
    taB58,
    { mint, owner, amount, state = SplAccountState.Initialized, ownerProgram = SPL_TOKEN_PROGRAM_ID_B58 }
  ) {
    const buf = encodeSplTokenAccount({ mint, owner, amount, state });
    this.setAccount(taB58, ownerProgram, buf, { lamports: Number(VAULT_RENT_LAMPORTS) });
  }

  setEscrowLock(lockFields, { programId = PROGRAM_ID_B58, lamports } = {}) {
    const isNative = Buffer.from(lockFields.mint).equals(NATIVE_SOL_MINT);
    const lockId =
      lockFields.lockId ||
      computeLockId({
        sender: lockFields.sender,
        receiver: lockFields.receiver,
        mint: lockFields.mint,
        amount: lockFields.amount,
        lockAddr: lockFields.lockAddr,
        timelock: lockFields.timelock,
      });
    const { pubkey: escrowPda, bump: escrowBump } = deriveEscrowPda(programId, lockId);
    const vaultInfo = isNative ? { pubkey: null, bump: 0 } : deriveVaultPda(programId, lockId);
    const data = encodeLockAccount({
      status: lockFields.status ?? LockStatus.Open,
      escrowBump,
      vaultBump: vaultInfo.bump,
      lockId,
      sender: lockFields.sender,
      receiver: lockFields.receiver,
      mint: lockFields.mint,
      lockAddr: lockFields.lockAddr,
      amount: lockFields.amount,
      timelock: lockFields.timelock,
      rentLamports: lockFields.rentLamports ?? ESCROW_RENT_LAMPORTS,
      revealedSecret: lockFields.revealedSecret,
    });
    const defaultLamports = isNative
      ? Number(
          ESCROW_RENT_LAMPORTS +
            (lockFields.status === LockStatus.Open ? BigInt(lockFields.amount) : 0n)
        )
      : Number(
          lockFields.status === LockStatus.Claimed
            ? ESCROW_RENT_LAMPORTS + VAULT_RENT_LAMPORTS
            : ESCROW_RENT_LAMPORTS
        );
    const escrowPdaB58 = encodePubkey(escrowPda);
    this.setAccount(escrowPdaB58, programId, data, { lamports: lamports ?? defaultLamports });
    return {
      lockId,
      lockIdHex: lockId.toString("hex"),
      escrowPda,
      escrowPdaB58,
      vaultPda: vaultInfo.pubkey,
      vaultPdaB58: vaultInfo.pubkey ? encodePubkey(vaultInfo.pubkey) : null,
    };
  }

  methodCount(method) {
    return this.calls.filter((c) => c.method === method).length;
  }

  fetchFn() {
    let simEndpointCount = 0;
    let simCached = null;
    let bhEndpointCount = 0;
    let bhCached = null;
    let sendEndpointCount = 0;
    let sendCached = null;
    let acctCallIdx = 0;

    return async (url, init) => {
      const req = JSON.parse(init.body);
      this.calls.push({ url, method: req.method, params: req.params });
      this.rawBodies.push(init.body);

      if (this.onRequest) {
        const custom = await this.onRequest(url, req);
        if (custom !== undefined) return custom;
      }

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
          return respond(this.blockHeight[url] ?? 280_000_000);
        case "getBlockTime":
          return respond(this.blockTime[url]);
        case "getBalance": {
          const pk = req.params[0];
          const map = url === RPC_A ? this.balancesA : this.balancesB;
          const val = map.has(pk) ? map.get(pk) : 0;
          return respond({ context: { slot: this.slot[url] }, value: val });
        }
        case "getMinimumBalanceForRentExemption": {
          const dataLen = req.params[0];
          const map = url === RPC_A ? this.rentA : this.rentB;
          if (!map.has(dataLen)) {
            return respondErr(-32602, `Unexpected rent dataLen in mock: ${String(dataLen)}`);
          }
          return respond(map.get(dataLen));
        }
        case "getAccountInfo": {
          const pk = req.params[0];
          const commitment = req.params[1] && req.params[1].commitment;
          acctCallIdx++;
          if (this.onGetAccountInfo) {
            const override = this.onGetAccountInfo(url, pk, acctCallIdx, commitment);
            if (override !== undefined) return respond(override);
          }
          const map = url === RPC_A ? this.accountsA : this.accountsB;
          return respond(map.has(pk) ? map.get(pk) : nullAccountResp());
        }
        case "getLatestBlockhash": {
          if (bhEndpointCount % 2 === 0) {
            bhCached = this.blockhashes[Math.min(this.blockhashIdx, this.blockhashes.length - 1)];
            this.blockhashIdx++;
          }
          bhEndpointCount++;
          return respond({ context: { slot: this.slot[url] }, value: bhCached });
        }
        case "isBlockhashValid": {
          const bh = req.params[0];
          const valid = this.blockhashes.some((b) => b.blockhash === bh);
          return respond({ context: { slot: this.slot[url] }, value: valid });
        }
        case "getRecentPrioritizationFees":
          return respond(this.priorityFees);
        case "simulateTransaction": {
          const txB64 = req.params[0];
          if (url === RPC_A) {
            this.simulatedTxs.push(decodeTransaction(Buffer.from(txB64, "base64")));
            this.simulatedCallOpts.push(req.params[1] || {});
          }
          if (this.simResultsQueue) {
            if (simEndpointCount % 2 === 0) {
              simCached =
                this.simResultsQueue.length > 0 ? this.simResultsQueue.shift() : this.simResult;
            }
            simEndpointCount++;
            return respond({ context: { slot: this.slot[url] }, value: simCached });
          }
          return respond({ context: { slot: this.slot[url] }, value: this.simResult });
        }
        case "sendTransaction": {
          const txB64 = req.params[0];
          const decoded = decodeTransaction(Buffer.from(txB64, "base64"));
          if (url === RPC_A) {
            this.sentTxs.push(decoded);
          }
          if (this.sendResultsQueue) {
            if (sendEndpointCount % 2 === 0) {
              sendCached =
                this.sendResultsQueue.length > 0 ? this.sendResultsQueue.shift() : { ok: true };
            }
            sendEndpointCount++;
            if (sendCached && sendCached.rpcError) {
              return respondErr(sendCached.rpcError.code ?? -32002, sendCached.rpcError.message);
            }
          }
          return respond(decoded.signature);
        }
        case "getSignatureStatuses": {
          const sig = req.params[0][0];
          if (this.sigStatusHandler) {
            const st = this.sigStatusHandler(url, sig, this.sentTxs.length);
            return respond({ context: { slot: this.slot[url] }, value: [st] });
          }
          return respond({
            context: { slot: this.slot[url] },
            value: [
              {
                slot: this.slot[url],
                confirmations: null,
                err: null,
                confirmationStatus: "finalized",
              },
            ],
          });
        }
        default:
          return respondErr(-32601, `Unexpected RPC method in mock: ${req.method}`);
      }
    };
  }
}

async function runWithMock(argv, cluster, extraOpts = {}) {
  const stdout = makeCaptureStream();
  const stderr = makeCaptureStream();
  const rpcArgs = argv.includes("--rpc") ? [] : ["--rpc", RPC_A, "--rpc", RPC_B];
  const fullArgv = [...argv, ...rpcArgs];
  const result = await live.runCli(fullArgv, {
    fetchFn: cluster ? cluster.fetchFn() : undefined,
    stdout,
    stderr,
    env: {},
    confirmTimeoutMs: 25,
    confirmPollMs: 1,
    stdoutStat: { isFile: () => false },
    ...extraOpts,
  });
  return { result, stdoutText: stdout.text(), stderrText: stderr.text() };
}

// ================================================================== keygen, address, balance, check-program

test("01. keygen writes valid 64-byte Solana JSON with mode 0600 and never leaks private key bytes", async () => {
  const dir = makeTmpDir();
  const outPath = path.join(dir, "keys", "alice.json");
  const stdout = makeCaptureStream();
  const stderr = makeCaptureStream();

  const res = await live.runCli(["keygen", "--out", outPath], { stdout, stderr, env: {} });
  assert.equal(res.outPath, outPath);
  assert.equal(fs.statSync(outPath).mode & 0o777, 0o600);

  const arr = JSON.parse(fs.readFileSync(outPath, "utf8"));
  assert.equal(arr.length, 64);
  const kp = keypairFromSolanaJson(arr);
  assert.equal(encodePubkey(kp.publicKey32), res.address);

  assert.equal(stdout.text().includes(kp.secretKey32.toString("hex")), false);
  assert.equal(stdout.text().includes(arr.slice(0, 8).join(",")), false);
  assert.equal(stderr.text().includes(kp.secretKey32.toString("hex")), false);
  assert.deepEqual(Object.keys(JSON.parse(stdout.text())).sort(), ["address", "outPath"]);
});

test("02. keygen refuses to overwrite existing key file without --force, and preserves mode 0600 with --force", async () => {
  const dir = makeTmpDir();
  const outPath = path.join(dir, "bob.json");
  const first = await live.runCli(["keygen", "--out", outPath], {
    stdout: makeCaptureStream(),
    stderr: makeCaptureStream(),
    env: {},
  });

  await assert.rejects(
    () =>
      live.runCli(["keygen", "--out", outPath], {
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
        env: {},
      }),
    /refusing to overwrite/i
  );

  fs.chmodSync(outPath, 0o644);
  const second = await live.runCli(["keygen", "--out", outPath, "--force"], {
    stdout: makeCaptureStream(),
    stderr: makeCaptureStream(),
    env: {},
  });
  assert.notEqual(second.address, first.address);
  assert.equal(fs.statSync(outPath).mode & 0o777, 0o600);
});

test("03. address prints Base58 pubkey and NEVER leaks key bytes on malformed or mismatched key files", async () => {
  const dir = makeTmpDir();
  const goodKey = writeKeyFile(dir, "good.json", SENDER_KP);
  const res = await live.runCli(["address", "--key", goodKey], {
    stdout: makeCaptureStream(),
    stderr: makeCaptureStream(),
    env: {},
  });
  assert.equal(res.address, SENDER_B58);

  const sentinel = "TOP_SECRET_LEAK_MARKER_777";
  const badJsonPath = path.join(dir, "bad-json.json");
  fs.writeFileSync(badJsonPath, `{broken:${sentinel}`, { mode: 0o600 });
  await assert.rejects(
    () =>
      live.runCli(["address", "--key", badJsonPath], {
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
        env: {},
      }),
    (err) => {
      assert.match(err.message, /malformed JSON/i);
      assert.equal(err.message.includes(sentinel), false);
      return true;
    }
  );

  const badElemPath = path.join(dir, "bad-elem.json");
  const badArr = Array.from(SENDER_KP.keypair64);
  badArr[0] = sentinel;
  fs.writeFileSync(badElemPath, JSON.stringify(badArr), { mode: 0o600 });
  await assert.rejects(
    () =>
      live.runCli(["address", "--key", badElemPath], {
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
        env: {},
      }),
    (err) => {
      assert.match(err.message, /invalid Solana JSON keypair/i);
      assert.equal(err.message.includes(sentinel), false);
      return true;
    }
  );

  const mismatchPath = path.join(dir, "mismatch.json");
  const mismatchArr = Array.from(SENDER_KP.keypair64);
  mismatchArr[63] ^= 0xff;
  fs.writeFileSync(mismatchPath, JSON.stringify(mismatchArr), { mode: 0o600 });
  await assert.rejects(
    () =>
      live.runCli(["address", "--key", mismatchPath], {
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
        env: {},
      }),
    /invalid Solana JSON keypair/i
  );
});

test("04. balance queries dual-RPC SOL + SPL ATA balance, surfaces frozen ATA status, and refuses Devnet USDT", async () => {
  const cluster = new MockDualCluster({ cluster: "devnet" });
  const usdcAta = encodePubkey(
    findAssociatedTokenAddressSync(SENDER_KP.publicKey32, DEVNET_USDC_MINT).pubkey
  );
  cluster.setSplTokenAccount(usdcAta, {
    mint: DEVNET_USDC_MINT,
    owner: SENDER_KP.publicKey32,
    amount: 250_500_000n,
    state: SplAccountState.Frozen,
  });

  const { result } = await runWithMock(
    ["balance", "--address", SENDER_B58, "--asset", "usdc", "--cluster", "devnet"],
    cluster
  );
  assert.equal(result.solLamports, "10000000000");
  assert.equal(result.sol, "10.000000000");
  assert.equal(result.token.ata, usdcAta);
  assert.equal(result.token.amountUnits, "250500000");
  assert.equal(result.token.amount, "250.500000");
  assert.equal(result.token.state, "Frozen");
  assert.equal(result.token.isFrozen, true);
  assert.equal(result.token.stablecoinIssuerFreezeRisk, true);
  assert.ok(result.warnings.some((w) => /FROZEN/i.test(w)));

  // Missing ATA returns exists: false cleanly
  const { result: missingAta } = await runWithMock(
    ["balance", "--address", RECEIVER_B58, "--asset", "usdc", "--cluster", "devnet"],
    cluster
  );
  assert.equal(missingAta.token.exists, false);
  assert.equal(missingAta.token.state, "Missing");

  // Devnet USDT fails closed
  await assert.rejects(
    () =>
      runWithMock(["balance", "--address", SENDER_B58, "--asset", "usdt", "--cluster", "devnet"], cluster),
    /not allowlisted on devnet/i
  );

  // Mainnet USDT resolves pinned MAINNET_USDT_MINT ATA cleanly
  const mainnet = new MockDualCluster({ cluster: "mainnet-beta", immutable: true });
  const usdtAta = encodePubkey(
    findAssociatedTokenAddressSync(SENDER_KP.publicKey32, MAINNET_USDT_MINT).pubkey
  );
  mainnet.setSplTokenAccount(usdtAta, {
    mint: MAINNET_USDT_MINT,
    owner: SENDER_KP.publicKey32,
    amount: 42_000_000n,
  });
  const { result: mainUsdt } = await runWithMock(
    ["balance", "--address", SENDER_B58, "--asset", "usdt", "--cluster", "mainnet-beta"],
    mainnet
  );
  assert.equal(mainUsdt.token.mint, MAINNET_USDT_MINT_B58);
  assert.equal(mainUsdt.token.ata, usdtAta);
  assert.equal(mainUsdt.token.amount, "42.000000");
  assert.equal(mainUsdt.token.isFrozen, false);
});

test("05. check-program passes immutable Mainnet, fails closed on mutable Mainnet, warns on mutable Devnet, rejects reserved IDs", async () => {
  const mainnetOk = new MockDualCluster({ cluster: "mainnet-beta", immutable: true });
  const { result } = await runWithMock(
    ["check-program", "--cluster", "mainnet-beta", "--program-id", PROGRAM_ID_B58],
    mainnetOk
  );
  assert.equal(result.immutable, true);
  assert.equal(result.upgradeAuthority, null);
  assert.equal(result.genesisHash, MAINNET_GENESIS_HASH);

  const mainnetMut = new MockDualCluster({ cluster: "mainnet-beta", immutable: false });
  await assert.rejects(
    () =>
      runWithMock(
        ["check-program", "--cluster", "mainnet-beta", "--program-id", PROGRAM_ID_B58],
        mainnetMut
      ),
    /mutable program/i
  );

  const devnetMut = new MockDualCluster({ cluster: "devnet", immutable: false });
  const { result: devRes } = await runWithMock(
    ["check-program", "--cluster", "devnet", "--program-id", PROGRAM_ID_B58],
    devnetMut
  );
  assert.equal(devRes.immutable, false);
  assert.equal(devRes.upgradeAuthority, UPGRADE_AUTH_B58);
  assert.match(devRes.warning, /WARNING: Program/i);

  await assert.rejects(
    () =>
      runWithMock(
        ["check-program", "--cluster", "devnet", "--program-id", SYSTEM_PROGRAM_ID_B58],
        devnetMut
      ),
    /refusing reserved Solana/i
  );
});

// ================================================================== lock

test("06. lock Native SOL dry-run simulates without broadcasting and builds valid 2-ix transaction", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const cluster = new MockDualCluster({ cluster: "devnet" });

  const { result } = await runWithMock(
    [
      "lock",
      "--key", senderKey,
      "--program-id", PROGRAM_ID_B58,
      "--receiver", RECEIVER_B58,
      "--asset", "sol",
      "--amount-units", "50000000",
      "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
      "--timelock", "1750003600",
    ],
    cluster
  );
  assert.equal(result.dryRun, true);
  assert.equal(result.sent, false);
  assert.equal(result.signature, null);
  assert.equal(result.simulation.ok, true);
  assert.equal(cluster.methodCount("simulateTransaction"), 2);
  assert.equal(cluster.methodCount("sendTransaction"), 0);
  assert.equal(cluster.simulatedCallOpts[0].sigVerify, false);
  assert.equal(cluster.simulatedCallOpts[0].replaceRecentBlockhash, true);

  const decoded = decodeTransaction(Buffer.from(result.txBase64, "base64"));
  assert.equal(decoded.signaturesValid, false);
  assert.deepEqual(decoded.signatures[0], Buffer.alloc(64, 0));
  assert.equal(decoded.instructions.length, 2);
  assert.ok(decoded.instructions[0].programId.equals(COMPUTE_BUDGET_PROGRAM_ID));
  assert.equal(decoded.instructions[1].keys.length, 3);
  const initData = decodeInstructionData(decoded.instructions[1].data);
  assert.equal(initData.tag, InstructionTag.InitLock);
  assert.equal(initData.amount, 50_000_000n);
});

test("07. lock Native SOL --send simulates then broadcasts and confirms", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const cluster = new MockDualCluster({ cluster: "devnet" });

  const { result } = await runWithMock(
    [
      "lock",
      "--key", senderKey,
      "--program-id", PROGRAM_ID_B58,
      "--receiver", RECEIVER_B58,
      "--asset", "sol",
      "--amount-units", "50000000",
      "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
      "--timelock", "1750003600",
      "--send",
    ],
    cluster
  );
  assert.equal(result.dryRun, false);
  assert.equal(result.sent, true);
  assert.equal(result.confirmed, true);
  assert.equal(cluster.methodCount("simulateTransaction"), 2);
  assert.equal(cluster.methodCount("sendTransaction"), 2);
  assert.equal(cluster.sentTxs.length, 1);
});

test("08. lock SPL Devnet USDC and Mainnet USDT/USDC pin exact mints and emit stablecoinIssuerFreezeRisk warning", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);

  for (const [clusterName, asset, expectedMint, expectedMintB58] of [
    ["devnet", "usdc", DEVNET_USDC_MINT, DEVNET_USDC_MINT_B58],
    ["mainnet-beta", "usdt", MAINNET_USDT_MINT, MAINNET_USDT_MINT_B58],
    ["mainnet-beta", "usdc", MAINNET_USDC_MINT, MAINNET_USDC_MINT_B58],
  ]) {
    const cluster = new MockDualCluster({ cluster: clusterName, immutable: true });
    const senderAta = encodePubkey(
      findAssociatedTokenAddressSync(SENDER_KP.publicKey32, expectedMint).pubkey
    );
    cluster.setSplTokenAccount(senderAta, {
      mint: expectedMint,
      owner: SENDER_KP.publicKey32,
      amount: 100_000_000n,
    });

    const { result } = await runWithMock(
      [
        "lock",
        "--cluster", clusterName,
        "--key", senderKey,
        "--program-id", PROGRAM_ID_B58,
        "--receiver", RECEIVER_B58,
        "--asset", asset,
        "--amount-units", "25000000",
        "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
        "--timelock", "1750003600",
        "--send",
      ],
      cluster
    );
    assert.equal(result.sent, true);
    assert.equal(result.mint, expectedMintB58);
    assert.equal(result.senderAta, senderAta);
    assert.equal(result.stablecoinIssuerFreezeRisk, true);
    assert.equal(result.mintFreezeAuthority, FREEZE_AUTH_B58);
    assert.ok(result.warnings.some((w) => /stablecoinIssuerFreezeRisk/i.test(w)));
    assert.equal(cluster.sentTxs[0].instructions[1].keys.length, 7);
  }
});

test("09. lock refuses mutable Mainnet program, omitted Mainnet --program-id, and --allow-single-rpc on Mainnet", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const baseArgs = [
    "lock",
    "--cluster", "mainnet-beta",
    "--key", senderKey,
    "--receiver", RECEIVER_B58,
    "--asset", "sol",
    "--amount-units", "5000000",
    "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
    "--timelock", "1750003600",
  ];

  const cImm = new MockDualCluster({ cluster: "mainnet-beta", immutable: true });
  await assert.rejects(() => runWithMock(baseArgs, cImm), /missing required --program-id/i);

  const cMut = new MockDualCluster({ cluster: "mainnet-beta", immutable: false });
  await assert.rejects(
    () => runWithMock([...baseArgs, "--program-id", PROGRAM_ID_B58], cMut),
    /mutable program/i
  );

  await assert.rejects(
    () => runWithMock([...baseArgs, "--program-id", PROGRAM_ID_B58, "--allow-single-rpc"], cImm),
    /--allow-single-rpc is forbidden on mainnet-beta/i
  );
});

test("10. lock refuses wrong genesis hash and dual-RPC disagreements (clock skew, balance skew)", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const args = [
    "lock",
    "--cluster", "mainnet-beta",
    "--key", senderKey,
    "--program-id", PROGRAM_ID_B58,
    "--receiver", RECEIVER_B58,
    "--asset", "sol",
    "--amount-units", "5000000",
    "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
    "--timelock", "1750003600",
  ];

  const wrongGen = new MockDualCluster({ cluster: "mainnet-beta" });
  wrongGen.genesisHash[RPC_B] = DEVNET_GENESIS_HASH;
  await assert.rejects(() => runWithMock(args, wrongGen), /genesis hash mismatch/i);

  const clockSkew = new MockDualCluster({ cluster: "mainnet-beta" });
  clockSkew.blockTime[RPC_B] = clockSkew.blockTime[RPC_A] + 90;
  await assert.rejects(() => runWithMock(args, clockSkew), /blockTime skew/i);

  const balSkew = new MockDualCluster({ cluster: "mainnet-beta" });
  balSkew.balancesB.set(SENDER_B58, 42);
  await assert.rejects(() => runWithMock(args, balSkew), /balance disagreement/i);
});

test("11. lock refuses ALL 5 public test-vector lock_addrs before making any RPC call", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  assert.equal(KAT_LOCK_ADDRS.length, 5);

  for (const kat of KAT_LOCK_ADDRS) {
    const cluster = new MockDualCluster({ cluster: "devnet" });
    await assert.rejects(
      () =>
        runWithMock(
          [
            "lock",
            "--key", senderKey,
            "--program-id", PROGRAM_ID_B58,
            "--receiver", RECEIVER_B58,
            "--asset", "sol",
            "--amount-units", "5000000",
            "--lock-addr", kat.toString("hex"),
            "--timelock", "1750003600",
          ],
          cluster
        ),
      /PUBLIC TEST-VECTOR/i
    );
    assert.equal(cluster.calls.length, 0);
  }
});

test("12. lock refuses amount == 0, self-swap, and invalid receiver pubkeys", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const cluster = new MockDualCluster({ cluster: "devnet" });
  const base = [
    "lock",
    "--key", senderKey,
    "--program-id", PROGRAM_ID_B58,
    "--asset", "sol",
    "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
    "--timelock", "1750003600",
  ];

  await assert.rejects(
    () => runWithMock([...base, "--receiver", RECEIVER_B58, "--amount-units", "0"], cluster),
    /must be in \[1,/i
  );
  await assert.rejects(
    () => runWithMock([...base, "--receiver", SENDER_B58, "--amount-units", "5000000"], cluster),
    /self-swap/i
  );
  for (const badRecv of [SYSTEM_PROGRAM_ID_B58, PROGRAM_ID_B58]) {
    await assert.rejects(
      () => runWithMock([...base, "--receiver", badRecv, "--amount-units", "5000000"], cluster),
      /invalid receiver/i
    );
  }
  await assert.rejects(
    () =>
      runWithMock(
        [
          "lock",
          "--key", senderKey,
          "--program-id", PROGRAM_ID_B58,
          "--receiver", DEVNET_USDC_MINT_B58,
          "--asset", "usdc",
          "--amount-units", "1000000",
          "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
          "--timelock", "1750003600",
        ],
        cluster
      ),
    /invalid receiver/i
  );
});

test("13. lock rejects Devnet USDT, unknown --asset, arbitrary --mint, and on-chain Token-2022 mints", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const cluster = new MockDualCluster({ cluster: "devnet" });

  await assert.rejects(
    () =>
      runWithMock(
        [
          "lock",
          "--key", senderKey,
          "--program-id", PROGRAM_ID_B58,
          "--receiver", RECEIVER_B58,
          "--asset", "usdt",
          "--amount-units", "1000000",
          "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
          "--timelock", "1750003600",
        ],
        cluster
      ),
    /not allowlisted on devnet/i
  );

  await assert.rejects(
    () =>
      runWithMock(
        [
          "lock",
          "--key", senderKey,
          "--program-id", PROGRAM_ID_B58,
          "--receiver", RECEIVER_B58,
          "--asset", "bonk",
          "--amount-units", "1000000",
          "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
          "--timelock", "1750003600",
        ],
        cluster
      ),
    /only allowlisted assets/i
  );

  await assert.rejects(
    () =>
      runWithMock(
        [
          "lock",
          "--key", senderKey,
          "--program-id", PROGRAM_ID_B58,
          "--receiver", RECEIVER_B58,
          "--asset", "usdc",
          "--mint", DEVNET_USDC_MINT_B58,
          "--amount-units", "1000000",
          "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
          "--timelock", "1750003600",
        ],
        cluster
      ),
    /arbitrary mints.*rejected/i
  );

  // On-chain Token-2022 mint rejected
  const t22 = new MockDualCluster({ cluster: "devnet" });
  const senderAta = encodePubkey(
    findAssociatedTokenAddressSync(SENDER_KP.publicKey32, DEVNET_USDC_MINT).pubkey
  );
  t22.setAccount(DEVNET_USDC_MINT_B58, SPL_TOKEN_2022_PROGRAM_ID_B58, encodeSplMint({ decimals: 6 }));
  t22.setSplTokenAccount(senderAta, {
    mint: DEVNET_USDC_MINT,
    owner: SENDER_KP.publicKey32,
    amount: 50_000_000n,
  });
  await assert.rejects(
    () =>
      runWithMock(
        [
          "lock",
          "--key", senderKey,
          "--program-id", PROGRAM_ID_B58,
          "--receiver", RECEIVER_B58,
          "--asset", "usdc",
          "--amount-units", "1000000",
          "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
          "--timelock", "1750003600",
        ],
        t22
      ),
    /Token-2022/i
  );
});

test("14. lock enforces Native SOL 890,880 lamport rent-exemption minimum floor for zero-balance receiver", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const cluster = new MockDualCluster({ cluster: "devnet" });
  cluster.setBalance(RECEIVER_B58, 0n);

  await assert.rejects(
    () =>
      runWithMock(
        [
          "lock",
          "--key", senderKey,
          "--program-id", PROGRAM_ID_B58,
          "--receiver", RECEIVER_B58,
          "--asset", "sol",
          "--amount-units", String(SOLANA_RENT_EXEMPT_ZERO_BYTES - 1n),
          "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
          "--timelock", "1750003600",
        ],
        cluster
      ),
    /amount < 890880 lamports for zero-balance receiver/i
  );

  const { result: floorOk } = await runWithMock(
    [
      "lock",
      "--key", senderKey,
      "--program-id", PROGRAM_ID_B58,
      "--receiver", RECEIVER_B58,
      "--asset", "sol",
      "--amount-units", String(SOLANA_RENT_EXEMPT_ZERO_BYTES),
      "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
      "--timelock", "1750003600",
    ],
    cluster
  );
  assert.equal(floorOk.amountUnits, "890880");

  cluster.setBalance(RECEIVER_B58, 1_000_000n);
  const { result: fundedOk } = await runWithMock(
    [
      "lock",
      "--key", senderKey,
      "--program-id", PROGRAM_ID_B58,
      "--receiver", RECEIVER_B58,
      "--asset", "sol",
      "--amount-units", "100000",
      "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
      "--timelock", "1750003600",
    ],
    cluster
  );
  assert.equal(fundedOk.amountUnits, "100000");
});

test("15. lock refuses --durable-nonce / --nonce-account flags (audit INFO-1)", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const cluster = new MockDualCluster({ cluster: "devnet" });
  const base = [
    "lock",
    "--key", senderKey,
    "--program-id", PROGRAM_ID_B58,
    "--receiver", RECEIVER_B58,
    "--asset", "sol",
    "--amount-units", "5000000",
    "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
    "--timelock", "1750003600",
  ];

  for (const flag of ["--durable-nonce", "--nonce-account", "--nonce", "--durable-nonce=foo"]) {
    await assert.rejects(() => runWithMock([...base, flag], cluster), /INFO-1.*durable nonce/i);
  }
  assert.equal(cluster.calls.length, 0);
});

test("16. lock enforces timelock > blockTime and minimum lock window (600s default, --min-lock-secs override)", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const cluster = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  const mk = (tl, extra = []) => [
    "lock",
    "--key", senderKey,
    "--program-id", PROGRAM_ID_B58,
    "--receiver", RECEIVER_B58,
    "--asset", "sol",
    "--amount-units", "5000000",
    "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
    "--timelock", String(tl),
    ...extra,
  ];

  await assert.rejects(() => runWithMock(mk(1_750_000_000), cluster), /strictly greater than consensus blockTime/i);
  await assert.rejects(() => runWithMock(mk(1_750_000_300), cluster), /shorter than minimum required 600s/i);

  const { result } = await runWithMock(mk(1_750_000_120, ["--min-lock-secs", "60"]), cluster);
  assert.equal(result.lockWindowSecs, "120");
});

test("17. lock SPL funding gates refuse frozen sender_ta, wrong owner, and insufficient balance", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const cluster = new MockDualCluster({ cluster: "devnet" });
  const senderAta = encodePubkey(
    findAssociatedTokenAddressSync(SENDER_KP.publicKey32, DEVNET_USDC_MINT).pubkey
  );
  const args = [
    "lock",
    "--key", senderKey,
    "--program-id", PROGRAM_ID_B58,
    "--receiver", RECEIVER_B58,
    "--asset", "usdc",
    "--amount-units", "10000000",
    "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
    "--timelock", "1750003600",
  ];

  // Frozen
  cluster.setSplTokenAccount(senderAta, {
    mint: DEVNET_USDC_MINT,
    owner: SENDER_KP.publicKey32,
    amount: 50_000_000n,
    state: SplAccountState.Frozen,
  });
  await assert.rejects(() => runWithMock(args, cluster), /FROZEN/i);

  // Wrong owner
  cluster.setSplTokenAccount(senderAta, {
    mint: DEVNET_USDC_MINT,
    owner: RECEIVER_KP.publicKey32,
    amount: 50_000_000n,
    state: SplAccountState.Initialized,
  });
  await assert.rejects(() => runWithMock(args, cluster), /owner mismatch/i);

  // Insufficient balance
  cluster.setSplTokenAccount(senderAta, {
    mint: DEVNET_USDC_MINT,
    owner: SENDER_KP.publicKey32,
    amount: 1_000_000n,
    state: SplAccountState.Initialized,
  });
  await assert.rejects(() => runWithMock(args, cluster), /insufficient sender USDC balance/i);
});

test("18. lock refuses existing lock (no double-lock), priority fee above cap, and blocks broadcast on simulation failure", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const base = [
    "lock",
    "--key", senderKey,
    "--program-id", PROGRAM_ID_B58,
    "--receiver", RECEIVER_B58,
    "--asset", "sol",
    "--amount-units", "5000000",
    "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
    "--timelock", "1750003600",
  ];

  // Priority fee above default 100_000 cap
  const cCap = new MockDualCluster({ cluster: "devnet" });
  await assert.rejects(
    () => runWithMock([...base, "--priority-fee", "100001"], cCap),
    /exceeds --max-priority-fee cap/i
  );

  // Existing lock refused
  const cExists = new MockDualCluster({ cluster: "devnet" });
  cExists.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });
  await assert.rejects(() => runWithMock(base, cExists), /already exists.*double-lock/i);

  // Simulation failure blocks --send broadcast
  const cSimFail = new MockDualCluster({ cluster: "devnet" });
  cSimFail.simResult = {
    err: { InstructionError: [1, { Custom: 7 }] },
    unitsConsumed: 10_000,
    logs: ["Program failed"],
  };
  await assert.rejects(
    () => runWithMock([...base, "--send"], cSimFail),
    /preflight simulation failed/i
  );
  assert.equal(cSimFail.methodCount("sendTransaction"), 0);
});

// ================================================================== claim

test("19. claim refuses secret on argv (--secret, --preimage, --s, --x, -s, -x, and = forms)", async () => {
  const dir = makeTmpDir();
  const recvKey = writeKeyFile(dir, "recv.json", RECEIVER_KP);
  const cluster = new MockDualCluster({ cluster: "devnet" });
  const secretHex = TEST_SECRET.toString("hex");
  const lockIdHex = "11".repeat(32);

  for (const badArgv of [
    ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--secret", secretHex],
    ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, `--secret=${secretHex}`],
    ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--preimage", secretHex],
    ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, `--preimage=${secretHex}`],
    ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--s", secretHex],
    ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--x", secretHex],
    ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "-s", secretHex],
    ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "-x", secretHex],
  ]) {
    await assert.rejects(() => runWithMock(badArgv, cluster), /never accepted on the command line/i);
  }
  assert.equal(cluster.calls.length, 0);
});

test("20. claim refuses interactive TTY stdin when --secret-file is omitted", async () => {
  const dir = makeTmpDir();
  const recvKey = writeKeyFile(dir, "recv.json", RECEIVER_KP);
  const cluster = new MockDualCluster({ cluster: "devnet" });

  await assert.rejects(
    () =>
      runWithMock(
        ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", "22".repeat(32)],
        cluster,
        { stdinIsTTY: true }
      ),
    /refusing interactive TTY stdin/i
  );
  assert.equal(cluster.calls.length, 0);
});

test("21. claim redacts txBase64 by default (zero secret leak) and refuses --emit-signed-tx to regular-file stdout", async () => {
  const dir = makeTmpDir();
  const recvKey = writeKeyFile(dir, "recv.json", RECEIVER_KP);
  const secretFile = writeSecretFile(dir, "secret.hex", TEST_SECRET);
  const cluster = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  const { lockIdHex } = cluster.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });

  const { result, stdoutText, stderrText } = await runWithMock(
    ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--secret-file", secretFile],
    cluster
  );
  assert.equal(result.dryRun, true);
  assert.equal(result.txBase64, null);
  assert.equal(result.txBase64Redacted, true);
  assert.equal(result.secretHash, TEST_SECRET_SHA256);
  assert.equal(result.simulation.skipped, true);
  assert.equal(stdoutText.includes(TEST_SECRET.toString("hex")), false);
  assert.equal(stdoutText.includes(TEST_SECRET.toString("base64")), false);
  assert.equal(stderrText.includes(TEST_SECRET.toString("hex")), false);
  assert.equal(cluster.methodCount("simulateTransaction"), 0);
  assert.equal(cluster.methodCount("sendTransaction"), 0);

  // Regular-file stdout refused for --emit-signed-tx
  await assert.rejects(
    () =>
      runWithMock(
        [
          "claim",
          "--key", recvKey,
          "--program-id", PROGRAM_ID_B58,
          "--lock-id", lockIdHex,
          "--secret-file", secretFile,
          "--emit-signed-tx",
        ],
        cluster,
        { stdoutStat: { isFile: () => true } }
      ),
    /stdout is a regular file/i
  );

  // Non-file stdout + piped non-TTY stdin succeeds and emits valid signed Native SOL Claim tx
  const { result: emitted } = await runWithMock(
    ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--emit-signed-tx"],
    cluster,
    { stdin: TEST_SECRET.toString("hex") + "\n", stdinIsTTY: false, stdoutStat: { isFile: () => false } }
  );
  assert.equal(emitted.txBase64Redacted, false);
  const decoded = decodeTransaction(Buffer.from(emitted.txBase64, "base64"));
  assert.equal(decoded.signaturesValid, true);
  assert.equal(decoded.instructions.length, 3);
  assert.equal(decoded.instructions[0].data.readUInt32LE(1), 700_000);
  const claimData = decodeInstructionData(decoded.instructions[2].data);
  assert.equal(claimData.tag, InstructionTag.Claim);
  assert.ok(claimData.secret.equals(TEST_SECRET));
});

test("22. claim refuses wrong secret (Poseidon2b mismatch) locally BEFORE RPC/simulation/broadcast", async () => {
  const dir = makeTmpDir();
  const recvKey = writeKeyFile(dir, "recv.json", RECEIVER_KP);
  const wrongFile = writeSecretFile(dir, "wrong.hex", WRONG_SECRET);

  // With --lock-addr: fails with 0 RPC calls!
  const c0 = new MockDualCluster({ cluster: "devnet" });
  await assert.rejects(
    () =>
      runWithMock(
        [
          "claim",
          "--key", recvKey,
          "--program-id", PROGRAM_ID_B58,
          "--sender", SENDER_B58,
          "--receiver", RECEIVER_B58,
          "--asset", "sol",
          "--amount-units", "5000000",
          "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
          "--timelock", "1750003600",
          "--secret-file", wrongFile,
        ],
        c0
      ),
    /before RPC/i
  );
  assert.equal(c0.calls.length, 0);

  // With --lock-id only: fails after getEscrowLock, BEFORE simulateTransaction/sendTransaction!
  const c1 = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  const { lockIdHex } = c1.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });
  await assert.rejects(
    () =>
      runWithMock(
        ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--secret-file", wrongFile, "--send"],
        c1
      ),
    /Poseidon2b verification failed/i
  );
  assert.equal(c1.methodCount("simulateTransaction"), 0);
  assert.equal(c1.methodCount("sendTransaction"), 0);
});

test("23. claim enforces role check (receiver only) and Open status (refuses Claimed, Refunded, missing)", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const recvKey = writeKeyFile(dir, "recv.json", RECEIVER_KP);
  const secretFile = writeSecretFile(dir, "secret.hex", TEST_SECRET);
  const cluster = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });

  // Missing lock
  await assert.rejects(
    () =>
      runWithMock(
        ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", "33".repeat(32), "--secret-file", secretFile],
        cluster
      ),
    /does not exist/i
  );

  // Wrong role key
  const { lockIdHex } = cluster.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });
  await assert.rejects(
    () =>
      runWithMock(
        ["claim", "--key", senderKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--secret-file", secretFile],
        cluster
      ),
    /is not lock\.receiver/i
  );

  // Refunded status
  cluster.setEscrowLock({
    status: LockStatus.Refunded,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });
  await assert.rejects(
    () =>
      runWithMock(
        ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--secret-file", secretFile],
        cluster
      ),
    /status is Refunded, expected Open/i
  );

  // Claimed status
  cluster.setEscrowLock({
    status: LockStatus.Claimed,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
    revealedSecret: TEST_SECRET,
  });
  await assert.rejects(
    () =>
      runWithMock(
        ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--secret-file", secretFile],
        cluster
      ),
    /status is Claimed, expected Open/i
  );
  assert.equal(cluster.methodCount("simulateTransaction"), 0);
});

test("24. claim enforces claimCutoff (refuses past cutoff, allows with --ignore-cutoff, ALWAYS refuses expired)", async () => {
  const dir = makeTmpDir();
  const recvKey = writeKeyFile(dir, "recv.json", RECEIVER_KP);
  const secretFile = writeSecretFile(dir, "secret.hex", TEST_SECRET);
  const timelock = 1_750_001_000n;

  const cCut = new MockDualCluster({ cluster: "devnet", blockTime: Number(timelock) - 100 });
  const { lockIdHex } = cCut.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock,
  });

  await assert.rejects(
    () => runWithMock(["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--secret-file", secretFile], cCut),
    /past claim cutoff/i
  );
  assert.equal(cCut.methodCount("simulateTransaction"), 0);

  const { result } = await runWithMock(
    ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--secret-file", secretFile, "--ignore-cutoff"],
    cCut
  );
  assert.ok(result.warnings.some((w) => /--ignore-cutoff/i.test(w)));

  // Expired lock refused even WITH --ignore-cutoff
  cCut.blockTime[RPC_A] = Number(timelock);
  cCut.blockTime[RPC_B] = Number(timelock);
  await assert.rejects(
    () =>
      runWithMock(
        ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--secret-file", secretFile, "--ignore-cutoff"],
        cCut
      ),
    /lock expired/i
  );
});

test("25. claim enforces compute unit budget bounds [600_000..1_400_000]", async () => {
  const dir = makeTmpDir();
  const recvKey = writeKeyFile(dir, "recv.json", RECEIVER_KP);
  const secretFile = writeSecretFile(dir, "secret.hex", TEST_SECRET);
  const cluster = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  const { lockIdHex } = cluster.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });

  await assert.rejects(
    () =>
      runWithMock(
        ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--secret-file", secretFile, "--compute-units", "599999"],
        cluster
      ),
    /out of allowed range \[600000, 1400000\]/i
  );
  await assert.rejects(
    () =>
      runWithMock(
        ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--secret-file", secretFile, "--compute-units", "1400001"],
        cluster
      ),
    /out of allowed range \[600000, 1400000\]/i
  );

  const { result } = await runWithMock(
    ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--secret-file", secretFile, "--compute-units", "600000"],
    cluster
  );
  assert.equal(result.computeUnits, 600_000);
});

test("26. claim SPL pre-reveal freeze guard blocks frozen vault_pda BEFORE simulation or broadcast", async () => {
  const dir = makeTmpDir();
  const recvKey = writeKeyFile(dir, "recv.json", RECEIVER_KP);
  const secretFile = writeSecretFile(dir, "secret.hex", TEST_SECRET);
  const recvAta = encodePubkey(
    findAssociatedTokenAddressSync(RECEIVER_KP.publicKey32, DEVNET_USDC_MINT).pubkey
  );

  const cluster = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  const { lockIdHex, escrowPda, vaultPdaB58 } = cluster.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: DEVNET_USDC_MINT,
    amount: 10_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });
  cluster.setSplTokenAccount(vaultPdaB58, {
    mint: DEVNET_USDC_MINT,
    owner: escrowPda,
    amount: 10_000_000n,
    state: SplAccountState.Frozen,
  });
  cluster.setSplTokenAccount(recvAta, {
    mint: DEVNET_USDC_MINT,
    owner: RECEIVER_KP.publicKey32,
    amount: 0n,
  });

  await assert.rejects(
    () =>
      runWithMock(
        ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--secret-file", secretFile, "--send"],
        cluster
      ),
    /vault PDA.*FROZEN/i
  );
  assert.equal(cluster.methodCount("simulateTransaction"), 0);
  assert.equal(cluster.methodCount("sendTransaction"), 0);
});

test("27. claim SPL pre-reveal freeze guard blocks frozen receiver_ta BEFORE simulation or broadcast", async () => {
  const dir = makeTmpDir();
  const recvKey = writeKeyFile(dir, "recv.json", RECEIVER_KP);
  const secretFile = writeSecretFile(dir, "secret.hex", TEST_SECRET);
  const recvAta = encodePubkey(
    findAssociatedTokenAddressSync(RECEIVER_KP.publicKey32, DEVNET_USDC_MINT).pubkey
  );

  const cluster = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  const { lockIdHex, escrowPda, vaultPdaB58 } = cluster.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: DEVNET_USDC_MINT,
    amount: 10_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });
  cluster.setSplTokenAccount(vaultPdaB58, {
    mint: DEVNET_USDC_MINT,
    owner: escrowPda,
    amount: 10_000_000n,
  });
  cluster.setSplTokenAccount(recvAta, {
    mint: DEVNET_USDC_MINT,
    owner: RECEIVER_KP.publicKey32,
    amount: 0n,
    state: SplAccountState.Frozen,
  });

  await assert.rejects(
    () =>
      runWithMock(
        ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--secret-file", secretFile, "--send"],
        cluster
      ),
    /receiver token account.*FROZEN/i
  );
  assert.equal(cluster.methodCount("simulateTransaction"), 0);
  assert.equal(cluster.methodCount("sendTransaction"), 0);
});

test("28. claim SPL auto-prepends CreateAtaIdempotentIx when receiver ATA missing and enforces ATA rent (2,039,280 lamports)", async () => {
  const dir = makeTmpDir();
  const recvKey = writeKeyFile(dir, "recv.json", RECEIVER_KP);
  const secretFile = writeSecretFile(dir, "secret.hex", TEST_SECRET);

  const cluster = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  const { lockIdHex, escrowPda, vaultPdaB58 } = cluster.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: DEVNET_USDC_MINT,
    amount: 15_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });
  cluster.setSplTokenAccount(vaultPdaB58, {
    mint: DEVNET_USDC_MINT,
    owner: escrowPda,
    amount: 15_000_000n,
  });

  // Underfunded receiver lacks ATA rent -> refused BEFORE revealing secret
  cluster.setBalance(RECEIVER_B58, 1_500_000n);
  await assert.rejects(
    () =>
      runWithMock(
        ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--secret-file", secretFile],
        cluster
      ),
    /lacks SOL for ATA rent/i
  );
  assert.equal(cluster.methodCount("simulateTransaction"), 0);

  // Funded receiver -> 4-ix tx with CreateAtaIdempotentIx prepended before 5-account Claim
  cluster.setBalance(RECEIVER_B58, 5_000_000_000n);
  const { result } = await runWithMock(
    ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--secret-file", secretFile, "--send"],
    cluster
  );
  assert.equal(result.sent, true);
  assert.equal(result.autoCreateAta, true);
  assert.equal(result.instructionCount, 4);
  const tx = cluster.sentTxs[0];
  assert.equal(tx.instructions.length, 4);
  assert.ok(tx.instructions[2].programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID));
  assert.deepEqual(tx.instructions[2].data, Buffer.from([1]));
  assert.equal(tx.instructions[3].keys.length, 5);
});

test("29. claim SPL 5-account claim with separate --fee-payer-key keeps receiver as readonly signer", async () => {
  const dir = makeTmpDir();
  const recvKey = writeKeyFile(dir, "recv.json", RECEIVER_KP);
  const payerKey = writeKeyFile(dir, "payer.json", FEE_PAYER_KP);
  const secretFile = writeSecretFile(dir, "secret.hex", TEST_SECRET);
  const recvAta = encodePubkey(
    findAssociatedTokenAddressSync(RECEIVER_KP.publicKey32, MAINNET_USDT_MINT).pubkey
  );

  const cluster = new MockDualCluster({
    cluster: "mainnet-beta",
    immutable: true,
    blockTime: 1_750_000_000,
  });
  const { lockIdHex, escrowPda, vaultPdaB58 } = cluster.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: MAINNET_USDT_MINT,
    amount: 50_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });
  cluster.setSplTokenAccount(vaultPdaB58, {
    mint: MAINNET_USDT_MINT,
    owner: escrowPda,
    amount: 50_000_000n,
  });
  cluster.setSplTokenAccount(recvAta, {
    mint: MAINNET_USDT_MINT,
    owner: RECEIVER_KP.publicKey32,
    amount: 0n,
  });

  const { result } = await runWithMock(
    [
      "claim",
      "--cluster", "mainnet-beta",
      "--key", recvKey,
      "--fee-payer-key", payerKey,
      "--program-id", PROGRAM_ID_B58,
      "--lock-id", lockIdHex,
      "--secret-file", secretFile,
      "--send",
    ],
    cluster
  );
  assert.equal(result.sent, true);
  assert.equal(result.autoCreateAta, false);
  assert.equal(result.receiverReadonlySigner, true);
  assert.equal(result.instructionCount, 3);

  const tx = cluster.sentTxs[0];
  assert.equal(tx.signaturesValid, true);
  assert.equal(tx.header.numRequiredSignatures, 2);
  assert.equal(tx.header.numReadonlySignedAccounts, 1);
  assert.ok(tx.accountKeys[0].equals(FEE_PAYER_KP.publicKey32));
  assert.ok(tx.accountKeys[1].equals(RECEIVER_KP.publicKey32));
  assert.equal(tx.instructions[2].keys.length, 5);
  assert.equal(tx.instructions[2].keys[0].isSigner, true);
  assert.equal(tx.instructions[2].keys[0].isWritable, false);
});

test("30. claim Native SOL refuses < 890,880 lamports for zero-balance receiver and underfunded escrow_pda.lamports BEFORE revealing secret", async () => {
  const dir = makeTmpDir();
  const recvKey = writeKeyFile(dir, "recv.json", RECEIVER_KP);
  const payerKey = writeKeyFile(dir, "payer.json", FEE_PAYER_KP);
  const secretFile = writeSecretFile(dir, "secret.hex", TEST_SECRET);

  const cRent = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  cRent.setBalance(RECEIVER_B58, 0n);
  const { lockIdHex: subLockId } = cRent.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 500_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });
  await assert.rejects(
    () =>
      runWithMock(
        [
          "claim",
          "--key", recvKey,
          "--fee-payer-key", payerKey,
          "--program-id", PROGRAM_ID_B58,
          "--lock-id", subLockId,
          "--secret-file", secretFile,
          "--send",
        ],
        cRent
      ),
    /rent-exemption floor.*refusing before revealing secret/i
  );
  assert.equal(cRent.methodCount("simulateTransaction"), 0);
  assert.equal(cRent.methodCount("sendTransaction"), 0);

  // Underfunded escrow_pda.lamports (< amount + escrow rent) refused BEFORE revealing secret
  const cUnderfundedEscrow = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  const { lockIdHex: underId } = cUnderfundedEscrow.setEscrowLock(
    {
      status: LockStatus.Open,
      sender: SENDER_KP.publicKey32,
      receiver: RECEIVER_KP.publicKey32,
      mint: NATIVE_SOL_MINT,
      amount: 5_000_000n,
      lockAddr: TEST_LOCK_ADDR,
      timelock: 1_750_003_600n,
    },
    { lamports: Number(5_000_000n + ESCROW_RENT_LAMPORTS - 1n) }
  );
  await assert.rejects(
    () =>
      runWithMock(
        ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", underId, "--secret-file", secretFile, "--send"],
        cUnderfundedEscrow
      ),
    /escrow_pda lamports.*refusing before revealing secret/i
  );
  assert.equal(cUnderfundedEscrow.methodCount("simulateTransaction"), 0);
  assert.equal(cUnderfundedEscrow.methodCount("sendTransaction"), 0);

  // SIMD-0437 (built on SIMD-0194) Step 3 rent-reduced cluster
  // (`lamports_per_byte = 2,575`: 0B=329,600, 165B=754,475, 228B=916,700):
  // claim MUST succeed when escrow_pda.lamports === amount + lock.rentLamports AND live escrow rent matches,
  // and refuse rentLamports === 0!
  const cSimd437 = new MockDualCluster({
    cluster: "devnet",
    blockTime: 1_750_000_000,
    rentProfile: { 0: 329_600, 165: 754_475, 228: 916_700 },
  });
  const reducedRent = 916_700n;
  const { lockIdHex: simdId } = cSimd437.setEscrowLock(
    {
      status: LockStatus.Open,
      sender: SENDER_KP.publicKey32,
      receiver: RECEIVER_KP.publicKey32,
      mint: NATIVE_SOL_MINT,
      amount: 5_000_000n,
      lockAddr: TEST_LOCK_ADDR,
      timelock: 1_750_003_600n,
      rentLamports: reducedRent,
    },
    { lamports: Number(5_000_000n + reducedRent) }
  );
  const { result: simdClaim } = await runWithMock(
    ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", simdId, "--secret-file", secretFile, "--send"],
    cSimd437
  );
  assert.equal(simdClaim.confirmed, true);

  const cZeroRent = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  const { lockIdHex: zeroRentId } = cZeroRent.setEscrowLock(
    {
      status: LockStatus.Open,
      sender: SENDER_KP.publicKey32,
      receiver: RECEIVER_KP.publicKey32,
      mint: NATIVE_SOL_MINT,
      amount: 5_000_000n,
      lockAddr: TEST_LOCK_ADDR,
      timelock: 1_750_003_600n,
      rentLamports: 0n,
    },
    { lamports: Number(5_000_000n + ESCROW_RENT_LAMPORTS) }
  );
  await assert.rejects(
    () =>
      runWithMock(
        ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", zeroRentId, "--secret-file", secretFile, "--send"],
        cZeroRent
      ),
    /escrow_pda lamports.*refusing before revealing secret/i
  );
});

test("31. claim --send blockhash-refresh + priority-fee retry recovers on BlockhashNotFound", async () => {
  const dir = makeTmpDir();
  const recvKey = writeKeyFile(dir, "recv.json", RECEIVER_KP);
  const secretFile = writeSecretFile(dir, "secret.hex", TEST_SECRET);
  const cluster = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  const { lockIdHex } = cluster.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });

  cluster.sendResultsQueue = [
    { rpcError: { code: -32002, message: "Transaction simulation failed: Blockhash not found" } },
    { ok: true },
  ];

  const { result } = await runWithMock(
    [
      "claim",
      "--key", recvKey,
      "--program-id", PROGRAM_ID_B58,
      "--lock-id", lockIdHex,
      "--secret-file", secretFile,
      "--priority-fee", "5000",
      "--max-priority-fee", "25000",
      "--send",
    ],
    cluster
  );

  assert.equal(result.sent, true);
  assert.equal(result.confirmed, true);
  assert.equal(result.attempts, 2);
  assert.equal(result.attemptHistory[0].recentBlockhash, BH_1);
  assert.equal(result.attemptHistory[0].priorityFeeMicroLamports, "5000");
  assert.equal(result.attemptHistory[1].recentBlockhash, BH_2);
  assert.equal(result.attemptHistory[1].priorityFeeMicroLamports, "10000");
  assert.equal(cluster.simulatedTxs.length, 0);
  assert.equal(cluster.sentTxs.length, 2);
  assert.equal(cluster.sentTxs[1].instructions[1].data.readBigUInt64LE(1), 10_000n);
});

test("32. claim --send confirmation timeout triggers fresh blockhash + bumped priority fee retry, bounded by cap", async () => {
  const dir = makeTmpDir();
  const recvKey = writeKeyFile(dir, "recv.json", RECEIVER_KP);
  const secretFile = writeSecretFile(dir, "secret.hex", TEST_SECRET);
  const cluster = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  const { lockIdHex } = cluster.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });

  // First signature never lands (returns null until confirmSignature times out); second confirms!
  cluster.sigStatusHandler = (_url, _sig, sendCount) => {
    if (sendCount === 1) return null;
    return { slot: 300_000_005, confirmations: null, err: null, confirmationStatus: "finalized" };
  };

  const { result } = await runWithMock(
    [
      "claim",
      "--key", recvKey,
      "--program-id", PROGRAM_ID_B58,
      "--lock-id", lockIdHex,
      "--secret-file", secretFile,
      "--priority-fee", "60000",
      "--max-priority-fee", "80000",
      "--send",
    ],
    cluster,
    { confirmTimeoutMs: 12, confirmPollMs: 1 }
  );

  assert.equal(result.confirmed, true);
  assert.equal(result.attempts, 2);
  assert.equal(result.attemptHistory[0].priorityFeeMicroLamports, "60000");
  assert.equal(result.attemptHistory[1].priorityFeeMicroLamports, "80000"); // clamped to cap!
  assert.equal(result.recentBlockhash, BH_2);
});

test("32b. claim --send retry avoids double-send if on-chain state already transitioned to Claimed during timeout", async () => {
  const dir = makeTmpDir();
  const recvKey = writeKeyFile(dir, "recv.json", RECEIVER_KP);
  const secretFile = writeSecretFile(dir, "secret.hex", TEST_SECRET);
  const cluster = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  const { lockIdHex } = cluster.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });

  // Signature status lags (null -> timeout), while lock IS actually Claimed on-chain!
  cluster.sigStatusHandler = () => {
    cluster.setEscrowLock({
      status: LockStatus.Claimed,
      sender: SENDER_KP.publicKey32,
      receiver: RECEIVER_KP.publicKey32,
      mint: NATIVE_SOL_MINT,
      amount: 5_000_000n,
      lockAddr: TEST_LOCK_ADDR,
      timelock: 1_750_003_600n,
      revealedSecret: TEST_SECRET,
    });
    return null;
  };

  const { result } = await runWithMock(
    ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--secret-file", secretFile, "--send"],
    cluster,
    { confirmTimeoutMs: 10, confirmPollMs: 1 }
  );
  assert.equal(result.confirmed, true);
  assert.equal(result.attempts, 1);
  assert.equal(cluster.sentTxs.length, 1);
});

// ================================================================== status & watch

test("33. status accepts --lock-id OR full 6 params, checks consistency, and reports SPL vault & timing gates", async () => {
  const cluster = new MockDualCluster({
    cluster: "mainnet-beta",
    immutable: true,
    blockTime: 1_750_000_800,
  });
  const timelock = 1_750_001_000n;
  const { lockIdHex, escrowPda, vaultPdaB58 } = cluster.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: MAINNET_USDC_MINT,
    amount: 12_500_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock,
  });
  cluster.setSplTokenAccount(vaultPdaB58, {
    mint: MAINNET_USDC_MINT,
    owner: escrowPda,
    amount: 12_500_000n,
  });

  const { result } = await runWithMock(
    [
      "status",
      "--cluster", "mainnet-beta",
      "--program-id", PROGRAM_ID_B58,
      "--sender", SENDER_B58,
      "--receiver", RECEIVER_B58,
      "--asset", "usdc",
      "--amount-units", "12500000",
      "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
      "--timelock", String(timelock),
    ],
    cluster
  );
  assert.equal(result.lockId, lockIdHex);
  assert.equal(result.status, "Open");
  assert.equal(result.secondsRemaining, 200);
  assert.equal(result.claimCutoffReached, true);
  assert.equal(result.refundReady, false);
  assert.equal(result.preimageFound, false);
  assert.equal(result.revealedSecretHash, null);
  assert.equal(result.vault.vaultPda, vaultPdaB58);
  assert.equal(result.mintState.freezeAuthority, FREEZE_AUTH_B58);

  // Disagreement between --lock-id and full params -> REFUSED
  await assert.rejects(
    () =>
      runWithMock(
        [
          "status",
          "--cluster", "mainnet-beta",
          "--program-id", PROGRAM_ID_B58,
          "--lock-id", "ff".repeat(32),
          "--sender", SENDER_B58,
          "--receiver", RECEIVER_B58,
          "--asset", "usdc",
          "--amount-units", "12500000",
          "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
          "--timelock", String(timelock),
        ],
        cluster
      ),
    /disagrees with lock_id derived/i
  );

  // Partial param mismatch against on-chain lock -> REFUSED
  await assert.rejects(
    () =>
      runWithMock(
        [
          "status",
          "--cluster", "mainnet-beta",
          "--program-id", PROGRAM_ID_B58,
          "--lock-id", lockIdHex,
          "--receiver", FEE_PAYER_B58,
        ],
        cluster
      ),
    /--receiver.*disagrees with on-chain LockAccount\.receiver/i
  );
});

test("34. status hides revealed_secret by default, enforces non-file stdout for --print-secret, and verifies Poseidon2b integrity", async () => {
  const cluster = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_500 });
  const { lockIdHex } = cluster.setEscrowLock({
    status: LockStatus.Claimed,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
    revealedSecret: TEST_SECRET,
  });

  const { result: hidden, stdoutText } = await runWithMock(
    ["status", "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex],
    cluster
  );
  assert.equal(hidden.preimageFound, true);
  assert.equal(hidden.revealedSecretHash, TEST_SECRET_SHA256);
  assert.equal(hidden.revealedSecret, undefined);
  assert.equal(stdoutText.includes(TEST_SECRET.toString("hex")), false);

  await assert.rejects(
    () =>
      runWithMock(
        ["status", "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--print-secret"],
        cluster,
        { stdoutStat: { isFile: () => true } }
      ),
    /stdout is a regular file/i
  );

  const { result: shown } = await runWithMock(
    ["status", "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--print-secret"],
    cluster,
    { stdoutStat: { isFile: () => false } }
  );
  assert.equal(shown.revealedSecret, TEST_SECRET.toString("hex"));

  // Corrupt revealed_secret fails poseidon2bAddrRaw check
  cluster.setEscrowLock({
    status: LockStatus.Claimed,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
    revealedSecret: WRONG_SECRET,
  });
  await assert.rejects(
    () => runWithMock(["status", "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex], cluster),
    /poseidon2bAddrRaw\(revealed_secret\) does not match/i
  );
});

test("35. watch extracts revealed_secret via dual-RPC getAccountInfo (zero archival calls, zero fs writes) and guards --print-secret", async () => {
  const cluster = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  const { lockIdHex, escrowPdaB58 } = cluster.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });

  let escrowReads = 0;
  cluster.onGetAccountInfo = (_url, pk) => {
    if (pk === escrowPdaB58) {
      escrowReads++;
      if (escrowReads >= 3) {
        cluster.setEscrowLock({
          status: LockStatus.Claimed,
          sender: SENDER_KP.publicKey32,
          receiver: RECEIVER_KP.publicKey32,
          mint: NATIVE_SOL_MINT,
          amount: 5_000_000n,
          lockAddr: TEST_LOCK_ADDR,
          timelock: 1_750_003_600n,
          revealedSecret: TEST_SECRET,
        });
      }
    }
    return undefined;
  };

  const poisonFs = {
    writeFileSync() { throw new Error("FORBIDDEN fs.writeFileSync in watch"); },
    writeFile() { throw new Error("FORBIDDEN fs.writeFile in watch"); },
    appendFileSync() { throw new Error("FORBIDDEN fs.appendFileSync in watch"); },
    openSync() { throw new Error("FORBIDDEN fs.openSync in watch"); },
    mkdirSync() { throw new Error("FORBIDDEN fs.mkdirSync in watch"); },
  };

  let fakeNow = 1_000_000;
  const { result, stdoutText, stderrText } = await runWithMock(
    ["watch", "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--poll-ms", "0", "--timeout-secs", "60"],
    cluster,
    {
      fs: poisonFs,
      nowFn: () => fakeNow,
      sleepFn: async () => { fakeNow += 2_000; },
    }
  );
  assert.equal(result.watch.polls, 2);
  assert.equal(result.watch.stoppedBecause, "claimed");
  assert.equal(result.preimageFound, true);
  assert.equal(result.revealedSecretHash, TEST_SECRET_SHA256);
  assert.equal(result.revealedSecret, undefined);
  assert.equal(stdoutText.includes(TEST_SECRET.toString("hex")), false);
  assert.equal(stderrText.includes(TEST_SECRET.toString("hex")), false);

  const methods = new Set(cluster.calls.map((c) => c.method));
  assert.equal(methods.has("getSignaturesForAddress"), false);
  assert.equal(methods.has("getTransaction"), false);
  assert.equal(methods.has("getBlock"), false);

  // Regular-file stdout refused for watch --print-secret
  await assert.rejects(
    () =>
      runWithMock(
        ["watch", "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--print-secret"],
        cluster,
        { fs: poisonFs, stdoutStat: { isFile: () => true } }
      ),
    /stdout is a regular file/i
  );

  // Non-file stdout with watch --print-secret prints verified revealedSecret
  const { result: watchShown } = await runWithMock(
    ["watch", "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--print-secret"],
    cluster,
    { fs: poisonFs, stdoutStat: { isFile: () => false } }
  );
  assert.equal(watchShown.revealedSecret, TEST_SECRET.toString("hex"));
});

test("36. watch exits cleanly on Refunded and on --timeout-secs expiration", async () => {
  const cRef = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_004_000 });
  const { lockIdHex } = cRef.setEscrowLock({
    status: LockStatus.Refunded,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });
  const { result: refunded } = await runWithMock(
    ["watch", "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--poll-ms", "0"],
    cRef
  );
  assert.equal(refunded.watch.stoppedBecause, "refunded");
  assert.equal(refunded.preimageFound, false);

  // Timeout expiration while Open
  const cOpen = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  cOpen.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });
  let fakeNow = 5_000_000;
  const { result: timedOut } = await runWithMock(
    ["watch", "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--poll-ms", "0", "--timeout-secs", "4"],
    cOpen,
    {
      nowFn: () => fakeNow,
      sleepFn: async () => { fakeNow += 2_000; },
    }
  );
  assert.equal(timedOut.watch.stoppedBecause, "timeout");
  assert.equal(timedOut.watch.polls, 3);
});

// ================================================================== refund & close

test("37. refund is refused before timelock, refused by receiver, and refused when SPL accounts are frozen", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const recvKey = writeKeyFile(dir, "recv.json", RECEIVER_KP);
  const timelock = 1_750_003_600n;

  const cluster = new MockDualCluster({ cluster: "devnet", blockTime: Number(timelock) - 1 });
  const { lockIdHex, escrowPda, vaultPdaB58 } = cluster.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: DEVNET_USDC_MINT,
    amount: 10_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock,
  });
  const senderAta = encodePubkey(
    findAssociatedTokenAddressSync(SENDER_KP.publicKey32, DEVNET_USDC_MINT).pubkey
  );
  cluster.setSplTokenAccount(vaultPdaB58, {
    mint: DEVNET_USDC_MINT,
    owner: escrowPda,
    amount: 10_000_000n,
  });
  cluster.setSplTokenAccount(senderAta, {
    mint: DEVNET_USDC_MINT,
    owner: SENDER_KP.publicKey32,
    amount: 0n,
  });

  await assert.rejects(
    () => runWithMock(["refund", "--key", senderKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex], cluster),
    /too early to refund/i
  );

  // At exact timelock: wrong role rejected
  cluster.blockTime[RPC_A] = Number(timelock);
  cluster.blockTime[RPC_B] = Number(timelock);
  await assert.rejects(
    () => runWithMock(["refund", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex], cluster),
    /is not lock\.sender/i
  );

  // Frozen vault_pda rejected
  cluster.setSplTokenAccount(vaultPdaB58, {
    mint: DEVNET_USDC_MINT,
    owner: escrowPda,
    amount: 10_000_000n,
    state: SplAccountState.Frozen,
  });
  await assert.rejects(
    () => runWithMock(["refund", "--key", senderKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex], cluster),
    /vault PDA.*FROZEN/i
  );

  // Frozen sender_ta rejected
  cluster.setSplTokenAccount(vaultPdaB58, {
    mint: DEVNET_USDC_MINT,
    owner: escrowPda,
    amount: 10_000_000n,
  });
  cluster.setSplTokenAccount(senderAta, {
    mint: DEVNET_USDC_MINT,
    owner: SENDER_KP.publicKey32,
    amount: 0n,
    state: SplAccountState.Frozen,
  });
  await assert.rejects(
    () => runWithMock(["refund", "--key", senderKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex], cluster),
    /sender token account.*FROZEN/i
  );
  assert.equal(cluster.methodCount("simulateTransaction"), 0);
});

test("38. refund succeeds at exact timelock and --and-close builds atomic [SetComputeUnitPrice, Refund, Close] tx", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const timelock = 1_750_003_600n;
  const cluster = new MockDualCluster({ cluster: "devnet", blockTime: Number(timelock) });
  const { lockIdHex, escrowPda, vaultPdaB58 } = cluster.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: DEVNET_USDC_MINT,
    amount: 10_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock,
  });
  const senderAta = encodePubkey(
    findAssociatedTokenAddressSync(SENDER_KP.publicKey32, DEVNET_USDC_MINT).pubkey
  );
  cluster.setSplTokenAccount(vaultPdaB58, {
    mint: DEVNET_USDC_MINT,
    owner: escrowPda,
    amount: 10_000_000n,
  });
  cluster.setSplTokenAccount(senderAta, {
    mint: DEVNET_USDC_MINT,
    owner: SENDER_KP.publicKey32,
    amount: 0n,
  });

  // Plain refund dry-run (2 instructions)
  const { result: dry } = await runWithMock(
    ["refund", "--key", senderKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex],
    cluster
  );
  assert.equal(dry.dryRun, true);
  assert.equal(dry.andClose, false);
  assert.equal(dry.instructionCount, 2);
  assert.equal(cluster.methodCount("sendTransaction"), 0);

  // --and-close --send (3 instructions: SetComputeUnitPrice + Refund + Close)
  const { result: liveRes } = await runWithMock(
    ["refund", "--key", senderKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--and-close", "--send"],
    cluster
  );
  assert.equal(liveRes.sent, true);
  assert.equal(liveRes.andClose, true);
  assert.equal(liveRes.instructionCount, 3);
  const tx = cluster.sentTxs[0];
  assert.equal(tx.signaturesValid, true);
  assert.equal(tx.instructions.length, 3);
  assert.equal(decodeInstructionData(tx.instructions[1].data).tag, InstructionTag.Refund);
  assert.equal(tx.instructions[1].keys.length, 5);
  assert.equal(decodeInstructionData(tx.instructions[2].data).tag, InstructionTag.Close);
  assert.equal(tx.instructions[2].keys.length, 2);

  // Simulation failure blocks refund --send broadcast
  const cSimFail = new MockDualCluster({ cluster: "devnet", blockTime: Number(timelock) });
  cSimFail.simResult = { err: { InstructionError: [1, { Custom: 11 }] }, unitsConsumed: 8_000, logs: [] };
  const { lockIdHex: natId } = cSimFail.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock,
  });
  await assert.rejects(
    () => runWithMock(["refund", "--key", senderKey, "--program-id", PROGRAM_ID_B58, "--lock-id", natId, "--send"], cSimFail),
    /preflight simulation failed/i
  );
  assert.equal(cSimFail.methodCount("sendTransaction"), 0);
});

test("39. close refuses Open locks and receiver keys, and blocks broadcast on simulation failure", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const recvKey = writeKeyFile(dir, "recv.json", RECEIVER_KP);
  const cluster = new MockDualCluster({ cluster: "devnet" });

  const { lockIdHex } = cluster.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: DEVNET_USDC_MINT,
    amount: 10_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });
  await assert.rejects(
    () => runWithMock(["close", "--key", senderKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex], cluster),
    /never close an Open lock/i
  );

  cluster.setEscrowLock({
    status: LockStatus.Claimed,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: DEVNET_USDC_MINT,
    amount: 10_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
    revealedSecret: TEST_SECRET,
  });
  await assert.rejects(
    () => runWithMock(["close", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex], cluster),
    /only sender can close/i
  );

  cluster.simResult = { err: { InstructionError: [1, { Custom: 9 }] }, unitsConsumed: 5_000, logs: [] };
  await assert.rejects(
    () => runWithMock(["close", "--key", senderKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--send"], cluster),
    /preflight simulation failed/i
  );
  assert.equal(cluster.methodCount("sendTransaction"), 0);
});

test("40. close succeeds by sender on Claimed (reclaims 4,517,040 lamports for SPL) and Refunded locks", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const cluster = new MockDualCluster({ cluster: "devnet" });

  const { lockIdHex } = cluster.setEscrowLock({
    status: LockStatus.Claimed,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: DEVNET_USDC_MINT,
    amount: 10_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
    revealedSecret: TEST_SECRET,
  });
  const { result: claimedClose } = await runWithMock(
    ["close", "--key", senderKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--send"],
    cluster
  );
  assert.equal(claimedClose.sent, true);
  assert.equal(claimedClose.previousStatus, "Claimed");
  assert.equal(
    claimedClose.escrowLamportsReclaimed,
    String(ESCROW_RENT_LAMPORTS + VAULT_RENT_LAMPORTS) // 4,517,040
  );
  assert.equal(decodeInstructionData(cluster.sentTxs[0].instructions[1].data).tag, InstructionTag.Close);

  cluster.setEscrowLock({
    status: LockStatus.Refunded,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: DEVNET_USDC_MINT,
    amount: 10_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });
  const { result: refundedClose } = await runWithMock(
    ["close", "--key", senderKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex],
    cluster
  );
  assert.equal(refundedClose.dryRun, true);
  assert.equal(refundedClose.previousStatus, "Refunded");
});

// ================================================================== Subprocess CLI smoke test

test("41. subprocess CLI smoke test: --help exits 0, secret-on-argv and --durable-nonce exit 1", () => {
  const help = spawnSync(process.execPath, [LIVE_JS, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  for (const cmd of [
    "keygen",
    "address",
    "balance",
    "status",
    "watch",
    "lock",
    "claim",
    "refund",
    "close",
    "check-program",
  ]) {
    assert.ok(help.stdout.includes(cmd), `help output missing command ${cmd}`);
  }

  const secretRefusal = spawnSync(
    process.execPath,
    [LIVE_JS, "claim", "--secret", TEST_SECRET.toString("hex")],
    { encoding: "utf8" }
  );
  assert.equal(secretRefusal.status, 1);
  assert.match(secretRefusal.stderr, /never accepted on the command line/i);
  assert.equal(secretRefusal.stderr.includes(TEST_SECRET.toString("hex")), false);

  const nonceRefusal = spawnSync(
    process.execPath,
    [LIVE_JS, "lock", "--durable-nonce", SENDER_B58],
    { encoding: "utf8" }
  );
  assert.equal(nonceRefusal.status, 1);
  assert.match(nonceRefusal.stderr, /INFO-1.*durable nonce/i);
});

// ================================================================== Audit Regression Suite

test("42. CRITICAL-1: dry-run claim transmits ZERO secret bytes, claim --send has no single-RPC veto, and Program data logs are redacted", async () => {
  const dir = makeTmpDir();
  const recvKey = writeKeyFile(dir, "recv.json", RECEIVER_KP);
  const secretFile = writeSecretFile(dir, "secret.hex", TEST_SECRET);

  // (a) Dry-run claim: ZERO simulateTransaction, ZERO sendTransaction, ZERO secret bytes in any RPC payload
  const cDry = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  const { lockIdHex } = cDry.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });

  const { result: dryRes, stdoutText } = await runWithMock(
    ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--secret-file", secretFile],
    cDry
  );
  assert.equal(dryRes.dryRun, true);
  assert.deepEqual(dryRes.simulation, {
    skipped: true,
    reason: "dry-run claim never transmits secret to remote RPCs",
  });
  assert.equal(cDry.methodCount("simulateTransaction"), 0);
  assert.equal(cDry.methodCount("sendTransaction"), 0);
  const allWirePayloads = cDry.rawBodies.join("\n");
  assert.equal(allWirePayloads.includes(TEST_SECRET.toString("hex")), false);
  assert.equal(allWirePayloads.includes(TEST_SECRET.toString("base64")), false);
  assert.equal(stdoutText.includes(TEST_SECRET.toString("hex")), false);

  // (b) claim --send: bypasses simulateTransaction veto gate — malicious RPC_A rejecting sendTransaction
  // CANNOT block honest RPC_B from receiving & confirming Claim in parallel!
  const cSplit = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  cSplit.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });
  cSplit.onRequest = (url, req) => {
    if (req.method === "sendTransaction" && url === RPC_A) {
      // Malicious RPC_A refuses broadcast (and even echoes a Program data: line in its error!)
      return {
        ok: true,
        status: 200,
        json: async () => ({
          jsonrpc: "2.0",
          id: req.id,
          error: {
            code: -32002,
            message: `Malicious refusal Program data: ${TEST_SECRET.toString("base64")}`,
          },
        }),
      };
    }
    return undefined;
  };

  const { result: sendRes, stdoutText: sendStdout } = await runWithMock(
    ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--secret-file", secretFile, "--send"],
    cSplit
  );
  assert.equal(sendRes.sent, true);
  assert.equal(sendRes.confirmed, true);
  assert.equal(sendRes.simulation.skipped, true);
  assert.equal(cSplit.methodCount("simulateTransaction"), 0);
  assert.equal(cSplit.methodCount("sendTransaction"), 2); // Sent in parallel to BOTH endpoints!
  assert.equal(sendStdout.includes(TEST_SECRET.toString("base64")), false);

  // (c) Log & error redaction strips "Program data:" lines carrying HtlcEvent::Claimed secret bytes
  const redacted = live.redactProgramDataLogs([
    "Program log: Claimed",
    `Program data: ${TEST_SECRET.toString("base64")}`,
    "Program success",
  ]);
  assert.deepEqual(redacted, [
    "Program log: Claimed",
    "Program data: <redacted>",
    "Program success",
  ]);
  const safeErr = live.sanitizeClaimErrorText(
    `Error logs: Program data: ${TEST_SECRET.toString("base64")} end`
  );
  assert.equal(safeErr.includes(TEST_SECRET.toString("base64")), false);
  assert.match(safeErr, /Program data: <redacted>/);
});

test("43. CRITICAL-2: real subprocess node -e confirms awaited watch defaultSleep and rpc confirmSignature sleep stay alive across multiple ticks", () => {
  const solDir = path.resolve(__dirname, "..");

  // Subprocess 1: standalone `live.js watch` using REAL defaultSleep across 3 ticks with zero other handles
  const watchScript = `
    const live = require(${JSON.stringify(LIVE_JS)});
    const sol = require(${JSON.stringify(path.join(solDir, "src/index.js"))});
    const programKp = sol.keypairFromSeed(Buffer.alloc(32, 0x44));
    const programIdB58 = sol.encodePubkey(programKp.publicKey32);
    const pdB58 = sol.encodePubkey(sol.findProgramAddressSync([programKp.publicKey32], sol.BPF_LOADER_UPGRADEABLE_ID).pubkey);
    const progData = sol.encodeUpgradeableLoaderProgram(pdB58);
    const pdData = sol.encodeUpgradeableLoaderProgramData({ slot: 1n, upgradeAuthority: null, elfBytes: Buffer.from([0x7f, 0x45, 0x4c, 0x46]) });
    const lockIdHex = "11".repeat(32);
    const fetchFn = async (_url, init) => {
      const req = JSON.parse(init.body);
      const ok = (result) => ({ ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: req.id, result }) });
      if (req.method === "getGenesisHash") return ok(sol.DEVNET_GENESIS_HASH);
      if (req.method === "getSlot") return ok(100);
      if (req.method === "getBlockTime") return ok(1750000000);
      if (req.method === "getAccountInfo") {
        if (req.params[0] === programIdB58) return ok({ context: { slot: 100 }, value: { owner: sol.BPF_LOADER_UPGRADEABLE_ID_B58, executable: true, lamports: 1000, data: [progData.toString("base64"), "base64"] } });
        if (req.params[0] === pdB58) return ok({ context: { slot: 100 }, value: { owner: sol.BPF_LOADER_UPGRADEABLE_ID_B58, executable: false, lamports: 1000, data: [pdData.toString("base64"), "base64"] } });
        return ok({ context: { slot: 100 }, value: null });
      }
      throw new Error("unexpected " + req.method);
    };
    live.runCli(
      ["watch", "--program-id", programIdB58, "--lock-id", lockIdHex, "--poll-ms", "15", "--max-polls", "3", "--rpc", "https://a.mock", "--rpc", "https://b.mock"],
      { fetchFn, env: {}, stderr: { write() {} } }
    ).catch((e) => { console.error(e); process.exit(2); });
  `;
  const watchRun = spawnSync(process.execPath, ["-e", watchScript], { encoding: "utf8" });
  assert.equal(watchRun.status, 0, `watch subprocess failed: ${watchRun.stderr}`);
  assert.ok(watchRun.stdout.trim().length > 0, "watch subprocess exited early with empty stdout (unref bug!)");
  const watchJson = JSON.parse(watchRun.stdout);
  assert.equal(watchJson.watch.polls, 3);
  assert.equal(watchJson.watch.stoppedBecause, "max-polls");

  // Subprocess 2: standalone `rpc.js confirmSignature` using REAL sleep across 3 ticks with zero other handles
  const confirmScript = `
    const sol = require(${JSON.stringify(path.join(solDir, "src/index.js"))});
    const sig = sol.encodeBase58(Buffer.alloc(64, 0x22));
    let pollsA = 0;
    const fetchFn = async (url, init) => {
      const req = JSON.parse(init.body);
      const ok = (result) => ({ ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: req.id, result }) });
      if (req.method === "getGenesisHash") return ok(sol.DEVNET_GENESIS_HASH);
      if (req.method === "getSignatureStatuses") {
        if (url === "https://a.mock") pollsA++;
        const st = pollsA >= 3 ? { slot: 500, confirmationStatus: "finalized", confirmations: null, err: null } : null;
        return ok({ value: [st] });
      }
      throw new Error("unexpected " + req.method);
    };
    const client = sol.createSolanaRpcClient({ endpoints: ["https://a.mock", "https://b.mock"], cluster: "devnet", fetchFn });
    client.confirmSignature(sig, { commitment: "finalized", timeoutMs: 2000, pollMs: 15 })
      .then((res) => process.stdout.write(JSON.stringify({ confirmed: res.confirmed, pollsA }) + "\\n"))
      .catch((e) => { console.error(e); process.exit(2); });
  `;
  const confirmRun = spawnSync(process.execPath, ["-e", confirmScript], { encoding: "utf8" });
  assert.equal(confirmRun.status, 0, `confirmSignature subprocess failed: ${confirmRun.stderr}`);
  assert.ok(confirmRun.stdout.trim().length > 0, "confirmSignature exited early with empty stdout (unref bug!)");
  const confirmJson = JSON.parse(confirmRun.stdout);
  assert.equal(confirmJson.confirmed, true);
  assert.equal(confirmJson.pollsA, 3);
});

test("44. CRITICAL-3: conservative maxUnixTimestamp for claim/status/lock vs minUnixTimestamp for refund", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const recvKey = writeKeyFile(dir, "recv.json", RECEIVER_KP);
  const secretFile = writeSecretFile(dir, "secret.hex", TEST_SECRET);

  // Skewed dual-RPC clock within 30s tolerance: RPC_A = 1_750_000_980 (min), RPC_B = 1_750_001_005 (max)
  const timelock = 1_750_001_000n;
  const skewed = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_980 });
  skewed.blockTime[RPC_A] = 1_750_000_980;
  skewed.blockTime[RPC_B] = 1_750_001_005;

  const { lockIdHex } = skewed.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock,
  });

  // 1. status: secondsRemaining = 0 & claimCutoffReached = true (via maxNow=1_750_001_005 >= timelock),
  //    AND refundReady = false (via minNow=1_750_000_980 < timelock)!
  const { result: st } = await runWithMock(
    ["status", "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex],
    skewed
  );
  assert.equal(st.secondsRemaining, 0);
  assert.equal(st.claimCutoffReached, true);
  assert.equal(st.refundReady, false);

  // 2. claim: refused as expired using maxNow (1_750_001_005 >= 1_750_001_000) even though minNow < timelock!
  await assert.rejects(
    () =>
      runWithMock(
        ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--secret-file", secretFile, "--ignore-cutoff"],
        skewed
      ),
    /lock expired/i
  );

  // 3. refund: refused as too early using minNow (1_750_000_980 < 1_750_001_000) even though maxNow >= timelock!
  await assert.rejects(
    () =>
      runWithMock(
        ["refund", "--key", senderKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex],
        skewed
      ),
    /too early to refund/i
  );

  // 4. claimCutoff initial check uses maxNow: minNow=1_750_000_690 (<= cutoff 700), maxNow=1_750_000_710 (> cutoff 700) -> refused!
  skewed.blockTime[RPC_A] = 1_750_000_690;
  skewed.blockTime[RPC_B] = 1_750_000_710;
  await assert.rejects(
    () =>
      runWithMock(
        ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--secret-file", secretFile],
        skewed
      ),
    /past claim cutoff/i
  );

  // 5. claim onBeforeRetry ALSO checks maxNow > cutoffTs!
  const cRetryCut = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_690 });
  cRetryCut.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock,
  });
  cRetryCut.sendResultsQueue = [
    { rpcError: { code: -32002, message: "Blockhash not found" } },
    { ok: true },
  ];
  // Advance RPC_B's clock past cutoff after attempt 1's sendTransaction fails!
  let sendCalls = 0;
  const origOnReq = cRetryCut.onRequest;
  cRetryCut.onRequest = (url, req) => {
    if (req.method === "sendTransaction") {
      sendCalls++;
      if (sendCalls >= 2) {
        cRetryCut.blockTime[RPC_B] = 1_750_000_710; // maxNow > cutoff (700) while minNow stays 690
      }
    }
    return origOnReq ? origOnReq(url, req) : undefined;
  };
  await assert.rejects(
    () =>
      runWithMock(
        ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--secret-file", secretFile, "--send"],
        cRetryCut
      ),
    /past claim cutoff while retrying Claim/i
  );

  // 6. lock uses maxNow for lockWindowSecs: minNow=1_750_000_000 (window 610s), maxNow=1_750_000_020 (window 590s < 600s) -> refused!
  const cLockSkew = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  cLockSkew.blockTime[RPC_A] = 1_750_000_000;
  cLockSkew.blockTime[RPC_B] = 1_750_000_020;
  await assert.rejects(
    () =>
      runWithMock(
        [
          "lock",
          "--key", senderKey,
          "--program-id", PROGRAM_ID_B58,
          "--receiver", RECEIVER_B58,
          "--asset", "sol",
          "--amount-units", "5000000",
          "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
          "--timelock", "1750000610",
        ],
        cLockSkew
      ),
    /timelock window 590s is shorter than minimum required 600s/i
  );
});

test("45. HIGH-1: dry-run lock/refund/close transmit ONLY non-broadcastable dummy-signed txs with sigVerify:false & replaceRecentBlockhash:true", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const timelock = 1_750_003_600n;

  // Refund dry-run
  const cRef = new MockDualCluster({ cluster: "devnet", blockTime: Number(timelock) });
  const { lockIdHex: refId } = cRef.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock,
  });
  const { result: dryRef } = await runWithMock(
    ["refund", "--key", senderKey, "--program-id", PROGRAM_ID_B58, "--lock-id", refId],
    cRef
  );
  assert.equal(dryRef.signature, null);
  assert.equal(cRef.simulatedCallOpts[0].sigVerify, false);
  assert.equal(cRef.simulatedCallOpts[0].replaceRecentBlockhash, true);
  const decRef = decodeTransaction(Buffer.from(dryRef.txBase64, "base64"));
  assert.equal(decRef.signaturesValid, false);
  assert.deepEqual(decRef.signatures[0], Buffer.alloc(64, 0));

  // Close dry-run
  const cClose = new MockDualCluster({ cluster: "devnet", blockTime: Number(timelock) });
  const { lockIdHex: closeId } = cClose.setEscrowLock({
    status: LockStatus.Claimed,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock,
    revealedSecret: TEST_SECRET,
  });
  const { result: dryClose } = await runWithMock(
    ["close", "--key", senderKey, "--program-id", PROGRAM_ID_B58, "--lock-id", closeId],
    cClose
  );
  assert.equal(dryClose.signature, null);
  assert.equal(cClose.simulatedCallOpts[0].sigVerify, false);
  assert.equal(cClose.simulatedCallOpts[0].replaceRecentBlockhash, true);
  const decClose = decodeTransaction(Buffer.from(dryClose.txBase64, "base64"));
  assert.equal(decClose.signaturesValid, false);
  assert.deepEqual(decClose.signatures[0], Buffer.alloc(64, 0));

  // Contrast with `--send` on close -> MUST use real signature + { sigVerify: true, replaceRecentBlockhash: false }
  const { result: liveClose } = await runWithMock(
    ["close", "--key", senderKey, "--program-id", PROGRAM_ID_B58, "--lock-id", closeId, "--send"],
    cClose
  );
  assert.ok(typeof liveClose.signature === "string" && liveClose.signature.length > 40);
  assert.equal(cClose.simulatedCallOpts[1].sigVerify, true);
  assert.equal(cClose.simulatedCallOpts[1].replaceRecentBlockhash, false);
  assert.equal(cClose.sentTxs[0].signaturesValid, true);
});

test("46. HIGH-4: hardened retry ladder checks settled state on attempt>1 sim failure, transient HTTP 429/AbortError, confirmed-before-finalized, and reports signature:null", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const recvKey = writeKeyFile(dir, "recv.json", RECEIVER_KP);
  const secretFile = writeSecretFile(dir, "secret.hex", TEST_SECRET);

  // (a) lock --send: attempt 1 times out during confirmSignature, then tx #1 actually lands on-chain
  //     before attempt 2's simulateTransaction runs -> attempt 2 sim fails with AccountAlreadyInitialized,
  //     checkSettledOnRetry detects settled lock, returns settledViaStateCheck: true & signature: null!
  const cLock = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  let simCount = 0;
  cLock.sigStatusHandler = () => null; // Force attempt 1 confirm timeout
  cLock.onRequest = (url, req) => {
    if (req.method === "simulateTransaction") {
      if (url === RPC_A) simCount++;
      if (simCount === 2) {
        // Attempt 1's lock landed on-chain just before attempt 2 simulated!
        cLock.setEscrowLock({
          status: LockStatus.Open,
          sender: SENDER_KP.publicKey32,
          receiver: RECEIVER_KP.publicKey32,
          mint: NATIVE_SOL_MINT,
          amount: 5_000_000n,
          lockAddr: TEST_LOCK_ADDR,
          timelock: 1_750_003_600n,
        });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            jsonrpc: "2.0",
            id: req.id,
            result: { value: { err: "AccountAlreadyInitialized", unitsConsumed: 5_000, logs: [] } },
          }),
        };
      }
    }
    return undefined;
  };

  const { result: lockRecovered } = await runWithMock(
    [
      "lock",
      "--key", senderKey,
      "--program-id", PROGRAM_ID_B58,
      "--receiver", RECEIVER_B58,
      "--asset", "sol",
      "--amount-units", "5000000",
      "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
      "--timelock", "1750003600",
      "--send",
    ],
    cLock,
    { confirmTimeoutMs: 12, confirmPollMs: 1 }
  );
  assert.equal(lockRecovered.confirmed, true);
  assert.equal(lockRecovered.settledViaStateCheck, true);
  assert.equal(lockRecovered.attempts, 2);
  assert.equal(lockRecovered.signature, null); // Never falsely reports attempt 2's unsent signature!
  assert.equal(lockRecovered.attemptHistory.length, 2);
  assert.equal(cLock.sentTxs.length, 1); // Never double-sent!

  // (b) Transient HTTP 429 on sendTransaction attempt 1 triggers retry and succeeds on attempt 2
  const c429 = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  const { lockIdHex } = c429.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });
  let send429Count = 0;
  c429.onRequest = (_url, req) => {
    if (req.method === "sendTransaction") {
      send429Count++;
      if (send429Count <= 2) {
        return { ok: false, status: 429, json: async () => ({}) };
      }
    }
    return undefined;
  };
  const { result: r429 } = await runWithMock(
    ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--secret-file", secretFile, "--send"],
    c429
  );
  assert.equal(r429.confirmed, true);
  assert.equal(r429.attempts, 2);

  // (c) checkSettledOnRetry checks "confirmed" first -> even if "finalized" still shows Open,
  //     NEVER resends a duplicate Claim tx!
  const cConfirmedOnly = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  const { escrowPdaB58 } = cConfirmedOnly.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });
  const claimedBuf = encodeLockAccount({
    status: LockStatus.Claimed,
    escrowBump: deriveEscrowPda(PROGRAM_ID_B58, Buffer.from(lockIdHex, "hex")).bump,
    vaultBump: 0,
    lockId: Buffer.from(lockIdHex, "hex"),
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    lockAddr: TEST_LOCK_ADDR,
    amount: 5_000_000n,
    timelock: 1_750_003_600n,
    rentLamports: ESCROW_RENT_LAMPORTS,
    revealedSecret: TEST_SECRET,
  });
  cConfirmedOnly.sigStatusHandler = () => null; // confirmSignature times out
  cConfirmedOnly.onGetAccountInfo = (_url, pk, _idx, commitment) => {
    if (pk === escrowPdaB58 && cConfirmedOnly.sentTxs.length >= 1 && commitment === "confirmed") {
      return accountResp(PROGRAM_ID_B58, claimedBuf, { lamports: Number(ESCROW_RENT_LAMPORTS) });
    }
    return undefined;
  };
  const { result: confRes } = await runWithMock(
    ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--secret-file", secretFile, "--send"],
    cConfirmedOnly,
    { confirmTimeoutMs: 12, confirmPollMs: 1 }
  );
  assert.equal(confRes.confirmed, true);
  assert.equal(confRes.settledViaStateCheck, true);
  assert.equal(confRes.confirmationCommitment, "confirmed");
  assert.equal(cConfirmedOnly.sentTxs.length, 1); // ZERO duplicate sends!
});

test("47. HIGH-5: assertFeePayerRentSafe enforced on lock, claim (Native SOL & SPL auto-ATA), refund, and close", async () => {
  // Unit assertions on assertFeePayerRentSafe
  assert.doesNotThrow(() => live.assertFeePayerRentSafe(5_000n, 0n, 5_000n, "payer")); // exact 0n allowed
  assert.doesNotThrow(() =>
    live.assertFeePayerRentSafe(SOLANA_RENT_EXEMPT_ZERO_BYTES + 5_000n, 0n, 5_000n, "payer")
  );
  assert.throws(
    () => live.assertFeePayerRentSafe(500_000n, 0n, 5_000n, "payer"),
    /validate_fee_payer/i
  );
  assert.throws(
    () => live.assertFeePayerRentSafe(2_500_000n, 2_000_000n, 5_000n, "payer"),
    /post-tx SOL balance/i
  );

  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const recvKey = writeKeyFile(dir, "recv.json", RECEIVER_KP);
  const secretFile = writeSecretFile(dir, "secret.hex", TEST_SECRET);
  const timelock = 1_750_003_600n;

  // 1. lock: sender left with sub-rent-exempt dust (100_000 lamports) -> refused
  const cLockDust = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  const estLockFee = live.estimateTxFeeLamports(live.DEFAULT_LOCK_CU_ESTIMATE, 2_500n, 1);
  cLockDust.setBalance(SENDER_B58, 5_000_000n + ESCROW_RENT_LAMPORTS + estLockFee + 100_000n);
  await assert.rejects(
    () =>
      runWithMock(
        [
          "lock",
          "--key", senderKey,
          "--program-id", PROGRAM_ID_B58,
          "--receiver", RECEIVER_B58,
          "--asset", "sol",
          "--amount-units", "5000000",
          "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
          "--timelock", String(timelock),
        ],
        cLockDust
      ),
    /post-tx SOL balance.*below rent-exemption minimum/i
  );

  // 2. claim SPL auto-ATA: fee payer left with sub-rent-exempt dust after ATA rent + fee -> refused BEFORE revealing secret!
  const cSplDust = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  const { lockIdHex: splId, escrowPda, vaultPdaB58 } = cSplDust.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: DEVNET_USDC_MINT,
    amount: 10_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock,
  });
  cSplDust.setSplTokenAccount(vaultPdaB58, {
    mint: DEVNET_USDC_MINT,
    owner: escrowPda,
    amount: 10_000_000n,
  });
  const estClaimFee = live.estimateTxFeeLamports(700_000, 2_500n, 1);
  cSplDust.setBalance(RECEIVER_B58, VAULT_RENT_LAMPORTS + estClaimFee + 100_000n);
  await assert.rejects(
    () =>
      runWithMock(
        ["claim", "--key", recvKey, "--program-id", PROGRAM_ID_B58, "--lock-id", splId, "--secret-file", secretFile, "--send"],
        cSplDust
      ),
    /post-tx SOL balance.*below rent-exemption minimum/i
  );
  assert.equal(cSplDust.methodCount("sendTransaction"), 0);

  // 3. refund: sender has sub-rent-exempt post-fee balance -> refused
  const cRefDust = new MockDualCluster({ cluster: "devnet", blockTime: Number(timelock) });
  const { lockIdHex: refId } = cRefDust.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock,
  });
  cRefDust.setBalance(SENDER_B58, 200_000n);
  await assert.rejects(
    () => runWithMock(["refund", "--key", senderKey, "--program-id", PROGRAM_ID_B58, "--lock-id", refId], cRefDust),
    /validate_fee_payer/i
  );

  // 4. close: sender has sub-rent-exempt post-fee balance -> refused
  const cCloseDust = new MockDualCluster({ cluster: "devnet", blockTime: Number(timelock) });
  const { lockIdHex: closeId } = cCloseDust.setEscrowLock({
    status: LockStatus.Refunded,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock,
  });
  cCloseDust.setBalance(SENDER_B58, 200_000n);
  await assert.rejects(
    () => runWithMock(["close", "--key", senderKey, "--program-id", PROGRAM_ID_B58, "--lock-id", closeId], cCloseDust),
    /validate_fee_payer/i
  );
});

test("48. MEDIUM-1 & LOW-2: parseArgs blocks prototype properties, duplicate non-repeatable flags, and empty value flags", () => {
  // Prototype keys rejected as flags and commands
  assert.throws(
    () => live.parseArgs(["address", "--toString", "x", "--key", "/k"]),
    /unknown flag --toString/i
  );
  assert.throws(() => live.parseArgs(["constructor", "--key", "/k"]), /unknown command/i);
  assert.throws(() => live.parseArgs(["__proto__"]), /unknown command/i);

  // Duplicate non-repeatable flags rejected (both value and boolean flags)
  assert.throws(
    () => live.parseArgs(["status", "--commitment", "confirmed", "--commitment", "finalized"]),
    /duplicate flag --commitment/i
  );
  assert.throws(
    () => live.parseArgs(["lock", "--send", "--send"]),
    /duplicate flag --send/i
  );

  // Empty value flags rejected (`--commitment=`, `--key ""`)
  assert.throws(() => live.parseArgs(["status", "--commitment="]), /requires a non-empty value/i);
  assert.throws(() => live.parseArgs(["address", "--key", ""]), /requires a non-empty value/i);
  assert.throws(() => live.parseArgs(["address", "--key", "   "]), /requires a non-empty value/i);

  // Repeatable --rpc still works
  const ok = live.parseArgs(["check-program", "--rpc", RPC_A, "--rpc", RPC_B, "--program-id", PROGRAM_ID_B58]);
  assert.deepEqual(ok.args.rpcList, [RPC_A, RPC_B]);
});

test("49. MEDIUM-3 & MEDIUM-4: check-program redacts API keys; mainnet forbids --commitment processed and pins program gate to finalized", async () => {
  const apiKeyA = "HELIUS_API_KEY_DO_NOT_LEAK";
  const apiKeyB = "QUICKNODE_API_KEY_DO_NOT_LEAK";
  const urlA = `https://rpc-a.solana.mock/?api-key=${apiKeyA}`;
  const urlB = `https://rpc-b.solana.mock/v2/${apiKeyB}`;

  const mainnet = new MockDualCluster({ cluster: "mainnet-beta", immutable: true });
  mainnet.genesisHash[urlA] = MAINNET_GENESIS_HASH;
  mainnet.genesisHash[urlB] = MAINNET_GENESIS_HASH;

  const progAccountCommitments = [];
  mainnet.onGetAccountInfo = (_url, pk, _idx, commitment) => {
    if (pk === PROGRAM_ID_B58) progAccountCommitments.push(commitment);
    return undefined;
  };

  // 1. --commitment processed MUST fail on mainnet-beta across commands
  await assert.rejects(
    () =>
      runWithMock(
        ["check-program", "--cluster", "mainnet-beta", "--program-id", PROGRAM_ID_B58, "--commitment", "processed", "--rpc", urlA, "--rpc", urlB],
        mainnet
      ),
    /--commitment processed is forbidden on mainnet-beta/i
  );
  await assert.rejects(
    () =>
      runWithMock(
        ["balance", "--cluster", "mainnet-beta", "--address", SENDER_B58, "--commitment", "processed", "--rpc", urlA, "--rpc", urlB],
        mainnet
      ),
    /--commitment processed is forbidden on mainnet-beta/i
  );

  // 2. --commitment confirmed on mainnet-beta emits warning, pins verifyProgramImmutable to "finalized",
  //    AND redacts API keys from stdout JSON endpoints!
  const { result, stdoutText } = await runWithMock(
    ["check-program", "--cluster", "mainnet-beta", "--program-id", PROGRAM_ID_B58, "--commitment", "confirmed", "--rpc", urlA, "--rpc", urlB],
    mainnet
  );
  assert.deepEqual(result.endpoints, ["https://rpc-a.solana.mock", "https://rpc-b.solana.mock"]);
  assert.equal(stdoutText.includes(apiKeyA), false);
  assert.equal(stdoutText.includes(apiKeyB), false);
  assert.ok(result.warnings.some((w) => /--commitment confirmed on mainnet-beta/i.test(w)));
  assert.ok(progAccountCommitments.length >= 2);
  assert.ok(progAccountCommitments.every((c) => c === "finalized"));
});

test("50. MEDIUM-7: watch verifies programInfo & static mintState ONCE and recovers from transient 429 poll errors", async () => {
  const cluster = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  const { lockIdHex, escrowPda, escrowPdaB58, vaultPdaB58 } = cluster.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: DEVNET_USDC_MINT,
    amount: 10_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });
  cluster.setSplTokenAccount(vaultPdaB58, {
    mint: DEVNET_USDC_MINT,
    owner: escrowPda,
    amount: 10_000_000n,
  });

  // Inject HTTP 429 on poll #2 (for getSlot) and recover on poll #3, then claim on poll #4!
  let slotCalls = 0;
  cluster.onRequest = (url, req) => {
    if (req.method === "getSlot") {
      if (url === RPC_A) slotCalls++;
      if (slotCalls === 2) {
        return { ok: false, status: 429, json: async () => ({}) };
      }
      if (slotCalls === 4) {
        cluster.setEscrowLock({
          status: LockStatus.Claimed,
          sender: SENDER_KP.publicKey32,
          receiver: RECEIVER_KP.publicKey32,
          mint: DEVNET_USDC_MINT,
          amount: 10_000_000n,
          lockAddr: TEST_LOCK_ADDR,
          timelock: 1_750_003_600n,
          revealedSecret: TEST_SECRET,
        });
      }
    }
    return undefined;
  };

  let fakeNow = 1_000_000;
  const { result } = await runWithMock(
    ["watch", "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex, "--poll-ms", "0", "--timeout-secs", "60"],
    cluster,
    {
      nowFn: () => fakeNow,
      sleepFn: async () => { fakeNow += 2_000; },
    }
  );
  assert.equal(result.watch.stoppedBecause, "claimed");
  assert.equal(result.watch.polls, 4);
  assert.equal(result.watch.transientErrors, 1);

  // Verify programInfo and mintState were EACH read ONLY ONCE (2 RPC endpoints = 2 calls), NOT 4x!
  const progReads = cluster.calls.filter(
    (c) => c.method === "getAccountInfo" && c.params[0] === PROGRAM_ID_B58
  ).length;
  const mintReads = cluster.calls.filter(
    (c) => c.method === "getAccountInfo" && c.params[0] === DEVNET_USDC_MINT_B58
  ).length;
  const escrowReads = cluster.calls.filter(
    (c) => c.method === "getAccountInfo" && c.params[0] === escrowPdaB58
  ).length;
  assert.equal(progReads, 2, "program account must be verified ONCE before poll loop");
  assert.equal(mintReads, 2, "static mintState must be fetched ONCE");
  assert.ok(escrowReads >= 6, "escrow account must be polled across ticks");

  // Persistent errors exceeding --max-consecutive-errors abort cleanly
  const cFail = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  cFail.onRequest = (_url, req) => {
    if (req.method === "getSlot") {
      return { ok: false, status: 503, json: async () => ({}) };
    }
    return undefined;
  };
  await assert.rejects(
    () =>
      runWithMock(
        [
          "watch",
          "--program-id", PROGRAM_ID_B58,
          "--lock-id", lockIdHex,
          "--poll-ms", "0",
          "--max-consecutive-errors", "3",
        ],
        cFail,
        { sleepFn: async () => {} }
      ),
    /aborted after 3 consecutive RPC errors/i
  );
});

test("51. LOW-1 & LOW-3: fail-closed assertStdoutNotFile, atomic keygen --force, POSIX 0600 key/secret enforcement, strict 64-hex & 4096B stdin cap", async () => {
  // LOW-1: null or non-stat stdoutStat fails closed
  assert.throws(() => live.assertStdoutNotFile(null, "secret"), /could not be verified/i);
  assert.throws(() => live.assertStdoutNotFile({}, "secret"), /could not be verified/i);

  // LOW-3 (a): keygen --force atomic rename leaves zero leftover temp files and mode 0600
  const dir = makeTmpDir();
  const keyPath = path.join(dir, "atomic.json");
  fs.writeFileSync(keyPath, "old-junk", { mode: 0o644 });
  fs.chmodSync(keyPath, 0o644);
  await live.runCli(["keygen", "--out", keyPath, "--force"], {
    stdout: makeCaptureStream(),
    stderr: makeCaptureStream(),
    env: {},
  });
  assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), ["atomic.json"]);

  // LOW-3 (b): loadKeypair and readSecret refuse group/world-readable (0644/0640) files on POSIX
  if (process.platform !== "win32") {
    const looseKey = writeKeyFile(dir, "loose-key.json", SENDER_KP);
    fs.chmodSync(looseKey, 0o644);
    assert.throws(() => live.loadKeypair(looseKey), /loose permissions.*chmod 600/i);

    const looseSecret = writeSecretFile(dir, "loose-secret.hex", TEST_SECRET);
    fs.chmodSync(looseSecret, 0o640);
    await assert.rejects(
      () => live.readSecret({}, { secretFile: looseSecret }),
      /loose permissions.*chmod 600/i
    );
  }

  // LOW-3 (c): readSecret rejects trailing tokens or multiline garbage
  const trailingSecret = path.join(dir, "trailing.hex");
  fs.writeFileSync(trailingSecret, `${TEST_SECRET.toString("hex")} trailing-token\n`, { mode: 0o600 });
  await assert.rejects(
    () => live.readSecret({}, { secretFile: trailingSecret }),
    /must be exactly 64 hex characters/i
  );

  // LOW-3 (d): readStdinSecret caps piped stdin at 4096 bytes
  await assert.rejects(
    () => live.readSecret({ stdin: "a".repeat(4097), stdinIsTTY: false }, {}),
    /exceeds maximum allowed 4096 bytes/i
  );
});

test("52. LOW-5 & LOW-7: lock rejects reserved/PDA/executable receivers; SPL refund checks vault integrity & --and-close warns on unclosed Refunded; accurate CU estimates", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const cluster = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  const baseLock = [
    "lock",
    "--key", senderKey,
    "--program-id", PROGRAM_ID_B58,
    "--asset", "sol",
    "--amount-units", "5000000",
    "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
    "--timelock", "1750003600",
  ];

  // 1. Extended receiver denylist: COMPUTE_BUDGET_PROGRAM_ID & BPF_LOADER_UPGRADEABLE_ID
  for (const badId of [COMPUTE_BUDGET_PROGRAM_ID_B58, BPF_LOADER_UPGRADEABLE_ID_B58]) {
    await assert.rejects(
      () => runWithMock([...baseLock, "--receiver", badId], cluster),
      /invalid receiver/i
    );
  }

  // 2. Off-curve PDA receiver refused locally before any RPC call
  const offCurvePda = encodePubkey(deriveEscrowPda(PROGRAM_ID_B58, Buffer.alloc(32, 0x99)).pubkey);
  const callsBeforePda = cluster.calls.length;
  await assert.rejects(
    () => runWithMock([...baseLock, "--receiver", offCurvePda], cluster),
    /off-curve receiver/i
  );
  assert.equal(cluster.calls.length, callsBeforePda);

  // 3. Executable Native SOL receiver refused
  const cExecRecv = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  cExecRecv.setAccount(RECEIVER_B58, BPF_LOADER_UPGRADEABLE_ID_B58, Buffer.alloc(36), {
    executable: true,
  });
  await assert.rejects(
    () => runWithMock([...baseLock, "--receiver", RECEIVER_B58], cExecRecv),
    /executable account.*Native SOL receiver/i
  );

  // 4. SPL refund checks vault mint, owner, and amount >= lock.amount
  const timelock = 1_750_003_600n;
  const cSplRef = new MockDualCluster({ cluster: "devnet", blockTime: Number(timelock) });
  const { lockIdHex, escrowPda, vaultPdaB58 } = cSplRef.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: DEVNET_USDC_MINT,
    amount: 10_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock,
  });
  const senderAta = encodePubkey(
    findAssociatedTokenAddressSync(SENDER_KP.publicKey32, DEVNET_USDC_MINT).pubkey
  );
  cSplRef.setSplTokenAccount(senderAta, {
    mint: DEVNET_USDC_MINT,
    owner: SENDER_KP.publicKey32,
    amount: 0n,
  });

  // Wrong vault owner
  cSplRef.setSplTokenAccount(vaultPdaB58, {
    mint: DEVNET_USDC_MINT,
    owner: RECEIVER_KP.publicKey32,
    amount: 10_000_000n,
  });
  await assert.rejects(
    () => runWithMock(["refund", "--key", senderKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex], cSplRef),
    /vault PDA.*mint\/owner mismatch/i
  );

  // Insufficient vault amount
  cSplRef.setSplTokenAccount(vaultPdaB58, {
    mint: DEVNET_USDC_MINT,
    owner: escrowPda,
    amount: 9_999_999n,
  });
  await assert.rejects(
    () => runWithMock(["refund", "--key", senderKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lockIdHex], cSplRef),
    /vault PDA.*balance 9999999 < lock\.amount 10000000/i
  );

  // 5. refund --and-close: if lock transitioned to Refunded (NOT null/Closed) during retry,
  //    refuses to falsely report settled and warns clearly to run `close`!
  const cAndClose = new MockDualCluster({ cluster: "devnet", blockTime: Number(timelock) });
  const { lockIdHex: natRefId } = cAndClose.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock,
  });
  cAndClose.sigStatusHandler = () => {
    // Transitions to Refunded (still open PDA, NOT closed/null!)
    cAndClose.setEscrowLock({
      status: LockStatus.Refunded,
      sender: SENDER_KP.publicKey32,
      receiver: RECEIVER_KP.publicKey32,
      mint: NATIVE_SOL_MINT,
      amount: 5_000_000n,
      lockAddr: TEST_LOCK_ADDR,
      timelock,
    });
    return null;
  };
  await assert.rejects(
    () =>
      runWithMock(
        ["refund", "--key", senderKey, "--program-id", PROGRAM_ID_B58, "--lock-id", natRefId, "--and-close", "--send"],
        cAndClose,
        { confirmTimeoutMs: 12, confirmPollMs: 1 }
      ),
    /already Refunded.*NOT yet Closed.*run `close`/i
  );

  // 6. LOW-7: Accurate CU estimates (203_000 for lock, 403_000 for refund --and-close)
  assert.equal(live.DEFAULT_LOCK_CU_ESTIMATE, 203_000);
  assert.equal(live.DEFAULT_REFUND_AND_CLOSE_CU_ESTIMATE, 403_000);
});

// ================================================================== --key-stdin, --expect, keygen --stdout, --swap FILE & Cross-Language Integration

const SWAP_CLI_EXE = process.platform === "win32" ? "swap-cli.exe" : "swap-cli";
const SWAP_CLI_BIN = (() => {
  if (process.env.SWAP_CLI_BIN) return process.env.SWAP_CLI_BIN;
  const dbg = path.resolve(__dirname, "../../swap-cli/target/debug", SWAP_CLI_EXE);
  if (fs.existsSync(dbg)) return dbg;
  const rel = path.resolve(__dirname, "../../swap-cli/target/release", SWAP_CLI_EXE);
  if (fs.existsSync(rel)) return rel;
  return dbg;
})();
const ALICE_NOID_TEST = "o1qjnr505ua8gg63enxsjq9a4rsvlfg3nkx7zy5pfsdudy9ktuajlq786367";
const BOB_NOID_TEST = "o1myesz750uxepkx3hfekln7pp7h0f7prn2lu5taswn940g3mws0yqedcswg";

function fileSha256(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function makeSolSwapJson({
  role = "bob",
  phase = "noid_funded",
  profile = "sol-devnet",
  asset = "sol",
  amountUnits = 5_000_000,
  mint,
  programId = PROGRAM_ID_B58,
  aliceReceiver = RECEIVER_B58,
  bobSender = SENDER_B58,
  hashlock = "0x" + TEST_LOCK_ADDR.toString("hex"),
  timelock = null,
  solKeyPubkey = null,
  observedLockId = null,
  observedTimelock = null,
  pendingIntent = null,
  sealedSecret = undefined,
} = {}) {
  const defaultMint =
    asset === "sol"
      ? encodePubkey(NATIVE_SOL_MINT)
      : asset === "usdc"
        ? profile === "sol-mainnet"
          ? MAINNET_USDC_MINT_B58
          : DEVNET_USDC_MINT_B58
        : MAINNET_USDT_MINT_B58;
  const obj = {
    version: 1,
    chain: "solana",
    role,
    phase,
    public: {
      hashlock,
      claim_authority: ALICE_NOID_TEST,
      opening_hex: "00".repeat(32),
      contract_root: BOB_NOID_TEST,
      contract_version: 2,
      amount_micronoid: 10_000_000,
      max_fee_micronoid: 10_000,
      h_create: 300_000,
      deadline_height: 300_150,
      lock_by_height: 300_051,
      w_a_s: 1_200,
      alice_noid: ALICE_NOID_TEST,
      bob_noid: BOB_NOID_TEST,
      sol: {
        profile,
        asset,
        amount_units: amountUnits,
        mint: mint ?? defaultMint,
        program_id: programId,
        alice_receiver: aliceReceiver,
        bob_sender: bobSender,
      },
    },
    created_at: 1_750_000_000,
  };
  if (timelock !== null) obj.public.sol.timelock = timelock;
  if (sealedSecret !== undefined) {
    obj.sealed_secret = sealedSecret;
  } else if (role === "alice") {
    obj.sealed_secret = { untouchable_opaque: "DO_NOT_READ_OR_MODIFY" };
  }
  if (solKeyPubkey !== null) {
    obj.sol_key = {
      pubkey: solKeyPubkey,
      sealed: { untouchable_opaque: "DO_NOT_READ_SOL_KEY_SEALED" },
    };
  }
  if (observedLockId !== null) obj.observed_lock_id = observedLockId;
  if (observedTimelock !== null) obj.observed_timelock = observedTimelock;
  if (pendingIntent !== null) obj.pending_intent = pendingIntent;
  return obj;
}

function writeSwapJson(dir, name, obj) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600 });
  return p;
}

test("53. --key-stdin, address --expect, and keygen --stdout: 64-hex & JSON array parsing, TTY/size/conflict/leak guards", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const seedHex = SENDER_KP.secretKey32.toString("hex");
  const jsonArr = JSON.stringify(Array.from(SENDER_KP.keypair64));

  // 1. address --key-stdin accepts 64-hex seed (with newline), 0x-prefixed uppercase hex, and 64-byte Solana JSON array
  for (const input of [`${seedHex}\n`, `  0x${seedHex.toUpperCase()}  \r\n`, `${jsonArr}\n`]) {
    const res = await live.runCli(["address", "--key-stdin", "--expect", SENDER_B58], {
      stdin: input,
      stdinIsTTY: false,
      stdout: makeCaptureStream(),
      stderr: makeCaptureStream(),
      env: {},
    });
    assert.equal(res.address, SENDER_B58);
    assert.equal(res.keySource, "stdin");
    assert.equal(res.expected, SENDER_B58);
    assert.equal(res.matched, true);
  }

  // 2. address --expect fails closed on mismatch (both --key-stdin and --key FILE)
  await assert.rejects(
    () =>
      live.runCli(["address", "--key-stdin", "--expect", RECEIVER_B58], {
        stdin: seedHex + "\n",
        stdinIsTTY: false,
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
        env: {},
      }),
    /address mismatch/i
  );
  await assert.rejects(
    () =>
      live.runCli(["address", "--key", senderKey, "--expect", RECEIVER_B58], {
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
        env: {},
      }),
    /address mismatch/i
  );

  // 3. Refuses --key AND --key-stdin together (and --key-file AND --key-stdin)
  await assert.rejects(
    () =>
      live.runCli(["address", "--key", senderKey, "--key-stdin"], {
        stdin: seedHex,
        stdinIsTTY: false,
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
        env: {},
      }),
    /refusing both --key\/--key-file and --key-stdin/i
  );
  await assert.rejects(
    () =>
      live.runCli(["address", "--key-file", senderKey, "--key-stdin"], {
        stdin: seedHex,
        stdinIsTTY: false,
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
        env: {},
      }),
    /refusing both --key\/--key-file and --key-stdin/i
  );

  // 4. Refuses interactive TTY stdin on --key-stdin
  await assert.rejects(
    () =>
      live.runCli(["address", "--key-stdin"], {
        stdin: seedHex,
        stdinIsTTY: true,
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
        env: {},
      }),
    /refusing interactive TTY stdin for --key-stdin/i
  );

  // 5. Caps --key-stdin at 4096 bytes
  await assert.rejects(
    () =>
      live.runCli(["address", "--key-stdin"], {
        stdin: "a".repeat(4097),
        stdinIsTTY: false,
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
        env: {},
      }),
    /exceeds maximum allowed 4096 bytes/i
  );

  // 6. Rejects empty, all-zero seed, malformed JSON, mismatched JSON pubkey, and NEVER leaks sentinel in errors
  const sentinel = "DEAD_SECRET_SEED_MARKER_999";
  const zeroKp = keypairFromSeed(Buffer.alloc(32, 0));
  const zeroJson = JSON.stringify(Array.from(zeroKp.keypair64));
  const badPubArr = Array.from(SENDER_KP.keypair64);
  badPubArr[63] ^= 0xff;

  for (const badInput of [
    "",
    "   \n",
    "00".repeat(32),
    "0x" + "00".repeat(32),
    zeroJson,
    `[${sentinel}`,
    `${seedHex} ${sentinel}`,
    sentinel,
    JSON.stringify(badPubArr),
  ]) {
    await assert.rejects(
      () =>
        live.runCli(["address", "--key-stdin"], {
          stdin: badInput,
          stdinIsTTY: false,
          stdout: makeCaptureStream(),
          stderr: makeCaptureStream(),
          env: {},
        }),
      (err) => {
        assert.match(err.message, /key text not shown/i);
        assert.equal(err.message.includes(sentinel), false);
        assert.equal(err.message.includes(seedHex), false);
        return true;
      }
    );
  }

  // 7. claim refuses --key-stdin when --secret-file is omitted (NEVER both key and secret on stdin!)
  const cluster = new MockDualCluster({ cluster: "devnet" });
  const fakeLockId = "ab".repeat(32);
  await assert.rejects(
    () =>
      runWithMock(
        ["claim", "--program-id", PROGRAM_ID_B58, "--lock-id", fakeLockId, "--key-stdin"],
        cluster,
        { stdin: seedHex + "\n", stdinIsTTY: false }
      ),
    /refusing --key-stdin on claim without --secret-file/i
  );

  // 8. keygen --stdout emits { address, seedHex } over non-TTY non-file pipe and fails closed on file/TTY/--out/--force
  const stdoutCap = makeCaptureStream();
  const stderrCap = makeCaptureStream();
  const kgOut = await live.runCli(["keygen", "--stdout"], {
    stdout: stdoutCap,
    stderr: stderrCap,
    stdoutIsTTY: false,
    stdoutStat: { isFile: () => false },
    env: {},
  });
  assert.match(kgOut.seedHex, /^[0-9a-f]{64}$/);
  assert.equal(encodePubkey(keypairFromSeed(Buffer.from(kgOut.seedHex, "hex")).publicKey32), kgOut.address);
  assert.match(stderrCap.text(), /warning: keygen --stdout/i);

  await assert.rejects(
    () =>
      live.runCli(["keygen", "--stdout"], {
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
        stdoutIsTTY: false,
        stdoutStat: { isFile: () => true },
        env: {},
      }),
    /stdout is a regular file/i
  );
  await assert.rejects(
    () =>
      live.runCli(["keygen", "--stdout"], {
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
        stdoutIsTTY: false,
        stdoutStat: null,
        env: {},
      }),
    /stdout type could not be verified/i
  );
  await assert.rejects(
    () =>
      live.runCli(["keygen", "--stdout"], {
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
        stdoutIsTTY: true,
        stdoutStat: { isFile: () => false },
        env: {},
      }),
    /stdout is a terminal/i
  );
  await assert.rejects(
    () =>
      live.runCli(["keygen", "--stdout", "--out", path.join(dir, "x.json")], {
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
        stdoutIsTTY: false,
        stdoutStat: { isFile: () => false },
        env: {},
      }),
    /refusing both --out and --stdout/i
  );

  // 9. Real subprocess pipe smoke test: `live.js address --key-stdin --expect`
  const subOk = spawnSync(
    process.execPath,
    [LIVE_JS, "address", "--key-stdin", "--expect", SENDER_B58],
    { input: `${seedHex}\n`, encoding: "utf8" }
  );
  assert.equal(subOk.status, 0, subOk.stderr);
  assert.equal(JSON.parse(subOk.stdout).address, SENDER_B58);

  const subBad = spawnSync(
    process.execPath,
    [LIVE_JS, "address", "--key-stdin", "--expect", RECEIVER_B58],
    { input: `${seedHex}\n`, encoding: "utf8" }
  );
  assert.equal(subBad.status, 1);
  assert.match(subBad.stderr, /address mismatch/i);
  assert.equal(subBad.stderr.includes(seedHex), false);
});

test("54. --key-stdin works end-to-end on lock, claim (with --secret-file), refund, and close", async () => {
  const dir = makeTmpDir();
  const secretFile = writeSecretFile(dir, "secret.hex", TEST_SECRET);
  const senderSeedHex = SENDER_KP.secretKey32.toString("hex");
  const receiverSeedHex = RECEIVER_KP.secretKey32.toString("hex");
  const senderJsonArr = JSON.stringify(Array.from(SENDER_KP.keypair64));
  const timelock = 1_750_003_600n;

  // 1. lock --key-stdin --send (64-hex seed)
  const cLock = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  const { result: lockRes } = await runWithMock(
    [
      "lock",
      "--key-stdin",
      "--program-id", PROGRAM_ID_B58,
      "--receiver", RECEIVER_B58,
      "--asset", "sol",
      "--amount-units", "5000000",
      "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
      "--timelock", timelock.toString(),
      "--send",
    ],
    cLock,
    { stdin: `${senderSeedHex}\n`, stdinIsTTY: false }
  );
  assert.equal(lockRes.sent, true);
  assert.equal(lockRes.confirmed, true);
  assert.equal(lockRes.sender, SENDER_B58);
  assert.equal(cLock.sentTxs[0].signaturesValid, true);
  assert.ok(lockRes.warnings.includes(live.NO_SWAP_WARNING));

  // 2. claim --key-stdin --secret-file --send (64-hex seed on stdin + secret from --secret-file)
  const cClaim = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_100 });
  const { lockIdHex } = cClaim.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock,
  });
  const { result: claimRes } = await runWithMock(
    [
      "claim",
      "--key-stdin",
      "--secret-file", secretFile,
      "--program-id", PROGRAM_ID_B58,
      "--lock-id", lockIdHex,
      "--send",
    ],
    cClaim,
    { stdin: `${receiverSeedHex}\n`, stdinIsTTY: false }
  );
  assert.equal(claimRes.sent, true);
  assert.equal(claimRes.confirmed, true);
  assert.equal(claimRes.receiver, RECEIVER_B58);
  assert.equal(cClaim.sentTxs[0].signaturesValid, true);
  assert.ok(claimRes.warnings.includes(live.NO_SWAP_WARNING));

  // 3. refund --key-stdin --send (64-byte JSON array on stdin)
  const cRef = new MockDualCluster({ cluster: "devnet", blockTime: Number(timelock) });
  cRef.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock,
  });
  const { result: refRes } = await runWithMock(
    [
      "refund",
      "--key-stdin",
      "--program-id", PROGRAM_ID_B58,
      "--lock-id", lockIdHex,
      "--send",
    ],
    cRef,
    { stdin: senderJsonArr, stdinIsTTY: false }
  );
  assert.equal(refRes.sent, true);
  assert.equal(refRes.sender, SENDER_B58);
  assert.equal(cRef.sentTxs[0].signaturesValid, true);
  assert.ok(refRes.warnings.includes(live.NO_SWAP_WARNING));

  // 4. close --key-stdin --send (64-hex seed on stdin)
  const cClose = new MockDualCluster({ cluster: "devnet", blockTime: Number(timelock) });
  cClose.setEscrowLock({
    status: LockStatus.Claimed,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock,
    revealedSecret: TEST_SECRET,
  });
  const { result: closeRes } = await runWithMock(
    [
      "close",
      "--key-stdin",
      "--program-id", PROGRAM_ID_B58,
      "--lock-id", lockIdHex,
      "--send",
    ],
    cClose,
    { stdin: `${senderSeedHex}\n`, stdinIsTTY: false }
  );
  assert.equal(closeRes.sent, true);
  assert.equal(closeRes.sender, SENDER_B58);
  assert.equal(cClose.sentTxs[0].signaturesValid, true);
  assert.ok(closeRes.warnings.includes(live.NO_SWAP_WARNING));
});

test("55. --swap FILE strict validation: rejects ETH swap files, bad versions/chains/mints/profiles/cluster mismatches, and never touches sealed_secret", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);

  // 1. ETH v1 swap file (no `chain`, object `phase`) is strictly rejected
  const ethSwapPath = writeSwapJson(dir, "eth.swap.json", {
    version: 1,
    role: "bob",
    phase: { role: "bob", phase: "funding_final" },
    public: {
      hashlock: "0x" + TEST_LOCK_ADDR.toString("hex"),
      params: { profile: "production", eth: { chain_id: 1 } },
    },
  });
  assert.throws(() => live.readSolSwapFile(ethSwapPath), /expected "solana"/i);

  // 2. Wrong chain ("ethereum"), wrong version (2), unknown phase, KAT hashlock, Devnet USDT, tampered mint, tampered sol_key
  const badCases = [
    ["wrong-chain.json", { ...makeSolSwapJson(), chain: "ethereum" }, /expected "solana"/i],
    ["wrong-ver.json", { ...makeSolSwapJson(), version: 2 }, /unsupported version/i],
    ["bad-role.json", { ...makeSolSwapJson(), role: "carol" }, /invalid role/i],
    ["bad-phase.json", { ...makeSolSwapJson(), phase: "funding_final" }, /unknown Solana phase/i],
    ["kat-hashlock.json", makeSolSwapJson({ hashlock: "0x" + KAT_LOCK_ADDRS[0].toString("hex") }), /PUBLIC TEST-VECTOR/i],
    ["devnet-usdt.json", makeSolSwapJson({ profile: "sol-devnet", asset: "usdt" }), /not allowlisted on devnet/i],
    ["bad-mint.json", makeSolSwapJson({ profile: "sol-devnet", asset: "usdc", mint: MAINNET_USDC_MINT_B58 }), /does not match allowlisted mint/i],
    ["reserved-prog.json", makeSolSwapJson({ programId: SYSTEM_PROGRAM_ID_B58 }), /refusing reserved Solana/i],
    ["self-swap.json", makeSolSwapJson({ aliceReceiver: SENDER_B58, bobSender: SENDER_B58 }), /must be distinct/i],
    ["bad-solkey.json", makeSolSwapJson({ role: "bob", solKeyPubkey: RECEIVER_B58 }), /sol_key\.pubkey.*does not match bob/i],
  ];
  for (const [fname, obj, re] of badCases) {
    const p = writeSwapJson(dir, fname, obj);
    assert.throws(() => live.readSolSwapFile(p), re, `expected ${fname} to fail ${re}`);
  }

  // 3. Profile -> cluster mapping & fail-closed --cluster disagreement
  const devSwap = writeSwapJson(dir, "dev.swap.json", makeSolSwapJson({ profile: "sol-devnet" }));
  const rehSwap = writeSwapJson(dir, "reh.swap.json", makeSolSwapJson({ profile: "sol-rehearsal" }));
  const mainSwap = writeSwapJson(dir, "main.swap.json", makeSolSwapJson({ profile: "sol-mainnet", asset: "usdt" }));

  const cDev = new MockDualCluster({ cluster: "devnet" });
  await assert.rejects(
    () => runWithMock(["lock", "--swap", devSwap, "--cluster", "mainnet-beta", "--key", senderKey, "--timelock", "1750003600"], cDev),
    /--cluster mainnet-beta disagrees with --swap profile "sol-devnet"/i
  );
  await assert.rejects(
    () => runWithMock(["lock", "--swap", rehSwap, "--cluster", "mainnet-beta", "--key", senderKey, "--timelock", "1750003600"], cDev),
    /--cluster mainnet-beta disagrees with --swap profile "sol-rehearsal"/i
  );
  await assert.rejects(
    () => runWithMock(["lock", "--swap", mainSwap, "--cluster", "devnet", "--key", senderKey, "--timelock", "1750003600"], cDev),
    /--cluster devnet disagrees with --swap profile "sol-mainnet"/i
  );

  // 4. sol-mainnet swap file auto-selects mainnet-beta and enforces immutable Mainnet program gate!
  const cMainMut = new MockDualCluster({ cluster: "mainnet-beta", immutable: false });
  await assert.rejects(
    () => runWithMock(["lock", "--swap", mainSwap, "--key", senderKey, "--timelock", "1750003600"], cMainMut),
    /mutable program/i
  );

  // 5. Swap file is strictly read-only and sealed_secret/sol_key.sealed are NEVER read or modified
  const aliceSwapWithOpaque = writeSwapJson(
    dir,
    "alice-opaque.swap.json",
    makeSolSwapJson({
      role: "alice",
      phase: "sol_locked",
      solKeyPubkey: RECEIVER_B58,
      timelock: 1_750_003_600,
      sealedSecret: { garbage_never_touched: [1, 2, 3] },
    })
  );
  const shaBefore = fileSha256(aliceSwapWithOpaque);
  const parsed = live.readSolSwapFile(aliceSwapWithOpaque);
  assert.equal(parsed.role, "alice");
  assert.equal(parsed.solKeyPubkeyB58, RECEIVER_B58);
  assert.equal("sealed_secret" in parsed, false);
  assert.equal(fileSha256(aliceSwapWithOpaque), shaBefore);
});

test("56. --swap FILE role & phase consistency across lock, claim, refund, close, status, watch", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const receiverKey = writeKeyFile(dir, "receiver.json", RECEIVER_KP);
  const secretFile = writeSecretFile(dir, "secret.hex", TEST_SECRET);
  const timelock = 1_750_001_200;
  const lockId = computeLockId({
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: BigInt(timelock),
  });
  const lockIdHex = lockId.toString("hex");

  const cOpen = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  cOpen.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: BigInt(timelock),
  });

  // Role mismatches
  const aliceSwap = writeSwapJson(dir, "a.json", makeSolSwapJson({ role: "alice", phase: "noid_funded", timelock }));
  const bobSwap = writeSwapJson(dir, "b.json", makeSolSwapJson({ role: "bob", phase: "sol_locked", timelock, observedLockId: lockIdHex }));

  await assert.rejects(() => runWithMock(["lock", "--swap", aliceSwap, "--key", senderKey], cOpen), /requires a "bob" swap file/i);
  await assert.rejects(() => runWithMock(["refund", "--swap", aliceSwap, "--key", senderKey], cOpen), /requires a "bob" swap file/i);
  await assert.rejects(() => runWithMock(["close", "--swap", aliceSwap, "--key", senderKey], cOpen), /requires a "bob" swap file/i);
  await assert.rejects(
    () => runWithMock(["claim", "--swap", bobSwap, "--key", receiverKey, "--secret-file", secretFile], cOpen),
    /requires a "alice" swap file/i
  );

  // status & watch allow BOTH alice and bob swap files
  const { result: stA } = await runWithMock(["status", "--swap", aliceSwap], cOpen);
  assert.equal(stA.exists, true);
  assert.equal(stA.swap.role, "alice");
  const { result: stB } = await runWithMock(["status", "--swap", bobSwap], cOpen);
  assert.equal(stB.exists, true);
  assert.equal(stB.swap.role, "bob");
  const { result: wA } = await runWithMock(["watch", "--swap", aliceSwap, "--max-polls", "1", "--poll-ms", "0"], cOpen, {
    sleepFn: async () => {},
  });
  assert.equal(wA.swap.role, "alice");

  // lock refuses created (LOW-3: before NOID funding observed!), settled, refunded, aborted, lost, sol_locked, sol_claimed
  for (const ph of ["created", "settled", "refunded", "aborted", "lost", "sol_locked", "sol_claimed"]) {
    const p = writeSwapJson(dir, `lock-${ph}.json`, makeSolSwapJson({ role: "bob", phase: ph, timelock }));
    await assert.rejects(() => runWithMock(["lock", "--swap", p, "--key", senderKey], cOpen), new RegExp(`refusing "lock" in swap phase "${ph}"`));
  }
  // lock allows phase: "noid_funded"
  const cLockOk = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  const lockOkPath = writeSwapJson(dir, "lock-noid_funded.json", makeSolSwapJson({ role: "bob", phase: "noid_funded", timelock }));
  const { result: lockOkRes } = await runWithMock(["lock", "--swap", lockOkPath, "--key", senderKey], cLockOk);
  assert.equal(lockOkRes.dryRun, true);
  assert.equal(lockOkRes.swap.phase, "noid_funded");

  // claim refuses settled, refunded, aborted, lost
  for (const ph of ["settled", "refunded", "aborted", "lost"]) {
    const p = writeSwapJson(dir, `claim-${ph}.json`, makeSolSwapJson({ role: "alice", phase: ph, timelock }));
    await assert.rejects(
      () => runWithMock(["claim", "--swap", p, "--key", receiverKey, "--secret-file", secretFile], cOpen),
      new RegExp(`refusing "claim" in swap phase "${ph}"`)
    );
  }

  // refund refuses settled, refunded, sol_claimed — AND ALLOWS aborted!
  const cMature = new MockDualCluster({ cluster: "devnet", blockTime: timelock });
  cMature.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: BigInt(timelock),
  });
  for (const ph of ["settled", "refunded", "sol_claimed"]) {
    const p = writeSwapJson(dir, `ref-${ph}.json`, makeSolSwapJson({ role: "bob", phase: ph, timelock }));
    await assert.rejects(() => runWithMock(["refund", "--swap", p, "--key", senderKey], cMature), new RegExp(`refusing "refund" in swap phase "${ph}"`));
  }
  const refAbortedPath = writeSwapJson(dir, "ref-aborted.json", makeSolSwapJson({ role: "bob", phase: "aborted", timelock }));
  const { result: refAborted } = await runWithMock(["refund", "--swap", refAbortedPath, "--key", senderKey], cMature);
  assert.equal(refAborted.dryRun, true);
  assert.equal(refAborted.swap.phase, "aborted");

  // close refuses created, noid_funded, sol_locked — AND ALLOWS sol_claimed, settled, refunded, aborted, lost
  const cClaimed = new MockDualCluster({ cluster: "devnet", blockTime: timelock });
  cClaimed.setEscrowLock({
    status: LockStatus.Claimed,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: BigInt(timelock),
    revealedSecret: TEST_SECRET,
  });
  for (const ph of ["created", "noid_funded", "sol_locked"]) {
    const p = writeSwapJson(dir, `close-${ph}.json`, makeSolSwapJson({ role: "bob", phase: ph, timelock }));
    await assert.rejects(() => runWithMock(["close", "--swap", p, "--key", senderKey], cClaimed), new RegExp(`refusing "close" in swap phase "${ph}"`));
  }
  for (const ph of ["sol_claimed", "settled", "refunded", "aborted", "lost"]) {
    const p = writeSwapJson(dir, `close-ok-${ph}.json`, makeSolSwapJson({ role: "bob", phase: ph, timelock }));
    const { result: cl } = await runWithMock(["close", "--swap", p, "--key", senderKey], cClaimed);
    assert.equal(cl.dryRun, true);
    assert.equal(cl.swap.phase, ph);
  }
});

test("57. --swap FILE flag-vs-swapfile disagreement refusal, signer pubkey check, and pending_intent enforcement", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const receiverKey = writeKeyFile(dir, "receiver.json", RECEIVER_KP);
  const otherKey = writeKeyFile(dir, "other.json", FEE_PAYER_KP);
  const secretFile = writeSecretFile(dir, "secret.hex", TEST_SECRET);
  const timelock = 1_750_001_200;

  const lockId = computeLockId({
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: BigInt(timelock),
  });
  const lockIdHex = lockId.toString("hex");
  const escrowPdaB58 = encodePubkey(deriveEscrowPda(PROGRAM_ID_B58, lockId).pubkey);
  const otherEscrowPdaB58 = encodePubkey(deriveEscrowPda(PROGRAM_ID_B58, Buffer.alloc(32, 0x55)).pubkey);

  const bobNoIntent = writeSwapJson(
    dir,
    "bob-no-intent.json",
    makeSolSwapJson({ role: "bob", phase: "noid_funded", timelock, solKeyPubkey: SENDER_B58 })
  );
  const cEmpty = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });

  // 1. Explicit CLI flag disagreements with swap file MUST fail closed before RPC
  const disagreeCases = [
    ["--program-id", FEE_PAYER_B58, /--program-id.*disagrees with --swap/i],
    ["--asset", "usdc", /--asset.*disagrees with --swap/i],
    ["--amount-units", "9999999", /--amount-units.*disagrees with --swap/i],
    ["--lock-addr", "12".repeat(32), /--lock-addr.*disagrees with --swap/i],
    ["--receiver", FEE_PAYER_B58, /--receiver.*disagrees with --swap/i],
    ["--timelock", "1750009999", /--timelock.*disagrees with --swap/i],
  ];
  for (const [flag, val, re] of disagreeCases) {
    await assert.rejects(
      () => runWithMock(["lock", "--swap", bobNoIntent, "--key", senderKey, flag, val], cEmpty),
      re
    );
  }
  // --sender & --lock-id disagreements on status
  const bobObserved = writeSwapJson(
    dir,
    "bob-obs.json",
    makeSolSwapJson({ role: "bob", phase: "sol_locked", timelock, observedLockId: lockIdHex })
  );
  await assert.rejects(
    () => runWithMock(["status", "--swap", bobObserved, "--sender", FEE_PAYER_B58], cEmpty),
    /--sender.*disagrees with --swap/i
  );
  await assert.rejects(
    () => runWithMock(["status", "--swap", bobObserved, "--lock-id", "ee".repeat(32)], cEmpty),
    /--lock-id.*disagrees with --swap/i
  );

  // 2. Signer pubkey mismatch against swap file refused BEFORE RPC
  const callsBefore = cEmpty.calls.length;
  await assert.rejects(
    () => runWithMock(["lock", "--swap", bobNoIntent, "--key", otherKey], cEmpty),
    /does not match public\.sol\.bob_sender/i
  );
  assert.equal(cEmpty.calls.length, callsBefore);

  const aliceNoIntent = writeSwapJson(
    dir,
    "alice-no-intent.json",
    makeSolSwapJson({ role: "alice", phase: "sol_locked", timelock, solKeyPubkey: RECEIVER_B58 })
  );
  await assert.rejects(
    () => runWithMock(["claim", "--swap", aliceNoIntent, "--key", otherKey, "--secret-file", secretFile], cEmpty),
    /does not match public\.sol\.alice_receiver/i
  );
  assert.equal(cEmpty.calls.length, callsBefore);

  // 3. Pending intent enforcement on lock:
  //    (a) dry-run allowed without pending_intent (and NO "no --swap FILE" warning)
  const { result: dryOk } = await runWithMock(["lock", "--swap", bobNoIntent, "--key", senderKey], cEmpty);
  assert.equal(dryOk.dryRun, true);
  assert.equal(dryOk.lockId, lockIdHex);
  assert.equal(dryOk.warnings.includes(live.NO_SWAP_WARNING), false);

  //    (b) --send refused without pending_intent unless --allow-no-intent
  await assert.rejects(
    () => runWithMock(["lock", "--swap", bobNoIntent, "--key", senderKey, "--send"], cEmpty),
    /refusing lock --send without a matching pending_intent/i
  );
  const { result: allowNoIntentRes } = await runWithMock(
    ["lock", "--swap", bobNoIntent, "--key", senderKey, "--send", "--allow-no-intent"],
    cEmpty
  );
  assert.equal(allowNoIntentRes.sent, true);
  assert.ok(allowNoIntentRes.warnings.some((w) => /WARNING \[--allow-no-intent\]/i.test(w)));

  //    (c) wrong pending_intent.kind, wrong lock_id_hex, wrong escrow_pda refused in BOTH dry-run and --send!
  const wrongKindSwap = writeSwapJson(
    dir,
    "bob-wrong-kind.json",
    makeSolSwapJson({
      role: "bob",
      phase: "noid_funded",
      pendingIntent: { kind: "refund_sol", lock_id_hex: lockIdHex, escrow_pda: escrowPdaB58, timelock, created_at: 1_750_000_000 },
    })
  );
  await assert.rejects(() => runWithMock(["lock", "--swap", wrongKindSwap, "--key", senderKey], cEmpty), /pending_intent\.kind is "refund_sol", expected "lock_sol"/i);
  await assert.rejects(() => runWithMock(["lock", "--swap", wrongKindSwap, "--key", senderKey, "--send"], cEmpty), /pending_intent\.kind is "refund_sol", expected "lock_sol"/i);

  const wrongLockIdSwap = writeSwapJson(
    dir,
    "bob-wrong-lid.json",
    makeSolSwapJson({
      role: "bob",
      phase: "noid_funded",
      pendingIntent: { kind: "lock_sol", lock_id_hex: "dd".repeat(32), escrow_pda: escrowPdaB58, timelock, created_at: 1_750_000_000 },
    })
  );
  await assert.rejects(() => runWithMock(["lock", "--swap", wrongLockIdSwap, "--key", senderKey], cEmpty), /pending_intent\.lock_id_hex.*disagrees/i);

  const wrongPdaSwap = writeSwapJson(
    dir,
    "bob-wrong-pda.json",
    makeSolSwapJson({
      role: "bob",
      phase: "noid_funded",
      pendingIntent: { kind: "lock_sol", lock_id_hex: lockIdHex, escrow_pda: otherEscrowPdaB58, timelock, created_at: 1_750_000_000 },
    })
  );
  await assert.rejects(() => runWithMock(["lock", "--swap", wrongPdaSwap, "--key", senderKey, "--send"], cEmpty), /pending_intent\.escrow_pda.*disagrees/i);

  // 4. Pending intent enforcement on claim, refund, close
  const cOpen = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_100 });
  cOpen.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: BigInt(timelock),
  });
  await assert.rejects(
    () => runWithMock(["claim", "--swap", aliceNoIntent, "--key", receiverKey, "--secret-file", secretFile, "--send"], cOpen),
    /refusing claim --send without a matching pending_intent/i
  );
  const aliceWrongKind = writeSwapJson(
    dir,
    "alice-wk.json",
    makeSolSwapJson({
      role: "alice",
      phase: "sol_locked",
      pendingIntent: { kind: "lock_sol", lock_id_hex: lockIdHex, escrow_pda: escrowPdaB58, timelock, created_at: 1_750_000_000 },
    })
  );
  await assert.rejects(
    () => runWithMock(["claim", "--swap", aliceWrongKind, "--key", receiverKey, "--secret-file", secretFile, "--send"], cOpen),
    /pending_intent\.kind is "lock_sol", expected "reveal_sol"/i
  );
  const aliceGoodIntent = writeSwapJson(
    dir,
    "alice-ok.json",
    makeSolSwapJson({
      role: "alice",
      phase: "sol_locked",
      pendingIntent: { kind: "reveal_sol", lock_id_hex: lockIdHex, escrow_pda: escrowPdaB58, timelock, created_at: 1_750_000_000 },
    })
  );
  const { result: claimOk } = await runWithMock(
    ["claim", "--swap", aliceGoodIntent, "--key", receiverKey, "--secret-file", secretFile, "--send"],
    cOpen
  );
  assert.equal(claimOk.sent, true);
  assert.equal(claimOk.swap.pendingIntentKind, "reveal_sol");

  // refund & close pending_intent enforcement
  const cMature = new MockDualCluster({ cluster: "devnet", blockTime: timelock });
  cMature.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: BigInt(timelock),
  });
  const bobRefundBad = writeSwapJson(
    dir,
    "bob-ref-bad.json",
    makeSolSwapJson({
      role: "bob",
      phase: "sol_locked",
      pendingIntent: { kind: "close_sol", lock_id_hex: lockIdHex, escrow_pda: escrowPdaB58, timelock, created_at: 1_750_000_000 },
    })
  );
  await assert.rejects(
    () => runWithMock(["refund", "--swap", bobRefundBad, "--key", senderKey, "--send"], cMature),
    /pending_intent\.kind is "close_sol", expected "refund_sol"/i
  );
  const bobRefundGood = writeSwapJson(
    dir,
    "bob-ref-good.json",
    makeSolSwapJson({
      role: "bob",
      phase: "sol_locked",
      pendingIntent: { kind: "refund_sol", lock_id_hex: lockIdHex, escrow_pda: escrowPdaB58, timelock, created_at: 1_750_000_000 },
    })
  );
  const { result: refOk } = await runWithMock(["refund", "--swap", bobRefundGood, "--key", senderKey, "--send"], cMature);
  assert.equal(refOk.sent, true);
  assert.equal(refOk.swap.pendingIntentKind, "refund_sol");

  const cClaimed = new MockDualCluster({ cluster: "devnet", blockTime: timelock });
  cClaimed.setEscrowLock({
    status: LockStatus.Claimed,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: BigInt(timelock),
    revealedSecret: TEST_SECRET,
  });
  const bobCloseBad = writeSwapJson(
    dir,
    "bob-close-bad.json",
    makeSolSwapJson({
      role: "bob",
      phase: "sol_claimed",
      pendingIntent: { kind: "refund_sol", lock_id_hex: lockIdHex, escrow_pda: escrowPdaB58, timelock, created_at: 1_750_000_000 },
    })
  );
  await assert.rejects(
    () => runWithMock(["close", "--swap", bobCloseBad, "--key", senderKey, "--send"], cClaimed),
    /pending_intent\.kind is "refund_sol", expected "close_sol"/i
  );
  const bobCloseGood = writeSwapJson(
    dir,
    "bob-close-good.json",
    makeSolSwapJson({
      role: "bob",
      phase: "sol_claimed",
      pendingIntent: { kind: "close_sol", lock_id_hex: lockIdHex, escrow_pda: escrowPdaB58, timelock, created_at: 1_750_000_000 },
    })
  );
  const { result: closeOk } = await runWithMock(["close", "--swap", bobCloseGood, "--key", senderKey, "--send"], cClaimed);
  assert.equal(closeOk.sent, true);
  assert.equal(closeOk.swap.pendingIntentKind, "close_sol");
});

test("58. Cross-language integration (Rust swap-cli sol <-> Node live.js): Devnet SPL USDC & Native SOL full lifecycle, byte-for-byte parity & zero swapfile mutation", async () => {
  assert.equal(
    fs.existsSync(SWAP_CLI_BIN),
    true,
    `compiled swap-cli binary not found at ${SWAP_CLI_BIN}; build with cargo build --manifest-path swap-cli/Cargo.toml --features dev --offline`
  );

  function runSwapCli(cliArgs, { input, homeDir } = {}) {
    const env = { ...process.env };
    if (homeDir) {
      env.NOID_SWAP_HOME = homeDir;
    }
    const res = spawnSync(SWAP_CLI_BIN, cliArgs, {
      input,
      encoding: "utf8",
      env,
      stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
    assert.equal(
      res.status,
      0,
      `swap-cli ${cliArgs.join(" ")} failed (status ${res.status}):\nstderr: ${res.stderr}\nstdout: ${res.stdout}`
    );
    return res.stdout;
  }

  for (const asset of ["usdc", "sol"]) {
    const dir = makeTmpDir();
    // Separate per-party swap dirs & NOID_SWAP_HOME dirs so T9 HashlockRegistry (HIGH-9) isolates Alice & Bob cleanly.
    const aliceDir = path.join(dir, "alice");
    const bobDir = path.join(dir, "bob");
    const aliceHome = path.join(dir, "alice-home");
    const bobHome = path.join(dir, "bob-home");
    for (const d of [aliceDir, bobDir, aliceHome, bobHome]) {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    }
    const passFile = path.join(dir, "pass.txt");
    fs.writeFileSync(passFile, "cross-lang-solana-passphrase-2026\n", { mode: 0o600 });
    fs.chmodSync(passFile, 0o600);

    // 1. Seamless pipe flow (MEDIUM-3):
    //    `live.js keygen --stdout` -> `swap-cli sol solkey new --out keyfile --pubkey <PK> --seed-stdin`
    //    -> `swap-cli sol new-alice --sol-key keyfile`!
    const aliceKgSub = spawnSync(process.execPath, [LIVE_JS, "keygen", "--stdout"], {
      encoding: "utf8",
    });
    assert.equal(aliceKgSub.status, 0, aliceKgSub.stderr);
    const aliceKg = JSON.parse(aliceKgSub.stdout);
    const aliceB58 = aliceKg.address;
    const aliceSeedHex = aliceKg.seedHex;
    const aliceKp = keypairFromSeed(Buffer.from(aliceSeedHex, "hex"));
    assert.equal(encodePubkey(aliceKp.publicKey32), aliceB58);

    const aliceKeyFile = path.join(aliceDir, `alice-${asset}.solkey.json`);
    const aliceKeySealed = JSON.parse(
      runSwapCli(
        [
          "sol", "solkey", "new",
          "--out", aliceKeyFile,
          "--pubkey", aliceB58,
          "--seed-stdin",
          "--passphrase-file", passFile,
          "--fast-kdf",
        ],
        { input: aliceKgSub.stdout, homeDir: aliceHome }
      )
    );
    assert.equal(aliceKeySealed.pubkey, aliceB58);
    assert.equal(aliceKeySealed.sol_key_file, aliceKeyFile);

    // Bob generates a standard 64-byte Solana CLI JSON keypair via `live.js keygen --out`.
    const bobKeyFile = path.join(bobDir, "bob.json");
    const bobKg = await live.runCli(["keygen", "--out", bobKeyFile], {
      stdout: makeCaptureStream(),
      stderr: makeCaptureStream(),
      env: {},
    });
    const bobB58 = bobKg.address;
    const bobJsonRaw = fs.readFileSync(bobKeyFile, "utf8");
    const bobKp = keypairFromSolanaJson(JSON.parse(bobJsonRaw));
    assert.equal(encodePubkey(bobKp.publicKey32), bobB58);

    // 2. Run `swap-cli sol new-alice --sol-key <aliceKeyFile>` (--fast-kdf, --profile sol-devnet, --asset usdc|sol)
    const aliceSwap = path.join(aliceDir, `alice-${asset}.swap.json`);
    const bundleFile = path.join(dir, `alice-${asset}.bundle.json`);
    const amountUnits = asset === "sol" ? 5_000_000 : 12_500_000;

    const aliceCreated = JSON.parse(
      runSwapCli(
        [
          "sol",
          "new-alice",
          "--out", aliceSwap,
          "--bundle", bundleFile,
          "--profile", "sol-devnet",
          "--asset", asset,
          "--sol-amount-units", String(amountUnits),
          "--program-id", PROGRAM_ID_B58,
          "--alice-receiver", aliceB58,
          "--bob-sender", bobB58,
          "--alice-noid", ALICE_NOID_TEST,
          "--bob-noid", BOB_NOID_TEST,
          "--amount-micronoid", "10000000",
          "--fee-estimate", "10000",
          "--h-create", "300000",
          "--sol-key", aliceKeyFile,
          "--passphrase-file", passFile,
          "--fast-kdf",
        ],
        { homeDir: aliceHome }
      )
    );
    assert.equal(aliceCreated.role, "alice");
    assert.equal(aliceCreated.chain, "solana");
    assert.equal(aliceCreated.asset, asset);
    assert.equal(aliceCreated.sol_key_attached, true);
    const rustHashlockHex = aliceCreated.hashlock.replace(/^0x/i, "");

    // 3. Run hardened `swap-cli sol new-bob` with Bob's required off-chain agreed terms (CRITICAL-5)
    //    and isolated NOID_SWAP_HOME (HIGH-9)!
    const bobSwap = path.join(bobDir, `bob-${asset}.swap.json`);
    const bobCreated = JSON.parse(
      runSwapCli(
        [
          "sol", "new-bob",
          "--bundle", bundleFile,
          "--out", bobSwap,
          "--profile", "sol-devnet",
          "--asset", asset,
          "--sol-amount-units", String(amountUnits),
          "--amount-micronoid", "10000000",
          "--program-id", PROGRAM_ID_B58,
          "--bob-noid", BOB_NOID_TEST,
          "--bob-sender", bobB58,
          "--alice-receiver", aliceB58,
        ],
        { homeDir: bobHome }
      )
    );
    assert.equal(bobCreated.role, "bob");
    assert.equal(bobCreated.phase, "created");
    assert.equal(bobCreated.hashlock, aliceCreated.hashlock);

    // 4. Attach Bob's 64-byte Solana CLI JSON key via `swap-cli sol solkey new --swap`,
    //    then pipe `swap-cli sol solkey emit` for BOTH Alice & Bob into `live.js address --key-stdin --expect <pubkey>`!
    runSwapCli(
      [
        "sol", "solkey", "new",
        "--swap", bobSwap,
        "--pubkey", bobB58,
        "--seed-stdin",
        "--passphrase-file", passFile,
        "--fast-kdf",
      ],
      { input: bobJsonRaw, homeDir: bobHome }
    );

    const emittedAliceSeed = runSwapCli(
      ["sol", "solkey", "emit", "--swap", aliceSwap, "--passphrase-file", passFile],
      { homeDir: aliceHome }
    );
    const emittedBobSeed = runSwapCli(
      ["sol", "solkey", "emit", "--swap", bobSwap, "--passphrase-file", passFile],
      { homeDir: bobHome }
    );
    assert.equal(emittedAliceSeed.trim(), aliceSeedHex);
    assert.equal(emittedBobSeed.trim(), bobKp.secretKey32.toString("hex"));

    const aliceAddrCheck = spawnSync(
      process.execPath,
      [LIVE_JS, "address", "--key-stdin", "--expect", aliceB58],
      { input: emittedAliceSeed, encoding: "utf8" }
    );
    assert.equal(aliceAddrCheck.status, 0, aliceAddrCheck.stderr);
    assert.equal(JSON.parse(aliceAddrCheck.stdout).matched, true);

    const bobAddrCheck = spawnSync(
      process.execPath,
      [LIVE_JS, "address", "--key-stdin", "--expect", bobB58],
      { input: emittedBobSeed, encoding: "utf8" }
    );
    assert.equal(bobAddrCheck.status, 0, bobAddrCheck.stderr);
    assert.equal(JSON.parse(bobAddrCheck.stdout).matched, true);

    // 5. LOW-3: `live.js lock --swap bob.swap.json` MUST refuse while Bob is still in `phase: "created"`!
    const t0 = Math.floor(Date.now() / 1000);
    const cluster = new MockDualCluster({ cluster: "devnet", blockTime: t0 });
    cluster.setBalance(bobB58, 10_000_000_000n);
    cluster.setBalance(aliceB58, 5_000_000_000n);

    const mintBuf = asset === "sol" ? NATIVE_SOL_MINT : DEVNET_USDC_MINT;
    let bobUsdcAta = null;
    let aliceUsdcAta = null;
    if (asset === "usdc") {
      bobUsdcAta = encodePubkey(findAssociatedTokenAddressSync(bobKp.publicKey32, DEVNET_USDC_MINT).pubkey);
      aliceUsdcAta = encodePubkey(findAssociatedTokenAddressSync(aliceKp.publicKey32, DEVNET_USDC_MINT).pubkey);
      cluster.setSplTokenAccount(bobUsdcAta, {
        mint: DEVNET_USDC_MINT,
        owner: bobKp.publicKey32,
        amount: 50_000_000n,
      });
    }

    await assert.rejects(
      () =>
        runWithMock(
          ["lock", "--swap", bobSwap, "--key-stdin", "--timelock", String(t0 + 1_200)],
          cluster,
          { stdin: emittedBobSeed, stdinIsTTY: false }
        ),
      /refusing "lock" in swap phase "created"/i
    );

    // Helper generating canonical Rust `swap-cli sol tick` Solana fixtures.
    // Exact canonical SPL `getAccountInfo` order:
    //   [program_id, program_data_address, (escrow_pda, vault_pda when lock_id known), receiver_ta, sender_ta, mint] + getBalance(receiver)
    const progResp = cluster.accountsA.get(PROGRAM_ID_B58).value;
    const pdResp = cluster.accountsA.get(PROGRAM_DATA_B58).value;
    const mintResp = asset === "usdc" ? cluster.accountsA.get(DEVNET_USDC_MINT_B58).value : null;
    const makeRustSolFixture = ({
      slot,
      blockTime,
      includeLock = false,
      escrowValue = null,
      vaultValue = null,
      receiverTaValue = null,
      senderTaValue = null,
      receiverBalance = 5_000_000_000,
    }) => {
      const calls = [
        { method: "getGenesisHash", result: DEVNET_GENESIS_HASH },
        { method: "getSlot", result: slot },
        { method: "getBlockTime", result: blockTime },
        { method: "getAccountInfo", result: { context: { slot }, value: progResp } },
        { method: "getAccountInfo", result: { context: { slot }, value: pdResp } },
      ];
      if (includeLock) {
        calls.push({ method: "getAccountInfo", result: { context: { slot }, value: escrowValue } });
      }
      if (asset === "usdc") {
        if (includeLock) {
          calls.push({ method: "getAccountInfo", result: { context: { slot }, value: vaultValue } });
        }
        calls.push({ method: "getAccountInfo", result: { context: { slot }, value: receiverTaValue } });
        calls.push({ method: "getAccountInfo", result: { context: { slot }, value: senderTaValue } });
        calls.push({ method: "getAccountInfo", result: { context: { slot }, value: mintResp } });
      }
      calls.push({ method: "getBalance", result: { context: { slot }, value: receiverBalance } });
      calls.push({ method: "getMinimumBalanceForRentExemption", result: Number(SOLANA_RENT_EXEMPT_ZERO_BYTES) });
      calls.push({ method: "getMinimumBalanceForRentExemption", result: Number(VAULT_RENT_LAMPORTS) });
      calls.push({ method: "getMinimumBalanceForRentExemption", result: Number(ESCROW_RENT_LAMPORTS) });
      return { description: `cross-lang ${asset} fixture`, calls };
    };
    const writeDualNoidObs = (tag, tip, observedAt) => {
      const obs = {
        observed_at: observedAt,
        tip,
        tip_time: observedAt,
        next_call_height: tip + 1,
        instances: [
          {
            instance: { slot_index: 0, creation_id: 1, amount_micronoid: 10_000_000 },
            matches_opening: true,
            active_authority: null,
          },
        ],
      };
      const f1 = path.join(bobDir, `noid1-${tag}.obs.json`);
      const f2 = path.join(bobDir, `noid2-${tag}.obs.json`);
      fs.writeFileSync(f1, JSON.stringify(obs));
      fs.writeFileSync(f2, JSON.stringify(obs));
      return [f1, f2];
    };

    const bobAtaResp = asset === "usdc" ? cluster.accountsA.get(bobUsdcAta).value : null;

    // 6. Real Rust Bob flow: Tick 1 (observe NOID funding at tip 300_005 -> `noid_funded`) ->
    //    `swap-cli sol selftest` -> Tick 2 (finalized NOID at tip 300_023 -> Rust emits `lock_sol`!) ->
    //    `swap-cli sol intent set --kind lock_sol` -> `live.js lock --swap bob.swap.json --key-stdin --send`!
    const [noidT1a, noidT1b] = writeDualNoidObs("t1", 300_005, t0);
    const solT1a = path.join(bobDir, "sol1-t1.fixture.json");
    const solT1b = path.join(bobDir, "sol2-t1.fixture.json");
    fs.writeFileSync(
      solT1a,
      JSON.stringify(makeRustSolFixture({ slot: 300_000_001, blockTime: t0, senderTaValue: bobAtaResp }))
    );
    fs.writeFileSync(
      solT1b,
      JSON.stringify(makeRustSolFixture({ slot: 300_000_003, blockTime: t0 + 2, senderTaValue: bobAtaResp }))
    );

    const tick1Out = JSON.parse(
      runSwapCli(
        [
          "sol", "tick",
          "--swap", bobSwap,
          "--noid-fixture", noidT1a,
          "--noid-fixture", noidT1b,
          "--sol-fixture", solT1a,
          "--sol-fixture-2", solT1b,
          "--now", String(t0 + 2),
          "--write",
        ],
        { homeDir: bobHome }
      )
    );
    assert.equal(tick1Out.next_phase, "noid_funded");
    assert.equal(tick1Out.action.kind, "wait");
    assert.equal(tick1Out.written, true);

    // Run real Bob client-R self-test (`swap-cli sol selftest`, MEDIUM-8)
    const selftestOut = JSON.parse(
      runSwapCli(
        ["sol", "selftest", "--swap", bobSwap, "--call-height", "300024"],
        { homeDir: bobHome }
      )
    );
    assert.equal(selftestOut.client_r_selftest, "passed");

    // Tick 2 at tip 300_023 (300_023 - 300_005 = 18 >= NOID_FINALITY_DEPTH): finalized NOID + selftest passed -> Rust `lock_sol`!
    const t1 = Math.max(t0 + 5, Math.floor(Date.now() / 1000));
    cluster.blockTime = { [RPC_A]: t1, [RPC_B]: t1 + 2 };

    const [noidT2a, noidT2b] = writeDualNoidObs("t2", 300_023, t1 + 2);
    const solT2a = path.join(bobDir, "sol1-t2.fixture.json");
    const solT2b = path.join(bobDir, "sol2-t2.fixture.json");
    fs.writeFileSync(
      solT2a,
      JSON.stringify(makeRustSolFixture({ slot: 300_000_005, blockTime: t1, senderTaValue: bobAtaResp }))
    );
    fs.writeFileSync(
      solT2b,
      JSON.stringify(makeRustSolFixture({ slot: 300_000_007, blockTime: t1 + 2, senderTaValue: bobAtaResp }))
    );

    const tick2Out = JSON.parse(
      runSwapCli(
        [
          "sol", "tick",
          "--swap", bobSwap,
          "--noid-fixture", noidT2a,
          "--noid-fixture", noidT2b,
          "--sol-fixture", solT2a,
          "--sol-fixture-2", solT2b,
          "--now", String(t1 + 2),
          "--write",
        ],
        { homeDir: bobHome }
      )
    );
    assert.equal(tick2Out.next_phase, "noid_funded");
    assert.equal(tick2Out.action.kind, "lock_sol", `expected lock_sol, got: ${JSON.stringify(tick2Out)}`);
    assert.equal(tick2Out.written, true);
    const rustLockIdHex = tick2Out.action.lock_id_hex;
    const timelock = tick2Out.action.timelock;

    // Cross-check JS dry-run lock produces the EXACT SAME lock_id byte-for-byte as Rust `sol tick`!
    const { result: dryLock } = await runWithMock(
      ["lock", "--swap", bobSwap, "--key-stdin", "--timelock", String(timelock)],
      cluster,
      { stdin: emittedBobSeed, stdinIsTTY: false }
    );
    assert.equal(dryLock.dryRun, true);
    assert.equal(dryLock.lockAddr, rustHashlockHex);
    assert.equal(dryLock.lockId, rustLockIdHex);

    // Set Bob's `lock_sol` intent in Rust swap-cli
    const bobIntentOut = JSON.parse(
      runSwapCli(
        [
          "sol", "intent", "set",
          "--swap", bobSwap,
          "--kind", "lock_sol",
          "--lock-id", dryLock.lockId,
          "--escrow-pda", dryLock.escrowPda,
          "--timelock", String(timelock),
        ],
        { homeDir: bobHome }
      )
    );
    assert.equal(bobIntentOut.pending_intent.kind, "lock_sol");
    assert.equal(bobIntentOut.pending_intent.lock_id_hex, dryLock.lockId);
    assert.equal(bobIntentOut.pending_intent.escrow_pda, dryLock.escrowPda);

    const bobShaBefore = fileSha256(bobSwap);

    // Broadcast Bob's lock using ONLY `--swap bob.swap.json --key-stdin --send` (all terms + timelock from Rust swapfile!)
    const { result: liveLock } = await runWithMock(
      ["lock", "--swap", bobSwap, "--key-stdin", "--send"],
      cluster,
      { stdin: emittedBobSeed, stdinIsTTY: false }
    );
    assert.equal(liveLock.sent, true);
    assert.equal(liveLock.confirmed, true);
    assert.equal(liveLock.lockId, bobIntentOut.pending_intent.lock_id_hex);
    assert.equal(liveLock.escrowPda, bobIntentOut.pending_intent.escrow_pda);
    assert.equal(liveLock.lockAddr, rustHashlockHex);
    assert.equal(liveLock.sender, bobB58);
    assert.equal(liveLock.receiver, aliceB58);
    assert.equal(liveLock.amountUnits, String(amountUnits));
    assert.equal(liveLock.warnings.includes(live.NO_SWAP_WARNING), false);
    assert.equal(fileSha256(bobSwap), bobShaBefore, "live.js MUST NOT modify bob.swap.json");

    // 7. Seed on-chain Open LockAccount (+ SPL vault for USDC) -> Alice `intent set (reveal_sol)` ->
    //    `swap-cli sol secret` + piped `solkey emit` -> `live.js claim --swap alice.swap.json --secret-file ... --key-stdin --send`
    const lockInfo = cluster.setEscrowLock({
      status: LockStatus.Open,
      sender: bobKp.publicKey32,
      receiver: aliceKp.publicKey32,
      mint: mintBuf,
      amount: BigInt(amountUnits),
      lockAddr: Buffer.from(rustHashlockHex, "hex"),
      timelock: BigInt(timelock),
    });
    assert.equal(lockInfo.lockIdHex, liveLock.lockId);
    assert.equal(lockInfo.escrowPdaB58, liveLock.escrowPda);
    if (asset === "usdc") {
      cluster.setSplTokenAccount(lockInfo.vaultPdaB58, {
        mint: DEVNET_USDC_MINT,
        owner: lockInfo.escrowPda,
        amount: BigInt(amountUnits),
      });
    }

    // Set Alice's `reveal_sol` intent in Rust swap-cli
    const aliceIntentOut = JSON.parse(
      runSwapCli(
        [
          "sol", "intent", "set",
          "--swap", aliceSwap,
          "--kind", "reveal_sol",
          "--lock-id", liveLock.lockId,
          "--escrow-pda", liveLock.escrowPda,
          "--timelock", String(timelock),
        ],
        { homeDir: aliceHome }
      )
    );
    assert.equal(aliceIntentOut.pending_intent.kind, "reveal_sol");

    // Extract Alice's sealed claim secret from Rust swap-cli over stdout pipe
    const rustSecretHex = runSwapCli(
      ["sol", "secret", "--swap", aliceSwap, "--passphrase-file", passFile],
      { homeDir: aliceHome }
    ).trim();
    assert.match(rustSecretHex, /^[0-9a-f]{64}$/);
    const rustSecretBuf = Buffer.from(rustSecretHex, "hex");
    // Cross-language Poseidon2b parity check: JS poseidon2bAddrRaw(Rust secret) === Rust public.hashlock!
    assert.equal(poseidon2bAddrRaw(rustSecretBuf).toString("hex"), rustHashlockHex);

    const secretFile = path.join(aliceDir, `alice-${asset}.secret.hex`);
    fs.writeFileSync(secretFile, `${rustSecretHex}\n`, { mode: 0o600 });
    fs.chmodSync(secretFile, 0o600);

    const aliceShaBefore = fileSha256(aliceSwap);

    // Status read-only check on Alice's swap file (MEDIUM-2: sol-devnet default claimCutoffSecs = 300)
    const { result: stAlice } = await runWithMock(["status", "--swap", aliceSwap], cluster);
    assert.equal(stAlice.exists, true);
    assert.equal(stAlice.lockId, liveLock.lockId);
    assert.equal(stAlice.lockAddr, rustHashlockHex);
    assert.equal(stAlice.claimCutoffSecs, 300);

    // Broadcast Alice's claim using ONLY `--swap alice.swap.json --secret-file ... --key-stdin --send`!
    const { result: liveClaim } = await runWithMock(
      ["claim", "--swap", aliceSwap, "--secret-file", secretFile, "--key-stdin", "--send"],
      cluster,
      { stdin: emittedAliceSeed, stdinIsTTY: false }
    );
    assert.equal(liveClaim.sent, true);
    assert.equal(liveClaim.confirmed, true);
    assert.equal(liveClaim.lockId, liveLock.lockId);
    assert.equal(liveClaim.lockAddr, rustHashlockHex);
    assert.equal(liveClaim.receiver, aliceB58);
    assert.equal(liveClaim.autoCreateAta, asset === "usdc");
    assert.equal(liveClaim.claimCutoffSecs, 300);
    assert.equal(liveClaim.warnings.includes(live.NO_SWAP_WARNING), false);

    // Decode broadcast Claim instruction and verify preimage matches Rust hashlock 100% byte-for-byte
    const claimTx = cluster.sentTxs[cluster.sentTxs.length - 1];
    assert.equal(claimTx.signaturesValid, true);
    const claimIxDecoded = decodeInstructionData(claimTx.instructions[claimTx.instructions.length - 1].data);
    assert.equal(claimIxDecoded.tag, InstructionTag.Claim);
    assert.equal(claimIxDecoded.secret.toString("hex"), rustSecretHex);
    assert.equal(poseidon2bAddrRaw(claimIxDecoded.secret).toString("hex"), rustHashlockHex);

    // 8. Verify neither alice.swap.json nor bob.swap.json was modified by live.js (SHA-256 identical!)
    assert.equal(fileSha256(aliceSwap), aliceShaBefore, "live.js MUST NOT modify alice.swap.json");
    assert.equal(fileSha256(bobSwap), bobShaBefore, "live.js MUST NOT modify bob.swap.json");

    // 9. Bidirectional Rust verification: feed JS-encoded Claimed LockAccount (with Alice's revealed secret)
    //    into real Rust `swap-cli sol tick --write` (dual-RPC fixtures with canonical SPL getAccountInfo order:
    //    [program_id, program_data_address, escrow_pda, vault_pda, receiver_ta, sender_ta, mint] + getBalance(receiver))
    //    so Rust independently recomputes `compute_lock_id`, validates `LockAccount::decode`, verifies
    //    `sol_poseidon2b::addr_raw`, transitions Bob to `sol_claimed` -> then Bob runs `live.js close --swap --send`!
    const claimedLockInfo = cluster.setEscrowLock({
      status: LockStatus.Claimed,
      sender: bobKp.publicKey32,
      receiver: aliceKp.publicKey32,
      mint: mintBuf,
      amount: BigInt(amountUnits),
      lockAddr: Buffer.from(rustHashlockHex, "hex"),
      timelock: BigInt(timelock),
      revealedSecret: claimIxDecoded.secret,
    });
    assert.equal(claimedLockInfo.lockIdHex, liveLock.lockId);
    assert.equal(claimedLockInfo.escrowPdaB58, liveLock.escrowPda);

    let aliceAtaResp = null;
    if (asset === "usdc") {
      cluster.setSplTokenAccount(aliceUsdcAta, {
        mint: DEVNET_USDC_MINT,
        owner: aliceKp.publicKey32,
        amount: BigInt(amountUnits),
      });
      aliceAtaResp = cluster.accountsA.get(aliceUsdcAta).value;
    }

    const escrowResp = cluster.accountsA.get(claimedLockInfo.escrowPdaB58).value;
    const t2 = t1 + 10;
    const solFix1 = path.join(bobDir, `sol1-${asset}-claimed.fixture.json`);
    const solFix2 = path.join(bobDir, `sol2-${asset}-claimed.fixture.json`);
    fs.writeFileSync(
      solFix1,
      JSON.stringify(
        makeRustSolFixture({
          slot: 300_000_010,
          blockTime: t2,
          includeLock: true,
          escrowValue: escrowResp,
          vaultValue: null, // vault_pda closed on Claim
          receiverTaValue: aliceAtaResp,
          senderTaValue: bobAtaResp,
        })
      )
    );
    fs.writeFileSync(
      solFix2,
      JSON.stringify(
        makeRustSolFixture({
          slot: 300_000_012,
          blockTime: t2 + 2,
          includeLock: true,
          escrowValue: escrowResp,
          vaultValue: null,
          receiverTaValue: aliceAtaResp,
          senderTaValue: bobAtaResp,
        })
      )
    );
    const [noidT3a, noidT3b] = writeDualNoidObs("t3", 300_025, t2 + 2);

    const rustTickOut = JSON.parse(
      runSwapCli(
        [
          "sol", "tick",
          "--swap", bobSwap,
          "--noid-fixture", noidT3a,
          "--noid-fixture", noidT3b,
          "--sol-fixture", solFix1,
          "--sol-fixture-2", solFix2,
          "--now", String(t2 + 2),
          "--write",
        ],
        { homeDir: bobHome }
      )
    );
    assert.equal(rustTickOut.next_phase, "sol_claimed");
    assert.equal(rustTickOut.action.kind, "claim_noid");
    assert.equal(rustTickOut.secret_learned, true);
    assert.equal(rustTickOut.written, true);

    const bobAfterTick = JSON.parse(fs.readFileSync(bobSwap, "utf8"));
    assert.equal(bobAfterTick.phase, "sol_claimed");
    assert.equal(bobAfterTick.observed_lock_id, liveLock.lockId);
    assert.equal(bobAfterTick.observed_timelock, timelock);
    assert.equal(bobAfterTick.revealed_secret_hex, rustSecretHex);

    // Record `close_sol` intent in Rust and execute `live.js close --swap bob.swap.json --key-stdin --send`
    runSwapCli(
      [
        "sol", "intent", "set",
        "--swap", bobSwap,
        "--kind", "close_sol",
        "--lock-id", liveLock.lockId,
        "--escrow-pda", liveLock.escrowPda,
        "--timelock", String(timelock),
      ],
      { homeDir: bobHome }
    );
    const bobCloseShaBefore = fileSha256(bobSwap);
    const { result: liveClose } = await runWithMock(
      ["close", "--swap", bobSwap, "--key-stdin", "--send"],
      cluster,
      { stdin: emittedBobSeed, stdinIsTTY: false }
    );
    assert.equal(liveClose.sent, true);
    assert.equal(liveClose.confirmed, true);
    assert.equal(liveClose.lockId, liveLock.lockId);
    assert.equal(liveClose.escrowPda, liveLock.escrowPda);
    assert.equal(liveClose.swap.phase, "sol_claimed");
    assert.equal(liveClose.swap.pendingIntentKind, "close_sol");
    assert.equal(fileSha256(bobSwap), bobCloseShaBefore, "live.js close MUST NOT modify bob.swap.json");
  }
});

test("59. JS audit regressions (LOW-1, LOW-2, LOW-3, MEDIUM-2, INFO-4): all-zero seed rejection, parsed JSON zeroing, balance --key zeroization, lock phase created refusal, profile-aware claimCutoffSecs, and readStdinLimited listener cleanup", async () => {
  const { EventEmitter } = require("node:events");
  const dir = makeTmpDir();

  // 1. LOW-1: loadKeypair rejects all-zero 32-byte Ed25519 seed JSON files (matching derived pubkey AND all-64 zeros)
  const zeroSeedKp = keypairFromSeed(Buffer.alloc(32, 0));
  const zeroKeyValidPubFile = path.join(dir, "zero-valid-pub.json");
  fs.writeFileSync(zeroKeyValidPubFile, JSON.stringify(Array.from(zeroSeedKp.keypair64)) + "\n", {
    mode: 0o600,
  });
  const zeroKeyAll64File = path.join(dir, "zero-all-64.json");
  fs.writeFileSync(zeroKeyAll64File, JSON.stringify(new Array(64).fill(0)) + "\n", {
    mode: 0o600,
  });
  assert.throws(() => live.loadKeypair(zeroKeyValidPubFile), /all-zero Ed25519 seed refused/i);
  assert.throws(() => live.loadKeypair(zeroKeyAll64File), /all-zero Ed25519 seed refused/i);

  //    parseKeypairText zeroes parsed 64-byte JSON array inside `finally` on BOTH valid and failing parses
  const origJsonParse = JSON.parse;
  const capturedParsedArrays = [];
  JSON.parse = function patchedParse(text, reviver) {
    const res = origJsonParse.call(JSON, text, reviver);
    if (Array.isArray(res) && res.length === 64) {
      capturedParsedArrays.push(res);
    }
    return res;
  };
  try {
    const validArrStr = JSON.stringify(Array.from(SENDER_KP.keypair64));
    const parsedKp = live.parseKeypairText(validArrStr, "--key-stdin");
    assert.deepEqual(parsedKp.publicKey32, SENDER_KP.publicKey32);
    parsedKp.secretKey32.fill(0);
    parsedKp.keypair64.fill(0);

    const badPubArr = Array.from(SENDER_KP.keypair64);
    badPubArr[63] ^= 1;
    assert.throws(() => live.parseKeypairText(JSON.stringify(badPubArr), "--key-stdin"), /key text not shown/i);

    assert.throws(
      () => live.parseKeypairText(JSON.stringify(Array.from(zeroSeedKp.keypair64)), "--key-stdin"),
      /all-zero Ed25519 seed refused.*key text not shown/i
    );
  } finally {
    JSON.parse = origJsonParse;
  }
  assert.equal(capturedParsedArrays.length, 3, "expected 3 captured 64-byte JSON arrays");
  for (const arr of capturedParsedArrays) {
    assert.equal(
      arr.every((b) => b === 0),
      true,
      "parsed 64-byte JSON array MUST be zeroed in finally"
    );
  }

  // 2. LOW-2: `balance --key FILE` copies `Buffer.from(kp.publicKey32)` and zeroizes private key bytes in `finally`
  const senderKeyFile = writeKeyFile(dir, "sender-bal.json", SENDER_KP);
  const cBal = new MockDualCluster({ cluster: "devnet" });
  const capturedKeypairs64 = [];
  const origConcat = Buffer.concat;
  Buffer.concat = function patchedConcat(list, totalLength) {
    const res = origConcat.call(Buffer, list, totalLength);
    if (res.length === 64 && res.subarray(0, 32).equals(SENDER_KP.secretKey32)) {
      capturedKeypairs64.push(res);
    }
    return res;
  };
  let balRes;
  try {
    ({ result: balRes } = await runWithMock(["balance", "--key", senderKeyFile], cBal));
  } finally {
    Buffer.concat = origConcat;
  }
  assert.equal(balRes.address, SENDER_B58);
  assert.equal(balRes.solLamports, "10000000000");
  assert.ok(capturedKeypairs64.length >= 1, "expected keypair64 buffer capture during balance --key");
  for (const buf64 of capturedKeypairs64) {
    assert.deepEqual(
      buf64,
      Buffer.alloc(64, 0),
      "balance --key MUST zeroize keypair64 bytes inside finally"
    );
  }

  // 3. LOW-3: `SWAP_REFUSED_PHASES.lock` explicitly includes `"created"` and refuses lock before NOID funding
  assert.equal(live.SWAP_REFUSED_PHASES.lock.has("created"), true);
  const timelock = 1_750_003_600;
  const createdBobSwap = writeSwapJson(
    dir,
    "bob-created.swap.json",
    makeSolSwapJson({ role: "bob", phase: "created", timelock })
  );
  const cEmpty = new MockDualCluster({ cluster: "devnet", blockTime: 1_750_000_000 });
  const callsBeforeCreated = cEmpty.calls.length;
  await assert.rejects(
    () => runWithMock(["lock", "--swap", createdBobSwap, "--key", senderKeyFile], cEmpty),
    /refusing "lock" in swap phase "created"/i
  );
  assert.equal(cEmpty.calls.length, callsBeforeCreated, "refusal must occur before any RPC call");

  // 4. MEDIUM-2: profile-aware default `claimCutoffSecs` when `--swap FILE` is passed without `--claim-cutoff-secs`
  //    sol-rehearsal -> 180, sol-devnet -> 300, sol-mainnet -> 300 (exact parity with swap-cli/src/sol_params.rs)
  assert.equal(live.SOL_PROFILE_CLAIM_CUTOFF_SECS["sol-rehearsal"], 180);
  assert.equal(live.SOL_PROFILE_CLAIM_CUTOFF_SECS["sol-devnet"], 300);
  assert.equal(live.SOL_PROFILE_CLAIM_CUTOFF_SECS["sol-mainnet"], 300);

  const receiverKeyFile = writeKeyFile(dir, "receiver.json", RECEIVER_KP);
  const secretFile = writeSecretFile(dir, "secret.hex", TEST_SECRET);

  // Set blockTime = timelock - 250 (strictly inside 300s cutoff, strictly outside 180s cutoff!)
  const blockTimeMid = timelock - 250;
  const cMidDev = new MockDualCluster({ cluster: "devnet", blockTime: blockTimeMid });
  cMidDev.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: BigInt(timelock),
  });
  const cMidMain = new MockDualCluster({ cluster: "mainnet-beta", immutable: true, blockTime: blockTimeMid });
  cMidMain.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: BigInt(timelock),
  });

  const rehAliceSwap = writeSwapJson(
    dir,
    "alice-rehearsal.swap.json",
    makeSolSwapJson({ role: "alice", phase: "sol_locked", profile: "sol-rehearsal", timelock })
  );
  const devAliceSwap = writeSwapJson(
    dir,
    "alice-devnet.swap.json",
    makeSolSwapJson({ role: "alice", phase: "sol_locked", profile: "sol-devnet", timelock })
  );
  const mainAliceSwap = writeSwapJson(
    dir,
    "alice-mainnet.swap.json",
    makeSolSwapJson({ role: "alice", phase: "sol_locked", profile: "sol-mainnet", timelock })
  );

  // status & watch: sol-rehearsal -> 180 (cutoff NOT reached at -250s), sol-devnet/sol-mainnet -> 300 (cutoff REACHED at -250s)
  const { result: stReh } = await runWithMock(["status", "--swap", rehAliceSwap], cMidDev);
  assert.equal(stReh.claimCutoffSecs, 180);
  assert.equal(stReh.claimCutoffReached, false);

  const { result: wReh } = await runWithMock(
    ["watch", "--swap", rehAliceSwap, "--max-polls", "1", "--poll-ms", "0"],
    cMidDev,
    { sleepFn: async () => {} }
  );
  assert.equal(wReh.claimCutoffSecs, 180);
  assert.equal(wReh.claimCutoffReached, false);

  const { result: stDev } = await runWithMock(["status", "--swap", devAliceSwap], cMidDev);
  assert.equal(stDev.claimCutoffSecs, 300);
  assert.equal(stDev.claimCutoffReached, true);

  const { result: wDev } = await runWithMock(
    ["watch", "--swap", devAliceSwap, "--max-polls", "1", "--poll-ms", "0"],
    cMidDev,
    { sleepFn: async () => {} }
  );
  assert.equal(wDev.claimCutoffSecs, 300);
  assert.equal(wDev.claimCutoffReached, true);

  const { result: stMain } = await runWithMock(["status", "--swap", mainAliceSwap], cMidMain);
  assert.equal(stMain.claimCutoffSecs, 300);
  assert.equal(stMain.claimCutoffReached, true);

  // claim at timelock - 250: sol-rehearsal (180s) ALLOWED; sol-devnet (300s) & sol-mainnet (300s) REFUSED!
  const { result: claimRehOk } = await runWithMock(
    ["claim", "--swap", rehAliceSwap, "--key", receiverKeyFile, "--secret-file", secretFile],
    cMidDev
  );
  assert.equal(claimRehOk.dryRun, true);
  assert.equal(claimRehOk.claimCutoffSecs, 180);

  await assert.rejects(
    () =>
      runWithMock(
        ["claim", "--swap", devAliceSwap, "--key", receiverKeyFile, "--secret-file", secretFile],
        cMidDev
      ),
    /past claim cutoff:.*timelock - 300s/i
  );
  await assert.rejects(
    () =>
      runWithMock(
        ["claim", "--swap", mainAliceSwap, "--key", receiverKeyFile, "--secret-file", secretFile],
        cMidMain
      ),
    /past claim cutoff:.*timelock - 300s/i
  );

  // Explicit --claim-cutoff-secs overrides profile default on claim & status
  await assert.rejects(
    () =>
      runWithMock(
        [
          "claim",
          "--swap", rehAliceSwap,
          "--key", receiverKeyFile,
          "--secret-file", secretFile,
          "--claim-cutoff-secs", "300",
        ],
        cMidDev
      ),
    /past claim cutoff:.*timelock - 300s/i
  );
  const { result: stRehOverride } = await runWithMock(
    ["status", "--swap", rehAliceSwap, "--claim-cutoff-secs", "260"],
    cMidDev
  );
  assert.equal(stRehOverride.claimCutoffSecs, 260);
  assert.equal(stRehOverride.claimCutoffReached, true);

  // sol-rehearsal refuses claim once past 180s cutoff (timelock - 179)
  const cPastReh = new MockDualCluster({ cluster: "devnet", blockTime: timelock - 179 });
  cPastReh.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: BigInt(timelock),
  });
  await assert.rejects(
    () =>
      runWithMock(
        ["claim", "--swap", rehAliceSwap, "--key", receiverKeyFile, "--secret-file", secretFile],
        cPastReh
      ),
    /past claim cutoff:.*timelock - 180s/i
  );

  // 5. INFO-4: `readStdinLimited` removes ALL 3 listeners (`data`, `end`, `error`) on every settlement path
  //    so repeated in-process `runCli` calls never leak listeners.
  const mockStream = new EventEmitter();
  mockStream.isTTY = false;
  mockStream.pause = () => {};

  const assertZeroListeners = (stage) => {
    assert.equal(mockStream.listenerCount("data"), 0, `leaked data listener after ${stage}`);
    assert.equal(mockStream.listenerCount("end"), 0, `leaked end listener after ${stage}`);
    assert.equal(mockStream.listenerCount("error"), 0, `leaked error listener after ${stage}`);
  };

  // (a) 15 repeated normal `end` settlements (exceeding default EventEmitter maxListeners=10 if leaked!)
  const seedHex = SENDER_KP.secretKey32.toString("hex");
  for (let i = 0; i < 15; i++) {
    const p = live.runCli(["address", "--key-stdin", "--expect", SENDER_B58], {
      stdinStream: mockStream,
      stdinIsTTY: false,
      stdout: makeCaptureStream(),
      stderr: makeCaptureStream(),
      env: {},
    });
    mockStream.emit("data", Buffer.from(seedHex + "\n"));
    mockStream.emit("end");
    const out = await p;
    assert.equal(out.matched, true);
    assertZeroListeners(`normal end #${i}`);
  }

  // (b) maxBytes overflow settlement cleans up `data`, `end`, AND `error`
  const pOverflow = live.readStdinLimited(
    { stdinStream: mockStream, stdinIsTTY: false },
    { maxBytes: 16, label: "key", ttyMessage: "no tty" }
  );
  mockStream.emit("data", Buffer.alloc(32, 0x41));
  await assert.rejects(() => pOverflow, /exceeds maximum allowed 16 bytes/i);
  assertZeroListeners("maxBytes overflow");

  // (c) `error` settlement cleans up `data`, `end`, AND `error`
  const pErr = live.readStdinLimited(
    { stdinStream: mockStream, stdinIsTTY: false },
    { maxBytes: 64, label: "key", ttyMessage: "no tty" }
  );
  mockStream.emit("error", new Error("synthetic EIO"));
  await assert.rejects(() => pErr, /failed to read key from stdin/i);
  assertZeroListeners("error event");
});

test("60. --genesis-hash is strictly forbidden on mainnet-beta/sol-mainnet and validated/accepted on devnet/sol-rehearsal", async () => {
  const dir = makeTmpDir();
  const customGenesis = encodePubkey(Buffer.alloc(32, 0x7a));

  // 1. Forbidden on mainnet-beta (before any RPC call).
  const mainCluster = new MockDualCluster({ cluster: "mainnet-beta", immutable: true });
  await assert.rejects(
    () =>
      runWithMock(
        [
          "check-program",
          "--cluster", "mainnet-beta",
          "--program-id", PROGRAM_ID_B58,
          "--genesis-hash", customGenesis,
        ],
        mainCluster
      ),
    /--genesis-hash is forbidden on mainnet-beta/i
  );
  assert.equal(mainCluster.calls.length, 0);

  // 2. Forbidden with --swap on sol-mainnet profile (even without --cluster).
  const mainSwap = writeSwapJson(
    dir,
    "alice-main-gen.swap.json",
    makeSolSwapJson({ role: "alice", phase: "sol_locked", profile: "sol-mainnet", timelock: 1_750_003_600 })
  );
  await assert.rejects(
    () => runWithMock(["status", "--swap", mainSwap, "--genesis-hash", customGenesis], mainCluster),
    /--genesis-hash is forbidden on mainnet-beta/i
  );
  assert.equal(mainCluster.calls.length, 0);

  // 3. Invalid Base58 --genesis-hash rejected before any RPC call on devnet.
  const devCluster = new MockDualCluster({ cluster: "devnet" });
  devCluster.genesisHash[RPC_A] = customGenesis;
  devCluster.genesisHash[RPC_B] = customGenesis;
  await assert.rejects(
    () =>
      runWithMock(
        [
          "check-program",
          "--cluster", "devnet",
          "--program-id", PROGRAM_ID_B58,
          "--genesis-hash", "not-valid-base58-0OIl",
        ],
        devCluster
      ),
    /invalid --genesis-hash/i
  );
  assert.equal(devCluster.calls.length, 0);

  // 3b. [MEDIUM-3] Refusing MAINNET_GENESIS_HASH via --genesis-hash on devnet before any RPC call.
  await assert.rejects(
    () =>
      runWithMock(
        [
          "check-program",
          "--cluster", "devnet",
          "--program-id", PROGRAM_ID_B58,
          "--genesis-hash", MAINNET_GENESIS_HASH,
        ],
        devCluster
      ),
    /cannot be set to MAINNET_GENESIS_HASH/i
  );
  assert.equal(devCluster.calls.length, 0);

  // 4. Accepted on devnet when endpoints match --genesis-hash AND emits override warning [LOW-6].
  const expectedOverrideWarning = `WARNING: overriding expected devnet genesis hash with ${customGenesis} (devnet/local validator only)`;
  const { result: devOk } = await runWithMock(
    [
      "check-program",
      "--cluster", "devnet",
      "--program-id", PROGRAM_ID_B58,
      "--genesis-hash", customGenesis,
    ],
    devCluster
  );
  assert.equal(devOk.cluster, "devnet");
  assert.equal(devOk.genesisHash, customGenesis);
  assert.ok(devOk.warnings.includes(expectedOverrideWarning), "check-program must include genesis override warning");

  const { result: balOk } = await runWithMock(
    [
      "balance",
      "--cluster", "devnet",
      "--address", SENDER_B58,
      "--genesis-hash", customGenesis,
    ],
    devCluster
  );
  assert.ok(balOk.warnings.includes(expectedOverrideWarning), "balance must include genesis override warning");

  // 5. Fails closed when endpoint returns a different genesis hash than --genesis-hash.
  const wrongGenesis = encodePubkey(Buffer.alloc(32, 0x8b));
  await assert.rejects(
    () =>
      runWithMock(
        [
          "check-program",
          "--cluster", "devnet",
          "--program-id", PROGRAM_ID_B58,
          "--genesis-hash", wrongGenesis,
        ],
        devCluster
      ),
    /genesis hash mismatch/i
  );

  // 6. Accepted with --swap on sol-devnet and sol-rehearsal.
  devCluster.setEscrowLock({
    status: LockStatus.Open,
    sender: SENDER_KP.publicKey32,
    receiver: RECEIVER_KP.publicKey32,
    mint: NATIVE_SOL_MINT,
    amount: 5_000_000n,
    lockAddr: TEST_LOCK_ADDR,
    timelock: 1_750_003_600n,
  });
  for (const profile of ["sol-devnet", "sol-rehearsal"]) {
    const swPath = writeSwapJson(
      dir,
      `alice-${profile}-gen.swap.json`,
      makeSolSwapJson({
        role: "alice",
        phase: "sol_locked",
        profile,
        timelock: 1_750_003_600,
      })
    );
    const { result: stRes } = await runWithMock(
      ["status", "--swap", swPath, "--genesis-hash", customGenesis],
      devCluster
    );
    assert.equal(stRes.cluster, "devnet");
    assert.equal(stRes.status, "Open");
    assert.ok(
      stRes.warnings.includes(expectedOverrideWarning),
      `status (${profile}) must include genesis override warning`
    );
    await assert.rejects(
      () => runWithMock(["status", "--swap", swPath, "--genesis-hash", MAINNET_GENESIS_HASH], devCluster),
      /cannot be set to MAINNET_GENESIS_HASH/i
    );
    await assert.rejects(
      () => runWithMock(["status", "--swap", swPath, "--genesis-hash", wrongGenesis], devCluster),
      /genesis hash mismatch/i
    );
  }
});

test("61. HIGH-1 & MEDIUM-1: dynamic dual-RPC cluster rent on SIMD-0437 Step 3 (0B=329,600, 165B=754,475, 228B=916,700) and rent-increase refusal before revealing secret", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const recvKey = writeKeyFile(dir, "recv.json", RECEIVER_KP);
  const secretFile = writeSecretFile(dir, "secret.hex", TEST_SECRET);
  const SIMD_0437_STEP3 = { 0: 329_600, 165: 754_475, 228: 916_700 };
  const timelock = 1_750_003_600n;

  // 1. Native SOL lock & claim on SIMD-0437 with 500,000 lamports to a 0-balance receiver
  //    (500,000 >= 329,600 succeeds; 329,599 < 329,600 refused!).
  const cNative = new MockDualCluster({
    cluster: "devnet",
    blockTime: 1_750_000_000,
    rentProfile: SIMD_0437_STEP3,
  });
  cNative.setBalance(RECEIVER_B58, 0n);
  cNative.setBalance(SENDER_B58, 2_000_000n); // 500k + 916,700 + ~5,508 = 1,422,208 -> rem ~577,792 >= 329,600!

  await assert.rejects(
    () =>
      runWithMock(
        [
          "lock",
          "--key", senderKey,
          "--program-id", PROGRAM_ID_B58,
          "--receiver", RECEIVER_B58,
          "--asset", "sol",
          "--amount-units", "329599",
          "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
          "--timelock", timelock.toString(),
        ],
        cNative
      ),
    /Native SOL amount < 329600 lamports/i
  );

  const { result: natLock } = await runWithMock(
    [
      "lock",
      "--key", senderKey,
      "--program-id", PROGRAM_ID_B58,
      "--receiver", RECEIVER_B58,
      "--asset", "sol",
      "--amount-units", "500000",
      "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
      "--timelock", timelock.toString(),
      "--send",
    ],
    cNative
  );
  assert.equal(natLock.confirmed, true);

  // Low-SOL fee-payer (500,000 lamports = 0.0005 SOL) succeeds for claim, refund, and close!
  const { lockIdHex: natLockId } = cNative.setEscrowLock(
    {
      status: LockStatus.Open,
      sender: SENDER_KP.publicKey32,
      receiver: RECEIVER_KP.publicKey32,
      mint: NATIVE_SOL_MINT,
      amount: 500_000n,
      lockAddr: TEST_LOCK_ADDR,
      timelock,
      rentLamports: 916_700n,
    },
    { lamports: 500_000 + 916_700 }
  );
  cNative.setBalance(RECEIVER_B58, 500_000n);
  const { result: lowSolClaim } = await runWithMock(
    [
      "claim",
      "--key", recvKey,
      "--program-id", PROGRAM_ID_B58,
      "--lock-id", natLockId,
      "--secret-file", secretFile,
      "--send",
    ],
    cNative
  );
  assert.equal(lowSolClaim.confirmed, true);

  // Low-SOL fee-payer (500,000 lamports) refund past timelock succeeds!
  const cLowRefund = new MockDualCluster({
    cluster: "devnet",
    blockTime: Number(timelock) + 10,
    rentProfile: SIMD_0437_STEP3,
  });
  cLowRefund.setBalance(SENDER_B58, 500_000n);
  const { lockIdHex: lowRefId } = cLowRefund.setEscrowLock(
    {
      status: LockStatus.Open,
      sender: SENDER_KP.publicKey32,
      receiver: RECEIVER_KP.publicKey32,
      mint: NATIVE_SOL_MINT,
      amount: 500_000n,
      lockAddr: TEST_LOCK_ADDR,
      timelock,
      rentLamports: 916_700n,
    },
    { lamports: 500_000 + 916_700 }
  );
  const { result: lowSolRefund } = await runWithMock(
    ["refund", "--key", senderKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lowRefId, "--send"],
    cLowRefund
  );
  assert.equal(lowSolRefund.confirmed, true);

  // Low-SOL fee-payer (500,000 lamports) close on Claimed lock succeeds!
  const cLowClose = new MockDualCluster({
    cluster: "devnet",
    blockTime: 1_750_000_000,
    rentProfile: SIMD_0437_STEP3,
  });
  cLowClose.setBalance(SENDER_B58, 500_000n);
  const { lockIdHex: lowCloseId } = cLowClose.setEscrowLock(
    {
      status: LockStatus.Claimed,
      sender: SENDER_KP.publicKey32,
      receiver: RECEIVER_KP.publicKey32,
      mint: NATIVE_SOL_MINT,
      amount: 500_000n,
      lockAddr: TEST_LOCK_ADDR,
      timelock,
      rentLamports: 916_700n,
      revealedSecret: TEST_SECRET,
    },
    { lamports: 916_700 }
  );
  const { result: lowSolClose } = await runWithMock(
    ["close", "--key", senderKey, "--program-id", PROGRAM_ID_B58, "--lock-id", lowCloseId, "--send"],
    cLowClose
  );
  assert.equal(lowSolClose.confirmed, true);

  // 2. SPL USDC lock with 0.003 SOL (3,000,000 lamports) wallet succeeds under SIMD-0437!
  //    (escrowRent 916,700 + ataRent 754,475 + fee ~5,508 = ~1,676,683 -> post-tx ~1,323,317 >= 329,600)
  const cSpl = new MockDualCluster({
    cluster: "devnet",
    blockTime: 1_750_000_000,
    rentProfile: SIMD_0437_STEP3,
  });
  const senderUsdcAta = encodePubkey(
    findAssociatedTokenAddressSync(SENDER_KP.publicKey32, DEVNET_USDC_MINT).pubkey
  );
  cSpl.setSplTokenAccount(senderUsdcAta, {
    mint: DEVNET_USDC_MINT,
    owner: SENDER_KP.publicKey32,
    amount: 20_000_000n,
  });
  cSpl.setBalance(SENDER_B58, 3_000_000n); // 0.003 SOL (would have failed under legacy 4,517,040!)
  const { result: splLock } = await runWithMock(
    [
      "lock",
      "--key", senderKey,
      "--program-id", PROGRAM_ID_B58,
      "--receiver", RECEIVER_B58,
      "--asset", "usdc",
      "--amount-units", "5000000",
      "--lock-addr", TEST_LOCK_ADDR.toString("hex"),
      "--timelock", timelock.toString(),
      "--send",
    ],
    cSpl
  );
  assert.equal(splLock.confirmed, true);

  // 3. SPL USDC claim auto-ATA with 1,200,000 lamports (0.0012 SOL) wallet succeeds under SIMD-0437!
  //    (ataRent 754,475 + fee ~6,750 = ~761,225 -> post-tx ~438,775 >= 329,600)
  const splLockInfo = cSpl.setEscrowLock(
    {
      status: LockStatus.Open,
      sender: SENDER_KP.publicKey32,
      receiver: RECEIVER_KP.publicKey32,
      mint: DEVNET_USDC_MINT,
      amount: 5_000_000n,
      lockAddr: TEST_LOCK_ADDR,
      timelock,
      rentLamports: 916_700n,
    },
    { lamports: 916_700 }
  );
  cSpl.setSplTokenAccount(splLockInfo.vaultPdaB58, {
    mint: DEVNET_USDC_MINT,
    owner: splLockInfo.escrowPda,
    amount: 5_000_000n,
  });
  cSpl.setBalance(RECEIVER_B58, 1_200_000n); // 0.0012 SOL (would have failed under legacy 2,039,280!)
  const { result: splClaimAutoAta } = await runWithMock(
    [
      "claim",
      "--key", recvKey,
      "--program-id", PROGRAM_ID_B58,
      "--lock-id", splLockInfo.lockIdHex,
      "--secret-file", secretFile,
      "--send",
    ],
    cSpl
  );
  assert.equal(splClaimAutoAta.confirmed, true);
  assert.equal(splClaimAutoAta.autoCreateAta, true);

  // 4. Rent-increase refusal BEFORE revealing secret:
  //    lock.rentLamports = 916,700, live.escrowRent = 2,477,760, escrow_pda.lamports = amount + 916,700
  //    MUST refuse claim BEFORE sending/simulating (both unanimous AND split epoch-boundary RPCs)!
  for (const mode of ["unanimous-increase", "dual-rpc-epoch-boundary"]) {
    const cInc = new MockDualCluster({
      cluster: "devnet",
      blockTime: 1_750_000_000,
      rentProfile: mode === "unanimous-increase" ? null : SIMD_0437_STEP3,
    });
    if (mode === "dual-rpc-epoch-boundary") {
      // RPC_A reports 916,700 (SIMD-0437), RPC_B reports 2,477,760 (higher rent) -> conservative max = 2,477,760!
      cInc.setRentProfile({ 0: 890_880, 165: 2_039_280, 228: 2_477_760 }, RPC_B);
    }
    const { lockIdHex: incId } = cInc.setEscrowLock(
      {
        status: LockStatus.Open,
        sender: SENDER_KP.publicKey32,
        receiver: RECEIVER_KP.publicKey32,
        mint: NATIVE_SOL_MINT,
        amount: 5_000_000n,
        lockAddr: TEST_LOCK_ADDR,
        timelock,
        rentLamports: 916_700n,
      },
      { lamports: 5_000_000 + 916_700 }
    );
    await assert.rejects(
      () =>
        runWithMock(
          [
            "claim",
            "--key", recvKey,
            "--program-id", PROGRAM_ID_B58,
            "--lock-id", incId,
            "--secret-file", secretFile,
            "--send",
          ],
          cInc
        ),
      /escrow_pda lamports.*liveEscrowRent=2477760.*refusing before revealing secret/i
    );
    assert.equal(cInc.methodCount("simulateTransaction"), 0, `${mode}: must not simulate`);
    assert.equal(cInc.methodCount("sendTransaction"), 0, `${mode}: must not reveal secret`);
  }
});

test("62. LOW-2: live.js scrubs unexpected keyed URL arguments and schemeless API keys in parseArgs, runCli, and CLI stderr", async () => {
  // (a) Dropped --rpc before a keyed https:// or wss:// URL in parseArgs & runCli
  const keyedHttp = "https://user:pass@rpc.example.com/v2/SUPERSECRET?api-key=LEAK123";
  const keyedWss = "wss://user:pass@ws.example.com/v2/WSS_SECRET";
  const schemeless = "rpc.helius.xyz/?api-key=LEAK456";

  for (const badArg of [keyedHttp, keyedWss, schemeless]) {
    assert.throws(
      () => live.parseArgs(["status", badArg]),
      (err) => {
        assert.match(err.message, /unexpected argument/i);
        for (const leak of ["SUPERSECRET", "LEAK123", "WSS_SECRET", "LEAK456", "user:pass", "api-key"]) {
          assert.equal(err.message.includes(leak), false, `parseArgs leaked "${leak}": ${err.message}`);
        }
        return true;
      }
    );
  }

  await assert.rejects(
    () =>
      live.runCli(["status", "--cluster", keyedHttp], {
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
        env: {},
      }),
    (err) => {
      assert.equal(err.message.includes("SUPERSECRET"), false);
      assert.equal(err.message.includes("LEAK123"), false);
      assert.equal(err.message.includes("user:pass"), false);
      return true;
    }
  );

  // (b) Real CLI subprocess stderr scrubbing when --rpc flag is dropped before a keyed URL
  for (const cliArgs of [
    ["status", keyedHttp],
    ["status", keyedWss],
    ["status", schemeless],
    ["status", `--${keyedHttp}`],
    [keyedHttp],
  ]) {
    const res = spawnSync(process.execPath, [LIVE_JS, ...cliArgs], { encoding: "utf8" });
    assert.notEqual(res.status, 0);
    for (const leak of ["SUPERSECRET", "LEAK123", "WSS_SECRET", "LEAK456", "user:pass", "api-key"]) {
      assert.equal(
        res.stderr.includes(leak),
        false,
        `live.js CLI stderr leaked "${leak}" for argv ${JSON.stringify(cliArgs)}: ${res.stderr}`
      );
    }
  }
});

test("63. [P0-1] lock enforces hard max refund window (refuses 30-day seller timelock) and rejects unsafe buyer-typed timelock violating (I1)", async () => {
  const dir = makeTmpDir();
  const senderKey = writeKeyFile(dir, "sender.json", SENDER_KP);
  const baseTime = 1_750_000_000;
  const cDev = new MockDualCluster({ cluster: "devnet", blockTime: baseTime });

  // 1. 30-day seller timelock in swap file (Claude 03:C-1 attack) -> refused before signing/sending
  const thirtyDaySwap = writeSwapJson(
    dir,
    "thirty-day.swap.json",
    makeSolSwapJson({
      role: "bob",
      phase: "noid_funded",
      profile: "sol-devnet",
      timelock: baseTime + 30 * 86_400,
    })
  );
  await assert.rejects(
    () => runWithMock(["lock", "--swap", thirtyDaySwap, "--key", senderKey], cDev),
    /exceeds maximum safe refund window 2100s for sol-devnet/i
  );

  // 2. Standalone CLI without --swap also refuses 30-day timelock
  await assert.rejects(
    () =>
      runWithMock(
        [
          "lock",
          "--cluster", "devnet",
          "--program-id", PROGRAM_ID_B58,
          "--asset", "sol",
          "--amount-units", "5000000",
          "--receiver", RECEIVER_B58,
          "--lock-addr", "0x" + TEST_LOCK_ADDR.toString("hex"),
          "--timelock", String(baseTime + 30 * 86_400),
          "--key", senderKey,
        ],
        cDev
      ),
    /exceeds maximum safe refund window/i
  );

  // 3. Buyer-typed timelock within profile max (1800s <= 2100s) BUT violating (I1) against deadline_height - last_verdict.noid_tip
  //    sol-devnet: deadline_height=300150, noid_tip=300050 -> available=100 blocks.
  //    For window=1800s: needed = ceil((1800 + 60 + 40)/20) + 34 = 95 + 34 = 129 > 100 -> Bob unsafe!
  const swObj = makeSolSwapJson({
    role: "bob",
    phase: "noid_funded",
    profile: "sol-devnet",
    timelock: null,
  });
  swObj.last_verdict = {
    action: "lock_sol",
    reason: null,
    blockers: [],
    noid_tip: 300_050,
    sol_time: baseTime,
    checked_at: baseTime,
  };
  const buyerTypedSwap = writeSwapJson(dir, "buyer-typed.swap.json", swObj);
  await assert.rejects(
    () =>
      runWithMock(
        ["lock", "--swap", buyerTypedSwap, "--key", senderKey, "--timelock", String(baseTime + 1_800)],
        cDev
      ),
    /\(I1\) Bob unsafe/i
  );

  // 4. Safe buyer-typed timelock (1200s: needed = ceil(1300/20)+34 = 99 <= 100) succeeds dry-run cleanly
  const { result: okRes } = await runWithMock(
    ["lock", "--swap", buyerTypedSwap, "--key", senderKey, "--timelock", String(baseTime + 1_200)],
    cDev
  );
  assert.equal(okRes.dryRun, true);
  assert.equal(okRes.timelock, String(baseTime + 1_200));

  // 5. Direct CLI `lock --swap FILE` refuses explicit non-lock_sol verdict, non-empty blockers, and noid_tip > lock_by_height
  const waitVerdictObj = makeSolSwapJson({
    role: "bob",
    phase: "noid_funded",
    profile: "sol-devnet",
    timelock: baseTime + 1_200,
  });
  waitVerdictObj.last_verdict = {
    action: "wait",
    reason: "(I1) Bob unsafe",
    blockers: ["(I1) Bob unsafe"],
    noid_tip: 300_030,
    checked_at: baseTime,
  };
  const waitVerdictPath = writeSwapJson(dir, "wait-verdict.swap.json", waitVerdictObj);
  await assert.rejects(
    () => runWithMock(["lock", "--swap", waitVerdictPath, "--key", senderKey], cDev),
    /last_verdict\.action is "wait"/i
  );

  const blockersObj = makeSolSwapJson({
    role: "bob",
    phase: "noid_funded",
    profile: "sol-devnet",
    timelock: baseTime + 1_200,
  });
  blockersObj.last_verdict = {
    action: "lock_sol",
    reason: null,
    blockers: ["dual-node skew exceeded"],
    noid_tip: 300_030,
    checked_at: baseTime,
  };
  const blockersPath = writeSwapJson(dir, "blockers-verdict.swap.json", blockersObj);
  await assert.rejects(
    () => runWithMock(["lock", "--swap", blockersPath, "--key", senderKey], cDev),
    /last_verdict has blockers/i
  );

  const pastLockByObj = makeSolSwapJson({
    role: "bob",
    phase: "noid_funded",
    profile: "sol-devnet",
    timelock: baseTime + 1_200,
  });
  pastLockByObj.last_verdict = {
    action: "lock_sol",
    reason: null,
    blockers: [],
    noid_tip: 300_052, // lock_by_height is 300_051
    checked_at: baseTime,
  };
  const pastLockByPath = writeSwapJson(dir, "past-lockby.swap.json", pastLockByObj);
  await assert.rejects(
    () => runWithMock(["lock", "--swap", pastLockByPath, "--key", senderKey], cDev),
    /exceeds lock_by_height 300051/i
  );
});
