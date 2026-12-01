#!/usr/bin/env node
'use strict';
/*
 * Live Bitcoin Core (`bitcoind -regtest`) Consensus & Mempool E2E Verification Harness.
 *
 * Spawns an isolated ephemeral `bitcoind -regtest` daemon (0700 temp datadir,
 * ephemeral localhost RPC port, random per-run rpcauth in 0600 bitcoin.conf,
 * -disablewallet, -listen=0, -txindex=1) and verifies 6 end-to-end scenarios
 * against REAL Bitcoin Core consensus and mempool policy:
 *
 *   1. P2WSH Funding (fund.js) + testmempoolaccept + Claim (htlc.js) + Preimage Extraction (verify.js)
 *   2. Consensus & Policy Script Rejection Negative Suite (wrong secret, 31/33-byte preimage OP_SIZE,
 *      non-minimal OP_IF MINIMALIF, wrong signer key on Claim & Refund, legacy 113-byte script)
 *   3. Exact T_b vs T_b + 1 CLTV Boundary Enforcement (non-final, forged CLTV failure, exact activation)
 *   4. Live BIP-125 RBF Fee-Bump Relay (Funding via buildFundingReplacementTx, Claim, and Refund)
 *   5. Live Mempool T_b Race (unconfirmed Alice Claim preimage extraction vs competing higher-fee Bob Refund)
 *   6. Live Reorg Simulation (invalidateblock + reconsiderblock confirmation drop & restoration)
 *
 * Usage:
 *   node scripts/regtest-e2e.js [--bitcoind /path/to/bitcoind]
 *   BITCOIND_BIN=/path/to/bitcoind node scripts/regtest-e2e.js
 */

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const bitcoin = require('bitcoinjs-lib');
const htlc = require('../src/htlc');
const fund = require('../src/fund');
const verify = require('../src/verify');
const secret = require('../src/secret');
const { resolveNetwork } = require('../src/network');

const DEFAULT_BITCOIND_BIN = '/opt/homebrew/opt/bitcoin/bin/bitcoind';
const NETWORK_NAME = 'regtest';
const NETWORK = resolveNetwork(NETWORK_NAME);
const OPS = bitcoin.opcodes;

function parseArgs(argv) {
  let bitcoindBin = process.env.BITCOIND_BIN || DEFAULT_BITCOIND_BIN;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      console.log(
        'Usage: node scripts/regtest-e2e.js [--bitcoind PATH]\n' +
          `Default bitcoind: ${DEFAULT_BITCOIND_BIN} (or BITCOIND_BIN env var)`
      );
      process.exit(0);
    }
    if (a === '--bitcoind') {
      if (i + 1 >= argv.length) throw new Error('--bitcoind requires a path argument');
      bitcoindBin = argv[++i];
    } else if (a.startsWith('--bitcoind=')) {
      bitcoindBin = a.slice('--bitcoind='.length);
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  return { bitcoindBin };
}

function btcToSats(btcVal) {
  const s = Number(btcVal).toFixed(8);
  const neg = s.startsWith('-');
  const [whole, frac] = (neg ? s.slice(1) : s).split('.');
  const sats = BigInt(whole) * 100000000n + BigInt(frac);
  return Number(neg ? -sats : sats);
}

