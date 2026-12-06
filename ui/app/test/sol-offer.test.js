"use strict";
// "Post an offer" for SOL or USDC on Solana (lib/soloffer.js, 0.4.1): the terms are checked fail closed (mainnet only, the one final program, SOL and USDC only, the real USDC mint, the caps
// of SOL_MAINNET), the note passes the board's crawler and the 0.4.0 program's own board parser, the person's click is the only send, and the automatic "taken" needs an exact match.
// No relay is opened: `publish` is a stub.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const op = require("../lib/offerpost");
const so = require("../lib/soloffer");
const solInv = require("../lib/sol-invitation");
const ethInv = require("../lib/invitation");
const orderbook = require("../lib/orderbook");
const solOps = require("../lib/sol-ops");
const note = require("../lib/board/note");
const { makeSettings, BOB_NOID, BOB_ETH } = require("./steps-fixtures/settings");

const REPO = path.resolve(__dirname, "..", "..", "..");
const solBase58 = require(path.join(REPO, "sol", "src", "base58.js"));
const solEd25519 = require(path.join(REPO, "sol", "src", "ed25519.js"));
const solCodec = require(path.join(REPO, "sol", "src", "codec.js"));

const NOW = 1_800_000_000;
const BOB_SOL = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x55)).publicKey32);
const OTHER_SOL = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x56)).publicKey32);
const PROGRAM = "28uXQfRZ6XRRMDbet4XCPKvikuigLwxyz4uKLNucL1TW";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

const FIELDS = (over = {}) => ({ asset: "SOL", noid_amount: "10", amount: "0.5", bob_noid: BOB_NOID, ...over });
function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "no1d-soloffer-"));
}
function stub(over = {}) {
  const sent = [];
  const fn = async (ev) => {
    sent.push(ev);
    if (over.fail) throw new Error(over.fail === true ? "the relays could not be reached" : over.fail);
    return { accepted: over.accepted === undefined ? 3 : over.accepted, total: 3 };
  };
  fn.sent = sent;
  return fn;
}
/** What lib/sol-ops.js makeOfferKey does, without a CLI: a sealed-looking key file in the offer's folder, and the one fixed address. `keys` records each call. */
function fakeKeys(over = {}) {
  const keys = [];
  const makeKey = async ({ id, dir, swapId }) => {
    keys.push({ id, dir, swapId });
    if (over.fail) throw over.fail;
    if (over.partial) fs.writeFileSync(path.join(dir, so.KEY_FILE), '{"sealed":"x"}\n', { flag: "wx", mode: 0o600 });
    if (over.failAfterKey) throw over.failAfterKey;
    fs.writeFileSync(path.join(dir, so.KEY_FILE), JSON.stringify({ version: 1, pubkey: BOB_SOL, sealed: { ct: "SEALED_KEY_BYTES" } }) + "\n", { flag: "wx", mode: 0o600 });
    return { pubkey: over.pubkey || BOB_SOL, keyFile: path.join(dir, so.KEY_FILE) };
  };
  makeKey.keys = keys;
  return makeKey;
}
function make(over = {}) {
  const root = path.join(tmpRoot(), "sol-offers");
  const pub = over.publish || stub();
  const clock = { now: NOW };
  const makeKey = over.makeKey || fakeKeys();
  const store = so.createSolOffers({ rootDir: root, publish: pub, now: () => clock.now, listSwaps: over.listSwaps, makeDir: over.makeDir, makeKey });
  return { root, pub, clock, store, makeKey };
}
/** A canonical mainnet code, built straight with the invitation module (so the tests do not lean on the code under test). */
function code(over = {}) {
  const asset = over.asset || "SOL";
  return solInv.encodeSolInvite(
    solInv.buildSolInvitation({
      network: "mainnet",
      asset,
      mint: asset === "SOL" ? null : asset === "USDC" ? USDC : USDT,
      program: PROGRAM,
      contract_version: 2,
      noid_micronoid: "10000000",
      sol_amount_units: asset === "SOL" ? "500000000" : "25000000",
      bob_noid: BOB_NOID,
      bob_sol: BOB_SOL,
      ...over.params,
    })
  );
}
const envelope = (obj) => {
  const payload = Buffer.from(JSON.stringify(obj), "utf8");
  const csum = crypto.createHash("sha256").update(payload).digest().subarray(0, 4);
  return "no1dinv1:" + Buffer.concat([payload, csum]).toString("base64url");
};
const rawInvite = (over = {}) => ({ kind: "no1d-swap-invitation", v: 3, chain: "solana", network: "mainnet", asset: "SOL", mint: null, program: PROGRAM, contract_version: 2, noid_micronoid: "10000000", sol_amount_units: "500000000", bob_noid: BOB_NOID, bob_sol: BOB_SOL, ...over });
const one = (ev, name) => {
  const t = ev.tags.filter((x) => x[0] === name);
  return t.length === 1 && t[0].length === 2 ? t[0][1] : null;
};
const zeroBits = (hex) => {
  let n = 0;
  for (const ch of hex) {
    const v = parseInt(ch, 16);
    if (v === 0) n += 4;
    else return n + (Math.clz32(v) - 28);
  }
  return n;
};
/**
 * The board's crawler rules for a Solana offer, written from the web copy's own rules (scripts/update-offers.mjs validateOfferEvent and js/invite-codec.js v: 3), with its pins and caps as literals here.
 * (The real validator of the web copy was also run once on these events: see the notes of the 0.4.1 work.)
 */
function crawler(ev, nowSec) {
  const bad = (reason) => ({ ok: false, reason });
  if (!note.verifyEvent(ev)) return bad("id or signature");
  if (Object.keys(ev).length !== 7 || ev.kind !== 32871 || ev.content !== "") return bad("shape");
  if (!ev.tags.some((t) => t.length === 2 && t[0] === "t" && t[1] === "no1d-swap-web-v1")) return bad("topic");
  const d = one(ev, "d");
  if (d === null || !/^[0-9a-f]{32}$/.test(d)) return bad("d");
  const sts = ev.tags.filter((t) => t[0] === "status");
  if (sts.length > 1) return bad("status twice");
  let status = "open";
  if (sts.length === 1) {
    if (sts[0].length !== 2 || !["open", "taken", "closed"].includes(sts[0][1])) return bad("status");
    status = sts[0][1];
  }
  if (ev.created_at > nowSec + 300 || ev.created_at < nowSec - 86400) return bad("time");
  const e = one(ev, "expiration");
  if (e === null || !/^\d{1,12}$/.test(e)) return bad("expiration");
  const exp = Number(e);
  if (exp <= ev.created_at || exp > ev.created_at + 86400 + 300) return bad("expiration window");
  const nt = ev.tags.filter((t) => t[0] === "nonce");
  if (nt.length !== 1 || nt[0].length !== 3) return bad("nonce tag");
  if (Number(nt[0][2]) < 16 || zeroBits(ev.id) < Number(nt[0][2])) return bad("difficulty");
  if (status !== "open") return { ok: true, status, d };
  const inviteTags = ev.tags.filter((t) => t[0] === "invite");
  if (inviteTags.length !== 1 || inviteTags[0].length !== 2 || !inviteTags[0][1].trim().startsWith("no1dinv1:")) return bad("invite tag");
  const rawNote = (ev.tags.find((t) => t[0] === "note") || [0, ""])[1];
  if (rawNote.includes("no1dinv1:")) return bad("invite code in note");
  const dec = solInv.decodeSolInvite(inviteTags[0][1].trim());
  if (!dec.ok) return bad("invite code");
  const i = dec.invite;
  if (i.network !== "mainnet" || i.program !== PROGRAM) return bad("unpinned");
  if (!["SOL", "USDC"].includes(i.asset)) return bad("asset");
  if (BigInt(i.noid_micronoid) > 500_000_000n) return bad("noid cap");
  if (BigInt(i.sol_amount_units) > (i.asset === "SOL" ? 25_000_000_000n : 2_500_000_000n)) return bad("amount cap");
  return { ok: true, status, d, invite: i };
}
const confirmOf = (store, id, o) => store.preview({ offer: id, ...o }).digest;

