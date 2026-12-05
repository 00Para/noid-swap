//! Explicit zero-dependency binary parsers and encoders for SPL Token v1 `Account` (165 bytes)
//! and `Mint` (82 bytes).
//!
//! Layouts match official `spl-token` v1 `state.rs` `Pack` byte-for-byte.
//! Strictly rejects non-canonical lengths (including Token-2022 accounts with extension trailers),
//! invalid `COption` tags (anything other than `0` or `1`), invalid `AccountState` values, and
//! non-boolean `is_initialized` bytes.

use crate::constants::Pubkey;
use crate::error::HtlcError;

/// Exact byte length of an SPL Token v1 `Account`.
pub const SPL_TOKEN_ACCOUNT_SIZE: usize = 165;

/// Exact byte length of an SPL Token v1 `Mint`.
pub const SPL_MINT_SIZE: usize = 82;

/// Official SPL Token v1 `AccountState` enum.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum SplAccountState {
    Uninitialized = 0,
    Initialized = 1,
    Frozen = 2,
}

impl SplAccountState {
    #[inline]
    pub const fn from_u8(v: u8) -> Result<Self, HtlcError> {
        match v {
            0 => Ok(Self::Uninitialized),
            1 => Ok(Self::Initialized),
            2 => Ok(Self::Frozen),
            _ => Err(HtlcError::InvalidTokenAccountData),
        }
    }
}

/// Parsed view of an SPL Token v1 `Account` (165 bytes).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SplTokenAccountView {
    pub mint: Pubkey,
    pub owner: Pubkey,
    pub amount: u64,
    pub delegate: Option<Pubkey>,
    pub state: SplAccountState,
    pub is_native: Option<u64>,
    pub delegated_amount: u64,
    pub close_authority: Option<Pubkey>,
}

/// Parsed view of an SPL Token v1 `Mint` (82 bytes).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SplMintView {
    pub mint_authority: Option<Pubkey>,
    pub supply: u64,
    pub decimals: u8,
    pub is_initialized: bool,
    pub freeze_authority: Option<Pubkey>,
}

#[inline]
fn read_32(src: &[u8], offset: usize) -> Pubkey {
    let mut out = [0u8; 32];
    out.copy_from_slice(&src[offset..offset + 32]);
    out
}

#[inline]
fn read_u32_le(src: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        src[offset],
        src[offset + 1],
        src[offset + 2],
        src[offset + 3],
    ])
}

#[inline]
fn read_u64_le(src: &[u8], offset: usize) -> u64 {
    u64::from_le_bytes([
        src[offset],
        src[offset + 1],
        src[offset + 2],
        src[offset + 3],
        src[offset + 4],
        src[offset + 5],
        src[offset + 6],
        src[offset + 7],
    ])
}

#[inline]
fn read_coption_pubkey(
    src: &[u8],
    offset: usize,
    err: HtlcError,
) -> Result<Option<Pubkey>, HtlcError> {
    match read_u32_le(src, offset) {
        0 => Ok(None),
        1 => Ok(Some(read_32(src, offset + 4))),
        _ => Err(err),
    }
}

#[inline]
fn read_coption_u64(
    src: &[u8],
    offset: usize,
    err: HtlcError,
) -> Result<Option<u64>, HtlcError> {
    match read_u32_le(src, offset) {
        0 => Ok(None),
        1 => Ok(Some(read_u64_le(src, offset + 4))),
        _ => Err(err),
    }
}

#[inline]
fn write_coption_pubkey(dst: &mut [u8], offset: usize, val: Option<Pubkey>) {
    match val {
        None => {
            dst[offset..offset + 4].copy_from_slice(&0u32.to_le_bytes());
            dst[offset + 4..offset + 36].fill(0);
        }
        Some(pk) => {
            dst[offset..offset + 4].copy_from_slice(&1u32.to_le_bytes());
            dst[offset + 4..offset + 36].copy_from_slice(&pk);
        }
    }
}

#[inline]
fn write_coption_u64(dst: &mut [u8], offset: usize, val: Option<u64>) {
    match val {
        None => {
            dst[offset..offset + 4].copy_from_slice(&0u32.to_le_bytes());
            dst[offset + 4..offset + 12].fill(0);
        }
        Some(v) => {
            dst[offset..offset + 4].copy_from_slice(&1u32.to_le_bytes());
            dst[offset + 4..offset + 12].copy_from_slice(&v.to_le_bytes());
        }
    }
}

