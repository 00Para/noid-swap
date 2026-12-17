"use strict";
/*
 * Node check (build spec 7.10, I4). Read-only calls only; no URL, host or error text goes into the status.
 *
 * Parano1d: `paranoid_blockCount` (the tip height) and `paranoid_getBlockHeader [height]` (the same two methods swap-cli's watcher
 * calls; the header carries `hash` and `timestamp`). `noid_rpc` must be loopback.
 *
 * Remote Parano1d mode (an explicit opt-in: `noid_mode: "remote"` and the notice ticked in the settings; the default is the local node above and then NOTHING is ever sent to
 * a public Parano1d node, even when addresses are stored). TWO public https:// nodes on two different host names (`noidremote.js`; no single-node switch) are each asked the same
 * read-only questions (`paranoid_getNodeStatus` for `synced === true`, `paranoid_blockCount`, `paranoid_getBlockHeader` for the tip, the pinned checkpoint and the age), and then
 * they must AGREE: tips at most NOID_SKEW_MAX blocks apart and the same block hash at the lower tip. Nothing but heights goes out (never a key, a passphrase or an address). A pair
 * that fails the rules, a missing checkpoint or an unticked notice send nothing and read `remote_config`. `status().noid.remote = { agreement, skew, nodes: [{state}, {state}] }`.
 * No URL, host or error text ever goes into the status.
 *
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

const dns = require("node:dns");
const NR = require("../../ui/app/lib/noidremote");
const { normalizeRelayUrl, assertPublicRelayHost } = require("../../ui/app/lib/board/relay");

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
const NOID_SKEW_MAX = 2; // remote mode: the two public nodes' tips may differ by at most this many blocks (and must carry the same block hash at the lower height)
const ETH_BEHIND_S = 120;
const REQUEST_TIMEOUT_MS = 8000;
const HEALTH_TIMEOUT_MS = 3000;
const MAX_RELAY_PROBES = 16;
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
 * The pinned Parano1d chain checkpoints [{ height, hash }, ...]: entry 0 is the block at height 279,370 (the v2.1 activation
 * height), as `paranoid_getBlockHeader` returns it. Read read-only from a mainnet node long after the block was final, where
 * the header at 279,371 names it as its previous block. Future post-fork checkpoints may be appended; any checkpoint with
 * `height > tip` is skipped cleanly until the chain reaches that height, while every checkpoint with `height <= tip` must
 * match its header hash or fail closed (`wrong_chain` / `error`).
 * `CHECKPOINT` remains exported as `CHECKPOINTS[0]` for backwards compatibility.
 */
