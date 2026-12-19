'use strict';
/*
 * REST client tests against a mocked fetch. The fixtures in fixtures/signet/
 * were recorded from the real https://mempool.space/signet/api on 2026-11-04
 * (tip 329433, tx b02be0c3...7146 in block 329433). No network is used here.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const esplora = require('../src/esplora');

const FX = path.join(__dirname, 'fixtures', 'signet');
const fx = (n) => fs.readFileSync(path.join(FX, n), 'utf8');
const TXID = 'b02be0c37df9b04d06e42db8a33992fcf1ec73e8f4b7dcd2d1d29a3a1ba97146';
const TX_HEX = fx('tx.hex').trim();
const ADDR = 'tb1plrhsgjsez32l07vx0zeda42jxu2dlhfmrdqhyqnmdk7glyq4rr5qlczj2a';
const PREV = JSON.parse(fx('outspend-spent.prevout.json'));

const PRIMARY = 'https://mempool.space/signet/api';
const FALLBACK = 'https://blockstream.info/signet/api';

/** Route table: method+path -> {status, body} or a function. Records every call. */
function mockFetch(routes, { failHosts = [] } = {}) {
  const calls = [];
  const f = async (url, init = {}) => {
    const method = init.method || 'GET';
    const u = new URL(url);
    calls.push({ method, url, host: u.origin, path: u.pathname, body: init.body });
    for (const h of failHosts) if (url.startsWith(h)) throw new TypeError('fetch failed (mock transport error)');
    const pathOnly = url.replace(PRIMARY, '').replace(FALLBACK, '');
    const r = routes[`${method} ${pathOnly}`];
    if (!r) return { ok: false, status: 404, text: async () => 'not found (mock)' };
    const res = typeof r === 'function' ? r(init) : r;
    return { ok: res.status >= 200 && res.status < 300, status: res.status, text: async () => res.body };
  };
  f.calls = calls;
  return f;
}

const ROUTES = {
  'GET /blocks/tip/height': { status: 200, body: fx('tip-height.txt') },
  [`GET /address/${ADDR}/utxo`]: { status: 200, body: fx('address-utxo.json') },
  [`GET /tx/${TXID}`]: { status: 200, body: fx('tx.json') },
  [`GET /tx/${TXID}/hex`]: { status: 200, body: fx('tx.hex') },
  [`GET /tx/${TXID}/status`]: { status: 200, body: fx('tx-status.json') },
  [`GET /tx/${TXID}/outspend/0`]: { status: 200, body: fx('outspend-0.json') },
  [`GET /tx/${PREV.txid}/outspend/${PREV.vout}`]: { status: 200, body: fx('outspend-spent.json') },
  'GET /fee-estimates': { status: 200, body: fx('fee-estimates.json') },
  [`GET /tx/${'0'.repeat(64)}`]: { status: 404, body: 'Transaction not found' },
  [`GET /tx/${'0'.repeat(64)}/outspend/0`]: { status: 404, body: 'Transaction not found' },
  'POST /tx': (init) => (init.body === TX_HEX ? { status: 200, body: TXID } : { status: 400, body: 'sendrawtransaction RPC error: {"code":-22,"message":"TX decode failed"}' }),
};

const client = (over = {}) => esplora.createClient({ base: PRIMARY, fallback: FALLBACK, fetch: mockFetch(ROUTES), ...over });

