"use strict";
/*
 * "Post an offer" for a swap of NOID against SOL or USDC on Solana (Bob's side, 0.4.1): one public offer of Bob's Solana invitation on the public offers board
 * (https://no1dswap.github.io/), by the person's own click. It is the same board and the same note as the Ethereum offers (lib/offerpost.js: kind 32871, tag
 * `no1d-swap-web-v1`, an `invite no1dinv1:...` tag holding the v: 3 Solana invitation, a fresh posting key, 24 hours, three public relays), so the board's crawler and
 * the 0.4.0 programs' own parser (lib/orderbook.js parseLegacyOfferEvent) read it as they read a v: 3 code already. This file adds only what a Solana offer needs:
 *
 *   - the terms check, fail closed (`solTermsOf`): a canonical v: 3 invitation, Solana MAINNET only, the one final program 28uXQfRZ6XRRMDbet4XCPKvikuigLwxyz4uKLNucL1TW
 *     (compared with a literal here, never with a caller's pin), SOL or USDC only (USDT on Solana stays off: it is refused here although the invitation reader still knows it),
 *     the real USDC mint, and the caps of SOL_MAINNET in swap-cli/src/sol_params.rs (500 NOID, 25 SOL, 2,500 USDC). An Ethereum or Bitcoin code is refused.
 *   - the preview (`solPreviewOf`): the exact lines the person confirms, with the refund deadlines of SOL_MAINNET (Solana about 1 hour, NOID about 4 hours 34 minutes).
 *   - a place for the offer before any swap exists (`createSolOffers`). Unlike an Ethereum offer, a Solana swap file cannot be made before the other person's file arrives, so the
 *     offer lives in its own owner-only folder <data>/sol-offers/<id>/: `offer.json` (the invitation code the program itself built from the person's fields) and `offer-post.json`
 *     (the posting key and the state, lib/offerpost.js's own file). Routes name the offer by its id and never carry a code, so a page cannot make the program post a code that
 *     the program did not build (a code taken from the board, for example).
 *   - the automatic "taken" (`autoPass`): only when exactly one open offer matches a Bob swap file of this program (network, program, asset, both amounts, both addresses) whose
 *     phase says the other person's NOID is funded. An unclear match does nothing: a missed "taken" only leaves Withdraw to the person. An aborted swap never closes an offer
 *     (an offer is not bound to one attempt).
 *
 *   - the seller's Solana key (0.4.1, owner's decision): a Solana swap can only be signed by a key sealed in the swap file, and the offer must name its Solana address before any swap
 *     file exists, so "Prepare the offer" makes a fresh key (`makeKey`, lib/sol-ops.js makeOfferKey) sealed in the offer's own folder as sol-key.json under the vault passphrase of
 *     the swap name `offer-<first 12 of the id>`, and the swap made from the offer (`keyFor`) is given exactly that name and that file. NOTHING in this module deletes, moves or
 *     replaces a key file or a folder that holds one (the one `rmdirSync` below only removes a folder that is still empty, after a key that could not be made). That folder is NOT in
 *     the .no1dbackup set: it is the person's to keep.
 *
 * The person's click is the only send, as for Ethereum; nothing secret is sent (no swap key, no hashlock, no swap file, no path, none of the vault's keys). This module reads no
 * environment and opens no socket: `publish` is a parameter.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const solInv = require("./sol-invitation");
const offerpost = require("./offerpost");

const { no } = offerpost;

// ------------------------------------------------------------------------------------------------ what this release posts
const NETWORK = "mainnet";
const LABEL = "Solana mainnet";
/** The one final program (upgrade key removed). A literal on purpose: the posting never reads the pin from anything a caller passes. */
const PROGRAM = "28uXQfRZ6XRRMDbet4XCPKvikuigLwxyz4uKLNucL1TW";
/** The real USDC mint on Solana mainnet. */
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const CONTRACT_VERSION = 2;
// the caps of SOL_MAINNET (swap-cli/src/sol_params.rs), written again here and checked against that file by test/sol-offer.test.js
const MAX_NOID_MICRO = 500_000_000n;
const MIN_NOID_MICRO = 10_000n;
const ASSETS = Object.freeze({
  SOL: Object.freeze({ asset: "SOL", decimals: 9, min: 890_880n, max: 25_000_000_000n, mint: null }),
  USDC: Object.freeze({ asset: "USDC", decimals: 6, min: 1n, max: 2_500_000_000n, mint: USDC_MINT }),
});
/**
 * The refund deadlines of SOL_MAINNET (swap-cli/src/sol_params.rs): `w_a_s` is Alice's reveal window on Solana, `d_offset` the Parano1d deadline in blocks. A Parano1d block is
 * 30 seconds here (SOL_NOID_BLOCK_S of lib/sol-ops.js), so 548 blocks are 16,440 seconds: 4 hours 34 minutes. test/sol-offer.test.js reads both numbers out of the Rust file.
 */
