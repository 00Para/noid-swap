//! Fail-closed configuration schema and validation for the headless market maker (`swap-cli maker`).
//!
//! Every persisted config type enforces `#[serde(deny_unknown_fields)]` so mistyped safety
//! flags or risk limits are never silently ignored. Vault parameters delegate directly to
//! [`htlc_harness::mm_vault::check_mm_vault_params`], Solana cluster allowlists delegate to
//! [`crate::sol_params::SolAsset::mint_for_cluster`] and [`crate::sol_params::SOL_MAINNET`],
//! Bitcoin profiles delegate to [`crate::btc_params`] (`BTC_MAINNET_ENABLED` fail-closed guard)
//! and [`crate::btckey`], and profile size caps reuse [`crate::params`], [`crate::sol_params`],
//! and [`crate::btc_params`].

use std::collections::BTreeSet;
use std::fmt;
use std::path::{Path, PathBuf};
use std::str::FromStr;

use htlc_harness::mm_vault::{
    check_mm_vault_params, MmVaultParams, MIN_CONTINUING_PAYMENT_FEE_BASE,
    MIN_CONTINUING_PAYMENT_FEE_MAX_OCCUPANCY,
};
use noid_poseidon2b::primitives::Address;
use serde::{Deserialize, Serialize};

use crate::btc_params::{ensure_profile_enabled, BtcNetwork, BtcProfileName, BTC_MAINNET_ENABLED};
use crate::btckey;
use crate::params::{allowed_token_address, EthAsset, ProfileName};
use crate::parano1d_ext::{atomic_write_0600, atomic_write_new_0600, normalize_fixed_hex};
use crate::sol_params::{
    is_reserved_program_id, SolAsset, SolProfileName, SOLANA_RENT_EXEMPT_ZERO_BYTES, SOL_MAINNET,
};
use crate::solkey::{parse_pubkey_strict, pubkey_b58};

use super::{read_hardened_maker_file, BPS_DENOM, MIN_NOID_DUST_MICRO};

/// Current `MakerConfig` schema version.
pub const MAKER_CONFIG_VERSION: u32 = 1;

/// Maximum permitted `MakerConfig` file size on disk (`512 KiB`).
pub const MAX_CONFIG_FILE_BYTES: usize = 512 * 1024;

/// Default staggered quote tiers in USD cents: `$100, $250, $500, $1,000, $2,500`.
pub const DEFAULT_TIERS_USD_CENTS: [u64; 5] = [10_000, 25_000, 50_000, 100_000, 250_000];

/// Minimum allowed USD tier size in cents (`$10.00`).
pub const MIN_TIER_USD_CENTS: u64 = 1_000;

/// Maximum allowed USD tier size in cents (`$50,000.00`).
pub const MAX_TIER_USD_CENTS: u64 = 5_000_000;

/// Maximum number of tiers permitted in one market ladder.
pub const MAX_MARKET_TIERS: usize = 32;

/// Maximum number of independent `mm-vault.json` shard files allowed in `MakerConfig::mm_vault_shards`.
pub const MAX_MM_VAULT_SHARDS: usize = 64;

/// Default quote expiry lifetime in seconds (`5 minutes`).
pub const DEFAULT_QUOTE_TTL_SECS: u64 = 300;

/// Default consecutive error cap before `maker run` halts cleanly.
pub const DEFAULT_MAX_CONSECUTIVE_ERRORS: u32 = 5;

/// Execution mode for the market maker daemon.
///
/// [`MakerMode::DryRun`] is the unconditional default. Executing in [`MakerMode::Live`]
/// additionally requires both `--live` and `--i-understand-live-maker` at runtime, a valid
/// config, and zero active safety halts.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MakerMode {
    #[default]
    DryRun,
    Live,
}

impl MakerMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            MakerMode::DryRun => "dry-run",
            MakerMode::Live => "live",
        }
    }
}

impl fmt::Display for MakerMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for MakerMode {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, String> {
        match s.trim().to_ascii_lowercase().as_str() {
            "dry-run" => Ok(MakerMode::DryRun),
            "live" => Ok(MakerMode::Live),
            other => Err(format!(
                "unknown maker mode {other:?} (expected dry-run or live)"
            )),
        }
    }
}

/// Counterparty asset quoted against NOID.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MakerAsset {
    Eth,
    Usdt,
    Usdc,
    Sol,
    Btc,
}

impl MakerAsset {
    pub const fn as_str(self) -> &'static str {
        match self {
            MakerAsset::Eth => "eth",
            MakerAsset::Usdt => "usdt",
            MakerAsset::Usdc => "usdc",
            MakerAsset::Sol => "sol",
            MakerAsset::Btc => "btc",
        }
    }

    pub const fn symbol(self) -> &'static str {
        match self {
            MakerAsset::Eth => "ETH",
            MakerAsset::Usdt => "USDT",
            MakerAsset::Usdc => "USDC",
            MakerAsset::Sol => "SOL",
            MakerAsset::Btc => "BTC",
        }
    }

    /// Base-unit decimal precision (`ETH = 18`, `USDT/USDC = 6`, `SOL = 9`, `BTC = 8`).
    pub const fn decimals(self) -> u8 {
        match self {
            MakerAsset::Eth => 18,
            MakerAsset::Usdt | MakerAsset::Usdc => 6,
            MakerAsset::Sol => 9,
            MakerAsset::Btc => 8,
        }
    }

    /// Base units per 1 whole token (`10^decimals`).
    pub const fn unit_scale(self) -> u128 {
        match self {
            MakerAsset::Eth => 1_000_000_000_000_000_000,
            MakerAsset::Usdt | MakerAsset::Usdc => 1_000_000,
            MakerAsset::Sol => 1_000_000_000,
            MakerAsset::Btc => 100_000_000,
        }
    }

    pub const fn is_stablecoin(self) -> bool {
        matches!(self, MakerAsset::Usdt | MakerAsset::Usdc)
    }

    pub const fn is_btc(self) -> bool {
        matches!(self, MakerAsset::Btc)
    }

    /// Map Ethereum-eligible assets to [`crate::params::EthAsset`].
    pub const fn to_eth_asset(self) -> Option<EthAsset> {
        match self {
            MakerAsset::Eth => Some(EthAsset::Eth),
            MakerAsset::Usdt => Some(EthAsset::Usdt),
            MakerAsset::Usdc => Some(EthAsset::Usdc),
            MakerAsset::Sol | MakerAsset::Btc => None,
        }
    }

    /// Map Solana-eligible assets to [`crate::sol_params::SolAsset`].
    pub const fn to_sol_asset(self) -> Option<SolAsset> {
        match self {
            MakerAsset::Sol => Some(SolAsset::Sol),
            MakerAsset::Usdt => Some(SolAsset::Usdt),
            MakerAsset::Usdc => Some(SolAsset::Usdc),
            MakerAsset::Eth | MakerAsset::Btc => None,
        }
    }
}

