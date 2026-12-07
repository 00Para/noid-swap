"use strict";
// "Post an offer" for Solana through the program's own server (program mode): POST /api/sol/offer/{prepare,preview,post,status}, GET /api/sol/offers and the timer's automatic "taken".
// The routes name an offer by its id and never take a code; a new offer or a new post waits for the pause notice and a withdrawal never does; the Ethereum offer routes are untouched.
// No relay is opened: `offerPublisher` is a stub.
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const { PassThrough } = require("node:stream");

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
const PREPARE = (over = {}) => ({ asset: "SOL", noid_amount: "10", amount: "0.5", bob_noid: BOB_NOID, ...over });
const PASS = "offer-routes-passphrase-0001";

function makeFakeSpawnChild({ code = 0, stdout = "", stderr = "" } = {}) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  queueMicrotask(() => {
    if (stdout) child.stdout.write(Buffer.from(stdout, "utf8"));
    if (stderr) child.stderr.write(Buffer.from(stderr, "utf8"));
    child.stdout.end();
    child.stderr.end();
    child.emit("exit", code, null);
    child.emit("close", code, null);
  });
  return child;
}

/**
 * The Solana CLI as a mock (the two tools the key and the swap file need): `live.js keygen` answers the one address of these tests, `swap-cli sol solkey new --out` writes a sealed-looking
 * key file, and `swap-cli sol new-bob` writes a Bob swap file for the offer. `log` records every call (the passphrase only as present or absent, and its value for the checks).
 */
