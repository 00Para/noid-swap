//! Solana ABI v1 program entrypoint input deserialization (`zero heap`, live pointers).
//!
//! Layout matches `anza-xyz/solana-sdk` `program-entrypoint/src/lib.rs` (`deserialize`) and
//! `solana_input_deserialize_abiv1.py` byte-for-byte:
//! - `[0..8]`: `num_accounts` (`u64` LE; rejected if `> 7` with `HtlcError::InvalidAccountCount`)
//! - Per account `i in 0..num_accounts`:
//!   - `[+0]`: `dup_marker` (`0xff` = non-duplicate; `< i` = duplicate of canonical slot `dup_marker`)
//!   - If duplicate (`dup_marker != 0xff`): `+7` bytes padding, aliases canonical `accounts[dup_marker]`
//!   - If non-duplicate (`dup_marker == 0xff`):
//!     - `[+1]`: `is_signer` (`u8 != 0`)
//!     - `[+2]`: `is_writable` (`u8 != 0`)
//!     - `[+3]`: `executable` (`u8 != 0`)
//!     - `[+4..+8]`: `original_data_len` (`u32` LE, ignored during deserialization)
//!     - `[+8..+40]`: `key` (`Pubkey`)
//!     - `[+40..+72]`: `owner` (`Pubkey`)
//!     - `[+72..+80]`: `lamports` (`u64` LE)
//!     - `[+80..+88]`: `data_len` (`u64` LE)
//!     - `[+88..+88 + data_len]`: `data` (followed by `MAX_PERMITTED_DATA_INCREASE = 10_240` bytes,
//!       then aligned up to `BPF_ALIGN_OF_U128 = 8`)
//!     - `[+aligned..+aligned + 8]`: `rent_epoch` (`u64` LE)
//! - `[+0..+8]`: `ix_len` (`u64` LE)
//! - `[+8..+8 + ix_len]`: `ix_data`
//! - `[+8 + ix_len..+40 + ix_len]`: `program_id` (`Pubkey`, unaligned allowed)

use core::ptr;

use sol_htlc::{HtlcError, Pubkey};

use crate::cpi::SolAccountInfo;

/// Marker byte indicating a canonical (non-duplicate) serialized account in Solana ABI v1.
pub const NON_DUP_MARKER: u8 = 0xff;

/// Maximum bytes an account's data can grow within a single transaction (`10 KiB`).
pub const MAX_PERMITTED_DATA_INCREASE: usize = 10 * 1024;

/// Alignment unit (`8` bytes) used between account data padding and `rent_epoch` in ABI v1.
pub const BPF_ALIGN_OF_U128: usize = 8;

/// Maximum accounts accepted by any `sol-htlc` instruction (SPL `InitLock` uses 7).
pub const MAX_ACCOUNTS: usize = 7;

/// Solana maximum account data length (`10 MiB`).
pub const MAX_ACCOUNT_DATA_LEN: u64 = 10 * 1024 * 1024;

/// Sanity bound on instruction data length (`10 MiB`).
pub const MAX_IX_DATA_LEN: u64 = 10 * 1024 * 1024;

/// Live pointer handle into an account inside the Solana ABI v1 input buffer.
///
/// Storing raw pointers to `owner`, `lamports`, `data_len`, and `data` guarantees that any
/// post-CPI mutation made by `sol_invoke_signed_c` (or direct lamport/close mutation) is
/// immediately visible to subsequent `account_meta` / `with_account_data` reads.
#[derive(Clone, Copy)]
pub struct ParsedAccount {
    pub key: *mut Pubkey,
    pub owner: *mut Pubkey,
    pub lamports: *mut u64,
    pub data_len: *mut u64,
    pub data: *mut u8,
    pub rent_epoch: u64,
    pub is_signer: bool,
    pub is_writable: bool,
    pub executable: bool,
}

impl ParsedAccount {
    pub const EMPTY: Self = Self {
        key: ptr::null_mut(),
        owner: ptr::null_mut(),
        lamports: ptr::null_mut(),
        data_len: ptr::null_mut(),
        data: ptr::null_mut(),
        rent_epoch: 0,
        is_signer: false,
        is_writable: false,
        executable: false,
    };

