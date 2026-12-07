"use strict";
/*
 * Node check (build spec 7.10, I4). Read-only calls only; no URL, host or error text goes into the status.
 *
 * Parano1d: `paranoid_blockCount` (the tip height) and `paranoid_getBlockHeader [height]` (the same two methods swap-cli's watcher
 * calls; the header carries `hash` and `timestamp`). `noid_rpc` must be loopback.
 * Ethereum: `eth_chainId` and `eth_getBlockByNumber ["latest", false]` on every configured endpoint of the profiles in use.
 *
 * The same latest-block read also gives Ethereum's base fee: `eth.fees[profile] = { base_fee_wei, block, at, profile }` for each profile read and
 * `eth.fee`, the one the page shows (display only, never an input of a step; the steps keep their own fee reads). `base_fee_wei` is a decimal string, `block`
 * the block number, `at` the time of the read in milliseconds. A node that is behind, on another chain or silent adds none; the last good one is kept with its
 * old `at`, so the reader can tell it is stale. `fee` is null until a profile has been read.
 *
 * The Ethereum MAINNET endpoints are asked only while the person has a reason (L4): a run of the runs folder whose run.json says profile production, or the page asked for the
 * production fee within the last ten minutes (`wantMainnet()`, from `GET /api/program?want=mainnet-fee`, which the new-swap form sends while its profile is mainnet). Otherwise
 * nothing is sent to the two mainnet operators and `status().eth.production` is `{ state: "idle" }`; the other profiles' checks are unchanged, and the overall `eth.state` is
 * then the worst of the profiles that WERE read (one mainnet endpoint down no longer turns the chip of a person who only swaps on Sepolia). When they are asked,
 * `eth.production = { state, endpoints, chain_id }` is the worst state of the production endpoints, and the overall `eth.state` includes them as before.
 *
 * `post(url, body, {timeoutMs}) -> Promise<object>` returns the parsed JSON-RPC answer (`{result}` or `{error}`) and throws on a
 * transport failure; an error with `kind === "refused"` means the connection was refused. `httpPost` below is the real one.
 */

const CHAIN_IDS = Object.freeze({
  sepolia: 11155111,
  rehearsal: 31337,
  production: 1,
  base: 8453,
  "base-sepolia": 84532,
  optimism: 10,
  "optimism-sepolia": 11155420,
  arbitrum: 42161,
  "arbitrum-sepolia": 421614,
  polygon: 137,
  "polygon-amoy": 80002,
  bsc: 56,
  "bsc-testnet": 97,
});
const MAINNET_PROFILES = Object.freeze(["production", "base", "optimism", "arbitrum", "polygon", "bsc"]);
const MAINNET_PROFILE_SET = new Set(MAINNET_PROFILES);
const LEGACY_GAS_PROFILES = new Set(["bsc", "bsc-testnet"]);
const NOID_BEHIND_S = 600;
const ETH_BEHIND_S = 120;
const REQUEST_TIMEOUT_MS = 8000;
const MAINNET_WANTED_MS = 10 * 60 * 1000; // how long a page's ask for the production fee keeps the mainnet endpoints in the check
const RUN_JSON_PROFILE = /"profile"\s*:\s*"(production|base|optimism|arbitrum|polygon|bsc)"/;

// Pinned Solana genesis hashes (matching sol/src/codec.js byte-for-byte) and defaults when active Solana swaps exist.
const SOL_MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const SOL_DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const SOL_GENESIS_HASHES = Object.freeze({
  mainnet: SOL_MAINNET_GENESIS,
  devnet: SOL_DEVNET_GENESIS,
});
const SOL_DEFAULT_RPCS = Object.freeze({
  mainnet: Object.freeze(["https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com"]),
  devnet: Object.freeze(["https://api.devnet.solana.com"]),
});
const SOL_BASE58_HASH_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SOL_TERMINAL_PHASES = new Set(["settled", "refunded", "aborted", "lost"]);
const MAX_SOL_RPCS = 4;

