"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const sol = require("../../../sol/src/index");
const solAutopilot = require("../lib/sol-autopilot");

const {
  createSolAutopilot,
  computeSolTermsDigest,
  requiredSolStatements,
  expectedSolTypedAmount,
} = solAutopilot;

const {
  DEVNET_USDC_MINT_B58,
  MAINNET_USDC_MINT_B58,
  NATIVE_SOL_MINT_B58,
  SYSTEM_PROGRAM_ID_B58,
  encodePubkey,
  findProgramAddressSync,
  keypairFromSeed,
} = sol;

const BOB_KP = keypairFromSeed(Buffer.alloc(32, 0x51));
const ALICE_KP = keypairFromSeed(Buffer.alloc(32, 0x52));
const PROG_KP = keypairFromSeed(Buffer.alloc(32, 0x53));
const PAYOUT_BOB_KP = keypairFromSeed(Buffer.alloc(32, 0x54));
const PAYOUT_ALICE_KP = keypairFromSeed(Buffer.alloc(32, 0x55));

const BOB_B58 = encodePubkey(BOB_KP.publicKey32);
const ALICE_B58 = encodePubkey(ALICE_KP.publicKey32);
const PROG_B58 = encodePubkey(PROG_KP.publicKey32);
const PAYOUT_BOB_B58 = encodePubkey(PAYOUT_BOB_KP.publicKey32);
const PAYOUT_ALICE_B58 = encodePubkey(PAYOUT_ALICE_KP.publicKey32);
const OFF_CURVE_PDA_B58 = encodePubkey(
  findProgramAddressSync([Buffer.from("off-curve-seed")], PROG_KP.publicKey32).pubkey
);

function makeEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-sol-ap-test-"));
  const solDir = path.join(root, "sol");
  fs.mkdirSync(solDir, { mode: 0o700 });
  const liveJsPath = path.join(root, "live.js");
  fs.writeFileSync(liveJsPath, '"use strict";\n// pinned test live.js v1\n', { mode: 0o600 });
  return {
    root,
    solDir,
    liveJsPath,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function makeSwap(overrides = {}) {
  const role = overrides.role || "bob";
  const asset = overrides.asset || "usdc";
  const profile = overrides.profile || "sol-devnet";
  const cluster = profile === "sol-mainnet" ? "mainnet-beta" : "devnet";
  const mint =
    asset === "sol"
      ? NATIVE_SOL_MINT_B58
      : profile === "sol-mainnet"
        ? MAINNET_USDC_MINT_B58
        : DEVNET_USDC_MINT_B58;
  const phase = overrides.phase || "created";
  const terminal = new Set(["settled", "refunded", "aborted", "lost"]).has(phase);
  const nowSec = Math.floor(Date.now() / 1000);
  const defaultVerdict =
    overrides.lastVerdict !== undefined
      ? overrides.lastVerdict
      : role === "bob" && phase === "noid_funded" && overrides.noidFundedFinal === true
        ? {
            action: "lock_sol",
            reason: null,
            blockers: [],
            noidTip: 1050,
            solTime: nowSec,
            checkedAt: nowSec,
            fresh: true,
          }
        : null;
  return {
    id: overrides.id || "swap-001",
    role,
    phase,
    isTerminal: terminal,
    profile,
    cluster,
    asset,
    symbol: asset.toUpperCase(),
    decimals: asset === "sol" ? 9 : 6,
    isNative: asset === "sol",
    mint,
    programId: PROG_B58,
    aliceReceiver: ALICE_B58,
    bobSender: BOB_B58,
    aliceNoid: "o1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq234567",
    bobNoid: "o1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq765432",
    amountMicronoid: "50000000", // 50 NOID
    solAmountUnits: asset === "sol" ? "500000000" : "100000000", // 0.5 SOL or 100 USDC
    hashlock: "11".repeat(32),
    contractRoot: "o1myesz750uxepkx3hfekln7pp7h0f7prn2lu5taswn940g3mws0yqedcswg",
    lockByHeight: 1100,
    deadlineHeight: 1500,
    noidFundedFinal: false,
    lastVerdict: defaultVerdict,
    clientRSelftestPassed: false,
    hasRevealedSecret: false,
    hasSolKey: true,
    solKeyPubkey: role === "bob" ? BOB_B58 : ALICE_B58,
    mainnetBlocked: false,
    ...overrides,
  };
}

function defaultRpcCfg(overrides = {}) {
  return {
    noidRpc: "http://127.0.0.1:18443",
    noidRpc2: "http://127.0.0.1:18444",
    noidRpc2IsRemote: false,
    solRpc: "https://rpc-a.solana.mock",
    solRpc2: "https://rpc-b.solana.mock",
    solRpc2IsRemote: true,
    allowSingleRpc: false,
    allowPlainHttp: false,
    mainnetBlocked: false,
    noidWalletConfigured: true,
    ...overrides,
  };
}

function allStatementsFor(swap, opts) {
  const out = {};
  for (const s of requiredSolStatements(swap, opts)) out[s.id] = true;
  return out;
}

// ================================================================== 1. Background Watcher

test("01. Background watcher ticks unarmed swaps with 10s cooldown, zero startup spam, and fires exact transition notifications", async () => {
  const env = makeEnv();
  try {
    const swaps = new Map([
      ["bob-watch", makeSwap({ id: "bob-watch", role: "bob", phase: "created" })],
      ["alice-watch", makeSwap({ id: "alice-watch", role: "alice", phase: "noid_funded", noidFundedFinal: true })],
      ["done-old", makeSwap({ id: "done-old", role: "bob", phase: "settled" })],
    ]);

    let nowMs = 1_700_000_000_000;
    const ticks = [];
    const notices = [];
    const scriptedPhase = new Map();

    const ap = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      listSwaps: () => Array.from(swaps.values()),
      readSwap: (id) => swaps.get(id),
      getRpcConfig: () => defaultRpcCfg(),
      runTick: async (swap) => {
        ticks.push({ id: swap.id, at: nowMs });
        const next = scriptedPhase.get(swap.id);
        if (next) {
          swaps.set(swap.id, { ...swaps.get(swap.id), ...next });
          scriptedPhase.delete(swap.id);
        }
        return { ok: true, swap: swaps.get(swap.id) };
      },
      notify: (kind, swapId) => notices.push({ kind, swapId }),
      now: () => nowMs,
      intervalMs: 10_000,
    });

    // Pass 1: initial startup pass — NO phase change -> ZERO notifications (zero startup spam!)
    await ap.stepAll();
    assert.deepEqual(notices, []);
    assert.deepEqual(
      ticks.map((t) => t.id),
      ["bob-watch", "alice-watch"],
      "terminal swap must not be ticked"
    );

    // Cooldown check: calling stepAll 3s later skips runTick!
    nowMs += 3_000;
    await ap.stepAll();
    assert.equal(ticks.length, 2, "must respect 10s per-swap tick cooldown");

    // Advance 10s -> Bob created -> noid_funded => counterparty_funded; Alice noid_funded -> sol_locked => counterparty_locked
    nowMs += 10_000;
    scriptedPhase.set("bob-watch", { phase: "noid_funded", noidFundedFinal: true });
    scriptedPhase.set("alice-watch", { phase: "sol_locked" });
    await ap.stepAll();
    assert.deepEqual(notices, [
      { kind: "counterparty_funded", swapId: "sol:bob-watch" },
      { kind: "counterparty_locked", swapId: "sol:alice-watch" },
    ]);

    // Advance 10s -> Bob sol_locked -> sol_claimed => secret_revealed
    nowMs += 10_000;
    swaps.set("bob-watch", { ...swaps.get("bob-watch"), phase: "sol_locked" });
    await ap.stepSwap("bob-watch"); // syncs phase silently (bob locking isn't a counterparty alert)
    nowMs += 10_000;
    scriptedPhase.set("bob-watch", { phase: "sol_claimed", hasRevealedSecret: true });
    await ap.stepSwap("bob-watch");
    assert.deepEqual(notices[notices.length - 1], { kind: "secret_revealed", swapId: "sol:bob-watch" });

    // Advance 10s -> Bob settled & Alice refunded => done for both
    nowMs += 10_000;
    scriptedPhase.set("bob-watch", { phase: "settled", isTerminal: true });
    scriptedPhase.set("alice-watch", { phase: "refunded", isTerminal: true });
    await ap.stepAll();
    assert.deepEqual(notices.slice(-2), [
      { kind: "done", swapId: "sol:bob-watch" },
      { kind: "done", swapId: "sol:alice-watch" },
    ]);
  } finally {
    env.cleanup();
  }
});

// ================================================================== 2. arm() Validation & File Hygiene

