"use strict";
/*
 * "Provide Liquidity" (v0.8.0, sell-noid on Ethereum, Base or Arbitrum), owned by Electron main. Invariants I5, I6, I7, I10.
 *
 *   createMakerControl(deps) -> {
 *     status(),                     public state for GET /api/maker/status (no secret, no path, no node address)
 *     setDraft(draft),              a config DRAFT from the page -> the Rust config, `swap-cli maker check`, sha256; any edit disarms live mode
 *     requestLive(hash),            main-process confirmation dialog bound to sha256(config); then the maker-host and quote producer start
 *     pauseNewOffers(), resumeNewOffers(),  the person's own "Pause new offers" (active swaps go on)
 *     drain(),                      pause new offers and stop once no swap is active ("Drain active swaps"), with an ETA
 *     clearHalt(hash), acknowledgeParked(swapId, hash),  each behind a confirmation dialog bound to the same hash
 *     atStake(),                    the active maker swaps for the quit confirmation, keep-awake and tray (server extraAtStake)
 *     attachPower(powerMonitor),    suspend / lock screen / battery -> withdraw quotes and decline takes as "closed"; resume -> recovery first
 *     stop()                        stop both children (graceful JSON stop, then kill)
 *   }
 *
 * Files live under <data>/maker/{state,vault,quotes,sessions} only, owner-only; never in the manual run folders.
 * Secrets: vault.makerSecrets() -> makerkeys.buildInitLine -> the host's stdin, then zero-filled. Never argv, env or the renderer.
 * Every system call is injected (spawn, run, dialog, fs) so the tests start nothing real.
 */

const nodePath = require("node:path");
const nodeFs = require("node:fs");
const crypto = require("node:crypto");
const childProcess = require("node:child_process");

const makerkeys = require("./makerkeys");
const nodecheck = require("./nodecheck");

const PAUSE = Object.freeze({
  user: "user",
  drain: "drain",
  suspend: "suspend",
  locked: "locked",
  battery: "battery",
  unsafe: "unsafe_notice",
  resuming: "resuming",
  edited: "settings_changed",
  relaunch: "relaunch",
});
/**
 * The fee settings eth/scripts/live.js needs to send on a mainnet (the claim of the taker's coins, the sweep): with --mainnet it refuses to
 * sign without a cap (--max-fee-gwei), and without --mainnet it refuses one, so they are passed on a mainnet only. The cap is a ceiling (a
 * claim pays the base fee plus the tip); a claim refused for a low cap would miss its reveal window, so it leaves room for a busy hour. A
 * replacement raises cap and tip by 1.25x a step up to 3x.
 *  - Ethereum: the 1 gwei tip (the owner's decision, 2026-12-11) gets a claim into a busy block and is never refused by live.js's tip floor
 *    (a typed tip must be at least a tenth of the latest base fee, a floor never above 1 gwei): with 0.1 a claim was refused above a 1 gwei
 *    base fee. 30 gwei rises to 90 (and the tip to 3), under the app's own 100 gwei mainnet cap for a new swap (live.js sets none on
 *    Ethereum mainnet, cap or tip).
 *  - Base and Arbitrum: base fees are hundredths of a gwei, so a 0.2 gwei cap (0.6 at most) is a 20x-60x margin while keeping the maker ETH
 *    gas headroom practical (~0.0025-0.00275 ETH instead of ~0.016-0.023 ETH); Arbitrum gets no tip (it ignores tips, and without the flag
 *    live.js checks no tip floor). Base takes a 0.02 gwei tip (0.06 at most): live.js refuses a typed tip below a tenth of the latest base
 *    fee, and a claim needs the cap at twice the base fee, so 0.02 clears that floor at every base fee the 0.2 gwei cap allows (preserving
 *    v0.8.0 audit P2-2). Both under the app's 100 gwei cap and 2 gwei tip.
 */
const MAINNET_ETH_FEES = Object.freeze({ ethMaxFeeGwei: "30", ethPriorityFeeGwei: "1", ethFeeCeilingFactor: 3 });
const BASE_FEES = Object.freeze({ ethMaxFeeGwei: "0.2", ethPriorityFeeGwei: "0.02", ethFeeCeilingFactor: 3 });
const ARBITRUM_FEES = Object.freeze({ ethMaxFeeGwei: "0.2", ethFeeCeilingFactor: 3 });

/**
 * The networks Provide Liquidity offers, keyed by the draft's `network`. "mainnet" and "sepolia" are Ethereum's, as maker-ui.json has always
 * stored them. chain: swap-cli's MakerChain; code / net: the order book's chain and network (what the engine's swaps carry); profile: the
 * program's Ethereum node settings (eth.<profile>) and live.js's profile; assets: what the pinned contracts and tokens allow there.
 */
const MAKER_NETWORKS = Object.freeze({
  mainnet: Object.freeze({ chain: "eth-mainnet", code: "eth", net: "mainnet", profile: "production", label: "Ethereum", assets: Object.freeze(["ETH", "USDC", "USDT"]), mainnet: true, fees: MAINNET_ETH_FEES }),
  sepolia: Object.freeze({ chain: "eth-sepolia", code: "eth", net: "sepolia", profile: "sepolia", label: "Ethereum Sepolia", assets: Object.freeze(["ETH", "USDC", "USDT"]), mainnet: false, fees: null }),
  "base-mainnet": Object.freeze({ chain: "base-mainnet", code: "base", net: "mainnet", profile: "base", label: "Base", assets: Object.freeze(["ETH", "USDC"]), mainnet: true, fees: BASE_FEES }),
  "base-sepolia": Object.freeze({ chain: "base-sepolia", code: "base", net: "sepolia", profile: "base-sepolia", label: "Base Sepolia", assets: Object.freeze(["ETH", "USDC"]), mainnet: false, fees: null }),
  "arbitrum-mainnet": Object.freeze({ chain: "arbitrum-mainnet", code: "arbitrum", net: "mainnet", profile: "arbitrum", label: "Arbitrum", assets: Object.freeze(["ETH", "USDC", "USDT"]), mainnet: true, fees: ARBITRUM_FEES }),
  "arbitrum-sepolia": Object.freeze({ chain: "arbitrum-sepolia", code: "arbitrum", net: "sepolia", profile: "arbitrum-sepolia", label: "Arbitrum Sepolia", assets: Object.freeze(["ETH", "USDC"]), mainnet: false, fees: null }),
});
/** Backward-compatible views of the table (draft network -> MakerChain, and every asset offered somewhere). */
const P1_NETWORKS = Object.freeze(Object.fromEntries(Object.entries(MAKER_NETWORKS).map(([k, v]) => [k, v.chain])));
const P1_ASSETS = Object.freeze(["ETH", "USDC", "USDT"]);
/** Whether this build pins a swap contract there (the order book's spec): the L2 test networks have none yet, so they are not offered. */
function pinnedIn(n) {
  const ob = require("../../ui/app/lib/orderbook");
  const c = ob.CHAIN_SPECS[n.code];
  const net = c && c.networks ? c.networks[n.net] : null;
  return !!(net && net.pinnedContract);
}
const networkSpec = (network) => (typeof network === "string" && Object.prototype.hasOwnProperty.call(MAKER_NETWORKS, network) ? MAKER_NETWORKS[network] : null);
/** The engine's (chain, network) for an active swap -> the draft network key, or null for a market not offered here. */
const networkOfSwap = (code, net) => Object.keys(MAKER_NETWORKS).find((k) => MAKER_NETWORKS[k].code === (code || "eth") && MAKER_NETWORKS[k].net === net) || null;
/**
 * The Ethereum-type nodes the maker uses on a draft network: the program's own settings for that network's profile (eth.<profile>), never
 * another network's. The second is the one set, else a default (Sepolia has none in the settings' defaults; an L2 test network has none at
 * all). An unknown network has none. `ps` is ui/app/lib/programsettings (its default second nodes).
 */
function makerEthNodes(ethSettings, network, ps) {
  const spec = networkSpec(network);
  if (!spec) return { primary: null, secondary: null };
  const eth = ethSettings && typeof ethSettings === "object" ? ethSettings : {};
  const e = (Object.prototype.hasOwnProperty.call(eth, spec.profile) && eth[spec.profile]) || {};
  const extra = ps && ps.EXTRA_ETH_MAINNET_RPCS && Object.prototype.hasOwnProperty.call(ps.EXTRA_ETH_MAINNET_RPCS, spec.profile) ? ps.EXTRA_ETH_MAINNET_RPCS[spec.profile].rpc2 : null;
  const fallback2 = spec.profile === "production" ? (ps && ps.PRODUCTION_ETH_RPC2) || null : spec.profile === "sepolia" ? "https://rpc.sepolia.ethpandaops.io" : extra;
  return { primary: e.rpc || null, secondary: e.rpc2 || (e.rpc ? fallback2 : null) };
}
function ethFeeSettings(network) {
  const spec = networkSpec(network);
  return spec && spec.mainnet && spec.fees ? { ...spec.fees } : {};
}
const END_SOON_BLOCKS = 2880;
const BLOCKS_PER_DAY = 2880;
const ALLOWED_VAULT_WINDOW_DAYS = Object.freeze([1, 3, 7]);
const DEFAULT_VAULT_WINDOW_DAYS = 7;
/** Single-period ~7-day vault window (~20,160 blocks at 30 s/block): next_boundary_height == recover_at so no vault hits a 1-block period reset during its active window. */
const DEFAULT_VAULT_WINDOW_BLOCKS = BLOCKS_PER_DAY * DEFAULT_VAULT_WINDOW_DAYS;
const BALANCE_CACHE_TTL_MS = 5_000;
const RETIRED_BALANCE_CACHE_TTL_MS = 15_000;
const RETIRED_SYNC_CACHE_TTL_MS = 45_000;
const RPC_BALANCE_TIMEOUT_MS = 3_000;
const MAX_VAULT_FILE_BYTES = 4 * 1024 * 1024;
const MAX_RETIRED_ENTRIES = 200;
const MAX_WALLET_KEY_INDEX = 100_000; // matches swap-cli WalletKey::MAX_PREFERRED_INDEX
const RETIRED_FILENAME_RE = /^[A-Za-z0-9._-]{1,120}\.json$/;
const SAFE_WALLET_BASENAME_RE = /^[A-Za-z0-9._-]{1,120}$/;
const COLD_HEX_RE = /^[0-9a-fA-F]{64}$/;
// Exact IEEE-754 bounds for Parano1d native-asset carrier tag (bit 62 set, bit 63 clear)
const NATIVE_TAG_MIN = 4611686018427387904; // 2^62
const NATIVE_TAG_MAX = 9223372036854775808; // 2^63
const NOID_RE = /^(0|[1-9][0-9]{0,8})(\.[0-9]{1,6})?$/;
const NOID_ADDR_RE = /^(o1[0-9a-z]{20,90}|[0-9a-f]{64})$/;
const STOP_GRACE_MS = 15000;
const DRAIN_STATUS_TIMEOUT_MS = 3000;
const DEFAULT_AVG_SWAP_S = 45 * 60;
const MAX_RESTARTS = 5;
const RESTART_WINDOW_MS = 10 * 60 * 1000;
const RESTART_DELAY_MS = 3000;
const PRODUCER_RESTART_BASE_MS = 15000; // the quote producer: 15 s, 30 s, 1 min ... at most 5 min apart
const PRODUCER_RESTART_MAX_MS = 5 * 60 * 1000;
/** After a wake, the recovery request is sent again at most this often until the host acknowledges it. */
const RECOVER_RETRY_MS = 30_000;
// an error the running engine reported (not "the engine stopped") is news until the engine reports itself healthy again this long after it
const HOST_ERROR_HOLD_MS = 60_000;
const QUOTES_READ_MAX = 1024 * 1024;

class MakerControlError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "MakerControlError";
    this.status = status;
  }
}

/** "12.5" NOID -> "12500000" micro-NOID (string). */
function noidToMicro(text, label) {
  if (typeof text !== "string" || !NOID_RE.test(text)) throw new MakerControlError(`${label}: an amount of NOID like 250 or 12.5`);
  const [w, f = ""] = text.split(".");
  const v = BigInt(w) * 1_000_000n + BigInt((f + "000000").slice(0, 6));
  if (v <= 0n) throw new MakerControlError(`${label}: more than 0 NOID`);
  return v.toString();
}

/** The paths of the maker, all under <data>/maker. */
function makerPaths(dataDir) {
  const root = nodePath.join(dataDir, "maker");
  return Object.freeze({
    root,
    state: nodePath.join(root, "state"),
    vault: nodePath.join(root, "vault"),
    quotes: nodePath.join(root, "quotes"),
    sessions: nodePath.join(root, "sessions"),
    config: nodePath.join(root, "state", "maker-config.json"), // the CONFIRMED config: only requestLive writes it
    draftConfig: nodePath.join(root, "state", "maker-config.draft.json"), // drafts are checked here, never in the live file
    draftRustState: nodePath.join(root, "state", "maker-state.draft.json"),
    ui: nodePath.join(root, "state", "maker-ui.json"), // the confirmed draft's public fields (network, assets, price feed), for a relaunch
    executorState: nodePath.join(root, "state", "maker-executor-state.json"),
    rustState: nodePath.join(root, "state", "maker-state.json"),
    ledger: nodePath.join(root, "state", "ledger.json"),
    quotesFile: nodePath.join(root, "quotes", "quotes.json"),
    spendingWallet: nodePath.join(root, "vault", "spending.wallet"),
    hotAddress: nodePath.join(root, "vault", "hot-address.json"), // public: the address `wallet new` printed
    mmVault: nodePath.join(root, "vault", "mm-vault.json"),
    vaultRetired: nodePath.join(root, "vault", "retired"), // vaults replaced by "Start a new vault": kept for the cold key's sweep
    rustStateCarry: nodePath.join(root, "state", "maker-state.carry.json"), // what a retired engine state hands to the next one
  });
}

/**
 * Validates a page draft: sell-noid on a network of MAKER_NETWORKS, with the assets that network allows. Returns the normalized draft.
 * { network, assets[], budgetNoid, perSwapCapNoid, spreadBps, coldRecoveryAddress }
 */
function validateDraft(d) {
  if (!d || typeof d !== "object" || Array.isArray(d)) throw new MakerControlError("the draft must be an object");
  const allowed = new Set(["network", "assets", "budgetNoid", "perSwapCapNoid", "spreadBps", "coldRecoveryAddress", "priceUrl", "side", "vaultWindowDays"]);
  for (const k of Object.keys(d)) if (!allowed.has(k)) throw new MakerControlError(`unknown setting ${String(k).slice(0, 40)}`);
  if (d.side !== undefined && d.side !== "sell-noid") throw new MakerControlError("this version provides liquidity by selling NOID only");
  const spec = networkSpec(d.network);
  if (!spec) throw new MakerControlError("network: Ethereum, Base or Arbitrum (mainnet, or a test network)");
  if (!pinnedIn(spec)) throw new MakerControlError(`network: ${spec.label} is not available in this version (no swap contract is pinned there yet)`);
  const list = (sep) => (spec.assets.length > 1 ? `${spec.assets.slice(0, -1).join(", ")} ${sep} ${spec.assets[spec.assets.length - 1]}` : spec.assets[0]);
  if (!Array.isArray(d.assets) || d.assets.length === 0 || d.assets.length > 3) throw new MakerControlError(`assets: pick ${list("and/or")}`);
  const assets = [...new Set(d.assets)];
  const where = spec.code === "eth" ? "Ethereum L1" : spec.label;
  for (const a of assets) if (!spec.assets.includes(a)) throw new MakerControlError(`assets: ${list("and")} only (${where})`);
  const budget = noidToMicro(d.budgetNoid, "budget");
  const cap = noidToMicro(d.perSwapCapNoid, "per-swap cap");
  if (BigInt(cap) > BigInt(budget)) throw new MakerControlError("per-swap cap: at most the budget");
  if (!Number.isSafeInteger(d.spreadBps) || d.spreadBps < 10 || d.spreadBps > 2000) throw new MakerControlError("spread: 0.10 % to 20 % (10 to 2000 basis points)");
  if (typeof d.coldRecoveryAddress !== "string" || !NOID_ADDR_RE.test(d.coldRecoveryAddress)) throw new MakerControlError("cold recovery address: a Parano1d address (o1...)");
  // soak decision D1: no address means the built-in public sources (swap-cli --price-builtin); an address is an override
  const ownFeed = typeof d.priceUrl === "string" && d.priceUrl.trim() !== "" ? d.priceUrl.trim() : null;
  if (ownFeed !== null) {
    const priceUrl = priceUrlProblem(ownFeed);
    if (priceUrl) throw new MakerControlError(`price feed: ${priceUrl}`);
  } else if (d.priceUrl !== undefined && d.priceUrl !== null && typeof d.priceUrl !== "string") throw new MakerControlError("price feed: an https:// address, or empty for the built-in prices");
  let vaultWindowDays = null;
  if (d.vaultWindowDays !== undefined && d.vaultWindowDays !== null) {
    if (!Number.isSafeInteger(d.vaultWindowDays) || !ALLOWED_VAULT_WINDOW_DAYS.includes(d.vaultWindowDays)) {
      throw new MakerControlError("vaultWindowDays: choose 1, 3, or 7 days", 400);
    }
    vaultWindowDays = d.vaultWindowDays;
  }
  return { network: d.network, assets: assets.sort(), budgetMicro: budget, capMicro: cap, spreadBps: d.spreadBps, coldRecoveryAddress: d.coldRecoveryAddress, priceUrl: ownFeed, vaultWindowDays };
}

/** The price feed `maker run --price-url` reads (SafeTrade or the structured price JSON): https only, no credentials, no fragment. */
function priceUrlProblem(u) {
  if (typeof u !== "string" || u.length < 12 || u.length > 300 || /[\s\x00-\x1f]/.test(u)) return "an https:// address is required";
  let url;
  try {
    url = new URL(u);
  } catch {
    return "not an address";
  }
  if (url.protocol !== "https:") return "https:// only";
  if (url.username || url.password) return "no user name or password in the address";
  if (url.hash) return "no #fragment";
  return null;
}

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/** The settings fingerprint the confirmation binds: the config bytes AND the price feed the producer reads (it is not in the config). */
function bindHash(configBytes, priceUrl) {
  return crypto.createHash("sha256").update(configBytes).update("\0price_url=").update(String(priceUrl || "")).digest("hex");
}

/**
 * deps: {
 *   dataDir, tools (program.tools), vault (makerSecrets), dialog ({ confirm({ title, message, detail, confirmLabel }) -> boolean }),
 *   spawn (child_process.spawn-like), run (async (bin, args, { stdin }) -> { code, stdout, stderr }),
 *   execPath, hostScript, noid () -> { primary, secondary, remote } (the program's Parano1d settings), ethRpc () -> { primary, secondary },
 *   relays () -> [wss urls], updateStatus () -> { unsafeForNewSwaps }, makeDirs (dir) -> void (owner-only), fs, now, onChange (list), platform
 * }
 */
