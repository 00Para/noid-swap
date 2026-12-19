//! Dual-node Bitcoin watcher: JSON fixtures, Bitcoin Core JSON-RPC (`JsonRpc`), and Esplora REST (`http://` / `https://`).
//!
//! Security properties:
//! - Genesis hash is verified against the pinned network constant on BOTH primary and second nodes.
//! - Fork detection: equal tips must share `tip_hash`; skewed tips (`|tip1 - tip2| <= max_tip_skew`)
//!   require matching `block_hash_at_common` at `min(tip1, tip2)` (fail-closed if missing or mismatched).
//! - Confirmations are taken conservatively as `min(c1, c2)`.
//! - `verified_revealed_secret` checks BOTH primary and second nodes and re-verifies `SHA-256(secret) == hashlock`,
//!   so no censoring or lying explorer can hide Alice's revealed preimage or inject a fake one.
//! - Zero IEEE-754 floating-point math: BTC amounts and fee rates are parsed with exact integer arithmetic.
//! - Esplora HTTP/curl responses are strictly bounded to 4 MiB, with URL path/query/credential redaction in errors.

use std::io::{ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::btc_params::{BtcGates, BtcProfileName};
use crate::btckey;
use crate::engine::MAX_OBSERVATION_AGE_S;
use crate::secret::sha256;
use crate::watch::exec::default_program;
use crate::watch::http::{is_loopback_http, HttpUrl};
use crate::watch::{hexbytes, JsonRpc, RpcError};

/// Bounded response size cap for Esplora REST endpoints and BTC fixtures (4 MiB).
pub const MAX_ESPLORA_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_HTTP_HEADER_BYTES: usize = 64 * 1024;
const MAX_BTC_SATS: u64 = 2_100_000_000_000_000;
/// Maximum number of blocks scanned on Bitcoin Core RPC to locate a confirmed spend when `gettxout` returns null.
const MAX_CORE_SPEND_SCAN_BLOCKS: u64 = 1_000;
/// Maximum number of recent confirmed blocks scanned newest-first when an unpinned/RBF'd
/// Bitcoin HTLC outpoint is absent from `scantxoutset` (e.g., already spent by Alice's claim).
const MAX_CORE_UNPINNED_SCAN_BLOCKS: u64 = 12;
/// Maximum number of mempool txids inspected during unpinned Core RPC fallback discovery.
const MAX_CORE_UNPINNED_MEMPOOL_TXS: usize = 256;

// ---------------------------------------------------------------- observation types

/// Observed state of the swap's P2WSH HTLC outpoint on one Bitcoin node/explorer.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum BtcLockStatus {
    Missing,
    Unconfirmed {
        #[serde(with = "hexbytes")]
        txid: [u8; 32],
        vout: u32,
        sats: u64,
    },
    Confirmed {
        #[serde(with = "hexbytes")]
        txid: [u8; 32],
        vout: u32,
        sats: u64,
        confirmations: u64,
        block_height: u64,
    },
    Claimed {
        #[serde(with = "hexbytes")]
        txid: [u8; 32],
        confirmed: bool,
        #[serde(with = "hexbytes")]
        revealed_secret: [u8; 32],
        preimage_valid: bool,
    },
    Refunded {
        #[serde(with = "hexbytes")]
        txid: [u8; 32],
        confirmed: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        confirmations: Option<u64>,
    },
}

/// One Bitcoin node/explorer snapshot.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BtcNodeSnapshot {
    pub genesis_hash: String,
    pub tip_height: u64,
    pub tip_hash: String,
    pub tip_time: u64,
    pub observed_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_hash_at_common: Option<(u64, String)>,
    pub lock: BtcLockStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fee_rate_sat_vb: Option<u64>,
}

/// Combined single- or dual-node Bitcoin observation fed into `btc_engine::decide`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BtcObservation {
    pub primary: BtcNodeSnapshot,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub second: Option<BtcNodeSnapshot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub second_error: Option<String>,
    #[serde(default)]
    pub single_node_ok: bool,
}

fn norm_hash64(s: &str) -> Option<String> {
    let t = s.trim().strip_prefix("0x").or_else(|| s.trim().strip_prefix("0X")).unwrap_or(s.trim());
    if t.len() == 64 && t.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(t.to_ascii_lowercase())
    } else {
        None
    }
}

impl BtcNodeSnapshot {
    fn hash_at_height(&self, height: u64) -> Option<String> {
        if self.tip_height == height {
            return norm_hash64(&self.tip_hash);
        }
        if let Some((h, ref hash)) = self.block_hash_at_common {
            if h == height {
                return norm_hash64(hash);
            }
        }
        None
    }
}

impl BtcObservation {
    /// Strict dual-node corroboration, genesis pinning, tip skew, fork detection, and lock consistency.
    /// Returns an empty vector if and only if the observation passes every fail-closed dual-node check.
    pub fn dual_node_issues(&self, gates: &BtcGates) -> Vec<String> {
        let mut issues = Vec::new();
        let want_genesis = gates.network.genesis_hash();

        // 1. Primary genesis hash
        match norm_hash64(&self.primary.genesis_hash) {
            Some(g) if g == want_genesis => {}
            Some(g) => issues.push(format!(
                "primary BTC node genesis hash {g} does not match pinned {} genesis {want_genesis}",
                gates.network
            )),
            None => issues.push("primary BTC node reported malformed genesis hash".into()),
        }
        if norm_hash64(&self.primary.tip_hash).is_none() {
            issues.push("primary BTC node reported malformed tip_hash".into());
        }

        // 2. Second-node error / presence
        if let Some(err) = &self.second_error {
            issues.push(format!("second BTC node unreachable: {err}"));
        }
        let Some(sec) = &self.second else {
            if gates.requires_second_node {
                if gates.name == BtcProfileName::BtcMainnet {
                    issues.push(
                        "btc-mainnet requires a second independent BTC node (--single-node-ok is forbidden on mainnet)"
                            .into(),
                    );
                } else if !self.single_node_ok {
                    issues.push(format!(
                        "{} requires a second independent BTC node (or --single-node-ok on non-mainnet)",
                        gates.name
                    ));
                }
            }
            return issues;
        };

        // 3. Second genesis hash
        match norm_hash64(&sec.genesis_hash) {
            Some(g) if g == want_genesis => {}
            Some(g) => issues.push(format!(
                "second BTC node genesis hash {g} does not match pinned {} genesis {want_genesis}",
                gates.network
            )),
            None => issues.push("second BTC node reported malformed genesis hash".into()),
        }
        if norm_hash64(&sec.tip_hash).is_none() {
            issues.push("second BTC node reported malformed tip_hash".into());
        }

        // 4. Tip height skew
        let skew = self.primary.tip_height.abs_diff(sec.tip_height);
        if skew > gates.max_tip_skew {
            issues.push(format!(
                "BTC tip height skew {skew} exceeds limit {} (primary {}, second {})",
                gates.max_tip_skew, self.primary.tip_height, sec.tip_height
            ));
        } else if self.primary.tip_height == sec.tip_height {
            // 5a. Equal heights: tip_hash must match!
            let h1 = norm_hash64(&self.primary.tip_hash);
            let h2 = norm_hash64(&sec.tip_hash);
            if h1.is_some() && h2.is_some() && h1 != h2 {
                issues.push(format!(
                    "BTC fork detected at height {}: primary tip_hash {} != second tip_hash {}",
                    self.primary.tip_height,
                    h1.unwrap_or_default(),
                    h2.unwrap_or_default()
                ));
            }
        } else {
            // 5b. Skewed heights within limit: MUST prove common ancestor hash at min(tip1, tip2) (fail-closed!).
            let common = self.primary.tip_height.min(sec.tip_height);
            match (self.primary.hash_at_height(common), sec.hash_at_height(common)) {
                (Some(h1), Some(h2)) if h1 == h2 => {}
                (Some(h1), Some(h2)) => issues.push(format!(
                    "BTC fork detected at common height {common}: primary hash {h1} != second hash {h2}"
                )),
                (None, _) => issues.push(format!(
                    "BTC fork check incomplete: primary node missing block_hash_at_common for height {common}"
                )),
                (_, None) => issues.push(format!(
                    "BTC fork check incomplete: second node missing block_hash_at_common for height {common}"
                )),
            }
        }

        // 6. Lock status corroboration across primary and second
        match (&self.primary.lock, &sec.lock) {
            (BtcLockStatus::Missing, BtcLockStatus::Missing) => {}
            (
                BtcLockStatus::Unconfirmed { txid: t1, vout: v1, sats: s1 },
                BtcLockStatus::Unconfirmed { txid: t2, vout: v2, sats: s2 },
            ) => {
                if t1 != t2 || v1 != v2 || s1 != s2 {
                    issues.push(
                        "BTC nodes disagree on unconfirmed funding outpoint or satoshi amount".into(),
                    );
                }
            }
            (
                BtcLockStatus::Confirmed {
                    txid: t1,
                    vout: v1,
                    sats: s1,
                    block_height: bh1,
                    ..
                },
                BtcLockStatus::Confirmed {
                    txid: t2,
                    vout: v2,
                    sats: s2,
                    block_height: bh2,
                    ..
                },
            ) => {
                if t1 != t2 || v1 != v2 || s1 != s2 || bh1 != bh2 {
                    issues.push(
                        "BTC nodes disagree on confirmed funding outpoint, amount, or block height"
                            .into(),
                    );
                }
            }
            (
                BtcLockStatus::Claimed { txid: t1, confirmed: c1, .. },
                BtcLockStatus::Claimed { txid: t2, confirmed: c2, .. },
            ) => {
                if t1 != t2 || c1 != c2 {
                    issues.push("BTC nodes disagree on claim txid or confirmation state".into());
                }
            }
            (
                BtcLockStatus::Refunded { txid: t1, confirmed: c1, .. },
                BtcLockStatus::Refunded { txid: t2, confirmed: c2, .. },
            ) => {
                if t1 != t2 || c1 != c2 {
                    issues.push("BTC nodes disagree on refund txid or confirmation state".into());
                }
            }
            _ => {
                issues.push(
                    "primary and second BTC nodes disagree on HTLC lock status".into(),
                );
            }
        }

        issues
    }

    /// Check BTC tip header freshness (`now - tip_time <= max_tip_age_s`) and poll freshness
    /// (`|observed_at - now| <= MAX_OBSERVATION_AGE_S`) on primary and second nodes.
    pub fn tip_freshness_issues(&self, gates: &BtcGates, now_unix: u64) -> Vec<String> {
        let mut issues = Vec::new();
        let mut check_one = |label: &str, snap: &BtcNodeSnapshot| {
            if snap.observed_at == 0 {
                issues.push(format!("{label}: observed_at unknown"));
            } else if snap.observed_at.abs_diff(now_unix) > MAX_OBSERVATION_AGE_S {
                issues.push(format!(
                    "{label}: observation stale (observed_at {}, now {}, limit {MAX_OBSERVATION_AGE_S} s)",
                    snap.observed_at, now_unix
                ));
            }
            if snap.tip_time == 0 {
                issues.push(format!("{label}: tip_time unknown"));
            } else {
                let age = now_unix.saturating_sub(snap.tip_time);
                if age > gates.max_tip_age_s {
                    issues.push(format!(
                        "{label}: BTC tip header stale (age {age} s > limit {} s)",
                        gates.max_tip_age_s
                    ));
                }
            }
        };
        check_one("primary BTC node", &self.primary);
        if let Some(sec) = &self.second {
            check_one("second BTC node", sec);
        }
        issues
    }

    /// Conservative confirmation count: `min(c1, c2)` when both nodes agree on the confirmed outpoint;
    /// `Some(c1)` for single-node; `None` if not confirmed on all configured nodes.
    pub fn conservative_confirmations(&self) -> Option<u64> {
        let BtcLockStatus::Confirmed {
            txid: t1,
            vout: v1,
            sats: s1,
            confirmations: c1,
            block_height: bh1,
        } = self.primary.lock
        else {
            return None;
        };
        match &self.second {
            None => Some(c1),
            Some(sec) => match sec.lock {
                BtcLockStatus::Confirmed {
                    txid: t2,
                    vout: v2,
                    sats: s2,
                    confirmations: c2,
                    block_height: bh2,
                } if t1 == t2 && v1 == v2 && s1 == s2 && bh1 == bh2 => Some(c1.min(c2)),
                _ => None,
            },
        }
    }

    /// Conservative minimum tip height across nodes (used to gate Bob's CLTV refund maturity).
    pub fn conservative_tip_height(&self) -> u64 {
        match &self.second {
            Some(sec) => self.primary.tip_height.min(sec.tip_height),
            None => self.primary.tip_height,
        }
    }

    /// Conservative maximum tip height across nodes (used to gate Alice's `T_b - cutoff` reveal safety).
    pub fn max_tip_height(&self) -> u64 {
        match &self.second {
            Some(sec) => self.primary.tip_height.max(sec.tip_height),
            None => self.primary.tip_height,
        }
    }

    /// Either-node verified preimage extraction: checks BOTH `primary` and `second` for a `Claimed`
    /// status whose `revealed_secret` independently hashes via `SHA-256` to `hashlock`.
    /// Never trusts `preimage_valid` blindly and never lets a censoring node hide a revealed secret.
    pub fn verified_revealed_secret(&self, hashlock: &[u8; 32]) -> Option<[u8; 32]> {
        for snap in std::iter::once(&self.primary).chain(self.second.iter()) {
            if let BtcLockStatus::Claimed { revealed_secret, .. } = snap.lock {
                if sha256(&revealed_secret) == *hashlock {
                    return Some(revealed_secret);
                }
            }
        }
        None
    }

    /// True when the lock is confirmed claimed with a SHA-256-verified preimage (on both nodes if dual).
    pub fn is_confirmed_claimed(&self, hashlock: &[u8; 32]) -> bool {
        let check = |snap: &BtcNodeSnapshot| match snap.lock {
            BtcLockStatus::Claimed {
                confirmed: true,
                revealed_secret,
                ..
            } => sha256(&revealed_secret) == *hashlock,
            _ => false,
        };
        if !check(&self.primary) {
            return false;
        }
        match &self.second {
            Some(sec) => check(sec),
            None => true,
        }
    }

