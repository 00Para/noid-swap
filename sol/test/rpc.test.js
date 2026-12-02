"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const { encodeBase58, encodePubkey } = require("../src/base58");
const { findProgramAddressSync, keypairFromSeed } = require("../src/ed25519");
const {
  BPF_LOADER_UPGRADEABLE_ID,
  BPF_LOADER_UPGRADEABLE_ID_B58,
  DEVNET_GENESIS_HASH,
  ESCROW_RENT_LAMPORTS,
  LockStatus,
  MAINNET_GENESIS_HASH,
  MAINNET_USDT_MINT,
  MAINNET_USDT_MINT_B58,
  SPL_TOKEN_2022_PROGRAM_ID_B58,
  SPL_TOKEN_PROGRAM_ID_B58,
  SYSTEM_PROGRAM_ID_B58,
  SplAccountState,
  computeLockId,
  deriveEscrowPda,
  deriveVaultPda,
  encodeLockAccount,
  encodeSplMint,
  encodeSplTokenAccount,
  encodeUpgradeableLoaderProgram,
  encodeUpgradeableLoaderProgramData,
  poseidon2bAddrRaw,
} = require("../src/codec");
const {
  buildDummySignedTransaction,
  buildSetComputeUnitLimitIx,
  signTransaction,
} = require("../src/tx");
const {
  CLUSTER_CONFIG,
  COMMITMENT_RANK,
  SolanaDualRpcClient,
  createSolanaRpcClient,
  decodeStrictBase64,
  redactEndpointUrl,
  scrubUrlText,
  validateCommitment,
} = require("../src/rpc");

const MOCK_ELF_BYTES = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);

const RPC_A = "https://rpc-a.mainnet.mock";
const RPC_B = "https://rpc-b.mainnet.mock";

/**
 * Helper to create a deterministic offline mock `fetchFn` dispatching per-endpoint RPC handlers.
 */
function makeMockFetch(handlersByEndpoint, callLog = []) {
  return async (url, init) => {
    const req = JSON.parse(init.body);
    callLog.push({ url, method: req.method, params: req.params });
    const handler = handlersByEndpoint[url];
    if (!handler) {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    const result = await handler(req.method, req.params, req.id);
    if (result && result.__rpcError) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ jsonrpc: "2.0", id: req.id, error: result.__rpcError }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ jsonrpc: "2.0", id: req.id, result }),
    };
  };
}

function accountInfoValue(ownerB58, dataBuf, { lamports = 2_477_760, executable = false } = {}) {
  return {
    context: { slot: 300_000_000 },
    value: {
      owner: ownerB58,
      executable,
      lamports,
      data: [dataBuf.toString("base64"), "base64"],
      rentEpoch: 0,
    },
  };
}

test("constructor enforces >=2 distinct endpoints by default and validates options", () => {
  const dummyFetch = async () => ({ ok: true, json: async () => ({}) });

  assert.throws(
    () => new SolanaDualRpcClient({ endpoints: [RPC_A], fetchFn: dummyFetch }),
    /at least 2/i
  );
  assert.throws(
    () => new SolanaDualRpcClient({ endpoints: [RPC_A, RPC_A], fetchFn: dummyFetch }),
    /distinct/i
  );
  assert.throws(
    () =>
      new SolanaDualRpcClient({
        endpoints: ["ws://rpc-a.mock", RPC_B],
        fetchFn: dummyFetch,
      }),
    /http:\/\/ or https:\/\//
  );
  assert.throws(
    () =>
      new SolanaDualRpcClient({
        endpoints: [RPC_A, RPC_B],
        cluster: "testnet-unknown",
        fetchFn: dummyFetch,
      }),
    /Unknown Solana cluster/
  );

  // Explicit allowSingleRpc permits rehearsal single endpoint
  const single = createSolanaRpcClient({
    endpoints: [RPC_A],
    cluster: "devnet",
    allowSingleRpc: true,
    fetchFn: dummyFetch,
  });
  assert.equal(single.endpoints.length, 1);
  assert.equal(single.expectedGenesisHash, DEVNET_GENESIS_HASH);

  // [MEDIUM-3] Harden expectedGenesisHash overrides
  const customGenesis = encodePubkey(Buffer.alloc(32, 0x5c));
  for (const mainnetName of ["mainnet-beta", "mainnet"]) {
    assert.throws(
      () =>
        new SolanaDualRpcClient({
          endpoints: [RPC_A, RPC_B],
          cluster: mainnetName,
          expectedGenesisHash: DEVNET_GENESIS_HASH,
          fetchFn: dummyFetch,
        }),
      /expectedGenesisHash override is forbidden on mainnet-beta/i
    );
  }
  for (const nonMainnet of ["devnet", "localnet", "testnet"]) {
    assert.throws(
      () =>
        new SolanaDualRpcClient({
          endpoints: [RPC_A, RPC_B],
          cluster: nonMainnet,
          expectedGenesisHash: MAINNET_GENESIS_HASH,
          fetchFn: dummyFetch,
        }),
      /cannot be set to MAINNET_GENESIS_HASH/i
    );
  }
  const devOverride = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "devnet",
    expectedGenesisHash: customGenesis,
    fetchFn: dummyFetch,
  });
  assert.equal(devOverride.cluster, "devnet");
  assert.equal(devOverride.expectedGenesisHash, customGenesis);
  assert.equal(devOverride.isMainnet, false);
});

test("verifyCluster fails closed on wrong genesis hash (ignoring URL substrings) and RPC disagreement", async () => {
  // Both endpoints have "mainnet" in URL but return DEVNET genesis hash -> MUST fail!
  const wrongGenesisClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: () => DEVNET_GENESIS_HASH,
      [RPC_B]: () => DEVNET_GENESIS_HASH,
    }),
  });
  await assert.rejects(() => wrongGenesisClient.verifyCluster(), /genesis hash mismatch/i);
  // Auto-gate also blocks downstream queries
  await assert.rejects(() => wrongGenesisClient.getConsensusClock(), /genesis hash mismatch/i);

  // Disagreeing RPCs (RPC_A mainnet, RPC_B devnet) -> MUST fail!
  const splitGenesisClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: () => MAINNET_GENESIS_HASH,
      [RPC_B]: () => DEVNET_GENESIS_HASH,
    }),
  });
  await assert.rejects(() => splitGenesisClient.verifyCluster(), /genesis hash mismatch/i);

  // Matching pinned genesis hash passes
  const okClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: () => MAINNET_GENESIS_HASH,
      [RPC_B]: () => MAINNET_GENESIS_HASH,
    }),
  });
  const res = await okClient.verifyCluster();
  assert.equal(res.verified, true);
  assert.equal(res.genesisHash, MAINNET_GENESIS_HASH);
});

test("verifyProgramImmutable rejects mutable Mainnet program, passes immutable Mainnet, warns on mutable Devnet", async () => {
  const programId = keypairFromSeed(Buffer.alloc(32, 0x31)).publicKey32;
  const programIdB58 = encodePubkey(programId);
  const pdAddr = findProgramAddressSync([programId], BPF_LOADER_UPGRADEABLE_ID).pubkey;
  const pdAddrB58 = encodePubkey(pdAddr);
  const authority = keypairFromSeed(Buffer.alloc(32, 0x33)).publicKey32;

  const progData = encodeUpgradeableLoaderProgram(pdAddr);
  const immutablePd = encodeUpgradeableLoaderProgramData({
    slot: 310_000_000n,
    upgradeAuthority: null,
    elfBytes: MOCK_ELF_BYTES,
  });
  const mutablePd = encodeUpgradeableLoaderProgramData({
    slot: 310_000_000n,
    upgradeAuthority: authority,
    elfBytes: MOCK_ELF_BYTES,
  });

  function makeProgramHandlers(genesis, pdBytes, progExecutable = true, progOwner = BPF_LOADER_UPGRADEABLE_ID_B58) {
    const h = (method, params) => {
      if (method === "getGenesisHash") return genesis;
      if (method === "getAccountInfo") {
        if (params[0] === programIdB58) {
          return accountInfoValue(progOwner, progData, { executable: progExecutable });
        }
        if (params[0] === pdAddrB58) {
          return accountInfoValue(BPF_LOADER_UPGRADEABLE_ID_B58, pdBytes, { executable: false });
        }
      }
      throw new Error(`unexpected ${method}`);
    };
    return { [RPC_A]: h, [RPC_B]: h };
  }

  // 1. Mutable Mainnet program -> FAILS CLOSED!
  const mainnetMutable = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch(makeProgramHandlers(MAINNET_GENESIS_HASH, mutablePd)),
  });
  await assert.rejects(
    () => mainnetMutable.verifyProgramImmutable(programId),
    /Refusing mutable program.*mainnet-beta/i
  );

  // 2. Immutable Mainnet program -> PASSES!
  const mainnetImmutable = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch(makeProgramHandlers(MAINNET_GENESIS_HASH, immutablePd)),
  });
  const immRes = await mainnetImmutable.verifyProgramImmutable(programId);
  assert.equal(immRes.immutable, true);
  assert.equal(immRes.upgradeAuthority, null);
  assert.equal(immRes.warning, null);
  assert.equal(immRes.slot, 310_000_000n);
  assert.equal(immRes.programDataAddressB58, pdAddrB58);
  assert.equal(immRes.programData, undefined);

  // includeProgramData: true returns verified raw ProgramData in one dual-RPC fetch
  const immWithPd = await mainnetImmutable.verifyProgramImmutable(programId, {
    includeProgramData: true,
  });
  assert.equal(immWithPd.immutable, true);
  assert.equal(immWithPd.programDataAddressB58, pdAddrB58);
  assert.equal(immWithPd.programData.owner, BPF_LOADER_UPGRADEABLE_ID_B58);
  assert.equal(immWithPd.programData.executable, false);
  assert.deepEqual(immWithPd.programData.data, immutablePd);

  // 3. Mutable Devnet program -> returns explicit warning without throwing
  const devnetMutable = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "devnet",
    fetchFn: makeMockFetch(makeProgramHandlers(DEVNET_GENESIS_HASH, mutablePd)),
  });
  const devRes = await devnetMutable.verifyProgramImmutable(programId, {
    includeProgramData: true,
  });
  assert.equal(devRes.immutable, false);
  assert.deepEqual(devRes.upgradeAuthority, authority);
  assert.match(devRes.warning, /WARNING: Program.*mutable/i);
  assert.deepEqual(devRes.programData.data, mutablePd);

  // 4. Non-executable program rejected
  const nonExec = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch(makeProgramHandlers(MAINNET_GENESIS_HASH, immutablePd, false)),
  });
  await assert.rejects(() => nonExec.verifyProgramImmutable(programId), /not executable/i);

  // 5. Wrong owner rejected
  const wrongOwner = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch(
      makeProgramHandlers(MAINNET_GENESIS_HASH, immutablePd, true, SPL_TOKEN_PROGRAM_ID_B58)
    ),
  });
  await assert.rejects(() => wrongOwner.verifyProgramImmutable(programId), /BPF Loader Upgradeable/i);

  // 6. Dual-RPC disagreement on ProgramData (RPC_A says immutable, RPC_B says mutable) -> REJECTED!
  const splitProgramData = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: (m, p) => {
        if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
        if (p[0] === programIdB58) {
          return accountInfoValue(BPF_LOADER_UPGRADEABLE_ID_B58, progData, { executable: true });
        }
        return accountInfoValue(BPF_LOADER_UPGRADEABLE_ID_B58, immutablePd);
      },
      [RPC_B]: (m, p) => {
        if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
        if (p[0] === programIdB58) {
          return accountInfoValue(BPF_LOADER_UPGRADEABLE_ID_B58, progData, { executable: true });
        }
        return accountInfoValue(BPF_LOADER_UPGRADEABLE_ID_B58, mutablePd);
      },
    }),
  });
  await assert.rejects(() => splitProgramData.verifyProgramImmutable(programId), /data disagreement/i);
});