// ------------------------------------------------------------------------------------------------ the numbers come from the Rust file
test("the pinned program, the caps and the refund deadlines are the ones in swap-cli/src/sol_params.rs (SOL_MAINNET) and the program's constants", async () => {
  const rs = fs.readFileSync(path.join(REPO, "swap-cli", "src", "sol_params.rs"), "utf8");
  const block = /pub const SOL_MAINNET:\s*SolGates\s*=\s*SolGates\s*\{([\s\S]*?)\n\};/.exec(rs);
  assert.ok(block, "SOL_MAINNET is in the file");
  const field = (name) => {
    const m = new RegExp(`\\b${name}:\\s*([0-9_]+)\\s*,`).exec(block[1]);
    assert.ok(m, `SOL_MAINNET.${name}`);
    return BigInt(m[1].replace(/_/g, ""));
  };
  assert.equal(field("max_noid_micro"), so.MAX_NOID_MICRO);
  assert.equal(field("max_sol_lamports"), so.ASSETS.SOL.max);
  assert.equal(field("max_spl_units"), so.ASSETS.USDC.max);
  assert.match(rs, /pub const SOLANA_RENT_EXEMPT_ZERO_BYTES: u64 = 890_880;/);
  assert.match(block[1], /min_native_sol_lamports: SOLANA_RENT_EXEMPT_ZERO_BYTES,/);
  assert.equal(field("w_a_s"), BigInt(so.TIMING.solana_s), "Alice's reveal window on Solana: the Solana refund deadline");
  assert.equal(field("d_offset"), BigInt(so.TIMING.noid_blocks), "the Parano1d deadline in blocks");
  const opsSrc = fs.readFileSync(path.join(__dirname, "..", "lib", "sol-ops.js"), "utf8");
  assert.equal(Number(/const SOL_NOID_BLOCK_S = (\d+);/.exec(opsSrc)[1]), so.TIMING.noid_block_s, "a Parano1d block is thirty seconds");
  assert.equal(so.refundLine(), "Solana: about 1 hour. NOID: about 4 hours 34 minutes.");
  assert.equal(so.NOID_DEADLINE_S, 16_440);
  // the pinned program bytes of the Rust file are the base58 literal; the codec of the Solana scripts and the invitation module agree
  const bytes = /pinned_program_id:\s*Some\(\[([\s\S]*?)\]\)/.exec(block[1])[1].match(/0x[0-9a-f]{2}/g).map((h) => parseInt(h, 16));
  assert.equal(solBase58.encodePubkey(Buffer.from(bytes)), so.PROGRAM);
  assert.equal(so.PROGRAM, PROGRAM);
  assert.equal(so.PROGRAM, solInv.SOL_PINNED_PROGRAMS.mainnet);
  assert.equal(so.PROGRAM, solCodec.MAINNET_HTLC_PROGRAM_ID_B58);
  assert.equal(so.USDC_MINT, USDC);
  assert.equal(so.USDC_MINT, solInv.MAINNET_USDC_MINT_B58);
  assert.equal(so.ASSETS.USDC.mint, solInv.SOL_ASSET_SPECS.mainnet.USDC.mint);
  assert.equal(so.ASSETS.SOL.min, solInv.SOLANA_RENT_EXEMPT_ZERO_BYTES);
  assert.equal(so.MIN_NOID_MICRO, solInv.MIN_NOID_MICRO);
  assert.equal(so.durationWords(3600), "1 hour");
  assert.equal(so.durationWords(16_440), "4 hours 34 minutes");
});

// ------------------------------------------------------------------------------------------------ the terms
test("terms: a SOL and a USDC mainnet code are accepted, at the caps too", async () => {
  for (const c of [code(), code({ asset: "USDC" }), code({ params: { noid_micronoid: "500000000", sol_amount_units: "25000000000" } }), code({ asset: "USDC", params: { noid_micronoid: "500000000", sol_amount_units: "2500000000" } })]) {
    const t = so.solTermsOf(c);
    assert.equal(t.code, c);
    assert.ok(t.asset === "SOL" || t.asset === "USDC");
  }
  const t = so.solTermsOf(code({ asset: "USDC" }));
  assert.equal(t.assetSpec.mint, USDC);
  assert.equal(t.fields.noid_amount, "10");
  assert.equal(t.fields.sol_amount, "25");
});

test("terms refuse: an Ethereum code, a test network, USDT, a wrong program, a wrong mint, over-cap amounts, a damaged or not canonical code, anything that is not a code", async () => {
  const eth = ethInv.encodeCode(makeSettings({ role: "bob", profile: "production", chain_id: 1, contract: "0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70", amount_micronoid: "20000000000", amount_wei: "1000000000000000000", alice_noid: null, alice_eth: null, bob_eth: null }), BOB_ETH);
  const devnet = solInv.encodeSolInvite(solInv.buildSolInvitation({ network: "devnet", asset: "SOL", mint: null, program: PROGRAM.replace("28uX", "28uY") === PROGRAM ? OTHER_SOL : OTHER_SOL, contract_version: 2, noid_micronoid: "10000000", sol_amount_units: "100000000", bob_noid: BOB_NOID, bob_sol: BOB_SOL }));
  const localnet = solInv.encodeSolInvite(solInv.buildSolInvitation({ network: "localnet", asset: "USDC", mint: solInv.DEVNET_USDC_MINT_B58, program: OTHER_SOL, contract_version: 2, noid_micronoid: "10000000", sol_amount_units: "1000000", bob_noid: BOB_NOID, bob_sol: BOB_SOL }));
  const good = code();
  const refused = {
    "an Ethereum code": eth,
    "a devnet code": devnet,
    "a localnet code": localnet,
    "USDT on mainnet (the invitation reader still knows it)": code({ asset: "USDT" }),
    "another program": envelope(rawInvite({ program: OTHER_SOL })),
    "the wrong USDC mint": envelope(rawInvite({ asset: "USDC", mint: USDT, sol_amount_units: "25000000" })),
    "a token on a SOL offer": envelope(rawInvite({ mint: USDC })),
    "NOID over the cap": envelope(rawInvite({ noid_micronoid: "500000001" })),
    "SOL over the cap": envelope(rawInvite({ sol_amount_units: "25000000001" })),
    "USDC over the cap": envelope(rawInvite({ asset: "USDC", mint: USDC, sol_amount_units: "2500000001" })),
    "SOL under the rent floor": envelope(rawInvite({ sol_amount_units: "890879" })),
    "NOID under the dust floor": envelope(rawInvite({ noid_micronoid: "9999" })),
    "a contract version of the Ethereum side": envelope(rawInvite({ contract_version: 1 })),
    "an unknown key": envelope({ ...rawInvite(), extra: 1 }),
    "a missing key": envelope((({ bob_sol, ...r }) => r)(rawInvite())),
    "a secret field": envelope({ ...rawInvite(), seed: "00" }),
    "Bob's Solana address is the program": envelope(rawInvite({ bob_sol: PROGRAM })),
    "Bob's Solana address is not a key": envelope(rawInvite({ bob_sol: "11111111111111111111111111111111" })),
    "a bad checksum": good.slice(0, -2) + (good.endsWith("AA") ? "BB" : "AA"),
    "a cut code": good.slice(0, 40),
    "a code with white space around it (not canonical)": ` ${good}\n`,
    "the code in capitals": good.toUpperCase(),
    "no prefix": good.slice("no1dinv1:".length),
    "the raw JSON": JSON.stringify(rawInvite()),
    "an empty text": "",
    "a number": 7,
    "nothing": undefined,
    "an object": { code: good },
    "a very long text": "no1dinv1:" + "A".repeat(5000),
  };
  for (const [label, c] of Object.entries(refused)) {
    assert.throws(() => so.solTermsOf(c), (e) => e instanceof op.OfferPostError && e.status === 409, `${label} must be refused with a 409`);
  }
  assert.doesNotThrow(() => so.solTermsOf(good));
  // the messages that name the rule
  assert.throws(() => so.solTermsOf(code({ asset: "USDT" })), /USDT on Solana is not offered in this release/);
  assert.throws(() => so.solTermsOf(devnet), /Solana mainnet swaps only/);
});