    /// True when the lock is confirmed refunded (on both nodes if dual).
    pub fn is_confirmed_refunded(&self) -> bool {
        let check = |snap: &BtcNodeSnapshot| {
            matches!(snap.lock, BtcLockStatus::Refunded { confirmed: true, .. })
        };
        if !check(&self.primary) {
            return false;
        }
        match &self.second {
            Some(sec) => check(sec),
            None => true,
        }
    }

    /// Conservative minimum confirmation count for a confirmed refund across nodes (`02:L1`).
    /// Legacy fixtures with `confirmed: true, confirmations: None` are treated as 1 confirmation.
    pub fn conservative_refund_confirmations(&self) -> Option<u64> {
        let (t1, c1) = match self.primary.lock {
            BtcLockStatus::Refunded {
                txid,
                confirmed: true,
                confirmations,
            } => (txid, confirmations.unwrap_or(1)),
            _ => return None,
        };
        match &self.second {
            None => Some(c1),
            Some(sec) => match sec.lock {
                BtcLockStatus::Refunded {
                    txid: t2,
                    confirmed: true,
                    confirmations: c2,
                } if t1 == t2 => Some(c1.min(c2.unwrap_or(1))),
                _ => None,
            },
        }
    }

    /// True only once the refund has at least `min_confirmations` on all configured nodes (`02:L1`).
    pub fn is_refund_final(&self, min_confirmations: u64) -> bool {
        let need = min_confirmations.max(1);
        self.conservative_refund_confirmations()
            .is_some_and(|c| c >= need)
    }
}

// ---------------------------------------------------------------- fixture loader

/// JSON fixture loader for `BtcNodeSnapshot` (offline testing and fixture replay).
pub struct BtcFixture;

impl BtcFixture {
    pub fn load(path: &Path) -> Result<BtcNodeSnapshot, RpcError> {
        let meta = std::fs::symlink_metadata(path)
            .map_err(|e| RpcError::Fixture(format!("cannot stat {}: {e}", path.display())))?;
        if meta.file_type().is_symlink() {
            return Err(RpcError::Fixture(format!(
                "{}: refusing symlink",
                path.display()
            )));
        }
        if meta.len() > MAX_ESPLORA_BODY_BYTES as u64 {
            return Err(RpcError::Fixture(format!(
                "{}: fixture exceeds {MAX_ESPLORA_BODY_BYTES} bytes",
                path.display()
            )));
        }
        let text = std::fs::read_to_string(path)
            .map_err(|e| RpcError::Fixture(format!("cannot read {}: {e}", path.display())))?;
        Self::from_json(&path.display().to_string(), &text)
    }

    pub fn from_json(name: &str, text: &str) -> Result<BtcNodeSnapshot, RpcError> {
        let snap: BtcNodeSnapshot = serde_json::from_str(text)
            .map_err(|e| RpcError::Fixture(format!("{name}: invalid BTC fixture JSON: {e}")))?;
        if norm_hash64(&snap.genesis_hash).is_none() {
            return Err(RpcError::Fixture(format!(
                "{name}: invalid genesis_hash {:?}",
                snap.genesis_hash
            )));
        }
        if norm_hash64(&snap.tip_hash).is_none() {
            return Err(RpcError::Fixture(format!(
                "{name}: invalid tip_hash {:?}",
                snap.tip_hash
            )));
        }
        Ok(snap)
    }
}

// ---------------------------------------------------------------- exact integer parsing & witness classification

/// Exact integer parser turning a Bitcoin Core BTC decimal JSON number/string (e.g. `0.001`, `1e-5`, `0.00050000`)
/// into satoshis without IEEE-754 floating-point math.
pub fn btc_decimal_to_sats(text: &str) -> Result<u64, RpcError> {
    let s = text.trim();
    if s.is_empty() || s.starts_with('-') {
        return Err(RpcError::Decode(format!("negative or empty BTC amount {s:?}")));
    }
    let s = s.strip_prefix('+').unwrap_or(s);
    let (mantissa, exp10): (&str, i32) = match s.find(['e', 'E']) {
        Some(idx) => {
            let e = s[idx + 1..]
                .parse::<i32>()
                .map_err(|_| RpcError::Decode(format!("invalid exponent in BTC amount {s:?}")))?;
            (&s[..idx], e)
        }
        None => (s, 0),
    };
    let (int_part, frac_part) = match mantissa.split_once('.') {
        Some((i, f)) => (i, f),
        None => (mantissa, ""),
    };
    if int_part.is_empty() && frac_part.is_empty() {
        return Err(RpcError::Decode(format!("malformed BTC amount {s:?}")));
    }
    if !int_part.bytes().all(|b| b.is_ascii_digit())
        || !frac_part.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(RpcError::Decode(format!("non-digit in BTC amount {s:?}")));
    }
    let mut digits = String::with_capacity(int_part.len() + frac_part.len());
    digits.push_str(int_part);
    digits.push_str(frac_part);
    let total_shift = 8i32
        .checked_add(exp10)
        .and_then(|v| v.checked_sub(i32::try_from(frac_part.len()).ok()?))
        .ok_or_else(|| RpcError::Decode(format!("exponent overflow in BTC amount {s:?}")))?;

    // Trim leading zeros before scaling.
    let trimmed = digits.trim_start_matches('0');
    if trimmed.is_empty() {
        return Ok(0);
    }

    let sats: u128 = if total_shift >= 0 {
        let base = trimmed
            .parse::<u128>()
            .map_err(|_| RpcError::Decode(format!("BTC amount overflow {s:?}")))?;
        let pow = 10u128
            .checked_pow(total_shift as u32)
            .ok_or_else(|| RpcError::Decode(format!("BTC amount overflow {s:?}")))?;
        base.checked_mul(pow)
            .ok_or_else(|| RpcError::Decode(format!("BTC amount overflow {s:?}")))?
    } else {
        let drop = (-total_shift) as usize;
        if drop > trimmed.len() {
            // Non-zero fractional satoshi
            return Err(RpcError::Decode(format!("sub-satoshi BTC amount {s:?}")));
        }
        let (keep, discarded) = trimmed.split_at(trimmed.len() - drop);
        if discarded.bytes().any(|b| b != b'0') {
            return Err(RpcError::Decode(format!("sub-satoshi BTC amount {s:?}")));
        }
        if keep.is_empty() {
            0
        } else {
            keep.parse::<u128>()
                .map_err(|_| RpcError::Decode(format!("BTC amount overflow {s:?}")))?
        }
    };
    let sats = u64::try_from(sats)
        .ok()
        .filter(|&v| v <= MAX_BTC_SATS)
        .ok_or_else(|| RpcError::Decode(format!("BTC amount exceeds 21M BTC: {s:?}")))?;
    Ok(sats)
}

/// Exact integer parser rounding a JSON decimal fee rate (`sat/vB` or BTC/kvB * 100_000) UP to integer `sat/vB`.
pub fn parse_fee_rate_ceil(text: &str, scale_pow10: i32) -> Option<u64> {
    let s = text.trim();
    if s.is_empty() || s.starts_with('-') {
        return None;
    }
    let (mantissa, exp10): (&str, i32) = match s.find(['e', 'E']) {
        Some(idx) => (&s[..idx], s[idx + 1..].parse::<i32>().ok()?),
        None => (s, 0),
    };
    let (int_part, frac_part) = match mantissa.split_once('.') {
        Some((i, f)) => (i, f),
        None => (mantissa, ""),
    };
    if !int_part.bytes().all(|b| b.is_ascii_digit())
        || !frac_part.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let digits_raw = format!("{int_part}{frac_part}");
    let digits = digits_raw.trim_start_matches('0');
    if digits.is_empty() {
        return None;
    }
    let shift = scale_pow10
        .checked_add(exp10)?
        .checked_sub(i32::try_from(frac_part.len()).ok()?)?;
    if shift >= 0 {
        let base = digits.parse::<u128>().ok()?;
        let pow = 10u128.checked_pow(shift as u32)?;
        u64::try_from(base.checked_mul(pow)?).ok()
    } else {
        let drop = (-shift) as usize;
        if drop >= digits.len() {
            return Some(1); // non-zero positive < 1 rounds up to 1
        }
        let (keep, rem) = digits.split_at(digits.len() - drop);
        let mut val = keep.parse::<u128>().ok()?;
        if rem.bytes().any(|b| b != b'0') {
            val = val.checked_add(1)?;
        }
        u64::try_from(val).ok()
    }
}

/// Consensus `CastToBool` for SegWit v0 `OP_IF` (matching `btc/src/verify.js::isConsensusTruthy`).
fn is_consensus_truthy(item: &[u8]) -> bool {
    for (i, &b) in item.iter().enumerate() {
        if b != 0 {
            if i == item.len() - 1 && b == 0x80 {
                return false; // negative zero
            }
            return true;
        }
    }
    false
}

/// Classification of a spending input's witness stack against our P2WSH HTLC redeem script.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WitnessSpendKind {
    Claim {
        revealed_secret: [u8; 32],
        preimage_valid: bool,
    },
    Refund,
    Other,
}

/// Inspect a witness stack (decoded raw items) of a tx spending our P2WSH HTLC outpoint.
pub fn classify_htlc_witness(
    witness: &[Vec<u8>],
    redeem_script: &[u8],
    hashlock: &[u8; 32],
) -> WitnessSpendKind {
    if witness.len() == 4 && witness[3].as_slice() == redeem_script && is_consensus_truthy(&witness[2]) {
        if witness[1].len() == 32 {
            let mut secret = [0u8; 32];
            secret.copy_from_slice(&witness[1]);
            let valid = sha256(&secret) == *hashlock;
            return WitnessSpendKind::Claim {
                revealed_secret: secret,
                preimage_valid: valid,
            };
        }
    }
    if witness.len() == 3 && witness[2].as_slice() == redeem_script && witness[1].is_empty() {
        return WitnessSpendKind::Refund;
    }
    WitnessSpendKind::Other
}

fn parse_witness_hex_array(arr: &[Value]) -> Option<Vec<Vec<u8>>> {
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let s = item.as_str()?;
        let bytes = hex::decode(s.trim()).ok()?;
        out.push(bytes);
    }
    Some(out)
}

fn parse_txid32(s: &str) -> Result<[u8; 32], RpcError> {
    let h = norm_hash64(s).ok_or_else(|| RpcError::Decode(format!("invalid 32-byte txid {s:?}")))?;
    let mut out = [0u8; 32];
    hex::decode_to_slice(&h, &mut out).map_err(|e| RpcError::Decode(format!("txid hex: {e}")))?;
    Ok(out)
}

// ---------------------------------------------------------------- minimal raw Bitcoin SegWit tx parser

/// One decoded input from a raw Bitcoin transaction.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RawBtcVin {
    /// Display-order 32-byte prevout txid (reversed from wire little-endian).
    pub prev_txid: [u8; 32],
    pub prev_vout: u32,
    pub script_sig: Vec<u8>,
    pub sequence: u32,
    pub witness: Vec<Vec<u8>>,
}

/// One decoded output from a raw Bitcoin transaction.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RawBtcVout {
    pub value: u64,
    pub script_pubkey: Vec<u8>,
}

/// Decoded raw Bitcoin transaction with independently computed display-order `txid` (`dsha256` of non-witness bytes).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RawBtcTx {
    pub txid: [u8; 32],
    pub version: i32,
    pub is_segwit: bool,
    pub vin: Vec<RawBtcVin>,
    pub vout: Vec<RawBtcVout>,
    pub locktime: u32,
}

fn read_bytes<'a>(buf: &'a [u8], pos: &mut usize, n: usize) -> Result<&'a [u8], RpcError> {
    let end = pos
        .checked_add(n)
        .filter(|&e| e <= buf.len())
        .ok_or_else(|| RpcError::Decode("truncated raw Bitcoin transaction".into()))?;
    let slice = &buf[*pos..end];
    *pos = end;
    Ok(slice)
}

fn read_u32_le(buf: &[u8], pos: &mut usize) -> Result<u32, RpcError> {
    let b = read_bytes(buf, pos, 4)?;
    Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
}

fn read_u64_le(buf: &[u8], pos: &mut usize) -> Result<u64, RpcError> {
    let b = read_bytes(buf, pos, 8)?;
    Ok(u64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]))
}

fn read_compact_size(buf: &[u8], pos: &mut usize) -> Result<usize, RpcError> {
    let first = read_bytes(buf, pos, 1)?[0];
    let v: u64 = match first {
        0x00..=0xfc => u64::from(first),
        0xfd => {
            let b = read_bytes(buf, pos, 2)?;
            let n = u64::from(u16::from_le_bytes([b[0], b[1]]));
            if n < 0xfd {
                return Err(RpcError::Decode("non-minimal CompactSize in raw tx".into()));
            }
            n
        }
        0xfe => {
            let n = u64::from(read_u32_le(buf, pos)?);
            if n <= 0xffff {
                return Err(RpcError::Decode("non-minimal CompactSize in raw tx".into()));
            }
            n
        }
        0xff => {
            let n = read_u64_le(buf, pos)?;
            if n <= 0xffff_ffff {
                return Err(RpcError::Decode("non-minimal CompactSize in raw tx".into()));
            }
            n
        }
    };
    usize::try_from(v).map_err(|_| RpcError::Decode("CompactSize exceeds usize".into()))
}

