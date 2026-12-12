"use strict";
// Shared pieces of the v2 taker's program-level tests: a mainnet engine offer, Bob's swap key, a sealer, and the engine's side on the real HandoverV2
// maker machine over its own pool of the in-process fake relays.

const crypto = require("node:crypto");
const N = require("../lib/board/note");
const ob = require("../lib/orderbook");
const HV2 = require("../lib/board/handover-v2");
const TT = require("../lib/taker-terms");
const sealed = require("../../../desktop/lib/sealed");
const { RelayPool } = require("../lib/board/relay");
const { keccak256 } = require("../lib/keccak");
const { toChecksum } = require("../lib/walletrun");
const { secp256k1 } = require("../vendor");
const { noidAddress, ALICE_NOID, BOB_NOID } = require("./steps-fixtures/settings");

const NOW = 1_800_000_000;
const TIP = 280_000;
const URLS = ["wss://relay-one.example.com", "wss://relay-two.example.org"];
const MAKER_ETH = toChecksum("0x" + "11".repeat(20));
const ALICE_SWAP_ETH = toChecksum("0x" + "33".repeat(20));
const ALICE_SWAP_NOID = noidAddress(0xd4);
const BOB_PAYOUT = toChecksum("0x" + "2a".repeat(20));
const sha256 = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");

function ethKey(label) {
  const priv = crypto.createHash("sha256").update(`taker-v2-test:${label}`).digest();
  const pub = secp256k1.getPublicKey(priv, false).slice(1);
  return { priv, address: toChecksum("0x" + keccak256(pub).subarray(12).toString("hex")) };
}
function signEip191(text, priv) {
  const msg = Buffer.from(text, "utf8");
  const digest = keccak256(Buffer.concat([Buffer.from(`\x19Ethereum Signed Message:\n${msg.length}`, "ascii"), msg]));
  const sig = secp256k1.sign(digest, priv, { lowS: true });
  return "0x" + sig.r.toString(16).padStart(64, "0") + sig.s.toString(16).padStart(64, "0") + (27 + sig.recovery).toString(16);
}
const BOB_KEY = ethKey("bob-swap");

const makerSk = N.generateSecretKey();
const makerPub = N.getPublicKey(makerSk);

/** A signed mainnet sell-NOID engine offer (ETH, v1 contract, 18-bit proof of work). */
function offer(d = "a1".repeat(16), o = {}) {
  return ob.buildOrderEvent({ secret: o.secret || makerSk, d, side: "sell-noid", chain: "eth", network: "mainnet", asset: "ETH", contract_version: 1, noid_micro: "10000000", quote_units: "5000000000000000", maker_noid: ALICE_NOID, maker_quote_addr: MAKER_ETH, now: o.now || NOW, expirySeconds: 3600, powBits: 18 });
}

function makeSealer(key = crypto.randomBytes(32)) {
  return {
    seal: (plain, fileName) => Buffer.from(sealed.sealToText({ key, label: "board", runId: "0".repeat(32), fileName, plain }), "utf8"),
    open: (blob, fileName) => sealed.open({ key, label: "board", runId: "0".repeat(32), fileName, envelope: blob }),
  };
}

/** The engine's side over its own pool on `net`. `clock.t` is unix seconds. */
async function testMaker(net, clock, terms) {
  const p = new RelayPool({ urls: URLS, WebSocket: net.WebSocket, fetchInfo: null });
  p.on("error", () => {});
  p.start();
  await p.ready(2);
  const M = { pool: p, received: [], sent: [], takeWraps: new Set(), seen: new Set() };
  M.hv = new HV2.HandoverV2({ maker: true, order: TT.handoverOrderOf(terms), ourKey: makerPub, own: { noidPayout: ALICE_NOID, counterPayout: MAKER_ETH }, allowProduction: true });
  M.hv.start(clock.t);
  M.apply = async (out) => {
    for (const s of out.send) {
      const { wrap } = HV2.wrapMessageV2(s.content, makerSk, s.to, { now: clock.t });
      M.sent.push(s.type);
      await p.publish(wrap);
    }
    for (const a of out.actions) {
      if (a.action === "wallet_setup" && a.args.role === "alice") {
        setImmediate(() => M.apply(M.hv.helperResult("wallet_setup_alice", { alice_noid: ALICE_SWAP_NOID, alice_counter_addr: ALICE_SWAP_ETH }, clock.t)));
      }
      if (a.action === "prepare_alice") {
        const g = a.args;
        const bundle = {
          hashlock: sha256("hashlock:" + g.swap_id),
          params: { h_create: TIP + 10, alice_noid: g.alice_noid, bob_noid: g.bob_noid, amount_micronoid: g.fill_noid_micro, eth: { chain_id: 1, alice_receiver: g.alice_counter_addr, bob_sender: g.bob_counter_addr, contract: M.hv.spec.pinnedContract, amount_wei: g.locked_quote_units } },
        };
        const text = JSON.stringify(bundle);
        M.bundleText = text;
        setImmediate(() => M.apply(M.hv.helperResult("prepare_alice", { bundle_text: text, digest: sha256(text) }, clock.t)));
      }
    }
  };
  p.on("event", (ev) => {
    if (!ev || ev.kind !== N.KINDS.WRAP || M.seen.has(ev.id)) return;
    M.seen.add(ev.id);
    const u = HV2.unwrapMessageV2(ev, makerSk);
    if (!u.ok) return;
    M.received.push(u.msg.type);
    if (u.msg.type === "take") M.takeWraps.add(ev.id);
    M.apply(M.hv.receive({ from: u.author, content: u.content, at: clock.t }));
  });
  p.subscribe([{ kinds: [N.KINDS.WRAP], "#p": [makerPub], since: 0 }]);
  return M;
}

module.exports = { NOW, TIP, URLS, MAKER_ETH, BOB_PAYOUT, ALICE_NOID, BOB_NOID, BOB_KEY, makerSk, makerPub, sha256, ethKey, signEip191, offer, makeSealer, testMaker };
