#!/usr/bin/env node
/*
 * Live-run tooling for the Bitcoin side of a NOID <-> BTC swap. SIGNET by default; MAINNET via `--network mainnet` or `BTC_NETWORK=mainnet` (v0.6.0+).
 *
 *   node scripts/live.js <command> [flags]        (run from btc/)
 *
 * Commands: keygen, address, balance, tip, lock, status, claim, refund,
 * sweep, broadcast, watch. See "Live run (signet & mainnet)" in btc/README.md.
 *
 * No local node: reads and broadcasts go through a public explorer REST API
 * (src/esplora.js; signet: mempool.space/signet + blockstream.info/signet; mainnet: mempool.space + blockstream.info).
 *
 * Environment:  BTC_NETWORK            optional network selector: signet|testnet or mainnet|bitcoin (must agree with --network if both are set)
 *               BTC_API_URL            primary API base (must match selected network)
 *               BTC_API_FALLBACK_URL   fallback API base (same rule; "" disables on signet, refused on mainnet where dual verified hosts are mandatory)
 *
 * Mainnet (src/network.js BTC_MAINNET_ENABLED = true as of v0.6.0): signet stays the default and mainnet is NEVER
 * selected implicitly; pass `--network mainnet` or `BTC_NETWORK=mainnet`. If BTC_MAINNET_ENABLED is switched back to
 * false, mainnet fails closed with MAINNET_DISABLED unless a programmatic caller sets ctx.allowMainnetForTest === true.
 * On mainnet every command demands two verified explorers (`requireDual` forced), pinned mainnet genesis, lock sats
 * within [10_000, 25_000_000], claim `--min-confirmations >= 3` with `--ignore-cutoff` and `--allow-unconfirmed`
 * refused, default `--max-fee-rate 200`, `0x80` WIF keys and `bc1...` addresses only (cross-network keys, addresses,
 * endpoints, and swap files are refused both ways).
 *
 * Safety:
 *   - Chain guard everywhere: keys (WIF version byte, 0600 mode on POSIX),
 *     addresses (bech32 HRP "tb" on signet / "bc" on mainnet, BIP-173 single-case) and API bases
 *     must match the selected network. Cross-network inputs and unsupported networks are refused with an
 *     explicit error. BTC_NETWORK other than signet|testnet|mainnet|bitcoin (or conflicting with --network) is refused.
 *   - The chain itself is checked, not only the URL: before any request each API host must report the pinned genesis
 *     hash for the selected network (public signet genesis on signet; mainnet genesis on mainnet) as block 0
 *     (client.verifyChain). A host that cannot be verified is dropped; a host on another chain is a hard error.
 *     On mainnet two distinct verified hosts are always mandatory (`requireDual` forced); when >= 2 verified hosts
 *     are configured (or --require-dual is passed), tip height skew, tip header timestamp freshness (F5), raw
 *     funding tx hex, confirmation depth, and outspend are corroborated across ALL verified hosts.
 *   - lock / claim / refund / sweep / broadcast are DRY RUNS by default: they build,
 *     sign, self-check and print the hex, but send nothing. Add --send to
 *     broadcast. Double-lock is guarded via --lock-record (or ${swap}.lock-sent)
 *     and HTLC address UTXO checks. Nothing is ever sent twice (no retry on a 4xx).
 *   - A private key is only ever read from a 0600 key file and is never printed.
 *     The swap secret is read from --secret-file or stdin, never from argv,
 *     and never printed. (The claim hex necessarily contains it: that IS the
 *     reveal. Treat the claim hex as the secret until you broadcast it. For
 *     that reason `broadcast` refuses a claim hex given on argv: use --hex-file
 *     or stdin.) `status` / `watch` print a revealed preimage only with
 *     --print-secret, and never write it to a file.
 *   - The signing key must be the role's key in the script (claim: Alice, refund and lock: Bob); uncompressed keys
 *     and wrong-network keys (e.g. mainnet keys on signet, signet/testnet keys on mainnet) are refused.
 *   - Fee ladder (claim, refund, sweep): the fee rate must be >= the explorer's estimate for a 2-block target (fail-closed
 *     on empty/invalid estimates), clamped to [1, --max-fee-rate] (default 50 on signet / 200 on mainnet, configurable 1..2000), also in
 *     a dry run. `--replace` re-sends the SAME spend (same input, same payout script, same locktime) at a higher fee:
 *     the pending spend is found through the explorer, must signal RBF, and the new fee must raise the fee by at least
 *     the BIP-125 increment (1 sat/vB of the new size) and the rate by 1 sat/vB. An initial claim is refused past
 *     T_b - 6 unless --ignore-cutoff (signet only; refused on mainnet); `claim --replace` of a verified pending claim is allowed past T_b - 6 with a
 *     warning because the secret is already public in the mempool. At tip >= T_b, `refund` with a conflicting
 *     unconfirmed claim in the mempool builds a competing RBF refund and surfaces the detected preimage hash.
 *   - Alice's claim needs the funding to have >= 3 confirmations (design 3.3 step 9'), unless --min-confirmations lowers it (signet only; mainnet enforces >= 3).
 *   - Tied to the swap file (--swap FILE, read-only; sealed secrets are never read or logged): for `BtcSwapFile`
 *     (`chain === "btc"`, produced by `swap-cli btc`), validates network/profile parity, recomputes `redeem_script_hex`
 *     and `p2wsh_address`, and binds hashlock, pubkeys, locktime, sats, role, phase, `equiv_verified`,
 *     `noid_funded_final`, and `pending_intent`. Legacy NOID<->ETH swap files (`chain !== "btc"`) remain read-only
 *     compatible on signet only (with a warning, since they carry no Bitcoin terms) and are strictly refused on mainnet.
 *
 * This file is also a module: every command is an async function
 * (ctx, args) -> object, where ctx = { client, network, stdin?, sleep?, log? }
 * so tests can drive it with a mocked API client. args use camelCase keys.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bitcoin = require('bitcoinjs-lib');
bitcoin.initEccLib(require('tiny-secp256k1')); // needed to validate/encode taproot (tb1p...) addresses
const htlc = require('../src/htlc');
const fund = require('../src/fund');
const { checkHtlcSpend, extractPreimage } = require('../src/verify');
const esplora = require('../src/esplora');

const { resolveNetwork, NETWORK_PROFILES, assertNetworkAllowed } = require('../src/network');

const NETWORK_NAME = 'signet'; // the default network (backwards compatible export)
const NETWORK = resolveNetwork(NETWORK_NAME);
/** Alice must not broadcast her claim once the tip is within this many blocks of T_b (design §3.3 step 10'). */
const CLAIM_CUTOFF_BLOCKS = 6;
/** Bob's lock must leave Alice at least this many blocks (design §3.3 step 9'; matches btc_params). */
const MIN_LOCK_BLOCKS = 12;
const BTC_PROFILE_MIN_LOCK_BLOCKS = Object.freeze({
  'btc-mainnet': 12,
  'btc-signet': 12,
  'btc-regtest': 5,
});
/** Profile maximum BTC locktime spans (`t_b_offset_blocks` in `swap-cli/src/btc_params.rs`). */
const BTC_PROFILE_MAX_LOCK_BLOCKS = Object.freeze({
  'btc-mainnet': 24,
  'btc-signet': 18,
  'btc-regtest': 12,
});
const BTC_NETWORK_MAX_LOCK_BLOCKS = Object.freeze({
  mainnet: 24,
  signet: 18,
  regtest: 12,
});
const MAX_LOCK_BLOCKS = 24; // Hard upper bound matching BTC_MAINNET.t_b_offset_blocks (never allow 4,320-block trap)

function resolveLockBlockBounds(sw, net) {
  const profile = sw && typeof sw.profile === 'string' ? sw.profile.trim().toLowerCase() : '';
  const netName = net && typeof net.name === 'string' ? net.name.trim().toLowerCase() : 'signet';
  const maxBlocks = Object.prototype.hasOwnProperty.call(BTC_PROFILE_MAX_LOCK_BLOCKS, profile)
    ? BTC_PROFILE_MAX_LOCK_BLOCKS[profile]
    : Object.prototype.hasOwnProperty.call(BTC_NETWORK_MAX_LOCK_BLOCKS, netName)
      ? BTC_NETWORK_MAX_LOCK_BLOCKS[netName]
      : MAX_LOCK_BLOCKS;
  const minBlocks = Object.prototype.hasOwnProperty.call(BTC_PROFILE_MIN_LOCK_BLOCKS, profile)
    ? BTC_PROFILE_MIN_LOCK_BLOCKS[profile]
    : netName === 'regtest'
      ? 5
      : MIN_LOCK_BLOCKS;
  return { minBlocks, maxBlocks, label: profile || netName };
}

/**
 * Atomically update `observed_funding_txid` and `observed_funding_vout` in a `BtcSwapFile`
 * after a successful RBF `lock --replace --send` broadcast so Bob tracks T2 immediately (P1-1).
 */
function updateSwapFileFundingOutpoint(swapFilePath, { hashlock, txid, vout }) {
  const abs = path.resolve(swapFilePath);
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new UserError(`refusing to update non-regular or symlink swap file ${abs}`);
  }
  const raw = JSON.parse(fs.readFileSync(abs, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.chain !== 'btc') {
    throw new UserError(`cannot update outpoint: ${abs} is not a BTC swap file`);
  }
  const fileHash = raw.public && typeof raw.public.hashlock === 'string'
    ? raw.public.hashlock.replace(/^0x/i, '').toLowerCase()
    : '';
  if (!fileHash || fileHash !== String(hashlock).replace(/^0x/i, '').toLowerCase()) {
    throw new UserError(`cannot update outpoint: ${abs} hashlock disagrees with replacement tx`);
  }
  raw.observed_funding_txid = txidArg('replacement txid', txid);
  raw.observed_funding_vout = uint('replacement vout', vout, { min: 0 });
  writeAtomic0600(abs, JSON.stringify(raw, null, 2) + '\n');
  return { file: abs, txid: raw.observed_funding_txid, vout: raw.observed_funding_vout };
}
/** Alice's claim needs the funding at least this deep (design §3.3 step 9': k_fund = 3). */
const K_FUND = 3;
/** BIP-125 incremental relay fee: a replacement must pay this many sat/vB more (new size) than the one it replaces. */
const RBF_INCREMENT = 1;
const SWAP_FILE_VERSION = 1;
const MAX_SWAP_FILE_BYTES = 1024 * 1024;
// Settled/terminal phases of swap-cli: the swap is over, no new lock or claim may start under its file (including 'done', whose secret is already public).
const TERMINAL_PHASES = { alice: new Set(['done', 'refunded', 'lost', 'aborted']), bob: new Set(['done', 'refunded', 'aborted']) };
const BTC_PHASES = new Set(['created', 'noid_funded', 'btc_locked', 'btc_claimed', 'settled', 'refunded', 'aborted', 'lost']);
const BTC_TERMINAL_PHASES = new Set(['settled', 'refunded', 'aborted', 'lost']);
const BTC_PROFILE_NETWORK = { 'btc-signet': 'signet', 'btc-regtest': 'regtest', 'btc-mainnet': 'mainnet' };
const BTC_INTENT_KINDS = new Set(['lock_btc', 'reveal_btc', 'refund_btc']);
const BTC_INTENT_FOR_CMD = { lock: 'lock_btc', claim: 'reveal_btc', refund: 'refund_btc' };

class UserError extends Error {}

// ---------------------------------------------------------------- guards

function sha256(b) {
  return crypto.createHash('sha256').update(b).digest();
}
/** Hashlocks of the two public test vectors (eth/README 32 zero bytes; PROJECT.md 00 01 .. 1f). Never lock real coins under them. */
const FORBIDDEN_HASHLOCKS = new Set([
  sha256(Buffer.alloc(32, 0)).toString('hex'),
  sha256(Buffer.from([...Array(32).keys()])).toString('hex'),
]);

function need(args, key, flag) {
  if (args[key] === undefined || args[key] === null || args[key] === '') {
    throw new UserError(`missing required --${flag || key.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())}`);
  }
  return args[key];
}
function hex32(name, v) {
  const s = String(v).replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{64}$/.test(s)) throw new UserError(`${name} must be 64 hex chars (32 bytes), with or without 0x`);
  return s.toLowerCase();
}
function hexPub(name, v) {
  const s = String(v).replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{66}$/.test(s)) throw new UserError(`${name} must be a 33-byte compressed pubkey (66 hex chars)`);
  return s.toLowerCase();
}
function uint(name, v, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const s = String(v);
  if (!/^\d+$/.test(s)) throw new UserError(`${name} must be a non-negative decimal integer`);
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new UserError(`${name} must be in [${min}, ${max}] (got ${s})`);
  return n;
}
function txidArg(name, v) {
  const s = String(v).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(s)) throw new UserError(`${name} must be a 64-hex txid`);
  return s;
}

/**
 * The network one command runs on: args.network / ctx.network (they must agree when both are given), default signet.
 * `assertNetworkAllowed` makes mainnet fail-closed; only ctx.allowMainnetForTest === true (never a flag, never the environment)
 * lets a programmatic caller through. Returns { name, NET, profile, allowMainnetForTest }.
 */
function commandNet(ctx, args) {
  const norm = (v) => (v === undefined || v === null ? undefined : String(v).trim().toLowerCase());
  const fromCtx = norm(ctx && ctx.network);
  const fromArgs = norm(args && args.network);
  if (fromCtx !== undefined && fromArgs !== undefined && fromCtx !== fromArgs) {
    throw new UserError(`--network "${fromArgs}" disagrees with the network of this run ("${fromCtx}"); refusing`);
  }
  const requested = fromArgs !== undefined ? fromArgs : fromCtx !== undefined ? fromCtx : NETWORK_NAME;
  const allowMainnetForTest = !!ctx && ctx.allowMainnetForTest === true;
  let name;
  try {
    name = assertNetworkAllowed(requested, { allowMainnetForTest });
  } catch (e) {
    throw new UserError(e.message);
  }
  return { name, NET: resolveNetwork(name), profile: NETWORK_PROFILES[name], allowMainnetForTest };
}

/**
 * Mainnet guardrails that need no network, applied before the first request (so also in a dry run). Signet keeps its own
 * rules unchanged. kind: 'claim' | 'refund' | 'lock' | other.
 */
function enforceMainnetGuardrails(net, kind, args) {
  if (net.name !== 'mainnet') return;
  if (kind === 'claim') {
    if (args.minConfirmations !== undefined) {
      const mc = uint('--min-confirmations', args.minConfirmations, { min: 1 });
      if (mc < net.profile.minConfirmations) {
        throw new UserError(`refusing: --min-confirmations ${mc} is below ${net.profile.minConfirmations}; mainnet always waits for ${net.profile.minConfirmations} confirmations before Alice reveals`);
      }
    }
    if (args.allowUnconfirmed) {
      throw new UserError('refusing: --allow-unconfirmed on a mainnet claim would reveal the secret before the funding is confirmed');
    }
    if (args.ignoreCutoff) {
      throw new UserError(`refusing: --ignore-cutoff on a mainnet claim; past T_b - ${net.profile.claimCutoffBlocks} Bob's refund may win and he would keep the BTC AND learn the secret`);
    }
  }
}

/** Mainnet lock amount: strictly within the profile's [minLockSats, maxLockSats]. Signet keeps its existing rules. */
function assertLockSatsForNet(net, amount) {
  if (net.name !== 'mainnet') return;
  if (amount < net.profile.minLockSats || amount > net.profile.maxLockSats) {
    throw new UserError(`refusing: --amount-sats ${amount} is outside the mainnet lock range [${net.profile.minLockSats}, ${net.profile.maxLockSats}] sats`);
  }
}

/**
 * Address for the given network: signet keeps assertSignetAddress; mainnet is strictly BIP-173/350 single-case bc1...,
 * valid under the mainnet parameters (tb1, bcrt1, legacy 1/3 and m/n/2 forms and mixed case are refused).
 */
function assertAddressForNetwork(name, addr, networkName = 'signet') {
  if (networkName === 'signet') return assertSignetAddress(name, addr);
  if (networkName !== 'mainnet') throw new UserError(`${name}: unsupported network ${JSON.stringify(String(networkName).slice(0, 40))}`);
  if (typeof addr !== 'string') throw new UserError(`${name}: not an address`);
  const raw = addr.trim();
  if (/^(tb1|bcrt1)/i.test(raw)) throw new UserError(`${name} "${raw}" is a signet/testnet/regtest address; this run is on mainnet (bc1...)`);
  if (/^[13mn2]/.test(raw)) throw new UserError(`${name} "${raw}" is a legacy (base58) address; use a bech32 bc1... address`);
  // BIP-173: bech32 / bech32m strings must be either all lowercase or all uppercase, never mixed.
  if (/[a-z]/.test(raw) && /[A-Z]/.test(raw)) {
    throw new UserError(`${name} "${raw}" mixes upper and lower case (invalid per BIP-173)`);
  }
  const a = raw.toLowerCase();
  if (!/^bc1[0-9a-z]+$/.test(a)) throw new UserError(`${name} "${raw}" is not a mainnet bech32 address (bc1...)`);
  try {
    bitcoin.address.toOutputScript(a, resolveNetwork('mainnet'));
  } catch (e) {
    throw new UserError(`${name} "${raw}" is not a valid mainnet address: ${e.message}`);
  }
  return a;
}

/** Signet/testnet bech32 only ("tb1..." or all-uppercase "TB1..." per BIP-173); mixed case, mainnet, regtest and legacy forms are refused. */
function assertSignetAddress(name, addr) {
  if (typeof addr !== 'string') throw new UserError(`${name}: not an address`);
  const raw = addr.trim();
  if (/^(bc1|[13])/i.test(raw)) {
    throw new UserError(
      `${name} "${raw}" is a Bitcoin MAINNET address, but this run is on signet (tb1...). Pass --network mainnet to operate on mainnet.`
    );
  }
  if (/^bcrt1/i.test(raw)) throw new UserError(`${name} "${raw}" is a regtest address; signet (tb1...) only`);
  if (/^[mn2]/.test(raw)) throw new UserError(`${name} "${raw}" is a legacy testnet address; use a bech32 tb1... address`);
  // BIP-173: bech32 / bech32m strings must be either all lowercase or all uppercase, never mixed.
  if (/[a-z]/.test(raw) && /[A-Z]/.test(raw)) {
    throw new UserError(`${name} "${raw}" mixes upper and lower case (invalid per BIP-173)`);
  }
  const a = raw.toLowerCase();
  if (!/^tb1[0-9a-z]+$/.test(a)) throw new UserError(`${name} "${raw}" is not a signet bech32 address (tb1...)`);
  try {
    bitcoin.address.toOutputScript(a, NETWORK);
  } catch (e) {
    throw new UserError(`${name} "${raw}" is not a valid signet address: ${e.message}`);
  }
  return a;
}

