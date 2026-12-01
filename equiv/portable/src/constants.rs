// Poseidon2b constants, tower basis, copied VERBATIM from
//   vendor/parano1d/noid_poseidon2b/src/native/permutation.rs
//   ROUND_CONSTANTS L185-L190, MDS_FULL L193-L198, MDS_PARTIAL L201-L206
// (file sha256 3d03be3e9277d307e2f78e157e7d0da553c78d4501da13e66c9d251c6fed34d9).
// Do not edit by hand; `tests/vendor_parity.rs` in the reference crate
// re-checks them against the vendor crate.

use crate::basis_tables::{build_nibble_table, tower_to_flat_const};

pub const STATE_SIZE: usize = 4;
pub const F_ROUNDS: usize = 8;
pub const P_ROUNDS: usize = 58;
pub const N_ROUNDS: usize = F_ROUNDS + P_ROUNDS;
pub const HALF_F_ROUNDS: usize = F_ROUNDS / 2;

#[rustfmt::skip]
pub const ROUND_CONSTANTS: [[u128; N_ROUNDS]; STATE_SIZE] = [
    [0x0, 0x1, 0x0, 0x3, 0x7, 0x7, 0x6, 0x6, 0x2, 0x1, 0x7, 0x2, 0x2, 0x3, 0x3, 0x2, 0x6, 0x5, 0x7, 0x5, 0x0, 0x2, 0x2, 0x3, 0x1, 0x5, 0x2, 0x6, 0x1, 0x4, 0x1, 0x0, 0x3, 0x7, 0x2, 0x0, 0x1, 0x2, 0x4, 0x1, 0x0, 0x0, 0x2, 0x5, 0x7, 0x2, 0x0, 0x4, 0x1, 0x5, 0x5, 0x1, 0x2, 0x7, 0x3, 0x1, 0x0, 0x1, 0x3, 0x7, 0x1, 0x6, 0x1, 0x6, 0x6, 0x2, ],
    [0x3, 0x3, 0x0, 0x6, 0x7, 0x1, 0x1, 0x2, 0x7, 0x3, 0x7, 0x5, 0x7, 0x1, 0x7, 0x3, 0x6, 0x1, 0x7, 0x5, 0x5, 0x5, 0x7, 0x1, 0x6, 0x5, 0x1, 0x2, 0x6, 0x3, 0x5, 0x4, 0x4, 0x6, 0x3, 0x2, 0x3, 0x0, 0x4, 0x1, 0x0, 0x6, 0x1, 0x7, 0x6, 0x7, 0x1, 0x6, 0x4, 0x1, 0x4, 0x0, 0x4, 0x3, 0x4, 0x0, 0x3, 0x0, 0x0, 0x7, 0x3, 0x2, 0x3, 0x5, 0x0, 0x2, ],
    [0x6, 0x0, 0x5, 0x3, 0x2, 0x5, 0x6, 0x5, 0x6, 0x7, 0x2, 0x7, 0x6, 0x4, 0x1, 0x0, 0x6, 0x3, 0x2, 0x6, 0x2, 0x1, 0x5, 0x3, 0x1, 0x7, 0x7, 0x6, 0x7, 0x1, 0x1, 0x4, 0x4, 0x4, 0x6, 0x2, 0x5, 0x4, 0x0, 0x3, 0x1, 0x4, 0x1, 0x6, 0x1, 0x6, 0x7, 0x7, 0x6, 0x2, 0x7, 0x3, 0x3, 0x3, 0x0, 0x2, 0x6, 0x4, 0x0, 0x0, 0x0, 0x3, 0x1, 0x4, 0x1, 0x5, ],
    [0x7, 0x1, 0x1, 0x5, 0x1, 0x2, 0x2, 0x7, 0x5, 0x0, 0x5, 0x5, 0x1, 0x4, 0x6, 0x5, 0x2, 0x4, 0x0, 0x1, 0x0, 0x4, 0x6, 0x4, 0x3, 0x7, 0x3, 0x2, 0x4, 0x0, 0x1, 0x6, 0x3, 0x3, 0x2, 0x6, 0x3, 0x4, 0x6, 0x3, 0x2, 0x3, 0x5, 0x1, 0x1, 0x2, 0x4, 0x5, 0x5, 0x6, 0x0, 0x5, 0x5, 0x6, 0x4, 0x1, 0x2, 0x1, 0x5, 0x7, 0x1, 0x3, 0x1, 0x2, 0x2, 0x2, ],
];

#[rustfmt::skip]
pub const MDS_FULL: [[u128; STATE_SIZE]; STATE_SIZE] = [
    [0x5, 0x7, 0x1, 0x3],
    [0x4, 0x6, 0x1, 0x1],
    [0x1, 0x3, 0x5, 0x7],
    [0x1, 0x1, 0x4, 0x6],
];

