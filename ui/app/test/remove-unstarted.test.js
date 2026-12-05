"use strict";
// 0.4.1: "Remove this swap" for a swap that has not started (program mode). The swap set's check (`removalCheck`), the route (POST /api/swap/remove) and the card's button and dialog.
// What is held: a swap leaves the list only when it provably never began (no swap file, no funding, no tick, no step started, nothing running, no offer still up, a folder that holds only what a
// new swap makes); when its own wallet is in the folder (the first steps make it before any swap file, and its balance cannot be read then) the person's word is asked for; its folder is moved to
// runs/.ended/ and never deleted; one line says so in its own audit log; every other swap is refused in fixed words and nothing is moved.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { makeEnv } = require("./program-harness");
const { loadPage, textOf } = require("./program-page-dom");
const PF = require("./program-page-fixtures");
const F = require("./actions-fixtures");

const WHY = {
  began: "This swap has already begun, so it cannot be removed.",
  wallet: "This swap has been funded, so it cannot be removed.",
  offer: "An offer from this swap is still on the offers board, so it cannot be removed. Withdraw the offer first.",
  ack: "Say first that you have sent no coins to this swap's own address.",
  folder: "This swap's folder holds more than a swap that has not started, so it cannot be removed.",
  running: "A step of this swap is running. Wait until it has ended.",
  not_open: "This swap's folder is not open here, so it cannot be removed.",
  readonly: "This swap is open for reading only here (another window may hold it), so it cannot be removed.",
  handover: "This swap is open on the offers board, so it cannot be removed.",
  record: "This swap's record cannot be read in full, so it cannot be removed.",
  lock: "This program does not hold this swap's folder any more, so it cannot be removed.",
};
const note = require("../lib/board/note");
/** A stored posting state of an offer as lib/offerpost.js keeps it (the key is a fixed test key). */
const offerState = (status, published = status, expiresInS = 86400) => {
  const secret = "11".repeat(32);
  const now = Math.floor(Date.now() / 1000);
  return JSON.stringify({ v: 1, d: "ab".repeat(16), secret, pub: note.getPublicKey(secret), status, published_status: published, accepted: 3, created_at: now - 3600, expires_at: now + expiresInS, ids: [], mark_taken: true }) + "\n";
};
const squash = (s) => String(s).replace(/\s+/g, " ").trim();
const auditOf = (dir) => {
  const f = path.join(dir, "pub", "ui-audit.jsonl");
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
};
const removed = (recs) => recs.filter((r) => r.action === "remove-swap");

async function withSwap(role, fn, prep, addOpts = {}) {
  const env = makeEnv();
  try {
    const sw = env.addSwap({ role, ...addOpts });
    if (prep) prep(env, sw);
    const { srv, api } = await env.start();
    await fn({ env, sw, srv, api, set: srv.swapSet });
  } finally {
    await env.cleanup();
  }
}
const runOf = (api, id) => api("GET", `/api/run?swap=${id}`);
const remove = (api, id, extra = {}) => api("POST", "/api/swap/remove", { swap: id, confirm: true, ...extra });

// ---------------------------------------------------------------------------------------------------------------- the check
test("a swap that has not started can be removed: the card says so, the folder moves to runs/.ended, one audit line, nothing is deleted, the list no longer has it", async () => {
  for (const role of ["alice", "bob"]) {
    await withSwap(role, async ({ env, sw, api, set }) => {
      assert.deepEqual(set.removalCheck(set.get(sw.id)), { ok: true, wallet: false });
      const run = await runOf(api, sw.id);
      assert.equal(run.status, 200);
      assert.equal(run.body.program.removable, true, `${role}: the card is told it may offer the button`);
      const before = fs.readdirSync(sw.dir).filter((n) => n !== "ui-console.lock").sort(); // the lock of the open folder is released and removed when it is retired
      const r = await remove(api, sw.id);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(r.body, { ok: true, removed: true });
      assert.equal(fs.existsSync(sw.dir), false, "the folder left the runs folder");
      const kept = path.join(env.runsDir, ".ended", sw.id);
      assert.deepEqual(fs.readdirSync(kept).sort(), before, "every file is kept");
      assert.ok(fs.existsSync(path.join(kept, "run.json")) && fs.existsSync(path.join(kept, "pub")), "nothing was deleted");
      const lines = removed(auditOf(kept));
      assert.equal(lines.length, 1, "one line in the swap's own audit log");
      assert.equal(lines[0].phase, "note");
      assert.match(lines[0].result, /^removed before it began: nothing sent, folder moved to \.ended$/);
      const list = await api("GET", "/api/program");
      assert.ok(!list.body.swaps.some((s) => s.swap === sw.id), "the list no longer has it");
      assert.equal((await api("GET", `/api/run?swap=${sw.id}`)).status, 404, "it is not a swap of the program any more");
      // a scan does not bring it back (.ended is never a swap)
      set.scan();
      assert.ok(!set.get(sw.id));
      // and a second press finds nothing
      assert.equal((await remove(api, sw.id)).status, 404);
    });
  }
});