const verifiedClients = new WeakSet();
const clientVerifyMeta = new WeakMap();

function clientDowngradeWarnings(client) {
  const m = client ? clientVerifyMeta.get(client) : null;
  return m && Array.isArray(m.downgradeWarnings) ? m.downgradeWarnings.slice() : [];
}

function clientBroadcastWarnings(client) {
  return client && client.lastBroadcast && Array.isArray(client.lastBroadcast.warnings)
    ? client.lastBroadcast.warnings.slice()
    : [];
}

/**
 * The API client, guarded for `networkName`: every URL valid for the network, the client built for it (client.network), and
 * (once per client) every host proven to be on that chain by its genesis hash. On mainnet two verified hosts are ALWAYS required.
 */
async function ensureClientVerified(client, networkName, { requireDual: requireDualOpt = false, log } = {}) {
  if (!client) throw new UserError('no API client');
  if (networkName !== 'signet' && networkName !== 'mainnet') throw new UserError(`unsupported network ${JSON.stringify(String(networkName).slice(0, 40))}`);
  const profile = NETWORK_PROFILES[networkName];
  const requireDual = networkName === 'mainnet' ? true : !!requireDualOpt;
  // A client built for another network is refused; a legacy client without the field is treated as signet only.
  if (client.network !== undefined ? client.network !== networkName : networkName !== 'signet') {
    throw new UserError(`the API client was built for ${client.network === undefined ? 'no declared network' : `"${client.network}"`}, not ${networkName}; refusing`);
  }
  try {
    esplora.assertApiBase(client.base, networkName);
    if (client.fallback) esplora.assertApiBase(client.fallback, networkName, 'fallback API base URL');
    if (Array.isArray(client.hosts)) {
      for (const h of client.hosts) esplora.assertApiBase(h, networkName, 'API host URL');
    }
  } catch (e) {
    throw new UserError(e.message);
  }
  if (!verifiedClients.has(client)) {
    if (typeof client.verifyChain !== 'function') throw new UserError('the API client cannot verify the chain (no verifyChain); refusing');
    let res;
    try {
      res = await client.verifyChain(profile.genesis, { requireDual });
    } catch (e) {
      throw new UserError(`chain check failed: ${e.message}`);
    }
    const verifiedHosts = Array.isArray(client.hosts)
      ? client.hosts
      : res && Array.isArray(res.verified)
        ? res.verified
        : [];
    if (requireDual && verifiedHosts.length < 2) {
      throw new UserError(
        `--require-dual: need at least 2 distinct verified ${networkName} explorers, but only ${verifiedHosts.length} verified`
      );
    }
    const dropped = res && Array.isArray(res.dropped) ? res.dropped : [];
    const initialCount = Number.isInteger(client.initialHostCount)
      ? client.initialHostCount
      : verifiedHosts.length + dropped.length;
    const downgradeWarnings = [];
    if (initialCount >= 2 && dropped.length > 0 && verifiedHosts.length < 2) {
      const surviving = verifiedHosts[0] ? esplora.redactUrl(verifiedHosts[0]) : 'unknown';
      const droppedDesc = dropped.map((d) => `${esplora.redactUrl(d.host)} (${d.reason})`).join('; ');
      const warn = `dual-explorer downgrade to single host (${surviving}): dropped ${droppedDesc}; pass --require-dual to fail closed`;
      downgradeWarnings.push(warn);
      const emit = log || ((m) => process.stderr.write(m + '\n'));
      emit(`warning: ${warn}`);
    }
    clientVerifyMeta.set(client, {
      dualVerified: verifiedHosts.length >= 2,
      droppedHosts: dropped.slice(),
      downgradeWarnings,
    });
    verifiedClients.add(client);
  } else if (requireDual) {
    const verifiedHosts = Array.isArray(client.hosts) ? client.hosts : [];
    if (verifiedHosts.length < 2) {
      throw new UserError(
        `--require-dual: need at least 2 distinct verified ${networkName} explorers, but only ${verifiedHosts.length} verified`
      );
    }
  }
  return client;
}

/** The ctx's API client, guarded for the command's network (see ensureClientVerified). */
async function requireClient(ctx, args, net = commandNet(ctx, args)) {
  if (!ctx || !ctx.client) throw new UserError('no API client');
  return ensureClientVerified(ctx.client, net.name, { requireDual: !!(args && args.requireDual), log: ctx.log });
}

function hasDual(client) {
  return Array.isArray(client.hosts) && client.hosts.length >= 2 && typeof client.dualTipAndFreshness === 'function';
}

async function fetchTipInfo(client, ctx) {
  if (typeof client.dualTipAndFreshness === 'function') {
    const opts = ctx && ctx.nowSecs !== undefined ? { nowSecs: ctx.nowSecs } : {};
    return client.dualTipAndFreshness(opts);
  }
  const tipHeight = await client.tipHeight();
  return {
    tipHeight,
    minTipHeight: tipHeight,
    maxTipHeight: tipHeight,
    skew: 0,
    dualVerified: false,
    headerTimeChecked: false,
    hosts: [],
  };
}

async function fetchAddressUtxos(client, address, { mode = 'spendable' } = {}) {
  if (hasDual(client) && typeof client.dualAddressUtxos === 'function') {
    const res = await client.dualAddressUtxos(address);
    return mode === 'union' ? res.union : res.intersection;
  }
  return client.addressUtxos(address);
}

async function fetchAddressTxCount(client, address) {
  if (hasDual(client) && typeof client.dualAddressInfo === 'function') {
    const res = await client.dualAddressInfo(address);
    return res ? res.txCount : null;
  }
  if (typeof client.addressInfo === 'function') {
    const res = await client.addressInfo(address);
    return res ? res.txCount : null;
  }
  return null;
}

async function fetchOutspend(client, txid, vout) {
  if (hasDual(client) && typeof client.dualOutspend === 'function') {
    return client.dualOutspend(txid, vout);
  }
  return client.outspend(txid, vout);
}

// ---------------------------------------------------------------- keys

/** Atomically write a 0600 file via a same-directory temp file + hard-link (exclusive) or rename. */
function writeAtomic0600(file, content, { exclusive = false } = {}) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmpFile = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmpFile, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, content, 0, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    if (exclusive) {
      try {
        // POSIX-atomic exclusive publish: fails with EEXIST even on concurrent races or dangling symlinks.
        fs.linkSync(tmpFile, file);
        fs.unlinkSync(tmpFile);
      } catch (linkErr) {
        if (linkErr && (linkErr.code === 'EXDEV' || linkErr.code === 'EPERM' || linkErr.code === 'ENOSYS')) {
          try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
          let exFd;
          try {
            exFd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
            if (process.platform !== 'win32') fs.fchmodSync(exFd, 0o600);
            fs.writeSync(exFd, content, 0, 'utf8');
            fs.fsyncSync(exFd);
            fs.closeSync(exFd);
            exFd = undefined;
          } finally {
            if (exFd !== undefined) {
              try { fs.closeSync(exFd); } catch { /* ignore */ }
            }
          }
        } else {
          throw linkErr;
        }
      }
    } else {
      fs.renameSync(tmpFile, file);
    }
  } catch (e) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
    throw e;
  }
}

/** Write a fresh WIF for the command's network (signet by default) atomically (0600 temp file + POSIX linkSync, never overwrite). Prints address + pubkey only. */
async function keygen(ctx, args) {
  const net = commandNet(ctx, args);
  const file = path.resolve(need(args, 'out'));
  try {
    fs.lstatSync(file);
    throw new UserError(`refusing to overwrite existing file ${file}`);
  } catch (e) {
    if (e instanceof UserError) throw e;
    if (e.code !== 'ENOENT') throw e;
  }
  const kp = htlc.randomKeyPair(net.NET);
  try {
    writeAtomic0600(file, kp.toWIF() + '\n', { exclusive: true });
  } catch (e) {
    if (e.code === 'EEXIST') throw new UserError(`refusing to overwrite existing file ${file}`);
    throw e;
  }
  const me = fund.p2wpkh(kp.publicKey, net.NET);
  return { network: net.name, address: me.address, pubkey: Buffer.from(kp.publicKey).toString('hex'), keyFile: file };
}

function looksLikeRawWif(s) {
  const t = String(s || '').trim();
  return /^[5KLc9][1-9A-HJ-NP-Za-km-z]{49,51}$/.test(t);
}

function looksLikeRawHex32(s) {
  const t = String(s || '').trim();
  return /^(0x)?[0-9a-f]{64}$/i.test(t);
}

/**
 * Read a sensitive local file via openSync + fstatSync. Enforces regular file and POSIX 0600/0400
 * permissions ((stat.mode & 0o077) === 0), and never echoes raw WIF/64-hex material on ENOENT.
 */
function readPrivateFile(rawPath, label) {
  const rawStr = String(rawPath || '').trim();
  const file = path.resolve(rawStr);
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new UserError(`${label} is not a regular file: ${file}`);
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
      const perm = (stat.mode & 0o777).toString(8).padStart(4, '0');
      throw new UserError(`${label} ${file} has insecure permissions ${perm} (group/other accessible); run: chmod 600 ${file}`);
    }
    return fs.readFileSync(fd, 'utf8');
  } catch (e) {
    if (e instanceof UserError) throw e;
    if (e.code === 'ENOENT') {
      if (looksLikeRawWif(rawStr) || looksLikeRawHex32(rawStr)) {
        throw new UserError(`${label} not found: pass a file path, never raw private key or secret material on the command line`);
      }
      throw new UserError(`${label} not found: ${file}`);
    }
    throw e;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * Load a key file (one WIF line) for `networkName` ('signet' by default). Refuses group/world-readable files on POSIX,
 * a WIF of the other network (decoded strictly with the network's version byte: 0xef on signet, 0x80 on mainnet) and uncompressed
 * keys. The error never shows the key.
 */
function loadKey(keyFile, networkName = 'signet') {
  if (networkName !== 'signet' && networkName !== 'mainnet') throw new UserError(`unsupported network ${JSON.stringify(String(networkName).slice(0, 40))}`);
  if (!keyFile) throw new UserError('missing required --key-file');
  const file = path.resolve(String(keyFile));
  // A symbolic link is refused (the permission check below would judge the target, not the name the operator gave).
  let isLink = false;
  try {
    isLink = fs.lstatSync(file).isSymbolicLink();
  } catch {
    /* a missing file is reported by readPrivateFile */
  }
  if (isLink) throw new UserError(`key file ${file} is a symbolic link; refusing (give the real 0600 file)`);
  const wif = readPrivateFile(keyFile, 'key file').trim();
  if (!/^[5KLc9]/.test(wif) || wif.length < 51) throw new UserError(`key file ${file} does not contain a WIF`);
  let kp;
  if (networkName === 'signet') {
    if (/^[5KL]/.test(wif)) {
      throw new UserError(`key file ${file} holds a MAINNET private key (WIF prefix ${wif[0]}). Signet keys only: use keygen.`);
    }
    try {
      kp = htlc.keyPairFromWif(wif, resolveNetwork('signet'));
    } catch (e) {
      throw new UserError(`key file ${file}: not a signet/testnet WIF (${e.message})`);
    }
  } else {
    if (/^[c9]/.test(wif)) {
      throw new UserError(`key file ${file} holds a SIGNET/testnet private key (WIF prefix ${wif[0]}); a mainnet run needs a mainnet (0x80) key. Use keygen.`);
    }
    try {
      kp = htlc.keyPairFromWif(wif, resolveNetwork('mainnet'));
    } catch (e) {
      throw new UserError(`key file ${file}: not a mainnet WIF (${e.message})`);
    }
  }
  if (Buffer.from(kp.publicKey).length !== 33) {
    throw new UserError(`key file ${file} holds an UNCOMPRESSED key; segwit needs a compressed one (use keygen)`);
  }
  return kp;
}

/** The key must be the one the script names for this role; the error never shows the key. */
function assertRoleKey(kp, fields, kind) {
  const want = kind === 'claim' ? fields.alicePubkey : fields.bobPubkey;
  if (!Buffer.from(kp.publicKey).equals(want)) {
    throw new UserError(`the key file is not the ${kind === 'claim' ? 'Alice (claim)' : 'Bob (refund)'} key of this script`);
  }
}

/** Piped stdin (or ctx.stdin in tests). A terminal is refused: nothing sensitive is ever typed or pasted into a prompt. */
async function readStdin(ctx, what) {
  if (ctx.stdin !== undefined) return typeof ctx.stdin === 'function' ? await ctx.stdin() : ctx.stdin;
  if (process.stdin.isTTY) throw new UserError(`give the ${what} with a file flag or pipe it on stdin (never on the command line)`);
  return new Promise((res, rej) => {
    let b = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (b += c));
    process.stdin.on('end', () => res(b));
    process.stdin.on('error', rej);
  });
}

/** Read the 32-byte secret from --secret-file (strict 0600 on POSIX) or stdin. Never from argv. */
async function readSecret(ctx, args) {
  let text;
  if (args.secretFile) {
    text = readPrivateFile(args.secretFile, 'secret file');
  } else {
    text = await readStdin(ctx, 'secret (--secret-file FILE)');
  }
  const line = String(text || '').trim().split(/\s+/)[0] || '';
  const h = line.replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{64}$/.test(h)) throw new UserError('secret must be 64 hex chars (32 bytes), with or without 0x');
  return Buffer.from(h, 'hex');
}

// ---------------------------------------------------------------- script helpers

function scriptFromArgs(args) {
  if (args.witnessScript) {
    const s = String(args.witnessScript).replace(/^0x/i, '');
    if (!/^([0-9a-fA-F]{2})+$/.test(s)) throw new UserError('--witness-script must be hex');
    const rs = Buffer.from(s, 'hex');
    let fields;
    try {
      fields = htlc.decodeRedeemScript(rs);
    } catch (e) {
      throw new UserError(`--witness-script is not our HTLC template: ${e.message}`);
    }
    // A term flag next to --witness-script must say the same thing; it is never silently ignored.
    const given = [
      ['hashlock', args.hashlock, () => hex32('--hashlock', args.hashlock), fields.hashlock.toString('hex')],
      ['alice-pubkey', args.alicePubkey, () => hexPub('--alice-pubkey', args.alicePubkey), fields.alicePubkey.toString('hex')],
      ['bob-pubkey', args.bobPubkey, () => hexPub('--bob-pubkey', args.bobPubkey), fields.bobPubkey.toString('hex')],
      ['locktime', args.locktime, () => String(uint('--locktime', args.locktime, { min: 1, max: 0xffffffff })), String(fields.locktime)],
    ];
    for (const [name, v, norm, inScript] of given) {
      if (v !== undefined && norm() !== inScript) throw new UserError(`--${name} disagrees with --witness-script (the script has ${inScript}); refusing`);
    }
    return { rs, fields };
  }
  const fields = {
    hashlock: hex32('--hashlock', need(args, 'hashlock')),
    alicePubkey: hexPub('--alice-pubkey', need(args, 'alicePubkey', 'alice-pubkey')),
    bobPubkey: hexPub('--bob-pubkey', need(args, 'bobPubkey', 'bob-pubkey')),
    locktime: uint('--locktime', need(args, 'locktime'), { min: 1, max: 0xffffffff }),
  };
  let rs;
  try {
    rs = htlc.buildRedeemScript(fields);
  } catch (e) {
    throw new UserError(e.message);
  }
  return { rs, fields: htlc.decodeRedeemScript(rs) };
}

function describeScript(rs, fields, net) {
  if (!net || !net.name || !net.NET) throw new Error('describeScript: no network given (internal error)');
  return {
    network: net.name,
    address: htlc.p2wshAddress(rs, net.NET),
    scriptPubKey: htlc.p2wshScriptPubKey(rs).toString('hex'),
    witnessScript: rs.toString('hex'),
    hashlock: fields.hashlock.toString('hex'),
    alicePubkey: fields.alicePubkey.toString('hex'),
    bobPubkey: fields.bobPubkey.toString('hex'),
    locktime: fields.locktime,
    locktimeKind: fields.locktimeKind,
  };
}

/** Parse optional --max-fee-rate (default 50 sat/vB on signet, 200 on mainnet; configurable 1..2000). */
function resolveMaxFeeRate(args, networkName = 'signet') {
  const profile = NETWORK_PROFILES[networkName];
  if (!profile) throw new UserError(`unsupported network ${JSON.stringify(String(networkName).slice(0, 40))}`);
  if (args.maxFeeRate === undefined) return profile.defaultMaxFeeRate;
  return uint('--max-fee-rate', args.maxFeeRate, { min: esplora.FEE_RATE_FLOOR, max: esplora.MAX_FEE_RATE_CAP });
}

/**
 * The fee rate for a tx we sign. The explorer's estimate for a 2-block target (clamped to [1, maxFeeRate] sat/vB) is
 * read every time, also in a dry run, failing closed if empty/invalid/unreadable.
 * floor = 'hard' (claim, refund, sweep): a --fee-rate below it is refused.
 * floor = 'soft' (lock): the same check is only reported in `feeCheck` and `warnings`.
 */
async function resolveFeeRate(client, args, { floor = 'soft', maxFeeRate } = {}) {
  const cap = maxFeeRate !== undefined ? maxFeeRate : resolveMaxFeeRate(args, client && client.network === 'mainnet' ? 'mainnet' : 'signet');
  let estimate;
  let usedDual = false;
  try {
    usedDual = hasDual(client) && typeof client.dualFeeRate === 'function';
    const rawEstimate = usedDual
      ? await client.dualFeeRate(esplora.DEFAULT_FEE_TARGET, { maxFeeRate: cap })
      : await client.feeRate(esplora.DEFAULT_FEE_TARGET, { maxFeeRate: cap });
    estimate = esplora.clampFeeRate(rawEstimate, cap);
  } catch (e) {
    throw new UserError(`cannot read the explorer's fee estimate (${e.message}); refusing to choose a fee blind`);
  }
  const feeCheck = { target: esplora.DEFAULT_FEE_TARGET, estimate, chosen: estimate, ok: true, floor };
  const warnings = [];
  if (usedDual && client.lastFeeEstimates) {
    if (Array.isArray(client.lastFeeEstimates.perHost)) {
      feeCheck.perHost = client.lastFeeEstimates.perHost;
    }
    if (Array.isArray(client.lastFeeEstimates.warnings)) {
      warnings.push(...client.lastFeeEstimates.warnings);
    }
  }
  if (args.feeRate === undefined) {
    return {
      feeRate: estimate,
      feeRateSource: `api fee-estimates target ${esplora.DEFAULT_FEE_TARGET}, clamped to [${esplora.FEE_RATE_FLOOR}, ${cap}]`,
      feeCheck,
      estimate,
      maxFeeRate: cap,
      warnings,
    };
  }
  const r = uint('--fee-rate', args.feeRate, { min: esplora.FEE_RATE_FLOOR, max: cap });
  feeCheck.chosen = r;
  if (r < estimate) {
    feeCheck.ok = false;
    if (floor === 'hard') {
      throw new UserError(
        `--fee-rate ${r} sat/vB is below the explorer's estimate of ${estimate} sat/vB for a ${esplora.DEFAULT_FEE_TARGET}-block target; ` +
          'a spend that does not confirm in time can lose the race against the other branch. Raise it (refusing, also in a dry run)'
      );
    }
  }
  return { feeRate: r, feeRateSource: 'flag', feeCheck, estimate, maxFeeRate: cap, warnings };
}

