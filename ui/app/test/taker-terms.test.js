"use strict";
// v0.8.0 in-app v2 taker, step 2: the taker's terms are ONE binding from a signed engine offer to the review, the take, the hand-over and the program's own Bob swap.
// Every check runs against the real modules it binds to: orderbook.parseOrderEvent (real signed, mined events), the program's new-swap form (SwapSet.validateForm) and
// run.json schema (runsettings.newSettings), and a real taker HandoverV2.

const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");

const N = require("../lib/board/note");
const ob = require("../lib/orderbook");
const HV2 = require("../lib/board/handover-v2");
const ME = require("../lib/maker-executor");
const NR = require("../lib/noidremote");
const PS = require("../lib/programsettings");
const rs = require("../lib/runsettings");
const inv = require("../lib/invitation");
const { SwapSet } = require("../lib/swapset");
const { PROGRAM_PROFILES } = require("../lib/swapform");
const { toChecksum } = require("../lib/walletrun");
const { ALICE_NOID, BOB_NOID, NOID_PAYOUT, makeSettings } = require("./steps-fixtures/settings");
const TT = require("../lib/taker-terms");

const NOW = 1_800_000_000;
const MAKER_ETH = toChecksum("0x" + "11".repeat(20));
const BOB_PAYOUT = toChecksum("0x" + "2a".repeat(20));
const formSet = Object.create(SwapSet.prototype);
const R1 = "https://noid-one.example.com/v1";
const R2 = "https://noid-two.example.org/v1";
const localPs = () => PS.defaults();
const remotePs = () => ({ ...PS.defaults(), noid_mode: "remote", noid_remote_rpc: R1, noid_remote_rpc2: R2, noid_remote_ack: true });
const input = (over = {}) => ({ bob_noid: BOB_NOID, eth_payout: BOB_PAYOUT, ...over });
const net = (chain, network) => ob.CHAIN_SPECS[chain].networks[network];

const makerSk = N.generateSecretKey();
const makerPub = N.getPublicKey(makerSk);
const evCache = new Map();
/** A real engine-shaped order event (signed, mined at the board's 18 bits), the engine's own contract version unless given. */
function offer(o = {}) {
  const chain = o.chain || "eth";
  const network = o.network || "mainnet";
  const asset = o.asset || "ETH";
  const spec = net(chain, network);
  const params = {
    secret: o.secret || makerSk,
    side: o.side || "sell-noid",
    chain,
    network,
    asset,
    contract_version: o.contract_version === undefined ? ME.engineContractVersion(spec) : o.contract_version,
    noid_micro: o.noid_micro || "10000000",
    quote_units: o.quote_units || (asset === "ETH" ? "5000000000000000" : "5000000"),
    ...(o.min_noid_micro ? { min_noid_micro: o.min_noid_micro } : {}),
    maker_noid: o.maker_noid || ALICE_NOID,
    maker_quote_addr: o.maker_quote_addr || MAKER_ETH,
    ...(o.invite ? { invite: o.invite } : {}),
    now: o.now || NOW,
    expirySeconds: o.expirySeconds || 3600,
    powBits: o.powBits === undefined ? 18 : o.powBits,
  };
  const key = JSON.stringify({ ...params, secret: Buffer.from(params.secret).toString("hex") });
  if (!evCache.has(key)) evCache.set(key, ob.buildOrderEvent(params));
  return evCache.get(key);
}

/** Every (chain, network, asset) a taker might see on the three EVM taker chains, and whether its contract is pinned. */
function markets() {
  const out = [];
  for (const chain of TT.TAKER_CHAINS) {
    for (const network of Object.keys(ob.CHAIN_SPECS[chain].networks)) {
      for (const asset of Object.keys(net(chain, network).assets)) {
        const gate = HV2.validateProductionGate({ chain, network, asset }, { allowProduction: true });
        out.push({ chain, network, asset, pinned: gate.ok, gateCode: gate.ok ? null : gate.code });
      }
    }
  }
  return out;
}