function txidToHash(txid) {
  return Buffer.from(txid, 'hex').reverse();
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function buildRpcAuth(user, password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hmac = crypto
    .createHmac('sha256', Buffer.from(salt, 'utf8'))
    .update(Buffer.from(password, 'utf8'))
    .digest('hex');
  return `${user}:${salt}$${hmac}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createRpcClient({ host, port, user, password }) {
  const authHeader = 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64');
  let nextId = 1;

  return function rpc(method, params = []) {
    const id = nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host,
          port,
          method: 'POST',
          path: '/',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
            Authorization: authHeader,
          },
          timeout: 15000,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let parsed;
            try {
              parsed = JSON.parse(raw);
            } catch (e) {
              const err = new Error(`RPC ${method} HTTP ${res.statusCode}: invalid JSON`);
              err.httpStatus = res.statusCode;
              return reject(err);
            }
            if (parsed.error) {
              const err = new Error(`RPC ${method} error (${parsed.error.code}): ${parsed.error.message}`);
              err.rpcCode = parsed.error.code;
              err.rpcMessage = parsed.error.message;
              return reject(err);
            }
            resolve(parsed.result);
          });
        }
      );
      req.on('timeout', () => {
        req.destroy(new Error(`RPC ${method} timed out`));
      });
      req.on('error', (err) => {
        const wrapped = new Error(`RPC ${method} transport error: ${err.code || err.message}`);
        wrapped.code = err.code;
        reject(wrapped);
      });
      req.write(payload);
      req.end();
    });
  };
}

async function startBitcoind(bitcoindBin) {
  if (!fs.existsSync(bitcoindBin)) {
    throw new Error(`bitcoind binary not found at ${bitcoindBin}`);
  }

  const datadir = fs.mkdtempSync(path.join(os.tmpdir(), 'noid-btc-regtest-'));
  let proc = null;
  const removeDatadir = () => {
    try {
      fs.rmSync(datadir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  };

  let rpcPort;
  let rpcUser;
  let rpcPassword;
  let stderrLines;
  let exited = false;
  let exitCode = null;
  let exitSignal = null;
  let exitPromise;

  try {
    fs.chmodSync(datadir, 0o700);

    rpcPort = await getFreePort();
    rpcUser = 'noidrpc_' + crypto.randomBytes(6).toString('hex');
    rpcPassword = crypto.randomBytes(24).toString('hex');
    const rpcAuth = buildRpcAuth(rpcUser, rpcPassword);

    const confPath = path.join(datadir, 'bitcoin.conf');
    const confBody = [
      'regtest=1',
      'server=1',
      'listen=0',
      'discover=0',
      'dnsseed=0',
      'disablewallet=1',
      'txindex=1',
      'printtoconsole=0',
      '[regtest]',
      'rpcbind=127.0.0.1',
      'rpcallowip=127.0.0.1',
      `rpcport=${rpcPort}`,
      `rpcauth=${rpcAuth}`,
      '',
    ].join('\n');
    fs.writeFileSync(confPath, confBody, { mode: 0o600 });
    fs.chmodSync(confPath, 0o600);

    stderrLines = [];
    proc = spawn(bitcoindBin, [`-datadir=${datadir}`, `-conf=${confPath}`, '-regtest'], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim();
      if (text && stderrLines.length < 40) stderrLines.push(text);
    });

    exitPromise = new Promise((resolve) => {
      proc.once('exit', (code, signal) => {
        exited = true;
        exitCode = code;
        exitSignal = signal;
        resolve({ code, signal });
      });
    });
  } catch (err) {
    if (proc && !exited) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    removeDatadir();
    throw err;
  }

  const rpc = createRpcClient({ host: '127.0.0.1', port: rpcPort, user: rpcUser, password: rpcPassword });

  let cleaned = false;
  async function stop() {
    if (cleaned) return;
    cleaned = true;
    try {
      if (!exited) {
        try {
          await rpc('stop');
        } catch {
          // ignore if RPC not up or already shutting down
        }
        await Promise.race([exitPromise, sleep(5000)]);
      }
      if (!exited) {
        try {
          proc.kill('SIGTERM');
        } catch {
          // ignore
        }
        await Promise.race([exitPromise, sleep(3000)]);
      }
      if (!exited) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        await Promise.race([exitPromise, sleep(2000)]);
      }
    } finally {
      removeDatadir();
    }
  }

  // Wait for bitcoind RPC + txindex readiness
  const deadline = Date.now() + 20000;
  let networkInfo = null;
  while (Date.now() < deadline) {
    if (exited) {
      await stop();
      throw new Error(
        `bitcoind exited prematurely (code=${exitCode}, signal=${exitSignal}): ${stderrLines.join(' | ')}`
      );
    }
    try {
      await rpc('getblockchaininfo');
      const idx = await rpc('getindexinfo');
      if (idx && idx.txindex && idx.txindex.synced === true) {
        networkInfo = await rpc('getnetworkinfo');
        break;
      }
    } catch (err) {
      // Retry while bitcoind binds RPC or finishes warmup (-28)
      if (err.rpcCode !== -28 && err.code !== 'ECONNREFUSED' && err.code !== 'ECONNRESET') {
        await stop();
        throw err;
      }
    }
    await sleep(100);
  }

  if (!networkInfo) {
    await stop();
    throw new Error(`timed out waiting for bitcoind RPC readiness: ${stderrLines.join(' | ')}`);
  }

  return {
    rpc,
    stop,
    rpcPort,
    version: networkInfo.version,
    subversion: networkInfo.subversion,
  };
}

/**
 * Construct a raw P2WSH spend of an HTLC outpoint with arbitrary witness/locktime/sequence,
 * used by negative tests to bypass local builder guards and hit real bitcoind consensus rules.
 */
function buildCustomHtlcSpend({
  utxo,
  destination,
  feeSats,
  locktime = 0,
  sequence = htlc.SEQUENCE_CLAIM,
  redeemScript,
  signingKeyPair,
  buildWitness,
}) {
  const destSpk = Buffer.from(bitcoin.address.toOutputScript(destination, NETWORK));
  const outValue = BigInt(utxo.value) - BigInt(feeSats);
  assert.ok(outValue >= BigInt(htlc.dustThreshold(destSpk)), 'custom spend output must be >= dust');

  const tx = new bitcoin.Transaction();
  tx.version = 2;
  tx.locktime = locktime;
  tx.addInput(txidToHash(utxo.txid), utxo.vout, sequence);
  tx.addOutput(destSpk, outValue);

  const sig = htlc.signHtlcInput(tx, 0, redeemScript, utxo.value, signingKeyPair);
  tx.setWitness(0, buildWitness(sig));
  return {
    tx,
    hex: tx.toHex(),
    txid: tx.getId(),
    vsize: tx.virtualSize(),
    fee: Number(feeSats),
    outputValue: Number(outValue),
  };
}

async function expectRpcError(fn, expectedCode, label) {
  try {
    await fn();
  } catch (err) {
    if (expectedCode !== undefined) {
      assert.equal(
        err.rpcCode,
        expectedCode,
        `${label}: expected RPC code ${expectedCode}, got ${err.rpcCode} (${err.message})`
      );
    }
    return { code: err.rpcCode, message: err.rpcMessage || err.message };
  }
  assert.fail(`${label}: expected RPC error, but call succeeded`);
}

async function testAccept(rpc, hex) {
  const arr = await rpc('testmempoolaccept', [[hex]]);
  assert.equal(arr.length, 1);
  return arr[0];
}

async function run() {
  const { bitcoindBin } = parseArgs(process.argv.slice(2));
  const node = await startBitcoind(bitcoindBin);

  const onSignal = async (sig) => {
    await node.stop();
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    const { rpc } = node;

    // ------------------------------------------------------------------
    // Bootstrap regtest keys & coinbase-mature funding UTXOs for Bob
    // ------------------------------------------------------------------
    const bobKey = htlc.randomKeyPair(NETWORK);
    const aliceKey = htlc.randomKeyPair(NETWORK);
    const bobPayoutKey = htlc.randomKeyPair(NETWORK);
    const alicePayoutKey = htlc.randomKeyPair(NETWORK);
    const minerKey = htlc.randomKeyPair(NETWORK);

    const bobFunding = fund.p2wpkh(bobKey.publicKey, NETWORK);
    const bobPayout = fund.p2wpkh(bobPayoutKey.publicKey, NETWORK);
    const alicePayout = fund.p2wpkh(alicePayoutKey.publicKey, NETWORK);
    const minerP2wpkh = fund.p2wpkh(minerKey.publicKey, NETWORK);

    assert.ok(bobFunding.address.startsWith('bcrt1q'), `expected bcrt1q regtest address, got ${bobFunding.address}`);
    assert.ok(alicePayout.address.startsWith('bcrt1q'));
    assert.ok(bobPayout.address.startsWith('bcrt1q'));

    // Mine 12 coinbase blocks to Bob, then 101 blocks to miner so all 12 Bob coinbases are mature.
    const bobBlocks = await rpc('generatetoaddress', [12, bobFunding.address]);
    await rpc('generatetoaddress', [101, minerP2wpkh.address]);

    const bobUtxos = [];
    for (const bhash of bobBlocks) {
      const blk = await rpc('getblock', [bhash, 2]);
      const cb = blk.tx[0];
      const v0 = cb.vout[0];
      assert.equal(v0.scriptPubKey.address, bobFunding.address);
      bobUtxos.push({
        txid: cb.txid,
        vout: 0,
        value: btcToSats(v0.value),
      });
    }
    assert.equal(bobUtxos.length, 12);

    const nextBobUtxo = () => {
      const u = bobUtxos.shift();
      assert.ok(u, 'ran out of bootstrap Bob UTXOs');
      return u;
    };

    const mine = (n = 1) => rpc('generatetoaddress', [n, minerP2wpkh.address]);
    const LOCK_AMOUNT = 100_000;
    assert.ok(LOCK_AMOUNT >= fund.minEconomicLockSats(2));

    const results = {};

    // ==================================================================
    // Scenario 1: P2WSH Funding + testmempoolaccept + Claim + Preimage Extraction
    // ==================================================================
    {
      const tip0 = await rpc('getblockcount');
      const locktime = tip0 + 20;
      const gen = secret.generate();
      const sBytes = Buffer.from(gen.secret.slice(2), 'hex');

      const redeemScript = htlc.buildRedeemScript({
        hashlock: gen.hashlock,
        alicePubkey: aliceKey.publicKey,
        bobPubkey: bobKey.publicKey,
        locktime,
      });
      const htlcAddress = htlc.p2wshAddress(redeemScript, NETWORK);
      assert.ok(htlcAddress.startsWith('bcrt1q'));
      htlc.verifyLock({
        redeemScript,
        address: htlcAddress,
        network: NETWORK,
        expected: {
          hashlock: gen.hashlock,
          alicePubkey: aliceKey.publicKey,
          bobPubkey: bobKey.publicKey,
          locktime,
        },
      });

      const bobUtxo = nextBobUtxo();
      const funding = fund.buildFundingTx({
        keyPair: bobKey,
        utxos: [bobUtxo],
        witnessScript: redeemScript,
        amount: LOCK_AMOUNT,
        feeRate: 2,
        network: NETWORK,
      });
      assert.equal(
        fund.checkFundingTx(funding.hex, { pubkey: bobKey.publicKey, inputValues: [bobUtxo.value] }).ok,
        true
      );

      const fundAccept = await testAccept(rpc, funding.hex);
      assert.equal(fundAccept.allowed, true, `funding rejected: ${fundAccept['reject-reason']}`);
      assert.equal(fundAccept.vsize, funding.vsize, 'funding vsize must match bitcoind');
      assert.equal(btcToSats(fundAccept.fees.base), funding.fee, 'funding fee must match bitcoind');

      const fundTxid = await rpc('sendrawtransaction', [funding.hex]);
      assert.equal(fundTxid, funding.txid);

      await mine(3);
      const fundDecoded = await rpc('getrawtransaction', [fundTxid, true]);
      assert.equal(fundDecoded.confirmations, 3);
      assert.equal(fundDecoded.vout[0].scriptPubKey.hex, htlc.p2wshScriptPubKey(redeemScript).toString('hex'));
      assert.equal(fundDecoded.vout[0].scriptPubKey.address, htlcAddress);
      assert.equal(btcToSats(fundDecoded.vout[0].value), LOCK_AMOUNT);

      const claim = htlc.buildClaimTx({
        redeemScript,
        utxo: { txid: fundTxid, vout: 0, value: LOCK_AMOUNT },
        destination: alicePayout.address,
        network: NETWORK,
        preimage: sBytes,
        keyPair: aliceKey,
        feeRate: 3,
      });
      const localClaimChk = verify.checkHtlcSpend(claim.hex, 0, {
        amount: LOCK_AMOUNT,
        redeemScript,
        scriptPubKey: htlc.p2wshScriptPubKey(redeemScript),
      });
      assert.equal(localClaimChk.ok, true, `local claim check failed: ${localClaimChk.errors.join('; ')}`);

      const claimAccept = await testAccept(rpc, claim.hex);
      assert.equal(claimAccept.allowed, true, `claim rejected: ${claimAccept['reject-reason']}`);
      assert.equal(claimAccept.vsize, claim.vsize, 'claim vsize must match bitcoind');
      assert.equal(btcToSats(claimAccept.fees.base), claim.fee, 'claim fee must match bitcoind');

      const claimTxid = await rpc('sendrawtransaction', [claim.hex]);
      assert.equal(claimTxid, claim.txid);

      await mine(1);
      const claimRawHex = await rpc('getrawtransaction', [claimTxid, false]);
      const claimDecoded = await rpc('getrawtransaction', [claimTxid, true]);
      assert.equal(claimDecoded.confirmations, 1);

      const extracted = verify.extractPreimage(claimRawHex, {
        hashlock: gen.hashlock,
        redeemScript,
        inputIndex: 0,
      });
      assert.ok(extracted && extracted.equals(sBytes), 'extracted preimage must match secret s');

      const aliceUtxo = await rpc('gettxout', [claimTxid, 0, true]);
      assert.ok(aliceUtxo, 'Alice payout UTXO must exist');
      assert.equal(aliceUtxo.scriptPubKey.address, alicePayout.address);
      assert.equal(btcToSats(aliceUtxo.value), LOCK_AMOUNT - claim.fee);
      assert.equal(btcToSats(aliceUtxo.value), claim.outputValue);
      assert.equal(await rpc('gettxout', [fundTxid, 0, true]), null, 'HTLC UTXO must be spent');

      results.scenario1_funding_and_claim = {
        ok: true,
        htlcAddress,
        funding: {
          txid: fundTxid,
          vsize: funding.vsize,
          coreVsize: fundAccept.vsize,
          feeSats: funding.fee,
          coreFeeSats: btcToSats(fundAccept.fees.base),
          lockAmountSats: LOCK_AMOUNT,
          confirmationsChecked: fundDecoded.confirmations,
        },
        claim: {
          txid: claimTxid,
          vsize: claim.vsize,
          coreVsize: claimAccept.vsize,
          feeSats: claim.fee,
          coreFeeSats: btcToSats(claimAccept.fees.base),
          alicePayoutSats: btcToSats(aliceUtxo.value),
          preimageMatched: true,
        },
      };
    }

    // ==================================================================
    // Scenario 2: Consensus & Policy Script Rejection Negative Suite
    // ==================================================================
    {
      const tip0 = await rpc('getblockcount');
      // Choose locktime = tip0 + 2 and mine 2 blocks so CLTV is satisfied when testing
      // Alice signing the Refund branch (proving OP_CHECKSIG rejects her, not CLTV!).
      const locktime = tip0 + 2;
      const gen = secret.generate();
      const sBytes = Buffer.from(gen.secret.slice(2), 'hex');
      const redeemScript = htlc.buildRedeemScript({
        hashlock: gen.hashlock,
        alicePubkey: aliceKey.publicKey,
        bobPubkey: bobKey.publicKey,
        locktime,
      });

      const funding = fund.buildFundingTx({
        keyPair: bobKey,
        utxos: [nextBobUtxo()],
        witnessScript: redeemScript,
        amount: LOCK_AMOUNT,
        feeRate: 2,
        network: NETWORK,
      });
      await rpc('sendrawtransaction', [funding.hex]);
      await mine(2);
      const tipNow = await rpc('getblockcount');
      assert.ok(tipNow >= locktime, 'tip must be >= locktime so Refund negative test hits OP_CHECKSIG');

      const htlcUtxo = { txid: funding.txid, vout: 0, value: LOCK_AMOUNT };
      const localCtx = {
        amount: LOCK_AMOUNT,
        redeemScript,
        scriptPubKey: htlc.p2wshScriptPubKey(redeemScript),
        chain: { tipHeight: tipNow },
      };

      // Positive controls using buildCustomHtlcSpend to prove valid Claim & Refund pass on this exact UTXO
      const ctrlClaim = buildCustomHtlcSpend({
        utxo: htlcUtxo,
        destination: alicePayout.address,
        feeSats: 500,
        redeemScript,
        signingKeyPair: aliceKey,
        buildWitness: (sig) => [sig, sBytes, Buffer.from([0x01]), redeemScript],
      });
      assert.equal((await testAccept(rpc, ctrlClaim.hex)).allowed, true, 'positive control claim must be accepted');
      assert.equal(verify.checkHtlcSpend(ctrlClaim.hex, 0, localCtx).ok, true);

      const ctrlRefund = buildCustomHtlcSpend({
        utxo: htlcUtxo,
        destination: bobPayout.address,
        feeSats: 500,
        locktime,
        sequence: htlc.SEQUENCE_REFUND,
        redeemScript,
        signingKeyPair: bobKey,
        buildWitness: (sig) => [sig, Buffer.alloc(0), redeemScript],
      });
      assert.equal((await testAccept(rpc, ctrlRefund.hex)).allowed, true, 'positive control refund must be accepted');
      assert.equal(verify.checkHtlcSpend(ctrlRefund.hex, 0, localCtx).ok, true);

      // (2a) Wrong 32-byte secret (s' != s)
      const wrongSecret = Buffer.from(sBytes);
      wrongSecret[0] ^= 0xff;
      const tx2a = buildCustomHtlcSpend({
        utxo: htlcUtxo,
        destination: alicePayout.address,
        feeSats: 500,
        redeemScript,
        signingKeyPair: aliceKey,
        buildWitness: (sig) => [sig, wrongSecret, Buffer.from([0x01]), redeemScript],
      });
      const res2a = await testAccept(rpc, tx2a.hex);
      assert.equal(res2a.allowed, false);
      assert.match(res2a['reject-reason'], /OP_EQUALVERIFY/i);
      assert.equal(verify.checkHtlcSpend(tx2a.hex, 0, localCtx).ok, false);

      // (2b) Non-32-byte preimage (31 bytes AND 33 bytes)
      // Also fund dedicated locks whose hashlock ACTUALLY EQUALS sha256(p31) and sha256(p33),
      // proving bitcoind rejects specifically on `OP_SIZE 32 OP_EQUALVERIFY` even when sha256(p) == H!
      const preimage31 = crypto.randomBytes(31);
      const preimage33 = crypto.randomBytes(33);

      const tx2b31SameLock = buildCustomHtlcSpend({
        utxo: htlcUtxo,
        destination: alicePayout.address,
        feeSats: 500,
        redeemScript,
        signingKeyPair: aliceKey,
        buildWitness: (sig) => [sig, preimage31, Buffer.from([0x01]), redeemScript],
      });
      const res2b31SameLock = await testAccept(rpc, tx2b31SameLock.hex);
      assert.equal(res2b31SameLock.allowed, false);
      assert.match(res2b31SameLock['reject-reason'], /OP_EQUALVERIFY/i);
      assert.equal(verify.checkHtlcSpend(tx2b31SameLock.hex, 0, localCtx).ok, false);

      const tx2b33SameLock = buildCustomHtlcSpend({
        utxo: htlcUtxo,
        destination: alicePayout.address,
        feeSats: 500,
        redeemScript,
        signingKeyPair: aliceKey,
        buildWitness: (sig) => [sig, preimage33, Buffer.from([0x01]), redeemScript],
      });
      const res2b33SameLock = await testAccept(rpc, tx2b33SameLock.hex);
      assert.equal(res2b33SameLock.allowed, false);
      assert.match(res2b33SameLock['reject-reason'], /OP_EQUALVERIFY/i);
      assert.equal(verify.checkHtlcSpend(tx2b33SameLock.hex, 0, localCtx).ok, false);

      // Hash-matching 31-byte & 33-byte isolation tests (OP_SHA256 <H> would succeed, ONLY OP_SIZE rejects)
      const h31 = crypto.createHash('sha256').update(preimage31).digest();
      const rs31 = htlc.buildRedeemScript({
        hashlock: h31,
        alicePubkey: aliceKey.publicKey,
        bobPubkey: bobKey.publicKey,
        locktime: tipNow + 20,
      });
      const fund31 = fund.buildFundingTx({
        keyPair: bobKey,
        utxos: [nextBobUtxo()],
        witnessScript: rs31,
        amount: LOCK_AMOUNT,
        feeRate: 2,
        network: NETWORK,
      });
      const h33 = crypto.createHash('sha256').update(preimage33).digest();
      const rs33 = htlc.buildRedeemScript({
        hashlock: h33,
        alicePubkey: aliceKey.publicKey,
        bobPubkey: bobKey.publicKey,
        locktime: tipNow + 20,
      });
      const fund33 = fund.buildFundingTx({
        keyPair: bobKey,
        utxos: [nextBobUtxo()],
        witnessScript: rs33,
        amount: LOCK_AMOUNT,
        feeRate: 2,
        network: NETWORK,
      });
      await rpc('sendrawtransaction', [fund31.hex]);
      await rpc('sendrawtransaction', [fund33.hex]);
      await mine(1);

      const tx2b31HashMatch = buildCustomHtlcSpend({
        utxo: { txid: fund31.txid, vout: 0, value: LOCK_AMOUNT },
        destination: alicePayout.address,
        feeSats: 500,
        redeemScript: rs31,
        signingKeyPair: aliceKey,
        buildWitness: (sig) => [sig, preimage31, Buffer.from([0x01]), rs31],
      });
      const res2b31HashMatch = await testAccept(rpc, tx2b31HashMatch.hex);
      assert.equal(res2b31HashMatch.allowed, false);
      assert.match(res2b31HashMatch['reject-reason'], /OP_EQUALVERIFY/i);
      assert.equal(verify.checkHtlcSpend(tx2b31HashMatch.hex, 0, { amount: LOCK_AMOUNT, redeemScript: rs31 }).ok, false);

      const tx2b33HashMatch = buildCustomHtlcSpend({
        utxo: { txid: fund33.txid, vout: 0, value: LOCK_AMOUNT },
        destination: alicePayout.address,
        feeSats: 500,
        redeemScript: rs33,
        signingKeyPair: aliceKey,
        buildWitness: (sig) => [sig, preimage33, Buffer.from([0x01]), rs33],
      });
      const res2b33HashMatch = await testAccept(rpc, tx2b33HashMatch.hex);
      assert.equal(res2b33HashMatch.allowed, false);
      assert.match(res2b33HashMatch['reject-reason'], /OP_EQUALVERIFY/i);
      assert.equal(verify.checkHtlcSpend(tx2b33HashMatch.hex, 0, { amount: LOCK_AMOUNT, redeemScript: rs33 }).ok, false);

      // (2c) Non-minimal OP_IF selector (0x02 instead of 0x01) -> MINIMALIF
      const tx2c = buildCustomHtlcSpend({
        utxo: htlcUtxo,
        destination: alicePayout.address,
        feeSats: 500,
        redeemScript,
        signingKeyPair: aliceKey,
        buildWitness: (sig) => [sig, sBytes, Buffer.from([0x02]), redeemScript],
      });
      const res2c = await testAccept(rpc, tx2c.hex);
      assert.equal(res2c.allowed, false);
      assert.match(res2c['reject-reason'], /minimal/i);
      assert.equal(verify.checkHtlcSpend(tx2c.hex, 0, localCtx).ok, false);

      // (2d) Wrong signer key: Bob signing Claim branch AND Alice signing Refund branch
      const tx2dBobClaim = buildCustomHtlcSpend({
        utxo: htlcUtxo,
        destination: bobPayout.address,
        feeSats: 500,
        redeemScript,
        signingKeyPair: bobKey,
        buildWitness: (sig) => [sig, sBytes, Buffer.from([0x01]), redeemScript],
      });
      const res2dBobClaim = await testAccept(rpc, tx2dBobClaim.hex);
      assert.equal(res2dBobClaim.allowed, false);
      assert.match(res2dBobClaim['reject-reason'], /CHECK\(MULTI\)SIG|EVAL_FALSE|NULLFAIL/i);
      assert.equal(verify.checkHtlcSpend(tx2dBobClaim.hex, 0, localCtx).ok, false);

      const tx2dAliceRefund = buildCustomHtlcSpend({
        utxo: htlcUtxo,
        destination: alicePayout.address,
        feeSats: 500,
        locktime,
        sequence: htlc.SEQUENCE_REFUND,
        redeemScript,
        signingKeyPair: aliceKey,
        buildWitness: (sig) => [sig, Buffer.alloc(0), redeemScript],
      });
      const res2dAliceRefund = await testAccept(rpc, tx2dAliceRefund.hex);
      assert.equal(res2dAliceRefund.allowed, false);
      assert.match(res2dAliceRefund['reject-reason'], /CHECK\(MULTI\)SIG|EVAL_FALSE|NULLFAIL/i);
      assert.equal(verify.checkHtlcSpend(tx2dAliceRefund.hex, 0, localCtx).ok, false);

      // (2e) Legacy 113-byte script without OP_SIZE rejected locally by decodeRedeemScript / verifyLock / buildFundingTx
      const legacyLocktime = 300_000; // 3-byte script number -> exact 113-byte legacy witnessScript
      const legacyScript = Buffer.from(
        bitcoin.script.compile([
          OPS.OP_IF,
          OPS.OP_SHA256,
          Buffer.from(gen.hashlock.slice(2), 'hex'),
          OPS.OP_EQUALVERIFY,
          Buffer.from(aliceKey.publicKey),
          OPS.OP_ELSE,
          Buffer.from(bitcoin.script.number.encode(legacyLocktime)),
          OPS.OP_CHECKLOCKTIMEVERIFY,
          OPS.OP_DROP,
          Buffer.from(bobKey.publicKey),
          OPS.OP_ENDIF,
          OPS.OP_CHECKSIG,
        ])
      );
      assert.equal(legacyScript.length, 113, `expected 113-byte legacy script, got ${legacyScript.length}`);

      let decodeErr = null;
      try {
        htlc.decodeRedeemScript(legacyScript);
      } catch (e) {
        decodeErr = e.message;
      }
      assert.match(decodeErr || '', /legacy layout without OP_SIZE 32 OP_EQUALVERIFY/);

      let verifyLockErr = null;
      try {
        htlc.verifyLock({
          redeemScript: legacyScript,
          address: htlc.p2wshAddress(legacyScript, NETWORK),
          network: NETWORK,
        });
      } catch (e) {
        verifyLockErr = e.message;
      }
      assert.match(verifyLockErr || '', /legacy layout without OP_SIZE 32 OP_EQUALVERIFY/);

      let fundLegacyErr = null;
      try {
        fund.buildFundingTx({
          keyPair: bobKey,
          utxos: [bobUtxos[0]],
          witnessScript: legacyScript,
          amount: LOCK_AMOUNT,
          feeRate: 2,
          network: NETWORK,
        });
      } catch (e) {
        fundLegacyErr = e.message;
      }
      assert.match(fundLegacyErr || '', /legacy layout without OP_SIZE 32 OP_EQUALVERIFY/);

      results.scenario2_negative_script_suite = {
        ok: true,
        positiveControlsAccepted: { claim: true, refund: true },
        '2a_wrong_secret': { allowed: res2a.allowed, rejectReason: res2a['reject-reason'] },
        '2b_non_32_byte_preimage': {
          preimage31_standardLock: { allowed: res2b31SameLock.allowed, rejectReason: res2b31SameLock['reject-reason'] },
          preimage33_standardLock: { allowed: res2b33SameLock.allowed, rejectReason: res2b33SameLock['reject-reason'] },
          preimage31_hashMatchingLock: {
            allowed: res2b31HashMatch.allowed,
            rejectReason: res2b31HashMatch['reject-reason'],
          },
          preimage33_hashMatchingLock: {
            allowed: res2b33HashMatch.allowed,
            rejectReason: res2b33HashMatch['reject-reason'],
          },
        },
        '2c_non_minimal_if_0x02': { allowed: res2c.allowed, rejectReason: res2c['reject-reason'] },
        '2d_wrong_signer': {
          bobSigningClaim: { allowed: res2dBobClaim.allowed, rejectReason: res2dBobClaim['reject-reason'] },
          aliceSigningRefundAtMatureHeight: {
            allowed: res2dAliceRefund.allowed,
            rejectReason: res2dAliceRefund['reject-reason'],
          },
        },
        '2e_legacy_113_byte_script': {
          scriptBytes: legacyScript.length,
          decodeRedeemScriptError: decodeErr,
          verifyLockError: verifyLockErr,
          buildFundingTxError: fundLegacyErr,
        },
      };
    }

    // ==================================================================
    // Scenario 3: Exact T_b vs T_b + 1 CLTV Boundary Enforcement
    // ==================================================================
    {
      const startHeight = await rpc('getblockcount');
      const T_b = startHeight + 6;
      const gen = secret.generate();
      const redeemScript = htlc.buildRedeemScript({
        hashlock: gen.hashlock,
        alicePubkey: aliceKey.publicKey,
        bobPubkey: bobKey.publicKey,
        locktime: T_b,
      });

      const funding = fund.buildFundingTx({
        keyPair: bobKey,
        utxos: [nextBobUtxo()],
        witnessScript: redeemScript,
        amount: LOCK_AMOUNT,
        feeRate: 2,
        network: NETWORK,
      });
      await rpc('sendrawtransaction', [funding.hex]);

      // Mine to exact height T_b - 1
      const blocksToTbMinus1 = T_b - 1 - startHeight;
      assert.equal(blocksToTbMinus1, 5);
      await mine(blocksToTbMinus1);
      const heightBefore = await rpc('getblockcount');
      assert.equal(heightBefore, T_b - 1);
      assert.equal(htlc.isLocktimeReached(T_b, { tipHeight: heightBefore }), false);

      const htlcUtxo = { txid: funding.txid, vout: 0, value: LOCK_AMOUNT };
      const refund = htlc.buildRefundTx({
        redeemScript,
        utxo: htlcUtxo,
        destination: bobPayout.address,
        network: NETWORK,
        keyPair: bobKey,
        feeRate: 3,
      });
      assert.equal(refund.tx.locktime, T_b);
      assert.equal(refund.tx.ins[0].sequence, htlc.SEQUENCE_REFUND);

      // At T_b - 1, canonical Refund (nLockTime = T_b) must be rejected as non-final
      const rejectNonFinal = await testAccept(rpc, refund.hex);
      assert.equal(rejectNonFinal.allowed, false);
      assert.match(rejectNonFinal['reject-reason'], /non-final/i);

      // Forged Refund with nLockTime = T_b - 1 bypasses finality gate and MUST fail consensus CLTV
      const forgedRefund = buildCustomHtlcSpend({
        utxo: htlcUtxo,
        destination: bobPayout.address,
        feeSats: 500,
        locktime: T_b - 1,
        sequence: htlc.SEQUENCE_REFUND,
        redeemScript,
        signingKeyPair: bobKey,
        buildWitness: (sig) => [sig, Buffer.alloc(0), redeemScript],
      });
      const rejectCltv = await testAccept(rpc, forgedRefund.hex);
      assert.equal(rejectCltv.allowed, false);
      assert.match(rejectCltv['reject-reason'], /locktime/i);

      // Mine 1 block to reach exact height T_b
      await mine(1);
      const heightAtTb = await rpc('getblockcount');
      assert.equal(heightAtTb, T_b);
      assert.equal(htlc.isLocktimeReached(T_b, { tipHeight: heightAtTb }), true);

      // The EXACT SAME Refund tx must now be accepted by mempool
      const acceptAtTb = await testAccept(rpc, refund.hex);
      assert.equal(acceptAtTb.allowed, true, `refund at T_b rejected: ${acceptAtTb['reject-reason']}`);
      assert.equal(acceptAtTb.vsize, refund.vsize, 'refund vsize must match bitcoind');
      assert.equal(btcToSats(acceptAtTb.fees.base), refund.fee, 'refund fee must match bitcoind');

      const refundTxid = await rpc('sendrawtransaction', [refund.hex]);
      assert.equal(refundTxid, refund.txid);

      // Mine 1 block -> mined in block T_b + 1
      const [minedBlockHash] = await mine(1);
      const heightMined = await rpc('getblockcount');
      assert.equal(heightMined, T_b + 1);

      const refundDecoded = await rpc('getrawtransaction', [refundTxid, true]);
      assert.equal(refundDecoded.confirmations, 1);
      assert.equal(refundDecoded.blockhash, minedBlockHash);
      assert.equal(minedBlockHash, await rpc('getblockhash', [T_b + 1]));

      const bobOut = await rpc('gettxout', [refundTxid, 0, true]);
      assert.ok(bobOut, 'Bob refund payout UTXO must exist');
      assert.equal(bobOut.scriptPubKey.address, bobPayout.address);
      assert.equal(btcToSats(bobOut.value), refund.outputValue);
      assert.equal(await rpc('gettxout', [funding.txid, 0, true]), null, 'HTLC outpoint must be spent');

      results.scenario3_cltv_boundary = {
        ok: true,
        T_b,
        at_T_b_minus_1: {
          tipHeight: heightBefore,
          canonicalRefund_nLockTime_Tb: {
            allowed: rejectNonFinal.allowed,
            rejectReason: rejectNonFinal['reject-reason'],
          },
          forgedRefund_nLockTime_TbMinus1: {
            allowed: rejectCltv.allowed,
            rejectReason: rejectCltv['reject-reason'],
          },
        },
        at_T_b: {
          tipHeight: heightAtTb,
          canonicalRefundAccepted: acceptAtTb.allowed,
          vsize: refund.vsize,
          coreVsize: acceptAtTb.vsize,
          feeSats: refund.fee,
          coreFeeSats: btcToSats(acceptAtTb.fees.base),
        },
        minedBlockHeight: heightMined,
        refundTxid,
        bobPayoutSats: btcToSats(bobOut.value),
      };
    }

    // ==================================================================
    // Scenario 4: Live BIP-125 RBF Fee-Bump Relay (Funding, Claim, Refund)
    // ==================================================================
    {
      // (4a) Funding RBF via buildFundingReplacementTx (2 -> 10 sat/vB)
      const tip0 = await rpc('getblockcount');
      const genClaimRbf = secret.generate();
      const sClaimRbf = Buffer.from(genClaimRbf.secret.slice(2), 'hex');
      const rs4ab = htlc.buildRedeemScript({
        hashlock: genClaimRbf.hashlock,
        alicePubkey: aliceKey.publicKey,
        bobPubkey: bobKey.publicKey,
        locktime: tip0 + 20,
      });

      const fundLow = fund.buildFundingTx({
        keyPair: bobKey,
        utxos: [nextBobUtxo()],
        witnessScript: rs4ab,
        amount: LOCK_AMOUNT,
        feeRate: 2,
        network: NETWORK,
      });
      const fundLowAcc = await testAccept(rpc, fundLow.hex);
      assert.equal(fundLowAcc.allowed, true);
      assert.equal(fundLowAcc.vsize, fundLow.vsize);
      assert.equal(btcToSats(fundLowAcc.fees.base), fundLow.fee);
      await rpc('sendrawtransaction', [fundLow.hex]);
      const memFundLow = await rpc('getmempoolentry', [fundLow.txid]);
      assert.ok(memFundLow);

      const fundHigh = fund.buildFundingReplacementTx({
        keyPair: bobKey,
        baseInputs: fundLow.inputs,
        witnessScript: rs4ab,
        amount: LOCK_AMOUNT,
        feeRate: 10,
        network: NETWORK,
      });
      assert.notEqual(fundHigh.txid, fundLow.txid);
      assert.ok(fundHigh.fee > fundLow.fee);

      const fundHighAcc = await testAccept(rpc, fundHigh.hex);
      assert.equal(fundHighAcc.allowed, true, `funding RBF rejected: ${fundHighAcc['reject-reason']}`);
      assert.equal(fundHighAcc.vsize, fundHigh.vsize);
      assert.equal(btcToSats(fundHighAcc.fees.base), fundHigh.fee);
      await rpc('sendrawtransaction', [fundHigh.hex]);

      const memFundHigh = await rpc('getmempoolentry', [fundHigh.txid]);
      assert.ok(memFundHigh);
      const evictedFundLow = await expectRpcError(
        () => rpc('getmempoolentry', [fundLow.txid]),
        -5,
        'evicted funding low-fee tx'
      );

      await mine(1);
      assert.equal((await rpc('getrawtransaction', [fundHigh.txid, true])).confirmations, 1);
      await expectRpcError(() => rpc('getrawtransaction', [fundLow.txid, true]), -5, 'old funding tx not mined');

      // (4b) Claim RBF (2 -> 12 sat/vB) on the confirmed HTLC output from (4a)
      const htlcUtxo4b = { txid: fundHigh.txid, vout: 0, value: LOCK_AMOUNT };
      const claimLow = htlc.buildClaimTx({
        redeemScript: rs4ab,
        utxo: htlcUtxo4b,
        destination: alicePayout.address,
        network: NETWORK,
        preimage: sClaimRbf,
        keyPair: aliceKey,
        feeRate: 2,
      });
      const claimLowAcc = await testAccept(rpc, claimLow.hex);
      assert.equal(claimLowAcc.allowed, true);
      assert.equal(claimLowAcc.vsize, claimLow.vsize);
      assert.equal(btcToSats(claimLowAcc.fees.base), claimLow.fee);
      await rpc('sendrawtransaction', [claimLow.hex]);
      assert.ok(await rpc('getmempoolentry', [claimLow.txid]));

      const claimHigh = htlc.buildClaimTx({
        redeemScript: rs4ab,
        utxo: htlcUtxo4b,
        destination: alicePayout.address,
        network: NETWORK,
        preimage: sClaimRbf,
        keyPair: aliceKey,
        feeRate: 12,
      });
      assert.notEqual(claimHigh.txid, claimLow.txid);
      assert.ok(claimHigh.fee > claimLow.fee);

      const claimHighAcc = await testAccept(rpc, claimHigh.hex);
      assert.equal(claimHighAcc.allowed, true, `claim RBF rejected: ${claimHighAcc['reject-reason']}`);
      assert.equal(claimHighAcc.vsize, claimHigh.vsize);
      assert.equal(btcToSats(claimHighAcc.fees.base), claimHigh.fee);
      await rpc('sendrawtransaction', [claimHigh.hex]);

      assert.ok(await rpc('getmempoolentry', [claimHigh.txid]));
      const evictedClaimLow = await expectRpcError(
        () => rpc('getmempoolentry', [claimLow.txid]),
        -5,
        'evicted claim low-fee tx'
      );

      await mine(1);
      assert.equal((await rpc('getrawtransaction', [claimHigh.txid, true])).confirmations, 1);
      const claimHighOut = await rpc('gettxout', [claimHigh.txid, 0, true]);
      assert.equal(btcToSats(claimHighOut.value), claimHigh.outputValue);

      // (4c) Refund RBF (2 -> 12 sat/vB) at height >= T_b
      const tip4c = await rpc('getblockcount');
      const T_b_4c = tip4c + 2;
      const genRefundRbf = secret.generate();
      const rs4c = htlc.buildRedeemScript({
        hashlock: genRefundRbf.hashlock,
        alicePubkey: aliceKey.publicKey,
        bobPubkey: bobKey.publicKey,
        locktime: T_b_4c,
      });
      const fund4c = fund.buildFundingTx({
        keyPair: bobKey,
        utxos: [nextBobUtxo()],
        witnessScript: rs4c,
        amount: LOCK_AMOUNT,
        feeRate: 2,
        network: NETWORK,
      });
      await rpc('sendrawtransaction', [fund4c.hex]);
      await mine(2);
      assert.ok((await rpc('getblockcount')) >= T_b_4c);

      const htlcUtxo4c = { txid: fund4c.txid, vout: 0, value: LOCK_AMOUNT };
      const refundLow = htlc.buildRefundTx({
        redeemScript: rs4c,
        utxo: htlcUtxo4c,
        destination: bobPayout.address,
        network: NETWORK,
        keyPair: bobKey,
        feeRate: 2,
      });
      const refundLowAcc = await testAccept(rpc, refundLow.hex);
      assert.equal(refundLowAcc.allowed, true);
      assert.equal(refundLowAcc.vsize, refundLow.vsize);
      assert.equal(btcToSats(refundLowAcc.fees.base), refundLow.fee);
      await rpc('sendrawtransaction', [refundLow.hex]);
      assert.ok(await rpc('getmempoolentry', [refundLow.txid]));

      const refundHigh = htlc.buildRefundTx({
        redeemScript: rs4c,
        utxo: htlcUtxo4c,
        destination: bobPayout.address,
        network: NETWORK,
        keyPair: bobKey,
        feeRate: 12,
      });
      assert.notEqual(refundHigh.txid, refundLow.txid);
      assert.ok(refundHigh.fee > refundLow.fee);

      const refundHighAcc = await testAccept(rpc, refundHigh.hex);
      assert.equal(refundHighAcc.allowed, true, `refund RBF rejected: ${refundHighAcc['reject-reason']}`);
      assert.equal(refundHighAcc.vsize, refundHigh.vsize);
      assert.equal(btcToSats(refundHighAcc.fees.base), refundHigh.fee);
      await rpc('sendrawtransaction', [refundHigh.hex]);

      assert.ok(await rpc('getmempoolentry', [refundHigh.txid]));
      const evictedRefundLow = await expectRpcError(
        () => rpc('getmempoolentry', [refundLow.txid]),
        -5,
        'evicted refund low-fee tx'
      );

      await mine(1);
      assert.equal((await rpc('getrawtransaction', [refundHigh.txid, true])).confirmations, 1);
      const refundHighOut = await rpc('gettxout', [refundHigh.txid, 0, true]);
      assert.equal(btcToSats(refundHighOut.value), refundHigh.outputValue);

      results.scenario4_rbf_relay = {
        ok: true,
        '4a_funding_rbf': {
          original: {
            txid: fundLow.txid,
            vsize: fundLow.vsize,
            coreVsize: fundLowAcc.vsize,
            feeSats: fundLow.fee,
            feeRate: 2,
          },
          replacement: {
            txid: fundHigh.txid,
            vsize: fundHigh.vsize,
            coreVsize: fundHighAcc.vsize,
            feeSats: fundHigh.fee,
            feeRate: 10,
          },
          originalEvictedError: evictedFundLow.message,
          minedReplacement: true,
        },
        '4b_claim_rbf': {
          original: {
            txid: claimLow.txid,
            vsize: claimLow.vsize,
            coreVsize: claimLowAcc.vsize,
            feeSats: claimLow.fee,
            feeRate: 2,
          },
          replacement: {
            txid: claimHigh.txid,
            vsize: claimHigh.vsize,
            coreVsize: claimHighAcc.vsize,
            feeSats: claimHigh.fee,
            feeRate: 12,
          },
          originalEvictedError: evictedClaimLow.message,
          minedReplacement: true,
        },
        '4c_refund_rbf': {
          original: {
            txid: refundLow.txid,
            vsize: refundLow.vsize,
            coreVsize: refundLowAcc.vsize,
            feeSats: refundLow.fee,
            feeRate: 2,
          },
          replacement: {
            txid: refundHigh.txid,
            vsize: refundHigh.vsize,
            coreVsize: refundHighAcc.vsize,
            feeSats: refundHigh.fee,
            feeRate: 12,
          },
          originalEvictedError: evictedRefundLow.message,
          minedReplacement: true,
        },
      };
    }

    // ==================================================================
    // Scenario 5: Live Mempool T_b Race (Unconfirmed Alice Claim vs Competing Higher-Fee Bob Refund)
    // ==================================================================
    {
      const startHeight = await rpc('getblockcount');
      const T_b = startHeight + 4;
      const gen = secret.generate();
      const sBytes = Buffer.from(gen.secret.slice(2), 'hex');
      const redeemScript = htlc.buildRedeemScript({
        hashlock: gen.hashlock,
        alicePubkey: aliceKey.publicKey,
        bobPubkey: bobKey.publicKey,
        locktime: T_b,
      });

      const funding = fund.buildFundingTx({
        keyPair: bobKey,
        utxos: [nextBobUtxo()],
        witnessScript: redeemScript,
        amount: LOCK_AMOUNT,
        feeRate: 2,
        network: NETWORK,
      });
      await rpc('sendrawtransaction', [funding.hex]);
      await mine(4);
      assert.equal(await rpc('getblockcount'), T_b);

      const htlcUtxo = { txid: funding.txid, vout: 0, value: LOCK_AMOUNT };

      // Alice broadcasts low-fee Claim (2 sat/vB) at height == T_b (unconfirmed in mempool)
      const aliceClaim = htlc.buildClaimTx({
        redeemScript,
        utxo: htlcUtxo,
        destination: alicePayout.address,
        network: NETWORK,
        preimage: sBytes,
        keyPair: aliceKey,
        feeRate: 2,
      });
      const aliceClaimAcc = await testAccept(rpc, aliceClaim.hex);
      assert.equal(aliceClaimAcc.allowed, true);
      assert.equal(aliceClaimAcc.vsize, aliceClaim.vsize);
      assert.equal(btcToSats(aliceClaimAcc.fees.base), aliceClaim.fee);
      await rpc('sendrawtransaction', [aliceClaim.hex]);
      assert.ok(await rpc('getmempoolentry', [aliceClaim.txid]));

      // Bob fetches unconfirmed mempool tx and extracts Alice's secret BEFORE any block is mined
      const mempoolClaimDecoded = await rpc('getrawtransaction', [aliceClaim.txid, true]);
      assert.equal(mempoolClaimDecoded.confirmations, undefined, 'Alice claim must still be unconfirmed');
      const mempoolClaimHex = await rpc('getrawtransaction', [aliceClaim.txid, false]);
      const extractedPreimage = verify.extractPreimage(mempoolClaimHex, {
        hashlock: gen.hashlock,
        redeemScript,
        inputIndex: 0,
      });
      assert.ok(extractedPreimage && extractedPreimage.equals(sBytes), 'Bob must extract s from unconfirmed mempool tx');

      // Bob broadcasts competing higher-fee Refund (20 sat/vB) spending the exact same HTLC outpoint
      const bobRefund = htlc.buildRefundTx({
        redeemScript,
        utxo: htlcUtxo,
        destination: bobPayout.address,
        network: NETWORK,
        keyPair: bobKey,
        feeRate: 20,
      });
      const bobRefundAcc = await testAccept(rpc, bobRefund.hex);
      assert.equal(bobRefundAcc.allowed, true, `competing refund rejected: ${bobRefundAcc['reject-reason']}`);
      assert.equal(bobRefundAcc.vsize, bobRefund.vsize);
      assert.equal(btcToSats(bobRefundAcc.fees.base), bobRefund.fee);
      await rpc('sendrawtransaction', [bobRefund.hex]);

      // Verify BIP-125 eviction of Alice's low-fee claim
      assert.ok(await rpc('getmempoolentry', [bobRefund.txid]));
      const evictedAlice = await expectRpcError(
        () => rpc('getmempoolentry', [aliceClaim.txid]),
        -5,
        'Alice claim evicted by competing Bob refund'
      );

      // Mine 1 block -> Bob's refund confirms, Alice's claim is dropped
      await mine(1);
      const bobRefundDecoded = await rpc('getrawtransaction', [bobRefund.txid, true]);
      assert.equal(bobRefundDecoded.confirmations, 1);
      await expectRpcError(() => rpc('getrawtransaction', [aliceClaim.txid, true]), -5, 'Alice claim never mined');

      const bobRefundOut = await rpc('gettxout', [bobRefund.txid, 0, true]);
      assert.ok(bobRefundOut);
      assert.equal(btcToSats(bobRefundOut.value), bobRefund.outputValue);
      assert.equal(await rpc('gettxout', [aliceClaim.txid, 0, true]), null);

      results.scenario5_mempool_tb_race = {
        ok: true,
        T_b,
        aliceLowFeeClaim: {
          txid: aliceClaim.txid,
          vsize: aliceClaim.vsize,
          coreVsize: aliceClaimAcc.vsize,
          feeSats: aliceClaim.fee,
          feeRate: 2,
        },
        bobExtractedSecretFromMempoolBeforeConfirmation: true,
        bobCompetingHighFeeRefund: {
          txid: bobRefund.txid,
          vsize: bobRefund.vsize,
          coreVsize: bobRefundAcc.vsize,
          feeSats: bobRefund.fee,
          feeRate: 20,
          payoutSats: btcToSats(bobRefundOut.value),
        },
        aliceClaimEvictedError: evictedAlice.message,
        bobRefundMinedConfirmations: bobRefundDecoded.confirmations,
      };
    }

    // ==================================================================
    // Scenario 6: Live Reorg Simulation (invalidateblock + reconsiderblock)
    // ==================================================================
    {
      const tip0 = await rpc('getblockcount');
      const gen = secret.generate();
      const redeemScript = htlc.buildRedeemScript({
        hashlock: gen.hashlock,
        alicePubkey: aliceKey.publicKey,
        bobPubkey: bobKey.publicKey,
        locktime: tip0 + 20,
      });

      const funding = fund.buildFundingTx({
        keyPair: bobKey,
        utxos: [nextBobUtxo()],
        witnessScript: redeemScript,
        amount: LOCK_AMOUNT,
        feeRate: 2,
        network: NETWORK,
      });
      await rpc('sendrawtransaction', [funding.hex]);

      const [B1] = await mine(1);
      const atB1 = await rpc('getrawtransaction', [funding.txid, true]);
      assert.equal(atB1.confirmations, 1);
      assert.equal(atB1.blockhash, B1);

      const [B2, B3] = await mine(2);
      const tipBeforeReorg = await rpc('getblockcount');
      const atB3 = await rpc('getrawtransaction', [funding.txid, true]);
      assert.equal(atB3.confirmations, 3);
      assert.equal(await rpc('getbestblockhash'), B3);

      // Invalidate B2 -> confirmations must drop from 3 to 1
      await rpc('invalidateblock', [B2]);
      assert.equal(await rpc('getbestblockhash'), B1);
      assert.equal(await rpc('getblockcount'), tipBeforeReorg - 2);
      const afterInvalidateB2 = await rpc('getrawtransaction', [funding.txid, true]);
      assert.equal(afterInvalidateB2.confirmations, 1);

      // Invalidate B1 -> funding tx must drop back to unconfirmed (mempool, confirmations absent / 0)
      await rpc('invalidateblock', [B1]);
      assert.equal(await rpc('getblockcount'), tipBeforeReorg - 3);
      assert.ok(await rpc('getmempoolentry', [funding.txid]), 'disconnected funding tx should re-enter mempool');
      const afterInvalidateB1 = await rpc('getrawtransaction', [funding.txid, true]);
      assert.equal(
        afterInvalidateB1.confirmations ?? 0,
        0,
        `expected 0/absent confirmations after invalidateblock(B1), got ${afterInvalidateB1.confirmations}`
      );
      assert.equal(afterInvalidateB1.blockhash, undefined);

      // Reconsider B1 and B2 -> chain tip and 3 confirmations must restore cleanly
      await rpc('reconsiderblock', [B1]);
      await rpc('reconsiderblock', [B2]);
      assert.equal(await rpc('getbestblockhash'), B3);
      assert.equal(await rpc('getblockcount'), tipBeforeReorg);
      const afterReconsider = await rpc('getrawtransaction', [funding.txid, true]);
      assert.equal(afterReconsider.confirmations, 3);
      assert.equal(afterReconsider.blockhash, B1);
      await expectRpcError(
        () => rpc('getmempoolentry', [funding.txid]),
        -5,
        'reconfirmed funding tx should leave mempool'
      );

      results.scenario6_reorg_simulation = {
        ok: true,
        fundingTxid: funding.txid,
        blocks: { B1, B2, B3 },
        confirmationsAtB1: atB1.confirmations,
        confirmationsAtB3: atB3.confirmations,
        confirmationsAfterInvalidateB2: afterInvalidateB2.confirmations,
        confirmationsAfterInvalidateB1: afterInvalidateB1.confirmations ?? 0,
        confirmationsAfterReconsider: afterReconsider.confirmations,
        tipRestoredToB3: (await rpc('getbestblockhash')) === B3,
      };
    }

    const summary = {
      ok: true,
      network: NETWORK_NAME,
      bitcoindBin,
      bitcoindVersion: node.version,
      bitcoindSubversion: node.subversion,
      scenariosPassed: Object.keys(results).length,
      scenarios: results,
    };
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    await node.stop();
  }
}

run().catch((err) => {
  console.error(
    JSON.stringify(
      {
        ok: false,
        error: err && err.message ? err.message : String(err),
        stack: err && err.stack ? err.stack : undefined,
      },
      null,
      2
    )
  );
  process.exit(1);
});
