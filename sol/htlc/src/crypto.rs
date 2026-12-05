//! Pure `#![no_std]`, zero-heap, zero-unsafe FIPS 180-4 SHA-256 and constant-time helpers.
//!
//! `sha256_slices` hashes the concatenation of arbitrarily many byte slices in streaming mode,
//! matching Solana's `sol_sha256` syscall byte-for-byte.

use crate::constants::{
    Pubkey, ASSOCIATED_TOKEN_PROGRAM_ID, LOCK_ID_DOMAIN, MAX_PDA_SEEDS, MAX_PDA_SEED_LEN,
    PDA_MARKER, SPL_TOKEN_PROGRAM_ID,
};

/// Exact byte length of the `lock_id` SHA-256 preimage:
/// `16 (domain) + 32 (sender) + 32 (receiver) + 32 (mint) + 8 (amount LE) + 32 (lock_addr) + 8 (timelock LE) = 160`.
pub const LOCK_ID_PREIMAGE_LEN: usize = 160;

const K: [u32; 64] = [
    0x428a_2f98, 0x7137_4491, 0xb5c0_fbcf, 0xe9b5_dba5, 0x3956_c25b, 0x59f1_11f1, 0x923f_82a4,
    0xab1c_5ed5, 0xd807_aa98, 0x1283_5b01, 0x2431_85be, 0x550c_7dc3, 0x72be_5d74, 0x80de_b1fe,
    0x9bdc_06a7, 0xc19b_f174, 0xe49b_69c1, 0xefbe_4786, 0x0fc1_9dc6, 0x240c_a1cc, 0x2de9_2c6f,
    0x4a74_84aa, 0x5cb0_a9dc, 0x76f9_88da, 0x983e_5152, 0xa831_c66d, 0xb003_27c8, 0xbf59_7fc7,
    0xc6e0_0bf3, 0xd5a7_9147, 0x06ca_6351, 0x1429_2967, 0x27b7_0a85, 0x2e1b_2138, 0x4d2c_6dfc,
    0x5338_0d13, 0x650a_7354, 0x766a_0abb, 0x81c2_c92e, 0x9272_2c85, 0xa2bf_e8a1, 0xa81a_664b,
    0xc24b_8b70, 0xc76c_51a3, 0xd192_e819, 0xd699_0624, 0xf40e_3585, 0x106a_a070, 0x19a4_c116,
    0x1e37_6c08, 0x2748_774c, 0x34b0_bcb5, 0x391c_0cb3, 0x4ed8_aa4a, 0x5b9c_ca4f, 0x682e_6ff3,
    0x748f_82ee, 0x78a5_636f, 0x84c8_7814, 0x8cc7_0208, 0x90be_fffa, 0xa450_6ceb, 0xbef9_a3f7,
    0xc671_78f2,
];

const H0: [u32; 8] = [
    0x6a09_e667, 0xbb67_ae85, 0x3c6e_f372, 0xa54f_f53a, 0x510e_527f, 0x9b05_688c, 0x1f83_d9ab,
    0x5be0_cd19,
];

fn compress(h: &mut [u32; 8], block: &[u8; 64]) {
    let mut w = [0u32; 64];
    let mut i = 0;
    while i < 16 {
        let j = i * 4;
        w[i] = u32::from_be_bytes([block[j], block[j + 1], block[j + 2], block[j + 3]]);
        i += 1;
    }
    while i < 64 {
        let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
        let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
        w[i] = w[i - 16]
            .wrapping_add(s0)
            .wrapping_add(w[i - 7])
            .wrapping_add(s1);
        i += 1;
    }

    let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = *h;
    let mut r = 0;
    while r < 64 {
        let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
        let ch = (e & f) ^ ((!e) & g);
        let t1 = hh
            .wrapping_add(s1)
            .wrapping_add(ch)
            .wrapping_add(K[r])
            .wrapping_add(w[r]);
        let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
        let maj = (a & b) ^ (a & c) ^ (b & c);
        let t2 = s0.wrapping_add(maj);

        hh = g;
        g = f;
        f = e;
        e = d.wrapping_add(t1);
        d = c;
        c = b;
        b = a;
        a = t1.wrapping_add(t2);
        r += 1;
    }

    h[0] = h[0].wrapping_add(a);
    h[1] = h[1].wrapping_add(b);
    h[2] = h[2].wrapping_add(c);
    h[3] = h[3].wrapping_add(d);
    h[4] = h[4].wrapping_add(e);
    h[5] = h[5].wrapping_add(f);
    h[6] = h[6].wrapping_add(g);
    h[7] = h[7].wrapping_add(hh);
}

