//! `sol-poseidon2b`: Zero-dependency, `#![no_std]`, `#![forbid(unsafe_code)]` Parano1d
//! Poseidon2b / `ADDRFIX_` implementation optimized for Solana sBPF on-chain execution.
//!
//! # Architecture (Solana sBPF 64-bit RISC, no `clmul`, no `mulhu`, 4 KiB stack frames)
//!
//! - **Carry-less 32x32 -> 64 (`clmul32`, `#[inline(never)]`)**: 4-way spaced bit-lane masked `u64`
//!   integer multiplications (`mul64`, 1 CU each on sBPF). Each operand is partitioned into four
//!   8-bit slices at residue classes `0, 1, 2, 3 (mod 4)`. Every partial product `a_i * b_j`
//!   has maximum column sum `8 < 16 = 2^4` (strictly zero inter-lane carries) and maximum
//!   magnitude `(0x8888_8888)^2 < 2^63` (zero 64-bit overflow). Completely branchless. Returns
//!   `u64` in `r0` (zero `sret`), preventing register-spill explosion inside `clmul64`/`gf_mul`.
//! - **Carry-less 64x64 -> 128 (`clmul64`)**: 1-level Karatsuba over 32-bit limbs
//!   (`3 * clmul32` = 48 `mul64` instructions; ~240 estimated 2-address sBPF CUs, branchless).
//! - **GF(2^128) multiply (`gf_mul`, `#[inline(never)]`)**: 1-level Karatsuba over 64-bit limbs
//!   (`3 * clmul64` = 144 `mul64` instructions) + 2-fold 64-bit-limb reduction modulo
//!   `x^128 + x^7 + x^2 + x + 1` (~789 estimated 2-address sBPF CUs, branchless).
//! - **GF(2^128) square (`gf_sqr`)**: 4x 32->64-bit `spread32` + simplified 2-fold reduction
//!   (~145 estimated 2-address sBPF CUs, branchless).
//! - **Basis conversions (`tower_to_flat` / `flat_to_tower`)**: compile-time nibble-sliced
//!   `static` LUTs in `.rodata` (`2 * 8 KiB = 16 KiB`), branchless, zero stack tables
//!   (~340 estimated 2-address sBPF CUs each).
//! - **Factored MDS layers (`mds_full` / `mds_partial`, `#[inline(never)]`)**: identical algebraic
//!   factoring to `eth/scripts/poseidon/gen.js` (4 `gf_mul` per `mds_full`, 4 `gf_mul` per
//!   `mds_partial`, reducing total multiplications per permutation from 502 to 448).
//! - **4 KiB sBPF stack-frame discipline**: `clmul32`, `gf_mul`, `mds_full`, `mds_partial`,
//!   `permute_flat`, and `addr_raw` are marked `#[inline(never)]` so LLVM cannot fuse the call
//!   chain into a single oversized stack frame. All CU and stack figures in [`SbpfCostReport`]
//!   are conservative structural estimates until measured on an actual `cargo build-sbf` ELF.

#![no_std]
#![forbid(unsafe_code)]

pub mod basis_tables;
pub mod constants;

use core::fmt;

use basis_tables::{
    BASIS_TABLES_RODATA_BYTES, FLAT_TO_TOWER_NIBBLE, TOWER_TO_FLAT_NIBBLE,
};
use constants::{
    DERIVE_TAG_FLAT, E, IV_HI_FLAT, IV_LO_FLAT, PAD0_FLAT, PAD1_FLAT, RC_FULL_POST, RC_FULL_PRE,
    RC_PARTIAL, ROUND_CONSTANTS_RODATA_BYTES, T1, T2,
};
pub use constants::{F_ROUNDS, HALF_F_ROUNDS, N_ROUNDS, P_ROUNDS, STATE_SIZE};

// ------------------------------------------------------------------ basis change (nibble LUTs in .rodata)

/// Apply a precomputed 32-nibble `[[u128; 16]; 32]` GF(2) linear map from `.rodata`.
/// Branchless (fixed 16-iteration loop; `& 0xf` eliminates bounds checks) and zero stack table.
#[inline]
fn apply_nibble_lut(table: &[[u128; 16]; 32], v: u128) -> u128 {
    let mut lo = v as u64;
    let mut hi = (v >> 64) as u64;
    let mut acc = 0u128;
    let mut i = 0;
    while i < 16 {
        acc ^= table[i][(lo & 0xf) as usize];
        acc ^= table[i + 16][(hi & 0xf) as usize];
        lo >>= 4;
        hi >>= 4;
        i += 1;
    }
    acc
}

/// Convert a GF(2^128) element from Parano1d's tower basis to the flat (GCM polynomial) basis.
#[inline]
pub fn tower_to_flat(v: u128) -> u128 {
    apply_nibble_lut(&TOWER_TO_FLAT_NIBBLE, v)
}

/// Convert a GF(2^128) element from the flat (GCM polynomial) basis back to Parano1d's tower basis.
#[inline]
pub fn flat_to_tower(v: u128) -> u128 {
    apply_nibble_lut(&FLAT_TO_TOWER_NIBBLE, v)
}

// ------------------------------------------------------------------ GF(2)[x] carry-less multiply & GF(2^128)

