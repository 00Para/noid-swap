"use strict";
/*
 * The origin file of a Bob run folder made by the in-app v2 taker (`taker-v2.json`, written by SwapSet.create in the same step as run.json): which take made the
 * folder, which signed offer it took, and the public context of the hand-over's two signed texts. It lets the program find the folder of a take after a crash
 * (never a second folder), lets the signing step build the text it signs from the folder's own files (never from an argument), and lets the swap list say the
 * swap came from an offer. It holds no secret. Read strictly: a file with any other shape is not an origin (null), and a step that needs one refuses.
 */

const fs = require("fs");
const path = require("path");

const FILE = "taker-v2.json";
const HEX64_RE = /^[0-9a-f]{64}$/;
const HEX32_RE = /^[0-9a-f]{32}$/;
const DEC_RE = /^(?:0|[1-9][0-9]{0,38})$/;
const WORD_RE = /^[a-z0-9-]{1,32}$/;
const ASSET_RE = /^[A-Z0-9]{2,12}$/;
const TARGET_RE = /^[0-9A-Za-z._-]{1,128}$/;
const MAX_BYTES = 4096;
const TOP_KEYS = ["v", "kind", "take_id", "order", "sign"];
const ORDER_KEYS = ["pubkey", "d", "id"];
const SIGN_KEYS = ["order_d", "swap", "maker", "taker", "side", "chain", "network", "asset", "target", "fill_noid_micro", "locked_quote_units"];

const exact = (o, keys) => !!o && typeof o === "object" && !Array.isArray(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));

/** The reason an origin object is not valid, or null. */
function originProblem(o) {
  if (!exact(o, TOP_KEYS)) return "not an origin object";
  if (o.v !== 1 || o.kind !== "taker_v2") return "not a v1 taker origin";
  if (typeof o.take_id !== "string" || !HEX64_RE.test(o.take_id)) return "bad take id";
  const ord = o.order;
  if (!exact(ord, ORDER_KEYS) || !HEX64_RE.test(String(ord.pubkey)) || !HEX32_RE.test(String(ord.d)) || !HEX64_RE.test(String(ord.id))) return "bad order";
  const s = o.sign;
  if (!exact(s, SIGN_KEYS)) return "bad signing context";
  if (s.order_d !== ord.d || s.maker !== ord.pubkey) return "the signing context is not this order's";
  if (!HEX64_RE.test(String(s.swap)) || !HEX64_RE.test(String(s.taker))) return "bad swap id or take key";
  if (s.side !== "sell-noid") return "only sell-noid offers are taken";
  for (const k of ["chain", "network"]) if (typeof s[k] !== "string" || !WORD_RE.test(s[k])) return `bad ${k}`;
  if (typeof s.asset !== "string" || !ASSET_RE.test(s.asset)) return "bad asset";
  if (typeof s.target !== "string" || !TARGET_RE.test(s.target)) return "bad target";
  for (const k of ["fill_noid_micro", "locked_quote_units"]) if (typeof s[k] !== "string" || !DEC_RE.test(s[k]) || s[k] === "0") return `bad ${k}`;
  return null;
}

/** A plain copy with exactly the origin's keys (throws on a bad origin). */
function normalizeOrigin(o) {
  const why = originProblem(o);
  if (why) throw Object.assign(new Error(`taker origin: ${why}`), { code: "BAD_ORIGIN" });
  return {
    v: 1,
    kind: "taker_v2",
    take_id: o.take_id,
    order: { pubkey: o.order.pubkey, d: o.order.d, id: o.order.id },
    sign: Object.fromEntries(SIGN_KEYS.map((k) => [k, o.sign[k]])),
  };
}

/** The folder's origin, or null (absent, a link, too large, not JSON, or any other shape). */
function readOrigin(dir) {
  const f = path.join(dir, FILE);
  let st;
  try {
    st = fs.lstatSync(f);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size > MAX_BYTES) return null;
  let o;
  try {
    o = JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return null;
  }
  return originProblem(o) ? null : normalizeOrigin(o);
}

module.exports = { FILE, originProblem, normalizeOrigin, readOrigin, SIGN_KEYS };
