"use strict";
/*
 * The program's own settings (spec 5.A.7): `<data folder>/settings.json`, version 1, no secret in it. They hold what is the same for every swap of this
 * installation: the node addresses per profile, the user's usual payout addresses (they only prefill the new-swap form: the user sees and keeps or changes them
 * for each swap), the board's relays and limits, and the update-check choice. Everything a swap depends on is copied into that swap's run.json when it is made;
 * a change here never changes a swap that exists.
 *
 * Strict like run.json: one JSON object, no BOM, at most 64 KB, no duplicate key at any depth, no unknown key, every value of the right kind. Node address rules are
 * runsettings' own (urlProblem); the Parano1d node is loopback only. The invite secret of the board is NOT here (it is sealed in the vault).
 *
 * The page never sees a node address with a path or a query (an API key may be in it) or the alert URL: `view()` shows `https://host/…` and `"set"`; `merge()` keeps a
 * stored value when the page sends back the shown text or leaves the key out.
 *
 * Board extras beyond the spec's list (the board host needs them): `board.profile`, `board.contract_version`, `board.pinned_htlc` ({ "<chain id>": "0x..." }).
 */

const fs = require("fs");
const path = require("path");
const { urlProblem, sameNodeUrl } = require("./runsettings");
const { noidAddressProblem, ethAddressProblem } = require("./walletrun");
const { decodePubkey, isOnEd25519Curve, isReservedSolanaPubkey } = require("./sol-invitation");
const { PROGRAM_PROFILES: PROFILES, PROFILES: TEST_PROFILES } = require("./swapform");
const NR = require("./noidremote");

/** Canonical 32-byte Base58 non-zero non-reserved on-curve Ed25519 Solana payout address check (zero external deps). Returns error text or null. */
function solAddressProblem(v) {
  if (typeof v !== "string" || v.length < 32 || v.length > 44) return "a canonical 32-byte Base58 Solana address";
  let bytes;
  try {
    bytes = decodePubkey(v);
  } catch {
    return "not a valid canonical 32-byte Base58 Solana address";
  }
  let nz = 0;
  for (let i = 0; i < 32; i++) nz |= bytes[i];
  if (nz === 0) return "the all-zero Solana address is refused";
  if (isReservedSolanaPubkey(v)) return "a reserved Solana program, sysvar, or mint address is refused";
  if (!isOnEd25519Curve(bytes)) return "an off-curve Solana address (PDA) cannot be used as a payout address";
  return null;
}