/// Branchless, constant-time 32x32 -> 64-bit carry-less multiplication in GF(2)[x].
///
/// Uses 4-way spaced bit lanes (`mod 4`) with 16 native 64-bit integer multiplications:
///   - Each slice `a_i` has at most 8 set bits separated by 4 bits.
///   - In `a_i * b_j = 2^(i+j) * sum_{k=0}^{14} C_k * 16^k`, every base-16 digit satisfies
///     `0 <= C_k <= 8 < 16`, so **zero carries** ever propagate between polynomial terms.
///   - Maximum product is `(0x8888_8888)^2 = 0x48D1_59E2_1D95_0C84 < 2^63 < 2^64`.
///   - Marked `#[inline(never)]` so LLVM keeps `clmul64`/`gf_mul` stack frames tiny on sBPF:
///     returns `u64` directly in `r0` (zero `sret`, 2 CU call/exit cost), eliminating register
///     spill explosion across 10 GP registers (`r0..r9`).
///   - Estimated 2-address sBPF cost: ~72 CUs (47 core ALU + ~18 destructive 2-addr `mov64` +
///     ~7 stack-spill/call-exit overhead; unmeasured until `cargo build-sbf` / `mollusk`).
#[inline(never)]
pub const fn clmul32(a: u32, b: u32) -> u64 {
    let a = a as u64;
    let b = b as u64;

    let a0 = a & 0x1111_1111;
    let a1 = a & 0x2222_2222;
    let a2 = a & 0x4444_4444;
    let a3 = a & 0x8888_8888;

    let b0 = b & 0x1111_1111;
    let b1 = b & 0x2222_2222;
    let b2 = b & 0x4444_4444;
    let b3 = b & 0x8888_8888;

    let t0 = a0.wrapping_mul(b0)
        ^ a1.wrapping_mul(b3)
        ^ a2.wrapping_mul(b2)
        ^ a3.wrapping_mul(b1);
    let t1 = a0.wrapping_mul(b1)
        ^ a1.wrapping_mul(b0)
        ^ a2.wrapping_mul(b3)
        ^ a3.wrapping_mul(b2);
    let t2 = a0.wrapping_mul(b2)
        ^ a1.wrapping_mul(b1)
        ^ a2.wrapping_mul(b0)
        ^ a3.wrapping_mul(b3);
    let t3 = a0.wrapping_mul(b3)
        ^ a1.wrapping_mul(b2)
        ^ a2.wrapping_mul(b1)
        ^ a3.wrapping_mul(b0);

    (t0 & 0x1111_1111_1111_1111)
        | (t1 & 0x2222_2222_2222_2222)
        | (t2 & 0x4444_4444_4444_4444)
        | (t3 & 0x8888_8888_8888_8888)
}

/// Branchless, constant-time 64x64 -> 128-bit carry-less multiplication in GF(2)[x]
/// using 1-level Karatsuba over 32-bit limbs (3x `clmul32`, 48 `mul64`, ~240 estimated 2-addr sBPF CUs).
#[inline]
pub const fn clmul64(a: u64, b: u64) -> u128 {
    let a_lo = a as u32;
    let a_hi = (a >> 32) as u32;
    let b_lo = b as u32;
    let b_hi = (b >> 32) as u32;

    let lo = clmul32(a_lo, b_lo);
    let hi = clmul32(a_hi, b_hi);
    let mid = clmul32(a_lo ^ a_hi, b_lo ^ b_hi) ^ lo ^ hi;

    let r_lo = lo ^ (mid << 32);
    let r_hi = hi ^ (mid >> 32);
    (r_lo as u128) | ((r_hi as u128) << 64)
}

/// 2-fold reduction of a 256-bit polynomial `p0 + p1*x^64 + p2*x^128 + p3*x^192`
/// modulo `x^128 + x^7 + x^2 + x + 1` using purely 64-bit ALU operations (~45 estimated 2-addr sBPF CUs).
#[inline]
const fn reduce_gcm_limbs(p0: u64, p1: u64, p2: u64, p3: u64) -> u128 {
    // Fold 1: hi * x^128 == hi * (1 + x + x^2 + x^7) mod P(x)
    let t_lo = p2 ^ (p2 << 1) ^ (p2 << 2) ^ (p2 << 7);
    let c2 = (p2 >> 63) ^ (p2 >> 62) ^ (p2 >> 57);
    let t_hi = p3 ^ (p3 << 1) ^ (p3 << 2) ^ (p3 << 7) ^ c2;
    // Overflow out of bit 128 has degree <= 6, so fold 2 fits entirely in bits 0..13 of r_lo.
    let o = (p3 >> 63) ^ (p3 >> 62) ^ (p3 >> 57);
    let f2 = o ^ (o << 1) ^ (o << 2) ^ (o << 7);
    let r_lo = p0 ^ t_lo ^ f2;
    let r_hi = p1 ^ t_hi;
    (r_lo as u128) | ((r_hi as u128) << 64)
}

