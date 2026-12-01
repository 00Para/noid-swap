# Solana HTLC Leg (`sol/`): Design, Security Gates, Tests & Gaps

Status: **Quarantined offline library foundation** on branch `00/v0.4.0-solana`. Nothing has been compiled to sBPF `.so` or deployed to Devnet/Mainnet yet (`solana` / `cargo-build-sbf` are not installed on the build Mac). `desktop/scripts/stage.js` uses a strict directory allowlist and never packages `sol/`.

Plain words first: Parano1d locks NOID under `A = Poseidon2b::addr_raw(secret)` over `GF(2^128)`. Unlike Bitcoin (which needs an off-chain RISC0 equivalence proof between SHA-256 and Poseidon2b), Solana can verify `Poseidon2b::addr_raw(secret) == lock_addr` **directly on-chain inside the HTLC program** — zero zkVM prover, zero bridge, same bridge-free HTLC security model as Ethereum `HTLCPoseidonV2` / `HTLCPoseidonERC20`.

## Crates

| Crate | Purpose | Runtime Deps | Build Guarantees |
|---|---|---|---|
| `sol/poseidon2b` | sBPF-optimized Parano1d `Poseidon2b` (`addr_raw`, `derive`, `addr_stock`) + CU cost model | **0** | `#![no_std]`, `#![forbid(unsafe_code)]`, 0 heap, 0 panics |
| `sol/htlc` | Native `SOL` + allowlisted SPL Token v1 (`USDT`, `USDC`) HTLC state machine, wire codecs, SPL parsers, runtime trait | `sol-poseidon2b` only | `#![no_std]`, `#![forbid(unsafe_code)]`, 0 heap, 0 `.unwrap()`/`.expect()` |

## Cryptographic & Compute Budget Profile (`sol/poseidon2b`)