test("TT1: every pinned market on Ethereum, Base and Arbitrum binds into a form the real new-swap form accepts, a run.json the schema accepts and that matches the terms, and a taker hand-over with the same fill and price", () => {
  const all = markets();
  const pinned = all.filter((m) => m.pinned);
  assert.ok(pinned.length >= 7, `the mainnets and Ethereum Sepolia are pinned (${pinned.length})`);
  for (const m of ["eth/mainnet/ETH", "eth/mainnet/USDC", "eth/mainnet/USDT", "base/mainnet/ETH", "base/mainnet/USDC", "arbitrum/mainnet/ETH", "arbitrum/mainnet/USDC", "eth/sepolia/ETH"]) {
    assert.ok(pinned.some((x) => `${x.chain}/${x.network}/${x.asset}` === m), `${m} is pinned and covered`);
  }
  for (const m of pinned) {
    const label = `${m.chain}/${m.network}/${m.asset}`;
    const spec = net(m.chain, m.network);
    for (const mode of ["local", "remote"]) {
      const singleNodeOk = !spec.isMainnet && mode === "local";
      const r = TT.bindTakerTerms(offer(m), input({ noid_payout: NOID_PAYOUT }), { now: NOW + 5, noidMode: mode, singleNodeOk });
      assert.equal(r.ok, true, `${label} ${mode}: ${r.why}`);
      const t = r.terms;
      assert.equal(t.chain_id, PROGRAM_PROFILES[t.profile].chain, label);
      assert.equal(t.chain_id, HV2.EVM_CHAIN_IDS[m.chain][m.network], label);
      assert.equal(t.order.contract_version, spec.isMainnet ? 1 : spec.defaultContractVersion, `${label}: the engine's own version`);
      assert.equal(t.accept_valid_s, HV2.acceptValidSForOrder({ chain: m.chain, network: m.network }), label);
      // the program's own new-swap form and run.json schema
      const v = formSet.validateForm(TT.formOf(t), mode === "remote" ? remotePs() : localPs());
      assert.equal(v.ok, true, `${label} ${mode}: ${JSON.stringify(v.errors)}`);
      const settings = rs.newSettings(v.runFields);
      const match = TT.runMatchesTerms(t, settings);
      assert.deepEqual(match, { ok: true, mismatches: [] }, `${label} ${mode}`);
      // a real taker hand-over built from the same terms
      const h = new HV2.HandoverV2({
        maker: false,
        order: TT.handoverOrderOf(t),
        ourKey: N.getPublicKey(N.generateSecretKey()),
        fillNoidMicro: t.fill_noid_micro,
        own: { bobNoid: t.bob_noid },
        hcLeadMax: 80,
        allowProduction: true,
      });
      assert.equal(h.role, "bob");
      assert.equal(h.s.fillNoidMicro, t.fill_noid_micro, label);
      assert.equal(h.s.lockedQuoteUnits, t.quote_units, label);
      assert.equal(h.s.peerKey, makerPub, label);
    }
  }
  // the unpinned ones (Base and Arbitrum Sepolia) refuse with the gate's own code, before anything else
  for (const m of all.filter((x) => !x.pinned)) {
    const r = TT.bindTakerTerms(offer(m), input(), { now: NOW + 5 });
    assert.equal(r.ok, false, `${m.chain}/${m.network}/${m.asset}`);
    assert.ok(["UNPINNED_CONTRACT", "UNPINNED_TOKEN", "NOT_AN_OFFER"].includes(r.code), `${m.chain}/${m.network}/${m.asset}: ${r.code}`);
  }
});

