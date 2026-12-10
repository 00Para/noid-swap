//! Remote Parano1d mode, decided in Rust (v0.8.0 P0 E3; invariants I2, I3, I9).
//!
//! - **Detection** ([`is_remote_noid_url`]): any Parano1d endpoint whose host is not a loopback name or literal is remote. There is no opt-out
//!   flag, and an address that cannot be parsed counts as remote (fail closed).
//! - **Caps** ([`REMOTE_CAPS`]): the per-swap caps of `ui/app/lib/noidremote.js`, mirrored here. An asset or decimal precision not in the
//!   table has cap 0. `fixtures/maker/remote-caps.json` is the shared table both sides are tested against.
//! - **Policy** ([`enforce_remote_on_report`]): in remote mode the maker quotes `sell-noid` only, with at most one swap open, and the open
//!   NOID exposure plus the new quote never exceeds one per-swap cap. A bad node pair (missing second node, tip skew above
//!   [`crate::maker::MAX_NOID_DUAL_TIP_DIFF`], header or checkpoint mismatch, failed preflight) halts quoting and withdraws every quote, without
//!   counting as an error that would stop `maker run`: active swaps keep being watched, claimed and refunded by the executor.

use std::collections::HashSet;

use super::config::{MakerAsset, MakerMode};
use super::daemon::{MakerTickInputs, MakerTickReport};
use super::pricing::QuoteSide;
use super::state::MakerState;

/// At most this many maker swaps may be open at once while the Parano1d chain is read through remote nodes.
pub const REMOTE_MAX_CONCURRENT_SWAPS: usize = 1;

/// One per-swap cap in base units.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RemoteCap {
    pub asset: &'static str,
    pub decimals: u8,
    pub cap: u128,
}

/// The remote per-swap caps (`noidremote.js` `REMOTE_ASSETS`, including the 18-decimal Binance-Peg stablecoins).
pub const REMOTE_CAPS: &[RemoteCap] = &[
    RemoteCap { asset: "NOID", decimals: 6, cap: 2_000_000_000 },
    RemoteCap { asset: "ETH", decimals: 18, cap: 100_000_000_000_000_000 },
    RemoteCap { asset: "POL", decimals: 18, cap: 500_000_000_000_000_000_000 },
    RemoteCap { asset: "BNB", decimals: 18, cap: 400_000_000_000_000_000 },
    RemoteCap { asset: "SOL", decimals: 9, cap: 1_500_000_000 },
    RemoteCap { asset: "BTC", decimals: 8, cap: 500_000 },
    RemoteCap { asset: "USDC", decimals: 6, cap: 250_000_000 },
    RemoteCap { asset: "USDC", decimals: 18, cap: 250_000_000_000_000_000_000 },
    RemoteCap { asset: "USDT", decimals: 6, cap: 250_000_000 },
    RemoteCap { asset: "USDT", decimals: 18, cap: 250_000_000_000_000_000_000 },
];

/// The cap for `(asset, decimals)`; 0 for anything not in [`REMOTE_CAPS`]. `asset` is matched exactly (upper-case tickers).
pub fn remote_cap(asset: &str, decimals: u8) -> u128 {
    REMOTE_CAPS
        .iter()
        .find(|c| c.asset == asset && c.decimals == decimals)
        .map_or(0, |c| c.cap)
}

/// The remote NOID per-swap cap in micro-NOID.
pub fn remote_noid_cap_micro() -> u128 {
    remote_cap("NOID", 6)
}

/// The remote per-swap cap of a maker quote asset in its base units.
pub fn remote_quote_cap(asset: MakerAsset) -> u128 {
    remote_cap(asset.symbol(), asset.decimals())
}

/// The lower-case host of an `http://` or `https://` URL, read by the same strict parser the transports use
/// ([`crate::watch::http::HttpUrl::parse_web`]: no credentials, no backslash, no junk after an `[ipv6]` literal), without IPv6 brackets
/// or a trailing dot. `None` when that parser refuses the URL.
fn url_host(url: &str) -> Option<String> {
    let parsed = crate::watch::http::HttpUrl::parse_web(url).ok()?;
    // `parse_web` also reads an unbracketed `http://::1:9999` (host `::1`): an IPv6 host counts only when it was written `[...]`
    if parsed.host.contains(':') {
        let authority = url.trim().split_once("://").map_or("", |(_, rest)| rest);
        if !authority.starts_with(&format!("[{}]", parsed.host)) {
            return None;
        }
    }
    let host = parsed.host.trim_start_matches('[').trim_end_matches(']');
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() {
        None
    } else {
        Some(host)
    }
}