const TIMING = Object.freeze({ solana_s: 3_600, noid_blocks: 548, noid_block_s: 30 });
const NOID_DEADLINE_S = TIMING.noid_blocks * TIMING.noid_block_s;

const ID_RE = /^[0-9a-f]{32}$/;
const OFFER_FILE = "offer.json";
/** The sealed key of an offer, in its folder (lib/sol-ops.js OFFER_KEY_FILE). */
const KEY_FILE = "sol-key.json";
/** The name the swap made from this offer must have: the key is sealed under the vault passphrase of this name. One swap per offer follows (a second would find the name taken). */
/** Any valid address, only to run the terms check before a key is made (never posted, never stored). */
const STAND_IN_SOL = "EMtq5F54UxgEwYx1bmZpRJXNodBPPqjFekwQZNjpzH3w";
const swapNameOf = (id) => `offer-${id.slice(0, 12)}`;
const MAX_OFFER_DIRS = 200;
const LIST_MAX = 50;
// the phases of a Bob swap file in which the other person's NOID is funded (lib/sol-ops.js SOL_PHASES): a swap that is only "created" has nothing of theirs on any chain yet
const FUNDED_PHASES = Object.freeze(["noid_funded", "sol_locked", "sol_claimed", "settled"]);

const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
/** "1 hour", "4 hours 34 minutes". */
function durationWords(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return [h ? plural(h, "hour") : "", m ? plural(m, "minute") : ""].filter(Boolean).join(" ") || "less than a minute";
}
const refundLine = () => `Solana: about ${durationWords(TIMING.solana_s)}. NOID: about ${durationWords(NOID_DEADLINE_S)}.`;

// ------------------------------------------------------------------------------------------------ amounts
const DECIMAL_RE = /^(0|[1-9][0-9]{0,17})(?:\.([0-9]{1,18}))?$/;
/** A plain decimal ("0.5", "25") as whole base units (BigInt, no float). Refuses a sign, an exponent, spaces inside, too many places and zero. */
function unitsOf(text, decimals, label) {
  if (typeof text !== "string") no(400, `The ${label} must be a number written as text.`);
  const m = DECIMAL_RE.exec(text.trim());
  if (!m) no(422, `The ${label} must be a plain number such as 0.5.`);
  const frac = m[2] || "";
  if (frac.length > decimals) no(422, `The ${label} has more than ${decimals} decimal places.`);
  const v = BigInt(m[1]) * 10n ** BigInt(decimals) + BigInt((frac + "0".repeat(decimals)).slice(0, decimals) || "0");
  if (v <= 0n) no(422, `The ${label} must be more than zero.`);
  return v;
}
const clean = (s) => String(s).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 300);

// ------------------------------------------------------------------------------------------------ the terms
/**
 * What is published, from a Solana invitation code. The code must be the canonical v: 3 code of a Solana MAINNET swap of SOL or USDC for NOID: the program's one pinned program, the real
 * USDC mint, both amounts inside the caps. Anything else (an Ethereum or Bitcoin code, USDT, a test network, a code that is not in its canonical form) is refused.
 * @returns {{invite:object, fields:object, code:string, asset:string, assetSpec:object, noidMicro:bigint, units:bigint}}
 */