test("TT2: a partial fill uses the hand-over's exact rounding (sell-noid rounds the price up), survives the form's decimal text exactly, and stays inside the order's range", () => {
  const ev = offer({ noid_micro: "3000000", quote_units: "10000000000000001", min_noid_micro: "1000000" });
  const r = TT.bindTakerTerms(ev, input({ fill_noid_micro: "1000000" }), { now: NOW + 5 });
  assert.equal(r.ok, true, r.why);
  assert.equal(r.terms.quote_units, "3333333333333334", "ceil((1e16+1)/3)");
  assert.equal(r.terms.whole_offer, false);
  assert.deepEqual({ ...r.range }, { min: "1000000", max: "3000000" });
  const v = formSet.validateForm(TT.formOf(r.terms), localPs());
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  assert.equal(v.runFields.amount_wei, "3333333333333334");
  assert.equal(v.runFields.amount_micronoid, "1000000");
  assert.equal(TT.bindTakerTerms(ev, input({ fill_noid_micro: "999999" }), { now: NOW + 5 }).code, "BELOW_MIN_FILL");
  assert.equal(TT.bindTakerTerms(ev, input({ fill_noid_micro: "3000001" }), { now: NOW + 5 }).code, "OVER_YOUR_LIMIT");
  assert.equal(TT.bindTakerTerms(ev, input({ fill_noid_micro: 1000000 }), { now: NOW + 5 }).code, "BAD_INPUT", "a number, not text");
  assert.equal(TT.bindTakerTerms(ev, input({ fill_noid_micro: "01000000" }), { now: NOW + 5 }).code, "BAD_INPUT");
  // the whole offer when no fill is given
  const whole = TT.bindTakerTerms(ev, input(), { now: NOW + 5 });
  assert.equal(whole.terms.fill_noid_micro, "3000000");
  assert.equal(whole.terms.quote_units, "10000000000000001");
  assert.equal(whole.terms.whole_offer, true);
  // an ERC-20 partial fill
  const usdc = offer({ asset: "USDC", noid_micro: "7000000", quote_units: "1000000", min_noid_micro: "1000000" });
  const u = TT.bindTakerTerms(usdc, input({ fill_noid_micro: "2000000" }), { now: NOW + 5 });
  assert.equal(u.terms.quote_units, "285715", "ceil(2*1e6/7)");
  const uv = formSet.validateForm(TT.formOf(u.terms), localPs());
  assert.equal(uv.ok, true, JSON.stringify(uv.errors));
  assert.deepEqual([uv.runFields.eth_token_amount, uv.runFields.amount_wei, uv.runFields.eth_asset], ["285715", "0", "USDC"]);
});

test("TT3: with public Parano1d nodes the fill range stops at the remote caps (2,000 NOID, 0.1 ETH), the form agrees, and an offer that cannot be split over them is refused", () => {
  // 5,000 NOID for 0.5 ETH, any fill from 1 NOID: 0.1 ETH buys 1,000 NOID
  const ev = offer({ noid_micro: "5000000000", quote_units: "500000000000000000", min_noid_micro: "1000000" });
  const local = TT.bindTakerTerms(ev, input({ fill_noid_micro: "1000000000" }), { now: NOW + 5 });
  assert.equal(local.range.max, "5000000000");
  const remote = TT.bindTakerTerms(ev, input({ fill_noid_micro: "1000000000" }), { now: NOW + 5, noidMode: "remote" });
  assert.equal(remote.ok, true, remote.why);
  assert.equal(remote.range.max, "1000000000");
  assert.equal(BigInt(remote.terms.quote_units) <= NR.REMOTE_CAPS.eth_wei, true);
  assert.equal(formSet.validateForm(TT.formOf(remote.terms), remotePs()).ok, true);
  const over = TT.bindTakerTerms(ev, input({ fill_noid_micro: "1000000001" }), { now: NOW + 5, noidMode: "remote" });
  assert.equal(over.code, "OVER_YOUR_LIMIT");
  // the form itself refuses the next micro-NOID's price too (the range is never wider than the form)
  const formOver = formSet.validateForm({ ...TT.formOf(remote.terms), noid_amount: "1000.000001", eth_amount: "0.100000000000000001" }, remotePs());
  assert.equal(formOver.ok, false);
  // a whole-only offer over the caps cannot be taken with public nodes, and says which cap
  const whole = offer({ noid_micro: "5000000000", quote_units: "50000000000000000" });
  const w = TT.bindTakerTerms(whole, input(), { now: NOW + 5, noidMode: "remote" });
  assert.equal(w.code, "NO_FILL_FITS");
  assert.match(w.why, /public nodes/);
  assert.equal(TT.bindTakerTerms(whole, input(), { now: NOW + 5, noidMode: "cloud" }).code, "BAD_INPUT");
});