test("02. arm() rejects missing statements, wrong typed amount, self-sweep, invalid/off-curve sweepTo, and symlinks; persists mode 0600", () => {
  const env = makeEnv();
  try {
    const bobUsdc = makeSwap({ id: "bob-usdc", role: "bob", asset: "usdc" });
    const aliceSol = makeSwap({ id: "alice-sol", role: "alice", asset: "sol" });
    const swaps = new Map([
      [bobUsdc.id, bobUsdc],
      [aliceSol.id, aliceSol],
    ]);

    const ap = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      readSwap: (id) => swaps.get(id),
    });

    // Required statements include spl_freeze_risk ONLY for USDC/USDT
    assert.deepEqual(
      requiredSolStatements(aliceSol).map((s) => s.id),
      ["stay_on", "no_manual_steps"]
    );
    assert.deepEqual(
      requiredSolStatements(bobUsdc).map((s) => s.id),
      ["stay_on", "no_manual_steps", "spl_freeze_risk"]
    );
    assert.match(requiredSolStatements(bobUsdc)[2].text, /USDC/);

    // Expected typed amount strings
    assert.equal(expectedSolTypedAmount(bobUsdc).text, "100 USDC");
    assert.equal(expectedSolTypedAmount(aliceSol).text, "50 NOID");

    // Rejects missing spl_freeze_risk on USDC
    assert.throws(
      () =>
        ap.arm({
          swapId: "bob-usdc",
          statements: { stay_on: true, no_manual_steps: true },
          typedAmount: "100 USDC",
        }),
      /spl_freeze_risk/
    );

    // Rejects wrong typed amount / wrong unit
    assert.throws(
      () =>
        ap.arm({
          swapId: "bob-usdc",
          statements: allStatementsFor(bobUsdc),
          typedAmount: "99 USDC",
        }),
      /100 USDC/
    );
    assert.throws(
      () =>
        ap.arm({
          swapId: "bob-usdc",
          statements: allStatementsFor(bobUsdc),
          typedAmount: "100 SOL",
        }),
      /100 USDC/
    );
    assert.throws(
      () =>
        ap.arm({
          swapId: "alice-sol",
          statements: allStatementsFor(aliceSol),
          typedAmount: "0.5 SOL",
        }),
      /50 NOID/
    );

    // Rejects self-sweep, invalid Base58, off-curve PDA, reserved SystemProgram
    assert.throws(
      () =>
        ap.arm({
          swapId: "bob-usdc",
          statements: allStatementsFor(bobUsdc),
          typedAmount: "100 USDC",
          autoSweep: true,
          sweepTo: BOB_B58,
        }),
      /self-sweep/i
    );
    assert.throws(
      () =>
        ap.arm({
          swapId: "bob-usdc",
          statements: allStatementsFor(bobUsdc),
          typedAmount: "100 USDC",
          autoSweep: true,
          sweepTo: "not-valid-base58!!!",
        }),
      /Invalid sweepTo/i
    );
    assert.throws(
      () =>
        ap.arm({
          swapId: "bob-usdc",
          statements: allStatementsFor(bobUsdc),
          typedAmount: "100 USDC",
          autoSweep: true,
          sweepTo: OFF_CURVE_PDA_B58,
        }),
      /on-curve Ed25519/i
    );
    assert.throws(
      () =>
        ap.arm({
          swapId: "bob-usdc",
          statements: allStatementsFor(bobUsdc),
          typedAmount: "100 USDC",
          autoSweep: true,
          sweepTo: SYSTEM_PROGRAM_ID_B58,
        }),
      /reserved|zero address/i
    );

    // Valid arm succeeds, writes mode 0600 file with zero secrets
    const st = ap.arm({
      swapId: "bob-usdc",
      statements: allStatementsFor(bobUsdc),
      typedAmount: "100.00 usdc",
      autoSweep: true,
      sweepTo: PAYOUT_BOB_B58,
    });
    assert.equal(st.armed, true);
    assert.equal(st.valid, true);
    assert.equal(st.invalid_reason, null);
    assert.equal(st.auto_sweep, true);
    assert.equal(st.sweep_to, PAYOUT_BOB_B58);
    assert.equal(st.expected_typed, "100 USDC");

    const approvalFile = path.join(env.solDir, "bob-usdc.sol.autopilot.json");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(approvalFile).mode & 0o777, 0o600);
    }

    // Symlink refusal on approval file!
    const decoy = path.join(env.root, "decoy.json");
    fs.writeFileSync(decoy, "{}", { mode: 0o600 });
    fs.symlinkSync(decoy, path.join(env.solDir, "alice-sol.sol.autopilot.json"));
    assert.throws(
      () =>
        ap.arm({
          swapId: "alice-sol",
          statements: allStatementsFor(aliceSol),
          typedAmount: "50 NOID",
        }),
      /symlink/i
    );
    const symStatus = ap.status("alice-sol");
    assert.equal(symStatus.armed, false);
    assert.equal(symStatus.valid, false);
    assert.match(symStatus.invalid_reason, /symlink/i);
  } finally {
    env.cleanup();
  }
});

// ================================================================== 3. terms_sha256 Tamper Invalidation

test("03. terms_sha256 tamper invalidation: mutating swap terms OR mutating sol/scripts/live.js immediately invalidates & disarms", async () => {
  const env = makeEnv();
  try {
    let swap = makeSwap({
      id: "tamper-bob",
      role: "bob",
      asset: "sol",
      phase: "noid_funded",
      noidFundedFinal: true,
      clientRSelftestPassed: true,
    });
    const actionsCalled = [];

    const ap = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      readSwap: () => swap,
      getRpcConfig: () => defaultRpcCfg(),
      runDepositPlan: async () => ({ ready: true, escrow_already_locked: false }),
      runAction: async (_s, action, _rpc, extra) => {
        actionsCalled.push({ action, send: extra.send });
        return { ok: true, sent: extra.send };
      },
    });

    const d1 = computeSolTermsDigest(swap, { liveJsPath: env.liveJsPath });
    assert.match(d1, /^[0-9a-f]{64}$/);

    ap.arm({
      swapId: "tamper-bob",
      statements: allStatementsFor(swap),
      typedAmount: "0.5 SOL",
    });
    assert.equal(ap.status("tamper-bob").armed, true);
    assert.equal(ap.status("tamper-bob").valid, true);

    // 3a. Tamper with swap terms (change amount!)
    swap = { ...swap, solAmountUnits: "500000001" };
    const stTamperedSwap = ap.status("tamper-bob");
    assert.equal(stTamperedSwap.armed, false);
    assert.equal(stTamperedSwap.valid, false);
    assert.match(stTamperedSwap.invalid_reason, /Swap terms changed/i);

    const stepRes1 = await ap.stepSwap("tamper-bob");
    assert.equal(stepRes1.action, "disarmed_tamper");
    assert.equal(actionsCalled.length, 0, "MUST NEVER execute action after swap term tamper");

    // Restore swap, re-arm, then tamper with live.js bytes!
    swap = { ...swap, solAmountUnits: "500000000" };
    ap.arm({
      swapId: "tamper-bob",
      statements: allStatementsFor(swap),
      typedAmount: "0.5 SOL",
    });
    assert.equal(ap.status("tamper-bob").armed, true);

    fs.writeFileSync(env.liveJsPath, '"use strict";\n// tampered live.js v2!\n', { mode: 0o600 });
    const stTamperedLive = ap.status("tamper-bob");
    assert.equal(stTamperedLive.armed, false);
    assert.equal(stTamperedLive.valid, false);
    assert.match(stTamperedLive.invalid_reason, /live\.js changed/i);

    const stepRes2 = await ap.stepSwap("tamper-bob");
    assert.equal(stepRes2.action, "disarmed_tamper");
    assert.equal(actionsCalled.length, 0, "MUST NEVER execute action after live.js tamper");
  } finally {
    env.cleanup();
  }
});

// ================================================================== 4. Full Automated Happy Paths

test("04. Full Bob USDC walkthrough: selftest -> waiting_deposit -> lock -> secret_revealed -> claim_noid -> auto-sweep USDC -> auto-sweep SOL -> swept_done", async () => {
  const env = makeEnv();
  try {
    let nowMs = 1_700_000_000_000;
    let swap = makeSwap({ id: "bob-full", role: "bob", asset: "usdc", phase: "created" });
    let planState = { ready: false, token_balance_units: "0", sol_balance_lamports: "0", escrow_already_locked: false };
    const events = [];
    const notices = [];
    let tickHook = () => {};

    const ap = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      listSwaps: () => [swap],
      readSwap: () => swap,
      getRpcConfig: () => defaultRpcCfg({ noidWalletConfigured: true }),
      runTick: async () => {
        events.push("tick");
        tickHook();
        const kind = swap.phase === "noid_funded" && swap.noidFundedFinal ? "lock_sol" : "wait";
        return { ok: true, swap, tick: { action: { kind }, noid_tip: 1050 } };
      },
      runSelftest: async () => {
        events.push("selftest");
        swap = { ...swap, clientRSelftestPassed: true };
        return { ok: true };
      },
      runDepositPlan: async () => {
        events.push("deposit-plan");
        return planState;
      },
      runAction: async (_s, action, _rpc, extra) => {
        events.push(`${action}:${extra.send ? "send" : "dry"}`);
        return { ok: true, sent: extra.send, confirmed: extra.send };
      },
      runSweep: async (_s, asset, to, _rpc, extra) => {
        assert.equal(to, PAYOUT_BOB_B58, "sweep MUST strictly use approval-pinned sweep_to");
        if (asset !== "sol") assert.equal(extra.closeAta, true, "SPL sweep MUST close ATA");
        events.push(`sweep:${asset}:${extra.send ? "send" : "dry"}`);
        return { ok: true, sent: extra.send, confirmed: extra.send };
      },
      notify: (kind, swapId) => notices.push({ kind, swapId }),
      now: () => nowMs,
      intervalMs: 10_000,
    });

    ap.arm({
      swapId: "bob-full",
      statements: allStatementsFor(swap),
      typedAmount: "100 USDC",
      autoSweep: true,
      sweepTo: PAYOUT_BOB_B58,
    });

    // Tick 1: selftest (NEVER skipped even if phase advances!)
    let r = await ap.stepAll();
    assert.equal(r[0].action, "selftest");
    assert.equal(ap.status("bob-full").last_step, "selftest");

    // Tick 2: Alice funds NOID (final) -> counterparty_funded notify + deposit not ready => waiting_deposit
    nowMs += 10_000;
    tickHook = () => {
      const checkedAt = Math.floor(nowMs / 1000);
      swap = {
        ...swap,
        phase: "noid_funded",
        noidFundedFinal: true,
        lastVerdict: {
          action: "lock_sol",
          reason: null,
          blockers: [],
          noidTip: 1050,
          solTime: checkedAt,
          checkedAt,
          fresh: true,
        },
      };
    };
    r = await ap.stepAll();
    assert.equal(r[0].action, "waiting_deposit");
    assert.equal(ap.status("bob-full").last_step, "waiting_deposit");
    assert.equal(ap.status("bob-full").needs_you, false, "waiting_deposit must NOT latch needs_you");
    assert.deepEqual(notices, [{ kind: "counterparty_funded", swapId: "sol:bob-full" }]);

    // Tick 3: Deposit arrives -> lock dry-run THEN send
    nowMs += 10_000;
    tickHook = () => {};
    planState = { ready: true, token_balance_units: "100000000", sol_balance_lamports: "6000000", escrow_already_locked: false };
    r = await ap.stepAll();
    assert.equal(r[0].action, "lock");
    assert.equal(ap.status("bob-full").last_step, "lock");
    assert.deepEqual(events.slice(-2), ["lock:dry", "lock:send"]);

    // Guard check: immediate re-step before tick advances phase MUST NOT double-send lock!
    const dupRes = await ap.stepSwap("bob-full");
    assert.equal(dupRes.action, "waiting_confirmation");
    assert.equal(events.filter((e) => e === "lock:send").length, 1);

    // Tick 4: On-chain moves to sol_locked -> wait
    nowMs += 10_000;
    tickHook = () => {
      swap = { ...swap, phase: "sol_locked" };
    };
    r = await ap.stepAll();
    assert.equal(r[0].action, "wait");

    // Tick 5: Alice claims on Solana -> secret_revealed notify + claim_noid dry-run THEN send
    nowMs += 10_000;
    tickHook = () => {
      swap = { ...swap, phase: "sol_claimed", hasRevealedSecret: true };
    };
    r = await ap.stepAll();
    assert.equal(r[0].action, "claim_noid");
    assert.deepEqual(events.slice(-2), ["claim_noid:dry", "claim_noid:send"]);
    assert.deepEqual(notices[notices.length - 1], { kind: "secret_revealed", swapId: "sol:bob-full" });

    // Tick 6: Settled -> done notify + auto-sweep USDC FIRST (strictly NOT SOL yet!)
    nowMs += 10_000;
    tickHook = () => {
      swap = { ...swap, phase: "settled", isTerminal: true };
    };
    planState = { ready: true, token_balance_units: "5000000", sol_balance_lamports: "3000000" };
    r = await ap.stepAll();
    assert.equal(r[0].action, "sweep_spl");
    assert.equal(ap.status("bob-full").last_step, "sweep_spl");
    assert.equal(ap.status("bob-full").armed, true, "remains armed for SOL sweep on next tick");
    assert.deepEqual(events.slice(-2), ["sweep:usdc:dry", "sweep:usdc:send"]);
    assert.deepEqual(notices[notices.length - 1], { kind: "done", swapId: "sol:bob-full" });

    // Tick 7: Token balance is now 0 -> sweeps remaining SOL -> disarms cleanly with last_step: "swept_done"
    nowMs += 10_000;
    planState = { ready: true, token_balance_units: "0", sol_balance_lamports: "5039280" };
    r = await ap.stepAll();
    assert.equal(r[0].action, "swept_done");
    assert.deepEqual(events.slice(-2), ["sweep:sol:dry", "sweep:sol:send"]);

    const finalSt = ap.status("bob-full");
    assert.equal(finalSt.armed, false);
    assert.equal(finalSt.last_step, "swept_done");
    assert.equal(finalSt.needs_you, false);
  } finally {
    env.cleanup();
  }
});

