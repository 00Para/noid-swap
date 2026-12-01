//! equiv-portable: everything the NOID<->BTC/ETH equivalence-proof guest computes,
//! with zero dependencies, `no_std`, no SIMD/clmul intrinsics, no `alloc`.
//!
//! Statement (variant RAW):   exists m: sha256(m) = H  and  Addr(m) = A
//! Statement (variant STOCK): exists m: sha256(m) = H  and  Addr(Derive(m, 0)) = A
//!
//! Definitions follow docs/parano1d-capabilities.md section 10 and the vendor code:
//!  * Poseidon2b permutation: vendor/parano1d/noid_poseidon2b/src/native/permutation.rs
//!  * ADDRFIX_ sponge:        vendor/parano1d/noid_poseidon2b/src/primitives.rs:L298-L305
//!  * Derive:                 vendor/parano1d/noid_node/src/wallet/keystore.rs:L69-L93
//!  * Domain IV:              vendor/parano1d/noid_poseidon2b/src/native/domain.rs:L27-L40
//!
//! Representation & optimization architecture (ported from `sol/poseidon2b` + fixed-constant LUTs):
//!  * The vendor keeps field elements as raw `u128` in the *tower* basis and runs all 66 rounds
//!    in the *flat* (GCM polynomial) basis `GF(2)[x]/(x^128 + x^7 + x^2 + x + 1)` (bit `i` = `x^i`).
//!  * Basis conversions (`tower_to_flat` / `flat_to_tower`): branchless 32x16 nibble-sliced
//!    `.rodata` LUTs (`2 * 8 KiB = 16 KiB`), zero stack tables; `addr_raw` and `addr_stock` stay
//!    in the flat basis across permutations and use pre-converted IV / tag / pad constants.
//!  * General GF(2^128) multiply (`gf_mul`): branchless 4-way bit-lane `clmul32` (16 `u32x32->u64`
//!    integer multiplies, zero inter-lane carries) -> Karatsuba `clmul64` -> Karatsuba `gf_mul` +
//!    branchless 2-fold 64-bit-limb reduction modulo `x^128 + x^7 + x^2 + x + 1`.
//!  * GF(2^128) squaring (`gf_sqr`): 4x 32->64-bit `spread32` + simplified 2-fold reduction.
//!  * Factored MDS linear layers (`mds_full` / `mds_partial`): 4 multiplications per layer
//!    (`502 -> 448` field multiplications per permutation), with all 268 fixed-constant MDS
//!    multiplies (`T1`, `T2`, `E[0..4]`) evaluated via 6 compile-time 32x16 nibble LUTs
//!    (`6 * 8 KiB = 48 KiB` in `.rodata`), leaving only the 180 variable S-box multiplications
//!    calling general `gf_mul`.
//!
//! Security note (side channels):
//!  * The 32x16 nibble LUTs (`apply_nibble_lut`) are **branchless** for RV32IM cycle efficiency,
//!    NOT cache-timing constant-time on multi-tenant CPUs (table lookups index secret-dependent
//!    nibbles in `.rodata`). Never expose `equiv-portable` as a multi-tenant signing/proving oracle
//!    on shared hardware; run local proving on Alice's dedicated machine only.
#![no_std]
#![forbid(unsafe_code)]

#[cfg(feature = "std")]
extern crate std;

mod basis_tables;
mod constants;
pub mod sha256;

use basis_tables::{FLAT_TO_TOWER_NIBBLE, TOWER_TO_FLAT_NIBBLE};
pub use constants::{
    ADDRFIX_LABEL, DERIVE_TAG, F_ROUNDS, HALF_F_ROUNDS, N_ROUNDS, P_ROUNDS, STATE_SIZE,
};
use constants::{
    DERIVE_TAG_FLAT, IV_HI_FLAT, IV_LO_FLAT, MUL_E_NIBBLE, MUL_T1_NIBBLE, MUL_T2_NIBBLE,
    PAD0_FLAT, PAD1_FLAT, RC_FULL_POST, RC_FULL_PRE, RC_PARTIAL,
};

// ------------------------------------------------------------------ nibble-sliced GF(2)-linear maps