/// Strictly parse a raw Bitcoin transaction (legacy or BIP-144 SegWit) and independently compute its display-order `txid`.
pub fn parse_raw_btc_tx(bytes: &[u8]) -> Result<RawBtcTx, RpcError> {
    if bytes.len() < 10 || bytes.len() > MAX_ESPLORA_BODY_BYTES {
        return Err(RpcError::Decode("raw Bitcoin tx length out of range".into()));
    }
    let mut pos = 0usize;
    let version = read_u32_le(bytes, &mut pos)? as i32;

    let is_segwit = if pos + 2 <= bytes.len() && bytes[pos] == 0x00 {
        if bytes[pos + 1] != 0x01 {
            return Err(RpcError::Decode("invalid SegWit flag in raw Bitcoin tx".into()));
        }
        pos += 2;
        true
    } else {
        false
    };

    let io_start = pos;
    let vin_count = read_compact_size(bytes, &mut pos)?;
    if vin_count == 0 || vin_count > 100_000 {
        return Err(RpcError::Decode(format!("invalid vin count {vin_count} in raw tx")));
    }
    let mut vin = Vec::with_capacity(vin_count.min(256));
    for _ in 0..vin_count {
        let prev_le = read_bytes(bytes, &mut pos, 32)?;
        let mut prev_txid = [0u8; 32];
        prev_txid.copy_from_slice(prev_le);
        prev_txid.reverse();
        let prev_vout = read_u32_le(bytes, &mut pos)?;
        let script_len = read_compact_size(bytes, &mut pos)?;
        if script_len > MAX_ESPLORA_BODY_BYTES {
            return Err(RpcError::Decode("scriptSig exceeds size cap".into()));
        }
        let script_sig = read_bytes(bytes, &mut pos, script_len)?.to_vec();
        let sequence = read_u32_le(bytes, &mut pos)?;
        vin.push(RawBtcVin {
            prev_txid,
            prev_vout,
            script_sig,
            sequence,
            witness: Vec::new(),
        });
    }

    let vout_count = read_compact_size(bytes, &mut pos)?;
    if vout_count == 0 || vout_count > 100_000 {
        return Err(RpcError::Decode(format!("invalid vout count {vout_count} in raw tx")));
    }
    let mut vout = Vec::with_capacity(vout_count.min(256));
    for _ in 0..vout_count {
        let value = read_u64_le(bytes, &mut pos)?;
        if value > MAX_BTC_SATS {
            return Err(RpcError::Decode("raw tx output value exceeds 21M BTC".into()));
        }
        let spk_len = read_compact_size(bytes, &mut pos)?;
        if spk_len > MAX_ESPLORA_BODY_BYTES {
            return Err(RpcError::Decode("scriptPubKey exceeds size cap".into()));
        }
        let script_pubkey = read_bytes(bytes, &mut pos, spk_len)?.to_vec();
        vout.push(RawBtcVout {
            value,
            script_pubkey,
        });
    }
    let io_end = pos;

    if is_segwit {
        let mut any_non_empty = false;
        for input in &mut vin {
            let item_count = read_compact_size(bytes, &mut pos)?;
            if item_count > 10_000 {
                return Err(RpcError::Decode("excessive witness stack items".into()));
            }
            if item_count > 0 {
                any_non_empty = true;
            }
            let mut stack = Vec::with_capacity(item_count.min(16));
            for _ in 0..item_count {
                let item_len = read_compact_size(bytes, &mut pos)?;
                if item_len > MAX_ESPLORA_BODY_BYTES {
                    return Err(RpcError::Decode("witness item exceeds size cap".into()));
                }
                stack.push(read_bytes(bytes, &mut pos, item_len)?.to_vec());
            }
            input.witness = stack;
        }
        if !any_non_empty {
            return Err(RpcError::Decode("SegWit marker set with empty witness stacks".into()));
        }
    }

    let locktime_start = pos;
    let locktime = read_u32_le(bytes, &mut pos)?;
    if pos != bytes.len() {
        return Err(RpcError::Decode("trailing bytes in raw Bitcoin tx".into()));
    }

    let mut stripped = Vec::with_capacity(4 + (io_end - io_start) + 4);
    stripped.extend_from_slice(&bytes[0..4]);
    stripped.extend_from_slice(&bytes[io_start..io_end]);
    stripped.extend_from_slice(&bytes[locktime_start..locktime_start + 4]);
    let mut txid = sha256(&sha256(&stripped));
    txid.reverse();

    Ok(RawBtcTx {
        txid,
        version,
        is_segwit,
        vin,
        vout,
        locktime,
    })
}

// ---------------------------------------------------------------- watch query

/// What the Bitcoin watcher looks for on a node/explorer.
#[derive(Clone, Debug)]
pub struct BtcWatchQuery {
    pub p2wsh_address: String,
    pub redeem_script: Vec<u8>,
    pub hashlock: [u8; 32],
    pub expected_sats: u64,
    pub funding_txid: Option<String>,
    pub funding_vout: Option<u32>,
    /// Optional known spending txid (for Bitcoin Core RPC when txindex is used to inspect a spend).
    pub spend_txid: Option<String>,
}

impl BtcWatchQuery {
    pub fn script_pubkey_hex(&self) -> String {
        hex::encode(btckey::p2wsh_script_pubkey(&self.redeem_script))
    }
}

// ---------------------------------------------------------------- live Bitcoin Core JSON-RPC poller

/// Poll a Bitcoin Core JSON-RPC node (via `watch::JsonRpc`) and produce a `BtcNodeSnapshot`.
pub fn poll_btc_core_rpc<R: JsonRpc + ?Sized>(
    rpc: &R,
    query: &BtcWatchQuery,
    now_unix: u64,
) -> Result<BtcNodeSnapshot, RpcError> {
    let genesis_hash = rpc
        .call("getblockhash", json!([0]))?
        .as_str()
        .and_then(norm_hash64)
        .ok_or_else(|| RpcError::Decode("getblockhash(0): expected 64-hex hash".into()))?;

    let info = rpc.call("getblockchaininfo", json!([]))?;
    let tip_height = info
        .get("blocks")
        .and_then(Value::as_u64)
        .ok_or_else(|| RpcError::Decode("getblockchaininfo: missing blocks".into()))?;
    let tip_hash = info
        .get("bestblockhash")
        .and_then(Value::as_str)
        .and_then(norm_hash64)
        .ok_or_else(|| RpcError::Decode("getblockchaininfo: missing bestblockhash".into()))?;

    let header = rpc.call("getblockheader", json!([tip_hash, true]))?;
    let tip_time = header
        .get("time")
        .and_then(Value::as_u64)
        .ok_or_else(|| RpcError::Decode("getblockheader: missing time".into()))?;

    let fee_rate_sat_vb = rpc
        .call("estimatesmartfee", json!([2]))
        .ok()
        .and_then(|v| v.get("feerate").cloned())
        .and_then(|n| parse_fee_rate_ceil(&n.to_string(), 5)); // BTC/kvB * 10^5 = sat/vB

    let want_spk = query.script_pubkey_hex();
    let lock = poll_lock_core_rpc(rpc, query, &want_spk, tip_height)?;

    Ok(BtcNodeSnapshot {
        genesis_hash,
        tip_height,
        tip_hash,
        tip_time,
        observed_at: now_unix,
        block_hash_at_common: None,
        lock,
        fee_rate_sat_vb,
    })
}

/// Fetch `getblockhash(height)` from a Bitcoin Core JSON-RPC node for dual-node fork checking.
pub fn fetch_common_hash_core_rpc<R: JsonRpc + ?Sized>(
    rpc: &R,
    height: u64,
) -> Result<String, RpcError> {
    rpc.call("getblockhash", json!([height]))?
        .as_str()
        .and_then(norm_hash64)
        .ok_or_else(|| RpcError::Decode(format!("getblockhash({height}): expected 64-hex hash")))
}