const FILE = "settings.json";
const CORE_ETH_PROFILES = Object.freeze(["sepolia", "rehearsal", "production"]);
const EXTRA_ETH_PROFILES = Object.freeze(Object.keys(PROFILES).filter((k) => !CORE_ETH_PROFILES.includes(k)));
// What each mainnet endpoint sees (shown beside the setting): this machine's IP address, the swap key's address, the contract, the lock id, the timing and, at the sweep, the payout address.
const PRODUCTION_ETH_RPC = "https://ethereum-rpc.publicnode.com";
const PRODUCTION_ETH_RPC2 = "https://mainnet.gateway.tenderly.co";
const LEGACY_PRODUCTION_ETH_RPCS = Object.freeze([
  Object.freeze({ rpc: "https://ethereum-rpc.publicnode.com", rpc2: "https://rpc.mevblocker.io" }),
]);
// Empirically live-verified distinct zero-key public HTTPS RPC pairs for the 5 deployed Multi-EVM mainnets
// (verified eth_chainId + latest + finalized + eth_getCode + eth_getLogs 1,000-5,000 blocks).
const EXTRA_ETH_MAINNET_RPCS = Object.freeze({
  base: Object.freeze({ rpc: "https://base-rpc.publicnode.com", rpc2: "https://base.gateway.tenderly.co" }),
  optimism: Object.freeze({ rpc: "https://mainnet.optimism.io", rpc2: "https://optimism-rpc.publicnode.com" }),
  arbitrum: Object.freeze({ rpc: "https://arb1.arbitrum.io/rpc", rpc2: "https://arbitrum.gateway.tenderly.co" }),
  polygon: Object.freeze({ rpc: "https://polygon-bor-rpc.publicnode.com", rpc2: "https://polygon.gateway.tenderly.co" }),
  bsc: Object.freeze({ rpc: "https://bsc-rpc.publicnode.com", rpc2: "https://bnb.gateway.tenderly.co" }),
});
// Earlier pre-launch default pairs that auto-migrate to EXTRA_ETH_MAINNET_RPCS in parseValid() without ever touching custom user RPCs.
const LEGACY_ETH_MAINNET_RPCS = Object.freeze({
  base: Object.freeze([
    Object.freeze({ rpc: "https://mainnet.base.org", rpc2: "https://base-rpc.publicnode.com" }),
  ]),
  arbitrum: Object.freeze([
    Object.freeze({ rpc: "https://arb1.arbitrum.io/rpc", rpc2: "https://arbitrum-one-rpc.publicnode.com" }),
  ]),
  polygon: Object.freeze([
    Object.freeze({ rpc: "https://polygon.drpc.org", rpc2: "https://polygon-bor-rpc.publicnode.com" }),
    Object.freeze({ rpc: "https://polygon-bor-rpc.publicnode.com", rpc2: "https://polygon.drpc.org" }),
  ]),
  bsc: Object.freeze([
    Object.freeze({ rpc: "https://bsc-dataseed.binance.org", rpc2: "https://bsc-rpc.publicnode.com" }),
  ]),
});
function defaultEthProfile(prof) {
  if (Object.prototype.hasOwnProperty.call(EXTRA_ETH_MAINNET_RPCS, prof)) {
    const d = EXTRA_ETH_MAINNET_RPCS[prof];
    return { rpc: d.rpc, rpc2: d.rpc2 };
  }
  return { rpc: null, rpc2: null };
}
const MAINNET_NODES_NOTE = "Each of the two mainnet endpoints sees this computer's IP address together with the swap key's address, the contract, the lock id, the timing and, at the sweep, your payout address.";
const MAX_BYTES = 64 * 1024;
const MAX_DEPTH = 8;
const UPDATE_CHECK = ["ask", "daily", "off"];

class ProgramSettingsError extends Error {
  constructor(message, problems = []) {
    super(message);
    this.name = "ProgramSettingsError";
    this.problems = problems;
  }
}

/** The settings a fresh installation has (no settings.json). */
function defaults() {
  const extraEth = {};
  for (const prof of EXTRA_ETH_PROFILES) extraEth[prof] = defaultEthProfile(prof);
  return {
    v: 1,
    noid_rpc: "http://127.0.0.1:9601",
    noid_rpc2: null,
    noid_rpc2_remote: false,
    // Parano1d source: "local" (the node of the Parano1d wallet app on this machine: the recommended default) or "remote" (an explicit opt-in: two independent public https:// nodes, no local sync;
    // the strict rules are noidremote.js's). The remote addresses are kept while the mode is local and never asked then. `noid_remote_ack` is the person's tick of the disclosure.
    noid_mode: "local",
    noid_remote_rpc: null,
    noid_remote_rpc2: null,
    noid_remote_ack: false,
    eth: {
      sepolia: { rpc: "https://ethereum-sepolia-rpc.publicnode.com", rpc2: "https://rpc.sepolia.ethpandaops.io" },
      rehearsal: { rpc: "http://127.0.0.1:8545", rpc2: null },
      // Ethereum mainnet (decision D4): two public endpoints from two operators, so the second-node rule holds without a single-node switch
      production: { rpc: PRODUCTION_ETH_RPC, rpc2: PRODUCTION_ETH_RPC2 },
      ...extraEth,
    },
    eth_rpc2_remote: false,
    rpc_timeout_s: 60,
    alert_url: null,
    noid_payout: null,
    eth_payout: null,
    eth_payout_profile: null,
    sol_payout: null,
    bob_noid: null,
    board: { relays: [], lead_blocks: 60, fund_k: null, reserve_wei: null, allow_public: false, allow_local_test: false, min_pow_bits: 0, profile: "sepolia", contract_version: "1", pinned_htlc: {} },
    update_check: "ask",
    limits_read_version: null,
    show_test_networks: false,
  };
}

const plain = (o) => o !== null && typeof o === "object" && !Array.isArray(o);
const isInt = (x) => typeof x === "number" && Number.isSafeInteger(x);