test("05. Full Alice USDC walkthrough: lock_seen -> claim -> auto-sweep USDC -> auto-sweep SOL -> swept_done", async () => {
  const env = makeEnv();
  try {
    let nowMs = 1_700_000_000_000;
    let swap = makeSwap({ id: "alice-full", role: "alice", asset: "usdc", phase: "noid_funded", noidFundedFinal: true });
    let planState = { token_balance_units: "100000000", sol_balance_lamports: "2000000" };
    const events = [];
    const notices = [];
    let tickHook = () => {};

    const ap = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      listSwaps: () => [swap],
      readSwap: () => swap,
      getRpcConfig: () => defaultRpcCfg(),
      runTick: async () => {
        tickHook();
        return { ok: true, swap };
      },
      runDepositPlan: async () => planState,
      runAction: async (_s, action, _rpc, extra) => {
        events.push(`${action}:${extra.send ? "send" : "dry"}`);
        return { ok: true, sent: extra.send, confirmed: extra.send };
      },
      runSweep: async (_s, asset, to, _rpc, extra) => {
        assert.equal(to, PAYOUT_ALICE_B58);
        events.push(`sweep:${asset}:${extra.send ? "send" : "dry"}`);
        return { ok: true, sent: extra.send, confirmed: extra.send };
      },
      notify: (kind, swapId) => notices.push({ kind, swapId }),
      now: () => nowMs,
      intervalMs: 10_000,
    });

    ap.arm({
      swapId: "alice-full",
      statements: allStatementsFor(swap),
      typedAmount: "50 NOID",
      autoSweep: true,
      sweepTo: PAYOUT_ALICE_B58,
    });

    // Tick 1: Bob locks on Solana -> counterparty_locked notify + claim dry-run THEN send
    tickHook = () => {
      swap = { ...swap, phase: "sol_locked" };
    };
    let r = await ap.stepAll();
    assert.equal(r[0].action, "claim");
    assert.deepEqual(events, ["claim:dry", "claim:send"]);
    assert.deepEqual(notices, [{ kind: "counterparty_locked", swapId: "sol:alice-full" }]);

    // Tick 2: Settled -> done notify + sweep USDC FIRST
    nowMs += 10_000;
    tickHook = () => {
      swap = { ...swap, phase: "settled", isTerminal: true };
    };
    r = await ap.stepAll();
    assert.equal(r[0].action, "sweep_spl");
    assert.deepEqual(events.slice(-2), ["sweep:usdc:dry", "sweep:usdc:send"]);
    assert.deepEqual(notices[notices.length - 1], { kind: "done", swapId: "sol:alice-full" });

    // Tick 3: USDC is 0 -> sweep SOL -> swept_done & disarmed
    nowMs += 10_000;
    planState = { token_balance_units: "0", sol_balance_lamports: "4000000" };
    r = await ap.stepAll();
    assert.equal(r[0].action, "swept_done");
    assert.deepEqual(events.slice(-2), ["sweep:sol:dry", "sweep:sol:send"]);
    assert.equal(ap.status("alice-full").armed, false);
    assert.equal(ap.status("alice-full").last_step, "swept_done");
  } finally {
    env.cleanup();
  }
});

// ================================================================== 5. maybeSent, Manual NOID Claim & Restart Persistence

test("06. maybeSent: true latches needs_you, notifies, refuses ALL retries (even across restart) until clearNeedsYou()", async () => {
  const env = makeEnv();
  try {
    const swap = makeSwap({
      id: "bob-ambig",
      role: "bob",
      asset: "sol",
      phase: "noid_funded",
      noidFundedFinal: true,
      clientRSelftestPassed: true,
    });
    const notices = [];
    let sendCount = 0;
    let shouldFailAmbiguous = true;

    const makeAp = () =>
      createSolAutopilot({
        solDir: env.solDir,
        liveJsPath: env.liveJsPath,
        readSwap: () => swap,
        getRpcConfig: () => defaultRpcCfg(),
        runDepositPlan: async () => ({ ready: true, escrow_already_locked: false }),
        runAction: async (_s, _action, _rpc, extra) => {
          if (!extra.send) return { ok: true, dryRun: true };
          sendCount++;
          if (shouldFailAmbiguous) {
            throw Object.assign(
              new Error("RPC 504 timeout via https://user:secretpass@rpc.example.com/v2/topsecret?api-key=LEAKME"),
              { maybeSent: true, status: 504 }
            );
          }
          return { ok: true, sent: true, confirmed: true };
        },
        notify: (kind, swapId) => notices.push({ kind, swapId }),
      });

    const ap1 = makeAp();
    ap1.arm({
      swapId: "bob-ambig",
      statements: allStatementsFor(swap),
      typedAmount: "0.5 SOL",
    });

    // First attempt hits maybeSent: true -> latches needs_you & notifies!
    const r1 = await ap1.stepSwap("bob-ambig");
    assert.equal(r1.action, "needs_you");
    assert.equal(sendCount, 1);
    assert.deepEqual(notices, [{ kind: "needs_you", swapId: "sol:bob-ambig" }]);

    // Verify URL credentials scrubbed in status AND approval file on disk!
    const st = ap1.status("bob-ambig");
    assert.equal(st.needs_you, true);
    assert.equal(st.needs_you_reason.includes("secretpass"), false);
    assert.equal(st.needs_you_reason.includes("LEAKME"), false);
    assert.equal(st.needs_you_reason.includes("topsecret"), false);
    const rawDisk = fs.readFileSync(path.join(env.solDir, "bob-ambig.sol.autopilot.json"), "utf8");
    assert.equal(rawDisk.includes("secretpass"), false);
    assert.equal(rawDisk.includes("LEAKME"), false);

    // Retry on same instance -> REFUSED!
    const r2 = await ap1.stepSwap("bob-ambig");
    assert.equal(r2.action, "needs_you");
    assert.equal(sendCount, 1, "MUST NEVER retry maybeSent spend");

    // Simulate process restart with brand-new instance -> STILL REFUSED!
    const ap2 = makeAp();
    const r3 = await ap2.stepSwap("bob-ambig");
    assert.equal(r3.action, "needs_you");
    assert.equal(sendCount, 1, "MUST NEVER retry maybeSent spend after restart");

    // Only after explicit clearNeedsYou() can autopilot proceed
    shouldFailAmbiguous = false;
    ap2.clearNeedsYou("bob-ambig");
    assert.equal(ap2.status("bob-ambig").needs_you, false);

    const r4 = await ap2.stepSwap("bob-ambig");
    assert.equal(r4.action, "lock");
    assert.equal(sendCount, 2);
  } finally {
    env.cleanup();
  }
});

test("07. [C-1] Bob claim_noid executes automatically even when noidWalletConfigured is false (Desktop Program Mode), and waits if secret not revealed", async () => {
  const env = makeEnv();
  try {
    let swap = makeSwap({
      id: "bob-nowallet",
      role: "bob",
      asset: "sol",
      phase: "sol_claimed",
      hasRevealedSecret: false,
      clientRSelftestPassed: true,
    });
    const notices = [];
    const actions = [];

    const ap = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      readSwap: () => swap,
      getRpcConfig: () => defaultRpcCfg({ noidWalletConfigured: false }),
      runAction: async (_s, action, _rpc, extra) => {
        actions.push({ action, send: extra.send, dryRun: extra.dryRun });
        return { ok: true, sent: extra.send, confirmed: extra.send };
      },
      notify: (kind, swapId) => notices.push({ kind, swapId }),
    });

    ap.arm({
      swapId: "bob-nowallet",
      statements: allStatementsFor(swap),
      typedAmount: "0.5 SOL",
    });

    // Without revealed secret yet -> waits without latching needs_you or invoking runAction
    const waitRes = await ap.stepSwap("bob-nowallet");
    assert.equal(waitRes.action, "wait");
    assert.equal(actions.length, 0);
    assert.equal(ap.status("bob-nowallet").needs_you, false);

    // Once revealed secret is present -> runs claim_noid (dry-run then send) with NO Parano1d wallet required!
    swap = { ...swap, hasRevealedSecret: true };
    const res = await ap.stepSwap("bob-nowallet");
    assert.equal(res.action, "claim_noid");
    assert.equal(res.ok, true);
    assert.deepEqual(actions, [
      { action: "claim_noid", send: false, dryRun: true },
      { action: "claim_noid", send: true, dryRun: false },
    ]);
    assert.equal(ap.status("bob-nowallet").needs_you, false);
    assert.equal(ap.status("bob-nowallet").last_step, "claim_noid");
    assert.deepEqual(notices, []);
  } finally {
    env.cleanup();
  }
});

// ================================================================== 6. Mainnet Blocked, Dual-RPC & Serialization

test("08. mainnetBlocked: true and unmet mainnet dual-RPC rules refuse ALL spend execution even when armed", async () => {
  const env = makeEnv();
  try {
    const swap = makeSwap({
      id: "main-bob",
      role: "bob",
      profile: "sol-mainnet",
      asset: "sol",
      phase: "noid_funded",
      noidFundedFinal: true,
      clientRSelftestPassed: true,
      mainnetBlocked: false,
    });
    let rpcCfg = defaultRpcCfg({
      noidRpc: "https://noid-1.example.com",
      noidRpc2: "https://noid-2.example.com",
      solRpc: "https://sol-1.example.com",
      solRpc2: "https://sol-2.example.com",
      mainnetBlocked: true,
    });
    let actionCalled = false;

    const ap = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      readSwap: () => swap,
      getRpcConfig: () => rpcCfg,
      runDepositPlan: async () => ({ ready: true, escrow_already_locked: false }),
      runAction: async () => {
        actionCalled = true;
        return { ok: true };
      },
    });

    ap.arm({
      swapId: "main-bob",
      statements: allStatementsFor(swap, { remoteNoid: true }),
      typedAmount: "0.5 SOL",
    });

    // 8a. mainnetBlocked: true -> blocked!
    const rBlocked = await ap.stepSwap("main-bob");
    assert.equal(rBlocked.action, "blocked_mainnet");
    assert.equal(actionCalled, false);

    // 8b. Unblock mainnet, but only 1 Solana RPC (dual-RPC unmet on mainnet!) -> refused!
    rpcCfg = defaultRpcCfg({
      noidRpc: "https://noid-1.example.com",
      noidRpc2: "https://noid-2.example.com",
      solRpc: "https://sol-1.example.com",
      solRpc2: null,
      allowSingleRpc: true,
      mainnetBlocked: false,
    });
    const rSingle = await ap.stepSwap("main-bob");
    assert.equal(rSingle.action, "waiting_rpc");
    assert.equal(actionCalled, false);
  } finally {
    env.cleanup();
  }
});

