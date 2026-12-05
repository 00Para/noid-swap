//! Explicit fixed-length instruction wire codec (zero Borsh, rejects trailing/truncated bytes).
//!
//! Wire formats:
//! - `0 => InitLock`: exact **113 bytes**
//!   `[0]=0 | [1..33]=receiver | [33..65]=mint | [65..97]=lock_addr | [97..105]=amount (u64 LE) | [105..113]=timelock (i64 LE)`
//! - `1 => Claim`: exact **65 bytes**
//!   `[0]=1 | [1..33]=lock_id | [33..65]=secret`
//! - `2 => Refund`: exact **33 bytes**
//!   `[0]=2 | [1..33]=lock_id`
//! - `3 => Close`: exact **33 bytes**
//!   `[0]=3 | [1..33]=lock_id`

use crate::constants::Pubkey;
use crate::error::HtlcError;

pub const TAG_INIT_LOCK: u8 = 0;
pub const TAG_CLAIM: u8 = 1;
pub const TAG_REFUND: u8 = 2;
pub const TAG_CLOSE: u8 = 3;

pub const INIT_LOCK_LEN: usize = 113;
pub const CLAIM_LEN: usize = 65;
pub const REFUND_LEN: usize = 33;
pub const CLOSE_LEN: usize = 33;
pub const MAX_INSTRUCTION_LEN: usize = INIT_LOCK_LEN;

/// All supported instructions of the Solana HTLC escrow program.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HtlcInstruction {
    /// Create and fund a new HTLC lock (native SOL or allowlisted SPL Token v1).
    InitLock {
        receiver: Pubkey,
        mint: Pubkey,
        lock_addr: [u8; 32],
        amount: u64,
        timelock: i64,
    },
    /// Claim funds before `timelock` by revealing the 32-byte Parano1d secret `s`
    /// satisfying `sol_poseidon2b::addr_raw(&s) == lock_addr`.
    Claim {
        lock_id: [u8; 32],
        secret: [u8; 32],
    },
    /// Refund funds to `sender` at or after `timelock` (`unix_timestamp >= timelock`).
    Refund { lock_id: [u8; 32] },
    /// Reclaim `escrow_pda` rent lamports to `sender` after the lock is `Claimed` or `Refunded`.
    Close { lock_id: [u8; 32] },
}

#[inline]
fn read_32(src: &[u8], offset: usize) -> [u8; 32] {
    let mut out = [0u8; 32];
    out.copy_from_slice(&src[offset..offset + 32]);
    out
}

impl HtlcInstruction {
    /// Exact encoded byte length of this instruction variant.
    #[inline]
    pub const fn encoded_len(&self) -> usize {
        match self {
            Self::InitLock { .. } => INIT_LOCK_LEN,
            Self::Claim { .. } => CLAIM_LEN,
            Self::Refund { .. } => REFUND_LEN,
            Self::Close { .. } => CLOSE_LEN,
        }
    }

    /// Encode instruction into caller-provided buffer `out`, returning the exact byte count written.
    pub fn encode(&self, out: &mut [u8]) -> Result<usize, HtlcError> {
        let len = self.encoded_len();
        if out.len() < len {
            return Err(HtlcError::BufferTooSmall);
        }
        match self {
            Self::InitLock {
                receiver,
                mint,
                lock_addr,
                amount,
                timelock,
            } => {
                out[0] = TAG_INIT_LOCK;
                out[1..33].copy_from_slice(receiver);
                out[33..65].copy_from_slice(mint);
                out[65..97].copy_from_slice(lock_addr);
                out[97..105].copy_from_slice(&amount.to_le_bytes());
                out[105..113].copy_from_slice(&timelock.to_le_bytes());
            }
            Self::Claim { lock_id, secret } => {
                out[0] = TAG_CLAIM;
                out[1..33].copy_from_slice(lock_id);
                out[33..65].copy_from_slice(secret);
            }
            Self::Refund { lock_id } => {
                out[0] = TAG_REFUND;
                out[1..33].copy_from_slice(lock_id);
            }
            Self::Close { lock_id } => {
                out[0] = TAG_CLOSE;
                out[1..33].copy_from_slice(lock_id);
            }
        }
        Ok(len)
    }

    /// Encode instruction into a fixed stack array + exact slice length (zero heap).
    pub fn encode_to_array(&self) -> ([u8; MAX_INSTRUCTION_LEN], usize) {
        let mut buf = [0u8; MAX_INSTRUCTION_LEN];
        let len = match self.encode(&mut buf) {
            Ok(n) => n,
            Err(_) => 0,
        };
        (buf, len)
    }

    /// Decode an instruction from raw bytes, strictly rejecting empty data, unknown tags,
    /// truncated payloads, and trailing bytes.
    pub fn decode(data: &[u8]) -> Result<Self, HtlcError> {
        if data.is_empty() {
            return Err(HtlcError::InvalidInstructionData);
        }
        match data[0] {
            TAG_INIT_LOCK => {
                if data.len() != INIT_LOCK_LEN {
                    return Err(HtlcError::InvalidInstructionLength);
                }
                let receiver = read_32(data, 1);
                let mint = read_32(data, 33);
                let lock_addr = read_32(data, 65);
                let amount = u64::from_le_bytes([
                    data[97], data[98], data[99], data[100], data[101], data[102], data[103],
                    data[104],
                ]);
                let timelock = i64::from_le_bytes([
                    data[105], data[106], data[107], data[108], data[109], data[110], data[111],
                    data[112],
                ]);
                Ok(Self::InitLock {
                    receiver,
                    mint,
                    lock_addr,
                    amount,
                    timelock,
                })
            }
            TAG_CLAIM => {
                if data.len() != CLAIM_LEN {
                    return Err(HtlcError::InvalidInstructionLength);
                }
                Ok(Self::Claim {
                    lock_id: read_32(data, 1),
                    secret: read_32(data, 33),
                })
            }
            TAG_REFUND => {
                if data.len() != REFUND_LEN {
                    return Err(HtlcError::InvalidInstructionLength);
                }
                Ok(Self::Refund {
                    lock_id: read_32(data, 1),
                })
            }
            TAG_CLOSE => {
                if data.len() != CLOSE_LEN {
                    return Err(HtlcError::InvalidInstructionLength);
                }
                Ok(Self::Close {
                    lock_id: read_32(data, 1),
                })
            }
            _ => Err(HtlcError::UnknownInstructionTag),
        }
    }
}