/// Branchless, constant-time multiplication in `GF(2)[x] / (x^128 + x^7 + x^2 + x + 1)`
/// (flat / GCM polynomial basis, bit `i` = coefficient of `x^i`).
///
/// Uses Karatsuba (`3 * clmul64`) + 2-fold 64-bit-limb reduction (~789 estimated 2-addr sBPF CUs).
/// Marked `#[inline(never)]` to isolate its stack frame from `sbox_x7`/`mds_full`/`mds_partial`.
#[inline(never)]
pub const fn gf_mul(a: u128, b: u128) -> u128 {
    let a_lo = a as u64;
    let a_hi = (a >> 64) as u64;
    let b_lo = b as u64;
    let b_hi = (b >> 64) as u64;

    let lo = clmul64(a_lo, b_lo);
    let hi = clmul64(a_hi, b_hi);
    let mid = clmul64(a_lo ^ a_hi, b_lo ^ b_hi) ^ lo ^ hi;

    let p0 = lo as u64;
    let p1 = ((lo >> 64) as u64) ^ (mid as u64);
    let p2 = (hi as u64) ^ ((mid >> 64) as u64);
    let p3 = (hi >> 64) as u64;

    reduce_gcm_limbs(p0, p1, p2, p3)
}

/// Spread 32 bits into the even bit positions of a `u64` (~25 estimated 2-addr sBPF CUs).
#[inline]
const fn spread32(v: u32) -> u64 {
    let mut x = v as u64;
    x = (x | (x << 16)) & 0x0000_FFFF_0000_FFFF;
    x = (x | (x << 8)) & 0x00FF_00FF_00FF_00FF;
    x = (x | (x << 4)) & 0x0F0F_0F0F_0F0F_0F0F;
    x = (x | (x << 2)) & 0x3333_3333_3333_3333;
    x = (x | (x << 1)) & 0x5555_5555_5555_5555;
    x
}

/// Branchless, constant-time squaring in `GF(2)[x] / (x^128 + x^7 + x^2 + x + 1)`.
///
/// Squaring is GF(2)-linear: `(sum a_i x^i)^2 = sum a_i x^(2i)`.
/// Uses 4x `spread32` + 2-fold 64-bit-limb reduction (~145 estimated 2-addr sBPF CUs).
#[inline]
pub const fn gf_sqr(a: u128) -> u128 {
    let p0 = spread32(a as u32);
    let p1 = spread32((a >> 32) as u32);
    let p2 = spread32((a >> 64) as u32);
    let p3 = spread32((a >> 96) as u32);
    // Every odd bit of p2 and p3 is 0, so (p2 >> 63) == 0 and (p3 >> 63) == 0.
    let t_lo = p2 ^ (p2 << 1) ^ (p2 << 2) ^ (p2 << 7);
    let c2 = (p2 >> 62) ^ (p2 >> 57);
    let t_hi = p3 ^ (p3 << 1) ^ (p3 << 2) ^ (p3 << 7) ^ c2;
    let o = (p3 >> 62) ^ (p3 >> 57);
    let f2 = o ^ (o << 1) ^ (o << 2) ^ (o << 7);
    let r_lo = p0 ^ t_lo ^ f2;
    let r_hi = p1 ^ t_hi;
    (r_lo as u128) | ((r_hi as u128) << 64)
}

/// Poseidon2b S-box `x^7 = (x * x^2) * x^4` (2 `gf_sqr` + 2 `gf_mul`).
#[inline]
const fn sbox_x7(x: u128) -> u128 {
    let x2 = gf_sqr(x);
    let x4 = gf_sqr(x2);
    let x3 = gf_mul(x, x2);
    gf_mul(x3, x4)
}

// ------------------------------------------------------------------ factored MDS linear layers

/// Factored `MDS_FULL` in the flat basis (4 `gf_mul` instead of 10 naive),
/// matching `eth/scripts/poseidon/gen.js` (`T1 = flat(2)`, `T2 = flat(4)`):
///   `out0 = sum ^ T2*(a^b) ^ T1*(b^d)`
///   `out1 = T2*(a^b) ^ T1*b ^ c ^ d`
///   `out2 = sum ^ T1*(b^d) ^ T2*(c^d)`
///   `out3 = a ^ b ^ T2*(c^d) ^ T1*d`
#[inline(never)]
pub fn mds_full(s: &mut [u128; STATE_SIZE]) {
    let [a, b, c, d] = *s;
    let ab = a ^ b;
    let cd = c ^ d;
    let sum = ab ^ cd;
    let u = gf_mul(ab, T2);
    let v = gf_mul(cd, T2);
    let p = gf_mul(b, T1);
    let q = gf_mul(d, T1);
    let spq = sum ^ p ^ q;
    s[0] = spq ^ u;
    s[1] = u ^ p ^ cd;
    s[2] = spq ^ v;
    s[3] = ab ^ v ^ q;
}

/// Factored `MDS_PARTIAL` in the flat basis (4 `gf_mul`),
/// matching `eth/scripts/poseidon/gen.js` (`E[i] = flat(d_i) ^ 1`):
///   `out_i = sum ^ E[i] * in_i`
#[inline(never)]
pub fn mds_partial(s: &mut [u128; STATE_SIZE]) {
    let [a, b, c, d] = *s;
    let sum = a ^ b ^ c ^ d;
    s[0] = sum ^ gf_mul(a, E[0]);
    s[1] = sum ^ gf_mul(b, E[1]);
    s[2] = sum ^ gf_mul(c, E[2]);
    s[3] = sum ^ gf_mul(d, E[3]);
}

// ------------------------------------------------------------------ permutation & sponge functions