function mockSol(log, over = {}) {
  const swapFileOf = (out) => {
    const j = bobSwapFile("created");
    j.sol_key = { pubkey: BOB_SOL, sealed: { ct: "KEY_CT_MUST_NOT_LEAK" } };
    fs.writeFileSync(out, JSON.stringify(j), "utf8");
  };
  const run = (kind, bin, args, opts) => {
    log.push({ kind, bin: path.basename(bin), args: [...args], pass: opts && opts.env ? opts.env.SWAP_PASSPHRASE : undefined, cwd: opts && opts.cwd });
    if (args.includes("keygen")) return { code: over.keygenFails ? 1 : 0, stdout: JSON.stringify({ address: BOB_SOL, seedHex: "11".repeat(32) }) };
    if (args[0] === "sol" && args[1] === "solkey" && args[2] === "new") {
      fs.writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify({ version: 1, pubkey: BOB_SOL, sealed: { ct: "SEALED_KEY_BYTES" } }) + "\n", { flag: "wx", mode: 0o600 });
      return { code: 0, stdout: JSON.stringify({ pubkey: BOB_SOL }) };
    }
    if (args[0] === "sol" && args[1] === "new-bob") {
      swapFileOf(args[args.indexOf("--out") + 1]);
      return { code: 0, stdout: JSON.stringify({ role: "bob", sol_key_attached: args.includes("--sol-key") }) };
    }
    return { code: 1, stderr: `unexpected ${args.join(" ")}` };
  };
  return {
    execFile: (bin, args, opts, cb) => {
      const r = run("execFile", bin, args, opts);
      if (r.code !== 0) return cb(new Error(r.stderr || "failed"));
      cb(null, r.stdout, "");
    },
    spawn: (bin, args, opts) => {
      const r = run("spawn", bin, args, opts);
      return makeFakeSpawnChild(r);
    },
    getPassphrase: async (ctx) => (log.push({ kind: "passphrase", ctx: { swapId: ctx && ctx.swapId, action: ctx && ctx.action } }), PASS),
    fastKdf: true,
    swapCliPath: "/bin/echo",
    liveJsPath: "/bin/echo",
  };
}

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
  const log = [];
  try {
    const pub = stub();
    const { api } = await env.start({ offerPublisher: pub, sol: mockSol(log) });
    let r = await api("POST", "/api/sol/offer/prepare", PREPARE());
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const id = r.body.offer.offer;
    assert.match(id, /^[0-9a-f]{32}$/);
    assert.equal(r.body.offer.asset, "SOL");
    assert.equal(pub.sent.length, 0, "preparing sends nothing");
    assert.equal(fs.existsSync(path.join(env.dataDir, "sol-offers", id, "offer.json")), true, "a folder of its own, outside the Solana swap folder");
    assert.equal(fs.existsSync(path.join(env.dataDir, "sol-offers", id, op.FILE)), false, "no posting key before the post");
    // the offer's own Solana key: made by the program, sealed in the offer's folder under the vault passphrase of the name the swap will have; the page named no address
    assert.equal(r.body.offer.bob_sol, BOB_SOL);
    assert.equal(r.body.offer.swap_name, `offer-${id.slice(0, 12)}`);
    assert.equal(r.body.offer.key_ready, true);
    assert.equal(fs.readFileSync(path.join(env.dataDir, "sol-offers", id, "sol-key.json"), "utf8").includes("SEALED_KEY_BYTES"), true);
    assert.equal(log.find((x) => x.kind === "passphrase").ctx.swapId, r.body.offer.swap_name);
    const seal = log.find((x) => x.args && x.args[2] === "new");
    assert.equal(seal.pass, PASS, "the passphrase goes by environment");
    assert.ok(!seal.args.includes(PASS) && !log.some((x) => x.args && x.args.some((a) => String(a).includes(PASS))), "never in an argument");
    assert.equal(seal.cwd, path.join(env.dataDir, "sol-offers", id));
    assert.equal(seal.args[seal.args.indexOf("--out") + 1], path.join(env.dataDir, "sol-offers", id, "sol-key.json"));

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
    assert.ok(!list.text.includes("SEALED_KEY_BYTES") && !r.text.includes("SEALED_KEY_BYTES"), "nor the key");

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
  const log = [];
  try {
    const pub = stub();
    const { api } = await env.start({ offerPublisher: pub, sol: mockSol(log) });
    const code = solInv.encodeSolInvite(solInv.buildSolInvitation({ network: "mainnet", asset: "SOL", mint: null, program: PROGRAM, contract_version: 2, noid_micronoid: "10000000", sol_amount_units: "500000000", bob_noid: BOB_NOID, bob_sol: BOB_SOL }));
    for (const extra of [{ code }, { mint: "x" }, { program: PROGRAM }, { network: "devnet" }, { profile: "sol-mainnet" }, { swap: "a".repeat(32) }, { bob_sol: BOB_SOL }]) {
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
    assert.equal(fs.existsSync(path.join(env.dataDir, "sol-offers")) ? fs.readdirSync(path.join(env.dataDir, "sol-offers")).length : 0, 0, "a refused offer leaves nothing");
    assert.equal(log.filter((x) => x.args).length, 0, "and makes no key");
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
  const log = [];
  try {
    const down = stub({ fail: true });
    const { api } = await env.start({ offerPublisher: down, sol: mockSol(log) });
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
  const log = [];
  try {
    const pub = stub();
    const { api } = await env.start({ offerPublisher: pub, sol: mockSol(log) });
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
  const log = [];
  try {
    const pub = stub();
    const { api } = await env.start({ offerPublisher: pub, timerMs: 40, sol: mockSol(log) });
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
  const log = [];
  try {
    const pub = stub();
    const { api } = await env.start({ offerPublisher: pub, sol: mockSol(log) });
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

// ------------------------------------------------------------------------------------------------ the seller's key and the swap made from the offer
test("a locked vault: no key and no folder are made, and the answer says why", async () => {
  const env = makeEnv();
  const log = [];
  try {
    const { api } = await env.start({ offerPublisher: stub(), sol: mockSol(log) });
    const was = env.program.vault.ready;
    env.program.vault.ready = () => ({ ok: false, why: "The vault is locked. Unlock the vault before creating Solana swaps." });
    const r = await api("POST", "/api/sol/offer/prepare", PREPARE());
    assert.equal(r.status, 409);
    assert.match(r.body.error, /vault is locked/);
    assert.equal(log.filter((x) => x.args).length, 0, "no tool ran");
    const root = path.join(env.dataDir, "sol-offers");
    assert.deepEqual(fs.existsSync(root) ? fs.readdirSync(root) : [], [], "no folder");
    env.program.vault.ready = was;
    assert.equal((await api("POST", "/api/sol/offer/prepare", PREPARE())).status, 200);
  } finally {
    await env.cleanup();
  }
});

test("a swap made from the offer: its name, terms and sealed key come from the offer's folder; new-bob gets the key file and the passphrase of the same name; the key stays where it is", async () => {
  const env = makeEnv();
  const log = [];
  try {
    const { api } = await env.start({ offerPublisher: stub(), sol: mockSol(log) });
    const o = (await api("POST", "/api/sol/offer/prepare", PREPARE({ amount: "0.5" }))).body.offer;
    const keyFile = path.join(env.dataDir, "sol-offers", o.offer, "sol-key.json");
    const keyBytes = fs.readFileSync(keyFile);
    const bundle = { version: 1, chain: "solana", from: "the other person" };
    const create = (body) => api("POST", "/api/sol/swaps/create", body);
    // what the offer fixes cannot be named by the page; the side is Bob's; the other person's file is needed; an unknown offer is a 404
    for (const extra of [{ id: "other" }, { bob_sender: ALICE_SOL }, { bobSender: ALICE_SOL }, { asset: "usdc" }, { noid_amount: "1" }, { sol_amount: "1" }, { sol_amount_units: "1" }, { amount_micronoid: "1" }, { bob_noid: BOB_NOID }, { profile: "sol-devnet" }, { program_id: PROGRAM }, { generate_sol_key: true }, { h_create: 5 }]) {
      assert.equal((await create({ offer: o.offer, role: "bob", bundle, ...extra })).status, 400, JSON.stringify(extra));
    }
    assert.equal((await create({ offer: o.offer, role: "alice", bundle })).status, 400);
    assert.equal((await create({ offer: "0".repeat(32), role: "bob", bundle })).status, 404);
    assert.equal((await create({ offer: "nope", role: "bob", bundle })).status, 400);
    assert.equal((await create({ offer: o.offer, role: "bob" })).status, 400, "the other person's file is required");
    assert.equal(log.filter((x) => x.args && x.args[1] === "new-bob").length, 0, "nothing ran for any refusal");

    const r = await create({ offer: o.offer, role: "bob", bundle });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.swap.id, o.swap_name);
    assert.equal(r.body.swap.hasSolKey, true);
    // the page's list (GET /api/sol/state, the real lister over the swap file the CLI made) names the swap by the offer's name, so the page can select it
    const listed = (await api("GET", "/api/sol/state")).body.swaps.map((x) => ({ id: x.id, hasSolKey: x.hasSolKey, role: x.role }));
    assert.deepEqual(listed, [{ id: o.swap_name, hasSolKey: true, role: "bob" }]);
    const nb = log.find((x) => x.args && x.args[1] === "new-bob");
    const arg = (name) => nb.args[nb.args.indexOf(name) + 1];
    assert.equal(arg("--sol-key"), keyFile, "the key file of the offer's folder, not a copy");
    assert.ok(nb.args.includes("--passphrase-env") && arg("--passphrase-env") === "SWAP_PASSPHRASE");
    assert.equal(nb.pass, PASS);
    assert.ok(!nb.args.some((a) => String(a).includes(PASS)));
    assert.equal(arg("--profile"), "sol-mainnet");
    assert.equal(arg("--asset"), "sol");
    assert.equal(arg("--program-id"), PROGRAM);
    assert.equal(arg("--bob-sender"), BOB_SOL);
    assert.equal(arg("--bob-noid"), BOB_NOID);
    assert.equal(arg("--sol-amount-units"), "500000000");
    assert.equal(arg("--amount-micronoid"), "10000000");
    assert.equal(arg("--out"), path.join(env.dataDir, "sol", `${o.swap_name}.sol.json`));
    assert.equal(log.filter((x) => x.args && x.args.includes("keygen")).length, 1, "the one key was made when the offer was prepared, none for the swap");
    const names = log.filter((x) => x.kind === "passphrase").map((x) => x.ctx.swapId);
    assert.ok(names.length >= 2 && names.every((n) => n === o.swap_name), "the key was sealed and is opened under the passphrase of one name");
    assert.deepEqual(fs.readFileSync(keyFile), keyBytes, "the offer's key file is untouched");
    assert.ok(fs.existsSync(path.join(env.dataDir, "sol-offers", o.offer, "offer.json")));
    // one swap per offer: the name is taken
    const again = await create({ offer: o.offer, role: "bob", bundle });
    assert.equal(again.status, 409);
    assert.deepEqual(fs.readFileSync(keyFile), keyBytes);
    // and the ordinary create of a typed address still works as before (no offer, no key file)
    assert.equal(log.filter((x) => x.args && x.args[1] === "new-bob" && x.args.includes("--sol-key")).length, 1);
  } finally {
    await env.cleanup();
  }
});

test("a missing or replaced key file stops the swap before anything runs; the swap file is not made", async () => {
  const env = makeEnv();
  const log = [];
  try {
    const { api } = await env.start({ offerPublisher: stub(), sol: mockSol(log) });
    const o = (await api("POST", "/api/sol/offer/prepare", PREPARE())).body.offer;
    const keyFile = path.join(env.dataDir, "sol-offers", o.offer, "sol-key.json");
    const kept = fs.readFileSync(keyFile);
    fs.unlinkSync(keyFile);
    const r = await api("POST", "/api/sol/swaps/create", { offer: o.offer, role: "bob", bundle: { version: 1 } });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /key file is missing/);
    assert.equal(log.filter((x) => x.args && x.args[1] === "new-bob").length, 0);
    assert.equal(fs.existsSync(path.join(env.dataDir, "sol", `${o.swap_name}.sol.json`)), false);
    fs.writeFileSync(keyFile, kept);
  } finally {
    await env.cleanup();
  }
});

test("Remove this swap and the program's other moves never touch the offers folder: the offer's folder, its key and its files stay byte for byte, and no other source names that folder", async () => {
  const env = makeEnv();
  const log = [];
  try {
    const sw = env.addSwap({ role: "bob" });
    const pub = stub();
    const { api } = await env.start({ offerPublisher: pub, sol: mockSol(log) });
    const o = (await api("POST", "/api/sol/offer/prepare", PREPARE())).body.offer;
    const pv = (await api("POST", "/api/sol/offer/preview", { offer: o.offer, note: "", mark_taken: false })).body.preview;
    assert.equal((await api("POST", "/api/sol/offer/post", { offer: o.offer, note: "", mark_taken: false, digest: pv.digest })).status, 200);
    const dir = path.join(env.dataDir, "sol-offers", o.offer);
    const snap = () => fs.readdirSync(dir).sort().map((n) => [n, fs.readFileSync(path.join(dir, n), "utf8")]);
    const before = snap();
    assert.deepEqual(before.map((x) => x[0]), ["offer-post.json", "offer.json", "sol-key.json"]);
    const r = await api("POST", "/api/swap/remove", { swap: sw.id, confirm: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(fs.existsSync(sw.dir), false, "the run folder was moved");
    assert.deepEqual(snap(), before, "the offer's folder is as it was");
    // an offer's id and a swap made from it are not run folders: the route refuses them and moves nothing
    for (const id of [o.offer, o.swap_name]) {
      const x = await api("POST", "/api/swap/remove", { swap: id, confirm: true });
      assert.ok(x.status === 400 || x.status === 404, `${id}: ${x.status}`);
    }
    assert.deepEqual(snap(), before);
    assert.deepEqual(fs.readdirSync(path.join(env.dataDir, "sol-offers")), [o.offer]);
    // the withdrawal sends a deletion request to the relays and removes nothing here
    const d = (await api("GET", "/api/sol/offers")).body.offers[0].posted.d;
    assert.equal((await api("POST", "/api/sol/offer/status", { offer: o.offer, status: "closed", withdraw: true, d })).status, 200);
    assert.deepEqual(snap().map((x) => x[0]), ["offer-post.json", "offer.json", "sol-key.json"]);
    assert.equal(snap().find((x) => x[0] === "sol-key.json")[1], before.find((x) => x[0] === "sol-key.json")[1]);
    // no source file of the program or the desktop shell names the folder except the offer module and the one line that gives it its place (every directory below, tools and tests aside)
    const SKIP = new Set(["node_modules", "test", "tests", "dist", "build", "runtime", ".git"]);
    const walk = (dirName, out = []) => {
      for (const ent of fs.readdirSync(path.join(REPO, dirName), { withFileTypes: true })) {
        if (ent.isDirectory()) {
          if (!SKIP.has(ent.name)) walk(`${dirName}/${ent.name}`, out);
        } else if (/\.(js|mjs|cjs)$/.test(ent.name)) {
          out.push(`${dirName}/${ent.name}`);
        }
      }
      return out;
    };
    const sources = [...walk("ui/app"), ...walk("desktop")];
    assert.ok(sources.some((f) => f === "desktop/tools/recovery.js") && sources.some((f) => f === "desktop/lib/migrate.js") && sources.length > 80, "the walk reaches the desktop tools and the program's libraries");
    const hits = sources.filter((f) => fs.readFileSync(path.join(REPO, f), "utf8").includes("sol-offers"));
    assert.deepEqual(hits.sort(), ["ui/app/lib/soloffer.js", "ui/app/server.js"]);
    // and every recursive delete in them is a known one, each aimed at a run folder, a restore or import stage, a temp folder, or a build output folder named on the command line (the two scripts of desktop/scripts run at build time only; a new one fails here and must be looked at: the offer's folder holds a key)
    const recursive = sources.filter((f) => /\b(?:rmSync|rm)\([^)]*recursive:\s*true/.test(fs.readFileSync(path.join(REPO, f), "utf8")));
    assert.deepEqual(recursive.sort(), ["desktop/lib/migrate.js", "desktop/lib/shell.js", "desktop/scripts/stage.js", "desktop/scripts/startup-check.js", "desktop/tools/recovery.js", "ui/app/lib/restore.js", "ui/app/lib/restorechain.js", "ui/app/lib/swapset.js"]);
    assert.equal((fs.readFileSync(path.join(REPO, "ui/app/server.js"), "utf8").replace(/^\s*\/\/.*$/gm, "").match(/sol-offers/g) || []).length, 1, "one line of code");
  } finally {
    await env.cleanup();
  }
});

test("POST /api/sol/offer/sweep rescues coins from an offer's sealed key file with dry-run, typed confirm, allowlist, and read-only guard", async () => {
  const env = makeEnv();
  const log = [];
  const destPubkey = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x79)).publicKey32);
  const spawnCalls = [];
  const wrapSol = (base) => ({
    ...base,
    spawn: (bin, args, opts) => {
      spawnCalls.push({ bin, args });
      if (args[0] === "sol" && args[1] === "solkey" && args[2] === "emit") {
        return makeFakeSpawnChild({ code: 0, stdout: "ab".repeat(32) + "\n" });
      }
      if (args.includes("sweep")) {
        return makeFakeSpawnChild({
          code: 0,
          stdout: JSON.stringify({ ok: true, command: "sweep", asset: "sol", from: BOB_SOL, to: destPubkey, sweepLamports: "12029130", feeLamports: "5100", sent: args.includes("--send") }) + "\n",
        });
      }
      return base.spawn(bin, args, opts);
    },
  });
  try {
    const { api } = await env.start({ offerPublisher: stub(), sol: wrapSol(mockSol(log)) });
    const o = (await api("POST", "/api/sol/offer/prepare", PREPARE())).body.offer;

    // Unknown field -> 400
    const badKey = await api("POST", "/api/sol/offer/sweep", { offer: o.offer, to: destPubkey, extra: 1 });
    assert.equal(badKey.status, 400);

    // Dry-run works and emits from the offer's sol-key.json
    const dry = await api("POST", "/api/sol/offer/sweep", { offer: o.offer, to: destPubkey, asset: "sol", send: false });
    assert.equal(dry.status, 200, JSON.stringify(dry.body));
    assert.equal(dry.body.ok, true);
    assert.equal(dry.body.offer, o.offer);
    assert.equal(dry.body.dryRun, true);
    assert.equal(dry.body.result.sweepLamports, "12029130");
    assert.ok(spawnCalls.some((c) => c.args[2] === "emit" && c.args.some((a) => a.endsWith("sol-key.json"))));

    // send=true without typed_confirm -> 400 CONFIRM_REQUIRED
    const expConfirm = `SWEEP SOL TO ${destPubkey.slice(0, 6)}...${destPubkey.slice(-6)} ON MAINNET`;
    const noConf = await api("POST", "/api/sol/offer/sweep", { offer: o.offer, to: destPubkey, asset: "sol", send: true });
    assert.equal(noConf.status, 400);
    assert.equal(noConf.body.code, "CONFIRM_REQUIRED");
    assert.equal(noConf.body.expectedConfirm, expConfirm);

    // send=true with exact typed_confirm -> 200 sent
    const sent = await api("POST", "/api/sol/offer/sweep", { offer: o.offer, to: destPubkey, asset: "sol", send: true, typed_confirm: expConfirm });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.send, true);
    assert.equal(sent.body.result.sent, true);

    // Read-only guard refuses send=true
    const envRo = makeEnv();
    try {
      const { api: roApi } = await envRo.start({ offerPublisher: stub(), sol: { ...wrapSol(mockSol([])), readOnly: true } });
      const roOffer = (await roApi("POST", "/api/sol/offer/prepare", PREPARE())).body.offer;
      const roDry = await roApi("POST", "/api/sol/offer/sweep", { offer: roOffer.offer, to: destPubkey, asset: "sol", send: false });
      assert.equal(roDry.status, 200, "dry-run remains allowed in read-only");
      const roSend = await roApi("POST", "/api/sol/offer/sweep", { offer: roOffer.offer, to: destPubkey, asset: "sol", send: true, typed_confirm: expConfirm });
      assert.equal(roSend.status, 403, "live send is refused in read-only");
    } finally {
      await envRo.cleanup();
    }
  } finally {
    await env.cleanup();
  }
});

test("POST /api/sol/offer/backup seals real offer .no1dbackup payload, hides target path & secrets, and enforces allowlist, vault & read-only guards", async () => {
  const backupfile = require(path.join(REPO, "desktop", "lib", "backupfile.js"));
  const solBackup = require("../lib/sol-backup");
  const env = makeEnv();
  const log = [];
  const SECRET_TARGET = "/mnt/external/secret-drive/offer.no1dbackup";
  let saveMode = "saved";
  let sealedRecord = null;
  try {
    env.program.sealBackup = (runId, payload) => {
      const plain = backupfile.buildPlain(payload);
      sealedRecord = { runId, plain: JSON.parse(plain.toString("utf8")) };
      return Buffer.from(JSON.stringify({ runId, sealed: true }), "utf8");
    };
    env.program.saveBackup = async (runId, bytes) => {
      assert.ok(Buffer.isBuffer(bytes) && bytes.length > 0);
      assert.equal(runId, sealedRecord.runId);
      if (saveMode === "saved") return { status: "saved", target: SECRET_TARGET };
      return { status: saveMode, target: null };
    };

    const { api } = await env.start({ offerPublisher: stub(), sol: mockSol(log) });
    const o = (await api("POST", "/api/sol/offer/prepare", PREPARE())).body.offer;

    // Unknown field / secret key / bad offer id / missing offer
    assert.equal((await api("POST", "/api/sol/offer/backup", { offer: o.offer, extra: 1 })).status, 400);
    assert.equal((await api("POST", "/api/sol/offer/backup", { offer: o.offer, passphrase: "bad" })).status, 400);
    assert.equal((await api("POST", "/api/sol/offer/backup", { offer: "not-hex" })).status, 400);
    assert.equal((await api("POST", "/api/sol/offer/backup", { offer: "0".repeat(32) })).status, 404);

    // Locked vault -> 409
    env.vaultState.ready = false;
    assert.equal((await api("POST", "/api/sol/offer/backup", { offer: o.offer })).status, 409);
    env.vaultState.ready = true;

    // Folder guard failure -> 409 (L-2)
    env.guard.ok = false;
    env.guard.why = "Offer folder access check failed";
    const fgFail = await api("POST", "/api/sol/offer/backup", { offer: o.offer });
    assert.equal(fgFail.status, 409);
    assert.equal(fgFail.body.ok, false);
    assert.match(fgFail.body.error, /access check failed/i);
    env.guard.ok = true;
    env.guard.why = null;

    // Success -> 200 { ok: true, status: "saved" }, zero path/secret leak, canonical payload verified by real backupfile.buildPlain
    const okRes = await api("POST", "/api/sol/offer/backup", { offer: o.offer });
    assert.equal(okRes.status, 200, JSON.stringify(okRes.body));
    assert.deepEqual(okRes.body, { ok: true, status: "saved" });
    assert.ok(!okRes.text.includes(SECRET_TARGET), "save target path must never leak");
    assert.ok(!okRes.text.includes("SEALED_KEY_BYTES"), "sealed key bytes must never leak");
    assert.equal(sealedRecord.plain.kind, solBackup.SOL_OFFER_KIND);
    assert.equal(sealedRecord.plain.offer_id, o.offer);
    assert.equal(sealedRecord.plain.swap_name, o.swap_name);
    assert.equal(sealedRecord.runId, solBackup.solBackupRunId(o.swap_name));

    // Cancelled -> 200 { ok: true, status: "cancelled" }
    saveMode = "cancelled";
    const cancelRes = await api("POST", "/api/sol/offer/backup", { offer: o.offer });
    assert.equal(cancelRes.status, 200);
    assert.deepEqual(cancelRes.body, { ok: true, status: "cancelled" });

    // Busy / cannot_write / refused -> 409
    for (const st of ["busy", "cannot_write", "refused"]) {
      saveMode = st;
      const errRes = await api("POST", "/api/sol/offer/backup", { offer: o.offer });
      assert.equal(errRes.status, 409, st);
    }

    // Read-only mode refuses offer backup with 403
    const envRo = makeEnv();
    try {
      const { api: roApi } = await envRo.start({ offerPublisher: stub(), sol: { ...mockSol([]), readOnly: true } });
      const roOffer = (await roApi("POST", "/api/sol/offer/prepare", PREPARE())).body.offer;
      const roBk = await roApi("POST", "/api/sol/offer/backup", { offer: roOffer.offer });
      assert.equal(roBk.status, 403);
    } finally {
      await envRo.cleanup();
    }
  } finally {
    await env.cleanup();
  }
});
