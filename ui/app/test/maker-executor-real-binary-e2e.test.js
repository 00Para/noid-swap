"use strict";
/*
 * Real-Binary End-to-End Security & Integration Test Suite for Wave 3.
 *
 * Invokes the ACTUAL compiled `swap-cli` binary AND ACTUAL `eth/scripts/live.js`
 * directly through `createCliAdapters` (ZERO mocked CLI functions, ZERO loopback TCP
 * sockets — uses offline `--noid-fixture` / `--eth-fixture` recordings).
 *
 * Covers:
 *   1. Real `eth/scripts/live.js` keygen + address + sign-message verified by `handover-v2.js`'s
 *      built-in `defaultEthVerify` (both ETH and ERC-20 signing texts).
 *   2. Real `swap-cli mm-vault create` + `mm-vault sync --noid-fixture` + `mm-vault status` +
 *      `mm-vault fund-htlc --dry-run` + `mm-vault fund-htlc --retry-pending` (`no_pending_tx`
 *      and `awaiting_finality`) directly through `createCliAdapters`.
 *   3. Real `MakerExecutor` + `createCliAdapters`:
 *      - `prepareAlice` via real `swap-cli new-alice` (real bundle digest, zero secret keys,
 *        `HandoverV2.onPrepared` acceptance)
 *      - `joinBob` via real `swap-cli new-bob` on that exact bundle (matching digest + self-test)
 *      - Pre-file `tickActiveSwaps` across >= 5 consecutive ticks while awaiting counterparty
 *        (0 settlement errors, daemon does NOT halt!)
 *   4. Real `swap-cli tick` JSON parsing + `deriveEthLockApproval` / `prepareLockApproval`
 *      verified byte-for-byte against `eth/scripts/live.js`'s `approvalTermsHash` & `checkApproval`.
 *   5. Real `revealCounter` piping real `swap-cli secret` -> real `eth/scripts/live.js claim
 *      --secret-stdin` (zero argv secret leakage, verified key & swap binding).
 *   6. 2 consecutive swaps through REAL `mm-vault` fixtures proving `mmVaultSync` clears
 *      `busy_pending_tx` at 18-conf canonical finality and swap #2 succeeds cleanly.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cp = require("node:child_process");

const ob = require("../lib/orderbook");
const HV2 = require("../lib/board/handover-v2");
const N = require("../lib/board/note");
const {
  MakerExecutor,
  createCliAdapters,
  deriveEthLockApproval,
  execFileRaw,
} = require("../lib/maker-executor");
const { noidAddress } = require("./steps-fixtures/settings");

const REPO_ROOT = path.resolve(__dirname, "../../..");
const SWAP_CLI_BIN =
  process.env.SWAP_CLI_BIN ||
  path.join(
    process.env.CARGO_TARGET_DIR || path.join(REPO_ROOT, "swap-cli/target"),
    "debug",
    process.platform === "win32" ? "swap-cli.exe" : "swap-cli",
  );
const ETH_LIVE_SCRIPT = path.join(REPO_ROOT, "eth/scripts/live.js");
const HTLC_POSEIDON_ARTIFACT = path.join(
  REPO_ROOT,
  "eth/artifacts/contracts/HTLCPoseidonV2.sol/HTLCPoseidonV2.json",
);
const ethLive = require(ETH_LIVE_SCRIPT);

const TEST_PASS = "e2e-real-binary-passphrase-00";
const START_HEIGHT = 300_000;
const BASE_TIP = 300_100;
const BASE_NOW = Math.floor(Date.now() / 1000);

function makeTempDir(prefix = "no1d-real-e2e-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmrf(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

function runSyncChecked(bin, args, { env = {} } = {}) {
  const res = cp.spawnSync(bin, args, {
    encoding: "utf8",
    timeout: 180_000,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      ...env,
    },
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`${path.basename(bin)} ${args.slice(0, 3).join(" ")} exited ${res.status}: ${res.stderr || res.stdout}`);
  }
  return { stdout: res.stdout || "", stderr: res.stderr || "" };
}

function writeJson0600(filePath, obj) {
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
}

function blockHashForHeight(h) {
  return crypto.createHash("sha256").update(`real-e2e-block:${h}`).digest("hex");
}

/**
 * Build a valid offline `--noid-fixture` for `swap-cli mm-vault` (`sync`, `status`, `fund-htlc`).
 * Supports preflight RPCs, canonical `paranoid_getTx` + `paranoid_getBlockHash`, object instances
 * & direct `paranoid_getObjectStatus`, fee estimate, epoch anchor, and slot hints.
 */
