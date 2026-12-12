"use strict";
/*
 * Multi-Chain Production Handover State Machine (no1d-swap-handover-v2).
 *
 * Pure, deterministic, zero-external-dependency protocol module: no filesystem, process,
 * network, or wall-clock access. Reuses `giftwrap.js` NIP-59 (1059 -> 13 -> 4871) wire framing.
 *
 * Hard Protocol Invariant:
 *   Parano1d claims are witness-hiding ZK proofs (secret `s` never appears on Parano1d).
 *   Therefore Alice is ALWAYS the NOID seller (locks NOID first, prepares bundle) and
 *   Bob is ALWAYS the NOID buyer (locks counter-chain second after `h_f + 18`, signs
 *   `bob_addresses` and `checked`).
 *   - `order.side === "sell-noid"` -> Maker = Alice, Taker = Bob (T13 free-option exposed)
 *   - `order.side === "buy-noid"`  -> Maker = Bob, Taker = Alice (T21 dominant-miner exposed)
 *
 * Security invariants:
 *   - Strict sorted-key outer envelope `{ body, seq, swap, taker, type, v: 2 }` with
 *     duplicate-key and prototype-pollution rejection at every JSON depth.
 *   - Closed allowlists for all 10 message types (`take`, `accept`, `decline`, `bob_addresses`,
 *     `bundle`, `checked`, `refused`, `funded`, `cancel`, `done`) and integer-only BigInt math
 *     (zero floats) for partial fills and T21 caps.
 *   - NIP-13-style SHA-256 `take` PoW (default 18 bits, configurable >= 16); zero-PoW and
 *     foreign `order_d` takes are silently dropped without consuming `MAX_DECLINES`.
 *   - Canonical v2 signing plaintexts bind `order_d`, `swap`, `maker`, `taker`, `side`,
 *     `chain:network:asset:target`, `fill_noid_micro:locked_quote_units`, `bob_counter_addr`,
 *     and `bob_btc_pubkey` (for BTC), preventing cross-maker UKS, cross-side replay, and
 *     BTC 02/03 parity malleability.
 *   - Fail-closed canonical `swap-cli` bundle validation (`SwapPublic` / `SolSwapPublic` /
 *     `BtcSwapPublic`) requiring every critical field for that chain & asset.
 *   - Short commitment window (`valid_until_ts`, per network: 600 s Ethereum mainnet, Base and Arbitrum, 540 s Ethereum Sepolia, else 120 s; max 600 s) enforced on both
 *     `tick(at)` and incoming pre-check messages.
 *   - Fail-closed production gate: mainnet requires `allowProduction: true` AND pinned
 *     contract/program match (`sol/mainnet` is pinned via `SOL_PINNED_PROGRAMS.mainnet` and
 *     `btc/mainnet` is enabled via `BTC_MAINNET_ENABLED` in v0.6.1 at the protocol level,
 *     while `MakerExecutor` real-CLI currently gates execution to `eth` until SOL/BTC CLI
 *     adapters are completed & chaos-tested; `buy-noid` production makers require explicit
 *     T21 single-swap + daily rolling caps).
 *   - Amendment F: stopping the board NEVER ends a swap or disables watching/recovery/sweeps
 *     (`endsSwap: false, keepWatching: true, keepRecovery: true`).
 */

const crypto = require("node:crypto");
const path = require("node:path");

const { KINDS, isHex64 } = require("./note");
const giftwrap = require("./giftwrap");
const { countLeadingZeroBits } = require("./pow");
const {
  CHAIN_SPECS,
  resolveOrderSpec,
  validateNoidAddress,
  validateQuoteAddress,
  validateBtcPubkey,
} = require("../orderbook");
const solInv = require("../sol-invitation");
const btcInv = require("../btc-invitation");
const { keccak256 } = require("../keccak");
const { ethAddressProblem } = require("../walletrun");
const { secp256k1, schnorr } = require("../../vendor");

// ------------------------------------------------------------------ Constants

const VERSION = 2;
const RUMOR_KIND = KINDS.HANDOVER; // 4871
const SIGNING_DOMAIN_PREFIX = "no1d-swap-v2 ";
const TAKE_POW_DOMAIN = "no1d-swap-v2 take-pow";
const BTC_SIGNING_TARGET = "btc-p2wsh";

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_HALF_N = SECP256K1_N >> 1n;

const ETH_CHAIN_IDS = Object.freeze({
  mainnet: 1,
  sepolia: 11155111,
});
/** The chain id an EVM bundle must name, by chain then network (a Base swap is never checked against Ethereum's ids). */
const EVM_CHAIN_IDS = Object.freeze({
  eth: ETH_CHAIN_IDS,
  base: Object.freeze({ mainnet: 8453, sepolia: 84532 }),
  arbitrum: Object.freeze({ mainnet: 42161, sepolia: 421614 }),
});

const MAX_CONTENT_CHARS = 60_000;
const MAX_BUNDLE_CHARS = 40_000;
const MAX_PENDING = 8;
const MAX_HELD_BYTES = 128 * 1024;
const MAX_SEQ = 64;
const MAX_DECLINES = 32;
const MAX_JSON_DEPTH = 12;

const MIN_TAKE_POW_BITS = 18;
const MIN_CONFIGURABLE_POW_BITS = 16;
const MAX_TAKE_POW_BITS = 32;

const DEFAULT_ACCEPT_VALID_S = 120;
const MIN_ACCEPT_VALID_S = 10;
const MAX_ACCEPT_VALID_S = 600;

/**
 * v0.8.0: the maker's commitment window (`valid_until_ts`) per network. Every phase before "checked" ends with it on both sides, so
 * it is the whole time an in-app taker has, after the maker's accept, to join, fund his swap key and approve the lock, and the longest
 * a take can hold a maker's slot. Bounded by the take-check: the window plus the maker's funding latency (60 s) and a margin (120 s)
 * must fit in the room above its full slack at the planning-fast block time (20 s a block): mainnet 48 blocks = 960 s, Sepolia
 * 38 blocks = 760 s (`swap-cli maker take-check`, v0.8.0 taker timing notes). Other networks keep the 120 s default.
 */
const ACCEPT_WINDOWS = Object.freeze({
  eth: Object.freeze({ mainnet: 600, sepolia: 540 }),
  // Base and Arbitrum run on the mainnet NOID gates on both networks (take-check: 48 blocks above the full slack)
  base: Object.freeze({ mainnet: 600, sepolia: 600 }),
  arbitrum: Object.freeze({ mainnet: 600, sepolia: 600 }),
});

/** The commitment window a maker gives on an order's network (seconds). */
function acceptValidSForOrder(order) {
  const byChain = order && Object.prototype.hasOwnProperty.call(ACCEPT_WINDOWS, order.chain) ? ACCEPT_WINDOWS[order.chain] : null;
  return byChain && Object.prototype.hasOwnProperty.call(byChain, order.network) ? byChain[order.network] : DEFAULT_ACCEPT_VALID_S;
}
const ACCEPT_CLOCK_SKEW_S = 60;

const ROLLING_DAY_S = 86_400;
const DEFAULT_MAX_IN_FLIGHT_PER_TAKER = 1;
const DEFAULT_MAX_TAKERS = 4096;
const DEFAULT_MAX_BUY_CAP_ENTRIES = 10_000;
const COOLDOWN_SCHEDULE_S = Object.freeze([15 * 60, 2 * 3600, 24 * 3600]); // 15m -> 2h -> 24h

const MAX_U64 = (1n << 64n) - 1n;
const MAX_U128 = (1n << 128n) - 1n;

// RFC 8410 ASN.1 DER SubjectPublicKeyInfo prefix for Ed25519 (OID 1.3.101.112).
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

const DEFAULT_LIMITS = Object.freeze({
  acceptS: 120,
  addressesS: 300,
  bundleS: 600,
  helperS: 600,
  depositWindowS: 1800,
  checkedSlackS: 300,
});

const CHAINS = Object.freeze(["eth", "base", "arbitrum", "sol", "btc"]);
/** The EVM chains: one address form, one signature form, one pinned-contract rule (each network its own pins). */
const EVM_CHAINS = Object.freeze(["eth", "base", "arbitrum"]);
const isEvm = (chain) => typeof chain === "string" && EVM_CHAINS.includes(chain);
const SIDES = Object.freeze(["buy-noid", "sell-noid"]);
const DECLINE_REASONS = Object.freeze([
  "busy",
  "closed",
  "stale_price",
  "cap_exceeded",
  "bad_amount",
  "pow",
  "rate_limited",
  "version",
]);
const REFUSED_CODES = Object.freeze(["h_create", "bundle", "join", "digest", "terms"]);
const CANCEL_CODES = Object.freeze([
  "user",
  "time",
  "timeout",
  "helper",
  "bad_addresses",
  "digest",
  "bad_message",
  "busy",
  "other",
]);
const DONE_PHASES = Object.freeze(["settled", "refunded", "recovered", "aborted"]);

const ACTIONS = Object.freeze([
  "start_run_folder",
  "republish_offer_taken",
  "wallet_setup",
  "sign_message",
  "prepare_alice",
  "write_bundle_file",
  "join_bob",
  "record_handover_check",
  "read_tip",
  "board_stop",
  "revoke_unstarted_spends",
  "release_board",
]);

const TYPES = Object.freeze({
  take: Object.freeze({
    req: Object.freeze([
      "order_d",
      "chain",
      "network",
      "asset",
      "side",
      "fill_noid_micro",
      "quote_units",
      "pow_nonce",
    ]),
    opt: Object.freeze([]),
  }),
  accept: Object.freeze({
    req: Object.freeze(["locked_quote_units", "valid_until_ts", "maker_noid", "maker_counter_addr"]),
    opt: Object.freeze([]),
  }),
  decline: Object.freeze({ req: Object.freeze(["reason"]), opt: Object.freeze([]) }),
  bob_addresses: Object.freeze({
    req: Object.freeze(["bob_noid", "bob_counter_addr", "sig"]),
    opt: Object.freeze(["bob_btc_pubkey"]),
  }),
  bundle: Object.freeze({ req: Object.freeze(["bundle", "digest"]), opt: Object.freeze([]) }),
  checked: Object.freeze({ req: Object.freeze(["digest", "sig"]), opt: Object.freeze([]) }),
  refused: Object.freeze({ req: Object.freeze(["code", "exit"]), opt: Object.freeze([]) }),
  funded: Object.freeze({ req: Object.freeze(["txid"]), opt: Object.freeze([]) }),
  cancel: Object.freeze({ req: Object.freeze(["code"]), opt: Object.freeze([]) }),
  done: Object.freeze({ req: Object.freeze(["phase"]), opt: Object.freeze([]) }),
});

const HEX32_RE = /^[0-9a-f]{32}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const HASHLOCK_RE = /^(?:0x)?[0-9a-fA-F]{64}$/;
const U64_DEC_RE = /^[1-9][0-9]{0,19}$/;
const U128_DEC_RE = /^[1-9][0-9]{0,38}$/;
const POW_NONCE_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const ETH_SIG_RE = /^0x[0-9a-fA-F]{130}$/;
const SOL_SIG_HEX_RE = /^(?:0x)?[0-9a-fA-F]{128}$/;
const SOL_SIG_B64URL_RE = /^[A-Za-z0-9_-]{86}$/;
const BTC_SIG_HEX_RE = /^[0-9a-f]{128}$/;
const BTC_PUBKEY_LOWER_RE = /^(?:02|03)[0-9a-f]{64}$/;
const DECLINED_KEY_RE = /^[0-9a-f]{64}:[0-9a-f]{64}$/;
const CONTROL_OR_NL_RE = /[\x00-\x1f\x7f]/;
const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_SECRET_KEY_RE =
  /(?:^|[_-])(?:secret|seed|preimage|mnemonic|passphrase|password|keypair|privkey|wif|xprv|nsec)(?:$|[_-])|private[_-]?key|priv[_-]?key|secret[_-]?key|signing[_-]?key|swap[_-]?key|btc[_-]?key|eth[_-]?key|sol[_-]?key|seed[_-]?hex|seedhex|revealed[_-]?secret/i;

const HANDOVER_PHASES = Object.freeze([
  "idle",
  "open",
  "taking",
  "await_addresses",
  "bob_setup",
  "bob_signing_addresses",
  "addresses_sent",
  "alice_setup",
  "preparing",
  "bundle_wait_tip",
  "joining",
  "bundle_sent",
  "await_ready",
  "bob_signing_checked",
  "checked",
  "checked_sent",
  "funded_sent",
  "watching",
  "stopped",
  "finished",
]);
const HANDOVER_PHASE_SET = new Set(HANDOVER_PHASES);

const HANDOVER_STATE_KEYS = Object.freeze([
  "phase",
  "since",
  "orderD",
  "swapId",
  "takeKey",
  "peerKey",
  "offerOpen",
  "fillNoidMicro",
  "lockedQuoteUnits",
  "validUntilTs",
  "checkedReached",
  "seqOut",
  "expected",
  "accepted",
  "pending",
  "declined",
  "sent",
  "maker",
  "bob",
  "aliceWallet",
  "bundle",
  "written",
  "facts",
  "stopped",
  "finished",
  "peerDone",
]);
const HANDOVER_STATE_KEY_SET = new Set(HANDOVER_STATE_KEYS);

// Pre-checked phases where `valid_until_ts` commitment window is active.
const PRE_CHECKED_PHASES = new Set([
  "await_addresses",
  "bob_setup",
  "bob_signing_addresses",
  "addresses_sent",
  "alice_setup",
  "preparing",
  "bundle_wait_tip",
  "joining",
  "bundle_sent",
  "await_ready",
  "bob_signing_checked",
]);

// Post-checked phases where incoming `done` is permitted (HIGH-3).
const DONE_ALLOWED_PHASES = new Set(["checked", "checked_sent", "funded_sent", "watching"]);

// ------------------------------------------------------------------ Helpers & Strict JSON

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
}

function isAllZero32(buf) {
  let acc = 0;
  for (let i = 0; i < 32; i++) acc |= buf[i];
  return acc === 0;
}

function isValidNonZeroHashlock(val) {
  if (typeof val !== "string" || !HASHLOCK_RE.test(val)) return false;
  const raw = val.startsWith("0x") || val.startsWith("0X") ? val.slice(2) : val;
  return !/^0{64}$/.test(raw);
}

function findForbiddenSecretKey(value, depth = 0) {
  if (depth > MAX_JSON_DEPTH || value === null || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findForbiddenSecretKey(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  for (const k of Object.keys(value)) {
    if (FORBIDDEN_SECRET_KEY_RE.test(k)) return k;
    const found = findForbiddenSecretKey(value[k], depth + 1);
    if (found) return found;
  }
  return null;
}

function parseU64Str(s) {
  if (typeof s !== "string" || !U64_DEC_RE.test(s)) return null;
  const n = BigInt(s);
  return n >= 1n && n <= MAX_U64 ? n : null;
}

function parseU128Str(s) {
  if (typeof s !== "string" || !U128_DEC_RE.test(s)) return null;
  const n = BigInt(s);
  return n >= 1n && n <= MAX_U128 ? n : null;
}

/**
 * Strictly parse a positive integer JSON field from a swap-cli bundle (u64 JSON number or
 * canonical base-10 decimal string up to `maxBig`). Rejects floats, negatives, leading zeros,
 * booleans, null, undefined, and non-strings/non-integers.
 */
function parseBundlePositiveUint(val, maxBig = MAX_U64) {
  if (typeof val === "number") {
    if (!Number.isSafeInteger(val) || val <= 0) return null;
    const n = BigInt(val);
    return n <= maxBig ? n : null;
  }
  if (typeof val === "string" && U128_DEC_RE.test(val)) {
    const n = BigInt(val);
    return n >= 1n && n <= maxBig ? n : null;
  }
  return null;
}

function parsePositiveBigIntInput(val, name) {
  if (typeof val === "bigint") {
    if (val <= 0n || val > MAX_U128) throw new Error(`${name} out of range`);
    return val;
  }
  if (typeof val === "string" && U128_DEC_RE.test(val)) {
    const n = BigInt(val);
    if (n <= 0n || n > MAX_U128) throw new Error(`${name} out of range`);
    return n;
  }
  throw new Error(`${name} must be a positive base-10 integer string or BigInt`);
}

function eqCounterAddr(chain, a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  return isEvm(chain) ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function newSwapId() {
  return crypto.randomBytes(32).toString("hex");
}

function signingTargetOf(order, spec) {
  if (isEvm(order.chain)) return spec.pinnedContract;
  if (order.chain === "sol") return spec.pinnedProgram;
  if (order.chain === "btc") return BTC_SIGNING_TARGET;
  throw new Error(`unsupported chain "${String(order.chain)}"`);
}

/**
 * Strict JSON parser rejecting BOM, duplicate object keys, prototype-pollution keys
 * (`__proto__`, `constructor`, `prototype`), and excessive nesting depth at any level.
 */
function strictParseJson(text, maxBytes = MAX_CONTENT_CHARS) {
  if (typeof text !== "string") return { ok: false, reason: "not a string" };
  if (text.length === 0 || text.length > maxBytes || Buffer.byteLength(text, "utf8") > maxBytes) {
    return { ok: false, reason: "size" };
  }
  if (text.charCodeAt(0) === 0xfeff) return { ok: false, reason: "bom" };

  let i = 0;
  const len = text.length;
  const skipWs = () => {
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i++;
      else break;
    }
  };
  const scanString = () => {
    if (text.charCodeAt(i) !== 0x22) return null;
    const start = i++;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c === 0x5c) {
        i += 2;
        if (i > len) return null;
      } else if (c === 0x22) {
        i++;
        try {
          return JSON.parse(text.slice(start, i));
        } catch {
          return null;
        }
      } else if (c < 0x20) {
        return null;
      } else {
        i++;
      }
    }
    return null;
  };
  const scanValue = (depth) => {
    if (depth > MAX_JSON_DEPTH) return "depth";
    skipWs();
    if (i >= len) return "not JSON";
    const ch = text.charCodeAt(i);
    if (ch === 0x7b) {
      i++;
      skipWs();
      if (i < len && text.charCodeAt(i) === 0x7d) {
        i++;
        return null;
      }
      const seen = Object.create(null);
      for (;;) {
        skipWs();
        const k = scanString();
        if (typeof k !== "string") return "not JSON";
        if (FORBIDDEN_PROTO_KEYS.has(k)) return "forbidden key";
        if (seen[k]) return "duplicate key";
        seen[k] = true;
        skipWs();
        if (i >= len || text.charCodeAt(i) !== 0x3a) return "not JSON";
        i++;
        const err = scanValue(depth + 1);
        if (err) return err;
        skipWs();
        if (i >= len) return "not JSON";
        const sep = text.charCodeAt(i);
        if (sep === 0x7d) {
          i++;
          return null;
        }
        if (sep !== 0x2c) return "not JSON";
        i++;
      }
    }
    if (ch === 0x5b) {
      i++;
      skipWs();
      if (i < len && text.charCodeAt(i) === 0x5d) {
        i++;
        return null;
      }
      for (;;) {
        const err = scanValue(depth + 1);
        if (err) return err;
        skipWs();
        if (i >= len) return "not JSON";
        const sep = text.charCodeAt(i);
        if (sep === 0x5d) {
          i++;
          return null;
        }
        if (sep !== 0x2c) return "not JSON";
        i++;
      }
    }
    if (ch === 0x22) {
      return scanString() === null ? "not JSON" : null;
    }
    const start = i;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (
        c === 0x20 ||
        c === 0x09 ||
        c === 0x0a ||
        c === 0x0d ||
        c === 0x2c ||
        c === 0x7d ||
        c === 0x5d
      ) {
        break;
      }
      i++;
    }
    if (i === start) return "not JSON";
    try {
      JSON.parse(text.slice(start, i));
      return null;
    } catch {
      return "not JSON";
    }
  };

  const scanErr = scanValue(0);
  if (scanErr) return { ok: false, reason: scanErr };
  skipWs();
  if (i !== len) return { ok: false, reason: "not JSON" };

  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: "not JSON" };
  }
  return { ok: true, value };
}