/// Poseidon2b permutation on a flat-basis 4-lane state (initial MDS + 4 full + 58 partial + 4 full rounds).
#[inline(never)]
pub fn permute_flat(s: &mut [u128; STATE_SIZE]) {
    mds_full(s);

    for rc in &RC_FULL_PRE {
        s[0] = sbox_x7(s[0] ^ rc[0]);
        s[1] = sbox_x7(s[1] ^ rc[1]);
        s[2] = sbox_x7(s[2] ^ rc[2]);
        s[3] = sbox_x7(s[3] ^ rc[3]);
        mds_full(s);
    }

    for &rc0 in &RC_PARTIAL {
        s[0] = sbox_x7(s[0] ^ rc0);
        mds_partial(s);
    }

    for rc in &RC_FULL_POST {
        s[0] = sbox_x7(s[0] ^ rc[0]);
        s[1] = sbox_x7(s[1] ^ rc[1]);
        s[2] = sbox_x7(s[2] ^ rc[2]);
        s[3] = sbox_x7(s[3] ^ rc[3]);
        mds_full(s);
    }
}

/// Poseidon2b permutation on a tower-basis 4-lane state (`vendor permute_mut` / `equiv_portable::permute`).
pub fn permute(state: &mut [u128; STATE_SIZE]) {
    let mut f = [
        tower_to_flat(state[0]),
        tower_to_flat(state[1]),
        tower_to_flat(state[2]),
        tower_to_flat(state[3]),
    ];
    permute_flat(&mut f);
    state[0] = flat_to_tower(f[0]);
    state[1] = flat_to_tower(f[1]);
    state[2] = flat_to_tower(f[2]);
    state[3] = flat_to_tower(f[3]);
}

#[inline]
fn limbs(b: &[u8; 32]) -> (u128, u128) {
    let mut lo = [0u8; 16];
    let mut hi = [0u8; 16];
    lo.copy_from_slice(&b[..16]);
    hi.copy_from_slice(&b[16..]);
    (u128::from_le_bytes(lo), u128::from_le_bytes(hi))
}

#[inline]
fn unlimbs(lo: u128, hi: u128) -> [u8; 32] {
    let mut out = [0u8; 32];
    out[..16].copy_from_slice(&lo.to_le_bytes());
    out[16..].copy_from_slice(&hi.to_le_bytes());
    out
}

/// Compute Parano1d's `Addr(secret)` for a raw 32-byte secret (the RAW atomic-swap variant).
///
/// Capacity lanes `[ADDRFIX_ << 64, ADDRFIX_]` are pre-converted to the flat basis at compile
/// time (`IV_HI_FLAT`, `IV_LO_FLAT`), and only output lanes 0 and 1 are converted back to tower
/// basis, saving 4 of 8 basis conversions per call.
#[inline(never)]
pub fn addr_raw(secret: &[u8; 32]) -> [u8; 32] {
    let (lo, hi) = limbs(secret);
    let mut st = [tower_to_flat(lo), tower_to_flat(hi), IV_HI_FLAT, IV_LO_FLAT];
    permute_flat(&mut st);
    unlimbs(flat_to_tower(st[0]), flat_to_tower(st[1]))
}

#[inline]
fn derive_flat(master: &[u8; 32], index: u32) -> (u128, u128) {
    let (lo, hi) = limbs(master);
    let mut st = [tower_to_flat(lo), tower_to_flat(hi), 0, 0];
    permute_flat(&mut st);
    // XOR commutes with the GF(2)-linear basis conversion.
    st[0] ^= tower_to_flat(index as u128);
    st[1] ^= DERIVE_TAG_FLAT;
    permute_flat(&mut st);
    st[0] ^= PAD0_FLAT;
    st[1] ^= PAD1_FLAT;
    permute_flat(&mut st);
    (st[0], st[1])
}

/// `Derive(master, index)`: spend secret `index` of a Parano1d stock-wallet master secret
/// (3 permutations, staying in flat basis between permutations).
pub fn derive(master: &[u8; 32], index: u32) -> [u8; 32] {
    let (l0, l1) = derive_flat(master, index);
    unlimbs(flat_to_tower(l0), flat_to_tower(l1))
}

/// `Addr(Derive(master, 0))`: the STOCK variant address (4 permutations, no intermediate
/// basis conversions).
pub fn addr_stock(master: &[u8; 32]) -> [u8; 32] {
    let (l0, l1) = derive_flat(master, 0);
    let mut st = [l0, l1, IV_HI_FLAT, IV_LO_FLAT];
    permute_flat(&mut st);
    unlimbs(flat_to_tower(st[0]), flat_to_tower(st[1]))
}

// ------------------------------------------------------------------ Solana sBPF cost model

/// Recommended Solana `ComputeBudgetInstruction::set_compute_unit_limit` for a full HTLC
/// `Claim` transaction (Poseidon2b `addr_raw` + account/PDA checks + SPL/native payout CPI).
///
/// Conservative until measured on an actual `cargo build-sbf` ELF via `mollusk` /
/// `solana-program-test`.
pub const RECOMMENDED_CLAIM_COMPUTE_UNITS: u32 = 700_000;

/// Minimum remaining compute units enforced fail-fast by `sol-htlc` `Claim` immediately before
/// invoking `sol_poseidon2b::addr_raw`.
///
/// Conservative until measured on an actual `cargo build-sbf` ELF via `mollusk` /
/// `solana-program-test`.
pub const MIN_CLAIM_COMPUTE_UNITS: u32 = 600_000;