function solTermsOf(code) {
  if (typeof code !== "string" || code.length === 0 || code.length > solInv.MAX_CODE_BYTES) no(409, "That is not a Solana offer code this program can post.");
  const r = solInv.decodeSolInvite(code); // no pin override is ever passed: mainnet is the one pinned program inside sol-invitation.js
  if (!r.ok) no(409, `That is not a Solana offer code this program can post: ${clean(r.why)}`);
  const inv = r.invite;
  if (r.canonicalCode !== code) no(409, "That Solana offer code is not in its canonical form.");
  if (inv.chain !== "solana" || inv.v !== 3) no(409, "That is not a Solana offer code this program can post.");
  if (inv.network !== NETWORK) no(409, "Offers are posted for Solana mainnet swaps only.");
  if (inv.program !== PROGRAM) no(409, "This swap does not use the program's final Solana program: the board would not show it.");
  if (inv.contract_version !== CONTRACT_VERSION) no(409, "This contract version is not used on the board.");
  if (inv.asset === "USDT") no(409, "USDT on Solana is not offered in this release.");
  const spec = Object.prototype.hasOwnProperty.call(ASSETS, inv.asset) ? ASSETS[inv.asset] : null;
  if (!spec) no(409, "Solana offers are posted for SOL and USDC only.");
  if (inv.mint !== spec.mint) no(409, spec.mint ? "This swap does not use the real USDC token: the board would not show it." : "A SOL offer carries no token.");
  const noidMicro = BigInt(inv.noid_micronoid);
  if (noidMicro < MIN_NOID_MICRO || noidMicro > MAX_NOID_MICRO) no(409, "The NOID amount is over the board's limit for Solana mainnet (500 NOID).");
  const units = BigInt(inv.sol_amount_units);
  if (units < spec.min || units > spec.max) no(409, `The ${spec.asset} amount is outside the board's limits for Solana mainnet.`);
  if (inv.bob_sol === inv.program || inv.bob_sol === inv.mint) no(409, "The Solana address of this offer cannot be offered.");
  return { invite: inv, fields: r.fields, code: r.canonicalCode, asset: spec.asset, assetSpec: spec, noidMicro, units };
}

const digestOf = (code, cleaned, markTaken) => crypto.createHash("sha256").update(["no1d-offer-post-sol-v1", code, cleaned, markTaken ? "1" : "0"].join("\n")).digest("hex").slice(0, 32);

/** The preview: exactly what will be published, as lines the page shows, and the digest that the confirm must carry. Same shape as lib/offerpost.js's, for the Solana offer. */
function solPreviewOf({ code, note, markTaken }) {
  const cleaned = offerpost.cleanNote(note);
  const t = solTermsOf(code);
  const f = t.fields;
  const lines = [
    { k: "Network", v: LABEL },
    { k: "You give", v: `${f.sol_amount} ${t.asset}` },
    { k: "You get", v: `${f.noid_amount} NOID` },
    ...(t.assetSpec.mint ? [{ k: "Token", v: `${t.asset} (${t.assetSpec.mint})` }] : []),
    { k: "Program", v: PROGRAM },
    { k: "Your Solana address", v: `${f.bob_sol} (made by the program for this offer; its key stays sealed on this computer)` },
    { k: "Your Parano1d address", v: f.bob_noid },
    { k: "Refund deadlines", v: refundLine() },
    { k: "Note", v: cleaned || "(none)" },
    { k: "Stays up", v: "24 hours, then it disappears by itself" },
    { k: "Marked taken", v: markTaken === true ? "by the program, when the other person's NOID funding is seen on a swap of yours with these terms" : "not automatically (you can withdraw it yourself)" },
  ];
  return {
    lines,
    note: cleaned,
    network: NETWORK,
    chain: "solana",
    label: LABEL,
    asset: t.asset,
    ...(t.assetSpec.mint ? { token: t.assetSpec.mint } : {}),
    relays: [...offerpost.RELAYS],
    expiry_hours: 24,
    mark_taken: markTaken === true,
    digest: digestOf(t.code, cleaned, markTaken === true),
  };
}

