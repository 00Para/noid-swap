//! `sol-htlc`: Zero-dependency, `#![no_std]`, `#![forbid(unsafe_code)]`, sBPF-ready Solana
//! HTLC atomic swap escrow supporting Native SOL and SPL Token v1 (Mainnet USDT/USDC, Devnet USDC)
//! locked directly under Parano1d's Poseidon2b `Addr(secret)` (`ADDRFIX_` raw variant).
//!
//! # Key Security Properties
//! - **Zero Borsh / zero dynamic allocation / zero unsafe code** across the entire library crate.
//! - **Strict binary codecs**: fixed-length instructions and 228-byte `LockAccount` reject any
//!   truncated, trailing, or malformed bytes.
//! - **Fail-closed cluster allowlist**: defaults to `ClusterPolicy::Mainnet` (only native SOL,
//!   pinned Mainnet USDT `Es9vMFrz...`, and pinned Mainnet USDC `EPjFWdd5...`).
//! - **Explicit SPL Token-2022 rejection**: `TokenzQd...` is rejected everywhere.
//! - **Pre-funded PDA griefing immunity**: safely initializes PDAs even if an attacker pre-funded
//!   lamports before `InitLock`.
//! - **SPL dust-griefing & sender-executable DoS immunity**: SPL `Claim` sweeps the full vault
//!   balance and always closes `vault_pda` directly into `escrow_pda` (without requiring `sender`
//!   in the transaction), so zero vault rent is ever stranded and `sender` recovers 100% of both
//!   `escrow_pda` + `vault_pda` rent on `Close`.
//! - **Direct secret persistence**: `revealed_secret` is stored inside `LockAccount` on `Claim`
//!   so the counterparty can read it in a single `getAccountInfo(escrow_pda)` RPC call, and only
//!   `lock.sender` may later `Close` the tombstone to reclaim rent.
//! - **Disjoint, exhaustive timelock windows**: `Claim` iff `unix_timestamp < timelock`;
//!   `Refund` iff `unix_timestamp >= timelock` (matching `HTLCPoseidonV2.sol` on Ethereum).

#![no_std]
#![forbid(unsafe_code)]

pub mod constants;
pub mod crypto;
pub mod error;
pub mod instruction;
pub mod processor;
pub mod runtime;
pub mod spl;
pub mod state;

pub use constants::{
    decode_base58_32, decode_pubkey_const, encode_base58_32, is_public_test_vector_lock_addr,
    Base58Pubkey, ClusterPolicy, Pubkey, ASSOCIATED_TOKEN_PROGRAM_ID, BPF_LOADER_UPGRADEABLE_ID,
    COMPUTE_BUDGET_PROGRAM_ID, DEVNET_USDC_MINT, ESCROW_PDA_SEED, KAT_ADDR_ALL_80, KAT_ADDR_ALL_FF,
    KAT_ADDR_ALL_ZERO, KAT_ADDR_SEQ_00_1F, LOCK_ACCOUNT_MAGIC, LOCK_ACCOUNT_VERSION,
    LOCK_ID_DOMAIN, MAINNET_USDC_MINT, MAINNET_USDT_MINT, MAX_PDA_SEEDS, MAX_PDA_SEED_LEN,
    NATIVE_SOL_MINT, PDA_MARKER, SPL_TOKEN_2022_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID,
    SYSTEM_PROGRAM_ID, VAULT_PDA_SEED,
};
pub use crypto::{
    compute_lock_id, compute_lock_id_with, create_program_address, ct_eq32,
    find_associated_token_address, find_program_address, is_on_ed25519_curve, sha256,
    sha256_slices,
};
pub use error::HtlcError;
pub use instruction::HtlcInstruction;
pub use processor::process_instruction;
pub use runtime::{AccountMetaView, HtlcEvent, SolanaRuntime};
pub use spl::{
    encode_spl_mint, encode_spl_token_account, parse_spl_mint, parse_spl_token_account,
    SplAccountState, SplMintView, SplTokenAccountView, SPL_MINT_SIZE, SPL_TOKEN_ACCOUNT_SIZE,
};
pub use state::{LockAccount, LockStatus, LOCK_ACCOUNT_SIZE};