function createMakerControl(depsIn) {
  const platform = depsIn.platform || process.platform;
  const deps = {
    spawn: (bin, args, o) => childProcess.spawn(bin, args, o),
    ...depsIn,
  };
  if (typeof deps.run !== "function") deps.run = (bin, args, o) => runProcess(deps.spawn, platform, bin, args, o || {});
  const fs = deps.fs || nodeFs;
  const paths = makerPaths(deps.dataDir);
  const now = deps.now || (() => Date.now());
  const onChange = typeof deps.onChange === "function" ? deps.onChange : () => {};
  const rpcPost = depsIn.rpcPost === null ? null : typeof depsIn.rpcPost === "function" ? depsIn.rpcPost : nodecheck.httpPost;
  let balanceCache = null; // { key, atMs, hotWalletBalanceMicro, vaultBalanceMicro, ethHotBalanceWei }
  const retiredBalanceCache = new Map(); // key -> { atMs, liveBalanceMicro }
  const retiredMetaCache = new Map(); // filename -> { size, mtimeMs, parsed } (bounded to MAX_RETIRED_ENTRIES)
  const retiredMatchCache = new Map(); // key -> { atMs, hasMatchedLocalWallet, matchedWalletKind }
  const retiredSyncCache = new Map(); // filename -> atMs (bounded to 256)
  const retiredSyncInFlight = new Set(); // filenames currently running auto-sync
  const invalidateBalanceCache = () => {
    balanceCache = null;
  };

  let draft = null; // the normalized draft behind the checked draft config
  let configHash = null; // sha256 of the DRAFT config bytes swap-cli checked (what the next confirmation binds)
  let liveDraft = null; // the confirmed draft (the live config's)
  let serial = Promise.resolve(); // setDraft and requestLive run one at a time
  let recoveryOnly = false; // relaunch: the host watches active swaps, no new offers
  let checkErrors = [];
  let armedHash = null; // live mode is armed for exactly this hash
  let host = null; // { child, status, lastStatusAt }
  let producer = null;
  let runningNodesKey = null; // nodesKey() when the running host started
  let producerRestarts = 0; // since the last confirmed Go live
  let producerLastExit = null; // the last line the producer printed before it ended on its own
  const pauses = new Set();
  let drainStartedAt = null;
  let lastHostStatus = null;
  let lastError = null;
  let lastErrorAt = null; // ms, when lastError was set
  let lastErrorFromHost = false; // reported by the running engine (it clears itself once the engine is healthy again)
  let lastErrorSticky = false; // urgent/alert-class host error: never wiped by the 60s healthy auto-clear
  let lastErrorCode = null;
  let lastEthBalanceWei = null; // tracked across balanceCache invalidations so gas top-up detection never misses a baseline
  let lastEthBalanceAtGasAlert = null;
  let lastGasRequiredTotalWei = null; // structured committedEthWei + requiredWei (true total needed)
  let lastGasRequiredWei = null; // fallback parsed `required <N> wei` (only valid as total when activeSwaps === 0)
  let errorSinceLastStatus = false;
  const seenNeedsYou = new Set(); // swap_id + ":" + reason keys already alerted via OS notification
  /** The one notice the panel shows about the engine (null clears it). */
  const setLastError = (text, fromHost = false, sticky = false, code = null, { requiredTotalWei = null } = {}) => {
    if (text === null) {
      lastError = null;
      lastErrorAt = null;
      lastErrorFromHost = false;
      lastErrorSticky = false;
      lastErrorCode = null;
      lastEthBalanceAtGasAlert = null;
      lastGasRequiredTotalWei = null;
      lastGasRequiredWei = null;
      return;
    }
    const clean = scrubUrlsAndPaths(String(text)).trim().slice(0, 300) || null;
    if (clean === null) return;
    if (fromHost && !sticky && lastErrorSticky) {
      // Do not allow a routine non-sticky host error to overwrite or demote an active sticky alert error.
      return;
    }
    lastError = clean;
    lastErrorAt = now();
    lastErrorFromHost = fromHost === true;
    lastErrorSticky = fromHost === true && sticky === true;
    lastErrorCode = lastErrorSticky && typeof code === "string" && code ? code : null;
    if (lastErrorCode === "INSUFFICIENT_CLAIM_GAS") {
      const cachedEth = balanceCache && typeof balanceCache.ethHotBalanceWei === "string" ? balanceCache.ethHotBalanceWei : null;
      lastEthBalanceAtGasAlert = cachedEth !== null ? cachedEth : lastEthBalanceWei;
      const cleanReqTotal =
        typeof requiredTotalWei === "string" && /^\d+$/.test(requiredTotalWei.trim()) ? requiredTotalWei.trim() : null;
      if (cleanReqTotal !== null) {
        lastGasRequiredTotalWei = cleanReqTotal;
        lastGasRequiredWei = null;
      } else {
        const committedAndReq = /\bcommitted\s+(\d+)\)?\s*<\s*required\s+(\d+)\s+wei\b/i.exec(clean);
        if (committedAndReq) {
          lastGasRequiredTotalWei = (BigInt(committedAndReq[1]) + BigInt(committedAndReq[2])).toString();
          lastGasRequiredWei = committedAndReq[2];
        } else {
          lastGasRequiredTotalWei = null;
          const reqMatch = /\brequired\s+(\d+)\s+wei\b/i.exec(clean);
          lastGasRequiredWei = reqMatch ? reqMatch[1] : null;
        }
      }
    } else {
      lastEthBalanceAtGasAlert = null;
      lastGasRequiredTotalWei = null;
      lastGasRequiredWei = null;
    }
  };
  let resumeWaiting = new Set(); // reasons that lift once recovery-first has run
  let recoverSeq = 0; // bumped at each wake; the host acknowledges a number only after an active-swap pass that began after it
  let wake = null; // { seq, atMs, noidTip, sentAt }: what the latest wake still waits for
  let addressesCache = null; // { makerNoid, ethAddress } (public)
  let intentionalStop = false;
  let restarts = 0;
  let restartTimestamps = [];
  let hostGen = 0;
  let hostRestartCancel = null;
  let producerGen = 0;
  let producerRestartCancel = null;
  let hostExitWaiters = [];
  let statusWaiters = [];

  const clearHostRestartTimer = () => {
    hostGen += 1;
    if (typeof hostRestartCancel === "function") {
      const cancel = hostRestartCancel;
      hostRestartCancel = null;
      cancel();
    }
  };

  const clearProducerRestartTimer = () => {
    producerGen += 1;
    if (typeof producerRestartCancel === "function") {
      const cancel = producerRestartCancel;
      producerRestartCancel = null;
      cancel();
    }
  };

  const fireEngineStoppedAlert = (reasonText) => {
    if (typeof deps.alert !== "function") return;
    const active = activeSwaps();
    const sid = active.length && active[0] && typeof active[0].swap_id === "string" ? active[0].swap_id : null;
    try {
      deps.alert("alarm", {
        title: "Provide Liquidity stopped",
        message: scrubUrlsAndPaths(reasonText || "the liquidity engine stopped unexpectedly").trim().slice(0, 200),
        code: "ENGINE_STOPPED",
        swap_id: sid,
      });
    } catch {
      /* an alert that cannot be shown changes nothing */
    }
  };

  // after a restart the form shows the confirmed settings (public fields only); they must be checked again before anything goes live
  try {
    if (fs.existsSync(paths.ui)) {
      const pub = JSON.parse(fs.readFileSync(paths.ui, "utf8"));
      if (pub && Object.prototype.hasOwnProperty.call(P1_NETWORKS, pub.network)) {
        const normalizedPub = {
          ...pub,
          vaultWindowDays: Number.isSafeInteger(pub.vaultWindowDays) && pub.vaultWindowDays > 0 ? pub.vaultWindowDays : DEFAULT_VAULT_WINDOW_DAYS,
        };
        liveDraft = normalizedPub;
        draft = { ...normalizedPub };
      }
    }
  } catch {
    /* a damaged file: an empty form */
  }

  const ensureDirs = () => {
    for (const d of [paths.root, paths.state, paths.vault, paths.quotes, paths.sessions]) {
      if (typeof deps.makeDirs === "function") deps.makeDirs(d);
      else {
        fs.mkdirSync(d, { recursive: true, mode: 0o700 });
        if (platform !== "win32") fs.chmodSync(d, 0o700);
      }
    }
  };

  const swapCli = () => {
    const b = deps.tools && Array.isArray(deps.tools.swapCli) ? deps.tools.swapCli[0] : null;
    if (!b) throw new MakerControlError("swap-cli is not available", 503);
    return b;
  };

  /** The vault passphrase as a fresh Buffer of 64 hex bytes (from maker-vault-pass), for one --passphrase-stdin call. */
  const withVaultPass = async (fn) => {
    const sec = deps.vault.makerSecrets();
    let pass = null;
    try {
      pass = Buffer.alloc(65);
      makerkeys.hexInto(pass, 0, sec.vaultPass);
      pass[64] = 0x0a;
      return await fn(pass);
    } finally {
      makerkeys.zeroSecrets(sec);
      if (pass) pass.fill(0);
    }
  };

  /** The hot wallet (mm_vault spending key) is a swap-cli wallet file under <data>/maker/vault, sealed with maker-vault-pass. Its address
   * is what `wallet new` prints; it is kept in vault/hot-address.json (public). `create: false` answers null when there is none yet. */
  const hotAddress = async ({ create = true } = {}) => {
    if (fs.existsSync(paths.hotAddress)) {
      let a = null;
      try {
        a = JSON.parse(fs.readFileSync(paths.hotAddress, "utf8")).address;
      } catch {
        a = null;
      }
      if (typeof a === "string" && NOID_ADDR_RE.test(a) && fs.existsSync(paths.spendingWallet)) return a;
      throw new MakerControlError("the hot wallet record is damaged", 500);
    }
    if (fs.existsSync(paths.spendingWallet)) throw new MakerControlError("the hot wallet has no address record", 500);
    if (!create) return null;
    const r = await withVaultPass((pass) => deps.run(swapCli(), ["wallet", "new", "--out", paths.spendingWallet, "--passphrase-stdin"], { stdin: pass }));
    if (!r || r.code !== 0) throw new MakerControlError("the hot wallet could not be made", 500);
    let addr = null;
    try {
      addr = JSON.parse(String(r.stdout)).address;
    } catch {
      addr = null;
    }
    if (typeof addr !== "string" || !NOID_ADDR_RE.test(addr)) throw new MakerControlError("the hot wallet address could not be read", 500);
    writeOwnerOnly(fs, paths.hotAddress, Buffer.from(JSON.stringify({ address: addr }) + "\n", "utf8"), platform);
    return addr;
  };

  /** The Ethereum hot wallet address (maker-eth key): public, computed in main. Cached by vault.keyCheck() and invalidated if the vault changes. */
  let cachedEthAddress = null;
  const ethAddress = () => {
    const hasKeyCheck = !!(deps.vault && typeof deps.vault.keyCheck === "function");
    const kc = hasKeyCheck ? deps.vault.keyCheck() : null;
    if (kc !== null && cachedEthAddress && cachedEthAddress.keyCheck === kc) {
      return cachedEthAddress.address;
    }
    const sec = deps.vault.makerSecrets();
    try {
      const address = makerkeys.ethAddressOf(sec.eth);
      cachedEthAddress = kc !== null ? { keyCheck: kc, address } : null;
      return address;
    } finally {
      makerkeys.zeroSecrets(sec);
    }
  };

  /** Live mode off (drain finished, restarts exhausted): "Go live" is offered again for the checked draft. */
  const disarm = (why) => {
    clearHostRestartTimer();
    armedHash = null;
    if (why) setLastError(why);
    for (const r of [PAUSE.drain, PAUSE.edited]) pauses.delete(r);
  };

  /** The vault's own parameters when it exists (they fix budget, cap, hot and cold keys), else null. */
  const vaultParams = () => {
    if (!fs.existsSync(paths.mmVault)) return null;
    try {
      const v = JSON.parse(fs.readFileSync(paths.mmVault, "utf8"));
      return v && v.params && typeof v.params === "object" ? v.params : null;
    } catch {
      throw new MakerControlError("the vault file cannot be read", 500);
    }
  };

  /**
   * The vault's cold recovery address (`params.recovery_key_hex`), which sell-noid HTLCs MUST use as `alice_noid` / `recovery_recipient`
   * so refunded NOID never bypasses the vault budget (`mm-vault fund-htlc` enforces this). Fails closed if missing, invalid, equal to
   * the hot spending key, or inconsistent with `expectedCold`.
   */
  const vaultRecoveryAddress = (expectedCold = null, hot = null) => {
    const vp = vaultParams();
    const rec = vp && typeof vp.recovery_key_hex === "string" ? vp.recovery_key_hex : null;
    if (!rec || !NOID_ADDR_RE.test(rec)) throw new MakerControlError("the vault has no valid cold recovery address", 500);
    if (expectedCold !== null && expectedCold !== undefined && rec !== expectedCold) {
      throw new MakerControlError("the vault cold recovery address does not match the confirmed settings", 409);
    }
    if (vp.spending_key_hex && rec === vp.spending_key_hex) {
      throw new MakerControlError("the vault cold recovery address must not be the spending key", 500);
    }
    if (hot && rec === hot) {
      throw new MakerControlError("the vault cold recovery address must not be the hot wallet", 500);
    }
    return rec;
  };

  const serialized = (fn) => {
    const run = serial.then(fn, fn);
    serial = run.catch(() => {});
    return run;
  };

  /**
   * Turns the draft into a CHECKED DRAFT config (state/maker-config.draft.json): `maker init` writes it, the markets are set for P1, `maker
   * check` validates it. The live config is not touched: only a confirmation (requestLive) promotes a draft. While live, a draft that differs
   * from the confirmed config holds new offers ("settings_changed") until it is confirmed: an edit disarms.
   */
  function setDraft(raw) {
    return serialized(async () => {
      const d = validateDraft(raw);
      if (typeof deps.ethRpc === "function" && !nodesFor(d.network)) {
        throw new MakerControlError(`no ${MAKER_NETWORKS[d.network].label} node is set: add one under Settings, Advanced (Ethereum nodes, ${MAKER_NETWORKS[d.network].profile})`, 409);
      }
      ensureDirs();
      const hot = await hotAddress({ create: true });
      if (hot === d.coldRecoveryAddress) throw new MakerControlError("the cold recovery address must not be the hot wallet");
      const chain = P1_NETWORKS[d.network];
      const vp = vaultParams();
      const chosenDays = d.vaultWindowDays ?? (vp && Number.isSafeInteger(vp.start_height) && Number.isSafeInteger(vp.recover_at) && vp.recover_at > vp.start_height ? Math.max(1, Math.round((vp.recover_at - vp.start_height) / BLOCKS_PER_DAY)) : DEFAULT_VAULT_WINDOW_DAYS);
      const windowBlocks = chosenDays * BLOCKS_PER_DAY;
      let start;
      let period = windowBlocks;
      let recoverAt;
      if (vp) {
        const fixed = [];
        if (vp.spending_key_hex !== hot) fixed.push("hot wallet");
        if (vp.recovery_key_hex !== d.coldRecoveryAddress) fixed.push(`cold recovery address (${vp.recovery_key_hex})`);
        if (String(vp.budget_micronoid) !== d.budgetMicro) fixed.push(`budget (${microText(String(vp.budget_micronoid))} NOID)`);
        if (String(vp.max_payout_micronoid) !== d.capMicro) fixed.push(`per-swap cap (${microText(String(vp.max_payout_micronoid))} NOID)`);
        if (d.vaultWindowDays !== null && Number.isSafeInteger(vp.start_height) && Number.isSafeInteger(vp.recover_at) && vp.recover_at - vp.start_height !== windowBlocks) {
          fixed.push(`vault duration (${Math.max(1, Math.round((vp.recover_at - vp.start_height) / BLOCKS_PER_DAY))} days)`);
        }
        if (fixed.length) {
          throw new MakerControlError(`the vault already made fixes the ${fixed.join(", ")}; changing them needs a new vault, which this version does not make while one exists`, 409);
        }
        start = vp.start_height;
        period = vp.period_blocks;
        recoverAt = vp.recover_at;
      } else {
        const tip = typeof deps.noidTip === "function" ? deps.noidTip() : null;
        if (!Number.isSafeInteger(tip) || tip <= 0) throw new MakerControlError("the Parano1d node's height is not known yet: check the node settings and try again", 503);
        start = tip;
        period = windowBlocks;
        recoverAt = tip + windowBlocks;
      }
      const dResolved = { ...d, vaultWindowDays: chosenDays };
      const init = await deps.run(
        swapCli(),
        [
          "maker", "init", "--out", paths.draftConfig, "--state", paths.draftRustState,
          "--spending-key", hot, "--recovery-key", d.coldRecoveryAddress,
          "--chain", chain, "--asset", d.assets[0].toLowerCase(),
          "--start-height", String(start), "--period-blocks", String(period), "--recover-at", String(recoverAt),
          "--budget-micronoid", d.budgetMicro, "--max-payout-micronoid", d.capMicro,
          "--require-dual-rpc", "--force",
        ],
        {},
      );
      // init's fresh state stays beside the draft: the first promotion makes it the live engine's, which is never overwritten after
      draft = dResolved;
      invalidateBalanceCache();
      if (!init || init.code !== 0) {
        configHash = null;
        checkErrors = [firstLine(init && init.stderr) || "the settings were refused"];
        holdIfEdited();
        return { ok: false, errors: checkErrors };
      }
      const cfg = JSON.parse(fs.readFileSync(paths.draftConfig, "utf8"));
      const template = Array.isArray(cfg.markets) && cfg.markets[0] ? cfg.markets[0] : null;
      if (!template) throw new MakerControlError("the config has no market", 500);
      cfg.markets = d.assets.map((a) => ({
        ...template,
        chain,
        asset: a.toLowerCase(),
        enabled: true,
        buy_noid_enabled: false, // P1: sell-noid only
        sell_noid_enabled: true,
        base_spread_bps: d.spreadBps,
      }));
      if (cfg.risk && typeof cfg.risk === "object") {
        cfg.risk.max_single_swap_noid_micro = Number(d.capMicro);
        cfg.risk.max_total_open_noid_micro = Number(d.budgetMicro);
        cfg.risk.require_dual_rpc = true;
      }
      const bytes = Buffer.from(JSON.stringify(cfg, null, 2) + "\n", "utf8");
      writeOwnerOnly(fs, paths.draftConfig, bytes, platform);
      const check = await deps.run(swapCli(), ["maker", "check", "--config", paths.draftConfig], {});
      if (!check || check.code !== 0) {
        configHash = null;
        checkErrors = [firstLine(check && check.stderr) || "swap-cli maker check refused the settings"];
        holdIfEdited();
        return { ok: false, errors: checkErrors };
      }
      // T_slack: on a network whose swap windows cannot leave the deadline slack, every take would be declined; refuse it here
      const slack = await takeSlackAtTip(chain);
      if (!slack.ok) {
        configHash = null;
        checkErrors = [slack.message];
        holdIfEdited();
        return { ok: false, errors: checkErrors };
      }
      const live = await liveTickCheck(d);
      if (!live.ok) {
        configHash = null;
        checkErrors = live.errors;
        holdIfEdited();
        return { ok: false, errors: checkErrors };
      }
      configHash = bindHash(bytes, d.priceUrl);
      checkErrors = [];
      holdIfEdited();
      return { ok: true, hash: configHash, ethAddress: ethAddress(), hotAddress: hot };
    });
  }

  /** `swap-cli maker take-check` for `chain` at the Parano1d tip: `{ ok: true }` or `{ ok: false, message }` (a sentence for the panel). */
  async function takeSlackAtTip(chain) {
    let tip = null;
    try {
      tip = typeof deps.noidTip === "function" ? deps.noidTip() : null;
    } catch {
      tip = null;
    }
    if (!Number.isSafeInteger(tip) || tip <= 0) return { ok: false, message: "the Parano1d node's height is not known yet: check the node settings and try again" };
    let out = null;
    try {
      const r = await deps.run(swapCli(), ["maker", "take-check", "--chain", chain, "--noid-tip", String(tip)], {});
      out = r && r.code === 0 ? JSON.parse(String(r.stdout || "")) : null;
    } catch {
      out = null;
    }
    if (out && out.ok === true) return { ok: true };
    const why = out && typeof out.reason === "string" ? scrubUrlsAndPaths(out.reason).trim().slice(0, 240) || "the deadline check could not be made" : "the deadline check could not be made";
    return { ok: false, message: `Takes on ${chain} would all be declined by the deadline slack rule: ${why}` };
  }

  /** An edit disarms: while live, a checked draft that is not the confirmed config holds new offers until it is confirmed. */
  const holdIfEdited = () => {
    if (armedHash === null) return;
    setPause(PAUSE.edited, configHash !== armedHash);
  };

  /** Re-reads the config file: if its bytes no longer hash to the armed hash, live mode is off (an edit from anywhere disarms). */
  const configStillArmed = () => {
    if (!armedHash) return false;
    try {
      return !!liveDraft && bindHash(fs.readFileSync(paths.config), liveDraft.priceUrl) === armedHash;
    } catch {
      return false;
    }
  };

  /** The fingerprint of the confirmed (live) settings, armed or not: clear-halt and mark-handled bind to it, also after a relaunch. */
  const liveHash = () => {
    if (!liveDraft) return null;
    try {
      return bindHash(fs.readFileSync(paths.config), liveDraft.priceUrl);
    } catch {
      return null;
    }
  };

  const confirm = async (what, hash, extra) => {
    if (!deps.dialog || typeof deps.dialog.confirm !== "function") return false;
    return (
      (await Promise.resolve(
        deps.dialog.confirm({
          title: "Provide Liquidity",
          message: what,
          detail: `${extra ? extra + "\n\n" : ""}Settings fingerprint: ${hash.slice(0, 16)}`,
          confirmLabel: what.startsWith("Go live") ? "Go live" : "Confirm",
        }),
      )) === true
    );
  };

  const withSettings = (fn) => (typeof deps.withSettings === "function" ? deps.withSettings(fn) : fn());

  const unsafeNow = () => {
    try {
      const u = typeof deps.updateStatus === "function" ? deps.updateStatus() : null;
      return !!u && u.unsafeForNewSwaps === true;
    } catch {
      return false;
    }
  };

  const sendHost = (obj) => {
    if (!host || !host.child || !host.child.stdin || host.child.stdin.destroyed) return false;
    try {
      host.child.stdin.write(JSON.stringify(obj) + "\n");
      return true;
    } catch {
      return false;
    }
  };

  const setPause = (reason, on) => {
    const had = pauses.has(reason);
    if (on && !had) {
      pauses.add(reason);
      sendHost({ op: "pause", reason });
    } else if (!on && had) {
      pauses.delete(reason);
      sendHost({ op: "resume", reason });
    }
    onChange(atStake());
  };

  /** What the running engine read at its start: the nodes and relays. A change in the program's settings restarts it (nodesChanged). */
  function nodesKey() {
    return withSettings(() => {
      const noid = deps.noid() || {};
      const eth = (typeof deps.ethRpc === "function" ? deps.ethRpc(liveDraft ? liveDraft.network : null) : null) || {};
      const relays = typeof deps.relays === "function" ? deps.relays() : [];
      return JSON.stringify([noid.primary || null, noid.secondary || null, noid.remote === true, eth.primary || null, eth.secondary || null, relays]);
    });
  }

  function startHost() {
    if (host) return;
    clearHostRestartTimer();
    intentionalStop = false;
    const { noid, eth, relays } = withSettings(() => {
      runningNodesKey = nodesKey();
      return {
        noid: deps.noid(),
        eth: (typeof deps.ethRpc === "function" ? deps.ethRpc(liveDraft ? liveDraft.network : null) : null) || {},
        relays: typeof deps.relays === "function" ? deps.relays() : [],
      };
    });
    const primaryNoid = typeof noid.primary === "string" ? noid.primary.trim() : "";
    const secondaryNoid = typeof noid.secondary === "string" ? noid.secondary.trim() : "";
    const submitRpcs = primaryNoid && secondaryNoid && secondaryNoid !== primaryNoid ? [primaryNoid, secondaryNoid] : [];
    // the secrets first: a locked vault throws here, before any child exists
    const sec = deps.vault.makerSecrets();
    let line = null;
    try {
      line = makerkeys.buildInitLine(
        {
          makerDir: paths.root,
          live: true,
          recoveryOnly,
          remoteNoid: noid.remote === true,
          relays,
          vaultPath: paths.mmVault,
          spendingWallet: paths.spendingWallet,
          tools: deps.tools,
          addresses: addressesCache || {},
          cli: { noidRpc: noid.primary, noidRpc2: noid.secondary, submitRpcs, ethRpc: eth.primary || null, ethRpc2: eth.secondary || null, requireDualNode: true, ...ethFeeSettings(liveDraft ? liveDraft.network : null) },
          limits: outflowLimits(liveDraft, noid.remote ? 1 : 4),
          allowProduction: !!liveDraft && !!networkSpec(liveDraft.network) && networkSpec(liveDraft.network).mainnet === true,
          pausedAtStart: [...pauses],
        },
        sec,
      );
    } finally {
      makerkeys.zeroSecrets(sec);
    }
    let child;
    let handedOff = false;
    // why this child stopped: its last reported error, else the last line it wrote to stderr (kept for the panel, never logged)
    let childError = null;
    let errTail = "";
    let exited = false;
    const exitReason = () => childError || lastStderrLine(errTail);
    const handleHostExit = (code) => {
      if (exited) return;
      exited = true;
      if (host && host.child === child) host = null;
      const waiters = hostExitWaiters;
      hostExitWaiters = [];
      for (const w of waiters) w();
      const sWaiters = statusWaiters;
      statusWaiters = [];
      for (const w of sWaiters) w(false);
      stopProducer();
      // SIGKILL-safe restart: the state file and the ledger are on disk, and the new host is recovery-first (executor.start).
      // Active swaps keep their claim/refund deadlines only if the engine runs, so an unexpected exit while armed restarts it.
      const wanted = (armedHash !== null && configStillArmed()) || recoveryOnly;
      const tNow = now();
      restartTimestamps = restartTimestamps.filter((ts) => tNow - ts >= 0 && tNow - ts < RESTART_WINDOW_MS);
      restarts = restartTimestamps.length;
      if (!intentionalStop && wanted && restarts < MAX_RESTARTS) {
        restartTimestamps.push(tNow);
        restarts = restartTimestamps.length;
        const why = exitReason();
        setLastError(`the liquidity engine stopped unexpectedly${why ? ` (${why})` : ""}; it restarted recovery-first`);
        clearHostRestartTimer();
        const myGen = hostGen;
        let cancelled = false;
        const t = (deps.setTimeout || setTimeout)(() => {
          if (cancelled || myGen !== hostGen) return;
          hostRestartCancel = null;
          if (!host && !intentionalStop && ((armedHash !== null && configStillArmed()) || recoveryOnly)) {
            try {
              startHost();
              if (!producer && !recoveryOnly) startProducer();
            } catch (e) {
              const rWhy = scrubUrlsAndPaths(String((e && e.message) || e || "restart failed")).trim().slice(0, 200);
              const suffix = rWhy ? ` (${rWhy})` : "";
              const msg =
                armedHash !== null
                  ? `the liquidity engine could not restart${suffix}; check the settings and go live again`
                  : `the liquidity engine could not restart${suffix}; open Provide Liquidity to start it again`;
              if (armedHash !== null) disarm(msg);
              else setLastError(msg);
              recoveryOnly = false;
              fireEngineStoppedAlert(msg);
              onChange(atStake());
            }
          }
        }, RESTART_DELAY_MS);
        if (t && typeof t.unref === "function") t.unref();
        hostRestartCancel = () => {
          cancelled = true;
          try {
            (deps.clearTimeout || clearTimeout)(t);
          } catch {
            /* custom timer without clearTimeout */
          }
        };
      } else if (!intentionalStop && (code !== 0 || wanted)) {
        const why = exitReason();
        const suffix = why ? ` (${why})` : "";
        const msg =
          armedHash !== null
            ? `the liquidity engine kept stopping${suffix}; check the settings and go live again`
            : `the liquidity engine stopped${suffix}; open Provide Liquidity to start it again`;
        if (armedHash !== null) disarm(msg);
        else setLastError(msg);
        recoveryOnly = false;
        fireEngineStoppedAlert(msg);
      }
      onChange(atStake());
    };
    try {
      child = deps.spawn(deps.execPath, [deps.hostScript], {
        env: minimalEnv(platform, { ELECTRON_RUN_AS_NODE: "1" }),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      host = { child, startedAt: now() };
      if (child.stdin && typeof child.stdin.on === "function") child.stdin.on("error", () => {});
      if (typeof child.on === "function") {
        child.on("error", (err) => {
          childError = scrubUrlsAndPaths(String((err && err.message) || err || "spawn failed")).trim().slice(0, 200);
          handleHostExit(-1);
        });
      }
      let scrubbed = false;
      const scrubLine = () => {
        if (!scrubbed) {
          scrubbed = true;
          line.fill(0);
        }
      };
      try {
        // Zero-fill only after async uv_write completes (A-H2); never mutate the Buffer while in flight.
        child.stdin.write(line, scrubLine);
        handedOff = true;
      } catch (e) {
        if (host && host.child === child) host = null;
        try {
          if (typeof child.kill === "function") child.kill();
        } catch {
          /* ignore */
        }
        throw e;
      }
    } finally {
      if (!handedOff) line.fill(0);
    }
    let buf = "";
    child.stdout.on("data", (c) => {
      buf += c.toString("utf8");
      if (buf.length > 1 << 20) buf = "";
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const l = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let msg;
        try {
          msg = JSON.parse(l);
        } catch {
          continue;
        }
        if (msg && msg.type === "error" && msg.message) childError = scrubUrlsAndPaths(String(msg.message)).trim().slice(0, 200);
        onHostMessage(msg);
      }
    });
    if (child.stderr) {
      child.stderr.on("data", (c) => {
        errTail = (errTail + c.toString("utf8")).slice(-4096);
      });
    }
    child.on("exit", (code) => handleHostExit(code));
  }

  function onHostMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if ((msg.type === "status" || msg.type === "ready") && msg.status) {
      // a new halt is news the person must see even with the window closed: one fixed-text OS alert (no error text in it)
      const wasHalted = !!(lastHostStatus && lastHostStatus.halted === true);
      const hadPrevStatus = lastHostStatus !== null;
      const prevActiveIds = new Set(
        lastHostStatus && Array.isArray(lastHostStatus.activeSwaps)
          ? lastHostStatus.activeSwaps.map((s) => s && s.swap_id).filter(Boolean)
          : [],
      );
      const prevActiveCount = prevActiveIds.size;
      const nextActiveList = Array.isArray(msg.status.activeSwaps) ? msg.status.activeSwaps : [];
      const nextActiveIds = new Set(nextActiveList.map((s) => s && s.swap_id).filter(Boolean));
      const nextActiveCount = nextActiveList.length;
      const newError = errorSinceLastStatus;
      errorSinceLastStatus = false;
      lastHostStatus = msg.status;
      if (hadPrevStatus && typeof deps.alert === "function") {
        let newTakenId = null;
        for (const id of nextActiveIds) {
          if (!prevActiveIds.has(id)) {
            newTakenId = id;
            break;
          }
        }
        if (newTakenId !== null) {
          try {
            deps.alert("maker_offer_taken", { swap_id: newTakenId });
          } catch {
            /* ignore */
          }
        }
        if (prevActiveCount > nextActiveCount && msg.status.halted !== true && !newError) {
          let doneSwapId = null;
          for (const id of prevActiveIds) {
            if (!nextActiveIds.has(id)) {
              doneSwapId = id;
              break;
            }
          }
          try {
            deps.alert("maker_swap_done", doneSwapId ? { swap_id: doneSwapId } : undefined);
          } catch {
            /* ignore */
          }
        }
      }
      if (msg.status.halted === true && !wasHalted && typeof deps.alert === "function") {
        try {
          deps.alert("maker_halted");
        } catch {
          /* an alert that cannot be shown changes nothing */
        }
      }
      // H4: notify once per new needsYou entry (even when halted === false)
      const statusNeedsYou = Array.isArray(msg.status.needsYou)
        ? msg.status.needsYou.filter((n) => n && typeof n === "object")
        : Array.isArray(msg.status.activeSwaps)
          ? msg.status.activeSwaps
              .filter((s) => s && s.needs_you === true)
              .map((s) => ({ swap_id: s.swap_id, reason: s.reason || "needs a decision" }))
          : [];
      const currentNeedsKeys = new Set();
      for (const n of statusNeedsYou) {
        const sid = typeof n.swap_id === "string" ? n.swap_id : "";
        const rawReason = typeof n.reason === "string" && n.reason.trim() ? n.reason : "needs a decision";
        const key = `${sid}:${rawReason}`;
        currentNeedsKeys.add(key);
        if (!seenNeedsYou.has(key)) {
          seenNeedsYou.add(key);
          if (typeof deps.alert === "function") {
            try {
              deps.alert("needs_you", {
                title: "Provide Liquidity needs attention",
                message: scrubUrlsAndPaths(rawReason).trim().slice(0, 200) || "needs a decision",
                swap_id: sid || null,
              });
            } catch {
              /* an alert that cannot be shown changes nothing */
            }
          }
        }
      }
      for (const existing of seenNeedsYou) {
        if (!currentNeedsKeys.has(existing)) seenNeedsYou.delete(existing);
      }
      // a host that came up is running now: an earlier notice about the engine stopping (or failing to start) is out of date
      if (msg.type === "ready") setLastError(null);
      // sticky INSUFFICIENT_CLAIM_GAS clears when an active swap finishes cleanly (freeing committed gas) without halting or new errors
      else if (lastErrorSticky && lastErrorCode === "INSUFFICIENT_CLAIM_GAS" && prevActiveCount > nextActiveCount && msg.status.halted !== true && statusNeedsYou.length === 0 && !newError) setLastError(null);
      // an error the engine reported is over once it reports itself healthy (no halt, no wait, no lagging node) a while later —
      // never wipe sticky alert-class errors (e.g. INSUFFICIENT_CLAIM_GAS, COLD_RECOVERY_REQUIRED) while the condition persists
      else if (lastErrorFromHost && !lastErrorSticky && msg.status.halted !== true && !msg.status.waiting && !msg.status.nodeLag && statusNeedsYou.length === 0 && now() - lastErrorAt >= HOST_ERROR_HOLD_MS) setLastError(null);
      // recovery-first after a wake: the held reasons lift only once recoveredSinceWake() holds
      if (resumeWaiting.size > 0) {
        if (recoveredSinceWake(msg.status)) {
          for (const r of resumeWaiting) setPause(r, false);
          resumeWaiting = new Set();
          wake = null;
        } else if (wake && !(Number.isSafeInteger(msg.status.recoveredSeq) && msg.status.recoveredSeq >= wake.seq)) {
          // a new host (its count starts at 0) or a pass that failed: ask again, at most every RECOVER_RETRY_MS
          if (msg.type === "ready" || now() - wake.sentAt >= RECOVER_RETRY_MS) {
            wake.sentAt = now();
            sendHost({ op: "recover", seq: wake.seq });
          }
        }
      }
      // Healthy uptime window resets the crash-loop counter so isolated exits over days/weeks never permanently disarm the maker.
      if (host && msg.status.halted !== true && now() - host.startedAt >= RESTART_WINDOW_MS) {
        restartTimestamps = [];
        restarts = 0;
      }
      const none = Array.isArray(msg.status.activeSwaps) && msg.status.activeSwaps.length === 0;
      if (drainStartedAt !== null && none) {
        drainStartedAt = null;
        disarm(null);
        stopChildren();
      } else if (recoveryOnly && none && msg.status.recoveryPending === false) {
        recoveryOnly = false; // relaunch check done: nothing to watch
        pauses.delete(PAUSE.relaunch);
        stopChildren();
      }
      const sWaiters = statusWaiters;
      statusWaiters = [];
      for (const w of sWaiters) w(true);
      onChange(atStake());
    } else if (msg.type === "alert") {
      const a = msg.alert && typeof msg.alert === "object" ? msg.alert : msg;
      const code = typeof a.code === "string" && a.code.trim() ? a.code.trim().toUpperCase().slice(0, 64) : "ALERT";
      const rawMsg =
        typeof a.message === "string" && a.message.trim()
          ? a.message
          : typeof msg.message === "string" && msg.message.trim()
            ? msg.message
            : code || "Liquidity engine needs attention";
      const cleanMsg = scrubUrlsAndPaths(rawMsg).trim().slice(0, 200) || "Liquidity engine needs attention";
      const rawTitle =
        typeof a.title === "string" && a.title.trim()
          ? a.title
          : typeof msg.title === "string" && msg.title.trim()
            ? msg.title
            : "Provide Liquidity needs attention";
      const cleanTitle = scrubUrlsAndPaths(rawTitle).trim().slice(0, 120) || "Provide Liquidity needs attention";
      const rawReqTotal =
        typeof a.requiredTotalWei === "string" && /^\d+$/.test(a.requiredTotalWei.trim())
          ? a.requiredTotalWei.trim()
          : typeof msg.requiredTotalWei === "string" && /^\d+$/.test(msg.requiredTotalWei.trim())
            ? msg.requiredTotalWei.trim()
            : null;
      errorSinceLastStatus = true;
      setLastError(cleanMsg, true, true, code, { requiredTotalWei: rawReqTotal });
      if (typeof deps.alert === "function") {
        try {
          deps.alert("alarm", {
            title: cleanTitle,
            message: cleanMsg,
            code,
            swap_id: typeof a.swap_id === "string" ? a.swap_id : null,
          });
        } catch {
          /* an alert that cannot be shown changes nothing */
        }
      }
      onChange(atStake());
    } else if (msg.type === "error") {
      const rawCode = typeof msg.code === "string" && msg.code.trim() ? msg.code.trim().toUpperCase().slice(0, 64) : null;
      const inferred = /\b(INSUFFICIENT_CLAIM_GAS|COLD_RECOVERY_REQUIRED)\b/.exec(String(msg.message || ""));
      const code = rawCode || (inferred ? inferred[1] : null);
      const sticky = isStickyErrorMsg(msg);
      const cleanMsg = scrubUrlsAndPaths(String(msg.message || "error")).trim().slice(0, 200) || "error";
      const rawReqTotal =
        typeof msg.requiredTotalWei === "string" && /^\d+$/.test(msg.requiredTotalWei.trim())
          ? msg.requiredTotalWei.trim()
          : null;
      errorSinceLastStatus = true;
      setLastError(cleanMsg, true, sticky, code, { requiredTotalWei: rawReqTotal });
      onChange(atStake());
    }
  }

  /** The price and node flags `maker run` (and the settings check's one live tick) read, for the draft `d`. */
  function sourceArgs(d) {
    const noid = deps.noid();
    const eth = (typeof deps.ethRpc === "function" ? deps.ethRpc(d ? d.network : null) : null) || {};
    const args = [];
    if (d && d.priceUrl) args.push("--price-url", d.priceUrl);
    else args.push("--price-builtin");
    if (noid.primary) args.push("--noid-rpc", noid.primary);
    if (noid.secondary) args.push("--noid-rpc-2", noid.secondary);
    if (eth.primary) args.push("--eth-rpc", eth.primary);
    if (eth.secondary) args.push("--eth-rpc-2", eth.secondary);
    // swap-cli's own TCP transport speaks plain http to loopback nodes only: any https address (feed, nodes, the built-in sources) goes through curl
    if (!(d && d.priceUrl) || [d && d.priceUrl, noid.primary, noid.secondary, eth.primary, eth.secondary].some((u) => typeof u === "string" && /^https:/i.test(u))) args.push("--transport", "curl");
    return args;
  }

  /**
   * One live-rules tick of the checked draft, written nowhere (no --write, no --quotes-out): what the producer would say after Go live
   * (both nodes, both Ethereum nodes, the price, the live-only rules such as an observed USDC price). Sepolia soak: Check settings passed
   * and the engine refused later. `{ ok: true }` or `{ ok: false, errors }`.
   */
  async function liveTickCheck(d) {
    let r;
    try {
      r = await deps.run(swapCli(), ["maker", "tick", "--config", paths.draftConfig, "--state", paths.draftRustState, "--live", "--i-understand-live-maker", ...sourceArgs(d), "--rpc-timeout", "20"], {});
    } catch (e) {
      return { ok: false, errors: [`the live check could not run: ${scrubUrlsAndPaths(String((e && e.message) || e)).trim().slice(0, 160)}`] };
    }
    let rep = null;
    try {
      rep = r && r.code === 0 ? JSON.parse(String(r.stdout || "")) : null;
    } catch {
      rep = null;
    }
    if (!rep) return { ok: false, errors: [firstLine(r && r.stderr) || "the live check failed"] };
    if (rep.halted === true || rep.mode !== "live") {
      const why = (Array.isArray(rep.halt_reasons) ? rep.halt_reasons : []).filter((x) => typeof x === "string" && x).map((x) => scrubUrlsAndPaths(x).trim().slice(0, 240));
      return { ok: false, errors: why.length ? why.slice(0, 4) : ["the engine would not go live with these settings"] };
    }
    if (Array.isArray(rep.planned_quotes) && rep.planned_quotes.length === 0) {
      const warn = (Array.isArray(rep.warnings) ? rep.warnings : []).filter((x) => typeof x === "string" && x).map((x) => scrubUrlsAndPaths(x).trim().slice(0, 240));
      if (warn.some((w) => /suppressed/i.test(w))) {
        return {
          ok: false,
          errors: [
            "These settings would post 0 offers right now (raise Max per swap or Margin so the spread covers network gas).",
            ...warn.slice(0, 2),
          ],
        };
      }
    }
    return { ok: true };
  }

  function startProducer() {
    if (producer) return;
    clearProducerRestartTimer();
    const args = [
      "maker", "run", "--config", paths.config, "--state", paths.rustState, "--quotes-out", paths.quotesFile,
      "--write", "--live", "--i-understand-live-maker", "--interval-secs", "30",
      ...sourceArgs(liveDraft),
    ];
    const child = deps.spawn(swapCli(), args, { env: minimalEnv(platform, {}), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    producer = { child };
    let errTail = "";
    let spawnErr = null;
    let producerExited = false;
    const handleProducerExit = () => {
      if (producerExited) return;
      producerExited = true;
      if (!producer || producer.child !== child) return; // stopped on purpose (stopProducer cleared it first)
      producer = null;
      // `maker run` ends itself after its own run of consecutive errors (a lagging node, an unreachable price feed). Its snapshot then
      // grows stale and the engine withdraws every offer and waits; start it again, slower each time, while the engine still runs
      // (Sepolia soak: nothing restarted it, so the offers never came back).
      producerRestarts += 1;
      const why = spawnErr || lastStderrLine(errTail);
      if (why) producerLastExit = why;
      const delay = Math.min(PRODUCER_RESTART_MAX_MS, PRODUCER_RESTART_BASE_MS * 2 ** Math.min(producerRestarts - 1, 6));
      clearProducerRestartTimer();
      const myGen = producerGen;
      let cancelled = false;
      const t = (deps.setTimeout || setTimeout)(() => {
        if (cancelled || myGen !== producerGen) return;
        producerRestartCancel = null;
        if (!producer && host && !recoveryOnly && armedHash !== null && configStillArmed()) {
          try {
            startProducer();
          } catch (e) {
            producerLastExit = scrubUrlsAndPaths(String((e && e.message) || e || "spawn failed")).trim().slice(0, 200);
            onChange(atStake());
          }
        }
      }, delay);
      if (t && typeof t.unref === "function") t.unref();
      producerRestartCancel = () => {
        cancelled = true;
        try {
          (deps.clearTimeout || clearTimeout)(t);
        } catch {
          /* custom timer without clearTimeout */
        }
      };
      onChange(atStake());
    };
    if (child.stdin && typeof child.stdin.on === "function") child.stdin.on("error", () => {});
    if (typeof child.on === "function") {
      child.on("error", (err) => {
        spawnErr = scrubUrlsAndPaths(String((err && err.message) || err || "spawn failed")).trim().slice(0, 200);
        handleProducerExit();
      });
      child.on("exit", handleProducerExit);
    }
    if (child.stdout) child.stdout.on("data", () => {});
    if (child.stderr)
      child.stderr.on("data", (d) => {
        errTail = (errTail + String(d)).slice(-4096);
      });
  }

  function stopProducer() {
    clearProducerRestartTimer();
    if (!producer) return;
    const c = producer.child;
    producer = null;
    try {
      c.kill(); // the producer holds no funds: its next start rebuilds the snapshot (Windows: TerminateProcess)
    } catch {
      /* gone */
    }
  }

  /** Stops both children. Resolves once the host has exited (it holds the executor lock until then). */
  /** The quote producer's last snapshot was written at or after `atMs` (its tick checks both nodes' tips, gas and the price). */
  function producerTickedSince(atMs) {
    try {
      const st = fs.lstatSync(paths.quotesFile);
      if (!st.isFile() || st.size > QUOTES_READ_MAX) return false;
      const snap = JSON.parse(fs.readFileSync(paths.quotesFile, "utf8"));
      return !!snap && Number.isSafeInteger(snap.generated_at) && snap.generated_at * 1000 >= atMs;
    } catch {
      return false;
    }
  }

  /**
   * Recovery-first after a wake (I7): the host acknowledged an active-swap pass that began after the wake, is not recovering and
   * not degraded, the Parano1d tip has moved past the height seen at the wake, and the quote producer (when it runs) has ticked
   * since. A status line written before the wake can never satisfy it.
   */
  function recoveredSinceWake(st) {
    if (!wake) return true;
    if (!st || !(Number.isSafeInteger(st.recoveredSeq) && st.recoveredSeq >= wake.seq)) return false;
    if (st.recoveryPending !== false || st.degraded !== false) return false;
    let tip = null;
    try {
      tip = typeof deps.noidTip === "function" ? deps.noidTip() : null;
    } catch {
      tip = null;
    }
    if (!Number.isSafeInteger(tip)) return false;
    if (wake.noidTip !== null && tip <= wake.noidTip) return false;
    if (producer && !producerTickedSince(wake.atMs)) return false;
    return true;
  }

  function stopChildren() {
    intentionalStop = true;
    clearHostRestartTimer();
    seenNeedsYou.clear();
    if (lastErrorSticky) setLastError(null);
    stopProducer();
    if (!host) return Promise.resolve();
    const c = host.child;
    const exited = new Promise((r) => hostExitWaiters.push(r));
    sendHost({ op: "stop" });
    const t = setTimeout(() => {
      try {
        c.kill(platform === "win32" ? undefined : "SIGKILL"); // SIGKILL-safe: state and ledger are on disk; the next start is recovery-first
      } catch {
        /* gone */
      }
    }, STOP_GRACE_MS);
    if (t && typeof t.unref === "function") t.unref();
    return exited;
  }

  /**
   * The program's node or relay settings were saved. A running engine read the old ones at its start (Sepolia soak: a second node added in
   * Settings never reached it): restart it on the new ones, recovery-first, as an unexpected exit would. Nothing happens while it is stopped
   * or when nothing it reads changed. Runs after any setDraft or Go live in flight.
   */
  function nodesChanged() {
    invalidateBalanceCache();
    retiredBalanceCache.clear();
    retiredSyncCache.clear();
    const run = serial.then(async () => {
      if (!host || runningNodesKey === null || nodesKey() === runningNodesKey) return false;
      const wasRecoveryOnly = recoveryOnly;
      await stopChildren();
      if (!(armedHash !== null && configStillArmed()) && !wasRecoveryOnly) return false;
      recoveryOnly = wasRecoveryOnly;
      setLastError(null);
      restarts = 0;
      restartTimestamps = [];
      producerRestarts = 0;
      if (!host) startHost();
      if (!producer && !recoveryOnly) startProducer();
      onChange(atStake());
      return true;
    });
    serial = run.catch(() => {});
    return run.catch((e) => {
      setLastError(`the liquidity engine did not restart on the new node settings (${String((e && e.message) || e).slice(0, 160)})`);
      return false;
    });
  }

  /**
   * The confirmation (I6): bound to sha256 of the checked draft. The draft is re-read after the dialog returns; only then is it promoted to
   * the live config (and the vault file made from it, once). Runs after any setDraft in flight.
   */
  function requestLive(hash) {
    return serialized(async () => {
      if (typeof hash !== "string" || hash !== configHash || !draft) throw new MakerControlError("the settings changed: check them again", 409);
      if (unsafeNow()) throw new MakerControlError("New swaps are paused in this version by a signed security notice.", 409);
      const readDraft = () => {
        try {
          return fs.readFileSync(paths.draftConfig);
        } catch {
          return null;
        }
      };
      const before = readDraft();
      if (!before || bindHash(before, draft.priceUrl) !== hash) throw new MakerControlError("the settings file changed: check them again", 409);
      const d = draft;
      // the engine is given one network's nodes: an active swap elsewhere would be watched with the wrong ones, so it finishes first
      const elsewhere = activeNetworksNow().filter((n) => n !== d.network);
      if (elsewhere.length) {
        throw new MakerControlError(`a swap is still active on ${elsewhere.map((n) => (networkSpec(n) ? networkSpec(n).label : n)).join(", ")}: let it finish (Drain active swaps) before going live on ${networkSpec(d.network).label}`, 409);
      }
      const spec = networkSpec(d.network);
      const where = spec.code === "eth" ? `Ethereum ${d.network}` : spec.mainnet ? `${spec.label} mainnet` : `${spec.label} (a test network)`;
      const ok = await confirm(
        `Go live: sell NOID for ${d.assets.join(", ")} on ${where}?`,
        hash,
        `Budget ${microText(d.budgetMicro)} NOID, at most ${microText(d.capMicro)} NOID per swap, spread ${(d.spreadBps / 100).toFixed(2)} %.\nPrices from ${hostOf(d.priceUrl)}.\nThe program keeps running while a swap is active.`,
      );
      if (!ok) return { ok: false, cancelled: true };
      const bytes = readDraft(); // re-hash what is promoted after the dialog resolves
      if (!bytes || bindHash(bytes, d.priceUrl) !== hash || draft !== d || hash !== configHash) throw new MakerControlError("the settings changed while the dialog was open: check them again", 409);
      if (unsafeNow()) throw new MakerControlError("New swaps are paused in this version by a signed security notice.", 409);
      const hot = await hotAddress({ create: false });
      if (!hot) throw new MakerControlError("the hot wallet is missing: check the settings again", 409);
      if (!fs.existsSync(paths.mmVault)) await makeVault(JSON.parse(bytes.toString("utf8")), hot, d);
      // a running engine read the previous config at start: restart it on the new one (recovery-first)
      if ((host || producer) && armedHash !== hash) await stopChildren();
      if (!fs.existsSync(paths.rustState)) {
        // the producer's own state (open swaps, used hashlocks): made once, from the first confirmed settings' init
        if (!fs.existsSync(paths.draftRustState)) throw new MakerControlError("the settings check left no engine state: check them again", 409);
        writeOwnerOnly(fs, paths.rustState, freshRustState(), platform);
        if (fs.existsSync(paths.rustStateCarry)) fs.rmSync(paths.rustStateCarry, { force: true });
      }
      writeOwnerOnly(fs, paths.config, bytes, platform);
      const pub = {
        network: d.network,
        assets: d.assets,
        budgetMicro: d.budgetMicro,
        capMicro: d.capMicro,
        spreadBps: d.spreadBps,
        coldRecoveryAddress: d.coldRecoveryAddress,
        priceUrl: d.priceUrl,
        vaultWindowDays: Number.isSafeInteger(d.vaultWindowDays) && d.vaultWindowDays > 0 ? d.vaultWindowDays : DEFAULT_VAULT_WINDOW_DAYS,
      };
      writeOwnerOnly(fs, paths.ui, Buffer.from(JSON.stringify(pub) + "\n", "utf8"), platform);
      liveDraft = d;
      const cold = vaultRecoveryAddress(d.coldRecoveryAddress, hot);
      addressesCache = { makerNoid: cold, ethAddress: ethAddress() };
      armedHash = hash;
      recoveryOnly = false;
      for (const r of [PAUSE.edited, PAUSE.relaunch, PAUSE.drain]) setPause(r, false);
      drainStartedAt = null;
      setLastError(null);
      restarts = 0;
      restartTimestamps = [];
      producerRestarts = 0;
      producerLastExit = null;
      if (!host) startHost();
      if (!producer) startProducer();
      onChange(atStake());
      return { ok: true, live: true };
    });
  }

  /** The vault file (offline: parameters only; the person funds its on-chain root from the funding card). Made once, from the confirmed config. */
  async function makeVault(cfg, hot, d) {
    const mv = cfg && cfg.mm_vault;
    if (!mv || mv.spending_key_hex !== hot) throw new MakerControlError("the settings do not name the hot wallet: check them again", 409);
    const args = [
      "mm-vault", "create", "--out", paths.mmVault, "--vault-id", `maker-${d.network}-${mv.start_height}`,
      "--spending-key", hot, "--recovery-key", mv.recovery_key_hex,
      "--start-height", String(mv.start_height), "--period-blocks", String(mv.period_blocks),
      "--budget-micronoid", String(mv.budget_micronoid), "--max-payout-micronoid", String(mv.max_payout_micronoid),
      "--max-fee-micronoid", String(mv.max_fee_micronoid), "--min-retained-micronoid", String(mv.min_retained_micronoid),
      "--recover-at", String(mv.recover_at), "--json",
    ];
    const r = await deps.run(swapCli(), args, {});
    if (!r || r.code !== 0) throw new MakerControlError(`the vault could not be made: ${firstLine(r && r.stderr) || "swap-cli refused"}`, 500);
  }

  /** After a quit or crash: the confirmed config and an executor state exist -> the host runs recovery-only (no new offers, no dialog). */
  function resumeOnLaunch() {
    if (host || armedHash !== null) return false;
    if (!fs.existsSync(paths.executorState) || !fs.existsSync(paths.config) || !fs.existsSync(paths.ui) || !fs.existsSync(paths.mmVault)) return false;
    try {
      const pub = JSON.parse(fs.readFileSync(paths.ui, "utf8"));
      if (!pub || !Object.prototype.hasOwnProperty.call(P1_NETWORKS, pub.network)) return false;
      liveDraft = {
        ...pub,
        vaultWindowDays: Number.isSafeInteger(pub.vaultWindowDays) && pub.vaultWindowDays > 0 ? pub.vaultWindowDays : DEFAULT_VAULT_WINDOW_DAYS,
      };
      const hot = fs.existsSync(paths.hotAddress) ? JSON.parse(fs.readFileSync(paths.hotAddress, "utf8")).address : null;
      const cold = vaultRecoveryAddress(pub.coldRecoveryAddress || null, hot);
      addressesCache = { makerNoid: cold, ethAddress: ethAddress() };
    } catch {
      return false;
    }
    recoveryOnly = true;
    restarts = 0;
    restartTimestamps = [];
    pauses.add(PAUSE.relaunch);
    try {
      startHost();
    } catch {
      recoveryOnly = false; // e.g. a locked vault: nothing was started
      setLastError("the liquidity engine could not start to watch your active swaps; open Provide Liquidity");
      return false;
    }
    onChange(atStake());
    return true;
  }

  /** Runs one at a time with setDraft, requestLive, renewVault and fundVault: a renewal cannot retire the settings it works under. */
  async function clearHalt(hash) {
    return serialized(async () => {
      if (typeof hash !== "string" || hash !== liveHash()) throw new MakerControlError("these are not the confirmed settings", 409);
      if (!(await confirm("Clear the halt and let the engine quote again?", hash, "Only do this once you know why it halted."))) return { ok: false, cancelled: true };
      if (hash !== liveHash()) throw new MakerControlError("the confirmed settings changed while the dialog was open: nothing was changed", 409);
      const hadPendingRestart = typeof hostRestartCancel === "function";
      const wasRecoveryOnly = recoveryOnly && (host !== null || hadPendingRestart);
      clearHostRestartTimer();
      if (host) await stopChildren();
      const r = await deps.run(deps.execPath, [nodePath.join(nodePath.dirname(deps.hostScript), "maker-executor-cli.js"), "--state-dir", paths.state, "--clear-halt", "--json"], {
        env: { ELECTRON_RUN_AS_NODE: "1" },
      });
      const ok = !!r && r.code === 0;
      if (ok) {
        setLastError(null);
        if (lastHostStatus) {
          lastHostStatus = { ...lastHostStatus, halted: false, haltReasons: [] };
        }
      }
      if (armedHash !== null && configStillArmed()) {
        restarts = 0;
        restartTimestamps = [];
        if (!host) startHost(); // recovery-first; quoting resumes once it has ticked clean
        if (!producer) startProducer();
      } else if (wasRecoveryOnly) {
        recoveryOnly = true;
        if (!host) startHost();
      }
      onChange(atStake());
      if (!ok) {
        const detail = firstLine(r && r.stderr) || firstLine(r && r.stdout);
        throw new MakerControlError(detail ? `failed to clear the halt: ${detail}` : "failed to clear the halt", 500);
      }
      return { ok: true };
    });
  }

  async function acknowledgeParked(swapId, hash) {
    if (typeof swapId !== "string" || !/^[0-9a-f]{12,64}$/.test(swapId)) throw new MakerControlError("swap id invalid");
    return serialized(async () => {
      if (typeof hash !== "string" || hash !== liveHash()) throw new MakerControlError("these are not the confirmed settings", 409);
      if (!(await confirm("Mark this parked swap as handled?", hash, "Only after the cold recovery address has swept its NOID back."))) return { ok: false, cancelled: true };
      if (hash !== liveHash()) throw new MakerControlError("the confirmed settings changed while the dialog was open: nothing was changed", 409);
      const hadPendingRestart = typeof hostRestartCancel === "function";
      const wasRunning = host !== null || hadPendingRestart;
      const wasRecoveryOnly = recoveryOnly;
      clearHostRestartTimer();
      if (host) await stopChildren();
      const r = await deps.run(
        deps.execPath,
        [nodePath.join(nodePath.dirname(deps.hostScript), "maker-executor-cli.js"), "--state-dir", paths.state, "--ack-attention", swapId, "--json"],
        { env: { ELECTRON_RUN_AS_NODE: "1" } },
      );
      const ok = !!r && r.code === 0;
      if (ok) {
        setLastError(null);
        for (const k of seenNeedsYou) {
          if (k.startsWith(`${swapId}:`)) seenNeedsYou.delete(k);
        }
      }
      if (wasRunning && armedHash !== null && configStillArmed()) {
        if (!host) startHost();
        if (!producer) startProducer();
      } else if (wasRunning && wasRecoveryOnly) {
        recoveryOnly = true;
        if (!host) startHost();
      }
      onChange(atStake());
      return { ok };
    });
  }

  /**
   * The engine state for a new vault: `maker init`'s fresh state for it, plus every hashlock a retired engine state ever used, so none is used
   * twice. (The halt latch lives in the executor's own state file, which a renewal keeps.)
   */
  function freshRustState() {
    const bytes = fs.readFileSync(paths.draftRustState);
    if (!fs.existsSync(paths.rustStateCarry)) return bytes;
    const st = JSON.parse(bytes.toString("utf8"));
    const carry = JSON.parse(fs.readFileSync(paths.rustStateCarry, "utf8"));
    const used = new Set(Array.isArray(st.used_hashlocks) ? st.used_hashlocks : []);
    st.used_hashlocks = [...(Array.isArray(carry.used_hashlocks) ? carry.used_hashlocks : []).filter((h) => typeof h === "string" && !used.has(h)), ...used];
    return Buffer.from(JSON.stringify(st, null, 2) + "\n", "utf8");
  }

  /** The vault's height window: it pays takers while `tip + 1 < recover_at`; from `recover_at` only the cold key can move what it holds. */
  function vaultWindow() {
    let vp = null;
    let nextBoundary = null;
    try {
      if (fs.existsSync(paths.mmVault)) {
        const v = JSON.parse(fs.readFileSync(paths.mmVault, "utf8"));
        vp = v && v.params && typeof v.params === "object" ? v.params : null;
        const nb = v && v.accounting && typeof v.accounting === "object" ? v.accounting.next_boundary_height : null;
        if (Number.isSafeInteger(nb)) nextBoundary = nb;
      }
    } catch {
      vp = null;
      nextBoundary = null;
    }
    if (!vp || !Number.isSafeInteger(vp.recover_at)) return null;
    let tip = null;
    try {
      tip = typeof deps.noidTip === "function" ? deps.noidTip() : null;
    } catch {
      tip = null;
    }
    const known = Number.isSafeInteger(tip);
    const blocksLeft = known ? Math.max(0, vp.recover_at - 1 - tip) : null;
    const windowBlocks = Number.isSafeInteger(vp.start_height) && vp.recover_at > vp.start_height ? vp.recover_at - vp.start_height : DEFAULT_VAULT_WINDOW_BLOCKS;
    const endSoonBlocks = Math.min(END_SOON_BLOCKS, Math.max(1, Math.floor(windowBlocks / 4)));
    return {
      startHeight: vp.start_height,
      recoverAt: vp.recover_at,
      tip: known ? tip : null,
      blocksLeft,
      expired: known ? tip + 1 >= vp.recover_at : null,
      endsSoon: blocksLeft !== null && blocksLeft <= endSoonBlocks,
      pastPeriodBoundary: known && Number.isSafeInteger(nextBoundary) ? tip + 1 >= nextBoundary && nextBoundary < vp.recover_at : false,
      periodBlocks: Number.isSafeInteger(vp.period_blocks) ? vp.period_blocks : null,
      windowDays: Math.max(1, Math.round(windowBlocks / BLOCKS_PER_DAY)),
    };
  }

  /** Active swaps the executor's own state file still holds (null when it exists but cannot be read: then nothing may be retired). */
  function activeSwapsOnDisk() {
    if (!fs.existsSync(paths.executorState)) return 0;
    try {
      const st = JSON.parse(fs.readFileSync(paths.executorState, "utf8"));
      const swaps = st && st.activeSwaps;
      if (!swaps || typeof swaps !== "object" || Array.isArray(swaps)) return null; // not the executor's state: fail closed
      return Object.values(swaps).filter((s) => !s || typeof s !== "object" || s.terminal_phase === null || s.terminal_phase === undefined).length;
    } catch {
      return null;
    }
  }

  /**
   * "Start a new vault": the vault reached (or nears) its recovery height, or the person wants new budget and keys. Only with the engine
   * stopped and no swap active or pending. The old vault file is kept under vault/retired (the cold key's sweep needs it); its engine state
   * is retired with it and hands its used hashlocks on to the next one. The next settings check starts a new vault at the tip.
   */
  async function renewVault() {
    return serialized(async () => {
      const vp = vaultParams();
      const pub = vaultPublic();
      if (!vp || !pub) throw new MakerControlError("there is no vault to replace", 409);
      if (armedHash !== null || host || producer) throw new MakerControlError("stop the engine first (Drain active swaps), then start a new vault", 409);
      const onDisk = activeSwapsOnDisk();
      if (onDisk !== 0) throw new MakerControlError(onDisk === null ? "the engine's state cannot be read: nothing was changed" : "a swap is still active: let it finish first", 409);
      // a deposit `mm-vault fund` sent but nobody has seen on chain yet: its record is archived by the first sync that sees the vault funded.
      // The engine (which syncs) is stopped here, so sync once; a record still there refuses (its NOID would be stranded in a retired vault).
      if (fs.existsSync(fundRecordPath())) await syncVaultOnce();
      refuseInFlightDeposit();
      let vaultFile = null;
      let engine = null;
      try {
        vaultFile = JSON.parse(fs.readFileSync(paths.mmVault, "utf8"));
        engine = fs.existsSync(paths.rustState) ? JSON.parse(fs.readFileSync(paths.rustState, "utf8")) : null;
      } catch {
        throw new MakerControlError("the vault or engine file cannot be read: nothing was changed", 500);
      }
      if (vaultFile.pending_tx) throw new MakerControlError("the vault has a transaction still pending: let it settle first", 409);
      if (engine && Array.isArray(engine.open_swaps) && engine.open_swaps.length > 0) throw new MakerControlError("the engine still lists an open swap: let it finish first", 409);
      vaultFilesToMove(); // refuses before the dialog when a file beside the vault is not a plain file
      const w = vaultWindow();
      const left = Number.isSafeInteger(vaultFile.current_balance_micronoid) ? microText(String(vaultFile.current_balance_micronoid)) : "an unknown amount of";
      const when = w && w.expired ? `It reached its recovery height ${vp.recover_at}.` : `It pays takers until height ${vp.recover_at}${w && w.blocksLeft !== null ? `, about ${w.blocksLeft} blocks from now` : ""}.`;
      const ok = await confirm(
        `Retire vault ${pub.vaultId} and start a new one?`,
        sha256Hex(Buffer.from(`${pub.vaultId}|${pub.currentRoot}|renew`)),
        `${when}\nIt still holds ${left} NOID: from height ${vp.recover_at} only the cold address ${vp.recovery_key_hex} can sweep it, with your cold wallet. Its file is kept.\nThe new vault starts at the current height after the next settings check and Go live; fund it again from the hot wallet.`,
      );
      if (!ok) return { ok: false, cancelled: true };
      // everything is checked again before the first write: a refusal from here on still changes nothing
      if (armedHash !== null || host || producer || activeSwapsOnDisk() !== 0) throw new MakerControlError("the engine started while the dialog was open: nothing was changed", 409);
      const pubNow = vaultPublic();
      if (!pubNow || pubNow.vaultId !== pub.vaultId || pubNow.currentRoot !== pub.currentRoot) throw new MakerControlError("the vault changed while the dialog was open: nothing was changed", 409);
      refuseInFlightDeposit();
      const moves = vaultFilesToMove();
      if (typeof deps.makeDirs === "function") deps.makeDirs(paths.vaultRetired);
      else fs.mkdirSync(paths.vaultRetired, { recursive: true, mode: 0o700 });
      const base = `${String(pub.vaultId).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64)}-${now()}`;
      if (engine) {
        const carry = { used_hashlocks: Array.isArray(engine.used_hashlocks) ? engine.used_hashlocks : [] };
        writeOwnerOnly(fs, paths.rustStateCarry, Buffer.from(JSON.stringify(carry) + "\n", "utf8"), platform);
        fs.renameSync(paths.rustState, nodePath.join(paths.vaultRetired, `${base}.maker-state.json`));
      }
      // the vault file and every file swap-cli keeps beside it (<vault>.successors.jsonl, the archived .vault-fund.*.done.json records,
      // .lock) move together: the cold key's `mm-vault recover --vault <retired>.json` finds them beside it, and none is left for the new
      // vault to trip on
      for (const { from, suffix } of moves) fs.renameSync(from, nodePath.join(paths.vaultRetired, `${base}.json${suffix}`));
      // the confirmed settings named the old vault: a relaunch must not resume them (Go live with the new vault writes them again)
      for (const [p, tag] of [[paths.config, "maker-config"], [paths.ui, "maker-ui"]]) {
        if (fs.existsSync(p)) fs.renameSync(p, nodePath.join(paths.vaultRetired, `${base}.${tag}.json`));
      }
      liveDraft = null;
      // the checked draft was made for the old vault (its heights, keys and budget): it must be checked again
      configHash = null;
      checkErrors = ["a new vault starts at the next settings check: check the settings again"];
      setLastError(null);
      invalidateBalanceCache();
      retiredBalanceCache.clear();
      retiredMetaCache.clear();
      retiredMatchCache.clear();
      retiredSyncCache.clear();
      onChange(atStake());
      return { ok: true, retired: `${base}.json` };
    });
  }

  /** Where `swap-cli mm-vault fund` keeps the deposit it sent until a sync sees it on chain (then it is archived as `.vault-fund.*.done.json`). */
  const fundRecordPath = () => `${paths.mmVault}.vault-fund.json`;

  function refuseInFlightDeposit() {
    if (fs.existsSync(fundRecordPath()) || isLink(fundRecordPath())) {
      throw new MakerControlError(
        "a deposit into this vault has not been seen on chain yet: nothing was changed. Wait for it to confirm, then try again",
        409,
      );
    }
  }

  const isLink = (p) => {
    try {
      return fs.lstatSync(p).isSymbolicLink();
    } catch {
      return false;
    }
  };

  /** The vault file and the files swap-cli keeps beside it, each a plain file (never a link): `[{ from, suffix }]`, the vault first. */
  function vaultFilesToMove() {
    const vaultDir = nodePath.dirname(paths.mmVault);
    const vaultName = nodePath.basename(paths.mmVault);
    const names = [vaultName, ...fs.readdirSync(vaultDir).filter((f) => f.startsWith(`${vaultName}.`)).sort()];
    return names.map((f) => {
      const from = nodePath.join(vaultDir, f);
      let st = null;
      try {
        st = fs.lstatSync(from);
      } catch {
        st = null;
      }
      if (!st || st.isSymbolicLink() || !st.isFile()) throw new MakerControlError(`${f} beside the vault is not a plain file: nothing was changed`, 409);
      return { from, suffix: f.slice(vaultName.length) };
    });
  }

  /** One `mm-vault sync` (both Parano1d nodes) so a deposit already on chain gets its record archived. Failures are left to the refusal after it. */
  async function syncVaultOnce() {
    let noid = null;
    try {
      noid = deps.noid();
    } catch {
      noid = null;
    }
    if (!noid || !noid.primary || !noid.secondary) return;
    const args = [
      "mm-vault", "sync", "--vault", paths.mmVault, "--noid-rpc", noid.primary, "--noid-rpc-2", noid.secondary, "--require-dual-node",
      "--lock-timeout-secs", "30", "--json",
    ];
    if ([noid.primary, noid.secondary].some((u) => /^https:/i.test(u))) args.push("--transport", "curl");
    try {
      await deps.run(swapCli(), args, {});
    } catch {
      /* the record decides */
    }
  }

  /** The vault file's public state: its id, the address that takes the first deposit, whether it has moved past it, and whether it is funded. */
  const vaultPublic = () => {
    if (!fs.existsSync(paths.mmVault)) return null;
    try {
      const v = JSON.parse(fs.readFileSync(paths.mmVault, "utf8"));
      const initial = typeof v.initial_root_address === "string" ? v.initial_root_address : null;
      const current = typeof v.current_root_address === "string" ? v.current_root_address : initial;
      const advanced = !!initial && current !== initial;
      const hasBalance = Number.isSafeInteger(v.current_balance_micronoid) && v.current_balance_micronoid > 0;
      const hasSlot = v.current_slot !== null && v.current_slot !== undefined;
      const currentOpening =
        typeof v.current_opening_hex === "string" && v.current_opening_hex
          ? v.current_opening_hex
          : typeof v.initial_opening_hex === "string" && v.initial_opening_hex
            ? v.initial_opening_hex
            : null;
      const currentSlot = Number.isSafeInteger(v.current_slot) && v.current_slot >= 0 ? v.current_slot : null;
      return {
        vaultId: typeof v.vault_id === "string" ? v.vault_id : null,
        initialRoot: initial,
        currentRoot: current,
        currentOpening,
        currentSlot,
        advanced,
        funded: advanced || hasBalance || hasSlot,
      };
    } catch {
      return null;
    }
  };

  /**
   * "Fund the vault": moves NOID the person sent to the hot wallet into the vault's first opening (`mm-vault fund`), behind the main
   * process's own confirmation. swap-cli refuses once the vault has moved past its first opening, and checks both Parano1d nodes.
   */
  async function fundVault(amountNoid) {
    const micro = noidToMicro(amountNoid, "amount");
    if (BigInt(micro) <= 0n) throw new MakerControlError("amount: more than 0 NOID");
    // one at a time with renewVault (and the settings check): the vault file cannot be retired while `mm-vault fund` writes beside it
    return serialized(async () => {
      const vp = vaultParams();
      const pub = vaultPublic();
      if (!vp || !pub || !fs.existsSync(paths.spendingWallet)) throw new MakerControlError("there is no vault yet: confirm Go live once first", 409);
      if (pub.funded) throw new MakerControlError(pub.advanced ? "the vault has moved past its first deposit; this version cannot add to it" : "the liquidity vault is already funded", 409);
      const noid = deps.noid();
      if (!noid.primary || !noid.secondary) throw new MakerControlError("two Parano1d nodes are needed to move NOID", 503);
      const ok = await confirm(
        `Move ${microText(micro)} NOID from the hot wallet into the liquidity vault?`,
        sha256Hex(Buffer.from(`${pub.vaultId}|${pub.initialRoot}|${micro}`)),
        `The vault pays takers at most ${microText(String(vp.budget_micronoid))} NOID per period and ${microText(String(vp.max_payout_micronoid))} NOID per swap.\nWhat is left can be swept only to the cold address ${vp.recovery_key_hex}, from height ${vp.recover_at}.`,
      );
      if (!ok) return { ok: false, cancelled: true };
      // the dialog described this vault: it must still be the one on disk, still at its first opening
      const vpNow = vaultParams();
      const pubNow = vaultPublic();
      if (!vpNow || !pubNow || !fs.existsSync(paths.spendingWallet) || pubNow.vaultId !== pub.vaultId || pubNow.initialRoot !== pub.initialRoot) {
        throw new MakerControlError("the vault changed while the dialog was open: nothing was moved", 409);
      }
      if (pubNow.funded) throw new MakerControlError(pubNow.advanced ? "the vault has moved past its first deposit; this version cannot add to it" : "the liquidity vault is already funded", 409);
      const primaryNoid = String(noid.primary).trim();
      const secondaryNoid = String(noid.secondary).trim();
      const args = [
        "mm-vault", "fund", "--vault", paths.mmVault, "--wallet", paths.spendingWallet, "--amount-micronoid", micro,
        "--noid-rpc", primaryNoid, "--noid-rpc-2", secondaryNoid,
        "--submit-rpc", primaryNoid,
      ];
      if (secondaryNoid !== primaryNoid) args.push("--submit-rpc", secondaryNoid);
      args.push("--require-dual-node", "--passphrase-stdin", "--json");
      if ([primaryNoid, secondaryNoid].some((u) => /^https:/i.test(u))) args.push("--transport", "curl");
      const r = await withVaultPass((pass) => deps.run(swapCli(), args, { stdin: pass }));
      invalidateBalanceCache();
      if (!r || r.code !== 0) throw new MakerControlError(`the vault was not funded: ${firstLine(r && r.stderr) || "swap-cli refused"}`, 502);
      return { ok: true };
    });
  }

  function pauseNewOffers() {
    setPause(PAUSE.user, true);
    return status();
  }

  function resumeNewOffers() {
    if (unsafeNow()) throw new MakerControlError("New swaps are paused in this version by a signed security notice.", 409);
    setPause(PAUSE.user, false);
    return status();
  }

  async function drain() {
    const hadDrain = pauses.has(PAUSE.drain);
    if (host) {
      if (drainStartedAt === null) drainStartedAt = now();
      let settled = false;
      let waitResolve = null;
      const freshStatusP = new Promise((resolve) => {
        waitResolve = (got) => {
          if (settled) return;
          settled = true;
          resolve(got);
        };
      });
      const wrappedWaiter = (got) => waitResolve(got);
      statusWaiters.push(wrappedWaiter);
      const timer = setTimeout(() => {
        const idx = statusWaiters.indexOf(wrappedWaiter);
        if (idx >= 0) statusWaiters.splice(idx, 1);
        waitResolve(false);
      }, DRAIN_STATUS_TIMEOUT_MS);
      if (timer && typeof timer.unref === "function") timer.unref();
      setPause(PAUSE.drain, true);
      let sent = true;
      if (hadDrain) sent = sendHost({ op: "status" });
      else if (!host || !host.child || !host.child.stdin || host.child.stdin.destroyed) sent = false;
      if (!sent) {
        const idx = statusWaiters.indexOf(wrappedWaiter);
        if (idx >= 0) statusWaiters.splice(idx, 1);
        waitResolve(false);
      }
      await freshStatusP;
      clearTimeout(timer);
      const active = activeSwaps();
      const eta = drainStartedAt === null ? 0 : Math.max(1, active.length) * DEFAULT_AVG_SWAP_S;
      return { ...status(), drainEtaSeconds: eta };
    }
    setPause(PAUSE.drain, true);
    drainStartedAt = now();
    const onDisk = activeSwapsOnDisk();
    if (onDisk === 0) {
      drainStartedAt = null;
      disarm(null);
      await stopChildren();
      return { ...status(), drainEtaSeconds: 0 };
    }
    const count = Number.isSafeInteger(onDisk) && onDisk > 0 ? onDisk : Math.max(1, activeSwaps().length);
    return { ...status(), drainEtaSeconds: count * DEFAULT_AVG_SWAP_S };
  }

  /** Whether the program has an Ethereum-type node for this network (Settings: eth.<profile>). */
  function nodesFor(network) {
    try {
      const e = typeof deps.ethRpc === "function" ? deps.ethRpc(network) : null;
      return !!(e && e.primary);
    } catch {
      return false;
    }
  }

  const activeSwaps = () => (lastHostStatus && Array.isArray(lastHostStatus.activeSwaps) ? lastHostStatus.activeSwaps : []);

  /** A maker swap's settings profile (production, sepolia, base, arbitrum-sepolia ...), from its own chain and network. */
  const swapProfile = (s) => {
    const n = networkOfSwap(s.chain, s.network);
    return n ? MAKER_NETWORKS[n].profile : s.network === "mainnet" ? "production" : s.network;
  };

  /** The draft networks of the swaps still active: from the running engine's last report, else (no engine running: after a quit, a crash or
   * a drain) from its saved state, which a stopped engine no longer changes. */
  function activeNetworksNow() {
    let list = activeSwaps();
    if (!host || !lastHostStatus) {
      try {
        const st = fs.existsSync(paths.executorState) ? JSON.parse(fs.readFileSync(paths.executorState, "utf8")) : null;
        list = st && st.activeSwaps && typeof st.activeSwaps === "object" ? Object.values(st.activeSwaps).filter((s) => s && s.terminal_phase === null) : [];
      } catch {
        list = [];
      }
    }
    const out = new Set();
    for (const s of list) out.add(networkOfSwap(s.chain, s.network) || `${s.chain || "eth"}-${s.network}`);
    return [...out];
  }

  /** Active maker swaps for the quit confirmation, keep-awake and the tray (SwapSet extraAtStake entries). */
  function atStake() {
    return activeSwaps().map((s) => ({
      swap_id: `maker-${s.swap_id}`,
      profile: swapProfile(s),
      role: "maker",
      asset: s.asset,
      phase: s.phase,
      active: true,
      in_contract: true,
      coins: { noid_micronoid: s.fill_noid_micro, eth_wei: null, asset: s.asset },
      until_unix: null,
      until_text: null,
      needs_you: s.needs_you === true,
    }));
  }

  /** Power events (I7): withdraw quotes and decline takes at once; on resume, recovery first, then quoting when nothing else holds it. */
  function attachPower(pm) {
    if (!pm || typeof pm.on !== "function") return;
    const resumeAfterRecovery = (reason) => {
      resumeWaiting.add(reason);
      let tip = null;
      try {
        tip = typeof deps.noidTip === "function" ? deps.noidTip() : null;
      } catch {
        tip = null;
      }
      recoverSeq += 1;
      wake = { seq: recoverSeq, atMs: now(), noidTip: Number.isSafeInteger(tip) ? tip : null, sentAt: now() };
      sendHost({ op: "recover", seq: recoverSeq });
    };
    // a reason that pauses again before its wake's recovery came back is no longer waiting on that recovery: a late status from it must
    // not lift the new pause (the next resume starts a new wake)
    const pauseNow = (reason) => {
      if (resumeWaiting.delete(reason) && resumeWaiting.size === 0) wake = null;
      setPause(reason, true);
    };
    pm.on("suspend", () => pauseNow(PAUSE.suspend));
    pm.on("resume", () => resumeAfterRecovery(PAUSE.suspend));
    pm.on("lock-screen", () => pauseNow(PAUSE.locked));
    pm.on("unlock-screen", () => resumeAfterRecovery(PAUSE.locked));
    pm.on("on-battery", () => pauseNow(PAUSE.battery));
    pm.on("on-ac", () => resumeAfterRecovery(PAUSE.battery));
    try {
      if (typeof pm.isOnBatteryPower === "function" && pm.isOnBatteryPower()) setPause(PAUSE.battery, true);
    } catch {
      /* unknown: no pause */
    }
  }

  /** The signed "unsafe for new swaps" notice (I10 path): new quotes, live start and takes stop; active swaps never do. */
  function checkUnsafe() {
    setPause(PAUSE.unsafe, unsafeNow());
  }

  function status() {
    return withSettings(() => {
      const hs = lastHostStatus || {};
      const active = activeSwaps();
      const curLiveHash = liveHash();
      const live = armedHash !== null && curLiveHash === armedHash && host !== null;
      const noidInfo = typeof deps.noid === "function" ? deps.noid() : null;
      const isRemote = !!(noidInfo && noidInfo.remote === true);
      return {
        scope: {
          chain: draft && networkSpec(draft.network) && networkSpec(draft.network).code !== "eth" ? networkSpec(draft.network).label : "Ethereum L1",
          side: "sell-noid",
          assets: P1_ASSETS,
          // what the panel may offer: each network with its assets, and whether the program has its nodes (an L2 test network has none by default)
          networks: Object.entries(MAKER_NETWORKS).map(([key, n]) => ({ key, label: n.label, code: n.code, mainnet: n.mainnet, assets: n.assets, available: pinnedIn(n), nodes: nodesFor(key) })),
        },
        draft: draft
          ? {
              network: draft.network,
              assets: draft.assets,
              budgetNoid: microText(draft.budgetMicro),
              perSwapCapNoid: microText(draft.capMicro),
              spreadBps: draft.spreadBps,
              coldRecoveryAddress: draft.coldRecoveryAddress,
              priceUrl: draft.priceUrl,
              vaultWindowDays: Number.isSafeInteger(draft.vaultWindowDays) && draft.vaultWindowDays > 0 ? draft.vaultWindowDays : DEFAULT_VAULT_WINDOW_DAYS,
            }
          : null,
        configHash,
        checkErrors,
        armed: armedHash !== null && armedHash === configHash,
        liveConfig: liveDraft
          ? {
              network: liveDraft.network,
              assets: liveDraft.assets,
              budgetNoid: microText(liveDraft.budgetMicro),
              perSwapCapNoid: microText(liveDraft.capMicro),
              spreadBps: liveDraft.spreadBps,
              vaultWindowDays: Number.isSafeInteger(liveDraft.vaultWindowDays) && liveDraft.vaultWindowDays > 0 ? liveDraft.vaultWindowDays : DEFAULT_VAULT_WINDOW_DAYS,
            }
          : null,
        editedWhileLive: armedHash !== null && configHash !== armedHash,
        liveHash: curLiveHash,
        recoveryOnly,
        live,
        engineRunning: host !== null,
        quoting: live && pauses.size === 0 && !hs.halted && !hs.recoveryPending && !hs.waiting,
        waiting: hs.waiting && typeof hs.waiting === "object" ? { code: String(hs.waiting.code || "").slice(0, 40), reasons: Array.isArray(hs.waiting.reasons) ? hs.waiting.reasons.slice(0, 4).map((r) => scrubUrlsAndPaths(String(r)).trim().slice(0, 200)) : [] } : null,
        // F5: a node's newest block is too old (since when, unix s): no new offers until a fresh block lands
        nodeLag:
          hs.nodeLag && typeof hs.nodeLag === "object" && Number.isSafeInteger(hs.nodeLag.since)
            ? {
                since: hs.nodeLag.since,
                reason: scrubUrlsAndPaths(String(hs.nodeLag.reason || "")).trim().slice(0, 200),
                // F5: which node lags: "noid", or "evm" with the chain ("eth", "base", "arbitrum"; null when the price engine says it)
                kind: hs.nodeLag.kind === "evm" ? "evm" : "noid",
                chain: ["eth", "base", "arbitrum"].includes(hs.nodeLag.chain) ? hs.nodeLag.chain : null,
              }
            : null,
        paused: [...pauses].sort(),
        remote: isRemote,
        // D3: the second Parano1d node the program filled in (the No1d public node); the panel says once that it sees the IP address
        autoSecondNode: noidInfo && noidInfo.autoSecond === true && noidInfo.secondary ? hostOf(noidInfo.secondary) : null,
        priceSource: draft ? (draft.priceUrl ? hostOf(draft.priceUrl) : "built-in") : null,
        producerRestarts,
        producerLastExit,
        remoteCaps: isRemote ? { noid: "2,000 NOID", eth: "0.1 ETH", usdc: "250 USDC", usdt: "250 USDT", concurrent: 1 } : null,
        halted: hs.halted === true,
        haltReasons: Array.isArray(hs.haltReasons) ? hs.haltReasons.map((r) => scrubUrlsAndPaths(String(r)).trim().slice(0, 240)).filter(Boolean) : [],
        openQuotes: hs.openQuotes || 0,
        activeSwaps: active.map((s) => {
          const isFunded = s.funded === true || Boolean(s.funded_txid);
          const refusals = !isFunded && Number.isSafeInteger(s.funding_refusal_count) && s.funding_refusal_count > 0 ? s.funding_refusal_count : 0;
          return {
            swap_id: s.swap_id,
            asset: s.asset,
            network: s.network,
            phase: s.phase,
            funded: s.funded === true,
            noid: microText(s.fill_noid_micro),
            needs_you: s.needs_you === true,
            ...(refusals > 0
              ? {
                  funding_refusal_count: refusals,
                  funding_last_refusal: sanitizeRefusal(s.funding_last_refusal),
                  funding_retry_after: Number.isSafeInteger(s.funding_retry_after) ? s.funding_retry_after : null,
                }
              : {}),
          };
        }),
        needsYou: active.filter((s) => s.needs_you).map((s) => ({ swap_id: s.swap_id, reason: scrubUrlsAndPaths(s.reason || "needs a decision").trim().slice(0, 200) || "needs a decision", parked: s.parked === true })),
        vault: vaultWindow(),
        draining: drainStartedAt !== null,
        drainEtaSeconds: drainStartedAt !== null ? active.length * DEFAULT_AVG_SWAP_S : null,
        unsafeNotice: unsafeNow(),
        lastError,
        lastErrorAt,
        lastErrorCode,
        budgetNote:
          `Budget = what you deposit to the hot wallet (for ${draft && networkSpec(draft.network) ? networkSpec(draft.network).label.replace(/ Sepolia$/, "") : "Ethereum"} fees) + the NOID you put in the on-chain mm_vault for each period. The engine never spends more than the vault's period budget.`,
      };
    });
  }

  /** Public addresses and live/in-flight balances for the page. A read: the hot wallet is made by the first settings check, never here. */
  async function addresses() {
    const hot = await hotAddress({ create: false });
    const ethAddr = ethAddress();
    const v = vaultPublic();
    const vaultFunded = v ? v.funded : false;
    const activeNet = (liveDraft && liveDraft.network) || (draft && draft.network) || "mainnet";
    let noidPrimary = null;
    let ethNodes = { primary: null, secondary: null };
    try {
      withSettings(() => {
        const n = typeof deps.noid === "function" ? deps.noid() : null;
        if (n && typeof n.primary === "string" && n.primary.trim()) noidPrimary = n.primary.trim();
        const e = typeof deps.ethRpc === "function" ? deps.ethRpc(activeNet) : null;
        if (e && typeof e === "object") {
          ethNodes = {
            primary: typeof e.primary === "string" && e.primary.trim() ? e.primary.trim() : null,
            secondary: typeof e.secondary === "string" && e.secondary.trim() ? e.secondary.trim() : null,
          };
        }
      });
    } catch {
      /* fail-soft: live balances stay null */
    }

    const vaultOpening = v ? v.currentOpening : null;
    const currentSlot = v ? v.currentSlot : null;
    const cacheKey = JSON.stringify([hot || null, vaultOpening || null, currentSlot ?? null, ethAddr || null, activeNet || null, noidPrimary || null, ethNodes.primary || null, ethNodes.secondary || null]);
    let hotWalletBalanceMicro = null;
    let vaultBalanceMicro = null;
    let ethHotBalanceWei = null;
    const tNow = now();
    if (balanceCache && balanceCache.key === cacheKey && tNow - balanceCache.atMs >= 0 && tNow - balanceCache.atMs < BALANCE_CACHE_TTL_MS) {
      hotWalletBalanceMicro = balanceCache.hotWalletBalanceMicro;
      vaultBalanceMicro = balanceCache.vaultBalanceMicro;
      ethHotBalanceWei = balanceCache.ethHotBalanceWei;
    } else if (rpcPost) {
      const [hotRes, vaultRes, ethRes] = await Promise.allSettled([
        hot && noidPrimary ? queryHotBalanceMicro(rpcPost, noidPrimary, hot) : Promise.resolve(null),
        vaultOpening && noidPrimary ? queryVaultBalanceMicro(rpcPost, noidPrimary, vaultOpening, currentSlot) : Promise.resolve(null),
        ethAddr && (ethNodes.primary || ethNodes.secondary) ? queryEthBalanceWei(rpcPost, ethNodes, ethAddr) : Promise.resolve(null),
      ]);
      hotWalletBalanceMicro = hotRes.status === "fulfilled" ? hotRes.value : null;
      vaultBalanceMicro = vaultRes.status === "fulfilled" ? vaultRes.value : null;
      ethHotBalanceWei = ethRes.status === "fulfilled" ? ethRes.value : null;
      balanceCache = { key: cacheKey, atMs: now(), hotWalletBalanceMicro, vaultBalanceMicro, ethHotBalanceWei };
      if (typeof ethHotBalanceWei === "string" && /^\d+$/.test(ethHotBalanceWei)) {
        lastEthBalanceWei = ethHotBalanceWei;
        if (lastErrorSticky && lastErrorCode === "INSUFFICIENT_CLAIM_GAS") {
          const curWei = BigInt(ethHotBalanceWei);
          const reqTotalWei = lastGasRequiredTotalWei !== null ? BigInt(lastGasRequiredTotalWei) : null;
          const reqFallbackWei = lastGasRequiredWei !== null ? BigInt(lastGasRequiredWei) : null;
          const activeCount = activeSwaps().length;
          if (reqTotalWei !== null && curWei >= reqTotalWei) {
            setLastError(null);
            onChange(atStake());
          } else if (
            lastEthBalanceAtGasAlert !== null &&
            curWei > BigInt(lastEthBalanceAtGasAlert) &&
            (reqTotalWei === null || curWei >= reqTotalWei) &&
            (reqTotalWei !== null || activeCount > 0 || reqFallbackWei === null || curWei >= reqFallbackWei)
          ) {
            setLastError(null);
            onChange(atStake());
          } else if (
            lastEthBalanceAtGasAlert === null &&
            activeCount === 0 &&
            reqTotalWei === null &&
            reqFallbackWei !== null &&
            curWei >= reqFallbackWei
          ) {
            setLastError(null);
            onChange(atStake());
          } else if (lastEthBalanceAtGasAlert === null) {
            lastEthBalanceAtGasAlert = ethHotBalanceWei;
          }
        }
      }
    }

    const fundRec = readPlainJsonFileBounded(fs, fundRecordPath(), MAX_VAULT_FILE_BYTES);
    const hasFundRecord = fundRec !== null && typeof fundRec === "object" && !Array.isArray(fundRec);
    const vaultFundTxid = hasFundRecord && typeof fundRec.txid === "string" && /^[0-9a-f]{64}$/i.test(fundRec.txid) ? fundRec.txid.toLowerCase() : null;
    const fundAmtBig = hasFundRecord ? parseNonNegBigInt(fundRec.amount) : null;
    const vaultFundAmountNoid = fundAmtBig !== null ? microText(fundAmtBig.toString()) : null;
    const vaultFundSeen = Boolean(hasFundRecord && vaultBalanceMicro !== null && BigInt(vaultBalanceMicro) > 0n);
    const vaultFundPending = Boolean(hasFundRecord && !vaultFunded && !vaultFundSeen);

    return {
      hotWallet: hot,
      ethHotWallet: ethAddr,
      vaultRoot: v ? v.currentRoot : null,
      vaultFunded,
      hotWalletBalanceMicro,
      hotWalletBalanceNoid: hotWalletBalanceMicro !== null ? microText(hotWalletBalanceMicro) : null,
      vaultBalanceMicro,
      vaultBalanceNoid: vaultBalanceMicro !== null ? microText(vaultBalanceMicro) : null,
      ethHotBalanceWei,
      ethHotBalanceEth: ethHotBalanceWei !== null ? weiToEthText(ethHotBalanceWei) : null,
      vaultFundPending,
      vaultFundSeen,
      vaultFundTxid,
      vaultFundAmountNoid,
    };
  }

  /** Cached live on-chain balance lookup for a retired vault opening (15s TTL). */
  async function cachedRetiredVaultBalance(noidPrimary, openingHex, currentSlot) {
    if (!rpcPost || !noidPrimary || !openingHex) return null;
    const key = `${noidPrimary}|${openingHex}|${currentSlot ?? ""}`;
    const tNow = now();
    const hit = retiredBalanceCache.get(key);
    if (hit && tNow - hit.atMs >= 0 && tNow - hit.atMs < RETIRED_BALANCE_CACHE_TTL_MS) {
      return hit.liveBalanceMicro;
    }
    const liveBalanceMicro = await queryVaultBalanceMicro(rpcPost, noidPrimary, openingHex, currentSlot);
    if (retiredBalanceCache.size >= 256) {
      const oldestKey = retiredBalanceCache.keys().next().value;
      if (oldestKey !== undefined) retiredBalanceCache.delete(oldestKey);
    }
    retiredBalanceCache.set(key, { atMs: now(), liveBalanceMicro });
    return liveBalanceMicro;
  }

  const MAX_RECOVERY_WALLET_BYTES = 1024 * 1024;

  /** Resolves optional local Parano1d data directory, rejecting missing or symlinked directories. */
  function resolveNoidDataDir() {
    let raw = null;
    try {
      raw = typeof deps.noidDataDir === "function" ? deps.noidDataDir() : deps.noidDataDir;
    } catch {
      return null;
    }
    if (typeof raw !== "string" || !raw.trim()) return null;
    const resolved = nodePath.resolve(raw);
    let st;
    try {
      st = fs.lstatSync(resolved);
    } catch {
      return null;
    }
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
    return { dir: resolved, dirMtimeMs: st.mtimeMs };
  }

  /** Strictly resolves a safe basename inside baseDir and verifies it is a bounded regular non-symlink file. */
  function resolveRegularWalletInside(baseDir, basename) {
    if (typeof basename !== "string" || !SAFE_WALLET_BASENAME_RE.test(basename) || basename.includes("..")) {
      throw new MakerControlError("matched wallet filename is invalid", 400);
    }
    const base = nodePath.resolve(baseDir);
    const resolved = nodePath.resolve(base, basename);
    const rel = nodePath.relative(base, resolved);
    if (!rel || rel.startsWith("..") || nodePath.isAbsolute(rel) || rel.includes(nodePath.sep) || rel.includes("/") || rel.includes("\\")) {
      throw new MakerControlError("matched wallet filename is invalid", 400);
    }
    let st;
    try {
      st = fs.lstatSync(resolved);
    } catch {
      throw new MakerControlError("matched wallet file not found", 400);
    }
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_RECOVERY_WALLET_BYTES) {
      throw new MakerControlError("matched wallet file must be a regular non-empty file", 400);
    }
    return resolved;
  }

  /** Probes noidDataDir for a local Parano1d wallet matching vaultResolvedPath's cold recovery address. Never exposes paths. */
  async function probeMatchedLocalWallet(vaultResolvedPath) {
    const empty = { ok: false, matches: [], unique: false, dir: null };
    const info = resolveNoidDataDir();
    if (!info) return empty;
    const bin = deps.tools && Array.isArray(deps.tools.swapCli) ? deps.tools.swapCli[0] : null;
    if (!bin || typeof deps.run !== "function") return empty;
    let r;
    try {
      r = await deps.run(bin, ["mm-vault", "match-wallet", "--vault", vaultResolvedPath, "--dir", info.dir, "--json"], {});
    } catch {
      return empty;
    }
    if (!r || r.code !== 0) return empty;
    let report = null;
    try {
      report = JSON.parse(String(r.stdout || "").trim());
    } catch {
      report = null;
    }
    if (!report || report.ok !== true || !Array.isArray(report.matches)) return empty;
    const valid = [];
    for (const m of report.matches) {
      if (!m || typeof m !== "object") continue;
      if (m.kind === "noid-key") {
        if (m.filename !== "wallet.key") continue;
        if (m.index !== null && m.index !== undefined) {
          if (!Number.isSafeInteger(m.index) || m.index < 0 || m.index > MAX_WALLET_KEY_INDEX) continue;
        }
        const idx = Number.isSafeInteger(m.index) ? m.index : null;
        valid.push({ kind: "noid-key", filename: "wallet.key", index: idx });
      } else if (m.kind === "wallet-file") {
        if (typeof m.filename !== "string" || !SAFE_WALLET_BASENAME_RE.test(m.filename) || m.filename.includes("..")) continue;
        valid.push({ kind: "wallet-file", filename: m.filename, index: null });
      }
    }
    return {
      ok: true,
      matches: valid,
      unique: report.unique === true && valid.length === 1,
      dir: info.dir,
    };
  }

  /** Runs `swap-cli mm-vault sync` against a validated retired vault path. Never leaks paths or RPC URLs. */
  async function runRetiredVaultSync(resolved, filename, { strict = true } = {}) {
    let noid = null;
    try {
      noid = withSettings(() => deps.noid());
    } catch {
      noid = null;
    }
    if (!noid || !noid.primary || !noid.secondary) {
      if (strict) throw new MakerControlError("two Parano1d nodes are needed to sync a vault", 503);
      return { ok: false, report: null };
    }
    const primaryNoid = String(noid.primary).trim();
    const secondaryNoid = String(noid.secondary).trim();
    const args = [
      "mm-vault", "sync",
      "--vault", resolved,
      "--noid-rpc", primaryNoid,
      "--noid-rpc-2", secondaryNoid,
      "--require-dual-node",
      "--lock-timeout-secs", "30",
      "--json",
    ];
    if ([primaryNoid, secondaryNoid].some((u) => /^https:/i.test(u))) args.push("--transport", "curl");
    let r;
    try {
      r = await deps.run(swapCli(), args, { timeoutMs: 60_000 });
    } catch (e) {
      if (strict) {
        const msg = scrubUrlsAndPaths(String((e && e.message) || e || "sync failed")).trim().slice(0, 200);
        throw new MakerControlError(`retired vault sync failed: ${msg}`, 502);
      }
      return { ok: false, report: null };
    }
    if (retiredSyncCache.size >= 256) {
      const oldestKey = retiredSyncCache.keys().next().value;
      if (oldestKey !== undefined) retiredSyncCache.delete(oldestKey);
    }
    retiredSyncCache.set(filename, now());
    retiredBalanceCache.clear();
    retiredMetaCache.delete(filename);
    retiredMatchCache.clear();
    if (!r || r.code !== 0) {
      if (strict) {
        const rawMsg = firstLine(r && r.stderr) || firstLine(r && r.stdout) || "swap-cli refused";
        const msg = rawMsg
          .split(resolved).join("<vault>")
          .split(nodePath.basename(resolved)).join("<vault>")
          .replace(/(?:\/[A-Za-z0-9._-]+){2,}|[A-Za-z]:\\[^\s"']+/g, "<path>");
        throw new MakerControlError(`retired vault sync failed: ${msg}`, 502);
      }
      return { ok: false, report: null };
    }
    let report = null;
    try {
      report = JSON.parse(String(r.stdout || "").trim());
    } catch {
      report = null;
    }
    return {
      ok: true,
      report,
      closed: report ? report.closed === true : false,
      hasPendingTx: report ? report.busy_pending_tx === true || Boolean(report.pending_txid) : false,
      clearedPendingTxid: report && typeof report.cleared_pending_txid === "string" ? report.cleared_pending_txid : null,
      confirmedTxid: report && typeof report.confirmed_txid === "string" ? report.confirmed_txid : null,
      reconciledAction: report && typeof report.reconciled_action === "string" ? scrubUrlsAndPaths(report.reconciled_action).slice(0, 80) : null,
    };
  }

  /** Lists retired vaults under <data>/maker/vault/retired with cached live on-chain balance enrichment. Never returns paths or RPC URLs. */
  async function retiredVaults() {
    let dirSt;
    try {
      dirSt = fs.lstatSync(paths.vaultRetired);
    } catch {
      return { vaults: [] };
    }
    if (!dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory()) return { vaults: [] };

    let allEntries;
    try {
      allEntries = fs.readdirSync(paths.vaultRetired);
    } catch {
      return { vaults: [] };
    }

    // Filter to actual retired vault files and sort newest-first deterministically BEFORE slicing at MAX_RETIRED_ENTRIES (A-M3 / M-5).
    const vaultFiles = allEntries.filter(
      (filename) => RETIRED_FILENAME_RE.test(filename) && !filename.includes("..") && !isExcludedRetiredJson(filename),
    );
    const retiredTs = (name) => {
      const m = /-(\d{10,16})\.json$/.exec(name);
      return m ? Number(m[1]) : 0;
    };
    vaultFiles.sort((a, b) => {
      const tb = retiredTs(b);
      const ta = retiredTs(a);
      if (tb !== ta) return tb - ta;
      return b.localeCompare(a);
    });
    const truncated = vaultFiles.length > MAX_RETIRED_ENTRIES;
    const entries = vaultFiles.slice(0, MAX_RETIRED_ENTRIES);

    let tip = null;
    try {
      tip = typeof deps.noidTip === "function" ? deps.noidTip() : null;
    } catch {
      tip = null;
    }
    const known = Number.isSafeInteger(tip);

    let noidPrimary = null;
    let noidSecondary = null;
    try {
      withSettings(() => {
        const n = typeof deps.noid === "function" ? deps.noid() : null;
        if (n && typeof n.primary === "string" && n.primary.trim()) noidPrimary = n.primary.trim();
        if (n && typeof n.secondary === "string" && n.secondary.trim()) noidSecondary = n.secondary.trim();
      });
    } catch {
      noidPrimary = null;
      noidSecondary = null;
    }

    const baseDir = nodePath.resolve(paths.vaultRetired);
    const readVaultEntry = (filename, full) => {
      let st;
      try {
        st = fs.lstatSync(full);
      } catch {
        retiredMetaCache.delete(filename);
        return null;
      }
      if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_VAULT_FILE_BYTES) {
        retiredMetaCache.delete(filename);
        return null;
      }
      let v;
      const cachedMeta = retiredMetaCache.get(filename);
      if (cachedMeta && cachedMeta.size === st.size && cachedMeta.mtimeMs === st.mtimeMs) {
        retiredMetaCache.delete(filename);
        retiredMetaCache.set(filename, cachedMeta);
        v = cachedMeta.parsed;
      } else {
        try {
          const raw = JSON.parse(fs.readFileSync(full, "utf8"));
          v = raw && typeof raw === "object" && !Array.isArray(raw) && raw.params && typeof raw.params === "object" && Number.isSafeInteger(raw.params.recover_at) ? raw : null;
        } catch {
          v = null;
        }
        if (retiredMetaCache.has(filename)) retiredMetaCache.delete(filename);
        else if (retiredMetaCache.size >= MAX_RETIRED_ENTRIES) {
          const oldest = retiredMetaCache.keys().next().value;
          if (oldest !== undefined) retiredMetaCache.delete(oldest);
        }
        retiredMetaCache.set(filename, { size: st.size, mtimeMs: st.mtimeMs, parsed: v });
      }
      if (!v) return null;
      const recoverAt = v.params.recover_at;
      const startHeight = Number.isSafeInteger(v.params.start_height) ? v.params.start_height : null;
      const periodBlocks = Number.isSafeInteger(v.params.period_blocks) ? v.params.period_blocks : null;
      const blocksLeft = known ? Math.max(0, recoverAt - tip) : null;
      const unlocked = known ? tip >= recoverAt : null;
      const cachedBig = parseNonNegBigInt(v.current_balance_micronoid);
      const cachedBalanceMicro = cachedBig !== null ? cachedBig.toString() : null;
      const openingHex =
        typeof v.current_opening_hex === "string" && v.current_opening_hex
          ? v.current_opening_hex
          : typeof v.initial_opening_hex === "string" && v.initial_opening_hex
            ? v.initial_opening_hex
            : null;
      const currentSlot = Number.isSafeInteger(v.current_slot) && v.current_slot >= 0 ? v.current_slot : null;
      return {
        full,
        size: st.size,
        mtimeMs: st.mtimeMs,
        openingHex,
        currentSlot,
        item: {
          filename,
          vaultId: typeof v.vault_id === "string" && v.vault_id ? v.vault_id.slice(0, 80) : filename.slice(0, -5),
          currentRoot: typeof v.current_root_address === "string" ? v.current_root_address : typeof v.initial_root_address === "string" ? v.initial_root_address : null,
          recoveryAddress: typeof v.params.recovery_key_hex === "string" ? v.params.recovery_key_hex : null,
          startHeight,
          recoverAt,
          periodBlocks,
          blocksLeft,
          unlocked,
          closed: v.closed === true,
          hasPendingTx: Boolean(v.pending_tx),
          liveBalanceMicro: null,
          liveBalanceNoid: null,
          cachedBalanceMicro,
          cachedBalanceNoid: cachedBalanceMicro !== null ? microText(cachedBalanceMicro) : null,
          hasMatchedLocalWallet: false,
          matchedWalletKind: null,
        },
      };
    };

    const parsed = [];
    for (const filename of entries) {
      const full = nodePath.resolve(baseDir, filename);
      const rel = nodePath.relative(baseDir, full);
      if (!rel || rel.startsWith("..") || nodePath.isAbsolute(rel) || rel.includes(nodePath.sep) || rel.includes("/") || rel.includes("\\")) continue;
      const entry = readVaultEntry(filename, full);
      if (entry) parsed.push(entry);
    }

    // A-H1: Auto-sync retired vaults with pending_tx && !closed (rate-limited to RETIRED_SYNC_CACHE_TTL_MS per file)
    // so finalized recoveries mark closed=true and expired recovery txs clear pending_tx cleanly.
    const cliBin = deps.tools && Array.isArray(deps.tools.swapCli) ? deps.tools.swapCli[0] : null;
    if (cliBin && typeof deps.run === "function" && noidPrimary && noidSecondary) {
      const tNow = now();
      for (let i = 0; i < parsed.length; i += 1) {
        const p = parsed[i];
        if (!p.item.hasPendingTx || p.item.closed) continue;
        const lastSync = retiredSyncCache.get(p.item.filename);
        if (lastSync !== undefined && tNow - lastSync >= 0 && tNow - lastSync < RETIRED_SYNC_CACHE_TTL_MS) continue;
        if (retiredSyncInFlight.has(p.item.filename)) continue;
        retiredSyncInFlight.add(p.item.filename);
        try {
          const syncRes = await runRetiredVaultSync(p.full, p.item.filename, { strict: false });
          if (syncRes.ok) {
            const refreshed = readVaultEntry(p.item.filename, p.full);
            if (refreshed) parsed[i] = refreshed;
          }
        } finally {
          retiredSyncInFlight.delete(p.item.filename);
        }
      }
    }

    if (parsed.length > 0 && noidPrimary && rpcPost) {
      const settled = await Promise.allSettled(parsed.map((p) => cachedRetiredVaultBalance(noidPrimary, p.openingHex, p.currentSlot)));
      for (let i = 0; i < parsed.length; i += 1) {
        const res = settled[i];
        if (res.status === "fulfilled" && res.value !== null) {
          parsed[i].item.liveBalanceMicro = res.value;
          parsed[i].item.liveBalanceNoid = microText(res.value);
        }
      }
    }

    const noidInfo = resolveNoidDataDir();
    if (noidInfo && cliBin && typeof deps.run === "function") {
      let keyMtimeMs = "";
      try {
        const ks = fs.lstatSync(nodePath.join(noidInfo.dir, "wallet.key"));
        if (ks && !ks.isSymbolicLink() && ks.isFile()) keyMtimeMs = String(ks.mtimeMs);
      } catch {
        keyMtimeMs = "";
      }
      const tNow = now();
      for (const p of parsed) {
        if (p.item.closed || p.item.hasPendingTx || p.item.unlocked !== true) continue;
        const mKey = `${p.full}|${p.size}|${p.mtimeMs}|${noidInfo.dir}|${noidInfo.dirMtimeMs}|${keyMtimeMs}`;
        const hit = retiredMatchCache.get(mKey);
        if (hit && tNow - hit.atMs >= 0 && tNow - hit.atMs < RETIRED_BALANCE_CACHE_TTL_MS) {
          p.item.hasMatchedLocalWallet = hit.hasMatchedLocalWallet;
          p.item.matchedWalletKind = hit.matchedWalletKind;
          continue;
        }
        try {
          const matched = await probeMatchedLocalWallet(p.full);
          const uniqueMatch = matched.unique === true && matched.matches.length === 1;
          const kind = uniqueMatch ? matched.matches[0].kind : null;
          p.item.hasMatchedLocalWallet = uniqueMatch;
          p.item.matchedWalletKind = kind;
          if (retiredMatchCache.size >= 256) {
            const oldestKey = retiredMatchCache.keys().next().value;
            if (oldestKey !== undefined) retiredMatchCache.delete(oldestKey);
          }
          retiredMatchCache.set(mKey, { atMs: now(), hasMatchedLocalWallet: uniqueMatch, matchedWalletKind: kind });
        } catch {
          p.item.hasMatchedLocalWallet = false;
          p.item.matchedWalletKind = null;
        }
      }
    }

    const vaults = parsed.map((p) => p.item);
    vaults.sort((a, b) => {
      const ua = a.unlocked === true ? 2 : a.unlocked === false ? 1 : 0;
      const ub = b.unlocked === true ? 2 : b.unlocked === false ? 1 : 0;
      if (ub !== ua) return ub - ua;
      if (b.recoverAt !== a.recoverAt) return b.recoverAt - a.recoverAt;
      return b.filename.localeCompare(a.filename);
    });
    return truncated ? { vaults, truncated: true, totalVaults: vaultFiles.length } : { vaults };
  }

  /** Strictly resolves a retired vault filename inside paths.vaultRetired, rejecting traversal and symlinks. */
  function resolveRetiredVaultPath(filename) {
    if (typeof filename !== "string" || !RETIRED_FILENAME_RE.test(filename) || filename.includes("..") || isExcludedRetiredJson(filename)) {
      throw new MakerControlError("invalid retired vault filename", 400);
    }
    const baseDir = nodePath.resolve(paths.vaultRetired);
    const resolved = nodePath.resolve(baseDir, filename);
    const rel = nodePath.relative(baseDir, resolved);
    if (!rel || rel.startsWith("..") || nodePath.isAbsolute(rel) || rel.includes(nodePath.sep) || rel.includes("/") || rel.includes("\\")) {
      throw new MakerControlError("invalid retired vault filename", 400);
    }
    let dirSt;
    try {
      dirSt = fs.lstatSync(baseDir);
    } catch {
      throw new MakerControlError("retired vault file not found", 404);
    }
    if (!dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
      throw new MakerControlError("retired vault file not found", 404);
    }
    let st;
    try {
      st = fs.lstatSync(resolved);
    } catch {
      throw new MakerControlError("retired vault file not found", 404);
    }
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      throw new MakerControlError("retired vault file is not a regular file", 400);
    }
    return resolved;
  }

  /** Reveals a retired vault file in the OS file manager (desktop only). Strictly validates filename and rejects symlinks/traversal. */
  async function revealRetiredVault(filename) {
    const resolved = resolveRetiredVaultPath(filename);
    if (typeof deps.revealFile !== "function") {
      throw new MakerControlError("Opening folders is available in the desktop program only.", 501);
    }
    await Promise.resolve(deps.revealFile(resolved));
    return { ok: true };
  }

  /** Runs `mm-vault sync --vault <retired>` on demand to reconcile pending recovery transactions (A-H1). */
  async function syncRetiredVault(filename) {
    const resolved = resolveRetiredVaultPath(filename);
    return serialized(async () => {
      const freshResolved = resolveRetiredVaultPath(filename);
      const res = await runRetiredVaultSync(freshResolved || resolved, filename, { strict: true });
      return {
        ok: true,
        closed: res.closed,
        hasPendingTx: res.hasPendingTx,
        clearedPendingTxid: res.clearedPendingTxid,
        reconciledAction: res.reconciledAction,
      };
    });
  }

  /**
   * Non-destructively archives a closed or confirmed 0-NOID retired vault (and its sidecars) into `<vaultRetired>/archived/`
   * so swept vaults no longer clutter the recovery list while preserving forensics on disk.
   */
  async function archiveRetiredVault(filename) {
    resolveRetiredVaultPath(filename);
    return serialized(async () => {
      const resolved = resolveRetiredVaultPath(filename);
      const v = readPlainJsonFileBounded(fs, resolved, MAX_VAULT_FILE_BYTES);
      if (!v || typeof v !== "object" || Array.isArray(v)) {
        throw new MakerControlError("retired vault file cannot be read", 500);
      }
      if (v.pending_tx) {
        throw new MakerControlError("cannot archive a retired vault while a recovery transaction is pending; sync status first", 409);
      }
      if (v.closed !== true) {
        let noidPrimary = null;
        try {
          withSettings(() => {
            const n = typeof deps.noid === "function" ? deps.noid() : null;
            if (n && typeof n.primary === "string" && n.primary.trim()) noidPrimary = n.primary.trim();
          });
        } catch {
          noidPrimary = null;
        }
        const openingHex =
          typeof v.current_opening_hex === "string" && v.current_opening_hex
            ? v.current_opening_hex
            : typeof v.initial_opening_hex === "string" && v.initial_opening_hex
              ? v.initial_opening_hex
              : null;
        const currentSlot = Number.isSafeInteger(v.current_slot) && v.current_slot >= 0 ? v.current_slot : null;
        if (!rpcPost || !noidPrimary || !openingHex) {
          throw new MakerControlError("cannot verify zero balance for an unclosed vault right now", 409);
        }
        const liveMicro = await queryVaultBalanceMicro(rpcPost, noidPrimary, openingHex, currentSlot);
        if (liveMicro !== "0") {
          throw new MakerControlError("cannot archive a retired vault with a non-zero or unverified balance", 409);
        }
      }
      const baseDir = nodePath.resolve(paths.vaultRetired);
      const archiveDir = nodePath.join(baseDir, "archived");
      if (fs.existsSync(archiveDir) || isLink(archiveDir)) {
        const aSt = fs.lstatSync(archiveDir);
        if (!aSt || aSt.isSymbolicLink() || !aSt.isDirectory()) {
          throw new MakerControlError("retired archive folder is not a regular directory", 409);
        }
      } else if (typeof deps.makeDirs === "function") {
        deps.makeDirs(archiveDir);
      } else {
        fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
        if (platform !== "win32") fs.chmodSync(archiveDir, 0o700);
      }
      const stem = filename.slice(0, -5);
      const sidecarExact = new Set([filename, `${stem}.maker-state.json`, `${stem}.maker-config.json`, `${stem}.maker-ui.json`]);
      const toMove = fs.readdirSync(baseDir).filter((f) => sidecarExact.has(f) || f.startsWith(`${filename}.`)).sort();
      const verified = toMove.map((f) => {
        const from = nodePath.resolve(baseDir, f);
        const rel = nodePath.relative(baseDir, from);
        if (!rel || rel.startsWith("..") || nodePath.isAbsolute(rel) || rel.includes(nodePath.sep) || rel.includes("/") || rel.includes("\\")) {
          throw new MakerControlError("invalid companion file beside retired vault", 409);
        }
        const st = fs.lstatSync(from);
        if (!st || st.isSymbolicLink() || !st.isFile()) {
          throw new MakerControlError("companion entry beside retired vault is not a regular file", 409);
        }
        return { f, from };
      });
      for (const { f, from } of verified) {
        fs.renameSync(from, nodePath.join(archiveDir, f));
      }
      retiredBalanceCache.clear();
      retiredMetaCache.delete(filename);
      retiredMatchCache.clear();
      retiredSyncCache.delete(filename);
      return { ok: true, archived: filename };
    });
  }

  /** Recovers NOID from an unlocked retired vault using auto-matched local Parano1d credentials, native file picker, or isolated 64-hex secret prompt. */
  async function recoverRetiredVault(filename, opts = {}) {
    if (opts !== undefined && opts !== null && (typeof opts !== "object" || Array.isArray(opts))) {
      throw new MakerControlError("invalid recovery options", 400);
    }
    const mode = opts && opts.mode !== undefined ? opts.mode : "auto";
    if (mode !== "auto" && mode !== "file" && mode !== "cold-key" && mode !== "retry-pending") {
      throw new MakerControlError("invalid recovery mode", 400);
    }
    const resolved = resolveRetiredVaultPath(filename);
    const hasFilePath = typeof deps.chooseRecoveryWallet === "function" && typeof deps.askColdWalletPass === "function";
    const hasColdSecret = typeof deps.askColdRecoverySecret === "function";
    const hasLocalConfirm = typeof deps.askColdKeyConfirm === "function";
    if (
      (mode === "cold-key" && !hasColdSecret) ||
      (mode === "file" && !hasFilePath) ||
      (mode === "auto" && !hasFilePath && !hasColdSecret && !hasLocalConfirm)
    ) {
      throw new MakerControlError("In-app vault recovery is available in the desktop program only.", 501);
    }
    return serialized(async () => {
      const noid = withSettings(() => deps.noid());
      if (!noid || !noid.primary || !noid.secondary) {
        throw new MakerControlError("two Parano1d nodes are needed to recover a vault", 503);
      }
      const primaryNoid = String(noid.primary).trim();
      const secondaryNoid = String(noid.secondary).trim();
      const buildRecoverArgs = (credArgs, usePassStdin) => {
        const args = [
          "mm-vault", "recover",
          "--vault", resolved,
          ...credArgs,
          "--noid-rpc", primaryNoid,
          "--noid-rpc-2", secondaryNoid,
          "--submit-rpc", primaryNoid,
        ];
        if (secondaryNoid !== primaryNoid) args.push("--submit-rpc", secondaryNoid);
        args.push("--require-dual-node");
        if (usePassStdin) args.push("--passphrase-stdin");
        args.push("--json");
        if ([primaryNoid, secondaryNoid].some((u) => /^https:/i.test(u))) args.push("--transport", "curl");
        return args;
      };
      const RECOVER_TIMEOUT_MS = 240_000;
      const runRecoverCmd = async (credArgs, { stdinBuf = null, usePassStdin = false, usedPath = null, secretToScrub = null } = {}) => {
        const args = buildRecoverArgs(credArgs, usePassStdin);
        let r;
        try {
          const runOpts = stdinBuf ? { stdin: stdinBuf, timeoutMs: RECOVER_TIMEOUT_MS } : { timeoutMs: RECOVER_TIMEOUT_MS };
          r = await deps.run(swapCli(), args, runOpts);
        } finally {
          if (Buffer.isBuffer(stdinBuf)) stdinBuf.fill(0);
        }
        retiredBalanceCache.clear();
        retiredMetaCache.delete(filename);
        retiredMatchCache.clear();
        if (!r || r.code !== 0) {
          const rawMsg = firstLine(r && r.stderr) || firstLine(r && r.stdout) || "swap-cli refused";
          if (mode === "retry-pending" && /mm-vault\s+sync|validity window expired|already observed on chain/i.test(rawMsg)) {
            const syncRes = await runRetiredVaultSync(resolved, filename, { strict: false });
            if (syncRes.ok) {
              if (syncRes.closed) {
                return {
                  ok: true,
                  synced: true,
                  closed: true,
                  pendingCleared: true,
                  txid: syncRes.confirmedTxid || null,
                  sweptNoid: null,
                  recoveryRecipient: null,
                };
              }
              if (!syncRes.hasPendingTx) {
                return {
                  ok: true,
                  synced: true,
                  closed: false,
                  pendingCleared: true,
                  clearedPendingTxid: syncRes.clearedPendingTxid,
                  txid: null,
                  sweptNoid: null,
                  recoveryRecipient: null,
                };
              }
              throw new MakerControlError(
                "recovery transaction is still awaiting 18-block finality on chain; wait a few minutes and sync again",
                409,
              );
            }
          }
          let msg = rawMsg.split(resolved).join("<vault>");
          if (usedPath) {
            msg = msg.split(usedPath).join("<wallet>").split(nodePath.basename(usedPath)).join("<wallet>");
          }
          if (secretToScrub) {
            msg = msg.split(secretToScrub).join("<secret>");
          }
          msg = msg
            .split(nodePath.basename(resolved)).join("<vault>")
            .replace(/(?:\/[A-Za-z0-9._-]+){2,}|[A-Za-z]:\\[^\s"']+/g, "<path>");
          throw new MakerControlError(`recovery failed: ${msg}`, 502);
        }
        let report = null;
        try {
          report = JSON.parse(String(r.stdout || "").trim());
        } catch {
          report = null;
        }
        const sweptMicro = report && report.swept_micronoid != null ? String(report.swept_micronoid) : null;
        return {
          ok: true,
          txid: report && typeof report.txid === "string" ? report.txid : null,
          sweptNoid: sweptMicro ? microText(sweptMicro) : null,
          recoveryRecipient: report && typeof report.recovery_recipient === "string" ? report.recovery_recipient : null,
        };
      };
      const recoverWithWalletFile = async (walletPath) => {
        let wst;
        try {
          wst = fs.lstatSync(walletPath);
        } catch {
          throw new MakerControlError("selected wallet file not found", 400);
        }
        if (!wst || wst.isSymbolicLink() || !wst.isFile() || wst.size <= 0 || wst.size > MAX_RECOVERY_WALLET_BYTES) {
          throw new MakerControlError("selected wallet file must be a regular non-empty file", 400);
        }
        if (typeof deps.askColdWalletPass !== "function") {
          throw new MakerControlError("In-app vault recovery is available in the desktop program only.", 501);
        }
        const pass = await Promise.resolve(deps.askColdWalletPass());
        if (!pass || typeof pass !== "string") return { ok: false, cancelled: true };
        const passBuf = Buffer.from(pass, "utf8");
        return await runRecoverCmd(["--recovery-wallet", walletPath], { stdinBuf: passBuf, usePassStdin: true, usedPath: walletPath, secretToScrub: pass });
      };
      const recoverWithPicker = async () => {
        if (!hasFilePath) {
          throw new MakerControlError("In-app vault recovery is available in the desktop program only.", 501);
        }
        const chosen = await Promise.resolve(deps.chooseRecoveryWallet());
        if (!chosen || typeof chosen !== "string") return { ok: false, cancelled: true };
        return await recoverWithWalletFile(chosen);
      };
      const recoverWithColdKeySecret = async () => {
        if (!hasColdSecret) {
          throw new MakerControlError("In-app vault recovery is available in the desktop program only.", 501);
        }
        const rawSecret = await Promise.resolve(deps.askColdRecoverySecret());
        if (!rawSecret || typeof rawSecret !== "string") return { ok: false, cancelled: true };
        const cleanHex = rawSecret.trim().replace(/^0x/i, "");
        if (!COLD_HEX_RE.test(cleanHex)) {
          throw new MakerControlError("recovery key must be 64 hex characters", 400);
        }
        const secBuf = Buffer.from(cleanHex, "utf8");
        return await runRecoverCmd(["--recovery-secret-stdin"], { stdinBuf: secBuf, secretToScrub: cleanHex });
      };
      const recoverWithNoidKey = async (keyPath, index) => {
        const confirmed = await Promise.resolve(deps.askColdKeyConfirm());
        if (confirmed !== true) return { ok: false, cancelled: true };
        const credArgs = ["--recovery-key-file", keyPath];
        if (Number.isSafeInteger(index) && index >= 0 && index <= MAX_WALLET_KEY_INDEX) {
          credArgs.push("--recovery-index", String(index));
        }
        return await runRecoverCmd(credArgs, { usedPath: keyPath });
      };

      if (mode === "retry-pending") return await runRecoverCmd(["--retry-pending"], {});
      if (mode === "cold-key") return await recoverWithColdKeySecret();
      if (mode === "file") return await recoverWithPicker();

      // mode === "auto": probe ~/.parano1d/data first for zero-friction match
      const probe = await probeMatchedLocalWallet(resolved);
      if (probe.unique === true && probe.matches.length === 1 && probe.dir) {
        const match = probe.matches[0];
        if (match.kind === "noid-key" && match.filename === "wallet.key" && hasLocalConfirm) {
          const keyPath = resolveRegularWalletInside(probe.dir, "wallet.key");
          return await recoverWithNoidKey(keyPath, match.index);
        }
        if (match.kind === "wallet-file" && typeof deps.askColdWalletPass === "function") {
          const walletPath = resolveRegularWalletInside(probe.dir, match.filename);
          return await recoverWithWalletFile(walletPath);
        }
      }

      if (typeof deps.chooseRecoveryMethod === "function" && hasColdSecret) {
        const method = await Promise.resolve(deps.chooseRecoveryMethod());
        if (method === "file") return await recoverWithPicker();
        if (method === "cold-key") return await recoverWithColdKeySecret();
        return { ok: false, cancelled: true };
      }
      if (hasFilePath) return await recoverWithPicker();
      if (hasColdSecret) return await recoverWithColdKeySecret();
      throw new MakerControlError("In-app vault recovery is available in the desktop program only.", 501);
    });
  }

  return {
    paths,
    status,
    nodesChanged,
    setDraft,
    requestLive,
    pauseNewOffers,
    resumeNewOffers,
    drain,
    clearHalt,
    acknowledgeParked,
    atStake,
    attachPower,
    checkUnsafe,
    addresses,
    retiredVaults,
    revealRetiredVault,
    syncRetiredVault,
    archiveRetiredVault,
    recoverRetiredVault,
    fundVault,
    renewVault,
    resumeOnLaunch,
    stop: stopChildren,
  };
}

/**
 * The executor's hard limits (live mode refuses to start without the rolling NOID outflow caps): a day never pays out more than the
 * budget (one vault period), and an hour allows at least 4 per-swap caps (capped by the budget) so remote-node mode (`concurrent = 1`)
 * can settle sequential swaps within the same hour without locking offers.
 */
function outflowLimits(d, concurrent) {
  const cap = BigInt(d && d.capMicro ? d.capMicro : "0");
  const budget = BigInt(d && d.budgetMicro ? d.budgetMicro : "0");
  const perHourSlots = BigInt(Math.max(concurrent, 4));
  const perHour = cap * perHourSlots < budget ? cap * perHourSlots : budget;
  return {
    maxConcurrentSwaps: concurrent,
    maxSwapNoidMicro: cap.toString(),
    maxHourlyNoidOutflowMicro: perHour.toString(),
    maxDailyNoidOutflowMicro: budget.toString(),
  };
}

function hostOf(u) {
  if (u === null || u === undefined || u === "") return "the built-in public sources (SafeTrade NOID/USDT via api.noidium.com, and Kraken)";
  try {
    return new URL(u).host;
  } catch {
    return "?";
  }
}

function microText(micro) {
  const v = BigInt(micro || "0");
  const w = v / 1_000_000n;
  const f = (v % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return f ? `${w}.${f}` : `${w}`;
}

/** Formats wei to a trimmed ETH decimal string (floored to 6 decimal places so displayed gas balance never overstates). */
function weiToEthText(wei) {
  const v = BigInt(wei || "0");
  const w = v / 1_000_000_000_000_000_000n;
  const rem = v % 1_000_000_000_000_000_000n;
  const f = (rem / 1_000_000_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return f ? `${w}.${f}` : `${w}`;
}

function parseNonNegBigInt(v) {
  if (typeof v === "bigint") return v >= 0n ? v : null;
  if (typeof v === "number") return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;
  if (typeof v === "string" && /^[0-9]+$/.test(v)) return BigInt(v);
  return null;
}

/** Excludes Parano1d native-asset carriers (bit 62 set, bit 63 clear); coinbase (bit 63 set) and regular slots are plain NOID. */
function isPlainNoidCreationId(cid) {
  if (cid === undefined || cid === null) return true;
  if (typeof cid === "string" && /^[0-9]+$/.test(cid)) {
    const b = BigInt(cid);
    return !((b & (1n << 62n)) !== 0n && (b & (1n << 63n)) === 0n);
  }
  if (typeof cid === "number" && Number.isFinite(cid) && cid >= 0) {
    return !(cid >= NATIVE_TAG_MIN && cid < NATIVE_TAG_MAX);
  }
  return false;
}

function readPlainJsonFileBounded(fs, filePath, maxBytes = MAX_VAULT_FILE_BYTES) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  if (!st || st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function isExcludedRetiredJson(name) {
  if (typeof name !== "string" || !name.endsWith(".json")) return true;
  if (name.startsWith(".")) return true;
  if (name.endsWith(".maker-state.json") || name.endsWith(".maker-config.json") || name.endsWith(".maker-ui.json")) return true;
  if (name.includes(".vault-fund.")) return true;
  return false;
}

async function queryHotBalanceMicro(rpcPost, noidUrl, hotWallet) {
  if (!nodecheck.isSafeRpcUrl(noidUrl)) return null;
  const res = await rpcPost(
    noidUrl,
    { jsonrpc: "2.0", id: 1, method: "paranoid_getSlotsByOwner", params: [hotWallet] },
    { timeoutMs: RPC_BALANCE_TIMEOUT_MS },
  );
  if (!res || res.error || !Array.isArray(res.result)) return null;
  const seen = new Set();
  let total = 0n;
  for (const s of res.result) {
    if (!s || typeof s !== "object" || s.empty === true) continue;
    if (s.owner !== hotWallet) continue;
    if (!Number.isSafeInteger(s.slot_index) || s.slot_index < 0) continue;
    if (seen.has(s.slot_index)) continue;
    seen.add(s.slot_index);
    if (!isPlainNoidCreationId(s.creation_id)) continue;
    const val = parseNonNegBigInt(s.value);
    if (val === null) continue;
    total += val;
  }
  return total.toString();
}

async function queryVaultBalanceMicro(rpcPost, noidUrl, openingHex, currentSlot) {
  if (!nodecheck.isSafeRpcUrl(noidUrl) || typeof openingHex !== "string" || !/^[0-9a-f]+$/i.test(openingHex)) return null;
  const res = await rpcPost(
    noidUrl,
    { jsonrpc: "2.0", id: 1, method: "paranoid_getObjectInstances", params: [openingHex, 0, 16] },
    { timeoutMs: RPC_BALANCE_TIMEOUT_MS },
  );
  if (!res || res.error || !res.result || !Array.isArray(res.result.slots)) return null;
  const seen = new Set();
  let total = 0n;
  for (const s of res.result.slots) {
    if (!s || typeof s !== "object" || s.empty === true) continue;
    if (!Number.isSafeInteger(s.slot_index) || s.slot_index < 0) continue;
    if (seen.has(s.slot_index)) continue;
    seen.add(s.slot_index);
    const val = parseNonNegBigInt(s.value);
    if (val === null) continue;
    total += val;
  }
  if (Number.isSafeInteger(currentSlot) && currentSlot >= 0 && !seen.has(currentSlot)) {
    try {
      const stRes = await rpcPost(
        noidUrl,
        { jsonrpc: "2.0", id: 2, method: "paranoid_getObjectStatus", params: [openingHex, currentSlot] },
        { timeoutMs: RPC_BALANCE_TIMEOUT_MS },
      );
      if (stRes && !stRes.error && stRes.result && stRes.result.matches_opening === true && stRes.result.slot && !stRes.result.slot.empty && stRes.result.slot.slot_index === currentSlot) {
        const val = parseNonNegBigInt(stRes.result.slot.value);
        if (val !== null) total += val;
      }
    } catch {
      /* fallback lookup failed; keep instance list total */
    }
  }
  return total.toString();
}

async function queryEthBalanceWei(rpcPost, ethNodes, ethAddr) {
  const urls = [];
  if (ethNodes.primary && nodecheck.isSafeRpcUrl(ethNodes.primary)) urls.push(ethNodes.primary);
  if (ethNodes.secondary && ethNodes.secondary !== ethNodes.primary && nodecheck.isSafeRpcUrl(ethNodes.secondary)) urls.push(ethNodes.secondary);
  for (const url of urls) {
    try {
      const res = await rpcPost(
        url,
        { jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [ethAddr, "latest"] },
        { timeoutMs: RPC_BALANCE_TIMEOUT_MS },
      );
      if (res && !res.error && typeof res.result === "string" && /^0x[0-9a-f]+$/i.test(res.result)) {
        return BigInt(res.result).toString();
      }
    } catch {
      /* try secondary */
    }
  }
  return null;
}

const URL_REDACT_RE = /\b(?:https?|wss?):\/\/[^\s"'<>]+/gi;
const PATH_REDACT_SEG =
  "(?:Application Support|No1d Swap|Program Files \\(x86\\)|Program Files|[^\\s\"'<>:),;\\\\/]+(?: (?=[^\\s\"'<>:),;\\\\/]+[\\\\/])[^\\s\"'<>:),;\\\\/]+)*)";
const PATH_REDACT_BODY = `${PATH_REDACT_SEG}(?:[\\\\/]${PATH_REDACT_SEG})*[\\\\/]?`;
const PATH_REDACT_RE = new RegExp(
  `(?:\\/(?:Users|home|tmp|var|private|opt|etc|Applications|Library|Volumes)\\/${PATH_REDACT_BODY}|(?<![A-Za-z0-9_])[A-Za-z]:[\\\\/]${PATH_REDACT_BODY}|\\\\\\\\[A-Za-z0-9._-]+\\\\${PATH_REDACT_BODY})`,
  "g",
);
const STICKY_ERROR_CODES = new Set([
  "INSUFFICIENT_CLAIM_GAS",
  "COLD_RECOVERY_REQUIRED",
  "ATTENTION_REMINDER",
]);

function isStickyErrorMsg(msg) {
  if (!msg || typeof msg !== "object") return false;
  const code = typeof msg.code === "string" ? msg.code.trim().toUpperCase() : "";
  if (code && STICKY_ERROR_CODES.has(code)) return true;
  const text = typeof msg.message === "string" ? msg.message : "";
  return /\b(?:INSUFFICIENT_CLAIM_GAS|COLD_RECOVERY_REQUIRED)\b/.test(text) || /^ALERT\s+[A-Z0-9_]+/i.test(text);
}

/** Strips control/bidi chars, http(s)/ws(s) URLs, and local OS filesystem paths from error/status text. */
function scrubUrlsAndPaths(text) {
  return String(text || "")
    .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(URL_REDACT_RE, "[redacted-url]")
    .replace(PATH_REDACT_RE, "[redacted-path]");
}

/** The last non-empty line of a child's stderr, one line, at most 200 characters (no control characters, URLs, or OS paths). */
function lastStderrLine(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((l) => scrubUrlsAndPaths(l).trim())
    .filter(Boolean);
  return lines.length ? lines[lines.length - 1].slice(0, 200) : null;
}

function firstLine(text) {
  const t = typeof text === "string" ? text.trim().split(/\r?\n/)[0] : "";
  return scrubUrlsAndPaths(t).trim().slice(0, 240);
}

/** One-line sanitized funding refusal for public UI status: no control chars, no URLs, no local filesystem paths. */
function sanitizeRefusal(text) {
  if (typeof text !== "string") return null;
  const cleaned = text
    .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\b(?:https?|wss?):\/\/\S+/gi, "<redacted>")
    .replace(PATH_REDACT_RE, "<path>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
  return cleaned || null;
}

function writeOwnerOnly(fs, file, bytes, platform) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, bytes, { mode: 0o600 });
  if (platform !== "win32") fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

const RUN_TIMEOUT_MS = 120000;
const RUN_MAX_OUT = 1 << 20;
/** Runs a tool to completion: { code, stdout, stderr }. `stdin` (a Buffer) is written and the pipe closed; the caller zero-fills it. */
function runProcess(spawn, platform, bin, args, o) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, { env: minimalEnv(platform, o.env || {}), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (e) {
      resolve({ code: -1, stdout: "", stderr: String((e && e.message) || "spawn failed") });
      return;
    }
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => {
      if (out.length < RUN_MAX_OUT) out += c.toString("utf8");
    });
    child.stderr.on("data", (c) => {
      if (err.length < RUN_MAX_OUT) err += c.toString("utf8");
    });
    const timeoutMs = Number.isFinite(o && o.timeoutMs) && o.timeoutMs > 0 ? o.timeoutMs : RUN_TIMEOUT_MS;
    const t = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* gone */
      }
    }, timeoutMs);
    if (t && typeof t.unref === "function") t.unref();
    child.on("error", (e) => {
      clearTimeout(t);
      resolve({ code: -1, stdout: out, stderr: String((e && e.message) || "spawn failed") });
    });
    child.on("close", (code) => {
      clearTimeout(t);
      resolve({ code: code === null ? -1 : code, stdout: out, stderr: err });
    });
    if (child.stdin && typeof child.stdin.on === "function") child.stdin.on("error", () => {});
    if (Buffer.isBuffer(o.stdin)) child.stdin.end(o.stdin);
    else child.stdin.end();
  });
}