/**
 * Fetch the HTLC outpoint, cryptographically verify its raw transaction hex (tx.getId() === txid),
 * extract value and scriptPubKey directly from the verified raw transaction, cross-check against
 * explorer JSON vout[vout], and compute conservative confirmations (across all verified hosts in dual mode).
 */
async function fetchHtlcUtxo(client, txid, vout, rs, tipInfo) {
  const spk = htlc.p2wshScriptPubKey(rs).toString('hex');
  let tx;
  let hex;
  let rawTx;
  let dualVerified = false;
  let perHost = null;

  if (hasDual(client) && typeof client.dualTxAndHex === 'function') {
    const res = await client.dualTxAndHex(txid);
    if (!res) return null;
    tx = res.tx;
    hex = res.hex;
    rawTx = res.rawTx;
    dualVerified = res.dualVerified;
    perHost = res.perHost;
  } else {
    [tx, hex] = await Promise.all([client.tx(txid), client.txHex(txid)]);
    if (!tx && !hex) return null;
    if (!hex) throw new UserError(`explorer returned tx metadata for ${txid} without raw tx hex; refusing to trust unverified JSON`);
    if (!tx) throw new UserError(`explorer returned raw tx hex for ${txid} without tx metadata; refusing`);
    try {
      rawTx = bitcoin.Transaction.fromHex(hex);
    } catch (e) {
      throw new UserError(`explorer returned unparseable raw tx hex for ${txid}: ${e.message}`);
    }
    if (rawTx.getId() !== txid) {
      throw new UserError(`explorer returned raw tx hex whose txid ${rawTx.getId()} does not match requested ${txid}; refusing`);
    }
    if (tx.txid !== undefined && String(tx.txid).toLowerCase() !== txid) {
      throw new UserError(`explorer JSON txid ${tx.txid} disagrees with verified raw tx ${txid}; refusing`);
    }
  }

  if (!Number.isInteger(vout) || vout < 0 || vout >= rawTx.outs.length) {
    throw new UserError(`tx ${txid} has no output ${vout}`);
  }
  const rawOut = rawTx.outs[vout];
  const rawValueBig = rawOut.value;
  if (rawValueBig < 0n || rawValueBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new UserError(`tx ${txid}:${vout} has out-of-range value ${rawValueBig}`);
  }
  const value = Number(rawValueBig);
  const rawSpk = Buffer.from(rawOut.script).toString('hex').toLowerCase();

  // Cross-check explorer JSON vout[vout] against the verified raw transaction when present.
  if (tx.vout !== undefined && !Array.isArray(tx.vout)) {
    throw new UserError(`explorer JSON vout for ${txid} is not an array; refusing`);
  }
  if (Array.isArray(tx.vout)) {
    const jsonOut = tx.vout[vout];
    if (!jsonOut) {
      throw new UserError(`explorer JSON for ${txid} is missing output ${vout} present in raw tx; refusing`);
    }
    if (jsonOut.value !== undefined && (!Number.isSafeInteger(jsonOut.value) || BigInt(jsonOut.value) !== rawValueBig)) {
      throw new UserError(`explorer JSON value ${JSON.stringify(jsonOut.value)} for ${txid}:${vout} disagrees with verified raw tx value ${value}; refusing`);
    }
    if (jsonOut.scriptpubkey !== undefined && String(jsonOut.scriptpubkey).toLowerCase() !== rawSpk) {
      throw new UserError(`explorer JSON scriptpubkey ${jsonOut.scriptpubkey} for ${txid}:${vout} disagrees with verified raw tx ${rawSpk}; refusing`);
    }
  }

  if (rawSpk !== spk) {
    throw new UserError(`outpoint ${txid}:${vout} pays ${rawSpk}, not this HTLC (${spk}); wrong witness script or wrong outpoint`);
  }

  let confirmed = false;
  let blockHeight = null;
  let confirmations = 0;
  if (dualVerified && Array.isArray(perHost) && tipInfo && Array.isArray(tipInfo.hosts) && tipInfo.hosts.length) {
    const tipByHost = new Map(tipInfo.hosts.map((h) => [h.host, h.tipHeight]));
    const hostConfs = perHost.map((h) => {
      const htip = tipByHost.get(h.host);
      const valid = h.confirmed === true && Number.isSafeInteger(h.blockHeight) && h.blockHeight > 0 && Number.isSafeInteger(htip) && h.blockHeight <= htip;
      return { valid, blockHeight: valid ? h.blockHeight : null, confs: valid ? htip - h.blockHeight + 1 : 0 };
    });
    confirmed = hostConfs.every((x) => x.valid);
    confirmations = confirmed ? Math.min(...hostConfs.map((x) => x.confs)) : 0;
    blockHeight = confirmed ? Math.max(...hostConfs.map((x) => x.blockHeight)) : null;
  } else {
    const st = tx.status || {};
    const tipH = tipInfo ? tipInfo.minTipHeight : null;
    const valid =
      st.confirmed === true &&
      Number.isSafeInteger(st.block_height) &&
      st.block_height > 0 &&
      (tipH === null || st.block_height <= tipH);
    confirmed = valid;
    blockHeight = valid ? st.block_height : null;
    confirmations = valid && tipH !== null ? tipH - st.block_height + 1 : 0;
  }

  return {
    value,
    scriptPubKey: rawSpk,
    status: confirmed ? { confirmed: true, block_height: blockHeight } : { confirmed: false },
    confirmed,
    blockHeight,
    confirmations,
    rawTx,
    hex,
    dualVerified,
  };
}

/** `--lock TXID:VOUT` or `--txid T [--vout V]`; given together they must agree. */
function outpointArgs(args) {
  let txid;
  let vout;
  if (args.lock !== undefined) {
    const m = /^([0-9a-fA-F]{64}):(\d+)$/.exec(String(args.lock));
    if (!m) throw new UserError('--lock must be TXID:VOUT (64 hex chars, a colon, a decimal output index)');
    txid = m[1].toLowerCase();
    vout = uint('--lock vout', m[2]);
    if (args.txid !== undefined && txidArg('--txid', args.txid) !== txid) throw new UserError('--txid disagrees with --lock; refusing');
    if (args.vout !== undefined && uint('--vout', args.vout) !== vout) throw new UserError('--vout disagrees with --lock; refusing');
  } else {
    txid = txidArg('--txid', need(args, 'txid'));
    vout = uint('--vout', args.vout === undefined ? 0 : args.vout);
  }
  return { txid, vout };
}

// ---------------------------------------------------------------- the swap file

/**
 * Parse the parts of a swap-cli swap file this script can use. Read-only: sealed secrets (`secret`,
 * `sealed_secret`, `sealed_btc_key`, `revealed_secret_hex`) are NEVER read or logged.
 *
 * Supports BOTH:
 * - New `BtcSwapFile` (`chain === "btc"`): full cryptographic verification of network, profile, role,
 *   phase, hashlock, pubkeys, locktime, sats, P2WSH redeem_script_hex, p2wsh_address, outpoint, and pending_intent.
 * - Legacy NOID<->ETH swap files: preserves existing 7-key summary shape (hashlock, role, phase) on signet only;
 *   unconditionally refused on Bitcoin mainnet.
 */
function readSwapFile(file, opts = {}) {
  const abs = path.resolve(String(file));
  if (!fs.existsSync(abs)) throw new UserError(`--swap: swap file not found: ${abs}`);
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink()) throw new UserError(`--swap: refusing symlink swap file: ${abs}`);
  if (!st.isFile()) throw new UserError(`--swap: swap file is not a regular file: ${abs}`);
  if (st.size > MAX_SWAP_FILE_BYTES) {
    throw new UserError(`--swap: swap file exceeds ${MAX_SWAP_FILE_BYTES} bytes: ${abs}`);
  }
  let j;
  try {
    j = JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch (e) {
    throw new UserError(`--swap: ${abs} is not valid JSON (${e.message})`);
  }
  if (!j || typeof j !== 'object') {
    throw new UserError(`--swap: ${abs} has no public.hashlock / phase; is it a swap-cli swap file?`);
  }

  // The network this read is for (signet by default; mainnet when requested and BTC_MAINNET_ENABLED is true).
  const expectedNetwork = String(opts.network || NETWORK_NAME).trim().toLowerCase();
  try {
    assertNetworkAllowed(expectedNetwork, { allowMainnetForTest: opts.allowMainnetForTest === true });
  } catch (e) {
    throw new UserError(`--swap: ${abs}: ${e.message}`);
  }

  // ---- New BtcSwapFile (`chain === "btc"`)
  if (j.chain === 'btc') {
    if (j.version !== SWAP_FILE_VERSION) {
      throw new UserError(`--swap: ${abs} has file version ${j.version}, this script reads version ${SWAP_FILE_VERSION}`);
    }
    if (j.role !== 'alice' && j.role !== 'bob') {
      throw new UserError(`--swap: ${abs} has role ${JSON.stringify(j.role)}, expected "alice" or "bob"`);
    }
    if (typeof j.phase !== 'string' || !BTC_PHASES.has(j.phase)) {
      throw new UserError(`--swap: ${abs}: invalid BTC swap phase ${JSON.stringify(j.phase)}`);
    }
    const pub = j.public;
    if (!pub || typeof pub !== 'object') {
      throw new UserError(`--swap: ${abs}: missing public section`);
    }
    const profile = typeof pub.profile === 'string' ? pub.profile.trim().toLowerCase() : '';
    const fileNetwork = typeof pub.network === 'string' ? pub.network.trim().toLowerCase() : '';
    if ((profile === 'btc-mainnet' || fileNetwork === 'mainnet') && expectedNetwork !== 'mainnet') {
      throw new UserError(
        `--swap: ${abs} targets Bitcoin MAINNET (${profile || fileNetwork}), but this run is on ${expectedNetwork}; pass --network mainnet to use a mainnet swap file`
      );
    }
    // MEDIUM-6: Whitelist exact (profile, network) pairs so unknown or mismatched profiles are refused.
    if (!Object.prototype.hasOwnProperty.call(BTC_PROFILE_NETWORK, profile)) {
      throw new UserError(
        `--swap: ${abs} has unsupported BTC profile ${JSON.stringify(pub.profile)} (allowed: btc-signet, btc-regtest, btc-mainnet)`
      );
    }
    if (BTC_PROFILE_NETWORK[profile] !== fileNetwork) {
      throw new UserError(
        `--swap: ${abs} profile "${profile}" does not match network "${fileNetwork}" (expected "${BTC_PROFILE_NETWORK[profile]}"); refusing`
      );
    }
    if (fileNetwork !== expectedNetwork) {
      throw new UserError(
        `--swap: ${abs} network "${fileNetwork}" does not match --network "${expectedNetwork}"; refusing`
      );
    }
    // HIGH-1: Strictly validate equiv_verified and noid_funded_final boolean flags.
    if (typeof j.equiv_verified !== 'boolean') {
      throw new UserError(`--swap: ${abs}: equiv_verified must be a boolean`);
    }
    if (typeof j.noid_funded_final !== 'boolean') {
      throw new UserError(`--swap: ${abs}: noid_funded_final must be a boolean`);
    }
    let hashlock;
    let aliceBtcPubkey;
    let bobBtcPubkey;
    let locktime;
    let sats;
    try {
      hashlock = hex32('swap file hashlock', pub.hashlock);
      aliceBtcPubkey = hexPub('swap file alice_btc_pubkey', pub.alice_btc_pubkey);
      bobBtcPubkey = hexPub('swap file bob_btc_pubkey', pub.bob_btc_pubkey);
      locktime = uint('swap file locktime', pub.locktime, { min: 1, max: htlc.LOCKTIME_THRESHOLD - 1 });
      sats = uint('swap file sats', pub.sats, { min: 331, max: 2100000000000000 });
    } catch (e) {
      throw new UserError(`--swap ${abs}: ${e.message}`);
    }
    if (aliceBtcPubkey === bobBtcPubkey) {
      throw new UserError(`--swap ${abs}: alice_btc_pubkey and bob_btc_pubkey must differ`);
    }
    if (typeof pub.redeem_script_hex !== 'string' || !/^([0-9a-fA-F]{2})+$/.test(pub.redeem_script_hex)) {
      throw new UserError(`--swap ${abs}: missing or invalid redeem_script_hex`);
    }
    let rebuilt;
    try {
      rebuilt = htlc.buildRedeemScript({
        hashlock,
        alicePubkey: aliceBtcPubkey,
        bobPubkey: bobBtcPubkey,
        locktime,
      });
      htlc.decodeRedeemScript(rebuilt);
    } catch (e) {
      throw new UserError(`--swap ${abs}: invalid HTLC script terms (${e.message})`);
    }
    const expectedScriptHex = rebuilt.toString('hex');
    if (pub.redeem_script_hex.toLowerCase() !== expectedScriptHex) {
      throw new UserError(`--swap ${abs}: redeem_script_hex does not match recomputed P2WSH HTLC script; refusing`);
    }
    const expectedAddr = htlc.p2wshAddress(rebuilt, fileNetwork);
    if (typeof pub.p2wsh_address !== 'string' || pub.p2wsh_address !== expectedAddr) {
      throw new UserError(
        `--swap ${abs}: p2wsh_address ${JSON.stringify(pub.p2wsh_address)} does not match recomputed ${expectedAddr}; refusing`
      );
    }

    let observedFundingTxid = null;
    let observedFundingVout = null;
    const hasTxid = j.observed_funding_txid !== undefined && j.observed_funding_txid !== null;
    const hasVout = j.observed_funding_vout !== undefined && j.observed_funding_vout !== null;
    if (hasTxid !== hasVout) {
      throw new UserError(`--swap ${abs}: observed_funding_txid and observed_funding_vout must be set together`);
    }
    if (hasTxid) {
      observedFundingTxid = txidArg('swap file observed_funding_txid', j.observed_funding_txid);
      observedFundingVout = uint('swap file observed_funding_vout', j.observed_funding_vout, { min: 0 });
    }

    let pendingIntent = null;
    if (j.pending_intent !== undefined && j.pending_intent !== null) {
      if (typeof j.pending_intent !== 'object' || !BTC_INTENT_KINDS.has(j.pending_intent.kind)) {
        throw new UserError(`--swap ${abs}: invalid pending_intent ${JSON.stringify(j.pending_intent)}`);
      }
      pendingIntent = {
        kind: j.pending_intent.kind,
        createdAt: Number.isSafeInteger(j.pending_intent.created_at) ? j.pending_intent.created_at : null,
      };
    }

    return {
      file: abs,
      chain: 'btc',
      network: fileNetwork,
      role: j.role,
      phase: j.phase,
      hashlock,
      profile,
      sats,
      locktime,
      aliceBtcPubkey,
      bobBtcPubkey,
      redeemScriptHex: expectedScriptHex,
      p2wshAddress: expectedAddr,
      observedFundingTxid,
      observedFundingVout,
      pendingIntent,
      equivVerified: j.equiv_verified,
      noidFundedFinal: j.noid_funded_final,
      isEthPair: false,
      hasBtcTerms: true,
    };
  }

  // ---- Legacy NOID<->ETH swap file (preserves exact 7-key shape for compatibility on signet only)
  if (expectedNetwork === 'mainnet') {
    throw new UserError(
      `--swap: ${abs} is not a BTC swap file (chain !== "btc"); legacy NOID<->ETH swap files are refused on Bitcoin mainnet`
    );
  }
  if (!j.public || j.public.hashlock === undefined || !j.phase) {
    throw new UserError(`--swap: ${abs} has no public.hashlock / phase; is it a swap-cli swap file?`);
  }
  if (j.version !== SWAP_FILE_VERSION) throw new UserError(`--swap: ${abs} has file version ${j.version}, this script reads version ${SWAP_FILE_VERSION}`);
  if (j.role !== 'alice' && j.role !== 'bob') throw new UserError(`--swap: ${abs} has role ${JSON.stringify(j.role)}, expected "alice" or "bob"`);
  if (j.phase.role !== j.role) throw new UserError(`--swap: ${abs}: the phase belongs to ${j.phase.role} but the file's role is ${j.role}; refusing`);
  if (typeof j.phase.phase !== 'string' || j.phase.phase.trim() === '') {
    throw new UserError(`--swap: ${abs}: phase.phase must be a non-empty string`);
  }
  let hashlock;
  try {
    hashlock = hex32('swap file hashlock', j.public.hashlock);
  } catch (e) {
    throw new UserError(`--swap ${abs}: ${e.message}`);
  }
  const params = (j.public && j.public.params) || {};
  return {
    file: abs,
    role: j.role,
    phase: j.phase.phase,
    hashlock,
    profile: typeof params.profile === 'string' ? params.profile : 'production',
    isEthPair: !!params.eth,
    hasBtcTerms: !!params.btc,
  };
}

/** A flag that may be omitted (then the file's value is used) but, when given, must equal the file's. */
function agree(flag, given, fromFile) {
  if (given === undefined || given === null || given === '') return fromFile;
  if (given !== fromFile) throw new UserError(`${flag} disagrees with the swap file: you gave ${given}, the file has ${fromFile}; refusing`);
  return given;
}

/** Normalize optional CLI alias flags (--lock-time, --sats, --script) and refuse conflicting pairs. */
function normalizeCliAliases(args) {
  const out = { ...args };
  if (out.lockTime !== undefined) {
    if (out.locktime !== undefined && String(out.lockTime) !== String(out.locktime)) {
      throw new UserError('--lock-time disagrees with --locktime; give one');
    }
    out.locktime = out.lockTime;
    delete out.lockTime;
  }
  if (out.sats !== undefined) {
    if (out.amountSats !== undefined && String(out.sats) !== String(out.amountSats)) {
      throw new UserError('--sats disagrees with --amount-sats; give one');
    }
    out.amountSats = out.sats;
    delete out.sats;
  }
  if (out.script !== undefined) {
    if (out.witnessScript !== undefined && String(out.script).replace(/^0x/i, '').toLowerCase() !== String(out.witnessScript).replace(/^0x/i, '').toLowerCase()) {
      throw new UserError('--script disagrees with --witness-script; give one');
    }
    out.witnessScript = out.script;
    delete out.script;
  }
  return out;
}