test("getConsensusClock enforces slot skew, blockTime skew, and non-null blockTime", async () => {
  function makeClockClient(slotA, timeA, slotB, timeB) {
    return new SolanaDualRpcClient({
      endpoints: [RPC_A, RPC_B],
      cluster: "mainnet-beta",
      fetchFn: makeMockFetch({
        [RPC_A]: (m) => {
          if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
          if (m === "getSlot") return slotA;
          if (m === "getBlockTime") return timeA;
        },
        [RPC_B]: (m) => {
          if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
          if (m === "getSlot") return slotB;
          if (m === "getBlockTime") return timeB;
        },
      }),
    });
  }

  // Healthy within thresholds (slot skew 5 <= 50, time skew 4 <= 30)
  const ok = await makeClockClient(100_000, 1_800_000_000, 100_005, 1_800_000_004).getConsensusClock();
  assert.equal(ok.slot, 100_000);
  assert.equal(ok.maxSlot, 100_005);
  assert.equal(ok.slotSkew, 5);
  assert.equal(ok.unixTimestamp, 1_800_000_000);
  assert.equal(ok.maxUnixTimestamp, 1_800_000_004);
  assert.equal(ok.timeSkew, 4);

  // Slot skew 51 > 50 -> rejected
  await assert.rejects(
    () => makeClockClient(100_000, 1_800_000_000, 100_051, 1_800_000_005).getConsensusClock(),
    /slot skew 51/i
  );

  // blockTime skew 31 > 30 -> rejected
  await assert.rejects(
    () => makeClockClient(100_000, 1_800_000_000, 100_002, 1_800_000_031).getConsensusClock(),
    /blockTime skew 31s/i
  );

  // null blockTime -> rejected
  await assert.rejects(
    () => makeClockClient(100_000, 1_800_000_000, 100_002, null).getConsensusClock(),
    /blockTime unavailable/i
  );
});

test("getEscrowLock enforces dual-RPC agreement and cleanly extracts Claimed revealed_secret", async () => {
  const programId = keypairFromSeed(Buffer.alloc(32, 0x41)).publicKey32;
  const programIdB58 = encodePubkey(programId);
  const sender = keypairFromSeed(Buffer.alloc(32, 0x42)).publicKey32;
  const receiver = keypairFromSeed(Buffer.alloc(32, 0x43)).publicKey32;
  const secret = Buffer.alloc(32, 0x7a);
  const lockAddr = poseidon2bAddrRaw(secret);
  const lockId = computeLockId({
    sender,
    receiver,
    mint: MAINNET_USDT_MINT,
    amount: 100_000_000n,
    lockAddr,
    timelock: 1_900_000_000n,
  });
  const { pubkey: escrowPda, bump: escrowBump } = deriveEscrowPda(programId, lockId);
  const { bump: vaultBump } = deriveVaultPda(programId, lockId);
  const escrowPdaB58 = encodePubkey(escrowPda);

  const claimedBytes = encodeLockAccount({
    status: LockStatus.Claimed,
    escrowBump,
    vaultBump,
    lockId,
    sender,
    receiver,
    mint: MAINNET_USDT_MINT,
    lockAddr,
    amount: 100_000_000n,
    timelock: 1_900_000_000n,
    rentLamports: ESCROW_RENT_LAMPORTS,
    revealedSecret: secret,
  });

  // 1. Both agree account exists & Claimed -> extracts revealedSecret cleanly
  const claimedClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: (m, p) =>
        m === "getGenesisHash"
          ? MAINNET_GENESIS_HASH
          : (assert.equal(p[0], escrowPdaB58), accountInfoValue(programIdB58, claimedBytes)),
      [RPC_B]: (m, p) =>
        m === "getGenesisHash"
          ? MAINNET_GENESIS_HASH
          : (assert.equal(p[0], escrowPdaB58), accountInfoValue(programIdB58, claimedBytes)),
    }),
  });
  const lock = await claimedClient.getEscrowLock(programId, lockId);
  assert.ok(lock !== null);
  assert.equal(lock.status, LockStatus.Claimed);
  assert.equal(lock.statusName, "Claimed");
  assert.deepEqual(lock.revealedSecret, secret);
  assert.equal(lock.amount, 100_000_000n);
  assert.equal(lock.escrowPdaB58, escrowPdaB58);

  // 2. Both agree account does not exist -> returns null
  const missingClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: (m) => (m === "getGenesisHash" ? MAINNET_GENESIS_HASH : { value: null }),
      [RPC_B]: (m) => (m === "getGenesisHash" ? MAINNET_GENESIS_HASH : { value: null }),
    }),
  });
  assert.equal(await missingClient.getEscrowLock(programId, lockId), null);

  // 3. Existence disagreement (RPC_A exists, RPC_B null) -> REJECTED!
  const splitExist = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: (m) =>
        m === "getGenesisHash"
          ? MAINNET_GENESIS_HASH
          : accountInfoValue(programIdB58, claimedBytes),
      [RPC_B]: (m) => (m === "getGenesisHash" ? MAINNET_GENESIS_HASH : { value: null }),
    }),
  });
  await assert.rejects(() => splitExist.getEscrowLock(programId, lockId), /existence disagreement/i);

  // 4. Data byte disagreement between RPC_A & RPC_B -> REJECTED!
  const tamperedSecret = Buffer.from(claimedBytes);
  tamperedSecret[227] ^= 1;
  const splitData = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: (m) =>
        m === "getGenesisHash"
          ? MAINNET_GENESIS_HASH
          : accountInfoValue(programIdB58, claimedBytes),
      [RPC_B]: (m) =>
        m === "getGenesisHash"
          ? MAINNET_GENESIS_HASH
          : accountInfoValue(programIdB58, tamperedSecret),
    }),
  });
  await assert.rejects(() => splitData.getEscrowLock(programId, lockId), /data disagreement/i);

  // 5. Wrong owner program -> REJECTED!
  const wrongOwner = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: (m) =>
        m === "getGenesisHash"
          ? MAINNET_GENESIS_HASH
          : accountInfoValue(SPL_TOKEN_PROGRAM_ID_B58, claimedBytes),
      [RPC_B]: (m) =>
        m === "getGenesisHash"
          ? MAINNET_GENESIS_HASH
          : accountInfoValue(SPL_TOKEN_PROGRAM_ID_B58, claimedBytes),
    }),
  });
  await assert.rejects(() => wrongOwner.getEscrowLock(programId, lockId), /owner mismatch/i);
});