/// Parse an exact 165-byte SPL Token v1 `Account`.
///
/// Field layout:
/// - `[0..32]` mint
/// - `[32..64]` owner
/// - `[64..72]` amount (u64 LE)
/// - `[72..76]` delegate COption tag (`0` or `1` u32 LE)
/// - `[76..108]` delegate pubkey
/// - `[108]` state (`0=Uninitialized`, `1=Initialized`, `2=Frozen`)
/// - `[109..113]` is_native COption tag (`0` or `1` u32 LE)
/// - `[113..121]` is_native rent_exempt_reserve (u64 LE)
/// - `[121..129]` delegated_amount (u64 LE)
/// - `[129..133]` close_authority COption tag (`0` or `1` u32 LE)
/// - `[133..165]` close_authority pubkey
pub fn parse_spl_token_account(data: &[u8]) -> Result<SplTokenAccountView, HtlcError> {
    if data.len() != SPL_TOKEN_ACCOUNT_SIZE {
        return Err(HtlcError::InvalidTokenAccountData);
    }

    let mint = read_32(data, 0);
    let owner = read_32(data, 32);
    let amount = read_u64_le(data, 64);
    let delegate = read_coption_pubkey(data, 72, HtlcError::InvalidTokenAccountData)?;
    let state = SplAccountState::from_u8(data[108])?;
    let is_native = read_coption_u64(data, 109, HtlcError::InvalidTokenAccountData)?;
    let delegated_amount = read_u64_le(data, 121);
    let close_authority = read_coption_pubkey(data, 129, HtlcError::InvalidTokenAccountData)?;

    Ok(SplTokenAccountView {
        mint,
        owner,
        amount,
        delegate,
        state,
        is_native,
        delegated_amount,
        close_authority,
    })
}

/// Encode an `SplTokenAccountView` into the canonical 165-byte SPL Token v1 binary format.
pub fn encode_spl_token_account(view: &SplTokenAccountView) -> [u8; SPL_TOKEN_ACCOUNT_SIZE] {
    let mut out = [0u8; SPL_TOKEN_ACCOUNT_SIZE];
    out[0..32].copy_from_slice(&view.mint);
    out[32..64].copy_from_slice(&view.owner);
    out[64..72].copy_from_slice(&view.amount.to_le_bytes());
    write_coption_pubkey(&mut out, 72, view.delegate);
    out[108] = view.state as u8;
    write_coption_u64(&mut out, 109, view.is_native);
    out[121..129].copy_from_slice(&view.delegated_amount.to_le_bytes());
    write_coption_pubkey(&mut out, 129, view.close_authority);
    out
}

/// Parse an exact 82-byte SPL Token v1 `Mint`.
///
/// Field layout:
/// - `[0..4]` mint_authority COption tag (`0` or `1` u32 LE)
/// - `[4..36]` mint_authority pubkey
/// - `[36..44]` supply (u64 LE)
/// - `[44]` decimals (u8)
/// - `[45]` is_initialized (`0` or `1`)
/// - `[46..50]` freeze_authority COption tag (`0` or `1` u32 LE)
/// - `[50..82]` freeze_authority pubkey
pub fn parse_spl_mint(data: &[u8]) -> Result<SplMintView, HtlcError> {
    if data.len() != SPL_MINT_SIZE {
        return Err(HtlcError::InvalidMintAccountData);
    }

    let mint_authority = read_coption_pubkey(data, 0, HtlcError::InvalidMintAccountData)?;
    let supply = read_u64_le(data, 36);
    let decimals = data[44];
    let is_initialized = match data[45] {
        0 => false,
        1 => true,
        _ => return Err(HtlcError::InvalidMintAccountData),
    };
    let freeze_authority = read_coption_pubkey(data, 46, HtlcError::InvalidMintAccountData)?;

    Ok(SplMintView {
        mint_authority,
        supply,
        decimals,
        is_initialized,
        freeze_authority,
    })
}

/// Encode an `SplMintView` into the canonical 82-byte SPL Token v1 binary format.
pub fn encode_spl_mint(view: &SplMintView) -> [u8; SPL_MINT_SIZE] {
    let mut out = [0u8; SPL_MINT_SIZE];
    write_coption_pubkey(&mut out, 0, view.mint_authority);
    out[36..44].copy_from_slice(&view.supply.to_le_bytes());
    out[44] = view.decimals;
    out[45] = if view.is_initialized { 1 } else { 0 };
    write_coption_pubkey(&mut out, 46, view.freeze_authority);
    out
}
