"use strict";
// R2, the signed "oldest safe version" notice: it refuses to START a swap (the form, a board slot, Bob's invitation save, `prepare` and `join` while the role's swap file does not exist) and
// refuses nothing of a swap that is running. The proof test for section 10: every spend, sweep, recovery, tick and watch passes with the flag set.
const test = require("node:test");
const assert = require("node:assert/strict");
const { makeEnv } = require("./program-harness");
const N = require("../lib/newswapnotice");
const { createStepExecutor } = require("../lib/stepexec");
const { createRunJsonSource } = require("../lib/settingsource");
const { AuditLog } = require("../lib/audit");
const { TABLE, WALLET_TABLE, BOARD_TABLE, BY_ID } = require("../lib/actions");
const { Autopilot } = require("../lib/autopilot");
const { NOID_PAYOUT, ETH_PAYOUT, BOB_NOID } = require("./steps-fixtures/settings");

const PIN = "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF";
const FORM = () => ({ role: "alice", profile: "sepolia", contract_version: 1, noid_amount: "5", eth_amount: "0.001", contract: PIN, bob_noid: BOB_NOID, bob_eth: "0x" + "b2".repeat(20), noid_payout: NOID_PAYOUT, eth_payout: ETH_PAYOUT, single_node_ok: false });
const NOTE = "This version has a flaw in its lock check.";
const flag = (env, o = {}) => {
  env.program.updateStatus = () => ({ state: "none", latest: null, url: null, unsafeForNewSwaps: true, unsafeNote: NOTE, ...o });
};

test("the reader: unsafe only for a strict true; the note must pass the release file's rules (280 characters, no control character), else it is null and unreadable", () => {
  const mk = (u) => ({ updateStatus: () => u });
  assert.deepEqual(N.read(mk({ unsafeForNewSwaps: false, unsafeNote: "x" })), { unsafe: false, note: null, note_unreadable: false, why: null });
  assert.equal(N.read(mk({ unsafeForNewSwaps: "true" })).unsafe, false);
  assert.equal(N.read({}).unsafe, false);
  assert.equal(N.read({ updateStatus: () => { throw new Error("x"); } }).unsafe, false);
  assert.equal(N.read(mk(null)).unsafe, false);
  const ok = N.read(mk({ unsafeForNewSwaps: true, unsafeNote: NOTE }));
  assert.deepEqual([ok.unsafe, ok.note, ok.note_unreadable], [true, NOTE, false]);
  assert.equal(ok.why, "New swaps are paused in this version by a signed security notice. Update the program to start one. Swaps already running go on as usual.");
  const long = N.read(mk({ unsafeForNewSwaps: true, unsafeNote: "a".repeat(281) }));
  assert.deepEqual([long.unsafe, long.note, long.note_unreadable], [true, null, true]);
  assert.equal(N.read(mk({ unsafeForNewSwaps: true, unsafeNote: "a".repeat(280) })).note, "a".repeat(280));
  for (const bad of ["line\nbreak", "tab\there", "nul\u0000", "bidi‮", "sep ", "\u0085next"]) assert.equal(N.read(mk({ unsafeForNewSwaps: true, unsafeNote: bad })).note, null, JSON.stringify(bad));
  assert.equal(N.read(mk({ unsafeForNewSwaps: true, unsafeNote: "" })).note, null);
  assert.equal(N.read(mk({ unsafeForNewSwaps: true, unsafeNote: 5 })).note, null);
});

test("GET /api/program: update carries unsafe and the note; new_swap_allowed gives the reason; the vault's own reasons keep priority", async () => {
  const env = makeEnv();
  try {
    const { api } = await env.start();
    let r = await api("GET", "/api/program");
    assert.deepEqual([r.body.update.unsafe, r.body.update.note, r.body.new_swap_allowed.ok], [false, null, true]);
    flag(env);
    r = await api("GET", "/api/program");
    assert.equal(r.body.update.unsafe, true);
    assert.equal(r.body.update.note, NOTE);
    assert.deepEqual(r.body.new_swap_allowed, { ok: false, why: N.REASON });
    env.vaultState.confirmed = false; // the vault's own reason first
    r = await api("GET", "/api/program");
    assert.equal(r.body.new_swap_allowed.ok, false);
    assert.match(r.body.new_swap_allowed.why, /recovery code/);
    env.vaultState.confirmed = true;
    flag(env, { unsafeNote: "x".repeat(281) });
    r = await api("GET", "/api/program");
    assert.deepEqual([r.body.update.unsafe, r.body.update.note, r.body.update.note_unreadable], [true, null, true]);
    // the notice goes with the update: not unsafe, no box
    env.program.updateStatus = () => ({ state: "none", latest: null, url: null, unsafeForNewSwaps: false, unsafeNote: null });
    r = await api("GET", "/api/program");
    assert.deepEqual([r.body.update.unsafe, r.body.new_swap_allowed.ok], [false, true]);
  } finally {
    await env.cleanup();
  }
});