/**
 * The pinned Parano1d chain checkpoint { height, hash }: the block at height 279,370 (the v2.1 activation height), as
 * `paranoid_getBlockHeader` returns it. Read read-only from a mainnet node long after the block was final, where the header
 * at 279,371 names it as its previous block. A second node's read is still to be done (at the first two-machine run).
 * With it a node on another chain reports `wrong_chain`; with a null checkpoint a reachable, synced node reports `ok` and
 * `chain_checked: false`.
 */
const CHECKPOINT = Object.freeze({ height: 279370, hash: "a7768d60f66e1d62cab08351a0ec38b7bf6df5554129e59574d566b727a7c654" });

/** The node's address must be written as one of this machine's own addresses; a name such as localhost is resolved through the hosts file and is not accepted. */
function isLoopback(url) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h === "127.0.0.1" || h === "[::1]" || h === "::1";
  } catch {
    return false;
  }
}

/** Remote RPC URLs must use HTTPS; plain HTTP is permitted only on literal loopback addresses (127.0.0.1 / [::1]). */
function isSafeRpcUrl(url) {
  if (typeof url !== "string" || url.length === 0 || url.length > 2048) return false;
  if (/[\x00-\x1f\x7f\s]/.test(url)) return false;
  try {
    const u = new URL(url);
    if (!u.hostname) return false;
    if (u.username || u.password) return false;
    if (u.protocol === "https:") return true;
    if (u.protocol === "http:") return isLoopback(url);
    return false;
  } catch {
    return false;
  }
}

function normalizeSolCluster(v) {
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase();
  if (s === "mainnet" || s === "mainnet-beta" || s === "sol-mainnet") return "mainnet";
  if (s === "devnet" || s === "sol-devnet") return "devnet";
  if (s === "rehearsal" || s === "localnet" || s === "sol-rehearsal" || s === "sol-localnet") return "rehearsal";
  return null;
}

/**
 * Scan `<dataDir>/sol` non-recursively for any active (non-terminal) `.sol.json` swap.
 * Skips dotfiles, symlinks, and oversized files; never throws.
 */
function detectActiveSolanaSwap(solDir, fsApi) {
  const none = { active: false, cluster: null, profile: null };
  if (typeof solDir !== "string" || !solDir) return none;
  try {
    const api = fsApi || require("fs");
    const path = require("path");
    const dirSt = api.lstatSync(solDir);
    if (!dirSt || !dirSt.isDirectory() || (typeof dirSt.isSymbolicLink === "function" && dirSt.isSymbolicLink())) return none;
    const names = api.readdirSync(solDir);
    let best = null;
    const rank = { mainnet: 3, devnet: 2, rehearsal: 1 };
    let n = 0;
    for (const name of names) {
      if (name.startsWith(".") || !name.endsWith(".sol.json")) continue;
      if (++n > 500) break;
      try {
        const file = path.join(solDir, name);
        const st = api.lstatSync(file);
        if ((typeof st.isSymbolicLink === "function" && st.isSymbolicLink()) || !st.isFile() || st.size > 1024 * 1024) continue;
        const raw = JSON.parse(api.readFileSync(file, "utf8"));
        if (!raw || typeof raw !== "object" || raw.version !== 1 || raw.chain !== "solana") continue;
        if (typeof raw.phase !== "string" || SOL_TERMINAL_PHASES.has(raw.phase)) continue;
        const profile = raw.public && raw.public.sol && typeof raw.public.sol.profile === "string" ? raw.public.sol.profile : null;
        const cluster = normalizeSolCluster(profile);
        if (!best || (rank[cluster] || 0) > (rank[best.cluster] || 0)) {
          best = { active: true, cluster, profile };
          if (best.cluster === "mainnet") break;
        }
      } catch {
        /* skip unreadable or malformed swap file */
      }
    }
    return best || none;
  } catch {
    return none;
  }
}

/**
 * Return the Set of mainnet EVM profiles present in active run folders under `runsDir`.
 * A plain look at each run.json's text (a file that fails the schema and names a mainnet profile still counts: the check errs toward asking).
 * Never throws; a folder that cannot be read returns an empty Set. Dot-names (ended runs) and anything that is not a folder with a small run.json are skipped.
 */
