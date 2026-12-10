/* noid-swap "Provide Liquidity" panel (window.NoidLiquidityPanel), v0.8.0 P1-6.
 * Ethereum L1 only, selling NOID for ETH, USDC or USDT. The page sends DRAFTS and requests: going live, clearing a halt and marking a
 * parked swap handled each open the program's own confirmation window (the main process), which this page cannot answer. No terminal,
 * no JSON to edit, no secret: the page only ever sees public addresses and amounts.
 * Renders inside #lp-root with DOM APIs only (createElement + textContent + addEventListener): no HTML strings, no inline style or handler.
 */
(() => {
  "use strict";

  const POLL_MS = 5000;
  const ASSETS = ["ETH", "USDC", "USDT"];
  let H = {};
  let rootEl = null;
  let timer = null;
  // the shell is built once per opening; a poll redraws the status parts only, never the settings form (no lost typing or focus)
  let regions = null; // { live, actions, funding }

  const ui = {
    open: false,
    loading: false,
    busy: false,
    status: null,
    addresses: null,
    unavailable: null,
    notice: null,
    form: { network: "sepolia", assets: ["ETH"], budgetNoid: "", perSwapCapNoid: "", spreadPct: "0.75", coldRecoveryAddress: "", priceUrl: "" },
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
      if (out && out.cancelled) ui.notice = { kind: "warn", text: "Cancelled in the confirmation window." };
      else if (okText) ui.notice = { kind: "ok", text: okText };
      return out;
    } catch (e) {
      ui.notice = { kind: "bad", text: (e && e.message) || "refused" };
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
  // clear-halt and mark-handled bind to the CONFIRMED settings (also while the engine only watches active swaps after a restart)
  const hash = () => status().liveHash || null;

  // ------------------------------------------------------------------------------------------------ rendering

  function statusLine() {
    const s = status();
    let label = "Off";
    let cls = "lp-pill";
    if (s.recoveryOnly) {
      label = "Watching active swaps";
      cls = "lp-pill warn";
    } else if (s.live && s.quoting) {
      label = "Offering";
      cls = "lp-pill ok";
    } else if (s.live && s.draining) {
      label = "Draining";
      cls = "lp-pill warn";
    } else if (s.live) {
      label = "Paused";
      cls = "lp-pill warn";
    } else if (s.halted) {
      label = "Halted";
      cls = "lp-pill bad";
    }
    const why = [];
    for (const p of s.paused || []) {
      why.push(
        {
          user: "you paused new offers",
          drain: "draining",
          suspend: "the computer slept",
          locked: "the screen is locked",
          battery: "on battery power",
          unsafe_notice: "a signed security notice",
          resuming: "resuming",
          settings_changed: "the settings changed and are not confirmed yet",
          relaunch: "the program restarted: confirm Go live again to offer",
        }[p] || p,
      );
    }
    return el(
      "div",
      { class: "lp-status" },
      el("span", { class: cls, text: label }),
      why.length ? el("span", { class: "lp-muted", text: ` New offers held: ${why.join(", ")}.` }) : null,
      s.remote
        ? el(
            "span",
            { class: "lp-pill warn", title: "Two public Parano1d nodes: one swap at a time, small per-swap caps" },
            `Remote nodes: at most ${s.remoteCaps ? s.remoteCaps.noid : "2,000 NOID"} per swap, one swap at a time`,
          )
        : null,
    );
  }

  function banners() {
    const s = status();
    const out = [];
    if (ui.notice) out.push(el("p", { class: `lp-banner ${ui.notice.kind}`, role: "status", text: ui.notice.text }));
    if (s.unsafeNotice) out.push(el("p", { class: "lp-banner bad", text: "New swaps are paused in this version by a signed security notice. Active swaps go on." }));
    if (s.halted) out.push(el("p", { class: "lp-banner bad", text: `Halted: ${(s.haltReasons || []).slice(-2).join("; ") || "see the needs-you list"}` }));
    if (s.lastError) out.push(el("p", { class: "lp-banner warn", text: s.lastError }));
    if (s.editedWhileLive) out.push(el("p", { class: "lp-banner warn", text: "Your changes are not live: new offers are held until you check and confirm them. The engine keeps the confirmed settings for active swaps." }));
    return out;
  }

  /** I4: what actually bounds a loss if malware runs as the same user on this computer. */
  const HARD_CAPS_TEXT =
    "These maker keys are separate from your manual swap keys (they are derived for the maker only and kept in their own folder). " +
    "Against malware running as your own user on this computer, the only hard caps are the on-chain vault's period budget and what you deposit to the hot wallets: deposit no more than you are ready to lose.";

  function addressRow(label, value, hint) {
    return el(
      "div",
      { class: "lp-addr" },
      el("div", { class: "lp-addr-label", text: label }),
      el("code", { class: "lp-addr-value", text: value || "…" }),
      value && typeof H.copyButton === "function" ? H.copyButton(value, label) : null,
      hint ? el("div", { class: "lp-muted", text: hint }) : null,
    );
  }

  function fundingCard() {
    const a = ui.addresses || {};
    const d = status().draft;
    const canFund = !!a.vaultRoot && !a.vaultFunded && !!a.hotWallet;
    return el(
      "section",
      { class: "lp-card", "aria-labelledby": "lp-h-fund" },
      el("h3", { id: "lp-h-fund", text: "Funding" }),
      el(
        "ol",
        { class: "lp-steps" },
        el("li", { text: "Send the NOID you want to sell to the hot wallet below." }),
        el("li", { text: "Move it into the liquidity vault with “Fund the vault…”: the vault, not the hot wallet, is what pays takers, at most the budget per period." }),
        el("li", { text: "Keep a little ETH on the Ethereum hot address for claim and refund fees." }),
      ),
      addressRow("NOID hot wallet", a.hotWallet, a.hotWallet ? "Step 1: send NOID here." : "Made by the first settings check."),
      addressRow("Liquidity vault (on chain)", a.vaultRoot, a.vaultRoot ? (a.vaultFunded ? "Funded: the vault has moved past its first deposit." : "Made by the first Go live. Do not send here directly: use “Fund the vault…”.") : "Made by the first Go live."),
      canFund
        ? el(
            "div",
            { class: "lp-row" },
            el(
              "label",
              { class: "lp-field", for: "lp-fund-amount" },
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
              class: "btn",
              disabled: ui.busy ? true : null,
              onclick: () => act(() => api("POST", "/api/maker/fund-vault", { amountNoid: String(ui.fundAmount).trim() }), "The vault deposit was sent. It counts once the Parano1d nodes see it."),
              text: "Fund the vault…",
            }),
          )
        : null,
      addressRow("Ethereum hot address (fees)", a.ethHotWallet, "Step 3: a little ETH for Ethereum fees."),
      addressRow("Cold recovery address", d ? d.coldRecoveryAddress : null, "Anything left in the vault can only be swept back here."),
      el("p", { class: "lp-note", text: status().budgetNote || "" }),
      el("p", { class: "lp-note lp-hard-caps", text: HARD_CAPS_TEXT }),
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
      "section",
      { class: "lp-card lp-vault-window", "aria-label": "Liquidity vault window" },
      el("p", { class: v.expired || v.endsSoon ? "lp-warn" : "lp-muted", text: line }),
      canRenew
        ? el("button", {
            type: "button",
            class: "btn btn-secondary",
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
      { class: "lp-field", for: id },
      el("span", { text: label }),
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
    );
  }

  function settingsCard() {
    const s = status();
    const assetBoxes = ASSETS.map((a) =>
      el(
        "label",
        { class: "lp-check" },
        el("input", {
          type: "checkbox",
          checked: ui.form.assets.includes(a) ? true : null,
          onchange: (e) => {
            const set = new Set(ui.form.assets);
            if (e.target.checked) set.add(a);
            else set.delete(a);
            ui.form.assets = ASSETS.filter((x) => set.has(x));
            invalidateCheck();
          },
        }),
        ` ${a}`,
      ),
    );
    const net = el(
      "select",
      {
        id: "lp-network",
        onchange: (e) => {
          ui.form.network = e.target.value;
          invalidateCheck();
        },
      },
      el("option", { value: "sepolia", selected: ui.form.network === "sepolia" ? true : null, text: "Ethereum Sepolia (test)" }),
      el("option", { value: "mainnet", selected: ui.form.network === "mainnet" ? true : null, text: "Ethereum mainnet" }),
    );
    return el(
      "section",
      { class: "lp-card", "aria-labelledby": "lp-h-set" },
      el("h3", { id: "lp-h-set", text: "Your offer" }),
      el("p", { class: "lp-muted", text: "You sell NOID; takers pay in the coins you tick. Buying NOID, other chains and Bitcoin come in later versions." }),
      el("label", { class: "lp-field", for: "lp-network" }, el("span", { text: "Network" }), net),
      el("div", { class: "lp-field" }, el("span", { text: "Paid in" }), el("div", { class: "lp-checks" }, assetBoxes)),
      input("lp-budget", "Budget (NOID for this period)", "budgetNoid", { inputmode: "decimal", placeholder: "250" }),
      input("lp-cap", "Per-swap cap (NOID)", "perSwapCapNoid", { inputmode: "decimal", placeholder: "25" }),
      input("lp-spread", "Spread (% above the market price)", "spreadPct", { inputmode: "decimal", placeholder: "0.75" }),
      input("lp-cold", "Cold recovery address (Parano1d)", "coldRecoveryAddress", { placeholder: "o1…" }),
      input("lp-price", "Price feed (https address of the NOID price JSON)", "priceUrl", { placeholder: "https://…" }),
      s.remote ? el("p", { class: "lp-note", text: "Remote nodes: a swap above the remote cap is never offered, whatever the per-swap cap says." }) : null,
      regions.actions,
    );
  }

  /** The buttons and verdicts under the form: redrawn on every poll (they follow the engine), unlike the inputs above them. */
  function settingsActions() {
    const s = status();
    const checked = ui.check && ui.check.ok && ui.check.hash === s.configHash;
    return [
      el(
        "div",
        { class: "lp-row" },
        el("button", { type: "button", class: "btn", disabled: ui.busy ? true : null, onclick: () => checkSettings(), text: "Check settings" }),
        checked && !s.armed
          ? el("button", {
              type: "button",
              class: "btn primary",
              disabled: ui.busy || s.unsafeNotice ? true : null,
              onclick: () => act(() => api("POST", "/api/maker/live", { hash: ui.check.hash }), "Live. The engine recovers any active swap first, then offers."),
              text: s.editedWhileLive ? "Confirm the changes…" : "Go live…",
            })
          : null,
      ),
      ui.check && !ui.check.ok ? el("p", { class: "lp-banner bad", text: (ui.check.errors || []).join("; ") || "refused" }) : null,
      checked ? el("p", { class: "lp-muted", text: `Checked. Settings fingerprint ${ui.check.hash.slice(0, 16)}: the confirmation window shows the same.` }) : null,
      s.armed ? el("p", { class: "lp-muted", text: "Changing anything here holds new offers until you confirm again." }) : null,
    ];
  }

  function controlsCard() {
    const s = status();
    if (!s.engineRunning && !s.armed) return null;
    const paused = (s.paused || []).includes("user");
    return el(
      "section",
      { class: "lp-card", "aria-labelledby": "lp-h-ctl" },
      el("h3", { id: "lp-h-ctl", text: "Controls" }),
      el(
        "div",
        { class: "lp-row" },
        paused
          ? el("button", { type: "button", class: "btn", disabled: ui.busy || s.unsafeNotice ? true : null, onclick: () => act(() => api("POST", "/api/maker/resume", {}), "New offers resumed."), text: "Resume new offers" })
          : el("button", { type: "button", class: "btn", disabled: ui.busy ? true : null, onclick: () => act(() => api("POST", "/api/maker/pause", {}), "New offers paused. Active swaps go on."), text: "Pause new offers" }),
        el("button", {
          type: "button",
          class: "btn ghost",
          disabled: ui.busy || s.draining ? true : null,
          onclick: () => act(async () => {
            const out = await api("POST", "/api/maker/drain", {});
            ui.notice = { kind: "ok", text: `Draining: no new offers; the engine stops when the active swaps end (${etaText(out.drainEtaSeconds)}).` };
            return out;
          }, null),
          text: "Drain active swaps",
        }),
      ),
      el("p", { class: "lp-muted", text: "Pause keeps the engine running for your active swaps. Drain also stops it once they end. Quitting the program asks first while a swap is active." }),
      s.draining ? el("p", { class: "lp-muted", text: `Draining, ${etaText(s.drainEtaSeconds)} left.` }) : null,
    );
  }

  function swapsCard() {
    const s = status();
    const list = s.activeSwaps || [];
    const needs = s.needsYou || [];
    const h = hash();
    return el(
      "section",
      { class: "lp-card", "aria-labelledby": "lp-h-swaps" },
      el("h3", { id: "lp-h-swaps", text: `Active swaps (${list.length})` }),
      list.length === 0 ? el("p", { class: "lp-muted", text: "None." }) : null,
      el(
        "ul",
        { class: "lp-list" },
        list.map((w) => el("li", {}, el("code", { text: w.swap_id.slice(0, 12) }), ` ${w.noid} NOID for ${w.asset} on ${w.network}: ${w.phase}`, w.needs_you ? el("span", { class: "lp-pill bad", text: " needs you" }) : null)),
      ),
      needs.length ? el("h4", { text: "Needs you" }) : null,
      el(
        "ul",
        { class: "lp-list" },
        needs.map((n) =>
          el(
            "li",
            {},
            el("code", { text: n.swap_id.slice(0, 12) }),
            ` ${n.reason}`,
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
      s.halted && h
        ? el("button", {
            type: "button",
            class: "btn ghost",
            disabled: ui.busy ? true : null,
            onclick: () => act(() => api("POST", "/api/maker/clear-halt", { hash: h }), "Halt cleared."),
            text: "Clear the halt…",
          })
        : null,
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
      fill(regions.live, [statusLine(), banners(), controlsCard(), vaultWindowRow(), swapsCard()]);
      fill(regions.actions, settingsActions());
      return; // the funding card changes only after an action (a full redraw)
    }
    const head = el(
      "header",
      { class: "lp-head" },
      el("button", { type: "button", class: "pg-back", "aria-label": "Back to your swaps", onclick: () => close(), text: "← Your swaps" }),
      el("h2", { class: "lp-title", text: "Provide Liquidity" }),
      el("p", { class: "lp-muted", text: "Sell NOID on Ethereum for ETH, USDC or USDT, automatically, within the limits you set." }),
    );
    rootEl.textContent = "";
    if (ui.unavailable) {
      regions = null;
      rootEl.appendChild(el("div", { class: "lp-shell" }, head, el("p", { class: "lp-banner warn", text: ui.unavailable })));
      return;
    }
    regions = { live: el("div", { class: "lp-live" }), actions: el("div", { class: "lp-actions" }), funding: el("div", { class: "lp-funding" }) };
    fill(regions.live, [statusLine(), banners(), controlsCard(), vaultWindowRow(), swapsCard()]);
    fill(regions.actions, settingsActions());
    fill(regions.funding, fundingCard());
    rootEl.appendChild(el("div", { class: "lp-shell" }, head, regions.live, settingsCard(), regions.funding));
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

  window.NoidLiquidityPanel = { init, open, close, toggle, refresh, getState, _pctToBps: pctToBps, _etaText: etaText };
})();
