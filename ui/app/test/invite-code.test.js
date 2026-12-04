"use strict";
// Compact copyable invite codes (`no1dinv1:...`): encoding, checksum verification, tampering/size refusals,
// server routes (/api/invitation/code, /api/invitation/parse), and Program Mode copy/paste flows.
const test = require("node:test");
const assert = require("node:assert/strict");
const inv = require("../lib/invitation");
const { makeSettings, BOB_NOID, BOB_ETH } = require("./steps-fixtures/settings");
const { loadPage, textOf } = require("./program-page-dom");
const F = require("./program-page-fixtures");

const CONTRACT = "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF";
const MAINNET_CONTRACT = "0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70";
const BOB = makeSettings({ role: "bob", contract: CONTRACT, alice_noid: null, alice_eth: null, bob_eth: null });
const BOB_MAINNET = makeSettings({
  role: "bob",
  profile: "production",
  chain_id: 1,
  contract: MAINNET_CONTRACT,
  amount_micronoid: "20000000000",
  amount_wei: "1000000000000000000",
  alice_noid: null,
  alice_eth: null,
  bob_eth: null,
});

test("encodeCode -> parseCode round-trips Sepolia and mainnet invitations with exact decimals", () => {
  const sepCode = inv.encodeCode(BOB, BOB_ETH);
  assert.ok(sepCode.startsWith(inv.CODE_PREFIX));
  assert.ok(/^[A-Za-z0-9_-]+$/.test(sepCode.slice(inv.CODE_PREFIX.length)));
  const r1 = inv.parseCode("  " + sepCode + "\n");
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.fields, {
    role: "alice",
    profile: "sepolia",
    contract_version: "1",
    noid_amount: "5",
    eth_amount: "0.001",
    contract: CONTRACT,
    bob_noid: BOB_NOID,
    bob_eth: BOB_ETH,
  });

  const mainCode = inv.encodeCode(BOB_MAINNET, BOB_ETH);
  const r2 = inv.parseCode(mainCode);
  assert.equal(r2.ok, true);
  assert.equal(r2.fields.profile, "production");
  assert.equal(r2.fields.noid_amount, "20000");
  assert.equal(r2.fields.eth_amount, "1");

  // Raw JSON still parses through parseCode as well
  const raw = inv.build(BOB, BOB_ETH);
  assert.deepEqual(inv.parseCode(raw), inv.parse(raw));
});

test("parseCode rejects tampered checksum, truncated code, non-canonical base64url, and oversized inputs", () => {
  const code = inv.encodeCode(BOB, BOB_ETH);
  const body = code.slice(inv.CODE_PREFIX.length);
  const flipped = inv.CODE_PREFIX + (body[0] === "A" ? "B" : "A") + body.slice(1);
  assert.equal(inv.parseCode(flipped).ok, false);
  assert.equal(inv.parseCode(flipped).why, inv.WORDS.DAMAGED);

  const lastFlipped = code.slice(0, -1) + (code.endsWith("A") ? "B" : "A");
  assert.equal(inv.parseCode(lastFlipped).ok, false);
  assert.equal(inv.parseCode(lastFlipped).why, inv.WORDS.DAMAGED);

  assert.equal(inv.parseCode(code.slice(0, -4)).ok, false);
  assert.equal(inv.parseCode(inv.CODE_PREFIX).ok, false);
  assert.equal(inv.parseCode(inv.CODE_PREFIX + "!!!bad!!!").ok, false);
  assert.equal(inv.parseCode("").ok, false);
  assert.equal(inv.parseCode(null).ok, false);
  assert.equal(inv.parseCode("x".repeat(inv.MAX_CODE_CHARS + 1)).why, inv.WORDS.TOO_LARGE);
});