/// Operation counts, honest 2-address sBPF instruction (CU) estimates, `.rodata` footprint,
/// and structural/host-observed stack-frame estimates for `sol_poseidon2b::addr_raw`.
///
/// **Important**: CU and stack-frame numbers below are **ESTIMATED (unmeasured until
/// `cargo build-sbf` / `mollusk`)** — they model Solana sBPF's destructive 2-address ISA
/// (`mov64` operand preservation), 10 general-purpose registers (`r0..r9`), `u128` `sret`
/// memory traffic, and `#[inline(never)]` BPF call/exit overhead, NOT verified sBPF ELF
/// measurements.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SbpfCostReport {
    /// Total S-boxes per permutation (`F_ROUNDS * STATE_SIZE + P_ROUNDS = 90`).
    pub sbox_count: u32,
    /// `gf_mul` calls inside S-boxes (`90 * 2 = 180`).
    pub gf_mul_sbox: u32,
    /// `gf_mul` calls inside factored `mds_full` (`(1 + 8) * 4 = 36`).
    pub gf_mul_mds_full: u32,
    /// `gf_mul` calls inside factored `mds_partial` (`58 * 4 = 232`).
    pub gf_mul_mds_partial: u32,
    /// Total `gf_mul` calls per permutation (`180 + 36 + 232 = 448`).
    pub gf_mul_total: u32,
    /// Total `gf_sqr` calls per permutation (`90 * 2 = 180`).
    pub gf_sqr_total: u32,
    /// `tower_to_flat` calls in `addr_raw` (2; capacity IV lanes are compile-time flat constants).
    pub tower_to_flat_calls: u32,
    /// `flat_to_tower` calls in `addr_raw` (2; only output lanes 0 and 1 are squeezed).
    pub flat_to_tower_calls: u32,
    /// Total 4-bit nibble LUT lookups in `addr_raw` (`(2 + 2) * 32 = 128`).
    pub basis_table_lookups: u32,

    /// Estimated 2-address sBPF CUs for one `clmul32`:
    /// 47 core ALU + ~18 destructive 2-addr `mov64` copies + ~7 stack-spill/call-exit overhead.
    pub cus_per_clmul32: u32,
    /// Estimated 2-address sBPF CUs for one `clmul64` (`3 * clmul32 + 24`, incl. `u128` `sret`
    /// traffic and Karatsuba split/recombine).
    pub cus_per_clmul64: u32,
    /// Estimated 2-address sBPF CUs for 2-fold 64-bit-limb reduction mod `x^128 + x^7 + x^2 + x + 1`
    /// (destructive 2-addr shifts on `p2`/`p3`).
    pub cus_per_gf_mul_reduce: u32,
    /// Estimated 2-address sBPF CUs for one `gf_mul`
    /// (`3 * clmul64 + 24 + cus_per_gf_mul_reduce`, incl. `u128` `sret` and call/exit).
    pub cus_per_gf_mul: u32,
    /// Estimated 2-address sBPF CUs for one `gf_sqr` (`4 * 25` 2-addr `spread32` + `45` reduce/split).
    pub cus_per_gf_sqr: u32,
    /// Estimated 2-address sBPF CUs for one nibble-LUT basis conversion (rolled loop + 2-addr overhead).
    pub cus_per_basis_conv: u32,

    /// Total 2-address baseline CUs spent in `gf_mul` (`gf_mul_total * cus_per_gf_mul`).
    pub cus_gf_mul_total: u32,
    /// Total 2-address baseline CUs spent in `gf_sqr` (`gf_sqr_total * cus_per_gf_sqr`).
    pub cus_gf_sqr_total: u32,
    /// Total 2-address baseline CUs spent in basis conversions (`4 * cus_per_basis_conv`).
    pub cus_basis_total: u32,
    /// 2-address baseline CUs spent in MDS XORs, round-constant loads/XORs, limb packing,
    /// round loops, and `#[inline(never)]` MDS call/exit overhead.
    pub cus_linear_and_rc: u32,
    /// Sum of 2-address sBPF baseline CUs for `addr_raw` before register-spill/LLVM-variance margin.
    pub cus_addr_raw_ideal: u32,
    /// Conservative 15% margin for 10-register sBPF spills and LLVM codegen variance.
    pub cus_call_and_spill_margin: u32,
    /// Total estimated Solana sBPF Compute Units for one `addr_raw` call (2-addr baseline + 15% margin;
    /// unmeasured until `cargo build-sbf` / `mollusk`).
    pub cus_addr_raw_estimated: u32,
    /// Solana default per-transaction CU budget (without `ComputeBudgetInstruction`).
    pub solana_default_tx_cu_limit: u32,
    /// Solana maximum per-transaction CU budget (`ComputeBudgetInstruction::set_compute_unit_limit`).
    pub solana_max_tx_cu_limit: u32,

    /// `.rodata` bytes for `TOWER_TO_FLAT_NIBBLE` + `FLAT_TO_TOWER_NIBBLE` (`2 * 8,192 = 16,384` B).
    pub rodata_basis_tables_bytes: usize,
    /// `.rodata` bytes for compact `RC_FULL_PRE` + `RC_PARTIAL` + `RC_FULL_POST` (`90 * 16 = 1,440` B).
    pub rodata_round_constants_bytes: usize,
    /// Total `.rodata` table bytes (`17,824` B = 17.41 KiB).
    pub rodata_total_bytes: usize,
    /// Host-observed / structural estimate for any single function's stack frame (bytes).
    /// NOT a guaranteed sBPF frame size — must be verified on the compiled `cargo build-sbf` ELF.
    pub stack_frame_max_bytes: usize,
    /// Host-observed / structural estimate for cumulative call-stack depth across `addr_raw` (bytes).
    /// NOT a guaranteed sBPF measurement — pending `cargo build-sbf` ELF verification.
    pub stack_total_depth_bytes: usize,
    /// Solana sBPF hard per-frame stack limit (`4,096` bytes).
    pub solana_sbpf_stack_frame_limit: usize,
}