/// Apply a precomputed 32-nibble `[[u128; 16]; 32]` GF(2)-linear map from `.rodata`.
/// Branchless (fixed 8-iteration loop over four 32-bit words; `& 0xf` eliminates bounds checks;
/// avoids 64-bit shift pairs on 32-bit RV32IM) and zero stack table copies.
///
/// **Cache-timing caveat:** Table indices depend on nibbles of `v`; this is branchless for
/// RV32IM cycle efficiency, **not** cache-timing constant-time on multi-tenant host CPUs.
/// Do not expose as a multi-tenant oracle.
///
/// Marked `#[inline(never)]` on `riscv32` to avoid RV32IM register-spill explosion inside `mds_full`/`mds_partial`.
#[cfg_attr(target_arch = "riscv32", inline(never))]
#[cfg_attr(not(target_arch = "riscv32"), inline)]
fn apply_nibble_lut(table: &[[u128; 16]; 32], v: u128) -> u128 {
    let mut w0 = v as u32;
    let mut w1 = (v >> 32) as u32;
    let mut w2 = (v >> 64) as u32;
    let mut w3 = (v >> 96) as u32;
    let mut acc = 0u128;
    let mut i = 0;
    while i < 8 {
        acc ^= table[i][(w0 & 0xf) as usize];
        acc ^= table[i + 8][(w1 & 0xf) as usize];
        acc ^= table[i + 16][(w2 & 0xf) as usize];
        acc ^= table[i + 24][(w3 & 0xf) as usize];
        w0 >>= 4;
        w1 >>= 4;
        w2 >>= 4;
        w3 >>= 4;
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
/// Uses 4-way spaced bit lanes (`mod 4`) with 16 native 32x32->64 integer multiplications
/// (`mul` + `mulhu` on RV32IM):
///   - Each slice `a_i` has at most 8 set bits separated by 4 bits.
///   - In `a_i * b_j = 2^(i+j) * sum_{k=0}^{14} C_k * 16^k`, every base-16 digit satisfies
///     `0 <= C_k <= 8 < 16`, so **zero carries** ever propagate between polynomial terms.
///   - Maximum product is `(0x8888_8888)^2 = 0x48D1_59E2_1D95_0C84 < 2^63 < 2^64`.
#[cfg_attr(target_arch = "riscv32", inline(never))]
#[cfg_attr(not(target_arch = "riscv32"), inline)]
pub const fn clmul32(a: u32, b: u32) -> u64 {
    let a0 = (a & 0x1111_1111) as u64;
    let a1 = (a & 0x2222_2222) as u64;
    let a2 = (a & 0x4444_4444) as u64;
    let a3 = (a & 0x8888_8888) as u64;

    let b0 = (b & 0x1111_1111) as u64;
    let b1 = (b & 0x2222_2222) as u64;
    let b2 = (b & 0x4444_4444) as u64;
    let b3 = (b & 0x8888_8888) as u64;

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
/// using 1-level Karatsuba over 32-bit limbs (`3 * clmul32`).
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
/// modulo `x^128 + x^7 + x^2 + x + 1` using purely 64-bit ALU operations.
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
/// (GCM polynomial, bit `i` = `x^i`). Equals vendor `clmul_gcm` (`hardware.rs:L458`).
///
/// Uses 1-level Karatsuba (`3 * clmul64` = `9 * clmul32`) + 2-fold 64-bit-limb reduction.
#[cfg_attr(target_arch = "riscv32", inline(never))]
#[cfg_attr(not(target_arch = "riscv32"), inline)]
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

/// Spread 32 bits into the even bit positions of a `u64` (branchless).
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
/// Uses 4x `spread32` + simplified 2-fold 64-bit-limb reduction.
/// Same function as vendor `square_flat_u128` (`hardware.rs:L430`), written independently.
#[inline(always)]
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

/// Poseidon2b S-box `x^7 = (x * x^2) * x^4` (2 `gf_sqr` + 2 `gf_mul`),
/// as in vendor `sbox_x7_flat_u128` (`permutation.rs:L158-L164`).
#[inline(always)]
const fn sbox_x7(x: u128) -> u128 {
    let x2 = gf_sqr(x);
    let x4 = gf_sqr(x2);
    let x3 = gf_mul(x, x2);
    gf_mul(x3, x4)
}

// Compile-time proof over all 128 basis vectors that all 6 fixed-constant MDS nibble LUTs
// (`T1`, `T2`, `E[0..4]`) equal `gf_mul(c, v)` for all 2^128 inputs by F_2-linearity.
const _: () = {
    let consts = [
        constants::T1,
        constants::T2,
        constants::E[0],
        constants::E[1],
        constants::E[2],
        constants::E[3],
    ];
    let mut idx = 0;
    while idx < consts.len() {
        let c = consts[idx];
        let lut = constants::build_const_mul_nibble_table(c);
        let mut k = 0;
        while k < 128 {
            let e = 1u128 << k;
            assert!(basis_tables::apply_nibble_const(&lut, e) == gf_mul(c, e));
            k += 1;
        }
        idx += 1;
    }
};

// ------------------------------------------------------------------ factored MDS linear layers

/// Factored `MDS_FULL` in the flat basis (4 constant nibble-LUT multiplies instead of 10 naive),
/// matching `sol/poseidon2b` and `eth/scripts/poseidon/gen.js` (`T1 = flat(2)`, `T2 = flat(4)`):
///   `out0 = sum ^ T2*(a^b) ^ T1*(b^d)`
///   `out1 = T2*(a^b) ^ T1*b ^ c ^ d`
///   `out2 = sum ^ T1*(b^d) ^ T2*(c^d)`
///   `out3 = a ^ b ^ T2*(c^d) ^ T1*d`
#[inline]
pub fn mds_full(s: &mut [u128; STATE_SIZE]) {
    let [a, b, c, d] = *s;
    let ab = a ^ b;
    let cd = c ^ d;
    let sum = ab ^ cd;
    let u = apply_nibble_lut(&MUL_T2_NIBBLE, ab);
    let v = apply_nibble_lut(&MUL_T2_NIBBLE, cd);
    let p = apply_nibble_lut(&MUL_T1_NIBBLE, b);
    let q = apply_nibble_lut(&MUL_T1_NIBBLE, d);
    let spq = sum ^ p ^ q;
    s[0] = spq ^ u;
    s[1] = u ^ p ^ cd;
    s[2] = spq ^ v;
    s[3] = ab ^ v ^ q;
}

/// Factored `MDS_PARTIAL` in the flat basis (4 constant nibble-LUT multiplies),
/// matching `sol/poseidon2b` and `eth/scripts/poseidon/gen.js` (`E[i] = flat(d_i) ^ 1`):
///   `out_i = sum ^ E[i] * in_i`
#[inline]
pub fn mds_partial(s: &mut [u128; STATE_SIZE]) {
    let [a, b, c, d] = *s;
    let sum = a ^ b ^ c ^ d;
    s[0] = sum ^ apply_nibble_lut(&MUL_E_NIBBLE[0], a);
    s[1] = sum ^ apply_nibble_lut(&MUL_E_NIBBLE[1], b);
    s[2] = sum ^ apply_nibble_lut(&MUL_E_NIBBLE[2], c);
    s[3] = sum ^ apply_nibble_lut(&MUL_E_NIBBLE[3], d);
}

// ------------------------------------------------------------------ permutation

/// Poseidon2b round schedule on a flat-basis state (initial MDS + 4 full + 58 partial + 4 full),
/// matching vendor `permute_flat_u128` (`permutation.rs:L56-L90`).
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

/// Poseidon2b permutation on a tower-basis state (vendor `Poseidon2bPermutation::permute_mut`).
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

// ------------------------------------------------------------------ cost model

/// S-boxes per permutation: `STATE_SIZE` per full round, 1 per partial round (`90`).
pub const fn sbox_count() -> usize {
    F_ROUNDS * STATE_SIZE + P_ROUNDS
}

/// General variable GF(2^128) multiplications (`gf_mul`) per permutation: 2 per S-box (`180`).
pub const SBOX_MULS_PER_PERMUTATION: usize = sbox_count() * 2;

/// Fixed-constant MDS multiplications per permutation evaluated via `.rodata` nibble LUTs:
/// `(1 + F_ROUNDS) * 4` in factored `mds_full` (`36`) + `P_ROUNDS * 4` in `mds_partial` (`232`) = `268`.
pub const MDS_CONST_MULS_PER_PERMUTATION: usize = (1 + F_ROUNDS) * 4 + P_ROUNDS * 4;

/// Total algebraic GF(2^128) multiplications per permutation after `MDS_FULL` factoring
/// (`180` variable `gf_mul` + `268` fixed-constant nibble-LUT multiplies = `448`, down from `502` naive).
pub const MULS_PER_PERMUTATION: usize = SBOX_MULS_PER_PERMUTATION + MDS_CONST_MULS_PER_PERMUTATION;

/// Squarings per permutation (2 per S-box = `180`).
pub const SQRS_PER_PERMUTATION: usize = sbox_count() * 2;

/// Total `.rodata` bytes occupied by the 8 nibble-sliced LUTs (2 basis + 6 MDS constants)
/// plus compact flat-basis round constants (`66,976` bytes).
pub const RODATA_TABLES_BYTES: usize =
    core::mem::size_of::<[[u128; 16]; 32]>() * 8
        + core::mem::size_of::<[[u128; STATE_SIZE]; HALF_F_ROUNDS]>() * 2
        + core::mem::size_of::<[u128; P_ROUNDS]>();

/// Permutations: RAW = 1 (Addr), STOCK = 3 (Derive) + 1 (Addr).
pub const PERMUTATIONS_RAW: usize = 1;
pub const PERMUTATIONS_STOCK: usize = 4;

// ------------------------------------------------------------------ sponge users (flat-basis pipelined)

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

/// Scrub secret sponge state from the host stack before returning.
/// Compiled out on `riscv32` (zkVM guest memory is ephemeral per execution, so zero guest cycle cost).
#[inline(always)]
fn scrub_state(#[allow(unused_variables)] st: &mut [u128; STATE_SIZE]) {
    #[cfg(not(target_arch = "riscv32"))]
    {
        st.fill(0);
        core::hint::black_box(&*st);
    }
}

/// `Addr(s)` (RAW atomic-swap variant): one permutation of `[s_lo, s_hi, L<<64, L]`, output lanes 0 and 1
/// (`primitives.rs:L298-L305`). Capacity lanes are pre-converted at compile time (`IV_HI_FLAT`,
/// `IV_LO_FLAT`) and only output lanes 0 and 1 are converted back to tower basis (4 basis conversions
/// total instead of 8).
pub fn addr_raw(s: &[u8; 32]) -> [u8; 32] {
    let (lo, hi) = limbs(s);
    let mut st = [tower_to_flat(lo), tower_to_flat(hi), IV_HI_FLAT, IV_LO_FLAT];
    permute_flat(&mut st);
    let out = unlimbs(flat_to_tower(st[0]), flat_to_tower(st[1]));
    scrub_state(&mut st);
    out
}

/// Alias of [`addr_raw`] preserved for existing callers (`equiv-ref` / `vendor_parity`).
#[inline]
pub fn addr(s: &[u8; 32]) -> [u8; 32] {
    addr_raw(s)
}

/// `Derive(m, index)` staying in the flat basis across all 3 permutations (returning flat lanes 0 and 1).
/// XOR commutes with the GF(2)-linear basis conversion, avoiding 20 intermediate basis conversions.
#[inline]
fn derive_flat(m: &[u8; 32], index: u32) -> (u128, u128) {
    let (lo, hi) = limbs(m);
    let mut st = [tower_to_flat(lo), tower_to_flat(hi), 0, 0];
    permute_flat(&mut st);
    if index != 0 {
        st[0] ^= tower_to_flat(index as u128);
    }
    st[1] ^= DERIVE_TAG_FLAT;
    permute_flat(&mut st);
    st[0] ^= PAD0_FLAT;
    st[1] ^= PAD1_FLAT;
    permute_flat(&mut st);
    let out = (st[0], st[1]);
    scrub_state(&mut st);
    out
}

/// `Derive(m, index)`: spend secret `i` of master secret `m`
/// (`keystore.rs:L69-L93`): sponge with IV 0, absorb `m_lo`, `m_hi` (permute),
/// `index`, `"noid-deri"` (permute), then the pad block `0x80 .. 0x01` (permute),
/// digest = lanes 0 and 1 (`compression.rs:L98-L103, L198-L216, L293-L298`).
pub fn derive(m: &[u8; 32], index: u32) -> [u8; 32] {
    let (l0, l1) = derive_flat(m, index);
    unlimbs(flat_to_tower(l0), flat_to_tower(l1))
}

/// `Derive(m, 0)` -- the first address spend secret of the stock wallet.
pub fn derive0(m: &[u8; 32]) -> [u8; 32] {
    derive(m, 0)
}

/// `Addr(Derive(m, 0))` (STOCK wallet variant): all 4 permutations run in the flat basis with zero
/// intermediate basis conversions (4 basis conversions total instead of 32).
pub fn addr_stock(m: &[u8; 32]) -> [u8; 32] {
    let (l0, l1) = derive_flat(m, 0);
    let mut st = [l0, l1, IV_HI_FLAT, IV_LO_FLAT];
    permute_flat(&mut st);
    let out = unlimbs(flat_to_tower(st[0]), flat_to_tower(st[1]));
    scrub_state(&mut st);
    out
}

// ------------------------------------------------------------------ statements

pub const VARIANT_RAW: u8 = 0;
pub const VARIANT_STOCK: u8 = 1;
/// `variant (1) || H (32) || A (32)`
pub const PUBLIC_LEN: usize = 65;

/// Compute only the Parano1d address `A` for the selected variant (`RAW` = `Addr(m)`,
/// `STOCK` = `Addr(Derive(m, 0))`). Allows zkVM guests to supply hardware-accelerated SHA-256
/// separately via `equiv_guest_core::run_with_sha256`.
pub fn addr_for_variant(variant: u8, m: &[u8; 32]) -> Option<[u8; 32]> {
    match variant {
        VARIANT_RAW => Some(addr_raw(m)),
        VARIANT_STOCK => Some(addr_stock(m)),
        _ => None,
    }
}

/// `(H, A)` for the RAW variant: `H = sha256(m)`, `A = Addr(m)`.
pub fn statement_raw(m: &[u8; 32]) -> ([u8; 32], [u8; 32]) {
    (sha256::sha256(m), addr_raw(m))
}

/// `(H, A)` for the STOCK variant: `H = sha256(m)`, `A = Addr(Derive(m, 0))`.
pub fn statement_stock(m: &[u8; 32]) -> ([u8; 32], [u8; 32]) {
    (sha256::sha256(m), addr_stock(m))
}

/// Statement for either variant (any value other than `VARIANT_RAW` or `VARIANT_STOCK` returns `None`).
pub fn statement(variant: u8, m: &[u8; 32]) -> Option<([u8; 32], [u8; 32])> {
    match variant {
        VARIANT_RAW => Some(statement_raw(m)),
        VARIANT_STOCK => Some(statement_stock(m)),
        _ => None,
    }
}

/// Canonical public-values encoding committed by the guest.
pub fn encode_public(variant: u8, h: &[u8; 32], a: &[u8; 32]) -> [u8; PUBLIC_LEN] {
    let mut out = [0u8; PUBLIC_LEN];
    out[0] = variant;
    out[1..33].copy_from_slice(h);
    out[33..].copy_from_slice(a);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::basis_tables::{FLAT_TO_TOWER, TOWER_TO_FLAT};
    use crate::constants::{MDS_FULL, MDS_PARTIAL, ROUND_CONSTANTS};

    // ------------------------------------------------------------------ schoolbook reference impl (test-only)

    fn ref_clmul32(a: u32, b: u32) -> u64 {
        let mut r = 0u64;
        let a = a as u64;
        for i in 0..32 {
            if (b >> i) & 1 == 1 {
                r ^= a << i;
            }
        }
        r
    }

    fn ref_clmul64(a: u64, b: u64) -> u128 {
        let mut r = 0u128;
        let a = a as u128;
        for i in 0..64 {
            if (b >> i) & 1 == 1 {
                r ^= a << i;
            }
        }
        r
    }

    fn ref_gf_mul(mut a: u128, mut b: u128) -> u128 {
        let mut r = 0u128;
        while b != 0 {
            if b & 1 == 1 {
                r ^= a;
            }
            b >>= 1;
            let carry = a >> 127;
            a <<= 1;
            if carry == 1 {
                a ^= 0x87;
            }
        }
        r
    }

    fn ref_apply_matrix(m: &[u128; 128], v: u128) -> u128 {
        let mut res = 0u128;
        for i in 0..128 {
            if (v >> i) & 1 == 1 {
                res ^= m[i];
            }
        }
        res
    }

    fn ref_tower_to_flat(v: u128) -> u128 {
        ref_apply_matrix(&TOWER_TO_FLAT, v)
    }

    fn ref_flat_to_tower(v: u128) -> u128 {
        ref_apply_matrix(&FLAT_TO_TOWER, v)
    }

    fn ref_sbox_x7(x: u128) -> u128 {
        let x2 = ref_gf_mul(x, x);
        let x4 = ref_gf_mul(x2, x2);
        let x3 = ref_gf_mul(x, x2);
        ref_gf_mul(x3, x4)
    }

    fn ref_apply_mds_naive(state: &mut [u128; STATE_SIZE], m_tower: &[[u128; STATE_SIZE]; STATE_SIZE]) {
        let input = *state;
        for i in 0..STATE_SIZE {
            let mut acc = 0u128;
            for j in 0..STATE_SIZE {
                acc ^= ref_gf_mul(input[j], ref_tower_to_flat(m_tower[i][j]));
            }
            state[i] = acc;
        }
    }

    fn ref_permute(state: &mut [u128; STATE_SIZE]) {
        let mut f = [0u128; STATE_SIZE];
        for i in 0..STATE_SIZE {
            f[i] = ref_tower_to_flat(state[i]);
        }
        ref_apply_mds_naive(&mut f, &MDS_FULL);
        for r in 0..N_ROUNDS {
            if r < F_ROUNDS / 2 || r >= F_ROUNDS / 2 + P_ROUNDS {
                for i in 0..STATE_SIZE {
                    f[i] = ref_sbox_x7(f[i] ^ ref_tower_to_flat(ROUND_CONSTANTS[i][r]));
                }
                ref_apply_mds_naive(&mut f, &MDS_FULL);
            } else {
                f[0] = ref_sbox_x7(f[0] ^ ref_tower_to_flat(ROUND_CONSTANTS[0][r]));
                ref_apply_mds_naive(&mut f, &MDS_PARTIAL);
            }
        }
        for i in 0..STATE_SIZE {
            state[i] = ref_flat_to_tower(f[i]);
        }
    }

    fn ref_addr(s: &[u8; 32]) -> [u8; 32] {
        let (lo, hi) = limbs(s);
        let l = ADDRFIX_LABEL as u128;
        let mut st = [lo, hi, l << 64, l];
        ref_permute(&mut st);
        unlimbs(st[0], st[1])
    }

    fn ref_derive(m: &[u8; 32], index: u32) -> [u8; 32] {
        let (lo, hi) = limbs(m);
        let mut st = [0u128; STATE_SIZE];
        st[0] ^= lo;
        st[1] ^= hi;
        ref_permute(&mut st);
        st[0] ^= index as u128;
        st[1] ^= DERIVE_TAG;
        ref_permute(&mut st);
        st[0] ^= 0x80;
        st[1] ^= 1u128 << 120;
        ref_permute(&mut st);
        unlimbs(st[0], st[1])
    }

    fn ref_statement(variant: u8, m: &[u8; 32]) -> Option<([u8; 32], [u8; 32])> {
        match variant {
            VARIANT_RAW => Some((sha256::sha256(m), ref_addr(m))),
            VARIANT_STOCK => Some((sha256::sha256(m), ref_addr(&ref_derive(m, 0)))),
            _ => None,
        }
    }

    /// Deterministic SplitMix64 PRNG (zero-dependency, `#![no_std]`).
    struct SplitMix64(u64);
    impl SplitMix64 {
        fn next_u64(&mut self) -> u64 {
            self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
            let mut z = self.0;
            z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
            z ^ (z >> 31)
        }
        fn next_u128(&mut self) -> u128 {
            let lo = self.next_u64() as u128;
            let hi = self.next_u64() as u128;
            lo | (hi << 64)
        }
        fn next_bytes32(&mut self) -> [u8; 32] {
            let mut out = [0u8; 32];
            for chunk in out.chunks_exact_mut(8) {
                chunk.copy_from_slice(&self.next_u64().to_le_bytes());
            }
            out
        }
    }

    fn hex(b: &[u8]) -> [u8; 64] {
        const D: &[u8; 16] = b"0123456789abcdef";
        let mut o = [0u8; 64];
        for (i, x) in b.iter().enumerate() {
            o[2 * i] = D[(x >> 4) as usize];
            o[2 * i + 1] = D[(x & 15) as usize];
        }
        o
    }

    fn known_m() -> [u8; 32] {
        let mut m = [0u8; 32];
        for (i, b) in m.iter_mut().enumerate() {
            *b = i as u8;
        }
        m
    }

    // ------------------------------------------------------------------ golden & axiom tests

    #[test]
    fn basis_roundtrip_and_identity() {
        assert_eq!(tower_to_flat(1), 1);
        assert_eq!(flat_to_tower(1), 1);
        assert_eq!(tower_to_flat(0), 0);
        assert_eq!(flat_to_tower(0), 0);
        let mut x = 0x0123_4567_89ab_cdef_fedc_ba98_7654_3210u128;
        for _ in 0..200 {
            assert_eq!(flat_to_tower(tower_to_flat(x)), x);
            assert_eq!(tower_to_flat(flat_to_tower(x)), x);
            assert_eq!(tower_to_flat(x), ref_tower_to_flat(x));
            assert_eq!(flat_to_tower(x), ref_flat_to_tower(x));
            x = x.rotate_left(13).wrapping_mul(0x9E37_79B9_7F4A_7C15_F39C_C060_5CED_C835) ^ 0x55;
        }
    }

    #[test]
    fn clmul32_and_clmul64_edges_and_random_parity() {
        let edges32: &[u32] = &[
            0,
            1,
            2,
            3,
            0x5555_5555,
            0xAAAA_AAAA,
            0x1111_1111,
            0x8888_8888,
            0x0000_FFFF,
            0xFFFF_0000,
            0x8000_0000,
            0x7FFF_FFFF,
            u32::MAX,
        ];
        for &a in edges32 {
            for &b in edges32 {
                assert_eq!(clmul32(a, b), ref_clmul32(a, b));
            }
        }
        assert_eq!(clmul32(u32::MAX, u32::MAX), 0x5555_5555_5555_5555u64);

        let edges64: &[u64] = &[
            0,
            1,
            2,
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
                assert_eq!(clmul64(a, b), ref_clmul64(a, b));
            }
        }
        assert_eq!(
            clmul64(u64::MAX, u64::MAX),
            0x5555_5555_5555_5555_5555_5555_5555_5555u128
        );

        let mut rng = SplitMix64(0xC111_0032_6400_1280);
        for _ in 0..2000 {
            let a = rng.next_u64();
            let b = rng.next_u64();
            assert_eq!(clmul32(a as u32, b as u32), ref_clmul32(a as u32, b as u32));
            assert_eq!(clmul64(a, b), ref_clmul64(a, b));
        }
    }

    #[test]
    fn field_axioms_spot_check() {
        let a = 0xdead_beef_cafe_babe_0123_4567_89ab_cdefu128;
        let b = 0x1111_2222_3333_4444_5555_6666_7777_8888u128;
        let c = 0xffff_0000_ffff_0000_aaaa_5555_aaaa_5555u128;
        assert_eq!(gf_mul(a, b), gf_mul(b, a));
        assert_eq!(gf_mul(a, b ^ c), gf_mul(a, b) ^ gf_mul(a, c));
        assert_eq!(gf_mul(gf_mul(a, b), c), gf_mul(a, gf_mul(b, c)));
        assert_eq!(gf_mul(a, 1), a);
        assert_eq!(gf_mul(a, 0), 0);
        // x * x^127 = x^128 = 0x87
        assert_eq!(gf_mul(2, 1u128 << 127), 0x87);
        for k in [a, b, c, 0, 1, u128::MAX, 1u128 << 127, 0x87] {
            assert_eq!(gf_sqr(k), gf_mul(k, k));
            assert_eq!(gf_sqr(k), ref_gf_mul(k, k));
        }
    }

    #[test]
    fn permutation_changes_state_and_is_deterministic() {
        let mut a = [1u128, 0, 1, 0];
        let mut b = a;
        permute(&mut a);
        permute(&mut b);
        assert_eq!(a, b);
        assert_ne!(a, [1, 0, 1, 0]);
        let mut r = [1u128, 0, 1, 0];
        ref_permute(&mut r);
        assert_eq!(a, r);
    }

    #[test]
    fn known_vector_sha_and_addr() {
        let m = known_m();
        let (h, a) = statement_raw(&m);
        assert_eq!(
            &hex(&h)[..],
            &b"630dcd2966c4336691125448bbb25b4ff412a49c732db2c8abc1b8581bd710dd"[..]
        );
        assert_eq!(
            &hex(&a)[..],
            &b"f8183db204ffb765c7015d851c1754e4974c675b975c6738d9f6d138eb7212cf"[..]
        );
        let (hs, as_) = statement_stock(&m);
        assert_eq!(hs, h);
        assert_eq!(&as_[0..4], &[0x55, 0x01, 0xd2, 0x31]);
        assert_eq!(&as_[30..32], &[0x8c, 0x93]);
        assert_eq!(addr_for_variant(VARIANT_RAW, &m), Some(a));
        assert_eq!(addr_for_variant(VARIANT_STOCK, &m), Some(as_));
        assert_eq!(addr_for_variant(2, &m), None);
    }

    #[test]
    fn cost_model_numbers() {
        assert_eq!(sbox_count(), 90);
        assert_eq!(SQRS_PER_PERMUTATION, 180);
        assert_eq!(SBOX_MULS_PER_PERMUTATION, 180);
        assert_eq!(MDS_CONST_MULS_PER_PERMUTATION, 268);
        // 180 (S-box variable gf_mul) + 9*4 (factored full MDS LUTs) + 58*4 (partial MDS LUTs) = 448
        assert_eq!(MULS_PER_PERMUTATION, 448);
        assert_eq!(RODATA_TABLES_BYTES, 66_976);
    }

    #[test]
    fn public_encoding_layout() {
        let h = [1u8; 32];
        let a = [2u8; 32];
        let p = encode_public(VARIANT_STOCK, &h, &a);
        assert_eq!(p[0], 1);
        assert_eq!(&p[1..33], &h);
        assert_eq!(&p[33..], &a);
        assert!(statement(2, &h).is_none());
    }

    // ------------------------------------------------------------------ 1,024+ differential parity vs schoolbook

    #[test]
    fn differential_parity_gf_mds_permute_1024_random() {
        let mut rng = SplitMix64(0x4E4F_4944_5032_4201);
        for _ in 0..1024 {
            let a = rng.next_u128();
            let b = rng.next_u128();
            assert_eq!(gf_mul(a, b), ref_gf_mul(a, b));
            assert_eq!(gf_sqr(a), ref_gf_mul(a, a));
            assert_eq!(tower_to_flat(a), ref_tower_to_flat(a));
            assert_eq!(flat_to_tower(a), ref_flat_to_tower(a));

            let state = [a, b, rng.next_u128(), rng.next_u128()];

            let mut got_full = state;
            mds_full(&mut got_full);
            let mut want_full = state;
            ref_apply_mds_naive(&mut want_full, &MDS_FULL);
            assert_eq!(got_full, want_full);

            let mut got_partial = state;
            mds_partial(&mut got_partial);
            let mut want_partial = state;
            ref_apply_mds_naive(&mut want_partial, &MDS_PARTIAL);
            assert_eq!(got_partial, want_partial);

            let mut got_perm = state;
            permute(&mut got_perm);
            let mut want_perm = state;
            ref_permute(&mut want_perm);
            assert_eq!(got_perm, want_perm);
        }
    }

    #[test]
    fn differential_parity_addr_derive_statements_1024_random() {
        let mut rng = SplitMix64(0x4E4F_4944_5354_4154);
        for _ in 0..1024 {
            let m = rng.next_bytes32();
            let idx = rng.next_u64() as u32;
            assert_eq!(addr_raw(&m), ref_addr(&m));
            assert_eq!(addr(&m), ref_addr(&m));
            assert_eq!(derive(&m, 0), ref_derive(&m, 0));
            assert_eq!(derive(&m, idx), ref_derive(&m, idx));
            assert_eq!(statement(VARIANT_RAW, &m), ref_statement(VARIANT_RAW, &m));
            assert_eq!(statement(VARIANT_STOCK, &m), ref_statement(VARIANT_STOCK, &m));
            assert_eq!(addr_for_variant(VARIANT_RAW, &m), Some(ref_addr(&m)));
            assert_eq!(addr_for_variant(VARIANT_STOCK, &m), Some(ref_addr(&ref_derive(&m, 0))));
        }
    }

    #[test]
    fn differential_parity_edge_cases_and_all_256_single_bit_secrets() {
        let mut lo_ff = [0u8; 32];
        lo_ff[..16].fill(0xff);
        let mut hi_ff = [0u8; 32];
        hi_ff[16..].fill(0xff);

        for m in [[0u8; 32], [0xffu8; 32], lo_ff, hi_ff, known_m()] {
            assert_eq!(statement(VARIANT_RAW, &m), ref_statement(VARIANT_RAW, &m));
            assert_eq!(statement(VARIANT_STOCK, &m), ref_statement(VARIANT_STOCK, &m));
            assert_eq!(derive(&m, u32::MAX), ref_derive(&m, u32::MAX));
            assert_eq!(derive(&m, 1), ref_derive(&m, 1));
        }

        // Every single-bit 256-bit secret matches reference RAW and STOCK bit-for-bit.
        for bit in 0..256usize {
            let mut m = [0u8; 32];
            m[bit / 8] = 1u8 << (bit % 8);
            assert_eq!(addr_raw(&m), ref_addr(&m), "RAW single-bit {bit}");
            assert_eq!(addr_stock(&m), ref_addr(&ref_derive(&m, 0)), "STOCK single-bit {bit}");
        }
    }
}
