//! The maker reservation ledger (v0.8.0 P0 E3; invariants I2, I3, I9).
//!
//! One JSON file, changed only under its flock (`<ledger>.lock`, [`crate::swapfile::SwapLock`]), written atomically with mode 0600. Every
//! maker swap takes a reservation before it is accepted (`swap-cli maker reserve`) and gives it back when it ends (`swap-cli maker release`).
//! A reservation is refused unless, counting it:
//!
//! - the open swaps stay within `max_open_swaps` (1 in remote Parano1d mode),
//! - the open NOID exposure stays within `max_total_open_noid_micro` (one remote per-swap cap in remote mode),
//! - the NOID that left in the rolling window (open and settled `sell-noid` reservations) stays within `max_rolling_outflow_noid_micro`,
//! - and, in remote mode, the swap is `sell-noid` and within the remote per-swap caps.
//!
//! The limits are copied from the maker config into the ledger when it is created and refreshed on every reserve, so the later re-checks
//! (`swap-cli maker ledger --check`, `swap-cli mm-vault fund-htlc --reservation`) need only the ledger. Gas: each reservation records the gas
//! it set aside and the gas it spent (`--gas-wei`, `--gas-wei-spent`).

use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::config::{MakerAsset, MakerChain, MakerConfig};
use super::pricing::QuoteSide;
use super::remote::{remote_noid_cap_micro, remote_quote_cap, REMOTE_MAX_CONCURRENT_SWAPS};
use crate::parano1d_ext::{atomic_write_0600, read_regular_file_bounded};
use crate::swapfile::SwapLock;

pub const LEDGER_VERSION: u32 = 1;
pub const MAX_LEDGER_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_RESERVATIONS: usize = 4096;
/// Closed reservations older than this are dropped from the file (the rolling window is far shorter).
pub const CLOSED_RETENTION_SECS: u64 = 30 * 86_400;
pub const DEFAULT_OUTFLOW_WINDOW_SECS: u64 = 86_400;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReservationStatus {
    Open,
    Settled,
    Refunded,
    Aborted,
}

