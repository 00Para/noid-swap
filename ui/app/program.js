/* noid-swap operator console, program mode: the top bar, the list of swaps, the new-swap form and the settings screen.
   Pure builders (data and handlers in, element trees out); operator.js mounts them. The only requests made here are the ones of the program API
   (POST /api/newswap, POST /api/settings, POST /api/program/open, POST /api/board/slot, GET /api/settings, GET /api/program), each with the per-start token.
   No secret ever passes through this file: the recovery code, the restore input, a passphrase, a key and the board invite are shown and typed only in a window of the
   program itself. A menu item here only asks the program to open that window (POST /api/program/open {what}); nothing secret comes back and nothing is typed here.
   No inline styles or handlers (CSP). */
(() => {
  "use strict";
  let H = null; // { el, chip, state, phaseLabel }
  const KEY_LOST_PROGRAM = "This page lost its key (a reload drops it). Close this window and open the program again.";
  const focusNoScroll = (n) => {
    if (!n || typeof n.focus !== "function") return;
    try {
      n.focus({ preventScroll: true });
    } catch {
      n.focus();
    }
  };

  // ------------------------------------------------------------------ fixed words
  const PROFILE_NATIVE_ASSET = Object.freeze({
    polygon: "POL",
    "polygon-amoy": "POL",
    bsc: "BNB",
    "bsc-testnet": "BNB",
  });
  const ROLE_WORDS = { alice: "You sell NOID", bob: "You sell ETH" };
  const isErc20Asset = (a) => a === "USDT" || a === "USDC";
  const roleWords = (role, asset, profile) => {
    if (role === "bob") {
      const a = typeof asset === "string" ? asset.trim().toUpperCase() : "";
      if (isErc20Asset(a) || a === "SOL" || a === "BTC" || a === "POL" || a === "BNB" || a === "ETH") return `You sell ${a}`;
      if (typeof profile === "string" && Object.prototype.hasOwnProperty.call(PROFILE_NATIVE_ASSET, profile)) return `You sell ${PROFILE_NATIVE_ASSET[profile]}`;
    }
    return ROLE_WORDS[role] || "Role not known";
  };

  // I4: the node status is states and numbers only; the page shows a fixed phrase per state and never a URL, a host or an error text
  const NOID_WORDS = { ok: "connected", not_running: "not running: start the Parano1d wallet app", wrong_chain: "not the expected chain", behind: "behind: still catching up", error: "cannot be checked", remote_config: "not set up: two different public https:// nodes and the ticked notice are needed", disagree: "the two public nodes disagree: nothing is trusted" };
  // remote mode ("Two public HTTPS nodes"): the same fixed phrases, per node; never an address or an error text
  const REMOTE_NODE_WORDS = { ok: "connected", behind: "behind", wrong_chain: "not the expected chain", error: "cannot be checked" };
  const ETH_WORDS = { ok: "connected", idle: "not checked", unreachable: "not reachable", wrong_chain: "not the expected network", behind: "behind: still catching up", error: "cannot be checked" };
  const SOL_WORDS = { ok: "connected", down: "not reachable", off: "not checked" };
  const LEVEL = { ok: "ok", idle: "quiet", off: "quiet", down: "danger", behind: "attn", error: "attn", not_running: "danger", unreachable: "danger", wrong_chain: "danger", remote_config: "danger", disagree: "danger" };

  /** `{ noid: {word, level}, eth: {word, level}, solana: {state, word, level} }` from a NodeStatus; anything not in the fixed tables reads as "cannot be checked". */
  function nodeWords(node) {
    const one = (obj, words) => {
      const st = obj && typeof obj.state === "string" && Object.prototype.hasOwnProperty.call(words, obj.state) ? obj.state : "error";
      const out = { state: st, word: words[st], level: LEVEL[st] || "attn" };
      // the Parano1d chain identity is checked against a pinned block once the program has one; until then it says so and does not wear the verified "ok" dot
      if (words === NOID_WORDS && st === "ok" && obj && obj.chain_checked === false) {
        out.word += " (the chain is not verified yet)";
        out.level = "attn";
      }
      // remote mode: both nodes' agreement in words (the chip's name says "public nodes"); a node that is not fine is named by its place, never by its address
      if (words === NOID_WORDS && obj && obj.mode === "remote") {
        out.remote = true;
        if (st === "ok") out.word = "connected: both public nodes agree";
        else if (obj.remote && Array.isArray(obj.remote.nodes) && obj.remote.nodes.length === 2 && st !== "remote_config" && st !== "disagree") {
          const nw = (n) => (n && typeof n.state === "string" && Object.prototype.hasOwnProperty.call(REMOTE_NODE_WORDS, n.state) ? REMOTE_NODE_WORDS[n.state] : "cannot be checked");
          out.word += ` (first node: ${nw(obj.remote.nodes[0])}, second node: ${nw(obj.remote.nodes[1])})`;
        }
      }
      return out;
    };
    // `eth.production` is the mainnet endpoints' own state: { state: "idle" } while no mainnet swap or form asks for them (drawn quietly, never as an error)
    const prod = node && node.eth && node.eth.production && typeof node.eth.production === "object" ? one(node.eth.production, ETH_WORDS) : null;
    const rawProfs = node && node.eth && node.eth.profiles && typeof node.eth.profiles === "object" ? node.eth.profiles : null;
    const profiles = {};
    if (rawProfs) {
      for (const [k, v] of Object.entries(rawProfs)) {
        if (v && typeof v === "object") profiles[k] = one(v, ETH_WORDS);
      }
    }
    const solRaw = node && node.solana && typeof node.solana === "object" ? node.solana : null;
    const solSt = solRaw && typeof solRaw.state === "string" && Object.prototype.hasOwnProperty.call(SOL_WORDS, solRaw.state) ? solRaw.state : "off";
    const sol = { state: solSt, word: SOL_WORDS[solSt], level: solSt === "ok" ? "ok" : solSt === "down" ? "danger" : "idle" };
    return { noid: one(node && node.noid, NOID_WORDS), eth: one(node && node.eth, ETH_WORDS), mainnet: prod, profiles, solana: sol };
  }

  const UPDATE_WORDS = { not_configured: "Update check: not set up in this version", off: "Update check: off", none: "You have the newest version", current: "You have the newest version", available: "A new version is available", checking: "Checking for a new version", error: "The update check did not work", unknown: "Not checked yet", ask: "Not checked yet", newer: "A new version is available", never: "Not checked yet", skipped_active: "Not checked: a swap was active", unverified: "A newer release is listed but its signature does not check: do not install it.", release_check_not_configured: "This version cannot check for updates." };
  function updateWords(update) {
    const st = update && typeof update.state === "string" && Object.prototype.hasOwnProperty.call(UPDATE_WORDS, update.state) ? update.state : "unknown";
    const latest = update && typeof update.latest === "string" && /^[0-9A-Za-z.+-]{1,32}$/.test(update.latest) ? update.latest : null;
    const url = update && typeof update.url === "string" && /^https:\/\/[A-Za-z0-9\-._~:/?#@!$&'()*+,;=%]{1,200}$/.test(update.url) ? update.url : null;
    // the program's checker says "newer" (desktop/lib/updatecheck.js); "available" is the same
    const isNew = st === "available" || st === "newer";
    return { state: st, text: UPDATE_WORDS[st] + (isNew && latest ? `: ${latest}` : "") + (isNew ? ". Compare the installer's SHA-256 with the signed value in the menu's update check before installing." : ""), url: isNew ? url : null };
  }

  const chainMark = (chain, size = "sm") => (H && typeof H.chainGlyph === "function" ? H.chainGlyph(chain, size) : null);

  /** The chip of one node in words (the top bar and the first-start guide draw the same one). */
  const nodeChip = (name, w) => w.state === "idle" ? H.chip("idle", `${name}: not checked`) : H.chip(w.level === "ok" ? "ok" : w.level === "danger" ? "danger" : "attn", `${name}: ${w.word}`);
  /**
   * The top bar's chip of one node: the same words, in two parts. While the node is fine (connected) or not asked for (not checked), only its name is drawn beside the
   * dot and the state stays for a screen reader and in the title; a node that needs a look keeps its words in sight. The bar then fits one row with four chips.
   */
  const barChip = (name, w, pick, chainKey, extraTitle) => {
    const idle = w.state === "idle";
    const level = idle ? "idle" : w.level === "ok" ? "ok" : w.level === "danger" ? "danger" : "attn";
    const label = name; // a chip names a chain (Parano1d, Ethereum, Solana); "mainnet" is a fact about the network and lives in the tag beside them, never in a chip of its own
    const word = idle ? "not checked" : w.word;
    const calm = level === "ok" || level === "idle" || w.state === "ok";
    const ck = chainKey || (name === "Parano1d" ? "noid" : "eth");
    const chain = `chain-${ck}`;
    const mark = chainMark(ck, "sm");
    const state = H.el("span", { class: calm ? "node-state sr-only" : "node-state", text: `: ${word}` });
    const titleSuffix = extraTitle ? ` (${extraTitle})` : "";
    // the name is the chip's own text and the state one span after it, so the chip's text is exactly "Name: state" (no space before the colon)
    const labelKids = mark ? [mark, H.el("span", { class: "node-label", text: label }, state)] : [state];
    // a chain's chip with a `pick` is a button: it shows the person's swaps on that chain (a second press shows them all again); the status dot keeps its meaning
    if (pick) return H.el("button", { id: `pg-chain-${pick.chain}`, type: "button", class: `chip ${level} node-chip ${chain} node-btn`, title: `${label}: ${word}${titleSuffix}. Show your swaps on ${label}`, "aria-pressed": chainFilter === pick.chain ? "true" : "false", onclick: pick.onclick, ...(mark ? {} : { text: label }) }, ...labelKids);
    return H.el("span", { class: `chip ${level} node-chip ${chain}`, title: `${label}: ${word}${titleSuffix}`, ...(mark ? {} : { text: label }) }, ...labelKids);
  };

  /**
   * A chain's own button in the bar's status row (Solana now, Bitcoin from v0.5.0), drawn like the node chips and in the chain's colour.
   * When a live node level (`"ok"`, `"danger"`, `"attn"`) is provided it colours the status dot; otherwise it stays muted (`"idle"`).
   */
  const solPanelApi = () => (typeof window !== "undefined" ? window.No1dSol || window.NoidSolPanel || null : null);
  const btcPanelApi = () => (typeof window !== "undefined" ? window.NoidBtcPanel || null : null);
  const btcUiEnabled = () => !!(typeof window !== "undefined" && window.NoidRelease && window.NoidRelease.BTC_UI_ENABLED === true);
  const chainButton = (id, name, chain, title, onclick, panel, level) => {
    const lv = level === "ok" || level === "danger" || level === "attn" ? level : "idle";
    const mark = chainMark(chain, "sm");
    return H.el("button", { id, type: "button", class: `chip ${lv} node-chip chain-btn chain-${chain}`, title, "aria-expanded": panel && typeof panel.getState === "function" && panel.getState().open ? "true" : "false", onclick, ...(mark ? {} : { text: name }) }, mark, mark ? H.el("span", { text: name }) : null);
  };

  const SOL_ENDED_STATES = new Set(["settled", "refunded", "aborted", "lost", "done"]);
  const isSolSwapActive = (s) => {
    if (!s || typeof s !== "object") return false;
    const st = typeof s.state === "string" ? s.state.toLowerCase() : "";
    return !SOL_ENDED_STATES.has(st);
  };
  const solSwapNeedsYou = (s) => {
    if (!isSolSwapActive(s)) return false;
    if (typeof s.needs_you === "boolean") return s.needs_you;
    const sum = typeof s.summary === "string" ? s.summary.toLowerCase() : "";
    return /\b(fund|lock|claim|refund|sweep|reveal|revealed|self-check|action|sign|approve)\b/.test(sum) && !/\bwait/.test(sum);
  };
  const hasSolMainnetActive = (prog) => Array.isArray(prog && prog.sol_swaps) && prog.sol_swaps.some((s) => isSolSwapActive(s) && s.mainnet === true);

  const BTC_ENDED_STATES = new Set(["settled", "refunded", "aborted", "lost", "done"]);
  const isBtcSwapActive = (s) => {
    if (!s || typeof s !== "object") return false;
    const st = typeof s.phase === "string" ? s.phase.toLowerCase() : typeof s.state === "string" ? s.state.toLowerCase() : "";
    return !BTC_ENDED_STATES.has(st);
  };
  const btcSwapNeedsYou = (s) => {
    if (!isBtcSwapActive(s)) return false;
    if (typeof s.needs_you === "boolean") return s.needs_you;
    const sum = typeof s.summary === "string" ? s.summary.toLowerCase() : "";
    return /\b(fund|lock|claim|refund|verify|reveal|action|sign|approve)\b/.test(sum) && !/\bwait/.test(sum);
  };
  const hasBtcMainnetActive = (prog) =>
    Array.isArray(prog && prog.btc_swaps) &&
    prog.btc_swaps.some((s) => isBtcSwapActive(s) && (s.mainnet === true || s.network === "mainnet" || s.profile === "btc-mainnet"));

  const activeCount = (swaps) => (Array.isArray(swaps) ? swaps.filter((s) => s && s.active === true).length : 0);
  const activeSolCount = (solSwaps) => (Array.isArray(solSwaps) ? solSwaps.filter(isSolSwapActive).length : 0);
  const activeBtcCount = (btcSwaps) => (Array.isArray(btcSwaps) ? btcSwaps.filter(isBtcSwapActive).length : 0);

  /** The vault facts the page shows as banners (from /api/program only). */
  function vaultNotes(prog) {
    const v = (prog && prog.vault) || {};
    return { not_ready: v.ready !== true, unconfirmed: v.ready === true && v.recovery_confirmed !== true };
  }

  /** The list's order: swaps that need you first, then active ones, then newest first. */
  function sortSwaps(swaps) {
    return (Array.isArray(swaps) ? swaps.slice() : []).sort((a, b) => (b.needs_you === true) - (a.needs_you === true) || (b.active === true) - (a.active === true) || (Number(b.created_at) || 0) - (Number(a.created_at) || 0));
  }

  /** What changes the top bar or the list, without the ages, timestamps, tips, blocks or base fees that churn every poll. */
  function signature(prog) {
    if (!prog) return "none";
    const n = prog.node;
    const node = n
      ? {
          noid: n.noid ? { state: n.noid.state, chain_checked: n.noid.chain_checked, mode: n.noid.mode || null, remote: n.noid.remote || null } : null,
          eth: n.eth
            ? {
                state: n.eth.state,
                production: n.eth.production && typeof n.eth.production === "object" ? { state: n.eth.production.state } : null,
                profiles:
                  n.eth.profiles && typeof n.eth.profiles === "object"
                    ? Object.fromEntries(
                        Object.keys(n.eth.profiles)
                          .sort()
                          .map((k) => [k, n.eth.profiles[k] && typeof n.eth.profiles[k] === "object" ? n.eth.profiles[k].state || null : null])
                      )
                    : null,
                fee_stale: !!(n.eth.fee && n.eth.fee.stale),
                fees_stale:
                  n.eth.fees && typeof n.eth.fees === "object"
                    ? Object.fromEntries(
                        Object.keys(n.eth.fees)
                          .sort()
                          .map((k) => [k, !!(n.eth.fees[k] && n.eth.fees[k].stale)])
                      )
                    : null,
              }
            : null,
          solana: n.solana && typeof n.solana === "object" ? { state: n.solana.state || "off", cluster: n.solana.cluster || null } : null,
        }
      : null;
    const chimeMuted = !!(H && typeof H.chimeMuted === "function" && H.chimeMuted());
    const solMainnetActive = hasSolMainnetActive(prog);
    const btcMainnetActive = hasBtcMainnetActive(prog);
    const mk = prog.maker && typeof prog.maker === "object"
      ? {
          available: !!prog.maker.available,
          live: !!prog.maker.live,
          running: !!prog.maker.running,
          halted: !!prog.maker.halted,
          waiting: !!prog.maker.waiting,
          has_error: !!prog.maker.has_error,
          active_swaps: Number.isFinite(Number(prog.maker.active_swaps)) ? Math.max(0, Math.floor(Number(prog.maker.active_swaps))) : 0,
          needs_you: Number.isFinite(Number(prog.maker.needs_you)) ? Math.max(0, Math.floor(Number(prog.maker.needs_you))) : 0,
        }
      : null;
    return JSON.stringify({ v: prog.version, n: prog.network, node, vault: prog.vault, ns: prog.new_swap_allowed, swaps: prog.swaps, sol_swaps: prog.sol_swaps || null, btc_swaps: prog.btc_swaps || null, sol_mainnet: solMainnetActive, btc_mainnet: btcMainnetActive, maker: mk, board: prog.board, update: prog.update, pr: prog.payout_ready || null, token: !!(H && H.state.token), lim: limitsOpen, cf: chainFilter, cm: chimeMuted, prod: prog.form && prog.form.profiles && prog.form.profiles.production ? [prog.form.profiles.production.max_noid, prog.form.profiles.production.max_eth] : null }, (k, v) => (k === "age_s" || k === "base_fee_age_s" ? undefined : v));
  }

  // the "Limits and risks" screen is a state of the list screen: the page's screen switch (operator.js) knows "list", "new", "settings" and "swap", so the menu item sets this flag and asks for the list
  let limitsOpen = false;
  // the chain chips in the bar ("Parano1d", "Ethereum") show the swaps with a leg on that chain: null shows them all. Like limitsOpen it is a state of the list screen, cleared by every other way out.
  let chainFilter = null;

  /** Normalised live/active/health maker state from `/api/program` (`prog.maker`), guarding older mocks that omit `maker`. */
  function makerBadgeInfo(prog) {
    const mk = prog && prog.maker && typeof prog.maker === "object" ? prog.maker : null;
    if (!mk) return { live: false, halted: false, waiting: false, hasError: false, activeSwaps: 0, needsYou: 0 };
    const activeSwaps = Number.isFinite(Number(mk.active_swaps)) ? Math.max(0, Math.floor(Number(mk.active_swaps))) : 0;
    const needsYou = Number.isFinite(Number(mk.needs_you)) ? Math.max(0, Math.floor(Number(mk.needs_you))) : 0;
    return {
      live: mk.live === true,
      halted: mk.halted === true,
      waiting: mk.waiting === true,
      hasError: mk.has_error === true,
      activeSwaps,
      needsYou,
    };
  }

  /** Renders or updates the inline status dot and active-swap pill inside `#pg-lp-toggle`. */
  function syncLpButton(btn, prog) {
    if (!btn || !H || typeof H.el !== "function") return;
    const mk = makerBadgeInfo(prog);
    const bad = mk.halted || mk.needsYou > 0 || mk.hasError;
    const warn = !bad && mk.waiting;
    const liveOk = !bad && !warn && mk.live;
    if (btn.classList) {
      btn.classList.toggle("is-live", liveOk);
      btn.classList.toggle("is-bad", bad);
      btn.classList.toggle("is-warn", warn);
      btn.classList.toggle("has-active", mk.activeSwaps > 0);
      btn.classList.toggle("has-needs", mk.needsYou > 0 || mk.halted || mk.hasError);
    }
    while (btn.firstChild) btn.removeChild(btn.firstChild);
    if (bad) btn.appendChild(H.el("span", { class: "pg-lp-dot bad", "aria-hidden": "true" }));
    else if (warn) btn.appendChild(H.el("span", { class: "pg-lp-dot warn", "aria-hidden": "true" }));
    else if (mk.live) btn.appendChild(H.el("span", { class: "pg-lp-dot", "aria-hidden": "true" }));
    btn.appendChild(H.el("span", { class: "pg-lp-lbl", text: "Provide Liquidity" }));
    if (mk.activeSwaps > 0) {
      btn.appendChild(H.el("span", { class: "pg-count pg-lp-count", text: mk.activeSwaps === 1 ? "1 active" : `${mk.activeSwaps} active` }));
    }
    const parts = ["Provide Liquidity"];
    if (mk.halted) parts.push("stopped for safety — needs attention");
    else if (mk.needsYou > 0) parts.push("needs attention");
    else if (mk.hasError) parts.push("error — needs attention");
    else if (mk.waiting) parts.push("waiting");
    else if (mk.live) parts.push("live");
    if (mk.activeSwaps > 0) parts.push(mk.activeSwaps === 1 ? "1 active swap" : `${mk.activeSwaps} active swaps`);
    btn.setAttribute("title", parts.join(" · "));
  }

  /**
   * The bar drawn by topBar, brought to another screen in place (no redraw, so the buttons under the pointer keep their hover and focus). Only the screen-bound
   * marks change: "Your swaps" is the current page on the list. False when a redraw is needed instead (the list's own limits or chain filter would be cleared,
   * which changes the bar's signature, or the bar is not there).
   */
  function updateTopBar(bar, ui) {
    if (!bar || typeof bar.querySelector !== "function") return false;
    const screen = ui && ui.screen;
    if (screen && screen !== "list" && (limitsOpen || chainFilter)) return false;
    const swapsBtn = bar.querySelector(".pg-swaps-btn");
    if (!swapsBtn) return false;
    if (screen === "list" && !limitsOpen && !chainFilter) swapsBtn.setAttribute("aria-current", "page");
    else swapsBtn.removeAttribute("aria-current");
    const lpBtn = bar.querySelector("#pg-lp-toggle");
    if (lpBtn && ui && ui.program) syncLpButton(lpBtn, ui.program);
    return true;
  }

  // ------------------------------------------------------------------ transport
  const REQUEST_TIMEOUT_MS = 15_000;
  async function request(method, path, body, opts) {
    const timeoutMs = opts && typeof opts.timeoutMs === "number" ? opts.timeoutMs : REQUEST_TIMEOUT_MS;
    const ac = typeof AbortController === "function" && timeoutMs > 0 ? new AbortController() : null;
    const timer = ac ? setTimeout(() => ac.abort(), timeoutMs) : null;
    try {
      const init = {
        method,
        cache: "no-store",
        ...(ac ? { signal: ac.signal } : {}),
        headers: { "x-swap-token": H.state.token || "", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      };
      if (body !== undefined) init.body = JSON.stringify(body);
      const r = await fetch(path, init);
      const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
      return { ok: r.ok, status: r.status, json: j };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }
  const errorText = (r) => (r.json && typeof r.json.error === "string" && r.json.error) || `HTTP ${r.status}`;

  // ------------------------------------------------------------------ the top bar
  const testNetworksHidden = () => !!(window.NoidRelease && window.NoidRelease.TEST_NETWORKS_HIDDEN === true) && window.NoidShowTestNetworks !== true;
  const evmL2UiEnabled = () => !!(window.NoidRelease && window.NoidRelease.EVM_L2_UI_ENABLED === true);
  const MAINNET_PROFILE_SET = new Set(["production", "base", "optimism", "arbitrum", "polygon", "bsc"]);
  const isMainnetProf = (p) => typeof p === "string" && MAINNET_PROFILE_SET.has(p);
  const EXTRA_EVM_MAINNET_KEYS = Object.freeze(["base", "optimism", "arbitrum", "polygon", "bsc"]);
  const EXTRA_EVM_TEST_KEYS = Object.freeze(["base-sepolia", "optimism-sepolia", "arbitrum-sepolia", "polygon-amoy", "bsc-testnet"]);
  const EVM_PROFILE_CHAIN_KEY = Object.freeze({
    production: "eth",
    sepolia: "eth",
    rehearsal: "eth",
    base: "base",
    "base-sepolia": "base",
    optimism: "optimism",
    "optimism-sepolia": "optimism",
    arbitrum: "arbitrum",
    "arbitrum-sepolia": "arbitrum",
    polygon: "polygon",
    "polygon-amoy": "polygon",
    bsc: "bsc",
    "bsc-testnet": "bsc",
  });
  const EXTRA_EVM_CHIP_LABEL = Object.freeze({
    base: "Base",
    "base-sepolia": "Base Sepolia",
    optimism: "Optimism",
    "optimism-sepolia": "Optimism Sepolia",
    arbitrum: "Arbitrum",
    "arbitrum-sepolia": "Arbitrum Sepolia",
    polygon: "Polygon",
    "polygon-amoy": "Polygon Amoy",
    bsc: "BSC",
    "bsc-testnet": "BSC Testnet",
  });
  const CHAIN_NAME = Object.freeze({
    noid: "Parano1d",
    eth: "Ethereum",
    base: "Base",
    optimism: "Optimism",
    arbitrum: "Arbitrum One",
    polygon: "Polygon PoS",
    bsc: "BNB Smart Chain",
    sol: "Solana",
    btc: "Bitcoin",
  });
  const CHAIN_PILL_LABEL = Object.freeze({
    eth: "Ethereum",
    base: "Base",
    optimism: "Optimism",
    arbitrum: "Arbitrum",
    polygon: "Polygon",
    bsc: "BNB Chain",
    sol: "Solana",
    btc: "Bitcoin",
  });
  const MAINNET_CHAIN_CARDS = Object.freeze([
    { chain: "eth", profile: "production", name: "Ethereum", assets: "ETH · USDT · USDC" },
    { chain: "base", profile: "base", name: "Base", assets: "ETH · USDC" },
    { chain: "optimism", profile: "optimism", name: "Optimism", assets: "ETH · USDC · USDT" },
    { chain: "arbitrum", profile: "arbitrum", name: "Arbitrum", assets: "ETH · USDC · USDT" },
    { chain: "polygon", profile: "polygon", name: "Polygon", assets: "POL · USDC · USDT" },
    { chain: "bsc", profile: "bsc", name: "BNB Chain", assets: "BNB · USDT · USDC" },
    { chain: "sol", profile: "sol", name: "Solana", assets: "SOL · USDC" },
    { chain: "btc", profile: "btc", name: "Bitcoin", assets: "BTC" },
  ]);
  const EVM_PROFILE_BADGE = Object.freeze({
    base: "Base",
    "base-sepolia": "Base Sepolia",
    optimism: "Optimism",
    "optimism-sepolia": "Optimism Sepolia",
    arbitrum: "Arbitrum One",
    "arbitrum-sepolia": "Arbitrum Sepolia",
    polygon: "Polygon PoS",
    "polygon-amoy": "Polygon Amoy",
    bsc: "BNB Smart Chain",
    "bsc-testnet": "BSC Testnet",
  });
  const isSolSwapItem = (s) => !!(s && (s._chain === "sol" || s.chain === "solana"));
  const isBtcSwapItem = (s) => !!(s && (s._chain === "btc" || s.chain === "bitcoin"));
  const swapChainKey = (s) => {
    if (isSolSwapItem(s)) return "sol";
    if (isBtcSwapItem(s)) return "btc";
    if (s && typeof s.profile === "string" && Object.prototype.hasOwnProperty.call(EVM_PROFILE_CHAIN_KEY, s.profile)) {
      return EVM_PROFILE_CHAIN_KEY[s.profile];
    }
    if (s && ((s.give && s.give.coin === "pol") || (s.get && s.get.coin === "pol") || s.asset === "POL")) return "polygon";
    if (s && ((s.give && s.give.coin === "bnb") || (s.get && s.get.coin === "bnb") || s.asset === "BNB")) return "bsc";
    return "eth";
  };

  /** What a menu item asks the program to open: its own window (never this page). */
  const OPEN_ITEMS = [
    ["recovery-code", "Recovery code"],
    ["restore", "Restore from a recovery code"],
    ["import", "Import an old swap folder"],
    ["invite", "Offers board invite"],
    ["help", "Help"],
  ];

  let refreshingCount = 0;

  /** Closes open slide-over screens (`ob`, `sol`, `btc`, `lp`) except `except`. Returns true if any closed. */
  function closePanels(except) {
    let closed = false;
    const d = typeof document !== "undefined" && document && typeof document.getElementById === "function" ? document : null;
    const ob = d ? d.getElementById("ob-root") : null;
    if (except !== "ob" && ob && !ob.hidden) {
      const back = d.getElementById("ob-back-btn");
      if (back) {
        back.click();
        closed = true;
      }
    }
    for (const [name, P] of [["sol", solPanelApi()], ["btc", typeof window !== "undefined" ? window.NoidBtcPanel : null], ["lp", typeof window !== "undefined" ? window.NoidLiquidityPanel : null]]) {
      if (except !== name && P && typeof P.getState === "function" && typeof P.close === "function" && P.getState().open) {
        P.close();
        closed = true;
      }
    }
    return closed;
  }

  // ---- M5: one-tap explicit health check drawer (never fires on boot or background poll) ----
  const HEALTH_STATUS_LABELS = Object.freeze({ ok: "OK", warn: "Attention", error: "Issue", off: "Off" });
  const HEALTH_OVERALL_TITLES = Object.freeze({
    ready: "Everything looks ready",
    attention: "Needs attention before swapping",
    issue: "Connection or setup issue",
  });
  const healthDrawerState = {
    open: false,
    loading: false,
    inFlight: null,
    seq: 0,
    result: null,
    error: null,
    lastOverall: null,
    onDocKeyDown: null,
  };

  function syncHealthButton() {
    const btn = typeof document !== "undefined" && typeof document.getElementById === "function" ? document.getElementById("pg-health-btn") : null;
    if (!btn) return;
    btn.setAttribute("aria-expanded", healthDrawerState.open ? "true" : "false");
    if (btn.classList) {
      btn.classList.toggle("is-ready", healthDrawerState.lastOverall === "ready");
      btn.classList.toggle("is-attention", healthDrawerState.lastOverall === "attention");
      btn.classList.toggle("is-issue", healthDrawerState.lastOverall === "issue");
    }
  }

  function closeHealthDrawer() {
    healthDrawerState.open = false;
    healthDrawerState.loading = false;
    healthDrawerState.inFlight = null;
    healthDrawerState.seq += 1;
    const d = typeof document !== "undefined" ? document : null;
    if (d && healthDrawerState.onDocKeyDown && typeof d.removeEventListener === "function") {
      d.removeEventListener("keydown", healthDrawerState.onDocKeyDown);
    }
    healthDrawerState.onDocKeyDown = null;
    const drawer = d && typeof d.getElementById === "function" ? d.getElementById("pg-health-drawer") : null;
    if (drawer && typeof drawer.remove === "function") drawer.remove();
    syncHealthButton();
    const btn = d && typeof d.getElementById === "function" ? d.getElementById("pg-health-btn") : null;
    if (btn && typeof btn.focus === "function") {
      try {
        btn.focus();
      } catch {
        /* ignore */
      }
    }
  }

  function formatHealthTime(ts) {
    if (!Number.isFinite(ts) || ts <= 0) return "Checked just now";
    const dt = new Date(ts);
    const p = (n) => String(n).padStart(2, "0");
    return `Checked at ${p(dt.getHours())}:${p(dt.getMinutes())}:${p(dt.getSeconds())}`;
  }

  function renderHealthDrawer(h) {
    const d = typeof document !== "undefined" ? document : null;
    if (!d || !d.body || !H || typeof H.el !== "function") return null;
    const el = H.el;
    let drawer = typeof d.getElementById === "function" ? d.getElementById("pg-health-drawer") : null;
    if (!healthDrawerState.open) {
      if (drawer && typeof drawer.remove === "function") drawer.remove();
      syncHealthButton();
      return null;
    }
    const isNew = !drawer;
    if (isNew) {
      drawer = el("div", {
        id: "pg-health-drawer",
        class: "pg-health-drawer",
        role: "dialog",
        "aria-modal": "true",
        "aria-labelledby": "pg-health-title",
        tabindex: "-1",
        onclick: (e) => {
          if (e && e.target === drawer) closeHealthDrawer();
        },
        onkeydown: (e) => {
          if (e && e.key === "Escape") {
            if (typeof e.preventDefault === "function") e.preventDefault();
            closeHealthDrawer();
          }
        },
      });
      d.body.appendChild(drawer);
    }
    while (drawer.firstChild) drawer.removeChild(drawer.firstChild);
    const res = healthDrawerState.result;
    const overall = res && typeof res.overall === "string" ? res.overall : null;
    const overallTitle = (overall && HEALTH_OVERALL_TITLES[overall]) || "App health";

    const bodyNodes = [];
    if (healthDrawerState.loading) {
      bodyNodes.push(
        el(
          "div",
          { class: "pg-health-loading", role: "status" },
          el("p", { class: "pg-health-lead", text: "Running quick diagnostics..." }),
          el("p", { class: "dim", text: "Checking Parano1d node, Ethereum & L2, Solana, offer relays, and vault & payout readiness (up to 3 s)." })
        )
      );
    } else if (healthDrawerState.error) {
      bodyNodes.push(
        el(
          "div",
          { class: "alarm bad", role: "alert" },
          el("p", { text: healthDrawerState.error }),
          el("p", { class: "dim", text: "Check your desktop connection and try Re-check." })
        )
      );
    } else if (res) {
      bodyNodes.push(
        el(
          "div",
          { class: `pg-health-banner is-${overall || "attention"}` },
          el("strong", { text: overallTitle }),
          el("span", { class: "pg-health-time", text: formatHealthTime(res.checked_at) })
        )
      );
      const list = el("ul", { class: "pg-health-list", "aria-label": "Health check items" });
      for (const it of Array.isArray(res.items) ? res.items : []) {
        const st = it && typeof it.status === "string" && HEALTH_STATUS_LABELS[it.status] ? it.status : "error";
        list.appendChild(
          el(
            "li",
            { class: `pg-health-item is-${st}` },
            el(
              "div",
              { class: "pg-health-item-top" },
              el("span", { class: "pg-health-label", text: String((it && it.label) || "") }),
              el("span", { class: `pg-health-pill is-${st}`, text: HEALTH_STATUS_LABELS[st] })
            ),
            el("p", { class: "pg-health-summary", text: String((it && it.summary) || "") }),
            it && it.fix ? el("p", { class: "pg-health-fix", text: String(it.fix) }) : null
          )
        );
      }
      bodyNodes.push(list);
    }

    const panel = el(
      "div",
      { class: "pg-health-panel" },
      el(
        "div",
        { class: "pg-health-head" },
        el(
          "div",
          { class: "pg-health-title-wrap" },
          el("h2", { id: "pg-health-title", text: "App health" }),
          el("p", { class: "dim", text: "On-demand check of nodes, offer relays, vault, and payout setup." })
        ),
        el("button", { id: "pg-health-close", type: "button", class: "btn ghost sm", "aria-label": "Close app health", onclick: () => closeHealthDrawer() }, "Close")
      ),
      el("div", { class: "pg-health-body" }, ...bodyNodes),
      el(
        "div",
        { class: "pg-health-foot" },
        el("button", { id: "pg-health-recheck", type: "button", class: "btn primary sm", disabled: healthDrawerState.loading ? true : null, onclick: () => runHealthProbe(h) }, healthDrawerState.loading ? "Checking..." : "Re-check"),
        el(
          "button",
          {
            id: "pg-health-settings",
            type: "button",
            class: "btn ghost sm",
            onclick: () => {
              closeHealthDrawer();
              if (h && typeof h.go === "function") h.go("settings");
            },
          },
          "Settings"
        )
      )
    );
    drawer.appendChild(panel);
    if (isNew) {
      const closeBtn = typeof d.getElementById === "function" ? d.getElementById("pg-health-close") : null;
      if (closeBtn && typeof closeBtn.focus === "function") {
        try {
          closeBtn.focus();
        } catch {
          /* ignore */
        }
      }
    }
    syncHealthButton();
    return drawer;
  }

  function runHealthProbe(h) {
    if (healthDrawerState.loading && healthDrawerState.inFlight) {
      return healthDrawerState.inFlight;
    }
    const seq = ++healthDrawerState.seq;
    healthDrawerState.loading = true;
    healthDrawerState.error = null;
    renderHealthDrawer(h);
    const p = (async () => {
      let timer = null;
      let timedOut = false;
      try {
        const reqPromise = request("GET", "/api/program/health");
        const racePromise =
          typeof setTimeout === "function"
            ? new Promise((resolve) => {
                const id = setTimeout(() => {
                  timedOut = true;
                  resolve({ ok: false, status: 504, json: null, timedOut: true });
                }, 7000);
                // Headless test harnesses stub setTimeout as () => 0; only keep a real timer handle.
                if (id) timer = id;
              })
            : null;
        const r = timer ? await Promise.race([reqPromise, racePromise]) : await reqPromise;
        if (!healthDrawerState.open || healthDrawerState.seq !== seq) return null;
        healthDrawerState.loading = false;
        if (timedOut) {
          healthDrawerState.error = "Health check timed out.";
          healthDrawerState.lastOverall = "issue";
        } else if (r && r.ok && r.json && Array.isArray(r.json.items)) {
          healthDrawerState.result = r.json;
          healthDrawerState.lastOverall = typeof r.json.overall === "string" ? r.json.overall : null;
        } else {
          healthDrawerState.error = errorText(r);
          healthDrawerState.lastOverall = "issue";
        }
      } catch {
        if (!healthDrawerState.open || healthDrawerState.seq !== seq) return null;
        healthDrawerState.loading = false;
        healthDrawerState.error = "The program could not run the health check.";
        healthDrawerState.lastOverall = "issue";
      } finally {
        if (timer && typeof clearTimeout === "function") clearTimeout(timer);
        if (healthDrawerState.inFlight === p) healthDrawerState.inFlight = null;
      }
      if (healthDrawerState.open && healthDrawerState.seq === seq) renderHealthDrawer(h);
      return healthDrawerState.result;
    })();
    healthDrawerState.inFlight = p;
    return p;
  }

  function openHealthDrawer(h) {
    const d = typeof document !== "undefined" ? document : null;
    healthDrawerState.open = true;
    if (d && typeof d.addEventListener === "function" && !healthDrawerState.onDocKeyDown) {
      healthDrawerState.onDocKeyDown = (e) => {
        if (healthDrawerState.open && e && e.key === "Escape") {
          if (typeof e.preventDefault === "function") e.preventDefault();
          closeHealthDrawer();
        }
      };
      d.addEventListener("keydown", healthDrawerState.onDocKeyDown);
    }
    return runHealthProbe(h);
  }

  /**
   * The bar over every screen: the mark, "Your swaps" with the number of active ones, the network in words, the two node states in words and the menu. No Alice/Bob switch:
   * each swap has its own role. `h`: { go(screen), open(what), refresh() }.
   */
  function topBar(prog, ui, h) {
    const el = H.el;
    const nodes = nodeWords(prog && prog.node);
    const rawSwaps = Array.isArray(prog && prog.swaps) ? prog.swaps : [];
    const ethActive = activeCount(rawSwaps);
    const solActive = activeSolCount(prog && prog.sol_swaps);
    const btcActive = activeBtcCount(prog && prog.btc_swaps);
    const n = ethActive + solActive + btcActive;
    const openMainnetSwaps = rawSwaps.filter((s) => s && s.network === "mainnet" && (s.active === true || !s.phase));
    const hasL1MainnetOpen = openMainnetSwaps.some((s) => !s.profile || s.profile === "production");
    const hasNonL1MainnetOpen = openMainnetSwaps.some((s) => typeof s.profile === "string" && s.profile !== "production" && MAINNET_PROFILE_SET.has(s.profile));
    const hasMultiEvmBar = evmL2UiEnabled() && Boolean(prog && prog.form && prog.form.profiles && EXTRA_EVM_MAINNET_KEYS.some((k) => Boolean(prog.form.profiles[k])));
    const mainnetTagText = hasMultiEvmBar || (hasNonL1MainnetOpen && !hasL1MainnetOpen) ? "Mainnet: real funds" : "Ethereum mainnet: real funds";
    const activeTestSwaps = rawSwaps.filter((s) => s && s.active === true && s.network !== "mainnet");
    const hasL1TestActive = activeTestSwaps.some((s) => !s.profile || s.profile === "sepolia" || s.profile === "rehearsal");
    const testNetChipText = activeTestSwaps.length > 0 && !hasL1TestActive ? "EVM test network" : "Ethereum test network";
    // R6: Mainnet is a mode, not a danger: an inverted tag with words, so the difference never rests on colour alone. The NOID is real on every network, so a test network says it is the EVM side that is a test.
    const net = prog && prog.network === "mainnet" ? el("span", { class: "tag real", text: mainnetTagText }) : prog && prog.network === "test" ? (ethActive > 0 ? H.chip("quiet", testNetChipText) : null) : H.chip("danger", "Network not recognised");
    const solMainnetActive = hasSolMainnetActive(prog);
    const solMainnetTag = solMainnetActive ? el("span", { class: "tag real", id: "pg-sol-mainnet-tag", text: "Solana mainnet: real funds" }) : null;
    const btcMainnetTag = btcUiEnabled() && hasBtcMainnetActive(prog) ? el("span", { class: "tag real", id: "pg-btc-mainnet-tag", text: "Bitcoin mainnet: real funds" }) : null;
    // on mainnet the one Ethereum chip carries the worse of the two reads (the program's own endpoints and the mainnet ones); only a session on a test network keeps the mainnet endpoints' chip, named for what it is.
    // When a specific non-L1 EVM profile (Base, Optimism, Arbitrum, Polygon, BSC) is degraded while Ethereum L1 is healthy/idle, surface that specific chain chip instead of misblaming Ethereum.
    const RANK = { quiet: 0, ok: 1, attn: 2, danger: 3 };
    const onMainnet = !!(prog && prog.network === "mainnet");
    const degradedExtra = [];
    for (const p of [...EXTRA_EVM_MAINNET_KEYS, ...EXTRA_EVM_TEST_KEYS]) {
      const w = nodes.profiles && nodes.profiles[p];
      if (w && w.state !== "idle" && (RANK[w.level] || 0) >= 2) {
        degradedExtra.push({ profile: p, chain: EVM_PROFILE_CHAIN_KEY[p] || "eth", label: EXTRA_EVM_CHIP_LABEL[p] || p, words: w });
      }
    }
    let ethBarWords = onMainnet && nodes.mainnet && (RANK[nodes.mainnet.level] || 0) > (RANK[nodes.eth.level] || 0) ? nodes.mainnet : nodes.eth;
    if (degradedExtra.length > 0) {
      const l1Reads = [];
      for (const k of ["production", "sepolia", "rehearsal"]) {
        const w = nodes.profiles && nodes.profiles[k];
        if (w && w.state !== "idle") l1Reads.push(w);
      }
      if (nodes.mainnet && nodes.mainnet.state !== "idle" && !(nodes.profiles && nodes.profiles.production)) l1Reads.push(nodes.mainnet);
      if (l1Reads.length > 0) {
        ethBarWords = l1Reads.reduce((worst, cur) => ((RANK[cur.level] || 0) > (RANK[worst.level] || 0) ? cur : worst), l1Reads[0]);
      } else {
        ethBarWords = { state: "idle", word: ETH_WORDS.idle, level: "quiet" };
      }
    }
    const mainnetOnTest = !!(nodes.mainnet && !onMainnet);
    if (ui && ui.screen && ui.screen !== "list") {
      limitsOpen = false;
      chainFilter = null;
    }
    // The open screen (Offers, Provide Liquidity, Solana, Bitcoin) stays until the page's next screen is ready: goScreen calls `beforeShow` after its own reads
    // (settings, the new-swap form) and right before it draws, so the old page never flashes between the two.
    // A host whose go() does not know `beforeShow` still gets the screens closed once it has drawn; a navigation that lost to a newer one (goScreen answers false) leaves them to that one.
    const navigate = (screen, opts) => {
      const r = h.go(screen, opts);
      if (r && typeof r.then === "function") return r.then((drawn) => {
        if (drawn !== false) closePanels();
        return drawn;
      });
      if (r !== false) closePanels();
      return r;
    };
    const goTo = (screen) => {
      const wasLimits = limitsOpen;
      limitsOpen = false;
      chainFilter = null;
      return navigate(screen, { beforeShow: closePanels, transition: wasLimits });
    };
    const showChain = (chain) => () => {
      const wasLimits = limitsOpen;
      limitsOpen = false;
      chainFilter = chainFilter === chain ? null : chain;
      return navigate("list", { beforeShow: closePanels, transition: wasLimits });
    };
    const ic = (name) => (H.icon ? H.icon(name) : null);
    const summary = el("summary", { class: "btn ghost sm", "aria-label": "Menu" }, ic("menu"), el("span", { text: "Menu" }));
    const menu = el("details", { class: "pg-menu" }, summary);
    // Escape closes the menu and gives focus back to its button (a details element does not do that by itself)
    menu.addEventListener("keydown", (ev) => {
      if (ev && ev.key === "Escape" && menu.open) {
        menu.removeAttribute("open");
        focusNoScroll(summary);
      }
    });
    const list = el("ul", { class: "pg-menu-list" });
    const item = (label, fn) => list.appendChild(el("li", {}, el("button", { type: "button", class: "btn sm", onclick: async () => { menu.removeAttribute("open"); await fn(); } }, label)));
    const sep = (heading) => {
      list.appendChild(el("li", { class: "pg-menu-sep", role: "separator", "aria-hidden": "true" }));
      if (heading) list.appendChild(el("li", { class: "pg-menu-head", "aria-hidden": "true", text: heading }));
    };
    const openLabel = (what) => {
      const pair = OPEN_ITEMS.find(([k]) => k === what);
      return pair ? pair[1] : what;
    };
    // Primary workspace & trading controls
    item("Settings", () => goTo("settings"));
    item("Practice swap", () => goTo("practice"));
    item(openLabel("invite"), () => h.open("invite"));
    item("Limits and risks", () => {
      const wasLimits = limitsOpen;
      limitsOpen = true;
      return navigate("list", { beforeShow: closePanels, transition: !wasLimits });
    });
    // Recovery & backup tools
    sep("Recovery & backup");
    item(openLabel("recovery-code"), () => h.open("recovery-code"));
    item("Restore a swap\u2026", () => goTo("restore"));
    item(openLabel("restore"), () => h.open("restore"));
    item(openLabel("import"), () => h.open("import"));
    // Help & updates
    sep();
    item(openLabel("help"), () => h.open("help"));
    // the program runs the check and answers in its own dialog; the line below the menu shows the result at the next read
    item("Check for a new version", async () => {
      await h.open("update-check");
      await h.refresh();
    });
    const up = updateWords(prog && prog.update);
    menu.appendChild(el("div", { class: "pg-menu-pop" }, list, el("p", { class: "pg-update dim" }, up.text, up.url ? el("span", {}, " ", H.copyButton ? H.copyButton(up.url, "the download address", "Copy the download address") : null) : null)));
    const solPanel = solPanelApi();
    const solTitle = nodes.solana.state === "off" ? "Open the Solana swaps" : `Solana: ${nodes.solana.word}. Open the Solana swaps`;
    const chimeMuted = !!(h && typeof h.chimeMuted === "function" ? h.chimeMuted() : H && typeof H.chimeMuted === "function" && H.chimeMuted());
    const bellSvg = (() => {
      if (typeof document === "undefined" || typeof document.createElementNS !== "function") return null;
      const NS = "http://www.w3.org/2000/svg";
      const s = document.createElementNS(NS, "svg");
      s.setAttribute("class", "ic");
      s.setAttribute("viewBox", "0 0 16 16");
      s.setAttribute("aria-hidden", "true");
      s.setAttribute("focusable", "false");
      const addPath = (d) => {
        const p = document.createElementNS(NS, "path");
        p.setAttribute("d", d);
        s.appendChild(p);
      };
      addPath("M12 10.5H4c.8-.8 1.2-1.8 1.2-3.5a2.8 2.8 0 0 1 5.6 0c0 1.7.4 2.7 1.2 3.5z");
      addPath("M6.7 12.6a1.4 1.4 0 0 0 2.6 0");
      if (chimeMuted) addPath("M2.5 2.5l11 11");
      return s;
    })();
    const chimeBtn = el(
      "button",
      {
        id: "pg-chime-toggle",
        type: "button",
        class: "btn ghost pg-chime-btn" + (chimeMuted ? " is-muted" : ""),
        "aria-pressed": chimeMuted ? "true" : "false",
        "aria-label": chimeMuted ? "Milestone chime muted. Enable sound" : "Milestone chime on. Mute sound",
        title: chimeMuted ? "Milestone chime muted (click to unmute)" : "Milestone chime on (click to mute)",
        onclick: () => {
          if (h && typeof h.toggleChime === "function") h.toggleChime();
          else if (H && typeof H.toggleChime === "function") H.toggleChime();
        },
      },
      bellSvg,
      el("span", { class: "sr-only", text: chimeMuted ? "Unmute chime" : "Mute chime" })
    );
    const hasSwapOnChain = (ck) => rawSwaps.some((s) => !isSolSwapItem(s) && swapChainKey(s) === ck);
    const MIN_REFRESH_SPIN_MS = 450;
    const refreshBtn = el(
      "button",
      {
        type: "button",
        class: refreshingCount > 0 ? "btn ghost icon pg-refresh-btn is-refreshing" : "btn ghost icon pg-refresh-btn",
        "aria-label": "Refresh",
        title: "Refresh",
        onclick: () => {
          refreshingCount += 1;
          const startedAt = Date.now();
          if (refreshBtn.classList) refreshBtn.classList.add("is-refreshing");
          const finish = () => {
            refreshingCount = Math.max(0, refreshingCount - 1);
            if (refreshingCount === 0) {
              const live = (typeof document !== "undefined" && typeof document.querySelector === "function" && document.querySelector(".pg-refresh-btn")) || refreshBtn;
              if (live && live.classList) live.classList.remove("is-refreshing");
              if (refreshBtn && refreshBtn !== live && refreshBtn.classList) refreshBtn.classList.remove("is-refreshing");
            }
          };
          const done = () => {
            const wait = Math.max(0, MIN_REFRESH_SPIN_MS - (Date.now() - startedAt));
            if (wait > 0 && typeof setTimeout === "function") {
              const tid = setTimeout(finish, wait);
              // Headless test harnesses stub setTimeout as () => 0; settle immediately when no real timer was scheduled.
              if (!tid) finish();
            } else {
              finish();
            }
          };
          let p;
          try {
            p = h.refresh();
          } catch (e) {
            finish();
            throw e;
          }
          if (p && typeof p.then === "function") p.then(done, done);
          else done();
        },
      },
      ic("refresh"),
      el("span", { class: "sr-only", text: "Refresh" }),
    );
    const obOpen = !!(typeof document !== "undefined" && typeof document.getElementById === "function" && document.getElementById("ob-root") && !document.getElementById("ob-root").hidden);
    const ethExtraTitle = mainnetOnTest ? `Ethereum mainnet: ${nodes.mainnet.state === "idle" ? "not checked" : nodes.mainnet.word}` : null;
    const healthBtn = el(
      "button",
      {
        id: "pg-health-btn",
        type: "button",
        class: "btn ghost sm pg-health-btn" + (healthDrawerState.lastOverall ? ` is-${healthDrawerState.lastOverall}` : ""),
        "aria-expanded": healthDrawerState.open ? "true" : "false",
        "aria-haspopup": "dialog",
        title: "Run an on-demand app health check",
        onclick: () => openHealthDrawer(h),
      },
      el("span", { class: "pg-health-dot", "aria-hidden": "true" }),
      el("span", { text: "App health" })
    );
    return el(
      "div",
      { class: "wrap pg-bar-in" },
      el("div", { class: "pg-brand" }, el("img", { class: "mark", src: "/mark.svg", alt: "", width: 22, height: 22 }), el("span", { class: "wordmark", "aria-label": "No1d Swap" }, "No1d", el("i", { class: "dia", "aria-hidden": "true" }), "Swap")),
      el("button", { type: "button", class: "pg-swaps-btn", "aria-current": ui && ui.screen === "list" && !limitsOpen && !chainFilter ? "page" : null, onclick: () => goTo("list") }, el("span", { class: "lbl", text: "Your swaps" }), el("span", { class: "pg-count", text: n === 1 ? "1 active" : `${n} active` })),
      el("button", { id: "pg-ob-toggle", type: "button", class: "btn ghost sm pg-offers-btn", "aria-expanded": obOpen ? "true" : "false", onclick: () => { closePanels("ob"); const t = window.document && window.document.getElementById("orderbook-toggle"); if (t) t.click(); }, text: "Offers" }),
      // v0.8.0 P1: the program's own liquidity engine (the operator strip, and its #lp-toggle, is hidden in program mode)
      (() => {
        if (!(typeof window !== "undefined" && window.NoidLiquidityPanel)) return null;
        const lpBtn = el("button", {
          id: "pg-lp-toggle",
          type: "button",
          class: "btn ghost sm pg-lp-btn",
          "aria-expanded": window.NoidLiquidityPanel.getState().open ? "true" : "false",
          onclick: () => {
            closePanels("lp");
            window.NoidLiquidityPanel.toggle();
          },
        });
        syncLpButton(lpBtn, prog);
        return lpBtn;
      })(),
      el(
        "div",
        { class: "pg-status", "aria-label": "Network and nodes" },
        net,
        solMainnetTag,
        btcMainnetTag,
        barChip(nodes.noid.remote ? "Parano1d (public nodes)" : "Parano1d", nodes.noid, { chain: "noid", onclick: showChain("noid") }, "noid"),
        barChip("Ethereum", ethBarWords, { chain: "eth", onclick: showChain("eth") }, "eth", ethExtraTitle),
        ...degradedExtra.map((d) => barChip(d.label, d.words, hasSwapOnChain(d.chain) ? { chain: d.chain, onclick: showChain(d.chain) } : null, d.chain)),
        chainButton("pg-sol-toggle", "Solana", "sol", solTitle, () => { closePanels("sol"); const sp = solPanelApi(); if (sp && typeof sp.toggle === "function") sp.toggle(); else if (sp && typeof sp.open === "function") sp.open(); }, solPanel, nodes.solana.level),
        btcUiEnabled() ? chainButton("pg-btc-toggle", "Bitcoin", "btc", "Open the Bitcoin swaps", () => { closePanels("btc"); const bp = btcPanelApi(); if (bp && typeof bp.toggle === "function") bp.toggle(); else if (bp && typeof bp.open === "function") bp.open(); }, btcPanelApi()) : null
      ),
      el("div", { class: "pg-tools" }, healthBtn, refreshBtn, chimeBtn, menu)
    );
  }

  // ------------------------------------------------------------------ the list of swaps
  function phaseWord(role, phase) {
    if (!phase) return "not started";
    return H.phaseLabel ? H.phaseLabel(role, phase) : String(phase);
  }

  const ic = (name, extra) => (H.icon ? H.icon(name, extra) : null);
  const glyph = (coin) => (H.coinGlyph ? H.coinGlyph(coin, "sm") : null);
  const COIN_TIC = Object.freeze({ noid: "NOID", eth: "ETH", pol: "POL", bnb: "BNB", usdt: "USDT", usdc: "USDC", sol: "SOL", btc: "BTC" });
  /** One half of the pair of a row: the coin glyph's partner, the figure in mono and the ticker in the coin's colour. `half` is { text, coin } from the summary; anything else is not drawn. */
  const validHalf = (x) => !!(x && typeof x === "object" && Object.prototype.hasOwnProperty.call(COIN_TIC, x.coin) && typeof x.text === "string" && /^[0-9][0-9.]{0,38}$/.test(x.text));
  const amountOf = (half) => H.el("span", { class: `amt ${half.coin}` }, H.el("span", { class: "num", text: half.text }), H.el("span", { class: "tic", text: COIN_TIC[half.coin] || "ETH" }));
  // a swap that ended but still needs the person (a sweep that stopped) is not under the "Ended" divider: it stays with the swaps that need attention
  const isEnded = (s) => !s.active && !!s.phase && !s.needs_you;
  const CHAIN_OF_COIN = Object.freeze({ noid: "noid", eth: "eth", pol: "eth", bnb: "eth", usdt: "eth", usdc: "eth", sol: "sol", btc: "btc" });
  /** True when the swap has a leg on that chain. A swap whose legs the page cannot read is never hidden by a filter. */
  const onChain = (s, chain) => {
    if (chain === "sol") return isSolSwapItem(s);
    if (isSolSwapItem(s)) return chain === "noid";
    if (chain === "btc") return isBtcSwapItem(s);
    if (isBtcSwapItem(s)) return chain === "noid";
    if (chain === "noid") return !(validHalf(s.give) && validHalf(s.get)) || s.give.coin === "noid" || s.get.coin === "noid";
    const key = swapChainKey(s);
    if (chain === "eth") {
      if (!(validHalf(s.give) && validHalf(s.get))) return key === "eth";
      return key === "eth" && (CHAIN_OF_COIN[s.give.coin] === "eth" || CHAIN_OF_COIN[s.get.coin] === "eth");
    }
    return key === chain;
  };

  function normalizeSolEntry(s) {
    const active = isSolSwapActive(s);
    const needs = solSwapNeedsYou(s);
    const asset = typeof s.asset === "string" && s.asset ? s.asset.toUpperCase() : "SOL";
    const role = s.role === "bob" ? "bob" : "alice";
    const otherCoin = asset === "USDC" ? "usdc" : asset === "USDT" ? "usdt" : "sol";
    const amtNoid = typeof s.amount_noid === "string" && /^[0-9][0-9.]{0,38}$/.test(s.amount_noid) ? s.amount_noid : null;
    const amtOther = typeof s.amount_other === "string" && /^[0-9][0-9.]{0,38}$/.test(s.amount_other) ? s.amount_other : null;
    const give = amtNoid && amtOther ? (role === "alice" ? { text: amtNoid, coin: "noid" } : { text: amtOther, coin: otherCoin }) : null;
    const get = amtNoid && amtOther ? (role === "alice" ? { text: amtOther, coin: otherCoin } : { text: amtNoid, coin: "noid" }) : null;
    const state = typeof s.state === "string" && s.state ? s.state : "unknown";
    return {
      _chain: "sol",
      id: String(s.id || ""),
      swap: `sol:${String(s.id || "")}`,
      chain: "solana",
      asset,
      role,
      label: typeof s.name === "string" && s.name ? s.name : `Solana ${asset} swap`,
      phase: state,
      summary: typeof s.summary === "string" && s.summary ? s.summary : null,
      cluster: typeof s.cluster === "string" && s.cluster ? s.cluster : null,
      network: s.mainnet === true ? "mainnet" : "test",
      active,
      needs_you: needs,
      in_contract: s.at_stake === true,
      created_at: Number(s.updated_at) || 0,
      give,
      get,
    };
  }

  function normalizeBtcEntry(s) {
    const active = isBtcSwapActive(s);
    const needs = btcSwapNeedsYou(s);
    const role = s.role === "bob" ? "bob" : "alice";
    const amtNoidRaw = s.amount_noid !== undefined ? s.amount_noid : s.noidAmount;
    const amtBtcRaw = s.amount_btc !== undefined ? s.amount_btc : s.amount_other !== undefined ? s.amount_other : s.btcAmount;
    const amtNoid = typeof amtNoidRaw === "string" && /^[0-9][0-9.]{0,38}$/.test(amtNoidRaw) ? amtNoidRaw : null;
    const amtBtc = typeof amtBtcRaw === "string" && /^[0-9][0-9.]{0,38}$/.test(amtBtcRaw) ? amtBtcRaw : null;
    const give = amtNoid && amtBtc ? (role === "alice" ? { text: amtNoid, coin: "noid" } : { text: amtBtc, coin: "btc" }) : null;
    const get = amtNoid && amtBtc ? (role === "alice" ? { text: amtBtc, coin: "btc" } : { text: amtNoid, coin: "noid" }) : null;
    const phase = typeof s.phase === "string" && s.phase ? s.phase : typeof s.state === "string" && s.state ? s.state : "unknown";
    const isMainnet = s.mainnet === true || s.network === "mainnet" || s.profile === "btc-mainnet";
    return {
      _chain: "btc",
      id: String(s.id || ""),
      swap: `btc:${String(s.id || "")}`,
      chain: "bitcoin",
      asset: "BTC",
      role,
      label: typeof s.name === "string" && s.name ? s.name : "Bitcoin BTC swap",
      phase,
      summary: typeof s.summary === "string" && s.summary ? s.summary : null,
      profile: typeof s.profile === "string" && s.profile ? s.profile : isMainnet ? "btc-mainnet" : "btc-signet",
      network: isMainnet ? "mainnet" : "test",
      active,
      needs_you: needs,
      in_contract: s.at_stake === true,
      created_at: Number(s.updated_at) || 0,
      give,
      get,
    };
  }

  function unifiedSwaps(prog) {
    const eth = Array.isArray(prog && prog.swaps) ? prog.swaps : [];
    const sol = Array.isArray(prog && prog.sol_swaps) ? prog.sol_swaps.filter((s) => s && typeof s === "object" && typeof s.id === "string" && s.id).map(normalizeSolEntry) : [];
    const btc = Array.isArray(prog && prog.btc_swaps) ? prog.btc_swaps.filter((s) => s && typeof s === "object" && typeof s.id === "string" && s.id).map(normalizeBtcEntry) : [];
    return sortSwaps(eth.concat(sol, btc));
  }

  function openSolSwap(id) {
    const api = solPanelApi();
    if (!api) return;
    if (typeof api.openSwap === "function") return api.openSwap(id);
    if (typeof api.open === "function") return api.open();
  }

  function openBtcSwap(id) {
    const api = btcPanelApi();
    if (!api) return;
    if (typeof api.openSwap === "function") return api.openSwap(id);
    if (typeof api.open === "function") return api.open();
  }

  function swapRow(s, h) {
    const el = H.el;
    const isSol = isSolSwapItem(s);
    const isBtc = isBtcSwapItem(s);
    const chips = [];
    if (s.network === "mainnet") chips.push(el("span", { class: "tag real", text: "Mainnet" }));
    if (!isSol && !isBtc && isErc20Asset(s.asset)) chips.push(el("span", { class: `tag pill-${s.asset.toLowerCase()}`, text: `${s.asset} ERC-20` }));
    if (isSol && s.asset && s.asset !== "SOL") chips.push(el("span", { class: `tag pill-${s.asset.toLowerCase()}`, text: `${s.asset} SPL` }));
    if (s.needs_you) chips.push(H.chip("accent", "Needs you"));
    if (s.in_contract) chips.push(H.chip("warn", "Coins are in the contract"));
    if (s.refused) chips.push(H.chip("warn", "Read only"));
    else if (isEnded(s)) chips.push(H.chip(s.phase === "done" || s.phase === "settled" ? "ok" : "quiet", "Ended"));
    const evmBadgeText = !isSol && !isBtc && typeof s.profile === "string" && Object.prototype.hasOwnProperty.call(EVM_PROFILE_BADGE, s.profile) ? EVM_PROFILE_BADGE[s.profile] : "Ethereum";
    const rowChainKey = swapChainKey(s);
    const chainBadge = el("span", { class: `pg-chain-badge chain-${rowChainKey}` }, chainMark(rowChainKey, "sm"), isSol ? "Solana" : isBtc ? "Bitcoin" : evmBadgeText);
    const roleMeta = el("span", { class: "pg-row-sub" }, el("span", { class: "pg-role", text: roleWords(s.role, s.asset, s.profile) }), chainBadge);
    // the label is also the swap's name for a screen reader: with the pair drawn (which is hidden from one) it stays as a word that only a screen reader sees
    const main = validHalf(s.give) && validHalf(s.get)
      ? el("span", { class: "pg-row-main" }, el("span", { class: "sr-only", text: s.label || "A swap" }), el("span", { class: "pg-pair", "aria-hidden": "true" }, glyph(s.give.coin), amountOf(s.give), ic("arrowR"), glyph(s.get.coin), amountOf(s.get)), roleMeta)
      : el("span", { class: "pg-row-main" }, el("strong", { class: "pg-label", text: s.label || "A swap" }), roleMeta);
    const stateText = isSol || isBtc ? s.summary || s.phase.replace(/_/g, " ") : s.unstarted === true && !s.active ? "Ended before it started" : phaseWord(s.role, s.phase);
    return el(
      "li",
      {
        class: "pg-swap" + (isSol ? " pg-swap-sol" : isBtc ? " pg-swap-btc" : "") + (s.needs_you ? " needs" : "") + (isEnded(s) ? " ended" : ""),
        dataset: { chain: isSol ? "solana" : isBtc ? "bitcoin" : "ethereum", ...(isSol ? { solSwap: s.id } : isBtc ? { btcSwap: s.id } : {}) },
      },
      el(
        "button",
        { type: "button", class: "pg-row", onclick: () => (isSol ? openSolSwap(s.id) : isBtc ? openBtcSwap(s.id) : h.openSwap(s.swap)) },
        main,
        el("span", { class: "pg-row-state" }, s.refused ? null : el("span", { text: stateText }), s.until_text ? el("span", { class: "pg-until", text: s.until_text }) : null),
        el("span", { class: "pg-row-chips" }, ...chips),
        ic("chevR", "go"),
        s.refused ? el("span", { class: "pg-refused", text: `This folder is read only: ${s.refused}` }) : null
      )
    );
  }

  /**
   * "Get ready": what this computer still lacks before a first swap, one row each with a word (never colour alone) and, where the person can fix it, one button.
   * Only facts the program already read: the Parano1d wallet app, the Ethereum connection, the key store and the recovery code. A row that is not ready never blocks
   * anything by itself: the program's own reasons still decide whether New swap is on.
   */
  function readyChecklist(prog, nodes, guideGo, h) {
    const el = H.el;
    const v = vaultNotes(prog);
    // the page's handlers carry the same opener under two names (operator.js progHandlers): take either, so the fix button never silently goes missing
    const opener = h && typeof h.openProgram === "function" ? h.openProgram : h && typeof h.open === "function" ? h.open : null;
    const rows = [];
    const row = (id, ready, label, why, button) => {
      rows.push(ready);
      return el(
        "li",
        { class: `pg-ck ${ready ? "ready" : "todo"}`, id },
        el("span", { class: "ck-mark", "aria-hidden": "true", text: ready ? "\u2713" : "!" }),
        el("span", { class: "ck-text" }, el("strong", { text: label }), el("span", { class: "ck-state", text: ready ? " Ready" : " Needs you" }), why ? el("span", { class: "ck-why", text: why }) : null),
        button || null
      );
    };
    const items = [
      row("pg-ck-noid", nodes.noid.state === "ok", "Parano1d wallet app", nodes.noid.state === "ok" ? "Open and in sync." : `Open it on this computer and wait until it is in sync. Now: ${nodes.noid.word}.`),
      row(
        "pg-ck-eth",
        nodes.eth.state === "ok",
        "Ethereum / EVM connection",
        nodes.eth.state === "ok" ? "Connected." : `Not connected yet (${nodes.eth.word}). The connection is set in Settings.`,
        nodes.eth.state === "ok" ? null : el("button", { type: "button", class: "btn sm", id: "pg-ck-eth-fix", onclick: () => (guideGo ? guideGo("settings") : null) }, "Open Settings")
      ),
      row(
        "pg-ck-vault",
        !v.not_ready && !v.unconfirmed,
        "Recovery code",
        v.not_ready ? "The key store is not open. Close the program and open it again." : v.unconfirmed ? "Write your recovery code down: without it a swap cannot be restored on another computer." : "Written down and confirmed.",
        v.unconfirmed && opener ? el("button", { type: "button", class: "btn sm", id: "pg-ck-vault-fix", onclick: () => opener("recovery-code") }, "Show my recovery code") : null
      ),
    ];
    const left = rows.filter((r) => !r).length;
    return el(
      "div",
      { class: "pg-checklist", id: "pg-checklist" },
      el("ul", { class: "pg-ck-list", "aria-label": "Get ready" }, ...items),
      el("p", { class: "plain pg-ck-sum", id: "pg-ck-sum", role: "status", text: left ? (left === 1 ? "One thing left before your first swap." : `${left} things left before your first swap.`) : "Everything is ready. Press New swap. Your addresses are asked once, in the form, and remembered." })
    );
  }

  /** The things a swap needs from outside the program, shown while the list is empty. The Parano1d line carries the live node word of the top bar; there is no link on it. */
  function firstStartGuide(prog, guideGo, h) {
    const el = H.el;
    const nodes = nodeWords(prog && prog.node);
    const noid = nodes.noid;
    const li = (...kids) => el("li", {}, ...kids);
    const checklist = readyChecklist(prog, nodes, guideGo, h);
    const hasMultiEvmGuide = evmL2UiEnabled() && Boolean(prog && prog.form && prog.form.profiles && EXTRA_EVM_MAINNET_KEYS.some((k) => Boolean(prog.form.profiles[k])));
    const steps = el(
      "ol",
      { id: "pg-guide-list" },
      li("The Parano1d wallet app is open on this computer and in sync. ", nodeChip(noid.remote ? "Parano1d (public nodes)" : "Parano1d", noid), " No local node? Two public Parano1d nodes work too: set them up in Settings (smaller swap limits)."),
      li(
        hasMultiEvmGuide
          ? "An EVM wallet (Ethereum, Base, Optimism, Arbitrum One, Polygon PoS, or BNB Smart Chain) and its 0x address. The ETH, POL, BNB, USDT, or USDC you get, or what is left, goes there. Use your own wallet, not an exchange."
          : "An Ethereum wallet and its address. The ETH, USDT, or USDC you get, or what is left, goes there. Use your own wallet, not an exchange."
      ),
      li(
        hasMultiEvmGuide
          ? "Real ETH, POL, BNB, USDT, or USDC and real NOID (fixed caps per swap by network). Start small. If you sell NOID, a little native gas coin (ETH, POL, or BNB) in your wallet is enough: it pays one fee."
          : "Real ETH, USDT, or USDC and real NOID, at most 1 ETH, 2,500 USDT/USDC, and 20,000 NOID per swap. Start small. If you sell NOID, a little ETH in your Ethereum wallet is enough: it pays one fee."
      ),
      li(
        hasMultiEvmGuide
          ? "If you sell NOID: the NOID to swap and a little more for the fee, in the Parano1d wallet app. If you sell ETH, POL, BNB, USDT, or USDC: the amount to swap and a little native gas coin for two fees."
          : "If you sell NOID: the NOID to swap and a little more for the fee, in the Parano1d wallet app. If you sell ETH, USDT, or USDC: the amount to swap and a little ETH for two fees."
      ),
      li(
        hasMultiEvmGuide
          ? "The amounts, agreed with the other person. The one who sells ETH, POL, BNB, USDT, or USDC makes the swap first and sends the other an invitation file."
          : "The amounts, agreed with the other person. The one who sells ETH, USDT, or USDC makes the swap first and sends the other an invitation file."
      ),
      li(
        `To find a partner: offers are posted and seen on the offers board, https://no1dswap.github.io/. Only the one who sells ${
          hasMultiEvmGuide ? "ETH, POL, BNB, USDT, or USDC" : "ETH, USDT, or USDC"
        } posts, with Post an offer on this page and then Post to the offers board on the swap card. The one who sells NOID copies a code from the board and pastes it into New swap.`
      ),
      li("About an hour with both computers on and awake.")
    );
    return el(
      "section",
      { class: "pg-guide funding-guide", "aria-labelledby": "pg-h-guide" },
      el("div", { class: "card-head" }, el("h2", { id: "pg-h-guide", text: "Before your first swap" })),
      el("p", { class: "plain", text: "A swap needs a few things outside this program. Each computer needs them for itself." }),
      checklist,
      // the practice needs none of them: no node, no coins, no network (lib/practice.js)
      el("p", { class: "plain pg-try" }, "Want to see how a swap goes first? Try the practice: no coins, no node, about five minutes. ", el("button", { type: "button", class: "btn sm", id: "pg-practice-guide", onclick: () => (guideGo ? guideGo("practice") : null) }, "Practice swap")),
      el("p", { class: "plain pg-try" }, "Moving an active swap from another computer? ", el("button", { type: "button", class: "btn sm", id: "pg-restore-guide", onclick: () => (guideGo ? guideGo("restore") : null) }, "I have a backup from another computer")),
      el("details", { class: "newswap-opt pg-guide-more", id: "pg-guide-more" }, el("summary", { text: "What a swap needs, in detail" }), steps)
    );
  }

  /** A safety box in the page's levels (danger, needs, warn, info): the icon, a short title and the words. `body` are the children of the text span. */
  function safetyBox(level, title, ...body) {
    return H.el("div", { class: `alarm ${level}`, role: level === "danger" ? "alert" : "note" }, ic("alert"), title ? H.el("span", { class: "lv", text: title }) : null, H.el("span", { class: "tx" }, ...body));
  }

  /**
   * R2: the signed "oldest safe version" notice, above the list. `update` is prog.update: { unsafe, note, note_unreadable, url }. Drawn only while `unsafe` is true. The note is signed text and goes in
   * as text only (textContent), never as markup. The release page is a copy button: the program's windows deny every navigation, so a link would do nothing.
   */
  function noticeBox(update) {
    if (!update || update.unsafe !== true) return null;
    const el = H.el;
    const note = typeof update.note === "string" && update.note ? update.note : null;
    const url = typeof update.url === "string" && /^https:\/\/[A-Za-z0-9\-._~:/?#@!$&'()*+,;=%]{1,200}$/.test(update.url) ? update.url : null;
    return safetyBox(
      "warn",
      "A security notice for this version",
      "The signed release notice says this version should not start new swaps: ",
      note ? el("span", { class: "more", dataset: { part: "note" }, text: `“${note}”` }) : el("span", { class: "more", dataset: { part: "note" }, text: "The notice's text cannot be shown." }),
      el("span", { class: "more", text: "Your running swaps go on as usual: every step, refund, recovery and sweep still works. Update the program to start a new swap." }),
      url ? el("span", { class: "more", dataset: { part: "release" } }, "Release page: ", H.copyButton ? H.copyButton(url, "the release page address", "Copy the release page address") : null) : null
    );
  }

  /** R6: the "Limits and risks" screen: the card of lib/limitstext.js on a screen of its own (menu, "Limits and risks"). */
  function limitsFacts(prog, asset, profileName) {
    const profKey = typeof profileName === "string" && prog && prog.form && prog.form.profiles && prog.form.profiles[profileName] ? profileName : "production";
    const p = prog && prog.form && prog.form.profiles && prog.form.profiles[profKey];
    if (!p) return {};
    const extra = profKey !== "production" ? { profile: profKey } : {};
    if (isErc20Asset(asset)) {
      const sp = p.assets && p.assets[asset];
      const maxToken = sp && sp.max_amount !== undefined ? Number(sp.max_amount) : undefined;
      return { max_noid: p.max_noid, max_eth: p.max_eth, ...(Number.isFinite(maxToken) ? { max_token: maxToken } : {}), asset, ...extra };
    }
    return { max_noid: p.max_noid, max_eth: p.max_eth, ...(asset && asset !== "ETH" ? { asset } : {}), ...extra };
  }
  function limitsScreen(prog, h) {
    const el = H.el;
    const back = el("button", { type: "button", class: "btn sm", id: "pg-limits-back", onclick: () => { limitsOpen = false; return h.go("list"); } }, "Back to your swaps");
    const root = el("section", { class: "pg-form pg-limits", "aria-labelledby": "pg-h-limits" }, el("div", { class: "card-head" }, back));
    if (window.NoidLimits) root.appendChild(window.NoidLimits.card(el, limitsFacts(prog), { level: 1, headingId: "pg-h-limits" }));
    else root.appendChild(el("h1", { id: "pg-h-limits", text: "Limits and risks" }));
    // the page sets its own title right after the list is drawn: this runs after it
    Promise.resolve().then(() => {
      if (limitsOpen && typeof document !== "undefined") document.title = "Limits and risks, No1d Swap";
    });
    return root;
  }

  /** `h`: { openSwap(swapId), go(screen), openProgram(what), board(role), openBoard(slotId) }. */
  function swapList(prog, h) {
    const el = H.el;
    if (limitsOpen) return limitsScreen(prog, h);
    const swaps = unifiedSwaps(prog);
    const shown = chainFilter ? swaps.filter((x) => onChain(x, chainFilter)) : swaps;
    const ns = (prog && prog.new_swap_allowed) || { ok: false, why: "The program did not say." };
    const v = vaultNotes(prog);
    const noKey = !(H.state && H.state.token);
    const root = el("section", { class: "pg-list", "aria-labelledby": "pg-h-swaps" });
    const pill = (id, key, label) =>
      el(
        "button",
        {
          id,
          type: "button",
          class: "pg-chain-pill" + (key ? ` chain-${key}` : "") + ((key === null ? chainFilter === null : chainFilter === key) ? " is-active" : ""),
          dataset: { chainFilter: key || "all" },
          "aria-pressed": (key === null ? chainFilter === null : chainFilter === key) ? "true" : "false",
          onclick: () => {
            chainFilter = key;
            return h.go("list");
          },
        },
        key ? chainMark(key, "sm") : null,
        label
      );
    const formProfiles = (prog && prog.form && prog.form.profiles) || null;
    const backedExtraMainnets = evmL2UiEnabled() && formProfiles ? EXTRA_EVM_MAINNET_KEYS.filter((k) => Boolean(formProfiles[k])) : [];
    const hasMultiEvm = backedExtraMainnets.length > 0;
    const extraChainsShown = EXTRA_EVM_MAINNET_KEYS.filter(
      (ck) =>
        backedExtraMainnets.includes(ck) ||
        swaps.some((s) => !isSolSwapItem(s) && swapChainKey(s) === ck) ||
        chainFilter === ck
    );
    const headerPills = el(
      "div",
      { class: "pg-chain-pills", role: "group", "aria-label": "Filter swaps by chain" },
      pill("pg-pill-all", null, "All"),
      pill("pg-pill-eth", "eth", "Ethereum"),
      ...extraChainsShown.map((ck) => pill(`pg-pill-${ck}`, ck, CHAIN_PILL_LABEL[ck] || CHAIN_NAME[ck])),
      pill("pg-pill-sol", "sol", "Solana"),
      btcUiEnabled() ? pill("pg-pill-btc", "btc", "Bitcoin") : null
    );
    root.appendChild(
      el(
        "div",
        { class: "card-head pg-list-head" },
        el("h1", { id: "pg-h-swaps", text: "Your swaps" }),
        el(
          "div",
          { class: "right" },
          el("button", { type: "button", class: "btn", id: "pg-practice", onclick: () => h.go("practice") }, "Practice swap"),
          el("button", { type: "button", class: "btn", id: "pg-post-offer", disabled: ns.ok && !noKey ? null : true, onclick: () => h.go("new", { offer: true }) }, "Post an offer"),
          el("button", { type: "button", class: "btn primary", id: "pg-new", disabled: ns.ok && !noKey ? null : true, onclick: () => h.go("new") }, ic("plus"), "New swap")
        )
      )
    );
    root.appendChild(el("div", { class: "pg-chain-bar" }, headerPills));
    if (noKey) root.appendChild(el("p", { class: "pg-why", id: "pg-new-why", text: KEY_LOST_PROGRAM }));
    else if (!ns.ok) root.appendChild(el("p", { class: "pg-why", id: "pg-new-why", text: ns.why || "A new swap cannot start now." }));
    const notice = noticeBox(prog && prog.update);
    if (notice) root.appendChild(notice);
    if (v.not_ready) root.appendChild(el("div", { class: "alarm danger big", role: "alert" }, ic("alert"), el("span", { class: "lv", text: "Key store" }), el("span", { class: "tx" }, "The program's key store is not open, so no swap can act. Restore from your recovery code, or close the program and open it again. ", el("button", { type: "button", class: "btn sm", onclick: () => h.openProgram("restore") }, "Restore from a recovery code"))));
    if (v.unconfirmed) root.appendChild(el("div", { class: "alarm needs big", role: "note" }, ic("alert"), el("span", { class: "lv", text: "Recovery code" }), el("span", { class: "tx" }, "Your recovery code is not confirmed yet. Without it a swap cannot be restored on another machine, so no new swap starts until you have written it down and typed it back. ", el("button", { type: "button", class: "btn primary due sm", onclick: () => h.openProgram("recovery-code") }, "Show my recovery code"))));
    if (chainFilter && swaps.length) {
      const hiddenNeed = swaps.filter((x) => !onChain(x, chainFilter) && x.needs_you === true).length;
      root.appendChild(
        el("div", { class: "pg-filter", id: "pg-filter", role: "status" }, el("span", { class: "pg-filter-t", text: `Your swaps on ${CHAIN_NAME[chainFilter]}` }), el("span", { class: "pg-filter-n", text: `${shown.length} of ${swaps.length}` }), hiddenNeed ? el("span", { class: "pg-filter-need", text: hiddenNeed === 1 ? "1 swap that needs you is not shown." : `${hiddenNeed} swaps that need you are not shown.` }) : null, el("button", { type: "button", class: "btn sm", id: "pg-filter-clear", onclick: () => { chainFilter = null; return h.go("list"); } }, "Show all swaps"))
      );
    }
    if (!swaps.length) {
      const openOffers = () => {
        const d = typeof document !== "undefined" && document && typeof document.getElementById === "function" ? document : null;
        const btn = d ? d.getElementById("pg-ob-toggle") || d.getElementById("orderbook-toggle") : null;
        if (btn && typeof btn.click === "function") btn.click();
      };
      const openSolFromList = () => {
        if (!ns.ok || noKey) return;
        const sp = solPanelApi();
        if (!sp) return;
        if (typeof sp.openWithAsset === "function") sp.openWithAsset("sol");
        else if (typeof sp.open === "function") sp.open();
      };
      const openBtcFromList = () => {
        if (!ns.ok || noKey || !btcUiEnabled()) return;
        const bp = btcPanelApi();
        if (!bp) return;
        if (typeof bp.open === "function") bp.open({ tab: "new" });
      };
      const emptyCards = hasMultiEvm
        ? MAINNET_CHAIN_CARDS.filter((c) => c.chain === "sol" || (c.chain === "btc" && btcUiEnabled()) || Boolean(formProfiles && formProfiles[c.profile]))
        : [];
      const emptyChains = emptyCards.length
        ? el(
            "div",
            { class: "pg-chain-strip", id: "pg-empty-chains", role: "group", "aria-label": "Start a swap by network" },
            ...emptyCards.map((c) => {
              const isSol = c.chain === "sol";
              const isBtc = c.chain === "btc";
              const disabled = isSol
                ? (ns.ok && !noKey && solPanelApi() ? null : true)
                : isBtc
                  ? (ns.ok && !noKey && btcUiEnabled() && btcPanelApi() ? null : true)
                  : ns.ok && !noKey
                    ? null
                    : true;
              return el(
                "button",
                {
                  id: `pg-empty-chain-${c.chain}`,
                  type: "button",
                  class: `pg-empty-chain-btn chain-${c.chain}`,
                  disabled,
                  onclick: () => {
                    if (isSol) openSolFromList();
                    else if (isBtc) openBtcFromList();
                    else h.go("new", { profile: c.profile });
                  },
                },
                chainMark(c.chain, "md"),
                el("span", { class: "pg-empty-chain-meta" }, el("span", { class: "pg-empty-chain-name", text: c.name }), el("span", { class: "pg-empty-chain-assets", text: c.assets }))
              );
            })
          )
        : null;
      const lpApi = typeof window !== "undefined" ? window.NoidLiquidityPanel : null;
      const lpAvailable = !!(lpApi && (typeof lpApi.open === "function" || typeof lpApi.toggle === "function"));
      const openLiquidityFromHome = () => {
        if (!lpAvailable) return;
        closePanels("lp");
        if (typeof lpApi.open === "function") lpApi.open();
        else if (typeof lpApi.toggle === "function") lpApi.toggle();
      };
      const pr = prog && prog.payout_ready && typeof prog.payout_ready === "object" ? prog.payout_ready : null;
      const readinessRows = pr
        ? [
            {
              chain: "Parano1d (NOID)",
              level: pr.noid ? "ok" : "attn",
              label: pr.noid ? "Ready" : "Not set",
            },
            {
              chain: "Ethereum & L2s",
              level: pr.eth && pr.eth_mainnet_usable ? "ok" : "attn",
              label: pr.eth && pr.eth_mainnet_usable ? "Ready" : pr.eth ? "Needs mainnet address" : "Not set",
            },
            {
              chain: "Solana",
              level: pr.sol ? "ok" : "quiet",
              label: pr.sol ? "Ready" : "Optional · not set",
            },
          ]
        : [
            { chain: "Parano1d (NOID)", level: "quiet", label: "Check in Settings" },
            { chain: "Ethereum & L2s", level: "quiet", label: "Check in Settings" },
            { chain: "Solana", level: "quiet", label: "Check in Settings" },
          ];
      const readinessCard = el(
        "section",
        { id: "pg-readiness", class: "pg-readiness-card", "aria-labelledby": "pg-readiness-title" },
        el(
          "div",
          { class: "pg-readiness-head" },
          el(
            "div",
            { class: "pg-readiness-heading" },
            el("h3", { id: "pg-readiness-title", text: "Payout-Address Readiness" }),
            el("p", { class: "pg-readiness-sub", text: "Save your receiving addresses before your first swap so payouts work automatically." })
          ),
          el("button", { id: "pg-readiness-settings", type: "button", class: "btn sm ghost pg-readiness-btn", onclick: () => h.go("settings") }, "Set up payout addresses")
        ),
        el(
          "ul",
          { class: "pg-readiness-list" },
          ...readinessRows.map((row) =>
            el(
              "li",
              { class: "pg-readiness-item" },
              el("span", { class: "pg-readiness-chain", text: row.chain }),
              el("span", { class: `pg-readiness-pill is-${row.level}`, text: row.label })
            )
          )
        ),
        pr && pr.eth && !pr.eth_mainnet_usable
          ? el("p", {
              class: "pg-readiness-note",
              text: "Your saved Ethereum & L2 payout address came from a test network or needs mainnet confirmation before starting a mainnet swap.",
            })
          : null
      );
      root.appendChild(
        el(
          "div",
          { class: "pg-empty" },
          el("img", { class: "mark", src: "/mark.svg", alt: "", width: 44, height: 44 }),
          el("h2", { text: "No swaps yet" }),
          el("p", {
            class: "pg-empty-sub",
            text: emptyCards.length
              ? `Bridge-free atomic swaps between NOID and ${emptyCards.length} live mainnets — zero bridges, zero custody, 0% fees.`
              : "Make one with New swap, or take an offer from the Offers screen.",
          }),
          el(
            "div",
            { class: "pg-home-cards" },
            el(
              "article",
              { class: "pg-home-card pg-home-swap" },
              el("h3", { text: "Swap NOID" }),
              el("p", { class: "pg-home-card-desc", text: "Start an atomic swap yourself on Parano1d against ETH, L2s, Solana, or Bitcoin, or take a live offer." }),
              emptyChains,
              el(
                "div",
                { class: "pg-empty-actions" },
                el("button", { type: "button", class: "btn primary", id: "pg-empty-new", disabled: ns.ok && !noKey ? null : true, onclick: () => h.go("new") }, ic("plus"), "New swap"),
                el("button", { type: "button", class: "btn pg-empty-offers", id: "pg-empty-offers", onclick: openOffers }, "Browse live offers")
              )
            ),
            el(
              "article",
              { class: "pg-home-card pg-home-lp" },
              el("h3", { text: "Provide Liquidity" }),
              el("p", { class: "pg-home-card-desc", text: "Earn spreads automatically on NOID against ETH, USDC, or USDT while your desktop app stays open." }),
              el(
                "div",
                { class: "pg-home-card-actions" },
                el("button", { id: "pg-empty-lp", type: "button", class: "btn pg-empty-lp", disabled: lpAvailable ? null : true, onclick: openLiquidityFromHome }, "Open Provide Liquidity")
              )
            )
          ),
          readinessCard
        )
      );
      root.appendChild(firstStartGuide(prog, h.go, h));
    } else {
      // the swaps that are over follow a one-line "Ended"; a swap the program cannot read (no phase) stays above it
      const ul = el("ul", { class: "pg-swaps", "aria-label": "Your swaps" });
      for (const s of shown.filter((x) => !isEnded(x))) ul.appendChild(swapRow(s, h));
      const over = shown.filter(isEnded);
      // a few ended swaps follow a one-line "Ended"; from three on they wait in a closed fold, so a long history does not push the live swaps away
      if (over.length >= 3) ul.appendChild(el("li", { class: "pg-ended" }, el("details", { class: "fold pg-ended-fold" }, el("summary", { text: `Ended swaps (${over.length})` }), el("ul", { class: "pg-swaps", "aria-label": "Ended swaps" }, over.map((s) => swapRow(s, h))))));
      else {
        if (over.length) ul.appendChild(el("li", { class: "pg-group", text: "Ended" }));
        for (const s of over) ul.appendChild(swapRow(s, h));
      }
      root.appendChild(ul);
      if (!shown.length) {
        const isExtraL2 = EXTRA_EVM_MAINNET_KEYS.includes(chainFilter);
        const isEightChain = chainFilter === "eth" || chainFilter === "sol" || (chainFilter === "btc" && btcUiEnabled()) || isExtraL2;
        const canStartFiltered =
          chainFilter === "sol"
            ? Boolean(ns.ok && !noKey && solPanelApi())
            : chainFilter === "btc"
              ? Boolean(ns.ok && !noKey && btcUiEnabled() && btcPanelApi())
              : isExtraL2
                ? Boolean(ns.ok && !noKey && evmL2UiEnabled() && formProfiles && formProfiles[chainFilter])
                : chainFilter === "eth"
                  ? Boolean(ns.ok && !noKey)
                  : false;
        if (isEightChain && canStartFiltered) {
          const ctaName = CHAIN_PILL_LABEL[chainFilter] || CHAIN_NAME[chainFilter];
          root.appendChild(
            el(
              "div",
              { class: `pg-filter-empty-card chain-${chainFilter}`, id: "pg-filter-empty-card" },
              el(
                "div",
                { class: "pg-filter-empty-head" },
                chainMark(chainFilter, "md"),
                el("p", { class: "plain", id: "pg-filter-none", text: `No swaps with a leg on ${CHAIN_NAME[chainFilter]}.` })
              ),
              el(
                "div",
                { class: "pg-filter-empty-actions" },
                el(
                  "button",
                  {
                    type: "button",
                    class: "btn primary sm",
                    id: "pg-filter-start",
                    onclick: () => {
                      if (chainFilter === "sol") {
                        const sp = solPanelApi();
                        if (!sp) return;
                        if (typeof sp.openWithAsset === "function") sp.openWithAsset("sol");
                        else if (typeof sp.open === "function") sp.open();
                      } else if (chainFilter === "btc") {
                        const bp = btcPanelApi();
                        if (!bp) return;
                        if (typeof bp.open === "function") bp.open({ tab: "new" });
                      } else {
                        h.go("new", { profile: chainFilter === "eth" ? "production" : chainFilter });
                      }
                    },
                  },
                  `New ${ctaName} swap`
                )
              )
            )
          );
        } else {
          root.appendChild(el("p", { class: "plain", id: "pg-filter-none", text: `No swaps with a leg on ${CHAIN_NAME[chainFilter]}.` }));
        }
      }
    }
    const b = prog && prog.board;
    if (b && b.enabled === true) {
      const sec = el("section", { class: "pg-board", "aria-labelledby": "pg-h-board" }, el("div", { class: "card-head" }, el("h2", { id: "pg-h-board", text: "Offer board" })));
      sec.appendChild(el("p", { class: "plain", text: "Test offers only. The program holds one board swap at a time; other swaps are made with New swap and a file." }));
      if (typeof b.slot === "string" && b.slot) sec.appendChild(el("div", { class: "row" }, el("button", { type: "button", class: "btn", onclick: () => h.openBoard(b.slot) }, "Open the offer board")));
      else {
        const why = ns.ok ? null : ns.why;
        sec.appendChild(el("div", { class: "row" }, el("button", { type: "button", class: "btn", disabled: why ? true : null, onclick: () => h.board("alice") }, "Use the board: I sell NOID"), el("button", { type: "button", class: "btn", disabled: why ? true : null, onclick: () => h.board("bob") }, "Use the board: I sell ETH")));
        if (why) sec.appendChild(el("p", { class: "pg-why", text: why }));
      }
      root.appendChild(sec);
    }
    return root;
  }

  /** The list while the program has not answered yet: the heading, a New swap that cannot be pressed, and three rows in the shape of the real ones. */
  function loadingList() {
    const el = H.el;
    const root = el("section", { class: "pg-list", "aria-labelledby": "pg-h-swaps" });
    root.appendChild(el("div", { class: "card-head" }, el("h1", { id: "pg-h-swaps", text: "Your swaps" }), el("div", { class: "right" }, el("button", { type: "button", class: "btn primary", id: "pg-new", disabled: true }, ic("plus"), "New swap"))));
    const ul = el("ul", { class: "pg-swaps", "aria-busy": "true", "aria-label": "Your swaps, loading" });
    for (const w of ["w60", "w45", "w60"]) ul.appendChild(el("li", { class: "pg-swap" }, el("div", { class: "pg-row" }, el("span", { class: "pg-row-main" }, el("span", { class: `sk h16 ${w}` }), el("span", { class: "sk h12 w30" })), el("span", { class: "pg-row-state" }, el("span", { class: "sk h12 w80" })), el("span", {}), el("span", {}))));
    root.appendChild(ul);
    return root;
  }

  // ------------------------------------------------------------------ forms (shared pieces)
  /** One labelled control: `{ box, control, err }`; the label is tied to the control by id. */
  function field(form, key, label, control, hint, cls) {
    const el = H.el;
    const err = el("span", { class: "ferr", id: `${form}-err-${key}`, role: "alert" });
    const lab = el("label", { for: `${form}-${key}` }, label);
    const hintEl = hint ? el("span", { class: "dim hint", id: `${form}-hint-${key}`, text: hint }) : null;
    // the hint and the error are read with the field by a screen reader
    if (control && control.setAttribute) control.setAttribute("aria-describedby", (hintEl ? `${form}-hint-${key} ` : "") + `${form}-err-${key}`);
    const box = el("div", { class: "field" + (cls ? " " + cls : "") }, lab, control, hintEl, err);
    return { box, control, err, label: lab, hint: hintEl };
  }
  const textInput = (form, key, value, ph) => H.el("input", { type: "text", id: `${form}-${key}`, name: key, autocomplete: "off", spellcheck: "false", placeholder: ph || "", value: value === null || value === undefined ? "" : String(value) });
  const selectInput = (form, key, options, value) => {
    const s = H.el("select", { id: `${form}-${key}`, name: key });
    for (const [v, t] of options) s.appendChild(H.el("option", { value: v, selected: v === value ? true : null }, t));
    return s;
  };
  const checkInput = (form, key, on) => H.el("input", { type: "checkbox", id: `${form}-${key}`, name: key, checked: on ? true : null });
  const val = (c) => (c && typeof c.value === "string" ? c.value.trim() : "");

  /** Shows server errors under their fields; anything it cannot place goes into `general` as words. Returns the lines that were not placed. */
  function placeErrors(errors, byKey, general) {
    const left = [];
    for (const k of Object.keys(byKey)) {
      byKey[k].err.textContent = "";
      if (byKey[k].control && byKey[k].control.removeAttribute) byKey[k].control.removeAttribute("aria-invalid");
    }
    if (general) general.textContent = "";
    if (Array.isArray(errors)) for (const e of errors) left.push(String(e));
    else if (errors && typeof errors === "object") {
      for (const [k, m] of Object.entries(errors)) {
        const f = byKey[k] || null;
        if (f) {
          f.err.textContent = String(m);
          if (f.control && f.control.setAttribute) f.control.setAttribute("aria-invalid", "true");
        }
        else left.push(`${k}: ${m}`);
      }
    }
    if (general && left.length) general.textContent = left.join(" ");
    return left;
  }

  // ------------------------------------------------------------------ the numbers of the form (R3, R4: display only)
  const NL = () => (typeof window !== "undefined" && window.NoidLaunch) || null;
  const NOID_DEC = /^(0|[1-9][0-9]{0,4})(\.[0-9]{1,6})?$/;
  const ETH_DEC = /^(0|[1-9][0-9]{0,5})(\.[0-9]{1,18})?$/;
  const TOKEN_DEC = /^(0|[1-9][0-9]{0,5})(\.[0-9]{1,6})?$/;
  /** A decimal text (digits, one dot) in the smallest unit, as a BigInt; null when it is not of the form. */
  function decUnits(text, decimals, re) {
    if (typeof text !== "string" || !re.test(text)) return null;
    const [w, f = ""] = text.split(".");
    return BigInt(w) * 10n ** BigInt(decimals) + BigInt(f.padEnd(decimals, "0") || "0");
  }
  const STEP_WORDS = { approve: "the token approval", lock: "the lock", reveal: "the reveal", refund: "the refund", sweep: "the sweep", erc20Sweep: "the token sweep", ethSweep: "the gas-coin sweep" };
  const PROFILE_NETWORK_NAME = Object.freeze({
    production: "Ethereum",
    sepolia: "Ethereum",
    rehearsal: "Ethereum",
    base: "Base",
    "base-sepolia": "Base",
    optimism: "Optimism",
    "optimism-sepolia": "Optimism",
    arbitrum: "Arbitrum One",
    "arbitrum-sepolia": "Arbitrum One",
    polygon: "Polygon PoS",
    "polygon-amoy": "Polygon PoS",
    bsc: "BNB Smart Chain",
    "bsc-testnet": "BNB Smart Chain",
  });
  const gasText = (g) => NL().groupInt(String(g));

  /**
   * Every figure and sentence of the form's launch lines, from what is typed and what the program read. Pure: the form calls it at every change and draws the result; the same functions of
   * lib/launchfacts.js give the server's `launch` object, so the two cannot differ. Nothing here is sent to the program or read by a step.
   * i: { role, profile, asset, noid, eth, gas, tip, hcLead, formProfile (prog.form.profiles[profile]), node (prog.node), nowMs }
   * Returns null when the launch facts are not loaded. Every line is a string, or null when its figures are missing (a figure that is not known is never guessed).
   */
  function launchLines(i) {
    const lf = NL();
    if (!lf || !i || !lf.PROFILES[i.profile]) return null;
    const role = i.role === "bob" ? "bob" : "alice";
    const prof = lf.PROFILES[i.profile];
    const nativeAsset = prof.native_asset || "ETH";
    const netName = PROFILE_NETWORK_NAME[i.profile] || "Ethereum";
    const asset = isErc20Asset(i.asset) ? i.asset : nativeAsset;
    const isErc20 = isErc20Asset(asset);
    const tokenDec = Number.isInteger(prof.erc20_decimals) ? prof.erc20_decimals : 6;
    const fp = i.formProfile || {};
    const mainnet = prof.mainnet === true || i.profile === "production";
    const isLegacyGas = prof.fee_model === "legacy_gas_price" || fp.fee_model === "legacy_gas_price" || i.profile === "bsc" || i.profile === "bsc-testnet";
    // an empty gas field: mainnet starts with its own cap; a test network's estimate uses the program's default cap and says so (the real send takes the node's own suggestion, which is far below it)
    const typedGas = typeof i.gas === "string" && i.gas ? i.gas : "";
    const defaultGas = !typedGas && !mainnet && typeof fp.estimate_cap_gwei === "string" ? fp.estimate_cap_gwei : "";
    const gasTxt = typedGas || (mainnet && typeof fp.fee_cap_gwei === "string" ? fp.fee_cap_gwei : "") || defaultGas;
    const capIsDefault = defaultGas !== "" && gasTxt === defaultGas;
    let tipTxt = isLegacyGas ? "" : typeof i.tip === "string" ? i.tip : "";
    if (!isLegacyGas && !tipTxt && mainnet && typeof fp.tip_gwei === "string") {
      const g = lf.gweiToWei(gasTxt);
      const t = lf.gweiToWei(fp.tip_gwei);
      if (g !== null && t !== null && g >= t) tipTxt = fp.tip_gwei;
    }
    const capWei = lf.gweiToWei(gasTxt);
    const tipWei = lf.gweiToWei(tipTxt);
    const fee = lf.baseFeeFor(i.node && i.node.eth, i.profile);
    const nowMs = typeof i.nowMs === "number" ? i.nowMs : Date.now();
    const ageS = fee && Number.isFinite(fee.at) ? Math.max(0, Math.floor((nowMs - fee.at) / 1000)) : null;
    const fresh = fee !== null && ageS !== null && ageS <= lf.BASE_FEE_STALE_S;
    const baseWei = fresh ? BigInt(fee.base_fee_wei) : null;
    const micro = decUnits(i.noid, 6, NOID_DEC);
    const quoteUnits = isErc20 ? decUnits(i.eth, tokenDec, tokenDec === 18 ? ETH_DEC : TOKEN_DEC) : decUnits(i.eth, 18, ETH_DEC);
    const both = micro !== null && quoteUnits !== null && micro > 0n && quoteUnits > 0n;
    const hc = typeof i.hcLead === "string" && /^[1-9][0-9]{0,3}$/.test(i.hcLead) && Number(i.hcLead) <= 1000 ? Number(i.hcLead) : undefined;
    const L = both
      ? lf.launch({
          profile: i.profile,
          role,
          asset,
          tokenAmount: isErc20 ? quoteUnits.toString() : null,
          ...(isErc20 ? { tokenDecimals: tokenDec } : {}),
          amountMicro: micro.toString(),
          amountWei: isErc20 ? "0" : quoteUnits.toString(),
          capGwei: gasTxt || null,
          tipGwei: tipTxt || null,
          baseFee: fee,
          nowMs,
          fundingFeeMicro: null,
          maxFeeMicro: null,
          hcLead: hc === undefined ? null : hc,
        })
      : null;
    const eth = (w) => (w === null || w === undefined ? null : lf.fmtEth(w).text);
    const noid = (m) => lf.fmtNoid(m, { exact: true }).text;
    const capText = capWei === null ? null : lf.weiToGwei(capWei);
    const out = { cap_default: capIsDefault, rate: null, get: null, fee: null, loud: null, cap_below: null, usual: null, back: null, fees_fold: [], times_fold: [], share_bp: null };

    // the times and the worst case do not need the amounts
    out.usual = `Usually about ${prof.usual_min} minutes once both deposits are in.`;
    const rel = lf.fmtBack(lf.backAfter(i.profile, role, hc));
    const stopEth = lf.ethFees({ role, baseFeeWei: baseWei, capWei, tipWei, path: "stopped", asset });
    const stopNoid = lf.noidFees({ role, path: "stopped", fundingFeeMicro: null, maxFeeMicro: null });
    const relText = rel ? rel.replace(/^about /, "") : null;
    if (role === "alice") {
      if (relText) out.back = `If the other person never locks: your NOID is back in your own address about ${relText} after you press Prepare, less about ${noid(stopNoid.micro)} NOID in fees.`;
    } else if (relText) {
      const tail = stopEth.now_wei !== null ? `less about ${eth(stopEth.now_wei)} ${nativeAsset} in fees.` : stopEth.max_wei !== null ? `less ${netName} fees of at most ${eth(stopEth.max_wei)} ${nativeAsset} at your fee cap.` : `less the ${netName} fees.`;
      out.back = `If the other person never takes the ${asset}: your ${asset} is back in your own address about ${relText} after your lock, ${tail}`;
    }

    // the fee cap against the base fee now (the program refuses the step while it holds)
    const refused = capIsDefault ? false : lf.refusedNow({ role, baseFeeWei: baseWei, capWei });
    if (refused && baseWei !== null && capText !== null) {
      const base = lf.weiToGwei(baseWei);
      out.cap_below = role === "alice"
        ? `Your fee cap (${capText} gwei) is below twice ${netName}'s base fee now (${base} gwei). While fees stay this high, the program will not send the reveal, and the swap would end with both sides refunded. Raise the cap under Optional settings, or wait for lower fees.`
        : `Your fee cap (${capText} gwei) is below ${netName}'s base fee now (${base} gwei). While fees stay this high, the program will not send your lock. Raise the cap under Optional settings, or wait.`;
    }

    // the fold on the times
    out.times_fold.push("Parano1d blocks come about every 30 seconds; faster blocks bring it sooner.");
    if (role === "alice") {
      const lead = hc === undefined ? prof.hc_lead : hc;
      out.times_fold.push(`Your NOID is back ${lead + prof.d_offset + 20} blocks after you press Prepare: ${lead} blocks of lead, ${prof.d_offset} blocks to the deadline, and 20 for the finality of the funding and the sweep, at 30 seconds a block.`);
    } else out.times_fold.push(`Your ${asset} is back after the other person's window to take it (${Math.round(prof.w_a_s / 60)} minutes), ${netName}'s finality (${Math.round(prof.eth_finality_s / 60)} minutes) and a minute for the refund, counted from your lock.`);
    out.times_fold.push(`The usual time (${prof.usual_min} minutes) is what real swaps on this network took from the funding to the end.`);

    if (!L) return out;
    out.rate = lf.rateParts(L.rate, i.profile);
    out.share_bp = L.fees.share_bp;
    const f = L.fees;
    if (role === "alice") {
      if (isErc20 && L.get_after_fees) out.get = `You get ${L.get_after_fees} ${asset} (${netName} gas is paid separately from your ${nativeAsset} fee deposit).`;
      else if (L.get_after_fees) out.get = `You get about ${L.get_after_fees} ${nativeAsset} after network fees.`;
      else if (capWei !== null) out.get = `You get ${lf.fmtEth(quoteUnits).text} ${nativeAsset}, less the ${netName} fees below.`;
    } else if (L.get_after_fees) out.get = `You get ${L.get_after_fees} NOID after the Parano1d fee.`;

    if (f.happy.eth_max_wei !== null && capText !== null) {
      const happy = f.happy;
      const capWords = capIsDefault ? `the default cap of ${capText} gwei (you set no gas price)` : `your fee cap of ${capText} gwei`;
      if (happy.eth_now_wei === null) out.fee = `${netName}'s fee level is not read yet; at most ${eth(happy.eth_max_wei)} ${nativeAsset} at ${capWords}.`;
      else {
        const share = f.share_bp !== null ? lf.pct(f.share_bp) : null;
        const sharePart = share ? ` (${share} % of what you swap)` : "";
        const upto = happy.noid_upto_micro !== null ? ` and ${noid(happy.noid_upto_micro)} NOID` : "";
        out.fee = role === "alice"
          ? `Network fees, about: ${eth(happy.eth_now_wei)} ${nativeAsset} on ${netName}, ${noid(happy.noid_micro)} NOID on Parano1d${sharePart}. At most ${eth(happy.eth_max_wei)} ${nativeAsset} at ${capWords}.`
          : `Network fees, about: ${eth(happy.eth_now_wei)} ${nativeAsset} on ${netName}, ${noid(happy.noid_micro)} NOID on Parano1d, taken from the NOID you get${sharePart}. At most ${eth(happy.eth_max_wei)} ${nativeAsset} at ${capWords}${upto}.`;
      }
      if (f.loud && f.share_bp !== null) out.loud = `Network fees are about ${lf.pct(f.share_bp)} % of what you swap. A larger amount, or a time when ${netName} fees are lower, costs a smaller share.`;

      // the arithmetic in words
      const stepLabel = (id) => (id === "ethSweep" ? `the ${nativeAsset} sweep` : STEP_WORDS[id] || id);
      const steps = (list) => list.map((s) => `${stepLabel(s.id)} (about ${gasText(s.gas)} gas)`).join(", ");
      out.fees_fold.push(
        isLegacyGas
          ? `Each step costs the gas it used on real swaps, times ${netName}'s gas price, never more than your fee cap.`
          : `Each step costs the gas it used on real swaps, times the price of a gas: ${netName}'s base fee now plus your tip, never more than your fee cap.`
      );
      out.fees_fold.push(
        fresh
          ? `${isLegacyGas ? "Gas price" : "Base fee"} now: ${lf.weiToGwei(baseWei)} gwei (block ${fee.block === null ? "not known" : gasText(fee.block)}, read ${ageS} s ago).`
          : `${netName}'s ${isLegacyGas ? "gas price" : "base fee"} is not read yet, or the reading is more than two minutes old, so only the most the fees can come to is shown.`
      );
      out.fees_fold.push(
        isLegacyGas
          ? `${netName} uses a legacy gas price (no priority tip). ${capIsDefault ? `No fee cap is set; this estimate uses the default of ${capText} gwei.` : `Your fee cap: ${capText} gwei.`}`
          : `Your tip: ${tipWei === null ? "none" : lf.weiToGwei(tipWei) + " gwei"}. ${capIsDefault ? `No fee cap is set; this estimate uses the default of ${capText} gwei.` : `Your fee cap: ${capText} gwei.`}`
      );
      out.fees_fold.push(`If the swap completes you send: ${steps(happy.eth_steps)}.`);
      out.fees_fold.push(`If it stops you send: ${steps(f.stopped.eth_steps)}.`);
      out.fees_fold.push("The sweep sends what is left of the swap's key to your own address. It is counted at the fee cap, because the part of the cap it does not use stays in the swap's key.");
      out.fees_fold.push(role === "alice" ? `On Parano1d the funding costs about ${noid(happy.noid_micro)} NOID, and closing and sweeping what is left about 0.0058 NOID each, as measured on real swaps.` : "On Parano1d the close costs about 0.0058 NOID, as measured on real swaps. It is taken from the locked NOID, so you get that much less.");
    }
    return out;
  }

  // the texts of the address checks (R3)
  const TICK_TEXT = "I compared every group of this address with my wallet's own screen.";
  const COMPARE_NOTE = "Compare it with your wallet's own screen.";
  const NO_CHECKSUM_NOTE = "This address has no checksum (all one case), so a wrong character would not be caught. Compare it with your wallet's own screen.";
  // the payout history GET /api/settings answered with, kept for the form that is built right after it (operator.js hands the form the settings only)
  let historySnapshot = null;

  // ------------------------------------------------------------------ the new-swap form
  /** The networks the form offers: Ethereum mainnet first (real funds, with caps per swap), then the two test networks. */
  /** The release hides the test networks (release-scope.js TEST_NETWORKS_HIDDEN): a new swap starts on mainnet and the test-network choice is not shown; the practice swap is how people try things. A page without the flag shows it. */
  const NEW_PROFILES = [["production", "Ethereum mainnet (ETH, USDT, USDC)"], ["sepolia", "Sepolia (Ethereum test network)"], ["rehearsal", "Rehearsal (local test chain)"]];
  const MULTI_EVM_MAINNET_PROFILES = [
    ["base", "Base (ETH, USDC)"],
    ["optimism", "Optimism (ETH, USDC, USDT)"],
    ["arbitrum", "Arbitrum One (ETH, USDC, USDT)"],
    ["polygon", "Polygon PoS (POL, USDC, USDT)"],
    ["bsc", "BNB Smart Chain (BNB, USDT, USDC)"],
  ];
  const MULTI_EVM_TEST_PROFILES = [
    ["base-sepolia", "Base Sepolia (test network)"],
    ["optimism-sepolia", "Optimism Sepolia (test network)"],
    ["arbitrum-sepolia", "Arbitrum Sepolia (test network)"],
    ["polygon-amoy", "Polygon Amoy (test network)"],
    ["bsc-testnet", "BSC Testnet (test network)"],
  ];
  const ASSET_LABELS = Object.freeze({ ETH: "ETH (native Ether)", POL: "POL (native Polygon)", BNB: "BNB (native BNB)", USDT: "USDT (Tether ERC-20)", USDC: "USDC (Circle ERC-20)" });
  const ERC20_UNDEPLOYED_MSG = "ERC-20 mainnet HTLC is not yet deployed";
  const PIN_HINT = "The program's own contract on this network. Change it only if you and the other person agreed on another one; the program checks the contract's code before any lock.";
  const NO_PIN_HINT = "This network has no contract of the program's own: type the one you agreed on.";
  const INVITATION_NOTE = "Filled from the other person's invitation. Check every value against what you agreed with them; nothing is made until you press Make the swap.";
  const OWN_INVITE_NOTE = " This invitation pays your own Parano1d address, so it may be an offer you made yourself.";
  const offerLineFor = (asset) => `You give ${asset} and get NOID. Nothing is posted until you confirm.`;
  const OFFER_STEPS = ["Fill in the offer and press Prepare the offer.", "Your swap opens with Post to the offers board at the top. Confirm there to post it."];
  const OFFER_END = "Every value is checked by the program before anything is made. Preparing the offer posts nothing and sends nothing to any chain; coins move only after someone takes your offer, you approve and you deposit.";
  const CONTRACT_NOTE = "This contract is not the program's own for this network. Use it only if you agreed on it with the other person.";
  const ethMainnetHintFor = (profileName) => {
    const tagNet = PROFILE_TAG_NAME[profileName] || "Ethereum mainnet";
    return `Enter your ${tagNet} address. The one saved in Settings was used on a test network, or its network is not known.`;
  };
  const ethPayoutHintFor = (role, asset, nativeAsset = "ETH") => {
    const native = nativeAsset || "ETH";
    if (!isErc20Asset(asset)) {
      const coin = asset || native;
      return role === "bob"
        ? `What is left of this swap's ${coin} is sent here at the end. Use your own wallet, not an exchange deposit address.`
        : `The ${coin} you get is sent here at the end, with anything left over. Use your own wallet, not an exchange deposit address.`;
    }
    return role === "bob"
      ? `Any refunded ${asset} and leftover ${native} gas are sent here at the end. Use your own wallet, not an exchange deposit address.`
      : `The ${asset} you get and any leftover ${native} gas are sent here at the end. Use your own wallet, not an exchange deposit address.`;
  };
  // what the Ethereum block says under its figure, by the network chosen
  const PROFILE_ON = {
    sepolia: "on Ethereum Sepolia, a test network",
    rehearsal: "on a test chain on this machine",
    production: "on Ethereum mainnet",
    base: "on Base mainnet",
    "base-sepolia": "on Base Sepolia, a test network",
    optimism: "on Optimism mainnet",
    "optimism-sepolia": "on Optimism Sepolia, a test network",
    arbitrum: "on Arbitrum One mainnet",
    "arbitrum-sepolia": "on Arbitrum Sepolia, a test network",
    polygon: "on Polygon PoS mainnet",
    "polygon-amoy": "on Polygon Amoy, a test network",
    bsc: "on BNB Smart Chain mainnet",
    "bsc-testnet": "on BSC Testnet, a test network",
  };
  const PROFILE_TAG_NAME = {
    production: "Ethereum mainnet",
    base: "Base mainnet",
    optimism: "Optimism mainnet",
    arbitrum: "Arbitrum One mainnet",
    polygon: "Polygon PoS mainnet",
    bsc: "BNB Smart Chain mainnet",
  };
  const ALL_PROFILE_LABELS = Object.freeze(Object.fromEntries([...NEW_PROFILES, ...MULTI_EVM_MAINNET_PROFILES, ...MULTI_EVM_TEST_PROFILES]));
  const BOB_NOID_LABEL = { alice: "Other person's Parano1d address", bob: "Your Parano1d address (where the NOID you buy goes)" };

  /**
   * The form of a new swap. Returns `{ node, collect(), setErrors(errors), submit() }`; `collect()` is the body of POST /api/newswap (`{ fields, remember }`). `settings` only prefills (the
   * payout addresses and, for Bob, his Parano1d address): the person sees every value and keeps or changes it. Alice's "Other person's Parano1d address" is never filled from the settings: it is
   * Bob's. `prog.form.profiles[p].contract` is the program's own contract for a network. `h`: { created(swapId), message(text), cancel() }.
   */
  function newSwapForm(prog, settings, h) {
    const el = H.el;
    const S = settings || {};
    const F = "ns";
    const by = {};
    const reg = (key, f) => {
      by[key] = f;
      return f;
    };
    const str = (x) => (typeof x === "string" ? x : "");
    const profiles = (prog && prog.form && prog.form.profiles) || {};
    const formAssets = Array.isArray(prog && prog.form && prog.form.assets) ? prog.form.assets.filter((a) => a === "ETH" || a === "USDT" || a === "USDC") : [];
    const hasAssetChoice = formAssets.length > 1;
    const extraMainnets = evmL2UiEnabled() ? MULTI_EVM_MAINNET_PROFILES.filter(([k]) => Boolean(profiles[k])) : [];
    const extraTests = evmL2UiEnabled() && !testNetworksHidden() ? MULTI_EVM_TEST_PROFILES.filter(([k]) => Boolean(profiles[k])) : [];
    const hasExtraMainnets = extraMainnets.length > 0;
    const formProfileOptions = hasExtraMainnets
      ? [NEW_PROFILES[0], ...extraMainnets, ...(testNetworksHidden() ? [] : [NEW_PROFILES[1], NEW_PROFILES[2], ...extraTests])]
      : NEW_PROFILES;
    const allowedProfileKeys = new Set(formProfileOptions.map(([k]) => k));
    const requestedProfile =
      h &&
      typeof h.initialProfile === "string" &&
      allowedProfileKeys.has(h.initialProfile) &&
      (!testNetworksHidden() || isMainnetProf(h.initialProfile))
        ? h.initialProfile
        : null;
    const DEFAULT_PROFILE = requestedProfile || (profiles.production ? "production" : "sepolia");
    const nativeAssetOfProfile = (pName) => (profiles[pName] && typeof profiles[pName].native_asset === "string" && profiles[pName].native_asset) || (pName === "polygon" || pName === "polygon-amoy" ? "POL" : pName === "bsc" || pName === "bsc-testnet" ? "BNB" : "ETH");
    const erc20DecimalsOfProfile = (pName) => (profiles[pName] && Number.isInteger(profiles[pName].erc20_decimals) ? profiles[pName].erc20_decimals : pName === "bsc" || pName === "bsc-testnet" ? 18 : 6);
    const availableAssetsOfProfile = (pName) => {
      const p = profiles[pName];
      if (p && p.assets && typeof p.assets === "object") {
        const keys = Object.keys(p.assets);
        if (keys.length) return keys;
      }
      const native = nativeAssetOfProfile(pName);
      if (pName === "base" || pName === "base-sepolia" || pName === "optimism-sepolia" || pName === "arbitrum-sepolia" || pName === "polygon-amoy") return [native, "USDC"];
      if (pName === "bsc-testnet") return [native];
      return [native, "USDT", "USDC"];
    };
    let curAsset = nativeAssetOfProfile(DEFAULT_PROFILE);
    let invToken = null;
    const assetSpecOf = (pName, asset = curAsset) => (profiles[pName] && profiles[pName].assets && profiles[pName].assets[asset]) || null;
    const pinOf = (pName, asset = curAsset) => {
      const sp = assetSpecOf(pName, asset);
      if (sp) return typeof sp.contract === "string" ? sp.contract : "";
      return !isErc20Asset(asset) && profiles[pName] && typeof profiles[pName].contract === "string" ? profiles[pName].contract : "";
    };
    const deployedOf = (pName, asset = curAsset) => {
      const sp = assetSpecOf(pName, asset);
      if (sp && typeof sp.deployed === "boolean") return sp.deployed;
      return !(pName === "production" && isErc20Asset(asset));
    };
    const sameAddr = (a, b) => a.toLowerCase() === b.toLowerCase();
    const prefillBobNoid = (r) => (r === "alice" ? "" : str(S.bob_noid) || str(S.noid_payout));

    const role = reg("role", field(F, "role", "Your side", selectInput(F, "role", [["alice", `I sell NOID and get ${curAsset}`], ["bob", `I sell ${curAsset} and get NOID`]], "alice"), "Pick the side you are on. It cannot be changed once the swap is made."));
    const initNetName = PROFILE_NETWORK_NAME[DEFAULT_PROFILE] || "Ethereum";
    const ethAsset = hasAssetChoice
      ? reg(
          "eth_asset",
          field(
            F,
            "eth_asset",
            `${initNetName} asset`,
            selectInput(
              F,
              "eth_asset",
              formAssets.map((a) => [a, ASSET_LABELS[a] || a]),
              curAsset
            ),
            `Choose ${formAssets.map((a) => ASSET_LABELS[a] || a).join(", ")} on ${initNetName}.`
          )
        )
      : null;
    // the two amounts are the two blocks of a convert: the label says give or get by the side, the glyph and the ticker are the coin's, the chain is under the figure
    const fmtCap = (n) => {
      const [w, f] = String(n).split(".");
      return w.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (f !== undefined ? `.${f}` : "");
    };
    const amountHint = (pName, coin, asset = curAsset) => {
      const p = profiles[pName] || null;
      const isMain = isMainnetProf(pName);
      if (coin === "noid") {
        const cap = p && p.max_noid;
        if (isMain) return cap !== undefined && cap !== null ? `At least 5 NOID and at most ${fmtCap(cap)} NOID per swap on mainnet.` : "Mainnet swap limit applies (minimum 5 NOID).";
        if (pName === "sepolia") return cap !== undefined && cap !== null ? `Sepolia cap: at most ${fmtCap(cap)} real NOID per swap.` : "Sepolia cap applies; NOID is always real.";
        return cap !== undefined && cap !== null ? `Test limit: at most ${fmtCap(cap)} NOID per swap.` : "The program refuses more than its test limit and says how much that is.";
      }
      if (isErc20Asset(asset)) {
        const sp = assetSpecOf(pName, asset);
        const cap = sp && sp.max_amount !== undefined && sp.max_amount !== null ? sp.max_amount : null;
        const dec = erc20DecimalsOfProfile(pName);
        if (isMain) return cap !== null ? `At most ${fmtCap(cap)} ${asset} per swap on mainnet (up to ${dec} decimals).` : `Mainnet ${asset} swap limit applies (up to ${dec} decimals).`;
        return cap !== null ? `Test limit: at most ${fmtCap(cap)} ${asset} per swap (up to ${dec} decimals).` : `The program refuses more than its test limit (up to ${dec} decimals).`;
      }
      const native = nativeAssetOfProfile(pName);
      const cap = p && p.max_eth;
      if (isMain) return cap !== undefined && cap !== null ? `At most ${fmtCap(cap)} ${native} per swap on mainnet.` : "Mainnet swap limit applies.";
      return cap !== undefined && cap !== null ? `Test limit: at most ${fmtCap(cap)} ${native} per swap.` : "The program refuses more than its test limit and says how much that is.";
    };
    const noid = reg("noid_amount", field(F, "noid_amount", "You give", textInput(F, "noid_amount", "", "0"), amountHint(DEFAULT_PROFILE, "noid"), "amt amt-noid"));
    const eth = reg("eth_amount", field(F, "eth_amount", "You get", textInput(F, "eth_amount", "", "0"), amountHint(DEFAULT_PROFILE, "eth"), `amt amt-${curAsset.toLowerCase()}`));
    eth.control.dataset.decimals = isErc20Asset(curAsset) ? String(erc20DecimalsOfProfile(DEFAULT_PROFILE)) : "18";
    const chainNoid = el("span", { class: "on", text: "on Parano1d" });
    const chainEth = el("span", { class: isMainnetProf(DEFAULT_PROFILE) ? "on real" : "on", text: PROFILE_ON[DEFAULT_PROFILE] });
    const tokenNote = el("p", { class: "ns-token-note", id: "ns-token-note", hidden: true });
    // the coin sits in a sibling span: the field's accessible name is its label and the coin (it starts with the visible label), so a screen reader hears "You give NOID", not "You give" alone
    const coinTicker = (coin) => (coin === "noid" ? "NOID" : coin === "usdt" ? "USDT" : coin === "usdc" ? "USDC" : coin === "pol" ? "POL" : coin === "bnb" ? "BNB" : "ETH");
    const nameAmount = (f, coin) => {
      const tic = coinTicker(coin);
      f.control.setAttribute("aria-label", `${f.label.textContent} ${tic}`);
    };
    const amountBlock = (f, coin, chain, extra) => {
      for (const c of [...f.box.children]) f.box.removeChild(c);
      const glyph = H.coinGlyph ? H.coinGlyph(coin) : null;
      const ticText = coinTicker(coin);
      const tic = el("span", { class: "tic", text: ticText });
      for (const c of [f.label, glyph, f.control, tic, chain, extra, f.hint, f.err]) if (c) f.box.appendChild(c);
      nameAmount(f, coin);
    };
    amountBlock(noid, "noid", chainNoid);
    amountBlock(eth, curAsset.toLowerCase(), chainEth);
    const bobNoid = reg("bob_noid", field(F, "bob_noid", BOB_NOID_LABEL.alice, textInput(F, "bob_noid", "", "o1…"), "Where the NOID goes when the swap completes.", "code"));
    const bobEth = reg("bob_eth", field(F, "bob_eth", `Other person's ${initNetName} address`, textInput(F, "bob_eth", "", "0x…"), "The address the other person's program shows after it makes their key for this swap.", "code"));
    const noidPay = reg("noid_payout", field(F, "noid_payout", "Your Parano1d address for what is left", textInput(F, "noid_payout", S.noid_payout, "o1…"), "If the swap does not go through, your NOID comes back to this address.", "code"));
    // R23-1: on mainnet the saved address fills the field only when it was used on mainnet (a settings file with no network noted means "not known": never filled in)
    const ethSaved = str(S.eth_payout);
    const ethSavedUsable = (p) => ethSaved !== "" && (!isMainnetProf(p) || isMainnetProf(S.eth_payout_profile));
    const initEth = ethSavedUsable(DEFAULT_PROFILE) ? ethSaved : "";
    const ethPay = reg("eth_payout", field(F, "eth_payout", `Your ${initNetName} address`, textInput(F, "eth_payout", initEth, "0x…"), ethPayoutHintFor("alice", curAsset, nativeAssetOfProfile(DEFAULT_PROFILE)), "code"));
    const ethMainnetHint = el("p", { class: "hist new", id: "ns-eth_payout-mainnet-hint", role: "status", hidden: true, text: ethMainnetHintFor(DEFAULT_PROFILE) });
    ethPay.box.appendChild(ethMainnetHint);
    ethPay.control.setAttribute("aria-describedby", `${ethPay.control.getAttribute("aria-describedby") || ""} ns-eth_payout-mainnet-hint`.trim());
    let ethFilled = initEth; // what the program last put in the field: a value that differs from it was typed (or pasted) by the person and stays
    const bobGrid = el("div", { class: "form-grid" }, bobNoid.box, bobEth.box);
    const ownGrid = el("div", { class: "form-grid" }, noidPay.box, ethPay.box);
    const bobSec = el("section", { class: "ns-sec", "aria-labelledby": "ns-h-bob" }, el("h2", { id: "ns-h-bob", text: "The other person's addresses" }), bobGrid);
    const ownSec = el("section", { class: "ns-sec", "aria-labelledby": "ns-h-own" }, el("h2", { id: "ns-h-own", text: "Your own addresses" }), ownGrid);
    let root = null; // the form's section, once it is made (the side's class goes on it)
    const remember = checkInput(F, "remember", true);
    const single = checkInput(F, "single_node_ok", false);
    const profile = reg("profile", field(F, "profile", "Network", selectInput(F, "profile", formProfileOptions, DEFAULT_PROFILE), hasExtraMainnets ? "Choose Ethereum, Base, Optimism, Arbitrum One, Polygon PoS, or BNB Smart Chain mainnet (real funds, fixed caps per swap)." : "Ethereum mainnet: real funds (at most 20,000 NOID, 1 ETH, or 2,500 USDT/USDC per swap). Sepolia and Rehearsal: test Ethereum only; NOID is always real."));
    // the optional settings: the defaults are right for most swaps
    const version = reg("contract_version", field(F, "contract_version", "Parano1d contract version", selectInput(F, "contract_version", [["1", "1"], ["2", "2"]], "1"), "1 unless you and the other person agreed on 2."));
    const contract = reg("contract", field(F, "contract", "Ethereum contract", textInput(F, "contract", pinOf(DEFAULT_PROFILE), "0x…"), pinOf(DEFAULT_PROFILE) ? PIN_HINT : NO_PIN_HINT, "code"));
    const optBlock = reg("deploy_block", field(F, "deploy_block", "Log start block", textInput(F, "deploy_block", "", ""), "Optional. The first Ethereum block the tool scans for this swap's contract events; empty lets the tool pick a recent one. Never a block after the lock."));
    const hcLead = reg("hc_lead", field(F, "hc_lead", "Blocks before the funding block", textInput(F, "hc_lead", "", "50"), "Optional, 1 to 1000. Empty uses 50."));
    const gas = reg("gas_price_gwei", field(F, "gas_price_gwei", "Ethereum gas price, gwei", textInput(F, "gas_price_gwei", "", "20"), "Optional on the test networks. On Ethereum mainnet this is the fee cap, the most you will pay per gas: empty uses 1 gwei."));
    const tip = reg("priority_fee_gwei", field(F, "priority_fee_gwei", "Ethereum tip, gwei", textInput(F, "priority_fee_gwei", "", "0.01"), "Optional, needs the gas price above and not above it. A lock cannot be replaced, so give it a generous tip. On Ethereum mainnet empty uses 0.05 gwei."));
    const optional = el("details", { class: "newswap-opt", id: "ns-optional" }, el("summary", { text: "Optional settings (the defaults are right for most swaps)" }), el("div", { class: "form-grid" }, version.box, contract.box, optBlock.box, hcLead.box, gas.box, tip.box));
    const OPTIONAL_KEYS = ["contract_version", "contract", "deploy_block", "hc_lead", "gas_price_gwei", "priority_fee_gwei"];
    // The network choice sits in a closed "Advanced" fold when only Ethereum L1 + testnets exist; when the 7-chain visual selector bar is active on release mainnets it stays collapsed unless test networks are shown or a testnet/error is active.
    const netAdv = el("details", { class: "newswap-opt ns-net", id: "ns-network-adv" }, el("summary", { text: hasExtraMainnets ? "Network (Ethereum, Base, Optimism, Arbitrum, Polygon, BSC)" : "Advanced: use a test network instead" }), profile.box);
    if (hasExtraMainnets) {
      if (testNetworksHidden() && isMainnetProf(DEFAULT_PROFILE)) {
        netAdv.open = false;
        netAdv.hidden = true;
      } else {
        netAdv.open = true;
        netAdv.hidden = false;
      }
    } else if (DEFAULT_PROFILE !== "production") {
      netAdv.open = true;
    } else if (testNetworksHidden()) {
      netAdv.hidden = true;
    }
    // Almost nobody needs this tick: the program starts with two independent nodes per chain. It stays off, in a closed fold, and opens if the program's answer to a swap needs it.
    const singleFold = el("details", { class: "newswap-opt ns-single", id: "ns-single-fold" }, el("summary", { text: "Advanced: I only have one node per chain" }), el("label", { class: "ack", for: `${F}-single_node_ok` }, single, el("span", {}, " I accept a single node per chain for this swap. ", el("strong", { text: "Never tick this for a swap with someone you do not know:" }), " one node that lies can make the program act on a false chain. Leave it empty unless you control both sides.")));
    const general = el("p", { class: "attn", id: "ns-general", role: "alert" });

    // the invitation: fills the form, never a payout
    const invNote = el("p", { class: "plain", id: "ns-inv-note", role: "status", hidden: true });
    const contractNote = el("p", { class: "attn", id: "ns-inv-contract-note", role: "status", hidden: true });
    contract.box.appendChild(contractNote);
    contract.control.setAttribute("aria-describedby", `${F}-hint-contract ${F}-inv-contract-note ${F}-err-contract`);
    const invHint = el("span", { class: "dim hint", id: "ns-inv-hint", text: "Fills the form from the file the other person's program saved. You still check every value." });
    const invButton = el("button", { type: "button", class: "btn", id: "ns-open-invitation", "aria-describedby": "ns-inv-hint", disabled: !H.state.token ? true : null }, "Open the other person's invitation…");
    const invCodeLabel = el("label", { class: "sr-only", for: "ns-inv-code", text: "The other person's invitation code" });
    const invCodeInput = el("textarea", { id: "ns-inv-code", name: "invitation_code", rows: 1, autocomplete: "off", spellcheck: "false", placeholder: "Paste the other person's invitation code here (Ctrl+V, or Cmd+V on a Mac)", "aria-describedby": "ns-inv-hint" });
    const invCodeBtn = el("button", { type: "button", class: "btn sm", id: "ns-paste-invitation", disabled: !H.state.token ? true : null }, "Use code");
    const invCodeRow = el("div", { class: "invite-code-row" }, invCodeLabel, invCodeInput, invCodeBtn);
    // the message of "Use code" sits right under the box, not in the far general line
    const invCodeMsg = el("p", { class: "attn invite-code-msg", id: "ns-inv-code-msg", role: "alert" });
    const inviteBox = el("div", { class: "invite-open" }, ic("open"), el("div", { class: "invite-text" }, invNote, invHint), invButton, invCodeRow, invCodeMsg);

    let curRole = "alice";
    let bobTyped = false; // the person typed in "Other person's Parano1d address" (a fill by the program does not count)
    let invitation = false; // the form holds values filled from an invitation
    let lastPin = pinOf(DEFAULT_PROFILE, curAsset);
    let refreshAll = () => {}; // set below: redraws the launch lines, the read-backs and the compare ticks
    let syncGo = () => {}; // set below
    let syncLimitsCard = () => {}; // set below
    const offerMode = !!(h && h.offer === true); // "Post an offer": its own screen (title, line, button and coins), the same checked form underneath
    let offerLine = null; // set below
    let offerBox = null; // the line and the two steps, only on the Post an offer screen
    let mainnetTag = null; // set below
    if (!lastPin) optional.open = true; // no contract of our own on this network: the person has to see the field

    const isLegacyGasProfile = (pName) => (profiles[pName] && profiles[pName].fee_model === "legacy_gas_price") || pName === "bsc" || pName === "bsc-testnet";
    const setPlaceholder = (ctl, ph) => {
      ctl.placeholder = ph;
      if (typeof ctl.setAttribute === "function") ctl.setAttribute("placeholder", ph);
    };
    const syncProfileFields = () => {
      const pName = profile.control.value;
      const fp = profiles[pName] || null;
      const netName = PROFILE_NETWORK_NAME[pName] || "Ethereum";
      const nativeAsset = nativeAssetOfProfile(pName);
      const isMain = isMainnetProf(pName);
      const legacy = isLegacyGasProfile(pName);
      const capDefault =
        (fp && typeof fp.fee_cap_gwei === "string" && fp.fee_cap_gwei) ||
        (fp && typeof fp.estimate_cap_gwei === "string" && fp.estimate_cap_gwei) ||
        (pName === "polygon" || pName === "polygon-amoy" ? "100" : legacy ? "5" : isMain ? "1" : "20");
      const tipDefault = legacy
        ? null
        : (fp && typeof fp.tip_gwei === "string" && fp.tip_gwei) ||
          (pName === "polygon" || pName === "polygon-amoy" ? "30" : isMain ? "0.05" : "0.01");

      if (bobEth.label) bobEth.label.textContent = `Other person's ${netName} address`;
      if (ethPay.label) ethPay.label.textContent = `Your ${netName} address`;
      if (ethPay.hint) ethPay.hint.textContent = ethPayoutHintFor(role.control.value, curAsset, nativeAsset);
      ethMainnetHint.textContent = ethMainnetHintFor(pName);
      if (contract.label) contract.label.textContent = `${netName} contract`;
      if (optBlock.hint) optBlock.hint.textContent = `Optional. The first ${netName} block the tool scans for this swap's contract events; empty lets the tool pick a recent one. Never a block after the lock.`;
      if (ethAsset) {
        if (ethAsset.label) ethAsset.label.textContent = `${netName} asset`;
        const avail = pName === "production" || pName === "sepolia" || pName === "rehearsal" ? formAssets : availableAssetsOfProfile(pName);
        if (ethAsset.hint) ethAsset.hint.textContent = `Choose ${avail.map((a) => ASSET_LABELS[a] || a).join(", ")} on ${netName}.`;
        const curOpts = [...(ethAsset.control.children || [])].map((o) => (o.attrs && o.attrs.value) || o.value);
        if (curOpts.join("|") !== avail.join("|")) {
          while (ethAsset.control.firstChild) ethAsset.control.removeChild(ethAsset.control.firstChild);
          for (const a of avail) ethAsset.control.appendChild(el("option", { value: a, selected: a === curAsset ? true : null }, ASSET_LABELS[a] || a));
        }
        if (avail.includes(curAsset)) ethAsset.control.value = curAsset;
      }

      if (gas.label) gas.label.textContent = `${netName} gas price, gwei`;
      setPlaceholder(gas.control, capDefault);
      if (gas.hint) {
        if (legacy) {
          gas.hint.textContent = isMain
            ? `On ${netName} mainnet this is the legacy gas price (paid in ${nativeAsset}, no priority tip): empty uses ${capDefault} gwei.`
            : `Optional on ${netName} test network. Legacy gas price paid in ${nativeAsset} (no priority tip): empty uses ${capDefault} gwei.`;
        } else {
          gas.hint.textContent = isMain
            ? `On ${netName} mainnet this is the fee cap, the most you will pay per gas (in ${nativeAsset}): empty uses ${capDefault} gwei.`
            : `Optional on the test networks. On ${netName} mainnet this is the fee cap, the most you will pay per gas (in ${nativeAsset}): empty uses ${capDefault} gwei.`;
        }
      }

      if (tip.label) tip.label.textContent = `${netName} tip, gwei`;
      if (legacy) {
        tip.control.value = "";
        tip.err.textContent = "";
        if (typeof tip.control.removeAttribute === "function") tip.control.removeAttribute("aria-invalid");
        tip.box.hidden = true;
        if (typeof tip.box.setAttribute === "function") tip.box.setAttribute("hidden", "");
      } else {
        tip.box.hidden = false;
        if (typeof tip.box.removeAttribute === "function") tip.box.removeAttribute("hidden");
        const tipPh = tipDefault || "0.01";
        setPlaceholder(tip.control, tipPh);
        if (tip.hint) {
          tip.hint.textContent = `Optional, needs the gas price above and not above it. A lock cannot be replaced, so give it a generous tip. On ${netName} mainnet empty uses ${tipPh} gwei.`;
        }
      }
      syncChainBar();
    };
    const syncContractNote = () => {
      const pin = pinOf(profile.control.value, curAsset);
      const c = val(contract.control);
      contractNote.hidden = !(invitation && c && !(pin && sameAddr(c, pin)));
      contractNote.textContent = contractNote.hidden ? "" : CONTRACT_NOTE;
    };
    const syncContractHint = () => {
      if (!contract.hint) return;
      if (!deployedOf(profile.control.value, curAsset)) contract.hint.textContent = ERC20_UNDEPLOYED_MSG;
      else contract.hint.textContent = pinOf(profile.control.value, curAsset) ? PIN_HINT : NO_PIN_HINT;
    };
    const place = (grid, ...boxes) => {
      for (const b of boxes) grid.appendChild(b);
    };
    const syncTokenNote = () => {
      if (!isErc20Asset(curAsset)) {
        tokenNote.hidden = true;
        tokenNote.textContent = "";
        return;
      }
      const pName = profile.control.value;
      const sp = assetSpecOf(pName, curAsset);
      const tok = (sp && sp.token) || invToken || "";
      const dec = erc20DecimalsOfProfile(pName);
      const issuer = (sp && sp.issuer) || (pName === "bsc" ? "Binance-Peg" : curAsset === "USDT" ? "Tether" : "Circle");
      const extra = pName === "bsc" ? " · Binance-Peg bridged token custodied by Binance" : "";
      tokenNote.textContent = tok ? `${issuer} ${curAsset} (ERC-20, ${dec} decimals)${extra} · token ${tok}` : `${issuer} ${curAsset} (ERC-20, ${dec} decimals)${extra}`;
      tokenNote.hidden = false;
    };
    const syncChain = () => {
      const pName = profile.control.value;
      chainEth.textContent = PROFILE_ON[pName] || PROFILE_ON.sepolia;
      chainEth.className = "on" + (isMainnetProf(pName) ? " real" : ""); // on mainnet the words are in the ink colour, not the quiet one
      if (noid.hint) noid.hint.textContent = amountHint(pName, "noid", curAsset);
      if (eth.hint) eth.hint.textContent = amountHint(pName, "eth", curAsset);
      syncTokenNote();
    };
    // the saved Ethereum address follows the network until the person types in the field
    const syncEthPayout = (fill = true) => {
      const pName = profile.control.value;
      const usable = ethSavedUsable(pName);
      if (fill && val(ethPay.control) === ethFilled) {
        ethFilled = usable ? ethSaved : "";
        ethPay.control.value = ethFilled;
      }
      const cur = val(ethPay.control);
      ethMainnetHint.textContent = ethMainnetHintFor(pName);
      ethMainnetHint.hidden = !(isMainnetProf(pName) && ethSaved !== "" && !usable && (cur === "" || sameAddr(cur, ethSaved)));
    };
    const syncRoleOptionLabels = () => {
      const opts = role.control.children || [];
      if (opts[0]) opts[0].textContent = `I sell NOID and get ${curAsset}`;
      if (opts[1]) opts[1].textContent = `I sell ${curAsset} and get NOID`;
      if (offerLine) offerLine.textContent = offerLineFor(curAsset);
      const tagNet = PROFILE_TAG_NAME[profile.control.value] || "Ethereum mainnet";
      if (mainnetTag) mainnetTag.textContent = `${tagNet}: real ${curAsset} and real NOID`;
    };
    let onAssetChanged = null;
    let syncEvmTiles = () => {};
    let syncChainBar = () => {};
    const applyAsset = (asset, opts = {}) => {
      const pName = profile.control.value;
      const native = nativeAssetOfProfile(pName);
      curAsset = isErc20Asset(asset) ? asset : asset === "POL" || asset === "BNB" || asset === "ETH" ? asset : native;
      if (onAssetChanged) onAssetChanged();
      if (!opts.keepInvToken) invToken = null;
      if (ethAsset && ethAsset.control.value !== curAsset) ethAsset.control.value = curAsset;
      const coin = curAsset === "ETH" ? "eth" : curAsset.toLowerCase();
      eth.box.className = `field amt amt-${coin}`;
      amountBlock(eth, coin, chainEth, isErc20Asset(curAsset) ? tokenNote : null);
      eth.control.dataset.decimals = isErc20Asset(curAsset) ? String(erc20DecimalsOfProfile(pName)) : "18";
      syncRoleOptionLabels();
      if (ethPay.hint) ethPay.hint.textContent = ethPayoutHintFor(role.control.value, curAsset, native);
      if (!opts.keepContract) {
        const pin = pinOf(pName, curAsset);
        const c = val(contract.control);
        if (c === "" || (lastPin && sameAddr(c, lastPin))) {
          contract.control.value = pin;
          if (!pin && deployedOf(pName, curAsset)) optional.open = true;
        }
        lastPin = pin;
      }
      syncChain();
      syncContractHint();
      syncContractNote();
      syncLimitsCard();
      syncGo();
    };
    const applyRole = (r) => {
      inviteBox.hidden = r !== "alice";
      bobEth.box.hidden = r !== "alice";
      noidPay.box.hidden = r !== "alice";
      bobSec.hidden = r !== "alice";
      // Alice looks at Bob's two addresses and at her own; Bob has only his own, and the Parano1d one (where the NOID he buys goes) is among them
      if (r === "alice") {
        place(bobGrid, bobNoid.box, bobEth.box);
        place(ownGrid, noidPay.box, ethPay.box);
      } else place(ownGrid, noidPay.box, bobNoid.box, ethPay.box);
      // what is given is on the left: the NOID for Alice, the quote asset for Bob
      noid.label.textContent = r === "alice" ? "You give" : "You get";
      eth.label.textContent = r === "alice" ? "You get" : "You give";
      nameAmount(noid, "noid");
      nameAmount(eth, curAsset === "ETH" ? "eth" : curAsset.toLowerCase());
      if (root) root.classList.toggle("is-bob", r === "bob");
      bobNoid.label.textContent = BOB_NOID_LABEL[r] || BOB_NOID_LABEL.alice;
      if (ethPay.hint) ethPay.hint.textContent = ethPayoutHintFor(r, curAsset, nativeAssetOfProfile(profile.control.value));
    };
    let clearingInvitation = false;
    const pruneExtraProfileOptions = () => {
      for (const opt of [...(profile.control.children || [])]) {
        const v = opt && (opt.value || (opt.attrs && opt.attrs.value));
        if (v && !allowedProfileKeys.has(v)) {
          if (typeof opt.remove === "function") opt.remove();
          else if (typeof profile.control.removeChild === "function") profile.control.removeChild(opt);
        }
      }
    };
    const clearInvitation = (nextProfile = DEFAULT_PROFILE) => {
      if (clearingInvitation) return;
      clearingInvitation = true;
      try {
        invitation = false;
        inviteBox.classList.remove("filled");
        noid.control.value = "";
        eth.control.value = "";
        bobEth.control.value = "";
        bobNoid.control.value = "";
        bobTyped = false;
        version.control.value = "1";
        pruneExtraProfileOptions();
        const target =
          typeof nextProfile === "string" &&
          allowedProfileKeys.has(nextProfile) &&
          (!testNetworksHidden() || isMainnetProf(nextProfile))
            ? nextProfile
            : DEFAULT_PROFILE;
        profile.control.value = target;
        const targetNative = nativeAssetOfProfile(target);
        curAsset = targetNative;
        invToken = null;
        if (ethAsset) ethAsset.control.value = targetNative;
        contract.control.value = pinOf(target, targetNative);
        lastPin = pinOf(target, targetNative);
        invNote.hidden = true;
        invNote.textContent = "";
        invCodeInput.value = "";
        if (hasExtraMainnets && testNetworksHidden() && isMainnetProf(target) && !(by.profile && by.profile.err.textContent)) {
          netAdv.open = false;
          netAdv.hidden = true;
        }
        syncProfileFields();
        if (hasExtraMainnets) syncEvmTiles();
        applyAsset(targetNative, { keepContract: true });
        syncEthPayout();
        refreshAll();
      } finally {
        clearingInvitation = false;
      }
    };
    /** A network change replaces an empty or old-pin contract by the new pin (none: empties it and opens the optional settings). */
    const onNetwork = () => {
      if (clearingInvitation) return;
      const pName = profile.control.value;
      if (invitation) {
        clearInvitation(pName);
        return;
      }
      const avail = availableAssetsOfProfile(pName);
      const native = nativeAssetOfProfile(pName);
      syncProfileFields();
      if (hasExtraMainnets) syncEvmTiles();
      if (!avail.includes(curAsset)) {
        applyAsset(native);
        syncProfileFields();
        syncEthPayout();
        return;
      }
      const pin = pinOf(pName, curAsset);
      const c = val(contract.control);
      if (c === "" || (lastPin && sameAddr(c, lastPin))) {
        contract.control.value = pin;
        if (!pin && deployedOf(pName, curAsset)) optional.open = true;
      }
      lastPin = pin;
      eth.control.dataset.decimals = isErc20Asset(curAsset) ? String(erc20DecimalsOfProfile(pName)) : "18";
      syncRoleOptionLabels();
      syncChain();
      syncContractHint();
      syncContractNote();
      syncEthPayout();
      syncLimitsCard();
      syncGo();
    };
    const onRole = () => {
      const r = role.control.value;
      if (r === curRole) return;
      // fields an invitation filled go with the side; then the prefill rules run again
      if (invitation) clearInvitation();
      curRole = r;
      applyRole(r);
      if (!bobTyped) bobNoid.control.value = prefillBobNoid(r);
    };
    role.control.addEventListener("change", onRole);
    profile.control.addEventListener("change", onNetwork);
    if (ethAsset) {
      ethAsset.control.addEventListener("change", () => {
        applyAsset(ethAsset.control.value);
        refreshAll();
      });
    }
    for (const ev of ["input", "change"]) {
      ethPay.control.addEventListener(ev, () => syncEthPayout(false)); // typing only redraws the hint; the program never rewrites what is being typed
      bobNoid.control.addEventListener(ev, () => {
        bobTyped = true;
      });
      contract.control.addEventListener(ev, syncContractNote);
    }
    applyRole("alice");
    bobNoid.control.value = prefillBobNoid("alice");
    syncProfileFields();
    syncEthPayout(false);
    // "Post an offer" is its own screen on the same checked form: the side is fixed to Bob (the side picker is not shown, so it cannot be turned into an ordinary swap by accident)
    if (offerMode) {
      offerLine = el("p", { class: "plain", id: "ns-offer-line", text: offerLineFor(curAsset) });
      offerBox = el("div", { class: "ns-offer", id: "ns-offer", role: "note" }, offerLine, el("ol", { class: "ns-offer-steps", id: "ns-offer-steps" }, ...OFFER_STEPS.map((t) => el("li", { text: t }))));
      role.control.value = "bob";
      curRole = "bob";
      applyRole("bob");
      bobNoid.control.value = prefillBobNoid("bob");
      role.box.hidden = true;
    }

    const setErrors = (errors) => {
      let mapped = errors;
      if (errors && typeof errors === "object" && !Array.isArray(errors)) {
        mapped = { ...errors };
        if (mapped.token_amount && !mapped.eth_amount) {
          mapped.eth_amount = mapped.token_amount;
          delete mapped.token_amount;
        }
        if (mapped.eth_token && ethAsset && !mapped.eth_asset) {
          mapped.eth_asset = mapped.eth_token;
          delete mapped.eth_token;
        }
      }
      const left = placeErrors(mapped, by, general);
      // an error inside the optional settings opens them
      if (OPTIONAL_KEYS.some((k) => by[k].err.textContent)) optional.open = true;
      if (by.profile && by.profile.err.textContent) {
        netAdv.hidden = false;
        netAdv.open = true;
      }
      // the one-node tick is folded away; it opens only when the program's answer is about nodes (never nudged open by an unrelated error)
      if (left.some((m) => /single[_ ]node|second node|two (independent |distinct )?(nodes|rpc)|requires 2/i.test(String(m)))) singleFold.open = true;
      return left;
    };

    /** `fields` is what the program read from the file: every value is shown for the person to check; nothing is posted. */
    const fillInvitation = (f) => {
      setErrors(null);
      general.textContent = "";
      role.control.value = "alice";
      curRole = "alice";
      applyRole("alice");
      const targetProf = Object.prototype.hasOwnProperty.call(PROFILE_ON, f.profile) ? f.profile : "sepolia";
      if (![...(profile.control.children || [])].some((o) => o.value === targetProf || (o.attrs && o.attrs.value === targetProf))) {
        profile.control.appendChild(el("option", { value: targetProf, text: ALL_PROFILE_LABELS[targetProf] || targetProf }));
      }
      profile.control.value = targetProf;
      version.control.value = f.contract_version === "2" ? "2" : "1";
      const invAsset = isErc20Asset(f.eth_asset) ? f.eth_asset : nativeAssetOfProfile(targetProf);
      invToken = isErc20Asset(invAsset) && typeof f.eth_token === "string" && f.eth_token ? f.eth_token : null;
      syncProfileFields();
      if (hasExtraMainnets) syncEvmTiles();
      applyAsset(invAsset, { keepContract: true, keepInvToken: true });
      syncProfileFields();
      noid.control.value = str(f.noid_amount);
      eth.control.value = isErc20Asset(invAsset) ? str(f.token_amount) : str(f.eth_amount);
      contract.control.value = str(f.contract);
      bobNoid.control.value = str(f.bob_noid);
      bobEth.control.value = str(f.bob_eth);
      bobTyped = false;
      invitation = true;
      syncEthPayout();
      lastPin = pinOf(profile.control.value, curAsset);
      invNote.textContent = INVITATION_NOTE + ([str(S.noid_payout), str(S.bob_noid)].some((a) => a !== "" && a === str(f.bob_noid)) ? OWN_INVITE_NOTE : "");
      invNote.hidden = false;
      inviteBox.classList.add("filled");
      syncChain();
      syncContractHint();
      syncContractNote();
      const pin = pinOf(profile.control.value, curAsset);
      if (version.control.value !== "1" || !pin || !sameAddr(val(contract.control), pin)) optional.open = true;
      refreshAll();
    };
    const openInvitation = async () => {
      invButton.disabled = true;
      general.textContent = "";
      try {
        const r = await request("POST", "/api/invitation/open", {}, { timeoutMs: 0 });
        if (r.ok && r.json && r.json.ok === true) {
          if (r.json.chosen === true && r.json.fields && typeof r.json.fields === "object") fillInvitation(r.json.fields);
        } else general.textContent = errorText(r);
      } catch {
        general.textContent = "The invitation could not be opened.";
      } finally {
        invButton.disabled = !H.state.token;
      }
    };
    const pasteInvitation = async () => {
      const code = val(invCodeInput);
      invCodeMsg.textContent = "";
      if (!code) {
        invCodeMsg.textContent = "Paste the other person's invitation code into this box first (Ctrl+V, or Cmd+V on a Mac), then press Use code.";
        focusNoScroll(invCodeInput);
        return "error";
      }
      invCodeBtn.disabled = true;
      general.textContent = "";
      try {
        const r = await request("POST", "/api/invitation/parse", { code });
        if (r.ok && r.json && r.json.ok === true && r.json.chain === "solana") {
          invCodeInput.value = "";
          if (window.NoidSolPanel && typeof window.NoidSolPanel.openWithInvite === "function") {
            await window.NoidSolPanel.openWithInvite(r.json);
            return "solana";
          }
          invCodeMsg.textContent = "This is a Solana v3 code. Open the Solana panel to create or join a Solana swap.";
          return "error";
        }
        if (r.ok && r.json && r.json.ok === true && r.json.chain === "bitcoin") {
          invCodeInput.value = "";
          if (!(window.NoidRelease && window.NoidRelease.BTC_UI_ENABLED === true)) {
            invCodeMsg.textContent = "Bitcoin swaps are not available in this version.";
            return "error";
          }
          if (window.NoidBtcPanel && typeof window.NoidBtcPanel.openWithInvite === "function") {
            await window.NoidBtcPanel.openWithInvite(r.json);
            return "bitcoin";
          }
          invCodeMsg.textContent = "This is a Bitcoin v4 code. Open the Bitcoin panel to create or join a Bitcoin swap.";
          return "error";
        }
        if (r.ok && r.json && r.json.ok === true && r.json.fields && typeof r.json.fields === "object") {
          fillInvitation(r.json.fields);
          invCodeInput.value = "";
          return "filled";
        }
        invCodeMsg.textContent = errorText(r);
        return "error";
      } catch {
        invCodeMsg.textContent = "That invitation code could not be read.";
        return "error";
      } finally {
        invCodeBtn.disabled = !H.state.token;
      }
    };
    invButton.addEventListener("click", openInvitation);
    invCodeBtn.addEventListener("click", pasteInvitation);
    invCodeInput.addEventListener("keydown", (ev) => {
      if (ev && ev.key === "Enter") {
        if (ev.preventDefault) ev.preventDefault();
        pasteInvitation();
      }
    });

    const collect = () => {
      const bob = role.control.value === "bob";
      const erc20 = isErc20Asset(curAsset);
      const sp = erc20 ? assetSpecOf(profile.control.value, curAsset) : null;
      const f = {
        role: role.control.value,
        profile: profile.control.value,
        contract_version: version.control.value,
        noid_amount: val(noid.control),
        ...(erc20 ? { eth_asset: curAsset, eth_token: (sp && sp.token) || invToken || "", token_amount: val(eth.control) } : { eth_amount: val(eth.control) }),
        contract: val(contract.control),
        bob_noid: val(bobNoid.control),
        noid_payout: bob ? "" : val(noidPay.control),
        eth_payout: val(ethPay.control),
        single_node_ok: !!single.checked,
      };
      if (!bob) f.bob_eth = val(bobEth.control);
      const optPairs = [["deploy_block", optBlock], ["hc_lead", hcLead], ["gas_price_gwei", gas]];
      if (!isLegacyGasProfile(profile.control.value)) optPairs.push(["priority_fee_gwei", tip]);
      for (const [k, c] of optPairs) if (val(c.control)) f[k] = val(c.control);
      return { fields: f, remember: !!remember.checked };
    };
    const go = H.el("button", { type: "button", class: "btn primary", id: "ns-go", disabled: !H.state.token ? true : null }, offerMode ? "Prepare the offer" : "Make the swap");
    const submit = async () => {
      if (!deployedOf(profile.control.value, curAsset)) {
        general.textContent = ERC20_UNDEPLOYED_MSG;
        syncGo();
        return { ok: false, status: 400, json: { error: ERC20_UNDEPLOYED_MSG } };
      }
      busy = true;
      syncGo();
      setErrors(null);
      try {
        const collected = collect();
        const rawNoid = String((collected.fields && collected.fields.noid_amount) || "").trim();
        if (/^\d+(?:\.\d+)?$/.test(rawNoid) && Number(rawNoid) > 0 && Number(rawNoid) < 5) {
          const msg = "At least 5 NOID is needed so the Parano1d close fee stays ≤ 1%.";
          setErrors({ noid_amount: msg });
          general.textContent = "The form has errors; nothing was made.";
          return { ok: false, status: 400, json: { error: msg, errors: { noid_amount: msg } } };
        }
        const r = await request("POST", "/api/newswap", collected);
        if (r.ok && r.json && r.json.ok === true && typeof r.json.swap === "string") {
          if (h && h.created) await h.created(r.json.swap, collected.fields);
          return r;
        }
        if (r.json && r.json.errors) {
          setErrors(r.json.errors);
          if (!general.textContent) general.textContent = "The form has errors; nothing was made.";
        } else general.textContent = errorText(r);
        return r;
      } finally {
        busy = false;
        syncGo();
      }
    };
    go.addEventListener("click", submit);

    // ---- R3 and R4: what the program can say before the first click. Display only: nothing here changes what collect() posts, the approval's bytes or a step.
    const lf = NL();
    const histIn = S.payout_history !== undefined ? { state: S.payout_history_state, items: S.payout_history } : historySnapshot;
    const histState = histIn && typeof histIn.state === "string" && histIn.state !== "none" ? histIn.state : null; // null: loading, or a program with no history (the terminal console): no line
    const histItems = histIn && Array.isArray(histIn.items) ? histIn.items : [];
    const sameAddress = (a, b) => (/^0x/i.test(a) ? a.toLowerCase() === b.toLowerCase() : a === b);
    let nodeSnap = prog && prog.node ? prog.node : null; // the node read the form was opened with; read again every 30 s while the form is on the page
    let busy = false;
    const addrWholeText = (g) => H.el("span", { class: "addr-whole" }, g.map((x) => H.el("span", { class: "g", text: x })));
    // the address fields: `own` is true for the person's own addresses (the history and the compare tick apply to them); `ticks` false for Bob's address and the contract (the case note only)
    const ADDR = [
      { key: "bob_noid", f: bobNoid, kind: "noid", own: (r) => r === "bob", active: () => true, remembered: () => str(S.bob_noid), readback: true },
      { key: "bob_eth", f: bobEth, kind: "eth", own: () => false, active: (r) => r === "alice", remembered: () => "", readback: true },
      { key: "noid_payout", f: noidPay, kind: "noid", own: () => true, active: (r) => r === "alice", remembered: () => str(S.noid_payout), readback: true },
      { key: "eth_payout", f: ethPay, kind: "eth", own: () => true, active: () => true, remembered: () => (ethSavedUsable(profile.control.value) ? ethSaved : ""), readback: true },
      { key: "contract", f: contract, kind: "eth", own: () => false, active: () => true, remembered: () => "", readback: false, noTick: true },
    ];
    for (const a of ADDR) {
      const id = (n) => `${F}-${n}-${a.key}`;
      a.rb = el("p", { class: "hist rb", id: id("rb"), hidden: true });
      a.hist = el("p", { class: "hist", id: id("hist"), hidden: true });
      a.note = el("p", { class: "hist new", id: id("note"), hidden: true });
      a.tick = checkInput(F, `tick-${a.key}`, false);
      a.tickLab = el("label", { class: "ack", for: `${F}-tick-${a.key}` }, a.tick, el("span", { text: TICK_TEXT })); // in the field only while the tick is asked for
      a.wanted = false;
      a.tickedFor = "";
      a.tick.addEventListener("change", () => {
        a.tickedFor = val(a.f.control);
        syncGo();
      });
      for (const n of [a.rb, a.hist, a.note]) a.f.box.appendChild(n);
      const d = a.f.control.getAttribute("aria-describedby") || "";
      a.f.control.setAttribute("aria-describedby", `${d} ${id("rb")} ${id("hist")} ${id("note")}`.trim());
    }
    const pendingTick = () => ADDR.some((a) => a.wanted && !a.tick.checked);
    // above the button, and only while a tick is missing: why the button is off
    const goWhy = el("p", { class: "hist new", id: "ns-go-why", text: "The button stays off until each address above is compared with your wallet's own screen." });
    const undeployedBox = safetyBox("warn", "Not deployed", ERC20_UNDEPLOYED_MSG);
    undeployedBox.setAttribute("id", "ns-undeployed");
    undeployedBox.classList.add("ns-undeployed");
    undeployedBox.hidden = true;
    const warnsBox = el("div", { class: "ns-warns" }, undeployedBox);
    syncGo = () => {
      const missing = pendingTick();
      const undeployed = !deployedOf(profile.control.value, curAsset);
      go.disabled = !H.state.token || busy || missing || undeployed;
      undeployedBox.hidden = !undeployed;
      if (missing && !goWhy.parentNode) warnsBox.appendChild(goWhy);
      if (!missing && goWhy.parentNode) goWhy.remove();
      const desc = [missing ? "ns-go-why" : "", undeployed ? "ns-undeployed" : ""].filter(Boolean).join(" ");
      if (desc) go.setAttribute("aria-describedby", desc);
      else go.removeAttribute("aria-describedby");
    };
    function drawAddresses() {
      const r = role.control.value;
      const mainnet = isMainnetProf(profile.control.value);
      for (const a of ADDR) {
        const v = val(a.f.control);
        const active = a.active(r);
        const own = a.own(r);
        const mem = own ? a.remembered() : "";
        const key = `${r}|${mainnet ? 1 : 0}|${active ? 1 : 0}|${v}|${mem}`;
        if (a.lastKey === key) continue;
        a.lastKey = key;
        const g = lf && active ? lf.groups(v) : null;
        // the read-back: the address as typed, whole, in groups of four, once it has the form of an address
        a.rb.textContent = "";
        a.rb.hidden = !(g && a.readback);
        if (g && a.readback) {
          a.rb.appendChild(el("span", { text: "You typed: " }));
          a.rb.appendChild(addrWholeText(g));
        }
        // the history line (own addresses only; every address reads as new when the history cannot be read)
        let isNew = false;
        a.hist.textContent = "";
        a.hist.hidden = true;
        if (g && own && histState) {
          const info = histItems.find((it) => it && it.kind === a.kind && typeof it.addr === "string" && sameAddress(it.addr, v)) || null;
          const line = lf.historyLine(histState, info, mem && !sameAddress(mem, v) ? mem : null);
          a.hist.textContent = line.text;
          a.hist.hidden = false;
          a.hist.className = "hist" + (line.isNew ? " new" : "");
          isNew = line.isNew;
        }
        // all one case: a wrong character would not be caught by a checksum; on a test network a new own address gets a plain note
        const noCheck = !!g && a.kind === "eth" && lf.caseNote(v) === "no_checksum";
        const text = noCheck ? NO_CHECKSUM_NOTE : isNew && !mainnet ? COMPARE_NOTE : "";
        a.note.textContent = text;
        a.note.hidden = !text;
        // the compare tick: Ethereum mainnet only, for a new or changed own address and for an address with no checksum; reset when the address changes
        a.wanted = mainnet && !a.noTick && !!g && ((own && isNew) || noCheck);
        if (a.tick.checked && a.tickedFor !== v) a.tick.checked = false;
        if (!a.wanted) a.tick.checked = false;
        if (a.wanted && !a.tickLab.parentNode) a.f.box.appendChild(a.tickLab);
        if (!a.wanted && a.tickLab.parentNode) a.tickLab.remove();
      }
      syncGo();
    }

    const factP = (id) => el("p", { class: "facts-line", id, hidden: true });
    const rateP = el("p", { class: "facts-line", id: "ns-rate", hidden: true }, el("span", { class: "fig" }), el("span", { class: "fig" }));
    // the market reference rate (display only, Ethereum mainnet only): read from the program (which reads the project's site snapshot at most once in ten minutes); it never changes what the form posts
    const marketBox = el("div", { id: "ns-market", hidden: true });
    const market = { ref: undefined, at: 0, asking: false };
    const drawMarket = () => {
      const prod = isMainnetProf(profile.control.value);
      const NM = window.NoidMarket;
      marketBox.hidden = !prod || !NM || market.ref === undefined;
      marketBox.textContent = "";
      if (marketBox.hidden) return;
      const v = NM.view(market.ref, Date.now(), NM.swapRateOf(val(noid.control), val(eth.control)), { asset: curAsset });
      marketBox.appendChild(NM.node(el, v));
    };
    const askMarket = async () => {
      if (!isMainnetProf(profile.control.value) || market.asking || !H.state.token || !window.NoidMarket) return;
      if (market.ref !== undefined && Date.now() - market.at < 60000) return;
      market.asking = true;
      try {
        const r = await request("GET", "/api/market");
        // "off" (the update check is set to Never): nothing is drawn; any other answer that is not a good reading is "unavailable"
        market.ref = r.ok && r.json && r.json.state === "ok" && r.json.ref ? r.json.ref : r.ok && r.json && (r.json.state === "off" || r.json.state === "pending") ? undefined : null;
        market.at = Date.now();
      } catch {
        market.ref = null;
        market.at = Date.now();
      } finally {
        market.asking = false;
      }
      drawMarket();
    };
    const getP = factP("ns-get");
    const feeP = factP("ns-fees");
    const usualP = factP("ns-usual");
    const backP = factP("ns-back");
    const foldOf = (id, title) => {
      const body = el("div", { class: "fold-body" });
      return { node: el("details", { class: "newswap-opt", id, hidden: true }, el("summary", { text: title }), body), body };
    };
    const feesFold = foldOf("ns-fees-fold", "How the fees are counted");
    const timesFold = foldOf("ns-times-fold", "How the times are counted");
    const loudBox = safetyBox("warn", "Network fees", "");
    loudBox.setAttribute("id", "ns-loud");
    loudBox.hidden = true;
    const capBox = safetyBox("warn", "Fee cap", "");
    capBox.setAttribute("id", "ns-cap-below");
    capBox.hidden = true;
    const setLine = (p, text) => {
      p.textContent = text || "";
      p.hidden = !text;
    };
    const setBox = (box, text) => {
      box.querySelector(".tx").textContent = text || "";
      box.hidden = !text;
    };
    const setFold = (fold, lines) => {
      fold.body.textContent = "";
      for (const t of lines) fold.body.appendChild(el("p", { class: "facts-line", text: t }));
      fold.node.hidden = !lines.length;
    };
    warnsBox.appendChild(loudBox);
    warnsBox.appendChild(capBox);
    mainnetTag = el("span", { class: "tag real", id: "ns-mainnet-tag", hidden: true, text: `${PROFILE_TAG_NAME[DEFAULT_PROFILE] || "Ethereum mainnet"}: real ${curAsset} and real NOID` });
    const limitsFold = window.NoidLimits ? el("details", { class: "newswap-opt", id: "ns-limits", hidden: true }, el("summary", { text: "Limits and risks" }), window.NoidLimits.card(el, limitsFacts(prog, curAsset, profile.control.value), { level: 3 })) : null;
    syncLimitsCard = () => {
      if (!limitsFold || !window.NoidLimits) return;
      const old = limitsFold.querySelector ? limitsFold.querySelector("section.limits") : limitsFold.children[1];
      if (old && old.remove) old.remove();
      limitsFold.appendChild(window.NoidLimits.card(el, limitsFacts(prog, curAsset, profile.control.value), { level: 3 }));
    };
    function drawFacts() {
      const lines = launchLines({ role: role.control.value, profile: profile.control.value, asset: curAsset, noid: val(noid.control), eth: val(eth.control), gas: val(gas.control), tip: val(tip.control), hcLead: val(hcLead.control), formProfile: profiles[profile.control.value], node: nodeSnap, nowMs: Date.now() });
      const l = lines || { rate: null, get: null, fee: null, loud: null, cap_below: null, usual: null, back: null, fees_fold: [], times_fold: [] };
      rateP.hidden = !l.rate;
      for (let k = 0; k < 2; k++) rateP.children[k].textContent = l.rate ? l.rate[k] : "";
      setLine(getP, l.get);
      setLine(feeP, l.fee);
      setLine(usualP, l.usual);
      setLine(backP, l.back);
      setFold(feesFold, l.fees_fold);
      setFold(timesFold, l.times_fold);
      setBox(loudBox, l.loud);
      setBox(capBox, l.cap_below);
      const mainnet = isMainnetProf(profile.control.value);
      mainnetTag.hidden = !mainnet;
      if (!mainnet) {
        netAdv.hidden = false;
        netAdv.open = true; // a test network is chosen (an invitation for one, say): the person must see it
      } else if (hasExtraMainnets && testNetworksHidden() && !(by.profile && by.profile.err.textContent)) {
        netAdv.open = false;
        netAdv.hidden = true;
      }
      if (limitsFold) limitsFold.hidden = !mainnet;
      drawMarket();
      askMarket();
    }
    // the node read is a snapshot of when the form opened: read it again while the form is on the page, so the base fee does not go stale under a person who is typing
    const programApiPath = () => {
      const p = profile.control.value;
      if (!isMainnetProf(p)) return "/api/program";
      return p === "production" ? "/api/program?want=mainnet-fee" : `/api/program?want=mainnet-fee&profile=${encodeURIComponent(p)}`;
    };
    const rereadNode = async () => {
      if (root && root.isConnected === false) return;
      try {
        if (H.state.token) {
          // while the network is any EVM mainnet the read asks the program to read only that chain's endpoints (for ten minutes); otherwise no request goes to them
          const r = await request("GET", programApiPath());
          if (r.ok && r.json && r.json.node && typeof r.json.node === "object") {
            nodeSnap = r.json.node;
            drawFacts();
          }
        }
      } catch {
        /* the old reading stays; it goes stale by itself */
      }
    };
    const loop = async () => {
      if (root && root.isConnected === false) return;
      await rereadNode();
      setTimeout(loop, 30000);
    };
    if (typeof setTimeout === "function") setTimeout(loop, 30000);
    // Any EVM mainnet chosen (by hand or by an invitation): read at once (the answer has no fee yet) and again a few seconds later, when the program has read the endpoints.
    // During initial form construction `root` is not yet appended to #pg-root (`root.isConnected === false` in Chromium), so defer the initial wake-up by one microtask until after mount.
    const deferMicrotask = (fn) => {
      if (typeof queueMicrotask === "function") queueMicrotask(fn);
      else Promise.resolve().then(fn);
    };
    let askedMainnetProfile = null;
    let pendingMainnetAsk = false;
    const triggerMainnetAsk = () => {
      if (root && root.isConnected === false) return;
      const p = profile.control.value;
      if (!isMainnetProf(p) || askedMainnetProfile === p) return;
      askedMainnetProfile = p;
      rereadNode();
      if (typeof setTimeout === "function") setTimeout(rereadNode, 4000);
    };
    const maybeAskMainnet = () => {
      const p = profile.control.value;
      if (!isMainnetProf(p)) {
        askedMainnetProfile = null;
        pendingMainnetAsk = false;
        return;
      }
      if (askedMainnetProfile === p) return;
      if (root && root.isConnected === false) {
        if (!pendingMainnetAsk) {
          pendingMainnetAsk = true;
          deferMicrotask(() => {
            pendingMainnetAsk = false;
            triggerMainnetAsk();
          });
        }
        return;
      }
      triggerMainnetAsk();
    };
    refreshAll = () => {
      drawFacts();
      drawAddresses();
      maybeAskMainnet();
    };
    const refreshFacts = () => {
      drawFacts();
      maybeAskMainnet();
    };
    // Decouple fact inputs from address inputs so typing an address never rebuilds #ns-market or the fee/time folds
    for (const c of [role, profile]) for (const ev of ["input", "change"]) c.control.addEventListener(ev, () => refreshAll());
    for (const c of [noid, eth, gas, tip, hcLead]) for (const ev of ["input", "change"]) c.control.addEventListener(ev, () => refreshFacts());
    for (const c of [bobNoid, bobEth, noidPay, ethPay, contract]) for (const ev of ["input", "change"]) c.control.addEventListener(ev, () => drawAddresses());

    // "Swap NOID with": one row of coins, each with its mark and its chain. The Ethereum coins set the form's asset; the Solana coins open
    // the Solana panel on that coin (a Solana swap has its own panel and its own file), so a person never hunts for a separate button.
    const solPanel = () => (typeof window !== "undefined" && window.NoidSolPanel && typeof window.NoidSolPanel.openWithAsset === "function" ? window.NoidSolPanel : null);
    const btcPanel = () => (btcUiEnabled() && typeof window !== "undefined" && window.NoidBtcPanel && typeof window.NoidBtcPanel.open === "function" ? window.NoidBtcPanel : null);
    const chainBtns = [];
    let chainSec = null;
    if (hasExtraMainnets) {
      const chainBar = el("div", { class: "ns-chains", id: "ns-chain-bar", role: "group", "aria-label": "Choose network" });
      for (const c of MAINNET_CHAIN_CARDS) {
        if (c.chain === "sol") {
          if (!solPanel()) continue;
          const btn = el(
            "button",
            {
              id: "ns-chain-sol",
              type: "button",
              class: "ns-chain-btn chain-sol",
              onclick: async () => {
                if (h && h.cancel) h.cancel();
                await solPanel().openWithAsset("sol", offerMode ? { offer: true } : undefined);
              },
            },
            chainMark("sol", "md"),
            el("span", { class: "ns-chain-meta" }, el("span", { class: "ns-chain-name", text: c.name }), el("span", { class: "ns-chain-assets", text: c.assets }))
          );
          chainBar.appendChild(btn);
          continue;
        }
        if (c.chain === "btc") {
          if (!btcPanel()) continue;
          const btn = el(
            "button",
            {
              id: "ns-chain-btc",
              type: "button",
              class: "ns-chain-btn chain-btc",
              onclick: async () => {
                if (h && h.cancel) h.cancel();
                await btcPanel().open({ tab: "new" });
              },
            },
            chainMark("btc", "md"),
            el("span", { class: "ns-chain-meta" }, el("span", { class: "ns-chain-name", text: c.name }), el("span", { class: "ns-chain-assets", text: c.assets }))
          );
          chainBar.appendChild(btn);
          continue;
        }
        if (!allowedProfileKeys.has(c.profile)) continue;
        const btn = el(
          "button",
          {
            id: `ns-chain-${c.profile}`,
            type: "button",
            class: `ns-chain-btn chain-${c.chain}`,
            "aria-pressed": "false",
            onclick: () => {
              if (invitation) {
                clearInvitation(c.profile);
                return;
              }
              if (profile.control.value !== c.profile) {
                profile.control.value = c.profile;
                onNetwork();
              } else {
                syncChainBar();
              }
              refreshAll();
            },
          },
          chainMark(c.chain, "md"),
          el("span", { class: "ns-chain-meta" }, el("span", { class: "ns-chain-name", text: c.name }), el("span", { class: "ns-chain-assets", text: c.assets }))
        );
        chainBtns.push({ btn, profile: c.profile });
        chainBar.appendChild(btn);
      }
      syncChainBar = () => {
        const curProf = profile.control.value;
        for (const item of chainBtns) {
          const active = item.profile === curProf;
          item.btn.setAttribute("aria-pressed", active ? "true" : "false");
          item.btn.classList.toggle("is-active", active);
        }
      };
      syncChainBar();
      chainSec = el("section", { class: "ns-sec ns-chains-sec", id: "ns-chain-sec", "aria-labelledby": "ns-h-chain" }, el("h2", { id: "ns-h-chain", text: "Choose network" }), chainBar);
    }
    const pickTiles = [];
    const pickRow = el("div", { class: "ns-tiles", role: "group", "aria-label": offerMode ? "You give" : "Swap NOID with" });
    const addTile = (chain, asset, chainLabel) => {
      const coin = asset.toLowerCase();
      const tile = el(
        "button",
        {
          type: "button",
          class: `ns-tile ${coin}`,
          "aria-pressed": "false",
          onclick: async () => {
            if (chain === "eth") {
              applyAsset(asset);
              refreshAll();
            } else if (solPanel()) {
              if (h && h.cancel) h.cancel();
              await solPanel().openWithAsset(coin, offerMode ? { offer: true } : undefined); // "Post an offer" opens the Solana panel on its own offer screen
            }
          },
        },
        glyph(coin),
        el("span", { class: "ns-tile-t", text: asset }),
        el("span", { class: "ns-tile-s", text: chain === "eth" ? chainLabel || "on Ethereum" : "on Solana" })
      );
      pickTiles.push({ tile, chain, asset });
      pickRow.appendChild(tile);
    };
    const buildPickTiles = () => {
      pickTiles.length = 0;
      while (pickRow.firstChild) pickRow.removeChild(pickRow.firstChild);
      const pName = profile.control.value;
      const evmChainText = Object.prototype.hasOwnProperty.call(EVM_PROFILE_BADGE, pName) ? `on ${EVM_PROFILE_BADGE[pName]}` : "on Ethereum";
      const evmList = hasExtraMainnets ? availableAssetsOfProfile(pName) : ethAsset ? formAssets : ["ETH"];
      for (const a of evmList) addTile("eth", a, evmChainText);
      if (!hasExtraMainnets && solPanel()) for (const a of ["SOL", "USDC"]) addTile("sol", a); // a Solana swap has its own panel; for "Post an offer" the panel opens on its own offer screen (SOL or USDC)
      if (onAssetChanged) onAssetChanged();
    };
    syncEvmTiles = buildPickTiles;
    onAssetChanged = () => {
      for (const t of pickTiles) t.tile.setAttribute("aria-pressed", t.chain === "eth" && t.asset === curAsset ? "true" : "false");
    };
    buildPickTiles();
    if (ethAsset && pickTiles.length > 1) ethAsset.box.hidden = true; // the row above is the one place to choose it
    const pickSec = el("section", { class: "ns-sec ns-pick", "aria-labelledby": "ns-h-pick" }, el("h2", { id: "ns-h-pick", text: offerMode ? "You give" : "Swap NOID with" }), pickRow);

    root = el(
      "section",
      { class: "pg-form ns", "aria-labelledby": "ns-h" },
      el("div", { class: "card-head" }, el("div", { class: "pg-headL" }, el("button", { type: "button", class: "pg-back", onclick: () => h && h.cancel && h.cancel() }, ic("chevL"), "Your swaps"), el("h1", { id: "ns-h", text: offerMode ? "Post an offer" : "New swap" })), el("div", { class: "right" }, mainnetTag, el("button", { type: "button", class: "btn sm", onclick: () => h && h.cancel && h.cancel() }, "Cancel"))),
      offerBox,
      chainSec,
      pickSec,
      inviteBox,
      role.box,
      ethAsset ? ethAsset.box : null,
      netAdv,
      el("div", { class: "convert" }, noid.box, el("div", { class: "mid", "aria-hidden": "true" }, el("i")), eth.box),
      el("div", { class: "ns-facts" }, rateP, marketBox, getP, feeP, feesFold.node, usualP, backP, timesFold.node),
      bobSec,
      ownSec,
      el("label", { class: "ack", for: `${F}-remember` }, remember, el("span", { text: " Use these addresses for my next swaps" })),
      singleFold,
      optional,
      limitsFold,
      // remote Parano1d mode ("Two public HTTPS nodes"): the disclosure and the smaller limits, shown on the form itself (the approval asks the person to confirm it again)
      S.noid_mode === "remote" ? el("div", { id: "ns-remote-note" }, safetyBox("warn", "Public Parano1d nodes", "You are reading the Parano1d chain through two public nodes, not your own. Both see this computer's IP address and your swap's queries, and if the two work together they can lie about the chain. Swaps are limited to 2,000 NOID, 0.1 ETH, 500 POL, 0.4 BNB, 1.5 SOL, 0.005 BTC, and 250 USDT or USDC (or the profile's lower limit). A local Parano1d node is safer and has the full limits.")) : null,
      general,
      warnsBox,
      el("div", { class: "form-end" }, go, el("p", { class: "plain", text: offerMode ? OFFER_END : "Every value is checked by the program before anything is made. A new swap sends nothing to any chain; coins move only after you approve and deposit." }))
    );
    const node = root;
    refreshAll();
    // "Take this offer" on the Offers screen: the poster's invitation code goes into the paste box and is read exactly as if the person had pasted it (the person still checks every value)
    const useInvitationCode = async (code) => {
      invCodeInput.value = String(code || "");
      return pasteInvitation(); // "filled" | "solana" | "bitcoin" | "error"
    };
    return { node, collect, setErrors, submit, useInvitationCode, launch: () => launchLines({ role: role.control.value, profile: profile.control.value, asset: curAsset, noid: val(noid.control), eth: val(eth.control), gas: val(gas.control), tip: val(tip.control), hcLead: val(hcLead.control), formProfile: profiles[profile.control.value], node: nodeSnap, nowMs: Date.now() }), controls: { role, ethAsset, profile, version, noid, eth, contract, bobNoid, bobEth, noidPay, ethPay, remember, single, optBlock, hcLead, gas, tip, optional, invButton } };
  }

  // ------------------------------------------------------------------ the settings screen
  const T = (path, label, hint, extra) => ({ path, label, hint, kind: "text", ...extra });
  /** The fields of settings.json (never `v`, never a secret). `alert_url` is write-only (below). */
  const SETTINGS_FIELDS = [
    { group: "Parano1d node", line: "Local node (recommended): the node of the Parano1d wallet app on this machine. Or, with no local sync, two public https:// nodes.", one: true },
    { path: ["noid_mode"], label: "Where the program reads the Parano1d chain", kind: "select", options: [["local", "Local node (recommended)"], ["remote", "Two public HTTPS nodes (no local sync required)"]] },
    T(["noid_rpc"], "Local Parano1d node address", "An http://127.0.0.1:… address. Used in the Local node mode."),
    T(["noid_rpc2"], "Second Parano1d node (optional)", "A second opinion on the chain.", { nullable: true }),
    { path: ["noid_rpc2_remote"], label: "The second Parano1d node is on another machine", kind: "check" },
    T(["noid_remote_rpc"], "Public Parano1d node 1 (https://)", "Only for the mode Two public HTTPS nodes. Enter two public nodes of two different operators, or use the 1-click No1d public nodes preset above.", { nullable: true }),
    T(["noid_remote_rpc2"], "Public Parano1d node 2 (https://)", "A different host name from node 1. Both are needed: one public node is refused. Any path or query API key is never shown in full again after you save.", { nullable: true }),
    { path: ["noid_remote_ack"], label: "I understand: two public nodes see this computer's IP address and my swap queries, and if the two work together they can lie about the Parano1d chain. A local node is safer. Swaps are limited to 2,000 NOID, 0.1 ETH, 500 POL, 0.4 BNB, 1.5 SOL, 0.005 BTC, and 250 USDT or USDC (or the profile's lower limit) while I use public nodes.", kind: "check" },
    { group: "Ethereum node (mainnet)", line: "Ethereum mainnet, real funds. Two public endpoints from two operators. Each one sees this computer's IP address together with the swap key's address, the contract, the lock id, the timing and, at the sweep, your payout address.", one: true },
    T(["eth", "production", "rpc"], "Mainnet node", "An https:// address."),
    T(["eth", "production", "rpc2"], "Mainnet, second node (needed for a swap)", "A different operator from the first.", { nullable: true }),
    { path: ["eth_rpc2_remote"], label: "The second Ethereum node is on another machine", kind: "check" },
    { path: ["rpc_timeout_s"], label: "Seconds to wait for a node", kind: "int" },
    { group: "Your addresses", line: "They fill the form of a new swap.", one: true },
    T(["noid_payout"], "Your Parano1d address (when you sell NOID: what is left comes back here)", "", { nullable: true }),
    T(["eth_payout"], "Your Ethereum address (the ETH, USDT, or USDC you get, or what is left, goes here)", "", { nullable: true, multiLabel: "Your EVM address (the ETH, POL, BNB, USDT, or USDC you get, or what is left, goes here)" }),
    T(["bob_noid"], "Your Parano1d address for the NOID you buy (when you sell ETH, USDT, or USDC)", "", { nullable: true, multiLabel: "Your Parano1d address for the NOID you buy (when you sell ETH, POL, BNB, USDT, or USDC)" }),
    T(["sol_payout"], "Default Solana payout address", "Optional Base58 Solana address used when receiving SOL or USDC.", { nullable: true, optional: true }),
    { group: "Updates", line: "The program never installs anything by itself." },
    { path: ["update_check"], label: "Check for a new version", kind: "select", options: [["ask", "Ask me"], ["daily", "Once a day"], ["off", "Never"]] },
    // the closed fold "Advanced": the test networks and the offer board
    { group: "Test networks", line: "Practice with test coins that have no value. Off: Offers, New swap and Provide Liquidity show mainnet only.", advanced: true },
    { path: ["show_test_networks"], label: "Show test networks (Sepolia and the others)", kind: "check", optional: true },
    { group: "Ethereum test node (Sepolia)", line: "Sepolia, the public test network.", advanced: true, one: true },
    T(["eth", "sepolia", "rpc"], "Sepolia node", "An https:// address."),
    T(["eth", "sepolia", "rpc2"], "Sepolia, second node (optional)", "", { nullable: true }),
    { group: "Rehearsal chain", line: "The test chain on this machine.", advanced: true, one: true },
    T(["eth", "rehearsal", "rpc"], "Rehearsal node", "The test chain on this machine."),
    T(["eth", "rehearsal", "rpc2"], "Rehearsal, second node (optional)", "", { nullable: true }),
    { group: "Offer board", line: "Test offers only.", advanced: true },
    { path: ["board", "relays"], label: "Relays, one address per line", kind: "lines", hint: "wss:// addresses." },
    { path: ["board", "lead_blocks"], label: "Blocks of lead before the funding block", kind: "int" },
    { path: ["board", "fund_k"], label: "Funding limit k (optional)", kind: "int", nullable: true },
    T(["board", "reserve_wei"], "Ethereum fee reserve in wei (optional)", "", { nullable: true }),
    { path: ["board", "allow_public"], label: "Allow public relays", kind: "check" },
    { path: ["board", "allow_local_test"], label: "Allow a relay on this machine (tests)", kind: "check" },
    { path: ["board", "min_pow_bits"], label: "Minimum proof-of-work bits of a message", kind: "int" },
  ];
  const MULTI_EVM_SETTINGS_FIELDS = [
    { group: "Base node (mainnet)", line: "Base mainnet, real funds. Two public endpoints from two operators.", multichain: true, one: true },
    T(["eth", "base", "rpc"], "Base node", "An https:// address.", { nullable: true, multichain: true }),
    T(["eth", "base", "rpc2"], "Base, second node (needed for a swap)", "A different operator from the first.", { nullable: true, multichain: true }),
    { group: "Optimism node (mainnet)", line: "Optimism mainnet, real funds. Two public endpoints from two operators.", multichain: true, one: true },
    T(["eth", "optimism", "rpc"], "Optimism node", "An https:// address.", { nullable: true, multichain: true }),
    T(["eth", "optimism", "rpc2"], "Optimism, second node (needed for a swap)", "A different operator from the first.", { nullable: true, multichain: true }),
    { group: "Arbitrum One node (mainnet)", line: "Arbitrum One mainnet, real funds. Two public endpoints from two operators.", multichain: true, one: true },
    T(["eth", "arbitrum", "rpc"], "Arbitrum One node", "An https:// address.", { nullable: true, multichain: true }),
    T(["eth", "arbitrum", "rpc2"], "Arbitrum One, second node (needed for a swap)", "A different operator from the first.", { nullable: true, multichain: true }),
    { group: "Polygon PoS node (mainnet)", line: "Polygon PoS mainnet, real funds. Two public endpoints from two operators.", multichain: true, one: true },
    T(["eth", "polygon", "rpc"], "Polygon PoS node", "An https:// address.", { nullable: true, multichain: true }),
    T(["eth", "polygon", "rpc2"], "Polygon PoS, second node (needed for a swap)", "A different operator from the first.", { nullable: true, multichain: true }),
    { group: "BNB Smart Chain node (mainnet)", line: "BNB Smart Chain mainnet, real funds. Two public endpoints from two operators.", multichain: true, one: true },
    T(["eth", "bsc", "rpc"], "BNB Smart Chain node", "An https:// address.", { nullable: true, multichain: true }),
    T(["eth", "bsc", "rpc2"], "BNB Smart Chain, second node (needed for a swap)", "A different operator from the first.", { nullable: true, multichain: true }),
  ];

  const getPath = (o, path) => path.reduce((x, k) => (x && typeof x === "object" ? x[k] : undefined), o);
  function setPath(o, path, v) {
    let x = o;
    for (let i = 0; i < path.length - 1; i++) {
      if (!x[path[i]] || typeof x[path[i]] !== "object") x[path[i]] = {};
      x = x[path[i]];
    }
    x[path[path.length - 1]] = v;
  }

  /**
   * The settings screen: the fields of settings.json except `v`, with the server's errors shown per field. `settings` is what GET /api/settings answered. The alert address is write-only:
   * the page says whether one is set and never shows it; a new one is typed in a field of its own, and "Remove it" clears it. `h`: { saved(settings), cancel() }.
   */
  function settingsForm(settings, h) {
    const el = H.el;
    const S = settings || {};
    const F = "st";
    const by = {};
    const ctl = [];
    const grid = el("div", { class: "form-grid" });
    let sect = null;
    const sections = [];
    const hasMultiEvmSettings = evmL2UiEnabled() && Boolean(S.eth && EXTRA_EVM_MAINNET_KEYS.some((k) => Boolean(S.eth[k])));
    const activeSpecs = evmL2UiEnabled() ? [...SETTINGS_FIELDS, ...MULTI_EVM_SETTINGS_FIELDS] : SETTINGS_FIELDS;
    for (const spec of activeSpecs) {
      if (spec.group) {
        sect = { title: spec.group, line: spec.line || "", advanced: spec.advanced === true, multichain: spec.multichain === true, grid: el("div", { class: "form-grid" + (spec.one ? " one" : "") }) };
        sections.push(sect);
        continue;
      }
      const key = spec.path.join("_");
      const cur = getPath(S, spec.path);
      let control;
      if (spec.kind === "check") control = checkInput(F, key, cur === true);
      else if (spec.kind === "select") control = selectInput(F, key, spec.options, typeof cur === "string" ? cur : spec.options[0][0]);
      else if (spec.kind === "lines") control = el("textarea", { id: `${F}-${key}`, name: key, rows: 3, autocomplete: "off", spellcheck: "false", value: Array.isArray(cur) ? cur.join("\n") : "" });
      else control = textInput(F, key, cur);
      if (spec.kind === "lines" && Array.isArray(cur)) control.value = cur.join("\n");
      const fieldLabel = hasMultiEvmSettings && spec.multiLabel ? spec.multiLabel : spec.label;
      const f = field(F, key, fieldLabel, control, spec.hint, spec.kind === "check" ? "check" : "");
      for (const k of [spec.path.join("."), key, spec.path.length === 1 ? spec.path[0] : null]) if (k) by[k] = f;
      ctl.push({ spec, control, f, advanced: sect.advanced === true, multichain: sect.multichain === true });
      sect.grid.appendChild(f.box);
      if (key === "noid_mode") {
        const presetBtn = el("button", { type: "button", class: "btn sm", id: `${F}-fill-public-noid` }, "Use No1d public nodes (rpc1 + rpc2)");
        const presetNote = el("p", {
          class: "hint",
          text: "Fills https://rpc1.no1dwallet.tech and https://rpc2.no1dwallet.tech (two 00-operated nodes on separate European providers — uptime redundancy, not independent-operator trust). You can replace either URL with another operator's node anytime; tick the notice below and save.",
        });
        presetBtn.addEventListener("click", () => {
          const modeCtl = ctl.find((c) => c.spec.path.join("_") === "noid_mode");
          const r1Ctl = ctl.find((c) => c.spec.path.join("_") === "noid_remote_rpc");
          const r2Ctl = ctl.find((c) => c.spec.path.join("_") === "noid_remote_rpc2");
          if (modeCtl) modeCtl.control.value = "remote";
          if (r1Ctl) r1Ctl.control.value = "https://rpc1.no1dwallet.tech";
          if (r2Ctl) r2Ctl.control.value = "https://rpc2.no1dwallet.tech";
          // Never auto-tick noid_remote_ack or auto-save: user must explicitly read, tick, and click Save settings.
          note.textContent = "No1d public nodes filled (rpc1 + rpc2). Tick the notice below and click Save settings to connect.";
        });
        sect.grid.appendChild(el("div", { class: "field", id: `${F}-public-noid-preset` }, presetBtn, presetNote));
      }
    }
    // the alert address: write-only
    const alertSet = typeof S.alert_url === "string" ? S.alert_url.length > 0 : S.alert_url === true;
    const alertNew = textInput(F, "alert_url", "", "https://…");
    const alertOff = checkInput(F, "alert_remove", false);
    const alertF = field(F, "alert_url", "Replace the alert address", alertNew, "Where the program posts alerts. It is never shown again after you save it.");
    by.alert_url = alertF;
    const general = el("p", { class: "attn", id: "st-general", role: "alert" });
    const note = el("p", { class: "plain", id: "st-note" });

    const collect = () => {
      const out = JSON.parse(JSON.stringify(S));
      delete out.v;
      for (const { spec, control } of ctl) {
        let v;
        if (spec.kind === "check") v = !!control.checked;
        else if (spec.kind === "select") v = control.value;
        else if (spec.kind === "lines") v = String(control.value || "").split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
        else {
          const t = val(control);
          if (spec.kind === "int") v = t === "" ? (spec.nullable ? null : "") : /^\d+$/.test(t) ? Number(t) : t;
          else v = t === "" ? (spec.nullable ? null : "") : t;
        }
        // a key the loaded file lacks stays out while it is empty or unticked (an older program can still read the file)
        if ((spec.multichain || spec.optional) && getPath(S, spec.path) === undefined && (v === null || (spec.kind === "check" && v === false))) continue;
        setPath(out, spec.path, v);
      }
      if (alertOff.checked) out.alert_url = null;
      else if (val(alertNew)) out.alert_url = val(alertNew);
      out.v = 1;
      return out;
    };
    const go = el("button", { type: "button", class: "btn primary", id: "st-go", disabled: !H.state.token ? true : null }, "Save settings");
    // a section: its title and one line on the left, its fields on the right (one column under 900 px)
    let secN = 0;
    const secOf = (title, line, ...body) => {
      const id = `st-sec-${++secN}`;
      return el("section", { class: "set-sec", "aria-labelledby": id }, el("div", { class: "set-head" }, el("h2", { id, text: title }), line ? el("p", { class: "dim", text: line }) : null), el("div", { class: "set-body" }, ...body));
    };
    const subSecOf = (title, line, ...body) => {
      const id = `st-sec-${++secN}`;
      return el("div", { class: "set-sec", "aria-labelledby": id }, el("div", { class: "set-head" }, el("h3", { id, text: title }), line ? el("p", { class: "dim", text: line }) : null), el("div", { class: "set-body" }, ...body));
    };
    const multichainSecs = sections.filter((s) => s.multichain);
    const multichainFold = multichainSecs.length
      ? el("details", { class: "fold newswap-opt", id: "st-multichain" }, el("summary", { text: "Other EVM mainnet nodes (Base, Optimism, Arbitrum One, Polygon PoS, BNB Smart Chain)" }), ...multichainSecs.map((s) => subSecOf(s.title, s.line, s.grid)))
      : null;
    const advanced = el("details", { class: "fold", id: "st-advanced" }, el("summary", { text: "Advanced: the test networks and the offer board" }), ...sections.filter((s) => s.advanced).map((s) => secOf(s.title, s.line, s.grid)));
    const setErrors = (errors) => {
      const left = placeErrors(errors, by, general);
      // an error inside either fold opens it
      if (ctl.some((c) => c.advanced && c.f.err.textContent)) advanced.open = true;
      if (multichainFold && ctl.some((c) => c.multichain && c.f.err.textContent)) multichainFold.open = true;
      return left;
    };
    const submit = async () => {
      go.disabled = true;
      setErrors(null);
      note.textContent = "";
      try {
        const r = await request("POST", "/api/settings", collect());
        if (r.ok && r.json && r.json.ok === true) {
          note.textContent = "Saved. A swap that is already made keeps the settings it was made with.";
          if (H.toast) H.toast("Settings saved");
          if (h && h.saved) await h.saved(r.json.settings || null);
          return r;
        }
        if (r.json && r.json.errors) {
          setErrors(r.json.errors);
          if (!general.textContent) general.textContent = "The settings have errors; nothing was saved.";
        } else general.textContent = errorText(r);
        return r;
      } finally {
        go.disabled = !H.state.token;
      }
    };
    go.addEventListener("click", submit);

    const node = el(
      "section",
      { class: "pg-form st", "aria-labelledby": "st-h" },
      el("div", { class: "card-head" }, el("h1", { id: "st-h", text: "Settings" }), el("div", { class: "right" }, el("button", { type: "button", class: "btn sm", onclick: () => h && h.cancel && h.cancel() }, "Back to your swaps"))),
      el("p", { class: "plain", text: "These are the program's own settings. Each new swap copies the ones it needs when it is made; changing them later does not change a swap that exists. Nothing secret is kept here." }),
      ...sections.filter((s) => !s.advanced && !s.multichain).map((s) => secOf(s.title, s.line, s.grid)),
      secOf("Alerts", alertSet ? "An alert address is set. It is not shown." : "No alert address is set.", el("div", { class: "form-grid one" }, alertF.box), alertSet ? el("label", { class: "ack", for: `${F}-alert_remove` }, alertOff, " Remove the alert address") : null),
      multichainFold,
      advanced,
      general,
      el("div", { class: "form-end" }, go, note)
    );
    return { node, collect, setErrors, submit };
  }

  // ------------------------------------------------------------------ Restore a swap
  /**
   * Guided restore screen: picks a .no1dbackup file via the main process, supports optional Parano1d node
   * address overrides (especially when the old computer's node address is unreachable), and shows plain-English
   * errors and next steps. No secrets or recovery codes ever pass through this page.
   */
  function restoreForm(prog, h) {
    const el = H.el;
    const statusBox = el("div", { id: "pg-restore-status", role: "status", "aria-live": "polite" });
    const errBox = el("div", { id: "pg-restore-err", role: "alert" });
    const rpc1 = textInput("restore", "noid_rpc", "", "http://127.0.0.1:9601");
    const rpc2 = textInput("restore", "noid_rpc2", "", "Optional second Parano1d node URL");
    const nodeFold = el(
      "details",
      { class: "deposit-details fact-fold", id: "pg-restore-nodes" },
      el("summary", { text: "Parano1d node addresses on this computer (optional)" }),
      el("p", { class: "plain dim", text: "Leave blank to use the node address stored in the backup. Set it here if this computer runs its Parano1d node on another port or address." }),
      field("restore", "noid_rpc", "Parano1d node address", rpc1, "On mainnet, if you sell ETH, POL, BNB, USDT, USDC, or SOL, your node must be a local address (http://127.0.0.1:...).").box,
      field("restore", "noid_rpc2", "Second Parano1d node (optional)", rpc2, "Leave blank if you use one node.").box
    );

    const clearOut = () => {
      while (statusBox.firstChild) statusBox.removeChild(statusBox.firstChild);
      while (errBox.firstChild) errBox.removeChild(errBox.firstChild);
    };

    const chooseBtn = el("button", { type: "button", class: "btn primary", id: "pg-restore-choose" }, "Choose backup file\u2026");

    async function runRestore() {
      clearOut();
      chooseBtn.disabled = true;
      statusBox.appendChild(el("p", { class: "plain", text: "Reading backup and checking both chains\u2026" }));
      const overrides = {};
      if (val(rpc1)) overrides.noid_rpc = val(rpc1);
      if (val(rpc2)) overrides.noid_rpc2 = val(rpc2);
      const body = Object.keys(overrides).length ? { node_overrides: overrides } : {};
      let r;
      try {
        r = await request("POST", "/api/backup/restore", body, { timeoutMs: 0 });
      } catch {
        r = { ok: false, status: 0, json: { error: "The program could not be reached. Nothing was written." } };
      }
      clearOut();
      chooseBtn.disabled = false;
      if (!r.ok || !r.json || r.json.ok !== true) {
        if (r.json && r.json.code === "cancelled") return;
        const msg = (r.json && typeof r.json.error === "string" && r.json.error) || "This backup could not be restored.";
        errBox.appendChild(el("div", { class: "alarm danger" }, ic("alert"), el("span", { class: "lv", text: "Restore stopped" }), el("span", { class: "tx", text: msg })));
        if (r.json && r.json.code === "node_unreachable") {
          nodeFold.open = true;
          chooseBtn.textContent = "Try again";
        }
        return;
      }
      const res = r.json;
      const doneLines = [
        "This swap now runs on this computer. Save a new backup now: the old file stays valid, but this computer has not saved one yet.",
        "If your old computer starts again, open No1d Swap there and turn this swap's autopilot off.",
      ];
      statusBox.appendChild(
        el(
          "div",
          { class: "alarm ok" },
          ic("check"),
          el("span", { class: "lv", text: "Restored" }),
          el("span", { class: "tx" }, ...doneLines.map((t) => el("span", { class: "more", text: t })))
        )
      );
      if (Array.isArray(res.warnings) && res.warnings.length > 0) {
        for (const w of res.warnings) {
          statusBox.appendChild(
            el(
              "div",
              { class: "alarm warn", role: "alert" },
              ic("alert"),
              el("span", { class: "lv", text: "Warning" }),
              el("span", { class: "tx", text: String(w) })
            )
          );
        }
      }
      const isSolSwap = typeof res.swap === "string" && res.swap.startsWith("sol:");
      const isSolOffer = !isSolSwap && res.kind === "no1d-sol-offer-backup";
      const openBtn = el(
        "button",
        {
          type: "button",
          class: "btn primary",
          id: "pg-restore-open",
          onclick: async () => {
            const solApi = typeof window !== "undefined" ? window.No1dSol || window.NoidSolPanel : null;
            if (isSolSwap && solApi && typeof solApi.openSwap === "function") {
              if (h && typeof h.cancel === "function") await h.cancel();
              return solApi.openSwap(res.swap);
            }
            if (isSolOffer) {
              if (h && typeof h.cancel === "function") await h.cancel();
              if (solApi && typeof solApi.openOffer === "function") return solApi.openOffer();
              return null;
            }
            return h && typeof h.restored === "function" ? h.restored(res.swap) : null;
          },
        },
        isSolOffer ? "Open Solana offers" : "Open this swap"
      );
      statusBox.appendChild(el("div", { class: "row" }, openBtn));
      chooseBtn.hidden = true;
    }

    chooseBtn.addEventListener("click", runRestore);

    const node = el(
      "section",
      { class: "pg-form pg-restore", "aria-labelledby": "pg-h-restore" },
      el("div", { class: "card-head" }, el("h1", { id: "pg-h-restore", text: "Restore a swap" }), el("button", { type: "button", class: "btn sm", id: "pg-restore-back", onclick: () => (h && h.cancel ? h.cancel() : null) }, "Back to your swaps")),
      el("p", { class: "plain", text: "Choose the backup file. It ends in .no1dbackup." }),
      el("p", { class: "plain dim", text: "If this backup came from another computer, No1d Swap will ask for that computer's recovery code in its own private window. Nothing is written until the backup is verified." }),
      nodeFold,
      el("div", { class: "row" }, chooseBtn),
      errBox,
      statusBox
    );
    return { node, runRestore };
  }

  // ------------------------------------------------------------------ the requests of the menu and the board slot
  /** Asks the program to open one of its own windows; nothing comes back that the page shows except the word that it was asked. */
  async function openProgram(what) {
    const r = await request("POST", "/api/program/open", { what });
    return r.ok && r.json && r.json.ok === true ? { ok: true } : { ok: false, error: errorText(r) };
  }
  async function makeSlot(role) {
    const r = await request("POST", "/api/board/slot", { role });
    return r.ok && r.json && r.json.ok === true && typeof r.json.swap === "string" ? { ok: true, swap: r.json.swap } : { ok: false, error: errorText(r) };
  }
  async function saveBackup(swap, autoRefresh) {
    const r = await request("POST", "/api/backup/save", { swap, keep_updated: autoRefresh === true }, { timeoutMs: 0 });
    return { ok: r.ok, status: r.status, json: r.json && typeof r.json === "object" ? r.json : {} };
  }
  // 0.4.1: "Remove this swap" (POST /api/swap/remove): a swap that provably never began leaves the list. The server checks again and refuses in fixed words; answers { ok, status, json }
  async function removeSwap(swap, walletAck) {
    const r = await request("POST", "/api/swap/remove", { swap, confirm: true, ...(walletAck === true ? { wallet_ack: true } : {}) });
    return { ok: r.ok, status: r.status, json: r.json && typeof r.json === "object" ? r.json : {} };
  }
  async function updateBackup(swap) {
    const r = await request("POST", "/api/backup/update", { swap });
    return { ok: r.ok, status: r.status, json: r.json && typeof r.json === "object" ? r.json : {} };
  }
  // "Post to the offers board" (lib/offerpost.js): the preview, the confirmed post and the status change; each answers { ok, status, json }
  const offerCall = async (path, body, opts) => {
    const r = await request("POST", path, body, opts);
    return { ok: r.ok, status: r.status, json: r.json && typeof r.json === "object" ? r.json : {} };
  };
  const offerPreview = (swap, note, markTaken) => offerCall("/api/offerpost/preview", { swap, note, mark_taken: markTaken === true });
  const offerPost = (swap, note, markTaken, digest, opts) => {
    const enableHandover =
      typeof opts === "boolean"
        ? opts
        : opts && typeof opts === "object" && typeof opts.enable_handover === "boolean"
          ? opts.enable_handover
          : undefined;
    return offerCall("/api/offerpost/post", {
      swap,
      note,
      mark_taken: markTaken === true,
      digest,
      ...(typeof enableHandover === "boolean" ? { enable_handover: enableHandover } : {}),
    }, { timeoutMs: 30_000 });
  };
  const offerStatus = (swap, status, withdraw, d) =>
    offerCall("/api/offerpost/status", {
      swap,
      status,
      ...(withdraw === true ? { withdraw: true } : {}),
      ...(typeof d === "string" && d ? { d } : {}),
    });
  // swaps begun with "Post an offer": their card puts the offers-board block first until an offer is posted (a memory of this page, kept for the session)
  const offerFirst = new Set();
  const OFFER_KEY = "no1d.offerFirst";
  const readOfferKeys = () => {
    try {
      const v = JSON.parse(window.sessionStorage.getItem(OFFER_KEY) || "[]");
      return Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(-50) : [];
    } catch {
      return [];
    }
  };
  const markOfferFirst = (id) => {
    if (typeof id !== "string" || !id) return;
    offerFirst.add(id);
    try {
      window.sessionStorage.setItem(OFFER_KEY, JSON.stringify([...new Set([...readOfferKeys(), id])].slice(-50)));
    } catch {}
  };
  const isOfferFirst = (id) => typeof id === "string" && !!id && (offerFirst.has(id) || readOfferKeys().includes(id));
  async function loadSettings() {
    const r = await request("GET", "/api/settings");
    // R3: the payout history comes beside the settings; it is kept here for the new-swap form that is built next (it is never part of the settings, so it is never posted back)
    if (r.ok && r.json && r.json.ok === true) historySnapshot = typeof r.json.payout_history_state === "string" ? { state: r.json.payout_history_state, items: Array.isArray(r.json.payout_history) ? r.json.payout_history : [] } : null;
    return r.ok && r.json && r.json.ok === true && r.json.settings && typeof r.json.settings === "object" ? { ok: true, settings: r.json.settings } : { ok: false, error: errorText(r) };
  }

  window.NoidProgram = {
    init(helpers) {
      H = helpers;
    },
    roleWords,
    nodeWords,
    updateWords,
    activeCount,
    sortSwaps,
    signature,
    vaultNotes,
    topBar,
    updateTopBar,
    swapList,
    loadingList,
    newSwapForm,
    launchLines,
    noticeBox,
    limitsScreen,
    settingsForm,
    restoreForm,
    openProgram,
    makeSlot,
    saveBackup,
    removeSwap,
    updateBackup,
    offerPreview,
    offerPost,
    offerStatus,
    markOfferFirst,
    isOfferFirst,
    loadSettings,
    request,
    openHealthDrawer,
    closeHealthDrawer,
    SETTINGS_FIELDS,
    MULTI_EVM_SETTINGS_FIELDS,
    NEW_PROFILES,
    OPEN_ITEMS,
  };
})();