test("with the flag set the form, a board slot and the invitation save refuse with 409 and the reason; nothing is made", async () => {
  const env = makeEnv();
  try {
    const bob = env.addSwap({ role: "bob" });
    const { api } = await env.start();
    flag(env);
    const before = (await api("GET", "/api/program")).body.swaps.length;
    let r = await api("POST", "/api/newswap", { fields: FORM() });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, N.REASON);
    r = await api("POST", "/api/board/slot", { role: "alice" });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, N.REASON);
    await api("POST", "/api/program/open", { what: "help" });
    r = await api("POST", "/api/invitation/save", { swap: bob.id });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, N.REASON);
    assert.equal((await api("GET", "/api/program")).body.swaps.length, before, "no folder was made");
    // the flag gone: the form works again
    env.program.updateStatus = () => ({ state: "none", unsafeForNewSwaps: false, unsafeNote: null });
    r = await api("POST", "/api/newswap", { fields: FORM() });
    assert.equal(r.status, 200);
  } finally {
    await env.cleanup();
  }
});

test("prepare and join are refused while the role's swap file does not exist; they pass once it does", async () => {
  const env = makeEnv();
  try {
    flag(env);
    for (const [role, id] of [["alice", "prepare"], ["bob", "join"]]) {
      const sw = env.addSwap({ role });
      const source = createRunJsonSource({ dir: sw.dir });
      const executor = createStepExecutor({ program: env.program, swap: { id: sw.id, dir: sw.dir, settingsSource: source, audit: new AuditLog(sw.pub, { role }) }, steps: env.steps });
      let c = executor.precheck(BY_ID.get(id), {});
      assert.equal(c.ok, false, id);
      assert.equal(c.status, 409);
      assert.equal(c.tag, "new_swap_notice");
      assert.equal(c.why, N.REASON);
      const r = await executor.run(BY_ID.get(id), { bundlePath: "/x/alice.bundle.json" });
      assert.equal(r.refused, true);
      assert.equal(env.steps.calls.length, 0, "no step was called");
      env.swapFile(sw, role);
      c = executor.precheck(BY_ID.get(id), {});
      assert.equal(c.ok, true, `${id} with an existing swap file is a step of a swap that exists`);
    }
  } finally {
    await env.cleanup();
  }
});

test("the proof for section 10: every other entry of the tables (each spend, the recovery, the three sweeps, the ticks, the watch, the setup steps) is never refused by the notice", async () => {
  const env = makeEnv();
  try {
    flag(env);
    for (const role of ["alice", "bob"]) {
      const sw = env.addSwap({ role });
      env.swapFile(sw, role);
      const source = createRunJsonSource({ dir: sw.dir });
      const executor = createStepExecutor({ program: env.program, swap: { id: sw.id, dir: sw.dir, settingsSource: source, audit: new AuditLog(sw.pub, { role }) }, steps: env.steps });
      for (const e of [...TABLE, ...WALLET_TABLE, ...BOARD_TABLE]) {
        const c = executor.precheck(e, {});
        assert.notEqual(c.tag, "new_swap_notice", `${role} ${e.id}`);
      }
      for (const id of ["watch-start", "watch-stop"]) assert.notEqual(executor.precheck({ id, group: "watch" }, {}).tag, "new_swap_notice", id);
    }
    // and for a role whose file is missing, nothing but prepare and join is refused by the notice
    const sw = env.addSwap({ role: "alice" });
    const executor = createStepExecutor({ program: env.program, swap: { id: sw.id, dir: sw.dir, settingsSource: createRunJsonSource({ dir: sw.dir }), audit: new AuditLog(sw.pub, { role: "alice" }) }, steps: env.steps });
    const refused = [...TABLE, ...WALLET_TABLE, ...BOARD_TABLE].filter((e) => executor.precheck(e, {}).tag === "new_swap_notice").map((e) => e.id);
    assert.deepEqual(refused, ["prepare"]);
  } finally {
    await env.cleanup();
  }
});