test("the folder after Set up (the log start and empty bob/ and rec/) still counts as not started", async () => {
  await withSwap("bob", async ({ sw, api, set }) => {
    assert.equal(set.removalCheck(set.get(sw.id)).ok, true);
    assert.equal((await runOf(api, sw.id)).body.program.removable, true);
    assert.equal((await remove(api, sw.id)).status, 200);
  }, (env, sw) => {
    fs.writeFileSync(path.join(sw.dir, "eth-deploy-block.txt"), "123456\n");
    fs.mkdirSync(path.join(sw.dir, "bob"), { recursive: true });
    fs.mkdirSync(path.join(sw.dir, "rec"), { recursive: true });
  });
});

test("the check refuses a swap that began, in fixed words, and moves nothing: swap file, wallet, tick, other files, an offer, a link, a spend in the audit, a running step", async () => {
  const cases = [
    ["a swap file", "alice", (env, sw) => env.swapFile(sw, "alice"), WHY.began],
    ["Bob's swap file", "bob", (env, sw) => env.swapFile(sw, "bob"), WHY.began],
    ["a funding marker", "alice", (env, sw) => fs.writeFileSync(path.join(sw.dir, "wallet-funded.marker"), "x\n"), WHY.wallet],
    ["a wallet folder with a folder in it", "bob", (env, sw) => fs.mkdirSync(path.join(sw.dir, "wallet-setup", "inner"), { recursive: true }), WHY.folder],
    ["a wallet folder with a link in it", "bob", (env, sw) => { fs.mkdirSync(path.join(sw.dir, "wallet-setup")); fs.symlinkSync(env.root, path.join(sw.dir, "wallet-setup", "k")); }, WHY.folder],
    ["a tick", "alice", (env, sw) => env.writeTick(sw, "alice", F.spendTick("fund_noid")), WHY.folder],
    ["an offer that is still up", "bob", (env, sw) => fs.writeFileSync(path.join(sw.dir, "offer-post.json"), offerState("open")), WHY.offer],
    ["an offer marked taken", "bob", (env, sw) => fs.writeFileSync(path.join(sw.dir, "offer-post.json"), offerState("taken")), WHY.offer],
    ["an offer withdrawn here but not yet confirmed by the relays", "bob", (env, sw) => fs.writeFileSync(path.join(sw.dir, "offer-post.json"), offerState("closed", "open")), WHY.offer],
    ["an offer file that cannot be read", "bob", (env, sw) => fs.writeFileSync(path.join(sw.dir, "offer-post.json"), "{}\n"), WHY.folder],
    ["a posted order", "bob", (env, sw) => fs.writeFileSync(path.join(sw.dir, "orderbook-post.json"), "{}\n"), WHY.offer],
    ["an unknown file", "bob", (env, sw) => fs.writeFileSync(path.join(sw.dir, "notes.txt"), "x\n"), WHY.folder],
    ["a file in bob/", "bob", (env, sw) => { fs.mkdirSync(path.join(sw.dir, "bob")); fs.writeFileSync(path.join(sw.dir, "bob", "x"), "x"); }, WHY.folder],
    ["a file in pub/", "bob", (env, sw) => fs.writeFileSync(path.join(sw.pub, "alice.bundle.json"), "{}"), WHY.folder],
    ["a link", "alice", (env, sw) => fs.symlinkSync(env.root, path.join(sw.dir, "link")), WHY.folder],
  ];
  for (const [name, role, prep, why] of cases) {
    await withSwap(role, async ({ env, sw, api, set }) => {
      const check = set.removalCheck(set.get(sw.id));
      assert.deepEqual(check, { ok: false, why }, name);
      assert.equal((await runOf(api, sw.id)).body.program.removable, false, `${name}: the card is not offered the button`);
      const r = await remove(api, sw.id);
      assert.equal(r.status, 409, name);
      assert.equal(r.body.error, why, name);
      assert.equal(r.body.removed, false);
      assert.ok(fs.existsSync(sw.dir), `${name}: the folder stayed`);
      assert.ok(!fs.existsSync(path.join(env.runsDir, ".ended", sw.id)), `${name}: nothing was moved`);
      assert.equal(removed(auditOf(sw.dir)).length, 0, `${name}: no line says it was removed`);
      assert.ok(set.get(sw.id), `${name}: it is still on the list`);
    }, prep);
  }
});