impl fmt::Display for MakerAsset {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for MakerAsset {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, String> {
        match s.trim().to_ascii_lowercase().as_str() {
            "eth" => Ok(MakerAsset::Eth),
            "usdt" => Ok(MakerAsset::Usdt),
            "usdc" => Ok(MakerAsset::Usdc),
            "sol" => Ok(MakerAsset::Sol),
            "btc" => Ok(MakerAsset::Btc),
            other => Err(format!(
                "unknown maker asset {other:?} (expected eth, usdt, usdc, sol, or btc)"
            )),
        }
    }
}

/// Target counterparty settlement chain/profile.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MakerChain {
    EthMainnet,
    EthSepolia,
    EthRehearsal,
    BaseMainnet,
    BaseSepolia,
    ArbitrumMainnet,
    ArbitrumSepolia,
    SolMainnet,
    SolDevnet,
    SolRehearsal,
    BtcSignet,
    BtcMainnet,
}

impl MakerChain {
    pub const fn as_str(self) -> &'static str {
        match self {
            MakerChain::EthMainnet => "eth-mainnet",
            MakerChain::EthSepolia => "eth-sepolia",
            MakerChain::EthRehearsal => "eth-rehearsal",
            MakerChain::BaseMainnet => "base-mainnet",
            MakerChain::BaseSepolia => "base-sepolia",
            MakerChain::ArbitrumMainnet => "arbitrum-mainnet",
            MakerChain::ArbitrumSepolia => "arbitrum-sepolia",
            MakerChain::SolMainnet => "sol-mainnet",
            MakerChain::SolDevnet => "sol-devnet",
            MakerChain::SolRehearsal => "sol-rehearsal",
            MakerChain::BtcSignet => "btc-signet",
            MakerChain::BtcMainnet => "btc-mainnet",
        }
    }

    /// Orderbook short chain code (`"eth"`, `"base"`, `"arbitrum"`, `"sol"`, or `"btc"`).
    pub const fn chain_code(self) -> &'static str {
        match self {
            MakerChain::EthMainnet | MakerChain::EthSepolia | MakerChain::EthRehearsal => "eth",
            MakerChain::BaseMainnet | MakerChain::BaseSepolia => "base",
            MakerChain::ArbitrumMainnet | MakerChain::ArbitrumSepolia => "arbitrum",
            MakerChain::SolMainnet | MakerChain::SolDevnet | MakerChain::SolRehearsal => "sol",
            MakerChain::BtcSignet | MakerChain::BtcMainnet => "btc",
        }
    }

    /// Network identifier (`"mainnet"`, `"sepolia"`, `"rehearsal"`, `"devnet"`, `"localnet"`, or `"signet"`).
    pub const fn network(self) -> &'static str {
        match self {
            MakerChain::EthMainnet
            | MakerChain::BaseMainnet
            | MakerChain::ArbitrumMainnet
            | MakerChain::SolMainnet
            | MakerChain::BtcMainnet => "mainnet",
            MakerChain::EthSepolia | MakerChain::BaseSepolia | MakerChain::ArbitrumSepolia => {
                "sepolia"
            }
            MakerChain::EthRehearsal => "rehearsal",
            MakerChain::SolDevnet => "devnet",
            MakerChain::SolRehearsal => "localnet",
            MakerChain::BtcSignet => "signet",
        }
    }

    pub const fn is_mainnet(self) -> bool {
        matches!(
            self,
            MakerChain::EthMainnet
                | MakerChain::BaseMainnet
                | MakerChain::ArbitrumMainnet
                | MakerChain::SolMainnet
                | MakerChain::BtcMainnet
        )
    }

    pub const fn is_eth(self) -> bool {
        matches!(
            self,
            MakerChain::EthMainnet
                | MakerChain::EthSepolia
                | MakerChain::EthRehearsal
                | MakerChain::BaseMainnet
                | MakerChain::BaseSepolia
                | MakerChain::ArbitrumMainnet
                | MakerChain::ArbitrumSepolia
        )
    }

    pub const fn is_sol(self) -> bool {
        matches!(
            self,
            MakerChain::SolMainnet | MakerChain::SolDevnet | MakerChain::SolRehearsal
        )
    }

    pub const fn is_btc(self) -> bool {
        matches!(self, MakerChain::BtcSignet | MakerChain::BtcMainnet)
    }

    pub const fn default_asset(self) -> MakerAsset {
        if self.is_btc() {
            MakerAsset::Btc
        } else if self.is_sol() {
            MakerAsset::Sol
        } else {
            MakerAsset::Eth
        }
    }

    pub const fn eth_profile(self) -> Option<ProfileName> {
        match self {
            MakerChain::EthMainnet => Some(ProfileName::Production),
            MakerChain::EthSepolia => Some(ProfileName::Sepolia),
            MakerChain::EthRehearsal => Some(ProfileName::Rehearsal),
            MakerChain::BaseMainnet => Some(ProfileName::Base),
            MakerChain::BaseSepolia => Some(ProfileName::BaseSepolia),
            MakerChain::ArbitrumMainnet => Some(ProfileName::Arbitrum),
            MakerChain::ArbitrumSepolia => Some(ProfileName::ArbitrumSepolia),
            _ => None,
        }
    }

    pub const fn sol_profile(self) -> Option<SolProfileName> {
        match self {
            MakerChain::SolMainnet => Some(SolProfileName::SolMainnet),
            MakerChain::SolDevnet => Some(SolProfileName::SolDevnet),
            MakerChain::SolRehearsal => Some(SolProfileName::SolRehearsal),
            _ => None,
        }
    }

    pub const fn btc_profile(self) -> Option<BtcProfileName> {
        match self {
            MakerChain::BtcSignet => Some(BtcProfileName::BtcSignet),
            MakerChain::BtcMainnet => Some(BtcProfileName::BtcMainnet),
            _ => None,
        }
    }

    /// Enforce strict chain-asset allowlists (reusing `crate::params::allowed_token_address`
    /// on Ethereum, `SolAsset::mint_for_cluster` on Solana, and BTC-only on Bitcoin).
    pub fn validate_asset(self, asset: MakerAsset) -> Result<(), String> {
        if let Some(eth_profile) = self.eth_profile() {
            let Some(eth_asset) = asset.to_eth_asset() else {
                return Err(format!(
                    "asset {asset} is not valid on Ethereum chain {self}"
                ));
            };
            if eth_asset.is_erc20() && allowed_token_address(eth_profile, eth_asset).is_none() {
                return Err(format!(
                    "ERC-20 asset {asset} is not allowlisted on Ethereum chain {self}"
                ));
            }
            return Ok(());
        }
        if let Some(sol_profile) = self.sol_profile() {
            let Some(sol_asset) = asset.to_sol_asset() else {
                return Err(format!(
                    "asset {asset} is not valid on Solana chain {self}"
                ));
            };
            sol_asset.mint_for_cluster(sol_profile.cluster())?;
            return Ok(());
        }
        if self.btc_profile().is_some() {
            if !asset.is_btc() {
                return Err(format!(
                    "asset {asset} is not valid on Bitcoin chain {self} (only btc is allowed)"
                ));
            }
            return Ok(());
        }
        Err(format!("unsupported chain {self}"))
    }

    /// Profile maximum NOID size in micro-NOID from [`crate::params`], [`crate::sol_params`],
    /// or [`crate::btc_params`].
    pub fn profile_max_noid_micro(self) -> Option<u64> {
        if let Some(p) = self.eth_profile() {
            p.gates().max_noid_micro
        } else if let Some(sp) = self.sol_profile() {
            Some(sp.gates().max_noid_micro)
        } else {
            let bp = self
                .btc_profile()
                .expect("MakerChain is ETH, SOL, or BTC");
            Some(bp.gates().max_noid_micro)
        }
    }

    /// Profile maximum quote-asset units from [`crate::params`], [`crate::sol_params`], or
    /// [`crate::btc_params`] (including `v0.3.0` ERC-20 `max_usdt_units`/`max_usdc_units` and
    /// Bitcoin `max_lock_sats` caps).
    pub fn profile_max_quote_units(self, asset: MakerAsset) -> Option<u128> {
        if let Some(p) = self.eth_profile() {
            let gates = p.gates();
            match asset {
                MakerAsset::Eth => gates.max_eth_wei,
                MakerAsset::Usdt => gates.max_usdt_units,
                MakerAsset::Usdc => gates.max_usdc_units,
                MakerAsset::Sol | MakerAsset::Btc => Some(0),
            }
        } else if let Some(sp) = self.sol_profile() {
            let gates = sp.gates();
            match asset {
                MakerAsset::Sol => Some(u128::from(gates.max_sol_lamports)),
                MakerAsset::Usdt | MakerAsset::Usdc => Some(u128::from(gates.max_spl_units)),
                MakerAsset::Eth | MakerAsset::Btc => Some(0),
            }
        } else {
            let bp = self
                .btc_profile()
                .expect("MakerChain is ETH, SOL, or BTC");
            match asset {
                MakerAsset::Btc => Some(u128::from(bp.gates().max_lock_sats)),
                MakerAsset::Eth | MakerAsset::Usdt | MakerAsset::Usdc | MakerAsset::Sol => Some(0),
            }
        }
    }

    /// Minimum quote-asset units (dust / rent-exemption / BTC `min_lock_sats` floor).
    pub fn min_quote_units(self, asset: MakerAsset) -> u128 {
        if self.is_sol() && asset == MakerAsset::Sol {
            u128::from(SOLANA_RENT_EXEMPT_ZERO_BYTES)
        } else if let Some(bp) = self.btc_profile() {
            if asset == MakerAsset::Btc {
                u128::from(bp.gates().min_lock_sats)
            } else {
                1
            }
        } else {
            1
        }
    }
}