test("the deposit watch and the autopilot's steps do not read the notice at all (a static look: only the entry points name it)", () => {
  const fs = require("fs");
  const path = require("path");
  const lib = path.join(__dirname, "..", "lib");
  const users = fs.readdirSync(lib).filter((n) => n.endsWith(".js") && /newswapnotice/.test(fs.readFileSync(path.join(lib, n), "utf8"))).sort();
  assert.deepEqual(users, ["stepexec.js", "swapset.js"]);
  assert.ok(typeof Autopilot === "function");
  assert.ok(!/newswapnotice/.test(fs.readFileSync(path.join(lib, "autopilot.js"), "utf8")));
  assert.ok(!/newswapnotice/.test(fs.readFileSync(path.join(lib, "actions.js"), "utf8")));
});

test("GET /api/run carries the notice for the card; a note that fails the rules is null", async () => {
  const env = makeEnv();
  try {
    const sw = env.addSwap({ role: "alice" });
    const { api } = await env.start();
    flag(env);
    let r = await api("GET", `/api/run?swap=${sw.id}`);
    assert.deepEqual(r.body.program.notice, { unsafe: true, note: NOTE, note_unreadable: false });
    flag(env, { unsafeNote: "a\nb" });
    r = await api("GET", `/api/run?swap=${sw.id}`);
    assert.deepEqual(r.body.program.notice, { unsafe: true, note: null, note_unreadable: true });
  } finally {
    await env.cleanup();
  }
});

