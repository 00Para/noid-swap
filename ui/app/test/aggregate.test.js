"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { buildSwapView, resolveI5Status, chainPhase, timers, obsStatus, short, MAX_OBSERVATION_AGE_S } = require("../lib/aggregate");
const { termsFrom } = require("../lib/config");
const { parseStatusText } = require("../lib/statusfile");

const NOW = 1793820000;
const OBJECT = {
  address: "o1root",
  claim_authority: "o1addr_s",
  claim_recipient: "o1bob",
  deadline_height: 281514,
  max_fee_micronoid: 50000,
  opening_hex: "4e4f".repeat(10),
  code_id: "5d2f",
};
const BUNDLE = {
  hashlock: "0x" + "9a".repeat(32),
  claim_authority: "o1addr_s",
  opening_hex: "4e4f".repeat(10),
  contract_root: "o1root",
  params: {
    variant: "raw",
    amount_micronoid: 10000000,
    max_fee_micronoid: 50000,
    h_create: 280789,
    deadline_height: 281514,
    lock_by_height: 280895,
    w_a_s: 7200,
    alice_noid: "o1alice",
    bob_noid: "o1bob",
    eth: { chain_id: 31337, contract: "0x" + "48".repeat(20), code_hash: null, amount_wei: "1000000000000000", alice_receiver: "0x" + "aa".repeat(20), bob_sender: "0x" + "bb".repeat(20) },
  },
};
const CFG = { id: "t", label: "test", role: "alice", eth: { contract: "0x" + "48".repeat(20), lock_id: "0x" + "84".repeat(32) }, noid_rpc_label: "http://127.0.0.1:9601", eth_rpc_label: "http://127.0.0.1:8545" };
const terms = termsFrom(OBJECT, BUNDLE);

const noidObs = (over = {}) => ({
  ok: true,
  value: {
    observed_at: NOW - 5,
    tip: 281108,
    epoch_anchor: "28".repeat(32),
    fee_estimate_1_1: 5800,
    relay_floor: 5000,
    mempool: { size: 0, fee_floor: 5000, single_page_entries: 0 },
    contract_root: "o1root",
    instance: { slot_index: 9705979, creation_id: 737344, amount_micronoid: 10000000 },
    instance_count: 1,
    matches_opening: true,
    active_authority: "o1addr_s",
    object: { deadline_height: 281514, code_id: "5d2f" },
    fund_tx: { txid: "c4".repeat(32), confirmed: true, height: 280814 },
    fund_final: true,
    close_tx: null,
    close_final: null,
    ...over,
  },
});
const lock = (over = {}) => ({ sender: "0x" + "bb".repeat(20), receiver: "0x" + "aa".repeat(20), amount_wei: "1000000000000000", hashlock: "0x" + "9a".repeat(32), timelock: 1793815478, claimed: false, refunded: false, ...over });
const ethObs = (over = {}) => ({
  ok: true,
  value: {
    observed_at: NOW - 3,
    chain_id: 31337,
    latest_number: 1416,
    latest: { number: 1416, timestamp: 1793816708 },
    finalized: { number: 1416 },
    lock: lock(),
    lock_block: 716,
    lock_finalized: true,
    state: "expired-unclaimed (refundable)",
    events: [{ name: "Locked", block_number: 716, tx_hash: "0x" + "2d".repeat(32), timelock: 1793815478, hashlock: "0x" + "9a".repeat(32) }],
    preimage_revealed: false,
    preimage_matches_hashlock: null,
    ...over,
  },
});

test("obsStatus: fresh within 120 s, stale beyond, stale on failure or a future stamp", () => {
  assert.deepEqual(obsStatus({ ok: true, value: { observed_at: NOW - 119 } }, NOW).stale, false);
  assert.equal(obsStatus({ ok: true, value: { observed_at: NOW - MAX_OBSERVATION_AGE_S - 1 } }, NOW).stale, true);
  assert.equal(obsStatus({ ok: false, error: "ECONNREFUSED" }, NOW).stale, true);
  assert.equal(obsStatus({ ok: true, value: { observed_at: NOW + 120 } }, NOW).stale, true);
  assert.equal(obsStatus({ ok: true, value: {} }, NOW).stale, true);
  assert.equal(obsStatus(null, NOW).ok, false);
});