impl fmt::Display for MakerChain {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for MakerChain {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, String> {
        match s.trim().to_ascii_lowercase().as_str() {
            "eth-mainnet" => Ok(MakerChain::EthMainnet),
            "eth-sepolia" => Ok(MakerChain::EthSepolia),
            "eth-rehearsal" => Ok(MakerChain::EthRehearsal),
            "base-mainnet" => Ok(MakerChain::BaseMainnet),
            "base-sepolia" => Ok(MakerChain::BaseSepolia),
            "arbitrum-mainnet" => Ok(MakerChain::ArbitrumMainnet),
            "arbitrum-sepolia" => Ok(MakerChain::ArbitrumSepolia),
            "sol-mainnet" => Ok(MakerChain::SolMainnet),
            "sol-devnet" => Ok(MakerChain::SolDevnet),
            "sol-rehearsal" => Ok(MakerChain::SolRehearsal),
            "btc-signet" => Ok(MakerChain::BtcSignet),
            "btc-mainnet" => Ok(MakerChain::BtcMainnet),
            other => Err(format!(
                "unknown maker chain {other:?} (expected eth-mainnet, eth-sepolia, eth-rehearsal, base-mainnet, base-sepolia, arbitrum-mainnet, arbitrum-sepolia, sol-mainnet, sol-devnet, sol-rehearsal, btc-signet, or btc-mainnet)"
            )),
        }
    }
}

/// Per-market quoting parameters for one `(chain, asset)` pair.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MarketConfig {
    pub chain: MakerChain,
    pub asset: MakerAsset,
    pub enabled: bool,
    pub buy_noid_enabled: bool,
    pub sell_noid_enabled: bool,
    /// Base half-spread in basis points (`10..=5_000`).
    pub base_spread_bps: u32,
    /// Additional half-spread added per tier step (`0..=1_000`).
    pub tier_spread_step_bps: u32,
    /// Strictly increasing tier USD notional values in cents (`1_000..=5_000_000`).
    pub tiers_usd_cents: Vec<u64>,
    /// Inventory skew in basis points per 10% deviation from `target_noid_inventory_micro` (`0..=500`).
    pub skew_bps_per_10pct: u32,
    /// Target NOID inventory in micro-NOID for inventory rebalancing skew.
    pub target_noid_inventory_micro: u64,
}

impl MarketConfig {
    /// Build a conservative default market for `(chain, asset)`.
    pub fn default_for(chain: MakerChain, asset: MakerAsset, target_noid_inventory_micro: u64) -> Self {
        Self {
            chain,
            asset,
            enabled: true,
            buy_noid_enabled: true,
            sell_noid_enabled: true,
            base_spread_bps: 150,
            tier_spread_step_bps: 25,
            tiers_usd_cents: DEFAULT_TIERS_USD_CENTS.to_vec(),
            skew_bps_per_10pct: 25,
            target_noid_inventory_micro,
        }
    }

    pub fn validate(&self) -> Result<(), String> {
        if let Some(btc_profile) = self.chain.btc_profile() {
            ensure_profile_enabled(btc_profile)
                .map_err(|e| format!("market {}/{}: FAIL-CLOSED: {e}", self.chain, self.asset))?;
        }
        self.chain.validate_asset(self.asset)?;
        if !(10..=5_000).contains(&self.base_spread_bps) {
            return Err(format!(
                "market {}/{}: base_spread_bps {} out of range 10..=5000",
                self.chain, self.asset, self.base_spread_bps
            ));
        }
        if self.tier_spread_step_bps > 1_000 {
            return Err(format!(
                "market {}/{}: tier_spread_step_bps {} out of range 0..=1000",
                self.chain, self.asset, self.tier_spread_step_bps
            ));
        }
        if self.tiers_usd_cents.is_empty() {
            return Err(format!(
                "market {}/{}: tiers_usd_cents must not be empty",
                self.chain, self.asset
            ));
        }
        if self.tiers_usd_cents.len() > MAX_MARKET_TIERS {
            return Err(format!(
                "market {}/{}: tiers_usd_cents length {} exceeds maximum {MAX_MARKET_TIERS}",
                self.chain,
                self.asset,
                self.tiers_usd_cents.len()
            ));
        }
        let mut prev: Option<u64> = None;
        for (idx, &tier) in self.tiers_usd_cents.iter().enumerate() {
            if !(MIN_TIER_USD_CENTS..=MAX_TIER_USD_CENTS).contains(&tier) {
                return Err(format!(
                    "market {}/{}: tier[{idx}] = {tier} cents out of range {MIN_TIER_USD_CENTS}..={MAX_TIER_USD_CENTS}",
                    self.chain, self.asset
                ));
            }
            if let Some(p) = prev {
                if tier <= p {
                    return Err(format!(
                        "market {}/{}: tiers_usd_cents must be strictly increasing (tier[{idx}]={tier} <= {p})",
                        self.chain, self.asset
                    ));
                }
            }
            prev = Some(tier);
        }
        let max_tier_idx = u128::try_from(self.tiers_usd_cents.len() - 1).unwrap_or(0);
        let max_half_spread = u128::from(self.base_spread_bps)
            .checked_add(
                max_tier_idx
                    .checked_mul(u128::from(self.tier_spread_step_bps))
                    .ok_or_else(|| "tier spread overflow".to_string())?,
            )
            .ok_or_else(|| "tier spread overflow".to_string())?;
        if max_half_spread >= BPS_DENOM {
            return Err(format!(
                "market {}/{}: highest tier half-spread {max_half_spread} bps must be < {BPS_DENOM}",
                self.chain, self.asset
            ));
        }
        if self.skew_bps_per_10pct > 500 {
            return Err(format!(
                "market {}/{}: skew_bps_per_10pct {} out of range 0..=500",
                self.chain, self.asset, self.skew_bps_per_10pct
            ));
        }
        Ok(())
    }
}