#[rustfmt::skip]
pub const MDS_PARTIAL: [[u128; STATE_SIZE]; STATE_SIZE] = [
    [0x20, 0x00000001, 0x00000001, 0x00000001],
    [0x00000001, 0x2000, 0x00000001, 0x00000001],
    [0x00000001, 0x00000001, 0x200, 0x00000001],
    [0x00000001, 0x00000001, 0x00000001, 0x800],
];

// ------------------------------------------------------------------ factored MDS constants (flat basis)

/// `flat(2)` — used in factored `mds_full`.
pub(crate) const T1: u128 = tower_to_flat_const(2);

/// `flat(4)` — used in factored `mds_full`.
pub(crate) const T2: u128 = tower_to_flat_const(4);

/// `E[i] = flat(d_i) ^ 1` for `MDS_PARTIAL = diag(d) + all_ones`.
pub(crate) const E: [u128; STATE_SIZE] = [
    tower_to_flat_const(MDS_PARTIAL[0][0]) ^ 1,
    tower_to_flat_const(MDS_PARTIAL[1][1]) ^ 1,
    tower_to_flat_const(MDS_PARTIAL[2][2]) ^ 1,
    tower_to_flat_const(MDS_PARTIAL[3][3]) ^ 1,
];

// ------------------------------------------------------------------ sponge domain & pad constants

/// `u64::from_be_bytes(b"ADDRFIX_")` (domain.rs:L27-L32, L56).
pub const ADDRFIX_LABEL: u64 = u64::from_be_bytes(*b"ADDRFIX_");

/// Capacity lane 2 of `Addr(s)` pre-converted to flat basis: `flat(ADDRFIX_LABEL << 64)`.
pub(crate) const IV_HI_FLAT: u128 = tower_to_flat_const((ADDRFIX_LABEL as u128) << 64);

/// Capacity lane 3 of `Addr(s)` pre-converted to flat basis: `flat(ADDRFIX_LABEL)`.
pub(crate) const IV_LO_FLAT: u128 = tower_to_flat_const(ADDRFIX_LABEL as u128);

/// "noid-deri" as a big-endian integer (keystore.rs:L84).
pub const DERIVE_TAG: u128 = 0x6E6F69642D64657269;

/// `flat(DERIVE_TAG)` for `Derive(m, index)` staying in flat basis across permutations.
pub(crate) const DERIVE_TAG_FLAT: u128 = tower_to_flat_const(DERIVE_TAG);

/// `flat(0x80)` (Derive padding byte 0, lane 0).
pub(crate) const PAD0_FLAT: u128 = tower_to_flat_const(0x80);

/// `flat(1 << 120)` (Derive padding byte 31, lane 1).
pub(crate) const PAD1_FLAT: u128 = tower_to_flat_const(1u128 << 120);

// ------------------------------------------------------------------ compact flat round constants (.rodata)

const fn build_rc_full_pre() -> [[u128; STATE_SIZE]; HALF_F_ROUNDS] {
    let mut out = [[0u128; STATE_SIZE]; HALF_F_ROUNDS];
    let mut r = 0;
    while r < HALF_F_ROUNDS {
        let mut lane = 0;
        while lane < STATE_SIZE {
            out[r][lane] = tower_to_flat_const(ROUND_CONSTANTS[lane][r]);
            lane += 1;
        }
        r += 1;
    }
    out
}

const fn build_rc_partial() -> [u128; P_ROUNDS] {
    let mut out = [0u128; P_ROUNDS];
    let mut r = 0;
    while r < P_ROUNDS {
        out[r] = tower_to_flat_const(ROUND_CONSTANTS[0][HALF_F_ROUNDS + r]);
        r += 1;
    }
    out
}

const fn build_rc_full_post() -> [[u128; STATE_SIZE]; HALF_F_ROUNDS] {
    let mut out = [[0u128; STATE_SIZE]; HALF_F_ROUNDS];
    let mut r = 0;
    while r < HALF_F_ROUNDS {
        let mut lane = 0;
        while lane < STATE_SIZE {
            out[r][lane] = tower_to_flat_const(ROUND_CONSTANTS[lane][HALF_F_ROUNDS + P_ROUNDS + r]);
            lane += 1;
        }
        r += 1;
    }
    out
}

/// Flat-basis round constants for initial full rounds 0..4 (`[round][lane]`, 256 bytes in `.rodata`).
pub(crate) static RC_FULL_PRE: [[u128; STATE_SIZE]; HALF_F_ROUNDS] = build_rc_full_pre();

