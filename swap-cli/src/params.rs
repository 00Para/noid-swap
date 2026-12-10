//! The v1 parameters of `docs/protocol-design.md` section 9.1 and the gates
//! (I1)..(I5) of section 4.2. Every number here is a design decision; change
//! the design first, then this file, then the tests that pin the worked
//! examples of section 4.3.
//!
//! Plain words. A *timeout* is the moment after which the party who locked
//! funds can take them back if the other side never acted. Bob's safety (I1)
//! says: between the latest moment Bob might first see the secret and Alice's
//! NOID refund height `D`, there must be enough Parano1d blocks for Bob to
//! prove, submit, survive a congestion wait and an epoch rotation, and be
//! final. Alice's safety (I2) says: she must publish the secret early enough
//! that her Ethereum claim is final before Bob's Ethereum refund opens.
//!
//! # Profiles (`docs/ideas.md` idea 3)
//!
//! Every timing number the gates read lives in a [`Gates`] value, and a swap
//! carries the NAME of its profile ([`ProfileName`]) in its public section, so
//! both parties' files and the bundle commit to the same numbers:
//!
//! - `production`: the section 9.1 values (`W_A` 7,200 s, `D_offset` 738 ...).
//!   The default. A file that says nothing about a profile is `production`.
//! - `rehearsal`: the SAME formulas with smaller budgets, so the "nobody shows
//!   up" paths can be rehearsed in about an hour, and with hard caps on the
//!   amounts (at most 20 NOID and 0.01 ETH) and on the Ethereum chain (31337,
//!   a local Hardhat chain, where "final" is instant). It is derived below.
//! - `sepolia`: the rehearsal budgets with the REAL Ethereum finality (1,140 s, as in production) and
//!   the production `M_A` (1,800 s), for a run whose Ethereum leg is on the public Sepolia testnet
//!   (chain 11155111) instead of a local chain. The same caps (20 NOID, 0.01 ETH), one chain only.
//!
//! The engine, the swap-file checks and the `gates` command read every gate
//! number from `file.public.params.profile.gates()`, never from a global.
//! The `pub const` values below (`W_A_S`, `M_A_S`, `B_POST` ...) are the
//! PRODUCTION numbers, kept for the tests that pin section 4.3; nothing in the
//! engine reads them. The fee rule (`F_max`) and the chain facts (Parano1d
//! finality 18 (final iff `tip >= height + 18`), the 144-block epoch, the 5,800 minimum close fee) are the same
//! in both profiles and stay global.
//!
//! ## How the rehearsal numbers are derived
//!
//! Section 4.2 gives, for the ETH pair,
//!
//! ```text
//! RHS(I1)  = ceil((W_A + Delta_detect + 2*P_auth) / tau_fast) + B_post
//! B_post   = B_epoch + B_fee + B_final + B_safety
//! D_offset = B_fund + B_final + B_bob + RHS(I1) + margin      (D = H_create + D_offset)
//! ```
//!
//! | item | production | rehearsal | why |
//! |---|---|---|---|
//! | `W_A` | 7,200 s | 600 s | ideas idea 3 |
//! | `Delta_detect` | 300 s | 60 s | one fast poll on a local chain |
//! | `2*P_auth` | 40 s | 40 s | the same prover (M0.5 budget, 20 s each) |
//! | `B_epoch` budget | 144 | 0 | accepts the rotation risk, in a rehearsal only |
//! | `B_fee` | 60 | 10 | a local node has no relay pressure |
//! | `B_final` | 19 | 19 | the design's `B_final = NF + 1`: the inclusion block plus the finality depth `NF` = 18 ([`NOID_FINALITY_DEPTH`]); a chain fact, never shortened |
//! | `B_safety` | 31 | 5 | production: one adversarial reorg of Bob's close (18 blocks deep: 21 = `NF + RD + PA + 1`) plus the T6 guard (4 blocks) and restarts (6), `docs/formal/README.md` section 7; rehearsal: restarts only |
//! | `B_post` | 254 | 34 = 0 + 10 + 19 + 5 | |
//! | `RHS(I1)` | 631 = 377 + 254 | 69 = ceil(700/20) + 34 = 35 + 34 | |
//! | `B_fund` | 10 | 5 | |
//! | `B_bob` | 60 | 20 | |
//! | `margin` | 18 | 9 | rounding-up of `D_offset`, not an output of the formula |
//! | `D_offset` | 738 = 10+19+60+631+18 | 122 = 5+19+20+69+9 | about one hour at 30 s/block (3,660 s) |
//! | `W_A_min` | 5,400 s | 480 s | 0.8 x `W_A`; leaves Alice at least 180 s at the minimum |
//! | `M_A` | 1,800 s | 300 s | must exceed `eth_finality_s` (1,140 s vs 0 s) |
//! | `eth_finality_s` | 1,140 s (19 min) | 0 s | Hardhat mines and finalizes at once |
//! | `DE` (Ethereum inclusion delay) | 120 s | 60 s | mainnet blocks are 12 s apart: ten blocks; the local chain mines on demand and the runbook mines after every send |
//! | `RA` (Alice's rebroadcast time) | 120 s | 60 s | two polls (notice a dropped claim, resend it) |
//!
//! Lock-by heights follow: full window `D - 69` (production `D - 631`), minimum window
//! `D - (ceil(580/20) + 34) = D - 63` (production `D - 541`).
//!
//! ## How the sepolia numbers are derived
//!
//! `rehearsal` is pinned to the local Hardhat chain (31337), where Ethereum finality is instant, so its
//! `M_A` of 300 s is enough. Sepolia finalizes like mainnet (about 13 min; the budget is 1,140 s, the
//! production value), and the checker demands `M_A > eth_finality` and
//! `W_A_min - M_A >= eth_finality + Delta_detect`. Alice therefore needs a longer reveal window than in
//! the rehearsal. `M_A` stays at the production 1,800 s on purpose: `eth/scripts/live.js claim` uses 1,800 s
//! as its default `--margin-s`, so no extra flag is needed on Sepolia. Everything else is rehearsal-grade
//! (small budgets, `B_epoch` 0 accepting the rotation risk, the same caps).
//!
//! | item | rehearsal | sepolia | why |
//! |---|---|---|---|
//! | `W_A` | 600 s | 4,200 s | Alice must see Bob's lock become final (1,140 s) and still reveal before her cutoff |
//! | `Delta_detect` | 60 s | 120 s | two Sepolia blocks plus one poll of a public RPC |
//! | `2*P_auth` | 40 s | 40 s | the same prover |
//! | `B_epoch` budget | 0 | 0 | accepts the rotation risk (see the README: `D_offset` 302 > 144) |
//! | `B_fee`, `B_final`, `B_safety` | 10, 19, 5 | 10, 19, 5 | unchanged |
//! | `B_post` | 34 | 34 | |
//! | `RHS(I1)` | 69 | 252 = ceil(4,360/20) + 34 = 218 + 34 | |
//! | `B_fund`, `B_bob`, `margin` | 5, 20, 9 | 5, 20, 6 | |
//! | `D_offset` | 122 | 302 = 5+19+20+252+6 | about 2 h 31 at 30 s/block |
//! | `W_A_min` | 480 s | 3,360 s | 0.8 x `W_A`; `W_A_min - M_A` = 1,560 s >= 1,140 + 120 = 1,260 s |
//! | `M_A` | 300 s | 1,800 s | production value; live.js's default `--margin-s` |
//! | `eth_finality_s` | 0 s | 1,140 s | Sepolia finalizes in about 13 min |
//! | `DE`, `RA` | 60 s, 60 s | 120 s, 120 s | public chain, 12 s blocks (as production); M_A 1,800 >= 1,140 + 240 + 120 = 1,500 and W_A_min 3,360 >= 120 + 1,140 + 120 + 1,800 = 3,180 |
//!
//! Lock-by heights: full window `D - 252`, minimum window `D - (ceil(3,520/20) + 34) = D - 210`. A full
//! "Alice never reveals" cycle takes about `302 + 18` = 320 blocks (about 2 h 40); a happy path still
//! settles in about 45 minutes. The reveal cutoff is `T_reveal - 1,800 s`.
//!
//! [`Gates::validate`] is the one checker for these relations; both profiles
//! must pass it and a hand-made broken profile must not.

use std::fmt;
use std::str::FromStr;

use noid_tx::OwnerAuthorizationVersion;
use serde::{Deserialize, Serialize};

// ---------------------------------------------------------------- the profiles

/// The name a swap file and a bundle carry. `production` is the default and is NOT written to a file
/// (a file with no `profile` field is a production file, which keeps files written before profiles
/// existed, and the digest their secrets are sealed to, unchanged); `rehearsal` and `sepolia` are written.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProfileName {
    #[default]
    Production,
    Rehearsal,
    Sepolia,
    Base,
    BaseSepolia,
    Optimism,
    OptimismSepolia,
    Arbitrum,
    ArbitrumSepolia,
    Polygon,
    PolygonAmoy,
    Bsc,
    BscTestnet,
}

impl ProfileName {
    /// Every supported EVM profile.
    pub const ALL: &'static [ProfileName] = &[
        ProfileName::Production,
        ProfileName::Rehearsal,
        ProfileName::Sepolia,
        ProfileName::Base,
        ProfileName::BaseSepolia,
        ProfileName::Optimism,
        ProfileName::OptimismSepolia,
        ProfileName::Arbitrum,
        ProfileName::ArbitrumSepolia,
        ProfileName::Polygon,
        ProfileName::PolygonAmoy,
        ProfileName::Bsc,
        ProfileName::BscTestnet,
    ];

    /// Whether this is the default (`production`) profile, omitted from serialized swap files so
    /// pre-profile v0.2.x files keep identical bytes and digests. Every non-default profile —
    /// including other mainnets (`base`, `optimism`, `arbitrum`, `polygon`, `bsc`) — is ALWAYS written.
    pub fn is_default(&self) -> bool {
        matches!(self, ProfileName::Production)
    }

    /// Whether this profile runs on a real-value mainnet EVM chain (`production`, `base`, `optimism`,
    /// `arbitrum`, `polygon`, `bsc`) and therefore enforces all production safety gates.
    pub fn is_mainnet(&self) -> bool {
        matches!(
            self,
            ProfileName::Production
                | ProfileName::Base
                | ProfileName::Optimism
                | ProfileName::Arbitrum
                | ProfileName::Polygon
                | ProfileName::Bsc
        )
    }

    /// Alias for [`ProfileName::is_mainnet`]: all mainnet EVM profiles enforce full production gates.
    pub fn is_production(&self) -> bool {
        self.is_mainnet()
    }

    /// REVIEW-3 F5: the profiles whose `lock_eth` / `reveal_eth` need a second, independent node (or `--single-node-ok`).
    /// Every real network (all mainnets and public testnets) requires two nodes: a stranger's swap on a public testnet
    /// still has real value on the NOID side. Only `rehearsal` (a local Hardhat chain) does not.
    pub fn requires_second_node(&self) -> bool {
        !matches!(self, ProfileName::Rehearsal)
    }

    /// The native gas/value asset of this profile's EVM chain (`eth`, `pol`, or `bnb`).
    pub fn native_asset(self) -> EthAsset {
        match self {
            ProfileName::Polygon | ProfileName::PolygonAmoy => EthAsset::Pol,
            ProfileName::Bsc | ProfileName::BscTestnet => EthAsset::Bnb,
            ProfileName::Production
            | ProfileName::Rehearsal
            | ProfileName::Sepolia
            | ProfileName::Base
            | ProfileName::BaseSepolia
            | ProfileName::Optimism
            | ProfileName::OptimismSepolia
            | ProfileName::Arbitrum
            | ProfileName::ArbitrumSepolia => EthAsset::Eth,
        }
    }

    /// Whether ERC-20 swaps on this profile use `HTLCPoseidonERC20V2` (`true` for all multi-EVM
    /// L2/PoS/PoSA chains and testnets) rather than the original L1/Sepolia/Rehearsal `HTLCPoseidonERC20`.
    pub fn uses_erc20_v2(self) -> bool {
        !matches!(self, ProfileName::Production | ProfileName::Sepolia | ProfileName::Rehearsal)
    }

    /// Canonical EVM chain ID for this profile.
    pub fn default_chain_id(self) -> u64 {
        match self {
            ProfileName::Production => 1,
            ProfileName::Rehearsal => 31_337,
            ProfileName::Sepolia => 11_155_111,
            ProfileName::Base => 8_453,
            ProfileName::BaseSepolia => 84_532,
            ProfileName::Optimism => 10,
            ProfileName::OptimismSepolia => 11_155_420,
            ProfileName::Arbitrum => 42_161,
            ProfileName::ArbitrumSepolia => 421_614,
            ProfileName::Polygon => 137,
            ProfileName::PolygonAmoy => 80_002,
            ProfileName::Bsc => 56,
            ProfileName::BscTestnet => 97,
        }
    }

    /// The numbers of this profile.
    pub fn gates(self) -> &'static Gates {
        match self {
            ProfileName::Production => &PRODUCTION,
            ProfileName::Rehearsal => &REHEARSAL,
            ProfileName::Sepolia => &SEPOLIA,
            ProfileName::Base => &BASE,
            ProfileName::BaseSepolia => &BASE_SEPOLIA,
            ProfileName::Optimism => &OPTIMISM,
            ProfileName::OptimismSepolia => &OPTIMISM_SEPOLIA,
            ProfileName::Arbitrum => &ARBITRUM,
            ProfileName::ArbitrumSepolia => &ARBITRUM_SEPOLIA,
            ProfileName::Polygon => &POLYGON,
            ProfileName::PolygonAmoy => &POLYGON_AMOY,
            ProfileName::Bsc => &BSC,
            ProfileName::BscTestnet => &BSC_TESTNET,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            ProfileName::Production => "production",
            ProfileName::Rehearsal => "rehearsal",
            ProfileName::Sepolia => "sepolia",
            ProfileName::Base => "base",
            ProfileName::BaseSepolia => "base-sepolia",
            ProfileName::Optimism => "optimism",
            ProfileName::OptimismSepolia => "optimism-sepolia",
            ProfileName::Arbitrum => "arbitrum",
            ProfileName::ArbitrumSepolia => "arbitrum-sepolia",
            ProfileName::Polygon => "polygon",
            ProfileName::PolygonAmoy => "polygon-amoy",
            ProfileName::Bsc => "bsc",
            ProfileName::BscTestnet => "bsc-testnet",
        }
    }
}

impl fmt::Display for ProfileName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for ProfileName {
    type Err = String;
    fn from_str(s: &str) -> Result<Self, String> {
        match s {
            "production" => Ok(ProfileName::Production),
            "rehearsal" => Ok(ProfileName::Rehearsal),
            "sepolia" => Ok(ProfileName::Sepolia),
            "base" => Ok(ProfileName::Base),
            "base-sepolia" => Ok(ProfileName::BaseSepolia),
            "optimism" => Ok(ProfileName::Optimism),
            "optimism-sepolia" => Ok(ProfileName::OptimismSepolia),
            "arbitrum" => Ok(ProfileName::Arbitrum),
            "arbitrum-sepolia" => Ok(ProfileName::ArbitrumSepolia),
            "polygon" => Ok(ProfileName::Polygon),
            "polygon-amoy" => Ok(ProfileName::PolygonAmoy),
            "bsc" => Ok(ProfileName::Bsc),
            "bsc-testnet" => Ok(ProfileName::BscTestnet),
            other => Err(format!(
                "unknown profile {other:?} (expected production, rehearsal, sepolia, base, base-sepolia, optimism, optimism-sepolia, arbitrum, arbitrum-sepolia, polygon, polygon-amoy, bsc or bsc-testnet)"
            )),
        }
    }
}

// ---------------------------------------------------------------- Ethereum assets & token allowlist

/// Which EVM-side asset is locked in the HTLC: native ETH (default, omitted from serialized swap
/// files and bundles so v0.2.x files keep identical bytes and digests), native POL (`pol`, Polygon),
/// native BNB (`bnb`, BNB Smart Chain), or an allowlisted ERC-20 stablecoin (`usdt`, `usdc`) locked
/// in `HTLCPoseidonERC20.sol` (Ethereum L1/Sepolia/Rehearsal) or `HTLCPoseidonERC20V2.sol` (multi-EVM).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EthAsset {
    #[default]
    Eth,
    Pol,
    Bnb,
    Usdt,
    Usdc,
}

impl EthAsset {
    /// Whether this is native ETH (used for serde `skip_serializing_if` to preserve v0.2.x wire format).
    /// Non-ETH native assets (`pol`, `bnb`) are always serialized explicitly.
    pub fn is_eth(&self) -> bool {
        matches!(self, EthAsset::Eth)
    }

    /// Whether this is a native chain currency (`eth`, `pol`, or `bnb`), locked directly in `HTLCPoseidonV2` / `HTLC`.
    pub fn is_native(&self) -> bool {
        matches!(self, EthAsset::Eth | EthAsset::Pol | EthAsset::Bnb)
    }

    /// Whether this is an ERC-20 token (`usdt` or `usdc`).
    pub fn is_erc20(&self) -> bool {
        matches!(self, EthAsset::Usdt | EthAsset::Usdc)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            EthAsset::Eth => "eth",
            EthAsset::Pol => "pol",
            EthAsset::Bnb => "bnb",
            EthAsset::Usdt => "usdt",
            EthAsset::Usdc => "usdc",
        }
    }

    pub fn ticker(self) -> &'static str {
        match self {
            EthAsset::Eth => "ETH",
            EthAsset::Pol => "POL",
            EthAsset::Bnb => "BNB",
            EthAsset::Usdt => "USDT",
            EthAsset::Usdc => "USDC",
        }
    }

    /// Default decimals (`18` for native assets, `6` for standard ERC-20 USDT/USDC).
    /// Prefer [`EthAsset::decimals_for_profile`] whenever a [`ProfileName`] is known (BSC USDT/USDC use 18 decimals).
    pub fn decimals(self) -> u8 {
        match self {
            EthAsset::Eth | EthAsset::Pol | EthAsset::Bnb => 18,
            EthAsset::Usdt | EthAsset::Usdc => 6,
        }
    }

    /// Decimals of this asset on `profile`: `18` for native assets (`eth`, `pol`, `bnb`) AND for
    /// Binance-Peg `usdt`/`usdc` on `bsc` / `bsc-testnet`; `6` for `usdt`/`usdc` on all other profiles.
    pub fn decimals_for_profile(self, profile: ProfileName) -> u8 {
        match (self, profile) {
            (EthAsset::Eth | EthAsset::Pol | EthAsset::Bnb, _) => 18,
            (EthAsset::Usdt | EthAsset::Usdc, ProfileName::Bsc | ProfileName::BscTestnet) => 18,
            (EthAsset::Usdt | EthAsset::Usdc, _) => 6,
        }
    }

    pub fn unit_name(self) -> &'static str {
        match self {
            EthAsset::Eth | EthAsset::Pol | EthAsset::Bnb => "wei",
            EthAsset::Usdt => "micro-USDT",
            EthAsset::Usdc => "micro-USDC",
        }
    }

    pub fn unit_name_for_profile(self, profile: ProfileName) -> &'static str {
        match (self, profile) {
            (EthAsset::Eth | EthAsset::Pol | EthAsset::Bnb, _) => "wei",
            (EthAsset::Usdt, ProfileName::Bsc | ProfileName::BscTestnet) => "base-USDT",
            (EthAsset::Usdc, ProfileName::Bsc | ProfileName::BscTestnet) => "base-USDC",
            (EthAsset::Usdt, _) => "micro-USDT",
            (EthAsset::Usdc, _) => "micro-USDC",
        }
    }

    /// Fail-closed check that `self` is valid on `profile`:
    /// - `pol` only on `polygon` / `polygon-amoy`;
    /// - `bnb` only on `bsc` / `bsc-testnet`;
    /// - `eth` only on ETH-native profiles (`production`, `sepolia`, `rehearsal`, `base*`, `optimism*`, `arbitrum*`);
    /// - `usdt` / `usdc` only where [`allowed_token_address`] has an allowlisted contract.
    pub fn validate_for_profile(self, profile: ProfileName) -> Result<(), String> {
        if self.is_native() {
            let expected = profile.native_asset();
            if self != expected {
                return Err(format!(
                    "native asset `{self}` ({}) is not valid on the {profile} profile (expected native asset `{expected}`)",
                    self.ticker()
                ));
            }
            return Ok(());
        }
        if allowed_token_address(profile, self).is_none() {
            return Err(format!(
                "ERC-20 asset `{self}` ({}) is not allowlisted on the {profile} profile",
                self.ticker()
            ));
        }
        Ok(())
    }
}

