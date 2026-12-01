//! Pinned Solana program/mint IDs, zero-dependency Base58 32-byte codec, cluster allowlist,
//! domain separators, and off-chain public test-vector safety helper.

use core::fmt;

use crate::crypto::ct_eq32;
use crate::error::HtlcError;

/// Canonical 32-byte Solana public key / address.
pub type Pubkey = [u8; 32];

/// Bitcoin / Solana Base58 alphabet.
pub const BASE58_ALPHABET: &[u8; 58] =
    b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/// Maximum ASCII byte length of a Base58-encoded 32-byte Solana pubkey (`ceil(256 / log2(58)) = 44`).
pub const BASE58_PUBKEY_MAX_LEN: usize = 44;

/// Fixed-capacity `#![no_std]` stack buffer holding a canonical Base58-encoded 32-byte pubkey.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Base58Pubkey {
    buf: [u8; BASE58_PUBKEY_MAX_LEN],
    len: u8,
}

impl Base58Pubkey {
    /// View the encoded Base58 pubkey as a `&str`.
    #[inline]
    pub fn as_str(&self) -> &str {
        // Every byte written into `buf[..len]` comes exclusively from ASCII `BASE58_ALPHABET`.
        match core::str::from_utf8(&self.buf[..self.len as usize]) {
            Ok(s) => s,
            Err(_) => "",
        }
    }

    /// View the encoded Base58 pubkey bytes.
    #[inline]
    pub fn as_bytes(&self) -> &[u8] {
        &self.buf[..self.len as usize]
    }

    /// Byte length of the encoded Base58 string (`32..=44`).
    #[inline]
    pub const fn len(&self) -> usize {
        self.len as usize
    }

    /// Returns `false` for all valid encoded pubkeys.
    #[inline]
    pub const fn is_empty(&self) -> bool {
        self.len == 0
    }
}

impl AsRef<str> for Base58Pubkey {
    #[inline]
    fn as_ref(&self) -> &str {
        self.as_str()
    }
}

impl fmt::Display for Base58Pubkey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl fmt::Debug for Base58Pubkey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Base58Pubkey({:?})", self.as_str())
    }
}

impl PartialEq<str> for Base58Pubkey {
    #[inline]
    fn eq(&self, other: &str) -> bool {
        self.as_str() == other
    }
}

impl PartialEq<&str> for Base58Pubkey {
    #[inline]
    fn eq(&self, other: &&str) -> bool {
        self.as_str() == *other
    }
}

#[inline]
const fn base58_digit(b: u8) -> Option<u8> {
    match b {
        b'1'..=b'9' => Some(b - b'1'),
        b'A'..=b'H' => Some(9 + (b - b'A')),
        b'J'..=b'N' => Some(17 + (b - b'J')),
        b'P'..=b'Z' => Some(22 + (b - b'P')),
        b'a'..=b'k' => Some(33 + (b - b'a')),
        b'm'..=b'z' => Some(44 + (b - b'm')),
        _ => None,
    }
}

/// Core `const fn` Base58 decoder for exact 32-byte Solana pubkeys.
///
/// Enforces canonical bijective Base58 representation:
/// - Rejects empty input, invalid characters (`0`, `O`, `I`, `l`, whitespace, non-ASCII).
/// - Rejects values overflowing 256 bits (> 32 bytes).
/// - Rejects under-length or over-length encodings (leading `'1'` count + minimal big-endian byte
///   length of the remaining integer MUST equal exactly 32).
const fn decode_base58_32_const_result(s: &str) -> Result<Pubkey, u8> {
    let bytes = s.as_bytes();
    let n = bytes.len();
    if n == 0 || n > BASE58_PUBKEY_MAX_LEN {
        return Err(1);
    }

    let mut zeros = 0usize;
    while zeros < n && bytes[zeros] == b'1' {
        zeros += 1;
    }
    if zeros > 32 {
        return Err(2);
    }

    // All-'1' string decodes to `zeros` zero bytes; valid 32-byte key iff `zeros == 32`.
    if zeros == n {
        if zeros == 32 {
            return Ok([0u8; 32]);
        } else {
            return Err(3);
        }
    }

    // Decode `bytes[zeros..]` into big-endian `out: [u8; 32]`.
    let mut out = [0u8; 32];
    let mut i = zeros;
    while i < n {
        let digit = match base58_digit(bytes[i]) {
            Some(d) => d as u32,
            None => return Err(4),
        };
        let mut carry = digit;
        let mut j = 32usize;
        while j > 0 {
            j -= 1;
            carry += (out[j] as u32) * 58;
            out[j] = (carry & 0xff) as u8;
            carry >>= 8;
        }
        if carry != 0 {
            // Integer >= 2^256 (overflows 32 bytes).
            return Err(5);
        }
        i += 1;
    }

    // Find first non-zero byte (guaranteed < 32 since `bytes[zeros] != b'1'`).
    let mut first_nz = 0usize;
    while first_nz < 32 && out[first_nz] == 0 {
        first_nz += 1;
    }

    // Decoded byte length is `zeros + (32 - first_nz)`, which equals 32 iff `first_nz == zeros`.
    if first_nz != zeros {
        return Err(6);
    }

    Ok(out)
}

