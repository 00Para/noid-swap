//! SafeTrade reference feed parser, bounded HTTP/fixture feeds, circuit breakers,
//! and exact fixed-point (`u64`/`u128`, zero floating-point) indicative quote ladder engine.
//!
//! ## Indicative Quote Semantics
//! [`compute_quote_ladder`] produces **indicative** per-tier quotes (staggered across
//! `tiers_usd_cents`) rather than simultaneously pre-signed binding commitments. Each tier
//! is individually clamped to remaining open capacity, `mm_vault` fee-inclusive budget/reserve,
//! and profile caps. Before locking funds for any accepted swap, the execution layer MUST
//! atomically re-validate remaining open swap count, aggregate open NOID exposure, T9 hashlock
//! non-reuse, and `mm_vault` spend state via [`crate::maker::state::MakerState`].

use std::fmt;
use std::io::{ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Number, Value};

use crate::btc_params::BTC_MAINNET_ENABLED;
use crate::parano1d_ext::{read_regular_file_bounded, redact_url, sha256_hex};
use crate::watch::exec::default_program;
use crate::watch::http::{is_loopback_http, HttpUrl};

use super::config::{MakerAsset, MakerChain, MakerConfig, MarketConfig};
use super::{
    BPS_DENOM, MAX_FUTURE_PRICE_SKEW_SECS, MIN_NOID_DUST_MICRO, NOID_MICRO_SCALE, PRICE_SCALE,
    STABLECOIN_DEPEG_MAX_BPS, USD_CENTS_SCALE,
};

/// Hard response/fixture body cap for reference price payloads (`512 KiB`).
pub const MAX_PRICE_BODY_BYTES: usize = 512 * 1024;

/// Hard header cap for built-in HTTP GET price fetches (`64 KiB`).
const MAX_PRICE_HEADER_BYTES: usize = 64 * 1024;

/// Hard stderr cap when invoking `curl` (`64 KiB`).
const MAX_CURL_STDERR_BYTES: usize = 64 * 1024;

/// Maximum JSON nesting depth allowed when parsing untrusted price payloads.
const MAX_PRICE_JSON_DEPTH: usize = 16;

/// Minimum allowed HTTP price fetch timeout (1 second).
pub const MIN_PRICE_TIMEOUT: Duration = Duration::from_secs(1);

/// Maximum allowed HTTP price fetch timeout (60 seconds).
pub const MAX_PRICE_TIMEOUT: Duration = Duration::from_secs(60);

/// Default HTTP price fetch timeout (10 seconds).
pub const DEFAULT_PRICE_TIMEOUT: Duration = Duration::from_secs(10);

/// Maximum absolute inventory skew shift applied to prices (`2_500 bps` = `25%`).
const MAX_INVENTORY_SKEW_BPS: u32 = 2_500;

/// Minimum bid price multiplier relative to reference mid (`100 bps` = `1%` floor so bid > 0).
const MIN_BID_MULT_BPS: i128 = 100;

/// ETH quote rounding step (`10^12` wei = `0.000001 ETH`, 6 decimal places).
pub const ETH_QUOTE_STEP_WEI: u128 = 1_000_000_000_000;

/// Quote side from the maker's perspective.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum QuoteSide {
    /// Maker buys NOID (pays quote asset ETH/SOL/USDT/USDC, receives NOID).
    BuyNoid,
    /// Maker sells NOID (funds Parano1d NOID from `mm_vault`, receives quote asset).
    SellNoid,
}

impl QuoteSide {
    pub const fn as_str(self) -> &'static str {
        match self {
            QuoteSide::BuyNoid => "buy-noid",
            QuoteSide::SellNoid => "sell-noid",
        }
    }
}

/// Validated bid/ask price pair in fixed-point `PRICE_SCALE` (`1e8`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PricePair {
    pub bid_e8: u128,
    pub ask_e8: u128,
}

impl PricePair {
    /// Validate that `bid_e8 > 0`, `ask_e8 > 0`, and `bid_e8 <= ask_e8`.
    pub fn validate(self) -> Result<(), String> {
        if self.bid_e8 == 0 {
            return Err("price bid must be > 0".to_string());
        }
        if self.ask_e8 == 0 {
            return Err("price ask must be > 0".to_string());
        }
        if self.bid_e8 > self.ask_e8 {
            return Err(format!(
                "inverted price book: bid {} > ask {} (1e8 scale)",
                self.bid_e8, self.ask_e8
            ));
        }
        Ok(())
    }

    /// Construct a validated `PricePair`, rejecting zero bid/ask or inverted `bid > ask`.
    pub fn new(bid_e8: u128, ask_e8: u128) -> Result<Self, String> {
        let pair = Self { bid_e8, ask_e8 };
        pair.validate()?;
        Ok(pair)
    }

    /// Exact `$1.00000000` peg pair.
    pub const fn usd_peg() -> Self {
        Self {
            bid_e8: PRICE_SCALE,
            ask_e8: PRICE_SCALE,
        }
    }

    /// Overflow-free integer midpoint `floor((bid + ask) / 2)`.
    pub const fn mid_e8(self) -> u128 {
        (self.bid_e8 / 2) + (self.ask_e8 / 2) + ((self.bid_e8 % 2 + self.ask_e8 % 2) / 2)
    }

    /// Conservative (rounded-up) bid-ask spread in basis points:
    /// `ceil((ask - bid) * 10_000 / mid)`. Fails closed on zero or inverted books.
    pub fn spread_bps(self) -> Result<u32, String> {
        self.validate()?;
        let mid = self.mid_e8();
        if mid == 0 {
            return Err("price mid is zero".to_string());
        }
        let diff = self.ask_e8 - self.bid_e8;
        let bps = mul_div_u128(diff, BPS_DENOM, mid, true)?;
        u32::try_from(bps).map_err(|_| format!("spread {bps} bps overflows u32"))
    }
}

/// Parsed SafeTrade Peatio v2 ticker for one market.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SafeTradeTicker {
    pub market: String,
    pub at: u64,
    pub bid_e8: u128,
    pub ask_e8: u128,
    pub last_e8: Option<u128>,
}

/// Reference USD prices from SafeTrade (or fixture) in exact `1e8` fixed point.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReferencePrices {
    /// Minimum (oldest) observation timestamp across all included pairs (Unix seconds).
    pub observed_at: u64,
    /// Maximum (newest) observation timestamp across all included pairs (Unix seconds).
    pub max_observed_at: u64,
    pub venue: String,
    pub noid_usd: PricePair,
    pub eth_usd: Option<PricePair>,
    pub sol_usd: Option<PricePair>,
    #[serde(default)]
    pub btc_usd: Option<PricePair>,
    pub usdt_usd: PricePair,
    pub usdc_usd: PricePair,
    /// `true` if `usdt_usd` / `usdtusd` was explicitly present in the feed (not defaulted to `$1.00`).
    #[serde(default)]
    pub usdt_usd_observed: bool,
    /// `true` if `usdc_usd` / `usdcusd` was explicitly present in the feed (not defaulted to `$1.00`).
    #[serde(default)]
    pub usdc_usd_observed: bool,
    /// `true` if USDT-quoted SafeTrade v2 tickers were consumed without an observed `usdtusd` conversion rate.
    #[serde(default)]
    pub usdt_quoted_without_usd_peg: bool,
}

impl ReferencePrices {
    /// Lookup the USD `PricePair` for a quote asset (`None` only if optional `eth_usd`/`sol_usd`/`btc_usd` was omitted).
    pub fn quote_asset_usd(&self, asset: MakerAsset) -> Option<PricePair> {
        match asset {
            MakerAsset::Eth => self.eth_usd,
            MakerAsset::Sol => self.sol_usd,
            MakerAsset::Btc => self.btc_usd,
            MakerAsset::Usdt => Some(self.usdt_usd),
            MakerAsset::Usdc => Some(self.usdc_usd),
        }
    }
}

/// Exact overflow-free integer `floor(a * b / denom)` or `ceil(a * b / denom)` for `u128`.
pub fn mul_div_u128(a: u128, b: u128, denom: u128, round_up: bool) -> Result<u128, String> {
    if denom == 0 {
        return Err("division by zero in mul_div_u128".to_string());
    }
    if a == 0 || b == 0 {
        return Ok(0);
    }
    if let Some(prod) = a.checked_mul(b) {
        return Ok(if round_up {
            prod.div_ceil(denom)
        } else {
            prod / denom
        });
    }

    // Exact 256-bit product `(hi, lo) = a * b` via 64-bit limbs.
    let mask64: u128 = (1u128 << 64) - 1;
    let a_lo = a & mask64;
    let a_hi = a >> 64;
    let b_lo = b & mask64;
    let b_hi = b >> 64;

    let ll = a_lo * b_lo;
    let lh = a_lo * b_hi;
    let hl = a_hi * b_lo;
    let hh = a_hi * b_hi;

    let mid = (ll >> 64) + (lh & mask64) + (hl & mask64);
    let lo = (ll & mask64) | ((mid & mask64) << 64);
    let hi = hh + (lh >> 64) + (hl >> 64) + (mid >> 64);

    if hi >= denom {
        return Err("u128 quotient overflow in mul_div_u128".to_string());
    }

    let mut rem: u128 = hi;
    let mut quot: u128 = 0;
    for bit in (0..128).rev() {
        let carry = rem >> 127;
        rem = (rem << 1) | ((lo >> bit) & 1);
        if carry != 0 || rem >= denom {
            rem = rem.wrapping_sub(denom);
            quot |= 1u128 << bit;
        }
    }
    if round_up && rem != 0 {
        quot = quot
            .checked_add(1)
            .ok_or_else(|| "u128 ceil overflow in mul_div_u128".to_string())?;
    }
    Ok(quot)
}

/// Strictly parse an unsigned base-10 decimal string into fixed-point `PRICE_SCALE` (`1e8`).
///
/// Rejects empty strings, whitespace, signs (`+`/`-`), scientific notation (`e`/`E`),
/// `NaN`/`Inf`, leading/trailing bare dots (`.5`, `5.`), more than 18 total digits,
/// more than 10 integer digits, and any non-zero fractional digit beyond 8 decimal places.
pub fn parse_decimal_e8(raw: &str) -> Result<u128, String> {
    if raw.is_empty() {
        return Err("empty decimal string".to_string());
    }
    if raw.bytes().any(|b| !(b.is_ascii_digit() || b == b'.')) {
        return Err(format!(
            "invalid decimal string {raw:?}: only digits and '.' permitted"
        ));
    }
    let digit_count = raw.bytes().filter(u8::is_ascii_digit).count();
    if digit_count == 0 || digit_count > 18 {
        return Err(format!(
            "decimal string {raw:?} has invalid digit count {digit_count} (must be 1..=18)"
        ));
    }
    let mut parts = raw.split('.');
    let whole_str = parts.next().unwrap_or("");
    let frac_opt = parts.next();
    if parts.next().is_some() {
        return Err(format!("decimal string {raw:?} has multiple decimal points"));
    }
    if whole_str.is_empty() {
        return Err(format!(
            "decimal string {raw:?} must have an integer part before '.'"
        ));
    }
    if whole_str.len() > 10 {
        return Err(format!(
            "decimal string {raw:?} integer part exceeds 10 digits"
        ));
    }
    let whole: u128 = whole_str
        .parse()
        .map_err(|e| format!("invalid integer part in {raw:?}: {e}"))?;

    let frac_scaled: u128 = match frac_opt {
        None => 0,
        Some("") => {
            return Err(format!(
                "decimal string {raw:?} has trailing decimal point with no fractional digits"
            ));
        }
        Some(frac_str) => {
            let trimmed = frac_str.trim_end_matches('0');
            if trimmed.len() > 8 {
                return Err(format!(
                    "decimal string {raw:?} exceeds 8 decimal places of precision (refusing truncation)"
                ));
            }
            if trimmed.is_empty() {
                0
            } else {
                let mut val: u128 = 0;
                for b in trimmed.bytes() {
                    val = val * 10 + u128::from(b - b'0');
                }
                let pow = 8 - trimmed.len();
                for _ in 0..pow {
                    val *= 10;
                }
                val
            }
        }
    };

    whole
        .checked_mul(PRICE_SCALE)
        .and_then(|v| v.checked_add(frac_scaled))
        .ok_or_else(|| format!("decimal string {raw:?} overflows fixed-point u128"))
}

// ---------------------------------------------------------------- Strict duplicate-key-rejecting JSON parser

struct StrictJsonSeed {
    depth: usize,
}

impl<'de> DeserializeSeed<'de> for StrictJsonSeed {
    type Value = Value;

    fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
    where
        D: Deserializer<'de>,
    {
        if self.depth > MAX_PRICE_JSON_DEPTH {
            return Err(de::Error::custom(format!(
                "JSON nesting depth exceeds maximum {MAX_PRICE_JSON_DEPTH}"
            )));
        }
        deserializer.deserialize_any(StrictJsonVisitor { depth: self.depth })
    }
}

struct StrictJsonVisitor {
    depth: usize,
}

impl<'de> Visitor<'de> for StrictJsonVisitor {
    type Value = Value;

    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(
            "a strict JSON value without duplicate keys or JSON floating-point numbers (prices must be decimal strings)",
        )
    }

    fn visit_bool<E>(self, v: bool) -> Result<Value, E> {
        Ok(Value::Bool(v))
    }

    fn visit_i64<E>(self, v: i64) -> Result<Value, E> {
        Ok(Value::Number(Number::from(v)))
    }

    fn visit_u64<E>(self, v: u64) -> Result<Value, E> {
        Ok(Value::Number(Number::from(v)))
    }

    fn visit_str<E>(self, v: &str) -> Result<Value, E> {
        Ok(Value::String(v.to_string()))
    }

    fn visit_string<E>(self, v: String) -> Result<Value, E> {
        Ok(Value::String(v))
    }

    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_seq<A>(self, mut seq: A) -> Result<Value, A::Error>
    where
        A: SeqAccess<'de>,
    {
        let mut items = Vec::new();
        while let Some(elem) = seq.next_element_seed(StrictJsonSeed {
            depth: self.depth + 1,
        })? {
            items.push(elem);
        }
        Ok(Value::Array(items))
    }

    fn visit_map<A>(self, mut map: A) -> Result<Value, A::Error>
    where
        A: MapAccess<'de>,
    {
        let mut out = Map::new();
        while let Some(key) = map.next_key::<String>()? {
            if out.contains_key(&key) {
                return Err(de::Error::custom(format!("duplicate JSON key {key:?}")));
            }
            let val = map.next_value_seed(StrictJsonSeed {
                depth: self.depth + 1,
            })?;
            out.insert(key, val);
        }
        Ok(Value::Object(out))
    }
}

/// Deserialize a JSON string rejecting duplicate object keys recursively and raw JSON floats.
pub(crate) fn parse_strict_json(raw: &str) -> Result<Value, String> {
    let mut de = serde_json::Deserializer::from_str(raw);
    let val = StrictJsonSeed { depth: 0 }
        .deserialize(&mut de)
        .map_err(|e| format!("invalid price JSON: {e}"))?;
    de.end()
        .map_err(|e| format!("trailing data after JSON value: {e}"))?;
    Ok(val)
}

fn parse_price_str_field(obj: &serde_json::Map<String, Value>, key: &str) -> Result<u128, String> {
    match obj.get(key) {
        Some(Value::String(s)) => parse_decimal_e8(s).map_err(|e| format!("{key}: {e}")),
        Some(Value::Number(_)) => Err(format!(
            "{key}: price must be a decimal string (JSON numbers are refused)"
        )),
        Some(_) => Err(format!("{key}: expected decimal string")),
        None => Err(format!("missing required price field {key:?}")),
    }
}

fn parse_pair_object(label: &str, v: &Value) -> Result<PricePair, String> {
    let obj = v
        .as_object()
        .ok_or_else(|| format!("{label}: expected JSON object with bid and ask"))?;
    for k in obj.keys() {
        if !matches!(k.as_str(), "bid" | "ask") {
            return Err(format!("{label}: unknown field {k:?}"));
        }
    }
    let bid_e8 = parse_price_str_field(obj, "bid").map_err(|e| format!("{label}.{e}"))?;
    let ask_e8 = parse_price_str_field(obj, "ask").map_err(|e| format!("{label}.{e}"))?;
    PricePair::new(bid_e8, ask_e8).map_err(|e| format!("{label}: {e}"))
}

/// Convert a USDT-quoted price pair into USD using an observed `usdt_usd` pair with
/// conservative rounding (`bid * usdt_bid` floored, `ask * usdt_ask` ceiled).
fn convert_usdt_pair_to_usd(pair: PricePair, usdt_usd: PricePair) -> Result<PricePair, String> {
    pair.validate()?;
    usdt_usd.validate()?;
    let bid_usd = mul_div_u128(pair.bid_e8, usdt_usd.bid_e8, PRICE_SCALE, false)?;
    let ask_usd = mul_div_u128(pair.ask_e8, usdt_usd.ask_e8, PRICE_SCALE, true)?;
    PricePair::new(bid_usd, ask_usd)
}

