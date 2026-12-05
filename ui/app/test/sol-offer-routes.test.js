"use strict";
// "Post an offer" for Solana through the program's own server (program mode): POST /api/sol/offer/{prepare,preview,post,status}, GET /api/sol/offers and the timer's automatic "taken".
// The routes name an offer by its id and never take a code; a new offer or a new post waits for the pause notice and a withdrawal never does; the Ethereum offer routes are untouched.
// No relay is opened: `offerPublisher` is a stub.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const op = require("../lib/offerpost");
const so = require("../lib/soloffer");
const solInv = require("../lib/sol-invitation");
const { makeEnv, until } = require("./program-harness");
const { BOB_NOID, noidAddress } = require("./steps-fixtures/settings");

const REPO = path.resolve(__dirname, "..", "..", "..");
const solBase58 = require(path.join(REPO, "sol", "src", "base58.js"));
const solEd25519 = require(path.join(REPO, "sol", "src", "ed25519.js"));

const PROGRAM = "28uXQfRZ6XRRMDbet4XCPKvikuigLwxyz4uKLNucL1TW";
const BOB_SOL = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x55)).publicKey32);
const ALICE_SOL = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x31)).publicKey32);
const PREPARE = (over = {}) => ({ asset: "SOL", noid_amount: "10", amount: "0.5", bob_noid: BOB_NOID, bob_sol: BOB_SOL, ...over });

function stub(over = {}) {
  const sent = [];
  const fn = async (ev) => {
    sent.push(ev);
    if (over.fail) throw new Error("the relays could not be reached");
    return { accepted: 3, total: 3 };
  };
  fn.sent = sent;
  return fn;
}
const one = (ev, name) => {
  const t = ev.tags.filter((x) => x[0] === name);
  return t.length === 1 ? t[0][1] : null;
};