/// Parse a Parano1d address from either 64-character hex (optional `0x` prefix) or canonical
/// bech32m (`o1...`).
pub fn parse_noid_address(label: &str, raw: &str) -> Result<Address, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(format!("{label}: address must not be empty"));
    }
    if trimmed.starts_with("o1") || trimmed.starts_with("O1") {
        return Address::parse(trimmed)
            .map_err(|e| format!("{label}: invalid Parano1d bech32m address: {e}"));
    }
    let norm = normalize_fixed_hex(label, trimmed, 32)?;
    let bytes = hex::decode(&norm).map_err(|e| format!("{label}: hex decode failed: {e}"))?;
    let arr: [u8; 32] = bytes
        .try_into()
        .map_err(|_| format!("{label}: expected 32 bytes"))?;
    Ok(Address(arr))
}

/// Configuration for the Parano1d `period_budget_wallet` (`mm_vault`) backing `sell-noid` legs.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MmVaultConfig {
    /// Hot automated market-maker spending address (64-hex or `o1...`).
    pub spending_key_hex: String,
    /// Cold owner recovery address (64-hex or `o1...`; must differ from `spending_key_hex`).
    pub recovery_key_hex: String,
    /// Optional fixed payout recipient (`None` permits funding fresh per-swap HTLC roots).
    #[serde(default)]
    pub payout_recipient_hex: Option<String>,
    /// First block height at which the hot key may spend.
    pub start_height: u64,
    /// Period duration in Parano1d blocks (`> 0`).
    pub period_blocks: u64,
    /// Per-period fee-inclusive spend cap in micro-NOID.
    pub budget_micronoid: u64,
    /// Per-call payout cap (excluding fee) in micro-NOID (`1..=budget_micronoid`).
    pub max_payout_micronoid: u64,
    /// Per-call fee ceiling in micro-NOID (`>= MIN_CONTINUING_PAYMENT_FEE_BASE`).
    pub max_fee_micronoid: u64,
    /// Minimum reserve retained in the vault after every continuing call (`> max_fee_micronoid`).
    pub min_retained_micronoid: u64,
    /// Block height from which the cold recovery key sweeps the vault (`> start_height`).
    pub recover_at: u64,
    /// Expected Parano1d continuing-call fee reserved against budget & balance per `sell-noid` lock.
    pub expected_claim_fee_micronoid: u64,
}

impl MmVaultConfig {
    /// Convert to [`MmVaultParams`] and enforce the real protocol guard
    /// [`htlc_harness::mm_vault::check_mm_vault_params`] fail-closed.
    pub fn to_mm_vault_params(&self) -> Result<MmVaultParams, String> {
        let spending_key = parse_noid_address("mm_vault.spending_key_hex", &self.spending_key_hex)?;
        let recovery_key = parse_noid_address("mm_vault.recovery_key_hex", &self.recovery_key_hex)?;
        let payout_recipient = match &self.payout_recipient_hex {
            Some(raw) => Some(parse_noid_address("mm_vault.payout_recipient_hex", raw)?),
            None => None,
        };
        let params = MmVaultParams {
            spending_key,
            recovery_key,
            payout_recipient,
            start_height: self.start_height,
            period_blocks: self.period_blocks,
            budget_micronoid: self.budget_micronoid,
            max_payout_micronoid: self.max_payout_micronoid,
            min_retained_micronoid: self.min_retained_micronoid,
            recover_at: self.recover_at,
            max_fee_micronoid: self.max_fee_micronoid,
        };
        check_mm_vault_params(&params).map_err(|e| format!("mm_vault guard refused params: {e}"))?;
        Ok(params)
    }

    /// Validate all `mm_vault` invariants plus `expected_claim_fee_micronoid` bounds.
    pub fn validate(&self) -> Result<MmVaultParams, String> {
        let params = self.to_mm_vault_params()?;
        if self.expected_claim_fee_micronoid < MIN_CONTINUING_PAYMENT_FEE_BASE {
            return Err(format!(
                "mm_vault.expected_claim_fee_micronoid {} is below minimum continuing payment fee {MIN_CONTINUING_PAYMENT_FEE_BASE}",
                self.expected_claim_fee_micronoid
            ));
        }
        if self.expected_claim_fee_micronoid > self.max_fee_micronoid {
            return Err(format!(
                "mm_vault.expected_claim_fee_micronoid {} exceeds mm_vault.max_fee_micronoid {}",
                self.expected_claim_fee_micronoid, self.max_fee_micronoid
            ));
        }
        Ok(params)
    }

    /// Maximum single continuing payout allowed given current period remaining budget and
    /// vault balance, accounting for `expected_claim_fee_micronoid` and `min_retained_micronoid`.
    pub fn max_sell_payout_micronoid(
        &self,
        remaining_period_budget_micronoid: u64,
        vault_balance_micronoid: u64,
    ) -> u64 {
        let fee = self.expected_claim_fee_micronoid;
        let budget_room = remaining_period_budget_micronoid.saturating_sub(fee);
        let reserve_room = vault_balance_micronoid
            .saturating_sub(self.min_retained_micronoid)
            .saturating_sub(fee);
        self.max_payout_micronoid.min(budget_room).min(reserve_room)
    }
}

/// Global risk limits and circuit-breaker thresholds for the maker daemon.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MakerRiskLimits {
    /// Maximum concurrent open swaps (`1..=64`, default `4`).
    pub max_open_swaps: usize,
    /// Maximum aggregate NOID exposure across all open swaps (`> 0` and `<= mm_vault.budget_micronoid`).
    pub max_total_open_noid_micro: u64,
    /// Maximum single swap NOID size (`>= MIN_NOID_DUST_MICRO` and `<= mm_vault.max_payout_micronoid`).
    pub max_single_swap_noid_micro: u64,
    /// Maximum age of reference price feed in seconds (`10..=600`, default `180`).
    pub max_price_age_secs: u64,
    /// Maximum single-tick mid-price jump in basis points (`50..=5_000`, default `1_500`).
    pub max_price_jump_bps: u32,
    /// Maximum reference venue bid-ask spread in basis points (`10..=2_500`, default `1_000`).
    pub max_ref_spread_bps: u32,
    /// T21 top-producer share threshold in basis points above which quoting halts (`500..=5_000`, default `3_500`).
    pub t21_halt_share_bps: u32,
    /// Require two independent agreeing RPC endpoints (F5). MUST be `true` if any mainnet market is enabled.
    pub require_dual_rpc: bool,
    /// Optional pinned Solana HTLC program ID (Base58). On `sol-mainnet`, must match `SOL_MAINNET.pinned_program_id`.
    #[serde(default)]
    pub sol_pinned_program_id: Option<String>,
    /// Optional kill-switch sentinel path; if present on disk, quoting halts immediately.
    #[serde(default)]
    pub kill_switch_file: Option<PathBuf>,
}

