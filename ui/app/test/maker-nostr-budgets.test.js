"use strict";
// v0.8.0 P1-5: the Nostr budgets. Wraps per minute (dropped silently), at least two relays and at least one reachable to publish quotes,
// and a cap on kind 32872 notes processed per pubkey.
const test = require("node:test");
const assert = require("node:assert/strict");
const { MakerExecutor } = require("../lib/maker-executor");
const ob = require("../lib/orderbook");

const bare = (fields) => Object.assign(Object.create(MakerExecutor.prototype), fields);

test("the wrap budget lets maxWrapsPerMinute through each minute and drops the rest", () => {
  const ex = bare({ maxWrapsPerMinute: 3, _wrapWindow: { start: 0, count: 0 } });
  const t0 = 1_760_000_000;
  assert.deepEqual([1, 2, 3, 4, 5].map(() => ex._takeWrapBudget(t0)), [true, true, true, false, false]);
  assert.equal(ex._takeWrapBudget(t0 + 59), false);
  assert.equal(ex._takeWrapBudget(t0 + 60), true, "a new minute");
  assert.equal(ex._takeWrapBudget(t0 - 100), true, "a clock step back opens a new window, it never locks the maker out");
});

test("live quoting needs two configured relays and one reachable", () => {
  const pool = (n, open) => ({ relays: new Map(Array.from({ length: n }, (_, i) => [`wss://r${i}`, {}])), openCount: () => open });
  assert.equal(bare({ live: true, relay: pool(1, 1) })._relayProblem(), "relays_too_few");
  assert.equal(bare({ live: true, relay: pool(2, 0) })._relayProblem(), "relays_unreachable");
  assert.equal(bare({ live: true, relay: pool(2, 1) })._relayProblem(), null);
  assert.equal(bare({ live: false, relay: pool(1, 0) })._relayProblem(), null, "dry run publishes nothing anyway");
  assert.equal(bare({ live: true, relay: null })._relayProblem(), null);
});

test("kind 32872 notes over the per-pubkey budget are dropped before they are parsed", () => {
  const book = ob.createOrderbook({ maxCapNotesPerPubkeyPerMin: 2, now: () => 1_760_000_000 });
  const ev = (pk) => ({ kind: 32872, pubkey: pk, id: "0".repeat(64), sig: "0".repeat(128), created_at: 1_760_000_000, tags: [], content: "" });
  const a = "a".repeat(64);
  const b = "b".repeat(64);
  const r1 = book.ingest(ev(a));
  const r2 = book.ingest(ev(a));
  const r3 = book.ingest(ev(a));
  assert.notEqual(r1.reason, "per-pubkey handover note rate exceeded");
  assert.notEqual(r2.reason, "per-pubkey handover note rate exceeded");
  assert.equal(r3.reason, "per-pubkey handover note rate exceeded");
  assert.notEqual(book.ingest(ev(b)).reason, "per-pubkey handover note rate exceeded", "another pubkey has its own budget");
  assert.notEqual(book.ingest(ev(a), { now: 1_760_000_060 }).reason, "per-pubkey handover note rate exceeded", "next minute");
});