function activeMainnetProfiles(runsDir, fsApi) {
  const found = new Set();
  try {
    const api = fsApi || require("fs");
    const path = require("path");
    let n = 0;
    for (const name of api.readdirSync(runsDir)) {
      if (name.startsWith(".")) continue;
      if (++n > 500) break;
      try {
        const file = path.join(runsDir, name, "run.json");
        const st = api.statSync(file);
        if (!st.isFile() || st.size > 64 * 1024) continue;
        const m = RUN_JSON_PROFILE.exec(api.readFileSync(file, "utf8"));
        if (m && MAINNET_PROFILE_SET.has(m[1])) found.add(m[1]);
      } catch {
        /* not a run folder with a run.json */
      }
    }
  } catch {
    /* no runs folder: empty */
  }
  return found;
}

/**
 * Does any run of the runs folder say a mainnet EVM profile? Never throws.
 */
function hasProductionRun(runsDir, fsApi) {
  return activeMainnetProfiles(runsDir, fsApi).size > 0;
}

function num(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^\d+$/.test(v)) return Number(v);
  if (typeof v === "string" && /^0x[0-9a-fA-F]+$/.test(v)) return Number(BigInt(v));
  return null;
}

function unwrapSettings(x) {
  if (x && typeof x === "object" && x.settings && typeof x.settings === "object") return x.settings;
  return x && typeof x === "object" ? x : {};
}

async function rpc(post, url, method, params) {
  const answer = await post(url, { jsonrpc: "2.0", id: 1, method, params }, { timeoutMs: REQUEST_TIMEOUT_MS });
  if (!answer || typeof answer !== "object" || answer.error || !("result" in answer)) {
    const e = new Error("rpc answer");
    e.kind = "remote";
    throw e;
  }
  return answer.result;
}

async function checkNoid({ post, now, noidRpc, checkpoint }) {
  const out = { state: "error", tip: null, chain_checked: false, checked_at: null };
  if (typeof noidRpc !== "string" || !isLoopback(noidRpc)) return out;
  try {
    const tip = num(await rpc(post, noidRpc, "paranoid_blockCount", []));
    if (tip === null) return out;
    out.tip = tip;
    const header = await rpc(post, noidRpc, "paranoid_getBlockHeader", [tip]);
    const ts = header && typeof header === "object" ? num(header.timestamp) : null;
    if (ts === null) return out;
    if (checkpoint && Number.isSafeInteger(checkpoint.height) && typeof checkpoint.hash === "string") {
      if (tip < checkpoint.height) {
        out.state = "behind";
        return out;
      }
      const h = await rpc(post, noidRpc, "paranoid_getBlockHeader", [checkpoint.height]);
      const got = h && typeof h === "object" && typeof h.hash === "string" ? h.hash.toLowerCase().replace(/^0x/, "") : null;
      if (got === null) return out;
      if (got !== checkpoint.hash.toLowerCase().replace(/^0x/, "")) {
        out.state = "wrong_chain";
        return out;
      }
      out.chain_checked = true;
    }
    out.state = Math.floor(now() / 1000) - ts > NOID_BEHIND_S ? "behind" : "ok";
    return out;
  } catch (e) {
    out.state = e && e.kind === "refused" ? "not_running" : "error";
    return out;
  }
}

const HEX_QTY = /^0x[0-9a-fA-F]{1,32}$/;

/** The base fee of a block object as a decimal string, or null (a chain before the London fork, a missing or odd field). */
function baseFeeOf(block) {
  const v = block && typeof block === "object" ? block.baseFeePerGas : null;
  if (typeof v !== "string" || !HEX_QTY.test(v)) return null;
  return BigInt(v).toString(10);
}

