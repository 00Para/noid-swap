# NOID <-> BTC atomic swap: Bitcoin side (P2WSH SHA-256 HTLC)

> **Status (`v0.6.0`): Bitcoin Mainnet ENABLED (`BTC_MAINNET_ENABLED = true`) alongside Signet & Regtest.**
> Signet remains the default; pass `--network mainnet` / `BTC_NETWORK=mainnet` (or `--profile btc-mainnet` in `swap-cli btc`) for Bitcoin Mainnet. Mainnet enforces dual verified Esplora explorers, pinned mainnet genesis (`000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f`), lock range `[10_000, 25_000_000]` sats, `minConfirmations >= 3`, no `--ignore-cutoff` / `--allow-unconfirmed`, and `defaultMaxFeeRate = 200` sat/vB.

Library, tests, regtest E2E harness, an offline demo, and a **Signet + Mainnet live-run CLI** for the
Bitcoin half of the swap. No bitcoind is needed for the Esplora CLI: the library and unit tests are fully
offline, and `scripts/live.js` talks to dual public block-explorer REST APIs (`mempool.space` + `blockstream.info`).
Defaults to signet; mainnet is explicit (`--network mainnet` / `BTC_NETWORK=mainnet`) and never selected implicitly.

| File | Purpose |
|------|---------|
| `src/htlc.js` | Redeem script (the design's section 3.1 script, with `OP_SIZE 32 OP_EQUALVERIFY`), P2WSH address, strict decoder (rejects the old layout without the size check), claim and refund tx builders |
| `src/verify.js` | Minimal script-logic checker for claim/refund spends, and `extractPreimage` for the watcher |
| `src/secret.js` | Mirror of `../eth/scripts/secret.js` (32 random bytes, `sha256` hashlock) |
| `src/network.js` | Network selection (`signet` default, `mainnet` enabled via `BTC_MAINNET_ENABLED = true` in `v0.6.0`, `regtest` for library/regtest-e2e) and pinned genesis hashes/profiles |
| `src/fund.js` | Bob's funding tx: P2WPKH inputs -> P2WSH HTLC output + change; largest-first coin selection; RBF replacement & throwaway-key sweep (`buildSweepTx`) |
| `src/esplora.js` | Esplora-style REST client for Signet (`mempool.space/signet` + `blockstream.info/signet`) and Mainnet (`mempool.space` + `blockstream.info`, dual verified hosts mandatory), configurable fee cap (default `50` signet / `200` mainnet, max `2000` sat/vB), `verifyChain` genesis pinning, dual F5 freshness & outspend consensus |
| `scripts/live.js` | Live-run CLI: `keygen address balance tip lock status claim refund sweep broadcast watch`; see "Live run (signet & mainnet)" and `SAFETY.md` |
| `scripts/regtest-e2e.js` | Real Bitcoin Core `v32.1.0` `-regtest` E2E verification harness (6/6 scenarios + `buildSweepTx` + `testmempoolaccept`) |
| `SAFETY.md` | The live layer's gates one by one, regtest & live public Signet soak verification records, and honest operational boundaries |
| `test/*.test.js` | Offline `node:test` suite covering HTLC scripts, secret parity, funding/sweep/RBF builders, Esplora dual-host client, and full CLI/mainnet guardrails |
| `scripts/demo.js` | Prints keys, `s`, `H`, address, and example claim/refund hex. Offline, no broadcast |

## Install and test

```sh
npm install
npm test            # node --test "test/*.test.js"  (150 passing, offline)
node scripts/demo.js
node src/secret.js [--json]
```

Dependencies: `bitcoinjs-lib` 7.x, `ecpair` 3.x, `tiny-secp256k1` 2.x. Node 22+ (tested on v22.23.4; `npm test` uses the `node --test` glob form, which needs Node 21+).

## The script

```
OP_IF
  OP_SIZE 32 OP_EQUALVERIFY
  OP_SHA256 <H> OP_EQUALVERIFY <alicePubkey>
OP_ELSE
  <locktime> OP_CHECKLOCKTIMEVERIFY OP_DROP <bobPubkey>
OP_ENDIF
OP_CHECKSIG
```

This is exactly the script of `docs/protocol-design.md` section 3.1. Serialized:

```
63 82 01 20 88 a8 20 <H:32> 88 21 <alice:33> 67 <push locktime> b1 75 21 <bob:33> 68 ac
```

`OP_SIZE` pushes the length of the preimage without removing it, so
`32 OP_EQUALVERIFY` checks the length and leaves the preimage for `OP_SHA256`.
The number 32 is the data push `01 20` (`OP_1..OP_16` stop at 16).

Funded as native P2WSH (`OP_0 <sha256(script)>`, bech32 `tb1q...` / `bc1q...`
/ `bcrt1q...`). 117 bytes with a 3-byte locktime.

Test vector (`test/htlc.test.js`; alice = pubkey of private key 1, bob = pubkey of
private key 2, `H = sha256(32 zero bytes)`, locktime 2,500,000), witness script:

```
63820120 88a820 66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925 88
21 0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798
67 03a02526 b175
21 02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5 68ac
```

(one line, no spaces: `6382012088a82066687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f292588210279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f817986703a02526b1752102c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee568ac`). Its signet/testnet address is `tb1q050pzk5rhgck75kyvymgeva80pka5g005mh6fz7vv6qxhaml3ajscrlwxt`; its P2WSH scriptPubKey is `00207d1e115a83ba316f52c461368cb3a7786dda21efa6efa48bcc66806bf77f8f65`.

**Not compatible with the earlier layout.** Before 2026-11-04 the library built the
same script *without* `OP_SIZE 32 OP_EQUALVERIFY` (113 bytes). `decodeRedeemScript`,
`verifyLock`, `checkHtlcSpend`, `extractPreimage` and the CLI reject that layout
("legacy layout without OP_SIZE"), so an address derived by the old code is never
mistaken for a valid HTLC. (Nothing has ever been broadcast from this library.)

* **Claim (Alice)**, witness `[ <sig> <s> 0x01 <redeemScript> ]`. `0x01` is the
  `OP_TRUE` that selects the IF branch. `s` must be exactly 32 bytes. No time
  limit on this path.
* **Refund (Bob)**, witness `[ <sig> <empty> <redeemScript> ]`. The empty
  vector is `OP_FALSE` (ELSE branch). Tx must have `nLockTime >= locktime`
  (same kind) and the input `nSequence = 0xfffffffd` (design section 3.1; opts in
  to BIP125 RBF so Bob can fee-bump a stuck refund).
* Signatures: DER, low-S, `SIGHASH_ALL`, BIP143 digest, scriptCode = the whole
  redeem script (no `OP_CODESEPARATOR`). Public keys must be 33-byte
  compressed (segwit standardness).
* The IF argument must be exactly `0x01` or empty (MINIMALIF policy); the
  builders and the checker enforce that.

```js
const { buildRedeemScript, p2wshAddress, decodeRedeemScript, verifyLock,
        buildClaimTx, buildRefundTx, checkHtlcSpend, extractPreimage } = require('./src');

const redeemScript = buildRedeemScript({ hashlock, alicePubkey, bobPubkey, locktime });
const address = p2wshAddress(redeemScript, 'signet');          // Bob funds this

// Counterparty (Alice) verifies what Bob shows her before locking on NOID:
verifyLock({ redeemScript, address, network: 'signet',
             expected: { hashlock, alicePubkey, bobPubkey, minLocktime, maxLocktime } });

// Alice claims (reveals s):
const claim = buildClaimTx({ redeemScript, utxo: { txid, vout, value }, destination: aliceAddr,
                             network: 'signet', preimage: s, keyPair: aliceKey, feeRate: 5 });
// Bob refunds after the timeout:
const refund = buildRefundTx({ redeemScript, utxo: { txid, vout, value }, destination: bobAddr,
                               network: 'signet', keyPair: bobKey, feeRate: 5 });
// claim.hex / refund.hex, .txid, .vsize, .fee, .outputValue

// Bob's watcher, on any tx seen spending the lock:
const s = extractPreimage(txHex, { hashlock });   // Buffer(32) or null; always re-checks sha256(s) == H
```

`decodeRedeemScript` is strict: it only accepts the exact bytes
`buildRedeemScript` would produce for the fields it extracts (non-minimal
pushes, PUSHDATA forms, extra opcodes, trailing bytes are all rejected). Show a
counterparty the script, not just the address.

### Network switch

`network` is a name (`'testnet'` default, `'signet'`, `'regtest'`, `'mainnet'`)
or a bitcoinjs-lib network object. The default can also come from
`BTC_NETWORK`. `signet` and `testnet4` use the same address and WIF
parameters as testnet (`tb1...`), so they are aliases. Mainnet is never
selected implicitly, and `scripts/demo.js` refuses it.

## Locktime semantics

* `locktime < 500,000,000` is an absolute **block height**; `>= 500,000,000` is
  a **UNIX time** in seconds, compared with median-time-past (BIP113), which
  lags wall-clock by about an hour. **Use block heights.**
* A height-`N` refund is mineable in block `N+1`; it is relayable once the tip
  is at height `>= N` (`isLocktimeReached(N, { tipHeight })`). A time-`N` refund
  needs `N <` MTP of the tip.
* The refund tx's `nLockTime` must be `>= locktime` and of the **same kind**
  (a height script cannot be satisfied by a time `nLockTime`, or vice versa).
* **Refund inputs must set `nSequence < 0xffffffff`.** A final sequence
  disables `nLockTime`, and `OP_CHECKLOCKTIMEVERIFY` then fails. We use
  `0xfffffffd` (the builder refuses `0xffffffff`).
* CLTV only gates the refund. Alice can claim at any time until a refund is
  actually mined. The swap's safety margin therefore comes from choosing this
  locktime **earlier** than the NOID-side timeout (see below).

## Roles and timeouts

Alice holds NOID and generated `s`; Bob holds BTC.

1. Alice runs `node src/secret.js`, shares only `H`, keeps `s`.
2. Alice locks NOID under `H` with the **longer** timeout `T_A`.
3. Bob verifies it, then funds the P2WSH address above (same `H`, Alice's and
   Bob's pubkeys) with the **shorter** timeout `T_B` (this `locktime`).
4. Alice verifies the script and the funding (`verifyLock`, confirmations,
   amount), then claims the BTC. The witness publishes `s`.
5. Bob's watcher calls `extractPreimage` on the claim (mempool or block) and
   claims on the NOID side before `T_A`.
6. If Alice never claims, Bob refunds at `T_B`; Alice reclaims NOID at `T_A`.

Margins: `T_A - T_B` must cover Bob noticing the reveal and claiming on NOID,
plus confirmation and clock-skew slack (hours, not minutes). Bitcoin block
intervals are exponentially distributed, so 144 blocks is "about a day", not
exactly. Alice should claim well before `locktime` with a generous fee: if the
claim is still unconfirmed when Bob's refund becomes valid, Bob can confirm the
refund, keep his BTC, and also use the `s` he saw in the mempool on NOID.

## How `s` becomes public

The claim witness contains `s` in the clear (32 raw bytes, second stack item).
It is visible to everyone as soon as the claim hits the mempool, before it
confirms. It cannot be stolen on Bitcoin: the claim also needs Alice's
signature, so seeing `s` does not let anyone else spend this output. It *can*
be used on any other lock that uses the same `H` on any chain, so **never reuse
`s` or `H`** across swaps.

Encoding is identical to the Ethereum leg (see `../eth/README.md`): `s` is 32
raw bytes, `H = SHA-256(s)` over exactly those bytes (not hex text, not
keccak256). The test vector `s = 00..00` gives
`0x66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925`.
`src/secret.js` asserts, per generated secret, that this hashlock equals the
eth encoding, and `test/secret.test.js` also runs the real `eth/scripts/secret.js`
and compares.

The script constrains the *length* of the witness item: `OP_SIZE 32
OP_EQUALVERIFY` makes the claim fail unless `s` is exactly 32 bytes, like the
Ethereum and Parano1d legs. So even if you accept an `H` produced by someone
else, a revealed preimage is always the 32-byte value the other chains expect
(`H` taken from a longer or shorter preimage can never be claimed here).
`buildClaimTx` also refuses anything but 32 bytes, `checkHtlcSpend` flags a
claim whose preimage is not 32 bytes, and `extractPreimage` never returns one.

## Fees, RBF/CPFP, dust

* **The claim pays its own fee.** There is a single input (the HTLC) and a
  single output, so `output = amount - fee`. Measured: claim to a P2WPKH
  address is about 139 vB, refund about 131 vB (the claim carries the 32-byte
  preimage). Give `feeRate` (sat/vB, sized with a worst-case 73-byte signature
  so the real rate is slightly higher) or an absolute `fee`.
* **Dust.** The output must be above the dust threshold or it will not relay:
  294 sats (P2WPKH), 330 (P2WSH, P2TR), 546 (P2PKH) at the default 3 sat/vB
  dust rate. The builders throw below it. A lock that is too small relative to
  fee rates may be uneconomic to claim or refund, so lock well above
  `~150 vB * expected feeRate + dust`.
* **RBF.** Both inputs use `nSequence = 0xfffffffd` (design section 3.1; opts in to
  BIP125). Alice can re-sign the same claim at a higher fee (the replacement
  reveals the same `s`), and Bob can re-sign a refund stuck in the mempool at a
  higher fee (`nLockTime` and the script's CLTV are unchanged, and `0xfffffffd`
  is still below `0xffffffff`, so CLTV stays enforced). Only the key holder can create a
  conflicting spend of a given branch, but the *two branches conflict with each
  other* near the locktime, and whichever confirms first wins.
* **CPFP.** The claim output pays Alice directly, so she can spend the
  unconfirmed output in a child with a high fee to pull the parent in. Bob
  cannot do this for Alice, and the HTLC itself has no anchor output. Fee
  bumping the claim is Alice's job; do it before the locktime, not after.
* There are no additional inputs, so a claim cannot be fee-bumped by adding
  inputs (that would need `SIGHASH_ANYONECANPAY`, not used here).
* Always run `testmempoolaccept` on a real node before broadcasting. The
  checker in `src/verify.js` is a minimal re-implementation of this one script
  and is not a substitute.

## Taproot alternative (out of scope for v1)

A P2TR output with two tapleaf scripts (hash-and-sig leaf; CLTV-and-sig leaf)
would hide whichever branch is not used, shrinking the footprint and making the
swap look like an ordinary spend until a leaf is revealed.

## Live run (signet & mainnet)

Tooling for the Bitcoin swap leg on **Signet** (default) and **Mainnet** (`--network mainnet` or `BTC_NETWORK=mainnet`, enabled in `v0.6.0` via `BTC_MAINNET_ENABLED = true`), without requiring a local node. Cross-network keys, addresses, endpoints, and swap files are strictly refused both ways: signet runs reject mainnet keys (`5`/`K`/`L`), mainnet addresses (`bc1…`), and non-`/signet/` APIs; mainnet runs reject signet/testnet/regtest/liquid keys, addresses (`tb1…`), and endpoints, and always require two verified Esplora explorers. Fresh secret per swap, dry run first, explicit confirmation before every `--send`.

Plain words: on Bitcoin there is no contract, only a *script*. Bob pays signet
coins to an address that is the hash of the script above. The coins can leave
that address in exactly two ways: Alice signs **and** shows the secret `s` (the
*claim*, which is the *reveal*), or Bob signs after block height `T_b` (the
*refund*). The explorer API is a window onto the chain: it tells us the tip
height, whether the address is funded, and whether (and how) the coins left.

### API

| Variable | Default | Meaning |
|---|---|---|
| `BTC_NETWORK` | `signet` | `signet` (`testnet`) or `mainnet` (`bitcoin`); must match `--network` if both are set |
| `BTC_API_URL` | `https://mempool.space/signet/api` (signet) / `https://mempool.space/api` (mainnet) | primary Esplora-style base (must match selected network) |
| `BTC_API_FALLBACK_URL` | `https://blockstream.info/signet/api` (signet) / `https://blockstream.info/api` (mainnet) | fallback & dual-corroboration host; `""` disables on signet (refused on mainnet where 2 verified hosts are mandatory) |

Endpoints used (`src/esplora.js`): `GET /block-height/0` (chain identity, below), `GET /blocks/tip/height`, `GET /address/:addr/utxo`,
`GET /tx/:txid`, `GET /tx/:txid/hex`, `GET /tx/:txid/status`, `GET /tx/:txid/outspend/:vout`,
`GET /fee-estimates`, `POST /tx` (body = raw hex, answer = txid). Fee rate = the
API's estimate for a 2-block target, rounded up, **floor 1 sat/vB, default cap 50 sat/vB on signet / 200 sat/vB on mainnet**
(configurable `1..=2000` via `--max-fee-rate N`; fails closed on empty/invalid estimates; on 2026-11-04 blockstream's signet `fee-estimates` returned 3,901 sat/vB for
some targets, so the cap is not optional). `--fee-rate N` overrides within `[estimate, maxFeeRate]` (hard floor on `claim`/`refund`/`sweep`).

**Chain identity.** A `/signet/` or `/api` URL path is only a naming convention. Before its first request every command asks each configured host for block 0 (`GET /block-height/0`) and compares it with the pinned genesis hash for the selected network: public signet `00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6` (both default signet hosts answered it on 2026-11-05) or Bitcoin mainnet `000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f`. A host that reports another genesis stops the command; a host that cannot be verified is dropped for the rest of the run, so the fallback logic never routes a request to it. On mainnet (or with `--require-dual`), fewer than 2 distinct verified hosts fails closed; on signet without `--require-dual`, dropping to 1 host emits a downgrade warning and no verified host left is an error. A custom (non-default) signet has another genesis and is refused.

Verified live on 2026-11-04 (read-only): tip height, address utxo, tx, tx hex,
tx status, outspend (spent and unspent), fee-estimates on both hosts, the 404
shape, and the fallback (primary pointed at a dead host, blockstream answered).
The only `POST /tx` ever made at that milestone was a deliberate 1-byte invalid body to record the
error shape (`400`, "TX decode failed").

**Verified Live Public Signet Broadcast Soak (2026-12-02, dual-explorer `--require-dual`, `--max-fee-rate 5`):**
Both `https://mempool.space/signet/api` and `https://blockstream.info/signet/api` corroborated genesis `00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6`, tip heights (`333417` → `333431`, `skew: 0`), F5 header freshness, raw tx hex, confirmations, and outspends end-to-end:
- **Scenario 1 (Happy Path — `Lock` → Negative Probes → `K_FUND = 3` Confirmations → `Claim` → `Watch` Preimage Extraction):**
  - `Lock` (`100,000` sats, `locktime = 333447`, P2WSH `tb1qc5ewfmfthje07mc59qzfvpkhgkak4lafgrjhdwtxqxulxvrcuxesr2gu2s`): `a4bbf51094916485076084f1e4bb19ac343c58d40050933a94993a9e8228fb14:0` (confirmed at height `333418`, `153` vB, `765` sats fee @ `5 sat/vB`)
  - Live negative probes: wrong secret (`sha256(secret) != hashlock`), unconfirmed claim, and premature refund all rejected pre-broadcast
  - `Claim` (Alice at 4 confirmations, `K_FUND = 3` satisfied): `f21311fff3d05007697f27db63617ade8d58e8083fa7ae1af087fcfc9c4e8654` (confirmed at height `333422`, `139` vB, `700` sats fee, `99,300` sats to `tb1qf3amtzytrmnxwsm95djgw7recfa2acun4v9pm7`, `scriptCheck.ok: true`, `preimageFound: true`, `preimageMatchesHashlock: true`, `sha256: 0x014d625ebc7087d9017f798a3c133021b971d9d71af43212d0512b561a1553f6`)
  - `watch --require-dual` detected the mempool claim and verified the revealed preimage before confirmation
- **Scenario 2 (Expiry Path — `Lock` → Confirmed Premature-Refund Probe → `CLTV` Maturity → `Refund`):**
  - `Lock` (`50,000` sats, `locktime = 333430`, P2WSH `tb1qyupmpvetdka2ywxu4r83xt4cv72wkwedfez35xjc4c2dv93mnejsdv8l4h`): `c0c589cabc31ea5069835ae8beaca303fde561296112b94f8b5e32d5d9370f3c:0` (confirmed at height `333419`, `153` vB, `765` sats fee @ `5 sat/vB`)
  - Confirmed premature-refund probe at height `333422`: rejected (`too early: locktime 333430, tip 333422; 8 block(s) to go`)
  - `Refund` (Bob at exact `tip = 333430`, `nLockTime = 333430`, `nSequence = 0xfffffffd`): `1355d26ea3d63e21743e3858cc7a442aa3cc90f9711feeb04c54b20e87e7110b` (confirmed at height `333431`, `131` vB, `655` sats fee @ `5 sat/vB`, `49,345` sats returned to `tb1q7hktkx3htnqryttduhkn8d8hs07z3a5e3nmhtq`, `scriptCheck.ok: true`)
- **Exact satoshi conservation:** `2,148,380` initial sats → `2,046,195` Bob + `99,300` Alice = `2,145,495` final sats (`2,885` sats exact sum of the 4 tx fees; `0` sats lost).

**Verified Real Bitcoin Core `v32.1.0` Regtest & Live Public Signet Soak #2 (2026-12-08):**
- **Real Bitcoin Core `v32.1.0` regtest:** `btc/scripts/regtest-e2e.js` passed **6/6** consensus & mempool scenarios (`testmempoolaccept`, claim, CLTV refund, competing claim vs. refund, BIP-125 RBF, and `buildSweepTx`), plus full-stack `swap-cli btc` + real `equiv-prove 3.1.0` + `bitcoind -regtest` JSON-RPC end-to-end verification.
- **Live public Signet dual-Esplora soak (`2026-12-08`):**
  - Live `swap-cli btc` + `equiv-prove 3.1.0` + dual-Esplora `tick` verified end-to-end.
  - Live BIP-125 `lock --replace`: `758c8ae0...` → `d32e2141...` accepted by both `mempool.space` and `blockstream.info`.
  - Live unconfirmed dual-Esplora `/outspend` (`status.confirmed: false`) + `watch --require-dual` preimage extraction verified on unconfirmed claim `7aa28e88...`.
  - Live BIP-125 `claim --replace`: `7aa28e88...` → `76dd467e...` accepted by both `mempool.space` and `blockstream.info` and confirmed at block `334360`.
  - Live dual-Esplora `sweep`: `5e75e43b77bc44c929538f956cc20a73c9760b42e81431ce2a931407c9d061ce` (`122 vB`, `122` sats fee, `598` sats swept back to `arkfaucet.com` P2TR `tb1p...`).
- **Reproducible `EQUIV_IMAGE_ID` (`3db04660b47ca7edb887ad08561640db73aa936ab527d2ba5fd967bac1233027`)** confirmed byte-identical across 2 independent machines/architectures (local Apple Silicon `arm64`/macOS + GitHub Actions Ubuntu `x86_64`/Linux CI Run `47914906094` on `v0.5.1` `05a3bd4`), clearing `v0.6.0` Bitcoin Mainnet activation (`BTC_MAINNET_ENABLED = true`).

### Commands

All output is one JSON object on stdout; errors go to stderr with exit code 1.
`lock`, `claim`, `refund` and `broadcast` are **dry runs by default** (build,
sign, self-check with `src/verify.js`, print the hex, send nothing); add
`--send` to broadcast. Keys live in `btc/keys/` (git-ignored at the repo root)
and are never printed. The secret is read from `--secret-file` or stdin, never
from argv (`--secret` / `--preimage` are rejected).

| Command | Flags | Output (main fields) |
|---|---|---|
| `keygen` | `--out FILE [--network signet\|mainnet]` | `address` (P2WPKH `tb1q…` on signet / `bc1q…` on mainnet), `pubkey`, `keyFile`. Refuses to overwrite |
| `address` | `--hashlock H --alice-pubkey P --bob-pubkey P --locktime N`, or `--witness-script HEX` | `address` (P2WSH), `witnessScript`, `scriptPubKey`, decoded terms |
| `balance ADDRESS` | | `confirmedSats`, `unconfirmedSats`, `utxos[]`, `tipHeight` |
| `tip` | | `tipHeight`, `api`, `apiAnswered` |
| `lock` | `--key-file BOB --hashlock H --alice-pubkey P --locktime N --amount-sats S [--bob-pubkey P] [--fee-rate N] [--allow-unconfirmed] [--swap FILE] [--send]` | `txid`, `vout`, `outpoint`, `address`, `witnessScript`, `fee`, `feeRate`, `changeSats`, `hex`, `blocksToLocktime`, `claimCutoffHeight`, `warnings[]`, `sent` |
| `status` | `--lock TXID:VOUT` (or `--txid T --vout V`) `[--swap FILE] [--print-secret]` + script (`--witness-script` or the four terms) | `funded`, `valueSats`, `confirmed`, `confirmations`, `refundableAtTip`, `spent`, `spend{txid, branch, scriptCheck}`, `preimageFound`, `preimageHash`, `preimageMatchesHashlock`, `preimage` (**only with `--print-secret`**, else `null`), `state` |
| `claim` | `--key-file ALICE --lock TXID:VOUT --to ADDR [--secret-file F or stdin] [--fee-rate N] [--replace] [--min-confirmations N] [--ignore-cutoff] [--allow-unconfirmed] [--swap FILE] [--send]` + script | `txid`, `outputSats`, `fee`, `feeRate`, `feeCheck{estimate, chosen}`, `bip125{replaces, oldFee, minFee}` (with `--replace`), `nSequence 0xfffffffd`, `hex` (**contains `s`**), `swap{}`, `warnings[]`, `sent` |
| `refund` | `--key-file BOB --lock TXID:VOUT --to ADDR [--fee-rate N] [--replace] [--swap FILE] [--send]` + script | `txid`, `nLockTime = T_b`, `nSequence 0xfffffffd`, `feeCheck`, `bip125`, `hex`, `sent` |
| `broadcast` | `HEX` or `--hex-file F` or `--hex-stdin`, `[--send]` | decoded `txid`, `inputs[]`, `outputs[]`, `revealsSecret`; posts only with `--send`. A claim hex (it carries the secret) is refused on argv |
| `watch` | `--lock TXID:VOUT` (or `--txid T --vout V`) `[--swap FILE] [--print-secret] [--interval-seconds 30] [--until-height N] [--max-polls N]` + script | the `status` object plus `watch{polls, stoppedBecause}`; stops on the first spend, **also an unconfirmed one**; `preimageFound` / `preimageHash`, and `preimage` only with `--print-secret` |

Guards built into the commands (design §3.3): `lock` refuses the two public
test-vector hashlocks, a locktime at or below the tip, a time-based locktime,
and more than 4,320 blocks (typo guard); it warns below 12 blocks. `claim`
refuses to broadcast once the tip is past `T_b − 6` (`--ignore-cutoff` to
override, with a warning: Bob's refund could confirm first and he would keep
the BTC *and* learn `s`). `refund` refuses before the tip reaches `T_b`.
Every spend is re-checked with `checkHtlcSpend` and, for a claim, with
`extractPreimage`, before the hex is printed.

More guards (all of them also in a dry run; the full list with what is tested is `SAFETY.md`):

* **Fee ladder.** `claim`, `refund`, and `sweep` read the explorer's estimate for a 2-block target (clamped to `1..--max-fee-rate`, default `50` sat/vB on signet / `200` sat/vB on mainnet, configurable `1..=2000`) every time and refuse a `--fee-rate` below it, or an empty/unreadable estimate. `claim --replace` / `refund --replace` find the pending spend of the outpoint through the explorer and rebuild the SAME spend (same input, same payout script, same locktime, RBF sequence) at a higher fee: the absolute fee must rise by at least 1 sat/vB of the new size and the rate by 1 sat/vB (BIP-125 as policy); with no `--fee-rate` the tool picks the lowest whole rate that does; a too-low explicit rate is refused with the minimum that works. Refused when the outpoint is unspent, the pending spend is confirmed, is not a one-input one-output spend of this branch, pays another script, or does not signal RBF. An initial `claim` is refused once the tip is past `T_b - 6` (`--ignore-cutoff` overrides on signet only; strictly refused on mainnet); a verified `claim --replace` of an already-pending mempool claim is allowed past `T_b - 6` (including `tip >= T_b`) with a warning because `s` is already public in the mempool.
* **Alice's claim** also needs the funding at `>= 3` confirmations (design §3.3 step 9; on signet `--min-confirmations` / `--allow-unconfirmed` can lower or skip this for a rehearsal, while mainnet strictly enforces `--min-confirmations >= 3` and refuses `--allow-unconfirmed` and `--ignore-cutoff`).
* **Keys.** The key file must be the role's key in the script (claim: Alice, refund and lock: Bob); uncompressed keys and wrong-network keys (mainnet `0x80` WIF on signet, signet/testnet `0xef` WIF on mainnet) are refused; term flags given next to `--witness-script` must agree with it.
* **The secret** is read from `--secret-file` or stdin only (`--secret`, `--preimage`, `--secret=...` are refused). `status`/`watch` hide a revealed preimage unless `--print-secret`; it is never written to a file, and `--print-secret` and `claim` refuse a stdout that is a file. `broadcast` refuses a claim hex on argv.

### Mainnet (`v0.6.0`, enabled)

`BTC_MAINNET_ENABLED = true` in `src/network.js` (matching `swap-cli/src/btc_params.rs` and `ui/app/lib/btc-invitation.js`). Signet remains the default; pass `--network mainnet` or `BTC_NETWORK=mainnet` to target Bitcoin Mainnet. Mainnet enforces:
- Mandatory dual verified Esplora hosts (`mempool.space/api` + `blockstream.info/api`) with pinned mainnet genesis `000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f`,
- Non-mainnet endpoint path refusal (`/signet/`, `/testnet/`, `/testnet3/`, `/testnet4/`, `/regtest/`, `/liquid/`, `/liquidtestnet/`), and rejection of any `%` in URL paths,
- Lock amount range `[10_000, 25_000_000]` sats,
- `claim`: `minConfirmations >= 3`, no `--ignore-cutoff`, no `--allow-unconfirmed`,
- `defaultMaxFeeRate = 200` sat/vB (configurable `1..=2000`),
- Strict `0x80` WIF keys (`K`/`L`), `bc1...` addresses, and `btc-mainnet` swap-file matching (cross-network inputs refused both ways). See `SAFETY.md` for full details.

### Getting signet coins

Signet coins have no value and come from faucets. Bob needs them (he funds the
lock); Alice needs none (the claim pays its own fee out of the lock).

* `https://signetfaucet.com` and `https://alt.signetfaucet.com`: paste Bob's
  `tb1q…` address from `keygen`. Both are rate-limited and **may refuse some network
  addresses**; if refused, ask someone on signet to send a few thousand sats.
* Amount: a rehearsal needs the lock amount plus ~1,000 sats of fees;
  100,000 sats is comfortable.
* Check with `node scripts/live.js balance BOB_ADDR` and wait for `confirmedSats`.

### Command sequence (one swap, BTC leg)

Mirrors `docs/live-run-1.md` with the ETH leg replaced. Alice holds NOID and
makes the secret; Bob holds signet BTC. Run everything from `btc/`.

```sh
cd btc

# 0. Keys (writes btc/keys/*.key, prints address + pubkey only; refuses to overwrite)
node scripts/live.js keygen --out keys/bob.key      # -> BOB_ADDR, BOB_PUB
node scripts/live.js keygen --out keys/alice.key    # -> ALICE_PUB (Alice sends it to Bob in step 0 of the design)
#    Fund BOB_ADDR from a faucet, then:
node scripts/live.js balance BOB_ADDR

# 1-4. NOID side exactly as in docs/live-run-1.md: Alice's secret and hashlock H
#    (swap-cli new-alice, or `node src/secret.js --json`), the equivalence proof,
#    Bob's checks, Alice funds the Parano1d lock with deadline D, 18-block finality.

# 5. Bob locks BTC (design §3.3 step 8'): T_b = current signet tip + 24
node scripts/live.js tip                                    # -> TIP
node scripts/live.js lock --key-file keys/bob.key --hashlock H --alice-pubkey ALICE_PUB \
    --locktime $((TIP + 24)) --amount-sats 100000           # dry run: hex, address, witnessScript, txid
node scripts/live.js lock --key-file keys/bob.key --hashlock H --alice-pubkey ALICE_PUB \
    --locktime $((TIP + 24)) --amount-sats 100000 --send    # GO-AHEAD NEEDED
#    Bob -> Alice: outpoint (txid:vout), witnessScript, T_b. Bob keeps the JSON.

# 6. Alice checks the lock (design step 9'): rebuild the script from (H, ALICE_PUB, T_b, BOB_PUB)
node scripts/live.js address --hashlock H --alice-pubkey ALICE_PUB --bob-pubkey BOB_PUB --locktime T_B
#    -> address and witnessScript must equal what Bob sent; then
node scripts/live.js status --txid TXID --vout 0 --witness-script WS
#    -> funded: true, valueSats = amount, confirmations >= 3, state "funded (claimable)",
#       and tipHeight <= claimCutoffHeight (T_b - 6) with margin (T_b - tip >= 12).

# 7a. Happy path: Alice claims (the reveal). The secret comes from a file or stdin, never argv.
node scripts/live.js claim --key-file keys/alice.key --txid TXID --vout 0 --witness-script WS \
    --to ALICE_PAYOUT_ADDR --secret-file keys/alice.secret            # dry run; the hex IS the reveal
node scripts/live.js claim --key-file keys/alice.key --txid TXID --vout 0 --witness-script WS \
    --to ALICE_PAYOUT_ADDR --secret-file keys/alice.secret --send     # GO-AHEAD NEEDED
#    Bob watches; the claim shows up as soon as it is in the explorer's mempool:
node scripts/live.js watch --lock TXID:0 --witness-script WS --until-height T_B   # -> "preimageFound": true, "preimageHash": "0x<H>"
#    and, only when he asks for the value (pipe it, never redirect it into a file):
node scripts/live.js watch --lock TXID:0 --witness-script WS --until-height T_B --print-secret   # -> "preimage": "0x..."
#    if the claim sits unconfirmed, Alice raises its fee: claim --replace (same flags); GO-AHEAD NEEDED for --send
#    then Bob closes the NOID contract to himself (swap-cli claim) before D - 19.

# 7b. Failure path: nobody claimed. Once tip >= T_b, Bob refunds (refused locally before then).
node scripts/live.js refund --key-file keys/bob.key --txid TXID --vout 0 --witness-script WS --to BOB_ADDR
node scripts/live.js refund --key-file keys/bob.key --txid TXID --vout 0 --witness-script WS --to BOB_ADDR --send
#    Alice recovers her NOID at D.
```

Notes:

* Alice should claim early: her cutoff is `T_b − 6` blocks (design step 10').
  Signet blocks come every ~10 min on average with a wide spread; 24 blocks is
  "about 4 hours", not exactly. A claim still unconfirmed at `T_b` can lose the
  race to Bob's refund, and Bob then has both the BTC and `s`.
* `claim` and `refund` compare against the explorer's **tip**, not your clock.
  A refund says "too early" until the tip is at `T_b`; the node is the judge.
* The claim hex contains the secret as witness item 2. Treat a dry-run claim
  JSON as the secret itself until you broadcast it.
* To fee-bump an unconfirmed claim, run `claim --replace` (same flags as the
  first claim; `--fee-rate` optional): it finds the pending claim, keeps its
  payout script, and raises the fee by the BIP-125 increment or more. A plain
  `claim` over a pending one is refused with a pointer to `--replace`. The
  refund signals RBF too, so Bob bumps a stuck refund with `refund --replace`.
  The replacement reveals the same `s` the first claim already did.
* `status` / `watch` need the witness script (or its four terms) so they can
  check that the outpoint really pays *this* HTLC and so `extractPreimage` can
  re-check `sha256(s) == H`; a spend of someone else's script never yields a preimage.

### How `swap-cli btc` integrates this

`swap-cli btc` (`swap-cli/src/btc_params.rs`, `btc_swapfile.rs`, `btc_engine.rs`, `btc_cli.rs`, `watch/btc.rs`) implements the full Bitcoin pair for `btc-mainnet`, `btc-signet`, and `btc-regtest`:

* **Bob, after `lock --send`**: `txid`, `vout`, `amountSats`, `witnessScript`, `locktime` (= `T_b`), and `bobPubkey` match his `BtcSwapFile` (`chain: "btc"`).
* **Alice's gate before revealing** (step 9'): `swap-cli btc tick` polls dual Parano1d + dual Bitcoin nodes (Bitcoin Core JSON-RPC or Esplora), verifies `(I1)..(I5)` and `confirmations >= 3` / `tipHeight <= T_b - 6`, and sets the `reveal_btc` intent; `scripts/live.js claim --swap FILE` binds every BTC term and pending intent before signing.
* **Bob's reveal detection** (step 11'): `swap-cli btc tick` and `watch --lock TXID:VOUT --require-dual` detect unconfirmed and confirmed claim spends, verify `sha256(s) == H`, and feed `swap-cli btc claim` on Parano1d.
* **Abort**: `refund` at `tipHeight >= locktime` mirrors `refund_eth`.

### Regtest alternative

For a local loop without public infrastructure use `-regtest`
(`generatetoaddress` mines blocks, so the refund timeout is reachable instantly);
pass `network: 'regtest'` to the library (addresses start with `bcrt1`).
`scripts/live.js` does not support regtest; use the library directly and
`bitcoin-cli -regtest testmempoolaccept '["<hex>"]'` on the hex it prints.

## bitcoinjs-lib 7.x notes

* v7 uses `bigint` for satoshi values (`addOutput`, `hashForWitnessV0`) and
  `Uint8Array` rather than `Buffer`; it still ships a CommonJS build, used here.
  This library accepts numbers or bigints and hex or bytes, returns `Buffer`s.
* There is no `signet` network object; use `testnet`.
* `script.number.encode` returns a `Uint8Array` (wrap in `Buffer` before
  printing or hex-ing), and `script.compile` turns a lone byte 1..16 into
  `OP_1..OP_16`; `decompile` then returns the opcode number, not a buffer
  (handled in `decodeRedeemScript`).
* `script.toASM` renders `OP_CHECKLOCKTIMEVERIFY` (0xb1) as `OP_NOP2`.
* `Psbt` is not used: its finalizer assumes standard templates, so witnesses
  are built by hand with `Transaction.hashForWitnessV0` and `setWitness`. That
  digest is checked in the tests against both the official BIP143 vector and an
  independent hand-rolled implementation.
* There is no script interpreter. `src/verify.js` covers just this template.