test("TT4: the offer itself: forged, re-tagged, under-mined, expired, ending soon, closed, buy-NOID, a person's invite offer, another chain, the taker's own", () => {
  const good = offer();
  assert.equal(TT.bindTakerTerms(good, input(), { now: NOW + 5 }).ok, true);
  // a tag changed after signing (the price) and a forged signature
  const retag = JSON.parse(JSON.stringify(good));
  retag.tags = retag.tags.map((t) => (t[0] === "quote_units" ? ["quote_units", "1"] : t));
  assert.equal(TT.bindTakerTerms(retag, input(), { now: NOW + 5 }).code, "NOT_AN_OFFER");
  const forged = { ...good, sig: good.sig.slice(0, -2) + (good.sig.endsWith("00") ? "11" : "00") };
  assert.equal(TT.bindTakerTerms(forged, input(), { now: NOW + 5 }).code, "NOT_AN_OFFER");
  // the board's own 18-bit floor holds for the taker (no knob lowers it)
  assert.equal(TT.bindTakerTerms(offer({ powBits: 4 }), input(), { now: NOW + 5 }).code, "NOT_AN_OFFER");
  // time
  assert.equal(TT.bindTakerTerms(good, input(), { now: NOW + 3600 + 600 }).code, "NOT_AN_OFFER", "expired");
  assert.equal(TT.bindTakerTerms(good, input(), { now: NOW + 3600 - 60 }).code, "OFFER_EXPIRING");
  assert.equal(TT.bindTakerTerms(good, input(), { now: NOW + 3600 - TT.MIN_TIME_LEFT_S }).ok, true);
  assert.equal(TT.bindTakerTerms(good, input(), {}).code, "BAD_INPUT", "no clock of its own");
  // closed
  const closed = ob.buildOrderEvent({ secret: makerSk, d: ob.newOrderId(), side: "sell-noid", chain: "eth", network: "mainnet", asset: "ETH", contract_version: 1, status: "closed", now: NOW, expirySeconds: 3600, powBits: 18 });
  assert.equal(TT.bindTakerTerms(closed, input(), { now: NOW + 5 }).code, "OFFER_CLOSED");
  // buy-NOID: designed for, not in this version
  assert.equal(TT.bindTakerTerms(offer({ side: "buy-noid" }), input(), { now: NOW + 5 }).code, "SIDE_NOT_YET");
  // a person's offer carries an invite (the board allows one only on buy-NOID offers): the other hand-over, refused as such before the side
  const code = inv.encodeCode(
    makeSettings({ role: "bob", contract: net("eth", "sepolia").pinnedContract, contract_version: 2, amount_micronoid: "10000000", amount_wei: "5000000000000000", bob_noid: BOB_NOID, alice_noid: null, alice_eth: null, bob_eth: null }),
    MAKER_ETH,
  );
  const invited = offer({ network: "sepolia", side: "buy-noid", invite: code, maker_noid: BOB_NOID, contract_version: 2, noid_micro: "10000000", quote_units: "5000000000000000" });
  assert.equal(TT.bindTakerTerms(invited, input(), { now: NOW + 5 }).code, "NOT_ENGINE_OFFER");
  // a chain the taker does not take on (parses as an order, refused by the taker)
  const other = Object.keys(ob.CHAIN_SPECS).filter((c) => !TT.TAKER_CHAINS.includes(c));
  let refusedOther = 0;
  for (const chain of other) {
    for (const network of Object.keys(ob.CHAIN_SPECS[chain].networks)) {
      const asset = Object.keys(net(chain, network).assets)[0];
      let ev;
      try {
        ev = offer({ chain, network, asset, maker_quote_addr: MAKER_ETH, contract_version: net(chain, network).defaultContractVersion });
      } catch {
        continue; // the board itself cannot build it (Solana / Bitcoin addresses)
      }
      const r = TT.bindTakerTerms(ev, input(), { now: NOW + 5 });
      assert.equal(r.ok, false, `${chain}/${network}`);
      if (r.code === "CHAIN_NOT_OFFERED") refusedOther += 1;
    }
  }
  assert.ok(refusedOther >= 1, "at least one parsable EVM chain outside the taker's three is refused by name");
  // own offer (any case of the key)
  assert.equal(TT.bindTakerTerms(good, input(), { now: NOW + 5, ownMakerKeys: [makerPub.toUpperCase()] }).code, "OWN_OFFER");
  assert.equal(TT.bindTakerTerms(good, input(), { now: NOW + 5, ownMakerKeys: ["ab".repeat(32)] }).ok, true);
});

