//! C ABI syscall structs, System/SPL Token v1 instruction wire encoders,
//! sysvar binary parsers, and fixed-size `HtlcEvent` binary serialization.

use core::mem::{align_of, offset_of, size_of};

use sol_htlc::{HtlcError, HtlcEvent, Pubkey};

/// 8-byte aligned static readable buffer in `.rodata` used as a valid VM address for
/// zero-length slices (matches `align_of::<SolSignerSeed>()`).
#[repr(C, align(8))]
pub struct AlignedEmptyAnchor(pub [u8; 8]);

pub static EMPTY_SLICE_ANCHOR: AlignedEmptyAnchor = AlignedEmptyAnchor([0u8; 8]);

/// Account storage overhead used in Solana's `Rent::minimum_balance`.
pub const ACCOUNT_STORAGE_OVERHEAD: u64 = 128;

/// Exact byte size of Solana's `Clock` sysvar struct (`#[repr(C)]`).
pub const CLOCK_SYSVAR_SIZE: usize = 40;

/// Exact byte size of Solana's `Rent` sysvar struct (`#[repr(C)]`).
pub const RENT_SYSVAR_SIZE: usize = 24;

/// C ABI byte slice descriptor (`SolBytes` / `&[u8]` layout on 64-bit sBPF).
#[repr(C)]
#[derive(Clone, Copy)]
pub struct SolBytes {
    pub addr: *const u8,
    pub len: u64,
}

impl SolBytes {
    /// Construct a `SolBytes` descriptor pointing to a valid readable address even when `slice.is_empty()`.
    #[inline]
    pub fn from_slice(slice: &[u8]) -> Self {
        if slice.is_empty() {
            Self {
                addr: EMPTY_SLICE_ANCHOR.0.as_ptr(),
                len: 0,
            }
        } else {
            Self {
                addr: slice.as_ptr(),
                len: slice.len() as u64,
            }
        }
    }
}

/// C ABI PDA signer seed slice (`SolSignerSeed`).
pub type SolSignerSeed = SolBytes;

/// C ABI PDA signer seed list for a single PDA signer (`SolSignerSeeds`).
#[repr(C)]
#[derive(Clone, Copy)]
pub struct SolSignerSeeds {
    pub addr: *const SolSignerSeed,
    pub len: u64,
}

/// Construct a valid zero-signer `SolSignerSeeds` descriptor pointing to `.rodata` rather than
/// a dangling `0x8` slice pointer.
#[inline]
pub fn empty_signer_seeds() -> SolSignerSeeds {
    SolSignerSeeds {
        addr: EMPTY_SLICE_ANCHOR.0.as_ptr() as *const SolSignerSeed,
        len: 0,
    }
}

/// C ABI instruction account meta (`SolAccountMeta`, used by `sol_invoke_signed_c`).
#[repr(C)]
#[derive(Clone, Copy)]
pub struct SolAccountMeta {
    pub pubkey: *const Pubkey,
    pub is_writable: bool,
    pub is_signer: bool,
}

/// C ABI cross-program instruction (`SolInstruction`, used by `sol_invoke_signed_c`).
#[repr(C)]
#[derive(Clone, Copy)]
pub struct SolInstruction {
    pub program_id: *const Pubkey,
    pub accounts: *const SolAccountMeta,
    pub account_len: u64,
    pub data: *const u8,
    pub data_len: u64,
}

/// C ABI account info (`SolAccountInfo`, used by `sol_invoke_signed_c`).
#[repr(C)]
#[derive(Clone, Copy)]
pub struct SolAccountInfo {
    pub key: *mut Pubkey,
    pub lamports: *mut u64,
    pub data_len: u64,
    pub data: *mut u8,
    pub owner: *mut Pubkey,
    pub rent_epoch: u64,
    pub is_signer: bool,
    pub is_writable: bool,
    pub executable: bool,
}

/// Raw `Clock` sysvar layout populated by `sol_get_clock_sysvar`.
#[repr(C)]
#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct RawClock {
    pub slot: u64,
    pub epoch_start_timestamp: i64,
    pub epoch: u64,
    pub leader_schedule_epoch: u64,
    pub unix_timestamp: i64,
}

/// Raw `Rent` sysvar layout populated by `sol_get_rent_sysvar`.
#[repr(C)]
#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct RawRent {
    pub lamports_per_byte_year: u64,
    pub exemption_threshold_bits: u64,
    pub burn_percent: u8,
    pub _pad: [u8; 7],
}