/// Pure Rust FIPS 180-4 SHA-256 over a sequence of slices (matching Solana's `sol_sha256` syscall).
pub fn sha256_slices(slices: &[&[u8]]) -> [u8; 32] {
    let mut h = H0;
    let mut buf = [0u8; 64];
    let mut buf_len: usize = 0;
    let mut total_bytes: u64 = 0;

    for &slice in slices {
        total_bytes = total_bytes.wrapping_add(slice.len() as u64);
        let mut offset = 0usize;

        // Fill partial buffer first if non-empty.
        if buf_len > 0 {
            let need = 64 - buf_len;
            let take = if slice.len() < need {
                slice.len()
            } else {
                need
            };
            buf[buf_len..buf_len + take].copy_from_slice(&slice[..take]);
            buf_len += take;
            offset += take;
            if buf_len == 64 {
                compress(&mut h, &buf);
                buf_len = 0;
            }
        }

        // Compress full 64-byte blocks directly.
        while slice.len() - offset >= 64 {
            let mut blk = [0u8; 64];
            blk.copy_from_slice(&slice[offset..offset + 64]);
            compress(&mut h, &blk);
            offset += 64;
        }

        // Buffer trailing bytes (< 64).
        let rem = slice.len() - offset;
        if rem > 0 {
            buf[..rem].copy_from_slice(&slice[offset..]);
            buf_len = rem;
        }
    }

    // FIPS 180-4 padding: 0x80, zero bytes, then 64-bit big-endian bit length.
    buf[buf_len] = 0x80;
    buf_len += 1;
    let mut z = buf_len;
    while z < 64 {
        buf[z] = 0;
        z += 1;
    }

    if buf_len > 56 {
        compress(&mut h, &buf);
        buf = [0u8; 64];
    }

    let bit_len = total_bytes.wrapping_mul(8);
    buf[56..64].copy_from_slice(&bit_len.to_be_bytes());
    compress(&mut h, &buf);

    let mut out = [0u8; 32];
    let mut i = 0;
    while i < 8 {
        out[4 * i..4 * i + 4].copy_from_slice(&h[i].to_be_bytes());
        i += 1;
    }
    out
}

/// Convenience wrapper for hashing a single slice with FIPS 180-4 SHA-256.
#[inline]
pub fn sha256(data: &[u8]) -> [u8; 32] {
    sha256_slices(&[data])
}

/// Constant-time equality comparison for 32-byte digests and keys.
#[inline(never)]
pub fn ct_eq32(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff = 0u8;
    let mut i = 0;
    while i < 32 {
        diff |= a[i] ^ b[i];
        i += 1;
    }
    core::hint::black_box(diff) == 0
}

/// Compute the deterministic 32-byte `lock_id` using a caller-supplied SHA-256 implementation
/// (allowing on-chain sBPF code to supply the `sol_sha256` syscall while offline code uses `sha256_slices`).
///
/// Exact 160-byte preimage:
/// `LOCK_ID_DOMAIN (16) || sender (32) || receiver (32) || mint (32) || amount_le (8) || lock_addr (32) || timelock_le (8)`
pub fn compute_lock_id_with<F>(
    sha256_fn: F,
    sender: &Pubkey,
    receiver: &Pubkey,
    mint: &Pubkey,
    amount: u64,
    lock_addr: &[u8; 32],
    timelock: i64,
) -> [u8; 32]
where
    F: Fn(&[&[u8]]) -> [u8; 32],
{
    let amount_le = amount.to_le_bytes();
    let timelock_le = timelock.to_le_bytes();
    sha256_fn(&[
        LOCK_ID_DOMAIN,
        sender,
        receiver,
        mint,
        &amount_le,
        lock_addr,
        &timelock_le,
    ])
}

/// Compute `lock_id` using the built-in pure Rust `sha256_slices`.
#[inline]
pub fn compute_lock_id(
    sender: &Pubkey,
    receiver: &Pubkey,
    mint: &Pubkey,
    amount: u64,
    lock_addr: &[u8; 32],
    timelock: i64,
) -> [u8; 32] {
    compute_lock_id_with(
        sha256_slices,
        sender,
        receiver,
        mint,
        amount,
        lock_addr,
        timelock,
    )
}