    /// Build a fresh C ABI `SolAccountInfo` reading the live `*self.data_len`.
    ///
    /// # Safety
    /// Caller must ensure `self` points to valid ABI v1 account fields for the current invocation.
    #[inline]
    pub unsafe fn to_sol_account_info(&self) -> SolAccountInfo {
        // SAFETY: `self.data_len` points to the 8-byte aligned `data_len` slot in the ABI v1 buffer.
        let current_data_len = unsafe { *self.data_len };
        SolAccountInfo {
            key: self.key,
            lamports: self.lamports,
            data_len: current_data_len,
            data: self.data,
            owner: self.owner,
            rent_epoch: self.rent_epoch,
            is_signer: self.is_signer,
            is_writable: self.is_writable,
            executable: self.executable,
        }
    }
}

/// Zero-heap parsed view of the Solana ABI v1 entrypoint buffer.
pub struct ParsedInput<'a> {
    pub accounts: [ParsedAccount; MAX_ACCOUNTS],
    pub num_accounts: usize,
    pub ix_data: &'a [u8],
    pub program_id: Pubkey,
}

impl<'a> ParsedInput<'a> {
    /// Fetch account slot `idx`, returning `HtlcError::InvalidAccountCount` if out of bounds.
    #[inline]
    pub fn account(&self, idx: usize) -> Result<&ParsedAccount, HtlcError> {
        if idx >= self.num_accounts {
            return Err(HtlcError::InvalidAccountCount);
        }
        Ok(&self.accounts[idx])
    }
}

struct RawCursor {
    base: *mut u8,
    offset: usize,
    max_bytes: Option<usize>,
}

impl RawCursor {
    #[inline]
    fn check_advance(&self, len: usize) -> Result<usize, HtlcError> {
        let next = self
            .offset
            .checked_add(len)
            .ok_or(HtlcError::ArithmeticOverflow)?;
        if let Some(max) = self.max_bytes {
            if next > max {
                return Err(HtlcError::InvalidInstructionData);
            }
        }
        Ok(next)
    }

    #[inline]
    unsafe fn cur_ptr(&self) -> *mut u8 {
        // SAFETY: callers always validate `offset` via `check_advance` before dereferencing.
        unsafe { self.base.add(self.offset) }
    }

    #[inline]
    unsafe fn advance(&mut self, len: usize) -> Result<(), HtlcError> {
        self.offset = self.check_advance(len)?;
        Ok(())
    }

    #[inline]
    unsafe fn read_u8(&mut self) -> Result<u8, HtlcError> {
        let next = self.check_advance(1)?;
        // SAFETY: `check_advance(1)` ensures byte is within buffer bounds.
        let v = unsafe { *self.cur_ptr() };
        self.offset = next;
        Ok(v)
    }

    #[inline]
    unsafe fn read_u64_le(&mut self) -> Result<u64, HtlcError> {
        let next = self.check_advance(8)?;
        let mut bytes = [0u8; 8];
        // SAFETY: `check_advance(8)` ensures 8 readable bytes at `cur_ptr()`.
        unsafe {
            ptr::copy_nonoverlapping(self.cur_ptr(), bytes.as_mut_ptr(), 8);
        }
        self.offset = next;
        Ok(u64::from_le_bytes(bytes))
    }
}

/// Deserialize a raw Solana ABI v1 entrypoint pointer into live account handles, instruction
/// slice, and `program_id`.
///
/// # Safety
/// `input` must point to a valid, 8-byte aligned Solana ABI v1 input buffer that stays valid
/// for lifetime `'a`.
pub unsafe fn parse_input<'a>(input: *mut u8) -> Result<ParsedInput<'a>, HtlcError> {
    // SAFETY: upheld by caller contract.
    unsafe { parse_input_with_bound(input, None) }
}

/// Bounds-checked ABI v1 deserializer for an 8-byte aligned host test buffer.
pub fn parse_input_slice<'a>(buf: &'a mut [u8]) -> Result<ParsedInput<'a>, HtlcError> {
    let len = buf.len();
    // SAFETY: `buf` is a live mutable byte slice of length `len`; `parse_input_with_bound` verifies
    // 8-byte alignment and checks every advance against `Some(len)`.
    unsafe { parse_input_with_bound(buf.as_mut_ptr(), Some(len)) }
}

