"use strict";
/*
 * /api/maker/* (v0.8.0 P1 "Provide Liquidity", Ethereum L1 sell-noid). The page sends DRAFTS and requests only: going live, clearing the
 * halt latch and acknowledging a parked swap each open a main-process confirmation dialog bound to sha256(config) (desktop/lib/makercontrol.js),
 * which the page cannot answer. No secret, path or node address is ever answered.
 *
 *   GET  /api/maker/status       the public state of the liquidity engine
 *   GET  /api/maker/addresses    the hot wallet (NOID, for the mm_vault) and the Ethereum hot address (for gas)
 *   POST /api/maker/draft        { draft }        -> swap-cli maker check; { ok, hash } (any change turns live mode off)
 *   POST /api/maker/live         { hash }         -> the dialog; refused while the signed "unsafe for new swaps" notice holds
 *   POST /api/maker/pause        {}               -> "Pause new offers" (active swaps go on)
 *   POST /api/maker/resume       {}               -> refused while the notice holds
 *   POST /api/maker/drain        {}               -> pause, then stop once no swap is active; answers an ETA
 *   POST /api/maker/clear-halt   { hash }
 *   POST /api/maker/ack          { swap, hash }
 *   POST /api/maker/fund-vault   { amountNoid }   -> the program's own confirmation window, then `mm-vault fund` from the hot wallet
 *   POST /api/maker/renew-vault  {}               -> the program's own confirmation window, then the vault is retired (engine stopped,
 *                                                    nothing active); the next settings check starts a new one
 */

const MAKER_BODY_MAX = Object.freeze({
  "/api/maker/draft": 2048,
  "/api/maker/live": 512,
  "/api/maker/pause": 512,
  "/api/maker/resume": 512,
  "/api/maker/drain": 512,
  "/api/maker/clear-halt": 512,
  "/api/maker/ack": 512,
  "/api/maker/fund-vault": 512,
  "/api/maker/renew-vault": 512,
  "/api/maker/reveal-retired-vault": 1024,
  "/api/maker/recover-retired-vault": 1024,
  "/api/maker/sync-retired-vault": 1024,
  "/api/maker/archive-retired-vault": 1024,
});

const NOTICE_TEXT = "New swaps are paused in this version by a signed security notice.";

/**
 * @param {{ getMaker: () => object|null, unsafe: () => {unsafe:boolean, why?:string} }} o
 * @returns {{ get(p): Promise<{status:number, body:object}>|null, post(p, body): Promise<{status:number, body:object}>|null }}
 */
