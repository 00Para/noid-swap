# Bitcoin signet live layer: safety gates, tests, gaps

Scope: `scripts/live.js` (with `src/esplora.js`, `src/fund.js`, `src/verify.js`, `src/htlc.js`). Signet only. Nothing has ever been
broadcast from this code; every test runs against mocked explorers. This file is the Bitcoin counterpart of the
safety header of `eth/scripts/live.js` (REVIEW-3 F1/F3, REVIEW-4 R4-1/R4-3/R4-5 in `swap-cli/`).

Plain words first. On Bitcoin there is no contract, only a script. Alice's claim shows the secret in its witness, so
**the claim is the reveal**: once it is in any mempool the secret is public, and if it does not confirm before Bob's
refund (`T_b`), Bob keeps the BTC and also learns the secret. Most gates below exist to make that race unlikely to
be lost, to stop explorers from lying about chain state or hiding reveals, and to make sure nobody leaks the secret
before the reveal is meant to happen.

## The gates

Every gate also applies in a dry run (the default); `--send` is the only thing that broadcasts.

| # | Gate | Where | Refusal |
|---|---|---|---|
| 1 | **Chain identity, dual-explorer F5 corroboration & anti-blackhole broadcast.** Every configured API host must report the public signet genesis as block 0 before any request (`requireClient` passes `{ requireDual }` to `verifyChain` without mutating `client.hosts` or caching on failure, and validates every host in `client.hosts` with `assertSignetBase`); a host on another chain is fatal, an unverifiable host is dropped (`--require-dual` fails closed on `< 2` verified hosts; dropping a host without `--require-dual` emits a loud stderr + `warnings` downgrade alert and exposes `dualVerified: false` + `droppedHosts`; `BTC_API_FALLBACK_URL=""` genuinely disables fallback; non-loopback hosts deduplicate by origin so two paths on one server cannot fake `--require-dual`). `dualTipAndFreshness` fails closed on `404` block header metadata (requiring non-optional `blk.id === hash` and `blk.height === tipHeight`), enforces tip skew `<= 1` block, tip block-hash agreement, fork agreement at `minTipHeight` on 1-block skew (via `previousblockhash` or `/block-height/:minTipHeight`), and tip header timestamp freshness (`<= 7200s`). `dualTxAndHex` requires byte-for-byte identical raw tx hex, strict `BigInt` JSON value cross-checks, identical confirmed `block_height` and `block_hash` (fork check), and conservative confirmations. `dualOutspend` returns **all** distinct candidate spends with conservative confirmation (`confirmed = confirmedHosts.size === active.length && verifiedHex && heightsAgree`; never `confirmed: true` or `dualVerified: true` on hex-less / `404` reports; `dualVerified` requires all hosts to answer). `dualFeeRate` takes the conservative max, surfaces per-host estimates, and warns on `>= 5x` divergence. `parseUtxoList` rejects duplicate outpoints and `dualAddressUtxos` tracks hosts in a `Set`. `broadcast()` verifies returned txid matches `Transaction.fromHex(hex).getId()`, fans out `POST /tx` to **all** active hosts in parallel when `>= 2` (treating `already in block chain|mempool|txn-already-known` on a second host as idempotent success and attaching per-host failure warnings), and caps HTTP responses at `4 MiB`. | `esplora.verifyChain`, `dualTipAndFreshness`, `dualTxAndHex`, `dualOutspend`, `dualFeeRate`, `dualAddressUtxos`, `broadcast`, `requireClient` | `chain check failed` / `--require-dual` / `tip height disagreement` / `fork conflict` / `is stale` / `visibility disagreement` / `404 for tip block header metadata` |
| 2 | **Network names, URL parsing/redaction, BIP-173 case & key/secret file hygiene.** Mainnet/regtest/legacy addresses, mixed-case bech32 (BIP-173; all-lowercase `tb1...` and all-uppercase `TB1...` accepted and normalized to lowercase), mainnet WIFs (`5`/`K`/`L`), uncompressed keys, `BTC_NETWORK` other than signet/testnet. `assertSignetBase` parses via `new URL()` first, rejects query strings (`?`) and fragments (`#`), requires `https://` or loopback, normalizes duplicate slashes (`//`) and dot segments (`..`), and requires `/\/signet(\/|$)/`; `redactUrl` strips credentials and queries from all errors, `lastHost`, and `tip` output. `keygen` writes keys atomically via a same-directory `0600` temp file + POSIX-atomic `linkSync` + `unlinkSync` (failing with `EEXIST` even on concurrent races or dangling symlinks; `O_CREAT \| O_EXCL` fallback only if hard links are unsupported). `loadKey`, `--secret-file`, and `broadcast --hex-file` open the file and check `stat.isFile()` and `(stat.mode & 0o077) === 0` on POSIX via `fstatSync` on the open fd, refusing group/world-readable files with a `chmod 600` hint and never echoing raw WIF/64-hex material on `ENOENT`. | `assertSignetAddress`, `assertSignetBase`, `redactUrl`, `keygen`, `writeAtomic0600`, `readPrivateFile`, `loadKey`, `readSecret`, `broadcast`, `main` | by name, with the reason (`BIP-173`, `chmod 600`, etc.) |
| 3 | **Role key.** `claim` must be signed by the script's Alice key, `refund` by Bob's; `lock` funds from the key that becomes Bob's refund key (`--bob-pubkey` / `--witness-script`, if given, must equal it). Errors never print key material. | `assertRoleKey`, `lock` | `not the Alice (claim) key` etc. |
| 4 | **Script terms & CLI parser hardening.** `--witness-script` must be our exact template (strict decoder; the pre-`OP_SIZE` layout is rejected); term flags given next to it must say the same thing. `parseArgs` uses `hasOwnProperty` on `SPECS` and flags, stores parsed args in `Object.create(null)`, refuses duplicate flags, blocks case-insensitive secret/key flags (`secret`, `secret-hex`, `preimage`, `s`, `x`, `wif`, `privkey`, `private-key`), and strips `=...` before formatting `unknown flag` errors. | `scriptFromArgs`, `parseArgs` | `disagrees with --witness-script` / `duplicate flag` / `never taken from the command line` |
| 5 | **Public test-vector hashlocks** (`00..00`, `00 01 .. 1f`) are never locked. | `lock` | `PUBLIC TEST-VECTOR` |
| 6 | **Economic minimum lock floor & double-lock / address-reuse guard.** `lock` enforces `amount >= minEconomicLockSats(estimate) = max(330, 155 * max(r, 2) + 330)` (`640` sats at `<= 2` sat/vB, covering P2WSH/P2TR 330-sat dust outputs) to prevent unclaimable/unrefundable micro-locks unless `--allow-small-lock` is explicitly passed (330-sat P2WSH dust still holds). Before broadcasting, `lock` refuses if `--lock-record FILE` (auto `${swapFile}.lock-sent` when `--swap` is used) already exists, OR if explorer UTXOs (union across verified hosts) show the HTLC address holds an unspent output, OR if `/address/:htlcAddr` reports `chain_stats.tx_count + mempool_stats.tx_count > 0` (preventing reuse of an already-claimed/refunded HTLC). `--send` atomically acquires the `0600` lock-record before broadcast and unlinks it ONLY on deterministic, non-ambiguous 4xx rejections (never on `err.ambiguous === true`, HTTP `408`, 5xx/transport errors, or `already in (block chain|mempool)|txn-already-known|missingorspent`). | `fund.minEconomicLockSats`, `lock`, `acquireLockRecord`, `esplora.addressInfo` / `dualAddressInfo` | `below the economic minimum lock` / `refusing double-lock` |
| 7 | **Raw funding TX verification & funding depth.** `fetchHtlcUtxo` fetches `/tx/:txid/hex` alongside `/tx/:txid`, decodes with `Transaction.fromHex`, asserts `tx.getId() === txid`, checks `vout` bounds, extracts `value` and `scriptPubKey` directly from the verified raw transaction, strictly cross-checks explorer JSON `vout[vout]` (`Number.isSafeInteger` + `BigInt` equality, `confirmed === true`, failing closed on any mismatch or missing hex). Alice's `claim` needs `>= 3` confirmations (conservative minimum across verified hosts; design §3.3 step 9); `--min-confirmations` lowers it for a rehearsal, `--allow-unconfirmed` skips it. | `fetchHtlcUtxo`, `dualTxAndHex`, `claim` | `without raw tx hex` / `disagrees with verified raw tx` / `wants 3` |
| 8 | **Claim cutoff & already-public replacement.** Initial `claim` (no verified pending claim in mempool) strictly refuses once tip (`maxTipHeight` across verified hosts) is past `T_b - 6` (design §3.3 step 10', I2) unless `--ignore-cutoff` is passed. For `claim --replace`, `loadPendingSpend` verifies the pending mempool spend first: once proven to be our valid claim branch spend (`s` is *already* public in the mempool), replacement is allowed past `T_b - 6` (including `tip >= T_b`) with a clear warning (`replacing already-public claim past T_b - 6`) so Alice can fight for inclusion instead of surrendering both legs. | `claim`, `loadPendingSpend` | `past the claim cutoff` (plain `claim`) / warning on verified `claim --replace` |
| 9 | **Refund maturity & competing RBF refund on conflicting claim.** No `refund` before tip (`minTipHeight` across verified hosts) reaches `T_b`. At `tip >= T_b`, if an unconfirmed opposite-branch `claim` sits in the mempool, `refund` does NOT deadlock: `loadConflictingSpendForRefund` requires `checkHtlcSpend(...).ok === true` before accepting a conflicting spend for fee computation (still running `extractPreimage` to surface any leaked preimage while ignoring consensus-invalid dummy txs so a lying explorer cannot drain Bob's fee or deadlock refund). For multi-input conflicting claims, it fetches and cryptographically verifies raw parent tx hexes for every input `j !== vin` across verified hosts (prioritizing `reportedBy`) and computes exact `BigInt` `sum(prevouts) - sum(outs)` without ever trusting JSON `meta.fee`. | `refund`, `loadConflictingSpendForRefund`, `esplora.txHexFromAny` | `too early` (before `T_b`); competing RBF refund at `tip >= T_b` |
| 10 | **Fail-closed fee floor, divergence warning & configurable `--max-fee-rate` (R4-1).** `pickEstimate` and `clampFeeRate` fail closed (throw `ApiError`) on empty `{}` or non-finite / `<= 0` estimates instead of silently falling back to 1 sat/vB. Default ceiling is 50 sat/vB (signet spike guard); `--max-fee-rate N` (`1..=2000`) overrides the ceiling on `lock`, `claim`, `refund`, and `sweep` and threads into the BIP-125 RBF ladder. `claim`, `refund`, and `sweep` enforce a hard floor at the 2-block estimate (also in a dry run); `lock` reports (`feeCheck`, warning). Dual mode exposes `feeCheck.perHost` and warns on `>= 5x` divergence. | `esplora.pickEstimate`, `esplora.clampFeeRate`, `dualFeeRate`, `resolveFeeRate`, `resolveMaxFeeRate` | `cannot read the explorer's fee estimate` / `below the explorer's estimate` |
| 11 | **RBF ladder (`claim --replace`, `refund --replace`, `lock --replace`) (R4-1).** `--replace` verifies the pending unconfirmed tx from raw hex, checks RBF signaling, safe non-negative `BigInt` fee arithmetic, and destination/HTLC script preservation, and raises fee by `>= 1 sat/vB * newVsize` and rate by `>= 1 sat/vB` up to `--max-fee-rate`. `lock --replace --txid TXID` verifies Bob's pending funding tx signatures via BIP-143 (`checkFundingTx` checking non-empty inputs, `inputValues.length`, and empty `scriptSig`), rejects duplicate outpoints and foreign `prevout.scriptpubkey` on metadata fallback, preserves the exact HTLC output & amount, enforces **BIP-125 Rule 2** strictly (only confirmed `extraUtxos`, never unconfirmed even with `--allow-unconfirmed`), verifies existing lock-record `hashlock`, writes atomic `status: 'replacing'` with `pendingTxid` before broadcast and `status: 'sent'` after, and warns `"funding outpoint changed from <old>:0 to <new>:0"`. | `loadPendingSpend`, `replaceFundingLock`, `fund.buildFundingReplacementTx`, `fund.checkFundingTx`, `replacementOk` | `--replace: ...` |
| 12 | **The secret never on argv.** Case-insensitive `--secret`, `--secret-hex`, `--preimage`, `--s`, `--x`, `--wif`, `--privkey`, `--private-key` (with or without `=...`) are refused; secrets come from a `0600` `--secret-file` or stdin; stdin on a terminal is refused. A **claim hex** carries the secret, so `broadcast` refuses it as a command-line argument (use `0600` `--hex-file` or `--hex-stdin`). | `parseArgs`, `readSecret`, `readPrivateFile`, `broadcast` | `never taken from the command line` / `insecure permissions` |
| 13 | **The secret never printed or written by default.** `status`/`watch` say `preimageFound` and the hash; the value only with `--print-secret`, on stdout. `--print-secret` and `claim` (whose hex holds the secret) refuse a stdout that is a regular file. The watcher calls no file API. | `status`, `main` | `stdout is a file` |
| 14 | **All-candidate outspend verification & consensus-gated watcher.** Funding txs (`fetchHtlcUtxo`) and **every** candidate spending tx returned by `dualOutspend` (`inspectOutspendCandidates` used by `status`, `watch`, `claim`, `refund`, `lock --replace`) are decoded in `try/catch`, checked for `txid` and outpoint match, evaluated with `checkHtlcSpend` and `extractPreimage(..., { hashlock, redeemScript, inputIndex })`. Any candidate yielding a cryptographically verified preimage (`sha256(preimage) === hashlock`) is **always** prioritized and surfaced; consensus-invalid spends (`!chk.ok` with no valid preimage) are flagged/ignored so a single lying explorer can never hide a claim, fake `confirmed: true`, kill `watch`, or DoS `claim`/`refund`/`lock --replace`. `watch` stops **only** when `preimageFound === true` OR (`(branch === 'claim' || branch === 'refund') && scriptCheck.ok === true`). | `fetchHtlcUtxo`, `inspectOutspendCandidates`, `status`, `watch`, `spendHtlc`, `replaceFundingLock`, `dualOutspend` | `does not match` / `unknown branch` / keeps polling |
| 15 | **Swap file (F3).** `--swap FILE` on `lock`, `claim`, `refund`, `status`, `watch`: read-only (the sealed secret is never touched); version 1, role/phase consistent (non-empty string `phase.phase`); hashlock is filled in when left out and must equal the file's when given, and the script's hashlock must equal it; `lock` needs a Bob file, `claim` an Alice file; `lock` and `claim` refuse a finished phase (`done`, `refunded`, `aborted`, `lost`); `refund` is allowed under an aborted file. Without `--swap` the CLI warns once. | `bindSwap`, `readSwapFile` | `disagrees with the swap file` / `phase.phase must be a non-empty string` |
| 16 | **Throwaway-key sweep & coin selection.** `sweep --key FILE --to ADDR [--fee-rate N] [--max-fee-rate N] [--send]` drains confirmed economic P2WPKH UTXOs (skipping unconfirmed and uneconomic inputs with `value <= 68 * feeRate` with warning), enforces the hard fee floor and dust payout threshold, self-checks every BIP-143 input signature, and defaults to dry-run. `buildFundingTx` rejects duplicate outpoints and handles narrow changeless coin-selection bands cleanly. | `sweep`, `fund.buildSweepTx`, `fund.buildFundingTx` | `no confirmed utxos` / `no economic utxos` / `below the dust threshold` / `below the explorer's estimate` |

## Mainnet: built, tested against mock hosts, and switched OFF

`src/network.js` pins `BTC_MAINNET_ENABLED = false` (like `swap-cli/src/btc_params.rs` and `ui/app/lib/btc-invitation.js`). The flag is
a source constant: no environment variable, no CLI flag and no argument can change it.

- `node scripts/live.js ... --network mainnet` and `BTC_NETWORK=mainnet` (any case, also `bitcoin`) exit non-zero with `MAINNET_DISABLED`
  before any request or file write; `BTC_NETWORK` is judged first, so `--network signet` cannot mask it. `main()` never passes
  `allowMainnetForTest`.
- The exported command functions and `esplora.createClient` accept `network: 'mainnet'` only with the explicit boolean
  `allowMainnetForTest: true` on the ctx / options (the tests' mock hosts); `ui/app/lib/btc-ops.js` has no route to it.
- Behind that switch, mainnet is stricter than signet: two verified explorers always (`requireDual` forced) with the pinned mainnet
  genesis; API bases that name signet, testnet, testnet4, regtest or liquid are refused; keys are `0x80` WIFs and addresses
  `bc1...` only (cross-network keys, addresses and swap files are refused both ways); lock amounts within 10,000..25,000,000 sats;
  `claim` refuses `--min-confirmations` below 3, `--ignore-cutoff` and `--allow-unconfirmed`; the default `--max-fee-rate` is 200.
- Nothing here has touched real mainnet: the tests use two mock mainnet hosts. Flipping the flag is the owner's decision for v0.5.0.

## What the swap file does NOT carry (honest list)

`swap-cli` has no Bitcoin pair yet (TASKS M3.1). Its swap file format (version 1, `swapfile.rs`) holds the hashlock,
the role and phase, the NOID terms (`amount_micronoid`, `deadline_height`, `lock_by_height`, `w_a_s`, the opening) and a
**mandatory Ethereum block** (`public.params.eth`). So today:

* **Bound:** hashlock, role, "swap not finished", auto lock-record path (`${swapFile}.lock-sent`), and (by stdin) the secret flow: `swap-cli secret FILE | node scripts/live.js claim ...`.
* **Not in the file, therefore not checked against it:** Alice's and Bob's BTC pubkeys, `T_b`, the BTC amount, the funding
  outpoint, the witness script, the signet network, and any Bitcoin *intent* (there is no `lock_btc` / `reveal_btc` /
  `refund_btc` action, so the equivalent of the Ethereum script's "pending intent must match" gate does not exist).
* **Every current file is an NOID<->ETH file.** `--swap` accepts it (it is the only format there is) and prints a warning:
  using its hashlock for a Bitcoin lock while the Ethereum lock of the same file is live would put one secret on two chains.
  Use a file made for the rehearsal, and never run both legs under one `H`.
* The file's `D` is not compared with `T_b`: the cross-chain timeout inequality (I1) for BTC is not evaluated by any code.

The file layout was read from the Rust sources, not from a file written by the tool: the tests use synthetic files with
the same field names. A real Alice/Bob file has not been fed to this script.

## What is tested (`npm test`: 123 tests, 0 failures, 0 skipped, offline)

* `test/live.test.js` (56): all commands (`keygen`, `address`, `balance`, `tip`, `lock`, `lock --replace`, `status`,
  `claim`, `claim --replace`, `refund`, `refund --replace`, competing `refund` on conflicting unconfirmed claim, `sweep`,
  `broadcast`, `watch`) against mocked single-host and dual-host explorers, including every gate above and full
  independent-audit regressions (`CRITICAL-1`, `HIGH-1..5`, `MEDIUM-1..6`, `LOW-1..6`, `INFO-1..2`): all-candidate
  outspend verification preventing preimage hiding / fake `confirmed: true` / premature `watch` exit / `claim` & `refund`
  & `lock --replace` DoS, consensus-valid `chk.ok` gating and verified multi-input parent-tx `BigInt` fee arithmetic in
  competing `refund`, dual->single downgrade loud warning & `--require-dual` non-mutation, parallel `broadcast` per-host
  warnings, safe lock-record retention on ambiguous/408/already-known/missingorspent errors, atomic `linkSync` `keygen`
  (dangling-symlink safe), strict `0600` checks on `--key-file`/`--secret-file`/`--hex-file`, `lock --replace` BIP-125
  Rule 2 & lock-record hashlock verification / atomic `replacing` status / outpoint-change warning, URL credential
  redaction & full `client.hosts` validation, hardened null-prototype `parseArgs` with duplicate-flag & case-insensitive
  secret-flag refusal and raw-key redaction, `640`-sat economic lock floor (`DUST_P2WSH`), `/address/:htlcAddr` reuse
  guard, `sweep` uneconomic-input skipping, and `>= 5x` dual fee divergence warnings.
* `test/esplora.test.js` (20): chain guard, strict URL parsing (`new URL()`, traversal/query/fragment blocking, credential
  redaction, non-loopback origin deduplication), fixture parsing, fail-closed `pickEstimate` / `clampFeeRate`, configurable
  `maxFeeRate`, fallback retry policy, parallel fan-out `broadcast` (txid verification, idempotent `already-known`,
  censoring-primary resilience, `ambiguous` error flags), `verifyChain` (non-mutation on `{ requireDual: true }` failure),
  `BTC_API_FALLBACK_URL=""`, strict UTXO/outspend schema validation & duplicate-UTXO rejection, `Set`-backed
  `dualAddressUtxos`, fail-closed `dualTipAndFreshness` header verification & 1-block skew fork check at `minTipHeight`
  with non-optional `blk.id`/`blk.height`, `dualTxAndHex` fork conflict checks (`block_height`/`block_hash`) & strict
  `BigInt` value cross-check, all-candidate `dualOutspend` with conservative `confirmed` & `LOW-5` `dualVerified`,
  `dualAddressInfo`, `dualFeeRate` `>= 5x` divergence warning, and `4 MiB` HTTP response body capping.
* `test/fund.test.js` (11): P2WPKH derivation, golden deterministic funding tx fixture, multi-input & dust folding,
  `selectUtxos`, `minEconomicLockSats` (`640` sats / `DUST_P2WSH`), `buildFundingReplacementTx`, `buildSweepTx`,
  duplicate-outpoint rejection, strict `checkFundingTx` (non-empty inputs, `inputValues.length`, empty `scriptSig`),
  narrow changeless coin-selection band, and uneconomic sweep input skipping.
* `test/htlc.test.js` (32): design §3.1 redeem script bytes, `OP_SIZE 32 OP_EQUALVERIFY`, locktime encoding, strict
  decoder & legacy-layout rejection, `verifyLock`, BIP-143 vectors, claim/refund builders & negative verifier tests,
  cross-branch replay resistance, and `extractPreimage`.
* `test/secret.test.js` (4): 32-byte raw secret & SHA-256 hashlock compatibility cross-checked against `eth/scripts/secret.js`.

## What is NOT tested, and remaining honest gaps

* **Signet only — NO mainnet.** Hard-gated to `/signet/` APIs, `tb1...` addresses, and signet WIFs. Real BTC must never
  touch this code before milestone M4 (external review) and all items below are resolved.
* **Zero `bitcoind` / regtest runs** (M3.2). Script validity is judged by `src/verify.js`, a re-implementation of this one
  template, not by `testmempoolaccept`. The first real run must dry-run every hex through a real node first.
* **BIP-125 is policy arithmetic here, not Core's mempool.** The tool applies rules 2 (confirmed-only replacement inputs),
  3, 4 and the higher-rate rule; Core also bounds total descendant evictions (rule 5). Whether `mempool.space` or
  `blockstream.info` relays a given replacement (especially full-RBF against a non-signaling conflicting claim) is
  unverified against live nodes.
* **The explorer shape for a mempool spend.** Fixtures recorded from the real API hold a *confirmed* spend. The unconfirmed
  `outspend` answer (`status.confirmed: false`) is taken from the Esplora dialect and is what the watcher and competing
  `refund` depend on to see a claim in the mempool. Verify it on the first live signet claim before relying on it.
* **Single-host mode remains allowed unless `--require-dual` is passed.** `dualTipAndFreshness` fails closed whenever
  `/block/:hash` metadata returns 404 (no silent best-effort skip), and dropping a second host without `--require-dual`
  emits a loud warning (`warnings` + stderr); operators should always pass `--require-dual` when both explorers are up.
* **Reorgs.** A claim or refund that confirms and is reorged out is not tracked; the design's "final before `D`" logic lives
  in `swap-cli`, which does not know Bitcoin yet.
* **ZK equivalence proof blocker (`GHSA-g6qg-9j8p-7j87`).** Production cross-chain NOID <-> BTC swaps remain blocked on
  upgrading `risc0-zkvm >= 3.1.0` for the equivalence prover (`GHSA-g6qg-9j8p-7j87`) in addition to M3.1 `swap-cli` wiring.
* **Timing** (`T_b - tip >= 12`) is a warning in `lock`, and shown (`claimCutoffHeight`) by `status`; no command of Alice's
  automatically checks `T_b` against Parano1d `D` (inequality I1) before she locks NOID.

## What the Bitcoin leg still needs before a live signet swap

1. **The BTC pair in `swap-cli`** (M3.1): a `btc` block in the swap file (network, both pubkeys, `T_b`, amount,
   funding outpoint, witness script), Bitcoin phases and intents (`lock_btc`, `reveal_btc`, `refund_btc`), a Bitcoin
   watcher (funding depth, spend detection incl. unconfirmed claim, reorg after inclusion), the engine gates for
   (I1)-(I5) with BTC numbers, and this script's `--swap` extended to compare the BTC terms and the pending intent
   exactly as `eth/scripts/live.js` does.
2. **The equivalence proof flow for BTC & `risc0-zkvm >= 3.1.0` (`GHSA-g6qg-9j8p-7j87`).** The hashlock is the same
   `H = SHA-256(s)` and the 65-byte journal (`variant ‖ H ‖ A`) names no chain, so the receipt format carries over;
   what is missing is upgrading `risc0-zkvm >= 3.1.0` to clear `GHSA-g6qg-9j8p-7j87` plus wiring Bob's attestation and
   the engine's "verified before locking" gate for the BTC pair.
3. **The D offsets and profiles from the design.** BTC: `T_b = h_btc_now + 24`, `D_offset = 2,050`, Bob's lock-by
   `D - 1,873`, `RHS(I1) = 1,873` for `B_safety = 31` and `B_final` 19 (design §4.4/§4.5; corrected 2026-11-08: the chain's finality is 18 blocks after inclusion); `swap-cli/src/params.rs` has production,
   rehearsal and sepolia profiles for the Ethereum pair only. A short signet rehearsal profile for BTC (shorter `N_btc`, and
   a `D` that respects the Parano1d v2.1 height rule) has to be defined and its inequalities checked before a run.
4. **A `bitcoind` check of every hex** (`testmempoolaccept`) and a regtest loop for the race (claim vs. refund at `T_b`) (M3.2).
5. **A go-ahead for each `--send`**, as for every live action in this project; fresh secret and fresh keys per swap.