unsafe fn parse_input_with_bound<'a>(
    input: *mut u8,
    max_bytes: Option<usize>,
) -> Result<ParsedInput<'a>, HtlcError> {
    if input.is_null() || (input as usize) % BPF_ALIGN_OF_U128 != 0 {
        return Err(HtlcError::InvalidInstructionData);
    }

    let mut cur = RawCursor {
        base: input,
        offset: 0,
        max_bytes,
    };

    // SAFETY: alignment and nullness checked above; bounds checked inside `RawCursor`.
    let num_accounts_u64 = unsafe { cur.read_u64_le() }?;
    if num_accounts_u64 > MAX_ACCOUNTS as u64 {
        return Err(HtlcError::InvalidAccountCount);
    }
    let num_accounts = num_accounts_u64 as usize;

    let mut accounts = [ParsedAccount::EMPTY; MAX_ACCOUNTS];
    let mut i = 0usize;
    while i < num_accounts {
        // SAFETY: bounds checked by `RawCursor`.
        let dup_marker = unsafe { cur.read_u8() }?;
        if dup_marker == NON_DUP_MARKER {
            // SAFETY: each read/advance checks bounds via `RawCursor`.
            unsafe {
                let is_signer = cur.read_u8()? != 0;
                let is_writable = cur.read_u8()? != 0;
                let executable = cur.read_u8()? != 0;
                // Skip `original_data_len: u32` (4 bytes).
                cur.advance(4)?;

                cur.check_advance(32)?;
                let key = cur.cur_ptr() as *mut Pubkey;
                cur.advance(32)?;

                cur.check_advance(32)?;
                let owner = cur.cur_ptr() as *mut Pubkey;
                cur.advance(32)?;

                cur.check_advance(8)?;
                let lamports = cur.cur_ptr() as *mut u64;
                cur.advance(8)?;

                cur.check_advance(8)?;
                let data_len_ptr = cur.cur_ptr() as *mut u64;
                let data_len_u64 = cur.read_u64_le()?;
                if data_len_u64 > MAX_ACCOUNT_DATA_LEN {
                    return Err(HtlcError::InvalidAccountDataLength);
                }
                let data_len = data_len_u64 as usize;

                let data_pad = data_len
                    .checked_add(MAX_PERMITTED_DATA_INCREASE)
                    .ok_or(HtlcError::ArithmeticOverflow)?;
                cur.check_advance(data_pad)?;
                let data = cur.cur_ptr();
                cur.advance(data_pad)?;

                let align_mask = BPF_ALIGN_OF_U128 - 1;
                let aligned = cur
                    .offset
                    .checked_add(align_mask)
                    .ok_or(HtlcError::ArithmeticOverflow)?
                    & !align_mask;
                cur.advance(aligned - cur.offset)?;

                let rent_epoch = cur.read_u64_le()?;

                accounts[i] = ParsedAccount {
                    key,
                    owner,
                    lamports,
                    data_len: data_len_ptr,
                    data,
                    rent_epoch,
                    is_signer,
                    is_writable,
                    executable,
                };
            }
        } else {
            let dup_idx = dup_marker as usize;
            if dup_idx >= i {
                return Err(HtlcError::InvalidAccountCount);
            }
            // SAFETY: skip 7 alignment pad bytes after non-canonical `dup_marker`.
            unsafe {
                cur.advance(7)?;
            }
            // Alias canonical account pointers so post-CPI reads & DuplicateAccount checks work identically.
            accounts[i] = accounts[dup_idx];
        }
        i += 1;
    }

    // SAFETY: bounds checked by `RawCursor`.
    let ix_len_u64 = unsafe { cur.read_u64_le() }?;
    if ix_len_u64 > MAX_IX_DATA_LEN {
        return Err(HtlcError::InvalidInstructionLength);
    }
    let ix_len = ix_len_u64 as usize;
    cur.check_advance(ix_len)?;

    let ix_data: &'a [u8] = if ix_len == 0 {
        &[]
    } else {
        // SAFETY: `cur.cur_ptr()` points into `ix_len` valid immutable instruction bytes in buffer.
        let slice = unsafe { core::slice::from_raw_parts(cur.cur_ptr(), ix_len) };
        // SAFETY: already verified via `check_advance(ix_len)`.
        unsafe {
            cur.advance(ix_len)?;
        }
        slice
    };

    cur.check_advance(32)?;
    let mut program_id = [0u8; 32];
    // SAFETY: `program_id` may be unaligned after variable-length `ix_data`; `copy_nonoverlapping` handles any alignment.
    unsafe {
        ptr::copy_nonoverlapping(cur.cur_ptr(), program_id.as_mut_ptr(), 32);
        cur.advance(32)?;
    }

    Ok(ParsedInput {
        accounts,
        num_accounts,
        ix_data,
        program_id,
    })
}