const SWAP_ROLE = { lock: 'bob', refund: 'bob', claim: 'alice' }; // watch / status: either party may look
/**
 * Bind a command to the swap file. Returns { args, sw }; fills omitted script/amount/outpoint terms from the
 * swap file and refuses any CLI flag that disagrees with the swap file. sw is null without --swap.
 */
function bindSwap(rawArgs, kind, net) {
  if (!net || !net.name) throw new Error('bindSwap: no network given (internal error)');
  const args = normalizeCliAliases(rawArgs);
  if (args.swap === undefined) return { args, sw: null };
  const sw = readSwapFile(need(args, 'swap'), { network: net.name, allowMainnetForTest: net.allowMainnetForTest });
  const role = SWAP_ROLE[kind];
  if (role && sw.role !== role) throw new UserError(`${kind} is ${role}'s command but the swap file is ${sw.role}'s; refusing`);

  if (sw.chain === 'btc') {
    if ((kind === 'lock' || kind === 'claim' || kind === 'refund') && BTC_TERMINAL_PHASES.has(sw.phase)) {
      throw new UserError(`the BTC swap file is in the finished phase "${sw.phase}"; refusing to ${kind} under it`);
    }
    // HIGH-1 (T10): Enforce strict phase, finality, and equivalence-verification preconditions!
    if (kind === 'lock') {
      if (sw.equivVerified !== true) {
        throw new UserError('refusing to lock BTC: swap file equiv_verified is not true (verify equivalence proof first)');
      }
      if (sw.noidFundedFinal !== true) {
        throw new UserError('refusing to lock BTC: swap file noid_funded_final is not true (wait for 18-block Parano1d finality)');
      }
      const lockPhaseOk = sw.phase === 'noid_funded' || (args.replace === true && sw.phase === 'btc_locked');
      if (!lockPhaseOk) {
        throw new UserError(`refusing to lock BTC: swap file phase is "${sw.phase}", expected "noid_funded"`);
      }
    } else if (kind === 'claim') {
      const claimPhaseOk = sw.phase === 'btc_locked' || (args.replace === true && sw.phase === 'btc_claimed');
      if (!claimPhaseOk) {
        throw new UserError(`refusing to claim BTC: swap file phase is "${sw.phase}", expected "btc_locked"${args.replace ? ' or "btc_claimed"' : ''}`);
      }
    } else if (kind === 'refund') {
      if (sw.phase !== 'btc_locked' && sw.phase !== 'btc_claimed') {
        throw new UserError(
          `refusing to refund BTC: swap file phase is "${sw.phase}", expected "btc_locked" or "btc_claimed"`
        );
      }
    }
    const expectedIntent = BTC_INTENT_FOR_CMD[kind];
    if (expectedIntent) {
      if (sw.pendingIntent && sw.pendingIntent.kind !== expectedIntent) {
        throw new UserError(
          `swap file pending_intent is "${sw.pendingIntent.kind}", expected "${expectedIntent}" for ${kind}; refusing`
        );
      }
      if (args.send === true && !sw.pendingIntent && !args.allowNoIntent) {
        throw new UserError(
          `--send with a BTC swap file requires pending_intent "${expectedIntent}" (set via swap-cli btc intent set --kind ${expectedIntent}) or --allow-no-intent`
        );
      }
    }

    const merged = { ...args };
    const normOpt = (v, fn) => (v !== undefined && v !== null && v !== '' ? fn(v) : undefined);

    merged.hashlock = agree('--hashlock', normOpt(args.hashlock, (v) => hex32('--hashlock', v)), sw.hashlock);
    merged.alicePubkey = agree('--alice-pubkey', normOpt(args.alicePubkey, (v) => hexPub('--alice-pubkey', v)), sw.aliceBtcPubkey);
    merged.bobPubkey = agree('--bob-pubkey', normOpt(args.bobPubkey, (v) => hexPub('--bob-pubkey', v)), sw.bobBtcPubkey);
    const lt = agree('--locktime', normOpt(args.locktime, (v) => uint('--locktime', v, { min: 1, max: htlc.LOCKTIME_THRESHOLD - 1 })), sw.locktime);
    merged.locktime = String(lt);
    const givenScript = normOpt(args.witnessScript, (v) => {
      const s = String(v).replace(/^0x/i, '').toLowerCase();
      if (!/^([0-9a-f]{2})+$/.test(s)) throw new UserError('--witness-script must be hex');
      return s;
    });
    merged.witnessScript = agree('--witness-script', givenScript, sw.redeemScriptHex);
    const givenSats = normOpt(args.amountSats, (v) => uint('--amount-sats', v, { min: 1 }));
    const agreedSats = agree('--amount-sats', givenSats, sw.sats);
    if (kind === 'lock' || args.amountSats !== undefined) {
      merged.amountSats = String(agreedSats);
    }

    // Auto-fill or cross-check outpoint (--lock TXID:VOUT or --txid/--vout) when observed in BtcSwapFile.
    if (sw.observedFundingTxid !== null && sw.observedFundingVout !== null) {
      const expectedLock = `${sw.observedFundingTxid}:${sw.observedFundingVout}`;
      const hasCliOutpoint = args.lock !== undefined || args.txid !== undefined || args.vout !== undefined;
      if (kind === 'lock' && args.replace === true) {
        if (args.txid !== undefined) {
          agree('--txid', txidArg('--txid', args.txid), sw.observedFundingTxid);
        } else {
          merged.txid = sw.observedFundingTxid;
        }
      } else if (kind === 'claim' || kind === 'refund' || kind === 'status' || kind === 'watch') {
        if (hasCliOutpoint) {
          const parsed = outpointArgs(args);
          agree('--lock', `${parsed.txid}:${parsed.vout}`, expectedLock);
        } else {
          merged.lock = expectedLock;
        }
      }
    }
    return { args: merged, sw };
  }

  // Legacy NOID<->ETH swap file binding
  if ((kind === 'lock' || kind === 'claim') && TERMINAL_PHASES[sw.role].has(sw.phase)) {
    throw new UserError(`the swap file is in the finished phase "${sw.phase}"; refusing to ${kind} under it`);
  }
  const merged = { ...args };
  if (args.witnessScript === undefined) {
    let given = args.hashlock;
    if (given !== undefined && given !== null && given !== '') given = hex32('--hashlock', given);
    merged.hashlock = agree('--hashlock', given, sw.hashlock);
  }
  return { args: merged, sw };
}

/** The decoded script's fields must match the swap file (hashlock for ETH files; full P2WSH terms for BTC files). */
function checkScriptAgainstSwap(fields, sw) {
  if (!sw) return;
  const h = fields.hashlock.toString('hex');
  if (h !== sw.hashlock) throw new UserError(`the script's hashlock ${h} is not the swap file's ${sw.hashlock}; refusing`);
  if (sw.chain === 'btc') {
    const alice = fields.alicePubkey.toString('hex');
    const bob = fields.bobPubkey.toString('hex');
    if (alice !== sw.aliceBtcPubkey) {
      throw new UserError(`the script's alicePubkey ${alice} is not the swap file's ${sw.aliceBtcPubkey}; refusing`);
    }
    if (bob !== sw.bobBtcPubkey) {
      throw new UserError(`the script's bobPubkey ${bob} is not the swap file's ${sw.bobBtcPubkey}; refusing`);
    }
    if (fields.locktime !== sw.locktime) {
      throw new UserError(`the script's locktime ${fields.locktime} is not the swap file's ${sw.locktime}; refusing`);
    }
    const rebuilt = htlc.buildRedeemScript({
      hashlock: fields.hashlock,
      alicePubkey: fields.alicePubkey,
      bobPubkey: fields.bobPubkey,
      locktime: fields.locktime,
    });
    const addr = htlc.p2wshAddress(rebuilt, sw.network);
    if (addr !== sw.p2wshAddress) {
      throw new UserError(`the script's P2WSH address ${addr} is not the swap file's ${sw.p2wshAddress}; refusing`);
    }
  }
}

function swapReport(sw) {
  if (!sw) return null;
  if (sw.chain === 'btc') {
    return {
      file: sw.file,
      chain: 'btc',
      network: sw.network,
      role: sw.role,
      phase: sw.phase,
      profile: sw.profile,
      sats: sw.sats,
      locktime: sw.locktime,
      p2wshAddress: sw.p2wshAddress,
      equivVerified: sw.equivVerified,
      noidFundedFinal: sw.noidFundedFinal,
      pendingIntent: sw.pendingIntent ? sw.pendingIntent.kind : null,
      warnings: [],
    };
  }
  const warnings = [];
  if (sw.isEthPair) {
    warnings.push(
      'the swap file is an NOID<->ETH file (swap-cli has no Bitcoin pair yet): only its hashlock and role were checked. ' +
        'Using this hashlock on a Bitcoin lock while the Ethereum lock is live would put one secret on two chains; use a file made for this rehearsal'
    );
  }
  warnings.push(
    sw.hasBtcTerms
      ? 'the swap file has a params.btc block; this script does not read it yet, so Bitcoin terms (pubkeys, locktime, amount, outpoint) are not checked against it'
      : 'the swap file carries no Bitcoin terms (pubkeys, locktime, amount, outpoint): those are not checked against it'
  );
  return { file: sw.file, role: sw.role, phase: sw.phase, profile: sw.profile, warnings };
}

// ---------------------------------------------------------------- commands

async function address(ctx, args) {
  const net = commandNet(ctx, args);
  const { rs, fields } = scriptFromArgs(normalizeCliAliases(args));
  return describeScript(rs, fields, net);
}

async function tip(ctx, args = {}) {
  const net = commandNet(ctx, args);
  const client = await requireClient(ctx, args, net);
  const info = await fetchTipInfo(client, ctx);
  const meta = clientVerifyMeta.get(client);
  const warnings = clientDowngradeWarnings(client);
  const baseOut = {
    network: net.name,
    tipHeight: info.tipHeight,
    api: esplora.redactUrl(client.base),
    apiAnswered: esplora.redactUrl(client.lastHost || client.base),
  };
  if (!info.dualVerified) {
    if (meta && meta.droppedHosts && meta.droppedHosts.length > 0) {
      return {
        ...baseOut,
        dualVerified: false,
        droppedHosts: meta.droppedHosts,
        warnings,
      };
    }
    return baseOut;
  }
  return {
    ...baseOut,
    minTipHeight: info.minTipHeight,
    maxTipHeight: info.maxTipHeight,
    skew: info.skew,
    dualVerified: true,
    headerTimeChecked: info.headerTimeChecked,
    droppedHosts: meta ? meta.droppedHosts : [],
    hosts: info.hosts,
    ...(warnings.length ? { warnings } : {}),
  };
}

async function balance(ctx, args) {
  const net = commandNet(ctx, args);
  const client = await requireClient(ctx, args, net);
  const a = assertAddressForNetwork('ADDRESS', need(args, 'address', 'ADDRESS'), net.name);
  const [utxos, info] = await Promise.all([fetchAddressUtxos(client, a, { mode: 'spendable' }), fetchTipInfo(client, ctx)]);
  const sum = (f) => utxos.filter(f).reduce((s, u) => s + u.value, 0);
  const meta = clientVerifyMeta.get(client);
  const warnings = clientDowngradeWarnings(client);
  return {
    network: net.name,
    address: a,
    tipHeight: info.tipHeight,
    confirmedSats: sum((u) => u.confirmed),
    unconfirmedSats: sum((u) => !u.confirmed),
    utxoCount: utxos.length,
    utxos: utxos.map((u) => ({ txid: u.txid, vout: u.vout, value: u.value, confirmed: u.confirmed, blockHeight: u.blockHeight })),
    ...(meta && meta.droppedHosts && meta.droppedHosts.length > 0
      ? { dualVerified: meta.dualVerified, droppedHosts: meta.droppedHosts, warnings }
      : {}),
  };
}

/** Resolve lock-record path: explicit --lock-record FILE, else ${swapFile}.lock-sent when --swap is set, else null. */
function resolveLockRecordPath(args, sw) {
  if (args.lockRecord !== undefined) return path.resolve(String(args.lockRecord));
  if (sw) return `${sw.file}.lock-sent`;
  return null;
}

/** Exclusively create the 0600 lock-record file before broadcast so concurrent or repeated --send cannot double-lock. */
function acquireLockRecord(lockRecordPath, payload) {
  fs.mkdirSync(path.dirname(lockRecordPath), { recursive: true });
  let fd;
  try {
    fd = fs.openSync(lockRecordPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, JSON.stringify(payload, null, 2) + '\n', 0, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
  } catch (e) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    if (e.code === 'EEXIST') {
      throw new UserError(
        `refusing double-lock: lock record already exists at ${lockRecordPath} ` +
          '(if the earlier funding tx is stuck unconfirmed, bump it with lock --replace --txid <TXID>)'
      );
    }
    throw e;
  }
}

