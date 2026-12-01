//! Portable Parano1d contract receipts (B2).
//!
//! Typed JSON-RPC helpers matching `vendor/parano1d/noid_rpc/src/object_types.rs` and
//! `vendor/parano1d/docs/contracts/receipts-and-recovery.md`, plus the portable
//! `.noid-receipt.json` archive format (`schema: "no1d-contract-receipt-v1"`).
//!
//! Key security invariants:
//! - Hard decoded receipt cap of [`MAX_CONTRACT_RECEIPT_BYTES`] (`1,110,624` bytes /
//!   `2,221,248` hex chars) is enforced locally BEFORE calling RPC or writing/reading disk.
//! - `valid` (cryptographic/protocol receipt verification) and `canonical` (inclusion in this
//!   node's currently selected canonical chain) are ALWAYS kept strictly distinct and never
//!   conflated.
//! - `import_object_receipt` requires `expected_opening_hex` so a caller cannot accidentally
//!   import an unrelated contract call.
//! - `PortableContractReceipt` verifies schema, 699-byte opening hex, 64-hex txid, receipt
//!   size cap, and `receipt_sha256` against the decoded receipt bytes on every save and load.

use std::fmt;
use std::path::Path;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::watch::{JsonRpc, RpcError};

use super::{
    atomic_write_0600, normalize_bounded_hex, normalize_fixed_hex, read_file_bounded, sha256_hex,
};

/// Maximum decoded byte length of a Parano1d contract receipt
/// (`vendor/parano1d/docs/contracts/receipts-and-recovery.md`).
pub const MAX_CONTRACT_RECEIPT_BYTES: usize = 1_110_624;

/// Maximum hexadecimal character length of a Parano1d contract receipt (`2 * 1,110,624`).
pub const MAX_CONTRACT_RECEIPT_HEX: usize = MAX_CONTRACT_RECEIPT_BYTES * 2;

/// Exact decoded byte length of a canonical Parano1d ABI 3 contract opening.
pub const OPENING_BYTES: usize = 699;

/// Exact hex character length of a canonical Parano1d ABI 3 contract opening (`2 * 699`).
pub const OPENING_HEX_LEN: usize = OPENING_BYTES * 2;

/// Maximum page size accepted by `paranoid_walletListObjectReceipts`.
pub const MAX_RECEIPTS_PAGE_LIMIT: u32 = 64;

/// Schema discriminator for portable `.noid-receipt.json` archives.
pub const PORTABLE_RECEIPT_SCHEMA: &str = "no1d-contract-receipt-v1";

/// Maximum file size allowed when loading a `.noid-receipt.json` archive from disk.
const MAX_PORTABLE_FILE_BYTES: usize = MAX_CONTRACT_RECEIPT_HEX + 64 * 1024;

/// Error returned by contract receipt validation, RPC calls, or archive I/O.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReceiptError {
    /// Local input validation failed (odd/non-hex/empty/wrong length/out-of-range limit).
    InvalidInput(String),
    /// Receipt exceeded `MAX_CONTRACT_RECEIPT_BYTES` (`1,110,624` bytes).
    ReceiptTooLarge { decoded_bytes: usize, max_bytes: usize },
    /// Underlying JSON-RPC transport, remote, fixture, or wire-decode error.
    Rpc(RpcError),
    /// Archive or RPC integrity violation (SHA-256 mismatch, opening mismatch, invalid receipt).
    Integrity(String),
    /// Filesystem read/write failure.
    Io(String),
    /// JSON serialization/deserialization failure on a local archive file.
    Json(String),
}

impl fmt::Display for ReceiptError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ReceiptError::InvalidInput(m) => write!(f, "invalid input: {m}"),
            ReceiptError::ReceiptTooLarge {
                decoded_bytes,
                max_bytes,
            } => write!(
                f,
                "contract receipt decoded size ({decoded_bytes} bytes) exceeds maximum ({max_bytes} bytes)"
            ),
            ReceiptError::Rpc(e) => write!(f, "{e}"),
            ReceiptError::Integrity(m) => write!(f, "receipt integrity error: {m}"),
            ReceiptError::Io(m) => write!(f, "io: {m}"),
            ReceiptError::Json(m) => write!(f, "json: {m}"),
        }
    }
}

impl std::error::Error for ReceiptError {}

impl From<RpcError> for ReceiptError {
    fn from(e: RpcError) -> Self {
        ReceiptError::Rpc(e)
    }
}