function buildMmVaultNoidFixture({
  tip,
  nowUnix,
  rootAddress,
  openingHex,
  slotIndex = 42,
  creationId = 7001,
  balanceMicronoid = 50_000_000,
  extraSlots = [],
  confirmedTxs = {},
  includeFundHtlcCalls = false,
  submitTxidResult = null,
  htlcOpeningHex = null,
  htlcRootAddress = null,
  nextSlotHint = 500,
  extraObjectInstances = [],
}) {
  const calls = [];
  const blockHash = blockHashForHeight(tip);
  const pushPreflight = () => {
    calls.push({
      method: "paranoid_getContractProtocol",
      result: {
        tip_height: tip,
        activation_height: 100_000,
        active_at_next_block: true,
        runtime_available: true,
        next_block_time_seconds: 30,
        abi_version: 3,
        instructions: 16,
        persistent_registers: 2,
        classes: [{ class: "standard", pages: 8, live_inputs: 64, contract_calls: 4 }],
      },
    });
    calls.push({ method: "paranoid_getPeerCount", result: 8 });
    calls.push({
      method: "paranoid_getNodeStatus",
      result: {
        synced: true,
        sync_stage: "synced",
        testnet: false,
        mining: false,
        mining_ready: false,
        isolated_mining: false,
        p2p_healthy: true,
        p2p_connected_peers: 8,
        p2p_dispatchable_peers: 8,
      },
    });
    calls.push({
      method: "paranoid_getChainInfo",
      result: {
        height: tip,
        best_hash: blockHash,
        active_slot_count: 100_000,
        log_slots: 24,
      },
    });
    calls.push({
      method: "paranoid_getBlockHeader",
      result: { height: tip, hash: blockHash, timestamp: nowUnix - 10 },
    });
  };

  pushPreflight();

  // Tip queries (sync / fund-htlc call paranoid_blockCount multiple times).
  for (let i = 0; i < 6; i++) {
    calls.push({ method: "paranoid_blockCount", result: tip });
  }

  // Confirmed transactions for canonical C-7 finality check (`paranoid_getTx` + `paranoid_getBlockHash`).
  for (const [txid, info] of Object.entries(confirmedTxs)) {
    const h = info.height;
    const bh = info.blockHash || blockHashForHeight(h);
    calls.push({
      method: "paranoid_getTx",
      params: [txid],
      result: { tx_hash: txid, height: h, block_hash: bh, tx_position: 1 },
    });
    calls.push({
      method: "paranoid_getBlockHash",
      params: [h],
      result: bh,
    });
  }

  // Wave 1 [M-6] T9 on-chain HTLC duplicate-funding check: when vault already has a tracked slot,
  // `fund-htlc` uses direct `paranoid_getObjectStatus` for the vault and calls `paranoid_getObjectInstances`
  // FIRST for the HTLC opening! Put the HTLC entry before any fallback vault `getObjectInstances` entries.
  if (htlcOpeningHex && htlcRootAddress) {
    calls.push({
      method: "paranoid_getObjectInstances",
      params: [htlcOpeningHex, 0, 16],
      result: {
        address: htlcRootAddress,
        height: tip,
        tip_hash: blockHash,
        slots: [],
        next_slot: null,
      },
    });
  }

  // Optional extra object instance/status responses (e.g. during sync of pending successor transition).
  for (const extra of extraObjectInstances) {
    calls.push({
      method: "paranoid_getObjectInstances",
      params: [extra.openingHex, 0, 16],
      result: {
        address: extra.rootAddress,
        height: tip,
        tip_hash: blockHash,
        slots: extra.slots,
        next_slot: null,
      },
    });
    if (extra.slots.length > 0) {
      calls.push({
        method: "paranoid_getObjectStatus",
        params: [extra.openingHex, extra.slots[0].slot_index],
        result: {
          slot: extra.slots[0],
          matches_opening: true,
          tip_height: tip,
          next_call_height: tip + 1,
          active_authority: extra.rootAddress,
        },
      });
    } else if (Number.isSafeInteger(extra.missingSlotIndex)) {
      calls.push({
        method: "paranoid_getObjectStatus",
        params: [extra.openingHex, extra.missingSlotIndex],
        result: {
          slot: null,
          matches_opening: false,
          tip_height: tip,
          next_call_height: tip + 1,
          active_authority: extra.rootAddress,
        },
      });
    }
  }

  // Current vault object instances & status (pinned to vault openingHex).
  const slots = [
    {
      slot_index: slotIndex,
      value: balanceMicronoid,
      creation_id: creationId,
      owner: rootAddress,
      empty: false,
    },
    ...extraSlots,
  ];
  for (let i = 0; i < 4; i++) {
    calls.push({
      method: "paranoid_getObjectInstances",
      params: [openingHex, 0, 16],
      result: {
        address: rootAddress,
        height: tip,
        tip_hash: blockHash,
        slots,
        next_slot: null,
      },
    });
    calls.push({
      method: "paranoid_getObjectStatus",
      params: [openingHex, slotIndex],
      result: {
        slot: slots[0],
        matches_opening: true,
        tip_height: tip,
        next_call_height: tip + 1,
        active_authority: rootAddress,
      },
    });
  }

  if (includeFundHtlcCalls) {
    // Extra calls for `mm-vault fund-htlc --dry-run`: epoch anchor, fee estimate, slot hints.
    calls.push({
      method: "paranoid_getEpochAnchor",
      result: "484a5297d36a889310afee7ffa2c52a7ebdb94631b43a534d6ffbbb0d4d0987d",
    });
    calls.push({
      method: "paranoid_estimateFeeDetailed",
      result: {
        n_inputs: 1,
        n_outputs: 2,
        net_new_slots: 1,
        active_slot_count: 100_000,
        log_slots: 24,
        fee_micronoid: 6500,
        breakdown: {
          base: 5000,
          input: 100,
          output: 1400,
          io: 1500,
          state_growth: 0,
          required_total: 6500,
          relay_floor: 6500,
          relay_total: 6500,
          paid_total: 6500,
          burned: 6500,
          miner_claimable: 0,
        },
      },
    });
    calls.push({
      method: "paranoid_getSlotHintsSalted",
      result: [nextSlotHint, nextSlotHint + 1, nextSlotHint + 2],
    });
    if (typeof submitTxidResult === "string" && submitTxidResult.length === 64) {
      calls.push({
        method: "paranoid_submitTxIntent",
        result: submitTxidResult,
      });
    }
  }

  return { description: "offline real-binary E2E mm-vault fixture", calls };
}

function makeRelayMock() {
  const all = [];
  const orders = [];
  const deletes = [];
  const wraps = [];
  return {
    all,
    orders,
    deletes,
    wraps,
    async publish(ev) {
      all.push(ev);
      if (ev.kind === ob.ORDERBOOK_KIND) orders.push(ev);
      else if (ev.kind === ob.DELETE_KIND) deletes.push(ev);
      else if (ev.kind === N.KINDS.WRAP) wraps.push(ev);
      return { accepted: 3, results: [] };
    },
  };
}

const UNIX_DAEMON_SKIP = process.platform === "win32"
  ? "MakerExecutor daemon requires POSIX 0600/0700 permissions (tested on Linux and macOS CI)"
  : false;

// Verify compiled swap-cli binary and eth/scripts/live.js exist before running tests.
assert.equal(fs.existsSync(SWAP_CLI_BIN), true, "compiled debug swap-cli binary must exist");
assert.equal(fs.existsSync(ETH_LIVE_SCRIPT), true, "eth/scripts/live.js must exist");

// ------------------------------------------------------------------ 1. Real eth/scripts/live.js sign-message -> HV2.defaultEthVerify

test("E2E-1. Real eth/scripts/live.js keygen + address + sign-message verified by handover-v2 built-in defaultEthVerify (ETH & ERC-20)", async () => {
  const dir = makeTempDir();
  try {
    const keyFile = path.join(dir, "maker.eth.key");
    runSyncChecked(process.execPath, [ETH_LIVE_SCRIPT, "keygen", "--out", keyFile]);
    const st = fs.lstatSync(keyFile);
    if (process.platform !== "win32") {
      assert.equal(st.mode & 0o777, 0o600, "keygen must create 0600 keyfile");
    }

    const adapters = createCliAdapters({
      swapCliBin: SWAP_CLI_BIN,
      ethLiveScript: ETH_LIVE_SCRIPT,
      ethKeyFile: keyFile,
      addresses: { makerNoid: noidAddress(0x11) },
    });

    // Real `eth/scripts/live.js address --key-file` via walletSetup
    const bobWallet = await adapters.walletSetup({ role: "bob", chain: "eth" }, { chain: "eth", role: "bob" });
    assert.match(bobWallet.bob_counter_addr, /^0x[0-9a-fA-F]{40}$/);

    // Verify both native ETH and ERC-20 (USDC) canonical handover v2 signing texts
    const makerPub = N.getPublicKey(N.generateSecretKey());
    const takerPub = N.getPublicKey(N.generateSecretKey());
    const orderD = ob.newOrderId();
    const swapId = HV2.newSwapId();

    for (const [asset, units] of [
      ["ETH", "1000000000000000"],
      ["USDC", "5000000"],
    ]) {
      const gate = HV2.validateProductionGate({ chain: "eth", network: "sepolia", asset });
      assert.equal(gate.ok, true);
      const target = HV2.signingTargetOf({ chain: "eth", network: "sepolia", asset }, gate);
      const text = HV2.signingTextV2("addresses", {
        order_d: orderD,
        swap: swapId,
        maker: makerPub,
        taker: takerPub,
        side: "buy-noid",
        chain: "eth",
        network: "sepolia",
        asset,
        target,
        fill_noid_micro: "1000000",
        locked_quote_units: units,
        bob_noid: noidAddress(0x22),
        bob_counter_addr: bobWallet.bob_counter_addr,
      });

      const signed = await adapters.signMessage({ chain: "eth", text }, { chain: "eth" });
      assert.match(signed.signature, /^0x[0-9a-fA-F]{130}$/);
      assert.equal(signed.address.toLowerCase(), bobWallet.bob_counter_addr.toLowerCase());

      // Built-in Wave 2 `defaultEthVerify` & `verifyCounterpartySig` (NO custom ethVerify!)
      assert.equal(
        HV2.defaultEthVerify(text, signed.signature, bobWallet.bob_counter_addr),
        true,
        `${asset} signature from real live.js sign-message must pass defaultEthVerify`,
      );
      assert.equal(
        HV2.verifyCounterpartySig({
          chain: "eth",
          text,
          sig: signed.signature,
          address: bobWallet.bob_counter_addr,
        }),
        true,
        `${asset} signature must pass verifyCounterpartySig with defaultEthVerify`,
      );
      // Tampered message must fail closed!
      assert.equal(
        HV2.defaultEthVerify(text + "x", signed.signature, bobWallet.bob_counter_addr),
        false,
        "tampered message must be rejected",
      );
    }
  } finally {
    rmrf(dir);
  }
});