test("getSplAccountState surfaces Frozen state & rejects Token-2022; getSplMintState surfaces freezeAuthority", async () => {
  const taAddr = keypairFromSeed(Buffer.alloc(32, 0x51)).publicKey32;
  const owner = keypairFromSeed(Buffer.alloc(32, 0x52)).publicKey32;
  const freezeAuth = keypairFromSeed(Buffer.alloc(32, 0x53)).publicKey32;

  const frozenTaData = encodeSplTokenAccount({
    mint: MAINNET_USDT_MINT,
    owner,
    amount: 50_000_000n,
    state: SplAccountState.Frozen,
  });
  const mintData = encodeSplMint({
    mintAuthority: owner,
    supply: 1_000_000_000_000n,
    decimals: 6,
    isInitialized: true,
    freezeAuthority: freezeAuth,
  });

  const client = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: (m, p) => {
        if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
        if (p[0] === encodePubkey(taAddr)) {
          return accountInfoValue(SPL_TOKEN_PROGRAM_ID_B58, frozenTaData);
        }
        if (p[0] === MAINNET_USDT_MINT_B58) {
          return accountInfoValue(SPL_TOKEN_PROGRAM_ID_B58, mintData);
        }
      },
      [RPC_B]: (m, p) => {
        if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
        if (p[0] === encodePubkey(taAddr)) {
          return accountInfoValue(SPL_TOKEN_PROGRAM_ID_B58, frozenTaData);
        }
        if (p[0] === MAINNET_USDT_MINT_B58) {
          return accountInfoValue(SPL_TOKEN_PROGRAM_ID_B58, mintData);
        }
      },
    }),
  });

  const taState = await client.getSplAccountState(taAddr);
  assert.equal(taState.state, SplAccountState.Frozen);
  assert.equal(taState.stateName, "Frozen");
  assert.equal(taState.isFrozen, true);
  assert.equal(taState.amount, 50_000_000n);

  const mintState = await client.getSplMintState(MAINNET_USDT_MINT);
  assert.equal(mintState.hasFreezeAuthority, true);
  assert.deepEqual(mintState.freezeAuthority, freezeAuth);
  assert.equal(mintState.freezeAuthorityB58, encodePubkey(freezeAuth));
  assert.equal(mintState.decimals, 6);

  // Token-2022 owned account rejected explicitly
  const t22Client = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: (m) =>
        m === "getGenesisHash"
          ? MAINNET_GENESIS_HASH
          : accountInfoValue(SPL_TOKEN_2022_PROGRAM_ID_B58, frozenTaData),
      [RPC_B]: (m) =>
        m === "getGenesisHash"
          ? MAINNET_GENESIS_HASH
          : accountInfoValue(SPL_TOKEN_2022_PROGRAM_ID_B58, frozenTaData),
    }),
  });
  await assert.rejects(() => t22Client.getSplAccountState(taAddr), /Token-2022/i);
  await assert.rejects(() => t22Client.getSplMintState(MAINNET_USDT_MINT), /Token-2022/i);
});

test("getBalance, getLatestBlockhash, and getRecentPrioritizationFees (median + cap)", async () => {
  const wallet = keypairFromSeed(Buffer.alloc(32, 0x61)).publicKey32;
  const bhA = encodePubkey(crypto.createHash("sha256").update("bh-a").digest());
  const bhB = encodePubkey(crypto.createHash("sha256").update("bh-b").digest());

  const client = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    maxPriorityFeeMicroLamports: 100_000n,
    fetchFn: makeMockFetch({
      [RPC_A]: (m, p) => {
        if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
        if (m === "getBalance") return { value: 5_000_000_000 };
        if (m === "getBlockHeight") return 199_900;
        if (m === "getLatestBlockhash") return { value: { blockhash: bhA, lastValidBlockHeight: 200_000 } };
        if (m === "isBlockhashValid") return { value: p[0] === bhA || p[0] === bhB };
        if (m === "getRecentPrioritizationFees") {
          return [{ prioritizationFee: 5_000 }, { prioritizationFee: 20_000 }, { prioritizationFee: 1_000_000 }];
        }
      },
      [RPC_B]: (m, p) => {
        if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
        if (m === "getBalance") return { value: 5_000_000_000 };
        if (m === "getBlockHeight") return 199_902;
        if (m === "getLatestBlockhash") return { value: { blockhash: bhB, lastValidBlockHeight: 200_002 } };
        if (m === "isBlockhashValid") return { value: p[0] === bhA || p[0] === bhB };
        if (m === "getRecentPrioritizationFees") {
          return [{ prioritizationFee: 10_000 }, { prioritizationFee: 40_000 }];
        }
      },
    }),
  });

  const bal = await client.getBalance(wallet);
  assert.equal(bal.lamports, 5_000_000_000n);
  assert.equal(bal.agreed, true);

  const bh = await client.getLatestBlockhash();
  assert.equal(bh.blockhash, bhB); // HIGH-2: picks freshest mutually-valid blockhash
  assert.equal(bh.lastValidBlockHeight, 200_002);

  // MEDIUM-5: per-endpoint medians: RPC_A median=20_000n, RPC_B median=25_000n -> cross-RPC median=22_500n
  const fees = await client.getRecentPrioritizationFees([wallet]);
  assert.equal(fees.medianMicroLamports, 22_500n);
  assert.equal(fees.microLamports, 22_500n);
  assert.equal(fees.capped, false);
  assert.equal(fees.sampleCount, 5);

  // Cap enforcement when per-endpoint median exceeds cap (850k vs 700k -> 775k, capped at 100k)
  const highFeeClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    maxPriorityFeeMicroLamports: 100_000n,
    fetchFn: makeMockFetch({
      [RPC_A]: (m) =>
        m === "getGenesisHash"
          ? MAINNET_GENESIS_HASH
          : [{ prioritizationFee: 900_000 }, { prioritizationFee: 800_000 }],
      [RPC_B]: (m) =>
        m === "getGenesisHash"
          ? MAINNET_GENESIS_HASH
          : [{ prioritizationFee: 700_000 }],
    }),
  });
  const cappedFees = await highFeeClient.getRecentPrioritizationFees();
  assert.equal(cappedFees.medianMicroLamports, 775_000n);
  assert.equal(cappedFees.microLamports, 100_000n);
  assert.equal(cappedFees.capped, true);

  // Balance disagreement fails closed by default; allowSkew returns conservative min
  const skewBalClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: (m) => (m === "getGenesisHash" ? MAINNET_GENESIS_HASH : { value: 9_000_000 }),
      [RPC_B]: (m) => (m === "getGenesisHash" ? MAINNET_GENESIS_HASH : { value: 8_500_000 }),
    }),
  });
  await assert.rejects(() => skewBalClient.getBalance(wallet), /balance disagreement/i);
  const balWithSkew = await skewBalClient.getBalance(wallet, { allowSkew: true });
  assert.equal(balWithSkew.lamports, 8_500_000n);
  assert.equal(balWithSkew.maxLamports, 9_000_000n);
  assert.equal(balWithSkew.agreed, false);

  // Blockhash lastValidBlockHeight skew > maxSlotSkew rejected
  const skewBhClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: (m) => {
        if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
        if (m === "getBlockHeight") return 199_900;
        return { value: { blockhash: bhA, lastValidBlockHeight: 200_000 } };
      },
      [RPC_B]: (m) => {
        if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
        if (m === "getBlockHeight") return 199_900;
        return { value: { blockhash: bhB, lastValidBlockHeight: 200_100 } };
      },
    }),
  });
  await assert.rejects(() => skewBhClient.getLatestBlockhash(), /lastValidBlockHeight skew/i);

  // Empty recent prioritization fees falls back to defaultPriorityFeeMicroLamports
  const emptyFeeClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    defaultPriorityFeeMicroLamports: 2_500n,
    fetchFn: makeMockFetch({
      [RPC_A]: (m) => (m === "getGenesisHash" ? MAINNET_GENESIS_HASH : []),
      [RPC_B]: (m) => (m === "getGenesisHash" ? MAINNET_GENESIS_HASH : []),
    }),
  });
  const floorFees = await emptyFeeClient.getRecentPrioritizationFees();
  assert.equal(floorFees.microLamports, 2_500n);
  assert.equal(floorFees.sampleCount, 0);
});

