'use strict';
/*
 * Minimal Esplora-style REST client for Bitcoin (SIGNET default, MAINNET via `network: 'mainnet'`), with a fallback host.
 * No local node: everything goes through a public block explorer API.
 *
 *   signet    primary https://mempool.space/signet/api  fallback https://blockstream.info/signet/api
 *   mainnet   primary https://mempool.space/api         fallback https://blockstream.info/api
 *
 * Endpoints used (both hosts speak the same Esplora dialect for all of them):
 *   GET  /blocks/tip/height            -> "329433"                       (text)
 *   GET  /blocks/tip/hash              -> tip block hash                 (text; optional freshness check)
 *   GET  /block/:hash                  -> {id, height, timestamp, ...}   (JSON; F5 header-time staleness)
 *   GET  /address/:addr/utxo           -> [{txid, vout, value, status:{confirmed, block_height, ...}}]
 *   GET  /tx/:txid                     -> {txid, vin:[...], vout:[{value, scriptpubkey, scriptpubkey_address, ...}], status, fee, weight}
 *   GET  /tx/:txid/hex                 -> raw transaction hex              (text)
 *   GET  /tx/:txid/status              -> {confirmed, block_height, block_hash, block_time}
 *   GET  /tx/:txid/outspend/:vout      -> {spent:false} | {spent:true, txid, vin, status:{...}}
 *   GET  /block-height/:height         -> block hash (text); height 0 is the chain identity check (verifyChain)
 *   GET  /fee-estimates               -> {"1": 1, "2": 1, "3": 0.5, ...}  sat/vB per confirmation target
 *   POST /tx  (body = raw hex)         -> txid                             (text); 400 + message on rejection
 *
 * CHAIN GUARD: on signet (the default) every base URL must contain "/signet/". A mainnet base
 * (https://mempool.space/api, https://blockstream.info/api) or any other network is refused at construction
 * time. Mainnet (`network: 'mainnet'`) is controlled by BTC_MAINNET_ENABLED in src/network.js (true as of
 * v0.6.0; if flipped false, createClient throws MAINNET_DISABLED unless the caller passes the explicit boolean
 * `allowMainnetForTest: true`, never read from the environment). A mainnet client's base must NOT contain
 * /signet/, /testnet/, /testnet3/, /testnet4/, /regtest/, /liquid/ or /liquidtestnet/, and its chain check always demands two verified hosts.
 *
 * Fallback policy: single-host requests retry on the fallback host only for
 * transport errors and 5xx responses. A 4xx (not found, rejected tx) is a real
 * answer and is NOT retried, so a transaction is never broadcast twice.
 * When >= 2 distinct verified hosts are configured, dual-* consensus methods
 * cross-check ALL verified hosts instead of failing over mid-command.
 */
const bitcoin = require('bitcoinjs-lib');
const { NETWORK_PROFILES, BTC_MAINNET_GENESIS, assertNetworkAllowed } = require('./network');

const DEFAULT_PRIMARY = NETWORK_PROFILES.signet.defaultPrimaryApi; // https://mempool.space/signet/api
const DEFAULT_FALLBACK = NETWORK_PROFILES.signet.defaultFallbackApi; // https://blockstream.info/signet/api
const MAINNET_PRIMARY = NETWORK_PROFILES.mainnet.defaultPrimaryApi; // https://mempool.space/api
const MAINNET_FALLBACK = NETWORK_PROFILES.mainnet.defaultFallbackApi; // https://blockstream.info/api

/** Fee policy: floor 1 sat/vB, default signet cap 50 sat/vB (explorers sometimes spike), configurable up to 2000 sat/vB. */
const FEE_RATE_FLOOR = 1;
const DEFAULT_FEE_RATE_CAP = 50;
const FEE_RATE_CAP = DEFAULT_FEE_RATE_CAP;
const MAX_FEE_RATE_CAP = 2000;
const DEFAULT_FEE_TARGET = 2; // confirmation target in blocks

/** Dual-explorer F5 freshness defaults: tip skew <= 1 block, tip header timestamp age <= 2 hours. */
const DEFAULT_MAX_TIP_SKEW = 1;
const DEFAULT_MAX_TIP_AGE_SECS = 7200;
const MAX_FUTURE_TIP_SECS = 7200;

/** Maximum HTTP response body size accepted from any explorer (4 MiB). */
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/** Broadcast error patterns indicating the transaction was already accepted on that node. */
const ALREADY_KNOWN_RE = /already in (block chain|mempool)|txn-already-known/i;

/** Genesis block hash of the default public signet (same on mempool.space and blockstream.info; read from both on 2026-11-05). */
const SIGNET_GENESIS = NETWORK_PROFILES.signet.genesis;
/** Genesis block hash of Bitcoin mainnet. */
const MAINNET_GENESIS = BTC_MAINNET_GENESIS;