test("timers: blocks to D with a 30 s ETA, lock-by, funding finality, T_reveal and cutoff on the chain clock", () => {
  const tm = timers({ terms, noid: noidObs().value, eth: ethObs().value, now: NOW });
  assert.equal(tm.blocks_to_D, 281514 - 281108);
  assert.equal(tm.eta_D_s, 406 * 30);
  assert.equal(tm.eta_D_at, NOW + 406 * 30);
  assert.equal(tm.deadline_passed, false);
  assert.equal(tm.blocks_to_lock_by, 280895 - 281108);
  assert.equal(tm.fund_final_height, 280814 + 18);
  assert.equal(tm.t_reveal, 1793815478);
  assert.equal(tm.reveal_cutoff, 1793815478 - 1800);
  assert.equal(tm.seconds_to_t_reveal, 1793815478 - 1793816708);
  assert.equal(tm.seconds_to_reveal_cutoff, 1793813678 - 1793816708);
  assert.equal(tm.t_reveal_relevant, true);
  const closed = timers({ terms, noid: noidObs().value, eth: ethObs({ lock: lock({ refunded: true }) }).value, now: NOW });
  assert.equal(closed.t_reveal_relevant, false);
});

test("chain-only phases across the lifecycle", () => {
  const P = (n, e) => chainPhase({ terms, noid: n, eth: e, tm: timers({ terms, noid: n, eth: e, now: NOW }) }).value;
  const noLock = ethObs({ lock: null, lock_block: null, events: [], state: "not found" }).value;
  // not funded
  assert.equal(P(noidObs({ instance: null, instance_count: 0, fund_tx: null, fund_final: null }).value, noLock), "not_funded");
  // funded, not final
  assert.equal(P(noidObs({ fund_final: false }).value, noLock), "funded");
  // funded final, waiting for Bob, lock-by not passed
  assert.equal(P(noidObs({ tip: 280850 }).value, noLock), "funded_final");
  // lock-by passed
  assert.equal(P(noidObs().value, noLock), "lock_by_passed");
  // ETH locked, before the cutoff
  const open = ethObs({ lock: lock(), latest: { number: 800, timestamp: 1793810000 }, state: "open (claimable)" }).value;
  assert.equal(P(noidObs().value, open), "eth_locked");
  // past the cutoff, before T_reveal
  const late = ethObs({ latest: { number: 1300, timestamp: 1793815000 } }).value;
  assert.equal(P(noidObs().value, late), "reveal_cutoff_passed");
  // past T_reveal, unclaimed
  assert.equal(P(noidObs().value, ethObs().value), "t_reveal_passed");
  // revealed (claimed), instance still there -> Bob's claim due
  const claimed = ethObs({ lock: lock({ claimed: true }), events: [...ethObs().value.events, { name: "Claimed", block_number: 720, tx_hash: "0x" + "76".repeat(32) }], preimage_revealed: true, preimage_matches_hashlock: true, state: "claimed" }).value;
  assert.equal(P(noidObs().value, claimed), "revealed");
  // settled
  assert.equal(P(noidObs({ instance: null, instance_count: 0, matches_opening: null, active_authority: null, close_tx: { txid: "d5".repeat(32), confirmed: true, height: 280659 }, close_final: true }).value, claimed), "settled");
  // Bob refunded, Alice waits for D
  const refunded = ethObs({ lock: lock({ refunded: true }), events: [...ethObs().value.events, { name: "Refunded", block_number: 1320, tx_hash: "0x" + "6f".repeat(32) }], state: "refunded" }).value;
  assert.equal(P(noidObs().value, refunded), "eth_refunded");
  // D passed with the instance still there
  assert.equal(P(noidObs({ tip: 281514 }).value, refunded), "noid_refund_open");
  // both closed
  assert.equal(P(noidObs({ instance: null, instance_count: 0 }).value, refunded), "closed_both_refunded");
  // nothing at all
  assert.equal(P(null, null), "unknown");
});

