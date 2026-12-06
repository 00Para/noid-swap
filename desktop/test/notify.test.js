"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFakeElectron } = require("./fake-electron");
const { createNotifier, TEXTS, CRASH_TEXT, RATE_MS, SWAP_ID, URGENT_KINDS } = require("../lib/notify");

const ID = "d".repeat(32);

test("fixed texts only, one per kind per swap per ten minutes", () => {
  const electron = createFakeElectron();
  let t = 0;
  const n = createNotifier({ Notification: electron.Notification, now: () => t });
  assert.equal(n.notify("alert", ID), true);
  assert.equal(n.notify("alert", ID), false, "rate limited");
  assert.equal(n.notify("alarm", ID), true, "another kind");
  assert.equal(n.notify("alert", "e".repeat(32)), true, "another swap");
  t += 10 * 60 * 1000 - 1;
  assert.equal(n.notify("alert", ID), false);
  t += 1;
  assert.equal(n.notify("alert", ID), true);
  assert.deepEqual(electron.notifications.map((x) => x.options.body), [TEXTS.alert, TEXTS.alarm, TEXTS.alert, TEXTS.alert]);
  assert.equal(TEXTS.alert, "A swap needs a look.");
  assert.equal(TEXTS.alarm, "A swap needs you now.");
  assert.equal(TEXTS.needs_you, "A swap is waiting for you.");
  assert.equal(TEXTS.done, "A swap has finished.");
});

test("an unknown kind is ignored; a bad swap id never reaches the text", () => {
  const electron = createFakeElectron();
  const n = createNotifier({ Notification: electron.Notification, now: () => 0 });
  assert.equal(n.notify("tick line: 5 NOID", ID), false);
  assert.equal(n.notify("done", "../../x"), true);
  assert.equal(electron.notifications.length, 1);
  assert.ok(!JSON.stringify(electron.notifications[0].options).includes(".."));
});

test("a click calls back with the swap id; the notice is shown", () => {
  const electron = createFakeElectron();
  const clicks = [];
  const n = createNotifier({ Notification: electron.Notification, now: () => 0, onClick: (id) => clicks.push(id) });
  n.notify("needs_you", ID);
  const note = electron.notifications[0];
  assert.equal(note.shown, true);
  note.emit("click");
  assert.deepEqual(clicks, [ID]);
});

test("the crash notice is not rate limited and names no swap", () => {
  const electron = createFakeElectron();
  const n = createNotifier({ Notification: electron.Notification, now: () => 0 });
  n.crashNotice();
  n.crashNotice();
  assert.equal(electron.notifications.length, 2);
  assert.equal(electron.notifications[0].options.body, CRASH_TEXT);
});

test("no notification when the system does not support them", () => {
  const electron = createFakeElectron({ notificationsSupported: false });
  const n = createNotifier({ Notification: electron.Notification, now: () => 0 });
  assert.equal(n.notify("done", ID), false);
  assert.equal(electron.notifications.length, 0);
});

test("the tray notice is fixed text that names the tray's Quit", () => {
  const { TRAY_TEXT } = require("../lib/notify");
  const electron = createFakeElectron();
  const n = createNotifier({ Notification: electron.Notification, now: () => 0 });
  assert.equal(n.trayNotice(), true);
  assert.equal(electron.notifications[0].options.body, TRAY_TEXT);
  assert.match(TRAY_TEXT, /still running in the tray because a swap is in progress\. To quit, use Quit in the tray menu\./);
});