// ------------------------------------------------------------------------------------------------ prepare
test("prepare builds the code itself, from the person's fields only, and sends nothing", async () => {
  const { store, pub, root } = make();
  const v = await store.prepare(FIELDS());
  assert.match(v.offer, /^[0-9a-f]{32}$/);
  assert.equal(v.asset, "SOL");
  assert.equal(v.noid_amount, "10");
  assert.equal(v.amount, "0.5");
  assert.equal(v.bob_sol, BOB_SOL);
  assert.equal(v.posted, null);
  assert.equal(pub.sent.length, 0, "preparing sends nothing");
  const rec = JSON.parse(fs.readFileSync(path.join(root, v.offer, "offer.json"), "utf8"));
  assert.equal(rec.code, code());
  assert.deepEqual(Object.keys(rec).sort(), ["code", "created_at", "id", "v"]);
  assert.ok(!JSON.stringify(v).includes("no1dinv1:"), "the page's view never carries the code");
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(root, v.offer, "offer.json")).mode & 0o077, 0, "owner only");
  const u = await store.prepare(FIELDS({ asset: "usdc", noid_amount: " 25.5 ", amount: "100.25" }));
  assert.equal(u.asset, "USDC");
  assert.equal(u.amount, "100.25");
  assert.equal(solInv.decodeSolInvite(JSON.parse(fs.readFileSync(path.join(root, u.offer, "offer.json"), "utf8")).code).invite.mint, USDC);
  // the same fields again, before anything was posted: the same offer
  assert.equal((await store.prepare(FIELDS())).offer, v.offer);
  assert.equal(store.list().length, 2);
});

test("prepare refuses what the release does not post: USDT, no coin, a token or program or network or code of the caller, odd numbers, over-cap amounts, bad addresses", async () => {
  const { store, root } = make();
  const bad = (fields, status, re) => assert.rejects(async () => store.prepare(fields), (e) => e instanceof op.OfferPostError && e.status === status && re.test(e.message), JSON.stringify(fields).slice(0, 120));
  await bad(FIELDS({ asset: "USDT" }), 422, /USDT on Solana is not offered/);
  await bad(FIELDS({ asset: "usdt" }), 422, /USDT on Solana is not offered/);
  await bad(FIELDS({ asset: "ETH" }), 422, /Choose SOL or USDC/);
  await bad(FIELDS({ asset: "" }), 422, /Choose SOL or USDC/);
  await bad(FIELDS({ asset: undefined }), 422, /Choose SOL or USDC/);
  for (const extra of [{ mint: USDT }, { program: PROGRAM }, { network: "devnet" }, { code: code() }, { profile: "sol-mainnet" }, { bob_sender: BOB_SOL }, { __proto__: null, x: 1 }]) bad({ ...FIELDS(), ...extra }, 400, /takes the coin/);
  await bad(JSON.parse('{"asset":"SOL","noid_amount":"1","amount":"0.1","bob_noid":"x","bob_sol":"y","__proto__":{"a":1}}'), 400, /takes the coin/);
  await bad(null, 400, /plain object/);
  await bad([], 400, /plain object/);
  await bad(FIELDS({ noid_amount: "0" }), 422, /more than zero/);
  await bad(FIELDS({ noid_amount: "-1" }), 422, /plain number/);
  await bad(FIELDS({ noid_amount: "1e3" }), 422, /plain number/);
  await bad(FIELDS({ noid_amount: "1,5" }), 422, /plain number/);
  await bad(FIELDS({ noid_amount: "0x10" }), 422, /plain number/);
  await bad(FIELDS({ noid_amount: "1.1234567" }), 422, /more than 6 decimal/);
  await bad(FIELDS({ noid_amount: 10 }), 400, /written as text/);
  await bad(FIELDS({ amount: "0.0000000001" }), 422, /more than 9 decimal/);
  await bad(FIELDS({ asset: "USDC", amount: "1.0000001" }), 422, /more than 6 decimal/);
  await bad(FIELDS({ noid_amount: "500.000001" }), 422, /NOID/);
  await bad(FIELDS({ noid_amount: "0.009999" }), 422, /dust|minimum/i);
  await bad(FIELDS({ amount: "25.000000001" }), 422, /cap/);
  await bad(FIELDS({ amount: "0.0008" }), 422, /rent/i);
  await bad(FIELDS({ asset: "USDC", amount: "2500.000001" }), 422, /cap/);
  await bad(FIELDS({ bob_noid: "o1notanaddress" }), 422, /./);
  await bad(FIELDS({ bob_noid: BOB_ETH }), 422, /./);
  // the Solana address is never the caller's: the program makes the key, so a page cannot name an address (nor the program's, a mint, or an Ethereum one)
  for (const addr of ["not a key", PROGRAM, USDC, BOB_ETH, BOB_SOL]) await bad({ ...FIELDS(), bob_sol: addr }, 400, /takes the coin/);
  assert.equal(fs.existsSync(root) ? fs.readdirSync(root).length : 0, 0, "a refused offer leaves no folder");
  // the caps themselves are accepted
  assert.equal((await store.prepare(FIELDS({ noid_amount: "500", amount: "25" }))).amount, "25");
  assert.equal((await store.prepare(FIELDS({ asset: "USDC", noid_amount: "500", amount: "2500" }))).amount, "2500");
});

test("prepare keeps at most 200 folders and never reuses a posted offer", async () => {
  const { store, root } = make();
  const a = await store.prepare(FIELDS());
  await store.post({ offer: a.offer, note: "", markTaken: false, confirm: confirmOf(store, a.offer, { note: "", markTaken: false }) });
  const b = await store.prepare(FIELDS());
  assert.notEqual(b.offer, a.offer, "a posted offer is not handed out again");
  for (let i = 0; i < 198; i += 1) await store.prepare(FIELDS({ amount: (0.01 + i * 0.001).toFixed(3) }));
  assert.equal(fs.readdirSync(root).length, 200);
  await assert.rejects(async () => store.prepare(FIELDS({ amount: "7" })), /too many prepared offers/);
});

// ------------------------------------------------------------------------------------------------ preview and post
test("the preview shows exactly what is published, with the refund deadlines, and sends nothing; the digest binds code, note and choice", async () => {
  const { store, pub } = make();
  const sol = await store.prepare(FIELDS());
  const pv = store.preview({ offer: sol.offer, note: "  evenings, UTC  ", markTaken: true });
  const lines = Object.fromEntries(pv.lines.map((l) => [l.k, l.v]));
  assert.equal(lines.Network, "Solana mainnet");
  assert.equal(lines["You give"], "0.5 SOL");
  assert.equal(lines["You get"], "10 NOID");
  assert.equal(lines.Program, PROGRAM);
  assert.ok(lines["Your Solana address"].startsWith(BOB_SOL) && /made by the program for this offer/.test(lines["Your Solana address"]));
  assert.equal(lines["Your Parano1d address"], BOB_NOID);
  assert.equal(lines["Refund deadlines"], "Solana: about 1 hour. NOID: about 4 hours 34 minutes.");
  assert.equal(lines.Note, "evenings, UTC");
  assert.match(lines["Stays up"], /24 hours/);
  assert.match(lines["Marked taken"], /by the program/);
  assert.equal(lines.Token, undefined, "a SOL offer has no token line");
  assert.deepEqual(pv.relays, [...op.RELAYS]);
  assert.equal(pv.network, "mainnet");
  assert.equal(pv.chain, "solana");
  const usdc = await store.prepare(FIELDS({ asset: "USDC", amount: "100" }));
  const lu = Object.fromEntries(store.preview({ offer: usdc.offer, note: "", markTaken: false }).lines.map((l) => [l.k, l.v]));
  assert.equal(lu["You give"], "100 USDC");
  assert.equal(lu.Token, `USDC (${USDC})`);
  assert.match(lu["Marked taken"], /not automatically/);
  assert.equal(pub.sent.length, 0);
  const d = (o) => store.preview({ offer: sol.offer, ...o }).digest;
  assert.notEqual(d({ note: "a", markTaken: true }), d({ note: "b", markTaken: true }));
  assert.notEqual(d({ note: "a", markTaken: true }), d({ note: "a", markTaken: false }));
  assert.equal(d({ note: " a ", markTaken: true }), d({ note: "a", markTaken: true }), "the digest is of the cleaned note");
  // the Ethereum preview and digest are untouched by this: another domain
  assert.notEqual(so.digestOf(code(), "", false), op.digestOf(code(), "", false));
  assert.throws(() => store.preview({ offer: sol.offer, note: "no1dinv1:abc" }), /invitation code/);
  assert.throws(() => store.preview({ offer: sol.offer, note: "x".repeat(141) }), /too long/);
});

