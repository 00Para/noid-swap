/* noid-swap Bitcoin P2WSH HTLC atomic swap panel (window.NoidBtcPanel).
 * Renders exclusively inside #btc-root via DOM APIs (createElement + textContent + addEventListener).
 * Strictly CSP-compliant: zero HTML strings, zero inline styling or handlers, zero credential persistence.
 */
(() => {
  "use strict";

  const SIGNET_PRIMARY_EXPLORER = "https://mempool.space/signet/api";
  const SIGNET_FALLBACK_EXPLORER = "https://blockstream.info/signet/api";
  const MAINNET_PRIMARY_EXPLORER = "https://mempool.space/api";
  const MAINNET_FALLBACK_EXPLORER = "https://blockstream.info/api";
  const SIGNET_DEFAULT_MAX_FEE_RATE = "50";
  const MAINNET_DEFAULT_MAX_FEE_RATE = "200";
  const PINNED_EQUIV_IMAGE_ID = "3db04660b47ca7edb887ad08561640db73aa936ab527d2ba5fd967bac1233027";
  const DEFAULT_PROFILES = ["btc-mainnet", "btc-signet", "btc-regtest"];
  const HTLC_ACTIONS = [
    { id: "lock", label: "Lock BTC (Bob)", expectedKey: "lock" },
    { id: "claim", label: "Claim BTC (Alice reveal)", expectedKey: "claim" },
    { id: "refund", label: "Refund BTC (Bob after CLTV)", expectedKey: "refund" },
    { id: "claim_noid", label: "Claim NOID (Parano1d)", expectedKey: "claim_noid" },
  ];

  let H = {};
  let rootEl = null;

  const release = () =>
    (typeof window !== "undefined" && window.NoidRelease) ||
    (typeof globalThis !== "undefined" && globalThis.NoidRelease) ||
    {};
  const btcUiEnabled = () => release().BTC_UI_ENABLED === true;
  const startOnMainnet = () => release().BTC_START_ON_MAINNET === true;
  const testNetworksHidden = () => release().TEST_NETWORKS_HIDDEN === true;
  const profilesShown = () =>
    testNetworksHidden()
      ? DEFAULT_PROFILES.filter((p) => p === "btc-mainnet" || p === ui.config.profile)
      : DEFAULT_PROFILES;

  const initMainnet = startOnMainnet();

  const ui = {
    open: false,
    loading: false,
    busy: false,
    loadedOnce: false,
    capabilities: null,
    swaps: [],
    selectedSwapId: null,
    selectedSwap: null,
    lastTip: null,
    lastKeygen: null, // { keyFile, pubkey, address, network }
    lastCreatedBundle: null, // { swapId, bundleFile, bundleJson }
    notice: null, // { kind: "ok"|"warn"|"danger", text: string }
    log: { kind: "", text: "Ready. Open a Bitcoin swap, check Bitcoin tip, or paste a no1dinv1:... v4 code." },
    config: {
      profile: initMainnet ? "btc-mainnet" : "btc-signet",
      apiUrl: initMainnet ? MAINNET_PRIMARY_EXPLORER : SIGNET_PRIMARY_EXPLORER,
      apiFallbackUrl: initMainnet ? MAINNET_FALLBACK_EXPLORER : SIGNET_FALLBACK_EXPLORER,
      requireDual: true,
      maxFeeRate: initMainnet ? MAINNET_DEFAULT_MAX_FEE_RATE : SIGNET_DEFAULT_MAX_FEE_RATE,
      noidRpc: "",
      noidRpc2: "",
      btcRpc: "",
      allowSingleNode: !initMainnet,
      allowPlainHttp: false,
    },
    keygenForm: {
      fileName: "bob.wif",
    },
    v4Input: "",
    v4Box: {
      code: "",
      summary: "",
      mainnetBlocked: false,
    },
    encodeForm: {
      bobNoid: "",
      bobBtcPubkey: "",
      noidAmount: "",
      btcAmount: "",
    },
    createForm: {
      id: "",
      role: "alice",
      noidAmount: "",
      btcAmount: "",
      aliceNoid: "",
      bobNoid: "",
      aliceBtcPubkey: "",
      bobBtcPubkey: "",
      hCreate: "",
      locktime: "",
      bundleText: "",
      receiptFile: "",
    },
    opForm: {
      action: "lock",
      signerFile: "",
      btcTo: "",
      noidTo: "",
      feeRate: "",
      maxFeeRate: initMainnet ? MAINNET_DEFAULT_MAX_FEE_RATE : SIGNET_DEFAULT_MAX_FEE_RATE,
      lockOutpoint: "",
      replace: false,
      replaceTxid: "",
      replaceTxidSwapId: null,
      receiptFile: "",
      typedConfirm: "",
    },
  };

  function byId(id) {
    return typeof document !== "undefined" ? document.getElementById(id) : null;
  }

  function makeEl(tag, attrs, ...kids) {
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
      } else if (k === "selected") {
        node.selected = true;
        node.setAttribute("selected", "");
      } else {
        node.setAttribute(k, v === true ? "" : String(v));
      }
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid === null || kid === undefined || kid === false) continue;
      node.appendChild(typeof kid === "string" || typeof kid === "number" ? document.createTextNode(String(kid)) : kid);
    }
    return node;
  }

  function setHidden(node, hidden) {
    if (!node) return;
    node.hidden = !!hidden;
    if (hidden) node.setAttribute("hidden", "");
    else node.removeAttribute("hidden");
  }

  function getToken() {
    if (typeof H.getToken === "function") return H.getToken() || null;
    if (H.state && typeof H.state.token === "string" && H.state.token) return H.state.token;
    return null;
  }

  async function apiJson(method, url, body) {
    const token = getToken();
    const headers = {};
    if (token) headers["x-swap-token"] = token;
    const init = {
      method,
      cache: "no-store",
      headers,
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const resp = await fetch(url, init);
    let data = null;
    try {
      data = await resp.json();
    } catch {
      data = { ok: false, error: `HTTP ${resp.status}` };
    }
    if (!resp.ok || (data && data.ok === false)) {
      const err = new Error((data && data.error) || `HTTP ${resp.status}`);
      err.status = resp.status;
      err.code = data && data.code ? data.code : null;
      err.data = data;
      throw err;
    }
    return data;
  }

  function isMainnetBlocked() {
    if (ui.config.profile !== "btc-mainnet") return false;
    if (!ui.capabilities) return true;
    return ui.capabilities.mainnetBlocked !== false;
  }

  function isSwapMainnetBlocked(swap) {
    if (!swap || swap.profile !== "btc-mainnet") return false;
    if (!ui.capabilities) return true;
    return ui.capabilities.mainnetBlocked !== false;
  }

  function shortHexId(hex) {
    if (typeof hex !== "string" || hex.length < 16) return String(hex || "");
    return `${hex.slice(0, 8)}...${hex.slice(-4)}`;
  }

  function formatSummary(obj) {
    try {
      return JSON.stringify(obj, null, 2);
    } catch {
      return String(obj);
    }
  }

  function setNotice(kind, text) {
    ui.notice = text ? { kind, text: String(text) } : null;
  }

  function setLog(kind, payload) {
    const text = typeof payload === "string" ? payload : formatSummary(payload);
    ui.log = { kind: kind || "", text };
  }

  function syncToggleButtons() {
    for (const id of ["btc-toggle", "pg-btc-toggle"]) {
      const btn = byId(id);
      if (btn) btn.setAttribute("aria-expanded", ui.open ? "true" : "false");
    }
  }

  function applyProfileChange(nextProfile) {
    ui.config.profile = nextProfile;
    const curApi = ui.config.apiUrl.trim();
    const curFallback = ui.config.apiFallbackUrl.trim();
    const curMaxFee = ui.config.maxFeeRate.trim();
    const curOpMaxFee = ui.opForm.maxFeeRate.trim();
    if (nextProfile === "btc-mainnet") {
      if (!curApi || curApi === SIGNET_PRIMARY_EXPLORER) ui.config.apiUrl = MAINNET_PRIMARY_EXPLORER;
      if (!curFallback || curFallback === SIGNET_FALLBACK_EXPLORER) ui.config.apiFallbackUrl = MAINNET_FALLBACK_EXPLORER;
      if (!curMaxFee || curMaxFee === SIGNET_DEFAULT_MAX_FEE_RATE) ui.config.maxFeeRate = MAINNET_DEFAULT_MAX_FEE_RATE;
      if (!curOpMaxFee || curOpMaxFee === SIGNET_DEFAULT_MAX_FEE_RATE) ui.opForm.maxFeeRate = MAINNET_DEFAULT_MAX_FEE_RATE;
      ui.config.requireDual = true;
      ui.config.allowSingleNode = false;
      ui.config.allowPlainHttp = false;
    } else if (nextProfile === "btc-signet") {
      if (!curApi || curApi === MAINNET_PRIMARY_EXPLORER) ui.config.apiUrl = SIGNET_PRIMARY_EXPLORER;
      if (!curFallback || curFallback === MAINNET_FALLBACK_EXPLORER) ui.config.apiFallbackUrl = SIGNET_FALLBACK_EXPLORER;
      if (!curMaxFee || curMaxFee === MAINNET_DEFAULT_MAX_FEE_RATE) ui.config.maxFeeRate = SIGNET_DEFAULT_MAX_FEE_RATE;
      if (!curOpMaxFee || curOpMaxFee === MAINNET_DEFAULT_MAX_FEE_RATE) ui.opForm.maxFeeRate = SIGNET_DEFAULT_MAX_FEE_RATE;
      ui.config.requireDual = true;
    } else if (nextProfile === "btc-regtest") {
      ui.config.requireDual = false;
    }
  }

  async function copyString(text, label) {
    if (!text) return;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(String(text));
      }
      if (typeof H.toast === "function") H.toast(`${label || "Value"} copied`);
      setNotice("ok", `${label || "Value"} copied.`);
    } catch {
      setNotice("warn", `Clipboard write unavailable for ${label || "value"}. Select and copy manually.`);
    }
    render();
  }

  function syncReplaceTxidForSwap(swap, force = false) {
    if (!swap || !swap.id) {
      ui.opForm.replaceTxid = "";
      ui.opForm.replaceTxidSwapId = null;
      return;
    }
    if (force || ui.opForm.replaceTxidSwapId !== swap.id) {
      ui.opForm.replaceTxid = swap.observedFundingTxid ? String(swap.observedFundingTxid) : "";
      ui.opForm.replaceTxidSwapId = swap.id;
    } else if (!ui.opForm.replaceTxid.trim() && swap.observedFundingTxid) {
      ui.opForm.replaceTxid = String(swap.observedFundingTxid);
    }
  }

  function fillFromInvitePayload(payload, { setAliceRole = true } = {}) {
    if (!payload || typeof payload !== "object") return;
    const f = payload.fields || payload.invite || {};
    const profile =
      payload.profile ||
      f.profile ||
      (payload.network === "regtest" ? "btc-regtest" : payload.network === "mainnet" ? "btc-mainnet" : "btc-signet");
    applyProfileChange(profile);

    const nextCode = payload.canonicalCode || payload.code || f.code || "";
    ui.v4Box.code = nextCode ? String(nextCode) : "";
    ui.v4Box.mainnetBlocked = Boolean(payload.mainnetBlocked);

    const amtNoid = f.noid_amount || f.noidAmount || payload.noid_amount || "";
    const amtBtc = f.btc_amount || f.btcAmount || payload.btc_amount || "";
    const takerRole =
      payload.taker_role === "bob" || f.taker_role === "bob"
        ? "bob"
        : payload.taker_role === "alice" || f.taker_role === "alice"
          ? "alice"
          : null;

    if (takerRole === "bob") {
      const aliceNoid = f.alice_noid || f.aliceNoid || "";
      const alicePubkey = f.alice_btc_pubkey || f.aliceBtcPubkey || payload.alice_pubkey || "";
      const switchedFromAlice = ui.createForm.role !== "bob";
      ui.createForm.role = "bob";
      if (ui.keygenForm.fileName === "alice.wif") ui.keygenForm.fileName = "bob.wif";
      if (amtNoid) ui.createForm.noidAmount = String(amtNoid);
      if (amtBtc) ui.createForm.btcAmount = String(amtBtc);
      ui.createForm.aliceNoid = aliceNoid ? String(aliceNoid) : "";
      ui.createForm.aliceBtcPubkey = alicePubkey ? String(alicePubkey) : "";
      if (switchedFromAlice) {
        // Clear any stale counterparty Bob fields left over from a prior Alice-side invite/handoff
        // unless explicitly supplied by the incoming payload.
        const explicitBobNoid = f.bob_noid || f.bobNoid || "";
        const explicitBobPubkey = f.bob_btc_pubkey || f.bobBtcPubkey || payload.bob_pubkey || "";
        ui.createForm.bobNoid = explicitBobNoid ? String(explicitBobNoid) : "";
        ui.createForm.bobBtcPubkey = explicitBobPubkey ? String(explicitBobPubkey) : "";
      }

      if (amtNoid) ui.encodeForm.noidAmount = String(amtNoid);
      if (amtBtc) ui.encodeForm.btcAmount = String(amtBtc);

      const summaryParts = [
        profile,
        "Taker: Bob",
        amtNoid ? `${amtNoid} NOID` : null,
        amtBtc ? `${amtBtc} BTC` : null,
        f.implied_noid_per_btc ? `${f.implied_noid_per_btc} NOID/BTC` : null,
        alicePubkey ? `Alice ${shortHexId(alicePubkey)}` : null,
      ].filter(Boolean);
      ui.v4Box.summary = summaryParts.join(" | ");
      return;
    }

    const bobNoid = f.bob_noid || f.bobNoid || "";
    const bobPubkey = f.bob_btc_pubkey || f.bobBtcPubkey || payload.bob_pubkey || "";

    if (setAliceRole) {
      const switchedFromBob = ui.createForm.role === "bob";
      ui.createForm.role = "alice";
      if (ui.keygenForm.fileName === "bob.wif") ui.keygenForm.fileName = "alice.wif";
      if (switchedFromBob) {
        const explicitAliceNoid = f.alice_noid || f.aliceNoid || "";
        const explicitAlicePubkey = f.alice_btc_pubkey || f.aliceBtcPubkey || payload.alice_pubkey || "";
        ui.createForm.aliceNoid = explicitAliceNoid ? String(explicitAliceNoid) : "";
        ui.createForm.aliceBtcPubkey = explicitAlicePubkey ? String(explicitAlicePubkey) : "";
      }
      // Unconditionally replace counterparty Bob fields so partial buy-noid quotes (e.g. maker
      // quotes with btc_pubkey only, or Bech32-only quotes with bob_noid only) never retain
      // stale Bob identifiers from a prior session or previous counterparty.
      ui.createForm.bobNoid = bobNoid ? String(bobNoid) : "";
      ui.createForm.bobBtcPubkey = bobPubkey ? String(bobPubkey) : "";
    } else {
      if (bobNoid) ui.createForm.bobNoid = String(bobNoid);
      if (bobPubkey) ui.createForm.bobBtcPubkey = String(bobPubkey);
    }
    if (amtNoid) ui.createForm.noidAmount = String(amtNoid);
    if (amtBtc) ui.createForm.btcAmount = String(amtBtc);

    if (amtNoid) ui.encodeForm.noidAmount = String(amtNoid);
    if (amtBtc) ui.encodeForm.btcAmount = String(amtBtc);
    if (bobNoid) ui.encodeForm.bobNoid = String(bobNoid);
    if (bobPubkey) ui.encodeForm.bobBtcPubkey = String(bobPubkey);

    const summaryParts = [
      profile,
      amtNoid ? `${amtNoid} NOID` : null,
      amtBtc ? `${amtBtc} BTC` : null,
      f.implied_noid_per_btc ? `${f.implied_noid_per_btc} NOID/BTC` : null,
      bobPubkey ? `Bob ${shortHexId(bobPubkey)}` : null,
    ].filter(Boolean);
    ui.v4Box.summary = summaryParts.join(" | ");
  }

  async function loadSwapDetail(id) {
    if (!id) {
      ui.selectedSwap = null;
      syncReplaceTxidForSwap(null, true);
      return;
    }
    const detail = await apiJson("GET", `/api/btc/swaps/${encodeURIComponent(id)}`);
    if (ui.selectedSwapId !== id) return;
    if (detail && detail.swap) {
      ui.selectedSwap = detail.swap;
      syncReplaceTxidForSwap(detail.swap, false);
      ui.swaps = ui.swaps.map((s) => (s && s.id === detail.swap.id ? detail.swap : s));
    }
  }

  function updateSwapInList(updated) {
    if (!updated || !updated.id) return;
    ui.selectedSwap = updated;
    syncReplaceTxidForSwap(updated, false);
    const idx = ui.swaps.findIndex((s) => s && s.id === updated.id);
    if (idx >= 0) {
      ui.swaps = ui.swaps.map((s) => (s && s.id === updated.id ? updated : s));
    } else {
      ui.swaps = [updated, ...ui.swaps];
    }
  }

  async function refresh() {
    ui.loading = true;
    render();
    try {
      const cap = await apiJson("GET", "/api/btc/state");
      ui.capabilities = cap;
      ui.loadedOnce = true;
      ui.swaps = Array.isArray(cap.swaps) ? cap.swaps : [];

      const isMainnetProf = ui.config.profile === "btc-mainnet";
      const defPrimary = isMainnetProf ? cap.mainnetPrimaryExplorer || MAINNET_PRIMARY_EXPLORER : cap.defaultPrimaryExplorer || SIGNET_PRIMARY_EXPLORER;
      const defFallback = isMainnetProf ? cap.mainnetFallbackExplorer || MAINNET_FALLBACK_EXPLORER : cap.defaultFallbackExplorer || SIGNET_FALLBACK_EXPLORER;
      if (defPrimary && !ui.config.apiUrl) {
        ui.config.apiUrl = defPrimary;
      }
      if (defFallback && ui.config.apiFallbackUrl === undefined) {
        ui.config.apiFallbackUrl = defFallback;
      }

      if (ui.selectedSwapId) {
        const still = ui.swaps.find((s) => s && s.id === ui.selectedSwapId && !s.error);
        if (still) {
          ui.selectedSwap = still;
          syncReplaceTxidForSwap(still, false);
        } else {
          ui.selectedSwapId = null;
          ui.selectedSwap = null;
          syncReplaceTxidForSwap(null, true);
        }
      }
      if (!ui.selectedSwapId && ui.swaps.length > 0) {
        const firstValid = ui.swaps.find((s) => s && s.id && !s.error);
        if (firstValid) {
          ui.selectedSwapId = firstValid.id;
          ui.selectedSwap = firstValid;
          syncReplaceTxidForSwap(firstValid, true);
        }
      }
    } catch (e) {
      setNotice("danger", e && e.message ? e.message : "Could not load Bitcoin state.");
      setLog("err", { error: e && e.message ? e.message : "Could not load Bitcoin state", code: e && e.code ? e.code : undefined });
    } finally {
      ui.loading = false;
      render();
    }
  }

  async function runBusy(fn) {
    if (ui.busy) return;
    ui.busy = true;
    render();
    try {
      await fn();
    } catch (e) {
      const msg = e && e.message ? e.message : "Bitcoin operation failed.";
      setNotice("danger", msg);
      setLog("err", (e && e.data) || { ok: false, error: msg, code: e && e.code ? e.code : undefined });
    } finally {
      ui.busy = false;
      render();
    }
  }

  function explorerFields(profileOverride) {
    const prof = profileOverride || ui.config.profile;
    const primary = ui.config.apiUrl.trim();
    const fallback = ui.config.apiFallbackUrl.trim();
    return {
      apiUrl: primary || undefined,
      apiFallbackUrl: fallback ? fallback : null,
      requireDual:
        prof === "btc-mainnet"
          ? true
          : prof === "btc-signet"
            ? Boolean(ui.config.requireDual)
            : false,
    };
  }

  function profileNetworkLabel(profile) {
    if (profile === "btc-mainnet") return "Mainnet";
    if (profile === "btc-regtest") return "Regtest";
    return "Signet";
  }

  async function onCheckTip() {
    if (isMainnetBlocked()) {
      setNotice("danger", "Mainnet is fail-closed: tip check is disabled on btc-mainnet.");
      render();
      return;
    }
    const netLabel = profileNetworkLabel(ui.config.profile);
    await runBusy(async () => {
      const res = await apiJson("POST", "/api/btc/tip", {
        profile: ui.config.profile,
        ...explorerFields(),
      });
      ui.lastTip = (res && res.tip) || res;
      const tipHeight = ui.lastTip && ui.lastTip.tipHeight !== undefined ? ui.lastTip.tipHeight : null;
      setNotice("ok", tipHeight !== null ? `${netLabel} tip verified at height ${tipHeight}.` : `${netLabel} tip verified.`);
      setLog("ok", res);
    });
  }

  async function onGenerateWif() {
    if (isMainnetBlocked()) {
      setNotice("danger", "Mainnet is fail-closed: WIF generation is disabled on btc-mainnet.");
      render();
      return;
    }
    const name = ui.keygenForm.fileName.trim();
    if (!name) {
      setNotice("warn", "Enter a .wif filename (e.g. bob.wif or alice.wif) to generate inside btcDir.");
      render();
      return;
    }
    const netLabel = profileNetworkLabel(ui.config.profile);
    await runBusy(async () => {
      const res = await apiJson("POST", "/api/btc/keygen", {
        profile: ui.config.profile,
        name,
      });
      ui.lastKeygen = {
        keyFile: res.keyFile,
        pubkey: res.pubkey,
        address: res.address,
        network: res.network,
      };
      if (res.keyFile) ui.opForm.signerFile = res.keyFile;
      if (res.pubkey) {
        if (ui.createForm.role === "bob") {
          ui.createForm.bobBtcPubkey = res.pubkey;
          ui.encodeForm.bobBtcPubkey = res.pubkey;
        } else {
          ui.createForm.aliceBtcPubkey = res.pubkey;
        }
      }
      if (res.address && !ui.opForm.btcTo.trim()) {
        ui.opForm.btcTo = res.address;
      }
      setNotice("ok", `Generated 0600 ${netLabel} signer file ${res.keyFile} and filled pubkey (WIF stays on disk only).`);
      setLog("ok", res);
    });
  }

  async function onParseV4() {
    const code = ui.v4Input.trim();
    if (!code) {
      setNotice("warn", "Paste a no1dinv1:... v4 code or JSON text first.");
      render();
      return;
    }
    await runBusy(async () => {
      const res = await apiJson("POST", "/api/btc/invitation/parse", { code });
      fillFromInvitePayload(res, { setAliceRole: true });
      setNotice("ok", "Parsed Bitcoin v4 code and populated swap creation fields.");
      setLog("ok", res);
    });
  }

  async function onEncodeV4() {
    if (isMainnetBlocked()) {
      setNotice("danger", "Mainnet is fail-closed: cannot encode btc-mainnet v4 codes.");
      render();
      return;
    }
    const ef = ui.encodeForm;
    if (!ef.bobNoid.trim() || !ef.bobBtcPubkey.trim()) {
      setNotice("warn", "Bob NOID address and Bob compressed 33-byte BTC pubkey are required to build a v4 code.");
      render();
      return;
    }
    if (!ef.noidAmount.trim() || !ef.btcAmount.trim()) {
      setNotice("warn", "Both NOID amount and BTC amount are required to build a v4 code.");
      render();
      return;
    }
    await runBusy(async () => {
      const res = await apiJson("POST", "/api/btc/invitation/encode", {
        profile: ui.config.profile,
        noidAmount: ef.noidAmount.trim(),
        btcAmount: ef.btcAmount.trim(),
        bobNoid: ef.bobNoid.trim(),
        bobBtcPubkey: ef.bobBtcPubkey.trim(),
      });
      fillFromInvitePayload(res, { setAliceRole: false });
      const canonical = (res && (res.canonicalCode || res.code)) || ui.v4Box.code;
      let copied = false;
      if (canonical && typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        try {
          await navigator.clipboard.writeText(String(canonical));
          copied = true;
        } catch {
          copied = false;
        }
      }
      if (copied && typeof H.toast === "function") H.toast("Bitcoin v4 code copied");
      setNotice("ok", copied ? "Built and copied canonical Bitcoin v4 code." : "Built canonical Bitcoin v4 code.");
      setLog("ok", res);
    });
  }

  async function onCreateSwap() {
    if (isMainnetBlocked()) {
      setNotice("danger", "Mainnet is fail-closed: cannot create live Bitcoin Mainnet swaps.");
      render();
      return;
    }
    const cf = ui.createForm;
    const isAlice = cf.role === "alice";
    const isBob = cf.role === "bob";

    if (!cf.id.trim()) {
      setNotice("warn", "Enter a swap id (letters, digits, '.', '_' or '-', max 64 chars).");
      render();
      return;
    }
    if (!cf.noidAmount.trim() || !cf.btcAmount.trim()) {
      setNotice("warn", "Both NOID amount and BTC amount are required.");
      render();
      return;
    }
    if (!cf.bobNoid.trim()) {
      setNotice("warn", "Bob NOID address is required.");
      render();
      return;
    }
    if (isAlice && !cf.aliceNoid.trim()) {
      setNotice("warn", "Alice NOID address is required when creating an Alice swap.");
      render();
      return;
    }
    if (!cf.aliceBtcPubkey.trim() || !cf.bobBtcPubkey.trim()) {
      setNotice("warn", "Both Alice and Bob compressed 33-byte BTC pubkeys (66 hex chars) are required.");
      render();
      return;
    }
    if (!cf.locktime.trim()) {
      setNotice("warn", "Bitcoin CLTV block-height locktime (e.g. tip + 24) is required.");
      render();
      return;
    }

    let parsedBundle;
    if (isBob) {
      if (!cf.bundleText.trim()) {
        setNotice("warn", "Counterparty Bundle JSON is required when creating a Bob swap.");
        render();
        return;
      }
      try {
        parsedBundle = JSON.parse(cf.bundleText.trim());
      } catch {
        setNotice("danger", "Bundle text must be valid JSON.");
        render();
        return;
      }
    }

    await runBusy(async () => {
      const body = {
        id: cf.id.trim(),
        role: cf.role,
        profile: ui.config.profile,
        noidAmount: cf.noidAmount.trim(),
        btcAmount: cf.btcAmount.trim(),
        aliceNoid: isAlice ? cf.aliceNoid.trim() : undefined,
        bobNoid: cf.bobNoid.trim(),
        aliceBtcPubkey: cf.aliceBtcPubkey.trim(),
        bobBtcPubkey: cf.bobBtcPubkey.trim(),
        hCreate: isAlice ? (cf.hCreate.trim() || undefined) : undefined,
        locktime: cf.locktime.trim(),
        bundle: isBob ? parsedBundle : undefined,
        receiptFile: isBob ? (cf.receiptFile.trim() || undefined) : undefined,
        noidRpc: isAlice ? (ui.config.noidRpc.trim() || undefined) : undefined,
        allowPlainHttp: isAlice && ui.config.profile !== "btc-mainnet" ? Boolean(ui.config.allowPlainHttp) : undefined,
      };
      const res = await apiJson("POST", "/api/btc/swaps/create", body);
      ui.createForm.bundleText = "";
      if (res && typeof res.bundleJson === "string" && res.bundleJson.trim()) {
        ui.lastCreatedBundle = {
          swapId: (res.swap && res.swap.id) || body.id,
          bundleFile: res.bundleFile || `${body.id}.bundle.json`,
          bundleJson: res.bundleJson,
        };
      } else if (isBob) {
        ui.lastCreatedBundle = null;
      }
      if (res && res.swap && res.swap.id) {
        ui.selectedSwapId = res.swap.id;
        ui.selectedSwap = res.swap;
        syncReplaceTxidForSwap(res.swap, true);
      }
      setNotice("ok", `Created Bitcoin swap ${res && res.swap ? res.swap.id : body.id}.`);
      setLog("ok", res);
      const cap = await apiJson("GET", "/api/btc/state");
      ui.capabilities = cap;
      ui.loadedOnce = true;
      ui.swaps = Array.isArray(cap.swaps) ? cap.swaps : [];
      if (ui.selectedSwapId) {
        const latest = ui.swaps.find((s) => s && s.id === ui.selectedSwapId);
        if (latest) {
          ui.selectedSwap = latest;
          syncReplaceTxidForSwap(latest, false);
        }
      }
    });
  }

  async function onClearIntent() {
    const swap = ui.selectedSwap;
    if (!swap || !swap.pendingIntent) return;
    if (isSwapMainnetBlocked(swap)) {
      setNotice("danger", "Mainnet is fail-closed: clearing pending intent is disabled on btc-mainnet.");
      render();
      return;
    }
    await runBusy(async () => {
      const res = await apiJson("POST", "/api/btc/swaps/intent", {
        id: swap.id,
        op: "clear",
      });
      if (res && res.swap) {
        updateSwapInList(res.swap);
      } else {
        await loadSwapDetail(swap.id);
      }
      setNotice("ok", `Cleared pending intent for ${swap.id}.`);
      setLog("ok", res);
    });
  }

  async function onVerifyEquiv() {
    const swap = ui.selectedSwap;
    if (!swap) return;
    if (isSwapMainnetBlocked(swap)) {
      setNotice("danger", "Mainnet is fail-closed: equivalence verification is disabled on btc-mainnet.");
      render();
      return;
    }
    const rf = ui.opForm.receiptFile.trim();
    if (!rf) {
      setNotice("warn", "Enter a RISC Zero equivalence receipt filename inside btcDir (e.g. alice.receipt.bin).");
      render();
      return;
    }
    await runBusy(async () => {
      const res = await apiJson("POST", "/api/btc/swaps/verify-equiv", {
        id: swap.id,
        receiptFile: rf,
      });
      if (res && res.swap) updateSwapInList(res.swap);
      setNotice("ok", `Verified equivalence proof receipt for ${swap.id} against pinned image ID.`);
      setLog("ok", res);
    });
  }

  async function onTick(write) {
    const swap = ui.selectedSwap;
    if (!swap) return;
    if (isSwapMainnetBlocked(swap)) {
      setNotice("danger", "Mainnet is fail-closed: Tick is disabled on btc-mainnet.");
      render();
      return;
    }
    if (!ui.config.noidRpc.trim()) {
      setNotice("warn", "Parano1d NOID RPC URL is required to run Tick.");
      render();
      return;
    }
    await runBusy(async () => {
      const body = {
        id: swap.id,
        write: Boolean(write),
        noidRpc: ui.config.noidRpc.trim(),
        noidRpc2: ui.config.noidRpc2.trim() || undefined,
        allowSingleNode: swap.profile !== "btc-mainnet" ? Boolean(ui.config.allowSingleNode) : false,
        allowPlainHttp: swap.profile !== "btc-mainnet" ? Boolean(ui.config.allowPlainHttp) : false,
      };
      if (ui.config.btcRpc.trim()) {
        body.btcRpc = ui.config.btcRpc.trim();
      } else {
        if (ui.config.apiUrl.trim()) body.btcEsplora = ui.config.apiUrl.trim();
        body.btcEsplora2 = ui.config.apiFallbackUrl.trim() ? ui.config.apiFallbackUrl.trim() : null;
      }
      const res = await apiJson("POST", "/api/btc/swaps/tick", body);
      if (res && res.swap) updateSwapInList(res.swap);
      setNotice("ok", `Tick (${write ? "--write" : "read-only"}) completed for ${swap.id}.`);
      setLog("ok", res);
    });
  }

  async function onLiveStatus() {
    const swap = ui.selectedSwap;
    if (!swap) return;
    if (isSwapMainnetBlocked(swap)) {
      setNotice("danger", "Mainnet is fail-closed: Live Status is disabled on btc-mainnet.");
      render();
      return;
    }
    await runBusy(async () => {
      const body = {
        id: swap.id,
        ...explorerFields(swap.profile),
        lock: ui.opForm.lockOutpoint.trim() || undefined,
      };
      const res = await apiJson("POST", "/api/btc/swaps/status", body);
      if (res && res.swap) updateSwapInList(res.swap);
      setNotice("ok", `Fetched live Bitcoin HTLC status for ${swap.id}.`);
      setLog("ok", res);
    });
  }

  function currentActionSpec() {
    return HTLC_ACTIONS.find((a) => a.id === ui.opForm.action) || HTLC_ACTIONS[0];
  }

  function actionLabelForSwap(spec, swap) {
    if (spec && spec.id === "claim_noid" && swap && swap.role === "alice") {
      return "Refund NOID (Alice external wallet)";
    }
    return spec ? spec.label : "";
  }

  function expectedConfirmForActive() {
    const swap = ui.selectedSwap;
    if (!swap || !swap.expectedConfirms) return "";
    const spec = currentActionSpec();
    if (spec.id === "claim_noid") {
      const key = swap.role === "alice" ? "refund_noid" : "claim_noid";
      return swap.expectedConfirms[key] || "";
    }
    return swap.expectedConfirms[spec.expectedKey] || "";
  }

  async function onHtlcAction(send) {
    const swap = ui.selectedSwap;
    if (!swap) return;
    if (isSwapMainnetBlocked(swap)) {
      setNotice("danger", "Mainnet is fail-closed: cannot execute Mainnet Bitcoin HTLC actions.");
      render();
      return;
    }
    const spec = currentActionSpec();
    const actionLabel = actionLabelForSwap(spec, swap);
    const backendAction = spec.id;
    const expected = expectedConfirmForActive();

    if (backendAction === "claim_noid") {
      if (
        swap.role === "alice" &&
        !swap.hasSealedWallet &&
        !(ui.capabilities && ui.capabilities.walletConfigured)
      ) {
        setNotice(
          "warn",
          "Alice's Parano1d refund requires either a sealed swap wallet or a server-configured --wallet-path (otherwise run swap-cli btc claim --wallet ... externally)."
        );
        render();
        return;
      }
      if (!ui.config.noidRpc.trim()) {
        setNotice("warn", `Parano1d NOID RPC URL is required for ${actionLabel}.`);
        render();
        return;
      }
    } else {
      if (!ui.opForm.signerFile.trim()) {
        setNotice("warn", "Enter the 0600 .wif signer filename inside btcDir before running lock/claim/refund.");
        render();
        return;
      }
      if ((backendAction === "claim" || backendAction === "refund") && !ui.opForm.btcTo.trim()) {
        const prefixHint = swap.profile === "btc-mainnet" ? "Mainnet bc1..." : "Signet tb1...";
        setNotice("warn", `Enter a ${prefixHint} payout address (--to) for ${actionLabel}.`);
        render();
        return;
      }
    }

    if (send && (!expected || ui.opForm.typedConfirm.trim() !== expected)) {
      setNotice("danger", `Typed confirmation must match "${expected}" exactly before live send.`);
      render();
      return;
    }

    await runBusy(async () => {
      const body = {
        id: swap.id,
        action: backendAction,
        send: Boolean(send),
      };
      if (send) body.typedConfirm = ui.opForm.typedConfirm.trim();

      if (backendAction === "claim_noid") {
        body.noidRpc = ui.config.noidRpc.trim();
        if (ui.config.noidRpc2.trim()) body.noidRpc2 = ui.config.noidRpc2.trim();
        if (ui.opForm.noidTo.trim()) body.to = ui.opForm.noidTo.trim();
        if (swap.profile !== "btc-mainnet") {
          if (ui.config.allowSingleNode) body.allowSingleNode = true;
          if (ui.config.allowPlainHttp) body.allowPlainHttp = true;
        }
      } else {
        body.keyFile = ui.opForm.signerFile.trim();
        if (backendAction === "claim" || backendAction === "refund") {
          body.to = ui.opForm.btcTo.trim();
          if (ui.opForm.lockOutpoint.trim()) body.lock = ui.opForm.lockOutpoint.trim();
        }
        Object.assign(body, explorerFields(swap.profile));
        if (ui.opForm.feeRate.trim()) body.feeRate = ui.opForm.feeRate.trim();
        const effectiveMaxFee = ui.opForm.maxFeeRate.trim() || ui.config.maxFeeRate.trim();
        if (effectiveMaxFee) body.maxFeeRate = effectiveMaxFee;
        if (ui.opForm.replace) {
          body.replace = true;
          if (backendAction === "lock" && ui.opForm.replaceTxid.trim()) {
            body.txid = ui.opForm.replaceTxid.trim();
          }
        }
      }

      const res = await apiJson("POST", "/api/btc/swaps/action", body);
      ui.opForm.typedConfirm = "";
      if (res && res.swap) updateSwapInList(res.swap);
      setNotice("ok", `${actionLabel} (${send ? "LIVE SEND" : "dry-run"}) succeeded for ${swap.id}.`);
      setLog("ok", res);
    });
  }

  function renderBanners() {
    const list = [];

    if (isMainnetBlocked() || isSwapMainnetBlocked(ui.selectedSwap)) {
      list.push(
        makeEl(
          "div",
          { id: "btc-mainnet-banner", class: "btc-banner danger", role: "alert" },
          makeEl("div", { class: "btc-banner-title", text: "MAINNET FAIL-CLOSED: LIVE BITCOIN MAINNET SWAPS BLOCKED" }),
          makeEl("div", {
            class: "btc-banner-body",
            text: "BTC_MAINNET_ENABLED is false on this server: btc-mainnet refuses fail-closed. Mainnet invitations, keygen, tip checks, swap creation, tick, status, and broadcasts are blocked.",
          })
        )
      );
    }

    if (ui.capabilities && !ui.capabilities.btcDirConfigured) {
      list.push(
        makeEl(
          "div",
          { id: "btc-dir-banner", class: "btc-banner warn" },
          makeEl("div", { class: "btc-banner-title", text: "Bitcoin Swap Directory Not Configured" }),
          makeEl("div", {
            class: "btc-banner-body",
            text: "Start standalone server with --btc-dir DIR (or --run DIR) to persist .btc.json swaps and 0600 .wif signer files on disk. Code parsing and encoding work now.",
          })
        )
      );
    }

    if (ui.capabilities && ui.capabilities.passphraseStatus && !ui.capabilities.passphraseStatus.ready) {
      list.push(
        makeEl(
          "div",
          { id: "btc-pass-banner", class: "btc-banner warn" },
          makeEl("div", { class: "btc-banner-title", text: "Server Signing Store Locked / Unavailable" }),
          makeEl("div", {
            class: "btc-banner-body",
            text: `${ui.capabilities.passphraseStatus.reason || "Server signing store unavailable."} Read-only parse, tip, status, and non-sealing checks remain available.`,
          })
        )
      );
    }

    if (ui.notice) {
      list.push(
        makeEl(
          "div",
          {
            id: "btc-notice-banner",
            class: `btc-banner ${ui.notice.kind || ""}`,
            role: ui.notice.kind === "danger" || ui.notice.kind === "warn" ? "alert" : "status",
          },
          makeEl("div", { class: "btc-banner-body", text: ui.notice.text })
        )
      );
    }

    return makeEl("div", { class: "btc-banners" }, ...list);
  }

  function renderConfigCard() {
    const mainnetSelected = ui.config.profile === "btc-mainnet";
    const netLabel = profileNetworkLabel(ui.config.profile);
    const primaryPh = mainnetSelected ? MAINNET_PRIMARY_EXPLORER : SIGNET_PRIMARY_EXPLORER;
    const fallbackPh = mainnetSelected ? MAINNET_FALLBACK_EXPLORER : SIGNET_FALLBACK_EXPLORER;
    const feePh = mainnetSelected ? MAINNET_DEFAULT_MAX_FEE_RATE : SIGNET_DEFAULT_MAX_FEE_RATE;
    const backendMainnetBlocked = Boolean(ui.capabilities && ui.capabilities.mainnetBlocked === true);
    const profileSel = makeEl(
      "select",
      {
        id: "btc-profile-select",
        class: "btc-select",
        name: "btc_profile",
        onchange: (ev) => {
          applyProfileChange(ev.target.value);
          render();
        },
      },
      ...profilesShown().map((p) => {
        const label =
          p === "btc-signet"
            ? "Signet (btc-signet)"
            : p === "btc-regtest"
              ? "Regtest (btc-regtest)"
              : backendMainnetBlocked
                ? "Mainnet (btc-mainnet — fail-closed)"
                : "Mainnet (btc-mainnet)";
        return makeEl("option", { value: p, selected: ui.config.profile === p ? true : null, text: label });
      })
    );
    profileSel.value = ui.config.profile;

    const apiUrlInput = makeEl("input", {
      id: "btc-api-url",
      class: "btc-input",
      type: "text",
      name: "btc_api_url",
      value: ui.config.apiUrl,
      placeholder: primaryPh,
      oninput: (ev) => {
        ui.config.apiUrl = ev.target.value;
      },
    });
    apiUrlInput.value = ui.config.apiUrl;

    const apiFallbackInput = makeEl("input", {
      id: "btc-api-fallback-url",
      class: "btc-input",
      type: "text",
      name: "btc_api_fallback_url",
      value: ui.config.apiFallbackUrl,
      placeholder: fallbackPh,
      oninput: (ev) => {
        ui.config.apiFallbackUrl = ev.target.value;
      },
    });
    apiFallbackInput.value = ui.config.apiFallbackUrl;

    const maxFeeInput = makeEl("input", {
      id: "btc-max-fee-rate",
      class: "btc-input",
      type: "text",
      name: "btc_max_fee_rate",
      value: ui.config.maxFeeRate,
      placeholder: feePh,
      oninput: (ev) => {
        ui.config.maxFeeRate = ev.target.value;
        ui.opForm.maxFeeRate = ev.target.value;
      },
    });
    maxFeeInput.value = ui.config.maxFeeRate;

    const noidRpcInput = makeEl("input", {
      id: "btc-noid-rpc",
      class: "btc-input",
      type: "text",
      name: "btc_noid_rpc",
      value: ui.config.noidRpc,
      placeholder: "http://127.0.0.1:18443 or https://...",
      oninput: (ev) => {
        ui.config.noidRpc = ev.target.value;
      },
    });
    noidRpcInput.value = ui.config.noidRpc;

    const noidRpc2Input = makeEl("input", {
      id: "btc-noid-rpc-secondary",
      class: "btc-input",
      type: "text",
      name: "btc_noid_rpc_2",
      value: ui.config.noidRpc2,
      placeholder: "Optional secondary Parano1d RPC URL",
      oninput: (ev) => {
        ui.config.noidRpc2 = ev.target.value;
      },
    });
    noidRpc2Input.value = ui.config.noidRpc2;

    const btcRpcInput = makeEl("input", {
      id: "btc-rpc-primary",
      class: "btc-input",
      type: "text",
      name: "btc_rpc",
      value: ui.config.btcRpc,
      placeholder: "Optional Regtest bitcoind RPC URL",
      oninput: (ev) => {
        ui.config.btcRpc = ev.target.value;
      },
    });
    btcRpcInput.value = ui.config.btcRpc;

    const requireDualChk = makeEl("input", {
      id: "btc-require-dual",
      type: "checkbox",
      name: "btc_require_dual",
      checked: ui.config.requireDual ? true : null,
      disabled: mainnetSelected ? true : null,
      onchange: (ev) => {
        ui.config.requireDual = Boolean(ev.target.checked);
      },
    });

    const singleNodeChk = makeEl("input", {
      id: "btc-allow-single-node",
      type: "checkbox",
      name: "btc_allow_single_node",
      checked: !mainnetSelected && ui.config.allowSingleNode ? true : null,
      disabled: mainnetSelected ? true : null,
      onchange: (ev) => {
        ui.config.allowSingleNode = Boolean(ev.target.checked);
      },
    });

    const plainHttpChk = makeEl("input", {
      id: "btc-allow-plain-http",
      type: "checkbox",
      name: "btc_allow_plain_http",
      checked: !mainnetSelected && ui.config.allowPlainHttp ? true : null,
      disabled: mainnetSelected ? true : null,
      onchange: (ev) => {
        ui.config.allowPlainHttp = Boolean(ev.target.checked);
      },
    });

    const tipBtn = makeEl("button", {
      id: "btc-tip-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.busy || isMainnetBlocked() ? true : null,
      onclick: () => onCheckTip(),
      text: `Check ${netLabel} Tip`,
    });

    const wifFileInput = makeEl("input", {
      id: "btc-wif-name",
      class: "btc-input",
      type: "text",
      name: "btc_wif_name",
      value: ui.keygenForm.fileName,
      placeholder: "e.g. bob.wif",
      oninput: (ev) => {
        ui.keygenForm.fileName = ev.target.value;
      },
    });
    wifFileInput.value = ui.keygenForm.fileName;

    const keygenBtn = makeEl("button", {
      id: "btc-keygen-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.busy || isMainnetBlocked() ? true : null,
      onclick: () => onGenerateWif(),
      text: `Generate ${netLabel} WIF File`,
    });

    const keygenNetLabel = ui.lastKeygen ? profileNetworkLabel(ui.lastKeygen.network === "mainnet" ? "btc-mainnet" : ui.lastKeygen.network === "regtest" ? "btc-regtest" : "btc-signet") : netLabel;
    const keygenSummary = ui.lastKeygen
      ? makeEl(
          "div",
          { id: "btc-keygen-result", class: "btc-code-box" },
          makeEl("div", { class: "btc-kv-k", text: `Created 0600 ${keygenNetLabel} signer file: ${ui.lastKeygen.keyFile} (WIF stays on disk only)` }),
          makeEl("div", { class: "btc-code-text", text: `Pubkey: ${ui.lastKeygen.pubkey} | Address: ${ui.lastKeygen.address}` })
        )
      : null;

    return makeEl(
      "section",
      { class: "btc-card" },
      makeEl(
        "div",
        { class: "btc-card-head" },
        makeEl("h3", { text: `Profile, Dual-Explorer Verification & ${netLabel} WIF` }),
        tipBtn
      ),
      makeEl(
        "div",
        { class: "btc-form-grid" },
        makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-profile-select", text: "Bitcoin Profile" }), profileSel),
        makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-api-url", text: `Primary ${netLabel} Explorer (apiUrl)` }), apiUrlInput),
        makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-api-fallback-url", text: `Fallback ${netLabel} Explorer (apiFallbackUrl)` }), apiFallbackInput),
        makeEl(
          "div",
          { class: "btc-field" },
          makeEl("label", { for: "btc-max-fee-rate", text: "Max Fee Rate (--max-fee-rate sat/vB)" }),
          maxFeeInput,
          makeEl("span", {
            class: "btc-hint",
            text: mainnetSelected
              ? "Default 200 sat/vB on Mainnet (50 sat/vB on Signet)."
              : "Default 50 sat/vB on Signet (200 sat/vB on Mainnet). Lower if testnet fee estimates spike.",
          })
        ),
        makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-noid-rpc", text: "Parano1d (NOID) Primary RPC" }), noidRpcInput),
        makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-noid-rpc-secondary", text: "Parano1d Secondary RPC" }), noidRpc2Input),
        makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-rpc-primary", text: "Bitcoin RPC (Regtest optional)" }), btcRpcInput)
      ),
      makeEl(
        "div",
        { class: "btc-check-row" },
        makeEl("label", { class: "btc-check" }, requireDualChk, "Mainnet/Signet: --require-dual (2 independent explorers; mandatory on Mainnet)"),
        makeEl("label", { class: "btc-check" }, singleNodeChk, "Signet/Regtest: --single-node-ok (disabled on Mainnet)"),
        makeEl("label", { class: "btc-check" }, plainHttpChk, "Signet/Regtest: --allow-plain-http (non-loopback HTTP RPC)")
      ),
      makeEl(
        "div",
        { class: "btc-keygen-row" },
        makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-wif-name", text: `New 0600 ${netLabel} .wif Signer Filename (inside btcDir)` }), wifFileInput),
        keygenBtn
      ),
      keygenSummary
    );
  }

  function renderInvitationCard() {
    const codeArea = makeEl("textarea", {
      id: "btc-v4-code",
      class: "btc-textarea",
      name: "btc_v4_code",
      placeholder: "Paste no1dinv1:... v4 code or JSON",
      oninput: (ev) => {
        ui.v4Input = ev.target.value;
      },
    });
    codeArea.value = ui.v4Input;

    const parseBtn = makeEl("button", {
      id: "btc-inv-parse-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.busy ? true : null,
      onclick: () => onParseV4(),
      text: "Parse v4 Code",
    });

    const mkEncInput = (id, name, label, placeholder, key) => {
      const inp = makeEl("input", {
        id,
        class: "btc-input",
        type: "text",
        name,
        placeholder,
        value: ui.encodeForm[key],
        oninput: (ev) => {
          ui.encodeForm[key] = ev.target.value;
        },
      });
      inp.value = ui.encodeForm[key];
      return makeEl("div", { class: "btc-field" }, makeEl("label", { for: id, text: label }), inp);
    };

    const encodeBtn = makeEl("button", {
      id: "btc-inv-encode-btn",
      type: "button",
      class: "btc-btn-primary",
      disabled: ui.busy || isMainnetBlocked() ? true : null,
      onclick: () => onEncodeV4(),
      text: "Build & Copy v4 Code",
    });

    const copyCanonicalBtn = makeEl("button", {
      id: "btc-inv-copy-btn",
      type: "button",
      class: "btn ghost sm",
      onclick: () => copyString(ui.v4Box.code, "Bitcoin v4 code"),
      text: "Copy Code",
    });

    const canonicalBox = makeEl(
      "div",
      { id: "btc-inv-canonical-box", class: "btc-code-box", hidden: ui.v4Box.code ? null : true },
      makeEl("div", { class: "btc-kv-k", text: ui.v4Box.summary ? `Canonical v4 code (${ui.v4Box.summary})` : "Canonical v4 code" }),
      makeEl("div", { id: "btc-inv-canonical-text", class: "btc-code-text", text: ui.v4Box.code }),
      makeEl("div", { class: "btc-btn-row" }, copyCanonicalBtn)
    );

    return makeEl(
      "section",
      { class: "btc-card" },
      makeEl("div", { class: "btc-card-head" }, makeEl("h3", { text: "Bitcoin v4 Exchange Code (no1dinv1:)" }), parseBtn),
      makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-v4-code", text: "Paste v4 code or JSON" }), codeArea),
      canonicalBox,
      makeEl(
        "div",
        { class: "btc-form-grid" },
        mkEncInput("btc-enc-bob-noid", "btc_enc_bob_noid", "Bob NOID address (for v4 code)", "o1... Parano1d address", "bobNoid"),
        mkEncInput("btc-enc-bob-pubkey", "btc_enc_bob_pubkey", "Bob compressed BTC pubkey (33 bytes)", "66-hex compressed pubkey (02.../03...)", "bobBtcPubkey"),
        mkEncInput("btc-enc-noid-amt", "btc_enc_noid_amt", "NOID amount (required)", "e.g. 10", "noidAmount"),
        mkEncInput("btc-enc-btc-amt", "btc_enc_btc_amt", "BTC amount (required)", "e.g. 0.001", "btcAmount")
      ),
      makeEl("div", { class: "btc-btn-row" }, encodeBtn)
    );
  }

  function renderCreateCard() {
    const cf = ui.createForm;
    const isAlice = cf.role === "alice";
    const isBob = cf.role === "bob";

    const roleSel = makeEl(
      "select",
      {
        id: "btc-create-role",
        class: "btc-select",
        name: "btc_create_role",
        onchange: (ev) => {
          ui.createForm.role = ev.target.value;
          ui.keygenForm.fileName = ev.target.value === "alice" ? "alice.wif" : "bob.wif";
          render();
        },
      },
      makeEl("option", { value: "alice", selected: isAlice ? true : null, text: "Alice (locks NOID, claims BTC)" }),
      makeEl("option", { value: "bob", selected: isBob ? true : null, text: "Bob (locks BTC, claims NOID)" })
    );
    roleSel.value = cf.role;

    const mkField = (id, name, label, placeholder, key, opts = {}) => {
      const inp = makeEl("input", {
        id,
        class: "btc-input",
        type: "text",
        name,
        placeholder,
        value: cf[key],
        disabled: opts.disabled ? true : null,
        oninput: (ev) => {
          ui.createForm[key] = ev.target.value;
        },
      });
      inp.value = cf[key];
      return makeEl("div", { class: opts.full ? "btc-field full" : "btc-field" }, makeEl("label", { for: id, text: label }), inp);
    };

    const bundleArea = makeEl("textarea", {
      id: "btc-create-bundle-json",
      class: "btc-textarea",
      name: "btc_bundle_json",
      disabled: isAlice ? true : null,
      placeholder: isBob
        ? "Paste Alice's .bundle.json content (required for Bob)"
        : "Bob only (not used when creating an Alice swap)",
      oninput: (ev) => {
        ui.createForm.bundleText = ev.target.value;
      },
    });
    bundleArea.value = cf.bundleText;

    const createBtn = makeEl("button", {
      id: "btc-create-submit",
      type: "button",
      class: "btc-btn-primary",
      disabled: ui.busy || isMainnetBlocked() ? true : null,
      onclick: () => onCreateSwap(),
      text: "Create Bitcoin Swap",
    });

    return makeEl(
      "section",
      { class: "btc-card" },
      makeEl("div", { class: "btc-card-head" }, makeEl("h3", { text: "Create Bitcoin Swap (.btc.json)" })),
      makeEl(
        "div",
        { class: "btc-form-grid" },
        mkField("btc-create-id", "btc_swap_id", "Swap ID", ui.config.profile === "btc-mainnet" ? "mainnet-btc-1" : "signet-btc-1", "id"),
        makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-create-role", text: "Role" }), roleSel),
        mkField("btc-create-noid-amt", "btc_noid_amount", "NOID amount", "10", "noidAmount"),
        mkField("btc-create-btc-amt", "btc_btc_amount", "BTC amount", "0.001", "btcAmount"),
        mkField(
          "btc-create-alice-noid",
          "btc_alice_noid",
          isAlice ? "Alice NOID address (required)" : "Alice NOID address (from bundle)",
          isAlice ? "Required for Alice" : "Derived from bundle for Bob",
          "aliceNoid",
          { disabled: isBob }
        ),
        mkField("btc-create-bob-noid", "btc_bob_noid", "Bob NOID address", "o1... Bob NOID address", "bobNoid"),
        mkField("btc-create-alice-pubkey", "btc_alice_pubkey", "Alice compressed BTC pubkey (33 bytes)", "66-hex compressed pubkey (02.../03...)", "aliceBtcPubkey"),
        mkField("btc-create-bob-pubkey", "btc_bob_pubkey", "Bob compressed BTC pubkey (33 bytes)", "66-hex compressed pubkey (02.../03...)", "bobBtcPubkey"),
        mkField("btc-create-hcreate", "btc_h_create", "h_create tip height (optional)", "Auto-queries NOID RPC if blank", "hCreate", { disabled: isBob }),
        mkField("btc-create-locktime", "btc_locktime", "CLTV block-height locktime", "Bitcoin CLTV block height (e.g. 330100)", "locktime"),
        mkField(
          "btc-create-receipt-file",
          "btc_create_receipt_file",
          "Optional equiv receipt filename (Bob only)",
          "e.g. alice.receipt.bin inside btcDir",
          "receiptFile",
          { disabled: isAlice }
        )
      ),
      makeEl(
        "div",
        { class: "btc-field full" },
        makeEl("label", {
          for: "btc-create-bundle-json",
          text: isBob ? "Counterparty Bundle JSON (required for Bob)" : "Counterparty Bundle JSON (Bob only)",
        }),
        bundleArea
      ),
      makeEl("p", {
        class: "btc-hint",
        text: `Bob must verify Alice's RISC Zero SHA-256 <-> Poseidon2b equivalence receipt (pinned image ID ${shortHexId(PINNED_EQUIV_IMAGE_ID)}) either here or via Verify Equiv Receipt before locking BTC.`,
      }),
      makeEl("div", { class: "btc-btn-row" }, createBtn),
      ui.lastCreatedBundle && ui.lastCreatedBundle.bundleJson
        ? makeEl(
            "div",
            { id: "btc-created-bundle-box", class: "btc-code-box" },
            makeEl("div", {
              class: "btc-kv-k",
              text: `Alice Counterparty Bundle JSON (${ui.lastCreatedBundle.bundleFile || `${ui.lastCreatedBundle.swapId}.bundle.json`}) — hand to Bob`,
            }),
            makeEl("pre", { id: "btc-created-bundle-text", class: "btc-code-text", text: ui.lastCreatedBundle.bundleJson }),
            makeEl(
              "div",
              { class: "btc-btn-row" },
              makeEl("button", {
                id: "btc-copy-bundle-btn",
                type: "button",
                class: "btn ghost sm",
                onclick: () => copyString(ui.lastCreatedBundle.bundleJson, "Counterparty Bundle JSON"),
                text: "Copy Bundle JSON",
              })
            )
          )
        : null
    );
  }

  function renderSwapListCard() {
    const items = [];
    if (!ui.swaps.length) {
      items.push(makeEl("p", { class: "btc-hint", text: ui.loading ? "Loading Bitcoin swaps..." : "No .btc.json swaps in the configured Bitcoin directory yet." }));
    } else {
      for (const sw of ui.swaps) {
        if (!sw || typeof sw !== "object") continue;
        if (sw.error) {
          items.push(makeEl("div", { class: "btc-banner danger" }, makeEl("div", { class: "btc-banner-body", text: `${sw.id || sw.file}: ${sw.error}` })));
          continue;
        }
        const selected = ui.selectedSwapId === sw.id;
        const eqOk = Boolean(sw.equivStatus && sw.equivStatus.validForProfile);
        items.push(
          makeEl(
            "button",
            {
              type: "button",
              class: selected ? "btc-swap-item selected" : "btc-swap-item",
              onclick: () => {
                ui.selectedSwapId = sw.id;
                ui.selectedSwap = sw;
                ui.opForm.typedConfirm = "";
                syncReplaceTxidForSwap(sw, true);
                loadSwapDetail(sw.id).then(() => render()).catch(() => render());
                render();
              },
            },
            makeEl(
              "div",
              { class: "btc-swap-item-top" },
              makeEl("span", { class: "btc-swap-id", text: sw.id }),
              makeEl(
                "div",
                { class: "btc-btn-row" },
                makeEl("span", { class: "btc-pill", text: sw.role }),
                makeEl("span", { class: "btc-pill asset-btc", text: "BTC" }),
                makeEl("span", { class: eqOk ? "btc-pill ok" : "btc-pill warn", text: eqOk ? "Equiv OK" : "Equiv Unverified" }),
                makeEl("span", { class: sw.isTerminal ? "btc-pill ok" : "btc-pill warn", text: sw.phase })
              )
            ),
            makeEl(
              "div",
              { class: "btc-swap-meta" },
              makeEl("span", { text: `${sw.noidAmount} NOID <-> ${sw.btcAmount} BTC` }),
              makeEl("span", { text: sw.profile })
            )
          )
        );
      }
    }

    return makeEl(
      "section",
      { class: "btc-card" },
      makeEl("div", { class: "btc-card-head" }, makeEl("h3", { text: `Bitcoin Swaps (${ui.swaps.length})` })),
      makeEl("div", { id: "btc-swap-list", class: "btc-swap-list" }, ...items)
    );
  }

  function renderEquivBox(swap) {
    const eq = swap && swap.equivStatus ? swap.equivStatus : null;
    const pinnedHex = (eq && eq.pinnedImageId) || (ui.capabilities && ui.capabilities.equivImageId) || PINNED_EQUIV_IMAGE_ID;
    const pinnedShort = shortHexId(pinnedHex);
    const verifiedPinned = Boolean(eq && eq.verified && eq.imageIdMatchesPinned);
    const validForProfile = Boolean(eq && eq.validForProfile);
    const skippedRegtest = Boolean(eq && eq.skippedRegtestOnly);

    const boxCls = verifiedPinned ? "btc-equiv-box ok" : skippedRegtest ? "btc-equiv-box warn" : "btc-equiv-box danger";
    const statusText = verifiedPinned
      ? `Verified & pinned to ${pinnedShort} (receipt SHA-256: ${shortHexId(eq.receiptSha256 || "")})`
      : skippedRegtest
        ? `Regtest skip recorded (not valid on Signet/Mainnet; pinned image ID ${pinnedShort})`
        : `Unverified — Bob must verify Alice's RISC Zero receipt against pinned image ID ${pinnedShort} before locking BTC.`;

    const receiptInp = makeEl("input", {
      id: "btc-receipt-file",
      class: "btc-input",
      type: "text",
      name: "btc_receipt_file",
      value: ui.opForm.receiptFile,
      disabled: swap.role !== "bob" || (eq && eq.verified) || isSwapMainnetBlocked(swap) ? true : null,
      placeholder: "e.g. alice.receipt.bin",
      oninput: (ev) => {
        ui.opForm.receiptFile = ev.target.value;
      },
    });
    receiptInp.value = ui.opForm.receiptFile;

    const verifyBtn = makeEl("button", {
      id: "btc-verify-equiv-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.busy || isSwapMainnetBlocked(swap) || swap.role !== "bob" || Boolean(eq && eq.verified) ? true : null,
      onclick: () => onVerifyEquiv(),
      text: "Verify Equiv Receipt",
    });

    return makeEl(
      "div",
      { id: "btc-equiv-box", class: boxCls },
      makeEl(
        "div",
        { class: "btc-swap-item-top" },
        makeEl("div", { class: "btc-banner-title", text: "SHA-256 <-> Poseidon2b Equivalence Attestation" }),
        makeEl("span", {
          id: "btc-equiv-badge",
          class: validForProfile ? (verifiedPinned ? "btc-pill ok" : "btc-pill warn") : "btc-pill danger",
          text: verifiedPinned ? `Verified (${pinnedShort})` : skippedRegtest ? "Regtest Skipped" : "Unverified",
        })
      ),
      makeEl("div", { class: "btc-banner-body", text: statusText }),
      makeEl(
        "div",
        { class: "btc-keygen-row" },
        makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-receipt-file", text: "Equiv Receipt Filename (inside btcDir)" }), receiptInp),
        verifyBtn
      )
    );
  }

  function renderFundNoidBox(swap) {
    const fn = swap && swap.fundNoid;
    if (!fn) return null;
    const isAliceInitial = swap.role === "alice" && swap.phase === "created";
    const contractRoot = fn.contractRoot || fn.contract_root || "";
    const amountMicro = fn.amountMicronoid || fn.amount_micronoid || "";
    const amountNoid = fn.amountNoid || swap.noidAmount || "";
    const maxFeeNoid = fn.maxFeeNoid || swap.maxFeeNoid || "";

    return makeEl(
      "div",
      { id: "btc-fundnoid-card", class: "btc-fundnoid" },
      makeEl("div", {
        class: "btc-banner-title",
        text: isAliceInitial
          ? "Action Needed (Alice): External FundNoid Required"
          : "Alice External Parano1d FundNoid Reference",
      }),
      makeEl("p", {
        class: "btc-hint",
        text:
          fn.instruction ||
          "Alice must fund the Parano1d HTLC externally using the exact contract_root and amount_micronoid below, then run Tick (--write) to record 18-block finality.",
      }),
      makeEl("div", { class: "btc-kv-k", text: "contract_root (Parano1d o1... address)" }),
      makeEl(
        "div",
        { class: "btc-copy-row" },
        makeEl("div", { id: "btc-fundnoid-root", class: "btc-mono-val", text: contractRoot }),
        makeEl("button", {
          id: "btc-copy-fundnoid-root",
          type: "button",
          class: "btn ghost sm",
          onclick: () => copyString(contractRoot, "contract_root"),
          text: "Copy",
        })
      ),
      makeEl("div", { class: "btc-kv-k", text: `amount_micronoid (${amountNoid} NOID${maxFeeNoid ? `; max fee ${maxFeeNoid} NOID` : ""})` }),
      makeEl(
        "div",
        { class: "btc-copy-row" },
        makeEl("div", { id: "btc-fundnoid-amount", class: "btc-mono-val", text: amountMicro }),
        makeEl("button", {
          id: "btc-copy-fundnoid-amount",
          type: "button",
          class: "btn ghost sm",
          onclick: () => copyString(amountMicro, "amount_micronoid"),
          text: "Copy",
        })
      )
    );
  }

  function renderPendingIntentBox(swap) {
    const pi = swap && swap.pendingIntent;
    if (!pi) return null;
    const clearBtn = makeEl("button", {
      id: "btc-clear-intent-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.busy || isSwapMainnetBlocked(swap) ? true : null,
      onclick: () => onClearIntent(),
      text: "Clear Pending Intent",
    });
    const detail = pi.note ? `Kind: ${pi.kind} (${pi.note})` : `Kind: ${pi.kind}`;
    return makeEl(
      "div",
      { id: "btc-pending-intent-card", class: "btc-banner warn", role: "alert" },
      makeEl(
        "div",
        { class: "btc-swap-item-top" },
        makeEl("div", { class: "btc-banner-title", text: `Pending Intent Active: ${pi.kind}` }),
        clearBtn
      ),
      makeEl("div", {
        class: "btc-banner-body",
        text: `${detail}. Run Tick --write first if a transaction may have broadcast.`,
      })
    );
  }

  function renderInspectorCard() {
    const swap = ui.selectedSwap;
    if (!swap) {
      return makeEl(
        "section",
        { id: "btc-inspector", class: "btc-card" },
        makeEl("div", { class: "btc-card-head" }, makeEl("h3", { text: "Active Bitcoin Swap Inspector" })),
        makeEl("p", { class: "btc-hint", text: "Select or create a Bitcoin swap to inspect P2WSH HTLC details, equivalence proof status, external FundNoid instructions, local Tick/Status, and guarded HTLC actions." })
      );
    }

    const kv = (k, v) => makeEl("div", { class: "btc-kv-item" }, makeEl("span", { class: "btc-kv-k", text: k }), makeEl("span", { class: "btc-kv-v", text: v || "—" }));

    const nextBox = swap.nextAction
      ? makeEl(
          "div",
          { class: swap.nextAction.kind === "done" ? "btc-banner ok" : "btc-banner warn" },
          makeEl("div", { class: "btc-banner-title", text: `Next step: ${swap.nextAction.label}` }),
          makeEl("div", { class: "btc-banner-body", text: swap.nextAction.detail })
        )
      : null;

    const pendingIntentBox = renderPendingIntentBox(swap);

    const tickReadBtn = makeEl("button", {
      id: "btc-tick-read-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.busy || isSwapMainnetBlocked(swap) ? true : null,
      onclick: () => onTick(false),
      text: "Tick (read)",
    });
    const tickWriteBtn = makeEl("button", {
      id: "btc-tick-write-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.busy || isSwapMainnetBlocked(swap) ? true : null,
      onclick: () => onTick(true),
      text: "Tick --write",
    });
    const statusBtn = makeEl("button", {
      id: "btc-status-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.busy || isSwapMainnetBlocked(swap) ? true : null,
      onclick: () => onLiveStatus(),
      text: "Live Status",
    });

    const actionSel = makeEl(
      "select",
      {
        id: "btc-action-kind",
        class: "btc-select",
        name: "btc_htlc_action",
        onchange: (ev) => {
          ui.opForm.action = ev.target.value;
          ui.opForm.typedConfirm = "";
          if (ui.opForm.action === "lock" && ui.opForm.replace && !ui.opForm.replaceTxid.trim() && swap.observedFundingTxid) {
            ui.opForm.replaceTxid = String(swap.observedFundingTxid);
          }
          render();
        },
      },
      ...HTLC_ACTIONS.map((a) => {
        const label = actionLabelForSwap(a, swap);
        return makeEl("option", { value: a.id, selected: ui.opForm.action === a.id ? true : null, text: label });
      })
    );
    actionSel.value = ui.opForm.action;

    const isClaimNoid = ui.opForm.action === "claim_noid";
    const needsBtcTo = ui.opForm.action === "claim" || ui.opForm.action === "refund";
    const aliceRefundNeedsWallet =
      isClaimNoid &&
      swap.role === "alice" &&
      !swap.hasSealedWallet &&
      !(ui.capabilities && ui.capabilities.walletConfigured);

    const signerInp = makeEl("input", {
      id: "btc-op-signer-file",
      class: "btc-input",
      type: "text",
      name: "btc_signer_file",
      value: ui.opForm.signerFile,
      placeholder: "e.g. bob.wif",
      oninput: (ev) => {
        ui.opForm.signerFile = ev.target.value;
      },
    });
    signerInp.value = ui.opForm.signerFile;

    const swapIsMainnet = swap.profile === "btc-mainnet";
    const btcToInp = makeEl("input", {
      id: "btc-op-btc-to",
      class: "btc-input",
      type: "text",
      name: "btc_payout_to",
      value: ui.opForm.btcTo,
      placeholder: swapIsMainnet ? "bc1... Mainnet payout address" : "tb1... Signet payout address",
      oninput: (ev) => {
        ui.opForm.btcTo = ev.target.value;
      },
    });
    btcToInp.value = ui.opForm.btcTo;

    const noidToInp = makeEl("input", {
      id: "btc-op-noid-to",
      class: "btc-input",
      type: "text",
      name: "noid_payout_to",
      value: ui.opForm.noidTo,
      placeholder: "Optional o1... Parano1d payout address override",
      oninput: (ev) => {
        ui.opForm.noidTo = ev.target.value;
      },
    });
    noidToInp.value = ui.opForm.noidTo;

    const feeRateInp = makeEl("input", {
      id: "btc-op-fee-rate",
      class: "btc-input",
      type: "text",
      name: "btc_op_fee_rate",
      value: ui.opForm.feeRate,
      placeholder: "Optional sat/vB",
      oninput: (ev) => {
        ui.opForm.feeRate = ev.target.value;
      },
    });
    feeRateInp.value = ui.opForm.feeRate;

    const maxFeeRateInp = makeEl("input", {
      id: "btc-op-max-fee-rate",
      class: "btc-input",
      type: "text",
      name: "btc_op_max_fee_rate",
      value: ui.opForm.maxFeeRate,
      placeholder: swapIsMainnet ? "200 (sat/vB)" : "50 (sat/vB)",
      oninput: (ev) => {
        ui.opForm.maxFeeRate = ev.target.value;
      },
    });
    maxFeeRateInp.value = ui.opForm.maxFeeRate;

    const lockOutpointInp = makeEl("input", {
      id: "btc-op-lock-outpoint",
      class: "btc-input",
      type: "text",
      name: "btc_op_lock_outpoint",
      value: ui.opForm.lockOutpoint,
      placeholder: "Optional txid:vout",
      oninput: (ev) => {
        ui.opForm.lockOutpoint = ev.target.value;
      },
    });
    lockOutpointInp.value = ui.opForm.lockOutpoint;

    const replaceTxidInp = makeEl("input", {
      id: "btc-op-replace-txid",
      class: "btc-input",
      type: "text",
      name: "op_replace_txid",
      value: ui.opForm.replaceTxid,
      placeholder: "64-hex pending funding txid (optional)",
      oninput: (ev) => {
        ui.opForm.replaceTxid = ev.target.value;
      },
    });
    replaceTxidInp.value = ui.opForm.replaceTxid;

    const replaceChk = makeEl("input", {
      id: "btc-op-replace",
      type: "checkbox",
      name: "btc_op_replace",
      checked: ui.opForm.replace ? true : null,
      onchange: (ev) => {
        ui.opForm.replace = Boolean(ev.target.checked);
        if (ui.opForm.replace && !ui.opForm.replaceTxid.trim() && swap.observedFundingTxid) {
          ui.opForm.replaceTxid = String(swap.observedFundingTxid);
        }
        render();
      },
    });

    const dryRunBtn = makeEl("button", {
      id: "btc-action-dryrun-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.busy || isSwapMainnetBlocked(swap) || aliceRefundNeedsWallet ? true : null,
      onclick: () => onHtlcAction(false),
      text: "Dry-Run (send: false)",
    });

    const expected = expectedConfirmForActive();
    const confirmMatched = Boolean(expected) && ui.opForm.typedConfirm.trim() === expected;

    const sendBtn = makeEl("button", {
      id: "btc-action-send-btn",
      type: "button",
      class: "btc-btn-danger",
      disabled: ui.busy || isSwapMainnetBlocked(swap) || aliceRefundNeedsWallet || !confirmMatched ? true : null,
      onclick: () => onHtlcAction(true),
      text: "Live Send (send: true)",
    });

    const confirmInp = makeEl("input", {
      id: "btc-live-confirm-text",
      class: "btc-input",
      type: "text",
      name: "btc_live_confirm",
      value: ui.opForm.typedConfirm,
      placeholder: "Type exact confirmation phrase above to unlock send",
      oninput: (ev) => {
        ui.opForm.typedConfirm = ev.target.value;
        const matchedNow = Boolean(expected) && ui.opForm.typedConfirm.trim() === expected;
        const btn = byId("btc-action-send-btn");
        if (btn) {
          const dis = ui.busy || isSwapMainnetBlocked(swap) || aliceRefundNeedsWallet || !matchedNow;
          btn.disabled = dis;
          if (dis) btn.setAttribute("disabled", "");
          else btn.removeAttribute("disabled");
        }
      },
    });
    confirmInp.value = ui.opForm.typedConfirm;

    const aliceWalletBanner = aliceRefundNeedsWallet
      ? makeEl(
          "div",
          { id: "btc-alice-refund-wallet-banner", class: "btc-banner warn", role: "alert" },
          makeEl("div", { class: "btc-banner-title", text: "External Parano1d Wallet Required for Alice Refund NOID" }),
          makeEl("div", {
            class: "btc-banner-body",
            text: "Alice's Parano1d refund requires either a sealed swap wallet or a server-configured --wallet-path. Run external swap-cli btc claim --wallet <path> (or restart standalone server with --wallet-path) to refund NOID after deadline.",
          })
        )
      : null;

    const claimNoidNote = isClaimNoid
      ? makeEl("p", {
          class: "btc-hint",
          text:
            swap.role === "alice"
              ? "Refund NOID submits a post-deadline recovery close to Parano1d RPC (requires server --wallet-path or sealed wallet)."
              : "Claim NOID submits Bob's claim to Parano1d RPC using the revealed swap preimage learned from Bitcoin.",
        })
      : null;

    return makeEl(
      "section",
      { id: "btc-inspector", class: "btc-card" },
      makeEl(
        "div",
        { class: "btc-card-head" },
        makeEl("h3", { text: `Active Swap: ${swap.id}` }),
        makeEl(
          "div",
          { class: "btc-btn-row" },
          makeEl("span", { class: "btc-pill", text: swap.role }),
          makeEl("span", { class: "btc-pill asset-btc", text: "BTC" }),
          makeEl("span", { class: swap.isTerminal ? "btc-pill ok" : "btc-pill warn", text: swap.phase })
        )
      ),
      nextBox,
      pendingIntentBox,
      makeEl(
        "div",
        { class: "btc-kv" },
        kv("Profile / Network", `${swap.profile} (${swap.network})`),
        kv("NOID Amount", `${swap.noidAmount} NOID (${swap.amountMicronoid} micro)`),
        kv("BTC Amount", `${swap.btcAmount} BTC (${swap.sats} sats)`),
        kv("Implied Rate", swap.impliedNoidPerBtc ? `${swap.impliedNoidPerBtc} NOID / BTC` : "—"),
        kv("P2WSH HTLC Address", swap.p2wshAddress),
        kv("CLTV Locktime (height)", swap.locktime != null ? String(swap.locktime) : "—"),
        kv("Alice BTC Pubkey", swap.aliceBtcPubkey),
        kv("Bob BTC Pubkey", swap.bobBtcPubkey),
        kv("Alice NOID", swap.aliceNoid),
        kv("Bob NOID", swap.bobNoid),
        kv("Observed BTC Outpoint", swap.observedOutpoint || "None"),
        kv("Pending Intent", swap.pendingIntent ? `${swap.pendingIntent.kind}${swap.pendingIntent.note ? ` (${swap.pendingIntent.note})` : ""}` : "None")
      ),
      renderEquivBox(swap),
      renderFundNoidBox(swap),
      makeEl("div", { class: "btc-btn-row" }, tickReadBtn, tickWriteBtn, statusBtn),
      makeEl(
        "div",
        { class: "btc-form-grid" },
        makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-action-kind", text: "HTLC Operation" }), actionSel),
        !isClaimNoid
          ? makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-op-signer-file", text: "Signer .wif Filename (inside btcDir)" }), signerInp)
          : null,
        needsBtcTo
          ? makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-op-btc-to", text: swapIsMainnet ? "Mainnet BTC Payout Address (bc1...)" : "Signet BTC Payout Address (tb1...)" }), btcToInp)
          : null,
        isClaimNoid
          ? makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-op-noid-to", text: "Parano1d NOID Payout Address Override (optional o1...)" }), noidToInp)
          : null,
        !isClaimNoid
          ? makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-op-fee-rate", text: "Fee Rate Override (sat/vB)" }), feeRateInp)
          : null,
        !isClaimNoid
          ? makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-op-max-fee-rate", text: "Max Fee Rate Cap (sat/vB)" }), maxFeeRateInp)
          : null,
        ui.opForm.action === "claim" || ui.opForm.action === "refund"
          ? makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-op-lock-outpoint", text: "Lock Outpoint Override (TXID:VOUT)" }), lockOutpointInp)
          : null,
        ui.opForm.action === "lock" && ui.opForm.replace
          ? makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-op-replace-txid", text: "Funding Txid (--txid)" }), replaceTxidInp)
          : null
      ),
      !isClaimNoid ? makeEl("label", { class: "btc-check" }, replaceChk, "RBF fee bump (--replace)") : null,
      aliceWalletBanner,
      claimNoidNote,
      makeEl("div", { class: "btc-btn-row" }, dryRunBtn),
      makeEl(
        "div",
        { class: "btc-send-guard" },
        makeEl("div", { class: "btc-kv-k", text: "Required typed confirmation to unlock Live Send (send: true)" }),
        makeEl("div", { id: "btc-expected-confirm", class: "btc-confirm-expected", text: expected || "Unavailable" }),
        makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-live-confirm-text", text: "Type exact confirmation phrase above" }), confirmInp),
        makeEl("div", { class: "btc-btn-row" }, sendBtn)
      )
    );
  }

  function renderLogCard() {
    const cls = ui.log.kind === "ok" ? "btc-log ok" : ui.log.kind === "err" ? "btc-log err" : "btc-log";
    return makeEl(
      "section",
      { class: "btc-card" },
      makeEl("div", { class: "btc-card-head" }, makeEl("h3", { text: "Sanitized Bitcoin Output & Log" })),
      makeEl("pre", { id: "btc-log", class: cls, text: ui.log.text })
    );
  }

  function render() {
    if (!rootEl) rootEl = byId("btc-root");
    if (!rootEl) return;
    setHidden(rootEl, !ui.open);
    syncToggleButtons();
    if (!ui.open) return;

    const passReady = Boolean(ui.capabilities && ui.capabilities.passphraseReady);
    const passPill = ui.capabilities
      ? makeEl("span", {
          id: "btc-pass-pill",
          class: passReady ? "btc-pill ok" : "btc-pill warn",
          text: passReady ? "Signing Store Ready" : "Locked",
        })
      : makeEl("span", { id: "btc-pass-pill", class: "btc-pill", text: ui.loading ? "Loading..." : "Offline" });

    const refreshBtn = makeEl("button", {
      id: "btc-refresh-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.loading || ui.busy ? true : null,
      onclick: () => refresh(),
      text: "Refresh Bitcoin",
    });

    const closeBtn = makeEl("button", {
      id: "btc-close-btn",
      type: "button",
      class: "btn ghost sm",
      onclick: () => close(),
      text: "Close",
    });

    const head = makeEl(
      "header",
      { class: "btc-head" },
      makeEl(
        "div",
        { class: "btc-title-wrap" },
        makeEl("h2", { class: "btc-title" }, "Bitcoin Atomic Swaps ", makeEl("span", { class: "btc-pill asset-btc", text: "P2WSH HTLC" })),
        makeEl("p", {
          class: "btc-subtitle",
          text: "Bridge-free NOID <-> BTC P2WSH HTLC atomic swaps with RISC Zero SHA-256 <-> Poseidon2b equivalence proof verification.",
        })
      ),
      makeEl("div", { class: "btc-head-tools" }, passPill, refreshBtn, closeBtn)
    );

    const bodyGrid = makeEl(
      "div",
      { class: "btc-grid" },
      makeEl("div", { class: "btc-col" }, renderConfigCard(), renderInvitationCard(), renderCreateCard()),
      makeEl("div", { class: "btc-col" }, renderSwapListCard(), renderInspectorCard(), renderLogCard())
    );

    const shell = makeEl("div", { class: "btc-shell" }, head, renderBanners(), bodyGrid);
    rootEl.textContent = "";
    rootEl.appendChild(shell);
  }

  function hideBtcSurface() {
    for (const id of ["btc-toggle", "pg-btc-toggle"]) {
      const btn = byId(id);
      if (btn && typeof btn.remove === "function") btn.remove();
    }
    const root = byId("btc-root");
    if (root) {
      root.textContent = "";
      root.hidden = true;
    }
  }

  function init(helpers = {}) {
    H = helpers || {};
    rootEl = byId("btc-root");
    if (!btcUiEnabled()) {
      ui.open = false;
      hideBtcSurface();
      return;
    }
    if (!ui.loadedOnce) {
      applyProfileChange(startOnMainnet() ? "btc-mainnet" : "btc-signet");
    }
    const btn = byId("btc-toggle");
    if (btn && !btn.dataset.btcWired) {
      btn.dataset.btcWired = "1";
      btn.addEventListener("click", () => toggle());
    }
    syncToggleButtons();
  }

  async function open() {
    if (!btcUiEnabled()) return getState();
    ui.open = true;
    render();
    if (!ui.loadedOnce && !ui.loading) {
      await refresh();
    }
    return getState();
  }

  async function openSwap(id) {
    if (!btcUiEnabled()) return getState();
    const targetId = typeof id === "string" ? id.trim() : "";
    ui.open = true;
    if (targetId) {
      ui.selectedSwapId = targetId;
      const existing = ui.swaps.find((s) => s && s.id === targetId && !s.error);
      if (existing) {
        ui.selectedSwap = existing;
        syncReplaceTxidForSwap(existing, true);
      }
    }
    render();
    if (!ui.loadedOnce && !ui.loading) {
      await refresh();
    }
    if (targetId) {
      ui.selectedSwapId = targetId;
      try {
        await loadSwapDetail(targetId);
      } catch {
        // Ignore detail fetch error; fallback to list entry if present.
      }
      render();
    }
    return getState();
  }

  function close() {
    ui.open = false;
    if (!btcUiEnabled()) return getState();
    render();
    if (typeof H.onClose === "function") H.onClose();
    return getState();
  }

  async function toggle() {
    if (!btcUiEnabled()) return getState();
    if (ui.open) return close();
    return open();
  }

  async function openWithInvite(payload) {
    if (!btcUiEnabled()) return getState();
    const isBobTaker = Boolean(
      payload &&
        typeof payload === "object" &&
        (payload.taker_role === "bob" || (payload.fields && payload.fields.taker_role === "bob")),
    );
    fillFromInvitePayload(payload, { setAliceRole: !isBobTaker });
    setNotice(
      "ok",
      isBobTaker
        ? "Loaded Bitcoin sell-NOID quote into Create Swap form as Bob (paste Alice's bundle JSON to proceed)."
        : "Loaded Bitcoin v4 code into Create Swap form.",
    );
    setLog("ok", payload);
    ui.open = true;
    render();
    if (!ui.loadedOnce && !ui.loading) {
      await refresh();
    }
    return getState();
  }

  function getState() {
    return {
      open: ui.open,
      loading: ui.loading,
      busy: ui.busy,
      loadedOnce: ui.loadedOnce,
      capabilities: ui.capabilities,
      swaps: ui.swaps,
      selectedSwapId: ui.selectedSwapId,
      selectedSwap: ui.selectedSwap,
      profile: ui.config.profile,
      apiUrl: ui.config.apiUrl,
      apiFallbackUrl: ui.config.apiFallbackUrl,
      requireDual: ui.config.requireDual,
      maxFeeRate: ui.config.maxFeeRate,
      mainnetBlocked: isMainnetBlocked(),
      lastTip: ui.lastTip,
      lastKeygen: ui.lastKeygen ? { ...ui.lastKeygen } : null,
      lastCreatedBundle: ui.lastCreatedBundle ? { ...ui.lastCreatedBundle } : null,
      createForm: { ...ui.createForm },
      opForm: { ...ui.opForm },
      notice: ui.notice,
      log: { ...ui.log },
    };
  }

  window.NoidBtcPanel = {
    init,
    toggle,
    open,
    openSwap,
    close,
    openWithInvite,
    refresh,
    getState,
  };
})();