/// Parse one SafeTrade Peatio v2 ticker object (`{ "at": u64, "ticker": { "buy": "...", "sell": "...", "last": "..." } }`).
pub fn parse_safetrade_v2_ticker(market: &str, v: &Value) -> Result<SafeTradeTicker, String> {
    let obj = v
        .as_object()
        .ok_or_else(|| format!("{market}: expected SafeTrade v2 ticker JSON object"))?;
    let at = obj
        .get("at")
        .and_then(Value::as_u64)
        .filter(|&t| t > 0)
        .ok_or_else(|| format!("{market}: missing or zero u64 timestamp `at`"))?;
    let ticker = obj
        .get("ticker")
        .and_then(Value::as_object)
        .ok_or_else(|| format!("{market}: missing object field `ticker`"))?;
    let bid_e8 = parse_price_str_field(ticker, "buy").map_err(|e| format!("{market}.{e}"))?;
    let ask_e8 = parse_price_str_field(ticker, "sell").map_err(|e| format!("{market}.{e}"))?;
    let pair = PricePair::new(bid_e8, ask_e8).map_err(|e| format!("{market}: {e}"))?;
    let last_e8 = match ticker.get("last") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let v = parse_decimal_e8(s).map_err(|e| format!("{market}.last: {e}"))?;
            if v == 0 {
                return Err(format!("{market}.last: must be > 0"));
            }
            Some(v)
        }
        Some(Value::Number(_)) => {
            return Err(format!(
                "{market}.last: must be a decimal string (JSON numbers are refused)"
            ));
        }
        Some(_) => return Err(format!("{market}.last: expected decimal string")),
    };
    Ok(SafeTradeTicker {
        market: market.to_string(),
        at,
        bid_e8: pair.bid_e8,
        ask_e8: pair.ask_e8,
        last_e8,
    })
}

/// Parse reference prices from either:
/// 1. Direct structured JSON:
///    `{ "observed_at": u64, "venue": "safetrade", "noid_usd": { "bid": "...", "ask": "..." }, ... }`
/// 2. SafeTrade v2 single-pair ticker (explicit `"market"` required!):
///    `{ "market": "noidusdt", "at": u64, "ticker": { "buy": "...", "sell": "...", "last": "..." } }`
/// 3. SafeTrade v2 multi-pair ticker map:
///    `{ "noidusdt": { "at": u64, "ticker": { ... } }, "ethusdt": ..., "solusdt": ..., "usdtusd": ... }`
///
/// Rejects duplicate JSON keys recursively, raw JSON floating-point numbers, >8 decimal digits,
/// zero prices, and inverted books.
pub fn parse_safetrade_prices_json(raw: &str) -> Result<ReferencePrices, String> {
    if raw.len() > MAX_PRICE_BODY_BYTES {
        return Err(format!(
            "price payload ({} bytes) exceeds maximum ({MAX_PRICE_BODY_BYTES} bytes)",
            raw.len()
        ));
    }
    let val = parse_strict_json(raw)?;
    let obj = val
        .as_object()
        .ok_or_else(|| "price payload must be a JSON object".to_string())?;

    // Format 1: Structured fixture/API JSON.
    if obj.contains_key("observed_at") || obj.contains_key("noid_usd") {
        const ALLOWED: &[&str] = &[
            "observed_at",
            "venue",
            "noid_usd",
            "eth_usd",
            "sol_usd",
            "btc_usd",
            "usdt_usd",
            "usdc_usd",
        ];
        for key in obj.keys() {
            if !ALLOWED.contains(&key.as_str()) {
                return Err(format!("unknown field {key:?} in structured price JSON"));
            }
        }
        let observed_at = obj
            .get("observed_at")
            .and_then(Value::as_u64)
            .filter(|&t| t > 0)
            .ok_or_else(|| "missing or zero u64 field `observed_at`".to_string())?;
        let venue = obj
            .get("venue")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 64 && !s.bytes().any(|b| b < 0x20 || b == 0x7f))
            .ok_or_else(|| "missing or invalid string field `venue`".to_string())?
            .to_string();
        let noid_val = obj
            .get("noid_usd")
            .ok_or_else(|| "missing required object `noid_usd`".to_string())?;
        let noid_usd = parse_pair_object("noid_usd", noid_val)?;
        let eth_usd = match obj.get("eth_usd") {
            None | Some(Value::Null) => None,
            Some(v) => Some(parse_pair_object("eth_usd", v)?),
        };
        let sol_usd = match obj.get("sol_usd") {
            None | Some(Value::Null) => None,
            Some(v) => Some(parse_pair_object("sol_usd", v)?),
        };
        let btc_usd = match obj.get("btc_usd") {
            None | Some(Value::Null) => None,
            Some(v) => Some(parse_pair_object("btc_usd", v)?),
        };
        let (usdt_usd, usdt_usd_observed) = match obj.get("usdt_usd") {
            None | Some(Value::Null) => (PricePair::usd_peg(), false),
            Some(v) => (parse_pair_object("usdt_usd", v)?, true),
        };
        let (usdc_usd, usdc_usd_observed) = match obj.get("usdc_usd") {
            None | Some(Value::Null) => (PricePair::usd_peg(), false),
            Some(v) => (parse_pair_object("usdc_usd", v)?, true),
        };
        return Ok(ReferencePrices {
            observed_at,
            max_observed_at: observed_at,
            venue,
            noid_usd,
            eth_usd,
            sol_usd,
            btc_usd,
            usdt_usd,
            usdc_usd,
            usdt_usd_observed,
            usdc_usd_observed,
            usdt_quoted_without_usd_peg: false,
        });
    }

    // Format 2a: SafeTrade v2 single-pair ticker `{ "market": "noidusdt", "at": u64, "ticker": { ... } }`.
    if obj.contains_key("ticker") && obj.contains_key("at") {
        let market = obj
            .get("market")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                "single-ticker SafeTrade payload requires an explicit `market` field (e.g. \"noidusdt\" or \"noidusd\")"
                    .to_string()
            })?;
        let lower_m = market.to_ascii_lowercase();
        let usdt_quoted = match lower_m.as_str() {
            "noidusdt" | "noid_usdt" => true,
            "noidusd" => false,
            _ => {
                return Err(format!(
                    "single-ticker SafeTrade payload market {market:?} is not a supported NOID/USD(T) pair"
                ));
            }
        };
        let t = parse_safetrade_v2_ticker(&lower_m, &val)?;
        return Ok(ReferencePrices {
            observed_at: t.at,
            max_observed_at: t.at,
            venue: "safetrade".to_string(),
            noid_usd: PricePair::new(t.bid_e8, t.ask_e8)?,
            eth_usd: None,
            sol_usd: None,
            btc_usd: None,
            usdt_usd: PricePair::usd_peg(),
            usdc_usd: PricePair::usd_peg(),
            usdt_usd_observed: false,
            usdc_usd_observed: false,
            usdt_quoted_without_usd_peg: usdt_quoted,
        });
    }

    // Format 2b: SafeTrade v2 all-markets ticker map `{ "noidusdt": {...}, "ethusdt": {...}, ... }`.
    let find_ticker = |keys: &[(&str, bool)]| -> Result<Option<(SafeTradeTicker, bool)>, String> {
        for &(k, is_usdt_quoted) in keys {
            if let Some(v) = obj.get(k) {
                return parse_safetrade_v2_ticker(k, v).map(|t| Some((t, is_usdt_quoted)));
            }
        }
        Ok(None)
    };

    let (noid_ticker, noid_is_usdt) = find_ticker(&[
        ("noidusdt", true),
        ("noid_usdt", true),
        ("noidusd", false),
    ])?
    .ok_or_else(|| "price JSON lacks `noid_usd` or SafeTrade v2 `noidusdt` ticker".to_string())?;

    let mut min_at = noid_ticker.at;
    let mut max_at = noid_ticker.at;
    let mut track_at = |at: u64| {
        min_at = min_at.min(at);
        max_at = max_at.max(at);
    };

    let usdt_ticker = find_ticker(&[("usdtusd", false), ("usdt_usd", false)])?;
    let (usdt_usd, usdt_usd_observed) = match &usdt_ticker {
        Some((t, _)) => {
            track_at(t.at);
            (PricePair::new(t.bid_e8, t.ask_e8)?, true)
        }
        None => (PricePair::usd_peg(), false),
    };

    let mut usdt_quoted_without_usd_peg = false;
    let mut convert_if_usdt = |t: &SafeTradeTicker, is_usdt: bool| -> Result<PricePair, String> {
        let raw_pair = PricePair::new(t.bid_e8, t.ask_e8)?;
        if is_usdt {
            if usdt_usd_observed {
                convert_usdt_pair_to_usd(raw_pair, usdt_usd)
            } else {
                usdt_quoted_without_usd_peg = true;
                Ok(raw_pair)
            }
        } else {
            Ok(raw_pair)
        }
    };

    let noid_usd = convert_if_usdt(&noid_ticker, noid_is_usdt)?;

    let eth_usd = match find_ticker(&[("ethusdt", true), ("eth_usdt", true), ("ethusd", false)])? {
        Some((t, is_usdt)) => {
            track_at(t.at);
            Some(convert_if_usdt(&t, is_usdt)?)
        }
        None => None,
    };
    let sol_usd = match find_ticker(&[("solusdt", true), ("sol_usdt", true), ("solusd", false)])? {
        Some((t, is_usdt)) => {
            track_at(t.at);
            Some(convert_if_usdt(&t, is_usdt)?)
        }
        None => None,
    };
    let btc_usd = match find_ticker(&[("btcusdt", true), ("btc_usdt", true), ("btcusd", false)])? {
        Some((t, is_usdt)) => {
            track_at(t.at);
            Some(convert_if_usdt(&t, is_usdt)?)
        }
        None => None,
    };
    let (usdc_usd, usdc_usd_observed) = match find_ticker(&[
        ("usdcusd", false),
        ("usdcusdt", true),
        ("usdc_usdt", true),
    ])? {
        Some((t, is_usdt)) => {
            track_at(t.at);
            (convert_if_usdt(&t, is_usdt)?, true)
        }
        None => (PricePair::usd_peg(), false),
    };

    Ok(ReferencePrices {
        observed_at: min_at,
        max_observed_at: max_at,
        venue: "safetrade".to_string(),
        noid_usd,
        eth_usd,
        sol_usd,
        btc_usd,
        usdt_usd,
        usdc_usd,
        usdt_usd_observed,
        usdc_usd_observed,
        usdt_quoted_without_usd_peg,
    })
}

/// Abstract reference price feed.
pub trait PriceFeed {
    fn fetch(&self) -> Result<ReferencePrices, String>;
}

/// Offline / recorded fixture price feed (from file or in-memory `ReferencePrices`).
#[derive(Clone, Debug)]
pub struct FixturePriceFeed {
    source: FixtureSource,
}

#[derive(Clone, Debug)]
enum FixtureSource {
    File(PathBuf),
    Inline(ReferencePrices),
}

impl FixturePriceFeed {
    pub fn from_file(path: impl Into<PathBuf>) -> Self {
        Self {
            source: FixtureSource::File(path.into()),
        }
    }

    pub fn from_prices(prices: ReferencePrices) -> Self {
        Self {
            source: FixtureSource::Inline(prices),
        }
    }
}

impl PriceFeed for FixturePriceFeed {
    fn fetch(&self) -> Result<ReferencePrices, String> {
        match &self.source {
            FixtureSource::Inline(p) => Ok(p.clone()),
            FixtureSource::File(path) => {
                let raw = read_regular_file_bounded(path, MAX_PRICE_BODY_BYTES)?;
                let text = std::str::from_utf8(&raw)
                    .map_err(|e| format!("{}: invalid UTF-8: {e}", path.display()))?;
                parse_safetrade_prices_json(text)
                    .map_err(|e| format!("{}: {e}", path.display()))
            }
        }
    }
}

/// Bounded HTTP/HTTPS price feed reusing `crate::watch::http::HttpUrl::parse_web` and
/// plain-HTTP loopback guards (with strict URL redaction in all error paths).
#[derive(Clone, Debug)]
pub struct HttpPriceFeed {
    url: String,
    use_curl: bool,
    curl_path: Option<String>,
    timeout: Duration,
}

impl HttpPriceFeed {
    pub fn new(
        url: &str,
        use_curl: bool,
        curl_path: Option<String>,
        timeout: Duration,
        allow_plain_http: bool,
    ) -> Result<Self, String> {
        let trimmed = url.trim();
        let redacted = redact_url(trimmed);
        if timeout < MIN_PRICE_TIMEOUT || timeout > MAX_PRICE_TIMEOUT {
            return Err(format!(
                "price feed timeout must be between {}s and {}s",
                MIN_PRICE_TIMEOUT.as_secs(),
                MAX_PRICE_TIMEOUT.as_secs()
            ));
        }
        HttpUrl::parse_web(trimmed)
            .map_err(|_| format!("{redacted}: invalid price feed URL (credentials, fragments, whitespace, and control bytes are forbidden)"))?;
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("http://") && !allow_plain_http && !is_loopback_http(trimmed) {
            return Err(format!(
                "{redacted}: plain HTTP to a non-loopback host is refused; use https:// with --transport curl or --allow-plain-http"
            ));
        }
        if lower.starts_with("https://") && !use_curl {
            return Err(format!(
                "{redacted}: https:// price feed requires --transport curl"
            ));
        }
        Ok(Self {
            url: trimmed.to_string(),
            use_curl,
            curl_path,
            timeout,
        })
    }

    pub fn redacted_url(&self) -> String {
        redact_url(&self.url)
    }

    fn fetch_via_curl(&self) -> Result<String, String> {
        let redacted = self.redacted_url();
        let prog = self.curl_path.clone().unwrap_or_else(default_program);
        let secs = self.timeout.as_secs().max(1);
        let mut cmd = Command::new(&prog);
        crate::child_env::apply(&mut cmd);
        cmd.args([
            "-q",
            "-s",
            "-S",
            "--fail-with-body",
            "--proto",
            "=http,https",
            "--proto-redir",
            "=http,https",
            "--max-redirs",
            "0",
            "--globoff",
            "-m",
            &secs.to_string(),
            "--",
            &self.url,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("{redacted}: failed to spawn {prog:?}: {e}"))?;
        let stdout = child.stdout.take().expect("piped stdout");
        let stderr = child.stderr.take().expect("piped stderr");

        let (tx_out, rx_out) = mpsc::channel();
        let (tx_err, rx_err) = mpsc::channel();
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = stdout
                .take((MAX_PRICE_BODY_BYTES + 1) as u64)
                .read_to_end(&mut buf);
            let _ = tx_out.send(buf);
        });
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = stderr
                .take(MAX_CURL_STDERR_BYTES as u64)
                .read_to_end(&mut buf);
            let _ = tx_err.send(buf);
        });

        let deadline = Instant::now() + self.timeout + Duration::from_secs(5);
        let status = loop {
            match child.try_wait() {
                Ok(Some(st)) => break st,
                Ok(None) if Instant::now() >= deadline => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("{redacted}: price feed curl timed out and was killed"));
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(5)),
                Err(e) => return Err(format!("{redacted}: waiting for curl failed: {e}")),
            }
        };

        let out = rx_out
            .recv_timeout(Duration::from_secs(2))
            .unwrap_or_default();
        if out.len() > MAX_PRICE_BODY_BYTES {
            return Err(format!(
                "{redacted}: price feed response exceeded {MAX_PRICE_BODY_BYTES} bytes"
            ));
        }
        let err = rx_err
            .recv_timeout(Duration::from_secs(2))
            .unwrap_or_default();
        if !status.success() {
            let err_clean = scrub_price_err(&String::from_utf8_lossy(&err), &self.url, &redacted);
            return Err(format!(
                "{redacted}: curl exited with {}{}",
                status
                    .code()
                    .map_or_else(|| "signal".to_string(), |c| format!("code {c}")),
                if err_clean.is_empty() {
                    String::new()
                } else {
                    format!(": {err_clean}")
                }
            ));
        }
        String::from_utf8(out).map_err(|_| format!("{redacted}: response body is not valid UTF-8"))
    }

    fn fetch_via_tcp(&self) -> Result<String, String> {
        let redacted = self.redacted_url();
        let parsed = HttpUrl::parse(&self.url)
            .map_err(|_| format!("{redacted}: invalid plain-HTTP price feed URL"))?;
        let deadline = Instant::now() + self.timeout;
        let addrs: Vec<SocketAddr> = (parsed.host.as_str(), parsed.port)
            .to_socket_addrs()
            .map_err(|e| format!("{redacted}: resolve failed: {e}"))?
            .collect();
        let mut stream_opt = None;
        let mut last_err = format!("{redacted}: no address resolved");
        for addr in addrs {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                last_err = format!("{redacted}: connect timed out");
                break;
            }
            match TcpStream::connect_timeout(&addr, left) {
                Ok(s) => {
                    stream_opt = Some(s);
                    break;
                }
                Err(e) => last_err = format!("{redacted}: connect failed: {e}"),
            }
        }
        let mut stream = stream_opt.ok_or(last_err)?;
        let _ = stream.set_nodelay(true);
        let left = deadline
            .saturating_duration_since(Instant::now())
            .max(Duration::from_millis(1));
        stream
            .set_write_timeout(Some(left))
            .map_err(|e| format!("{redacted}: set write timeout: {e}"))?;
        let req = format!(
            "GET {} HTTP/1.1\r\nHost: {}\r\nAccept: application/json\r\nConnection: close\r\n\r\n",
            parsed.path,
            parsed.host_header()
        );
        stream
            .write_all(req.as_bytes())
            .map_err(|e| format!("{redacted}: write failed: {e}"))?;

        let mut buf = Vec::new();
        let fill = |stream: &mut TcpStream, buf: &mut Vec<u8>| -> Result<usize, String> {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(format!("{redacted}: timed out waiting for reply"));
            }
            stream
                .set_read_timeout(Some(left))
                .map_err(|e| format!("{redacted}: set read timeout: {e}"))?;
            let mut chunk = [0u8; 8192];
            loop {
                match stream.read(&mut chunk) {
                    Ok(n) => {
                        buf.extend_from_slice(&chunk[..n]);
                        return Ok(n);
                    }
                    Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                    Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                        return Err(format!("{redacted}: timed out waiting for reply"));
                    }
                    Err(e) => return Err(format!("{redacted}: read failed: {e}")),
                }
            }
        };

        let header_end = loop {
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos;
            }
            if buf.len() > MAX_PRICE_HEADER_BYTES {
                return Err(format!("{redacted}: HTTP response headers exceed 64 KiB"));
            }
            if fill(&mut stream, &mut buf)? == 0 {
                return Err(format!(
                    "{redacted}: connection closed before end of HTTP headers"
                ));
            }
        };
        let header_text = std::str::from_utf8(&buf[..header_end])
            .map_err(|_| format!("{redacted}: non-UTF-8 HTTP headers"))?;
        let mut lines = header_text.split("\r\n");
        let status_line = lines.next().unwrap_or("");
        let mut sp = status_line.splitn(3, ' ');
        let ver = sp.next().unwrap_or("");
        let status: u16 = sp
            .next()
            .and_then(|s| s.parse().ok())
            .ok_or_else(|| format!("{redacted}: malformed HTTP status line"))?;
        if !ver.starts_with("HTTP/1.") {
            return Err(format!("{redacted}: unsupported HTTP version"));
        }
        if status != 200 {
            return Err(format!("{redacted}: HTTP status {status}"));
        }
        let mut content_length: Option<usize> = None;
        let mut chunked = false;
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                let k_low = k.trim().to_ascii_lowercase();
                let v_trim = v.trim();
                if k_low == "content-length" {
                    content_length = Some(
                        v_trim
                            .parse::<usize>()
                            .map_err(|_| format!("{redacted}: invalid Content-Length"))?,
                    );
                } else if k_low == "transfer-encoding"
                    && v_trim.to_ascii_lowercase().contains("chunked")
                {
                    chunked = true;
                }
            }
        }
        buf.drain(..header_end + 4);

        let body = if chunked {
            let mut decoded = Vec::new();
            loop {
                let eol = loop {
                    if let Some(pos) = buf.windows(2).position(|w| w == b"\r\n") {
                        break pos;
                    }
                    if buf.len() > 4096 {
                        return Err(format!("{redacted}: chunk header line too long"));
                    }
                    if fill(&mut stream, &mut buf)? == 0 {
                        return Err(format!("{redacted}: EOF inside chunk header"));
                    }
                };
                let size_line = std::str::from_utf8(&buf[..eol])
                    .map_err(|_| format!("{redacted}: invalid chunk size line"))?;
                let size_hex = size_line.split(';').next().unwrap_or("").trim();
                let size = usize::from_str_radix(size_hex, 16)
                    .map_err(|_| format!("{redacted}: bad chunk size"))?;
                buf.drain(..eol + 2);
                if size == 0 {
                    break;
                }
                if decoded.len().saturating_add(size) > MAX_PRICE_BODY_BYTES {
                    return Err(format!(
                        "{redacted}: price response exceeds {MAX_PRICE_BODY_BYTES} bytes"
                    ));
                }
                while buf.len() < size + 2 {
                    if fill(&mut stream, &mut buf)? == 0 {
                        return Err(format!("{redacted}: EOF inside chunk payload"));
                    }
                }
                if &buf[size..size + 2] != b"\r\n" {
                    return Err(format!("{redacted}: missing CRLF after chunk"));
                }
                decoded.extend_from_slice(&buf[..size]);
                buf.drain(..size + 2);
            }
            decoded
        } else if let Some(len) = content_length {
            if len > MAX_PRICE_BODY_BYTES {
                return Err(format!(
                    "{redacted}: Content-Length {len} exceeds {MAX_PRICE_BODY_BYTES} bytes"
                ));
            }
            while buf.len() < len {
                if fill(&mut stream, &mut buf)? == 0 {
                    return Err(format!("{redacted}: truncated HTTP body"));
                }
            }
            buf.truncate(len);
            buf
        } else {
            loop {
                if buf.len() > MAX_PRICE_BODY_BYTES {
                    return Err(format!(
                        "{redacted}: price response exceeds {MAX_PRICE_BODY_BYTES} bytes"
                    ));
                }
                if fill(&mut stream, &mut buf)? == 0 {
                    break;
                }
            }
            buf
        };

        String::from_utf8(body).map_err(|_| format!("{redacted}: response body is not valid UTF-8"))
    }
}