test("09. Concurrent stepSwap serialization skips overlapping tick while in-flight, and start()/stop() lifecycle works cleanly", async () => {
  const env = makeEnv();
  try {
    const swap = makeSwap({
      id: "serial-bob",
      role: "bob",
      asset: "sol",
      phase: "noid_funded",
      noidFundedFinal: true,
      clientRSelftestPassed: true,
    });
    let releaseAction;
    const actionStarted = new Promise((resolve) => {
      releaseAction = resolve;
    });
    let unblockAction;
    const blocker = new Promise((resolve) => {
      unblockAction = resolve;
    });
    let dryRuns = 0;

    const ap = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      readSwap: () => swap,
      getRpcConfig: () => defaultRpcCfg(),
      runDepositPlan: async () => ({ ready: true, escrow_already_locked: false }),
      runAction: async (_s, _action, _rpc, extra) => {
        if (!extra.send) {
          dryRuns++;
          releaseAction();
          await blocker;
        }
        return { ok: true, sent: extra.send };
      },
      intervalMs: 60_000,
    });

    ap.arm({
      swapId: "serial-bob",
      statements: allStatementsFor(swap),
      typedAmount: "0.5 SOL",
    });

    const p1 = ap.stepSwap("serial-bob");
    await actionStarted;

    // Concurrent second call MUST be skipped immediately!
    const r2 = await ap.stepSwap("serial-bob");
    assert.equal(r2.skipped, true);
    assert.equal(r2.reason, "in_flight");

    unblockAction();
    const r1 = await p1;
    assert.equal(r1.action, "lock");
    assert.equal(dryRuns, 1);

    // Timer lifecycle
    assert.equal(ap.isRunning(), false);
    ap.start();
    assert.equal(ap.isRunning(), true);
    ap.stop();
    assert.equal(ap.isRunning(), false);
  } finally {
    env.cleanup();
  }
});

// ================================================================== 7. Audit Regression Tests (H-1, H-3, L-1)

function writeDiskSwapFile(solDir, id, overrides = {}) {
  const role = overrides.role || "bob";
  const asset = overrides.asset || "sol";
  const profile = overrides.profile || "sol-devnet";
  const mint = asset === "sol" ? NATIVE_SOL_MINT_B58 : DEVNET_USDC_MINT_B58;
  const nowSec = Math.floor(Date.now() / 1000);
  const raw = {
    version: 1,
    chain: "solana",
    role,
    phase: overrides.phase || "noid_funded",
    created_at: 1796550000,
    noid_funded_final: overrides.noid_funded_final !== undefined ? overrides.noid_funded_final : true,
    last_verdict:
      overrides.last_verdict !== undefined
        ? overrides.last_verdict
        : {
            action: "lock_sol",
            reason: null,
            blockers: [],
            noid_tip: 1050,
            sol_time: nowSec,
            checked_at: nowSec,
          },
    client_r_selftest: overrides.client_r_selftest !== undefined ? overrides.client_r_selftest : { passed_at: 1796550010 },
    public: {
      contract_version: 1,
      contract_root: "o1myesz750uxepkx3hfekln7pp7h0f7prn2lu5taswn940g3mws0yqedcswg",
      claim_authority: "o1qjnr505ua8gg63enxsjq9a4rsvlfg3nkx7zy5pfsdudy9ktuajlq786367",
      hashlock: "11".repeat(32),
      alice_noid: "o1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq234567",
      bob_noid: "o1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq765432",
      amount_micronoid: "50000000",
      max_fee_micronoid: overrides.max_fee_micronoid !== undefined ? overrides.max_fee_micronoid : "10000",
      h_create: 1000,
      lock_by_height: 1100,
      deadline_height: 1500,
      w_a_s: 3600,
      sol: {
        profile,
        asset,
        mint,
        program_id: PROG_B58,
        alice_receiver: ALICE_B58,
        bob_sender: BOB_B58,
        timelock: overrides.timelock !== undefined ? overrides.timelock : 1796600000,
        amount_units: asset === "sol" ? "500000000" : "100000000",
      },
    },
    sol_key: {
      pubkey: overrides.sol_key_pubkey !== undefined ? overrides.sol_key_pubkey : (role === "bob" ? BOB_B58 : ALICE_B58),
      sealed: { ct: "SEALED_TEST_KEY" },
    },
  };
  const p = path.join(solDir, `${id}.sol.json`);
  fs.writeFileSync(p, JSON.stringify(raw, null, 2) + "\n", { mode: 0o600 });
  return { path: p, raw };
}

test("10. [H-1] isInFlight, isArmed (fail-closed), and withSwapLock block concurrent stepSwap and concurrent withSwapLock", async () => {
  const env = makeEnv();
  try {
    let swap = makeSwap({
      id: "lock-bob",
      role: "bob",
      asset: "sol",
      phase: "noid_funded",
      noidFundedFinal: true,
      clientRSelftestPassed: true,
    });
    const ap = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      readSwap: () => swap,
      getRpcConfig: () => defaultRpcCfg(),
      runDepositPlan: async () => ({ ready: true, escrow_already_locked: false }),
      runAction: async (_s, _action, _rpc, extra) => ({ ok: true, sent: extra.send }),
    });

    // isArmed before arm -> false
    assert.equal(ap.isArmed("lock-bob"), false);
    assert.equal(ap.isArmed("lock-bob.sol.json"), false);
    assert.equal(ap.isInFlight("lock-bob"), false);

    // Arm -> isArmed true (including normalized .sol.json stem!)
    ap.arm({
      swapId: "lock-bob",
      statements: allStatementsFor(swap),
      typedAmount: "0.5 SOL",
    });
    assert.equal(ap.isArmed("lock-bob"), true);
    assert.equal(ap.isArmed("lock-bob.sol.json"), true);

    // Fail-closed: even if swap terms drift (so status().armed === false), isArmed STILL returns true until explicitly disarmed!
    swap = { ...swap, solAmountUnits: "500000001" };
    assert.equal(ap.status("lock-bob").armed, false);
    assert.equal(ap.isArmed("lock-bob"), true, "isArmed must fail closed while persisted approval file still has armed: true");
    swap = { ...swap, solAmountUnits: "500000000" };

    // Explicit disarm -> isArmed false
    ap.disarm("lock-bob", "manual");
    assert.equal(ap.isArmed("lock-bob"), false);

    // Re-arm and test mutual exclusion via withSwapLock
    ap.arm({
      swapId: "lock-bob",
      statements: allStatementsFor(swap),
      typedAmount: "0.5 SOL",
    });

    let releaseLock;
    const hold = new Promise((resolve) => {
      releaseLock = resolve;
    });
    let fn1Entered;
    const entered = new Promise((resolve) => {
      fn1Entered = resolve;
    });
    let fn2Ran = false;

    const pLock = ap.withSwapLock("lock-bob", async () => {
      fn1Entered();
      assert.equal(ap.isInFlight("lock-bob"), true);
      assert.equal(ap.isInFlight("lock-bob.sol.json"), true);
      await hold;
      return { ok: true, result: "done-1" };
    });

    await entered;

    // Concurrent withSwapLock (both bare id and .sol.json stem) MUST return busy without invoking fn2
    const busy1 = await ap.withSwapLock("lock-bob", async () => {
      fn2Ran = true;
      return { ok: true };
    });
    assert.deepEqual(busy1, {
      ok: false,
      busy: true,
      code: "swap_busy",
      error: "A Solana swap operation is already running for this swap.",
    });
    const busyStem = await ap.withSwapLock("lock-bob.sol.json", async () => {
      fn2Ran = true;
      return { ok: true };
    });
    assert.equal(busyStem.busy, true);
    assert.equal(busyStem.code, "swap_busy");
    assert.equal(fn2Ran, false);

    // Concurrent stepSwap MUST be skipped immediately while withSwapLock holds the lock!
    const stepSkipped = await ap.stepSwap("lock-bob");
    assert.equal(stepSkipped.skipped, true);
    assert.equal(stepSkipped.reason, "in_flight");

    releaseLock();
    const res1 = await pLock;
    assert.deepEqual(res1, { ok: true, result: "done-1" });
    assert.equal(ap.isInFlight("lock-bob"), false);

    // Lock MUST also be released in finally when fn throws
    await assert.rejects(
      () =>
        ap.withSwapLock("lock-bob", async () => {
          assert.equal(ap.isInFlight("lock-bob"), true);
          throw new Error("boom");
        }),
      /boom/
    );
    assert.equal(ap.isInFlight("lock-bob"), false);

    // Conversely, while stepSwap holds the lock, withSwapLock MUST return swap_busy!
    let stepStartedResolve;
    const stepStarted = new Promise((resolve) => {
      stepStartedResolve = resolve;
    });
    let stepRelease;
    const stepHold = new Promise((resolve) => {
      stepRelease = resolve;
    });
    const ap2 = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      readSwap: () => swap,
      getRpcConfig: () => defaultRpcCfg(),
      runDepositPlan: async () => {
        stepStartedResolve();
        await stepHold;
        return { ready: false, escrow_already_locked: false };
      },
    });
    const pStep = ap2.stepSwap("lock-bob");
    await stepStarted;
    assert.equal(ap2.isInFlight("lock-bob"), true);
    const busyDuringStep = await ap2.withSwapLock("lock-bob", async () => {
      fn2Ran = true;
      return { ok: true };
    });
    assert.equal(busyDuringStep.ok, false);
    assert.equal(busyDuringStep.busy, true);
    assert.equal(busyDuringStep.code, "swap_busy");
    assert.equal(fn2Ran, false);
    stepRelease();
    await pStep;
    assert.equal(ap2.isInFlight("lock-bob"), false);
  } finally {
    env.cleanup();
  }
});