test("buildSwapView: engine view wins when connected, chain-only is kept beside it; stale engine file is flagged", () => {
  const engine = {
    connected: true,
    path: "\\\\wsl.localhost\\x\\loop-alice.txt",
    mtime: NOW - 40,
    view: { role: "alice", tick_at: "18:25:14", exit_code: 0, phase: "lock_final", action: "wait", reason: "reveal cutoff passed; keeping the secret and waiting for D", notes: ["not revealing: (I2) reveal cutoff passed: now 1793816714 > T_reveal - M_A = 1793813678; the reveal must not be broadcast"], events: [], applied: true, noid: { tip: 281108 }, eth: { latest: 1416 } },
  };
  const refundedEth = ethObs({ lock: lock({ refunded: true }), events: [...ethObs().value.events, { name: "Refunded", block_number: 1320, tx_hash: "0x" + "6f".repeat(32) }], state: "refunded" });
  const v = buildSwapView({ cfg: CFG, terms, noid: noidObs(), eth: refundedEth, engine, now: NOW });
  assert.equal(v.phase.source, "engine");
  assert.equal(v.phase.value, "lock_final");
  assert.match(v.phase.label, /Alice may reveal/);
  assert.equal(v.phase.stale, false);
  assert.equal(v.phase.chain_only.value, "eth_refunded");
  assert.equal(v.engine.action, "wait");
  assert.equal(v.engine.action_label, "wait");
  assert.deepEqual(v.engine.notes, ["not revealing: (I2) reveal cutoff passed: now 1793816714 > T_reveal - M_A = 1793813678; the reveal must not be broadcast"]);
  assert.equal(v.engine.age_s, 40);
  assert.equal(v.noid.stale, false);
  assert.equal(v.eth.stale, false);
  assert.deepEqual(v.steps.map((s) => `${s.key}:${s.state}`), ["created:done", "funded:done", "final:done", "eth_locked:done", "revealed:skipped", "eth_refunded:done", "noid_refunded:pending"]);
  assert.ok(v.checks.every((c) => c.ok), JSON.stringify(v.checks.filter((c) => !c.ok)));
  assert.ok(v.receipts.some((r) => r.label === "ETH Refunded tx" && r.short === "0x6f6f6f…6f6f6f"));
  assert.ok(!("opening_hex" in v.terms) || v.terms.opening_hex === undefined, "the 699-byte opening is not shipped to the page");
  assert.equal(v.terms.amount_noid, "10.000000");
  assert.equal(v.terms.amount_eth, "0.001");

  const old = buildSwapView({ cfg: CFG, terms, noid: noidObs(), eth: refundedEth, engine: { ...engine, mtime: NOW - 400 }, now: NOW });
  assert.equal(old.phase.stale, true);
  assert.match(old.engine.stale_reason, /400 s old/);
});

test("buildSwapView: no engine -> chain-only phase labelled as such, with 'engine view not connected'", () => {
  const v = buildSwapView({ cfg: CFG, terms, noid: noidObs(), eth: ethObs(), engine: { connected: false, reason: "engine view not connected: ENOENT", path: "x" }, now: NOW });
  assert.equal(v.phase.source, "chain-only");
  assert.equal(v.phase.value, "t_reveal_passed");
  assert.match(v.phase.hint, /engine view not connected/);
  assert.equal(v.engine.connected, false);
});