test("Solana swap IDs: accepts sol:<1..64 safe chars including single dots> and strictly rejects leading dots, '..', traversal, separators, spaces, and extra colons", () => {
  const valid = [
    "a".repeat(32),
    "0123456789abcdef0123456789abcdef",
    "sol:a",
    "sol:swap-1_devnet",
    "sol:swap-v1.0",
    "sol:a.b",
    "sol:" + "A".repeat(64),
  ];
  for (const id of valid) assert.equal(SWAP_ID.test(id), true, `should accept ${id}`);

  const invalid = [
    "",
    "sol:",
    "sol:" + "a".repeat(65),
    "sol:..",
    "sol:.hidden",
    "sol:-bad",
    "sol:_bad",
    "sol:../escape",
    "sol:a..b",
    "sol:a/b",
    "sol:a\\b",
    "sol:a b",
    "sol:a:b",
    "sol:foo\nbar",
    "btc:swap1",
    "../../x",
  ];
  for (const id of invalid) assert.equal(SWAP_ID.test(id), false, `should reject ${JSON.stringify(id)}`);

  const electron = createFakeElectron();
  const clicks = [];
  const n = createNotifier({ Notification: electron.Notification, now: () => 0, onClick: (id) => clicks.push(id) });

  assert.equal(n.notify("counterparty_locked", "sol:my_swap-42"), true);
  assert.equal(n.notify("counterparty_funded", "sol:swap-v1.0"), true);
  assert.equal(n.notify("secret_revealed", "sol:../evil"), true);
  assert.equal(n.notify("done", "sol:.hidden"), true);
  assert.equal(n.notify("alert", "sol:a..b"), true);
  for (const note of electron.notifications) note.emit("click");
  assert.deepEqual(
    clicks,
    ["sol:my_swap-42", "sol:swap-v1.0", null, null, null],
    "valid sol: ids (including dotted sol:swap-v1.0) reach onClick; invalid ids become null",
  );
  assert.ok(!JSON.stringify(electron.notifications[2].options).includes("evil"));
});

test("milestone texts are fixed and separate urgent cooldown never gets suppressed by informational notices", () => {
  assert.equal(TEXTS.counterparty_funded, "Counterparty funded on Parano1d — waiting for finality.");
  assert.equal(TEXTS.counterparty_locked, "Counterparty locked on-chain — waiting for finality.");
  assert.equal(TEXTS.secret_revealed, "Secret revealed — claiming your funds now.");
  assert.equal(TEXTS.deadline_closing, "Swap deadline is getting close — check your swap now.");
  for (const k of ["alarm", "late_claim", "secret_revealed", "deadline_closing"]) {
    assert.equal(URGENT_KINDS.has(k), true, `${k} must be urgent`);
  }

  const electron = createFakeElectron();
  let t = 1_000_000;
  const n = createNotifier({ Notification: electron.Notification, now: () => t });
  const solId = "sol:live_swap-1";

  // Informational notices fire and rate-limit their own kind
  assert.equal(n.notify("counterparty_funded", solId), true);
  assert.equal(n.notify("counterparty_funded", solId), false, "same info kind rate-limited");
  assert.equal(n.notify("counterparty_locked", solId), true);
  assert.equal(n.notify("needs_you", solId), true);

  // Immediately after informational notices (same timestamp & same swap), urgent alerts MUST NOT be suppressed
  assert.equal(n.notify("secret_revealed", solId), true);
  assert.equal(n.notify("late_claim", solId), true);
  assert.equal(n.notify("deadline_closing", solId), true);

  // Urgent kinds still rate-limit duplicates of the same urgent kind within RATE_MS
  assert.equal(n.notify("secret_revealed", solId), false);
  assert.equal(n.notify("late_claim", solId), false);
  assert.equal(n.notify("deadline_closing", solId), false);

  // Another swap ID is independent
  assert.equal(n.notify("secret_revealed", "sol:live_swap-2"), true);

  // After RATE_MS elapses, both info and urgent kinds can fire again
  t += RATE_MS;
  assert.equal(n.notify("counterparty_funded", solId), true);
  assert.equal(n.notify("secret_revealed", solId), true);
});