test('chain guard: only /signet/ API bases are accepted', () => {
  assert.throws(() => esplora.createClient({ base: 'https://mempool.space/api', fetch: async () => {} }), /not a signet endpoint.*mainnet/s);
  assert.throws(() => esplora.createClient({ base: 'https://blockstream.info/api', fetch: async () => {} }), /signet/);
  assert.throws(() => esplora.createClient({ base: 'https://mempool.space/testnet4/api', fetch: async () => {} }), /signet/);
  assert.throws(() => esplora.createClient({ base: PRIMARY, fallback: 'https://mempool.space/api', fetch: async () => {} }), /fallback.*signet/s);
  assert.throws(() => esplora.createClient({ base: 'ftp://x/signet/', fetch: async () => {} }), /http/);
  assert.equal(esplora.assertSignetBase('https://mempool.space/signet/api/'), 'https://mempool.space/signet/api');
  const c = client();
  assert.deepEqual(c.hosts, [PRIMARY, FALLBACK]);
  assert.equal(client({ fallback: null }).hosts.length, 1);
  // the shipped defaults are signet
  assert.match(esplora.DEFAULT_PRIMARY, /\/signet\//);
  assert.match(esplora.DEFAULT_FALLBACK, /\/signet\//);
});

test('tip height, utxos, tx, hex, status, outspend parse the recorded signet fixtures', async () => {
  const c = client();
  assert.equal(await c.tipHeight(), 329433);
  const utxos = await c.addressUtxos(ADDR);
  assert.deepEqual(utxos, [{ txid: TXID, vout: 0, value: 100000063, confirmed: true, blockHeight: 329433 }]);
  const tx = await c.tx(TXID);
  assert.equal(tx.txid, TXID);
  assert.equal(tx.vout[0].value, 100000063);
  assert.equal(tx.vout[0].scriptpubkey_address, ADDR);
  const hex = await c.txHex(TXID);
  assert.match(hex, /^02000000/);
  const bitcoin = require('bitcoinjs-lib');
  assert.equal(bitcoin.Transaction.fromHex(hex).getId(), TXID, 'recorded hex hashes to the recorded txid');
  assert.deepEqual(await c.txStatus(TXID), {
    confirmed: true,
    blockHeight: 329433,
    blockHash: '00000003e827a9cd211d6533ced403dbb11761aadd7f062a4746d4ebddced0f5',
    blockTime: 1793816297,
  });
  assert.deepEqual(await c.outspend(TXID, 0), { spent: false });
  assert.deepEqual(await c.outspend(PREV.txid, PREV.vout), { spent: true, txid: TXID, vin: 0, confirmed: true, blockHeight: 329433 });
  // unknown things are null, not errors
  assert.equal(await c.tx('0'.repeat(64)), null);
  assert.equal(await c.outspend('0'.repeat(64), 0), null);
  assert.equal(await c.txStatus('1'.repeat(64)), null);
  await assert.rejects(() => c.tx('nope'), /txid/);
  await assert.rejects(() => c.addressUtxos('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'), /not a signet/);
});

test('fee rate: API estimate for target 2, floor 1, configurable cap, empty/garbage fail closed', async () => {
  const c = client();
  const m = await c.feeEstimates();
  assert.equal(m['2'], 1); // recorded value
  assert.equal(await c.feeRate(2), 1);
  assert.equal(await c.feeRate(6), 1, '0.1 sat/vB is floored to 1');
  assert.equal(esplora.clampFeeRate(0.5), 1);
  assert.equal(esplora.clampFeeRate(3.2), 4, 'rounded up');
  assert.equal(esplora.clampFeeRate(3901.028), 50, 'blockstream signet returned 3901 sat/vB on 2026-11-04; capped at default 50');
  assert.equal(esplora.clampFeeRate(120, 200), 120, 'configurable maxFeeRate allows higher rates during congestion');
  assert.equal(esplora.clampFeeRate(3901.028, 500), 500, 'clamped at custom maxFeeRate');
  assert.equal(esplora.clampFeeRate(3901.028, 2000), 2000, 'clamped at max ceiling 2000');
  // Fail-closed on garbage, empty, zero, negative, non-finite estimates (never silently fall back to 1 sat/vB)
  for (const bad of [NaN, -3, 0, Infinity, -Infinity, null, undefined, '2']) {
    assert.throws(() => esplora.clampFeeRate(bad), (e) => e instanceof esplora.ApiError);
  }
  assert.equal(esplora.pickEstimate({ 1: 9, 3: 5, 10: 2 }, 2), 9, 'nearest lower target');
  assert.equal(esplora.pickEstimate({ 3: 5, 10: 2 }, 2), 5, 'else the lowest target available');
  for (const badMap of [{}, { 2: 0 }, { 2: -1 }, { 2: NaN }, { 2: null }, { 2: '' }, { 2: 'nope' }, { 2: true }, null, []]) {
    assert.throws(() => esplora.pickEstimate(badMap, 2), (e) => e instanceof esplora.ApiError);
  }
  // Empty /fee-estimates from explorer fails closed on client.feeRate()
  const emptyClient = esplora.createClient({
    base: PRIMARY,
    fallback: null,
    fetch: mockFetch({ 'GET /fee-estimates': { status: 200, body: '{}' } }),
  });
  await assert.rejects(() => emptyClient.feeRate(2), (e) => e instanceof esplora.ApiError && /empty map|no confirmation targets/.test(e.message));
  // validateMaxFeeRate rejects out-of-range / non-integer ceilings
  for (const badCap of [0, -1, 1.5, 2001, NaN, '50']) {
    assert.throws(() => esplora.validateMaxFeeRate(badCap), /maxFeeRate must be an integer/);
  }
  // the blockstream fixture goes through the same clamp
  const bs = JSON.parse(fs.readFileSync(path.join(FX, 'fee-estimates-blockstream.json'), 'utf8'));
  assert.ok(esplora.clampFeeRate(esplora.pickEstimate(bs, 2)) <= 50);
  assert.equal(await client().feeRate(2, { maxFeeRate: 200 }), 1);
});

test('fallback: transport error or 5xx on the primary retries on the fallback; 4xx does not', async () => {
  // primary down entirely
  const f1 = mockFetch(ROUTES, { failHosts: [PRIMARY] });
  const c1 = esplora.createClient({ base: PRIMARY, fallback: FALLBACK, fetch: f1 });
  assert.equal(await c1.tipHeight(), 329433);
  assert.deepEqual(f1.calls.map((x) => x.host), ['https://mempool.space', 'https://blockstream.info']);
  // primary 503
  let n = 0;
  const f2 = async (url, init) => {
    n++;
    if (url.startsWith(PRIMARY)) return { ok: false, status: 503, text: async () => 'busy' };
    return mockFetch(ROUTES)(url, init);
  };
  const c2 = esplora.createClient({ base: PRIMARY, fallback: FALLBACK, fetch: f2 });
  assert.equal(await c2.tipHeight(), 329433);
  assert.equal(n, 2);
  // 404 on the primary is final (no fallback call)
  const f3 = mockFetch(ROUTES);
  const c3 = esplora.createClient({ base: PRIMARY, fallback: FALLBACK, fetch: f3 });
  assert.equal(await c3.tx('0'.repeat(64)), null);
  assert.equal(f3.calls.length, 1);
  // both down -> the error surfaces
  const f4 = mockFetch(ROUTES, { failHosts: [PRIMARY, FALLBACK] });
  await assert.rejects(() => esplora.createClient({ base: PRIMARY, fallback: FALLBACK, fetch: f4 }).tipHeight(), /fetch failed/);
});

test('broadcast: POST /tx with the raw hex; returns verified txid; fans out on >=2 hosts; single-host 400 never retried', async () => {
  const bitcoin = require('bitcoinjs-lib');
  const emptyValidTx = new bitcoin.Transaction().toHex();
  // Single-host mode: 1 POST per call, 400 never retried
  const f1 = mockFetch(ROUTES);
  const c1 = esplora.createClient({ base: PRIMARY, fallback: null, fetch: f1 });
  assert.equal(await c1.broadcast(TX_HEX), TXID);
  const post = f1.calls.find((x) => x.method === 'POST');
  assert.equal(post.path, '/signet/api/tx');
  assert.equal(post.body, TX_HEX);
  await assert.rejects(
    () => c1.broadcast(emptyValidTx),
    (e) => e instanceof esplora.ApiError && e.status === 400 && e.ambiguous === false && /TX decode failed/.test(e.message)
  );
  assert.equal(f1.calls.filter((x) => x.method === 'POST').length, 2, 'single-host rejected POST went once and was never retried');
  await assert.rejects(() => c1.broadcast('zz'), /hex/);
  await assert.rejects(() => c1.broadcast('00'), /invalid raw transaction hex/);

  // Dual-host mode: parallel fan-out to BOTH hosts on POST /tx
  const f2 = mockFetch(ROUTES);
  const c2 = esplora.createClient({ base: PRIMARY, fallback: FALLBACK, fetch: f2 });
  assert.equal(await c2.broadcast(TX_HEX), TXID);
  assert.equal(f2.calls.filter((x) => x.method === 'POST').length, 2, 'dual broadcast fans out in parallel to both hosts');
  assert.deepEqual(c2.lastBroadcast.accepted, [PRIMARY, FALLBACK]);
  assert.deepEqual(c2.lastBroadcast.warnings, []);
});

// ---------------------------------------------------------------- chain identity (verifyChain)

const GENESIS = esplora.SIGNET_GENESIS;
const MAINNET_GENESIS = '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f';
const TESTNET3_GENESIS = '000000000933ea01ad0ee984209779baaec3ced90fa3f408719526f8d77f4943';

test('verifyChain: both hosts report the signet genesis; the constant is the public signet genesis', async () => {
  assert.equal(GENESIS, '00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6');
  const f = mockFetch({ ...ROUTES, 'GET /block-height/0': { status: 200, body: GENESIS + '\n' } });
  const c = esplora.createClient({ base: PRIMARY, fallback: FALLBACK, fetch: f });
  const r = await c.verifyChain();
  assert.deepEqual(r.verified, [PRIMARY, FALLBACK]);
  assert.deepEqual(r.dropped, []);
  assert.equal(r.genesis, GENESIS);
  assert.deepEqual(c.chainVerified, { genesis: GENESIS, hosts: [PRIMARY, FALLBACK] });
  assert.deepEqual(f.calls.map((x) => x.host), ['https://mempool.space', 'https://blockstream.info']);
});

test('verifyChain: a host on another chain is a hard error, whatever its URL says', async () => {
  for (const g of [MAINNET_GENESIS, TESTNET3_GENESIS]) {
    // a "signet" URL that really serves mainnet or testnet3 (same tb1 addresses on testnet: only the genesis tells)
    const f = mockFetch({ ...ROUTES, 'GET /block-height/0': { status: 200, body: g } });
    const c = esplora.createClient({ base: PRIMARY, fallback: null, fetch: f });
    await assert.rejects(() => c.verifyChain(), (e) => e instanceof esplora.ApiError && /not Bitcoin signet/.test(e.message) && e.message.includes(g));
    assert.equal(c.chainVerified, null);
  }
  // the fallback on another chain is just as fatal
  const f2 = async (url, init) => {
    if (url.endsWith('/block-height/0')) return { ok: true, status: 200, text: async () => (url.startsWith(FALLBACK) ? MAINNET_GENESIS : GENESIS) };
    return mockFetch(ROUTES)(url, init);
  };
  await assert.rejects(() => esplora.createClient({ base: PRIMARY, fallback: FALLBACK, fetch: f2 }).verifyChain(), /not Bitcoin signet/);
});

test('verifyChain: an unverifiable host is dropped and never used afterwards; none left is an error', async () => {
  const routes = { ...ROUTES, 'GET /block-height/0': { status: 200, body: GENESIS } };
  // primary unreachable: only the fallback is verified, and every later request goes to it alone
  const f1 = mockFetch(routes, { failHosts: [PRIMARY] });
  const c1 = esplora.createClient({ base: PRIMARY, fallback: FALLBACK, fetch: f1 });
  const r1 = await c1.verifyChain();
  assert.deepEqual(r1.verified, [FALLBACK]);
  assert.equal(r1.dropped.length, 1);
  assert.equal(r1.dropped[0].host, PRIMARY);
  assert.deepEqual(c1.hosts, [FALLBACK]);
  f1.calls.length = 0;
  assert.equal(await c1.tipHeight(), 329433);
  assert.deepEqual(f1.calls.map((x) => x.host), ['https://blockstream.info'], 'the dropped host is not tried');
  // a host whose block 0 answer is not a hash (HTML error page with a 200) is dropped too
  const f2 = async (url, init) => {
    if (url.startsWith(PRIMARY) && url.endsWith('/block-height/0')) return { ok: true, status: 200, text: async () => '<html>nope</html>' };
    return mockFetch(routes)(url, init);
  };
  const r2 = await esplora.createClient({ base: PRIMARY, fallback: FALLBACK, fetch: f2 }).verifyChain();
  assert.deepEqual(r2.verified, [FALLBACK]);
  assert.match(r2.dropped[0].reason, /not a block hash/);
  // 404 on the endpoint (an explorer without it) is dropped; nothing verified -> error
  const f3 = mockFetch(ROUTES); // no route for block-height: 404 everywhere
  await assert.rejects(() => esplora.createClient({ base: PRIMARY, fallback: FALLBACK, fetch: f3 }).verifyChain(), /no API host could be verified/);
});

// ---------------------------------------------------------------- env fallback & schema checks

test('BTC_API_FALLBACK_URL="" genuinely disables the fallback host', () => {
  const prev = process.env.BTC_API_FALLBACK_URL;
  try {
    process.env.BTC_API_FALLBACK_URL = '';
    const c1 = esplora.createClient({ base: PRIMARY, fetch: mockFetch(ROUTES) });
    assert.equal(c1.fallback, null);
    assert.deepEqual(c1.hosts, [PRIMARY]);

    process.env.BTC_API_FALLBACK_URL = '   ';
    const c2 = esplora.createClient({ base: PRIMARY, fetch: mockFetch(ROUTES) });
    assert.equal(c2.fallback, null);
    assert.deepEqual(c2.hosts, [PRIMARY]);

    delete process.env.BTC_API_FALLBACK_URL;
    const c3 = esplora.createClient({ base: PRIMARY, fetch: mockFetch(ROUTES) });
    assert.equal(c3.fallback, esplora.DEFAULT_FALLBACK);
    assert.deepEqual(c3.hosts, [PRIMARY, esplora.DEFAULT_FALLBACK]);
  } finally {
    if (prev === undefined) delete process.env.BTC_API_FALLBACK_URL;
    else process.env.BTC_API_FALLBACK_URL = prev;
  }
});

test('strict schema validation: addressUtxos and outspend reject malformed explorer responses', async () => {
  const badUtxos = [
    JSON.stringify({ not: 'array' }),
    JSON.stringify([null]),
    JSON.stringify([{ txid: 'not-a-txid', vout: 0, value: 1000, status: { confirmed: false } }]),
    JSON.stringify([{ txid: TXID, vout: -1, value: 1000, status: { confirmed: false } }]),
    JSON.stringify([{ txid: TXID, vout: 1.5, value: 1000, status: { confirmed: false } }]),
    JSON.stringify([{ txid: TXID, vout: 0, value: -5, status: { confirmed: false } }]),
    JSON.stringify([{ txid: TXID, vout: 0, value: '1000', status: { confirmed: false } }]),
    JSON.stringify([{ txid: TXID, vout: 0, value: 1000.5, status: { confirmed: false } }]),
    JSON.stringify([{ txid: TXID, vout: 0, value: 1000, status: { confirmed: true } }]), // missing block_height
  ];
  for (const body of badUtxos) {
    const c = esplora.createClient({
      base: PRIMARY,
      fallback: null,
      fetch: mockFetch({ [`GET /address/${ADDR}/utxo`]: { status: 200, body } }),
    });
    await assert.rejects(() => c.addressUtxos(ADDR), (e) => e instanceof esplora.ApiError);
  }

  const badOutspends = [
    'null',
    '[]',
    '{}',
    JSON.stringify({ spent: 'false' }),
    JSON.stringify({ spent: 1 }),
    JSON.stringify({ spent: true, txid: 'short', vin: 0 }),
    JSON.stringify({ spent: true, txid: TXID, vin: -1 }),
    JSON.stringify({ spent: true, txid: TXID, vin: '0' }),
    JSON.stringify({ spent: true, txid: TXID, vin: 0, status: { confirmed: true } }), // missing block_height
  ];
  for (const body of badOutspends) {
    const c = esplora.createClient({
      base: PRIMARY,
      fallback: null,
      fetch: mockFetch({ [`GET /tx/${TXID}/outspend/0`]: { status: 200, body } }),
    });
    await assert.rejects(() => c.outspend(TXID, 0), (e) => e instanceof esplora.ApiError);
  }
});

// ---------------------------------------------------------------- dual-explorer F5 consensus

function dualMockFetch(primaryRoutes, fallbackRoutes) {
  const calls = [];
  const f = async (url, init = {}) => {
    const method = init.method || 'GET';
    const isPrimary = url.startsWith(PRIMARY);
    const base = isPrimary ? PRIMARY : FALLBACK;
    const routes = isPrimary ? primaryRoutes : fallbackRoutes;
    const pathOnly = url.slice(base.length);
    calls.push({ method, host: base, path: pathOnly });
    const r = routes[`${method} ${pathOnly}`];
    if (!r) return { ok: false, status: 404, text: async () => 'not found (mock)' };
    const res = typeof r === 'function' ? r(init) : r;
    if (res instanceof Error) throw res;
    return { ok: res.status >= 200 && res.status < 300, status: res.status, text: async () => res.body };
  };
  f.calls = calls;
  return f;
}

test('dual-explorer F5: verifyChain({ requireDual }), dualTipAndFreshness skew, staleness, and fork checks', async () => {
  const NOW = 1793817000;
  const BLOCK_HASH_A = '00000003e827a9cd211d6533ced403dbb11761aadd7f062a4746d4ebddced0f5';
  const BLOCK_HASH_B = '00000003e827a9cd211d6533ced403dbb11761aadd7f062a4746d4ebddced0f6';
  const BLOCK_HASH_PREV = '00000003e827a9cd211d6533ced403dbb11761aadd7f062a4746d4ebddced0f0';
  const makeRoutes = (height, hash, timestamp, previousblockhash = BLOCK_HASH_PREV) => ({
    'GET /block-height/0': { status: 200, body: GENESIS },
    'GET /blocks/tip/height': { status: 200, body: String(height) },
    'GET /blocks/tip/hash': { status: 200, body: hash },
    [`GET /block/${hash}`]: { status: 200, body: JSON.stringify({ id: hash, height, timestamp, previousblockhash }) },
  });

  // 1-block skew within default maxTipSkew = 1 succeeds when higher block's previousblockhash matches lower host's tip
  const c1 = esplora.createClient({
    base: PRIMARY,
    fallback: FALLBACK,
    fetch: dualMockFetch(makeRoutes(329433, BLOCK_HASH_A, NOW - 120, BLOCK_HASH_B), makeRoutes(329432, BLOCK_HASH_B, NOW - 700)),
  });
  await c1.verifyChain(GENESIS, { requireDual: true });
  const tip1 = await c1.dualTipAndFreshness({ nowSecs: NOW });
  assert.equal(tip1.dualVerified, true);
  assert.equal(tip1.headerTimeChecked, true);
  assert.equal(tip1.tipHeight, 329432);
  assert.equal(tip1.minTipHeight, 329432);
  assert.equal(tip1.maxTipHeight, 329433);
  assert.equal(tip1.skew, 1);

  // Tip skew > maxTipSkew fails closed
  const cSkew = esplora.createClient({
    base: PRIMARY,
    fallback: FALLBACK,
    fetch: dualMockFetch(makeRoutes(329435, BLOCK_HASH_A, NOW - 60), makeRoutes(329432, BLOCK_HASH_B, NOW - 700)),
  });
  await cSkew.verifyChain();
  await assert.rejects(() => cSkew.dualTipAndFreshness({ nowSecs: NOW }), /tip height disagreement.*skew 3 > max 1/);

  // Stale tip header timestamp (> 7200s) fails closed (F5 staleness guard)
  const cStale = esplora.createClient({
    base: PRIMARY,
    fallback: FALLBACK,
    fetch: dualMockFetch(makeRoutes(329433, BLOCK_HASH_A, NOW - 60), makeRoutes(329433, BLOCK_HASH_A, NOW - 8000)),
  });
  await cStale.verifyChain();
  await assert.rejects(() => cStale.dualTipAndFreshness({ nowSecs: NOW }), /is stale.*8000s old/);

  // Future tip header timestamp (> +7200s) fails closed
  const cFuture = esplora.createClient({
    base: PRIMARY,
    fallback: FALLBACK,
    fetch: dualMockFetch(makeRoutes(329433, BLOCK_HASH_A, NOW + 9000), makeRoutes(329433, BLOCK_HASH_A, NOW - 60)),
  });
  await cFuture.verifyChain();
  await assert.rejects(() => cFuture.dualTipAndFreshness({ nowSecs: NOW }), /future timestamp/);

  // Same height with conflicting tip hashes (chain fork / lying host) fails closed
  const cFork = esplora.createClient({
    base: PRIMARY,
    fallback: FALLBACK,
    fetch: dualMockFetch(makeRoutes(329433, BLOCK_HASH_A, NOW - 60), makeRoutes(329433, BLOCK_HASH_B, NOW - 60)),
  });
  await cFork.verifyChain();
  await assert.rejects(() => cFork.dualTipAndFreshness({ nowSecs: NOW }), /tip block hash conflict at height 329433/);

  // requireDual fails if one host is unreachable during verifyChain
  const cDrop = esplora.createClient({
    base: PRIMARY,
    fallback: FALLBACK,
    fetch: dualMockFetch(makeRoutes(329433, BLOCK_HASH_A, NOW - 60), { 'GET /block-height/0': new TypeError('offline') }),
  });
  await assert.rejects(() => cDrop.verifyChain(GENESIS, { requireDual: true }), /dual-explorer corroboration required.*only 1/);
});

test('dual-explorer F5: dualTxAndHex verifies byte-for-byte hex, JSON cross-check, and conservative confirmations', async () => {
  const txJson = JSON.parse(fx('tx.json'));
  const txHex = fx('tx.hex').trim();
  const baseA = {
    'GET /block-height/0': { status: 200, body: GENESIS },
    [`GET /tx/${TXID}`]: { status: 200, body: JSON.stringify(txJson) },
    [`GET /tx/${TXID}/hex`]: { status: 200, body: txHex },
  };

  // Both confirmed at same height -> confirmed: true, dualVerified: true
  const cOk = esplora.createClient({ base: PRIMARY, fallback: FALLBACK, fetch: dualMockFetch(baseA, baseA) });
  await cOk.verifyChain();
  const resOk = await cOk.dualTxAndHex(TXID);
  assert.equal(resOk.dualVerified, true);
  assert.equal(resOk.confirmed, true);
  assert.equal(resOk.blockHeight, 329433);
  assert.equal(resOk.hex, txHex.toLowerCase());

  // Host A says confirmed, Host B says unconfirmed -> conservative confirmed: false
  const unconfB = {
    ...baseA,
    [`GET /tx/${TXID}`]: { status: 200, body: JSON.stringify({ ...txJson, status: { confirmed: false } }) },
  };
  const cUnconf = esplora.createClient({ base: PRIMARY, fallback: FALLBACK, fetch: dualMockFetch(baseA, unconfB) });
  await cUnconf.verifyChain();
  const resUnconf = await cUnconf.dualTxAndHex(TXID);
  assert.equal(resUnconf.confirmed, false);
  assert.equal(resUnconf.blockHeight, null);

  // Visibility disagreement (found on A, 404 on B) -> fails closed
  const cMissing = esplora.createClient({
    base: PRIMARY,
    fallback: FALLBACK,
    fetch: dualMockFetch(baseA, { 'GET /block-height/0': { status: 200, body: GENESIS } }),
  });
  await cMissing.verifyChain();
  await assert.rejects(() => cMissing.dualTxAndHex(TXID), /visibility disagreement/);

  // Tampered JSON value vs verified raw tx -> fails closed
  const tamperedJson = JSON.parse(JSON.stringify(txJson));
  tamperedJson.vout[0].value += 1;
  const cTamper = esplora.createClient({
    base: PRIMARY,
    fallback: FALLBACK,
    fetch: dualMockFetch(baseA, { ...baseA, [`GET /tx/${TXID}`]: { status: 200, body: JSON.stringify(tamperedJson) } }),
  });
  await cTamper.verifyChain();
  await assert.rejects(() => cTamper.dualTxAndHex(TXID), /disagrees with raw tx/);
});

test('dual-explorer F5: dualOutspend surfaces a verified spend from EITHER host so no explorer can hide a reveal', async () => {
  const txHex = fx('tx.hex').trim();
  const spentObj = JSON.parse(fx('outspend-spent.json')); // TXID spends PREV.txid:PREV.vout at vin 0
  const hostALagging = {
    'GET /block-height/0': { status: 200, body: GENESIS },
    [`GET /tx/${PREV.txid}/outspend/${PREV.vout}`]: { status: 200, body: JSON.stringify({ spent: false }) },
  };
  const hostBSeesSpend = {
    'GET /block-height/0': { status: 200, body: GENESIS },
    [`GET /tx/${PREV.txid}/outspend/${PREV.vout}`]: { status: 200, body: JSON.stringify(spentObj) },
    [`GET /tx/${TXID}/hex`]: { status: 200, body: txHex },
  };
  const c = esplora.createClient({ base: PRIMARY, fallback: FALLBACK, fetch: dualMockFetch(hostALagging, hostBSeesSpend) });
  await c.verifyChain();
  const sp = await c.dualOutspend(PREV.txid, PREV.vout);
  assert.equal(sp.spent, true);
  assert.equal(sp.verified, true);
  assert.equal(sp.verifiedHex, true);
  assert.equal(sp.confirmed, false, 'single host reporting confirmed:true must NOT set confirmed:true in dual mode');
  assert.equal(sp.txid, TXID);
  assert.equal(sp.vin, 0);
  assert.equal(sp.hex, txHex.toLowerCase());
  assert.deepEqual(sp.reportedBy, [FALLBACK]);
  assert.deepEqual(sp.confirmedHosts, [FALLBACK]);
  assert.equal(sp.candidates.length, 1);

  // Bogus spend hex reported by one host is surfaced as verifiedHex:false (never crashes/DoSs dualOutspend!)
  const hostBForged = {
    'GET /block-height/0': { status: 200, body: GENESIS },
    [`GET /tx/${PREV.txid}/outspend/${PREV.vout}`]: {
      status: 200,
      body: JSON.stringify({ spent: true, txid: '11'.repeat(32), vin: 0, status: { confirmed: true, block_height: 329433 } }),
    },
    [`GET /tx/${'11'.repeat(32)}/hex`]: { status: 200, body: txHex }, // hashes to TXID, not 11..11
  };
  const cBad = esplora.createClient({ base: PRIMARY, fallback: FALLBACK, fetch: dualMockFetch(hostALagging, hostBForged) });
  await cBad.verifyChain();
  const spBad = await cBad.dualOutspend(PREV.txid, PREV.vout);
  assert.equal(spBad.spent, true);
  assert.equal(spBad.verified, false);
  assert.equal(spBad.verifiedHex, false);
  assert.equal(spBad.confirmed, false);
  assert.equal(spBad.dualVerified, false);
  assert.equal(spBad.candidates.length, 1);
  assert.equal(spBad.candidates[0].verifiedHex, false);
  assert.match(spBad.candidates[0].verificationError, /hashes to/);
});

test('dual-explorer F5: dualFeeRate takes conservative max and fails closed; dualAddressUtxos checks union/intersection', async () => {
  const c = esplora.createClient({
    base: PRIMARY,
    fallback: FALLBACK,
    fetch: dualMockFetch(
      {
        'GET /block-height/0': { status: 200, body: GENESIS },
        'GET /fee-estimates': { status: 200, body: JSON.stringify({ 2: 2 }) },
        [`GET /address/${ADDR}/utxo`]: { status: 200, body: fx('address-utxo.json') },
      },
      {
        'GET /block-height/0': { status: 200, body: GENESIS },
        'GET /fee-estimates': { status: 200, body: JSON.stringify({ 2: 14 }) },
        [`GET /address/${ADDR}/utxo`]: { status: 200, body: '[]' },
      }
    ),
  });
  await c.verifyChain();
  assert.equal(await c.dualFeeRate(2), 14);
  const u = await c.dualAddressUtxos(ADDR);
  assert.equal(u.union.length, 1, 'union sees UTXO reported by either host (guards double-lock)');
  assert.equal(u.intersection.length, 0, 'intersection requires both hosts to agree');

  // Empty /fee-estimates on fallback fails dualFeeRate closed
  const cEmpty = esplora.createClient({
    base: PRIMARY,
    fallback: FALLBACK,
    fetch: dualMockFetch(
      { 'GET /block-height/0': { status: 200, body: GENESIS }, 'GET /fee-estimates': { status: 200, body: JSON.stringify({ 2: 5 }) } },
      { 'GET /block-height/0': { status: 200, body: GENESIS }, 'GET /fee-estimates': { status: 200, body: '{}' } }
    ),
  });
  await cEmpty.verifyChain();
  await assert.rejects(() => cEmpty.dualFeeRate(2), (e) => e instanceof esplora.ApiError);
});

test('dual-explorer edge cases: host deduplication, /block-height fallback, unavailable header, and claim preference on conflict', async () => {
  // Same host with different case / default port deduplicates to 1 host (cannot fake dual corroboration)
  const dup = esplora.createClient({
    base: 'https://mempool.space/signet/api',
    fallback: 'https://MEMPOOL.SPACE:443/signet/api/',
    fetch: mockFetch(ROUTES),
  });
  assert.equal(dup.hosts.length, 1);

  // dualTipAndFreshness falls back to /block-height/:height when /blocks/tip/hash is 404
  const NOW = 1793817000;
  const BH = '00000003e827a9cd211d6533ced403dbb11761aadd7f062a4746d4ebddced0f5';
  const viaHeight = {
    'GET /block-height/0': { status: 200, body: GENESIS },
    'GET /blocks/tip/height': { status: 200, body: '329433' },
    'GET /block-height/329433': { status: 200, body: BH },
    [`GET /block/${BH}`]: { status: 200, body: JSON.stringify({ id: BH, height: 329433, timestamp: NOW - 100 }) },
  };
  const cHeight = esplora.createClient({ base: PRIMARY, fallback: FALLBACK, fetch: dualMockFetch(viaHeight, viaHeight) });
  await cHeight.verifyChain();
  const tHeight = await cHeight.dualTipAndFreshness({ nowSecs: NOW });
  assert.equal(tHeight.headerTimeChecked, true);
  assert.equal(tHeight.tipHeight, 329433);

  // When block endpoints are 404 (not served), dualTipAndFreshness FAILS CLOSED by default
  // and only allows skipping headers with explicit test-only { allowMissingHeader: true }.
  const heightOnly = {
    'GET /block-height/0': { status: 200, body: GENESIS },
    'GET /blocks/tip/height': { status: 200, body: '329433' },
  };
  const cNoHdr = esplora.createClient({ base: PRIMARY, fallback: FALLBACK, fetch: dualMockFetch(heightOnly, heightOnly) });
  await cNoHdr.verifyChain();
  await assert.rejects(
    () => cNoHdr.dualTipAndFreshness({ nowSecs: NOW }),
    (e) => e instanceof esplora.ApiError && /404 for tip block header metadata/.test(e.message)
  );
  const tNoHdr = await cNoHdr.dualTipAndFreshness({ nowSecs: NOW, allowMissingHeader: true });
  assert.equal(tNoHdr.headerTimeChecked, false);
  assert.equal(tNoHdr.tipHeight, 329433);

  // dualOutspend returns BOTH candidates on refund/claim conflict and prioritizes verified claim in top summary
  const htlc = require('../src/htlc');
  const H = require('./helpers');
  const rs = H.redeemScript();
  const utxo = { txid: 'aa'.repeat(32), vout: 0, value: 100000 };
  const claim = htlc.buildClaimTx({ redeemScript: rs, utxo, destination: H.DEST, network: 'signet', preimage: H.PREIMAGE, keyPair: H.alice, feeRate: 3 });
  const refund = htlc.buildRefundTx({ redeemScript: rs, utxo, destination: H.DEST, network: 'signet', keyPair: H.bob, feeRate: 5 });
  const hostARefund = {
    'GET /block-height/0': { status: 200, body: GENESIS },
    [`GET /tx/${utxo.txid}/outspend/0`]: { status: 200, body: JSON.stringify({ spent: true, txid: refund.txid, vin: 0, status: { confirmed: false } }) },
    [`GET /tx/${refund.txid}/hex`]: { status: 200, body: refund.hex },
  };
  const hostBClaim = {
    'GET /block-height/0': { status: 200, body: GENESIS },
    [`GET /tx/${utxo.txid}/outspend/0`]: { status: 200, body: JSON.stringify({ spent: true, txid: claim.txid, vin: 0, status: { confirmed: false } }) },
    [`GET /tx/${claim.txid}/hex`]: { status: 200, body: claim.hex },
  };
  const cRace = esplora.createClient({ base: PRIMARY, fallback: FALLBACK, fetch: dualMockFetch(hostARefund, hostBClaim) });
  await cRace.verifyChain();
  const spRace = await cRace.dualOutspend(utxo.txid, 0);
  assert.equal(spRace.spent, true);
  assert.equal(spRace.txid, claim.txid, 'claim spend takes priority over competing unconfirmed refund so preimage is surfaced');
  assert.equal(spRace.hex, claim.hex);
  assert.equal(spRace.candidates.length, 2, 'BOTH distinct candidate spends are returned for full HTLC verification');
  assert.deepEqual(
    spRace.candidates.map((x) => x.txid).sort(),
    [claim.txid, refund.txid].sort()
  );
});

// ---------------------------------------------------------------- audit regressions (esplora)

test('audit CRITICAL-1 & LOW-5: dualOutspend returns all candidates, conservative confirmed, and strict dualVerified on 404/hex-less', async () => {
  const htlc = require('../src/htlc');
  const H = require('./helpers');
  const rs = H.redeemScript();
  const utxo = { txid: 'bb'.repeat(32), vout: 0, value: 100000 };
  const claim = htlc.buildClaimTx({ redeemScript: rs, utxo, destination: H.DEST, network: 'signet', preimage: H.PREIMAGE, keyPair: H.alice, feeRate: 3 });
  const refund = htlc.buildRefundTx({ redeemScript: rs, utxo, destination: H.DEST, network: 'signet', keyPair: H.bob, feeRate: 5 });

  // 1) Lying Host A claims refund is CONFIRMED while honest Host B sees unconfirmed claim -> BOTH returned, NEITHER confirmed!
  const cLie = esplora.createClient({
    base: PRIMARY,
    fallback: FALLBACK,
    fetch: dualMockFetch(
      {
        'GET /block-height/0': { status: 200, body: GENESIS },
        [`GET /tx/${utxo.txid}/outspend/0`]: { status: 200, body: JSON.stringify({ spent: true, txid: refund.txid, vin: 0, status: { confirmed: true, block_height: 329433 } }) },
        [`GET /tx/${refund.txid}/hex`]: { status: 200, body: refund.hex },
      },
      {
        'GET /block-height/0': { status: 200, body: GENESIS },
        [`GET /tx/${utxo.txid}/outspend/0`]: { status: 200, body: JSON.stringify({ spent: true, txid: claim.txid, vin: 0, status: { confirmed: false } }) },
        [`GET /tx/${claim.txid}/hex`]: { status: 200, body: claim.hex },
      }
    ),
  });
  await cLie.verifyChain();
  const spLie = await cLie.dualOutspend(utxo.txid, 0);
  assert.equal(spLie.candidates.length, 2);
  assert.equal(spLie.confirmed, false);
  for (const cand of spLie.candidates) assert.equal(cand.confirmed, false, 'single host cannot forge confirmed:true');

  // 2) Hex-less (404 on /tx/:id/hex) confirmed report from both hosts NEVER gets confirmed:true or dualVerified:true
  const hexLess = {
    'GET /block-height/0': { status: 200, body: GENESIS },
    [`GET /tx/${utxo.txid}/outspend/0`]: { status: 200, body: JSON.stringify({ spent: true, txid: claim.txid, vin: 0, status: { confirmed: true, block_height: 329433 } }) },
  };
  const cNoHex = esplora.createClient({ base: PRIMARY, fallback: FALLBACK, fetch: dualMockFetch(hexLess, hexLess) });
  await cNoHex.verifyChain();
  const spNoHex = await cNoHex.dualOutspend(utxo.txid, 0);
  assert.equal(spNoHex.spent, true);
  assert.equal(spNoHex.verifiedHex, false);
  assert.equal(spNoHex.confirmed, false, 'hex-less spend must never be marked confirmed:true');
  assert.equal(spNoHex.dualVerified, false, 'hex-less spend must never be marked dualVerified:true');

  // 3) LOW-5: One host returns 404 on outspend while other says {spent:false} -> dualVerified MUST be false
  const c404 = esplora.createClient({
    base: PRIMARY,
    fallback: FALLBACK,
    fetch: dualMockFetch(
      { 'GET /block-height/0': { status: 200, body: GENESIS }, [`GET /tx/${utxo.txid}/outspend/0`]: { status: 200, body: JSON.stringify({ spent: false }) } },
      { 'GET /block-height/0': { status: 200, body: GENESIS } } // 404 on outspend
    ),
  });
  await c404.verifyChain();
  const sp404 = await c404.dualOutspend(utxo.txid, 0);
  assert.equal(sp404.spent, false);
  assert.equal(sp404.dualVerified, false);

  // 4) Both hosts confirm the same verified claim at same height -> confirmed:true, dualVerified:true
  const bothConf = {
    'GET /block-height/0': { status: 200, body: GENESIS },
    [`GET /tx/${utxo.txid}/outspend/0`]: { status: 200, body: JSON.stringify({ spent: true, txid: claim.txid, vin: 0, status: { confirmed: true, block_height: 329433 } }) },
    [`GET /tx/${claim.txid}/hex`]: { status: 200, body: claim.hex },
  };
  const cBoth = esplora.createClient({ base: PRIMARY, fallback: FALLBACK, fetch: dualMockFetch(bothConf, bothConf) });
  await cBoth.verifyChain();
  const spBoth = await cBoth.dualOutspend(utxo.txid, 0);
  assert.equal(spBoth.confirmed, true);
  assert.equal(spBoth.blockHeight, 329433);
  assert.equal(spBoth.dualVerified, true);
  assert.deepEqual(spBoth.confirmedHosts.sort(), [FALLBACK, PRIMARY].sort());
});

test('audit HIGH-2: parseUtxoList rejects duplicate txid:vout and dualAddressUtxos uses Set for hosts', async () => {
  const dupList = JSON.stringify([
    { txid: TXID, vout: 0, value: 50000, status: { confirmed: true, block_height: 329433 } },
    { txid: TXID.toUpperCase(), vout: 0, value: 50000, status: { confirmed: true, block_height: 329433 } },
  ]);
  const cDup = esplora.createClient({
    base: PRIMARY,
    fallback: null,
    fetch: mockFetch({ [`GET /address/${ADDR}/utxo`]: { status: 200, body: dupList } }),
  });
  await assert.rejects(() => cDup.addressUtxos(ADDR), (e) => e instanceof esplora.ApiError && /duplicate outpoint/.test(e.message));

  const cDualDup = esplora.createClient({
    base: PRIMARY,
    fallback: FALLBACK,
    fetch: dualMockFetch(
      { 'GET /block-height/0': { status: 200, body: GENESIS }, [`GET /address/${ADDR}/utxo`]: { status: 200, body: dupList } },
      { 'GET /block-height/0': { status: 200, body: GENESIS }, [`GET /address/${ADDR}/utxo`]: { status: 200, body: '[]' } }
    ),
  });
  await cDualDup.verifyChain();
  await assert.rejects(() => cDualDup.dualAddressUtxos(ADDR), /duplicate outpoint/);
});

test('audit HIGH-3: fork check at minTipHeight on 1-block skew and non-optional blk.id/blk.height', async () => {
  const NOW = 1793817000;
  const H33 = '00000003e827a9cd211d6533ced403dbb11761aadd7f062a4746d4ebddced033';
  const H32_A = '00000003e827a9cd211d6533ced403dbb11761aadd7f062a4746d4ebddced032';
  const H32_FORK = '00000003e827a9cd211d6533ced403dbb11761aadd7f062a4746d4ebddced099';

  // 1-block fork: Host A at 329433 has previousblockhash = H32_A, Host B at 329432 has tipHash = H32_FORK -> MUST REJECT!
  const cFork1 = esplora.createClient({
    base: PRIMARY,
    fallback: FALLBACK,
    fetch: dualMockFetch(
      {
        'GET /block-height/0': { status: 200, body: GENESIS },
        'GET /blocks/tip/height': { status: 200, body: '329433' },
        'GET /blocks/tip/hash': { status: 200, body: H33 },
        [`GET /block/${H33}`]: { status: 200, body: JSON.stringify({ id: H33, height: 329433, timestamp: NOW - 30, previousblockhash: H32_A }) },
      },
      {
        'GET /block-height/0': { status: 200, body: GENESIS },
        'GET /blocks/tip/height': { status: 200, body: '329432' },
        'GET /blocks/tip/hash': { status: 200, body: H32_FORK },
        [`GET /block/${H32_FORK}`]: { status: 200, body: JSON.stringify({ id: H32_FORK, height: 329432, timestamp: NOW - 600 }) },
      }
    ),
  });
  await cFork1.verifyChain();
  await assert.rejects(() => cFork1.dualTipAndFreshness({ nowSecs: NOW }), /fork conflict at height 329432/);

  // 1-block skew fallback to /block-height/329432 when previousblockhash omitted: passes when matching, rejects on conflict
  const cViaHeightOk = esplora.createClient({
    base: PRIMARY,
    fallback: FALLBACK,
    fetch: dualMockFetch(
      {
        'GET /block-height/0': { status: 200, body: GENESIS },
        'GET /blocks/tip/height': { status: 200, body: '329433' },
        'GET /blocks/tip/hash': { status: 200, body: H33 },
        [`GET /block/${H33}`]: { status: 200, body: JSON.stringify({ id: H33, height: 329433, timestamp: NOW - 30 }) },
        'GET /block-height/329432': { status: 200, body: H32_A },
      },
      {
        'GET /block-height/0': { status: 200, body: GENESIS },
        'GET /blocks/tip/height': { status: 200, body: '329432' },
        'GET /blocks/tip/hash': { status: 200, body: H32_A },
        [`GET /block/${H32_A}`]: { status: 200, body: JSON.stringify({ id: H32_A, height: 329432, timestamp: NOW - 600 }) },
      }
    ),
  });
  await cViaHeightOk.verifyChain();
  assert.equal((await cViaHeightOk.dualTipAndFreshness({ nowSecs: NOW })).tipHeight, 329432);

  // Missing blk.id or missing/mismatched blk.height is rejected (non-optional)
  for (const badBlk of [
    { height: 329433, timestamp: NOW - 30 }, // missing id
    { id: H32_A, height: 329433, timestamp: NOW - 30 }, // mismatched id
    { id: H33, timestamp: NOW - 30 }, // missing height
    { id: H33, height: 329432, timestamp: NOW - 30 }, // height != tipHeight
  ]) {
    const cBadBlk = esplora.createClient({
      base: PRIMARY,
      fallback: null,
      fetch: mockFetch({
        'GET /block-height/0': { status: 200, body: GENESIS },
        'GET /blocks/tip/height': { status: 200, body: '329433' },
        'GET /blocks/tip/hash': { status: 200, body: H33 },
        [`GET /block/${H33}`]: { status: 200, body: JSON.stringify(badBlk) },
      }),
    });
    await cBadBlk.verifyChain();
    await assert.rejects(() => cBadBlk.dualTipAndFreshness({ nowSecs: NOW }), (e) => e instanceof esplora.ApiError);
  }
});

test('audit HIGH-4 & HIGH-5: parallel broadcast fan-out, idempotent already-known, censoring primary, and ambiguous error flags', async () => {
  // 1) Primary accepts (200) + Fallback returns "txn-already-known" -> idempotent success, zero warnings
  const cIdem = esplora.createClient({
    base: PRIMARY,
    fallback: FALLBACK,
    fetch: dualMockFetch(
      { 'GET /block-height/0': { status: 200, body: GENESIS }, 'POST /tx': { status: 200, body: TXID } },
      { 'GET /block-height/0': { status: 200, body: GENESIS }, 'POST /tx': { status: 400, body: 'txn-already-known' } }
    ),
  });
  await cIdem.verifyChain();
  assert.equal(await cIdem.broadcast(TX_HEX), TXID);
  assert.deepEqual(cIdem.lastBroadcast.accepted, [PRIMARY]);
  assert.deepEqual(cIdem.lastBroadcast.alreadyKnown, [FALLBACK]);
  assert.deepEqual(cIdem.lastBroadcast.warnings, []);

  // 2) Malicious Primary censors with fake 400, Fallback accepts -> succeeds with per-host warning!
  const cCensor = esplora.createClient({
    base: PRIMARY,
    fallback: FALLBACK,
    fetch: dualMockFetch(
      { 'GET /block-height/0': { status: 200, body: GENESIS }, 'POST /tx': { status: 400, body: 'censored' } },
      { 'GET /block-height/0': { status: 200, body: GENESIS }, 'POST /tx': { status: 200, body: TXID } }
    ),
  });
  await cCensor.verifyChain();
  assert.equal(await cCensor.broadcast(TX_HEX), TXID);
  assert.deepEqual(cCensor.lastBroadcast.accepted, [FALLBACK]);
  assert.equal(cCensor.lastBroadcast.warnings.length, 1);
  assert.match(cCensor.lastBroadcast.warnings[0], /mempool\.space.*400/);

  // 3) Host returning wrong txid on 200 is rejected as ambiguous
  const cWrongTxid = esplora.createClient({
    base: PRIMARY,
    fallback: null,
    fetch: mockFetch({ 'POST /tx': { status: 200, body: 'aa'.repeat(32) } }),
  });
  await assert.rejects(
    () => cWrongTxid.broadcast(TX_HEX),
    (e) => e instanceof esplora.ApiError && e.ambiguous === true && /disagrees with raw tx/.test(e.message)
  );

  // 4) HIGH-5: HTTP 408 and mixed 503 + 400 set err.ambiguous = true
  const c408 = esplora.createClient({
    base: PRIMARY,
    fallback: null,
    fetch: mockFetch({ 'POST /tx': { status: 408, body: 'Request Timeout' } }),
  });
  await assert.rejects(() => c408.broadcast(TX_HEX), (e) => e instanceof esplora.ApiError && e.status === 408 && e.ambiguous === true);

  const cMixed = esplora.createClient({
    base: PRIMARY,
    fallback: FALLBACK,
    fetch: dualMockFetch(
      { 'GET /block-height/0': { status: 200, body: GENESIS }, 'POST /tx': { status: 503, body: 'gateway timeout' } },
      { 'GET /block-height/0': { status: 200, body: GENESIS }, 'POST /tx': { status: 400, body: 'bad-txns-inputs-missingorspent' } }
    ),
  });
  await cMixed.verifyChain();
  await assert.rejects(() => cMixed.broadcast(TX_HEX), (e) => e instanceof esplora.ApiError && e.ambiguous === true);

  // 5) verifyChain failure with requireDual does NOT mutate client.hosts
  const cNoMut = esplora.createClient({
    base: PRIMARY,
    fallback: FALLBACK,
    fetch: dualMockFetch(
      { 'GET /block-height/0': { status: 200, body: GENESIS } },
      { 'GET /block-height/0': new TypeError('offline') }
    ),
  });
  await assert.rejects(() => cNoMut.verifyChain(GENESIS, { requireDual: true }), /dual-explorer corroboration required/);
  assert.deepEqual(cNoMut.hosts, [PRIMARY, FALLBACK], 'failed verifyChain must never mutate client.hosts');
  assert.equal(cNoMut.chainVerified, null);
});

test('audit MEDIUM-3, LOW-1, LOW-2, LOW-4, INFO-1, INFO-2: URL parser/redaction/origin dedup, fork conflict, 5x fee warning, 4 MiB cap', async () => {
  // MEDIUM-3: URL traversal, query, fragment, fake prefix, non-loopback http all rejected
  for (const badUrl of [
    'https://mempool.space/signet/../api',
    'https://mempool.space/api?x=/signet/',
    'https://mempool.space/api#/signet/',
    'https://mempool.space/signet-fake/api',
    'http://mempool.space/signet/api',
    'https://user:supersecret@mempool.space/api',
  ]) {
    let caught = null;
    try {
      esplora.assertSignetBase(badUrl);
    } catch (e) {
      caught = e;
    }
    assert.ok(caught, `expected rejection for ${badUrl}`);
    assert.ok(!caught.message.includes('supersecret'), 'URL credentials must never leak in error messages');
  }
  assert.equal(esplora.assertSignetBase('https://mempool.space/signet//api/'), 'https://mempool.space/signet/api');
  assert.equal(esplora.assertSignetBase('http://127.0.0.1:8080/signet/api'), 'http://127.0.0.1:8080/signet/api');
  assert.equal(esplora.assertSignetBase('http://[::1]:8080/signet/api'), 'http://[::1]:8080/signet/api');
  assert.equal(esplora.redactUrl('https://alice:pw123@mempool.space/signet/api?token=xyz'), 'https://mempool.space/signet/api');

  // Credentials in configured URL are stripped from client.base, client.hosts, client.lastHost, and error messages
  const cCred = esplora.createClient({
    base: 'https://alice:pw123@mempool.space/signet/api',
    fallback: null,
    fetch: async () => ({ ok: false, status: 500, text: async () => 'err' }),
  });
  assert.equal(cCred.base, 'https://mempool.space/signet/api');
  assert.deepEqual(cCred.hosts, ['https://mempool.space/signet/api']);
  await assert.rejects(() => cCred.tipHeight(), (e) => !e.message.includes('pw123') && !String(e.url).includes('pw123'));

  // Non-loopback origin deduplication: two paths on one origin collapse to 1 host (cannot fake --require-dual!)
  const cSameOrigin = esplora.createClient({
    base: 'https://mempool.space/signet/api',
    fallback: 'https://mempool.space/signet/v2/api',
    fetch: mockFetch(ROUTES),
  });
  assert.equal(cSameOrigin.hosts.length, 1);

  // LOW-1: dualTxAndHex rejects confirmed hosts disagreeing on block_height or block_hash
  const txJson = JSON.parse(fx('tx.json'));
  const baseTx = {
    'GET /block-height/0': { status: 200, body: GENESIS },
    [`GET /tx/${TXID}`]: { status: 200, body: JSON.stringify(txJson) },
    [`GET /tx/${TXID}/hex`]: { status: 200, body: TX_HEX },
  };
  const diffHeightTx = {
    ...baseTx,
    [`GET /tx/${TXID}`]: { status: 200, body: JSON.stringify({ ...txJson, status: { ...txJson.status, block_height: 329434 } }) },
  };
  const cForkHeight = esplora.createClient({ base: PRIMARY, fallback: FALLBACK, fetch: dualMockFetch(baseTx, diffHeightTx) });
  await cForkHeight.verifyChain();
  await assert.rejects(() => cForkHeight.dualTxAndHex(TXID), /fork conflict.*block_height/);

  const diffHashTx = {
    ...baseTx,
    [`GET /tx/${TXID}`]: { status: 200, body: JSON.stringify({ ...txJson, status: { ...txJson.status, block_hash: 'aa'.repeat(32) } }) },
  };
  const cForkHash = esplora.createClient({ base: PRIMARY, fallback: FALLBACK, fetch: dualMockFetch(baseTx, diffHashTx) });
  await cForkHash.verifyChain();
  await assert.rejects(() => cForkHash.dualTxAndHex(TXID), /fork conflict.*block_hash/);

  // LOW-2: string vout.value ("100000063") rejected in dualTxAndHex
  const strValJson = JSON.parse(JSON.stringify(txJson));
  strValJson.vout[0].value = String(strValJson.vout[0].value);
  const cStrVal = esplora.createClient({
    base: PRIMARY,
    fallback: null,
    fetch: mockFetch({ ...baseTx, [`GET /tx/${TXID}`]: { status: 200, body: JSON.stringify(strValJson) } }),
  });
  await cStrVal.verifyChain();
  await assert.rejects(() => cStrVal.dualTxAndHex(TXID), /disagrees with raw tx/);

  // LOW-4: addressInfo & dualAddressInfo
  const cAddrInfo = esplora.createClient({
    base: PRIMARY,
    fallback: FALLBACK,
    fetch: dualMockFetch(
      { 'GET /block-height/0': { status: 200, body: GENESIS }, [`GET /address/${ADDR}`]: { status: 200, body: JSON.stringify({ chain_stats: { tx_count: 0 }, mempool_stats: { tx_count: 0 } }) } },
      { 'GET /block-height/0': { status: 200, body: GENESIS }, [`GET /address/${ADDR}`]: { status: 200, body: JSON.stringify({ chain_stats: { tx_count: 2 }, mempool_stats: { tx_count: 0 } }) } }
    ),
  });
  await cAddrInfo.verifyChain();
  const ai = await cAddrInfo.dualAddressInfo(ADDR);
  assert.equal(ai.txCount, 2);

  // INFO-1: dualFeeRate surfaces perHost estimates & warns on >= 5x divergence
  const cDivFee = esplora.createClient({
    base: PRIMARY,
    fallback: FALLBACK,
    fetch: dualMockFetch(
      { 'GET /block-height/0': { status: 200, body: GENESIS }, 'GET /fee-estimates': { status: 200, body: JSON.stringify({ 2: 2 }) } },
      { 'GET /block-height/0': { status: 200, body: GENESIS }, 'GET /fee-estimates': { status: 200, body: JSON.stringify({ 2: 12 }) } }
    ),
  });
  await cDivFee.verifyChain();
  assert.equal(await cDivFee.dualFeeRate(2), 12);
  assert.equal(cDivFee.lastFeeEstimates.perHost.length, 2);
  assert.match(cDivFee.lastFeeEstimates.warnings[0], /divergence >= 5x/);

  // INFO-1/2: 4 MiB HTTP response body cap enforced (Content-Length, streaming ReadableStream, and res.text())
  const cBigHeader = esplora.createClient({
    base: PRIMARY,
    fallback: null,
    fetch: async () => ({
      ok: true,
      status: 200,
      headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(esplora.MAX_RESPONSE_BYTES + 1) : null) },
      text: async () => 'ok',
    }),
  });
  await assert.rejects(() => cBigHeader.tipHeight(), /exceeds 4194304-byte limit/);

  const cBigBody = esplora.createClient({
    base: PRIMARY,
    fallback: null,
    fetch: async () => ({ ok: true, status: 200, text: async () => 'a'.repeat(esplora.MAX_RESPONSE_BYTES + 10) }),
  });
  await assert.rejects(() => cBigBody.tipHeight(), /exceeds 4194304-byte limit/);

  // Streaming body exceeding 4 MiB cancels stream and throws ApiError
  let cancelled = false;
  const cBigStream = esplora.createClient({
    base: PRIMARY,
    fallback: null,
    fetch: async () => ({
      ok: true,
      status: 200,
      body: {
        getReader() {
          let i = 0;
          return {
            async read() {
              i++;
              if (i <= 5) return { done: false, value: new Uint8Array(1024 * 1024) };
              return { done: true, value: undefined };
            },
            async cancel() { cancelled = true; },
            releaseLock() {},
          };
        },
      },
    }),
  });
  await assert.rejects(() => cBigStream.tipHeight(), /exceeds 4194304-byte limit/);
  assert.equal(cancelled, true);
});