/** Load and cryptographically verify an unconfirmed funding tx for `lock --replace`. */
async function replaceFundingLock(ctx, client, args, sw, kp, maxFeeRate, net) {
  if (!net || !net.name) throw new Error('replaceFundingLock: no network given (internal error)');
  const fundingTxid = txidArg('--txid', need(args, 'txid'));
  const bobPub = Buffer.from(kp.publicKey).toString('hex');
  if (args.bobPubkey !== undefined && hexPub('--bob-pubkey', args.bobPubkey) !== bobPub) {
    throw new UserError('--bob-pubkey does not match the key file; the refund key must be the funding key');
  }
  let rs;
  let fields;
  if (args.witnessScript) {
    ({ rs, fields } = scriptFromArgs(args));
    if (fields.bobPubkey.toString('hex') !== bobPub) {
      throw new UserError('--witness-script bobPubkey does not match the key file; the refund key must be the funding key');
    }
  } else {
    const hashlock = hex32('--hashlock', need(args, 'hashlock'));
    const locktime = uint('--locktime', need(args, 'locktime'), { min: 1, max: htlc.LOCKTIME_THRESHOLD - 1 });
    ({ rs, fields } = scriptFromArgs({ hashlock, alicePubkey: need(args, 'alicePubkey', 'alice-pubkey'), bobPubkey: bobPub, locktime }));
  }
  if (FORBIDDEN_HASHLOCKS.has(fields.hashlock.toString('hex'))) {
    throw new UserError('refusing to lock under a PUBLIC TEST-VECTOR hashlock (its preimage is in the docs); make a fresh secret');
  }
  checkScriptAgainstSwap(fields, sw);

  const tipInfo = await fetchTipInfo(client, ctx);
  const tipHeight = tipInfo.tipHeight;
  if (fields.locktimeKind !== 'height') {
    throw new UserError(`--replace: time-based locktime (${fields.locktime}) is not supported for lock`);
  }
  const blocksToLocktime = fields.locktime - tipInfo.maxTipHeight;
  if (blocksToLocktime < 1) {
    throw new UserError(`--locktime ${fields.locktime} is not above the current tip ${tipInfo.maxTipHeight}; refusing to bump an already-expired lock`);
  }
  const { minBlocks: minLockBlocks, maxBlocks: maxLockBlocks, label: boundLabel } = resolveLockBlockBounds(sw, net);
  if (blocksToLocktime > maxLockBlocks) {
    throw new UserError(
      `--locktime ${fields.locktime} is ${blocksToLocktime} blocks away (> ${boundLabel} profile maximum ${maxLockBlocks} blocks); refusing unsafe locktime (looks like a typo)`
    );
  }
  if (blocksToLocktime < minLockBlocks) {
    throw new UserError(
      `--locktime ${fields.locktime} leaves only ${blocksToLocktime} blocks above tip ${tipInfo.maxTipHeight} (< minimum ${minLockBlocks} blocks required for ${boundLabel}); refusing`
    );
  }
  const warnings = [...clientDowngradeWarnings(client)];

  let oldMeta;
  let oldHex;
  let oldTx;
  let oldConfirmed = false;
  let oldBlockHeight = null;
  if (hasDual(client) && typeof client.dualTxAndHex === 'function') {
    const res = await client.dualTxAndHex(fundingTxid);
    if (!res) throw new UserError(`--replace: funding tx ${fundingTxid} not found`);
    oldMeta = res.tx;
    oldHex = res.hex;
    oldTx = res.rawTx;
    oldConfirmed = res.perHost.some((h) => h.confirmed === true);
    oldBlockHeight = oldConfirmed ? res.perHost.find((h) => h.confirmed === true).blockHeight : null;
  } else {
    [oldMeta, oldHex] = await Promise.all([client.tx(fundingTxid), client.txHex(fundingTxid)]);
    if (!oldMeta && !oldHex) throw new UserError(`--replace: funding tx ${fundingTxid} not found`);
    if (!oldHex) throw new UserError(`--replace: explorer returned metadata for ${fundingTxid} without raw tx hex; refusing`);
    try {
      oldTx = bitcoin.Transaction.fromHex(oldHex);
    } catch (e) {
      throw new UserError(`--replace: unparseable raw tx hex for ${fundingTxid}: ${e.message}`);
    }
    if (oldTx.getId() !== fundingTxid) {
      throw new UserError(`--replace: explorer returned raw tx hex whose txid ${oldTx.getId()} does not match ${fundingTxid}; refusing`);
    }
    oldConfirmed = !!(oldMeta && oldMeta.status && oldMeta.status.confirmed === true);
    oldBlockHeight = oldConfirmed && Number.isSafeInteger(oldMeta.status.block_height) ? oldMeta.status.block_height : null;
  }

  if (oldConfirmed) {
    throw new UserError(`--replace: funding tx ${fundingTxid} is already confirmed in block ${oldBlockHeight}; nothing to replace`);
  }
  if (!oldTx.ins.length) throw new UserError(`--replace: funding tx ${fundingTxid} has no inputs`);
  if (!oldTx.ins.some((inp) => inp.sequence < 0xfffffffe)) {
    throw new UserError(`--replace: funding tx ${fundingTxid} does not signal RBF; it cannot be replaced`);
  }
  const htlcSpk = htlc.p2wshScriptPubKey(rs);
  if (!oldTx.outs.length || !Buffer.from(oldTx.outs[0].script).equals(htlcSpk)) {
    throw new UserError(`--replace: funding tx ${fundingTxid} output 0 does not pay this HTLC script; refusing`);
  }
  const htlcAmount = Number(oldTx.outs[0].value);
  if (args.amountSats !== undefined) {
    const wantAmt = uint('--amount-sats', args.amountSats, { min: 1 });
    if (wantAmt !== htlcAmount) {
      throw new UserError(`--replace: --amount-sats ${wantAmt} disagrees with pending funding tx HTLC output ${htlcAmount}; refusing`);
    }
  }
  assertLockSatsForNet(net, htlcAmount);
  const me = fund.p2wpkh(kp.publicKey, net.NET);
  if (oldTx.outs.length > 2) {
    throw new UserError(`--replace: pending funding tx ${fundingTxid} has ${oldTx.outs.length} outputs (expected 1 or 2); refusing`);
  }
  if (oldTx.outs.length === 2 && !Buffer.from(oldTx.outs[1].script).equals(me.scriptPubKey)) {
    throw new UserError(`--replace: pending funding tx ${fundingTxid} change output does not pay Bob's P2WPKH address ${me.address}; refusing`);
  }

  // Verify existing lock record (if present) belongs to this same swap hashlock before building/broadcasting replacement.
  const swapHashlock = fields.hashlock.toString('hex');
  const lockRecordPath = resolveLockRecordPath(args, sw);
  if (lockRecordPath && fs.existsSync(lockRecordPath)) {
    let rec;
    try {
      rec = JSON.parse(fs.readFileSync(lockRecordPath, 'utf8'));
    } catch (e) {
      throw new UserError(`--replace: cannot read lock record ${lockRecordPath}: ${e.message}`);
    }
    const recHash = rec && typeof rec.hashlock === 'string' ? rec.hashlock.replace(/^0x/i, '').toLowerCase() : null;
    if (!recHash || recHash !== swapHashlock) {
      throw new UserError(
        `--replace: lock record ${lockRecordPath} hashlock (${recHash || 'missing'}) disagrees with swap hashlock ${swapHashlock}; refusing`
      );
    }
    if (rec.txid && String(rec.txid).toLowerCase() !== fundingTxid) {
      warnings.push(`lock record ${lockRecordPath} records txid ${rec.txid}, which differs from --txid ${fundingTxid}`);
    }
  }

  const sp = await fetchOutspend(client, fundingTxid, 0);
  if (sp && sp.spent) {
    const inspected = await inspectOutspendCandidates(client, sp, {
      txid: fundingTxid,
      vout: 0,
      rs,
      fields,
      utxo: { value: htlcAmount },
    });
    const blocking =
      inspected.preimageCandidate ||
      inspected.valid[0] ||
      inspected.pendingNoHex.find((c) => c.allHostsReported);
    if (blocking) {
      throw new UserError(
        `--replace: HTLC outpoint ${fundingTxid}:0 is already spent by ${blocking.txid}; refusing to replace its parent funding tx`
      );
    }
    for (const inv of inspected.invalid) {
      warnings.push(`ignored consensus-invalid outspend report ${inv.txid} on ${fundingTxid}:0 (${inv.scriptCheck.errors.join('; ')})`);
    }
    for (const noHex of inspected.pendingNoHex) {
      warnings.push(`ignored unverified hex-less single-host outspend report ${noHex.txid} on ${fundingTxid}:0`);
    }
  }

  const allWalletUtxos = await fetchAddressUtxos(client, me.address, { mode: 'spendable' });
  const utxoMap = new Map(allWalletUtxos.map((u) => [`${u.txid}:${u.vout}`, u.value]));
  const baseInputs = [];
  const baseKeys = new Set();

  for (let i = 0; i < oldTx.ins.length; i++) {
    const inp = oldTx.ins[i];
    const prevTxid = Buffer.from(inp.hash).reverse().toString('hex');
    const prevVout = inp.index;
    const key = `${prevTxid}:${prevVout}`;
    if (baseKeys.has(key)) {
      throw new UserError(`--replace: pending funding tx ${fundingTxid} contains duplicate input ${key}; refusing`);
    }
    baseKeys.add(key);

    let val = null;
    const prevHex = hasDual(client) && typeof client.dualTxAndHex === 'function'
      ? (await client.dualTxAndHex(prevTxid))?.hex
      : await client.txHex(prevTxid);
    if (prevHex) {
      let prevTx;
      try {
        prevTx = bitcoin.Transaction.fromHex(prevHex);
      } catch (e) {
        throw new UserError(`--replace: parent tx ${prevTxid} has unparseable raw hex (${e.message}); refusing`);
      }
      if (prevTx.getId() !== prevTxid) {
        throw new UserError(`--replace: parent tx ${prevTxid} raw hex txid mismatch; refusing`);
      }
      if (prevVout >= prevTx.outs.length) {
        throw new UserError(`--replace: parent tx ${prevTxid} has no output ${prevVout}`);
      }
      if (!Buffer.from(prevTx.outs[prevVout].script).equals(me.scriptPubKey)) {
        throw new UserError(`--replace: input ${i} (${key}) does not spend Bob's P2WPKH script; refusing`);
      }
      val = Number(prevTx.outs[prevVout].value);
    } else if (oldMeta && Array.isArray(oldMeta.vin) && oldMeta.vin[i] && oldMeta.vin[i].prevout && Number.isSafeInteger(oldMeta.vin[i].prevout.value)) {
      const prevSpk = oldMeta.vin[i].prevout.scriptpubkey;
      if (typeof prevSpk !== 'string' || prevSpk.toLowerCase() !== me.scriptPubKey.toString('hex')) {
        throw new UserError(`--replace: input ${i} (${key}) prevout scriptpubkey does not match Bob's P2WPKH script; refusing`);
      }
      val = oldMeta.vin[i].prevout.value;
    } else if (utxoMap.has(key)) {
      val = utxoMap.get(key);
    } else {
      throw new UserError(`--replace: cannot determine value of input ${i} (${key}) of pending funding tx ${fundingTxid}`);
    }
    baseInputs.push({ txid: prevTxid, vout: prevVout, value: val });
  }

  // BIP-143 signatures commit to every input's exact satoshi value, cryptographically authenticating baseInputs.
  const oldSigCheck = fund.checkFundingTx(oldTx, { pubkey: kp.publicKey, inputValues: baseInputs.map((i) => i.value) });
  if (!oldSigCheck.ok) {
    throw new UserError(`--replace: pending funding tx ${fundingTxid} failed signature/value verification (${oldSigCheck.errors.join('; ')}); refusing`);
  }

  const oldTotalIn = baseInputs.reduce((s, u) => s + BigInt(u.value), 0n);
  const oldTotalOut = oldTx.outs.reduce((s, o) => s + BigInt(o.value), 0n);
  const oldFeeBig = oldTotalIn - oldTotalOut;
  if (oldFeeBig < 0n || oldFeeBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new UserError(`--replace: pending funding tx ${fundingTxid} has invalid fee (${oldFeeBig} sats); refusing`);
  }
  const oldFee = Number(oldFeeBig);
  if (!Number.isSafeInteger(oldFee) || oldFee < 0) {
    throw new UserError(`--replace: pending funding tx ${fundingTxid} has invalid fee (${oldFee} sats); refusing`);
  }
  const oldVsize = oldTx.virtualSize();
  const old = { txid: fundingTxid, fee: oldFee, vsize: oldVsize, feeRate: oldFee / oldVsize };

  // BIP-125 Rule 2: a replacement tx must NEVER introduce new unconfirmed inputs (even with --allow-unconfirmed).
  const extraUtxos = allWalletUtxos.filter(
    (u) => u.confirmed === true && u.txid !== fundingTxid && !baseKeys.has(`${u.txid}:${u.vout}`)
  );

  const fee = await resolveFeeRate(client, args, { floor: 'soft', maxFeeRate });
  const { feeRateSource, feeCheck } = fee;
  warnings.push(...fee.warnings);
  let feeRate = fee.feeRate;
  if (!feeCheck.ok) {
    warnings.push(`--fee-rate ${feeCheck.chosen} is below the explorer's estimate ${feeCheck.estimate} sat/vB for a ${feeCheck.target}-block target; the replacement funding may confirm late`);
  }

  const buildAt = (rate) => {
    try {
      return fund.buildFundingReplacementTx({
        keyPair: kp,
        baseInputs,
        extraUtxos,
        witnessScript: rs,
        amount: htlcAmount,
        feeRate: rate,
        network: net.NET,
      });
    } catch (e) {
      throw new UserError(e.message);
    }
  };

  let built = buildAt(feeRate);
  let source = feeRateSource;
  if (!replacementOk(built, old)) {
    const raise = (from) => {
      for (let r = from; r <= maxFeeRate; r++) {
        let b;
        try {
          b = buildAt(r);
        } catch {
          return null;
        }
        if (replacementOk(b, old)) return { rate: r, built: b };
      }
      return null;
    };
    const found = raise(feeRate + 1);
    const rule = `fee >= ${old.fee} + 1 sat/vB x the new size and a rate >= ${old.feeRate.toFixed(2)} + ${RBF_INCREMENT} sat/vB`;
    if (!found) {
      throw new UserError(
        `--replace: no fee rate up to the ${maxFeeRate} sat/vB cap (or within available balance) replaces pending funding tx ${old.txid} ` +
          `(it pays ${old.fee} sat at ${old.feeRate.toFixed(2)} sat/vB; BIP-125 needs ${rule}); refusing`
      );
    }
    if (args.feeRate !== undefined) {
      throw new UserError(
        `--replace: --fee-rate ${feeRate} does not replace pending funding tx ${old.txid} ` +
          `(${old.fee} sat, ${old.feeRate.toFixed(2)} sat/vB; BIP-125 needs ${rule}); use at least --fee-rate ${found.rate}`
      );
    }
    feeRate = found.rate;
    built = found.built;
    source += `, raised to ${feeRate} to clear the BIP-125 increment over the pending funding tx`;
  }
  if (built.txid === old.txid) throw new UserError('--replace: the replacement is identical to the pending funding tx; refusing');
  feeCheck.chosen = feeRate;

  const check = fund.checkFundingTx(built.tx, { pubkey: kp.publicKey, inputValues: built.inputs.map((i) => i.value) });
  if (!check.ok) throw new UserError(`self-check failed: ${check.errors.join('; ')}`);

  warnings.push(`funding outpoint changed from ${old.txid}:0 to ${built.txid}:0`);

  const bip125 = {
    replaces: old.txid,
    oldFee: old.fee,
    oldVsize: old.vsize,
    oldFeeRate: Number(old.feeRate.toFixed(3)),
    minFee: old.fee + Math.ceil(built.vsize * RBF_INCREMENT),
    incrementSatPerVb: RBF_INCREMENT,
  };
  const out = {
    dryRun: !args.send,
    sent: false,
    replace: true,
    ...describeScript(rs, fields, net),
    from: me.address,
    tipHeight,
    blocksToLocktime,
    claimCutoffHeight: fields.locktime - CLAIM_CUTOFF_BLOCKS,
    amountSats: htlcAmount,
    txid: built.txid,
    vout: built.vout,
    outpoint: `${built.txid}:${built.vout}`,
    vsize: built.vsize,
    fee: built.fee,
    feeRate,
    maxFeeRate,
    feeRateSource: source,
    feeCheck,
    bip125,
    inputs: built.inputs,
    changeSats: built.change,
    changeAddress: built.changeAddress,
    hex: built.hex,
    lockRecord: lockRecordPath,
    swap: swapReport(sw),
    warnings,
  };
  if (!args.send) return out;
  if (lockRecordPath) {
    writeAtomic0600(
      lockRecordPath,
      JSON.stringify(
        {
          status: 'replacing',
          txid: old.txid,
          pendingTxid: built.txid,
          replaces: old.txid,
          outpoint: `${built.txid}:${built.vout}`,
          address: built.address,
          amountSats: htlcAmount,
          hashlock: swapHashlock,
          locktime: fields.locktime,
          updatedAt: new Date().toISOString(),
        },
        null,
        2
      ) + '\n'
    );
  }
  const reported = await client.broadcast(built.hex);
  if (reported !== built.txid) throw new UserError(`explorer reported txid ${reported}, expected ${built.txid}`);
  warnings.push(...clientBroadcastWarnings(client));
  if (lockRecordPath) {
    writeAtomic0600(
      lockRecordPath,
      JSON.stringify(
        {
          status: 'sent',
          txid: built.txid,
          replaces: old.txid,
          outpoint: `${built.txid}:${built.vout}`,
          address: built.address,
          amountSats: htlcAmount,
          hashlock: swapHashlock,
          locktime: fields.locktime,
          sentAt: new Date().toISOString(),
        },
        null,
        2
      ) + '\n'
    );
  }
  if (sw && sw.chain === 'btc' && sw.file) {
    try {
      updateSwapFileFundingOutpoint(sw.file, {
        hashlock: swapHashlock,
        txid: built.txid,
        vout: built.vout,
      });
      out.swapOutpointUpdated = true;
    } catch (e) {
      out.swapOutpointUpdated = false;
      warnings.push(`replacement tx ${built.txid}:${built.vout} was broadcast, but updating swap file outpoint failed: ${e.message}`);
    }
  }
  out.sent = true;
  return out;
}

/** Bob funds the HTLC from his P2WPKH key (or with --replace, RBF-bumps an unconfirmed funding tx). Dry run unless --send. */
async function lock(ctx, args0) {
  const net = commandNet(ctx, args0);
  enforceMainnetGuardrails(net, 'lock', args0);
  const client = await requireClient(ctx, args0, net);
  const { args, sw } = bindSwap(args0, 'lock', net);
  const kp = loadKey(need(args, 'keyFile', 'key-file'), net.name);
  const maxFeeRate = resolveMaxFeeRate(args, net.name);
  if (args.replace === true) {
    return replaceFundingLock(ctx, client, args, sw, kp, maxFeeRate, net);
  }

  const bobPub = Buffer.from(kp.publicKey).toString('hex');
  if (args.bobPubkey !== undefined && hexPub('--bob-pubkey', args.bobPubkey) !== bobPub) {
    throw new UserError('--bob-pubkey does not match the key file; the refund key must be the funding key');
  }
  let rs;
  let fields;
  let hashlock;
  let locktime;
  if (args.witnessScript) {
    ({ rs, fields } = scriptFromArgs(args));
    if (fields.bobPubkey.toString('hex') !== bobPub) {
      throw new UserError('--witness-script bobPubkey does not match the key file; the refund key must be the funding key');
    }
    if (fields.locktimeKind !== 'height') {
      throw new UserError(`--locktime ${fields.locktime} must be a block height (< ${htlc.LOCKTIME_THRESHOLD})`);
    }
    hashlock = fields.hashlock.toString('hex');
    locktime = fields.locktime;
  } else {
    hashlock = hex32('--hashlock', need(args, 'hashlock'));
    locktime = uint('--locktime', need(args, 'locktime'), { min: 1, max: htlc.LOCKTIME_THRESHOLD - 1 });
    ({ rs, fields } = scriptFromArgs({ hashlock, alicePubkey: need(args, 'alicePubkey', 'alice-pubkey'), bobPubkey: bobPub, locktime }));
  }
  if (FORBIDDEN_HASHLOCKS.has(hashlock)) {
    throw new UserError('refusing to lock under a PUBLIC TEST-VECTOR hashlock (its preimage is in the docs); make a fresh secret');
  }
  const amount = uint('--amount-sats', need(args, 'amountSats', 'amount-sats'), { min: 1 });
  assertLockSatsForNet(net, amount);
  checkScriptAgainstSwap(fields, sw);

  const lockRecordPath = resolveLockRecordPath(args, sw);
  if (lockRecordPath && fs.existsSync(lockRecordPath)) {
    throw new UserError(
      `refusing double-lock: lock record already exists at ${lockRecordPath} ` +
        '(if the earlier funding tx is stuck unconfirmed, bump it with lock --replace --txid <TXID>)'
    );
  }

  const tipInfo = await fetchTipInfo(client, ctx);
  const tipHeight = tipInfo.tipHeight;
  const blocksToLocktime = locktime - tipInfo.maxTipHeight;
  if (blocksToLocktime < 1) throw new UserError(`--locktime ${locktime} is not above the current tip ${tipInfo.maxTipHeight}; Bob could refund immediately`);
  const { minBlocks: minLockBlocks, maxBlocks: maxLockBlocks, label: boundLabel } = resolveLockBlockBounds(sw, net);
  if (blocksToLocktime > maxLockBlocks) {
    throw new UserError(
      `--locktime ${locktime} is ${blocksToLocktime} blocks away (> ${boundLabel} profile maximum ${maxLockBlocks} blocks); refusing unsafe locktime (looks like a typo)`
    );
  }
  if (blocksToLocktime < minLockBlocks) {
    throw new UserError(
      `--locktime ${locktime} leaves only ${blocksToLocktime} blocks above tip ${tipInfo.maxTipHeight} (< minimum ${minLockBlocks} blocks required for ${boundLabel}); refusing`
    );
  }
  const warnings = [...clientDowngradeWarnings(client)];

  const htlcAddr = htlc.p2wshAddress(rs, net.NET);
  const existingHtlcUtxos = await fetchAddressUtxos(client, htlcAddr, { mode: 'union' });
  if (existingHtlcUtxos.length > 0) {
    const refs = existingHtlcUtxos.map((u) => `${u.txid}:${u.vout} (${u.value} sats)`).join(', ');
    throw new UserError(
      `refusing double-lock: HTLC address ${htlcAddr} already holds ${existingHtlcUtxos.length} unspent output(s): ${refs}`
    );
  }
  const htlcTxCount = await fetchAddressTxCount(client, htlcAddr);
  if (htlcTxCount !== null && htlcTxCount > 0) {
    throw new UserError(
      `refusing double-lock: HTLC address ${htlcAddr} already has ${htlcTxCount} confirmed or mempool transaction(s) (possible already-claimed/refunded HTLC reuse); use a fresh secret and keys`
    );
  }

  const me = fund.p2wpkh(kp.publicKey, net.NET);
  const all = await fetchAddressUtxos(client, me.address, { mode: 'spendable' });
  const spendable = args.allowUnconfirmed ? all : all.filter((u) => u.confirmed);
  if (!spendable.length) {
    throw new UserError(`no ${args.allowUnconfirmed ? '' : 'confirmed '}utxos at ${me.address}${net.name === 'signet' ? '; fund it from a signet faucet first' : ''}`);
  }
  const feeRes = await resolveFeeRate(client, args, { floor: 'soft', maxFeeRate });
  const { feeRate, feeRateSource, feeCheck } = feeRes;
  warnings.push(...feeRes.warnings);
  if (!feeCheck.ok) warnings.push(`--fee-rate ${feeCheck.chosen} is below the explorer's estimate ${feeCheck.estimate} sat/vB for a ${feeCheck.target}-block target; the funding may confirm late`);

  const minEconomicLock = fund.minEconomicLockSats(feeCheck.estimate);
  if (amount < minEconomicLock) {
    const msg =
      `--amount-sats ${amount} is below the economic minimum lock of ${minEconomicLock} sats ` +
      `(at ${feeCheck.estimate} sat/vB 2-block estimate, a ~${fund.EST_CLAIM_VSIZE} vB claim/refund plus ${fund.DUST_P2WSH}-sat dust output would be unclaimable/unrefundable)`;
    if (!args.allowSmallLock) {
      throw new UserError(`refusing: ${msg}. Increase --amount-sats or pass --allow-small-lock.`);
    }
    warnings.push(`${msg} (--allow-small-lock overridden)`);
  }

  let built;
  try {
    built = fund.buildFundingTx({ keyPair: kp, utxos: spendable, witnessScript: rs, amount, feeRate, network: net.NET });
  } catch (e) {
    throw new UserError(e.message);
  }
  const check = fund.checkFundingTx(built.tx, { pubkey: kp.publicKey, inputValues: built.inputs.map((i) => i.value) });
  if (!check.ok) throw new UserError(`self-check failed: ${check.errors.join('; ')}`);

  const out = {
    dryRun: !args.send,
    sent: false,
    ...describeScript(rs, fields, net),
    from: me.address,
    tipHeight,
    blocksToLocktime,
    claimCutoffHeight: locktime - CLAIM_CUTOFF_BLOCKS,
    amountSats: amount,
    minEconomicLockSats: minEconomicLock,
    txid: built.txid,
    vout: built.vout,
    outpoint: `${built.txid}:${built.vout}`,
    vsize: built.vsize,
    fee: built.fee,
    feeRate,
    maxFeeRate,
    feeRateSource,
    feeCheck,
    inputs: built.inputs,
    changeSats: built.change,
    changeAddress: built.changeAddress,
    hex: built.hex,
    lockRecord: lockRecordPath,
    swap: swapReport(sw),
    warnings,
  };
  if (!args.send) return out;

  const baseRecord = {
    status: 'broadcasting',
    txid: built.txid,
    outpoint: `${built.txid}:${built.vout}`,
    address: built.address,
    amountSats: amount,
    hashlock,
    locktime,
    createdAt: new Date().toISOString(),
  };
  if (lockRecordPath) acquireLockRecord(lockRecordPath, baseRecord);

  let reported;
  try {
    reported = await client.broadcast(built.hex);
  } catch (e) {
    // Only release the lock record on a deterministic, non-ambiguous 4xx rejection
    // (excluding HTTP 408 timeout and already-known/missingorspent answers).
    // Keep it on any ambiguous 5xx/timeout/transport error so retries never double-lock.
    const bodyOrMsg = (e && (e.body || e.message)) || '';
    const deterministicReject =
      !(e && e.ambiguous) &&
      e instanceof esplora.ApiError &&
      e.status >= 400 &&
      e.status < 500 &&
      e.status !== 408 &&
      !/already in (block chain|mempool)|txn-already-known|missingorspent/i.test(bodyOrMsg);
    if (lockRecordPath && deterministicReject) {
      try { fs.unlinkSync(lockRecordPath); } catch { /* ignore */ }
    }
    throw e;
  }
  if (reported !== built.txid) throw new UserError(`explorer reported txid ${reported}, expected ${built.txid}`);
  warnings.push(...clientBroadcastWarnings(client));
  if (lockRecordPath) {
    writeAtomic0600(
      lockRecordPath,
      JSON.stringify({ ...baseRecord, status: 'sent', sentAt: new Date().toISOString() }, null, 2) + '\n'
    );
  }
  out.sent = true;
  return out;
}

