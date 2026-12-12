"use strict";
// The order book keeps each slot's signed event apart from its orders (getOrderEvent), for the in-app taker: only the slot's current open event is given out,
// as a copy, and no snapshot or order view carries it.
const test = require("node:test");
const assert = require("node:assert/strict");
const ob = require("../lib/orderbook");
const N = require("../lib/board/note");

const NOW = 1_800_000_000;
const makerSk = Buffer.alloc(32, 0x41);
const { ALICE_NOID } = require("./steps-fixtures/settings");
const params = (o = {}) => ({
  secret: makerSk,
  side: "sell-noid",
  chain: "eth",
  network: "sepolia",
  asset: "ETH",
  contract_version: 1,
  noid_micro: "10000000",
  quote_units: "5000000000000000",
  maker_noid: ALICE_NOID,
  maker_quote_addr: "0x1111111111111111111111111111111111111111",
  now: NOW,
  expirySeconds: 3600,
  powBits: 18,
  ...o,
});

const build = (o) => ob.buildOrderEvent(params(o));

test("OB-RAW1: the slot's open event is given out as a copy; a replaced, closed, other or unknown event never is; no view carries it", () => {
  const book = ob.createOrderbook({ now: () => NOW + 1 });
  const d = ob.newOrderId();
  const ev1 = build({ d });
  const pub = ev1.pubkey;
  const r1 = book.ingest(ev1, { now: NOW + 1 });
  assert.equal(r1.ok, true, r1.reason);

  const got = book.getOrderEvent(pub, d, ev1.id);
  assert.deepEqual(got, { id: ev1.id, pubkey: ev1.pubkey, created_at: ev1.created_at, kind: ev1.kind, tags: ev1.tags, content: ev1.content, sig: ev1.sig });
  assert.equal(N.verifyEvent(got), true);
  got.content = "changed";
  assert.equal(book.getOrderEvent(pub, d, ev1.id).content, ev1.content, "a copy: the book's own event is untouched");
  assert.equal(book.getOrderEvent(pub, d, "0".repeat(64)), null, "another event id");
  assert.equal(book.getOrderEvent(pub, ob.newOrderId(), ev1.id), null, "another slot");

  // no snapshot or order view carries the event's signature
  const views = JSON.stringify([book.snapshot({ now: NOW + 2 }), book.getOrder(pub, d, NOW + 2)], (k, v) => (typeof v === "bigint" ? v.toString() : v));
  assert.equal(views.includes(ev1.sig), false);

  // a newer event replaces it: the old id is gone, the new one is given out
  const ev2 = build({ d, now: NOW + 10, quote_units: "6000000000000000" });
  assert.equal(book.ingest(ev2, { now: NOW + 11 }).action, "replaced");
  assert.equal(book.getOrderEvent(pub, d, ev1.id), null, "replaced");
  assert.equal(book.getOrderEvent(pub, d, ev2.id).id, ev2.id);

  // a replayed older event changes nothing
  assert.equal(book.ingest(ev1, { now: NOW + 12 }).action, "superseded");
  assert.equal(book.getOrderEvent(pub, d, ev1.id), null);
  assert.equal(book.getOrderEvent(pub, d, ev2.id).id, ev2.id);

  // closed: nothing is given out
  const ev3 = build({ d, now: NOW + 20, status: "closed" });
  assert.equal(book.ingest(ev3, { now: NOW + 21 }).ok, true);
  assert.equal(book.getOrderEvent(pub, d, ev3.id), null, "closed");
  assert.equal(book.getOrderEvent(pub, d, ev2.id), null);
});