impl HttpPriceFeed {
    /// The response body as text (bounded like every price fetch), without parsing it.
    pub fn fetch_body(&self) -> Result<String, String> {
        if self.use_curl {
            self.fetch_via_curl()
        } else {
            self.fetch_via_tcp()
        }
    }
}

impl PriceFeed for HttpPriceFeed {
    fn fetch(&self) -> Result<ReferencePrices, String> {
        let body = self.fetch_body()?;
        parse_safetrade_prices_json(&body)
            .map_err(|e| format!("{}: {e}", self.redacted_url()))
    }
}

// ---------------------------------------------------------------- built-in public price sources (v0.8.0 soak decision D1)

/// The SafeTrade NOID/USDT order book, as api.noidium.com republishes it (SafeTrade's own API refuses plain clients).
pub const BUILTIN_NOID_BOOK_URL: &str = "https://api.noidium.com/v1/markets/safetrade/noidusdt/book?limit=1";
/// Kraken's public ticker for ETH/USD, USDT/USD and USDC/USD: what an Ethereum, Base or Arbitrum maker needs.
pub const BUILTIN_KRAKEN_TICKER_URL: &str = "https://api.kraken.com/0/public/Ticker?pair=XETHZUSD,USDTZUSD,USDCUSD";
/// The same with SOL/USD, asked only when a SOL market is enabled (v0.8.0 audit P2-7): Kraken refuses the whole request when one pair
/// is unknown, so a missing, renamed or crossed SOLUSD must never stop a maker that quotes no SOL.
pub const BUILTIN_KRAKEN_TICKER_URL_WITH_SOL: &str =
    "https://api.kraken.com/0/public/Ticker?pair=XETHZUSD,SOLUSD,USDTZUSD,USDCUSD";
/// The NOID book's own timestamp may be at most this old (the engine's price age limit then applies on top).
pub const BUILTIN_MAX_NOID_AGE_S: u64 = 120;
/// A NOID book timestamp at most this far in the future is clock skew, not an error.
pub const BUILTIN_FUTURE_SKEW_S: u64 = 30;

/// `--price-builtin`: no address to find or host. NOID from the SafeTrade NOID/USDT book (via api.noidium.com) converted to USD with
/// Kraken's USDT/USD; ETH, USDT and USDC from Kraken. Bids round down and asks up. Any stale, missing or crossed source is an error,
/// so the engine quotes nothing rather than an old price. The result goes through the same strict structured-price parser as a
/// `--price-url` feed.
pub struct BuiltinPriceFeed {
    book: HttpPriceFeed,
    kraken: HttpPriceFeed,
    now_unix: u64,
    with_sol: bool,
}

impl BuiltinPriceFeed {
    /// `with_sol`: a SOL market is enabled, so SOL/USD is asked for and required (fail closed); otherwise it is not asked for at all.
    pub fn new(use_curl: bool, curl_path: Option<String>, timeout: Duration, now_unix: u64, with_sol: bool) -> Result<Self, String> {
        let kraken_url = if with_sol { BUILTIN_KRAKEN_TICKER_URL_WITH_SOL } else { BUILTIN_KRAKEN_TICKER_URL };
        Ok(Self {
            book: HttpPriceFeed::new(BUILTIN_NOID_BOOK_URL, use_curl, curl_path.clone(), timeout, false)?,
            kraken: HttpPriceFeed::new(kraken_url, use_curl, curl_path, timeout, false)?,
            now_unix,
            with_sol,
        })
    }
}

impl PriceFeed for BuiltinPriceFeed {
    fn fetch(&self) -> Result<ReferencePrices, String> {
        let book = self.book.fetch_body().map_err(|e| format!("built-in NOID price (api.noidium.com): {e}"))?;
        let what = if self.with_sol { "ETH/SOL/USDT/USDC" } else { "ETH/USDT/USDC" };
        let kraken = self.kraken.fetch_body().map_err(|e| format!("built-in {what} prices (api.kraken.com): {e}"))?;
        builtin_prices_from_bodies(&book, &kraken, self.now_unix, self.with_sol)
    }
}

/// A JSON number or numeric string as a plain decimal (`0.27902635`, `"1411.42000"`); never an exponent.
fn builtin_decimal(v: Option<&Value>, what: &str) -> Result<String, String> {
    let raw = match v {
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Number(n)) => match n.as_f64() {
            Some(f) if f.is_finite() && f > 0.0 => format!("{f}"),
            _ => return Err(format!("{what}: not a positive number")),
        },
        _ => return Err(format!("{what}: missing")),
    };
    let ok = !raw.is_empty()
        && raw.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        && raw.bytes().filter(|&b| b == b'.').count() <= 1
        && raw.bytes().any(|b| b.is_ascii_digit() && b != b'0');
    if !ok || raw.len() > 40 {
        return Err(format!("{what}: not a plain positive decimal ({raw:?})"));
    }
    Ok(raw)
}

/// `raw` (a plain decimal) in 1e8 fixed point, rounded down or up past the 8th decimal.
fn builtin_e8(raw: &str, round_up: bool, what: &str) -> Result<u128, String> {
    let (int_part, frac_part) = raw.split_once('.').unwrap_or((raw, ""));
    let int_part = if int_part.is_empty() { "0" } else { int_part };
    let int_digits = int_part.trim_start_matches('0');
    if int_digits.len() > 12 {
        return Err(format!("{what}: {raw} is out of range"));
    }
    let int_v: u128 = if int_digits.is_empty() { 0 } else { int_digits.parse().map_err(|_| format!("{what}: {raw}"))? };
    let mut frac8 = String::with_capacity(8);
    for (i, c) in frac_part.chars().enumerate() {
        if i < 8 {
            frac8.push(c);
        }
    }
    while frac8.len() < 8 {
        frac8.push('0');
    }
    let frac_v: u128 = frac8.parse().map_err(|_| format!("{what}: {raw}"))?;
    let rest_nonzero = frac_part.chars().skip(8).any(|c| c != '0');
    let mut v = int_v * 100_000_000 + frac_v;
    if round_up && rest_nonzero {
        v += 1;
    }
    if v == 0 {
        return Err(format!("{what}: {raw} rounds to zero"));
    }
    Ok(v)
}

fn e8_text(v: u128) -> String {
    format!("{}.{:08}", v / 100_000_000, v % 100_000_000)
}

fn kraken_pair(result: &Map<String, Value>, key: &str) -> Result<(u128, u128), String> {
    let t = result.get(key).and_then(Value::as_object).ok_or_else(|| format!("Kraken has no {key} ticker"))?;
    let first = |side: &str| -> Option<&Value> { t.get(side).and_then(Value::as_array).and_then(|a| a.first()) };
    let bid = builtin_e8(&builtin_decimal(first("b"), &format!("Kraken {key} bid"))?, false, key)?;
    let ask = builtin_e8(&builtin_decimal(first("a"), &format!("Kraken {key} ask"))?, true, key)?;
    if bid > ask {
        return Err(format!("Kraken {key}: the bid is above the ask"));
    }
    Ok((bid, ask))
}

/// The built-in feed's pure half: the two response bodies and the clock in, the strictly parsed prices out. `with_sol`: SOLUSD is
/// required (missing or crossed is an error); without it SOLUSD is not read, even when Kraken sends it, and `sol_usd` is `None`.
pub fn builtin_prices_from_bodies(book_body: &str, kraken_body: &str, now_unix: u64, with_sol: bool) -> Result<ReferencePrices, String> {
    for (name, body) in [("NOID book", book_body), ("Kraken ticker", kraken_body)] {
        if body.len() > MAX_PRICE_BODY_BYTES {
            return Err(format!("built-in {name}: the answer is too large"));
        }
    }
    let book: Value = serde_json::from_str(book_body).map_err(|e| format!("built-in NOID book: not JSON ({e})"))?;
    let book = book.as_object().ok_or_else(|| "built-in NOID book: not a JSON object".to_string())?;
    if book.get("stale") != Some(&Value::Bool(false)) {
        return Err("built-in NOID price: the SafeTrade book is marked stale".to_string());
    }
    let ts = book
        .get("source_ts")
        .or_else(|| book.get("ts"))
        .and_then(Value::as_u64)
        .filter(|&t| t > 0)
        .ok_or_else(|| "built-in NOID price: the book has no timestamp".to_string())?;
    if ts > now_unix.saturating_add(BUILTIN_FUTURE_SKEW_S) {
        return Err(format!("built-in NOID price: the book's time {ts} is ahead of this computer's clock {now_unix}"));
    }
    let age = now_unix.saturating_sub(ts);
    if age > BUILTIN_MAX_NOID_AGE_S {
        return Err(format!("built-in NOID price: the SafeTrade book is {age} s old (limit {BUILTIN_MAX_NOID_AGE_S} s)"));
    }
    let noid_bid_usdt = builtin_e8(&builtin_decimal(book.get("best_bid"), "NOID best bid")?, false, "NOID best bid")?;
    let noid_ask_usdt = builtin_e8(&builtin_decimal(book.get("best_ask"), "NOID best ask")?, true, "NOID best ask")?;
    if noid_bid_usdt >= noid_ask_usdt {
        return Err("built-in NOID price: the SafeTrade book is crossed or empty".to_string());
    }

    let kr: Value = serde_json::from_str(kraken_body).map_err(|e| format!("built-in Kraken ticker: not JSON ({e})"))?;
    let kr = kr.as_object().ok_or_else(|| "built-in Kraken ticker: not a JSON object".to_string())?;
    match kr.get("error").and_then(Value::as_array) {
        Some(errs) if errs.is_empty() => {}
        _ => return Err("built-in Kraken ticker: Kraken answered an error".to_string()),
    }
    let result = kr.get("result").and_then(Value::as_object).ok_or_else(|| "built-in Kraken ticker: no result".to_string())?;
    let (eth_bid, eth_ask) = kraken_pair(result, "XETHZUSD")?;
    if eth_bid >= eth_ask {
        return Err("Kraken XETHZUSD: the book is crossed".to_string());
    }
    let sol = if with_sol {
        let (sol_bid, sol_ask) = kraken_pair(result, "SOLUSD")?;
        if sol_bid >= sol_ask {
            return Err("Kraken SOLUSD: the book is crossed".to_string());
        }
        Some((sol_bid, sol_ask))
    } else {
        None
    };
    let (usdt_bid, usdt_ask) = kraken_pair(result, "USDTZUSD")?;
    let (usdc_bid, usdc_ask) = kraken_pair(result, "USDCUSD")?;

    let noid_bid = mul_div_u128(noid_bid_usdt, usdt_bid, 100_000_000, false)?;
    let noid_ask = mul_div_u128(noid_ask_usdt, usdt_ask, 100_000_000, true)?;
    let pair = |b: u128, a: u128| serde_json::json!({ "bid": e8_text(b), "ask": e8_text(a) });
    let mut doc = serde_json::json!({
        "observed_at": ts.min(now_unix),
        "venue": "safetrade",
        "noid_usd": pair(noid_bid, noid_ask),
        "eth_usd": pair(eth_bid, eth_ask),
        "usdt_usd": pair(usdt_bid, usdt_ask),
        "usdc_usd": pair(usdc_bid, usdc_ask),
    });
    if let Some((sol_bid, sol_ask)) = sol {
        doc["sol_usd"] = pair(sol_bid, sol_ask);
    }
    parse_safetrade_prices_json(&doc.to_string()).map_err(|e| format!("built-in prices: {e}"))
}

fn scrub_price_err(stderr: &str, raw_url: &str, redacted: &str) -> String {
    let mut cleaned = stderr.trim().replace(raw_url, redacted);
    if let Some((_, suffix)) = raw_url.split_once("://") {
        if let Some(pos) = suffix.find(['/', '?']) {
            let tail = &suffix[pos..];
            if tail.len() > 1 {
                cleaned = cleaned.replace(tail, "");
            }
        }
    }
    cleaned
        .chars()
        .map(|c| {
            if c == '\r' || c == '\n' || c == '\t' {
                ' '
            } else if c.is_control() {
                '?'
            } else {
                c
            }
        })
        .collect::<String>()
        .trim()
        .to_string()
}

/// One generated **indicative** quote level in the staggered maker ladder.
///
/// Quotes emitted by [`compute_quote_ladder`] are indicative price/size tiers, not
/// simultaneously pre-signed binding invites; any accepted fill must atomically re-check
/// remaining capacity and `mm_vault` spend state before locking funds.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuoteLevel {
    pub quote_id: String,
    pub chain: MakerChain,
    pub asset: MakerAsset,
    pub side: QuoteSide,
    pub tier_index: usize,
    pub tier_usd_cents: u64,
    /// Effective NOID/USD quote price in `PRICE_SCALE` (`1e8`).
    pub noid_usd_price_e8: u128,
    /// Total applied half-spread (`base_spread_bps + tier_index * tier_spread_step_bps`).
    pub spread_bps: u32,
    /// Applied inventory skew in basis points (`+` raises price when NOID scarce, `-` lowers when NOID abundant).
    pub skew_bps: i32,
    /// Exact NOID leg quantity in micro-NOID (`1e6 = 1 NOID`).
    pub noid_micro: u64,
    /// Exact quote-asset leg quantity in base units (wei / lamports / satoshis / 1e6 stablecoin units).
    pub quote_units: u128,
    /// `true` if the tier was clamped down to obey risk, `mm_vault`, or profile caps.
    pub clamped: bool,
    /// Quote expiration Unix timestamp (seconds).
    pub expires_at: u64,
    /// [v0.8.0 P1-5] Gas (wei) set aside for this swap's own Ethereum transactions, when the gas fee floor applied. Carried into the
    /// reservation (`swap-cli maker reserve --gas-wei`), so the ledger tracks gas per swap.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gas_reserved_wei: Option<String>,
}

