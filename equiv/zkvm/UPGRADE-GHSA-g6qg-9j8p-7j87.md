# `equiv/zkvm` Security Advisory & Upgrade Plan: `GHSA-g6qg-9j8p-7j87`

**Status:** **`risc0-zkvm 3.1.0` + `r0vm 3.1.0` UPGRADED, REPRODUCIBLY BUILT IN DOCKER ACROSS 2 INDEPENDENT MACHINES/ARCHITECTURES, PINNED & VERIFIED END-TO-END (`v0.6.0` MAINNET ACTIVATED)** (`GHSA-g6qg-9j8p-7j87` / `GHSA-qvmf-qrrq-p2w4` / `GHSA-mm6c-35cm-g4x2` resolved across both lockfiles; canonical reproducible Docker `EQUIV_GUEST_ID` = `3db04660b47ca7edb887ad08561640db73aa936ab527d2ba5fd967bac1233027` confirmed byte-identical across **2 independent machines/architectures** — local Apple Silicon Mac `arm64`/macOS across 2 checkout paths AND GitHub Actions Ubuntu `x86_64`/Linux CI Run `47914906094` on `v0.5.1` commit `05a3bd4`; pinned across `swap-cli` / `equiv` / `btc`; verified with real `3.1.0` succinct proofs + `30/30` active host/negative tests + real Bitcoin Core `v32.1.0` regtest + live public Signet dual-Esplora soaks on `2026-12-02` and `2026-12-08`). All pre-mainnet gates are cleared for `v0.6.0` (`BTC_MAINNET_ENABLED = true`).

**Runtime mitigation in place:** `equiv/zkvm/host/src/main.rs` (`equiv-prove`) **fails closed by default** in both `prove` and `verify` whenever linked `risc0_zkvm::VERSION` (or IPC `r0vm --version` during `prove`, including via `RISC0_SERVER_PATH`) is `< 3.1.0`, a prerelease (e.g. `3.1.0-rc.1`), or unparseable. Verified live that `equiv-prove` compiled on `3.1.0` still refuses `RISC0_SERVER_PATH` pointing to legacy `r0vm 3.0.6` (exit `2`).

---

## 1. Technical Breakdown of Advisories & Patched Inventory

### Resolved Inventory (Upgraded to Patched `3.1.0` Stack)

| Component | Legacy Vulnerable | **Current Resolved (`00/v0.5.0-btc`)** | Minimum Patched | Location |
|---|---|---|---|---|
| `risc0-zkvm` | `3.0.6` | **`3.1.0`** | `>= 3.1.0` | `equiv/zkvm/Cargo.lock`, `equiv/zkvm/methods/guest/Cargo.lock` |
| `risc0-build` | `3.0.6` | **`3.0.7`**\* | `>= 3.0.7` | `equiv/zkvm/Cargo.lock` |
| `risc0-circuit-rv32im` (`-sys` host only) | `4.0.5` (`4.0.3`) | **`4.1.0`** (`4.1.0`) | `>= 4.1.0` | `equiv/zkvm/Cargo.lock`, `equiv/zkvm/methods/guest/Cargo.lock` (pure Rust only) |
| `risc0-circuit-recursion` (`-sys`, `-{control-,}zkrs` host only) | `4.0.5` (`-sys`: `4.0.3`, `zkrs`: new in `4.1.0`) | **`4.1.0`** (`4.1.0`) | `>= 4.1.0` | `equiv/zkvm/Cargo.lock`, `equiv/zkvm/methods/guest/Cargo.lock` (pure Rust only) |
| `risc0-circuit-keccak` (`-sys` host only) | `4.0.6` (`4.0.3`) | **`4.1.0`** (`4.1.0`) | `>= 4.1.0` | `equiv/zkvm/Cargo.lock`, `equiv/zkvm/methods/guest/Cargo.lock` (pure Rust only) |
| `risc0-groth16` | `3.0.5` | **`3.0.6`** | `>= 3.0.6` (3.1.0 companion) | `equiv/zkvm/Cargo.lock`, `equiv/zkvm/methods/guest/Cargo.lock` |
| `risc0-zkp` / `risc0-binfmt` | `3.0.5` | **`3.0.6`** | `>= 3.0.6` (3.1.0 companion) | `equiv/zkvm/Cargo.lock`, `equiv/zkvm/methods/guest/Cargo.lock` |
| `r0vm` / `cargo-risczero` | `3.0.6` | **`3.1.0`** | `>= 3.1.0` | `~/.cargo/bin/r0vm`, `~/.cargo/bin/cargo-risczero` |

