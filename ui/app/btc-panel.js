/* noid-swap Bitcoin atomic swap panel (window.NoidBtcPanel).
 * Single-focus consumer UI (Active swaps / New Bitcoin swap / Settings & network)
 * matching the plain-English Solana & EVM experience, with all advanced controls tucked
 * into collapsed folds and every protocol/security invariant preserved fail-closed.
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
  const LOCKTIME_OFFSETS = {
    "btc-mainnet": 24,
    "btc-signet": 18,
    "btc-regtest": 12,
  };
  const PINNED_EQUIV_IMAGE_ID = "3db04660b47ca7edb887ad08561640db73aa936ab527d2ba5fd967bac1233027";
  const DEFAULT_PROFILES = ["btc-mainnet", "btc-signet", "btc-regtest"];
  const HTLC_ACTIONS = [
    { id: "lock", label: "Lock BTC (Bob)", consumerLabel: "Lock Bitcoin", expectedKey: "lock" },
    { id: "claim", label: "Claim BTC (Alice reveal)", consumerLabel: "Claim Bitcoin", expectedKey: "claim" },
    { id: "refund", label: "Refund BTC (Bob after CLTV)", consumerLabel: "Refund Bitcoin", expectedKey: "refund" },
    { id: "claim_noid", label: "Claim NOID (Parano1d)", consumerLabel: "Claim NOID", expectedKey: "claim_noid" },
  ];

  let H = {};
  let rootEl = null;

  const release = () =>
    (typeof window !== "undefined" && window.NoidRelease) ||
    (typeof globalThis !== "undefined" && globalThis.NoidRelease) ||
    {};
  const btcUiEnabled = () => release().BTC_UI_ENABLED === true;
  const startOnMainnet = () => release().BTC_START_ON_MAINNET === true;
  const testNetworksHidden = () => release().TEST_NETWORKS_HIDDEN === true && !(typeof window !== "undefined" && window.NoidShowTestNetworks === true);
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
    activeTab: "swaps", // "swaps" | "new" | "settings"
    tabChosenByUser: false,
    noidPayoutPrefilled: false,
    capabilities: null,
    swaps: [],
    selectedSwapId: null,
    selectedSwap: null,
    lastTip: null,
    lastKeygen: null, // { keyFile, pubkey, address, network }
    lastCreatedBundle: null, // { swapId, bundleFile, bundleJson }
    notice: null, // { kind: "ok"|"warn"|"danger", text: string }
    log: { kind: "", text: "Ready." },
    qrOpen: {},
    folds: {
      advanced: false,
      createAdvanced: false,
      invitePaste: false,
      inviteShare: false,
    },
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
      actionSwapId: null,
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
      else if (k === "open") {
        node.open = true;
        node.setAttribute("open", "");
      }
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

  // Shows another tab of the drawn screen without drawing it again: only `hidden` and `aria-selected` change, so typed fields stay and the screen does not blink.
  function showTabInPlace(next) {
    if (!rootEl || !ui.open || typeof rootEl.querySelector !== "function") return false;
    const views = { swaps: rootEl.querySelector("#btc-panel-swaps"), new: rootEl.querySelector("#btc-panel-new"), settings: rootEl.querySelector("#btc-panel-settings") };
    if (!views.swaps || !views.new || !views.settings || !rootEl.querySelector("#btc-subnav")) return false;
    for (const [id, view] of Object.entries(views)) setHidden(view, id !== next);
    for (const id of Object.keys(views)) {
      const b = rootEl.querySelector(`#btc-tab-${id}`);
      if (b) b.setAttribute("aria-selected", id === next ? "true" : "false");
    }
    return true;
  }

  function setTab(tabId, userInitiated = true) {
    if (tabId !== "swaps" && tabId !== "new" && tabId !== "settings") return;
    ui.activeTab = tabId;
    if (userInitiated) ui.tabChosenByUser = true;
    if (!showTabInPlace(tabId)) render();
  }

  function syncToggleButtons() {
    for (const id of ["btc-toggle", "pg-btc-toggle"]) {
      const btn = byId(id);
      if (btn) btn.setAttribute("aria-expanded", ui.open ? "true" : "false");
    }
  }

  function profileNetworkLabel(profile) {
    if (profile === "btc-mainnet") return "Mainnet";
    if (profile === "btc-regtest") return "Regtest";
    return "Signet";
  }

  function rolePlainLabel(role) {
    return role === "bob" ? "Buying NOID with BTC" : "Selling NOID for BTC";
  }

  function phasePlainLabel(phase, role) {
    switch (phase) {
      case "created":
        return role === "alice" ? "Waiting for NOID deposit" : "Waiting for seller's proof & NOID";
      case "noid_funded":
        return role === "bob" ? "NOID locked — ready to lock BTC" : "NOID locked — waiting for BTC";
      case "btc_locked":
        return role === "alice" ? "BTC locked — ready to claim" : "BTC locked — waiting for claim";
      case "btc_claimed":
        return role === "bob" ? "BTC claimed — ready to claim NOID" : "BTC claimed";
      case "settled":
      case "done":
      case "completed":
        return "Complete";
      case "refunded":
        return "Refunded";
      case "aborted":
        return "Cancelled";
      default:
        return phase ? String(phase) : "In progress";
    }
  }

  function swapStepIndex(swap) {
    if (!swap) return 0;
    const p = String(swap.phase || "");
    if (p === "settled" || p === "done" || p === "completed" || p === "refunded" || swap.isTerminal) return 4;
    if (p === "btc_claimed") return 3;
    if (p === "btc_locked") return 3;
    if (p === "noid_funded") return 2;
    if (swap.role === "bob" && swap.equivStatus && swap.equivStatus.validForProfile) return 1;
    return 1;
  }

  function recommendedActionForSwap(swap) {
    if (!swap) return "lock";
    const nextKind = swap.nextAction && typeof swap.nextAction.kind === "string" ? swap.nextAction.kind : "";
    if (nextKind === "lock" || nextKind === "lock_btc") return "lock";
    if (nextKind === "claim" || nextKind === "claim_btc") return "claim";
    if (nextKind === "refund" || nextKind === "refund_btc") return "refund";
    if (nextKind === "claim_noid" || nextKind === "refund_noid") return "claim_noid";
    const p = String(swap.phase || "");
    if (swap.role === "bob") {
      if (p === "btc_claimed") return "claim_noid";
      if (p === "btc_locked") return "refund";
      return "lock";
    }
    if (p === "btc_locked") return "claim";
    return "claim";
  }

  function syncActionForSwap(swap, force = false) {
    if (!swap || !swap.id) return;
    if (force || ui.opForm.actionSwapId !== swap.id) {
      ui.opForm.action = recommendedActionForSwap(swap);
      ui.opForm.actionSwapId = swap.id;
    }
  }

  function generateAutoSwapId(profile) {
    const netShort = profile === "btc-mainnet" ? "btc" : profile === "btc-regtest" ? "regtest-btc" : "signet-btc";
    const stamp = new Date().toISOString().slice(2, 10).replace(/-/g, "");
    const rand = Math.floor(Math.random() * 0xffff)
      .toString(16)
      .padStart(4, "0");
    return `${netShort}-${stamp}-${rand}`;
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

  /** CSP-safe inline SVG QR toggle box via window.No1dQr.renderSvgElement; gracefully no-ops when absent. */
  function renderQrControl(idSuffix, value, caption, swapId, opts = {}) {
    const qrApi =
      typeof window !== "undefined" &&
      window.No1dQr &&
      typeof window.No1dQr.renderSvgElement === "function"
        ? window.No1dQr
        : null;
    const raw = typeof value === "string" ? value.trim() : "";
    if (!qrApi || !raw) return null;
    let svgEl = null;
    try {
      const qrOpts = {};
      if (caption) {
        qrOpts.label = caption;
        qrOpts.ariaLabel = caption;
      }
      if (opts && typeof opts.chain === "string" && opts.chain) {
        qrOpts.chain = opts.chain;
      }
      svgEl = qrApi.renderSvgElement(raw, Object.keys(qrOpts).length ? qrOpts : undefined);
    } catch {
      return null;
    }
    if (!svgEl || typeof svgEl !== "object") return null;
    const qrScope = swapId || (ui.selectedSwap && ui.selectedSwap.id) || ui.selectedSwapId || "";
    const qrKey = `${qrScope}:${idSuffix}`;
    const hasSaved = Object.prototype.hasOwnProperty.call(ui.qrOpen, qrKey);
    const isOpen = hasSaved ? Boolean(ui.qrOpen[qrKey]) : Boolean(opts && opts.defaultOpen);
    const amountText = opts && typeof opts.amountText === "string" ? opts.amountText.trim() : "";
    return makeEl(
      "details",
      {
        id: `btc-qr-${idSuffix}`,
        class: "btc-qr-fold",
        open: isOpen ? true : null,
        ontoggle: (ev) => {
          ui.qrOpen[qrKey] = Boolean(ev && ev.target && ev.target.open);
        },
      },
      makeEl("summary", { text: "QR code" }),
      makeEl(
        "div",
        { class: "btc-qr-box" },
        makeEl("div", { class: "btc-qr-svg" }, svgEl),
        makeEl(
          "div",
          { class: "btc-qr-meta" },
          makeEl("span", { class: "btc-qr-title", text: caption || "Scan from mobile wallet" }),
          amountText ? makeEl("span", { class: "btc-qr-amt", text: amountText }) : null,
          makeEl("span", { class: "btc-qr-note", text: "QR encodes address only — enter exact amount in your wallet" })
        )
      )
    );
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
        const explicitBobNoid = f.bob_noid || f.bobNoid || "";
        const explicitBobPubkey = f.bob_btc_pubkey || f.bobBtcPubkey || payload.bob_pubkey || "";
        ui.createForm.bobNoid = explicitBobNoid ? String(explicitBobNoid) : "";
        ui.createForm.bobBtcPubkey = explicitBobPubkey ? String(explicitBobPubkey) : "";
      }

      if (amtNoid) ui.encodeForm.noidAmount = String(amtNoid);
      if (amtBtc) ui.encodeForm.btcAmount = String(amtBtc);

      const summaryParts = [
        profileNetworkLabel(profile),
        "Buying NOID",
        amtNoid ? `${amtNoid} NOID` : null,
        amtBtc ? `${amtBtc} BTC` : null,
        f.implied_noid_per_btc ? `${f.implied_noid_per_btc} NOID/BTC` : null,
        alicePubkey ? `Seller ${shortHexId(alicePubkey)}` : null,
      ].filter(Boolean);
      ui.v4Box.summary = summaryParts.join(" · ");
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
      profileNetworkLabel(profile),
      amtNoid ? `${amtNoid} NOID` : null,
      amtBtc ? `${amtBtc} BTC` : null,
      f.implied_noid_per_btc ? `${f.implied_noid_per_btc} NOID/BTC` : null,
      bobPubkey ? `Buyer ${shortHexId(bobPubkey)}` : null,
    ].filter(Boolean);
    ui.v4Box.summary = summaryParts.join(" · ");
  }

  async function prefillFromSettings() {
    if (ui.config.noidRpc.trim() && ui.config.noidRpc2.trim() && ui.noidPayoutPrefilled) return;
    try {
      const r = await apiJson("GET", "/api/settings");
      const s = r && r.settings;
      if (!s || typeof s !== "object") return;
      if (s.noid_mode === "remote") {
        // Remote Parano1d mode: never silently fall back to local 127.0.0.1:9601.
        ui.config.remoteNoidAck = s.noid_remote_ack === true;
        if (s.noid_remote_ack === true) {
          if (!ui.config.noidRpc.trim() && typeof s.noid_remote_rpc === "string" && s.noid_remote_rpc.trim() && !s.noid_remote_rpc.includes("…")) {
            ui.config.noidRpc = s.noid_remote_rpc.trim();
          }
          if (!ui.config.noidRpc2.trim() && typeof s.noid_remote_rpc2 === "string" && s.noid_remote_rpc2.trim() && !s.noid_remote_rpc2.includes("…")) {
            ui.config.noidRpc2 = s.noid_remote_rpc2.trim();
          }
        }
      } else {
        ui.config.remoteNoidAck = false;
        if (!ui.config.noidRpc.trim() && typeof s.noid_rpc === "string" && s.noid_rpc.trim()) {
          ui.config.noidRpc = s.noid_rpc.trim();
        }
        if (!ui.config.noidRpc2.trim() && typeof s.noid_rpc2 === "string" && s.noid_rpc2.trim()) {
          ui.config.noidRpc2 = s.noid_rpc2.trim();
        }
      }
      if (!ui.noidPayoutPrefilled) {
        ui.noidPayoutPrefilled = true;
        if (typeof s.noid_payout === "string" && s.noid_payout.trim()) {
          if (ui.createForm.role === "alice" && !ui.createForm.aliceNoid.trim()) {
            ui.createForm.aliceNoid = s.noid_payout.trim();
          } else if (ui.createForm.role === "bob" && !ui.createForm.bobNoid.trim()) {
            ui.createForm.bobNoid = s.noid_payout.trim();
          }
        }
      }
    } catch {
      /* standalone mode or test router without /api/settings */
    }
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
      syncActionForSwap(detail.swap, false);
      ui.swaps = ui.swaps.map((s) => (s && s.id === detail.swap.id ? detail.swap : s));
    }
  }

  function updateSwapInList(updated) {
    if (!updated || !updated.id) return;
    ui.selectedSwap = updated;
    syncReplaceTxidForSwap(updated, false);
    syncActionForSwap(updated, false);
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
      const [cap] = await Promise.all([apiJson("GET", "/api/btc/state"), prefillFromSettings()]);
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
          syncActionForSwap(still, false);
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
          syncActionForSwap(firstValid, true);
        }
      }
      if (!ui.tabChosenByUser) {
        ui.activeTab = ui.swaps.length > 0 ? "swaps" : "new";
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
      if (tipHeight !== null && !ui.createForm.locktime.trim()) {
        const offset = LOCKTIME_OFFSETS[ui.config.profile] || 24;
        ui.createForm.locktime = String(Number(tipHeight) + offset);
      }
      setNotice("ok", tipHeight !== null ? `${netLabel} tip verified at height ${tipHeight}.` : `${netLabel} tip verified.`);
      setLog("ok", res);
    });
  }

  function applyKeygenResult(res) {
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
  }

  async function onGenerateWif(customName) {
    if (isMainnetBlocked()) {
      setNotice("danger", "Mainnet is fail-closed: Bitcoin key generation is disabled on btc-mainnet.");
      render();
      return;
    }
    const name = (typeof customName === "string" ? customName : ui.keygenForm.fileName).trim();
    if (!name) {
      setNotice("warn", "Enter a Bitcoin key filename (e.g. bob.wif or alice.wif) to generate.");
      render();
      return;
    }
    const netLabel = profileNetworkLabel(ui.config.profile);
    await runBusy(async () => {
      const res = await apiJson("POST", "/api/btc/keygen", {
        profile: ui.config.profile,
        name,
      });
      applyKeygenResult(res);
      setNotice("ok", `Bitcoin swap wallet ready (${netLabel}).`);
      setLog("ok", res);
    });
  }

  async function onParseV4() {
    const code = ui.v4Input.trim();
    if (!code) {
      setNotice("warn", "Paste an invitation code first.");
      render();
      return;
    }
    await runBusy(async () => {
      const res = await apiJson("POST", "/api/btc/invitation/parse", { code });
      fillFromInvitePayload(res, { setAliceRole: true });
      setNotice("ok", "Invitation loaded into the form below.");
      setLog("ok", res);
    });
  }

  async function onEncodeV4() {
    if (isMainnetBlocked()) {
      setNotice("danger", "Mainnet is fail-closed: cannot build btc-mainnet invitation codes.");
      render();
      return;
    }
    const ef = ui.encodeForm;
    if (!ef.bobNoid.trim() || !ef.bobBtcPubkey.trim()) {
      setNotice("warn", "Your NOID address and Bitcoin public key are required to build an invitation code.");
      render();
      return;
    }
    if (!ef.noidAmount.trim() || !ef.btcAmount.trim()) {
      setNotice("warn", "Both NOID amount and BTC amount are required to build an invitation code.");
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
      if (copied && typeof H.toast === "function") H.toast("Invitation code copied");
      setNotice("ok", copied ? "Built and copied your Bitcoin invitation code." : "Built your Bitcoin invitation code.");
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

    if (!cf.noidAmount.trim() || !cf.btcAmount.trim()) {
      setNotice("warn", "Enter both the NOID amount and the BTC amount.");
      render();
      return;
    }
    if (!cf.bobNoid.trim()) {
      setNotice("warn", isBob ? "Enter your Parano1d (NOID) address." : "Enter the other person's Parano1d (NOID) address.");
      render();
      return;
    }
    if (isAlice && !cf.aliceNoid.trim()) {
      setNotice("warn", "Enter your Parano1d (NOID) address.");
      render();
      return;
    }

    // Check counterparty bundle first for Bob so missing bundle fails fast without extra network calls.
    let parsedBundle;
    if (isBob) {
      if (!cf.bundleText.trim()) {
        setNotice("warn", "The other person's swap file is required when buying NOID.");
        render();
        return;
      }
      try {
        parsedBundle = JSON.parse(cf.bundleText.trim());
      } catch {
        setNotice("danger", "Swap file text must be valid JSON.");
        render();
        return;
      }
    }

    // Counterparty BTC pubkey is always required from the other person.
    const counterpartyPubkey = isAlice ? cf.bobBtcPubkey.trim() : cf.aliceBtcPubkey.trim();
    if (!counterpartyPubkey) {
      setNotice("warn", "Enter the other person's Bitcoin swap key (66-character public key).");
      render();
      return;
    }

    await runBusy(async () => {
      // Auto-generate swap ID if left blank.
      let swapId = cf.id.trim();
      if (!swapId) {
        swapId = generateAutoSwapId(ui.config.profile);
        ui.createForm.id = swapId;
      }

      // Auto-create the user's own Bitcoin swap key if left blank.
      let alicePub = cf.aliceBtcPubkey.trim();
      let bobPub = cf.bobBtcPubkey.trim();
      const needsOwnKey = isAlice ? !alicePub : !bobPub;
      if (needsOwnKey) {
        const autoKeyName = `${swapId}-${cf.role}.wif`;
        const kg = await apiJson("POST", "/api/btc/keygen", {
          profile: ui.config.profile,
          name: autoKeyName,
        });
        applyKeygenResult(kg);
        alicePub = ui.createForm.aliceBtcPubkey.trim();
        bobPub = ui.createForm.bobBtcPubkey.trim();
      }
      if (!alicePub || !bobPub) {
        throw new Error("Both Bitcoin swap keys are required.");
      }

      // Auto-fetch Bitcoin block height and compute a safe refund timeout (+24 blocks) if blank.
      let locktimeStr = cf.locktime.trim();
      if (!locktimeStr) {
        const tipRes = await apiJson("POST", "/api/btc/tip", {
          profile: ui.config.profile,
          ...explorerFields(),
        });
        const tipObj = (tipRes && tipRes.tip) || tipRes;
        const tipHeight = tipObj && tipObj.tipHeight !== undefined ? Number(tipObj.tipHeight) : NaN;
        if (!Number.isFinite(tipHeight) || tipHeight <= 0) {
          throw new Error("Could not read current Bitcoin block height to set the swap timer. Open Advanced swap options to enter a block height.");
        }
        ui.lastTip = tipObj;
        const offset = LOCKTIME_OFFSETS[ui.config.profile] || 24;
        locktimeStr = String(Math.floor(tipHeight) + offset);
        ui.createForm.locktime = locktimeStr;
      }

      const body = {
        id: swapId,
        role: cf.role,
        profile: ui.config.profile,
        noidAmount: cf.noidAmount.trim(),
        btcAmount: cf.btcAmount.trim(),
        aliceNoid: isAlice ? cf.aliceNoid.trim() : undefined,
        bobNoid: cf.bobNoid.trim(),
        aliceBtcPubkey: alicePub,
        bobBtcPubkey: bobPub,
        hCreate: isAlice ? (cf.hCreate.trim() || undefined) : undefined,
        locktime: locktimeStr,
        bundle: isBob ? parsedBundle : undefined,
        receiptFile: isBob ? (cf.receiptFile.trim() || undefined) : undefined,
        noidRpc: ui.config.noidRpc.trim() || undefined,
        noidRpc2: ui.config.noidRpc2.trim() || undefined,
        ...(ui.config.remoteNoidAck === true ? { remoteNoidAck: true } : {}),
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
        syncActionForSwap(res.swap, true);
      }
      ui.activeTab = "swaps";
      ui.tabChosenByUser = true;
      setNotice("ok", `Bitcoin swap ${res && res.swap ? res.swap.id : body.id} created.`);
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
          syncActionForSwap(latest, false);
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
      setNotice("ok", `Cleared pending transaction marker for ${swap.id}.`);
      setLog("ok", res);
    });
  }

  async function onVerifyEquiv() {
    const swap = ui.selectedSwap;
    if (!swap) return;
    if (isSwapMainnetBlocked(swap)) {
      setNotice("danger", "Mainnet is fail-closed: proof verification is disabled on btc-mainnet.");
      render();
      return;
    }
    const rf = ui.opForm.receiptFile.trim();
    if (!rf) {
      setNotice("warn", "Enter the proof file name from the seller (e.g. alice.receipt.bin).");
      render();
      return;
    }
    await runBusy(async () => {
      const res = await apiJson("POST", "/api/btc/swaps/verify-equiv", {
        id: swap.id,
        receiptFile: rf,
      });
      if (res && res.swap) updateSwapInList(res.swap);
      setNotice("ok", `Verified the seller's swap proof for ${swap.id}.`);
      setLog("ok", res);
    });
  }

  async function onTick(write) {
    const swap = ui.selectedSwap;
    if (!swap) return;
    if (isSwapMainnetBlocked(swap)) {
      setNotice("danger", "Mainnet is fail-closed: progress check is disabled on btc-mainnet.");
      render();
      return;
    }
    if (!ui.config.noidRpc.trim()) {
      setNotice("warn", "Parano1d node address is required to refresh full progress. Open Settings & network to set it.");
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
      const updated = (res && res.swap) || ui.selectedSwap;
      const v = updated && updated.lastVerdict;
      const lv = updated && updated.lockVerdict;
      if (
        updated &&
        updated.role === "bob" &&
        updated.phase === "noid_funded" &&
        ((lv && lv.code === "VERDICT_BLOCKED") ||
          (v && ((Array.isArray(v.blockers) && v.blockers.length > 0) || (v.action !== "lock_btc" && v.reason))))
      ) {
        const why =
          (lv && lv.reason) ||
          (v && (v.reason || (Array.isArray(v.blockers) ? v.blockers.join("; ") : ""))) ||
          "Locking is blocked by safety checks.";
        setNotice("warn", why);
      } else {
        setNotice("ok", `Updated progress for ${swap.id}.`);
      }
      setLog("ok", res);
    });
  }

  async function onLiveStatus() {
    const swap = ui.selectedSwap;
    if (!swap) return;
    if (isSwapMainnetBlocked(swap)) {
      setNotice("danger", "Mainnet is fail-closed: Bitcoin check is disabled on btc-mainnet.");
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
      setNotice("ok", `Checked live Bitcoin status for ${swap.id}.`);
      setLog("ok", res);
    });
  }

  async function onSmartRefreshProgress() {
    if (ui.config.noidRpc.trim()) {
      return onTick(true);
    }
    return onLiveStatus();
  }

  function currentActionSpec() {
    return HTLC_ACTIONS.find((a) => a.id === ui.opForm.action) || HTLC_ACTIONS[0];
  }

  function actionLabelForSwap(spec, swap) {
    if (spec && spec.id === "claim_noid" && swap && swap.role === "alice") {
      return "Refund NOID";
    }
    return spec ? spec.consumerLabel || spec.label : "";
  }

  function consumerActionLabelForSwap(spec, swap) {
    if (spec && spec.id === "claim_noid" && swap && swap.role === "alice") {
      return "Refund NOID";
    }
    return spec ? spec.consumerLabel || spec.label : "Continue";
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
      setNotice("danger", "Mainnet is fail-closed: cannot execute Mainnet Bitcoin swap actions.");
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
          "Refunding NOID requires your swap's built-in wallet or a connected Parano1d wallet file."
        );
        render();
        return;
      }
      if (!ui.config.noidRpc.trim()) {
        setNotice("warn", `Connect your Parano1d node in Settings & network before running ${consumerActionLabelForSwap(spec, swap)}.`);
        render();
        return;
      }
    } else {
      if (!ui.opForm.signerFile.trim()) {
        setNotice("warn", "Prepare or select your Bitcoin swap key first (click Prepare Bitcoin key or open Advanced).");
        render();
        return;
      }
      if ((backendAction === "claim" || backendAction === "refund") && !ui.opForm.btcTo.trim()) {
        const prefixHint = swap.profile === "btc-mainnet" ? "bc1..." : "tb1...";
        setNotice("warn", `Enter your Bitcoin payout address (${prefixHint}) first.`);
        render();
        return;
      }
    }

    if (send && (!expected || ui.opForm.typedConfirm.trim() !== expected)) {
      setNotice("danger", `Type "${expected}" exactly to unlock sending.`);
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
          makeEl("div", { class: "btc-banner-title", text: "Bitcoin Mainnet is disabled on this server" }),
          makeEl("div", {
            class: "btc-banner-body",
            text: "This build has Bitcoin Mainnet turned off fail-closed. Creating, checking, or broadcasting live Bitcoin swaps is blocked.",
          })
        )
      );
    }

    if (ui.capabilities && !ui.capabilities.btcDirConfigured) {
      list.push(
        makeEl(
          "div",
          { id: "btc-dir-banner", class: "btc-banner warn" },
          makeEl("div", { class: "btc-banner-title", text: "Bitcoin swap folder not configured" }),
          makeEl("div", {
            class: "btc-banner-body",
            text: "Start the app with a data folder configured so Bitcoin swaps and keys can be saved on this computer.",
          })
        )
      );
    }

    if (ui.capabilities && ui.capabilities.passphraseStatus && !ui.capabilities.passphraseStatus.ready) {
      list.push(
        makeEl(
          "div",
          { id: "btc-pass-banner", class: "btc-banner warn" },
          makeEl("div", { class: "btc-banner-title", text: "Wallet lock unavailable" }),
          makeEl("div", {
            class: "btc-banner-body",
            text: `${ui.capabilities.passphraseStatus.reason || "Unlock your recovery vault to sign swaps."} Read-only checks remain available.`,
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

  function renderSubNav() {
    const tabs = [
      { id: "swaps", label: "Active swaps", count: ui.swaps.length },
      { id: "new", label: "New Bitcoin swap" },
      { id: "settings", label: "Settings & network" },
    ];
    return makeEl(
      "nav",
      { id: "btc-subnav", class: "btc-subnav", role: "tablist", "aria-label": "Bitcoin sections" },
      ...tabs.map((t) =>
        makeEl(
          "button",
          {
            id: `btc-tab-${t.id}`,
            type: "button",
            role: "tab",
            class: "btc-tab",
            "aria-selected": ui.activeTab === t.id ? "true" : "false",
            onclick: () => setTab(t.id, true),
          },
          t.label,
          typeof t.count === "number" ? makeEl("span", { class: "btc-tab-count", text: String(t.count) }) : null
        )
      )
    );
  }

  /* ---- Tab 3: Settings & network (all developer/RPC/key config cleanly tucked away) ---- */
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
            ? "Signet (test network)"
            : p === "btc-regtest"
              ? "Regtest (local test)"
              : backendMainnetBlocked
                ? "Bitcoin Mainnet (disabled)"
                : "Bitcoin Mainnet (real BTC)";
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
      placeholder: "http://127.0.0.1:18443",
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
      placeholder: "Optional backup Parano1d node",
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
      placeholder: "Optional local bitcoind RPC (Regtest)",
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
      text: `Check Bitcoin block height`,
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
      text: `Generate ${netLabel} key file`,
    });

    const keygenNetLabel = ui.lastKeygen ? profileNetworkLabel(ui.lastKeygen.network === "mainnet" ? "btc-mainnet" : ui.lastKeygen.network === "regtest" ? "btc-regtest" : "btc-signet") : netLabel;
    const keygenSummary = ui.lastKeygen
      ? makeEl(
          "div",
          { id: "btc-keygen-result", class: "btc-code-box" },
          makeEl("div", { class: "btc-banner-title", text: `Bitcoin swap wallet ready (${keygenNetLabel})` }),
          makeEl("p", { class: "btc-hint", text: "Your Bitcoin swap key is sealed on this computer. Its private key is never shown." }),
          makeEl(
            "details",
            { id: "btc-keygen-details", class: "btc-fold" },
            makeEl("summary", { text: "Wallet details (public key & address)" }),
            makeEl(
              "div",
              { class: "btc-fold-body" },
              makeEl("div", { class: "btc-kv-k", text: `Key file: ${ui.lastKeygen.keyFile}` }),
              makeEl("div", { class: "btc-code-text", text: `Public key: ${ui.lastKeygen.pubkey}` }),
              makeEl("div", { class: "btc-code-text", text: `Address: ${ui.lastKeygen.address}` })
            )
          )
        )
      : null;

    return makeEl(
      "section",
      { class: "btc-card" },
      makeEl(
        "div",
        { class: "btc-card-head" },
        makeEl("h3", { text: "Bitcoin network & node connections" }),
        tipBtn
      ),
      makeEl("p", {
        class: "btc-hint",
        text: "No1d Swap checks two independent Bitcoin explorers on Mainnet automatically. You only need to edit these settings if you run your own node or want a custom fee cap.",
      }),
      makeEl(
        "div",
        { class: "btc-form-grid" },
        makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-profile-select", text: "Bitcoin network" }), profileSel),
        makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-api-url", text: `Primary ${netLabel} explorer` }), apiUrlInput),
        makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-api-fallback-url", text: `Second ${netLabel} explorer` }), apiFallbackInput),
        makeEl(
          "div",
          { class: "btc-field" },
          makeEl("label", { for: "btc-max-fee-rate", text: "Max miner fee cap (sat/vB)" }),
          maxFeeInput,
          makeEl("span", {
            class: "btc-hint",
            text: mainnetSelected
              ? "Default 200 sat/vB on Mainnet (50 sat/vB on Signet)."
              : "Default 50 sat/vB on Signet (200 sat/vB on Mainnet). Lower if testnet fee estimates spike.",
          })
        ),
        makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-noid-rpc", text: "Parano1d (NOID) node" }), noidRpcInput),
        makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-noid-rpc-secondary", text: "Second Parano1d node" }), noidRpc2Input),
        !mainnetSelected
          ? makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-rpc-primary", text: "Local bitcoind RPC (Regtest)" }), btcRpcInput)
          : makeEl("div", { class: "btc-field", hidden: true }, makeEl("label", { for: "btc-rpc-primary", text: "Local bitcoind RPC (Regtest)" }), btcRpcInput)
      ),
      makeEl(
        "div",
        { class: "btc-check-row" },
        makeEl("label", { class: "btc-check" }, requireDualChk, "Require 2 independent Bitcoin explorers (always on for Mainnet)"),
        makeEl("label", { class: "btc-check" }, singleNodeChk, "Testnet only: allow single Parano1d node"),
        makeEl("label", { class: "btc-check" }, plainHttpChk, "Signet/Regtest: --allow-plain-http (non-loopback HTTP RPC)")
      ),
      makeEl(
        "div",
        { class: "btc-keygen-row" },
        makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-wif-name", text: "Manual Bitcoin swap key filename (optional — auto-created when starting a swap)" }), wifFileInput),
        keygenBtn
      ),
      keygenSummary
    );
  }

  /* ---- Tab 2: New Bitcoin swap (clean consumer form + collapsed invite & advanced folds) ---- */
  function renderNewSwapTab() {
    const cf = ui.createForm;
    const isAlice = cf.role === "alice";
    const isBob = cf.role === "bob";
    const netLabel = profileNetworkLabel(ui.config.profile);

    // Hidden native select synced with segmented buttons so tests & accessibility stay 100% compatible.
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
      makeEl("option", { value: "alice", selected: isAlice ? true : null, text: "Sell NOID -> get BTC" }),
      makeEl("option", { value: "bob", selected: isBob ? true : null, text: "Buy NOID -> give BTC" })
    );
    roleSel.value = cf.role;

    const roleSeg = makeEl(
      "div",
      { class: "btc-seg", role: "group", "aria-label": "Choose your side" },
      makeEl("button", {
        id: "btc-role-sell-noid",
        type: "button",
        class: "btc-seg-btn",
        "aria-pressed": isAlice ? "true" : "false",
        onclick: () => {
          ui.createForm.role = "alice";
          ui.keygenForm.fileName = "alice.wif";
          render();
        },
        text: "Sell NOID → Get BTC",
      }),
      makeEl("button", {
        id: "btc-role-buy-noid",
        type: "button",
        class: "btc-seg-btn",
        "aria-pressed": isBob ? "true" : "false",
        onclick: () => {
          ui.createForm.role = "bob";
          ui.keygenForm.fileName = "bob.wif";
          render();
        },
        text: "Buy NOID ← Give BTC",
      })
    );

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
      return makeEl(
        "div",
        { class: opts.full ? "btc-field full" : "btc-field", hidden: opts.hidden ? true : null },
        makeEl("label", { for: id, text: label }),
        inp,
        opts.hint ? makeEl("span", { class: "btc-hint", text: opts.hint }) : null
      );
    };

    // Invite paste bar (compact collapsible fold)
    const codeArea = makeEl("textarea", {
      id: "btc-v4-code",
      class: "btc-textarea",
      name: "btc_v4_code",
      placeholder: "Paste a no1dinv1:... invitation code from the other person",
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
      text: "Load invitation code",
    });

    const copyCanonicalBtn = makeEl("button", {
      id: "btc-inv-copy-btn",
      type: "button",
      class: "btn ghost sm",
      onclick: () => copyString(ui.v4Box.code, "Bitcoin invitation code"),
      text: "Copy code",
    });

    const canonicalBox = makeEl(
      "div",
      { id: "btc-inv-canonical-box", class: "btc-code-box", hidden: ui.v4Box.code ? null : true },
      makeEl("div", { class: "btc-kv-k", text: ui.v4Box.summary ? `Invitation loaded (${ui.v4Box.summary})` : "Invitation code" }),
      makeEl("div", { id: "btc-inv-canonical-text", class: "btc-code-text", text: ui.v4Box.code }),
      makeEl("div", { class: "btc-btn-row" }, copyCanonicalBtn)
    );

    const invitePasteFold = makeEl(
      "details",
      {
        id: "btc-invite-paste-fold",
        class: "btc-fold",
        open: ui.folds.invitePaste || Boolean(ui.v4Box.code) ? true : null,
        ontoggle: (ev) => {
          ui.folds.invitePaste = Boolean(ev && ev.target && ev.target.open);
        },
      },
      makeEl("summary", { text: "Have an invitation code from the other person?" }),
      makeEl(
        "div",
        { class: "btc-fold-body" },
        makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-v4-code", text: "Paste invitation code" }), codeArea),
        makeEl("div", { class: "btc-btn-row" }, parseBtn),
        canonicalBox
      )
    );

    // Bundle JSON area (shown cleanly on main card ONLY when buying NOID; disabled & tucked in Advanced when selling)
    const bundleArea = makeEl("textarea", {
      id: "btc-create-bundle-json",
      class: "btc-textarea",
      name: "btc_bundle_json",
      disabled: isAlice ? true : null,
      placeholder: isBob
        ? "Paste the swap file (.bundle.json) the seller sent you"
        : "Not needed when you are selling NOID",
      oninput: (ev) => {
        ui.createForm.bundleText = ev.target.value;
      },
    });
    bundleArea.value = cf.bundleText;

    const bundleField = makeEl(
      "div",
      { class: "btc-field full", hidden: isAlice ? true : null },
      makeEl("label", {
        for: "btc-create-bundle-json",
        text: "Seller's swap file (paste JSON)",
      }),
      bundleArea
    );

    // Live implied rate preview
    const nVal = Number(cf.noidAmount);
    const bVal = Number(cf.btcAmount);
    const rateHint =
      Number.isFinite(nVal) && nVal > 0 && Number.isFinite(bVal) && bVal > 0
        ? `Rate: ${(nVal / bVal).toLocaleString("en-US", { maximumFractionDigits: 2 })} NOID per BTC`
        : "Your swap ID, Bitcoin key, and refund timer are set up automatically when you click Start.";

    const createBtn = makeEl("button", {
      id: "btc-create-submit",
      type: "button",
      class: "btc-btn-primary",
      disabled: ui.busy || isMainnetBlocked() ? true : null,
      onclick: () => onCreateSwap(),
      text: isAlice ? "Start swap (Sell NOID for BTC)" : "Start swap (Buy NOID with BTC)",
    });

    // Core clean fields for the chosen role
    const mainFields = isAlice
      ? [
          mkField("btc-create-noid-amt", "btc_noid_amount", "You give (NOID)", "e.g. 100", "noidAmount"),
          mkField("btc-create-btc-amt", "btc_btc_amount", "You get (BTC)", "e.g. 0.001", "btcAmount"),
          mkField("btc-create-alice-noid", "btc_alice_noid", "Your Parano1d address (for refund)", "o1...", "aliceNoid"),
          mkField("btc-create-bob-noid", "btc_bob_noid", "Other person's Parano1d address", "o1...", "bobNoid"),
          mkField("btc-create-bob-pubkey", "btc_bob_pubkey", "Other person's Bitcoin pubkey", "66-hex compressed pubkey (02.../03...)", "bobBtcPubkey", { full: true }),
        ]
      : [
          mkField("btc-create-btc-amt", "btc_btc_amount", "You give (BTC)", "e.g. 0.001", "btcAmount"),
          mkField("btc-create-noid-amt", "btc_noid_amount", "You get (NOID)", "e.g. 100", "noidAmount"),
          mkField("btc-create-bob-noid", "btc_bob_noid", "Your Parano1d address (to receive NOID)", "o1...", "bobNoid"),
          mkField("btc-create-alice-pubkey", "btc_alice_pubkey", "Other person's Bitcoin pubkey", "66-hex compressed pubkey (02.../03...)", "aliceBtcPubkey"),
          bundleField,
        ];

    // Advanced create options (collapsed by default — holds ID, own pubkey, h_create, locktime, receiptFile, role select)
    const ownPubkeyField = isAlice
      ? mkField("btc-create-alice-pubkey", "btc_alice_pubkey", "Your Bitcoin swap public key (auto-created if blank)", "Leave blank to create automatically", "aliceBtcPubkey")
      : mkField("btc-create-bob-pubkey", "btc_bob_pubkey", "Your Bitcoin swap public key (auto-created if blank)", "Leave blank to create automatically", "bobBtcPubkey");

    const hiddenAliceNoidForBob = isBob
      ? mkField("btc-create-alice-noid", "btc_alice_noid", "Seller NOID address (from swap file)", "Derived from swap file", "aliceNoid", { disabled: true })
      : null;

    const createAdvancedFold = makeEl(
      "details",
      {
        id: "btc-create-advanced-fold",
        class: "btc-fold",
        open: ui.folds.createAdvanced ? true : null,
        ontoggle: (ev) => {
          ui.folds.createAdvanced = Boolean(ev && ev.target && ev.target.open);
        },
      },
      makeEl("summary", { text: "Advanced swap options (optional)" }),
      makeEl(
        "div",
        { class: "btc-fold-body" },
        makeEl(
          "div",
          { class: "btc-form-grid" },
          mkField("btc-create-id", "btc_swap_id", "Custom swap ID (auto-generated if blank)", ui.config.profile === "btc-mainnet" ? "btc-1" : "signet-btc-1", "id"),
          makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-create-role", text: "Role" }), roleSel),
          ownPubkeyField,
          hiddenAliceNoidForBob,
          mkField("btc-create-locktime", "btc_locktime", "Bitcoin refund block height (auto tip + 24 if blank)", "Auto-fetched from Bitcoin if blank", "locktime"),
          mkField("btc-create-hcreate", "btc_h_create", "Parano1d start height (optional)", "Auto-read from Parano1d if blank", "hCreate", { disabled: isBob }),
          mkField("btc-create-receipt-file", "btc_create_receipt_file", "Seller's proof file (optional, can add after creating)", "e.g. alice.receipt.bin", "receiptFile", { disabled: isAlice })
        ),
        isAlice ? bundleField : null
      )
    );

    // Shareable invitation encoder fold (collapsed by default)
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
      class: "btn ghost sm",
      disabled: ui.busy || isMainnetBlocked() ? true : null,
      onclick: () => onEncodeV4(),
      text: "Build & copy invitation code",
    });

    const inviteShareFold = makeEl(
      "details",
      {
        id: "btc-invite-share-fold",
        class: "btc-fold",
        open: ui.folds.inviteShare ? true : null,
        ontoggle: (ev) => {
          ui.folds.inviteShare = Boolean(ev && ev.target && ev.target.open);
        },
      },
      makeEl("summary", { text: "Create a shareable Bitcoin invitation code" }),
      makeEl(
        "div",
        { class: "btc-fold-body" },
        makeEl("p", {
          class: "btc-hint",
          text: "If you are buying NOID with BTC, build an invitation code so the seller can load your terms in one paste.",
        }),
        makeEl(
          "div",
          { class: "btc-form-grid" },
          mkEncInput("btc-enc-bob-noid", "btc_enc_bob_noid", "Your Parano1d (NOID) address", "o1...", "bobNoid"),
          mkEncInput("btc-enc-bob-pubkey", "btc_enc_bob_pubkey", "Your Bitcoin swap pubkey", "66-hex compressed pubkey (02.../03...)", "bobBtcPubkey"),
          mkEncInput("btc-enc-noid-amt", "btc_enc_noid_amt", "NOID amount", "e.g. 100", "noidAmount"),
          mkEncInput("btc-enc-btc-amt", "btc_enc_btc_amt", "BTC amount", "e.g. 0.001", "btcAmount")
        ),
        makeEl("div", { class: "btc-btn-row" }, encodeBtn)
      )
    );

    return makeEl(
      "div",
      { class: "btc-tabpanel" },
      invitePasteFold,
      makeEl(
        "section",
        { class: "btc-card" },
        makeEl(
          "div",
          { class: "btc-card-head" },
          makeEl("h3", { text: `Start a Bitcoin swap (${netLabel})` }),
          makeEl("span", { class: "btc-pill asset-btc", text: netLabel })
        ),
        roleSeg,
        makeEl("div", { class: "btc-form-grid" }, ...mainFields),
        makeEl("p", { class: "btc-hint", text: rateHint }),
        makeEl("div", { class: "btc-btn-row" }, createBtn)
      ),
      createAdvancedFold,
      inviteShareFold
    );
  }

  /* ---- Tab 1: Active swaps (clean list + focused consumer card + collapsed Advanced fold) ---- */
  function renderSwapListCard() {
    const items = [];
    if (!ui.swaps.length) {
      return makeEl(
        "section",
        { class: "btc-card" },
        makeEl("div", { class: "btc-card-head" }, makeEl("h3", { text: "No Bitcoin swaps yet" })),
        makeEl("p", {
          class: "btc-hint",
          text: ui.loading
            ? "Loading your Bitcoin swaps..."
            : "Start a new direct NOID ↔ BTC swap — zero bridges, zero custody, zero protocol fees.",
        }),
        makeEl(
          "div",
          { id: "btc-swap-list", class: "btc-swap-list" },
          makeEl("button", {
            id: "btc-empty-new-btn",
            type: "button",
            class: "btc-btn-primary",
            onclick: () => setTab("new", true),
            text: "+ Start a Bitcoin swap",
          })
        )
      );
    }

    for (const sw of ui.swaps) {
      if (!sw || typeof sw !== "object") continue;
      if (sw.error) {
        items.push(makeEl("div", { class: "btc-banner danger" }, makeEl("div", { class: "btc-banner-body", text: `${sw.id || sw.file}: ${sw.error}` })));
        continue;
      }
      const selected = ui.selectedSwapId === sw.id;
      const needsYou =
        !sw.isTerminal &&
        Boolean(
          (sw.nextAction && ["lock", "claim", "refund", "claim_noid", "refund_noid", "fund_noid", "verify_equiv"].includes(String(sw.nextAction.kind || ""))) ||
            (sw.role === "alice" && (sw.phase === "created" || sw.phase === "btc_locked")) ||
            (sw.role === "bob" && (sw.phase === "noid_funded" || sw.phase === "btc_claimed"))
        );
      const itemCls = ["btc-swap-item", selected ? "selected" : "", needsYou ? "needs-you" : ""].filter(Boolean).join(" ");
      const give = sw.role === "bob" ? `${sw.btcAmount} BTC` : `${sw.noidAmount} NOID`;
      const get = sw.role === "bob" ? `${sw.noidAmount} NOID` : `${sw.btcAmount} BTC`;
      items.push(
        makeEl(
          "button",
          {
            type: "button",
            class: itemCls,
            onclick: () => {
              ui.selectedSwapId = sw.id;
              ui.selectedSwap = sw;
              ui.opForm.typedConfirm = "";
              syncReplaceTxidForSwap(sw, true);
              syncActionForSwap(sw, true);
              loadSwapDetail(sw.id).then(() => render()).catch(() => render());
              render();
            },
          },
          makeEl(
            "div",
            { class: "btc-swap-item-top" },
            makeEl("span", { class: "btc-swap-id", text: `${give} → ${get}` }),
            makeEl(
              "div",
              { class: "btc-btn-row" },
              makeEl("span", { class: "btc-pill asset-btc", text: profileNetworkLabel(sw.profile) }),
              makeEl("span", { class: sw.isTerminal ? "btc-pill ok" : "btc-pill warn", text: phasePlainLabel(sw.phase, sw.role) })
            )
          ),
          makeEl(
            "div",
            { class: "btc-swap-meta" },
            makeEl("span", { text: rolePlainLabel(sw.role) }),
            makeEl("span", { text: sw.id })
          )
        )
      );
    }

    return makeEl(
      "section",
      { class: "btc-card" },
      makeEl(
        "div",
        { class: "btc-card-head" },
        makeEl("h3", { text: `Your Bitcoin swaps (${ui.swaps.length})` }),
        makeEl("button", {
          type: "button",
          class: "btn ghost sm",
          onclick: () => setTab("new", true),
          text: "+ New swap",
        })
      ),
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
      ? `Swap math verified on your machine (pinned proof ${pinnedShort}).`
      : skippedRegtest
        ? `Local test mode skip recorded (not valid on live networks).`
        : `Before locking Bitcoin, load the proof file from the seller so your app can verify both sides match.`;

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
      text: "Verify proof file",
    });

    return makeEl(
      "div",
      { id: "btc-equiv-box", class: boxCls },
      makeEl(
        "div",
        { class: "btc-swap-item-top" },
        makeEl("div", { class: "btc-banner-title", text: "Swap proof check" }),
        makeEl("span", {
          id: "btc-equiv-badge",
          class: validForProfile ? (verifiedPinned ? "btc-pill ok" : "btc-pill warn") : "btc-pill danger",
          text: verifiedPinned ? `Verified (${pinnedShort})` : skippedRegtest ? "Testnet skipped" : "Unverified",
        })
      ),
      makeEl("div", { class: "btc-banner-body", text: statusText }),
      swap.role === "bob" && !verifiedPinned
        ? makeEl(
            "div",
            { class: "btc-keygen-row" },
            makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-receipt-file", text: "Seller's proof filename" }), receiptInp),
            verifyBtn
          )
        : makeEl(
            "div",
            { class: "btc-keygen-row", hidden: true },
            makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-receipt-file", text: "Seller's proof filename" }), receiptInp),
            verifyBtn
          )
    );
  }

  function renderFundNoidBox(swap) {
    const fn = swap && swap.fundNoid;
    if (!fn) return null;
    const isAliceInitial = swap.role === "alice" && swap.phase === "created" && !swap.isTerminal;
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
          ? `Deposit ${amountNoid} NOID to lock your side`
          : "Your Parano1d deposit address",
      }),
      makeEl("p", {
        class: "btc-hint",
        text: "Send the exact amount below from your Parano1d wallet, then click Refresh progress once confirmed.",
      }),
      makeEl("div", { class: "btc-kv-k", text: "Parano1d deposit address" }),
      makeEl(
        "div",
        { class: "btc-copy-row" },
        makeEl("div", { id: "btc-fundnoid-root", class: "btc-mono-val", text: contractRoot }),
        makeEl("button", {
          id: "btc-copy-fundnoid-root",
          type: "button",
          class: "btn ghost sm",
          onclick: () => copyString(contractRoot, "Parano1d deposit address"),
          text: "Copy",
        })
      ),
      makeEl("div", { class: "btc-kv-k", text: `Exact amount: ${amountNoid} NOID${maxFeeNoid ? ` (max network fee ${maxFeeNoid} NOID)` : ""} — micro-NOID:` }),
      makeEl(
        "div",
        { class: "btc-copy-row" },
        makeEl("div", { id: "btc-fundnoid-amount", class: "btc-mono-val", text: amountMicro }),
        makeEl("button", {
          id: "btc-copy-fundnoid-amount",
          type: "button",
          class: "btn ghost sm",
          onclick: () => copyString(amountMicro, "NOID amount"),
          text: "Copy",
        })
      ),
      isAliceInitial
        ? renderQrControl("noid-root", contractRoot, "Parano1d deposit address", swap.id, {
            chain: "noid",
            defaultOpen: true,
            amountText: amountNoid ? `Send exact amount: ${amountNoid} NOID` : "",
          })
        : null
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
      text: "Clear marker",
    });
    const detail = pi.note ? `Pending step: ${pi.kind} (${pi.note})` : `Pending step: ${pi.kind}`;
    return makeEl(
      "div",
      { id: "btc-pending-intent-card", class: "btc-banner warn", role: "alert" },
      makeEl(
        "div",
        { class: "btc-swap-item-top" },
        makeEl("div", { class: "btc-banner-title", text: `Transaction in progress: ${pi.kind}` }),
        clearBtn
      ),
      makeEl("div", {
        class: "btc-banner-body",
        text: `${detail}. Run Tick --write first if a transaction may have broadcast.`,
      })
    );
  }

  function renderStepper(swap) {
    const step = swapStepIndex(swap);
    const steps = [
      { n: 1, label: "Setup" },
      { n: 2, label: "Lock NOID" },
      { n: 3, label: "Lock BTC" },
      { n: 4, label: "Claim & done" },
    ];
    const progressEl = makeEl("progress", {
      id: "btc-step-progress",
      class: step >= 4 ? "btc-progress done" : "btc-progress",
      value: String(Math.min(4, step)),
      max: "4",
    });
    return makeEl(
      "div",
      { id: "btc-stepper-wrap", class: "btc-progress-wrap" },
      makeEl(
        "div",
        { class: "btc-stepper", role: "list", "aria-label": "Swap progress" },
        ...steps.map((s) => {
          const isDone = step > s.n || step >= 4;
          const isCurrent = !isDone && step === s.n;
          const cls = isDone ? "btc-step done" : isCurrent ? "btc-step current" : "btc-step";
          return makeEl(
            "div",
            { class: cls, role: "listitem", "aria-current": isCurrent ? "step" : null },
            makeEl("span", { class: "btc-step-num", text: isDone ? "✓" : String(s.n) }),
            makeEl("span", { class: "btc-step-label", text: s.label })
          );
        })
      ),
      progressEl
    );
  }

  function renderInspectorCard() {
    const swap = ui.selectedSwap;
    if (!swap) {
      return makeEl(
        "section",
        { id: "btc-inspector", class: "btc-card" },
        makeEl("div", { class: "btc-card-head" }, makeEl("h3", { text: "Select a Bitcoin swap" })),
        makeEl("p", { class: "btc-hint", text: "Pick a swap above or start a new Bitcoin swap." })
      );
    }

    const kv = (k, v) => makeEl("div", { class: "btc-kv-item" }, makeEl("span", { class: "btc-kv-k", text: k }), makeEl("span", { class: "btc-kv-v", text: v || "—" }));

    const giveText = swap.role === "bob" ? `${swap.btcAmount} BTC` : `${swap.noidAmount} NOID`;
    const getText = swap.role === "bob" ? `${swap.noidAmount} NOID` : `${swap.btcAmount} BTC`;
    const netLabel = profileNetworkLabel(swap.profile);

    const smartRefreshBtn = makeEl("button", {
      id: "btc-consumer-refresh-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.busy || isSwapMainnetBlocked(swap) ? true : null,
      onclick: () => onSmartRefreshProgress(),
      text: "Refresh progress",
    });

    const heroBar = makeEl(
      "div",
      { class: "btc-hero" },
      makeEl(
        "div",
        null,
        makeEl(
          "div",
          { class: "btc-hero-amounts" },
          makeEl("span", { text: giveText }),
          makeEl("span", { class: "btc-hero-arrow", text: "→" }),
          makeEl("span", { text: getText })
        ),
        makeEl("div", {
          class: "btc-hero-rate",
          text: `${rolePlainLabel(swap.role)}${swap.impliedNoidPerBtc ? ` · ${swap.impliedNoidPerBtc} NOID / BTC` : ""}`,
        })
      ),
      makeEl(
        "div",
        { class: "btc-btn-row" },
        makeEl("span", { class: "btc-pill asset-btc", text: `Bitcoin ${netLabel}` }),
        makeEl("span", { class: swap.isTerminal ? "btc-pill ok" : "btc-pill warn", text: phasePlainLabel(swap.phase, swap.role) }),
        smartRefreshBtn
      )
    );

    const nextBox = swap.nextAction
      ? makeEl(
          "div",
          { class: swap.nextAction.kind === "done" ? "btc-banner ok" : "btc-banner warn" },
          makeEl("div", { class: "btc-banner-title", text: `Next step: ${swap.nextAction.label}` }),
          makeEl("div", { class: "btc-banner-body", text: swap.nextAction.detail })
        )
      : null;

    // Shareable bundle card shown cleanly right on Alice's active swap if just created
    const createdBundleBox =
      ui.lastCreatedBundle && ui.lastCreatedBundle.bundleJson && ui.lastCreatedBundle.swapId === swap.id
        ? makeEl(
            "div",
            { id: "btc-created-bundle-box", class: "btc-code-box" },
            makeEl("div", {
              class: "btc-banner-title",
              text: "Share this swap file with the other person",
            }),
            makeEl("p", {
              class: "btc-hint",
              text: `Send this public swap file (${ui.lastCreatedBundle.bundleFile || `${ui.lastCreatedBundle.swapId}.bundle.json`}) to the buyer so they can join the swap. It contains no private keys.`,
            }),
            makeEl(
              "div",
              { class: "btc-btn-row" },
              makeEl("button", {
                id: "btc-copy-bundle-btn",
                type: "button",
                class: "btn sm",
                onclick: () => copyString(ui.lastCreatedBundle.bundleJson, "Swap file"),
                text: "Copy swap file",
              })
            ),
            makeEl(
              "details",
              { id: "btc-created-bundle-fold", class: "btc-fold" },
              makeEl("summary", { text: "View raw swap file (JSON)" }),
              makeEl("pre", { id: "btc-created-bundle-text", class: "btc-code-text", text: ui.lastCreatedBundle.bundleJson })
            )
          )
        : null;

    // Bitcoin deposit box & QR for the swap's P2WSH lock address (P0-2: Claude 03:C-2, 03:M-2, 03:M-7 + AG B-H1):
    // For Bob (buyer): NEVER render the P2WSH deposit address, Copy button, or QR code unless:
    //   1) non-terminal, phase === "noid_funded", equiv valid, noidFundedFinal === true
    //   2) fresh engine `lastVerdict` approved `lock_btc` with empty blockers
    //   3) NO `lock_btc` pending intent AND NO funding tx observed (prevents pre-finality & double-payment!)
    const eqValid = Boolean(swap.equivStatus && swap.equivStatus.validForProfile);
    const v = swap.lastVerdict && typeof swap.lastVerdict === "object" ? swap.lastVerdict : null;
    const lv = swap.lockVerdict && typeof swap.lockVerdict === "object" ? swap.lockVerdict : null;
    const nowSecClient = Math.floor(Date.now() / 1000);
    const clientTimeFresh = Boolean(
      v &&
        Number.isFinite(v.checkedAt) &&
        nowSecClient - v.checkedAt <= 180 &&
        v.checkedAt <= nowSecClient + 60
    );
    const verdictFreshOk =
      clientTimeFresh &&
      (lv
        ? lv.ok === true
        : Boolean(
            v &&
              v.action === "lock_btc" &&
              !(Array.isArray(v.blockers) && v.blockers.length > 0) &&
              v.fresh !== false
          ));
    const hasLockIntent = Boolean(swap.pendingIntent && swap.pendingIntent.kind === "lock_btc");
    const hasFundingTx = Boolean(swap.observedFundingTxid || swap.observedOutpoint);
    const btcLockSent =
      swap.role === "bob" &&
      !swap.isTerminal &&
      (swap.phase === "btc_locked" || swap.phase === "btc_claimed" || hasLockIntent || hasFundingTx);
    const btcLockReady =
      swap.role === "bob" &&
      !swap.isTerminal &&
      swap.phase === "noid_funded" &&
      eqValid &&
      Boolean(swap.noidFundedFinal) &&
      verdictFreshOk &&
      !hasLockIntent &&
      !hasFundingTx;

    const bobWaitMessage = (() => {
      if (swap.phase === "noid_funded" && eqValid && Boolean(swap.noidFundedFinal) && !verdictFreshOk) {
        if (lv && lv.reason) return lv.reason;
        if (v && v.reason) return `Lock blocked by safety check: ${v.reason}`;
        if (v && Array.isArray(v.blockers) && v.blockers.length > 0) {
          return `Lock blocked by safety check: ${v.blockers.join("; ")}`;
        }
        return "Refresh progress to obtain a fresh safety verdict before locking BTC — do not send BTC yet.";
      }
      return "Wait until NOID is funded, final, and safety-verified — do not send BTC yet.";
    })();

    const btcDepositQr = (() => {
      if (!swap.p2wshAddress) return null;
      if (swap.role === "bob") {
        if (swap.isTerminal) return null;
        if (btcLockSent) {
          return makeEl(
            "div",
            { class: "btc-code-box" },
            makeEl("div", { class: "btc-kv-k", text: "Bitcoin swap lock address" }),
            makeEl("div", {
              id: "btc-p2wsh-sent-note",
              class: "btc-hint",
              text: "Payment sent — do not pay again.",
            })
          );
        }
        if (!btcLockReady) {
          return makeEl(
            "div",
            { class: "btc-code-box" },
            makeEl("div", { class: "btc-kv-k", text: "Bitcoin swap lock address" }),
            makeEl("div", {
              id: "btc-p2wsh-wait-note",
              class: "btc-hint",
              text: bobWaitMessage,
            })
          );
        }
        return makeEl(
          "div",
          { class: "btc-code-box" },
          makeEl("div", { class: "btc-kv-k", text: "Bitcoin swap lock address" }),
          makeEl(
            "div",
            { class: "btc-copy-row" },
            makeEl("div", { id: "btc-p2wsh-addr", class: "btc-mono-val", text: swap.p2wshAddress }),
            makeEl("button", {
              id: "btc-copy-p2wsh-btn",
              type: "button",
              class: "btn ghost sm",
              onclick: () => copyString(swap.p2wshAddress, "Bitcoin swap address"),
              text: "Copy",
            })
          ),
          renderQrControl("p2wsh", swap.p2wshAddress, "Bitcoin swap lock address", swap.id, {
            chain: "btc",
            defaultOpen: true,
            amountText: swap.btcAmount ? `Lock exact amount: ${swap.btcAmount} BTC` : "",
          })
        );
      }
      // Alice (seller): reference-only P2WSH address, NEVER a deposit QR.
      return makeEl(
        "div",
        { class: "btc-code-box" },
        makeEl("div", { class: "btc-kv-k", text: "Bitcoin swap lock address" }),
        makeEl(
          "div",
          { class: "btc-copy-row" },
          makeEl("div", { id: "btc-p2wsh-addr", class: "btc-mono-val", text: swap.p2wshAddress }),
          makeEl("button", {
            type: "button",
            class: "btn ghost sm",
            onclick: () => copyString(swap.p2wshAddress, "Bitcoin swap address"),
            text: "Copy",
          })
        )
      );
    })();

    const pendingIntentBox = renderPendingIntentBox(swap);

    // Advanced manual tick/status buttons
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
      placeholder: swapIsMainnet ? "Your bc1... Bitcoin address" : "Your tb1... Signet Bitcoin address",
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
      placeholder: "Optional o1... Parano1d address override",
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
      placeholder: "Automatic (or enter sat/vB)",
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
      placeholder: "Pending funding txid (optional)",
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

    const activeSpec = currentActionSpec();
    const consumerActLabel = consumerActionLabelForSwap(activeSpec, swap);

    // Decide which boxes belong front-and-center right now vs tucked inside Advanced
    const showEquivInMain = swap.role === "bob" && !eqValid && !swap.isTerminal;
    const showFundNoidInMain = swap.role === "alice" && swap.phase === "created" && Boolean(swap.fundNoid);
    const nextKindNow = swap.nextAction && typeof swap.nextAction.kind === "string" ? swap.nextAction.kind : "";
    const isActionDueNow =
      !swap.isTerminal &&
      (nextKindNow === "lock" ||
        nextKindNow === "claim" ||
        nextKindNow === "refund" ||
        nextKindNow === "claim_noid" ||
        nextKindNow === "refund_noid" ||
        (swap.role === "alice" && swap.phase === "btc_locked") ||
        (swap.role === "bob" && swap.phase === "noid_funded" && eqValid && swap.noidFundedFinal) ||
        (swap.role === "bob" && swap.phase === "btc_claimed" && swap.hasRevealedSecret));
    const showActionInMain = isActionDueNow;
    const isDueSendBtn =
      showActionInMain && activeSpec.id !== "refund" && activeSpec.id === recommendedActionForSwap(swap);

    const dryRunBtn = makeEl("button", {
      id: "btc-action-dryrun-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.busy || isSwapMainnetBlocked(swap) || aliceRefundNeedsWallet ? true : null,
      onclick: () => onHtlcAction(false),
      text: `Check first (${consumerActLabel})`,
    });

    const expected = expectedConfirmForActive();
    const confirmMatched = Boolean(expected) && ui.opForm.typedConfirm.trim() === expected;

    const sendBtn = makeEl("button", {
      id: "btc-action-send-btn",
      type: "button",
      class: isDueSendBtn ? "btc-btn-due" : "btc-btn-danger",
      disabled: ui.busy || isSwapMainnetBlocked(swap) || aliceRefundNeedsWallet || !confirmMatched ? true : null,
      onclick: () => onHtlcAction(true),
      text: `Confirm & ${consumerActLabel}`,
    });

    const confirmInp = makeEl("input", {
      id: "btc-live-confirm-text",
      class: "btc-input",
      type: "text",
      name: "btc_live_confirm",
      value: ui.opForm.typedConfirm,
      placeholder: "Type the exact confirmation phrase above",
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
          makeEl("div", { class: "btc-banner-title", text: "Parano1d wallet required to refund NOID" }),
          makeEl("div", {
            class: "btc-banner-body",
            text: "Refunding NOID after the deadline requires either a built-in swap wallet or a connected Parano1d wallet file.",
          })
        )
      : null;

    // Inline helper if a BTC spend is selected and user hasn't picked/created a swap key yet
    const quickPrepareKeyBtn =
      !isClaimNoid && !ui.opForm.signerFile.trim()
        ? makeEl("button", {
            id: "btc-quick-keygen-btn",
            type: "button",
            class: "btn ghost sm",
            disabled: ui.busy || isSwapMainnetBlocked(swap) ? true : null,
            onclick: () => onGenerateWif(`${swap.id}-${swap.role}.wif`),
            text: "Prepare Bitcoin swap key",
          })
        : null;

    // Clean consumer action card (only the current step + payout address if needed + Check first + typed Confirm & Send)
    const actionBox = makeEl(
      "div",
      { class: showActionInMain ? "btc-action-box is-due" : "btc-action-box" },
      makeEl(
        "div",
        { class: "btc-swap-item-top" },
        makeEl("h4", { text: `Action: ${consumerActLabel}` }),
        quickPrepareKeyBtn
      ),
      needsBtcTo
        ? makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-op-btc-to", text: "Your Bitcoin address (where you receive BTC)" }), btcToInp)
        : null,
      aliceWalletBanner,
      makeEl("div", { class: "btc-btn-row" }, dryRunBtn),
      makeEl(
        "div",
        { class: "btc-send-guard" },
        makeEl("div", { class: "btc-kv-k", text: "Safety check — type this exact phrase to broadcast:" }),
        makeEl("div", { id: "btc-expected-confirm", class: "btc-confirm-expected", text: expected || "Unavailable" }),
        makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-live-confirm-text", text: "Confirmation phrase" }), confirmInp),
        makeEl("div", { class: "btc-btn-row" }, sendBtn)
      )
    );

    const inspectorCls = swap.isTerminal
      ? swap.phase === "aborted" || swap.phase === "lost"
        ? "btc-card"
        : "btc-card is-done"
      : showActionInMain || showEquivInMain || showFundNoidInMain
        ? "btc-card is-due"
        : "btc-card";

    // Collapsed Advanced details & developer tools fold (all nerd controls + raw log hidden by default)
    const logCls = ui.log.kind === "ok" ? "btc-log ok" : ui.log.kind === "err" ? "btc-log err" : "btc-log";
    const advancedFold = makeEl(
      "details",
      {
        id: "btc-advanced-fold",
        class: "btc-fold",
        open: ui.folds.advanced ? true : null,
        ontoggle: (ev) => {
          ui.folds.advanced = Boolean(ev && ev.target && ev.target.open);
        },
      },
      makeEl("summary", { text: "Advanced tools, fee overrides & technical log" }),
      makeEl(
        "div",
        { class: "btc-fold-body" },
        !showEquivInMain ? renderEquivBox(swap) : null,
        !showFundNoidInMain ? renderFundNoidBox(swap) : null,
        makeEl("div", { class: "btc-btn-row" }, tickReadBtn, tickWriteBtn, statusBtn),
        makeEl(
          "div",
          { class: "btc-form-grid" },
          makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-action-kind", text: "Switch action manually" }), actionSel),
          !isClaimNoid
            ? makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-op-signer-file", text: "Bitcoin key file" }), signerInp)
            : null,
          isClaimNoid
            ? makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-op-noid-to", text: "Parano1d payout override (optional o1...)" }), noidToInp)
            : null,
          !isClaimNoid
            ? makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-op-fee-rate", text: "Fee rate override (sat/vB)" }), feeRateInp)
            : null,
          !isClaimNoid
            ? makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-op-max-fee-rate", text: "Max fee cap (sat/vB)" }), maxFeeRateInp)
            : null,
          ui.opForm.action === "claim" || ui.opForm.action === "refund"
            ? makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-op-lock-outpoint", text: "Lock outpoint override (txid:vout)" }), lockOutpointInp)
            : null,
          ui.opForm.action === "lock" && ui.opForm.replace
            ? makeEl("div", { class: "btc-field" }, makeEl("label", { for: "btc-op-replace-txid", text: "Pending funding txid (for fee bump)" }), replaceTxidInp)
            : null
        ),
        !isClaimNoid ? makeEl("label", { class: "btc-check" }, replaceChk, "Speed up pending Bitcoin tx (RBF fee bump)") : null,
        !showActionInMain ? actionBox : null,
        makeEl(
          "div",
          { class: "btc-kv" },
          kv("Swap ID", swap.id),
          kv("Network", `${swap.profile} (${swap.network})`),
          kv("Amounts", `${swap.noidAmount} NOID / ${swap.btcAmount} BTC (${swap.sats} sats)`),
          kv("Refund block height", swap.locktime != null ? String(swap.locktime) : "—"),
          kv("Observed BTC tx", swap.observedOutpoint || "None yet"),
          kv("Seller BTC key", swap.aliceBtcPubkey),
          kv("Buyer BTC key", swap.bobBtcPubkey),
          kv("Seller NOID", swap.aliceNoid),
          kv("Buyer NOID", swap.bobNoid)
        ),
        makeEl("div", { class: "btc-kv-k", text: "Sanitized technical output" }),
        makeEl("pre", { id: "btc-log", class: logCls, text: ui.log.text })
      )
    );

    return makeEl(
      "section",
      { id: "btc-inspector", class: inspectorCls },
      heroBar,
      renderStepper(swap),
      nextBox,
      pendingIntentBox,
      createdBundleBox,
      showFundNoidInMain ? renderFundNoidBox(swap) : null,
      showEquivInMain ? renderEquivBox(swap) : null,
      btcDepositQr,
      showActionInMain ? actionBox : null,
      advancedFold
    );
  }

  // The tab's title while this screen is open; the page's own title comes back when it closes (the page does not write its title while a screen is over it).
  const PANEL_TITLE = "Bitcoin, No1d Swap";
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

  function render() {
    if (!rootEl) rootEl = byId("btc-root");
    if (!rootEl) return;
    setHidden(rootEl, !ui.open);
    syncToggleButtons();
    syncTitle();
    if (!ui.open) return;

    const netLabel = profileNetworkLabel(ui.config.profile);
    const passReady = Boolean(ui.capabilities && ui.capabilities.passphraseReady);
    const passPill = ui.capabilities
      ? makeEl("span", {
          id: "btc-pass-pill",
          class: passReady ? "btc-pill ok" : "btc-pill warn",
          text: passReady ? "Ready" : "Locked",
        })
      : makeEl("span", { id: "btc-pass-pill", class: "btc-pill", text: ui.loading ? "Loading..." : "Offline" });

    const refreshBtn = makeEl("button", {
      id: "btc-refresh-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.loading || ui.busy ? true : null,
      onclick: () => refresh(),
      text: "Refresh",
    });

    const closeBtn = makeEl("button", {
      id: "btc-close-btn",
      type: "button",
      class: "pg-back",
      "aria-label": "Back to your swaps",
      onclick: () => close(),
      text: "← Your swaps",
    });

    const noidGlyph = H && typeof H.coinGlyph === "function" ? H.coinGlyph("noid", "sm") : null;
    const btcGlyph =
      (H && typeof H.chainGlyph === "function" ? H.chainGlyph("btc", "sm") : null) ||
      (typeof window !== "undefined" && window.NoidActions && typeof window.NoidActions.chainGlyph === "function"
        ? window.NoidActions.chainGlyph("btc", "sm")
        : null) ||
      (H && typeof H.coinGlyph === "function" ? H.coinGlyph("btc", "sm") : null);

    const head = makeEl(
      "header",
      { class: "btc-head" },
      makeEl(
        "div",
        { class: "btc-title-wrap" },
        closeBtn,
        makeEl("h2", { class: "btc-title" }, noidGlyph, btcGlyph, " Swap NOID for Bitcoin ", makeEl("span", { class: "btc-pill asset-btc", text: netLabel })),
        makeEl("p", {
          class: "btc-subtitle",
          text: "Swap NOID for BTC directly. There is no bridge, and nobody holds your coins.",
        })
      ),
      makeEl("div", { class: "btc-head-tools" }, passPill, refreshBtn)
    );

    const swapsPanel = makeEl(
      "div",
      { id: "btc-panel-swaps", class: "btc-tabpanel", role: "tabpanel", hidden: ui.activeTab !== "swaps" ? true : null },
      makeEl(
        "div",
        { class: ui.swaps.length > 0 ? "btc-swaps-layout has-swaps" : "btc-swaps-layout" },
        renderSwapListCard(),
        ui.selectedSwap ? renderInspectorCard() : null
      )
    );

    const newPanel = makeEl(
      "div",
      { id: "btc-panel-new", class: "btc-tabpanel", role: "tabpanel", hidden: ui.activeTab !== "new" ? true : null },
      makeEl("div", { class: "btc-focused-col" }, renderNewSwapTab())
    );

    const settingsPanel = makeEl(
      "div",
      { id: "btc-panel-settings", class: "btc-tabpanel", role: "tabpanel", hidden: ui.activeTab !== "settings" ? true : null },
      makeEl("div", { class: "btc-focused-col" }, renderConfigCard())
    );

    const shell = makeEl(
      "div",
      { class: "btc-shell" },
      head,
      renderSubNav(),
      renderBanners(),
      swapsPanel,
      newPanel,
      settingsPanel
    );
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

  async function open(opts = {}) {
    if (!btcUiEnabled()) return getState();
    ui.open = true;
    if (opts && (opts.tab === "swaps" || opts.tab === "new" || opts.tab === "settings")) {
      ui.activeTab = opts.tab;
      ui.tabChosenByUser = true;
    }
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
    ui.activeTab = "swaps";
    ui.tabChosenByUser = true;
    if (targetId) {
      ui.selectedSwapId = targetId;
      const existing = ui.swaps.find((s) => s && s.id === targetId && !s.error);
      if (existing) {
        ui.selectedSwap = existing;
        syncReplaceTxidForSwap(existing, true);
        syncActionForSwap(existing, true);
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
    ui.activeTab = "new";
    ui.tabChosenByUser = true;
    setNotice(
      "ok",
      isBobTaker
        ? "Loaded Bitcoin offer — paste the seller's swap file below to begin."
        : "Loaded Bitcoin invitation into the swap form below.",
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
      activeTab: ui.activeTab,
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