/// [v0.8.0 P1-5] An observed Ethereum/L2 gas quote (the larger of the two nodes' `eth_gasPrice`,
/// plus optional live L2 L1-data fee in wei from OP-Stack `GasPriceOracle.getL1Fee` or Arbitrum
/// `NodeInterface.gasEstimateL1Component`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct GasQuote {
    pub gas_price_wei: u128,
    pub observed_at: u64,
    /// Optional live padded L2 L1-data fee in wei (`2x` OP-Stack `getL1Fee` or
    /// `ceil(gasEstimateForL1 * 1.25) * effective_gas_price` on Arbitrum).
    /// When `None` (or below [`maker_eth_l1_data_fee_floor_wei`]), the conservative static L2 floor applies.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub l1_data_fee_wei: Option<u128>,
}

/// A gas price older than this stops quoting on the Ethereum markets (when the cost terms apply).
pub const MAX_GAS_AGE_SECS: u64 = 120;
/// Minimum effective gas price floor on Ethereum L1 (`EthMainnet` / `EthSepolia`: `1 gwei`, matching
/// `eth/scripts/live.js`'s `RESERVE_FLOOR_WEI` / 1 gwei tip floor).
pub const MAKER_ETH_L1_MIN_EFFECTIVE_GAS_PRICE_WEI: u128 = 1_000_000_000;
/// Gas units set aside for a non-Arbitrum native ETH `SellNoid` maker swap: `HTLCPoseidonV2` claim
/// (`POSEIDON_CLAIM_GAS_LIMIT = 1_000_000` in `eth/scripts/live.js`).
pub const MAKER_ETH_NATIVE_SELL_GAS_UNITS: u128 = 1_000_000;
/// Gas units set aside for a non-Arbitrum native ETH `BuyNoid` maker swap: `newLock` (`700_000`)
/// plus worst-case `refund` (`200_000`) per `eth/scripts/live.js`.
pub const MAKER_ETH_NATIVE_BUY_GAS_UNITS: u128 = 900_000;
/// Gas units set aside for a non-Arbitrum ERC-20 (`USDC`/`USDT`) `SellNoid` maker swap:
/// `POSEIDON_ERC20_CLAIM_GAS_LIMIT` (`1_500_000`) + ERC-20 sweep (`300_000`) + ETH sweep (`30_000`) + margin.
pub const MAKER_ETH_ERC20_SELL_GAS_UNITS: u128 = 1_850_000;
/// Gas units set aside for a non-Arbitrum ERC-20 (`USDC`/`USDT`) `BuyNoid` maker swap:
/// `approve` (`200_000`) + `newLock` (`1_000_000`) + `refund` (`300_000`) + ERC-20/ETH sweeps + margin.
pub const MAKER_ETH_ERC20_BUY_GAS_UNITS: u128 = 2_050_000;
/// Gas units set aside for an Arbitrum native ETH `SellNoid` maker swap (includes Nitro sweep headroom).
pub const MAKER_ARBITRUM_NATIVE_SELL_GAS_UNITS: u128 = 2_650_000;
/// Gas units set aside for an Arbitrum native ETH `BuyNoid` maker swap (includes Nitro sweep headroom).
pub const MAKER_ARBITRUM_NATIVE_BUY_GAS_UNITS: u128 = 2_550_000;
/// Gas units set aside for an Arbitrum ERC-20 (`USDC`/`USDT`) `SellNoid` maker swap:
/// `POSEIDON_ERC20_CLAIM_GAS_LIMIT` (`1_500_000`) + `ARBITRUM_SWEEP_GAS_CAP` (`2_000_000`) + ETH sweep + margin.
pub const MAKER_ARBITRUM_ERC20_SELL_GAS_UNITS: u128 = 3_550_000;
/// Gas units set aside for an Arbitrum ERC-20 (`USDC`/`USDT`) `BuyNoid` maker swap:
/// `approve(0)` reset + `approve` (`400_000`) + `newLock` (`1_000_000`) + `refund` (`300_000`) +
/// `ARBITRUM_SWEEP_GAS_CAP` (`2_000_000`) + ETH sweep headroom.
pub const MAKER_ARBITRUM_ERC20_BUY_GAS_UNITS: u128 = 3_750_000;
/// Conservative L1 calldata/blob data fee floor (wei, `0.000025 ETH`) added on L2 EVM chains
/// (`BaseMainnet`, `BaseSepolia`, `ArbitrumMainnet`, `ArbitrumSepolia`) on top of L2 execution gas.
/// Live L2 oracle spikes above this floor still flow straight into `eth_gas_usd_e8` & `gas_reserved_wei`.
pub const MAKER_L2_L1_DATA_FEE_FLOOR_WEI: u128 = 25_000_000_000_000;
/// A tier whose gas would need more than this half-spread is not quoted (uneconomic at the current gas price).
pub const MAX_GAS_FLOOR_BPS: u32 = 1_000;
/// The option premium: the taker holds a free option for the lock window, so every live quote's half-spread carries this much more.
pub const OPTION_PREMIUM_BPS: u32 = 25;

/// Parameterized EVM execution gas units per maker swap by `(chain, asset, side)`.
pub const fn maker_eth_gas_units_per_swap(
    chain: MakerChain,
    asset: MakerAsset,
    side: QuoteSide,
) -> u128 {
    match (chain, asset, side) {
        (
            MakerChain::EthMainnet
            | MakerChain::EthSepolia
            | MakerChain::EthRehearsal
            | MakerChain::BaseMainnet
            | MakerChain::BaseSepolia,
            MakerAsset::Eth,
            QuoteSide::SellNoid,
        ) => MAKER_ETH_NATIVE_SELL_GAS_UNITS,
        (
            MakerChain::EthMainnet
            | MakerChain::EthSepolia
            | MakerChain::EthRehearsal
            | MakerChain::BaseMainnet
            | MakerChain::BaseSepolia,
            MakerAsset::Eth,
            QuoteSide::BuyNoid,
        ) => MAKER_ETH_NATIVE_BUY_GAS_UNITS,
        (
            MakerChain::EthMainnet
            | MakerChain::EthSepolia
            | MakerChain::EthRehearsal
            | MakerChain::BaseMainnet
            | MakerChain::BaseSepolia,
            MakerAsset::Usdc | MakerAsset::Usdt,
            QuoteSide::SellNoid,
        ) => MAKER_ETH_ERC20_SELL_GAS_UNITS,
        (
            MakerChain::EthMainnet
            | MakerChain::EthSepolia
            | MakerChain::EthRehearsal
            | MakerChain::BaseMainnet
            | MakerChain::BaseSepolia,
            MakerAsset::Usdc | MakerAsset::Usdt,
            QuoteSide::BuyNoid,
        ) => MAKER_ETH_ERC20_BUY_GAS_UNITS,
        (
            MakerChain::ArbitrumMainnet | MakerChain::ArbitrumSepolia,
            MakerAsset::Eth,
            QuoteSide::SellNoid,
        ) => MAKER_ARBITRUM_NATIVE_SELL_GAS_UNITS,
        (
            MakerChain::ArbitrumMainnet | MakerChain::ArbitrumSepolia,
            MakerAsset::Eth,
            QuoteSide::BuyNoid,
        ) => MAKER_ARBITRUM_NATIVE_BUY_GAS_UNITS,
        (
            MakerChain::ArbitrumMainnet | MakerChain::ArbitrumSepolia,
            MakerAsset::Usdc | MakerAsset::Usdt,
            QuoteSide::SellNoid,
        ) => MAKER_ARBITRUM_ERC20_SELL_GAS_UNITS,
        (
            MakerChain::ArbitrumMainnet | MakerChain::ArbitrumSepolia,
            MakerAsset::Usdc | MakerAsset::Usdt,
            QuoteSide::BuyNoid,
        ) => MAKER_ARBITRUM_ERC20_BUY_GAS_UNITS,
        _ => 0,
    }
}

/// Conservative L1-data fee floor (wei) added on L2 EVM chains (OP-Stack Base, Arbitrum Nitro).
pub const fn maker_eth_l1_data_fee_floor_wei(chain: MakerChain) -> u128 {
    match chain {
        MakerChain::BaseMainnet
        | MakerChain::BaseSepolia
        | MakerChain::ArbitrumMainnet
        | MakerChain::ArbitrumSepolia => MAKER_L2_L1_DATA_FEE_FLOOR_WEI,
        _ => 0,
    }
}

/// Effective execution gas price (wei) used for maker quote gas floors and reserves:
/// - Applies `1.25x` execution gas-price headroom (`ceil(gas_price_wei * 5 / 4)`), matching `eth/scripts/live.js`
///   `RESERVE_NUM / RESERVE_DEN = 125 / 100`.
/// - Applies a `1 gwei` floor on Ethereum Mainnet (`EthMainnet`), matching `live.js`'s `RESERVE_FLOOR_WEI` / 1 gwei tip floor
///   (Sepolia keeps exact `1.25x` headroom over observed testnet gas so small 5-NOID testnet soak quotes aren't suppressed).
pub fn maker_effective_eth_gas_price_wei(
    chain: MakerChain,
    raw_gas_price_wei: u128,
) -> Result<u128, String> {
    let with_margin = raw_gas_price_wei
        .checked_mul(5)
        .and_then(|v| v.checked_add(3))
        .map(|v| v / 4)
        .ok_or_else(|| "gas price overflow".to_string())?;
    let l1_floor = match chain {
        MakerChain::EthMainnet => MAKER_ETH_L1_MIN_EFFECTIVE_GAS_PRICE_WEI,
        _ => 0,
    };
    Ok(with_margin.max(l1_floor))
}

/// Inputs required by [`compute_quote_ladder`] and [`validate_price_breakers`].
#[derive(Clone, Debug)]
pub struct LadderContext<'a> {
    pub config: &'a MakerConfig,
    pub prices: &'a ReferencePrices,
    pub now_unix: u64,
    pub last_noid_mid_e8: Option<u128>,
    pub last_eth_mid_e8: Option<u128>,
    pub last_sol_mid_e8: Option<u128>,
    pub last_btc_mid_e8: Option<u128>,
    pub current_noid_inventory_micro: u64,
    pub current_open_noid_micro: u64,
    pub vault_remaining_budget_micronoid: u64,
    pub vault_balance_micronoid: u64,
    pub disabled_chains: &'a [MakerChain],
    pub disable_sell_noid: bool,
    /// [v0.8.0 P1-5] The latest observed Ethereum gas price.
    pub eth_gas: Option<GasQuote>,
    /// [v0.8.0 P1-5] Live quoting: the option premium and the gas fee floor apply, and a missing or stale gas price stops quoting on the
    /// Ethereum markets.
    pub cost_terms: bool,
}

impl LadderContext<'_> {
    fn eth_market_active(&self) -> bool {
        self.config
            .markets
            .iter()
            .any(|m| m.enabled && m.chain.is_eth() && !self.disabled_chains.contains(&m.chain))
    }

    /// The gas cost of one maker swap for `(chain, asset, side)` in `(wei, USD 1e8)`, on the ask side
    /// of ETH/USD (the dearer one), applying `1.25x` execution gas headroom (+ `1 gwei` floor on L1)
    /// and the live L2 L1-data fee (floored at `MAKER_L2_L1_DATA_FEE_FLOOR_WEI`) on Base/Arbitrum.
    fn eth_gas_usd_e8(
        &self,
        chain: MakerChain,
        asset: MakerAsset,
        side: QuoteSide,
    ) -> Result<(u128, u128), String> {
        let g = self.eth_gas.ok_or_else(|| "no Ethereum gas price observed".to_string())?;
        let eth = self.prices.eth_usd.ok_or_else(|| "no ETH/USD price for the gas fee floor".to_string())?;
        let gas_units = maker_eth_gas_units_per_swap(chain, asset, side);
        let eff_gas_price_wei = maker_effective_eth_gas_price_wei(chain, g.gas_price_wei)?;
        let exec_wei = eff_gas_price_wei
            .checked_mul(gas_units)
            .ok_or_else(|| "gas cost overflow".to_string())?;
        let l1_floor = maker_eth_l1_data_fee_floor_wei(chain);
        let l1_data_fee_wei = if l1_floor > 0 {
            g.l1_data_fee_wei.unwrap_or(0).max(l1_floor)
        } else {
            0
        };
        let wei = exec_wei
            .checked_add(l1_data_fee_wei)
            .ok_or_else(|| "gas cost overflow".to_string())?;
        let usd_e8 = mul_div_u128(wei, eth.ask_e8, 1_000_000_000_000_000_000, true)?;
        Ok((wei, usd_e8))
    }
}

/// [v0.8.0 P1-5] The smallest half-spread (bps) whose revenue on `notional_usd_e8` covers `gas_usd_e8`, plus one basis point: the NOID
/// amount is rounded down from the tier, so the real notional is a little under it and the revenue must still cover the gas.
pub fn gas_floor_bps(gas_usd_e8: u128, notional_usd_e8: u128) -> Option<u32> {
    if notional_usd_e8 == 0 {
        return None;
    }
    let bps = mul_div_u128(gas_usd_e8, BPS_DENOM, notional_usd_e8, true).ok()?;
    u32::try_from(bps.checked_add(1)?).ok()
}

/// Detailed ladder result including non-fatal suppression/clamping warnings.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LadderOutput {
    pub quotes: Vec<QuoteLevel>,
    pub warnings: Vec<String>,
}

fn check_stablecoin_peg(name: &str, pair: PricePair, breakers: &mut Vec<String>) {
    if let Err(e) = pair.validate() {
        breakers.push(format!("invalid {name} price book: {e}"));
        return;
    }
    let check_point = |which: &str, px: u128, breakers: &mut Vec<String>| {
        let drift = px.abs_diff(PRICE_SCALE);
        match mul_div_u128(drift, BPS_DENOM, PRICE_SCALE, true) {
            Ok(drift_bps) if drift_bps > u128::from(STABLECOIN_DEPEG_MAX_BPS) => {
                breakers.push(format!(
                    "stablecoin depeg breaker tripped: {name}.{which} ({px} e8) drifted {drift_bps} bps from $1.00 (limit {STABLECOIN_DEPEG_MAX_BPS} bps)"
                ));
            }
            Err(e) => breakers.push(format!("stablecoin depeg check overflow for {name}: {e}")),
            _ => {}
        }
    };
    check_point("bid", pair.bid_e8, breakers);
    check_point("ask", pair.ask_e8, breakers);
    check_point("mid", pair.mid_e8(), breakers);
}

fn check_flash_jump(
    name: &str,
    prev_mid_opt: Option<u128>,
    cur_mid: u128,
    max_jump_bps: u32,
    breakers: &mut Vec<String>,
) {
    let Some(prev_mid) = prev_mid_opt else {
        return;
    };
    if prev_mid == 0 {
        breakers.push(format!(
            "invalid zero previous mid-price anchor for {name}"
        ));
        return;
    }
    let diff = cur_mid.abs_diff(prev_mid);
    match mul_div_u128(diff, BPS_DENOM, prev_mid, true) {
        Ok(jump_bps) if jump_bps > u128::from(max_jump_bps) => {
            breakers.push(format!(
                "flash-jump breaker tripped on {name}: mid moved {jump_bps} bps (prev={prev_mid}, cur={cur_mid}, limit={max_jump_bps} bps)"
            ));
        }
        Err(e) => breakers.push(format!("flash-jump calculation overflow on {name}: {e}")),
        _ => {}
    }
}

