'use strict';
/*
 * Bob's funding transaction: P2WPKH inputs (his signet key) -> the P2WSH HTLC
 * output (+ P2WPKH change back to the same key).
 *
 *   inputs   native P2WPKH, witness [ <sig> <pubkey> ], nSequence 0xfffffffd (RBF)
 *   outputs  [0] = OP_0 <sha256(witnessScript)>  amount
 *            [1] = change to the funding key's P2WPKH address (omitted if < dust)
 *
 * Signing: BIP143, scriptCode = 76a914 <hash160(pubkey)> 88ac, SIGHASH_ALL,
 * DER low-S low-R. Coin selection: largest-first until amount + fee is
 * covered (fee recomputed for the real input count). Nothing is broadcast here.
 */
const crypto = require('crypto');
const bitcoin = require('bitcoinjs-lib');
const htlc = require('./htlc');
const { resolveNetwork } = require('./network');

const SEQUENCE_RBF = 0xfffffffd;
const SIGHASH_ALL = bitcoin.Transaction.SIGHASH_ALL;
const DUST_P2WPKH = 294;
const DUST_P2WSH = 330;
/** Marginal vsize of one native P2WPKH input (~68 vB). */
const INPUT_VSIZE_P2WPKH = 68;
/** Conservative P2WSH HTLC claim vsize (1-in 1-out P2WPKH is ~139 vB, P2WSH/P2TR ~151 vB). */
const EST_CLAIM_VSIZE = 155;

/**
 * Economic minimum HTLC lock amount in satoshis so a claim/refund at `claimFeeRate`
 * (floored at 2 sat/vB) still yields an above-dust payout even to P2WSH/P2TR (330 sats).
 */
function minEconomicLockSats(claimFeeRate = 2) {
  if (typeof claimFeeRate !== 'number' || !Number.isFinite(claimFeeRate) || claimFeeRate < 0) {
    throw new Error(`claimFeeRate must be a non-negative finite number (got ${claimFeeRate})`);
  }
  const rate = Math.ceil(Math.max(claimFeeRate, 2));
  return Math.max(DUST_P2WSH, EST_CLAIM_VSIZE * rate + DUST_P2WSH);
}

function hash160(b) {
  return crypto.createHash('ripemd160').update(crypto.createHash('sha256').update(b).digest()).digest();
}

/** P2WPKH address + scriptPubKey for a compressed pubkey. */
function p2wpkh(pubkey, network) {
  const pub = Buffer.from(pubkey);
  if (pub.length !== 33) throw new Error('p2wpkh needs a 33-byte compressed pubkey');
  const net = resolveNetwork(network);
  const spk = Buffer.concat([Buffer.from([0x00, 0x14]), hash160(pub)]);
  return { address: bitcoin.address.fromOutputScript(spk, net), scriptPubKey: spk, scriptCode: Buffer.concat([Buffer.from('76a914', 'hex'), hash160(pub), Buffer.from('88ac', 'hex')]) };
}

function toSatsNumber(x, what) {
  const v = typeof x === 'bigint' ? x : Number.isSafeInteger(x) ? BigInt(x) : null;
  if (v === null || v < 0n || v > 2100000000000000n) throw new Error(`${what}: not a valid satoshi amount`);
  return v;
}

/**
 * Largest-first selection. utxos: [{txid, vout, value}]. Returns the chosen
 * subset plus the running total, or throws if funds are insufficient.
 */
function selectUtxos(utxos, needed) {
  const sorted = utxos.slice().sort((a, b) => Number(BigInt(b.value) - BigInt(a.value)));
  const chosen = [];
  let total = 0n;
  for (const u of sorted) {
    chosen.push(u);
    total += BigInt(u.value);
    if (total >= needed) return { chosen, total };
  }
  throw new Error(`insufficient funds: have ${total} sats in ${utxos.length} utxo(s), need ${needed}`);
}

/**
 * Build + sign the funding tx.
 * @param {object} p
 *   keyPair      ECPair of the funding key (all utxos must be its P2WPKH outputs)
 *   utxos        [{txid, vout, value}] spendable by keyPair (confirmed ones, ideally)
 *   witnessScript HTLC redeem script (bytes/hex); the output pays OP_0 <sha256(script)>
 *   amount       sats to lock
 *   feeRate      sat/vB (integer >= 1)
 *   network      'signet' (default via resolveNetwork)
 *   changeAddress optional; default = the funding key's own P2WPKH address
 * @returns {{tx, hex, txid, vout: 0, vsize, fee, feeRate, inputs, change, changeAddress, address}}
 */