function canon(v) {
  if (Array.isArray(v)) return "[" + v.map(canon).join(",") + "]";
  if (v && typeof v === "object") {
    return (
      "{" +
      Object.keys(v)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + canon(v[k]))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(v);
}

// ------------------------------------------------------------------ Safe Session Directory

function safeSessionDir(baseDir, swapId) {
  if (typeof baseDir !== "string" || baseDir.length === 0 || baseDir.includes("\0")) {
    throw new Error("baseDir must be a non-empty path without NUL bytes");
  }
  if (!isHex64(swapId)) {
    throw new Error("swapId must be 64 lower-case hex characters");
  }
  const root = path.resolve(baseDir);
  const dir = path.resolve(root, swapId);
  const rel = path.relative(root, dir);
  if (rel !== swapId || rel.startsWith("..") || path.isAbsolute(rel) || path.dirname(dir) !== root) {
    throw new Error("session directory escapes baseDir");
  }
  return dir;
}

// ------------------------------------------------------------------ Production & Pin Safety Gate

function isProductionNetwork(chain, network) {
  return Boolean(
    CHAIN_SPECS &&
    typeof chain === "string" &&
    typeof network === "string" &&
    Object.prototype.hasOwnProperty.call(CHAIN_SPECS, chain) &&
    CHAIN_SPECS[chain] &&
    CHAIN_SPECS[chain].networks &&
    Object.prototype.hasOwnProperty.call(CHAIN_SPECS[chain].networks, network) &&
    CHAIN_SPECS[chain].networks[network] &&
    CHAIN_SPECS[chain].networks[network].isMainnet === true,
  );
}

function validateProductionGate(order, cfg = {}) {
  const bad = (code, why) => ({ ok: false, code, why });
  if (!order || typeof order !== "object" || Array.isArray(order)) {
    return bad("INVALID_ORDER", "order is required");
  }
  if (cfg === null || typeof cfg !== "object" || Array.isArray(cfg)) {
    return bad("INVALID_CONFIG", "cfg must be an object");
  }
  const { chain, network, asset } = order;
  if (!CHAINS.includes(chain)) return bad("UNSUPPORTED_CHAIN", `Unsupported chain "${String(chain)}".`);

  const specRes = resolveOrderSpec(chain, network, asset, {
    pinnedPrograms: cfg.pinnedPrograms,
  });
  if (!specRes.ok) return bad(specRes.code, specRes.why);
  const { netSpec, assetSpec, pinnedProgram } = specRes;

  if (isProductionNetwork(chain, network) && cfg.allowProduction !== true) {
    return bad(
      "PRODUCTION_OPT_IN_REQUIRED",
      `Production network ${chain}/${network} requires explicit allowProduction: true.`,
    );
  }

  let pinnedContract = null;
  if (isEvm(chain)) {
    if (asset === "USDT" || asset === "USDC") {
      pinnedContract = netSpec.pinnedErc20Contract;
      if (typeof pinnedContract !== "string" || !pinnedContract) {
        return bad("UNPINNED_CONTRACT", `No pinned ERC-20 HTLC contract for ${chain}/${network}.`);
      }
      if (typeof assetSpec.tokenAddress !== "string" || !assetSpec.tokenAddress) {
        return bad("UNPINNED_TOKEN", `No pinned token address for ${chain}/${network}/${asset}.`);
      }
      const orderTok = order.token;
      const cfgTok = cfg.token;
      if (orderTok !== undefined && orderTok !== null && cfgTok !== undefined && cfgTok !== null) {
        if (!eqCounterAddr("eth", orderTok, cfgTok)) {
          return bad("TOKEN_MISMATCH", "order.token conflicts with cfg.token.");
        }
      }
      for (const suppliedToken of [orderTok, cfgTok]) {
        if (suppliedToken !== undefined && suppliedToken !== null) {
          if (!eqCounterAddr("eth", suppliedToken, assetSpec.tokenAddress)) {
            return bad("TOKEN_MISMATCH", `Token ${suppliedToken} does not match pinned ${asset} on ${chain}/${network}.`);
          }
        }
      }
    } else {
      pinnedContract = netSpec.pinnedContract;
      if (typeof pinnedContract !== "string" || !pinnedContract) {
        return bad("UNPINNED_CONTRACT", `No pinned native ETH HTLC contract for ${chain}/${network}.`);
      }
      if (
        (order.token !== undefined && order.token !== null) ||
        (cfg.token !== undefined && cfg.token !== null)
      ) {
        return bad("TOKEN_NOT_ALLOWED", "Native ETH orders must not specify a token address.");
      }
    }
    const orderContract = order.contract;
    const cfgContract = cfg.contract;
    if (orderContract !== undefined && orderContract !== null && cfgContract !== undefined && cfgContract !== null) {
      if (!eqCounterAddr("eth", orderContract, cfgContract)) {
        return bad("CONTRACT_MISMATCH", "order.contract conflicts with cfg.contract.");
      }
    }
    for (const suppliedContract of [orderContract, cfgContract]) {
      if (suppliedContract !== undefined && suppliedContract !== null) {
        if (!eqCounterAddr("eth", suppliedContract, pinnedContract)) {
          return bad(
            "CONTRACT_MISMATCH",
            `Contract ${suppliedContract} does not match pinned contract for ${chain}/${network}/${asset}.`,
          );
        }
      }
    }
  } else if (chain === "sol") {
    if (network === "mainnet" && solInv.SOL_PINNED_PROGRAMS.mainnet === null) {
      return bad("MAINNET_NOT_DEPLOYED", "Solana mainnet HTLC program is not deployed (fail-closed).");
    }
    if (typeof pinnedProgram !== "string" || !pinnedProgram) {
      return bad("UNPINNED_PROGRAM", `Solana ${network} requires a valid pinned HTLC program.`);
    }
    const orderProg = order.program;
    const cfgProg = cfg.program;
    if (orderProg !== undefined && orderProg !== null && cfgProg !== undefined && cfgProg !== null) {
      if (orderProg !== cfgProg) {
        return bad("PROGRAM_MISMATCH", "order.program conflicts with cfg.program.");
      }
    }
    for (const suppliedProgram of [orderProg, cfgProg]) {
      if (suppliedProgram !== undefined && suppliedProgram !== null && suppliedProgram !== pinnedProgram) {
        return bad("PROGRAM_MISMATCH", `Program ${suppliedProgram} does not match pinned Solana program.`);
      }
    }
  } else if (chain === "btc") {
    if (network === "mainnet" && !btcInv.BTC_MAINNET_ENABLED) {
      return bad("MAINNET_DISABLED", "Bitcoin mainnet is switched off in this build (BTC_MAINNET_ENABLED).");
    }
  }

  return { ok: true, netSpec, assetSpec, pinnedContract, pinnedProgram };
}

// ------------------------------------------------------------------ Exact Integer Partial-Fill Math

function computeProRataQuote(order, fillNoidMicro) {
  if (!order || typeof order !== "object" || !SIDES.includes(order.side)) {
    throw new Error("order.side must be buy-noid or sell-noid");
  }
  const N = parsePositiveBigIntInput(order.noid_micro, "order.noid_micro");
  const Q = parsePositiveBigIntInput(order.quote_units, "order.quote_units");
  const f = parsePositiveBigIntInput(fillNoidMicro, "fill_noid_micro");
  if (order.side === "sell-noid") {
    return (f * Q + N - 1n) / N;
  }
  return (f * Q) / N;
}

function checkPartialFill(order, fillNoidMicro, quoteUnits, spec) {
  const bad = (code, why) => ({ ok: false, code, why });
  if (!order || typeof order !== "object" || !SIDES.includes(order.side)) {
    return bad("INVALID_ORDER", "order.side must be buy-noid or sell-noid");
  }
  let f;
  let q;
  let N;
  let Q;
  try {
    N = parsePositiveBigIntInput(order.noid_micro, "order.noid_micro");
    Q = parsePositiveBigIntInput(order.quote_units, "order.quote_units");
    f = parsePositiveBigIntInput(fillNoidMicro, "fill_noid_micro");
    q = parsePositiveBigIntInput(quoteUnits, "quote_units");
  } catch (e) {
    return bad("INVALID_AMOUNT", e.message);
  }
  if (f > MAX_U64) return bad("OVER_CAP", "fill_noid_micro exceeds u64 range");

  const hasMin = order.min_noid_micro !== undefined && order.min_noid_micro !== null && order.min_noid_micro !== "";
  let minFill;
  if (hasMin) {
    try {
      minFill = parsePositiveBigIntInput(order.min_noid_micro, "order.min_noid_micro");
    } catch (e) {
      return bad("INVALID_MIN_FILL", e.message);
    }
    if (minFill > N) return bad("INVALID_MIN_FILL", "order.min_noid_micro exceeds order.noid_micro");
  } else {
    minFill = N;
  }

  if (f < minFill) {
    return bad("BELOW_MIN_FILL", `fill_noid_micro (${f}) is below minimum (${minFill})`);
  }
  if (f > N) {
    return bad("EXCEEDS_ORDER_SIZE", `fill_noid_micro (${f}) exceeds order noid_micro (${N})`);
  }

  if (spec && spec.netSpec) {
    if (f < spec.netSpec.minNoidMicro) {
      return bad("BELOW_DUST_FLOOR", `fill_noid_micro (${f}) is below network dust floor`);
    }
    if (f > spec.netSpec.maxNoidMicro) {
      return bad("OVER_CAP", `fill_noid_micro (${f}) exceeds network maxNoidMicro`);
    }
  }

  const expectedQuote = order.side === "sell-noid" ? (f * Q + N - 1n) / N : (f * Q) / N;
  if (expectedQuote <= 0n || expectedQuote > MAX_U128) {
    return bad("BAD_QUOTE", "computed pro-rata quote is out of range");
  }
  if (spec && spec.assetSpec) {
    if (expectedQuote < spec.assetSpec.minQuoteUnits) {
      return bad(
        "BELOW_MIN_QUOTE",
        `pro-rata quote (${expectedQuote}) is below asset minimum (${spec.assetSpec.minQuoteUnits})`,
      );
    }
    if (expectedQuote > spec.assetSpec.maxQuoteUnits) {
      return bad("OVER_CAP", `pro-rata quote (${expectedQuote}) exceeds asset cap (${spec.assetSpec.maxQuoteUnits})`);
    }
    if ((order.chain === "sol" || order.chain === "btc") && expectedQuote > MAX_U64) {
      return bad("OVER_CAP", "pro-rata quote exceeds u64 range");
    }
  }
  if (q !== expectedQuote) {
    return bad("QUOTE_MISMATCH", `quote_units (${q}) does not equal exact pro-rata quote (${expectedQuote})`);
  }
  return { ok: true, fillNoidMicro: f, quoteUnits: q, expectedQuote };
}

// ------------------------------------------------------------------ Take Anti-Spam PoW

function assertPowBits(minBits) {
  if (!Number.isInteger(minBits) || minBits < MIN_CONFIGURABLE_POW_BITS || minBits > MAX_TAKE_POW_BITS) {
    throw new Error(`take PoW difficulty must be an integer between ${MIN_CONFIGURABLE_POW_BITS} and ${MAX_TAKE_POW_BITS}`);
  }
}

function takePowPreimage({
  order_d,
  swap,
  taker,
  chain,
  network,
  asset,
  side,
  fill_noid_micro,
  quote_units,
  pow_nonce,
}) {
  if (typeof order_d !== "string" || !HEX32_RE.test(order_d)) throw new Error("invalid order_d for take PoW");
  if (!isHex64(swap)) throw new Error("invalid swap for take PoW");
  if (!isHex64(taker)) throw new Error("invalid taker for take PoW");
  if (typeof chain !== "string" || !CHAINS.includes(chain)) throw new Error("invalid chain for take PoW");
  const chainSpec = CHAIN_SPECS[chain];
  if (typeof network !== "string" || !(network in chainSpec.networks)) throw new Error("invalid network for take PoW");
  const netSpec = chainSpec.networks[network];
  if (typeof asset !== "string" || !(asset in netSpec.assets)) throw new Error("invalid asset for take PoW");
  if (typeof side !== "string" || !SIDES.includes(side)) throw new Error("invalid side for take PoW");
  const fillStr = typeof fill_noid_micro === "bigint" ? fill_noid_micro.toString() : fill_noid_micro;
  if (parseU64Str(fillStr) === null) throw new Error("invalid fill_noid_micro for take PoW");
  const quoteStr = typeof quote_units === "bigint" ? quote_units.toString() : quote_units;
  if (parseU128Str(quoteStr) === null) throw new Error("invalid quote_units for take PoW");
  if (typeof pow_nonce !== "string" || !POW_NONCE_RE.test(pow_nonce)) throw new Error("invalid pow_nonce for take PoW");
  return [
    TAKE_POW_DOMAIN,
    order_d,
    swap,
    taker,
    chain,
    network,
    asset,
    side,
    fillStr,
    quoteStr,
    pow_nonce,
  ].join("\n");
}

function takePowHash(params) {
  return crypto.createHash("sha256").update(takePowPreimage(params), "utf8").digest("hex");
}

function verifyTakePow(params, minBits = MIN_TAKE_POW_BITS) {
  assertPowBits(minBits);
  let hash;
  try {
    hash = takePowHash(params);
  } catch (e) {
    return { ok: false, bits: 0, required: minBits, hash: null, reason: e.message };
  }
  const bits = countLeadingZeroBits(hash);
  return {
    ok: bits >= minBits,
    bits,
    required: minBits,
    hash,
    ...(bits >= minBits ? {} : { reason: `PoW bits ${bits} < required ${minBits}` }),
  };
}

function computeTakePow(params, minBits = MIN_TAKE_POW_BITS, { maxIterations = 2 ** 28, startNonce = 0 } = {}) {
  assertPowBits(minBits);
  if (!Number.isSafeInteger(startNonce) || startNonce < 0) throw new Error("startNonce must be a non-negative safe integer");
  if (!Number.isSafeInteger(maxIterations) || maxIterations < 1) throw new Error("maxIterations must be >= 1");
  const base = {
    order_d: params.order_d,
    swap: params.swap,
    taker: params.taker,
    chain: params.chain,
    network: params.network,
    asset: params.asset,
    side: params.side,
    fill_noid_micro: typeof params.fill_noid_micro === "bigint" ? params.fill_noid_micro.toString() : params.fill_noid_micro,
    quote_units: typeof params.quote_units === "bigint" ? params.quote_units.toString() : params.quote_units,
  };
  const prefix = takePowPreimage({ ...base, pow_nonce: "0" }).slice(0, -1);
  for (let n = startNonce; n < startNonce + maxIterations; n++) {
    const nonce = String(n);
    const hash = crypto.createHash("sha256").update(prefix + nonce, "utf8").digest("hex");
    const bits = countLeadingZeroBits(hash);
    if (bits >= minBits) {
      return { pow_nonce: nonce, bits, hash };
    }
  }
  throw new Error(`failed to mine ${minBits}-bit take PoW within ${maxIterations} iterations`);
}

// ------------------------------------------------------------------ Canonical Signing Texts (v2) [HIGH-1]

function requireSafeField(val, name) {
  if (typeof val !== "string" || val.length === 0 || CONTROL_OR_NL_RE.test(val)) {
    throw new Error(`invalid signingTextV2 field: ${name}`);
  }
  return val;
}

/**
 * Canonical v2 signing plaintexts binding:
 * - `order_d`, `swap`
 * - `maker:taker` (prevents cross-maker UKS / MITM)
 * - `side:chain:network:asset:target` (prevents cross-side, cross-chain, and cross-contract/program replay)
 * - `fill_noid_micro:locked_quote_units` (bound in BOTH `addresses` and `checked`)
 * - `bob_noid` (in `addresses`), `bob_counter_addr` (in BOTH `addresses` and `checked`)
 * - `bob_btc_pubkey` (when `chain === "btc"`, prevents 02/03 parity malleability under BIP-340 x-only verify)
 *
 * Both plaintexts begin with `"no1d-swap-v2 "` (matching `eth/scripts/live.js` domain prefix).
 */
function signingTextV2(purpose, params) {
  if (!params || typeof params !== "object") throw new Error("signingTextV2 params required");
  const orderD = requireSafeField(params.order_d, "order_d");
  if (!HEX32_RE.test(orderD)) throw new Error("signingTextV2 order_d must be 32 lower-case hex");
  const swap = requireSafeField(params.swap, "swap");
  if (!isHex64(swap)) throw new Error("signingTextV2 swap must be 64 lower-case hex");
  const maker = requireSafeField(params.maker, "maker");
  if (!isHex64(maker)) throw new Error("signingTextV2 maker must be 64 lower-case hex");
  const taker = requireSafeField(params.taker, "taker");
  if (!isHex64(taker)) throw new Error("signingTextV2 taker must be 64 lower-case hex");
  const side = requireSafeField(params.side, "side");
  if (!SIDES.includes(side)) throw new Error("signingTextV2 side must be buy-noid or sell-noid");
  const chain = requireSafeField(params.chain, "chain");
  const network = requireSafeField(params.network, "network");
  const asset = requireSafeField(params.asset, "asset");
  if (!CHAINS.includes(chain)) throw new Error("signingTextV2 invalid chain");
  const chainSpec = CHAIN_SPECS[chain];
  if (!(network in chainSpec.networks) || !(asset in chainSpec.networks[network].assets)) {
    throw new Error("signingTextV2 invalid chain/network/asset");
  }
  const target = requireSafeField(params.target, "target");
  if (target.includes(":")) throw new Error("signingTextV2 target must not contain ':'");

  const fillStr = typeof params.fill_noid_micro === "bigint" ? params.fill_noid_micro.toString() : params.fill_noid_micro;
  const quoteStr = typeof params.locked_quote_units === "bigint" ? params.locked_quote_units.toString() : params.locked_quote_units;
  if (parseU64Str(fillStr) === null) throw new Error("signingTextV2 invalid fill_noid_micro");
  if (parseU128Str(quoteStr) === null) throw new Error("signingTextV2 invalid locked_quote_units");
  const bobCounter = requireSafeField(params.bob_counter_addr, "bob_counter_addr");

  let btcPk = null;
  if (chain === "btc") {
    const pkChk = validateBtcPubkey(params.bob_btc_pubkey);
    if (!pkChk.ok) throw new Error("signingTextV2 requires valid bob_btc_pubkey for chain btc");
    btcPk = pkChk.hex;
  } else if (params.bob_btc_pubkey !== undefined && params.bob_btc_pubkey !== null) {
    throw new Error("signingTextV2 bob_btc_pubkey is only allowed on chain btc");
  }

  const parties = `${maker}:${taker}`;
  const context = `${side}:${chain}:${network}:${asset}:${target}`;
  const amounts = `${fillStr}:${quoteStr}`;

  if (purpose === "addresses") {
    const bobNoid = requireSafeField(params.bob_noid, "bob_noid");
    if (!validateNoidAddress(bobNoid).ok) throw new Error("signingTextV2 invalid bob_noid");
    const lines = [
      "no1d-swap-v2 addresses",
      orderD,
      swap,
      parties,
      context,
      amounts,
      bobNoid,
      bobCounter,
    ];
    if (btcPk !== null) lines.push(btcPk);
    return lines.join("\n");
  }

  if (purpose === "checked") {
    const digest = requireSafeField(params.digest, "digest");
    if (!isHex64(digest)) throw new Error("signingTextV2 digest must be 64 lower-case hex");
    const lines = [
      "no1d-swap-v2 checked",
      orderD,
      swap,
      parties,
      context,
      amounts,
      bobCounter,
      digest,
    ];
    if (btcPk !== null) lines.push(btcPk);
    return lines.join("\n");
  }

  throw new Error(`unknown signingTextV2 purpose: ${String(purpose)}`);
}

// ------------------------------------------------------------------ Multi-Chain Signature Verification

function decodeSolSignature64(sig) {
  if (typeof sig !== "string") return null;
  if (SOL_SIG_HEX_RE.test(sig)) {
    const hex = sig.startsWith("0x") ? sig.slice(2) : sig;
    const buf = Buffer.from(hex, "hex");
    return buf.length === 64 ? buf : null;
  }
  if (SOL_SIG_B64URL_RE.test(sig)) {
    const buf = Buffer.from(sig, "base64url");
    if (buf.length !== 64 || buf.toString("base64url") !== sig) return null;
    return buf;
  }
  return null;
}

function sigSyntaxOk(chain, sig) {
  if (typeof sig !== "string") return false;
  if (isEvm(chain)) {
    if (!ETH_SIG_RE.test(sig)) return false;
    const v = parseInt(sig.slice(130), 16);
    return v === 27 || v === 28;
  }
  if (chain === "sol") return decodeSolSignature64(sig) !== null;
  if (chain === "btc") return BTC_SIG_HEX_RE.test(sig);
  return false;
}

function anyChainSigSyntaxOk(sig) {
  return sigSyntaxOk("eth", sig) || sigSyntaxOk("sol", sig) || sigSyntaxOk("btc", sig);
}

/**
 * Built-in canonical EIP-191 personal_sign verifier (pure JS via vendored secp256k1 + keccak256).
 *
 * Accepts either:
 *   - `defaultEthVerify({ message, signature, address })`
 *   - `defaultEthVerify(message, signature, address)` (compatible with `cfg.ethVerify(text, sig, address)`)
 *
 * Enforces:
 *   - 65-byte `0x` + 130-hex signature
 *   - Strict canonical `v in {27, 28}` (matching `eth/scripts/live.js sign-message`)
 *   - `0 < r < n` and EIP-2 low-S `0 < s <= n/2`
 *   - Valid non-zero Ethereum address (EIP-55 checked when mixed case)
 *   - EIP-191 digest `keccak256("\x19Ethereum Signed Message:\n" + utf8ByteLength + message)`
 *   - Uncompressed public key recovery -> `keccak256(pubkey[1..65]).slice(-20)` case-insensitive match
 */
function defaultEthVerify(messageOrOpts, signatureArg, addressArg) {
  try {
    let message;
    let signature;
    let address;
    if (arguments.length === 1 && isPlainObject(messageOrOpts)) {
      message = messageOrOpts.message;
      signature = messageOrOpts.signature;
      address = messageOrOpts.address;
    } else {
      message = messageOrOpts;
      signature = signatureArg;
      address = addressArg;
    }
    if (typeof message !== "string") return false;
    if (typeof signature !== "string" || !ETH_SIG_RE.test(signature)) return false;
    if (typeof address !== "string" || ethAddressProblem(address) || /^0x0{40}$/i.test(address)) return false;

    const v = parseInt(signature.slice(130, 132), 16);
    if (v !== 27 && v !== 28) return false;
    const r = BigInt("0x" + signature.slice(2, 66));
    const s = BigInt("0x" + signature.slice(66, 130));
    if (r <= 0n || r >= SECP256K1_N || s <= 0n || s > SECP256K1_HALF_N) return false;

    const msgBuf = Buffer.from(message, "utf8");
    const prefix = Buffer.from(`\x19Ethereum Signed Message:\n${msgBuf.length}`, "ascii");
    const digest = keccak256(Buffer.concat([prefix, msgBuf]));

    const sigObj = new secp256k1.Signature(r, s).addRecoveryBit(v - 27);
    const pubUncompressed = sigObj.recoverPublicKey(digest).toRawBytes(false);
    if (pubUncompressed.length !== 65 || pubUncompressed[0] !== 0x04) return false;
    const recoveredHex = "0x" + keccak256(pubUncompressed.subarray(1, 65)).subarray(12, 32).toString("hex");
    return recoveredHex.toLowerCase() === address.toLowerCase();
  } catch {
    return false;
  }
}

function verifyCounterpartySig({ chain, text, sig, address, btcPubkey = null, ethVerify = undefined }) {
  try {
    if (typeof text !== "string" || !text.startsWith(SIGNING_DOMAIN_PREFIX)) return false;
    if (typeof sig !== "string") return false;

    if (isEvm(chain)) {
      const verifier = ethVerify === undefined || ethVerify === null ? defaultEthVerify : ethVerify;
      if (typeof verifier !== "function") return false;
      if (!sigSyntaxOk("eth", sig)) return false;
      if (ethAddressProblem(address) || /^0x0{40}$/i.test(address)) return false;
      return verifier(text, sig, address) === true;
    }

    if (chain === "sol") {
      if (typeof address !== "string") return false;
      const sigBuf = decodeSolSignature64(sig);
      if (!sigBuf) return false;
      const pubBytes = solInv.decodePubkey(address);
      if (pubBytes.length !== 32 || isAllZero32(pubBytes)) return false;
      if (solInv.isReservedSolanaPubkey(address)) return false;
      if (!solInv.isOnEd25519Curve(pubBytes)) return false;
      const spki = Buffer.concat([ED25519_SPKI_PREFIX, pubBytes]);
      const pubKey = crypto.createPublicKey({ key: spki, format: "der", type: "spki" });
      return crypto.verify(null, Buffer.from(text, "utf8"), pubKey, sigBuf) === true;
    }

    if (chain === "btc") {
      if (!BTC_SIG_HEX_RE.test(sig)) return false;
      const candidate =
        typeof btcPubkey === "string" && btcPubkey.length > 0
          ? btcPubkey
          : typeof address === "string" && BTC_PUBKEY_LOWER_RE.test(address)
            ? address
            : null;
      if (!candidate) return false;
      if (
        typeof btcPubkey === "string" &&
        typeof address === "string" &&
        BTC_PUBKEY_LOWER_RE.test(address) &&
        address !== btcPubkey
      ) {
        return false;
      }
      const pkRes = btcInv.validateCompressedPubkey(candidate, { requireCanonicalLowerHex: true });
      if (!pkRes.ok || !pkRes.bytes || pkRes.bytes.length !== 33) return false;
      const xOnly32 = pkRes.bytes.subarray(1, 33);
      const msgHash = crypto.createHash("sha256").update(text, "utf8").digest();
      const sigBuf = Buffer.from(sig, "hex");
      return schnorr.verify(sigBuf, msgHash, xOnly32) === true;
    }

    return false;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ Envelope Parsing & Serialization

function validateBody(type, b) {
  switch (type) {
    case "take": {
      if (typeof b.order_d !== "string" || !HEX32_RE.test(b.order_d)) return "order_d";
      if (typeof b.chain !== "string" || !CHAINS.includes(b.chain)) return "chain";
      const chainSpec = CHAIN_SPECS[b.chain];
      if (typeof b.network !== "string" || !(b.network in chainSpec.networks)) return "network";
      const netSpec = chainSpec.networks[b.network];
      if (typeof b.asset !== "string" || !(b.asset in netSpec.assets)) return "asset";
      if (typeof b.side !== "string" || !SIDES.includes(b.side)) return "side";
      if (parseU64Str(b.fill_noid_micro) === null) return "fill_noid_micro";
      if (parseU128Str(b.quote_units) === null) return "quote_units";
      if (typeof b.pow_nonce !== "string" || !POW_NONCE_RE.test(b.pow_nonce)) return "pow_nonce";
      return null;
    }
    case "accept": {
      if (parseU128Str(b.locked_quote_units) === null) return "locked_quote_units";
      if (!Number.isSafeInteger(b.valid_until_ts) || b.valid_until_ts < 1 || b.valid_until_ts > 2 ** 40) {
        return "valid_until_ts";
      }
      if (!validateNoidAddress(b.maker_noid).ok) return "maker_noid";
      if (
        typeof b.maker_counter_addr !== "string" ||
        b.maker_counter_addr.length === 0 ||
        b.maker_counter_addr.length > 128 ||
        CONTROL_OR_NL_RE.test(b.maker_counter_addr)
      ) {
        return "maker_counter_addr";
      }
      return null;
    }
    case "decline":
      return DECLINE_REASONS.includes(b.reason) ? null : "reason";
    case "bob_addresses": {
      if (!validateNoidAddress(b.bob_noid).ok) return "bob_noid";
      if (
        typeof b.bob_counter_addr !== "string" ||
        b.bob_counter_addr.length === 0 ||
        b.bob_counter_addr.length > 128 ||
        CONTROL_OR_NL_RE.test(b.bob_counter_addr)
      ) {
        return "bob_counter_addr";
      }
      if (!anyChainSigSyntaxOk(b.sig)) return "sig";
      if (b.bob_btc_pubkey !== undefined && !validateBtcPubkey(b.bob_btc_pubkey).ok) return "bob_btc_pubkey";
      return null;
    }
    case "bundle":
      if (typeof b.bundle !== "string" || b.bundle.length < 2 || b.bundle.length > MAX_BUNDLE_CHARS) return "bundle size";
      if (!HEX64_RE.test(b.digest)) return "digest";
      return null;
    case "checked":
      if (!HEX64_RE.test(b.digest)) return "digest";
      if (!anyChainSigSyntaxOk(b.sig)) return "sig";
      return null;
    case "refused":
      if (!REFUSED_CODES.includes(b.code)) return "code";
      if (b.exit !== null && !(Number.isInteger(b.exit) && b.exit >= 0 && b.exit <= 255)) return "exit";
      return null;
    case "funded":
      return typeof b.txid === "string" && HEX64_RE.test(b.txid) ? null : "txid";
    case "cancel":
      return CANCEL_CODES.includes(b.code) ? null : "code";
    case "done":
      return DONE_PHASES.includes(b.phase) ? null : "phase";
    default:
      return "type";
  }
}

function parseMessageV2(content) {
  const bad = (reason) => ({ ok: false, reason });
  const parsed = strictParseJson(content, MAX_CONTENT_CHARS);
  if (!parsed.ok) return bad(parsed.reason);
  const m = parsed.value;
  if (!isPlainObject(m)) return bad("not an object");
  const keys = Object.keys(m).sort().join(",");
  if (keys !== "body,seq,swap,taker,type,v") return bad("keys");
  if (m.v !== VERSION) return bad("version");
  if (!isHex64(m.swap) || !isHex64(m.taker)) return bad("ids");
  if (!Number.isSafeInteger(m.seq) || m.seq < 1 || m.seq > MAX_SEQ) return bad("seq");
  const spec = TYPES[m.type];
  if (!spec) return bad("type");
  if (!isPlainObject(m.body)) return bad("body");
  const bk = Object.keys(m.body);
  if (
    !spec.req.every((k) => bk.includes(k)) ||
    !bk.every((k) => spec.req.includes(k) || spec.opt.includes(k))
  ) {
    return bad("body keys");
  }
  const why = validateBody(m.type, m.body);
  if (why) return bad("body: " + why);
  return { ok: true, msg: m };
}

function serializeMessageV2({ swap, taker, seq, type, body }) {
  const env = { body, seq, swap, taker, type, v: VERSION };
  const text = canon(env);
  const check = parseMessageV2(text);
  if (!check.ok) throw new Error(`refusing to serialize invalid v2 message: ${check.reason}`);
  return text;
}

// ------------------------------------------------------------------ NIP-59 Wire Framing (1059 -> 13 -> 4871)

function wrapMessageV2(msgOrContent, senderSecret, recipientPub, opts = {}) {
  const content = typeof msgOrContent === "string" ? msgOrContent : serializeMessageV2(msgOrContent);
  const check = parseMessageV2(content);
  if (!check.ok) throw new Error(`invalid v2 handover message: ${check.reason}`);
  return giftwrap.wrap({ kind: RUMOR_KIND, content, tags: [], created_at: opts.now }, senderSecret, recipientPub, opts);
}

function unwrapMessageV2(wrapEvent, recipientSecret, opts = {}) {
  let unwrapped;
  try {
    unwrapped = giftwrap.unwrap(wrapEvent, recipientSecret, opts);
  } catch (e) {
    return { ok: false, code: e && e.code ? e.code : "bad_wrap", reason: e ? e.message : "unwrap failed" };
  }
  const { rumor, author, wrapId, wrapCreatedAt, sealCreatedAt } = unwrapped;
  if (rumor.kind !== RUMOR_KIND) {
    return { ok: false, code: "bad_rumor", reason: `unexpected rumor kind ${rumor.kind}` };
  }
  if (!Array.isArray(rumor.tags) || rumor.tags.length !== 0) {
    return { ok: false, code: "bad_rumor", reason: "handover rumor must carry no tags" };
  }
  const parsed = parseMessageV2(rumor.content);
  if (!parsed.ok) {
    return { ok: false, code: "bad_message", reason: parsed.reason };
  }
  return {
    ok: true,
    msg: parsed.msg,
    content: rumor.content,
    author,
    wrapId,
    wrapCreatedAt,
    sealCreatedAt,
    rumor,
  };
}

// ------------------------------------------------------------------ T13 TakerGuard (Bounded Memory + Ghost Cooldown) [MEDIUM-1]

class TakerGuard {
  /**
   * @param {{ maxInFlight?: number, maxTakers?: number, cooldownScheduleS?: number[], state?: object }} [opts]
   */
  constructor(opts = {}) {
    const maxInFlight = opts.maxInFlight === undefined ? DEFAULT_MAX_IN_FLIGHT_PER_TAKER : opts.maxInFlight;
    if (!Number.isSafeInteger(maxInFlight) || maxInFlight < 1 || maxInFlight > 64) {
      throw new Error("TakerGuard maxInFlight must be an integer between 1 and 64");
    }
    const maxTakers = opts.maxTakers === undefined ? DEFAULT_MAX_TAKERS : opts.maxTakers;
    if (!Number.isSafeInteger(maxTakers) || maxTakers < 1 || maxTakers > 100_000) {
      throw new Error("TakerGuard maxTakers must be an integer between 1 and 100000");
    }
    const schedule = opts.cooldownScheduleS || COOLDOWN_SCHEDULE_S;
    if (!Array.isArray(schedule) || schedule.length === 0 || !schedule.every((x) => Number.isSafeInteger(x) && x > 0)) {
      throw new Error("TakerGuard cooldownScheduleS must be a non-empty list of positive integers");
    }
    this.maxInFlight = maxInFlight;
    this.maxTakers = maxTakers;
    this.cooldownScheduleS = Object.freeze([...schedule]);
    this.takers = Object.create(null);
    if (opts.state && typeof opts.state === "object" && opts.state.takers && typeof opts.state.takers === "object") {
      let count = 0;
      for (const pub of Object.keys(opts.state.takers)) {
        if (count >= this.maxTakers) break;
        if (!isHex64(pub)) continue;
        const r = opts.state.takers[pub];
        if (!r || typeof r !== "object") continue;
        this.takers[pub] = {
          inFlight: Array.isArray(r.inFlight) ? [...new Set(r.inFlight.filter((id) => isHex64(id)))] : [],
          ghostCount: Number.isSafeInteger(r.ghostCount) && r.ghostCount >= 0 ? r.ghostCount : 0,
          cooldownUntil: Number.isSafeInteger(r.cooldownUntil) && r.cooldownUntil >= 0 ? r.cooldownUntil : 0,
          lastGhostAt: Number.isSafeInteger(r.lastGhostAt) && r.lastGhostAt >= 0 ? r.lastGhostAt : null,
          lastSeenAt: Number.isSafeInteger(r.lastSeenAt) && r.lastSeenAt >= 0 ? r.lastSeenAt : 0,
        };
        count++;
      }
    }
  }

  get size() {
    return Object.keys(this.takers).length;
  }

  /**
   * Evict all idle records whose cooldown has expired at `at`. Preserves active `inFlight`
   * entries and active cooldowns.
   */
  prune(at) {
    if (!Number.isSafeInteger(at) || at < 0) throw new Error("at must be a non-negative safe integer");
    let removed = 0;
    for (const pub of Object.keys(this.takers)) {
      const r = this.takers[pub];
      if (r.inFlight.length === 0 && r.cooldownUntil <= at) {
        delete this.takers[pub];
        removed++;
      }
    }
    return removed;
  }

  _evictForNewSlot(at) {
    const keys = Object.keys(this.takers);
    if (keys.length < this.maxTakers) return true;
    // [H-5] Pass 1: Evict oldest expired idle records (`inFlight.length === 0 && cooldownUntil <= at`).
    const expiredIdle = keys
      .map((pub) => ({ pub, r: this.takers[pub] }))
      .filter(({ r }) => r.inFlight.length === 0 && r.cooldownUntil <= at)
      .sort((a, b) => {
        const ta = Math.max(a.r.lastSeenAt || 0, a.r.lastGhostAt || 0, a.r.cooldownUntil || 0);
        const tb = Math.max(b.r.lastSeenAt || 0, b.r.lastGhostAt || 0, b.r.cooldownUntil || 0);
        return ta - tb || (a.pub < b.pub ? -1 : a.pub > b.pub ? 1 : 0);
      });
    let need = keys.length - this.maxTakers + 1;
    for (const c of expiredIdle) {
      if (need <= 0) break;
      delete this.takers[c.pub];
      need--;
    }
    if (need <= 0) return Object.keys(this.takers).length < this.maxTakers;

    // [H-5] Pass 2: If still full, evict soonest-expiring (tie-break lowest ghostCount, oldest lastSeenAt)
    // non-inFlight cooldown entries so Sybil cooldown floods NEVER lock out honest new takers.
    // Active `inFlight.length > 0` records are NEVER evicted.
    const activeCooldowns = Object.keys(this.takers)
      .map((pub) => ({ pub, r: this.takers[pub] }))
      .filter(({ r }) => r.inFlight.length === 0 && r.cooldownUntil > at)
      .sort((a, b) => {
        if (a.r.cooldownUntil !== b.r.cooldownUntil) return a.r.cooldownUntil - b.r.cooldownUntil;
        if (a.r.ghostCount !== b.r.ghostCount) return a.r.ghostCount - b.r.ghostCount;
        const sa = a.r.lastSeenAt || 0;
        const sb = b.r.lastSeenAt || 0;
        if (sa !== sb) return sa - sb;
        return a.pub < b.pub ? -1 : a.pub > b.pub ? 1 : 0;
      });
    for (const c of activeCooldowns) {
      if (need <= 0) break;
      delete this.takers[c.pub];
      need--;
    }
    return Object.keys(this.takers).length < this.maxTakers;
  }

  _rec(takerPub, at = 0) {
    if (!isHex64(takerPub)) throw new Error("takerPub must be 64 lower-case hex");
    if (!this.takers[takerPub]) {
      if (Object.keys(this.takers).length >= this.maxTakers && !this._evictForNewSlot(at)) {
        return null;
      }
      this.takers[takerPub] = { inFlight: [], ghostCount: 0, cooldownUntil: 0, lastGhostAt: null, lastSeenAt: at };
    }
    return this.takers[takerPub];
  }

  canAccept(takerPub, at) {
    if (!isHex64(takerPub) || !Number.isSafeInteger(at) || at < 0) {
      return { ok: false, reason: "rate_limited", code: "INVALID_INPUT" };
    }
    const rec = this.takers[takerPub];
    if (!rec) {
      if (Object.keys(this.takers).length >= this.maxTakers && !this._evictForNewSlot(at)) {
        return { ok: false, reason: "rate_limited", code: "GUARD_FULL" };
      }
      return { ok: true };
    }
    if (rec.cooldownUntil > at) {
      return {
        ok: false,
        reason: "rate_limited",
        code: "COOLDOWN",
        retryAfterS: rec.cooldownUntil - at,
        ghostCount: rec.ghostCount,
      };
    }
    if (rec.inFlight.length >= this.maxInFlight) {
      return {
        ok: false,
        reason: "rate_limited",
        code: "MAX_IN_FLIGHT",
        inFlight: rec.inFlight.length,
      };
    }
    return { ok: true };
  }

  beginSwap(takerPub, swapId, at) {
    if (!isHex64(swapId)) throw new Error("swapId must be 64 lower-case hex");
    if (!isHex64(takerPub) || !Number.isSafeInteger(at) || at < 0) {
      return { ok: false, reason: "rate_limited", code: "INVALID_INPUT" };
    }
    // [H-5] Reject duplicate in-flight swapId explicitly so a taker cannot bypass maxInFlight.
    const existing = this.takers[takerPub];
    if (existing && existing.inFlight.includes(swapId)) {
      return { ok: false, reason: "rate_limited", code: "DUPLICATE_SWAP_ID" };
    }
    const check = this.canAccept(takerPub, at);
    if (!check.ok) return check;
    const rec = this._rec(takerPub, at);
    if (!rec) return { ok: false, reason: "rate_limited", code: "GUARD_FULL" };
    if (rec.inFlight.includes(swapId)) {
      return { ok: false, reason: "rate_limited", code: "DUPLICATE_SWAP_ID" };
    }
    rec.lastSeenAt = Math.max(rec.lastSeenAt || 0, at);
    rec.inFlight.push(swapId);
    return { ok: true };
  }

  completeSwap(takerPub, swapId) {
    if (!isHex64(takerPub)) return;
    const rec = this.takers[takerPub];
    if (!rec) return;
    rec.inFlight = rec.inFlight.filter((id) => id !== swapId);
  }

  recordGhost(takerPub, swapId, at) {
    if (!isHex64(takerPub)) throw new Error("takerPub must be 64 lower-case hex");
    if (!Number.isSafeInteger(at) || at < 0) throw new Error("at must be a non-negative safe integer");
    const rec = this._rec(takerPub, at);
    if (!rec) {
      // [H-5] All maxTakers slots are active inFlight; enforce hard memory bound without exceeding maxTakers.
      return { ghostCount: 0, cooldownS: 0, cooldownUntil: 0, dropped: true };
    }
    if (swapId) rec.inFlight = rec.inFlight.filter((id) => id !== swapId);
    rec.ghostCount += 1;
    const idx = Math.min(rec.ghostCount - 1, this.cooldownScheduleS.length - 1);
    const cooldownS = this.cooldownScheduleS[idx];
    rec.cooldownUntil = Math.max(rec.cooldownUntil, at + cooldownS);
    rec.lastGhostAt = at;
    rec.lastSeenAt = Math.max(rec.lastSeenAt || 0, at);
    return { ghostCount: rec.ghostCount, cooldownS, cooldownUntil: rec.cooldownUntil };
  }

  status(takerPub, at) {
    if (!isHex64(takerPub)) return null;
    const rec = this.takers[takerPub];
    if (!rec) {
      return { inFlightCount: 0, inFlight: [], ghostCount: 0, cooldownUntil: 0, coolingDown: false, lastGhostAt: null };
    }
    return {
      inFlightCount: rec.inFlight.length,
      inFlight: [...rec.inFlight],
      ghostCount: rec.ghostCount,
      cooldownUntil: rec.cooldownUntil,
      coolingDown: Number.isFinite(at) ? rec.cooldownUntil > at : false,
      lastGhostAt: rec.lastGhostAt,
    };
  }

  snapshot() {
    const takers = {};
    for (const pub of Object.keys(this.takers)) {
      const r = this.takers[pub];
      takers[pub] = {
        inFlight: [...r.inFlight],
        ghostCount: r.ghostCount,
        cooldownUntil: r.cooldownUntil,
        lastGhostAt: r.lastGhostAt,
        lastSeenAt: r.lastSeenAt || 0,
      };
    }
    return {
      maxInFlight: this.maxInFlight,
      maxTakers: this.maxTakers,
      cooldownScheduleS: [...this.cooldownScheduleS],
      takers,
    };
  }
}

// ------------------------------------------------------------------ T21 BuyCapTracker [HIGH-2, LOW-1]

class BuyCapTracker {
  /**
   * @param {{ maxSingleBuyNoidMicro: bigint|string, maxDailyBuyNoidMicro: bigint|string, windowS?: number, maxEntries?: number, state?: object }} opts
   */
  constructor(opts = {}) {
    this.maxSingle = parsePositiveBigIntInput(opts.maxSingleBuyNoidMicro, "maxSingleBuyNoidMicro");
    this.maxDaily = parsePositiveBigIntInput(opts.maxDailyBuyNoidMicro, "maxDailyBuyNoidMicro");
    if (this.maxSingle > this.maxDaily) {
      throw new Error("maxSingleBuyNoidMicro cannot exceed maxDailyBuyNoidMicro");
    }
    this.windowS = opts.windowS === undefined ? ROLLING_DAY_S : opts.windowS;
    if (!Number.isSafeInteger(this.windowS) || this.windowS < 60 || this.windowS > 7 * ROLLING_DAY_S) {
      throw new Error("BuyCapTracker windowS out of range");
    }
    this.maxEntries = opts.maxEntries === undefined ? DEFAULT_MAX_BUY_CAP_ENTRIES : opts.maxEntries;
    if (!Number.isSafeInteger(this.maxEntries) || this.maxEntries < 1 || this.maxEntries > 100_000) {
      throw new Error("BuyCapTracker maxEntries out of range");
    }
    this.entries = [];
    this.highWaterAt = 0;
    if (opts.state && typeof opts.state === "object") {
      if (Number.isSafeInteger(opts.state.highWaterAt) && opts.state.highWaterAt >= 0) {
        this.highWaterAt = opts.state.highWaterAt;
      }
      if (Array.isArray(opts.state.entries)) {
        const seen = new Set();
        for (const e of opts.state.entries) {
          if (this.entries.length >= this.maxEntries) break;
          if (!e || !isHex64(e.swapId) || seen.has(e.swapId)) continue;
          if (!Number.isSafeInteger(e.at) || e.at < 0) continue;
          const amt = parseU128Str(String(e.noidMicro));
          if (amt !== null) {
            seen.add(e.swapId);
            this.entries.push({ swapId: e.swapId, noidMicro: amt, at: e.at });
            if (e.at > this.highWaterAt) this.highWaterAt = e.at;
          }
        }
      }
    }
  }

  /**
   * Prunes entries strictly outside the rolling window anchored at `Math.max(this.highWaterAt, at)`.
   * Explicit or called during `record()` — NEVER called by read-only `rollingUsed(at)` / `check()`.
   */
  prune(at) {
    if (!Number.isSafeInteger(at) || at < 0) throw new Error("at must be a non-negative safe integer");
    if (at > this.highWaterAt) this.highWaterAt = at;
    const cutoff = this.highWaterAt - this.windowS;
    this.entries = this.entries.filter((e) => e.at > cutoff);
  }

  /**
   * Pure non-destructive rolling window usage at `at` (never wipes history on clock probes).
   */
  rollingUsed(at) {
    if (!Number.isSafeInteger(at) || at < 0) throw new Error("at must be a non-negative safe integer");
    const cutoff = at - this.windowS;
    let sum = 0n;
    for (const e of this.entries) {
      if (e.at > cutoff) sum += e.noidMicro;
    }
    return sum;
  }

  check(fillNoidMicro, at) {
    const f = parsePositiveBigIntInput(fillNoidMicro, "fill_noid_micro");
    const used = this.rollingUsed(at);
    if (f > this.maxSingle) {
      return {
        ok: false,
        reason: "cap_exceeded",
        code: "SINGLE_BUY_CAP",
        maxSingle: this.maxSingle,
        rollingUsed: used,
      };
    }
    if (used + f > this.maxDaily) {
      return {
        ok: false,
        reason: "cap_exceeded",
        code: "DAILY_BUY_CAP",
        maxDaily: this.maxDaily,
        rollingUsed: used,
        remaining: this.maxDaily > used ? this.maxDaily - used : 0n,
      };
    }
    return { ok: true, rollingUsed: used, remaining: this.maxDaily - used - f };
  }

  hasSwapId(swapId) {
    return isHex64(swapId) && this.entries.some((e) => e.swapId === swapId);
  }

  record(swapId, fillNoidMicro, at, opts = {}) {
    if (!isHex64(swapId)) throw new Error("swapId must be 64 lower-case hex");
    if (!Number.isSafeInteger(at) || at < 0) throw new Error("at must be a non-negative safe integer");
    const f = parsePositiveBigIntInput(fillNoidMicro, "fill_noid_micro");
    const allowIdempotent = Boolean(opts && typeof opts === "object" && opts.allowIdempotent === true);
    // [C-6] Fail closed on duplicate swapId by default to prevent taker-chosen swapId reuse
    // bypassing T21 daily buy caps. Only permit idempotent replay when explicitly requested
    // AND the recorded fill amount matches byte-for-byte.
    const existing = this.entries.find((e) => e.swapId === swapId);
    if (existing) {
      if (allowIdempotent && existing.noidMicro === f) {
        return { ok: true, rollingUsed: this.rollingUsed(at), idempotent: true };
      }
      return { ok: false, reason: "cap_exceeded", code: "DUPLICATE_SWAP_ID" };
    }
    const chk = this.check(f, at);
    if (!chk.ok) return chk;
    this.prune(at);
    if (this.entries.length >= this.maxEntries) {
      return { ok: false, reason: "cap_exceeded", code: "CAP_LOG_FULL" };
    }
    this.entries.push({ swapId, noidMicro: f, at });
    return { ok: true, rollingUsed: this.rollingUsed(at) };
  }

  release(swapId) {
    this.entries = this.entries.filter((e) => e.swapId !== swapId);
  }

  snapshot() {
    return {
      maxSingleBuyNoidMicro: this.maxSingle.toString(),
      maxDailyBuyNoidMicro: this.maxDaily.toString(),
      windowS: this.windowS,
      maxEntries: this.maxEntries,
      highWaterAt: this.highWaterAt,
      entries: this.entries.map((e) => ({ swapId: e.swapId, noidMicro: e.noidMicro.toString(), at: e.at })),
    };
  }
}

// ------------------------------------------------------------------ HandoverV2 State Machine

const planFor = (senderMaker, senderRole) => [
  senderMaker ? ["accept", "decline"] : ["take"],
  senderRole === "bob" ? ["bob_addresses"] : ["bundle"],
  senderRole === "bob" ? ["checked", "refused"] : ["funded"],
];

const heldBytes = (pending) =>
  Object.values(pending).reduce((n, h) => n + (h && typeof h.canon === "string" ? h.canon.length : 0), 0);

function typeAllowedAt(plan, seq, type) {
  if (type === "cancel") return true;
  if (seq <= plan.length) return plan[seq - 1].includes(type) || (type === "done" && seq >= 2);
  return type === "done";
}

const newOut = () => ({ send: [], actions: [], notes: [], stopped: null });

function invalidState(msg) {
  const err = new Error(`invalid HandoverV2 state: ${msg}`);
  err.code = "INVALID_HANDOVER_STATE";
  throw err;
}

function assertExactKeys(obj, expectedKeys, label) {
  if (!isPlainObject(obj)) invalidState(`${label} must be a plain object`);
  const keys = Object.keys(obj);
  for (const k of keys) {
    if (FORBIDDEN_PROTO_KEYS.has(k) || !expectedKeys.includes(k)) {
      invalidState(`${label} contains unexpected key "${k}"`);
    }
  }
  for (const k of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) {
      invalidState(`${label} is missing required key "${k}"`);
    }
  }
}

/**
 * [H-12] Strict fail-closed validation for persisted/restored `HandoverV2` state snapshots.
 * Used by `new HandoverV2(cfg, state)` and `rollbackTo(state)` (and exported for state-store validation).
 */
function validateHandoverState(state, cfg = null, spec = null) {
  assertExactKeys(state, HANDOVER_STATE_KEYS, "state");

  if (typeof state.phase !== "string" || !HANDOVER_PHASE_SET.has(state.phase)) {
    invalidState(`unknown phase "${String(state.phase)}"`);
  }
  if (!Number.isSafeInteger(state.since) || state.since < 0 || state.since > 2 ** 40) {
    invalidState("since must be a safe non-negative timestamp");
  }
  if (typeof state.orderD !== "string" || !HEX32_RE.test(state.orderD)) {
    invalidState("orderD must be 32 lower-case hex");
  }

  const hasOrder = Boolean(cfg && typeof cfg === "object" && cfg.order && typeof cfg.order === "object");
  const order = hasOrder ? cfg.order : null;
  const specOpts = cfg && cfg.pinnedPrograms ? { pinnedPrograms: cfg.pinnedPrograms } : {};
  let resolvedSpec = spec;
  if (!resolvedSpec && order) {
    const r = resolveOrderSpec(order.chain, order.network, order.asset, specOpts);
    if (r.ok) resolvedSpec = r;
  }

  if (order && state.orderD !== order.d) {
    invalidState(`orderD "${state.orderD}" does not match cfg.order.d "${order.d}"`);
  }

  for (const idField of ["swapId", "takeKey", "peerKey"]) {
    const v = state[idField];
    if (v !== null && !isHex64(v)) {
      invalidState(`${idField} must be null or 64 lower-case hex`);
    }
  }
  const hasAnyPeerId = state.swapId !== null || state.takeKey !== null || state.peerKey !== null;
  const hasAllPeerIds = state.swapId !== null && state.takeKey !== null && state.peerKey !== null;
  if (hasAnyPeerId && !hasAllPeerIds) {
    invalidState("swapId, takeKey, and peerKey must either all be null or all be 64-hex");
  }

  const activeSessionPhase = !["idle", "open", "stopped", "finished"].includes(state.phase);
  if (activeSessionPhase && !hasAllPeerIds) {
    invalidState(`phase "${state.phase}" requires non-null swapId, takeKey, and peerKey`);
  }

  if (cfg && typeof cfg === "object") {
    if (cfg.maker === false) {
      if (!hasAllPeerIds) invalidState("taker state requires non-null swapId, takeKey, and peerKey");
      if (isHex64(cfg.ourKey) && state.takeKey !== cfg.ourKey) {
        invalidState("taker state takeKey does not match cfg.ourKey");
      }
      if (order && isHex64(order.pubkey) && state.peerKey !== order.pubkey) {
        invalidState("taker state peerKey does not match cfg.order.pubkey");
      }
    } else if (cfg.maker === true && hasAllPeerIds) {
      if (state.peerKey !== state.takeKey) {
        invalidState("maker state peerKey must equal takeKey");
      }
      if (isHex64(cfg.ourKey) && state.peerKey === cfg.ourKey) {
        invalidState("maker state peerKey cannot equal cfg.ourKey (self-take)");
      }
    }
  }

  if (typeof state.offerOpen !== "boolean") invalidState("offerOpen must be boolean");

  const hasFill = state.fillNoidMicro !== null;
  const hasQuote = state.lockedQuoteUnits !== null;
  if (hasFill !== hasQuote) {
    invalidState("fillNoidMicro and lockedQuoteUnits must both be null or both be set");
  }
  if (activeSessionPhase && !hasFill) {
    invalidState(`phase "${state.phase}" requires non-null fillNoidMicro and lockedQuoteUnits`);
  }
  if (hasAllPeerIds && !hasFill) {
    invalidState("active swapId requires non-null fillNoidMicro and lockedQuoteUnits");
  }
  if (hasFill) {
    if (parseU64Str(state.fillNoidMicro) === null) invalidState("fillNoidMicro must be a positive u64 decimal string");
    if (parseU128Str(state.lockedQuoteUnits) === null) {
      invalidState("lockedQuoteUnits must be a positive u128 decimal string");
    }
    if (order) {
      const pf = checkPartialFill(order, state.fillNoidMicro, state.lockedQuoteUnits, resolvedSpec);
      if (!pf.ok) invalidState(`fillNoidMicro/lockedQuoteUnits failed bounds check: ${pf.code} (${pf.why})`);
    }
  }

  if (
    state.validUntilTs !== null &&
    (!Number.isSafeInteger(state.validUntilTs) || state.validUntilTs < 1 || state.validUntilTs > 2 ** 40)
  ) {
    invalidState("validUntilTs must be null or a valid positive Unix timestamp");
  }

  if (typeof state.checkedReached !== "boolean") invalidState("checkedReached must be boolean");
  if (DONE_ALLOWED_PHASES.has(state.phase) && state.checkedReached !== true) {
    invalidState(`phase "${state.phase}" requires checkedReached === true`);
  }

  if (!Number.isSafeInteger(state.seqOut) || state.seqOut < 0 || state.seqOut > MAX_SEQ) {
    invalidState(`seqOut must be an integer between 0 and ${MAX_SEQ}`);
  }
  if (!Number.isSafeInteger(state.expected) || state.expected < 1 || state.expected > MAX_SEQ + 1) {
    invalidState(`expected must be an integer between 1 and ${MAX_SEQ + 1}`);
  }

  if (!isPlainObject(state.accepted)) invalidState("accepted must be a plain object");
  const accKeys = Object.keys(state.accepted);
  if (accKeys.length > MAX_SEQ) invalidState("accepted exceeds MAX_SEQ entries");
  for (const k of accKeys) {
    if (FORBIDDEN_PROTO_KEYS.has(k) || !/^[1-9][0-9]*$/.test(k)) {
      invalidState(`accepted contains invalid sequence key "${k}"`);
    }
    const seqNum = Number(k);
    if (!Number.isSafeInteger(seqNum) || seqNum < 1 || seqNum > MAX_SEQ) {
      invalidState(`accepted sequence key "${k}" out of bounds`);
    }
    const val = state.accepted[k];
    if (typeof val !== "string" || val.length < 2 || val.length > MAX_CONTENT_CHARS) {
      invalidState(`accepted[${k}] must be a bounded canonical message string`);
    }
  }

  if (!isPlainObject(state.pending)) invalidState("pending must be a plain object");
  const pendKeys = Object.keys(state.pending);
  if (pendKeys.length > MAX_PENDING) invalidState(`pending exceeds MAX_PENDING (${MAX_PENDING})`);
  let totalHeld = 0;
  for (const k of pendKeys) {
    if (FORBIDDEN_PROTO_KEYS.has(k) || !/^[1-9][0-9]*$/.test(k)) {
      invalidState(`pending contains invalid sequence key "${k}"`);
    }
    const seqNum = Number(k);
    if (!Number.isSafeInteger(seqNum) || seqNum < 1 || seqNum > MAX_SEQ) {
      invalidState(`pending sequence key "${k}" out of bounds`);
    }
    const item = state.pending[k];
    assertExactKeys(item, ["canon"], `pending[${k}]`);
    if (typeof item.canon !== "string" || item.canon.length < 2 || item.canon.length > MAX_CONTENT_CHARS) {
      invalidState(`pending[${k}].canon must be a bounded string`);
    }
    totalHeld += item.canon.length;
  }
  if (totalHeld > MAX_HELD_BYTES) {
    invalidState(`pending total held bytes (${totalHeld}) exceeds MAX_HELD_BYTES (${MAX_HELD_BYTES})`);
  }

  if (!Array.isArray(state.declined) || state.declined.length > MAX_DECLINES) {
    invalidState(`declined must be an array of at most ${MAX_DECLINES} entries`);
  }
  for (const d of state.declined) {
    if (typeof d !== "string" || !DECLINED_KEY_RE.test(d)) {
      invalidState("declined contains malformed peer:swap entry");
    }
  }

  if (!Array.isArray(state.sent) || state.sent.length > MAX_SEQ) {
    invalidState(`sent must be an array of at most ${MAX_SEQ} entries`);
  }
  for (const t of state.sent) {
    if (typeof t !== "string" || !Object.prototype.hasOwnProperty.call(TYPES, t)) {
      invalidState(`sent contains unknown message type "${String(t)}"`);
    }
  }

  const checkCounterAddr = (addr, label) => {
    if (order) {
      const chk = validateQuoteAddress(order.chain, order.network, order.asset, addr, specOpts);
      if (!chk.ok) invalidState(`${label} is invalid: ${chk.why}`);
    } else if (typeof addr !== "string" || addr.length === 0 || addr.length > 128 || CONTROL_OR_NL_RE.test(addr)) {
      invalidState(`${label} must be a non-empty safe address string`);
    }
  };

  if (state.maker !== null) {
    assertExactKeys(state.maker, ["noid", "counterAddr"], "maker");
    if (!validateNoidAddress(state.maker.noid).ok) invalidState("maker.noid is invalid");
    checkCounterAddr(state.maker.counterAddr, "maker.counterAddr");
  }

  if (state.bob !== null) {
    assertExactKeys(state.bob, ["noid", "counterAddr", "btcPubkey"], "bob");
    if (!validateNoidAddress(state.bob.noid).ok) invalidState("bob.noid is invalid");
    checkCounterAddr(state.bob.counterAddr, "bob.counterAddr");
    if (order) {
      if (order.chain === "btc") {
        if (!validateBtcPubkey(state.bob.btcPubkey).ok) invalidState("bob.btcPubkey must be a valid compressed pubkey for btc");
      } else if (state.bob.btcPubkey !== null) {
        invalidState("bob.btcPubkey must be null for non-btc chain");
      }
    } else if (state.bob.btcPubkey !== null && !validateBtcPubkey(state.bob.btcPubkey).ok) {
      invalidState("bob.btcPubkey is invalid");
    }
  }

  if (state.aliceWallet !== null) {
    assertExactKeys(state.aliceWallet, ["noid", "counterAddr", "btcPubkey"], "aliceWallet");
    if (!validateNoidAddress(state.aliceWallet.noid).ok) invalidState("aliceWallet.noid is invalid");
    checkCounterAddr(state.aliceWallet.counterAddr, "aliceWallet.counterAddr");
    if (order && order.chain !== "btc" && state.aliceWallet.btcPubkey !== null) {
      invalidState("aliceWallet.btcPubkey must be null for non-btc chain");
    }
    if (state.aliceWallet.btcPubkey !== null && !validateBtcPubkey(state.aliceWallet.btcPubkey).ok) {
      invalidState("aliceWallet.btcPubkey is invalid");
    }
  }

  if (state.bundle !== null) {
    assertExactKeys(state.bundle, ["text", "digest", "hCreate"], "bundle");
    if (
      typeof state.bundle.text !== "string" ||
      state.bundle.text.length < 2 ||
      state.bundle.text.length > MAX_BUNDLE_CHARS
    ) {
      invalidState("bundle.text must be a bounded string");
    }
    if (!isHex64(state.bundle.digest)) invalidState("bundle.digest must be 64 lower-case hex");
    if (state.bundle.hCreate !== null && (!Number.isSafeInteger(state.bundle.hCreate) || state.bundle.hCreate < 0)) {
      invalidState("bundle.hCreate must be null or a non-negative safe integer");
    }
  }

  if (typeof state.written !== "boolean") invalidState("written must be boolean");

  assertExactKeys(state.facts, ["tip", "nothingFunded", "bobDepositCovered", "bobApprovalInForce"], "facts");
  if (state.facts.tip !== null && (!Number.isSafeInteger(state.facts.tip) || state.facts.tip < 0)) {
    invalidState("facts.tip must be null or a non-negative safe integer");
  }
  if (
    state.facts.nothingFunded !== true &&
    state.facts.nothingFunded !== false &&
    state.facts.nothingFunded !== "unknown"
  ) {
    invalidState("facts.nothingFunded must be true, false, or \"unknown\"");
  }
  if (typeof state.facts.bobDepositCovered !== "boolean") invalidState("facts.bobDepositCovered must be boolean");
  if (typeof state.facts.bobApprovalInForce !== "boolean") invalidState("facts.bobApprovalInForce must be boolean");

  // [H-2 / H-12] Amendment F invariant: once checked is reached, nothingFunded can never be true.
  if (state.checkedReached === true && state.facts.nothingFunded === true) {
    invalidState("checkedReached === true cannot coexist with facts.nothingFunded === true");
  }

  if (state.stopped !== null) {
    assertExactKeys(state.stopped, ["reason", "at", "nothingFunded"], "stopped");
    if (typeof state.stopped.reason !== "string" || state.stopped.reason.length === 0 || state.stopped.reason.length > 512) {
      invalidState("stopped.reason must be a non-empty bounded string");
    }
    if (!Number.isSafeInteger(state.stopped.at) || state.stopped.at < 0 || state.stopped.at > 2 ** 40) {
      invalidState("stopped.at must be a valid non-negative timestamp");
    }
    if (
      state.stopped.nothingFunded !== true &&
      state.stopped.nothingFunded !== false &&
      state.stopped.nothingFunded !== "unknown"
    ) {
      invalidState("stopped.nothingFunded must be true, false, or \"unknown\"");
    }
    if (state.checkedReached === true && state.stopped.nothingFunded === true) {
      invalidState("checkedReached === true cannot coexist with stopped.nothingFunded === true");
    }
  }
  if (state.phase === "stopped" && state.stopped === null) {
    invalidState("phase \"stopped\" requires non-null stopped record");
  }
  if (state.stopped !== null && state.phase !== "stopped" && state.phase !== "finished") {
    invalidState(`non-null stopped record is invalid in phase "${state.phase}"`);
  }

  if (typeof state.finished !== "boolean") invalidState("finished must be boolean");
  if (typeof state.peerDone !== "boolean") invalidState("peerDone must be boolean");
  if (state.phase === "finished" && state.finished !== true) {
    invalidState("phase \"finished\" requires finished === true");
  }
  if (state.finished === true && state.phase !== "finished" && !(state.peerDone === true && DONE_ALLOWED_PHASES.has(state.phase))) {
    invalidState(`finished === true is invalid in phase "${state.phase}" without peerDone`);
  }

  return true;
}

class HandoverV2 {
  constructor(cfg, state = null) {
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) throw new Error("cfg is required");
    if (typeof cfg.maker !== "boolean") throw new Error("cfg.maker must be boolean");
    const order = cfg.order;
    if (!order || typeof order !== "object" || Array.isArray(order)) throw new Error("cfg.order is required");
    if (typeof order.d !== "string" || !HEX32_RE.test(order.d)) throw new Error("order.d must be 32 lower-case hex");
    if (!isHex64(order.pubkey)) throw new Error("order.pubkey must be 64 lower-case hex");
    if (!SIDES.includes(order.side)) throw new Error("order.side must be buy-noid or sell-noid");
    if (!isHex64(cfg.ourKey)) throw new Error("ourKey must be 64 lower-case hex");
    if (cfg.maker && cfg.ourKey !== order.pubkey) throw new Error("maker ourKey must equal order.pubkey");
    if (!cfg.maker && cfg.ourKey === order.pubkey) throw new Error("taker must use a distinct key from order.pubkey");

    const derivedRole =
      order.side === "sell-noid"
        ? cfg.maker
          ? "alice"
          : "bob"
        : cfg.maker
          ? "bob"
          : "alice";
    if (cfg.role !== undefined && cfg.role !== derivedRole) {
      throw new Error(
        `role mismatch: order.side=${order.side} maker=${cfg.maker} requires role=${derivedRole}, got ${cfg.role}`,
      );
    }

    const gate = validateProductionGate(order, cfg);
    if (!gate.ok) {
      const err = new Error(gate.why);
      err.code = gate.code;
      throw err;
    }

    const orderNoid = parsePositiveBigIntInput(order.noid_micro, "order.noid_micro");
    const orderQuote = parsePositiveBigIntInput(order.quote_units, "order.quote_units");
    if (orderNoid < gate.netSpec.minNoidMicro || orderNoid > gate.netSpec.maxNoidMicro) {
      throw new Error("order.noid_micro out of network bounds");
    }
    if (orderQuote < gate.assetSpec.minQuoteUnits || orderQuote > gate.assetSpec.maxQuoteUnits) {
      throw new Error("order.quote_units out of asset bounds");
    }
    let orderMinNoid = null;
    if (order.min_noid_micro !== undefined && order.min_noid_micro !== null && order.min_noid_micro !== "") {
      orderMinNoid = parsePositiveBigIntInput(order.min_noid_micro, "order.min_noid_micro");
      if (orderMinNoid < gate.netSpec.minNoidMicro || orderMinNoid > orderNoid) {
        throw new Error("order.min_noid_micro out of bounds");
      }
    }

    // [C-1] Use built-in canonical EIP-191 `defaultEthVerify` when `cfg.ethVerify` is omitted/null;
    // keep custom function override supported and fail closed on any non-null non-function value.
    let ethVerify = defaultEthVerify;
    if (cfg.ethVerify !== undefined && cfg.ethVerify !== null) {
      if (typeof cfg.ethVerify !== "function") {
        throw new Error("cfg.ethVerify must be a function when provided (fail-closed)");
      }
      ethVerify = cfg.ethVerify;
    }

    const own = cfg.own || {};
    const specOpts = cfg.pinnedPrograms ? { pinnedPrograms: cfg.pinnedPrograms } : {};
    if (derivedRole === "bob") {
      if (!validateNoidAddress(own.bobNoid).ok) throw new Error("Bob's own bobNoid address is missing or invalid");
      if (!Number.isSafeInteger(cfg.hcLeadMax) || cfg.hcLeadMax < 0) throw new Error("hcLeadMax must be a non-negative integer for Bob");
    } else {
      if (!validateNoidAddress(own.noidPayout).ok) throw new Error("Alice's own noidPayout address is missing or invalid");
      const counterChk = validateQuoteAddress(order.chain, order.network, order.asset, own.counterPayout, specOpts);
      if (!counterChk.ok) throw new Error(`Alice's own counterPayout is invalid: ${counterChk.why}`);
    }

    let makerNoid = null;
    let makerCounterAddr = null;
    if (cfg.maker) {
      makerNoid = cfg.makerNoid || order.maker_noid || (derivedRole === "bob" ? own.bobNoid : own.noidPayout);
      makerCounterAddr = cfg.makerCounterAddr || order.maker_quote_addr || own.counterPayout;
      if (!validateNoidAddress(makerNoid).ok) throw new Error("makerNoid is missing or invalid");
      const mChk = validateQuoteAddress(order.chain, order.network, order.asset, makerCounterAddr, specOpts);
      if (!mChk.ok) throw new Error(`makerCounterAddr is invalid: ${mChk.why}`);
    }

    const minTakePowBits = cfg.minTakePowBits === undefined ? MIN_TAKE_POW_BITS : cfg.minTakePowBits;
    assertPowBits(minTakePowBits);

    const acceptValidS = cfg.acceptValidS === undefined ? acceptValidSForOrder(cfg.order) : cfg.acceptValidS;
    if (!Number.isSafeInteger(acceptValidS) || acceptValidS < MIN_ACCEPT_VALID_S || acceptValidS > MAX_ACCEPT_VALID_S) {
      throw new Error(`acceptValidS must be an integer between ${MIN_ACCEPT_VALID_S} and ${MAX_ACCEPT_VALID_S}`);
    }

    const limits = { ...DEFAULT_LIMITS, ...(cfg.limits || {}) };
    for (const [k, v] of Object.entries(limits)) {
      if (!(Number.isInteger(v) && v > 0 && v <= 86400)) throw new Error("invalid limit " + k);
    }

    let buyCaps = null;
    if (cfg.maker && order.side === "buy-noid") {
      if (cfg.buyCaps instanceof BuyCapTracker) {
        buyCaps = cfg.buyCaps;
      } else if (cfg.max_single_buy_noid_micro !== undefined || cfg.max_daily_buy_noid_micro !== undefined) {
        if (cfg.max_single_buy_noid_micro === undefined || cfg.max_daily_buy_noid_micro === undefined) {
          throw new Error("both max_single_buy_noid_micro and max_daily_buy_noid_micro must be configured together");
        }
        buyCaps = new BuyCapTracker({
          maxSingleBuyNoidMicro: cfg.max_single_buy_noid_micro,
          maxDailyBuyNoidMicro: cfg.max_daily_buy_noid_micro,
        });
      } else if (cfg.allowProduction === true && isProductionNetwork(order.chain, order.network)) {
        const err = new Error(
          "production buy-noid maker requires T21 buyCaps (max_single_buy_noid_micro & max_daily_buy_noid_micro)",
        );
        err.code = "BUY_CAPS_REQUIRED";
        throw err;
      }
    }

    let takerSwapId = null;
    let takerFillStr = null;
    let takerQuoteStr = null;
    if (!cfg.maker) {
      takerSwapId = cfg.swapId !== undefined ? cfg.swapId : newSwapId();
      if (!isHex64(takerSwapId)) throw new Error("cfg.swapId must be 64 lower-case hex");
      const reqFill = cfg.fillNoidMicro !== undefined ? cfg.fillNoidMicro : orderNoid;
      const expectedQ = computeProRataQuote(order, reqFill);
      const pf = checkPartialFill(order, reqFill, expectedQ, gate);
      if (!pf.ok) {
        const err = new Error(pf.why);
        err.code = pf.code;
        throw err;
      }
      takerFillStr = pf.fillNoidMicro.toString();
      takerQuoteStr = pf.quoteUnits.toString();
    }

    this.role = derivedRole;
    this.spec = gate;
    this.signingTarget = signingTargetOf(order, gate);
    this.specOpts = specOpts;
    this.takerGuard = cfg.takerGuard instanceof TakerGuard ? cfg.takerGuard : null;
    this.buyCaps = buyCaps;
    this.cfg = {
      hcBehind: 5,
      ...cfg,
      role: derivedRole,
      order: {
        ...order,
        noid_micro: orderNoid,
        quote_units: orderQuote,
        min_noid_micro: orderMinNoid,
      },
      own: { ...own },
      makerNoid,
      makerCounterAddr,
      ethVerify,
      minTakePowBits,
      acceptValidS,
      limits,
    };

    if (state !== null && state !== undefined) {
      validateHandoverState(state, this.cfg, this.spec);
      this.s = JSON.parse(JSON.stringify(state));
    } else {
      this.s = {
        phase: "idle",
        since: 0,
        orderD: order.d,
        swapId: cfg.maker ? null : takerSwapId,
        takeKey: cfg.maker ? null : cfg.ourKey,
        peerKey: cfg.maker ? null : order.pubkey,
        offerOpen: true,
        fillNoidMicro: cfg.maker ? null : takerFillStr,
        lockedQuoteUnits: cfg.maker ? null : takerQuoteStr,
        validUntilTs: null,
        checkedReached: false,
        seqOut: 0,
        expected: 1,
        accepted: {},
        pending: {},
        declined: [],
        sent: [],
        maker: cfg.maker ? { noid: makerNoid, counterAddr: makerCounterAddr } : null,
        bob: null,
        aliceWallet: null,
        bundle: null,
        written: false,
        facts: { tip: null, nothingFunded: "unknown", bobDepositCovered: false, bobApprovalInForce: false },
        stopped: null,
        finished: false,
        peerDone: false,
      };
    }
  }

  snapshot() {
    return JSON.parse(JSON.stringify(this.s));
  }

  rollbackTo(state) {
    validateHandoverState(state, this.cfg, this.spec);
    this.s = JSON.parse(JSON.stringify(state));
  }

  get phase() {
    return this.s.phase;
  }

  get stopped() {
    return this.s.stopped;
  }

  // ------------------------------------------------------------------ Plumbing

  go(phase, at) {
    this.s.phase = phase;
    this.s.since = at;
  }

  act(out, action, args = {}) {
    if (!ACTIONS.includes(action)) throw new Error("unknown action " + action);
    out.actions.push({ action, args });
  }

  emit(out, type, body) {
    if (!this.s.peerKey) throw new Error("no peer yet");
    const seq = ++this.s.seqOut;
    const content = serializeMessageV2({
      swap: this.s.swapId,
      taker: this.s.takeKey,
      seq,
      type,
      body,
    });
    this.s.sent.push(type);
    out.send.push({ to: this.s.peerKey, type, seq, content });
  }

  /**
   * [MEDIUM-1] True iff this machine is currently waiting on a counterparty wire message
   * (rather than executing its own local helper / wallet / deposit step).
   */
  _isWaitingOnCounterparty() {
    const p = this.s.phase;
    if (this.role === "alice") return p === "await_addresses" || p === "bundle_sent";
    return p === "addresses_sent";
  }

  _checkCommitmentExpired(out, at) {
    const s = this.s;
    if (s.validUntilTs !== null && PRE_CHECKED_PHASES.has(s.phase) && at > s.validUntilTs) {
      const ghost = this.cfg.maker && this._isWaitingOnCounterparty();
      this.stop(out, "commitment window expired (valid_until_ts)", at, { cancel: "timeout", ghost });
      return true;
    }
    return false;
  }

  /**
   * Stops the BOARD side for this swap (Amendment F).
   * NEVER ends the swap, NEVER stops watching, recovery, or sweeps.
   *
   * - [HIGH-2] Releases T21 `buyCaps` reservation iff `nothingFunded === true && !checkedReached`.
   * - [HIGH-3] Records T13 ghost in `takerGuard` when `ghost === true && !checkedReached && nothingFunded !== false`.
   */
  stop(out, reason, at, { cancel = null, ghost = false } = {}) {
    const s = this.s;
    if (s.stopped) return;
    if (cancel && s.peerKey && !s.sent.includes("cancel")) {
      this.emit(out, "cancel", { code: CANCEL_CODES.includes(cancel) ? cancel : "other" });
    }
    if (this.cfg.maker && this.takerGuard && s.takeKey && s.swapId) {
      if (ghost && !s.checkedReached && s.facts.nothingFunded !== false) {
        this.takerGuard.recordGhost(s.takeKey, s.swapId, at);
      } else {
        this.takerGuard.completeSwap(s.takeKey, s.swapId);
      }
    }
    if (
      this.cfg.maker &&
      this.cfg.order.side === "buy-noid" &&
      this.buyCaps &&
      s.swapId &&
      s.facts.nothingFunded === true &&
      !s.checkedReached
    ) {
      this.buyCaps.release(s.swapId);
    }
    const nf = s.checkedReached && s.facts.nothingFunded === true ? "unknown" : s.facts.nothingFunded;
    s.stopped = { reason, at, nothingFunded: nf };
    s.phase = "stopped";
    this.act(out, "board_stop", { reason, swap_id: s.swapId });
    this.act(out, "revoke_unstarted_spends", { swap_id: s.swapId });
    out.stopped = { reason, nothingFunded: nf, endsSwap: false, keepWatching: true, keepRecovery: true };
    out.notes.push(
      nf === true
        ? `board stopped before any funding: ${reason}`
        : `board stopped (${reason}); something may be funded: the chains decide, refunds and recovery run as usual`,
    );
  }

  violation(out, why, at, cancel = "bad_message") {
    if (this.s.facts.nothingFunded === true && !this.s.checkedReached) {
      return this.stop(out, why, at, { cancel, ghost: this.cfg.maker && !this.s.checkedReached });
    }
    out.notes.push(`ignored: ${why}`);
    return undefined;
  }

  // ------------------------------------------------------------------ Lifecycle Inputs

  start(at) {
    const out = newOut();
    if (this.s.phase !== "idle") return out;
    if (!Number.isSafeInteger(at) || at < 0) throw new Error("at must be a non-negative safe integer");
    if (this.cfg.maker) {
      this.go("open", at);
      return out;
    }

    const order = this.cfg.order;
    const powInput = {
      order_d: this.s.orderD,
      swap: this.s.swapId,
      taker: this.s.takeKey,
      chain: order.chain,
      network: order.network,
      asset: order.asset,
      side: order.side,
      fill_noid_micro: this.s.fillNoidMicro,
      quote_units: this.s.lockedQuoteUnits,
    };
    let powNonce = this.cfg.powNonce;
    if (powNonce !== undefined && powNonce !== null) {
      const chk = verifyTakePow({ ...powInput, pow_nonce: powNonce }, this.cfg.minTakePowBits);
      if (!chk.ok) throw new Error(`configured powNonce failed verification: ${chk.reason}`);
    } else {
      powNonce = computeTakePow(powInput, this.cfg.minTakePowBits).pow_nonce;
    }

    this.go("taking", at);
    this.emit(out, "take", {
      order_d: this.s.orderD,
      chain: order.chain,
      network: order.network,
      asset: order.asset,
      side: order.side,
      fill_noid_micro: this.s.fillNoidMicro,
      quote_units: this.s.lockedQuoteUnits,
      pow_nonce: powNonce,
    });
    return out;
  }

  offerClosed() {
    this.s.offerOpen = false;
    return newOut();
  }

  fact(name, value, at) {
    const out = newOut();
    const f = this.s.facts;
    if (name === "tip") {
      if (!Number.isSafeInteger(value) || value < 0) return out;
      f.tip = value;
      if (this.s.phase === "bundle_wait_tip" && !this.s.stopped) this.bundleCheck(out, at);
    } else if (name === "nothing_funded") {
      if (f.nothingFunded !== false && (value === true || value === false || value === "unknown")) {
        // [H-2] Once checked has been reached, nothingFunded can never become true again.
        f.nothingFunded = value === true && this.s.checkedReached ? "unknown" : value;
      }
    } else if (name === "bob_deposit_covered") {
      f.bobDepositCovered = value === true;
      this.maybeSignChecked(out, at);
    } else if (name === "bob_approval_in_force") {
      f.bobApprovalInForce = value === true;
      this.maybeSignChecked(out, at);
    } else if (name === "funding_sent") {
      f.nothingFunded = false;
      if (
        !this.s.stopped &&
        this.role === "alice" &&
        !this.s.sent.includes("funded") &&
        this.s.peerKey &&
        value &&
        typeof value.txid === "string" &&
        HEX64_RE.test(value.txid)
      ) {
        this.emit(out, "funded", { txid: value.txid });
        if (this.s.phase === "checked") this.go("funded_sent", at);
      }
    }
    return out;
  }

  finish(phase, at) {
    const out = newOut();
    if (this.s.finished || !DONE_PHASES.includes(phase)) return out;
    if (this.s.peerKey && !this.s.sent.includes("done")) this.emit(out, "done", { phase });
    if (this.cfg.maker && this.takerGuard && this.s.takeKey && this.s.swapId) {
      this.takerGuard.completeSwap(this.s.takeKey, this.s.swapId);
    }
    this.s.finished = true;
    this.go("finished", at);
    this.act(out, "release_board", { swap_id: this.s.swapId });
    return out;
  }

  cancel(code, at) {
    const out = newOut();
    // Local cancellation by this side is NOT a counterparty ghost.
    this.stop(out, `cancelled here (${code})`, at, { cancel: CANCEL_CODES.includes(code) ? code : "other", ghost: false });
    return out;
  }

  tick(at) {
    const out = newOut();
    const s = this.s;
    if (s.stopped || s.finished || !Number.isSafeInteger(at)) return out;
    if (this._checkCommitmentExpired(out, at)) return out;

    const L = this.cfg.limits;
    const limit = {
      taking: L.acceptS,
      await_addresses: L.addressesS,
      bob_setup: L.helperS,
      bob_signing_addresses: L.helperS,
      addresses_sent: L.bundleS,
      alice_setup: L.helperS,
      preparing: L.helperS,
      bundle_wait_tip: L.helperS,
      joining: L.helperS,
      bundle_sent: L.depositWindowS + L.checkedSlackS,
      await_ready: L.depositWindowS,
      bob_signing_checked: L.helperS,
    }[s.phase];
    if (limit !== undefined && at - s.since > limit) {
      const ghost = this.cfg.maker && this._isWaitingOnCounterparty();
      this.stop(out, `time limit in ${s.phase}`, at, { cancel: "timeout", ghost });
    }
    return out;
  }

  helperResult(name, result, at) {
    const out = newOut();
    const s = this.s;
    if (s.stopped || s.finished) return out;
    const r = result && typeof result === "object" ? result : {};
    if (r.failed) {
      if (name === "join_bob") {
        this.emit(out, "refused", {
          code: "join",
          exit: Number.isInteger(r.exit_code) && r.exit_code >= 0 && r.exit_code <= 255 ? r.exit_code : null,
        });
        // Local tool failure / refused join: do not attribute ghost unless bad bundle proved
        this.stop(out, "join refused", at, { ghost: false });
      } else {
        // Genuine local helper failure: never ghost-penalize the counterparty.
        this.stop(out, `helper failed: ${name}`, at, { cancel: "helper", ghost: false });
      }
      return out;
    }
    switch (name) {
      case "wallet_setup_bob":
        return this.onBobWallet(out, r, at);
      case "wallet_setup_alice":
        return this.onAliceWallet(out, r, at);
      case "sign_message":
        return this.onSigned(out, r, at);
      case "prepare_alice":
        return this.onPrepared(out, r, at);
      case "join_bob":
        return this.onJoined(out, r, at);
      default:
        out.notes.push(`ignored: result of ${String(name).slice(0, 30)}`);
        return out;
    }
  }

  // ------------------------------------------------------------------ Wire Receive

  receive(inp) {
    const out = newOut();
    const s = this.s;
    const { from, content, at } = inp;
    if (s.stopped || s.finished || !isHex64(from) || !Number.isSafeInteger(at)) return out;
    const p = parseMessageV2(content);
    if (s.phase === "idle") return out;

    // Maker with no peer yet, or contacted by another taker.
    if (this.cfg.maker && (s.peerKey === null || from !== s.peerKey)) {
      // [LOW-2] Reject self-take silently without emitting decline or accepting.
      if (from === this.cfg.ourKey) return out;
      if (!p.ok || p.msg.type !== "take" || p.msg.taker !== from || p.msg.seq !== 1) return out;
      // [MEDIUM-2 / H-4] Silently drop foreign order_d or invalid-PoW takes without emitting decline
      // or consuming `s.declined` capacity (prevents zero-PoW flood from exhausting MAX_DECLINES).
      const tb = p.msg.body;
      if (tb.order_d !== this.cfg.order.d) return out;
      const powCheck = verifyTakePow(
        {
          order_d: tb.order_d,
          swap: p.msg.swap,
          taker: from,
          chain: tb.chain,
          network: tb.network,
          asset: tb.asset,
          side: tb.side,
          fill_noid_micro: tb.fill_noid_micro,
          quote_units: tb.quote_units,
          pow_nonce: tb.pow_nonce,
        },
        this.cfg.minTakePowBits,
      );
      if (!powCheck.ok) return out;
      return s.peerKey === null
        ? this.onTake(out, from, p.msg, canon(p.msg), at)
        : this.declineOther(out, from, p.msg, "busy");
    }

    if (from !== s.peerKey) return out;
    if (!p.ok) {
      // [LOW-1] Do not kill the current swap with `violation()` unless the malformed message is
      // parseable v2 JSON explicitly addressed to this session's `(swapId, takeKey)`.
      const raw = strictParseJson(content, MAX_CONTENT_CHARS);
      if (
        raw.ok &&
        isPlainObject(raw.value) &&
        raw.value.v === VERSION &&
        raw.value.swap === s.swapId &&
        raw.value.taker === s.takeKey &&
        !/^(ids|keys)$/.test(p.reason)
      ) {
        this.violation(out, `invalid v2 message (${p.reason})`, at);
      }
      return out;
    }
    const m = p.msg;
    if (m.swap !== s.swapId || m.taker !== s.takeKey) return out;
    const c = canon(m);

    if (m.type === "cancel" && m.seq >= s.expected) {
      s.accepted[m.seq] = c;
      // [HIGH-3] Counterparty cancel before checked counts as ghost for Maker's TakerGuard.
      this.stop(out, `the other side cancelled (${m.body.code})`, at, {
        ghost: this.cfg.maker && !s.checkedReached,
      });
      return out;
    }
    if (m.seq < s.expected) {
      if (s.accepted[m.seq] !== c) this.violation(out, `two different messages for step ${m.seq}`, at);
      return out;
    }
    if (m.seq > s.expected) {
      const senderRole = this.role === "alice" ? "bob" : "alice";
      if (!typeAllowedAt(planFor(!this.cfg.maker, senderRole), m.seq, m.type)) {
        out.notes.push(`dropped: ${m.type} is not expected as step ${m.seq}`);
        return out;
      }
      const held = s.pending[m.seq];
      if (held !== undefined) {
        if (held.canon !== c) this.violation(out, `two different messages for step ${m.seq}`, at);
      } else if (Object.keys(s.pending).length >= MAX_PENDING) {
        this.violation(out, "too many messages out of order", at);
      } else if (heldBytes(s.pending) + c.length > MAX_HELD_BYTES) {
        out.notes.push(`dropped: held out-of-order messages cap reached at step ${m.seq}`);
      } else {
        s.pending[m.seq] = { canon: c };
      }
      return out;
    }

    this.acceptMsg(out, m, c, at);
    // [LOW-1] Also check `!s.finished` in the out-of-order drain loop.
    while (!s.stopped && !s.finished && s.pending[s.expected]) {
      const held = s.pending[s.expected];
      delete s.pending[s.expected];
      const hp = parseMessageV2(held.canon);
      if (!hp.ok) continue;
      this.acceptMsg(out, hp.msg, held.canon, at);
    }
    return out;
  }

  acceptMsg(out, m, c, at) {
    const s = this.s;
    const senderMaker = !this.cfg.maker;
    const senderRole = this.role === "alice" ? "bob" : "alice";
    if (!typeAllowedAt(planFor(senderMaker, senderRole), m.seq, m.type)) {
      this.violation(out, `${m.type} is not expected as step ${m.seq}`, at);
      return;
    }
    const handled = this.apply(out, m, at);
    if (handled) {
      s.accepted[m.seq] = c;
      s.expected = m.seq + 1;
    }
  }

  apply(out, m, at) {
    const s = this.s;
    const b = m.body;
    const wrongPhase = () => {
      this.violation(out, `${m.type} arrived in the wrong state (${s.phase})`, at);
      return false;
    };
    switch (m.type) {
      case "accept":
        if (this.cfg.maker || s.phase !== "taking") return wrongPhase();
        return this.onAccept(out, b, at);
      case "decline":
        if (this.cfg.maker || s.phase !== "taking") return wrongPhase();
        this.stop(out, `the maker declined (${b.reason})`, at, { ghost: false });
        return true;
      case "take":
        return wrongPhase();
      case "bob_addresses":
        if (this.role !== "alice" || s.phase !== "await_addresses") return wrongPhase();
        return this.onBobAddresses(out, b, at);
      case "bundle":
        if (this.role !== "bob" || s.phase !== "addresses_sent") return wrongPhase();
        return this.onBundle(out, b, at);
      case "checked":
        if (this.role !== "alice" || s.phase !== "bundle_sent") return wrongPhase();
        return this.onChecked(out, b, at);
      case "refused":
        if (this.role !== "alice" || s.phase !== "bundle_sent") return wrongPhase();
        // [HIGH-3] Counterparty refusal before checked triggers Maker's TakerGuard cooldown.
        this.stop(out, `Bob refused (${b.code}${b.exit === null ? "" : ", exit " + b.exit})`, at, {
          ghost: this.cfg.maker && !s.checkedReached,
        });
        return true;
      case "funded":
        if (
          this.role !== "bob" ||
          !["await_ready", "bob_signing_checked", "checked_sent", "watching"].includes(s.phase)
        ) {
          return wrongPhase();
        }
        // [H-2] Amendment F: once counterparty reports funding, nothingFunded can no longer be true.
        if (s.facts.nothingFunded === true) s.facts.nothingFunded = "unknown";
        out.notes.push(
          "Alice reports her funding (advisory hint only; swap engine verifies on-chain Parano1d finality tip >= h_f + 18)",
        );
        if (s.phase === "checked_sent") this.go("watching", at);
        return true;
      case "done":
        // [HIGH-3] Refuse premature `done` in pre-checked phases so a taker cannot bypass
        // `revoke_unstarted_spends` or `TakerGuard` cooldown.
        if (!DONE_ALLOWED_PHASES.has(s.phase)) return wrongPhase();
        s.peerDone = true;
        out.notes.push(`the other side reports: ${b.phase} (shown only)`);
        if (this.cfg.maker && this.takerGuard && s.takeKey && s.swapId) {
          this.takerGuard.completeSwap(s.takeKey, s.swapId);
        }
        s.finished = true;
        this.act(out, "release_board", { swap_id: s.swapId });
        return true;
      default:
        return wrongPhase();
    }
  }

  // ------------------------------------------------------------------ Maker: Take Handling

  declineOther(out, from, m, reason) {
    const s = this.s;
    const key = `${from}:${m.swap}`;
    if (s.declined.includes(key) || s.declined.length >= MAX_DECLINES) return out;
    s.declined.push(key);
    const content = serializeMessageV2({
      swap: m.swap,
      taker: from,
      seq: 1,
      type: "decline",
      body: { reason },
    });
    out.send.push({ to: from, type: "decline", seq: 1, content });
    return out;
  }

  onTake(out, from, m, c, at) {
    const s = this.s;
    const b = m.body;
    const order = this.cfg.order;
    const refuse = (reason) => this.declineOther(out, from, m, reason);

    // [LOW-2] Never accept a self-take from our own pubkey.
    if (from === this.cfg.ourKey) return out;

    // [MEDIUM-2 / H-4] Defensive silent drop on foreign order_d or bad PoW.
    if (b.order_d !== order.d) return out;
    const powRes = verifyTakePow(
      {
        order_d: b.order_d,
        swap: m.swap,
        taker: from,
        chain: b.chain,
        network: b.network,
        asset: b.asset,
        side: b.side,
        fill_noid_micro: b.fill_noid_micro,
        quote_units: b.quote_units,
        pow_nonce: b.pow_nonce,
      },
      this.cfg.minTakePowBits,
    );
    if (!powRes.ok) return out;

    if (!s.offerOpen) return refuse("closed");
    if (
      b.chain !== order.chain ||
      b.network !== order.network ||
      b.asset !== order.asset ||
      b.side !== order.side
    ) {
      return refuse("version");
    }

    if (this.takerGuard) {
      const g = this.takerGuard.canAccept(from, at);
      if (!g.ok) return refuse(g.reason);
    }

    if (typeof this.cfg.isPriceFresh === "function") {
      let fresh = false;
      try {
        fresh = this.cfg.isPriceFresh(order, at) === true;
      } catch {
        fresh = false;
      }
      if (!fresh) return refuse("stale_price");
    }

    const pf = checkPartialFill(order, b.fill_noid_micro, b.quote_units, this.spec);
    if (!pf.ok) return refuse("bad_amount");

    if (order.side === "buy-noid" && this.buyCaps) {
      // [C-6] Reject reused swapId immediately before accepting or consuming a TakerGuard slot.
      if (this.buyCaps.hasSwapId(m.swap)) return refuse("cap_exceeded");
      const cap = this.buyCaps.check(pf.fillNoidMicro, at);
      if (!cap.ok) return refuse("cap_exceeded");
    }

    if (this.takerGuard) {
      const beg = this.takerGuard.beginSwap(from, m.swap, at);
      if (!beg.ok) return refuse(beg.reason);
    }
    if (order.side === "buy-noid" && this.buyCaps) {
      const rec = this.buyCaps.record(m.swap, pf.fillNoidMicro, at);
      if (!rec.ok) {
        if (this.takerGuard) this.takerGuard.completeSwap(from, m.swap);
        return refuse("cap_exceeded");
      }
    }

    s.swapId = m.swap;
    s.takeKey = from;
    s.peerKey = from;
    s.fillNoidMicro = pf.fillNoidMicro.toString();
    s.lockedQuoteUnits = pf.quoteUnits.toString();
    s.validUntilTs = at + this.cfg.acceptValidS;
    s.accepted[1] = c;
    s.expected = 2;
    s.offerOpen = false;

    this.emit(out, "accept", {
      locked_quote_units: s.lockedQuoteUnits,
      valid_until_ts: s.validUntilTs,
      maker_noid: this.cfg.makerNoid,
      maker_counter_addr: this.cfg.makerCounterAddr,
    });

    const startArgs = {
      role: this.role,
      swap_id: s.swapId,
      order_d: s.orderD,
      take_key: s.takeKey,
      chain: order.chain,
      network: order.network,
      asset: order.asset,
      fill_noid_micro: s.fillNoidMicro,
      locked_quote_units: s.lockedQuoteUnits,
    };
    if (this.cfg.sessionsDir) {
      startArgs.session_dir = safeSessionDir(this.cfg.sessionsDir, s.swapId);
    }
    this.act(out, "start_run_folder", startArgs);
    this.act(out, "republish_offer_taken", {
      order_d: s.orderD,
      full_fill: pf.fillNoidMicro === order.noid_micro,
      fill_noid_micro: s.fillNoidMicro,
      remaining_noid_micro: (order.noid_micro - pf.fillNoidMicro).toString(),
    });
    this.afterAccept(out, at);
    return out;
  }

  // ------------------------------------------------------------------ Taker: Accept Handling

  onAccept(out, b, at) {
    const s = this.s;
    const order = this.cfg.order;

    if (b.locked_quote_units !== s.lockedQuoteUnits) {
      this.stop(out, "maker locked_quote_units disagrees with requested pro-rata quote", at, { cancel: "bad_message" });
      return true;
    }
    if (b.valid_until_ts <= at) {
      this.stop(out, "maker accept valid_until_ts is already expired", at, { cancel: "timeout" });
      return true;
    }
    if (b.valid_until_ts > at + MAX_ACCEPT_VALID_S + ACCEPT_CLOCK_SKEW_S) {
      this.stop(out, "maker accept valid_until_ts exceeds maximum commitment window", at, { cancel: "bad_message" });
      return true;
    }
    const mCounterChk = validateQuoteAddress(
      order.chain,
      order.network,
      order.asset,
      b.maker_counter_addr,
      this.specOpts,
    );
    if (!mCounterChk.ok) {
      this.stop(out, `maker_counter_addr is invalid: ${mCounterChk.why}`, at, { cancel: "bad_addresses" });
      return true;
    }
    if (order.maker_noid && b.maker_noid !== order.maker_noid) {
      this.stop(out, "accept maker_noid does not match order maker_noid", at, { cancel: "bad_addresses" });
      return true;
    }
    if (order.maker_quote_addr && !eqCounterAddr(order.chain, b.maker_counter_addr, order.maker_quote_addr)) {
      this.stop(out, "accept maker_counter_addr does not match order maker_quote_addr", at, { cancel: "bad_addresses" });
      return true;
    }

    s.validUntilTs = b.valid_until_ts;
    s.maker = { noid: b.maker_noid, counterAddr: b.maker_counter_addr };

    const startArgs = {
      role: this.role,
      swap_id: s.swapId,
      order_d: s.orderD,
      take_key: s.takeKey,
      chain: order.chain,
      network: order.network,
      asset: order.asset,
      fill_noid_micro: s.fillNoidMicro,
      locked_quote_units: s.lockedQuoteUnits,
    };
    if (this.cfg.sessionsDir) {
      startArgs.session_dir = safeSessionDir(this.cfg.sessionsDir, s.swapId);
    }
    this.act(out, "start_run_folder", startArgs);
    this.afterAccept(out, at);
    return true;
  }

  afterAccept(out, at) {
    const order = this.cfg.order;
    if (this.role === "bob") {
      this.go("bob_setup", at);
      this.act(out, "wallet_setup", {
        role: "bob",
        chain: order.chain,
        network: order.network,
        asset: order.asset,
        swap_id: this.s.swapId,
      });
    } else {
      this.go("await_addresses", at);
    }
  }

  // ------------------------------------------------------------------ Bob Steps (NOID buyer)

  ignoreResult(out, name) {
    out.notes.push(`ignored: result of ${name} in state ${this.s.phase}`);
    return out;
  }

  _signingContextBase() {
    const s = this.s;
    const order = this.cfg.order;
    return {
      order_d: s.orderD,
      swap: s.swapId,
      maker: order.pubkey,
      taker: s.takeKey,
      side: order.side,
      chain: order.chain,
      network: order.network,
      asset: order.asset,
      target: this.signingTarget,
      fill_noid_micro: s.fillNoidMicro,
      locked_quote_units: s.lockedQuoteUnits,
    };
  }

  onBobWallet(out, r, at) {
    const s = this.s;
    const order = this.cfg.order;
    if (this.role !== "bob" || s.phase !== "bob_setup") return this.ignoreResult(out, "wallet_setup_bob");
    if (this._checkCommitmentExpired(out, at)) return out;

    const counterAddr = r.bob_counter_addr;
    const addrChk = validateQuoteAddress(order.chain, order.network, order.asset, counterAddr, this.specOpts);
    if (!addrChk.ok) {
      this.stop(out, `Bob's wallet address is invalid: ${addrChk.why}`, at, { cancel: "helper", ghost: false });
      return out;
    }

    let bobBtcPubkey = null;
    if (order.chain === "btc") {
      const rawPk = r.bob_btc_pubkey || (BTC_PUBKEY_LOWER_RE.test(counterAddr) ? counterAddr : null);
      const pkChk = validateBtcPubkey(rawPk);
      if (!pkChk.ok) {
        this.stop(out, "Bob's Bitcoin compressed pubkey is missing or invalid", at, { cancel: "helper", ghost: false });
        return out;
      }
      if (BTC_PUBKEY_LOWER_RE.test(counterAddr) && counterAddr !== pkChk.hex) {
        this.stop(out, "Bob's Bitcoin pubkey disagrees with counter address", at, { cancel: "helper", ghost: false });
        return out;
      }
      bobBtcPubkey = pkChk.hex;
    }

    if (!this.cfg.maker && s.maker && eqCounterAddr(order.chain, counterAddr, s.maker.counterAddr)) {
      this.stop(out, "Bob's counter address equals Maker's counter address", at, { cancel: "bad_addresses", ghost: false });
      return out;
    }
    if (!this.cfg.maker && s.maker && this.cfg.own.bobNoid === s.maker.noid) {
      this.stop(out, "Bob's NOID address equals Maker's NOID address", at, { cancel: "bad_addresses", ghost: false });
      return out;
    }

    s.bob = { noid: this.cfg.own.bobNoid, counterAddr, btcPubkey: bobBtcPubkey };
    this.go("bob_signing_addresses", at);
    this.act(out, "sign_message", this._bobSignArgs("addresses"));
    return out;
  }

  /** The sign_message arguments of Bob's two signatures ("addresses", "checked"), from the state alone. */
  _bobSignArgs(purpose) {
    const s = this.s;
    const extra =
      purpose === "addresses"
        ? { bob_noid: s.bob.noid, bob_counter_addr: s.bob.counterAddr }
        : { bob_counter_addr: s.bob.counterAddr, digest: s.bundle.digest };
    return {
      purpose,
      chain: this.cfg.order.chain,
      text: signingTextV2(purpose, {
        ...this._signingContextBase(),
        ...extra,
        ...(s.bob.btcPubkey ? { bob_btc_pubkey: s.bob.btcPubkey } : {}),
      }),
    };
  }

  /**
   * The local step Bob's current phase waits for, as the action that asked for it. A restart loses the helper that was running, and the machine never asks
   * twice: the caller runs it again from this. Harmless to repeat: every helper result and fact is checked against the phase. Bob only; [] otherwise.
   */
  pendingLocalActions() {
    const out = newOut();
    const s = this.s;
    if (s.stopped || s.finished || this.role !== "bob") return out.actions;
    const order = this.cfg.order;
    switch (s.phase) {
      case "bob_setup":
        this.act(out, "wallet_setup", { role: "bob", chain: order.chain, network: order.network, asset: order.asset, swap_id: s.swapId });
        break;
      case "bob_signing_addresses":
        this.act(out, "sign_message", this._bobSignArgs("addresses"));
        break;
      case "bundle_wait_tip":
        this.act(out, "read_tip", { swap_id: s.swapId });
        break;
      case "joining":
        this.act(out, "join_bob", { swap_id: s.swapId });
        break;
      case "bob_signing_checked":
        this.act(out, "sign_message", this._bobSignArgs("checked"));
        break;
      default:
        break;
    }
    return out.actions;
  }

  onSigned(out, r, at) {
    const s = this.s;
    const order = this.cfg.order;
    if (!sigSyntaxOk(order.chain, r.signature)) {
      if (["bob_signing_addresses", "bob_signing_checked"].includes(s.phase)) {
        this.stop(out, "the signature from the helper is not valid for this chain", at, { cancel: "helper", ghost: false });
      }
      return out;
    }
    if (s.phase === "bob_signing_addresses" && r.purpose === "addresses") {
      if (this._checkCommitmentExpired(out, at)) return out;
      const body = {
        bob_noid: s.bob.noid,
        bob_counter_addr: s.bob.counterAddr,
        sig: r.signature,
      };
      if (s.bob.btcPubkey) body.bob_btc_pubkey = s.bob.btcPubkey;
      this.emit(out, "bob_addresses", body);
      this.go("addresses_sent", at);
      return out;
    }
    if (s.phase === "bob_signing_checked" && r.purpose === "checked") {
      if (this._checkCommitmentExpired(out, at)) return out;
      const f = s.facts;
      if (!(f.bobDepositCovered && f.bobApprovalInForce)) {
        this.go("await_ready", at);
        return out;
      }
      this.emit(out, "checked", { digest: s.bundle.digest, sig: r.signature });
      s.checkedReached = true;
      // [H-2] Amendment F: once Bob emits `checked`, Alice may broadcast funding at any moment.
      if (s.facts.nothingFunded === true) s.facts.nothingFunded = "unknown";
      this.go("checked_sent", at);
      return out;
    }
    return this.ignoreResult(out, "sign_message");
  }

  /**
   * [HIGH-4 / M-1] Shared fail-closed validator for canonical `swap-cli` public bundles:
   * - Common: non-zero 64-hex `hashlock`
   * - ETH / ERC-20 (`SwapPublic`): `params.{h_create, alice_noid, bob_noid, amount_micronoid, eth: { chain_id, alice_receiver, bob_sender, contract, amount_wei, [asset, token] }}`
   * - SOL (`SolSwapPublic`): flat `{ hashlock, h_create, alice_noid, bob_noid, amount_micronoid, sol: { profile, program_id, alice_receiver, bob_sender, amount_units, asset, mint } }`
   * - BTC (`BtcSwapPublic`): flat `{ hashlock, profile, network, h_create, alice_noid, bob_noid, amount_micronoid, alice_btc_pubkey, bob_btc_pubkey, sats }`
   * Every critical field is REQUIRED — omitted or colliding fields ALWAYS fail closed.
   */
  _validateBundleTerms(bundle, { expectAliceWallet = false } = {}) {
    const s = this.s;
    const order = this.cfg.order;
    const fail = (code, reason) => ({ ok: false, code, reason });

    if (!isPlainObject(bundle)) return fail("bundle", "the bundle is not a JSON object");
    if (!isValidNonZeroHashlock(bundle.hashlock)) {
      return fail("bundle", "bundle hashlock is missing, malformed, or all-zero");
    }

    const wantNoid = BigInt(s.fillNoidMicro);
    const wantQuote = BigInt(s.lockedQuoteUnits);
    let hc;

    if (isEvm(order.chain)) {
      const params = bundle.params;
      if (!isPlainObject(params)) return fail("bundle", "ETH bundle missing params object");
      hc = params.h_create;
      if (!Number.isSafeInteger(hc) || hc < 0 || params.bob_noid !== s.bob.noid) {
        return fail("bundle", "ETH bundle missing valid h_create or bob_noid mismatch");
      }
      if (!validateNoidAddress(params.alice_noid).ok || params.alice_noid === s.bob.noid) {
        return fail("bundle", "ETH bundle alice_noid missing, invalid, or collides with bob_noid");
      }
      if (expectAliceWallet && s.aliceWallet && params.alice_noid !== s.aliceWallet.noid) {
        return fail("terms", "ETH bundle alice_noid does not match Alice's swap wallet");
      }
      const amtNoid = parseBundlePositiveUint(params.amount_micronoid, MAX_U64);
      if (amtNoid === null || amtNoid !== wantNoid) {
        return fail("terms", "ETH bundle amount_micronoid missing or mismatched");
      }
      const eth = params.eth;
      if (!isPlainObject(eth)) return fail("bundle", "ETH bundle missing params.eth");
      const ids = EVM_CHAIN_IDS[order.chain];
      const expectedChainId = ids && Object.prototype.hasOwnProperty.call(ids, order.network) ? ids[order.network] : null;
      if (!Number.isSafeInteger(eth.chain_id) || eth.chain_id !== expectedChainId) {
        return fail("terms", "ETH bundle eth.chain_id missing or mismatched");
      }
      if (typeof eth.bob_sender !== "string" || !eqCounterAddr("eth", eth.bob_sender, s.bob.counterAddr)) {
        return fail("bundle", "ETH bundle eth.bob_sender missing or mismatched");
      }
      const aliceEthChk = validateQuoteAddress(order.chain, order.network, order.asset, eth.alice_receiver, this.specOpts);
      if (
        !aliceEthChk.ok ||
        eqCounterAddr("eth", eth.alice_receiver, s.bob.counterAddr) ||
        eqCounterAddr("eth", eth.alice_receiver, this.spec.pinnedContract) ||
        (this.spec.assetSpec.tokenAddress && eqCounterAddr("eth", eth.alice_receiver, this.spec.assetSpec.tokenAddress))
      ) {
        return fail("bundle", "ETH bundle eth.alice_receiver missing, invalid, or collides");
      }
      if (expectAliceWallet && s.aliceWallet && !eqCounterAddr("eth", eth.alice_receiver, s.aliceWallet.counterAddr)) {
        return fail("terms", "ETH bundle eth.alice_receiver does not match Alice's swap wallet");
      }
      if (typeof eth.contract !== "string" || !eqCounterAddr("eth", eth.contract, this.spec.pinnedContract)) {
        return fail("terms", "ETH bundle eth.contract missing or does not match pinned HTLC contract");
      }
      // swap-cli uses `eth.amount_wei` for BOTH native ETH (18 dec) and ERC-20 USDT/USDC (6 dec)!
      const amtQuote = parseBundlePositiveUint(eth.amount_wei, MAX_U128);
      if (amtQuote === null || amtQuote !== wantQuote) {
        return fail("terms", "ETH bundle eth.amount_wei missing or does not match locked_quote_units");
      }
      if (order.asset === "USDT" || order.asset === "USDC") {
        if (typeof eth.asset !== "string" || eth.asset.toLowerCase() !== order.asset.toLowerCase()) {
          return fail("terms", "ERC-20 bundle eth.asset missing or mismatched");
        }
        if (typeof eth.token !== "string" || !eqCounterAddr("eth", eth.token, this.spec.assetSpec.tokenAddress)) {
          return fail("terms", "ERC-20 bundle eth.token missing or does not match pinned ERC-20 token");
        }
      } else {
        if (eth.asset !== undefined && (typeof eth.asset !== "string" || eth.asset.toLowerCase() !== "eth")) {
          return fail("terms", "native ETH bundle carries non-ETH eth.asset");
        }
        if (eth.token !== undefined && eth.token !== null) {
          return fail("terms", "native ETH bundle must not carry eth.token");
        }
      }
    } else if (order.chain === "sol") {
      hc = bundle.h_create;
      if (!Number.isSafeInteger(hc) || hc < 0 || bundle.bob_noid !== s.bob.noid) {
        return fail("bundle", "Solana bundle missing valid h_create or bob_noid mismatch");
      }
      if (!validateNoidAddress(bundle.alice_noid).ok || bundle.alice_noid === s.bob.noid) {
        return fail("bundle", "Solana bundle alice_noid missing, invalid, or collides with bob_noid");
      }
      if (expectAliceWallet && s.aliceWallet && bundle.alice_noid !== s.aliceWallet.noid) {
        return fail("terms", "Solana bundle alice_noid does not match Alice's swap wallet");
      }
      const amtNoid = parseBundlePositiveUint(bundle.amount_micronoid, MAX_U64);
      if (amtNoid === null || amtNoid !== wantNoid) {
        return fail("terms", "Solana bundle amount_micronoid missing or mismatched");
      }
      const sol = bundle.sol;
      if (!isPlainObject(sol)) return fail("bundle", "Solana bundle missing sol object");
      if (typeof sol.profile !== "string" || sol.profile !== this.spec.netSpec.profile) {
        return fail("terms", "Solana bundle sol.profile missing or mismatched");
      }
      if (typeof sol.bob_sender !== "string" || sol.bob_sender !== s.bob.counterAddr) {
        return fail("bundle", "Solana bundle sol.bob_sender missing or mismatched");
      }
      const expectedMint = order.asset === "SOL" ? solInv.NATIVE_SOL_MINT_B58 : this.spec.assetSpec.mint;
      const aliceSolChk = validateQuoteAddress("sol", order.network, order.asset, sol.alice_receiver, this.specOpts);
      if (
        !aliceSolChk.ok ||
        sol.alice_receiver === s.bob.counterAddr ||
        sol.alice_receiver === this.spec.pinnedProgram ||
        sol.alice_receiver === expectedMint
      ) {
        return fail("bundle", "Solana bundle sol.alice_receiver missing, invalid, or collides");
      }
      if (expectAliceWallet && s.aliceWallet && sol.alice_receiver !== s.aliceWallet.counterAddr) {
        return fail("terms", "Solana bundle sol.alice_receiver does not match Alice's swap wallet");
      }
      if (typeof sol.program_id !== "string" || sol.program_id !== this.spec.pinnedProgram) {
        return fail("terms", "Solana bundle sol.program_id missing or does not match pinned program");
      }
      const amtUnits = parseBundlePositiveUint(sol.amount_units, MAX_U64);
      if (amtUnits === null || amtUnits !== wantQuote) {
        return fail("terms", "Solana bundle sol.amount_units missing or does not match locked_quote_units");
      }
      if (typeof sol.asset !== "string" || sol.asset.toLowerCase() !== order.asset.toLowerCase()) {
        return fail("terms", "Solana bundle sol.asset missing or mismatched");
      }
      if (typeof sol.mint !== "string" || sol.mint !== expectedMint) {
        return fail("terms", "Solana bundle sol.mint missing or does not match pinned mint");
      }
    } else if (order.chain === "btc") {
      hc = bundle.h_create;
      if (!Number.isSafeInteger(hc) || hc < 0 || bundle.bob_noid !== s.bob.noid) {
        return fail("bundle", "Bitcoin bundle missing valid h_create or bob_noid mismatch");
      }
      if (typeof bundle.profile !== "string" || bundle.profile !== this.spec.netSpec.profile) {
        return fail("terms", "Bitcoin bundle profile missing or mismatched");
      }
      if (!validateNoidAddress(bundle.alice_noid).ok || bundle.alice_noid === s.bob.noid) {
        return fail("bundle", "Bitcoin bundle alice_noid missing, invalid, or collides with bob_noid");
      }
      if (expectAliceWallet && s.aliceWallet && bundle.alice_noid !== s.aliceWallet.noid) {
        return fail("terms", "Bitcoin bundle alice_noid does not match Alice's swap wallet");
      }
      const amtNoid = parseBundlePositiveUint(bundle.amount_micronoid, MAX_U64);
      if (amtNoid === null || amtNoid !== wantNoid) {
        return fail("terms", "Bitcoin bundle amount_micronoid missing or mismatched");
      }
      if (typeof bundle.bob_btc_pubkey !== "string" || bundle.bob_btc_pubkey !== s.bob.btcPubkey) {
        return fail("bundle", "Bitcoin bundle bob_btc_pubkey missing or mismatched");
      }
      const alicePkChk = validateBtcPubkey(bundle.alice_btc_pubkey);
      if (
        !alicePkChk.ok ||
        alicePkChk.hex === s.bob.btcPubkey ||
        (BTC_PUBKEY_LOWER_RE.test(s.bob.counterAddr) && alicePkChk.hex === s.bob.counterAddr)
      ) {
        return fail("bundle", "Bitcoin bundle alice_btc_pubkey missing, invalid, or collides with bob_btc_pubkey");
      }
      if (expectAliceWallet && s.aliceWallet && s.aliceWallet.btcPubkey && alicePkChk.hex !== s.aliceWallet.btcPubkey) {
        return fail("terms", "Bitcoin bundle alice_btc_pubkey does not match Alice's swap wallet");
      }
      const amtSats = parseBundlePositiveUint(bundle.sats, MAX_U64);
      if (amtSats === null || amtSats !== wantQuote) {
        return fail("terms", "Bitcoin bundle sats missing or does not match locked_quote_units");
      }
      if (typeof bundle.network !== "string" || bundle.network !== order.network) {
        return fail("terms", "Bitcoin bundle network missing or mismatched");
      }
    } else {
      return fail("bundle", "unsupported chain");
    }

    return { ok: true, hCreate: hc };
  }

  onBundle(out, b, at) {
    const s = this.s;
    if (this._checkCommitmentExpired(out, at)) return true;

    const refuseBundle = (code, reason) => {
      this.emit(out, "refused", { code, exit: null });
      // [HIGH-3] Maker-Bob refusing Taker-Alice's malformed/tampered bundle records a ghost.
      this.stop(out, reason, at, { ghost: this.cfg.maker && !s.checkedReached });
      return true;
    };

    const parsed = strictParseJson(b.bundle, MAX_BUNDLE_CHARS);
    if (!parsed.ok || !isPlainObject(parsed.value)) {
      return refuseBundle("bundle", "the bundle is not valid strict JSON");
    }
    const check = this._validateBundleTerms(parsed.value, { expectAliceWallet: false });
    if (!check.ok) return refuseBundle(check.code, check.reason);

    s.bundle = { text: b.bundle, digest: b.digest, hCreate: check.hCreate };
    this.go("bundle_wait_tip", at);
    if (s.facts.tip === null) this.act(out, "read_tip", { swap_id: s.swapId });
    else this.bundleCheck(out, at);
    return true;
  }

  bundleCheck(out, at) {
    const s = this.s;
    if (this._checkCommitmentExpired(out, at)) return;
    const tip = s.facts.tip;
    const hc = s.bundle.hCreate;
    if (hc < tip - this.cfg.hcBehind || hc > tip + this.cfg.hcLeadMax) {
      this.emit(out, "refused", { code: "h_create", exit: null });
      this.stop(out, `h_create ${hc} is outside the accepted range around tip ${tip}`, at, {
        ghost: this.cfg.maker && !s.checkedReached,
      });
      return;
    }
    if (!s.written) {
      s.written = true;
      this.act(out, "write_bundle_file", { swap_id: s.swapId, text: s.bundle.text, once: true });
    }
    this.go("joining", at);
    this.act(out, "join_bob", { swap_id: s.swapId });
  }

  onJoined(out, r, at) {
    const s = this.s;
    if (this.role !== "bob" || s.phase !== "joining") return this.ignoreResult(out, "join_bob");
    if (r.exit_code !== 0 || typeof r.digest !== "string" || !HEX64_RE.test(r.digest)) {
      this.emit(out, "refused", {
        code: "join",
        exit: Number.isInteger(r.exit_code) && r.exit_code >= 0 && r.exit_code <= 255 ? r.exit_code : null,
      });
      this.stop(out, "join refused", at, { ghost: this.cfg.maker && !s.checkedReached });
      return out;
    }
    if (r.digest !== s.bundle.digest) {
      this.emit(out, "refused", { code: "digest", exit: null });
      this.stop(out, "join digest differs from bundle message digest", at, {
        ghost: this.cfg.maker && !s.checkedReached,
      });
      return out;
    }
    this.go("await_ready", at);
    this.maybeSignChecked(out, at);
    return out;
  }

  maybeSignChecked(out, at) {
    const s = this.s;
    if (s.stopped || s.phase !== "await_ready") return;
    if (this._checkCommitmentExpired(out, at)) return;
    if (!(s.facts.bobDepositCovered && s.facts.bobApprovalInForce)) return;
    this.go("bob_signing_checked", at);
    this.act(out, "sign_message", this._bobSignArgs("checked"));
  }

  // ------------------------------------------------------------------ Alice Steps (NOID seller)

  onBobAddresses(out, b, at) {
    const s = this.s;
    const order = this.cfg.order;
    const own = this.cfg.own;
    if (this._checkCommitmentExpired(out, at)) return true;

    const refuse = (why) => {
      this.stop(out, why, at, { cancel: "bad_addresses", ghost: this.cfg.maker && !s.checkedReached });
      return true;
    };

    if (order.chain !== "btc" && b.bob_btc_pubkey !== undefined) {
      return refuse("bob_btc_pubkey is only allowed on chain btc");
    }

    const counterChk = validateQuoteAddress(
      order.chain,
      order.network,
      order.asset,
      b.bob_counter_addr,
      this.specOpts,
    );
    if (!counterChk.ok) return refuse(`Bob's counter address is invalid: ${counterChk.why}`);

    let bobBtcPubkey = null;
    if (order.chain === "btc") {
      const candidate =
        b.bob_btc_pubkey || (BTC_PUBKEY_LOWER_RE.test(b.bob_counter_addr) ? b.bob_counter_addr : null);
      const pkChk = validateBtcPubkey(candidate);
      if (!pkChk.ok) return refuse("Bob's Bitcoin compressed pubkey is missing or invalid");
      if (BTC_PUBKEY_LOWER_RE.test(b.bob_counter_addr) && b.bob_counter_addr !== pkChk.hex) {
        return refuse("Bob's bob_btc_pubkey disagrees with bob_counter_addr");
      }
      bobBtcPubkey = pkChk.hex;
      // [LOW-1] Reject BTC pubkey collision with Alice's own payout compressed pubkey.
      if (BTC_PUBKEY_LOWER_RE.test(own.counterPayout) && bobBtcPubkey === own.counterPayout) {
        return refuse("Bob's Bitcoin pubkey equals Alice's payout pubkey");
      }
    }

    if (b.bob_noid === own.noidPayout) return refuse("Bob's NOID address equals Alice's payout address");
    if (eqCounterAddr(order.chain, b.bob_counter_addr, own.counterPayout)) {
      return refuse("Bob's counter address equals Alice's payout address");
    }
    if (this.spec.pinnedContract && eqCounterAddr("eth", b.bob_counter_addr, this.spec.pinnedContract)) {
      return refuse("Bob's address equals the pinned HTLC contract");
    }
    if (this.spec.pinnedProgram && b.bob_counter_addr === this.spec.pinnedProgram) {
      return refuse("Bob's address equals the pinned Solana program");
    }

    const text = signingTextV2("addresses", {
      ...this._signingContextBase(),
      bob_noid: b.bob_noid,
      bob_counter_addr: b.bob_counter_addr,
      ...(bobBtcPubkey ? { bob_btc_pubkey: bobBtcPubkey } : {}),
    });
    const sigOk = verifyCounterpartySig({
      chain: order.chain,
      text,
      sig: b.sig,
      address: b.bob_counter_addr,
      btcPubkey: bobBtcPubkey,
      ethVerify: this.cfg.ethVerify,
    });
    if (!sigOk) return refuse("the signature on Bob's addresses is not valid");

    s.bob = { noid: b.bob_noid, counterAddr: b.bob_counter_addr, btcPubkey: bobBtcPubkey };
    this.go("alice_setup", at);
    this.act(out, "wallet_setup", {
      role: "alice",
      chain: order.chain,
      network: order.network,
      asset: order.asset,
      swap_id: s.swapId,
    });
    return true;
  }

  onAliceWallet(out, r, at) {
    const s = this.s;
    const order = this.cfg.order;
    if (this.role !== "alice" || s.phase !== "alice_setup") return this.ignoreResult(out, "wallet_setup_alice");
    if (this._checkCommitmentExpired(out, at)) return out;

    if (!validateNoidAddress(r.alice_noid).ok) {
      this.stop(out, "Alice's NOID wallet address is invalid", at, { cancel: "helper", ghost: false });
      return out;
    }
    const addrChk = validateQuoteAddress(
      order.chain,
      order.network,
      order.asset,
      r.alice_counter_addr,
      this.specOpts,
    );
    if (!addrChk.ok) {
      this.stop(out, `Alice's counter wallet address is invalid: ${addrChk.why}`, at, { cancel: "helper", ghost: false });
      return out;
    }
    if (s.bob.noid === r.alice_noid || eqCounterAddr(order.chain, s.bob.counterAddr, r.alice_counter_addr)) {
      this.stop(out, "Bob's address equals Alice's own swap address", at, { cancel: "bad_addresses", ghost: false });
      return out;
    }
    let aliceBtcPubkey = null;
    if (order.chain === "btc") {
      // [LOW-1] Check collision against both explicit r.alice_btc_pubkey AND r.alice_counter_addr when compressed pubkey.
      const candidatePk =
        r.alice_btc_pubkey !== undefined
          ? r.alice_btc_pubkey
          : BTC_PUBKEY_LOWER_RE.test(r.alice_counter_addr)
            ? r.alice_counter_addr
            : null;
      if (candidatePk !== null) {
        const pkChk = validateBtcPubkey(candidatePk);
        if (!pkChk.ok || pkChk.hex === s.bob.btcPubkey) {
          this.stop(out, "Alice's Bitcoin pubkey is invalid or collides with Bob's", at, {
            cancel: "bad_addresses",
            ghost: false,
          });
          return out;
        }
        aliceBtcPubkey = pkChk.hex;
      }
    }

    s.aliceWallet = { noid: r.alice_noid, counterAddr: r.alice_counter_addr, btcPubkey: aliceBtcPubkey };
    this.go("preparing", at);
    const prepArgs = {
      swap_id: s.swapId,
      chain: order.chain,
      network: order.network,
      asset: order.asset,
      fill_noid_micro: s.fillNoidMicro,
      locked_quote_units: s.lockedQuoteUnits,
      alice_noid: s.aliceWallet.noid,
      alice_counter_addr: s.aliceWallet.counterAddr,
      bob_noid: s.bob.noid,
      bob_counter_addr: s.bob.counterAddr,
    };
    if (s.aliceWallet.btcPubkey) prepArgs.alice_btc_pubkey = s.aliceWallet.btcPubkey;
    if (s.bob.btcPubkey) prepArgs.bob_btc_pubkey = s.bob.btcPubkey;
    this.act(out, "prepare_alice", prepArgs);
    return out;
  }

  onPrepared(out, r, at) {
    const s = this.s;
    if (this.role !== "alice" || s.phase !== "preparing") return this.ignoreResult(out, "prepare_alice");
    if (this._checkCommitmentExpired(out, at)) return out;
    if (
      typeof r.bundle_text !== "string" ||
      r.bundle_text.length < 2 ||
      r.bundle_text.length > MAX_BUNDLE_CHARS ||
      typeof r.digest !== "string" ||
      !HEX64_RE.test(r.digest)
    ) {
      this.stop(out, "the prepared bundle is not usable", at, { cancel: "helper", ghost: false });
      return out;
    }
    if (s.sent.includes("bundle")) {
      this.stop(out, "a second bundle is never sent (no prepare again)", at, { cancel: "other", ghost: false });
      return out;
    }
    // [M-1] Strictly parse prepared bundle, block any secret/key fields from leaking over Nostr,
    // and verify critical swap terms match session state before emitting `bundle`.
    const parsed = strictParseJson(r.bundle_text, MAX_BUNDLE_CHARS);
    if (!parsed.ok || !isPlainObject(parsed.value)) {
      this.stop(out, "the prepared bundle is not valid strict JSON", at, { cancel: "helper", ghost: false });
      return out;
    }
    const secretKey = findForbiddenSecretKey(parsed.value);
    if (secretKey !== null) {
      this.stop(out, `prepared bundle contains forbidden secret/key field "${secretKey}"`, at, {
        cancel: "helper",
        ghost: false,
      });
      return out;
    }
    const check = this._validateBundleTerms(parsed.value, { expectAliceWallet: true });
    if (!check.ok) {
      this.stop(out, `prepared bundle failed validation: ${check.reason}`, at, { cancel: "helper", ghost: false });
      return out;
    }
    s.bundle = { text: r.bundle_text, digest: r.digest, hCreate: check.hCreate };
    this.emit(out, "bundle", { bundle: r.bundle_text, digest: r.digest });
    this.go("bundle_sent", at);
    return out;
  }

  onChecked(out, b, at) {
    const s = this.s;
    const order = this.cfg.order;
    if (this._checkCommitmentExpired(out, at)) return true;

    const refuse = (why, code) => {
      this.stop(out, why, at, { cancel: code, ghost: this.cfg.maker && !s.checkedReached });
      return true;
    };

    const text = signingTextV2("checked", {
      ...this._signingContextBase(),
      bob_counter_addr: s.bob.counterAddr,
      digest: b.digest,
      ...(s.bob.btcPubkey ? { bob_btc_pubkey: s.bob.btcPubkey } : {}),
    });
    const sigOk = verifyCounterpartySig({
      chain: order.chain,
      text,
      sig: b.sig,
      address: s.bob.counterAddr,
      btcPubkey: s.bob.btcPubkey,
      ethVerify: this.cfg.ethVerify,
    });
    if (!sigOk) return refuse("the signature on Bob's checked answer is not valid", "bad_message");
    if (b.digest !== s.bundle.digest) return refuse("Bob's digest differs from the bundle that was sent", "digest");

    s.checkedReached = true;
    // [H-2] Amendment F: once Alice receives valid `checked`, funding may start at any moment.
    if (s.facts.nothingFunded === true) s.facts.nothingFunded = "unknown";
    this.go("checked", at);
    const checkArgs = {
      swap_id: s.swapId,
      order_d: s.orderD,
      chain: order.chain,
      network: order.network,
      asset: order.asset,
      fill_noid_micro: s.fillNoidMicro,
      locked_quote_units: s.lockedQuoteUnits,
      digest: b.digest,
      peer_key: s.peerKey,
      bob_counter_addr: s.bob.counterAddr,
    };
    if (s.bob.btcPubkey) checkArgs.bob_btc_pubkey = s.bob.btcPubkey;
    this.act(out, "record_handover_check", checkArgs);
    return true;
  }
}

module.exports = {
  // Protocol constants & enums
  VERSION,
  RUMOR_KIND,
  SIGNING_DOMAIN_PREFIX,
  TAKE_POW_DOMAIN,
  BTC_SIGNING_TARGET,
  MAX_CONTENT_CHARS,
  MAX_BUNDLE_CHARS,
  MAX_PENDING,
  MAX_HELD_BYTES,
  MAX_SEQ,
  MAX_DECLINES,
  MIN_TAKE_POW_BITS,
  MIN_CONFIGURABLE_POW_BITS,
  MAX_TAKE_POW_BITS,
  DEFAULT_ACCEPT_VALID_S,
  ACCEPT_WINDOWS,
  acceptValidSForOrder,
  MIN_ACCEPT_VALID_S,
  MAX_ACCEPT_VALID_S,
  ROLLING_DAY_S,
  DEFAULT_MAX_IN_FLIGHT_PER_TAKER,
  DEFAULT_MAX_TAKERS,
  DEFAULT_MAX_BUY_CAP_ENTRIES,
  COOLDOWN_SCHEDULE_S,
  DEFAULT_LIMITS,
  CHAINS,
  EVM_CHAINS,
  EVM_CHAIN_IDS,
  SIDES,
  DECLINE_REASONS,
  REFUSED_CODES,
  CANCEL_CODES,
  DONE_PHASES,
  ACTIONS,
  TYPES,
  HANDOVER_PHASES,
  HANDOVER_STATE_KEYS,
  FORBIDDEN_SECRET_KEY_RE,

  // Pure protocol helpers
  newSwapId,
  canon,
  strictParseJson,
  safeSessionDir,
  isProductionNetwork,
  validateProductionGate,
  signingTargetOf,
  computeProRataQuote,
  checkPartialFill,
  takePowPreimage,
  takePowHash,
  computeTakePow,
  verifyTakePow,
  signingTextV2,
  sigSyntaxOk,
  defaultEthVerify,
  verifyCounterpartySig,
  validateHandoverState,
  parseMessageV2,
  serializeMessageV2,
  wrapMessageV2,
  unwrapMessageV2,

  // State machines & guards
  TakerGuard,
  BuyCapTracker,
  HandoverV2,
};