const ENV_KEYS = ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TZ", "SYSTEMROOT", "SystemRoot", "WINDIR", "windir"];
/** A child environment from scratch: a short allowlist plus `extra`. Never a secret. */
function minimalEnv(platform, extra) {
  const out = {};
  for (const k of ENV_KEYS) if (typeof process.env[k] === "string") out[k] = process.env[k];
  return { ...out, ...extra };
}

/**
 * swap-cli's `is_remote_noid_url` (maker/remote.rs): an endpoint is remote unless its host is localhost, *.localhost or a loopback IP. An IPv6
 * host counts only when written in brackets; an address that does not parse, or carries a user name or password, is remote (fail closed).
 */
function noidUrlRemote(url) {
  if (typeof url !== "string" || !url.trim()) return true;
  let u;
  try {
    u = new URL(url.trim());
  } catch {
    return true;
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) return true;
  const authority = url.trim().split("://")[1] || "";
  let host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[")) {
    if (!authority.startsWith(host)) return true;
    host = host.slice(1, -1);
  }
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return false;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return false;
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") return false;
  return true;
}

module.exports = { noidUrlRemote, createMakerControl, validateDraft, priceUrlProblem, outflowLimits, makerPaths, noidToMicro, microText, weiToEthText, MakerControlError, ALLOWED_VAULT_WINDOW_DAYS, P1_ASSETS, P1_NETWORKS, MAKER_NETWORKS, makerEthNodes, PAUSE };