/// Evaluate all price circuit breakers:
/// 1. Non-zero / non-inverted book validation on every pair.
/// 2. Stale timestamp (`now - min_observed_at`), future timestamp (`max_observed_at > now + 60`),
///    and cross-ticker skew (`max_observed_at - min_observed_at > max_price_age_secs`).
/// 3. Reference bid-ask spread on `noid_usd`, required `eth_usd`/`sol_usd`, and `usdt_usd`/`usdc_usd`.
/// 4. Flash-jump breakers on `noid_usd`, enabled `eth_usd`, and enabled `sol_usd`.
/// 5. Stablecoin depeg breakers (`[0.97, 1.03]`) on `usdt_usd` and `usdc_usd`.
pub fn validate_price_breakers(ctx: &LadderContext<'_>) -> Result<(), Vec<String>> {
    let limits = &ctx.config.risk;
    let feed = ctx.prices;
    let mut breakers = Vec::new();

    // 0. Validate book non-zero & non-inverted invariants on all present pairs.
    if let Err(e) = feed.noid_usd.validate() {
        breakers.push(format!("invalid noid_usd price book: {e}"));
    }
    if let Some(eth) = feed.eth_usd {
        if let Err(e) = eth.validate() {
            breakers.push(format!("invalid eth_usd price book: {e}"));
        }
    }
    if let Some(sol) = feed.sol_usd {
        if let Err(e) = sol.validate() {
            breakers.push(format!("invalid sol_usd price book: {e}"));
        }
    }
    if let Some(btc) = feed.btc_usd {
        if let Err(e) = btc.validate() {
            breakers.push(format!("invalid btc_usd price book: {e}"));
        }
    }
    if let Err(e) = feed.usdt_usd.validate() {
        breakers.push(format!("invalid usdt_usd price book: {e}"));
    }
    if let Err(e) = feed.usdc_usd.validate() {
        breakers.push(format!("invalid usdc_usd price book: {e}"));
    }

    // 0b. [v0.8.0 P1-5] A missing, zero, future or stale gas price stops quoting on the Ethereum markets while the cost terms apply.
    if ctx.cost_terms && ctx.eth_market_active() {
        match ctx.eth_gas {
            None => breakers.push("gas oracle breaker tripped: no Ethereum gas price observed".to_string()),
            Some(g) if g.gas_price_wei == 0 => breakers.push("gas oracle breaker tripped: zero gas price".to_string()),
            Some(g) if g.observed_at > ctx.now_unix.saturating_add(MAX_FUTURE_PRICE_SKEW_SECS) => {
                breakers.push(format!("gas oracle breaker tripped: gas observed_at={} is in the future", g.observed_at));
            }
            Some(g) if ctx.now_unix.saturating_sub(g.observed_at) > MAX_GAS_AGE_SECS => breakers.push(format!(
                "stale gas oracle breaker tripped: gas price age {}s exceeds {MAX_GAS_AGE_SECS}s",
                ctx.now_unix.saturating_sub(g.observed_at)
            )),
            Some(_) => {
                for m in ctx
                    .config
                    .markets
                    .iter()
                    .filter(|m| m.enabled && m.chain.is_eth() && !ctx.disabled_chains.contains(&m.chain))
                {
                    if let Err(e) = ctx.eth_gas_usd_e8(m.chain, m.asset, QuoteSide::SellNoid) {
                        breakers.push(format!("gas oracle breaker tripped: {e}"));
                        break;
                    }
                }
            }
        }
    }

    // 1. Stale-price, future-timestamp (checking max_observed_at!), and cross-ticker skew breakers.
    let min_ts = feed.observed_at;
    let max_ts = feed.max_observed_at;
    if min_ts == 0 || max_ts == 0 {
        breakers.push("invalid zero price observation timestamp".to_string());
    } else if max_ts < min_ts {
        breakers.push(format!(
            "inconsistent price observation timestamps: max_observed_at={max_ts} < observed_at={min_ts}"
        ));
    } else {
        if max_ts > ctx.now_unix.saturating_add(MAX_FUTURE_PRICE_SKEW_SECS) {
            breakers.push(format!(
                "future price timestamp breaker tripped: max_observed_at={max_ts} > now_unix={} + {MAX_FUTURE_PRICE_SKEW_SECS}",
                ctx.now_unix
            ));
        }
        let age = ctx.now_unix.saturating_sub(min_ts);
        if age > limits.max_price_age_secs {
            breakers.push(format!(
                "stale price breaker tripped: price age {age}s exceeds max_price_age_secs {}s",
                limits.max_price_age_secs
            ));
        }
        let skew = max_ts.saturating_sub(min_ts);
        if skew > limits.max_price_age_secs {
            breakers.push(format!(
                "cross-ticker timestamp skew breaker tripped: ticker spread {skew}s exceeds max_price_age_secs {}s",
                limits.max_price_age_secs
            ));
        }
    }

    // 2. Reference bid-ask spread breaker on NOID/USD, required ETH/SOL, and stablecoins.
    if feed.noid_usd.validate().is_ok() {
        match feed.noid_usd.spread_bps() {
            Ok(bps) if bps > limits.max_ref_spread_bps => {
                breakers.push(format!(
                    "reference spread breaker tripped on noid_usd: spread {bps} bps > max_ref_spread_bps {} bps",
                    limits.max_ref_spread_bps
                ));
            }
            Err(e) => breakers.push(format!("invalid noid_usd spread: {e}")),
            _ => {}
        }
    }

    let active_market_uses = |asset: MakerAsset| {
        ctx.config
            .markets
            .iter()
            .any(|m| m.enabled && !ctx.disabled_chains.contains(&m.chain) && m.asset == asset)
    };
    let need_eth = active_market_uses(MakerAsset::Eth);
    let need_sol = active_market_uses(MakerAsset::Sol);
    let need_btc = active_market_uses(MakerAsset::Btc);
    let need_usdt = active_market_uses(MakerAsset::Usdt);
    let need_usdc = active_market_uses(MakerAsset::Usdc);

    if need_eth {
        match feed.eth_usd {
            None => breakers.push("missing eth_usd reference price for enabled ETH market".to_string()),
            Some(eth) if eth.validate().is_ok() => match eth.spread_bps() {
                Ok(bps) if bps > limits.max_ref_spread_bps => {
                    breakers.push(format!(
                        "reference spread breaker tripped on eth_usd: spread {bps} bps > max_ref_spread_bps {} bps",
                        limits.max_ref_spread_bps
                    ));
                }
                Err(e) => breakers.push(format!("invalid eth_usd spread: {e}")),
                _ => {}
            },
            Some(_) => {}
        }
    }
    if need_sol {
        match feed.sol_usd {
            None => breakers.push("missing sol_usd reference price for enabled SOL market".to_string()),
            Some(sol) if sol.validate().is_ok() => match sol.spread_bps() {
                Ok(bps) if bps > limits.max_ref_spread_bps => {
                    breakers.push(format!(
                        "reference spread breaker tripped on sol_usd: spread {bps} bps > max_ref_spread_bps {} bps",
                        limits.max_ref_spread_bps
                    ));
                }
                Err(e) => breakers.push(format!("invalid sol_usd spread: {e}")),
                _ => {}
            },
            Some(_) => {}
        }
    }
    if need_btc {
        match feed.btc_usd {
            None => breakers.push("missing btc_usd reference price for enabled BTC market".to_string()),
            Some(btc) if btc.validate().is_ok() => match btc.spread_bps() {
                Ok(bps) if bps > limits.max_ref_spread_bps => {
                    breakers.push(format!(
                        "reference spread breaker tripped on btc_usd: spread {bps} bps > max_ref_spread_bps {} bps",
                        limits.max_ref_spread_bps
                    ));
                }
                Err(e) => breakers.push(format!("invalid btc_usd spread: {e}")),
                _ => {}
            },
            Some(_) => {}
        }
    }
    if (need_usdt || feed.usdt_usd_observed) && feed.usdt_usd.validate().is_ok() {
        match feed.usdt_usd.spread_bps() {
            Ok(bps) if bps > limits.max_ref_spread_bps => {
                breakers.push(format!(
                    "reference spread breaker tripped on usdt_usd: spread {bps} bps > max_ref_spread_bps {} bps",
                    limits.max_ref_spread_bps
                ));
            }
            Err(e) => breakers.push(format!("invalid usdt_usd spread: {e}")),
            _ => {}
        }
    }
    if (need_usdc || feed.usdc_usd_observed) && feed.usdc_usd.validate().is_ok() {
        match feed.usdc_usd.spread_bps() {
            Ok(bps) if bps > limits.max_ref_spread_bps => {
                breakers.push(format!(
                    "reference spread breaker tripped on usdc_usd: spread {bps} bps > max_ref_spread_bps {} bps",
                    limits.max_ref_spread_bps
                ));
            }
            Err(e) => breakers.push(format!("invalid usdc_usd spread: {e}")),
            _ => {}
        }
    }

    // 3. Flash-jump breakers on NOID/USD, enabled ETH/USD, and enabled SOL/USD.
    if feed.noid_usd.validate().is_ok() {
        check_flash_jump(
            "noid_usd",
            ctx.last_noid_mid_e8,
            feed.noid_usd.mid_e8(),
            limits.max_price_jump_bps,
            &mut breakers,
        );
    }
    if need_eth {
        if let Some(eth) = feed.eth_usd.filter(|p| p.validate().is_ok()) {
            check_flash_jump(
                "eth_usd",
                ctx.last_eth_mid_e8,
                eth.mid_e8(),
                limits.max_price_jump_bps,
                &mut breakers,
            );
        }
    }
    if need_sol {
        if let Some(sol) = feed.sol_usd.filter(|p| p.validate().is_ok()) {
            check_flash_jump(
                "sol_usd",
                ctx.last_sol_mid_e8,
                sol.mid_e8(),
                limits.max_price_jump_bps,
                &mut breakers,
            );
        }
    }
    if need_btc {
        if let Some(btc) = feed.btc_usd.filter(|p| p.validate().is_ok()) {
            check_flash_jump(
                "btc_usd",
                ctx.last_btc_mid_e8,
                btc.mid_e8(),
                limits.max_price_jump_bps,
                &mut breakers,
            );
        }
    }

    // 4. Stablecoin depeg breakers on USDT and USDC (`[0.97, 1.03]`).
    check_stablecoin_peg("usdt_usd", feed.usdt_usd, &mut breakers);
    check_stablecoin_peg("usdc_usd", feed.usdc_usd, &mut breakers);

    if breakers.is_empty() {
        Ok(())
    } else {
        Err(breakers)
    }
}

/// Compute signed inventory skew in basis points.
///
/// - Excess NOID (`current > target`) produces a negative skew (lowers bid & ask to encourage NOID sales).
/// - Scarce NOID (`current < target`) produces a positive skew (raises bid & ask to attract NOID buys).
fn compute_inventory_skew_bps(market: &MarketConfig, current_noid_inventory_micro: u64) -> i32 {
    if market.target_noid_inventory_micro == 0 || market.skew_bps_per_10pct == 0 {
        return 0;
    }
    let target = u128::from(market.target_noid_inventory_micro);
    let current = u128::from(current_noid_inventory_micro);
    let diff = current.abs_diff(target);
    if diff == 0 {
        return 0;
    }
    let raw_mag = mul_div_u128(
        diff,
        10u128.saturating_mul(u128::from(market.skew_bps_per_10pct)),
        target,
        false,
    )
    .unwrap_or(u128::from(MAX_INVENTORY_SKEW_BPS));
    let capped = raw_mag.min(u128::from(MAX_INVENTORY_SKEW_BPS)) as i32;
    if current > target {
        -capped
    } else {
        capped
    }
}

/// Compute exact quote-asset base units from `noid_micro` at `noid_price_e8` and `quote_usd_e8`.
///
/// Conservative rounding:
/// - `BuyNoid` (maker pays quote asset): rounds **DOWN** (`floor`).
/// - `SellNoid` (maker receives quote asset): rounds **UP** (`ceil`).
fn noid_to_quote_units(
    noid_micro: u64,
    noid_price_e8: u128,
    quote_usd_e8: u128,
    asset: MakerAsset,
    side: QuoteSide,
) -> Result<u128, String> {
    let round_up = side == QuoteSide::SellNoid;
    if asset == MakerAsset::Eth {
        let micro_eth = mul_div_u128(u128::from(noid_micro), noid_price_e8, quote_usd_e8, round_up)?;
        return micro_eth
            .checked_mul(ETH_QUOTE_STEP_WEI)
            .ok_or_else(|| "micro_eth * ETH_QUOTE_STEP_WEI overflow".to_string());
    }
    let scale_ratio = asset.unit_scale() / NOID_MICRO_SCALE;
    let noid_scaled = u128::from(noid_micro)
        .checked_mul(scale_ratio)
        .ok_or_else(|| "noid_micro * scale_ratio overflow".to_string())?;
    mul_div_u128(noid_scaled, noid_price_e8, quote_usd_e8, round_up)
}

/// Invert `quote_units` cap back into the largest safe `noid_micro` (`floor`).
fn max_noid_for_quote_cap(
    max_quote_units: u128,
    noid_price_e8: u128,
    quote_usd_e8: u128,
    asset: MakerAsset,
) -> Result<u64, String> {
    let scale_ratio = asset.unit_scale() / NOID_MICRO_SCALE;
    let denom = noid_price_e8
        .checked_mul(scale_ratio)
        .ok_or_else(|| "noid_price_e8 * scale_ratio overflow".to_string())?;
    let noid_u128 = mul_div_u128(max_quote_units, quote_usd_e8, denom, false)?;
    Ok(u64::try_from(noid_u128).unwrap_or(u64::MAX))
}

#[allow(clippy::too_many_arguments)]
fn deterministic_quote_id(
    chain: MakerChain,
    asset: MakerAsset,
    side: QuoteSide,
    tier_index: usize,
    noid_micro: u64,
    quote_units: u128,
    noid_usd_price_e8: u128,
    expires_at: u64,
) -> String {
    let preimage = format!(
        "noid-mm-q2|{}|{}|{}|{tier_index}|{noid_micro}|{quote_units}|{noid_usd_price_e8}|{expires_at}",
        chain.as_str(),
        asset.as_str(),
        side.as_str()
    );
    let digest = sha256_hex(preimage.as_bytes());
    format!(
        "{}-{}-{}-t{}-{}",
        chain.as_str(),
        asset.as_str(),
        side.as_str(),
        tier_index,
        &digest[..12]
    )
}

/// Compute staggered **indicative** bid/ask quotes for all enabled markets, enforcing all price
/// circuit breakers, inventory skew, non-crossing prices, conservative integer rounding,
/// `mm_vault` fee-inclusive budget & reserve caps, profile caps, and dust/rent floors.
///
/// Quotes are indicative (per-tier caps apply independently, not as simultaneously executable
/// pre-signed bundles); execution MUST re-check remaining capacity & vault state per fill.
pub fn compute_quote_ladder(ctx: &LadderContext<'_>) -> Result<Vec<QuoteLevel>, Vec<String>> {
    compute_quote_ladder_detailed(ctx).map(|out| out.quotes)
}

