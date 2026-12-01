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