function buildFundingTx({ keyPair, utxos, witnessScript, amount, feeRate, network, changeAddress }) {
  if (!keyPair || !keyPair.publicKey) throw new Error('keyPair required');
  const net = resolveNetwork(network);
  const rs = htlc._toBuf(witnessScript, 'witnessScript');
  htlc.decodeRedeemScript(rs); // must be our HTLC template
  const amt = toSatsNumber(amount, 'amount');
  if (amt < BigInt(DUST_P2WSH)) throw new Error(`amount ${amt} sats is below the P2WSH dust threshold ${DUST_P2WSH}`);
  if (!Number.isInteger(feeRate) || feeRate < 1) throw new Error('feeRate must be an integer >= 1 sat/vB');
  if (!Array.isArray(utxos) || !utxos.length) throw new Error('no spendable utxos');
  const seen = new Set();
  for (const u of utxos) {
    if (!/^[0-9a-f]{64}$/i.test(u.txid) || !Number.isInteger(u.vout) || u.vout < 0) throw new Error('bad utxo');
    toSatsNumber(u.value, 'utxo.value');
    const k = `${u.txid.toLowerCase()}:${u.vout}`;
    if (seen.has(k)) throw new Error(`duplicate utxo ${k}`);
    seen.add(k);
  }

  const me = p2wpkh(keyPair.publicKey, net);
  const htlcSpk = htlc.p2wshScriptPubKey(rs);
  const address = bitcoin.address.fromOutputScript(htlcSpk, net);
  const changeSpk = changeAddress ? Buffer.from(bitcoin.address.toOutputScript(changeAddress, net)) : me.scriptPubKey;
  const changeAddr = changeAddress || me.address;
  const dummySig = Buffer.alloc(72, 0x30);
  const pub = Buffer.from(keyPair.publicKey);

  // Iterate: the fee depends on the input count, which depends on the fee.
  const changeDust = BigInt(htlc.dustThreshold(changeSpk));
  const maxRounds = Math.max(10, utxos.length + 1);
  let needed = amt;
  let chosen, total, fee, change, tx;
  for (let round = 0; round < maxRounds; round++) {
    ({ chosen, total } = selectUtxos(utxos, needed));
    const mk = (withChange) => {
      const t = new bitcoin.Transaction();
      t.version = 2;
      t.locktime = 0;
      for (const u of chosen) t.addInput(Buffer.from(u.txid, 'hex').reverse(), u.vout, SEQUENCE_RBF);
      t.addOutput(htlcSpk, amt);
      if (withChange) t.addOutput(changeSpk, 0n);
      for (let i = 0; i < chosen.length; i++) t.setWitness(i, [dummySig, pub]);
      return t;
    };
    const vWith = mk(true).virtualSize();
    const feeWith = BigInt(feeRate * vWith);
    change = total - amt - feeWith;
    if (change >= changeDust) {
      fee = feeWith;
      tx = mk(true);
      tx.outs[1].value = change;
      break;
    }
    // change would be dust: drop it, everything above amount goes to fees
    const vWithout = mk(false).virtualSize();
    const feeWithout = BigInt(feeRate * vWithout);
    if (total >= amt + feeWithout) {
      fee = total - amt;
      change = 0n;
      tx = mk(false);
      break;
    }
    if (chosen.length >= utxos.length) {
      throw new Error(`insufficient funds: have ${total} sats in ${utxos.length} utxo(s), need ${amt + feeWithout}`);
    }
    // Pull in the next UTXO cleanly without skipping viable changeless combinations.
    needed = amt + feeWithout;
    if (needed <= total) needed = total + 1n;
    if (round === maxRounds - 1) throw new Error('insufficient funds after fee');
  }
  if (!tx) throw new Error('insufficient funds: could not cover amount + fee');

  // Sign every input (BIP143, P2WPKH scriptCode).
  for (let i = 0; i < chosen.length; i++) {
    const digest = Buffer.from(tx.hashForWitnessV0(i, me.scriptCode, toSatsNumber(chosen[i].value, 'utxo.value'), SIGHASH_ALL));
    const sig = Buffer.from(bitcoin.script.signature.encode(keyPair.sign(digest, true), SIGHASH_ALL));
    tx.setWitness(i, [sig, pub]);
  }

  return {
    tx,
    hex: tx.toHex(),
    txid: tx.getId(),
    vout: 0,
    address,
    amount: Number(amt),
    vsize: tx.virtualSize(),
    fee: Number(fee),
    feeRate,
    effectiveFeeRate: Number(fee) / tx.virtualSize(),
    inputs: chosen.map((u) => ({ txid: u.txid, vout: u.vout, value: Number(u.value) })),
    change: Number(change),
    changeAddress: change > 0n ? changeAddr : null,
  };
}

