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
  const VAULT_WINDOW_OPTIONS = [1, 3, 7];
  let H = {};
  let rootEl = null;
  let timer = null;
  // the shell is built once per opening; a poll redraws the status parts only, never the settings form (no lost typing or focus)
  let regions = null; // { live, actions, funding, retired, details }
  let drawnSig = null; // what the drawn panel showed (liveSig): a poll that brings nothing new draws nothing, so hover and clicks are never cut
  let drawnFundingSig = null; // what Step 2 showed (fundingSig): redrawn on poll only when addresses/balances/draft recovery change, never clobbering lp-fund-amount while focused
  let drawnRetiredSig = null; // what the retired vaults card showed (retiredSig)

  const ui = {
    open: false,
    loading: false,
    busy: false,
    status: null,
    addresses: null,
    retiredVaults: [],
    retiredVaultsTruncated: false,
    pollFailures: 0,
    addressesFailures: 0,
    retiredVaultsFailures: 0,
    unavailable: null,
    notice: null,
    form: { network: "mainnet", assets: ["ETH"], budgetNoid: "", perSwapCapNoid: "", spreadPct: "0.75", coldRecoveryAddress: "", priceUrl: "", vaultWindowDays: 7 },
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
      else if (k === "dataset" && v && typeof v === "object") {
        if (node.dataset && typeof node.dataset === "object") Object.assign(node.dataset, v);
      } else if (k === "text") node.textContent = String(v);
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

  const API_TIMEOUT_MS = 15000;
  const API_CHECK_TIMEOUT_MS = 60000;
  const API_DIALOG_TIMEOUT_MS = 300000;
  const DIALOG_ENDPOINTS = new Set(["/api/maker/live", "/api/maker/fund-vault", "/api/maker/clear-halt", "/api/maker/ack", "/api/maker/renew-vault", "/api/maker/recover-retired-vault", "/api/maker/sync-retired-vault"]);

  async function api(method, url, body) {
    const headers = {};
    const token = getToken();
    if (token) headers["x-swap-token"] = token;
    const timeoutMs = method === "POST" && DIALOG_ENDPOINTS.has(url) ? API_DIALOG_TIMEOUT_MS : url === "/api/maker/draft" ? API_CHECK_TIMEOUT_MS : API_TIMEOUT_MS;
    const ctrl = typeof AbortController === "function" ? new AbortController() : null;
    const init = { method, cache: "no-store", headers, ...(ctrl ? { signal: ctrl.signal } : {}) };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const abortTimer = ctrl && typeof setTimeout === "function" ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    let resp;
    try {
      resp = await fetch(url, init);
    } catch (e) {
      if (ctrl && ctrl.signal && ctrl.signal.aborted) {
        const err = new Error("Request timed out.");
        err.status = 0;
        throw err;
      }
      throw e;
    } finally {
      if (abortTimer !== null && typeof clearTimeout === "function") clearTimeout(abortTimer);
    }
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

  function normalizeVaultWindowDays(v) {
    const n = Number(v);
    return VAULT_WINDOW_OPTIONS.includes(n) ? n : 7;
  }

  function vaultDurationLabel(days) {
    const n = normalizeVaultWindowDays(days);
    return n === 1 ? "1 day" : `${n} days`;
  }

  function approxDaysOrHours(blocksLeft) {
    if (!Number.isFinite(blocksLeft) || blocksLeft <= 0) return "< 1 min";
    const secs = blocksLeft * 30;
    if (secs < 3600) return `${Math.max(1, Math.round(secs / 60))} min`;
    if (secs < 86400) {
      const h = Math.max(1, Math.round(secs / 3600));
      return `${h} h`;
    }
    const d = Math.round((secs / 86400) * 10) / 10;
    if (d === 1) return "1 day";
    return `${Number.isInteger(d) ? d : d.toFixed(1)} days`;
  }

  function shortStr(s) {
    if (typeof s !== "string") return "";
    if (s.length <= 20) return s;
    return `${s.slice(0, 10)}…${s.slice(-8)}`;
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
      const statusP = api("GET", "/api/maker/status");
      const addrP = api("GET", "/api/maker/addresses").then(
        (v) => ({ ok: true, v }),
        (e) => ({ ok: false, e }),
      );
      const retiredP = api("GET", "/api/maker/retired-vaults").then(
        (v) => ({ ok: true, v }),
        (e) => ({ ok: false, e }),
      );
      const [st, addrRes, retiredRes] = await Promise.all([statusP, addrP, retiredP]);
      ui.status = st;
      ui.pollFailures = 0;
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
          vaultWindowDays: normalizeVaultWindowDays(d.vaultWindowDays),
        };
        ui.formLoaded = true;
        ui.formDirty = true; // the form's values changed: draw it again once
      }
      if (addrRes && addrRes.ok && addrRes.v) {
        ui.addressesFailures = 0;
        ui.addresses = addrRes.v;
      } else {
        ui.addressesFailures = (ui.addressesFailures || 0) + 1;
        if (ui.addressesFailures >= 3 && ui.addresses) {
          ui.addresses = {
            ...ui.addresses,
            hotWalletBalanceNoid: null,
            ethHotBalanceEth: null,
            vaultBalanceNoid: null,
          };
        } else if (!ui.addresses) {
          ui.addresses = null;
        }
      }
      if (retiredRes && retiredRes.ok && retiredRes.v && Array.isArray(retiredRes.v.vaults)) {
        ui.retiredVaultsFailures = 0;
        ui.retiredVaults = retiredRes.v.vaults;
        ui.retiredVaultsTruncated = retiredRes.v.truncated === true;
      } else if (retiredRes && !retiredRes.ok) {
        const rCode = retiredRes.e && typeof retiredRes.e.status === "number" ? retiredRes.e.status : 0;
        if (rCode !== 404 || (ui.retiredVaults && ui.retiredVaults.length > 0)) {
          ui.retiredVaultsFailures = (ui.retiredVaultsFailures || 0) + 1;
        }
      }
    } catch (e) {
      const stCode = e && typeof e.status === "number" ? e.status : 0;
      const transient = !stCode || (e && e.name === "AbortError") || stCode === 502 || stCode === 503 || stCode === 504;
      if (!transient || !ui.status) {
        ui.unavailable =
          stCode === 404
            ? "Provide Liquidity is available in the No1d Swap desktop program only."
            : stCode === 401 || stCode === 403
              ? (e && e.message) || `Session rejected (HTTP ${stCode}). Reopen the program window.`
              : (e && e.message) || (stCode ? `Liquidity engine error (HTTP ${stCode}).` : "not reachable");
      } else {
        ui.pollFailures = (ui.pollFailures || 0) + 1;
      }
    } finally {
      ui.loading = false;
      const fullDraw = full || ui.formDirty === true;
      const sig = liveSig();
      // the 5 s poll: the same status, notice, check and busy state as on screen draws nothing (a redraw would wipe the hover and a click under way)
      const same = !fullDraw && sig !== null && sig === drawnSig && regions && rootEl && rootEl.contains(regions.live);
      if (!same) render({ full: fullDraw });
      ui.formDirty = false;
    }
  }

  /** What Step 2 (Add funds) shows, as one string: redraws only when addresses, live balances, deposit status or recovery details actually change. */
  function fundingSig() {
    try {
      const d = status().draft;
      return JSON.stringify([ui.addresses, ui.addressesFailures >= 3, d ? d.network : null, d ? d.coldRecoveryAddress : null, ui.busy]);
    } catch {
      return null;
    }
  }

  /** What the retired vaults card shows, as one string. */
  function retiredSig() {
    try {
      const r = ui.recover;
      return JSON.stringify([ui.retiredVaults, ui.retiredVaultsTruncated === true, ui.retiredVaultsFailures >= 3, ui.busy, r ? [r.filename, r.action || "recover", r.busy, r.error, r.result] : null]);
    } catch {
      return null;
    }
  }

  /** What the status parts show, as one string: the status, busy, the notice (and whether it has run out), the check, poll connectivity, retired vaults and the minute of a node-lag wait. */
  function liveSig() {
    try {
      const s = ui.status;
      const n = ui.notice;
      const r = ui.recover;
      const noticeOver = !!(n && Number.isFinite(n.at) && Date.now() - n.at > (n.kind === "bad" ? NOTICE_BAD_MS : NOTICE_MS));
      const lagMinute = s && s.nodeLag && Number.isSafeInteger(s.nodeLag.since) ? Math.floor(Date.now() / 60000) : null;
      const pollTier = ui.pollFailures >= 6 ? 2 : ui.pollFailures >= 3 ? 1 : 0;
      return JSON.stringify([s, ui.busy, n, noticeOver, ui.check, ui.unavailable, ui.addresses, ui.addressesFailures >= 3, ui.retiredVaults, ui.retiredVaultsFailures >= 3, pollTier, ui.editing === true, lagMinute, r ? [r.filename, r.busy, r.error, r.result] : null]);
    } catch {
      return null;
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
      vaultWindowDays: normalizeVaultWindowDays(f.vaultWindowDays),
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
      [/INSUFFICIENT_CLAIM_GAS|insufficient.*gas/i, "Not enough ETH in your fee wallet to cover claim gas — top up your ETH fee address."],
      [/COLD_RECOVERY_REQUIRED/i, "A swap needs manual cold-wallet recovery — see Details and mark handled once complete."],
      [/NODE_LAG_PERSISTENT|lagged for too long/i, evmLag ? `the ${evmNameOf()} node stayed behind its chain for 30 minutes` : "a Parano1d node stayed behind the chain for 30 minutes"],
      [/kill[ _-]?switch/i, "the emergency stop is on"],
      [/SPREAD_INVERSION|crossed self-quotes/i, "two of your own prices crossed"],
      [/SIMULATED_QUOTES_IN_LIVE/i, "the price engine sent practice prices while live"],
      [/DOUBLE_FUND_BLOCKED|MISSING_HASHLOCK/i, "a swap was stopped before paying twice"],
      [/node lags|trails (?:the )?(?:wall )?clock|is not synced|tip skew|stale \w+ finalized block/i, evmLag ? `the ${evmNameOf()} node is behind its chain` : "a Parano1d node is behind the chain"],
      [/dual-RPC|eth_chainId|Ethereum node|eth latest block/i, `the ${evmNameOf()} nodes did not answer or disagree`],
      [/ref(?:erence)? spread|max_ref_spread|spread .*(?:wide|exceeds|above)/i, "the NOID market is too thin right now (its buy and sell prices are far apart)"],
      [/flash-jump|price jump/i, "the NOID price moved too fast"],
      [/usdc_usd|usdt_usd|price|noidium|kraken|safetrade|SNAPSHOT_STALE|STALE_PRICE/i, "prices are not available right now"],
      [/relay/i, "the offer relays cannot be reached"],
      [/already funded|refusing duplicate funding/i, "the liquidity vault is already funded"],
      [/does not match vault cold recovery_key|recovery_recipient.*recovery_key/i, "the swap's refund address does not match the vault's cold recovery address"],
      [/does not match vault params\.spending_key/i, "the hot spending wallet does not match the vault"],
      [/exceeds remaining period budget|period budget/i, "the vault's period budget is used up for now"],
      [/vault\b.*\bis already closed|is in (?:cold )?recovery phase|has already reached recover_at/i, "the liquidity vault is closed or past its recovery height"],
      [/epoch rotation guard|h-guard|owner-authorization version boundary/i, "funding is waiting for the next Parano1d epoch boundary"],
      [/refusing (?:late|expired) htlc funding|refusing to fund expired htlc/i, "the funding window for this swap has closed"],
      [/vault permanently refused/i, "the liquidity vault permanently refused funding for this swap"],
      [/vault/i, "the liquidity vault could not be read"],
      [/^parked$/i, "this swap is parked and needs your review"],
      [/^needs a decision$/i, "this swap needs your decision"],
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

  function etApi() {
    return typeof window !== "undefined" && window.NoidErrorTranslate && typeof window.NoidErrorTranslate.translate === "function"
      ? window.NoidErrorTranslate
      : null;
  }

  const CRITICAL_ET_CATEGORIES = new Set([
    "secret_public_reverted",
    "may_have_sent",
    "engine_alert",
    "engine_anomaly",
    "engine_alarm",
    "held_intent",
    "node_lag_persistent",
    "opening_mismatch",
    "hashlock_mismatch",
    "chain_mismatch",
    "many_instances",
    "many_locks",
    "file_behind_chain",
    "deadline_passed",
    "permanent_refusal",
    "tick_unreadable",
    "production_readonly",
    "chain_event",
    "loop_stopped",
  ]);

  /**
   * An engine or program message made readable: { text, details, guidance, autoRetry, retryLabel, failClosed, tone, category, translated }.
   * text: one sentence in plain words; details: deduplicated technical lines (unix times shown as clock times).
   */
  function errorView(raw, opts = {}) {
    const t = String(raw || "").replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();
    const et = etApi();
    const details = [];
    for (let part of t.split(/;\s+|\s+\|\s+/)) {
      part = part.replace(/^(?:(?:swap-cli failed|error|Error)\s*:\s*)+/, "").replace(/\b1[6-9]\d{8}\b/g, (x) => clockOf(Number(x))).trim();
      if (et && typeof et.sanitizeErrorText === "function") part = et.sanitizeErrorText(part);
      if (!part) continue;
      const low = part.toLowerCase();
      if (details.some((d) => d.toLowerCase().startsWith(low) || d.toLowerCase() === low)) continue;
      for (let i = details.length - 1; i >= 0; i--) if (low.startsWith(details[i].toLowerCase())) details.splice(i, 1);
      details.push(part.length > 240 ? `${part.slice(0, 239)}…` : part);
    }
    const plain = plainReason(t);
    let text = `${cap1(plain)}${/[.!?]$/.test(plain) ? "" : "."}`;
    if (/^startup mm-vault sync failed/i.test(t)) text = `At start the liquidity vault could not be checked: ${plain}. The engine started with offers held and retries by itself.`;
    else if (LAG_RE.test(t)) text = `${cap1(plain)}. Offers wait for the next ${EVM_LAG_RE.test(t) ? evmNameOf() : "NOID"} block and come back by themselves.`;
    else if (/^ALERT\b/.test(t)) text = "A swap needs your attention: see Active swaps.";
    else if (plain === "a safety check failed") text = /refused|not allowed|forbidden|409|403/i.test(t) ? "The program refused this." : "Something went wrong. The details below say what failed.";

    const tr = et ? et.translate(t, opts) : null;
    const critical = Boolean(tr && tr.failClosed === true && CRITICAL_ET_CATEGORIES.has(tr.category));
    const useEt = Boolean(tr && (critical || (plain === "a safety check failed" && tr.category && tr.category !== "unknown")));
    if (useEt && tr.summary) text = tr.summary;
    const ctx = opts && opts.context && typeof opts.context === "object" ? opts.context : {};
    const noAutoRetry = Boolean(ctx.halted || ctx.oneShot);
    const failClosed = Boolean(tr && tr.failClosed);
    const autoRetry = failClosed || noAutoRetry ? false : Boolean(tr && tr.autoRetry);
    return {
      text,
      details: !useEt && details.length === 1 && details[0] === text ? [] : details,
      guidance: useEt && tr.guidance ? tr.guidance : null,
      autoRetry,
      retryLabel: autoRetry && tr && tr.retryLabel ? tr.retryLabel : null,
      failClosed,
      tone: tr && tr.tone ? tr.tone : "warn",
      category: tr && tr.category ? tr.category : "unknown",
      translated: useEt,
    };
  }

  /** A banner: the plain sentence, then (folded) the technical lines. */
  function messageBanner(kind, view, when) {
    return el(
      "div",
      { class: `lp-banner ${kind}`, role: kind === "bad" ? "alert" : "status" },
      el(
        "p",
        { class: "lp-banner-text" },
        when ? `${view.text} (${when})` : view.text,
        view.translated && view.autoRetry && view.retryLabel ? " " : null,
        view.translated && view.autoRetry && view.retryLabel ? el("span", { class: "lp-pill warn", text: view.retryLabel }) : null,
      ),
      view.translated && view.guidance ? el("p", { class: "lp-muted lp-small lp-banner-guidance", text: view.guidance }) : null,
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
  const isLowClaimGas = (s) =>
    !!s && !s.halted && (s.lastErrorCode === "INSUFFICIENT_CLAIM_GAS" || /INSUFFICIENT_CLAIM_GAS|insufficient.*claim.*gas/i.test(String(s.lastError || "")));

  /** Where the person is: 1 Offer, 2 Fund, 3 Live (done / active / pending). */
  function stepper() {
    const s = status();
    const a = ui.addresses || {};
    const offerDone = !!(ui.check && ui.check.ok && ui.check.hash === s.configHash) || !!s.armed;
    const fundDone = !!a.vaultFunded;
    // stopped for safety: step 3 is not "done", it is the one that needs the person (a halted state, never a tick)
    const halted = !!s.halted;
    // live but not offering (draining, paused, waiting for a NOID block, low gas, starting): step 3 says so in the hero's own word, never a green tick beside it
    const paused = s.paused || [];
    const held = !halted && !!s.live && !s.recoveryOnly
      ? s.draining ? "Draining" : paused.includes("user") ? "Paused" : lagWait(s) ? "Waiting" : paused.length ? "Paused" : s.waiting ? "Waiting" : isLowClaimGas(s) ? "Low gas" : !s.quoting ? "Starting" : null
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
    const activeList = s.activeSwaps || [];
    const waitCode = s.waiting && s.waiting.code ? String(s.waiting.code) : null;
    const nowMs = Date.now();
    if (s.live && s.waiting && !s.halted) {
      if (!ui._waitFirstAt || ui._waitCode !== waitCode) {
        ui._waitFirstAt = nowMs;
        ui._waitCode = waitCode;
      }
    } else {
      ui._waitFirstAt = 0;
      ui._waitCode = null;
    }
    const showTransientWait = Boolean(s.live && s.waiting && ui._waitFirstAt > 0 && nowMs - ui._waitFirstAt >= 25_000);
    let heroRetryPill = null;
    if (ui.pollFailures >= 6) {
      tone = "bad";
      title = "Lost connection to maker engine";
      line = "The local maker engine has not answered recent polls — displayed status may be stale.";
    } else if (s.halted) {
      tone = "bad";
      title = "Stopped for safety";
      const rawHalt = (s.haltReasons || []).filter((x) => typeof x === "string" && x.trim());
      const ev = errorView(rawHalt.join("; "), { context: { halted: true } });
      const mapped = bestReason(rawHalt);
      const firstClean = ev.details.find((x) => !/^[A-Z0-9_]+$/.test(x.trim())) || ev.details[0] || "";
      const why = mapped !== "a safety check failed"
        ? cap1(mapped)
        : ev.translated
          ? ev.text
          : firstClean
            ? cap1(firstClean.slice(0, 180))
            : cap1(mapped);
      const withdrawnNote = "Your offers were withdrawn; active swaps go on.";
      line = ev.translated && ev.guidance
        ? `${why}${/[.!?]$/.test(why) ? "" : "."} ${withdrawnNote} ${ev.guidance}`
        : `${why}${/[.!?]$/.test(why) ? "" : "."} ${withdrawnNote}`;
    } else if (ui.pollFailures >= 3) {
      tone = "warn";
      title = "Connection interrupted";
      line = "Reconnecting to the local maker engine — displayed status may be stale.";
    } else if (s.recoveryOnly) {
      tone = "warn";
      title = "Finishing active swaps";
      line = "The program restarted. It finishes the swaps already running; go live again to offer.";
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
    } else if (s.live && activeList.length > 0 && !s.halted) {
      tone = "ok";
      title = activeList.length === 1 ? "Swap in progress" : `${activeList.length} swaps in progress`;
      line = d ? ["Settling automatically on ", networkWords(d.network), ". Keep the program open until done."] : "Settling active swap automatically.";
    } else if (s.live && showTransientWait) {
      tone = "warn";
      title = "Waiting";
      const rawWait = [s.waiting.code, ...(s.waiting.reasons || [])].filter((x) => typeof x === "string" && x.trim());
      const mappedWait = bestReason(rawWait);
      const waitEv = mappedWait === "a safety check failed" ? errorView(rawWait.join("; ")) : null;
      const why = waitEv && waitEv.translated ? waitEv.text : cap1(mappedWait);
      line = `${why}${/[.!?]$/.test(why) ? "" : "."} Your offers come back by themselves when it clears.`;
      if (waitEv && waitEv.translated && waitEv.autoRetry && waitEv.retryLabel) heroRetryPill = waitEv.retryLabel;
    } else if (s.live && isLowClaimGas(s)) {
      tone = "warn";
      title = "Low ETH gas";
      line = "Top up your ETH fee address so new swaps can be accepted.";
    } else if (s.live && (s.quoting || (s.waiting && !showTransientWait))) {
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
        el(
          "div",
          { class: "lp-hero-text" },
          el("div", { class: "lp-hero-title", text: title }, heroRetryPill ? " " : null, heroRetryPill ? el("span", { class: "lp-pill warn", text: heroRetryPill }) : null),
          el("p", { class: "lp-hero-line" }, line),
        ),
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
            s.vault && Number.isSafeInteger(s.vault.blocksLeft)
              ? (() => {
                  const days = Math.max(0, Math.round((s.vault.blocksLeft * 30) / 86400));
                  return tile("Vault pays for", `${days} ${days === 1 ? "day" : "days"}`);
                })()
              : null,
          )
        : null,
      ctl.length ? el("div", { class: "lp-row" }, ctl) : null,
      s.halted && Array.isArray(s.haltReasons) && s.haltReasons.length > 0
        ? (() => {
            const ev = errorView(s.haltReasons.join("; "));
            return ev.details.length
              ? el(
                  "details",
                  { class: "lp-tech lp-hero-tech" },
                  el("summary", { text: "Why it stopped" }),
                  el("ul", {}, ev.details.slice(0, 4).map((r) => el("li", { text: r }))),
                )
              : null;
          })()
        : null,
      (() => {
        const a = ui.addresses || {};
        const bal = a.vaultBalanceMicro !== null && a.vaultBalanceMicro !== undefined && /^\d+$/.test(String(a.vaultBalanceMicro)) ? BigInt(a.vaultBalanceMicro) : null;
        if (s.live && !s.halted && (s.openQuotes || 0) === 0 && activeList.length === 0 && a.vaultFunded && bal !== null && bal < 6_050_000n) {
          const until = s.vault && Number.isSafeInteger(s.vault.recoverAt) ? ` at block ${s.vault.recoverAt}` : " when the vault ends";
          return el("p", {
            class: "lp-note lp-vault-soldout",
            role: "status",
            text: `Vault sold out — remaining ${a.vaultBalanceNoid || "NOID"} NOID unlocks to your return address${until}. Drain and start a new vault to keep offering.`,
          });
        }
        return null;
      })(),
      s.remote ? el("p", { class: "lp-note", text: `Remote nodes: at most ${s.remoteCaps ? s.remoteCaps.noid : "2,000 NOID"} per swap, one swap at a time.` }) : null,
    );
  }

  const canRenewVault = (s) => !s.engineRunning && !s.live && (s.activeSwaps || []).length === 0;

  function renewVaultButton(extraClass = "") {
    return el("button", {
      type: "button",
      class: `btn ghost sm lp-outline${extraClass ? ` ${extraClass}` : ""}`,
      disabled: ui.busy ? true : null,
      onclick: () => act(() => api("POST", "/api/maker/renew-vault", {}), "The old vault was retired. Check the settings again to start a new one."),
      text: "Start a new vault…",
    });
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
    if (ui.pollFailures >= 6) out.push(el("p", { class: "lp-banner bad", role: "alert", text: "Lost connection to local maker engine — displayed status may be stale." }));
    else if (ui.pollFailures >= 3) out.push(el("p", { class: "lp-banner warn", role: "status", text: "Reconnecting to local maker engine…" }));
    if (s.vault && s.vault.expired) {
      out.push(
        el(
          "div",
          { class: "lp-banner bad lp-banner-action", role: "alert" },
          el("p", { class: "lp-banner-text", text: "Your vault reached its recovery height — it no longer pays takers. Sweep remaining funds with your cold wallet and start a new vault." }),
          canRenewVault(s) ? renewVaultButton("lp-banner-btn") : null,
        ),
      );
    } else if (s.vault && !s.vault.expired && s.vault.pastPeriodBoundary) {
      out.push(
        el(
          "div",
          { class: "lp-banner warn lp-banner-action", role: "status" },
          el("p", { class: "lp-banner-text", text: "This vault passed a 24 h period boundary (1-block reset window on Parano1d). Drain active swaps and start a new single-period vault." }),
          canRenewVault(s) ? renewVaultButton("lp-banner-btn") : null,
        ),
      );
    }
    if (s.unsafeNotice) out.push(el("p", { class: "lp-banner bad", text: "New swaps are paused in this version by a signed security notice. Active swaps go on." }));
    if (s.lastError) {
      const v = errorView(s.lastError);
      // the status line already says it (a halt or the NOID-block wait for the same reason): no second banner
      const lastPlain = plainReason(s.lastError);
      const haltPlain = bestReason(s.haltReasons);
      const sameHalt = lastPlain !== "a safety check failed"
        ? lastPlain === haltPlain
        : v.text === errorView((s.haltReasons || []).join("; ")).text;
      const said = (s.halted && sameHalt) || (lagWait(s) && LAG_RE.test(s.lastError));
      const bannerKind = v.failClosed && v.tone === "danger" ? "bad" : "warn";
      if (!said) out.push(messageBanner(bannerKind, v, Number.isSafeInteger(s.lastErrorAt) ? `at ${clockOf(Math.floor(s.lastErrorAt / 1000)).slice(0, 5)}` : null));
    } else if (isLowClaimGas(s)) {
      out.push(el("p", { class: "lp-banner warn", role: "status", text: plainReason("INSUFFICIENT_CLAIM_GAS") }));
    }
    if (ui.retiredVaultsFailures >= 3 && !(ui.retiredVaults && ui.retiredVaults.length)) {
      out.push(el("p", { class: "lp-banner warn", role: "status", text: "Retired vault balances could not be refreshed — displayed balances may be stale." }));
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

  function balancePill(amount, asset, coin) {
    if (amount === null || amount === undefined || amount === "") return null;
    return el("span", { class: `lp-bal-pill lp-bal-${coin}` }, el("span", { class: "lp-bal-num", text: String(amount) }), " ", el("span", { class: `lp-bal-unit lp-c-${coin}`, text: asset }));
  }

  /** CSP-safe inline SVG QR card via window.No1dQr.renderSvgElement (address-only). No-ops cleanly when unavailable. */
  function fundingQrCard(coin, address) {
    const raw = typeof address === "string" ? address.trim() : "";
    if (!raw) return null;
    if (typeof window === "undefined" || !window.No1dQr || typeof window.No1dQr.renderSvgElement !== "function") return null;
    if (typeof document === "undefined" || !document) return null;
    let svg = null;
    try {
      svg = window.No1dQr.renderSvgElement(document, raw, { label: `${String(coin || "").toUpperCase()} deposit address QR` });
    } catch {
      return null;
    }
    if (!svg) return null;
    const coinLow = String(coin || "").toLowerCase();
    return el(
      "div",
      {
        class: "deposit-qr lp-deposit-qr",
        dataset: { qrCoin: coinLow, qrAddr: raw },
        "data-qr-coin": coinLow,
        "data-qr-addr": raw,
      },
      el("div", { class: "deposit-qr-svg" }, svg),
      el(
        "div",
        { class: "deposit-qr-meta" },
        el("span", { class: "deposit-qr-title", text: "Scan from mobile wallet" }),
        el("span", { class: "deposit-qr-note", text: "QR encodes address only — enter exact amount in your wallet" }),
      ),
    );
  }

  /** One address as a key-value row: what it is (badge + live balance) on the left, the address and clean Copy button on the right. */
  function addressRow(label, value, hint, coin, badge, balance = null, opts = {}) {
    const text = Array.isArray(label) ? label.join("") : label;
    const shown = Array.isArray(label) ? [coinWord(label[0]), label[1]] : label;
    const addrCls = `lp-addr-value${coin ? ` lp-addr-val-${coin}` : ""}`;
    return el(
      "div",
      { class: `lp-kv${coin ? ` lp-kv-${coin}` : ""}${opts.dim ? " lp-kv-dim" : ""}` },
      el(
        "div",
        { class: "lp-kv-k" },
        el(
          "div",
          { class: "lp-kv-title" },
          coin === "eth" ? coinLogo("ETH", 16) : null,
          el("span", { class: "lp-addr-label" }, shown),
        ),
        el(
          "div",
          { class: "lp-kv-meta" },
          badge ? el("span", { class: `lp-badge ${badge[0]}`, text: badge[1] }) : null,
          balance,
        ),
      ),
      el(
        "div",
        { class: "lp-kv-v" },
        el(
          "div",
          { class: "lp-addr-line" },
          el("code", { class: addrCls, text: value || "…" }),
          value && typeof H.copyButton === "function" ? H.copyButton(value, text, "Copy", { icon: true }) : null,
        ),
        hint ? el("div", { class: opts.warnHint ? "lp-kv-warn-hint lp-small" : "lp-muted lp-small", text: hint }) : null,
        opts.qr === true ? fundingQrCard(coin, value) : null,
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
    const fundInFlight = !!(a.vaultFundPending || a.vaultFundSeen);
    const canFund = !!a.vaultRoot && !a.vaultFunded && !!a.hotWallet;
    const vaultBadge = !a.vaultRoot
      ? ["pending", "Made at go live"]
      : a.vaultFunded
        ? ["ok", "Funded"]
        : a.vaultFundSeen
          ? ["info", "Deposit seen · confirming"]
          : a.vaultFundPending
            ? ["info", "Deposit sent · confirming"]
            : ["warn", "Waiting for deposit"];
    const vaultHint = !a.vaultRoot
      ? "Made when you first go live. Do not send NOID directly to this address."
      : a.vaultFunded
        ? "Funded. The vault, not the hot wallet, pays takers. Do not send NOID directly to this address."
        : "Do not send NOID directly to this address — move funds from your NOID hot wallet using the button below.";
    const evmLabel = (networkOf(d && d.network) || { label: "Ethereum" }).label.replace(/ Sepolia$/, "");
    return step(
      2,
      "Add funds",
      !!a.vaultFunded,
      el("p", { class: "lp-muted", text: `Send the NOID you want to sell to the hot wallet, move it into the vault, and keep a little ETH for ${evmLabel} fees.` }),
      ui.addressesFailures >= 3 ? el("p", { class: "lp-banner warn lp-bal-stale", role: "status", text: "Balances could not be refreshed — showing addresses only until the node answers again." }) : null,
      el(
        "div",
        { class: "lp-tier lp-tier-send" },
        el(
          "div",
          { class: "lp-tier-head" },
          el("span", { class: "lp-tier-dot lp-tier-dot-send", "aria-hidden": "true" }),
          el("span", { class: "lp-tier-title", text: "Send funds here" }),
        ),
        el(
          "div",
          { class: "lp-kvcard lp-kvcard-send" },
          addressRow(
            ["NOID", " hot wallet"],
            a.hotWallet,
            a.hotWallet ? "Send the NOID you want to sell here first." : "Made by the first settings check.",
            "noid",
            a.hotWallet ? ["send-noid", "Send NOID here"] : ["pending", "Not made yet"],
            balancePill(a.hotWalletBalanceNoid, "NOID", "noid"),
            { qr: true },
          ),
          addressRow(
            ["ETH", " fee address"],
            a.ethHotWallet,
            `Keep a little ETH here for ${evmLabel} claim and refund gas fees.`,
            "eth",
            a.ethHotWallet ? ["send-eth", "Send ETH for gas"] : ["pending", "Not made yet"],
            balancePill(a.ethHotBalanceEth, "ETH", "eth"),
            { qr: true },
          ),
        ),
      ),
      el(
        "div",
        { class: "lp-tier lp-tier-managed" },
        el(
          "div",
          { class: "lp-tier-head" },
          el("span", { class: "lp-tier-dot lp-tier-dot-managed", "aria-hidden": "true" }),
          el("span", { class: "lp-tier-title", text: "Managed by vault — do not send directly" }),
        ),
        el(
          "div",
          { class: "lp-kvcard lp-kvcard-managed" },
          addressRow(
            "Liquidity vault",
            a.vaultRoot,
            vaultHint,
            "vault",
            vaultBadge,
            balancePill(a.vaultBalanceNoid, "NOID", "noid"),
            { dim: true, warnHint: !a.vaultFunded },
          ),
          canFund && !fundInFlight
            ? el(
                "div",
                { class: "lp-row lp-fund-row" },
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
            : !a.vaultFunded && fundInFlight
              ? el(
                  "div",
                  { class: "lp-fund-confirming", role: "status" },
                  el("span", { class: "lp-fund-confirm-dot", "aria-hidden": "true" }),
                  el(
                    "span",
                    { class: "lp-fund-confirm-text" },
                    a.vaultFundSeen ? "Vault deposit seen on Parano1d — waiting for confirmation." : "Vault deposit sent — waiting for Parano1d confirmation.",
                  ),
                  a.vaultFundAmountNoid != null ? balancePill(a.vaultFundAmountNoid, "NOID", "noid") : null,
                  a.vaultFundTxid ? el("code", { class: "lp-id lp-txid", title: a.vaultFundTxid, text: `tx ${shortStr(a.vaultFundTxid)}` }) : null,
                )
              : null,
          d && d.coldRecoveryAddress
            ? addressRow(
                "Cold recovery",
                d.coldRecoveryAddress,
                "Unsold NOID sweeps here after the vault ends — do not send funds here.",
                "cold",
                ["muted", "Recovery only"],
                null,
                { dim: true },
              )
            : null,
          el("p", { class: "lp-kv-foot" }, "The only hard caps against malware running as your own user on this computer are the vault's period budget and what you deposit to the hot wallets: deposit no more than you are ready to lose."),
        ),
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
    const canRenew = canRenewVault(st);
    return el(
      "div",
      { class: "lp-vault-window", "aria-label": "Liquidity vault window" },
      el("p", { class: v.expired || v.endsSoon ? "lp-warn" : "lp-muted", text: line }),
      !v.expired && v.pastPeriodBoundary
        ? el("p", {
            class: "lp-warn",
            text: "This vault passed a 24 h period boundary (1-block reset window on Parano1d). Drain active swaps and start a new single-period vault.",
          })
        : null,
      canRenew
        ? renewVaultButton()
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
      attrs.tip ? el("span", { class: "lp-hint lp-cold-tip", text: attrs.tip }) : null,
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
          "data-lp-net": n.key,
          "aria-pressed": ui.form.network === n.key ? "true" : "false",
          disabled: locked ? true : null,
          onclick: () => {
            if (ui.form.network === n.key) return;
            const before = { allowed: JSON.stringify(assetsOf(ui.form.network)), assets: JSON.stringify(ui.form.assets), nodes: (networkOf(ui.form.network) || {}).nodes };
            ui.form.network = n.key;
            const keep = assetsOf(n.key);
            ui.form.assets = ui.form.assets.filter((a) => keep.includes(a));
            if (!ui.form.assets.length) ui.form.assets = ["ETH"];
            invalidateCheck();
            // the same coins and the same node hint: only the pills change, in place (the form keeps what was typed and nothing blinks)
            const sameForm = before.allowed === JSON.stringify(keep) && before.assets === JSON.stringify(ui.form.assets) && before.nodes === (networkOf(n.key) || {}).nodes;
            const group = byId("lp-network");
            if (sameForm && group && typeof group.querySelectorAll === "function") {
              for (const b of group.querySelectorAll(".lp-netpill")) {
                const on = b.getAttribute("data-lp-net") === n.key;
                b.classList.toggle("on", on);
                b.setAttribute("aria-pressed", on ? "true" : "false");
              }
            } else render({ full: true });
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
      { class: "lp-fold" },
      el("summary", { text: ui.form.priceUrl ? "Advanced · Price source: custom feed" : "Advanced · Price source: built-in" }),
      el("p", { class: "lp-muted", text: "Leave empty for the built-in prices: NOID from SafeTrade, and ETH, USDC and USDT from Kraken. Fill it in only to use your own feed." }),
      input("lp-price", "Your own price feed (optional)", "priceUrl", { placeholder: "https://…", wide: true }),
    );
    const done = !!(ui.check && ui.check.ok && ui.check.hash === s.configHash) || !!s.armed;
    // live and not being edited: the offer is a summary, not a form
    if (s.armed && !s.editedWhileLive && ui.editing !== true) {
      const f = ui.form;
      const days = normalizeVaultWindowDays((s.liveConfig && s.liveConfig.vaultWindowDays) || (s.vault && s.vault.windowDays) || f.vaultWindowDays);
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
          tile("Duration", vaultDurationLabel(days)),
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
    const durationLocked = Boolean(s.vault);
    const activeDays = normalizeVaultWindowDays(ui.form.vaultWindowDays);
    const durationBlock = el(
      "div",
      { class: "lp-field lp-duration-field" },
      el("span", { text: "Vault duration" }),
      el(
        "div",
        { id: "lp-vault-duration", class: `lp-segpills${durationLocked ? " locked" : ""}`, role: "group", "aria-label": "Vault duration" },
        VAULT_WINDOW_OPTIONS.map((days) =>
          el("button", {
            type: "button",
            class: `lp-segpill${activeDays === days ? " on" : ""}`,
            "data-lp-days": String(days),
            "aria-pressed": activeDays === days ? "true" : "false",
            disabled: durationLocked ? true : null,
            onclick: () => {
              if (durationLocked || ui.form.vaultWindowDays === days) return;
              ui.form.vaultWindowDays = days;
              invalidateCheck();
              const group = byId("lp-vault-duration");
              if (group && typeof group.querySelectorAll === "function") {
                for (const b of group.querySelectorAll(".lp-segpill")) {
                  const on = Number(b.getAttribute("data-lp-days")) === days;
                  b.classList.toggle("on", on);
                  b.setAttribute("aria-pressed", on ? "true" : "false");
                }
              } else render({ full: true });
            },
            text: vaultDurationLabel(days),
          }),
        ),
      ),
      durationLocked ? el("span", { class: "lp-hint lp-duration-lock", text: "Retire the current vault to change duration." }) : null,
      el("span", { class: "lp-hint lp-duration-note", text: "Unsold NOID stays in the vault until it ends, then can only be swept back to your cold recovery address." }),
    );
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
        input("lp-budget", "Total to sell", "budgetNoid", {
          inputmode: "decimal",
          placeholder: "250",
          unit: "NOID",
          hint: (() => {
            const b = Number(String(ui.form.budgetNoid || "").trim());
            const rec = Number.isFinite(b) && b > 0 ? Math.ceil((b + 1.1) * 10) / 10 : null;
            return rec ? `Fund vault with at least ${rec} NOID (1 NOID stays reserved until unlock)` : "1 NOID stays reserved in the vault until unlock";
          })(),
        }),
        input("lp-cap", "Max per swap", "perSwapCapNoid", { inputmode: "decimal", placeholder: "25", unit: "NOID", hint: s.remote && s.remoteCaps ? `5–${s.remoteCaps.noid.replace(/ NOID$/, "")} NOID (remote nodes)` : "Minimum 5 NOID" }),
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
                "data-lp-pick": v,
                onclick: (e) => {
                  ui.form.spreadPct = Number(v).toFixed(2);
                  const box = byId("lp-spread");
                  if (box) box.value = ui.form.spreadPct;
                  invalidateCheck();
                  // only the quick picks' marks change, in place (no redraw of the form)
                  const group = e && e.target && e.target.parentNode;
                  if (group && typeof group.querySelectorAll === "function") {
                    for (const b of group.querySelectorAll(".lp-pick")) b.classList.toggle("on", Number(b.getAttribute("data-lp-pick")) === Number(v));
                  } else render({ full: true });
                },
                text: `${v}%`,
              }),
            ),
          ),
        ),
      ),
      durationBlock,
      input("lp-cold", "Return address (Parano1d)", "coldRecoveryAddress", {
        placeholder: "o1…",
        wide: true,
        hint: "Unsold NOID can only be swept here after the vault ends.",
        tip: "Tip: use an address from your official Parano1d wallet on this computer for 1-click recovery when the vault expires, or a separate wallet for cold storage.",
      }),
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
    const nSwaps = Math.floor(budget / cap);
    return el("span", { class: "lp-sumpill", text: `~${nSwaps} ${nSwaps === 1 ? "swap" : "swaps"} max · ${f.assets.join(", ")} · +${(bps / 100).toFixed(2).replace(/0$/, "")}%` });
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

  /** High-visibility plain-English status label + semantic tone for an active maker swap. */
  function swapPhaseView(w, isFunded = !!(w && (w.funded === true || w.funded_txid)), refused = false) {
    const phase = String((w && w.phase) || "");
    const asset = String((w && w.asset) || "");
    if (refused) {
      const count = w && Number.isSafeInteger(w.funding_refusal_count) ? w.funding_refusal_count : 1;
      return {
        label: count > 1 ? `Funding refused (${count}×)` : "Funding refused",
        tone: w && w.needs_you ? "bad" : "warn",
      };
    }
    switch (phase) {
      case "bundle_sent":
      case "addresses_sent":
      case "preparing":
      case "await_ready":
      case "checked":
        return { label: "Waiting for taker", tone: "warn" };
      case "created":
        return isFunded ? { label: "Funding sent · confirming", tone: "info" } : { label: "Starting…", tone: "muted" };
      case "funding_submitted":
      case "funded_sent":
        return { label: "Funding sent · confirming", tone: "info" };
      case "funded":
      case "funding_final":
        return { label: "NOID locked", tone: "ok" };
      case "bob_locked":
      case "lock_seen":
        return { label: asset ? `${asset} locked · waiting for finality` : "Locked · waiting for finality", tone: "ok" };
      case "lock_final":
        return { label: asset ? `${asset} locked · claiming` : "Locked · claiming", tone: "ok" };
      case "reveal_submitted":
        return { label: asset ? `Claiming ${asset}` : "Claiming", tone: "ok" };
      case "revealed":
        return { label: asset ? `${asset} claimed · finalizing` : "Claimed · finalizing", tone: "ok" };
      case "refund_submitted":
      case "refund_included":
        return { label: "Refunding", tone: "warn" };
      case "done":
      case "settled":
        return { label: "Complete", tone: "ok" };
      case "refunded":
        return { label: "Refunded", tone: "muted" };
      case "aborted":
        return { label: "Stopped", tone: "muted" };
      case "lost":
        return { label: "Needs attention", tone: "bad" };
      default:
        return { label: phase ? cap1(phase.replace(/[_-]+/g, " ")) : "Active", tone: "muted" };
    }
  }

  function swapPhaseStep(phase, isFunded) {
    switch (String(phase || "")) {
      case "bundle_sent":
      case "addresses_sent":
      case "preparing":
      case "await_ready":
      case "checked":
      case "aborted":
        return 1;
      case "created":
        return isFunded ? 2 : 1;
      case "funding_submitted":
      case "funded_sent":
      case "funded":
      case "funding_final":
        return 2;
      case "bob_locked":
      case "lock_seen":
        return 3;
      case "lock_final":
      case "reveal_submitted":
      case "revealed":
      case "refund_submitted":
      case "refund_included":
      case "done":
      case "settled":
      case "refunded":
      case "lost":
        return 4;
      default:
        return 1;
    }
  }

  function swapsCard() {
    const s = status();
    const list = s.activeSwaps || [];
    const needs = s.needsYou || [];
    if (!list.length && !needs.length) return null;
    const h = hash();
    return el(
      "section",
      { class: "lp-card lp-swaps-card", "aria-labelledby": "lp-h-swaps" },
      el("h3", { id: "lp-h-swaps", text: `Active swaps (${list.length})` }),
      list.length
        ? el(
            "ul",
            { class: "lp-swap-list" },
            list.map((w) => {
              const isFunded = w.funded === true || Boolean(w.funded_txid);
              const refused = !isFunded && Number.isSafeInteger(w.funding_refusal_count) && w.funding_refusal_count > 0;
              const sev = w.needs_you ? "bad" : "warn";
              const phaseInfo = swapPhaseView(w, isFunded, refused);
              const view = refused && w.funding_last_refusal ? errorView(w.funding_last_refusal) : null;
              const plain = refused && w.funding_last_refusal ? plainReason(w.funding_last_refusal) : null;
              const reasonPart = plain === "a safety check failed" && view && view.translated
                ? view.text
                : plain
                  ? `${plain}.`
                  : "";
              const summary = refused
                ? w.funding_last_refusal
                  ? `Vault refused funding${w.funding_refusal_count > 1 ? ` (${w.funding_refusal_count}×)` : ""}: ${reasonPart}`
                  : `Vault refused funding (${w.funding_refusal_count}×).`
                : null;
              const retryNote = refused && !w.needs_you && Number.isSafeInteger(w.funding_retry_after)
                ? ` Next retry at ${clockOf(w.funding_retry_after)}.`
                : refused && view && view.translated && view.autoRetry && view.retryLabel
                  ? ` ${view.retryLabel}.`
                  : "";
              return el(
                "li",
                { class: `lp-swap-item ${phaseInfo.tone}` },
                el(
                  "div",
                  { class: "lp-swap-row" },
                  el(
                    "span",
                    { class: "lp-swap-pair" },
                    el("span", { class: "lp-swap-amt", text: String(w.noid) }),
                    " ",
                    coinWord("NOID"),
                    el("span", { class: "lp-swap-arrow", "aria-hidden": "true", text: "→" }),
                    coinWord(w.asset),
                  ),
                  el("span", { class: `lp-swap-phase ${phaseInfo.tone}`, title: String(w.phase || ""), text: phaseInfo.label }),
                  w.needs_you ? el("span", { class: "lp-pill bad lp-swap-needs", text: "needs you" }) : null,
                  el("code", { class: "lp-id lp-swap-id", text: String(w.swap_id || "").slice(0, 12) }),
                ),
                (() => {
                  const curStep = swapPhaseStep(w.phase, isFunded);
                  return el(
                    "ol",
                    { class: "lp-swap-progress", "aria-label": "Swap progress" },
                    ["Handshake", "NOID locked", `${w.asset || "Coin"} locked`, "Claim & sweep"].map((lbl, idx) => {
                      const n = idx + 1;
                      const cls = n < curStep ? "done" : n === curStep ? "now" : "todo";
                      return el("li", { class: `lp-swap-step ${cls}`, text: lbl });
                    }),
                  );
                })(),
                refused
                  ? el(
                      "div",
                      { class: `lp-swap-refusal ${sev}`, role: sev === "bad" ? "alert" : "status" },
                      el("p", { class: "lp-banner-text", text: `${summary}${retryNote}` }),
                      view && view.translated && view.guidance ? el("p", { class: "lp-muted lp-small lp-banner-guidance", text: view.guidance }) : null,
                      view && view.details.length
                        ? el("details", { class: "lp-tech" }, el("summary", { text: "Technical details" }), el("ul", {}, view.details.map((d) => el("li", { text: d }))))
                        : null,
                    )
                  : null,
              );
            }),
          )
        : null,
      needs.length ? el("h4", { text: "Needs you" }) : null,
      needs.length
        ? el(
            "ul",
            { class: "lp-list" },
            needs.map((n) => {
              const pr = plainReason(n.reason);
              const ev = pr === "a safety check failed" ? errorView(n.reason) : null;
              const reasonText = cap1(ev && ev.translated ? ev.text : pr);
              return el(
                "li",
                {},
                `${reasonText}${/[.!?]$/.test(reasonText) ? "" : "."} `,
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
              );
            }),
          )
        : null,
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
    if (s.lastError) add("Last error", errorView(s.lastError).details.join("; "));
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

  async function startRetiredRecovery(filename, mode = null) {
    if (ui.recover && ui.recover.busy) return;
    ui.recover = { filename, action: "recover", busy: true, error: null, result: null };
    render({ full: false });
    try {
      const body = mode ? { filename, mode } : { filename };
      const res = await api("POST", "/api/maker/recover-retired-vault", body);
      if (res && res.cancelled) {
        ui.recover = null;
      } else {
        ui.recover = { filename, action: "recover", busy: false, error: null, result: res || { ok: true } };
        if (res && res.synced && res.closed) toast("Recovery already finalized — vault closed.");
        else if (res && res.synced && res.pendingCleared) toast("Expired pending recovery cleared — ready to recover again.");
        else toast("Vault recovery transaction sent.");
        await refresh();
      }
    } catch (e) {
      ui.recover = { filename, action: "recover", busy: false, error: (e && e.message) || "Vault recovery failed.", result: null };
    }
    render({ full: false });
  }

  async function startRetiredSync(filename) {
    if (ui.recover && ui.recover.busy) return;
    ui.recover = { filename, action: "sync", busy: true, error: null, result: null };
    render({ full: false });
    try {
      const res = await api("POST", "/api/maker/sync-retired-vault", { filename });
      ui.recover = { filename, action: "sync", busy: false, error: null, result: { ...(res || { ok: true }), synced: true } };
      if (res && res.closed) toast("Vault synced — recovery finalized and closed.");
      else if (res && !res.hasPendingTx) toast("Vault synced — pending recovery cleared.");
      else toast("Vault synced — recovery transaction still pending.");
      await refresh();
    } catch (e) {
      ui.recover = { filename, action: "sync", busy: false, error: (e && e.message) || "Vault sync failed.", result: null };
    }
    render({ full: false });
  }

  async function startRetiredArchive(filename) {
    if (ui.recover && ui.recover.busy) return;
    ui.recover = { filename, action: "archive", busy: true, error: null, result: null };
    render({ full: false });
    try {
      await api("POST", "/api/maker/archive-retired-vault", { filename });
      ui.recover = null;
      toast("Swept vault archived.");
      await refresh();
    } catch (e) {
      ui.recover = { filename, action: "archive", busy: false, error: (e && e.message) || "Could not archive vault.", result: null };
    }
    render({ full: false });
  }

  function retiredVaultsCard() {
    const list = ui.retiredVaults || [];
    if (!list.length) return null;
    return el(
      "section",
      { class: "lp-card lp-retired-card", "aria-labelledby": "lp-h-retired" },
      el(
        "div",
        { class: "lp-retired-head" },
        el("h3", { id: "lp-h-retired", text: `Retired vaults (${list.length})` }),
        el("p", { class: "lp-muted lp-small", text: "Old vaults stay listed here until their remaining NOID returns to your cold wallet." }),
      ),
      ui.retiredVaultsTruncated ? el("p", { class: "lp-muted lp-small", text: "Showing the 200 most recent retired vaults." }) : null,
      ui.retiredVaultsFailures >= 3 ? el("p", { class: "lp-banner warn", role: "status", text: "Retired vault balances could not be refreshed — displayed balances may be stale." }) : null,
      el(
        "ul",
        { class: "lp-retired-list" },
        list.map((v) => {
          const bal = v.liveBalanceNoid != null ? v.liveBalanceNoid : v.cachedBalanceNoid;
          const confirmedSweptZero = !v.closed && !v.hasPendingTx && v.liveBalanceNoid === "0";
          const canArchive = v.closed || confirmedSweptZero;
          const statusBadge = v.closed
            ? ["muted", "Recovered / closed"]
            : confirmedSweptZero
              ? ["muted", "Swept · 0 NOID"]
              : v.unlocked === true
                ? ["ok", "Unlocked · ready to recover"]
                : v.blocksLeft !== null && v.blocksLeft !== undefined
                  ? ["warn", `Locked · ~${approxDaysOrHours(v.blocksLeft)}${v.recoverAt != null ? ` (block ${v.recoverAt})` : ""}`]
                  : ["muted", v.recoverAt != null ? `Unlocks at block ${v.recoverAt}` : "Locked"];
          const itemTone = v.closed || confirmedSweptZero ? "muted" : v.unlocked === true ? "ok" : "warn";
          const safeFile = String(v.filename || "retired-vault.json").replace(/^.*[/\\]/, "");
          const recoverCmd = `swap-cli mm-vault recover --vault "<retired-folder>/${safeFile}" --recovery-wallet "<cold.wallet>" --noid-rpc <url> --noid-rpc-2 <url> --transport curl`;
          const canRecover = !v.closed && !v.hasPendingTx && !confirmedSweptZero && v.unlocked === true && (v.liveBalanceNoid != null ? Number(v.liveBalanceNoid) > 0 : bal == null || Number(bal) > 0);
          const rec = ui.recover && ui.recover.filename === v.filename ? ui.recover : null;
          const recErrView = rec && rec.error ? errorView(rec.error, { context: { oneShot: true } }) : null;
          const recResultText =
            rec && rec.result
              ? rec.result.synced
                ? rec.result.closed
                  ? "Recovery finalized on chain — vault closed."
                  : rec.result.pendingCleared || rec.result.hasPendingTx === false
                    ? "Pending recovery cleared after sync — ready to recover again."
                    : "Vault synced — recovery transaction is still awaiting finality."
                : rec.result.sweptNoid
                  ? `Recovery sent (${rec.result.sweptNoid} NOID).`
                  : "Recovery transaction sent."
              : null;
          const recBanner = recErrView
            ? messageBanner("bad", recErrView, null)
            : rec && rec.result
              ? el(
                  "div",
                  { class: "lp-banner ok", role: "status" },
                  el("span", { text: recResultText }),
                  rec.result.txid ? el("code", { class: "lp-retired-addr", text: shortStr(rec.result.txid) }) : null,
                  rec.result.txid && typeof H.copyButton === "function" ? H.copyButton(rec.result.txid, "recovery txid", "Copy txid", { icon: true }) : null,
                )
              : null;
          return el(
            "li",
            { class: `lp-retired-item ${itemTone}` },
            el(
              "div",
              { class: "lp-retired-top" },
              el("code", { class: "lp-retired-id", text: v.vaultId || safeFile }),
              v.closed
                ? el("span", { class: "lp-pill muted", text: "Closed · 0 NOID" })
                : confirmedSweptZero
                  ? el("span", { class: "lp-pill muted", text: "Swept · 0 NOID" })
                  : bal != null
                    ? balancePill(bal, "NOID", "noid")
                    : el("span", { class: "lp-pill muted", text: "Balance unavailable" }),
              el("span", { class: `lp-badge ${statusBadge[0]}`, text: statusBadge[1] }),
              !v.closed && !confirmedSweptZero && v.hasMatchedLocalWallet === true ? el("span", { class: "lp-pill ok lp-retired-match", text: "Local wallet matched" }) : null,
              v.hasPendingTx && !v.closed ? el("span", { class: "lp-badge info", text: "Recovery tx pending" }) : null,
            ),
            el(
              "div",
              { class: "lp-retired-meta" },
              el(
                "div",
                { class: "lp-retired-dest" },
                el("span", { class: "lp-muted lp-small", text: "Cold recovery:" }),
                el("code", { class: "lp-retired-addr", title: v.recoveryAddress || "", text: v.recoveryAddress ? shortStr(v.recoveryAddress) : "—" }),
                v.recoveryAddress && typeof H.copyButton === "function" ? H.copyButton(v.recoveryAddress, "Cold recovery address", "Copy", { icon: true }) : null,
              ),
              el(
                "div",
                { class: "lp-retired-btns" },
                canRecover
                  ? el("button", {
                      type: "button",
                      class: "btn primary sm",
                      disabled: ui.busy || (ui.recover && ui.recover.busy) || !v.filename ? true : null,
                      onclick: () => startRetiredRecovery(v.filename, null),
                      text: rec && rec.busy && rec.action === "recover" ? "Proving & sending…" : `Recover ${bal != null ? `${bal} ` : ""}NOID…`,
                    })
                  : null,
                canRecover
                  ? el("button", {
                      type: "button",
                      class: "btn ghost sm lp-outline",
                      disabled: ui.busy || (ui.recover && ui.recover.busy) || !v.filename ? true : null,
                      onclick: () => startRetiredRecovery(v.filename, "cold-key"),
                      text: "Use recovery key…",
                    })
                  : null,
                !v.closed && v.hasPendingTx
                  ? el("button", {
                      type: "button",
                      class: "btn primary sm",
                      disabled: ui.busy || (ui.recover && ui.recover.busy) || !v.filename ? true : null,
                      onclick: () => startRetiredRecovery(v.filename, "retry-pending"),
                      text: rec && rec.busy && rec.action === "recover" ? "Retrying…" : "Retry pending recovery",
                    })
                  : null,
                !v.closed && v.hasPendingTx
                  ? el("button", {
                      type: "button",
                      class: "btn ghost sm lp-outline",
                      disabled: ui.busy || (ui.recover && ui.recover.busy) || !v.filename ? true : null,
                      onclick: () => startRetiredSync(v.filename),
                      text: rec && rec.busy && rec.action === "sync" ? "Syncing…" : "Sync status",
                    })
                  : null,
                canArchive
                  ? el("button", {
                      type: "button",
                      class: "btn ghost sm lp-outline",
                      disabled: ui.busy || (ui.recover && ui.recover.busy) || !v.filename ? true : null,
                      onclick: () => startRetiredArchive(v.filename),
                      text: rec && rec.busy && rec.action === "archive" ? "Archiving…" : "Archive",
                    })
                  : null,
                el("button", {
                  type: "button",
                  class: "btn ghost sm lp-outline",
                  disabled: ui.busy || !v.filename ? true : null,
                  onclick: () => act(() => api("POST", "/api/maker/reveal-retired-vault", { filename: v.filename }), `Opened file location for ${safeFile}.`),
                  text: "Show file",
                }),
              ),
            ),
            recBanner,
            el(
              "details",
              { class: "lp-fold lp-retired-help" },
              el("summary", { text: "How to recover with cold wallet (CLI)" }),
              el("p", { class: "lp-muted lp-small", text: "Click Show file to locate the retired vault JSON, then run this on the machine holding your cold recovery wallet once unlocked:" }),
              el(
                "div",
                { class: "lp-cmd-row" },
                el("code", { class: "lp-cmd", text: recoverCmd }),
                typeof H.copyButton === "function" ? H.copyButton(recoverCmd, "recovery command", "Copy", { icon: true }) : null,
              ),
              el("p", { class: "lp-hint", text: "See swap-cli mm-vault recover --help for cold wallet unlock options." }),
            ),
          );
        }),
      ),
    );
  }

  function goLiveStep() {
    const s = status();
    const liveDone = !!s.live && !s.halted;
    return step(
      3,
      "Go live",
      liveDone,
      el("p", {
        class: "lp-muted",
        text: liveDone
          ? "Live. Keep the program open, the computer awake and plugged in. Quitting asks first while a swap is active."
          : s.halted
            ? "Stopped for safety. Clear the halt above once the issue is resolved to resume offering."
            : "Once the check in step 1 passes, Go live opens the program's own confirmation window. Then keep the program open, the computer awake and plugged in.",
      }),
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
    syncTitle();
    if (!ui.open) {
      regions = null;
      drawnSig = null;
      drawnFundingSig = null;
      drawnRetiredSig = null;
      return;
    }
    if (!full && regions && !ui.unavailable && ui.status && rootEl.contains(regions.live)) {
      fill(regions.live, liveParts());
      fill(regions.actions, settingsActions());
      const activeEl = typeof document !== "undefined" && document ? document.activeElement : null;
      const activeId = activeEl ? activeEl.id || (typeof activeEl.getAttribute === "function" ? activeEl.getAttribute("id") : null) : null;
      const typingFundAmount = activeId === "lp-fund-amount";
      const fSig = fundingSig();
      if (regions.funding && !typingFundAmount && (fSig === null || fSig !== drawnFundingSig)) {
        fill(regions.funding, fundingCard());
        drawnFundingSig = fSig;
      }
      const rSig = retiredSig();
      if (regions.retired && (rSig === null || rSig !== drawnRetiredSig)) {
        fill(regions.retired, retiredVaultsCard());
        drawnRetiredSig = rSig;
      }
      fill(regions.details, detailsBody()); // inside the same <details>: an open fold stays open
      drawnSig = liveSig();
      return; // the form stays as typed; Step 2 updates only when addresses/balances change and lp-fund-amount is not focused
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
      drawnSig = null;
      drawnFundingSig = null;
      drawnRetiredSig = null;
      rootEl.appendChild(el("div", { class: "lp-shell" }, head, el("p", { class: "lp-banner warn", text: ui.unavailable })));
      return;
    }
    if (!ui.status) {
      regions = null;
      drawnSig = null;
      drawnFundingSig = null;
      drawnRetiredSig = null;
      const loadingHero = el(
        "section",
        { class: "lp-hero off", "aria-live": "polite" },
        el(
          "div",
          { class: "lp-hero-main" },
          el("span", { class: "lp-dot", "aria-hidden": "true" }),
          el(
            "div",
            { class: "lp-hero-text" },
            el("div", { class: "lp-hero-title", text: "Loading liquidity status…" }),
            el("p", { class: "lp-hero-line", text: "Reading your liquidity settings and vault state." }),
          ),
        ),
      );
      rootEl.appendChild(el("div", { class: "lp-shell" }, head, loadingHero));
      return;
    }
    const detailsWasOpen = ui.detailsOpen === true;
    regions = {
      live: el("div", { class: "lp-live" }),
      actions: el("div", { class: "lp-actions" }),
      funding: el("div", { class: "lp-funding-slot" }),
      retired: el("div", { class: "lp-retired-slot" }),
      details: el("div", { class: "lp-details-body" }),
    };
    fill(regions.live, liveParts());
    fill(regions.actions, settingsActions());
    fill(regions.funding, fundingCard());
    fill(regions.retired, retiredVaultsCard());
    fill(regions.details, detailsBody());
    const fold = el("details", { class: "lp-fold lp-details", open: detailsWasOpen ? true : null, ontoggle: (e) => (ui.detailsOpen = !!(e.target && e.target.open)) }, el("summary", { text: "Details" }), regions.details);
    rootEl.appendChild(el("div", { class: "lp-shell" }, head, regions.live, el("div", { class: "lp-flow" }, settingsCard(), regions.funding, goLiveStep()), regions.retired, fold));
    drawnSig = liveSig();
    drawnFundingSig = fundingSig();
    drawnRetiredSig = retiredSig();
  }

  // The tab's title while this screen is open; the page's own title comes back when it closes (the page does not write its title while a screen is over it).
  const PANEL_TITLE = "Provide Liquidity, No1d Swap";
  let titleBeforeOpen = null;
  function syncTitle() {
    if (typeof document === "undefined" || !document) return;
    if (ui.open) {
      if (titleBeforeOpen === null) titleBeforeOpen = typeof document.title === "string" ? document.title : "";
      document.title = PANEL_TITLE;
    } else if (titleBeforeOpen !== null) {
      if (document.title === PANEL_TITLE) document.title = titleBeforeOpen;
      titleBeforeOpen = null;
    }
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
    await refresh({ full: !ui.status });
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

  window.NoidLiquidityPanel = { init, open, close, toggle, refresh, getState, _pctToBps: pctToBps, _etaText: etaText, _approxDaysOrHours: approxDaysOrHours, _plainReason: plainReason, _errorView: errorView, _swapPhaseView: swapPhaseView };
})();