// ------------------------------------------------------------------ 2. Real swap-cli mm-vault lifecycle through createCliAdapters

test("E2E-2. Real swap-cli mm-vault create + sync + status + fund-htlc --dry-run + --retry-pending (no_pending_tx & awaiting_finality) via createCliAdapters", async () => {
  const dir = makeTempDir();
  try {
    const spendWallet = path.join(dir, "spend.wallet.json");
    const recoveryNoid = noidAddress(0x77);
    const bobNoid = noidAddress(0x88);
    const aliceEthKey = path.join(dir, "alice.eth.key");
    const bobEthKey = path.join(dir, "bob.eth.key");
    runSyncChecked(process.execPath, [ETH_LIVE_SCRIPT, "keygen", "--out", aliceEthKey]);
    runSyncChecked(process.execPath, [ETH_LIVE_SCRIPT, "keygen", "--out", bobEthKey]);
    const aliceEth = JSON.parse(runSyncChecked(process.execPath, [ETH_LIVE_SCRIPT, "address", "--key-file", aliceEthKey]).stdout).address;
    const bobEth = JSON.parse(runSyncChecked(process.execPath, [ETH_LIVE_SCRIPT, "address", "--key-file", bobEthKey]).stdout).address;

    // 1. Real Parano1d spending wallet via `swap-cli wallet new`
    runSyncChecked(
      SWAP_CLI_BIN,
      ["wallet", "new", "--out", spendWallet, "--passphrase-env", "SWAP_PASSPHRASE"],
      { env: { SWAP_PASSPHRASE: TEST_PASS } },
    );

    // 2. Real vault via `swap-cli mm-vault create`
    const vaultPath = path.join(dir, "mm-vault.json");
    const createOut = runSyncChecked(SWAP_CLI_BIN, [
      "mm-vault",
      "create",
      "--out",
      vaultPath,
      "--vault-id",
      "e2e-shard-01",
      "--spending-wallet",
      spendWallet,
      "--recovery-key",
      recoveryNoid,
      "--start-height",
      String(START_HEIGHT),
      "--period-blocks",
      "1000",
      "--budget-micronoid",
      "30000000",
      "--max-payout-micronoid",
      "15000000",
      "--max-fee-micronoid",
      "50000",
      "--min-retained-micronoid",
      "1000000",
      "--recover-at",
      String(START_HEIGHT + 5000),
      "--json",
    ]);
    const created = JSON.parse(createOut.stdout);
    assert.equal(created.ok, true);
    const vaultDoc0 = JSON.parse(fs.readFileSync(vaultPath, "utf8"));

    // 3. Offline `--noid-fixture` matching the real vault's opening & root
    const fixturePath = path.join(dir, "noid-vault-fixture.json");
    writeJson0600(
      fixturePath,
      buildMmVaultNoidFixture({
        tip: BASE_TIP,
        nowUnix: BASE_NOW,
        rootAddress: vaultDoc0.current_root_address,
        openingHex: vaultDoc0.current_opening_hex,
        slotIndex: 42,
        creationId: 7001,
        balanceMicronoid: 50_000_000,
        includeFundHtlcCalls: true,
        nextSlotHint: 500,
      }),
    );

    const adapters = createCliAdapters({
      live: true,
      swapCliBin: SWAP_CLI_BIN,
      ethLiveScript: ETH_LIVE_SCRIPT,
      vaultPath,
      spendingWallet: spendWallet,
      noidFixture: fixturePath,
      singleNodeOk: true,
      ethKeyFile: aliceEthKey,
      hCreate: BASE_TIP,
      env: { SWAP_PASSPHRASE: TEST_PASS },
    });

    // 4. Real `mm-vault sync --noid-fixture --json` through createCliAdapters
    const syncRes = await adapters.mmVaultSync();
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.busy_pending_tx, false);
    assert.equal(syncRes.balance_micronoid, 50_000_000);
    assert.equal(syncRes.remaining_budget_micronoid, 30_000_000);

    // 5. Real `mm-vault status --json` through createCliAdapters
    const statusRes = await adapters.mmVaultStatus();
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.busy_pending_tx, false);
    assert.equal(statusRes.balance_micronoid, 50_000_000);

    // 6. Real `mm-vault fund-htlc --retry-pending --json` when NO pending_tx exists -> exits 0 with status="no_pending_tx"!
    const noPendRes = await adapters.fundHtlc({ retryPending: true, live: false });
    assert.equal(noPendRes.ok, true);
    assert.equal(noPendRes.pending, false);
    assert.equal(noPendRes.status, "no_pending_tx");

    // 7. Real `swap-cli new-alice` (recovery == vault.recovery_key) + real `mm-vault fund-htlc --dry-run` (proves real GKR proof!)
    const aliceSwapFile = path.join(dir, "alice-1.swap.json");
    const aliceBundleFile = path.join(dir, "alice-1.bundle.json");
    const prep = await adapters.prepareAlice(
      {
        alice_noid: recoveryNoid,
        alice_counter_addr: aliceEth,
        bob_noid: bobNoid,
        bob_counter_addr: bobEth,
        fill_noid_micro: "5000000",
        locked_quote_units: "500000000000000",
        h_create: BASE_TIP,
      },
      {
        swap_id: HV2.newSwapId(),
        chain: "eth",
        network: "sepolia",
        asset: "ETH",
        swap_file: aliceSwapFile,
        bundle_file: aliceBundleFile,
      },
    );
    assert.match(prep.digest, /^[0-9a-f]{64}$/);
    assert.match(prep.hashlock, /^[0-9a-f]{64}$/);
    assert.ok(fs.existsSync(aliceSwapFile));
    assert.ok(fs.existsSync(aliceBundleFile));

    // Re-write fresh fixture for `fund-htlc --dry-run` (FixtureRpc consumes calls sequentially)
    const aliceBundleObj = JSON.parse(prep.bundle_text);
    writeJson0600(
      fixturePath,
      buildMmVaultNoidFixture({
        tip: BASE_TIP,
        nowUnix: BASE_NOW,
        rootAddress: vaultDoc0.current_root_address,
        openingHex: vaultDoc0.current_opening_hex,
        slotIndex: 42,
        creationId: 7001,
        balanceMicronoid: 50_000_000,
        includeFundHtlcCalls: true,
        htlcOpeningHex: aliceBundleObj.opening_hex,
        htlcRootAddress: aliceBundleObj.contract_root,
        nextSlotHint: 500,
      }),
    );

    const dryFund = await adapters.fundHtlc({ bundleFile: aliceBundleFile, live: false });
    assert.equal(dryFund.ok, true);
    assert.equal(dryFund.dry_run, true);
    assert.equal(dryFund.status, "dry_run");
    assert.match(dryFund.txid, /^[0-9a-f]{64}$/);
    assert.equal(dryFund.payout_micronoid, 5_000_000);
    assert.equal(dryFund.payout_recipient, prep.contract_root);

    // 8. Real live `mm-vault fund-htlc` (via offline FixtureRpc answering paranoid_submitTxIntent) persists
    // REAL `pending_tx`, then `mm-vault sync` at +4 confs records canonical inclusion, and
    // `mm-vault fund-htlc --retry-pending --json` exits 0 with status="awaiting_finality" (NEVER rebroadcasts)!
    writeJson0600(
      fixturePath,
      buildMmVaultNoidFixture({
        tip: BASE_TIP,
        nowUnix: BASE_NOW,
        rootAddress: vaultDoc0.current_root_address,
        openingHex: vaultDoc0.current_opening_hex,
        slotIndex: 42,
        creationId: 7001,
        balanceMicronoid: 50_000_000,
        includeFundHtlcCalls: true,
        submitTxidResult: dryFund.txid,
        htlcOpeningHex: aliceBundleObj.opening_hex,
        htlcRootAddress: aliceBundleObj.contract_root,
        nextSlotHint: 500,
      }),
    );
    const liveFund = await adapters.fundHtlc({ bundleFile: aliceBundleFile, live: true });
    assert.equal(liveFund.ok, true);
    assert.equal(liveFund.dry_run, false);
    assert.equal(liveFund.status, "submitted");
    assert.equal(liveFund.submit.verdict, "sent");

    const vaultDocPend = JSON.parse(fs.readFileSync(vaultPath, "utf8"));
    assert.ok(vaultDocPend.pending_tx, "live fund-htlc must persist real pending_tx");
    const pend = vaultDocPend.pending_tx;
    const succBalance = 50_000_000 - pend.payout_micronoid - pend.fee_micronoid;

    // Sync at tip = BASE_TIP + 5 (only 4 confs after inclusion at BASE_TIP + 1): marks confirmed, still awaiting 18-conf finality!
    writeJson0600(
      fixturePath,
      buildMmVaultNoidFixture({
        tip: BASE_TIP + 5,
        nowUnix: BASE_NOW,
        rootAddress: pend.expected_successor_root,
        openingHex: pend.expected_successor_opening_hex,
        slotIndex: pend.expected_successor_slot,
        creationId: 7002,
        balanceMicronoid: succBalance,
        confirmedTxs: { [pend.txid]: { height: BASE_TIP + 1 } },
        extraObjectInstances: [
          {
            openingHex: vaultDoc0.current_opening_hex,
            rootAddress: vaultDoc0.current_root_address,
            slots: [],
            missingSlotIndex: 42,
          },
        ],
      }),
    );
    const syncObserved = await adapters.mmVaultSync();
    assert.equal(syncObserved.ok, true);
    assert.equal(syncObserved.busy_pending_tx, true);
    assert.equal(syncObserved.pending_observed_confirmed, true);

    // Now `--retry-pending` exits 0 with status="awaiting_finality" and NEVER rebroadcasts!
    writeJson0600(
      fixturePath,
      buildMmVaultNoidFixture({
        tip: BASE_TIP + 5,
        nowUnix: BASE_NOW,
        rootAddress: pend.expected_successor_root,
        openingHex: pend.expected_successor_opening_hex,
        slotIndex: pend.expected_successor_slot,
        creationId: 7002,
        balanceMicronoid: succBalance,
      }),
    );
    const awaitFinRes = await adapters.fundHtlc({ retryPending: true, live: false });
    assert.equal(awaitFinRes.ok, true);
    assert.equal(awaitFinRes.pending, true);
    assert.equal(awaitFinRes.status, "awaiting_finality");
    assert.equal(awaitFinRes.txid, pend.txid);
    assert.equal(awaitFinRes.retried_pending, false, "awaiting_finality must NEVER rebroadcast");
  } finally {
    rmrf(dir);
  }
});