impl MakerRiskLimits {
    pub fn default_for_vault(vault: &MmVaultConfig, require_dual_rpc: bool) -> Self {
        Self {
            max_open_swaps: 4,
            max_total_open_noid_micro: vault.budget_micronoid,
            max_single_swap_noid_micro: vault.max_payout_micronoid,
            max_price_age_secs: 180,
            max_price_jump_bps: 1_500,
            max_ref_spread_bps: 1_000,
            t21_halt_share_bps: 3_500,
            require_dual_rpc,
            sol_pinned_program_id: None,
            kill_switch_file: None,
        }
    }

    pub fn validate(&self, vault: &MmVaultConfig, markets: &[MarketConfig]) -> Result<(), String> {
        if !(1..=64).contains(&self.max_open_swaps) {
            return Err(format!(
                "risk.max_open_swaps {} out of range 1..=64",
                self.max_open_swaps
            ));
        }
        if self.max_total_open_noid_micro == 0 {
            return Err("risk.max_total_open_noid_micro must be > 0".to_string());
        }
        if self.max_total_open_noid_micro > vault.budget_micronoid {
            return Err(format!(
                "risk.max_total_open_noid_micro {} exceeds mm_vault.budget_micronoid {}",
                self.max_total_open_noid_micro, vault.budget_micronoid
            ));
        }
        if self.max_single_swap_noid_micro < MIN_NOID_DUST_MICRO {
            return Err(format!(
                "risk.max_single_swap_noid_micro {} is below minimum dust floor {MIN_NOID_DUST_MICRO}",
                self.max_single_swap_noid_micro
            ));
        }
        if self.max_single_swap_noid_micro > vault.max_payout_micronoid {
            return Err(format!(
                "risk.max_single_swap_noid_micro {} exceeds mm_vault.max_payout_micronoid {}",
                self.max_single_swap_noid_micro, vault.max_payout_micronoid
            ));
        }
        if self.max_single_swap_noid_micro > self.max_total_open_noid_micro {
            return Err(format!(
                "risk.max_single_swap_noid_micro {} exceeds risk.max_total_open_noid_micro {}",
                self.max_single_swap_noid_micro, self.max_total_open_noid_micro
            ));
        }
        if !(10..=600).contains(&self.max_price_age_secs) {
            return Err(format!(
                "risk.max_price_age_secs {} out of range 10..=600",
                self.max_price_age_secs
            ));
        }
        if !(50..=5_000).contains(&self.max_price_jump_bps) {
            return Err(format!(
                "risk.max_price_jump_bps {} out of range 50..=5000",
                self.max_price_jump_bps
            ));
        }
        if !(10..=2_500).contains(&self.max_ref_spread_bps) {
            return Err(format!(
                "risk.max_ref_spread_bps {} out of range 10..=2500",
                self.max_ref_spread_bps
            ));
        }
        if !(500..=5_000).contains(&self.t21_halt_share_bps) {
            return Err(format!(
                "risk.t21_halt_share_bps {} out of range 500..=5000",
                self.t21_halt_share_bps
            ));
        }

        let parsed_sol_pin = match &self.sol_pinned_program_id {
            Some(raw) => {
                let pk = parse_pubkey_strict(raw)
                    .map_err(|e| format!("risk.sol_pinned_program_id invalid Base58 pubkey: {e}"))?;
                if is_reserved_program_id(&pk) {
                    return Err(format!(
                        "risk.sol_pinned_program_id refuses reserved Solana system/token/mint pubkey: {raw}"
                    ));
                }
                Some(pk)
            }
            None => None,
        };

        let any_mainnet_enabled = markets.iter().any(|m| m.enabled && m.chain.is_mainnet());
        if any_mainnet_enabled && !self.require_dual_rpc {
            return Err(
                "risk.require_dual_rpc must be true whenever any enabled market targets eth-mainnet, base-mainnet, arbitrum-mainnet, sol-mainnet, or btc-mainnet"
                    .to_string(),
            );
        }

        let any_sol_mainnet_enabled = markets
            .iter()
            .any(|m| m.enabled && m.chain == MakerChain::SolMainnet);
        if any_sol_mainnet_enabled {
            let Some(pinned) = SOL_MAINNET.pinned_program_id else {
                return Err(
                    "sol-mainnet market is FAIL-CLOSED: sol_params::SOL_MAINNET.pinned_program_id is None (program not deployed and pinned yet)"
                        .to_string(),
                );
            };
            if let Some(cfg_pin) = parsed_sol_pin {
                if cfg_pin != pinned {
                    return Err(format!(
                        "risk.sol_pinned_program_id {} does not match compiled SOL_MAINNET pin {}",
                        pubkey_b58(&cfg_pin),
                        pubkey_b58(&pinned)
                    ));
                }
            }
        }

        let any_btc_mainnet = markets.iter().any(|m| m.chain == MakerChain::BtcMainnet);
        if any_btc_mainnet && !BTC_MAINNET_ENABLED {
            return Err(
                "btc-mainnet market refused: Bitcoin mainnet is switched off in this build (btc_params::BTC_MAINNET_ENABLED)"
                    .to_string(),
            );
        }

        Ok(())
    }
}

/// Strictly validate and normalize a 33-byte compressed secp256k1 Bitcoin public key (66 lowercase hex).
pub fn validate_btc_pubkey(label: &str, raw: &str) -> Result<String, String> {
    if raw.trim() != raw || raw.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(format!(
            "{label}: compressed BTC pubkey must not contain leading/trailing whitespace or control characters"
        ));
    }
    let pk = btckey::parse_pubkey(raw).map_err(|e| format!("{label}: {e}"))?;
    Ok(btckey::pubkey_hex(&pk))
}

/// Strictly validate and normalize a Bitcoin SegWit Bech32/Bech32m address (`tb1...` on Signet,
/// `bc1...` on Mainnet), returning `(network, canonical_lowercase_address)`.
pub fn validate_btc_address(label: &str, raw: &str) -> Result<(BtcNetwork, String), String> {
    let (network, _ver, _prog) =
        btckey::decode_segwit_address(raw).map_err(|e| format!("{label}: {e}"))?;
    match network {
        BtcNetwork::Signet => Ok((network, raw.to_ascii_lowercase())),
        BtcNetwork::Mainnet => {
            if !BTC_MAINNET_ENABLED {
                return Err(format!(
                    "{label}: mainnet Bitcoin address (bc1...) refused: Bitcoin mainnet is switched off in this build (btc_params::BTC_MAINNET_ENABLED)"
                ));
            }
            Ok((network, raw.to_ascii_lowercase()))
        }
        BtcNetwork::Regtest => Err(format!(
            "{label}: regtest Bitcoin address (bcrt1...) is not valid for maker configs (expected Signet tb1...)"
        )),
    }
}

fn default_quote_ttl_secs() -> u64 {
    DEFAULT_QUOTE_TTL_SECS
}

fn default_max_consecutive_errors() -> u32 {
    DEFAULT_MAX_CONSECUTIVE_ERRORS
}