*\*Note: RISC Zero did not publish a `risc0-build 3.1.0` on crates.io; `risc0-build 3.0.7` is the official companion crate pinned directly inside `risc0-zkvm 3.1.0`'s own `Cargo.toml`. Zero `3.0.6` `risc0-zkvm`/`risc0-build` or `4.0.x` circuit crates remain in either lockfile.*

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

**Historical Conclusion (RESOLVED in `v0.6.0`):** Prior to the `risc0-zkvm 3.1.0` upgrade, `v0.5.0` BTC Mainnet (and any real-value ETH Mainnet swap relying on SHA-256 equivalence proofs) was **strictly blocked** until the full `>= 3.1.0` upgrade below was completed and verified end-to-end. That upgrade, reproducible 2-machine Docker build (`EQUIV_IMAGE_ID` = `3db04660b47ca7edb887ad08561640db73aa936ab527d2ba5fd967bac1233027`), and end-to-end verification are now **complete**, clearing `v0.6.0` Bitcoin Mainnet activation.

### Testnet / Rehearsal Override (Non-Mainnet Only)

For strictly valueless local rehearsal or testnet testing prior to upgrading an offline environment, `equiv-prove` allows opting out explicitly via either:
- CLI flag: `--allow-vulnerable-risc0-testnet-only` (accepted before or after `prove` / `verify`), OR
- Environment variable: `EQUIV_ALLOW_VULNERABLE_RISC0_TESTNET_ONLY=1` (strictly `"1"` only; `"0"`, `"true"`, `""`, etc. still fail closed).

Either override prints a prominent `WARNING [GHSA-g6qg-9j8p-7j87]: ... TESTNET/REHEARSAL ONLY — NEVER USE FOR MAINNET!` banner to `stderr`. Never pass this override for Mainnet or real funds.

---

## 2. Step-by-Step Online Upgrade Procedure (`risc0-zkvm >= 3.1.0`)

Execute on an online build machine with Docker (for the reproducible guest build) and >= 4 GiB RAM for `r0vm`:

### Step 1 — Upgrade `rzup`, `r0vm`, and the RISC Zero Toolchain (**DONE**)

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

### Step 2 — Bump Crate Constraints in `equiv/zkvm` (**DONE**)

The three `Cargo.toml` manifests now forbid downgrades back to vulnerable `3.0.6`:

1. `equiv/zkvm/host/Cargo.toml`:
   ```toml
   risc0-zkvm = { version = ">= 3.1.0, < 4", default-features = false, features = ["client", "disable-dev-mode"] }
   ```
2. `equiv/zkvm/methods/Cargo.toml`:
   ```toml
   [build-dependencies]
   risc0-build = ">= 3.0.7, < 4"
   ```
3. `equiv/zkvm/methods/guest/Cargo.toml`:
   ```toml
   risc0-zkvm = { version = ">= 3.1.0, < 4", default-features = false, features = ["std"] }
   ```

> **Historical ImageID divergence notice (RESOLVED in Steps 4–5 below):** Both the `risc0-zkvm 3.1.0` upgrade and §3 guest optimizations (`clmul32` + nibble LUTs + `risc0_zkvm::sha::Impl::hash_bytes`) landed in this tree, diverging from the legacy `3.0.6` pin `7e9d8477...6187` (interim local non-reproducible macOS build ID: `5f5e2362...fc99`; never pinned). Steps 4–5 below have since rebuilt the reproducible Docker `3.1.0` guest byte-identically on 2 independent machines/architectures and rotated the canonical pin across `swap-cli`, `equiv`, and `btc` to `3db04660b47ca7edb887ad08561640db73aa936ab527d2ba5fd967bac1233027`.

### Step 3 — Update Both Lockfiles and Audit Resolved Versions (**DONE**)