test("TT5: NOID HTLC v2 on a mainnet is refused before a take (it has never run live); v1 on Sepolia is still a version the network allows", () => {
  for (const chain of ["eth", "base", "arbitrum"]) {
    const r = TT.bindTakerTerms(offer({ chain, contract_version: 2 }), input(), { now: NOW + 5 });
    assert.equal(r.code, "VERSION_NOT_LIVE", chain);
  }
  const v1sep = TT.bindTakerTerms(offer({ network: "sepolia", contract_version: 1 }), input(), { now: NOW + 5, singleNodeOk: true });
  assert.equal(v1sep.ok, true, v1sep.why);
  assert.equal(v1sep.terms.form.contract_version, "1");
});

test("TT6: the person's addresses: wrong checksum, the zero address, the maker's own, the swap or token contract; and only the known input fields", () => {
  const ev = offer({ asset: "USDC" });
  const usdc = net("eth", "mainnet").assets.USDC.tokenAddress;
  const lowerMix = BOB_PAYOUT.slice(0, 3) + (BOB_PAYOUT[3] === BOB_PAYOUT[3].toUpperCase() ? BOB_PAYOUT[3].toLowerCase() : BOB_PAYOUT[3].toUpperCase()) + BOB_PAYOUT.slice(4);
  const cases = [
    [{ eth_payout: lowerMix }, BOB_PAYOUT === lowerMix ? null : "BAD_ADDRESS"],
    [{ eth_payout: "0x" + "0".repeat(40) }, "BAD_ADDRESS"],
    [{ eth_payout: MAKER_ETH }, "ADDRESS_COLLISION"],
    [{ eth_payout: MAKER_ETH.toLowerCase() }, "ADDRESS_COLLISION"],
    [{ eth_payout: net("eth", "mainnet").pinnedErc20Contract }, "ADDRESS_COLLISION"],
    [{ eth_payout: toChecksum(usdc) }, "ADDRESS_COLLISION"],
    [{ bob_noid: ALICE_NOID }, "ADDRESS_COLLISION"],
    [{ noid_payout: ALICE_NOID }, "ADDRESS_COLLISION"],
    [{ bob_noid: "o1notanaddress" }, "BAD_ADDRESS"],
    [{ noid_payout: "o1notanaddress" }, "BAD_ADDRESS"],
    [{ bob_eth: BOB_PAYOUT }, "BAD_INPUT"],
    [{ price: "1" }, "BAD_INPUT"],
  ];
  for (const [over, code] of cases) {
    if (code === null) continue;
    assert.equal(TT.bindTakerTerms(ev, input(over), { now: NOW + 5 }).code, code, JSON.stringify(over));
  }
  assert.equal(TT.bindTakerTerms(ev, null, { now: NOW + 5 }).code, "BAD_INPUT");
  assert.equal(TT.bindTakerTerms(ev, input(), { now: NOW + 5, singleNodeOk: "yes" }).code, "BAD_INPUT");
});