// ------------------------------------------------------------------ Ed25519 Curve Check & PDA/ATA

/// 51-bit limb mask for radix-2^51 arithmetic modulo `p = 2^255 - 19`.
const MASK51: u64 = (1u64 << 51) - 1;

/// Twisted Edwards constant `d = -121665 * 121666^(-1) mod (2^255 - 19)` in little-endian bytes.
/// Big-endian hex: `0x52036cee2b6ffe738cc740797779e89800700a4d4141d8ab75eb4dca135978a3`.
const EDWARDS_D_BYTES: [u8; 32] = [
    0xa3, 0x78, 0x59, 0x13, 0xca, 0x4d, 0xeb, 0x75, 0xab, 0xd8, 0x41, 0x41, 0x4d, 0x0a, 0x70, 0x00,
    0x98, 0xe8, 0x79, 0x77, 0x79, 0x40, 0xc7, 0x8c, 0x73, 0xfe, 0x6f, 0x2b, 0xee, 0x6c, 0x03, 0x52,
];

/// Field element in `F_p`, `p = 2^255 - 19`, represented in radix-2^51 canonical form `[u64; 5]`.
#[derive(Clone, Copy, PartialEq, Eq)]
struct Fe([u64; 5]);

impl Fe {
    const ZERO: Self = Self([0, 0, 0, 0, 0]);
    const ONE: Self = Self([1, 0, 0, 0, 0]);

    #[inline]
    const fn load8_le(bytes: &[u8; 32], off: usize) -> u64 {
        u64::from_le_bytes([
            bytes[off],
            bytes[off + 1],
            bytes[off + 2],
            bytes[off + 3],
            bytes[off + 4],
            bytes[off + 5],
            bytes[off + 6],
            bytes[off + 7],
        ])
    }

    /// Decode a little-endian 32-byte coordinate clearing bit 255 and reducing canonically `mod p`,
    /// matching `curve25519-dalek` `FieldElement51::from_bytes`.
    #[inline]
    const fn from_bytes(bytes: &[u8; 32]) -> Self {
        let h0 = Self::load8_le(bytes, 0) & MASK51;
        let h1 = (Self::load8_le(bytes, 6) >> 3) & MASK51;
        let h2 = (Self::load8_le(bytes, 12) >> 6) & MASK51;
        let h3 = (Self::load8_le(bytes, 19) >> 1) & MASK51;
        // Bits 204..255; `& MASK51` clears bit 255 identically to `bytes[31] & 0x7f`.
        let h4 = (Self::load8_le(bytes, 24) >> 12) & MASK51;
        Self([h0, h1, h2, h3, h4]).reduce()
    }

    /// Canonical reduction into `[0, p - 1]` (all limbs `< 2^51`, value `< 2^255 - 19`).
    #[inline]
    const fn reduce(self) -> Self {
        let mut h = self.0;
        let c0 = h[0] >> 51;
        h[0] &= MASK51;
        h[1] += c0;
        let c1 = h[1] >> 51;
        h[1] &= MASK51;
        h[2] += c1;
        let c2 = h[2] >> 51;
        h[2] &= MASK51;
        h[3] += c2;
        let c3 = h[3] >> 51;
        h[3] &= MASK51;
        h[4] += c3;
        let c4 = h[4] >> 51;
        h[4] &= MASK51;
        h[0] += c4 * 19;

        let c0 = h[0] >> 51;
        h[0] &= MASK51;
        h[1] += c0;
        let c1 = h[1] >> 51;
        h[1] &= MASK51;
        h[2] += c1;
        let c2 = h[2] >> 51;
        h[2] &= MASK51;
        h[3] += c2;
        let c3 = h[3] >> 51;
        h[3] &= MASK51;
        h[4] += c3;
        let c4 = h[4] >> 51;
        h[4] &= MASK51;
        h[0] += c4 * 19;

        // Constant-time subtraction of `p` iff `h >= p` (i.e., `h + 19 >= 2^255`).
        let mut q = (h[0] + 19) >> 51;
        q = (h[1] + q) >> 51;
        q = (h[2] + q) >> 51;
        q = (h[3] + q) >> 51;
        q = (h[4] + q) >> 51;

        h[0] += 19 * q;
        let c0 = h[0] >> 51;
        h[0] &= MASK51;
        h[1] += c0;
        let c1 = h[1] >> 51;
        h[1] &= MASK51;
        h[2] += c1;
        let c2 = h[2] >> 51;
        h[2] &= MASK51;
        h[3] += c2;
        let c3 = h[3] >> 51;
        h[3] &= MASK51;
        h[4] += c3;
        h[4] &= MASK51;

        Self(h)
    }