/// Same as [`compute_quote_ladder`], also returning non-fatal tier clamping/suppression warnings.
pub fn compute_quote_ladder_detailed(
    ctx: &LadderContext<'_>,
) -> Result<LadderOutput, Vec<String>> {
    if let Err(e) = ctx.config.validate() {
        return Err(vec![format!("invalid maker config: {e}")]);
    }
    validate_price_breakers(ctx)?;

    let limits = &ctx.config.risk;
    let vault = &ctx.config.mm_vault;
    let noid_mid_e8 = ctx.prices.noid_usd.mid_e8();
    let remaining_open_noid = limits
        .max_total_open_noid_micro
        .saturating_sub(ctx.current_open_noid_micro);
    let vault_sell_cap = vault.max_sell_payout_micronoid(
        ctx.vault_remaining_budget_micronoid,
        ctx.vault_balance_micronoid,
    );
    let expires_at = ctx.now_unix.saturating_add(ctx.config.quote_ttl_secs);

    let mut quotes = Vec::new();
    let mut warnings = Vec::new();

    if ctx.prices.usdt_quoted_without_usd_peg {
        warnings.push(
            "SafeTrade v2 USDT-quoted tickers parsed without an explicit usdtusd peg (defaulted to $1.00)"
                .to_string(),
        );
    }

    for market in &ctx.config.markets {
        if !market.enabled || ctx.disabled_chains.contains(&market.chain) {
            continue;
        }
        if market.chain == MakerChain::BtcMainnet && !BTC_MAINNET_ENABLED {
            return Err(vec![
                "btc-mainnet market refused: Bitcoin mainnet is switched off in this build (btc_params::BTC_MAINNET_ENABLED)".to_string(),
            ]);
        }
        if market.asset == MakerAsset::Usdt && !ctx.prices.usdt_usd_observed {
            warnings.push(format!(
                "market {}/{}: usdt_usd not observed in price feed (defaulted to $1.00)",
                market.chain, market.asset
            ));
        }
        if market.asset == MakerAsset::Usdc && !ctx.prices.usdc_usd_observed {
            warnings.push(format!(
                "market {}/{}: usdc_usd not observed in price feed (defaulted to $1.00)",
                market.chain, market.asset
            ));
        }
        let Some(quote_pair) = ctx.prices.quote_asset_usd(market.asset) else {
            warnings.push(format!(
                "market {}/{}: missing quote USD price; skipping",
                market.chain, market.asset
            ));
            continue;
        };

        let skew_bps = compute_inventory_skew_bps(market, ctx.current_noid_inventory_micro);
        // [E2 / I1] A profile without a NOID cap is refused, never treated as uncapped.
        let Some(profile_max_noid) = market.chain.profile_max_noid_micro() else {
            warnings.push(format!(
                "market {}/{}: the profile has no NOID cap; refusing to quote",
                market.chain, market.asset
            ));
            continue;
        };
        let profile_max_quote = market.chain.profile_max_quote_units(market.asset);
        let min_quote_units = market.chain.min_quote_units(market.asset);
        // [v0.8.0 P1-5] The cost terms: the option premium on every tier, and on Ethereum/L2 the parameterized gas fee floor.
        let premium_bps = if ctx.cost_terms { OPTION_PREMIUM_BPS } else { 0 };

        for side in [QuoteSide::BuyNoid, QuoteSide::SellNoid] {
            if side == QuoteSide::BuyNoid && !market.buy_noid_enabled {
                continue;
            }
            if side == QuoteSide::SellNoid && (!market.sell_noid_enabled || ctx.disable_sell_noid) {
                continue;
            }

            let gas = if ctx.cost_terms && market.chain.is_eth() {
                match ctx.eth_gas_usd_e8(market.chain, market.asset, side) {
                    Ok(g) => Some(g),
                    Err(e) => {
                        warnings.push(format!(
                            "market {}/{} {}: {e}; refusing to quote",
                            market.chain,
                            market.asset,
                            side.as_str()
                        ));
                        continue;
                    }
                }
            } else {
                None
            };

            let mut max_noid_for_side = limits
                .max_single_swap_noid_micro
                .min(remaining_open_noid)
                .min(profile_max_noid);
            if side == QuoteSide::SellNoid {
                max_noid_for_side = max_noid_for_side.min(vault_sell_cap);
            }
            if max_noid_for_side < MIN_NOID_DUST_MICRO {
                warnings.push(format!(
                    "market {}/{} {}: available NOID cap ({max_noid_for_side} μNOID) below dust floor ({MIN_NOID_DUST_MICRO} μNOID); side suppressed",
                    market.chain,
                    market.asset,
                    side.as_str()
                ));
                continue;
            }

            let quote_usd_e8 = match side {
                QuoteSide::BuyNoid => quote_pair.ask_e8,
                QuoteSide::SellNoid => quote_pair.bid_e8,
            };

            let mut last_emitted_noid: Option<u64> = None;

            for (tier_index, &tier_usd_cents) in market.tiers_usd_cents.iter().enumerate() {
                let mut half_spread_bps = market
                    .base_spread_bps
                    .saturating_add((tier_index as u32).saturating_mul(market.tier_spread_step_bps))
                    .saturating_add(premium_bps);
                if let Some((_, gas_usd_e8)) = gas {
                    // tier notional in USD 1e8: cents * 1e6
                    let notional_e8 = u128::from(tier_usd_cents).saturating_mul(PRICE_SCALE / USD_CENTS_SCALE);
                    match gas_floor_bps(gas_usd_e8, notional_e8) {
                        Some(floor) if floor <= MAX_GAS_FLOOR_BPS => half_spread_bps = half_spread_bps.max(floor),
                        _ => {
                            warnings.push(format!(
                                "market {}/{} {} tier {tier_index}: gas would need more than {MAX_GAS_FLOOR_BPS} bps of spread; suppressed",
                                market.chain,
                                market.asset,
                                side.as_str()
                            ));
                            continue;
                        }
                    }
                }

                let min_allowed_skew =
                    MIN_BID_MULT_BPS - (BPS_DENOM as i128) + i128::from(half_spread_bps);
                let eff_skew_bps = i128::from(skew_bps).max(min_allowed_skew);

                let bid_mult_bps = (BPS_DENOM as i128) + eff_skew_bps - i128::from(half_spread_bps);
                let ask_mult_bps = (BPS_DENOM as i128) + eff_skew_bps + i128::from(half_spread_bps);
                if bid_mult_bps <= 0 || ask_mult_bps <= bid_mult_bps {
                    continue;
                }

                let bid_price_e8 =
                    match mul_div_u128(noid_mid_e8, bid_mult_bps as u128, BPS_DENOM, false) {
                        Ok(p) => p,
                        Err(_) => continue,
                    };
                let ask_price_e8 =
                    match mul_div_u128(noid_mid_e8, ask_mult_bps as u128, BPS_DENOM, true) {
                        Ok(p) => p,
                        Err(_) => continue,
                    };
                if bid_price_e8 == 0 || bid_price_e8 >= ask_price_e8 {
                    continue;
                }

                let eff_price_e8 = match side {
                    QuoteSide::BuyNoid => bid_price_e8,
                    QuoteSide::SellNoid => ask_price_e8,
                };

                let scale_cents_to_micro: u128 = (PRICE_SCALE / USD_CENTS_SCALE) * NOID_MICRO_SCALE;
                let target_noid_u128 = match mul_div_u128(
                    u128::from(tier_usd_cents),
                    scale_cents_to_micro,
                    eff_price_e8,
                    false,
                ) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                let mut noid_micro = u64::try_from(target_noid_u128).unwrap_or(u64::MAX);
                let mut clamped = false;

                if noid_micro > max_noid_for_side {
                    noid_micro = max_noid_for_side;
                    clamped = true;
                }
                if noid_micro < MIN_NOID_DUST_MICRO {
                    continue;
                }

                let Ok(mut quote_units) =
                    noid_to_quote_units(noid_micro, eff_price_e8, quote_usd_e8, market.asset, side)
                else {
                    continue;
                };

                if let Some(max_quote) = profile_max_quote {
                    if quote_units > max_quote {
                        let effective_max_quote = if market.asset == MakerAsset::Eth {
                            max_quote - (max_quote % ETH_QUOTE_STEP_WEI)
                        } else {
                            max_quote
                        };
                        let Ok(capped_noid) = max_noid_for_quote_cap(
                            effective_max_quote,
                            eff_price_e8,
                            quote_usd_e8,
                            market.asset,
                        ) else {
                            continue;
                        };
                        noid_micro = capped_noid.min(max_noid_for_side);
                        clamped = true;
                        if noid_micro < MIN_NOID_DUST_MICRO {
                            continue;
                        }
                        let Ok(recomputed) = noid_to_quote_units(
                            noid_micro,
                            eff_price_e8,
                            quote_usd_e8,
                            market.asset,
                            side,
                        ) else {
                            continue;
                        };
                        quote_units = recomputed;
                        if quote_units > max_quote {
                            noid_micro = noid_micro.saturating_sub(1);
                            if noid_micro < MIN_NOID_DUST_MICRO {
                                continue;
                            }
                            let Ok(recomputed2) = noid_to_quote_units(
                                noid_micro,
                                eff_price_e8,
                                quote_usd_e8,
                                market.asset,
                                side,
                            ) else {
                                continue;
                            };
                            quote_units = recomputed2;
                            if quote_units > max_quote {
                                continue;
                            }
                        }
                    }
                }

                if quote_units < min_quote_units {
                    warnings.push(format!(
                        "market {}/{} {} tier {tier_index}: quote_units {quote_units} below floor {min_quote_units}; suppressed",
                        market.chain,
                        market.asset,
                        side.as_str()
                    ));
                    continue;
                }

                // [v0.8.0 P1-5] After clamping, the spread on the real notional must still pay the gas on Ethereum L1
                // (where L1 gas can spike to tens of dollars). On L2s (Base/Arbitrum) and testnets, warn without
                // suppressing so makers who explicitly configure a small per-swap cap (e.g. 5 NOID) can still post offers.
                if let Some((_, gas_usd_e8)) = gas {
                    let notional_e8 = mul_div_u128(u128::from(noid_micro), eff_price_e8, NOID_MICRO_SCALE, false).unwrap_or(0);
                    let revenue_e8 = mul_div_u128(notional_e8, u128::from(half_spread_bps), BPS_DENOM, false).unwrap_or(0);
                    if revenue_e8 < gas_usd_e8 {
                        if matches!(market.chain, MakerChain::EthMainnet) {
                            warnings.push(format!(
                                "market {}/{} {} tier {tier_index}: the clamped quote's spread does not cover gas; suppressed",
                                market.chain,
                                market.asset,
                                side.as_str()
                            ));
                            continue;
                        }
                        warnings.push(format!(
                            "market {}/{} {} tier {tier_index}: the clamped quote's spread is below estimated gas (emitted per maker cap)",
                            market.chain,
                            market.asset,
                            side.as_str()
                        ));
                    }
                }

                if last_emitted_noid.is_some_and(|prev| noid_micro <= prev) {
                    continue;
                }
                last_emitted_noid = Some(noid_micro);

                let quote_id = deterministic_quote_id(
                    market.chain,
                    market.asset,
                    side,
                    tier_index,
                    noid_micro,
                    quote_units,
                    eff_price_e8,
                    expires_at,
                );

                quotes.push(QuoteLevel {
                    quote_id,
                    chain: market.chain,
                    asset: market.asset,
                    side,
                    tier_index,
                    tier_usd_cents,
                    noid_usd_price_e8: eff_price_e8,
                    spread_bps: half_spread_bps,
                    skew_bps: eff_skew_bps as i32,
                    noid_micro,
                    quote_units,
                    clamped,
                    expires_at,
                    gas_reserved_wei: gas.map(|(wei, _)| wei.to_string()),
                });
            }
        }
    }

    Ok(LadderOutput { quotes, warnings })
}