impl fmt::Display for EthAsset {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for EthAsset {
    type Err = String;
    fn from_str(s: &str) -> Result<Self, String> {
        match s {
            "eth" => Ok(EthAsset::Eth),
            "pol" => Ok(EthAsset::Pol),
            "bnb" => Ok(EthAsset::Bnb),
            "usdt" => Ok(EthAsset::Usdt),
            "usdc" => Ok(EthAsset::Usdc),
            other => Err(format!("unknown Ethereum asset {other:?} (expected eth, pol, bnb, usdt or usdc)")),
        }
    }
}

/// Canonical Ethereum Mainnet Tether USD (USDT, 6 decimals, void-return ERC-20): `0xdAC17F958D2ee523a2206206994597C13D831ec7`.
pub const MAINNET_USDT: [u8; 20] = [
    0xda, 0xc1, 0x7f, 0x95, 0x8d, 0x2e, 0xe5, 0x23, 0xa2, 0x20, 0x62, 0x06, 0x99, 0x45, 0x97, 0xc1, 0x3d, 0x83, 0x1e, 0xc7,
];
/// Canonical Ethereum Mainnet Circle USD Coin (USDC, 6 decimals): `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48`.
pub const MAINNET_USDC: [u8; 20] = [
    0xa0, 0xb8, 0x69, 0x91, 0xc6, 0x21, 0x8b, 0x36, 0xc1, 0xd1, 0x9d, 0x4a, 0x2e, 0x9e, 0xb0, 0xce, 0x36, 0x06, 0xeb, 0x48,
];
/// Sepolia Tether USD (USDT, 6 decimals): `0x1adE36a1905c705CE492c4889c0509D4F2e64467`.
pub const SEPOLIA_USDT: [u8; 20] = [
    0x1a, 0xde, 0x36, 0xa1, 0x90, 0x5c, 0x70, 0x5c, 0xe4, 0x92, 0xc4, 0x88, 0x9c, 0x05, 0x09, 0xd4, 0xf2, 0xe6, 0x44, 0x67,
];
/// Canonical Sepolia Circle USD Coin (USDC, 6 decimals): `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238`.
pub const SEPOLIA_USDC: [u8; 20] = [
    0x1c, 0x7d, 0x4b, 0x19, 0x6c, 0xb0, 0xc7, 0xb0, 0x1d, 0x74, 0x3f, 0xbc, 0x61, 0x16, 0xa9, 0x02, 0x37, 0x9c, 0x72, 0x38,
];
/// Base Mainnet Circle USD Coin (USDC, 6 decimals): `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`.
pub const BASE_USDC: [u8; 20] = [
    0x83, 0x35, 0x89, 0xfc, 0xd6, 0xed, 0xb6, 0xe0, 0x8f, 0x4c, 0x7c, 0x32, 0xd4, 0xf7, 0x1b, 0x54, 0xbd, 0xa0, 0x29, 0x13,
];
/// Base Sepolia Circle testnet USD Coin (USDC, 6 decimals): `0x036CbD53842c5426634e7929541eC2318f3dCF7e`.
pub const BASE_SEPOLIA_USDC: [u8; 20] = [
    0x03, 0x6c, 0xbd, 0x53, 0x84, 0x2c, 0x54, 0x26, 0x63, 0x4e, 0x79, 0x29, 0x54, 0x1e, 0xc2, 0x31, 0x8f, 0x3d, 0xcf, 0x7e,
];
/// Optimism Mainnet native Circle USD Coin (USDC, 6 decimals): `0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85`.
pub const OPTIMISM_USDC: [u8; 20] = [
    0x0b, 0x2c, 0x63, 0x9c, 0x53, 0x38, 0x13, 0xf4, 0xaa, 0x9d, 0x78, 0x37, 0xca, 0xf6, 0x26, 0x53, 0xd0, 0x97, 0xff, 0x85,
];
/// Optimism Mainnet canonical Tether USD (USDT, 6 decimals): `0x94b008aA00579c1307B0EF2c499aD98a8ce58e58`.
pub const OPTIMISM_USDT: [u8; 20] = [
    0x94, 0xb0, 0x08, 0xaa, 0x00, 0x57, 0x9c, 0x13, 0x07, 0xb0, 0xef, 0x2c, 0x49, 0x9a, 0xd9, 0x8a, 0x8c, 0xe5, 0x8e, 0x58,
];
/// Optimism Sepolia Circle testnet USD Coin (USDC, 6 decimals): `0x5fd84259d66Cd46123540766Be93DFE6D43130D7`.
pub const OPTIMISM_SEPOLIA_USDC: [u8; 20] = [
    0x5f, 0xd8, 0x42, 0x59, 0xd6, 0x6c, 0xd4, 0x61, 0x23, 0x54, 0x07, 0x66, 0xbe, 0x93, 0xdf, 0xe6, 0xd4, 0x31, 0x30, 0xd7,
];
/// Arbitrum One native Circle USD Coin (USDC, 6 decimals): `0xaf88d065e77c8cC2239327C5EDb3A432268e5831`.
pub const ARBITRUM_USDC: [u8; 20] = [
    0xaf, 0x88, 0xd0, 0x65, 0xe7, 0x7c, 0x8c, 0xc2, 0x23, 0x93, 0x27, 0xc5, 0xed, 0xb3, 0xa4, 0x32, 0x26, 0x8e, 0x58, 0x31,
];
/// Arbitrum One canonical Tether USD (USDT, 6 decimals): `0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9`.
pub const ARBITRUM_USDT: [u8; 20] = [
    0xfd, 0x08, 0x6b, 0xc7, 0xcd, 0x5c, 0x48, 0x1d, 0xcc, 0x9c, 0x85, 0xeb, 0xe4, 0x78, 0xa1, 0xc0, 0xb6, 0x9f, 0xcb, 0xb9,
];
/// Arbitrum Sepolia Circle testnet USD Coin (USDC, 6 decimals): `0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d`.
pub const ARBITRUM_SEPOLIA_USDC: [u8; 20] = [
    0x75, 0xfa, 0xf1, 0x14, 0xea, 0xfb, 0x1b, 0xdb, 0xe2, 0xf0, 0x31, 0x6d, 0xf8, 0x93, 0xfd, 0x58, 0xce, 0x46, 0xaa, 0x4d,
];
/// Polygon PoS native Circle USD Coin (USDC, 6 decimals): `0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359`.
pub const POLYGON_USDC: [u8; 20] = [
    0x3c, 0x49, 0x9c, 0x54, 0x2c, 0xef, 0x5e, 0x38, 0x11, 0xe1, 0x19, 0x2c, 0xe7, 0x0d, 0x8c, 0xc0, 0x3d, 0x5c, 0x33, 0x59,
];
/// Polygon PoS Tether USD (USDT, 6 decimals): `0xc2132D05D31c914a87C6611C10748AEb04B58e8F`.
pub const POLYGON_USDT: [u8; 20] = [
    0xc2, 0x13, 0x2d, 0x05, 0xd3, 0x1c, 0x91, 0x4a, 0x87, 0xc6, 0x61, 0x1c, 0x10, 0x74, 0x8a, 0xeb, 0x04, 0xb5, 0x8e, 0x8f,
];
/// Polygon Amoy Circle testnet USD Coin (USDC, 6 decimals): `0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582`.
pub const POLYGON_AMOY_USDC: [u8; 20] = [
    0x41, 0xe9, 0x4e, 0xb0, 0x19, 0xc0, 0x76, 0x2f, 0x9b, 0xfc, 0xf9, 0xfb, 0x1e, 0x58, 0x72, 0x5b, 0xfb, 0x0e, 0x75, 0x82,
];
/// BNB Smart Chain Binance-Peg Tether USD (USDT, 18 decimals): `0x55d398326f99059fF775485246999027B3197955`.
pub const BSC_USDT: [u8; 20] = [
    0x55, 0xd3, 0x98, 0x32, 0x6f, 0x99, 0x05, 0x9f, 0xf7, 0x75, 0x48, 0x52, 0x46, 0x99, 0x90, 0x27, 0xb3, 0x19, 0x79, 0x55,
];
/// BNB Smart Chain Binance-Peg USD Coin (USDC, 18 decimals): `0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d`.
pub const BSC_USDC: [u8; 20] = [
    0x8a, 0xc7, 0x6a, 0x51, 0xcc, 0x95, 0x0d, 0x98, 0x22, 0xd6, 0x8b, 0x83, 0xfe, 0x1a, 0xd9, 0x7b, 0x32, 0xcd, 0x58, 0x0d,
];
/// Local Hardhat / rehearsal USDT (Hardhat Account #0, nonce 0): `0x5FbDB2315678afecb367f032d93F642f64180aa3`.
pub const LOCAL_USDT: [u8; 20] = [
    0x5f, 0xbd, 0xb2, 0x31, 0x56, 0x78, 0xaf, 0xec, 0xb3, 0x67, 0xf0, 0x32, 0xd9, 0x3f, 0x64, 0x2f, 0x64, 0x18, 0x0a, 0xa3,
];
/// Local Hardhat / rehearsal USDC (Hardhat Account #0, nonce 1): `0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512`.
pub const LOCAL_USDC: [u8; 20] = [
    0xe7, 0xf1, 0x72, 0x5e, 0x77, 0x34, 0xce, 0x28, 0x8f, 0x83, 0x67, 0xe1, 0xbb, 0x14, 0x3e, 0x90, 0xbb, 0x3f, 0x05, 0x12,
];

/// Allowlisted ERC-20 token contract address for `(profile, asset)`, or `None` for native assets
/// and any chain/token pair without a canonical allowlisted deployment (fail closed; mirrors
/// `eth/contracts/HTLCPoseidonERC20V2.sol::isAllowedToken`).
pub fn allowed_token_address(profile: ProfileName, asset: EthAsset) -> Option<[u8; 20]> {
    match (profile, asset) {
        (_, EthAsset::Eth | EthAsset::Pol | EthAsset::Bnb) => None,
        (ProfileName::Production, EthAsset::Usdt) => Some(MAINNET_USDT),
        (ProfileName::Production, EthAsset::Usdc) => Some(MAINNET_USDC),
        (ProfileName::Sepolia, EthAsset::Usdt) => Some(SEPOLIA_USDT),
        (ProfileName::Sepolia, EthAsset::Usdc) => Some(SEPOLIA_USDC),
        (ProfileName::Rehearsal, EthAsset::Usdt) => Some(LOCAL_USDT),
        (ProfileName::Rehearsal, EthAsset::Usdc) => Some(LOCAL_USDC),
        (ProfileName::Base, EthAsset::Usdc) => Some(BASE_USDC),
        (ProfileName::Base, EthAsset::Usdt) => None,
        (ProfileName::BaseSepolia, EthAsset::Usdc) => Some(BASE_SEPOLIA_USDC),
        (ProfileName::BaseSepolia, EthAsset::Usdt) => None,
        (ProfileName::Optimism, EthAsset::Usdc) => Some(OPTIMISM_USDC),
        (ProfileName::Optimism, EthAsset::Usdt) => Some(OPTIMISM_USDT),
        (ProfileName::OptimismSepolia, EthAsset::Usdc) => Some(OPTIMISM_SEPOLIA_USDC),
        (ProfileName::OptimismSepolia, EthAsset::Usdt) => None,
        (ProfileName::Arbitrum, EthAsset::Usdc) => Some(ARBITRUM_USDC),
        (ProfileName::Arbitrum, EthAsset::Usdt) => Some(ARBITRUM_USDT),
        (ProfileName::ArbitrumSepolia, EthAsset::Usdc) => Some(ARBITRUM_SEPOLIA_USDC),
        (ProfileName::ArbitrumSepolia, EthAsset::Usdt) => None,
        (ProfileName::Polygon, EthAsset::Usdc) => Some(POLYGON_USDC),
        (ProfileName::Polygon, EthAsset::Usdt) => Some(POLYGON_USDT),
        (ProfileName::PolygonAmoy, EthAsset::Usdc) => Some(POLYGON_AMOY_USDC),
        (ProfileName::PolygonAmoy, EthAsset::Usdt) => None,
        (ProfileName::Bsc, EthAsset::Usdt) => Some(BSC_USDT),
        (ProfileName::Bsc, EthAsset::Usdc) => Some(BSC_USDC),
        (ProfileName::BscTestnet, EthAsset::Usdt | EthAsset::Usdc) => None,
    }
}

// ---------------------------------------------------------------- the contract version

/// Which Parano1d contract the NOID is locked in. Like [`ProfileName`], the default (`1`) is NOT written
/// to a swap file or bundle, so a file with no `contract_version` field is a v1 file and keeps its digest
/// (the value the secret is sealed to) unchanged; `2` is written.
///
/// - `1`: `HashTimeLock` (`parano1d/contracts/htlc.pruv`). A close may pay any fee in
///   `[MIN_CLOSE_FEE, max_fee]`; `max_fee` is a ceiling.
/// - `2`: `HashTimeLockV2` (`parano1d/contracts/htlc_v2.pruv`). Every close pays EXACTLY `max_fee`
///   (`docs/htlc-v2-fixed-fee.md`); `max_fee` is also the price. A different program, so a different
///   contract address for the same parameters.
///
/// The version is committed on both sides by the opening itself (the code id is part of the 699 bytes
/// and of the address): both parties rebuild the opening from the version, and a bundle whose version
/// field was changed or removed no longer rebuilds byte-for-byte.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(try_from = "u8", into = "u8")]
pub enum ContractVersion {
    #[default]
    V1,
    V2,
}

impl ContractVersion {
    pub fn is_v1(&self) -> bool {
        matches!(self, ContractVersion::V1)
    }

    pub fn number(self) -> u8 {
        match self {
            ContractVersion::V1 => 1,
            ContractVersion::V2 => 2,
        }
    }

    /// v2 closes pay exactly `max_fee`; v1 closes pay anything in `[MIN_CLOSE_FEE, max_fee]`.
    pub fn is_fixed_fee(self) -> bool {
        matches!(self, ContractVersion::V2)
    }

    /// The `F_max` headroom factor over the observed fee floor: 3 for v1 (`F_MAX_ESTIMATE_MULTIPLIER`), 5 for v2
    /// (`F_MAX_FLOOR_MULTIPLIER_V2`, `docs/htlc-v2-fixed-fee.md` section 5).
    pub fn f_max_multiplier(self) -> u64 {
        match self {
            ContractVersion::V1 => F_MAX_ESTIMATE_MULTIPLIER,
            ContractVersion::V2 => F_MAX_FLOOR_MULTIPLIER_V2,
        }
    }

    /// The Pruv source the version compiles from, relative to the repository root.
    pub fn source_path(self) -> &'static str {
        match self {
            ContractVersion::V1 => "parano1d/contracts/htlc.pruv",
            ContractVersion::V2 => "parano1d/contracts/htlc_v2.pruv",
        }
    }

    /// The contract's name in the Pruv source.
    pub fn contract_name(self) -> &'static str {
        match self {
            ContractVersion::V1 => "HashTimeLock",
            ContractVersion::V2 => "HashTimeLockV2",
        }
    }

    /// The only fee a close may pay, or the `(min, max)` range for v1.
    pub fn allowed_fee_range(self, max_fee: u64) -> (u64, u64) {
        match self {
            ContractVersion::V1 => (MIN_CLOSE_FEE, max_fee),
            ContractVersion::V2 => (max_fee, max_fee),
        }
    }
}

impl From<ContractVersion> for u8 {
    fn from(v: ContractVersion) -> u8 {
        v.number()
    }
}

impl TryFrom<u8> for ContractVersion {
    type Error = String;
    fn try_from(n: u8) -> Result<Self, String> {
        match n {
            1 => Ok(ContractVersion::V1),
            2 => Ok(ContractVersion::V2),
            other => Err(format!("unknown contract_version {other} (expected 1 or 2)")),
        }
    }
}

impl fmt::Display for ContractVersion {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.number())
    }
}

impl FromStr for ContractVersion {
    type Err = String;
    fn from_str(s: &str) -> Result<Self, String> {
        match s {
            "1" => Ok(ContractVersion::V1),
            "2" => Ok(ContractVersion::V2),
            other => Err(format!("unknown contract version {other:?} (expected 1 or 2)")),
        }
    }
}

/// Every timing number the gates (I1)..(I5) read, plus the amount and chain caps of a profile.
/// Times are seconds, heights are Parano1d blocks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Gates {
    pub name: ProfileName,
    /// Parano1d planning-fast block interval: blocks are assumed to arrive this fast.
    pub tau_fast_s: u64,
    /// Alice's reveal window after Bob's lock, and its minimum (I3).
    pub w_a_s: u64,
    pub w_a_min_s: u64,
    /// Alice's reveal margin before `T_reveal` (I2).
    pub m_a_s: u64,
    /// Reveal detection latency.
    pub delta_detect_s: u64,
    /// Authorization proving budget, spent twice in (I1).
    pub p_auth_budget_s: u64,
    /// Time for an Ethereum lock/claim to become final on the chain this profile runs on.
    pub eth_finality_s: u64,
    /// Ethereum inclusion-delay budget `DE` (seconds): how long a correctly priced transaction may take to be mined after it is sent
    /// (formal model, `docs/formal/README.md` section 7). Mainnet and Sepolia blocks are 12 s apart, so 120 s is ten blocks; the local
    /// chain mines on demand and the runbook mines after every send, so 60 s.
    pub de_s: u64,
    /// Alice's rebroadcast time `RA` (seconds): from her claim being dropped from a block to her next attempt being sent (one poll to
    /// notice, one to resend). 120 s on the public chains (two polls of 60 s); 60 s on the local chain.
    pub ra_s: u64,
    /// REVIEW-4 R4-11: how long a submitted Ethereum transaction (lock, reveal, refund) may stay unseen before the engine looks at it as
    /// possibly dropped (together with the nonce rule, never the clock alone). 600 s (fifty blocks) on the public chains; 120 s on the
    /// local chain, which mines on demand and whose whole reveal window is 600 s.
    pub tx_grace_s: u64,
    /// REVIEW-5 R5-5: the youngest a pending intent may be for `intent --cancel` to drop it (seconds): a send made a moment ago can sit in a
    /// node's mempool where this tool's reads do not show it yet.
    pub min_cancel_age_s: u64,
    /// REVIEW-5 R5-5: how long after a cancelled funding or lock an `abort` is still not recorded (seconds). With `min_cancel_age_s` this
    /// bounds how late a cancelled lock can still land and be accepted: `W_A < W_A_min + min_cancel_age + abort_after_cancel` ([`Gates::validate`]).
    pub abort_after_cancel_s: u64,
    /// Budget for one epoch-anchor rotation (blocks). The CHAIN's epoch length is [`B_EPOCH`].
    pub b_epoch_budget: u64,
    pub b_fee: u64,
    /// The design's `B_final = NF + 1` (blocks): the inclusion block plus the Parano1d finality depth. Must equal [`B_FINAL`]: a profile cannot change the chain.
    pub b_final: u64,
    pub b_safety: u64,
    /// Blocks Alice allows for her funding to be included.
    pub b_fund: u64,
    /// Bob must lock within this many blocks after Alice's funding is final.
    pub b_bob: u64,
    /// The deliberate rounding-up in `D_offset`.
    pub margin: u64,
    /// `D = H_create + d_offset`.
    pub d_offset: u64,
    /// Refuse a swap of more than this many micro-NOID (`None` = no cap).
    pub max_noid_micro: Option<u64>,
    /// Refuse a swap of more than this many native wei (ETH, POL, or BNB; `None` = no cap).
    pub max_eth_wei: Option<u128>,
    /// Refuse an ERC-20 USDT swap of more than this many base units (`10^-6` on ETH/L2/Polygon, `10^-18` on BSC; `None` = no cap).
    pub max_usdt_units: Option<u128>,
    /// Refuse an ERC-20 USDC swap of more than this many base units (`10^-6` on ETH/L2/Polygon, `10^-18` on BSC; `None` = no cap).
    pub max_usdc_units: Option<u128>,
    /// Refuse any Ethereum chain id not in this list (`None` = any).
    pub eth_chain_ids: Option<&'static [u64]>,
    /// Minimum head-minus-lock block confirmation floor on top of `finalized_block >= lock_block`
    /// (`0` on Ethereum L1/L2s where `finalized` is L1 Casper-FFG; `64` on Polygon PoS, `30` on BSC PoSA).
    pub min_eth_confirmations: u64,
    /// Maximum allowed finalized-block timestamp skew between two independent EVM RPCs (seconds; 768 s = 2 L1 epochs).
    pub max_eth_finalized_diff_s: u64,
    /// Maximum finalized-block height difference between two independent EVM RPCs
    /// (64 on Ethereum L1, 400 on Base/OP/Polygon, 3,200 on Arbitrum, 1,024 on BSC).
    /// Enforced alongside `max_eth_finalized_diff_s` (and acts as the fallback on non-mainnet
    /// profiles when either RPC omits `finalized_timestamp`).
    pub max_eth_finalized_diff_blocks: u64,
    /// Producer-concentration screen (threat T21, `docs/bob-concentration-gate.md`): the long window, in Parano1d blocks (about 24 hours).
    pub producer_window_long: u64,
    /// The short window (about 6 hours, the span of a swap). Both windows must pass.
    pub producer_window_short: u64,
    /// The largest share of one address allowed in either window, in permille; a share exactly at the limit passes.
    pub producer_limit_permille: u64,
    /// The two largest addresses together above this share of either window (permille) draw a warning, never a refusal.
    pub producer_top_two_permille: u64,
    /// `true`: Bob's `lock_eth` is not offered when the second-node cross-check refuses or a remembered disagreement holds (`--accept-producer-concentration` waives that). Since 0.2.0 the producer SHARE (high or unknown) never refuses: it only warns.
    /// `false`: the same evaluation runs and prints a warning; the lock is offered as before.
    pub producer_gate_enforced: bool,
}

/// Section 9.1 as it stood on 2026-11-04.
pub const PRODUCTION: Gates = Gates {
    name: ProfileName::Production,
    tau_fast_s: 20,
    w_a_s: 7_200,
    w_a_min_s: 5_400,
    m_a_s: 1_800,
    delta_detect_s: 300,
    p_auth_budget_s: 20,
    eth_finality_s: 1_140,
    de_s: 120,
    ra_s: 120,
    tx_grace_s: 600,
    min_cancel_age_s: 600,
    abort_after_cancel_s: 3_600,
    b_epoch_budget: 144,
    b_fee: 60,
    b_final: 19,
    b_safety: 31,
    b_fund: 10,
    b_bob: 60,
    margin: 18,
    d_offset: 738,
    max_noid_micro: Some(20_000_000_000),
    max_eth_wei: Some(1_000_000_000_000_000_000),
    max_usdt_units: Some(2_500_000_000),
    max_usdc_units: Some(2_500_000_000),
    eth_chain_ids: Some(&[1]),
    min_eth_confirmations: 0,
    max_eth_finalized_diff_s: 768,
    max_eth_finalized_diff_blocks: 64,
    producer_window_long: 2_880,
    producer_window_short: 720,
    producer_limit_permille: 350,
    producer_top_two_permille: 500,
    producer_gate_enforced: true,
};

/// The rehearsal profile: derivation in the module documentation. At most 20 NOID, 0.01 ETH, 25 USDT/USDC, chain 31337.
pub const REHEARSAL: Gates = Gates {
    name: ProfileName::Rehearsal,
    tau_fast_s: 20,
    w_a_s: 600,
    w_a_min_s: 480,
    m_a_s: 300,
    delta_detect_s: 60,
    p_auth_budget_s: 20,
    eth_finality_s: 0,
    de_s: 60,
    ra_s: 60,
    tx_grace_s: 120,
    min_cancel_age_s: 120,
    abort_after_cancel_s: 600,
    b_epoch_budget: 0,
    b_fee: 10,
    b_final: 19,
    b_safety: 5,
    b_fund: 5,
    b_bob: 20,
    margin: 9,
    d_offset: 122,
    max_noid_micro: Some(20_000_000),
    max_eth_wei: Some(10_000_000_000_000_000),
    max_usdt_units: Some(25_000_000),
    max_usdc_units: Some(25_000_000),
    eth_chain_ids: Some(&[31_337]),
    min_eth_confirmations: 0,
    max_eth_finalized_diff_s: 768,
    max_eth_finalized_diff_blocks: 64,
    producer_window_long: 2_880,
    producer_window_short: 720,
    producer_limit_permille: 280,
    producer_top_two_permille: 500,
    producer_gate_enforced: false,
};