    #[inline]
    fn add(self, rhs: Self) -> Self {
        Self([
            self.0[0] + rhs.0[0],
            self.0[1] + rhs.0[1],
            self.0[2] + rhs.0[2],
            self.0[3] + rhs.0[3],
            self.0[4] + rhs.0[4],
        ])
        .reduce()
    }

    #[inline]
    fn sub(self, rhs: Self) -> Self {
        // Add 2*p limb-wise so every difference is strictly positive without underflow.
        const TWO_P0: u64 = 2 * (MASK51 - 18);
        const TWO_PN: u64 = 2 * MASK51;
        Self([
            self.0[0] + TWO_P0 - rhs.0[0],
            self.0[1] + TWO_PN - rhs.0[1],
            self.0[2] + TWO_PN - rhs.0[2],
            self.0[3] + TWO_PN - rhs.0[3],
            self.0[4] + TWO_PN - rhs.0[4],
        ])
        .reduce()
    }

    #[inline]
    fn neg(self) -> Self {
        Self::ZERO.sub(self)
    }

    #[inline]
    fn mul(self, rhs: Self) -> Self {
        let a = self.0;
        let b = rhs.0;

        let a0 = a[0] as u128;
        let a1 = a[1] as u128;
        let a2 = a[2] as u128;
        let a3 = a[3] as u128;
        let a4 = a[4] as u128;

        let b0 = b[0] as u128;
        let b1 = b[1] as u128;
        let b2 = b[2] as u128;
        let b3 = b[3] as u128;
        let b4 = b[4] as u128;

        let b1_19 = b1 * 19;
        let b2_19 = b2 * 19;
        let b3_19 = b3 * 19;
        let b4_19 = b4 * 19;

        let mut t0 = a0 * b0 + a1 * b4_19 + a2 * b3_19 + a3 * b2_19 + a4 * b1_19;
        let mut t1 = a0 * b1 + a1 * b0 + a2 * b4_19 + a3 * b3_19 + a4 * b2_19;
        let mut t2 = a0 * b2 + a1 * b1 + a2 * b0 + a3 * b4_19 + a4 * b3_19;
        let mut t3 = a0 * b3 + a1 * b2 + a2 * b1 + a3 * b0 + a4 * b4_19;
        let mut t4 = a0 * b4 + a1 * b3 + a2 * b2 + a3 * b1 + a4 * b0;

        let mask = MASK51 as u128;
        t1 += t0 >> 51;
        t0 &= mask;
        t2 += t1 >> 51;
        t1 &= mask;
        t3 += t2 >> 51;
        t2 &= mask;
        t4 += t3 >> 51;
        t3 &= mask;
        t0 += (t4 >> 51) * 19;
        t4 &= mask;
        t1 += t0 >> 51;
        t0 &= mask;

        Self([t0 as u64, t1 as u64, t2 as u64, t3 as u64, t4 as u64]).reduce()
    }

    #[inline]
    fn square(self) -> Self {
        self.mul(self)
    }

    /// Compute `self^((p - 5) / 8) = self^(2^252 - 3) mod p`.
    /// Binary expansion of `2^252 - 3` has 252 bits: all `1` except bit 1 which is `0`.
    fn pow_p58(self) -> Self {
        let mut acc = Self::ONE;
        let mut bit: i32 = 251;
        while bit >= 0 {
            acc = acc.square();
            if bit != 1 {
                acc = acc.mul(self);
            }
            bit -= 1;
        }
        acc
    }

    #[inline]
    fn ct_eq(self, rhs: Self) -> bool {
        let diff = (self.0[0] ^ rhs.0[0])
            | (self.0[1] ^ rhs.0[1])
            | (self.0[2] ^ rhs.0[2])
            | (self.0[3] ^ rhs.0[3])
            | (self.0[4] ^ rhs.0[4]);
        core::hint::black_box(diff) == 0
    }
}