/// Convenience helper for loading a fixture file directly into [`ReferencePrices`].
pub fn load_price_fixture(path: &Path) -> Result<ReferencePrices, String> {
    FixturePriceFeed::from_file(path).fetch()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::btc_params::BTC_SIGNET;

    const SPEND_HEX: &str = "1111111111111111111111111111111111111111111111111111111111111111";
    const RECOV_HEX: &str = "2222222222222222222222222222222222222222222222222222222222222222";
    const NOW: u64 = 1_760_000_000;

    fn btc_signet_cfg() -> MakerConfig {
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
        .unwrap()
    }

    fn eth_sepolia_cfg() -> MakerConfig {
        let mut cfg = MakerConfig::default_single_market(
            MakerChain::EthSepolia,
            MakerAsset::Eth,
            SPEND_HEX.to_string(),
            RECOV_HEX.to_string(),
            None,
            300_000,
            2_880,
            100_000_000_000,
            20_000_000_000,
            26_500,
            1_000_000,
            300_000 + 2_880 * 30,
            26_500,
            100_000_000_000,
        )
        .unwrap();
        cfg.markets[0].buy_noid_enabled = false;
        cfg.markets[0].sell_noid_enabled = true;
        cfg.markets[0].skew_bps_per_10pct = 0;
        cfg.markets[0].base_spread_bps = 50;
        cfg.markets[0].tier_spread_step_bps = 0;
        cfg.markets[0].tiers_usd_cents = vec![1_000, 100_000]; // $10, $1,000
        cfg
    }

    fn eth_prices() -> ReferencePrices {
        ReferencePrices {
            observed_at: NOW - 5,
            max_observed_at: NOW - 5,
            venue: "safetrade".to_string(),
            noid_usd: PricePair::new(100_000_000, 100_000_000).unwrap(),          // $1.00
            eth_usd: Some(PricePair::new(300_000_000_000, 300_000_000_000).unwrap()), // $3,000
            sol_usd: None,
            btc_usd: None,
            usdt_usd: PricePair::usd_peg(),
            usdc_usd: PricePair::usd_peg(),
            usdt_usd_observed: true,
            usdc_usd_observed: true,
            usdt_quoted_without_usd_peg: false,
        }
    }

    fn eth_ctx<'a>(cfg: &'a MakerConfig, prices: &'a ReferencePrices, gas: Option<GasQuote>, cost_terms: bool) -> LadderContext<'a> {
        LadderContext {
            config: cfg,
            prices,
            now_unix: NOW,
            last_noid_mid_e8: None,
            last_eth_mid_e8: None,
            last_sol_mid_e8: None,
            last_btc_mid_e8: None,
            current_noid_inventory_micro: 100_000_000_000,
            current_open_noid_micro: 0,
            vault_remaining_budget_micronoid: 100_000_000_000,
            vault_balance_micronoid: 101_000_000_000,
            disabled_chains: &[],
            disable_sell_noid: false,
            eth_gas: gas,
            cost_terms,
        }
    }

    #[test]
    fn v080_gas_floor_and_option_premium_raise_the_spread_and_suppress_uneconomic_tiers() {
        let mut cfg = MakerConfig::default_single_market(
            MakerChain::EthMainnet,
            MakerAsset::Eth,
            SPEND_HEX.to_string(),
            RECOV_HEX.to_string(),
            None,
            300_000,
            2_880,
            100_000_000_000,
            20_000_000_000,
            26_500,
            1_000_000,
            300_000 + 2_880 * 30,
            26_500,
            100_000_000_000,
        )
        .unwrap();
        cfg.markets[0].buy_noid_enabled = false;
        cfg.markets[0].sell_noid_enabled = true;
        cfg.markets[0].skew_bps_per_10pct = 0;
        cfg.markets[0].base_spread_bps = 50;
        cfg.markets[0].tier_spread_step_bps = 0;
        cfg.markets[0].tiers_usd_cents = vec![5_000, 10_000, 50_000]; // $50, $100, $500
        cfg.validate().unwrap();
        let prices = eth_prices(); // NOID = $1, ETH = $3,000
        let tier = |o: &LadderOutput, c: u64| o.quotes.iter().find(|q| q.tier_usd_cents == c).cloned();
        let gas = |gwei_hundredths: u128| GasQuote {
            gas_price_wei: gwei_hundredths * 10_000_000,
            observed_at: NOW - 10,
            l1_data_fee_wei: None,
        };

        let plain = compute_quote_ladder_detailed(&eth_ctx(&cfg, &prices, None, false)).unwrap();
        assert!(plain.quotes.iter().all(|q| q.spread_bps == 50 && q.gas_reserved_wei.is_none()));

        // 0.02 gwei on EthMainnet hits the 1 gwei L1 floor:
        // 1 gwei * 1,000,000 (native ETH SellNoid) = 0.001 ETH = $3.00 of gas:
        // $50 -> 600 + 1 = 601 bps; $100 -> 300 + 1 = 301 bps; $500 -> 61 bps < (50 + 25 = 75): option premium applies
        let out = compute_quote_ladder_detailed(&eth_ctx(&cfg, &prices, Some(gas(2)), true)).unwrap();
        let fifty = tier(&out, 5_000).unwrap_or_else(|| panic!("{:?} {:?}", out.quotes, out.warnings));
        assert_eq!(fifty.spread_bps, 601);
        assert_eq!(tier(&out, 10_000).unwrap().spread_bps, 301);
        assert_eq!(tier(&out, 50_000).unwrap().spread_bps, 75);
        assert_eq!(fifty.gas_reserved_wei.as_deref(), Some("1000000000000000"));
        assert!(fifty.noid_usd_price_e8 > tier(&plain, 5_000).unwrap().noid_usd_price_e8);

        // 2.00 gwei * 1.25x headroom = 2.5 gwei -> 2.5 gwei * 1,000,000 = 0.0025 ETH = $7.50:
        // $50 would need 1,501 bps (> 1,000): suppressed; $100 needs 750 + 1 = 751; $500 needs 150 + 1 = 151
        let out2 = compute_quote_ladder_detailed(&eth_ctx(&cfg, &prices, Some(gas(200)), true)).unwrap();
        assert!(tier(&out2, 5_000).is_none());
        assert!(out2.warnings.iter().any(|w| w.contains("gas would need more than")), "{:?}", out2.warnings);
        assert_eq!(tier(&out2, 10_000).unwrap_or_else(|| panic!("{:?} {:?}", out2.quotes, out2.warnings)).spread_bps, 751);
        assert_eq!(tier(&out2, 50_000).unwrap().spread_bps, 151);
        assert_eq!(tier(&out2, 10_000).unwrap().gas_reserved_wei.as_deref(), Some("2500000000000000"));

        // Verify EthMainnet enforces the 1 gwei L1 floor, while EthSepolia and L2 chains apply exact 1.25x headroom.
        assert_eq!(
            maker_effective_eth_gas_price_wei(MakerChain::EthMainnet, 20_000_000).unwrap(),
            MAKER_ETH_L1_MIN_EFFECTIVE_GAS_PRICE_WEI
        );
        assert_eq!(
            maker_effective_eth_gas_price_wei(MakerChain::EthSepolia, 20_000_000).unwrap(),
            25_000_000
        );
        assert_eq!(
            maker_effective_eth_gas_price_wei(MakerChain::BaseMainnet, 10_000_001).unwrap(),
            12_500_002
        );
    }

    #[test]
    fn v080_h1_mainnet_gas_units_per_asset_and_side_suppress_uneconomic_tiers() {
        let prices = eth_prices(); // NOID = $1, ETH = $3,000, USDC = $1
        let gas_10_gwei = GasQuote {
            gas_price_wei: 10_000_000_000, // 10 gwei -> 12.5 gwei with 1.25x headroom
            observed_at: NOW - 5,
            l1_data_fee_wei: None,
        };

        let make_mainnet_cfg = |asset: MakerAsset| {
            let mut cfg = MakerConfig::default_single_market(
                MakerChain::EthMainnet,
                asset,
                SPEND_HEX.to_string(),
                RECOV_HEX.to_string(),
                None,
                300_000,
                2_880,
                100_000_000_000,
                20_000_000_000,
                26_500,
                1_000_000,
                300_000 + 2_880 * 30,
                26_500,
                100_000_000_000,
            )
            .unwrap();
            cfg.markets[0].buy_noid_enabled = true;
            cfg.markets[0].sell_noid_enabled = true;
            cfg.markets[0].skew_bps_per_10pct = 0;
            cfg.markets[0].base_spread_bps = 50;
            cfg.markets[0].tier_spread_step_bps = 0;
            cfg.markets[0].tiers_usd_cents = vec![10_000, 50_000, 100_000]; // $100, $500, $1,000
            cfg.validate().unwrap();
            cfg
        };

        // 1. Native ETH on EthMainnet at 10 gwei (effective 12.5 gwei) / $3,000 ETH:
        //    SellNoid: 1_000_000 * 12.5 gwei = 0.0125 ETH  = $37.50 -> $100 suppressed (3751 bps > 1000), $500 -> 751 bps
        //    BuyNoid:    900_000 * 12.5 gwei = 0.01125 ETH = $33.75 -> $100 suppressed (3376 bps > 1000), $500 -> 676 bps
        let eth_cfg = make_mainnet_cfg(MakerAsset::Eth);
        let eth_out = compute_quote_ladder_detailed(&eth_ctx(&eth_cfg, &prices, Some(gas_10_gwei), true)).unwrap();
        assert!(
            !eth_out.quotes.iter().any(|q| q.tier_usd_cents == 10_000),
            "both $100 ETH tiers must be suppressed at 10 gwei: {:?}",
            eth_out.quotes
        );
        let eth_sell_500 = eth_out
            .quotes
            .iter()
            .find(|q| q.side == QuoteSide::SellNoid && q.tier_usd_cents == 50_000)
            .expect("expected $500 ETH SellNoid tier");
        assert_eq!(eth_sell_500.spread_bps, 751);
        assert_eq!(eth_sell_500.gas_reserved_wei.as_deref(), Some("12500000000000000"));
        let eth_buy_500 = eth_out
            .quotes
            .iter()
            .find(|q| q.side == QuoteSide::BuyNoid && q.tier_usd_cents == 50_000)
            .expect("expected $500 ETH BuyNoid tier");
        assert_eq!(eth_buy_500.spread_bps, 676);
        assert_eq!(eth_buy_500.gas_reserved_wei.as_deref(), Some("11250000000000000"));

        // 2. ERC-20 USDC on EthMainnet at 10 gwei (effective 12.5 gwei) / $3,000 ETH:
        //    SellNoid: 1_850_000 * 12.5 gwei = 0.023125 ETH = $69.375 -> $100 & $500 suppressed, $1,000 -> 695 bps
        //    BuyNoid:  2_050_000 * 12.5 gwei = 0.025625 ETH = $76.875 -> $100 & $500 suppressed, $1,000 -> 770 bps
        let usdc_cfg = make_mainnet_cfg(MakerAsset::Usdc);
        let usdc_out = compute_quote_ladder_detailed(&eth_ctx(&usdc_cfg, &prices, Some(gas_10_gwei), true)).unwrap();
        assert!(
            !usdc_out.quotes.iter().any(|q| q.tier_usd_cents == 10_000 || q.tier_usd_cents == 50_000),
            "both $100 and $500 USDC tiers must be suppressed at 10 gwei: {:?}",
            usdc_out.quotes
        );
        let usdc_sell_1000 = usdc_out
            .quotes
            .iter()
            .find(|q| q.side == QuoteSide::SellNoid && q.tier_usd_cents == 100_000)
            .expect("expected $1,000 USDC SellNoid tier");
        assert_eq!(usdc_sell_1000.spread_bps, 695);
        assert_eq!(usdc_sell_1000.gas_reserved_wei.as_deref(), Some("23125000000000000"));
        let usdc_buy_1000 = usdc_out
            .quotes
            .iter()
            .find(|q| q.side == QuoteSide::BuyNoid && q.tier_usd_cents == 100_000)
            .expect("expected $1,000 USDC BuyNoid tier");
        assert_eq!(usdc_buy_1000.spread_bps, 770);
        assert_eq!(usdc_buy_1000.gas_reserved_wei.as_deref(), Some("25625000000000000"));
    }

    #[test]
    fn v080_h1_l2_base_and_arbitrum_include_l1_data_fee_overhead() {
        // Direct matrix parity checks against eth/scripts/live.js & evm-chains.js (ARBITRUM_SWEEP_GAS_CAP = 2M).
        for chain in [
            MakerChain::EthMainnet,
            MakerChain::EthSepolia,
            MakerChain::EthRehearsal,
            MakerChain::BaseMainnet,
            MakerChain::BaseSepolia,
        ] {
            assert_eq!(maker_eth_gas_units_per_swap(chain, MakerAsset::Eth, QuoteSide::SellNoid), 1_000_000);
            assert_eq!(maker_eth_gas_units_per_swap(chain, MakerAsset::Eth, QuoteSide::BuyNoid), 900_000);
            assert_eq!(maker_eth_gas_units_per_swap(chain, MakerAsset::Usdc, QuoteSide::SellNoid), 1_850_000);
            assert_eq!(maker_eth_gas_units_per_swap(chain, MakerAsset::Usdt, QuoteSide::SellNoid), 1_850_000);
            assert_eq!(maker_eth_gas_units_per_swap(chain, MakerAsset::Usdc, QuoteSide::BuyNoid), 2_050_000);
            assert_eq!(maker_eth_gas_units_per_swap(chain, MakerAsset::Usdt, QuoteSide::BuyNoid), 2_050_000);
        }
        for chain in [MakerChain::ArbitrumMainnet, MakerChain::ArbitrumSepolia] {
            assert_eq!(maker_eth_gas_units_per_swap(chain, MakerAsset::Eth, QuoteSide::SellNoid), 2_650_000);
            assert_eq!(maker_eth_gas_units_per_swap(chain, MakerAsset::Eth, QuoteSide::BuyNoid), 2_550_000);
            assert_eq!(maker_eth_gas_units_per_swap(chain, MakerAsset::Usdc, QuoteSide::SellNoid), 3_550_000);
            assert_eq!(maker_eth_gas_units_per_swap(chain, MakerAsset::Usdt, QuoteSide::SellNoid), 3_550_000);
            assert_eq!(maker_eth_gas_units_per_swap(chain, MakerAsset::Usdc, QuoteSide::BuyNoid), 3_750_000);
            assert_eq!(maker_eth_gas_units_per_swap(chain, MakerAsset::Usdt, QuoteSide::BuyNoid), 3_750_000);
        }
        assert_eq!(MAKER_L2_L1_DATA_FEE_FLOOR_WEI, 25_000_000_000_000);
        assert_eq!(maker_eth_l1_data_fee_floor_wei(MakerChain::EthMainnet), 0);
        assert_eq!(maker_eth_l1_data_fee_floor_wei(MakerChain::BaseMainnet), 25_000_000_000_000);
        assert_eq!(maker_eth_l1_data_fee_floor_wei(MakerChain::BaseSepolia), 25_000_000_000_000);
        assert_eq!(maker_eth_l1_data_fee_floor_wei(MakerChain::ArbitrumMainnet), 25_000_000_000_000);
        assert_eq!(maker_eth_l1_data_fee_floor_wei(MakerChain::ArbitrumSepolia), 25_000_000_000_000);

        let prices = eth_prices(); // NOID = $1, ETH = $3,000, USDC = $1
        let gas_001_gwei = GasQuote {
            gas_price_wei: 10_000_000, // 0.01 gwei L2 execution gas -> 0.0125 gwei (12.5e6 wei) with 1.25x headroom
            observed_at: NOW - 5,
            l1_data_fee_wei: None,
        };

        // L1 data floor = 25e12 wei (0.000025 ETH = $0.075) on Base & Arbitrum.
        let cases = [
            // BaseMainnet:
            // Native ETH: exec = 12.5e12 / 11.25e12 + L1 floor 25e12 = 37.5e12 ($0.1125 -> 114 bps) / 36.25e12 ($0.10875 -> 110 bps)
            (MakerChain::BaseMainnet, MakerAsset::Eth, "37500000000000", 114u32, "36250000000000", 110u32),
            // ERC-20 USDC: exec = 23.125e12 / 25.625e12 + L1 floor 25e12 = 48.125e12 ($0.144375 -> 146 bps) / 50.625e12 ($0.151875 -> 153 bps)
            (MakerChain::BaseMainnet, MakerAsset::Usdc, "48125000000000", 146u32, "50625000000000", 153u32),
            // ArbitrumMainnet (includes 2M Arbitrum sweep gas cap -> 2.65M/2.55M native, 3.55M/3.75M ERC-20):
            // Native ETH: exec = 33.125e12 / 31.875e12 + L1 floor 25e12 = 58.125e12 ($0.174375 -> 176 bps) / 56.875e12 ($0.170625 -> 172 bps)
            (MakerChain::ArbitrumMainnet, MakerAsset::Eth, "58125000000000", 176u32, "56875000000000", 172u32),
            // ERC-20 USDC: exec = 44.375e12 / 46.875e12 + L1 floor 25e12 = 69.375e12 ($0.208125 -> 210 bps) / 71.875e12 ($0.215625 -> 217 bps)
            (MakerChain::ArbitrumMainnet, MakerAsset::Usdc, "69375000000000", 210u32, "71875000000000", 217u32),
        ];

        for (chain, asset, sell_expected_wei, sell_expected_bps, buy_expected_wei, buy_expected_bps) in cases {
            let mut cfg = MakerConfig::default_single_market(
                chain,
                asset,
                SPEND_HEX.to_string(),
                RECOV_HEX.to_string(),
                None,
                300_000,
                2_880,
                100_000_000_000,
                20_000_000_000,
                26_500,
                1_000_000,
                300_000 + 2_880 * 30,
                26_500,
                100_000_000_000,
            )
            .unwrap();
            cfg.markets[0].buy_noid_enabled = true;
            cfg.markets[0].sell_noid_enabled = true;
            cfg.markets[0].skew_bps_per_10pct = 0;
            cfg.markets[0].base_spread_bps = 50;
            cfg.markets[0].tier_spread_step_bps = 0;
            cfg.markets[0].tiers_usd_cents = vec![1_000]; // $10
            cfg.validate().unwrap();

            let out = compute_quote_ladder_detailed(&eth_ctx(&cfg, &prices, Some(gas_001_gwei), true)).unwrap();
            let sell = out
                .quotes
                .iter()
                .find(|q| q.side == QuoteSide::SellNoid)
                .unwrap_or_else(|| panic!("missing SellNoid for {chain}/{asset}: {:?}", out.warnings));
            assert_eq!(sell.gas_reserved_wei.as_deref(), Some(sell_expected_wei), "{chain}/{asset} sell gas");
            assert_eq!(sell.spread_bps, sell_expected_bps, "{chain}/{asset} sell spread");

            let buy = out
                .quotes
                .iter()
                .find(|q| q.side == QuoteSide::BuyNoid)
                .unwrap_or_else(|| panic!("missing BuyNoid for {chain}/{asset}: {:?}", out.warnings));
            assert_eq!(buy.gas_reserved_wei.as_deref(), Some(buy_expected_wei), "{chain}/{asset} buy gas");
            assert_eq!(buy.spread_bps, buy_expected_bps, "{chain}/{asset} buy spread");
        }

        // Live L2 L1-data fee spike (0.0008 ETH = 800e12 wei > 250e12 floor) flows straight into
        // eth_gas_usd_e8 & gas_reserved_wei on Base and Arbitrum, while below-floor oracle values
        // remain clamped at MAKER_L2_L1_DATA_FEE_FLOOR_WEI.
        let gas_spike = GasQuote {
            gas_price_wei: 10_000_000, // effective 12.5e6 wei
            observed_at: NOW - 5,
            l1_data_fee_wei: Some(800_000_000_000_000), // 0.0008 ETH
        };
        let gas_below_floor = GasQuote {
            gas_price_wei: 10_000_000,
            observed_at: NOW - 5,
            l1_data_fee_wei: Some(5_000_000_000_000), // 0.000005 ETH < 0.000025 ETH floor
        };
        for (chain, asset, spike_sell_wei, spike_buy_wei) in [
            (MakerChain::BaseMainnet, MakerAsset::Eth, "812500000000000", "811250000000000"),
            (MakerChain::ArbitrumMainnet, MakerAsset::Usdc, "844375000000000", "846875000000000"),
        ] {
            let mut cfg = MakerConfig::default_single_market(
                chain,
                asset,
                SPEND_HEX.to_string(),
                RECOV_HEX.to_string(),
                None,
                300_000,
                2_880,
                100_000_000_000,
                20_000_000_000,
                26_500,
                1_000_000,
                300_000 + 2_880 * 30,
                26_500,
                100_000_000_000,
            )
            .unwrap();
            cfg.markets[0].buy_noid_enabled = true;
            cfg.markets[0].sell_noid_enabled = true;
            cfg.markets[0].skew_bps_per_10pct = 0;
            cfg.markets[0].base_spread_bps = 50;
            cfg.markets[0].tier_spread_step_bps = 0;
            cfg.markets[0].tiers_usd_cents = vec![5_000]; // $50
            cfg.validate().unwrap();

            let out_spike = compute_quote_ladder_detailed(&eth_ctx(&cfg, &prices, Some(gas_spike), true)).unwrap();
            let sell = out_spike.quotes.iter().find(|q| q.side == QuoteSide::SellNoid).unwrap();
            let buy = out_spike.quotes.iter().find(|q| q.side == QuoteSide::BuyNoid).unwrap();
            assert_eq!(sell.gas_reserved_wei.as_deref(), Some(spike_sell_wei));
            assert_eq!(buy.gas_reserved_wei.as_deref(), Some(spike_buy_wei));

            let out_floor = compute_quote_ladder_detailed(&eth_ctx(&cfg, &prices, Some(gas_below_floor), true)).unwrap();
            let sell_f = out_floor.quotes.iter().find(|q| q.side == QuoteSide::SellNoid).unwrap();
            assert!(
                sell_f.gas_reserved_wei.as_deref().unwrap().parse::<u128>().unwrap() >= MAKER_L2_L1_DATA_FEE_FLOOR_WEI
            );
        }
        // Small maker-capped L2 quote (5 NOID at 0.50% margin on Arbitrum) is emitted with a warning instead of suppressed.
        let mut small_arb = MakerConfig::default_single_market(
            MakerChain::ArbitrumMainnet,
            MakerAsset::Eth,
            SPEND_HEX.to_string(),
            RECOV_HEX.to_string(),
            None,
            300_000,
            2_880,
            6_000_000, // 6 NOID budget
            5_000_000, // 5 NOID per-swap cap
            26_500,
            100_000,
            300_000 + 2_880,
            26_500,
            6_000_000,
        )
        .unwrap();
        small_arb.markets[0].buy_noid_enabled = false;
        small_arb.markets[0].sell_noid_enabled = true;
        small_arb.markets[0].base_spread_bps = 50;
        small_arb.risk.max_single_swap_noid_micro = 5_000_000;
        small_arb.risk.max_total_open_noid_micro = 6_000_000;
        small_arb.validate().unwrap();
        let small_ctx = LadderContext {
            config: &small_arb,
            prices: &prices,
            now_unix: NOW,
            last_noid_mid_e8: None,
            last_eth_mid_e8: None,
            last_sol_mid_e8: None,
            last_btc_mid_e8: None,
            current_noid_inventory_micro: 6_000_000,
            current_open_noid_micro: 0,
            vault_remaining_budget_micronoid: 6_000_000,
            vault_balance_micronoid: 6_000_000,
            disabled_chains: &[],
            disable_sell_noid: false,
            eth_gas: Some(gas_001_gwei),
            cost_terms: true,
        };
        let small_out = compute_quote_ladder_detailed(&small_ctx).unwrap();
        assert_eq!(small_out.quotes.len(), 1, "5 NOID Arbitrum maker quote should be emitted: {:?}", small_out.warnings);
        assert_eq!(small_out.quotes[0].noid_micro, 5_000_000);
    }

    #[test]
    fn v080_missing_zero_or_stale_gas_stops_ethereum_quoting_when_cost_terms_apply() {
        let cfg = eth_sepolia_cfg();
        let prices = eth_prices();
        let err = compute_quote_ladder_detailed(&eth_ctx(&cfg, &prices, None, true)).unwrap_err();
        assert!(err.iter().any(|b| b.contains("no Ethereum gas price")), "{err:?}");
        let stale = GasQuote { gas_price_wei: 1_000_000_000, observed_at: NOW - MAX_GAS_AGE_SECS - 1, l1_data_fee_wei: None };
        let err = compute_quote_ladder_detailed(&eth_ctx(&cfg, &prices, Some(stale), true)).unwrap_err();
        assert!(err.iter().any(|b| b.contains("stale gas oracle")), "{err:?}");
        let zero = GasQuote { gas_price_wei: 0, observed_at: NOW, l1_data_fee_wei: None };
        assert!(compute_quote_ladder_detailed(&eth_ctx(&cfg, &prices, Some(zero), true)).is_err());
        let mut no_eth = eth_prices();
        no_eth.eth_usd = None;
        let fresh = GasQuote { gas_price_wei: 1_000_000_000, observed_at: NOW, l1_data_fee_wei: None };
        assert!(compute_quote_ladder_detailed(&eth_ctx(&cfg, &no_eth, Some(fresh), true)).is_err());
        // without the cost terms (dry run) the gas oracle is not consulted
        assert!(compute_quote_ladder_detailed(&eth_ctx(&cfg, &prices, None, false)).is_ok());
    }

    #[test]
    fn v080_gas_floor_bps_rounds_up() {
        assert_eq!(gas_floor_bps(600_000_000, 100_000_000_000), Some(61));
        assert_eq!(gas_floor_bps(600_000_001, 100_000_000_000), Some(62));
        assert_eq!(gas_floor_bps(1, 0), None);
    }

    #[test]
    fn btc_prices_parse_structured_and_safetrade_v2_with_usdt_conversion() {
        let s1 = r#"{
            "observed_at": 1760000000,
            "venue": "safetrade",
            "noid_usd": { "bid": "0.50", "ask": "0.502" },
            "btc_usd": { "bid": "95000.00", "ask": "95050.25" },
            "usdt_usd": { "bid": "0.9998", "ask": "1.0002" }
        }"#;
        let p1 = parse_safetrade_prices_json(s1).unwrap();
        let btc = p1.btc_usd.expect("btc_usd parsed");
        assert_eq!(btc.bid_e8, 9_500_000_000_000);
        assert_eq!(btc.ask_e8, 9_505_025_000_000);
        assert_eq!(p1.quote_asset_usd(MakerAsset::Btc), Some(btc));

        // SafeTrade v2 multi-ticker map with btcusdt + usdtusd conversion
        let s2 = r#"{
            "noidusdt": { "at": 1760000000, "ticker": { "buy": "0.50", "sell": "0.502" } },
            "btcusdt":  { "at": 1759999990, "ticker": { "buy": "100000.00", "sell": "100100.00" } },
            "usdtusd":  { "at": 1760000000, "ticker": { "buy": "0.9900", "sell": "1.0000" } }
        }"#;
        let p2 = parse_safetrade_prices_json(s2).unwrap();
        assert_eq!(p2.observed_at, 1_759_999_990);
        assert_eq!(p2.max_observed_at, 1_760_000_000);
        let btc2 = p2.btc_usd.expect("btcusdt parsed");
        // Conservative USDT->USD conversion: bid = 100000 * 0.99 = 99000, ask = 100100 * 1.00 = 100100
        assert_eq!(btc2.bid_e8, 9_900_000_000_000);
        assert_eq!(btc2.ask_e8, 10_010_000_000_000);
    }

    #[test]
    fn btc_signet_satoshi_rounding_and_caps_exact_integer() {
        let mut cfg = btc_signet_cfg();
        cfg.markets[0].tiers_usd_cents = vec![1_000, 2_500]; // $10, $25
        cfg.markets[0].skew_bps_per_10pct = 0; // isolate pure spread + integer rounding
        cfg.validate().unwrap();

        // NOID = $1.00, BTC = $100,000 => 10 NOID = $10 = 10,000 sats; 20 NOID cap = $20 = 20,000 sats
        let prices = ReferencePrices {
            observed_at: NOW - 5,
            max_observed_at: NOW - 5,
            venue: "safetrade".to_string(),
            noid_usd: PricePair::new(100_000_000, 100_000_000).unwrap(),
            eth_usd: None,
            sol_usd: None,
            btc_usd: Some(PricePair::new(10_000_000_000_000, 10_010_000_000_000).unwrap()),
            usdt_usd: PricePair::usd_peg(),
            usdc_usd: PricePair::usd_peg(),
            usdt_usd_observed: true,
            usdc_usd_observed: true,
            usdt_quoted_without_usd_peg: false,
        };
        let ctx = LadderContext {
            config: &cfg,
            prices: &prices,
            now_unix: NOW,
            last_noid_mid_e8: None,
            last_eth_mid_e8: None,
            last_sol_mid_e8: None,
            last_btc_mid_e8: None,
            current_noid_inventory_micro: 100_000_000,
            current_open_noid_micro: 0,
            vault_remaining_budget_micronoid: 100_000_000,
            vault_balance_micronoid: 101_000_000,
            disabled_chains: &[],
            disable_sell_noid: false,
            eth_gas: None,
            cost_terms: false,
        };

        let out = compute_quote_ladder_detailed(&ctx).unwrap();
        let buys: Vec<_> = out.quotes.iter().filter(|q| q.side == QuoteSide::BuyNoid).collect();
        let sells: Vec<_> = out.quotes.iter().filter(|q| q.side == QuoteSide::SellNoid).collect();
        assert_eq!(buys.len(), 2, "expected 2 buy-noid tiers");
        assert_eq!(sells.len(), 2, "expected 2 sell-noid tiers");

        let btc_pair = prices.btc_usd.unwrap();
        for b in &buys {
            assert!(b.noid_micro <= BTC_SIGNET.max_noid_micro);
            assert!(b.quote_units >= u128::from(BTC_SIGNET.min_lock_sats));
            assert!(b.quote_units <= u128::from(BTC_SIGNET.max_lock_sats));
            // BuyNoid rounds sats DOWN (floor): quote_units * btc_ask <= noid_micro * 100 * eff_price
            assert!(
                b.quote_units * btc_pair.ask_e8 <= u128::from(b.noid_micro) * 100u128 * b.noid_usd_price_e8
            );
            assert!(
                (b.quote_units + 1) * btc_pair.ask_e8 > u128::from(b.noid_micro) * 100u128 * b.noid_usd_price_e8
            );
        }
        for s in &sells {
            assert!(s.noid_micro <= BTC_SIGNET.max_noid_micro);
            assert!(s.quote_units >= u128::from(BTC_SIGNET.min_lock_sats));
            assert!(s.quote_units <= u128::from(BTC_SIGNET.max_lock_sats));
            // SellNoid rounds sats UP (ceil): quote_units * btc_bid >= noid_micro * 100 * eff_price
            assert!(
                s.quote_units * btc_pair.bid_e8 >= u128::from(s.noid_micro) * 100u128 * s.noid_usd_price_e8
            );
            assert!(
                (s.quote_units - 1) * btc_pair.bid_e8 < u128::from(s.noid_micro) * 100u128 * s.noid_usd_price_e8
            );
        }
        // Tier 1 ($25 at $1 NOID) clamps down to BTC_SIGNET.max_noid_micro (20_000_000)
        assert_eq!(buys[1].noid_micro, BTC_SIGNET.max_noid_micro);
        assert!(buys[1].clamped);

        // High NOID price ($500) forces clamping to BTC_SIGNET.max_lock_sats (2_000_000 sats = 0.02 BTC)
        let mut high_prices = prices.clone();
        high_prices.noid_usd = PricePair::new(50_000_000_000, 50_000_000_000).unwrap();
        let mut high_cfg = cfg.clone();
        high_cfg.markets[0].tiers_usd_cents = vec![500_000]; // $5,000 (> $2,000 = 0.02 BTC)
        let high_ctx = LadderContext {
            config: &high_cfg,
            prices: &high_prices,
            ..ctx.clone()
        };
        let high_quotes = compute_quote_ladder(&high_ctx).unwrap();
        assert_eq!(high_quotes.len(), 2);
        for q in &high_quotes {
            assert!(q.clamped);
            assert!(q.quote_units <= u128::from(BTC_SIGNET.max_lock_sats));
            assert!(q.quote_units >= u128::from(BTC_SIGNET.min_lock_sats));
        }

        // Tiny notional below min_lock_sats (5,000 sats): suppressed with warning!
        let mut tiny_cfg = cfg.clone();
        tiny_cfg.risk.max_single_swap_noid_micro = 1_000_000; // 1 NOID = $1 = 1,000 sats < 5,000 sats
        let tiny_ctx = LadderContext {
            config: &tiny_cfg,
            ..ctx
        };
        let tiny_out = compute_quote_ladder_detailed(&tiny_ctx).unwrap();
        assert!(tiny_out.quotes.is_empty());
        assert!(tiny_out
            .warnings
            .iter()
            .any(|w| w.contains(&BTC_SIGNET.min_lock_sats.to_string())));
    }

    #[test]
    fn btc_price_circuit_breakers_missing_spread_and_flash_jump() {
        let cfg = btc_signet_cfg();
        let base_prices = ReferencePrices {
            observed_at: NOW - 5,
            max_observed_at: NOW - 5,
            venue: "safetrade".to_string(),
            noid_usd: PricePair::new(100_000_000, 100_200_000).unwrap(),
            eth_usd: None,
            sol_usd: None,
            btc_usd: None,
            usdt_usd: PricePair::usd_peg(),
            usdc_usd: PricePair::usd_peg(),
            usdt_usd_observed: true,
            usdc_usd_observed: true,
            usdt_quoted_without_usd_peg: false,
        };
        let check_breakers = |p: &ReferencePrices, last_btc: Option<u128>| {
            let ctx = LadderContext {
                config: &cfg,
                prices: p,
                now_unix: NOW,
                last_noid_mid_e8: None,
                last_eth_mid_e8: None,
                last_sol_mid_e8: None,
                last_btc_mid_e8: last_btc,
                current_noid_inventory_micro: 100_000_000,
                current_open_noid_micro: 0,
                vault_remaining_budget_micronoid: 100_000_000,
                vault_balance_micronoid: 101_000_000,
                disabled_chains: &[],
                disable_sell_noid: false,
            eth_gas: None,
            cost_terms: false,
            };
            validate_price_breakers(&ctx)
        };

        let missing_errs = check_breakers(&base_prices, None).unwrap_err();
        assert!(missing_errs.iter().any(|e| e.contains("missing btc_usd")));

        let mut wide = base_prices.clone();
        wide.btc_usd = Some(PricePair::new(80_000_000_000_000, 100_000_000_000_000).unwrap());
        let wide_errs = check_breakers(&wide, None).unwrap_err();
        assert!(wide_errs
            .iter()
            .any(|e| e.contains("reference spread") && e.contains("btc_usd")));

        let mut jumped = base_prices;
        jumped.btc_usd = Some(PricePair::new(120_000_000_000_000, 120_100_000_000_000).unwrap());
        let jump_errs = check_breakers(&jumped, Some(100_000_000_000_000)).unwrap_err();
        assert!(jump_errs
            .iter()
            .any(|e| e.contains("flash-jump") && e.contains("btc_usd")));
    }

    // ---- built-in public price sources (soak decision D1)

    const KRAKEN_OK: &str = r#"{"error":[],"result":{"XETHZUSD":{"a":["1411.42000","1","1.000"],"b":["1410.75000","1","1.000"]},"SOLUSD":{"a":["145.20000","1","1.000"],"b":["145.05000","1","1.000"]},"USDTZUSD":{"a":["0.99924000","1","1.000"],"b":["0.99923000","5","5.000"]},"USDCUSD":{"a":["0.99990000","1","1.000"],"b":["0.99980000","1","1.000"]}}}"#;

    fn noid_book(ts: u64, bid: &str, ask: &str, stale: bool) -> String {
        format!(r#"{{"source":"SafeTrade","pair":"NOID/USDT","ts":{ts},"source_ts":{ts},"stale":{stale},"best_bid":{bid},"best_ask":{ask},"bids":[],"asks":[]}}"#)
    }

    #[test]
    fn builtin_prices_convert_noid_with_usdt_and_round_outward() {
        let now = 1_797_001_242;
        let p = builtin_prices_from_bodies(&noid_book(now - 8, "0.25996", "0.27902635", false), KRAKEN_OK, now, true).unwrap();
        assert_eq!(p.venue, "safetrade");
        assert_eq!(p.observed_at, now - 8);
        // 0.25996 * 0.99923 = 0.2597598... rounded down; 0.27902635 * 0.99924 = 0.27881428... rounded up
        assert_eq!(p.noid_usd.bid_e8, 25_975_983);
        assert_eq!(p.noid_usd.ask_e8, 27_881_429);
        assert_eq!(p.eth_usd.unwrap().bid_e8, 141_075_000_000);
        assert_eq!(p.eth_usd.unwrap().ask_e8, 141_142_000_000);
        assert!(p.usdt_usd_observed && p.usdc_usd_observed, "live mode needs both stablecoin prices observed");
        assert_eq!(p.usdc_usd.bid_e8, 99_980_000);
    }

    #[test]
    fn builtin_prices_refuse_stale_old_future_crossed_and_kraken_errors() {
        let now = 1_797_001_242;
        let e = |b: &str, k: &str| builtin_prices_from_bodies(b, k, now, true).unwrap_err();
        assert!(e(&noid_book(now, "0.25", "0.27", true), KRAKEN_OK).contains("stale"));
        assert!(e(&noid_book(now - 121, "0.25", "0.27", false), KRAKEN_OK).contains("121 s old"));
        assert!(e(&noid_book(now + 31, "0.25", "0.27", false), KRAKEN_OK).contains("ahead"));
        assert!(e(&noid_book(now, "0.27", "0.27", false), KRAKEN_OK).contains("crossed"));
        assert!(e(&noid_book(now, "0", "0.27", false), KRAKEN_OK).contains("NOID best bid"));
        assert!(e(&noid_book(now, "0.25", "0.27", false), r#"{"error":["EService:Unavailable"],"result":{}}"#).contains("error"));
        assert!(e(&noid_book(now, "0.25", "0.27", false), &KRAKEN_OK.replace("USDCUSD", "USDXUSD")).contains("USDCUSD"));
        assert!(e(&noid_book(now, "0.25", "0.27", false), &KRAKEN_OK.replace("SOLUSD", "SOLXUSD")).contains("SOLUSD"));
        assert!(e(&noid_book(now, "0.25", "0.27", false), &KRAKEN_OK.replace(r#""145.05000""#, r#""145.20000""#)).contains("SOLUSD"));
        let ok = builtin_prices_from_bodies(&noid_book(now, "0.25", "0.27", false), KRAKEN_OK, now, true).unwrap();
        let sol = ok.sol_usd.expect("builtin feed includes sol_usd");
        assert_eq!(sol.bid_e8, 14_505_000_000);
        assert_eq!(sol.ask_e8, 14_520_000_000);
        assert!(e("not json", KRAKEN_OK).contains("not JSON"));
        assert!(e(&noid_book(now, "0.25", "0.27", false).replace(r#""stale":false,"#, ""), KRAKEN_OK).contains("stale"));
    }

    #[test]
    fn builtin_prices_without_a_sol_market_never_read_solusd() {
        // v0.8.0 audit P2-7: an Ethereum, Base or Arbitrum maker asks Kraken for no SOLUSD and never fails over it
        assert!(!BUILTIN_KRAKEN_TICKER_URL.contains("SOLUSD"));
        assert!(BUILTIN_KRAKEN_TICKER_URL_WITH_SOL.contains("SOLUSD"));
        assert_eq!(BUILTIN_KRAKEN_TICKER_URL_WITH_SOL.replace("SOLUSD,", ""), BUILTIN_KRAKEN_TICKER_URL);
        let now = 1_797_001_242;
        let book = noid_book(now, "0.25", "0.27", false);
        let no_sol = KRAKEN_OK.replace(r#""SOLUSD":{"a":["145.20000","1","1.000"],"b":["145.05000","1","1.000"]},"#, "");
        assert!(!no_sol.contains("SOLUSD"));
        let crossed = KRAKEN_OK.replace(r#""145.05000""#, r#""145.30000""#);
        for body in [KRAKEN_OK, no_sol.as_str(), crossed.as_str()] {
            let p = builtin_prices_from_bodies(&book, body, now, false).unwrap();
            assert!(p.sol_usd.is_none(), "SOL is not read without a SOL market");
            assert_eq!(p.eth_usd.unwrap().bid_e8, 141_075_000_000);
            assert!(p.usdt_usd_observed && p.usdc_usd_observed);
        }
        // with a SOL market, a missing or crossed SOLUSD still stops the feed (fail closed)
        assert!(builtin_prices_from_bodies(&book, &no_sol, now, true).unwrap_err().contains("SOLUSD"));
        assert!(builtin_prices_from_bodies(&book, &crossed, now, true).unwrap_err().contains("SOLUSD"));
        // the other pairs are still required either way
        assert!(builtin_prices_from_bodies(&book, &KRAKEN_OK.replace("XETHZUSD", "XETHXUSD"), now, false).unwrap_err().contains("XETHZUSD"));
    }

    #[test]
    fn builtin_decimal_rounding_past_eight_places() {
        assert_eq!(builtin_e8("0.123456789", false, "x").unwrap(), 12_345_678);
        assert_eq!(builtin_e8("0.123456789", true, "x").unwrap(), 12_345_679);
        assert_eq!(builtin_e8("0.12345678000", true, "x").unwrap(), 12_345_678);
        assert_eq!(builtin_e8("12", false, "x").unwrap(), 1_200_000_000);
        assert!(builtin_e8("0.000000001", false, "x").is_err());
        assert!(builtin_decimal(Some(&serde_json::json!("1e5")), "x").is_err());
        assert!(builtin_decimal(Some(&serde_json::json!(-1.5)), "x").is_err());
    }

    #[test]
    fn eth_quotes_round_to_6_decimals_conservatively_and_respect_caps() {
        // 10 NOID at $1.00, ETH at $3,000 => exact 10/3000 = 0.003333333... ETH
        // SellNoid rounds UP to 0.003334 ETH (3_334 * 10^12 wei); BuyNoid rounds DOWN to 0.003333 ETH (3_333 * 10^12 wei).
        let sell = noid_to_quote_units(
            10_000_000,
            100_000_000,
            300_000_000_000,
            MakerAsset::Eth,
            QuoteSide::SellNoid,
        )
        .unwrap();
        let buy = noid_to_quote_units(
            10_000_000,
            100_000_000,
            300_000_000_000,
            MakerAsset::Eth,
            QuoteSide::BuyNoid,
        )
        .unwrap();
        assert_eq!(sell % ETH_QUOTE_STEP_WEI, 0);
        assert_eq!(buy % ETH_QUOTE_STEP_WEI, 0);
        assert_eq!(sell, 3_334 * ETH_QUOTE_STEP_WEI);
        assert_eq!(buy, 3_333 * ETH_QUOTE_STEP_WEI);

        // Exact multiple of 0.000001 ETH stays unchanged for both sides:
        // 3 NOID at $1.00, ETH at $3,000 => exact 0.001000 ETH (1_000 * 10^12 wei).
        let exact_sell = noid_to_quote_units(
            3_000_000,
            100_000_000,
            300_000_000_000,
            MakerAsset::Eth,
            QuoteSide::SellNoid,
        )
        .unwrap();
        let exact_buy = noid_to_quote_units(
            3_000_000,
            100_000_000,
            300_000_000_000,
            MakerAsset::Eth,
            QuoteSide::BuyNoid,
        )
        .unwrap();
        assert_eq!(exact_sell, 1_000 * ETH_QUOTE_STEP_WEI);
        assert_eq!(exact_buy, 1_000 * ETH_QUOTE_STEP_WEI);

        // Full ladder across tiers including profile cap clamping (Sepolia ETH cap = 0.01 ETH = 10_000 * 10^12 wei)
        let mut cfg = eth_sepolia_cfg();
        cfg.markets[0].buy_noid_enabled = true;
        cfg.markets[0].sell_noid_enabled = true;
        cfg.markets[0].tiers_usd_cents = vec![1_000, 2_500, 10_000]; // $10, $25, $100 (clamps to 0.01 ETH = $30)
        cfg.validate().unwrap();
        let prices = eth_prices();
        let eth_pair = prices.eth_usd.unwrap();
        let out = compute_quote_ladder_detailed(&eth_ctx(&cfg, &prices, None, false)).unwrap();
        assert!(!out.quotes.is_empty());
        let max_cap = MakerChain::EthSepolia.profile_max_quote_units(MakerAsset::Eth).unwrap();
        for q in &out.quotes {
            assert_eq!(q.quote_units % ETH_QUOTE_STEP_WEI, 0, "ETH quote must be a 6-decimal multiple: {q:?}");
            assert!(q.quote_units <= max_cap, "ETH quote must not exceed profile cap: {q:?}");
            if q.side == QuoteSide::SellNoid {
                assert!(q.quote_units * eth_pair.bid_e8 >= u128::from(q.noid_micro) * q.noid_usd_price_e8 * ETH_QUOTE_STEP_WEI);
            } else {
                assert!(q.quote_units * eth_pair.ask_e8 <= u128::from(q.noid_micro) * q.noid_usd_price_e8 * ETH_QUOTE_STEP_WEI);
            }
        }
        assert!(out.quotes.iter().any(|q| q.clamped && q.quote_units <= max_cap));
    }
}