test("TT7: one hash for one set of terms: the clock is not in it, every bound field is, and the terms cannot be changed after binding", () => {
  const ev = offer({ noid_micro: "3000000", quote_units: "9000000000000000", min_noid_micro: "1000000" });
  const a = TT.bindTakerTerms(ev, input({ fill_noid_micro: "2000000" }), { now: NOW + 5 });
  const b = TT.bindTakerTerms(ev, input({ fill_noid_micro: "2000000" }), { now: NOW + 900 });
  assert.equal(a.hash, b.hash);
  assert.equal(TT.termsHash(a.terms), a.hash);
  assert.match(a.hash, /^[0-9a-f]{64}$/);
  const others = [
    TT.bindTakerTerms(ev, input({ fill_noid_micro: "2000001" }), { now: NOW + 5 }),
    TT.bindTakerTerms(ev, input({ fill_noid_micro: "2000000", eth_payout: toChecksum("0x" + "3b".repeat(20)) }), { now: NOW + 5 }),
    TT.bindTakerTerms(ev, input({ fill_noid_micro: "2000000", noid_payout: NOID_PAYOUT }), { now: NOW + 5 }),
    TT.bindTakerTerms(ev, input({ fill_noid_micro: "2000000" }), { now: NOW + 5, noidMode: "remote" }),
  ];
  for (const o of others) assert.notEqual(o.hash, a.hash);
  assert.ok(Object.isFrozen(a.terms) && Object.isFrozen(a.terms.order) && Object.isFrozen(a.terms.form) && Object.isFrozen(a.terms.fees));
  assert.throws(() => {
    "use strict";
    a.terms.order.quote_units = "1";
  }, TypeError);
  const f = TT.formOf(a.terms);
  f.noid_amount = "999";
  assert.equal(a.terms.form.noid_amount, "2", "formOf is a copy");
  assert.doesNotThrow(() => JSON.stringify(a.terms), "no BigInt anywhere in the terms");
});

test("TT8: a run.json that differs from the terms in ANY bound field is named (it is never joined or funded)", () => {
  for (const asset of ["ETH", "USDC"]) {
    const r = TT.bindTakerTerms(offer({ asset }), input({ noid_payout: NOID_PAYOUT }), { now: NOW + 5 });
    const run = rs.newSettings(formSet.validateForm(TT.formOf(r.terms), localPs()).runFields);
    assert.equal(TT.runMatchesTerms(r.terms, run).ok, true);
    const other = toChecksum("0x" + "4c".repeat(20));
    const flips = {
      role: "alice",
      profile: "sepolia",
      chain_id: 11155111,
      contract: other,
      contract_version: 2,
      lock_kind: "sha256",
      variant: "stock",
      amount_micronoid: "10000001",
      bob_noid: NOID_PAYOUT,
      eth_payout: other,
      noid_payout: BOB_NOID,
      gas_price_gwei: "90",
      priority_fee_gwei: "2",
      single_node_ok: true,
      hc_lead: 51,
      ...(asset === "ETH" ? { amount_wei: "5000000000000001", eth_token: other } : { eth_token_amount: "5000001", eth_token: other, eth_asset: "USDT", amount_wei: "1" }),
    };
    for (const [k, v] of Object.entries(flips)) {
      const m = TT.runMatchesTerms(r.terms, { ...run, [k]: v });
      assert.equal(m.ok, false, `${asset}: ${k}`);
      assert.ok(m.mismatches.includes(k), `${asset}: ${k} -> ${m.mismatches}`);
    }
    // the address fields compare without regard to letter case (the schema keeps what was typed)
    assert.equal(TT.runMatchesTerms(r.terms, { ...run, contract: run.contract.toLowerCase(), eth_payout: run.eth_payout.toLowerCase() }).ok, true);
    assert.equal(TT.runMatchesTerms(r.terms, null).ok, false);
  }
});