/// Top-level fail-closed configuration for `swap-cli maker`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MakerConfig {
    pub version: u32,
    #[serde(default)]
    pub mode: MakerMode,
    pub mm_vault: MmVaultConfig,
    pub risk: MakerRiskLimits,
    pub markets: Vec<MarketConfig>,
    #[serde(default = "default_quote_ttl_secs")]
    pub quote_ttl_secs: u64,
    #[serde(default = "default_max_consecutive_errors")]
    pub max_consecutive_errors: u32,
    /// Optional 33-byte compressed secp256k1 Bitcoin public key (66 hex chars) for BTC HTLC swaps.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub btc_pubkey: Option<String>,
    /// Optional Bitcoin SegWit Bech32/Bech32m address (`tb1...` on Signet) for BTC metadata/payouts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub btc_address: Option<String>,
    /// Optional paths to independent `mm-vault.json` shard state files (`no1d-mm-vault-state-v1`).
    /// Backward-compatible when omitted/empty; when non-empty, `MakerEngine::tick` bounds
    /// `sell-noid` concurrency by idle shard count and aggregates sell capacity across idle shards.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mm_vault_shards: Vec<PathBuf>,
}

impl MakerConfig {
    /// Construct a valid default dry-run config for a single `(chain, asset)` market.
    #[allow(clippy::too_many_arguments)]
    pub fn default_single_market(
        chain: MakerChain,
        asset: MakerAsset,
        spending_key_hex: String,
        recovery_key_hex: String,
        payout_recipient_hex: Option<String>,
        start_height: u64,
        period_blocks: u64,
        budget_micronoid: u64,
        max_payout_micronoid: u64,
        max_fee_micronoid: u64,
        min_retained_micronoid: u64,
        recover_at: u64,
        expected_claim_fee_micronoid: u64,
        target_noid_inventory_micro: u64,
    ) -> Result<Self, String> {
        let mm_vault = MmVaultConfig {
            spending_key_hex,
            recovery_key_hex,
            payout_recipient_hex,
            start_height,
            period_blocks,
            budget_micronoid,
            max_payout_micronoid,
            max_fee_micronoid,
            min_retained_micronoid,
            recover_at,
            expected_claim_fee_micronoid,
        };
        let risk = MakerRiskLimits::default_for_vault(&mm_vault, chain.is_mainnet());
        let markets = vec![MarketConfig::default_for(
            chain,
            asset,
            target_noid_inventory_micro,
        )];
        let cfg = Self {
            version: MAKER_CONFIG_VERSION,
            mode: MakerMode::DryRun,
            mm_vault,
            risk,
            markets,
            quote_ttl_secs: DEFAULT_QUOTE_TTL_SECS,
            max_consecutive_errors: DEFAULT_MAX_CONSECUTIVE_ERRORS,
            btc_pubkey: None,
            btc_address: None,
            mm_vault_shards: Vec::new(),
        };
        cfg.validate()?;
        Ok(cfg)
    }

    /// Default fee floor used by `maker init` when not overridden (`26,500 μNOID`, 8x occupancy).
    pub const fn default_max_fee_micronoid() -> u64 {
        MIN_CONTINUING_PAYMENT_FEE_MAX_OCCUPANCY
    }

    /// Return the normalized 66-char lowercase hex BTC compressed pubkey if configured.
    pub fn normalized_btc_pubkey(&self) -> Result<Option<String>, String> {
        match &self.btc_pubkey {
            Some(raw) => validate_btc_pubkey("btc_pubkey", raw).map(Some),
            None => Ok(None),
        }
    }

    /// Return the normalized lowercase Bech32/Bech32m BTC address if configured.
    pub fn normalized_btc_address(&self) -> Result<Option<String>, String> {
        match &self.btc_address {
            Some(raw) => validate_btc_address("btc_address", raw).map(|(_, addr)| Some(addr)),
            None => Ok(None),
        }
    }

    /// Validate every schema, protocol-vault, risk-limit, and market invariant fail-closed.
    /// Returns the validated [`MmVaultParams`] on success.
    pub fn validate(&self) -> Result<MmVaultParams, String> {
        if self.version != MAKER_CONFIG_VERSION {
            return Err(format!(
                "unsupported maker config version {} (expected {MAKER_CONFIG_VERSION})",
                self.version
            ));
        }
        if !(30..=3_600).contains(&self.quote_ttl_secs) {
            return Err(format!(
                "quote_ttl_secs {} out of range 30..=3600",
                self.quote_ttl_secs
            ));
        }
        if !(1..=100).contains(&self.max_consecutive_errors) {
            return Err(format!(
                "max_consecutive_errors {} out of range 1..=100",
                self.max_consecutive_errors
            ));
        }
        let vault_params = self.mm_vault.validate()?;
        if self.markets.is_empty() {
            return Err("markets must contain at least one market configuration".to_string());
        }
        let mut seen = BTreeSet::new();
        for market in &self.markets {
            market.validate()?;
            if !seen.insert((market.chain, market.asset)) {
                return Err(format!(
                    "duplicate market configuration for ({}, {})",
                    market.chain, market.asset
                ));
            }
        }
        self.risk.validate(&self.mm_vault, &self.markets)?;

        if let Some(raw_pk) = &self.btc_pubkey {
            let _ = validate_btc_pubkey("btc_pubkey", raw_pk)?;
        }
        if let Some(raw_addr) = &self.btc_address {
            let (addr_net, _) = validate_btc_address("btc_address", raw_addr)?;
            for market in &self.markets {
                if let Some(bp) = market.chain.btc_profile() {
                    if bp.network() != addr_net {
                        return Err(format!(
                            "btc_address network {} does not match configured Bitcoin chain {} (expected {})",
                            addr_net,
                            market.chain,
                            bp.network()
                        ));
                    }
                }
            }
        }

        if self.mm_vault_shards.len() > MAX_MM_VAULT_SHARDS {
            return Err(format!(
                "mm_vault_shards length {} exceeds maximum {MAX_MM_VAULT_SHARDS}",
                self.mm_vault_shards.len()
            ));
        }
        let mut seen_shards = BTreeSet::new();
        let mut seen_canonical_shards = BTreeSet::new();
        for (idx, shard_path) in self.mm_vault_shards.iter().enumerate() {
            if shard_path.as_os_str().is_empty() {
                return Err(format!("mm_vault_shards[{idx}] must not be empty"));
            }
            if !seen_shards.insert(shard_path.clone()) {
                return Err(format!(
                    "duplicate mm_vault_shards path: {}",
                    shard_path.display()
                ));
            }
            if let Ok(canon) = std::fs::canonicalize(shard_path) {
                if !seen_canonical_shards.insert(canon.clone()) {
                    return Err(format!(
                        "duplicate canonical mm_vault_shards path: {} ({})",
                        shard_path.display(),
                        canon.display()
                    ));
                }
            }
        }

        Ok(vault_params)
    }

    /// Load and validate a `MakerConfig` from disk (refuses symlinks, hardlinks,
    /// group/world-writable files, and files > 512 KiB).
    pub fn load(path: &Path) -> Result<Self, String> {
        let raw = read_hardened_maker_file(path, MAX_CONFIG_FILE_BYTES)?;
        let cfg: Self = serde_json::from_slice(&raw)
            .map_err(|e| format!("{}: invalid maker config JSON: {e}", path.display()))?;
        cfg.validate()
            .map_err(|e| format!("{}: {e}", path.display()))?;
        Ok(cfg)
    }