impl ReservationStatus {
    pub fn parse_outcome(s: &str) -> Result<Self, String> {
        match s {
            "settled" => Ok(Self::Settled),
            "refunded" => Ok(Self::Refunded),
            "aborted" => Ok(Self::Aborted),
            other => Err(format!("unknown outcome {other:?} (expected settled, refunded or aborted)")),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LedgerLimits {
    pub max_open_swaps: usize,
    pub max_total_open_noid_micro: u64,
    pub max_single_swap_noid_micro: u64,
    pub max_rolling_outflow_noid_micro: u64,
    pub outflow_window_secs: u64,
}

impl LedgerLimits {
    /// From the maker config: the risk limits, and the `mm_vault` period budget as the rolling NOID outflow over one day.
    pub fn from_config(config: &MakerConfig) -> Self {
        Self {
            max_open_swaps: config.risk.max_open_swaps,
            max_total_open_noid_micro: config.risk.max_total_open_noid_micro,
            max_single_swap_noid_micro: config.risk.max_single_swap_noid_micro,
            max_rolling_outflow_noid_micro: config.mm_vault.budget_micronoid,
            outflow_window_secs: DEFAULT_OUTFLOW_WINDOW_SECS,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Reservation {
    pub id: String,
    pub side: QuoteSide,
    pub chain: MakerChain,
    pub asset: MakerAsset,
    pub noid_micro: u64,
    /// Decimal string (u128 base units of `asset`).
    pub quote_units: String,
    pub remote: bool,
    pub created_at: u64,
    pub status: ReservationStatus,
    #[serde(default)]
    pub closed_at: Option<u64>,
    /// Decimal string, wei (or lamports / sats on other chains): gas set aside for this swap.
    pub gas_reserved: String,
    /// Decimal string: gas actually spent, added up by `release --gas-wei-spent`.
    pub gas_spent: String,
}

impl Reservation {
    pub fn quote_units_u128(&self) -> Result<u128, String> {
        parse_u128(&self.quote_units, "quote_units")
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Ledger {
    pub version: u32,
    pub limits: LedgerLimits,
    pub reservations: Vec<Reservation>,
}

/// A request for a new reservation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReserveRequest {
    pub id: String,
    pub side: QuoteSide,
    pub chain: MakerChain,
    pub asset: MakerAsset,
    pub noid_micro: u64,
    pub quote_units: u128,
    pub gas_reserved: u128,
    pub remote: bool,
    pub now: u64,
}

/// Aggregate exposure, as `swap-cli maker ledger` prints it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct LedgerSummary {
    pub open_swaps: usize,
    pub open_noid_micro: u64,
    pub rolling_outflow_noid_micro: u64,
    pub gas_reserved_open: String,
    pub gas_spent_total: String,
    pub limits: LedgerLimits,
}

pub fn parse_u128(s: &str, what: &str) -> Result<u128, String> {
    if s.is_empty() || s.len() > 39 || !s.bytes().all(|b| b.is_ascii_digit()) || (s.len() > 1 && s.starts_with('0')) {
        return Err(format!("{what}: a decimal integer without leading zeros expected"));
    }
    s.parse::<u128>().map_err(|_| format!("{what}: out of range"))
}

pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
}

impl Ledger {
    pub fn new(limits: LedgerLimits) -> Self {
        Self { version: LEDGER_VERSION, limits, reservations: Vec::new() }
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.version != LEDGER_VERSION {
            return Err(format!("ledger version {} is not {LEDGER_VERSION}", self.version));
        }
        if self.reservations.len() > MAX_RESERVATIONS {
            return Err("ledger holds too many reservations".to_string());
        }
        let l = &self.limits;
        if l.max_open_swaps == 0 || l.max_total_open_noid_micro == 0 || l.max_single_swap_noid_micro == 0 || l.outflow_window_secs == 0 {
            return Err("ledger limits must be positive".to_string());
        }
        let mut seen = std::collections::HashSet::new();
        for r in &self.reservations {
            if !valid_id(&r.id) || !seen.insert(r.id.as_str()) {
                return Err(format!("ledger: bad or duplicate reservation id {:?}", r.id));
            }
            r.quote_units_u128()?;
            parse_u128(&r.gas_reserved, "gas_reserved")?;
            parse_u128(&r.gas_spent, "gas_spent")?;
            if (r.status == ReservationStatus::Open) != r.closed_at.is_none() {
                return Err(format!("ledger: reservation {} has an inconsistent closed_at", r.id));
            }
        }
        Ok(())
    }

    pub fn open(&self) -> impl Iterator<Item = &Reservation> {
        self.reservations.iter().filter(|r| r.status == ReservationStatus::Open)
    }

    pub fn open_noid_micro(&self) -> u64 {
        self.open().fold(0u64, |a, r| a.saturating_add(r.noid_micro))
    }

    /// NOID that left (or may still leave) the vault in the window ending at `now`: open and settled sell-noid reservations created in it.
    pub fn rolling_outflow_noid_micro(&self, now: u64) -> u64 {
        let since = now.saturating_sub(self.limits.outflow_window_secs);
        self.reservations
            .iter()
            .filter(|r| r.side == QuoteSide::SellNoid)
            .filter(|r| matches!(r.status, ReservationStatus::Open | ReservationStatus::Settled))
            .filter(|r| r.created_at > since)
            .fold(0u64, |a, r| a.saturating_add(r.noid_micro))
    }

    pub fn summary(&self, now: u64) -> LedgerSummary {
        let gas_open: u128 = self.open().map(|r| parse_u128(&r.gas_reserved, "").unwrap_or(u128::MAX)).fold(0, u128::saturating_add);
        let gas_spent: u128 = self.reservations.iter().map(|r| parse_u128(&r.gas_spent, "").unwrap_or(u128::MAX)).fold(0, u128::saturating_add);
        LedgerSummary {
            open_swaps: self.open().count(),
            open_noid_micro: self.open_noid_micro(),
            rolling_outflow_noid_micro: self.rolling_outflow_noid_micro(now),
            gas_reserved_open: gas_open.to_string(),
            gas_spent_total: gas_spent.to_string(),
            limits: self.limits.clone(),
        }
    }

    /// The aggregate limits with `extra_open` more swaps and `extra_noid` more NOID counted. Used by reserve (with the new swap) and by
    /// every re-check (with nothing extra: the reservation is already in the ledger).
    fn aggregate_problem(&self, remote: bool, extra_open: usize, extra_noid: u64, extra_outflow: u64, now: u64) -> Option<String> {
        let l = &self.limits;
        let max_open = if remote { l.max_open_swaps.min(REMOTE_MAX_CONCURRENT_SWAPS) } else { l.max_open_swaps };
        let open = self.open().count() + extra_open;
        if open > max_open {
            return Some(format!("{open} open swaps would exceed the limit of {max_open}{}", if remote { " (remote Parano1d mode)" } else { "" }));
        }
        let open_noid = u128::from(self.open_noid_micro()) + u128::from(extra_noid);
        let mut max_noid = u128::from(l.max_total_open_noid_micro);
        if remote {
            max_noid = max_noid.min(remote_noid_cap_micro());
        }
        if open_noid > max_noid {
            return Some(format!("open NOID exposure {open_noid} uNOID would exceed {max_noid} uNOID"));
        }
        let outflow = u128::from(self.rolling_outflow_noid_micro(now)) + u128::from(extra_outflow);
        if outflow > u128::from(l.max_rolling_outflow_noid_micro) {
            return Some(format!(
                "rolling NOID outflow {outflow} uNOID over {} s would exceed {} uNOID",
                l.outflow_window_secs, l.max_rolling_outflow_noid_micro
            ));
        }
        None
    }

    fn remote_problem(side: QuoteSide, asset: MakerAsset, noid: u64, quote_units: u128) -> Option<String> {
        if side != QuoteSide::SellNoid {
            return Some("remote Parano1d mode: sell-noid only".to_string());
        }
        if u128::from(noid) > remote_noid_cap_micro() {
            return Some(format!("remote Parano1d mode: {noid} uNOID is above the per-swap cap"));
        }
        let qcap = remote_quote_cap(asset);
        if qcap == 0 || quote_units > qcap {
            return Some(format!("remote Parano1d mode: {quote_units} {} base units is above the per-swap cap ({qcap})", asset.symbol()));
        }
        None
    }

    /// Adds a reservation, or explains why not. An identical open reservation with the same id is accepted again (a retried call).
    pub fn reserve(&mut self, req: &ReserveRequest) -> Result<(), String> {
        if !valid_id(&req.id) {
            return Err("reservation id: 1 to 128 of A-Z a-z 0-9 _ . : -".to_string());
        }
        if let Some(existing) = self.reservations.iter().find(|r| r.id == req.id) {
            let same = existing.status == ReservationStatus::Open
                && existing.side == req.side
                && existing.chain == req.chain
                && existing.asset == req.asset
                && existing.noid_micro == req.noid_micro
                && existing.quote_units == req.quote_units.to_string()
                && existing.remote == req.remote;
            return if same { Ok(()) } else { Err(format!("reservation {} already exists", req.id)) };
        }
        if req.noid_micro == 0 || req.quote_units == 0 {
            return Err("a reservation needs a positive NOID amount and quote amount".to_string());
        }
        if req.noid_micro > self.limits.max_single_swap_noid_micro {
            return Err(format!("{} uNOID is above the per-swap limit of {} uNOID", req.noid_micro, self.limits.max_single_swap_noid_micro));
        }
        if req.remote {
            if let Some(why) = Self::remote_problem(req.side, req.asset, req.noid_micro, req.quote_units) {
                return Err(why);
            }
        }
        let outflow = if req.side == QuoteSide::SellNoid { req.noid_micro } else { 0 };
        if let Some(why) = self.aggregate_problem(req.remote, 1, req.noid_micro, outflow, req.now) {
            return Err(why);
        }
        if self.reservations.len() >= MAX_RESERVATIONS {
            return Err("the ledger is full".to_string());
        }
        self.reservations.push(Reservation {
            id: req.id.clone(),
            side: req.side,
            chain: req.chain,
            asset: req.asset,
            noid_micro: req.noid_micro,
            quote_units: req.quote_units.to_string(),
            remote: req.remote,
            created_at: req.now,
            status: ReservationStatus::Open,
            closed_at: None,
            gas_reserved: req.gas_reserved.to_string(),
            gas_spent: "0".to_string(),
        });
        Ok(())
    }

    /// Closes an open reservation. Releasing again with the same outcome is a no-op; a different outcome is refused.
    pub fn release(&mut self, id: &str, outcome: ReservationStatus, gas_spent: u128, now: u64) -> Result<(), String> {
        if outcome == ReservationStatus::Open {
            return Err("release needs a closing outcome".to_string());
        }
        let r = self.reservations.iter_mut().find(|r| r.id == id).ok_or_else(|| format!("no reservation {id}"))?;
        if r.status != ReservationStatus::Open {
            return if r.status == outcome { Ok(()) } else { Err(format!("reservation {id} is already closed as {:?}", r.status)) };
        }
        let spent = parse_u128(&r.gas_spent, "gas_spent")?.saturating_add(gas_spent);
        r.gas_spent = spent.to_string();
        r.status = outcome;
        r.closed_at = Some(now);
        let cutoff = now.saturating_sub(CLOSED_RETENTION_SECS);
        self.reservations.retain(|r| r.status == ReservationStatus::Open || r.closed_at.is_some_and(|c| c > cutoff));
        Ok(())
    }

    /// The re-check made right before funds move (`mm-vault fund-htlc`, the counter-lock): the reservation is open, the amounts are within
    /// it, and the ledger as a whole is still within its limits (the limits may have been lowered since).
    pub fn recheck(&self, id: &str, noid_micro: Option<u64>, quote_units: Option<u128>, remote_now: bool, now: u64) -> Result<&Reservation, String> {
        let r = self.open().find(|r| r.id == id).ok_or_else(|| format!("no open reservation {id}"))?;
        if let Some(n) = noid_micro {
            if n == 0 || n > r.noid_micro {
                return Err(format!("{n} uNOID is not within reservation {id} ({} uNOID)", r.noid_micro));
            }
        }
        if let Some(q) = quote_units {
            if q == 0 || q > r.quote_units_u128()? {
                return Err(format!("{q} quote base units is not within reservation {id} ({})", r.quote_units));
            }
        }
        let remote = remote_now || r.remote;
        if remote {
            if let Some(why) = Self::remote_problem(r.side, r.asset, r.noid_micro, r.quote_units_u128()?) {
                return Err(why);
            }
        }
        if let Some(why) = self.aggregate_problem(remote, 0, 0, 0, now) {
            return Err(format!("the ledger is over its limits: {why}"));
        }
        Ok(r)
    }
}

/// Reads a ledger file. A missing file is `Ok(None)`.
pub fn load(path: &Path) -> Result<Option<Ledger>, String> {
    match std::fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("ledger: {e}")),
        Ok(_) => {}
    }
    let bytes = read_regular_file_bounded(path, MAX_LEDGER_BYTES)?;
    let ledger: Ledger = serde_json::from_slice(&bytes).map_err(|e| format!("ledger: not a valid ledger file: {e}"))?;
    ledger.validate()?;
    Ok(Some(ledger))
}

pub fn save(path: &Path, ledger: &Ledger) -> Result<(), String> {
    ledger.validate()?;
    let mut bytes = serde_json::to_vec_pretty(ledger).map_err(|e| format!("ledger: {e}"))?;
    bytes.push(b'\n');
    atomic_write_0600(path, &bytes)
}

/// Runs `f` on the ledger under its flock and saves the result when `f` succeeds and `write` is set.
pub fn with_locked<T>(
    path: &Path,
    wait: Duration,
    init: Option<LedgerLimits>,
    write: bool,
    f: impl FnOnce(&mut Ledger) -> Result<T, String>,
) -> Result<T, String> {
    let _lock = SwapLock::acquire(path, wait).map_err(|e| format!("acquire ledger lock: {e}"))?;
    let mut ledger = match (load(path)?, init.clone()) {
        (Some(mut l), Some(limits)) => {
            l.limits = limits;
            l
        }
        (Some(l), None) => l,
        (None, Some(limits)) => Ledger::new(limits),
        (None, None) => return Err("no ledger file yet (the first `swap-cli maker reserve` creates it)".to_string()),
    };
    let out = f(&mut ledger)?;
    if write {
        save(path, &ledger)?;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn limits() -> LedgerLimits {
        LedgerLimits {
            max_open_swaps: 4,
            max_total_open_noid_micro: 10_000_000_000,
            max_single_swap_noid_micro: 5_000_000_000,
            max_rolling_outflow_noid_micro: 12_000_000_000,
            outflow_window_secs: 86_400,
        }
    }

    fn req(id: &str, noid: u64, remote: bool, now: u64) -> ReserveRequest {
        ReserveRequest {
            id: id.to_string(),
            side: QuoteSide::SellNoid,
            chain: MakerChain::EthMainnet,
            asset: MakerAsset::Eth,
            noid_micro: noid,
            quote_units: 10_000_000_000_000_000,
            gas_reserved: 1_000_000_000_000_000,
            remote,
            now,
        }
    }

    #[test]
    fn open_exposure_and_concurrency_limits() {
        let mut l = Ledger::new(limits());
        l.reserve(&req("a", 4_000_000_000, false, 100)).unwrap();
        l.reserve(&req("b", 4_000_000_000, false, 100)).unwrap();
        assert!(l.reserve(&req("c", 3_000_000_000, false, 100)).unwrap_err().contains("open NOID exposure"));
        assert!(l.reserve(&req("c", 6_000_000_000, false, 100)).unwrap_err().contains("per-swap limit"));
        l.reserve(&req("c", 2_000_000_000, false, 100)).unwrap();
        assert_eq!(l.open_noid_micro(), 10_000_000_000);
        l.release("a", ReservationStatus::Refunded, 5, 200).unwrap();
        assert_eq!(l.open().count(), 2);
        l.reserve(&req("d", 10_000, false, 300)).unwrap();
        l.reserve(&req("e", 10_000, false, 300)).unwrap();
        assert!(l.reserve(&req("f", 10_000, false, 300)).unwrap_err().contains("open swaps"));
        l.validate().unwrap();
    }

    #[test]
    fn rolling_outflow_counts_open_and_settled_sells_in_the_window() {
        let mut l = Ledger::new(limits());
        l.reserve(&req("a", 5_000_000_000, false, 1_000)).unwrap();
        l.release("a", ReservationStatus::Settled, 0, 1_100).unwrap();
        l.reserve(&req("b", 5_000_000_000, false, 1_200)).unwrap();
        l.release("b", ReservationStatus::Settled, 0, 1_300).unwrap();
        // 10 of 12 NOID-thousands gone in the window: a 3 000 NOID sell is refused, a refunded one would not have counted
        assert!(l.reserve(&req("c", 3_000_000_000, false, 1_400)).unwrap_err().contains("rolling NOID outflow"));
        l.reserve(&req("c", 2_000_000_000, false, 1_400)).unwrap();
        l.release("c", ReservationStatus::Refunded, 0, 1_500).unwrap();
        assert_eq!(l.rolling_outflow_noid_micro(1_500), 10_000_000_000);
        // after the window the outflow is free again
        l.reserve(&req("d", 3_000_000_000, false, 1_000 + 86_400 + 300)).unwrap();
    }

    #[test]
    fn remote_mode_sell_only_one_swap_one_cap() {
        let mut l = Ledger::new(limits());
        let mut buy = req("b", 1_000_000, true, 10);
        buy.side = QuoteSide::BuyNoid;
        assert!(l.reserve(&buy).unwrap_err().contains("sell-noid only"));
        assert!(l.reserve(&req("big", 2_000_000_001, true, 10)).unwrap_err().contains("per-swap cap"));
        let mut eth_big = req("eb", 1_000_000, true, 10);
        eth_big.quote_units = 100_000_000_000_000_001;
        assert!(l.reserve(&eth_big).unwrap_err().contains("per-swap cap"));
        l.reserve(&req("a", 2_000_000_000, true, 10)).unwrap();
        assert!(l.reserve(&req("a2", 1_000_000, true, 10)).unwrap_err().contains("remote Parano1d mode"));
        // a local reservation is still refused while the ledger is read in remote mode at re-check time
        assert!(l.recheck("a", Some(2_000_000_000), None, true, 11).is_ok());
    }

    #[test]
    fn recheck_refuses_unknown_closed_and_larger_amounts_and_lowered_limits() {
        let mut l = Ledger::new(limits());
        l.reserve(&req("a", 1_000_000_000, false, 10)).unwrap();
        l.reserve(&req("b", 1_000_000_000, false, 10)).unwrap();
        assert!(l.recheck("a", Some(1_000_000_000), Some(1), false, 11).is_ok());
        assert!(l.recheck("a", Some(1_000_000_001), None, false, 11).is_err());
        assert!(l.recheck("a", None, Some(10_000_000_000_000_001), false, 11).is_err());
        assert!(l.recheck("zz", None, None, false, 11).is_err());
        // remote now: two open swaps are over the remote limit of one, so even the first is refused at re-check
        assert!(l.recheck("a", None, None, true, 11).unwrap_err().contains("over its limits"));
        l.limits.max_total_open_noid_micro = 1_500_000_000;
        assert!(l.recheck("a", None, None, false, 11).unwrap_err().contains("over its limits"));
        l.release("b", ReservationStatus::Aborted, 0, 12).unwrap();
        assert!(l.recheck("b", None, None, false, 12).is_err());
        assert!(l.recheck("a", None, None, false, 12).is_ok());
    }

    #[test]
    fn idempotent_reserve_and_release_and_gas_tracking() {
        let mut l = Ledger::new(limits());
        l.reserve(&req("a", 1_000_000, false, 10)).unwrap();
        l.reserve(&req("a", 1_000_000, false, 10)).unwrap();
        assert!(l.reserve(&req("a", 2_000_000, false, 10)).is_err());
        assert_eq!(l.reservations.len(), 1);
        l.release("a", ReservationStatus::Settled, 42, 20).unwrap();
        l.release("a", ReservationStatus::Settled, 42, 21).unwrap();
        assert!(l.release("a", ReservationStatus::Refunded, 0, 21).is_err());
        let s = l.summary(30);
        assert_eq!(s.gas_spent_total, "42");
        assert_eq!(s.open_swaps, 0);
        assert!(l.reserve(&req("bad id", 1, false, 10)).is_err());
        assert!(l.reserve(&req("z", 0, false, 10)).is_err());
    }

    #[test]
    fn locked_file_round_trip() {
        let dir = std::env::temp_dir().join(format!("maker-ledger-test-{}-{}", std::process::id(), line!()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("ledger.json");
        assert!(with_locked(&p, Duration::from_secs(1), None, false, |_| Ok(())).is_err());
        with_locked(&p, Duration::from_secs(1), Some(limits()), true, |l| l.reserve(&req("a", 1_000_000, false, 10))).unwrap();
        let back = load(&p).unwrap().unwrap();
        assert_eq!(back.reservations.len(), 1);
        std::fs::write(&p, b"{\"version\":1}").unwrap();
        assert!(load(&p).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