test("simulateTransaction failure blocks sendTransaction broadcast; healthy simulation broadcasts and confirms", async () => {
  const feePayerKp = keypairFromSeed(Buffer.alloc(32, 0x91));
  const realSigned = signTransaction({
    feePayer: feePayerKp.publicKey32,
    recentBlockhash: crypto.createHash("sha256").update("rpc-send-bh").digest(),
    instructions: [buildSetComputeUnitLimitIx(700_000)],
    signers: [feePayerKp],
  });
  const sigB58 = realSigned.signature;
  const txB64 = realSigned.base64;

  // 1. Failing simulation MUST refuse broadcast (0 sendTransaction RPC calls!)
  const failLog = [];
  const failSimClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch(
      {
        [RPC_A]: (m) => {
          if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
          if (m === "simulateTransaction") {
            return {
              value: {
                err: { InstructionError: [0, { Custom: 0x6056 }] },
                unitsConsumed: 12_345,
                logs: ["Program log: InsufficientComputeUnits"],
              },
            };
          }
          if (m === "sendTransaction") return sigB58;
        },
        [RPC_B]: (m) => {
          if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
          if (m === "simulateTransaction") {
            return { value: { err: null, unitsConsumed: 450_000, logs: ["Program log: ok"] } };
          }
          if (m === "sendTransaction") return sigB58;
        },
      },
      failLog
    ),
  });

  const simRes = await failSimClient.simulateTransaction(txB64);
  assert.equal(simRes.ok, false);
  assert.deepEqual(simRes.err, { InstructionError: [0, { Custom: 0x6056 }] });
  assert.equal(simRes.logs[0], "Program log: InsufficientComputeUnits");

  await assert.rejects(
    () => failSimClient.sendTransaction(txB64),
    /Preflight simulation failed; refusing to broadcast/i
  );
  assert.equal(
    failLog.filter((c) => c.method === "sendTransaction").length,
    0,
    "sendTransaction RPC must NEVER be invoked when preflight simulation fails"
  );

  // 2. Passing simulation broadcasts & confirmSignature waits until BOTH RPCs finalize
  let pollA = 0;
  let pollB = 0;
  const okClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: (m) => {
        if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
        if (m === "simulateTransaction") {
          return { value: { err: null, unitsConsumed: 452_110, logs: ["Program log: Claimed"] } };
        }
        if (m === "sendTransaction") return sigB58;
        if (m === "getSignatureStatuses") {
          pollA++;
          return {
            value: [
              pollA === 1
                ? { slot: 300_000_001, confirmationStatus: "confirmed", confirmations: 10, err: null }
                : { slot: 300_000_002, confirmationStatus: "finalized", confirmations: null, err: null },
            ],
          };
        }
      },
      [RPC_B]: (m) => {
        if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
        if (m === "simulateTransaction") {
          return { value: { err: null, unitsConsumed: 452_110, logs: ["Program log: Claimed"] } };
        }
        if (m === "sendTransaction") return sigB58;
        if (m === "getSignatureStatuses") {
          pollB++;
          return {
            value: [
              pollB < 2
                ? null
                : { slot: 300_000_002, confirmationStatus: "finalized", confirmations: null, err: null },
            ],
          };
        }
      },
    }),
  });

  const sent = await okClient.sendTransaction(txB64);
  assert.equal(sent.signature, sigB58);
  assert.equal(sent.simulation.ok, true);
  assert.equal(sent.simulation.unitsConsumed, 452_110);
  assert.equal(sent.broadcastSuccessCount, 2);

  const confirmed = await okClient.confirmSignature(sigB58, {
    commitment: "finalized",
    timeoutMs: 2_000,
    pollMs: 5,
  });
  assert.equal(confirmed.confirmed, true);
  assert.equal(pollA, 2);
  assert.equal(pollB, 2);

  // 3. On-chain transaction error during confirmSignature throws immediately
  const errConfirmClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: (m) =>
        m === "getGenesisHash"
          ? MAINNET_GENESIS_HASH
          : { value: [{ slot: 300_000_001, confirmationStatus: "confirmed", err: { InstructionError: [0, "Custom"] } }] },
      [RPC_B]: (m) =>
        m === "getGenesisHash"
          ? MAINNET_GENESIS_HASH
          : { value: [null] },
    }),
  });
  await assert.rejects(
    () => errConfirmClient.confirmSignature(sigB58, { timeoutMs: 500, pollMs: 5 }),
    /failed on-chain/i
  );

  // 4. confirmSignature times out cleanly when transaction remains unconfirmed
  const timeoutClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: (m) => (m === "getGenesisHash" ? MAINNET_GENESIS_HASH : { value: [null] }),
      [RPC_B]: (m) => (m === "getGenesisHash" ? MAINNET_GENESIS_HASH : { value: [null] }),
    }),
  });
  await assert.rejects(
    () => timeoutClient.confirmSignature(sigB58, { timeoutMs: 25, pollMs: 5 }),
    /Timeout after 25ms/i
  );
});

test("HIGH-1 & HIGH-3: simulateTransaction flags, sendTransaction expectedSignature verification & lying RPC resilience", async () => {
  const feePayerKp = keypairFromSeed(Buffer.alloc(32, 0x92));
  const blockhash = crypto.createHash("sha256").update("high1-high3-bh").digest();
  const realSigned = signTransaction({
    feePayer: feePayerKp.publicKey32,
    recentBlockhash: blockhash,
    instructions: [buildSetComputeUnitLimitIx(700_000)],
    signers: [feePayerKp],
  });
  const dummySigned = buildDummySignedTransaction({
    feePayer: feePayerKp.publicKey32,
    recentBlockhash: blockhash,
    instructions: [buildSetComputeUnitLimitIx(700_000)],
  });
  const fakeSigB58 = encodeBase58(crypto.createHash("sha512").update("forged-sig").digest());

  // 1. simulateTransaction supports { sigVerify: false, replaceRecentBlockhash: true } and rejects combining true+true
  const simCalls = [];
  const simClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch(
      {
        [RPC_A]: (m) =>
          m === "getGenesisHash"
            ? MAINNET_GENESIS_HASH
            : { value: { err: null, unitsConsumed: 50_000, logs: [] } },
        [RPC_B]: (m) =>
          m === "getGenesisHash"
            ? MAINNET_GENESIS_HASH
            : { value: { err: null, unitsConsumed: 50_000, logs: [] } },
      },
      simCalls
    ),
  });
  const dummySim = await simClient.simulateTransaction(dummySigned.base64, {
    sigVerify: false,
    replaceRecentBlockhash: true,
  });
  assert.equal(dummySim.ok, true);
  const simReqOpts = simCalls.find((c) => c.method === "simulateTransaction").params[1];
  assert.equal(simReqOpts.sigVerify, false);
  assert.equal(simReqOpts.replaceRecentBlockhash, true);

  await assert.rejects(
    () =>
      simClient.simulateTransaction(realSigned.base64, {
        sigVerify: true,
        replaceRecentBlockhash: true,
      }),
    /cannot combine sigVerify: true with replaceRecentBlockhash: true/i
  );

  // 2. sendTransaction refuses dummy/invalid Ed25519 signatures BEFORE calling any RPC
  await assert.rejects(
    () => simClient.sendTransaction(dummySigned.base64, { skipSimulation: true }),
    /invalid Ed25519 signature/i
  );

  // 3. HIGH-3 (a): Endpoint #1 succeeds + Endpoint #2 returns a forged signature -> succeeds with expectedSignature and records error!
  const oneLyingClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: (m) => (m === "getGenesisHash" ? MAINNET_GENESIS_HASH : realSigned.signature),
      [RPC_B]: (m) => (m === "getGenesisHash" ? MAINNET_GENESIS_HASH : fakeSigB58),
    }),
  });
  const partialRes = await oneLyingClient.sendTransaction(realSigned.base64, {
    skipSimulation: true,
  });
  assert.equal(partialRes.signature, realSigned.signature);
  assert.equal(partialRes.broadcastSuccessCount, 1);
  assert.equal(partialRes.errors.length, 1);
  assert.match(partialRes.errors[0], /Signature mismatch/i);

  // 4. HIGH-3 (a2): Endpoint #1 succeeds + Endpoint #2 returns garbage (non-Base58 / non-string) -> succeeds with expectedSignature!
  const oneGarbageClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: (m) => (m === "getGenesisHash" ? MAINNET_GENESIS_HASH : realSigned.signature),
      [RPC_B]: (m) => (m === "getGenesisHash" ? MAINNET_GENESIS_HASH : "not-valid-base58-0OIl!!!"),
    }),
  });
  const garbageRes = await oneGarbageClient.sendTransaction(realSigned.base64, {
    skipSimulation: true,
  });
  assert.equal(garbageRes.signature, realSigned.signature);
  assert.equal(garbageRes.broadcastSuccessCount, 1);
  assert.equal(garbageRes.errors.length, 1);

  // 5. HIGH-3 (b): ALL endpoints return a wrong/forged signature -> fails closed!
  const allLyingClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: (m) => (m === "getGenesisHash" ? MAINNET_GENESIS_HASH : fakeSigB58),
      [RPC_B]: (m) => (m === "getGenesisHash" ? MAINNET_GENESIS_HASH : fakeSigB58),
    }),
  });
  await assert.rejects(
    () => allLyingClient.sendTransaction(realSigned.base64, { skipSimulation: true }),
    /sendTransaction failed on all endpoints.*Signature mismatch/i
  );
});