/// Compute the deterministic, conservative 2-address Solana sBPF Compute Unit, `.rodata`,
/// and structural stack-frame cost estimate for `sol_poseidon2b::addr_raw`.
///
/// All CU and stack numbers are **ESTIMATED (unmeasured until `cargo build-sbf` / `mollusk`)**.
pub const fn estimate_sbpf_cus() -> SbpfCostReport {
    let sbox_count = (F_ROUNDS * STATE_SIZE + P_ROUNDS) as u32; // 90
    let gf_mul_sbox = sbox_count * 2; // 180
    let gf_mul_mds_full = ((1 + F_ROUNDS) * 4) as u32; // 36
    let gf_mul_mds_partial = (P_ROUNDS * 4) as u32; // 232
    let gf_mul_total = gf_mul_sbox + gf_mul_mds_full + gf_mul_mds_partial; // 448
    let gf_sqr_total = sbox_count * 2; // 180

    let tower_to_flat_calls = 2;
    let flat_to_tower_calls = 2;
    let basis_table_lookups = (tower_to_flat_calls + flat_to_tower_calls) * 32; // 128

    // Honest 2-address sBPF per-primitive estimates (10 GP regs r0..r9, destructive 2-addr
    // ALU ops requiring `mov64`, `u128` `sret` memory traffic, and +2 CU BPF call/exit cost):
    let cus_per_clmul32 = 47 + 18 + 7; // 72
    let cus_per_clmul64 = 3 * cus_per_clmul32 + 24; // 240
    let cus_per_gf_mul_reduce = 45; // 45
    let cus_per_gf_mul = 3 * cus_per_clmul64 + 24 + cus_per_gf_mul_reduce; // 789
    let cus_per_gf_sqr = 4 * 25 + 45; // 145
    let cus_per_basis_conv = 340; // 340

    let cus_gf_mul_total = gf_mul_total * cus_per_gf_mul; // 353,472
    let cus_gf_sqr_total = gf_sqr_total * cus_per_gf_sqr; // 26,100
    let cus_basis_total = (tower_to_flat_calls + flat_to_tower_calls) * cus_per_basis_conv; // 1,360
    // 9 * 28 (mds_full XORs + const loads + call/exit) + 58 * 24 (mds_partial + call/exit) + 90 * 4 (RC) + 300 (limbs/loop)
    let cus_linear_and_rc = 9 * 28 + 58 * 24 + 90 * 4 + 300; // 2,304

    let cus_addr_raw_ideal =
        cus_gf_mul_total + cus_gf_sqr_total + cus_basis_total + cus_linear_and_rc; // 383,236
    let cus_call_and_spill_margin = (cus_addr_raw_ideal * 15) / 100; // 57,485 (+15% conservative)
    let cus_addr_raw_estimated = cus_addr_raw_ideal + cus_call_and_spill_margin; // 440,721

    let rodata_basis_tables_bytes = BASIS_TABLES_RODATA_BYTES;
    let rodata_round_constants_bytes = ROUND_CONSTANTS_RODATA_BYTES;
    let rodata_total_bytes = rodata_basis_tables_bytes + rodata_round_constants_bytes;

    SbpfCostReport {
        sbox_count,
        gf_mul_sbox,
        gf_mul_mds_full,
        gf_mul_mds_partial,
        gf_mul_total,
        gf_sqr_total,
        tower_to_flat_calls,
        flat_to_tower_calls,
        basis_table_lookups,
        cus_per_clmul32,
        cus_per_clmul64,
        cus_per_gf_mul_reduce,
        cus_per_gf_mul,
        cus_per_gf_sqr,
        cus_per_basis_conv,
        cus_gf_mul_total,
        cus_gf_sqr_total,
        cus_basis_total,
        cus_linear_and_rc,
        cus_addr_raw_ideal,
        cus_call_and_spill_margin,
        cus_addr_raw_estimated,
        solana_default_tx_cu_limit: 200_000,
        solana_max_tx_cu_limit: 1_400_000,
        rodata_basis_tables_bytes,
        rodata_round_constants_bytes,
        rodata_total_bytes,
        stack_frame_max_bytes: 384,
        stack_total_depth_bytes: 640,
        solana_sbpf_stack_frame_limit: 4_096,
    }
}