/** Throws ProgramSettingsError on the first thing a strict JSON reader refuses, and on a duplicate key at any depth. Returns the parsed value. */
function strictParse(text) {
  if (typeof text !== "string") throw new ProgramSettingsError("settings.json is refused: text expected");
  if (Buffer.byteLength(text, "utf8") > MAX_BYTES) throw new ProgramSettingsError(`settings.json is refused: larger than ${MAX_BYTES} bytes`);
  if (text.charCodeAt(0) === 0xfeff) throw new ProgramSettingsError("settings.json is refused: it starts with a byte order mark");
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ProgramSettingsError("settings.json is refused: it is not JSON");
  }
  // duplicate keys: JSON.parse keeps the last, so the text is scanned for repeated keys of one object
  let i = 0;
  const fail = (why) => {
    throw new ProgramSettingsError(`settings.json is refused: ${why}`);
  };
  const ws = () => {
    while (i < text.length && " \t\r\n".includes(text[i])) i++;
  };
  const str = () => {
    let out = "";
    i++;
    while (i < text.length && text[i] !== '"') {
      if (text[i] === "\\") {
        const n = text[i + 1] === "u" ? 6 : 2; // the whole escape is kept, so the key can be decoded
        out += text.slice(i, i + n);
        i += n;
      } else out += text[i++];
    }
    i++;
    return out;
  };
  const val = (depth) => {
    if (depth > MAX_DEPTH) fail("nested too deeply");
    ws();
    const c = text[i];
    if (c === "{") {
      i++;
      const keys = new Set();
      ws();
      if (text[i] === "}") return void i++;
      for (;;) {
        ws();
        // the keys are compared decoded: "eth_w\u0065i" is the same key as "eth_wei" (the text already parsed, so the raw string body is a valid JSON string body)
        const k = JSON.parse('"' + str() + '"');
        if (keys.has(k)) fail("a key appears twice");
        keys.add(k);
        ws();
        i++; // the colon
        val(depth + 1);
        ws();
        if (text[i] === ",") {
          i++;
          continue;
        }
        i++; // the closing brace
        return;
      }
    }
    if (c === "[") {
      i++;
      ws();
      if (text[i] === "]") return void i++;
      for (;;) {
        val(depth + 1);
        ws();
        if (text[i] === ",") {
          i++;
          continue;
        }
        i++;
        return;
      }
    }
    if (c === '"') return void str();
    while (i < text.length && !",}] \t\r\n".includes(text[i])) i++;
  };
  val(0);
  return value;
}

