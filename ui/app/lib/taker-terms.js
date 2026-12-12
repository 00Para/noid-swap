"use strict";
/*
 * Taker terms (v0.8.0 in-app v2 taker). ONE pure binding from a maker engine's signed order event and the person's chosen fill to every number and address that the
 * review sheet shows, the take sends, the hand-over checks and the program's own Bob swap (run.json) is made of. No I/O, no clock of its own, no secret.
 *
 * Binding rules (each one a test in test/taker-terms.test.js):
 *  - The input is the RAW order event, never a renderer-shaped order: it is parsed here (signature, id, proof of work, expiry, tags, terms) by orderbook.parseOrderEvent.
 *  - Only an open, current-format (v2) sell-noid engine offer on Ethereum, Base or Arbitrum binds (the taker is Bob). buy-noid has its own refusal (designed for, not built:
 *    the role is derived from the side everywhere); an offer with an invite code is a person's offer and goes through the other hand-over.
 *  - Contract, token, decimals and chain id come from the orderbook's pinned table (what the engine uses), checked against the program's own profile table and the hand-over's
 *    chain-id table: any disagreement refuses. A test network's local pin override in the settings is NOT used (the engine does not use it either).
 *  - The NOID HTLC contract version is the order's; anything but 1 on a mainnet refuses before a take is sent (version 2 has not run live).
 *  - The fill and the price are the hand-over's own exact integer math (computeProRataQuote + checkPartialFill with the production gate's spec), inside every cap that the
 *    program's new-swap form would apply (network, asset, profile, and the public-node caps in remote mode), so a fill offered here never fails at create.
 *  - The output carries the exact new-swap form (SwapSet.create), the run.json fields that must hold after create and before join (runMatchesTerms), the order the
 *    hand-over is built from (handoverOrderOf), and a hash of all of it (no clock in it) that the store keeps and every later step compares.
 */

const crypto = require("crypto");
const ob = require("./orderbook");
const HV2 = require("./board/handover-v2");
const NR = require("./noidremote");
const { PROGRAM_PROFILES, assetSpecFor, intToDecimal, nativeAssetOf, isMainnetProfile } = require("./swapform");
const { ethAddressProblem, noidAddressProblem } = require("./walletrun");

const TERMS_VERSION = 1;
/** The chains a taker can take an engine offer on (the hand-over's EVM chains). */
const TAKER_CHAINS = Object.freeze([...HV2.EVM_CHAINS]);
/** An offer that ends sooner than this is not taken: mining, sending and the maker's answer need the time. */
const MIN_TIME_LEFT_S = 120;
/**
 * The fee cap and tip (gwei) of a taker's Bob swap on mainnet, by program profile (the owner's decisions, 2026-12-11; EIP-1559 charges base fee +
 * tip, never the cap). Ethereum 30 / 1, like the maker engine; Base and Arbitrum 2 / 0.2 (v0.8.0 audit P2-2: 0.01 was refused by live.js's tip
 * floor above a 0.1 gwei base fee; live.js refuses a tip of 0, and Arbitrum does not charge the tip, so its 0.2 costs nothing and its figure is
 * Base's). LIMITS (live.js, pinned by test TT12): a typed tip must be at least a tenth of the latest base fee, a floor that is never above
 * min(cap, 1 gwei), and a lock's cap must cover the base fee. So Bob's lock is refused (before anything is sent) only above a 30 gwei base fee on
 * Ethereum and above 2 gwei on Base and Arbitrum: the cap, never the tip floor. The New swap form keeps its own defaults (swapform.feeDefaultsFor).
 */
const TAKER_FEES = Object.freeze({
  production: Object.freeze({ gas_price_gwei: "30", priority_fee_gwei: "1" }),
  base: Object.freeze({ gas_price_gwei: "2", priority_fee_gwei: "0.2" }),
  arbitrum: Object.freeze({ gas_price_gwei: "2", priority_fee_gwei: "0.2" }),
});
const HC_LEAD = 50; // runsettings DEFAULTS.hc_lead: the new-swap form's own default
const HEX64_RE = /^[0-9a-f]{64}$/;
const UINT_RE = /^(?:0|[1-9][0-9]{0,39})$/;
const INPUT_KEYS = Object.freeze(["fill_noid_micro", "bob_noid", "eth_payout", "noid_payout"]);