test("New swap UI: pasting Bob's invite code calls POST /api/invitation/parse and fills Alice's form", async () => {
  const fields = inv.parseCode(inv.encodeCode(BOB, BOB_ETH)).fields;
  const posted = [];
  const form = { profiles: { sepolia: { chain: 11155111, max_noid: 20, max_eth: 0.01, contract: CONTRACT }, rehearsal: { chain: 31337, max_noid: 20, max_eth: 0.01, contract: null } }, roles: ["alice", "bob"] };
  const settings = { v: 1, noid_rpc: "http://127.0.0.1:9601", noid_rpc2: null, noid_rpc2_remote: false, eth: { sepolia: { rpc: "https://s.example", rpc2: null }, rehearsal: { rpc: "http://127.0.0.1:8545", rpc2: null }, production: { rpc: "https://p.example", rpc2: "https://q.example" } }, eth_rpc2_remote: false, rpc_timeout_s: 60, alert_url: null, noid_payout: "o1" + "m".repeat(40), eth_payout: "0x" + "9a".repeat(20), bob_noid: null, board: { relays: [], lead_blocks: 60, fund_k: null, reserve_wei: null, allow_public: false, allow_local_test: false, min_pow_bits: 0 }, update_check: "ask" };
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ form }) }),
      "GET /api/settings": { ok: true, settings },
      "POST /api/invitation/parse": (u, b) => {
        posted.push(b);
        return { status: 200, body: { ok: true, fields } };
      },
    }),
  });
  await page.byId("pg-new").click();
  await page.flush();
  const root = page.byId("pg-root");
  const g = (id) => root.all((n) => n.attrs.id === id)[0];

  const code = inv.encodeCode(BOB, BOB_ETH);
  g("ns-inv-code").value = code;
  await g("ns-paste-invitation").click();
  await page.flush();

  assert.deepEqual(posted, [{ code }]);
  assert.equal(g("ns-noid_amount").value, "5");
  assert.equal(g("ns-eth_amount").value, "0.001");
  assert.equal(g("ns-bob_noid").value, BOB_NOID);
  assert.equal(g("ns-bob_eth").value, BOB_ETH);
  assert.equal(g("ns-inv-note").hidden, false);
  assert.equal(g("ns-inv-code").value, "");
});

test("Bob's stage card exposes 'Copy invite code' and posts to /api/invitation/code", async () => {
  const code = inv.encodeCode(BOB, BOB_ETH);
  const posted = [];
  const copied = [];
  const page = await loadPage({
    navigator: { clipboard: { writeText: async (t) => copied.push(t) } },
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog() }),
      "GET /api/run": () => ({
        status: 200,
        body: F.runPayload("bob", {
          jobs: [F.job("setup"), F.job("wallet-setup-bob")],
          wallet: { roles: { alice: {}, bob: { swap_file: false, addresses_file: true, key_address: BOB_ETH, status: null } } },
        }),
      }),
      "POST /api/invitation/code": (u, b) => {
        posted.push(b);
        return { status: 200, body: { ok: true, code } };
      },
    }),
  });
  const rows = page.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"));
  await rows[1].click();
  await page.flush();

  const btn = page.byId("pg-card").all((n) => n.tag === "button" && textOf(n).includes("Copy invitation code"))[0];
  assert.ok(btn, "Bob's card has Copy invitation code button");
  await btn.click();
  await page.flush();
  assert.deepEqual(posted, [{ swap: F.SWAP_B }]);
  assert.deepEqual(copied, [code]);
});

// Run 24 findings F6 and F7.
async function bobCardPage(opts) {
  const code = inv.encodeCode(BOB, BOB_ETH);
  const page = await loadPage({
    navigator: opts.navigator || {},
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog() }),
      "GET /api/run": () => ({
        status: 200,
        body: F.runPayload("bob", {
          jobs: [F.job("setup"), F.job("wallet-setup-bob")],
          wallet: { roles: { alice: {}, bob: { swap_file: false, addresses_file: true, key_address: BOB_ETH, status: null } } },
        }),
      }),
      "POST /api/invitation/code": () => ({ status: 200, body: { ok: true, code } }),
    }),
  });
  if (opts.exec) page.document.execCommand = opts.exec;
  const rows = page.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"));
  await rows[1].click();
  await page.flush();
  const btn = page.byId("pg-card").all((n) => n.tag === "button" && textOf(n).includes("Copy invitation code"))[0];
  await btn.click();
  await page.flush();
  return { page, code };
}