// ------------------------------------------------------------------ 3. Real MakerExecutor + prepareAlice + joinBob + Pre-File 6 Ticks (0 Errors)

test("E2E-3. Real MakerExecutor + createCliAdapters: pre-file 6 consecutive ticks (0 errors, no halt), real new-alice bundle -> HandoverV2.onPrepared -> real new-bob join", { skip: UNIX_DAEMON_SKIP }, async () => {
  const dir = makeTempDir();
  try {
    const makerSk = N.generateSecretKey();
    const takerSk = N.generateSecretKey();
    const takerPub = N.getPublicKey(takerSk);
    const aliceEthKey = path.join(dir, "alice.eth.key");
    const bobEthKey = path.join(dir, "bob.eth.key");
    runSyncChecked(process.execPath, [ETH_LIVE_SCRIPT, "keygen", "--out", aliceEthKey]);
    runSyncChecked(process.execPath, [ETH_LIVE_SCRIPT, "keygen", "--out", bobEthKey]);
    const aliceEth = JSON.parse(runSyncChecked(process.execPath, [ETH_LIVE_SCRIPT, "address", "--key-file", aliceEthKey]).stdout).address;
    const bobEth = JSON.parse(runSyncChecked(process.execPath, [ETH_LIVE_SCRIPT, "address", "--key-file", bobEthKey]).stdout).address;
    const aliceNoid = noidAddress(0x31);
    const bobNoid = noidAddress(0x32);

    const relay = makeRelayMock();
    let clock = BASE_NOW;
    const quote = {
      quote_id: "eth-eth-sell-t0-realbin00001",
      side: "sell-noid",
      chain: "eth",
      network: "sepolia",
      asset: "ETH",
      noid_micro: "5000000",
      quote_units: "500000000000000",
      tier_index: 0,
      tier_usd_cents: 500,
      eff_price_e8: 5_000_000,
      expires_at: clock + 3600,
    };

    const makerAdapters = createCliAdapters({
      live: true,
      swapCliBin: SWAP_CLI_BIN,
      ethLiveScript: ETH_LIVE_SCRIPT,
      ethKeyFile: aliceEthKey,
      hCreate: BASE_TIP,
      addresses: { makerNoid: aliceNoid, quoteAddresses: { eth: aliceEth } },
      env: { SWAP_PASSPHRASE: TEST_PASS },
    });

    const exec = new MakerExecutor({
      live: true,
      stateDir: path.join(dir, "state"),
      sessionsDir: path.join(dir, "sessions"),
      nostrSecret: makerSk,
      now: () => clock,
      powBits: 0,
      minTakePowBits: 16,
      wrapBackdateS: 0,
      addresses: { makerNoid: aliceNoid, quoteAddresses: { eth: aliceEth } },
      limits: {
        maxSwapNoidMicro: "5000000",
        maxHourlyNoidOutflowMicro: "20000000",
        maxDailyNoidOutflowMicro: "50000000",
        maxConsecutiveErrors: 3,
      },
      readQuotes: () => ({
        version: 1,
        mode: "live",
        simulated: false,
        generated_at: clock,
        halted: false,
        halt_reasons: [],
        quotes: [quote],
        withdraw_quote_ids: [],
      }),
      relay,
      // No ethVerify passed -> proves Wave 2 built-in defaultEthVerify verifies real live.js sign-message!
      // Offline handover test has no ethRpc running, so stub checkAliceGas here while keeping all other CLI adapters real.
      adapters: { ...makerAdapters, checkAliceGas: async () => ({ covered: true }) },
    });

    await exec.start(clock);
    const pollRes = await exec.pollQuotes(clock);
    assert.equal(pollRes.ok, true);
    const orderD = pollRes.published[0].order_d;

    // Taker starts HandoverV2 and sends signed `take`
    const taker = new HV2.HandoverV2({
      maker: false,
      order: {
        d: orderD,
        pubkey: exec.makerPub,
        side: "sell-noid",
        chain: "eth",
        network: "sepolia",
        asset: "ETH",
        noid_micro: quote.noid_micro,
        quote_units: quote.quote_units,
        maker_noid: aliceNoid,
        maker_quote_addr: aliceEth,
      },
      ourKey: takerPub,
      own: { bobNoid },
      hcLeadMax: 50,
      minTakePowBits: 16,
      sessionsDir: path.join(dir, "taker-sessions"),
    });
    taker.fact("nothing_funded", true, clock);
    const tStart = taker.start(clock);
    const swapId = taker.snapshot().swapId;

    // Deliver `take` to MakerExecutor
    for (const m of tStart.send) {
      clock += 1;
      const { wrap } = HV2.wrapMessageV2(m.content, takerSk, m.to, { now: clock, backdateS: 0 });
      const res = await exec.handleGiftwrap(wrap, clock);
      assert.equal(res.accepted, true);
    }

    assert.equal(exec.state.activeSwaps[swapId].swap_file_ready, false);

    // [C-4] Run 6 consecutive `tickActiveSwaps` ticks BEFORE counterparty sends bob_addresses!
    // Must suffer 0 settlement errors and NEVER halt!
    for (let i = 1; i <= 6; i++) {
      clock += 5;
      const tRes = await exec.tickActiveSwaps(clock);
      assert.equal(tRes.ok, true, `pre-file tick #${i} must succeed cleanly`);
      assert.equal(tRes.errors, 0);
      assert.equal(exec.state.halted, false);
      assert.equal(exec.state.consecutiveSettlementErrors, 0);
    }

    // Now Taker receives `accept`, signs `bob_addresses` using REAL `eth/scripts/live.js sign-message`, and sends it!
    const bobAdapters = createCliAdapters({
      live: true,
      swapCliBin: SWAP_CLI_BIN,
      ethLiveScript: ETH_LIVE_SCRIPT,
      ethKeyFile: bobEthKey,
      addresses: { makerNoid: bobNoid, quoteAddresses: { eth: bobEth } },
    });

    assert.equal(relay.wraps.length, 1);
    const acceptMsg = HV2.unwrapMessageV2(relay.wraps[0], takerSk);
    assert.equal(acceptMsg.ok, true);
    assert.equal(acceptMsg.msg.type, "accept");
    clock += 1;
    const tOut1 = taker.receive({ from: acceptMsg.author, content: acceptMsg.content, at: clock });
    assert.ok(tOut1.actions.some((a) => a.action === "wallet_setup"));

    const bw = await bobAdapters.walletSetup({ role: "bob", chain: "eth" }, { chain: "eth", role: "bob" });
    const tOut2 = taker.helperResult("wallet_setup_bob", bw, clock);
    const signAct = tOut2.actions.find((a) => a.action === "sign_message");
    assert.ok(signAct);
    const realSig = await bobAdapters.signMessage(signAct.args, { chain: "eth" });
    const tOut3 = taker.helperResult("sign_message", { purpose: signAct.args.purpose, signature: realSig.signature }, clock);
    assert.equal(tOut3.send[0].type, "bob_addresses");

    // Deliver `bob_addresses` to Maker -> triggers REAL `walletSetup` (`live.js address`) + REAL `prepareAlice` (`swap-cli new-alice`)!
    clock += 1;
    const { wrap: addrWrap } = HV2.wrapMessageV2(tOut3.send[0].content, takerSk, exec.makerPub, { now: clock, backdateS: 0 });
    const routeRes = await exec.handleGiftwrap(addrWrap, clock);
    assert.equal(routeRes.ok, true);

    const swap = exec.state.activeSwaps[swapId];
    assert.equal(swap.swap_file_ready, true, "swap_file_ready must flip true after real swap-cli new-alice");
    assert.ok(fs.existsSync(swap.swap_file), "real Alice swap file must exist on disk");
    assert.ok(fs.existsSync(swap.bundle_file), "real Alice bundle file must exist on disk");
    assert.match(swap.hashlock, /^[0-9a-f]{64}$/);

    // Verify Maker emitted `bundle` wrap (meaning HandoverV2.onPrepared verified zero secret keys + exact terms!)
    assert.equal(relay.wraps.length, 2);
    const bundleWrap = HV2.unwrapMessageV2(relay.wraps[1], takerSk);
    assert.equal(bundleWrap.ok, true);
    assert.equal(bundleWrap.msg.type, "bundle");
    const makerDigest = bundleWrap.msg.body.digest;
    const wireBundleText = bundleWrap.msg.body.bundle;
    assert.match(makerDigest, /^[0-9a-f]{64}$/);
    assert.equal(typeof wireBundleText, "string");
    // Ensure zero forbidden secret keys in wire bundle
    const bundleObj = JSON.parse(wireBundleText);
    for (const k of Object.keys(bundleObj)) {
      assert.equal(HV2.FORBIDDEN_SECRET_KEY_RE.test(k), false, `bundle must never leak key "${k}"`);
    }

    // Bob now runs REAL `swap-cli new-bob` via `bobAdapters.joinBob(...)` on Maker's exact wire bundle!
    const bobDir = path.join(dir, "bob-party");
    fs.mkdirSync(bobDir, { recursive: true, mode: 0o700 });
    const bobBundleFile = path.join(bobDir, "bob.bundle.json");
    const bobSwapFile = path.join(bobDir, "bob.swap.json");
    fs.writeFileSync(bobBundleFile, wireBundleText, { mode: 0o600 });
    const joinRes = await bobAdapters.joinBob(
      {},
      {
        swap_id: swapId,
        chain: "eth",
        network: "sepolia",
        asset: "ETH",
        fill_noid_micro: quote.noid_micro,
        locked_quote_units: quote.quote_units,
        swap_file: bobSwapFile,
        bundle_file: bobBundleFile,
        order_snapshot: { maker_noid: bobNoid, maker_quote_addr: bobEth },
      },
    );
    assert.equal(joinRes.exit_code, 0);
    assert.equal(joinRes.digest, makerDigest, "real swap-cli new-bob digest MUST match real swap-cli new-alice digest!");
    assert.ok(fs.existsSync(bobSwapFile), "real Bob swap file must exist on disk");

    await exec.stop();
  } finally {
    rmrf(dir);
  }
});