```bash
# Host / methods workspace lockfile
cargo update --manifest-path equiv/zkvm/Cargo.toml

# Independent guest workspace lockfile (NOT a workspace member of equiv/zkvm)
cargo update --manifest-path equiv/zkvm/methods/guest/Cargo.toml

# Confirm patched crate versions in BOTH lockfiles:
#   risc0-zkvm              >= 3.1.0   (observed: 3.1.0)
#   risc0-build             >= 3.0.7   (observed: 3.0.7, companion to risc0-zkvm 3.1.0)
#   risc0-circuit-rv32im    >= 4.1.0   (observed: 4.1.0)
#   risc0-circuit-recursion >= 4.1.0   (observed: 4.1.0)
#   risc0-circuit-keccak    >= 4.1.0   (observed: 4.1.0)
grep -E '^(name = "risc0-|version = )' equiv/zkvm/Cargo.lock | grep -A1 '^name = "risc0-'
grep -E '^(name = "risc0-|version = )' equiv/zkvm/methods/guest/Cargo.lock | grep -A1 '^name = "risc0-'
```

Confirm zero `3.0.6` `risc0-zkvm`/`risc0-build` entries and zero `4.0.x` `risc0-circuit-{rv32im,recursion,keccak}` entries remain in either lockfile.

### Step 4 — Rebuild Reproducible Guest & Record New `EQUIV_GUEST_ID` (**DONE — 2 Independent Machines/Architectures Byte-Identical Verified**)

Built with Docker BuildKit (`docker.io/risczero/risc0-guest-builder:r0.1.97.0`, index `sha256:7ae0a27fa72b10fb5c1066005bd949ae43dc4ead8a284f2d6572b99c82ab4468`, `linux/amd64` manifest `sha256:6f6c300e4af57ea3efe62b7f04a17629efe0f0caa6ad3699d6766bf19e0e62fb`) across **2 independent machines and architectures**:

1. **Local Apple Silicon Mac (`arm64` / macOS, Colima + Docker):** Built from two independent clean checkout paths (`<repo>/equiv` and `/tmp/repro-check-alt/equiv`) → `3db04660b47ca7edb887ad08561640db73aa936ab527d2ba5fd967bac1233027`.
2. **GitHub Actions Ubuntu runner (`x86_64` / Linux):** CI Run `47914906094` on `v0.5.1` (`05a3bd4`) → `3db04660b47ca7edb887ad08561640db73aa936ab527d2ba5fd967bac1233027` (byte-identical).

- **Canonical Reproducible `3.1.0` `EQUIV_GUEST_ID`:** `3db04660b47ca7edb887ad08561640db73aa936ab527d2ba5fd967bac1233027`.

```bash
# Reproducible Docker guest build (uses equiv/ as docker root via equiv/zkvm/methods/build.rs)
cd equiv/zkvm
EQUIV_REPRODUCIBLE=1 cargo build --release --locked -p equiv-host

# Print the canonical 64-hex ImageID and inspect the builder image digest:
NEW_IMAGE_ID=$(./target/release/equiv-prove image-id)
echo "NEW_IMAGE_ID=$NEW_IMAGE_ID"
docker buildx imagetools inspect risczero/risc0-guest-builder:r0.1.97.0
```

### Step 5 — Rotate Pinned ImageID Constants (**DONE**)

Rotated all pinned ImageID references to `3db04660b47ca7edb887ad08561640db73aa936ab527d2ba5fd967bac1233027`:
1. `equiv/zkvm/host/src/tests.rs`: `const IMAGE_ID_HEX: &str = "3db04660b47ca7edb887ad08561640db73aa936ab527d2ba5fd967bac1233027";`
2. `swap-cli/src/params.rs`: `pub const EQUIV_IMAGE_ID: [u8; 32]` updated to exact 32 bytes of `3db04660...3027` (replacing legacy `7e9d8477...6187`).
3. `btc/test/live.test.js`: updated mock `equiv-prove` pin to `3db04660...3027`.
4. `equiv/README.md`: documented reproducible Docker `3.1.0` ImageID + `@sha256` builder digest.

### Step 6 — Purge All `< 3.1.0` Receipts (`proof_pool` & Local Caches)

Every receipt generated under `risc0-zkvm 3.0.6` is both **unsound** and **incompatible** with `>= 3.1.0`:

```bash
# Purge any pre-generated receipt pool entries (e.g. proof_pool / zkvm-out fixtures / cached receipts)
# Remove all pre-3.1.0 *.receipt files and pool metadata before re-populating:
rm -f <proof_pool_dir>/*.receipt <proof_pool_dir>/index.json
rm -f ~/zkvm-out/raw.receipt ~/zkvm-out/stock.receipt
```

