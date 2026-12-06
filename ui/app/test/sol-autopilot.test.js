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
    contractRoot: "22".repeat(32),
    noidFundedFinal: false,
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

function allStatementsFor(swap) {
  const out = {};
  for (const s of requiredSolStatements(swap)) out[s.id] = true;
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
        return { ok: true, swap };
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
      swap = { ...swap, phase: "noid_funded", noidFundedFinal: true };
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
      statements: allStatementsFor(swap),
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
  const raw = {
    version: 1,
    chain: "solana",
    role,
    phase: overrides.phase || "noid_funded",
    created_at: 1796550000,
    noid_funded_final: overrides.noid_funded_final !== undefined ? overrides.noid_funded_final : true,
    client_r_selftest: overrides.client_r_selftest !== undefined ? overrides.client_r_selftest : { passed_at: 1796550010 },
    public: {
      contract_version: 1,
      contract_root: "22".repeat(32),
      claim_authority: "33".repeat(32),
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
