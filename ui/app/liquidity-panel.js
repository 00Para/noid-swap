/* noid-swap "Provide Liquidity" panel (window.NoidLiquidityPanel), v0.8.0 P1-6.
 * Selling NOID for ETH, USDC or USDT on Ethereum, Base or Arbitrum. The page sends DRAFTS and requests: going live, clearing a halt and marking a
 * parked swap handled each open the program's own confirmation window (the main process), which this page cannot answer. No terminal,
 * no JSON to edit, no secret: the page only ever sees public addresses and amounts.
 * Renders inside #lp-root with DOM APIs only (createElement + textContent + addEventListener): no HTML strings, no inline style or handler.
 */
(() => {
  "use strict";

  const POLL_MS = 5000;
  const NOTICE_MS = 20000;
  const NOTICE_BAD_MS = 60000; // a refusal stays a little longer, then the status line says what holds now
  const ASSETS = ["ETH", "USDC", "USDT"];
  let H = {};
  let rootEl = null;
  let timer = null;
  // the shell is built once per opening; a poll redraws the status parts only, never the settings form (no lost typing or focus)
  let regions = null; // { live, actions, details }

  const ui = {
    open: false,
    loading: false,
    busy: false,
    status: null,
    addresses: null,
    unavailable: null,
    notice: null,
    form: { network: "mainnet", assets: ["ETH"], budgetNoid: "", perSwapCapNoid: "", spreadPct: "0.75", coldRecoveryAddress: "", priceUrl: "" },
    fundAmount: "",
    formLoaded: false,
    check: null, // { ok, hash, errors }
  };

  const byId = (id) => (typeof document !== "undefined" ? document.getElementById(id) : null);

  function el(tag, attrs = {}, ...kids) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = String(v);
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
      else if (k === "checked") node.checked = true;
      else if (k === "disabled") {
        node.disabled = true;
        node.setAttribute("disabled", "");
      } else if (k === "hidden") {
        node.hidden = true;
        node.setAttribute("hidden", "");
      } else if (k === "value") node.value = String(v);
      else node.setAttribute(k, v === true ? "" : String(v));
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid === null || kid === undefined || kid === false) continue;
      node.appendChild(typeof kid === "string" || typeof kid === "number" ? document.createTextNode(String(kid)) : kid);
    }
    return node;
  }

  // The coins' own marks (ETH, USD Coin, Tether), drawn inline: no image is fetched (CSP), presentation attributes only (no style).
  const SVG_NS = "http://www.w3.org/2000/svg";
  const LOGOS = {
    ETH: {
      disc: "#627EEA",
      parts: [
        ["path", { d: "M10 2.5v5.6l4.7 2.1z", fill: "#fff", "fill-opacity": "0.6" }],
        ["path", { d: "M10 2.5L5.3 10.2l4.7-2.1z", fill: "#fff" }],
        ["path", { d: "M10 13.9v3.6l4.7-6.5z", fill: "#fff", "fill-opacity": "0.6" }],
        ["path", { d: "M10 17.5v-3.6L5.3 11z", fill: "#fff" }],
        ["path", { d: "M10 13l4.7-2.8L10 8.1z", fill: "#fff", "fill-opacity": "0.2" }],
        ["path", { d: "M5.3 10.2L10 13V8.1z", fill: "#fff", "fill-opacity": "0.6" }],
      ],
    },
    USDC: {
      disc: "#2775CA",
      parts: [
        ["path", { d: "M8 4.6a5.8 5.8 0 0 0 0 10.8", fill: "none", stroke: "#fff", "stroke-width": "1.1", "stroke-linecap": "round" }],
        ["path", { d: "M12 4.6a5.8 5.8 0 0 1 0 10.8", fill: "none", stroke: "#fff", "stroke-width": "1.1", "stroke-linecap": "round" }],
        ["path", { d: "M12.1 8.2c-.2-.9-1-1.4-2.1-1.4-1.2 0-2 .6-2 1.5 0 2 4.3 1 4.3 3.3 0 1-.9 1.6-2.3 1.6-1.3 0-2.1-.6-2.3-1.5M10 5.9v1M10 13.2v.9", fill: "none", stroke: "#fff", "stroke-width": "1.1", "stroke-linecap": "round" }],
      ],
    },
    USDT: {
      disc: "#26A17B",
      parts: [
        ["path", { d: "M5.6 5.6h8.8v2H11.1v1.3c2.2.1 3.9.6 3.9 1.2s-1.7 1.1-3.9 1.2v3.9H8.9v-3.9C6.7 11.2 5 10.7 5 10.1s1.7-1.1 3.9-1.2V7.6H5.6zM8.9 9.4c-1.7.1-3 .4-3 .7 0 .4 1.8.7 4.1.7s4.1-.3 4.1-.7c0-.3-1.3-.6-3-.7v1.1H8.9z", fill: "#fff", "fill-rule": "evenodd" }],
      ],
    },
  };

  function coinLogo(asset, size = 18) {
    const L = LOGOS[asset];
    if (!L || typeof document === "undefined" || typeof document.createElementNS !== "function") return null;
    const svg = document.createElementNS(SVG_NS, "svg");
    for (const [k, v] of Object.entries({ class: "lp-logo", viewBox: "0 0 20 20", width: String(size), height: String(size), "aria-hidden": "true", focusable: "false" })) svg.setAttribute(k, v);
    const disc = document.createElementNS(SVG_NS, "circle");
    for (const [k, v] of Object.entries({ cx: "10", cy: "10", r: "10", fill: L.disc })) disc.setAttribute(k, v);
    svg.appendChild(disc);
    for (const [tag, attrs] of L.parts) {
      const n = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
      svg.appendChild(n);
    }
    return svg;
  }

  /** A coin's name in its colour (NOID, ETH, USDC, USDT). */
  const coinWord = (c) => el("span", { class: `lp-c lp-c-${String(c).toLowerCase()}`, text: c });
  /** "ETH, USDC or USDT" with each coin in its colour. */
  function coinList(list, last = "or") {
    const out = [];
    list.forEach((c, i) => {
      if (i > 0) out.push(i === list.length - 1 ? ` ${last} ` : ", ");
      out.push(coinWord(c));
    });
    return out;
  }

  function getToken() {
    if (typeof H.getToken === "function") return H.getToken() || null;
    return null;
  }

  async function api(method, url, body) {
    const headers = {};
    const token = getToken();
    if (token) headers["x-swap-token"] = token;
    const init = { method, cache: "no-store", headers };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const resp = await fetch(url, init);
    let data = null;
    try {
      data = await resp.json();
    } catch {
      data = { error: `HTTP ${resp.status}` };
    }
    if (!resp.ok) {
      const err = new Error((data && data.error) || `HTTP ${resp.status}`);
      err.status = resp.status;
      throw err;
    }
    return data;
  }

  function toast(text) {
    if (typeof H.toast === "function") H.toast(text);
  }

  /** "0.75" % -> 75 basis points; null when it is not a number in 0.10 .. 20. */
  function pctToBps(text) {
    if (typeof text !== "string" || !/^\d{1,2}(\.\d{1,2})?$/.test(text.trim())) return null;
    const bps = Math.round(Number(text.trim()) * 100);
    return bps >= 10 && bps <= 2000 ? bps : null;
  }

  function etaText(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return "now";
    const m = Math.ceil(seconds / 60);
    return m < 90 ? `about ${m} min` : `about ${Math.round(m / 60)} h`;
  }

  async function refresh({ full = false } = {}) {
    if (ui.loading) return;
    ui.loading = true;
    try {
      ui.status = await api("GET", "/api/maker/status");
      ui.unavailable = null;
      if (!ui.formLoaded && ui.status && ui.status.draft) {
        const d = ui.status.draft;
        ui.form = {
          network: d.network,
          assets: d.assets.slice(),
          budgetNoid: d.budgetNoid,
          perSwapCapNoid: d.perSwapCapNoid,
          spreadPct: (d.spreadBps / 100).toFixed(2),
          coldRecoveryAddress: d.coldRecoveryAddress,
          priceUrl: d.priceUrl || "",
        };
        ui.formLoaded = true;
        ui.formDirty = true; // the form's values changed: draw it again once
      }
      if (!ui.addresses) {
        try {
          ui.addresses = await api("GET", "/api/maker/addresses");
        } catch {
          ui.addresses = null;
        }
      }
    } catch (e) {
      ui.unavailable = e && e.status === 404 ? "Provide Liquidity is available in the No1d Swap desktop program only." : (e && e.message) || "not reachable";
    } finally {
      ui.loading = false;
      render({ full: full || ui.formDirty === true });
      ui.formDirty = false;
    }
  }

  async function act(fn, okText) {
    if (ui.busy) return;
    ui.busy = true;
    ui.notice = null;
    render({ full: false });
    try {
      const out = await fn();
      if (out && out.live === true) ui.editing = false;
      if (out && out.cancelled) ui.notice = { kind: "warn", text: "Cancelled in the confirmation window." };
      else if (okText) ui.notice = { kind: "ok", text: okText };
      if (ui.notice) ui.notice.at = Date.now();
      return out;
    } catch (e) {
      ui.notice = { kind: "bad", raw: (e && e.message) || "refused", at: Date.now() };
      return null;
    } finally {
      ui.busy = false;
      ui.addresses = null; // a check, a confirmation or a deposit can change them
      await refresh({ full: true });
    }
  }

  function draftFromForm() {
    const f = ui.form;
    const bps = pctToBps(f.spreadPct);
    return {
      side: "sell-noid",
      network: f.network,
      assets: f.assets.slice(),
      budgetNoid: String(f.budgetNoid).trim(),
      perSwapCapNoid: String(f.perSwapCapNoid).trim(),
      spreadBps: bps === null ? -1 : bps,
      coldRecoveryAddress: String(f.coldRecoveryAddress).trim(),
      priceUrl: String(f.priceUrl).trim(),
    };
  }

  const checkSettings = () =>
    act(async () => {
      const out = await api("POST", "/api/maker/draft", { draft: draftFromForm() });
      ui.check = out;
      ui.formLoaded = true;
      return out;
    }, null);

  /** An edit makes the last check stale: "Go live" goes away at once (the form itself is not redrawn). */
  function invalidateCheck() {
    ui.check = null;
    if (regions) fill(regions.actions, settingsActions());
  }

  const status = () => ui.status || {};

  const FALLBACK_NETWORKS = [
    { key: "mainnet", label: "Ethereum", code: "eth", mainnet: true, assets: ASSETS, available: true, nodes: true },
    { key: "sepolia", label: "Ethereum Sepolia", code: "eth", mainnet: false, assets: ASSETS, available: true, nodes: true },
  ];
  /** The networks the program offers, each with its assets and whether its nodes are set. */
  function networks() {
    const sc = status().scope;
    return sc && Array.isArray(sc.networks) && sc.networks.length ? sc.networks : FALLBACK_NETWORKS;
  }
  const networkOf = (key) => networks().find((n) => n.key === key) || null;
  /** "Ethereum", "Ethereum Sepolia (test coins)", "Base", "Arbitrum" ... for the sentences. */
  const networkWords = (key) => {
    const n = networkOf(key);
    if (!n) return "Ethereum";
    return n.mainnet ? n.label : `${n.label} (test coins)`;
  };
  /** The assets the network allows, in the panel's order. */
  const assetsOf = (key) => {
    const n = networkOf(key);
    return ASSETS.filter((a) => !n || !Array.isArray(n.assets) || n.assets.includes(a));
  };
  // clear-halt and mark-handled bind to the CONFIRMED settings (also while the engine only watches active swaps after a restart)
  const hash = () => status().liveHash || null;

  // ------------------------------------------------------------------------------------------------ rendering
  // v0.8.0 soak (D5): one status line in plain words, a 1-2-3 flow (your offer, funds, go live), and the engine's own codes folded away
  // under "Details". The safety statements stay: the fingerprint the confirmation window shows, the hard caps, the remote caps.

  const PAUSE_TEXT = {
    user: "you paused new offers",
    drain: "stopping after the active swaps",
    suspend: "the computer slept",
    locked: "the screen is locked",
    battery: "the computer is on battery: plug it in to offer again",
    unsafe_notice: "a signed security notice paused new swaps",
    resuming: "resuming",
    settings_changed: "your changes are not confirmed yet",
    relaunch: "the program restarted: go live again to offer",
  };

  // F5: a lag message about an Ethereum-type node (Ethereum, Base, Arbitrum), not the Parano1d one: swap-cli's own Ethereum lag phrases, the
  // executor's test (EVM_LAG_RE in maker-executor.js)
  const EVM_LAG_RE = /eth latest block time trails|ethereum node lags|stale \w+ finalized block timestamp|ethereum node: no head block time/i;
  const EVM_CHAIN_NAMES = { eth: "Ethereum", base: "Base", arbitrum: "Arbitrum" };
  /** The Ethereum-type chain the engine runs on (swap-cli calls every one "eth"): "Base", "Arbitrum" or "Ethereum". */
  function evmNameOf() {
    const s = status();
    const key = String((s.liveConfig && s.liveConfig.network) || (s.draft && s.draft.network) || "");
    if (/^base-/.test(key)) return "Base";
    if (/^arbitrum-/.test(key)) return "Arbitrum";
    return "Ethereum";
  }
  /** F5: the node a lag is about, from the engine's nodeLag (kind, chain) or else its words: { evm, name } (name: "NOID", "Ethereum", "Base", "Arbitrum"). */
  function lagNode(s) {
    const lag = s.nodeLag && typeof s.nodeLag === "object" ? s.nodeLag : null;
    const words = [lag && lag.reason, ...((s.waiting && s.waiting.reasons) || [])].filter((r) => LAG_RE.test(String(r || ""))).join("; ");
    const evm = lag && (lag.kind === "evm" || lag.kind === "noid") ? lag.kind === "evm" : EVM_LAG_RE.test(words);
    if (!evm) return { evm: false, name: "NOID" };
    const own = lag && Object.prototype.hasOwnProperty.call(EVM_CHAIN_NAMES, lag.chain) ? EVM_CHAIN_NAMES[lag.chain] : null;
    return { evm: true, name: own || evmNameOf() };
  }

  /** An engine reason (a code, a node or price message) in plain words. The raw text stays under Details. */
  function plainReason(raw) {
    const t = String(raw || "");
    const evmLag = EVM_LAG_RE.test(t);
    const rules = [
      [/NODE_LAG_PERSISTENT|lagged for too long/i, evmLag ? `the ${evmNameOf()} node stayed behind its chain for 30 minutes` : "a Parano1d node stayed behind the chain for 30 minutes"],
      [/kill[ _-]?switch/i, "the emergency stop is on"],
      [/SPREAD_INVERSION|crossed self-quotes/i, "two of your own prices crossed"],
      [/SIMULATED_QUOTES_IN_LIVE/i, "the price engine sent practice prices while live"],
      [/DOUBLE_FUND_BLOCKED|MISSING_HASHLOCK/i, "a swap was stopped before paying twice"],
      [/node lags|trails (?:the )?(?:wall )?clock|is not synced|tip skew|stale \w+ finalized block/i, evmLag ? `the ${evmNameOf()} node is behind its chain` : "a Parano1d node is behind the chain"],
      [/dual-RPC|eth_chainId|Ethereum node|eth latest block/i, "the Ethereum nodes did not answer or disagree"],
      [/ref(?:erence)? spread|max_ref_spread|spread .*(?:wide|exceeds|above)/i, "the NOID market is too thin right now (its buy and sell prices are far apart)"],
      [/flash-jump|price jump/i, "the NOID price moved too fast"],
      [/usdc_usd|usdt_usd|price|noidium|kraken|safetrade|SNAPSHOT_STALE|STALE_PRICE/i, "prices are not available right now"],
      [/relay/i, "the offer relays cannot be reached"],
      [/vault/i, "the liquidity vault could not be read"],
      [/CONSECUTIVE_ERRORS/i, "the same check failed several times"],
    ];
    for (const [re, text] of rules) if (re.test(t)) return text;
    return "a safety check failed";
  }

  const LAG_RE = /node lags|trails (?:the )?(?:wall )?clock|is not synced|tip skew|stale \w+ finalized block|NODE_LAG\b/i;
  /** F5: offers wait for a fresh block (the engine's node-lag wait, or the price engine paused on a lagging node); lagNode says whose. */
  const lagWait = (s) => !!(s.nodeLag || (s.waiting && [s.waiting.code, ...(s.waiting.reasons || [])].some((r) => LAG_RE.test(String(r || "")))));

  const pad2 = (n) => String(n).padStart(2, "0");
  /** A unix time (s) as the local HH:MM:SS (the engine's messages carry raw timestamps). */
  function clockOf(sec) {
    const d = new Date(sec * 1000);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  /**
   * An engine or program message made readable: { text, details }. text: one sentence in plain words; details: the technical lines, each once
   * (the engine joins reasons with "; " and repeats them; the program cuts a message at 200 characters, so a cut repeat is dropped too), without
   * the "swap-cli failed: error:" prefixes, a unix time shown as a clock time. The page shows text and folds the details away.
   */
  function errorView(raw) {
    const t = String(raw || "").replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();
    const details = [];
    for (let part of t.split(/;\s+|\s+\|\s+/)) {
      part = part.replace(/^(?:(?:swap-cli failed|error|Error)\s*:\s*)+/, "").replace(/\b1[6-9]\d{8}\b/g, (x) => clockOf(Number(x))).trim();
      if (!part) continue;
      const low = part.toLowerCase();
      if (details.some((d) => d.toLowerCase().startsWith(low) || d.toLowerCase() === low)) continue;
      for (let i = details.length - 1; i >= 0; i--) if (low.startsWith(details[i].toLowerCase())) details.splice(i, 1);
      details.push(part.length > 240 ? `${part.slice(0, 239)}…` : part);
    }
    const plain = plainReason(t);
    let text = `${cap1(plain)}.`;
    if (/^startup mm-vault sync failed/i.test(t)) text = `At start the liquidity vault could not be checked: ${plain}. The engine started with offers held and retries by itself.`;
    else if (LAG_RE.test(t)) text = `${cap1(plain)}. Offers wait for the next ${EVM_LAG_RE.test(t) ? evmNameOf() : "NOID"} block and come back by themselves.`;
    else if (/^ALERT\b/.test(t)) text = "A swap needs your attention: see Active swaps.";
    else if (plain === "a safety check failed") text = /refused|not allowed|forbidden|409|403/i.test(t) ? "The program refused this." : "Something went wrong. The details below say what failed.";
    return { text, details: details.length === 1 && details[0] === text ? [] : details };
  }

  /** A banner: the plain sentence, then (folded) the technical lines. */
  function messageBanner(kind, view, when) {
    return el(
      "div",
      { class: `lp-banner ${kind}`, role: kind === "bad" ? "alert" : "status" },
      el("p", { class: "lp-banner-text", text: when ? `${view.text} (${when})` : view.text }),
      view.details.length ? el("details", { class: "lp-tech" }, el("summary", { text: "Technical details" }), el("ul", {}, view.details.map((d) => el("li", { text: d })))) : null,
    );
  }

  /** The most telling reason (a code like SNAPSHOT_HALTED says less than the message beside it), in plain words. */
  function bestReason(list) {
    const xs = (list || []).filter((x) => typeof x === "string" && x);
    const msg = xs.find((x) => !/^[A-Z_]+$/.test(x));
    return plainReason(msg || xs[0] || "");
  }

  const cap1 = (t) => (t ? t[0].toUpperCase() + t.slice(1) : t);

  /** Where the person is: 1 Offer, 2 Fund, 3 Live (done / active / pending). */
  function stepper() {
    const s = status();
    const a = ui.addresses || {};
    const offerDone = !!(ui.check && ui.check.ok && ui.check.hash === s.configHash) || !!s.armed;
    const fundDone = !!a.vaultFunded;
    // stopped for safety: step 3 is not "done", it is the one that needs the person (a halted state, never a tick)
    const halted = !!s.halted;
    // live but not offering (draining, paused, waiting for a NOID block, starting): step 3 says so in the hero's own word, never a green tick beside it
    const paused = s.paused || [];
    const held = !halted && !!s.live && !s.recoveryOnly
      ? s.draining ? "Draining" : paused.includes("user") ? "Paused" : lagWait(s) ? "Waiting" : paused.length ? "Paused" : s.waiting ? "Waiting" : !s.quoting ? "Starting" : null
      : null;
    const liveDone = !!s.live && !halted && !held;
    const steps = [
      ["1", "Offer", offerDone],
      ["2", "Fund", fundDone],
      ["3", "Live", liveDone],
    ];
    const active = halted || held ? -1 : steps.findIndex(([, , d]) => !d);
    return el(
      "ol",
      { class: "lp-stepper", "aria-label": "Progress" },
      steps.map(([n, label, done], i) =>
        el(
          "li",
          { class: `lp-stepper-i ${halted && i === 2 ? "halted" : held && i === 2 ? "held" : done ? "done" : i === active ? "active" : "pending"}`, "aria-current": i === active || ((halted || held) && i === 2) ? "step" : null },
          el("span", { class: "lp-stepper-n", "aria-hidden": "true", text: halted && i === 2 ? "!" : held && i === 2 ? "…" : done ? "✓" : n }),
          el("span", { text: halted && i === 2 ? "Stopped" : held && i === 2 ? held : label }),
        ),
      ),
    );
  }

  function hero() {
    const s = status();
    const d = s.liveConfig || s.draft || null;
    const paused = s.paused || [];
    let tone = "off";
    let title = "Not running";
    let line = "Set your offer, add funds, then go live.";
    if (s.recoveryOnly) {
      tone = "warn";
      title = "Finishing active swaps";
      line = "The program restarted. It finishes the swaps already running; go live again to offer.";
    } else if (s.halted) {
      tone = "bad";
      title = "Stopped for safety";
      line = `${cap1(bestReason(s.haltReasons))}. Your offers were withdrawn; active swaps go on.`;
    } else if (s.live && s.draining) {
      tone = "warn";
      title = "Draining";
      line = `No new offers. It stops when the active swaps end (${etaText(s.drainEtaSeconds)}).`;
    } else if (s.live && paused.includes("user")) {
      tone = "warn";
      title = "Paused";
      line = `New offers held: ${paused.map((p) => PAUSE_TEXT[p] || p).join(", ")}. Active swaps go on.`;
    } else if (s.live && lagWait(s)) {
      // F5: a wait, not a halt: offers come back when a fresh block lands; only 30 minutes of unbroken lag stops the engine
      tone = "warn";
      const node = lagNode(s);
      title = `Waiting for the next ${node.name} block`;
      const since = s.nodeLag && Number.isSafeInteger(s.nodeLag.since) ? s.nodeLag.since : null;
      const mins = since !== null ? Math.max(1, Math.round((Date.now() / 1000 - since) / 60)) : null;
      line = node.evm
        ? `The newest ${node.name} block your ${node.name} node knows is too old${mins !== null ? ` (for ${mins} min now)` : ""}: the node is behind or out of sync. ` +
          "New offers wait and so do claims, which are tried again on every tick; active swaps are still watched. Offers come back by themselves when the node catches up. " +
          "If it lasts 30 minutes, the engine stops for safety and tells you."
        : `The newest NOID block your node knows is more than 5 minutes old${mins !== null ? ` (for ${mins} min now)` : ""}. ` +
          "Blocks come about every 30 seconds, but gaps of several minutes happen. Offers come back by themselves when a fresh block lands; active swaps are still watched. " +
          "If it lasts 30 minutes, the engine stops for safety and tells you.";
    } else if (s.live && paused.length) {
      tone = "warn";
      title = "Paused";
      line = `New offers held: ${paused.map((p) => PAUSE_TEXT[p] || p).join(", ")}.`;
    } else if (s.live && s.waiting) {
      tone = "warn";
      title = "Waiting";
      line = `${cap1(bestReason([s.waiting.code, ...(s.waiting.reasons || [])]))}. Your offers come back by themselves when it clears.`;
    } else if (s.live && s.quoting) {
      tone = "ok";
      title = "Live";
      line = d ? ["Selling ", coinWord("NOID"), " for ", coinList(d.assets || [], "and"), ` on ${networkWords(d.network)}.`] : "Your offers are on the board.";
    } else if (s.live) {
      tone = "warn";
      title = "Starting";
      line = "Checking the chain before offering.";
    }
    const ctl = [];
    // one set of buttons per state: no Pause or Resume while stopped for safety, finishing after a restart or draining (nothing new is offered then)
    if (s.engineRunning || s.armed) {
      const userPaused = paused.includes("user");
      if (!s.halted && !s.recoveryOnly && !s.draining) ctl.push(
        userPaused
          ? el("button", { type: "button", class: "btn sm lp-cta", disabled: ui.busy || s.unsafeNotice ? true : null, onclick: () => act(() => api("POST", "/api/maker/resume", {}), "New offers resumed."), text: "Resume new offers" })
          : el("button", { type: "button", class: "btn sm lp-outline", disabled: ui.busy ? true : null, onclick: () => act(() => api("POST", "/api/maker/pause", {}), "New offers paused. Active swaps go on."), text: "Pause new offers" }),
      );
      ctl.push(
        el("button", {
          type: "button",
          class: "btn ghost sm lp-subtle",
          disabled: ui.busy || s.draining ? true : null,
          title: "No new offers; the engine stops once the active swaps end",
          onclick: () =>
            act(async () => {
              const out = await api("POST", "/api/maker/drain", {});
              ui.notice = { kind: "ok", text: `Stopping: no new offers; the engine stops when the active swaps end (${etaText(out.drainEtaSeconds)}).` };
              return out;
            }, null),
          text: "Drain active swaps",
        }),
      );
    }
    const h = hash();
    if (s.halted && h) ctl.push(el("button", { type: "button", class: "btn sm lp-outline", disabled: ui.busy ? true : null, onclick: () => act(() => api("POST", "/api/maker/clear-halt", { hash: h }), "Halt cleared."), text: "Clear the halt…" }));
    return el(
      "section",
      { class: `lp-hero ${tone}`, "aria-live": "polite" },
      el(
        "div",
        { class: "lp-hero-main" },
        el("span", { class: "lp-dot", "aria-hidden": "true" }),
        el("div", { class: "lp-hero-text" }, el("div", { class: "lp-hero-title", text: title }), el("p", { class: "lp-hero-line" }, line)),
        stepper(),
      ),
      s.live && d
        ? el(
            "div",
            { class: "lp-stats" },
            tile("Open offers", String(Number.isSafeInteger(s.openQuotes) ? s.openQuotes : 0)),
            tile("Active swaps", String((s.activeSwaps || []).length)),
            tile("Per swap", [String(d.perSwapCapNoid), " ", coinWord("NOID")]),
            tile("Margin", `${((d.spreadBps || 0) / 100).toFixed(2)} %`),
            s.vault && Number.isSafeInteger(s.vault.blocksLeft) ? tile("Vault pays for", `${Math.max(0, Math.round((s.vault.blocksLeft * 30) / 86400))} days`) : null,
          )
        : null,
      ctl.length ? el("div", { class: "lp-row" }, ctl) : null,
      s.remote ? el("p", { class: "lp-note", text: `Remote nodes: at most ${s.remoteCaps ? s.remoteCaps.noid : "2,000 NOID"} per swap, one swap at a time.` }) : null,
    );
  }

  function banners() {
    const s = status();
    const out = [];
    // a notice that the engine has since overtaken (a halt cleared, then a new halt) is not shown beside it
    // the result of a click is news for a little while only (Sepolia soak: "Halt cleared." stayed beside a new halt): the status line says what holds now
    if (ui.notice && Number.isFinite(ui.notice.at) && Date.now() - ui.notice.at > (ui.notice.kind === "bad" ? NOTICE_BAD_MS : NOTICE_MS)) ui.notice = null;
    // a click's result is shown only while it is still true (never a green "Halt cleared." beside a new halt, nor "resumed" while still paused)
    if (ui.notice && ui.notice.text && !(NOTICE_HOLDS[ui.notice.text] && !NOTICE_HOLDS[ui.notice.text](s))) out.push(el("p", { class: `lp-banner ${ui.notice.kind}`, role: "status", text: ui.notice.text }));
    if (ui.notice && ui.notice.raw) out.push(messageBanner("bad", errorView(ui.notice.raw), null));
    if (s.unsafeNotice) out.push(el("p", { class: "lp-banner bad", text: "New swaps are paused in this version by a signed security notice. Active swaps go on." }));
    if (s.lastError) {
      const v = errorView(s.lastError);
      // the status line already says it (a halt or the NOID-block wait for the same reason): no second banner
      const said = (s.halted && plainReason(s.lastError) === bestReason(s.haltReasons)) || (lagWait(s) && LAG_RE.test(s.lastError));
      if (!said) out.push(messageBanner("warn", v, Number.isSafeInteger(s.lastErrorAt) ? `at ${clockOf(Math.floor(s.lastErrorAt / 1000)).slice(0, 5)}` : null));
    }
    if (s.editedWhileLive) out.push(el("p", { class: "lp-banner warn", text: "Your changes are not live yet: new offers are held until you check and confirm them. Active swaps keep the confirmed settings." }));
    return out;
  }

  /** Which click results are still true for a status (the others are dropped). */
  const NOTICE_HOLDS = {
    "Halt cleared.": (s) => !s.halted,
    "New offers resumed.": (s) => !(s.paused || []).includes("user"),
    "New offers paused. Active swaps go on.": (s) => (s.paused || []).includes("user"),
  };

  /** I4: what actually bounds a loss if malware runs as the same user on this computer. */
  const HARD_CAPS_TEXT =
    "These maker keys are separate from your manual swap keys (they are derived for the maker only and kept in their own folder). " +
    "Against malware running as your own user on this computer, the only hard caps are the on-chain vault's period budget and what you deposit to the hot wallets: deposit no more than you are ready to lose.";

  /** One address as a key-value row: what it is (and a status badge) on the left, the address and Copy on the right. */
  function addressRow(label, value, hint, coin, badge) {
    const text = Array.isArray(label) ? label.join("") : label;
    const shown = Array.isArray(label) ? [coinWord(label[0]), label[1]] : label;
    return el(
      "div",
      { class: `lp-kv${coin ? ` lp-kv-${coin}` : ""}` },
      el("div", { class: "lp-kv-k" }, coin === "noid" || coin === "vault" || coin === "cold" ? null : coinLogo(coin === "eth" ? "ETH" : "", 16), el("span", { class: "lp-addr-label" }, shown), badge ? el("span", { class: `lp-badge ${badge[0]}`, text: badge[1] }) : null),
      el(
        "div",
        { class: "lp-kv-v" },
        el("div", { class: "lp-addr-line" }, el("code", { class: "lp-addr-value", text: value || "…" }), value && typeof H.copyButton === "function" ? H.copyButton(value, text) : null),
        hint ? el("div", { class: "lp-muted lp-small", text: hint }) : null,
      ),
    );
  }

  function step(n, title, done, ...kids) {
    return el(
      "section",
      { class: `lp-step${done ? " done" : ""}`, "aria-labelledby": `lp-h-${n}` },
      el("h3", { id: `lp-h-${n}`, class: "lp-step-h" }, el("span", { class: "lp-step-n", "aria-hidden": "true", text: done ? "✓" : String(n) }), el("span", { text: title })),
      ...kids,
    );
  }

  function fundingCard() {
    const a = ui.addresses || {};
    const d = status().draft;
    const canFund = !!a.vaultRoot && !a.vaultFunded && !!a.hotWallet;
    const vaultLine = !a.vaultRoot
      ? "Made when you first go live."
      : a.vaultFunded
        ? "Funded. The vault, not the hot wallet, pays takers: at most your budget per period."
        : "Move the NOID from the hot wallet into the vault below. Never send to the vault address directly.";
    return step(
      2,
      "Add funds",
      !!a.vaultFunded,
      el("p", { class: "lp-muted", text: `Send the NOID you want to sell to the hot wallet, move it into the vault, and keep a little ETH for ${(networkOf(d && d.network) || { label: "Ethereum" }).label.replace(/ Sepolia$/, "")} fees.` }),
      el(
        "div",
        { class: "lp-kvcard" },
        addressRow(["NOID", " hot wallet"], a.hotWallet, a.hotWallet ? "Send the NOID to sell here first." : "Made by the first settings check.", "noid", a.hotWallet ? ["", "Send here"] : ["pending", "Not made yet"]),
        addressRow("Liquidity vault", a.vaultRoot, vaultLine, "vault", !a.vaultRoot ? ["pending", "Made at go live"] : a.vaultFunded ? ["ok", "Funded"] : ["warn", "Waiting for deposit"]),
      canFund
        ? el(
            "div",
            { class: "lp-row" },
            el(
              "label",
              { class: "lp-field lp-grow", for: "lp-fund-amount" },
              el("span", { text: "NOID to move into the vault" }),
              el("input", {
                id: "lp-fund-amount",
                type: "text",
                inputmode: "decimal",
                autocomplete: "off",
                value: ui.fundAmount,
                placeholder: d ? d.budgetNoid : "250",
                oninput: (e) => {
                  ui.fundAmount = e.target.value;
                },
              }),
            ),
            el("button", {
              type: "button",
              class: "btn lp-cta",
              disabled: ui.busy ? true : null,
              onclick: () => act(() => api("POST", "/api/maker/fund-vault", { amountNoid: String(ui.fundAmount).trim() }), "The vault deposit was sent. It counts once the Parano1d nodes see it."),
              text: "Fund the vault…",
            }),
          )
        : null,
        addressRow(["ETH", " fee address"], a.ethHotWallet, "Keep a little ETH here for claim and refund fees.", "eth", null),
        d && d.coldRecoveryAddress ? addressRow("Cold recovery", d.coldRecoveryAddress, "What the vault still holds at its end can only be swept back here.", "cold", null) : null,
        el("p", { class: "lp-kv-foot" }, "The only hard caps against malware running as your own user on this computer are the vault's period budget and what you deposit to the hot wallets: deposit no more than you are ready to lose."),
      ),
    );
  }

  /** The vault's height window and, once the engine is stopped with nothing active, "Start a new vault…". */
  function vaultWindowRow() {
    const st = status();
    const v = st.vault;
    if (!v) return null;
    const line = v.expired
      ? `The vault reached its recovery height ${v.recoverAt}: it no longer pays takers. Sweep what it holds with your cold wallet, then start a new vault.`
      : `The vault pays takers until height ${v.recoverAt}${v.blocksLeft !== null ? ` (about ${v.blocksLeft} blocks from now)` : ""}.${v.endsSoon ? " It ends soon: plan a new vault." : ""}`;
    const canRenew = !st.engineRunning && !st.live && (st.activeSwaps || []).length === 0;
    return el(
      "div",
      { class: "lp-vault-window", "aria-label": "Liquidity vault window" },
      el("p", { class: v.expired || v.endsSoon ? "lp-warn" : "lp-muted", text: line }),
      canRenew
        ? el("button", {
            type: "button",
            class: "btn ghost sm lp-outline",
            disabled: ui.busy ? true : null,
            onclick: () => act(() => api("POST", "/api/maker/renew-vault", {}), "The old vault was retired. Check the settings again to start a new one."),
            text: "Start a new vault…",
          })
        : el("p", { class: "lp-muted", text: "To start a new vault, drain active swaps first." }),
    );
  }

  function input(id, label, key, attrs = {}) {
    return el(
      "label",
      { class: `lp-field${attrs.wide ? " lp-wide" : ""}`, for: id },
      el("span", { text: label }),
      el(
        "span",
        { class: `lp-input${attrs.unit ? " has-unit" : ""}` },
        el("input", {
          id,
          type: "text",
          inputmode: attrs.inputmode || null,
          autocomplete: "off",
          spellcheck: "false",
          value: ui.form[key],
          placeholder: attrs.placeholder || null,
          oninput: (e) => {
            ui.form[key] = e.target.value;
            invalidateCheck();
          },
        }),
        attrs.unit ? el("span", { class: `lp-unit${attrs.unit === "NOID" ? " lp-c-noid" : ""}`, "aria-hidden": "true", text: attrs.unit }) : null,
      ),
      attrs.hint ? el("span", { class: "lp-hint", text: attrs.hint }) : null,
    );
  }

  /** Sepolia is offered when the test networks are shown (Settings, Advanced), or when the settings already use it. */
  function testNetworksShown() {
    const rel = typeof window !== "undefined" ? window.NoidRelease : null;
    return !(rel && rel.TEST_NETWORKS_HIDDEN === true) || (typeof window !== "undefined" && window.NoidShowTestNetworks === true);
  }

  function tile(label, value) {
    return el("div", { class: "lp-tile" }, el("div", { class: "lp-tile-k", text: label }), el("div", { class: "lp-tile-v" }, value));
  }

  function settingsCard() {
    const s = status();
    const allowed = assetsOf(ui.form.network);
    const chips = allowed.map((a) =>
      el(
        "label",
        { class: `lp-chip lp-chip-${a.toLowerCase()}${ui.form.assets.includes(a) ? " on" : ""}` },
        el("input", {
          type: "checkbox",
          checked: ui.form.assets.includes(a) ? true : null,
          onchange: (e) => {
            const set = new Set(ui.form.assets);
            if (e.target.checked) set.add(a);
            else set.delete(a);
            ui.form.assets = allowed.filter((x) => set.has(x));
            const chip = e.target.parentNode;
            if (chip && chip.classList) chip.classList.toggle("on", e.target.checked);
            invalidateCheck();
          },
        }),
        coinLogo(a),
        el("span", { text: a }),
        el("span", { class: "lp-chip-tick", "aria-hidden": "true", text: "✓" }),
      ),
    );
    // the networks are pills (nothing to type): each mainnet this version offers, and a test network when the test networks are shown (or
    // the settings already use it). One mainnet and no test network: a locked pill.
    const shown = networks().filter((n) => n.available !== false && (n.mainnet || testNetworksShown() || ui.form.network === n.key));
    const locked = shown.length < 2;
    const netPill = (n) =>
      el(
        "button",
        {
          type: "button",
          class: `lp-netpill${ui.form.network === n.key ? " on" : ""}`,
          "aria-pressed": ui.form.network === n.key ? "true" : "false",
          disabled: locked ? true : null,
          onclick: () => {
            if (ui.form.network === n.key) return;
            ui.form.network = n.key;
            const keep = assetsOf(n.key);
            ui.form.assets = ui.form.assets.filter((a) => keep.includes(a));
            if (!ui.form.assets.length) ui.form.assets = ["ETH"];
            invalidateCheck();
            render({ full: true });
          },
        },
        coinLogo("ETH", 16),
        el("span", { text: n.mainnet ? (locked && n.key === "mainnet" ? "Ethereum Mainnet" : n.label) : `${n.label.replace(/^Ethereum /, "")} (test)` }),
      );
    const chosen = networkOf(ui.form.network);
    const net = el(
      "div",
      { class: "lp-field-wrap" },
      el("div", { id: "lp-network", class: "lp-netpills", role: "group", "aria-label": "Network" }, shown.map(netPill)),
      chosen && chosen.nodes === false ? el("span", { class: "lp-hint", text: `No ${chosen.label} node is set: add one in Settings, Advanced.` }) : null,
    );
    const priceFold = el(
      "details",
      { class: "lp-fold", open: ui.form.priceUrl ? true : null },
      el("summary", { text: "Price source: built-in" }),
      el("p", { class: "lp-muted", text: "Leave empty for the built-in prices: NOID from SafeTrade, and ETH, USDC and USDT from Kraken. Fill it in only to use your own feed." }),
      input("lp-price", "Your own price feed (optional)", "priceUrl", { placeholder: "https://…", wide: true }),
    );
    const done = !!(ui.check && ui.check.ok && ui.check.hash === s.configHash) || !!s.armed;
    // live and not being edited: the offer is a summary, not a form
    if (s.armed && !s.editedWhileLive && ui.editing !== true) {
      const f = ui.form;
      return step(
        1,
        "Your offer",
        true,
        el(
          "div",
          { class: "lp-summary" },
          tile("Network", f.network === "mainnet" ? "Ethereum" : f.network === "sepolia" ? "Sepolia (test)" : networkWords(f.network)),
          tile("Paid in", el("span", { class: "lp-tile-coins" }, f.assets.map((a) => el("span", { class: "lp-tile-coin" }, coinLogo(a, 16), coinWord(a))))),
          tile("Per period", [String(f.budgetNoid), " ", coinWord("NOID")]),
          tile("Per swap", [String(f.perSwapCapNoid), " ", coinWord("NOID")]),
          tile("Margin", `${f.spreadPct} %`),
        ),
        el(
          "div",
          { class: "lp-row" },
          el("button", {
            type: "button",
            class: "btn ghost sm",
            onclick: () => {
              ui.editing = true;
              render({ full: true });
            },
            text: "Edit the offer",
          }),
          el("span", { class: "lp-muted lp-small", text: "Changes hold new offers until you confirm them." }),
        ),
      );
    }
    return step(
      1,
      "Your offer",
      done,
      el("p", { class: "lp-muted", text: "You sell NOID. Takers pay in the coins you pick, at the market price plus your margin." }),
      el(
        "div",
        { class: "lp-toprow" },
        el("div", { class: "lp-field" }, el("span", { text: "Network" }), net),
        el("div", { class: "lp-field" }, el("span", { text: "Get paid in" }), el("div", { class: "lp-chips" }, chips)),
      ),
      el(
        "div",
        { class: "lp-grid3" },
        input("lp-budget", "Period budget (~1 day)", "budgetNoid", { inputmode: "decimal", placeholder: "250", unit: "NOID" }),
        input("lp-cap", "Max per swap", "perSwapCapNoid", { inputmode: "decimal", placeholder: "25", unit: "NOID", hint: s.remote && s.remoteCaps ? `Up to ${s.remoteCaps.noid.replace(/ NOID$/, "")} with remote nodes` : null }),
        el(
          "div",
          { class: "lp-field-wrap" },
          input("lp-spread", "Margin above market", "spreadPct", { inputmode: "decimal", placeholder: "0.75", unit: "%" }),
          el(
            "div",
            { class: "lp-picks", role: "group", "aria-label": "Quick margins" },
            ["0.5", "0.75", "1", "1.5"].map((v) =>
              el("button", {
                type: "button",
                class: `lp-pick${Number(ui.form.spreadPct) === Number(v) ? " on" : ""}`,
                onclick: () => {
                  ui.form.spreadPct = Number(v).toFixed(2);
                  const box = byId("lp-spread");
                  if (box) box.value = ui.form.spreadPct;
                  invalidateCheck();
                  render({ full: true });
                },
                text: `${v}%`,
              }),
            ),
          ),
        ),
      ),
      input("lp-cold", "Your cold Parano1d address (what is left comes back here)", "coldRecoveryAddress", { placeholder: "o1…", wide: true }),
      priceFold,
      s.autoSecondNode
        ? el(
            "p",
            { class: "lp-infobar", role: "note" },
            el("span", { class: "lp-info-i", "aria-hidden": "true", text: "i" }),
            el("span", {}, "Dual-node check: your node + ", el("strong", { text: s.autoSecondNode }), " (the No1d public node; it sees this computer's IP address and which blocks are asked)."),
            el("span", { class: "lp-info-hint", text: "Change it in Settings" }),
          )
        : null,
      s.remote ? el("p", { class: "lp-note", text: "Remote nodes: a swap above the remote cap is never offered, whatever the per-swap cap says." }) : null,
      regions.actions,
    );
  }

  /** "~10 swaps max · ETH · +0.75%": what the form says, once its numbers read. */
  function summaryPill() {
    const f = ui.form;
    const budget = Number(String(f.budgetNoid).trim());
    const cap = Number(String(f.perSwapCapNoid).trim());
    const bps = pctToBps(String(f.spreadPct));
    if (!(budget > 0) || !(cap > 0) || cap > budget || bps === null || !f.assets.length) return null;
    return el("span", { class: "lp-sumpill", text: `~${Math.floor(budget / cap)} swaps max · ${f.assets.join(", ")} · +${(bps / 100).toFixed(2).replace(/0$/, "")}%` });
  }

  /** The check and Go live: redrawn on every poll (they follow the engine), unlike the inputs above them. */
  function settingsActions() {
    const s = status();
    const checked = ui.check && ui.check.ok && ui.check.hash === s.configHash;
    const errs = ui.check && !ui.check.ok ? ui.check.errors || [] : [];
    return [
      el(
        "div",
        { class: "lp-row" },
        el("button", { type: "button", class: checked ? "btn lp-outline" : "btn lp-cta", disabled: ui.busy ? true : null, onclick: () => checkSettings(), text: "Check settings" }),
        checked && !s.armed
          ? el("button", {
              type: "button",
              class: "btn lp-cta",
              disabled: ui.busy || s.unsafeNotice ? true : null,
              onclick: () => act(() => api("POST", "/api/maker/live", { hash: ui.check.hash }), "Live. The engine finishes any active swap first, then offers."),
              text: s.editedWhileLive ? "Confirm the changes…" : "Go live…",
            })
          : null,
        summaryPill(),
        ui.busy ? el("span", { class: "lp-muted", role: "status", text: "Working… (a check reads the nodes and prices: up to half a minute)" }) : null,
      ),
      errs.length
        ? el(
            "div",
            { class: "lp-banner bad", role: "alert" },
            el("p", { text: `Not ready: ${bestReason(errs)}.` }),
            el("details", { class: "lp-fold" }, el("summary", { text: "What the engine said" }), el("ul", { class: "lp-list" }, errs.map((e) => el("li", { text: e })))),
          )
        : null,
      checked ? el("p", { class: "lp-ok", text: "Ready. Go live opens the program's confirmation window." }) : null,
      checked ? el("p", { class: "lp-muted lp-small", text: `Settings fingerprint ${ui.check.hash.slice(0, 16)}: the confirmation window shows the same.` }) : null,
      s.armed && !checked ? el("p", { class: "lp-muted lp-small", text: "Changing anything here holds new offers until you confirm again." }) : null,
    ];
  }

  function swapsCard() {
    const s = status();
    const list = s.activeSwaps || [];
    const needs = s.needsYou || [];
    if (!list.length && !needs.length) return null;
    const h = hash();
    return el(
      "section",
      { class: "lp-card", "aria-labelledby": "lp-h-swaps" },
      el("h3", { id: "lp-h-swaps", text: `Active swaps (${list.length})` }),
      el(
        "ul",
        { class: "lp-list" },
        list.map((w) => el("li", {}, `${w.noid} NOID for ${w.asset}: ${w.phase} `, w.needs_you ? el("span", { class: "lp-pill bad", text: "needs you" }) : null, el("code", { class: "lp-id", text: w.swap_id.slice(0, 12) }))),
      ),
      needs.length ? el("h4", { text: "Needs you" }) : null,
      el(
        "ul",
        { class: "lp-list" },
        needs.map((n) =>
          el(
            "li",
            {},
            `${n.reason} `,
            el("code", { class: "lp-id", text: n.swap_id.slice(0, 12) }),
            n.parked && h
              ? el("button", {
                  type: "button",
                  class: "btn ghost sm",
                  disabled: ui.busy ? true : null,
                  onclick: () => act(() => api("POST", "/api/maker/ack", { swap: n.swap_id, hash: h }), "Marked as handled."),
                  text: "Mark handled…",
                })
              : null,
          ),
        ),
      ),
    );
  }

  /** The engine's own words, for whoever wants them: codes, restarts, the vault window, what bounds a loss. */
  function detailsBody() {
    const s = status();
    const rows = [];
    const add = (k, v) => {
      if (v !== null && v !== undefined && v !== "") rows.push(el("dt", { text: k }), el("dd", { text: String(v) }));
    };
    if (s.halted) add("Halt reasons", errorView((s.haltReasons || []).join("; ")).details.join("; "));
    if (s.waiting) add("Waiting on", errorView([s.waiting.code, ...(s.waiting.reasons || [])].join("; ")).details.join("; "));
    if (s.nodeLag) add(`${lagNode(s).name} node behind since`, `${clockOf(s.nodeLag.since)}${s.nodeLag.reason ? ` (${errorView(s.nodeLag.reason).details.join("; ")})` : ""}`);
    add("Prices", s.priceSource === "built-in" ? "built-in: SafeTrade NOID/USDT (via api.noidium.com) and Kraken" : s.priceSource);
    if (s.producerRestarts) add("Price engine restarts", `${s.producerRestarts}${s.producerLastExit ? ` (last: ${s.producerLastExit})` : ""}`);
    if (Number.isSafeInteger(s.openQuotes)) add("Open offers", s.openQuotes);
    if (s.draft && s.draft.coldRecoveryAddress) add("Cold recovery address", s.draft.coldRecoveryAddress);
    return [
      rows.length ? el("dl", { class: "lp-dl" }, rows) : null,
      vaultWindowRow(),
      s.budgetNote ? el("p", { class: "lp-note", text: s.budgetNote }) : null,
      el("p", { class: "lp-note lp-hard-caps", text: HARD_CAPS_TEXT }),
    ];
  }

  function goLiveStep() {
    const s = status();
    return step(
      3,
      "Go live",
      !!s.live,
      el("p", { class: "lp-muted", text: s.live ? "Live. Keep the program open, the computer awake and plugged in. Quitting asks first while a swap is active." : "Once the check in step 1 passes, Go live opens the program's own confirmation window. Then keep the program open, the computer awake and plugged in." }),
    );
  }

  const fill = (node, kids) => {
    node.textContent = "";
    for (const k of [kids].flat(Infinity)) if (k) node.appendChild(k);
  };

  function setExpanded() {
    for (const id of ["lp-toggle", "pg-lp-toggle"]) {
      const b = byId(id);
      if (b) b.setAttribute("aria-expanded", ui.open ? "true" : "false");
    }
  }

  const liveParts = () => [hero(), banners(), swapsCard()];

  /** `full`: build the whole panel (on opening and after an action); otherwise redraw the status parts and keep the form as typed. */
  function render({ full = true } = {}) {
    if (!rootEl) rootEl = byId("lp-root");
    if (!rootEl) return;
    rootEl.hidden = !ui.open;
    if (ui.open) rootEl.removeAttribute("hidden");
    else rootEl.setAttribute("hidden", "");
    setExpanded();
    if (!ui.open) {
      regions = null;
      return;
    }
    if (!full && regions && !ui.unavailable && rootEl.contains(regions.live)) {
      fill(regions.live, liveParts());
      fill(regions.actions, settingsActions());
      fill(regions.details, detailsBody()); // inside the same <details>: an open fold stays open
      return; // the form and the funding step change only after an action (a full redraw)
    }
    const head = el(
      "header",
      { class: "lp-head" },
      el("button", { type: "button", class: "pg-back", "aria-label": "Back to your swaps", onclick: () => close(), text: "← Your swaps" }),
      el("h2", { class: "lp-title" }, el("img", { class: "lp-mark", src: "/mark.svg", alt: "", width: "26", height: "26" }), el("span", { text: "Provide Liquidity" })),
      el("p", { class: "lp-sub" }, "Sell ", coinWord("NOID"), " on Ethereum, Base or Arbitrum for ", coinList(ASSETS), ", automatically, within the limits you set."),
    );
    rootEl.textContent = "";
    if (ui.unavailable) {
      regions = null;
      rootEl.appendChild(el("div", { class: "lp-shell" }, head, el("p", { class: "lp-banner warn", text: ui.unavailable })));
      return;
    }
    const detailsWasOpen = ui.detailsOpen === true;
    regions = { live: el("div", { class: "lp-live" }), actions: el("div", { class: "lp-actions" }), details: el("div", { class: "lp-details-body" }) };
    fill(regions.live, liveParts());
    fill(regions.actions, settingsActions());
    fill(regions.details, detailsBody());
    const fold = el("details", { class: "lp-fold lp-details", open: detailsWasOpen ? true : null, ontoggle: (e) => (ui.detailsOpen = !!(e.target && e.target.open)) }, el("summary", { text: "Details" }), regions.details);
    rootEl.appendChild(el("div", { class: "lp-shell" }, head, regions.live, el("div", { class: "lp-flow" }, settingsCard(), fundingCard(), goLiveStep()), fold));
  }

  function startPolling() {
    if (timer) return;
    timer = setInterval(() => {
      if (ui.open && (typeof document === "undefined" || !document.hidden) && !ui.busy) refresh();
    }, POLL_MS);
  }

  function stopPolling() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  async function open() {
    ui.open = true;
    render({ full: true });
    startPolling();
    await refresh({ full: true });
  }

  function close() {
    ui.open = false;
    stopPolling();
    render({ full: true });
  }

  function toggle() {
    return ui.open ? close() : open();
  }

  function init(helpers = {}) {
    H = helpers || {};
    rootEl = byId("lp-root");
    const btn = byId("lp-toggle");
    if (btn && !btn.dataset.lpWired) {
      btn.dataset.lpWired = "1";
      btn.addEventListener("click", () => toggle());
    }
  }

  const getState = () => ({ open: ui.open });

  window.NoidLiquidityPanel = { init, open, close, toggle, refresh, getState, _pctToBps: pctToBps, _etaText: etaText, _plainReason: plainReason, _errorView: errorView };
})();