test("11. [H-3] computeSolTermsDigest binds timelock, sol_key_pubkey, and max_fee_micronoid; tampering any of them on disk invalidates & refuses execution", async () => {
  const env = makeEnv();
  try {
    const id = "disk-tamper-h3";
    const { path: swapPath, raw: origRaw } = writeDiskSwapFile(env.solDir, id);
    let actionCalls = 0;

    // Uses REAL default readSolSwapPublic reader from disk (no mocked readSwap!)
    const ap = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      getRpcConfig: () => defaultRpcCfg(),
      runDepositPlan: async () => ({ ready: true, escrow_already_locked: false }),
      runAction: async () => {
        actionCalls++;
        return { ok: true };
      },
    });

    const armAndVerifyTamper = async (label, mutateRaw) => {
      fs.writeFileSync(swapPath, JSON.stringify(origRaw, null, 2) + "\n", { mode: 0o600 });
      const baseDigest = ap.computeSolTermsDigest(require("../lib/sol-ops").readSolSwapPublic(swapPath));
      assert.match(baseDigest, /^[0-9a-f]{64}$/);

      ap.arm({
        swapId: id,
        statements: { stay_on: true, no_manual_steps: true },
        typedAmount: "0.5 SOL",
      });
      assert.equal(ap.status(id).armed, true);
      assert.equal(ap.status(id).valid, true);

      const mutated = structuredClone(origRaw);
      mutateRaw(mutated);
      fs.writeFileSync(swapPath, JSON.stringify(mutated, null, 2) + "\n", { mode: 0o600 });

      const tamperedDigest = ap.computeSolTermsDigest(require("../lib/sol-ops").readSolSwapPublic(swapPath));
      assert.notEqual(tamperedDigest, baseDigest, `digest must change when ${label} is modified`);

      const st = ap.status(id);
      assert.equal(st.armed, false, `status().armed must become false after ${label} tamper`);
      assert.equal(st.valid, false, `status().valid must become false after ${label} tamper`);
      assert.match(st.invalid_reason, /Swap terms changed/i);

      const stepRes = await ap.stepSwap(id);
      assert.equal(stepRes.action, "disarmed_tamper", `stepSwap must disarm on ${label} tamper`);
      assert.equal(actionCalls, 0, `runAction MUST NEVER be called after ${label} tamper`);
    };

    // 1. Modify public.sol.timelock on disk
    await armAndVerifyTamper("public.sol.timelock", (m) => {
      m.public.sol.timelock = 1796609999;
    });

    // 2. Modify sol_key.pubkey (solKeyPubkey) on disk
    await armAndVerifyTamper("solKeyPubkey", (m) => {
      m.sol_key.pubkey = PAYOUT_BOB_B58;
    });

    // 3. Modify public.max_fee_micronoid (maxFeeMicronoid) on disk
    await armAndVerifyTamper("max_fee_micronoid", (m) => {
      m.public.max_fee_micronoid = "99999";
    });
  } finally {
    env.cleanup();
  }
});

test("12. [L-1] Strictly fail-closed pre-broadcast re-read: deleting or corrupting .sol.json during dry-run disarms and NEVER calls send: true (action & sweep)", async () => {
  const env = makeEnv();
  try {
    // 12a. Action: deleting .sol.json during dry-run refuses broadcast
    const idDel = "l1-del-action";
    const { path: delPath } = writeDiskSwapFile(env.solDir, idDel);
    const delCalls = [];

    const apDel = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      getRpcConfig: () => defaultRpcCfg(),
      runDepositPlan: async () => ({ ready: true, escrow_already_locked: false }),
      runAction: async (_s, action, _rpc, extra) => {
        delCalls.push({ action, send: extra.send });
        if (!extra.send) {
          fs.unlinkSync(delPath);
        }
        return { ok: true, sent: extra.send };
      },
    });
    apDel.arm({
      swapId: idDel,
      statements: { stay_on: true, no_manual_steps: true },
      typedAmount: "0.5 SOL",
    });

    const resDel = await apDel.stepSwap(idDel);
    assert.equal(resDel.action, "disarmed_tamper");
    assert.deepEqual(delCalls, [{ action: "lock", send: false }], "send: true MUST NEVER be called if .sol.json disappeared");
    assert.equal(apDel.isArmed(idDel), false);

    // 12b. Action: corrupting .sol.json during dry-run refuses broadcast
    const idCorrupt = "l1-corrupt-action";
    const { path: corruptPath } = writeDiskSwapFile(env.solDir, idCorrupt);
    const corruptCalls = [];

    const apCorrupt = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      getRpcConfig: () => defaultRpcCfg(),
      runDepositPlan: async () => ({ ready: true, escrow_already_locked: false }),
      runAction: async (_s, action, _rpc, extra) => {
        corruptCalls.push({ action, send: extra.send });
        if (!extra.send) {
          fs.writeFileSync(corruptPath, "{NOT-VALID-JSON!!!", { mode: 0o600 });
        }
        return { ok: true, sent: extra.send };
      },
    });
    apCorrupt.arm({
      swapId: idCorrupt,
      statements: { stay_on: true, no_manual_steps: true },
      typedAmount: "0.5 SOL",
    });

    const resCorrupt = await apCorrupt.stepSwap(idCorrupt);
    assert.equal(resCorrupt.action, "disarmed_tamper");
    assert.deepEqual(corruptCalls, [{ action: "lock", send: false }], "send: true MUST NEVER be called if .sol.json is corrupted");
    assert.equal(apCorrupt.isArmed(idCorrupt), false);

    // 12c. Sweep: deleting .sol.json during sweep dry-run refuses broadcast
    const idSweep = "l1-del-sweep";
    const { path: sweepPath, raw: sweepRaw } = writeDiskSwapFile(env.solDir, idSweep, { phase: "noid_funded" });
    const sweepCalls = [];

    const apSweep = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      getRpcConfig: () => defaultRpcCfg(),
      runDepositPlan: async () => ({ ready: true, token_balance_units: "0", sol_balance_lamports: "5000000" }),
      runSweep: async (_s, asset, _to, _rpc, extra) => {
        sweepCalls.push({ asset, send: extra.send });
        if (!extra.send) {
          fs.unlinkSync(sweepPath);
        }
        return { ok: true, sent: extra.send };
      },
    });
    apSweep.arm({
      swapId: idSweep,
      statements: { stay_on: true, no_manual_steps: true },
      typedAmount: "0.5 SOL",
      autoSweep: true,
      sweepTo: PAYOUT_BOB_B58,
    });
    // Advance swap file to terminal phase "settled" so auto-sweep runs
    fs.writeFileSync(sweepPath, JSON.stringify({ ...sweepRaw, phase: "settled" }, null, 2) + "\n", { mode: 0o600 });

    const resSweep = await apSweep.stepSwap(idSweep);
    assert.equal(resSweep.action, "disarmed_tamper");
    assert.deepEqual(sweepCalls, [{ asset: "sol", send: false }], "sweep send: true MUST NEVER be called if .sol.json disappeared");
    assert.equal(apSweep.isArmed(idSweep), false);
  } finally {
    env.cleanup();
  }
});

// ================================================================== 8. Track 3C Handover Gate & Amendment F revokeUnstarted

test("13. Track 3C: readHandover + solBoardReasons gates Bob lock on handover swaps, never blocks claim/claim_noid/sweep", async () => {
  const env = makeEnv();
  try {
    const DIGEST = "aa".repeat(32);
    let swap = makeSwap({
      id: "ho-bob",
      role: "bob",
      asset: "sol",
      phase: "noid_funded",
      noidFundedFinal: true,
      clientRSelftestPassed: true,
      handover: true,
    });
    let handoverState = {
      handover: { sig_verified: false, checked_digest: DIGEST, files_changed: false, stopped: false, bob_sender: swap.bobSender },
      bundleDigest: DIGEST,
    };
    const actions = [];

    const ap = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      readSwap: () => swap,
      getRpcConfig: () => defaultRpcCfg(),
      readHandover: () => handoverState,
      runDepositPlan: async () => ({ ready: true, escrow_already_locked: false }),
      runAction: async (_s, action, _rpc, extra) => {
        actions.push({ action, send: extra.send });
        return { ok: true, sent: extra.send };
      },
    });
    ap.arm({
      swapId: "ho-bob",
      statements: allStatementsFor(swap),
      typedAmount: "0.5 SOL",
    });

    // 1. Unverified signature -> lock refused!
    let r = await ap.stepSwap("ho-bob");
    assert.equal(r.action, "waiting_handover");
    assert.ok(r.reasons.some((x) => x.code === "handover_check_sender"));
    assert.equal(actions.length, 0);

    // 2. Digest mismatch -> lock refused!
    handoverState = {
      handover: { sig_verified: true, checked_digest: "bb".repeat(32), files_changed: false, stopped: false, bob_sender: swap.bobSender },
      bundleDigest: DIGEST,
    };
    r = await ap.stepSwap("ho-bob");
    assert.equal(r.action, "waiting_handover");
    assert.ok(r.reasons.some((x) => x.code === "handover_digest_mismatch"));
    assert.equal(actions.length, 0);

    // 3. files_changed === true -> lock refused!
    handoverState = {
      handover: { sig_verified: true, checked_digest: DIGEST, files_changed: true, stopped: false, bob_sender: swap.bobSender },
      bundleDigest: DIGEST,
    };
    r = await ap.stepSwap("ho-bob");
    assert.equal(r.action, "waiting_handover");
    assert.ok(r.reasons.some((x) => x.code === "handover_digest_stale"));
    assert.equal(actions.length, 0);

    // 4. Stopped handover -> lock refused!
    handoverState = {
      handover: { sig_verified: true, checked_digest: DIGEST, files_changed: false, stopped: true, bob_sender: swap.bobSender },
      bundleDigest: DIGEST,
    };
    r = await ap.stepSwap("ho-bob");
    assert.equal(r.action, "waiting_handover");
    assert.ok(r.reasons.some((x) => x.code === "board_stopped"));
    assert.equal(actions.length, 0);

    // 5. Verified matching digest -> lock proceeds (dry-run then send)!
    handoverState = {
      handover: { sig_verified: true, checked_digest: DIGEST, files_changed: false, stopped: false, bob_sender: swap.bobSender },
      bundleDigest: DIGEST,
    };
    r = await ap.stepSwap("ho-bob");
    assert.equal(r.action, "lock");
    assert.deepEqual(actions, [
      { action: "lock", send: false },
      { action: "lock", send: true },
    ]);

    // 6. Amendment F: even if handover later stops, Bob's claim_noid MUST STILL proceed!
    handoverState = {
      handover: { sig_verified: false, checked_digest: null, files_changed: true, stopped: true },
      bundleDigest: null,
    };
    swap = { ...swap, phase: "sol_claimed", hasRevealedSecret: true };
    r = await ap.stepSwap("ho-bob");
    assert.equal(r.action, "claim_noid");
    assert.equal(actions.some((a) => a.action === "claim_noid" && a.send === true), true);
  } finally {
    env.cleanup();
  }
});