test("the check refuses a spend that was started (the audit), a step that runs and a folder that is not open; it never throws", async () => {
  await withSwap("alice", async ({ env, sw, api, set }) => {
    const swap = set.get(sw.id);
    // another step is running: refused, and pressed again after it ended it works
    swap.runner.busy = { id: "tick-alice", job: 1, started_ms: 1 };
    assert.deepEqual(set.removalCheck(swap), { ok: false, why: WHY.running });
    const busy = await remove(api, sw.id);
    assert.equal(busy.status, 409);
    assert.equal(busy.body.error, WHY.running);
    assert.equal(swap.runner.busy.id, "tick-alice", "the other step's flag is not touched");
    swap.runner.busy = null;
    // a send that was started (a start line of a spend in the audit): the swap began
    swap.audit.append({ action: "send-fund", role: "alice", phase: "start", result: "started" });
    assert.deepEqual(set.removalCheck(swap), { ok: false, why: WHY.began });
    assert.equal((await remove(api, sw.id)).status, 409);
    assert.ok(fs.existsSync(sw.dir));
    // nothing that is not a swap
    for (const bad of [null, undefined, {}, { runner: null }, { runner: {}, dir: null }]) assert.deepEqual(set.removalCheck(bad), { ok: false, why: WHY.not_open });
  });
  // a folder made by a newer program is shown, not opened: no runner
  await withSwap("bob", async ({ sw, api, set }) => {
    const swap = set.get(sw.id);
    assert.ok(swap && !swap.runner);
    assert.deepEqual(set.removalCheck(swap), { ok: false, why: WHY.not_open });
    const r = await remove(api, sw.id);
    assert.equal(r.status, 409);
    assert.equal(r.body.error, WHY.not_open);
    assert.ok(fs.existsSync(sw.dir));
  }, null, { version: "9.9.9" });
});

test("a note of the audit that is not a spend (watch, offer-status) does not make a swap one that began", async () => {
  await withSwap("bob", async ({ sw, set }) => {
    const swap = set.get(sw.id);
    swap.audit.append({ action: "watch", role: "bob", phase: "note", result: "watch loop started at program start" });
    swap.audit.append({ action: "setup", role: "bob", phase: "start", result: "started" });
    swap.audit.append({ action: "setup", role: "bob", phase: "end", result: "ok" });
    assert.deepEqual(set.removalCheck(swap), { ok: true, wallet: false });
  });
});