test("buildSwapView fails closed: a failed or old observation is stale and the phase is stale too; mismatches are reported", () => {
  const v = buildSwapView({ cfg: CFG, terms, noid: { ok: false, error: "ECONNREFUSED" }, eth: ethObs({ observed_at: NOW - 500 }), engine: { connected: false }, now: NOW });
  assert.equal(v.noid.ok, false);
  assert.equal(v.noid.stale, true);
  assert.match(v.noid.error, /ECONNREFUSED/);
  assert.equal(v.eth.stale, true);
  assert.match(v.eth.reason, /500 s old/);
  assert.equal(v.phase.stale, true);
  assert.equal(v.timers.blocks_to_D, undefined, "no tip: no block timer");
  const bad = buildSwapView({ cfg: CFG, terms, noid: noidObs({ matches_opening: false }), eth: ethObs({ lock: lock({ hashlock: "0x" + "00".repeat(32) }) }), engine: { connected: false }, now: NOW });
  assert.ok(bad.checks.some((c) => c.name === "instance matches our opening" && c.ok === false));
  assert.ok(bad.checks.some((c) => c.name === "ETH hashlock = terms" && c.ok === false));
});

test("termsFrom cross-checks the object against the bundle", () => {
  assert.equal(terms.consistent, true);
  const t2 = termsFrom({ ...OBJECT, deadline_height: 1 }, BUNDLE);
  assert.equal(t2.consistent, false);
  assert.equal(t2.deadline_height, 1, "the on-chain object wins for display");
  assert.equal(short("0x844f4c78d095ca6b65a01bf160c09c721ca394ca244288f6d64ada0d147e3cba"), "0x844f4c…7e3cba");
});

test("I5 status: surfaces structured i5 from engine/terms/config, fails closed to unknown when absent or stale, and parses i5 line in statusfile", () => {
  // Absent -> unknown
  const vNone = buildSwapView({ cfg: CFG, terms, noid: noidObs(), eth: ethObs(), engine: { connected: false }, now: NOW });
  assert.deepEqual(vNone.i5, { state: "unknown", ok: null, detail: null, boundary: null, source: null });

  // From terms (bundle.params.i5)
  const termsWithI5 = termsFrom(OBJECT, { ...BUNDLE, params: { ...BUNDLE.params, i5: { state: "pass", boundary: 500000, detail: "clear of v3 boundary" } } });
  const vTerms = buildSwapView({ cfg: CFG, terms: termsWithI5, noid: noidObs(), eth: ethObs(), engine: { connected: false }, now: NOW });
  assert.deepEqual(vTerms.i5, { state: "pass", ok: true, detail: "clear of v3 boundary", boundary: 500000, source: "terms" });

  // From engine statusfile (fresh engine takes priority over terms; stale engine falls back to terms / unknown)
  const parsed = parseStatusText(
    '[alice] tick exit 0 at 18:25:14\nnoid: tip 500100\neth : latest 1416\ni5: {"ok": false, "boundary": 500000, "reason": "window straddles upgrade"}\nACTION: {"action": "abort", "reason": "i5"}\napplied: False phase_after: created\n'
  );
  assert.deepEqual(parsed.i5, { ok: false, boundary: 500000, reason: "window straddles upgrade" });
  const vEng = buildSwapView({ cfg: CFG, terms: termsWithI5, noid: noidObs(), eth: ethObs(), engine: { connected: true, mtime: NOW - 10, view: parsed }, now: NOW });
  assert.deepEqual(vEng.i5, { state: "fail", ok: false, detail: "window straddles upgrade", boundary: 500000, source: "engine" });

  const vStaleEng = buildSwapView({ cfg: CFG, terms, noid: noidObs(), eth: ethObs(), engine: { connected: true, mtime: NOW - 600, view: parsed }, now: NOW });
  assert.equal(vStaleEng.i5.state, "unknown");
  assert.equal(resolveI5Status({ cfg: { i5: "closing" } }).state, "closing");
});