    /// Validate and atomically write this `MakerConfig` to disk (`0600` on Unix).
    pub fn save(&self, path: &Path, overwrite: bool) -> Result<(), String> {
        self.validate()?;
        let mut bytes = serde_json::to_vec_pretty(self)
            .map_err(|e| format!("serialize maker config: {e}"))?;
        bytes.push(b'\n');
        if overwrite {
            atomic_write_0600(path, &bytes)
        } else {
            atomic_write_new_0600(path, &bytes)
        }
    }

    /// Returns `true` if `risk.kill_switch_file` is configured and either exists on disk OR
    /// cannot be cleanly verified absent (fails closed on `PermissionDenied`, `EIO`, `ENOTDIR`, etc.).
    pub fn kill_switch_file_present(&self) -> bool {
        self.risk.kill_switch_file.as_ref().is_some_and(|p| {
            match std::fs::symlink_metadata(p) {
                Ok(_) => true,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
                Err(_) => true,
            }
        })
    }

    /// Distinct enabled chains in deterministic order.
    pub fn enabled_chains(&self) -> Vec<MakerChain> {
        let mut chains = BTreeSet::new();
        for m in &self.markets {
            if m.enabled {
                chains.insert(m.chain);
            }
        }
        chains.into_iter().collect()
    }