const EDWARDS_D: Fe = Fe::from_bytes(&EDWARDS_D_BYTES);

/// Exact `curve25519-dalek` `CompressedEdwardsY::decompress().is_some()` parity check
/// (identical to Solana's `Pubkey::is_on_curve` / `bytes_are_curve_point` and `sol/src/ed25519.js`).
///
/// Clears bit 255, reduces `y mod p`, computes `u = y^2 - 1` and `v = d*y^2 + 1`,
/// computes `x_0 = u * v^3 * (u * v^7)^((p - 5) / 8) mod p`, and returns `true` iff
/// `v * x_0^2 == u (mod p)` or `v * x_0^2 == -u (mod p)`.
pub fn is_on_ed25519_curve(bytes: &[u8; 32]) -> bool {
    let y = Fe::from_bytes(bytes);
    let y2 = y.square();
    let u = y2.sub(Fe::ONE);
    let v = EDWARDS_D.mul(y2).add(Fe::ONE);

    let v2 = v.square();
    let v3 = v2.mul(v);
    let v6 = v3.square();
    let v7 = v6.mul(v);

    let uv3 = u.mul(v3);
    let uv7 = u.mul(v7);
    let x0 = uv3.mul(uv7.pow_p58());

    let check = v.mul(x0.square());
    check.ct_eq(u) || check.ct_eq(u.neg())
}

/// Derive a Solana Program Derived Address from complete seeds (including bump).
///
/// Enforces Solana's exact limits (`seeds.len() <= 16`, each seed `<= 32` bytes), computes
/// `sha256(seeds... || program_id || b"ProgramDerivedAddress")`, and returns `Some(pubkey)`
/// iff the resulting 32-byte digest does NOT lie on the Ed25519 curve.
pub fn create_program_address(seeds: &[&[u8]], program_id: &Pubkey) -> Option<Pubkey> {
    if seeds.len() > MAX_PDA_SEEDS {
        return None;
    }
    let mut slices: [&[u8]; MAX_PDA_SEEDS + 2] = [&[]; MAX_PDA_SEEDS + 2];
    let mut i = 0;
    while i < seeds.len() {
        if seeds[i].len() > MAX_PDA_SEED_LEN {
            return None;
        }
        slices[i] = seeds[i];
        i += 1;
    }
    slices[seeds.len()] = program_id.as_slice();
    slices[seeds.len() + 1] = PDA_MARKER;

    let candidate = sha256_slices(&slices[..seeds.len() + 2]);
    if is_on_ed25519_curve(&candidate) {
        None
    } else {
        Some(candidate)
    }
}

/// Find the canonical Solana Program Derived Address by searching `bump` from `255` down to `0`.
///
/// Rejects `seeds.len() >= 16` or any seed longer than 32 bytes immediately.
pub fn find_program_address(seeds: &[&[u8]], program_id: &Pubkey) -> Option<(Pubkey, u8)> {
    if seeds.len() >= MAX_PDA_SEEDS {
        return None;
    }
    let mut i = 0;
    while i < seeds.len() {
        if seeds[i].len() > MAX_PDA_SEED_LEN {
            return None;
        }
        i += 1;
    }

    let mut bump: u8 = 255;
    loop {
        let bump_seed = [bump];
        let mut full_seeds: [&[u8]; MAX_PDA_SEEDS] = [&[]; MAX_PDA_SEEDS];
        let mut j = 0;
        while j < seeds.len() {
            full_seeds[j] = seeds[j];
            j += 1;
        }
        full_seeds[seeds.len()] = &bump_seed;
        if let Some(pda) = create_program_address(&full_seeds[..seeds.len() + 1], program_id) {
            return Some((pda, bump));
        }
        if bump == 0 {
            return None;
        }
        bump -= 1;
    }
}

/// Derive the canonical SPL Token v1 Associated Token Account (ATA) PDA:
/// `find_program_address(&[owner, &SPL_TOKEN_PROGRAM_ID, mint], &ASSOCIATED_TOKEN_PROGRAM_ID)`.
#[inline]
pub fn find_associated_token_address(owner: &Pubkey, mint: &Pubkey) -> Option<(Pubkey, u8)> {
    find_program_address(
        &[owner.as_slice(), SPL_TOKEN_PROGRAM_ID.as_slice(), mint.as_slice()],
        &ASSOCIATED_TOKEN_PROGRAM_ID,
    )
}