test("TT9: the three spec tables (order book, program profiles, hand-over chain ids) must agree, or nothing binds", () => {
  const ev = offer({ chain: "base" });
  const read = TT.readOffer(ev, { now: NOW + 5 });
  assert.equal(read.ok, true, read.why);
  const { order, spec } = read;
  assert.equal(TT._profileBinding(order, spec).ok, true);
  const bend = (netOver = {}, assetOver = {}, top = {}) => ({ ...spec, netSpec: { ...spec.netSpec, ...netOver }, assetSpec: { ...spec.assetSpec, ...assetOver }, ...top });
  const cases = [
    bend({ profile: "production" }), // Base offer read with Ethereum's profile: the chain ids disagree
    bend({ profile: "nowhere" }),
    bend({ isMainnet: false }),
    bend({}, { decimals: 6 }),
    bend({}, { isNative: false, tokenAddress: MAKER_ETH }),
    bend({}, {}, { pinnedContract: MAKER_ETH }),
  ];
  for (const c of cases) assert.equal(TT._profileBinding(order, c).ok, false, JSON.stringify(c.netSpec.profile));
  for (const c of cases) assert.ok(["TABLES_DISAGREE", "UNPINNED_CONTRACT"].includes(TT._profileBinding(order, c).code));
  // the same pins and flags, only the hand-over's chain id for the order's network differs (Base Sepolia's 84532 against the Base profile's 8453): the chain id check alone refuses
  assert.equal(TT._profileBinding({ ...order, network: "sepolia" }, spec).code, "TABLES_DISAGREE");
  // the program's own test-network pin override (settings.board.pinned_htlc) is not what the terms use: they use the order book's pin
  const sep = TT.bindTakerTerms(offer({ network: "sepolia" }), input(), { now: NOW + 5, singleNodeOk: true });
  assert.equal(sep.terms.contract, net("eth", "sepolia").pinnedContract);
});

test("TT10: the hand-over order carries the bound contract and token, and a hand-over built from it with another fill price refuses", () => {
  const r = TT.bindTakerTerms(offer({ asset: "USDT", chain: "eth" }), input(), { now: NOW + 5 });
  assert.equal(r.ok, true, r.why);
  const o = TT.handoverOrderOf(r.terms);
  assert.equal(o.contract, net("eth", "mainnet").pinnedErc20Contract);
  assert.equal(o.token, net("eth", "mainnet").assets.USDT.tokenAddress);
  assert.equal(HV2.validateProductionGate(o, { allowProduction: true }).ok, true);
  assert.equal(HV2.validateProductionGate({ ...o, token: net("eth", "mainnet").assets.USDC.tokenAddress }, { allowProduction: true }).code, "TOKEN_MISMATCH");
  const native = TT.handoverOrderOf(TT.bindTakerTerms(offer(), input(), { now: NOW + 5 }).terms);
  assert.equal("token" in native, false, "a native order has no token (the gate refuses one)");
  assert.equal(HV2.validateProductionGate(native, { allowProduction: true }).ok, true);
});