/** Problems of a settings object, as { "path.to.key": text }. An empty object means valid. Messages name the key and the rule, never a value. */
function validate(o) {
  const errs = {};
  const bad = (k, why) => {
    if (!(k in errs)) errs[k] = why;
  };
  if (!plain(o)) return { "": "the settings are not an object" };
  const allowed = ["v", "noid_rpc", "noid_rpc2", "noid_rpc2_remote", "noid_mode", "noid_remote_rpc", "noid_remote_rpc2", "noid_remote_ack", "eth", "eth_rpc2_remote", "rpc_timeout_s", "alert_url", "noid_payout", "eth_payout", "eth_payout_profile", "sol_payout", "bob_noid", "board", "update_check", "limits_read_version", "show_test_networks"];
  const optional = new Set(["sol_payout", "show_test_networks"]);
  for (const k of Object.keys(o)) if (!allowed.includes(k)) bad(k, "not a setting of this version");
  for (const k of allowed) if (!optional.has(k) && !Object.prototype.hasOwnProperty.call(o, k)) bad(k, "missing");
  if (Object.keys(errs).length) return errs;
  if (o.v !== 1) bad("v", "must be 1");
  const url = (k, v, { nullable, httpsOnly = false, loopback = false }) => {
    if (v === null) return nullable ? undefined : bad(k, "required");
    let why = urlProblem(v, { httpsOnly });
    if (!why && loopback && !/^http:\/\//.test(v)) why = "an http:// address on this machine";
    // written as one of this machine's own addresses, as the program's node check requires: a name such as localhost goes through the hosts file
    if (!why && loopback && !/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(v)) why = "an address on this machine, written as 127.0.0.1 or [::1]";
    if (why) bad(k, why);
  };
  url("noid_rpc", o.noid_rpc, { nullable: false, loopback: true });
  url("noid_rpc2", o.noid_rpc2, { nullable: true });
  if (typeof o.noid_rpc2_remote !== "boolean") bad("noid_rpc2_remote", "true or false");
  else if (o.noid_rpc2_remote && o.noid_rpc2 === null) bad("noid_rpc2_remote", "true only with a second node");
  if (typeof o.eth_rpc2_remote !== "boolean") bad("eth_rpc2_remote", "true or false");
  // Remote Parano1d mode (explicit opt-in). The stored addresses must always be well formed (so a later switch cannot meet a bad one); the mode needs the whole set.
  if (o.noid_mode !== "local" && o.noid_mode !== "remote") bad("noid_mode", "local or remote");
  for (const k of ["noid_remote_rpc", "noid_remote_rpc2"]) {
    if (o[k] === null) continue;
    const why = NR.remoteUrlProblem(o[k]);
    if (why) bad(k, why);
  }
  if (typeof o.noid_remote_ack !== "boolean") bad("noid_remote_ack", "true or false");
  if (o.noid_mode === "remote") {
    const pair = NR.pairProblem(o.noid_remote_rpc, o.noid_remote_rpc2);
    if (pair) bad(pair.key === "first" ? "noid_remote_rpc" : "noid_remote_rpc2", pair.why);
    if (o.noid_remote_ack !== true) bad("noid_remote_ack", "tick the notice: two public nodes see your IP address and your swap queries, and if they work together they can lie about the chain");
  }
  if (!plain(o.eth)) bad("eth", "an object with sepolia, rehearsal and production");
  else {
    for (const k of Object.keys(o.eth)) if (!Object.prototype.hasOwnProperty.call(PROFILES, k)) bad(`eth.${k}`, "not a profile");
    for (const prof of CORE_ETH_PROFILES) {
      const e = o.eth[prof];
      if (!plain(e)) {
        bad(`eth.${prof}`, "an object with rpc and rpc2");
        continue;
      }
      for (const k of Object.keys(e)) if (k !== "rpc" && k !== "rpc2") bad(`eth.${prof}.${k}`, "not a setting of this version");
      url(`eth.${prof}.rpc`, e.rpc === undefined ? null : e.rpc, { nullable: false });
      url(`eth.${prof}.rpc2`, e.rpc2 === undefined ? null : e.rpc2, { nullable: true });
      if (sameNodeUrl(e.rpc, e.rpc2)) bad(`eth.${prof}.rpc2`, "must be a different node from rpc");
    }
    for (const prof of EXTRA_ETH_PROFILES) {
      if (!Object.prototype.hasOwnProperty.call(o.eth, prof)) continue;
      const e = o.eth[prof];
      if (!plain(e)) {
        bad(`eth.${prof}`, "an object with rpc and rpc2");
        continue;
      }
      for (const k of Object.keys(e)) if (k !== "rpc" && k !== "rpc2") bad(`eth.${prof}.${k}`, "not a setting of this version");
      if (!Object.prototype.hasOwnProperty.call(e, "rpc")) bad(`eth.${prof}.rpc`, "missing");
      else url(`eth.${prof}.rpc`, e.rpc, { nullable: true });
      if (!Object.prototype.hasOwnProperty.call(e, "rpc2")) bad(`eth.${prof}.rpc2`, "missing");
      else url(`eth.${prof}.rpc2`, e.rpc2, { nullable: true });
      if (e.rpc !== null && sameNodeUrl(e.rpc, e.rpc2)) bad(`eth.${prof}.rpc2`, "must be a different node from rpc");
    }
    if (o.eth_rpc2_remote === true && !Object.values(o.eth).some((e) => plain(e) && e.rpc2)) bad("eth_rpc2_remote", "true only with a second node");
  }
  if (!isInt(o.rpc_timeout_s) || o.rpc_timeout_s < 1 || o.rpc_timeout_s > 600) bad("rpc_timeout_s", "a whole number from 1 to 600");
  url("alert_url", o.alert_url, { nullable: true, httpsOnly: true });
  const addr = (k, v, kind) => {
    if (v === null) return;
    if (typeof v !== "string") return bad(k, "text or null expected");
    const why = kind === "eth" ? ethAddressProblem(v) : kind === "sol" ? solAddressProblem(v) : noidAddressProblem(v);
    if (why) bad(k, why);
  };
  addr("noid_payout", o.noid_payout, "noid");
  addr("eth_payout", o.eth_payout, "eth");
  if (Object.prototype.hasOwnProperty.call(o, "sol_payout")) addr("sol_payout", o.sol_payout, "sol");
  addr("bob_noid", o.bob_noid, "noid");
  // the network the saved Ethereum address was used on (R23-1): null is "not known", which on Ethereum mainnet means the address is never filled in by itself
  if (o.eth_payout_profile !== null && !(typeof o.eth_payout_profile === "string" && Object.prototype.hasOwnProperty.call(PROFILES, o.eth_payout_profile))) bad("eth_payout_profile", `one of ${Object.keys(PROFILES).join(", ")}, or null`);
  // R6: the program version whose "Limits and risks" card the person has read (page sequencing only: nothing checks it)
  if (o.limits_read_version !== null && (typeof o.limits_read_version !== "string" || !/^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$/.test(o.limits_read_version))) bad("limits_read_version", "a version like 0.1.5, or null");
  if (!UPDATE_CHECK.includes(o.update_check)) bad("update_check", `one of ${UPDATE_CHECK.join(", ")}`);
  // v0.8.0 soak decision D4: the release shows mainnet only unless the person turns the test networks on (Settings, Advanced)
  if (Object.prototype.hasOwnProperty.call(o, "show_test_networks") && typeof o.show_test_networks !== "boolean") bad("show_test_networks", "true or false");
  const b = o.board;
  if (!plain(b)) bad("board", "an object");
  else {
    const bk = ["relays", "lead_blocks", "fund_k", "reserve_wei", "allow_public", "allow_local_test", "min_pow_bits", "profile", "contract_version", "pinned_htlc"];
    for (const k of Object.keys(b)) if (!bk.includes(k)) bad(`board.${k}`, "not a setting of this version");
    for (const k of bk) if (!Object.prototype.hasOwnProperty.call(b, k)) bad(`board.${k}`, "missing");
    if (!Object.keys(errs).some((k) => k.startsWith("board."))) {
      if (!Array.isArray(b.relays) || b.relays.length > 5 || b.relays.some((r) => typeof r !== "string" || r.length > 300 || /[\s\x00-\x1f]/.test(r))) bad("board.relays", "a list of at most five relay addresses (wss://...)");
      if (!isInt(b.lead_blocks) || b.lead_blocks < 10 || b.lead_blocks > 200) bad("board.lead_blocks", "a whole number from 10 to 200");
      if (b.fund_k !== null && (!isInt(b.fund_k) || b.fund_k < 1 || b.fund_k > 200)) bad("board.fund_k", "a whole number from 1 to 200, or null");
      if (b.reserve_wei !== null && (typeof b.reserve_wei !== "string" || !/^[0-9]{1,30}$/.test(b.reserve_wei))) bad("board.reserve_wei", "whole wei as text, or null");
      if (typeof b.allow_public !== "boolean") bad("board.allow_public", "true or false");
      if (typeof b.allow_local_test !== "boolean") bad("board.allow_local_test", "true or false");
      if (!isInt(b.min_pow_bits) || b.min_pow_bits < 0 || b.min_pow_bits > 24) bad("board.min_pow_bits", "a whole number from 0 to 24");
      if (!Object.prototype.hasOwnProperty.call(TEST_PROFILES, b.profile)) bad("board.profile", `one of ${Object.keys(TEST_PROFILES).join(", ")} (the board does not run on Ethereum mainnet)`);
      if (b.contract_version !== "1" && b.contract_version !== "2") bad("board.contract_version", "1 or 2");
      if (!plain(b.pinned_htlc)) bad("board.pinned_htlc", "an object { chain id: address }");
      else for (const [k, v] of Object.entries(b.pinned_htlc)) if (!/^[0-9]{1,12}$/.test(k) || typeof v !== "string" || ethAddressProblem(v)) bad("board.pinned_htlc", "chain ids with an Ethereum address each");
    }
  }
  return errs;
}

/** Text to the validated settings object; throws ProgramSettingsError. A settings.json written before mainnet opened has no eth.production: the default endpoints are filled in (nothing else changes). */
function parseValid(text) {
  const o = strictParse(text);
  // a settings.json written before the limits card has no `limits_read_version`: it means "not read yet"
  if (plain(o) && !Object.prototype.hasOwnProperty.call(o, "limits_read_version")) o.limits_read_version = null;
  // a settings.json written before R23-1 has no `eth_payout_profile`: the network of the saved address is not known
  if (plain(o) && !Object.prototype.hasOwnProperty.call(o, "eth_payout_profile")) o.eth_payout_profile = null;
  // a settings.json written before v0.5.0 Track 3 has no `sol_payout`: null means not saved yet
  if (plain(o) && !Object.prototype.hasOwnProperty.call(o, "sol_payout")) o.sol_payout = null;
  // a settings.json written before remote Parano1d mode has none of its keys: it means the local node, as before
  if (plain(o) && !Object.prototype.hasOwnProperty.call(o, "noid_mode")) o.noid_mode = "local";
  if (plain(o) && !Object.prototype.hasOwnProperty.call(o, "noid_remote_rpc")) o.noid_remote_rpc = null;
  if (plain(o) && !Object.prototype.hasOwnProperty.call(o, "noid_remote_rpc2")) o.noid_remote_rpc2 = null;
  if (plain(o) && !Object.prototype.hasOwnProperty.call(o, "noid_remote_ack")) o.noid_remote_ack = false;
  if (plain(o) && plain(o.eth) && !Object.prototype.hasOwnProperty.call(o.eth, "production")) o.eth.production = { rpc: PRODUCTION_ETH_RPC, rpc2: PRODUCTION_ETH_RPC2 };
  else if (
    plain(o) &&
    plain(o.eth) &&
    plain(o.eth.production) &&
    LEGACY_PRODUCTION_ETH_RPCS.some((pair) => o.eth.production.rpc === pair.rpc && o.eth.production.rpc2 === pair.rpc2)
  ) {
    o.eth.production = { rpc: PRODUCTION_ETH_RPC, rpc2: PRODUCTION_ETH_RPC2 };
  }
  if (plain(o) && plain(o.eth)) {
    for (const prof of EXTRA_ETH_PROFILES) {
      if (!Object.prototype.hasOwnProperty.call(o.eth, prof)) {
        o.eth[prof] = defaultEthProfile(prof);
      } else if (
        Object.prototype.hasOwnProperty.call(EXTRA_ETH_MAINNET_RPCS, prof) &&
        plain(o.eth[prof]) &&
        o.eth[prof].rpc === null &&
        o.eth[prof].rpc2 === null
      ) {
        // Legacy pre-pinning settings.json stored { rpc: null, rpc2: null } for undeployed EVM mainnets: backfill live-tested dual public HTTPS defaults.
        o.eth[prof] = defaultEthProfile(prof);
      } else if (
        Object.prototype.hasOwnProperty.call(LEGACY_ETH_MAINNET_RPCS, prof) &&
        plain(o.eth[prof]) &&
        LEGACY_ETH_MAINNET_RPCS[prof].some((pair) => o.eth[prof].rpc === pair.rpc && o.eth[prof].rpc2 === pair.rpc2)
      ) {
        // Auto-migrate earlier pre-launch default RPC pairs to live-verified dual HTTPS defaults while never touching custom user RPCs.
        o.eth[prof] = defaultEthProfile(prof);
      }
    }
  }
  const errs = validate(o);
  const keys = Object.keys(errs);
  if (keys.length) throw new ProgramSettingsError(`settings.json is refused: ${keys.slice(0, 4).map((k) => `${k || "settings"}: ${errs[k]}`).join("; ")}${keys.length > 4 ? `; and ${keys.length - 4} more` : ""}`, keys.map((k) => ({ key: k, why: errs[k] })));
  return o;
}

/**
 * The settings of the data folder: the defaults when there is no settings.json; throws ProgramSettingsError for a file that is a link, not a plain file, too large,
 * not UTF-8 or that fails the schema (the program then refuses to make a swap: a wrong node address must not be guessed around).
 */
function load(dataDir) {
  const file = path.join(dataDir, FILE);
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (e) {
    if (e && e.code === "ENOENT") return defaults();
    throw new ProgramSettingsError("settings.json cannot be read");
  }
  if (st.isSymbolicLink() || !st.isFile()) throw new ProgramSettingsError("settings.json is refused: it is not a plain file");
  if (st.size > MAX_BYTES) throw new ProgramSettingsError(`settings.json is refused: larger than ${MAX_BYTES} bytes`);
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file));
  } catch {
    throw new ProgramSettingsError("settings.json is refused: it cannot be read as UTF-8 text");
  }
  return parseValid(text);
}