function redactUrl(urlStr) {
  if (typeof urlStr !== 'string') return String(urlStr);
  try {
    const u = new URL(urlStr);
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = ''; // a fragment can carry a token as well
    let out = u.toString();
    if (u.pathname === '/' && !urlStr.endsWith('/')) out = out.replace(/\/$/, '');
    return out;
  } catch {
    return urlStr.replace(/(\/\/)[^/@\s]+@/, '$1').replace(/\?[^\s#]*/, '').replace(/#.*$/, '');
  }
}

class ApiError extends Error {
  constructor(message, { status, url, body, ambiguous = false, perHost } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.url = url !== undefined ? redactUrl(url) : url;
    this.body = body;
    this.ambiguous = !!ambiguous;
    if (perHost !== undefined) this.perHost = perHost;
  }
}

function isPlainObject(x) {
  return x !== null && typeof x === 'object' && !Array.isArray(x);
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

/**
 * Validate an API base URL for `networkName` ('signet' by default, or 'mainnet') and return it normalized (no trailing
 * slash). Refuses a non-string, a non-http(s) URL, plain http to a non-loopback host, a query string, a fragment,
 * backslashes, `..` segments and any percent-encoded character (`%`) in the path. Every message carries redactUrl(base):
 * credentials never appear in an error. signet: the path must contain /signet/. mainnet: the path must NOT name
 * signet, testnet, testnet3, testnet4, regtest, liquid or liquidtestnet. Pure validation: it does not decide whether mainnet is enabled.
 */
function assertApiBase(base, networkName = 'signet', what = 'API base URL') {
  if (networkName !== 'signet' && networkName !== 'mainnet') {
    throw new Error(`${what}: unsupported network ${JSON.stringify(String(networkName).slice(0, 40))} (use signet or mainnet)`);
  }
  if (typeof base !== 'string') throw new Error(`${what} must be an http(s) URL (got ${typeof base})`);
  let u;
  try {
    u = new URL(base);
  } catch {
    throw new Error(`${what} must be a valid http(s) URL (got ${redactUrl(base)})`);
  }
  const safe = redactUrl(base);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error(`${what} must be an http(s) URL (got ${safe})`);
  }
  if (u.protocol === 'http:' && !isLoopbackHost(u.hostname)) {
    throw new Error(`${what} "${safe}" must use https:// for non-loopback hosts`);
  }
  if (u.search) {
    throw new Error(`${what} "${safe}" must not contain a query string`);
  }
  if (u.hash) {
    throw new Error(`${what} "${safe}" must not contain a URL fragment`);
  }
  if (
    u.pathname.includes('%') ||
    /%2e|%2f|%5c/i.test(base) ||
    base.includes('\\') ||
    /(^|\/)\.\.(\/|$)/.test(base.split('?')[0].split('#')[0].replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, ''))
  ) {
    throw new Error(`${what} "${safe}" must not contain backslashes, ".." segments or percent-encoded characters in the path`);
  }
  const normPath = u.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  if (networkName === 'signet') {
    if (!/\/signet(\/|$)/.test(normPath)) {
      throw new Error(
        `${what} "${safe}" is not a signet endpoint (its path must contain "/signet/"). ` +
          'A mainnet explorer (e.g. https://mempool.space/api) is refused on a signet run; pass --network mainnet for mainnet.'
      );
    }
  } else if (/\/(signet|testnet|testnet3|testnet4|regtest|liquid|liquidtestnet)(\/|$)/i.test(normPath)) {
    throw new Error(
      `${what} "${safe}" is not a mainnet endpoint (its path names signet, testnet, testnet3, testnet4, regtest, liquid or liquidtestnet); refusing`
    );
  }
  u.pathname = normPath;
  return u.toString().replace(/\/+$/, '');
}

function assertSignetBase(base, what = 'API base URL') {
  return assertApiBase(base, 'signet', what);
}

function isTxid(s) {
  return typeof s === 'string' && /^[0-9a-f]{64}$/i.test(s);
}

function validateMaxFeeRate(maxFeeRate = DEFAULT_FEE_RATE_CAP) {
  if (!Number.isInteger(maxFeeRate) || maxFeeRate < FEE_RATE_FLOOR || maxFeeRate > MAX_FEE_RATE_CAP) {
    throw new Error(`maxFeeRate must be an integer in [${FEE_RATE_FLOOR}, ${MAX_FEE_RATE_CAP}] (got ${maxFeeRate})`);
  }
  return maxFeeRate;
}

function parseUtxoList(list) {
  if (!Array.isArray(list)) throw new ApiError('utxo list is not an array');
  const seen = new Set();
  return list.map((u, idx) => {
    if (!isPlainObject(u)) throw new ApiError(`utxo[${idx}] is not a plain object`);
    if (typeof u.txid !== 'string' || !isTxid(u.txid)) {
      throw new ApiError(`utxo[${idx}].txid is not a 64-hex txid: ${JSON.stringify(u.txid)}`);
    }
    if (!Number.isSafeInteger(u.vout) || u.vout < 0) {
      throw new ApiError(`utxo[${idx}].vout must be a non-negative safe integer (got ${JSON.stringify(u.vout)})`);
    }
    if (!Number.isSafeInteger(u.value) || u.value < 0) {
      throw new ApiError(`utxo[${idx}].value must be a non-negative safe integer (got ${JSON.stringify(u.value)})`);
    }
    if (u.status !== undefined && !isPlainObject(u.status)) {
      throw new ApiError(`utxo[${idx}].status is not a plain object`);
    }
    if (u.status !== undefined && u.status.confirmed !== undefined && typeof u.status.confirmed !== 'boolean') {
      throw new ApiError(`utxo[${idx}].status.confirmed must be a boolean`);
    }
    const txid = u.txid.toLowerCase();
    const key = `${txid}:${u.vout}`;
    if (seen.has(key)) {
      throw new ApiError(`utxo[${idx}] is a duplicate outpoint ${key}`);
    }
    seen.add(key);
    const confirmed = u.status !== undefined && u.status.confirmed === true;
    let blockHeight = null;
    if (confirmed) {
      if (!Number.isSafeInteger(u.status.block_height) || u.status.block_height <= 0) {
        throw new ApiError(`utxo[${idx}].status.block_height must be a positive safe integer when confirmed`);
      }
      blockHeight = u.status.block_height;
    }
    return {
      txid,
      vout: u.vout,
      value: u.value,
      confirmed,
      blockHeight,
    };
  });
}

function parseOutspend(o) {
  if (!isPlainObject(o)) throw new ApiError('outspend response is not a plain object');
  if (typeof o.spent !== 'boolean') {
    throw new ApiError(`outspend.spent must be a boolean (got ${JSON.stringify(o.spent)})`);
  }
  if (!o.spent) return { spent: false };
  if (typeof o.txid !== 'string' || !isTxid(o.txid)) {
    throw new ApiError(`outspend.txid is not a 64-hex txid: ${JSON.stringify(o.txid)}`);
  }
  if (!Number.isSafeInteger(o.vin) || o.vin < 0) {
    throw new ApiError(`outspend.vin must be a non-negative safe integer (got ${JSON.stringify(o.vin)})`);
  }
  if (o.status !== undefined && !isPlainObject(o.status)) {
    throw new ApiError('outspend.status is not a plain object');
  }
  if (o.status !== undefined && o.status.confirmed !== undefined && typeof o.status.confirmed !== 'boolean') {
    throw new ApiError('outspend.status.confirmed must be a boolean');
  }
  const confirmed = o.status !== undefined && o.status.confirmed === true;
  let blockHeight = null;
  if (confirmed) {
    if (!Number.isSafeInteger(o.status.block_height) || o.status.block_height <= 0) {
      throw new ApiError('outspend.status.block_height must be a positive safe integer when confirmed');
    }
    blockHeight = o.status.block_height;
  }
  return {
    spent: true,
    txid: o.txid.toLowerCase(),
    vin: o.vin,
    confirmed,
    blockHeight,
  };
}

function parseAddressInfo(a) {
  if (!isPlainObject(a)) throw new ApiError('address info response is not a plain object');
  const parseStats = (st, name) => {
    if (st === undefined) return 0;
    if (!isPlainObject(st)) throw new ApiError(`address.${name} is not a plain object`);
    if (st.tx_count === undefined) return 0;
    if (!Number.isSafeInteger(st.tx_count) || st.tx_count < 0) {
      throw new ApiError(`address.${name}.tx_count must be a non-negative safe integer (got ${JSON.stringify(st.tx_count)})`);
    }
    return st.tx_count;
  };
  const chainTxCount = parseStats(a.chain_stats, 'chain_stats');
  const mempoolTxCount = parseStats(a.mempool_stats, 'mempool_stats');
  return {
    chainTxCount,
    mempoolTxCount,
    txCount: chainTxCount + mempoolTxCount,
  };
}

function parseTxStatus(s) {
  if (!isPlainObject(s) || typeof s.confirmed !== 'boolean') {
    throw new ApiError('tx status is not a valid object with boolean confirmed');
  }
  if (s.confirmed) {
    if (!Number.isSafeInteger(s.block_height) || s.block_height <= 0) {
      throw new ApiError('tx status block_height must be a positive safe integer when confirmed');
    }
    return {
      confirmed: true,
      blockHeight: s.block_height,
      blockHash: s.block_hash ?? null,
      blockTime: s.block_time ?? null,
    };
  }
  return {
    confirmed: false,
    blockHeight: null,
    blockHash: null,
    blockTime: null,
  };
}

function verifySpendHex(spendHex, expectedSpendTxid, outpointTxid, outpointVout) {
  let stx;
  try {
    stx = bitcoin.Transaction.fromHex(spendHex);
  } catch (e) {
    return { ok: false, reason: `cannot decode spending tx hex: ${e.message}` };
  }
  if (stx.getId() !== expectedSpendTxid) {
    return { ok: false, reason: `spending tx hex hashes to ${stx.getId()}, not ${expectedSpendTxid}` };
  }
  for (let i = 0; i < stx.ins.length; i++) {
    const inp = stx.ins[i];
    if (Buffer.from(inp.hash).reverse().toString('hex') === outpointTxid && inp.index === outpointVout) {
      return { ok: true, tx: stx, vin: i };
    }
  }
  return { ok: false, reason: `spending tx ${expectedSpendTxid} does not spend ${outpointTxid}:${outpointVout}` };
}

function isClaimWitnessAt(tx, vin) {
  const inp = tx.ins[vin];
  if (!inp || !Array.isArray(inp.witness) || inp.witness.length !== 4) return false;
  const sel = Buffer.from(inp.witness[2]);
  for (let i = 0; i < sel.length; i++) {
    if (sel[i] !== 0) {
      if (i === sel.length - 1 && sel[i] === 0x80) return false;
      return true;
    }
  }
  return false;
}

function hostIdentity(base) {
  const u = new URL(base);
  if (!isLoopbackHost(u.hostname)) {
    // For non-loopback hosts, deduplicate by normalized hostname (lowercased, trailing DNS
    // dots stripped, ignoring port and path; matching swap-cli/src/maker/cli.rs) so two paths,
    // ports, or FQDN trailing-dot forms on the same server cannot satisfy --require-dual.
    return u.hostname.toLowerCase().replace(/\.+$/, '');
  }
  const normPath = u.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  return `${u.origin.toLowerCase()}${normPath}`;
}

async function readResponseTextCapped(res, safeUrl, maxBytes = MAX_RESPONSE_BYTES) {
  const cl = res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : null;
  if (cl !== null && /^\d+$/.test(cl.trim()) && Number(cl.trim()) > maxBytes) {
    if (res.body && typeof res.body.cancel === 'function') {
      try { await res.body.cancel(); } catch { /* ignore */ }
    }
    throw new ApiError(`${safeUrl}: response Content-Length ${cl.trim()} exceeds ${maxBytes}-byte limit`, {
      status: res.status,
      url: safeUrl,
      ambiguous: true,
    });
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          throw new ApiError(`${safeUrl}: response body exceeds ${maxBytes}-byte limit`, {
            status: res.status,
            url: safeUrl,
            ambiguous: true,
          });
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new ApiError(`${safeUrl}: response body exceeds ${maxBytes}-byte limit`, {
      status: res.status,
      url: safeUrl,
      ambiguous: true,
    });
  }
  return text;
}

/**
 * @param {{base?: string, fallback?: string|null, fetch?: Function, timeoutMs?: number}} opts
 *   fetch: injectable for tests (same signature as global fetch).
 */
function createClient(opts = {}) {
  // Mainnet is fail-closed (see src/network.js). `allowMainnetForTest` is an explicit programmatic switch and is NEVER read
  // from process.env or any other ambient source.
  const network = assertNetworkAllowed(opts.network === undefined || opts.network === null ? 'signet' : opts.network, {
    allowMainnetForTest: opts.allowMainnetForTest === true,
  });
  const profile = NETWORK_PROFILES[network];
  const rawBase = assertApiBase(opts.base || process.env.BTC_API_URL || profile.defaultPrimaryApi, network);
  // Treat BTC_API_FALLBACK_URL="" as explicitly disabling the fallback host (do not fall back to the default fallback).
  const envFallback = process.env.BTC_API_FALLBACK_URL !== undefined ? process.env.BTC_API_FALLBACK_URL : profile.defaultFallbackApi;
  const fallbackRaw = opts.fallback === undefined ? envFallback : opts.fallback;
  const fallbackTrimmed = typeof fallbackRaw === 'string' ? fallbackRaw.trim() : fallbackRaw;
  const rawFallback = fallbackTrimmed ? assertApiBase(fallbackTrimmed, network, 'fallback API base URL') : null;
  const doFetch = opts.fetch || globalThis.fetch;
  if (typeof doFetch !== 'function') throw new Error('no fetch available (Node >= 18 required)');
  const timeoutMs = opts.timeoutMs || 20000;
  const hosts = rawFallback && hostIdentity(rawFallback) !== hostIdentity(rawBase) ? [rawBase, rawFallback] : [rawBase];
  const initialHostCount = hosts.length;

  async function once(host, path, init) {
    const url = host + path;
    const safeHost = redactUrl(host);
    const safeUrl = redactUrl(url);
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
    try {
      const res = await doFetch(url, { ...init, signal: ctl ? ctl.signal : undefined });
      const text = await readResponseTextCapped(res, safeUrl);
      if (!res.ok) {
        const ambiguous = res.status >= 500 || res.status === 408;
        throw new ApiError(
          `${init && init.method ? init.method : 'GET'} ${safeUrl} -> HTTP ${res.status}: ${text.slice(0, 300)}`,
          { status: res.status, url: safeUrl, body: text, ambiguous }
        );
      }
      client.lastHost = safeHost; // redacted host that actually answered
      return text;
    } catch (e) {
      if (e && !(e instanceof ApiError)) {
        e.ambiguous = true;
      }
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** GET/POST with fallback on transport errors and 5xx only. */
  async function request(path, init) {
    let lastErr;
    let hadAmbiguous = false;
    for (const host of hosts) {
      try {
        return await once(host, path, init);
      } catch (e) {
        lastErr = e;
        const isAmbiguous = !(e instanceof ApiError) || e.status >= 500 || e.status === 408 || e.status === undefined || e.ambiguous === true;
        if (isAmbiguous) {
          hadAmbiguous = true;
          e.ambiguous = true;
        } else if (hadAmbiguous) {
          e.ambiguous = true;
        }
        const retryable = !(e instanceof ApiError) || e.status >= 500;
        if (!retryable) throw e;
      }
    }
    if (lastErr && hadAmbiguous) lastErr.ambiguous = true;
    throw lastErr;
  }

  const getTextFrom = (host, path) => once(host, path, { method: 'GET' });
  const getJsonFrom = async (host, path) => {
    const t = await getTextFrom(host, path);
    try {
      return JSON.parse(t);
    } catch {
      const safeUrl = redactUrl(host + path);
      throw new ApiError(`${safeUrl}: response is not JSON: ${t.slice(0, 200)}`, { url: safeUrl, body: t });
    }
  };

  const getText = (path) => request(path, { method: 'GET' });
  const getJson = async (path) => {
    const t = await getText(path);
    try {
      return JSON.parse(t);
    } catch {
      throw new ApiError(`${path}: response is not JSON: ${t.slice(0, 200)}`, { url: path, body: t });
    }
  };

  function checkTxid(txid) {
    if (!isTxid(txid)) throw new Error(`not a txid (64 hex chars): ${txid}`);
    return txid.toLowerCase();
  }

  function checkAddress(address, fnName) {
    const hrpOk = network === 'mainnet' ? /^bc1[0-9a-z]+$/ : /^tb1[0-9a-z]+$/;
    if (typeof address !== 'string' || !hrpOk.test(address)) {
      throw new Error(`${fnName}: not a ${network} bech32 address: ${address}`);
    }
    return address;
  }

  async function tipHeightFrom(host) {
    const safeHost = redactUrl(host);
    const t = (await getTextFrom(host, '/blocks/tip/height')).trim();
    if (!/^\d+$/.test(t)) throw new ApiError(`${safeHost}: tip height is not a number: ${t.slice(0, 50)}`, { url: safeHost });
    const n = Number(t);
    if (!Number.isSafeInteger(n)) throw new ApiError(`${safeHost}: tip height out of range: ${t.slice(0, 50)}`, { url: safeHost });
    return n;
  }

  async function blockHashAtHeightFrom(host, height) {
    const safeHost = redactUrl(host);
    try {
      const h = (await getTextFrom(host, `/block-height/${height}`)).trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(h)) {
        throw new ApiError(`${safeHost}: /block-height/${height} is not a 64-hex block hash: ${h.slice(0, 50)}`, { url: safeHost });
      }
      return h;
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
  }

  async function txFrom(host, id) {
    const safeHost = redactUrl(host);
    try {
      const t = await getJsonFrom(host, `/tx/${id}`);
      if (!isPlainObject(t)) throw new ApiError(`${safeHost}: tx response is not a plain object`, { url: safeHost });
      return t;
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
  }

  async function txHexFrom(host, id) {
    const safeHost = redactUrl(host);
    try {
      const h = (await getTextFrom(host, `/tx/${id}/hex`)).trim();
      if (!/^([0-9a-f]{2})+$/i.test(h)) throw new ApiError(`${safeHost}: tx hex is not hex: ${h.slice(0, 50)}`, { url: safeHost });
      return h.toLowerCase();
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
  }

  async function outspendFrom(host, id, vout) {
    try {
      const o = await getJsonFrom(host, `/tx/${id}/outspend/${vout}`);
      return parseOutspend(o);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
  }

  async function addressInfoFrom(host, address) {
    try {
      const a = await getJsonFrom(host, `/address/${address}`);
      return parseAddressInfo(a);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
  }

  async function tipHashAndBlockFrom(host, tipHeight) {
    const safeHost = redactUrl(host);
    let hash = null;
    try {
      const h = (await getTextFrom(host, '/blocks/tip/hash')).trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(h)) {
        throw new ApiError(`${safeHost}: /blocks/tip/hash is not a 64-hex block hash: ${h.slice(0, 50)}`, { url: safeHost });
      }
      hash = h;
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) throw e;
    }
    if (!hash) {
      hash = await blockHashAtHeightFrom(host, tipHeight);
      if (!hash) return null;
    }
    let blk;
    try {
      blk = await getJsonFrom(host, `/block/${hash}`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
    if (!isPlainObject(blk)) throw new ApiError(`${safeHost}: /block/${hash} is not a plain object`, { url: safeHost });
    if (typeof blk.id !== 'string' || blk.id.toLowerCase() !== hash) {
      throw new ApiError(`${safeHost}: /block/${hash} missing or mismatched id ${JSON.stringify(blk.id)}`, { url: safeHost });
    }
    if (typeof blk.height !== 'number' || !Number.isSafeInteger(blk.height) || blk.height !== tipHeight) {
      throw new ApiError(
        `${safeHost}: /block/${hash} height (${JSON.stringify(blk.height)}) does not match tip height (${tipHeight})`,
        { url: safeHost }
      );
    }
    if (typeof blk.timestamp !== 'number' || !Number.isSafeInteger(blk.timestamp) || blk.timestamp <= 0) {
      throw new ApiError(`${safeHost}: /block/${hash} has invalid timestamp ${JSON.stringify(blk.timestamp)}`, { url: safeHost });
    }
    let previousblockhash = null;
    if (blk.previousblockhash !== undefined && blk.previousblockhash !== null) {
      if (typeof blk.previousblockhash !== 'string' || !/^[0-9a-f]{64}$/i.test(blk.previousblockhash)) {
        throw new ApiError(
          `${safeHost}: /block/${hash} has invalid previousblockhash ${JSON.stringify(blk.previousblockhash)}`,
          { url: safeHost }
        );
      }
      previousblockhash = blk.previousblockhash.toLowerCase();
    }
    return { hash, height: blk.height, timestamp: blk.timestamp, previousblockhash };
  }

  function resolveCapOption(opts) {
    const cap = typeof opts === 'number' ? opts : opts && opts.maxFeeRate !== undefined ? opts.maxFeeRate : profile.defaultMaxFeeRate;
    return validateMaxFeeRate(cap);
  }

  const client = {
    network,
    expectedGenesis: profile.genesis,
    base: redactUrl(rawBase),
    fallback: rawFallback ? redactUrl(rawFallback) : null,
    hosts: hosts.map(redactUrl),
    initialHostCount,
    lastHost: null,
    chainVerified: null,
    dualVerified: false,
    droppedHosts: [],
    lastFeeEstimates: null,
    lastBroadcast: null,

    async tipHeight() {
      const t = (await getText('/blocks/tip/height')).trim();
      if (!/^\d+$/.test(t)) throw new ApiError(`tip height is not a number: ${t.slice(0, 50)}`);
      const n = Number(t);
      if (!Number.isSafeInteger(n)) throw new ApiError(`tip height out of range: ${t.slice(0, 50)}`);
      return n;
    },

    async tipHash() {
      const h = (await getText('/blocks/tip/hash')).trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(h)) throw new ApiError(`tip hash is not a block hash: ${h.slice(0, 50)}`);
      return h;
    },

    async block(hash) {
      const id = checkTxid(hash);
      try {
        const b = await getJson(`/block/${id}`);
        if (!isPlainObject(b)) throw new ApiError('block response is not a plain object');
        return b;
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return null;
        throw e;
      }
    },

    /** [{txid, vout, value, confirmed, blockHeight}] */
    async addressUtxos(address) {
      checkAddress(address, 'addressUtxos');
      const list = await getJson(`/address/${address}/utxo`);
      return parseUtxoList(list);
    },

    /** Address tx counts ({chainTxCount, mempoolTxCount, txCount}) or null if 404. */
    async addressInfo(address) {
      checkAddress(address, 'addressInfo');
      try {
        const a = await getJson(`/address/${address}`);
        return parseAddressInfo(a);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return null;
        throw e;
      }
    },

    /** Decoded tx as the explorer reports it, or null if unknown. */
    async tx(txid) {
      try {
        const t = await getJson(`/tx/${checkTxid(txid)}`);
        if (!isPlainObject(t)) throw new ApiError('tx response is not a plain object');
        return t;
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return null;
        throw e;
      }
    },

    /** Raw hex, or null if unknown. */
    async txHex(txid) {
      try {
        const h = (await getText(`/tx/${checkTxid(txid)}/hex`)).trim();
        if (!/^([0-9a-f]{2})+$/i.test(h)) throw new ApiError(`tx hex is not hex: ${h.slice(0, 50)}`);
        return h.toLowerCase();
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return null;
        throw e;
      }
    },

    /**
     * Fetch and cryptographically verify raw tx hex (tx.getId() === txid) across active hosts,
     * prioritizing `preferredHosts` (e.g. hosts that reported an unconfirmed spend).
     */
    async txHexFromAny(txid, preferredHosts = []) {
      const id = checkTxid(txid);
      const active = hosts.slice();
      if (!active.length) throw new ApiError('no verified API hosts available');
      const prefSet = new Set((preferredHosts || []).map((h) => redactUrl(h)));
      const ordered = [
        ...active.filter((h) => prefSet.has(redactUrl(h))),
        ...active.filter((h) => !prefSet.has(redactUrl(h))),
      ];
      for (const host of ordered) {
        const h = await txHexFrom(host, id);
        if (!h) continue;
        let tx;
        try {
          tx = bitcoin.Transaction.fromHex(h);
        } catch {
          continue;
        }
        if (tx.getId() === id) {
          return { hex: h, tx, host: redactUrl(host) };
        }
      }
      return null;
    },

    /** {confirmed, blockHeight|null, blockHash|null, blockTime|null} or null if unknown. */
    async txStatus(txid) {
      try {
        const s = await getJson(`/tx/${checkTxid(txid)}/status`);
        return parseTxStatus(s);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return null;
        throw e;
      }
    },

    /** {spent:false} | {spent:true, txid, vin, confirmed, blockHeight|null}; null if the outpoint is unknown. */
    async outspend(txid, vout) {
      if (!Number.isInteger(vout) || vout < 0) throw new Error('outspend: vout must be a non-negative integer');
      try {
        const o = await getJson(`/tx/${checkTxid(txid)}/outspend/${vout}`);
        return parseOutspend(o);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return null;
        throw e;
      }
    },

    /** Raw /fee-estimates map (target -> sat/vB). */
    async feeEstimates() {
      const m = await getJson('/fee-estimates');
      if (!isPlainObject(m)) throw new ApiError('fee-estimates is not a plain object');
      return m;
    },

    /**
     * Recommended fee rate (sat/vB, integer) for `target` blocks, clamped to
     * [FEE_RATE_FLOOR, maxFeeRate]. Fails closed (throws) on empty or invalid estimates.
     */
    async feeRate(target = DEFAULT_FEE_TARGET, opts) {
      const cap = resolveCapOption(opts);
      const m = await this.feeEstimates();
      return clampFeeRate(pickEstimate(m, target), cap);
    },

    /**
     * Query ALL verified hosts for tip height and tip block header metadata.
     * Fails closed when block header metadata returns 404 (unless explicit test-only
     * `{ allowMissingHeader: true }` is passed). Enforces tip skew <= maxTipSkew,
     * tip block hash agreement at equal heights, fork agreement at minTipHeight when
     * minTipHeight < maxTipHeight, and tip timestamp freshness <= maxTipAgeSecs.
     */
    async dualTipAndFreshness({
      maxTipSkew = DEFAULT_MAX_TIP_SKEW,
      maxTipAgeSecs = DEFAULT_MAX_TIP_AGE_SECS,
      nowSecs,
      allowMissingHeader = false,
    } = {}) {
      if (!Number.isInteger(maxTipSkew) || maxTipSkew < 0) throw new Error(`maxTipSkew must be a non-negative integer (got ${maxTipSkew})`);
      if (typeof maxTipAgeSecs !== 'number' || !Number.isFinite(maxTipAgeSecs) || maxTipAgeSecs <= 0) {
        throw new Error(`maxTipAgeSecs must be a positive number (got ${maxTipAgeSecs})`);
      }
      const now = nowSecs !== undefined ? nowSecs : Math.floor(Date.now() / 1000);
      if (typeof now !== 'number' || !Number.isFinite(now) || now <= 0) throw new Error(`nowSecs must be a positive number (got ${nowSecs})`);
      const active = hosts.slice();
      if (!active.length) throw new ApiError('no verified API hosts available');

      const results = await Promise.all(
        active.map(async (host) => {
          const safeHost = redactUrl(host);
          const height = await tipHeightFrom(host);
          const blk = await tipHashAndBlockFrom(host, height);
          if (!blk) {
            if (!allowMissingHeader) {
              throw new ApiError(
                `API host ${safeHost} returned 404 for tip block header metadata at height ${height}; refusing to skip freshness and fork verification`,
                { status: 404, url: safeHost }
              );
            }
            return {
              rawHost: host,
              host: safeHost,
              tipHeight: height,
              tipHash: null,
              previousblockhash: null,
              tipTimestamp: null,
              tipAgeSecs: null,
              headerTimeChecked: false,
            };
          }
          const ageSecs = now - blk.timestamp;
          if (ageSecs > maxTipAgeSecs) {
            throw new ApiError(
              `API host ${safeHost} tip block ${blk.hash} (height ${blk.height}) is stale: timestamp ${blk.timestamp} is ${ageSecs}s old (> ${maxTipAgeSecs}s)`,
              { url: safeHost }
            );
          }
          if (blk.timestamp > now + MAX_FUTURE_TIP_SECS) {
            throw new ApiError(
              `API host ${safeHost} tip block ${blk.hash} (height ${blk.height}) has future timestamp ${blk.timestamp} (> ${MAX_FUTURE_TIP_SECS}s ahead of ${now})`,
              { url: safeHost }
            );
          }
          return {
            rawHost: host,
            host: safeHost,
            tipHeight: blk.height,
            tipHash: blk.hash,
            previousblockhash: blk.previousblockhash,
            tipTimestamp: blk.timestamp,
            tipAgeSecs: ageSecs,
            headerTimeChecked: true,
          };
        })
      );

      const heights = results.map((r) => r.tipHeight);
      const minTipHeight = Math.min(...heights);
      const maxTipHeight = Math.max(...heights);
      const skew = maxTipHeight - minTipHeight;
      if (skew > maxTipSkew) {
        throw new ApiError(
          `dual-explorer tip height disagreement: ${results.map((r) => `${r.host}=${r.tipHeight}`).join(', ')} (skew ${skew} > max ${maxTipSkew})`,
          {}
        );
      }
      // If multiple hosts report the same height and both served block hashes, their tip hashes must agree.
      for (let i = 0; i < results.length; i++) {
        for (let j = i + 1; j < results.length; j++) {
          const a = results[i];
          const b = results[j];
          if (a.tipHeight === b.tipHeight && a.tipHash && b.tipHash && a.tipHash !== b.tipHash) {
            throw new ApiError(
              `dual-explorer tip block hash conflict at height ${a.tipHeight}: ${a.host} reports ${a.tipHash} vs ${b.host} reports ${b.tipHash}`,
              {}
            );
          }
        }
      }

      // When hosts are skewed (e.g. skew === 1), verify chain agreement at minTipHeight so a 1-block fork cannot slip through.
      if (results.length >= 2 && minTipHeight < maxTipHeight) {
        const hashesAtMin = await Promise.all(
          results.map(async (r) => {
            if (r.tipHeight === minTipHeight && r.tipHash) {
              return { host: r.host, hash: r.tipHash };
            }
            if (r.tipHeight === minTipHeight + 1 && r.previousblockhash) {
              if (r.tipHash && r.previousblockhash === r.tipHash) {
                throw new ApiError(
                  `API host ${r.host} reports self-referential previousblockhash ${r.previousblockhash} at height ${r.tipHeight}`,
                  { url: r.host }
                );
              }
              return { host: r.host, hash: r.previousblockhash };
            }
            const h = await blockHashAtHeightFrom(r.rawHost, minTipHeight);
            return { host: r.host, hash: h };
          })
        );
        for (const entry of hashesAtMin) {
          if (!entry.hash) {
            if (!allowMissingHeader) {
              throw new ApiError(
                `dual-explorer fork check at height ${minTipHeight} failed: host ${entry.host} did not provide a block hash (previousblockhash or /block-height/${minTipHeight})`,
                { url: entry.host }
              );
            }
          }
        }
        const resolved = hashesAtMin.filter((e) => e.hash);
        for (let i = 1; i < resolved.length; i++) {
          if (resolved[i].hash !== resolved[0].hash) {
            throw new ApiError(
              `dual-explorer fork conflict at height ${minTipHeight}: ${resolved[0].host} has ${resolved[0].hash} vs ${resolved[i].host} has ${resolved[i].hash}`,
              {}
            );
          }
        }
      }

      return {
        tipHeight: minTipHeight,
        minTipHeight,
        maxTipHeight,
        skew,
        dualVerified: results.length >= 2,
        headerTimeChecked: results.every((r) => r.headerTimeChecked),
        hosts: results.map(({ rawHost: _rawHost, previousblockhash: _prev, ...pub }) => pub),
      };
    },

    /**
     * Fetch /tx/:txid and /tx/:txid/hex across ALL verified hosts, verify raw tx hex hashes to txid
     * and agrees byte-for-byte across hosts, cross-check JSON vouts against raw tx outs, assert
     * identical blockHeight (and block_hash when present) across confirmed hosts, and return
     * conservative confirmation state.
     */
    async dualTxAndHex(txid) {
      const id = checkTxid(txid);
      const active = hosts.slice();
      if (!active.length) throw new ApiError('no verified API hosts available');

      const results = await Promise.all(
        active.map(async (host) => {
          const safeHost = redactUrl(host);
          const [tx, hex] = await Promise.all([txFrom(host, id), txHexFrom(host, id)]);
          if (!tx && !hex) return { host: safeHost, found: false, tx: null, hex: null, rawTx: null, confirmed: false, blockHeight: null, blockHash: null };
          if (!hex) throw new ApiError(`host ${safeHost} returned tx metadata for ${id} without raw tx hex; refusing`, { url: safeHost });
          if (!tx) throw new ApiError(`host ${safeHost} returned raw tx hex for ${id} without tx metadata; refusing`, { url: safeHost });
          let rawTx;
          try {
            rawTx = bitcoin.Transaction.fromHex(hex);
          } catch (e) {
            throw new ApiError(`host ${safeHost} returned unparseable raw tx hex for ${id}: ${e.message}`, { url: safeHost });
          }
          if (rawTx.getId() !== id) {
            throw new ApiError(`host ${safeHost} returned raw tx hex whose txid ${rawTx.getId()} does not match ${id}; refusing`, { url: safeHost });
          }
          if (tx.txid !== undefined && String(tx.txid).toLowerCase() !== id) {
            throw new ApiError(`host ${safeHost} returned JSON txid ${tx.txid} disagreeing with ${id}; refusing`, { url: safeHost });
          }
          if (tx.vout !== undefined && !Array.isArray(tx.vout)) {
            throw new ApiError(`host ${safeHost} JSON vout is not an array for ${id}`, { url: safeHost });
          }
          if (Array.isArray(tx.vout)) {
            if (tx.vout.length !== rawTx.outs.length) {
              throw new ApiError(`host ${safeHost} JSON vout length (${tx.vout.length}) disagrees with raw tx (${rawTx.outs.length}) for ${id}`, { url: safeHost });
            }
            for (let i = 0; i < rawTx.outs.length; i++) {
              const jo = tx.vout[i];
              const ro = rawTx.outs[i];
              if (!isPlainObject(jo)) throw new ApiError(`host ${safeHost} JSON vout[${i}] is not an object for ${id}`, { url: safeHost });
              if (jo.value !== undefined && (!Number.isSafeInteger(jo.value) || BigInt(jo.value) !== BigInt(ro.value))) {
                throw new ApiError(`host ${safeHost} JSON vout[${i}].value (${JSON.stringify(jo.value)}) disagrees with raw tx (${ro.value}) for ${id}`, { url: safeHost });
              }
              const rawSpk = Buffer.from(ro.script).toString('hex').toLowerCase();
              if (jo.scriptpubkey !== undefined && String(jo.scriptpubkey).toLowerCase() !== rawSpk) {
                throw new ApiError(`host ${safeHost} JSON vout[${i}].scriptpubkey disagrees with raw tx for ${id}`, { url: safeHost });
              }
            }
          }
          let confirmed = false;
          let blockHeight = null;
          let blockHash = null;
          if (tx.status !== undefined) {
            if (!isPlainObject(tx.status)) throw new ApiError(`host ${safeHost} tx.status is not a plain object for ${id}`, { url: safeHost });
            if (tx.status.confirmed !== undefined && typeof tx.status.confirmed !== 'boolean') {
              throw new ApiError(`host ${safeHost} tx.status.confirmed is not a boolean for ${id}`, { url: safeHost });
            }
            confirmed = tx.status.confirmed === true;
            if (confirmed) {
              if (!Number.isSafeInteger(tx.status.block_height) || tx.status.block_height <= 0) {
                throw new ApiError(`host ${safeHost} confirmed tx ${id} missing valid block_height`, { url: safeHost });
              }
              blockHeight = tx.status.block_height;
              if (tx.status.block_hash !== undefined && tx.status.block_hash !== null) {
                if (typeof tx.status.block_hash !== 'string' || !isTxid(tx.status.block_hash)) {
                  throw new ApiError(`host ${safeHost} confirmed tx ${id} has invalid block_hash ${JSON.stringify(tx.status.block_hash)}`, { url: safeHost });
                }
                blockHash = tx.status.block_hash.toLowerCase();
              }
            }
          }
          return { host: safeHost, found: true, tx, hex, rawTx, confirmed, blockHeight, blockHash };
        })
      );

      const found = results.filter((r) => r.found);
      if (found.length === 0) return null;
      if (found.length !== results.length) {
        const present = found.map((r) => r.host).join(', ');
        const missing = results.filter((r) => !r.found).map((r) => r.host).join(', ');
        throw new ApiError(`dual-explorer visibility disagreement for tx ${id}: found on [${present}] but missing on [${missing}]`, {});
      }

      const refHex = found[0].hex;
      for (let i = 1; i < found.length; i++) {
        if (found[i].hex !== refHex) {
          throw new ApiError(`dual-explorer raw tx hex mismatch for ${id} between ${found[0].host} and ${found[i].host}`, {});
        }
      }

      // Assert identical blockHeight (and identical block_hash when present on both) across confirmed hosts.
      const confirmedFound = found.filter((r) => r.confirmed);
      for (let i = 1; i < confirmedFound.length; i++) {
        const a = confirmedFound[0];
        const b = confirmedFound[i];
        if (a.blockHeight !== b.blockHeight) {
          throw new ApiError(
            `dual-explorer fork conflict for confirmed tx ${id}: ${a.host} reports block_height ${a.blockHeight} vs ${b.host} reports ${b.blockHeight}`,
            {}
          );
        }
        if (a.blockHash && b.blockHash && a.blockHash !== b.blockHash) {
          throw new ApiError(
            `dual-explorer fork conflict for confirmed tx ${id}: ${a.host} reports block_hash ${a.blockHash} vs ${b.host} reports ${b.blockHash}`,
            {}
          );
        }
      }

      const confirmed = found.every((r) => r.confirmed && r.blockHeight !== null);
      const blockHeight = confirmed ? found[0].blockHeight : null;

      return {
        txid: id,
        tx: found[0].tx,
        hex: refHex,
        rawTx: found[0].rawTx,
        status: confirmed ? { confirmed: true, block_height: blockHeight } : { confirmed: false },
        confirmed,
        blockHeight,
        dualVerified: found.length >= 2,
        perHost: found.map((r) => ({ host: r.host, confirmed: r.confirmed, blockHeight: r.blockHeight, blockHash: r.blockHash })),
      };
    },

    /**
     * Query outspend across ALL verified hosts and return ALL distinct candidate spends so
     * callers can perform full HTLC witness + preimage verification on every candidate without
     * a single lying explorer hiding a real reveal, faking `confirmed: true`, or causing DoS.
     */
    async dualOutspend(txid, vout) {
      const id = checkTxid(txid);
      if (!Number.isInteger(vout) || vout < 0) throw new Error('dualOutspend: vout must be a non-negative integer');
      const active = hosts.slice();
      if (!active.length) throw new ApiError('no verified API hosts available');

      // P1-9: Poll all configured explorers independently via Promise.allSettled so one down,
      // rate-limiting, or hostile explorer cannot abort polling or hide Alice's revealed secret.
      const settled = await Promise.allSettled(
        active.map(async (host) => ({
          host,
          outspend: await outspendFrom(host, id, vout),
        }))
      );
      const reports = [];
      const hostErrors = [];
      let firstRejection = null;
      for (let i = 0; i < settled.length; i++) {
        const s = settled[i];
        if (s.status === 'fulfilled') {
          reports.push(s.value);
        } else {
          if (firstRejection === null) firstRejection = s.reason;
          hostErrors.push({
            host: redactUrl(active[i]),
            error: String((s.reason && s.reason.message) || s.reason || 'explorer error'),
          });
        }
      }
      if (!reports.length) {
        throw firstRejection || new ApiError('all explorers failed during dualOutspend');
      }

      const allHostsAnswered =
        active.length >= 2 && hostErrors.length === 0 && reports.every((r) => r.outspend !== null);
      const spentReports = reports.filter((r) => r.outspend && r.outspend.spent === true);
      if (!spentReports.length) {
        if (hostErrors.length === 0 && reports.every((r) => r.outspend === null)) return null;
        return {
          spent: false,
          candidates: [],
          dualVerified: allHostsAnswered,
          ...(hostErrors.length ? { hostErrors } : {}),
        };
      }

      // Group all distinct (txid, vin) candidate spends reported across hosts.
      const groups = new Map();
      for (const { host, outspend } of spentReports) {
        const key = `${outspend.txid}:${outspend.vin}`;
        let g = groups.get(key);
        if (!g) {
          g = {
            txid: outspend.txid,
            vin: outspend.vin,
            reportedByRaw: new Set(),
            confirmedHostsRaw: new Set(),
            confirmedHeights: new Map(),
          };
          groups.set(key, g);
        }
        g.reportedByRaw.add(host);
        if (outspend.confirmed === true) {
          g.confirmedHostsRaw.add(host);
          g.confirmedHeights.set(host, outspend.blockHeight);
        }
      }

      const candidates = await Promise.all(
        [...groups.values()].map(async (g) => {
          const tryOrder = [
            ...g.reportedByRaw,
            ...active.filter((h) => !g.reportedByRaw.has(h)),
          ];
          let verifiedHex = false;
          let validHex = null;
          let isClaim = false;
          let verificationError = null;
          for (const h of tryOrder) {
            let rawHex;
            try {
              rawHex = await txHexFrom(h, g.txid);
            } catch (err) {
              verificationError = `host ${redactUrl(h)} txHex fetch failed: ${String((err && err.message) || err)}`;
              continue;
            }
            if (!rawHex) continue;
            const v = verifySpendHex(rawHex, g.txid, id, vout);
            if (v.ok && v.vin === g.vin) {
              verifiedHex = true;
              validHex = rawHex;
              isClaim = isClaimWitnessAt(v.tx, g.vin);
              verificationError = null;
              break;
            }
            verificationError = v.ok
              ? `spend tx ${g.txid} spends ${id}:${vout} at vin ${v.vin}, not reported vin ${g.vin}`
              : v.reason;
          }
          const heightValues = [...g.confirmedHeights.values()];
          const heightsAgree = heightValues.length > 0 && heightValues.every((h) => h === heightValues[0]);
          const confirmed = g.confirmedHostsRaw.size === active.length && verifiedHex && heightsAgree;
          const blockHeight = confirmed ? heightValues[0] : null;
          return {
            txid: g.txid,
            vin: g.vin,
            hex: verifiedHex ? validHex : null,
            verifiedHex,
            confirmed,
            confirmedHosts: [...g.confirmedHostsRaw].map(redactUrl),
            reportedBy: [...g.reportedByRaw].map(redactUrl),
            blockHeight,
            isClaim: verifiedHex ? isClaim : false,
            verificationError: verifiedHex ? null : verificationError,
          };
        })
      );

      // Deterministic preference for summary fields: verified hex first, then confirmed, then claim witness, then more hosts.
      candidates.sort((a, b) => {
        if (a.verifiedHex !== b.verifiedHex) return a.verifiedHex ? -1 : 1;
        if (a.confirmed !== b.confirmed) return a.confirmed ? -1 : 1;
        if (a.isClaim !== b.isClaim) return a.isClaim ? -1 : 1;
        return b.reportedBy.length - a.reportedBy.length;
      });

      const top = candidates[0];
      return {
        spent: true,
        txid: top.txid,
        vin: top.vin,
        confirmed: top.confirmed,
        blockHeight: top.blockHeight,
        hex: top.hex,
        verified: top.verifiedHex,
        verifiedHex: top.verifiedHex,
        reportedBy: top.reportedBy,
        confirmedHosts: top.confirmedHosts,
        dualVerified: allHostsAnswered && candidates.some((c) => c.verifiedHex),
        candidates,
        ...(hostErrors.length ? { hostErrors } : {}),
      };
    },

    /** Conservative max clamped fee rate across ALL verified hosts (fails closed on empty/invalid estimates; warns on >= 5x divergence). */
    async dualFeeRate(target = DEFAULT_FEE_TARGET, opts) {
      const cap = resolveCapOption(opts);
      const active = hosts.slice();
      if (!active.length) throw new ApiError('no verified API hosts available');
      const perHost = await Promise.all(
        active.map(async (host) => {
          const safeHost = redactUrl(host);
          const m = await getJsonFrom(host, '/fee-estimates');
          if (!isPlainObject(m)) throw new ApiError(`${safeHost}: fee-estimates is not a plain object`, { url: safeHost });
          const raw = pickEstimate(m, target);
          const rate = clampFeeRate(raw, cap);
          return { host: safeHost, raw, rate };
        })
      );
      const rates = perHost.map((x) => x.rate);
      const maxRate = Math.max(...rates);
      const minRate = Math.min(...rates);
      const warnings = [];
      if (perHost.length >= 2 && minRate > 0 && maxRate >= minRate * 5) {
        warnings.push(
          `dual-explorer fee estimate divergence >= 5x (${perHost.map((x) => `${x.host}=${x.rate}`).join(' vs ')} sat/vB; using conservative max ${maxRate} sat/vB)`
        );
      }
      client.lastFeeEstimates = { target, maxFeeRate: cap, rate: maxRate, minRate, maxRate, perHost, warnings };
      return maxRate;
    },

    /** Fetch address UTXOs across ALL verified hosts. Returns union, confirmed intersection, and per-host lists. */
    async dualAddressUtxos(address) {
      checkAddress(address, 'dualAddressUtxos');
      const active = hosts.slice();
      if (!active.length) throw new ApiError('no verified API hosts available');
      const perHost = await Promise.all(
        active.map(async (host) => ({
          host: redactUrl(host),
          utxos: parseUtxoList(await getJsonFrom(host, `/address/${address}/utxo`)),
        }))
      );
      const byKey = new Map();
      for (const { host, utxos } of perHost) {
        for (const u of utxos) {
          const k = `${u.txid}:${u.vout}`;
          const prev = byKey.get(k);
          if (prev) {
            if (prev.utxo.value !== u.value) {
              throw new ApiError(`dual-explorer UTXO value mismatch for ${k}: ${prev.utxo.value} vs ${u.value}`, {});
            }
            prev.hosts.add(host);
            prev.confirmedAll = prev.confirmedAll && u.confirmed;
            prev.confirmedAny = prev.confirmedAny || u.confirmed;
            if (u.blockHeight !== null) {
              prev.blockHeight = prev.blockHeight === null ? u.blockHeight : Math.max(prev.blockHeight, u.blockHeight);
            }
          } else {
            byKey.set(k, {
              utxo: u,
              hosts: new Set([host]),
              confirmedAll: u.confirmed,
              confirmedAny: u.confirmed,
              blockHeight: u.blockHeight,
            });
          }
        }
      }
      const union = [];
      const intersection = [];
      for (const entry of byKey.values()) {
        const merged = {
          txid: entry.utxo.txid,
          vout: entry.utxo.vout,
          value: entry.utxo.value,
          confirmed: entry.hosts.size === active.length ? entry.confirmedAll : false,
          blockHeight: entry.hosts.size === active.length && entry.confirmedAll ? entry.blockHeight : null,
        };
        union.push({
          ...entry.utxo,
          confirmed: entry.confirmedAny,
        });
        if (entry.hosts.size === active.length) {
          intersection.push(merged);
        }
      }
      return {
        union,
        intersection,
        perHost,
        dualVerified: active.length >= 2,
      };
    },

    /** Query /address/:addr across ALL verified hosts; returns max observed txCount or null if 404 everywhere. */
    async dualAddressInfo(address) {
      checkAddress(address, 'dualAddressInfo');
      const active = hosts.slice();
      if (!active.length) throw new ApiError('no verified API hosts available');
      const perHost = await Promise.all(
        active.map(async (host) => ({
          host: redactUrl(host),
          info: await addressInfoFrom(host, address),
        }))
      );
      const present = perHost.filter((r) => r.info !== null);
      if (!present.length) return null;
      return {
        chainTxCount: Math.max(...present.map((r) => r.info.chainTxCount)),
        mempoolTxCount: Math.max(...present.map((r) => r.info.mempoolTxCount)),
        txCount: Math.max(...present.map((r) => r.info.txCount)),
        perHost,
        dualVerified: active.length >= 2 && present.length === active.length,
      };
    },

    /**
     * Chain identity check: every host must report `expected` (default: client.expectedGenesis, the pinned genesis of
     * client.network) as block 0. On mainnet only the mainnet genesis is accepted and two verified hosts are ALWAYS required.
     * A "/signet/" in the URL is a naming convention, not proof; this reads the chain itself. A host that answers
     * with another genesis is a hard error (a mainnet or testnet explorer behind a signet-looking URL). A host that
     * cannot be verified (transport error, 4xx/5xx, not a block hash) is DROPPED from this client, so the fallback
     * logic can never route a request to an unverified host; no verified host left is an error.
     * With { requireDual: true }, fewer than 2 verified hosts is also an error (and client.hosts is NOT mutated).
     * Call once before any other request. Returns { genesis, verified: [host], dropped: [{host, reason}] }.
     */
    async verifyChain(expected = client.expectedGenesis, opts = {}) {
      const want = String(expected).toLowerCase();
      // Mainnet: the pinned genesis only, and two verified hosts ALWAYS (a single explorer could lie about real money).
      if (network === 'mainnet' && want !== MAINNET_GENESIS) {
        throw new ApiError(`mainnet client: refusing to verify against ${want}; the only accepted genesis is ${MAINNET_GENESIS}`, {});
      }
      const requireDual = network === 'mainnet' ? true : !!(opts && opts.requireDual);
      const verifiedRaw = [];
      const dropped = [];
      for (const host of hosts.slice()) {
        const safeHost = redactUrl(host);
        let t;
        try {
          t = (await once(host, '/block-height/0', { method: 'GET' })).trim().toLowerCase();
        } catch (e) {
          dropped.push({ host: safeHost, reason: e.message });
          continue;
        }
        if (!/^[0-9a-f]{64}$/.test(t)) {
          dropped.push({ host: safeHost, reason: `block 0 is not a block hash: ${t.slice(0, 50)}` });
          continue;
        }
        if (t !== want) {
          throw new ApiError(
            network === 'mainnet'
              ? `API host ${safeHost} reports genesis ${t}, not the mainnet genesis ${want}: it is not Bitcoin mainnet. Refusing to use it.`
              : `API host ${safeHost} reports genesis ${t}, not the signet genesis ${want}: it is not Bitcoin signet. ` +
                  'Refusing to use it on a signet run.',
            { url: safeHost }
          );
        }
        verifiedRaw.push(host);
      }
      if (!verifiedRaw.length) {
        throw new ApiError(`no API host could be verified as ${network} (${dropped.map((d) => `${d.host}: ${d.reason}`).join('; ')})`, {});
      }
      if (requireDual && verifiedRaw.length < 2) {
        throw new ApiError(
          `dual-explorer corroboration required, but only ${verifiedRaw.length} ${network} host(s) verified` +
            (dropped.length ? ` (dropped: ${dropped.map((d) => `${d.host}: ${d.reason}`).join('; ')})` : ''),
          {}
        );
      }
      hosts.splice(0, hosts.length, ...verifiedRaw);
      const verified = verifiedRaw.map(redactUrl);
      client.hosts = verified.slice();
      client.dualVerified = verified.length >= 2;
      client.droppedHosts = dropped.slice();
      client.chainVerified = { genesis: want, hosts: verified.slice() };
      return { genesis: want, verified, dropped };
    },

    /**
     * POST raw hex. Verifies raw tx decodes and returned txid === Transaction.fromHex(hex).getId().
     * When >= 2 hosts are active, fans out POST /tx to ALL hosts in parallel (treating "already in
     * block chain|mempool|txn-already-known" on a second host as idempotent success when at least
     * one host accepts) so a malicious primary cannot silently blackhole a claim or refund.
     */
    async broadcast(hex) {
      if (typeof hex !== 'string' || !/^([0-9a-f]{2})+$/i.test(hex)) throw new Error('broadcast: not a hex string');
      let expectedTxid;
      try {
        expectedTxid = bitcoin.Transaction.fromHex(hex).getId();
      } catch (e) {
        throw new Error(`broadcast: invalid raw transaction hex: ${e.message}`);
      }
      client.lastBroadcast = null;
      const active = hosts.slice();
      if (!active.length) throw new ApiError('no verified API hosts available');

      const postOne = async (host) => {
        const safeHost = redactUrl(host);
        try {
          const t = (await once(host, '/tx', { method: 'POST', body: hex, headers: { 'content-type': 'text/plain' } })).trim();
          if (!isTxid(t)) {
            throw new ApiError(`broadcast (${safeHost}): unexpected response: ${t.slice(0, 200)}`, {
              url: redactUrl(host + '/tx'),
              body: t,
              ambiguous: true,
            });
          }
          if (t.toLowerCase() !== expectedTxid) {
            throw new ApiError(`broadcast (${safeHost}): returned txid ${t.toLowerCase()} disagrees with raw tx ${expectedTxid}`, {
              url: redactUrl(host + '/tx'),
              body: t,
              ambiguous: true,
            });
          }
          return { host: safeHost, ok: true, alreadyKnown: false, ambiguous: false, error: null };
        } catch (e) {
          const bodyOrMsg = (e && (e.body || e.message)) || '';
          const alreadyKnown = e instanceof ApiError && ALREADY_KNOWN_RE.test(bodyOrMsg);
          const ambiguous =
            !(e instanceof ApiError) ||
            e.status >= 500 ||
            e.status === 408 ||
            e.status === undefined ||
            e.ambiguous === true;
          if (e && ambiguous) e.ambiguous = true;
          return { host: safeHost, ok: false, alreadyKnown, ambiguous, error: e };
        }
      };

      if (active.length === 1) {
        const outcome = await postOne(active[0]);
        if (outcome.ok) {
          client.lastBroadcast = { txid: expectedTxid, accepted: [outcome.host], alreadyKnown: [], failed: [], warnings: [] };
          return expectedTxid;
        }
        throw outcome.error;
      }

      // >= 2 hosts active: fan out POST /tx to ALL hosts in parallel.
      const outcomes = await Promise.all(active.map(postOne));
      const accepted = outcomes.filter((o) => o.ok);
      if (accepted.length > 0) {
        const alreadyKnown = outcomes.filter((o) => !o.ok && o.alreadyKnown);
        const failed = outcomes.filter((o) => !o.ok && !o.alreadyKnown);
        const warnings = failed.map((o) => `broadcast to ${o.host} failed: ${o.error.message}`);
        client.lastBroadcast = {
          txid: expectedTxid,
          accepted: accepted.map((o) => o.host),
          alreadyKnown: alreadyKnown.map((o) => o.host),
          failed: failed.map((o) => ({ host: o.host, status: o.error.status ?? null, message: o.error.message })),
          warnings,
        };
        return expectedTxid;
      }

      const anyAmbiguous = outcomes.some((o) => o.ambiguous);
      const primaryErr = (outcomes.find((o) => o.error instanceof ApiError) || outcomes[0]).error;
      const perHost = outcomes.map((o) => ({
        host: o.host,
        status: o.error && o.error.status !== undefined ? o.error.status : null,
        ambiguous: o.ambiguous,
        message: o.error ? o.error.message : 'unknown error',
      }));
      if (primaryErr instanceof ApiError) {
        primaryErr.ambiguous = anyAmbiguous;
        primaryErr.perHost = perHost;
        throw primaryErr;
      }
      const err = new ApiError(
        `broadcast failed on all hosts: ${perHost.map((p) => `${p.host}: ${p.message}`).join('; ')}`,
        { ambiguous: anyAmbiguous, perHost }
      );
      throw err;
    },
  };
  return client;
}

/**
 * Pick the estimate for `target`, or the nearest lower target, or the lowest-numbered target available.
 * Fails closed (throws ApiError) on empty maps or missing/non-finite/non-positive values.
 */
function pickEstimate(map, target) {
  if (!isPlainObject(map)) throw new ApiError('fee-estimates is not a plain object');
  const keys = Object.keys(map)
    .map(Number)
    .filter((k) => Number.isFinite(k) && k > 0)
    .sort((a, b) => a - b);
  if (!keys.length) throw new ApiError('fee-estimates returned no confirmation targets (empty map)');
  let best = keys[0];
  for (const k of keys) if (k <= target) best = k;
  const raw = map[best];
  if (typeof raw !== 'number' && !(typeof raw === 'string' && raw.trim() !== '')) {
    throw new ApiError(`fee-estimates target ${best} has non-numeric rate: ${JSON.stringify(raw)}`);
  }
  const v = Number(raw);
  if (!Number.isFinite(v) || v <= 0) {
    throw new ApiError(`fee-estimates target ${best} has invalid rate: ${raw}`);
  }
  return v;
}

/**
 * Integer sat/vB in [FEE_RATE_FLOOR, maxFeeRate].
 * Fails closed (throws ApiError) on non-finite or non-positive values instead of falling back to 1 sat/vB.
 */
function clampFeeRate(rate, maxFeeRate = DEFAULT_FEE_RATE_CAP) {
  const cap = validateMaxFeeRate(maxFeeRate);
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) {
    throw new ApiError(`invalid fee rate estimate: ${rate} (must be a positive finite number)`);
  }
  const r = Math.ceil(rate);
  return Math.min(cap, Math.max(FEE_RATE_FLOOR, r));
}

module.exports = {
  createClient,
  assertApiBase,
  assertSignetBase,
  redactUrl,
  clampFeeRate,
  pickEstimate,
  validateMaxFeeRate,
  ApiError,
  DEFAULT_PRIMARY,
  DEFAULT_FALLBACK,
  MAINNET_PRIMARY,
  MAINNET_FALLBACK,
  FEE_RATE_FLOOR,
  DEFAULT_FEE_RATE_CAP,
  FEE_RATE_CAP,
  MAX_FEE_RATE_CAP,
  DEFAULT_FEE_TARGET,
  DEFAULT_MAX_TIP_SKEW,
  DEFAULT_MAX_TIP_AGE_SECS,
  MAX_RESPONSE_BYTES,
  SIGNET_GENESIS,
  MAINNET_GENESIS,
};