test("an open offer passes the crawler's rules and the 0.4.0 program's own board parser, for SOL and for USDC, and the code in it is the one the program built", async () => {
  for (const asset of ["SOL", "USDC"]) {
    for (const text of ["", "Evenings, UTC", "5 NOID for 0.1 SOL, fast"]) {
      const { store, pub, root } = make();
      const v = await store.prepare(FIELDS({ asset, amount: asset === "SOL" ? "0.1" : "25" }));
      const out = await store.post({ offer: v.offer, note: text, markTaken: true, confirm: confirmOf(store, v.offer, { note: text, markTaken: true }) });
      assert.equal(out.offer, v.offer);
      assert.equal(out.status, "open");
      assert.equal(out.accepted, 3);
      assert.equal(pub.sent.length, 1);
      const ev = pub.sent[0];
      const r = crawler(ev, NOW);
      assert.equal(r.ok, true, `${asset} ${JSON.stringify(text)}: ${r.reason}`);
      assert.equal(r.invite.asset, asset);
      assert.deepEqual(Object.keys(ev).sort(), ["content", "created_at", "id", "kind", "pubkey", "sig", "tags"]);
      assert.deepEqual(ev.tags.map((t) => t[0]), text ? ["d", "t", "expiration", "status", "invite", "note", "nonce"] : ["d", "t", "expiration", "status", "invite", "nonce"]);
      assert.equal(one(ev, "invite"), JSON.parse(fs.readFileSync(path.join(root, v.offer, "offer.json"), "utf8")).code);
      // the program's own parser of the board (what a 0.4.0 program lists on the Offers screen)
      const parsed = orderbook.parseAnyBoardEvent(ev, { now: NOW });
      assert.equal(parsed.ok, true, parsed.reason);
      const o = parsed.order;
      assert.equal(o.chain, "sol");
      assert.equal(o.network, "mainnet");
      assert.equal(o.asset, asset);
      assert.equal(o.status, "open");
      assert.equal(o.side, "buy-noid", "the poster wants NOID: whoever takes it sells NOID and gets the coin");
      assert.equal(o.invite, one(ev, "invite"));
      assert.equal(o.maker_noid, BOB_NOID);
      assert.equal(o.maker_quote_addr, BOB_SOL);
      assert.equal(o.noid_micro, 10_000_000n);
      assert.equal(o.quote_units, asset === "SOL" ? 100_000_000n : 25_000_000n);
      assert.equal(o.note, text);
      // taking it: the code on the board is read by the same reader a pasted code goes through, and gives the same terms
      const taken = solInv.parseSolInvite(o.invite);
      assert.equal(taken.ok, true);
      assert.equal(taken.fields.bob_sol, BOB_SOL);
      assert.equal(taken.fields.program, PROGRAM);
    }
  }
});

test("the taking side: a code the program built is read by the board parser and the paste parser alike, and a malformed, wrong-chain, wrong-program, wrong-mint, over-cap or off-curve one is refused by both", () => {
  // The two readers a taker's program uses: the Offers screen's board parser (a note off the relays) and the parser of a pasted code (POST /api/invitation/parse calls solOps.parseSolInvitationInput).
  const board = (codeText) => {
    const ev = op.buildEvent({ secret: note.generateSecretKey(), d: "a".repeat(32), status: "open", code: codeText, note: "", now: NOW, expiresAt: NOW + 3600, powBits: 16 });
    return orderbook.parseAnyBoardEvent(ev, { now: NOW });
  };
  const good = envelope(rawInvite());
  assert.equal(board(good).ok, true, "a code with the pinned program, SOL and an on-curve address is read");
  assert.equal(solOps.parseSolInvitationInput(good).ok, true);
  assert.equal(board(code()).ok, true, "and so is one built by the invitation module");
  const OFF_CURVE = "11111111111111111111111111111112";
  const refused = {
    "another program": rawInvite({ program: "11111111111111111111111111111111" }),
    "the wrong USDC mint": rawInvite({ asset: "USDC", mint: USDT, sol_amount_units: "25000000" }),
    "NOID over 500": rawInvite({ noid_micronoid: "500000001" }),
    "SOL over 25": rawInvite({ sol_amount_units: "25000000001" }),
    "USDC over 2,500": rawInvite({ asset: "USDC", mint: USDC, sol_amount_units: "2500000001" }),
    "no NOID": rawInvite({ noid_micronoid: "0" }),
    "below the rent floor": rawInvite({ sol_amount_units: "1" }),
    "an Ethereum chain name": rawInvite({ chain: "ethereum" }),
    "a Bitcoin chain name": rawInvite({ chain: "bitcoin" }),
    "an address off the curve": rawInvite({ bob_sol: OFF_CURVE }),
    "the program as the address": rawInvite({ bob_sol: PROGRAM }),
    "an extra field": { ...rawInvite(), extra: "x" },
  };
  for (const [what, inv] of Object.entries(refused)) {
    assert.equal(board(envelope(inv)).ok, false, `the board parser refuses ${what}`);
    assert.equal(solOps.parseSolInvitationInput(envelope(inv)).ok, false, `the paste parser refuses ${what}`);
  }
  // malformed: a changed byte (the checksum), a cut-off code, a code in another version's clothes, text that is no code
  const flipped = good.slice(0, -2) + (good.endsWith("AA") ? "BB" : "AA");
  const malformed = { "a bad checksum": flipped, "a cut-off code": good.slice(0, 40), "no payload": "no1dinv1:", "plain text": "hello", "an unknown prefix": good.replace("no1dinv1:", "no1dinv9:") };
  for (const [what, c] of Object.entries(malformed)) {
    assert.equal(board(c).ok, false, `the board parser refuses ${what}`);
    assert.equal(solOps.parseSolInvitationInput(c).ok, false, `the paste parser refuses ${what}`);
  }
});

test("no secret leaves: the note carries no key, hashlock, swap file, path or vault word, and the posting key is fresh and different for every offer", async () => {
  const { store, pub, root } = make();
  const a = await store.prepare(FIELDS());
  const b = await store.prepare(FIELDS({ amount: "0.2" }));
  for (const v of [a, b]) await store.post({ offer: v.offer, note: "", markTaken: true, confirm: confirmOf(store, v.offer, { note: "", markTaken: true }) });
  assert.notEqual(pub.sent[0].pubkey, pub.sent[1].pubkey, "a fresh key for each offer");
  const sa = op.readState(path.join(root, a.offer));
  const sb = op.readState(path.join(root, b.offer));
  assert.notEqual(sa.secret, sb.secret);
  assert.equal(note.getPublicKey(sa.secret), pub.sent[0].pubkey);
  for (const ev of pub.sent) {
    const text = JSON.stringify(ev);
    assert.ok(!text.includes(sa.secret) && !text.includes(sb.secret));
    assert.ok(!/seed|hashlock|opening|sealed|passphrase|\.sol\.json|runs\/|vault/i.test(text.replace(/no1d-swap-web-v1/, "")), "no word of a secret or a path");
  }
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(root, a.offer, op.FILE)).mode & 0o077, 0, "the posting key's file is owner only");
  // the state file holds no invitation code (the code stays in offer.json), and the page's view holds neither key nor code
  assert.ok(!fs.readFileSync(path.join(root, a.offer, op.FILE), "utf8").includes("no1dinv1:"));
  const listed = JSON.stringify(store.list());
  assert.ok(!listed.includes(sa.secret) && !listed.includes("no1dinv1:"));
});

