//! Zero-dependency `#![no_std]` runtime abstraction (`SolanaRuntime`) cleanly decoupling
//! escrow business logic & security validation from sBPF host bindings (`pinocchio` /
//! `solana-program`) and our offline `MockSolanaRuntime`.

use crate::constants::{ClusterPolicy, Pubkey};
use crate::crypto::sha256_slices;
use crate::error::HtlcError;

/// Read-only metadata snapshot for an account passed to the instruction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AccountMetaView {
    pub key: Pubkey,
    pub owner: Pubkey,
    pub lamports: u64,
    pub data_len: usize,
    pub is_signer: bool,
    pub is_writable: bool,
    pub executable: bool,
}

/// Structured lifecycle events emitted by the HTLC escrow processor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HtlcEvent {
    Locked {
        lock_id: [u8; 32],
        sender: Pubkey,
        receiver: Pubkey,
        mint: Pubkey,
        amount: u64,
        lock_addr: [u8; 32],
        timelock: i64,
    },
    Claimed {
        lock_id: [u8; 32],
        receiver: Pubkey,
        secret: [u8; 32],
    },
    Refunded {
        lock_id: [u8; 32],
        sender: Pubkey,
    },
    Closed {
        lock_id: [u8; 32],
        sender: Pubkey,
        reclaimed_lamports: u64,
    },
}

/// Host runtime interface implemented by both a thin `pinocchio`/`solana-program` sBPF adapter
/// and the offline test harness `MockSolanaRuntime`.
///
/// Accounts are addressed by their exact instruction index (`0..account_count()`), mirroring
/// Solana's `accounts: &[AccountInfo]` entrypoint slice with zero heap allocations.
pub trait SolanaRuntime {
    /// Executing HTLC program ID (`program_id` passed into the Solana entrypoint).
    fn program_id(&self) -> Pubkey;

    /// Active asset allowlist policy (`ClusterPolicy::Mainnet` in production).
    fn cluster_policy(&self) -> ClusterPolicy;

    /// Current Solana cluster Unix timestamp (`Clock::get()?.unix_timestamp`).
    fn unix_timestamp(&self) -> Result<i64, HtlcError>;

    /// Minimum rent-exempt lamport balance for an account with `data_len` bytes
    /// (`Rent::get()?.minimum_balance(data_len)`).
    fn minimum_balance(&self, data_len: usize) -> Result<u64, HtlcError>;

    /// Remaining compute units available to the current transaction (`sol_remaining_compute_units()`
    /// on sBPF). Returns `None` if the runtime does not expose a compute-unit meter.
    #[inline]
    fn remaining_compute_units(&self) -> Option<u64> {
        None
    }

    /// Number of accounts passed into the current instruction.
    fn account_count(&self) -> usize;

    /// Fetch account metadata at `idx`.
    fn account_meta(&self, idx: usize) -> Result<AccountMetaView, HtlcError>;

    /// Zero-copy read access to account `idx`'s raw data slice.
    fn with_account_data<R, F>(&self, idx: usize, f: F) -> Result<R, HtlcError>
    where
        F: FnOnce(&[u8]) -> Result<R, HtlcError>;

    /// Overwrite account `idx`'s raw data slice (`data.len()` must match `account.data_len`).
    fn write_account_data(&mut self, idx: usize, data: &[u8]) -> Result<(), HtlcError>;

    /// SHA-256 over concatenated slices. Defaults to pure Rust `sha256_slices`; an sBPF adapter
    /// may override this to invoke Solana's `sol_sha256` syscall.
    #[inline]
    fn sha256(&self, slices: &[&[u8]]) -> [u8; 32] {
        sha256_slices(slices)
    }

    /// Derive the canonical `(pda, bump)` for `seeds` under `self.program_id()`.
    fn find_program_address(&self, seeds: &[&[u8]]) -> Result<(Pubkey, u8), HtlcError>;

    /// Derive a PDA from complete `seeds` (including bump) under `self.program_id()`.
    fn create_program_address(&self, seeds: &[&[u8]]) -> Result<Pubkey, HtlcError>;

    /// Verify that `expected` matches the PDA derived from `seeds` (including bump).
    #[inline]
    fn verify_pda(&self, seeds: &[&[u8]], expected: &Pubkey) -> Result<(), HtlcError> {
        let derived = self.create_program_address(seeds)?;
        if derived != *expected {
            return Err(HtlcError::InvalidPda);
        }
        Ok(())
    }

    /// Create and allocate a PDA account safely even if an attacker pre-funded `pda_idx` with
    /// lamports prior to initialization, binding the CPI explicitly to `system_program_idx`:
    /// - If `pda.lamports == 0`: System Program `CreateAccount(payer -> pda, transfer_lamports, space, owner)` signed by `signer_seeds`.
    /// - If `pda.lamports > 0`: optional `Transfer(payer -> pda, transfer_lamports)` + `Allocate(pda, space)` + `Assign(pda, owner)` signed by `signer_seeds`.
    #[allow(clippy::too_many_arguments)]
    fn create_pda_account(
        &mut self,
        system_program_idx: usize,
        payer_idx: usize,
        pda_idx: usize,
        transfer_lamports: u64,
        space: usize,
        owner: &Pubkey,
        signer_seeds: &[&[u8]],
    ) -> Result<(), HtlcError>;

    /// Direct lamport debit from a program-owned account (`from_idx`) to a writable destination
    /// (`to_idx`), matching Solana's direct lamport mutation rules for program-owned PDAs.
    fn transfer_owned_lamports(
        &mut self,
        from_idx: usize,
        to_idx: usize,
        amount: u64,
    ) -> Result<(), HtlcError>;

    /// Safely close a program-owned account (`account_idx`): zero all data bytes, drain all
    /// lamports to `dest_idx`, resize data to 0, and reassign owner to `SYSTEM_PROGRAM_ID`
    /// (preventing same-transaction revival attacks). Returns the reclaimed lamport count.
    fn close_owned_account(
        &mut self,
        account_idx: usize,
        dest_idx: usize,
    ) -> Result<u64, HtlcError>;

    /// SPL Token v1 `InitializeAccount3` CPI (no Rent sysvar required): initializes `account_idx`
    /// for `mint_idx` with owner `authority`.
    fn spl_initialize_account(
        &mut self,
        token_program_idx: usize,
        account_idx: usize,
        mint_idx: usize,
        authority: &Pubkey,
    ) -> Result<(), HtlcError>;

    /// SPL Token v1 `Transfer` CPI from `source_idx` to `dest_idx` authorized by `authority_idx`
    /// (signed either by tx signer when `authority_signer_seeds.is_none()`, or via PDA `invoke_signed`
    /// when `authority_signer_seeds.is_some()`).
    fn spl_transfer(
        &mut self,
        token_program_idx: usize,
        source_idx: usize,
        dest_idx: usize,
        authority_idx: usize,
        amount: u64,
        authority_signer_seeds: Option<&[&[u8]]>,
    ) -> Result<(), HtlcError>;

    /// SPL Token v1 `CloseAccount` CPI closing `account_idx` (must have token balance 0) and
    /// sending its rent lamports to `dest_idx`, signed by PDA `authority_idx`.
    fn spl_close_account(
        &mut self,
        token_program_idx: usize,
        account_idx: usize,
        dest_idx: usize,
        authority_idx: usize,
        authority_signer_seeds: &[&[u8]],
    ) -> Result<(), HtlcError>;

    /// Emit a structured HTLC lifecycle event (`sol_log_data` on sBPF).
    fn emit_event(&mut self, event: HtlcEvent);
}