/// Compile-time Base58 decoder for pinned 32-byte Solana pubkeys.
///
/// Panics at compile time if `s` is not a valid canonical Base58-encoded 32-byte pubkey.
pub const fn decode_pubkey_const(s: &str) -> Pubkey {
    match decode_base58_32_const_result(s) {
        Ok(pk) => pk,
        Err(_) => panic!("invalid Base58 32-byte Solana pubkey"),
    }
}

/// Runtime Base58 decoder for exact 32-byte Solana pubkeys (zero heap, zero panic).
#[inline]
pub fn decode_base58_32(s: &str) -> Result<Pubkey, HtlcError> {
    match decode_base58_32_const_result(s) {
        Ok(pk) => Ok(pk),
        Err(_) => Err(HtlcError::InvalidBase58),
    }
}

/// Zero-heap Base58 encoder for exact 32-byte Solana pubkeys.
pub const fn encode_base58_32(key: &Pubkey) -> Base58Pubkey {
    let mut zeros = 0usize;
    while zeros < 32 && key[zeros] == 0 {
        zeros += 1;
    }

    let mut out = [0u8; BASE58_PUBKEY_MAX_LEN];
    let mut z = 0usize;
    while z < zeros {
        out[z] = b'1';
        z += 1;
    }

    if zeros == 32 {
        return Base58Pubkey { buf: out, len: 32 };
    }

    // Repeated base-58 division on `num[start..32]` produces digits least-significant first.
    let mut num = *key;
    let mut start = zeros;
    let mut rev_digits = [0u8; BASE58_PUBKEY_MAX_LEN];
    let mut dlen = 0usize;

    while start < 32 {
        let mut rem = 0u32;
        let mut i = start;
        while i < 32 {
            let cur = (rem << 8) | (num[i] as u32);
            num[i] = (cur / 58) as u8;
            rem = cur % 58;
            i += 1;
        }
        rev_digits[dlen] = BASE58_ALPHABET[rem as usize];
        dlen += 1;
        while start < 32 && num[start] == 0 {
            start += 1;
        }
    }

    let mut k = 0usize;
    while k < dlen {
        out[zeros + k] = rev_digits[dlen - 1 - k];
        k += 1;
    }

    Base58Pubkey {
        buf: out,
        len: (zeros + dlen) as u8,
    }
}

// ------------------------------------------------------------------ Pinned Solana IDs

/// Solana System Program (`11111111111111111111111111111111`).
pub const SYSTEM_PROGRAM_ID: Pubkey = [0u8; 32];

/// Sentinel mint representing native SOL lamports held directly in `escrow_pda` (NOT wSOL!).
pub const NATIVE_SOL_MINT: Pubkey = [0u8; 32];

/// SPL Token v1 Program (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`).
pub const SPL_TOKEN_PROGRAM_ID: Pubkey =
    decode_pubkey_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

/// SPL Token-2022 Program (`TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb`) — explicitly rejected!
pub const SPL_TOKEN_2022_PROGRAM_ID: Pubkey =
    decode_pubkey_const("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");

/// Solana BPF Loader Upgradeable Program (`BPFLoaderUpgradeab1e11111111111111111111111`).
pub const BPF_LOADER_UPGRADEABLE_ID: Pubkey =
    decode_pubkey_const("BPFLoaderUpgradeab1e11111111111111111111111");