test("app.js renders Activation (I5) dynamically without hardcoded 279370/279388/+ 242 literals", async () => {
  const appSrc = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  assert.equal(/\b279370\b|\b279388\b|279,370|\+\s*242\b/.test(appSrc), false, "app.js must not hardcode v2.1 height literals");

  const renderWithSwap = async (swap) => {
    const makeEl = (tag) => {
      const node = {
        tagName: tag.toUpperCase(),
        className: "",
        textContent: "",
        hidden: false,
        attrs: {},
        dataset: {},
        children: [],
        listeners: {},
        setAttribute(k, v) {
          this.attrs[k] = String(v);
          if (k.startsWith("data-")) {
            const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
            this.dataset[camel] = String(v);
          }
        },
        addEventListener(ev, fn) {
          (this.listeners[ev] = this.listeners[ev] || []).push(fn);
        },
        appendChild(c) {
          this.children.push(c);
          return c;
        },
        append(...items) {
          for (const it of items) if (it) this.children.push(it);
        },
        replaceChildren(...items) {
          this.children = items.filter(Boolean);
        },
        closest() {
          return null;
        },
      };
      return node;
    };
    const byId = {
      "#chain-strip": makeEl("div"),
      "#banner": makeEl("div"),
      "#swap-list": makeEl("ul"),
      "#detail": makeEl("div"),
      "#poll": makeEl("span"),
      "#mode": makeEl("span"),
      "#refresh": makeEl("button"),
      "#theme": makeEl("button"),
    };
    const document = {
      querySelector: (sel) => byId[sel] || null,
      querySelectorAll: () => [],
      createElement: (tag) => makeEl(tag),
      createTextNode: (t) => ({ nodeType: 3, textContent: String(t), children: [] }),
      documentElement: makeEl("html"),
      body: makeEl("body"),
    };
    const textOf = (node) => {
      if (!node) return "";
      if (node.nodeType === 3) return node.textContent;
      return (node.textContent || "") + (node.children || []).map(textOf).join("");
    };
    const findAll = (node, pred, acc = []) => {
      if (!node) return acc;
      if (pred(node)) acc.push(node);
      for (const c of node.children || []) findAll(c, pred, acc);
      return acc;
    };
    const ctx = {
      document,
      window: { isSecureContext: false, addEventListener() {} },
      localStorage: { getItem: () => null, setItem() {} },
      navigator: {},
      location: { hash: "#token=" + "a".repeat(32) },
      history: { replaceState() {} },
      setInterval: () => 0,
      setTimeout: () => 0,
      BigInt,
      Date,
      Number,
      Math,
      JSON,
      Object,
      Array,
      String,
      RegExp,
      Error,
      fetch: async () => ({
        status: 200,
        ok: true,
        json: async () => ({ mode: "live", swaps: [swap] }),
      }),
    };
    vm.runInNewContext(appSrc, ctx, { filename: "app.js" });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    const gates = findAll(byId["#detail"], (n) => typeof n.className === "string" && n.className.startsWith("gate "));
    const i5Row = gates.find((g) => textOf(g).includes("Activation (I5)"));
    assert.ok(i5Row, "Activation (I5) gate row must be rendered");
    return { className: i5Row.className, dotClass: i5Row.children[0].className, text: textOf(i5Row) };
  };

  const baseSwap = buildSwapView({ cfg: CFG, terms, noid: noidObs(), eth: ethObs(), engine: { connected: false }, now: NOW });

  // 1. No i5 data -> unknown with boundary-agnostic wording
  const rUnknown = await renderWithSwap({ ...baseSwap, i5: null });
  assert.equal(rUnknown.className, "gate gate-unknown");
  assert.equal(rUnknown.dotClass, "dot dot-attn");
  assert.match(rUnknown.text, /No swap may straddle an authorization upgrade boundary\./);
  assert.equal(rUnknown.text.includes("279,370"), false);

  // 2. Structured s.i5 pass with dynamic boundary
  const rPass = await renderWithSwap({ ...baseSwap, i5: { state: "pass", boundary: 600000, detail: "window clear" } });
  assert.equal(rPass.className, "gate gate-pass");
  assert.equal(rPass.dotClass, "dot dot-ok");
  assert.match(rPass.text, /boundary 600,000/);
  assert.match(rPass.text, /window clear/);

  // 3. Fallback to s.engine.i5 fail
  const rFail = await renderWithSwap({ ...baseSwap, i5: null, engine: { ...baseSwap.engine, i5: { ok: false, reason: "straddles boundary" } } });
  assert.equal(rFail.className, "gate gate-fail");
  assert.equal(rFail.dotClass, "dot dot-danger");
  assert.match(rFail.text, /straddles boundary/);

  // 4. Fallback to s.terms.i5
  const rTerms = await renderWithSwap({ ...baseSwap, i5: null, terms: { ...baseSwap.terms, i5: "pass" } });
  assert.equal(rTerms.className, "gate gate-pass");
  assert.equal(rTerms.dotClass, "dot dot-ok");

  // 5. Boolean false in s.i5 MUST NOT be shadowed by truthy engine.i5 or terms.i5 (nullish coalescing ??)
  const rBoolFalse = await renderWithSwap({
    ...baseSwap,
    i5: false,
    engine: { ...baseSwap.engine, i5: "ok" },
    terms: { ...baseSwap.terms, i5: "pass" },
  });
  assert.equal(rBoolFalse.className, "gate gate-fail");
  assert.equal(rBoolFalse.dotClass, "dot dot-danger");

  // 6. Full cross-stack plumbing: steps/tick.js summaryLines -> statusfile.js parseStatusText -> aggregate.js buildSwapView -> app.js render
  const { summaryLines } = require("../lib/steps/tick");
  const noI5Lines = summaryLines(JSON.stringify({ noid: { tip: 500100 }, eth: { latest_block: 1416 }, events: [], action: { action: "wait", reason: "ok" }, notes: [], events_applied_to_file: true, phase_after: "funded" }));
  assert.equal(noI5Lines.some((l) => l.startsWith("i5:")), false, "omitted i5 must not emit an i5: line");

  for (const [i5Payload, wantClass, wantDot, wantDetail] of [
    [{ state: "pass", ok: true, detail: "window clear" }, "gate gate-pass", "dot dot-ok", "window clear"],
    [{ state: "closing", ok: null, detail: "approaching upgrade" }, "gate gate-closing", "dot dot-warn", "approaching upgrade"],
    [{ state: "fail", ok: false, detail: "straddles upgrade boundary" }, "gate gate-fail", "dot dot-danger", "straddles upgrade boundary"],
  ]) {
    const tickJson = JSON.stringify({
      noid: { tip: 500100 },
      eth: { latest_block: 1416 },
      events: [],
      action: { action: "wait", reason: "ok" },
      notes: [],
      intent: null,
      i5: i5Payload,
      events_applied_to_file: true,
      phase_after: "funded",
    });
    const lines = summaryLines(tickJson);
    assert.ok(lines.some((l) => l.startsWith("i5:")), `summaryLines must emit i5: for ${i5Payload.state}`);
    assert.ok(lines.at(-1).startsWith("applied:"), "applied: must stay the last summary line");
    const blockText = "[alice] tick exit 0 at 18:25:14\n" + lines.join("\n") + "\n";
    const parsed = parseStatusText(blockText);
    assert.deepEqual(parsed.i5, i5Payload);
    const view = buildSwapView({ cfg: CFG, terms, noid: noidObs(), eth: ethObs(), engine: { connected: true, mtime: NOW - 5, view: parsed }, now: NOW });
    assert.equal(view.i5.state, i5Payload.state);
    assert.equal(view.i5.source, "engine");
    const rendered = await renderWithSwap(view);
    assert.equal(rendered.className, wantClass);
    assert.equal(rendered.dotClass, wantDot);
    assert.ok(rendered.text.includes(wantDetail), `rendered text should include detail "${wantDetail}"`);
  }
});