test("a post needs the preview's digest, is the person's click, and a failed send is the offer's own state, with a button to send it again", async () => {
  const down = stub({ fail: "the relays could not be reached" });
  const { store, pub, clock } = make({ publish: down });
  const v = await store.prepare(FIELDS());
  const d = confirmOf(store, v.offer, { note: "hi", markTaken: true });
  await assert.rejects(() => store.post({ offer: v.offer, note: "hi", markTaken: true }), (e) => e.status === 409 && /confirm/.test(e.message));
  await assert.rejects(() => store.post({ offer: v.offer, note: "other", markTaken: true, confirm: d }), (e) => e.status === 409);
  await assert.rejects(() => store.post({ offer: v.offer, note: "hi", markTaken: false, confirm: d }), (e) => e.status === 409);
  assert.equal(down.sent.length, 0, "nothing was sent without the digest");
  const view = await store.post({ offer: v.offer, note: "hi", markTaken: true, confirm: d }); // does not throw
  assert.equal(view.accepted, 0);
  assert.equal(view.pending, true);
  assert.match(view.error, /could not be reached/);
  assert.equal(store.list()[0].posted.pending, true);
  assert.equal(down.sent.length, 1);
  // the same key says it again when the relays are back (a newer note, same d)
  const sent = [];
  const up = so.createSolOffers({ rootDir: store.root, publish: async (ev) => (sent.push(ev), { accepted: 2, total: 3 }), now: () => clock.now + 5 });
  const again = await up.setStatus({ offer: v.offer, status: "open" });
  assert.equal(again.accepted, 2);
  assert.equal(again.pending, false);
  assert.equal(sent.length, 1);
  assert.equal(one(sent[0], "d"), view.d);
  assert.equal(one(sent[0], "invite"), solInv.encodeSolInvite(solInv.buildSolInvitation({ network: "mainnet", asset: "SOL", mint: null, program: PROGRAM, contract_version: 2, noid_micronoid: "10000000", sol_amount_units: "500000000", bob_noid: BOB_NOID, bob_sol: BOB_SOL })));
  assert.ok(sent[0].created_at > down.sent[0].created_at, "newer than the one before");
  assert.equal(crawler(sent[0], NOW + 5).ok, true);
});

test("one post per offer: it is not posted again while up or after it was withdrawn or taken; a new offer is a new key", async () => {
  const { store, pub, clock } = make();
  const v = await store.prepare(FIELDS());
  const o = { note: "", markTaken: false };
  await store.post({ offer: v.offer, ...o, confirm: confirmOf(store, v.offer, o) });
  await assert.rejects(() => store.post({ offer: v.offer, ...o, confirm: confirmOf(store, v.offer, o) }), /already up/);
  const w = await store.setStatus({ offer: v.offer, status: "closed", withdraw: true });
  assert.equal(w.status, "closed");
  await assert.rejects(() => store.post({ offer: v.offer, ...o, confirm: confirmOf(store, v.offer, o) }), /not posted again/);
  // the withdrawal is a newer note of the same key and d, then the NIP-09 deletion, as for an Ethereum offer
  assert.equal(pub.sent.length, 3);
  assert.equal(one(pub.sent[1], "status"), "closed");
  assert.equal(one(pub.sent[1], "d"), one(pub.sent[0], "d"));
  assert.equal(pub.sent[1].pubkey, pub.sent[0].pubkey);
  assert.equal(pub.sent[2].kind, 5);
  assert.equal(crawler(pub.sent[1], NOW).status, "closed");
  assert.equal(w.withdraw_requested, true);
  // the same fields again: a different offer (the first was posted), with its own key
  const again = await store.prepare(FIELDS());
  assert.notEqual(again.offer, v.offer);
  await store.post({ offer: again.offer, ...o, confirm: confirmOf(store, again.offer, o) });
  assert.notEqual(pub.sent[3].pubkey, pub.sent[0].pubkey);
  // an expired offer reads as expired and is not re-sent
  clock.now += 25 * 3600;
  assert.equal(store.list().find((x) => x.offer === again.offer).posted.expired, true);
  await assert.rejects(() => store.setStatus({ offer: again.offer, status: "open" }), /expired/);
});

test("status: a status of another offer's d is refused, an unknown status is refused, and 'taken' then 'closed' work", async () => {
  const { store, pub } = make();
  const v = await store.prepare(FIELDS());
  const o = { note: "", markTaken: true };
  const posted = await store.post({ offer: v.offer, ...o, confirm: confirmOf(store, v.offer, o) });
  await assert.rejects(() => store.setStatus({ offer: v.offer, status: "closed", d: "f".repeat(32) }), /no longer the active offer/);
  await assert.rejects(() => store.setStatus({ offer: v.offer, status: "closed", d: 7 }), /no longer the active offer/);
  await assert.rejects(() => store.setStatus({ offer: v.offer, status: "bogus" }), (e) => e.status === 400);
  const t = await store.setStatus({ offer: v.offer, status: "taken", d: posted.d });
  assert.equal(t.status, "taken");
  assert.equal(one(pub.sent[1], "status"), "taken");
  await assert.rejects(() => store.setStatus({ offer: v.offer, status: "taken" }).then(() => store.setStatus({ offer: v.offer, status: "closed" })).then(() => store.setStatus({ offer: v.offer, status: "taken" })), /withdrawn already/);
});

// ------------------------------------------------------------------------------------------------ the offer folder
test("an offer is named by its id only: a bad id, another folder, a link or a damaged file is refused and nothing is posted", async () => {
  const { store, pub, root } = make();
  const v = await store.prepare(FIELDS());
  for (const bad of ["", "../x", "A".repeat(32), "0".repeat(31), "0".repeat(33), `${v.offer}/..`, 7, null, undefined, {}, [v.offer]]) {
    assert.throws(() => store.preview({ offer: bad }), (e) => e.status === 400, String(bad));
  }
  assert.throws(() => store.preview({ offer: "0".repeat(32) }), (e) => e.status === 404, "no such folder");
  // a link in place of the folder
  const target = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-soloffer-link-"));
  const linkId = "a".repeat(32);
  fs.symlinkSync(target, path.join(root, linkId), "dir");
  assert.throws(() => store.preview({ offer: linkId }), (e) => e.status === 404);
  assert.equal(store.list().length, 1, "the link is not listed");
  // a damaged or foreign offer.json
  const dir = path.join(root, v.offer);
  const good = fs.readFileSync(path.join(dir, "offer.json"), "utf8");
  const rec = JSON.parse(good);
  const cases = {
    "not JSON": "{",
    "another id": JSON.stringify({ ...rec, id: "b".repeat(32) }),
    "an Ethereum code": JSON.stringify({ ...rec, code: ethInv.encodeCode(makeSettings({ role: "bob", contract: "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF", alice_noid: null, alice_eth: null, bob_eth: null }), BOB_ETH) }),
    "a USDT code": JSON.stringify({ ...rec, code: code({ asset: "USDT" }) }),
    "no time": JSON.stringify({ v: 1, id: rec.id, code: rec.code }),
    "a too large file": JSON.stringify({ ...rec, pad: "x".repeat(5000) }),
  };
  for (const [label, text] of Object.entries(cases)) {
    fs.writeFileSync(path.join(dir, "offer.json"), text);
    assert.throws(() => store.preview({ offer: v.offer }), (e) => e.status === 409 && /damaged/.test(e.message), label);
    await assert.rejects(() => store.post({ offer: v.offer, note: "", markTaken: false, confirm: "0".repeat(32) }), (e) => e.status === 409, label);
    assert.equal(store.list().length, 0, `${label}: not listed`);
  }
  assert.equal(pub.sent.length, 0);
  // offer.json as a link
  fs.rmSync(path.join(dir, "offer.json"));
  fs.writeFileSync(path.join(target, "x.json"), good);
  fs.symlinkSync(path.join(target, "x.json"), path.join(dir, "offer.json"));
  assert.throws(() => store.preview({ offer: v.offer }), (e) => e.status === 409);
});