- **Algorithm**: Branchless 4-way spaced bit-lane (`mod 4`) `clmul32` (16 `mul64`s, max column sum `8 < 16` -> zero carries, max product `(0x8888_8888)^2 < 2^63` -> zero overflow), 1-level Karatsuba `clmul64` & `gf_mul`, 2-fold 64-bit-limb reduction mod $x^{128} + x^7 + x^2 + x + 1$, branchless `spread32` `gf_sqr`, `.rodata` `static` nibble-LUT basis conversions (`16,384 B`), compact `.rodata` round constants (`1,440 B`), factored `mds_full`/`mds_partial` (exact algebra of `eth/scripts/poseidon/gen.js`, `448` `gf_mul` + `180` `gf_sqr` per `addr_raw`).
- **4 KiB sBPF Stack Safety**: `clmul32`, `gf_mul`, `mds_full`, `mds_partial`, `permute_flat`, `addr_raw` (and all 4 `sol/htlc` instruction handlers) are marked `#[inline(never)]` so LLVM cannot fuse multi-round allocas into a single frame over Solana's `4,096 B` per-frame limit.
- **Estimated sBPF CUs (UNMEASURED until `cargo build-sbf` / `mollusk`)**:
  - 2-address sBPF baseline: `383,236` CUs + 15% register-spill/LLVM margin = **`~440,721` estimated CUs** (`31.4%` of Solana's `1,400,000` max tx CU cap).
  - Exceeds Solana's `200,000` default tx budget: every `Claim` tx MUST prepend `ComputeBudgetInstruction::set_compute_unit_limit >= 700_000` (`sol_poseidon2b::RECOMMENDED_CLAIM_COMPUTE_UNITS`).
  - `process_claim` enforces a fail-fast `MIN_CLAIM_COMPUTE_UNITS = 600_000` check before running Poseidon2b (via `sol_remaining_compute_units` on sBPF), so `simulateTransaction` catches under-budgeted claims cleanly before broadcasting `secret`.
- **Memory**: `17,824 B` `.rodata` (`17.41 KiB`), `0` heap, `~384 B` host/structural single-frame estimate.

## On-Chain HTLC Design (`sol/htlc`)

### Pinned Solana IDs & Cluster Allowlist
- `SYSTEM_PROGRAM_ID`: `11111111111111111111111111111111` (`[0u8; 32]`)
- `NATIVE_SOL_MINT`: `[0u8; 32]` (native lamports held directly in `escrow_pda`, NOT wrapped SOL)
- `SPL_TOKEN_PROGRAM_ID`: `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` (strictly v1; `Token-2022` `TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb` is explicitly rejected on `InitLock`, `Claim`, and `Refund`)
- `ClusterPolicy::Mainnet` (default): `NATIVE_SOL_MINT`, `USDT` (`Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB`), `USDC` (`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`)
- `ClusterPolicy::Devnet`: `NATIVE_SOL_MINT`, Devnet `USDC` (`4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`)

### Deterministic `lock_id`, PDAs & Fixed-Offset `LockAccount` (228 B)
- `lock_id = sha256("no1d-sol-htlc-v1" || sender || receiver || mint || amount_le || lock_addr || timelock_le)` (exact 160-byte preimage; calls `sol_sha256` syscall on sBPF).
- `escrow_pda = PDA([b"htlc_v1", lock_id], program_id)` (canonical bump stored in `LockAccount`, `228` bytes, rent `2,477,760` lamports).
- `vault_pda = PDA([b"vault_v1", lock_id], program_id)` (SPL mode only; dedicated 165-byte SPL Token v1 account owned by `escrow_pda`, rent `2,039,280` lamports — immune to ATA pre-creation griefing).
- **Tombstone & O(1) Secret Reveal**: `Claim` writes `status = Claimed` AND `revealed_secret = secret` directly into `escrow_pda` (keeping `escrow_pda` rent-exempt as a tombstone until `sender` signs `Close`). Bob reads Alice's secret in ONE `getAccountInfo(escrow_pda)` call from two independent Solana RPCs — no archival `getSignaturesForAddress` / `getTransaction` dependency!

### Instructions & Account Layouts (Zero Borsh, Exact Byte Lengths)

| Tag | Instruction | Exact Wire Len | Accounts | Key Invariants |
|---|---|---|---|---|
| `0` | `InitLock` | `113 B` | Native (3): `sender (S,W)`, `escrow_pda (W)`, `system_program` <br> SPL (7): `sender (S,W)`, `escrow_pda (W)`, `vault_pda (W)`, `sender_ta (W)`, `mint`, `system_program`, `token_program` | `amount > 0`, `lock_addr != 0`, `timelock > now`, `sender != receiver`, allowlisted mint, Token-2022 rejected, pre-funded PDA safe, post-transfer `vault.amount == amount` |
| `1` | `Claim` | `65 B` | Native (2): `receiver (S,W)`, `escrow_pda (W)` <br> SPL (5): `receiver (S)`, `escrow_pda (W)`, `vault_pda (W)`, `receiver_ta (W)`, `token_program` | `status == Open`, `now < timelock`, `remaining_cus >= 600_000`, `ct_eq32(addr_raw(secret), lock_addr)`, SPL sweeps full `vault.amount` (`>= lock.amount`) & closes `vault_pda` rent into `escrow_pda` (immune to dust-rent stranding & `sender.executable` DoS) |
| `2` | `Refund` | `33 B` | Native (2): `sender (S,W)`, `escrow_pda (W)` <br> SPL (5): `sender (S,W)`, `escrow_pda (W)`, `vault_pda (W)`, `sender_ta (W)`, `token_program` | `status == Open`, `now >= timelock` (disjoint & exhaustive with `Claim`), SPL sweeps full `vault.amount` & closes `vault_pda` rent to `sender` |
| `3` | `Close` | `33 B` | Both (2): `sender (S,W)`, `escrow_pda (W)` | `status == Claimed \|\| Refunded` (never `Open`), `sender` signer only, zeroes data & drains 100% of remaining `escrow_pda` lamports (incl. closed SPL `vault_pda` rent = `4,517,040` lamports total) back to `sender` |

## What Is Tested (Offline, 0 Warnings under `-D warnings`)

- **`sol/poseidon2b`** (`13` tests, debug + release):
  - `clmul64` exhaustive 64x64 single-bit + carry-stress + 10,000 PRNG pairs.
  - `gf_mul`, `gf_sqr`, `tower_to_flat`, `flat_to_tower`, `mds_full`, `mds_partial`, `permute`, `addr_raw`, `derive`, `addr_stock` bit-for-bit parity against `equiv/portable` across **10,000 PRNG secrets** + edge cases.
  - **12,299 / 12,299** vendor KAT vectors in `eth/test/vectors/addr-vectors.bin` (`0` mismatches).
- **`sol/htlc`** (`33` tests, debug + release):
  - NIST FIPS 180-4 SHA-256 KATs (incl. 1M `'a'` and multi-slice chunking), Base58 roundtrips + malformed rejections, SPL Token v1 Account/Mint binary codecs, `LockAccount` & instruction codecs, O(1) precomputed KAT digest guard.
  - Full lifecycles: Native SOL `Claim` & `Refund`, Mainnet USDT `Claim`, Mainnet USDC `Refund`, Devnet USDC policy isolation, concurrent locks.
  - Adversarial security suite (`18` tests, every failure verified atomic with byte-for-byte zero state mutation): anti-reinit, pre-funded lamport griefing, unsolicited lamport & SPL dust donations (0 stranded rent), malicious `sender` upgraded to `executable`, readonly `receiver` signer on SPL `Claim`, fail-fast `InsufficientComputeUnits`, post-tx rent-exemption floor (`890,880` lamports for fresh receiver), Token-2022 bans, frozen token accounts, fee-on-transfer balance mismatch, exact `<` vs `>=` timelock boundaries, wrong preimages, signer/writable/PDA/owner/account-aliasing spoofing, sysvar errors, and exact account counts.
- **Quarantine check**: `node --test desktop/test/*.test.js` (`684 passed, 0 failed, 3 Windows-only skipped`).

## What Is NOT Tested Yet (Honest Gaps)

1. **No sBPF `.so` compilation or VM execution yet**: `cargo build-sbf` / `mollusk` / `solana-test-validator` are not installed on this Mac. Actual sBPF ELF CU consumption, real 4 KiB stack-frame heights (`llvm-objdump`), and binary size must be measured before Devnet deployment.
2. **No sBPF entrypoint crate (`sol/program/`) yet**: `SolanaRuntime` needs a thin `pinocchio` (or `solana-program`) adapter calling real `invoke_signed`, `sol_sha256`, `sol_remaining_compute_units`, `sol_log_data`, and direct lamport mutation (zeroing/resizing/draining `escrow_pda` BEFORE `assign(&SYSTEM_PROGRAM_ID)` on `Close`).
3. **No off-chain Solana watcher / signer / `swap-cli` / Console UI wiring yet**:
   - Dual-RPC Solana watcher (`confirmed` vs `finalized` commitment, `slot` & `blockTime` cross-check, `getAccountInfo(escrow_pda)` + mint/token-account `Frozen` pre-reveal guard).
   - Ed25519 key handling, recent-blockhash refresh + priority-fee (`SetComputeUnitPrice`) retry loop (NEVER durable nonces for `InitLock`!).
   - Minimum Native SOL swap floor (`>= 890,880` lamports = `0.00089088 SOL`) when paying to a fresh 0-lamport receiver address so Solana's rent-exemption rule cannot reject `Claim`.
   - Stablecoin issuer freeze warning (`USDT`/`USDC` freeze authorities on Solana).
   - `no1dinv1:` `v: 3` invitation codec and `No1dSwap.github.io` offer-board support.