/** A Bob swap file as the Solana swap tool writes it (the fields lib/sol-ops.js readSolSwapPublic reads), on mainnet, with the terms of PREPARE(). */
function bobSwapFile(phase) {
  return {
    version: 1,
    chain: "solana",
    role: "bob",
    phase,
    created_at: 1735000000,
    public: {
      contract_version: 2,
      contract_root: noidAddress(0xd5),
      claim_authority: noidAddress(0xa1),
      hashlock: "0x" + "22".repeat(32),
      alice_noid: noidAddress(0xa1),
      bob_noid: BOB_NOID,
      amount_micronoid: "10000000",
      max_fee_micronoid: "50000",
      h_create: 1000,
      lock_by_height: 1120,
      deadline_height: 1240,
      w_a_s: 3600,
      sol: { profile: "sol-mainnet", asset: "sol", mint: solInv.NATIVE_SOL_MINT_B58, program_id: PROGRAM, amount_units: "500000000", alice_receiver: ALICE_SOL, bob_sender: BOB_SOL, timelock: 1735086400 },
    },
  };
}
function writeBobSwap(env, name, phase) {
  const dir = path.join(env.dataDir, "sol");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.sol.json`), JSON.stringify(bobSwapFile(phase)));
}

test("routes: prepare builds the offer, the preview sends nothing, the post needs its digest, the list and the payload carry no key and no code, withdraw sends closed and the deletion", async () => {
  const env = makeEnv();
  try {
    const pub = stub();
    const { api } = await env.start({ offerPublisher: pub });
    let r = await api("POST", "/api/sol/offer/prepare", PREPARE());
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const id = r.body.offer.offer;
    assert.match(id, /^[0-9a-f]{32}$/);
    assert.equal(r.body.offer.asset, "SOL");
    assert.equal(pub.sent.length, 0, "preparing sends nothing");
    assert.equal(fs.existsSync(path.join(env.dataDir, "sol-offers", id, "offer.json")), true, "a folder of its own, outside the Solana swap folder");
    assert.equal(fs.existsSync(path.join(env.dataDir, "sol-offers", id, op.FILE)), false, "no posting key before the post");

    r = await api("POST", "/api/sol/offer/preview", { offer: id, note: "  hello  ", mark_taken: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const pv = r.body.preview;
    assert.equal(pv.note, "hello");
    assert.ok(pv.lines.some((l) => l.k === "Refund deadlines" && l.v === "Solana: about 1 hour. NOID: about 4 hours 34 minutes."));
    assert.ok(pv.lines.some((l) => l.k === "Program" && l.v === PROGRAM));
    assert.equal(pub.sent.length, 0, "a preview is not a send");

    r = await api("POST", "/api/sol/offer/post", { offer: id, note: "hello", mark_taken: true });
    assert.equal(r.status, 409);
    r = await api("POST", "/api/sol/offer/post", { offer: id, note: "other", mark_taken: true, digest: pv.digest });
    assert.equal(r.status, 409);
    assert.equal(pub.sent.length, 0);
    r = await api("POST", "/api/sol/offer/post", { offer: id, note: "hello", mark_taken: true, digest: pv.digest });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.offer.status, "open");
    assert.equal(r.body.offer.accepted, 3);
    assert.equal(pub.sent.length, 1);
    assert.equal(one(pub.sent[0], "invite").startsWith("no1dinv1:"), true);
    assert.equal(solInv.decodeSolInvite(one(pub.sent[0], "invite")).invite.program, PROGRAM);

    const st = op.readState(path.join(env.dataDir, "sol-offers", id));
    const list = await api("GET", "/api/sol/offers");
    assert.equal(list.status, 200);
    assert.equal(list.body.offers.length, 1);
    assert.equal(list.body.offers[0].posted.status, "open");
    assert.ok(!list.text.includes(st.secret), "the key is never in the page's payload");
    assert.ok(!list.text.includes("no1dinv1:"), "nor the code");

    r = await api("POST", "/api/sol/offer/status", { offer: id, status: "closed", withdraw: true, d: list.body.offers[0].posted.d });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.offer.status, "closed");
    assert.equal(pub.sent.length, 3, "the closed note, then the deletion request");
    assert.equal(one(pub.sent[1], "status"), "closed");
    assert.equal(pub.sent[2].kind, 5);
    r = await api("POST", "/api/sol/offer/status", { offer: id, status: "bogus" });
    assert.equal(r.status, 400);
    r = await api("POST", "/api/sol/offer/status", { offer: id, status: "closed", d: "e".repeat(32) });
    assert.equal(r.status, 409);
  } finally {
    await env.cleanup();
  }
});

test("routes: only the offer's own fields are taken, a code or a token or a program is never taken, bad ids and bad types are refused, and nothing is sent", async () => {
  const env = makeEnv();
  try {
    const pub = stub();
    const { api } = await env.start({ offerPublisher: pub });
    const code = solInv.encodeSolInvite(solInv.buildSolInvitation({ network: "mainnet", asset: "SOL", mint: null, program: PROGRAM, contract_version: 2, noid_micronoid: "10000000", sol_amount_units: "500000000", bob_noid: BOB_NOID, bob_sol: BOB_SOL }));
    for (const extra of [{ code }, { mint: "x" }, { program: PROGRAM }, { network: "devnet" }, { profile: "sol-mainnet" }, { swap: "a".repeat(32) }]) {
      const r = await api("POST", "/api/sol/offer/prepare", { ...PREPARE(), ...extra });
      assert.equal(r.status, 400, JSON.stringify(extra));
    }
    let r = await api("POST", "/api/sol/offer/prepare", PREPARE({ asset: "USDT" }));
    assert.equal(r.status, 422);
    assert.match(r.body.error, /USDT on Solana is not offered/);
    r = await api("POST", "/api/sol/offer/prepare", PREPARE({ amount: "25.000000001" }));
    assert.equal(r.status, 422);
    r = await api("POST", "/api/sol/offer/prepare", PREPARE({ noid_amount: "500.000001" }));
    assert.equal(r.status, 422);
    r = await api("POST", "/api/sol/offer/prepare", PREPARE({ bob_sol: "nope" }));
    assert.equal(r.status, 422);
    assert.equal(fs.existsSync(path.join(env.dataDir, "sol-offers")) ? fs.readdirSync(path.join(env.dataDir, "sol-offers")).length : 0, 0, "a refused offer leaves nothing");
    // a code is not an offer id, and the preview, the post and the status take no code
    const own = {
      preview: { note: "", mark_taken: false },
      post: { note: "", mark_taken: false, digest: "0".repeat(32) },
      status: { status: "closed" },
    };
    for (const route of ["preview", "post", "status"]) {
      r = await api("POST", `/api/sol/offer/${route}`, { ...own[route], offer: code });
      assert.equal(r.status, 400, `${route}: a code is not an offer id`);
      r = await api("POST", `/api/sol/offer/${route}`, { ...own[route], offer: "0".repeat(32), code });
      assert.equal(r.status, 400, `${route}: a code is an unknown field`);
      r = await api("POST", `/api/sol/offer/${route}`, { ...own[route], offer: "0".repeat(32) });
      assert.equal(r.status, 404, `${route}: no such offer`);
      r = await api("POST", `/api/sol/offer/${route}`, {});
      assert.equal(r.status, 400, `${route}: no offer`);
    }
    r = await api("POST", "/api/sol/offer/preview", { offer: "0".repeat(32), mark_taken: "yes" });
    assert.equal(r.status, 400);
    const ok = (await api("POST", "/api/sol/offer/prepare", PREPARE())).body.offer.offer;
    r = await api("POST", "/api/sol/offer/status", { offer: ok, status: "closed", withdraw: "yes" });
    assert.equal(r.status, 400);
    r = await api("POST", "/api/sol/offer/preview", { offer: ok, note: 7 });
    assert.equal(r.status, 400, "a note that is not text");
    // a body that is too large is refused by the adapter before the route reads it
    r = await api("POST", "/api/sol/offer/prepare", PREPARE({ bob_noid: "o".repeat(3000) }));
    assert.ok(r.status === 413 || r.status === 400, String(r.status));
    // the page needs its key; a read of the list needs it too
    assert.equal((await api("POST", "/api/sol/offer/prepare", PREPARE(), { "x-swap-token": undefined })).status, 403);
    assert.equal((await api("GET", "/api/sol/offers", undefined, { "x-swap-token": undefined })).status, 401);
    assert.equal((await api("POST", "/api/sol/offer/prepare", PREPARE(), { origin: "https://evil.example" })).status, 403);
    assert.equal(pub.sent.length, 0);
  } finally {
    await env.cleanup();
  }
});

test("routes: the pause notice stops a new offer and a new post, never a withdrawal; a relay failure is the offer's own state (200 with the error)", async () => {
  const env = makeEnv();
  try {
    const down = stub({ fail: true });
    const { api } = await env.start({ offerPublisher: down });
    const id = (await api("POST", "/api/sol/offer/prepare", PREPARE())).body.offer.offer;
    const pv = (await api("POST", "/api/sol/offer/preview", { offer: id, note: "", mark_taken: false })).body.preview;
    const post = { offer: id, note: "", mark_taken: false, digest: pv.digest };
    env.program.updateStatus = () => ({ state: "ok", unsafeForNewSwaps: true, unsafeNote: "Paused for upgrade" });
    let r = await api("POST", "/api/sol/offer/prepare", PREPARE({ amount: "0.6" }));
    assert.equal(r.status, 409);
    assert.match(r.body.error, /./);
    r = await api("POST", "/api/sol/offer/post", post);
    assert.equal(r.status, 409);
    assert.equal(down.sent.length, 0);
    env.program.updateStatus = () => ({ state: "ok", unsafeForNewSwaps: false, unsafeNote: null });
    r = await api("POST", "/api/sol/offer/post", post);
    assert.equal(r.status, 200, "the failure of the relays is not an error of the request");
    assert.equal(r.body.offer.accepted, 0);
    assert.equal(r.body.offer.pending, true);
    assert.match(r.body.offer.error, /could not be reached/);
    // while paused: sending the open note again waits, a withdrawal does not
    env.program.updateStatus = () => ({ state: "ok", unsafeForNewSwaps: true, unsafeNote: "Paused for upgrade" });
    assert.equal((await api("POST", "/api/sol/offer/status", { offer: id, status: "open" })).status, 409);
    r = await api("POST", "/api/sol/offer/status", { offer: id, status: "closed", withdraw: true });
    assert.equal(r.status, 200, "a withdrawal never waits on a notice");
    assert.equal(r.body.offer.status, "closed");
  } finally {
    await env.cleanup();
  }
});

test("routes: the Ethereum offer routes are unchanged (a Solana offer id is not a swap), and the list is empty before any offer", async () => {
  const env = makeEnv();
  try {
    const pub = stub();
    const { api } = await env.start({ offerPublisher: pub });
    assert.deepEqual((await api("GET", "/api/sol/offers")).body, { ok: true, offers: [] });
    const id = (await api("POST", "/api/sol/offer/prepare", PREPARE())).body.offer.offer;
    for (const route of ["preview", "post", "status"]) {
      const r = await api("POST", `/api/offerpost/${route}`, { swap: id, status: "closed" });
      assert.equal(r.status, 404, `${route}: an offer id is no swap`);
    }
    assert.equal(pub.sent.length, 0);
  } finally {
    await env.cleanup();
  }
});

test("timer: 'taken' is sent by itself once a Bob swap of this program with exactly the offer's terms shows the other person's NOID funded, and not before", async () => {
  const env = makeEnv();
  try {
    const pub = stub();
    const { api } = await env.start({ offerPublisher: pub, timerMs: 40 });
    const id = (await api("POST", "/api/sol/offer/prepare", PREPARE())).body.offer.offer;
    const pv = (await api("POST", "/api/sol/offer/preview", { offer: id, note: "", mark_taken: true })).body.preview;
    assert.equal((await api("POST", "/api/sol/offer/post", { offer: id, note: "", mark_taken: true, digest: pv.digest })).status, 200);
    writeBobSwap(env, "bob-one", "created");
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(pub.sent.length, 1, "a swap that is only created: nothing of the other person's is funded");
    writeBobSwap(env, "bob-one", "noid_funded");
    await until(() => pub.sent.length >= 2, "the automatic taken");
    assert.equal(one(pub.sent[1], "status"), "taken");
    assert.equal(one(pub.sent[1], "d"), one(pub.sent[0], "d"));
    assert.equal(pub.sent[1].pubkey, pub.sent[0].pubkey);
    await until(async () => (await api("GET", "/api/sol/offers")).body.offers[0].posted.status === "taken", "the view says taken");
  } finally {
    await env.cleanup();
  }
});

test("taking a posted Solana offer still works: the code in the note is read by POST /api/invitation/parse as a Solana mainnet invitation with the poster's terms", async () => {
  const env = makeEnv();
  try {
    const pub = stub();
    const { api } = await env.start({ offerPublisher: pub });
    const id = (await api("POST", "/api/sol/offer/prepare", PREPARE({ asset: "USDC", amount: "100" }))).body.offer.offer;
    const pv = (await api("POST", "/api/sol/offer/preview", { offer: id, note: "", mark_taken: true })).body.preview;
    await api("POST", "/api/sol/offer/post", { offer: id, note: "", mark_taken: true, digest: pv.digest });
    const invite = one(pub.sent[0], "invite");
    const r = await api("POST", "/api/invitation/parse", { code: invite });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.chain, "solana");
    assert.equal(r.body.network, "mainnet");
    assert.equal(r.body.asset, "USDC");
    assert.equal(r.body.fields.program, PROGRAM);
    assert.equal(r.body.fields.mint, so.USDC_MINT);
    assert.equal(r.body.fields.bob_sol, BOB_SOL);
    assert.equal(r.body.fields.bob_noid, BOB_NOID);
    assert.equal(r.body.fields.sol_amount, "100");
    assert.equal(r.body.fields.noid_amount, "10");
    assert.equal(r.body.canonicalCode, invite);
    assert.equal(r.body.mainnetBlocked, false);
  } finally {
    await env.cleanup();
  }
});