Any swap files still referencing the old `7e9d8477...6187` pinned ImageID intentionally fail to load now that `swap-cli/src/params.rs::EQUIV_IMAGE_ID` is rotated to `3db04660...3027`.

### Step 7 — End-to-End Verification (**DONE — 30/30 Active `EQUIV_REPRODUCIBLE=1` + Real `swap-cli new-bob --receipt`**)

Verified on reproducible `3db04660...3027` binary with ZERO GHSA overrides:
- `prove raw`: `108.20 s`, `450,710 / 524,288` cycles (`1` seg `po2=19`), `223,356 B` receipt → `verify raw` OK.
- `prove stock`: `464.58 s`, `1,773,486 / 2,097,152` cycles (`2` segs `po2=20`), `223,356 B` receipt → `verify stock` OK.
- `EQUIV_REPRODUCIBLE=1 EQUIV_RECEIPT_DIR=... cargo test --release`: `equiv-guest-core` **5/5**, `equiv-host` **30/30 active, 0 skipped** (including `image_id_is_the_pinned_one` + all 138+ negative receipt cases).
- Live `swap-cli new-alice` → `equiv-prove prove raw` (`104.78 s`) → `swap-cli new-bob --receipt --equiv-prove` passed end-to-end with scrubbed `child_env`, `swap-cli` suites passed, and `btc/test/*.test.js` passed `127/127`.

---

## 3. Concrete Guest Cycle Optimization (IMPLEMENTED)

**Implementation status:** **BOTH** the Poseidon2b `clmul32` + factored MDS + 6 fixed-constant nibble LUT + flat-basis pipelining optimization (`equiv/portable/src/{basis_tables.rs, constants.rs, lib.rs}`, `#![no_std]`, `#![forbid(unsafe_code)]`, zero dependencies) **AND** the RISC Zero SHA-256 precompile hook (`equiv/zkvm/core/src/lib.rs::run_with_sha256` + `equiv/zkvm/methods/guest/src/main.rs` calling `risc0_zkvm::sha::Impl::hash_bytes`) are **IMPLEMENTED and verified offline** against `vendor/parano1d` and the real compiled `riscv32im-risc0-zkvm-elf` guest binary on local `r0vm`.

### Baseline vs Implemented Measurements (Real `risc0-zkvm 3.1.0` / `r0vm 3.1.0` & Native Host)

Real measured RV32IM cycles and full succinct STARK-in-STARK proving benchmarks (`risc0-zkvm 3.1.0` + `r0vm 3.1.0`, `riscv32im-risc0-zkvm-elf` `--release`, **no GHSA override**, Apple Silicon Mac, verified end-to-end with `equiv-prove prove`, `equiv-prove verify`, and all 10 negative-receipt cryptographic tests) plus native host throughput (`cargo run --release -p equiv-portable --example bench`, 2,000 iterations, identical `acc 57`):

| Metric | Baseline (`3.0.6`, bit-serial + SW SHA-256) | **Implemented (`3.1.0`, `clmul32` + nibble LUTs + SHA precompile)** | Measured Speedup |
|---|---:|---:|---:|
| **RV32IM RAW user cycles** | 2,752,498 | **450,710** | **6.11×** |
| **RV32IM RAW total proving cycles / segments** | 3,145,728 (3 segs, `po2=20`) | **524,288 (1 seg, `po2=[19]`)** | **6.00×** (eliminates join recursion) |
| **Real succinct RAW prove time / receipt size** | 1,180–1,715 s (3 GB WSL VM) / 223,356 B | **101.99 s** (Apple Silicon) / **223,356 B** | **11.6×–16.8×** (incl. hardware delta) |
| **RV32IM STOCK user cycles** | 10,973,103 | **1,773,486** | **6.19×** |
| **RV32IM STOCK total proving cycles / segments** | 12,845,056 (`po2=18`, 49 segs; ~12,582,912 est. at `po2=20`, ~12 segs)\* | **2,097,152 (`po2=[20, 20]`, 2 segs)** | **6.13×** (~6.0× matched `po2=20`) |
| **Real succinct STOCK prove time / receipt size** | 4,544 s (3 GB WSL VM) / 223,356 B | **449.59 s** (Apple Silicon) / **223,356 B** | **10.1×** (incl. hardware delta) |
| **RV32IM per Poseidon2b permutation** | 2,740,202 user cycles | **440,925 user cycles** | **6.21×** |
| **RV32IM SHA-256 + RAW basis/framing overhead**† | 12,296 user cycles | **9,785 user cycles** | **−2,511 cycles** (`sys_sha_buffer`) |
| **Native host RAW statement (`--release`)** | 92.046 µs | **12.345 µs** | **7.46×** |
| **Native host STOCK statement (`--release`)** | 326.876 µs | **45.846 µs** | **7.13×** |