/// Validate a contract receipt hex string BEFORE calling RPC or saving to disk.
///
/// Rejects empty strings, odd lengths, non-hex characters, and decoded lengths exceeding
/// [`MAX_CONTRACT_RECEIPT_BYTES`] (`1,110,624` bytes / `2,221,248` hex chars).
/// Returns canonical lowercase hex without `0x`.
pub fn validate_receipt_hex(receipt_hex: &str) -> Result<String, ReceiptError> {
    let trimmed = receipt_hex.trim();
    let stripped = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    if stripped.is_empty() {
        return Err(ReceiptError::InvalidInput(
            "receipt_hex must not be empty".to_string(),
        ));
    }
    if stripped.len() % 2 != 0 {
        return Err(ReceiptError::InvalidInput(format!(
            "receipt_hex has odd length ({})",
            stripped.len()
        )));
    }
    if stripped.len() > MAX_CONTRACT_RECEIPT_HEX {
        return Err(ReceiptError::ReceiptTooLarge {
            decoded_bytes: stripped.len() / 2,
            max_bytes: MAX_CONTRACT_RECEIPT_BYTES,
        });
    }
    normalize_bounded_hex("receipt_hex", stripped, MAX_CONTRACT_RECEIPT_BYTES)
        .map_err(ReceiptError::InvalidInput)
}

/// Validate a canonical 699-byte Parano1d contract opening hex string.
pub fn validate_opening_hex(opening_hex: &str) -> Result<String, ReceiptError> {
    normalize_fixed_hex("opening_hex", opening_hex, OPENING_BYTES)
        .map_err(ReceiptError::InvalidInput)
}

/// Validate a canonical 32-byte (64-hex-char) Parano1d logical transaction ID.
pub fn validate_txid_hex(txid: &str) -> Result<String, ReceiptError> {
    normalize_fixed_hex("txid", txid, 32).map_err(ReceiptError::InvalidInput)
}

/// Wire type mirroring `noid_rpc::object_types::ObjectPayout`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ObjectPayout {
    pub address: String,
    pub amount_micronoid: u64,
}

/// Partial wire type mirroring `noid_rpc::object_types::ObjectInfo`.
/// Unknown fields (such as the 16-step decoded program array) are ignored safely.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ObjectInfoSummary {
    pub address: String,
    pub opening_hex: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub abi_version: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<[String; 2]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_hex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim_authority: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_authority: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim_recipient: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_recipient: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deadline_height: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_fee_micronoid: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_payout_micronoid: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_retained_micronoid: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim_can_continue: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim_can_close: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_can_continue: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_can_close: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unrestricted_payout_recipient: Option<bool>,
}

/// Wire type mirroring `noid_rpc::object_types::ObjectActivityEntry`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ObjectActivityEntry {
    pub height: u64,
    pub txid: String,
    pub terminal: bool,
    pub authority: String,
    pub original: ObjectInfoSummary,
    #[serde(default)]
    pub successor: Option<ObjectInfoSummary>,
    pub input_micronoid: u64,
    pub fee_micronoid: u64,
    pub retained_micronoid: u64,
    #[serde(default)]
    pub payout: Option<ObjectPayout>,
    pub block_hash: String,
    pub canonical: bool,
}

/// Wire type mirroring `noid_rpc::object_types::ObjectActivityPage`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ObjectActivityPage {
    pub height: u64,
    pub tip_hash: String,
    pub entries: Vec<ObjectActivityEntry>,
    #[serde(default)]
    pub next_cursor: Option<String>,
}

/// Result of `paranoid_verifyObjectReceipt` / `paranoid_walletImportObjectReceipt`.
///
/// Keeps `valid` and `canonical` strictly distinct: a receipt can be cryptographically `valid`
/// while referring to a non-canonical/orphaned block (`canonical == Some(false)`), or the node's
/// `ObjectReceiptResult` response may omit `canonical` (`canonical == None`), in which case
/// callers MUST check canonical chain inclusion separately before treating it as canonical.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ObjectReceiptVerification {
    pub valid: bool,
    #[serde(default)]
    pub canonical: Option<bool>,
    pub height: u64,
    pub txid: String,
    pub terminal: bool,
    pub authority: String,
    pub original: ObjectInfoSummary,
    #[serde(default)]
    pub successor: Option<ObjectInfoSummary>,
    pub input_micronoid: u64,
    pub fee_micronoid: u64,
    pub retained_micronoid: u64,
    #[serde(default)]
    pub payout: Option<ObjectPayout>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_hash: Option<String>,
}