test("SwapSet.notifyChanges emits milestone notifications only on live phase transitions without startup spam", async () => {
  const { makeEnv } = require("../../ui/app/test/program-harness");
  const { SwapSet } = require("../../ui/app/lib/swapset");
  const { mkTick } = require("../../ui/app/test/helpers");

  const env = makeEnv();
  try {
    const bob = env.addSwap({ role: "bob" });
    const alice = env.addSwap({ role: "alice" });
    const alreadyFunded = env.addSwap({ role: "bob" });
    env.swapFile(bob, "bob");
    env.swapFile(alice, "alice");
    env.swapFile(alreadyFunded, "bob");

    // Pre-existing phases before scan/startup
    env.writeTick(bob, "bob", mkTick({ phase: "received" }));
    env.writeTick(alice, "alice", mkTick({ phase: "funding_final" }));
    env.writeTick(alreadyFunded, "bob", mkTick({ phase: "funded" }));

    const set = new SwapSet({ program: env.program, deps: env.deps() });
    set.scan();

    // No startup spam for pre-existing states (including alreadyFunded in "funded")
    set.notifyChanges();
    assert.deepEqual(env.notes, []);

    // Bob live transition: received -> funded => counterparty_funded (once)
    env.writeTick(bob, "bob", mkTick({ phase: "funded" }));
    set.get(bob.id).snapshot = null;
    set.notifyChanges();
    set.notifyChanges();
    assert.deepEqual(env.notes, [{ kind: "counterparty_funded", swapId: bob.id }]);

    // Alice live transition: funding_final -> lock_seen => counterparty_locked (once)
    env.writeTick(alice, "alice", mkTick({ phase: "lock_seen" }));
    set.get(alice.id).snapshot = null;
    set.notifyChanges();
    set.notifyChanges();
    assert.deepEqual(env.notes.at(-1), { kind: "counterparty_locked", swapId: alice.id });
    assert.equal(env.notes.length, 2);

    // Bob live transition: funded -> locked -> secret_seen => secret_revealed (once)
    env.writeTick(bob, "bob", mkTick({ phase: "locked" }));
    set.get(bob.id).snapshot = null;
    set.notifyChanges();
    assert.equal(env.notes.length, 2);

    env.writeTick(bob, "bob", mkTick({ phase: "secret_seen" }));
    set.get(bob.id).snapshot = null;
    set.notifyChanges();
    set.notifyChanges();
    assert.deepEqual(env.notes.at(-1), { kind: "secret_revealed", swapId: bob.id });
    assert.equal(env.notes.length, 3);

    // Alice funding her OWN swap (created -> funded) must NOT emit counterparty_funded
    const aliceNew = env.addSwap({ role: "alice" });
    env.swapFile(aliceNew, "alice");
    env.writeTick(aliceNew, "alice", mkTick({ phase: "created" }));
    set.scan();
    env.writeTick(aliceNew, "alice", mkTick({ phase: "funded" }));
    set.get(aliceNew.id).snapshot = null;
    set.notifyChanges();
    assert.equal(env.notes.length, 3);

    await set.stopAll();
  } finally {
    await env.cleanup();
  }
});