/**
 * Build + sign a BIP-125 RBF replacement of an unconfirmed funding tx.
 * Preserves ALL `baseInputs` (so the replacement conflicts with the pending funding tx),
 * pays the exact same HTLC P2WSH output & amount, reduces Bob's change (folding dust change
 * into fee if needed), and optionally pulls in additional confirmed `extraUtxos` if baseInputs
 * alone have insufficient spare balance.
 */
function buildFundingReplacementTx({ keyPair, baseInputs, extraUtxos = [], witnessScript, amount, feeRate, network, changeAddress }) {
  if (!keyPair || !keyPair.publicKey) throw new Error('keyPair required');
  const net = resolveNetwork(network);
  const rs = htlc._toBuf(witnessScript, 'witnessScript');
  htlc.decodeRedeemScript(rs);
  const amt = toSatsNumber(amount, 'amount');
  if (amt < BigInt(DUST_P2WSH)) throw new Error(`amount ${amt} sats is below the P2WSH dust threshold ${DUST_P2WSH}`);
  if (!Number.isInteger(feeRate) || feeRate < 1) throw new Error('feeRate must be an integer >= 1 sat/vB');
  if (!Array.isArray(baseInputs) || !baseInputs.length) throw new Error('baseInputs required');
  const baseKeys = new Set();
  for (const u of baseInputs) {
    if (!/^[0-9a-f]{64}$/i.test(u.txid) || !Number.isInteger(u.vout) || u.vout < 0) throw new Error('bad baseInput');
    toSatsNumber(u.value, 'baseInput.value');
    const k = `${u.txid.toLowerCase()}:${u.vout}`;
    if (baseKeys.has(k)) throw new Error(`duplicate input ${k}`);
    baseKeys.add(k);
  }
  const extras = [];
  const extraKeys = new Set();
  for (const u of extraUtxos || []) {
    if (!/^[0-9a-f]{64}$/i.test(u.txid) || !Number.isInteger(u.vout) || u.vout < 0) throw new Error('bad extraUtxo');
    toSatsNumber(u.value, 'extraUtxo.value');
    const k = `${u.txid.toLowerCase()}:${u.vout}`;
    if (baseKeys.has(k) || extraKeys.has(k)) throw new Error(`duplicate input ${k}`);
    extraKeys.add(k);
    extras.push(u);
  }
  extras.sort((a, b) => Number(BigInt(b.value) - BigInt(a.value)));

  const me = p2wpkh(keyPair.publicKey, net);
  const htlcSpk = htlc.p2wshScriptPubKey(rs);
  const address = bitcoin.address.fromOutputScript(htlcSpk, net);
  const changeSpk = changeAddress ? Buffer.from(bitcoin.address.toOutputScript(changeAddress, net)) : me.scriptPubKey;
  const changeAddr = changeAddress || me.address;
  const changeDust = BigInt(htlc.dustThreshold(changeSpk));
  const dummySig = Buffer.alloc(73, 0x30);
  const pub = Buffer.from(keyPair.publicKey);

  const chosen = baseInputs.slice();
  let total = chosen.reduce((s, u) => s + BigInt(u.value), 0n);
  let extraIdx = 0;
  let tx = null;
  let fee = 0n;
  let change = 0n;

  for (;;) {
    const mk = (withChange) => {
      const t = new bitcoin.Transaction();
      t.version = 2;
      t.locktime = 0;
      for (const u of chosen) t.addInput(Buffer.from(u.txid, 'hex').reverse(), u.vout, SEQUENCE_RBF);
      t.addOutput(htlcSpk, amt);
      if (withChange) t.addOutput(changeSpk, 0n);
      for (let i = 0; i < chosen.length; i++) t.setWitness(i, [dummySig, pub]);
      return t;
    };
    const vWith = mk(true).virtualSize();
    const feeWith = BigInt(feeRate * vWith);
    change = total - amt - feeWith;
    if (change >= changeDust) {
      fee = feeWith;
      tx = mk(true);
      tx.outs[1].value = change;
      break;
    }
    const vWithout = mk(false).virtualSize();
    const feeWithout = BigInt(feeRate * vWithout);
    if (total >= amt + feeWithout) {
      fee = total - amt;
      change = 0n;
      tx = mk(false);
      break;
    }
    if (extraIdx >= extras.length) {
      throw new Error(`insufficient funds to raise funding fee to ${feeRate} sat/vB: have ${total} sats, need at least ${amt + feeWithout}`);
    }
    const next = extras[extraIdx++];
    chosen.push(next);
    total += BigInt(next.value);
  }

  for (let i = 0; i < chosen.length; i++) {
    const digest = Buffer.from(tx.hashForWitnessV0(i, me.scriptCode, toSatsNumber(chosen[i].value, 'utxo.value'), SIGHASH_ALL));
    const sig = Buffer.from(bitcoin.script.signature.encode(keyPair.sign(digest, true), SIGHASH_ALL));
    tx.setWitness(i, [sig, pub]);
  }

  return {
    tx,
    hex: tx.toHex(),
    txid: tx.getId(),
    vout: 0,
    address,
    amount: Number(amt),
    vsize: tx.virtualSize(),
    fee: Number(fee),
    feeRate,
    effectiveFeeRate: Number(fee) / tx.virtualSize(),
    inputs: chosen.map((u) => ({ txid: u.txid.toLowerCase(), vout: u.vout, value: Number(u.value) })),
    change: Number(change),
    changeAddress: change > 0n ? changeAddr : null,
  };
}