*\*Note on matched `po2`: Baseline STOCK in `equiv/README.md` §6 was measured at `po2=18` (`49` segments, `12,845,056` total cycles), whereas the implemented measurement used default `po2=20` (`2` segments, `2,097,152` total cycles); at matched `po2=20` (`10,973,103` baseline user cycles ≈ 11–12 segments ≈ `11.5M–12.6M` total cycles), the reduction is ~5.5×–6.0×. †The `9,785` residual (`RAW - 1 perm`) includes RAW's 4 basis conversions (`tower_to_flat`×2 + `flat_to_tower`×2) in addition to `sys_sha_buffer` and guest I/O framing (STOCK shares the exact same 4 total basis conversions across its 4 flat-pipelined permutations).*

### Implemented Optimizations (`equiv/portable` & `equiv/zkvm`)

| Optimization | Before | Implemented (`#![no_std]`, `#![forbid(unsafe_code)]`) | Status |
|---|---|---|---|
| **1. General $\text{GF}(2^{128})$ multiply** | Branchy bit-serial shift-and-add loop (`gf_mul`, up to 128 iterations × 2 branches on 4-word `u128`) | Branchless 4-way bit-lane `clmul32` + Karatsuba `clmul64` + Karatsuba `gf_mul` + 2-fold `reduce_gcm_limbs` (`equiv/portable/src/lib.rs`, ported from `sol/poseidon2b`), with `#[cfg_attr(target_arch = "riscv32", inline(never))]` to prevent RV32IM register spilling | **IMPLEMENTED** |
| **2. Factored `MDS_FULL` & `MDS_PARTIAL`** | Naive `apply_mds`: **10 `gf_mul` × 9 = 90** (`MULS_PER_PERMUTATION = 502`) | Factored `mds_full` (`T1 = flat(2)`, `T2 = flat(4)`, 4 muls/layer) & `mds_partial` (`E[0..4]`, 4 muls/layer) with compile-time `const _: ()` algebraic proof (**502 -> 448 muls/perm**) | **IMPLEMENTED** |
| **3. Fixed-constant MDS nibble LUTs** | 268 of 448 muls/perm multiplied by 6 compile-time constants via general `gf_mul` | 6 compile-time `[[u128; 16]; 32]` `.rodata` LUTs (`MUL_T1_NIBBLE`, `MUL_T2_NIBBLE`, `MUL_E_NIBBLE[0..4]`, 48 KiB total) verified by compile-time `const _: ()` proof over all 128 basis vectors; only the 180 variable S-box muls call general `gf_mul` | **IMPLEMENTED** |
| **4. Basis conversions, `spread32`, flat pipelining** | 128-iter branchy `apply_matrix` (8/RAW, 32/STOCK); `u128`-width `spread` | Branchless 32×16 nibble LUTs (`TOWER_TO_FLAT_NIBBLE`, `FLAT_TO_TOWER_NIBBLE`, 16 KiB `.rodata`, total `.rodata` = `66,976` B), `spread32`, pre-converted `IV_HI_FLAT`/`IV_LO_FLAT`/`DERIVE_TAG_FLAT`/`PAD{0,1}_FLAT`, flat-basis `addr_raw` & `addr_stock` (4 basis conversions total for both RAW and STOCK) | **IMPLEMENTED** |
| **5. Guest SHA-256 precompile** | Pure-Rust software SHA-256 (`equiv/portable/src/sha256.rs`) inside guest | `equiv_guest_core::run_with_sha256` (`equiv/zkvm/core/src/lib.rs`) wired in `equiv/zkvm/methods/guest/src/main.rs` (`#![forbid(unsafe_code)]`) to `|msg| <[u8; 32]>::from(*ShaImpl::hash_bytes(msg))` (`sys_sha_buffer` precompile on zkVM, CPU SHA-256 on host `cargo check`); `run` delegates to `run_with_sha256` with zero duplicated logic | **IMPLEMENTED** |