impl ObjectReceiptVerification {
    /// Returns `true` ONLY when BOTH `valid == true` AND `canonical == Some(true)`.
    /// Never conflates `valid` with `canonical`.
    pub fn is_valid_and_canonical(&self) -> bool {
        self.valid && self.canonical == Some(true)
    }

    /// Returns `true` when the receipt verified cryptographically (`valid == true`)
    /// but is NOT confirmed canonical (`canonical == Some(false)` or `canonical == None`).
    pub fn is_valid_non_canonical(&self) -> bool {
        self.valid && self.canonical != Some(true)
    }
}

fn decode_rpc<T: DeserializeOwned>(method: &str, v: serde_json::Value) -> Result<T, ReceiptError> {
    serde_json::from_value(v)
        .map_err(|e| ReceiptError::Rpc(RpcError::Decode(format!("{method}: {e}"))))
}

fn validate_verification_wire(
    method: &str,
    mut ver: ObjectReceiptVerification,
) -> Result<ObjectReceiptVerification, ReceiptError> {
    ver.txid = validate_txid_hex(&ver.txid).map_err(|e| {
        ReceiptError::Rpc(RpcError::Decode(format!("{method}: invalid txid: {e}")))
    })?;
    ver.original.opening_hex = validate_opening_hex(&ver.original.opening_hex).map_err(|e| {
        ReceiptError::Rpc(RpcError::Decode(format!(
            "{method}: invalid original.opening_hex: {e}"
        )))
    })?;
    if let Some(succ) = &mut ver.successor {
        succ.opening_hex = validate_opening_hex(&succ.opening_hex).map_err(|e| {
            ReceiptError::Rpc(RpcError::Decode(format!(
                "{method}: invalid successor.opening_hex: {e}"
            )))
        })?;
    }
    Ok(ver)
}

/// Register a public contract opening with the local wallet so future receipts are retained:
/// `paranoid_walletWatchObject [opening_hex]`.
pub fn watch_object(
    rpc: &dyn JsonRpc,
    opening_hex: &str,
) -> Result<ObjectInfoSummary, ReceiptError> {
    let opening = validate_opening_hex(opening_hex)?;
    let raw = rpc.call("paranoid_walletWatchObject", json!([opening]))?;
    let mut info: ObjectInfoSummary = decode_rpc("paranoid_walletWatchObject", raw)?;
    info.opening_hex = validate_opening_hex(&info.opening_hex).map_err(|e| {
        ReceiptError::Rpc(RpcError::Decode(format!(
            "paranoid_walletWatchObject: invalid returned opening_hex: {e}"
        )))
    })?;
    if info.opening_hex != opening {
        return Err(ReceiptError::Integrity(
            "paranoid_walletWatchObject returned a different opening_hex than requested"
                .to_string(),
        ));
    }
    Ok(info)
}

/// List retained contract receipts for `opening_hex` (newest first):
/// `paranoid_walletListObjectReceipts [opening_hex, after_cursor, limit]`.
///
/// Validates `limit` is in `1..=64` (matching Parano1d's RPC rule).
pub fn list_object_receipts(
    rpc: &dyn JsonRpc,
    opening_hex: &str,
    after_cursor: Option<&str>,
    limit: u32,
) -> Result<ObjectActivityPage, ReceiptError> {
    let opening = validate_opening_hex(opening_hex)?;
    if !(1..=MAX_RECEIPTS_PAGE_LIMIT).contains(&limit) {
        return Err(ReceiptError::InvalidInput(format!(
            "limit must be in 1..={MAX_RECEIPTS_PAGE_LIMIT}, got {limit}"
        )));
    }
    if let Some(cursor) = after_cursor {
        if cursor.trim().is_empty() {
            return Err(ReceiptError::InvalidInput(
                "after_cursor must not be empty when supplied".to_string(),
            ));
        }
    }
    let raw = rpc.call(
        "paranoid_walletListObjectReceipts",
        json!([opening, after_cursor, limit]),
    )?;
    let mut page: ObjectActivityPage = decode_rpc("paranoid_walletListObjectReceipts", raw)?;
    for entry in &mut page.entries {
        entry.txid = validate_txid_hex(&entry.txid).map_err(|e| {
            ReceiptError::Rpc(RpcError::Decode(format!(
                "paranoid_walletListObjectReceipts: invalid entry txid: {e}"
            )))
        })?;
        entry.original.opening_hex =
            validate_opening_hex(&entry.original.opening_hex).map_err(|e| {
                ReceiptError::Rpc(RpcError::Decode(format!(
                    "paranoid_walletListObjectReceipts: invalid entry original.opening_hex: {e}"
                )))
            })?;
    }
    Ok(page)
}