test("HIGH-2: getLatestBlockhash rejects malicious RPC forged blockhash at honestHeight - 1 and stale block heights", async () => {
  const bhHonest = encodePubkey(crypto.createHash("sha256").update("honest-bh").digest());
  const bhForged = encodePubkey(crypto.createHash("sha256").update("forged-bh").digest());
  const bhSlightlyOlderHonest = encodePubkey(
    crypto.createHash("sha256").update("older-honest-bh").digest()
  );

  // Scenario A: Malicious RPC_A returns forged blockhash at honestHeight - 1 and lies isBlockhashValid(honest) = false
  // Honest RPC_B returns honest blockhash at honestHeight and rejects isBlockhashValid(forged) = false -> FAILS CLOSED!
  const forgedDeniedClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: (m) => {
        if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
        if (m === "getBlockHeight") return 200_000;
        if (m === "getLatestBlockhash") return { value: { blockhash: bhForged, lastValidBlockHeight: 200_149 } };
        if (m === "isBlockhashValid") return { value: false };
      },
      [RPC_B]: (m, p) => {
        if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
        if (m === "getBlockHeight") return 200_000;
        if (m === "getLatestBlockhash") return { value: { blockhash: bhHonest, lastValidBlockHeight: 200_150 } };
        if (m === "isBlockhashValid") return { value: p[0] === bhHonest };
      },
    }),
  });
  await assert.rejects(
    () => forgedDeniedClient.getLatestBlockhash(),
    /No mutually valid fresh blockhash/i
  );

  // Scenario B: Malicious RPC_A returns forged at honestHeight - 1, confirms isBlockhashValid(honest) = true -> honest wins (freshest)!
  const honestWinsClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: (m, p) => {
        if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
        if (m === "getBlockHeight") return 200_000;
        if (m === "getLatestBlockhash") return { value: { blockhash: bhForged, lastValidBlockHeight: 200_149 } };
        if (m === "isBlockhashValid") return { value: p[0] === bhHonest };
      },
      [RPC_B]: (m, p) => {
        if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
        if (m === "getBlockHeight") return 200_000;
        if (m === "getLatestBlockhash") return { value: { blockhash: bhHonest, lastValidBlockHeight: 200_150 } };
        if (m === "isBlockhashValid") return { value: p[0] === bhHonest };
      },
    }),
  });
  const picked = await honestWinsClient.getLatestBlockhash();
  assert.equal(picked.blockhash, bhHonest);
  assert.equal(picked.lastValidBlockHeight, 200_150);

  // Scenario C: Freshest isn't known by lagging RPC_A yet -> falls back cleanly to mutually-valid older honest blockhash
  const fallbackClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: (m, p) => {
        if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
        if (m === "getBlockHeight") return 200_000;
        if (m === "getLatestBlockhash") {
          return { value: { blockhash: bhSlightlyOlderHonest, lastValidBlockHeight: 200_148 } };
        }
        if (m === "isBlockhashValid") return { value: p[0] === bhSlightlyOlderHonest };
      },
      [RPC_B]: (m, p) => {
        if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
        if (m === "getBlockHeight") return 200_002;
        if (m === "getLatestBlockhash") return { value: { blockhash: bhHonest, lastValidBlockHeight: 200_150 } };
        if (m === "isBlockhashValid") {
          return { value: p[0] === bhHonest || p[0] === bhSlightlyOlderHonest };
        }
      },
    }),
  });
  const fb = await fallbackClient.getLatestBlockhash();
  assert.equal(fb.blockhash, bhSlightlyOlderHonest);

  // Scenario D: lastValidBlockHeight <= currentBlockHeight -> FAILS CLOSED!
  const staleHeightClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: (m) => {
        if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
        if (m === "getBlockHeight") return 200_200;
        if (m === "getLatestBlockhash") return { value: { blockhash: bhHonest, lastValidBlockHeight: 200_200 } };
      },
      [RPC_B]: (m) => {
        if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
        if (m === "getBlockHeight") return 200_200;
        if (m === "getLatestBlockhash") return { value: { blockhash: bhHonest, lastValidBlockHeight: 200_200 } };
      },
    }),
  });
  await assert.rejects(
    () => staleHeightClient.getLatestBlockhash(),
    /No mutually valid fresh blockhash/i
  );
});

test("MEDIUM-1: prototype-property lookup bypasses rejected in validateCommitment, CLUSTER_CONFIG, COMMITMENT_RANK", () => {
  assert.equal(Object.getPrototypeOf(COMMITMENT_RANK), null);
  assert.equal(Object.getPrototypeOf(CLUSTER_CONFIG), null);
  for (const protoKey of ["toString", "valueOf", "constructor", "__proto__", "hasOwnProperty"]) {
    assert.throws(() => validateCommitment(protoKey), /Invalid Solana commitment/i);
    assert.throws(
      () =>
        new SolanaDualRpcClient({
          endpoints: [RPC_A, RPC_B],
          cluster: protoKey,
          fetchFn: async () => ({ ok: true, json: async () => ({}) }),
        }),
      /Unknown Solana cluster/i
    );
  }
});

test("MEDIUM-2: confirmSignature enforces strict err===null, valid slot, own-property confirmationStatus, and transient RPC recovery", async () => {
  const sigB58 = encodeBase58(crypto.createHash("sha512").update("m2-sig").digest());

  // 1. Reject status.err === undefined
  const undefErrClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: (m) =>
        m === "getGenesisHash"
          ? MAINNET_GENESIS_HASH
          : { value: [{ slot: 100, confirmationStatus: "finalized" }] },
      [RPC_B]: (m) =>
        m === "getGenesisHash"
          ? MAINNET_GENESIS_HASH
          : { value: [{ slot: 100, confirmationStatus: "finalized", err: null }] },
    }),
  });
  await assert.rejects(
    () => undefErrClient.confirmSignature(sigB58, { timeoutMs: 200, pollMs: 5 }),
    /missing err field/i
  );

  // 2. Reject missing or non-positive slot
  const badSlotClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: (m) =>
        m === "getGenesisHash"
          ? MAINNET_GENESIS_HASH
          : { value: [{ slot: 0, confirmationStatus: "finalized", err: null }] },
      [RPC_B]: (m) =>
        m === "getGenesisHash"
          ? MAINNET_GENESIS_HASH
          : { value: [{ slot: 100, confirmationStatus: "finalized", err: null }] },
    }),
  });
  await assert.rejects(
    () => badSlotClient.confirmSignature(sigB58, { timeoutMs: 200, pollMs: 5 }),
    /invalid slot/i
  );

  // 3. Reject missing confirmationStatus even when confirmations === null, and reject prototype key "toString"
  for (const badStatus of [
    { slot: 100, confirmations: null, err: null },
    { slot: 100, confirmationStatus: "toString", err: null },
  ]) {
    const c = new SolanaDualRpcClient({
      endpoints: [RPC_A, RPC_B],
      cluster: "mainnet-beta",
      fetchFn: makeMockFetch({
        [RPC_A]: (m) => (m === "getGenesisHash" ? MAINNET_GENESIS_HASH : { value: [badStatus] }),
        [RPC_B]: (m) => (m === "getGenesisHash" ? MAINNET_GENESIS_HASH : { value: [badStatus] }),
      }),
    });
    await assert.rejects(
      () => c.confirmSignature(sigB58, { timeoutMs: 200, pollMs: 5 }),
      /invalid confirmationStatus/i
    );
  }

  // 4. Tolerates transient HTTP 503 error on poll #1 and succeeds on poll #2
  let pollAttempt = 0;
  const transientClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: async (url, init) => {
      const req = JSON.parse(init.body);
      if (req.method === "getGenesisHash") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ jsonrpc: "2.0", id: req.id, result: MAINNET_GENESIS_HASH }),
        };
      }
      if (url === RPC_A) pollAttempt++;
      if (pollAttempt === 1) {
        return { ok: false, status: 503, json: async () => ({}) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            value: [{ slot: 300_000_010, confirmationStatus: "finalized", confirmations: null, err: null }],
          },
        }),
      };
    },
  });
  const recovered = await transientClient.confirmSignature(sigB58, {
    commitment: "finalized",
    timeoutMs: 1_000,
    pollMs: 5,
  });
  assert.equal(recovered.confirmed, true);
  assert.equal(pollAttempt, 2);
});

test("MEDIUM-3: strict dual-RPC distinctness & API-key URL redaction everywhere", async () => {
  const dummyFetch = async () => ({ ok: true, json: async () => ({}) });

  // Non-localhost aliases MUST all be rejected
  for (const pair of [
    ["https://api.mainnet-beta.solana.com", "https://api.mainnet-beta.solana.com/"],
    ["https://api.mainnet-beta.solana.com?a=1", "https://api.mainnet-beta.solana.com?a=2"],
    ["https://rpc.helius.xyz/v2/key1", "https://rpc.helius.xyz/v2/key2"],
    ["https://API.MAINNET-BETA.SOLANA.COM", "https://api.mainnet-beta.solana.com:443"],
    ["http://127.0.0.1:8899/rpc1", "http://127.0.0.1:8899/rpc1/"],
  ]) {
    assert.throws(
      () => new SolanaDualRpcClient({ endpoints: pair, fetchFn: dummyFetch }),
      /distinct/i,
      `expected reject for aliased pair ${JSON.stringify(pair)}`
    );
  }

  // Distinct paths on localhost ARE permitted for local testing
  const localClient = new SolanaDualRpcClient({
    endpoints: ["http://127.0.0.1:8899/rpc1", "http://127.0.0.1:8899/rpc2"],
    fetchFn: dummyFetch,
  });
  assert.equal(localClient.endpoints.length, 2);

  // Redaction strips API keys in path, query, fragment, and userinfo
  const secretKeyA = "HELIUS_SUPER_SECRET_KEY_999";
  const secretKeyB = "ALCHEMY_SUPER_SECRET_KEY_888";
  const urlA = `https://user:pass@rpc-a.provider.mock/?api-key=${secretKeyA}#frag`;
  const urlB = `https://rpc-b.provider.mock/v2/${secretKeyB}`;
  assert.equal(redactEndpointUrl(urlA), "https://rpc-a.provider.mock");
  assert.equal(redactEndpointUrl(urlB), "https://rpc-b.provider.mock");

  // verifyCluster, getConsensusClock, and HTTP error messages NEVER leak API keys
  const okClient = new SolanaDualRpcClient({
    endpoints: [urlA, urlB],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [urlA]: (m) => {
        if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
        if (m === "getSlot") return 100;
        if (m === "getBlockTime") return 1_800_000_000;
      },
      [urlB]: (m) => {
        if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
        if (m === "getSlot") return 100;
        if (m === "getBlockTime") return 1_800_000_000;
      },
    }),
  });
  const vc = await okClient.verifyCluster();
  assert.deepEqual(vc.endpoints, ["https://rpc-a.provider.mock", "https://rpc-b.provider.mock"]);
  const clk = await okClient.getConsensusClock();
  const clkJson = JSON.stringify(clk);
  assert.equal(clkJson.includes(secretKeyA), false);
  assert.equal(clkJson.includes(secretKeyB), false);
  assert.equal(clkJson.includes("user:pass"), false);

  const errClient = new SolanaDualRpcClient({
    endpoints: [urlA, urlB],
    cluster: "mainnet-beta",
    fetchFn: async () => ({ ok: false, status: 401, json: async () => ({}) }),
  });
  await assert.rejects(
    () => errClient.verifyCluster(),
    (err) => {
      assert.equal(err.message.includes(secretKeyA), false);
      assert.equal(err.message.includes(secretKeyB), false);
      assert.equal(err.message.includes("user:pass"), false);
      assert.match(err.message, /https:\/\/rpc-[ab]\.provider\.mock/);
      return true;
    }
  );

  // scrubUrlText ignores non-URL argv tokens (e.g. "devnet") so hostnames are never corrupted
  const devnetUrl = "https://solana-devnet.api.onfinality.io/public?api-key=SUPERSECRET";
  const scrubbed = scrubUrlText(
    `RPC HTTP error from ${devnetUrl} (getAccountInfo): status 429`,
    ["--cluster", "devnet", "--rpc", devnetUrl]
  );
  assert.equal(
    scrubbed,
    "RPC HTTP error from https://solana-devnet.api.onfinality.io (getAccountInfo): status 429"
  );
  assert.equal(scrubbed.includes("SUPERSECRET"), false);
  assert.equal(scrubbed.includes("<invalid-endpoint-url>"), false);
});