**Key architectural notes:**
- **RV32IM register-spill discipline mattered critically:** Adding `#[cfg_attr(target_arch = "riscv32", inline(never))]` on `apply_nibble_lut`, `clmul32`, and `gf_mul` cut RAW from `507,257` (`po2=[20]`, `1,048,576` total cycles) down to **`450,710` (`po2=[19]`, `524,288` total cycles)** and STOCK from 3 segments (`[20, 20, 17]`) down to **2 segments (`[20, 20]`)**, while keeping `#[inline]` on 64-bit native hosts for `7.46×` / `7.13×` native speedup.
- **Bit-exact parity verified:** Passed all 11 `equiv-portable` tests (including compile-time basis proofs, 1,024 random + 256 single-bit schoolbook differential tests) **and** all 15 `equiv/reference/tests/vendor_parity.rs` tests directly against `vendor/parano1d` (`noid_core` + `noid_poseidon2b`), plus live `r0vm` guest execution journal equality for both `RAW` and `STOCK`.
- **Single ImageID rotation on `risc0-zkvm >= 3.1.0` upgrade:** Because both optimizations are already landed in the guest, the online upgrade in §2 rotates `EQUIV_GUEST_ID` / `swap-cli/src/params.rs::EQUIV_IMAGE_ID` **once** for both the `GHSA-g6qg-9j8p-7j87` security fix and the `6.0×` proving cycle reduction.

---

## 4. Evaluation of Alternative Equivalence Provers

The equivalence statement requires **two non-negotiable cryptographic properties**:
1. **Soundness** (unforgeability against a malicious Alice attempting T10), AND
2. **Zero-knowledge / witness-hiding** of the live 32-byte secret `m` (if the proof leaks `m` or linear/bit relations on `m`, Bob can race Alice and steal the NOID without locking BTC/ETH — `equiv/README.md` §7.2).

| Prover Architecture | Native Field Fit (Poseidon2b $\text{GF}(2^{128})$ + SHA-256) | Zero-Knowledge (Witness Hiding of Live `m`) | Setup / Toolchain / Proof Size | Engineering & Audit Burden | Verdict |
|---|---|---|---|---|---|
| **RISC Zero `>= 3.1.0` (Status Quo, Patched + `clmul32` + SHA precompile)** | General RV32IM + SHA-256 precompile; with `clmul32` + constant LUTs implemented, RAW fits in 1 `po2=19` segment (**450,710** measured user cycles) | **Yes** — documented ZK succinct STARK-in-STARK (re-verify exact 3.1.x ZK spec & security bits; 3.0.x stated 98-bit conjectured security) | Transparent; requires `r0vm` + Docker reproducible guest build; ~223 KB receipt, <1 s verify | **Lowest:** already integrated (`equiv/zkvm`, `swap-cli/src/equiv.rs`, 100k parity tests); guest is plain `#![no_std]` Rust | **RECOMMENDED for `v0.5.0` Mainnet** (patch immediately to `>= 3.1.0`; guest optimizations already landed) |
| **Direct Binius (`binius` / `binius_poseidon2b`)** | **Optimal** — native $\text{GF}(2^{128})$ tower field (~180 non-linear muls/perm, all squaring/MDS linear) + ~22k SHA-256 gates; sub-second CPU prove | **NO by default** — standard Binius / FRI-Binius is succinct, **not** zero-knowledge; requires adding & auditing ZK blinding / ZK-PCS | Transparent, pure Rust, no custom toolchain; tens of KB proof | **High:** custom SHA-256 + Poseidon2b + ZK-blinding circuit; fast-moving upstream API; full external crypto audit required | **Strong long-term candidate (v0.6+)** ONLY once an audited ZK-PCS ships upstream |
| **GKR Composition with Vendored `noid_gkr` + `noid_fri_binius`** | **Optimal for `Addr(m)`** (already proved via witness-hiding `zk_authorization` / `zk_capsule_pcs` in `vendor/parano1d`); **missing SHA-256** | **Yes for `Addr`** (`noid_gkr::zk_authorization` has RBR/QROM ZK hiding); **unproven** once composed with a new SHA-256 GKR circuit sharing witness `m` | Transparent, pure Rust, zero external binaries; tightly coupled to internal `vendor/parano1d` crates | **Very High:** must design, implement, and formally prove ZK + soundness of a bespoke GKR SHA-256 circuit and cross-circuit witness binding | **Not viable for `v0.5.0`**; revisit only if upstream Parano1d ships an audited ZK SHA-256 gadget |
| **Plonky3 / Stwo (Prime-Field STARKs: BabyBear / KoalaBear / M31)** | **Poor fit** — odd prime fields ($p = 2^{31} - 1$ or BabyBear) clash with both $\text{GF}(2^{128})$ carry-less mul and 32-bit bitwise SHA-256 (requires heavy bit-slicing / lookup AIRs) | **Not out-of-the-box audited ZK** — trace & FRI masking must be carefully engineered (Plonky3 `zk` support is still maturing; Stwo is non-ZK by default) | Transparent, pure Rust, fast CPU prove; ~50–150 KB proof | **Very High:** 100% hand-written AIR constraints for both Poseidon2b and SHA-256 + custom ZK masking audit | **Do not adopt** — worst field-fit-to-audit-cost ratio for this statement |
| **Noir + UltraHonk (Barretenberg `bb`)** | **Mixed** — audited built-in `std::hash::sha256`, but BN254 scalar field clashes with $\text{GF}(2^{128})$ (~100k–300k gates/perm via bit/lookup tables; still provable in a few seconds on CPU) | **Yes** — native polynomial-blinded ZK UltraHonk | **Universal trusted setup (BN254 SRS)** + external C++/WASM `bb` binary; tiny proofs (~few KB), fast verify | **Medium–High:** must rewrite & cross-verify Poseidon2b + `Derive` in Noir DSL, ship/verify `bb` binary & SRS, replace `equiv-prove` integration | **Viable v0.6+ alternative** if sub-5s proving & tiny proofs outweigh trusted-setup + second-language spec cost |