test("14. Track 3C: revokeUnstarted(swapId, reason) disarms unstarted swaps while keeping watcher running, and NEVER disarms started/claiming/sweeping swaps (Amendment F)", async () => {
  const env = makeEnv();
  try {
    let bobSwap = makeSwap({
      id: "rev-bob",
      role: "bob",
      asset: "sol",
      phase: "noid_funded",
      noidFundedFinal: true,
      clientRSelftestPassed: true,
    });
    let lockedBob = makeSwap({
      id: "locked-bob",
      role: "bob",
      asset: "sol",
      phase: "sol_locked",
      observedLockId: "cc".repeat(32),
    });
    let aliceClaim = makeSwap({
      id: "claim-alice",
      role: "alice",
      asset: "sol",
      phase: "sol_locked",
    });
    let settledBob = makeSwap({
      id: "sweep-bob",
      role: "bob",
      asset: "sol",
      phase: "noid_funded",
    });

    const swaps = {
      "rev-bob": () => bobSwap,
      "locked-bob": () => lockedBob,
      "claim-alice": () => aliceClaim,
      "sweep-bob": () => settledBob,
    };

    const ap = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      listSwaps: () => Object.values(swaps).map((fn) => fn()),
      readSwap: (id) => (swaps[id] ? swaps[id]() : null),
      getRpcConfig: () => defaultRpcCfg(),
      intervalMs: 60_000,
    });

    ap.arm({ swapId: "rev-bob", statements: allStatementsFor(bobSwap), typedAmount: "0.5 SOL" });
    ap.arm({ swapId: "locked-bob", statements: allStatementsFor(lockedBob), typedAmount: "0.5 SOL" });
    ap.arm({ swapId: "claim-alice", statements: allStatementsFor(aliceClaim), typedAmount: "50 NOID" });
    ap.arm({
      swapId: "sweep-bob",
      statements: allStatementsFor(settledBob),
      typedAmount: "0.5 SOL",
      autoSweep: true,
      sweepTo: PAYOUT_BOB_B58,
    });
    settledBob = { ...settledBob, phase: "settled" };

    ap.start();
    assert.equal(ap.isRunning(), true);

    try {
      // 1. Unstarted Bob swap -> disarms cleanly AND keeps background watcher running!
      const r1 = ap.revokeUnstarted("rev-bob", "handover_cancelled");
      assert.equal(r1.ok, true);
      assert.equal(r1.revoked, true);
      assert.equal(r1.started, false);
      assert.equal(r1.ends_swap, false);
      assert.equal(r1.watcher_running, true);
      assert.equal(ap.isArmed("rev-bob"), false);
      assert.equal(ap.isRunning(), true, "watcher MUST keep running after revokeUnstarted");

      // 2. Already-locked Bob swap -> MUST NOT disarm!
      const r2 = ap.revokeUnstarted("locked-bob", "handover_cancelled");
      assert.equal(r2.revoked, false);
      assert.equal(r2.started, true);
      assert.equal(ap.isArmed("locked-bob"), true);

      // 3. Alice in sol_locked (ready to claim!) -> MUST NOT disarm!
      const r3 = ap.revokeUnstarted("claim-alice", "handover_cancelled");
      assert.equal(r3.revoked, false);
      assert.equal(r3.started, true);
      assert.equal(ap.isArmed("claim-alice"), true);

      // 4. Settled Bob waiting on auto-sweep -> MUST NOT disarm!
      const r4 = ap.revokeUnstarted("sweep-bob", "handover_cancelled");
      assert.equal(r4.revoked, false);
      assert.equal(r4.started, true);
      assert.equal(ap.isArmed("sweep-bob"), true);
    } finally {
      ap.stop();
    }
    assert.equal(ap.isRunning(), false);
  } finally {
    env.cleanup();
  }
});

test("15. Track 4C: terms_sha256 binds has_noid_wallet/noid_wallet_address/noid_payout, and Alice autopilot runs fund_noid -> refund_noid (--closed-by) -> sweep_noid -> swept_done", async () => {
  const env = makeEnv();
  const { noidAddress } = require("./steps-fixtures/settings");
  const NOID_WALLET_ADDR = noidAddress(0x44);
  const NOID_PAYOUT = noidAddress(0x33);
  const NOID_TAMPER_PAYOUT = noidAddress(0x77);
  const REFUND_TXID = "e5".repeat(32);

  try {
    let swap = makeSwap({
      id: "alice-4c",
      role: "alice",
      asset: "sol",
      phase: "created",
      aliceNoid: NOID_WALLET_ADDR,
      hasNoidWallet: true,
      noidWalletAddress: NOID_WALLET_ADDR,
      noidPayout: NOID_PAYOUT,
      deadlineHeight: 1500,
    });

    // 1. Terms digest binds has_noid_wallet, noid_wallet_address, and noid_payout
    const baseDigest = computeSolTermsDigest(swap, { liveJsPath: env.liveJsPath });
    const tamperPayoutDigest = computeSolTermsDigest({ ...swap, noidPayout: NOID_TAMPER_PAYOUT }, { liveJsPath: env.liveJsPath });
    const tamperAddrDigest = computeSolTermsDigest({ ...swap, noidWalletAddress: NOID_TAMPER_PAYOUT }, { liveJsPath: env.liveJsPath });
    const tamperFlagDigest = computeSolTermsDigest(
      { ...swap, hasNoidWallet: false, noidWalletAddress: null, noidPayout: null },
      { liveJsPath: env.liveJsPath }
    );
    assert.notEqual(tamperPayoutDigest, baseDigest);
    assert.notEqual(tamperAddrDigest, baseDigest);
    assert.notEqual(tamperFlagDigest, baseDigest);

    // 2. Full Alice managed wallet lifecycle:
    //    handover gate -> waiting_sol_reserve -> waiting_noid_deposit -> hold (waiting_noid_fund, non-latching!)
    //    -> fund_noid -> refund_noid -> tick receives --closed-by -> terminal sweep_noid -> swept_done!
    let clock = 1_800_000_000_000;
    let solPlanReady = false;
    let noidBal = { deposit_covers: false, deposit_confirmed: false, plain_micronoid: 0, has_pending_record: false };
    let fundHoldOnce = true;
    let tickClosedBys = [];
    let tickMode = "normal";
    const actionLog = [];

    const ap = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      now: () => clock,
      tickCooldownMs: 0,
      readSwap: () => swap,
      getRpcConfig: () => defaultRpcCfg(),
      runTick: async (_sw, rpcCfg, extra) => {
        const cb = (extra && extra.closedBy) || (rpcCfg && rpcCfg.closedBy) || null;
        tickClosedBys.push(cb);
        if (cb === REFUND_TXID) {
          swap = { ...swap, phase: "refunded", isTerminal: true };
        }
        return {
          ok: true,
          swap,
          tick: tickMode === "refund_due" ? { action: { kind: "refund_noid" }, noid_tip: 1500 } : { action: { kind: "wait" }, noid_tip: 1100 },
        };
      },
      runDepositPlan: async () => ({
        ready: solPlanReady,
        sol_balance_lamports: "0",
        token_balance_units: "0",
      }),
      runNoidBalance: async () => noidBal,
      runAction: async (_sw, action, _rpcCfg, extra) => {
        actionLog.push({ action, send: extra.send, typedConfirm: extra.typedConfirm });
        if (action === "fund_noid" && fundHoldOnce) {
          fundHoldOnce = false;
          return { ok: true, outcome: "hold", result: { outcome: "hold" } };
        }
        if (action === "fund_noid" && extra.send) {
          return { ok: true, outcome: "sent", result: { outcome: "sent", txid: "a1".repeat(32) } };
        }
        if (action === "refund_noid" && extra.send) {
          return { ok: true, outcome: "sent", result: { outcome: "sent", txid: REFUND_TXID } };
        }
        if (action === "sweep_noid" && extra.send) {
          noidBal = { ...noidBal, plain_micronoid: 0, has_pending_record: false };
          return { ok: true, outcome: "sent", result: { outcome: "sent", txid: "b2".repeat(32) } };
        }
        return { ok: true, outcome: "dry_run", result: { outcome: "dry_run" } };
      },
    });

    ap.arm({
      swapId: "alice-4c",
      statements: { stay_on: true, no_manual_steps: true },
      typedAmount: "50 NOID",
    });

    // Gate A: waiting_sol_reserve (NEVER lock NOID without SOL reveal reserve!)
    const s1 = await ap.stepSwap("alice-4c");
    assert.equal(s1.action, "waiting_sol_reserve");
    assert.equal(actionLog.length, 0);

    // Gate B: SOL ready, NOID not covered yet -> waiting_noid_deposit
    solPlanReady = true;
    const s2 = await ap.stepSwap("alice-4c");
    assert.equal(s2.action, "waiting_noid_deposit");
    assert.equal(actionLog.length, 0);

    // Gate C: NOID covered & confirmed, dry-run returns hold (2-block wait / T6) -> waiting_noid_fund (non-latching!)
    noidBal = { deposit_covers: true, deposit_confirmed: true, plain_micronoid: 50_050_000, has_pending_record: false };
    const s3 = await ap.stepSwap("alice-4c");
    assert.equal(s3.action, "waiting_noid_fund");
    assert.equal(ap.status("alice-4c").needs_you, false);

    // Gate D: next tick executes dry-run -> send fund_noid!
    const s4 = await ap.stepSwap("alice-4c");
    assert.equal(s4.action, "fund_noid");
    assert.equal(s4.ok, true);
    assert.equal(actionLog.filter((a) => a.action === "fund_noid" && a.send).length, 1);
    assert.equal(actionLog.find((a) => a.action === "fund_noid" && a.send).typedConfirm, "SEND FUND_NOID 50 NOID ON DEVNET");

    // Advance to noid_funded at deadline D -> refund_noid executes and saves txid!
    swap = { ...swap, phase: "noid_funded", noidFundedFinal: true };
    tickMode = "refund_due";
    const s5 = await ap.stepSwap("alice-4c");
    assert.equal(s5.action, "refund_noid");
    assert.equal(s5.txid, REFUND_TXID);

    // Next tick passes `--closed-by <REFUND_TXID>` into runTick, transitioning swap to `refunded`, then runs sweep_noid!
    noidBal = { deposit_covers: false, deposit_confirmed: false, plain_micronoid: 49_990_000, has_pending_record: false };
    const s6 = await ap.stepSwap("alice-4c");
    assert.ok(tickClosedBys.includes(REFUND_TXID), "runTick must receive refund txid as closedBy");
    assert.equal(s6.action, "sweep_noid");
    const expectedSweepConfirm = `SWEEP NOID TO ${NOID_PAYOUT.slice(0, 6)}...${NOID_PAYOUT.slice(-6)} ON DEVNET`;
    assert.equal(actionLog.find((a) => a.action === "sweep_noid" && a.send).typedConfirm, expectedSweepConfirm);

    // Final tick sees 0 dust left -> disarms swept_done!
    const s7 = await ap.stepSwap("alice-4c");
    assert.equal(s7.action, "swept_done");
    assert.equal(ap.status("alice-4c").armed, false);
  } finally {
    env.cleanup();
  }
});

