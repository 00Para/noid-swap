# `equiv/zkvm` Security Advisory & Upgrade Plan: `GHSA-g6qg-9j8p-7j87`

**Status:** **MAINNET BLOCKED (`v0.5.0` BTC & ETH)** until `risc0-zkvm >= 3.1.0` and `r0vm >= 3.1.0` are installed, reproducible guest `EQUIV_GUEST_ID` is rebuilt and re-pinned, and all `< 3.1.0` receipts are purged and regenerated.

**Runtime mitigation in place:** `equiv/zkvm/host/src/main.rs` (`equiv-prove`) now **fails closed by default** in both `prove` and `verify` whenever linked `risc0_zkvm::VERSION` (or IPC `r0vm --version` during `prove`) is `< 3.1.0`, a prerelease (e.g. `3.1.0-rc.1`), or unparseable. Because `swap-cli new-bob --receipt` runs `equiv-prove verify` with a scrubbed child environment (`swap-cli/src/child_env.rs`), Mainnet verification cannot silently proceed on a vulnerable `3.0.x` binary.

---

## 1. Technical Breakdown of Advisories & Why `v0.5.0` Mainnet Is Strictly Blocked

### Pinned Vulnerable Inventory (Observed Locally)

| Component | Current Pinned Version | Minimum Patched Version | Location |
|---|---|---|---|
| `risc0-zkvm` | `3.0.6` | `>= 3.1.0` | `equiv/zkvm/Cargo.lock`, `equiv/zkvm/methods/guest/Cargo.lock` |
| `risc0-build` | `3.0.6` | `>= 3.1.0` | `equiv/zkvm/Cargo.lock` |
| `risc0-circuit-rv32im` | `4.0.5` | `>= 4.1.0` | `equiv/zkvm/Cargo.lock`, `equiv/zkvm/methods/guest/Cargo.lock` |
| `risc0-circuit-recursion` | `4.0.5` | `>= 4.1.0` | `equiv/zkvm/Cargo.lock`, `equiv/zkvm/methods/guest/Cargo.lock` |
| `risc0-groth16` | `3.0.5` | `>= 3.1.0` (bundled) | `equiv/zkvm/Cargo.lock` |
| `r0vm` IPC server | `risc0-r0vm 3.0.6` | `>= 3.1.0` | `~/.cargo/bin/r0vm` |

### Critical Soundness Flaws in `risc0-zkvm < 3.1.0`

Three coordinated **CRITICAL** soundness vulnerabilities (`GHSA-g6qg-9j8p-7j87`, `GHSA-qvmf-qrrq-p2w4`, `GHSA-mm6c-35cm-g4x2`) break proof soundness across **all** RISC Zero `< 3.1.0` receipt formats (composite, succinct, Groth16, and on-chain verifiers):

1. **Groth16 claim-digest limb under-constraint (`ReceiptClaim` substitution):** Under-constrained public-input limb decomposition in the Groth16 wrapper circuit permits a malicious prover to substitute an attacker-chosen `ReceiptClaim` digest while keeping the Groth16 proof valid.
2. **Recursion circuit `BIT_AND_ELEM` 31-bit decomposition ambiguity modulo Baby Bear prime ($p = 2^{31} - 2^{27} + 1$):** The `BIT_AND_ELEM` bit-decomposition gadget in `risc0-circuit-recursion < 4.1.0` permits non-canonical 31-bit representations that wrap modulo $p$, breaking soundness of the recursion verifier circuit itself.
3. **BN254 Poseidon $x^8$ S-box 8-to-1 collision flaw:** Because $\gcd(8, r - 1) \neq 1$ over the BN254 scalar field $\mathbb{F}_r$ (specifically $8 \mid r - 1$), the $x \mapsto x^8$ map is 8-to-1 rather than bijective, introducing structural collisions in the BN254 Poseidon hash used in recursive/Groth16 aggregation.

### Direct Threat to No1d Swap (`T10` Total Loss of Bob's Funds)

Although `equiv-prove verify` restricts accepted receipts to `InnerReceipt::Succinct` (`equiv/zkvm/host/src/main.rs::check_receipt`) and rejects Groth16/Fake receipts, **succinct receipts are NOT spared**:

- `ProverOpts::succinct()` lifts and joins RV32IM segment proofs using `risc0-circuit-recursion` (`4.0.5`, directly vulnerable to flaw #2 above).
- A malicious Alice exploiting the recursion circuit soundness flaw can forge a valid-looking succinct receipt whose journal commits `variant || H || A` for a mismatched pair where $H = \text{SHA-256}(m_1)$ and $A = \text{Addr}(m_2)$ with $m_1 \neq m_2$ (or an arbitrary $A$ whose spend secret Alice withholds).
- Bob's `equiv-prove verify` and `swap-cli new-bob --receipt` would accept the forged receipt; Bob would lock real BTC/ETH on hashlock $H$; Alice would claim Bob's BTC/ETH by revealing $m_1$, which **cannot** unlock Alice's Parano1d object (`claim_authority = A`) — resulting in **100% loss of Bob's swap funds** (direct breach of design invariant **T10**).
- Furthermore, receipts produced under `< 3.1.0` are **cryptographically incompatible** with `>= 3.1.0` verifiers (different recursion control roots / verifier parameters) and **cannot** be migrated; every pre-3.1.0 receipt must be discarded and re-proved.

**Conclusion:** `v0.5.0` BTC Mainnet (and any real-value ETH Mainnet swap relying on SHA-256 equivalence proofs) is **strictly blocked** until the full `>= 3.1.0` upgrade below is completed and verified end-to-end.

### Testnet / Rehearsal Override (Non-Mainnet Only)

For strictly valueless local rehearsal or testnet testing prior to upgrading an offline environment, `equiv-prove` allows opting out explicitly via either:
- CLI flag: `--allow-vulnerable-risc0-testnet-only` (accepted before or after `prove` / `verify`), OR
- Environment variable: `EQUIV_ALLOW_VULNERABLE_RISC0_TESTNET_ONLY=1` (strictly `"1"` only; `"0"`, `"true"`, `""`, etc. still fail closed).

Either override prints a prominent `WARNING [GHSA-g6qg-9j8p-7j87]: ... TESTNET/REHEARSAL ONLY — NEVER USE FOR MAINNET!` banner to `stderr`. Never pass this override for Mainnet or real funds.

---

## 2. Step-by-Step Online Upgrade Procedure (`risc0-zkvm >= 3.1.0`)

Execute on an online build machine with Docker (for the reproducible guest build) and >= 4 GiB RAM for `r0vm`:

### Step 1 — Upgrade `rzup`, `r0vm`, and the RISC Zero Toolchain

```bash
# Update rzup itself and install patched r0vm / cargo-risczero / rust toolchain (>= 3.1.0)
rzup update
rzup install r0vm 3.1.0            # or latest patched 3.1.x release
rzup install cargo-risczero 3.1.0  # ensure cargo-risczero matches >= 3.1.0
rzup default r0vm 3.1.0

# Verify active binary on PATH reports >= 3.1.0 (e.g. "risc0-r0vm 3.1.0")
r0vm --version
cargo risczero --version
```

> Verify `which r0vm` points to the `>= 3.1.0` binary (and that `RISC0_SERVER_PATH`, if set, does not point to a stale `3.0.6` binary).

### Step 2 — Bump Crate Constraints in `equiv/zkvm`

Update the three `Cargo.toml` manifests to require `>= 3.1.0, < 4` (forbidding downgrade back to `3.0.x`):

1. `equiv/zkvm/host/Cargo.toml`:
   ```toml
   risc0-zkvm = { version = ">= 3.1.0, < 4", default-features = false, features = ["client", "disable-dev-mode"] }
   ```
2. `equiv/zkvm/methods/Cargo.toml`:
   ```toml
   [build-dependencies]
   risc0-build = ">= 3.1.0, < 4"
   ```
3. `equiv/zkvm/methods/guest/Cargo.toml`:
   ```toml
   risc0-zkvm = { version = ">= 3.1.0, < 4", default-features = false, features = ["std"] }
   ```

*(Optional — see §3: if bundling the `clmul32` + `risc0_zkvm::sha::Impl::hash_bytes` guest speedup into the same ImageID rotation, apply those guest changes before Step 4 so `EQUIV_IMAGE_ID` only rotates once.)*

### Step 3 — Update Both Lockfiles and Audit Resolved Versions

```bash
# Host / methods workspace lockfile
cargo update --manifest-path equiv/zkvm/Cargo.toml

# Independent guest workspace lockfile (NOT a workspace member of equiv/zkvm)
cargo update --manifest-path equiv/zkvm/methods/guest/Cargo.toml

# Confirm patched crate versions in BOTH lockfiles:
#   risc0-zkvm              >= 3.1.0
#   risc0-build             >= 3.1.0
#   risc0-circuit-rv32im    >= 4.1.0
#   risc0-circuit-recursion >= 4.1.0
grep -E '^(name = "risc0-|version = )' equiv/zkvm/Cargo.lock | grep -A1 '^name = "risc0-'
grep -E '^(name = "risc0-|version = )' equiv/zkvm/methods/guest/Cargo.lock | grep -A1 '^name = "risc0-'
```

Confirm zero `3.0.x` `risc0-zkvm`/`risc0-build` entries and zero `4.0.x` `risc0-circuit-{rv32im,recursion}` entries remain in either lockfile.

### Step 4 — Rebuild Reproducible Guest & Record New `EQUIV_GUEST_ID`

Do **not** use a local non-Docker build for production pinning (local builds embed `$HOME/.cargo/registry/...` panic paths into `.rodata`, making the ImageID non-reproducible across machines).

```bash
# Reproducible Docker guest build (uses equiv/ as docker root via equiv/zkvm/methods/build.rs)
cd equiv/zkvm
EQUIV_REPRODUCIBLE=1 cargo build --release -p equiv-host

# Or inspect directly with cargo risczero build inside methods/guest:
#   cargo risczero build --manifest-path methods/guest/Cargo.toml
# Print the new canonical 64-hex ImageID:
NEW_IMAGE_ID=$(./target/release/equiv-prove image-id)
echo "NEW_IMAGE_ID=$NEW_IMAGE_ID"
```

Have a second independent builder run `EQUIV_REPRODUCIBLE=1 cargo run --release -p equiv-host -- image-id` on a clean checkout (with a different `$HOME`) and confirm byte-identical `NEW_IMAGE_ID`.

### Step 5 — Rotate Pinned ImageID Constants

Update both pinned constants to `NEW_IMAGE_ID`:
1. `equiv/zkvm/host/src/tests.rs`: `const IMAGE_ID_HEX: &str = "<NEW_IMAGE_ID>";`
2. `swap-cli/src/params.rs`: `pub const EQUIV_IMAGE_ID: [u8; 32] = [ ... ];` (exact 32 bytes of `NEW_IMAGE_ID`, replacing `7e9d8477...6187`).

*(Note: verify RISC Zero 3.1.x release notes for any changes to succinct zero-knowledge guarantees and conjectured security bits, and update `equiv/README.md` §5–§7 accordingly.)*

### Step 6 — Purge All `< 3.1.0` Receipts (`proof_pool` & Local Caches)

Every receipt generated under `risc0-zkvm 3.0.6` is both **unsound** and **incompatible** with `>= 3.1.0`:

```bash
# Purge any pre-generated receipt pool entries (e.g. proof_pool / zkvm-out fixtures / cached receipts)
# Remove all pre-3.1.0 *.receipt files and pool metadata before re-populating:
rm -f <proof_pool_dir>/*.receipt <proof_pool_dir>/index.json
rm -f ~/zkvm-out/raw.receipt ~/zkvm-out/stock.receipt
```

Any swap files still referencing the old `7e9d8477...6187` pinned ImageID will intentionally fail to load once `swap-cli/src/params.rs::EQUIV_IMAGE_ID` is rotated.

### Step 7 — End-to-End Verification (`prove` + `verify` + Negative Suite + `swap-cli new-bob --receipt`)

```bash
M=000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f
H=630dcd2966c4336691125448bbb25b4ff412a49c732db2c8abc1b8581bd710dd
A_RAW=f8183db204ffb765c7015d851c1754e4974c675b975c6738d9f6d138eb7212cf
A_STOCK=o125qayvgtmvqnlhqmqwe08dza3acaax5mct3u5h4uen3qtrds3jfset7wlk

# 1. Prove BOTH variants WITHOUT any override flag (must succeed cleanly with zero GHSA warnings):
mkdir -p /tmp/zkvm-3.1-out
printf '%s\n' "$M" | equiv/zkvm/target/release/equiv-prove prove raw   --secret-stdin /tmp/zkvm-3.1-out/raw.receipt
printf '%s\n' "$M" | equiv/zkvm/target/release/equiv-prove prove stock --secret-stdin /tmp/zkvm-3.1-out/stock.receipt

# 2. Verify BOTH receipts WITHOUT any override flag:
equiv/zkvm/target/release/equiv-prove verify raw   "$H" "$A_RAW"   /tmp/zkvm-3.1-out/raw.receipt
equiv/zkvm/target/release/equiv-prove verify stock "$H" "$A_STOCK" /tmp/zkvm-3.1-out/stock.receipt

# 3. Run the full negative-receipt host test suite against the new 3.1.x receipts:
EQUIV_REPRODUCIBLE=1 EQUIV_RECEIPT_DIR=/tmp/zkvm-3.1-out \
  cargo test --release --manifest-path equiv/zkvm/Cargo.toml -- --nocapture

# 4. Run full swap-cli tests & end-to-end `swap-cli new-bob --receipt <file> --equiv-prove <bin>`
#    against a fresh rehearsal bundle + fresh 3.1.x receipt to confirm subprocess parsing & ImageID pin match.
cargo test --manifest-path swap-cli/Cargo.toml
```

Confirm also that `equiv-prove verify` rejects an archived `3.0.6` receipt (incompatible verifier / seal rejection) and that `equiv-prove prove` refuses if `RISC0_SERVER_PATH` is explicitly pointed at an old `3.0.6` `r0vm`.

---

## 3. Concrete Guest Cycle Optimization Roadmap

### Baseline Cycle Anatomy (From Measured `r0vm` 3.0.6 Data in `equiv/README.md` §6)

Real measured RV32IM user cycles on the current guest (`equiv/zkvm/methods/guest/src/main.rs` -> `equiv_guest_core::run` -> `equiv_portable::statement`):

| Variant | Permutations | SHA-256 Blocks | Measured User Cycles | Segments (`po2=20` / `po2=18`) |
|---|---:|---:|---:|---|
| `RAW` | 1 (`Addr`) | 1 (32 B `m`) | **2,752,498** | 3 (`2^20`) / 13 (`2^18`) |
| `STOCK` | 4 (`Derive`×3 + `Addr`) | 1 (32 B `m`) | **10,973,103** | 11 (`2^20` est.) / 49 (`2^18`) |

Exact algebraic decomposition from the two measurements:
- **1 Poseidon2b permutation:** $(10{,}973{,}103 - 2{,}752{,}498) / 3 = \mathbf{2{,}740{,}202}$ **user cycles** (**99.55%** of RAW, **99.89%** of STOCK).
- **1 SHA-256 block + guest `env::read`/`env::commit_slice` overhead:** $2{,}752{,}498 - 2{,}740{,}202 = \mathbf{12{,}296}$ **user cycles** (**0.45%** of RAW, **0.11%** of STOCK).
- **Cost per `gf_mul`:** `equiv/portable/src/lib.rs` executes `MULS_PER_PERMUTATION = 502` general $\text{GF}(2^{128})$ multiplications per permutation $\Rightarrow \mathbf{\approx 5{,}459}$ **RV32IM cycles per `gf_mul`** (including loop/MDS/squaring/basis overhead).

### Code-Level Bottlenecks Found in `equiv/portable` vs `sol/poseidon2b`

Direct code inspection of `equiv/portable/src/lib.rs`, `equiv/portable/src/sha256.rs`, `equiv/zkvm/methods/guest/src/main.rs`, and `sol/poseidon2b/src/lib.rs` (branch `00/v0.4.0-solana`, `#![no_std]`, `#![forbid(unsafe_code)]`):

| Bottleneck | Current `equiv/portable` Implementation | Optimized `sol/poseidon2b` / RISC Zero Equivalent | Expected RV32IM Cycle Impact |
|---|---|---|---|
| **1. General $\text{GF}(2^{128})$ multiply** | `equiv/portable/src/lib.rs::gf_mul` (L62–78): branchy bit-serial shift-and-add loop (`while b != 0`, up to 128 iterations × 2 branches on 4-word `u128`) $\approx 5{,}400$ cycles/call | `sol/poseidon2b/src/lib.rs::clmul32` (L99–134) + Karatsuba `clmul64` (L139–152) + Karatsuba `gf_mul` (L176–192) + `reduce_gcm_limbs` (L157–168): 4-way spaced bit-lane masked `32×32->64` integer multiplies (zero inter-lane carries, `(0x8888_8888)^2 < 2^63`), branchless! On RV32IM (`M` ext: `mul` + `mulhu`), 16 lane muls $\approx 70\text{–}90$ cyc/`clmul32` $\Rightarrow$ 9 `clmul32` + Karatsuba + 2-fold reduction $\approx 850\text{–}1{,}000$ cyc/`gf_mul` | **~5.4×–6.3× faster per `gf_mul`** (saves **~2.0M cycles/perm**) |
| **2. Unfactored `MDS_FULL`** | `equiv/portable/src/lib.rs::apply_mds` (L150–164): naive matrix multiply = **10 `gf_mul` × 9 = 90** (`MULS_PER_PERMUTATION = 502`) | `sol/poseidon2b/src/lib.rs::mds_full` / `mds_partial` (L245–272) with `T1 = flat(2)`, `T2 = flat(4)`, `E[0..4]` (`constants.rs:42-53`): **4 `gf_mul` × 9 = 36** (**502 -> 448 `gf_mul`/perm**) | **−10.8% `gf_mul` calls** (54 fewer `gf_mul`/perm) |
| **3. Constant MDS multipliers (`T1`, `T2`, `E[0..3]`)** | 268 of the 448 `gf_mul` calls per permutation (36 in `mds_full` + 232 in `mds_partial`) multiply by just **6 compile-time constants** | Precompute 6 compile-time nibble-sliced GF(2)-linear LUTs `[[u128; 16]; 32]` (`6 × 8 KiB = 48 KiB` `.rodata`, identical structure to `sol/poseidon2b::apply_nibble_lut`), turning each constant `gf_mul` into 32 table XORs (~200–280 RV32IM cycles vs ~900 for general `gf_mul`) | **Additional ~1.6×–1.8× speedup** (~180k fewer cycles/perm) |
| **4. Basis conversions & `gf_sqr`** | `equiv/portable/src/lib.rs::apply_matrix` (L38–48): 128-iter branchy loop, 8 conversions/perm (even on constant `ADDRFIX_` IV lanes & discarded outputs); `spread(u64) -> u128` (L81–103) operates on 4-word `u128` | `sol/poseidon2b/src/lib.rs::apply_nibble_lut` (L51–82) + `IV_HI_FLAT`/`IV_LO_FLAT` (`addr_raw` L341–346, `derive_flat` L349+): branchless 16-iter nibble LUT, 4 conversions RAW, stay flat across all 4 perms of STOCK; `spread32(u32) -> u64` (L196–225) | **~2× faster `gf_sqr` & basis conv** (saves ~30–40k cycles/perm) |
| **5. Guest SHA-256** | `equiv/portable/src/sha256.rs::sha256` (L53–77) + `compress` (L20–50): pure-Rust software SHA-256 called via `equiv_guest_core::run` (`equiv/zkvm/core/src/lib.rs:18-21`) | `risc0_zkvm::sha::Impl::hash_bytes(&m)` (invokes on-circuit `sys_sha_compress` / `sys_sha_buffer` precompile in `risc0-zkp/src/core/hash/sha/guest.rs`: ~70 cycles/block vs ~3–5k software RV32IM cycles) | **~3–5k cycles saved** (~0.15% today; ~1–1.5% after Poseidon2b optimization) |

### Projected Combined Cycle Budget & Prove-Time Impact

| Optimization Stage | Est. Cycles / Perm | Est. RAW User Cycles | RAW Segments (`po2=20`) | Est. STOCK User Cycles | Speedup vs Baseline |
|---|---:|---:|---:|---:|---:|
| **Baseline (`equiv/portable`, measured)** | 2,740k | 2,752k | 3 (`po2=20`) | 10,973k | 1.0× |
| **Phase A:** Port `sol/poseidon2b` (`clmul32` + Karatsuba `gf_mul` + factored MDS + `spread32` + nibble basis LUTs + flat `derive`) | ~450k–510k | ~460k–520k | **1** (`po2=20`) | ~1,810k–2,050k | **~5.4×–6.0×** |
| **Phase B:** Phase A + 6 fixed-constant nibble LUTs (`T1`, `T2`, `E[0..3]`) + `risc0_zkvm::sha::Impl::hash_bytes` precompile | ~280k–300k | **~285k–308k** | **1** (`po2=19`) | **~1,130k–1,210k** | **~9.0×–9.6×** |

**Key architectural takeaway:**
- **Poseidon2b GF($2^{128}$) optimization is 99%+ of the cycle budget.** Landing Phase A alone collapses RAW from 3 segments to **1 single `2^20` segment**, eliminating multi-segment join recursion entirely and cutting wall-clock proving time proportionally (~5–6× faster, and ~9–10× with Phase B).
- **Wiring `risc0_zkvm::sha::Impl::hash_bytes` cleanly without breaking zero-dependency `equiv-portable`:** Add `pub fn run_with_sha256<F: FnOnce(&[u8; 32]) -> [u8; 32]>(variant: u8, m: &[u8; 32], sha256_fn: F) -> Result<[u8; PUBLIC_LEN], Error>` in `equiv/zkvm/core/src/lib.rs` (keeping `run` delegating to `equiv_portable::sha256::sha256` for native/reference tests), and in `equiv/zkvm/methods/guest/src/main.rs` pass `|m| risc0_zkvm::sha::Impl::hash_bytes(m).as_bytes().try_into().expect("sha256 is 32 bytes")` (converting `Digest -> [u8; 32]`). Keep `equiv/reference/tests/vendor_parity.rs` cross-checking `clmul32` + LUTs over `EQUIV_PARITY_N=100000` vectors so bit-exactness with `vendor/parano1d` is preserved.
- **ImageID rotation discipline:** Any guest change rotates `EQUIV_GUEST_ID`. Either:
  - *Option 1 (Fastest Mainnet unblock):* Ship `risc0-zkvm >= 3.1.0` immediately with unchanged guest logic, then rotate `EQUIV_GUEST_ID` once later for Phase A+B; or
  - *Option 2 (Single ImageID rotation):* Land `risc0-zkvm >= 3.1.0` + Phase A+B (`clmul32` + SHA precompile) together before re-pinning `swap-cli/src/params.rs::EQUIV_IMAGE_ID` once.

---

## 4. Evaluation of Alternative Equivalence Provers

The equivalence statement requires **two non-negotiable cryptographic properties**:
1. **Soundness** (unforgeability against a malicious Alice attempting T10), AND
2. **Zero-knowledge / witness-hiding** of the live 32-byte secret `m` (if the proof leaks `m` or linear/bit relations on `m`, Bob can race Alice and steal the NOID without locking BTC/ETH — `equiv/README.md` §7.2).

| Prover Architecture | Native Field Fit (Poseidon2b $\text{GF}(2^{128})$ + SHA-256) | Zero-Knowledge (Witness Hiding of Live `m`) | Setup / Toolchain / Proof Size | Engineering & Audit Burden | Verdict |
|---|---|---|---|---|---|
| **RISC Zero `>= 3.1.0` (Status Quo, Patched + `clmul32` + SHA precompile)** | General RV32IM + SHA-256 precompile; with `clmul32` + constant LUTs, RAW fits in 1 segment (~285k–500k cycles) | **Yes** — documented ZK succinct STARK-in-STARK (re-verify exact 3.1.x ZK spec & security bits; 3.0.x stated 98-bit conjectured security) | Transparent; requires `r0vm` + Docker reproducible guest build; ~223 KB receipt, <1 s verify | **Lowest:** already integrated (`equiv/zkvm`, `swap-cli/src/equiv.rs`, 100k parity tests); guest is plain `#![no_std]` Rust | **RECOMMENDED for `v0.5.0` Mainnet** (patch immediately to `>= 3.1.0` + optimize guest) |
| **Direct Binius (`binius` / `binius_poseidon2b`)** | **Optimal** — native $\text{GF}(2^{128})$ tower field (~180 non-linear muls/perm, all squaring/MDS linear) + ~22k SHA-256 gates; sub-second CPU prove | **NO by default** — standard Binius / FRI-Binius is succinct, **not** zero-knowledge; requires adding & auditing ZK blinding / ZK-PCS | Transparent, pure Rust, no custom toolchain; tens of KB proof | **High:** custom SHA-256 + Poseidon2b + ZK-blinding circuit; fast-moving upstream API; full external crypto audit required | **Strong long-term candidate (v0.6+)** ONLY once an audited ZK-PCS ships upstream |
| **GKR Composition with Vendored `noid_gkr` + `noid_fri_binius`** | **Optimal for `Addr(m)`** (already proved via witness-hiding `zk_authorization` / `zk_capsule_pcs` in `vendor/parano1d`); **missing SHA-256** | **Yes for `Addr`** (`noid_gkr::zk_authorization` has RBR/QROM ZK hiding); **unproven** once composed with a new SHA-256 GKR circuit sharing witness `m` | Transparent, pure Rust, zero external binaries; tightly coupled to internal `vendor/parano1d` crates | **Very High:** must design, implement, and formally prove ZK + soundness of a bespoke GKR SHA-256 circuit and cross-circuit witness binding | **Not viable for `v0.5.0`**; revisit only if upstream Parano1d ships an audited ZK SHA-256 gadget |
| **Plonky3 / Stwo (Prime-Field STARKs: BabyBear / KoalaBear / M31)** | **Poor fit** — odd prime fields ($p = 2^{31} - 1$ or BabyBear) clash with both $\text{GF}(2^{128})$ carry-less mul and 32-bit bitwise SHA-256 (requires heavy bit-slicing / lookup AIRs) | **Not out-of-the-box audited ZK** — trace & FRI masking must be carefully engineered (Plonky3 `zk` support is still maturing; Stwo is non-ZK by default) | Transparent, pure Rust, fast CPU prove; ~50–150 KB proof | **Very High:** 100% hand-written AIR constraints for both Poseidon2b and SHA-256 + custom ZK masking audit | **Do not adopt** — worst field-fit-to-audit-cost ratio for this statement |
| **Noir + UltraHonk (Barretenberg `bb`)** | **Mixed** — audited built-in `std::hash::sha256`, but BN254 scalar field clashes with $\text{GF}(2^{128})$ (~100k–300k gates/perm via bit/lookup tables; still provable in a few seconds on CPU) | **Yes** — native polynomial-blinded ZK UltraHonk | **Universal trusted setup (BN254 SRS)** + external C++/WASM `bb` binary; tiny proofs (~few KB), fast verify | **Medium–High:** must rewrite & cross-verify Poseidon2b + `Derive` in Noir DSL, ship/verify `bb` binary & SRS, replace `equiv-prove` integration | **Viable v0.6+ alternative** if sub-5s proving & tiny proofs outweigh trusted-setup + second-language spec cost |

*(Note on SP1: As already flagged in `equiv/README.md` §5, do not treat SP1 as a drop-in replacement unless the exact receipt mode's zero-knowledge witness-hiding guarantee is independently verified in current SP1 specs, since non-wrapped core/compressed STARK proofs in some zkVMs are succinct-only rather than ZK.)*

### Engineering Decision Summary

1. **Immediate (`v0.5.0` Mainnet blocker):** Upgrade `equiv/zkvm` to **`risc0-zkvm >= 3.1.0`** (`r0vm >= 3.1.0`, `risc0-circuit-{rv32im,recursion} >= 4.1.0`), enforce the fail-closed runtime guard already merged in `equiv/zkvm/host/src/main.rs`, rotate `EQUIV_GUEST_ID` via `EQUIV_REPRODUCIBLE=1`, and purge all `< 3.1.0` receipts.
2. **Immediate follow-up (or bundled into the same ImageID rotation):** Port `sol/poseidon2b`'s branchless `clmul32` + factored MDS + nibble basis LUTs (plus fixed-constant MDS LUTs and `risc0_zkvm::sha::Impl::hash_bytes`) into the guest to achieve a **~5–10× cycle reduction**, collapsing RAW to a single segment and cutting proving time from ~20–30 min to under a minute on >= 4 GiB RAM without changing proof system trust assumptions.
3. **Post-`v0.5.0` R&D:** Track upstream **ZK-Binius** (native $\text{GF}(2^{128})$, transparent, pure Rust) and **Noir/UltraHonk** (native ZK, tiny proofs). Do **not** deploy a hand-rolled, unaudited Plonky3, Stwo, or custom GKR SHA-256 circuit to protect Mainnet funds.
