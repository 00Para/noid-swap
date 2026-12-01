//! Explicit typed error enum for `sol-htlc` with stable custom Solana program error codes (`0x6001..`).

use core::fmt;

/// Every failure mode of the Solana HTLC escrow program has a distinct, stable `u32` error code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum HtlcError {
    // --- Instruction wire codec (0x6001..0x600F) ---
    /// Instruction data was empty or malformed.
    InvalidInstructionData = 0x6001,
    /// Unknown instruction tag byte.
    UnknownInstructionTag = 0x6002,
    /// Instruction payload length did not match exact tag length (truncated or trailing bytes).
    InvalidInstructionLength = 0x6003,

    // --- Account metadata / identity / ownership (0x6010..0x601F) ---
    /// Wrong number of accounts passed to instruction.
    InvalidAccountCount = 0x6010,
    /// Required transaction signer flag missing on account.
    MissingRequiredSignature = 0x6011,
    /// Required writable flag missing on account.
    AccountNotWritable = 0x6012,
    /// Account owner did not match expected program ID.
    InvalidAccountOwner = 0x6013,
    /// System program account did not match `SYSTEM_PROGRAM_ID`.
    InvalidSystemProgram = 0x6014,
    /// Token program account did not match `SPL_TOKEN_PROGRAM_ID`.
    InvalidTokenProgram = 0x6015,
    /// SPL Token-2022 (`TokenzQd...`) is explicitly unsupported and rejected.
    Token2022NotSupported = 0x6016,
    /// Account address did not match canonical Program Derived Address.
    InvalidPda = 0x6017,
    /// PDA account was already initialized or had non-empty data.
    AccountAlreadyInitialized = 0x6018,
    /// Two account roles illegally aliased the same public key.
    DuplicateAccount = 0x6019,

    // --- State serialization & invariants (0x6020..0x602F) ---
    /// Account data slice length did not equal `LOCK_ACCOUNT_SIZE`.
    InvalidAccountDataLength = 0x6020,
    /// Account magic header did not equal `N1DHTLC1`.
    InvalidAccountMagic = 0x6021,
    /// Account schema version is not supported.
    UnsupportedAccountVersion = 0x6022,
    /// Lock status byte was not one of Open(1), Claimed(2), Refunded(3).
    InvalidLockStatus = 0x6023,
    /// Lock account failed an internal state invariant (e.g. non-zero secret while Open/Refunded).
    CorruptAccountState = 0x6024,
    /// Instruction `lock_id` did not match the `lock_id` stored in `LockAccount`.
    LockIdMismatch = 0x6025,

    // --- Swap validation & lifecycle rules (0x6030..0x603F) ---
    /// Lock amount must be strictly greater than zero.
    ZeroAmount = 0x6030,
    /// `lock_addr` must not be all zeros.
    InvalidLockAddr = 0x6031,
    /// Sender or receiver is a reserved address (system program, program ID, mint, token program).
    InvalidPartyPubkey = 0x6032,
    /// Sender and receiver must be distinct accounts.
    SelfSwapNotAllowed = 0x6033,
    /// Mint is not permitted by the active `ClusterPolicy`.
    MintNotAllowed = 0x6034,
    /// Timelock must be positive and strictly greater than current cluster `unix_timestamp`.
    TimelockNotInFuture = 0x6035,
    /// Claim attempted at or after `timelock` (`unix_timestamp >= timelock`).
    LockExpired = 0x6036,
    /// Refund attempted before `timelock` (`unix_timestamp < timelock`).
    TimelockNotReached = 0x6037,
    /// Poseidon2b `addr_raw(secret)` did not match `lock_addr`.
    InvalidSecret = 0x6038,
    /// Signer or close-rent destination did not match `lock.sender`.
    UnauthorizedSender = 0x6039,
    /// Signer did not match `lock.receiver`.
    UnauthorizedReceiver = 0x603A,
    /// Lock was already claimed.
    LockAlreadyClaimed = 0x603B,
    /// Lock was already refunded.
    LockAlreadyRefunded = 0x603C,
    /// Close attempted while lock is still Open.
    LockStillOpen = 0x603D,

    // --- SPL Token v1 validation (0x6040..0x604F) ---
    /// Mint account pubkey or owner was invalid.
    InvalidMintAccount = 0x6040,
    /// Mint account binary data failed SPL Token v1 82-byte parse or was uninitialized.
    InvalidMintAccountData = 0x6041,
    /// Token account binary data failed SPL Token v1 165-byte parse or was uninitialized.
    InvalidTokenAccountData = 0x6042,
    /// SPL Token account is frozen.
    TokenAccountFrozen = 0x6043,
    /// SPL Token account mint did not match lock mint.
    TokenAccountMintMismatch = 0x6044,
    /// SPL Token account owner did not match expected authority.
    TokenAccountOwnerMismatch = 0x6045,
    /// Newly initialized vault had unexpected delegate, close authority, or native flag.
    UnexpectedTokenAccountAuthority = 0x6046,
    /// Token balance delta after SPL transfer did not match expected amount (e.g. fee-on-transfer).
    PostTransferBalanceMismatch = 0x6047,

    // --- Funds, arithmetic, runtime & codec helpers (0x6050..0x605F) ---
    /// Account has insufficient lamports or token balance for the operation.
    InsufficientFunds = 0x6050,
    /// Escrow account does not hold enough lamports to remain rent-exempt after payout.
    InsufficientRentBalance = 0x6051,
    /// Checked integer arithmetic overflowed or underflowed.
    ArithmeticOverflow = 0x6052,
    /// Base58 string is malformed or does not decode to an exact 32-byte pubkey.
    InvalidBase58 = 0x6053,
    /// Output buffer supplied to encoder was too small.
    BufferTooSmall = 0x6054,
    /// Program Derived Address derivation failed (invalid seeds or no valid bump).
    PdaDerivationFailed = 0x6055,
    /// Remaining compute units are below `MIN_CLAIM_COMPUTE_UNITS` required for Poseidon2b `Claim`.
    InsufficientComputeUnits = 0x6056,
    /// Required Solana sysvar (`Clock` or `Rent`) could not be retrieved from the runtime.
    SysvarUnavailable = 0x6057,
}

impl HtlcError {
    /// Return the stable Solana `ProgramError::Custom(code)` numeric code.
    #[inline]
    pub const fn code(self) -> u32 {
        self as u32
    }
}

impl fmt::Display for HtlcError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?} (0x{:04x})", self, self.code())
    }
}

impl core::error::Error for HtlcError {}
