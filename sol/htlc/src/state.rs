//! Explicit fixed-offset binary serialization for `LockAccount` (`228` bytes, zero Borsh).
//!
//! Layout (`LOCK_ACCOUNT_SIZE = 228`):
//! - `[0..8]`:   `magic` (`b"N1DHTLC1"`)
//! - `[8]`:      `version` (`1`)
//! - `[9]`:      `status` (`1 = Open`, `2 = Claimed`, `3 = Refunded`)
//! - `[10]`:     `escrow_bump` (`u8`)
//! - `[11]`:     `vault_bump` (`u8`, `0` for native SOL)
//! - `[12..44]`: `lock_id` (`[u8; 32]`)
//! - `[44..76]`: `sender` (`Pubkey`)
//! - `[76..108]`: `receiver` (`Pubkey`)
//! - `[108..140]`: `mint` (`Pubkey`, `[0; 32]` = native SOL)
//! - `[140..172]`: `lock_addr` (`[u8; 32]`)
//! - `[172..180]`: `amount` (`u64` LE)
//! - `[180..188]`: `timelock` (`i64` LE)
//! - `[188..196]`: `rent_lamports` (`u64` LE)
//! - `[196..228]`: `revealed_secret` (`[u8; 32]`; `[0; 32]` unless `Claimed`)

use crate::constants::{
    Pubkey, LOCK_ACCOUNT_MAGIC, LOCK_ACCOUNT_VERSION, NATIVE_SOL_MINT,
};
use crate::crypto::ct_eq32;
use crate::error::HtlcError;

/// Exact fixed byte length of an encoded `LockAccount`.
pub const LOCK_ACCOUNT_SIZE: usize = 228;

/// Lifecycle state of an HTLC lock account.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum LockStatus {
    Open = 1,
    Claimed = 2,
    Refunded = 3,
}

impl LockStatus {
    #[inline]
    pub const fn from_u8(v: u8) -> Result<Self, HtlcError> {
        match v {
            1 => Ok(Self::Open),
            2 => Ok(Self::Claimed),
            3 => Ok(Self::Refunded),
            _ => Err(HtlcError::InvalidLockStatus),
        }
    }
}

/// On-chain escrow state stored at `escrow_pda`.
///
/// On `Claim`, `revealed_secret` is persisted directly inside `LockAccount` so the counterparty
/// (`Bob`) can read the revealed 32-byte Parano1d spend secret via a single `getAccountInfo`
/// query against two independent Solana RPCs without needing archival transaction history.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LockAccount {
    pub status: LockStatus,
    pub escrow_bump: u8,
    pub vault_bump: u8,
    pub lock_id: [u8; 32],
    pub sender: Pubkey,
    pub receiver: Pubkey,
    pub mint: Pubkey,
    pub lock_addr: [u8; 32],
    pub amount: u64,
    pub timelock: i64,
    pub rent_lamports: u64,
    pub revealed_secret: [u8; 32],
}

#[inline]
fn read_32(src: &[u8], offset: usize) -> [u8; 32] {
    let mut out = [0u8; 32];
    out.copy_from_slice(&src[offset..offset + 32]);
    out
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
fn read_i64_le(src: &[u8], offset: usize) -> i64 {
    i64::from_le_bytes([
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

impl LockAccount {
    /// Returns `true` if this lock escrows native SOL directly in `escrow_pda`.
    #[inline]
    pub fn is_native(&self) -> bool {
        self.mint == NATIVE_SOL_MINT
    }

    /// Encode this `LockAccount` into the exact 228-byte fixed-offset wire format.
    pub fn encode(&self, out: &mut [u8; LOCK_ACCOUNT_SIZE]) {
        out[0..8].copy_from_slice(&LOCK_ACCOUNT_MAGIC);
        out[8] = LOCK_ACCOUNT_VERSION;
        out[9] = self.status as u8;
        out[10] = self.escrow_bump;
        out[11] = self.vault_bump;
        out[12..44].copy_from_slice(&self.lock_id);
        out[44..76].copy_from_slice(&self.sender);
        out[76..108].copy_from_slice(&self.receiver);
        out[108..140].copy_from_slice(&self.mint);
        out[140..172].copy_from_slice(&self.lock_addr);
        out[172..180].copy_from_slice(&self.amount.to_le_bytes());
        out[180..188].copy_from_slice(&self.timelock.to_le_bytes());
        out[188..196].copy_from_slice(&self.rent_lamports.to_le_bytes());
        out[196..228].copy_from_slice(&self.revealed_secret);
    }

    /// Convenience helper returning an owned `[u8; LOCK_ACCOUNT_SIZE]` array.
    pub fn to_bytes(&self) -> [u8; LOCK_ACCOUNT_SIZE] {
        let mut out = [0u8; LOCK_ACCOUNT_SIZE];
        self.encode(&mut out);
        out
    }

    /// Decode and validate a `LockAccount` from raw account data.
    ///
    /// Checks:
    /// - Exact byte length (`228`)
    /// - Magic header (`N1DHTLC1`)
    /// - Schema version (`1`)
    /// - Valid status (`Open | Claimed | Refunded`)
    /// - State invariant: if `status != Claimed`, `revealed_secret` MUST be `[0u8; 32]`
    pub fn decode(data: &[u8]) -> Result<Self, HtlcError> {
        if data.len() != LOCK_ACCOUNT_SIZE {
            return Err(HtlcError::InvalidAccountDataLength);
        }
        if data[0..8] != LOCK_ACCOUNT_MAGIC {
            return Err(HtlcError::InvalidAccountMagic);
        }
        if data[8] != LOCK_ACCOUNT_VERSION {
            return Err(HtlcError::UnsupportedAccountVersion);
        }
        let status = LockStatus::from_u8(data[9])?;
        let escrow_bump = data[10];
        let vault_bump = data[11];
        let lock_id = read_32(data, 12);
        let sender = read_32(data, 44);
        let receiver = read_32(data, 76);
        let mint = read_32(data, 108);
        let lock_addr = read_32(data, 140);
        let amount = read_u64_le(data, 172);
        let timelock = read_i64_le(data, 180);
        let rent_lamports = read_u64_le(data, 188);
        let revealed_secret = read_32(data, 196);

        if status != LockStatus::Claimed && !ct_eq32(&revealed_secret, &[0u8; 32]) {
            return Err(HtlcError::CorruptAccountState);
        }
        if mint == NATIVE_SOL_MINT && vault_bump != 0 {
            return Err(HtlcError::CorruptAccountState);
        }
        if amount == 0 || timelock <= 0 || ct_eq32(&lock_addr, &[0u8; 32]) {
            return Err(HtlcError::CorruptAccountState);
        }

        Ok(Self {
            status,
            escrow_bump,
            vault_bump,
            lock_id,
            sender,
            receiver,
            mint,
            lock_addr,
            amount,
            timelock,
            rent_lamports,
            revealed_secret,
        })
    }
}
