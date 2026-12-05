//! Parano1d Poseidon2b constants (tower basis + compile-time derived flat-basis constants).
//!
//! Tower-basis `ROUND_CONSTANTS`, `MDS_FULL`, and `MDS_PARTIAL` copied VERBATIM from
//! `equiv/portable/src/constants.rs` (originally `vendor/parano1d/noid_poseidon2b/src/native/permutation.rs`,
//! file sha256 `3d03be3e9277d307e2f78e157e7d0da553c78d4501da13e66c9d251c6fed34d9`).
//!
//! All flat-basis constants (`T1`, `T2`, `E[0..4]`, `IV_HI_FLAT`, `IV_LO_FLAT`, `DERIVE_TAG_FLAT`,
//! `PAD0_FLAT`, `PAD1_FLAT`, and compact `RC_FULL_PRE`/`RC_PARTIAL`/`RC_FULL_POST`) are derived
//! mechanically at compile time via `tower_to_flat_const`, mirroring `eth/scripts/poseidon/gen.js`.

use crate::basis_tables::tower_to_flat_const;

pub const STATE_SIZE: usize = 4;
pub const F_ROUNDS: usize = 8;
pub const P_ROUNDS: usize = 58;
pub const N_ROUNDS: usize = F_ROUNDS + P_ROUNDS;
pub const HALF_F_ROUNDS: usize = F_ROUNDS / 2;

#[rustfmt::skip]
pub const ROUND_CONSTANTS: [[u128; N_ROUNDS]; STATE_SIZE] = [
    [0x0, 0x1, 0x0, 0x3, 0x7, 0x7, 0x6, 0x6, 0x2, 0x1, 0x7, 0x2, 0x2, 0x3, 0x3, 0x2, 0x6, 0x5, 0x7, 0x5, 0x0, 0x2, 0x2, 0x3, 0x1, 0x5, 0x2, 0x6, 0x1, 0x4, 0x1, 0x0, 0x3, 0x7, 0x2, 0x0, 0x1, 0x2, 0x4, 0x1, 0x0, 0x0, 0x2, 0x5, 0x7, 0x2, 0x0, 0x4, 0x1, 0x5, 0x5, 0x1, 0x2, 0x7, 0x3, 0x1, 0x0, 0x1, 0x3, 0x7, 0x1, 0x6, 0x1, 0x6, 0x6, 0x2],
    [0x3, 0x3, 0x0, 0x6, 0x7, 0x1, 0x1, 0x2, 0x7, 0x3, 0x7, 0x5, 0x7, 0x1, 0x7, 0x3, 0x6, 0x1, 0x7, 0x5, 0x5, 0x5, 0x7, 0x1, 0x6, 0x5, 0x1, 0x2, 0x6, 0x3, 0x5, 0x4, 0x4, 0x6, 0x3, 0x2, 0x3, 0x0, 0x4, 0x1, 0x0, 0x6, 0x1, 0x7, 0x6, 0x7, 0x1, 0x6, 0x4, 0x1, 0x4, 0x0, 0x4, 0x3, 0x4, 0x0, 0x3, 0x0, 0x0, 0x7, 0x3, 0x2, 0x3, 0x5, 0x0, 0x2],
    [0x6, 0x0, 0x5, 0x3, 0x2, 0x5, 0x6, 0x5, 0x6, 0x7, 0x2, 0x7, 0x6, 0x4, 0x1, 0x0, 0x6, 0x3, 0x2, 0x6, 0x2, 0x1, 0x5, 0x3, 0x1, 0x7, 0x7, 0x6, 0x7, 0x1, 0x1, 0x4, 0x4, 0x4, 0x6, 0x2, 0x5, 0x4, 0x0, 0x3, 0x1, 0x4, 0x1, 0x6, 0x1, 0x6, 0x7, 0x7, 0x6, 0x2, 0x7, 0x3, 0x3, 0x3, 0x0, 0x2, 0x6, 0x4, 0x0, 0x0, 0x0, 0x3, 0x1, 0x4, 0x1, 0x5],
    [0x7, 0x1, 0x1, 0x5, 0x1, 0x2, 0x2, 0x7, 0x5, 0x0, 0x5, 0x5, 0x1, 0x4, 0x6, 0x5, 0x2, 0x4, 0x0, 0x1, 0x0, 0x4, 0x6, 0x4, 0x3, 0x7, 0x3, 0x2, 0x4, 0x0, 0x1, 0x6, 0x3, 0x3, 0x2, 0x6, 0x3, 0x4, 0x6, 0x3, 0x2, 0x3, 0x5, 0x1, 0x1, 0x2, 0x4, 0x5, 0x5, 0x6, 0x0, 0x5, 0x5, 0x6, 0x4, 0x1, 0x2, 0x1, 0x5, 0x7, 0x1, 0x3, 0x1, 0x2, 0x2, 0x2],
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
    [0x20,       0x00000001, 0x00000001, 0x00000001],
    [0x00000001, 0x2000,     0x00000001, 0x00000001],
    [0x00000001, 0x00000001, 0x200,      0x00000001],
    [0x00000001, 0x00000001, 0x00000001, 0x800     ],
];

