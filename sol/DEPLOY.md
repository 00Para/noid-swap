# No1d Swap Solana HTLC Deployment Runbook

Zero-fluff operator guide for compiling `sol/program/`, verifying sBPF ELF compatibility, running local validator soak tests, deploying to Devnet / Mainnet-Beta, revoking upgrade authority, cryptographically verifying on-chain ELF SHA-256 via `pin-program.js`, and pinning the immutable Mainnet program ID across the codebase.

---

## 1. Prerequisites & Toolchain

- Solana CLI `4.4.2` (`Agave`) + platform-tools `v1.57`:
  ```sh
  export PATH="$HOME/.cache/solana/v1.57/platform-tools/rust/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH"
  ```
- Note on `cu-check-syscall`: `sol_remaining_compute_units` is gated behind the opt-in `cu-check-syscall` feature and **must remain disabled** in both `default` (Mainnet) and `devnet` builds because feature `5TuppMutoyzhUSfuYdhgzD47F92GL1g89KpCZQKqedxP` (SIMD-0049) is inactive on live clusters.

---

## 2. Deterministic `.so` Builds (`v3` primary, `v0` compatibility fallback)

Run from the repository root:

```sh
# 1. Mainnet-Beta v3 (default features -> ClusterPolicy::Mainnet: SOL + USDT + USDC)
cargo-build-sbf --offline --skip-tools-install --no-rustup-override \
  --sbf-out-dir sol/program/target/deploy \
  --manifest-path sol/program/Cargo.toml

# 2. Devnet v3 (--features devnet -> ClusterPolicy::Devnet: SOL + Devnet USDC)
cargo-build-sbf --offline --skip-tools-install --no-rustup-override \
  --features devnet \
  --sbf-out-dir sol/program/target/deploy-devnet \
  --manifest-path sol/program/Cargo.toml

# 3. Optional sBPF v0 fallback binaries
cargo-build-sbf --offline --skip-tools-install --no-rustup-override \
  --arch v0 \
  --sbf-out-dir sol/program/target/deploy-v0 \
  --manifest-path sol/program/Cargo.toml

cargo-build-sbf --offline --skip-tools-install --no-rustup-override \
  --features devnet --arch v0 \
  --sbf-out-dir sol/program/target/deploy-devnet-v0 \
  --manifest-path sol/program/Cargo.toml
```

Verified artifact sizes & local SHA-256 check:

| Binary | Features / Arch | Observed Size |
|---|---|---|
| `sol/program/target/deploy/sol_htlc_program.so` | `default` (`Mainnet`, `v3`) | `111,512 B` |
| `sol/program/target/deploy-devnet/sol_htlc_program.so` | `devnet` (`v3`) | `111,432 B` |
| `sol/program/target/deploy-v0/sol_htlc_program.so` | `default` (`Mainnet`, `v0`) | `114,208 B` |
| `sol/program/target/deploy-devnet-v0/sol_htlc_program.so` | `devnet` (`v0`) | `114,128 B` |

```sh
shasum -a 256 sol/program/target/deploy/sol_htlc_program.so \
              sol/program/target/deploy-devnet/sol_htlc_program.so
```

Verify Rust host tests with warnings denied across all 4 feature sets:

```sh
for f in "" "devnet" "cu-check-syscall" "devnet,cu-check-syscall"; do
  RUSTFLAGS="-D warnings" cargo test --manifest-path sol/program/Cargo.toml --offline ${f:+--features="$f"}
done
```

---

## 3. Compute Unit Budgets (Measured Live on Agave 4.4.2)

- Observed live `Claim` execution:
  - Native SOL `Claim`: `437,103` CUs
  - SPL USDC `Claim` (auto-creating ATA): `455,871` CUs
- Off-chain clients request `RECOMMENDED_CLAIM_COMPUTE_UNITS = 700_000` (enforced bounds `[600_000, 1_400_000]`) so Poseidon2b + ATA creation always complete comfortably within transaction limits while default 200k-CU attempts fail atomically at the VM compute meter without mutating state.

---

## 4. Local Validator Soak (`validator-e2e.js`) & Devnet Verification

1. Build `swap-cli` without `--features dev` (required for the live validator E2E harness) and run the live `solana-test-validator 4.4.2` suite (deactivates `5TuppMutoyzhUSfuYdhgzD47F92GL1g89KpCZQKqedxP`, exercises Native SOL & SPL USDC lifecycles, pre-funded PDA anti-griefing, error codes `0x6038`/`0x6037`, `swap-cli sol tick` + real `noid_gkr` `sol claim --dry-run` proof, finalizes authority, and verifies on-chain ELF via `pin-program.js`):
   ```sh
   cargo build --manifest-path swap-cli/Cargo.toml --offline
   npm --prefix sol run test:validator
   ```