/// The sepolia profile: rehearsal budgets with the real Ethereum finality (1,140 s) and the production
/// M_A (1,800 s = live.js's default --margin-s). At most 20 NOID, 0.01 ETH, 25 USDT/USDC, chain 11155111 only.
pub const SEPOLIA: Gates = Gates {
    name: ProfileName::Sepolia,
    tau_fast_s: 20,
    w_a_s: 4_200,
    w_a_min_s: 3_360,
    m_a_s: 1_800,
    delta_detect_s: 120,
    p_auth_budget_s: 20,
    eth_finality_s: 1_140,
    de_s: 120,
    ra_s: 120,
    tx_grace_s: 600,
    min_cancel_age_s: 600,
    abort_after_cancel_s: 3_600,
    b_epoch_budget: 0,
    b_fee: 10,
    b_final: 19,
    b_safety: 5,
    b_fund: 5,
    b_bob: 20,
    margin: 6,
    d_offset: 302,
    max_noid_micro: Some(20_000_000),
    max_eth_wei: Some(10_000_000_000_000_000),
    max_usdt_units: Some(25_000_000),
    max_usdc_units: Some(25_000_000),
    eth_chain_ids: Some(&[11_155_111]),
    min_eth_confirmations: 0,
    max_eth_finalized_diff_s: 768,
    max_eth_finalized_diff_blocks: 64,
    producer_window_long: 2_880,
    producer_window_short: 720,
    producer_limit_permille: 280,
    producer_top_two_permille: 500,
    producer_gate_enforced: false,
};

/// Base Mainnet (OP Stack L2, chain 8453): L1-derived finality (1,440 s), M_A 2,100 s, W_A 7,200 s.
/// Caps: 20,000 NOID, 1 ETH, 2,500 USDC (6-dec; USDT not allowlisted on Base).
pub const BASE: Gates = Gates {
    name: ProfileName::Base,
    tau_fast_s: 20,
    w_a_s: 7_200,
    w_a_min_s: 5_400,
    m_a_s: 2_100,
    delta_detect_s: 300,
    p_auth_budget_s: 20,
    eth_finality_s: 1_440,
    de_s: 120,
    ra_s: 120,
    tx_grace_s: 600,
    min_cancel_age_s: 600,
    abort_after_cancel_s: 3_600,
    b_epoch_budget: 144,
    b_fee: 60,
    b_final: 19,
    b_safety: 31,
    b_fund: 10,
    b_bob: 60,
    margin: 18,
    d_offset: 738,
    max_noid_micro: Some(20_000_000_000),
    max_eth_wei: Some(1_000_000_000_000_000_000),
    max_usdt_units: Some(2_500_000_000),
    max_usdc_units: Some(2_500_000_000),
    eth_chain_ids: Some(&[8_453]),
    min_eth_confirmations: 0,
    max_eth_finalized_diff_s: 768,
    max_eth_finalized_diff_blocks: 400,
    producer_window_long: 2_880,
    producer_window_short: 720,
    producer_limit_permille: 350,
    producer_top_two_permille: 500,
    producer_gate_enforced: true,
};

/// Base Sepolia testnet (chain 84532): same L2 timing envelope as Base, testnet caps (20 NOID, 0.01 ETH, 25 USDC).
pub const BASE_SEPOLIA: Gates = Gates {
    name: ProfileName::BaseSepolia,
    max_noid_micro: Some(20_000_000),
    max_eth_wei: Some(10_000_000_000_000_000),
    max_usdt_units: Some(25_000_000),
    max_usdc_units: Some(25_000_000),
    eth_chain_ids: Some(&[84_532]),
    producer_limit_permille: 280,
    producer_gate_enforced: false,
    ..BASE
};

/// Optimism Mainnet (OP Stack L2, chain 10): L1-derived finality (1,440 s), M_A 2,100 s, W_A 7,200 s.
/// Caps: 20,000 NOID, 1 ETH, 2,500 USDT/USDC (6-dec).
pub const OPTIMISM: Gates = Gates {
    name: ProfileName::Optimism,
    eth_chain_ids: Some(&[10]),
    max_eth_finalized_diff_blocks: 400,
    ..BASE
};

/// Optimism Sepolia testnet (chain 11155420): same L2 timing envelope, testnet caps (20 NOID, 0.01 ETH, 25 USDC).
pub const OPTIMISM_SEPOLIA: Gates = Gates {
    name: ProfileName::OptimismSepolia,
    eth_chain_ids: Some(&[11_155_420]),
    ..BASE_SEPOLIA
};

/// Arbitrum One (Nitro L2, chain 42161): L1-derived finality (1,440 s), M_A 2,100 s, W_A 7,200 s.
/// 250 ms L2 blocks => 3,200-block fallback finalized-diff limit (~2 L1 epochs); time-based 768 s check is primary.
/// Caps: 20,000 NOID, 1 ETH, 2,500 USDT/USDC (6-dec).
pub const ARBITRUM: Gates = Gates {
    name: ProfileName::Arbitrum,
    eth_chain_ids: Some(&[42_161]),
    max_eth_finalized_diff_blocks: 3_200,
    ..BASE
};

/// Arbitrum Sepolia testnet (chain 421614): same L2 timing envelope, testnet caps (20 NOID, 0.01 ETH, 25 USDC).
pub const ARBITRUM_SEPOLIA: Gates = Gates {
    name: ProfileName::ArbitrumSepolia,
    eth_chain_ids: Some(&[421_614]),
    max_eth_finalized_diff_blocks: 3_200,
    ..BASE_SEPOLIA
};

/// Polygon PoS Mainnet (chain 137): PoS fast finality (300 s budget) + 64-confirmation floor.
/// Caps: 20,000 NOID, 5,000 POL, 2,500 USDT/USDC (6-dec).
pub const POLYGON: Gates = Gates {
    name: ProfileName::Polygon,
    tau_fast_s: 20,
    w_a_s: 3_600,
    w_a_min_s: 2_400,
    m_a_s: 900,
    delta_detect_s: 180,
    p_auth_budget_s: 20,
    eth_finality_s: 300,
    de_s: 120,
    ra_s: 120,
    tx_grace_s: 480,
    min_cancel_age_s: 600,
    abort_after_cancel_s: 1_800,
    b_epoch_budget: 144,
    b_fee: 60,
    b_final: 19,
    b_safety: 31,
    b_fund: 10,
    b_bob: 60,
    margin: 18,
    d_offset: 552,
    max_noid_micro: Some(20_000_000_000),
    max_eth_wei: Some(5_000_000_000_000_000_000_000),
    max_usdt_units: Some(2_500_000_000),
    max_usdc_units: Some(2_500_000_000),
    eth_chain_ids: Some(&[137]),
    min_eth_confirmations: 64,
    max_eth_finalized_diff_s: 768,
    max_eth_finalized_diff_blocks: 400,
    producer_window_long: 2_880,
    producer_window_short: 720,
    producer_limit_permille: 350,
    producer_top_two_permille: 500,
    producer_gate_enforced: true,
};

/// Polygon Amoy testnet (chain 80002): 16-confirmation floor, testnet caps (20 NOID, 50 POL, 25 USDC).
pub const POLYGON_AMOY: Gates = Gates {
    name: ProfileName::PolygonAmoy,
    max_noid_micro: Some(20_000_000),
    max_eth_wei: Some(50_000_000_000_000_000_000),
    max_usdt_units: Some(25_000_000),
    max_usdc_units: Some(25_000_000),
    eth_chain_ids: Some(&[80_002]),
    min_eth_confirmations: 16,
    producer_limit_permille: 280,
    producer_gate_enforced: false,
    ..POLYGON
};

/// BNB Smart Chain Mainnet (chain 56): PoSA fast finality (300 s budget) + 30-confirmation floor.
/// Caps: 20,000 NOID, 5 BNB, 2,500 USDT/USDC (18-decimal Binance-Peg tokens!).
pub const BSC: Gates = Gates {
    name: ProfileName::Bsc,
    max_eth_wei: Some(5_000_000_000_000_000_000),
    max_usdt_units: Some(2_500_000_000_000_000_000_000),
    max_usdc_units: Some(2_500_000_000_000_000_000_000),
    eth_chain_ids: Some(&[56]),
    min_eth_confirmations: 30,
    max_eth_finalized_diff_s: 768,
    max_eth_finalized_diff_blocks: 1_024,
    ..POLYGON
};

/// BNB Smart Chain Testnet (chain 97): 15-confirmation floor, testnet caps (20 NOID, 0.05 BNB; no allowlisted ERC-20).
pub const BSC_TESTNET: Gates = Gates {
    name: ProfileName::BscTestnet,
    max_noid_micro: Some(20_000_000),
    max_eth_wei: Some(50_000_000_000_000_000),
    max_usdt_units: Some(25_000_000_000_000_000_000),
    max_usdc_units: Some(25_000_000_000_000_000_000),
    eth_chain_ids: Some(&[97]),
    min_eth_confirmations: 15,
    producer_limit_permille: 280,
    producer_gate_enforced: false,
    ..BSC
};

// ---------------------------------------------------------------- chain facts and production values

/// Parano1d planning-fast block interval (seconds), production.
pub const TAU_FAST_S: u64 = PRODUCTION.tau_fast_s;
/// Parano1d nominal block interval (seconds), for display only.
pub const TAU_NOM_S: u64 = 30;
/// Parano1d finality depth `NF`: an inclusion at height `h` is final once `tip >= h + 18`, and a reorg may replace up to 18
/// descendants of a block. A chain fact, every profile. The vendored rule is `is_final(block_height, tip_height)` =
/// `tip_height >= block_height + CONSENSUS_FINALITY_DEPTH` with `CONSENSUS_FINALITY_DEPTH = 18`
/// (`vendor/parano1d/noid_chain/src/consensus/header.rs` and `params.rs`; `fork_choice::reorg_allowed` is `n <= 18`). A test pins this
/// constant to those sources.
pub const NOID_FINALITY_DEPTH: u64 = 18;
/// The design's budget term `B_final = NF + 1` (19): the inclusion block plus the finality depth. It is what `Gates::b_final`,
/// `B_post`, `D_offset` and the claim target margin use. A chain fact: every profile.
pub const B_FINAL: u64 = NOID_FINALITY_DEPTH + 1;
const _: () = assert!(B_FINAL == NOID_FINALITY_DEPTH + 1);
/// One transaction-epoch anchor rotation (`noid_tx::TX_EPOCH_BLOCKS`): the chain's epoch length, not a budget.
pub const B_EPOCH: u64 = 144;
/// Relay-floor / congestion wait budget (blocks), production.
pub const B_FEE: u64 = PRODUCTION.b_fee;
/// Operational slack (blocks), production.
pub const B_SAFETY: u64 = PRODUCTION.b_safety;
/// `B_post = B_epoch + B_fee + B_final + B_safety`, production.
pub const B_POST: u64 = PRODUCTION.b_post();
/// Authorization proving budget (seconds), spent twice in (I1). M0.5 measured
/// p50 1.5 s and a worst p99 of 6.0 s on the owner's 3 GB VM; budget = 3 x 6.0, rounded.
pub const P_AUTH_BUDGET_S: u64 = PRODUCTION.p_auth_budget_s;
/// Ethereum reveal detection latency (seconds), production.
pub const DELTA_DETECT_S: u64 = PRODUCTION.delta_detect_s;
/// Alice's reveal margin before `T_reveal` (seconds), production.
pub const M_A_S: u64 = PRODUCTION.m_a_s;
/// Alice's reveal window after Bob's lock (seconds) and its minimum, production.
pub const W_A_S: u64 = PRODUCTION.w_a_s;
pub const W_A_MIN_S: u64 = PRODUCTION.w_a_min_s;
/// Blocks Alice allows for her funding to be included, production.
pub const B_FUND: u64 = PRODUCTION.b_fund;
/// Bob must lock within this many blocks after Alice's funding is final, production.
pub const B_BOB: u64 = PRODUCTION.b_bob;
/// ETH pair: `D = H_create + 738` (about 6 h at 30 s/block), production.
pub const ETH_D_OFFSET: u64 = PRODUCTION.d_offset;
/// Hard rule: Bob's claim must be included at `h <= D - 1`; target `h <= D - 19`. Alice's refund is first includable when the tip is
/// `D - 1` ([`alice_refund_ready`]), and a claim included at `h` is final at tip `h + 18`, so the latest claim that is final before
/// her refund can open has `h + 18 <= D - 1`, which is `h + B_FINAL <= D`.
pub const CLAIM_TARGET_MARGIN: u64 = B_FINAL;

/// `F_max = max(50,000, 3 x estimateFeeDetailed(1,1))`, and at most 1 % of `V`. Fee policy, the
/// same in every profile.
pub const F_MAX_FLOOR_MICRONOID: u64 = 50_000;
pub const F_MAX_ESTIMATE_MULTIPLIER: u64 = 3;
/// Contract v2 (`HashTimeLockV2`): `max_fee` is both the ceiling and the exact price of every close, so it is
/// chosen once with more headroom: `F_max = max(50,000, 5 x floor_seen)` where `floor_seen` is the larger of the live
/// `estimateFeeDetailed(1,1)` and the highest relay floor the operator saw in the last 24 h
/// (`docs/htlc-v2-fixed-fee.md` section 5). Still at most 1 % of `V` (`F_MAX_MAX_PERCENT_OF_V`).
pub const F_MAX_FLOOR_MULTIPLIER_V2: u64 = 5;
pub const F_MAX_MAX_PERCENT_OF_V: u64 = 1;

/// Smallest fee the chain accepts for a 1-in/1-out close (harness `MIN_CLOSE_FEE`).
pub const MIN_CLOSE_FEE: u64 = htlc_harness::MIN_CLOSE_FEE;

/// v2.1 activation height: owner-authorization V3 -> V4 (harness mirror of
/// `noid_chain::consensus::params`).
pub const V2_1_ACTIVATION_HEIGHT: u64 = htlc_harness::V2_1_ACTIVATION_HEIGHT;
/// Scheduled Parano1d owner-authorization proof-version activation boundaries.
///
/// Today only v2.1 (`V3 -> V4` at `279,370`) is active; when a future upgrade (e.g. V5)
/// commits a mainnet activation height `H`, append `H` here alongside updating
/// `htlc_harness::auth_version_at`.
pub const AUTH_BOUNDARIES: &[u64] = &[V2_1_ACTIVATION_HEIGHT];
/// Trials start only at `activation + NF` = `activation + 18` (PROJECT.md decision 8).
pub const TRIAL_START_HEIGHT: u64 = V2_1_ACTIVATION_HEIGHT + NOID_FINALITY_DEPTH;

/// Smallest owner-authorization boundary `b` in `boundaries` strictly greater than `h`,
/// or `None` if no scheduled boundary lies ahead of `h`.
pub fn next_auth_boundary_in(h: u64, boundaries: &[u64]) -> Option<u64> {
    boundaries.iter().copied().filter(|&b| b > h).min()
}

/// Smallest scheduled owner-authorization boundary in [`AUTH_BOUNDARIES`] strictly greater than `h`.
pub fn next_auth_boundary(h: u64) -> Option<u64> {
    next_auth_boundary_in(h, AUTH_BOUNDARIES)
}

/// Structured `"i5"` JSON payload emitted by ETH, SOL, and BTC `tick` commands from
/// `check_i5_load()` / `check_i5_load_warning()`:
/// - `Ok(None)` -> `{"state": "pass", "ok": true}`
/// - `Ok(Some(warning))` -> `{"state": "closing", "ok": true, "detail": warning}`
/// - `Err(e)` -> `{"state": "fail", "ok": false, "detail": e.to_string()}`
pub fn i5_load_status_json<E: fmt::Display>(res: &Result<Option<String>, E>) -> serde_json::Value {
    match res {
        Ok(None) => serde_json::json!({
            "state": "pass",
            "ok": true,
        }),
        Ok(Some(warning)) => serde_json::json!({
            "state": "closing",
            "ok": true,
            "detail": warning,
        }),
        Err(e) => serde_json::json!({
            "state": "fail",
            "ok": false,
            "detail": e.to_string(),
        }),
    }
}

/// T6, production: do not start a proof in the last `ceil(P_auth / tau_fast) + 3` blocks of
/// an epoch; wait for the boundary instead. With `P_auth` = 20 s that is 4.
pub const ROTATION_GUARD_BLOCKS: u64 = PRODUCTION.rotation_guard_blocks();

/// REVIEW-3 F1: `keccak256` of the runtime code of `eth/contracts/HTLC.sol` (the artifact's `deployedBytecode`, 2,633 bytes,
/// Hardhat with solc 0.8.24), `0xa906117f..45e2f`. It is a constant of this build, not something an operator types: the local
/// run-1 deployment and the Sepolia deployment both reported exactly this
/// value. A contract with any other code hash is a different contract and every ETH spend against it is refused; there is no
/// override. A unit test compares it with the local artifact whenever `eth/artifacts` has been compiled.
pub const HTLC_CODE_HASH: [u8; 32] = [
    0xa9, 0x06, 0x11, 0x7f, 0xc4, 0xe6, 0x04, 0xbd, 0x25, 0xfc, 0xee, 0x2a, 0x6a, 0x41, 0xda, 0x8b,
    0x82, 0x4e, 0xc9, 0xb4, 0xa1, 0x7d, 0x10, 0x13, 0x77, 0x04, 0xe7, 0xda, 0x42, 0x54, 0x5e, 0x2f,
];

/// `keccak256` of the runtime code of `eth/contracts/HTLCPoseidonV2.sol` (the artifact's `deployedBytecode`, 15,300 bytes, Hardhat with
/// solc 0.8.24, optimizer 200, `cancun`; `docs/poseidon-leg.md` section 8.4), `0xf510d2a3..43ff3`. The code hash of the `poseidon`
/// lock kind, a constant of this build exactly like [`HTLC_CODE_HASH`]; the two are never interchangeable (same ABI shape, so a wrong
/// pin would not show in the ABI). A unit test compares it with the local artifact whenever `eth/artifacts` has been compiled.
pub const HTLC_POSEIDON_V2_CODE_HASH: [u8; 32] = [
    0xf5, 0x10, 0xd2, 0xa3, 0x68, 0xc7, 0x30, 0x33, 0x9f, 0xa7, 0xcf, 0x5e, 0x02, 0x3b, 0xcf, 0x24,
    0x29, 0xd5, 0x73, 0x27, 0x93, 0xf0, 0x43, 0xe0, 0x30, 0x25, 0x78, 0x0b, 0xb7, 0x04, 0x3f, 0xf3,
];

/// `keccak256` of the runtime code of `eth/contracts/HTLCPoseidonERC20.sol` (the artifact's `deployedBytecode`, 16,944 bytes, Hardhat with
/// solc 0.8.24, optimizer 200, `cancun`), `0xb9237752..dd624`. The code hash for ERC-20 (`usdt` / `usdc`) swaps under the `poseidon` lock
/// kind (zero constructor args and zero immutables, so runtime bytecode is identical across mainnet, Sepolia and local Hardhat).
/// A unit test compares it with the local artifact whenever `eth/artifacts` has been compiled.
pub const HTLC_POSEIDON_ERC20_CODE_HASH: [u8; 32] = [
    0xb9, 0x23, 0x77, 0x52, 0xa1, 0xea, 0xca, 0x85, 0xe0, 0xd0, 0x7a, 0x24, 0xd9, 0x86, 0x1a, 0x63,
    0x52, 0x2b, 0x74, 0xac, 0xeb, 0x02, 0x11, 0x26, 0x81, 0x23, 0xde, 0x1f, 0x84, 0x0d, 0xd6, 0x24,
];

/// `keccak256` of the runtime code of `eth/contracts/HTLCPoseidonERC20V2.sol` (the artifact's `deployedBytecode`, 18,053 bytes, Hardhat with
/// solc 0.8.24, optimizer 200, `cancun`), `0x3d9a5ca2..36fb3`. The code hash for multi-EVM ERC-20 (`usdt` / `usdc`) swaps on Base, Optimism,
/// Arbitrum One, Polygon PoS, BNB Smart Chain, and their testnets (zero constructor args and zero immutables; compile-time chain-dispatched
/// token allowlist). A unit test compares it with the local artifact whenever `eth/artifacts` has been compiled.
pub const HTLC_POSEIDON_ERC20_V2_CODE_HASH: [u8; 32] = [
    0x3d, 0x9a, 0x5c, 0xa2, 0x19, 0x33, 0xca, 0x24, 0xec, 0x32, 0x3a, 0x6b, 0x46, 0xf5, 0xb6, 0xc5,
    0xc0, 0x61, 0xaa, 0x29, 0xd5, 0xad, 0xdd, 0x3f, 0x51, 0x8a, 0xe5, 0x33, 0x26, 0xa3, 0x6f, 0xb3,
];

// ---------------------------------------------------------------- pinned HTLC contract deployments

/// Pinned Ethereum Mainnet (`production`, chain 1) native ETH `HTLCPoseidonV2` deployment (EIP-55).
pub const MAINNET_HTLC_POSEIDON_V2_STR: &str = "0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70";
pub const MAINNET_HTLC_POSEIDON_V2: [u8; 20] = [
    0x4e, 0x36, 0x4c, 0xc8, 0x6e, 0xdb, 0xf3, 0x07, 0xcc, 0x6f, 0x33, 0x6f, 0x3a, 0x72, 0xe1, 0xa2, 0x4d, 0x28, 0x4d, 0x70,
];
/// Pinned Ethereum Mainnet (`production`, chain 1) ERC-20 `HTLCPoseidonERC20` deployment (EIP-55).
pub const MAINNET_HTLC_POSEIDON_ERC20_STR: &str = "0x921f6A054D99cAf681D74Ca1508476B914F98507";
pub const MAINNET_HTLC_POSEIDON_ERC20: [u8; 20] = [
    0x92, 0x1f, 0x6a, 0x05, 0x4d, 0x99, 0xca, 0xf6, 0x81, 0xd7, 0x4c, 0xa1, 0x50, 0x84, 0x76, 0xb9, 0x14, 0xf9, 0x85, 0x07,
];
/// Pinned Ethereum Sepolia (`sepolia`, chain 11155111) native ETH `HTLCPoseidonV2` deployment (EIP-55).
pub const SEPOLIA_HTLC_POSEIDON_V2_STR: &str = "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF";
pub const SEPOLIA_HTLC_POSEIDON_V2: [u8; 20] = [
    0x48, 0xce, 0x4d, 0x6c, 0xf3, 0xc1, 0x75, 0x73, 0x75, 0x32, 0x01, 0x7e, 0x82, 0xb9, 0x26, 0x1b, 0x51, 0xf8, 0xe5, 0xef,
];
/// Pinned Ethereum Sepolia (`sepolia`, chain 11155111) ERC-20 `HTLCPoseidonERC20` deployment (EIP-55).
pub const SEPOLIA_HTLC_POSEIDON_ERC20_STR: &str = "0xDD5e29c87DA2465e0Ecf7cc7805a6fBFBf608B33";
pub const SEPOLIA_HTLC_POSEIDON_ERC20: [u8; 20] = [
    0xdd, 0x5e, 0x29, 0xc8, 0x7d, 0xa2, 0x46, 0x5e, 0x0e, 0xcf, 0x7c, 0xc7, 0x80, 0x5a, 0x6f, 0xbf, 0xbf, 0x60, 0x8b, 0x33,
];
/// Dual-RPC verified multi-EVM mainnet native `HTLCPoseidonV2` deployment (identical across
/// Base `8453`, Optimism `10`, Arbitrum One `42161`, Polygon PoS `137`, BNB Smart Chain `56`; EIP-55).
pub const MULTI_EVM_HTLC_POSEIDON_V2_STR: &str = "0xa37960E5Fc51A90CA397c5221BFB7422EBC77733";
pub const MULTI_EVM_HTLC_POSEIDON_V2: [u8; 20] = [
    0xa3, 0x79, 0x60, 0xe5, 0xfc, 0x51, 0xa9, 0x0c, 0xa3, 0x97, 0xc5, 0x22, 0x1b, 0xfb, 0x74, 0x22, 0xeb, 0xc7, 0x77, 0x33,
];
/// Dual-RPC verified multi-EVM mainnet ERC-20 `HTLCPoseidonERC20V2` deployment (identical across
/// Base `8453`, Optimism `10`, Arbitrum One `42161`, Polygon PoS `137`, BNB Smart Chain `56`; EIP-55).
pub const MULTI_EVM_HTLC_POSEIDON_ERC20_V2_STR: &str = "0x7a39A989e423a34Fe9f000dbad90A66Da6A7afE8";
pub const MULTI_EVM_HTLC_POSEIDON_ERC20_V2: [u8; 20] = [
    0x7a, 0x39, 0xa9, 0x89, 0xe4, 0x23, 0xa3, 0x4f, 0xe9, 0xf0, 0x00, 0xdb, 0xad, 0x90, 0xa6, 0x6d, 0xa6, 0xa7, 0xaf, 0xe8,
];