test("16. [CRITICAL-1 & CRITICAL-2] Real 2-tick live fund_noid sequence (first-sight hold -> waiting_noid_deposit -> send) and contract_slot_open sweep_noid guard", async () => {
  const env = makeEnv();
  const { noidAddress } = require("./steps-fixtures/settings");
  const NOID_WALLET_ADDR = noidAddress(0x51);
  const NOID_PAYOUT = noidAddress(0x52);

  try {
    let swap = makeSwap({
      id: "alice-c1c2",
      role: "alice",
      asset: "sol",
      phase: "created",
      aliceNoid: NOID_WALLET_ADDR,
      hasNoidWallet: true,
      noidWalletAddress: NOID_WALLET_ADDR,
      noidPayout: NOID_PAYOUT,
      deadlineHeight: 1500,
    });

    let noidBal = {
      deposit_covers: true,
      deposit_first_seen_tip: null,
      deposit_confirmations: 0,
      deposit_confirmed: false,
      plain_micronoid: 50_050_000,
      has_pending_record: false,
      contract_slot_open: false,
    };
    const actionLog = [];

    const ap = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      tickCooldownMs: 0,
      readSwap: () => swap,
      getRpcConfig: () => defaultRpcCfg(),
      runTick: async () => ({ ok: true, swap, tick: { action: { kind: "wait" }, noid_tip: 100 } }),
      runDepositPlan: async () => ({ ready: true, sol_balance_lamports: "0", token_balance_units: "0" }),
      runNoidBalance: async () => noidBal,
      runAction: async (_sw, action, _rpcCfg, extra) => {
        actionLog.push({ action, send: extra.send });
        if (action === "fund_noid") {
          if (!extra.send) {
            return { ok: true, outcome: "dry_run", result: { outcome: "dry_run" } };
          }
          // First live submit writes .wallet-deposit.json and returns hold!
          if (noidBal.deposit_first_seen_tip == null) {
            noidBal = {
              ...noidBal,
              deposit_first_seen_tip: 100,
              deposit_confirmations: 0,
              deposit_confirmed: false,
            };
            return { ok: true, outcome: "hold", result: { outcome: "hold" } };
          }
          return { ok: true, outcome: "sent", result: { outcome: "sent", txid: "c1".repeat(32) } };
        }
        if (action === "sweep_noid") {
          if (extra.send) {
            noidBal = { ...noidBal, plain_micronoid: 0 };
            return { ok: true, outcome: "sent", result: { outcome: "sent", txid: "c2".repeat(32) } };
          }
          return { ok: true, outcome: "dry_run", result: { outcome: "dry_run" } };
        }
        return { ok: true, outcome: "dry_run", result: { outcome: "dry_run" } };
      },
    });

    ap.arm({
      swapId: "alice-c1c2",
      statements: { stay_on: true, no_manual_steps: true },
      typedAmount: "50 NOID",
    });

    // Tick 1: deposit_covers: true, deposit_first_seen_tip: null, deposit_confirmed: false
    // MUST NOT deadlock in waiting_noid_deposit! Must invoke fund_noid dry-run + submit -> hold -> waiting_noid_fund (non-latching, NOT in sent_actions).
    const t1 = await ap.stepSwap("alice-c1c2");
    assert.equal(t1.action, "waiting_noid_fund");
    assert.equal(t1.ok, true);
    assert.equal(ap.status("alice-c1c2").needs_you, false);
    assert.deepEqual(actionLog, [
      { action: "fund_noid", send: false },
      { action: "fund_noid", send: true },
    ]);
    const apDisk1 = JSON.parse(fs.readFileSync(path.join(env.solDir, "alice-c1c2.sol.autopilot.json"), "utf8"));
    assert.equal(apDisk1.sent_actions.includes("fund_noid"), false, "hold must NOT add fund_noid to sent_actions");

    // Tick 2: deposit_first_seen_tip: 100, deposit_confirmed: false -> short-circuits cleanly to waiting_noid_deposit (zero extra fund_noid calls!)
    const t2 = await ap.stepSwap("alice-c1c2");
    assert.equal(t2.action, "waiting_noid_deposit");
    assert.equal(actionLog.length, 2, "must not spam fund_noid while waiting for 2-block confirmation");

    // Tick 3: deposit_first_seen_tip: 100, deposit_confirmed: true -> executes dry-run -> send fund_noid!
    noidBal = { ...noidBal, deposit_confirmations: 2, deposit_confirmed: true };
    const t3 = await ap.stepSwap("alice-c1c2");
    assert.equal(t3.action, "fund_noid");
    assert.equal(t3.ok, true);
    assert.deepEqual(actionLog.slice(2), [
      { action: "fund_noid", send: false },
      { action: "fund_noid", send: true },
    ]);
    const apDisk3 = JSON.parse(fs.readFileSync(path.join(env.solDir, "alice-c1c2.sol.autopilot.json"), "utf8"));
    assert.equal(apDisk3.sent_actions.includes("fund_noid"), true);

    // CRITICAL-2: Terminal swap with contract_slot_open: true -> waits cleanly in waiting_noid_sweep without dry-run spam!
    swap = { ...swap, phase: "refunded", isTerminal: true };
    noidBal = {
      deposit_covers: false,
      deposit_first_seen_tip: null,
      deposit_confirmations: 0,
      deposit_confirmed: false,
      plain_micronoid: 49_990_000,
      has_pending_record: false,
      contract_slot_open: true,
    };
    const beforeSweepCount = actionLog.length;
    const t4 = await ap.stepSwap("alice-c1c2");
    assert.equal(t4.action, "waiting_noid_sweep");
    assert.equal(actionLog.length, beforeSweepCount, "must NOT invoke sweep_noid dry-run while contract_slot_open is true");
    assert.equal(ap.status("alice-c1c2").armed, true);

    // Once contract_slot_open clears -> sweeps NOID -> disarms swept_done!
    noidBal = { ...noidBal, contract_slot_open: false };
    const t5 = await ap.stepSwap("alice-c1c2");
    assert.equal(t5.action, "sweep_noid");
    assert.equal(t5.ok, true);

    const t6 = await ap.stepSwap("alice-c1c2");
    assert.equal(t6.action, "swept_done");
    assert.equal(ap.status("alice-c1c2").armed, false);
  } finally {
    env.cleanup();
  }
});

test("17. [HIGH-2] Recover closedBy txid from .sol.json.wallet-recover.json after restart / maybe_sent + clearNeedsYou, and refuse symlink / malformed txid", async () => {
  const env = makeEnv();
  const { noidAddress } = require("./steps-fixtures/settings");
  const NOID_WALLET_ADDR = noidAddress(0x61);
  const NOID_PAYOUT = noidAddress(0x62);
  const REC_TXID = "d4".repeat(32);
  const MAYBE_TXID = "f9".repeat(32);

  try {
    // Part A: `maybe_sent` captures txid into refund_noid_txid AND persists across clearNeedsYou + restart!
    let swapA = makeSwap({
      id: "alice-h2-a",
      role: "alice",
      asset: "sol",
      phase: "noid_funded",
      noidFundedFinal: true,
      aliceNoid: NOID_WALLET_ADDR,
      hasNoidWallet: true,
      noidWalletAddress: NOID_WALLET_ADDR,
      noidPayout: NOID_PAYOUT,
      deadlineHeight: 1500,
    });
    const tickClosedA = [];
    const makeApA = () =>
      createSolAutopilot({
        solDir: env.solDir,
        liveJsPath: env.liveJsPath,
        tickCooldownMs: 0,
        readSwap: () => swapA,
        getRpcConfig: () => defaultRpcCfg(),
        runTick: async (_sw, rpcCfg, extra) => {
          const cb = (extra && extra.closedBy) || (rpcCfg && rpcCfg.closedBy) || null;
          tickClosedA.push(cb);
          if (cb === MAYBE_TXID) {
            swapA = { ...swapA, phase: "refunded", isTerminal: true };
          }
          return { ok: true, swap: swapA, tick: { action: { kind: "refund_noid" }, noid_tip: 1500 } };
        },
        runNoidBalance: async () => ({
          deposit_covers: false,
          deposit_confirmed: false,
          plain_micronoid: 0,
          has_pending_record: false,
          contract_slot_open: false,
        }),
        runAction: async (_sw, action, _rpcCfg, extra) => {
          if (action === "refund_noid" && extra.send) {
            return {
              ok: false,
              maybeSent: true,
              outcome: "maybe_sent",
              error: "node timed out after submit",
              result: { outcome: "maybe_sent", txid: MAYBE_TXID },
            };
          }
          return { ok: true, outcome: "dry_run", result: { outcome: "dry_run" } };
        },
      });

    const apA1 = makeApA();
    apA1.arm({
      swapId: "alice-h2-a",
      statements: { stay_on: true, no_manual_steps: true },
      typedAmount: "50 NOID",
    });

    const rMaybe = await apA1.stepSwap("alice-h2-a");
    assert.equal(rMaybe.action, "needs_you");
    assert.equal(apA1.status("alice-h2-a").needs_you, true);
    const apDiskA = JSON.parse(fs.readFileSync(path.join(env.solDir, "alice-h2-a.sol.autopilot.json"), "utf8"));
    assert.equal(apDiskA.refund_noid_txid, MAYBE_TXID, "maybe_sent must still capture refund_noid_txid");

    // User clears needs_you and restarts (fresh autopilot instance -> empty in-memory lastRefundTxid)
    apA1.clearNeedsYou("alice-h2-a");
    const apA2 = makeApA();
    const rAfterClear = await apA2.stepSwap("alice-h2-a");
    assert.ok(tickClosedA.includes(MAYBE_TXID), "restart after maybe_sent + clearNeedsYou must pass --closed-by");
    assert.equal(rAfterClear.action, "swept_done");

    // Part B: refund_noid_txid is NULL in approval file (e.g. manual refund_noid, Outcome::Done, or restart) ->
    // recovers --closed-by directly from <solDir>/<id>.sol.json.wallet-recover.json!
    let swapB = makeSwap({
      id: "alice-h2-b",
      role: "alice",
      asset: "sol",
      phase: "noid_funded",
      noidFundedFinal: true,
      aliceNoid: NOID_WALLET_ADDR,
      hasNoidWallet: true,
      noidWalletAddress: NOID_WALLET_ADDR,
      noidPayout: NOID_PAYOUT,
      deadlineHeight: 1500,
    });
    const recoverFileB = path.join(env.solDir, "alice-h2-b.sol.json.wallet-recover.json");
    fs.writeFileSync(
      recoverFileB,
      JSON.stringify({ version: 1, kind: "recover", txid: REC_TXID.toUpperCase() }),
      { mode: 0o600 }
    );
    const tickClosedB = [];
    const apB = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      tickCooldownMs: 0,
      readSwap: () => swapB,
      getRpcConfig: () => defaultRpcCfg(),
      runTick: async (_sw, rpcCfg, extra) => {
        const cb = (extra && extra.closedBy) || (rpcCfg && rpcCfg.closedBy) || null;
        tickClosedB.push(cb);
        if (cb === REC_TXID) {
          swapB = { ...swapB, phase: "refunded", isTerminal: true };
        }
        return { ok: true, swap: swapB, tick: { action: { kind: "refund_noid" }, noid_tip: 1505 } };
      },
      runNoidBalance: async () => ({
        deposit_covers: false,
        deposit_confirmed: false,
        plain_micronoid: 0,
        has_pending_record: false,
        contract_slot_open: false,
      }),
    });
    apB.arm({
      swapId: "alice-h2-b",
      statements: { stay_on: true, no_manual_steps: true },
      typedAmount: "50 NOID",
    });

    const rB = await apB.stepSwap("alice-h2-b");
    assert.deepEqual(tickClosedB, [REC_TXID], "must recover lowercased 64-hex txid from .sol.json.wallet-recover.json");
    assert.equal(rB.action, "swept_done");

    // Part C: Security — symlinked .wallet-recover.json and malformed/non-64-hex txid MUST be refused!
    const swapC = makeSwap({
      id: "alice-h2-c",
      role: "alice",
      asset: "sol",
      phase: "noid_funded",
      noidFundedFinal: true,
      aliceNoid: NOID_WALLET_ADDR,
      hasNoidWallet: true,
      noidWalletAddress: NOID_WALLET_ADDR,
      noidPayout: NOID_PAYOUT,
      deadlineHeight: 1500,
    });
    const outsideTarget = path.join(env.root, "outside-recover.json");
    fs.writeFileSync(outsideTarget, JSON.stringify({ version: 1, kind: "recover", txid: REC_TXID }), "utf8");
    const symRecover = path.join(env.solDir, "alice-h2-c.sol.json.wallet-recover.json");
    fs.symlinkSync(outsideTarget, symRecover);

    const tickClosedC = [];
    const apC = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      tickCooldownMs: 0,
      readSwap: () => swapC,
      getRpcConfig: () => defaultRpcCfg(),
      runTick: async (_sw, rpcCfg, extra) => {
        tickClosedC.push((extra && extra.closedBy) || (rpcCfg && rpcCfg.closedBy) || null);
        return { ok: true, swap: swapC, tick: { action: { kind: "wait" }, noid_tip: 1400 } };
      },
    });
    await apC.stepSwap("alice-h2-c");
    assert.deepEqual(tickClosedC, [null], "symlinked .wallet-recover.json MUST be refused");

    // Replace symlink with invalid non-64-hex txid
    fs.unlinkSync(symRecover);
    fs.writeFileSync(symRecover, JSON.stringify({ version: 1, kind: "recover", txid: "--evil-arg" }), { mode: 0o600 });
    await apC.stepSwap("alice-h2-c");
    assert.deepEqual(tickClosedC, [null, null], "non-64-hex txid in .wallet-recover.json MUST be rejected");

    // Wrong kind ("fund") MUST be rejected
    fs.writeFileSync(symRecover, JSON.stringify({ version: 1, kind: "fund", txid: REC_TXID }), { mode: 0o600 });
    await apC.stepSwap("alice-h2-c");
    assert.deepEqual(tickClosedC, [null, null, null], "non-recover SendKind in .wallet-recover.json MUST be rejected");
  } finally {
    env.cleanup();
  }
});