test("the root folder is made owner-only through the program's own function, and a file or a link in its place is refused", async () => {
  const made = [];
  const { store, root } = make({ makeDir: (d) => (made.push(d), fs.mkdirSync(d, { recursive: true, mode: 0o700 })) });
  await store.prepare(FIELDS());
  assert.deepEqual(made.slice(0, 2), [root, path.join(root, fs.readdirSync(root)[0])], "the root, then the offer's folder");
  const base = tmpRoot();
  fs.writeFileSync(path.join(base, "sol-offers"), "x");
  const s2 = so.createSolOffers({ rootDir: path.join(base, "sol-offers"), publish: stub() });
  await assert.rejects(async () => s2.prepare(FIELDS()), (e) => e.status === 500 && /not a plain folder/.test(e.message));
  const base3 = tmpRoot();
  fs.symlinkSync(base, path.join(base3, "sol-offers"), "dir");
  const s3 = so.createSolOffers({ rootDir: path.join(base3, "sol-offers"), publish: stub() });
  await assert.rejects(async () => s3.prepare(FIELDS()), (e) => e.status === 500);
  assert.throws(() => so.createSolOffers({ rootDir: "relative/dir", publish: stub() }), /absolute/);
  const s4 = so.createSolOffers({ rootDir: path.join(tmpRoot(), "sol-offers"), publish: stub(), makeDir: () => { throw new Error("no"); } });
  await assert.rejects(async () => s4.prepare(FIELDS()), (e) => e.status === 500 && /Nothing was posted/.test(e.message));
});