const _: () = {
    assert!(size_of::<SolBytes>() == 16);
    assert!(align_of::<SolBytes>() == 8);
    assert!(size_of::<SolSignerSeeds>() == 16);
    assert!(align_of::<SolSignerSeeds>() == 8);

    assert!(size_of::<SolAccountMeta>() == 16);
    assert!(align_of::<SolAccountMeta>() == 8);
    assert!(offset_of!(SolAccountMeta, pubkey) == 0);
    assert!(offset_of!(SolAccountMeta, is_writable) == 8);
    assert!(offset_of!(SolAccountMeta, is_signer) == 9);

    assert!(size_of::<SolInstruction>() == 40);
    assert!(align_of::<SolInstruction>() == 8);
    assert!(offset_of!(SolInstruction, program_id) == 0);
    assert!(offset_of!(SolInstruction, accounts) == 8);
    assert!(offset_of!(SolInstruction, account_len) == 16);
    assert!(offset_of!(SolInstruction, data) == 24);
    assert!(offset_of!(SolInstruction, data_len) == 32);

    assert!(size_of::<SolAccountInfo>() == 56);
    assert!(align_of::<SolAccountInfo>() == 8);
    assert!(offset_of!(SolAccountInfo, key) == 0);
    assert!(offset_of!(SolAccountInfo, lamports) == 8);
    assert!(offset_of!(SolAccountInfo, data_len) == 16);
    assert!(offset_of!(SolAccountInfo, data) == 24);
    assert!(offset_of!(SolAccountInfo, owner) == 32);
    assert!(offset_of!(SolAccountInfo, rent_epoch) == 40);
    assert!(offset_of!(SolAccountInfo, is_signer) == 48);
    assert!(offset_of!(SolAccountInfo, is_writable) == 49);
    assert!(offset_of!(SolAccountInfo, executable) == 50);

    assert!(size_of::<RawClock>() == CLOCK_SYSVAR_SIZE);
    assert!(align_of::<RawClock>() == 8);
    assert!(offset_of!(RawClock, unix_timestamp) == 32);

    assert!(size_of::<RawRent>() == RENT_SYSVAR_SIZE);
    assert!(align_of::<RawRent>() == 8);
    assert!(offset_of!(RawRent, lamports_per_byte_year) == 0);
    assert!(offset_of!(RawRent, exemption_threshold_bits) == 8);
    assert!(offset_of!(RawRent, burn_percent) == 16);
};

/// Extract `unix_timestamp` (`i64` LE at byte offset `32..40`) from a raw 40-byte `Clock` buffer.
#[inline]
pub fn parse_clock_unix_timestamp(raw: &[u8; CLOCK_SYSVAR_SIZE]) -> i64 {
    i64::from_le_bytes([
        raw[32], raw[33], raw[34], raw[35], raw[36], raw[37], raw[38], raw[39],
    ])
}

/// Compute rent-exempt minimum lamports matching `solana_rent::Rent::minimum_balance(data_len)`.
///
/// Uses checked integer arithmetic `(128 + data_len) * lamports_per_byte_year * 2` on the
/// canonical `exemption_threshold == 2.0` configuration, falling back to checked `f64` multiply
/// for custom cluster thresholds.
pub fn compute_rent_minimum_balance(rent: &RawRent, data_len: usize) -> Result<u64, HtlcError> {
    let data_len_u64 = u64::try_from(data_len).map_err(|_| HtlcError::ArithmeticOverflow)?;
    let total_len = ACCOUNT_STORAGE_OVERHEAD
        .checked_add(data_len_u64)
        .ok_or(HtlcError::ArithmeticOverflow)?;
    let per_year = total_len
        .checked_mul(rent.lamports_per_byte_year)
        .ok_or(HtlcError::ArithmeticOverflow)?;

    if rent.exemption_threshold_bits == 2.0_f64.to_bits() {
        per_year
            .checked_mul(2)
            .ok_or(HtlcError::ArithmeticOverflow)
    } else {
        let threshold = f64::from_bits(rent.exemption_threshold_bits);
        if !threshold.is_finite() || threshold < 0.0 {
            return Err(HtlcError::SysvarUnavailable);
        }
        let val = (per_year as f64) * threshold;
        if !val.is_finite() || val < 0.0 || val >= (u64::MAX as f64) {
            return Err(HtlcError::ArithmeticOverflow);
        }
        Ok(val as u64)
    }
}

// ------------------------------------------------------------------ System Program Wire Codecs

/// System Program `CreateAccount` (`tag = 0u32`): `[0..4]=0u32 LE | [4..12]=lamports LE | [12..20]=space LE | [20..52]=owner`.
#[inline]
pub fn encode_system_create_account(lamports: u64, space: u64, owner: &Pubkey) -> [u8; 52] {
    let mut out = [0u8; 52];
    out[0..4].copy_from_slice(&0u32.to_le_bytes());
    out[4..12].copy_from_slice(&lamports.to_le_bytes());
    out[12..20].copy_from_slice(&space.to_le_bytes());
    out[20..52].copy_from_slice(owner);
    out
}