// ------------------------------------------------------------------ factored MDS constants (flat basis)

/// `flat(2)` — used in factored `mds_full`.
pub const T1: u128 = tower_to_flat_const(2);

/// `flat(4)` — used in factored `mds_full`.
pub const T2: u128 = tower_to_flat_const(4);

/// `E[i] = flat(d_i) ^ 1` for `MDS_PARTIAL = diag(d) + all_ones`.
pub const E: [u128; STATE_SIZE] = [
    tower_to_flat_const(MDS_PARTIAL[0][0]) ^ 1,
    tower_to_flat_const(MDS_PARTIAL[1][1]) ^ 1,
    tower_to_flat_const(MDS_PARTIAL[2][2]) ^ 1,
    tower_to_flat_const(MDS_PARTIAL[3][3]) ^ 1,
];

// ------------------------------------------------------------------ sponge domain & pad constants

/// `u64::from_be_bytes(*b"ADDRFIX_")` (`0x414444524649585F`).
pub const ADDRFIX_LABEL: u64 = u64::from_be_bytes(*b"ADDRFIX_");

/// Capacity lane 2 of `Addr(s)` pre-converted to flat basis: `flat(ADDRFIX_LABEL << 64)`.
pub const IV_HI_FLAT: u128 = tower_to_flat_const((ADDRFIX_LABEL as u128) << 64);

/// Capacity lane 3 of `Addr(s)` pre-converted to flat basis: `flat(ADDRFIX_LABEL)`.
pub const IV_LO_FLAT: u128 = tower_to_flat_const(ADDRFIX_LABEL as u128);

/// `"noid-deri"` as a big-endian integer (`equiv/portable/src/lib.rs: DERIVE_TAG`).
pub const DERIVE_TAG: u128 = 0x6E6F69642D64657269;

/// `flat(DERIVE_TAG)` for `Derive(m, index)` staying in flat basis across permutations.
pub const DERIVE_TAG_FLAT: u128 = tower_to_flat_const(DERIVE_TAG);

/// `flat(0x80)` (Derive padding byte 0, lane 0).
pub const PAD0_FLAT: u128 = tower_to_flat_const(0x80);

/// `flat(1 << 120)` (Derive padding byte 31, lane 1).
pub const PAD1_FLAT: u128 = tower_to_flat_const(1u128 << 120);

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
pub static RC_FULL_PRE: [[u128; STATE_SIZE]; HALF_F_ROUNDS] = build_rc_full_pre();

/// Flat-basis round constants for partial rounds 4..62 (lane 0 only, 928 bytes in `.rodata`).
pub static RC_PARTIAL: [u128; P_ROUNDS] = build_rc_partial();

/// Flat-basis round constants for final full rounds 62..66 (`[round - 62][lane]`, 256 bytes in `.rodata`).
pub static RC_FULL_POST: [[u128; STATE_SIZE]; HALF_F_ROUNDS] = build_rc_full_post();

/// Exact `.rodata` byte size of the compact flat-basis round constant tables (90 x 16 = 1,440 bytes).
pub const ROUND_CONSTANTS_RODATA_BYTES: usize =
    core::mem::size_of::<[[u128; STATE_SIZE]; HALF_F_ROUNDS]>() * 2
        + core::mem::size_of::<[u128; P_ROUNDS]>();

// Compile-time assertions verifying the exact matrix shapes required by the factored
// `mds_full` and `mds_partial` implementations (mirrors eth/scripts/poseidon/gen.js L51-L59).
const _: () = {
    assert!(STATE_SIZE == 4);
    assert!(F_ROUNDS == 8);
    assert!(P_ROUNDS == 58);
    assert!(N_ROUNDS == 66);
    assert!(ROUND_CONSTANTS_RODATA_BYTES == 1_440);

    // 1. Assert exact MDS_FULL shape [[5,7,1,3],[4,6,1,1],[1,3,5,7],[1,1,4,6]].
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

    // 2. Assert flat-basis linear combinations of {1, T1 = flat(2), T2 = flat(4)} match MDS_FULL_FLAT.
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

    // 3. Assert exact MDS_PARTIAL shape: diag(0x20, 0x2000, 0x200, 0x800) + all_ones.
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