fn poll_lock_core_rpc<R: JsonRpc + ?Sized>(
    rpc: &R,
    query: &BtcWatchQuery,
    want_spk: &str,
    tip_height: u64,
) -> Result<BtcLockStatus, RpcError> {
    // 1. If a candidate spending txid is supplied, check it first for claim/refund witness.
    if let Some(spend_id) = &query.spend_txid {
        let spend_txid_hex = hex::encode(parse_txid32(spend_id)?);
        if let Ok(stx) = rpc.call("getrawtransaction", json!([spend_txid_hex, true])) {
            if let Some(status) = inspect_core_spend_tx(&stx, query, None) {
                return Ok(status);
            }
        }
    }

    // 2. If funding txid:vout is known, look up via getrawtransaction + gettxout.
    //    P1-1 (`02:H1`): If the pinned outpoint is missing/conflicted (e.g. replaced by RBF T2),
    //    do NOT return Missing immediately — fall through to P2WSH address discovery!
    if let (Some(txid_str), Some(vout)) = (&query.funding_txid, query.funding_vout) {
        let txid = parse_txid32(txid_str)?;
        let ftxid_hex = hex::encode(txid);
        let pinned_tx = match rpc.call("getrawtransaction", json!([ftxid_hex, true])) {
            Ok(v) => Some(v),
            Err(RpcError::Remote { code: -5, .. }) => None,
            Err(e) => return Err(e),
        };
        if let Some(tx) = pinned_tx {
            let vouts = tx
                .get("vout")
                .and_then(Value::as_array)
                .ok_or_else(|| RpcError::Decode("getrawtransaction: missing vout array".into()))?;
            if let Some(out) = vouts.get(vout as usize) {
                let spk = out
                    .get("scriptPubKey")
                    .and_then(|s| s.get("hex"))
                    .and_then(Value::as_str)
                    .map(|s| s.trim().to_ascii_lowercase())
                    .unwrap_or_default();
                let confs_i64 = tx.get("confirmations").and_then(Value::as_i64).unwrap_or(0);
                // CRITICAL-1: negative confirmations means conflicted/replaced; fall through to discovery.
                if spk == want_spk && confs_i64 >= 0 {
                    let val_node = out
                        .get("value")
                        .ok_or_else(|| {
                            RpcError::Decode("getrawtransaction: missing output value".into())
                        })?;
                    let sats = btc_decimal_to_sats(&val_node.to_string())?;
                    let confs = confs_i64 as u64;
                    let funding_block_height = if confs > 0 {
                        if let Some(bh) = tx.get("blockhash").and_then(Value::as_str) {
                            rpc.call("getblockheader", json!([bh, true]))
                                .ok()
                                .and_then(|h| h.get("height").and_then(Value::as_u64))
                                .or_else(|| Some(tip_height.saturating_sub(confs.saturating_sub(1))))
                        } else {
                            Some(tip_height.saturating_sub(confs.saturating_sub(1)))
                        }
                    } else {
                        None
                    };

                    // Check whether UTXO is still unspent via gettxout.
                    if let Ok(txout_val) = rpc.call("gettxout", json!([ftxid_hex, vout, true])) {
                        if txout_val.is_null() {
                            // CRITICAL-1: Output is SPENT (mempool or confirmed). Locate and classify the spend,
                            // or FAIL CLOSED — NEVER fall through to Confirmed/Unconfirmed!
                            if let Some(spent) = find_core_spend(
                                rpc,
                                &ftxid_hex,
                                vout,
                                funding_block_height,
                                tip_height,
                                query,
                            ) {
                                return Ok(spent);
                            }
                            return Err(RpcError::Decode(format!(
                                "HTLC outpoint {ftxid_hex}:{vout} is spent (gettxout=null) but spending tx could not be located or classified"
                            )));
                        }
                    }

                    if confs == 0 {
                        return Ok(BtcLockStatus::Unconfirmed { txid, vout, sats });
                    }
                    let block_height = funding_block_height
                        .unwrap_or_else(|| tip_height.saturating_sub(confs.saturating_sub(1)));
                    return Ok(BtcLockStatus::Confirmed {
                        txid,
                        vout,
                        sats,
                        confirmations: confs,
                        block_height,
                    });
                }
            }
        }
        // Pinned outpoint was missing/conflicted (e.g. replaced via RBF): if --spend-txid was given,
        // re-check it without the stale pinned outpoint filter (witness still strictly verified against redeem_script & hashlock).
        if let Some(spend_id) = &query.spend_txid {
            let spend_txid_hex = hex::encode(parse_txid32(spend_id)?);
            if let Ok(stx) = rpc.call("getrawtransaction", json!([spend_txid_hex, true])) {
                let mut unpinned_q = query.clone();
                unpinned_q.funding_txid = None;
                unpinned_q.funding_vout = None;
                if let Some(status) = inspect_core_spend_tx(&stx, &unpinned_q, None) {
                    return Ok(status);
                }
            }
        }
    }

    // 3. No funding_txid known yet (or pinned outpoint was replaced/conflicted):
    //    discover via scantxoutset (HIGH-5: strict amount filter + highest confs!).
    let desc = format!("addr({})", query.p2wsh_address);
    let scan_opt = match rpc.call("scantxoutset", json!(["start", [desc]])) {
        Ok(v) => Some(v),
        Err(RpcError::Remote { .. } | RpcError::Fixture(_)) => None,
        Err(e) => return Err(e),
    };
    let mut best: Option<BtcLockStatus> = None;
    if let Some(unspents) = scan_opt
        .as_ref()
        .and_then(|s| s.get("unspents"))
        .and_then(Value::as_array)
    {
        for u in unspents {
            let spk = u
                .get("scriptPubKey")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_ascii_lowercase())
                .unwrap_or_default();
            if spk != want_spk {
                continue;
            }
            let Some(txid_s) = u.get("txid").and_then(Value::as_str) else {
                continue;
            };
            let Some(vout_u64) = u.get("vout").and_then(Value::as_u64) else {
                continue;
            };
            let Ok(vout) = u32::try_from(vout_u64) else {
                continue;
            };
            let Some(amount_node) = u.get("amount") else {
                continue;
            };
            let Ok(sats) = btc_decimal_to_sats(&amount_node.to_string()) else {
                continue;
            };
            // HIGH-5: ignore dust or wrong-amount UTXOs so decoys never shadow the real HTLC lock.
            if sats != query.expected_sats {
                continue;
            }
            let txid = parse_txid32(txid_s)?;
            let height = u.get("height").and_then(Value::as_u64).unwrap_or(0);
            let cand = if height == 0 {
                BtcLockStatus::Unconfirmed { txid, vout, sats }
            } else {
                let confirmations = tip_height.saturating_sub(height).saturating_add(1);
                BtcLockStatus::Confirmed {
                    txid,
                    vout,
                    sats,
                    confirmations,
                    block_height: height,
                }
            };
            let better = match &best {
                None => true,
                Some(cur) => {
                    lock_candidate_rank(&cand, &query.hashlock)
                        > lock_candidate_rank(cur, &query.hashlock)
                }
            };
            if better {
                best = Some(cand);
            }
        }
    }
    if let Some(BtcLockStatus::Confirmed { txid, vout, .. }) = best {
        // Even if `scantxoutset` sees the confirmed UTXO, check O(1) mempool spend via `gettxspendingprevout`
        // so an unconfirmed Alice claim spending T2 is detected immediately.
        let txid_hex = hex::encode(txid);
        let mut unpinned_q = query.clone();
        unpinned_q.funding_txid = Some(txid_hex.clone());
        unpinned_q.funding_vout = Some(vout);
        if let Ok(val) = rpc.call(
            "gettxspendingprevout",
            json!([[{"txid": txid_hex, "vout": vout}]]),
        ) {
            if let Some(arr) = val.as_array() {
                for entry in arr {
                    if let Some(stxid_s) = entry.get("spendingtxid").and_then(Value::as_str) {
                        if let Ok(stxid) = parse_txid32(stxid_s) {
                            let stxid_hex = hex::encode(stxid);
                            if let Ok(tx) = rpc.call("getrawtransaction", json!([stxid_hex, true])) {
                                if tx_spends_outpoint(&tx, &txid_hex, vout) {
                                    if let Some(st) = inspect_core_spend_tx(&tx, &unpinned_q, None) {
                                        return Ok(st);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        return Ok(best.unwrap());
    }
    if let Some(status) = best {
        return Ok(status);
    }

    // 4. P1-1 (`02:H1`): `scantxoutset` only sees UNSPENT confirmed outputs. If an unpinned or RBF'd
    //    lock T2 is unconfirmed in the mempool, or was ALREADY SPENT by Alice's claim/Bob's refund
    //    (in mempool or a recent confirmed block) before this tick, recover it via bounded mempool
    //    + newest-first recent-block witness scan matching `query.redeem_script` & `query.hashlock`.
    if let Some(found) = find_core_unpinned_spend(rpc, tip_height, want_spk, query) {
        return Ok(found);
    }
    Ok(BtcLockStatus::Missing)
}

/// P1-1 (`02:H1`): Bounded fallback scan for Bitcoin Core RPC when `scantxoutset` finds no unspent
/// matching UTXO (unpinned/RBF'd lock spent in mempool or recent confirmed blocks, or unconfirmed lock
/// sitting in mempool). Strictly verifies every spend witness against `query.redeem_script` & `query.hashlock`.
fn find_core_unpinned_spend<R: JsonRpc + ?Sized>(
    rpc: &R,
    tip_height: u64,
    want_spk: &str,
    query: &BtcWatchQuery,
) -> Option<BtcLockStatus> {
    let mut unpinned_q = query.clone();
    unpinned_q.funding_txid = None;
    unpinned_q.funding_vout = None;

    let mut best: Option<BtcLockStatus> = None;
    let mut consider = |cand: BtcLockStatus| -> bool {
        let is_verified_claim = matches!(
            cand,
            BtcLockStatus::Claimed {
                preimage_valid: true,
                ref revealed_secret,
                ..
            } if sha256(revealed_secret) == query.hashlock
        );
        let better = match &best {
            None => true,
            Some(cur) => {
                lock_candidate_rank(&cand, &query.hashlock)
                    > lock_candidate_rank(cur, &query.hashlock)
            }
        };
        if better {
            best = Some(cand);
        }
        is_verified_claim
    };

    // 4a. Bounded mempool scan for claim/refund spends (or unconfirmed RBF T2 funding tx).
    if let Ok(mp) = rpc.call("getrawmempool", json!([false])) {
        if let Some(txids) = mp.as_array() {
            for id_val in txids.iter().take(MAX_CORE_UNPINNED_MEMPOOL_TXS) {
                let Some(id_str) = id_val.as_str() else { continue };
                let Ok(tx) = rpc.call("getrawtransaction", json!([id_str, true])) else {
                    continue;
                };
                if let Some(st) = inspect_core_spend_tx(&tx, &unpinned_q, None) {
                    if consider(st) {
                        return best;
                    }
                }
                if let Some(vouts) = tx.get("vout").and_then(Value::as_array) {
                    if let Ok(txid) = parse_txid32(id_str) {
                        for (idx, out) in vouts.iter().enumerate() {
                            let spk = out
                                .get("scriptPubKey")
                                .and_then(|s| s.get("hex"))
                                .and_then(Value::as_str)
                                .map(|s| s.trim().to_ascii_lowercase())
                                .unwrap_or_default();
                            if spk != want_spk {
                                continue;
                            }
                            let Some(val_node) = out.get("value") else { continue };
                            let Ok(sats) = btc_decimal_to_sats(&val_node.to_string()) else {
                                continue;
                            };
                            if sats == query.expected_sats {
                                if let Ok(vout) = u32::try_from(idx) {
                                    consider(BtcLockStatus::Unconfirmed { txid, vout, sats });
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // 4b. Bounded newest-first recent confirmed block scan for confirmed claim/refund spends.
    if tip_height > 0 {
        let start_h = tip_height.saturating_sub(MAX_CORE_UNPINNED_SCAN_BLOCKS.saturating_sub(1));
        for h in (start_h..=tip_height).rev() {
            let bh_val = match rpc.call("getblockhash", json!([h])) {
                Ok(v) => v,
                Err(_) if h == tip_height => break,
                Err(_) => continue,
            };
            let Some(bh) = bh_val.as_str().and_then(norm_hash64) else {
                continue;
            };
            let Ok(blk) = rpc.call("getblock", json!([bh, 2])) else {
                if h == tip_height {
                    break;
                }
                continue;
            };
            let Some(txs) = blk.get("tx").and_then(Value::as_array) else {
                continue;
            };
            let block_confs = tip_height.saturating_sub(h).saturating_add(1);
            for btx in txs {
                if let Some(st) = inspect_core_spend_tx(btx, &unpinned_q, Some(block_confs)) {
                    if consider(st) {
                        return best;
                    }
                }
            }
        }
    }

    best
}

/// Priority ranking for HTLC lock discovery candidates (higher wins):
/// verified Claimed (confirmed > unconfirmed) > Confirmed (by highest confs) > Refunded > Unconfirmed > invalid Claimed.
fn lock_candidate_rank(status: &BtcLockStatus, hashlock: &[u8; 32]) -> (u8, u64) {
    match status {
        BtcLockStatus::Claimed {
            confirmed,
            revealed_secret,
            ..
        } if sha256(revealed_secret) == *hashlock => (5, u64::from(*confirmed)),
        BtcLockStatus::Confirmed { confirmations, .. } => (4, *confirmations),
        BtcLockStatus::Refunded { confirmed, .. } => (3, u64::from(*confirmed)),
        BtcLockStatus::Unconfirmed { .. } => (2, 0),
        BtcLockStatus::Claimed { .. } => (1, 0),
        BtcLockStatus::Missing => (0, 0),
    }
}

fn find_core_spend<R: JsonRpc + ?Sized>(
    rpc: &R,
    funding_txid: &str,
    funding_vout: u32,
    funding_block_height: Option<u64>,
    tip_height: u64,
    query: &BtcWatchQuery,
) -> Option<BtcLockStatus> {
    // 1. O(1) mempool spend lookup via Bitcoin Core >= 24 `gettxspendingprevout`.
    match rpc.call(
        "gettxspendingprevout",
        json!([[{"txid": funding_txid, "vout": funding_vout}]]),
    ) {
        Ok(val) => {
            if let Some(arr) = val.as_array() {
                for entry in arr {
                    if let Some(stxid_s) = entry.get("spendingtxid").and_then(Value::as_str) {
                        if let Ok(stxid) = parse_txid32(stxid_s) {
                            let stxid_hex = hex::encode(stxid);
                            if let Ok(tx) = rpc.call("getrawtransaction", json!([stxid_hex, true])) {
                                if tx_spends_outpoint(&tx, funding_txid, funding_vout) {
                                    if let Some(st) = inspect_core_spend_tx(&tx, query, None) {
                                        return Some(st);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        Err(_) => {
            // Older Bitcoin Core without `gettxspendingprevout`: fall back to full mempool scan (no 256 cap).
            if let Ok(mp) = rpc.call("getrawmempool", json!([false])) {
                if let Some(txids) = mp.as_array() {
                    for id_val in txids {
                        let Some(id_str) = id_val.as_str() else { continue };
                        let Ok(tx) = rpc.call("getrawtransaction", json!([id_str, true])) else {
                            continue;
                        };
                        if tx_spends_outpoint(&tx, funding_txid, funding_vout) {
                            if let Some(status) = inspect_core_spend_tx(&tx, query, None) {
                                return Some(status);
                            }
                        }
                    }
                }
            }
        }
    }

    // 2. Confirmed spend lookup: scan blocks from funding_block_height..=tip_height (bounded window).
    if let Some(start_h) = funding_block_height {
        let end_h = tip_height.min(start_h.saturating_add(MAX_CORE_SPEND_SCAN_BLOCKS));
        for h in start_h..=end_h {
            let Ok(bh_val) = rpc.call("getblockhash", json!([h])) else {
                continue;
            };
            let Some(bh) = bh_val.as_str().and_then(norm_hash64) else {
                continue;
            };
            let Ok(blk) = rpc.call("getblock", json!([bh, 2])) else {
                continue;
            };
            let Some(txs) = blk.get("tx").and_then(Value::as_array) else {
                continue;
            };
            for btx in txs {
                if tx_spends_outpoint(btx, funding_txid, funding_vout) {
                    let block_confs = tip_height.saturating_sub(h).saturating_add(1);
                    if let Some(status) = inspect_core_spend_tx(btx, query, Some(block_confs)) {
                        return Some(status);
                    }
                }
            }
        }
    }
    None
}

fn tx_spends_outpoint(tx: &Value, funding_txid: &str, funding_vout: u32) -> bool {
    let want = funding_txid.trim().to_ascii_lowercase();
    tx.get("vin")
        .and_then(Value::as_array)
        .is_some_and(|vins| {
            vins.iter().any(|vin| {
                vin.get("txid")
                    .and_then(Value::as_str)
                    .is_some_and(|t| t.trim().eq_ignore_ascii_case(&want))
                    && vin.get("vout").and_then(Value::as_u64) == Some(u64::from(funding_vout))
            })
        })
}

fn inspect_core_spend_tx(
    tx: &Value,
    query: &BtcWatchQuery,
    confirmations_override: Option<u64>,
) -> Option<BtcLockStatus> {
    let txid = tx
        .get("txid")
        .and_then(Value::as_str)
        .and_then(|s| parse_txid32(s).ok())?;
    let (confirmed, confirmations) = match confirmations_override {
        Some(c) => (c > 0, Some(c)),
        None => {
            let confs_i64 = tx.get("confirmations").and_then(Value::as_i64).unwrap_or(0);
            if confs_i64 < 0 {
                return None;
            }
            let c = confs_i64 as u64;
            (c > 0, (c > 0).then_some(c))
        }
    };
    let vins = tx.get("vin").and_then(Value::as_array)?;
    for vin in vins {
        if let (Some(ftx), Some(fv)) = (&query.funding_txid, query.funding_vout) {
            let matches_prev = vin
                .get("txid")
                .and_then(Value::as_str)
                .is_some_and(|t| t.trim().eq_ignore_ascii_case(ftx.trim()))
                && vin.get("vout").and_then(Value::as_u64) == Some(u64::from(fv));
            if !matches_prev {
                continue;
            }
        }
        let Some(w_arr) = vin.get("txinwitness").and_then(Value::as_array) else {
            continue;
        };
        let Some(witness) = parse_witness_hex_array(w_arr) else {
            continue;
        };
        match classify_htlc_witness(&witness, &query.redeem_script, &query.hashlock) {
            WitnessSpendKind::Claim {
                revealed_secret,
                preimage_valid,
            } => {
                return Some(BtcLockStatus::Claimed {
                    txid,
                    confirmed,
                    revealed_secret,
                    preimage_valid,
                });
            }
            WitnessSpendKind::Refund => {
                return Some(BtcLockStatus::Refunded {
                    txid,
                    confirmed,
                    confirmations,
                });
            }
            WitnessSpendKind::Other => {}
        }
    }
    None
}

// ---------------------------------------------------------------- live Esplora REST client

/// Redact URL path, query, fragment, and userinfo (`scheme://host[:port]` only) for error messages.
pub fn redact_url(url: &str) -> String {
    crate::watch::http::redact_url_for_error(url)
}

/// Esplora REST HTTP client (plain `http://` over `TcpStream`, `https://` or `--transport curl` via `curl`).
#[derive(Clone, Debug)]
pub struct EsploraClient {
    base_url: String,
    use_curl: bool,
    curl_path: Option<String>,
    timeout: Duration,
}

impl EsploraClient {
    pub fn new(
        base_url: &str,
        use_curl: bool,
        curl_path: Option<&str>,
        timeout: Duration,
        allow_plain_http: bool,
    ) -> Result<Self, RpcError> {
        let trimmed = base_url.trim().trim_end_matches('/');
        if trimmed.bytes().any(|b| b <= 0x20 || b == 0x7f) {
            return Err(RpcError::Transport(
                "Esplora URL contains whitespace or control bytes".into(),
            ));
        }
        let lower = trimmed.to_ascii_lowercase();
        let is_http = lower.starts_with("http://");
        let is_https = lower.starts_with("https://");
        if !is_http && !is_https {
            return Err(RpcError::Transport(format!(
                "{}: Esplora URL must start with http:// or https://",
                redact_url(trimmed)
            )));
        }
        if is_http && !allow_plain_http && !is_loopback_http(trimmed) {
            return Err(RpcError::Transport(format!(
                "{}: plain HTTP to a non-loopback Esplora host is refused; use https:// with --transport curl, or --allow-plain-http",
                redact_url(trimmed)
            )));
        }
        let actual_curl = use_curl || is_https;
        if actual_curl {
            // Validate host/port/userinfo/fragments strictly before passing URL to `curl` argv.
            HttpUrl::parse_web(trimmed)?;
        } else {
            // Validate parseability up front for built-in HTTP client.
            HttpUrl::parse(trimmed)?;
        }
        Ok(Self {
            base_url: trimmed.to_string(),
            use_curl: actual_curl,
            curl_path: curl_path.map(str::to_string),
            timeout,
        })
    }

    pub fn redacted_base(&self) -> String {
        redact_url(&self.base_url)
    }

    /// Perform a bounded (`<= 4 MiB`) HTTP GET against `{base_url}{rel_path}`.
    /// Returns `Ok(None)` on HTTP 404.
    pub fn get_bytes(&self, rel_path: &str) -> Result<Option<Vec<u8>>, RpcError> {
        if !rel_path.starts_with('/') || rel_path.bytes().any(|b| b <= 0x20 || b == 0x7f) {
            return Err(RpcError::Transport("invalid Esplora relative path".into()));
        }
        let full_url = format!("{}{rel_path}", self.base_url);
        if self.use_curl {
            self.get_via_curl(&full_url)
        } else {
            self.get_via_tcp(&full_url)
        }
    }

    fn get_via_tcp(&self, full_url: &str) -> Result<Option<Vec<u8>>, RpcError> {
        let parsed = HttpUrl::parse(full_url)?;
        let deadline = Instant::now() + self.timeout;
        let authority = parsed.authority();
        let addrs: Vec<SocketAddr> = (parsed.host.as_str(), parsed.port)
            .to_socket_addrs()
            .map_err(|e| {
                RpcError::Transport(format!(
                    "connect {}: cannot resolve: {e}",
                    self.redacted_base()
                ))
            })?
            .collect();
        let mut stream_opt = None;
        let mut last_err = format!("connect {}: no address", self.redacted_base());
        for addr in addrs {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                last_err = format!("connect {}: timed out", self.redacted_base());
                break;
            }
            match TcpStream::connect_timeout(&addr, left) {
                Ok(s) => {
                    stream_opt = Some(s);
                    break;
                }
                Err(e) => last_err = format!("connect {authority} ({addr}): {e}"),
            }
        }
        let mut stream = stream_opt.ok_or_else(|| RpcError::Transport(last_err))?;
        let _ = stream.set_nodelay(true);
        let left = deadline
            .saturating_duration_since(Instant::now())
            .max(Duration::from_millis(1));
        stream
            .set_write_timeout(Some(left))
            .map_err(|e| RpcError::Transport(format!("set timeout: {e}")))?;
        let req = format!(
            "GET {} HTTP/1.1\r\nHost: {}\r\nAccept: application/json, text/plain\r\nConnection: close\r\n\r\n",
            parsed.path,
            parsed.host_header()
        );
        stream
            .write_all(req.as_bytes())
            .map_err(|e| RpcError::Transport(format!("write {}: {e}", self.redacted_base())))?;

        // Read response with hard 4 MiB body + 64 KiB header cap.
        let mut buf = Vec::new();
        let mut chunk = [0u8; 16 * 1024];
        let max_total = MAX_HTTP_HEADER_BYTES + MAX_ESPLORA_BODY_BYTES + 1;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(RpcError::Transport(format!(
                    "timed out waiting for {}",
                    self.redacted_base()
                )));
            }
            stream
                .set_read_timeout(Some(left))
                .map_err(|e| RpcError::Transport(format!("set timeout: {e}")))?;
            match stream.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    buf.extend_from_slice(&chunk[..n]);
                    if buf.len() > max_total {
                        return Err(RpcError::Transport(format!(
                            "{}: reply exceeds 4 MiB cap",
                            self.redacted_base()
                        )));
                    }
                }
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                    return Err(RpcError::Transport(format!(
                        "timed out reading {}",
                        self.redacted_base()
                    )));
                }
                Err(e) => {
                    return Err(RpcError::Transport(format!(
                        "read {}: {e}",
                        self.redacted_base()
                    )));
                }
            }
        }
        let header_end = buf
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .ok_or_else(|| RpcError::Transport(format!("{}: malformed HTTP reply", self.redacted_base())))?;
        if header_end > MAX_HTTP_HEADER_BYTES {
            return Err(RpcError::Transport(format!(
                "{}: reply headers exceed 64 KiB",
                self.redacted_base()
            )));
        }
        let head_text = std::str::from_utf8(&buf[..header_end])
            .map_err(|_| RpcError::Transport("non-UTF8 HTTP headers".into()))?;
        let mut lines = head_text.split("\r\n");
        let status_line = lines.next().unwrap_or("");
        let status = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse::<u16>().ok())
            .ok_or_else(|| RpcError::Transport(format!("bad HTTP status line {status_line:?}")))?;
        let mut is_chunked = false;
        let mut content_length: Option<usize> = None;
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                let key = k.trim();
                let val = v.trim();
                if key.eq_ignore_ascii_case("transfer-encoding")
                    && val.to_ascii_lowercase().contains("chunked")
                {
                    is_chunked = true;
                } else if key.eq_ignore_ascii_case("content-length") {
                    let parsed_len = val.parse::<usize>().map_err(|_| {
                        RpcError::Transport(format!("{}: invalid Content-Length", self.redacted_base()))
                    })?;
                    if parsed_len > MAX_ESPLORA_BODY_BYTES {
                        return Err(RpcError::Transport(format!(
                            "{}: Content-Length exceeds 4 MiB cap",
                            self.redacted_base()
                        )));
                    }
                    if let Some(prev) = content_length {
                        if prev != parsed_len {
                            return Err(RpcError::Transport(format!(
                                "{}: conflicting Content-Length headers",
                                self.redacted_base()
                            )));
                        }
                    }
                    content_length = Some(parsed_len);
                }
            }
        }
        let raw_body = &buf[header_end + 4..];
        let body = if is_chunked {
            decode_chunked_bounded(raw_body)?
        } else {
            if raw_body.len() > MAX_ESPLORA_BODY_BYTES {
                return Err(RpcError::Transport(format!(
                    "{}: reply body exceeds 4 MiB cap",
                    self.redacted_base()
                )));
            }
            // LOW-2: Enforce Content-Length exact match when present (fail closed on truncated replies).
            if let Some(expected_len) = content_length {
                if raw_body.len() != expected_len {
                    return Err(RpcError::Transport(format!(
                        "{}: reply body length {} does not match Content-Length {expected_len}",
                        self.redacted_base(),
                        raw_body.len()
                    )));
                }
            }
            raw_body.to_vec()
        };
        if status == 404 {
            return Ok(None);
        }
        if status != 200 {
            return Err(RpcError::Transport(format!(
                "{}: HTTP {status}",
                self.redacted_base()
            )));
        }
        Ok(Some(body))
    }

    fn get_via_curl(&self, full_url: &str) -> Result<Option<Vec<u8>>, RpcError> {
        let prog = self.curl_path.clone().unwrap_or_else(default_program);
        let secs = self.timeout.as_secs().max(1).to_string();
        let mut cmd = Command::new(&prog);
        crate::child_env::apply(&mut cmd);
        cmd.args([
            "-q",
            "-s",
            "-S",
            "--proto",
            "=http,https",
            "--proto-redir",
            "=http,https",
            "--globoff",
            "-m",
            &secs,
            "-w",
            "\n%{http_code}",
            "--",
            full_url,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

        let mut child = cmd.spawn().map_err(|e| {
            RpcError::Transport(format!("connect {}: cannot start {prog}: {e}", self.redacted_base()))
        })?;
        let stdout = child.stdout.take().expect("piped");
        let stderr = child.stderr.take().expect("piped");
        let (tx_out, rx_out) = mpsc::channel();
        let (tx_err, rx_err) = mpsc::channel();
        std::thread::spawn(move || {
            let mut b = Vec::new();
            // Allow body up to 4 MiB + trailing "\n200" status marker.
            let _ = stdout
                .take((MAX_ESPLORA_BODY_BYTES + 32) as u64)
                .read_to_end(&mut b);
            let _ = tx_out.send(b);
        });
        std::thread::spawn(move || {
            let mut b = Vec::new();
            let _ = stderr.take(16 * 1024).read_to_end(&mut b);
            let _ = tx_err.send(b);
        });
        let deadline = Instant::now() + self.timeout + Duration::from_secs(5);
        let status = loop {
            match child.try_wait() {
                Ok(Some(st)) => break st,
                Ok(None) if Instant::now() >= deadline => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(RpcError::Transport(format!(
                        "{}: curl timed out and was killed",
                        self.redacted_base()
                    )));
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(5)),
                Err(e) => {
                    return Err(RpcError::Transport(format!(
                        "{}: waiting for curl: {e}",
                        self.redacted_base()
                    )));
                }
            }
        };
        let out = rx_out.recv_timeout(Duration::from_secs(5)).unwrap_or_default();
        let _err = rx_err.recv_timeout(Duration::from_secs(5)).unwrap_or_default();
        if !status.success() {
            return Err(RpcError::Transport(format!(
                "{}: curl failed with exit code {:?}",
                self.redacted_base(),
                status.code()
            )));
        }
        let nl = out
            .iter()
            .rposition(|&b| b == b'\n')
            .ok_or_else(|| RpcError::Transport(format!("{}: malformed curl status output", self.redacted_base())))?;
        let code_str = std::str::from_utf8(&out[nl + 1..]).unwrap_or("").trim();
        let http_code: u16 = code_str
            .parse()
            .map_err(|_| RpcError::Transport(format!("{}: bad HTTP status {code_str:?}", self.redacted_base())))?;
        let body = &out[..nl];
        if body.len() > MAX_ESPLORA_BODY_BYTES {
            return Err(RpcError::Transport(format!(
                "{}: reply body exceeds 4 MiB cap",
                self.redacted_base()
            )));
        }
        if http_code == 404 {
            return Ok(None);
        }
        if http_code != 200 {
            return Err(RpcError::Transport(format!(
                "{}: HTTP {http_code}",
                self.redacted_base()
            )));
        }
        Ok(Some(body.to_vec()))
    }

    fn get_text(&self, rel_path: &str) -> Result<Option<String>, RpcError> {
        let Some(bytes) = self.get_bytes(rel_path)? else {
            return Ok(None);
        };
        let text = String::from_utf8(bytes)
            .map_err(|_| RpcError::Decode(format!("{}{rel_path}: non-UTF8 reply", self.redacted_base())))?;
        Ok(Some(text))
    }

    fn get_json(&self, rel_path: &str) -> Result<Option<Value>, RpcError> {
        let Some(bytes) = self.get_bytes(rel_path)? else {
            return Ok(None);
        };
        let v: Value = serde_json::from_slice(&bytes)
            .map_err(|e| RpcError::Decode(format!("{}{rel_path}: invalid JSON ({e})", self.redacted_base())))?;
        Ok(Some(v))
    }

    /// Fetch `/block-height/{height}` for dual-node fork checking.
    pub fn fetch_block_hash_at(&self, height: u64) -> Result<String, RpcError> {
        let text = self
            .get_text(&format!("/block-height/{height}"))?
            .ok_or_else(|| RpcError::Decode(format!("block height {height} not found")))?;
        norm_hash64(&text)
            .ok_or_else(|| RpcError::Decode(format!("block-height/{height}: expected 64-hex hash")))
    }
}

fn decode_chunked_bounded(raw: &[u8]) -> Result<Vec<u8>, RpcError> {
    let mut pos = 0usize;
    let mut out = Vec::new();
    loop {
        let rel_eol = raw[pos..]
            .windows(2)
            .position(|w| w == b"\r\n")
            .ok_or_else(|| RpcError::Transport("truncated chunked size line".into()))?;
        let line = std::str::from_utf8(&raw[pos..pos + rel_eol])
            .map_err(|_| RpcError::Transport("invalid chunk size line".into()))?;
        let size_hex = line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_hex, 16)
            .map_err(|_| RpcError::Transport(format!("bad chunk size {size_hex:?}")))?;
        pos += rel_eol + 2;
        if size == 0 {
            break;
        }
        let next_total = out
            .len()
            .checked_add(size)
            .ok_or_else(|| RpcError::Transport("chunked body exceeds 4 MiB cap".into()))?;
        if next_total > MAX_ESPLORA_BODY_BYTES {
            return Err(RpcError::Transport("reply body exceeds 4 MiB cap".into()));
        }
        if raw.len() < pos + size + 2 || &raw[pos + size..pos + size + 2] != b"\r\n" {
            return Err(RpcError::Transport("truncated chunk body".into()));
        }
        out.extend_from_slice(&raw[pos..pos + size]);
        pos += size + 2;
    }
    Ok(out)
}

/// Poll a live Esplora REST server and produce a `BtcNodeSnapshot`.
pub fn poll_esplora_http(
    client: &EsploraClient,
    query: &BtcWatchQuery,
    now_unix: u64,
) -> Result<BtcNodeSnapshot, RpcError> {
    let genesis_hash = client.fetch_block_hash_at(0)?;
    let tip_height_txt = client
        .get_text("/blocks/tip/height")?
        .ok_or_else(|| RpcError::Decode("blocks/tip/height: 404".into()))?;
    let tip_height: u64 = tip_height_txt
        .trim()
        .parse()
        .map_err(|_| RpcError::Decode("blocks/tip/height: not a u64".into()))?;
    let tip_hash_txt = client
        .get_text("/blocks/tip/hash")?
        .ok_or_else(|| RpcError::Decode("blocks/tip/hash: 404".into()))?;
    let tip_hash = norm_hash64(&tip_hash_txt)
        .ok_or_else(|| RpcError::Decode("blocks/tip/hash: invalid 64-hex hash".into()))?;
    let tip_block = client
        .get_json(&format!("/block/{tip_hash}"))?
        .ok_or_else(|| RpcError::Decode("block/{tip_hash}: 404".into()))?;
    // LOW-2: Verify tip block header height matches /blocks/tip/height!
    if tip_block.get("height").and_then(Value::as_u64) != Some(tip_height) {
        return Err(RpcError::Decode(format!(
            "block/{tip_hash}: height {:?} does not match /blocks/tip/height {tip_height}",
            tip_block.get("height")
        )));
    }
    let tip_time = tip_block
        .get("timestamp")
        .and_then(Value::as_u64)
        .ok_or_else(|| RpcError::Decode("block/{tip_hash}: missing timestamp".into()))?;

    let fee_rate_sat_vb = client
        .get_json("/fee-estimates")
        .ok()
        .flatten()
        .and_then(|v| v.get("2").cloned())
        .and_then(|n| parse_fee_rate_ceil(&n.to_string(), 0));

    let want_spk_bytes = btckey::p2wsh_script_pubkey(&query.redeem_script);
    let want_spk = hex::encode(want_spk_bytes);
    let lock = poll_lock_esplora(client, query, &want_spk, &want_spk_bytes, tip_height)?;

    Ok(BtcNodeSnapshot {
        genesis_hash,
        tip_height,
        tip_hash,
        tip_time,
        observed_at: now_unix,
        block_hash_at_common: None,
        lock,
        fee_rate_sat_vb,
    })
}

fn fetch_and_verify_raw_tx(
    client: &EsploraClient,
    expected_txid: [u8; 32],
    label: &str,
) -> Result<Option<RawBtcTx>, RpcError> {
    let txid_hex = hex::encode(expected_txid);
    let Some(hex_text) = client.get_text(&format!("/tx/{txid_hex}/hex"))? else {
        return Ok(None);
    };
    let raw_bytes = hex::decode(hex_text.trim())
        .map_err(|e| RpcError::Decode(format!("{label} /tx/{txid_hex}/hex: invalid hex ({e})")))?;
    let parsed = parse_raw_btc_tx(&raw_bytes)?;
    if parsed.txid != expected_txid {
        return Err(RpcError::Decode(format!(
            "{label} /tx/{txid_hex}/hex: computed txid {} does not match expected {txid_hex}",
            hex::encode(parsed.txid)
        )));
    }
    Ok(Some(parsed))
}

fn inspect_esplora_funding_outpoint(
    client: &EsploraClient,
    ftxid: [u8; 32],
    fvout: u32,
    confirmed: bool,
    block_height: u64,
    want_spk_bytes: &[u8; 34],
    tip_height: u64,
    query: &BtcWatchQuery,
) -> Result<BtcLockStatus, RpcError> {
    let ftxid_hex = hex::encode(ftxid);

    // HIGH-5: Always fetch & verify raw funding tx hex (`dsha256` txid + exact vout value & scriptPubKey).
    let Some(raw_funding) = fetch_and_verify_raw_tx(client, ftxid, "funding")? else {
        return Ok(BtcLockStatus::Missing);
    };
    let Some(out) = raw_funding.vout.get(fvout as usize) else {
        return Ok(BtcLockStatus::Missing);
    };
    if out.script_pubkey.as_slice() != want_spk_bytes {
        return Err(RpcError::Decode(format!(
            "funding /tx/{ftxid_hex}/hex vout {fvout}: scriptPubKey mismatch"
        )));
    }
    let sats = out.value;

    // Check outspend to see if claimed or refunded (even unconfirmed in mempool!).
    if let Some(sp) = client.get_json(&format!("/tx/{ftxid_hex}/outspend/{fvout}"))? {
        if sp.get("spent").and_then(Value::as_bool) == Some(true) {
            // CRITICAL-1 & HIGH-5: NEVER fall through to Confirmed/Unconfirmed once spent == true!
            // Parse & validate spend_txid BEFORE building any URL (no path injection!).
            let spend_txid_s = sp
                .get("txid")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    RpcError::Decode(format!(
                        "outspend {ftxid_hex}:{fvout} reports spent=true without txid"
                    ))
                })?;
            let spend_txid = parse_txid32(spend_txid_s)?;
            let spend_txid_hex = hex::encode(spend_txid);
            let spend_confirmed_outspend = sp
                .get("status")
                .and_then(|s| s.get("confirmed"))
                .and_then(Value::as_bool)
                .unwrap_or(false);

            let stx = client
                .get_json(&format!("/tx/{spend_txid_hex}"))?
                .ok_or_else(|| {
                    RpcError::Decode(format!(
                        "outspend {ftxid_hex}:{fvout} references /tx/{spend_txid_hex} which returned 404"
                    ))
                })?;
            let stx_confirmed_json = stx
                .get("status")
                .and_then(|s| s.get("confirmed"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let stx_confirmed = spend_confirmed_outspend && stx_confirmed_json;

            let raw_spend = fetch_and_verify_raw_tx(client, spend_txid, "spending")?
                .ok_or_else(|| {
                    RpcError::Decode(format!(
                        "outspend {ftxid_hex}:{fvout} references /tx/{spend_txid_hex}/hex which returned 404"
                    ))
                })?;

            // Locate and verify the exact input spending (ftxid, fvout).
            let spending_vin = if let Some(hint_idx) = sp.get("vin").and_then(Value::as_u64) {
                let idx = usize::try_from(hint_idx).map_err(|_| {
                    RpcError::Decode("outspend vin index overflow".into())
                })?;
                let v = raw_spend.vin.get(idx).ok_or_else(|| {
                    RpcError::Decode(format!(
                        "spending tx {spend_txid_hex} missing hinted vin {idx}"
                    ))
                })?;
                if v.prev_txid != ftxid || v.prev_vout != fvout {
                    return Err(RpcError::Decode(format!(
                        "spending tx {spend_txid_hex} vin {idx} does not spend {ftxid_hex}:{fvout}"
                    )));
                }
                v
            } else {
                raw_spend
                    .vin
                    .iter()
                    .find(|v| v.prev_txid == ftxid && v.prev_vout == fvout)
                    .ok_or_else(|| {
                        RpcError::Decode(format!(
                            "spending tx {spend_txid_hex} has no input spending {ftxid_hex}:{fvout}"
                        ))
                    })?
            };

            match classify_htlc_witness(
                &spending_vin.witness,
                &query.redeem_script,
                &query.hashlock,
            ) {
                WitnessSpendKind::Claim {
                    revealed_secret,
                    preimage_valid,
                } => {
                    return Ok(BtcLockStatus::Claimed {
                        txid: spend_txid,
                        confirmed: stx_confirmed,
                        revealed_secret,
                        preimage_valid,
                    });
                }
                WitnessSpendKind::Refund => {
                    let spend_bh = stx
                        .get("status")
                        .and_then(|s| s.get("block_height"))
                        .and_then(Value::as_u64)
                        .or_else(|| {
                            sp.get("status")
                                .and_then(|s| s.get("block_height"))
                                .and_then(Value::as_u64)
                        })
                        .unwrap_or(0);
                    let refund_confs = if stx_confirmed && spend_bh > 0 {
                        Some(tip_height.saturating_sub(spend_bh).saturating_add(1))
                    } else if stx_confirmed {
                        Some(1)
                    } else {
                        None
                    };
                    return Ok(BtcLockStatus::Refunded {
                        txid: spend_txid,
                        confirmed: stx_confirmed,
                        confirmations: refund_confs,
                    });
                }
                WitnessSpendKind::Other => {
                    return Err(RpcError::Decode(format!(
                        "spending tx {spend_txid_hex} witness for {ftxid_hex}:{fvout} is neither a valid HTLC claim nor refund"
                    )));
                }
            }
        }
    }

    if !confirmed || block_height == 0 {
        return Ok(BtcLockStatus::Unconfirmed {
            txid: ftxid,
            vout: fvout,
            sats,
        });
    }
    let confirmations = tip_height.saturating_sub(block_height).saturating_add(1);
    Ok(BtcLockStatus::Confirmed {
        txid: ftxid,
        vout: fvout,
        sats,
        confirmations,
        block_height,
    })
}

fn poll_lock_esplora(
    client: &EsploraClient,
    query: &BtcWatchQuery,
    want_spk: &str,
    want_spk_bytes: &[u8; 34],
    tip_height: u64,
) -> Result<BtcLockStatus, RpcError> {
    // Known funding outpoint: parse txid BEFORE URL construction, then verify raw hex & outspend.
    // P1-1 (`02:H1`): If the pinned outpoint returns 404 / Missing (e.g. replaced by RBF T2),
    // fall through to /address/{addr}/txs discovery instead of returning Missing!
    if let (Some(txid_str), Some(vout)) = (&query.funding_txid, query.funding_vout) {
        let ftxid = parse_txid32(txid_str)?;
        let ftxid_hex = hex::encode(ftxid);
        if let Some(tx) = client.get_json(&format!("/tx/{ftxid_hex}"))? {
            let st = tx.get("status");
            let conf = st
                .and_then(|s| s.get("confirmed"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let bh = st
                .and_then(|s| s.get("block_height"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let status = inspect_esplora_funding_outpoint(
                client,
                ftxid,
                vout,
                conf,
                bh,
                want_spk_bytes,
                tip_height,
                query,
            )?;
            if status != BtcLockStatus::Missing {
                return Ok(status);
            }
        }
    }

    // Discovery via /address/{addr}/txs (HIGH-5: strict amount filter + evaluate ALL matching candidates!).
    let Some(txs_val) = client.get_json(&format!("/address/{}/txs", query.p2wsh_address))? else {
        return Ok(BtcLockStatus::Missing);
    };
    let Some(txs) = txs_val.as_array() else {
        return Err(RpcError::Decode("address/txs: expected array".into()));
    };

    let mut best: Option<BtcLockStatus> = None;
    for tx in txs {
        let Some(txid_s) = tx.get("txid").and_then(Value::as_str) else {
            continue;
        };
        let Ok(ftxid) = parse_txid32(txid_s) else {
            continue;
        };
        let Some(vouts) = tx.get("vout").and_then(Value::as_array) else {
            continue;
        };
        let st = tx.get("status");
        let conf = st
            .and_then(|s| s.get("confirmed"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let bh = st
            .and_then(|s| s.get("block_height"))
            .and_then(Value::as_u64)
            .unwrap_or(0);
        for (idx, out) in vouts.iter().enumerate() {
            let spk = out
                .get("scriptpubkey")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_ascii_lowercase())
                .unwrap_or_default();
            if spk != want_spk {
                continue;
            }
            let Some(sats) = out.get("value").and_then(Value::as_u64) else {
                continue;
            };
            // HIGH-5: strictly filter for expected_sats so dust outputs never shadow the real HTLC lock!
            if sats != query.expected_sats {
                continue;
            }
            let Ok(vout) = u32::try_from(idx) else {
                continue;
            };
            let cand = inspect_esplora_funding_outpoint(
                client,
                ftxid,
                vout,
                conf,
                bh,
                want_spk_bytes,
                tip_height,
                query,
            )?;
            // Re-verify expected_sats after raw-hex decoding in case JSON lied!
            if let BtcLockStatus::Confirmed { sats: rsats, .. }
            | BtcLockStatus::Unconfirmed { sats: rsats, .. } = cand
            {
                if rsats != query.expected_sats {
                    continue;
                }
            }
            let better = match &best {
                None => true,
                Some(cur) => {
                    lock_candidate_rank(&cand, &query.hashlock)
                        > lock_candidate_rank(cur, &query.hashlock)
                }
            };
            if better {
                best = Some(cand);
            }
        }
    }
    Ok(best.unwrap_or(BtcLockStatus::Missing))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::btc_params::{BTC_MAINNET, BTC_REGTEST, BTC_SIGNET};
    use crate::watch::ScriptedRpc;

    const PUB_G: &str = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
    const PUB_2G: &str = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";

    fn snap(genesis: &str, tip_height: u64, tip_hash: &str, lock: BtcLockStatus) -> BtcNodeSnapshot {
        BtcNodeSnapshot {
            genesis_hash: genesis.to_string(),
            tip_height,
            tip_hash: tip_hash.to_string(),
            tip_time: 1_700_000_000,
            observed_at: 1_700_000_010,
            block_hash_at_common: None,
            lock,
            fee_rate_sat_vb: Some(5),
        }
    }

    #[test]
    fn dual_node_checks_genesis_skew_fork_and_mainnet_single_node_forbid() {
        let g = &BTC_SIGNET;
        let gen = g.network.genesis_hash();
        let h1 = "aa".repeat(32);
        let h2 = "bb".repeat(32);
        let txid = [0x11u8; 32];

        // Clean dual-node agreement
        let ok = BtcObservation {
            primary: snap(
                gen,
                200,
                &h1,
                BtcLockStatus::Confirmed {
                    txid,
                    vout: 0,
                    sats: 100_000,
                    confirmations: 4,
                    block_height: 197,
                },
            ),
            second: Some(snap(
                gen,
                200,
                &h1,
                BtcLockStatus::Confirmed {
                    txid,
                    vout: 0,
                    sats: 100_000,
                    confirmations: 3,
                    block_height: 197,
                },
            )),
            second_error: None,
            single_node_ok: false,
        };
        assert!(ok.dual_node_issues(g).is_empty());
        assert_eq!(ok.conservative_confirmations(), Some(3));

        // Wrong genesis on second
        let mut bad_gen = ok.clone();
        bad_gen.second.as_mut().unwrap().genesis_hash = BTC_MAINNET.network.genesis_hash().into();
        assert!(!bad_gen.dual_node_issues(g).is_empty());

        // Fork at equal height
        let mut fork_eq = ok.clone();
        fork_eq.second.as_mut().unwrap().tip_hash = h2.clone();
        assert!(fork_eq.dual_node_issues(g).iter().any(|s| s.contains("fork")));

        // Skew within limit (1 block): missing common hash fails closed!
        let mut skew_missing = ok.clone();
        skew_missing.second.as_mut().unwrap().tip_height = 201;
        skew_missing.second.as_mut().unwrap().tip_hash = h2.clone();
        assert!(skew_missing
            .dual_node_issues(g)
            .iter()
            .any(|s| s.contains("block_hash_at_common")));

        // Matching common hash passes!
        let mut skew_ok = skew_missing.clone();
        skew_ok.second.as_mut().unwrap().block_hash_at_common = Some((200, h1.clone()));
        assert!(skew_ok.dual_node_issues(g).is_empty());

        // Mismatched common hash detects fork!
        let mut skew_fork = skew_missing.clone();
        skew_fork.second.as_mut().unwrap().block_hash_at_common = Some((200, "cc".repeat(32)));
        assert!(skew_fork.dual_node_issues(g).iter().any(|s| s.contains("fork")));

        // Skew > max_tip_skew (3 > 2) refused
        let mut skew_too_big = ok.clone();
        skew_too_big.second.as_mut().unwrap().tip_height = 203;
        assert!(skew_too_big.dual_node_issues(g).iter().any(|s| s.contains("skew")));

        // Mainnet forbids single_node_ok bypass!
        let mainnet_single = BtcObservation {
            primary: snap(BTC_MAINNET.network.genesis_hash(), 900_000, &h1, BtcLockStatus::Missing),
            second: None,
            second_error: None,
            single_node_ok: true,
        };
        assert!(mainnet_single
            .dual_node_issues(&BTC_MAINNET)
            .iter()
            .any(|s| s.contains("forbidden")));

        // Signet accepts single_node_ok = true, refuses false
        let signet_single = BtcObservation {
            primary: snap(gen, 200, &h1, BtcLockStatus::Missing),
            second: None,
            second_error: None,
            single_node_ok: false,
        };
        assert!(!signet_single.dual_node_issues(&BTC_SIGNET).is_empty());
        let mut signet_single_ok = signet_single;
        signet_single_ok.single_node_ok = true;
        assert!(signet_single_ok.dual_node_issues(&BTC_SIGNET).is_empty());

        // Regtest allows single node without single_node_ok
        let reg_single = BtcObservation {
            primary: snap(BTC_REGTEST.network.genesis_hash(), 100, &h1, BtcLockStatus::Missing),
            second: None,
            second_error: None,
            single_node_ok: false,
        };
        assert!(reg_single.dual_node_issues(&BTC_REGTEST).is_empty());
    }

    #[test]
    fn either_node_verified_preimage_extraction_defeats_censoring_primary_and_fake_preimage() {
        let secret = [0x42u8; 32];
        let hashlock = sha256(&secret);
        let gen = BTC_SIGNET.network.genesis_hash();
        let h1 = "aa".repeat(32);

        // Primary censors (claims Missing), second exposes unconfirmed claim -> extracted!
        let obs = BtcObservation {
            primary: snap(gen, 200, &h1, BtcLockStatus::Missing),
            second: Some(snap(
                gen,
                200,
                &h1,
                BtcLockStatus::Claimed {
                    txid: [0x22u8; 32],
                    confirmed: false,
                    revealed_secret: secret,
                    preimage_valid: false, // even if flag wasn't set, sha256 re-verifies!
                },
            )),
            second_error: None,
            single_node_ok: false,
        };
        assert_eq!(obs.verified_revealed_secret(&hashlock), Some(secret));

        // Lying node sends wrong secret with preimage_valid: true -> REJECTED!
        let fake = BtcObservation {
            primary: snap(
                gen,
                200,
                &h1,
                BtcLockStatus::Claimed {
                    txid: [0x22u8; 32],
                    confirmed: true,
                    revealed_secret: [0x99u8; 32],
                    preimage_valid: true,
                },
            ),
            second: None,
            second_error: None,
            single_node_ok: true,
        };
        assert_eq!(fake.verified_revealed_secret(&hashlock), None);
    }

    #[test]
    fn exact_integer_btc_decimal_and_fee_rate_parsing() {
        assert_eq!(btc_decimal_to_sats("0.001").unwrap(), 100_000);
        assert_eq!(btc_decimal_to_sats("0.00050000").unwrap(), 50_000);
        assert_eq!(btc_decimal_to_sats("1e-5").unwrap(), 1_000);
        assert_eq!(btc_decimal_to_sats("21000000").unwrap(), 2_100_000_000_000_000);
        assert_eq!(btc_decimal_to_sats("0").unwrap(), 0);
        assert!(btc_decimal_to_sats("0.000000001").is_err());
        assert!(btc_decimal_to_sats("-0.001").is_err());
        assert!(btc_decimal_to_sats("21000000.00000001").is_err());

        assert_eq!(parse_fee_rate_ceil("0.00005", 5), Some(5));
        assert_eq!(parse_fee_rate_ceil("0.000051", 5), Some(6));
        assert_eq!(parse_fee_rate_ceil("1.2", 0), Some(2));
        assert_eq!(parse_fee_rate_ceil("0.0000001", 5), Some(1));
    }

    #[test]
    fn poll_btc_core_rpc_reads_confirmed_lock_and_claim_witness_offline() {
        let secret = [0x55u8; 32];
        let hashlock = sha256(&secret);
        let alice = btckey::parse_pubkey(PUB_G).unwrap();
        let bob = btckey::parse_pubkey(PUB_2G).unwrap();
        let rs = btckey::build_redeem_script(&hashlock, &alice, &bob, 150).unwrap();
        let addr = btckey::p2wsh_address(&rs, crate::btc_params::BtcNetwork::Regtest);
        let spk_hex = hex::encode(btckey::p2wsh_script_pubkey(&rs));
        let ftxid = "ab".repeat(32);
        let stxid = "cd".repeat(32);
        let tip_hash = "ef".repeat(32);

        let rpc = ScriptedRpc(|method: &str, params: &Value| match method {
            "getblockhash" => Ok(json!(BTC_REGTEST.network.genesis_hash())),
            "getblockchaininfo" => Ok(json!({"blocks": 120, "bestblockhash": tip_hash})),
            "getblockheader" => Ok(json!({"time": 1_700_000_000u64, "height": 118})),
            "estimatesmartfee" => Ok(json!({"feerate": 0.00005})),
            "getrawtransaction" => {
                let id = params[0].as_str().unwrap();
                if id == ftxid {
                    Ok(json!({
                        "txid": ftxid,
                        "confirmations": 3,
                        "blockhash": "12".repeat(32),
                        "vout": [{"value": 0.001, "scriptPubKey": {"hex": spk_hex}}]
                    }))
                } else {
                    Ok(json!({
                        "txid": stxid,
                        "confirmations": 0,
                        "vin": [{
                            "txid": ftxid,
                            "vout": 0,
                            "txinwitness": ["3044", hex::encode(secret), "01", hex::encode(&rs)]
                        }]
                    }))
                }
            }
            "gettxout" => Ok(json!({"value": 0.001})),
            other => Err(RpcError::Fixture(format!("unexpected {other}"))),
        });

        let query = BtcWatchQuery {
            p2wsh_address: addr,
            redeem_script: rs.clone(),
            hashlock,
            expected_sats: 100_000,
            funding_txid: Some(ftxid.clone()),
            funding_vout: Some(0),
            spend_txid: None,
        };
        let s1 = poll_btc_core_rpc(&rpc, &query, 1_700_000_010).unwrap();
        assert_eq!(s1.tip_height, 120);
        assert_eq!(s1.fee_rate_sat_vb, Some(5));
        assert!(matches!(
            s1.lock,
            BtcLockStatus::Confirmed {
                vout: 0,
                sats: 100_000,
                confirmations: 3,
                block_height: 118,
                ..
            }
        ));

        let mut query_claim = query;
        query_claim.spend_txid = Some(stxid.clone());
        let s2 = poll_btc_core_rpc(&rpc, &query_claim, 1_700_000_010).unwrap();
        assert!(matches!(
            s2.lock,
            BtcLockStatus::Claimed {
                confirmed: false,
                revealed_secret,
                preimage_valid: true,
                ..
            } if revealed_secret == secret
        ));
    }

    #[test]
    fn esplora_client_validates_urls_and_redacts_api_keys() {
        let err = EsploraClient::new(
            "http://example.com/api/SECRETKEY",
            false,
            None,
            Duration::from_secs(5),
            false,
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("plain HTTP"), "{err}");
        assert!(!err.contains("SECRETKEY"), "{err}");
        assert!(EsploraClient::new(
            "http://127.0.0.1:3000/api",
            false,
            None,
            Duration::from_secs(5),
            false,
        )
        .is_ok());
        assert!(EsploraClient::new(
            "https://mempool.space/signet/api",
            false,
            None,
            Duration::from_secs(5),
            false,
        )
        .is_ok());

        // MEDIUM-5 + Stage 4 MEDIUM-2: userinfo + query tokens + fragments + bad ports rejected & redacted for BOTH TCP and HTTPS/curl!
        for bad_url in [
            "http://user:TOPSECRET@127.0.0.1:3000/api?token=TOK777",
            "https://user:TOPSECRET@mempool.space/signet/api?token=TOK777",
            "https://mempool.space:0/signet/api",
            "https://mempool.space/signet/api#frag",
            "https:///",
        ] {
            let err_cred = EsploraClient::new(
                bad_url,
                bad_url.starts_with("https://"),
                None,
                Duration::from_secs(5),
                true,
            )
            .unwrap_err()
            .to_string();
            assert!(!err_cred.contains("TOPSECRET"), "{bad_url} -> {err_cred}");
            assert!(!err_cred.contains("TOK777"), "{bad_url} -> {err_cred}");
        }
    }

    #[test]
    fn critical1_and_high5_core_rpc_never_falls_through_on_spent_and_scans_blocks() {
        let secret = [0x5au8; 32];
        let hashlock = sha256(&secret);
        let alice = btckey::parse_pubkey(PUB_G).unwrap();
        let bob = btckey::parse_pubkey(PUB_2G).unwrap();
        let rs = btckey::build_redeem_script(&hashlock, &alice, &bob, 150).unwrap();
        let addr = btckey::p2wsh_address(&rs, crate::btc_params::BtcNetwork::Regtest);
        let spk_hex = hex::encode(btckey::p2wsh_script_pubkey(&rs));
        let ftxid = "ab".repeat(32);
        let stxid = "cd".repeat(32);
        let tip_hash = "ef".repeat(32);
        let blk119_hash = "99".repeat(32);

        let query = BtcWatchQuery {
            p2wsh_address: addr.clone(),
            redeem_script: rs.clone(),
            hashlock,
            expected_sats: 100_000,
            funding_txid: Some(ftxid.clone()),
            funding_vout: Some(0),
            spend_txid: None,
        };

        // 1. Negative confirmations (conflicted/invalidated tx) -> Missing!
        let rpc_neg = ScriptedRpc(|method: &str, _params: &Value| match method {
            "getblockhash" => Ok(json!(BTC_REGTEST.network.genesis_hash())),
            "getblockchaininfo" => Ok(json!({"blocks": 120, "bestblockhash": tip_hash})),
            "getblockheader" => Ok(json!({"time": 1_700_000_000u64, "height": 118})),
            "estimatesmartfee" => Ok(json!({"feerate": 0.00005})),
            "getrawtransaction" => Ok(json!({
                "txid": ftxid,
                "confirmations": -1,
                "vout": [{"value": 0.001, "scriptPubKey": {"hex": spk_hex}}]
            })),
            other => Err(RpcError::Fixture(format!("unexpected {other}"))),
        });
        let s_neg = poll_btc_core_rpc(&rpc_neg, &query, 1_700_000_010).unwrap();
        assert_eq!(s_neg.lock, BtcLockStatus::Missing);

        // 2. gettxout=null and spend is confirmed in block 119 -> locates via getblock(hash, 2) and extracts secret!
        let rpc_confirmed_spend = ScriptedRpc(|method: &str, params: &Value| match method {
            "getblockhash" => {
                let h = params[0].as_u64().unwrap();
                if h == 0 {
                    Ok(json!(BTC_REGTEST.network.genesis_hash()))
                } else if h == 119 {
                    Ok(json!(blk119_hash))
                } else {
                    Ok(json!("11".repeat(32)))
                }
            }
            "getblockchaininfo" => Ok(json!({"blocks": 120, "bestblockhash": tip_hash})),
            "getblockheader" => Ok(json!({"time": 1_700_000_000u64, "height": 118})),
            "estimatesmartfee" => Ok(json!({"feerate": 0.00005})),
            "getrawtransaction" => Ok(json!({
                "txid": ftxid,
                "confirmations": 3,
                "blockhash": "12".repeat(32),
                "vout": [{"value": 0.001, "scriptPubKey": {"hex": spk_hex}}]
            })),
            "gettxout" => Ok(Value::Null),
            "gettxspendingprevout" => Ok(json!([{"txid": ftxid, "vout": 0}])),
            "getblock" => {
                if params[0].as_str() == Some(blk119_hash.as_str()) {
                    Ok(json!({
                        "tx": [{
                            "txid": stxid,
                            "vin": [{
                                "txid": ftxid,
                                "vout": 0,
                                "txinwitness": ["3044", hex::encode(secret), "01", hex::encode(&rs)]
                            }]
                        }]
                    }))
                } else {
                    Ok(json!({"tx": []}))
                }
            }
            other => Err(RpcError::Fixture(format!("unexpected {other}"))),
        });
        let s_blk = poll_btc_core_rpc(&rpc_confirmed_spend, &query, 1_700_000_010).unwrap();
        assert!(matches!(
            s_blk.lock,
            BtcLockStatus::Claimed { confirmed: true, revealed_secret, preimage_valid: true, .. }
            if revealed_secret == secret
        ));

        // 3. gettxout=null and spend cannot be located -> FAIL CLOSED (Err, NEVER Confirmed)!
        let rpc_unfound = ScriptedRpc(|method: &str, params: &Value| match method {
            "getblockhash" => {
                if params[0].as_u64() == Some(0) {
                    Ok(json!(BTC_REGTEST.network.genesis_hash()))
                } else {
                    Ok(json!("11".repeat(32)))
                }
            }
            "getblockchaininfo" => Ok(json!({"blocks": 120, "bestblockhash": tip_hash})),
            "getblockheader" => Ok(json!({"time": 1_700_000_000u64, "height": 118})),
            "estimatesmartfee" => Ok(json!({"feerate": 0.00005})),
            "getrawtransaction" => Ok(json!({
                "txid": ftxid,
                "confirmations": 3,
                "blockhash": "12".repeat(32),
                "vout": [{"value": 0.001, "scriptPubKey": {"hex": spk_hex}}]
            })),
            "gettxout" => Ok(Value::Null),
            "gettxspendingprevout" => Ok(json!([])),
            "getblock" => Ok(json!({"tx": []})),
            other => Err(RpcError::Fixture(format!("unexpected {other}"))),
        });
        let err = poll_btc_core_rpc(&rpc_unfound, &query, 1_700_000_010)
            .unwrap_err()
            .to_string();
        assert!(err.contains("spent"), "{err}");

        // 4. HIGH-5: scantxoutset ignores 330-sat dust and picks highest-conf exact-sats output!
        let dust_txid = "01".repeat(32);
        let unconf_txid = "02".repeat(32);
        let real_txid = "03".repeat(32);
        let rpc_scan = ScriptedRpc(|method: &str, _params: &Value| match method {
            "getblockhash" => Ok(json!(BTC_REGTEST.network.genesis_hash())),
            "getblockchaininfo" => Ok(json!({"blocks": 120, "bestblockhash": tip_hash})),
            "getblockheader" => Ok(json!({"time": 1_700_000_000u64, "height": 120})),
            "estimatesmartfee" => Ok(json!({"feerate": 0.00005})),
            "scantxoutset" => Ok(json!({
                "unspents": [
                    {"txid": dust_txid, "vout": 0, "scriptPubKey": spk_hex, "amount": 0.00000330, "height": 110},
                    {"txid": unconf_txid, "vout": 0, "scriptPubKey": spk_hex, "amount": 0.001, "height": 0},
                    {"txid": real_txid, "vout": 1, "scriptPubKey": spk_hex, "amount": 0.001, "height": 115}
                ]
            })),
            other => Err(RpcError::Fixture(format!("unexpected {other}"))),
        });
        let mut q_discover = query;
        q_discover.funding_txid = None;
        q_discover.funding_vout = None;
        let s_disc = poll_btc_core_rpc(&rpc_scan, &q_discover, 1_700_000_010).unwrap();
        assert!(matches!(
            s_disc.lock,
            BtcLockStatus::Confirmed { txid, vout: 1, sats: 100_000, confirmations: 6, block_height: 115 }
            if hex::encode(txid) == real_txid
        ));
    }

    #[test]
    fn raw_segwit_tx_parser_computes_exact_txid_and_extracts_witness() {
        // Construct a minimal valid BIP-144 SegWit tx: version=2, 1 input, 1 P2WSH output, 4-item witness, locktime=0
        let prev_txid_display = [0x11u8; 32];
        let spk = vec![0x00, 0x20, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22];
        let mut raw = Vec::new();
        raw.extend_from_slice(&2u32.to_le_bytes()); // version
        raw.extend_from_slice(&[0x00, 0x01]); // segwit marker+flag
        raw.push(1); // 1 input
        let mut prev_le = prev_txid_display;
        prev_le.reverse();
        raw.extend_from_slice(&prev_le);
        raw.extend_from_slice(&0u32.to_le_bytes()); // vout 0
        raw.push(0); // empty scriptSig
        raw.extend_from_slice(&0xffff_fffdu32.to_le_bytes()); // RBF sequence
        raw.push(1); // 1 output
        raw.extend_from_slice(&100_000u64.to_le_bytes());
        raw.push(spk.len() as u8);
        raw.extend_from_slice(&spk);
        // witness: 2 items
        raw.push(2);
        raw.push(2);
        raw.extend_from_slice(&[0xaa, 0xbb]);
        raw.push(1);
        raw.push(0x01);
        raw.extend_from_slice(&0u32.to_le_bytes()); // locktime

        let parsed = parse_raw_btc_tx(&raw).unwrap();
        assert!(parsed.is_segwit);
        assert_eq!(parsed.vin.len(), 1);
        assert_eq!(parsed.vin[0].prev_txid, prev_txid_display);
        assert_eq!(parsed.vin[0].prev_vout, 0);
        assert_eq!(parsed.vin[0].witness, vec![vec![0xaa, 0xbb], vec![0x01]]);
        assert_eq!(parsed.vout.len(), 1);
        assert_eq!(parsed.vout[0].value, 100_000);
        assert_eq!(parsed.vout[0].script_pubkey, spk);

        // Trailing garbage rejected
        let mut bad = raw.clone();
        bad.push(0x00);
        assert!(parse_raw_btc_tx(&bad).is_err());
    }

    // ------------------------------------------------------------ v0.8.2 P1-1 (`02:H1`) RBF fallback tests

    struct RbfCoreRpc {
        live_txid: String,
        spk: String,
        conf: i64,
    }

    impl crate::watch::JsonRpc for RbfCoreRpc {
        fn call(&self, m: &str, p: Value) -> Result<Value, RpcError> {
            Ok(match m {
                "getblockhash" => json!("aa".repeat(32)),
                "getblockchaininfo" => json!({"blocks": 249_990u64, "bestblockhash": "bb".repeat(32)}),
                "getblockheader" => json!({"time": 1_700_000_000u64, "height": 249_989u64}),
                "estimatesmartfee" => json!({"feerate": 0.00005}),
                "getrawtransaction" => {
                    if p[0].as_str() != Some(self.live_txid.as_str()) {
                        return Err(RpcError::Remote {
                            code: -5,
                            message: "No such mempool or blockchain transaction".into(),
                        });
                    }
                    json!({
                        "vout": [{"value": 0.001, "scriptPubKey": {"hex": self.spk}}],
                        "confirmations": self.conf
                    })
                }
                "gettxout" => json!({"value": 0.001}),
                "scantxoutset" => json!({
                    "unspents": [{
                        "txid": self.live_txid,
                        "vout": 0,
                        "scriptPubKey": self.spk,
                        "amount": 0.001,
                        "height": 249_989u64
                    }]
                }),
                _ => return Err(RpcError::Remote { code: -32601, message: m.into() }),
            })
        }
    }

    #[test]
    fn v082_p1_1_core_pinned_replaced_outpoint_falls_back_to_address_discovery() {
        let q = BtcWatchQuery {
            p2wsh_address: "bcrt1qx".into(),
            redeem_script: vec![0x51; 40],
            hashlock: [1; 32],
            expected_sats: 100_000,
            funding_txid: Some("11".repeat(32)),
            funding_vout: Some(0),
            spend_txid: None,
        };
        let rpc = RbfCoreRpc {
            live_txid: "22".repeat(32),
            spk: q.script_pubkey_hex(),
            conf: 2,
        };
        let lock = poll_btc_core_rpc(&rpc, &q, 1).unwrap().lock;
        assert!(
            matches!(lock, BtcLockStatus::Confirmed { txid, vout: 0, sats: 100_000, .. } if txid == [0x22; 32]),
            "Core watcher must fall back to scantxoutset when pinned T1 is missing/RBF-replaced; got {lock:?}"
        );
    }

    #[test]
    fn v082_p1_1_esplora_pinned_replaced_outpoint_falls_back_to_address_discovery() {
        use std::io::{Read, Write};
        let q = BtcWatchQuery {
            p2wsh_address: "bcrt1qx".into(),
            redeem_script: vec![0x51; 40],
            hashlock: [1; 32],
            expected_sats: 100_000,
            funding_txid: Some("11".repeat(32)),
            funding_vout: Some(0),
            spend_txid: None,
        };
        let spk = btckey::p2wsh_script_pubkey(&q.redeem_script);
        let mut raw = vec![2u8, 0, 0, 0, 1];
        raw.extend([9u8; 32]);
        raw.extend([0, 0, 0, 0, 0]);
        raw.extend([0xff; 4]);
        raw.push(1);
        raw.extend(100_000u64.to_le_bytes());
        raw.push(34);
        raw.extend(spk);
        raw.extend([0; 4]);
        let t2_bytes = parse_raw_btc_tx(&raw).unwrap().txid;
        let t2 = hex::encode(t2_bytes);
        let bb = "bb".repeat(32);
        let st = json!({"confirmed": true, "block_height": 249_989u64});
        let mut map = std::collections::HashMap::new();
        map.insert("/block-height/0".to_string(), "aa".repeat(32));
        map.insert("/blocks/tip/height".into(), "249990".into());
        map.insert("/blocks/tip/hash".into(), bb.clone());
        map.insert(
            format!("/block/{bb}"),
            json!({"height": 249_990u64, "timestamp": 1_700_000_000u64}).to_string(),
        );
        map.insert(format!("/tx/{t2}"), json!({"status": st}).to_string());
        map.insert(format!("/tx/{t2}/hex"), hex::encode(&raw));
        map.insert(format!("/tx/{t2}/outspend/0"), json!({"spent": false}).to_string());
        map.insert(
            "/address/bcrt1qx/txs".into(),
            json!([{"txid": t2, "status": st, "vout": [{"scriptpubkey": hex::encode(spk), "value": 100_000u64}]}])
                .to_string(),
        );
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        std::thread::spawn(move || {
            for s in l.incoming() {
                let Ok(mut s) = s else { break };
                let mut b = [0u8; 4096];
                let n = s.read(&mut b).unwrap_or(0);
                let path = String::from_utf8_lossy(&b[..n])
                    .split_whitespace()
                    .nth(1)
                    .unwrap_or("")
                    .to_string();
                let (c, body) = map
                    .get(&path)
                    .map(|x| ("200 OK", x.clone()))
                    .unwrap_or(("404 Not Found", "Transaction not found".into()));
                let _ = write!(
                    s,
                    "HTTP/1.1 {c}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        let c = EsploraClient::new(&url, false, None, Duration::from_secs(5), true).unwrap();
        let lock = poll_esplora_http(&c, &q, 1).unwrap().lock;
        assert!(
            matches!(lock, BtcLockStatus::Confirmed { txid, vout: 0, sats: 100_000, .. } if txid == t2_bytes),
            "Esplora watcher must fall back to /address/{{addr}}/txs when pinned T1 returns 404; got {lock:?}"
        );
    }

    #[test]
    fn v082_phase2_p1_1_core_unpinned_or_rbf_spent_in_confirmed_block_recovers_secret() {
        let secret = [0x42u8; 32];
        let hashlock = sha256(&secret);
        let redeem_script = vec![0x51; 40];
        let claim_txid = [0x77u8; 32];
        let claim_txid_hex = hex::encode(claim_txid);
        let t2_txid_hex = "22".repeat(32);

        struct SpentT2CoreRpc {
            claim_tx: Value,
            in_mempool: bool,
        }
        impl JsonRpc for SpentT2CoreRpc {
            fn call(&self, m: &str, p: Value) -> Result<Value, RpcError> {
                match m {
                    "getblockchaininfo" => Ok(json!({
                        "blocks": 250_000u64,
                        "bestblockhash": format!("{:064x}", 250_000u64)
                    })),
                    "getblockhash" => {
                        let h = p[0].as_u64().unwrap_or(0);
                        Ok(json!(format!("{h:064x}")))
                    }
                    "getblockheader" => Ok(json!({"time": 1_700_000_000u64, "height": 250_000u64})),
                    "getrawtransaction" => {
                        let id = p[0].as_str().unwrap_or("");
                        if self.in_mempool && id == self.claim_tx["txid"].as_str().unwrap_or("") {
                            Ok(self.claim_tx.clone())
                        } else {
                            Err(RpcError::Remote { code: -5, message: "not found".into() })
                        }
                    }
                    "scantxoutset" => Ok(json!({"unspents": []})),
                    "getrawmempool" => {
                        if self.in_mempool {
                            Ok(json!([self.claim_tx["txid"].as_str().unwrap()]))
                        } else {
                            Ok(json!([]))
                        }
                    }
                    "getblock" => {
                        let bh = p[0].as_str().unwrap_or("");
                        let target_bh = format!("{:064x}", 249_998u64);
                        if !self.in_mempool && bh == target_bh {
                            Ok(json!({"tx": [self.claim_tx.clone()]}))
                        } else {
                            Ok(json!({"tx": []}))
                        }
                    }
                    _ => Err(RpcError::Fixture(m.into())),
                }
            }
        }

        // Valid HTLC claim witness: [sig, secret, 0x01, redeem_script]
        let claim_tx = json!({
            "txid": claim_txid_hex,
            "confirmations": 0,
            "vin": [{
                "txid": t2_txid_hex,
                "vout": 0,
                "txinwitness": [
                    "30440220",
                    hex::encode(secret),
                    "01",
                    hex::encode(&redeem_script)
                ]
            }],
            "vout": []
        });

        // Case 1: Unpinned (`funding_txid: None`) + confirmed Alice claim spending T2 in block 249_998!
        let q_unpinned = BtcWatchQuery {
            p2wsh_address: "bcrt1qx".into(),
            redeem_script: redeem_script.clone(),
            hashlock,
            expected_sats: 100_000,
            funding_txid: None,
            funding_vout: None,
            spend_txid: None,
        };
        let rpc_conf = SpentT2CoreRpc { claim_tx: claim_tx.clone(), in_mempool: false };
        let lock_conf = poll_btc_core_rpc(&rpc_conf, &q_unpinned, 1).unwrap().lock;
        assert!(
            matches!(
                lock_conf,
                BtcLockStatus::Claimed {
                    txid,
                    confirmed: true,
                    revealed_secret,
                    preimage_valid: true,
                } if txid == claim_txid && revealed_secret == secret
            ),
            "unpinned Core RPC must recover confirmed claim of T2 via recent block scan; got {lock_conf:?}"
        );

        // Case 2: Pinned to replaced T1 (`-5` missing) + Alice claims T2 in mempool!
        let mut q_rbf = q_unpinned.clone();
        q_rbf.funding_txid = Some("11".repeat(32));
        q_rbf.funding_vout = Some(0);
        let rpc_mp = SpentT2CoreRpc { claim_tx, in_mempool: true };
        let lock_mp = poll_btc_core_rpc(&rpc_mp, &q_rbf, 1).unwrap().lock;
        assert!(
            matches!(
                lock_mp,
                BtcLockStatus::Claimed {
                    txid,
                    confirmed: false,
                    revealed_secret,
                    preimage_valid: true,
                } if txid == claim_txid && revealed_secret == secret
            ),
            "RBF-replaced Core RPC must recover mempool claim of T2; got {lock_mp:?}"
        );
    }
}