// ------------------------------------------------------------------------------------------------ the automatic "taken"
function bobSwap(over = {}) {
  return { role: "bob", phase: "noid_funded", network: "mainnet", programId: PROGRAM, asset: "sol", mint: "So11111111111111111111111111111111111111112", solAmountUnits: "500000000", amountMicronoid: "10000000", bobNoid: BOB_NOID, bobSender: BOB_SOL, ...over };
}
async function posted(store, fields, markTaken = true) {
  const v = await store.prepare(FIELDS(fields));
  await store.post({ offer: v.offer, note: "", markTaken, confirm: confirmOf(store, v.offer, { note: "", markTaken }) });
  return v;
}
const settle = () => new Promise((r) => setTimeout(r, 30));
/** Waits until the stub has been given `n` notes (the automatic send mines its work first, so it is not instant). */
async function sentCount(pub, n, ms = 4000) {
  const end = Date.now() + ms;
  while (pub.sent.length < n && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  return pub.sent.length;
}

test("taken, by itself: only for an exact match with a Bob swap whose phase says the other person's NOID is funded", async () => {
  for (const phase of ["noid_funded", "sol_locked", "sol_claimed", "settled"]) {
    const { store, pub } = make();
    await posted(store, {});
    assert.equal(store.autoPass([bobSwap({ phase })]), 1, phase);
    assert.equal(await sentCount(pub, 2), 2, phase);
    assert.equal(one(pub.sent[1], "status"), "taken");
    assert.equal(crawler(pub.sent[1], NOW).status, "taken");
    assert.equal(store.list()[0].posted.status, "taken");
  }
  for (const phase of ["created", "aborted", "refunded", "lost"]) {
    const { store, pub } = make();
    await posted(store, {});
    assert.equal(store.autoPass([bobSwap({ phase })]), 0, phase);
    await settle();
    assert.equal(pub.sent.length, 1, `${phase}: nothing sent`);
  }
});

test("taken, by itself: every field must match, and the choice must be ticked, the offer open and not expired", async () => {
  const mismatches = {
    "Alice's swap": { role: "alice" },
    "another network": { network: "devnet" },
    "another program": { programId: OTHER_SOL },
    "another coin": { asset: "usdc", mint: USDC },
    "another SOL amount": { solAmountUnits: "500000001" },
    "another NOID amount": { amountMicronoid: "10000001" },
    "another NOID address": { bobNoid: BOB_NOID.slice(0, -1) + (BOB_NOID.endsWith("q") ? "p" : "q") },
    "another Solana address": { bobSender: OTHER_SOL },
  };
  for (const [label, over] of Object.entries(mismatches)) {
    const { store, pub } = make();
    await posted(store, {});
    assert.equal(store.autoPass([bobSwap(over)]), 0, label);
    await settle();
    assert.equal(pub.sent.length, 1, label);
  }
  // not ticked
  const a = make();
  await posted(a.store, {}, false);
  assert.equal(a.store.autoPass([bobSwap()]), 0);
  // expired
  const b = make();
  await posted(b.store, {});
  b.clock.now += 25 * 3600;
  assert.equal(b.store.autoPass([bobSwap()]), 0);
  // withdrawn
  const c = make();
  const v = await posted(c.store, {});
  await c.store.setStatus({ offer: v.offer, status: "closed" });
  assert.equal(c.store.autoPass([bobSwap()]), 0);
  // an offer that was never posted
  const d = make();
  await d.store.prepare(FIELDS());
  assert.equal(d.store.autoPass([bobSwap()]), 0);
  // nothing posted at all, and a list that is not a list
  assert.equal(make().store.autoPass([bobSwap()]), 0);
  assert.equal(a.store.autoPass(null), 0);
  assert.equal(so.createSolOffers({ rootDir: path.join(tmpRoot(), "x"), publish: stub() }).autoPass([bobSwap()]), 0, "no folder yet");
});

test("taken, by itself: two open offers with the same terms are never guessed between, and an aborted swap never closes an offer", async () => {
  const { store, pub } = make();
  await posted(store, {});
  await posted(store, {});
  assert.equal(store.list().length, 2);
  assert.equal(store.autoPass([bobSwap()]), 0, "two offers match one swap: nothing is marked");
  await settle();
  assert.equal(pub.sent.length, 2, "no 'taken' was sent");
  const solo = make();
  await posted(solo.store, {});
  assert.equal(solo.store.autoPass([bobSwap({ phase: "aborted" })]), 0);
  await settle();
  assert.equal(solo.pub.sent.length, 1, "the offer stays up: it is not bound to one attempt");
});

test("taken, by itself: the swaps come from the program's own list when none are given, and a failure of the list is a quiet nothing", async () => {
  let calls = 0;
  const { store, pub } = make({ listSwaps: () => (calls += 1, [bobSwap()]) });
  assert.equal(store.autoPass(), 0);
  assert.equal(calls, 0, "no open offer: the swap files are not even read");
  await posted(store, {});
  assert.equal(store.autoPass(), 1);
  assert.equal(calls, 1);
  assert.equal(await sentCount(pub, 2), 2);
  const bad = make({ listSwaps: () => { throw new Error("the folder is gone"); } });
  await posted(bad.store, {});
  assert.equal(bad.store.autoPass(), 0);
});

test("taken, by itself: a 'taken' that no relay took is tried again at most every five minutes, and the button always can", async () => {
  const sent = [];
  const flag = { down: false };
  const publish = async (ev) => {
    sent.push(ev);
    if (flag.down && one(ev, "status") === "taken") throw new Error("the relays could not be reached");
    return { accepted: 3, total: 3 };
  };
  const { store, clock } = make({ publish });
  const v = await posted(store, {});
  flag.down = true;
  assert.equal(store.autoPass([bobSwap()]), 1);
  assert.equal(await sentCount({ sent }, 2), 2);
  await settle();
  let view = store.list()[0].posted;
  assert.equal(view.status, "taken");
  assert.equal(view.published_status, "open", "the board still shows the open note");
  assert.equal(view.pending, true);
  assert.equal(store.autoPass([bobSwap()]), 0, "not again within five minutes");
  clock.now += 301;
  assert.equal(store.autoPass([bobSwap()]), 1, "again after five minutes");
  assert.equal(await sentCount({ sent }, 3), 3);
  await settle();
  flag.down = false;
  const done = await store.setStatus({ offer: v.offer, status: "taken" }); // the person's button
  assert.equal(done.pending, false);
  assert.equal(done.published_status, "taken");
  clock.now += 301;
  assert.equal(store.autoPass([bobSwap()]), 0, "taken and on the board: nothing more to send");
});

test("the poster of the Ethereum offers is unchanged: its default terms and preview are the Ethereum ones, and a Solana code is not an Ethereum offer", async () => {
  assert.throws(() => op.termsOf(code()), /./, "the Ethereum reader refuses a Solana code");
  assert.throws(() => op.previewOf({ code: code(), note: "", markTaken: false }), /./);
  const eth = ethInv.encodeCode(makeSettings({ role: "bob", contract: "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF", alice_noid: null, alice_eth: null, bob_eth: null }), BOB_ETH);
  assert.throws(() => so.solTermsOf(eth), (e) => e.status === 409);
  assert.throws(() => so.solPreviewOf({ code: eth, note: "", markTaken: false }), (e) => e.status === 409);
  assert.equal(typeof op.createPoster({ publish: stub() }).post, "function");
});

// ------------------------------------------------------------------------------------------------ the seller's own Solana key (owner's decision, 0.4.1)
const treeOf = (dir) => fs.readdirSync(dir).sort().map((n) => [n, fs.readFileSync(path.join(dir, n), "utf8")]);

test("prepare makes the offer's own key first: sealed in the offer's folder, for the name the swap will have, and the address in the code is that key's", async () => {
  const { store, root, makeKey } = make();
  const v = await store.prepare(FIELDS());
  assert.equal(makeKey.keys.length, 1, "one key for one offer");
  const k = makeKey.keys[0];
  assert.equal(k.id, v.offer);
  assert.equal(k.dir, path.join(root, v.offer));
  assert.equal(k.swapId, `offer-${v.offer.slice(0, 12)}`, "the passphrase of this name seals the key; the swap made from the offer is given this name");
  assert.equal(v.swap_name, k.swapId);
  assert.equal(v.key_ready, true);
  assert.equal(v.folder, path.join(root, v.offer));
  assert.deepEqual(fs.readdirSync(path.join(root, v.offer)).sort(), ["offer.json", "sol-key.json"]);
  assert.equal(v.bob_sol, BOB_SOL, "the address is the key's");
  assert.equal(solInv.decodeSolInvite(JSON.parse(fs.readFileSync(path.join(root, v.offer, "offer.json"), "utf8")).code).invite.bob_sol, BOB_SOL);
  assert.ok(!JSON.stringify(v).includes("SEALED_KEY_BYTES") && !JSON.stringify(store.list()).includes("SEALED_KEY_BYTES"), "the page never gets the key's bytes");
  assert.ok(!Object.keys(v).some((x) => /seed|secret|sealed/i.test(x)));
});

test("the same terms before a post give the same offer and no second key; other terms make another key; a refused offer makes none", async () => {
  const { store, makeKey } = make();
  const a = await store.prepare(FIELDS());
  const b = await store.prepare(FIELDS());
  assert.equal(b.offer, a.offer);
  assert.equal(makeKey.keys.length, 1);
  await store.prepare(FIELDS({ amount: "0.6" }));
  assert.equal(makeKey.keys.length, 2);
  for (const bad of [FIELDS({ asset: "USDT" }), FIELDS({ amount: "25.000000001" }), FIELDS({ noid_amount: "500.000001" }), FIELDS({ bob_noid: "o1x" }), { ...FIELDS(), bob_sol: BOB_SOL }]) {
    await assert.rejects(() => store.prepare(bad), (e) => e instanceof op.OfferPostError);
  }
  assert.equal(makeKey.keys.length, 2, "a refusal comes before any key");
});

test("a key that cannot be made: the refusal is passed on and the empty folder goes; a folder that holds anything is never removed", async () => {
  const locked = Object.assign(new Error("The vault is locked. Unlock the vault before creating Solana swaps."), { status: 409 });
  const t1 = make({ makeKey: fakeKeys({ fail: locked }) });
  await assert.rejects(() => t1.store.prepare(FIELDS()), (e) => e instanceof op.OfferPostError && e.status === 409 && /vault is locked/.test(e.message));
  assert.deepEqual(fs.readdirSync(t1.root), [], "nothing was made, so the empty folder is gone");
  assert.equal(t1.pub.sent.length, 0);

  const t2 = make({ makeKey: fakeKeys({ partial: true, failAfterKey: new Error("spawn failed at /secret/path") }) });
  await assert.rejects(() => t2.store.prepare(FIELDS()), (e) => e.status === 500 && !/secret|path/.test(e.message));
  const left = fs.readdirSync(t2.root);
  assert.equal(left.length, 1, "a folder that may hold a key stays");
  assert.deepEqual(fs.readdirSync(path.join(t2.root, left[0])), ["sol-key.json"]);
  assert.deepEqual(t2.store.list(), [], "with no offer.json it is not an offer");

  // the key was made but the address is not one a board offer can carry: the folder and the key stay
  const t3 = make({ makeKey: fakeKeys({ pubkey: PROGRAM }) });
  await assert.rejects(() => t3.store.prepare(FIELDS()), (e) => e instanceof op.OfferPostError);
  const d3 = fs.readdirSync(t3.root);
  assert.equal(d3.length, 1);
  assert.deepEqual(fs.readdirSync(path.join(t3.root, d3[0])), ["sol-key.json"]);
  // and no way to make an offer here
  const t4 = so.createSolOffers({ rootDir: path.join(tmpRoot(), "sol-offers"), publish: stub() });
  await assert.rejects(() => t4.prepare(FIELDS()), (e) => e.status === 409);
});

test("keyFor names the swap, the key file and the offer's terms; a missing or linked key file, a bad id and a damaged offer are refused", async () => {
  const { store, root } = make();
  const v = await store.prepare(FIELDS({ asset: "USDC", noid_amount: "25.5", amount: "100.25" }));
  const k = store.keyFor(v.offer);
  assert.deepEqual(k, {
    offer: v.offer,
    swapId: `offer-${v.offer.slice(0, 12)}`,
    keyFile: path.join(root, v.offer, "sol-key.json"),
    pubkey: BOB_SOL,
    asset: "USDC",
    mint: USDC,
    program: PROGRAM,
    noidMicronoid: "25500000",
    solAmountUnits: "100250000",
    bobNoid: BOB_NOID,
  });
  assert.throws(() => store.keyFor("nope"), (e) => e.status === 400);
  assert.throws(() => store.keyFor("0".repeat(32)), (e) => e.status === 404);
  const keyPath = path.join(root, v.offer, "sol-key.json");
  const kept = fs.readFileSync(keyPath);
  if (process.platform !== "win32") {
    fs.renameSync(keyPath, keyPath + ".moved");
    fs.symlinkSync(keyPath + ".moved", keyPath);
    assert.throws(() => store.keyFor(v.offer), (e) => e.status === 409 && /key file is missing/.test(e.message));
    assert.equal(store.view(v.offer).key_ready, false);
    fs.unlinkSync(keyPath);
    fs.renameSync(keyPath + ".moved", keyPath);
  }
  assert.deepEqual(fs.readFileSync(keyPath), kept);
  fs.unlinkSync(keyPath);
  assert.throws(() => store.keyFor(v.offer), (e) => e.status === 409);
  assert.equal(store.view(v.offer).key_ready, false);
  fs.writeFileSync(keyPath, kept);
  fs.writeFileSync(path.join(root, v.offer, "offer.json"), "{}");
  assert.throws(() => store.keyFor(v.offer), (e) => e.status === 409 && /damaged/.test(e.message));
});

test("the offer's folder and its key are never deleted: post, taken, withdraw, send again and a new prepare leave them byte for byte; the offer code has one removal, of an empty folder", async () => {
  const { store, root, pub } = make();
  const v = await store.prepare(FIELDS());
  const dir = path.join(root, v.offer);
  const keyBytes = fs.readFileSync(path.join(dir, "sol-key.json"));
  const offerBytes = fs.readFileSync(path.join(dir, "offer.json"));
  const same = () => {
    assert.deepEqual(fs.readFileSync(path.join(dir, "sol-key.json")), keyBytes);
    assert.deepEqual(fs.readFileSync(path.join(dir, "offer.json")), offerBytes);
  };
  await store.post({ offer: v.offer, note: "", markTaken: true, confirm: confirmOf(store, v.offer, { note: "", markTaken: true }) });
  same();
  await store.setStatus({ offer: v.offer, status: "taken" });
  same();
  await store.setStatus({ offer: v.offer, status: "closed", withdraw: true });
  same();
  assert.equal(pub.sent.at(-1).kind, 5, "the withdrawal's deletion request goes to the relays, not to any file");
  await store.prepare(FIELDS({ amount: "0.7" }));
  same();
  assert.ok(fs.existsSync(dir));
  // the source: no removal, move or truncation anywhere but one rmdir (an empty folder, after a key that could not be made) and atomic temp-file write for offer.json
  const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const verbs = (t) => (strip(t).match(/\b(?:unlink|rm|rmdir|rename|truncate|copyFile|cp|writev|ftruncate)(?:Sync)?\s*\(/g) || []).map((x) => x.replace(/\s/g, ""));
  const solofferSrc = strip(fs.readFileSync(path.join(__dirname, "..", "lib", "soloffer.js"), "utf8"));
  assert.deepEqual(verbs(solofferSrc), ["rmdirSync(", "renameSync(", "unlinkSync("]);
  assert.match(solofferSrc, /renameSync\(tmp, dst\)/);
  assert.match(solofferSrc, /unlinkSync\(tmp\)/);
  const ops = fs.readFileSync(path.join(__dirname, "..", "lib", "sol-ops.js"), "utf8");
  const mk = ops.slice(ops.indexOf("async function makeOfferKey"), ops.indexOf("async function keygenAndCreateSwap"));
  assert.ok(mk.length > 200 && verbs(mk).length === 0, "makeOfferKey removes nothing");
  // the only file of the poster that is replaced is its own state file (offer-post.json), by a rename of its own temporary file
  const post = strip(fs.readFileSync(path.join(__dirname, "..", "lib", "offerpost.js"), "utf8"));
  assert.deepEqual(verbs(post), ["renameSync(", "unlinkSync("]);
  assert.match(post, /renameSync\(tmp, fileOf\(dir\)\)/);
  assert.match(post, /unlinkSync\(tmp\)/);
});

test("concurrent prepare calls with identical terms are serialized and create only one key/folder", async () => {
  let calls = 0;
  const makeKey = async ({ dir }) => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 25));
    fs.writeFileSync(path.join(dir, so.KEY_FILE), '{"v":1,"sealed":"x"}\n', { flag: "wx", mode: 0o600 });
    return { pubkey: BOB_SOL, keyFile: path.join(dir, so.KEY_FILE) };
  };
  const { store } = make({ makeKey });
  const [a, b] = await Promise.all([store.prepare(FIELDS()), store.prepare(FIELDS())]);
  assert.equal(calls, 1, "makeKey must only run once for concurrent identical prepares");
  assert.equal(a.offer, b.offer);
});