/**
 * Evaluate ALL candidate spends reported by `dualOutspend` (or single-host `outspend`) against
 * the HTLC redeem script, `checkHtlcSpend`, and `extractPreimage(..., { hashlock, redeemScript, inputIndex })`.
 * Always wraps `Transaction.fromHex` in try/catch, prioritizes cryptographically verified preimages
 * (`sha256(preimage) === hashlock`), and separates consensus-valid spends from invalid/forged ones.
 */
async function inspectOutspendCandidates(client, sp, { txid, vout, rs, fields, utxo }) {
  if (!sp || !sp.spent) {
    return {
      hasCandidates: false,
      evaluated: [],
      valid: [],
      invalid: [],
      pendingNoHex: [],
      preimageCandidate: null,
      primary: null,
    };
  }
  const dual = hasDual(client);
  const activeHostCount = Array.isArray(client.hosts) && client.hosts.length ? client.hosts.length : 1;
  const rawCandidates = Array.isArray(sp.candidates) && sp.candidates.length
    ? sp.candidates
    : [
        {
          txid: sp.txid,
          vin: sp.vin,
          hex: sp.hex,
          verifiedHex: sp.verifiedHex,
          confirmed: sp.confirmed === true,
          confirmedHosts: sp.confirmed === true ? [esplora.redactUrl(client.lastHost || client.base)] : [],
          reportedBy: [esplora.redactUrl(client.lastHost || client.base)],
          blockHeight: sp.confirmed === true ? sp.blockHeight : null,
          verificationError: null,
        },
      ];

  const htlcSpk = htlc.p2wshScriptPubKey(rs);
  const evaluated = await Promise.all(
    rawCandidates.map(async (cand) => {
      const reportedBy = Array.isArray(cand.reportedBy) ? cand.reportedBy : [];
      const allHostsReported = reportedBy.length >= activeHostCount;
      if (cand.verificationError) {
        return {
          txid: cand.txid,
          vin: cand.vin,
          hex: null,
          tx: null,
          confirmed: false,
          blockHeight: null,
          reportedBy,
          allHostsReported,
          status: 'invalid',
          branch: 'unknown',
          scriptCheck: { ok: false, errors: [cand.verificationError] },
          preimage: null,
          hasValidPreimage: false,
          consensusValid: false,
          txidMismatch: /hashes to .* not/.test(cand.verificationError),
        };
      }
      const hex = cand.hex !== undefined ? cand.hex : await client.txHex(cand.txid);
      if (!hex) {
        return {
          txid: cand.txid,
          vin: cand.vin,
          hex: null,
          tx: null,
          confirmed: dual ? false : cand.confirmed === true,
          blockHeight: dual ? null : cand.confirmed === true ? cand.blockHeight : null,
          reportedBy,
          allHostsReported,
          status: 'pendingNoHex',
          branch: null,
          scriptCheck: null,
          preimage: null,
          hasValidPreimage: false,
          consensusValid: false,
          txidMismatch: false,
        };
      }
      let stx;
      try {
        stx = bitcoin.Transaction.fromHex(hex);
      } catch (e) {
        return {
          txid: cand.txid,
          vin: cand.vin,
          hex,
          tx: null,
          confirmed: false,
          blockHeight: null,
          reportedBy,
          allHostsReported,
          status: 'invalid',
          branch: 'unknown',
          scriptCheck: { ok: false, errors: [`cannot decode spending tx hex: ${e.message}`] },
          preimage: null,
          hasValidPreimage: false,
          consensusValid: false,
          txidMismatch: false,
        };
      }
      const inp = stx.ins[cand.vin];
      const txidMatches = stx.getId() === cand.txid;
      const spendsThis =
        txidMatches &&
        !!inp &&
        Buffer.from(inp.hash).reverse().toString('hex') === txid &&
        inp.index === vout;
      if (!spendsThis) {
        return {
          txid: cand.txid,
          vin: cand.vin,
          hex,
          tx: stx,
          confirmed: false,
          blockHeight: null,
          reportedBy,
          allHostsReported,
          status: 'invalid',
          branch: 'unknown',
          scriptCheck: {
            ok: false,
            errors: ['the explorer returned a transaction that is not a spend of this outpoint at the given input'],
          },
          preimage: null,
          hasValidPreimage: false,
          consensusValid: false,
          txidMismatch: !txidMatches,
        };
      }
      const w = inp.witness || [];
      const sel = w.length >= 2 ? Buffer.from(w[w.length - 2]) : null;
      const selTruthy = !!sel && sel.some((b, idx) => b !== 0 && !(idx === sel.length - 1 && b === 0x80));
      let branch = 'unknown';
      if (w.length === 4 && selTruthy) branch = 'claim';
      else if (w.length === 3 && sel && sel.length === 0) branch = 'refund';
      const chk = checkHtlcSpend(stx, cand.vin, { amount: utxo.value, redeemScript: rs, scriptPubKey: htlcSpk });
      const pre = extractPreimage(stx, { hashlock: fields.hashlock, redeemScript: rs, inputIndex: cand.vin });
      const hasValidPreimage = !!pre && sha256(pre).equals(fields.hashlock);
      if (hasValidPreimage) branch = 'claim';
      const consensusValid = chk.ok === true;
      // Consensus-invalid spends can never be confirmed on Bitcoin; never trust a lying explorer's confirmed flag.
      const confirmed = consensusValid && cand.confirmed === true;
      const blockHeight = confirmed ? cand.blockHeight : null;
      return {
        txid: cand.txid,
        vin: cand.vin,
        hex,
        tx: stx,
        confirmed,
        blockHeight,
        reportedBy,
        allHostsReported,
        status: hasValidPreimage || consensusValid ? 'valid' : 'invalid',
        branch,
        scriptCheck: { ok: chk.ok, errors: chk.errors },
        preimage: hasValidPreimage ? pre : null,
        hasValidPreimage,
        consensusValid,
        txidMismatch: false,
      };
    })
  );

  // Prioritize: 1) verified preimage (consensusValid/confirmed first), 2) consensus-valid spend (confirmed, claim before refund),
  // 3) pendingNoHex, 4) invalid.
  const rank = (e) => {
    if (e.hasValidPreimage) return e.consensusValid ? (e.confirmed ? 0 : 1) : 2;
    if (e.consensusValid) return e.confirmed ? 3 : e.branch === 'claim' ? 4 : 5;
    if (e.status === 'pendingNoHex') return 6;
    return 7;
  };
  evaluated.sort((a, b) => rank(a) - rank(b));

  const valid = evaluated.filter((e) => e.consensusValid);
  const invalid = evaluated.filter((e) => e.status === 'invalid');
  const pendingNoHex = evaluated.filter((e) => e.status === 'pendingNoHex');
  const preimageCandidate = evaluated.find((e) => e.hasValidPreimage) || null;
  return {
    hasCandidates: evaluated.length > 0,
    evaluated,
    valid,
    invalid,
    pendingNoHex,
    preimageCandidate,
    primary: evaluated[0] || null,
  };
}

/** Fetch and cryptographically verify a parent transaction hex across verified hosts. */
async function fetchVerifiedParentTx(client, prevTxid, preferredHosts = []) {
  if (typeof client.txHexFromAny === 'function') {
    return client.txHexFromAny(prevTxid, preferredHosts);
  }
  const h = await client.txHex(prevTxid);
  if (!h) return null;
  let tx;
  try {
    tx = bitcoin.Transaction.fromHex(h);
  } catch {
    return null;
  }
  if (tx.getId() !== prevTxid) return null;
  return { hex: h, tx, host: esplora.redactUrl(client.lastHost || client.base) };
}

/** Is the HTLC outpoint funded / confirmed / spent, and by which branch? Extracts the preimage from a claim. */
async function status(ctx, args0) {
  const net = commandNet(ctx, args0);
  const client = await requireClient(ctx, args0, net);
  const { args, sw } = bindSwap(args0, 'status', net);
  const { txid, vout } = outpointArgs(args);
  const { rs, fields } = scriptFromArgs(args);
  checkScriptAgainstSwap(fields, sw);
  const script = describeScript(rs, fields, net);
  const tipInfo = await fetchTipInfo(client, ctx);
  const tipHeight = tipInfo.tipHeight;
  const warnings = [...clientDowngradeWarnings(client)];
  const out = {
    ...script,
    outpoint: `${txid}:${vout}`,
    tipHeight,
    claimCutoffHeight: fields.locktime - CLAIM_CUTOFF_BLOCKS,
    refundableAtTip: fields.locktimeKind === 'height' ? tipInfo.minTipHeight >= fields.locktime : null,
    funded: false,
    valueSats: null,
    confirmed: false,
    blockHeight: null,
    confirmations: 0,
    spent: false,
    spend: null,
    preimageFound: false,
    preimageHash: null,
    preimageMatchesHashlock: null,
    preimage: null, // only with --print-secret
    state: 'not found',
    swap: swapReport(sw),
    ...(warnings.length ? { warnings } : {}),
  };
  const utxo = await fetchHtlcUtxo(client, txid, vout, rs, tipInfo);
  if (!utxo) return out;
  out.funded = true;
  out.valueSats = utxo.value;
  out.confirmed = utxo.confirmed;
  out.blockHeight = utxo.blockHeight;
  out.confirmations = utxo.confirmations;

  const sp = await fetchOutspend(client, txid, vout);
  if (!sp || !sp.spent) {
    out.state = !out.confirmed ? 'funding unconfirmed' : out.refundableAtTip ? 'funded (locktime reached: refundable, still claimable until a refund confirms)' : 'funded (claimable)';
    return out;
  }
  const inspected = await inspectOutspendCandidates(client, sp, { txid, vout, rs, fields, utxo });
  const chosen = inspected.primary;
  out.spent = true;
  const spend = {
    txid: chosen.txid,
    vin: chosen.vin,
    confirmed: chosen.confirmed,
    blockHeight: chosen.blockHeight,
    branch: chosen.branch,
    scriptCheck: chosen.scriptCheck,
  };
  if (chosen.hasValidPreimage && chosen.preimage) {
    // The secret itself is shown only on request (--print-secret); by default the output says it was found and its hash.
    out.preimageFound = true;
    out.preimageHash = '0x' + sha256(chosen.preimage).toString('hex');
    out.preimageMatchesHashlock = sha256(chosen.preimage).equals(fields.hashlock);
    if (args.printSecret) out.preimage = '0x' + chosen.preimage.toString('hex');
  }
  for (const inv of inspected.invalid) {
    if (inv !== chosen) {
      warnings.push(`ignored consensus-invalid outspend candidate ${inv.txid} (${inv.scriptCheck.errors.join('; ')})`);
    }
  }
  if (warnings.length) out.warnings = warnings;
  out.spend = spend;
  out.state = spend.branch === 'claim' ? 'claimed' : spend.branch === 'refund' ? 'refunded' : 'spent (unknown branch)';
  if (!spend.confirmed) out.state += ' (unconfirmed)';
  return out;
}

/**
 * What a pending (unconfirmed) spend of this outpoint must look like for --replace to replace it: the same spend this
 * tool builds (one input, one output, the HTLC witness of this branch, the same payout script and nLockTime), signalling RBF.
 */
async function loadPendingSpend(client, sp, { txid, vout, rs, fields, kind, utxo, destinationScript }) {
  const hex = sp.hex !== undefined && sp.hex !== null ? sp.hex : await client.txHex(sp.txid);
  if (!hex) throw new UserError(`--replace: the explorer no longer has the pending spend ${sp.txid} (replaced or evicted?); check status, then run without --replace`);
  let old;
  try {
    old = bitcoin.Transaction.fromHex(hex);
  } catch (e) {
    throw new UserError(`--replace: pending spend ${sp.txid} has unparseable raw tx hex (${e.message}); refusing`);
  }
  if (old.getId() !== sp.txid) throw new UserError('--replace: the explorer returned a transaction that does not match its txid; refusing');
  const bad = (why) => new UserError(`--replace: the pending spend ${sp.txid} ${why}; refusing`);
  if (old.ins.length !== 1 || old.outs.length !== 1) throw bad('does not have exactly one input and one output (not a spend this tool builds)');
  const inp = old.ins[0];
  if (Buffer.from(inp.hash).reverse().toString('hex') !== txid || inp.index !== vout) throw bad('does not spend this outpoint');
  const chk = checkHtlcSpend(old, 0, { amount: utxo.value, redeemScript: rs, scriptPubKey: htlc.p2wshScriptPubKey(rs) });
  if (chk.branch !== kind) throw bad(`is a ${chk.branch || 'non-HTLC'} spend, not a ${kind}`);
  if (!chk.ok) throw bad(`fails the script check (${chk.errors.join('; ')})`);
  if (inp.sequence >= 0xfffffffe) throw bad(`does not signal RBF (nSequence 0x${inp.sequence.toString(16)}); it cannot be replaced`);
  if (old.locktime !== (kind === 'refund' ? fields.locktime : 0)) throw bad(`has nLockTime ${old.locktime}, not the one this tool builds`);
  if (!Buffer.from(old.outs[0].script).equals(destinationScript)) throw bad('pays another destination than --to (a replacement must pay the same script)');
  const feeBig = BigInt(utxo.value) - BigInt(old.outs[0].value);
  if (feeBig < 0n || feeBig > BigInt(Number.MAX_SAFE_INTEGER)) throw bad(`has invalid fee (${feeBig} sats)`);
  const fee = Number(feeBig);
  if (!Number.isSafeInteger(fee) || fee < 0) throw bad(`has invalid fee (${fee} sats)`);
  return { txid: sp.txid, fee, vsize: old.virtualSize(), feeRate: fee / old.virtualSize() };
}

/**
 * Inspect an unconfirmed spend sitting in the mempool when Bob attempts a plain `refund` at tip >= T_b.
 * Requires `chk.ok === true` before accepting a conflicting spend for fee computation (still runs
 * `extractPreimage` to surface any leaked preimage while ignoring consensus-invalid dummy txs so a
 * lying host cannot drain Bob's fee or deadlock refund). For multi-input claims, fetches and verifies
 * raw parent tx hexes for every input j !== vin and computes exact fee in BigInt (never trusting JSON meta.fee).
 */