impl fmt::Display for SbpfCostReport {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        writeln!(
            f,
            "=== sol-poseidon2b Solana sBPF Cost Report (addr_raw) — ESTIMATED (unmeasured until cargo build-sbf / mollusk) ==="
        )?;
        writeln!(
            f,
            "Op counts:       sbox={}, gf_mul={} (sbox={} + mds_full={} + mds_partial={}), gf_sqr={}, basis_calls={} ({} nibble lookups)",
            self.sbox_count,
            self.gf_mul_total,
            self.gf_mul_sbox,
            self.gf_mul_mds_full,
            self.gf_mul_mds_partial,
            self.gf_sqr_total,
            self.tower_to_flat_calls + self.flat_to_tower_calls,
            self.basis_table_lookups,
        )?;
        writeln!(
            f,
            "Per-op 2-addr:   clmul32={}, clmul64={}, gf_mul={} (reduce={}), gf_sqr={}, basis_conv={} CUs [ESTIMATED]",
            self.cus_per_clmul32,
            self.cus_per_clmul64,
            self.cus_per_gf_mul,
            self.cus_per_gf_mul_reduce,
            self.cus_per_gf_sqr,
            self.cus_per_basis_conv,
        )?;
        writeln!(
            f,
            "CU breakdown:    gf_mul={} + gf_sqr={} + basis={} + linear_rc={} = {} 2-addr baseline (+{} 15% spill/LLVM margin) => {} estimated CUs",
            self.cus_gf_mul_total,
            self.cus_gf_sqr_total,
            self.cus_basis_total,
            self.cus_linear_and_rc,
            self.cus_addr_raw_ideal,
            self.cus_call_and_spill_margin,
            self.cus_addr_raw_estimated,
        )?;
        let pct_max_x10 = (self.cus_addr_raw_estimated as u64 * 1000)
            .checked_div(self.solana_max_tx_cu_limit as u64)
            .unwrap_or(0);
        writeln!(
            f,
            "Solana budget:   {}.{}% of {} max tx CUs (recommend ComputeBudgetInstruction::set_compute_unit_limit >= 700_000 [min guard {}] vs {} default)",
            pct_max_x10 / 10,
            pct_max_x10 % 10,
            self.solana_max_tx_cu_limit,
            MIN_CLAIM_COMPUTE_UNITS,
            self.solana_default_tx_cu_limit,
        )?;
        writeln!(
            f,
            "Memory (.rodata): {} B total (basis_luts={} B + compact_rc={} B), 0 heap",
            self.rodata_total_bytes,
            self.rodata_basis_tables_bytes,
            self.rodata_round_constants_bytes,
        )?;
        let headroom = self
            .solana_sbpf_stack_frame_limit
            .checked_div(self.stack_frame_max_bytes)
            .unwrap_or(0);
        writeln!(
            f,
            "Stack estimate:  ~{} B max single frame / ~{} B total depth (host/structural estimate, unverified until cargo build-sbf ELF inspection; limit {} B, ~{}x headroom)",
            self.stack_frame_max_bytes,
            self.stack_total_depth_bytes,
            self.solana_sbpf_stack_frame_limit,
            headroom,
        )
    }
}

// ------------------------------------------------------------------ unit tests

#[cfg(test)]
mod tests {
    use super::*;

    /// Simple shift-and-add reference carry-less multiply for independent unit verification.
    fn ref_clmul64(a: u64, b: u64) -> u128 {
        let mut r = 0u128;
        let a = a as u128;
        for i in 0..64 {
            if ((b >> i) & 1) == 1 {
                r ^= a << i;
            }
        }
        r
    }

    #[test]
    fn clmul32_and_clmul64_boundaries() {
        let edges32: &[u32] = &[
            0,
            1,
            2,
            3,
            0x5555_5555,
            0xAAAA_AAAA,
            0x1111_1111,
            0x8888_8888,
            0x0F0F_0F0F,
            0xF0F0_F0F0,
            0x0000_FFFF,
            0xFFFF_0000,
            0x8000_0000,
            0x7FFF_FFFF,
            u32::MAX,
        ];
        for &a in edges32 {
            for &b in edges32 {
                let got = clmul32(a, b) as u128;
                let want = ref_clmul64(a as u64, b as u64);
                assert_eq!(got, want, "clmul32({a:#x}, {b:#x})");
            }
        }

        let edges64: &[u64] = &[
            0,
            1,
            2,
            3,
            0x5555_5555_5555_5555,
            0xAAAA_AAAA_AAAA_AAAA,
            0x1111_1111_1111_1111,
            0x8888_8888_8888_8888,
            0x0000_0000_FFFF_FFFF,
            0xFFFF_FFFF_0000_0000,
            0x8000_0000_0000_0000,
            0x7FFF_FFFF_FFFF_FFFF,
            u64::MAX,
        ];
        for &a in edges64 {
            for &b in edges64 {
                assert_eq!(clmul64(a, b), ref_clmul64(a, b), "clmul64({a:#x}, {b:#x})");
            }
        }
        // Explicit check: (1 + x + ... + x^63)^2 = 1 + x^2 + ... + x^126
        assert_eq!(
            clmul64(u64::MAX, u64::MAX),
            0x5555_5555_5555_5555_5555_5555_5555_5555u128
        );
    }