test("F6: with no clipboard API the code is copied through the hidden textarea", async () => {
  let execs = 0;
  const { page } = await bobCardPage({ navigator: {}, exec: (c) => (c === "copy" ? (execs++, true) : false) });
  assert.equal(execs, 1);
  assert.match(textOf(page.byId("pg-card")), /Copied invitation code\. Send it to the other person\./);
});

test("F6: a refused clipboard also falls back to the hidden textarea", async () => {
  let execs = 0;
  const { page } = await bobCardPage({ navigator: { clipboard: { writeText: async () => { throw new Error("denied"); } } }, exec: () => (execs++, true) });
  assert.equal(execs, 1);
  assert.match(textOf(page.byId("pg-card")), /Copied invitation code/);
});

test("F6: when both ways fail the code shows in a read-only wrapping box and a line says to copy by hand", async () => {
  const { page, code } = await bobCardPage({ navigator: {}, exec: () => false });
  const card = page.byId("pg-card");
  assert.match(textOf(card), /Copy failed: select the code and copy it by hand\./);
  assert.doesNotMatch(textOf(card), /Invitation code:\s*$/);
  const ta = card.all((n) => n.tag === "textarea" && n.attrs["aria-label"] === "Invitation code")[0];
  assert.ok(ta, "a code box");
  assert.equal(ta.value, code);
  assert.ok(String(ta.attrs.readonly).length > 0);
  // L-LOW-7: styling moved from CSP-blocked inline style attribute to CSS class .invite-code-show
  assert.equal(ta.attrs.style, undefined, "no inline style attribute (CSP)");
  assert.ok(ta.className.split(/\s+/).includes("invite-code-show"));
  assert.ok(code.startsWith("no1dinv1:"));
});

test("F7: Use code with an empty box says what to do right under the box and focuses the box", async () => {
  const form = { profiles: { sepolia: { chain: 11155111, max_noid: 20, max_eth: 0.01, contract: CONTRACT } }, roles: ["alice", "bob"] };
  const page = await loadPage({ fetch: F.router({ "GET /api/program": () => ({ status: 200, body: F.prog({ form }) }), "GET /api/settings": { ok: true, settings: null } }) });
  await page.byId("pg-new").click();
  await page.flush();
  const root = page.byId("pg-root");
  const g = (id) => root.all((n) => n.attrs.id === id)[0];
  await g("ns-paste-invitation").click();
  await page.flush();
  assert.equal(textOf(g("ns-inv-code-msg")), "Paste the other person's invitation code into this box first (Ctrl+V, or Cmd+V on a Mac), then press Use code.");
  assert.equal(g("ns-inv-code-msg").attrs.style, undefined, "L-LOW-7: no inline style attribute (CSP)");
  assert.ok(g("ns-inv-code-msg").className.split(/\s+/).includes("invite-code-msg"));
  assert.equal(textOf(g("ns-general")), "");
  assert.equal(page.document.activeElement, g("ns-inv-code"));
  assert.match(g("ns-inv-code").attrs.placeholder, /Ctrl\+V/);
});

test("F-32: invitation rejects zero bob_eth, zero contract, and bob_eth === contract (case-insensitive)", () => {
  const ZERO = "0x0000000000000000000000000000000000000000";
  const base = JSON.parse(inv.build(BOB, BOB_ETH));
  assert.deepEqual(inv.parse(JSON.stringify({ ...base, bob_eth: ZERO })), { ok: false, why: inv.WORDS.value("bob_eth") });
  assert.deepEqual(inv.parse(JSON.stringify({ ...base, contract: ZERO })), { ok: false, why: inv.WORDS.value("contract") });
  assert.deepEqual(inv.parse(JSON.stringify({ ...base, bob_eth: CONTRACT })), { ok: false, why: inv.WORDS.value("bob_eth") });
  assert.deepEqual(inv.parse(JSON.stringify({ ...base, bob_eth: CONTRACT.toLowerCase() })), { ok: false, why: inv.WORDS.value("bob_eth") });
  assert.throws(() => inv.build(BOB, ZERO), /bob_eth/);
  assert.throws(() => inv.encodeCode(BOB, CONTRACT), /bob_eth/);
});
