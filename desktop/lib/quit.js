"use strict";
/*
 * Quit confirmation (build spec 7.4). While any swap is active, quitting asks first and names every swap at stake and until when.
 * The system's own shutdown or log-off is never blocked. Takes the Electron module as an argument.
 */

function trimDecimal(int, frac) {
  const f = frac.replace(/0+$/, "");
  return f ? `${int}.${f}` : int;
}

/** "5000000" micro-NOID -> "5"; "1500000" -> "1.5". null on bad input. */
function formatNoid(micro) {
  if (typeof micro !== "string" || !/^\d+$/.test(micro)) return null;
  const n = BigInt(micro);
  return trimDecimal((n / 1000000n).toString(), (n % 1000000n).toString().padStart(6, "0"));
}

/** "1000000000000000" wei -> "0.001". null on bad input. */
function formatEth(wei) {
  if (typeof wei !== "string" || !/^\d+$/.test(wei)) return null;
  const n = BigInt(wei);
  return trimDecimal((n / 10n ** 18n).toString(), (n % 10n ** 18n).toString().padStart(18, "0"));
}

/** "25000000" base units (6 decimals default; 18 decimals on BSC) -> "25". null on bad input. */
function formatToken(units, decimals = 6) {
  if (typeof units !== "string" || !/^\d+$/.test(units)) return null;
  const d = Number.isInteger(decimals) && decimals >= 0 && decimals <= 18 ? decimals : 6;
  const n = BigInt(units);
  if (d === 0) return n.toString();
  const scale = 10n ** BigInt(d);
  return trimDecimal((n / scale).toString(), (n % scale).toString().padStart(d, "0"));
}

/** "1500000000" lamports (9 decimals: SOL) -> "1.5". null on bad input. */
function formatSol(lamports) {
  if (typeof lamports !== "string" || !/^\d+$/.test(lamports)) return null;
  const n = BigInt(lamports);
  return trimDecimal((n / 10n ** 9n).toString(), (n % 10n ** 9n).toString().padStart(9, "0"));
}

/** "15000000" satoshis (8 decimals: BTC) -> "0.15". null on bad input. */
function formatBtc(sats) {
  if (typeof sats !== "string" || !/^\d+$/.test(sats)) return null;
  const n = BigInt(sats);
  return trimDecimal((n / 10n ** 8n).toString(), (n % 10n ** 8n).toString().padStart(8, "0"));
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function untilPhrase(s) {
  if (typeof s.until_text === "string" && s.until_text.trim()) return `until ${s.until_text.trim()}`;
  if (Number.isFinite(s.until_unix)) {
    const d = new Date(s.until_unix * 1000);
    return `until about ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  return "until a time the program cannot read now";
}

function nativeUnitFor(s, upperAsset) {
  if (upperAsset === "POL" || upperAsset === "BNB" || upperAsset === "ETH") return upperAsset;
  const prof = s && typeof s.profile === "string" ? s.profile.trim().toLowerCase() : "";
  if (prof === "polygon" || prof === "polygon-amoy") return "POL";
  if (prof === "bsc" || prof === "bsc-testnet") return "BNB";
  return "ETH";
}

function tokenDecimalsFor(s) {
  const rawDec = s && s.coins && Number.isInteger(s.coins.token_decimals) ? s.coins.token_decimals : s && Number.isInteger(s.token_decimals) ? s.token_decimals : null;
  if (rawDec !== null && rawDec >= 0 && rawDec <= 18) return rawDec;
  const prof = s && typeof s.profile === "string" ? s.profile.trim().toLowerCase() : "";
  if (prof === "bsc" || prof === "bsc-testnet") return 18;
  return 6;
}

/** One line per swap, built only from the fixed AtStake fields: "You sell NOID: 5 NOID in the contract until about 14:20". */
function lineFor(s) {
  const rawAsset = (s && (s.asset || (s.coins && s.coins.asset))) || null;
  const upperAsset = typeof rawAsset === "string" ? rawAsset.trim().toUpperCase() : null;
  const isSol = upperAsset === "SOL";
  const isBtc = upperAsset === "BTC";
  const isToken = upperAsset === "USDT" || upperAsset === "USDC";
  const bobUnit = isSol ? "SOL" : isBtc ? "BTC" : isToken ? upperAsset : nativeUnitFor(s, upperAsset);
  const role = s.role === "bob" ? `You sell ${bobUnit}` : "You sell NOID";
  let coin = null;
  if (s.role === "bob") {
    if (isSol) {
      coin = formatSol(s.coins && (s.coins.sol_lamports ?? s.coins.sol_units));
    } else if (isBtc) {
      coin = formatBtc(s.coins && s.coins.btc_sats);
    } else if (isToken) {
      coin = formatToken(s.coins && (s.coins.token_amount ?? s.coins.sol_units), tokenDecimalsFor(s));
    } else {
      coin = formatEth(s.coins && s.coins.eth_wei);
    }
  } else {
    coin = formatNoid(s.coins && s.coins.noid_micronoid);
  }
  const unit = s.role === "bob" ? bobUnit : "NOID";
  const amount = coin ? `${coin} ${unit}` : "coins";
  const where = s.in_contract ? "in the contract" : "committed to this swap";
  return `${role}: ${amount} ${where} ${untilPhrase(s)}`;
}

function quitText(list) {
  const active = (Array.isArray(list) ? list : []).filter((s) => s && s.active === true);
  return {
    title: "A swap is still running",
    message: active.length === 1 ? "A swap is still running." : `${active.length} swaps are still running.`,
    detail:
      active.map(lineFor).join("\n") +
      "\n\nIf the program is closed, it cannot send what a swap needs while you are away. A swap that needs a step before its time can then lose coins.",
  };
}

/**
 * @param {object} o
 * @param {object} o.electron
 * @param {() => object[]} o.getList   the last AtStake list
 * @param {() => (object|null)} [o.getWindow]   parent window of the dialog
 * @param {() => void} [o.onAccepted]  called when a quit is let through
 */
function createQuitGuard({ electron, getList, getWindow, onAccepted }) {
  const { app, dialog } = electron;
  let confirmed = false;
  let systemShutdown = false;
  let asking = false;

  function beforeQuit(event) {
    if (confirmed || systemShutdown) {
      if (onAccepted) onAccepted();
      return;
    }
    const list = getList();
    const anyActive = Array.isArray(list) && list.some((s) => s && s.active === true);
    if (!anyActive) {
      if (onAccepted) onAccepted();
      return;
    }
    event.preventDefault();
    if (asking) return;
    asking = true;
    const text = quitText(list);
    const parent = getWindow ? getWindow() : null;
    const options = { type: "warning", buttons: ["Keep running", "Quit anyway"], defaultId: 0, cancelId: 0, noLink: true, title: text.title, message: text.message, detail: text.detail };
    const pending = parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
    Promise.resolve(pending).then(
      (r) => {
        asking = false;
        if (r && r.response === 1) {
          confirmed = true;
          app.quit();
        }
      },
      () => {
        asking = false;
      },
    );
  }

  return {
    install() {
      app.on("before-quit", beforeQuit);
    },
    /** The operating system is shutting down or logging off: never block it. */
    markSystemShutdown() {
      systemShutdown = true;
    },
    beforeQuit,
    isConfirmed: () => confirmed,
  };
}

module.exports = { createQuitGuard, quitText, lineFor, formatNoid, formatEth, formatToken, formatSol, formatBtc };