test("MEDIUM-5: per-endpoint median + 150-sample cap prevents malicious RPC fee flooding hijack", async () => {
  const RPC_C = "https://rpc-c.mainnet.mock";
  const floodEntries = Array.from({ length: 5_000 }, () => ({ prioritizationFee: 10_000_000 }));
  const client = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B, RPC_C],
    cluster: "mainnet-beta",
    maxPriorityFeeMicroLamports: 1_000_000n,
    fetchFn: makeMockFetch({
      [RPC_A]: (m) => (m === "getGenesisHash" ? MAINNET_GENESIS_HASH : [{ prioritizationFee: 10_000 }]),
      [RPC_B]: (m) => (m === "getGenesisHash" ? MAINNET_GENESIS_HASH : [{ prioritizationFee: 12_000 }]),
      [RPC_C]: (m) => (m === "getGenesisHash" ? MAINNET_GENESIS_HASH : floodEntries),
    }),
  });
  const est = await client.getRecentPrioritizationFees();
  // Per-endpoint medians: [10_000n, 12_000n, 10_000_000n] -> median = 12_000n (unhijacked!)
  assert.equal(est.medianMicroLamports, 12_000n);
  assert.equal(est.microLamports, 12_000n);
  assert.equal(est.sampleCount, 1 + 1 + 150);
});

test("LOW-4: _rpcCall enforces strict JSON-RPC 2.0 envelope (non-array, jsonrpc===2.0, matching id)", async () => {
  for (const [label, body, regex] of [
    ["array payload", [{ jsonrpc: "2.0", id: 1, result: MAINNET_GENESIS_HASH }], /Invalid JSON-RPC response/i],
    ["wrong jsonrpc version", { jsonrpc: "1.0", id: 1, result: MAINNET_GENESIS_HASH }, /Invalid JSON-RPC version/i],
    ["mismatched id", { jsonrpc: "2.0", id: 999, result: MAINNET_GENESIS_HASH }, /id mismatch/i],
  ]) {
    const c = new SolanaDualRpcClient({
      endpoints: [RPC_A, RPC_B],
      cluster: "mainnet-beta",
      fetchFn: async () => ({ ok: true, status: 200, json: async () => body }),
    });
    await assert.rejects(() => c.verifyCluster(), regex, `failed case: ${label}`);
  }
});

test("LOW-5: verifyProgramImmutable (canonical PDA, non-executable ProgramData, ELF magic) & getEscrowLock (computeLockId, vaultBump)", async () => {
  const programId = keypairFromSeed(Buffer.alloc(32, 0x71)).publicKey32;
  const programIdB58 = encodePubkey(programId);
  const canonicalPd = findProgramAddressSync([programId], BPF_LOADER_UPGRADEABLE_ID).pubkey;
  const canonicalPdB58 = encodePubkey(canonicalPd);
  const wrongPd = keypairFromSeed(Buffer.alloc(32, 0x72)).publicKey32;
  const validProg = encodeUpgradeableLoaderProgram(canonicalPd);
  const validPd = encodeUpgradeableLoaderProgramData({
    slot: 100n,
    upgradeAuthority: null,
    elfBytes: MOCK_ELF_BYTES,
  });

  // 1. Non-canonical programDataAddress rejected
  const badPdAddrClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: (m) =>
        m === "getGenesisHash"
          ? MAINNET_GENESIS_HASH
          : accountInfoValue(BPF_LOADER_UPGRADEABLE_ID_B58, encodeUpgradeableLoaderProgram(wrongPd), {
              executable: true,
            }),
      [RPC_B]: (m) =>
        m === "getGenesisHash"
          ? MAINNET_GENESIS_HASH
          : accountInfoValue(BPF_LOADER_UPGRADEABLE_ID_B58, encodeUpgradeableLoaderProgram(wrongPd), {
              executable: true,
            }),
    }),
  });
  await assert.rejects(
    () => badPdAddrClient.verifyProgramImmutable(programId),
    /does not match canonical PDA/i
  );

  // 2. Executable ProgramData rejected
  const execPdHandler = (m, p) => {
    if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
    if (p[0] === programIdB58) return accountInfoValue(BPF_LOADER_UPGRADEABLE_ID_B58, validProg, { executable: true });
    if (p[0] === canonicalPdB58) return accountInfoValue(BPF_LOADER_UPGRADEABLE_ID_B58, validPd, { executable: true });
  };
  await assert.rejects(
    () =>
      new SolanaDualRpcClient({
        endpoints: [RPC_A, RPC_B],
        cluster: "mainnet-beta",
        fetchFn: makeMockFetch({ [RPC_A]: execPdHandler, [RPC_B]: execPdHandler }),
      }).verifyProgramImmutable(programId),
    /must not be executable/i
  );

  // 3. Missing / invalid ELF magic rejected
  for (const badPdBytes of [
    encodeUpgradeableLoaderProgramData({ slot: 100n, upgradeAuthority: null }), // len === 45 (no ELF)
    encodeUpgradeableLoaderProgramData({ slot: 100n, upgradeAuthority: null, elfBytes: Buffer.from("FAKE") }),
  ]) {
    const h = (m, p) => {
      if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
      if (p[0] === programIdB58) return accountInfoValue(BPF_LOADER_UPGRADEABLE_ID_B58, validProg, { executable: true });
      if (p[0] === canonicalPdB58) return accountInfoValue(BPF_LOADER_UPGRADEABLE_ID_B58, badPdBytes, { executable: false });
    };
    await assert.rejects(
      () =>
        new SolanaDualRpcClient({
          endpoints: [RPC_A, RPC_B],
          cluster: "mainnet-beta",
          fetchFn: makeMockFetch({ [RPC_A]: h, [RPC_B]: h }),
        }).verifyProgramImmutable(programId),
      /missing valid sBPF ELF header/i
    );
  }

  // 4. getEscrowLock rejects tampered lock fields (computeLockId mismatch) and wrong SPL vaultBump
  const sender = keypairFromSeed(Buffer.alloc(32, 0x73)).publicKey32;
  const receiver = keypairFromSeed(Buffer.alloc(32, 0x74)).publicKey32;
  const lockAddr = poseidon2bAddrRaw(Buffer.alloc(32, 0x75));
  const lockId = computeLockId({
    sender,
    receiver,
    mint: MAINNET_USDT_MINT,
    amount: 10_000_000n,
    lockAddr,
    timelock: 1_900_000_000n,
  });
  const { bump: escrowBump } = deriveEscrowPda(programId, lockId);
  const { bump: vaultBump } = deriveVaultPda(programId, lockId);

  const tamperedAmountLock = encodeLockAccount({
    status: LockStatus.Open,
    escrowBump,
    vaultBump,
    lockId,
    sender,
    receiver,
    mint: MAINNET_USDT_MINT,
    lockAddr,
    amount: 99_999_999n, // does NOT match lockId!
    timelock: 1_900_000_000n,
    rentLamports: ESCROW_RENT_LAMPORTS,
  });
  await assert.rejects(
    () =>
      new SolanaDualRpcClient({
        endpoints: [RPC_A, RPC_B],
        cluster: "mainnet-beta",
        fetchFn: makeMockFetch({
          [RPC_A]: (m) => (m === "getGenesisHash" ? MAINNET_GENESIS_HASH : accountInfoValue(programIdB58, tamperedAmountLock)),
          [RPC_B]: (m) => (m === "getGenesisHash" ? MAINNET_GENESIS_HASH : accountInfoValue(programIdB58, tamperedAmountLock)),
        }),
      }).getEscrowLock(programId, lockId),
    /does not match computeLockId/i
  );

  const wrongVaultBumpLock = encodeLockAccount({
    status: LockStatus.Open,
    escrowBump,
    vaultBump: (vaultBump + 1) & 0xff,
    lockId,
    sender,
    receiver,
    mint: MAINNET_USDT_MINT,
    lockAddr,
    amount: 10_000_000n,
    timelock: 1_900_000_000n,
    rentLamports: ESCROW_RENT_LAMPORTS,
  });
  await assert.rejects(
    () =>
      new SolanaDualRpcClient({
        endpoints: [RPC_A, RPC_B],
        cluster: "mainnet-beta",
        fetchFn: makeMockFetch({
          [RPC_A]: (m) => (m === "getGenesisHash" ? MAINNET_GENESIS_HASH : accountInfoValue(programIdB58, wrongVaultBumpLock)),
          [RPC_B]: (m) => (m === "getGenesisHash" ? MAINNET_GENESIS_HASH : accountInfoValue(programIdB58, wrongVaultBumpLock)),
        }),
      }).getEscrowLock(programId, lockId),
    /vaultBump.*does not match canonical/i
  );
});