/** `{ ok, settings, why }`: load() without the throw (the defaults stand in when the file is bad, with ok false). */
function loadSafe(dataDir) {
  try {
    return { ok: true, settings: load(dataDir), why: null };
  } catch (e) {
    return { ok: false, settings: defaults(), why: e instanceof ProgramSettingsError ? e.message : "settings.json cannot be read" };
  }
}

/**
 * A settings.json that does not pass the schema is about to be replaced by a save made over the defaults: its bytes are copied to settings.json.broken-STAMP first (mode 0600,
 * never overwritten). A good file, a missing file and a file that is not a plain file (a rename replaces the link itself, never what it points at) need no copy.
 * When the copy cannot be made the save is refused: the person's file must not be lost without a trace.
 */
function keepBrokenCopy(target) {
  let st;
  try {
    st = fs.lstatSync(target);
  } catch (e) {
    if (e && e.code === "ENOENT") return;
    throw new ProgramSettingsError("settings.json cannot be read, so no copy of it was kept; nothing was saved");
  }
  if (!st.isFile()) return;
  try {
    if (st.size <= MAX_BYTES) {
      parseValid(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(target)));
      return;
    }
  } catch {
    /* not valid: keep a copy below */
  }
  const stamp = Date.now().toString(36);
  for (let n = 0; n < 50; n++) {
    const copy = `${target}.broken-${stamp}${n ? `-${n}` : ""}`;
    try {
      fs.copyFileSync(target, copy, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(copy, 0o600);
      return;
    } catch (e) {
      if (e && e.code === "EEXIST") continue; // another copy of this millisecond: the next name
      break;
    }
  }
  throw new ProgramSettingsError("settings.json is not valid and a copy of it could not be kept; nothing was saved");
}