/**
 * Sweep all given P2WPKH UTXOs owned by `keyPair` into a single output at `destination`.
 * Refuses if the output after fee would be below dust.
 */
function buildSweepTx({ keyPair, utxos, destination, feeRate, network }) {
  if (!keyPair || !keyPair.publicKey) throw new Error('keyPair required');
  const net = resolveNetwork(network);
  if (!Number.isInteger(feeRate) || feeRate < 1) throw new Error('feeRate must be an integer >= 1 sat/vB');
  if (!Array.isArray(utxos) || !utxos.length) throw new Error('no spendable utxos to sweep');
  const seen = new Set();
  const minInputCost = BigInt(INPUT_VSIZE_P2WPKH) * BigInt(feeRate);
  const economic = [];
  const skippedUneconomic = [];
  let total = 0n;
  for (const u of utxos) {
    if (!/^[0-9a-f]{64}$/i.test(u.txid) || !Number.isInteger(u.vout) || u.vout < 0) throw new Error('bad utxo');
    const k = `${u.txid.toLowerCase()}:${u.vout}`;
    if (seen.has(k)) throw new Error(`duplicate utxo ${k}`);
    seen.add(k);
    const val = toSatsNumber(u.value, 'utxo.value');
    if (val <= minInputCost) {
      skippedUneconomic.push({ txid: u.txid.toLowerCase(), vout: u.vout, value: Number(val) });
    } else {
      economic.push(u);
      total += val;
    }
  }
  if (!economic.length) {
    throw new Error(
      `no economic utxos to sweep at ${feeRate} sat/vB (all ${utxos.length} utxo(s) have value <= ${minInputCost} sats per ${INPUT_VSIZE_P2WPKH}-vB P2WPKH input)`
    );
  }
  const warnings = [];
  if (skippedUneconomic.length > 0) {
    warnings.push(
      `skipped ${skippedUneconomic.length} uneconomic utxo(s) with value <= ${minInputCost} sats at ${feeRate} sat/vB (${skippedUneconomic.map((u) => `${u.txid}:${u.vout}=${u.value}`).join(', ')})`
    );
  }
  const destSpk = typeof destination === 'string'
    ? Buffer.from(bitcoin.address.toOutputScript(destination, net))
    : htlc._toBuf(destination, 'destination');
  const me = p2wpkh(keyPair.publicKey, net);
  const dummySig = Buffer.alloc(73, 0x30);
  const pub = Buffer.from(keyPair.publicKey);

  const tx = new bitcoin.Transaction();
  tx.version = 2;
  tx.locktime = 0;
  for (const u of economic) tx.addInput(Buffer.from(u.txid, 'hex').reverse(), u.vout, SEQUENCE_RBF);
  tx.addOutput(destSpk, 0n);
  for (let i = 0; i < economic.length; i++) tx.setWitness(i, [dummySig, pub]);

  const estVsize = tx.virtualSize();
  const fee = BigInt(Math.ceil(feeRate * estVsize));
  const outValue = total - fee;
  const dust = BigInt(htlc.dustThreshold(destSpk));
  if (outValue < dust) {
    throw new Error(`sweep output ${outValue} sats is below the dust threshold ${dust} (input ${total}, fee ${fee} at ${feeRate} sat/vB)`);
  }
  tx.outs[0].value = outValue;

  for (let i = 0; i < economic.length; i++) {
    const digest = Buffer.from(tx.hashForWitnessV0(i, me.scriptCode, toSatsNumber(economic[i].value, 'utxo.value'), SIGHASH_ALL));
    const sig = Buffer.from(bitcoin.script.signature.encode(keyPair.sign(digest, true), SIGHASH_ALL));
    tx.setWitness(i, [sig, pub]);
  }

  return {
    tx,
    hex: tx.toHex(),
    txid: tx.getId(),
    vsize: tx.virtualSize(),
    fee: Number(fee),
    feeRate,
    effectiveFeeRate: Number(fee) / tx.virtualSize(),
    inputSats: Number(total),
    outputValue: Number(outValue),
    inputs: economic.map((u) => ({ txid: u.txid.toLowerCase(), vout: u.vout, value: Number(u.value) })),
    skippedUneconomic,
    warnings,
  };
}