// ================================================================ Milestone 3 / v0.6.0: Bitcoin MAINNET in the Esplora client
// Mainnet is enabled via BTC_MAINNET_ENABLED = true (src/network.js); nothing here touches a real network (mock fetch only).

const netmod = require('../src/network');

const MN_PRIMARY = 'https://mempool.space/api';
const MN_FALLBACK = 'https://blockstream.info/api';
const MN = { network: 'mainnet', allowMainnetForTest: true };

/** A fake fetch for two mainnet hosts; routes are per host: { primary: {...}, fallback: {...} }. Records every call. */
function mainnetFetch(primary, fallback) {
  const calls = [];
  const f = async (url, init = {}) => {
    const method = init.method || 'GET';
    const isPrimary = url.startsWith(MN_PRIMARY);
    const base = isPrimary ? MN_PRIMARY : MN_FALLBACK;
    const routes = isPrimary ? primary : fallback;
    const pathOnly = url.slice(base.length);
    calls.push({ method, host: base, path: pathOnly });
    const r = routes[`${method} ${pathOnly}`];
    if (!r) return { ok: false, status: 404, text: async () => 'not found (mock)' };
    const res = typeof r === 'function' ? r(init) : r;
    if (res instanceof Error) throw res;
    return { ok: res.status >= 200 && res.status < 300, status: res.status, text: async () => res.body };
  };
  f.calls = calls;
  return f;
}
const ok = (body) => ({ status: 200, body });