/// Pinned HTLC deployment address (`[u8; 20]`) for `(profile, asset)`, or `None` when no deployment is
/// pinned (local/testnets other than Sepolia, or any invalid/unallowlisted `(profile, asset)` pair).
pub fn pinned_htlc_address(profile: ProfileName, asset: EthAsset) -> Option<[u8; 20]> {
    if asset.validate_for_profile(profile).is_err() {
        return None;
    }
    match (profile, asset.is_native()) {
        (ProfileName::Production, true) => Some(MAINNET_HTLC_POSEIDON_V2),
        (ProfileName::Production, false) => Some(MAINNET_HTLC_POSEIDON_ERC20),
        (ProfileName::Sepolia, true) => Some(SEPOLIA_HTLC_POSEIDON_V2),
        (ProfileName::Sepolia, false) => Some(SEPOLIA_HTLC_POSEIDON_ERC20),
        (
            ProfileName::Base
            | ProfileName::Optimism
            | ProfileName::Arbitrum
            | ProfileName::Polygon
            | ProfileName::Bsc,
            true,
        ) => Some(MULTI_EVM_HTLC_POSEIDON_V2),
        (
            ProfileName::Base
            | ProfileName::Optimism
            | ProfileName::Arbitrum
            | ProfileName::Polygon
            | ProfileName::Bsc,
            false,
        ) => Some(MULTI_EVM_HTLC_POSEIDON_ERC20_V2),
        _ => None,
    }
}

/// Pinned HTLC deployment address (EIP-55 checksummed `&'static str`) for `(profile, asset)`, or `None`.
pub fn pinned_htlc_address_str(profile: ProfileName, asset: EthAsset) -> Option<&'static str> {
    if asset.validate_for_profile(profile).is_err() {
        return None;
    }
    match (profile, asset.is_native()) {
        (ProfileName::Production, true) => Some(MAINNET_HTLC_POSEIDON_V2_STR),
        (ProfileName::Production, false) => Some(MAINNET_HTLC_POSEIDON_ERC20_STR),
        (ProfileName::Sepolia, true) => Some(SEPOLIA_HTLC_POSEIDON_V2_STR),
        (ProfileName::Sepolia, false) => Some(SEPOLIA_HTLC_POSEIDON_ERC20_STR),
        (
            ProfileName::Base
            | ProfileName::Optimism
            | ProfileName::Arbitrum
            | ProfileName::Polygon
            | ProfileName::Bsc,
            true,
        ) => Some(MULTI_EVM_HTLC_POSEIDON_V2_STR),
        (
            ProfileName::Base
            | ProfileName::Optimism
            | ProfileName::Arbitrum
            | ProfileName::Polygon
            | ProfileName::Bsc,
            false,
        ) => Some(MULTI_EVM_HTLC_POSEIDON_ERC20_V2_STR),
        _ => None,
    }
}

/// Fail-closed check that `contract` matches the pinned HTLC deployment for `(profile, asset)`.
///
/// - On every mainnet (`production`, `base`, `optimism`, `arbitrum`, `polygon`, `bsc`), no unknown or
///   overridden contract address is permitted: `contract` must match [`pinned_htlc_address`] exactly.
/// - On testnets and rehearsal, custom deployments remain allowed (still rejecting invalid `(profile, asset)`
///   pairs and the all-zero address) because runtime code-hash pinning verifies the contract bytecode.
pub fn check_pinned_htlc_address(
    profile: ProfileName,
    asset: EthAsset,
    contract: [u8; 20],
) -> Result<(), String> {
    asset.validate_for_profile(profile)?;
    if contract == [0u8; 20] {
        return Err(format!(
            "all-zero HTLC contract address is refused on {profile} for asset `{asset}`"
        ));
    }
    if profile.is_mainnet() {
        let Some(expected) = pinned_htlc_address(profile, asset) else {
            return Err(format!(
                "no pinned mainnet HTLC contract for ({profile}, `{asset}`): refusing"
            ));
        };
        if contract != expected {
            let expected_str = pinned_htlc_address_str(profile, asset).unwrap_or("unknown");
            return Err(format!(
                "contract 0x{} is not the pinned {profile} mainnet HTLC for `{asset}` ({expected_str}): mainnet overrides are refused",
                hex::encode(contract)
            ));
        }
    }
    Ok(())
}

/// The code hash a swap file of this `(profile, lock_kind, asset)` triple must pin.
/// - Native assets (`eth`, `pol`, `bnb`): `HTLC_CODE_HASH` (`sha256`) or `HTLC_POSEIDON_V2_CODE_HASH` (`poseidon`).
/// - ERC-20 (`usdt`, `usdc`): `poseidon` only; `HTLC_POSEIDON_ERC20_CODE_HASH` on `production`/`sepolia`/`rehearsal`,
///   and `HTLC_POSEIDON_ERC20_V2_CODE_HASH` on all multi-EVM profiles (Base/Optimism/Arbitrum/Polygon/BSC + testnets).
pub fn code_hash_for_profile_asset(
    profile: ProfileName,
    kind: crate::secret::LockKind,
    asset: EthAsset,
) -> Result<[u8; 32], String> {
    match (kind, asset) {
        (crate::secret::LockKind::Sha256, EthAsset::Eth | EthAsset::Pol | EthAsset::Bnb) => {
            asset.validate_for_profile(profile)?;
            Ok(HTLC_CODE_HASH)
        }
        (crate::secret::LockKind::Poseidon, EthAsset::Eth | EthAsset::Pol | EthAsset::Bnb) => {
            asset.validate_for_profile(profile)?;
            Ok(HTLC_POSEIDON_V2_CODE_HASH)
        }
        (crate::secret::LockKind::Poseidon, EthAsset::Usdt | EthAsset::Usdc) => {
            asset.validate_for_profile(profile)?;
            if profile.uses_erc20_v2() {
                Ok(HTLC_POSEIDON_ERC20_V2_CODE_HASH)
            } else {
                Ok(HTLC_POSEIDON_ERC20_CODE_HASH)
            }
        }
        (crate::secret::LockKind::Sha256, EthAsset::Usdt | EthAsset::Usdc) => {
            let contract = if profile.uses_erc20_v2() {
                "HTLCPoseidonERC20V2"
            } else {
                "HTLCPoseidonERC20"
            };
            Err(format!(
                "ERC-20 asset `{asset}` requires --eth-lock-kind poseidon ({contract}); the sha256 lock kind supports native assets only"
            ))
        }
    }
}

/// The code hash a swap file of this `(lock_kind, asset)` pair must pin (Ethereum L1/Sepolia/Rehearsal V1 default).
/// Prefer [`code_hash_for_profile_asset`] whenever the [`ProfileName`] is known.
pub fn code_hash_for_asset(kind: crate::secret::LockKind, asset: EthAsset) -> Result<[u8; 32], String> {
    match (kind, asset) {
        (crate::secret::LockKind::Sha256, EthAsset::Eth | EthAsset::Pol | EthAsset::Bnb) => Ok(HTLC_CODE_HASH),
        (crate::secret::LockKind::Poseidon, EthAsset::Eth | EthAsset::Pol | EthAsset::Bnb) => Ok(HTLC_POSEIDON_V2_CODE_HASH),
        (crate::secret::LockKind::Poseidon, EthAsset::Usdt | EthAsset::Usdc) => Ok(HTLC_POSEIDON_ERC20_CODE_HASH),
        (crate::secret::LockKind::Sha256, EthAsset::Usdt | EthAsset::Usdc) => Err(format!(
            "ERC-20 asset `{asset}` requires --eth-lock-kind poseidon (HTLCPoseidonERC20); the sha256 lock kind supports native ETH only"
        )),
    }
}

/// The code hash a native ETH swap file of this lock kind must pin.
pub fn code_hash_for(kind: crate::secret::LockKind) -> [u8; 32] {
    code_hash_for_asset(kind, EthAsset::Eth).expect("native ETH has a pinned code hash for every lock kind")
}

/// REVIEW-3 F2 / M1.1: the pinned reproducible Docker ImageID of the equivalence-proof guest
/// (`equiv/zkvm/methods/guest`, built with `EQUIV_REPRODUCIBLE=1`, `risc0-zkvm 3.1.0`,
/// `risc0-build 3.0.7`, `risczero/risc0-guest-builder:r0.1.97.0@sha256:6f6c300e...62fb`),
/// `3db04660..3027` (replacing the legacy vulnerable `3.0.6` local pin `7e9d8477..6187` so all
/// pre-3.1.0 receipts fail closed). It is a compiled-in constant, never user-overridden: `new-bob`
/// and `btc verify-equiv` pin it, `EquivalenceAttestation::check` requires the file to pin exactly
/// it, and `verify_receipt` requires the verifier to print it.
pub const EQUIV_IMAGE_ID: [u8; 32] = [
    0x3d, 0xb0, 0x46, 0x60, 0xb4, 0x7c, 0xa7, 0xed, 0xb8, 0x87, 0xad, 0x08, 0x56, 0x16, 0x40, 0xdb,
    0x73, 0xaa, 0x93, 0x6a, 0xb5, 0x27, 0xd2, 0xba, 0x5f, 0xd9, 0x67, 0xba, 0xc1, 0x23, 0x30, 0x27,
];

// ---------------------------------------------------------------- errors

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GateError {
    /// (I1) fails: `D - H_b` is smaller than the blocks Bob needs.
    BobUnsafe { d: u64, h_b: u64, needed: u64, available: u64 },
    /// `T_reveal - t_now < W_A_min`: Alice would not reveal, so Bob should not lock.
    RevealWindowTooShort { t_reveal: u64, t_now: u64, minimum: u64 },
    /// `D` is already too close for any reveal window.
    NoRevealWindow { d: u64, h_now: u64 },
    /// Bob is past his lock-by height.
    PastLockBy { h_now: u64, lock_by: u64 },
    /// Bob is more than `B_bob` blocks past Alice's funding finality.
    PastBobWindow { h_now: u64, h_final: u64, b_bob: u64 },
    /// (I2) fails: `now > T_reveal - M_A`.
    RevealCutoffPassed { now: u64, cutoff: u64 },
    /// (I2): Bob's lock is not finalized yet.
    LockNotFinalized,
    /// (I5) fails: the window `[H_create, D + B_post]` contains the activation height.
    VersionBoundaryInWindow { h_create: u64, d: u64, window_end: u64, boundary: u64 },
    /// Trials start at `activation + 18`.
    BeforeTrialStart { h_create: u64, start: u64 },
    /// `F_max` would exceed 1 % of the locked amount.
    FeeCapTooLarge { f_max: u64, amount: u64 },
    /// Arithmetic overflow in a height or time computation.
    Overflow,
    /// A profile's numbers break one of the section 4 relations ([`Gates::validate`]).
    BadProfile(String),
    /// The profile caps the NOID amount.
    NoidAmountAboveCap { profile: ProfileName, amount: u64, cap: u64 },
    /// The profile caps the ETH amount.
    EthAmountAboveCap { profile: ProfileName, wei: u128, cap: u128 },
    /// The profile caps the ERC-20 asset amount (in 6-decimal base units).
    AssetAmountAboveCap { profile: ProfileName, asset: EthAsset, units: u128, cap: u128 },
    /// The profile only runs on certain Ethereum chains.
    ChainNotAllowed { profile: ProfileName, chain_id: u64, allowed: Vec<u64> },
}

impl fmt::Display for GateError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            GateError::BobUnsafe { d, h_b, needed, available } => write!(
                f,
                "(I1) Bob unsafe: D - H_b = {d} - {h_b} = {available} blocks, needs >= {needed}"
            ),
            GateError::RevealWindowTooShort { t_reveal, t_now, minimum } => write!(
                f,
                "reveal window {} s < W_A_min {minimum} s (T_reveal {t_reveal}, now {t_now})",
                t_reveal.saturating_sub(*t_now)
            ),
            GateError::NoRevealWindow { d, h_now } => {
                write!(f, "D = {d} is too close to height {h_now} for any reveal window")
            }
            GateError::PastLockBy { h_now, lock_by } => {
                write!(f, "height {h_now} is past Bob's lock-by height {lock_by}")
            }
            GateError::PastBobWindow { h_now, h_final, b_bob } => write!(
                f,
                "height {h_now} is more than B_bob = {b_bob} blocks past funding finality {h_final}"
            ),
            GateError::RevealCutoffPassed { now, cutoff } => write!(
                f,
                "(I2) reveal cutoff passed: now {now} > T_reveal - M_A = {cutoff}"
            ),
            GateError::LockNotFinalized => write!(f, "(I2) Bob's Ethereum lock is not finalized"),
            GateError::VersionBoundaryInWindow { h_create, d, window_end, boundary } => write!(
                f,
                "(I5) authorization version changes at {boundary}, inside [{h_create}, {window_end}] (D = {d} plus B_post)"
            ),
            GateError::BeforeTrialStart { h_create, start } => {
                write!(f, "height {h_create} is before the trial start {start}")
            }
            GateError::FeeCapTooLarge { f_max, amount } => write!(
                f,
                "F_max {f_max} exceeds {F_MAX_MAX_PERCENT_OF_V} % of the amount {amount}"
            ),
            GateError::Overflow => write!(f, "height/time arithmetic overflow"),
            GateError::BadProfile(why) => write!(f, "profile numbers are inconsistent: {why}"),
            GateError::NoidAmountAboveCap { profile, amount, cap } => write!(
                f,
                "the {profile} profile refuses {amount} micro-NOID: its cap is {cap} micro-NOID ({} NOID)",
                cap / 1_000_000
            ),
            GateError::EthAmountAboveCap { profile, wei, cap } => {
                write!(f, "the {profile} profile refuses {wei} wei: its cap is {cap} wei")
            }
            GateError::AssetAmountAboveCap { profile, asset, units, cap } => write!(
                f,
                "the {profile} profile refuses {units} {}: its cap is {cap} {} ({} {})",
                asset.unit_name_for_profile(*profile),
                asset.unit_name_for_profile(*profile),
                cap / 10u128.pow(u32::from(asset.decimals_for_profile(*profile))),
                asset.ticker()
            ),
            GateError::ChainNotAllowed { profile, chain_id, allowed } => {
                write!(f, "the {profile} profile only runs on Ethereum chain id(s) {allowed:?}, not {chain_id}")
            }
        }
    }
}

impl std::error::Error for GateError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct I1Report {
    pub needed: u64,
    pub available: u64,
    pub slack: u64,
}

// ---------------------------------------------------------------- the gates

impl Gates {
    /// `B_post = B_epoch + B_fee + B_final + B_safety`.
    pub const fn b_post(&self) -> u64 {
        self.b_epoch_budget + self.b_fee + self.b_final + self.b_safety
    }

    /// T6: blocks at the end of an epoch in which a proof is not started: `ceil(P_auth / tau_fast) + 3`.
    pub const fn rotation_guard_blocks(&self) -> u64 {
        self.p_auth_budget_s.div_ceil(self.tau_fast_s) + 3
    }

    /// Right-hand side of (I1) for the ETH pair:
    /// `ceil((t_L - t_b + 2 P_auth) / tau_fast) + B_post` with `t_L = T_reveal + Delta_detect`.
    pub fn rhs_i1_eth(&self, t_reveal: u64, t_b: u64) -> Result<u64, GateError> {
        let t_l = t_reveal.checked_add(self.delta_detect_s).ok_or(GateError::Overflow)?;
        let span = t_l
            .checked_sub(t_b)
            .ok_or(GateError::Overflow)?
            .checked_add(2 * self.p_auth_budget_s)
            .ok_or(GateError::Overflow)?;
        Ok(span.div_ceil(self.tau_fast_s) + self.b_post())
    }

    /// The blocks (I1) demands for a window `w_a_s`: 631 for the full production window.
    pub const fn rhs_i1_eth_for_window(&self, w_a_s: u64) -> u64 {
        (w_a_s + self.delta_detect_s + 2 * self.p_auth_budget_s).div_ceil(self.tau_fast_s) + self.b_post()
    }

    /// Bob's lock-by height for the full window: `D - RHS(I1)(W_A)` (`D - 631` in production).
    pub fn bob_lock_by(&self, d: u64) -> u64 {
        d.saturating_sub(self.rhs_i1_eth_for_window(self.w_a_s))
    }

    /// Bob's last possible lock height with the minimum window `W_A_min`.
    pub fn bob_lock_by_min_window(&self, d: u64) -> u64 {
        d.saturating_sub(self.rhs_i1_eth_for_window(self.w_a_min_s))
    }

    /// (I1) at Bob's lock time: `D - H_b >= RHS`.
    pub fn check_i1_eth(&self, d: u64, h_b: u64, t_reveal: u64, t_b: u64) -> Result<I1Report, GateError> {
        let needed = self.rhs_i1_eth(t_reveal, t_b)?;
        let available = d.saturating_sub(h_b);
        if available < needed {
            return Err(GateError::BobUnsafe { d, h_b, needed, available });
        }
        Ok(I1Report { needed, available, slack: available - needed })
    }

    /// Largest `T_reveal` that satisfies (I1) at height `h_now`, time `t_now`:
    /// `T_max = t_now + (D - h_now - B_post) * tau_fast - Delta_detect - 2 P_auth`.
    pub fn t_max_eth(&self, d: u64, h_now: u64, t_now: u64) -> Result<u64, GateError> {
        let k = d
            .checked_sub(h_now)
            .and_then(|x| x.checked_sub(self.b_post()))
            .ok_or(GateError::NoRevealWindow { d, h_now })?;
        let budget = k
            .checked_mul(self.tau_fast_s)
            .ok_or(GateError::Overflow)?
            .checked_sub(self.delta_detect_s + 2 * self.p_auth_budget_s)
            .ok_or(GateError::NoRevealWindow { d, h_now })?;
        t_now.checked_add(budget).ok_or(GateError::Overflow)
    }

    /// Bob's `T_reveal` (step 8): `min(t_now + W_A, T_max)`, refused below `W_A_min`.
    /// Also enforces the lock-by height and the `B_bob` window after funding finality.
    pub fn choose_t_reveal(&self, d: u64, h_now: u64, t_now: u64, funding_final_height: u64) -> Result<u64, GateError> {
        let lock_by = self.bob_lock_by_min_window(d);
        if h_now > lock_by {
            return Err(GateError::PastLockBy { h_now, lock_by });
        }
        if h_now > funding_final_height.saturating_add(self.b_bob) {
            return Err(GateError::PastBobWindow { h_now, h_final: funding_final_height, b_bob: self.b_bob });
        }
        let t_max = self.t_max_eth(d, h_now, t_now)?;
        let t_reveal = t_now.checked_add(self.w_a_s).ok_or(GateError::Overflow)?.min(t_max);
        if t_reveal.saturating_sub(t_now) < self.w_a_min_s {
            return Err(GateError::RevealWindowTooShort { t_reveal, t_now, minimum: self.w_a_min_s });
        }
        // Belt and braces: the chosen value must pass (I1) itself.
        self.check_i1_eth(d, h_now, t_reveal, t_now)?;
        Ok(t_reveal)
    }

    /// Alice's reveal cutoff: `T_reveal - M_A`.
    pub fn reveal_cutoff(&self, t_reveal: u64) -> u64 {
        t_reveal.saturating_sub(self.m_a_s)
    }

    /// (I2) for ETH: broadcast the claim only if `now <= T_reveal - M_A` and Bob's
    /// lock is finalized. A late claim still publishes the secret and loses both legs.
    pub fn check_i2_eth(&self, now: u64, t_reveal: u64, lock_finalized: bool) -> Result<(), GateError> {
        if !lock_finalized {
            return Err(GateError::LockNotFinalized);
        }
        let cutoff = self.reveal_cutoff(t_reveal);
        if now > cutoff {
            return Err(GateError::RevealCutoffPassed { now, cutoff });
        }
        Ok(())
    }

    /// Alice's step-9 check 5: `T_reveal - now >= M_A`.
    pub fn alice_accepts_t_reveal(&self, now: u64, t_reveal: u64) -> bool {
        t_reveal.saturating_sub(now) >= self.m_a_s
    }

    /// (I3) Alice liveness: `T_reveal - t_b >= W_A_min`.
    pub fn check_i3(&self, t_reveal: u64, t_b: u64) -> bool {
        t_reveal.saturating_sub(t_b) >= self.w_a_min_s
    }

    /// (I5) creation gate against an explicit boundary list: refuse any new swap whose
    /// window `[H_create, D + B_post]` spans a scheduled owner-authorization version boundary,
    /// and require `H_create >= TRIAL_START_HEIGHT`.
    pub fn check_i5_create_with_boundaries(
        &self,
        h_create: u64,
        d: u64,
        boundaries: &[u64],
    ) -> Result<(), GateError> {
        let end = d.checked_add(self.b_post()).ok_or(GateError::Overflow)?;
        for &boundary in boundaries {
            if h_create <= boundary && boundary <= end {
                return Err(GateError::VersionBoundaryInWindow {
                    h_create,
                    d,
                    window_end: end,
                    boundary,
                });
            }
        }
        if h_create < TRIAL_START_HEIGHT {
            return Err(GateError::BeforeTrialStart { h_create, start: TRIAL_START_HEIGHT });
        }
        Ok(())
    }