/// Flat-basis round constants for partial rounds 4..62 (lane 0 only, 928 bytes in `.rodata`).
pub(crate) static RC_PARTIAL: [u128; P_ROUNDS] = build_rc_partial();

/// Flat-basis round constants for final full rounds 62..66 (`[round - 62][lane]`, 256 bytes in `.rodata`).
pub(crate) static RC_FULL_POST: [[u128; STATE_SIZE]; HALF_F_ROUNDS] = build_rc_full_post();

// ------------------------------------------------------------------ compile-time nibble LUTs for fixed MDS constants

/// Multiply a flat-basis GF(2^128) element by `x` modulo `x^128 + x^7 + x^2 + x + 1`.
const fn gf_mul_x_const(a: u128) -> u128 {
    let carry = a >> 127;
    (a << 1) ^ if carry != 0 { 0x87 } else { 0 }
}

/// Build the 32x16 nibble-sliced GF(2)-linear multiplication table (8,192 bytes) for multiplying
/// an arbitrary flat-basis GF(2^128) element by fixed constant `c`.
pub(crate) const fn build_const_mul_nibble_table(c: u128) -> [[u128; 16]; 32] {
    let mut basis = [0u128; 128];
    let mut cur = c;
    let mut k = 0;
    while k < 128 {
        basis[k] = cur;
        cur = gf_mul_x_const(cur);
        k += 1;
    }
    build_nibble_table(&basis)
}

/// Nibble-sliced multiplication LUT for `T1 = flat(2)` (8 KiB in `.rodata`).
pub(crate) static MUL_T1_NIBBLE: [[u128; 16]; 32] = build_const_mul_nibble_table(T1);

/// Nibble-sliced multiplication LUT for `T2 = flat(4)` (8 KiB in `.rodata`).
pub(crate) static MUL_T2_NIBBLE: [[u128; 16]; 32] = build_const_mul_nibble_table(T2);

/// Nibble-sliced multiplication LUTs for `E[0..4]` (4 x 8 KiB = 32 KiB in `.rodata`).
pub(crate) static MUL_E_NIBBLE: [[[u128; 16]; 32]; STATE_SIZE] = [
    build_const_mul_nibble_table(E[0]),
    build_const_mul_nibble_table(E[1]),
    build_const_mul_nibble_table(E[2]),
    build_const_mul_nibble_table(E[3]),
];

// Compile-time algebraic proof that factored `mds_full` (T1, T2) and `mds_partial` (E[0..4]) match
// the verbatim tower-basis `MDS_FULL` and `MDS_PARTIAL` matrices identically.
const _: () = {
    let expected_full: [[u128; 4]; 4] = [
        [5, 7, 1, 3],
        [4, 6, 1, 1],
        [1, 3, 5, 7],
        [1, 1, 4, 6],
    ];
    let mut i = 0;
    while i < STATE_SIZE {
        let mut j = 0;
        while j < STATE_SIZE {
            assert!(MDS_FULL[i][j] == expected_full[i][j]);
            j += 1;
        }
        i += 1;
    }

    assert!(tower_to_flat_const(1) == 1);
    assert!(tower_to_flat_const(2) == T1);
    assert!(tower_to_flat_const(3) == (1 ^ T1));
    assert!(tower_to_flat_const(4) == T2);
    assert!(tower_to_flat_const(5) == (1 ^ T2));
    assert!(tower_to_flat_const(6) == (T1 ^ T2));
    assert!(tower_to_flat_const(7) == (1 ^ T1 ^ T2));

    let factored_full: [[u128; 4]; 4] = [
        [1 ^ T2, 1 ^ T1 ^ T2, 1, 1 ^ T1],
        [T2, T1 ^ T2, 1, 1],
        [1, 1 ^ T1, 1 ^ T2, 1 ^ T1 ^ T2],
        [1, 1, T2, T1 ^ T2],
    ];
    let mut r = 0;
    while r < STATE_SIZE {
        let mut c = 0;
        while c < STATE_SIZE {
            assert!(tower_to_flat_const(MDS_FULL[r][c]) == factored_full[r][c]);
            c += 1;
        }
        r += 1;
    }

    let expected_diag: [u128; 4] = [0x20, 0x2000, 0x200, 0x800];
    let mut p = 0;
    while p < STATE_SIZE {
        let mut q = 0;
        while q < STATE_SIZE {
            if p == q {
                assert!(MDS_PARTIAL[p][q] == expected_diag[p]);
                assert!((tower_to_flat_const(MDS_PARTIAL[p][q]) ^ 1) == E[p]);
            } else {
                assert!(MDS_PARTIAL[p][q] == 1);
                assert!(tower_to_flat_const(MDS_PARTIAL[p][q]) == 1);
            }
            q += 1;
        }
        p += 1;
    }
};