test("TT11: the module stays pure: no file, network, clock or child process", () => {
  const src = require("node:fs").readFileSync(require.resolve("../lib/taker-terms"), "utf8");
  for (const bad of [/require\(["'](?:node:)?(?:fs|net|http|https|child_process|os)["']\)/, /Date\.now\(/, /process\.env/]) assert.equal(bad.test(src), false, String(bad));
  assert.ok(os.tmpdir());
});

test("TT12: a taker's mainnet Bob swap carries the taker fee table (not the New swap form's defaults), and live.js takes each cap and tip at a normal base fee", async () => {
  const live = require("../../../eth/scripts/live.js");
  const { ethers } = require(require.resolve("ethers", { paths: [require("node:path").dirname(require.resolve("../../../eth/scripts/live.js"))] }));
  const { feeDefaultsFor } = require("../lib/swapform");
  assert.deepEqual(JSON.parse(JSON.stringify(TT.TAKER_FEES)), {
    production: { gas_price_gwei: "30", priority_fee_gwei: "1" },
    base: { gas_price_gwei: "2", priority_fee_gwei: "0.2" },
    arbitrum: { gas_price_gwei: "2", priority_fee_gwei: "0.01" },
  });
  assert.ok(Object.isFrozen(TT.TAKER_FEES) && Object.values(TT.TAKER_FEES).every(Object.isFrozen));
  // the New swap form's own defaults are untouched
  assert.deepEqual(feeDefaultsFor("production"), { gas_price_gwei: "1", priority_fee_gwei: "0.05" });
  const typicalBase = { production: "0.5", base: "0.05", arbitrum: "0.05" };
  for (const [chain, profile] of [["eth", "production"], ["base", "base"], ["arbitrum", "arbitrum"]]) {
    const r = TT.bindTakerTerms(offer({ chain }), input(), { now: NOW + 5, noidMode: "local" });
    assert.equal(r.ok, true, `${chain}: ${r.why}`);
    assert.equal(r.terms.profile, profile);
    assert.deepEqual({ ...r.terms.fees }, { ...TT.TAKER_FEES[profile] }, chain);
    assert.equal(r.terms.form.gas_price_gwei, TT.TAKER_FEES[profile].gas_price_gwei, chain);
    assert.equal(r.terms.form.priority_fee_gwei, TT.TAKER_FEES[profile].priority_fee_gwei, chain);
    // the lock tool's own flag and fee checks, on a fake node at a normal base fee
    const f = TT.TAKER_FEES[profile];
    const fees = live.feeOverrides({ mainnet: true, maxFeeGwei: f.gas_price_gwei, priorityFeeGwei: f.priority_fee_gwei }, r.terms.chain_id);
    const prov = { getBlock: async () => ({ number: 1, baseFeePerGas: ethers.parseUnits(typicalBase[profile], "gwei") }) };
    await live.checkFeeCap(prov, fees, 1n, true, "lock", ethers.parseUnits(f.priority_fee_gwei, "gwei"), r.terms.chain_id);
    // the limits the comment states (a lock: cap >= 1 x base fee, as live.js feePlan checks it; tip >= base fee / 10, floor at most min(cap, 1 gwei))
    const lockAt = (bf) =>
      live.checkFeeCap({ getBlock: async () => ({ number: 1, baseFeePerGas: ethers.parseUnits(bf, "gwei") }) }, fees, 1n, true, "lock", ethers.parseUnits(f.priority_fee_gwei, "gwei"), r.terms.chain_id);
    if (profile === "production") {
      for (const bf of ["0.5", "1.01", "10", "30"]) await lockAt(bf); // the 1 gwei tip clears the floor at any base fee
      await assert.rejects(lockAt("30.01"), /fee cap/, "Ethereum: only the cap stops it");
    } else if (profile === "base") {
      // P2-2: Base's 0.2 gwei tip clears the floor at every base fee the 2 gwei cap allows (0.01 was refused above 0.1 gwei)
      for (const bf of ["0.05", "0.1", "0.11", "1", "1.99", "2"]) await lockAt(bf);
      await assert.rejects(lockAt("2.01"), /fee cap/, "Base: only the cap stops it");
      const old = live.feeOverrides({ mainnet: true, maxFeeGwei: "2", priorityFeeGwei: "0.01" }, r.terms.chain_id);
      await assert.rejects(
        live.checkFeeCap({ getBlock: async () => ({ number: 1, baseFeePerGas: ethers.parseUnits("0.11", "gwei") }) }, old, 1n, true, "lock", ethers.parseUnits("0.01", "gwei"), r.terms.chain_id),
        /below a tenth of the latest base fee/,
        "the old 0.01 gwei tip",
      );
    } else {
      await lockAt("0.1");
      await assert.rejects(lockAt("0.11"), /below a tenth of the latest base fee/, `${profile} at 0.11 gwei`);
    }
  }
  // a tip of 0 is refused by the lock tool, which is why Arbitrum's table entry is not 0
  assert.throws(() => live.feeOverrides({ mainnet: true, maxFeeGwei: "2", priorityFeeGwei: "0" }, 42161), /must be > 0/);
  // test networks carry no fee settings (the form's test-network rules apply)
  const s = TT.bindTakerTerms(offer({ network: "sepolia" }), input(), { now: NOW + 5, noidMode: "local", singleNodeOk: true });
  assert.equal(s.ok, true, s.why);
  assert.equal(s.terms.fees, null);
});