    /// Backwards-compatible alias for [`Self::check_i5_create_with_boundaries`].
    pub fn check_i5_with_boundaries(
        &self,
        h_create: u64,
        d: u64,
        boundaries: &[u64],
    ) -> Result<(), GateError> {
        self.check_i5_create_with_boundaries(h_create, d, boundaries)
    }

    /// (I5) creation gate against [`AUTH_BOUNDARIES`]: no owner-authorization version change
    /// inside `[H_create, D + B_post]`, and `H_create >= TRIAL_START_HEIGHT`.
    pub fn check_i5_create(&self, h_create: u64, d: u64) -> Result<(), GateError> {
        self.check_i5_create_with_boundaries(h_create, d, AUTH_BOUNDARIES)
    }

    /// (I5): no owner-authorization version change inside `[H_create, D + B_post]`,
    /// and the trial starts at `activation + 18` or later. Delegates to [`Self::check_i5_create`].
    pub fn check_i5(&self, h_create: u64, d: u64) -> Result<(), GateError> {
        self.check_i5_create(h_create, d)
    }

    /// (I5) load gate against an explicit boundary list (prevents Trap R2):
    /// - Hard-refuses `h_create < TRIAL_START_HEIGHT` and any boundary `<= V2_1_ACTIVATION_HEIGHT`.
    /// - For any future boundary `b > V2_1_ACTIVATION_HEIGHT` spanned by `[H_create, D + B_post]`,
    ///   returns `Ok(Some(warning))` instead of refusing so in-flight swaps and restored
    ///   `.no1dbackup` files remain loadable, claimable, and refundable across an upgrade.
    pub fn check_i5_load_with_boundaries(
        &self,
        h_create: u64,
        d: u64,
        boundaries: &[u64],
    ) -> Result<Option<String>, GateError> {
        let end = d.checked_add(self.b_post()).ok_or(GateError::Overflow)?;
        let mut crossed_future: Vec<u64> = Vec::new();
        for &boundary in boundaries {
            if h_create <= boundary && boundary <= end {
                if boundary <= V2_1_ACTIVATION_HEIGHT {
                    return Err(GateError::VersionBoundaryInWindow {
                        h_create,
                        d,
                        window_end: end,
                        boundary,
                    });
                }
                crossed_future.push(boundary);
            }
        }
        if h_create < TRIAL_START_HEIGHT {
            return Err(GateError::BeforeTrialStart { h_create, start: TRIAL_START_HEIGHT });
        }
        if crossed_future.is_empty() {
            Ok(None)
        } else {
            crossed_future.sort_unstable();
            crossed_future.dedup();
            let list = crossed_future
                .iter()
                .map(u64::to_string)
                .collect::<Vec<_>>()
                .join(", ");
            Ok(Some(format!(
                "(I5 load warning) swap window [{h_create}, {end}] (D={d}) spans future owner-authorization version boundary {list}; keeping swap loadable for claim/refund"
            )))
        }
    }

    /// (I5) load gate against [`AUTH_BOUNDARIES`].
    pub fn check_i5_load(&self, h_create: u64, d: u64) -> Result<Option<String>, GateError> {
        self.check_i5_load_with_boundaries(h_create, d, AUTH_BOUNDARIES)
    }

    /// Alice's deadline for the ETH pair: `D = H_create + D_offset`.
    pub fn alice_deadline_eth(&self, h_create: u64) -> Result<u64, GateError> {
        h_create.checked_add(self.d_offset).ok_or(GateError::Overflow)
    }

    /// T6: avoid proving in the last `rotation_guard_blocks` blocks of an epoch.
    pub fn rotation_guard(&self, child_height: u64) -> RotationGuard {
        let left = blocks_until_rotation(child_height);
        if left <= self.rotation_guard_blocks() {
            RotationGuard::WaitForBoundary { blocks: left }
        } else {
            RotationGuard::ProveNow
        }
    }

    /// H-guard against an explicit boundary list: avoid proving in the last
    /// `rotation_guard_blocks` blocks before an owner-authorization version boundary.
    pub fn auth_boundary_guard_in(&self, child_height: u64, boundaries: &[u64]) -> RotationGuard {
        auth_boundary_guard_with_blocks(child_height, self.rotation_guard_blocks(), boundaries)
    }

    /// H-guard against [`AUTH_BOUNDARIES`]: avoid proving in the last `rotation_guard_blocks`
    /// blocks before an owner-authorization version boundary.
    pub fn auth_boundary_guard(&self, child_height: u64) -> RotationGuard {
        self.auth_boundary_guard_in(child_height, AUTH_BOUNDARIES)
    }

    /// `D_offset` as section 4.2 derives it: `B_fund + B_final + B_bob + RHS(I1)(W_A) + margin`.
    pub fn d_offset_derived(&self) -> u64 {
        self.b_fund + self.b_final + self.b_bob + self.rhs_i1_eth_for_window(self.w_a_s) + self.margin
    }

    /// The per-swap amount cap for `asset` in its base units (`10^-18` wei for native ETH/POL/BNB,
    /// `10^-6` for ERC-20 USDT/USDC on ETH/L2/Polygon, `10^-18` for Binance-Peg USDT/USDC on BSC).
    pub fn max_eth_asset_units(&self, asset: EthAsset) -> Option<u128> {
        match asset {
            EthAsset::Eth | EthAsset::Pol | EthAsset::Bnb => self.max_eth_wei,
            EthAsset::Usdt => self.max_usdt_units,
            EthAsset::Usdc => self.max_usdc_units,
        }
    }

    /// The caps of a profile on one swap: NOID amount, Ethereum-side asset amount (in base units),
    /// and Ethereum chain id.
    pub fn check_caps_for_asset(
        &self,
        amount_micronoid: u64,
        asset: EthAsset,
        amount_units: u128,
        chain_id: u64,
    ) -> Result<(), GateError> {
        if let Some(cap) = self.max_noid_micro {
            if amount_micronoid > cap {
                return Err(GateError::NoidAmountAboveCap { profile: self.name, amount: amount_micronoid, cap });
            }
        }
        if let Some(cap) = self.max_eth_asset_units(asset) {
            if amount_units > cap {
                return Err(match asset {
                    EthAsset::Eth => GateError::EthAmountAboveCap { profile: self.name, wei: amount_units, cap },
                    EthAsset::Pol | EthAsset::Bnb | EthAsset::Usdt | EthAsset::Usdc => GateError::AssetAmountAboveCap {
                        profile: self.name,
                        asset,
                        units: amount_units,
                        cap,
                    },
                });
            }
        }
        if let Some(allowed) = self.eth_chain_ids {
            if !allowed.contains(&chain_id) {
                return Err(GateError::ChainNotAllowed { profile: self.name, chain_id, allowed: allowed.to_vec() });
            }
        }
        Ok(())
    }

    /// The caps of a profile on one native ETH swap: NOID amount, ETH amount, Ethereum chain id.
    pub fn check_caps(&self, amount_micronoid: u64, amount_wei: u128, chain_id: u64) -> Result<(), GateError> {
        self.check_caps_for_asset(amount_micronoid, EthAsset::Eth, amount_wei, chain_id)
    }

    /// The section 4.2/4.3 relations between a profile's numbers. The production, rehearsal and
    /// sepolia profiles are all accepted by this one checker, and a profile that breaks any of
    /// them is not:
    ///
    /// 1. `tau_fast`, `W_A`, `W_A_min`, `M_A`, `P_auth` are non-zero and `W_A_min <= W_A` (I3).
    /// 2. `B_final` equals `NF + 1` = 19 (the Parano1d finality depth NF is 18): a profile cannot shorten the chain.
    /// 3. (I2) `M_A > eth_finality`: a claim broadcast at the cutoff is final before `T_reveal`.
    /// 4. (I2)+(I3) `W_A_min - M_A >= eth_finality + Delta_detect`: even at the minimum window Alice has
    ///    time to see Bob's lock become final and to act before her cutoff.
    /// 4a. (formal model, `docs/formal/README.md` section 7) `M_A >= eth_finality + 2*DE + RA` and
    ///    `W_A_min >= DE + eth_finality + RA + M_A`, with `DE` (Ethereum inclusion delay) and `RA` (Alice's rebroadcast
    ///    time) per profile: one Ethereum reorg of Alice's claim can still be answered before `T_reveal`.
    /// 5. `D_offset = B_fund + B_final + B_bob + RHS(I1)(W_A) + margin` (section 4.2, "Alice picks D").
    ///    Then a Bob who locks as late as `B_bob` blocks after funding finality still satisfies (I1) with
    ///    `margin` blocks to spare, and the lock-by height is after Alice's funding is final.
    /// 6. The T6 rotation guard fits in `B_safety`.
    /// 8. (REVIEW-5 R5-5) `tx_grace + RA + DE <= M_A`: a reveal sent at the cutoff and silently dropped can be re-sent in time.
    /// 9. (REVIEW-5 R5-5) `W_A < W_A_min + min_cancel_age + abort_after_cancel`: a lock that lands after a recorded abort fails Alice's (I3).
    /// 7. Every profile (`production`, `rehearsal`, `sepolia`) has all three caps.
    pub fn validate(&self) -> Result<(), GateError> {
        let bad = |why: String| Err(GateError::BadProfile(format!("{}: {why}", self.name)));
        if self.tau_fast_s == 0 || self.w_a_s == 0 || self.w_a_min_s == 0 || self.m_a_s == 0 || self.p_auth_budget_s == 0 {
            return bad("tau_fast, W_A, W_A_min, M_A and P_auth must be non-zero".into());
        }
        if self.w_a_min_s > self.w_a_s {
            return bad(format!("(I3) W_A_min {} > W_A {}", self.w_a_min_s, self.w_a_s));
        }
        if self.b_final != B_FINAL {
            return bad(format!("B_final {} is not the Parano1d finality term NF + 1 = {B_FINAL}", self.b_final));
        }
        if self.m_a_s <= self.eth_finality_s {
            return bad(format!("(I2) M_A {} s does not exceed the Ethereum finality {} s", self.m_a_s, self.eth_finality_s));
        }
        let alice_time = self.w_a_min_s.saturating_sub(self.m_a_s);
        if alice_time < self.eth_finality_s + self.delta_detect_s {
            return bad(format!(
                "(I2)/(I3) W_A_min - M_A = {alice_time} s is less than eth_finality + Delta_detect = {} s",
                self.eth_finality_s + self.delta_detect_s
            ));
        }
        // Formal model (docs/formal/README.md section 7, finding 2): one Ethereum reorg of Alice's claim needs
        // `M_A >= FE + 2*DE + RA` (claim mined at the cutoff plus DE, dropped just before final, rebroadcast after RA, mined again
        // within DE, still before T_reveal) and `W_A_min >= DE + FE + RA + M_A`.
        let reorg_margin = self.eth_finality_s + 2 * self.de_s + self.ra_s;
        if self.m_a_s < reorg_margin {
            return bad(format!(
                "(I2) M_A {} s < eth_finality {} + 2*DE {} + RA {} = {reorg_margin} s: one Ethereum reorg of Alice's claim could not be re-sent in time",
                self.m_a_s,
                self.eth_finality_s,
                2 * self.de_s,
                self.ra_s
            ));
        }
        let min_window = self.de_s + self.eth_finality_s + self.ra_s + self.m_a_s;
        if self.w_a_min_s < min_window {
            return bad(format!(
                "(I3) W_A_min {} s < DE {} + eth_finality {} + RA {} + M_A {} = {min_window} s: Alice has no time to see the lock final and still survive one claim reorg",
                self.w_a_min_s, self.de_s, self.eth_finality_s, self.ra_s, self.m_a_s
            ));
        }
        // REVIEW-4 R4-11: the drop grace is at least two rebroadcast times (one poll to see the transaction, one to send again).
        if self.tx_grace_s < 2 * self.ra_s {
            return bad(format!("tx_grace {} s < 2*RA {} s: a submitted transaction would be called dropped before two polls could see it", self.tx_grace_s, 2 * self.ra_s));
        }
        // REVIEW-5 R5-5: a reveal sent at the `M_A` cutoff and silently dropped is called dropped after `tx_grace`, re-sent after `RA` and mined
        // within `DE`; all of that must fit in `M_A` so that the re-send is still before `T_reveal`.
        if self.tx_grace_s + self.ra_s + self.de_s > self.m_a_s {
            return bad(format!(
                "(I2) tx_grace {} + RA {} + DE {} = {} s > M_A {} s: a reveal sent at the cutoff and dropped could not be re-sent in time",
                self.tx_grace_s,
                self.ra_s,
                self.de_s,
                self.tx_grace_s + self.ra_s + self.de_s,
                self.m_a_s
            ));
        }
        // REVIEW-5 R5-5: a lock that lands after a recorded abort (an hour after the cancel, which is itself at least `min_cancel_age` after the
        // decision) has at most `W_A - min_cancel_age - abort_after_cancel` left of its window, which must be below `W_A_min` so that Alice's (I3)
        // check refuses it.
        if self.min_cancel_age_s == 0 || self.abort_after_cancel_s == 0 {
            return bad("min_cancel_age and abort_after_cancel must be non-zero".into());
        }
        if self.w_a_s >= self.w_a_min_s + self.min_cancel_age_s + self.abort_after_cancel_s {
            return bad(format!(
                "(I3) W_A {} s >= W_A_min {} + min_cancel_age {} + abort_after_cancel {} = {} s: a lock that lands after a recorded abort could still pass Alice's (I3) check",
                self.w_a_s,
                self.w_a_min_s,
                self.min_cancel_age_s,
                self.abort_after_cancel_s,
                self.w_a_min_s + self.min_cancel_age_s + self.abort_after_cancel_s
            ));
        }
        let derived = self.d_offset_derived();
        if self.d_offset != derived {
            return bad(format!(
                "D_offset {} != B_fund {} + B_final {} + B_bob {} + RHS(I1) {} + margin {} = {derived}",
                self.d_offset,
                self.b_fund,
                self.b_final,
                self.b_bob,
                self.rhs_i1_eth_for_window(self.w_a_s),
                self.margin
            ));
        }
        if self.rotation_guard_blocks() > self.b_safety {
            return bad(format!("the T6 guard ({} blocks) does not fit in B_safety {}", self.rotation_guard_blocks(), self.b_safety));
        }
        // The producer-concentration screen: sane windows and limits (the thresholds themselves are derived in docs/bob-concentration-gate.md).
        if self.producer_window_short == 0 || self.producer_window_long < self.producer_window_short {
            return bad(format!(
                "producer windows: long {} must be at least short {} and short must be non-zero",
                self.producer_window_long, self.producer_window_short
            ));
        }
        for (what, limit) in [("single-address limit", self.producer_limit_permille), ("top-two limit", self.producer_top_two_permille)] {
            if limit == 0 || limit > 999 {
                return bad(format!("producer {what} {limit} permille is outside 1..=999"));
            }
        }
        // Every mainnet profile enforces; testnets and rehearsal warn (owner decision D3).
        if self.producer_gate_enforced != self.name.is_mainnet() {
            return bad("the producer screen is enforced under every mainnet profile and warns under testnets/rehearsal".into());
        }
        if self.max_eth_finalized_diff_s == 0 || self.max_eth_finalized_diff_blocks == 0 {
            return bad("max_eth_finalized_diff_s and max_eth_finalized_diff_blocks must be non-zero".into());
        }
        // Every profile carries all caps (NOID, native, USDT, USDC, and chain id).
        let capped = self.max_noid_micro.is_some()
            && self.max_eth_wei.is_some()
            && self.max_usdt_units.is_some()
            && self.max_usdc_units.is_some()
            && self.eth_chain_ids.is_some();
        if !capped {
            return bad("every profile must cap the NOID amount, the native/USDT/USDC amounts and the chain".into());
        }
        Ok(())
    }
}

// ---------------------------------------------------------------- (I4) claim inclusion (chain facts)

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClaimHeight {
    /// `h <= D - 19`: on target. The claim is final (at tip `h + 18 <= D - 1`) before Alice's refund can open.
    OnTarget,
    /// `D - 19 < h <= D - 1`: valid, but Alice's refund can open (tip `D - 1`) before the claim is final, so a reorg may flip it across
    /// `D`; last resort.
    LateButValid,
    /// `h >= D`: the claim branch is closed; the call would be rejected/evicted.
    TooLate,
}

/// (I4): classify a candidate inclusion height for Bob's claim. Parano1d finality is 18 blocks after inclusion in
/// every profile ([`Gates::validate`] insists), so this does not take a profile.
pub fn classify_claim_height(h: u64, d: u64) -> ClaimHeight {
    if h >= d {
        ClaimHeight::TooLate
    } else if h + CLAIM_TARGET_MARGIN <= d {
        ClaimHeight::OnTarget
    } else {
        ClaimHeight::LateButValid
    }
}

/// Alice's refund opens when the next call height reaches `D`.
pub fn alice_refund_ready(tip: u64, d: u64) -> bool {
    tip.saturating_add(1) >= d
}

/// Bob's Ethereum refund opens at `block.timestamp >= T_reveal`.
pub fn bob_eth_refund_ready(block_timestamp: u64, t_reveal: u64) -> bool {
    block_timestamp >= t_reveal
}

/// Parano1d finality: an inclusion at `h` is final once `tip >= h + 18` ([`NOID_FINALITY_DEPTH`]; the node's `is_final`).
pub fn noid_final(tip: u64, inclusion_height: u64) -> bool {
    tip >= inclusion_height.saturating_add(NOID_FINALITY_DEPTH)
}

/// The owner-authorization version a proof must use for inclusion height `h`.
pub fn auth_version_at(height: u64) -> OwnerAuthorizationVersion {
    htlc_harness::auth_version_at(height)
}

// ---------------------------------------------------------------- the fee cap

/// `F_max = max(50,000, 3 x estimate)`, at most 1 % of the locked amount `V` (the contract v1 rule).
pub fn fee_cap(estimate_1_1: u64, amount_v: u64) -> Result<u64, GateError> {
    fee_cap_for(ContractVersion::V1, estimate_1_1, amount_v)
}

/// `F_max` by contract version, at most 1 % of the locked amount `V`, never below [`MIN_CLOSE_FEE`].
///
/// - v1: `max(50,000, 3 x estimate)`; `floor_seen` is the live `estimateFeeDetailed(1,1)`.
/// - v2: `max(50,000, 5 x floor_seen)`; `floor_seen` is the larger of that estimate and the highest relay floor
///   the operator saw in the last 24 h (`docs/htlc-v2-fixed-fee.md` section 5). With v2 the number is the exact price
///   of every close, so the 1 % rule is the real cost and a swap too small to pay it is refused.
pub fn fee_cap_for(version: ContractVersion, floor_seen: u64, amount_v: u64) -> Result<u64, GateError> {
    let f_max = F_MAX_FLOOR_MICRONOID.max(floor_seen.checked_mul(version.f_max_multiplier()).ok_or(GateError::Overflow)?);
    let budget = amount_v.checked_mul(F_MAX_MAX_PERCENT_OF_V).ok_or(GateError::Overflow)?;
    if f_max.checked_mul(100).ok_or(GateError::Overflow)? > budget {
        return Err(GateError::FeeCapTooLarge { f_max, amount: amount_v });
    }
    debug_assert!(f_max >= MIN_CLOSE_FEE);
    Ok(f_max)
}

/// The `floor_seen` input of [`fee_cap_for`]: v1 uses the live estimate only (an operator-supplied floor is ignored);
/// v2 uses the larger of the estimate and the operator's highest floor of the last 24 h.
pub fn floor_seen_for(version: ContractVersion, estimate_1_1: u64, operator_floor: Option<u64>) -> u64 {
    match version {
        ContractVersion::V1 => estimate_1_1,
        ContractVersion::V2 => estimate_1_1.max(operator_floor.unwrap_or(0)),
    }
}

// ---------------------------------------------------------------- epochs (T6)

/// Anchor height for a child block `c`: `((c - 1) / 144) * 144`
/// (`noid_chain::consensus::epoch_anchor::tx_epoch_anchor_height_for_child`).
pub fn epoch_anchor_height_for_child(child_height: u64) -> u64 {
    if child_height == 0 {
        return 0;
    }
    ((child_height - 1) / B_EPOCH) * B_EPOCH
}