async function loadConflictingSpendForRefund(client, sp, { txid, vout, rs, fields, utxo }) {
  const hex = sp.hex !== undefined && sp.hex !== null ? sp.hex : await client.txHex(sp.txid);
  if (!hex) {
    throw new UserError(`outpoint ${txid}:${vout} has an unconfirmed spend ${sp.txid} whose raw tx hex is unavailable; cannot build competing RBF refund`);
  }
  let pendingTx;
  try {
    pendingTx = bitcoin.Transaction.fromHex(hex);
  } catch (e) {
    throw new UserError(`conflicting unconfirmed spend ${sp.txid} has unparseable raw tx hex (${e.message}); refusing`);
  }
  if (pendingTx.getId() !== sp.txid) {
    throw new UserError(`explorer returned raw tx hex whose txid ${pendingTx.getId()} does not match conflicting spend ${sp.txid}; refusing`);
  }
  const inp = pendingTx.ins[sp.vin];
  if (!inp || Buffer.from(inp.hash).reverse().toString('hex') !== txid || inp.index !== vout) {
    throw new UserError(`conflicting spend ${sp.txid} does not spend outpoint ${txid}:${vout} at input ${sp.vin}; refusing`);
  }
  const chk = checkHtlcSpend(pendingTx, sp.vin, { amount: utxo.value, redeemScript: rs, scriptPubKey: htlc.p2wshScriptPubKey(rs) });
  const pre = extractPreimage(pendingTx, { hashlock: fields.hashlock, redeemScript: rs, inputIndex: sp.vin });
  const preimageFound = !!pre && sha256(pre).equals(fields.hashlock);
  const preimageHash = preimageFound ? '0x' + sha256(pre).toString('hex') : null;
  const preimageMatchesHashlock = preimageFound ? true : null;

  if (!chk.ok) {
    return {
      ignoredInvalid: true,
      txid: sp.txid,
      reason: chk.errors.join('; '),
      preimageFound,
      preimageHash,
      preimageMatchesHashlock,
    };
  }
  if (chk.branch === 'refund') {
    throw new UserError(
      `outpoint ${txid}:${vout} is already spent by ${sp.txid} (unconfirmed; if that is your own refund, raise its fee with --replace)`
    );
  }
  if (chk.branch !== 'claim') {
    return {
      ignoredInvalid: true,
      txid: sp.txid,
      reason: `unknown branch: ${chk.errors.join('; ')}`,
      preimageFound,
      preimageHash,
      preimageMatchesHashlock,
    };
  }

  // Verify no duplicate inputs and compute exact sum(prevoutValues) - sum(outs) in BigInt from verified raw tx hexes.
  const seenInputs = new Set();
  let totalIn = 0n;
  for (let j = 0; j < pendingTx.ins.length; j++) {
    const inJ = pendingTx.ins[j];
    const prevTxid = Buffer.from(inJ.hash).reverse().toString('hex');
    const prevVout = inJ.index;
    const key = `${prevTxid}:${prevVout}`;
    if (seenInputs.has(key)) {
      return {
        ignoredInvalid: true,
        txid: sp.txid,
        reason: `duplicate input ${key}`,
        preimageFound,
        preimageHash,
        preimageMatchesHashlock,
      };
    }
    seenInputs.add(key);
    if (j === sp.vin) {
      totalIn += BigInt(utxo.value);
    } else {
      const parent = await fetchVerifiedParentTx(client, prevTxid, sp.reportedBy || []);
      if (!parent) {
        throw new UserError(
          `conflicting multi-input unconfirmed claim ${sp.txid}: cannot fetch verified raw hex of parent tx ${prevTxid} (input ${j}) to compute BIP-125 replacement fee`
        );
      }
      if (prevVout < 0 || prevVout >= parent.tx.outs.length) {
        throw new UserError(
          `conflicting multi-input unconfirmed claim ${sp.txid}: parent tx ${prevTxid} has no output ${prevVout} (input ${j}); refusing`
        );
      }
      const prevVal = BigInt(parent.tx.outs[prevVout].value);
      if (prevVal < 0n) {
        throw new UserError(`conflicting multi-input unconfirmed claim ${sp.txid}: negative parent output value on ${key}; refusing`);
      }
      totalIn += prevVal;
    }
  }

  const sumOuts = pendingTx.outs.reduce((acc, o) => acc + BigInt(o.value), 0n);
  const diff = totalIn - sumOuts;
  if (diff < 0n || diff > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new UserError(`conflicting unconfirmed claim ${sp.txid} has invalid output sum ${sumOuts} vs input sum ${totalIn}; refusing`);
  }
  const pendingFee = Number(diff);
  if (!Number.isSafeInteger(pendingFee) || pendingFee < 0) {
    throw new UserError(`conflicting unconfirmed claim ${sp.txid} has invalid computed fee ${pendingFee}; refusing`);
  }
  const pendingVsize = pendingTx.virtualSize();
  const signalsRbf = pendingTx.ins.some((i) => i.sequence < 0xfffffffe);

  return {
    ignoredInvalid: false,
    txid: sp.txid,
    branch: 'claim',
    fee: pendingFee,
    vsize: pendingVsize,
    feeRate: pendingFee / pendingVsize,
    signalsRbf,
    preimageFound,
    preimageHash,
    preimageMatchesHashlock,
  };
}

/** BIP-125 as policy: the absolute fee rises by at least the incremental relay fee for the new size, and so does the rate. */
function replacementOk(b, old) {
  if (!Number.isSafeInteger(b.fee) || b.fee < 0 || !Number.isSafeInteger(old.fee) || old.fee < 0) return false;
  return b.fee >= old.fee + Math.ceil(b.vsize * RBF_INCREMENT) && b.fee / b.vsize >= old.feeRate + RBF_INCREMENT;
}

/** Shared claim/refund flow (with --replace: the same spend again at a higher fee; refund also competes against unconfirmed claim at T_b). */
async function spendHtlc(ctx, args0, kind) {
  const net = commandNet(ctx, args0);
  enforceMainnetGuardrails(net, kind, args0);
  const client = await requireClient(ctx, args0, net);
  const { args, sw } = bindSwap(args0, kind, net);
  const kp = loadKey(need(args, 'keyFile', 'key-file'), net.name);
  const { txid, vout } = outpointArgs(args);
  const to = assertAddressForNetwork('--to', need(args, 'to'), net.name);
  const { rs, fields } = scriptFromArgs(args);
  checkScriptAgainstSwap(fields, sw);
  assertRoleKey(kp, fields, kind);
  const replace = args.replace === true;
  const maxFeeRate = resolveMaxFeeRate(args, net.name);

  let preimage = null;
  if (kind === 'claim') {
    preimage = await readSecret(ctx, args);
    if (!sha256(preimage).equals(fields.hashlock)) throw new UserError('refusing: sha256(secret) != the hashlock in the script');
  }

  const tipInfo = await fetchTipInfo(client, ctx);
  const tipHeight = tipInfo.tipHeight;
  const utxo = await fetchHtlcUtxo(client, txid, vout, rs, tipInfo);
  if (!utxo) throw new UserError(`outpoint ${txid}:${vout} not found on ${net.name}`);
  if (sw && sw.chain === 'btc' && kind === 'claim' && utxo.value !== sw.sats) {
    throw new UserError(
      `on-chain HTLC UTXO value ${utxo.value} sats disagrees with BTC swap file sats ${sw.sats}; refusing`
    );
  }
  const sp = await fetchOutspend(client, txid, vout);
  const destinationScript = Buffer.from(bitcoin.address.toOutputScript(to, net.NET));

  const warnings = [...clientDowngradeWarnings(client)];
  let old = null;
  let conflictingSpend = null;
  let leakedPreimageInfo = null;

  const inspected = await inspectOutspendCandidates(client, sp, { txid, vout, rs, fields, utxo });
  if (kind === 'refund' && inspected.preimageCandidate && inspected.preimageCandidate.preimage) {
    leakedPreimageInfo = {
      preimageFound: true,
      preimageHash: '0x' + sha256(inspected.preimageCandidate.preimage).toString('hex'),
      preimageMatchesHashlock: true,
    };
  }

  const confirmedValid = inspected.valid.find((c) => c.confirmed);
  const unconfirmedValidSame = inspected.valid.find((c) => !c.confirmed && c.branch === kind);
  const unconfirmedValidOther = inspected.valid.find((c) => !c.confirmed && c.branch !== kind);
  const allHostsNoHex = inspected.pendingNoHex.find((c) => c.allHostsReported);
  const dual = hasDual(client);

  if (replace) {
    if (!inspected.hasCandidates) {
      throw new UserError(`--replace: nothing to replace, ${txid}:${vout} is unspent; run without --replace`);
    }
    if (confirmedValid) {
      throw new UserError(`--replace: ${txid}:${vout} is already spent by ${confirmedValid.txid}, confirmed in block ${confirmedValid.blockHeight}; nothing to replace`);
    }
    if (allHostsNoHex && allHostsNoHex.confirmed) {
      throw new UserError(`--replace: ${txid}:${vout} is already spent by ${allHostsNoHex.txid}, confirmed in block ${allHostsNoHex.blockHeight}; nothing to replace`);
    }
    const targetCand =
      unconfirmedValidSame ||
      unconfirmedValidOther ||
      allHostsNoHex ||
      (!dual ? inspected.invalid[0] : null);
    if (!targetCand) {
      for (const inv of inspected.invalid) {
        warnings.push(`ignored consensus-invalid outspend candidate ${inv.txid} (${inv.scriptCheck.errors.join('; ')})`);
      }
      throw new UserError(`--replace: nothing to replace, ${txid}:${vout} has no valid pending spend; run without --replace`);
    }
    for (const inv of inspected.invalid) {
      if (inv !== targetCand) {
        warnings.push(`ignored consensus-invalid outspend candidate ${inv.txid} (${inv.scriptCheck.errors.join('; ')})`);
      }
    }
    // Verify the pending mempool spend BEFORE cutoff evaluation so claim --replace can prove s is already public.
    old = await loadPendingSpend(client, targetCand, { txid, vout, rs, fields, kind, utxo, destinationScript });
  } else if (inspected.hasCandidates) {
    if (confirmedValid) {
      throw new UserError(`outpoint ${txid}:${vout} is already spent by ${confirmedValid.txid} (confirmed)`);
    }
    if (allHostsNoHex && allHostsNoHex.confirmed) {
      throw new UserError(`outpoint ${txid}:${vout} is already spent by ${allHostsNoHex.txid} (confirmed)`);
    }
    if (kind === 'claim') {
      const activeValid = unconfirmedValidSame || unconfirmedValidOther || allHostsNoHex;
      if (activeValid) {
        throw new UserError(
          `outpoint ${txid}:${vout} is already spent by ${activeValid.txid} (unconfirmed; if that is your own claim, raise its fee with --replace)`
        );
      }
      for (const inv of inspected.invalid) {
        warnings.push(`ignored consensus-invalid outspend report ${inv.txid} (${inv.scriptCheck.errors.join('; ')})`);
      }
      for (const noHex of inspected.pendingNoHex) {
        warnings.push(`ignored unverified hex-less single-host outspend report ${noHex.txid}`);
      }
    } else {
      // kind === 'refund': inspect valid unconfirmed spends; ignore consensus-invalid dummy txs so a lying host
      // cannot drain Bob's fee or deadlock refund (while still surfacing any cryptographically verified preimage).
      const validClaimCand = inspected.valid.find((c) => !c.confirmed && c.branch === 'claim');
      const validRefundCand = inspected.valid.find((c) => !c.confirmed && c.branch === 'refund');
      const singleHostTxidMismatch = !dual ? inspected.invalid.find((c) => c.txidMismatch) : null;

      if (validClaimCand || validRefundCand || singleHostTxidMismatch || allHostsNoHex) {
        // Enforce maturity first before evaluating conflicting spends.
        if (fields.locktimeKind === 'height' && !htlc.isLocktimeReached(fields.locktime, { tipHeight: tipInfo.minTipHeight })) {
          throw new UserError(
            `too early: locktime ${fields.locktime}, tip ${tipInfo.minTipHeight}; ${fields.locktime - tipInfo.minTipHeight} block(s) to go (relayable once tip >= locktime)`
          );
        }
        const candToCheck = validClaimCand || validRefundCand || singleHostTxidMismatch || allHostsNoHex;
        const conflictRes = await loadConflictingSpendForRefund(client, candToCheck, { txid, vout, rs, fields, utxo });
        if (conflictRes.ignoredInvalid) {
          warnings.push(`ignored consensus-invalid conflicting spend ${conflictRes.txid}: ${conflictRes.reason}`);
          if (conflictRes.preimageFound) {
            leakedPreimageInfo = {
              preimageFound: true,
              preimageHash: conflictRes.preimageHash,
              preimageMatchesHashlock: conflictRes.preimageMatchesHashlock,
            };
          }
        } else {
          conflictingSpend = conflictRes;
          old = conflictingSpend;
          if (!conflictingSpend.signalsRbf) {
            warnings.push(`conflicting unconfirmed claim ${conflictingSpend.txid} does not signal opt-in RBF; competing broadcast relies on full-RBF mempools`);
          }
          warnings.push('conflicting unconfirmed claim in mempool; built competing RBF refund');
        }
      }
      for (const inv of inspected.invalid) {
        if (inv !== singleHostTxidMismatch) {
          warnings.push(`ignored consensus-invalid outspend report ${inv.txid} (${inv.scriptCheck.errors.join('; ')})`);
        }
      }
      for (const noHex of inspected.pendingNoHex) {
        if (noHex !== allHostsNoHex) {
          warnings.push(`ignored unverified hex-less single-host outspend report ${noHex.txid}`);
        }
      }
    }
  }

  if (!replace) {
    if (!utxo.confirmed && !args.allowUnconfirmed) throw new UserError('the funding tx is still unconfirmed (or missing a valid block height); wait, or pass --allow-unconfirmed');
    if (kind === 'claim' && !args.allowUnconfirmed) {
      const minConf = args.minConfirmations === undefined ? K_FUND : uint('--min-confirmations', args.minConfirmations, { min: net.name === 'mainnet' ? net.profile.minConfirmations : 1 });
      if (utxo.confirmations < minConf) {
        throw new UserError(`the funding has ${utxo.confirmations} confirmation(s); the design (§3.3 step 9') wants ${K_FUND} before Alice reveals. Wait, or lower --min-confirmations for a rehearsal`);
      }
    }
  }

  if (kind === 'claim') {
    const claimTip = tipInfo.maxTipHeight;
    if (fields.locktimeKind === 'height') {
      const cutoff = fields.locktime - CLAIM_CUTOFF_BLOCKS;
      if (claimTip > cutoff) {
        if (replace) {
          // loadPendingSpend already proved our valid claim (carrying s) is in the mempool:
          // s is already public, so let Alice bump fee to race Bob's refund instead of surrendering both legs.
          warnings.push(
            `replacing already-public claim past T_b - 6 (tip ${claimTip} > cutoff ${cutoff}, locktime ${fields.locktime}): secret is already in the mempool; bumping fee to race for inclusion`
          );
        } else {
          const msg = `tip ${claimTip} is past the claim cutoff ${cutoff} (= locktime ${fields.locktime} - ${CLAIM_CUTOFF_BLOCKS}); Bob's refund may confirm first and he would keep the BTC AND learn the secret`;
          if (!args.ignoreCutoff) throw new UserError(`refusing: ${msg}. Pass --ignore-cutoff only if you accept that.`);
          warnings.push(msg);
        }
      }
    } else if (replace) {
      warnings.push(`replacing already-public claim past T_b - 6 check (time-based locktime ${fields.locktime}): secret is already in the mempool`);
    } else {
      const msg = `time-based locktime (${fields.locktime}) cannot be checked safely against a block-height claim cutoff here`;
      if (!args.ignoreCutoff) throw new UserError(`refusing: ${msg}. Pass --ignore-cutoff only if you accept that.`);
      warnings.push(msg);
    }
  } else if (fields.locktimeKind === 'height') {
    if (!htlc.isLocktimeReached(fields.locktime, { tipHeight: tipInfo.minTipHeight })) {
      throw new UserError(`too early: locktime ${fields.locktime}, tip ${tipInfo.minTipHeight}; ${fields.locktime - tipInfo.minTipHeight} block(s) to go (relayable once tip >= locktime)`);
    }
  } else {
    warnings.push('time-based locktime: maturity is not checked here (needs the tip median-time-past); the node will reject a premature refund');
  }

  const fee = await resolveFeeRate(client, args, { floor: 'hard', maxFeeRate });
  const { feeRateSource, feeCheck } = fee;
  warnings.push(...fee.warnings);
  let feeRate = fee.feeRate;
  const params = { redeemScript: rs, utxo: { txid, vout, value: utxo.value }, destination: to, network: net.NET, keyPair: kp };
  const buildAt = (rate) => {
    try {
      return kind === 'claim' ? htlc.buildClaimTx({ ...params, feeRate: rate, preimage }) : htlc.buildRefundTx({ ...params, feeRate: rate });
    } catch (e) {
      throw new UserError(e.message);
    }
  };
  let built = buildAt(feeRate);
  let source = feeRateSource;
  let bip125 = null;
  if (old) {
    const label = conflictingSpend ? 'competing refund' : '--replace';
    // Smallest whole sat/vB at or above `from` that clears BIP-125 over the pending spend, or null (cap / dust reached).
    const raise = (from) => {
      for (let r = from; r <= maxFeeRate; r++) {
        let b;
        try {
          b = buildAt(r);
        } catch {
          return null;
        }
        if (replacementOk(b, old)) return { rate: r, built: b };
      }
      return null;
    };
    if (!replacementOk(built, old)) {
      const found = raise(feeRate + 1);
      const rule = `fee >= ${old.fee} + 1 sat/vB x the new size and a rate >= ${old.feeRate.toFixed(2)} + ${RBF_INCREMENT} sat/vB`;
      if (!found) {
        throw new UserError(
          `${label}: no fee rate up to the ${maxFeeRate} sat/vB cap (or above the dust limit) replaces the pending spend ${old.txid} ` +
            `(it pays ${old.fee} sat at ${old.feeRate.toFixed(2)} sat/vB; BIP-125 needs ${rule}); refusing`
        );
      }
      if (args.feeRate !== undefined) {
        throw new UserError(
          `${label}: --fee-rate ${feeRate} does not replace the pending spend ${old.txid} ` +
            `(${old.fee} sat, ${old.feeRate.toFixed(2)} sat/vB; BIP-125 needs ${rule}); use at least --fee-rate ${found.rate}`
        );
      }
      feeRate = found.rate;
      built = found.built;
      source += `, raised to ${feeRate} to clear the BIP-125 increment over the pending spend`;
    }
    if (built.txid === old.txid) throw new UserError(`${label}: the replacement is identical to the pending spend; refusing`);
    bip125 = {
      replaces: old.txid,
      oldFee: old.fee,
      oldVsize: old.vsize,
      oldFeeRate: Number(old.feeRate.toFixed(3)),
      minFee: old.fee + Math.ceil(built.vsize * RBF_INCREMENT),
      incrementSatPerVb: RBF_INCREMENT,
      ...(conflictingSpend ? { conflictingBranch: conflictingSpend.branch } : {}),
    };
  }
  feeCheck.chosen = feeRate;
  const chk = checkHtlcSpend(built.tx, 0, {
    amount: utxo.value,
    redeemScript: rs,
    scriptPubKey: htlc.p2wshScriptPubKey(rs),
    chain: fields.locktimeKind === 'height' ? { tipHeight: tipInfo.minTipHeight } : undefined,
  });
  if (!chk.ok) throw new UserError(`self-check failed: ${chk.errors.join('; ')}`);
  if (kind === 'claim' && !extractPreimage(built.tx, { hashlock: fields.hashlock })) throw new UserError('self-check failed: watcher would not see the preimage');

  const out = {
    dryRun: !args.send,
    sent: false,
    network: net.name,
    branch: kind,
    replace,
    outpoint: `${txid}:${vout}`,
    inputSats: utxo.value,
    to,
    outputSats: built.outputValue,
    fee: built.fee,
    feeRate,
    maxFeeRate,
    feeRateSource: source,
    feeCheck,
    bip125,
    vsize: built.vsize,
    txid: built.txid,
    nLockTime: built.tx.locktime,
    nSequence: '0x' + built.tx.ins[0].sequence.toString(16),
    tipHeight,
    locktime: fields.locktime,
    hex: built.hex,
    swap: swapReport(sw),
    warnings,
  };
  if (conflictingSpend) {
    out.preimageFound = conflictingSpend.preimageFound;
    out.preimageHash = conflictingSpend.preimageHash;
    out.preimageMatchesHashlock = conflictingSpend.preimageMatchesHashlock;
    out.conflictingSpend = {
      txid: conflictingSpend.txid,
      branch: conflictingSpend.branch,
      fee: conflictingSpend.fee,
      vsize: conflictingSpend.vsize,
      feeRate: Number(conflictingSpend.feeRate.toFixed(3)),
      preimageFound: conflictingSpend.preimageFound,
      preimageHash: conflictingSpend.preimageHash,
      preimageMatchesHashlock: conflictingSpend.preimageMatchesHashlock,
    };
  } else if (leakedPreimageInfo) {
    out.preimageFound = leakedPreimageInfo.preimageFound;
    out.preimageHash = leakedPreimageInfo.preimageHash;
    out.preimageMatchesHashlock = leakedPreimageInfo.preimageMatchesHashlock;
    warnings.push(`cryptographically verified preimage detected in non-standard/invalid candidate spend (sha256 ${leakedPreimageInfo.preimageHash})`);
  }
  if (kind === 'claim') out.note = 'the hex contains the secret (witness item 2): broadcasting it is the reveal';
  if (!args.send) return out;
  const reported = await client.broadcast(built.hex);
  if (reported !== built.txid) throw new UserError(`explorer reported txid ${reported}, expected ${built.txid}`);
  warnings.push(...clientBroadcastWarnings(client));
  out.sent = true;
  return out;
}