/// Solana Associated Token Account Program (`ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL`).
pub const ASSOCIATED_TOKEN_PROGRAM_ID: Pubkey =
    decode_pubkey_const("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

/// Solana Compute Budget Program (`ComputeBudget111111111111111111111111111111`).
pub const COMPUTE_BUDGET_PROGRAM_ID: Pubkey =
    decode_pubkey_const("ComputeBudget111111111111111111111111111111");

/// Maximum number of seeds permitted in Solana `create_program_address`.
pub const MAX_PDA_SEEDS: usize = 16;

/// Maximum byte length of a single Solana PDA seed.
pub const MAX_PDA_SEED_LEN: usize = 32;

/// Solana Mainnet-Beta USDT mint (`Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB`, 6 decimals).
pub const MAINNET_USDT_MINT: Pubkey =
    decode_pubkey_const("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB");

/// Solana Mainnet-Beta USDC mint (`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`, 6 decimals).
pub const MAINNET_USDC_MINT: Pubkey =
    decode_pubkey_const("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");

/// Solana Devnet USDC mint (`4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`, 6 decimals).
pub const DEVNET_USDC_MINT: Pubkey =
    decode_pubkey_const("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");

// Compile-time self-check that `SYSTEM_PROGRAM_ID` matches Base58 `"11111111111111111111111111111111"`.
const _: () = {
    let decoded = decode_pubkey_const("11111111111111111111111111111111");
    let mut i = 0;
    while i < 32 {
        assert!(decoded[i] == SYSTEM_PROGRAM_ID[i]);
        i += 1;
    }
};

// ------------------------------------------------------------------ Domain constants

/// 8-byte account magic discriminator written at offset `[0..8]` of every `LockAccount`.
pub const LOCK_ACCOUNT_MAGIC: [u8; 8] = *b"N1DHTLC1";

/// Current `LockAccount` binary schema version.
pub const LOCK_ACCOUNT_VERSION: u8 = 1;

/// 16-byte domain separator prefixed to every `lock_id` SHA-256 preimage.
pub const LOCK_ID_DOMAIN: &[u8] = b"no1d-sol-htlc-v1";

/// PDA seed prefix for `escrow_pda`: `[ESCROW_PDA_SEED, &lock_id]`.
pub const ESCROW_PDA_SEED: &[u8] = b"htlc_v1";

/// PDA seed prefix for SPL `vault_pda`: `[VAULT_PDA_SEED, &lock_id]`.
pub const VAULT_PDA_SEED: &[u8] = b"vault_v1";

/// Standard Solana PDA hash suffix (`b"ProgramDerivedAddress"`).
pub const PDA_MARKER: &[u8] = b"ProgramDerivedAddress";

const _: () = {
    assert!(LOCK_ID_DOMAIN.len() == 16);
};

// ------------------------------------------------------------------ Cluster allowlist policy

/// Compile-time/runtime cluster policy governing which asset mints `InitLock` accepts.
///
/// Defaults to `ClusterPolicy::Mainnet` (fail-closed: only native SOL, Mainnet USDT, Mainnet USDC).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClusterPolicy {
    /// Production Mainnet-Beta: ONLY native SOL, `MAINNET_USDT_MINT`, and `MAINNET_USDC_MINT`.
    Mainnet,
    /// Devnet testing: ONLY native SOL and `DEVNET_USDC_MINT`.
    Devnet,
    /// Localnet / unit testing: native SOL plus at most one explicit test mint.
    Custom { extra_allowed_mint: Option<Pubkey> },
}

impl Default for ClusterPolicy {
    #[inline]
    fn default() -> Self {
        Self::Mainnet
    }
}

impl ClusterPolicy {
    /// Returns `true` iff `mint` is allowed by this cluster policy.
    #[inline]
    pub fn is_mint_allowed(&self, mint: &Pubkey) -> bool {
        if *mint == NATIVE_SOL_MINT {
            return true;
        }
        match self {
            Self::Mainnet => *mint == MAINNET_USDT_MINT || *mint == MAINNET_USDC_MINT,
            Self::Devnet => *mint == DEVNET_USDC_MINT,
            Self::Custom { extra_allowed_mint } => match extra_allowed_mint {
                Some(allowed) => *mint == *allowed,
                None => false,
            },
        }
    }
}