async function checkEthEndpoint({ post, now, url, chainId, checkAge, profile }) {
  try {
    const id = num(await rpc(post, url, "eth_chainId", []));
    if (id === null) return { state: "error", chain_id: null };
    if (id !== chainId) return { state: "wrong_chain", chain_id: id };
    if (checkAge) {
      const block = await rpc(post, url, "eth_getBlockByNumber", ["latest", false]);
      const ts = block && typeof block === "object" ? num(block.timestamp) : null;
      if (ts === null) return { state: "error", chain_id: id };
      if (Math.floor(now() / 1000) - ts > ETH_BEHIND_S) return { state: "behind", chain_id: id };
      let base = baseFeeOf(block);
      // BSC / legacy-gas EVM chains have baseFeePerGas === 0 or omitted: fall back cleanly to eth_gasPrice.
      if ((base === null || base === "0") && LEGACY_GAS_PROFILES.has(profile)) {
        try {
          const gp = await rpc(post, url, "eth_gasPrice", []);
          if (typeof gp === "string" && HEX_QTY.test(gp)) base = BigInt(gp).toString(10);
        } catch {
          base = null;
        }
      }
      const number = num(block.number);
      return { state: "ok", chain_id: id, fee: base !== null && number !== null ? { base_fee_wei: base, block: number } : null };
    }
    return { state: "ok", chain_id: id };
  } catch (e) {
    return { state: e && (e.kind === "refused" || e.kind === "transport") ? "unreachable" : "error", chain_id: null };
  }
}

const ETH_RANK = ["ok", "behind", "wrong_chain", "error", "unreachable"];

function worstOf(results) {
  let worst = "ok";
  for (const r of results) if (ETH_RANK.indexOf(r.state) > ETH_RANK.indexOf(worst)) worst = r.state;
  return worst;
}

async function checkEth({ post, now, settings, profiles }) {
  const eth = settings && typeof settings.eth === "object" && settings.eth ? settings.eth : {};
  const tasks = [];
  for (const profile of profiles) {
    const chainId = CHAIN_IDS[profile];
    const p = eth[profile];
    if (!chainId || !p || typeof p !== "object") continue;
    const urls = [p.rpc, p.rpc2].filter((u) => typeof u === "string" && u);
    if (!urls.length) continue;
    tasks.push({ profile, chainId, urls });
  }
  const perProfile = await Promise.all(
    tasks.map(async ({ profile, chainId, urls }) => {
      // A local rehearsal chain only makes a block when something is sent, so its block age says nothing.
      const mine = await Promise.all(
        urls.map((url) => checkEthEndpoint({ post, now, url, chainId, checkAge: profile !== "rehearsal", profile })),
      );
      return { profile, mine };
    }),
  );
  const results = [];
  const fees = {};
  const byProfile = {};
  let endpoints = 0;
  for (const { profile, mine } of perProfile) {
    endpoints += mine.length;
    for (const r of mine) {
      results.push(r);
      // the newest block of the profile's endpoints that answered well
      if (r.fee && (!fees[profile] || r.fee.block > fees[profile].block)) fees[profile] = r.fee;
    }
    if (mine.length) byProfile[profile] = { state: worstOf(mine), endpoints: mine.length, chain_id: (mine.find((r) => r.chain_id !== null) || { chain_id: null }).chain_id };
  }
  if (!results.length) return { state: "unreachable", chain_id: null, endpoints, fees, by_profile: byProfile };
  const withId = results.find((r) => r.chain_id !== null);
  return { state: worstOf(results), chain_id: withId ? withId.chain_id : null, endpoints, fees, by_profile: byProfile };
}

function collectRpcStrings(list) {
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_SOL_RPCS) break;
  }
  return out;
}

function readSolProfileRpcs(obj, cluster) {
  if (!obj || typeof obj !== "object") return [];
  const keys = cluster === "mainnet"
    ? ["mainnet", "sol-mainnet", "mainnet-beta"]
    : cluster === "devnet"
      ? ["devnet", "sol-devnet"]
      : ["rehearsal", "sol-rehearsal", "localnet", "sol-localnet"];
  for (const k of keys) {
    const entry = obj[k];
    if (!entry || typeof entry !== "object") continue;
    const raw = [];
    if (typeof entry.rpc === "string") raw.push(entry.rpc);
    if (typeof entry.rpc2 === "string") raw.push(entry.rpc2);
    if (Array.isArray(entry.rpcs)) raw.push(...entry.rpcs);
    const urls = collectRpcStrings(raw);
    if (urls.length > 0) return urls;
  }
  return [];
}