2. Deploy to Solana Devnet and test pre-finalization (`--allow-mutable` only before revoking authority):
   ```sh
   solana program deploy sol/program/target/deploy-devnet/sol_htlc_program.so \
     --program-id <DEVNET_PROGRAM_KEYPAIR> \
     --keypair <AUTHORITY_KEYPAIR> \
     --upgrade-authority <AUTHORITY_KEYPAIR> \
     --url devnet --commitment finalized

   node sol/scripts/pin-program.js \
     --program-id <DEVNET_PROGRAM_ID> \
     --so sol/program/target/deploy-devnet/sol_htlc_program.so \
     --cluster devnet \
     --rpc https://api.devnet.solana.com \
     --rpc <SECOND_DEVNET_RPC> \
     --allow-mutable

   # Once Devnet soak passes, finalize upgrade authority and re-verify without --allow-mutable:
   solana program set-upgrade-authority <DEVNET_PROGRAM_ID> --final \
     --commitment finalized \
     --keypair <AUTHORITY_KEYPAIR> \
     --upgrade-authority <AUTHORITY_KEYPAIR> \
     --url devnet

   node sol/scripts/pin-program.js \
     --program-id <DEVNET_PROGRAM_ID> \
     --so sol/program/target/deploy-devnet/sol_htlc_program.so \
     --cluster devnet \
     --rpc https://api.devnet.solana.com \
     --rpc <SECOND_DEVNET_RPC>
   ```

### Verified Live Public Devnet Deployment & Soak Record

Deployed and verified live on public Solana Devnet (`https://api.devnet.solana.com`, cluster `4.5.0-beta.0`, genesis `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`):

- **Immutable Devnet Program ID:** `5EkE2FAs3WyU9DiQAsAngf5X2LCypfCmroDVqXBS8aHU`
- **ProgramData Account:** `2nCJvHhjoDh8SVQj6wRm7n8WP4oyWQpLVLH2NQzzCS1Y`
- **Upgrade Authority:** `null` (permanently revoked via `--final`, verified at `finalized` commitment by both `pin-program.js` without `--allow-mutable` and `live.js check-program`)
- **Binary:** `sol/program/target/deploy-devnet/sol_htlc_program.so` (`devnet` feature, sBPF `v3`, `111,432` bytes, `trailingZeroPaddingBytes: 0`)
- **Verified On-Chain ELF SHA-256:** `6cb9df07fba97b3e279f410174cf5d355c978eb939731daa84ac46656fa9a3a3`
- **Deploy Signature:** `4XHMDjH2NzvYLM4K5vDwz9CPqnPvANmgu8ycGpn75MnpWmFejaiq9MaCpbMs2xrKpSG6QmfcJEKrDrpUsQRBTJQ` (slot `528495106`)
- **Finalize (`--final`) Signature:** `5pkGG1J6KmHsVgxs5gK4qw51upi9Cu4mdKQK4GCZXRC4Yg1HhhDEbi9hKVyUC8g5CU7qseKnPmZbRdgQxMM4Yfxu`
- **SIMD-0437 (built on SIMD-0194) Live Cluster Note:** Live Devnet `4.5.0-beta.0` runs SIMD-0437 Step 3 reduced rent (`lamports_per_byte = 2,575`: `329,600` lamports for 0B, `754,475` lamports for 165B SPL ATA/vault, and `916,700` lamports for the 228-byte `escrow_pda` vs legacy `890,880` / `2,039,280` / `2,477,760` lamports); off-chain clients (`sol/src/rpc.js`, `sol/scripts/live.js`, `swap-cli/src/watch/sol.rs`, `swap-cli/src/sol_engine.rs`) query live cluster rent dynamically via dual-RPC `getMinimumBalanceForRentExemption` (`0`/`165`/`228` bytes, conservative `max` across endpoints) and verify `lock.rent_lamports > 0` and `escrow_lamports >= amount + max(lock.rent_lamports, live_escrow_rent)` before revealing `secret`.
- **Live Devnet Swap Soak Transactions (Native SOL + `swap-cli sol tick` + real `noid_gkr` `sol claim --dry-run` + `no1dinv1:` v3):**
  - Scenario 1 `InitLock`: `5Sxgke5g5wCG9NsyFHPBYidXciqdBpCByYh4GUe2fR8yzVRQFbC64ZMxB3Ui2xo53T5MvXyrhZMHTxk6pcNtqMAe` (`7,708` CU / `7,558` prog CU)
  - Negative probes against live Open escrow: wrong secret (`0x6038`), premature refund (`0x6037`), 200k-CU compute exhaustion — all rejected atomically with zero state mutation
  - Scenario 1 `Claim` (on-chain Poseidon2b): `55wnvcnDXPhdxzQWx2Q2VkTKreXvMHmKA3CR581eZQXrJLDpmhVpMaEWMUrqtaydyFacCATGuefLVs6PvZMrKSf8` (`437,103` total CU / `436,803` program CU)
  - Scenario 1 `Close`: `5tnTrjvRU995yxShmRGMbysa1e5eUayNSURwSzLAh91xgqa34wu2crUKp876JXx26LyUmdKF5DBfDWkeb3utDEmi` (`3,431` CU, `916,700` lamports rent reclaimed)
  - Scenario 2 `InitLock`: `231rduwc2ncM7jrtetLBxuSe8o3dV1nqoahmYrFFPfW8ZvUggBLVvyTaCeFosuWLmG2jt7N2QU4o2p1MRQ6qNsNP` (`7,708` CU)
  - Scenario 2 `Refund --and-close`: `3ptQDtpgXkxb6MoisUKqQfmppW7pqMBEpZiEXGBD8oFK8XFt5JxCu1LTSW9kJqRvYkE814cVUZ9qdLzjQjR2BD4D` (`7,921` CU, `15,916,700` lamports principal + rent reclaimed)
