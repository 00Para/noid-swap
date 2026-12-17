"use strict";
/*
 * OS notifications (build spec 7.9). The texts are fixed: no line of a tick, no amount, no address and no error text ever
 * reaches a notification. One per kind per swap per 10 minutes. A click calls `onClick(swapId)`.
 */

const TEXTS = Object.freeze({
  alert: "A swap needs a look.",
  alarm: "A swap needs you now.",
  needs_you: "A swap is waiting for you.",
  done: "A swap has finished.",
  late_claim: "A swap needs you now.",
  counterparty_funded: "Counterparty funded on Parano1d — waiting for finality.",
  counterparty_locked: "Counterparty locked on-chain — waiting for finality.",
  secret_revealed: "Secret revealed — claiming your funds now.",
  deadline_closing: "Swap deadline is getting close — check your swap now.",
  maker_halted: "Provide Liquidity stopped for safety. Open it to see why.",
  maker_offer_taken: "A taker accepted your Provide Liquidity offer — swap in progress.",
  maker_swap_done: "Your Provide Liquidity swap finished.",
});
const TRAY_TEXT = "No1d Swap is still running in the tray because a swap is in progress. To quit, use Quit in the tray menu.";
const CRASH_TEXT = "No1d Swap stopped after a second error. Open it again when you can.";
const RATE_MS = 10 * 60 * 1000;
const SWAP_ID = /^(?:[0-9a-f]{32}|sol:(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;
const URGENT_KINDS = Object.freeze(new Set(["alarm", "late_claim", "secret_revealed", "deadline_closing"]));

function createNotifier({ Notification, now = Date.now, onClick, title = "No1d Swap" }) {
  const urgentLast = new Map();
  const infoLast = new Map();
  const live = new Set(); // keeps a shown notification from being collected before the user clicks it

  function show(body, swapId) {
    if (!Notification || (typeof Notification.isSupported === "function" && !Notification.isSupported())) return false;
    const n = new Notification({ title, body, silent: false });
    live.add(n);
    const done = () => live.delete(n);
    if (typeof n.on === "function") {
      n.on("click", () => {
        done();
        if (onClick) onClick(swapId);
      });
      n.on("close", done);
      n.on("failed", done);
    }
    n.show();
    return true;
  }

  return {
    TEXTS,
    notify(kind, swapId) {
      if (!Object.prototype.hasOwnProperty.call(TEXTS, kind)) return false;
      const id = typeof swapId === "string" && SWAP_ID.test(swapId) ? swapId : null;
      const bucket = URGENT_KINDS.has(kind) ? urgentLast : infoLast;
      const key = `${kind}|${id}`;
      const t = now();
      const prev = bucket.get(key);
      if (prev !== undefined && t - prev < RATE_MS) return false;
      bucket.set(key, t);
      return show(TEXTS[kind], id);
    },
    /** The second crash within ten minutes: not rate limited, no swap named. */
    crashNotice() {
      return show(CRASH_TEXT, null);
    },
    /** The first close of the window in a session that only hid it: where the program went and how to quit. Fixed text, not rate limited (the caller sends it once). */
    trayNotice() {
      return show(TRAY_TEXT, null);
    },
  };
}

module.exports = { createNotifier, TEXTS, CRASH_TEXT, TRAY_TEXT, RATE_MS, SWAP_ID, URGENT_KINDS };