const refuse = (code, why) => ({ ok: false, code, why });
const lower = (s) => (typeof s === "string" ? s.toLowerCase() : s);
const minBig = (...xs) => xs.reduce((a, b) => (b < a ? b : a));
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

function deepFreeze(o) {
  if (o && typeof o === "object") {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

function toBig(v) {
  if (typeof v === "bigint") return v;
  if (typeof v === "string" && UINT_RE.test(v)) return BigInt(v);
  throw new Error("not a whole number");
}

/**
 * Reads a raw order event as a takeable engine offer. `{ ok: true, order, spec }` (the parsed order, the production gate's spec) or a refusal.
 * @param {object} ev the order event as it came from a relay
 * @param {{ now: number, minTimeLeftS?: number }} ctx now in unix seconds
 */
function readOffer(ev, ctx = {}) {
  const now = ctx && Number.isSafeInteger(ctx.now) && ctx.now > 0 ? ctx.now : null;
  if (now === null) return refuse("BAD_INPUT", "now must be unix seconds");
  const parsed = ob.parseOrderEvent(ev, { now });
  if (!parsed.ok) return refuse("NOT_AN_OFFER", parsed.reason);
  const order = parsed.order;
  if (order.status !== "open") return refuse("OFFER_CLOSED", `the offer is ${order.status}`);
  if (order.legacy !== false) return refuse("NOT_AN_OFFER", "an old-format offer");
  if (order.invite !== null && order.invite !== undefined) return refuse("NOT_ENGINE_OFFER", "a person's offer with an invite code: it uses the other hand-over");
  if (order.side === "buy-noid") return refuse("SIDE_NOT_YET", "taking a buy-NOID offer (you would sell NOID) is not in this version");
  if (order.side !== "sell-noid") return refuse("NOT_AN_OFFER", "unknown side");
  if (!TAKER_CHAINS.includes(order.chain)) return refuse("CHAIN_NOT_OFFERED", `taking offers on ${order.chain} is not in this version`);
  const minLeft = ctx.minTimeLeftS === undefined ? MIN_TIME_LEFT_S : ctx.minTimeLeftS;
  if (!Number.isSafeInteger(order.expiration) || order.expiration - now < minLeft) return refuse("OFFER_EXPIRING", "the offer ends too soon to take");
  if (!HEX64_RE.test(order.pubkey) || typeof order.d !== "string") return refuse("NOT_AN_OFFER", "bad maker key or order id");
  const gate = HV2.validateProductionGate(order, { allowProduction: true });
  if (!gate.ok) return refuse(gate.code, gate.why);
  return { ok: true, order, spec: gate };
}

/** The program profile and the pins of an offer, checked across the orderbook, the program's profiles and the hand-over's chain ids. */
function profileBinding(order, spec) {
  const { netSpec, assetSpec, pinnedContract } = spec;
  const profile = netSpec.profile;
  if (typeof profile !== "string" || !own(PROGRAM_PROFILES, profile)) return refuse("TABLES_DISAGREE", "no program profile for this network");
  const prof = PROGRAM_PROFILES[profile];
  const hv2Ids = own(HV2.EVM_CHAIN_IDS, order.chain) ? HV2.EVM_CHAIN_IDS[order.chain] : null;
  const hv2Id = hv2Ids && own(hv2Ids, order.network) ? hv2Ids[order.network] : null;
  if (!Number.isSafeInteger(prof.chain) || prof.chain !== hv2Id) return refuse("TABLES_DISAGREE", "the chain id tables disagree");
  if (prof.mainnet !== (netSpec.isMainnet === true)) return refuse("TABLES_DISAGREE", "the mainnet flags disagree");
  const pa = assetSpecFor(profile, order.asset);
  if (!pa || pa.asset !== order.asset) return refuse("TABLES_DISAGREE", `the program does not offer ${order.asset} on ${profile}`);
  const isErc20 = assetSpec.isNative !== true;
  if (pa.isErc20 !== isErc20 || pa.decimals !== assetSpec.decimals) return refuse("TABLES_DISAGREE", "the asset tables disagree");
  if (!isErc20 && order.asset !== nativeAssetOf(profile)) return refuse("TABLES_DISAGREE", "the native asset tables disagree");
  if (typeof pinnedContract !== "string" || ethAddressProblem(pinnedContract)) return refuse("UNPINNED_CONTRACT", "no pinned contract");
  if (typeof pa.pinnedContract !== "string" || lower(pa.pinnedContract) !== lower(pinnedContract)) return refuse("TABLES_DISAGREE", "the pinned contract tables disagree");
  let token = null;
  if (isErc20) {
    token = assetSpec.tokenAddress;
    if (typeof token !== "string" || ethAddressProblem(token) || typeof pa.token !== "string" || lower(pa.token) !== lower(token)) {
      return refuse("TABLES_DISAGREE", "the token tables disagree");
    }
  }
  return { ok: true, profile, prof, programAsset: pa, isErc20, chainId: prof.chain, contract: pinnedContract, token };
}

/**
 * The fills a person may choose for this offer: { ok, min, max } in micro-NOID strings, inside the order's own range, the network and asset bounds, the program profile's caps and,
 * with public Parano1d nodes (`noidMode: "remote"`), the remote caps. A refusal NO_FILL_FITS names the cap that closed the range.
 */
function fillRangeOf(order, spec, bind, { noidMode = "local" } = {}) {
  const N = toBig(String(order.noid_micro));
  const Q = toBig(String(order.quote_units));
  const { netSpec, assetSpec } = spec;
  const remote = noidMode === "remote";
  const caps = [["order", N], ["network", netSpec.maxNoidMicro], ["profile", bind.prof.max_noid_micro]];
  if (remote) caps.push(["public nodes", NR.capped(bind.prof.max_noid_micro, "NOID", { decimals: 6 })]);
  const profQuoteCap = bind.isErc20 ? bind.programAsset.maxBaseUnits : bind.prof.max_eth_wei;
  const qCaps = [["asset", assetSpec.maxQuoteUnits], ["profile", profQuoteCap]];
  if (remote) qCaps.push(["public nodes", NR.capped(profQuoteCap, order.asset, { decimals: assetSpec.decimals, profile: bind.profile })]);
  const qCap = minBig(...qCaps.map(([, v]) => v));
  // sell-noid: quote = ceil(f*Q/N) <= qCap  <=>  f <= floor(qCap*N/Q) (exact; checked below with the hand-over's own check)
  caps.push(["quote", (qCap * N) / Q]);
  let hi = minBig(...caps.map(([, v]) => v));
  const minOrder = order.min_noid_micro === null || order.min_noid_micro === undefined ? N : toBig(String(order.min_noid_micro));
  let lo = minOrder > netSpec.minNoidMicro ? minOrder : netSpec.minNoidMicro;
  if (lo > hi) {
    const by = caps.find(([, v]) => v === hi);
    return refuse("NO_FILL_FITS", `the smallest fill of this offer is over the ${by ? by[0] : "a"} limit`);
  }
  for (const f of [lo, hi]) {
    const q = HV2.computeProRataQuote(order, f);
    if (q > qCap) return refuse("NO_FILL_FITS", "the price of this fill is over the limit");
    const pf = HV2.checkPartialFill(order, f, q, spec);
    if (!pf.ok) return refuse(pf.code, pf.why);
  }
  return { ok: true, min: lo.toString(), max: hi.toString(), quoteCap: qCap.toString() };
}

/** The person's own addresses for a Bob swap. */
function addressesOf(input, order, bind) {
  const bobNoid = input.bob_noid;
  const nProblem = noidAddressProblem(bobNoid);
  if (nProblem) return refuse("BAD_ADDRESS", `your NOID address: ${nProblem}`);
  const ethPayout = input.eth_payout;
  const eProblem = ethAddressProblem(ethPayout);
  if (eProblem) return refuse("BAD_ADDRESS", `your refund address: ${eProblem}`);
  if (/^0x0{40}$/i.test(ethPayout)) return refuse("BAD_ADDRESS", "your refund address cannot be the zero address");
  let noidPayout = null;
  if (input.noid_payout !== undefined && input.noid_payout !== null && input.noid_payout !== "") {
    const p = noidAddressProblem(input.noid_payout);
    if (p) return refuse("BAD_ADDRESS", `your NOID payout address: ${p}`);
    noidPayout = input.noid_payout;
  }
  if (bobNoid === order.maker_noid || (noidPayout !== null && noidPayout === order.maker_noid)) return refuse("ADDRESS_COLLISION", "your NOID address is the maker's");
  const e = lower(ethPayout);
  if (e === lower(order.maker_quote_addr)) return refuse("ADDRESS_COLLISION", "your refund address is the maker's");
  if (e === lower(bind.contract)) return refuse("ADDRESS_COLLISION", "your refund address is the swap contract");
  if (bind.token !== null && e === lower(bind.token)) return refuse("ADDRESS_COLLISION", "your refund address is the token contract");
  return { ok: true, bobNoid, ethPayout, noidPayout };
}

/**
 * Binds an offer and a person's choice into the terms of a take.
 * @param {object} ev the raw order event
 * @param {{ fill_noid_micro?: string|null, bob_noid: string, eth_payout: string, noid_payout?: string|null }} input null fill = the whole offer
 * @param {{ now: number, ownMakerKeys?: string[], noidMode?: "local"|"remote", singleNodeOk?: boolean, minTimeLeftS?: number }} opts singleNodeOk: the
 *   program's own one-Ethereum-node choice for a test network (never on a mainnet, never with public Parano1d nodes: the form forces false there too)
 * @returns {{ ok: true, terms: object, hash: string, range: object } | { ok: false, code: string, why: string }}
 */
function bindTakerTerms(ev, input, opts = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return refuse("BAD_INPUT", "input must be an object");
  for (const k of Object.keys(input)) if (!INPUT_KEYS.includes(k)) return refuse("BAD_INPUT", `unknown field ${k}`);
  const noidMode = opts.noidMode === undefined ? "local" : opts.noidMode;
  if (noidMode !== "local" && noidMode !== "remote") return refuse("BAD_INPUT", "noidMode must be local or remote");
  const offer = readOffer(ev, opts);
  if (!offer.ok) return offer;
  const { order, spec } = offer;
  const ownKeys = Array.isArray(opts.ownMakerKeys) ? opts.ownMakerKeys : [];
  if (ownKeys.some((k) => lower(k) === order.pubkey)) return refuse("OWN_OFFER", "this is your own offer");

  const cv = order.contract_version;
  if (spec.netSpec.isMainnet === true && cv !== 1) return refuse("VERSION_NOT_LIVE", `the offer names contract version ${cv}; only version 1 runs on a mainnet`);
  if (!Array.isArray(spec.netSpec.contractVersions) || !spec.netSpec.contractVersions.includes(cv)) return refuse("VERSION_NOT_LIVE", `contract version ${cv} is not allowed here`);

  const bind = profileBinding(order, spec);
  if (!bind.ok) return bind;
  const range = fillRangeOf(order, spec, bind, { noidMode });
  if (!range.ok) return range;

  let fill;
  if (input.fill_noid_micro === undefined || input.fill_noid_micro === null) fill = toBig(String(order.noid_micro));
  else if (typeof input.fill_noid_micro === "string" && UINT_RE.test(input.fill_noid_micro)) fill = BigInt(input.fill_noid_micro);
  else return refuse("BAD_INPUT", "fill_noid_micro must be a whole number of micro-NOID as text");
  if (fill < BigInt(range.min)) return refuse("BELOW_MIN_FILL", `the least you can take is ${range.min} micro-NOID`);
  if (fill > BigInt(range.max)) return refuse("OVER_YOUR_LIMIT", `the most you can take is ${range.max} micro-NOID`);
  const quote = HV2.computeProRataQuote(order, fill);
  const pf = HV2.checkPartialFill(order, fill, quote, spec);
  if (!pf.ok) return refuse(pf.code, pf.why);

  const addrs = addressesOf(input, order, bind);
  if (!addrs.ok) return addrs;

  const mainnet = isMainnetProfile(bind.profile);
  if (opts.singleNodeOk !== undefined && typeof opts.singleNodeOk !== "boolean") return refuse("BAD_INPUT", "singleNodeOk must be true or false");
  const singleNodeOk = !mainnet && noidMode !== "remote" && opts.singleNodeOk === true;
  if (mainnet && !Object.prototype.hasOwnProperty.call(TAKER_FEES, bind.profile)) return refuse("TABLES_DISAGREE", "this network has no taker fee settings");
  const fees = mainnet ? TAKER_FEES[bind.profile] : null;
  const fillStr = fill.toString();
  const quoteStr = quote.toString();
  const decimals = spec.assetSpec.decimals;
  const form = {
    role: "bob",
    profile: bind.profile,
    contract_version: String(cv),
    eth_asset: order.asset,
    noid_amount: intToDecimal(fill, 6),
    contract: bind.contract,
    bob_noid: addrs.bobNoid,
    eth_payout: addrs.ethPayout,
    single_node_ok: singleNodeOk,
  };
  if (bind.isErc20) {
    form.eth_token = bind.token;
    form.token_amount = intToDecimal(quote, decimals);
  } else {
    form.eth_amount = intToDecimal(quote, decimals);
  }
  if (addrs.noidPayout !== null) form.noid_payout = addrs.noidPayout;
  if (fees) {
    form.gas_price_gwei = fees.gas_price_gwei;
    if (fees.priority_fee_gwei !== null) form.priority_fee_gwei = fees.priority_fee_gwei;
  }

  const terms = {
    v: TERMS_VERSION,
    role: "bob",
    order: {
      id: order.id,
      d: order.d,
      pubkey: order.pubkey,
      side: order.side,
      chain: order.chain,
      network: order.network,
      asset: order.asset,
      contract_version: cv,
      noid_micro: String(order.noid_micro),
      quote_units: String(order.quote_units),
      min_noid_micro: order.min_noid_micro === null || order.min_noid_micro === undefined ? null : String(order.min_noid_micro),
      maker_noid: order.maker_noid,
      maker_quote_addr: order.maker_quote_addr,
      created_at: order.created_at,
      expiration: order.expiration,
    },
    fill_noid_micro: fillStr,
    quote_units: quoteStr,
    whole_offer: fillStr === String(order.noid_micro),
    profile: bind.profile,
    chain_id: bind.chainId,
    mainnet,
    contract: bind.contract,
    token: bind.token,
    asset_decimals: decimals,
    is_erc20: bind.isErc20,
    accept_valid_s: HV2.acceptValidSForOrder(order),
    bob_noid: addrs.bobNoid,
    eth_payout: addrs.ethPayout,
    noid_payout: addrs.noidPayout,
    fees: fees ? { gas_price_gwei: fees.gas_price_gwei, priority_fee_gwei: fees.priority_fee_gwei } : null,
    noid_mode: noidMode,
    single_node_ok: singleNodeOk,
    form,
  };
  deepFreeze(terms);
  return { ok: true, terms, hash: termsHash(terms), range: Object.freeze({ min: range.min, max: range.max }) };
}

/** sha256 (hex) of the canonical terms. */
function termsHash(terms) {
  return crypto.createHash("sha256").update("no1d-swap taker-terms v1\u0000" + HV2.canon(terms), "utf8").digest("hex");
}

/** A fresh copy of the new-swap form of these terms (SwapSet.create takes and may keep it). */
function formOf(terms) {
  return { ...terms.form };
}

/** The order a taker HandoverV2 is built from: every field the terms bound, as the hand-over takes them. */
function handoverOrderOf(terms) {
  const o = terms.order;
  const order = {
    d: o.d,
    pubkey: o.pubkey,
    side: o.side,
    chain: o.chain,
    network: o.network,
    asset: o.asset,
    contract_version: o.contract_version,
    noid_micro: o.noid_micro,
    quote_units: o.quote_units,
    maker_noid: o.maker_noid,
    maker_quote_addr: o.maker_quote_addr,
    contract: terms.contract,
  };
  if (o.min_noid_micro !== null) order.min_noid_micro = o.min_noid_micro;
  if (terms.token !== null) order.token = terms.token;
  return order;
}

/**
 * Does a run.json (the program's Bob swap, as runsettings reads it) hold exactly these terms? `{ ok, mismatches: [field...] }`. Used after create and again before join and
 * before the "checked" message: a run that differs in any bound field is never joined or funded.
 */
function runMatchesTerms(terms, run) {
  const bad = [];
  if (!run || typeof run !== "object") return { ok: false, mismatches: ["run"] };
  const eq = (field, want, got) => {
    if (want !== got) bad.push(field);
  };
  const eqAddr = (field, want, got) => {
    if (typeof got !== "string" || lower(want) !== lower(got)) bad.push(field);
  };
  eq("role", "bob", run.role);
  eq("profile", terms.profile, run.profile);
  eq("chain_id", terms.chain_id, run.chain_id);
  eqAddr("contract", terms.contract, run.contract);
  eq("contract_version", terms.order.contract_version, run.contract_version);
  eq("lock_kind", "poseidon", run.lock_kind);
  eq("variant", "raw", run.variant);
  eq("amount_micronoid", terms.fill_noid_micro, run.amount_micronoid);
  if (terms.is_erc20) {
    eq("eth_asset", terms.order.asset, run.eth_asset);
    eqAddr("eth_token", terms.token, run.eth_token);
    eq("eth_token_amount", terms.quote_units, run.eth_token_amount);
    eq("amount_wei", "0", run.amount_wei);
  } else {
    eq("amount_wei", terms.quote_units, run.amount_wei);
    if (run.eth_asset !== undefined && run.eth_asset !== null && run.eth_asset !== terms.order.asset) bad.push("eth_asset");
    if (run.eth_token !== undefined && run.eth_token !== null) bad.push("eth_token");
    if (run.eth_token_amount !== undefined && run.eth_token_amount !== null) bad.push("eth_token_amount");
  }
  eq("bob_noid", terms.bob_noid, run.bob_noid);
  eqAddr("eth_payout", terms.eth_payout, run.eth_payout);
  eq("noid_payout", terms.noid_payout, run.noid_payout === undefined ? null : run.noid_payout);
  if (terms.fees) {
    eq("gas_price_gwei", terms.fees.gas_price_gwei, run.gas_price_gwei);
    eq("priority_fee_gwei", terms.fees.priority_fee_gwei, run.priority_fee_gwei === undefined ? null : run.priority_fee_gwei);
  }
  eq("single_node_ok", terms.single_node_ok, run.single_node_ok);
  eq("hc_lead", HC_LEAD, run.hc_lead);
  return { ok: bad.length === 0, mismatches: bad };
}

module.exports = {
  TERMS_VERSION,
  TAKER_CHAINS,
  MIN_TIME_LEFT_S,
  TAKER_FEES,
  readOffer,
  fillRangeOf,
  _profileBinding: profileBinding,
  bindTakerTerms,
  termsHash,
  formOf,
  handoverOrderOf,
  runMatchesTerms,
};