- **Live Devnet Swap Soak Transactions (SPL Devnet USDC, mint `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`):**
  - Scenario 1 `InitLock` (`5.000000 USDC`): `2RUPySAGy36rDjv1wnhWUwzsLHTJdWtQhiS8fmD8xB6gnLWjYpsAp5NUjQKqFhmKaWzEUmtqq63CUnNosNkGQ9UW` (slot `528675774`, `16,974` total CU / `16,824` program CU; `vault_pda` funded with `5,000,000` units, `escrow_pda` rent `916,700` lamports)
  - Negative probes against live Open SPL escrow: wrong secret (local Poseidon2b refusal), premature refund (consensus timelock refusal), `200,000`-CU budget refusal — all rejected before broadcast with zero state mutation
  - Scenario 1 `Claim` (SPL USDC + auto-created receiver ATA `DFmE3T5Ujh3Ekg24TJtCDg2QzoJ3Ri1NdyMkDDoMFQ9W` + on-chain Poseidon2b): `4RN1EwQrD9wc2frJZmF6qkaUxU5jjCSuHFtMYXBgWT7GdNFZEf2GpC4r1ndhidTDh6LbXTTxk4j16nc15HH2iLg7` (slot `528675847`, `455,771` total CU / `442,054` program CU; `754,475` lamports SIMD-0437 ATA rent + `5,700` fee paid by receiver; `5.000000 USDC` received, `vault_pda` closed)
  - Scenario 1 `Close`: `3xcAwTFBukBCG6qfJoSKvD88JRA8mCetCGos1DDBF8bCdiVGrtGysGiwubC27tbn3JxkTpvGyJymuVMGgcqkpRni` (slot `528675888`, `3,432` total CU / `3,282` program CU; `916,700` lamports reclaimed)
  - Scenario 2 `InitLock` (`2.000000 USDC`): `5Bm8GHr9p9UzRbVaFJmrSn5BjJgyuV3pb5fvmACibBjzdtkb2BuMwf5sMYCU4DUD99Ysfu6tvxDA4rPESjnjd9Vh` (slot `528675940`, `13,974` total CU / `13,824` program CU)
  - Scenario 2 `Refund --and-close`: `vRzcLujvAY6dqZBooAKe1VX7r76vpqdgicVSLWeQPoPJ99NWtKWGpa6YH1ecWbMxbUfeJW6juQYCDS63gqR7Cro` (slot `528676148`, `13,177` total CU / `9,555` program CU; `2.000000 USDC` returned + both `vault_pda` and `escrow_pda` closed; exact `0` stranded rent across all 4 Bob transactions: `21,012` lamports total fees only)
- **Mainnet-Beta status:** Deployed, permanently finalized (`--final`, `upgradeAuthority: null`), dual-RPC ELF-verified, and pinned across `swap-cli/src/sol_params.rs`, `ui/app/lib/sol-invitation.js`, and `sol/src/codec.js`.

### Verified Live Public Mainnet-Beta Deployment Record

Deployed and verified live on public Solana Mainnet-Beta (`https://api.mainnet-beta.solana.com` + `https://solana-rpc.publicnode.com`, genesis `5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d`):