function createMakerRoutes({ getMaker, unsafe }) {
  const noticeHolds = () => {
    try {
      const n = typeof unsafe === "function" ? unsafe() : null;
      return n && n.unsafe === true ? n.why || NOTICE_TEXT : null;
    } catch {
      return null;
    }
  };
  const guarded = async (fn) => {
    const maker = typeof getMaker === "function" ? getMaker() : null;
    if (!maker) return { status: 404, body: { error: "Provide Liquidity is not available in this window" } };
    try {
      return { status: 200, body: await fn(maker) };
    } catch (e) {
      // MakerControlError messages are written for the person and name no path or address; anything else answers a fixed sentence
      if (e && e.name === "MakerControlError") {
        const st = Number.isSafeInteger(e.status) && e.status >= 400 && e.status < 600 ? e.status : 400;
        return { status: st, body: { error: String(e.message).slice(0, 300) } };
      }
      return { status: 500, body: { error: "Provide Liquidity could not answer this request" } };
    }
  };
  const hashOf = (body) => (typeof body.hash === "string" && /^[0-9a-f]{64}$/.test(body.hash) ? body.hash : null);
  return {
    get(p) {
      if (p === "/api/maker/status") return guarded((m) => m.status());
      if (p === "/api/maker/addresses") return guarded((m) => m.addresses());
      if (p === "/api/maker/retired-vaults") return guarded((m) => m.retiredVaults());
      return null;
    },
    post(p, body) {
      switch (p) {
        case "/api/maker/draft":
          return guarded((m) => m.setDraft(body.draft));
        case "/api/maker/live": {
          const why = noticeHolds();
          if (why) return Promise.resolve({ status: 409, body: { error: why } });
          const h = hashOf(body);
          if (!h) return Promise.resolve({ status: 400, body: { error: "hash: the settings fingerprint (64 hex characters)" } });
          return guarded((m) => m.requestLive(h));
        }
        case "/api/maker/pause":
          return guarded((m) => m.pauseNewOffers());
        case "/api/maker/resume": {
          const why = noticeHolds();
          if (why) return Promise.resolve({ status: 409, body: { error: why } });
          return guarded((m) => m.resumeNewOffers());
        }
        case "/api/maker/drain":
          return guarded((m) => m.drain());
        case "/api/maker/fund-vault": {
          const a = body && typeof body.amountNoid === "string" && /^[0-9]{1,9}(\.[0-9]{1,6})?$/.test(body.amountNoid) ? body.amountNoid : null;
          if (!a) return { status: 400, body: { error: "amountNoid: a NOID amount" } };
          return guarded((m) => m.fundVault(a));
        }
        case "/api/maker/renew-vault":
          return guarded((m) => m.renewVault());
        case "/api/maker/reveal-retired-vault": {
          const fn = body && typeof body.filename === "string" && /^[A-Za-z0-9._-]{1,120}\.json$/.test(body.filename) && !body.filename.includes("..") ? body.filename : null;
          if (!fn) return Promise.resolve({ status: 400, body: { error: "filename: a retired vault file name" } });
          return guarded((m) => m.revealRetiredVault(fn));
        }
        case "/api/maker/sync-retired-vault": {
          const fn = body && typeof body.filename === "string" && /^[A-Za-z0-9._-]{1,120}\.json$/.test(body.filename) && !body.filename.includes("..") ? body.filename : null;
          if (!fn) return Promise.resolve({ status: 400, body: { error: "filename: a retired vault file name" } });
          return guarded((m) => m.syncRetiredVault(fn));
        }
        case "/api/maker/archive-retired-vault": {
          const fn = body && typeof body.filename === "string" && /^[A-Za-z0-9._-]{1,120}\.json$/.test(body.filename) && !body.filename.includes("..") ? body.filename : null;
          if (!fn) return Promise.resolve({ status: 400, body: { error: "filename: a retired vault file name" } });
          return guarded((m) => m.archiveRetiredVault(fn));
        }
        case "/api/maker/recover-retired-vault": {
          const fn = body && typeof body.filename === "string" && /^[A-Za-z0-9._-]{1,120}\.json$/.test(body.filename) && !body.filename.includes("..") ? body.filename : null;
          if (!fn) return Promise.resolve({ status: 400, body: { error: "filename: a retired vault file name" } });
          const rawMode = body.mode;
          if (rawMode !== undefined && rawMode !== "auto" && rawMode !== "file" && rawMode !== "cold-key" && rawMode !== "retry-pending") {
            return Promise.resolve({ status: 400, body: { error: "mode: auto, file, cold-key, or retry-pending" } });
          }
          return guarded((m) => (rawMode ? m.recoverRetiredVault(fn, { mode: rawMode }) : m.recoverRetiredVault(fn)));
        }
        case "/api/maker/clear-halt": {
          const h = hashOf(body);
          if (!h) return Promise.resolve({ status: 400, body: { error: "hash: the settings fingerprint (64 hex characters)" } });
          return guarded((m) => m.clearHalt(h));
        }
        case "/api/maker/ack": {
          const h = hashOf(body);
          if (!h) return Promise.resolve({ status: 400, body: { error: "hash: the settings fingerprint (64 hex characters)" } });
          if (typeof body.swap !== "string" || !/^[0-9a-f]{12,64}$/.test(body.swap)) return Promise.resolve({ status: 400, body: { error: "swap: a swap id" } });
          return guarded((m) => m.acknowledgeParked(body.swap, h));
        }
        default:
          return null;
      }
    },
  };
}

module.exports = { createMakerRoutes, MAKER_BODY_MAX };