/** Run `fn` with the given environment variables set (and undefined = deleted), then restore them. */
async function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) saved[k] = process.env[k];
  try {
    for (const [k, v] of Object.entries(vars)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('M3 network.js: BTC_MAINNET_ENABLED is true (v0.6.0), genesis hashes and profiles match swap-cli/src/btc_params.rs, profiles are frozen', () => {
  assert.equal(netmod.BTC_MAINNET_ENABLED, true);
  const rust = fs.readFileSync(path.join(__dirname, '..', '..', 'swap-cli', 'src', 'btc_params.rs'), 'utf8');
  assert.match(rust, /pub const BTC_MAINNET_ENABLED: bool = true;/);
  assert.equal(netmod.BTC_MAINNET_GENESIS, '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f');
  assert.equal(netmod.BTC_SIGNET_GENESIS, '00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6');
  assert.equal(netmod.BTC_REGTEST_GENESIS, '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206');
  for (const [name, g] of [['BTC_MAINNET_GENESIS', netmod.BTC_MAINNET_GENESIS], ['BTC_SIGNET_GENESIS', netmod.BTC_SIGNET_GENESIS], ['BTC_REGTEST_GENESIS', netmod.BTC_REGTEST_GENESIS]]) {
    assert.ok(rust.includes(`pub const ${name}: &str =\n    "${g}";`), `${name} is the pinned Rust value`);
  }
  // the profile numbers, read back from the Rust gates of the same name
  const rustProfile = (constName) => {
    const m = new RegExp(`pub const ${constName}: BtcGates = BtcGates \\{([\\s\\S]*?)\\n\\};`).exec(rust);
    assert.ok(m, constName);
    const field = (k) => Number(new RegExp(`\\b${k}: ([0-9_]+),`).exec(m[1])[1].replace(/_/g, ''));
    return {
      minLockSats: field('min_lock_sats'),
      maxLockSats: field('max_lock_sats'),
      minConfirmations: field('min_confirmations'),
      claimCutoffBlocks: field('alice_cutoff_blocks'),
    };
  };
  for (const [name, rustName] of [['signet', 'BTC_SIGNET'], ['mainnet', 'BTC_MAINNET']]) {
    const p = netmod.NETWORK_PROFILES[name];
    const r = rustProfile(rustName);
    for (const k of Object.keys(r)) assert.equal(p[k], r[k], `${name}.${k} matches ${rustName}`);
    assert.ok(Object.isFrozen(p), `${name} profile is frozen`);
  }
  assert.ok(Object.isFrozen(netmod.NETWORK_PROFILES));
  assert.deepEqual(netmod.NETWORK_PROFILES.signet, {
    profile: 'btc-signet', bech32Hrp: 'tb', wifVersion: 0xef, genesis: netmod.BTC_SIGNET_GENESIS,
    defaultPrimaryApi: 'https://mempool.space/signet/api', defaultFallbackApi: 'https://blockstream.info/signet/api',
    minLockSats: 5_000, maxLockSats: 2_000_000, defaultMaxFeeRate: 50, minConfirmations: 3, claimCutoffBlocks: 6, minLockBlocks: 12, requireDualDefault: false,
  });
  assert.deepEqual(netmod.NETWORK_PROFILES.mainnet, {
    profile: 'btc-mainnet', bech32Hrp: 'bc', wifVersion: 0x80, genesis: netmod.BTC_MAINNET_GENESIS,
    defaultPrimaryApi: 'https://mempool.space/api', defaultFallbackApi: 'https://blockstream.info/api',
    minLockSats: 10_000, maxLockSats: 25_000_000, defaultMaxFeeRate: 200, minConfirmations: 3, claimCutoffBlocks: 6, minLockBlocks: 12, requireDualDefault: true,
  });
  assert.throws(() => { netmod.NETWORK_PROFILES.mainnet.minLockSats = 1; }, TypeError, 'frozen (strict mode)');
  // the esplora exports keep every existing name and add the mainnet ones
  assert.equal(esplora.MAINNET_GENESIS, netmod.BTC_MAINNET_GENESIS);
  assert.equal(esplora.SIGNET_GENESIS, netmod.BTC_SIGNET_GENESIS);
  assert.equal(esplora.MAINNET_PRIMARY, 'https://mempool.space/api');
  assert.equal(esplora.MAINNET_FALLBACK, 'https://blockstream.info/api');
  assert.equal(esplora.DEFAULT_PRIMARY, 'https://mempool.space/signet/api');
  assert.equal(esplora.DEFAULT_FALLBACK, 'https://blockstream.info/signet/api');
  assert.equal(typeof esplora.assertSignetBase, 'function');
  assert.equal(typeof esplora.assertApiBase, 'function');
  // resolveNetwork and NETWORK_NAMES stay backwards compatible
  assert.equal(netmod.resolveNetwork('signet'), netmod.resolveNetwork('testnet'));
  assert.deepEqual(netmod.NETWORK_NAMES, ['testnet', 'signet', 'testnet4', 'regtest', 'mainnet', 'bitcoin']);
});

test('M3 assertNetworkAllowed: signet and mainnet only (BTC_MAINNET_ENABLED = true in v0.6.0); all other names refused', () => {
  assert.equal(netmod.assertNetworkAllowed('signet'), 'signet');
  assert.equal(netmod.assertNetworkAllowed(' Signet '), 'signet');
  assert.equal(netmod.assertNetworkAllowed('mainnet'), 'mainnet');
  assert.equal(netmod.assertNetworkAllowed('MAINNET'), 'mainnet');
  assert.equal(netmod.assertNetworkAllowed(' mainnet ', { allowMainnetForTest: false }), 'mainnet');
  assert.equal(netmod.assertNetworkAllowed('mainnet', { allowMainnetForTest: true }), 'mainnet');
  // anything else is not a live-tooling network (no alias slips through as mainnet, and none as signet)
  for (const bad of ['testnet', 'testnet4', 'regtest', 'bitcoin', 'liquid', '', 'sig net', null, undefined === 1, 7, {}]) {
    assert.throws(() => netmod.assertNetworkAllowed(bad), /unsupported network/, String(bad));
    assert.throws(() => netmod.assertNetworkAllowed(bad, { allowMainnetForTest: true }), /unsupported network/, String(bad));
  }
});

test('M3 createClient: mainnet enabled (v0.6.0) with strict URL/genesis guards; signet stays default even if BTC_NETWORK=mainnet', async () => {
  const f = async () => ({ ok: true, status: 200, text: async () => '' });
  await withEnv({ BTC_API_URL: undefined, BTC_API_FALLBACK_URL: undefined, BTC_NETWORK: 'mainnet' }, () => {
    // BTC_NETWORK does not implicitly select mainnet on createClient: signet stays the default
    assert.equal(esplora.createClient({ fetch: f }).network, 'signet');
    // Explicit network: 'mainnet' succeeds without allowMainnetForTest and uses pinned mainnet hosts & genesis
    const mc = esplora.createClient({ network: 'mainnet', fetch: f });
    assert.equal(mc.network, 'mainnet');
    assert.equal(mc.expectedGenesis, esplora.MAINNET_GENESIS);
    assert.equal(mc.base, 'https://mempool.space/api');
    assert.equal(mc.fallback, 'https://blockstream.info/api');
    assert.deepEqual(mc.hosts, ['https://mempool.space/api', 'https://blockstream.info/api']);
    assert.equal(esplora.createClient({ network: 'MAINNET', fetch: f }).network, 'mainnet');
    // Non-mainnet bases are strictly refused on a mainnet client
    for (const badBase of [
      'https://mempool.space/signet/api',
      'https://mempool.space/testnet/api',
      'https://mempool.space/testnet4/api',
      'https://mempool.space/regtest/api',
      'https://blockstream.info/liquid/api',
    ]) {
      assert.throws(() => esplora.createClient({ network: 'mainnet', base: badBase, fetch: f }), /not a mainnet endpoint/, badBase);
    }
  });
  for (const bad of ['testnet', 'regtest', 'bitcoin', 'liquid']) {
    assert.throws(() => esplora.createClient({ network: bad, fetch: f }), /unsupported network/, bad);
  }
  // signet is untouched: defaults, shape and the signet-only guard
  await withEnv({ BTC_API_URL: undefined, BTC_API_FALLBACK_URL: undefined }, () => {
    const c = esplora.createClient({ fetch: f });
    assert.equal(c.network, 'signet');
    assert.equal(c.expectedGenesis, esplora.SIGNET_GENESIS);
    assert.equal(c.base, 'https://mempool.space/signet/api');
    assert.equal(c.fallback, 'https://blockstream.info/signet/api');
    assert.deepEqual(c.hosts, ['https://mempool.space/signet/api', 'https://blockstream.info/signet/api']);
    assert.equal(esplora.createClient({ network: 'signet', allowMainnetForTest: true, fetch: f }).network, 'signet');
  });
});

test('M3 assertApiBase: signet unchanged; mainnet accepts mempool.space/api + blockstream.info/api and refuses every other chain, scheme, query, fragment and traversal', () => {
  // signet
  assert.equal(esplora.assertApiBase('https://mempool.space/signet/api'), 'https://mempool.space/signet/api');
  assert.equal(esplora.assertApiBase('https://mempool.space/signet/api/', 'signet'), 'https://mempool.space/signet/api');
  assert.equal(esplora.assertSignetBase('https://blockstream.info/signet/api'), 'https://blockstream.info/signet/api');
  assert.throws(() => esplora.assertApiBase('https://mempool.space/api', 'signet'), /not a signet endpoint.*mainnet/s);
  assert.throws(() => esplora.assertSignetBase('https://mempool.space/api'), /not a signet endpoint/);
  // mainnet: accepted
  for (const good of [MN_PRIMARY, MN_FALLBACK, MN_PRIMARY + '/', 'https://esplora.example.org/api', 'http://127.0.0.1:3000/api', 'http://localhost/api', 'https://mempool.space//api']) {
    assert.doesNotThrow(() => esplora.assertApiBase(good, 'mainnet'), good);
  }
  assert.equal(esplora.assertApiBase(MN_PRIMARY + '/', 'mainnet'), MN_PRIMARY);
  // mainnet: refused other chains by path
  for (const bad of [
    'https://mempool.space/signet/api', 'https://mempool.space/testnet/api', 'https://mempool.space/testnet4/api', 'https://mempool.space/regtest/api',
    'https://blockstream.info/liquid/api', 'https://mempool.space/SIGNET/api', 'https://mempool.space/api/signet', 'https://mempool.space/api/Testnet4/', 'https://x.example/liquid',
  ]) {
    assert.throws(() => esplora.assertApiBase(bad, 'mainnet'), /not a mainnet endpoint/, bad);
  }
  // both networks: scheme, plain http to a non-loopback host, query, fragment, traversal tricks, non-strings
  const both = [
    ['ftp://mempool.space/api', /http\(s\)/],
    ['http://mempool.space/api', /https:\/\/ for non-loopback/],
    ['https://mempool.space/api?x=1', /query string/],
    ['https://mempool.space/api#frag', /fragment/],
    ['https://mempool.space/api/%2e%2e/signet', /percent-encoded/],
    ['https://mempool.space/api/%2E%2E/', /percent-encoded/],
    ['https://mempool.space/api%2fsignet', /percent-encoded/],
    ['https://mempool.space/api%5csignet', /percent-encoded/],
    ['https://mempool.space/api/..\\signet', /backslashes/],
    ['https://mempool.space/api/../x', /\.\./],
    ['not a url', /valid http\(s\) URL/],
  ];
  for (const [bad, re] of both) {
    assert.throws(() => esplora.assertApiBase(bad, 'mainnet'), re, 'mainnet ' + bad);
  }
  for (const [bad, re] of [
    ['ftp://mempool.space/signet/api', /http\(s\)/],
    ['http://mempool.space/signet/api', /https:\/\/ for non-loopback/],
    ['https://mempool.space/signet/api?x=1', /query string/],
    ['https://mempool.space/signet/api#f', /fragment/],
    ['https://mempool.space/signet/%2e%2e/api', /percent-encoded/],
    ['https://mempool.space/signet%2fapi', /percent-encoded/],
  ]) {
    assert.throws(() => esplora.assertApiBase(bad, 'signet'), re, 'signet ' + bad);
  }
  for (const v of [undefined, null, 42, {}, []]) {
    assert.throws(() => esplora.assertApiBase(v, 'mainnet'), /must be an http\(s\) URL/);
    assert.throws(() => esplora.assertApiBase(v), /must be an http\(s\) URL/);
  }
  for (const n of ['testnet', 'regtest', 'MAINNET', undefined === 0 ? 'x' : 'bitcoin']) {
    assert.throws(() => esplora.assertApiBase(MN_PRIMARY, n), /unsupported network/, String(n));
  }
});

test('M3 assertApiBase scrubs credentials, tokens and query values from every error message', () => {
  const SECRET = 'hunter2-SECRET';
  const bads = [
    [`https://user:${SECRET}@mempool.space/signet/api`, 'mainnet'],
    [`https://user:${SECRET}@mempool.space/api?token=${SECRET}`, 'mainnet'],
    [`https://user:${SECRET}@mempool.space/api#${SECRET}`, 'mainnet'],
    [`https://user:${SECRET}@mempool.space/api/%2e%2e/x`, 'mainnet'],
    [`http://user:${SECRET}@mempool.space/api`, 'mainnet'],
    [`https://user:${SECRET}@mempool.space/api`, 'signet'],
    [`https://user:${SECRET}@mempool.space/signet/api?k=${SECRET}`, 'signet'],
    [`ftp://user:${SECRET}@mempool.space/api`, 'mainnet'],
  ];
  for (const [u, n] of bads) {
    let msg = '';
    try {
      esplora.assertApiBase(u, n, 'fallback API base URL');
    } catch (e) {
      msg = e.message;
    }
    assert.notEqual(msg, '', u);
    assert.ok(!msg.includes(SECRET), `${n}: the credential/token leaked in: ${msg}`);
    assert.ok(!msg.includes('user:'), msg);
  }
  // and through createClient, for the base, the fallback and the environment
  assert.throws(() => esplora.createClient({ ...MN, base: `https://user:${SECRET}@mempool.space/signet/api`, fetch: async () => {} }), (e) => !e.message.includes(SECRET));
  assert.throws(() => esplora.createClient({ ...MN, fallback: `https://user:${SECRET}@blockstream.info/testnet4/api`, fetch: async () => {} }), (e) => !e.message.includes(SECRET));
});

test('M3 mainnet createClient: network-appropriate defaults and overrides, every URL validated for mainnet', async () => {
  await withEnv({ BTC_API_URL: undefined, BTC_API_FALLBACK_URL: undefined }, async () => {
    const f = async () => ({ ok: true, status: 200, text: async () => '' });
    const c = esplora.createClient({ ...MN, fetch: f });
    assert.equal(c.network, 'mainnet');
    assert.equal(c.expectedGenesis, esplora.MAINNET_GENESIS);
    assert.equal(c.base, MN_PRIMARY);
    assert.equal(c.fallback, MN_FALLBACK);
    assert.deepEqual(c.hosts, [MN_PRIMARY, MN_FALLBACK]);
    assert.equal(c.initialHostCount, 2);
    // a signet/other-chain base or fallback is refused for a mainnet client; so is a signet URL in the environment
    assert.throws(() => esplora.createClient({ ...MN, base: 'https://mempool.space/signet/api', fetch: f }), /not a mainnet endpoint/);
    assert.throws(() => esplora.createClient({ ...MN, fallback: 'https://blockstream.info/signet/api', fetch: f }), /not a mainnet endpoint/);
    assert.throws(() => esplora.createClient({ ...MN, base: 'http://mempool.space/api', fetch: f }), /https:\/\//);
    await withEnv({ BTC_API_URL: 'https://mempool.space/signet/api' }, () => {
      assert.throws(() => esplora.createClient({ ...MN, fetch: f }), /not a mainnet endpoint/);
    });
    await withEnv({ BTC_API_FALLBACK_URL: 'https://blockstream.info/testnet/api' }, () => {
      assert.throws(() => esplora.createClient({ ...MN, fetch: f }), /not a mainnet endpoint/);
    });
    // a fallback of "" disables it; the same host twice is one host
    await withEnv({ BTC_API_FALLBACK_URL: '' }, () => assert.deepEqual(esplora.createClient({ ...MN, fetch: f }).hosts, [MN_PRIMARY]));
    assert.deepEqual(esplora.createClient({ ...MN, fallback: MN_PRIMARY + '/', fetch: f }).hosts, [MN_PRIMARY]);
    // and the signet client refuses a mainnet base, as before
    assert.throws(() => esplora.createClient({ base: MN_PRIMARY, fetch: f }), /not a signet endpoint/);
    assert.throws(() => esplora.createClient({ network: 'signet', base: MN_PRIMARY, fetch: f }), /not a signet endpoint/);
  });
});

test('M3 mainnet verifyChain: the pinned mainnet genesis on two verified hosts, always; the signet genesis and a single host fail closed', async () => {
  const H = (g) => ({ 'GET /block-height/0': ok(g + '\n') });
  await withEnv({ BTC_API_URL: undefined, BTC_API_FALLBACK_URL: undefined }, async () => {
    // both hosts on mainnet: verified, dual
    const good = esplora.createClient({ ...MN, fetch: mainnetFetch(H(esplora.MAINNET_GENESIS), H(esplora.MAINNET_GENESIS)) });
    const r = await good.verifyChain();
    assert.equal(r.genesis, esplora.MAINNET_GENESIS);
    assert.deepEqual(r.verified, [MN_PRIMARY, MN_FALLBACK]);
    assert.equal(good.dualVerified, true);
    assert.equal(good.chainVerified.genesis, esplora.MAINNET_GENESIS);
    // requireDual is forced: passing { requireDual: false } changes nothing
    const forced = esplora.createClient({ ...MN, fallback: null, fetch: mainnetFetch(H(esplora.MAINNET_GENESIS), {}) });
    await assert.rejects(() => forced.verifyChain(undefined, { requireDual: false }), /dual-explorer corroboration required, but only 1 mainnet host\(s\) verified/);
    await assert.rejects(() => forced.verifyChain(), /dual-explorer corroboration required/);
    assert.deepEqual(forced.hosts, [MN_PRIMARY], 'a failed check does not mutate the client');
    // one host cannot be verified: dropped, then the quorum is missing -> hard error, client not mutated
    const oneDown = esplora.createClient({ ...MN, fetch: mainnetFetch(H(esplora.MAINNET_GENESIS), { 'GET /block-height/0': new TypeError('offline') }) });
    await assert.rejects(() => oneDown.verifyChain(), /only 1 mainnet host\(s\) verified.*dropped/s);
    assert.equal(oneDown.hosts.length, 2);
    // a host that reports the signet (or any other) genesis is a hard error naming the mainnet genesis
    const sig = esplora.createClient({ ...MN, fetch: mainnetFetch(H(esplora.MAINNET_GENESIS), H(esplora.SIGNET_GENESIS)) });
    await assert.rejects(() => sig.verifyChain(), /reports genesis 00000008819873e9.*not the mainnet genesis 000000000019d668.*not Bitcoin mainnet/s);
    const bothSig = esplora.createClient({ ...MN, fetch: mainnetFetch(H(esplora.SIGNET_GENESIS), H(esplora.SIGNET_GENESIS)) });
    await assert.rejects(() => bothSig.verifyChain(), /not the mainnet genesis/);
    const regtest = esplora.createClient({ ...MN, fetch: mainnetFetch(H(netmod.BTC_REGTEST_GENESIS), H(esplora.MAINNET_GENESIS)) });
    await assert.rejects(() => regtest.verifyChain(), /not the mainnet genesis/);
    // an unverifiable answer is dropped (and then the quorum fails); garbage is not a block hash
    const junk = esplora.createClient({ ...MN, fetch: mainnetFetch(H(esplora.MAINNET_GENESIS), { 'GET /block-height/0': ok('<html>') }) });
    await assert.rejects(() => junk.verifyChain(), /only 1 mainnet host/);
    // a custom expected genesis cannot be used on mainnet
    const custom = esplora.createClient({ ...MN, fetch: mainnetFetch(H(esplora.SIGNET_GENESIS), H(esplora.SIGNET_GENESIS)) });
    await assert.rejects(() => custom.verifyChain(esplora.SIGNET_GENESIS), /the only accepted genesis is 000000000019d668/);
    await assert.rejects(() => custom.verifyChain('00'.repeat(32), { requireDual: true }), /the only accepted genesis/);
    // the mainnet genesis is not accepted on a signet client either
    const signetClient = esplora.createClient({ fetch: mainnetFetchSignet(H(esplora.MAINNET_GENESIS), H(esplora.MAINNET_GENESIS)) });
    await assert.rejects(() => signetClient.verifyChain(), /not the signet genesis/);
  });
});

function mainnetFetchSignet(primary, fallback) {
  return async (url, init = {}) => {
    const method = init.method || 'GET';
    const isPrimary = url.startsWith(PRIMARY);
    const base = isPrimary ? PRIMARY : FALLBACK;
    const r = (isPrimary ? primary : fallback)[`${method} ${url.slice(base.length)}`];
    if (!r) return { ok: false, status: 404, text: async () => 'nf' };
    return { ok: true, status: 200, text: async () => r.body };
  };
}

test('M3 mainnet client: bc1 addresses only (signet clients keep tb1 only), the mainnet fee cap defaults to 200, tip freshness works across two hosts', async () => {
  await withEnv({ BTC_API_URL: undefined, BTC_API_FALLBACK_URL: undefined }, async () => {
    const MAIN_ADDR = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
    const NOW = 1793817000;
    const HASH = '00000000000000000002a7c4c1e48d76c5a37902165a270156b7a8d72728a054';
    const PREVH = '00000000000000000001a7c4c1e48d76c5a37902165a270156b7a8d72728a053';
    const routes = () => ({
      'GET /block-height/0': ok(esplora.MAINNET_GENESIS),
      'GET /blocks/tip/height': ok('880000'),
      'GET /blocks/tip/hash': ok(HASH),
      [`GET /block/${HASH}`]: ok(JSON.stringify({ id: HASH, height: 880000, timestamp: NOW - 60, previousblockhash: PREVH })),
      [`GET /address/${MAIN_ADDR}/utxo`]: ok('[]'),
      'GET /fee-estimates': ok(JSON.stringify({ 1: 150, 2: 120, 3: 90 })),
    });
    const c = esplora.createClient({ ...MN, fetch: mainnetFetch(routes(), routes()) });
    await c.verifyChain();
    assert.deepEqual(await c.addressUtxos(MAIN_ADDR), []);
    await assert.rejects(() => c.addressUtxos('tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'), /not a mainnet bech32 address/);
    await assert.rejects(() => c.addressUtxos('bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080'), /not a mainnet bech32/);
    await assert.rejects(() => c.addressUtxos('1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2'), /not a mainnet bech32/);
    // mainnet's default cap (200) lets a 120 sat/vB estimate through; the signet default (50) would clamp it
    assert.equal(await c.feeRate(2), 120);
    assert.equal(await c.feeRate(2, { maxFeeRate: 100 }), 100);
    const sigRoutes = { 'GET /fee-estimates': ok(JSON.stringify({ 2: 120 })) };
    const sig = esplora.createClient({ fetch: mockFetch({ ...ROUTES, ...sigRoutes }), base: PRIMARY, fallback: FALLBACK });
    assert.equal(await sig.feeRate(2), 50);
    await assert.rejects(() => sig.addressUtxos(MAIN_ADDR), /not a signet bech32 address/);
    // two-host tip + header freshness on mainnet
    const tipInfo = await c.dualTipAndFreshness({ nowSecs: NOW });
    assert.equal(tipInfo.tipHeight, 880000);
    assert.equal(tipInfo.dualVerified, true);
    assert.equal(tipInfo.hosts.length, 2);
  });
});

test('Audit 6A LOW-1, LOW-2, INFO-1: reject any % in pathname, dedup non-loopback by normalized hostname (trailing dot + port), block testnet3 & liquidtestnet', async () => {
  // LOW-1: ANY percent-encoding in u.pathname is rejected on both mainnet and signet
  for (const badMainnet of [
    'https://mempool.space/%73ignet/api',
    'https://mempool.space/%53IGNET/api',
    'https://mempool.space/api/%20',
    'https://mempool.space/api/%25',
  ]) {
    assert.throws(() => esplora.assertApiBase(badMainnet, 'mainnet'), /percent-encoded/, badMainnet);
  }
  for (const badSignet of [
    'https://mempool.space/signet/%61pi',
    'https://mempool.space/%73ignet/api',
    'https://mempool.space/signet/api/%20',
  ]) {
    assert.throws(() => esplora.assertApiBase(badSignet, 'signet'), /percent-encoded/, badSignet);
  }

  // INFO-1: testnet3 and liquidtestnet refused on mainnet (case-insensitive)
  for (const badChain of [
    'https://mempool.space/testnet3/api',
    'https://mempool.space/Testnet3/api',
    'https://mempool.space/api/testnet3',
    'https://blockstream.info/liquidtestnet/api',
    'https://blockstream.info/LiquidTestnet/api',
    'https://blockstream.info/api/liquidtestnet',
  ]) {
    assert.throws(() => esplora.assertApiBase(badChain, 'mainnet'), /not a mainnet endpoint/, badChain);
    assert.throws(() => esplora.createClient({ ...MN, base: badChain, fetch: async () => {} }), /not a mainnet endpoint/, badChain);
  }

  // LOW-2: trailing DNS dots and different ports on the same non-loopback hostname collapse to 1 host
  // and fail the mandatory dual-host check on mainnet
  const genFetch = async (url) => {
    if (url.endsWith('/block-height/0')) return { ok: true, status: 200, text: async () => esplora.MAINNET_GENESIS };
    return { ok: false, status: 404, text: async () => 'nf' };
  };
  const trailingDot = esplora.createClient({
    ...MN,
    base: 'https://mempool.space/api',
    fallback: 'https://mempool.space./api',
    fetch: genFetch,
  });
  assert.equal(trailingDot.hosts.length, 1, 'trailing DNS dot must deduplicate with non-dotted hostname');
  await assert.rejects(() => trailingDot.verifyChain(), /dual-explorer corroboration required, but only 1 mainnet host\(s\) verified/);

  const multiPort = esplora.createClient({
    ...MN,
    base: 'https://mempool.space:443/api',
    fallback: 'https://mempool.space:8443/api',
    fetch: genFetch,
  });
  assert.equal(multiPort.hosts.length, 1, 'different ports on same non-loopback host must deduplicate to 1 host');
  await assert.rejects(() => multiPort.verifyChain(), /dual-explorer corroboration required, but only 1 mainnet host\(s\) verified/);

  const mixedCaseDotPort = esplora.createClient({
    ...MN,
    base: 'https://MEMPOOL.SPACE:8443/api',
    fallback: 'https://mempool.space./v2/api',
    fetch: genFetch,
  });
  assert.equal(mixedCaseDotPort.hosts.length, 1);

  // Loopback keeps protocol//host[:port]path dedup so local multi-port/multi-path tests keep working
  const loopbackPorts = esplora.createClient({
    ...MN,
    base: 'http://127.0.0.1:3001/api',
    fallback: 'http://127.0.0.1:3002/api',
    fetch: genFetch,
  });
  assert.equal(loopbackPorts.hosts.length, 2, 'loopback multi-port remains 2 distinct hosts');
  const rLoop = await loopbackPorts.verifyChain();
  assert.equal(rLoop.verified.length, 2);

  const loopbackPaths = esplora.createClient({
    ...MN,
    base: 'http://localhost:3001/a/api',
    fallback: 'http://localhost:3001/b/api',
    fetch: genFetch,
  });
  assert.equal(loopbackPaths.hosts.length, 2, 'loopback distinct paths remain 2 distinct hosts');
});

test('[P1-9] dualOutspend uses Promise.allSettled so one failing/5xx explorer never hides a revealed spend on the other', async () => {
  const txHex = fx('tx.hex').trim();
  const spentObj = JSON.parse(fx('outspend-spent.json')); // TXID spends PREV.txid:PREV.vout at vin 0
  const hostA500 = {
    'GET /block-height/0': { status: 200, body: GENESIS },
    [`GET /tx/${PREV.txid}/outspend/${PREV.vout}`]: { status: 503, body: 'service unavailable' },
    [`GET /tx/${TXID}/hex`]: { status: 503, body: 'service unavailable' },
  };
  const hostBHealthy = {
    'GET /block-height/0': { status: 200, body: GENESIS },
    [`GET /tx/${PREV.txid}/outspend/${PREV.vout}`]: { status: 200, body: JSON.stringify(spentObj) },
    [`GET /tx/${TXID}/hex`]: { status: 200, body: txHex },
  };
  const c = esplora.createClient({ base: PRIMARY, fallback: FALLBACK, fetch: dualMockFetch(hostA500, hostBHealthy) });
  await c.verifyChain();
  const sp = await c.dualOutspend(PREV.txid, PREV.vout);
  assert.equal(sp.spent, true);
  assert.equal(sp.verifiedHex, true);
  assert.equal(sp.txid, TXID);
  assert.equal(sp.hex, txHex.toLowerCase());
  assert.equal(sp.confirmed, false, 'single surviving host must NOT forge confirmed:true');
  assert.equal(sp.dualVerified, false, 'degraded single-host poll must NOT set dualVerified:true');
  assert.ok(Array.isArray(sp.hostErrors) && sp.hostErrors.length === 1);

  // If BOTH explorers fail with 503, dualOutspend must throw (never falsely report unspent)
  const cBothDown = esplora.createClient({ base: PRIMARY, fallback: FALLBACK, fetch: dualMockFetch(hostA500, hostA500) });
  await cBothDown.verifyChain();
  await assert.rejects(() => cBothDown.dualOutspend(PREV.txid, PREV.vout), /503/);
});