    #[test]
    fn gf_field_axioms_and_reduction_edges() {
        // x * x^127 = x^128 == x^7 + x^2 + x + 1 = 0x87
        assert_eq!(gf_mul(2, 1u128 << 127), 0x87);
        // x^127 * x^127 = x^254
        let sq127 = gf_mul(1u128 << 127, 1u128 << 127);
        assert_eq!(sq127, gf_sqr(1u128 << 127));
        assert_eq!(gf_mul(u128::MAX, u128::MAX), gf_sqr(u128::MAX));

        let a = 0xdead_beef_cafe_babe_0123_4567_89ab_cdefu128;
        let b = 0x1111_2222_3333_4444_5555_6666_7777_8888u128;
        let c = 0xffff_0000_ffff_0000_aaaa_5555_aaaa_5555u128;
        assert_eq!(gf_mul(a, b), gf_mul(b, a));
        assert_eq!(gf_mul(a, b ^ c), gf_mul(a, b) ^ gf_mul(a, c));
        assert_eq!(gf_mul(gf_mul(a, b), c), gf_mul(a, gf_mul(b, c)));
        assert_eq!(gf_mul(a, 1), a);
        assert_eq!(gf_mul(a, 0), 0);
        for k in [0, 1, 2, 0x87, 1u128 << 127, u128::MAX, a, b, c] {
            assert_eq!(gf_sqr(k), gf_mul(k, k));
        }
    }

    #[test]
    fn factored_mds_matches_naive_matrix_multiply() {
        let state = [
            0x0123_4567_89ab_cdef_fedc_ba98_7654_3210u128,
            0xffff_ffff_ffff_ffff_0000_0000_0000_0001u128,
            0xaaaa_5555_aaaa_5555_1234_5678_9abc_def0u128,
            0x8000_0000_0000_0000_0000_0000_0000_0087u128,
        ];

        // Check MDS_FULL
        let mut got_full = state;
        mds_full(&mut got_full);
        let mut want_full = [0u128; STATE_SIZE];
        for i in 0..STATE_SIZE {
            let mut acc = 0u128;
            for j in 0..STATE_SIZE {
                acc ^= gf_mul(state[j], tower_to_flat(constants::MDS_FULL[i][j]));
            }
            want_full[i] = acc;
        }
        assert_eq!(got_full, want_full);

        // Check MDS_PARTIAL
        let mut got_partial = state;
        mds_partial(&mut got_partial);
        let mut want_partial = [0u128; STATE_SIZE];
        for i in 0..STATE_SIZE {
            let mut acc = 0u128;
            for j in 0..STATE_SIZE {
                acc ^= gf_mul(state[j], tower_to_flat(constants::MDS_PARTIAL[i][j]));
            }
            want_partial[i] = acc;
        }
        assert_eq!(got_partial, want_partial);
    }

    #[test]
    fn cost_report_invariants() {
        let r = estimate_sbpf_cus();
        assert_eq!(r.sbox_count, 90);
        assert_eq!(r.gf_mul_total, 448);
        assert_eq!(r.gf_sqr_total, 180);
        assert_eq!(r.basis_table_lookups, 128);
        assert_eq!(r.cus_per_clmul32, 72);
        assert_eq!(r.cus_per_clmul64, 240);
        assert_eq!(r.cus_per_gf_mul_reduce, 45);
        assert_eq!(r.cus_per_gf_mul, 789);
        assert_eq!(r.cus_per_gf_sqr, 145);
        assert_eq!(r.cus_per_basis_conv, 340);
        assert_eq!(r.cus_gf_mul_total, 353_472);
        assert_eq!(r.cus_gf_sqr_total, 26_100);
        assert_eq!(r.cus_basis_total, 1_360);
        assert_eq!(r.cus_linear_and_rc, 2_304);
        assert_eq!(r.cus_addr_raw_ideal, 383_236);
        assert_eq!(r.cus_call_and_spill_margin, 57_485);
        assert_eq!(r.cus_addr_raw_estimated, 440_721);
        assert_eq!(MIN_CLAIM_COMPUTE_UNITS, 600_000);
        assert_eq!(RECOMMENDED_CLAIM_COMPUTE_UNITS, 700_000);
        assert!(r.cus_addr_raw_estimated < MIN_CLAIM_COMPUTE_UNITS);
        assert!(MIN_CLAIM_COMPUTE_UNITS < RECOMMENDED_CLAIM_COMPUTE_UNITS);
        assert!(RECOMMENDED_CLAIM_COMPUTE_UNITS < r.solana_max_tx_cu_limit);
        assert_eq!(r.rodata_basis_tables_bytes, 16_384);
        assert_eq!(r.rodata_round_constants_bytes, 1_440);
        assert_eq!(r.rodata_total_bytes, 17_824);
        assert!(r.stack_frame_max_bytes < r.solana_sbpf_stack_frame_limit);
    }

    #[test]
    fn published_known_vector() {
        let mut m = [0u8; 32];
        for (i, b) in m.iter_mut().enumerate() {
            *b = i as u8;
        }
        let got = addr_raw(&m);
        let expected: [u8; 32] = [
            0xf8, 0x18, 0x3d, 0xb2, 0x04, 0xff, 0xb7, 0x65, 0xc7, 0x01, 0x5d, 0x85, 0x1c, 0x17,
            0x54, 0xe4, 0x97, 0x4c, 0x67, 0x5b, 0x97, 0x5c, 0x67, 0x38, 0xd9, 0xf6, 0xd1, 0x38,
            0xeb, 0x72, 0x12, 0xcf,
        ];
        assert_eq!(got, expected);
    }
}