function resolveSolanaTargets(settings, solanaActive, useMainnet) {
  const s = settings && typeof settings === "object" ? settings : {};
  const active = solanaActive && typeof solanaActive === "object" && solanaActive.active === true ? solanaActive : null;
  const activeCluster = active ? normalizeSolCluster(active.cluster || active.profile) : null;
  const cfg = s.solana && typeof s.solana === "object" && !Array.isArray(s.solana)
    ? s.solana
    : s.sol && typeof s.sol === "object" && !Array.isArray(s.sol)
      ? s.sol
      : null;

  let rawUrls = [];
  let expectedCluster = null;

  if (cfg) {
    const direct = [];
    if (typeof cfg.rpc === "string") direct.push(cfg.rpc);
    if (typeof cfg.rpc2 === "string") direct.push(cfg.rpc2);
    if (Array.isArray(cfg.rpcs)) direct.push(...cfg.rpcs);
    rawUrls = collectRpcStrings(direct);
    if (rawUrls.length > 0) {
      expectedCluster = normalizeSolCluster(cfg.cluster || cfg.profile) || activeCluster;
    } else {
      // Profile-keyed settings (`settings.solana.mainnet`, `devnet`, `rehearsal`)
      // When an active swap names a cluster, inspect ONLY that cluster (never fall through across clusters).
      // When no active Solana swap exists, exclude mainnet unless useMainnet is true (L4 mainnet privacy).
      const order = activeCluster
        ? [activeCluster]
        : useMainnet
          ? ["mainnet", "devnet", "rehearsal"]
          : ["devnet", "rehearsal"];
      for (const cl of order) {
        const urls = readSolProfileRpcs(cfg, cl);
        if (urls.length > 0) {
          rawUrls = urls;
          expectedCluster = cl;
          break;
        }
      }
    }
  }

  if (rawUrls.length === 0) {
    rawUrls = collectRpcStrings([s.sol_rpc, s.sol_rpc2, s.solana_rpc, s.solana_rpc2]);
    if (rawUrls.length > 0) {
      expectedCluster = normalizeSolCluster(s.sol_cluster || s.solana_cluster) || activeCluster;
    }
  }

  if (rawUrls.length === 0 && active) {
    if (Array.isArray(active.rpcs) && active.rpcs.length > 0) {
      rawUrls = collectRpcStrings(active.rpcs);
      expectedCluster = activeCluster;
    } else if (activeCluster === "mainnet") {
      rawUrls = [...SOL_DEFAULT_RPCS.mainnet];
      expectedCluster = "mainnet";
    } else if (activeCluster === "devnet") {
      rawUrls = [...SOL_DEFAULT_RPCS.devnet];
      expectedCluster = "devnet";
    }
  }

  if (rawUrls.length === 0) {
    return { active: false, urls: [], unsafeCount: 0, expectedCluster: null };
  }

  const urls = [];
  let unsafeCount = 0;
  for (const u of rawUrls) {
    if (isSafeRpcUrl(u)) urls.push(u);
    else unsafeCount += 1;
  }
  return { active: true, urls, unsafeCount, expectedCluster };
}