    /// Returns `(has_native_eth, has_erc20)` across all enabled markets targeting Ethereum `chain`.
    pub fn eth_chain_asset_modes(&self, chain: MakerChain) -> (bool, bool) {
        if !chain.is_eth() {
            return (false, false);
        }
        let mut has_native = false;
        let mut has_erc20 = false;
        for m in &self.markets {
            if m.enabled && m.chain == chain {
                match m.asset {
                    MakerAsset::Eth => has_native = true,
                    MakerAsset::Usdt | MakerAsset::Usdc => has_erc20 = true,
                    MakerAsset::Sol | MakerAsset::Btc => {}
                }
            }
        }
        (has_native, has_erc20)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::btc_params::{BTC_MAINNET, BTC_SIGNET};

    const SPEND_HEX: &str = "1111111111111111111111111111111111111111111111111111111111111111";
    const RECOV_HEX: &str = "2222222222222222222222222222222222222222222222222222222222222222";
    const PUB_G: &str = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";

    fn sample_btc_signet_cfg() -> MakerConfig {
        MakerConfig::default_single_market(
            MakerChain::BtcSignet,
            MakerAsset::Btc,
            SPEND_HEX.to_string(),
            RECOV_HEX.to_string(),
            None,
            300_000,
            2_880,
            100_000_000,
            20_000_000,
            26_500,
            1_000_000,
            300_000 + 2_880 * 30,
            26_500,
            100_000_000,
        )
        .expect("btc-signet default config valid")
    }

    #[test]
    fn btc_asset_and_chain_metadata_and_caps_match_btc_params() {
        assert_eq!(MakerAsset::Btc.as_str(), "btc");
        assert_eq!(MakerAsset::Btc.symbol(), "BTC");
        assert_eq!(MakerAsset::Btc.decimals(), 8);
        assert_eq!(MakerAsset::Btc.unit_scale(), 100_000_000);
        assert!(MakerAsset::Btc.is_btc());
        assert!(!MakerAsset::Btc.is_stablecoin());
        assert_eq!(MakerAsset::Btc.to_eth_asset(), None);
        assert_eq!(MakerAsset::Btc.to_sol_asset(), None);
        assert_eq!(MakerAsset::from_str("btc").unwrap(), MakerAsset::Btc);
        assert_eq!(MakerAsset::from_str("BTC").unwrap(), MakerAsset::Btc);

        assert_eq!(MakerChain::BtcSignet.as_str(), "btc-signet");
        assert_eq!(MakerChain::BtcSignet.chain_code(), "btc");
        assert_eq!(MakerChain::BtcSignet.network(), "signet");
        assert!(MakerChain::BtcSignet.is_btc());
        assert!(!MakerChain::BtcSignet.is_mainnet());
        assert_eq!(MakerChain::BtcSignet.default_asset(), MakerAsset::Btc);
        assert_eq!(
            MakerChain::BtcSignet.profile_max_noid_micro(),
            Some(BTC_SIGNET.max_noid_micro)
        );
        assert_eq!(
            MakerChain::BtcSignet.profile_max_quote_units(MakerAsset::Btc),
            Some(u128::from(BTC_SIGNET.max_lock_sats))
        );
        assert_eq!(
            MakerChain::BtcSignet.min_quote_units(MakerAsset::Btc),
            u128::from(BTC_SIGNET.min_lock_sats)
        );

        assert_eq!(MakerChain::BtcMainnet.as_str(), "btc-mainnet");
        assert_eq!(MakerChain::BtcMainnet.chain_code(), "btc");
        assert_eq!(MakerChain::BtcMainnet.network(), "mainnet");
        assert!(MakerChain::BtcMainnet.is_btc());
        assert!(MakerChain::BtcMainnet.is_mainnet());
        assert_eq!(MakerChain::BtcMainnet.default_asset(), MakerAsset::Btc);
        assert_eq!(
            MakerChain::BtcMainnet.profile_max_noid_micro(),
            Some(BTC_MAINNET.max_noid_micro)
        );
        assert_eq!(
            MakerChain::BtcMainnet.profile_max_quote_units(MakerAsset::Btc),
            Some(u128::from(BTC_MAINNET.max_lock_sats))
        );
        assert_eq!(
            MakerChain::BtcMainnet.min_quote_units(MakerAsset::Btc),
            u128::from(BTC_MAINNET.min_lock_sats)
        );
    }

    #[test]
    fn btc_mainnet_enabled_with_dual_rpc_guard_and_cross_chain_assets_rejected() {
        assert!(BTC_MAINNET_ENABLED, "BTC_MAINNET_ENABLED must be true in v0.6.0");
        let main_cfg = MakerConfig::default_single_market(
            MakerChain::BtcMainnet,
            MakerAsset::Btc,
            SPEND_HEX.to_string(),
            RECOV_HEX.to_string(),
            None,
            300_000,
            2_880,
            100_000_000,
            20_000_000,
            26_500,
            1_000_000,
            300_000 + 2_880 * 30,
            26_500,
            100_000_000,
        )
        .expect("btc-mainnet default config validates with dual-node mandatory");
        assert!(main_cfg.risk.require_dual_rpc);
        assert!(main_cfg.validate().is_ok());

        // Single-node btc-mainnet MUST fail closed (require_dual_rpc is mandatory on mainnet)!
        let mut single_node_mainnet = main_cfg.clone();
        single_node_mainnet.risk.require_dual_rpc = false;
        assert!(single_node_mainnet.validate().is_err());

        // Non-BTC assets rejected on BTC chains.
        for bad_asset in [
            MakerAsset::Eth,
            MakerAsset::Sol,
            MakerAsset::Usdt,
            MakerAsset::Usdc,
        ] {
            assert!(MakerChain::BtcSignet.validate_asset(bad_asset).is_err());
            assert!(MakerChain::BtcMainnet.validate_asset(bad_asset).is_err());
        }
        // BTC rejected on all ETH and SOL chains.
        for non_btc in [
            MakerChain::EthMainnet,
            MakerChain::EthSepolia,
            MakerChain::EthRehearsal,
            MakerChain::SolMainnet,
            MakerChain::SolDevnet,
            MakerChain::SolRehearsal,
        ] {
            assert!(non_btc.validate_asset(MakerAsset::Btc).is_err());
        }
    }

    #[test]
    fn btc_pubkey_and_address_validation_and_backwards_compat() {
        let mut cfg = sample_btc_signet_cfg();
        let signet_p2wpkh = btckey::encode_p2wpkh_address(&[0x11; 20], BtcNetwork::Signet);
        let signet_p2wsh = btckey::encode_p2wsh_address(&[0x22; 32], BtcNetwork::Signet);
        let mainnet_p2wpkh = btckey::encode_p2wpkh_address(&[0x11; 20], BtcNetwork::Mainnet);
        let regtest_p2wpkh = btckey::encode_p2wpkh_address(&[0x11; 20], BtcNetwork::Regtest);

        cfg.btc_pubkey = Some(PUB_G.to_string());
        cfg.btc_address = Some(signet_p2wpkh.clone());
        assert!(cfg.validate().is_ok());

        cfg.btc_address = Some(signet_p2wsh);
        assert!(cfg.validate().is_ok());

        // Cross-network guard: reject mainnet bc1... address on a btc-signet market
        cfg.btc_address = Some(mainnet_p2wpkh.clone());
        let cross_err = cfg.validate().unwrap_err();
        assert!(
            cross_err.contains("does not match configured Bitcoin chain btc-signet"),
            "{cross_err}"
        );

        // On a btc-mainnet market: accept bc1... and reject tb1...
        let mut main_cfg = sample_btc_signet_cfg();
        main_cfg.markets[0].chain = MakerChain::BtcMainnet;
        main_cfg.risk.require_dual_rpc = true;
        main_cfg.btc_pubkey = Some(PUB_G.to_string());
        main_cfg.btc_address = Some(mainnet_p2wpkh);
        assert!(main_cfg.validate().is_ok());
        main_cfg.btc_address = Some(signet_p2wpkh.clone());
        let cross_main_err = main_cfg.validate().unwrap_err();
        assert!(
            cross_main_err.contains("does not match configured Bitcoin chain btc-mainnet"),
            "{cross_main_err}"
        );

        // Reject regtest bcrt1... address
        cfg.btc_address = Some(regtest_p2wpkh);
        assert!(cfg.validate().unwrap_err().contains("regtest"));

        // Reject legacy address and invalid checksum
        cfg.btc_address = Some("1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa".to_string());
        assert!(cfg.validate().unwrap_err().contains("legacy"));
        let mut bad_cs = signet_p2wpkh;
        let last = bad_cs.pop().unwrap();
        bad_cs.push(if last == 'q' { 'p' } else { 'q' });
        cfg.btc_address = Some(bad_cs);
        assert!(cfg.validate().unwrap_err().contains("checksum"));

        // Reject invalid / off-curve pubkey
        cfg.btc_address = None;
        cfg.btc_pubkey = Some("04".to_string() + &"11".repeat(32));
        assert!(cfg.validate().is_err());
        // x = 5 is not on secp256k1 (5^3 + 7 = 132 is a quadratic non-residue mod p)
        cfg.btc_pubkey = Some(format!("02{:064x}", 5u64));
        assert!(cfg.validate().unwrap_err().contains("secp256k1"));

        // Backwards compatibility: existing ETH JSON without btc_pubkey / btc_address loads cleanly.
        let legacy_eth_cfg = MakerConfig::default_single_market(
            MakerChain::EthSepolia,
            MakerAsset::Eth,
            SPEND_HEX.to_string(),
            RECOV_HEX.to_string(),
            None,
            300_000,
            2_880,
            100_000_000,
            20_000_000,
            26_500,
            1_000_000,
            300_000 + 2_880 * 30,
            26_500,
            100_000_000,
        )
        .unwrap();
        let json_str = serde_json::to_string(&legacy_eth_cfg).unwrap();
        assert!(!json_str.contains("btc_pubkey"));
        assert!(!json_str.contains("btc_address"));
        let roundtrip: MakerConfig = serde_json::from_str(&json_str).unwrap();
        assert_eq!(roundtrip, legacy_eth_cfg);
    }

    #[test]
    fn l2_chains_base_and_arbitrum_allowlists_and_metadata() {
        assert_eq!("base-mainnet".parse::<MakerChain>().unwrap(), MakerChain::BaseMainnet);
        assert_eq!("base-sepolia".parse::<MakerChain>().unwrap(), MakerChain::BaseSepolia);
        assert_eq!("arbitrum-mainnet".parse::<MakerChain>().unwrap(), MakerChain::ArbitrumMainnet);
        assert_eq!("arbitrum-sepolia".parse::<MakerChain>().unwrap(), MakerChain::ArbitrumSepolia);

        assert!(MakerChain::BaseMainnet.is_mainnet() && MakerChain::BaseMainnet.is_eth());
        assert!(!MakerChain::BaseSepolia.is_mainnet() && MakerChain::BaseSepolia.is_eth());
        assert!(MakerChain::ArbitrumMainnet.is_mainnet() && MakerChain::ArbitrumMainnet.is_eth());
        assert!(!MakerChain::ArbitrumSepolia.is_mainnet() && MakerChain::ArbitrumSepolia.is_eth());

        assert_eq!(MakerChain::BaseMainnet.chain_code(), "base");
        assert_eq!(MakerChain::BaseMainnet.network(), "mainnet");
        assert_eq!(MakerChain::BaseSepolia.network(), "sepolia");
        assert_eq!(MakerChain::ArbitrumMainnet.chain_code(), "arbitrum");
        assert_eq!(MakerChain::ArbitrumMainnet.network(), "mainnet");

        // Base pins ETH + USDC only (no USDT).
        assert!(MakerChain::BaseMainnet.validate_asset(MakerAsset::Eth).is_ok());
        assert!(MakerChain::BaseMainnet.validate_asset(MakerAsset::Usdc).is_ok());
        assert!(MakerChain::BaseMainnet.validate_asset(MakerAsset::Usdt).is_err());
        assert!(MakerChain::BaseMainnet.validate_asset(MakerAsset::Sol).is_err());

        // Arbitrum mainnet pins ETH + USDC + USDT; Arbitrum Sepolia pins ETH + USDC only.
        assert!(MakerChain::ArbitrumMainnet.validate_asset(MakerAsset::Eth).is_ok());
        assert!(MakerChain::ArbitrumMainnet.validate_asset(MakerAsset::Usdc).is_ok());
        assert!(MakerChain::ArbitrumMainnet.validate_asset(MakerAsset::Usdt).is_ok());
        assert!(MakerChain::ArbitrumSepolia.validate_asset(MakerAsset::Eth).is_ok());
        assert!(MakerChain::ArbitrumSepolia.validate_asset(MakerAsset::Usdc).is_ok());
        assert!(MakerChain::ArbitrumSepolia.validate_asset(MakerAsset::Usdt).is_err());
    }
}