/// Blocks from child height `c` until the anchor rotates (the first child
/// height with a different anchor is `k * 144 + 1`).
pub fn blocks_until_rotation(child_height: u64) -> u64 {
    let anchor = epoch_anchor_height_for_child(child_height);
    anchor + B_EPOCH + 1 - child_height
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RotationGuard {
    ProveNow,
    /// Too close to the boundary: wait this many blocks, then re-anchor and prove.
    WaitForBoundary { blocks: u64 },
}

/// H-guard helper: wait if `child_height` sits within `guard_blocks` blocks before an upcoming
/// owner-authorization version boundary `b` (`0 < b - child_height <= guard_blocks`).
pub fn auth_boundary_guard_with_blocks(
    child_height: u64,
    guard_blocks: u64,
    boundaries: &[u64],
) -> RotationGuard {
    match next_auth_boundary_in(child_height, boundaries) {
        Some(b) => {
            let left = b - child_height;
            if left <= guard_blocks {
                RotationGuard::WaitForBoundary { blocks: left }
            } else {
                RotationGuard::ProveNow
            }
        }
        None => RotationGuard::ProveNow,
    }
}

/// H-guard against an explicit boundary list using [`ROTATION_GUARD_BLOCKS`].
pub fn auth_boundary_guard_in(child_height: u64, boundaries: &[u64]) -> RotationGuard {
    auth_boundary_guard_with_blocks(child_height, ROTATION_GUARD_BLOCKS, boundaries)
}

/// H-guard against [`AUTH_BOUNDARIES`] using [`ROTATION_GUARD_BLOCKS`].
pub fn auth_boundary_guard(child_height: u64) -> RotationGuard {
    auth_boundary_guard_in(child_height, AUTH_BOUNDARIES)
}

#[cfg(test)]
mod tests {
    use super::*;

    const P: &Gates = &PRODUCTION;
    const R: &Gates = &REHEARSAL;
    const S: &Gates = &SEPOLIA;

    /// REVIEW-3 F1: the compiled-in code hash is the keccak256 of the local artifact's `deployedBytecode`.
    /// Skipped (with a note) when `eth/artifacts` has not been compiled on this machine.
    #[test]
    fn htlc_code_hash_is_the_local_artifacts_runtime_code_hash() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../eth/artifacts/contracts/HTLC.sol/HTLC.json");
        let Ok(text) = std::fs::read_to_string(&path) else {
            eprintln!("SKIPPED: {} does not exist (run `npx hardhat compile` in eth/)", path.display());
            return;
        };
        let artifact: serde_json::Value = serde_json::from_str(&text).expect("artifact is JSON");
        let code = artifact["deployedBytecode"].as_str().expect("artifact has deployedBytecode");
        let bytes = hex::decode(code.trim_start_matches("0x")).expect("deployedBytecode is hex");
        assert_eq!(crate::watch::eth::keccak256(&bytes), HTLC_CODE_HASH, "HTLC_CODE_HASH is stale: eth/contracts/HTLC.sol was recompiled to other code");
    }

    /// The compiled-in code hash of the poseidon lock kind is the keccak256 of the local artifact's `deployedBytecode`
    /// (`docs/poseidon-leg.md` section 8.4). Skipped (with a note) when `eth/artifacts` has not been compiled on this machine.
    #[test]
    fn htlc_poseidon_v2_code_hash_is_the_local_artifacts_runtime_code_hash() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../eth/artifacts/contracts/HTLCPoseidonV2.sol/HTLCPoseidonV2.json");
        let Ok(text) = std::fs::read_to_string(&path) else {
            eprintln!("SKIPPED: {} does not exist (run `npx hardhat compile` in eth/)", path.display());
            return;
        };
        let artifact: serde_json::Value = serde_json::from_str(&text).expect("artifact is JSON");
        let code = artifact["deployedBytecode"].as_str().expect("artifact has deployedBytecode");
        let bytes = hex::decode(code.trim_start_matches("0x")).expect("deployedBytecode is hex");
        assert_eq!(bytes.len(), 15_300);
        assert_eq!(
            crate::watch::eth::keccak256(&bytes),
            HTLC_POSEIDON_V2_CODE_HASH,
            "HTLC_POSEIDON_V2_CODE_HASH is stale: eth/contracts/HTLCPoseidonV2.sol (or Poseidon2b.sol) was recompiled to other code"
        );
        assert_eq!(hex::encode(HTLC_POSEIDON_V2_CODE_HASH), "f510d2a368c730339fa7cf5e023bcf2429d5732793f043e03025780bb7043ff3");
        assert_ne!(HTLC_POSEIDON_V2_CODE_HASH, HTLC_CODE_HASH);
        assert_eq!(code_hash_for(crate::secret::LockKind::Sha256), HTLC_CODE_HASH);
        assert_eq!(code_hash_for(crate::secret::LockKind::Poseidon), HTLC_POSEIDON_V2_CODE_HASH);
    }

    /// The compiled-in code hash of `HTLCPoseidonERC20.sol` is the keccak256 of the local artifact's `deployedBytecode`.
    /// Skipped (with a note) when `eth/artifacts` has not been compiled on this machine.
    #[test]
    fn htlc_poseidon_erc20_code_hash_is_the_local_artifacts_runtime_code_hash() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../eth/artifacts/contracts/HTLCPoseidonERC20.sol/HTLCPoseidonERC20.json");
        let Ok(text) = std::fs::read_to_string(&path) else {
            eprintln!("SKIPPED: {} does not exist (run `npx hardhat compile` in eth/)", path.display());
            return;
        };
        let artifact: serde_json::Value = serde_json::from_str(&text).expect("artifact is JSON");
        let code = artifact["deployedBytecode"].as_str().expect("artifact has deployedBytecode");
        let bytes = hex::decode(code.trim_start_matches("0x")).expect("deployedBytecode is hex");
        assert_eq!(bytes.len(), 16_944);
        assert_eq!(
            crate::watch::eth::keccak256(&bytes),
            HTLC_POSEIDON_ERC20_CODE_HASH,
            "HTLC_POSEIDON_ERC20_CODE_HASH is stale: eth/contracts/HTLCPoseidonERC20.sol (or Poseidon2b.sol) was recompiled to other code"
        );
        assert_eq!(
            hex::encode(HTLC_POSEIDON_ERC20_CODE_HASH),
            "b9237752a1eaca85e0d07a24d9861a63522b74aceb0211268123de1f840dd624"
        );
        assert_ne!(HTLC_POSEIDON_ERC20_CODE_HASH, HTLC_CODE_HASH);
        assert_ne!(HTLC_POSEIDON_ERC20_CODE_HASH, HTLC_POSEIDON_V2_CODE_HASH);
        assert_ne!(HTLC_POSEIDON_V2_CODE_HASH, HTLC_CODE_HASH);
        assert_eq!(code_hash_for_asset(crate::secret::LockKind::Sha256, EthAsset::Eth).unwrap(), HTLC_CODE_HASH);
        assert_eq!(code_hash_for_asset(crate::secret::LockKind::Poseidon, EthAsset::Eth).unwrap(), HTLC_POSEIDON_V2_CODE_HASH);
        assert_eq!(code_hash_for_asset(crate::secret::LockKind::Poseidon, EthAsset::Usdt).unwrap(), HTLC_POSEIDON_ERC20_CODE_HASH);
        assert_eq!(code_hash_for_asset(crate::secret::LockKind::Poseidon, EthAsset::Usdc).unwrap(), HTLC_POSEIDON_ERC20_CODE_HASH);
        assert!(code_hash_for_asset(crate::secret::LockKind::Sha256, EthAsset::Usdt).is_err());
        assert!(code_hash_for_asset(crate::secret::LockKind::Sha256, EthAsset::Usdc).is_err());
    }

    #[test]
    fn erc20_allowlist_and_caps_are_pinned() {
        let hex20 = |s: &str| -> [u8; 20] {
            hex::decode(s.trim_start_matches("0x")).unwrap().try_into().unwrap()
        };
        assert_eq!(MAINNET_USDT, hex20("0xdAC17F958D2ee523a2206206994597C13D831ec7"));
        assert_eq!(MAINNET_USDC, hex20("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"));
        assert_eq!(SEPOLIA_USDT, hex20("0x1adE36a1905c705CE492c4889c0509D4F2e64467"));
        assert_eq!(SEPOLIA_USDC, hex20("0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238"));
        assert_eq!(LOCAL_USDT, hex20("0x5FbDB2315678afecb367f032d93F642f64180aa3"));
        assert_eq!(LOCAL_USDC, hex20("0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512"));

        for profile in [ProfileName::Production, ProfileName::Sepolia, ProfileName::Rehearsal] {
            assert_eq!(allowed_token_address(profile, EthAsset::Eth), None);
        }
        assert_eq!(allowed_token_address(ProfileName::Production, EthAsset::Usdt), Some(MAINNET_USDT));
        assert_eq!(allowed_token_address(ProfileName::Production, EthAsset::Usdc), Some(MAINNET_USDC));
        assert_eq!(allowed_token_address(ProfileName::Sepolia, EthAsset::Usdt), Some(SEPOLIA_USDT));
        assert_eq!(allowed_token_address(ProfileName::Sepolia, EthAsset::Usdc), Some(SEPOLIA_USDC));
        assert_eq!(allowed_token_address(ProfileName::Rehearsal, EthAsset::Usdt), Some(LOCAL_USDT));
        assert_eq!(allowed_token_address(ProfileName::Rehearsal, EthAsset::Usdc), Some(LOCAL_USDC));

        // EthAsset parsing & serialization
        assert_eq!(EthAsset::default(), EthAsset::Eth);
        assert_eq!("eth".parse::<EthAsset>(), Ok(EthAsset::Eth));
        assert_eq!("usdt".parse::<EthAsset>(), Ok(EthAsset::Usdt));
        assert_eq!("usdc".parse::<EthAsset>(), Ok(EthAsset::Usdc));
        assert!("dai".parse::<EthAsset>().is_err());
        assert_eq!(serde_json::to_string(&EthAsset::Usdt).unwrap(), "\"usdt\"");
        assert_eq!(serde_json::to_string(&EthAsset::Usdc).unwrap(), "\"usdc\"");

        // Caps: 2,500 USDT/USDC on production, 25 USDT/USDC on sepolia & rehearsal.
        for asset in [EthAsset::Usdt, EthAsset::Usdc] {
            assert_eq!(P.max_eth_asset_units(asset), Some(2_500_000_000));
            assert_eq!(P.check_caps_for_asset(10_000_000, asset, 2_500_000_000, 1), Ok(()));
            assert_eq!(
                P.check_caps_for_asset(10_000_000, asset, 2_500_000_001, 1),
                Err(GateError::AssetAmountAboveCap { profile: ProfileName::Production, asset, units: 2_500_000_001, cap: 2_500_000_000 })
            );
            assert_eq!(S.max_eth_asset_units(asset), Some(25_000_000));
            assert_eq!(S.check_caps_for_asset(10_000_000, asset, 25_000_000, 11_155_111), Ok(()));
            assert_eq!(
                S.check_caps_for_asset(10_000_000, asset, 25_000_001, 11_155_111),
                Err(GateError::AssetAmountAboveCap { profile: ProfileName::Sepolia, asset, units: 25_000_001, cap: 25_000_000 })
            );
            assert_eq!(R.max_eth_asset_units(asset), Some(25_000_000));
            assert_eq!(R.check_caps_for_asset(10_000_000, asset, 25_000_000, 31_337), Ok(()));
            assert_eq!(
                R.check_caps_for_asset(10_000_000, asset, 25_000_001, 31_337),
                Err(GateError::AssetAmountAboveCap { profile: ProfileName::Rehearsal, asset, units: 25_000_001, cap: 25_000_000 })
            );
        }
        // Broken profiles missing USDT/USDC cap are rejected by validate().
        assert!(matches!(Gates { max_usdt_units: None, ..PRODUCTION }.validate(), Err(GateError::BadProfile(_))));
        assert!(matches!(Gates { max_usdc_units: None, ..PRODUCTION }.validate(), Err(GateError::BadProfile(_))));
        assert!(matches!(Gates { max_usdt_units: None, ..SEPOLIA }.validate(), Err(GateError::BadProfile(_))));
        assert!(matches!(Gates { max_usdc_units: None, ..REHEARSAL }.validate(), Err(GateError::BadProfile(_))));
    }

    #[test]
    fn section_9_1_constants() {
        assert_eq!(B_POST, 254);
        assert_eq!(P.rhs_i1_eth_for_window(W_A_S), 631);
        assert_eq!(P.rhs_i1_eth_for_window(W_A_MIN_S), 541);
        assert_eq!((NOID_FINALITY_DEPTH, B_FINAL, CLAIM_TARGET_MARGIN), (18, 19, 19));
        assert_eq!(B_FINAL, NOID_FINALITY_DEPTH + 1);
        assert_eq!(ROTATION_GUARD_BLOCKS, 4);
        assert_eq!(TRIAL_START_HEIGHT, 279_388);
        assert_eq!(MIN_CLOSE_FEE, 5_800);
        assert_eq!(B_EPOCH, noid_tx::TX_EPOCH_BLOCKS);
        assert_eq!(ProfileName::Production.gates(), P);
        assert_eq!(ProfileName::default(), ProfileName::Production);
    }

    /// The one checker validates both profiles (section 4.2 / 4.3 relations) ...
    #[test]
    fn both_profiles_satisfy_the_section_4_relations() {
        P.validate().unwrap();
        R.validate().unwrap();
        S.validate().unwrap();
        // Formal model finding 2: the reorg-of-Alice's-claim relations hold with room in every profile, and the numbers are pinned.
        for g in [P, R, S] {
            assert!(g.m_a_s >= g.eth_finality_s + 2 * g.de_s + g.ra_s, "{}", g.name);
            assert!(g.w_a_min_s >= g.de_s + g.eth_finality_s + g.ra_s + g.m_a_s, "{}", g.name);
        }
        assert_eq!((P.de_s, P.ra_s, S.de_s, S.ra_s, R.de_s, R.ra_s), (120, 120, 120, 120, 60, 60));
        assert_eq!((P.b_safety, P.b_post(), P.d_offset), (31, 254, 738));
        for g in [P, R, S] {
            assert_eq!(g.b_final, NOID_FINALITY_DEPTH + 1, "{}", g.name);
        }
        // ... and `D_offset` really is the section 4.2 formula for each.
        assert_eq!(P.d_offset_derived(), 738);
        assert_eq!(R.d_offset_derived(), 122);
        assert_eq!(R.b_post(), 34);
        assert_eq!(R.rhs_i1_eth_for_window(R.w_a_s), 69);
        assert_eq!(R.rhs_i1_eth_for_window(R.w_a_min_s), 63);
        assert_eq!(R.bob_lock_by(300_122), 300_053);
        assert_eq!(R.bob_lock_by_min_window(300_122), 300_059);
        assert_eq!(R.rotation_guard_blocks(), 4);
        // The rehearsal D_offset is about one hour at 30 s/block.
        assert_eq!(R.d_offset * TAU_NOM_S, 3_660);
        // lock-by minus h_create = B_fund + B_final + B_bob + margin, and the full "Alice never reveals" cycle is D_offset + NF.
        for (g, lock_by_offset, cycle) in [(P, 107, 756), (R, 53, 140), (S, 50, 320)] {
            assert_eq!(g.d_offset - g.rhs_i1_eth_for_window(g.w_a_s), lock_by_offset, "{}", g.name);
            assert_eq!(g.b_fund + g.b_final + g.b_bob + g.margin, lock_by_offset, "{}", g.name);
            assert_eq!(g.d_offset + NOID_FINALITY_DEPTH, cycle, "{}", g.name);
        }
    }

    /// ... and rejects hand-made broken ones, one relation at a time.
    #[test]
    fn a_broken_profile_is_rejected() {
        let broken: Vec<(&str, Gates)> = vec![
            ("D_offset too small", Gates { d_offset: 121, ..REHEARSAL }),
            ("D_offset too large", Gates { d_offset: 123, ..REHEARSAL }),
            ("production D_offset off by one", Gates { d_offset: 727, ..PRODUCTION }),
            ("W_A_min above W_A", Gates { w_a_min_s: 700, ..REHEARSAL }),
            ("M_A not above the ETH finality", Gates { eth_finality_s: 300, ..REHEARSAL }),
            ("Alice has no time at the minimum window", Gates { w_a_min_s: 350, ..REHEARSAL }),
            ("B_final shortened (NF + 1 is 19)", Gates { b_final: 10, d_offset: 104, ..REHEARSAL }),
            ("T6 guard does not fit in B_safety", Gates { b_safety: 3, d_offset: 120, ..REHEARSAL }),
            ("rehearsal without caps", Gates { max_noid_micro: None, ..REHEARSAL }),
            ("rehearsal on any chain", Gates { eth_chain_ids: None, ..REHEARSAL }),
            ("production without caps", Gates { max_noid_micro: None, max_eth_wei: None, eth_chain_ids: None, ..PRODUCTION }),
            ("production without a NOID cap", Gates { max_noid_micro: None, ..PRODUCTION }),
            ("production without an ETH cap", Gates { max_eth_wei: None, ..PRODUCTION }),
            ("production without a chain pin", Gates { eth_chain_ids: None, ..PRODUCTION }),
            ("zero tau", Gates { tau_fast_s: 0, ..REHEARSAL }),
            ("tx grace below two rebroadcast times", Gates { tx_grace_s: 119, ..REHEARSAL }),
            ("R5-5: tx_grace + RA + DE above M_A (production)", Gates { tx_grace_s: 1_561, ..PRODUCTION }),
            ("R5-5: tx_grace + RA + DE above M_A (rehearsal)", Gates { tx_grace_s: 181, ..REHEARSAL }),
            ("R5-5: a late lock after the abort still passes (I3) (sepolia)", Gates { abort_after_cancel_s: 700, min_cancel_age_s: 100, ..SEPOLIA }),
            ("R5-5: cancel constants zero", Gates { min_cancel_age_s: 0, ..SEPOLIA }),
            ("sepolia: M_A not above the ETH finality", Gates { m_a_s: 1_000, ..SEPOLIA }),
            ("sepolia: D_offset one short", Gates { d_offset: 301, ..SEPOLIA }),
            ("sepolia without caps", Gates { max_noid_micro: None, max_eth_wei: None, eth_chain_ids: None, ..SEPOLIA }),
            ("sepolia without a chain pin", Gates { eth_chain_ids: None, ..SEPOLIA }),
            ("sepolia with the rehearsal window", Gates { w_a_s: 600, w_a_min_s: 480, d_offset: 120, ..SEPOLIA }),
            // Formal model finding 2: the two reorg-of-Alice's-claim relations, each failing alone.
            ("production: M_A below eth_finality + 2*DE + RA", Gates { de_s: 400, ..PRODUCTION }),
            ("rehearsal: M_A below 2*DE + RA", Gates { ra_s: 250, tx_grace_s: 600, ..REHEARSAL }),
            ("sepolia: W_A_min below DE + eth_finality + RA + M_A (M_A relation still holds)", Gates { de_s: 220, ra_s: 220, ..SEPOLIA }),
        ];
        for (what, g) in broken {
            assert!(matches!(g.validate(), Err(GateError::BadProfile(_))), "{what}: {:?}", g.validate());
        }
        // Sanity of the "off by one" cases above: the margin is what absorbs a change.
        Gates { margin: 10, d_offset: 123, ..REHEARSAL }.validate().unwrap();
        Gates { margin: 7, d_offset: 303, ..SEPOLIA }.validate().unwrap();
        // The two relations are tight at their boundary and no tighter: M_A = 1,140 + 2*220 + 220 = 1,800; W_A_min = 220 + 1,140 + 220 + 1,800 = 3,380.
        Gates { de_s: 220, ra_s: 220, w_a_min_s: 3_380, ..SEPOLIA }.validate().unwrap();
        assert!(Gates { de_s: 221, ra_s: 220, w_a_min_s: 3_380, ..SEPOLIA }.validate().is_err());
        assert!(Gates { de_s: 220, ra_s: 220, w_a_min_s: 3_379, ..SEPOLIA }.validate().is_err());
    }

    /// The sepolia numbers of the module documentation, pinned.
    #[test]
    fn sepolia_derived_numbers() {
        assert_eq!(S.name, ProfileName::Sepolia);
        assert_eq!(ProfileName::Sepolia.gates(), S);
        assert_eq!(ProfileName::Sepolia.as_str(), "sepolia");
        assert_eq!(S.b_post(), 34);
        assert_eq!(S.rhs_i1_eth_for_window(S.w_a_s), 252);
        assert_eq!(S.rhs_i1_eth_for_window(S.w_a_min_s), 210);
        assert_eq!(S.d_offset_derived(), 302);
        assert_eq!(S.d_offset, 302);
        assert_eq!(S.rotation_guard_blocks(), 4);
        assert_eq!(S.bob_lock_by(300_302), 300_302 - 252);
        assert_eq!(S.bob_lock_by_min_window(300_302), 300_302 - 210);
        // Alice's time between the minimum window and her cutoff covers the Sepolia finality plus detection.
        assert_eq!(S.w_a_min_s - S.m_a_s, 1_560);
        assert!(S.w_a_min_s - S.m_a_s >= S.eth_finality_s + S.delta_detect_s);
        // D_offset is about 2 h 31 at 30 s/block; the production finality and M_A are kept.
        assert_eq!(S.d_offset * TAU_NOM_S, 9_060);
        assert_eq!((S.eth_finality_s, S.m_a_s), (PRODUCTION.eth_finality_s, PRODUCTION.m_a_s));
        assert_eq!(S.reveal_cutoff(10_000), 8_200);
    }

    #[test]
    fn sepolia_parses_and_round_trips() {
        assert_eq!("sepolia".parse::<ProfileName>(), Ok(ProfileName::Sepolia));
        assert_eq!(ProfileName::Sepolia.to_string(), "sepolia");
        assert!(!ProfileName::Sepolia.is_production());
        // REVIEW-3 F5: sepolia follows the production rule for a second node; rehearsal does not.
        assert!(ProfileName::Sepolia.requires_second_node() && ProfileName::Production.requires_second_node());
        assert!(!ProfileName::Rehearsal.requires_second_node());
        assert_eq!(serde_json::to_string(&ProfileName::Sepolia).unwrap(), "\"sepolia\"");
        assert_eq!(serde_json::from_str::<ProfileName>("\"sepolia\"").unwrap(), ProfileName::Sepolia);
        let e = "mainnet".parse::<ProfileName>().unwrap_err();
        assert!(e.contains("production") && e.contains("rehearsal") && e.contains("sepolia"), "{e}");
    }

    #[test]
    fn rehearsal_caps() {
        assert_eq!(R.check_caps(20_000_000, 10_000_000_000_000_000, 31_337), Ok(()));
        assert!(matches!(R.check_caps(20_000_001, 1, 31_337), Err(GateError::NoidAmountAboveCap { .. })));
        assert!(matches!(R.check_caps(1, 10_000_000_000_000_001, 31_337), Err(GateError::EthAmountAboveCap { .. })));
        assert!(matches!(R.check_caps(1, 1, 1), Err(GateError::ChainNotAllowed { .. })));
        assert!(matches!(R.check_caps(1, 1, 11_155_111), Err(GateError::ChainNotAllowed { .. })));
        // Production carries the caps (the NOID cap 20,000 since 2026-11-27, 2,500 before): 20,000 NOID, 1 ETH, chain 1; at the cap passes, one unit above fails.
        assert_eq!(P.check_caps(20_000_000_000, 1_000_000_000_000_000_000, 1), Ok(()));
        assert!(matches!(P.check_caps(20_000_000_001, 1, 1), Err(GateError::NoidAmountAboveCap { .. })));
        assert!(matches!(P.check_caps(1, 1_000_000_000_000_000_001, 1), Err(GateError::EthAmountAboveCap { .. })));
        assert!(matches!(P.check_caps(1, 1, 11_155_111), Err(GateError::ChainNotAllowed { .. })));
        assert!(matches!(P.check_caps(1, 1, 31_337), Err(GateError::ChainNotAllowed { .. })));
        assert_eq!(P.max_noid_micro, Some(20_000_000_000));
        assert_eq!(P.max_eth_wei, Some(1_000_000_000_000_000_000));
        assert_eq!(P.eth_chain_ids, Some(&[1u64][..]));
    }

    #[test]
    fn production_noid_cap_is_20000_noid() {
        // 2026-11-27: the mainnet NOID cap is 20,000 NOID (20,000,000,000 micro-NOID); exactly the cap passes, one micro-NOID above is refused.
        assert_eq!(P.max_noid_micro, Some(20_000_000_000));
        assert_eq!(P.check_caps(20_000_000_000, 1, 1), Ok(()));
        assert!(matches!(P.check_caps(20_000_000_001, 1, 1), Err(GateError::NoidAmountAboveCap { .. })));
        // the test profiles keep their 20 NOID cap
        assert_eq!(R.max_noid_micro, Some(20_000_000));
    }

    #[test]
    fn sepolia_caps() {
        assert_eq!(S.check_caps(20_000_000, 10_000_000_000_000_000, 11_155_111), Ok(()));
        assert!(matches!(S.check_caps(20_000_001, 1, 11_155_111), Err(GateError::NoidAmountAboveCap { .. })));
        assert!(matches!(S.check_caps(1, 10_000_000_000_000_001, 11_155_111), Err(GateError::EthAmountAboveCap { .. })));
        assert!(matches!(S.check_caps(1, 1, 31_337), Err(GateError::ChainNotAllowed { .. })));
        assert!(matches!(S.check_caps(1, 1, 1), Err(GateError::ChainNotAllowed { .. })));
        // And the rehearsal profile refuses Sepolia (and sepolia refuses the local chain, above).
        assert!(matches!(R.check_caps(1, 1, 11_155_111), Err(GateError::ChainNotAllowed { .. })));
    }

    /// The sepolia walk-through: D_offset 302, finality 1,140 s, cutoff T_reveal - 1,800 s.
    #[test]
    fn sepolia_worked_example() {
        let h_create = 300_000;
        let d = S.alice_deadline_eth(h_create).unwrap();
        assert_eq!(d, 300_302);
        // Funding final by 300,023; Bob locks at 300,030.
        let (h_b, t_b) = (300_030, 1_794_312_000);
        let t_reveal = t_b + 4_200;
        // RHS(I1) = ceil((4,200 + 120 + 40)/20) + 34 = 252; available 272; 20 blocks of slack.
        let r = S.check_i1_eth(d, h_b, t_reveal, t_b).unwrap();
        assert_eq!((r.needed, r.available, r.slack), (252, 272, 20));
        assert_eq!(S.choose_t_reveal(d, h_b, t_b, 300_023).unwrap(), t_reveal);
        // The last Bob can lock (B_bob = 20 after final funding) still passes (I1).
        assert!(300_023 + S.b_bob <= S.bob_lock_by(d));
        // Alice: cutoff T_reveal - 1,800 s = t_b + 2,400; a lock is final about 1,140 s after inclusion.
        assert_eq!(S.reveal_cutoff(t_reveal), t_b + 2_400);
        assert_eq!(S.check_i2_eth(t_b + 2_400, t_reveal, true), Ok(()));
        assert!(matches!(S.check_i2_eth(t_b + 2_401, t_reveal, true), Err(GateError::RevealCutoffPassed { .. })));
        assert!(S.check_i3(t_b + 3_360, t_b) && !S.check_i3(t_b + 3_359, t_b));
        assert!(S.alice_accepts_t_reveal(t_b, t_b + 1_800) && !S.alice_accepts_t_reveal(t_b + 1, t_b + 1_800));
        // At the minimum-window lock-by height the window shrinks to the minimum; one block later Bob is refused.
        assert!(matches!(S.choose_t_reveal(d, d - 209, t_b, d - 220), Err(GateError::PastLockBy { .. })));
        let t = S.choose_t_reveal(d, d - 210, t_b, d - 220).unwrap();
        assert!(t - t_b >= S.w_a_min_s && t - t_b < S.w_a_s);
        // The rehearsal window (600 s) would be shorter than the Sepolia finality plus Alice's margin.
        assert!(R.w_a_s < S.eth_finality_s + S.delta_detect_s + S.m_a_s);
    }

    /// Design section 4.3, re-derived 2026-11-04.
    #[test]
    fn section_4_3_worked_example_eth() {
        let h_create = 300_000;
        let d = P.alice_deadline_eth(h_create).unwrap();
        assert_eq!(d, 300_738);
        let h_b = 300_040;
        let t_b = 1_794_312_000;
        let t_reveal = t_b + 7_200;
        let r = P.check_i1_eth(d, h_b, t_reveal, t_b).unwrap();
        assert_eq!(r.needed, 631);
        assert_eq!(r.available, 698);
        assert_eq!(r.slack, 67);
        assert_eq!(P.bob_lock_by(d), 300_107);
        assert_eq!(P.bob_lock_by_min_window(d), 300_197);
        // T_max at H_b: 444 blocks of budget -> t_b + 8,540; min with W_A gives t_b + 7,200.
        assert_eq!(P.t_max_eth(d, h_b, t_b).unwrap(), t_b + 8_540);
        assert_eq!(P.choose_t_reveal(d, h_b, t_b, 300_023).unwrap(), t_reveal);
        // Alice must broadcast by T_reveal - M_A (13:30 UTC in the example).
        assert_eq!(P.reveal_cutoff(t_reveal), t_b + 5_400);
        assert_eq!(P.check_i2_eth(t_b + 5_400, t_reveal, true), Ok(()));
        assert_eq!(
            P.check_i2_eth(t_b + 5_401, t_reveal, true),
            Err(GateError::RevealCutoffPassed { now: t_b + 5_401, cutoff: t_b + 5_400 })
        );
        assert_eq!(P.check_i2_eth(t_b, t_reveal, false), Err(GateError::LockNotFinalized));
    }

    /// The same walk-through under the rehearsal profile (ideas idea 3): `D_offset` 122.
    #[test]
    fn rehearsal_worked_example() {
        let h_create = 300_000;
        let d = R.alice_deadline_eth(h_create).unwrap();
        assert_eq!(d, 300_122);
        // Funding included by 300,005, final by 300,023; Bob locks at 300,030.
        let (h_b, t_b) = (300_030, 1_794_312_000);
        let t_reveal = t_b + 600;
        // RHS(I1) = ceil((600 + 60 + 40)/20) + 34 = 69; available 92; 23 blocks of slack.
        let r = R.check_i1_eth(d, h_b, t_reveal, t_b).unwrap();
        assert_eq!((r.needed, r.available, r.slack), (69, 92, 23));
        assert_eq!(R.choose_t_reveal(d, h_b, t_b, 300_023).unwrap(), t_reveal);
        // The lock-by heights: D - 69 with the full window, D - 63 with the minimum one.
        assert_eq!(R.bob_lock_by(d), 300_053);
        assert_eq!(R.bob_lock_by_min_window(d), 300_059);
        // The last Bob can lock (B_bob = 20 after final funding) still passes (I1), with margin to spare.
        let last = 300_023 + R.b_bob;
        assert!(last <= R.bob_lock_by(d));
        assert_eq!(R.bob_lock_by(d) - last, 10);
        // Alice: cutoff T_reveal - 300 s; a lock with a shorter window than 480 s is not accepted (I3).
        assert_eq!(R.reveal_cutoff(t_reveal), t_b + 300);
        assert!(R.check_i3(t_b + 480, t_b) && !R.check_i3(t_b + 479, t_b));
        assert_eq!(R.check_i2_eth(t_b + 300, t_reveal, true), Ok(()));
        assert!(matches!(R.check_i2_eth(t_b + 301, t_reveal, true), Err(GateError::RevealCutoffPassed { .. })));
        // The same height is NOT safe in production terms: the profiles do not mix.
        assert!(P.check_i1_eth(d, h_b, t_reveal, t_b).is_err());
    }

    #[test]
    fn i1_fails_when_bob_locks_too_late() {
        let d = 300_738;
        // At the lock-by height the full window still fits exactly.
        assert!(P.check_i1_eth(d, 300_107, 1_000_000 + 7_200, 1_000_000).is_ok());
        assert_eq!(
            P.check_i1_eth(d, 300_108, 1_000_000 + 7_200, 1_000_000),
            Err(GateError::BobUnsafe { d, h_b: 300_108, needed: 631, available: 630 })
        );
        // choose_t_reveal shrinks the window down to W_A_min, then refuses.
        let t = P.choose_t_reveal(d, 300_150, 1_000_000, 300_100).unwrap();
        assert!(t - 1_000_000 < W_A_S && t - 1_000_000 >= W_A_MIN_S);
        assert!(P.check_i1_eth(d, 300_150, t, 1_000_000).is_ok());
        assert!(matches!(
            P.choose_t_reveal(d, 300_198, 1_000_000, 300_150),
            Err(GateError::PastLockBy { .. })
        ));
        // Bob is allowed only B_bob blocks after funding finality.
        assert!(matches!(
            P.choose_t_reveal(d, 300_100, 1_000_000, 300_020),
            Err(GateError::PastBobWindow { .. })
        ));
        assert!(matches!(
            P.choose_t_reveal(d, 300_600, 1_000_000, 300_590),
            Err(GateError::PastLockBy { .. })
        ));
    }

    #[test]
    fn i1_under_rehearsal_shrinks_then_refuses() {
        let d = 300_122;
        let t = R.choose_t_reveal(d, 300_055, 1_000_000, 300_040).unwrap();
        assert!(t - 1_000_000 < R.w_a_s && t - 1_000_000 >= R.w_a_min_s, "{}", t - 1_000_000);
        assert!(R.check_i1_eth(d, 300_055, t, 1_000_000).is_ok());
        assert!(matches!(R.choose_t_reveal(d, 300_060, 1_000_000, 300_040), Err(GateError::PastLockBy { .. })));
        assert!(matches!(R.choose_t_reveal(d, 300_041, 1_000_000, 300_015), Err(GateError::PastBobWindow { b_bob: 20, .. })));
    }

    #[test]
    fn i4_claim_height_classes() {
        let d = 1_000;
        // D - 19 is the latest on-target height: included there, the claim is final at tip D - 1, when Alice's refund first opens.
        assert_eq!(classify_claim_height(981, d), ClaimHeight::OnTarget);
        assert_eq!(classify_claim_height(982, d), ClaimHeight::LateButValid);
        assert_eq!(classify_claim_height(999, d), ClaimHeight::LateButValid);
        assert_eq!(classify_claim_height(1_000, d), ClaimHeight::TooLate);
        assert!(!alice_refund_ready(998, d));
        assert!(alice_refund_ready(999, d));
        assert!(noid_final(118, 100));
        assert!(!noid_final(117, 100));
    }

    #[test]
    fn i5_version_window() {
        assert_eq!(P.check_i5(300_000, 300_738), Ok(()));
        assert!(matches!(
            P.check_i5(279_000, 279_738),
            Err(GateError::VersionBoundaryInWindow { .. })
        ));
        // The window end is D + B_post, so D just below the boundary still straddles it.
        assert!(matches!(
            P.check_i5(279_000, 279_200),
            Err(GateError::VersionBoundaryInWindow { .. })
        ));
        assert!(matches!(
            P.check_i5(279_380, 280_105),
            Err(GateError::BeforeTrialStart { .. })
        ));
        assert_eq!(P.check_i5(279_388, 280_113), Ok(()));
        assert_eq!(auth_version_at(279_369), OwnerAuthorizationVersion::V3);
        assert_eq!(auth_version_at(279_370), OwnerAuthorizationVersion::V4);
        // The rehearsal window is shorter (B_post 34), so it can end closer to the boundary.
        assert!(matches!(R.check_i5(279_240, 279_360), Err(GateError::VersionBoundaryInWindow { .. })));
        assert!(matches!(R.check_i5(279_200, 279_320), Err(GateError::BeforeTrialStart { .. })));
        assert!(matches!(R.check_i5(279_300, 279_420), Err(GateError::VersionBoundaryInWindow { .. })));
        assert_eq!(R.check_i5(279_388, 279_508), Ok(()));
    }

    #[test]
    fn fee_cap_rule() {
        assert_eq!(fee_cap(5_800, 10_000_000).unwrap(), 50_000);
        assert_eq!(fee_cap(20_000, 10_000_000).unwrap(), 60_000);
        assert_eq!(
            fee_cap(5_800, 4_999_999),
            Err(GateError::FeeCapTooLarge { f_max: 50_000, amount: 4_999_999 })
        );
        assert_eq!(fee_cap(5_800, 5_000_000).unwrap(), 50_000);
    }

    #[test]
    fn fee_cap_for_v1_is_the_old_rule() {
        let v1 = ContractVersion::V1;
        assert_eq!(fee_cap_for(v1, 5_800, 10_000_000).unwrap(), 50_000);
        assert_eq!(fee_cap_for(v1, 20_000, 10_000_000).unwrap(), 60_000);
        assert_eq!(fee_cap_for(v1, 16_667, 10_000_000).unwrap(), 50_001);
        assert_eq!(
            fee_cap_for(v1, 5_800, 4_999_999),
            Err(GateError::FeeCapTooLarge { f_max: 50_000, amount: 4_999_999 })
        );
        assert_eq!(v1.f_max_multiplier(), 3);
    }

    #[test]
    fn fee_cap_for_v2_uses_five_times_the_floor_seen() {
        let v2 = ContractVersion::V2;
        assert_eq!(v2.f_max_multiplier(), F_MAX_FLOOR_MULTIPLIER_V2);
        assert_eq!(fee_cap_for(v2, 5_800, 10_000_000).unwrap(), 50_000);
        assert_eq!(fee_cap_for(v2, 10_000, 10_000_000).unwrap(), 50_000);
        assert_eq!(fee_cap_for(v2, 10_001, 10_000_000).unwrap(), 50_005);
        assert_eq!(fee_cap_for(v2, 12_000, 10_000_000).unwrap(), 60_000);
        // The same 10,001 under v1 stays at the 50,000 floor (3 x 10,001 = 30,003).
        assert_eq!(fee_cap_for(ContractVersion::V1, 10_001, 10_000_000).unwrap(), 50_000);
        // V = 5 NOID, floor 12,000: 5 x 12,000 = 60,000 > 1 % of 5,000,000 = 50,000, so refused.
        assert_eq!(
            fee_cap_for(v2, 12_000, 5_000_000),
            Err(GateError::FeeCapTooLarge { f_max: 60_000, amount: 5_000_000 })
        );
        // The 50,000 minimum alone needs V >= 5 NOID.
        assert_eq!(fee_cap_for(v2, 5_800, 5_000_000).unwrap(), 50_000);
        assert!(matches!(fee_cap_for(v2, 5_800, 4_999_999), Err(GateError::FeeCapTooLarge { f_max: 50_000, .. })));
    }

    #[test]
    fn fee_cap_for_overflow_paths() {
        for v in [ContractVersion::V1, ContractVersion::V2] {
            // floor x multiplier overflows.
            assert_eq!(fee_cap_for(v, u64::MAX, u64::MAX), Err(GateError::Overflow));
            // f_max x 100 overflows.
            assert_eq!(fee_cap_for(v, u64::MAX / v.f_max_multiplier(), u64::MAX), Err(GateError::Overflow));
            // A zero amount can never pay the minimum fee.
            assert!(matches!(fee_cap_for(v, 5_800, 0), Err(GateError::FeeCapTooLarge { .. })));
        }
    }

    #[test]
    fn floor_seen_is_the_larger_of_estimate_and_operator_floor_for_v2_only() {
        assert_eq!(floor_seen_for(ContractVersion::V2, 5_800, Some(11_000)), 11_000);
        assert_eq!(floor_seen_for(ContractVersion::V2, 12_000, Some(11_000)), 12_000);
        assert_eq!(floor_seen_for(ContractVersion::V2, 5_800, None), 5_800);
        assert_eq!(floor_seen_for(ContractVersion::V1, 5_800, Some(11_000)), 5_800);
        let seen = floor_seen_for(ContractVersion::V2, 5_800, Some(11_000));
        assert_eq!(fee_cap_for(ContractVersion::V2, seen, 10_000_000).unwrap(), 55_000);
    }

    #[test]
    fn epoch_anchor_and_rotation_guard() {
        assert_eq!(epoch_anchor_height_for_child(1), 0);
        assert_eq!(epoch_anchor_height_for_child(144), 0);
        assert_eq!(epoch_anchor_height_for_child(145), 144);
        assert_eq!(epoch_anchor_height_for_child(289), 288);
        assert_eq!(blocks_until_rotation(145), 144);
        assert_eq!(blocks_until_rotation(288), 1);
        // 284 is 5 blocks before the rotation at 289: outside the 4-block guard.
        assert_eq!(blocks_until_rotation(284), 5);
        for g in [P, R] {
            assert_eq!(g.rotation_guard(284), RotationGuard::ProveNow);
            assert_eq!(g.rotation_guard(285), RotationGuard::WaitForBoundary { blocks: 4 });
            assert_eq!(g.rotation_guard(288), RotationGuard::WaitForBoundary { blocks: 1 });
            assert_eq!(g.rotation_guard(289), RotationGuard::ProveNow);
        }
    }

    // ---- the parity test: swap-cli's finality rule is the vendored node's rule

    fn vendored_consensus_source(file: &str) -> String {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../vendor/parano1d/noid_chain/src/consensus").join(file);
        std::fs::read_to_string(&path).unwrap_or_else(|e| {
            panic!("the finality parity test must read the vendored node source {}: {e} (this test never skips)", path.display())
        })
    }

    /// The text of the function whose signature starts with `signature` (from the signature to the first line that is exactly `}`).
    fn vendored_fn_body<'a>(source: &'a str, signature: &str) -> &'a str {
        let start = source.find(signature).unwrap_or_else(|| panic!("`{signature}` not found in the vendored source"));
        let rest = &source[start..];
        // CRLF-safe: a line that is exactly `}` ends the function, whatever the line ending of the checkout.
        let end = rest.find("\n}\n").or_else(|| rest.find("\n}\r\n")).unwrap_or_else(|| panic!("the end of `{signature}` not found"));
        &rest[..end]
    }

    /// The statements of a vendored function body without the signature and without any whitespace, so that an exact comparison does not
    /// depend on indentation or line endings.
    fn compact_body(body: &str) -> String {
        let after_brace = body.split_once('{').map(|(_, b)| b).unwrap_or(body);
        after_brace.split_whitespace().collect::<Vec<_>>().join("")
    }

    /// `NOID_FINALITY_DEPTH` equals the vendored `CONSENSUS_FINALITY_DEPTH`, `is_final` is `tip >= height + depth` and `reorg_allowed`
    /// is `<= depth`. If the vendored sources change, this fails and the finality numbers must be re-derived.
    #[test]
    fn finality_depth_matches_the_vendored_node_source() {
        let params_rs = vendored_consensus_source("params.rs");
        let line = params_rs
            .lines()
            .find(|l| l.trim_start().starts_with("pub const CONSENSUS_FINALITY_DEPTH: u64 = "))
            .expect("pub const CONSENSUS_FINALITY_DEPTH: u64 is declared in the vendored consensus/params.rs");
        let value: u64 = line.split('=').nth(1).and_then(|v| v.trim().trim_end_matches(';').trim().parse().ok()).expect("the constant is a plain number");
        assert_eq!(value, NOID_FINALITY_DEPTH, "the node's CONSENSUS_FINALITY_DEPTH is {value}; swap-cli assumes {NOID_FINALITY_DEPTH}");

        let header_rs = vendored_consensus_source("header.rs");
        let is_final = vendored_fn_body(&header_rs, "pub fn is_final(block_height: u64, tip_height: u64) -> bool");
        assert_eq!(
            compact_body(is_final),
            "tip_height>=block_height+CONSENSUS_FINALITY_DEPTH",
            "the node's is_final is not exactly `tip_height >= block_height + CONSENSUS_FINALITY_DEPTH`: {is_final}"
        );

        let fork_choice_rs = vendored_consensus_source("fork_choice.rs");
        let reorg = vendored_fn_body(&fork_choice_rs, "pub fn reorg_allowed(n_confirmations_to_undo: u64) -> bool");
        assert_eq!(
            compact_body(reorg),
            "n_confirmations_to_undo<=CONSENSUS_FINALITY_DEPTH",
            "the node's reorg_allowed is not exactly `n <= CONSENSUS_FINALITY_DEPTH`: {reorg}"
        );
    }

    /// The rule itself, stated directly: final at `h + 18`, not at `h + 17`; and the claim classes it implies.
    #[test]
    fn noid_final_is_eighteen_blocks_after_inclusion() {
        for h in [0u64, 100, 286_000] {
            assert!(!noid_final(h + 17, h), "h = {h}: tip h + 17 is not final");
            assert!(noid_final(h + 18, h), "h = {h}: tip h + 18 is final");
        }
        assert!(!noid_final(0, 1));
        let d = 300_738;
        assert_eq!(classify_claim_height(d - 19, d), ClaimHeight::OnTarget);
        assert_eq!(classify_claim_height(d - 18, d), ClaimHeight::LateButValid);
        assert_eq!(classify_claim_height(d - 1, d), ClaimHeight::LateButValid);
        assert_eq!(classify_claim_height(d, d), ClaimHeight::TooLate);
        // An on-target claim is final no later than the tip at which Alice's refund first opens (tip D - 1) ...
        assert!(noid_final(d - 1, d - 19) && alice_refund_ready(d - 1, d));
        // ... and a claim one block later is not.
        assert!(!noid_final(d - 1, d - 18));
    }

    /// The compiled-in code hash of `HTLCPoseidonERC20V2.sol` is the keccak256 of the local artifact's `deployedBytecode`.
    /// Skipped (with a note) when `eth/artifacts` has not been compiled on this machine.
    #[test]
    fn htlc_poseidon_erc20_v2_code_hash_is_the_local_artifacts_runtime_code_hash() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../eth/artifacts/contracts/HTLCPoseidonERC20V2.sol/HTLCPoseidonERC20V2.json");
        let Ok(text) = std::fs::read_to_string(&path) else {
            eprintln!("SKIPPED: {} does not exist (run `npx hardhat compile` in eth/)", path.display());
            return;
        };
        let artifact: serde_json::Value = serde_json::from_str(&text).expect("artifact is JSON");
        let code = artifact["deployedBytecode"].as_str().expect("artifact has deployedBytecode");
        let bytes = hex::decode(code.trim_start_matches("0x")).expect("deployedBytecode is hex");
        assert_eq!(bytes.len(), 18_053);
        assert_eq!(
            crate::watch::eth::keccak256(&bytes),
            HTLC_POSEIDON_ERC20_V2_CODE_HASH,
            "HTLC_POSEIDON_ERC20_V2_CODE_HASH is stale: eth/contracts/HTLCPoseidonERC20V2.sol (or Poseidon2b.sol) was recompiled to other code"
        );
        assert_eq!(
            hex::encode(HTLC_POSEIDON_ERC20_V2_CODE_HASH),
            "3d9a5ca21933ca24ec323a6b46f5b6c5c061aa29d5addd3f518ae53326a36fb3"
        );
        // All four pinned code hashes are strictly distinct.
        let distinct: std::collections::HashSet<[u8; 32]> = [
            HTLC_CODE_HASH,
            HTLC_POSEIDON_V2_CODE_HASH,
            HTLC_POSEIDON_ERC20_CODE_HASH,
            HTLC_POSEIDON_ERC20_V2_CODE_HASH,
        ]
        .into_iter()
        .collect();
        assert_eq!(distinct.len(), 4);
    }

    #[test]
    fn all_thirteen_profiles_validate_and_round_trip() {
        assert_eq!(ProfileName::ALL.len(), 13);
        for &p in ProfileName::ALL {
            let g = p.gates();
            assert_eq!(g.name, p);
            g.validate().unwrap_or_else(|e| panic!("{p} failed Gates::validate(): {e}"));
            assert_eq!(p.as_str().parse::<ProfileName>(), Ok(p));
            assert_eq!(p.to_string(), p.as_str());
            let json = serde_json::to_string(&p).unwrap();
            assert_eq!(json, format!("\"{}\"", p.as_str()));
            assert_eq!(serde_json::from_str::<ProfileName>(&json).unwrap(), p);
            assert_eq!(g.eth_chain_ids, Some(&[p.default_chain_id()][..]));
            assert_eq!(g.producer_gate_enforced, p.is_mainnet());
            assert_eq!(p.is_production(), p.is_mainnet());
            assert_eq!(p.requires_second_node(), p != ProfileName::Rehearsal);
            assert_eq!(p.is_default(), p == ProfileName::Production);
        }
        // Mainnet set is exactly the 6 real-value EVM chains.
        for p in [
            ProfileName::Production,
            ProfileName::Base,
            ProfileName::Optimism,
            ProfileName::Arbitrum,
            ProfileName::Polygon,
            ProfileName::Bsc,
        ] {
            assert!(p.is_mainnet(), "{p} must be mainnet");
            assert!(p.gates().producer_gate_enforced, "{p} must enforce producer gate");
        }
        for p in [
            ProfileName::Rehearsal,
            ProfileName::Sepolia,
            ProfileName::BaseSepolia,
            ProfileName::OptimismSepolia,
            ProfileName::ArbitrumSepolia,
            ProfileName::PolygonAmoy,
            ProfileName::BscTestnet,
        ] {
            assert!(!p.is_mainnet(), "{p} must not be mainnet");
            assert!(!p.gates().producer_gate_enforced, "{p} must not enforce producer gate");
        }
        // Broken producer_gate_enforced on a new mainnet profile is rejected by validate().
        assert!(matches!(
            Gates { producer_gate_enforced: false, ..BASE }.validate(),
            Err(GateError::BadProfile(_))
        ));
        assert!(matches!(
            Gates { producer_gate_enforced: true, ..BASE_SEPOLIA }.validate(),
            Err(GateError::BadProfile(_))
        ));
        assert!(matches!(
            Gates { max_eth_finalized_diff_s: 0, ..ARBITRUM }.validate(),
            Err(GateError::BadProfile(_))
        ));
        assert!(matches!(
            Gates { max_eth_finalized_diff_blocks: 0, ..POLYGON }.validate(),
            Err(GateError::BadProfile(_))
        ));
    }

    #[test]
    fn multi_evm_allowlist_code_hashes_decimals_and_caps() {
        let hex20 = |s: &str| -> [u8; 20] {
            hex::decode(s.trim_start_matches("0x")).unwrap().try_into().unwrap()
        };
        // Exact canonical addresses matching eth/contracts/HTLCPoseidonERC20V2.sol
        assert_eq!(allowed_token_address(ProfileName::Base, EthAsset::Usdc), Some(hex20("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")));
        assert_eq!(allowed_token_address(ProfileName::Base, EthAsset::Usdt), None);
        assert_eq!(allowed_token_address(ProfileName::BaseSepolia, EthAsset::Usdc), Some(hex20("0x036CbD53842c5426634e7929541eC2318f3dCF7e")));
        assert_eq!(allowed_token_address(ProfileName::BaseSepolia, EthAsset::Usdt), None);
        assert_eq!(allowed_token_address(ProfileName::Optimism, EthAsset::Usdc), Some(hex20("0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85")));
        assert_eq!(allowed_token_address(ProfileName::Optimism, EthAsset::Usdt), Some(hex20("0x94b008aA00579c1307B0EF2c499aD98a8ce58e58")));
        assert_eq!(allowed_token_address(ProfileName::OptimismSepolia, EthAsset::Usdc), Some(hex20("0x5fd84259d66Cd46123540766Be93DFE6D43130D7")));
        assert_eq!(allowed_token_address(ProfileName::OptimismSepolia, EthAsset::Usdt), None);
        assert_eq!(allowed_token_address(ProfileName::Arbitrum, EthAsset::Usdc), Some(hex20("0xaf88d065e77c8cC2239327C5EDb3A432268e5831")));
        assert_eq!(allowed_token_address(ProfileName::Arbitrum, EthAsset::Usdt), Some(hex20("0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9")));
        assert_eq!(allowed_token_address(ProfileName::ArbitrumSepolia, EthAsset::Usdc), Some(hex20("0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d")));
        assert_eq!(allowed_token_address(ProfileName::ArbitrumSepolia, EthAsset::Usdt), None);
        assert_eq!(allowed_token_address(ProfileName::Polygon, EthAsset::Usdc), Some(hex20("0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359")));
        assert_eq!(allowed_token_address(ProfileName::Polygon, EthAsset::Usdt), Some(hex20("0xc2132D05D31c914a87C6611C10748AEb04B58e8F")));
        assert_eq!(allowed_token_address(ProfileName::PolygonAmoy, EthAsset::Usdc), Some(hex20("0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582")));
        assert_eq!(allowed_token_address(ProfileName::PolygonAmoy, EthAsset::Usdt), None);
        assert_eq!(allowed_token_address(ProfileName::Bsc, EthAsset::Usdt), Some(hex20("0x55d398326f99059fF775485246999027B3197955")));
        assert_eq!(allowed_token_address(ProfileName::Bsc, EthAsset::Usdc), Some(hex20("0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d")));
        assert_eq!(allowed_token_address(ProfileName::BscTestnet, EthAsset::Usdt), None);
        assert_eq!(allowed_token_address(ProfileName::BscTestnet, EthAsset::Usdc), None);

        // Code hash dispatch: V1 ERC-20 on L1/Sepolia/Rehearsal, V2 ERC-20 on all multi-EVM chains.
        assert_eq!(
            code_hash_for_profile_asset(ProfileName::Production, crate::secret::LockKind::Poseidon, EthAsset::Usdc).unwrap(),
            HTLC_POSEIDON_ERC20_CODE_HASH
        );
        assert_eq!(
            code_hash_for_profile_asset(ProfileName::Base, crate::secret::LockKind::Poseidon, EthAsset::Usdc).unwrap(),
            HTLC_POSEIDON_ERC20_V2_CODE_HASH
        );
        assert_eq!(
            code_hash_for_profile_asset(ProfileName::Optimism, crate::secret::LockKind::Poseidon, EthAsset::Usdt).unwrap(),
            HTLC_POSEIDON_ERC20_V2_CODE_HASH
        );
        assert_eq!(
            code_hash_for_profile_asset(ProfileName::Arbitrum, crate::secret::LockKind::Poseidon, EthAsset::Usdt).unwrap(),
            HTLC_POSEIDON_ERC20_V2_CODE_HASH
        );
        assert_eq!(
            code_hash_for_profile_asset(ProfileName::Polygon, crate::secret::LockKind::Poseidon, EthAsset::Pol).unwrap(),
            HTLC_POSEIDON_V2_CODE_HASH
        );
        assert_eq!(
            code_hash_for_profile_asset(ProfileName::Bsc, crate::secret::LockKind::Poseidon, EthAsset::Bnb).unwrap(),
            HTLC_POSEIDON_V2_CODE_HASH
        );
        assert_eq!(
            code_hash_for_profile_asset(ProfileName::Bsc, crate::secret::LockKind::Poseidon, EthAsset::Usdt).unwrap(),
            HTLC_POSEIDON_ERC20_V2_CODE_HASH
        );
        // Cross-profile refusals.
        assert!(EthAsset::Pol.validate_for_profile(ProfileName::Base).is_err());
        assert!(EthAsset::Pol.validate_for_profile(ProfileName::Production).is_err());
        assert!(EthAsset::Pol.validate_for_profile(ProfileName::Bsc).is_err());
        assert!(EthAsset::Bnb.validate_for_profile(ProfileName::Production).is_err());
        assert!(EthAsset::Bnb.validate_for_profile(ProfileName::Polygon).is_err());
        assert!(EthAsset::Bnb.validate_for_profile(ProfileName::Arbitrum).is_err());
        assert!(EthAsset::Eth.validate_for_profile(ProfileName::Polygon).is_err());
        assert!(EthAsset::Eth.validate_for_profile(ProfileName::PolygonAmoy).is_err());
        assert!(EthAsset::Eth.validate_for_profile(ProfileName::Bsc).is_err());
        assert!(EthAsset::Eth.validate_for_profile(ProfileName::BscTestnet).is_err());
        assert!(EthAsset::Usdt.validate_for_profile(ProfileName::Base).is_err());
        assert!(EthAsset::Usdc.validate_for_profile(ProfileName::BscTestnet).is_err());
        assert!(code_hash_for_profile_asset(ProfileName::Base, crate::secret::LockKind::Poseidon, EthAsset::Pol).is_err());
        assert!(code_hash_for_profile_asset(ProfileName::Production, crate::secret::LockKind::Poseidon, EthAsset::Bnb).is_err());
        assert!(code_hash_for_profile_asset(ProfileName::Base, crate::secret::LockKind::Poseidon, EthAsset::Usdt).is_err());

        // Decimals: 18 for native assets AND for USDT/USDC on BSC/BSC Testnet; 6 for USDT/USDC elsewhere.
        for &p in ProfileName::ALL {
            assert_eq!(EthAsset::Eth.decimals_for_profile(p), 18);
            assert_eq!(EthAsset::Pol.decimals_for_profile(p), 18);
            assert_eq!(EthAsset::Bnb.decimals_for_profile(p), 18);
            let expected_erc20_dec = if matches!(p, ProfileName::Bsc | ProfileName::BscTestnet) { 18 } else { 6 };
            assert_eq!(EthAsset::Usdt.decimals_for_profile(p), expected_erc20_dec, "{p}");
            assert_eq!(EthAsset::Usdc.decimals_for_profile(p), expected_erc20_dec, "{p}");
        }

        // BSC 18-decimal USDT/USDC cap checks (2,500 * 10^18) and display formatting.
        let bsc_cap: u128 = 2_500u128 * 10u128.pow(18);
        for asset in [EthAsset::Usdt, EthAsset::Usdc] {
            assert_eq!(BSC.max_eth_asset_units(asset), Some(bsc_cap));
            assert_eq!(BSC.check_caps_for_asset(10_000_000, asset, bsc_cap, 56), Ok(()));
            let err = BSC.check_caps_for_asset(10_000_000, asset, bsc_cap + 1, 56).unwrap_err();
            assert_eq!(
                err,
                GateError::AssetAmountAboveCap { profile: ProfileName::Bsc, asset, units: bsc_cap + 1, cap: bsc_cap }
            );
            let msg = err.to_string();
            assert!(msg.contains(&format!("2500 {}", asset.ticker())), "unexpected BSC cap error: {msg}");
        }
        // Native POL & BNB caps.
        assert_eq!(POLYGON.check_caps_for_asset(10_000_000, EthAsset::Pol, 5_000u128 * 10u128.pow(18), 137), Ok(()));
        assert!(matches!(
            POLYGON.check_caps_for_asset(10_000_000, EthAsset::Pol, 5_000u128 * 10u128.pow(18) + 1, 137),
            Err(GateError::AssetAmountAboveCap { profile: ProfileName::Polygon, asset: EthAsset::Pol, .. })
        ));
        assert_eq!(BSC.check_caps_for_asset(10_000_000, EthAsset::Bnb, 5u128 * 10u128.pow(18), 56), Ok(()));
        assert!(matches!(
            BSC.check_caps_for_asset(10_000_000, EthAsset::Bnb, 5u128 * 10u128.pow(18) + 1, 56),
            Err(GateError::AssetAmountAboveCap { profile: ProfileName::Bsc, asset: EthAsset::Bnb, .. })
        ));
        assert_eq!(BSC_TESTNET.max_eth_wei, Some(50_000_000_000_000_000));
        assert_eq!(BSC_TESTNET.check_caps_for_asset(10_000_000, EthAsset::Bnb, 50_000_000_000_000_000, 97), Ok(()));
        assert!(matches!(
            BSC_TESTNET.check_caps_for_asset(10_000_000, EthAsset::Bnb, 50_000_000_000_000_001, 97),
            Err(GateError::AssetAmountAboveCap { profile: ProfileName::BscTestnet, asset: EthAsset::Bnb, .. })
        ));
        // Confirmation floors and finalized diff limits.
        assert_eq!(POLYGON.min_eth_confirmations, 64);
        assert_eq!(POLYGON_AMOY.min_eth_confirmations, 16);
        assert_eq!(BSC.min_eth_confirmations, 30);
        assert_eq!(BSC_TESTNET.min_eth_confirmations, 15);
        assert_eq!(ARBITRUM.max_eth_finalized_diff_blocks, 3_200);
        assert_eq!(BASE.max_eth_finalized_diff_blocks, 400);
        assert_eq!(OPTIMISM.max_eth_finalized_diff_blocks, 400);
        assert_eq!(BSC.max_eth_finalized_diff_blocks, 1_024);
    }

    #[test]
    fn pinned_mainnet_htlc_contracts_and_overrides_refused() {
        let eip55 = |bytes: [u8; 20]| -> String {
            let lower = hex::encode(bytes);
            let hash = crate::watch::eth::keccak256(lower.as_bytes());
            let mut out = String::with_capacity(42);
            out.push_str("0x");
            for (i, ch) in lower.chars().enumerate() {
                let nibble = if i % 2 == 0 { hash[i / 2] >> 4 } else { hash[i / 2] & 0x0f };
                if ch.is_ascii_alphabetic() && nibble >= 8 {
                    out.push(ch.to_ascii_uppercase());
                } else {
                    out.push(ch);
                }
            }
            out
        };

        // Every pinned constant matches its exact EIP-55 checksum string.
        assert_eq!(eip55(MAINNET_HTLC_POSEIDON_V2), MAINNET_HTLC_POSEIDON_V2_STR);
        assert_eq!(MAINNET_HTLC_POSEIDON_V2_STR, "0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70");
        assert_eq!(eip55(MAINNET_HTLC_POSEIDON_ERC20), MAINNET_HTLC_POSEIDON_ERC20_STR);
        assert_eq!(MAINNET_HTLC_POSEIDON_ERC20_STR, "0x921f6A054D99cAf681D74Ca1508476B914F98507");
        assert_eq!(eip55(SEPOLIA_HTLC_POSEIDON_V2), SEPOLIA_HTLC_POSEIDON_V2_STR);
        assert_eq!(SEPOLIA_HTLC_POSEIDON_V2_STR, "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF");
        assert_eq!(eip55(SEPOLIA_HTLC_POSEIDON_ERC20), SEPOLIA_HTLC_POSEIDON_ERC20_STR);
        assert_eq!(SEPOLIA_HTLC_POSEIDON_ERC20_STR, "0xDD5e29c87DA2465e0Ecf7cc7805a6fBFBf608B33");
        assert_eq!(eip55(MULTI_EVM_HTLC_POSEIDON_V2), MULTI_EVM_HTLC_POSEIDON_V2_STR);
        assert_eq!(MULTI_EVM_HTLC_POSEIDON_V2_STR, "0xa37960E5Fc51A90CA397c5221BFB7422EBC77733");
        assert_eq!(eip55(MULTI_EVM_HTLC_POSEIDON_ERC20_V2), MULTI_EVM_HTLC_POSEIDON_ERC20_V2_STR);
        assert_eq!(MULTI_EVM_HTLC_POSEIDON_ERC20_V2_STR, "0x7a39A989e423a34Fe9f000dbad90A66Da6A7afE8");

        // Ethereum L1 & Sepolia remain unchanged.
        assert_eq!(pinned_htlc_address(ProfileName::Production, EthAsset::Eth), Some(MAINNET_HTLC_POSEIDON_V2));
        assert_eq!(pinned_htlc_address_str(ProfileName::Production, EthAsset::Eth), Some("0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70"));
        assert_eq!(pinned_htlc_address(ProfileName::Production, EthAsset::Usdt), Some(MAINNET_HTLC_POSEIDON_ERC20));
        assert_eq!(pinned_htlc_address(ProfileName::Production, EthAsset::Usdc), Some(MAINNET_HTLC_POSEIDON_ERC20));
        assert_eq!(pinned_htlc_address_str(ProfileName::Production, EthAsset::Usdc), Some("0x921f6A054D99cAf681D74Ca1508476B914F98507"));
        assert_eq!(pinned_htlc_address(ProfileName::Sepolia, EthAsset::Eth), Some(SEPOLIA_HTLC_POSEIDON_V2));
        assert_eq!(pinned_htlc_address_str(ProfileName::Sepolia, EthAsset::Eth), Some("0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF"));
        assert_eq!(pinned_htlc_address(ProfileName::Sepolia, EthAsset::Usdt), Some(SEPOLIA_HTLC_POSEIDON_ERC20));
        assert_eq!(pinned_htlc_address(ProfileName::Sepolia, EthAsset::Usdc), Some(SEPOLIA_HTLC_POSEIDON_ERC20));
        assert_eq!(pinned_htlc_address_str(ProfileName::Sepolia, EthAsset::Usdc), Some("0xDD5e29c87DA2465e0Ecf7cc7805a6fBFBf608B33"));

        // All 5 deployed multi-EVM mainnets pin exact EIP-55 native & ERC20V2 addresses.
        let five_mainnets: &[(ProfileName, EthAsset, &[EthAsset])] = &[
            (ProfileName::Base, EthAsset::Eth, &[EthAsset::Usdc]),
            (ProfileName::Optimism, EthAsset::Eth, &[EthAsset::Usdt, EthAsset::Usdc]),
            (ProfileName::Arbitrum, EthAsset::Eth, &[EthAsset::Usdt, EthAsset::Usdc]),
            (ProfileName::Polygon, EthAsset::Pol, &[EthAsset::Usdt, EthAsset::Usdc]),
            (ProfileName::Bsc, EthAsset::Bnb, &[EthAsset::Usdt, EthAsset::Usdc]),
        ];
        let attacker = [0xde; 20];
        for &(profile, native, erc20s) in five_mainnets {
            assert_eq!(pinned_htlc_address(profile, native), Some(MULTI_EVM_HTLC_POSEIDON_V2), "{profile} native");
            assert_eq!(
                pinned_htlc_address_str(profile, native),
                Some("0xa37960E5Fc51A90CA397c5221BFB7422EBC77733"),
                "{profile} native EIP-55"
            );
            assert_eq!(check_pinned_htlc_address(profile, native, MULTI_EVM_HTLC_POSEIDON_V2), Ok(()));
            // Any override or cross-contract/cross-chain address on mainnet MUST be refused!
            assert!(check_pinned_htlc_address(profile, native, attacker).is_err(), "{profile} native override");
            assert!(check_pinned_htlc_address(profile, native, MAINNET_HTLC_POSEIDON_V2).is_err(), "{profile} L1 native refused");
            assert!(check_pinned_htlc_address(profile, native, MULTI_EVM_HTLC_POSEIDON_ERC20_V2).is_err(), "{profile} erc20 contract refused for native");
            assert!(check_pinned_htlc_address(profile, native, [0u8; 20]).is_err(), "{profile} zero refused");

            for &tok in erc20s {
                assert_eq!(pinned_htlc_address(profile, tok), Some(MULTI_EVM_HTLC_POSEIDON_ERC20_V2), "{profile} {tok}");
                assert_eq!(
                    pinned_htlc_address_str(profile, tok),
                    Some("0x7a39A989e423a34Fe9f000dbad90A66Da6A7afE8"),
                    "{profile} {tok} EIP-55"
                );
                assert_eq!(check_pinned_htlc_address(profile, tok, MULTI_EVM_HTLC_POSEIDON_ERC20_V2), Ok(()));
                assert!(check_pinned_htlc_address(profile, tok, attacker).is_err(), "{profile} {tok} override");
                assert!(check_pinned_htlc_address(profile, tok, MAINNET_HTLC_POSEIDON_ERC20).is_err(), "{profile} L1 erc20 refused");
                assert!(check_pinned_htlc_address(profile, tok, MULTI_EVM_HTLC_POSEIDON_V2).is_err(), "{profile} native contract refused for {tok}");
                assert!(check_pinned_htlc_address(profile, tok, [0u8; 20]).is_err(), "{profile} {tok} zero refused");
            }
        }
        // Unallowlisted Base USDT remains None and refused.
        assert_eq!(pinned_htlc_address(ProfileName::Base, EthAsset::Usdt), None);
        assert_eq!(pinned_htlc_address_str(ProfileName::Base, EthAsset::Usdt), None);
        assert!(check_pinned_htlc_address(ProfileName::Base, EthAsset::Usdt, MULTI_EVM_HTLC_POSEIDON_ERC20_V2).is_err());

        // Ethereum L1 also refuses overrides & multi-EVM addresses.
        assert_eq!(check_pinned_htlc_address(ProfileName::Production, EthAsset::Eth, MAINNET_HTLC_POSEIDON_V2), Ok(()));
        assert_eq!(check_pinned_htlc_address(ProfileName::Production, EthAsset::Usdc, MAINNET_HTLC_POSEIDON_ERC20), Ok(()));
        assert!(check_pinned_htlc_address(ProfileName::Production, EthAsset::Eth, MULTI_EVM_HTLC_POSEIDON_V2).is_err());
        assert!(check_pinned_htlc_address(ProfileName::Production, EthAsset::Usdc, MULTI_EVM_HTLC_POSEIDON_ERC20_V2).is_err());
        assert!(check_pinned_htlc_address(ProfileName::Production, EthAsset::Eth, attacker).is_err());

        // Non-Sepolia testnets and rehearsal keep None pins and allow non-zero custom contracts.
        for p in [
            ProfileName::Rehearsal,
            ProfileName::BaseSepolia,
            ProfileName::OptimismSepolia,
            ProfileName::ArbitrumSepolia,
            ProfileName::PolygonAmoy,
            ProfileName::BscTestnet,
        ] {
            let nat = p.native_asset();
            assert_eq!(pinned_htlc_address(p, nat), None, "{p} native must stay unpinned");
            assert_eq!(pinned_htlc_address_str(p, nat), None, "{p} native str must stay unpinned");
            assert_eq!(pinned_htlc_address(p, EthAsset::Usdc), None, "{p} usdc must stay unpinned");
            assert_eq!(check_pinned_htlc_address(p, nat, attacker), Ok(()));
            assert!(check_pinned_htlc_address(p, nat, [0u8; 20]).is_err());
        }
    }

    #[test]
    fn profile_names_round_trip() {
        assert_eq!("rehearsal".parse::<ProfileName>(), Ok(ProfileName::Rehearsal));
        assert_eq!("production".parse::<ProfileName>(), Ok(ProfileName::Production));
        assert!("Production".parse::<ProfileName>().is_err());
        assert_eq!(serde_json::to_string(&ProfileName::Rehearsal).unwrap(), "\"rehearsal\"");
        assert_eq!(serde_json::from_str::<ProfileName>("\"production\"").unwrap(), ProfileName::Production);
        assert!(serde_json::from_str::<ProfileName>("\"mainnet-v1\"").is_err());
    }
}