async function checkSolanaEndpoint({ post, url, expectedCluster }) {
  try {
    const genesis = await rpc(post, url, "getGenesisHash", []);
    if (typeof genesis !== "string" || !SOL_BASE58_HASH_RE.test(genesis)) {
      return { ok: false, reason: "rpc_error", cluster: null, genesis: null, slot: null };
    }
    let detected = null;
    if (genesis === SOL_MAINNET_GENESIS) detected = "mainnet";
    else if (genesis === SOL_DEVNET_GENESIS) detected = "devnet";
    else if (isLoopback(url)) detected = "rehearsal";

    if (detected === null) {
      return { ok: false, reason: "unknown_cluster", cluster: null, genesis, slot: null };
    }
    if (expectedCluster && detected !== expectedCluster) {
      return { ok: false, reason: "wrong_cluster", cluster: detected, genesis, slot: null };
    }

    const slot = await rpc(post, url, "getSlot", [{ commitment: "finalized" }]);
    if (typeof slot !== "number" || !Number.isSafeInteger(slot) || slot < 0) {
      return { ok: false, reason: "rpc_error", cluster: detected, genesis, slot: null };
    }
    return { ok: true, reason: null, cluster: detected, genesis, slot };
  } catch (e) {
    const reason = e && (e.kind === "refused" || e.kind === "transport") ? "unreachable" : "rpc_error";
    return { ok: false, reason, cluster: null, genesis: null, slot: null };
  }
}

const SOL_REASON_WHY = Object.freeze({
  wrong_cluster: "Solana RPC cluster mismatch",
  unknown_cluster: "Solana RPC returned an unrecognized cluster",
  unreachable: "Solana RPC unreachable",
  rpc_error: "Solana RPC returned an error",
});
const SOL_REASON_RANK = Object.freeze(["rpc_error", "unreachable", "unknown_cluster", "wrong_cluster"]);

async function checkSolana({ post, now, settings, solanaActive = null, useMainnet = false }) {
  const target = resolveSolanaTargets(settings, solanaActive, useMainnet);
  if (!target.active) {
    return { state: "off", cluster: null, slot: null, rpc_count: 0, checked_at: null, why: null };
  }
  const checkedAt = new Date(now()).toISOString();
  if (target.unsafeCount > 0) {
    return {
      state: "down",
      cluster: target.expectedCluster,
      slot: null,
      rpc_count: target.urls.length,
      checked_at: checkedAt,
      why: "Solana RPC endpoint rejected by URL safety policy",
    };
  }

  const results = await Promise.all(
    target.urls.map((url) => checkSolanaEndpoint({ post, url, expectedCluster: target.expectedCluster })),
  );

  if (results.every((r) => r.ok)) {
    const firstGenesis = results[0].genesis;
    if (results.some((r) => r.genesis !== firstGenesis)) {
      return {
        state: "down",
        cluster: null,
        slot: null,
        rpc_count: results.length,
        checked_at: checkedAt,
        why: "Solana RPC endpoints disagree on cluster",
      };
    }
    const minSlot = results.reduce((m, r) => (r.slot < m ? r.slot : m), results[0].slot);
    return {
      state: "ok",
      cluster: results[0].cluster,
      slot: minSlot,
      rpc_count: results.length,
      checked_at: checkedAt,
      why: null,
    };
  }

  let worstReason = "rpc_error";
  for (const r of results) {
    if (!r.ok && SOL_REASON_RANK.indexOf(r.reason) > SOL_REASON_RANK.indexOf(worstReason)) {
      worstReason = r.reason;
    }
  }
  const seenClusters = new Set(results.map((r) => r.cluster).filter(Boolean));
  const cluster = target.expectedCluster || (seenClusters.size === 1 ? [...seenClusters][0] : null);
  return {
    state: "down",
    cluster,
    slot: null,
    rpc_count: results.length,
    checked_at: checkedAt,
    why: SOL_REASON_WHY[worstReason] || SOL_REASON_WHY.rpc_error,
  };
}

/**
 * @param {object} o
 * @param {Function} o.post
 * @param {() => number} [o.now]            milliseconds
 * @param {() => object} o.settings         the program settings (or { settings })
 * @param {() => string[]} [o.profiles]     the profiles whose Ethereum endpoints to check (default: sepolia and production, Ethereum mainnet)
 * @param {number} [o.intervalMs]
 * @param {{height:number, hash:string}|null} [o.checkpoint]
 * @param {() => boolean} [o.mainnetWanted]  true while a run of the runs folder is a production run (default: always true, as before L4); the page's own ask is `wantMainnet()`
 * @param {boolean} [o.autoStart]           default true; the self-test turns it off and calls checkOnce()
 */