/** Writes settings.json (validated first) through a temporary file and a rename, mode 0600. A file that is not valid is kept as settings.json.broken-STAMP first. */
function save(dataDir, settings) {
  const errs = validate(settings);
  if (Object.keys(errs).length) throw new ProgramSettingsError("the settings are not valid", Object.keys(errs).map((k) => ({ key: k, why: errs[k] })));
  const target = path.join(dataDir, FILE);
  const tmp = `${target}.tmp-${process.pid}-${Date.now().toString(36)}`;
  const text = `${JSON.stringify(settings, null, 2)}\n`;
  keepBrokenCopy(target);
  try {
    fs.writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* not made */
    }
    throw new ProgramSettingsError(`settings.json cannot be written (${(e && e.code) || "error"})`);
  }
}

// ---- what the page sees

/** `https://host[:port]/…` for a node address that has a path, a query or a fragment (an API key may be in it); the address itself when it has none; null for null. */
function redactUrl(u) {
  if (u === null || u === undefined) return null;
  const m = /^(https?:\/\/[^/?#]*)([/?#].*)?$/.exec(String(u));
  if (!m) return "…";
  const rest = m[2] || "";
  return rest === "" || rest === "/" ? m[1] : `${m[1]}/…`;
}

/** The settings as the page may see them: node addresses redacted, the alert URL as "set" or null. */
function view(s) {
  const eth = {};
  for (const p of Object.keys(s.eth)) eth[p] = { rpc: redactUrl(s.eth[p].rpc), rpc2: redactUrl(s.eth[p].rpc2) };
  return { ...JSON.parse(JSON.stringify(s)), noid_rpc: redactUrl(s.noid_rpc), noid_rpc2: redactUrl(s.noid_rpc2), noid_remote_rpc: redactUrl(s.noid_remote_rpc), noid_remote_rpc2: redactUrl(s.noid_remote_rpc2), eth, alert_url: s.alert_url ? "set" : null };
}

/**
 * The stored settings with the page's changes applied. A node address (or the alert URL) that the page sends back as the text `view` showed (or leaves out) keeps the stored
 * value; any other value replaces it (null clears). Returns the merged object (not validated: the caller validates and saves). Keys the page cannot know are the caller's problem.
 */
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);
/** True when any key, at any depth, names an object's prototype (fail closed above depth 8). */
function hasReservedKey(o, depth = 0) {
  if (!o || typeof o !== "object") return false;
  if (depth > 8) return true;
  for (const k of Object.keys(o)) if (RESERVED.has(k) || hasReservedKey(o[k], depth + 1)) return true;
  return false;
}

function merge(stored, patch) {
  // second barrier behind the request parser: a reserved key would let the loops below write into Object.prototype
  if (hasReservedKey(patch)) throw new ProgramSettingsError("the settings name a reserved key (__proto__, constructor or prototype); nothing was changed");
  const out = JSON.parse(JSON.stringify(stored));
  const keepUrl = (old, v) => v === undefined || (typeof v === "string" && v === redactUrl(old) && old !== null && v !== old) || (old === null && v === null) ? old : v;
  const p = plain(patch) ? patch : {};
  for (const k of Object.keys(p)) {
    if (k === "eth" && plain(p.eth)) {
      for (const prof of Object.keys(p.eth)) {
        if (!plain(out.eth[prof]) || !plain(p.eth[prof])) {
          out.eth[prof] = p.eth[prof];
          continue;
        }
        for (const f of Object.keys(p.eth[prof])) out.eth[prof][f] = f === "rpc" || f === "rpc2" ? keepUrl(out.eth[prof][f], p.eth[prof][f]) : p.eth[prof][f];
      }
    } else if (k === "board" && plain(p.board)) out.board = { ...out.board, ...p.board };
    else if (k === "noid_rpc" || k === "noid_rpc2" || k === "noid_remote_rpc" || k === "noid_remote_rpc2") out[k] = keepUrl(out[k], p[k]);
    else if (k === "alert_url") out.alert_url = p.alert_url === "set" ? out.alert_url : p.alert_url;
    else if (k === "eth_payout_profile") continue; // set only with the address it belongs to (below, and by the swap that remembers it), never by the page
    else out[k] = p[k];
  }
  // a changed Ethereum address typed in the settings has no known network: it is not filled in by itself on mainnet
  if (Object.prototype.hasOwnProperty.call(p, "eth_payout") && p.eth_payout !== stored.eth_payout) out.eth_payout_profile = null;
  return out;
}

/**
 * The Parano1d node settings a NEW swap copies into its run.json. Local mode (the default, and any settings written before remote mode): `noid_rpc`, `noid_rpc2` and `noid_rpc2_remote`
 * exactly as stored. Remote mode: the two public https:// nodes, declared remote (the single-node switch never applies; see swapset.validateForm). A remote setup that fails the pair
 * rule yields null: the caller refuses, it never falls back to the local node (or to one remote node) behind the person's back.
 */
function effectiveNoid(s) {
  if (!s || s.noid_mode !== "remote") return { noid_rpc: s.noid_rpc, noid_rpc2: s.noid_rpc2, noid_rpc2_remote: s.noid_rpc2_remote, remote: false };
  if (NR.pairProblem(s.noid_remote_rpc, s.noid_remote_rpc2) || s.noid_remote_ack !== true) return null;
  return { noid_rpc: s.noid_remote_rpc, noid_rpc2: s.noid_remote_rpc2, noid_rpc2_remote: true, remote: true };
}

module.exports = { effectiveNoid, REMOTE_NODES_NOTE: NR.REMOTE_NODES_NOTE, PRODUCTION_ETH_RPC, PRODUCTION_ETH_RPC2, EXTRA_ETH_MAINNET_RPCS, MAINNET_NODES_NOTE, FILE, ProgramSettingsError, solAddressProblem, defaults, validate, parseValid, strictParse, load, loadSafe, save, view, merge, redactUrl };