const CHECKPOINTS = Object.freeze([
  Object.freeze({ height: 279370, hash: "a7768d60f66e1d62cab08351a0ec38b7bf6df5554129e59574d566b727a7c654" }),
]);
const CHECKPOINT = CHECKPOINTS[0];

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
  if (typeof v === "number") return Number.isSafeInteger(v) && v >= 0 ? v : null;
  if (typeof v === "string" && /^\d{1,16}$/.test(v)) {
    const n = Number(v);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  if (typeof v === "string" && /^0x[0-9a-fA-F]{1,14}$/.test(v)) {
    const n = Number(BigInt(v));
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  return null;
}

function unwrapSettings(x) {
  if (x && typeof x === "object" && x.settings && typeof x.settings === "object") return x.settings;
  return x && typeof x === "object" ? x : {};
}

async function rpc(post, url, method, params, timeoutMs = REQUEST_TIMEOUT_MS) {
  const answer = await post(url, { jsonrpc: "2.0", id: 1, method, params }, { timeoutMs });
  if (!answer || typeof answer !== "object" || answer.error || !("result" in answer)) {
    const e = new Error("rpc answer");
    e.kind = "remote";
    throw e;
  }
  return answer.result;
}

const HEX64_RE = /^(?:0x)?[0-9a-fA-F]{64}$/;
const normHash = (h) => (h && typeof h === "object" && typeof h.hash === "string" && HEX64_RE.test(h.hash) ? h.hash.toLowerCase().replace(/^0x/, "") : null);

function isValidCheckpoint(cp) {
  return !!cp && typeof cp === "object" && Number.isSafeInteger(cp.height) && cp.height >= 0 && typeof cp.hash === "string" && HEX64_RE.test(cp.hash);
}

/**
 * Resolve the checkpoint list from `checkpoints` (array) or legacy single `checkpoint` option, defaulting to `CHECKPOINTS`.
 * Returns an array of `{ height, hash }` (empty when explicitly disabled via `null` / `[]`), or `null` on malformed input (fail closed).
 */
function resolveCheckpoints(checkpoints, checkpoint) {
  if (checkpoints !== undefined) {
    if (checkpoints === null) return [];
    if (!Array.isArray(checkpoints)) return null;
    const out = [];
    for (const cp of checkpoints) {
      if (!isValidCheckpoint(cp)) return null;
      out.push({ height: cp.height, hash: cp.hash.toLowerCase().replace(/^0x/, "") });
    }
    return out;
  }
  if (checkpoint !== undefined) {
    if (checkpoint === null) return [];
    if (!isValidCheckpoint(checkpoint)) return null;
    return [{ height: checkpoint.height, hash: checkpoint.hash.toLowerCase().replace(/^0x/, "") }];
  }
  return CHECKPOINTS.map((cp) => ({ height: cp.height, hash: cp.hash.toLowerCase().replace(/^0x/, "") }));
}

/**
 * Verify every configured checkpoint with `cp.height <= tip` against `paranoid_getBlockHeader([cp.height])`.
 * Future checkpoints (`cp.height > tip`) are skipped cleanly. If checkpoints are configured and none is `<= tip`, reports `behind`.
 */
async function verifyCheckpoints({ post, url, tip, checkpointList, timeoutMs = REQUEST_TIMEOUT_MS }) {
  if (checkpointList === null) return { ok: false, state: "error", chain_checked: false };
  if (checkpointList.length === 0) return { ok: true, state: null, chain_checked: false };
  let checked = 0;
  for (const cp of checkpointList) {
    if (cp.height > tip) continue;
    const got = normHash(await rpc(post, url, "paranoid_getBlockHeader", [cp.height], timeoutMs));
    if (got === null) return { ok: false, state: "error", chain_checked: false };
    if (got !== cp.hash) return { ok: false, state: "wrong_chain", chain_checked: false };
    checked += 1;
  }
  if (checked === 0) return { ok: false, state: "behind", chain_checked: false };
  return { ok: true, state: null, chain_checked: true };
}

async function checkNoid({ post, now, noidRpc, checkpoints, checkpoint, timeoutMs = REQUEST_TIMEOUT_MS }) {
  const out = { state: "error", tip: null, chain_checked: false, checked_at: null };
  if (typeof noidRpc !== "string" || !isLoopback(noidRpc)) return out;
  const checkpointList = resolveCheckpoints(checkpoints, checkpoint);
  if (checkpointList === null) return out;
  try {
    const tip = num(await rpc(post, noidRpc, "paranoid_blockCount", [], timeoutMs));
    if (tip === null) return out;
    out.tip = tip;
    const header = await rpc(post, noidRpc, "paranoid_getBlockHeader", [tip], timeoutMs);
    const ts = header && typeof header === "object" ? num(header.timestamp) : null;
    if (ts === null) return out;
    const cpRes = await verifyCheckpoints({ post, url: noidRpc, tip, checkpointList, timeoutMs });
    if (!cpRes.ok) {
      out.state = cpRes.state;
      out.chain_checked = false;
      return out;
    }
    out.chain_checked = cpRes.chain_checked;
    out.state = Math.floor(now() / 1000) - ts > NOID_BEHIND_S ? "behind" : "ok";
    return out;
  } catch (e) {
    out.state = e && e.kind === "refused" ? "not_running" : "error";
    return out;
  }
}

/** One public node of the remote pair: synced, the pinned checkpoints, a fresh tip. Never throws; no URL in the answer. */
async function checkRemoteNode({ post, now, url, checkpointList, timeoutMs = REQUEST_TIMEOUT_MS }) {
  const out = { state: "error", tip: null, hash: null, chain_checked: false };
  try {
    const st = await rpc(post, url, "paranoid_getNodeStatus", [], timeoutMs);
    if (!st || typeof st !== "object" || typeof st.synced !== "boolean") return out;
    const tip = num(await rpc(post, url, "paranoid_blockCount", [], timeoutMs));
    if (tip === null) return out;
    out.tip = tip;
    const header = await rpc(post, url, "paranoid_getBlockHeader", [tip], timeoutMs);
    const ts = header && typeof header === "object" ? num(header.timestamp) : null;
    out.hash = normHash(header);
    if (ts === null || out.hash === null) return out;
    const cpRes = await verifyCheckpoints({ post, url, tip, checkpointList, timeoutMs });
    if (!cpRes.ok) {
      out.state = cpRes.state;
      out.chain_checked = false;
      return out;
    }
    out.chain_checked = cpRes.chain_checked;
    const nowS = Math.floor(now() / 1000);
    if (st.synced !== true || nowS - ts > NOID_BEHIND_S || ts - nowS > NOID_BEHIND_S) {
      out.state = "behind";
      return out;
    }
    out.state = "ok";
    return out;
  } catch {
    return out; // a refused connection, a redirect, a transport failure or a bad answer: the node cannot be trusted this round
  }
}

const REMOTE_RANK = ["ok", "behind", "disagree", "wrong_chain", "error"];

/** The pair check of remote Parano1d mode; see the header. Sends nothing when the setup breaks a rule. */
async function checkNoidRemote({ post, now, settings, checkpoints, checkpoint, timeoutMs = REQUEST_TIMEOUT_MS }) {
  const none = { state: "remote_config", tip: null, chain_checked: false, checked_at: null, mode: "remote", remote: { agreement: "unknown", skew: null, nodes: [{ state: "error" }, { state: "error" }] } };
  const s = settings || {};
  if (s.noid_remote_ack !== true) return none;
  if (NR.pairProblem(s.noid_remote_rpc, s.noid_remote_rpc2)) return none;
  const checkpointList = resolveCheckpoints(checkpoints, checkpoint);
  if (!checkpointList || checkpointList.length === 0) return none; // no pinned checkpoint: a remote node's chain cannot be verified
  // defence in depth: whatever `post` is, it is never handed anything but an https:// address in this mode
  const httpsPost = (url, body, o) => {
    if (!/^https:\/\//i.test(url)) throw Object.assign(new Error("not https"), { kind: "remote" });
    return post(url, body, o);
  };
  const urls = [s.noid_remote_rpc, s.noid_remote_rpc2];
  const nodes = await Promise.all(urls.map((url) => checkRemoteNode({ post: httpsPost, now, url, checkpointList, timeoutMs })));
  const out = { state: "error", tip: null, chain_checked: nodes.every((n) => n.chain_checked), checked_at: null, mode: "remote", remote: { agreement: "unknown", skew: null, nodes: nodes.map((n) => ({ state: n.state })) } };
  const worst = nodes.map((n) => n.state).reduce((a, b) => (REMOTE_RANK.indexOf(b) > REMOTE_RANK.indexOf(a) ? b : a), "ok");
  if (worst !== "ok") {
    out.state = worst;
    if (nodes[0].tip !== null && nodes[1].tip !== null) out.remote.skew = Math.abs(nodes[0].tip - nodes[1].tip);
    return out;
  }
  const [a, b] = nodes;
  out.remote.skew = Math.abs(a.tip - b.tip);
  if (out.remote.skew > NOID_SKEW_MAX) {
    out.state = "disagree";
    out.remote.agreement = "disagree";
    return out;
  }
  // the same block at the lower tip: the node that is ahead is asked for that height (the other one already told its tip's hash)
  const h = Math.min(a.tip, b.tip);
  try {
    let hashA = a.hash;
    let hashB = b.hash;
    if (a.tip !== h) hashA = normHash(await rpc(httpsPost, urls[0], "paranoid_getBlockHeader", [h], timeoutMs));
    if (b.tip !== h) hashB = normHash(await rpc(httpsPost, urls[1], "paranoid_getBlockHeader", [h], timeoutMs));
    if (hashA === null || hashB === null) return out; // state "error"
    if (hashA !== hashB) {
      out.state = "disagree";
      out.remote.agreement = "disagree";
      return out;
    }
  } catch {
    return out; // "error", agreement unknown
  }
  out.state = "ok";
  out.tip = h;
  out.remote.agreement = "agree";
  return out;
}

const HEX_QTY = /^0x[0-9a-fA-F]{1,32}$/;

/** The base fee of a block object as a decimal string, or null (a chain before the London fork, a missing or odd field). */
function baseFeeOf(block) {
  const v = block && typeof block === "object" ? block.baseFeePerGas : null;
  if (typeof v !== "string" || !HEX_QTY.test(v)) return null;
  return BigInt(v).toString(10);
}

async function checkEthEndpoint({ post, now, url, chainId, checkAge, profile, timeoutMs = REQUEST_TIMEOUT_MS }) {
  try {
    const id = num(await rpc(post, url, "eth_chainId", [], timeoutMs));
    if (id === null) return { state: "error", chain_id: null };
    if (id !== chainId) return { state: "wrong_chain", chain_id: id };
    if (checkAge) {
      const block = await rpc(post, url, "eth_getBlockByNumber", ["latest", false], timeoutMs);
      const ts = block && typeof block === "object" ? num(block.timestamp) : null;
      if (ts === null) return { state: "error", chain_id: id };
      if (Math.floor(now() / 1000) - ts > ETH_BEHIND_S) return { state: "behind", chain_id: id };
      let base = baseFeeOf(block);
      // BSC / legacy-gas EVM chains have baseFeePerGas === 0 or omitted: fall back cleanly to eth_gasPrice.
      if ((base === null || base === "0") && LEGACY_GAS_PROFILES.has(profile)) {
        try {
          const gp = await rpc(post, url, "eth_gasPrice", [], timeoutMs);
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

async function checkEth({ post, now, settings, profiles, timeoutMs = REQUEST_TIMEOUT_MS }) {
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
        urls.map((url) => checkEthEndpoint({ post, now, url, chainId, checkAge: profile !== "rehearsal", profile, timeoutMs })),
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

async function checkSolanaEndpoint({ post, url, expectedCluster, timeoutMs = REQUEST_TIMEOUT_MS }) {
  try {
    const genesis = await rpc(post, url, "getGenesisHash", [], timeoutMs);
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

    const slot = await rpc(post, url, "getSlot", [{ commitment: "finalized" }], timeoutMs);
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

async function checkSolana({ post, now, settings, solanaActive = null, useMainnet = false, timeoutMs = REQUEST_TIMEOUT_MS }) {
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
    target.urls.map((url) => checkSolanaEndpoint({ post, url, expectedCluster: target.expectedCluster, timeoutMs })),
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

/** SSRF guard for relay probe URLs: wss:// public DNS hostname only, plus DNS resolution rejecting private/loopback/link-local/ULA IPs. */
async function isPublicRelayHost(url, { lookup = dns.promises.lookup } = {}) {
  const norm = normalizeRelayUrl(url, { allowLocalTest: false });
  if (!norm.ok) return { ok: false, url: null };
  const pub = await assertPublicRelayHost(norm.url, { allowLocalTest: false, lookup });
  if (!pub.ok) return { ok: false, url: null };
  return { ok: true, url: norm.url };
}

/** Bounded default relay reachability probe: wss:// handshake closed on open, falling back to NIP-11 GET with redirect: "error". */
async function defaultProbeRelay(url, { timeoutMs = HEALTH_TIMEOUT_MS, WebSocketImpl = globalThis.WebSocket, fetchImpl = globalThis.fetch } = {}) {
  if (typeof WebSocketImpl === "function") {
    return new Promise((resolve) => {
      let settled = false;
      let ws = null;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ws) {
          ws.onopen = ws.onerror = ws.onclose = null;
          try {
            ws.close();
          } catch {
            /* ignore */
          }
        }
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      if (timer && typeof timer.unref === "function") timer.unref();
      try {
        ws = new WebSocketImpl(url);
      } catch {
        finish(false);
        return;
      }
      ws.onopen = () => finish(true);
      ws.onerror = () => finish(false);
      ws.onclose = () => finish(false);
    });
  }
  if (typeof fetchImpl === "function") {
    const httpUrl = url.replace(/^wss:/, "https:");
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    if (timer && typeof timer.unref === "function") timer.unref();
    try {
      const res = await fetchImpl(httpUrl, {
        method: "GET",
        headers: { Accept: "application/nostr+json" },
        signal: ctl.signal,
        redirect: "error",
      });
      try {
        if (res && res.body && typeof res.body.cancel === "function") await res.body.cancel();
      } catch {
        /* ignore */
      }
      return Boolean(res && res.ok);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
  return false;
}

/** Races an async probe against timeoutMs so stalled probes fail cleanly without leaking timers. */
function runBounded(promiseFactory, timeoutMs, fallbackValue) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallbackValue);
    }, timeoutMs);
    if (timer && typeof timer.unref === "function") timer.unref();
    Promise.resolve()
      .then(promiseFactory)
      .then(
        (v) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(v);
        },
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(fallbackValue);
        },
      );
  });
}

/** Probes up to 16 Nostr wss:// relays with strict SSRF protection and bounded timeout. Never returns URLs, hostnames, or errors. */
async function probeRelays(relays, { timeoutMs = HEALTH_TIMEOUT_MS, probeRelay = null, lookup = null, WebSocketImpl, fetchImpl, now = Date.now } = {}) {
  const checkedAt = now();
  const boundedMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(30000, Math.max(10, Math.floor(timeoutMs))) : HEALTH_TIMEOUT_MS;
  if (!Array.isArray(relays) || relays.length === 0) {
    return { state: "off", reachable: 0, total: 0, checked_at: checkedAt };
  }
  const unique = [];
  const seen = new Set();
  for (const raw of relays) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
    if (unique.length >= MAX_RELAY_PROBES) break;
  }
  if (unique.length === 0) {
    return { state: "off", reachable: 0, total: 0, checked_at: checkedAt };
  }
  const probeFn = typeof probeRelay === "function" ? probeRelay : (url, o) => defaultProbeRelay(url, { ...o, WebSocketImpl, fetchImpl });
  const shouldDnsCheck = typeof probeRelay !== "function" || typeof lookup === "function";
  const settled = await Promise.allSettled(
    unique.map((raw) =>
      runBounded(async () => {
        const norm = normalizeRelayUrl(raw, { allowLocalTest: false });
        if (!norm.ok) return false;
        if (shouldDnsCheck) {
          const pub = await assertPublicRelayHost(norm.url, { allowLocalTest: false, lookup: lookup || dns.promises.lookup });
          if (!pub.ok) return false;
        }
        return (await probeFn(norm.url, { timeoutMs: boundedMs })) === true;
      }, boundedMs, false),
    ),
  );
  let reachable = 0;
  for (const r of settled) {
    if (r.status === "fulfilled" && r.value === true) reachable += 1;
  }
  const total = unique.length;
  const state = reachable === total ? "ok" : reachable > 0 ? "warn" : "error";
  return { state, reachable, total, checked_at: checkedAt };
}

/**
 * @param {object} o
 * @param {Function} o.post
 * @param {() => number} [o.now]            milliseconds
 * @param {() => object} o.settings         the program settings (or { settings })
 * @param {() => string[]} [o.profiles]     the profiles whose Ethereum endpoints to check (default: sepolia and production, Ethereum mainnet)
 * @param {number} [o.intervalMs]
 * @param {Array<{height:number, hash:string}>|null} [o.checkpoints]  pinned Parano1d checkpoints (default: `CHECKPOINTS`)
 * @param {{height:number, hash:string}|null} [o.checkpoint]          legacy single checkpoint fallback when `checkpoints` is omitted
 * @param {() => boolean} [o.mainnetWanted]  true while a run of the runs folder is a production run (default: always true, as before L4); the page's own ask is `wantMainnet()`
 * @param {boolean} [o.autoStart]           default true; the self-test turns it off and calls checkOnce()
 */
function createNodeCheck({
  post,
  now = Date.now,
  settings,
  profiles = () => ["sepolia", ...MAINNET_PROFILES],
  intervalMs = 15000,
  checkpoints,
  checkpoint,
  mainnetWanted = () => true,
  solDir = null,
  solanaWanted = null,
  fsApi = null,
  autoStart = true,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  probeRelay = null,
  lookup = null,
}) {
  let status = {
    noid: { state: "error", tip: null, chain_checked: false, ok_since_start: false, checked_at: null },
    eth: { state: "unreachable", chain_id: null, endpoints: 0, checked_at: null, fee: null, fees: {}, production: { state: "idle" }, profiles: {} },
    solana: { state: "off", cluster: null, slot: null, rpc_count: 0, checked_at: null, why: null },
  };
  const wantedMainnetUntil = new Map(); // profile -> expiry ms for page-requested mainnet fees
  let okSinceStart = false;
  let okKey = null;
  let generation = 0;
  const lastFees = {}; // profile -> { base_fee_wei, block, at, profile }: the last good read, kept with its own time
  let timer = null;
  let running = null;

  /** Non-leaked endpoint fingerprint for Parano1d settings (kept strictly in closure memory, never placed in status). */
  function noidFingerprint(s) {
    if (s && s.noid_mode === "remote") {
      const r1 = typeof s.noid_remote_rpc === "string" ? s.noid_remote_rpc : "";
      const r2 = typeof s.noid_remote_rpc2 === "string" ? s.noid_remote_rpc2 : "";
      const ack = s.noid_remote_ack === true ? "1" : "0";
      return `remote:${r1}\0${r2}\0${ack}`;
    }
    return `local:${s && typeof s.noid_rpc === "string" ? s.noid_rpc : ""}`;
  }

  function pendingNoidStatus(s) {
    const isRemote = s && s.noid_mode === "remote";
    return {
      state: "error",
      tip: null,
      chain_checked: false,
      ok_since_start: false,
      checked_at: null,
      ...(isRemote ? { mode: "remote", remote: { agreement: "unknown", skew: null, nodes: [{ state: "error" }, { state: "error" }] } } : {}),
    };
  }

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

  async function runOnce({ timeoutMs = REQUEST_TIMEOUT_MS, postFn = post, ephemeral = false } = {}) {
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
      else if (!ephemeral) wantedMainnetUntil.delete(prof);
    }
    const useMainnet = askedAny || activeMainnets.size > 0;
    const configuredProfiles = profiles();
    const wantedProfiles = configuredProfiles.filter((p) => !MAINNET_PROFILE_SET.has(p) || activeMainnets.has(p));
    const solanaActive = resolveSolanaActive();
    const remoteMode = s.noid_mode === "remote";
    const genBefore = generation;
    const fpBefore = noidFingerprint(s);
    const [noid, eth, solana] = await Promise.all([
      remoteMode ? checkNoidRemote({ post: postFn, now, settings: s, checkpoints, checkpoint, timeoutMs }) : checkNoid({ post: postFn, now, noidRpc: s.noid_rpc, checkpoints, checkpoint, timeoutMs }),
      checkEth({ post: postFn, now, settings: s, profiles: wantedProfiles, timeoutMs }),
      checkSolana({ post: postFn, now, settings: s, solanaActive, useMainnet, timeoutMs }),
    ]);
    // Discard stale results if invalidate()/recheck() fired mid-flight.
    if (generation !== genBefore) {
      return status;
    }
    let sAfter;
    try {
      sAfter = unwrapSettings(settings());
    } catch {
      sAfter = {};
    }
    const fpAfter = noidFingerprint(sAfter);
    const noidChangedMidFlight = fpAfter !== fpBefore;
    let nextNoid;
    if (noidChangedMidFlight) {
      // Settings changed while the poll was in flight: discard the stale Parano1d result and reset ok_since_start.
      if (!ephemeral) {
        okKey = null;
        okSinceStart = false;
      }
      nextNoid = pendingNoidStatus(sAfter);
    } else {
      // "answered since the program started" is earned per mode and endpoint pair: a local node or an old remote pair says nothing about a new pair
      let localOkSinceStart;
      if (ephemeral) {
        localOkSinceStart = (okKey === fpBefore ? okSinceStart : false) || noid.state === "ok";
      } else {
        if (okKey !== fpBefore) {
          okKey = fpBefore;
          okSinceStart = false;
        }
        if (noid.state === "ok") okSinceStart = true;
        localOkSinceStart = okSinceStart;
      }
      nextNoid = {
        state: noid.state,
        tip: noid.tip,
        chain_checked: noid.chain_checked,
        ok_since_start: localOkSinceStart,
        checked_at: t,
        ...(noid.mode === "remote" ? { mode: "remote", remote: noid.remote } : {}),
      };
    }
    const feeMap = ephemeral ? JSON.parse(JSON.stringify(lastFees)) : lastFees;
    for (const [profile, f] of Object.entries(eth.fees || {})) feeMap[profile] = { base_fee_wei: f.base_fee_wei, block: f.block, at: t, profile };
    // the profile the page shows: Ethereum mainnet when it has been read, else the first read one in the order of the profiles
    const order = ["production", ...configuredProfiles, "sepolia", "rehearsal"];
    const shown = order.find((p) => feeMap[p]);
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
    const snapshot = {
      noid: nextNoid,
      eth: { state: eth.state, chain_id: eth.chain_id, endpoints: eth.endpoints, checked_at: t, fee: shown ? { ...feeMap[shown] } : null, fees: JSON.parse(JSON.stringify(feeMap)), production: productionStatus, profiles: ethProfiles },
      solana,
    };
    if (!ephemeral) status = snapshot;
    return snapshot;
  }

  function checkOnce() {
    if (!running) {
      const p = runOnce().finally(() => {
        if (running === p) running = null;
      });
      running = p;
    }
    return running;
  }

  function invalidate() {
    generation += 1;
    okSinceStart = false;
    okKey = null;
    let cur;
    try {
      cur = unwrapSettings(settings());
    } catch {
      cur = {};
    }
    status = {
      ...status,
      noid: pendingNoidStatus(cur),
    };
    running = null;
  }

  function recheck() {
    invalidate();
    return checkOnce();
  }

  if (autoStart) {
    checkOnce().catch(() => {});
    timer = setIntervalFn(() => checkOnce().catch(() => {}), intervalMs);
    if (timer && typeof timer.unref === "function") timer.unref();
  }

  /** On-demand bounded-timeout health probe across NOID, EVM, Solana, and Nostr relays. Runs only when explicitly called. */
  async function checkHealth({ timeoutMs = HEALTH_TIMEOUT_MS, relays = [], checkRelays = null, probeRelay: overrideProbeRelay = null, lookup: overrideLookup = null } = {}) {
    const boundedMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(30000, Math.max(10, Math.floor(timeoutMs))) : HEALTH_TIMEOUT_MS;
    const postWithTimeout = (url, body, opts = {}) => {
      const ms = Number.isFinite(opts && opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : boundedMs;
      return new Promise((resolve, reject) => {
        let settled = false;
        const tmr = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(Object.assign(new Error("timeout"), { kind: "transport" }));
        }, ms);
        if (tmr && typeof tmr.unref === "function") tmr.unref();
        Promise.resolve()
          .then(() => post(url, body, { ...opts, timeoutMs: ms }))
          .then(
            (res) => {
              if (settled) return;
              settled = true;
              clearTimeout(tmr);
              resolve(res);
            },
            (err) => {
              if (settled) return;
              settled = true;
              clearTimeout(tmr);
              reject(err);
            },
          );
      });
    };
    const relayTotalFallback = Array.isArray(relays) ? relays.filter((u) => typeof u === "string" && u.trim()).length : 0;
    const relayPromise =
      typeof checkRelays === "function"
        ? runBounded(
            async () => {
              const r = await checkRelays(relays, { timeoutMs: boundedMs });
              const total = r && Number.isSafeInteger(r.total) && r.total >= 0 ? r.total : relayTotalFallback;
              const reachable = r && Number.isSafeInteger(r.reachable) && r.reachable >= 0 ? Math.min(r.reachable, total) : 0;
              const validStates = new Set(["ok", "warn", "error", "off"]);
              const state = r && validStates.has(r.state) ? r.state : total === 0 ? "off" : reachable === total ? "ok" : reachable > 0 ? "warn" : "error";
              return { state, reachable, total, checked_at: now() };
            },
            boundedMs,
            { state: relayTotalFallback === 0 ? "off" : "error", reachable: 0, total: relayTotalFallback, checked_at: now() },
          )
        : probeRelays(relays, {
            timeoutMs: boundedMs,
            probeRelay: overrideProbeRelay || probeRelay,
            lookup: overrideLookup || lookup,
            now,
          });
    const [nodeSummary, relaySummary] = await Promise.all([
      runOnce({ timeoutMs: boundedMs, postFn: postWithTimeout, ephemeral: true }),
      relayPromise,
    ]);
    const checkedAt = now();
    return {
      checked_at: checkedAt,
      noid: JSON.parse(JSON.stringify(nodeSummary.noid)),
      eth: JSON.parse(JSON.stringify(nodeSummary.eth)),
      solana: JSON.parse(JSON.stringify(nodeSummary.solana)),
      relays: {
        state: relaySummary.state,
        reachable: relaySummary.reachable,
        total: relaySummary.total,
        checked_at: relaySummary.checked_at ?? checkedAt,
      },
    };
  }

  return {
    status: () => JSON.parse(JSON.stringify(status)),
    checkOnce,
    checkHealth,
    invalidate,
    recheck,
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
  isPublicRelayHost,
  probeRelays,
  activeMainnetProfiles,
  hasProductionRun,
  detectActiveSolanaSwap,
  checkSolana,
  MAINNET_WANTED_MS,
  MAINNET_PROFILES,
  LEGACY_GAS_PROFILES,
  CHECKPOINT,
  CHECKPOINTS,
  CHAIN_IDS,
  NOID_BEHIND_S,
  NOID_SKEW_MAX,
  ETH_BEHIND_S,
  SOL_MAINNET_GENESIS,
  SOL_DEVNET_GENESIS,
  SOL_GENESIS_HASHES,
  SOL_DEFAULT_RPCS,
};