test("SwapSet.notifyChanges [M-6]: notifies first-tick milestones on newly created swaps and direct funding_final -> lock_final without double-firing", async () => {
  const { makeEnv } = require("../../ui/app/test/program-harness");
  const { SwapSet } = require("../../ui/app/lib/swapset");
  const { mkTick } = require("../../ui/app/test/helpers");

  const env = makeEnv();
  try {
    // Pre-existing swaps on disk at startup (boot scan)
    const bootBobNoTick = env.addSwap({ role: "bob" });
    const bootAliceDirect = env.addSwap({ role: "alice" });
    const bootAliceTwoStep = env.addSwap({ role: "alice" });
    env.swapFile(bootBobNoTick, "bob");
    env.swapFile(bootAliceDirect, "alice");
    env.swapFile(bootAliceTwoStep, "alice");
    // bootBobNoTick intentionally has NO tick at boot (phase === null, startupSeeded === true)
    env.writeTick(bootAliceDirect, "alice", mkTick({ phase: "funding_final" }));
    env.writeTick(bootAliceTwoStep, "alice", mkTick({ phase: "funding_final" }));

    const set = new SwapSet({ program: env.program, deps: env.deps() });
    set.scan();
    set.notifyChanges();
    assert.deepEqual(env.notes, []);

    // Startup-seeded swap with no tick on boot does NOT spam when its first boot tick arrives
    env.writeTick(bootBobNoTick, "bob", mkTick({ phase: "funded" }));
    set.get(bootBobNoTick.id).snapshot = null;
    set.notifyChanges();
    assert.deepEqual(env.notes, [], "startup-seeded swap must not spam on its initial boot tick");

    // Alice jumping directly funding_final -> lock_final emits counterparty_locked once
    env.writeTick(bootAliceDirect, "alice", mkTick({ phase: "lock_final" }));
    set.get(bootAliceDirect.id).snapshot = null;
    set.notifyChanges();
    set.notifyChanges();
    assert.deepEqual(env.notes, [{ kind: "counterparty_locked", swapId: bootAliceDirect.id }]);

    // Alice going funding_final -> lock_seen -> lock_final emits counterparty_locked ONLY once (never double-fires)
    env.writeTick(bootAliceTwoStep, "alice", mkTick({ phase: "lock_seen" }));
    set.get(bootAliceTwoStep.id).snapshot = null;
    set.notifyChanges();
    assert.deepEqual(env.notes.at(-1), { kind: "counterparty_locked", swapId: bootAliceTwoStep.id });
    assert.equal(env.notes.length, 2);

    env.writeTick(bootAliceTwoStep, "alice", mkTick({ phase: "lock_final" }));
    set.get(bootAliceTwoStep.id).snapshot = null;
    set.notifyChanges();
    assert.equal(env.notes.length, 2, "lock_seen -> lock_final must not double-fire counterparty_locked");

    // Newly created swaps added during the session (prevPhase === null, startupSeeded === false) DO notify on first observed tick
    const freshBob = env.addSwap({ role: "bob" });
    const freshAlice = env.addSwap({ role: "alice" });
    env.swapFile(freshBob, "bob");
    env.swapFile(freshAlice, "alice");
    set.scan(); // post-startup scan opens both with phase === null and startupSeeded === false
    assert.equal(set.get(freshBob.id).lastKinds.startupSeeded, false);
    assert.equal(set.get(freshAlice.id).lastKinds.startupSeeded, false);

    // Calling notifyChanges while phase is still null preserves startupSeeded: false
    set.notifyChanges();
    assert.equal(env.notes.length, 2);

    // First observed tick for freshBob lands straight in "funded" -> emits counterparty_funded once
    env.writeTick(freshBob, "bob", mkTick({ phase: "funded" }));
    set.get(freshBob.id).snapshot = null;
    set.notifyChanges();
    set.notifyChanges();
    assert.deepEqual(env.notes.at(-1), { kind: "counterparty_funded", swapId: freshBob.id });
    assert.equal(env.notes.length, 3);

    // First observed tick for freshAlice lands straight in "lock_final" -> emits counterparty_locked once
    env.writeTick(freshAlice, "alice", mkTick({ phase: "lock_final" }));
    set.get(freshAlice.id).snapshot = null;
    set.notifyChanges();
    set.notifyChanges();
    assert.deepEqual(env.notes.at(-1), { kind: "counterparty_locked", swapId: freshAlice.id });
    assert.equal(env.notes.length, 4);

    // Newly created swap via SwapSet.create() also gets startupSeeded: false and notifies on first tick
    const { CONTRACT, NOID_PAYOUT, ETH_PAYOUT, BOB_NOID } = require("../../ui/app/test/steps-fixtures/settings");
    const createdId = set.create({
      role: "bob",
      profile: "sepolia",
      contract_version: 1,
      noid_amount: "5",
      eth_amount: "0.001",
      contract: CONTRACT,
      bob_noid: BOB_NOID,
      noid_payout: NOID_PAYOUT,
      eth_payout: ETH_PAYOUT,
      single_node_ok: false,
    });
    const createdSwap = set.get(createdId);
    assert.equal(createdSwap.lastKinds.startupSeeded, false);
    env.swapFile({ dir: createdSwap.dir }, "bob");
    env.writeTick({ dir: createdSwap.dir }, "bob", mkTick({ phase: "secret_seen" }));
    createdSwap.snapshot = null;
    set.notifyChanges();
    set.notifyChanges();
    assert.deepEqual(env.notes.at(-1), { kind: "secret_revealed", swapId: createdId });
    assert.equal(env.notes.length, 5);

    await set.stopAll();
  } finally {
    await env.cleanup();
  }
});