test("LOW-6: getConsensusClock steps back up to 5 slots on skipped tip slots (null / -32004 / -32009)", async () => {
  const client = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch({
      [RPC_A]: (m, p) => {
        if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
        if (m === "getSlot") return 500_010;
        if (m === "getBlockTime") {
          if (p[0] === 500_010) return null; // skipped slot (null)
          if (p[0] === 500_009) return { __rpcError: { code: -32004, message: "Block not available" } };
          if (p[0] === 500_008) return { __rpcError: { code: -32009, message: "Slot skipped" } };
          if (p[0] === 500_007) return 1_800_000_000;
        }
      },
      [RPC_B]: (m, p) => {
        if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
        if (m === "getSlot") return 500_010;
        if (m === "getBlockTime") {
          if (p[0] === 500_010) return 1_800_000_002;
        }
      },
    }),
  });
  const clk = await client.getConsensusClock();
  assert.equal(clk.slot, 500_007);
  assert.equal(clk.maxSlot, 500_010);
  assert.equal(clk.minUnixTimestamp, 1_800_000_000);
  assert.equal(clk.maxUnixTimestamp, 1_800_000_002);
});

test("LOW-7: canonical RFC 4648 base64 check & concurrent _ensureClusterVerified deduplication", async () => {
  // Non-canonical base64 padding bits ("AB==" decodes to [0x00] whose canonical encoding is "AA==")
  assert.deepEqual(decodeStrictBase64("AA==", "test"), Buffer.from([0x00]));
  assert.throws(() => decodeStrictBase64("AB==", "test"), /Non-canonical base64/i);

  // Concurrent initial RPC calls deduplicate verifyCluster() to 1 getGenesisHash per endpoint
  const callLog = [];
  const client = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "mainnet-beta",
    fetchFn: makeMockFetch(
      {
        [RPC_A]: (m) => {
          if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
          if (m === "getBalance") return { value: 1_000_000 };
        },
        [RPC_B]: (m) => {
          if (m === "getGenesisHash") return MAINNET_GENESIS_HASH;
          if (m === "getBalance") return { value: 1_000_000 };
        },
      },
      callLog
    ),
  });
  const w = keypairFromSeed(Buffer.alloc(32, 0x81)).publicKey32;
  await Promise.all([client.getBalance(w), client.getBalance(w), client.getBalance(w)]);
  const genesisCalls = callLog.filter((c) => c.method === "getGenesisHash");
  assert.equal(genesisCalls.length, 2, "expected exactly 1 getGenesisHash per endpoint across concurrent calls");
});

test("ANTI-GRIEF: getEscrowLock & getSplAccountState ignore uninitialized pre-funded System accounts (unanimous & split) while preserving adversarial rejections", async () => {
  const programId = keypairFromSeed(Buffer.alloc(32, 0x91)).publicKey32;
  const programIdB58 = encodePubkey(programId);
  const sender = keypairFromSeed(Buffer.alloc(32, 0x92)).publicKey32;
  const receiver = keypairFromSeed(Buffer.alloc(32, 0x93)).publicKey32;
  const lockAddr = poseidon2bAddrRaw(Buffer.alloc(32, 0x94));
  const lockId = computeLockId({
    sender,
    receiver,
    mint: MAINNET_USDT_MINT,
    amount: 10_000_000n,
    lockAddr,
    timelock: 1_900_000_000n,
  });
  const { pubkey: escrowPda, bump: escrowBump } = deriveEscrowPda(programId, lockId);
  const { bump: vaultBump } = deriveVaultPda(programId, lockId);
  const escrowPdaB58 = encodePubkey(escrowPda);

  const makeClient = (targetB58, valA, valB) =>
    new SolanaDualRpcClient({
      endpoints: [RPC_A, RPC_B],
      cluster: "mainnet-beta",
      fetchFn: makeMockFetch({
        [RPC_A]: (m, p) =>
          m === "getGenesisHash" ? MAINNET_GENESIS_HASH : (assert.equal(p[0], targetB58), valA),
        [RPC_B]: (m, p) =>
          m === "getGenesisHash" ? MAINNET_GENESIS_HASH : (assert.equal(p[0], targetB58), valB),
      }),
    });

  const prefundedSystem = accountInfoValue(SYSTEM_PROGRAM_ID_B58, Buffer.alloc(0), {
    lamports: 900_000,
    executable: false,
  });

  // 1. Unanimous pre-funded 0-byte System account -> getEscrowLock returns null,
  //    while getAccountInfo still exposes the real System account intact.
  const unanimousClient = makeClient(escrowPdaB58, prefundedSystem, prefundedSystem);
  assert.equal(await unanimousClient.getEscrowLock(programId, lockId), null);
  const rawInfo = await unanimousClient.getAccountInfo(escrowPda);
  assert.equal(rawInfo.owner, SYSTEM_PROGRAM_ID_B58);
  assert.equal(rawInfo.lamports, 900_000n);
  assert.equal(rawInfo.data.length, 0);
  assert.equal(rawInfo.executable, false);

  // 2. Split timing during pre-funding (either endpoint sees pre-funded System account while
  //    the lagging endpoint still sees null) -> getEscrowLock returns null (no DoS),
  //    while getAccountInfo itself still rejects split existence.
  const splitClientAB = makeClient(escrowPdaB58, prefundedSystem, { value: null });
  const splitClientBA = makeClient(escrowPdaB58, { value: null }, prefundedSystem);
  assert.equal(await splitClientAB.getEscrowLock(programId, lockId), null);
  assert.equal(await splitClientBA.getEscrowLock(programId, lockId), null);
  await assert.rejects(() => splitClientAB.getAccountInfo(escrowPda), /existence disagreement/i);

  // 3. Adversarial System-owned accounts with non-empty data (1B and 228B) or executable=true
  //    and non-System/non-program owners (e.g. SPL Token) MUST still reject.
  const sysNonEmpty1B = accountInfoValue(SYSTEM_PROGRAM_ID_B58, Buffer.from([0x01]), {
    lamports: 900_000,
  });
  const sysNonEmpty228B = accountInfoValue(SYSTEM_PROGRAM_ID_B58, Buffer.alloc(228), {
    lamports: Number(ESCROW_RENT_LAMPORTS),
  });
  const sysExecutable = accountInfoValue(SYSTEM_PROGRAM_ID_B58, Buffer.alloc(0), {
    lamports: 900_000,
    executable: true,
  });
  const splOwner0B = accountInfoValue(SPL_TOKEN_PROGRAM_ID_B58, Buffer.alloc(0), {
    lamports: 900_000,
  });

  for (const badAccount of [sysNonEmpty1B, sysNonEmpty228B, sysExecutable, splOwner0B]) {
    await assert.rejects(
      () => makeClient(escrowPdaB58, badAccount, badAccount).getEscrowLock(programId, lockId),
      /owner mismatch/i
    );
  }

  // 4. Real LockAccount on one RPC vs pre-funded System account on the other MUST still reject!
  const realLockBytes = encodeLockAccount({
    status: LockStatus.Open,
    escrowBump,
    vaultBump,
    lockId,
    sender,
    receiver,
    mint: MAINNET_USDT_MINT,
    lockAddr,
    amount: 10_000_000n,
    timelock: 1_900_000_000n,
    rentLamports: ESCROW_RENT_LAMPORTS,
  });
  const realLockVal = accountInfoValue(programIdB58, realLockBytes);
  await assert.rejects(
    () => makeClient(escrowPdaB58, realLockVal, prefundedSystem).getEscrowLock(programId, lockId),
    /existence disagreement/i
  );
  await assert.rejects(
    () => makeClient(escrowPdaB58, prefundedSystem, realLockVal).getEscrowLock(programId, lockId),
    /existence disagreement/i
  );

  // 5. Same anti-griefing normalization for SPL `vault_pda` / uncreated canonical ATA in `getSplAccountState`.
  const targetTa = keypairFromSeed(Buffer.alloc(32, 0x95)).publicKey32;
  const targetTaB58 = encodePubkey(targetTa);

  assert.equal(
    await makeClient(targetTaB58, prefundedSystem, prefundedSystem).getSplAccountState(targetTa),
    null
  );
  assert.equal(
    await makeClient(targetTaB58, prefundedSystem, { value: null }).getSplAccountState(targetTa),
    null
  );
  assert.equal(
    await makeClient(targetTaB58, { value: null }, prefundedSystem).getSplAccountState(targetTa),
    null
  );

  const sysNonEmpty165B = accountInfoValue(SYSTEM_PROGRAM_ID_B58, Buffer.alloc(165), {
    lamports: 2_039_280,
  });
  const token2022Ta = accountInfoValue(SPL_TOKEN_2022_PROGRAM_ID_B58, Buffer.alloc(165), {
    lamports: 2_039_280,
  });
  const foreignProgramTa = accountInfoValue(programIdB58, Buffer.alloc(165), {
    lamports: 2_039_280,
  });

  for (const badTa of [sysNonEmpty1B, sysNonEmpty165B, sysExecutable, foreignProgramTa]) {
    await assert.rejects(
      () => makeClient(targetTaB58, badTa, badTa).getSplAccountState(targetTa),
      /owner mismatch/i
    );
  }
  await assert.rejects(
    () => makeClient(targetTaB58, token2022Ta, token2022Ta).getSplAccountState(targetTa),
    /Token-2022/i
  );

  const realSplTaBytes = encodeSplTokenAccount({
    mint: MAINNET_USDT_MINT,
    owner: receiver,
    amount: 5_000_000n,
    state: SplAccountState.Initialized,
  });
  const realSplTaVal = accountInfoValue(SPL_TOKEN_PROGRAM_ID_B58, realSplTaBytes, {
    lamports: 2_039_280,
  });
  await assert.rejects(
    () => makeClient(targetTaB58, realSplTaVal, prefundedSystem).getSplAccountState(targetTa),
    /existence disagreement/i
  );
  await assert.rejects(
    () => makeClient(targetTaB58, prefundedSystem, realSplTaVal).getSplAccountState(targetTa),
    /existence disagreement/i
  );
});

