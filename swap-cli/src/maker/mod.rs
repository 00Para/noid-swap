//! Headless Automated Market Maker daemon (`swap-cli maker`).
//!
//! Safety-first, fail-closed market-making engine with zero floating-point arithmetic:
//! - [`config`]: Strict fail-closed `MakerConfig` (`#[serde(deny_unknown_fields)]`),
//!   reusing `htlc_harness::mm_vault::check_mm_vault_params`, `crate::params`,
//!   `crate::sol_params`, and `crate::btc_params` invariants (`BTC_MAINNET_ENABLED` fail-closed).
//! - [`pricing`]: SafeTrade reference feed parser (structured JSON + Peatio v2 tickers with
//!   duplicate-key rejection), `PriceFeed` implementations (fixture & bounded HTTP/curl),
//!   price circuit breakers (stale, cross-ticker skew, future timestamp, wide spread,
//!   NOID/ETH/SOL/BTC flash jumps, stablecoin depeg & spread), and exact `u64`/`u128` fixed-point
//!   staggered indicative quote ladder computation.
//! - [`state`]: Crash-safe persistent `MakerState` (`0600` atomic temp+fsync+rename,
//!   symlink/hardlink/world-writable & `2 MiB` cap enforcement), exact on-chain
//!   `period_budget_wallet` (`mm_vault`) spend & rollover accounting, and T9 hashlock
//!   non-reuse tracking.
//! - [`daemon`]: Headless `MakerEngine::tick` enforcing kill switch, `mm_vault` active
//!   window & fee-inclusive budget/reserve caps, monotonic tip observation, Parano1d
//!   preflight, dual-RPC F5 consensus, counterparty chain health & mainnet immutability,
//!   T21 producer concentration/marker halts, capacity limits, and explicit
//!   `--live --i-understand-live-maker` authorization.
//! - [`cli`]: Standalone `swap-cli maker init|check|preflight|tick|run|status|halt` command
//!   dispatch with exclusive `SwapLock` on `--write`, strict URL redaction, and bounded run memory.

pub mod cli;
pub mod config;
pub mod daemon;
pub mod ledger;
pub mod pricing;
pub mod remote;
pub mod slack;
pub mod state;
pub mod watchers;

use std::io::Read as _;
use std::path::Path;

#[cfg(unix)]
use crate::parano1d_ext::UNIX_O_NOFOLLOW;

/// Fixed-point price scale (`1e8`, i.e. `$1.00 = 100_000_000`).
pub const PRICE_SCALE: u128 = 100_000_000;

/// USD cents scale (`$1.00 = 100` cents).
pub const USD_CENTS_SCALE: u128 = 100;

/// Basis-points denominator (`100% = 10_000 bps`).
pub const BPS_DENOM: u128 = 10_000;

/// Minimum non-dust NOID swap size in micro-NOID (`0.01 NOID = 10_000 μNOID`).
pub const MIN_NOID_DUST_MICRO: u64 = 10_000;

/// Micro-NOID per whole NOID (`1 NOID = 1_000_000 μNOID`).
pub const NOID_MICRO_SCALE: u128 = 1_000_000;

/// Maximum permitted stablecoin (`USDT`/`USDC`) price deviation from `$1.00` (`300 bps` = `3%`,
/// i.e. `[0.97, 1.03]` USD) before the stablecoin depeg circuit breaker halts quoting.
pub const STABLECOIN_DEPEG_MAX_BPS: u32 = 300;

/// Maximum permitted future timestamp skew on a reference price observation (seconds).
pub const MAX_FUTURE_PRICE_SKEW_SECS: u64 = 60;

/// Maximum permitted tip height skew between two independent Parano1d nodes (REVIEW-2 F5).
pub const MAX_NOID_DUAL_TIP_DIFF: u64 = crate::engine::MAX_NOID_TIP_DIFF;

