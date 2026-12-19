'use strict';
/*
 * scripts/live.js driven as a module against a mocked signet API client.
 * Nothing here touches the network; "broadcasts" are recorded in memory.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const bitcoin = require('bitcoinjs-lib');
const live = require('../scripts/live');
const htlc = require('../src/htlc');
const fund = require('../src/fund');
const { extractPreimage } = require('../src/verify');
const H = require('./helpers');

const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const hex = (b) => Buffer.from(b).toString('hex');
const TIP = 329433;

// A fixed, non-public test secret for these tests (lock refuses the documented public vectors).
const SECRET = sha256(Buffer.from('noid-swap btc live.test.js secret'));
const HASHLOCK = hex(sha256(SECRET));
const LOCKTIME = TIP + 18;
const RS = htlc.buildRedeemScript({ hashlock: HASHLOCK, alicePubkey: H.ALICE_PUB_HEX, bobPubkey: H.BOB_PUB_HEX, locktime: LOCKTIME });
const HTLC_ADDR = htlc.p2wshAddress(RS, 'signet');
const BOB_ADDR = fund.p2wpkh(H.bob.publicKey, 'signet').address;
const ALICE_DEST = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx';
const BOB_UTXOS = [{ txid: 'aa'.repeat(32), vout: 0, value: 150000, confirmed: true, blockHeight: TIP - 10 }];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'noid-btc-live-'));
const BOB_KEY = path.join(tmp, 'bob.key');
const ALICE_KEY = path.join(tmp, 'alice.key');
const SECRET_FILE = path.join(tmp, 'secret.txt');
function writeKeyFile(file, content) {
  fs.writeFileSync(file, content, { mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
}
writeKeyFile(BOB_KEY, H.bob.toWIF() + '\n');
writeKeyFile(ALICE_KEY, H.alice.toWIF() + '\n');
fs.writeFileSync(SECRET_FILE, '0x' + hex(SECRET) + '\n', { mode: 0o600 });

/** In-memory signet. */
function mockClient(state = {}) {
  const s = {
    tip: TIP,
    utxos: { [BOB_ADDR]: BOB_UTXOS },
    txs: {}, // txid -> {vout:[{value, scriptpubkey}], status}
    hexes: {}, // txid -> hex
    outspends: {}, // "txid:vout" -> outspend result
    fee: 3,
    broadcasts: [],
    ...state,
  };
  const c = {
    state: s,
    base: 'https://mock.example/signet/api',
    async tipHeight() { return s.tip; },
    async addressUtxos(a) { return s.utxos[a] || []; },
    async tx(txid) { return s.txs[txid] || null; },
    async txHex(txid) { return s.hexes[txid] || null; },
    async txStatus(txid) { return s.txs[txid] ? s.txs[txid].status : null; },
    async outspend(txid, vout) { return s.txs[txid] ? s.outspends[`${txid}:${vout}`] || { spent: false } : null; },
    async feeEstimates() { return { 2: s.fee }; },
    async feeRate() { return s.fee; },
    async broadcast(h) {
      const tx = bitcoin.Transaction.fromHex(h);
      s.broadcasts.push(h);
      return tx.getId();
    },
    async verifyChain() {
      s.verifyCalls = (s.verifyCalls || 0) + 1;
      if (s.wrongChain) throw new Error('API host https://mock.example/signet/api reports genesis 000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f, not the signet genesis');
      return { genesis: 'mock', verified: [c.base], dropped: [] };
    },
  };
  return c;
}

/** Put a tx "on chain" in the mock from its hex. */
function mine(client, txHex, { confirmed = true, height = TIP } = {}) {
  const tx = bitcoin.Transaction.fromHex(txHex);
  const txid = tx.getId();
  client.state.txs[txid] = {
    txid,
    vout: tx.outs.map((o) => ({ value: Number(o.value), scriptpubkey: hex(o.script) })),
    status: confirmed ? { confirmed: true, block_height: height } : { confirmed: false },
  };
  client.state.hexes[txid] = txHex;
  return txid;
}

/** A funded HTLC: Bob's funding tx mined at height `height`. */
function fundedChain(opts = {}) {
  const c = mockClient();
  const f = fund.buildFundingTx({ keyPair: H.bob, utxos: BOB_UTXOS, witnessScript: RS, amount: 100000, feeRate: 2, network: 'signet' });
  const txid = mine(c, f.hex, { height: TIP - 3, ...opts });
  return { c, txid, vout: 0, value: 100000, fundingHex: f.hex };
}

const scriptArgs = { witnessScript: hex(RS) };

// ---------------------------------------------------------------- keys / guards

test('keygen writes a signet WIF file, prints address + pubkey only, refuses to overwrite', async () => {
  const out = path.join(tmp, 'new.key');
  const r = await live.keygen({}, { out });
  assert.equal(r.network, 'signet');
  assert.match(r.address, /^tb1q[0-9a-z]{38}$/);
  assert.match(r.pubkey, /^0[23][0-9a-f]{64}$/);
  assert.equal(r.keyFile, out);
  const wif = fs.readFileSync(out, 'utf8').trim();
  assert.match(wif, /^c/, 'testnet/signet WIF prefix');
  assert.ok(!JSON.stringify(r).includes(wif), 'the private key is never in the output');
  const kp = live.loadKey(out);
  assert.equal(hex(kp.publicKey), r.pubkey);
  assert.equal(fund.p2wpkh(kp.publicKey, 'signet').address, r.address);
  await assert.rejects(() => live.keygen({}, { out }), /refusing to overwrite/);
  await assert.rejects(() => live.keygen({}, {}), /--out/);
});

test('loadKey refuses a mainnet WIF and garbage', () => {
  const mainnet = htlc.ECPair.fromPrivateKey(Buffer.from('01'.repeat(32), 'hex'), { network: bitcoin.networks.bitcoin }).toWIF();
  const f = path.join(tmp, 'mainnet.key');
  writeKeyFile(f, mainnet + '\n');
  assert.throws(() => live.loadKey(f), /MAINNET private key/);
  const g = path.join(tmp, 'garbage.key');
  writeKeyFile(g, 'hello\n');
  assert.throws(() => live.loadKey(g), /WIF/);
  assert.throws(() => live.loadKey(path.join(tmp, 'missing.key')), /not found/);
  assert.throws(() => live.loadKey(undefined), /--key-file/);
});