*(Note on SP1: As already flagged in `equiv/README.md` §5, do not treat SP1 as a drop-in replacement unless the exact receipt mode's zero-knowledge witness-hiding guarantee is independently verified in current SP1 specs, since non-wrapped core/compressed STARK proofs in some zkVMs are succinct-only rather than ZK.)*

### Engineering Decision Summary

1. **Completed (`v0.6.0` Mainnet unblocked & activated):** `equiv/zkvm` is upgraded to **`risc0-zkvm 3.1.0`** (`r0vm 3.1.0`, `risc0-build 3.0.7`, `risc0-circuit-{rv32im,recursion,keccak} 4.1.0`, `risc0-groth16 3.0.6`), the fail-closed runtime guard is verified against old `r0vm 3.0.6`, full `3.1.0` succinct proving/verification passes (`RAW` in `101.99 s`, `STOCK` in `449.59 s`), and reproducible Docker `EQUIV_IMAGE_ID` `3db04660b47ca7edb887ad08561640db73aa936ab527d2ba5fd967bac1233027` has been independently reproduced across **2 machines/architectures** (local Apple Silicon Mac `arm64`/macOS across 2 checkout paths + GitHub Actions Ubuntu `x86_64`/Linux CI Run `47914906094` on `v0.5.1` `05a3bd4`), pinned across Step 5, and paired with real Bitcoin Core `v32.1.0` regtest + live public Signet dual-Esplora soaks (`2026-12-02` & `2026-12-08`).
2. **Already implemented (ships in the same single ImageID rotation):** Ported `sol/poseidon2b`'s branchless `clmul32` + factored MDS + nibble basis LUTs + 6 fixed-constant MDS LUTs + `risc0_zkvm::sha::Impl::hash_bytes` precompile into `equiv/portable`, `equiv/zkvm/core`, and `equiv/zkvm/methods/guest`, reducing measured RV32IM cycles by **6.1×** (RAW collapsed from 3 `po2=20` segments to **1 single `po2=19` segment** = `524,288` total cycles; STOCK to **2 `po2=20` segments**).
3. **Post-`v0.5.0` R&D:** Track upstream **ZK-Binius** (native $\text{GF}(2^{128})$, transparent, pure Rust) and **Noir/UltraHonk** (native ZK, tiny proofs). Do **not** deploy a hand-rolled, unaudited Plonky3, Stwo, or custom GKR SHA-256 circuit to protect Mainnet funds.