test("a swap with its own wallet (the first steps make it) is removed only on the person's word; a withdrawn offer's file does not stop it", async () => {
  const wallet = (env, sw) => {
    fs.writeFileSync(path.join(sw.dir, "wallet-addresses.txt"), "ROLE=bob\nBOB_ETH=0x" + "a3".repeat(20) + "\n");
    fs.mkdirSync(path.join(sw.dir, "wallet-setup"));
    fs.writeFileSync(path.join(sw.dir, "wallet-setup", "eth-key.json"), "{}\n");
    fs.writeFileSync(path.join(sw.dir, "offer-post.json"), offerState("closed"));
    fs.writeFileSync(path.join(sw.dir, "eth-deploy-block.txt"), "123456\n");
    fs.mkdirSync(path.join(sw.dir, "bob"));
    fs.mkdirSync(path.join(sw.dir, "rec"));
  };
  await withSwap("bob", async ({ env, sw, api, set }) => {
    assert.deepEqual(set.removalCheck(set.get(sw.id)), { ok: true, wallet: true });
    const run = await runOf(api, sw.id);
    assert.equal(run.body.program.removable, true);
    assert.equal(run.body.program.removable_wallet, true, "the card is told to ask for the person's word");
    // without the word, or with a word that is not a boolean
    const none = await remove(api, sw.id);
    assert.equal(none.status, 409);
    assert.equal(none.body.error, WHY.ack);
    assert.equal((await remove(api, sw.id, { wallet_ack: false })).status, 409);
    for (const bad of ["yes", 1, null, {}]) assert.equal((await remove(api, sw.id, { wallet_ack: bad })).status, 400, JSON.stringify(bad));
    assert.ok(fs.existsSync(sw.dir) && !fs.existsSync(path.join(env.runsDir, ".ended", sw.id)), "nothing was moved");
    assert.equal(removed(auditOf(sw.dir)).length, 0);
    // with it
    const ok = await remove(api, sw.id, { wallet_ack: true });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const kept = path.join(env.runsDir, ".ended", sw.id);
    assert.ok(fs.existsSync(path.join(kept, "wallet-setup", "eth-key.json")), "the swap's key file is kept, not deleted");
    assert.ok(fs.existsSync(path.join(kept, "wallet-addresses.txt")) && fs.existsSync(path.join(kept, "offer-post.json")));
    const lines = removed(auditOf(kept));
    assert.equal(lines.length, 1);
    assert.match(lines[0].result, /^removed before it began: nothing sent, no coins sent to its own address \(the person's word\), folder moved to \.ended$/);
  }, wallet);
  // a swap with no wallet in its folder is not asked for the word, and one that is sent anyway is not refused
  await withSwap("alice", async ({ sw, api, set }) => {
    assert.deepEqual(set.removalCheck(set.get(sw.id)), { ok: true, wallet: false });
    assert.equal((await runOf(api, sw.id)).body.program.removable_wallet, false);
    assert.equal((await remove(api, sw.id, { wallet_ack: true })).status, 200);
  });
});

test("the check refuses what it cannot read or what is held elsewhere: a broken audit chain, a read-only folder, an open handover, a lock that is not ours", async () => {
  // a broken chain of the audit: the line that could hide a send cannot be read
  await withSwap("bob", async ({ env, sw, api, set }) => {
    // one good line, then a line that is not JSON (the chain is checked from the second line on)
    set.get(sw.id).audit.append({ action: "watch", role: "bob", phase: "note", result: "a note" });
    fs.appendFileSync(path.join(sw.pub, "ui-audit.jsonl"), "this line is not JSON\n");
    assert.deepEqual(set.removalCheck(set.get(sw.id)), { ok: false, why: WHY.record });
    assert.equal((await runOf(api, sw.id)).body.program.removable, false);
    const r = await remove(api, sw.id);
    assert.equal(r.status, 409);
    assert.equal(r.body.error, WHY.record);
    assert.ok(fs.existsSync(sw.dir) && !fs.existsSync(path.join(env.runsDir, ".ended", sw.id)));
  });
  // a folder open for reading only (another window holds it)
  await withSwap("alice", async ({ sw, api, set }) => {
    const swap = set.get(sw.id);
    swap.readOnly = true;
    assert.deepEqual(set.removalCheck(swap), { ok: false, why: WHY.readonly });
    const r = await remove(api, sw.id);
    assert.equal(r.status, 409);
    assert.equal(r.body.error, WHY.readonly);
    assert.ok(fs.existsSync(sw.dir));
  });
  // a handover is open on the offers board
  await withSwap("bob", async ({ sw, api, set }) => {
    const swap = set.get(sw.id);
    swap.board = { hs: { stopped: false }, stop() {} };
    assert.deepEqual(set.removalCheck(swap), { ok: false, why: WHY.handover });
    assert.equal((await remove(api, sw.id)).body.error, WHY.handover);
    assert.ok(fs.existsSync(sw.dir));
  });
  // the lock file is not ours any more: the last look before the move refuses, and nothing is written or moved
  await withSwap("alice", async ({ env, sw, api, set }) => {
    const swap = set.get(sw.id);
    swap.runner.assertLock = () => {
      throw Object.assign(new Error("not ours"), { status: 409 });
    };
    const r = await remove(api, sw.id);
    assert.equal(r.status, 409);
    assert.equal(r.body.error, WHY.lock);
    assert.ok(fs.existsSync(sw.dir) && !fs.existsSync(path.join(env.runsDir, ".ended", sw.id)));
    assert.equal(removed(auditOf(sw.dir)).length, 0, "no line says it was removed");
    assert.equal(swap.runner.busy, null, "the busy flag was given back");
  });
});

test("the folder that was moved is whole: put back under runs/, the program opens it again as a swap (a removal is not a deletion)", async () => {
  await withSwap("bob", async ({ env, sw, api, set }) => {
    assert.equal((await remove(api, sw.id, { wallet_ack: true })).status, 200);
    const kept = path.join(env.runsDir, ".ended", sw.id);
    assert.ok(!set.get(sw.id));
    fs.renameSync(kept, sw.dir);
    set.scan();
    const back = set.get(sw.id);
    assert.ok(back && back.runner && !back.refused, "it opens again, with its runner");
    assert.ok(fs.existsSync(path.join(sw.dir, "wallet-setup", "eth-key.json")), "its key file is there");
    assert.equal((await runOf(api, sw.id)).status, 200);
  }, (env, sw) => {
    fs.writeFileSync(path.join(sw.dir, "wallet-addresses.txt"), "ROLE=bob\n");
    fs.mkdirSync(path.join(sw.dir, "wallet-setup"));
    fs.writeFileSync(path.join(sw.dir, "wallet-setup", "eth-key.json"), "{}\n");
  });
});

test("Alice's wallet (a NOID wallet and an Ethereum key) and an offer whose time ran out are allowed too; an offer that is still up is not", async () => {
  await withSwap("alice", async ({ sw, api, set }) => {
    assert.deepEqual(set.removalCheck(set.get(sw.id)), { ok: true, wallet: true });
    assert.equal((await remove(api, sw.id, { wallet_ack: true })).status, 200);
  }, (env, sw) => {
    fs.writeFileSync(path.join(sw.dir, "wallet-addresses.txt"), "ROLE=alice\n");
    fs.mkdirSync(path.join(sw.dir, "wallet-setup"));
    fs.writeFileSync(path.join(sw.dir, "wallet-setup", "noid-wallet.json"), "{}\n");
    fs.writeFileSync(path.join(sw.dir, "wallet-setup", "eth-key.json"), "{}\n");
  });
  // never withdrawn, but expired: the relays and the board drop it, so it is not up
  await withSwap("bob", async ({ sw, api, set }) => {
    assert.deepEqual(set.removalCheck(set.get(sw.id)), { ok: true, wallet: false });
    assert.equal((await remove(api, sw.id)).status, 200);
  }, (env, sw) => fs.writeFileSync(path.join(sw.dir, "offer-post.json"), offerState("open", "open", -60)));
  // not expired yet: still up
  await withSwap("bob", async ({ sw, set }) => {
    assert.deepEqual(set.removalCheck(set.get(sw.id)), { ok: false, why: WHY.offer });
  }, (env, sw) => fs.writeFileSync(path.join(sw.dir, "offer-post.json"), offerState("open", "open", 3600)));
});

// ---------------------------------------------------------------------------------------------------------------- the route
test("POST /api/swap/remove: the request carries the swap and confirm:true and nothing else; the key, the id and a practice id are checked like every route", async () => {
  await withSwap("bob", async ({ env, sw, srv, api }) => {
    const still = () => assert.ok(fs.existsSync(sw.dir) && !fs.existsSync(path.join(env.runsDir, ".ended", sw.id)), "nothing was moved");
    // no confirmation, a confirmation that is not true, another key
    assert.equal((await api("POST", "/api/swap/remove", { swap: sw.id })).status, 400);
    for (const confirm of [false, "true", 1, null, "yes"]) assert.equal((await api("POST", "/api/swap/remove", { swap: sw.id, confirm })).status, 400, JSON.stringify(confirm));
    assert.equal((await remove(api, sw.id, { force: true })).status, 400);
    assert.equal((await remove(api, sw.id, { path: "/" })).status, 400);
    still();
    // the key and the origin
    assert.equal((await api("POST", "/api/swap/remove", { swap: sw.id, confirm: true }, { "x-swap-token": "wrong" })).status, 403);
    assert.equal((await api("POST", "/api/swap/remove", { swap: sw.id, confirm: true }, { "x-swap-token": undefined })).status, 403);
    assert.equal((await api("POST", "/api/swap/remove", { swap: sw.id, confirm: true }, { origin: "http://evil.example" })).status, 403);
    assert.equal((await api("POST", "/api/swap/remove", `{"swap":"${sw.id}","confirm":true}`, { "content-type": "text/plain" })).status, 415);
    assert.equal((await api("GET", "/api/swap/remove")).status === 200, false, "no GET");
    still();
    // the id
    assert.equal((await remove(api, "../../etc")).status, 400);
    assert.equal((await remove(api, undefined)).status, 400);
    assert.equal((await remove(api, "0".repeat(32))).status, 404);
    const practice = await api("POST", "/api/practice/start", { scenario: "settled", role: "alice" });
    const pr = await remove(api, practice.body.id);
    assert.equal(pr.status, 400);
    assert.match(pr.body.error, /practice swap, not a swap/);
    still();
    assert.equal(srv.swapSet.get(sw.id) !== undefined, true);
    // and then it works
    assert.equal((await remove(api, sw.id)).status, 200);
  });
});

test("when the folder cannot be moved nothing is removed: the swap comes back on the list, and its audit log says the removal failed", async () => {
  await withSwap("alice", async ({ env, sw, api, set }) => {
    const r = await remove(api, sw.id);
    assert.equal(r.status, 500, JSON.stringify(r.body));
    assert.equal(r.body.error, "The swap's folder could not be moved, so nothing was removed.");
    assert.ok(fs.existsSync(sw.dir), "the folder is where it was");
    const swap = set.get(sw.id);
    assert.ok(swap && swap.runner, "it is on the list again, open");
    const lines = removed(auditOf(sw.dir));
    assert.equal(lines.length, 2);
    assert.match(lines[1].result, /removal failed: the folder could not be moved; the swap stays/);
    // the other swap can still be removed once the obstacle is gone
    fs.rmSync(path.join(env.runsDir, ".ended"));
    assert.equal((await remove(api, sw.id)).status, 200);
  }, (env) => fs.writeFileSync(path.join(env.runsDir, ".ended"), "a file where the folder should be\n"));
});

test("the audit line is written first: when it cannot be written nothing is moved", async () => {
  await withSwap("alice", async ({ env, sw, api, set }) => {
    const swap = set.get(sw.id);
    swap.audit.append = () => {
      throw new Error("disk full");
    };
    const r = await remove(api, sw.id);
    assert.equal(r.status, 409);
    assert.equal(r.body.error, "This swap's record cannot be read in full, so it cannot be removed.");
    assert.ok(fs.existsSync(sw.dir));
    assert.ok(!fs.existsSync(path.join(env.runsDir, ".ended", sw.id)));
    assert.equal(swap.runner.busy, null, "the busy flag was given back");
  });
});

test("the busy flag is held only while the move runs and is given back; a refusal leaves another step's flag alone", async () => {
  await withSwap("bob", async ({ sw, api, set }) => {
    const swap = set.get(sw.id);
    assert.equal(swap.runner.busy, null);
    let seen = null;
    const real = set.retire.bind(set);
    set.retire = (s) => {
      seen = s.runner.busy;
      return real(s);
    };
    assert.equal((await remove(api, sw.id)).status, 200);
    assert.ok(seen && seen.id === "remove-swap", "no step could begin while the folder moved");
    assert.equal(swap.runner.busy, null);
  });
});

// ---------------------------------------------------------------------------------------------------------------- the card
const BOB = (program) =>
  PF.runPayload("bob", {
    jobs: [PF.job("setup"), PF.job("wallet-setup-bob")],
    wallet: { roles: { alice: {}, bob: { swap_file: false, addresses_file: true, key_address: "0x" + "b2".repeat(20), status: null } } },
    program: { swap: null, own_noid: null, ...program },
  });
async function cardPage(program, routes = {}) {
  const page = await loadPage({
    fetch: PF.router({
      "GET /api/program": () => ({ status: 200, body: PF.prog() }),
      "GET /api/run": () => ({ status: 200, body: BOB(program) }),
      ...routes,
    }),
  });
  const rows = page.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"));
  await rows[1].click();
  await page.flush();
  return page;
}
const inRoot = (page, id) => page.document.body.all((n) => n.attrs && n.attrs.id === id)[0] || null; // what is drawn now, not a node that was drawn once
const removeButton = (page) => inRoot(page, "sc-remove");
const dlgOf = (page) => page.document.body.all((n) => n.tag === "dialog")[0] || null;
const btnIn = (root, text) => root.all((n) => n.tag === "button" && squash(textOf(n)) === text)[0] || null;

test("the card draws Remove this swap only when the program says the swap provably never began", async () => {
  const yes = await cardPage({ removable: true });
  const b = removeButton(yes);
  assert.ok(b, "the button is on the card");
  assert.equal(squash(textOf(b)), "Remove this swap…");
  assert.ok(b.className.split(/\s+/).includes("ghost") && !b.className.split(/\s+/).includes("primary"), "a quiet button, not a call to action");
  assert.ok(!b.disabled);
  assert.match(squash(textOf(inRoot(yes, "rm-why"))), /This swap has not started\. You can take it off your list\./);
  assert.equal(yes.calls.filter((c) => c.method === "POST").length, 0, "drawing it asks nothing");
  for (const program of [{}, { removable: false }, { removable: "true" }, { removable: 1 }, { removable: null }]) assert.ok((await cardPage(program).then(removeButton)) === null, JSON.stringify(program));
});

test("while another step runs the button is drawn disabled with the reason", async () => {
  const busy = await loadPage({
    fetch: PF.router({
      "GET /api/program": () => ({ status: 200, body: PF.prog() }),
      "GET /api/run": () => ({ status: 200, body: BOBBusy() }),
    }),
  });
  const rows = busy.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"));
  await rows[1].click();
  await busy.flush();
  const b = removeButton(busy);
  assert.ok(b && b.disabled === true);
  assert.match(squash(textOf(inRoot(busy, "rm-why"))), /A step of this swap is running/);
});
function BOBBusy() {
  const p = BOB({ removable: true });
  p.actions.busy = { id: "send-claim", job: 3, started_at: 1 };
  return p;
}

test("the dialog says what removing does, asks nothing before the button, and Keep this swap closes it without a request", async () => {
  const page = await cardPage({ removable: true }, { "POST /api/swap/remove": () => ({ status: 200, body: { ok: true, removed: true } }) });
  await removeButton(page).click();
  const dlg = dlgOf(page);
  assert.ok(dlg && dlg.open, "a modal dialog");
  assert.equal(dlg.getAttribute("aria-labelledby"), "rm-title");
  const t = squash(textOf(dlg));
  assert.match(t, /^Remove this swap\? This swap has not started: the program sent nothing for it\./);
  assert.match(t, /Nothing is deleted\. The swap's folder, with the swap's own key, is kept on this computer in the "\.ended" folder inside the program's runs folder, under the name b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2\./);
  assert.match(t, /If you ever find that you sent coins to this swap's address, move that folder back into the runs folder and start the program again: the swap opens again, with its key\./);
  assert.equal(PF.SWAP_B, "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2", "the id in the line is this swap's");
  assert.equal(page.calls.filter((c) => c.url.includes("/api/swap/remove")).length, 0, "nothing was asked on opening");
  await btnIn(dlg, "Keep this swap").click();
  await page.flush();
  assert.ok(dlgOf(page) === null, "closed and removed");
  assert.equal(page.calls.filter((c) => c.url.includes("/api/swap/remove")).length, 0);
});

test("Remove this swap sends { swap, confirm: true } once and nothing else, then the page is back on the list", async () => {
  const sent = [];
  const page = await cardPage({ removable: true }, { "POST /api/swap/remove": (u, body) => (sent.push(body), { status: 200, body: { ok: true, removed: true } }) });
  await removeButton(page).click();
  await btnIn(dlgOf(page), "Remove this swap").click();
  await page.flush();
  assert.deepEqual(sent, [{ swap: PF.SWAP_B, confirm: true }]);
  assert.ok(dlgOf(page) === null, "the dialog is gone");
  assert.equal(page.byId("pg-card").hidden, true, "the swap's card is put away: the page is on the list");
  assert.ok(page.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row")).length >= 1, "the list is drawn");
});

test("with the swap's own wallet in the folder the dialog asks for the person's word: the button waits for the tick and the request carries it", async () => {
  const sent = [];
  const routes = { "POST /api/swap/remove": (u, body) => (sent.push(body), { status: 200, body: { ok: true, removed: true } }) };
  const page = await cardPage({ removable: true, removable_wallet: true }, routes);
  await removeButton(page).click();
  const dlg = dlgOf(page);
  const tick = dlg.all((n) => n.tag === "input" && n.attrs.type === "checkbox")[0];
  assert.ok(tick, "one tick box");
  assert.match(squash(textOf(dlg)), /I have not sent any coins to this swap's own address\./);
  const go = btnIn(dlg, "Remove this swap");
  assert.equal(go.disabled, true, "the button waits for the tick");
  await go.click();
  await page.flush();
  assert.deepEqual(sent, [], "a press on the waiting button sends nothing");
  tick.checked = true;
  await tick.fire("change");
  assert.equal(go.disabled, false);
  tick.checked = false;
  await tick.fire("change");
  assert.equal(go.disabled, true, "unticked again: it waits again");
  tick.checked = true;
  await tick.fire("change");
  await go.click();
  await page.flush();
  assert.deepEqual(sent, [{ swap: PF.SWAP_B, confirm: true, wallet_ack: true }]);
  // a card with no wallet in the folder has no tick box and sends no word
  const bare = await cardPage({ removable: true, removable_wallet: false }, routes);
  await removeButton(bare).click();
  const d2 = dlgOf(bare);
  assert.equal(d2.all((n) => n.tag === "input").length, 0);
  assert.equal(btnIn(d2, "Remove this swap").disabled === true, false);
});

test("a refusal is said in the dialog in the program's words, the swap stays, and nothing else happens", async () => {
  const page = await cardPage({ removable: true }, { "POST /api/swap/remove": () => ({ status: 409, body: { error: WHY.began, removed: false } }) });
  await removeButton(page).click();
  const dlg = dlgOf(page);
  await btnIn(dlg, "Remove this swap").click();
  await page.flush();
  assert.ok(dlgOf(page), "the dialog stays to say why");
  assert.equal(squash(textOf(dlg.all((n) => n.attrs.id === "rm-out")[0])), WHY.began);
  assert.equal(btnIn(dlg, "Remove this swap")?.hidden === true || !btnIn(dlg, "Remove this swap"), true, "the button is not offered again");
  await btnIn(dlg, "Close").click();
  assert.ok(dlgOf(page) === null);
  assert.ok(removeButton(page), "the card is still there");
});

test("an unreachable program is said, and nothing is claimed removed", async () => {
  const page = await cardPage({ removable: true }, { "POST /api/swap/remove": () => { throw new Error("offline"); } });
  await removeButton(page).click();
  const dlg = dlgOf(page);
  await btnIn(dlg, "Remove this swap").click();
  await page.flush();
  assert.match(squash(textOf(dlg.all((n) => n.attrs.id === "rm-out")[0])), /Nothing was removed\./);
  assert.ok(removeButton(page));
});

test("the card's own code makes no request for it: the one request lives in program.js, as the other swap actions do", () => {
  const stage = fs.readFileSync(path.join(__dirname, "..", "stagecard.js"), "utf8");
  const prog = fs.readFileSync(path.join(__dirname, "..", "program.js"), "utf8");
  assert.ok(!stage.includes("/api/swap/remove"));
  assert.ok(prog.includes('"/api/swap/remove"') && /removeSwap,/.test(prog));
});