/// Read a hardened config/state regular file with TOCTOU-safe symlink refusal (`O_NOFOLLOW`),
/// Unix hardlink (`nlink == 1`) and group/world-write (`mode & 0o022 == 0`) refusal,
/// and strict upper byte bound `max_bytes`.
pub(crate) fn read_hardened_maker_file(path: &Path, max_bytes: usize) -> Result<Vec<u8>, String> {
    let lmeta =
        std::fs::symlink_metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
    if lmeta.file_type().is_symlink() || !lmeta.is_file() {
        return Err(format!(
            "{}: refusing symlink or non-regular file",
            path.display()
        ));
    }

    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    if UNIX_O_NOFOLLOW != 0 {
        use std::os::unix::fs::OpenOptionsExt as _;
        opts.custom_flags(UNIX_O_NOFOLLOW);
    }
    let file = opts
        .open(path)
        .map_err(|e| format!("{}: {e}", path.display()))?;
    let fmeta = file
        .metadata()
        .map_err(|e| format!("{}: stat opened file: {e}", path.display()))?;
    if !fmeta.is_file() {
        return Err(format!(
            "{}: opened target is not a regular file",
            path.display()
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt as _, PermissionsExt as _};
        if fmeta.dev() != lmeta.dev() || fmeta.ino() != lmeta.ino() {
            return Err(format!(
                "{}: file changed concurrently while opening (refusing TOCTOU race)",
                path.display()
            ));
        }
        if fmeta.nlink() != 1 {
            return Err(format!(
                "{}: refusing hardlinked file (nlink={}, expected 1)",
                path.display(),
                fmeta.nlink()
            ));
        }
        let mode = fmeta.permissions().mode() & 0o777;
        if mode & 0o022 != 0 {
            return Err(format!(
                "{}: file permissions {:04o} are group/world-writable (refusing; expected no 0022 write bits)",
                path.display(),
                mode
            ));
        }
    }

    if fmeta.len() > max_bytes as u64 {
        return Err(format!(
            "{}: file size {} bytes exceeds limit of {max_bytes} bytes",
            path.display(),
            fmeta.len()
        ));
    }
    let mut buf = Vec::new();
    let cap = (max_bytes as u64).saturating_add(1);
    file.take(cap)
        .read_to_end(&mut buf)
        .map_err(|e| format!("{}: {e}", path.display()))?;
    if buf.len() > max_bytes {
        return Err(format!(
            "{}: file exceeds limit of {max_bytes} bytes",
            path.display()
        ));
    }
    Ok(buf)
}

pub use config::{
    validate_btc_address, validate_btc_pubkey, MakerAsset, MakerChain, MakerConfig, MakerMode,
    MakerRiskLimits, MarketConfig, MmVaultConfig,
};
pub use daemon::{ChainHealth, LiveAuthorization, MakerEngine, MakerTickInputs, MakerTickReport};
pub use pricing::{
    compute_quote_ladder, compute_quote_ladder_detailed, parse_decimal_e8,
    parse_safetrade_prices_json, FixturePriceFeed, HttpPriceFeed, LadderContext, LadderOutput,
    PriceFeed, PricePair, QuoteLevel, QuoteSide, ReferencePrices, SafeTradeTicker,
};
pub use state::{
    ActiveQuoteRecord, MakerState, OpenMakerSwap, VaultAccountingState, MAKER_STATE_VERSION,
    MAX_STATE_FILE_BYTES,
};
pub use watchers::{
    is_pinned_eth_erc20_htlc_code_hash, is_pinned_eth_htlc_code_hash,
    is_pinned_eth_htlc_code_hash_for_chain, normalize_eth_address, poll_btc_chain_health,
    poll_eth_chain_health, poll_eth_chain_health_for_plan, poll_sol_chain_health,
    validate_btc_esplora_url, validate_btc_esplora_url_basic, BtcEsploraSource, EthHtlcCheckPlan,
    DEFAULT_ETH_SEPOLIA_ERC20_HTLC_ADDR, DEFAULT_ETH_SEPOLIA_HTLC_ADDR, MAX_BTC_FUTURE_TIP_SKEW_S,
    MAX_SOL_BLOCK_TIME_LAG_S, PINNED_ETH_MAINNET_ERC20_HTLC_ADDR, PINNED_ETH_MAINNET_HTLC_ADDR,
};