test("Track 3C: Solana offer opt-in handoverPub keeps kind 32871 unchanged, publishes companion kind 32872, closes it on withdraw(), and never stores hsec", async () => {
  const { store: storeBase, pub: pubBase } = make();
  const { store: storeHand, root: rootHand, pub: pubHand, clock } = make();
  const vBase = await storeBase.prepare(FIELDS());
  const vHand = await storeHand.prepare(FIELDS());
  const hpub = note.getPublicKey(note.generateSecretKey());

  await storeBase.post({
    offer: vBase.offer,
    note: "sol fast",
    markTaken: true,
    confirm: confirmOf(storeBase, vBase.offer, { note: "sol fast", markTaken: true }),
  });
  const posted = await storeHand.post({
    offer: vHand.offer,
    note: "sol fast",
    markTaken: true,
    confirm: confirmOf(storeHand, vHand.offer, { note: "sol fast", markTaken: true }),
    handoverPub: hpub,
  });

  assert.equal(pubBase.sent.length, 1);
  assert.equal(pubHand.sent.length, 2, "must publish kind 32871 + companion kind 32872");
  const baseEv = pubBase.sent[0];
  const mainEv = pubHand.sent[0];
  const capEv = pubHand.sent[1];

  const stripVar = (tags) => tags.map((t) => (t[0] === "d" ? ["d", "<D>"] : t[0] === "nonce" ? ["nonce", "<N>", t[2]] : t));
  assert.deepEqual(stripVar(mainEv.tags), stripVar(baseEv.tags), "Solana kind 32871 tags must be byte-for-byte identical");
  assert.equal(mainEv.tags.some((t) => t[0] === "hpub" || t[0] === "handover"), false);

  const tag1 = (ev, name) => {
    const m = ev.tags.filter((t) => t[0] === name);
    return m.length === 1 ? m[0][1] : null;
  };
  assert.equal(capEv.kind, 32872);
  assert.equal(note.verifyEvent(capEv), true);
  assert.equal(capEv.pubkey, mainEv.pubkey);
  assert.equal(tag1(capEv, "t"), "no1d-swap-handover-v1");
  assert.equal(tag1(capEv, "d"), tag1(mainEv, "d"));
  assert.equal(tag1(capEv, "e"), mainEv.id);
  assert.equal(tag1(capEv, "hpub"), hpub);
  assert.equal(tag1(capEv, "status"), "open");
  assert.equal(posted.handover_enabled, true);
  assert.equal(posted.handover_pub, hpub);
  assert.equal(posted.offer_id, mainEv.id);

  const rawSidecar = fs.readFileSync(path.join(rootHand, vHand.offer, op.FILE), "utf8");
  assert.doesNotMatch(rawSidecar, /\bhsec\b|\btakeKey\b|\btake_key\b|\bhandover_sec\b/i);

  // withdraw() closes companion kind 32872 alongside kind 32871 + kind 5 deletion
  clock.now += 10;
  const wRes = await storeHand.withdraw({ offer: vHand.offer });
  assert.equal(wRes.status, "closed");
  const closedCap = pubHand.sent.find((e) => e.kind === 32872 && tag1(e, "status") === "closed");
  assert.ok(closedCap, "withdraw() must close companion kind 32872");
  assert.equal(note.verifyEvent(closedCap), true);
  assert.equal(tag1(closedCap, "d"), tag1(mainEv, "d"));
  assert.equal(tag1(closedCap, "hpub"), hpub);
  assert.ok(pubHand.sent.some((e) => e.kind === 5), "withdraw() must emit NIP-09 kind 5 deletion");

  // Secret key rejection on soloffer.post()
  const vBad = await storeHand.prepare(FIELDS({ amount: "0.9" }));
  await assert.rejects(
    () =>
      storeHand.post({
        offer: vBad.offer,
        note: "",
        markTaken: false,
        confirm: confirmOf(storeHand, vBad.offer, { note: "", markTaken: false }),
        handoverPub: hpub,
        hsec: "11".repeat(32),
      }),
    (e) => e.status === 400,
  );
});