fn is_loopback_host(h: &str) -> bool {
    if h == "localhost" || h.ends_with(".localhost") {
        return true;
    }
    h.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

/// True for any Parano1d endpoint that is not on this machine. An address the strict parser refuses (credentials, a backslash, a
/// malformed host) is remote (fail closed): `maker reserve` and `maker ledger --check` decide the remote caps from this alone.
pub fn is_remote_noid_url(url: &str) -> bool {
    url_host(url).is_none_or(|h| !is_loopback_host(&h))
}

/// Remote mode is on when ANY supplied Parano1d endpoint is remote. Offline fixtures are never remote.
pub fn remote_mode(urls: &[Option<&str>]) -> bool {
    urls.iter().flatten().any(|u| is_remote_noid_url(u))
}

/// Why a single quote would break the remote policy, or `None`.
pub fn remote_quote_problem(
    side: QuoteSide,
    asset: MakerAsset,
    noid_micro: u64,
    quote_units: u128,
    open_swaps: usize,
    open_noid_micro: u128,
) -> Option<String> {
    if side != QuoteSide::SellNoid {
        return Some("remote Parano1d mode quotes sell-noid only".to_string());
    }
    if open_swaps >= REMOTE_MAX_CONCURRENT_SWAPS {
        return Some(format!(
            "remote Parano1d mode allows {REMOTE_MAX_CONCURRENT_SWAPS} open swap at a time ({open_swaps} open)"
        ));
    }
    let noid_room = remote_noid_cap_micro().saturating_sub(open_noid_micro);
    if u128::from(noid_micro) > noid_room {
        return Some(format!(
            "remote Parano1d mode: {noid_micro} uNOID is above the remaining per-swap cap ({noid_room} uNOID)"
        ));
    }
    let qcap = remote_quote_cap(asset);
    if qcap == 0 {
        return Some(format!("remote Parano1d mode: no remote cap for {}", asset.symbol()));
    }
    if quote_units > qcap {
        return Some(format!(
            "remote Parano1d mode: {quote_units} {} base units is above the per-swap cap ({qcap})",
            asset.symbol()
        ));
    }
    None
}

/// Applies the remote policy to a finished tick report (and the state's active-quote list, which mirrors it).
///
/// `inputs` is `None` when the tick inputs could not be gathered at all. Returns the ids of the quotes it dropped.
pub fn enforce_remote_on_report(
    report: &mut MakerTickReport,
    inputs: Option<&MakerTickInputs>,
    state: &mut MakerState,
) -> Vec<String> {
    let mut reasons: Vec<String> = Vec::new();
    match inputs {
        None => reasons.push(
            "remote Parano1d mode: the chain could not be read; quoting halted (active swaps keep running)".to_string(),
        ),
        Some(i) => {
            if !i.noid_dual_ok {
                let why = if i.noid_dual_issues.is_empty() {
                    "the two public nodes were not cross-checked".to_string()
                } else {
                    i.noid_dual_issues.join("; ")
                };
                reasons.push(format!(
                    "remote Parano1d mode: bad node pair ({why}); quoting halted, never a single-node fallback (active swaps keep running)"
                ));
            }
            if !i.preflight_ok {
                let why = if i.preflight_issues.is_empty() {
                    "preflight or checkpoint check failed".to_string()
                } else {
                    i.preflight_issues.join("; ")
                };
                reasons.push(format!(
                    "remote Parano1d mode: {why}; quoting halted (active swaps keep running)"
                ));
            }
        }
    }

    if !reasons.is_empty() {
        let dropped: Vec<String> = report.planned_quotes.iter().map(|q| q.quote_id.clone()).collect();
        report.planned_quotes.clear();
        let mut seen: HashSet<String> = report.withdraw_quote_ids.iter().cloned().collect();
        for q in &state.active_quotes {
            if seen.insert(q.quote_id.clone()) {
                report.withdraw_quote_ids.push(q.quote_id.clone());
            }
        }
        state.active_quotes.clear();
        report.halted = true;
        report.live_authorized = false;
        report.mode = MakerMode::DryRun;
        report.halt_reasons.extend(reasons);
        state.last_halt_reason = Some(report.halt_reasons.join("; "));
        return dropped;
    }

    let open_swaps = state.open_swaps.len();
    let open_noid: u128 = state.open_swaps.iter().map(|s| u128::from(s.noid_micro)).sum();
    let mut dropped = Vec::new();
    let mut warnings = Vec::new();
    report.planned_quotes.retain(|q| {
        match remote_quote_problem(q.side, q.asset, q.noid_micro, q.quote_units, open_swaps, open_noid) {
            None => true,
            Some(why) => {
                warnings.push(format!("{}: {why}", q.quote_id));
                dropped.push(q.quote_id.clone());
                false
            }
        }
    });
    if !dropped.is_empty() {
        let drop_set: HashSet<&String> = dropped.iter().collect();
        let mut seen: HashSet<String> = report.withdraw_quote_ids.iter().cloned().collect();
        for q in &state.active_quotes {
            if drop_set.contains(&q.quote_id) && seen.insert(q.quote_id.clone()) {
                report.withdraw_quote_ids.push(q.quote_id.clone());
            }
        }
        state.active_quotes.retain(|q| !drop_set.contains(&q.quote_id));
        report.warnings.extend(warnings);
    }
    dropped
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE: &str = include_str!("../../fixtures/maker/remote-caps.json");

    #[test]
    fn caps_match_the_shared_fixture_both_ways() {
        let v: serde_json::Value = serde_json::from_str(FIXTURE).expect("fixture parses");
        let known = v["known"].as_array().expect("known");
        assert_eq!(known.len(), REMOTE_CAPS.len(), "every Rust cap is in the fixture and vice versa");
        for row in known {
            let asset = row["asset"].as_str().unwrap();
            let decimals = u8::try_from(row["decimals"].as_u64().unwrap()).unwrap();
            let cap: u128 = row["cap"].as_str().unwrap().parse().unwrap();
            assert_eq!(remote_cap(asset, decimals), cap, "{asset}/{decimals}");
        }
        for row in v["unknown"].as_array().expect("unknown") {
            let asset = row["asset"].as_str().unwrap();
            let decimals = u8::try_from(row["decimals"].as_u64().unwrap()).unwrap();
            assert_eq!(remote_cap(asset, decimals), 0, "{asset}/{decimals} must be 0");
        }
        assert_eq!(remote_cap("eth", 18), 0, "tickers are exact upper case");
    }

    #[test]
    fn every_maker_asset_has_a_nonzero_remote_cap() {
        for a in [MakerAsset::Eth, MakerAsset::Usdc, MakerAsset::Usdt, MakerAsset::Sol, MakerAsset::Btc] {
            assert!(remote_quote_cap(a) > 0, "{a:?}");
        }
        assert_eq!(remote_noid_cap_micro(), 2_000_000_000);
        assert_eq!(remote_quote_cap(MakerAsset::Eth), 100_000_000_000_000_000);
        assert_eq!(remote_quote_cap(MakerAsset::Usdc), 250_000_000);
    }

    #[test]
    fn loopback_is_local_everything_else_is_remote() {
        for local in [
            "http://127.0.0.1:9999",
            "http://127.8.9.10/rpc",
            "https://127.0.0.1:443",
            "http://localhost:9999",
            "http://LOCALHOST.:9999",
            "http://node.localhost:1",
            "http://[::1]:9999/x",
            "http://[::1]",
            "HTTP://127.0.0.1",
        ] {
            assert!(!is_remote_noid_url(local), "{local}");
        }
        for remote in [
            "https://rpc1.no1dwallet.tech",
            "http://192.168.1.10:9999",
            "http://10.0.0.1:9999",
            "http://0.0.0.0:9999",
            "http://[::]:9999",
            "http://[fe80::1]:9999",
            "http://127.0.0.1.nip.io:9999",
            "http://localhost.evil.com",
            "http://127.0.0.1@evil.com/",
            "http://::1:9999",
            "http://::1:9999/[::1]",
            "http://::1:9999?x=[::1]",
            "127.0.0.1:9999",
            "",
            "garbage",
            // audit H-1: parser differentials that read as loopback to a naive host splitter
            "https://evil.com\\@127.0.0.1",
            "https://evil.com\\@127.0.0.1:443/rpc",
            "http://evil.com\\@localhost:9999",
            "http://[::1]evil.com",
            "http://[::1]evil.com:9999",
            "http://[::1]:9999@evil.com",
            // any userinfo is refused (and so remote), even when the host after it is loopback
            "http://user:pw@127.0.0.1:9999",
            "http://user@localhost:9999",
            "http://127.0.0.1:9999@127.0.0.1",
            // malformed
            "http://",
            "http://:9999",
            "http://127.0.0.1:0",
            "http://127.0.0.1:99999",
            "http://127.0.0.1:abc",
            "http://[::1",
            "http://[not-ipv6]:9999",
            "http://127.0.0.1:9999#frag",
            "http://127.0.0.1 :9999",
            "ftp://127.0.0.1:9999",
            "ws://localhost:9999",
        ] {
            assert!(is_remote_noid_url(remote), "{remote}");
        }
        assert!(!remote_mode(&[None, None]));
        assert!(!remote_mode(&[Some("http://127.0.0.1:1"), Some("http://localhost:2")]));
        assert!(remote_mode(&[Some("http://127.0.0.1:1"), Some("https://rpc2.example.org")]));
    }

    #[test]
    fn policy_sell_noid_only_one_swap_and_one_cap_of_exposure() {
        let cap = remote_noid_cap_micro();
        let eth = remote_quote_cap(MakerAsset::Eth);
        assert!(remote_quote_problem(QuoteSide::SellNoid, MakerAsset::Eth, 1_000_000, 1, 0, 0).is_none());
        assert!(remote_quote_problem(QuoteSide::BuyNoid, MakerAsset::Eth, 1_000_000, 1, 0, 0).is_some());
        assert!(remote_quote_problem(QuoteSide::SellNoid, MakerAsset::Eth, 1_000_000, 1, 1, 0).is_some());
        assert!(remote_quote_problem(QuoteSide::SellNoid, MakerAsset::Eth, cap as u64, eth, 0, 0).is_none());
        assert!(remote_quote_problem(QuoteSide::SellNoid, MakerAsset::Eth, cap as u64 + 1, 1, 0, 0).is_some());
        assert!(remote_quote_problem(QuoteSide::SellNoid, MakerAsset::Eth, 1, eth + 1, 0, 0).is_some());
        assert!(remote_quote_problem(QuoteSide::SellNoid, MakerAsset::Eth, 2, 1, 0, cap - 1).is_some(), "open exposure counts");
    }
}