// ------------------------------------------------------------------ Off-chain safety gate

/// Precomputed `sol_poseidon2b::addr_raw(&[0x00; 32])` public test-vector digest.
pub const KAT_ADDR_ALL_ZERO: [u8; 32] = [
    0xce, 0x26, 0xbb, 0x18, 0x40, 0x80, 0x76, 0x45, 0x68, 0xcb, 0xf9, 0xfe, 0xe0, 0x66, 0xc3,
    0xb9, 0x73, 0xe2, 0xe1, 0x43, 0x99, 0x9b, 0x05, 0xbf, 0xe4, 0xaa, 0x4d, 0x7e, 0x84, 0xbe,
    0x50, 0x35,
];

/// Precomputed `sol_poseidon2b::addr_raw(&[0x00, 0x01, ..., 0x1f])` public test-vector digest.
pub const KAT_ADDR_SEQ_00_1F: [u8; 32] = [
    0xf8, 0x18, 0x3d, 0xb2, 0x04, 0xff, 0xb7, 0x65, 0xc7, 0x01, 0x5d, 0x85, 0x1c, 0x17, 0x54,
    0xe4, 0x97, 0x4c, 0x67, 0x5b, 0x97, 0x5c, 0x67, 0x38, 0xd9, 0xf6, 0xd1, 0x38, 0xeb, 0x72,
    0x12, 0xcf,
];

/// Precomputed `sol_poseidon2b::addr_raw(&[0xff; 32])` public test-vector digest.
pub const KAT_ADDR_ALL_FF: [u8; 32] = [
    0x8a, 0x86, 0xbd, 0xfd, 0x34, 0x1e, 0x58, 0x11, 0xd7, 0x6c, 0x35, 0xec, 0x3b, 0x4f, 0x45,
    0x04, 0x5c, 0xad, 0x63, 0x6d, 0xb9, 0x34, 0x8e, 0x15, 0x71, 0xc5, 0x5e, 0x75, 0x43, 0x99,
    0x42, 0x74,
];

/// Precomputed `sol_poseidon2b::addr_raw(&[0x80; 32])` public test-vector digest.
pub const KAT_ADDR_ALL_80: [u8; 32] = [
    0x6d, 0x8e, 0xf9, 0x80, 0x4a, 0x7f, 0xfc, 0xfd, 0x4c, 0xa8, 0xa3, 0xdf, 0xb4, 0xfe, 0x15,
    0xb7, 0x4e, 0x34, 0x21, 0x03, 0x94, 0x65, 0x47, 0x84, 0xb5, 0x41, 0x83, 0x70, 0xc1, 0x90,
    0x80, 0x5b,
];

/// Returns `true` in O(1) (zero Poseidon2b permutations) if `lock_addr` matches a well-known
/// unsafe/public test vector:
/// - `[0u8; 32]` (all-zero address)
/// - [`KAT_ADDR_ALL_ZERO`] (`addr_raw(&[0x00; 32])`)
/// - [`KAT_ADDR_SEQ_00_1F`] (`addr_raw(&[0x00, 0x01, ..., 0x1f])`)
/// - [`KAT_ADDR_ALL_FF`] (`addr_raw(&[0xff; 32])`)
/// - [`KAT_ADDR_ALL_80`] (`addr_raw(&[0x80; 32])`)
///
/// Intended for off-chain wallet/CLI pre-flight safety gates before funding a swap.
/// On-chain `InitLock` strictly rejects `[0u8; 32]` (matching `HTLCPoseidonV2.sol`).
pub fn is_public_test_vector_lock_addr(lock_addr: &[u8; 32]) -> bool {
    ct_eq32(lock_addr, &[0u8; 32])
        || ct_eq32(lock_addr, &KAT_ADDR_ALL_ZERO)
        || ct_eq32(lock_addr, &KAT_ADDR_SEQ_00_1F)
        || ct_eq32(lock_addr, &KAT_ADDR_ALL_FF)
        || ct_eq32(lock_addr, &KAT_ADDR_ALL_80)
}