/**
 * Check every input of a funding tx: P2WPKH witness [sig, pubkey] where the
 * pubkey matches `pubkey` and the signature verifies over the BIP143 digest
 * for the given input values. Returns {ok, errors}.
 */
function checkFundingTx(txOrHex, { pubkey, inputValues }) {
  const tx = typeof txOrHex === 'string' ? bitcoin.Transaction.fromHex(txOrHex) : txOrHex;
  const errors = [];
  const pub = Buffer.from(pubkey);
  if (pub.length !== 33) throw new Error('checkFundingTx needs a 33-byte compressed pubkey');
  const scriptCode = Buffer.concat([Buffer.from('76a914', 'hex'), hash160(pub), Buffer.from('88ac', 'hex')]);
  if (!tx.ins.length) {
    errors.push('transaction has no inputs');
    return { ok: false, errors };
  }
  if (!Array.isArray(inputValues) || inputValues.length !== tx.ins.length) {
    errors.push(`inputValues length (${Array.isArray(inputValues) ? inputValues.length : 'invalid'}) does not match tx inputs (${tx.ins.length})`);
    return { ok: false, errors };
  }
  const ecc = require('tiny-secp256k1');
  tx.ins.forEach((inp, i) => {
    if (inp.script && inp.script.length > 0) {
      errors.push(`input ${i}: scriptSig must be empty for native P2WPKH`);
    }
    const w = (inp.witness || []).map((x) => Buffer.from(x));
    if (w.length !== 2) return errors.push(`input ${i}: witness has ${w.length} items, expected 2`);
    if (!w[1].equals(pub)) return errors.push(`input ${i}: pubkey mismatch`);
    let d;
    try {
      d = bitcoin.script.signature.decode(w[0]);
    } catch (e) {
      return errors.push(`input ${i}: bad DER (${e.message})`);
    }
    if (d.hashType !== SIGHASH_ALL) return errors.push(`input ${i}: hashtype ${d.hashType}`);
    let val;
    try {
      val = toSatsNumber(inputValues[i], 'inputValue');
    } catch (e) {
      return errors.push(`input ${i}: ${e.message}`);
    }
    const digest = Buffer.from(tx.hashForWitnessV0(i, scriptCode, val, SIGHASH_ALL));
    if (!ecc.verify(digest, pub, d.signature, true)) errors.push(`input ${i}: signature does not verify`);
  });
  return { ok: errors.length === 0, errors };
}

module.exports = {
  buildFundingTx,
  buildFundingReplacementTx,
  buildSweepTx,
  checkFundingTx,
  selectUtxos,
  p2wpkh,
  hash160,
  minEconomicLockSats,
  SEQUENCE_RBF,
  DUST_P2WPKH,
  DUST_P2WSH,
  INPUT_VSIZE_P2WPKH,
  EST_CLAIM_VSIZE,
};