test("_rpcCall scrubs secret URL credentials on fetch throw, AbortError, response.json() throw, and JSON-RPC error", async () => {
  const secretUrlA = "https://user:pass@rpc-a.mainnet.mock/v2/TOP_SECRET_AAA?api-key=LEAK_KEY_A";
  const secretUrlB = "https://rpc-b.mainnet.mock/token/TOP_SECRET_BBB?k=LEAK_KEY_B";

  // 1. Network fetch rejection embedding full URL with query/path credentials
  const clientFetchErr = new SolanaDualRpcClient({
    endpoints: [secretUrlA, secretUrlB],
    cluster: "mainnet-beta",
    fetchFn: async (url) => {
      throw new Error(`ECONNREFUSED talking to ${url}`);
    },
  });
  await assert.rejects(
    () => clientFetchErr._rpcCall(secretUrlA, "getGenesisHash", []),
    (err) => {
      assert.equal(err.message.includes("TOP_SECRET"), false);
      assert.equal(err.message.includes("LEAK_KEY"), false);
      assert.equal(err.message.includes("user:pass"), false);
      assert.match(err.message, /https:\/\/rpc-a\.mainnet\.mock/);
      return true;
    }
  );

  // 2. AbortError preserves err.name === "AbortError" while scrubbing URL
  const clientAbort = new SolanaDualRpcClient({
    endpoints: [secretUrlA, secretUrlB],
    cluster: "mainnet-beta",
    fetchFn: async (url) => {
      const e = new Error(`aborted fetch to ${url}`);
      e.name = "AbortError";
      throw e;
    },
  });
  await assert.rejects(
    () => clientAbort._rpcCall(secretUrlA, "getGenesisHash", []),
    (err) => {
      assert.equal(err.name, "AbortError");
      assert.equal(err.message.includes("TOP_SECRET"), false);
      assert.equal(err.message.includes("LEAK_KEY"), false);
      assert.equal(err.message.includes("user:pass"), false);
      return true;
    }
  );

  // 3. response.json() rejection preserves .httpStatus while scrubbing URL
  const clientBadJson = new SolanaDualRpcClient({
    endpoints: [secretUrlA, secretUrlB],
    cluster: "mainnet-beta",
    fetchFn: async (url) => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error(`unexpected token in JSON from ${url}`);
      },
    }),
  });
  await assert.rejects(
    () => clientBadJson._rpcCall(secretUrlB, "getGenesisHash", []),
    (err) => {
      assert.equal(err.httpStatus, 200);
      assert.equal(err.message.includes("TOP_SECRET"), false);
      assert.equal(err.message.includes("LEAK_KEY"), false);
      return true;
    }
  );

  // 4. JSON-RPC error payload embedding URL preserves .rpcError while scrubbing URL
  const clientRpcErr = new SolanaDualRpcClient({
    endpoints: [secretUrlA, secretUrlB],
    cluster: "mainnet-beta",
    fetchFn: async (url) => ({
      ok: true,
      status: 200,
      json: async () => ({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32005, message: `Node ${url} rejected request` },
      }),
    }),
  });
  await assert.rejects(
    () => clientRpcErr._rpcCall(secretUrlA, "getGenesisHash", []),
    (err) => {
      assert.equal(err.rpcError.code, -32005);
      assert.equal(err.message.includes("TOP_SECRET"), false);
      assert.equal(err.message.includes("LEAK_KEY"), false);
      assert.equal(err.message.includes("user:pass"), false);
      return true;
    }
  );
});

test("getMinimumBalanceForRentExemption returns conservative dual-RPC max and fails closed on zero/invalid inputs", async () => {
  // 1. Dual-RPC conservative max across SIMD-0437 epoch step boundary (RPC_A=916,700, RPC_B=2,477,760)
  const boundaryClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "devnet",
    fetchFn: makeMockFetch({
      [RPC_A]: (m, p) => {
        if (m === "getGenesisHash") return DEVNET_GENESIS_HASH;
        if (m === "getMinimumBalanceForRentExemption") {
          const map = { 0: 329_600, 165: 754_475, 228: 916_700 };
          return map[p[0]];
        }
      },
      [RPC_B]: (m, p) => {
        if (m === "getGenesisHash") return DEVNET_GENESIS_HASH;
        if (m === "getMinimumBalanceForRentExemption") {
          const map = { 0: 890_880, 165: 2_039_280, 228: 2_477_760 };
          return map[p[0]];
        }
      },
    }),
  });
  assert.equal(await boundaryClient.getMinimumBalanceForRentExemption(0), 890_880n);
  assert.equal(await boundaryClient.getMinimumBalanceForRentExemption(165), 2_039_280n);
  assert.equal(await boundaryClient.getMinimumBalanceForRentExemption(228), 2_477_760n);

  // 2. Unanimous SIMD-0437 Step 3 cluster (lamports_per_byte = 2,575)
  const simdClient = new SolanaDualRpcClient({
    endpoints: [RPC_A, RPC_B],
    cluster: "devnet",
    fetchFn: makeMockFetch({
      [RPC_A]: (m, p) =>
        m === "getGenesisHash"
          ? DEVNET_GENESIS_HASH
          : ({ 0: 329_600, 165: 754_475, 228: 916_700 })[p[0]],
      [RPC_B]: (m, p) =>
        m === "getGenesisHash"
          ? DEVNET_GENESIS_HASH
          : ({ 0: 329_600, 165: 754_475, 228: 916_700 })[p[0]],
    }),
  });
  assert.equal(await simdClient.getMinimumBalanceForRentExemption(0), 329_600n);
  assert.equal(await simdClient.getMinimumBalanceForRentExemption(165), 754_475n);
  assert.equal(await simdClient.getMinimumBalanceForRentExemption(228), 916_700n);

  // 3. Invalid dataLen rejected locally
  for (const badLen of [-1, 1.5, 10_485_761, "228", NaN, null]) {
    await assert.rejects(
      () => simdClient.getMinimumBalanceForRentExemption(badLen),
      /dataLen must be a non-negative safe integer/i
    );
  }

  // 4. Zero, negative, float, string, or null response from any endpoint fails closed
  for (const badVal of [0, -100, 916_700.5, "916700", null]) {
    const badClient = new SolanaDualRpcClient({
      endpoints: [RPC_A, RPC_B],
      cluster: "devnet",
      fetchFn: makeMockFetch({
        [RPC_A]: (m) => (m === "getGenesisHash" ? DEVNET_GENESIS_HASH : 916_700),
        [RPC_B]: (m) => (m === "getGenesisHash" ? DEVNET_GENESIS_HASH : badVal),
      }),
    });
    await assert.rejects(
      () => badClient.getMinimumBalanceForRentExemption(228),
      /Invalid getMinimumBalanceForRentExemption/i
    );
  }
});

test("scrubUrlText defeats prefix-clobbering (https://, ://), handles non-HTTP schemes, and scrubs leaked query/userinfo", () => {
  const secretUrl = "https://rpc.example.com/v2/SUPERSECRET?api-key=KEY999";

  // 1. Prefix-clobbering regression: bare "https://" or "://" MUST NOT clobber full URLs!
  const r1 = scrubUrlText(`connect failed to ${secretUrl}.`, ["https://", secretUrl]);
  assert.equal(r1, "connect failed to https://rpc.example.com.");
  assert.equal(r1.includes("SUPERSECRET"), false);
  assert.equal(r1.includes("KEY999"), false);
  assert.equal(r1.includes("<invalid-endpoint-url>"), false);

  const r2 = scrubUrlText(`connect failed to ${secretUrl}`, ["://", secretUrl]);
  assert.equal(r2, "connect failed to https://rpc.example.com");
  assert.equal(r2.includes("SUPERSECRET"), false);
  assert.equal(r2.includes("<invalid-endpoint-url>"), false);

  // 2. Non-HTTP schemes (wss://, ws://) scrubbed cleanly even without rawUrls
  const r3 = scrubUrlText("dial error wss://user:pass@rpc.example.com/v2/WSS_SECRET)");
  assert.equal(r3, "dial error wss://rpc.example.com)");
  assert.equal(r3.includes("WSS_SECRET"), false);
  assert.equal(r3.includes("user:pass"), false);

  // 3. Longest-first sorting when shorter prefix URL is also present
  const r4 = scrubUrlText(`err ${secretUrl}`, ["https://rpc.example.com", secretUrl]);
  assert.equal(r4, "err https://rpc.example.com");
  assert.equal(r4.includes("SUPERSECRET"), false);

  // 4. Verbatim query/userinfo fragment scrubbing without corrupting normal prose
  const r5 = scrubUrlText(
    "public / password check failed for user:pass@ with ?api-key=KEY999",
    ["https://user:pass@rpc.example.com/public?api-key=KEY999"]
  );
  assert.equal(r5.includes("KEY999"), false);
  assert.equal(r5.includes("user:pass@"), false);
  assert.match(r5, /public \/ password check failed/);
});