function createNodeCheck({
  post,
  now = Date.now,
  settings,
  profiles = () => ["sepolia", ...MAINNET_PROFILES],
  intervalMs = 15000,
  checkpoint = CHECKPOINT,
  mainnetWanted = () => true,
  solDir = null,
  solanaWanted = null,
  fsApi = null,
  autoStart = true,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
}) {
  let status = {
    noid: { state: "error", tip: null, chain_checked: false, ok_since_start: false, checked_at: null },
    eth: { state: "unreachable", chain_id: null, endpoints: 0, checked_at: null, fee: null, fees: {}, production: { state: "idle" }, profiles: {} },
    solana: { state: "off", cluster: null, slot: null, rpc_count: 0, checked_at: null, why: null },
  };
  const wantedMainnetUntil = new Map(); // profile -> expiry ms for page-requested mainnet fees
  let okSinceStart = false;
  const lastFees = {}; // profile -> { base_fee_wei, block, at, profile }: the last good read, kept with its own time
  let timer = null;
  let running = null;

  function resolveSolanaActive() {
    if (typeof solanaWanted === "function") {
      try {
        const ans = solanaWanted();
        if (ans && typeof ans === "object") return { active: ans.active === true, cluster: ans.cluster || null, profile: ans.profile || null, rpcs: Array.isArray(ans.rpcs) ? ans.rpcs : null };
        if (ans === true) return { active: true, cluster: null, profile: null, rpcs: null };
        return { active: false, cluster: null, profile: null, rpcs: null };
      } catch {
        return { active: false, cluster: null, profile: null, rpcs: null };
      }
    }
    if (typeof solDir === "string" && solDir) {
      return detectActiveSolanaSwap(solDir, fsApi);
    }
    return null;
  }

  async function runOnce() {
    let s;
    try {
      s = unwrapSettings(settings());
    } catch {
      s = {};
    }
    const t = now();
    const activeMainnets = new Set();
    let askedAny = false;
    try {
      const ans = mainnetWanted();
      if (ans === true) {
        askedAny = true;
        for (const p of MAINNET_PROFILES) activeMainnets.add(p);
      } else if (ans && typeof ans[Symbol.iterator] === "function" && typeof ans !== "string") {
        for (const p of ans) {
          if (typeof p === "string" && MAINNET_PROFILE_SET.has(p)) {
            activeMainnets.add(p);
            askedAny = true;
          }
        }
      }
    } catch {
      askedAny = true; // an unreadable answer errs toward asking
      for (const p of MAINNET_PROFILES) activeMainnets.add(p);
    }
    for (const [prof, until] of wantedMainnetUntil.entries()) {
      if (t < until) activeMainnets.add(prof);
      else wantedMainnetUntil.delete(prof);
    }
    const useMainnet = askedAny || activeMainnets.size > 0;
    const configuredProfiles = profiles();
    const wantedProfiles = configuredProfiles.filter((p) => !MAINNET_PROFILE_SET.has(p) || activeMainnets.has(p));
    const solanaActive = resolveSolanaActive();
    const [noid, eth, solana] = await Promise.all([
      checkNoid({ post, now, noidRpc: s.noid_rpc, checkpoint }),
      checkEth({ post, now, settings: s, profiles: wantedProfiles }),
      checkSolana({ post, now, settings: s, solanaActive, useMainnet }),
    ]);
    if (noid.state === "ok") okSinceStart = true;
    for (const [profile, f] of Object.entries(eth.fees || {})) lastFees[profile] = { base_fee_wei: f.base_fee_wei, block: f.block, at: t, profile };
    // the profile the page shows: Ethereum mainnet when it has been read, else the first read one in the order of the profiles
    const order = ["production", ...configuredProfiles, "sepolia", "rehearsal"];
    const shown = order.find((p) => lastFees[p]);
    const ethProfiles = {};
    for (const p of configuredProfiles) {
      if (MAINNET_PROFILE_SET.has(p)) {
        ethProfiles[p] = activeMainnets.has(p)
          ? (eth.by_profile && eth.by_profile[p]) || { state: "unreachable", endpoints: 0, chain_id: null }
          : { state: "idle" };
      } else if (eth.by_profile && eth.by_profile[p]) {
        ethProfiles[p] = eth.by_profile[p];
      }
    }
    const productionStatus = activeMainnets.has("production")
      ? (eth.by_profile && eth.by_profile.production) || { state: "unreachable", endpoints: 0, chain_id: null }
      : { state: "idle" };
    status = {
      noid: { state: noid.state, tip: noid.tip, chain_checked: noid.chain_checked, ok_since_start: okSinceStart, checked_at: t },
      eth: { state: eth.state, chain_id: eth.chain_id, endpoints: eth.endpoints, checked_at: t, fee: shown ? { ...lastFees[shown] } : null, fees: JSON.parse(JSON.stringify(lastFees)), production: productionStatus, profiles: ethProfiles },
      solana,
    };
    return status;
  }

  function checkOnce() {
    if (!running) running = runOnce().finally(() => { running = null; });
    return running;
  }

  if (autoStart) {
    checkOnce().catch(() => {});
    timer = setIntervalFn(() => checkOnce().catch(() => {}), intervalMs);
    if (timer && typeof timer.unref === "function") timer.unref();
  }

  return {
    status: () => JSON.parse(JSON.stringify(status)),
    checkOnce,
    /** The page asked for a mainnet profile's fee (defaults to "production" when omitted): only that profile's endpoints are polled for ten minutes. The first ask after an idle spell starts a check at once. */
    wantMainnet(profile) {
      const target = profile === undefined || profile === null || profile === "" ? "production" : profile;
      if (typeof target !== "string" || !MAINNET_PROFILE_SET.has(target)) return;
      const t = now();
      const was = t < (wantedMainnetUntil.get(target) || 0);
      wantedMainnetUntil.set(target, t + MAINNET_WANTED_MS);
      const curState = target === "production"
        ? status.eth.production && status.eth.production.state
        : status.eth.profiles && status.eth.profiles[target] ? status.eth.profiles[target].state : "idle";
      if (!was && (!curState || curState === "idle") && autoStart) checkOnce().catch(() => {});
    },
    stop() {
      if (timer) clearIntervalFn(timer);
      timer = null;
    },
  };
}