test("18. [P0-1] Autopilot fails closed on Bob-unsafe verdict, thrown tick, and stale/missing verdict (NEVER locks)", async () => {
  const env = makeEnv();
  try {
    let nowMs = 1_800_000_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    let actionCalls = 0;

    // 18a. Engine tick says "wait" (Bob unsafe: 30-day seller timelock) even though noidFundedFinal=true
    const unsafeSwap = makeSwap({
      id: "bob-unsafe-ap",
      role: "bob",
      asset: "sol",
      phase: "noid_funded",
      noidFundedFinal: true,
      clientRSelftestPassed: true,
      lastVerdict: {
        action: "wait",
        reason: "(I1) Bob unsafe: D - H_now = 127 blocks, needs >= 129640",
        blockers: ["(I1) Bob unsafe: D - H_now = 127 blocks, needs >= 129640"],
        noidTip: 1050,
        solTime: nowSec,
        checkedAt: nowSec,
        fresh: true,
      },
    });
    const apUnsafe = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      tickCooldownMs: 0,
      now: () => nowMs,
      readSwap: () => unsafeSwap,
      getRpcConfig: () => defaultRpcCfg(),
      runTick: async () => ({
        ok: true,
        swap: unsafeSwap,
        tick: {
          action: { kind: "wait", reason: "(I1) Bob unsafe: D - H_now = 127 blocks, needs >= 129640" },
          blockers: ["(I1) Bob unsafe: D - H_now = 127 blocks, needs >= 129640"],
          noid_tip: 1050,
        },
      }),
      runDepositPlan: async () => ({ ready: true, escrow_already_locked: false }),
      runAction: async () => {
        actionCalls += 1;
        return { ok: true, sent: true };
      },
    });
    apUnsafe.arm({
      swapId: "bob-unsafe-ap",
      statements: allStatementsFor(unsafeSwap),
      typedAmount: "0.5 SOL",
    });
    const rUnsafe = await apUnsafe.stepSwap("bob-unsafe-ap");
    assert.equal(rUnsafe.action, "waiting_verdict");
    assert.match(rUnsafe.reason, /Bob unsafe/i);
    assert.equal(actionCalls, 0, "Bob-unsafe verdict MUST never lock");

    // 18b. Live tick throws -> MUST fail closed (Claude 03:M-1), even if stale/fresh persisted verdict exists!
    const throwSwap = makeSwap({
      id: "bob-throw-ap",
      role: "bob",
      asset: "sol",
      phase: "noid_funded",
      noidFundedFinal: true,
      clientRSelftestPassed: true,
      lastVerdict: {
        action: "lock_sol",
        reason: null,
        blockers: [],
        noidTip: 1050,
        solTime: nowSec,
        checkedAt: nowSec,
        fresh: true,
      },
    });
    const apThrow = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      tickCooldownMs: 0,
      now: () => nowMs,
      readSwap: () => throwSwap,
      getRpcConfig: () => defaultRpcCfg(),
      runTick: async () => {
        throw new Error("RPC timeout during safety refresh");
      },
      runDepositPlan: async () => ({ ready: true, escrow_already_locked: false }),
      runAction: async () => {
        actionCalls += 1;
        return { ok: true, sent: true };
      },
    });
    apThrow.arm({
      swapId: "bob-throw-ap",
      statements: allStatementsFor(throwSwap),
      typedAmount: "0.5 SOL",
    });
    const rThrow = await apThrow.stepSwap("bob-throw-ap");
    assert.equal(rThrow.action, "waiting_tick_error");
    assert.equal(actionCalls, 0, "thrown tick MUST never fall through to lock");

    // 18c. Stale persisted verdict (>120s) without a fresh tick -> MUST refuse lock
    const staleSwap = makeSwap({
      id: "bob-stale-ap",
      role: "bob",
      asset: "sol",
      phase: "noid_funded",
      noidFundedFinal: true,
      clientRSelftestPassed: true,
      lastVerdict: {
        action: "lock_sol",
        reason: null,
        blockers: [],
        noidTip: 1050,
        solTime: nowSec - 200,
        checkedAt: nowSec - 200,
        fresh: false,
      },
    });
    const apStale = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      now: () => nowMs,
      readSwap: () => staleSwap,
      getRpcConfig: () => defaultRpcCfg(),
      runDepositPlan: async () => ({ ready: true, escrow_already_locked: false }),
      runAction: async () => {
        actionCalls += 1;
        return { ok: true, sent: true };
      },
    });
    apStale.arm({
      swapId: "bob-stale-ap",
      statements: allStatementsFor(staleSwap),
      typedAmount: "0.5 SOL",
    });
    const rStale = await apStale.stepSwap("bob-stale-ap");
    assert.equal(rStale.action, "waiting_verdict");
    assert.equal(rStale.code, "VERDICT_STALE");
    assert.equal(actionCalls, 0, "stale verdict MUST never lock");

    // 18d. Unusable Parano1d RPC on current tick -> MUST refuse lock (`waiting_rpc`) even with fresh (<120s) verdict!
    const noNoidRpcSwap = makeSwap({
      id: "bob-nonoid-ap",
      role: "bob",
      asset: "sol",
      phase: "noid_funded",
      noidFundedFinal: true,
      clientRSelftestPassed: true,
      lastVerdict: {
        action: "lock_sol",
        reason: null,
        blockers: [],
        noidTip: 1050,
        solTime: nowSec,
        checkedAt: nowSec,
        fresh: true,
      },
    });
    const apNoNoidRpc = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      now: () => nowMs,
      readSwap: () => noNoidRpcSwap,
      getRpcConfig: () => defaultRpcCfg({ noidRpc: "", noidRpc2: "" }),
      runDepositPlan: async () => ({ ready: true, escrow_already_locked: false }),
      runAction: async () => {
        actionCalls += 1;
        return { ok: true, sent: true };
      },
    });
    apNoNoidRpc.arm({
      swapId: "bob-nonoid-ap",
      statements: allStatementsFor(noNoidRpcSwap),
      typedAmount: "0.5 SOL",
    });
    const rNoNoid = await apNoNoidRpc.stepSwap("bob-nonoid-ap");
    assert.equal(rNoNoid.action, "waiting_rpc");
    assert.equal(actionCalls, 0, "missing Parano1d RPC MUST never lock off prior verdict");
  } finally {
    env.cleanup();
  }
});

test("19. [AG B-M2] Settled SPL swap closes empty 0-balance source ATA to reclaim rent BEFORE draining SOL", async () => {
  const env = makeEnv();
  try {
    let swap = makeSwap({
      id: "bob-usdc-rent",
      role: "bob",
      asset: "usdc",
      phase: "sol_locked",
      noidFundedFinal: true,
      clientRSelftestPassed: true,
    });
    let ataExists = true;
    let solLamports = "3000000";
    const sweepCalls = [];

    const ap = createSolAutopilot({
      solDir: env.solDir,
      liveJsPath: env.liveJsPath,
      readSwap: () => swap,
      getRpcConfig: () => defaultRpcCfg(),
      runDepositPlan: async () => ({
        ready: true,
        token_balance_units: "0",
        ata_exists: ataExists,
        ata_frozen: false,
        sol_balance_lamports: solLamports,
      }),
      runSweep: async (_s, asset, to, _rpc, extra) => {
        sweepCalls.push({ asset, to, send: extra.send, closeAta: extra.closeAta });
        return { ok: true, sent: extra.send, confirmed: extra.send };
      },
    });
    ap.arm({
      swapId: "bob-usdc-rent",
      statements: allStatementsFor(swap),
      typedAmount: "100 USDC",
      autoSweep: true,
      sweepTo: PAYOUT_BOB_B58,
    });
    swap = { ...swap, phase: "settled", isTerminal: true };

    // Tick 1: 0 USDC but empty ATA exists -> runs close-only USDC sweep FIRST (does NOT sweep SOL yet)
    const r1 = await ap.stepSwap("bob-usdc-rent");
    assert.equal(r1.ok, true);
    assert.equal(ap.status("bob-usdc-rent").last_step, "close_spl_ata");
    assert.deepEqual(
      sweepCalls.map((c) => `${c.asset}:${c.send ? "send" : "dry"}:close=${c.closeAta}`),
      ["usdc:dry:close=true", "usdc:send:close=true"]
    );

    // Tick 2: ATA closed & rent reclaimed into SOL balance -> now sweeps ALL SOL and disarms!
    ataExists = false;
    solLamports = "5034280";
    const r2 = await ap.stepSwap("bob-usdc-rent");
    assert.equal(r2.action, "swept_done");
    assert.deepEqual(
      sweepCalls.slice(-2).map((c) => `${c.asset}:${c.send ? "send" : "dry"}`),
      ["sol:dry", "sol:send"]
    );
  } finally {
    env.cleanup();
  }
});