test('assertSignetAddress: tb1q / tb1p accepted; mainnet, regtest, legacy refused by name', () => {
  assert.equal(live.assertSignetAddress('x', ALICE_DEST), ALICE_DEST);
  assert.equal(live.assertSignetAddress('x', 'tb1plrhsgjsez32l07vx0zeda42jxu2dlhfmrdqhyqnmdk7glyq4rr5qlczj2a').length, 62);
  assert.throws(() => live.assertSignetAddress('x', 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'), /MAINNET/);
  assert.throws(() => live.assertSignetAddress('x', '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2'), /MAINNET/);
  assert.throws(() => live.assertSignetAddress('x', '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy'), /MAINNET/);
  assert.throws(() => live.assertSignetAddress('x', 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080'), /regtest/);
  assert.throws(() => live.assertSignetAddress('x', 'mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn'), /legacy/);
  assert.throws(() => live.assertSignetAddress('x', 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsy'), /not a valid signet address/); // bad checksum
  assert.throws(() => live.assertSignetAddress('x', 'hello'), /not a signet bech32/);
});

test('address: builds the same script as the library; accepts --witness-script; rejects bad terms', async () => {
  const r = await live.address({}, { hashlock: '0x' + HASHLOCK, alicePubkey: H.ALICE_PUB_HEX, bobPubkey: H.BOB_PUB_HEX, locktime: String(LOCKTIME) });
  assert.equal(r.witnessScript, hex(RS));
  assert.equal(r.address, HTLC_ADDR);
  assert.equal(r.scriptPubKey, '0020' + hex(sha256(RS)));
  assert.equal(r.locktime, LOCKTIME);
  assert.equal(r.locktimeKind, 'height');
  assert.equal(r.network, 'signet');
  assert.deepEqual(await live.address({}, scriptArgs), r);
  await assert.rejects(() => live.address({}, { ...scriptArgs, witnessScript: '51' }), /not our HTLC template/);
  // the pre-OP_SIZE 113-byte layout is not our template any more (design section 3.1)
  const legacyWs = hex(RS).replace('6382012088a8', '63a8'); // drop OP_SIZE 32 OP_EQUALVERIFY
  assert.equal(legacyWs.length / 2, 113);
  await assert.rejects(() => live.address({}, { ...scriptArgs, witnessScript: legacyWs }), /not our HTLC template/);
  await assert.rejects(() => live.address({}, { hashlock: HASHLOCK, alicePubkey: H.ALICE_PUB_HEX, bobPubkey: H.ALICE_PUB_HEX, locktime: '5' }), /differ/);
  await assert.rejects(() => live.address({}, { hashlock: 'zz', alicePubkey: H.ALICE_PUB_HEX, bobPubkey: H.BOB_PUB_HEX, locktime: '5' }), /--hashlock/);
  await assert.rejects(() => live.address({}, { hashlock: HASHLOCK, alicePubkey: H.ALICE_PUB_HEX, bobPubkey: H.BOB_PUB_HEX }), /--locktime/);
});

test('tip and balance go through the client; balance refuses mainnet', async () => {
  const c = mockClient();
  assert.deepEqual(await live.tip({ client: c }), { network: 'signet', tipHeight: TIP, api: c.base, apiAnswered: c.base });
  const b = await live.balance({ client: c }, { address: BOB_ADDR });
  assert.equal(b.confirmedSats, 150000);
  assert.equal(b.unconfirmedSats, 0);
  assert.equal(b.utxoCount, 1);
  await assert.rejects(() => live.balance({ client: c }, { address: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4' }), /MAINNET/);
  await assert.rejects(() => live.tip({ client: { ...c, base: 'https://mempool.space/api' } }), /signet/);
});

// ---------------------------------------------------------------- lock

const lockArgs = { keyFile: BOB_KEY, hashlock: HASHLOCK, alicePubkey: H.ALICE_PUB_HEX, locktime: String(LOCKTIME), amountSats: '100000' };

test('lock: dry run builds + self-checks the funding tx and sends nothing', async () => {
  const c = mockClient();
  const r = await live.lock({ client: c }, lockArgs);
  assert.equal(r.dryRun, true);
  assert.equal(r.sent, false);
  assert.deepEqual(c.state.broadcasts, []);
  assert.equal(r.address, HTLC_ADDR);
  assert.equal(r.witnessScript, hex(RS));
  assert.equal(r.bobPubkey, H.BOB_PUB_HEX);
  assert.equal(r.from, BOB_ADDR);
  assert.equal(r.vout, 0);
  assert.equal(r.outpoint, `${r.txid}:0`);
  assert.equal(r.amountSats, 100000);
  assert.equal(r.feeRate, 3);
  assert.match(r.feeRateSource, /api/);
  assert.equal(r.blocksToLocktime, 18);
  assert.equal(r.claimCutoffHeight, LOCKTIME - 6);
  assert.deepEqual(r.warnings, []);
  const tx = bitcoin.Transaction.fromHex(r.hex);
  assert.equal(tx.getId(), r.txid);
  assert.equal(hex(tx.outs[0].script), hex(htlc.p2wshScriptPubKey(RS)));
  assert.equal(Number(tx.outs[0].value), 100000);
  assert.equal(r.changeSats, 150000 - 100000 - r.fee);
  assert.equal(r.changeAddress, BOB_ADDR);
  assert.ok(fund.checkFundingTx(r.hex, { pubkey: H.bob.publicKey, inputValues: [150000] }).ok);
  assert.ok(!JSON.stringify(r).includes(H.bob.toWIF()));
  // --fee-rate override, still capped
  assert.equal((await live.lock({ client: c }, { ...lockArgs, feeRate: '7' })).feeRate, 7);
  await assert.rejects(() => live.lock({ client: c }, { ...lockArgs, feeRate: '51' }), /--fee-rate/);
});

test('lock: --send broadcasts exactly the dry-run hex once', async () => {
  const c = mockClient();
  const dry = await live.lock({ client: c }, lockArgs);
  const r = await live.lock({ client: c }, { ...lockArgs, send: true });
  assert.equal(r.sent, true);
  assert.equal(r.dryRun, false);
  assert.deepEqual(c.state.broadcasts, [dry.hex]);
  assert.equal(r.txid, dry.txid);
});

test('lock: refusals (public test-vector hashlocks, past/too-far locktime, no coins, key mismatch, mainnet)', async () => {
  const c = mockClient();
  for (const bad of live.FORBIDDEN_HASHLOCKS) {
    await assert.rejects(() => live.lock({ client: c }, { ...lockArgs, hashlock: bad }), /PUBLIC TEST-VECTOR/);
  }
  assert.ok(live.FORBIDDEN_HASHLOCKS.has('66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925'), '32 zero bytes');
  assert.ok(live.FORBIDDEN_HASHLOCKS.has(hex(sha256(Buffer.from([...Array(32).keys()])))), '00 01 .. 1f');
  await assert.rejects(() => live.lock({ client: c }, { ...lockArgs, locktime: String(TIP) }), /not above the current tip/);
  await assert.rejects(() => live.lock({ client: c }, { ...lockArgs, locktime: String(TIP + 10000) }), /profile maximum|typo/i);
  await assert.rejects(() => live.lock({ client: c }, { ...lockArgs, locktime: '600000000' }), /--locktime/); // time-based refused for lock
  // P0-2 / AG B-H3: < MIN_LOCK_BLOCKS is a HARD error, not just a warning!
  await assert.rejects(() => live.lock({ client: c }, { ...lockArgs, locktime: String(TIP + 5) }), /only 5 blocks.*minimum 12/i);
  await assert.rejects(() => live.lock({ client: c }, { ...lockArgs, bobPubkey: H.ALICE_PUB_HEX }), /does not match the key file/);
  await assert.rejects(() => live.lock({ client: c }, { ...lockArgs, amountSats: '1000000' }), /insufficient funds/);
  const empty = mockClient({ utxos: {} });
  await assert.rejects(() => live.lock({ client: empty }, lockArgs), /no confirmed utxos.*faucet/);
  const unconf = mockClient({ utxos: { [BOB_ADDR]: [{ ...BOB_UTXOS[0], confirmed: false, blockHeight: null }] } });
  await assert.rejects(() => live.lock({ client: unconf }, lockArgs), /no confirmed utxos/);
  assert.equal((await live.lock({ client: unconf }, { ...lockArgs, allowUnconfirmed: true })).dryRun, true);
  await assert.rejects(() => live.lock({ client: c }, { ...lockArgs, keyFile: ALICE_KEY, bobPubkey: H.BOB_PUB_HEX }), /does not match/);
  assert.deepEqual(c.state.broadcasts, []);
});

// ---------------------------------------------------------------- status

test('status: not found / unconfirmed / claimable / refundable', async () => {
  const c0 = mockClient();
  const nf = await live.status({ client: c0 }, { txid: 'ab'.repeat(32), vout: '0', ...scriptArgs });
  assert.equal(nf.funded, false);
  assert.equal(nf.state, 'not found');
  assert.equal(nf.claimCutoffHeight, LOCKTIME - 6);

  const u = fundedChain({ confirmed: false });
  const su = await live.status({ client: u.c }, { txid: u.txid, vout: '0', ...scriptArgs });
  assert.equal(su.funded, true);
  assert.equal(su.confirmed, false);
  assert.equal(su.confirmations, 0);
  assert.equal(su.valueSats, 100000);
  assert.equal(su.state, 'funding unconfirmed');

  const f = fundedChain();
  const sf = await live.status({ client: f.c }, { txid: f.txid, vout: '0', ...scriptArgs });
  assert.equal(sf.confirmed, true);
  assert.equal(sf.blockHeight, TIP - 3);
  assert.equal(sf.confirmations, 4);
  assert.equal(sf.spent, false);
  assert.equal(sf.refundableAtTip, false);
  assert.equal(sf.state, 'funded (claimable)');
  assert.equal(sf.address, HTLC_ADDR);

  f.c.state.tip = LOCKTIME;
  const sr = await live.status({ client: f.c }, { txid: f.txid, vout: '0', ...scriptArgs });
  assert.equal(sr.refundableAtTip, true);
  assert.match(sr.state, /refundable/);

  // wrong script for this outpoint
  const other = hex(htlc.buildRedeemScript({ hashlock: HASHLOCK, alicePubkey: H.ALICE_PUB_HEX, bobPubkey: H.BOB_PUB_HEX, locktime: LOCKTIME + 1 }));
  await assert.rejects(() => live.status({ client: f.c }, { txid: f.txid, vout: '0', witnessScript: other }), /not this HTLC/);
  await assert.rejects(() => live.status({ client: f.c }, { txid: f.txid, vout: '1', ...scriptArgs }), /pays .* not this HTLC|no output/);
});

test('status: a claim spend is detected, branch = claim, preimage extracted and checked', async () => {
  const f = fundedChain();
  const claim = htlc.buildClaimTx({ redeemScript: RS, utxo: { txid: f.txid, vout: 0, value: 100000 }, destination: ALICE_DEST, network: 'signet', preimage: SECRET, keyPair: H.alice, feeRate: 2 });
  const ctxid = mine(f.c, claim.hex, { confirmed: false });
  f.c.state.outspends[`${f.txid}:0`] = { spent: true, txid: ctxid, vin: 0, confirmed: false, blockHeight: null };
  const s = await live.status({ client: f.c }, { txid: f.txid, vout: '0', ...scriptArgs });
  assert.equal(s.spent, true);
  assert.equal(s.spend.txid, ctxid);
  assert.equal(s.spend.branch, 'claim');
  assert.deepEqual(s.spend.scriptCheck, { ok: true, errors: [] });
  // the secret is not in the default output: only that it was found, and its hash
  assert.equal(s.preimage, null);
  assert.equal(s.preimageFound, true);
  assert.equal(s.preimageHash, '0x' + HASHLOCK);
  assert.equal(s.preimageMatchesHashlock, true);
  assert.ok(!JSON.stringify(s).includes(hex(SECRET)));
  assert.equal(s.state, 'claimed (unconfirmed)');
  const sp = await live.status({ client: f.c }, { txid: f.txid, vout: '0', printSecret: true, ...scriptArgs });
  assert.equal(sp.preimage, '0x' + hex(SECRET));
  f.c.state.outspends[`${f.txid}:0`].confirmed = true;
  assert.equal((await live.status({ client: f.c }, { txid: f.txid, vout: '0', ...scriptArgs })).state, 'claimed');
});

test('status: a refund spend is detected, branch = refund, no preimage', async () => {
  const f = fundedChain();
  f.c.state.tip = LOCKTIME + 1;
  const refund = htlc.buildRefundTx({ redeemScript: RS, utxo: { txid: f.txid, vout: 0, value: 100000 }, destination: BOB_ADDR, network: 'signet', keyPair: H.bob, feeRate: 2 });
  const rtxid = mine(f.c, refund.hex, { height: LOCKTIME + 1 });
  f.c.state.outspends[`${f.txid}:0`] = { spent: true, txid: rtxid, vin: 0, confirmed: true, blockHeight: LOCKTIME + 1 };
  const s = await live.status({ client: f.c }, { txid: f.txid, vout: '0', ...scriptArgs });
  assert.equal(s.spend.branch, 'refund');
  assert.equal(s.spend.scriptCheck.ok, true);
  assert.equal(s.preimage, null);
  assert.equal(s.preimageFound, false);
  assert.equal(s.state, 'refunded');
});

// ---------------------------------------------------------------- claim

const claimArgs = { keyFile: ALICE_KEY, to: ALICE_DEST, secretFile: SECRET_FILE, ...scriptArgs };

test('claim: secret from --secret-file; dry run reveals s only inside the hex; watcher recovers it', async () => {
  const f = fundedChain();
  const r = await live.claim({ client: f.c }, { ...claimArgs, txid: f.txid, vout: '0' });
  assert.equal(r.dryRun, true);
  assert.equal(r.sent, false);
  assert.equal(r.branch, 'claim');
  assert.equal(r.inputSats, 100000);
  assert.equal(r.outputSats + r.fee, 100000);
  assert.equal(r.feeRate, 3);
  assert.equal(r.nLockTime, 0);
  assert.equal(r.nSequence, '0xfffffffd');
  assert.equal(r.to, ALICE_DEST);
  assert.deepEqual(f.c.state.broadcasts, []);
  const tx = bitcoin.Transaction.fromHex(r.hex);
  assert.equal(tx.getId(), r.txid);
  assert.equal(hex(Buffer.from(tx.ins[0].hash).reverse()), f.txid);
  assert.equal(hex(tx.ins[0].witness[3]), hex(RS));
  assert.equal(hex(extractPreimage(r.hex, { hashlock: HASHLOCK })), hex(SECRET));
  // the JSON has no secret/preimage field; only the (unavoidable) witness inside hex
  const { hex: _h, ...rest } = r;
  assert.ok(!JSON.stringify(rest).includes(hex(SECRET)));
  assert.ok(!('preimage' in r) && !('secret' in r));
  assert.ok(!JSON.stringify(r).includes(H.alice.toWIF()));
});

test('claim: secret from stdin (0x or bare hex); refusals', async () => {
  const f = fundedChain();
  const a = { ...claimArgs, secretFile: undefined, txid: f.txid, vout: '0' };
  const r1 = await live.claim({ client: f.c, stdin: hex(SECRET) + '\n' }, a);
  const r2 = await live.claim({ client: f.c, stdin: async () => '0x' + hex(SECRET) }, a);
  assert.equal(r1.txid, r2.txid);
  await assert.rejects(() => live.claim({ client: f.c, stdin: hex(sha256(Buffer.from('wrong'))) }, a), /sha256\(secret\) != the hashlock/);
  await assert.rejects(() => live.claim({ client: f.c, stdin: 'abc' }, a), /64 hex chars/);
  await assert.rejects(() => live.claim({ client: f.c, stdin: '' }, a), /64 hex chars/);
  await assert.rejects(() => live.claim({ client: f.c }, { ...a, keyFile: BOB_KEY, stdin: undefined, secretFile: SECRET_FILE }), /not the Alice \(claim\) key/);
  await assert.rejects(() => live.claim({ client: f.c }, { ...a, secretFile: SECRET_FILE, to: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4' }), /MAINNET/);
  await assert.rejects(() => live.claim({ client: f.c }, { ...a, secretFile: SECRET_FILE, txid: 'cd'.repeat(32) }), /not found/);
  // unconfirmed funding
  const u = fundedChain({ confirmed: false });
  await assert.rejects(() => live.claim({ client: u.c }, { ...claimArgs, txid: u.txid, vout: '0' }), /unconfirmed/);
  assert.equal((await live.claim({ client: u.c }, { ...claimArgs, txid: u.txid, vout: '0', allowUnconfirmed: true })).dryRun, true);
  // already spent
  f.c.state.outspends[`${f.txid}:0`] = { spent: true, txid: 'ef'.repeat(32), vin: 0, confirmed: true, blockHeight: TIP };
  await assert.rejects(() => live.claim({ client: f.c }, { ...claimArgs, txid: f.txid, vout: '0' }), /already spent/);
  assert.deepEqual(f.c.state.broadcasts, []);
});

test('claim: refused past the cutoff (locktime - 6) unless --ignore-cutoff; --send broadcasts once', async () => {
  const f = fundedChain();
  f.c.state.tip = LOCKTIME - 6;
  assert.equal((await live.claim({ client: f.c }, { ...claimArgs, txid: f.txid, vout: '0' })).warnings.length, 0, 'at the cutoff is still ok');
  f.c.state.tip = LOCKTIME - 5;
  await assert.rejects(() => live.claim({ client: f.c }, { ...claimArgs, txid: f.txid, vout: '0' }), /past the claim cutoff/);
  const forced = await live.claim({ client: f.c }, { ...claimArgs, txid: f.txid, vout: '0', ignoreCutoff: true });
  assert.match(forced.warnings[0], /refund may confirm first/);
  f.c.state.tip = TIP;
  const sent = await live.claim({ client: f.c }, { ...claimArgs, txid: f.txid, vout: '0', send: true });
  assert.equal(sent.sent, true);
  assert.equal(f.c.state.broadcasts.length, 1);
  assert.equal(bitcoin.Transaction.fromHex(f.c.state.broadcasts[0]).getId(), sent.txid);
});

// ---------------------------------------------------------------- refund

const refundArgs = { keyFile: BOB_KEY, to: BOB_ADDR, ...scriptArgs };

test('refund: too early before the locktime; valid at the locktime with nLockTime/nSequence set', async () => {
  const f = fundedChain();
  f.c.state.tip = LOCKTIME - 1;
  await assert.rejects(() => live.refund({ client: f.c }, { ...refundArgs, txid: f.txid, vout: '0' }), /too early.*1 block\(s\) to go/s);
  f.c.state.tip = LOCKTIME;
  const r = await live.refund({ client: f.c }, { ...refundArgs, txid: f.txid, vout: '0' });
  assert.equal(r.branch, 'refund');
  assert.equal(r.dryRun, true);
  assert.equal(r.nLockTime, LOCKTIME);
  assert.equal(r.nSequence, '0xfffffffd');
  const tx = bitcoin.Transaction.fromHex(r.hex);
  assert.equal(tx.locktime, LOCKTIME);
  assert.equal(tx.ins[0].sequence, 0xfffffffd);
  assert.equal(tx.ins[0].witness.length, 3);
  assert.equal(r.outputSats + r.fee, 100000);
  assert.equal(extractPreimage(r.hex, { hashlock: HASHLOCK }), null);
  await assert.rejects(() => live.refund({ client: f.c }, { ...refundArgs, keyFile: ALICE_KEY, txid: f.txid, vout: '0' }), /not the Bob \(refund\) key/);
  assert.deepEqual(f.c.state.broadcasts, []);
  const s = await live.refund({ client: f.c }, { ...refundArgs, txid: f.txid, vout: '0', send: true });
  assert.equal(s.sent, true);
  assert.deepEqual(f.c.state.broadcasts, [r.hex]);
});

// ---------------------------------------------------------------- broadcast / watch / CLI

test('broadcast: decodes the hex; sends only with --send', async () => {
  const f = fundedChain();
  const r = await live.broadcast({ client: f.c }, { hex: f.fundingHex });
  assert.equal(r.dryRun, true);
  assert.equal(r.sent, false);
  assert.equal(r.txid, f.txid);
  assert.equal(r.outputs[0].address, HTLC_ADDR);
  assert.equal(r.outputs[0].value, 100000);
  assert.equal(r.inputs[0].sequence, '0xfffffffd');
  assert.deepEqual(f.c.state.broadcasts, []);
  const s = await live.broadcast({ client: f.c }, { hex: f.fundingHex, send: true });
  assert.equal(s.sent, true);
  assert.deepEqual(f.c.state.broadcasts, [f.fundingHex]);
  await assert.rejects(() => live.broadcast({ client: f.c }, { hex: 'zz' }), /hex/);
  await assert.rejects(() => live.broadcast({ client: f.c }, { hex: '00' }), /not a valid transaction/);
});

test('watch: polls until the outpoint is spent (prints the preimage) or until-height', async () => {
  const f = fundedChain();
  const claim = htlc.buildClaimTx({ redeemScript: RS, utxo: { txid: f.txid, vout: 0, value: 100000 }, destination: ALICE_DEST, network: 'signet', preimage: SECRET, keyPair: H.alice, feeRate: 2 });
  const ctxid = mine(f.c, claim.hex, { confirmed: false });
  let n = 0;
  const logs = [];
  const sleep = async () => {
    n++;
    f.c.state.tip++;
    if (n === 2) f.c.state.outspends[`${f.txid}:0`] = { spent: true, txid: ctxid, vin: 0, confirmed: false, blockHeight: null };
  };
  const r = await live.watch({ client: f.c, sleep, log: (m) => logs.push(m) }, { txid: f.txid, vout: '0', intervalSeconds: '1', ...scriptArgs });
  assert.equal(r.watch.polls, 3);
  assert.equal(r.watch.stoppedBecause, 'spent');
  assert.equal(r.preimage, null, 'not printed unless asked');
  assert.equal(r.preimageFound, true);
  assert.equal(r.preimageHash, '0x' + HASHLOCK);
  assert.ok(!JSON.stringify(r).includes(hex(SECRET)));
  assert.equal(logs.length, 3, 'two "next poll" lines and the "spent" line');
  assert.ok(!logs.join(' | ').includes(hex(SECRET)));
  const g = fundedChain();
  const r2 = await live.watch({ client: g.c, sleep: async () => { g.c.state.tip += 10; }, log: () => {} }, { txid: g.txid, vout: '0', untilHeight: String(TIP + 15), ...scriptArgs });
  assert.equal(r2.watch.stoppedBecause, 'until-height reached');
  assert.equal(r2.spent, false);
  const r3 = await live.watch({ client: g.c, sleep: async () => {}, log: () => {} }, { txid: g.txid, vout: '0', maxPolls: '2', ...scriptArgs });
  assert.equal(r3.watch.polls, 2);
});

test('parseArgs: flags, positionals, dry-run default, and the secret is never accepted on argv', () => {
  const p = live.parseArgs(['lock', '--key-file', 'k', '--hashlock', 'h', '--alice-pubkey', 'a', '--locktime', '5', '--amount-sats', '7', '--send']);
  assert.equal(p.command, 'lock');
  assert.equal(Object.getPrototypeOf(p.args), null);
  assert.deepEqual({ ...p.args }, { keyFile: 'k', hashlock: 'h', alicePubkey: 'a', locktime: '5', amountSats: '7', send: true });
  assert.equal(live.parseArgs(['claim', '--secret-file', 's']).args.secretFile, 's');
  assert.equal(live.parseArgs(['balance', 'tb1qx']).args.address, 'tb1qx');
  assert.equal(live.parseArgs(['broadcast', 'deadbeef']).args.hex, 'deadbeef');
  assert.throws(() => live.parseArgs(['claim', '--secret', 'x']), /never taken from the command line/);
  assert.throws(() => live.parseArgs(['claim', '--preimage', 'x']), /never taken from the command line/);
  assert.throws(() => live.parseArgs(['claim', '--secret=' + hex(SECRET)]), /never taken from the command line/);
  assert.throws(() => live.parseArgs(['watch', '--preimage', 'x']), /never taken from the command line/);
  assert.throws(() => live.parseArgs(['lock', '--dry-run']), /unknown flag/); // dry run is the default, not a flag
  assert.throws(() => live.parseArgs(['nope']), /usage/);
  assert.throws(() => live.parseArgs(['tip', 'extra']), /unexpected argument/);
  assert.throws(() => live.parseArgs(['lock', '--key-file']), /needs a value/);
});

// ================================================================ safety layer (fee ladder, watcher, swap file, guards)

const sha = sha256;
const UTXO_VALUE = 100000;

/** An unconfirmed claim of the funded HTLC, in the mock mempool (what `claim --send` would have left there). */
function pendingClaim(f, { rate = 3, sequence, destination = ALICE_DEST } = {}) {
  const b = htlc.buildClaimTx({
    redeemScript: RS, utxo: { txid: f.txid, vout: 0, value: UTXO_VALUE }, destination, network: 'signet',
    preimage: SECRET, keyPair: H.alice, feeRate: rate, ...(sequence === undefined ? {} : { sequence }),
  });
  const id = mine(f.c, b.hex, { confirmed: false });
  f.c.state.outspends[`${f.txid}:0`] = { spent: true, txid: id, vin: 0, confirmed: false, blockHeight: null };
  return { ...b, id };
}
function pendingRefund(f, { rate = 3, destination = BOB_ADDR } = {}) {
  const b = htlc.buildRefundTx({ redeemScript: RS, utxo: { txid: f.txid, vout: 0, value: UTXO_VALUE }, destination, network: 'signet', keyPair: H.bob, feeRate: rate });
  const id = mine(f.c, b.hex, { confirmed: false });
  f.c.state.outspends[`${f.txid}:0`] = { spent: true, txid: id, vin: 0, confirmed: false, blockHeight: null };
  return { ...b, id };
}
const claimAt = (f, extra = {}) => ({ ...claimArgs, txid: f.txid, vout: '0', ...extra });
const refundAt = (f, extra = {}) => ({ ...refundArgs, txid: f.txid, vout: '0', ...extra });

// ---------------------------------------------------------------- chain check

test('chain check: every command verifies the chain once per client; another chain is refused before anything else', async () => {
  const f = fundedChain();
  await live.watch({ client: f.c, sleep: async () => {}, log: () => {} }, { txid: f.txid, vout: '0', maxPolls: '3', ...scriptArgs });
  assert.equal(f.c.state.verifyCalls, 1, 'three polls, one chain check');
  const bad = mockClient({ wrongChain: true });
  await assert.rejects(() => live.tip({ client: bad }), /chain check failed.*not the signet genesis/s);
  await assert.rejects(() => live.balance({ client: bad }, { address: BOB_ADDR }), /chain check failed/);
  await assert.rejects(() => live.lock({ client: bad }, lockArgs), /chain check failed/);
  await assert.rejects(() => live.claim({ client: bad }, { ...claimArgs, txid: 'ab'.repeat(32), vout: '0' }), /chain check failed/);
  await assert.rejects(() => live.refund({ client: bad }, { ...refundArgs, txid: 'ab'.repeat(32), vout: '0' }), /chain check failed/);
  await assert.rejects(() => live.broadcast({ client: bad }, { hex: f.fundingHex, send: true }), /chain check failed/);
  await assert.rejects(() => live.watch({ client: bad }, { txid: 'ab'.repeat(32), ...scriptArgs }), /chain check failed/);
  assert.deepEqual(bad.state.broadcasts, []);
  // a client that cannot prove its chain is refused, never trusted
  const { verifyChain: _v, ...noVerify } = mockClient();
  await assert.rejects(() => live.tip({ client: noVerify }), /cannot verify the chain/);
});

// ---------------------------------------------------------------- keys

test('keys: an uncompressed key, and the wrong role key, are refused for lock, claim and refund', async () => {
  const unc = htlc.ECPair.fromPrivateKey(Buffer.from('03'.repeat(32), 'hex'), { network: bitcoin.networks.testnet, compressed: false }).toWIF();
  const uf = path.join(tmp, 'uncompressed.key');
  writeKeyFile(uf, unc + '\n');
  assert.match(unc, /^9/, 'testnet uncompressed WIF');
  assert.throws(() => live.loadKey(uf), /UNCOMPRESSED/);
  const f = fundedChain();
  // claim needs Alice's key, refund Bob's, lock funds from the key that becomes Bob's refund key
  await assert.rejects(() => live.claim({ client: f.c }, claimAt(f, { keyFile: BOB_KEY })), /not the Alice \(claim\) key/);
  f.c.state.tip = LOCKTIME;
  await assert.rejects(() => live.refund({ client: f.c }, refundAt(f, { keyFile: ALICE_KEY })), /not the Bob \(refund\) key/);
  await assert.rejects(() => live.lock({ client: f.c }, { ...lockArgs, keyFile: ALICE_KEY }), /differ|does not match|insufficient|no confirmed/);
  await assert.rejects(() => live.lock({ client: f.c }, { ...lockArgs, keyFile: uf }), /UNCOMPRESSED/);
  // errors never carry key material
  for (const k of [H.alice.toWIF(), H.bob.toWIF(), unc]) {
    await live.claim({ client: f.c }, claimAt(f, { keyFile: BOB_KEY })).catch((e) => assert.ok(!e.message.includes(k)));
  }
});

test('script terms next to --witness-script must agree with it (never silently ignored)', async () => {
  const f = fundedChain();
  const r = await live.status({ client: f.c }, { txid: f.txid, vout: '0', ...scriptArgs, hashlock: HASHLOCK, locktime: String(LOCKTIME) });
  assert.equal(r.funded, true);
  await assert.rejects(() => live.status({ client: f.c }, { txid: f.txid, ...scriptArgs, hashlock: 'ee'.repeat(32) }), /--hashlock disagrees with --witness-script/);
  await assert.rejects(() => live.status({ client: f.c }, { txid: f.txid, ...scriptArgs, locktime: String(LOCKTIME + 1) }), /--locktime disagrees/);
  await assert.rejects(() => live.status({ client: f.c }, { txid: f.txid, ...scriptArgs, alicePubkey: H.BOB_PUB_HEX }), /--alice-pubkey disagrees/);
  await assert.rejects(() => live.status({ client: f.c }, { txid: f.txid, ...scriptArgs, bobPubkey: H.ALICE_PUB_HEX }), /--bob-pubkey disagrees/);
});

// ---------------------------------------------------------------- secret never on argv

test('secret handling: never on argv, and a claim hex (which carries it) is not accepted on argv either', async () => {
  for (const flag of ['--secret', '--preimage', '--s', '--x']) {
    assert.throws(() => live.parseArgs(['claim', flag, hex(SECRET)]), /never taken from the command line/);
  }
  assert.throws(() => live.parseArgs(['claim', `--secret=${hex(SECRET)}`]), /never taken from the command line/);
  const f = fundedChain();
  const c = await live.claim({ client: f.c }, claimAt(f));
  // positional hex of a claim: refused (process listing / shell history), with a pointer to the safe inputs
  await assert.rejects(() => live.broadcast({ client: f.c }, { hex: c.hex, send: true }), /publishes a swap secret.*--hex-file.*--hex-stdin/s);
  assert.deepEqual(f.c.state.broadcasts, []);
  // the same hex from a 0600 file or from stdin goes through
  const hf = path.join(tmp, 'claim.hex');
  writeKeyFile(hf, c.hex + '\n');
  const viaFile = await live.broadcast({ client: f.c }, { hexFile: hf });
  assert.equal(viaFile.txid, c.txid);
  assert.equal(viaFile.revealsSecret, true);
  assert.ok(!JSON.stringify(viaFile).includes(hex(SECRET)), 'the decoded view does not print the secret');
  const viaStdin = await live.broadcast({ client: f.c, stdin: c.hex }, { hexStdin: true, send: true });
  assert.equal(viaStdin.sent, true);
  assert.deepEqual(f.c.state.broadcasts, [c.hex]);
  // exactly one source
  await assert.rejects(() => live.broadcast({ client: f.c }, { hex: f.fundingHex, hexFile: hf }), /exactly one of/);
  await assert.rejects(() => live.broadcast({ client: f.c }, {}), /exactly one of/);
  await assert.rejects(() => live.broadcast({ client: f.c }, { hexFile: path.join(tmp, 'nope.hex') }), /not found/);
  // a non-claim on argv is still fine (the funding tx in the existing test); and it says it does not reveal
  assert.equal((await live.broadcast({ client: f.c }, { hex: f.fundingHex })).revealsSecret, false);
  // stdout that is a file is refused for secret output; a pipe is fine
  assert.throws(() => live.assertStdoutNotFile({ isFile: () => true }, '--print-secret output'), /stdout is a file/);
  assert.doesNotThrow(() => live.assertStdoutNotFile({ isFile: () => false }, 'x'));
  assert.doesNotThrow(() => live.assertStdoutNotFile(null, 'x'));
});

test('claim: needs 3 confirmations on the funding (design step 9) unless --min-confirmations lowers it', async () => {
  const f = fundedChain(); // mined at TIP-3, tip TIP: 4 confirmations
  f.c.state.tip = TIP - 2 + 0; // the funding is at TIP-3: tip TIP-2 gives 2 confirmations
  await assert.rejects(() => live.claim({ client: f.c }, claimAt(f)), /2 confirmation\(s\).*wants 3/);
  assert.equal((await live.claim({ client: f.c }, claimAt(f, { minConfirmations: '2' }))).dryRun, true);
  await assert.rejects(() => live.claim({ client: f.c }, claimAt(f, { minConfirmations: '3' })), /2 confirmation/);
  f.c.state.tip = TIP - 1;
  assert.equal((await live.claim({ client: f.c }, claimAt(f))).dryRun, true, '3 confirmations is enough');
  await assert.rejects(() => live.claim({ client: f.c }, claimAt(f, { minConfirmations: '0' })), /--min-confirmations/);
});

// ---------------------------------------------------------------- fee ladder

test('fee floor: a --fee-rate below the explorer estimate (2-block target) is refused for claim and refund, also in a dry run', async () => {
  const f = fundedChain();
  f.c.state.fee = 8;
  await assert.rejects(() => live.claim({ client: f.c }, claimAt(f, { feeRate: '7' })), /below the explorer's estimate of 8 sat\/vB for a 2-block target/);
  const ok = await live.claim({ client: f.c }, claimAt(f, { feeRate: '8' }));
  assert.deepEqual(ok.feeCheck, { target: 2, estimate: 8, chosen: 8, ok: true, floor: 'hard' });
  assert.equal(ok.feeRate, 8);
  assert.equal(ok.feeRateSource, 'flag');
  const above = await live.claim({ client: f.c }, claimAt(f, { feeRate: '20' }));
  assert.equal(above.feeCheck.chosen, 20);
  assert.equal((await live.claim({ client: f.c }, claimAt(f))).feeCheck.chosen, 8, 'default = the estimate');
  assert.deepEqual(f.c.state.broadcasts, []);
  f.c.state.tip = LOCKTIME;
  await assert.rejects(() => live.refund({ client: f.c }, refundAt(f, { feeRate: '2' })), /below the explorer's estimate of 8/);
  assert.equal((await live.refund({ client: f.c }, refundAt(f, { feeRate: '9' }))).feeCheck.chosen, 9);
  // lock only reports (its funding tx is Bob's own risk): a warning, not a refusal
  const l = await live.lock({ client: mockClient({ fee: 8 }) }, { ...lockArgs, feeRate: '2' });
  assert.equal(l.feeCheck.ok, false);
  assert.match(l.warnings.join(' '), /below the explorer's estimate 8/);
  // the cap still holds: an estimate of 3,901 is clamped to 50, so 50 is the highest rate ever demanded
  f.c.state.fee = 50;
  f.c.state.tip = TIP;
  await assert.rejects(() => live.claim({ client: f.c }, claimAt(f, { feeRate: '49' })), /below the explorer's estimate of 50/);
  assert.equal((await live.claim({ client: f.c }, claimAt(f, { feeRate: '50' }))).dryRun, true);
});

test('fee floor: an unreadable estimate refuses a claim (no fee chosen blind)', async () => {
  const f = fundedChain();
  f.c.feeRate = async () => { throw new Error('HTTP 503'); };
  await assert.rejects(() => live.claim({ client: f.c }, claimAt(f)), /cannot read the explorer's fee estimate.*503/);
  await assert.rejects(() => live.claim({ client: f.c }, claimAt(f, { feeRate: '40' })), /cannot read the explorer's fee estimate/);
});

test('claim --replace: the same spend at a higher fee (BIP-125), found through the explorer', async () => {
  const f = fundedChain();
  const old = pendingClaim(f, { rate: 3 });
  const oldTx = bitcoin.Transaction.fromHex(old.hex);
  const oldFee = UTXO_VALUE - Number(oldTx.outs[0].value);
  const r = await live.claim({ client: f.c }, claimAt(f, { replace: true }));
  assert.equal(r.replace, true);
  assert.equal(r.dryRun, true);
  assert.equal(r.sent, false);
  assert.deepEqual(f.c.state.broadcasts, []);
  const tx = bitcoin.Transaction.fromHex(r.hex);
  // the SAME spend: same input, same payout script, same sequence and locktime, same preimage
  assert.equal(hex(Buffer.from(tx.ins[0].hash).reverse()), f.txid);
  assert.equal(tx.ins[0].index, 0);
  assert.equal(hex(tx.outs[0].script), hex(oldTx.outs[0].script));
  assert.equal(tx.ins[0].sequence, 0xfffffffd);
  assert.equal(tx.locktime, 0);
  assert.equal(hex(extractPreimage(r.hex, { hashlock: HASHLOCK })), hex(SECRET));
  assert.notEqual(r.txid, old.id);
  // BIP-125: absolute fee up by >= 1 sat/vB of the new size, rate up by >= 1 sat/vB
  assert.ok(r.fee >= oldFee + Math.ceil(r.vsize), `fee ${r.fee} vs old ${oldFee} + vsize ${r.vsize}`);
  assert.ok(r.fee / r.vsize >= oldFee / oldTx.virtualSize() + 1);
  assert.ok(r.feeRate >= 4);
  assert.match(r.feeRateSource, /raised to .* BIP-125/);
  assert.equal(r.bip125.replaces, old.id);
  assert.equal(r.bip125.oldFee, oldFee);
  assert.equal(r.bip125.incrementSatPerVb, 1);
  assert.ok(r.fee >= r.bip125.minFee);
  assert.equal(r.outputSats + r.fee, UTXO_VALUE);
  // --send broadcasts exactly this hex, once
  const s = await live.claim({ client: f.c }, claimAt(f, { replace: true, send: true }));
  assert.equal(s.sent, true);
  assert.deepEqual(f.c.state.broadcasts, [s.hex]);
});

test('claim --replace: an explicit --fee-rate must clear the increment; the refusal names the minimum, which then works', async () => {
  const f = fundedChain();
  pendingClaim(f, { rate: 10 });
  f.c.state.fee = 3;
  const e = await live.claim({ client: f.c }, claimAt(f, { replace: true, feeRate: '10' })).catch((x) => x);
  assert.ok(e instanceof live.UserError);
  assert.match(e.message, /does not replace the pending spend.*use at least --fee-rate (\d+)/s);
  const min = Number(/use at least --fee-rate (\d+)/.exec(e.message)[1]);
  assert.ok(min >= 11);
  const ok = await live.claim({ client: f.c }, claimAt(f, { replace: true, feeRate: String(min) }));
  assert.equal(ok.feeRate, min);
  assert.equal(ok.feeRateSource, 'flag');
  // one below the named minimum still fails
  await assert.rejects(() => live.claim({ client: f.c }, claimAt(f, { replace: true, feeRate: String(min - 1) })), /does not replace/);
  // the estimate floor applies to a replacement too
  f.c.state.fee = 30;
  await assert.rejects(() => live.claim({ client: f.c }, claimAt(f, { replace: true, feeRate: '25' })), /below the explorer's estimate of 30/);
  // the default raises to max(estimate, minimum)
  const auto = await live.claim({ client: f.c }, claimAt(f, { replace: true }));
  assert.equal(auto.feeRate, 30);
});

test('claim --replace: refused when nothing is pending, the spend is confirmed, or it is not our claim', async () => {
  // unspent outpoint
  const u = fundedChain();
  await assert.rejects(() => live.claim({ client: u.c }, claimAt(u, { replace: true })), /nothing to replace.*unspent/);
  // already confirmed
  const c = fundedChain();
  const old = pendingClaim(c);
  c.c.state.outspends[`${c.txid}:0`] = { spent: true, txid: old.id, vin: 0, confirmed: true, blockHeight: TIP };
  await assert.rejects(() => live.claim({ client: c.c }, claimAt(c, { replace: true })), /already spent by .*confirmed in block \d+; nothing to replace/);
  assert.deepEqual(c.c.state.broadcasts, []);
  // a pending REFUND (Bob's) is not a claim to replace
  const r = fundedChain();
  r.c.state.tip = LOCKTIME - 7; // inside the claim window, but a refund is in the mempool (e.g. a stale view)
  pendingRefund(r);
  await assert.rejects(() => live.claim({ client: r.c }, claimAt(r, { replace: true })), /is a refund spend, not a claim/);
  // the pending claim pays somebody else: a replacement must pay the same script
  const d = fundedChain();
  pendingClaim(d, { destination: 'tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7' });
  await assert.rejects(() => live.claim({ client: d.c }, claimAt(d, { replace: true })), /pays another destination than --to/);
  // the pending claim does not signal RBF: it cannot be replaced
  const n = fundedChain();
  pendingClaim(n, { sequence: 0xffffffff });
  await assert.rejects(() => live.claim({ client: n.c }, claimAt(n, { replace: true })), /does not signal RBF/);
  // the explorer lost the pending tx
  const g = fundedChain();
  const gone = pendingClaim(g);
  delete g.c.state.hexes[gone.id];
  await assert.rejects(() => live.claim({ client: g.c }, claimAt(g, { replace: true })), /no longer has the pending spend/);
  // a plain claim (no --replace) over a pending one is refused and points at --replace
  const p = fundedChain();
  pendingClaim(p);
  await assert.rejects(() => live.claim({ client: p.c }, claimAt(p)), /already spent by .*unconfirmed.*--replace/s);
  // a hex that is not the txid it was asked for is not trusted
  const w = fundedChain();
  const real = pendingClaim(w);
  const other = htlc.buildClaimTx({ redeemScript: RS, utxo: { txid: w.txid, vout: 0, value: UTXO_VALUE }, destination: ALICE_DEST, network: 'signet', preimage: SECRET, keyPair: H.alice, feeRate: 9 });
  w.c.state.hexes[real.id] = other.hex;
  await assert.rejects(() => live.claim({ client: w.c }, claimAt(w, { replace: true })), /does not match its txid/);
});

test('claim --replace: allowed past T_b - 6 once pending claim proves s is already public, while plain claim still refuses', async () => {
  // (a) Plain claim past T_b - 6 is STILL strictly refused without --ignore-cutoff
  const plain = fundedChain();
  plain.c.state.tip = LOCKTIME - 5;
  await assert.rejects(() => live.claim({ client: plain.c }, claimAt(plain)), /past the claim cutoff/);
  plain.c.state.tip = LOCKTIME;
  await assert.rejects(() => live.claim({ client: plain.c }, claimAt(plain)), /past the claim cutoff/);

  // (b) claim --replace of a verified pending claim past T_b - 6 (and even at tip >= T_b) SUCCEEDS with a clear warning
  const f = fundedChain();
  pendingClaim(f);
  f.c.state.tip = LOCKTIME - 6;
  const atCutoff = await live.claim({ client: f.c }, claimAt(f, { replace: true }));
  assert.equal(atCutoff.dryRun, true, 'at the cutoff is allowed without warning');
  assert.deepEqual(atCutoff.warnings, []);

  f.c.state.tip = LOCKTIME - 5;
  const pastCutoff = await live.claim({ client: f.c }, claimAt(f, { replace: true }));
  assert.equal(pastCutoff.dryRun, true);
  assert.equal(pastCutoff.replace, true);
  assert.match(pastCutoff.warnings[0], /replacing already-public claim past T_b - 6/);

  f.c.state.tip = LOCKTIME;
  const atLocktime = await live.claim({ client: f.c }, claimAt(f, { replace: true }));
  assert.equal(atLocktime.dryRun, true);
  assert.match(atLocktime.warnings[0], /replacing already-public claim past T_b - 6/);
  assert.deepEqual(f.c.state.broadcasts, []);

  // (c) claim --replace past T_b - 6 with a pending REFUND (not Alice's claim) STILL refuses
  const g = fundedChain();
  g.c.state.tip = LOCKTIME;
  pendingRefund(g);
  await assert.rejects(() => live.claim({ client: g.c }, claimAt(g, { replace: true })), /is a refund spend, not a claim/);
});

test('claim --replace: no rate up to the cap can replace a pending spend that already pays the cap', async () => {
  const f = fundedChain();
  pendingClaim(f, { rate: 50 });
  await assert.rejects(() => live.claim({ client: f.c }, claimAt(f, { replace: true })), /no fee rate up to the 50 sat\/vB cap/);
});

test('refund --replace: Bob re-sends the same refund at a higher fee under the same rules', async () => {
  const f = fundedChain();
  f.c.state.tip = LOCKTIME;
  await assert.rejects(() => live.refund({ client: f.c }, refundAt(f, { replace: true })), /nothing to replace/);
  const old = pendingRefund(f, { rate: 3 });
  const r = await live.refund({ client: f.c }, refundAt(f, { replace: true }));
  const tx = bitcoin.Transaction.fromHex(r.hex);
  assert.equal(tx.locktime, LOCKTIME);
  assert.equal(tx.ins[0].sequence, 0xfffffffd);
  assert.equal(r.bip125.replaces, old.id);
  assert.ok(r.fee > old.fee);
  assert.equal(extractPreimage(r.hex, { hashlock: HASHLOCK }), null);
  // an unrelated pending claim is not a refund to replace
  const g = fundedChain();
  g.c.state.tip = LOCKTIME;
  pendingClaim(g);
  await assert.rejects(() => live.refund({ client: g.c }, refundAt(g, { replace: true })), /is a claim spend, not a refund/);
});

// ---------------------------------------------------------------- Bob's watcher

test('watch --lock TXID:VOUT: finds the preimage in an UNCONFIRMED claim, checks it against the hashlock, prints it only on request', async () => {
  const f = fundedChain();
  const claim = pendingClaim(f);
  f.c.state.tip = TIP + 1;
  const lockRef = `${f.txid}:0`;
  const logs = [];
  const r = await live.watch({ client: f.c, sleep: async () => {}, log: (m) => logs.push(m) }, { lock: lockRef, ...scriptArgs });
  assert.equal(r.watch.stoppedBecause, 'spent');
  assert.equal(r.spend.txid, claim.id);
  assert.equal(r.spend.confirmed, false, 'seen in the mempool, not waited for a block');
  assert.equal(r.spend.branch, 'claim');
  assert.equal(r.preimageFound, true);
  assert.equal(r.preimageHash, '0x' + HASHLOCK);
  assert.equal(r.preimageMatchesHashlock, true);
  assert.equal(r.preimage, null);
  assert.ok(!JSON.stringify(r).includes(hex(SECRET)));
  assert.ok(!logs.join(' | ').includes(hex(SECRET)));
  assert.match(logs.join(' | '), /preimage found, sha256 0x/);
  // --print-secret: the value, in the JSON result only
  const p = await live.watch({ client: f.c, sleep: async () => {}, log: (m) => logs.push(m) }, { lock: lockRef, printSecret: true, ...scriptArgs });
  assert.equal(p.preimage, '0x' + hex(SECRET));
  assert.equal(sha256(Buffer.from(p.preimage.slice(2), 'hex')).toString('hex'), HASHLOCK);
  assert.ok(!logs.join(' | ').includes(hex(SECRET)), 'never on stderr');
  // --lock and --txid/--vout must agree; a malformed outpoint is refused
  await assert.rejects(() => live.watch({ client: f.c }, { lock: lockRef, txid: 'cd'.repeat(32), ...scriptArgs }), /--txid disagrees with --lock/);
  await assert.rejects(() => live.watch({ client: f.c }, { lock: lockRef, vout: '1', ...scriptArgs }), /--vout disagrees with --lock/);
  await assert.rejects(() => live.watch({ client: f.c }, { lock: f.txid, ...scriptArgs }), /--lock must be TXID:VOUT/);
  await assert.rejects(() => live.watch({ client: f.c }, { lock: `${f.txid}:x`, ...scriptArgs }), /--lock must be TXID:VOUT/);
});

test('watch: never writes the secret anywhere (no file API is called while the preimage is read and printed)', async () => {
  const f = fundedChain();
  pendingClaim(f);
  const calls = [];
  const names = ['writeFileSync', 'appendFileSync', 'writeSync', 'createWriteStream', 'openSync', 'writeFile', 'appendFile'];
  const saved = {};
  for (const n of names) {
    saved[n] = fs[n];
    fs[n] = (...a) => { calls.push(n); return saved[n](...a); };
  }
  let r;
  try {
    r = await live.watch({ client: f.c, sleep: async () => {}, log: () => {} }, { lock: `${f.txid}:0`, printSecret: true, ...scriptArgs });
  } finally {
    for (const n of names) fs[n] = saved[n];
  }
  assert.equal(r.preimage, '0x' + hex(SECRET));
  assert.deepEqual(calls, []);
});

test('watch: a refund spend yields no preimage; a spend the explorer cannot show yet keeps the watcher polling', async () => {
  const f = fundedChain();
  f.c.state.tip = LOCKTIME;
  pendingRefund(f);
  const r = await live.watch({ client: f.c, sleep: async () => {}, log: () => {} }, { lock: `${f.txid}:0`, printSecret: true, ...scriptArgs });
  assert.equal(r.spend.branch, 'refund');
  assert.equal(r.preimageFound, false);
  assert.equal(r.preimage, null);
  // outspend says "spent" but the tx hex is not served yet: that is not "no reveal"
  const g = fundedChain();
  const c = pendingClaim(g);
  const hexKept = g.c.state.hexes[c.id];
  delete g.c.state.hexes[c.id];
  let n = 0;
  const sleep = async () => { n++; if (n === 2) g.c.state.hexes[c.id] = hexKept; };
  const logs = [];
  const w = await live.watch({ client: g.c, sleep, log: (m) => logs.push(m) }, { lock: `${g.txid}:0`, ...scriptArgs });
  assert.equal(w.watch.polls, 3);
  assert.equal(w.preimageFound, true);
  // with a polling budget that runs out first, the caller sees spent:true but no branch, and a clear stop reason
  const h = fundedChain();
  const c2 = pendingClaim(h);
  delete h.c.state.hexes[c2.id];
  const w2 = await live.watch({ client: h.c, sleep: async () => {}, log: () => {} }, { lock: `${h.txid}:0`, maxPolls: '2', ...scriptArgs });
  assert.equal(w2.watch.stoppedBecause, 'max-polls reached');
  assert.equal(w2.spend.branch, null);
  assert.equal(w2.preimageFound, false);
});

test('watch/status: a transaction the explorer returns for the wrong txid or the wrong input is never read for a preimage', async () => {
  const f = fundedChain();
  const c = pendingClaim(f);
  // a different valid claim hex served under the pending txid
  const other = htlc.buildClaimTx({ redeemScript: RS, utxo: { txid: f.txid, vout: 0, value: UTXO_VALUE }, destination: ALICE_DEST, network: 'signet', preimage: SECRET, keyPair: H.alice, feeRate: 11 });
  f.c.state.hexes[c.id] = other.hex;
  const s = await live.status({ client: f.c }, { lock: `${f.txid}:0`, printSecret: true, ...scriptArgs });
  assert.equal(s.spend.branch, 'unknown');
  assert.equal(s.spend.scriptCheck.ok, false);
  assert.equal(s.preimageFound, false);
  assert.equal(s.preimage, null);
  // outspend names input 1 of a one-input tx
  const g = fundedChain();
  const c2 = pendingClaim(g);
  g.c.state.outspends[`${g.txid}:0`] = { spent: true, txid: c2.id, vin: 1, confirmed: false, blockHeight: null };
  const s2 = await live.status({ client: g.c }, { lock: `${g.txid}:0`, printSecret: true, ...scriptArgs });
  assert.equal(s2.spend.branch, 'unknown');
  assert.equal(s2.preimage, null);
});

test('extractPreimage with inputIndex reads only the input that spends your outpoint', () => {
  const claim = htlc.buildClaimTx({ redeemScript: RS, utxo: { txid: 'aa'.repeat(32), vout: 0, value: UTXO_VALUE }, destination: ALICE_DEST, network: 'signet', preimage: SECRET, keyPair: H.alice, feeRate: 3 });
  assert.equal(hex(extractPreimage(claim.hex, { hashlock: HASHLOCK, inputIndex: 0 })), hex(SECRET));
  assert.equal(extractPreimage(claim.hex, { hashlock: HASHLOCK, inputIndex: 1 }), null);
  // two inputs: the claim witness sits in input 1 of a bigger tx; asking for input 0 must not find it
  const tx = bitcoin.Transaction.fromHex(claim.hex);
  const two = new bitcoin.Transaction();
  two.version = 2;
  two.addInput(Buffer.alloc(32, 7), 0, 0xfffffffd);
  two.addInput(Buffer.from(tx.ins[0].hash), 0, 0xfffffffd);
  two.addOutput(tx.outs[0].script, tx.outs[0].value);
  two.setWitness(0, [Buffer.alloc(64, 1), Buffer.alloc(33, 2)]);
  two.setWitness(1, tx.ins[0].witness.map((w) => Buffer.from(w)));
  assert.equal(extractPreimage(two, { hashlock: HASHLOCK, inputIndex: 0 }), null);
  assert.equal(hex(extractPreimage(two, { hashlock: HASHLOCK, inputIndex: 1 })), hex(SECRET));
  assert.equal(hex(extractPreimage(two, { hashlock: HASHLOCK })), hex(SECRET));
});

// ---------------------------------------------------------------- swap file

const SEAL_SENTINEL = 'SEALED-SECRET-SENTINEL-do-not-read';
function writeSwap(name, over = {}) {
  const role = over.role || 'bob';
  const j = {
    version: 1,
    role,
    created_at: 1,
    public: {
      hashlock: '0x' + (over.hashlock || HASHLOCK),
      claim_authority: 'o1x',
      opening_hex: '00',
      contract_root: 'o1y',
      params: { variant: 'raw', amount_micronoid: 10000000, deadline_height: 300735, eth: { chain_id: 31337, contract: '0x' + '11'.repeat(20) }, ...(over.params || {}) },
    },
    phase: { role, phase: role === 'alice' ? 'lock_final' : 'funding_final' },
    history: [],
    ...(role === 'alice' ? { secret: { nonce: SEAL_SENTINEL, ciphertext: SEAL_SENTINEL } } : {}),
    ...(over.top || {}),
  };
  if (over.phase) j.phase = over.phase;
  const f = path.join(tmp, `${name}.swap.json`);
  fs.writeFileSync(f, typeof over.raw === 'string' ? over.raw : JSON.stringify(j));
  return f;
}

test('swap file: lock takes the hashlock from the file, a given --hashlock must equal it, the role must be Bob', async () => {
  const bobFile = writeSwap('bob-ok');
  const c = mockClient();
  const { hashlock: _h, ...noHash } = lockArgs;
  const r = await live.lock({ client: c }, { ...noHash, swap: bobFile });
  assert.equal(r.hashlock, HASHLOCK);
  assert.equal(r.address, HTLC_ADDR);
  assert.equal(r.swap.file, path.resolve(bobFile));
  assert.equal(r.swap.role, 'bob');
  assert.equal(r.swap.phase, 'funding_final');
  assert.equal(r.swap.profile, 'production');
  assert.match(r.swap.warnings.join(' '), /NOID<->ETH file/);
  assert.match(r.swap.warnings.join(' '), /no Bitcoin terms/);
  // the same hashlock given explicitly (with or without 0x) is fine
  assert.equal((await live.lock({ client: c }, { ...lockArgs, hashlock: '0x' + HASHLOCK, swap: bobFile })).dryRun, true);
  // a different hashlock is refused, with both values in the message
  const other = hex(sha256(Buffer.from('another secret')));
  await assert.rejects(() => live.lock({ client: c }, { ...lockArgs, hashlock: other, swap: bobFile }), (e) => /--hashlock disagrees with the swap file/.test(e.message) && e.message.includes(other) && e.message.includes(HASHLOCK));
  // a file for another hashlock is refused through the flag-less path too (file's hashlock is what gets locked, so the address differs from the expected one)
  const otherFile = writeSwap('bob-other', { hashlock: other });
  const lockedOther = await live.lock({ client: c }, { ...noHash, swap: otherFile });
  assert.equal(lockedOther.hashlock, other);
  assert.notEqual(lockedOther.address, HTLC_ADDR);
  // Alice's file cannot be used to lock; neither can a file whose swap is over
  await assert.rejects(() => live.lock({ client: c }, { ...lockArgs, swap: writeSwap('alice-lock', { role: 'alice' }) }), /lock is bob's command but the swap file is alice's/);
  for (const phase of ['refunded', 'aborted']) {
    await assert.rejects(() => live.lock({ client: c }, { ...lockArgs, swap: writeSwap(`bob-${phase}`, { phase: { role: 'bob', phase } }) }), new RegExp(`finished phase "${phase}"`));
  }
  assert.deepEqual(c.state.broadcasts, []);
});

test('swap file: claim needs Alice\'s file and the script\'s hashlock; the sealed secret is never read or printed; refund works after an abort', async () => {
  const f = fundedChain();
  const aliceFile = writeSwap('alice-ok', { role: 'alice' });
  const r = await live.claim({ client: f.c }, claimAt(f, { swap: aliceFile }));
  assert.equal(r.swap.role, 'alice');
  assert.ok(!JSON.stringify(r).includes(SEAL_SENTINEL), 'the file\'s secret blob is not touched');
  assert.deepEqual(f.c.state.broadcasts, []);
  // role
  await assert.rejects(() => live.claim({ client: f.c }, claimAt(f, { swap: writeSwap('bob-claim') })), /claim is alice's command but the swap file is bob's/);
  // script bound to another hashlock than the file's
  await assert.rejects(() => live.claim({ client: f.c }, claimAt(f, { swap: writeSwap('alice-other', { role: 'alice', hashlock: 'ee'.repeat(32) }) })), /script's hashlock .* is not the swap file's/);
  // finished swap (Alice's NOID refunded / secret lost): no new claim
  for (const phase of ['refunded', 'lost', 'aborted']) {
    await assert.rejects(() => live.claim({ client: f.c }, claimAt(f, { swap: writeSwap(`alice-${phase}`, { role: 'alice', phase: { role: 'alice', phase } }) })), new RegExp(`finished phase "${phase}"`));
  }
  // refund is exactly what a finished Bob needs: allowed under an aborted file
  f.c.state.tip = LOCKTIME;
  const bobAborted = writeSwap('bob-aborted2', { phase: { role: 'bob', phase: 'aborted' } });
  const rf = await live.refund({ client: f.c }, refundAt(f, { swap: bobAborted }));
  assert.equal(rf.swap.phase, 'aborted');
  await assert.rejects(() => live.refund({ client: f.c }, refundAt(f, { swap: aliceFile })), /refund is bob's command but the swap file is alice's/);
  // watch / status take either role, and check the hashlock
  const w = await live.status({ client: f.c }, { lock: `${f.txid}:0`, ...scriptArgs, swap: aliceFile });
  assert.equal(w.swap.role, 'alice');
  await assert.rejects(() => live.status({ client: f.c }, { lock: `${f.txid}:0`, ...scriptArgs, swap: writeSwap('bob-other2', { hashlock: 'ee'.repeat(32) }) }), /script's hashlock .* is not the swap file's/);
});

test('swap file: unreadable, foreign or inconsistent files are refused', async () => {
  const c = mockClient();
  const bad = (raw, re, name) => assert.rejects(() => live.lock({ client: c }, { ...lockArgs, swap: writeSwap(name, { raw }) }), re);
  await assert.rejects(() => live.lock({ client: c }, { ...lockArgs, swap: path.join(tmp, 'missing.swap.json') }), /swap file not found/);
  await bad('not json', /not valid JSON/, 'bad1');
  await bad('{}', /is it a swap-cli swap file/, 'bad2');
  await bad(JSON.stringify({ version: 2, role: 'bob', public: { hashlock: '0x' + HASHLOCK }, phase: { role: 'bob', phase: 'received' } }), /file version 2/, 'bad3');
  await bad(JSON.stringify({ version: 1, role: 'carol', public: { hashlock: '0x' + HASHLOCK }, phase: { role: 'bob', phase: 'received' } }), /role "carol"/, 'bad4');
  await bad(JSON.stringify({ version: 1, role: 'bob', public: { hashlock: '0x' + HASHLOCK }, phase: { role: 'alice', phase: 'created' } }), /phase belongs to alice but the file's role is bob/, 'bad5');
  await bad(JSON.stringify({ version: 1, role: 'bob', public: { hashlock: '0x1234' }, phase: { role: 'bob', phase: 'received' } }), /swap file hashlock/, 'bad6');
  const sw = live.readSwapFile(writeSwap('ok-read2', { params: { profile: 'sepolia' } }));
  assert.deepEqual(Object.keys(sw).sort(), ['file', 'hasBtcTerms', 'hashlock', 'isEthPair', 'phase', 'profile', 'role']);
  assert.equal(sw.profile, 'sepolia');
  assert.equal(sw.hasBtcTerms, false);
});

test('parseArgs: the new flags', () => {
  const pa = (argv) => {
    const r = live.parseArgs(argv);
    assert.equal(Object.getPrototypeOf(r.args), null);
    return { ...r.args };
  };
  assert.deepEqual(
    pa(['claim', '--replace', '--fee-rate', '9', '--max-fee-rate', '250', '--require-dual', '--swap', 's.json', '--lock', 'a:0', '--min-confirmations', '2']),
    { replace: true, feeRate: '9', maxFeeRate: '250', requireDual: true, swap: 's.json', lock: 'a:0', minConfirmations: '2' }
  );
  assert.deepEqual(pa(['refund', '--replace', '--max-fee-rate', '500']), { replace: true, maxFeeRate: '500' });
  assert.deepEqual(pa(['watch', '--lock', 'a:0', '--print-secret', '--swap', 's', '--require-dual']), { lock: 'a:0', printSecret: true, swap: 's', requireDual: true });
  assert.deepEqual(pa(['status', '--print-secret', '--require-dual']), { printSecret: true, requireDual: true });
  assert.deepEqual(
    pa(['lock', '--swap', 's', '--replace', '--txid', 'aa'.repeat(32), '--max-fee-rate', '200', '--lock-record', 'rec.json', '--allow-small-lock', '--require-dual']),
    { swap: 's', replace: true, txid: 'aa'.repeat(32), maxFeeRate: '200', lockRecord: 'rec.json', allowSmallLock: true, requireDual: true }
  );
  assert.deepEqual(
    pa(['sweep', '--key', 'k.wif', '--to', 'tb1qx', '--fee-rate', '5', '--max-fee-rate', '300', '--require-dual', '--send']),
    { key: 'k.wif', to: 'tb1qx', feeRate: '5', maxFeeRate: '300', requireDual: true, send: true }
  );
  assert.deepEqual(pa(['broadcast', '--hex-stdin', '--send']), { hexStdin: true, send: true });
  assert.deepEqual(pa(['broadcast', '--hex-file', 'f']), { hexFile: 'f' });
  assert.throws(() => live.parseArgs(['claim', '--print-secret']), /unknown flag --print-secret/);
  assert.throws(() => live.parseArgs(['tip', '--swap', 's']), /unknown flag/);
});

// ================================================================ v0.5.0 security audit regression tests

const esplora = require('../src/esplora');

test('security fix 1 & 2: fail-closed fee floor and configurable --max-fee-rate ceiling (1..2000)', async () => {
  // Real esplora client returning {} fails closed on lock, claim, refund, sweep
  const f = fundedChain();
  const TIP_HASH = '00000003e827a9cd211d6533ced403dbb11761aadd7f062a4746d4ebddced0f5';
  const NOW_FEE = 1796126000;
  const emptyFeeClient = esplora.createClient({
    base: 'https://primary.example/signet/api',
    fallback: null,
    fetch: async (url) => {
      if (url.endsWith('/block-height/0')) return { ok: true, status: 200, text: async () => esplora.SIGNET_GENESIS };
      if (url.endsWith('/blocks/tip/height')) return { ok: true, status: 200, text: async () => String(TIP) };
      if (url.endsWith('/blocks/tip/hash')) return { ok: true, status: 200, text: async () => TIP_HASH };
      if (url.endsWith(`/block/${TIP_HASH}`)) return { ok: true, status: 200, text: async () => JSON.stringify({ id: TIP_HASH, height: TIP, timestamp: NOW_FEE - 60 }) };
      if (url.endsWith('/fee-estimates')) return { ok: true, status: 200, text: async () => '{}' };
      if (url.endsWith(`/address/${BOB_ADDR}/utxo`)) return { ok: true, status: 200, text: async () => JSON.stringify(BOB_UTXOS.map((u) => ({ txid: u.txid, vout: u.vout, value: u.value, status: { confirmed: true, block_height: u.blockHeight } }))) };
      if (url.endsWith(`/address/${HTLC_ADDR}/utxo`)) return { ok: true, status: 200, text: async () => '[]' };
      if (url.endsWith(`/tx/${f.txid}`)) return { ok: true, status: 200, text: async () => JSON.stringify(f.c.state.txs[f.txid]) };
      if (url.endsWith(`/tx/${f.txid}/hex`)) return { ok: true, status: 200, text: async () => f.fundingHex };
      if (url.endsWith(`/tx/${f.txid}/outspend/0`)) return { ok: true, status: 200, text: async () => JSON.stringify({ spent: false }) };
      return { ok: false, status: 404, text: async () => 'not found' };
    },
  });
  await assert.rejects(() => live.claim({ client: emptyFeeClient, nowSecs: NOW_FEE }, claimAt(f)), /cannot read the explorer's fee estimate/);
  await assert.rejects(() => live.lock({ client: emptyFeeClient, nowSecs: NOW_FEE }, lockArgs), /cannot read the explorer's fee estimate/);
  await assert.rejects(() => live.sweep({ client: emptyFeeClient, nowSecs: NOW_FEE }, { key: BOB_KEY, to: ALICE_DEST }), /cannot read the explorer's fee estimate/);

  // Invalid --max-fee-rate values are rejected
  for (const bad of ['0', '-1', '1.5', '2001', 'abc']) {
    await assert.rejects(() => live.claim({ client: f.c }, claimAt(f, { maxFeeRate: bad })), /--max-fee-rate/);
    await assert.rejects(() => live.lock({ client: mockClient() }, { ...lockArgs, maxFeeRate: bad }), /--max-fee-rate/);
    await assert.rejects(() => live.sweep({ client: mockClient() }, { key: BOB_KEY, to: ALICE_DEST, maxFeeRate: bad }), /--max-fee-rate/);
  }

  // Congestion fee (120 sat/vB) works when --max-fee-rate 200 is given; default 50 caps/refuses 51
  const cong = fundedChain();
  cong.c.state.fee = 120;
  const cappedDefault = await live.claim({ client: cong.c }, claimAt(cong));
  assert.equal(cappedDefault.feeRate, 50, 'default ceiling remains 50 sat/vB');
  assert.equal(cappedDefault.maxFeeRate, 50);
  const highClaim = await live.claim({ client: cong.c }, claimAt(cong, { maxFeeRate: '200' }));
  assert.equal(highClaim.feeRate, 120);
  assert.equal(highClaim.maxFeeRate, 200);
  // --replace can now climb above 50 sat/vB when --max-fee-rate is raised
  const rbf = fundedChain();
  rbf.c.state.fee = 10;
  pendingClaim(rbf, { rate: 50 });
  await assert.rejects(() => live.claim({ client: rbf.c }, claimAt(rbf, { replace: true })), /up to the 50 sat\/vB cap/);
  const bumped = await live.claim({ client: rbf.c }, claimAt(rbf, { replace: true, maxFeeRate: '200' }));
  assert.ok(bumped.feeRate >= 51);
  assert.equal(bumped.maxFeeRate, 200);
  assert.ok(bumped.fee > 50 * bumped.vsize);
});

test('security fix 3: fetchHtlcUtxo verifies raw funding tx hex (txid, vout, value, scriptPubKey) and rejects tampered JSON', async () => {
  // Tampered JSON value disagrees with verified raw tx -> refused
  const f1 = fundedChain();
  f1.c.state.txs[f1.txid].vout[0].value = 999999;
  await assert.rejects(() => live.status({ client: f1.c }, { txid: f1.txid, vout: '0', ...scriptArgs }), /disagrees with verified raw tx value/);
  await assert.rejects(() => live.claim({ client: f1.c }, claimAt(f1)), /disagrees with verified raw tx value/);

  // Tampered JSON scriptpubkey disagrees with verified raw tx -> refused
  const f2 = fundedChain();
  f2.c.state.txs[f2.txid].vout[0].scriptpubkey = '0020' + '00'.repeat(32);
  await assert.rejects(() => live.claim({ client: f2.c }, claimAt(f2)), /disagrees with verified raw tx/);

  // Explorer returns raw hex belonging to a different txid -> refused
  const f3 = fundedChain();
  const otherFunding = fund.buildFundingTx({ keyPair: H.bob, utxos: BOB_UTXOS, witnessScript: RS, amount: 90000, feeRate: 2, network: 'signet' });
  f3.c.state.hexes[f3.txid] = otherFunding.hex;
  await assert.rejects(() => live.claim({ client: f3.c }, claimAt(f3)), /does not match requested/);

  // Explorer omits raw tx hex (metadata only) -> refused (never trust unsigned JSON)
  const f4 = fundedChain();
  delete f4.c.state.hexes[f4.txid];
  await assert.rejects(() => live.claim({ client: f4.c }, claimAt(f4)), /without raw tx hex/);

  // Out-of-bounds vout -> refused
  const f5 = fundedChain();
  await assert.rejects(() => live.status({ client: f5.c }, { txid: f5.txid, vout: '9', ...scriptArgs }), /has no output 9/);
});

test('security fix 5: dual-explorer F5 corroboration in live.js (tip skew, staleness, min confirmations, dual outspend, --require-dual)', async () => {
  const PRIMARY = 'https://mempool.space/signet/api';
  const FALLBACK = 'https://blockstream.info/signet/api';
  const NOW = 1796126000;
  const BLOCK_A = '00000003e827a9cd211d6533ced403dbb11761aadd7f062a4746d4ebddced0a1';
  const BLOCK_B = '00000003e827a9cd211d6533ced403dbb11761aadd7f062a4746d4ebddced0b2';
  const funding = fund.buildFundingTx({ keyPair: H.bob, utxos: BOB_UTXOS, witnessScript: RS, amount: 100000, feeRate: 2, network: 'signet' });
  const ftx = bitcoin.Transaction.fromHex(funding.hex);
  const ftxid = funding.txid;
  const claimTx = htlc.buildClaimTx({ redeemScript: RS, utxo: { txid: ftxid, vout: 0, value: 100000 }, destination: ALICE_DEST, network: 'signet', preimage: SECRET, keyPair: H.alice, feeRate: 3 });

  function makeDualClient(hostA, hostB) {
    return esplora.createClient({
      base: PRIMARY,
      fallback: FALLBACK,
      fetch: async (url) => {
        const isA = url.startsWith(PRIMARY);
        const h = isA ? hostA : hostB;
        const p = url.slice((isA ? PRIMARY : FALLBACK).length);
        if (p === '/block-height/0') return { ok: true, status: 200, text: async () => h.genesis || esplora.SIGNET_GENESIS };
        if (p === '/blocks/tip/height') return { ok: true, status: 200, text: async () => String(h.tip) };
        if (p === '/blocks/tip/hash') return { ok: true, status: 200, text: async () => h.tipHash };
        if (p === `/block/${h.tipHash}`) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                id: h.tipHash,
                height: h.tip,
                timestamp: h.tipTime,
                ...(h.prevHash ? { previousblockhash: h.prevHash } : {}),
              }),
          };
        }
        if (p === '/fee-estimates') return { ok: true, status: 200, text: async () => JSON.stringify(h.fees || { 2: 3 }) };
        if (p === `/tx/${ftxid}`) {
          if (h.hideFunding) return { ok: false, status: 404, text: async () => 'not found' };
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                txid: ftxid,
                vout: ftx.outs.map((o) => ({ value: Number(o.value), scriptpubkey: hex(o.script) })),
                status: h.fundingConfirmed === false ? { confirmed: false } : { confirmed: true, block_height: h.fundingHeight },
              }),
          };
        }
        if (p === `/tx/${ftxid}/hex`) {
          if (h.hideFunding) return { ok: false, status: 404, text: async () => 'not found' };
          return { ok: true, status: 200, text: async () => h.fundingHex || funding.hex };
        }
        if (p === `/tx/${ftxid}/outspend/0`) {
          return { ok: true, status: 200, text: async () => JSON.stringify(h.outspend || { spent: false }) };
        }
        if (p === `/tx/${claimTx.txid}/hex` && h.hasClaimHex) {
          return { ok: true, status: 200, text: async () => claimTx.hex };
        }
        return { ok: false, status: 404, text: async () => 'not found' };
      },
    });
  }

  // 1) Conservative minimum confirmation depth: same canonical block TIP-2 -> Host A at TIP sees 3 confs, Host B at TIP-1 sees 2 confs -> Alice refuses (< 3)
  const cLowConf = makeDualClient(
    { tip: TIP, tipHash: BLOCK_A, prevHash: BLOCK_B, tipTime: NOW - 60, fundingHeight: TIP - 2 }, // 3 confs
    { tip: TIP - 1, tipHash: BLOCK_B, tipTime: NOW - 120, fundingHeight: TIP - 2 } // 2 confs (skew 1, canonical chain)
  );
  await assert.rejects(() => live.claim({ client: cLowConf, nowSecs: NOW }, { ...claimArgs, txid: ftxid, vout: '0' }), /2 confirmation\(s\).*wants 3/);

  // 2) Conservative cutoff: Host A at LOCKTIME-6, Host B at LOCKTIME-5 (skew 1, canonical chain) -> plain claim refuses
  const cCutoff = makeDualClient(
    { tip: LOCKTIME - 6, tipHash: BLOCK_A, tipTime: NOW - 60, fundingHeight: TIP - 3 },
    { tip: LOCKTIME - 5, tipHash: BLOCK_B, prevHash: BLOCK_A, tipTime: NOW - 30, fundingHeight: TIP - 3 }
  );
  await assert.rejects(() => live.claim({ client: cCutoff, nowSecs: NOW }, { ...claimArgs, txid: ftxid, vout: '0' }), /past the claim cutoff/);

  // 3) Tip skew > 1 -> refused
  const cSkew = makeDualClient(
    { tip: TIP, tipHash: BLOCK_A, tipTime: NOW - 60, fundingHeight: TIP - 3 },
    { tip: TIP - 3, tipHash: BLOCK_B, tipTime: NOW - 60, fundingHeight: TIP - 3 }
  );
  await assert.rejects(() => live.status({ client: cSkew, nowSecs: NOW }, { txid: ftxid, vout: '0', ...scriptArgs }), /tip height disagreement/);

  // 4) Stale tip header timestamp (> 7200s) -> refused (F5)
  const cStale = makeDualClient(
    { tip: TIP, tipHash: BLOCK_A, tipTime: NOW - 60, fundingHeight: TIP - 3 },
    { tip: TIP, tipHash: BLOCK_A, tipTime: NOW - 9000, fundingHeight: TIP - 3 }
  );
  await assert.rejects(() => live.status({ client: cStale, nowSecs: NOW }, { txid: ftxid, vout: '0', ...scriptArgs }), /is stale/);

  // 5) Dual outspend: Host A (lagging/lying) reports unspent, Host B sees unconfirmed claim -> Bob's watch/status extracts preimage immediately!
  const cHide = makeDualClient(
    { tip: TIP, tipHash: BLOCK_A, tipTime: NOW - 60, fundingHeight: TIP - 3, outspend: { spent: false } },
    {
      tip: TIP,
      tipHash: BLOCK_A,
      tipTime: NOW - 60,
      fundingHeight: TIP - 3,
      outspend: { spent: true, txid: claimTx.txid, vin: 0, status: { confirmed: false } },
      hasClaimHex: true,
    }
  );
  const w = await live.watch({ client: cHide, nowSecs: NOW, sleep: async () => {}, log: () => {} }, { lock: `${ftxid}:0`, printSecret: true, ...scriptArgs });
  assert.equal(w.watch.stoppedBecause, 'spent');
  assert.equal(w.spend.branch, 'claim');
  assert.equal(w.preimageFound, true);
  assert.equal(w.preimage, '0x' + hex(SECRET));

  // 6) --require-dual refuses when only 1 host is configured, succeeds when 2 distinct signet hosts verify
  const single = mockClient();
  await assert.rejects(() => live.tip({ client: single }, { requireDual: true }), /--require-dual.*only 0 verified|--require-dual.*only 1 verified/);
  const cDualOk = makeDualClient(
    { tip: TIP, tipHash: BLOCK_A, tipTime: NOW - 60, fundingHeight: TIP - 3 },
    { tip: TIP, tipHash: BLOCK_A, tipTime: NOW - 60, fundingHeight: TIP - 3 }
  );
  const tipDual = await live.tip({ client: cDualOk, nowSecs: NOW }, { requireDual: true });
  assert.equal(tipDual.dualVerified, true);
  assert.equal(tipDual.headerTimeChecked, true);
  assert.equal(tipDual.tipHeight, TIP);
});

test('security fix 6: refund at tip >= T_b does NOT deadlock on an unconfirmed conflicting claim; builds competing RBF refund and surfaces preimage hash', async () => {
  // Unconfirmed claim at 5 sat/vB in mempool when tip reaches T_b
  const f = fundedChain();
  const cClaim = pendingClaim(f, { rate: 5 });
  const claimTx = bitcoin.Transaction.fromHex(cClaim.hex);
  const claimFee = UTXO_VALUE - Number(claimTx.outs[0].value);
  const claimRate = claimFee / claimTx.virtualSize();

  // Before T_b: still refuses as too early
  f.c.state.tip = LOCKTIME - 1;
  await assert.rejects(() => live.refund({ client: f.c }, refundAt(f)), /too early/);

  // At T_b: plain refund builds a competing RBF refund beating the conflicting claim!
  f.c.state.tip = LOCKTIME;
  f.c.state.fee = 3;
  const r = await live.refund({ client: f.c }, refundAt(f));
  assert.equal(r.branch, 'refund');
  assert.equal(r.dryRun, true);
  assert.equal(r.replace, false);
  assert.ok(r.warnings.some((w) => w.includes('conflicting unconfirmed claim in mempool; built competing RBF refund')));
  assert.equal(r.preimageFound, true);
  assert.equal(r.preimageHash, '0x' + HASHLOCK);
  assert.equal(r.preimageMatchesHashlock, true);
  assert.ok(!JSON.stringify(r).includes(hex(SECRET)), 'raw secret is never leaked in refund output');
  assert.equal(r.bip125.replaces, cClaim.id);
  assert.equal(r.bip125.conflictingBranch, 'claim');
  assert.ok(r.fee >= claimFee + Math.ceil(r.vsize * 1), `competing refund fee ${r.fee} must beat claim fee ${claimFee} + vsize ${r.vsize}`);
  assert.ok(r.fee / r.vsize >= claimRate + 1, `competing refund rate ${(r.fee / r.vsize).toFixed(2)} must beat claim rate ${claimRate.toFixed(2)} + 1`);
  assert.equal(r.conflictingSpend.txid, cClaim.id);
  assert.equal(r.conflictingSpend.branch, 'claim');

  // Explicit --fee-rate too low to beat the conflicting claim refuses and names the working minimum
  const lowErr = await live.refund({ client: f.c }, refundAt(f, { feeRate: '5' })).catch((e) => e);
  assert.ok(lowErr instanceof live.UserError);
  assert.match(lowErr.message, /competing refund:.*use at least --fee-rate (\d+)/s);
  const needed = Number(/use at least --fee-rate (\d+)/.exec(lowErr.message)[1]);
  const okExplicit = await live.refund({ client: f.c }, refundAt(f, { feeRate: String(needed), send: true }));
  assert.equal(okExplicit.sent, true);
  assert.deepEqual(f.c.state.broadcasts, [okExplicit.hex]);

  // Conflicting claim at 50 sat/vB can be outbid using --max-fee-rate 200
  const hi = fundedChain();
  hi.c.state.tip = LOCKTIME;
  hi.c.state.fee = 3;
  pendingClaim(hi, { rate: 50 });
  await assert.rejects(() => live.refund({ client: hi.c }, refundAt(hi)), /up to the 50 sat\/vB cap/);
  const hiRefund = await live.refund({ client: hi.c }, refundAt(hi, { maxFeeRate: '200' }));
  assert.ok(hiRefund.feeRate > 50);
  assert.equal(hiRefund.preimageFound, true);

  // Conflicting claim that does NOT signal opt-in RBF still builds competing refund with full-RBF warning
  const noRbf = fundedChain();
  noRbf.c.state.tip = LOCKTIME;
  pendingClaim(noRbf, { rate: 4, sequence: 0xffffffff });
  const fullRbf = await live.refund({ client: noRbf.c }, refundAt(noRbf));
  assert.ok(fullRbf.warnings.some((w) => /full-RBF/.test(w)));
  assert.ok(fullRbf.warnings.some((w) => w.includes('conflicting unconfirmed claim in mempool; built competing RBF refund')));

  // Bob's OWN unconfirmed refund in mempool still points to --replace (does not treat it as an opposite-branch claim)
  const own = fundedChain();
  own.c.state.tip = LOCKTIME;
  pendingRefund(own);
  await assert.rejects(() => live.refund({ client: own.c }, refundAt(own)), /if that is your own refund, raise its fee with --replace/);
});

test('security fix 7: lock enforces economic minimum lock floor above 330-sat dust unless --allow-small-lock', async () => {
  const c = mockClient({ fee: 3 }); // minEconomicLockSats(3) = 155 * 3 + 330 = 795
  await assert.rejects(
    () => live.lock({ client: c }, { ...lockArgs, amountSats: '500' }),
    /below the economic minimum lock of 795 sats/
  );
  // Exactly at the floor succeeds
  const atFloor = await live.lock({ client: c }, { ...lockArgs, amountSats: '795' });
  assert.equal(atFloor.amountSats, 795);
  assert.equal(atFloor.minEconomicLockSats, 795);
  assert.deepEqual(atFloor.warnings, []);
  // Below floor with --allow-small-lock succeeds with a warning (still >= 330 dust)
  const smallOk = await live.lock({ client: c }, { ...lockArgs, amountSats: '500', allowSmallLock: true });
  assert.equal(smallOk.amountSats, 500);
  assert.match(smallOk.warnings.join(' '), /--allow-small-lock overridden/);
  // Higher live fee rate raises the floor proportionally
  const cHigh = mockClient({ fee: 10 }); // 155 * 10 + 330 = 1880
  await assert.rejects(
    () => live.lock({ client: cHigh }, { ...lockArgs, amountSats: '1500' }),
    /below the economic minimum lock of 1880 sats/
  );
});

test('security fix 8a & 8b: BIP-173 uppercase Bech32 normalization/mixed-case refusal & key hygiene (atomic 0600 keygen, loadKey perm check)', async () => {
  // BIP-173: all-uppercase TB1Q and TB1P accepted and normalized to lowercase
  assert.equal(live.assertSignetAddress('x', ALICE_DEST.toUpperCase()), ALICE_DEST);
  const taproot = 'tb1plrhsgjsez32l07vx0zeda42jxu2dlhfmrdqhyqnmdk7glyq4rr5qlczj2a';
  assert.equal(live.assertSignetAddress('x', taproot.toUpperCase()), taproot);
  // Mixed case rejected per BIP-173
  assert.throws(() => live.assertSignetAddress('x', 'Tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'), /mixes upper and lower case.*BIP-173/);
  assert.throws(() => live.assertSignetAddress('x', 'TB1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'), /BIP-173/);
  assert.throws(() => live.assertSignetAddress('x', 'tb1QW508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'), /BIP-173/);

  // keygen creates atomic 0600 file with no leftover temp files
  const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'noid-btc-kg-'));
  const keyOut = path.join(keyDir, 'fresh.key');
  const kg = await live.keygen({}, { out: keyOut });
  assert.equal(kg.keyFile, keyOut);
  assert.deepEqual(fs.readdirSync(keyDir), ['fresh.key'], 'no leftover temp files after atomic rename');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(keyOut).mode & 0o777, 0o600, 'keygen writes strict 0600 mode');

    // loadKey refuses group/world-readable WIF files with a chmod 600 hint
    for (const badMode of [0o644, 0o640, 0o604]) {
      const f = path.join(keyDir, `bad-${badMode.toString(8)}.key`);
      fs.writeFileSync(f, H.bob.toWIF() + '\n');
      fs.chmodSync(f, badMode);
      assert.throws(() => live.loadKey(f), /insecure permissions.*chmod 600/);
    }
    // 0600 and 0400 are accepted
    const ro = path.join(keyDir, 'ro.key');
    fs.writeFileSync(ro, H.bob.toWIF() + '\n', { mode: 0o400 });
    fs.chmodSync(ro, 0o400);
    assert.equal(hex(live.loadKey(ro).publicKey), H.BOB_PUB_HEX);
  }
});

test('security fix 8c: double-lock guard (--lock-record, auto ${swap}.lock-sent, and existing HTLC UTXO check)', async () => {
  // 1) Explicit --lock-record FILE prevents second lock
  const c1 = mockClient();
  const rec = path.join(tmp, 'explicit.lock-sent');
  const sent = await live.lock({ client: c1 }, { ...lockArgs, lockRecord: rec, send: true });
  assert.equal(sent.sent, true);
  assert.equal(sent.lockRecord, rec);
  assert.ok(fs.existsSync(rec));
  if (process.platform !== 'win32') assert.equal(fs.statSync(rec).mode & 0o777, 0o600);
  const recJson = JSON.parse(fs.readFileSync(rec, 'utf8'));
  assert.equal(recJson.status, 'sent');
  assert.equal(recJson.txid, sent.txid);
  await assert.rejects(() => live.lock({ client: c1 }, { ...lockArgs, lockRecord: rec }), /refusing double-lock: lock record already exists/);
  await assert.rejects(() => live.lock({ client: c1 }, { ...lockArgs, lockRecord: rec, send: true }), /refusing double-lock: lock record already exists/);
  assert.equal(c1.state.broadcasts.length, 1);

  // 2) Auto ${swapFile}.lock-sent when --swap is passed
  const c2 = mockClient();
  const bobSwap = writeSwap('bob-double-lock');
  const autoRec = `${bobSwap}.lock-sent`;
  const sent2 = await live.lock({ client: c2 }, { ...lockArgs, swap: bobSwap, send: true });
  assert.equal(sent2.lockRecord, autoRec);
  assert.ok(fs.existsSync(autoRec));
  await assert.rejects(() => live.lock({ client: c2 }, { ...lockArgs, swap: bobSwap, send: true }), /refusing double-lock: lock record already exists/);
  assert.equal(c2.state.broadcasts.length, 1);

  // 3) Explorer already shows an unspent UTXO at HTLC address -> refuses double-lock
  const c3 = mockClient({
    utxos: {
      [BOB_ADDR]: BOB_UTXOS,
      [HTLC_ADDR]: [{ txid: 'cc'.repeat(32), vout: 0, value: 100000, confirmed: true, blockHeight: TIP - 1 }],
    },
  });
  await assert.rejects(() => live.lock({ client: c3 }, lockArgs), /refusing double-lock: HTLC address .* already holds/);
});

test('security fix 8d: lock --replace RBF-bumps an unconfirmed funding tx (change, dust fold, extra UTXO, refusals)', async () => {
  // 1) Normal bump from 2 -> raised BIP-125 rate using Bob's change output
  const c = mockClient({ fee: 2 });
  const initial = await live.lock({ client: c }, { ...lockArgs, feeRate: '2', send: true });
  mine(c, initial.hex, { confirmed: false });
  const rep = await live.lock({ client: c }, { ...lockArgs, replace: true, txid: initial.txid });
  assert.equal(rep.replace, true);
  assert.equal(rep.dryRun, true);
  assert.notEqual(rep.txid, initial.txid);
  assert.equal(rep.amountSats, 100000);
  assert.equal(rep.bip125.replaces, initial.txid);
  assert.equal(rep.bip125.oldFee, initial.fee);
  assert.ok(rep.fee >= initial.fee + Math.ceil(rep.vsize * 1));
  assert.ok(rep.fee / rep.vsize >= initial.fee / initial.vsize + 1);
  assert.equal(rep.changeSats, 150000 - 100000 - rep.fee);
  assert.ok(fund.checkFundingTx(rep.hex, { pubkey: H.bob.publicKey, inputValues: rep.inputs.map((i) => i.value) }).ok);
  const rtx = bitcoin.Transaction.fromHex(rep.hex);
  assert.equal(hex(rtx.outs[0].script), hex(htlc.p2wshScriptPubKey(RS)));
  assert.equal(Number(rtx.outs[0].value), 100000);

  // Explicit --fee-rate too low names working minimum; passing that minimum works and updates lockRecord on --send
  const rec = path.join(tmp, 'replace-lock.lock-sent');
  writeKeyFile(rec, JSON.stringify({ status: 'sent', txid: initial.txid, hashlock: HASHLOCK }) + '\n');
  const low = await live.lock({ client: c }, { ...lockArgs, replace: true, txid: initial.txid, feeRate: '2', lockRecord: rec }).catch((e) => e);
  assert.match(low.message, /use at least --fee-rate (\d+)/);
  const minRate = Number(/use at least --fee-rate (\d+)/.exec(low.message)[1]);
  const sentRep = await live.lock({ client: c }, { ...lockArgs, replace: true, txid: initial.txid, feeRate: String(minRate), lockRecord: rec, send: true });
  assert.equal(sentRep.sent, true);
  assert.equal(JSON.parse(fs.readFileSync(rec, 'utf8')).txid, sentRep.txid);

  // 2) Pending funding tx with NO change output pulls in an extra confirmed UTXO to pay higher fee
  const noChangeUtxos = [
    { txid: '11'.repeat(32), vout: 0, value: 100400, confirmed: true, blockHeight: TIP - 5 },
    { txid: '22'.repeat(32), vout: 0, value: 25000, confirmed: true, blockHeight: TIP - 4 },
  ];
  const c2 = mockClient({ utxos: { [BOB_ADDR]: noChangeUtxos }, fee: 2 });
  const tightFund = fund.buildFundingTx({ keyPair: H.bob, utxos: [noChangeUtxos[0]], witnessScript: RS, amount: 100000, feeRate: 2, network: 'signet' });
  assert.equal(tightFund.change, 0, 'initial funding tx has no change output');
  mine(c2, tightFund.hex, { confirmed: false });
  const repExtra = await live.lock({ client: c2 }, { ...lockArgs, replace: true, txid: tightFund.txid, feeRate: '10' });
  assert.equal(repExtra.inputs.length, 2, 'pulled in extra confirmed UTXO');
  assert.equal(repExtra.amountSats, 100000);
  assert.ok(fund.checkFundingTx(repExtra.hex, { pubkey: H.bob.publicKey, inputValues: repExtra.inputs.map((i) => i.value) }).ok);

  // 3) Refusals: already confirmed, wrong amount, wrong script, already spent
  const cConf = mockClient();
  mine(cConf, initial.hex, { confirmed: true, height: TIP - 1 });
  await assert.rejects(() => live.lock({ client: cConf }, { ...lockArgs, replace: true, txid: initial.txid }), /already confirmed/);
  await assert.rejects(() => live.lock({ client: c }, { ...lockArgs, replace: true, txid: initial.txid, amountSats: '99999' }), /disagrees with pending funding tx HTLC output/);
  c.state.outspends[`${initial.txid}:0`] = { spent: true, txid: 'dd'.repeat(32), vin: 0, confirmed: false, blockHeight: null };
  await assert.rejects(() => live.lock({ client: c }, { ...lockArgs, replace: true, txid: initial.txid }), /already spent/);
});

test('security fix 8e: sweep drains all confirmed P2WPKH UTXOs with fee floor, dust refusal, and dry-run default', async () => {
  const mixedUtxos = [
    { txid: '11'.repeat(32), vout: 0, value: 40000, confirmed: true, blockHeight: TIP - 5 },
    { txid: '22'.repeat(32), vout: 1, value: 30000, confirmed: true, blockHeight: TIP - 2 },
    { txid: '33'.repeat(32), vout: 0, value: 50000, confirmed: false, blockHeight: null }, // unconfirmed -> skipped
  ];
  const c = mockClient({ utxos: { [BOB_ADDR]: mixedUtxos }, fee: 5 });
  // Dry run with --key and uppercase BIP-173 --to
  const dry = await live.sweep({ client: c }, { key: BOB_KEY, to: ALICE_DEST.toUpperCase() });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.sent, false);
  assert.equal(dry.from, BOB_ADDR);
  assert.equal(dry.to, ALICE_DEST);
  assert.equal(dry.inputCount, 2);
  assert.equal(dry.unconfirmedSkipped, 1);
  assert.equal(dry.inputSats, 70000);
  assert.equal(dry.outputSats + dry.fee, 70000);
  assert.equal(dry.feeRate, 5);
  assert.deepEqual(c.state.broadcasts, []);
  assert.ok(fund.checkFundingTx(dry.hex, { pubkey: H.bob.publicKey, inputValues: dry.inputs.map((i) => i.value) }).ok);

  // --send broadcasts once; --key-file also accepted
  const sent = await live.sweep({ client: c }, { keyFile: BOB_KEY, to: ALICE_DEST, send: true });
  assert.equal(sent.sent, true);
  assert.deepEqual(c.state.broadcasts, [dry.hex]);

  // Hard fee floor enforced
  await assert.rejects(() => live.sweep({ client: c }, { key: BOB_KEY, to: ALICE_DEST, feeRate: '4' }), /below the explorer's estimate of 5/);
  // Supports --max-fee-rate during congestion
  c.state.fee = 100;
  const hi = await live.sweep({ client: c }, { key: BOB_KEY, to: ALICE_DEST, maxFeeRate: '200' });
  assert.equal(hi.feeRate, 100);
  assert.equal(hi.maxFeeRate, 200);

  // Refusals: dust payout, no confirmed UTXOs, mainnet destination, conflicting --key vs --key-file
  const dustClient = mockClient({ utxos: { [BOB_ADDR]: [{ txid: '44'.repeat(32), vout: 0, value: 400, confirmed: true, blockHeight: TIP - 1 }] }, fee: 3 });
  await assert.rejects(() => live.sweep({ client: dustClient }, { key: BOB_KEY, to: ALICE_DEST }), /below the dust threshold/);
  const noConf = mockClient({ utxos: { [BOB_ADDR]: [{ txid: '55'.repeat(32), vout: 0, value: 10000, confirmed: false, blockHeight: null }] }, fee: 3 });
  await assert.rejects(() => live.sweep({ client: noConf }, { key: BOB_KEY, to: ALICE_DEST }), /no confirmed utxos/);
  await assert.rejects(() => live.sweep({ client: c }, { key: BOB_KEY, to: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4' }), /MAINNET/);
  await assert.rejects(() => live.sweep({ client: c }, { key: BOB_KEY, keyFile: ALICE_KEY, to: ALICE_DEST }), /--key disagrees with --key-file/);
});

test('security edge cases: lock-record 4xx vs 5xx crash safety, sub-dust --allow-small-lock refusal, lock --replace non-RBF & foreign change, refund forged conflict', async () => {
  // 1) Lock-record released on explicit HTTP 400 rejection, retained on ambiguous HTTP 503
  const rec400 = path.join(tmp, 'err400.lock-sent');
  const c400 = mockClient();
  c400.broadcast = async () => { throw new esplora.ApiError('HTTP 400 bad tx', { status: 400 }); };
  await assert.rejects(() => live.lock({ client: c400 }, { ...lockArgs, lockRecord: rec400, send: true }), /HTTP 400/);
  assert.equal(fs.existsSync(rec400), false, 'definite 4xx rejection releases lock record');

  const rec503 = path.join(tmp, 'err503.lock-sent');
  const c503 = mockClient();
  c503.broadcast = async () => { throw new esplora.ApiError('HTTP 503 timeout', { status: 503 }); };
  await assert.rejects(() => live.lock({ client: c503 }, { ...lockArgs, lockRecord: rec503, send: true }), /HTTP 503/);
  assert.equal(fs.existsSync(rec503), true, 'ambiguous 5xx retains lock record so retry never double-locks');
  await assert.rejects(() => live.lock({ client: mockClient() }, { ...lockArgs, lockRecord: rec503, send: true }), /refusing double-lock/);

  // 2) --allow-small-lock still enforces 330-sat P2WSH dust threshold
  await assert.rejects(() => live.lock({ client: mockClient() }, { ...lockArgs, amountSats: '329', allowSmallLock: true }), /dust threshold 330/);

  // 3) lock --replace refuses non-RBF funding tx and foreign change output; accepts --witness-script
  const nonRbfTx = new bitcoin.Transaction();
  nonRbfTx.version = 2;
  nonRbfTx.addInput(Buffer.from(BOB_UTXOS[0].txid, 'hex').reverse(), 0, 0xffffffff);
  nonRbfTx.addOutput(htlc.p2wshScriptPubKey(RS), 100000n);
  nonRbfTx.addOutput(fund.p2wpkh(H.bob.publicKey, 'signet').scriptPubKey, 49500n);
  const cNoRbf = mockClient();
  const nonRbfId = mine(cNoRbf, nonRbfTx.toHex(), { confirmed: false });
  await assert.rejects(() => live.lock({ client: cNoRbf }, { ...lockArgs, replace: true, txid: nonRbfId }), /does not signal RBF/);

  const foreignChange = fund.buildFundingTx({
    keyPair: H.bob,
    utxos: BOB_UTXOS,
    witnessScript: RS,
    amount: 100000,
    feeRate: 2,
    network: 'signet',
    changeAddress: ALICE_DEST,
  });
  const cForeign = mockClient();
  mine(cForeign, foreignChange.hex, { confirmed: false });
  await assert.rejects(() => live.lock({ client: cForeign }, { ...lockArgs, replace: true, txid: foreignChange.txid }), /change output does not pay Bob/);

  // lock --replace works with --witness-script directly
  const okFund = fund.buildFundingTx({ keyPair: H.bob, utxos: BOB_UTXOS, witnessScript: RS, amount: 100000, feeRate: 2, network: 'signet' });
  const cWs = mockClient({ fee: 2 });
  mine(cWs, okFund.hex, { confirmed: false });
  const repWs = await live.lock({ client: cWs }, { keyFile: BOB_KEY, witnessScript: hex(RS), replace: true, txid: okFund.txid });
  assert.equal(repWs.replace, true);
  assert.equal(repWs.amountSats, 100000);

  // 4) refund refuses forged conflicting spend hex (txid mismatch) and handles multi-output conflicting claim accurately
  const fBad = fundedChain();
  fBad.c.state.tip = LOCKTIME;
  const realClaim = pendingClaim(fBad, { rate: 4 });
  const diffClaim = htlc.buildClaimTx({ redeemScript: RS, utxo: { txid: fBad.txid, vout: 0, value: UTXO_VALUE }, destination: ALICE_DEST, network: 'signet', preimage: SECRET, keyPair: H.alice, feeRate: 9 });
  fBad.c.state.hexes[realClaim.id] = diffClaim.hex;
  await assert.rejects(() => live.refund({ client: fBad.c }, refundAt(fBad)), /does not match conflicting spend/);

  // Multi-output conflicting claim: pendingFee = utxoValue - sum(all outputs)
  const fMulti = fundedChain();
  fMulti.c.state.tip = LOCKTIME;
  fMulti.c.state.fee = 2;
  const multiTx = new bitcoin.Transaction();
  multiTx.version = 2;
  multiTx.addInput(Buffer.from(fMulti.txid, 'hex').reverse(), 0, 0xfffffffd);
  const destSpk = bitcoin.address.toOutputScript(ALICE_DEST, bitcoin.networks.testnet);
  multiTx.addOutput(destSpk, 50000n);
  multiTx.addOutput(destSpk, 48000n); // total outs = 98,000 -> fee = 2,000 sats
  const mSig = htlc.signHtlcInput(multiTx, 0, RS, UTXO_VALUE, H.alice);
  multiTx.setWitness(0, htlc.claimWitness(mSig, SECRET, RS));
  const mId = mine(fMulti.c, multiTx.toHex(), { confirmed: false });
  fMulti.c.state.outspends[`${fMulti.txid}:0`] = { spent: true, txid: mId, vin: 0, confirmed: false, blockHeight: null };
  const rMulti = await live.refund({ client: fMulti.c }, refundAt(fMulti));
  assert.equal(rMulti.bip125.oldFee, 2000);
  assert.ok(rMulti.fee >= 2000 + Math.ceil(rMulti.vsize * 1));
  assert.equal(rMulti.preimageFound, true);
});

// ================================================================ independent adversarial audit regression tests

test('audit CRITICAL-1: lying explorer cannot hide preimage, forge confirmed:true, kill watch, or DoS claim/refund/lock --replace', async () => {
  const PRIMARY = 'https://mempool.space/signet/api';
  const FALLBACK = 'https://blockstream.info/signet/api';
  const NOW = 1796126000;
  const BLOCK_H = '00000003e827a9cd211d6533ced403dbb11761aadd7f062a4746d4ebddced0f1';
  const funding = fund.buildFundingTx({ keyPair: H.bob, utxos: BOB_UTXOS, witnessScript: RS, amount: 100000, feeRate: 2, network: 'signet' });
  const ftx = bitcoin.Transaction.fromHex(funding.hex);
  const ftxid = funding.txid;
  const realClaim = htlc.buildClaimTx({ redeemScript: RS, utxo: { txid: ftxid, vout: 0, value: 100000 }, destination: ALICE_DEST, network: 'signet', preimage: SECRET, keyPair: H.alice, feeRate: 3 });

  // Build a consensus-invalid dummy tx spending ftxid:0 (4-item claim-shaped witness with wrong preimage & bad sig)
  const fakeSpendTx = new bitcoin.Transaction();
  fakeSpendTx.version = 2;
  fakeSpendTx.addInput(Buffer.from(ftxid, 'hex').reverse(), 0, 0xfffffffd);
  fakeSpendTx.addOutput(bitcoin.address.toOutputScript(BOB_ADDR, bitcoin.networks.testnet), 10000n); // huge 90k fake fee
  fakeSpendTx.setWitness(0, [Buffer.from('300602010102010101', 'hex'), Buffer.alloc(32, 0xaa), Buffer.from([0x01]), RS]);
  const fakeSpendHex = fakeSpendTx.toHex();
  const fakeSpendTxid = fakeSpendTx.getId();

  // Build a consensus-invalid fake refund tx spending ftxid:0 (wrong sig)
  const fakeRefundTx = new bitcoin.Transaction();
  fakeRefundTx.version = 2;
  fakeRefundTx.locktime = LOCKTIME;
  fakeRefundTx.addInput(Buffer.from(ftxid, 'hex').reverse(), 0, 0xfffffffd);
  fakeRefundTx.addOutput(bitcoin.address.toOutputScript(BOB_ADDR, bitcoin.networks.testnet), 99000n);
  fakeRefundTx.setWitness(0, [Buffer.from('300602010102010101', 'hex'), Buffer.alloc(0), RS]);
  const fakeRefundHex = fakeRefundTx.toHex();
  const fakeRefundTxid = fakeRefundTx.getId();

  function dualClient(hostA, hostB) {
    return esplora.createClient({
      base: PRIMARY,
      fallback: FALLBACK,
      fetch: async (url) => {
        const isA = url.startsWith(PRIMARY);
        const h = isA ? hostA : hostB;
        const p = url.slice((isA ? PRIMARY : FALLBACK).length);
        if (p === '/block-height/0') return { ok: true, status: 200, text: async () => esplora.SIGNET_GENESIS };
        if (p === '/blocks/tip/height') return { ok: true, status: 200, text: async () => String(h.tip) };
        if (p === '/blocks/tip/hash') return { ok: true, status: 200, text: async () => BLOCK_H };
        if (p === `/block/${BLOCK_H}`) return { ok: true, status: 200, text: async () => JSON.stringify({ id: BLOCK_H, height: h.tip, timestamp: NOW - 60 }) };
        if (p === '/fee-estimates') return { ok: true, status: 200, text: async () => JSON.stringify({ 2: 3 }) };
        if (p === `/address/${BOB_ADDR}/utxo`) {
          return { ok: true, status: 200, text: async () => JSON.stringify(BOB_UTXOS.map((u) => ({ txid: u.txid, vout: u.vout, value: u.value, status: { confirmed: true, block_height: u.blockHeight } }))) };
        }
        if (p === `/tx/${ftxid}`) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                txid: ftxid,
                vout: ftx.outs.map((o) => ({ value: Number(o.value), scriptpubkey: hex(o.script) })),
                status: h.fundingConfirmed === false ? { confirmed: false } : { confirmed: true, block_height: TIP - 3 },
              }),
          };
        }
        if (p === `/tx/${ftxid}/hex`) return { ok: true, status: 200, text: async () => funding.hex };
        if (p === `/tx/${ftxid}/outspend/0`) return { ok: true, status: 200, text: async () => JSON.stringify(h.outspend || { spent: false }) };
        if (h.txHexes && h.txHexes[p]) return { ok: true, status: 200, text: async () => h.txHexes[p] };
        return { ok: false, status: 404, text: async () => 'not found' };
      },
    });
  }

  // 1) Preimage hiding attack: Host A lies with fake CONFIRMED refund/invalid spend; Host B has real unconfirmed claim
  //    -> status & watch MUST evaluate BOTH candidates and surface the verified preimage!
  const cHide = dualClient(
    {
      tip: TIP,
      outspend: { spent: true, txid: fakeRefundTxid, vin: 0, status: { confirmed: true, block_height: TIP } },
      txHexes: { [`/tx/${fakeRefundTxid}/hex`]: fakeRefundHex },
    },
    {
      tip: TIP,
      outspend: { spent: true, txid: realClaim.txid, vin: 0, status: { confirmed: false } },
      txHexes: { [`/tx/${realClaim.txid}/hex`]: realClaim.hex },
    }
  );
  const wHide = await live.watch({ client: cHide, nowSecs: NOW, sleep: async () => {}, log: () => {} }, { lock: `${ftxid}:0`, printSecret: true, ...scriptArgs });
  assert.equal(wHide.watch.stoppedBecause, 'spent');
  assert.equal(wHide.spend.txid, realClaim.txid);
  assert.equal(wHide.spend.branch, 'claim');
  assert.equal(wHide.spend.scriptCheck.ok, true);
  assert.equal(wHide.preimageFound, true);
  assert.equal(wHide.preimage, '0x' + hex(SECRET));

  // 2) Premature watch exit attack: lying Host A reports consensus-invalid fake spend -> watch MUST NOT stop early!
  const cFakeWatch = dualClient(
    {
      tip: TIP,
      outspend: { spent: true, txid: fakeSpendTxid, vin: 0, status: { confirmed: true, block_height: TIP } },
      txHexes: { [`/tx/${fakeSpendTxid}/hex`]: fakeSpendHex },
    },
    { tip: TIP, outspend: { spent: false } }
  );
  const wKeepPolling = await live.watch({ client: cFakeWatch, nowSecs: NOW, sleep: async () => {}, log: () => {} }, { lock: `${ftxid}:0`, maxPolls: '2', ...scriptArgs });
  assert.equal(wKeepPolling.watch.stoppedBecause, 'max-polls reached');
  assert.equal(wKeepPolling.watch.polls, 2);
  assert.equal(wKeepPolling.preimageFound, false);
  assert.equal(wKeepPolling.spend.confirmed, false);
  assert.equal(wKeepPolling.spend.scriptCheck.ok, false);

  // 3) DoS resistance: lying Host A reporting consensus-invalid spend MUST NOT DoS claim, claim --replace, refund, or lock --replace!
  const cNoDosClaim = dualClient(
    {
      tip: TIP,
      outspend: { spent: true, txid: fakeSpendTxid, vin: 0, status: { confirmed: true, block_height: TIP } },
      txHexes: { [`/tx/${fakeSpendTxid}/hex`]: fakeSpendHex },
    },
    { tip: TIP, outspend: { spent: false } }
  );
  const claimOk = await live.claim({ client: cNoDosClaim, nowSecs: NOW }, { ...claimArgs, txid: ftxid, vout: '0' });
  assert.equal(claimOk.dryRun, true);
  assert.ok(claimOk.warnings.some((w) => /ignored consensus-invalid/.test(w)));

  // claim --replace still finds Alice's real unconfirmed claim on Host B despite Host A's fake confirmed spend!
  const cNoDosReplace = dualClient(
    {
      tip: TIP,
      outspend: { spent: true, txid: fakeSpendTxid, vin: 0, status: { confirmed: true, block_height: TIP } },
      txHexes: { [`/tx/${fakeSpendTxid}/hex`]: fakeSpendHex },
    },
    {
      tip: TIP,
      outspend: { spent: true, txid: realClaim.txid, vin: 0, status: { confirmed: false } },
      txHexes: { [`/tx/${realClaim.txid}/hex`]: realClaim.hex },
    }
  );
  const repClaimOk = await live.claim({ client: cNoDosReplace, nowSecs: NOW }, { ...claimArgs, txid: ftxid, vout: '0', replace: true });
  assert.equal(repClaimOk.bip125.replaces, realClaim.txid);

  // lock --replace still works when lying Host A reports fake invalid spend on unconfirmed funding tx
  const cNoDosLockRep = dualClient(
    {
      tip: TIP,
      fundingConfirmed: false,
      outspend: { spent: true, txid: fakeSpendTxid, vin: 0, status: { confirmed: true, block_height: TIP } },
      txHexes: { [`/tx/${fakeSpendTxid}/hex`]: fakeSpendHex },
    },
    { tip: TIP, fundingConfirmed: false, outspend: { spent: false } }
  );
  const repLockOk = await live.lock({ client: cNoDosLockRep, nowSecs: NOW }, { ...lockArgs, replace: true, txid: ftxid });
  assert.equal(repLockOk.replace, true);
  assert.ok(repLockOk.warnings.some((w) => /ignored consensus-invalid/.test(w)));

  // 4) Non-minimal IF selector (0x02) carrying the real preimage STILL stops watch and yields preimage!
  const nonMinClaim = bitcoin.Transaction.fromHex(realClaim.hex);
  nonMinClaim.ins[0].witness[2] = Buffer.from([0x02]);
  const nonMinHex = nonMinClaim.toHex();
  const nonMinTxid = nonMinClaim.getId();
  const fNonMin = fundedChain();
  mine(fNonMin.c, nonMinHex, { confirmed: false });
  fNonMin.c.state.outspends[`${fNonMin.txid}:0`] = { spent: true, txid: nonMinTxid, vin: 0, confirmed: false, blockHeight: null };
  const wNonMin = await live.watch({ client: fNonMin.c, sleep: async () => {}, log: () => {} }, { lock: `${fNonMin.txid}:0`, printSecret: true, ...scriptArgs });
  assert.equal(wNonMin.watch.stoppedBecause, 'spent');
  assert.equal(wNonMin.preimageFound, true);
  assert.equal(wNonMin.preimage, '0x' + hex(SECRET));
});

test('audit HIGH-1: refund ignores consensus-invalid dummy claims (no fee drain/deadlock) and verifies multi-input parent tx hexes in BigInt', async () => {
  // 1) Dummy claim with 90,000-sat fee & bad sig -> ignored by refund (no fee drain, no deadlock!)
  const f1 = fundedChain();
  f1.c.state.tip = LOCKTIME;
  f1.c.state.fee = 2;
  const dummyClaim = new bitcoin.Transaction();
  dummyClaim.version = 2;
  dummyClaim.addInput(Buffer.from(f1.txid, 'hex').reverse(), 0, 0xfffffffd);
  dummyClaim.addOutput(bitcoin.address.toOutputScript(ALICE_DEST, bitcoin.networks.testnet), 10000n); // 90,000 sat fake fee!
  dummyClaim.setWitness(0, [Buffer.from('300602010102010101', 'hex'), Buffer.alloc(32, 0x11), Buffer.from([0x01]), RS]);
  const dummyId = mine(f1.c, dummyClaim.toHex(), { confirmed: false });
  f1.c.state.outspends[`${f1.txid}:0`] = { spent: true, txid: dummyId, vin: 0, confirmed: false, blockHeight: null };

  const r1 = await live.refund({ client: f1.c }, refundAt(f1));
  assert.equal(r1.feeRate, 2, 'invalid dummy claim must NOT drain Bob fee');
  assert.equal(r1.bip125, null);
  assert.ok(r1.warnings.some((w) => /ignored consensus-invalid/.test(w)));

  // 2) Invalid-sig claim that STILL carries the REAL preimage -> ignored for fee drain, BUT surfaces preimageFound & hash!
  const f2 = fundedChain();
  f2.c.state.tip = LOCKTIME;
  f2.c.state.fee = 2;
  const leakDummy = new bitcoin.Transaction();
  leakDummy.version = 2;
  leakDummy.addInput(Buffer.from(f2.txid, 'hex').reverse(), 0, 0xfffffffd);
  leakDummy.addOutput(bitcoin.address.toOutputScript(ALICE_DEST, bitcoin.networks.testnet), 10000n);
  leakDummy.setWitness(0, [Buffer.from('300602010102010101', 'hex'), SECRET, Buffer.from([0x01]), RS]);
  const leakId = mine(f2.c, leakDummy.toHex(), { confirmed: false });
  f2.c.state.outspends[`${f2.txid}:0`] = { spent: true, txid: leakId, vin: 0, confirmed: false, blockHeight: null };
  const r2 = await live.refund({ client: f2.c }, refundAt(f2));
  assert.equal(r2.feeRate, 2, 'invalid-sig claim must not drain Bob fee');
  assert.equal(r2.preimageFound, true, 'real preimage in invalid-sig tx is STILL surfaced to Bob');
  assert.equal(r2.preimageHash, '0x' + HASHLOCK);
  assert.equal(r2.preimageMatchesHashlock, true);

  // 3) Multi-input conflicting claim: verifies parent tx hex for input j !== vin, computes exact BigInt fee, NEVER trusts meta.fee!
  const f3 = fundedChain();
  f3.c.state.tip = LOCKTIME;
  f3.c.state.fee = 2;
  // Create a real extra parent tx whose output 0 pays 50,000 sats
  const parentTx = new bitcoin.Transaction();
  parentTx.version = 2;
  parentTx.addInput(Buffer.alloc(32, 0x55), 0, 0xfffffffd);
  parentTx.addOutput(fund.p2wpkh(H.alice.publicKey, 'signet').scriptPubKey, 50000n);
  const parentId = mine(f3.c, parentTx.toHex(), { confirmed: true, height: TIP - 5 });

  // Multi-input claim spending [parentId:0 (50,000), f3.txid:0 (100,000)] -> 147,500 sats out => real fee = 2,500 sats!
  const multiClaim = new bitcoin.Transaction();
  multiClaim.version = 2;
  multiClaim.addInput(Buffer.from(parentId, 'hex').reverse(), 0, 0xfffffffd);
  multiClaim.addInput(Buffer.from(f3.txid, 'hex').reverse(), 0, 0xfffffffd);
  multiClaim.addOutput(bitcoin.address.toOutputScript(ALICE_DEST, bitcoin.networks.testnet), 147500n);
  // Sign input 0 (Alice P2WPKH) and input 1 (Alice HTLC claim)
  const aliceMe = fund.p2wpkh(H.alice.publicKey, 'signet');
  const d0 = Buffer.from(multiClaim.hashForWitnessV0(0, aliceMe.scriptCode, 50000n, bitcoin.Transaction.SIGHASH_ALL));
  const sig0 = Buffer.from(bitcoin.script.signature.encode(H.alice.sign(d0, true), bitcoin.Transaction.SIGHASH_ALL));
  multiClaim.setWitness(0, [sig0, Buffer.from(H.alice.publicKey)]);
  const sig1 = htlc.signHtlcInput(multiClaim, 1, RS, UTXO_VALUE, H.alice);
  multiClaim.setWitness(1, htlc.claimWitness(sig1, SECRET, RS));

  const multiId = mine(f3.c, multiClaim.toHex(), { confirmed: false });
  // Plant a LIED meta.fee = 99999 in explorer JSON to prove loadConflictingSpendForRefund ignores meta.fee completely!
  f3.c.state.txs[multiId].fee = 99999;
  f3.c.state.outspends[`${f3.txid}:0`] = { spent: true, txid: multiId, vin: 1, confirmed: false, blockHeight: null };

  const r3 = await live.refund({ client: f3.c }, refundAt(f3));
  assert.equal(r3.bip125.oldFee, 2500, 'exact fee computed in BigInt from verified parent tx hexes, ignoring forged meta.fee');
  assert.ok(r3.fee >= 2500 + Math.ceil(r3.vsize * 1));
  assert.equal(r3.preimageFound, true);

  // If parent tx hex is missing, multi-input refund refuses rather than trusting JSON meta.fee!
  delete f3.c.state.hexes[parentId];
  await assert.rejects(() => live.refund({ client: f3.c }, refundAt(f3)), /cannot fetch verified raw hex of parent tx/);

  // 4) Dual-host multi-input conflicting claim: Host A says unspent & 404 on parent tx; Host B (reportedBy) has claim + parent tx hex
  //    -> txHexFromAny prioritizes reportedBy (Host B), verifies parent tx hex, computes exact BigInt fee!
  const PRIMARY = 'https://mempool.space/signet/api';
  const FALLBACK = 'https://blockstream.info/signet/api';
  const NOW = 1796126000;
  const BLOCK_H = '00000003e827a9cd211d6533ced403dbb11761aadd7f062a4746d4ebddced0f1';
  const ftx3 = bitcoin.Transaction.fromHex(f3.fundingHex);
  const cDualMulti = esplora.createClient({
    base: PRIMARY,
    fallback: FALLBACK,
    fetch: async (url, init = {}) => {
      const isA = url.startsWith(PRIMARY);
      const p = url.slice((isA ? PRIMARY : FALLBACK).length);
      if (init.method === 'POST' && p === '/tx') {
        if (isA) return { ok: false, status: 503, text: async () => 'primary busy' };
        return { ok: true, status: 200, text: async () => bitcoin.Transaction.fromHex(init.body).getId() };
      }
      if (p === '/block-height/0') return { ok: true, status: 200, text: async () => esplora.SIGNET_GENESIS };
      if (p === '/blocks/tip/height') return { ok: true, status: 200, text: async () => String(LOCKTIME) };
      if (p === '/blocks/tip/hash') return { ok: true, status: 200, text: async () => BLOCK_H };
      if (p === `/block/${BLOCK_H}`) return { ok: true, status: 200, text: async () => JSON.stringify({ id: BLOCK_H, height: LOCKTIME, timestamp: NOW - 60 }) };
      if (p === '/fee-estimates') return { ok: true, status: 200, text: async () => JSON.stringify({ 2: 2 }) };
      if (p === `/tx/${f3.txid}`) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ txid: f3.txid, vout: ftx3.outs.map((o) => ({ value: Number(o.value), scriptpubkey: hex(o.script) })), status: { confirmed: true, block_height: TIP - 3 } }),
        };
      }
      if (p === `/tx/${f3.txid}/hex`) return { ok: true, status: 200, text: async () => f3.fundingHex };
      if (p === `/tx/${f3.txid}/outspend/0`) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(isA ? { spent: false } : { spent: true, txid: multiId, vin: 1, status: { confirmed: false } }),
        };
      }
      if (!isA && p === `/tx/${multiId}/hex`) return { ok: true, status: 200, text: async () => multiClaim.toHex() };
      if (!isA && p === `/tx/${parentId}/hex`) return { ok: true, status: 200, text: async () => parentTx.toHex() };
      return { ok: false, status: 404, text: async () => 'not found' };
    },
  });
  const rDualMulti = await live.refund({ client: cDualMulti, nowSecs: NOW }, refundAt(f3, { send: true }));
  assert.equal(rDualMulti.sent, true);
  assert.equal(rDualMulti.bip125.oldFee, 2500);
  assert.equal(rDualMulti.preimageFound, true);
  assert.ok(rDualMulti.warnings.some((w) => /broadcast to https:\/\/mempool\.space\/signet\/api failed/.test(w)), 'parallel broadcast per-host failure warning surfaced');
});

test('audit HIGH-4 & HIGH-5: dual->single downgrade warning, --require-dual non-mutation, and safe lock-record cleanup', async () => {
  const PRIMARY = 'https://mempool.space/signet/api';
  const FALLBACK = 'https://blockstream.info/signet/api';
  const NOW = 1796126000;
  const BLOCK_H = '00000003e827a9cd211d6533ced403dbb11761aadd7f062a4746d4ebddced0f1';

  const makeOneDown = () =>
    esplora.createClient({
      base: PRIMARY,
      fallback: FALLBACK,
      fetch: async (url) => {
        if (url.startsWith(FALLBACK)) throw new TypeError('fallback down');
        const p = url.slice(PRIMARY.length);
        if (p === '/block-height/0') return { ok: true, status: 200, text: async () => esplora.SIGNET_GENESIS };
        if (p === '/blocks/tip/height') return { ok: true, status: 200, text: async () => String(TIP) };
        if (p === '/blocks/tip/hash') return { ok: true, status: 200, text: async () => BLOCK_H };
        if (p === `/block/${BLOCK_H}`) return { ok: true, status: 200, text: async () => JSON.stringify({ id: BLOCK_H, height: TIP, timestamp: NOW - 60 }) };
        return { ok: false, status: 404, text: async () => 'not found' };
      },
    });

  // 1) --require-dual fails closed and does NOT mutate client.hosts or cache client
  const cReq = makeOneDown();
  await assert.rejects(() => live.tip({ client: cReq, nowSecs: NOW }, { requireDual: true }), /chain check failed.*dual-explorer corroboration required/);
  assert.deepEqual(cReq.hosts, [PRIMARY, FALLBACK], 'failed --require-dual must not mutate client.hosts');

  // 2) Without --require-dual, downgrade emits loud warning via log & exposes dualVerified:false + droppedHosts
  const logs = [];
  const cDown = makeOneDown();
  const tRes = await live.tip({ client: cDown, nowSecs: NOW, log: (m) => logs.push(m) }, {});
  assert.equal(tRes.dualVerified, false);
  assert.equal(tRes.droppedHosts.length, 1);
  assert.equal(tRes.droppedHosts[0].host, FALLBACK);
  assert.match(tRes.warnings[0], /dual-explorer downgrade to single host/);
  assert.ok(logs.some((l) => /dual-explorer downgrade/.test(l)));

  // 3) HIGH-5: lock --send retains lockRecord on HTTP 408, already-in-mempool, txn-already-known, missingorspent, and ambiguous:true 400!
  const retainCases = [
    new esplora.ApiError('HTTP 408 timeout', { status: 408, body: 'timeout', ambiguous: true }),
    new esplora.ApiError('HTTP 400', { status: 400, body: 'Transaction already in block chain' }),
    new esplora.ApiError('HTTP 400', { status: 400, body: 'txn-already-known' }),
    new esplora.ApiError('HTTP 400', { status: 400, body: 'bad-txns-inputs-missingorspent' }),
    new esplora.ApiError('HTTP 400 after 503', { status: 400, body: 'rejected', ambiguous: true }),
  ];
  for (let i = 0; i < retainCases.length; i++) {
    const rec = path.join(tmp, `retain-${i}.lock-sent`);
    const c = mockClient();
    c.broadcast = async () => { throw retainCases[i]; };
    await assert.rejects(() => live.lock({ client: c }, { ...lockArgs, lockRecord: rec, send: true }));
    assert.equal(fs.existsSync(rec), true, `lock record must be retained for ambiguous/already-known error #${i}`);
  }
});

test('audit MEDIUM-1 & MEDIUM-2: atomic linkSync keygen (dangling symlink safe), lock --replace BIP-125 Rule 2 & lock-record lifecycle', async () => {
  // MEDIUM-1: keygen refuses dangling symlink and leaves no temp files
  if (process.platform !== 'win32') {
    const symDir = fs.mkdtempSync(path.join(os.tmpdir(), 'noid-btc-sym-'));
    const dangling = path.join(symDir, 'dangling.key');
    fs.symlinkSync(path.join(symDir, 'does-not-exist'), dangling);
    await assert.rejects(() => live.keygen({}, { out: dangling }), /refusing to overwrite/);
    assert.deepEqual(fs.readdirSync(symDir), ['dangling.key'], 'no temp files left behind');
  }

  // MEDIUM-2a: lock --replace NEVER pulls unconfirmed extraUtxos (BIP-125 Rule 2), even when --allow-unconfirmed is passed!
  const tightConfirmed = { txid: '11'.repeat(32), vout: 0, value: 100400, confirmed: true, blockHeight: TIP - 5 };
  const unconfExtra = { txid: '22'.repeat(32), vout: 0, value: 50000, confirmed: false, blockHeight: null };
  const cRule2 = mockClient({ utxos: { [BOB_ADDR]: [tightConfirmed, unconfExtra] }, fee: 2 });
  const tightFund = fund.buildFundingTx({ keyPair: H.bob, utxos: [tightConfirmed], witnessScript: RS, amount: 100000, feeRate: 2, network: 'signet' });
  mine(cRule2, tightFund.hex, { confirmed: false });
  await assert.rejects(
    () => live.lock({ client: cRule2 }, { ...lockArgs, replace: true, txid: tightFund.txid, feeRate: '10', allowUnconfirmed: true }),
    /insufficient funds/,
    'BIP-125 Rule 2 must never pull unconfirmed extraUtxos even with --allow-unconfirmed'
  );

  // MEDIUM-2b: lock --replace verifies lockRecord hashlock, warns on txid diff & outpoint change, writes atomic 'replacing' before broadcast!
  const cRec = mockClient({ fee: 2 });
  const initLock = await live.lock({ client: cRec }, { ...lockArgs, feeRate: '2', send: true });
  mine(cRec, initLock.hex, { confirmed: false });

  // Mismatched hashlock in lock record -> refused!
  const badRec = path.join(tmp, 'bad-hash.lock-sent');
  writeKeyFile(badRec, JSON.stringify({ status: 'sent', txid: initLock.txid, hashlock: 'ff'.repeat(32) }) + '\n');
  await assert.rejects(
    () => live.lock({ client: cRec }, { ...lockArgs, replace: true, txid: initLock.txid, lockRecord: badRec }),
    /hashlock .* disagrees/
  );

  // Matching hashlock, differing txid -> warns; on --send writes status:'replacing' with pendingTxid BEFORE broadcast!
  const goodRec = path.join(tmp, 'good-replace.lock-sent');
  writeKeyFile(goodRec, JSON.stringify({ status: 'sent', txid: 'ee'.repeat(32), hashlock: HASHLOCK }) + '\n');
  let sawReplacingDuringBroadcast = null;
  const origBroadcast = cRec.broadcast.bind(cRec);
  cRec.broadcast = async (h) => {
    sawReplacingDuringBroadcast = JSON.parse(fs.readFileSync(goodRec, 'utf8'));
    return origBroadcast(h);
  };
  const repSent = await live.lock({ client: cRec }, { ...lockArgs, replace: true, txid: initLock.txid, lockRecord: goodRec, send: true });
  assert.equal(repSent.sent, true);
  assert.equal(sawReplacingDuringBroadcast.status, 'replacing');
  assert.equal(sawReplacingDuringBroadcast.pendingTxid, repSent.txid);
  assert.equal(JSON.parse(fs.readFileSync(goodRec, 'utf8')).status, 'sent');
  assert.equal(JSON.parse(fs.readFileSync(goodRec, 'utf8')).txid, repSent.txid);
  assert.ok(repSent.warnings.some((w) => w.includes(`funding outpoint changed from ${initLock.txid}:0 to ${repSent.txid}:0`)));
  assert.ok(repSent.warnings.some((w) => /differs from --txid/.test(w)));
});

test('audit MEDIUM-3, MEDIUM-4, MEDIUM-5, MEDIUM-6, INFO-2: parseArgs hardening, secret/hex-file 0600, raw secret redaction, client.hosts validation', async () => {
  // MEDIUM-4: prototype-key safety, duplicate flag refusal, expanded case-insensitive secret flags, =value stripping
  assert.throws(() => live.parseArgs(['constructor']), /usage/);
  assert.throws(() => live.parseArgs(['toString']), /usage/);
  assert.throws(() => live.parseArgs(['__proto__']), /usage/);
  assert.throws(() => live.parseArgs(['tip', '--constructor']), /unknown flag/);
  assert.throws(() => live.parseArgs(['tip', '--__proto__']), /unknown flag/);
  assert.throws(() => live.parseArgs(['lock', '--fee-rate', '2', '--fee-rate', '3']), /duplicate flag --fee-rate/);
  for (const badFlag of ['--SECRET', '--Secret-Hex', '--WIF', '--privkey', '--PRIVATE-KEY=cFake', '--PREIMAGE=aa']) {
    assert.throws(() => live.parseArgs(['claim', badFlag]), /never taken from the command line/);
  }
  const unkErr = (() => {
    try {
      live.parseArgs(['tip', '--bogus=SUPER_SECRET_VALUE']);
    } catch (e) {
      return e;
    }
  })();
  assert.match(unkErr.message, /unknown flag --bogus/);
  assert.ok(!unkErr.message.includes('SUPER_SECRET_VALUE'), '=value must be stripped from unknown flag error');

  // Raw WIF or 64-hex passed to --key-file or --secret-file is NEVER echoed in ENOENT error!
  const rawWif = H.bob.toWIF();
  const rawSec = hex(SECRET);
  const keyErr = (() => { try { live.loadKey(rawWif); } catch (e) { return e; } })();
  assert.ok(keyErr && !keyErr.message.includes(rawWif), 'raw WIF must never appear in loadKey error');
  const secErr = await live.readSecret({}, { secretFile: rawSec }).catch((e) => e);
  assert.ok(secErr && !secErr.message.includes(rawSec), 'raw 64-hex secret must never appear in readSecret error');

  // MEDIUM-5: --secret-file and --hex-file refuse insecure POSIX permissions
  if (process.platform !== 'win32') {
    const permDir = fs.mkdtempSync(path.join(os.tmpdir(), 'noid-btc-perm-'));
    const badSec = path.join(permDir, 'sec-644.txt');
    fs.writeFileSync(badSec, hex(SECRET) + '\n');
    fs.chmodSync(badSec, 0o644);
    await assert.rejects(() => live.readSecret({}, { secretFile: badSec }), /insecure permissions 0644.*chmod 600/);

    const f = fundedChain();
    const badHex = path.join(permDir, 'tx-644.hex');
    fs.writeFileSync(badHex, f.fundingHex + '\n');
    fs.chmodSync(badHex, 0o644);
    await assert.rejects(() => live.broadcast({ client: f.c }, { hexFile: badHex }), /insecure permissions 0644.*chmod 600/);
  }

  // MEDIUM-3 & INFO-2: requireClient validates EVERY host in client.hosts and tip redacts credentials
  const badHostClient = { ...mockClient(), hosts: ['https://mock.example/signet/api', 'https://mempool.space/api'] };
  await assert.rejects(() => live.tip({ client: badHostClient }), /not a signet endpoint/);

  const credClient = mockClient();
  credClient.base = 'https://u:pw999@mock.example/signet/api';
  credClient.lastHost = 'https://u:pw999@mock.example/signet/api';
  const tipCred = await live.tip({ client: credClient });
  assert.equal(tipCred.api, 'https://mock.example/signet/api');
  assert.equal(tipCred.apiAnswered, 'https://mock.example/signet/api');
  assert.ok(!JSON.stringify(tipCred).includes('pw999'));

  // MEDIUM-6: replaceFundingLock refuses foreign prevout.scriptpubkey on metadata fallback
  const cMeta = mockClient({ utxos: {} });
  const okFund = fund.buildFundingTx({ keyPair: H.bob, utxos: BOB_UTXOS, witnessScript: RS, amount: 100000, feeRate: 2, network: 'signet' });
  mine(cMeta, okFund.hex, { confirmed: false });
  cMeta.state.txs[okFund.txid].vin = [{ prevout: { value: 150000, scriptpubkey: fund.p2wpkh(H.alice.publicKey, 'signet').scriptPubKey.toString('hex') } }];
  await assert.rejects(
    () => live.lock({ client: cMeta }, { ...lockArgs, replace: true, txid: okFund.txid }),
    /prevout scriptpubkey does not match Bob/
  );
});

test('audit LOW-2, LOW-4, LOW-6, INFO-1: strict phase/confirmed/value types, HTLC address reuse guard, sweep uneconomic skip, 5x fee warning', async () => {
  // LOW-2: empty/non-string phase.phase rejected in readSwapFile; string vout.value and non-boolean confirmed rejected
  assert.throws(
    () => live.readSwapFile(writeSwap('empty-phase', { phase: { role: 'bob', phase: '' } })),
    /phase\.phase must be a non-empty string/
  );
  assert.throws(
    () => live.readSwapFile(writeSwap('num-phase', { phase: { role: 'bob', phase: 42 } })),
    /phase\.phase must be a non-empty string/
  );
  const fStr = fundedChain();
  fStr.c.state.txs[fStr.txid].vout[0].value = '100000';
  await assert.rejects(() => live.status({ client: fStr.c }, { txid: fStr.txid, vout: '0', ...scriptArgs }), /disagrees with verified raw tx value/);
  const fBool = fundedChain();
  fBool.c.state.txs[fBool.txid].status.confirmed = 'true';
  const sBool = await live.status({ client: fBool.c }, { txid: fBool.txid, vout: '0', ...scriptArgs });
  assert.equal(sBool.confirmed, false, 'non-boolean confirmed:"true" must NOT be treated as confirmed');

  // LOW-4: lock refuses already-used/claimed HTLC address when /address/:htlcAddr tx_count > 0 (even with 0 current UTXOs!)
  const cReused = mockClient();
  cReused.addressInfo = async (addr) => (addr === HTLC_ADDR ? { chainTxCount: 2, mempoolTxCount: 0, txCount: 2 } : { chainTxCount: 0, mempoolTxCount: 0, txCount: 0 });
  await assert.rejects(() => live.lock({ client: cReused }, lockArgs), /refusing double-lock: HTLC address .* already has 2/);

  // LOW-6: sweep skips uneconomic UTXOs (value <= 68 * feeRate) and reports uneconomicSkipped + warning
  const cSweep = mockClient({
    utxos: {
      [BOB_ADDR]: [
        { txid: '11'.repeat(32), vout: 0, value: 40000, confirmed: true, blockHeight: TIP - 5 },
        { txid: '22'.repeat(32), vout: 1, value: 250, confirmed: true, blockHeight: TIP - 2 }, // <= 68*5=340 -> skipped!
      ],
    },
    fee: 5,
  });
  const sw = await live.sweep({ client: cSweep }, { key: BOB_KEY, to: ALICE_DEST });
  assert.equal(sw.inputCount, 1);
  assert.equal(sw.uneconomicSkipped, 1);
  assert.match(sw.warnings[0], /skipped 1 uneconomic/);

  // INFO-1: dualFeeRate >= 5x divergence warning and perHost surface through live.lock / live.claim
  const PRIMARY = 'https://mempool.space/signet/api';
  const FALLBACK = 'https://blockstream.info/signet/api';
  const NOW = 1796126000;
  const BLOCK_H = '00000003e827a9cd211d6533ced403dbb11761aadd7f062a4746d4ebddced0f1';
  const cDiv = esplora.createClient({
    base: PRIMARY,
    fallback: FALLBACK,
    fetch: async (url) => {
      const isA = url.startsWith(PRIMARY);
      const p = url.slice((isA ? PRIMARY : FALLBACK).length);
      if (p === '/block-height/0') return { ok: true, status: 200, text: async () => esplora.SIGNET_GENESIS };
      if (p === '/blocks/tip/height') return { ok: true, status: 200, text: async () => String(TIP) };
      if (p === '/blocks/tip/hash') return { ok: true, status: 200, text: async () => BLOCK_H };
      if (p === `/block/${BLOCK_H}`) return { ok: true, status: 200, text: async () => JSON.stringify({ id: BLOCK_H, height: TIP, timestamp: NOW - 60 }) };
      if (p === '/fee-estimates') return { ok: true, status: 200, text: async () => JSON.stringify({ 2: isA ? 2 : 15 }) };
      if (p === `/address/${BOB_ADDR}/utxo`) return { ok: true, status: 200, text: async () => JSON.stringify(BOB_UTXOS.map((u) => ({ txid: u.txid, vout: u.vout, value: u.value, status: { confirmed: true, block_height: u.blockHeight } }))) };
      if (p === `/address/${HTLC_ADDR}/utxo`) return { ok: true, status: 200, text: async () => '[]' };
      return { ok: false, status: 404, text: async () => 'not found' };
    },
  });
  const lDiv = await live.lock({ client: cDiv, nowSecs: NOW }, lockArgs);
  assert.equal(lDiv.feeRate, 15);
  assert.equal(lDiv.feeCheck.perHost.length, 2);
  assert.ok(lDiv.warnings.some((w) => /divergence >= 5x/.test(w)));
});

// ================================================================ M3.1 BtcSwapFile integration & Rust parity tests

function writeBtcSwap(name, over = {}) {
  const role = over.role || 'bob';
  const network = over.network || 'signet';
  const profile = over.profile || 'btc-signet';
  const hashlock = over.hashlock || HASHLOCK;
  const alicePub = over.alicePubkey || H.ALICE_PUB_HEX;
  const bobPub = over.bobPubkey || H.BOB_PUB_HEX;
  const locktime = over.locktime !== undefined ? over.locktime : LOCKTIME;
  const sats = over.sats !== undefined ? over.sats : UTXO_VALUE;
  const rs = over.redeemScriptHex
    ? Buffer.from(over.redeemScriptHex, 'hex')
    : htlc.buildRedeemScript({ hashlock, alicePubkey: alicePub, bobPubkey: bobPub, locktime });
  const addr = over.p2wshAddress !== undefined ? over.p2wshAddress : htlc.p2wshAddress(rs, network);

  const j = {
    version: over.version !== undefined ? over.version : 1,
    chain: 'btc',
    role,
    phase: over.phase || (role === 'alice' ? 'btc_locked' : 'noid_funded'),
    created_at: 1700000000,
    public: {
      profile,
      network,
      variant: 'raw',
      contract_version: 1,
      hashlock: '0x' + hashlock,
      noid_claim_authority: 'o1x',
      contract_opening_hex: '00',
      contract_root: 'o1y',
      alice_noid: 'o1a',
      bob_noid: 'o1b',
      amount_micronoid: 10000000,
      max_fee_micronoid: 50000,
      h_create: 300000,
      deadline_height: 300450,
      lock_by_height: 300050,
      sats,
      locktime,
      alice_btc_pubkey: alicePub,
      bob_btc_pubkey: bobPub,
      redeem_script_hex: over.redeemScriptHex !== undefined ? over.redeemScriptHex : rs.toString('hex'),
      p2wsh_address: addr,
    },
    sealed_secret: role === 'alice' ? { nonce: SEAL_SENTINEL, ciphertext: SEAL_SENTINEL } : undefined,
    sealed_btc_key: { nonce: SEAL_SENTINEL, ciphertext: SEAL_SENTINEL },
    revealed_secret_hex: role === 'bob' ? SEAL_SENTINEL : undefined,
    observed_funding_txid: over.fundingTxid !== undefined ? over.fundingTxid : undefined,
    observed_funding_vout: over.fundingVout !== undefined ? over.fundingVout : undefined,
    pending_intent: over.pendingIntent !== undefined ? over.pendingIntent : undefined,
    noid_funded_final: over.noidFundedFinal !== undefined ? over.noidFundedFinal : true,
    equiv_verified: over.equivVerified !== undefined ? over.equivVerified : true,
    history: [],
  };
  const f = path.join(tmp, `${name}.btc.swap.json`);
  fs.writeFileSync(f, JSON.stringify(j, null, 2));
  return f;
}

test('M3.1 BtcSwapFile: auto-fills all script/sats/locktime/outpoint fields and never reads or logs sealed secrets', async () => {
  const bobFile = writeBtcSwap('m31-bob-auto');
  const loaded = live.loadSwapFile(bobFile);
  assert.equal(loaded.chain, 'btc');
  assert.equal(loaded.network, 'signet');
  assert.equal(loaded.sats, UTXO_VALUE);
  assert.equal(loaded.locktime, LOCKTIME);
  assert.equal(loaded.p2wshAddress, HTLC_ADDR);
  assert.ok(!JSON.stringify(loaded).includes(SEAL_SENTINEL));

  // Lock with ONLY --key-file and --swap (zero manual script/sats/locktime/hashlock flags!)
  const c = mockClient();
  const locked = await live.lock({ client: c }, { keyFile: BOB_KEY, swap: bobFile });
  assert.equal(locked.dryRun, true);
  assert.equal(locked.hashlock, HASHLOCK);
  assert.equal(locked.address, HTLC_ADDR);
  assert.equal(locked.amountSats, UTXO_VALUE);
  assert.equal(locked.locktime, LOCKTIME);
  assert.equal(locked.swap.chain, 'btc');
  assert.deepEqual(locked.swap.warnings, []);
  assert.ok(!JSON.stringify(locked).includes(SEAL_SENTINEL));

  // Status, claim, and refund auto-fill --lock TXID:VOUT from observed_funding_txid/vout!
  const f = fundedChain();
  const aliceFile = writeBtcSwap('m31-alice-auto', {
    role: 'alice',
    phase: 'btc_locked',
    fundingTxid: f.txid,
    fundingVout: 0,
  });
  const st = await live.status({ client: f.c }, { swap: aliceFile });
  assert.equal(st.outpoint, `${f.txid}:0`);
  assert.equal(st.funded, true);
  assert.equal(st.valueSats, UTXO_VALUE);

  const cl = await live.claim({ client: f.c }, { keyFile: ALICE_KEY, to: ALICE_DEST, secretFile: SECRET_FILE, swap: aliceFile });
  assert.equal(cl.outpoint, `${f.txid}:0`);
  assert.equal(cl.dryRun, true);
  assert.ok(!JSON.stringify(cl).includes(SEAL_SENTINEL));

  f.c.state.tip = LOCKTIME;
  const bobLockedFile = writeBtcSwap('m31-bob-refund-auto', {
    role: 'bob',
    phase: 'btc_locked',
    fundingTxid: f.txid,
    fundingVout: 0,
  });
  const rf = await live.refund({ client: f.c }, { keyFile: BOB_KEY, to: BOB_ADDR, swap: bobLockedFile });
  assert.equal(rf.outpoint, `${f.txid}:0`);
  assert.equal(rf.dryRun, true);
  assert.ok(!JSON.stringify(rf).includes(SEAL_SENTINEL));
});

test('M3.1 BtcSwapFile: refuses mainnet, tampered script/address, terminal phases, and disagreeing CLI flags', async () => {
  const c = mockClient();
  // Cross-network guard: mainnet swap file refused on default signet run (including uppercase profile, MEDIUM-6)
  assert.throws(
    () => live.loadSwapFile(writeBtcSwap('m31-mainnet', { profile: 'btc-mainnet', network: 'mainnet' })),
    /targets Bitcoin MAINNET.*signet/s
  );
  assert.throws(
    () => live.loadSwapFile(writeBtcSwap('m31-mainnet-upper', { profile: 'BTC-MAINNET', network: 'signet' })),
    /targets Bitcoin MAINNET.*signet/s
  );
  // MEDIUM-6: Unknown or mismatched (profile, network) pair refused
  assert.throws(
    () => live.loadSwapFile(writeBtcSwap('m31-unknown-prof', { profile: 'btc-custom', network: 'signet' })),
    /unsupported BTC profile/
  );
  assert.throws(
    () => live.loadSwapFile(writeBtcSwap('m31-mismatch-prof', { profile: 'btc-regtest', network: 'signet' })),
    /profile "btc-regtest" does not match network "signet"/
  );
  // Network mismatch
  assert.throws(
    () => live.loadSwapFile(writeBtcSwap('m31-regtest', { profile: 'btc-regtest', network: 'regtest' })),
    /network "regtest" does not match --network "signet"/
  );
  // HIGH-1 (T10): Refuse lock when equiv_verified=false, noid_funded_final=false, or phase != noid_funded;
  // refuse claim unless btc_locked (or btc_claimed with --replace); refuse refund unless btc_locked!
  await assert.rejects(
    () => live.lock({ client: c }, { keyFile: BOB_KEY, swap: writeBtcSwap('m31-no-equiv', { equivVerified: false }) }),
    /equiv_verified is not true/
  );
  await assert.rejects(
    () => live.lock({ client: c }, { keyFile: BOB_KEY, swap: writeBtcSwap('m31-not-final', { noidFundedFinal: false }) }),
    /noid_funded_final is not true/
  );
  await assert.rejects(
    () => live.lock({ client: c }, { keyFile: BOB_KEY, swap: writeBtcSwap('m31-lock-created', { phase: 'created' }) }),
    /phase is "created", expected "noid_funded"/
  );
  const fPhase = fundedChain();
  await assert.rejects(
    () => live.claim({ client: fPhase.c }, { keyFile: ALICE_KEY, to: ALICE_DEST, secretFile: SECRET_FILE, swap: writeBtcSwap('m31-claim-early', { role: 'alice', phase: 'noid_funded', fundingTxid: fPhase.txid, fundingVout: 0 }) }),
    /phase is "noid_funded", expected "btc_locked"/
  );
  await assert.rejects(
    () => live.claim({ client: fPhase.c }, { keyFile: ALICE_KEY, to: ALICE_DEST, secretFile: SECRET_FILE, swap: writeBtcSwap('m31-claim-claimed', { role: 'alice', phase: 'btc_claimed', fundingTxid: fPhase.txid, fundingVout: 0 }) }),
    /phase is "btc_claimed", expected "btc_locked"/
  );
  fPhase.c.state.tip = LOCKTIME;
  await assert.rejects(
    () => live.refund({ client: fPhase.c }, { keyFile: BOB_KEY, to: BOB_ADDR, swap: writeBtcSwap('m31-refund-early', { role: 'bob', phase: 'noid_funded', fundingTxid: fPhase.txid, fundingVout: 0 }) }),
    /phase is "noid_funded", expected "btc_locked"/
  );
  // Tampered redeem_script_hex and p2wsh_address
  assert.throws(
    () => live.loadSwapFile(writeBtcSwap('m31-bad-rs', { redeemScriptHex: '630068ac' })),
    /redeem_script_hex does not match/
  );
  assert.throws(
    () => live.loadSwapFile(writeBtcSwap('m31-bad-addr', { p2wshAddress: 'tb1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq2s9q3q' })),
    /p2wsh_address .* does not match/
  );
  // Partial outpoint
  assert.throws(
    () => live.loadSwapFile(writeBtcSwap('m31-partial-out', { fundingTxid: 'aa'.repeat(32) })),
    /observed_funding_txid and observed_funding_vout must be set together/
  );
  // Terminal phases refused on lock, claim, AND refund!
  for (const phase of ['settled', 'refunded', 'aborted', 'lost']) {
    await assert.rejects(
      () => live.lock({ client: c }, { keyFile: BOB_KEY, swap: writeBtcSwap(`m31-term-lock-${phase}`, { phase }) }),
      new RegExp(`finished phase "${phase}"`)
    );
    const f = fundedChain();
    await assert.rejects(
      () => live.claim({ client: f.c }, { keyFile: ALICE_KEY, to: ALICE_DEST, secretFile: SECRET_FILE, swap: writeBtcSwap(`m31-term-claim-${phase}`, { role: 'alice', phase, fundingTxid: f.txid, fundingVout: 0 }) }),
      new RegExp(`finished phase "${phase}"`)
    );
    f.c.state.tip = LOCKTIME;
    await assert.rejects(
      () => live.refund({ client: f.c }, { keyFile: BOB_KEY, to: BOB_ADDR, swap: writeBtcSwap(`m31-term-refund-${phase}`, { role: 'bob', phase, fundingTxid: f.txid, fundingVout: 0 }) }),
      new RegExp(`finished phase "${phase}"`)
    );
  }

  // CLI flags disagreeing with BtcSwapFile are refused (including --sats, --lock-time, --script, --lock)
  const bobFile = writeBtcSwap('m31-disagree');
  await assert.rejects(
    () => live.lock({ client: c }, { keyFile: BOB_KEY, swap: bobFile, sats: String(UTXO_VALUE + 1) }),
    /--amount-sats disagrees with the swap file/
  );
  await assert.rejects(
    () => live.lock({ client: c }, { keyFile: BOB_KEY, swap: bobFile, lockTime: String(LOCKTIME + 1) }),
    /--locktime disagrees with the swap file/
  );
  await assert.rejects(
    () => live.lock({ client: c }, { keyFile: BOB_KEY, swap: bobFile, script: '630068ac' }),
    /--witness-script disagrees with the swap file/
  );
  const f2 = fundedChain();
  const aliceOut = writeBtcSwap('m31-out-disagree', { role: 'alice', phase: 'btc_locked', fundingTxid: f2.txid, fundingVout: 0 });
  await assert.rejects(
    () => live.claim({ client: f2.c }, { keyFile: ALICE_KEY, to: ALICE_DEST, secretFile: SECRET_FILE, swap: aliceOut, lock: `${'bb'.repeat(32)}:0` }),
    /--lock disagrees with the swap file/
  );
  // On-chain UTXO value mismatching swap file sats refused on claim!
  const aliceWrongSats = writeBtcSwap('m31-sats-mismatch', { role: 'alice', phase: 'btc_locked', sats: UTXO_VALUE + 5000, fundingTxid: f2.txid, fundingVout: 0 });
  await assert.rejects(
    () => live.claim({ client: f2.c }, { keyFile: ALICE_KEY, to: ALICE_DEST, secretFile: SECRET_FILE, swap: aliceWrongSats }),
    /on-chain HTLC UTXO value .* disagrees with BTC swap file sats/
  );
});

test('M3.1 BtcSwapFile: pending_intent enforcement on --send and mismatched intent refusal', async () => {
  // Missing pending_intent refuses --send unless --allow-no-intent
  const c = mockClient();
  const bobNoIntent = writeBtcSwap('m31-no-intent');
  await assert.rejects(
    () => live.lock({ client: c }, { keyFile: BOB_KEY, swap: bobNoIntent, send: true }),
    /--send with a BTC swap file requires pending_intent "lock_btc"/
  );
  assert.equal(c.state.broadcasts.length, 0);

  // --allow-no-intent allows --send when pending_intent is absent
  const cAllow = mockClient();
  const okAllow = await live.lock({ client: cAllow }, { keyFile: BOB_KEY, swap: bobNoIntent, send: true, allowNoIntent: true, lockRecord: path.join(tmp, 'allow-no-intent.lock-sent') });
  assert.equal(okAllow.sent, true);

  // Mismatched pending_intent is refused even on dry run AND even with --allow-no-intent
  const bobWrongIntent = writeBtcSwap('m31-wrong-intent', { pendingIntent: { kind: 'refund_btc', created_at: 1700000001 } });
  await assert.rejects(
    () => live.lock({ client: mockClient() }, { keyFile: BOB_KEY, swap: bobWrongIntent }),
    /pending_intent is "refund_btc", expected "lock_btc"/
  );
  await assert.rejects(
    () => live.lock({ client: mockClient() }, { keyFile: BOB_KEY, swap: bobWrongIntent, send: true, allowNoIntent: true }),
    /pending_intent is "refund_btc", expected "lock_btc"/
  );

  // Matching pending_intent succeeds on --send for lock, claim, and refund
  const cLock = mockClient();
  const bobLockIntent = writeBtcSwap('m31-lock-intent', { pendingIntent: { kind: 'lock_btc', created_at: 1700000001 } });
  const rLock = await live.lock({ client: cLock }, { keyFile: BOB_KEY, swap: bobLockIntent, send: true });
  assert.equal(rLock.sent, true);
  assert.equal(rLock.swap.pendingIntent, 'lock_btc');

  const f = fundedChain();
  const aliceRevealIntent = writeBtcSwap('m31-reveal-intent', {
    role: 'alice',
    phase: 'btc_locked',
    fundingTxid: f.txid,
    fundingVout: 0,
    pendingIntent: { kind: 'reveal_btc', created_at: 1700000002 },
  });
  const rClaim = await live.claim({ client: f.c }, { keyFile: ALICE_KEY, to: ALICE_DEST, secretFile: SECRET_FILE, swap: aliceRevealIntent, send: true });
  assert.equal(rClaim.sent, true);

  const fRef = fundedChain();
  fRef.c.state.tip = LOCKTIME;
  const bobRefundIntent = writeBtcSwap('m31-refund-intent', {
    role: 'bob',
    phase: 'btc_locked',
    fundingTxid: fRef.txid,
    fundingVout: 0,
    pendingIntent: { kind: 'refund_btc', created_at: 1700000003 },
  });
  const rRefund = await live.refund({ client: fRef.c }, { keyFile: BOB_KEY, to: BOB_ADDR, swap: bobRefundIntent, send: true });
  assert.equal(rRefund.sent, true);

  // parseArgs accepts the new M3.1 flags cleanly
  const pa = live.parseArgs(['lock', '--swap', 's.json', '--sats', '50000', '--lock-time', '200', '--script', 'aa', '--network', 'signet', '--allow-no-intent', '--send']);
  assert.equal(pa.args.sats, '50000');
  assert.equal(pa.args.lockTime, '200');
  assert.equal(pa.args.script, 'aa');
  assert.equal(pa.args.network, 'signet');
  assert.equal(pa.args.allowNoIntent, true);
});

test('M3.1 byte-for-byte P2WSH & BtcSwapFile parity with Rust swap-cli btc', async (t) => {
  const { execFileSync } = require('child_process');
  const bin = path.resolve(__dirname, '../../swap-cli/target/debug/swap-cli');
  if (!fs.existsSync(bin)) {
    t.skip(`swap-cli binary not built at ${bin}`);
    return;
  }
  const parityDir = fs.mkdtempSync(path.join(tmp, 'rust-parity-'));
  const aliceSwap = path.join(parityDir, 'alice.btc.swap.json');
  const bobSwap = path.join(parityDir, 'bob.btc.swap.json');
  const bundleFile = path.join(parityDir, 'bundle.json');
  const regFile = path.join(parityDir, 'reg.txt');
  const passFile = path.join(parityDir, 'pass.txt');
  fs.writeFileSync(passFile, 'rust-js-parity-passphrase-123\n', { mode: 0o600 });

  // Valid Parano1d bech32 addresses (from design section 0 / Cast)
  const ALICE_NOID = 'o1lqvrmvsyl7mkt3cptkz3c965ujt5ce6mjawxwwxe7mgn36mjzt8sn69xw2';
  const BOB_NOID = 'o125qayvgtmvqnlhqmqwe08dza3acaax5mct3u5h4uen3qtrds3jfset7wlk';

  const aliceOut = JSON.parse(
    execFileSync(bin, [
      'btc', 'new-alice',
      '--out', aliceSwap,
      '--bundle', bundleFile,
      '--profile', 'btc-signet',
      '--sats', String(UTXO_VALUE),
      '--alice-btc-pubkey', H.ALICE_PUB_HEX,
      '--bob-btc-pubkey', H.BOB_PUB_HEX,
      '--alice-noid', ALICE_NOID,
      '--bob-noid', BOB_NOID,
      '--amount-micronoid', '10000000',
      '--fee-estimate', '5800',
      '--h-create', '300000',
      '--locktime', String(LOCKTIME),
      '--passphrase-file', passFile,
      '--registry', regFile,
    ], { encoding: 'utf8' })
  );

  // Verify JS rebuilds identical P2WSH script & address from Rust's generated hashlock!
  const jsRs = htlc.buildRedeemScript({
    hashlock: aliceOut.hashlock,
    alicePubkey: H.ALICE_PUB_HEX,
    bobPubkey: H.BOB_PUB_HEX,
    locktime: LOCKTIME,
  });
  const jsAddr = htlc.p2wshAddress(jsRs, 'signet');
  assert.equal(aliceOut.redeem_script_hex, jsRs.toString('hex'));
  assert.equal(aliceOut.p2wsh_address, jsAddr);

  // Bob ingests Alice's Rust bundle; HIGH-1 ensures lock_btc is refused before equiv_verified + noid_funded_final!
  const regBob = path.join(parityDir, 'reg-bob.txt');
  const receiptFile = path.join(parityDir, 'equiv.receipt');
  fs.writeFileSync(receiptFile, 'parity-receipt-bytes');
  const fakeEquiv = path.join(parityDir, 'fake-equiv-prove');
  fs.writeFileSync(
    fakeEquiv,
    '#!/bin/sh\necho "OK: exists m with sha256(m) = H and Addr(m) = A"\necho "image id: 3db04660b47ca7edb887ad08561640db73aa936ab527d2ba5fd967bac1233027"\n',
    { mode: 0o755 }
  );
  if (process.platform !== 'win32') fs.chmodSync(fakeEquiv, 0o755);

  execFileSync(bin, [
    'btc', 'new-bob',
    '--bundle', bundleFile,
    '--out', bobSwap,
    '--profile', 'btc-signet',
    '--sats', String(UTXO_VALUE),
    '--amount-micronoid', '10000000',
    '--bob-noid', BOB_NOID,
    '--alice-btc-pubkey', H.ALICE_PUB_HEX,
    '--bob-btc-pubkey', H.BOB_PUB_HEX,
    '--locktime', String(LOCKTIME),
    '--receipt', receiptFile,
    '--equiv-prove', fakeEquiv,
    '--registry', regBob,
  ], { encoding: 'utf8' });

  // Before Parano1d funding is final, BOTH `btc intent set --kind lock_btc` AND `live.lock` MUST refuse (HIGH-1)!
  assert.throws(() => execFileSync(bin, ['btc', 'intent', 'set', '--swap', bobSwap, '--kind', 'lock_btc'], { stdio: 'pipe' }));
  await assert.rejects(() => live.lock({ client: mockClient() }, { keyFile: BOB_KEY, swap: bobSwap }), /noid_funded_final is not true/);

  // Advance Bob legitimately to phase=noid_funded + noid_funded_final=true via two Rust `btc tick --write` ticks!
  const bobParsed = JSON.parse(fs.readFileSync(bobSwap, 'utf8'));
  const openingHex = bobParsed.public.contract_opening_hex;
  const nowSec = 1700000200;
  const mkNoidFix = (p, tipH) => {
    fs.writeFileSync(p, JSON.stringify({
      description: 'parity noid fixture',
      calls: [
        { method: 'paranoid_blockCount', result: tipH },
        { method: 'paranoid_getEpochAnchor', result: '33'.repeat(32) },
        { method: 'paranoid_estimateFeeDetailed', result: { fee_micronoid: 5800, breakdown: { relay_floor: 5800 } } },
        { method: 'paranoid_getMempoolStats', result: { fee_floor: 5800 } },
        { method: 'paranoid_getMempoolInfo', result: { txs: [] } },
        { method: 'paranoid_getBlockHeader', result: { timestamp: nowSec - 10 } },
        { method: 'paranoid_getObjectInstances', params: [openingHex, 0, 16], result: { height: tipH, slots: [{ slot_index: 7, value: 10000000, creation_id: 99, empty: false }], next_slot: null } },
        { method: 'paranoid_getObjectStatus', params: [openingHex, 7], result: { matches_opening: true, active_authority: 'o1claim', tip_height: tipH } },
      ],
    }));
  };
  const noid1 = path.join(parityDir, 'noid1.json');
  const noid2 = path.join(parityDir, 'noid2.json');
  const btc1 = path.join(parityDir, 'btc1.json');
  const btc2 = path.join(parityDir, 'btc2.json');
  const btcSnap = {
    genesis_hash: '00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6',
    tip_height: LOCKTIME - 15,
    tip_hash: 'aa'.repeat(32),
    tip_time: nowSec - 60,
    observed_at: nowSec,
    lock: { status: 'missing' },
    fee_rate_sat_vb: 3,
  };
  fs.writeFileSync(btc1, JSON.stringify(btcSnap));
  fs.writeFileSync(btc2, JSON.stringify(btcSnap));
  mkNoidFix(noid1, 300005);
  mkNoidFix(noid2, 300005);
  execFileSync(bin, ['btc', 'tick', '--swap', bobSwap, '--noid-fixture', noid1, '--noid-fixture-2', noid2, '--btc-fixture', btc1, '--btc-fixture-2', btc2, '--now', String(nowSec), '--write'], { encoding: 'utf8' });
  mkNoidFix(noid1, 300023);
  mkNoidFix(noid2, 300023);
  execFileSync(bin, ['btc', 'tick', '--swap', bobSwap, '--noid-fixture', noid1, '--noid-fixture-2', noid2, '--btc-fixture', btc1, '--btc-fixture-2', btc2, '--now', String(nowSec), '--write'], { encoding: 'utf8' });

  execFileSync(bin, ['btc', 'intent', 'set', '--swap', bobSwap, '--kind', 'lock_btc'], { encoding: 'utf8' });

  // Pass Bob's real Rust-generated BtcSwapFile directly into live.js lock --send with ZERO script/sats/locktime flags!
  const c = mockClient();
  const locked = await live.lock({ client: c }, { keyFile: BOB_KEY, swap: bobSwap, send: true });
  assert.equal(locked.sent, true);
  assert.equal(locked.address, aliceOut.p2wsh_address);
  assert.equal(locked.witnessScript, aliceOut.redeem_script_hex);
  assert.equal(locked.amountSats, UTXO_VALUE);
  assert.equal(locked.locktime, LOCKTIME);
  assert.equal(locked.swap.pendingIntent, 'lock_btc');
  assert.equal(locked.swap.equivVerified, true);
  assert.equal(locked.swap.noidFundedFinal, true);
});

// ================================================================ Milestone 3 / v0.6.0: Bitcoin MAINNET in scripts/live.js
// Mainnet is enabled via BTC_MAINNET_ENABLED = true (src/network.js). All tests below stay completely offline (mock hosts / local offline commands).

const { spawnSync } = require('child_process');
const netmod = require('../src/network');
const LIVE_JS = path.join(__dirname, '..', 'scripts', 'live.js');

// ---- fixtures: keys, script, chain
const TIPM = 880000;
const LOCKTIME_M = TIPM + 24;
const mkKey = (byte) => htlc.keyPairFromPrivateKey(Buffer.alloc(32, byte), 'mainnet');
const ALICE_M = mkKey(0x11);
const BOB_M = mkKey(0x22);
const SECRET_M = sha256(Buffer.from('noid-swap btc live.test.js MAINNET mock secret'));
const HASHLOCK_M = hex(sha256(SECRET_M));
const RS_M = htlc.buildRedeemScript({ hashlock: HASHLOCK_M, alicePubkey: hex(ALICE_M.publicKey), bobPubkey: hex(BOB_M.publicKey), locktime: LOCKTIME_M });
const HTLC_ADDR_M = htlc.p2wshAddress(RS_M, 'mainnet');
const BOB_ADDR_M = fund.p2wpkh(BOB_M.publicKey, 'mainnet').address;
const ALICE_ADDR_M = fund.p2wpkh(ALICE_M.publicKey, 'mainnet').address;
const DEST_M = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'; // BIP-173 mainnet P2WPKH example
const BOB_UTXOS_M = [{ txid: 'aa'.repeat(32), vout: 0, value: 30_000_000, confirmed: true, blockHeight: TIPM - 10 }];
const BOB_KEY_M = path.join(tmp, 'bob-main.key');
const ALICE_KEY_M = path.join(tmp, 'alice-main.key');
const SECRET_FILE_M = path.join(tmp, 'secret-main.txt');
writeKeyFile(BOB_KEY_M, BOB_M.toWIF() + '\n');
writeKeyFile(ALICE_KEY_M, ALICE_M.toWIF() + '\n');
fs.writeFileSync(SECRET_FILE_M, '0x' + hex(SECRET_M) + '\n', { mode: 0o600 });

const MAIN = { network: 'mainnet', allowMainnetForTest: true };

/** In-memory MAINNET: two mock hosts (a one-host client is refused), a client that declares network 'mainnet'. */
function mockMainnetClient(state = {}) {
  const c = mockClient({ tip: TIPM, utxos: { [BOB_ADDR_M]: BOB_UTXOS_M }, fee: 40, ...state });
  c.network = 'mainnet';
  c.base = 'https://mock-a.example/api';
  c.fallback = 'https://mock-b.example/api';
  c.hosts = [c.base, c.fallback];
  c.initialHostCount = 2;
  c.verifyChain = async (expected, opts) => {
    c.state.verifyCalls = (c.state.verifyCalls || 0) + 1;
    c.state.verifyArgs = [expected, opts];
    if (c.state.wrongChain) throw new Error('API host https://mock-a.example/api reports genesis 00000008819873e9, not the mainnet genesis');
    return { genesis: expected, verified: c.hosts.slice(), dropped: [] };
  };
  return c;
}
const mctx = (c, extra = {}) => ({ client: c, ...MAIN, ...extra });
function fundedChainM(opts = {}) {
  const c = mockMainnetClient();
  const f = fund.buildFundingTx({ keyPair: BOB_M, utxos: BOB_UTXOS_M, witnessScript: RS_M, amount: 100000, feeRate: 2, network: 'mainnet' });
  const txid = mine(c, f.hex, { height: TIPM - 3, ...opts });
  return { c, txid, vout: 0, value: 100000, fundingHex: f.hex };
}
const scriptArgsM = { witnessScript: hex(RS_M) };
const lockArgsM = { keyFile: BOB_KEY_M, hashlock: HASHLOCK_M, alicePubkey: hex(ALICE_M.publicKey), locktime: String(LOCKTIME_M), amountSats: '100000' };
const claimArgsM = { keyFile: ALICE_KEY_M, to: DEST_M, secretFile: SECRET_FILE_M, ...scriptArgsM };
const refundArgsM = { keyFile: BOB_KEY_M, to: BOB_ADDR_M, ...scriptArgsM };
const claimAtM = (f, extra = {}) => ({ ...claimArgsM, txid: f.txid, vout: '0', ...extra });
const refundAtM = (f, extra = {}) => ({ ...refundArgsM, txid: f.txid, vout: '0', ...extra });
function pendingClaimM(f, { rate = 3 } = {}) {
  const b = htlc.buildClaimTx({ redeemScript: RS_M, utxo: { txid: f.txid, vout: 0, value: 100000 }, destination: DEST_M, network: 'mainnet', preimage: SECRET_M, keyPair: ALICE_M, feeRate: rate });
  const id = mine(f.c, b.hex, { confirmed: false });
  f.c.state.outspends[`${f.txid}:0`] = { spent: true, txid: id, vin: 0, confirmed: false, blockHeight: null };
  return { ...b, id };
}

const MAINNET_DISABLED = /MAINNET_DISABLED.*BTC_MAINNET_ENABLED = false/s;

// ---- spawned CLI: mainnet enabled in v0.6.0 with explicit selection, conflict refusal, and strict guardrails
function runCli(args, env = {}) {
  const base = { PATH: process.env.PATH, HOME: process.env.HOME || os.tmpdir(), BTC_API_URL: 'http://127.0.0.1:1/signet/api', BTC_API_FALLBACK_URL: '' };
  return spawnSync(process.execPath, [LIVE_JS, ...args], { encoding: 'utf8', env: { ...base, ...env }, timeout: 30000 });
}

test('M3 CLI: mainnet enabled via --network mainnet or BTC_NETWORK=mainnet|bitcoin; conflicts and cross-network endpoints refused', () => {
  // Offline `address` works on mainnet via --network mainnet, BTC_NETWORK=mainnet, BTC_NETWORK=bitcoin, or matching both
  const addrArgs = ['address', '--hashlock', HASHLOCK_M, '--alice-pubkey', hex(ALICE_M.publicKey), '--bob-pubkey', hex(BOB_M.publicKey), '--locktime', String(LOCKTIME_M)];
  const outs = [
    runCli([...addrArgs, '--network', 'mainnet']),
    runCli([...addrArgs, '--network', 'MAINNET']),
    runCli([...addrArgs, '--network', ' mainnet ']),
    runCli(addrArgs, { BTC_NETWORK: 'mainnet' }),
    runCli(addrArgs, { BTC_NETWORK: 'MAINNET' }),
    runCli(addrArgs, { BTC_NETWORK: 'bitcoin' }),
    runCli([...addrArgs, '--network', 'mainnet'], { BTC_NETWORK: 'mainnet' }),
    runCli([...addrArgs, '--network', 'mainnet'], { BTC_NETWORK: 'bitcoin' }),
  ].map((r) => {
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  });
  for (const o of outs) {
    assert.equal(o.network, 'mainnet');
    assert.equal(o.address, HTLC_ADDR_M);
    assert.match(o.address, /^bc1q/);
  }

  // Offline `keygen` on mainnet writes a 0x80 WIF (K/L) and outputs a bc1q... address
  const keyOut = path.join(tmp, 'cli-mainnet-keygen.key');
  const kg = runCli(['keygen', '--network', 'mainnet', '--out', keyOut]);
  assert.equal(kg.status, 0, kg.stderr);
  const kgJson = JSON.parse(kg.stdout);
  assert.equal(kgJson.network, 'mainnet');
  assert.match(kgJson.address, /^bc1q/);
  assert.match(fs.readFileSync(keyOut, 'utf8'), /^[KL]/);

  // Conflicting BTC_NETWORK and --network MUST be refused both ways
  const conflicts = [
    { args: ['address', ...addrArgs.slice(1), '--network', 'signet'], env: { BTC_NETWORK: 'mainnet' } },
    { args: ['address', ...addrArgs.slice(1), '--network', 'signet'], env: { BTC_NETWORK: 'bitcoin' } },
    { args: ['address', ...addrArgs.slice(1), '--network', 'mainnet'], env: { BTC_NETWORK: 'signet' } },
    { args: ['address', ...addrArgs.slice(1), '--network', 'mainnet'], env: { BTC_NETWORK: 'testnet' } },
  ];
  for (const { args, env } of conflicts) {
    const r = runCli(args, env);
    assert.notEqual(r.status, 0, JSON.stringify({ args, env }));
    assert.match(r.stderr, /disagrees/, r.stderr);
    assert.equal(r.stdout, '');
  }

  // Mainnet API commands refuse a signet endpoint URL before touching the network
  const badApi = runCli(['tip', '--network', 'mainnet'], { BTC_API_URL: 'https://mempool.space/signet/api', BTC_API_FALLBACK_URL: 'https://blockstream.info/api' });
  assert.notEqual(badApi.status, 0);
  assert.match(badApi.stderr, /not a mainnet endpoint/);

  // Mainnet API commands refuse single-host configuration (BTC_API_FALLBACK_URL="") and fail closed
  const singleApi = runCli(['tip', '--network', 'mainnet'], { BTC_API_URL: 'http://127.0.0.1:1/api', BTC_API_FALLBACK_URL: '' });
  assert.notEqual(singleApi.status, 0);
  assert.match(singleApi.stderr, /chain check failed|need at least 2 distinct verified mainnet explorers/);

  // Mainnet CLI refuses forbidden claim flags (--ignore-cutoff) before touching any network
  const badClaim = runCli(
    ['claim', '--network', 'mainnet', '--key-file', ALICE_KEY_M, '--secret-file', SECRET_FILE_M, '--to', DEST_M, '--txid', 'ab'.repeat(32), '--vout', '0', '--witness-script', hex(RS_M), '--ignore-cutoff'],
    { BTC_API_URL: 'http://127.0.0.1:1/api', BTC_API_FALLBACK_URL: 'http://127.0.0.1:2/api' }
  );
  assert.notEqual(badClaim.status, 0);
  assert.match(badClaim.stderr, /--ignore-cutoff/);

  // Mainnet CLI refuses signet WIF / signet address / forbidden claim flags without printing key material
  const badKey = runCli(
    ['lock', '--network', 'mainnet', '--key-file', BOB_KEY, '--hashlock', HASHLOCK_M, '--alice-pubkey', hex(ALICE_M.publicKey), '--locktime', String(LOCKTIME_M), '--amount-sats', '100000'],
    { BTC_API_URL: 'http://127.0.0.1:1/api', BTC_API_FALLBACK_URL: 'http://127.0.0.1:2/api' }
  );
  assert.notEqual(badKey.status, 0);
  assert.ok(!badKey.stderr.includes(H.bob.toWIF()) && !badKey.stderr.includes(BOB_M.toWIF()));
});

test('M3 CLI: other networks are refused, signet stays the default and still works offline', () => {
  for (const net of ['testnet', 'regtest', 'bitcoin', 'liquid', '']) {
    const r = runCli(['tip', '--network', net]);
    assert.notEqual(r.status, 0, net);
    assert.match(r.stderr, /unsupported network|needs a value/, net);
  }
  for (const v of ['regtest', 'liquid', 'foo']) {
    const r = runCli(['tip'], { BTC_NETWORK: v });
    assert.notEqual(r.status, 0, v);
    assert.match(r.stderr, /must be signet or mainnet/, v);
  }
  // signet (default, explicit flag, and the signet/testnet spellings of BTC_NETWORK) runs the offline `address` command
  const addrArgs = ['address', '--hashlock', HASHLOCK, '--alice-pubkey', H.ALICE_PUB_HEX, '--bob-pubkey', H.BOB_PUB_HEX, '--locktime', String(LOCKTIME)];
  const outs = [
    runCli(addrArgs),
    runCli([...addrArgs, '--network', 'signet']),
    runCli([...addrArgs, '--network', 'Signet']),
    runCli(addrArgs, { BTC_NETWORK: 'signet' }),
    runCli(addrArgs, { BTC_NETWORK: 'testnet' }),
  ].map((r) => {
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  });
  for (const o of outs) {
    assert.equal(o.network, 'signet');
    assert.match(o.address, /^tb1q/);
    assert.equal(o.address, outs[0].address);
  }
  // keygen without a network flag is still a signet key
  const out = path.join(tmp, 'cli-signet-keygen.key');
  const k = runCli(['keygen', '--out', out]);
  assert.equal(k.status, 0, k.stderr);
  assert.equal(JSON.parse(k.stdout).network, 'signet');
  assert.match(fs.readFileSync(out, 'utf8'), /^c/);
});

// ---- the exported functions: mainnet works directly when BTC_MAINNET_ENABLED = true, while ctx/args conflicts & bad networks remain refused
test('M3 command functions: mainnet works without allowMainnetForTest in v0.6.0; ctx/args conflicts and unsupported networks are refused', async () => {
  const c = mockMainnetClient();
  assert.equal((await live.tip({ client: c, network: 'mainnet' }, {})).network, 'mainnet');
  assert.equal((await live.tip({ client: c }, { network: 'mainnet' })).network, 'mainnet');
  const mainKeyOut = path.join(tmp, 'fn-main.key');
  const kg = await live.keygen({ network: 'mainnet' }, { out: mainKeyOut });
  assert.equal(kg.network, 'mainnet');
  assert.match(kg.address, /^bc1q/);
  assert.match(fs.readFileSync(mainKeyOut, 'utf8'), /^[KL]/);
  const ad = await live.address({ network: 'mainnet' }, { hashlock: HASHLOCK_M, alicePubkey: hex(ALICE_M.publicKey), bobPubkey: hex(BOB_M.publicKey), locktime: String(LOCKTIME_M) });
  assert.equal(ad.network, 'mainnet');
  assert.equal(ad.address, HTLC_ADDR_M);
  // ctx and args must agree on the network
  await assert.rejects(() => live.tip({ client: mockClient(), network: 'signet' }, { network: 'mainnet' }), /disagrees with the network of this run/);
  await assert.rejects(() => live.tip({ client: mockMainnetClient(), network: 'mainnet' }, { network: 'signet' }), /disagrees with the network of this run/);
  // other names are unsupported even with allowMainnetForTest
  for (const bad of ['testnet', 'regtest', 'bitcoin']) {
    await assert.rejects(() => live.tip({ client: mockClient(), network: bad, allowMainnetForTest: true }, {}), /unsupported network/, bad);
  }
  // signet keeps working as default and with 'signet' spelled either way
  assert.equal((await live.tip({ client: mockClient() })).network, 'signet');
  assert.equal((await live.tip({ client: mockClient(), network: 'signet' })).network, 'signet');
  assert.equal((await live.tip({ client: mockClient() }, { network: 'SIGNET' })).network, 'signet');
});

// ---- client guard: network match, two hosts, pinned genesis
test('M3 mainnet client guard: two verified hosts ALWAYS, the mainnet genesis, a client built for mainnet, mainnet-shaped URLs', async () => {
  // happy path: one chain check, with the pinned mainnet genesis and requireDual forced
  const c = mockMainnetClient();
  const t = await live.tip(mctx(c), {});
  assert.equal(t.network, 'mainnet');
  assert.equal(t.tipHeight, TIPM);
  assert.equal(c.state.verifyArgs[0], netmod.BTC_MAINNET_GENESIS);
  assert.deepEqual(c.state.verifyArgs[1], { requireDual: true }, 'requireDual is forced on mainnet even though the caller did not ask');
  await live.tip(mctx(c), {});
  assert.equal(c.state.verifyCalls, 1, 'verified once per client');
  // signet still verifies with the pinned signet genesis and requireDual only when asked
  const sc = mockClient();
  sc.verifyChain = async (g, o) => { sc.state.verifyArgs = [g, o]; return { genesis: g, verified: [sc.base], dropped: [] }; };
  await live.tip({ client: sc }, {});
  assert.equal(sc.state.verifyArgs[0], netmod.BTC_SIGNET_GENESIS);
  assert.deepEqual(sc.state.verifyArgs[1], { requireDual: false });

  // single-host mainnet client: refused although --require-dual was NOT passed (and also when it is)
  const one = mockMainnetClient();
  one.hosts = [one.base];
  one.fallback = null;
  one.initialHostCount = 1;
  await assert.rejects(() => live.tip(mctx(one), {}), /need at least 2 distinct verified mainnet explorers, but only 1 verified/);
  await assert.rejects(() => live.lock(mctx(one), lockArgsM), /need at least 2 distinct verified mainnet explorers/);
  await assert.rejects(() => live.tip(mctx(one), { requireDual: true }), /need at least 2 distinct verified mainnet explorers/);
  // ... also when the client was already verified once
  const cached = mockMainnetClient();
  await live.tip(mctx(cached), {});
  cached.hosts = [cached.base];
  await assert.rejects(() => live.tip(mctx(cached), {}), /need at least 2 distinct verified mainnet explorers/);
  // a host that cannot be verified as mainnet: the chain check fails (and nothing else runs)
  const wrong = mockMainnetClient({ wrongChain: true });
  await assert.rejects(() => live.tip(mctx(wrong), {}), /chain check failed.*not the mainnet genesis/s);
  await assert.rejects(() => live.lock(mctx(wrong), lockArgsM), /chain check failed/);
  assert.deepEqual(wrong.state.broadcasts, []);

  // network of the client must match the network of the run, in both directions
  const signetClientOnMainnet = mockClient();
  signetClientOnMainnet.hosts = ['https://a.example/api', 'https://b.example/api'];
  await assert.rejects(() => live.tip(mctx(signetClientOnMainnet), {}), /no declared network, not mainnet/);
  const declaredSignet = mockMainnetClient();
  declaredSignet.network = 'signet';
  await assert.rejects(() => live.tip(mctx(declaredSignet), {}), /built for "signet", not mainnet/);
  const mainnetClientOnSignet = mockMainnetClient();
  await assert.rejects(() => live.tip({ client: mainnetClientOnSignet }, {}), /built for "mainnet", not signet/);
  // URL shape: a /signet/ (or testnet, regtest, liquid) base on a mainnet client, and a mainnet base on a signet client
  for (const bad of ['https://mock-a.example/signet/api', 'https://mock-a.example/testnet4/api', 'https://mock-a.example/regtest/api', 'https://mock-a.example/liquid/api']) {
    const b = mockMainnetClient();
    b.base = bad;
    b.hosts = [bad, 'https://mock-b.example/api'];
    await assert.rejects(() => live.tip(mctx(b), {}), /not a mainnet endpoint/, bad);
  }
  const fb = mockMainnetClient();
  fb.fallback = 'https://mock-b.example/signet/api';
  await assert.rejects(() => live.tip(mctx(fb), {}), /fallback API base URL.*not a mainnet endpoint/);
  const hostBad = mockMainnetClient();
  hostBad.hosts = [hostBad.base, 'https://mock-b.example/testnet/api'];
  await assert.rejects(() => live.tip(mctx(hostBad), {}), /API host URL.*not a mainnet endpoint/);
  const sigBase = mockClient();
  sigBase.base = 'https://mock.example/api';
  await assert.rejects(() => live.tip({ client: sigBase }, {}), /not a signet endpoint/);
});

// ---- keys and addresses
test('M3 mainnet keys: keygen writes a 0x80 WIF (bc1q), 0600; cross-network WIFs are refused both ways', async () => {
  const out = path.join(tmp, 'main-new.key');
  const r = await live.keygen(MAIN, { out });
  assert.equal(r.network, 'mainnet');
  assert.match(r.address, /^bc1q[0-9a-z]{38}$/);
  assert.match(r.pubkey, /^0[23][0-9a-f]{64}$/);
  const wif = fs.readFileSync(out, 'utf8').trim();
  assert.match(wif, /^[KL][1-9A-HJ-NP-Za-km-z]{51}$/, 'mainnet compressed WIF');
  assert.ok(!JSON.stringify(r).includes(wif), 'the private key is never in the output');
  if (process.platform !== 'win32') assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  const kp = live.loadKey(out, 'mainnet');
  assert.equal(hex(kp.publicKey), r.pubkey);
  assert.equal(fund.p2wpkh(kp.publicKey, 'mainnet').address, r.address);
  await assert.rejects(() => live.keygen(MAIN, { out }), /refusing to overwrite/);
  // a mainnet WIF is refused on signet (by default and by name), a signet WIF is refused on mainnet
  assert.throws(() => live.loadKey(out), /MAINNET private key/);
  assert.throws(() => live.loadKey(out, 'signet'), /MAINNET private key/);
  assert.throws(() => live.loadKey(ALICE_KEY, 'mainnet'), /SIGNET\/testnet private key/);
  assert.throws(() => live.loadKey(BOB_KEY, 'mainnet'), /SIGNET\/testnet private key/);
  // a mainnet-prefixed string with the signet version byte (or the reverse) cannot decode under the other network
  const signetPrefixed = path.join(tmp, 'sig-as-main.key');
  writeKeyFile(signetPrefixed, H.bob.toWIF() + '\n');
  assert.throws(() => live.loadKey(signetPrefixed, 'mainnet'), /not a mainnet WIF|SIGNET/);
  // an uncompressed mainnet key (prefix 5) is refused, garbage and a missing file too
  const unc = htlc.ECPair.fromPrivateKey(Buffer.alloc(32, 0x33), { network: bitcoin.networks.bitcoin, compressed: false }).toWIF();
  const uncFile = path.join(tmp, 'main-unc.key');
  writeKeyFile(uncFile, unc + '\n');
  assert.throws(() => live.loadKey(uncFile, 'mainnet'), /UNCOMPRESSED/);
  const garbage = path.join(tmp, 'main-garbage.key');
  writeKeyFile(garbage, 'hello world\n');
  assert.throws(() => live.loadKey(garbage, 'mainnet'), /does not contain a WIF/);
  assert.throws(() => live.loadKey(path.join(tmp, 'nope.key'), 'mainnet'), /not found/);
  // group/world-readable keys are refused on mainnet too
  if (process.platform !== 'win32') {
    const loose = path.join(tmp, 'main-loose.key');
    fs.writeFileSync(loose, BOB_M.toWIF() + '\n', { mode: 0o644 });
    fs.chmodSync(loose, 0o644);
    assert.throws(() => live.loadKey(loose, 'mainnet'), /insecure permissions/);
  }
  // a symbolic link to a perfectly good 0600 key is refused, on both networks (the permission check would judge the target, not the name given)
  const mainLink = path.join(tmp, 'main-link.key');
  const signetLink = path.join(tmp, 'signet-link.key');
  try {
    fs.symlinkSync(BOB_KEY_M, mainLink);
    fs.symlinkSync(BOB_KEY, signetLink);
    assert.throws(() => live.loadKey(mainLink, 'mainnet'), /is a symbolic link; refusing/);
    assert.throws(() => live.loadKey(signetLink), /is a symbolic link; refusing/);
    assert.throws(() => live.loadKey(signetLink, 'signet'), /is a symbolic link; refusing/);
    // a dangling link is a symlink refusal too, never a read
    const dangling = path.join(tmp, 'dangling.key');
    fs.symlinkSync(path.join(tmp, 'does-not-exist.key'), dangling);
    assert.throws(() => live.loadKey(dangling, 'mainnet'), /is a symbolic link; refusing/);
    // and the real files still load
    assert.equal(hex(live.loadKey(BOB_KEY_M, 'mainnet').publicKey), hex(BOB_M.publicKey));
    assert.equal(hex(live.loadKey(BOB_KEY).publicKey), H.BOB_PUB_HEX);
  } catch (e) {
    if (!e || (e.code !== 'EPERM' && e.code !== 'EACCES')) throw e; // a platform that cannot create symlinks
  }
  // networks other than signet / mainnet are not key networks
  assert.throws(() => live.loadKey(BOB_KEY_M, 'testnet4'), /unsupported network/);
  assert.throws(() => live.loadKey(BOB_KEY_M, 'regtest'), /unsupported network/);
});

test('M3 assertAddressForNetwork: mainnet is strictly single-case bc1 (BIP-173/350); tb1, bcrt1, legacy and mixed case are refused; signet unchanged', () => {
  const A = live.assertAddressForNetwork;
  // accepted: bech32 P2WPKH/P2WSH, bech32m taproot, all-uppercase
  assert.equal(A('x', DEST_M, 'mainnet'), DEST_M);
  assert.equal(A('x', DEST_M.toUpperCase(), 'mainnet'), DEST_M);
  assert.equal(A('x', ` ${HTLC_ADDR_M} `, 'mainnet'), HTLC_ADDR_M);
  assert.equal(A('x', 'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0', 'mainnet'), 'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0');
  // refused on mainnet
  const refused = [
    ['tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx', /signet\/testnet\/regtest address/],
    ['TB1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KXPJZSX', /signet\/testnet\/regtest address/],
    ['bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080', /signet\/testnet\/regtest address/],
    ['1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2', /legacy \(base58\)/],
    ['3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy', /legacy \(base58\)/],
    ['mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn', /legacy \(base58\)/],
    ['2N2JD6wb56AfK4tfmM6PwdVmoYk2dCKf4Br', /legacy \(base58\)/],
    ['nipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn', /legacy \(base58\)/],
    ['bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3T4', /mixes upper and lower case/],
    ['Bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', /mixes upper and lower case/],
    ['bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5', /not a valid mainnet address/], // bad checksum
    ['bc1', /not a valid mainnet address|not a mainnet bech32/],
    ['hello', /not a mainnet bech32/],
    ['', /not a mainnet bech32/],
    [42, /not an address/],
    [null, /not an address/],
  ];
  for (const [bad, re] of refused) assert.throws(() => A('--to', bad, 'mainnet'), re, String(bad));
  // signet: unchanged (including the by-name refusals of mainnet / regtest / legacy)
  assert.equal(A('x', 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx', 'signet'), 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx');
  assert.equal(A('x', 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'), 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx', 'signet is the default');
  assert.throws(() => A('x', DEST_M, 'signet'), /MAINNET address/);
  assert.throws(() => A('x', 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080', 'signet'), /regtest address/);
  assert.throws(() => A('x', 'mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn', 'signet'), /legacy testnet/);
  assert.throws(() => A('x', DEST_M, 'regtest'), /unsupported network/);
  assert.throws(() => A('x', DEST_M, 'testnet'), /unsupported network/);
});

// ---- the whole mainnet lifecycle against two mock mainnet hosts
test('M3 mock-mainnet lifecycle: keygen, address, balance, tip, lock (dry run, --send, --lock-record), status, claim (dry run, --send, --replace), refund (dry run, --send), sweep', async () => {
  const c = mockMainnetClient();
  // address / balance / tip
  const a = await live.address(MAIN, { hashlock: HASHLOCK_M, alicePubkey: hex(ALICE_M.publicKey), bobPubkey: hex(BOB_M.publicKey), locktime: String(LOCKTIME_M) });
  assert.equal(a.network, 'mainnet');
  assert.equal(a.address, HTLC_ADDR_M);
  assert.match(a.address, /^bc1q/);
  assert.equal(a.witnessScript, hex(RS_M));
  const bal = await live.balance(mctx(c), { address: BOB_ADDR_M });
  assert.equal(bal.network, 'mainnet');
  assert.equal(bal.confirmedSats, 30_000_000);
  assert.equal(bal.tipHeight, TIPM);
  await assert.rejects(() => live.balance(mctx(c), { address: 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx' }), /signet\/testnet\/regtest address/);
  assert.equal((await live.tip(mctx(c), {})).network, 'mainnet');

  // lock: dry run builds + self-checks and sends nothing; default max fee rate is the MAINNET 200
  const dry = await live.lock(mctx(c), lockArgsM);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.sent, false);
  assert.equal(dry.network, 'mainnet');
  assert.equal(dry.address, HTLC_ADDR_M);
  assert.equal(dry.from, BOB_ADDR_M);
  assert.equal(dry.feeRate, 40);
  assert.equal(dry.maxFeeRate, 200);
  assert.equal(dry.claimCutoffHeight, LOCKTIME_M - 6);
  assert.deepEqual(c.state.broadcasts, []);
  const dtx = bitcoin.Transaction.fromHex(dry.hex);
  assert.equal(hex(dtx.outs[0].script), hex(htlc.p2wshScriptPubKey(RS_M)));
  assert.equal(bitcoin.address.fromOutputScript(dtx.outs[1].script, bitcoin.networks.bitcoin), BOB_ADDR_M, 'change goes to Bob on mainnet');
  assert.ok(fund.checkFundingTx(dry.hex, { pubkey: BOB_M.publicKey, inputValues: [30_000_000] }).ok);
  assert.ok(!JSON.stringify(dry).includes(BOB_M.toWIF()));

  // lock --send with a lock record: exactly the dry-run hex, once; a second --send is a double lock
  const rec = path.join(tmp, 'main-lock.sent');
  const sent = await live.lock(mctx(c), { ...lockArgsM, send: true, lockRecord: rec });
  assert.equal(sent.sent, true);
  assert.deepEqual(c.state.broadcasts, [dry.hex]);
  assert.equal(JSON.parse(fs.readFileSync(rec, 'utf8')).status, 'sent');
  assert.equal(JSON.parse(fs.readFileSync(rec, 'utf8')).hashlock, HASHLOCK_M);
  await assert.rejects(() => live.lock(mctx(c), { ...lockArgsM, send: true, lockRecord: rec }), /refusing double-lock: lock record already exists/);
  assert.equal(c.state.broadcasts.length, 1);

  // the funding is mined: status (unconfirmed, then claimable), then claim
  const f = fundedChainM();
  const s0 = await live.status(mctx(f.c), { txid: f.txid, vout: '0', ...scriptArgsM });
  assert.equal(s0.network, 'mainnet');
  assert.equal(s0.funded, true);
  assert.equal(s0.confirmations, 4);
  assert.equal(s0.state, 'funded (claimable)');
  assert.equal(s0.address, HTLC_ADDR_M);
  const cd = await live.claim(mctx(f.c), claimAtM(f));
  assert.equal(cd.dryRun, true);
  assert.equal(cd.network, 'mainnet');
  assert.equal(cd.to, DEST_M);
  assert.equal(cd.feeRate, 40);
  assert.deepEqual(f.c.state.broadcasts, []);
  assert.equal(hex(extractPreimage(cd.hex, { hashlock: HASHLOCK_M })), hex(SECRET_M));
  const { hex: _claimHex, ...claimRest } = cd;
  assert.ok(!JSON.stringify(claimRest).includes(hex(SECRET_M)), 'the secret is only inside the hex');
  assert.ok(!JSON.stringify(cd).includes(ALICE_M.toWIF()));
  const cs = await live.claim(mctx(f.c), claimAtM(f, { send: true }));
  assert.equal(cs.sent, true);
  assert.deepEqual(f.c.state.broadcasts, [cd.hex]);

  // claim --replace of a pending claim: the same spend at a higher fee (BIP-125)
  const p = fundedChainM();
  const old = pendingClaimM(p, { rate: 3 });
  const rep = await live.claim(mctx(p.c), claimAtM(p, { replace: true }));
  assert.equal(rep.replace, true);
  assert.equal(rep.network, 'mainnet');
  assert.equal(rep.feeRate, 40);
  assert.ok(rep.fee > 100000 - Number(bitcoin.Transaction.fromHex(old.hex).outs[0].value));
  const repSent = await live.claim(mctx(p.c), claimAtM(p, { replace: true, send: true }));
  assert.equal(repSent.sent, true);
  // ... and past T_b - 6 it still works (the secret is already public) with the warning, while a plain claim there is refused
  p.c.state.tip = LOCKTIME_M - 5;
  const late = await live.claim(mctx(p.c), claimAtM(p, { replace: true }));
  assert.match(late.warnings.join(' '), /replacing already-public claim past T_b - 6/);
  const plainLate = fundedChainM();
  plainLate.c.state.tip = LOCKTIME_M - 5;
  await assert.rejects(() => live.claim(mctx(plainLate.c), claimAtM(plainLate)), /past the claim cutoff/);

  // a claim status on the mempool spend extracts the preimage hash (no secret) on mainnet
  const sp = await live.status(mctx(p.c), { txid: p.txid, vout: '0', ...scriptArgsM });
  assert.equal(sp.spent, true);
  assert.equal(sp.spend.branch, 'claim');
  assert.equal(sp.preimageFound, true);
  assert.equal(sp.preimageHash, '0x' + HASHLOCK_M);
  assert.equal(sp.preimage, null);

  // refund: too early is refused; at the locktime the dry run builds, --send broadcasts once
  const rf = fundedChainM();
  await assert.rejects(() => live.refund(mctx(rf.c), refundAtM(rf)), /too early: locktime/);
  rf.c.state.tip = LOCKTIME_M;
  const rd = await live.refund(mctx(rf.c), refundAtM(rf));
  assert.equal(rd.dryRun, true);
  assert.equal(rd.branch, 'refund');
  assert.equal(rd.network, 'mainnet');
  assert.equal(rd.to, BOB_ADDR_M);
  assert.deepEqual(rf.c.state.broadcasts, []);
  const rs = await live.refund(mctx(rf.c), refundAtM(rf, { send: true }));
  assert.equal(rs.sent, true);
  assert.deepEqual(rf.c.state.broadcasts, [rd.hex]);
  assert.ok(!JSON.stringify(rd).includes(BOB_M.toWIF()));

  // sweep (dry run + --send), watch, broadcast
  const sw = mockMainnetClient();
  const sd = await live.sweep(mctx(sw), { keyFile: BOB_KEY_M, to: DEST_M });
  assert.equal(sd.dryRun, true);
  assert.equal(sd.network, 'mainnet');
  assert.equal(sd.to, DEST_M);
  assert.equal(sd.maxFeeRate, 200);
  await assert.rejects(() => live.sweep(mctx(sw), { keyFile: BOB_KEY_M, to: 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx' }), /signet\/testnet\/regtest address/);
  await assert.rejects(() => live.sweep(mctx(sw), { keyFile: ALICE_KEY, to: DEST_M }), /SIGNET\/testnet private key/);
  const ss = await live.sweep(mctx(sw), { keyFile: BOB_KEY_M, to: DEST_M, send: true });
  assert.equal(ss.sent, true);
  assert.deepEqual(sw.state.broadcasts, [sd.hex]);
  const w = await live.watch(mctx(f.c, { sleep: async () => {}, log: () => {} }), { txid: f.txid, vout: '0', maxPolls: '2', ...scriptArgsM });
  assert.equal(w.network, 'mainnet');
  assert.equal(w.watch.stoppedBecause, 'max-polls reached');
  const b = await live.broadcast(mctx(mockMainnetClient()), { hex: dry.hex });
  assert.equal(b.network, 'mainnet');
  assert.equal(b.outputs[0].address, HTLC_ADDR_M);
  assert.equal(b.outputs[1].address, BOB_ADDR_M);
});

// ---- the same mainnet commands through the REAL esplora client over two fake hosts (the dual-explorer code paths run)
const NOWM = 1793817000;
const MN_HOSTS = ['https://mempool.space/api', 'https://blockstream.info/api'];
const TIPM_HASH = '00000000000000000002a7c4c1e48d76c5a37902165a270156b7a8d72728a054';

/** One shared in-memory mainnet behind two hosts; `hostBehaviour[host]` can make a host fail, lie about its genesis or serve another tip. */
function fakeMainnetExplorer(over = {}) {
  const st = {
    tip: TIPM, utxos: { [BOB_ADDR_M]: BOB_UTXOS_M }, txs: {}, hexes: {}, outspends: {}, addrTx: {}, fee: 40, broadcasts: [],
    hostBehaviour: {}, calls: [], ...over,
  };
  const fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    const host = MN_HOSTS.find((h) => url.startsWith(h));
    const p = url.slice(host.length);
    st.calls.push(`${method} ${host.includes('mempool') ? 'A' : 'B'} ${p}`);
    const beh = st.hostBehaviour[host] || {};
    if (beh.down) throw new TypeError('fetch failed (mock transport error)');
    const respond = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
    let m;
    if (method === 'POST' && p === '/tx') {
      const id = bitcoin.Transaction.fromHex(init.body).getId();
      st.broadcasts.push({ host, hex: init.body });
      return respond(id);
    }
    if (p === '/block-height/0') return respond(beh.genesis || netmod.BTC_MAINNET_GENESIS);
    if (p === '/blocks/tip/height') return respond(String(beh.tip !== undefined ? beh.tip : st.tip));
    if (p === '/blocks/tip/hash') return respond(TIPM_HASH);
    if (p === `/block/${TIPM_HASH}`) return respond({ id: TIPM_HASH, height: beh.tip !== undefined ? beh.tip : st.tip, timestamp: NOWM - 60, previousblockhash: '00'.repeat(32) });
    if ((m = /^\/address\/([0-9a-z]+)\/utxo$/.exec(p))) {
      return respond((st.utxos[m[1]] || []).map((u) => ({ txid: u.txid, vout: u.vout, value: u.value, status: u.confirmed ? { confirmed: true, block_height: u.blockHeight } : { confirmed: false } })));
    }
    if ((m = /^\/address\/([0-9a-z]+)$/.exec(p))) return respond({ chain_stats: { tx_count: st.addrTx[m[1]] || 0 }, mempool_stats: { tx_count: 0 } });
    if (p === '/fee-estimates') return respond({ 1: st.fee + 5, 2: st.fee, 3: st.fee - 5 });
    if ((m = /^\/tx\/([0-9a-f]{64})$/.exec(p))) return st.txs[m[1]] ? respond(st.txs[m[1]]) : respond('Transaction not found', 404);
    if ((m = /^\/tx\/([0-9a-f]{64})\/hex$/.exec(p))) return st.hexes[m[1]] ? respond(st.hexes[m[1]]) : respond('Transaction not found', 404);
    if ((m = /^\/tx\/([0-9a-f]{64})\/outspend\/(\d+)$/.exec(p))) return st.txs[m[1]] ? respond(st.outspends[`${m[1]}:${m[2]}`] || { spent: false }) : respond('Transaction not found', 404);
    return respond('not found (mock)', 404);
  };
  const mineReal = (txHex, { height = TIPM - 3, confirmed = true } = {}) => {
    const tx = bitcoin.Transaction.fromHex(txHex);
    const id = tx.getId();
    st.txs[id] = { txid: id, vout: tx.outs.map((o) => ({ value: Number(o.value), scriptpubkey: hex(o.script) })), status: confirmed ? { confirmed: true, block_height: height } : { confirmed: false } };
    st.hexes[id] = txHex;
    return id;
  };
  return { st, fetch, mineReal };
}
function realMainnetCtx(ex, extra = {}) {
  const client = esplora.createClient({ ...{ network: 'mainnet', allowMainnetForTest: true }, base: MN_HOSTS[0], fallback: MN_HOSTS[1], fetch: ex.fetch });
  return { client, ...MAIN, nowSecs: NOWM, ...extra };
}
test('M3 mainnet through the real esplora client over TWO hosts: tip, balance, lock (dry run, --send fan-out), status, claim, refund all use the dual-explorer paths', async () => {
  const ex = fakeMainnetExplorer();
  const ctx = realMainnetCtx(ex);
  assert.equal(ctx.client.network, 'mainnet');
  assert.deepEqual(ctx.client.hosts, MN_HOSTS);
  // tip: both hosts, header freshness, dual verified
  const tip = await live.tip(ctx, {});
  assert.equal(tip.network, 'mainnet');
  assert.equal(tip.tipHeight, TIPM);
  assert.equal(tip.dualVerified, true);
  assert.equal(tip.hosts.length, 2);
  assert.equal(tip.headerTimeChecked, true);
  assert.ok(ex.st.calls.some((c) => c === 'GET A /block-height/0') && ex.st.calls.some((c) => c === 'GET B /block-height/0'), 'the chain check asked BOTH hosts');
  // balance: the UTXO set is the intersection of both hosts
  const bal = await live.balance(ctx, { address: BOB_ADDR_M });
  assert.equal(bal.confirmedSats, 30_000_000);
  assert.ok(ex.st.calls.some((c) => c === `GET A /address/${BOB_ADDR_M}/utxo`) && ex.st.calls.some((c) => c === `GET B /address/${BOB_ADDR_M}/utxo`));
  // lock: dry run (HTLC address checked on both hosts), then --send is posted to BOTH hosts, exactly once each
  const dry = await live.lock(ctx, lockArgsM);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.network, 'mainnet');
  assert.equal(dry.address, HTLC_ADDR_M);
  assert.equal(dry.maxFeeRate, 200);
  assert.equal(dry.feeRate, 40);
  assert.ok(ex.st.calls.some((c) => c === `GET A /address/${HTLC_ADDR_M}` ) && ex.st.calls.some((c) => c === `GET B /address/${HTLC_ADDR_M}`), 'double-lock check on both hosts');
  assert.equal(ex.st.broadcasts.length, 0);
  const sent = await live.lock(ctx, { ...lockArgsM, send: true });
  assert.equal(sent.sent, true);
  assert.deepEqual(ex.st.broadcasts.map((b) => b.host).sort(), [...MN_HOSTS].sort());
  assert.ok(ex.st.broadcasts.every((b) => b.hex === dry.hex), 'both hosts got exactly the dry-run hex');
  // the funding confirms on both hosts: status and a claim dry run, a claim --send fan-out
  const funding = fund.buildFundingTx({ keyPair: BOB_M, utxos: BOB_UTXOS_M, witnessScript: RS_M, amount: 100000, feeRate: 2, network: 'mainnet' });
  const fid = ex.mineReal(funding.hex);
  const s = await live.status(ctx, { txid: fid, vout: '0', ...scriptArgsM });
  assert.equal(s.network, 'mainnet');
  assert.equal(s.funded, true);
  assert.equal(s.confirmations, 4);
  assert.equal(s.state, 'funded (claimable)');
  const cd = await live.claim(ctx, { ...claimArgsM, txid: fid, vout: '0' });
  assert.equal(cd.dryRun, true);
  assert.equal(cd.network, 'mainnet');
  assert.equal(cd.to, DEST_M);
  const before = ex.st.broadcasts.length;
  const cs = await live.claim(ctx, { ...claimArgsM, txid: fid, vout: '0', send: true });
  assert.equal(cs.sent, true);
  const claimPosts = ex.st.broadcasts.slice(before);
  assert.deepEqual(claimPosts.map((b) => b.host).sort(), [...MN_HOSTS].sort());
  assert.ok(claimPosts.every((b) => b.hex === cd.hex));
  // a minimum of 3 confirmations still applies through the real client; refund waits for the locktime
  const ctx2 = realMainnetCtx(ex);
  await assert.rejects(() => live.refund(ctx2, { ...refundArgsM, txid: fid, vout: '0' }), /too early/);
  ex.st.tip = LOCKTIME_M;
  const ctx3 = realMainnetCtx(ex);
  const rd = await live.refund(ctx3, { ...refundArgsM, txid: fid, vout: '0' });
  assert.equal(rd.branch, 'refund');
  assert.equal(rd.network, 'mainnet');
});

test('M3 mainnet through the real esplora client: one dead host, one lying host (signet genesis), one stale tip and a single-host client all fail closed', async () => {
  // one host down: the chain check drops it and the mainnet quorum (2) is missing
  const down = fakeMainnetExplorer({ hostBehaviour: { [MN_HOSTS[1]]: { down: true } } });
  await assert.rejects(() => live.tip(realMainnetCtx(down), {}), /chain check failed.*only 1 mainnet host\(s\) verified/s);
  await assert.rejects(() => live.lock(realMainnetCtx(down), lockArgsM), /chain check failed/);
  assert.equal(down.st.broadcasts.length, 0);
  // one host reports the signet genesis behind a mainnet-looking URL
  const lying = fakeMainnetExplorer({ hostBehaviour: { [MN_HOSTS[1]]: { genesis: netmod.BTC_SIGNET_GENESIS } } });
  await assert.rejects(() => live.tip(realMainnetCtx(lying), {}), /chain check failed.*not the mainnet genesis/s);
  await assert.rejects(() => live.lock(realMainnetCtx(lying), { ...lockArgsM, send: true }), /chain check failed/);
  assert.equal(lying.st.broadcasts.length, 0);
  // the two hosts disagree about the tip by more than the allowed skew
  const skew = fakeMainnetExplorer({ hostBehaviour: { [MN_HOSTS[1]]: { tip: TIPM - 5 } } });
  await assert.rejects(() => live.tip(realMainnetCtx(skew), {}), /skew/i);
  await assert.rejects(() => live.lock(realMainnetCtx(skew), { ...lockArgsM, send: true }), /skew/i);
  assert.equal(skew.st.broadcasts.length, 0);
  // a single-host real client (no fallback): refused even though --require-dual was not asked for
  const single = fakeMainnetExplorer();
  const sctx = { client: esplora.createClient({ network: 'mainnet', allowMainnetForTest: true, base: MN_HOSTS[0], fallback: null, fetch: single.fetch }), ...MAIN, nowSecs: NOWM };
  await assert.rejects(() => live.tip(sctx, {}), /chain check failed.*dual-explorer corroboration required/s);
  await assert.rejects(() => live.lock(sctx, lockArgsM), /chain check failed/);
  // a signet client cannot be used on a mainnet run, and a mainnet client cannot be used on signet
  const sigClient = esplora.createClient({ base: 'https://mempool.space/signet/api', fallback: 'https://blockstream.info/signet/api', fetch: async () => { throw new Error('must not be called'); } });
  await assert.rejects(() => live.tip({ client: sigClient, ...MAIN }, {}), /built for "signet", not mainnet/);
  const mainClientOnSignet = esplora.createClient({ network: 'mainnet', allowMainnetForTest: true, base: MN_HOSTS[0], fallback: MN_HOSTS[1], fetch: async () => { throw new Error('must not be called'); } });
  await assert.rejects(() => live.tip({ client: mainClientOnSignet }, {}), /built for "mainnet", not signet/);
});

// ---- guardrails
test('M3 mainnet guardrails: lock sats in [10_000, 25_000_000], --min-confirmations >= 3, no --ignore-cutoff / --allow-unconfirmed on claim, fee cap 200, forbidden hashlocks', async () => {
  const c = mockMainnetClient();
  // lock sats strictly within the profile range (also in a dry run)
  for (const bad of ['1', '330', '5000', '9999']) {
    await assert.rejects(() => live.lock(mctx(c), { ...lockArgsM, amountSats: bad }), /outside the mainnet lock range \[10000, 25000000\]/, bad);
  }
  assert.equal((await live.lock(mctx(c), { ...lockArgsM, amountSats: '10000', allowSmallLock: true })).amountSats, 10000);
  assert.equal((await live.lock(mctx(c), { ...lockArgsM, amountSats: '25000000' })).amountSats, 25_000_000);
  await assert.rejects(() => live.lock(mctx(c), { ...lockArgsM, amountSats: '25000001' }), /outside the mainnet lock range/);
  await assert.rejects(() => live.lock(mctx(c), { ...lockArgsM, amountSats: '2100000000000000' }), /outside the mainnet lock range/);
  // the SIGNET rules are unchanged: 100 sats is below the economic minimum but not a mainnet-range error
  await assert.rejects(() => live.lock({ client: mockClient({ fee: 40 }) }, { ...lockArgs, amountSats: '1000' }), /economic minimum lock/);
  const bigSignet = mockClient({ utxos: { [BOB_ADDR]: [{ ...BOB_UTXOS[0], value: 4_000_000 }] } });
  assert.equal((await live.lock({ client: bigSignet }, { ...lockArgs, amountSats: '3000000' })).dryRun, true, 'signet keeps its existing rules: no hard cap here');
  assert.deepEqual(c.state.broadcasts, []);

  // the fee-rate cap: default 200 on mainnet, 50 on signet; an explicit cap is still 1..2000
  assert.equal((await live.lock(mctx(c), lockArgsM)).maxFeeRate, 200);
  assert.equal((await live.lock(mctx(c), { ...lockArgsM, maxFeeRate: '500' })).maxFeeRate, 500);
  await assert.rejects(() => live.lock(mctx(c), { ...lockArgsM, maxFeeRate: '2001' }), /--max-fee-rate/);
  await assert.rejects(() => live.lock(mctx(c), { ...lockArgsM, maxFeeRate: '0' }), /--max-fee-rate/);
  const rich = mockMainnetClient({ fee: 150 });
  assert.equal((await live.lock(mctx(rich), lockArgsM)).feeRate, 150, 'an estimate of 150 passes under the mainnet default cap 200');
  assert.equal((await live.lock({ client: mockClient({ fee: 150 }) }, lockArgs)).feeRate, 50, 'and is clamped to 50 on signet');
  assert.equal(live.resolveMaxFeeRate({}), 50);
  assert.equal(live.resolveMaxFeeRate({}, 'signet'), 50);
  assert.equal(live.resolveMaxFeeRate({}, 'mainnet'), 200);
  assert.equal(live.resolveMaxFeeRate({ maxFeeRate: '7' }, 'mainnet'), 7);
  assert.throws(() => live.resolveMaxFeeRate({}, 'regtest'), /unsupported network/);

  // claim: min confirmations (3 is the floor on mainnet), no cutoff override, no unconfirmed claim
  const f = fundedChainM();
  for (const mc of ['1', '2']) {
    await assert.rejects(() => live.claim(mctx(f.c), claimAtM(f, { minConfirmations: mc })), /--min-confirmations .* is below 3; mainnet always waits for 3 confirmations/, mc);
  }
  await assert.rejects(() => live.claim(mctx(f.c), claimAtM(f, { minConfirmations: '0' })), /--min-confirmations/);
  assert.equal((await live.claim(mctx(f.c), claimAtM(f, { minConfirmations: '3' }))).dryRun, true);
  assert.equal((await live.claim(mctx(f.c), claimAtM(f, { minConfirmations: '4' }))).dryRun, true);
  await assert.rejects(() => live.claim(mctx(f.c), claimAtM(f, { minConfirmations: '5' })), /the funding has 4 confirmation\(s\)/);
  // the funding is only 2 deep: the default (3) refuses, and --min-confirmations 1 cannot lower it
  const shallow = mockMainnetClient();
  const sf = fund.buildFundingTx({ keyPair: BOB_M, utxos: BOB_UTXOS_M, witnessScript: RS_M, amount: 100000, feeRate: 2, network: 'mainnet' });
  const stxid = mine(shallow, sf.hex, { height: TIPM - 1 });
  const sh = { c: shallow, txid: stxid };
  await assert.rejects(() => live.claim(mctx(shallow), claimAtM(sh)), /the funding has 2 confirmation\(s\)/);
  await assert.rejects(() => live.claim(mctx(shallow), claimAtM(sh, { minConfirmations: '1' })), /is below 3/);
  // --ignore-cutoff refused on mainnet, even where the signet rule would let it through
  f.c.state.tip = LOCKTIME_M - 5;
  await assert.rejects(() => live.claim(mctx(f.c), claimAtM(f)), /past the claim cutoff/);
  await assert.rejects(() => live.claim(mctx(f.c), claimAtM(f, { ignoreCutoff: true })), /--ignore-cutoff on a mainnet claim/);
  f.c.state.tip = TIPM;
  await assert.rejects(() => live.claim(mctx(f.c), claimAtM(f, { ignoreCutoff: true })), /--ignore-cutoff on a mainnet claim/, 'refused even when not needed');
  await assert.rejects(() => live.claim(mctx(f.c), claimAtM(f, { ignoreCutoff: true, replace: true })), /--ignore-cutoff on a mainnet claim/);
  // --allow-unconfirmed on a mainnet claim would reveal the secret before the funding is confirmed
  const u = fundedChainM({ confirmed: false });
  await assert.rejects(() => live.claim(mctx(u.c), claimAtM(u, { allowUnconfirmed: true })), /--allow-unconfirmed on a mainnet claim/);
  await assert.rejects(() => live.claim(mctx(u.c), claimAtM(u)), /unconfirmed/);
  assert.deepEqual(f.c.state.broadcasts, []);
  assert.deepEqual(u.c.state.broadcasts, []);
  // the same flags keep working on SIGNET (rehearsal behaviour is preserved)
  const sg = fundedChain();
  sg.c.state.tip = LOCKTIME - 5;
  assert.match((await live.claim({ client: sg.c }, claimAt(sg, { ignoreCutoff: true }))).warnings[0], /refund may confirm first/);
  sg.c.state.tip = TIP;
  assert.equal((await live.claim({ client: sg.c }, claimAt(sg, { minConfirmations: '1' }))).dryRun, true);

  // forbidden (public test-vector) hashlocks stay forbidden on mainnet, also under a script/--replace
  for (const bad of live.FORBIDDEN_HASHLOCKS) {
    await assert.rejects(() => live.lock(mctx(c), { ...lockArgsM, hashlock: bad }), /PUBLIC TEST-VECTOR/);
  }
  // key / script mismatch, locktime sanity and the lock-time window still apply
  await assert.rejects(() => live.lock(mctx(c), { ...lockArgsM, locktime: String(TIPM) }), /not above the current tip/);
  await assert.rejects(() => live.lock(mctx(c), { ...lockArgsM, locktime: String(TIPM + 10000) }), /typo/);
  await assert.rejects(() => live.lock(mctx(c), { ...lockArgsM, bobPubkey: hex(ALICE_M.publicKey) }), /does not match the key file/);
  await assert.rejects(() => live.lock(mctx(c), { ...lockArgsM, keyFile: BOB_KEY }), /SIGNET\/testnet private key/);
  await assert.rejects(() => live.claim(mctx(f.c), claimAtM(f, { keyFile: ALICE_KEY })), /SIGNET\/testnet private key/);
  await assert.rejects(() => live.claim(mctx(f.c), claimAtM(f, { to: 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx' })), /signet\/testnet\/regtest address/);
  await assert.rejects(() => live.refund(mctx(f.c), refundAtM(f, { to: '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2' })), /legacy \(base58\)/);
  assert.deepEqual(c.state.broadcasts, []);
});

test('M3 mainnet lock --replace (RBF of an unconfirmed funding) keeps the mainnet sats range and the network', async () => {
  const c = mockMainnetClient();
  const first = fund.buildFundingTx({ keyPair: BOB_M, utxos: BOB_UTXOS_M, witnessScript: RS_M, amount: 100000, feeRate: 2, network: 'mainnet' });
  const id = mine(c, first.hex, { confirmed: false });
  c.state.utxos[BOB_ADDR_M] = [...BOB_UTXOS_M];
  c.state.utxos[HTLC_ADDR_M] = [];
  const bump = await live.lock(mctx(c), { ...lockArgsM, replace: true, txid: id });
  assert.equal(bump.network, 'mainnet');
  assert.equal(bump.dryRun, true);
  assert.match(bump.address, /^bc1q/);
  assert.equal(bump.amountSats, 100000);
  assert.ok(bump.fee > first.fee);
  // an unconfirmed funding below the mainnet minimum cannot be replaced either
  const small = fund.buildFundingTx({ keyPair: BOB_M, utxos: BOB_UTXOS_M, witnessScript: RS_M, amount: 6000, feeRate: 2, network: 'mainnet' });
  const small2 = mockMainnetClient();
  const sid = mine(small2, small.hex, { confirmed: false });
  await assert.rejects(() => live.lock(mctx(small2), { ...lockArgsM, replace: true, txid: sid, amountSats: undefined }), /outside the mainnet lock range/);
  assert.deepEqual(c.state.broadcasts, []);
});

// ---- swap files across networks
test('M3 swap files: btc-mainnet is read only on a mainnet run (with the switch); btc-signet is refused on mainnet and btc-mainnet on signet; mismatched pairs are refused', async () => {
  const rsM = RS_M;
  const mainSwap = (name, over = {}) => {
    const role = over.role || 'bob';
    const network = over.network || 'mainnet';
    const profile = over.profile || 'btc-mainnet';
    const addr = htlc.p2wshAddress(rsM, network === 'mainnet' ? 'mainnet' : 'signet');
    const file = path.join(tmp, `${name}.btc.json`);
    fs.writeFileSync(file, JSON.stringify({
      version: 1, chain: 'btc', role, phase: over.phase || (role === 'alice' ? 'btc_locked' : 'noid_funded'), created_at: 1700000000,
      public: {
        profile, network, variant: 'raw', contract_version: 1, hashlock: '0x' + HASHLOCK_M, noid_claim_authority: 'o1x', contract_opening_hex: '00', contract_root: 'o1y',
        alice_noid: 'o1a', bob_noid: 'o1b', amount_micronoid: 10000000, max_fee_micronoid: 50000, h_create: 300000, deadline_height: 301500, lock_by_height: 300078,
        sats: over.sats !== undefined ? over.sats : 100000, locktime: LOCKTIME_M, alice_btc_pubkey: hex(ALICE_M.publicKey), bob_btc_pubkey: hex(BOB_M.publicKey), redeem_script_hex: hex(rsM), p2wsh_address: addr,
      },
      sealed_secret: null, sealed_btc_key: null, observed_funding_txid: over.fundingTxid || null, observed_funding_vout: over.fundingTxid ? 0 : null, revealed_secret_hex: null,
      pending_intent: over.pending_intent || null, noid_funded_at_height: null, noid_funded_slot: null, noid_funded_creation_id: null,
      noid_funded_final: over.noidFundedFinal !== undefined ? over.noidFundedFinal : true, equiv_receipt_sha256: null, equiv_image_id: null, equiv_verified: over.equivVerified !== undefined ? over.equivVerified : true,
      submitted_noid_txid: null, noid_closed_at_height: null, wallet: null, history: [],
    }, null, 2), { mode: 0o600 });
    return file;
  };
  const good = mainSwap('m3-main-ok');
  // read on mainnet (directly, without allowMainnetForTest): accepted
  const sw = live.readSwapFile(good, { network: 'mainnet' });
  assert.equal(sw.network, 'mainnet');
  assert.equal(sw.profile, 'btc-mainnet');
  assert.equal(sw.p2wshAddress, HTLC_ADDR_M);
  // on signet (the default): the mainnet file is strictly refused (cross-network guard)
  assert.throws(() => live.loadSwapFile(good), /targets Bitcoin MAINNET.*signet/s);
  // a btc-signet file on a mainnet run, a mismatched pair, an unknown profile
  assert.throws(() => live.readSwapFile(writeBtcSwap('m3-signet-on-main'), { network: 'mainnet' }), /network "signet" does not match --network "mainnet"/);
  assert.throws(() => live.readSwapFile(mainSwap('m3-mismatch-a', { profile: 'btc-mainnet', network: 'signet' }), { network: 'mainnet' }), /profile "btc-mainnet" does not match network "signet"/);
  assert.throws(() => live.readSwapFile(mainSwap('m3-mismatch-b', { profile: 'btc-signet', network: 'mainnet' }), { network: 'mainnet' }), /profile "btc-signet" does not match network "mainnet"/);
  assert.throws(() => live.readSwapFile(mainSwap('m3-regtest-main', { profile: 'btc-regtest', network: 'regtest' }), { network: 'mainnet' }), /network "regtest" does not match --network "mainnet"/);
  assert.throws(() => live.readSwapFile(good, { network: 'testnet' }), /unsupported network/);
  // a tampered p2wsh address (signet address in a mainnet file) is still caught
  const tampered = JSON.parse(fs.readFileSync(good, 'utf8'));
  tampered.public.p2wsh_address = htlc.p2wshAddress(rsM, 'signet');
  const tf = path.join(tmp, 'm3-main-tampered.btc.json');
  fs.writeFileSync(tf, JSON.stringify(tampered), { mode: 0o600 });
  assert.throws(() => live.readSwapFile(tf, { network: 'mainnet' }), /p2wsh_address .* does not match recomputed/);

  // the whole command path: lock under a mainnet swap file (gates stay), and cross-network files refused both ways
  const c = mockMainnetClient();
  const sfile = mainSwap('m3-main-lock');
  const lk = await live.lock(mctx(c), { keyFile: BOB_KEY_M, swap: sfile, amountSats: undefined });
  assert.equal(lk.network, 'mainnet');
  assert.equal(lk.swap.profile, 'btc-mainnet');
  assert.equal(lk.address, HTLC_ADDR_M);
  await assert.rejects(() => live.lock(mctx(c), { keyFile: BOB_KEY_M, swap: mainSwap('m3-main-noequiv', { equivVerified: false }) }), /equiv_verified is not true/);
  await assert.rejects(() => live.lock(mctx(c), { keyFile: BOB_KEY_M, swap: mainSwap('m3-main-nofinal', { noidFundedFinal: false }) }), /noid_funded_final is not true/);
  await assert.rejects(() => live.lock(mctx(c), { keyFile: BOB_KEY_M, swap: mainSwap('m3-main-phase', { phase: 'created' }) }), /phase is "created", expected "noid_funded"/);
  await assert.rejects(() => live.lock(mctx(c), { keyFile: BOB_KEY_M, swap: mainSwap('m3-main-tiny', { sats: 9000 }) }), /outside the mainnet lock range/);
  await assert.rejects(() => live.lock(mctx(c), { keyFile: BOB_KEY_M, swap: writeBtcSwap('m3-sigswap-on-mainnet-lock') }), /does not match --network "mainnet"/);
  await assert.rejects(() => live.lock({ client: mockClient() }, { keyFile: BOB_KEY, swap: sfile }), /targets Bitcoin MAINNET.*signet/s);
  assert.deepEqual(c.state.broadcasts, []);
});

// ---- cross-layer parity and allowMainnetForTest isolation
test('M3 allowMainnetForTest has no route from the CLI, the environment, esplora.js, btc-ops.js or an argument; BTC_MAINNET_ENABLED parity across layers', () => {
  const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  // network.js: the flag is a literal true constant (v0.6.0), never read from process.env
  const network = strip(read('src', 'network.js'));
  assert.match(network, /const BTC_MAINNET_ENABLED = true;/);
  const networkNoStrings = network.replace('const BTC_MAINNET_ENABLED = true;', '').replace(/'[^']*'/g, "''");
  assert.ok(!/BTC_MAINNET_ENABLED\s*=/.test(networkNoStrings), 'BTC_MAINNET_ENABLED is assigned only once, to true');
  // allowMainnetForTest is only ever compared with `=== true`, and never taken from process.env
  for (const file of [['src', 'network.js'], ['src', 'esplora.js'], ['scripts', 'live.js']]) {
    const src = strip(read(...file));
    for (const m of src.matchAll(/allowMainnetForTest/g)) {
      const around = src.slice(Math.max(0, m.index - 80), m.index + 80);
      assert.ok(!/process\.env[^;\n]*allowMainnetForTest|allowMainnetForTest[^;\n]*process\.env/.test(around), `${file.join('/')}: allowMainnetForTest near process.env: ${around}`);
    }
  }
  const liveSrc = strip(read('scripts', 'live.js'));
  const mainBody = liveSrc.slice(liveSrc.indexOf('async function main(argv)'), liveSrc.indexOf('module.exports = {'));
  assert.ok(mainBody.includes('allowMainnetForTest: false'), 'main() passes allowMainnetForTest: false');
  assert.ok(!/allowMainnetForTest:\s*(?!\s*false)/.test(mainBody), 'main() never passes anything else');
  assert.ok(!/ctx\s*=\s*\{[^}]*allowMainnetForTest/.test(mainBody), 'the ctx main() builds has no switch');
  // the only place the exported commands read the switch: the ctx (never args, never the environment)
  assert.ok(liveSrc.includes('const allowMainnetForTest = !!ctx && ctx.allowMainnetForTest === true;'));
  assert.ok(!/args\.allowMainnetForTest|args\[['"]allowMainnetForTest/.test(liveSrc));
  // no CLI flag carries it: not in any command spec
  assert.ok(!/allow-mainnet|allowMainnet/i.test(liveSrc.slice(liveSrc.indexOf('const SPECS = {'), liveSrc.indexOf('const COMMANDS'))));
  // the Desktop UI backend (btc-ops.js, btc-routes.js) has no route to it either
  for (const f of [['..', 'ui', 'app', 'lib', 'btc-ops.js'], ['..', 'ui', 'app', 'lib', 'btc-routes.js']]) {
    assert.ok(!/allowMainnetForTest/.test(read(...f)), `${f.join('/')} must never mention allowMainnetForTest`);
  }
  // the pinned v0.6.0 invariants match across Rust, JS, and UI layers
  assert.match(read('..', 'swap-cli', 'src', 'btc_params.rs'), /pub const BTC_MAINNET_ENABLED: bool = true;/);
  assert.match(read('..', 'ui', 'app', 'lib', 'btc-invitation.js'), /const BTC_MAINNET_ENABLED = true;/);
  const imageBytes = /pub const EQUIV_IMAGE_ID: \[u8; 32\] = \[([^\]]*)\];/.exec(read('..', 'swap-cli', 'src', 'params.rs'));
  assert.ok(imageBytes, 'EQUIV_IMAGE_ID found');
  assert.equal([...imageBytes[1].matchAll(/0x([0-9a-f]{2})/g)].map((m) => m[1]).join(''), '3db04660b47ca7edb887ad08561640db73aa936ab527d2ba5fd967bac1233027');
  const solMainnet = /pub const SOL_MAINNET: [A-Za-z]+ = [A-Za-z]+ \{([\s\S]*?)\n\};/.exec(read('..', 'swap-cli', 'src', 'sol_params.rs'));
  assert.ok(solMainnet, 'SOL_MAINNET found');
  assert.match(solMainnet[1], /pinned_program_id: Some\(\[/);
});

test('Audit 6A MEDIUM-1: legacy NOID<->ETH swap files are unconditionally refused on Bitcoin mainnet', async () => {
  const ethSwap = writeSwap('audit6a-eth-on-mainnet', { role: 'bob', hashlock: HASHLOCK_M });
  const ethSwapAlice = writeSwap('audit6a-eth-alice-on-mainnet', { role: 'alice', hashlock: HASHLOCK_M });

  // readSwapFile refuses legacy NOID<->ETH swap files when network === 'mainnet'
  assert.throws(
    () => live.readSwapFile(ethSwap, { network: 'mainnet' }),
    (e) =>
      e instanceof live.UserError &&
      /is not a BTC swap file \(chain !== "btc"\); legacy NOID<->ETH swap files are refused on Bitcoin mainnet/.test(e.message)
  );
  assert.throws(
    () => live.readSwapFile(ethSwapAlice, { network: 'mainnet' }),
    (e) =>
      e instanceof live.UserError &&
      /is not a BTC swap file \(chain !== "btc"\); legacy NOID<->ETH swap files are refused on Bitcoin mainnet/.test(e.message)
  );

  // Invalid opts.network is validated BEFORE the j.chain === 'btc' branch
  assert.throws(() => live.readSwapFile(ethSwap, { network: 'testnet' }), /unsupported network/);

  // Signet read-only compatibility for legacy swap files stays intact
  const sigSw = live.readSwapFile(ethSwap);
  assert.equal(sigSw.hashlock, HASHLOCK_M);
  assert.equal(sigSw.role, 'bob');

  // Full command path: live.lock(..., { network: 'mainnet', swap: ethSwap }) fails closed
  const c = mockMainnetClient();
  await assert.rejects(
    () => live.lock(mctx(c), { ...lockArgsM, network: 'mainnet', swap: ethSwap }),
    (e) =>
      e instanceof live.UserError &&
      /is not a BTC swap file \(chain !== "btc"\); legacy NOID<->ETH swap files are refused on Bitcoin mainnet/.test(e.message)
  );
  assert.deepEqual(c.state.broadcasts, []);
});

test('[P0-2, P1-1, P1-5] BTC lock enforces profile max/min locktime, lock --replace updates swap outpoint to T2, and refund is permitted in btc_claimed', async () => {
  // 1. P0-2: Enforce profile max locktime (no 4,320-block trap: signet <= 18, mainnet <= 24) & hard MIN_LOCK_BLOCKS (12)
  const c = mockClient();
  await assert.rejects(
    () => live.lock({ client: c }, { ...lockArgs, locktime: String(TIP + 19) }),
    /profile maximum 18 blocks/i
  );
  await assert.rejects(
    () => live.lock({ client: c }, { ...lockArgs, locktime: String(TIP + 11) }),
    /leaves only 11 blocks.*minimum 12 blocks/i
  );
  const cMain = mockMainnetClient();
  await assert.rejects(
    () => live.lock(mctx(cMain), { ...lockArgsM, locktime: String(TIPM + 25) }),
    /profile maximum 24 blocks/i
  );
  await assert.rejects(
    () => live.lock(mctx(cMain), { ...lockArgsM, locktime: String(TIPM + 11) }),
    /leaves only 11 blocks.*minimum 12 blocks/i
  );

  // 2. P1-1: lock --replace --send atomically updates observed_funding_txid & observed_funding_vout in BtcSwapFile to T2
  const swPath = writeBtcSwap('p1-1-rbf-swap', {
    role: 'bob',
    phase: 'noid_funded',
    equiv_verified: true,
    noid_funded_final: true,
    pending_intent: { kind: 'lock_btc', created_at: 1700000000 },
  });
  const cRbf = mockClient();
  const t1 = await live.lock({ client: cRbf }, { keyFile: BOB_KEY, swap: swPath, feeRate: '3', send: true });
  assert.equal(t1.sent, true);
  // Seed T1 as observed_funding_txid on swap file (simulating tick observing unconfirmed T1) and move to btc_locked
  const rawAfterT1 = JSON.parse(fs.readFileSync(swPath, 'utf8'));
  rawAfterT1.phase = 'btc_locked';
  rawAfterT1.observed_funding_txid = t1.txid;
  rawAfterT1.observed_funding_vout = t1.vout;
  rawAfterT1.pending_intent = null;
  fs.writeFileSync(swPath, JSON.stringify(rawAfterT1, null, 2), { mode: 0o600 });

  const t2 = await live.lock(
    { client: cRbf },
    { keyFile: BOB_KEY, swap: swPath, replace: true, feeRate: '6', allowNoIntent: true, send: true }
  );
  assert.equal(t2.sent, true);
  assert.notEqual(t2.txid, t1.txid);
  assert.equal(t2.swapOutpointUpdated, true);
  const rawAfterT2 = JSON.parse(fs.readFileSync(swPath, 'utf8'));
  assert.equal(rawAfterT2.observed_funding_txid, t2.txid, 'swap file must immediately track replacement T2 txid');
  assert.equal(rawAfterT2.observed_funding_vout, t2.vout, 'swap file must immediately track replacement T2 vout');

  // 3. P1-5 (AG B-H2): refund is allowed in phase btc_claimed (e.g. after Alice unconfirmed claim was evicted)
  const claimedSwapPath = writeBtcSwap('p1-5-btc-claimed-refund', {
    role: 'bob',
    phase: 'btc_claimed',
    equiv_verified: true,
    noid_funded_final: true,
    observed_funding_txid: t2.txid,
    observed_funding_vout: t2.vout,
    pending_intent: { kind: 'refund_btc', created_at: 1700000000 },
  });
  // Confirm T2 and advance tip to LOCKTIME so refund is mature
  cRbf.state.tip = LOCKTIME;
  cRbf.state.txMeta[t2.txid] = { txid: t2.txid, status: { confirmed: true, block_height: TIP + 1 }, vout: [{ value: 100000 }] };
  const refRes = await live.refund(
    { client: cRbf },
    { keyFile: BOB_KEY, swap: claimedSwapPath, to: BOB_ADDR }
  );
  assert.equal(refRes.dryRun, true);
  assert.equal(refRes.swap.phase, 'btc_claimed');
});