/// Export a portable contract receipt hex string from the node:
/// `paranoid_exportObjectReceipt [opening_hex, txid]`.
///
/// Validates 699-byte `opening_hex`, 64-hex `txid`, and enforces [`MAX_CONTRACT_RECEIPT_BYTES`]
/// on the returned receipt hex.
pub fn export_object_receipt(
    rpc: &dyn JsonRpc,
    opening_hex: &str,
    txid: &str,
) -> Result<String, ReceiptError> {
    let opening = validate_opening_hex(opening_hex)?;
    let txid = validate_txid_hex(txid)?;
    let raw = rpc.call("paranoid_exportObjectReceipt", json!([opening, txid]))?;
    let receipt_hex: String = decode_rpc("paranoid_exportObjectReceipt", raw)?;
    validate_receipt_hex(&receipt_hex)
}

/// Verify a contract receipt hex string against the node (read-only):
/// `paranoid_verifyObjectReceipt [receipt_hex]`.
///
/// Validates receipt hex syntax and [`MAX_CONTRACT_RECEIPT_BYTES`] BEFORE calling RPC.
/// Keeps `valid` and `canonical` strictly distinct in [`ObjectReceiptVerification`].
pub fn verify_object_receipt(
    rpc: &dyn JsonRpc,
    receipt_hex: &str,
) -> Result<ObjectReceiptVerification, ReceiptError> {
    let clean = validate_receipt_hex(receipt_hex)?;
    let raw = rpc.call("paranoid_verifyObjectReceipt", json!([clean]))?;
    let ver: ObjectReceiptVerification = decode_rpc("paranoid_verifyObjectReceipt", raw)?;
    validate_verification_wire("paranoid_verifyObjectReceipt", ver)
}

/// Verify and import a contract receipt into the node's local wallet journal:
/// `paranoid_walletImportObjectReceipt [receipt_hex, expected_opening_hex]`.
///
/// Always requires `expected_opening_hex` (699-byte hex) and locally verifies that the
/// imported receipt's `original` or `successor` matches `expected_opening_hex`.
pub fn import_object_receipt(
    rpc: &dyn JsonRpc,
    receipt_hex: &str,
    expected_opening_hex: &str,
) -> Result<ObjectReceiptVerification, ReceiptError> {
    let clean_receipt = validate_receipt_hex(receipt_hex)?;
    let expected_opening = validate_opening_hex(expected_opening_hex)?;
    let raw = rpc.call(
        "paranoid_walletImportObjectReceipt",
        json!([clean_receipt, expected_opening]),
    )?;
    let ver: ObjectReceiptVerification = decode_rpc("paranoid_walletImportObjectReceipt", raw)?;
    let ver = validate_verification_wire("paranoid_walletImportObjectReceipt", ver)?;
    let matches_original = ver.original.opening_hex == expected_opening;
    let matches_successor = ver
        .successor
        .as_ref()
        .is_some_and(|s| s.opening_hex == expected_opening);
    if !matches_original && !matches_successor {
        return Err(ReceiptError::Integrity(
            "imported receipt does not match expected_opening_hex (neither original nor successor)"
                .to_string(),
        ));
    }
    Ok(ver)
}

/// Portable contract receipt archive file format (`.noid-receipt.json`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PortableContractReceipt {
    pub schema: String,
    pub txid: String,
    pub opening_hex: String,
    pub receipt_hex: String,
    /// Lowercase SHA-256 hex digest of the raw decoded receipt bytes (`hex::decode(receipt_hex)`).
    pub receipt_sha256: String,
    pub exported_at_unix: u64,
    pub height: u64,
    pub terminal: bool,
    pub authority: String,
    pub input_micronoid: u64,
    pub fee_micronoid: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payout_address: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payout_micronoid: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canonical_at_export: Option<bool>,
}