/// System Program `Assign` (`tag = 1u32`): `[0..4]=1u32 LE | [4..36]=owner`.
#[inline]
pub fn encode_system_assign(owner: &Pubkey) -> [u8; 36] {
    let mut out = [0u8; 36];
    out[0..4].copy_from_slice(&1u32.to_le_bytes());
    out[4..36].copy_from_slice(owner);
    out
}

/// System Program `Transfer` (`tag = 2u32`): `[0..4]=2u32 LE | [4..12]=lamports LE`.
#[inline]
pub fn encode_system_transfer(lamports: u64) -> [u8; 12] {
    let mut out = [0u8; 12];
    out[0..4].copy_from_slice(&2u32.to_le_bytes());
    out[4..12].copy_from_slice(&lamports.to_le_bytes());
    out
}

/// System Program `Allocate` (`tag = 8u32`): `[0..4]=8u32 LE | [4..12]=space LE`.
#[inline]
pub fn encode_system_allocate(space: u64) -> [u8; 12] {
    let mut out = [0u8; 12];
    out[0..4].copy_from_slice(&8u32.to_le_bytes());
    out[4..12].copy_from_slice(&space.to_le_bytes());
    out
}

// ------------------------------------------------------------------ SPL Token v1 Wire Codecs

/// SPL Token v1 `Transfer` (`tag = 3u8`): `[0]=3 | [1..9]=amount LE`.
#[inline]
pub fn encode_spl_transfer(amount: u64) -> [u8; 9] {
    let mut out = [0u8; 9];
    out[0] = 3;
    out[1..9].copy_from_slice(&amount.to_le_bytes());
    out
}

/// SPL Token v1 `CloseAccount` (`tag = 9u8`): `[0]=9`.
#[inline]
pub fn encode_spl_close_account() -> [u8; 1] {
    [9]
}

/// SPL Token v1 `InitializeAccount3` (`tag = 18u8`): `[0]=18 | [1..33]=authority`.
#[inline]
pub fn encode_spl_initialize_account3(authority: &Pubkey) -> [u8; 33] {
    let mut out = [0u8; 33];
    out[0] = 18;
    out[1..33].copy_from_slice(authority);
    out
}

// ------------------------------------------------------------------ Structured Event Binary Codec

/// 8-byte domain magic prefix for `sol_log_data` HTLC lifecycle events.
pub const EVENT_MAGIC: [u8; 8] = *b"N1DEVT01";

pub const EVENT_TAG_LOCKED: u8 = 0;
pub const EVENT_TAG_CLAIMED: u8 = 1;
pub const EVENT_TAG_REFUNDED: u8 = 2;
pub const EVENT_TAG_CLOSED: u8 = 3;

/// Maximum encoded byte length of any `HtlcEvent` (`Locked`: 8 + 1 + 32*4 + 8 + 32 + 8 = 185 bytes).
pub const MAX_EVENT_BYTES: usize = 185;

/// Encode an `HtlcEvent` into a fixed stack buffer and return the exact byte length written.
pub fn encode_event(event: HtlcEvent, out: &mut [u8; MAX_EVENT_BYTES]) -> usize {
    out[0..8].copy_from_slice(&EVENT_MAGIC);
    match event {
        HtlcEvent::Locked {
            lock_id,
            sender,
            receiver,
            mint,
            amount,
            lock_addr,
            timelock,
        } => {
            out[8] = EVENT_TAG_LOCKED;
            out[9..41].copy_from_slice(&lock_id);
            out[41..73].copy_from_slice(&sender);
            out[73..105].copy_from_slice(&receiver);
            out[105..137].copy_from_slice(&mint);
            out[137..145].copy_from_slice(&amount.to_le_bytes());
            out[145..177].copy_from_slice(&lock_addr);
            out[177..185].copy_from_slice(&timelock.to_le_bytes());
            185
        }
        HtlcEvent::Claimed {
            lock_id,
            receiver,
            secret,
        } => {
            out[8] = EVENT_TAG_CLAIMED;
            out[9..41].copy_from_slice(&lock_id);
            out[41..73].copy_from_slice(&receiver);
            out[73..105].copy_from_slice(&secret);
            105
        }
        HtlcEvent::Refunded { lock_id, sender } => {
            out[8] = EVENT_TAG_REFUNDED;
            out[9..41].copy_from_slice(&lock_id);
            out[41..73].copy_from_slice(&sender);
            73
        }
        HtlcEvent::Closed {
            lock_id,
            sender,
            reclaimed_lamports,
        } => {
            out[8] = EVENT_TAG_CLOSED;
            out[9..41].copy_from_slice(&lock_id);
            out[41..73].copy_from_slice(&sender);
            out[73..81].copy_from_slice(&reclaimed_lamports.to_le_bytes());
            81
        }
    }
}