const claim = (ctx, args) => spendHtlc(ctx, args, 'claim');
const refund = (ctx, args) => spendHtlc(ctx, args, 'refund');

/** Sweep all confirmed economic P2WPKH UTXOs of a key (signet or mainnet) to a destination address. Dry run unless --send. */
async function sweep(ctx, args) {
  const net = commandNet(ctx, args);
  const client = await requireClient(ctx, args, net);
  if (args.key !== undefined && args.keyFile !== undefined && path.resolve(String(args.key)) !== path.resolve(String(args.keyFile))) {
    throw new UserError('--key disagrees with --key-file; give one');
  }
  const keyPath = args.key !== undefined ? args.key : args.keyFile;
  if (!keyPath) throw new UserError('missing required --key (or --key-file)');
  const kp = loadKey(keyPath, net.name);
  const to = assertAddressForNetwork('--to', need(args, 'to'), net.name);
  const maxFeeRate = resolveMaxFeeRate(args, net.name);
  const me = fund.p2wpkh(kp.publicKey, net.NET);

  const [all, tipInfo] = await Promise.all([
    fetchAddressUtxos(client, me.address, { mode: 'spendable' }),
    fetchTipInfo(client, ctx),
  ]);
  const confirmed = all.filter((u) => u.confirmed);
  if (!confirmed.length) {
    throw new UserError(`no confirmed utxos at ${me.address} to sweep`);
  }

  const feeRes = await resolveFeeRate(client, args, { floor: 'hard', maxFeeRate });
  const { feeRate, feeRateSource, feeCheck } = feeRes;
  let built;
  try {
    built = fund.buildSweepTx({ keyPair: kp, utxos: confirmed, destination: to, feeRate, network: net.NET });
  } catch (e) {
    throw new UserError(e.message);
  }
  const check = fund.checkFundingTx(built.tx, { pubkey: kp.publicKey, inputValues: built.inputs.map((i) => i.value) });
  if (!check.ok) throw new UserError(`self-check failed: ${check.errors.join('; ')}`);

  const warnings = [...clientDowngradeWarnings(client), ...feeRes.warnings, ...(built.warnings || [])];
  const out = {
    dryRun: !args.send,
    sent: false,
    network: net.name,
    from: me.address,
    to,
    tipHeight: tipInfo.tipHeight,
    inputCount: built.inputs.length,
    unconfirmedSkipped: all.length - confirmed.length,
    uneconomicSkipped: built.skippedUneconomic.length,
    inputSats: built.inputSats,
    outputSats: built.outputValue,
    fee: built.fee,
    feeRate,
    maxFeeRate,
    feeRateSource,
    feeCheck,
    vsize: built.vsize,
    txid: built.txid,
    inputs: built.inputs,
    hex: built.hex,
    warnings,
  };
  if (!args.send) return out;
  const reported = await client.broadcast(built.hex);
  if (reported !== built.txid) throw new UserError(`explorer reported txid ${reported}, expected ${built.txid}`);
  warnings.push(...clientBroadcastWarnings(client));
  out.sent = true;
  return out;
}

/** True if some input of tx carries an HTLC claim witness, i.e. the transaction publishes a swap secret. */
function revealsSecret(tx) {
  return !!extractPreimage(tx);
}

/**
 * Decode and (with --send) broadcast a raw hex transaction. The hex comes from the argument, from --hex-file FILE
 * (strict 0600 on POSIX) or from stdin (--hex-stdin). A transaction that carries a swap secret in its witness (a claim)
 * is refused when it is given on the command line: argv is visible in process listings and shell history, and until it is
 * broadcast the secret is not public.
 */
async function broadcast(ctx, args) {
  const net = commandNet(ctx, args);
  const client = await requireClient(ctx, args, net);
  const sources = [args.hex !== undefined, args.hexFile !== undefined, args.hexStdin === true].filter(Boolean).length;
  if (sources !== 1) throw new UserError('give the transaction as exactly one of HEX, --hex-file FILE or --hex-stdin');
  let raw;
  if (args.hex !== undefined) raw = args.hex;
  else if (args.hexFile !== undefined) {
    raw = readPrivateFile(args.hexFile, 'hex file');
  } else raw = await readStdin(ctx, 'transaction hex');
  const hex = String(raw).trim().replace(/^0x/i, '').toLowerCase();
  if (!/^([0-9a-f]{2})+$/.test(hex)) throw new UserError('the transaction must be hex-encoded');
  let tx;
  try {
    tx = bitcoin.Transaction.fromHex(hex);
  } catch (e) {
    throw new UserError(`not a valid transaction: ${e.message}`);
  }
  if (args.hex !== undefined && revealsSecret(tx)) {
    throw new UserError('this transaction publishes a swap secret in its witness (a claim); do not put it on the command line (process listings, shell history). Use --hex-file FILE or --hex-stdin');
  }
  const outs = tx.outs.map((o) => {
    let addr = null;
    try {
      addr = bitcoin.address.fromOutputScript(Buffer.from(o.script), net.NET);
    } catch {
      /* non-standard */
    }
    return { value: Number(o.value), address: addr, scriptPubKey: Buffer.from(o.script).toString('hex') };
  });
  const warnings = [...clientDowngradeWarnings(client)];
  const out = {
    dryRun: !args.send,
    sent: false,
    network: net.name,
    txid: tx.getId(),
    version: tx.version,
    nLockTime: tx.locktime,
    vsize: tx.virtualSize(),
    inputs: tx.ins.map((i) => ({ txid: Buffer.from(i.hash).reverse().toString('hex'), vout: i.index, sequence: '0x' + i.sequence.toString(16), witnessItems: (i.witness || []).length })),
    outputs: outs,
    revealsSecret: revealsSecret(tx),
    ...(warnings.length ? { warnings } : {}),
  };
  if (!args.send) return out;
  const reported = await client.broadcast(hex);
  if (reported !== out.txid) throw new UserError(`explorer reported txid ${reported}, expected ${out.txid}`);
  const bWarn = clientBroadcastWarnings(client);
  if (bWarn.length) out.warnings = [...warnings, ...bWarn];
  out.sent = true;
  return out;
}

/**
 * Poll status until the outpoint is validly spent (or reveals the preimage) or the tip reaches --until-height (or --max-polls).
 * Bob's reveal watcher: `watch --lock TXID:VOUT` + the script. Stops ONLY when `preimageFound === true` OR a
 * consensus-valid (`scriptCheck.ok === true`) claim/refund spend is verified, so a lying explorer can never kill
 * `watch` early with a forged/consensus-invalid spend or hex-less outspend report.
 */
async function watch(ctx, args) {
  const net = commandNet(ctx, args);
  await requireClient(ctx, args, net);
  const interval = uint('--interval-seconds', args.intervalSeconds === undefined ? 30 : args.intervalSeconds, { min: 1, max: 3600 });
  const untilHeight = args.untilHeight === undefined ? null : uint('--until-height', args.untilHeight);
  const maxPolls = args.maxPolls === undefined ? Infinity : uint('--max-polls', args.maxPolls, { min: 1 });
  const sleep = ctx.sleep || ((s) => new Promise((r) => setTimeout(r, s * 1000)));
  const log = ctx.log || ((m) => process.stderr.write(m + '\n'));
  let polls = 0;
  for (;;) {
    polls++;
    const s = await status(ctx, args);
    const verifiedStop =
      s.preimageFound === true ||
      (s.spent &&
        s.spend &&
        (s.spend.branch === 'claim' || s.spend.branch === 'refund') &&
        s.spend.scriptCheck &&
        s.spend.scriptCheck.ok === true);
    if (verifiedStop) {
      log(`[watch] spent by ${s.spend.txid} (${s.spend.branch}${s.spend.confirmed ? ', confirmed' : ', in the mempool'})${s.preimageFound ? `; preimage found, sha256 ${s.preimageHash}` : ''}`);
      return { ...s, watch: { polls, stoppedBecause: 'spent' } };
    }
    if (untilHeight !== null && s.tipHeight >= untilHeight) return { ...s, watch: { polls, stoppedBecause: 'until-height reached' } };
    if (polls >= maxPolls) return { ...s, watch: { polls, stoppedBecause: 'max-polls reached' } };
    log(`[watch] poll ${polls}: tip ${s.tipHeight}, ${s.state}${untilHeight !== null ? `, until ${untilHeight}` : ''}; next in ${interval}s`);
    await sleep(interval);
  }
}

// ------------------------------------------------------------------- CLI
const SCRIPT = {
  'witness-script': 'v',
  script: 'v',
  hashlock: 'v',
  'alice-pubkey': 'v',
  'bob-pubkey': 'v',
  locktime: 'v',
  'lock-time': 'v',
};
const SPEND = {
  'key-file': 'v',
  txid: 'v',
  vout: 'v',
  lock: 'v',
  to: 'v',
  sats: 'v',
  'fee-rate': 'v',
  'max-fee-rate': 'v',
  'allow-unconfirmed': 'b',
  'allow-no-intent': 'b',
  replace: 'b',
  'require-dual': 'b',
  network: 'v',
  swap: 'v',
  send: 'b',
  ...SCRIPT,
};
const SPECS = {
  keygen: { flags: { out: 'v', network: 'v' }, api: false },
  address: { flags: { ...SCRIPT, network: 'v' }, api: false },
  balance: { flags: { 'require-dual': 'b', network: 'v' }, positional: 'address', api: true },
  tip: { flags: { 'require-dual': 'b', network: 'v' }, api: true },
  lock: {
    flags: {
      'key-file': 'v',
      'witness-script': 'v',
      script: 'v',
      hashlock: 'v',
      'alice-pubkey': 'v',
      'bob-pubkey': 'v',
      locktime: 'v',
      'lock-time': 'v',
      'amount-sats': 'v',
      sats: 'v',
      'fee-rate': 'v',
      'max-fee-rate': 'v',
      'allow-unconfirmed': 'b',
      'allow-small-lock': 'b',
      'allow-no-intent': 'b',
      'lock-record': 'v',
      replace: 'b',
      txid: 'v',
      'require-dual': 'b',
      network: 'v',
      swap: 'v',
      send: 'b',
    },
    api: true,
  },
  status: { flags: { txid: 'v', vout: 'v', lock: 'v', swap: 'v', network: 'v', 'print-secret': 'b', 'require-dual': 'b', ...SCRIPT }, api: true },
  claim: { flags: { ...SPEND, 'secret-file': 'v', 'ignore-cutoff': 'b', 'min-confirmations': 'v' }, api: true },
  refund: { flags: { ...SPEND }, api: true },
  sweep: { flags: { key: 'v', 'key-file': 'v', to: 'v', 'fee-rate': 'v', 'max-fee-rate': 'v', 'require-dual': 'b', send: 'b', network: 'v' }, api: true },
  broadcast: { flags: { send: 'b', 'hex-file': 'v', 'hex-stdin': 'b', 'require-dual': 'b', network: 'v' }, positional: 'hex', api: true },
  watch: { flags: { txid: 'v', vout: 'v', lock: 'v', swap: 'v', network: 'v', 'print-secret': 'b', 'require-dual': 'b', 'interval-seconds': 'v', 'until-height': 'v', 'max-polls': 'v', ...SCRIPT }, api: true },
};
const COMMANDS = { keygen, address, balance, tip, lock, status, claim, refund, sweep, broadcast, watch };

const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const SECRET_FLAG_RE = /^(secret|secret-hex|preimage|s|x|wif|privkey|private-key)(=|$)/i;

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!command || !hasOwn(SPECS, command)) {
    throw new UserError(`usage: node scripts/live.js <${Object.keys(SPECS).join('|')}> [flags]   (default: signet; pass --network mainnet for Bitcoin mainnet)`);
  }
  const spec = SPECS[command];
  const args = Object.create(null);
  const seenFlags = new Set();
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (tok.startsWith('--')) {
      const name = tok.slice(2);
      if (SECRET_FLAG_RE.test(name)) {
        throw new UserError('secrets and private keys are never taken from the command line: use --secret-file / --key-file or pipe on stdin');
      }
      if (!hasOwn(spec.flags, name)) {
        const safeName = name.replace(/=.*$/, '');
        throw new UserError(`unknown flag --${safeName} for "${command}"`);
      }
      if (seenFlags.has(name)) {
        throw new UserError(`duplicate flag --${name} for "${command}"`);
      }
      seenFlags.add(name);
      const kind = spec.flags[name];
      if (kind === 'b') args[camel(name)] = true;
      else {
        const v = rest[++i];
        if (v === undefined || v.startsWith('--')) throw new UserError(`--${name} needs a value`);
        args[camel(name)] = v;
      }
    } else if (spec.positional && args[spec.positional] === undefined) {
      args[spec.positional] = tok;
    } else {
      const safeTok = looksLikeRawWif(tok) || looksLikeRawHex32(tok) ? '[redacted]' : tok;
      throw new UserError(`unexpected argument "${safeTok}"`);
    }
  }
  return { command, args };
}

/**
 * --print-secret and the claim output (its hex contains the secret) go to stdout only. A stdout that is a regular file
 * (shell redirection) is refused: the secret must not be left in a file. `stat` is fs.fstatSync(1) (injectable for tests).
 */
function assertStdoutNotFile(stat, what) {
  if (stat && typeof stat.isFile === 'function' && stat.isFile()) {
    throw new UserError(`${what} is secret and stdout is a file; pipe it to the next command instead of redirecting it into a file`);
  }
}
function stdoutStat() {
  try {
    return fs.fstatSync(1);
  } catch {
    return null;
  }
}

const jsonOut = (obj) => JSON.stringify(obj, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2);

async function main(argv) {
  // Network selection: signet is the default; mainnet is explicit (--network mainnet or BTC_NETWORK=mainnet) and
  // controlled by the source constant BTC_MAINNET_ENABLED in src/network.js (main() never passes allowMainnetForTest).
  const envNetwork = process.env.BTC_NETWORK;
  let envNorm;
  if (envNetwork !== undefined && envNetwork !== '') {
    const e = envNetwork.trim().toLowerCase();
    if (e === 'mainnet' || e === 'bitcoin') envNorm = 'mainnet';
    else if (e === 'signet' || e === 'testnet') envNorm = 'signet';
    else throw new UserError(`BTC_NETWORK=${envNetwork} must be signet or mainnet`);
  }
  const { command, args } = parseArgs(argv);
  if (envNorm !== undefined && args.network !== undefined) {
    const argNorm = String(args.network).trim().toLowerCase();
    if (argNorm !== envNorm) {
      throw new UserError(`BTC_NETWORK=${envNetwork} (${envNorm}) disagrees with --network ${args.network}`);
    }
  }
  const requested = args.network !== undefined ? args.network : envNorm !== undefined ? envNorm : NETWORK_NAME;
  let networkName;
  try {
    networkName = assertNetworkAllowed(requested, { allowMainnetForTest: false });
  } catch (err) {
    throw new UserError(err.message);
  }
  if (args.printSecret) assertStdoutNotFile(stdoutStat(), '--print-secret output');
  if (command === 'claim') assertStdoutNotFile(stdoutStat(), 'the claim output (its hex contains the swap secret)');
  if (['lock', 'claim', 'refund'].includes(command) && args.swap === undefined) {
    process.stderr.write('warning: no --swap FILE, the swap file\'s hashlock, role and phase are not checked\n');
  }
  if (args.printSecret) process.stderr.write('warning: --print-secret writes the swap secret to stdout; do not log or redirect it\n');
  const ctx = { network: networkName, client: SPECS[command].api ? esplora.createClient({ network: networkName }) : null };
  const result = await COMMANDS[command](ctx, args);
  process.stdout.write(jsonOut(result) + '\n');
}

module.exports = {
  keygen, address, balance, tip, lock, status, claim, refund, sweep, broadcast, watch,
  loadKey, readSecret, parseArgs, assertSignetAddress, assertAddressForNetwork, ensureClientVerified, scriptFromArgs, readSwapFile, loadSwapFile: readSwapFile, assertStdoutNotFile, resolveMaxFeeRate, resolveLockBlockBounds, updateSwapFileFundingOutpoint, UserError,
  CLAIM_CUTOFF_BLOCKS, MIN_LOCK_BLOCKS, MAX_LOCK_BLOCKS, BTC_PROFILE_MIN_LOCK_BLOCKS, BTC_PROFILE_MAX_LOCK_BLOCKS, K_FUND, RBF_INCREMENT, FORBIDDEN_HASHLOCKS, NETWORK_NAME, BTC_PROFILE_NETWORK,
};

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    process.stderr.write(`error: ${e instanceof UserError ? e.message : (e && e.message) || String(e)}\n`);
    process.exit(1);
  });
}