impl PortableContractReceipt {
    /// Construct a validated archive from an exported receipt hex and its node verification snapshot.
    /// Refuses to archive a receipt whose `verification.valid` is `false`.
    pub fn from_verified(
        opening_hex: &str,
        receipt_hex: &str,
        verification: &ObjectReceiptVerification,
        exported_at_unix: u64,
    ) -> Result<Self, ReceiptError> {
        if !verification.valid {
            return Err(ReceiptError::Integrity(
                "refusing to create portable archive for a receipt with valid=false".to_string(),
            ));
        }
        let clean_opening = validate_opening_hex(opening_hex)?;
        let clean_receipt = validate_receipt_hex(receipt_hex)?;
        let clean_txid = validate_txid_hex(&verification.txid)?;
        let orig_opening = validate_opening_hex(&verification.original.opening_hex)?;
        let succ_matches = match &verification.successor {
            Some(s) => validate_opening_hex(&s.opening_hex)? == clean_opening,
            None => false,
        };
        if orig_opening != clean_opening && !succ_matches {
            return Err(ReceiptError::Integrity(
                "verification opening does not match requested opening_hex".to_string(),
            ));
        }
        let decoded = hex::decode(&clean_receipt)
            .map_err(|e| ReceiptError::InvalidInput(format!("receipt_hex decode: {e}")))?;
        let receipt_sha256 = sha256_hex(&decoded);
        let (payout_address, payout_micronoid) = match &verification.payout {
            Some(p) => (Some(p.address.clone()), Some(p.amount_micronoid)),
            None => (None, None),
        };
        let archive = Self {
            schema: PORTABLE_RECEIPT_SCHEMA.to_string(),
            txid: clean_txid,
            opening_hex: clean_opening,
            receipt_hex: clean_receipt,
            receipt_sha256,
            exported_at_unix,
            height: verification.height,
            terminal: verification.terminal,
            authority: verification.authority.clone(),
            input_micronoid: verification.input_micronoid,
            fee_micronoid: verification.fee_micronoid,
            payout_address,
            payout_micronoid,
            canonical_at_export: verification.canonical,
        };
        archive.validate()?;
        Ok(archive)
    }

    /// Strict fail-closed self-consistency check: schema, txid, 699-byte opening, receipt size
    /// bound, SHA-256 digest of decoded receipt bytes, and payout field pairing.
    pub fn validate(&self) -> Result<(), ReceiptError> {
        if self.schema != PORTABLE_RECEIPT_SCHEMA {
            return Err(ReceiptError::Integrity(format!(
                "unsupported portable receipt schema {:?} (expected {:?})",
                self.schema, PORTABLE_RECEIPT_SCHEMA
            )));
        }
        let _ = validate_txid_hex(&self.txid)?;
        let _ = validate_opening_hex(&self.opening_hex)?;
        let clean_receipt = validate_receipt_hex(&self.receipt_hex)?;
        let expected_sha = normalize_fixed_hex("receipt_sha256", &self.receipt_sha256, 32)
            .map_err(ReceiptError::Integrity)?;
        let decoded = hex::decode(&clean_receipt)
            .map_err(|e| ReceiptError::InvalidInput(format!("receipt_hex decode: {e}")))?;
        let actual_sha = sha256_hex(&decoded);
        if actual_sha != expected_sha {
            return Err(ReceiptError::Integrity(format!(
                "receipt_sha256 mismatch: expected {expected_sha}, computed {actual_sha} (archive may be tampered or corrupted)"
            )));
        }
        if self.payout_address.is_some() != self.payout_micronoid.is_some() {
            return Err(ReceiptError::Integrity(
                "payout_address and payout_micronoid must either both be present or both be absent"
                    .to_string(),
            ));
        }
        if self.authority.trim().is_empty() {
            return Err(ReceiptError::Integrity(
                "authority must not be empty".to_string(),
            ));
        }
        Ok(())
    }

    /// Validate and atomically write the portable receipt archive to `path` (temp + fsync + rename).
    pub fn save(&self, path: &Path) -> Result<(), ReceiptError> {
        self.validate()?;
        let bytes = serde_json::to_vec_pretty(self)
            .map_err(|e| ReceiptError::Json(format!("serialize portable receipt: {e}")))?;
        atomic_write_0600(path, &bytes).map_err(ReceiptError::Io)
    }

    /// Read and strictly validate a portable receipt archive from `path` (bounded read, zero panics).
    pub fn load(path: &Path) -> Result<Self, ReceiptError> {
        let bytes = read_file_bounded(path, MAX_PORTABLE_FILE_BYTES).map_err(ReceiptError::Io)?;
        let archive: Self = serde_json::from_slice(&bytes)
            .map_err(|e| ReceiptError::Json(format!("{}: {e}", path.display())))?;
        archive.validate()?;
        Ok(archive)
    }
}