// ------------------------------------------------------------------------------------------------ the offers (a folder each)
/**
 * @param {object} o
 * @param {string} o.rootDir <data>/sol-offers (made owner-only when it is missing)
 * @param {(ev:object)=>Promise<{accepted:number,total?:number}>} o.publish the fixed relays (offerpost.relayPublisher in the program; tests give a stub)
 * @param {()=>number} [o.now] seconds
 * @param {(dir:string)=>void} [o.makeDir] makes an owner-only folder (the program's makeOwnerOnlyDir); the default is mkdir with mode 0700
 * @param {(a:{id:string,dir:string,swapId:string})=>Promise<{pubkey:string}>} o.makeKey makes and seals the offer's Solana key into <dir>/sol-key.json (lib/sol-ops.js makeOfferKey); a refusal carries an HTTP-style `status`
 * @param {()=>Array<object>} [o.listSwaps] the public summaries of this program's Solana swap files (lib/sol-ops.js listSolSwaps().swaps); only the automatic "taken" reads it
 */
function createSolOffers(o) {
  if (!o || typeof o.rootDir !== "string" || !path.isAbsolute(o.rootDir)) throw new Error("createSolOffers: rootDir must be an absolute path");
  const nowS = o.now || (() => Math.floor(Date.now() / 1000));
  const poster = offerpost.createPoster({
    publish: o.publish,
    now: o.now,
    previewOf: solPreviewOf,
    termsOf: solTermsOf,
    ...(o.handoverCapPowBits !== undefined ? { handoverCapPowBits: o.handoverCapPowBits } : {}),
  });
  const root = o.rootDir;
  const makeDir = typeof o.makeDir === "function" ? o.makeDir : (d) => fs.mkdirSync(d, { recursive: true, mode: 0o700 });

  const lstat = (p) => {
    try {
      return fs.lstatSync(p);
    } catch (e) {
      if (e && e.code === "ENOENT") return null;
      throw e;
    }
  };
  /** The root folder, made when missing; never a link or a file. */
  function ensureRoot() {
    const st = lstat(root);
    if (st === null) {
      try {
        makeDir(root);
      } catch {
        no(500, "The folder for offers could not be made. Nothing was posted.");
      }
      return;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) no(500, "The folder for offers is not a plain folder. Nothing was posted.");
  }
  function dirOf(id) {
    if (typeof id !== "string" || !ID_RE.test(id)) no(400, "offer must be an offer id: 32 lower-case hexadecimal characters");
    const dir = path.join(root, id);
    const st = lstat(dir);
    if (st === null || st.isSymbolicLink() || !st.isDirectory()) no(404, "There is no such offer.");
    return dir;
  }
  /** The prepared offer of a folder, or null (a missing, linked, damaged or foreign file reads as nothing: nothing is posted from it). The code is checked again every time it is read. */
  function readOffer(dir) {
    try {
      const f = path.join(dir, OFFER_FILE);
      const st = fs.lstatSync(f);
      if (!st.isFile() || st.isSymbolicLink() || st.size > 4096) return null;
      const j = JSON.parse(fs.readFileSync(f, "utf8"));
      if (!j || j.v !== 1 || j.id !== path.basename(dir) || !ID_RE.test(j.id) || typeof j.code !== "string" || !Number.isSafeInteger(j.created_at)) return null;
      const t = solTermsOf(j.code);
      return { id: j.id, code: t.code, created_at: j.created_at, terms: t };
    } catch {
      return null;
    }
  }
  function offerOf(id) {
    const dir = dirOf(id);
    const rec = readOffer(dir);
    if (!rec) no(409, "This offer's file is damaged. Nothing was posted.");
    return { dir, rec };
  }
  /** The key file of an offer is there, plain and not a link. */
  const keyThere = (dir) => {
    try {
      const st = fs.lstatSync(path.join(dir, KEY_FILE));
      return st.isFile() && !st.isSymbolicLink() && st.size > 0 && st.size <= 65536;
    } catch {
      return false;
    }
  };
  const viewOf = (dir, rec) => {
    const t = rec.terms;
    return {
      offer: rec.id,
      chain: "solana",
      network: NETWORK,
      asset: t.asset,
      noid_amount: t.fields.noid_amount,
      amount: t.fields.sol_amount,
      bob_sol: t.fields.bob_sol,
      bob_noid: t.fields.bob_noid,
      swap_name: swapNameOf(rec.id),
      key_ready: keyThere(dir),
      folder: dir,
      refund: refundLine(),
      created_at: rec.created_at,
      posted: poster.view(dir),
    };
  };
  function entries() {
    let names;
    try {
      names = fs.readdirSync(root);
    } catch {
      return [];
    }
    return names.filter((n) => ID_RE.test(n));
  }

  const FIELDS = new Set(["asset", "noid_amount", "amount", "bob_noid"]);
  let preparing = Promise.resolve();
  const serializePrepare = (fn) => {
    const run = preparing.then(fn, fn);
    preparing = run.then(() => {}, () => {});
    return run;
  };
  return {
    poster,
    root,
    /**
     * "Prepare the offer": checks the person's own fields (the coin, the two amounts, their Parano1d address; nothing is taken from a code, a Solana address, a token address or a program id
     * that a caller names), makes the offer's own Solana key, builds the canonical invitation code with that key's address, checks it with the terms above, keeps it in a folder of its own
     * and sends nothing. The same terms prepared again, while the first offer was not posted, give the same offer (and no second key).
     */
    prepare(fields) {
      return serializePrepare(async () => {
        if (!fields || typeof fields !== "object" || Array.isArray(fields) || Object.getPrototypeOf(fields) !== Object.prototype) no(400, "The offer's fields must be a plain object.");
        for (const k of Object.getOwnPropertyNames(fields)) if (!FIELDS.has(k)) no(400, `The offer takes the coin, the two amounts and your Parano1d address only (not "${clean(k).slice(0, 40)}").`);
        const asset = typeof fields.asset === "string" ? fields.asset.trim().toUpperCase() : "";
        if (asset === "USDT") no(422, "USDT on Solana is not offered in this release.");
        if (!Object.prototype.hasOwnProperty.call(ASSETS, asset)) no(422, "Choose SOL or USDC.");
        const spec = ASSETS[asset];
        const noid = unitsOf(fields.noid_amount, 6, "NOID amount");
        const units = unitsOf(fields.amount, spec.decimals, `${asset} amount`);
        const bobNoid = typeof fields.bob_noid === "string" ? fields.bob_noid.trim() : fields.bob_noid;
        const build = (bobSol) => {
          let code;
          try {
            code = solInv.encodeSolInvite(
              solInv.buildSolInvitation({ network: NETWORK, asset, mint: spec.mint, program: PROGRAM, contract_version: CONTRACT_VERSION, noid_micronoid: noid.toString(), sol_amount_units: units.toString(), bob_noid: bobNoid, bob_sol: bobSol })
            );
          } catch (e) {
            no(422, clean((e && e.message) || "That offer cannot be made."));
          }
          solTermsOf(code); // the last gate: the same check the preview, the post and every read make
          return code;
        };
        // the terms are checked once before a key is made (a stand-in address), so a refused offer never makes a key
        build(STAND_IN_SOL);
        ensureRoot();
        const ids = entries();
        for (const id of ids) {
          const dir = path.join(root, id);
          const rec = readOffer(dir);
          const i = rec && rec.terms.invite;
          if (i && i.asset === asset && i.noid_micronoid === noid.toString() && i.sol_amount_units === units.toString() && i.bob_noid === bobNoid && lstat(path.join(dir, offerpost.FILE)) === null && keyThere(dir)) return viewOf(dir, rec); // never posted: the same offer
        }
        if (ids.length >= MAX_OFFER_DIRS) no(409, `There are too many prepared offers (${MAX_OFFER_DIRS}). Move old folders out of sol-offers/ first.`);
        if (typeof o.makeKey !== "function") no(409, "A Solana address cannot be made for the offer here.");
        const id = crypto.randomBytes(16).toString("hex");
        const dir = path.join(root, id);
        try {
          makeDir(dir);
        } catch {
          no(500, "The offer could not be saved. Nothing was posted.");
        }
        let key;
        try {
          key = await o.makeKey({ id, dir, swapId: swapNameOf(id) });
        } catch (e) {
          // a folder that is still empty goes (it has no key); one that holds anything stays. This is the only removal in this module.
          try {
            fs.rmdirSync(dir);
          } catch {
            /* not empty, or already gone: left as it is */
          }
          const st = e && Number.isInteger(e.status) ? e.status : 0;
          if (st >= 400 && st < 500) no(st, clean((e && e.message) || "The offer's Solana address could not be made."));
          no(500, "The offer's Solana address could not be made. Nothing was posted.");
        }
        if (!key || typeof key.pubkey !== "string" || !keyThere(dir)) no(500, "The offer's Solana address could not be made. Nothing was posted.");
        let code;
        const dst = path.join(dir, OFFER_FILE);
        const tmp = path.join(dir, `.${OFFER_FILE}.${crypto.randomBytes(6).toString("hex")}.tmp`);
        try {
          code = build(key.pubkey);
          fs.writeFileSync(tmp, JSON.stringify({ v: 1, id, code, created_at: nowS() }) + "\n", { flag: "wx", mode: 0o600 });
          fs.renameSync(tmp, dst);
        } catch (e) {
          try {
            fs.unlinkSync(tmp);
          } catch {
            /* tmp was never created or already moved */
          }
          // the folder now holds a key: it is left alone, whatever happened
          if (e instanceof offerpost.OfferPostError) throw e;
          no(500, "The offer could not be saved. Nothing was posted.");
        }
        return viewOf(dir, readOffer(dir));
      });
    },
    /** The offers of this computer, newest first (at most 50): no key, no code. */
    list() {
      const out = [];
      for (const id of entries()) {
        const dir = path.join(root, id);
        const st = lstat(dir);
        if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
        const rec = readOffer(dir);
        if (rec) out.push(viewOf(dir, rec));
      }
      out.sort((a, b) => b.created_at - a.created_at || (a.offer < b.offer ? -1 : 1));
      return out.slice(0, LIST_MAX);
    },
    /** The preview of exactly what would be published. Nothing is sent. */
    preview({ offer, note, markTaken }) {
      const { rec } = offerOf(offer);
      return solPreviewOf({ code: rec.code, note, markTaken });
    },
    /** Posts the open offer; `confirm` must be the preview's digest. Optional `handoverPub` publishes a companion kind 32872 capability note (never stores hsec). */
    async post(opts) {
      if (!opts || typeof opts !== "object") no(400, "offer post options are required");
      for (const k of Object.getOwnPropertyNames(opts)) {
        if (k === "hsec" || k === "handoverSec" || k === "handover_sec" || k === "takeKey" || k === "take_key") {
          no(400, "handover secret keys must never be stored in offer-post.json");
        }
      }
      const { offer, note, markTaken, confirm, handoverPub } = opts;
      const { dir, rec } = offerOf(offer);
      const v = await poster.post({
        dir,
        code: rec.code,
        note,
        markTaken,
        confirm,
        ...(handoverPub !== undefined ? { handoverPub } : {}),
      });
      return { offer: rec.id, ...v };
    },
    /** "taken" or "closed" (a newer note with the same key), or "open" to send the open note again when no relay took it. */
    async setStatus({ offer, status, withdraw, d }) {
      const { dir, rec } = offerOf(offer);
      if (d !== undefined && d !== null) {
        const active = poster.state(dir);
        if (typeof d !== "string" || !active || active.d !== d) no(409, "This offer is no longer the active offer.");
      }
      const v = status === "open" ? await poster.republish({ dir, code: rec.code }) : await poster.setStatus({ dir, status, withdraw: withdraw === true });
      return { offer: rec.id, ...v };
    },
    /** Explicit withdrawal helper: publishes closed kind 32871 note (+ companion kind 32872 closed note when handover was enabled) and NIP-09 deletion. */
    async withdraw({ offer, d } = {}) {
      return this.setStatus({ offer, status: "closed", withdraw: true, d });
    },
    /** The state of one offer (no key, no code). */
    view(id) {
      const { dir, rec } = offerOf(id);
      return viewOf(dir, rec);
    },
    /**
     * What the swap made from this offer needs (lib/sol-routes.js create): the name it must have, the key file the offer folder holds and its address, and the offer's terms to the base
     * unit. The key file is only named, never read or opened here.
     */
    keyFor(id) {
      const { dir, rec } = offerOf(id);
      if (!keyThere(dir)) no(409, "This offer's key file is missing, so a swap cannot be made from it.");
      const i = rec.terms.invite;
      return {
        offer: rec.id,
        swapId: swapNameOf(rec.id),
        keyFile: path.join(dir, KEY_FILE),
        pubkey: i.bob_sol,
        asset: rec.terms.asset,
        mint: i.mint,
        program: i.program,
        noidMicronoid: i.noid_micronoid,
        solAmountUnits: i.sol_amount_units,
        bobNoid: i.bob_noid,
      };
    },
    /**
     * One pass of the automatic "taken" (the program's timer): for each open offer whose choice was ticked, once a Bob swap file of this program with exactly the offer's terms shows
     * the other person's NOID funded. Only one open offer may match that swap; two (or none) do nothing. Never throws. Returns how many sends it started.
     */
    autoPass(swapsIn) {
      try {
        const now = nowS();
        const open = [];
        for (const id of entries()) {
          const dir = path.join(root, id);
          const st = poster.state(dir);
          if (!st || st.mark_taken !== true || st.expires_at <= now) continue;
          const wants = st.status === "open" || (st.status === "taken" && st.published_status !== "taken");
          if (!wants) continue;
          const rec = readOffer(dir);
          if (rec) open.push({ dir, inv: rec.terms.invite });
        }
        if (!open.length) return 0;
        const swaps = Array.isArray(swapsIn) ? swapsIn : typeof o.listSwaps === "function" ? o.listSwaps() : [];
        let started = 0;
        const done = new Set();
        for (const sw of swaps) {
          if (!sw || sw.role !== "bob" || !FUNDED_PHASES.includes(sw.phase)) continue;
          const hits = open.filter((x) => matches(x.inv, sw));
          if (hits.length === 1 && !done.has(hits[0].dir)) {
            done.add(hits[0].dir);
            if (poster.autoTaken({ dir: hits[0].dir, fundingSeen: true })) started += 1;
          }
        }
        return started;
      } catch {
        return 0;
      }
    },
  };
}

/** A Bob swap file of this program has exactly the terms of the invitation (every field of it): network, program, coin, token, both amounts, both addresses. */
function matches(inv, sw) {
  return (
    sw.network === NETWORK &&
    sw.programId === inv.program &&
    typeof sw.asset === "string" &&
    sw.asset.toUpperCase() === inv.asset &&
    (inv.mint === null ? true : sw.mint === inv.mint) &&
    sw.solAmountUnits === inv.sol_amount_units &&
    sw.amountMicronoid === inv.noid_micronoid &&
    sw.bobNoid === inv.bob_noid &&
    sw.bobSender === inv.bob_sol
  );
}

module.exports = { NETWORK, LABEL, PROGRAM, USDC_MINT, CONTRACT_VERSION, MAX_NOID_MICRO, MIN_NOID_MICRO, ASSETS, TIMING, NOID_DEADLINE_S, FUNDED_PHASES, ID_RE, OFFER_FILE, KEY_FILE, swapNameOf, durationWords, refundLine, unitsOf, solTermsOf, solPreviewOf, digestOf, createSolOffers, matches };