/** Read a fetch Response body up to maxBytes without buffering an unbounded reply into memory. */
async function readTextLimited(res, maxBytes) {
  if (res && res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          throw Object.assign(new Error("answer too large"), { kind: "remote" });
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
    return Buffer.concat(chunks, total).toString("utf8");
  }
  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) throw Object.assign(new Error("answer too large"), { kind: "remote" });
  return text;
}

/** The real transport: one POST with fetch, a time limit, a size limit; the error kinds nodecheck reads. */
async function httpPost(url, body, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: ctl.signal, redirect: "error" });
    const text = await readTextLimited(res, 1_000_000);
    return JSON.parse(text);
  } catch (e) {
    const code = e && e.cause && e.cause.code;
    if (code === "ECONNREFUSED") throw Object.assign(new Error("refused"), { kind: "refused" });
    if (e && e.kind) throw e;
    throw Object.assign(new Error("transport"), { kind: "transport" });
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  createNodeCheck,
  httpPost,
  isLoopback,
  isSafeRpcUrl,
  activeMainnetProfiles,
  hasProductionRun,
  detectActiveSolanaSwap,
  checkSolana,
  MAINNET_WANTED_MS,
  MAINNET_PROFILES,
  LEGACY_GAS_PROFILES,
  CHECKPOINT,
  CHAIN_IDS,
  NOID_BEHIND_S,
  ETH_BEHIND_S,
  SOL_MAINNET_GENESIS,
  SOL_DEVNET_GENESIS,
  SOL_GENESIS_HASHES,
  SOL_DEFAULT_RPCS,
};