test("V5 Phase A audit: every new-swap/offer/board/handover/SOL/BTC creation entry point refuses when unsafeForNewSwaps is true, while cancel/withdraw/existing-swap stay allowed", async () => {
  const { createProgramHandoverCallbacks } = require("../server");
  const programsettings = require("../lib/programsettings");
  const { FakeNetwork } = require("./board-fake-relay");
  const { CONTRACT } = require("./steps-fixtures/settings");
  const env = makeEnv();
  try {
    const bob = env.addSwap({ role: "bob" });
    const relays = ["wss://r1.relays.net", "wss://r2.relays.org"];
    const net = new FakeNetwork();
    for (const u of relays) net.add(u);
    env.setProgramSettings({
      ...programsettings.defaults(),
      noid_payout: NOID_PAYOUT,
      eth_payout: ETH_PAYOUT,
      bob_noid: BOB_NOID,
      board: { ...programsettings.defaults().board, relays, pinned_htlc: { 11155111: CONTRACT } },
    });
    env.vaultState.invite = "11".repeat(32);

    let chooseCalls = 0;
    env.program.chooseBundleFile = async () => {
      chooseCalls += 1;
      return "/tmp/fake.bundle.json";
    };

    const { api } = await env.start({
      boardDeps: { WebSocket: net.WebSocket, fetchInfo: net.fetchInfo, readTip: async () => 1000 },
    });

    // Open a board slot BEFORE the pause arrives
    const slotRes = await api("POST", "/api/board/slot", { role: "alice" });
    assert.equal(slotRes.status, 200);
    const slotId = slotRes.body.swap;

    // Now activate the signed security pause notice!
    flag(env);

    // 1. Existing board slot: post & take MUST be refused (409), cancel MUST stay allowed (200)
    const boardPost = await api("POST", "/api/board", { swap: slotId, op: "post", noid_micro: "1000000", wei: "1000000000000000" });
    assert.equal(boardPost.status, 409);
    assert.equal(boardPost.body.error, N.REASON);

    const boardTake = await api("POST", "/api/board", { swap: slotId, op: "take", offer_id: "aa".repeat(32) });
    assert.equal(boardTake.status, 409);
    assert.equal(boardTake.body.error, N.REASON);

    const boardCancel = await api("POST", "/api/board", { swap: slotId, op: "cancel" });
    assert.notEqual(boardCancel.body.error, N.REASON, "board cancel must never be blocked by newSwapNotice");

    // 2. EVM invitation/code + offerpost preview/post/republish + /api/swaps/:id/offer/post all refused (409)
    for (const [p, body] of [
      ["/api/invitation/code", { swap: bob.id }],
      ["/api/offerpost/preview", { swap: bob.id }],
      ["/api/offerpost/post", { swap: bob.id, digest: "0".repeat(64) }],
      [`/api/swaps/${bob.id}/offer/post`, { digest: "0".repeat(64) }],
      ["/api/offerpost/status", { swap: bob.id, status: "open" }],
    ]) {
      const r = await api("POST", p, body);
      assert.equal(r.status, 409, `${p} must refuse with 409 when unsafeForNewSwaps is true`);
      assert.equal(r.body.error, N.REASON, `${p} error text`);
    }

    // 3. Orderbook post refused (409), while status withdrawal is never blocked by the notice
    const obPost = await api("POST", "/api/orderbook/post", {
      side: "sell_noid",
      chain: "eth",
      network: "sepolia",
      asset: "ETH",
      noid_amount: "10",
      quote_amount: "0.01",
      confirm: "0".repeat(64),
    });
    assert.equal(obPost.status, 409);
    assert.equal(obPost.body.error, N.REASON);

    const obWithdraw = await api("POST", "/api/orderbook/status", { status: "withdrawn" });
    assert.notEqual(obWithdraw.body.error, N.REASON, "orderbook withdrawal must not be blocked by newSwapNotice");

    // 4. Orderbook handover take refused (403 NEW_SWAP_PAUSED), cancel is never blocked by the notice
    const hoTake = await api("POST", "/api/orderbook/handover/take", {
      offer_id: "bb".repeat(32),
      invite: "no1dinv1:placeholder-invite-code",
      chain: "eth",
      handover_pub: "cc".repeat(32),
      handover_v: 1,
    });
    assert.equal(hoTake.status, 403);
    assert.equal(hoTake.body.code, "NEW_SWAP_PAUSED");

    const hoCancel = await api("POST", "/api/orderbook/handover/cancel", { offer_id: "bb".repeat(32) });
    assert.equal(hoCancel.status, 404, "cancel reaches normal handler, never blocked by notice");

    // 5. Maker incoming handover callback signAddresses refuses when paused
    const cbs = createProgramHandoverCallbacks({ program: env.program, swapSet: null });
    await assert.rejects(
      () => cbs.signAddresses({ chainFamily: "evm" }, "no1d-swap-evm-v1\n" + "a".repeat(64) + "\n" + "b".repeat(64)),
      (err) => err && err.code === "NEW_SWAP_PAUSED" && err.message === N.REASON,
    );

    // 6. Solana new offer / encode / swap create refused (409)
    const solPrep = await api("POST", "/api/sol/offer/prepare", { asset: "SOL", noid_amount: "10", amount: "0.1", bob_noid: BOB_NOID });
    assert.equal(solPrep.status, 409);
    assert.equal(solPrep.body.error, N.REASON);

    const solEnc = await api("POST", "/api/sol/invitation/encode", {
      profile: "sol-devnet",
      asset: "SOL",
      noid_amount: "10",
      sol_amount: "0.1",
      bob_noid: BOB_NOID,
      bob_sol: "11111111111111111111111111111111",
    });
    assert.equal(solEnc.status, 409);
    assert.equal(solEnc.body.error, N.REASON);

    const solCreate = await api("POST", "/api/sol/swaps/create", {
      id: "paused-sol",
      role: "alice",
      profile: "sol-devnet",
      asset: "sol",
      alice_receiver: "11111111111111111111111111111111",
      bob_sender: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
      alice_noid: NOID_PAYOUT,
      bob_noid: BOB_NOID,
      noid_amount: "1",
      sol_amount: "0.1",
    });
    assert.equal(solCreate.status, 409);
    assert.equal(solCreate.body.error, N.REASON);

    // 7. Bitcoin encode / keygen / swap create refused (409)
    const btcEnc = await api("POST", "/api/btc/invitation/encode", {
      profile: "btc-signet",
      noid_amount: "10",
      btc_amount: "0.001",
      bob_noid: BOB_NOID,
      bob_btc_pubkey: "02" + "11".repeat(32),
    });
    assert.equal(btcEnc.status, 409);
    assert.equal(btcEnc.body.error, N.REASON);

    const btcKeygen = await api("POST", "/api/btc/keygen", { profile: "btc-signet", name: "paused-key" });
    assert.equal(btcKeygen.status, 409);
    assert.equal(btcKeygen.body.error, N.REASON);

    const btcCreate = await api("POST", "/api/btc/swaps/create", {
      id: "paused-btc",
      role: "alice",
      profile: "btc-signet",
      alice_btc_pubkey: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
      bob_btc_pubkey: "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5",
      alice_noid: NOID_PAYOUT,
      bob_noid: BOB_NOID,
      noid_amount: "1",
      btc_amount: "0.001",
      locktime: 200000,
    });
    assert.equal(btcCreate.status, 409);
    assert.equal(btcCreate.body.error, N.REASON);

    // 8. POST /api/action { id: "join" } before bob.swap.json exists refuses early without popping OS bundle dialog
    const joinRes = await api("POST", "/api/action", { swap: bob.id, id: "join" });
    assert.equal(joinRes.status, 409);
    assert.equal(joinRes.body.error, N.REASON);
    assert.equal(chooseCalls, 0, "paused join must refuse before invoking chooseBundleFile");
  } finally {
    await env.cleanup();
  }
});