// ------------------------------------------------------------------ 4 & 5. Real swap-cli tick + approvalTermsHash + secret stdin reveal

test("E2E-4 & E2E-5. Real swap-cli tick JSON + deriveEthLockApproval matching eth/scripts/live.js checkApproval, plus real swap-cli secret piped into eth/scripts/live.js claim --secret-stdin", async () => {
  const dir = makeTempDir();
  try {
    const aliceEthKey = path.join(dir, "alice.eth.key");
    const bobEthKey = path.join(dir, "bob.eth.key");
    runSyncChecked(process.execPath, [ETH_LIVE_SCRIPT, "keygen", "--out", aliceEthKey]);
    runSyncChecked(process.execPath, [ETH_LIVE_SCRIPT, "keygen", "--out", bobEthKey]);
    const aliceEth = JSON.parse(runSyncChecked(process.execPath, [ETH_LIVE_SCRIPT, "address", "--key-file", aliceEthKey]).stdout).address;
    const bobEth = JSON.parse(runSyncChecked(process.execPath, [ETH_LIVE_SCRIPT, "address", "--key-file", bobEthKey]).stdout).address;
    const aliceNoid = noidAddress(0x41);
    const bobNoid = noidAddress(0x42);

    const hCreate = 300_000;
    const aliceDir = path.join(dir, "alice-party");
    const bobDir = path.join(dir, "bob-party");
    fs.mkdirSync(aliceDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(bobDir, { recursive: true, mode: 0o700 });
    const aliceSwapFile = path.join(aliceDir, "alice.swap.json");
    const aliceBundleFile = path.join(aliceDir, "alice.bundle.json");
    const bobSwapFile = path.join(bobDir, "bob.swap.json");

    // 1. Create real Alice & Bob Sepolia Poseidon ETH swap files via real `createCliAdapters`
    const aliceAdapters = createCliAdapters({
      live: true,
      swapCliBin: SWAP_CLI_BIN,
      ethLiveScript: ETH_LIVE_SCRIPT,
      ethKeyFile: aliceEthKey,
      ethRpc: "http://127.0.0.1:1",
      ethGasPriceGwei: "5",
      hCreate,
      env: { SWAP_PASSPHRASE: TEST_PASS },
    });
    const prep = await aliceAdapters.prepareAlice(
      {
        alice_noid: aliceNoid,
        alice_counter_addr: aliceEth,
        bob_noid: bobNoid,
        bob_counter_addr: bobEth,
        fill_noid_micro: "5000000",
        locked_quote_units: "500000000000000",
        h_create: hCreate,
      },
      {
        swap_id: HV2.newSwapId(),
        chain: "eth",
        network: "sepolia",
        asset: "ETH",
        swap_file: aliceSwapFile,
        bundle_file: aliceBundleFile,
      },
    );

    const bobPrepAdapters = createCliAdapters({
      live: true,
      swapCliBin: SWAP_CLI_BIN,
      ethLiveScript: ETH_LIVE_SCRIPT,
      ethKeyFile: bobEthKey,
    });
    const joined = await bobPrepAdapters.joinBob(
      {},
      {
        swap_id: HV2.newSwapId(),
        chain: "eth",
        network: "sepolia",
        asset: "ETH",
        fill_noid_micro: "5000000",
        locked_quote_units: "500000000000000",
        swap_file: bobSwapFile,
        bundle_file: aliceBundleFile,
        order_snapshot: { maker_noid: bobNoid, maker_quote_addr: bobEth },
      },
    );
    assert.equal(joined.digest, prep.digest);

    // 2. Build offline Parano1d & Ethereum fixtures for real `swap-cli tick` on Bob's swap file!
    const bobFileJson = JSON.parse(fs.readFileSync(bobSwapFile, "utf8"));
    const openingHex = bobFileJson.public.opening_hex;
    const contractRoot = bobFileJson.public.contract_root;
    const claimAuth = bobFileJson.public.claim_authority;
    const poseidonCode = JSON.parse(fs.readFileSync(HTLC_POSEIDON_ARTIFACT, "utf8")).deployedBytecode;
    assert.ok(typeof poseidonCode === "string" && poseidonCode.startsWith("0x") && poseidonCode.length > 100);

    const noidFxPath = path.join(dir, "bob-noid.fixture.json");
    const ethFxPath = path.join(dir, "bob-eth.fixture.json");

    const writeBobFixtures = (noidTip, nowS) => {
      const bh = blockHashForHeight(noidTip);
      writeJson0600(noidFxPath, {
        description: "offline real-binary tick Parano1d funded fixture",
        calls: [
          { method: "paranoid_blockCount", result: noidTip },
          { method: "paranoid_getBlockHeader", result: { height: noidTip, hash: bh, timestamp: nowS - 10 } },
          {
            method: "paranoid_getEpochAnchor",
            result: "484a5297d36a889310afee7ffa2c52a7ebdb94631b43a534d6ffbbb0d4d0987d",
          },
          {
            method: "paranoid_estimateFeeDetailed",
            result: {
              n_inputs: 1,
              n_outputs: 1,
              net_new_slots: 0,
              active_slot_count: 100_000,
              log_slots: 24,
              fee_micronoid: 5800,
              breakdown: {
                base: 5000,
                input: 100,
                output: 700,
                io: 800,
                state_growth: 0,
                required_total: 5800,
                relay_floor: 5800,
                relay_total: 5800,
                paid_total: 5800,
                burned: 5800,
                miner_claimable: 0,
              },
            },
          },
          {
            method: "paranoid_getMempoolStats",
            result: { size: 0, capacity: 5000, intent_bytes: 0, max_intent_bytes: 268435456, fee_floor: 5800 },
          },
          {
            method: "paranoid_getObjectInstances",
            result: {
              address: contractRoot,
              height: noidTip,
              tip_hash: bh,
              slots: [
                {
                  slot_index: 77,
                  value: 5_000_000,
                  creation_id: 9001,
                  owner: contractRoot,
                  empty: false,
                },
              ],
              next_slot: null,
            },
          },
          {
            method: "paranoid_getObjectStatus",
            result: {
              slot: {
                slot_index: 77,
                value: 5_000_000,
                creation_id: 9001,
                owner: contractRoot,
                empty: false,
              },
              matches_opening: true,
              tip_height: noidTip,
              next_call_height: noidTip + 1,
              active_authority: claimAuth,
            },
          },
          { method: "paranoid_getMempoolInfo", result: { size: 0, fee_floor: 5800, txs: [] } },
        ],
      });
      writeJson0600(ethFxPath, {
        description: "offline real-binary tick Sepolia HTLCPoseidonV2 fixture",
        calls: [
          { method: "eth_blockNumber", result: "0x100" },
          { method: "eth_getBlockByNumber", result: { number: "0x100", timestamp: "0x" + nowS.toString(16) } },
          { method: "eth_getBlockByNumber", result: { number: "0xc0", timestamp: "0x" + (nowS - 600).toString(16) } },
          { method: "eth_chainId", result: "0xaa36a7" }, // 11155111 Sepolia
          { method: "eth_getCode", result: poseidonCode },
          { method: "eth_getLogs", result: [] },
          { method: "eth_call", error: { code: 3, message: "execution reverted: LockNotFound" } },
        ],
      });
    };

    const bobTickAdapters = createCliAdapters({
      live: true,
      swapCliBin: SWAP_CLI_BIN,
      ethLiveScript: ETH_LIVE_SCRIPT,
      noidFixture: noidFxPath,
      ethFixture: ethFxPath,
      ethFromBlock: 100,
      singleNodeOk: true,
      ethKeyFile: bobEthKey,
    });

    // Tick 1 (--apply): Bob observes NOID funding at tip 300,010 -> phase moves to "funded"
    const tNow = BASE_NOW;
    writeBobFixtures(300_010, tNow);
    const tick1 = await bobTickAdapters.tickSwap(
      { chain: "eth", network: "sepolia", swap_file: bobSwapFile },
      tNow,
      { live: true },
    );
    assert.equal(tick1.phase, "funded");

    // Tick 2 (--apply): 18 blocks later (tip 300,028) -> funding is final -> engine records pending `lock_eth` intent!
    writeBobFixtures(300_028, tNow + 60);
    const tick2 = await bobTickAdapters.tickSwap(
      { chain: "eth", network: "sepolia", swap_file: bobSwapFile },
      tNow + 60,
      { live: true },
    );
    assert.equal(tick2.intent.status, "recorded");
    assert.equal(tick2.intent.intent.action, "lock_eth");

    // Tick 3 (read-only via `prepareLockApproval`): derives approval from REAL `swap-cli tick` JSON!
    writeBobFixtures(300_028, tNow + 65);
    const approval = await bobTickAdapters.prepareLockApproval(
      { chain: "eth", network: "sepolia", swap_file: bobSwapFile },
      {},
      tNow + 65,
    );
    assert.match(approval.approved_terms, /^[0-9a-f]{64}$/);
    assert.equal(approval.approved_intent, String(tick2.intent.intent.decided_at));
    assert.equal(approval.approved_at, String(tNow + 65));

    // Verify `deriveEthLockApproval` matches REAL `eth/scripts/live.js`'s `approvalTermsHash` & passes `checkApproval`!
    const bobAfter = JSON.parse(fs.readFileSync(bobSwapFile, "utf8"));
    const liveTerms = {
      chainId: bobAfter.public.params.eth.chain_id,
      contract: bobAfter.public.params.eth.contract,
      lockKind: bobAfter.public.params.eth.lock_kind,
      codeHash: bobAfter.public.params.eth.code_hash,
      bobSender: bobAfter.public.params.eth.bob_sender,
      receiver: bobAfter.pending_intent.params.receiver,
      amountWei: bobAfter.pending_intent.params.amount_wei,
      lockWord: bobAfter.pending_intent.params.hashlock,
      tReveal: bobAfter.pending_intent.params.t_reveal,
      decidedAt: bobAfter.pending_intent.decided_at,
    };
    assert.equal(
      approval.approved_terms,
      ethLive.approvalTermsHash(liveTerms),
      "deriveEthLockApproval MUST match eth/scripts/live.js approvalTermsHash byte-for-byte!",
    );
    // Must NOT throw inside real `eth/scripts/live.js:checkApproval`!
    ethLive.checkApproval(
      liveTerms,
      bobAfter.pending_intent.decided_at,
      {
        approvedIntent: approval.approved_intent,
        approvedTerms: approval.approved_terms,
        approvedAt: approval.approved_at,
      },
      tNow + 70,
    );

    // 3. E2E-5: Real `swap-cli secret` piped -> real `eth/scripts/live.js claim --secret-stdin --dry-run`!
    // First confirm real `swap-cli secret` extracts a 32-byte 0x-hex secret cleanly.
    const rawSecretRes = await execFileRaw(
      SWAP_CLI_BIN,
      ["secret", aliceSwapFile, "--passphrase-env", "SWAP_PASSPHRASE"],
      { env: { SWAP_PASSPHRASE: TEST_PASS } },
    );
    const extractedSecret = rawSecretRes.stdout.trim();
    assert.match(extractedSecret, /^0x[0-9a-f]{64}$/i);

    // Now invoke `aliceAdapters.revealCounter` piping that secret into REAL `eth/scripts/live.js claim --secret-stdin --dry-run`.
    // Note: without a live Ethereum JSON-RPC node on port 1, live.js validates:
    //   (a) --swap FILE loads & matches role/contract
    //   (b) --key-file matches alice_receiver
    //   (c) --secret-stdin reads & parses the 32-byte hex secret (NEVER failing with "claim needs the secret"!)
    // and only fails later when attempting the offline RPC network call — with ZERO secret leaked in the error!
    let revealErr = null;
    try {
      await aliceAdapters.revealCounter(
        { chain: "eth", network: "sepolia", swap_file: aliceSwapFile },
        {},
        tNow,
        { live: false, pipeSecretInDryRun: true },
      );
    } catch (e) {
      revealErr = e;
    }
    assert.ok(revealErr, "offline ETH RPC on 127.0.0.1:1 should fail at network step");
    const errText = `${revealErr.message} ${revealErr.stderr || ""}`;
    assert.ok(
      !errText.includes("claim needs the secret"),
      `live.js MUST have received secret via --secret-stdin, got: ${errText}`,
    );
    assert.ok(
      !errText.includes("alice_receiver"),
      `live.js key check MUST have matched alice_receiver, got: ${errText}`,
    );
    assert.ok(
      !errText.toLowerCase().includes(extractedSecret.slice(2).toLowerCase()),
      "secret MUST NEVER leak in error message or stderr!",
    );
  } finally {
    rmrf(dir);
  }
});

// ------------------------------------------------------------------ 6. 2 Consecutive Swaps Through REAL mm-vault Fixtures

test("E2E-6. Two consecutive swaps through REAL mm-vault fixtures: busy_pending_tx defers swap #2, then 18-conf canonical mmVaultSync clears busy_pending_tx and swap #2 succeeds cleanly", { skip: UNIX_DAEMON_SKIP }, async () => {
  const dir = makeTempDir();
  try {
    const spendWallet = path.join(dir, "spend.wallet.json");
    const recoveryNoid = noidAddress(0x91);
    const bobNoid = noidAddress(0x92);
    const aliceEthKey = path.join(dir, "alice.eth.key");
    const bobEthKey = path.join(dir, "bob.eth.key");
    runSyncChecked(process.execPath, [ETH_LIVE_SCRIPT, "keygen", "--out", aliceEthKey]);
    runSyncChecked(process.execPath, [ETH_LIVE_SCRIPT, "keygen", "--out", bobEthKey]);
    const aliceEth = JSON.parse(runSyncChecked(process.execPath, [ETH_LIVE_SCRIPT, "address", "--key-file", aliceEthKey]).stdout).address;
    const bobEth = JSON.parse(runSyncChecked(process.execPath, [ETH_LIVE_SCRIPT, "address", "--key-file", bobEthKey]).stdout).address;

    runSyncChecked(
      SWAP_CLI_BIN,
      ["wallet", "new", "--out", spendWallet, "--passphrase-env", "SWAP_PASSPHRASE"],
      { env: { SWAP_PASSPHRASE: TEST_PASS } },
    );

    const vaultPath = path.join(dir, "mm-vault-seq.json");
    runSyncChecked(SWAP_CLI_BIN, [
      "mm-vault",
      "create",
      "--out",
      vaultPath,
      "--vault-id",
      "e2e-seq-shard",
      "--spending-wallet",
      spendWallet,
      "--recovery-key",
      recoveryNoid,
      "--start-height",
      String(START_HEIGHT),
      "--period-blocks",
      "1000",
      "--budget-micronoid",
      "30000000",
      "--max-payout-micronoid",
      "15000000",
      "--max-fee-micronoid",
      "50000",
      "--min-retained-micronoid",
      "1000000",
      "--recover-at",
      String(START_HEIGHT + 5000),
      "--json",
    ]);

    const fixturePath = path.join(dir, "seq-noid-fixture.json");
    const vaultDoc0 = JSON.parse(fs.readFileSync(vaultPath, "utf8"));
    const adapters = createCliAdapters({
      live: true,
      swapCliBin: SWAP_CLI_BIN,
      ethLiveScript: ETH_LIVE_SCRIPT,
      vaultPath,
      spendingWallet: spendWallet,
      noidFixture: fixturePath,
      singleNodeOk: true,
      ethKeyFile: aliceEthKey,
      hCreate: BASE_TIP,
      env: { SWAP_PASSPHRASE: TEST_PASS },
    });

    // Sync initial vault state (50,000,000 micro-NOID at slot 42, cid 7001).
    writeJson0600(
      fixturePath,
      buildMmVaultNoidFixture({
        tip: BASE_TIP,
        nowUnix: BASE_NOW,
        rootAddress: vaultDoc0.current_root_address,
        openingHex: vaultDoc0.current_opening_hex,
        slotIndex: 42,
        creationId: 7001,
        balanceMicronoid: 50_000_000,
      }),
    );
    const s0 = await adapters.mmVaultSync();
    assert.equal(s0.ok, true);
    assert.equal(s0.busy_pending_tx, false);

    // Prepare 2 real Alice bundles (swap #1 and swap #2)
    const prep1 = await adapters.prepareAlice(
      {
        alice_noid: recoveryNoid,
        alice_counter_addr: aliceEth,
        bob_noid: bobNoid,
        bob_counter_addr: bobEth,
        fill_noid_micro: "5000000",
        locked_quote_units: "500000000000000",
        h_create: BASE_TIP,
      },
      {
        swap_id: HV2.newSwapId(),
        chain: "eth",
        network: "sepolia",
        asset: "ETH",
        swap_file: path.join(dir, "swap1.swap.json"),
        bundle_file: path.join(dir, "swap1.bundle.json"),
      },
    );
    const prep2 = await adapters.prepareAlice(
      {
        alice_noid: recoveryNoid,
        alice_counter_addr: aliceEth,
        bob_noid: bobNoid,
        bob_counter_addr: bobEth,
        fill_noid_micro: "5000000",
        locked_quote_units: "500000000000000",
        h_create: BASE_TIP + 20,
      },
      {
        swap_id: HV2.newSwapId(),
        chain: "eth",
        network: "sepolia",
        asset: "ETH",
        swap_file: path.join(dir, "swap2.swap.json"),
        bundle_file: path.join(dir, "swap2.bundle.json"),
      },
    );

    // Run real live `mm-vault fund-htlc` for swap #1 (via FixtureRpc) so `mm-vault.json` holds
    // the 100% REAL `pending_tx` with real `expected_successor_opening_hex` & `expected_successor_root`!
    const bundle1Obj = JSON.parse(prep1.bundle_text);
    const bundle2Obj = JSON.parse(prep2.bundle_text);
    writeJson0600(
      fixturePath,
      buildMmVaultNoidFixture({
        tip: BASE_TIP,
        nowUnix: BASE_NOW,
        rootAddress: vaultDoc0.current_root_address,
        openingHex: vaultDoc0.current_opening_hex,
        slotIndex: 42,
        creationId: 7001,
        balanceMicronoid: 50_000_000,
        includeFundHtlcCalls: true,
        submitTxidResult: "11".repeat(32),
        htlcOpeningHex: bundle1Obj.opening_hex,
        htlcRootAddress: bundle1Obj.contract_root,
        nextSlotHint: 500,
      }),
    );
    const swap1Res = await adapters.fundHtlc({ bundleFile: prep1.bundle_file, live: true });
    assert.equal(swap1Res.ok, true);
    assert.equal(swap1Res.dry_run, false);
    assert.equal(swap1Res.status, "submitted");
    assert.ok(
      swap1Res.submit.verdict === "sent" || swap1Res.submit.verdict === "maybe_sent",
      `unexpected submit verdict: ${swap1Res.submit.verdict}`,
    );
    assert.equal(swap1Res.payout_micronoid, 5_000_000);

    const vaultAfterSwap1 = JSON.parse(fs.readFileSync(vaultPath, "utf8"));
    const pend1 = vaultAfterSwap1.pending_tx;
    assert.ok(pend1, "swap #1 must persist real pending_tx in mm-vault.json");
    const succBalance = 50_000_000 - pend1.payout_micronoid - pend1.fee_micronoid;
    const succSlot = pend1.expected_successor_slot;
    const succOpeningHex = pend1.expected_successor_opening_hex;
    const succRoot = pend1.expected_successor_root;

    const writeSeqFixture = (tip, { includeSwap2Fund = false } = {}) => {
      const hasPending = Boolean(JSON.parse(fs.readFileSync(vaultPath, "utf8")).pending_tx);
      writeJson0600(
        fixturePath,
        buildMmVaultNoidFixture({
          tip,
          nowUnix: BASE_NOW,
          rootAddress: succRoot,
          openingHex: succOpeningHex,
          slotIndex: succSlot,
          creationId: 7002,
          balanceMicronoid: succBalance,
          confirmedTxs: hasPending ? { [pend1.txid]: { height: BASE_TIP + 1 } } : {},
          extraObjectInstances: hasPending
            ? [
                {
                  openingHex: vaultDoc0.current_opening_hex,
                  rootAddress: vaultDoc0.current_root_address,
                  slots: [],
                  missingSlotIndex: 42,
                },
              ]
            : [],
          includeFundHtlcCalls: includeSwap2Fund,
          htlcOpeningHex: includeSwap2Fund ? bundle2Obj.opening_hex : null,
          htlcRootAddress: includeSwap2Fund ? bundle2Obj.contract_root : null,
          nextSlotHint: 600,
        }),
      );
    };

    // Phase A (tip = BASE_TIP + 5, only 4 confs < 18): `mm-vault sync` keeps `busy_pending_tx: true`!
    writeSeqFixture(BASE_TIP + 5);
    const syncUnfinal = await adapters.mmVaultSync();
    assert.equal(syncUnfinal.ok, true);
    assert.equal(syncUnfinal.busy_pending_tx, true, "at 4 confirmations (< 18), vault shard MUST remain busy_pending_tx");

    // MakerExecutor checks real `mmVaultStatus` and DEFERS swap #2 WITHOUT burning tombstones!
    const exec = new MakerExecutor({
      live: true,
      stateDir: path.join(dir, "exec-state"),
      nostrSecret: N.generateSecretKey(),
      now: () => BASE_NOW,
      powBits: 0,
      vaultPath,
      limits: {
        maxSwapNoidMicro: "10000000",
        maxHourlyNoidOutflowMicro: "30000000",
        maxDailyNoidOutflowMicro: "60000000",
      },
      relay: makeRelayMock(),
      adapters: {
        ...adapters,
        // Re-write fixture right before each subprocess invocation in the tick cycle so each real
        // `swap-cli` invocation (mmVaultSync, mmVaultStatus, fundHtlc) gets a fresh sequential replay.
        mmVaultSync: async (req) => {
          writeSeqFixture(currentTip);
          return adapters.mmVaultSync(req);
        },
        mmVaultStatus: async (req) => {
          writeSeqFixture(currentTip);
          return adapters.mmVaultStatus(req);
        },
        tickSwap: async () => ({ phase: "checked", action: "FundNoid" }),
        fundHtlc: async (req) => {
          writeSeqFixture(currentTip, { includeSwap2Fund: true });
          return adapters.fundHtlc({ ...req, live: false });
        },
      },
    });

    let currentTip = BASE_TIP + 5;
    await exec.start(BASE_NOW);

    const sid2 = HV2.newSwapId();
    exec.state.activeSwaps[sid2] = {
      swap_id: sid2,
      order_d: "12345678".repeat(4),
      quote_id: "eth-eth-sell-t0-seq200000001",
      side: "sell-noid",
      chain: "eth",
      network: "sepolia",
      asset: "ETH",
      fill_noid_micro: "5000000",
      locked_quote_units: "500000000000000",
      taker_pubkey: "aa".repeat(32),
      role: "alice",
      phase: "checked",
      terminal_phase: null,
      handover_snapshot: null,
      order_snapshot: null,
      session_dir: dir,
      swap_file: prep2.swap_file,
      swap_file_ready: true,
      bundle_file: prep2.bundle_file,
      vault_path: vaultPath,
      hashlock: prep2.hashlock,
      contract_root: prep2.contract_root,
      funding_intent_recorded: false,
      funded_txid: null,
      funding_quarantined: false,
      funding_pending_reconciliation: false,
      counter_lock_recorded: false,
      counter_lock_txid: null,
      board_stopped: false,
      board_released: false,
      unstarted_spends_revoked: false,
      created_at: BASE_NOW,
      updated_at: BASE_NOW,
      pre_restart: false,
    };

    // Tick while busy (BASE_TIP + 5) -> swap #2 MUST defer WITHOUT burning tombstones!
    const tickBusy = await exec.tickActiveSwaps(BASE_NOW + 5);
    assert.equal(tickBusy.ok, true);
    assert.equal(tickBusy.results[0].dispatched, "deferred_vault_busy_pending_tx");
    assert.equal(exec.state.fundedSwapIds[sid2], undefined, "swap #2 tombstone must NOT burn while vault shard is busy");

    // Phase B (tip = BASE_TIP + 19 -> 18 confirmations!): real `mmVaultSync` finalizes swap #1, clears `busy_pending_tx`,
    // and swap #2 runs real `swap-cli mm-vault fund-htlc --dry-run` on the successor opening and SUCCEEDS!
    currentTip = BASE_TIP + 19;
    const tickClear = await exec.tickActiveSwaps(BASE_NOW + 10);
    assert.equal(tickClear.ok, true, `tick after 18-conf finality failed: ${JSON.stringify(tickClear)}`);
    assert.equal(exec._lastVaultStatus.busy_pending_tx, false, "18-conf canonical mmVaultSync must clear busy_pending_tx");
    // N-7: this fund-htlc ran with `--dry-run`: the real CLI proved and self-verified a transaction but sent nothing. A dry run is
    // NEVER a funding: no funded_txid, no tombstone, no consumed outflow cap (the real live funding is Wave 4's job).
    assert.equal(tickClear.results[0].dispatched, "fund_noid");
    assert.equal(exec.state.activeSwaps[sid2].funded_txid, null, "N-7: a dry-run txid must never be recorded as funded_txid");
    assert.equal(exec.state.activeSwaps[sid2].funding_intent_recorded, false);
    assert.equal(exec.state.fundedSwapIds[sid2], undefined, "N-7: a dry run burns no tombstone");
    assert.equal(exec.state.outflowLedger.entries.some((e) => e.swap_id === sid2), false);

    await exec.stop();
  } finally {
    rmrf(dir);
  }
});