- **Immutable Mainnet Program ID:** `28uXQfRZ6XRRMDbet4XCPKvikuigLwxyz4uKLNucL1TW`
- **ProgramData Account:** `BFSTZ4PMsbLqsaZj9qSJbT1PZ25EewmjBiP2WWM1BXZP`
- **Upgrade Authority:** `null` (permanently revoked via `--final`, verified at `finalized` commitment by both `pin-program.js` and `live.js check-program` across two independent RPCs)
- **Binary:** `sol/program/target/deploy/sol_htlc_program.so` (`default` Mainnet features, sBPF `v3`, `111,512` bytes, `trailingZeroPaddingBytes: 0`)
- **Verified On-Chain ELF SHA-256:** `3d3b27cf4aa444ff6ee8fd72acc945c64db22e716c18372ad2044f7867f37274`
- **Deploy Signature:** `42TKpxruEUdG8vRL3NYwxE3H5rUANCivKCJ6Y5TnDxhfAWYPJTrS7J6nfzerZ4eNa4DkrGKt7pEYQap5cVLTeUeJ` (slot `476778380`)
- **Finalize (`--final`) Signature:** `qXvDuRHpQBTmEeBGQSYvnbwTgCc4yLkNG4PmgubL96hsDW2tT8s86qyzHE8q1zpZ6SofXysCrDrAUomFBKxgcyb` (slot `476778671`)

---

## 5. Mainnet-Beta Deploy, Authority Revocation & Cryptographic Pin

1. **Deploy Mainnet-Beta `v3` binary** (using a dedicated, freshly generated program keypair):
   ```sh
   solana program deploy sol/program/target/deploy/sol_htlc_program.so \
     --program-id <MAINNET_PROGRAM_KEYPAIR> \
     --keypair <DEPLOY_PAYER_KEYPAIR> \
     --upgrade-authority <UPGRADE_AUTHORITY_KEYPAIR> \
     --url <MAINNET_RPC_1> \
     --commitment finalized
   ```
2. **Revoke upgrade authority permanently (`--final`)** — Mainnet clients (`swap-cli`, `live.js`, `pin-program.js`) fail closed on any upgradeable Mainnet program:
   ```sh
   solana program set-upgrade-authority <MAINNET_PROGRAM_ID> --final \
     --commitment finalized \
     --keypair <DEPLOY_PAYER_KEYPAIR> \
     --upgrade-authority <UPGRADE_AUTHORITY_KEYPAIR> \
     --url <MAINNET_RPC_1>
   ```
   Confirm upgrade authority is revoked at `finalized` commitment (~32 slots).
3. **Verify immutability + exact on-chain ELF SHA-256 across 2 independent Mainnet RPCs**:
   ```sh
   node sol/scripts/pin-program.js \
     --program-id <MAINNET_PROGRAM_ID> \
     --so sol/program/target/deploy/sol_htlc_program.so \
     --cluster mainnet-beta \
     --rpc <MAINNET_RPC_1> \
     --rpc <MAINNET_RPC_2>
   ```
   Confirm output shows:
   - `"immutable": true`
   - `"upgradeAuthority": null`
   - `"commitment": "finalized"`
   - `"elfVerified": true` and `"elfSha256"` matching `shasum -a 256 sol/program/target/deploy/sol_htlc_program.so`.
   - Also double-check `node sol/scripts/live.js check-program --cluster mainnet-beta --program-id <MAINNET_PROGRAM_ID> --rpc <MAINNET_RPC_1> --rpc <MAINNET_RPC_2>`.

---

## 6. Files to Update When Pinning Mainnet & Post-Pin Verification

Copy the `pinSnippets` emitted by `pin-program.js` (emitted only when `--cluster mainnet-beta` and `immutable === true`) into the exact 3 locations below:

1. **`swap-cli/src/sol_params.rs`** (`SOL_MAINNET.pinned_program_id`):
   Replace `pinned_program_id: None,` with `pinSnippets.swapCliSolParamsRs` (`pinned_program_id: Some([...]),`).
2. **`ui/app/lib/sol-invitation.js`** (`SOL_PINNED_PROGRAMS.mainnet`):
   Replace `mainnet: null,` with `pinSnippets.uiSolInvitationJs` (`mainnet: "<MAINNET_PROGRAM_ID>",`).
3. **`sol/src/codec.js`** (optional JS default constant if pinning default Mainnet ID):
   Add `pinSnippets.solCodecJs` (`const MAINNET_HTLC_PROGRAM_ID_B58 = "<MAINNET_PROGRAM_ID>";` and `const MAINNET_HTLC_PROGRAM_ID = decodePubkey(MAINNET_HTLC_PROGRAM_ID_B58);`) and export via `module.exports` (automatically re-exported by `sol/src/index.js`).

Then run all post-pin regression suites (note: update any `pinned_program_id == None` Mainnet refusal assertions in `swap-cli` / `ui/app/test/sol-invitation.test.js` only to match the newly pinned ID if they explicitly tested the pre-launch `None` state):

```sh
cargo test --manifest-path sol/poseidon2b/Cargo.toml --offline
cargo test --manifest-path sol/htlc/Cargo.toml --offline
cargo test --manifest-path sol/program/Cargo.toml --offline
cargo test --manifest-path swap-cli/Cargo.toml --offline
node --test sol/test/*.test.js
node --test ui/app/test/sol-invitation.test.js
```
