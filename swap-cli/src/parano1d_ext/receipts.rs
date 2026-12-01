//! Portable Parano1d contract receipts (B2).
//!
//! Typed JSON-RPC helpers matching `vendor/parano1d/noid_rpc/src/object_types.rs`,
//! `vendor/parano1d/noid_rpc/src/server/objects.rs`, and
//! `vendor/parano1d/noid_block/src/contract_receipt.rs`, plus the portable
//! `.noid-receipt.json` archive format (`schema: "no1d-contract-receipt-v1"`).
//!
//! Key security invariants:
//! - Hard decoded receipt cap of [`MAX_CONTRACT_RECEIPT_BYTES`] (`1,110,624` bytes /
//!   `2,221,248` hex chars) is enforced locally BEFORE calling RPC or writing/reading disk.
//! - Every opening is parsed via `noid_tx::experimental_object::ObjectOpening::from_bytes`, and
//!   every binary receipt is parsed and self-checked (`O1OBJRC4` / `O1OBJRC5` magic, `> 1,718`-byte
//!   fixed prefix, embedded 699-byte `ObjectOpening`, embedded 323-byte `TxPage` + `hash_paged_spend`,
//!   212-byte `BlockHeader` + `H_BLOCK` hash, tx Merkle path against `header.tx_root`, descendant
//!   ancestry linkage, `opening.check_call`, and checked value conservation).
//! - Real Parano1d `ObjectReceiptResult` wire parity: `paranoid_verifyObjectReceipt` omits
//!   `canonical` because the server verifies canonical header equality before returning
//!   `Ok(valid: true)`. `ObjectReceiptVerification` exposes both `reported_canonical` (raw wire
//!   value, if supplied) and effective `canonical` (cross-checked via `paranoid_getBlockHash`
//!   against the embedded 212-byte header when available). Explicit `canonical: Some(false)` is
//!   always preserved as non-canonical.
//! - `import_object_receipt` fails closed on `!ver.valid` and requires `expected_opening_hex`.
//! - `PortableContractReceipt` uses `#[serde(deny_unknown_fields)]`, strict canonical lowercase
//!   hex, SHA-256 verification, and full binary cross-checking on every save, load, verify, and
//!   import.

use std::fmt;
use std::path::Path;

use noid_core::Block128;
use noid_poseidon2b::native::compression::Poseidon2bSponge;
use noid_poseidon2b::native::domain::{capacity_iv, TAG_BLOCKHDR, TAG_TXROOT};
use noid_poseidon2b::native::{compress, compress_with_tag};
use noid_poseidon2b::primitives::Address;
use noid_tx::experimental_object::ObjectOpening;
use noid_tx::TxPage;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::watch::{JsonRpc, RpcError};

use super::{
    atomic_write_0600, atomic_write_new_0600, normalize_bounded_hex, normalize_fixed_hex,
    read_regular_file_bounded, sha256_hex, validate_canonical_lower_bounded_hex,
    validate_canonical_lower_fixed_hex,
};

/// Maximum decoded byte length of a Parano1d contract receipt
/// (`vendor/parano1d/noid_block/src/contract_receipt.rs::MAX_RECEIPT_BYTES`).
pub const MAX_CONTRACT_RECEIPT_BYTES: usize = 1_110_624;

/// Maximum hexadecimal character length of a Parano1d contract receipt (`2 * 1,110,624`).
pub const MAX_CONTRACT_RECEIPT_HEX: usize = MAX_CONTRACT_RECEIPT_BYTES * 2;

/// Exact decoded byte length of a canonical Parano1d ABI 3 contract opening.
pub const OPENING_BYTES: usize = noid_tx::experimental_object::OPENING_BYTES;

/// Exact hex character length of a canonical Parano1d ABI 3 contract opening (`2 * 699`).
pub const OPENING_HEX_LEN: usize = OPENING_BYTES * 2;

/// Canonical magic bytes of a Parano1d transition receipt without descendant ancestry.
pub const RECEIPT_MAGIC_V4: &[u8; 8] = b"O1OBJRC4";

/// Canonical magic bytes of a Parano1d transition receipt carrying descendant headers.
pub const RECEIPT_MAGIC_V5: &[u8; 8] = b"O1OBJRC5";

/// Canonical wire size of a Parano1d `BlockHeader` (`noid_chain::wire::BLOCK_HEADER_WIRE_SIZE`).
pub const BLOCK_HEADER_BYTES: usize = 212;

/// Fixed depth of the universal 256-leaf transaction Merkle tree (`noid_chain::tx_tree::TX_TREE_DEPTH`).
pub const TX_TREE_DEPTH: usize = 8;

/// Universal transaction tree leaf capacity (`noid_chain::tx_tree::TX_TREE_LEAVES`).
pub const TX_TREE_LEAVES: usize = 256;

/// Fixed binary prefix length of an `ObjectTransitionReceipt` (`noid_block::contract_receipt::FIXED_BYTES`).
pub const RECEIPT_FIXED_BYTES: usize = 8
    + OPENING_BYTES
    + noid_tx::TX_BODY_WIRE_SIZE
    + 2 * BLOCK_HEADER_BYTES
    + 2
    + 2
    + 32 * TX_TREE_DEPTH
    + 4;

/// Maximum descendant headers carried in an `O1OBJRC5` receipt
/// (`RETAINED_BLOCK_SERVING_DEPTH = 18 + 18 + 6 = 42`).
pub const MAX_RECEIPT_DESCENDANTS: usize = 42;

/// Maximum serialized `HistoryStep` terminal transport bytes (`V1_1_MAX_HISTORY_STEP_TERMINAL_BYTES`).
pub const MAX_TERMINAL_PROOF_BYTES: usize = 1_100_000;

const _: () = assert!(OPENING_BYTES == 699);
const _: () = assert!(noid_tx::TX_BODY_WIRE_SIZE == 323);
const _: () = assert!(RECEIPT_FIXED_BYTES == 1_718);
const _: () = assert!(
    RECEIPT_FIXED_BYTES + 2 + MAX_RECEIPT_DESCENDANTS * BLOCK_HEADER_BYTES + MAX_TERMINAL_PROOF_BYTES
        == MAX_CONTRACT_RECEIPT_BYTES
);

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
    /// Archive, binary receipt, or RPC integrity violation.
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

// ---------------------------------------------------------------- Binary receipt parser

/// Decoded 212-byte canonical Parano1d `BlockHeader` (`noid_chain::wire::BLOCK_HEADER_WIRE_SIZE`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ParsedBlockHeader {
    prev_block_hash: [u8; 32],
    state_root: [u8; 32],
    tx_root: [u8; 32],
    timestamp: u64,
    height: u64,
    miner_address: [u8; 32],
    nonce: u128,
    difficulty_target: [u8; 32],
    log_slots: u32,
    active_slot_count: u64,
    alloc_counter: u64,
}

impl ParsedBlockHeader {
    fn from_bytes(bytes: &[u8]) -> Result<Self, ReceiptError> {
        if bytes.len() != BLOCK_HEADER_BYTES {
            return Err(ReceiptError::Integrity(format!(
                "block header must be {BLOCK_HEADER_BYTES} bytes, got {}",
                bytes.len()
            )));
        }
        let mut at = 0usize;
        let mut take = |n: usize| -> &[u8] {
            let out = &bytes[at..at + n];
            at += n;
            out
        };
        let prev_block_hash: [u8; 32] = take(32).try_into().unwrap();
        let state_root: [u8; 32] = take(32).try_into().unwrap();
        let tx_root: [u8; 32] = take(32).try_into().unwrap();
        let timestamp = u64::from_le_bytes(take(8).try_into().unwrap());
        let height = u64::from_le_bytes(take(8).try_into().unwrap());
        let miner_address: [u8; 32] = take(32).try_into().unwrap();
        let nonce = u128::from_le_bytes(take(16).try_into().unwrap());
        let difficulty_target: [u8; 32] = take(32).try_into().unwrap();
        let log_slots = u32::from_le_bytes(take(4).try_into().unwrap());
        let active_slot_count = u64::from_le_bytes(take(8).try_into().unwrap());
        let alloc_counter = u64::from_le_bytes(take(8).try_into().unwrap());
        debug_assert_eq!(at, BLOCK_HEADER_BYTES);
        Ok(Self {
            prev_block_hash,
            state_root,
            tx_root,
            timestamp,
            height,
            miner_address,
            nonce,
            difficulty_target,
            log_slots,
            active_slot_count,
            alloc_counter,
        })
    }

    /// Exact mirror of `noid_chain::block_header::hash_block_header` (`H_BLOCK`).
    fn block_id(&self) -> [u8; 32] {
        fn absorb_digest(s: &mut Poseidon2bSponge, d: &[u8; 32]) {
            let hi = Block128::from(u128::from_le_bytes(d[..16].try_into().unwrap()));
            let lo = Block128::from(u128::from_le_bytes(d[16..].try_into().unwrap()));
            s.absorb_pair(hi, lo);
        }

        let mut s = Poseidon2bSponge::with_iv(capacity_iv(TAG_BLOCKHDR));
        absorb_digest(&mut s, &self.prev_block_hash);
        absorb_digest(&mut s, &self.state_root);
        absorb_digest(&mut s, &self.tx_root);
        s.absorb(Block128::from(self.timestamp as u128));
        s.absorb(Block128::from(self.height as u128));
        absorb_digest(&mut s, &self.miner_address);
        s.absorb(Block128::from(self.nonce));
        absorb_digest(&mut s, &self.difficulty_target);
        s.absorb(Block128::from(self.log_slots as u128));
        s.absorb(Block128::from(self.active_slot_count as u128));
        s.absorb(Block128::from(self.alloc_counter as u128));
        s.finalize()
    }
}

/// Exact mirror of `noid_chain::tx_tree::verify_path`.
fn verify_tx_merkle_path(
    leaf: [u8; 32],
    path: &[[u8; 32]; TX_TREE_DEPTH],
    tx_index: usize,
    tx_count: usize,
    claimed_root: [u8; 32],
) -> bool {
    if !(1..=TX_TREE_LEAVES).contains(&tx_count) || tx_index >= tx_count {
        return false;
    }
    let mut current = leaf;
    for (level, sibling) in path.iter().enumerate() {
        current = if (tx_index >> level) & 1 == 1 {
            compress(sibling, &current)
        } else {
            compress(&current, sibling)
        };
    }
    let mut count_digest = [0u8; 32];
    count_digest[..16].copy_from_slice(&(tx_count as u128).to_le_bytes());
    compress_with_tag(TAG_TXROOT, &current, &count_digest) == claimed_root
}

/// Self-authenticated fields extracted directly from a Parano1d `O1OBJRC4` / `O1OBJRC5`
/// binary contract receipt.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedContractReceipt {
    pub has_descendants: bool,
    pub opening_hex: String,
    pub original_address: String,
    pub successor_opening_hex: Option<String>,
    pub successor_address: Option<String>,
    pub txid: String,
    pub height: u64,
    pub block_hash: String,
    pub terminal: bool,
    pub authority: String,
    pub input_micronoid: u64,
    pub fee_micronoid: u64,
    pub retained_micronoid: u64,
    pub payout: Option<ObjectPayout>,
    pub tx_index: u16,
    pub tx_count: u16,
    pub descendant_count: usize,
    pub terminal_proof_len: usize,
}

/// Parse and locally authenticate the binary framing, embedded 699-byte `ObjectOpening`,
/// embedded 323-byte `TxPage`, `opening.check_call`, `hash_paged_spend` txid, 212-byte
/// `BlockHeader`, tx Merkle inclusion path, descendant chain linkage, and checked value
/// conservation of a Parano1d `O1OBJRC4` / `O1OBJRC5` receipt.
pub fn parse_contract_receipt_bytes(bytes: &[u8]) -> Result<ParsedContractReceipt, ReceiptError> {
    if bytes.len() > MAX_CONTRACT_RECEIPT_BYTES {
        return Err(ReceiptError::ReceiptTooLarge {
            decoded_bytes: bytes.len(),
            max_bytes: MAX_CONTRACT_RECEIPT_BYTES,
        });
    }
    if bytes.len() <= RECEIPT_FIXED_BYTES {
        return Err(ReceiptError::Integrity(format!(
            "contract receipt length ({} bytes) must exceed fixed header length ({RECEIPT_FIXED_BYTES} bytes)",
            bytes.len()
        )));
    }
    let has_descendants = if bytes.starts_with(RECEIPT_MAGIC_V4) {
        false
    } else if bytes.starts_with(RECEIPT_MAGIC_V5) {
        true
    } else {
        return Err(ReceiptError::Integrity(
            "contract receipt magic must be O1OBJRC4 or O1OBJRC5".to_string(),
        ));
    };

    let descendant_count = if has_descendants {
        let count = u16::from_le_bytes(
            bytes[RECEIPT_FIXED_BYTES - 4..RECEIPT_FIXED_BYTES - 2]
                .try_into()
                .unwrap(),
        ) as usize;
        if count == 0 || count > MAX_RECEIPT_DESCENDANTS {
            return Err(ReceiptError::Integrity(format!(
                "O1OBJRC5 descendant count {count} out of range 1..={MAX_RECEIPT_DESCENDANTS}"
            )));
        }
        count
    } else {
        0
    };

    let prefix = RECEIPT_FIXED_BYTES
        + if descendant_count == 0 {
            0
        } else {
            2 + descendant_count * BLOCK_HEADER_BYTES
        };
    if bytes.len() <= prefix {
        return Err(ReceiptError::Integrity(
            "contract receipt truncated before recursive terminal payload".to_string(),
        ));
    }
    let terminal_len = u32::from_le_bytes(bytes[prefix - 4..prefix].try_into().unwrap()) as usize;
    if terminal_len == 0
        || terminal_len != bytes.len() - prefix
        || terminal_len > MAX_TERMINAL_PROOF_BYTES
    {
        return Err(ReceiptError::Integrity(format!(
            "contract receipt terminal framing mismatch: declared {terminal_len} bytes, trailing {} bytes (max {MAX_TERMINAL_PROOF_BYTES})",
            bytes.len() - prefix
        )));
    }

    let mut at = 8usize;
    let mut take = |n: usize| -> &[u8] {
        let out = &bytes[at..at + n];
        at += n;
        out
    };

    let opening_slice = take(OPENING_BYTES);
    let opening = ObjectOpening::from_bytes(opening_slice)
        .map_err(|e| ReceiptError::Integrity(format!("embedded ObjectOpening invalid: {e}")))?;
    opening
        .validate()
        .map_err(|e| ReceiptError::Integrity(format!("embedded ObjectOpening failed validate: {e}")))?;
    let canonical_opening_bytes = opening
        .to_bytes()
        .map_err(|e| ReceiptError::Integrity(format!("embedded ObjectOpening re-encode: {e}")))?;
    if canonical_opening_bytes.as_slice() != opening_slice {
        return Err(ReceiptError::Integrity(
            "embedded ObjectOpening bytes are not canonical".to_string(),
        ));
    }

    let page_slice = take(noid_tx::TX_BODY_WIRE_SIZE);
    let page = TxPage::from_bytes(page_slice)
        .map_err(|e| ReceiptError::Integrity(format!("embedded TxPage invalid: {e}")))?;

    let header = ParsedBlockHeader::from_bytes(take(BLOCK_HEADER_BYTES))?;
    let _epoch_anchor_header = ParsedBlockHeader::from_bytes(take(BLOCK_HEADER_BYTES))?;
    let tx_index = u16::from_le_bytes(take(2).try_into().unwrap());
    let tx_count = u16::from_le_bytes(take(2).try_into().unwrap());
    let path: [[u8; 32]; TX_TREE_DEPTH] = std::array::from_fn(|_| take(32).try_into().unwrap());

    if descendant_count > 0 {
        let _count_again = take(2);
        let mut parent = header;
        for idx in 0..descendant_count {
            let child = ParsedBlockHeader::from_bytes(take(BLOCK_HEADER_BYTES))?;
            if parent.height.checked_add(1) != Some(child.height)
                || child.prev_block_hash != parent.block_id()
            {
                return Err(ReceiptError::Integrity(format!(
                    "O1OBJRC5 descendant[{idx}] does not link to parent header"
                )));
            }
            parent = child;
        }
    }
    debug_assert_eq!(at + 4, prefix);

    let checked = opening.check_call(&page, header.height).map_err(|e| {
        ReceiptError::Integrity(format!(
            "embedded TxPage failed opening.check_call at height {}: {e}",
            header.height
        ))
    })?;
    let txid_bytes = noid_tx::hash_paged_spend(std::slice::from_ref(&page))
        .map_err(|e| ReceiptError::Integrity(format!("hash_paged_spend failed: {e}")))?
        .0;
    if !verify_tx_merkle_path(
        txid_bytes,
        &path,
        usize::from(tx_index),
        usize::from(tx_count),
        header.tx_root,
    ) {
        return Err(ReceiptError::Integrity(
            "embedded transaction Merkle path does not verify against header.tx_root".to_string(),
        ));
    }

    let input_micronoid = page.body.inputs[0].amount;
    let fee_micronoid = page.body.fee;
    let retained_micronoid = if checked.terminal {
        0
    } else {
        page.body.outputs[0].amount
    };
    let paid = &page.body.outputs[usize::from(!checked.terminal)];
    let payout = (paid.amount != 0).then(|| ObjectPayout {
        address: paid.owner.to_bech32(),
        amount_micronoid: paid.amount,
    });
    let payout_amt = payout.as_ref().map_or(0u64, |p| p.amount_micronoid);
    let total = retained_micronoid
        .checked_add(fee_micronoid)
        .and_then(|s| s.checked_add(payout_amt));
    if total != Some(input_micronoid) {
        return Err(ReceiptError::Integrity(format!(
            "embedded receipt violates value conservation: retained({retained_micronoid}) + fee({fee_micronoid}) + payout({payout_amt}) != input({input_micronoid})"
        )));
    }

    let (successor_opening_hex, successor_address) = if checked.terminal {
        (None, None)
    } else {
        let succ = opening.successor(checked.next);
        let succ_bytes = succ
            .to_bytes()
            .map_err(|e| ReceiptError::Integrity(format!("encode successor opening: {e}")))?;
        (Some(hex::encode(succ_bytes)), Some(succ.root().to_bech32()))
    };

    Ok(ParsedContractReceipt {
        has_descendants,
        opening_hex: hex::encode(opening_slice),
        original_address: opening.root().to_bech32(),
        successor_opening_hex,
        successor_address,
        txid: hex::encode(txid_bytes),
        height: header.height,
        block_hash: hex::encode(header.block_id()),
        terminal: checked.terminal,
        authority: checked.authority.to_bech32(),
        input_micronoid,
        fee_micronoid,
        retained_micronoid,
        payout,
        tx_index,
        tx_count,
        descendant_count,
        terminal_proof_len: terminal_len,
    })
}

/// Parse and locally authenticate a hex-encoded Parano1d contract receipt.
pub fn parse_contract_receipt_hex(receipt_hex: &str) -> Result<ParsedContractReceipt, ReceiptError> {
    let clean = validate_receipt_hex(receipt_hex)?;
    let decoded = hex::decode(&clean)
        .map_err(|e| ReceiptError::InvalidInput(format!("receipt_hex decode: {e}")))?;
    parse_contract_receipt_bytes(&decoded)
}

// ---------------------------------------------------------------- Validators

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

/// Validate and decode a canonical 699-byte Parano1d ABI 3 contract opening hex string via
/// `ObjectOpening::from_bytes`.
pub fn validate_opening_hex(opening_hex: &str) -> Result<String, ReceiptError> {
    let clean = normalize_fixed_hex("opening_hex", opening_hex, OPENING_BYTES)
        .map_err(ReceiptError::InvalidInput)?;
    let bytes = hex::decode(&clean)
        .map_err(|e| ReceiptError::InvalidInput(format!("opening_hex decode: {e}")))?;
    let opening = ObjectOpening::from_bytes(&bytes)
        .map_err(|e| ReceiptError::InvalidInput(format!("opening_hex is not a valid ObjectOpening: {e}")))?;
    opening
        .validate()
        .map_err(|e| ReceiptError::InvalidInput(format!("opening_hex failed validate: {e}")))?;
    Ok(clean)
}

/// Validate a canonical 32-byte (64-hex-char) Parano1d logical transaction ID.
pub fn validate_txid_hex(txid: &str) -> Result<String, ReceiptError> {
    normalize_fixed_hex("txid", txid, 32).map_err(ReceiptError::InvalidInput)
}

fn validate_bech32_o1(label: &str, text: &str) -> Result<Address, ReceiptError> {
    if text != text.trim() || !text.starts_with("o1") {
        return Err(ReceiptError::Integrity(format!(
            "{label}: expected canonical lowercase o1... bech32m address"
        )));
    }
    let addr = Address::parse(text)
        .map_err(|e| ReceiptError::Integrity(format!("{label}: invalid bech32m address: {e}")))?;
    if addr.to_bech32() != text {
        return Err(ReceiptError::Integrity(format!(
            "{label}: address encoding is non-canonical"
        )));
    }
    Ok(addr)
}

// ---------------------------------------------------------------- Wire types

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

#[derive(Clone, Debug, Deserialize)]
struct ObjectReceiptVerificationWire {
    valid: bool,
    #[serde(default)]
    canonical: Option<bool>,
    height: u64,
    txid: String,
    terminal: bool,
    authority: String,
    original: ObjectInfoSummary,
    #[serde(default)]
    successor: Option<ObjectInfoSummary>,
    input_micronoid: u64,
    fee_micronoid: u64,
    retained_micronoid: u64,
    #[serde(default)]
    payout: Option<ObjectPayout>,
    #[serde(default)]
    block_hash: Option<String>,
}

/// Result of `paranoid_verifyObjectReceipt` / `paranoid_walletImportObjectReceipt`.
///
/// Preserves the distinction between cryptographic validity (`valid`), what the wire response
/// explicitly reported (`reported_canonical`), and the effective canonical chain status
/// (`canonical`) after cross-checking the embedded 212-byte header against
/// `paranoid_getBlockHash [height]` (or accepting node-verified canonicality when a real
/// Parano1d node returns `ObjectReceiptResult { valid: true }` without a `canonical` field).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ObjectReceiptVerification {
    pub valid: bool,
    /// Raw `canonical` field explicitly returned on the wire, if any (`None` on real Parano1d
    /// `ObjectReceiptResult`).
    #[serde(default)]
    pub reported_canonical: Option<bool>,
    /// Effective canonical status (`Some(true)` only when confirmed canonical, `Some(false)` for
    /// orphaned/reorged blocks).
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
    /// Returns `true` ONLY when BOTH `valid == true` AND effective `canonical == Some(true)`.
    /// Explicit `canonical: Some(false)` or a header hash mismatch with `paranoid_getBlockHash`
    /// always returns `false`.
    pub fn is_valid_and_canonical(&self) -> bool {
        self.valid && self.canonical == Some(true)
    }

    /// Returns `true` when the receipt verified cryptographically (`valid == true`)
    /// but is NOT confirmed canonical (`canonical == Some(false)` or `canonical == None`).
    pub fn is_valid_non_canonical(&self) -> bool {
        self.valid && self.canonical != Some(true)
    }
}

fn decode_rpc<T: DeserializeOwned>(method: &str, v: Value) -> Result<T, ReceiptError> {
    serde_json::from_value(v)
        .map_err(|e| ReceiptError::Rpc(RpcError::Decode(format!("{method}: {e}"))))
}

fn validate_object_info_summary(
    method: &str,
    field: &str,
    info: &mut ObjectInfoSummary,
) -> Result<ObjectOpening, ReceiptError> {
    info.opening_hex = validate_opening_hex(&info.opening_hex).map_err(|e| {
        ReceiptError::Rpc(RpcError::Decode(format!(
            "{method}: invalid {field}.opening_hex: {e}"
        )))
    })?;
    let opening_bytes = hex::decode(&info.opening_hex).expect("validated opening hex");
    let opening = ObjectOpening::from_bytes(&opening_bytes).map_err(|e| {
        ReceiptError::Rpc(RpcError::Decode(format!(
            "{method}: invalid {field}.opening_hex ObjectOpening: {e}"
        )))
    })?;
    let addr = validate_bech32_o1(&format!("{method}.{field}.address"), &info.address).map_err(
        |e| ReceiptError::Rpc(RpcError::Decode(e.to_string())),
    )?;
    if addr != opening.root() {
        return Err(ReceiptError::Integrity(format!(
            "{method}: {field}.address ({}) does not match ObjectOpening::root() ({})",
            info.address,
            opening.root().to_bech32()
        )));
    }
    Ok(opening)
}

#[allow(clippy::too_many_arguments)]
fn validate_call_conservation(
    method: &str,
    terminal: bool,
    has_successor: bool,
    input_micronoid: u64,
    fee_micronoid: u64,
    retained_micronoid: u64,
    payout: Option<&ObjectPayout>,
) -> Result<(), ReceiptError> {
    let payout_amt = match payout {
        Some(p) => {
            let _ = validate_bech32_o1(&format!("{method}.payout.address"), &p.address)?;
            if p.amount_micronoid == 0 {
                return Err(ReceiptError::Integrity(format!(
                    "{method}: payout present with zero amount_micronoid"
                )));
            }
            p.amount_micronoid
        }
        None => 0,
    };

    if terminal {
        if has_successor {
            return Err(ReceiptError::Integrity(format!(
                "{method}: terminal=true call must not have a successor"
            )));
        }
        if retained_micronoid != 0 {
            return Err(ReceiptError::Integrity(format!(
                "{method}: terminal=true call must have retained_micronoid == 0, got {retained_micronoid}"
            )));
        }
        if fee_micronoid.checked_add(payout_amt) != Some(input_micronoid) {
            return Err(ReceiptError::Integrity(format!(
                "{method}: terminal value conservation failed: fee({fee_micronoid}) + payout({payout_amt}) != input({input_micronoid})"
            )));
        }
    } else {
        if !has_successor {
            return Err(ReceiptError::Integrity(format!(
                "{method}: terminal=false call must include a successor"
            )));
        }
        let sum = retained_micronoid
            .checked_add(fee_micronoid)
            .and_then(|s| s.checked_add(payout_amt));
        if sum != Some(input_micronoid) {
            return Err(ReceiptError::Integrity(format!(
                "{method}: continuing value conservation failed: retained({retained_micronoid}) + fee({fee_micronoid}) + payout({payout_amt}) != input({input_micronoid})"
            )));
        }
    }
    Ok(())
}

fn validate_verification_wire(
    method: &str,
    mut wire: ObjectReceiptVerificationWire,
) -> Result<ObjectReceiptVerification, ReceiptError> {
    wire.txid = validate_txid_hex(&wire.txid).map_err(|e| {
        ReceiptError::Rpc(RpcError::Decode(format!("{method}: invalid txid: {e}")))
    })?;
    let _ = validate_bech32_o1(&format!("{method}.authority"), &wire.authority)
        .map_err(|e| ReceiptError::Rpc(RpcError::Decode(e.to_string())))?;
    let _orig_opening = validate_object_info_summary(method, "original", &mut wire.original)?;
    if let Some(succ) = &mut wire.successor {
        let _succ_opening = validate_object_info_summary(method, "successor", succ)?;
    }
    if let Some(bh) = &mut wire.block_hash {
        *bh = normalize_fixed_hex("block_hash", bh, 32).map_err(|e| {
            ReceiptError::Rpc(RpcError::Decode(format!(
                "{method}: invalid block_hash: {e}"
            )))
        })?;
    }
    validate_call_conservation(
        method,
        wire.terminal,
        wire.successor.is_some(),
        wire.input_micronoid,
        wire.fee_micronoid,
        wire.retained_micronoid,
        wire.payout.as_ref(),
    )?;

    Ok(ObjectReceiptVerification {
        valid: wire.valid,
        reported_canonical: wire.canonical,
        canonical: wire.canonical,
        height: wire.height,
        txid: wire.txid,
        terminal: wire.terminal,
        authority: wire.authority,
        original: wire.original,
        successor: wire.successor,
        input_micronoid: wire.input_micronoid,
        fee_micronoid: wire.fee_micronoid,
        retained_micronoid: wire.retained_micronoid,
        payout: wire.payout,
        block_hash: wire.block_hash,
    })
}

fn cross_check_verification_with_parsed(
    method: &str,
    ver: &mut ObjectReceiptVerification,
    parsed: &ParsedContractReceipt,
) -> Result<(), ReceiptError> {
    if ver.txid != parsed.txid {
        return Err(ReceiptError::Integrity(format!(
            "{method}: RPC txid ({}) does not match embedded receipt txid ({})",
            ver.txid, parsed.txid
        )));
    }
    if ver.height != parsed.height {
        return Err(ReceiptError::Integrity(format!(
            "{method}: RPC height ({}) does not match embedded receipt header height ({})",
            ver.height, parsed.height
        )));
    }
    if ver.terminal != parsed.terminal {
        return Err(ReceiptError::Integrity(format!(
            "{method}: RPC terminal ({}) does not match embedded receipt terminal ({})",
            ver.terminal, parsed.terminal
        )));
    }
    if ver.authority != parsed.authority {
        return Err(ReceiptError::Integrity(format!(
            "{method}: RPC authority ({}) does not match embedded receipt authority ({})",
            ver.authority, parsed.authority
        )));
    }
    if ver.original.opening_hex != parsed.opening_hex {
        return Err(ReceiptError::Integrity(format!(
            "{method}: RPC original.opening_hex does not match embedded receipt opening"
        )));
    }
    if ver.original.address != parsed.original_address {
        return Err(ReceiptError::Integrity(format!(
            "{method}: RPC original.address does not match embedded receipt opening root"
        )));
    }
    let ver_succ_hex = ver.successor.as_ref().map(|s| s.opening_hex.as_str());
    if ver_succ_hex != parsed.successor_opening_hex.as_deref() {
        return Err(ReceiptError::Integrity(format!(
            "{method}: RPC successor opening does not match embedded receipt successor"
        )));
    }
    if ver.input_micronoid != parsed.input_micronoid
        || ver.fee_micronoid != parsed.fee_micronoid
        || ver.retained_micronoid != parsed.retained_micronoid
        || ver.payout != parsed.payout
    {
        return Err(ReceiptError::Integrity(format!(
            "{method}: RPC amounts/payout do not match embedded receipt TxPage"
        )));
    }
    match &ver.block_hash {
        Some(bh) if bh != &parsed.block_hash => {
            return Err(ReceiptError::Integrity(format!(
                "{method}: RPC block_hash ({bh}) does not match embedded receipt header hash ({})",
                parsed.block_hash
            )));
        }
        None => {
            ver.block_hash = Some(parsed.block_hash.clone());
        }
        Some(_) => {}
    }
    Ok(())
}

fn is_get_block_hash_unavailable(err: &RpcError) -> bool {
    match err {
        RpcError::Remote { code: -32601, .. } => true,
        RpcError::Remote { message, .. } => {
            message.to_ascii_lowercase().contains("method not found")
        }
        RpcError::Fixture(_) => true,
        _ => false,
    }
}

/// Resolve effective canonicality for a verified receipt by combining `reported_canonical` with
/// an explicit `paranoid_getBlockHash [height]` header-hash cross-check when available.
fn resolve_canonicality(
    rpc: &dyn JsonRpc,
    ver: &mut ObjectReceiptVerification,
    parsed: &ParsedContractReceipt,
) -> Result<(), ReceiptError> {
    if !ver.valid {
        ver.canonical = ver.reported_canonical;
        return Ok(());
    }
    if ver.reported_canonical == Some(false) {
        ver.canonical = Some(false);
        return Ok(());
    }
    // Either `reported_canonical` is `None` (real Parano1d `ObjectReceiptResult`, where the node
    // verifies canonical header equality before returning `valid: true`) or `Some(true)`.
    // Cross-check `paranoid_getBlockHash [height]` against the embedded 212-byte header's `H_BLOCK`.
    match rpc.call("paranoid_getBlockHash", json!([parsed.height])) {
        Ok(Value::Null) => {
            ver.canonical = Some(false);
            Ok(())
        }
        Ok(Value::String(raw_hash)) => {
            let chain_hash = normalize_fixed_hex("paranoid_getBlockHash", &raw_hash, 32)
                .map_err(|e| ReceiptError::Rpc(RpcError::Decode(e)))?;
            ver.canonical = Some(chain_hash == parsed.block_hash);
            Ok(())
        }
        Ok(_) => Err(ReceiptError::Rpc(RpcError::Decode(
            "paranoid_getBlockHash: expected 64-hex string or null".to_string(),
        ))),
        Err(e) if is_get_block_hash_unavailable(&e) => {
            // Node/fixture does not expose `paranoid_getBlockHash`; accept node-verified
            // canonicality because Parano1d's `verify_receipt` enforces canonical header match
            // before returning `Ok(valid: true)`.
            ver.canonical = Some(true);
            Ok(())
        }
        Err(e) => Err(ReceiptError::Rpc(e)),
    }
}

// ---------------------------------------------------------------- RPC helpers

/// Register a public contract opening with the local wallet so future receipts are retained:
/// `paranoid_walletWatchObject [opening_hex]`.
pub fn watch_object(
    rpc: &dyn JsonRpc,
    opening_hex: &str,
) -> Result<ObjectInfoSummary, ReceiptError> {
    let opening = validate_opening_hex(opening_hex)?;
    let raw = rpc.call("paranoid_walletWatchObject", json!([opening]))?;
    let mut info: ObjectInfoSummary = decode_rpc("paranoid_walletWatchObject", raw)?;
    let _ = validate_object_info_summary("paranoid_walletWatchObject", "object", &mut info)?;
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
/// Validates `limit` is in `1..=64` (matching Parano1d's RPC rule), enforces
/// `page.entries.len() <= limit`, validates `tip_hash`, every entry's `block_hash`, `txid`,
/// bech32m addresses, opening roots, and checked value conservation.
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
    page.tip_hash = normalize_fixed_hex("tip_hash", &page.tip_hash, 32).map_err(|e| {
        ReceiptError::Rpc(RpcError::Decode(format!(
            "paranoid_walletListObjectReceipts: invalid tip_hash: {e}"
        )))
    })?;
    if page.entries.len() > limit as usize {
        return Err(ReceiptError::Integrity(format!(
            "paranoid_walletListObjectReceipts returned {} entries, exceeding requested limit {limit}",
            page.entries.len()
        )));
    }
    for (idx, entry) in page.entries.iter_mut().enumerate() {
        let label = format!("paranoid_walletListObjectReceipts.entries[{idx}]");
        entry.txid = validate_txid_hex(&entry.txid).map_err(|e| {
            ReceiptError::Rpc(RpcError::Decode(format!("{label}: invalid txid: {e}")))
        })?;
        entry.block_hash = normalize_fixed_hex("block_hash", &entry.block_hash, 32).map_err(
            |e| ReceiptError::Rpc(RpcError::Decode(format!("{label}: invalid block_hash: {e}"))),
        )?;
        let _ = validate_bech32_o1(&format!("{label}.authority"), &entry.authority)
            .map_err(|e| ReceiptError::Rpc(RpcError::Decode(e.to_string())))?;
        let _ = validate_object_info_summary(&label, "original", &mut entry.original)?;
        if let Some(succ) = &mut entry.successor {
            let _ = validate_object_info_summary(&label, "successor", succ)?;
        }
        validate_call_conservation(
            &label,
            entry.terminal,
            entry.successor.is_some(),
            entry.input_micronoid,
            entry.fee_micronoid,
            entry.retained_micronoid,
            entry.payout.as_ref(),
        )?;
    }
    Ok(page)
}

/// Export a portable contract receipt hex string from the node:
/// `paranoid_exportObjectReceipt [opening_hex, txid]`.
///
/// Validates 699-byte `opening_hex`, 64-hex `txid`, enforces [`MAX_CONTRACT_RECEIPT_BYTES`],
/// parses the returned binary receipt, and confirms the embedded `txid` and `opening` match
/// what was requested.
pub fn export_object_receipt(
    rpc: &dyn JsonRpc,
    opening_hex: &str,
    txid: &str,
) -> Result<String, ReceiptError> {
    let opening = validate_opening_hex(opening_hex)?;
    let txid = validate_txid_hex(txid)?;
    let raw = rpc.call("paranoid_exportObjectReceipt", json!([opening, txid]))?;
    let receipt_hex: String = decode_rpc("paranoid_exportObjectReceipt", raw)?;
    let clean = validate_receipt_hex(&receipt_hex)?;
    let parsed = parse_contract_receipt_hex(&clean)?;
    if parsed.txid != txid {
        return Err(ReceiptError::Integrity(format!(
            "paranoid_exportObjectReceipt returned receipt for txid {}, expected {txid}",
            parsed.txid
        )));
    }
    let matches_opening = parsed.opening_hex == opening
        || parsed.successor_opening_hex.as_deref() == Some(opening.as_str());
    if !matches_opening {
        return Err(ReceiptError::Integrity(
            "paranoid_exportObjectReceipt returned receipt for an unrelated contract opening"
                .to_string(),
        ));
    }
    Ok(clean)
}

/// Verify a contract receipt hex string against the node (read-only):
/// `paranoid_verifyObjectReceipt [receipt_hex]`.
///
/// Validates receipt hex syntax, [`MAX_CONTRACT_RECEIPT_BYTES`], and binary `O1OBJRC4`/`O1OBJRC5`
/// structure BEFORE calling RPC, cross-checks every RPC field against the embedded bytes, and
/// resolves canonicality via `reported_canonical` + `paranoid_getBlockHash [height]`.
pub fn verify_object_receipt(
    rpc: &dyn JsonRpc,
    receipt_hex: &str,
) -> Result<ObjectReceiptVerification, ReceiptError> {
    let clean = validate_receipt_hex(receipt_hex)?;
    let parsed = parse_contract_receipt_hex(&clean)?;
    let raw = rpc.call("paranoid_verifyObjectReceipt", json!([clean]))?;
    let wire: ObjectReceiptVerificationWire = decode_rpc("paranoid_verifyObjectReceipt", raw)?;
    let mut ver = validate_verification_wire("paranoid_verifyObjectReceipt", wire)?;
    cross_check_verification_with_parsed("paranoid_verifyObjectReceipt", &mut ver, &parsed)?;
    resolve_canonicality(rpc, &mut ver, &parsed)?;
    Ok(ver)
}

/// Verify and import a contract receipt into the node's local wallet journal:
/// `paranoid_walletImportObjectReceipt [receipt_hex, expected_opening_hex]`.
///
/// Always requires `expected_opening_hex` (canonical 699-byte `ObjectOpening`), pre-validates
/// the binary receipt and opening match BEFORE calling RPC, fails closed if `!ver.valid`, and
/// cross-checks every field of the RPC response against the embedded receipt bytes.
pub fn import_object_receipt(
    rpc: &dyn JsonRpc,
    receipt_hex: &str,
    expected_opening_hex: &str,
) -> Result<ObjectReceiptVerification, ReceiptError> {
    let clean_receipt = validate_receipt_hex(receipt_hex)?;
    let expected_opening = validate_opening_hex(expected_opening_hex)?;
    let parsed = parse_contract_receipt_hex(&clean_receipt)?;
    let parsed_matches = parsed.opening_hex == expected_opening
        || parsed.successor_opening_hex.as_deref() == Some(expected_opening.as_str());
    if !parsed_matches {
        return Err(ReceiptError::Integrity(
            "binary receipt does not match expected_opening_hex (neither original nor successor)"
                .to_string(),
        ));
    }

    let raw = rpc.call(
        "paranoid_walletImportObjectReceipt",
        json!([clean_receipt, expected_opening]),
    )?;
    let wire: ObjectReceiptVerificationWire =
        decode_rpc("paranoid_walletImportObjectReceipt", raw)?;
    let mut ver = validate_verification_wire("paranoid_walletImportObjectReceipt", wire)?;
    cross_check_verification_with_parsed("paranoid_walletImportObjectReceipt", &mut ver, &parsed)?;
    resolve_canonicality(rpc, &mut ver, &parsed)?;

    if !ver.valid {
        return Err(ReceiptError::Integrity(
            "paranoid_walletImportObjectReceipt returned valid=false; refusing unverified import"
                .to_string(),
        ));
    }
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

// ---------------------------------------------------------------- Portable archive

/// Portable contract receipt archive file format (`.noid-receipt.json`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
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
    /// Refuses to archive a receipt whose `verification.valid` is `false` or whose metadata
    /// disagrees with the embedded binary receipt.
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
        archive.verify_against_response(verification)?;
        Ok(archive)
    }

    /// Strict fail-closed self-consistency check:
    /// - schema discriminator,
    /// - strict canonical lowercase hex on `txid`, `opening_hex`, `receipt_hex`, `receipt_sha256`,
    /// - SHA-256 digest of decoded receipt bytes,
    /// - valid 699-byte `ObjectOpening::from_bytes`,
    /// - full binary `O1OBJRC4`/`O1OBJRC5` parsing & Merkle/check_call/conservation checks,
    /// - exact match between every archive metadata field (`txid`, `height`, `terminal`,
    ///   `authority`, `opening_hex`, `input_micronoid`, `fee_micronoid`, `payout_address`,
    ///   `payout_micronoid`) and the embedded binary receipt bytes.
    pub fn validate(&self) -> Result<(), ReceiptError> {
        if self.schema != PORTABLE_RECEIPT_SCHEMA {
            return Err(ReceiptError::Integrity(format!(
                "unsupported portable receipt schema {:?} (expected {:?})",
                self.schema, PORTABLE_RECEIPT_SCHEMA
            )));
        }
        validate_canonical_lower_fixed_hex("txid", &self.txid, 32)
            .map_err(ReceiptError::Integrity)?;
        validate_canonical_lower_fixed_hex("opening_hex", &self.opening_hex, OPENING_BYTES)
            .map_err(ReceiptError::Integrity)?;
        if self.receipt_hex.len() > MAX_CONTRACT_RECEIPT_HEX
            && self.receipt_hex.len() % 2 == 0
            && self.receipt_hex.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(ReceiptError::ReceiptTooLarge {
                decoded_bytes: self.receipt_hex.len() / 2,
                max_bytes: MAX_CONTRACT_RECEIPT_BYTES,
            });
        }
        validate_canonical_lower_bounded_hex(
            "receipt_hex",
            &self.receipt_hex,
            MAX_CONTRACT_RECEIPT_BYTES,
        )
        .map_err(ReceiptError::Integrity)?;
        validate_canonical_lower_fixed_hex("receipt_sha256", &self.receipt_sha256, 32)
            .map_err(ReceiptError::Integrity)?;

        let opening_bytes = hex::decode(&self.opening_hex)
            .map_err(|e| ReceiptError::Integrity(format!("opening_hex decode: {e}")))?;
        let opening = ObjectOpening::from_bytes(&opening_bytes).map_err(|e| {
            ReceiptError::Integrity(format!("archive opening_hex is not a valid ObjectOpening: {e}"))
        })?;
        opening.validate().map_err(|e| {
            ReceiptError::Integrity(format!("archive opening_hex failed validate: {e}"))
        })?;

        let decoded = hex::decode(&self.receipt_hex)
            .map_err(|e| ReceiptError::InvalidInput(format!("receipt_hex decode: {e}")))?;
        let actual_sha = sha256_hex(&decoded);
        if actual_sha != self.receipt_sha256 {
            return Err(ReceiptError::Integrity(format!(
                "receipt_sha256 mismatch: expected {}, computed {actual_sha} (archive may be tampered or corrupted)",
                self.receipt_sha256
            )));
        }
        if self.payout_address.is_some() != self.payout_micronoid.is_some() {
            return Err(ReceiptError::Integrity(
                "payout_address and payout_micronoid must either both be present or both be absent"
                    .to_string(),
            ));
        }
        let _ = validate_bech32_o1("archive.authority", &self.authority)?;
        if let Some(addr) = &self.payout_address {
            let _ = validate_bech32_o1("archive.payout_address", addr)?;
        }

        let parsed = parse_contract_receipt_bytes(&decoded)?;
        let opening_matches = self.opening_hex == parsed.opening_hex
            || parsed.successor_opening_hex.as_deref() == Some(self.opening_hex.as_str());
        if !opening_matches {
            return Err(ReceiptError::Integrity(
                "archive opening_hex does not match embedded receipt opening or successor"
                    .to_string(),
            ));
        }
        if self.txid != parsed.txid {
            return Err(ReceiptError::Integrity(format!(
                "archive txid ({}) does not match embedded receipt txid ({})",
                self.txid, parsed.txid
            )));
        }
        if self.height != parsed.height {
            return Err(ReceiptError::Integrity(format!(
                "archive height ({}) does not match embedded receipt height ({})",
                self.height, parsed.height
            )));
        }
        if self.terminal != parsed.terminal {
            return Err(ReceiptError::Integrity(format!(
                "archive terminal ({}) does not match embedded receipt terminal ({})",
                self.terminal, parsed.terminal
            )));
        }
        if self.authority != parsed.authority {
            return Err(ReceiptError::Integrity(format!(
                "archive authority ({}) does not match embedded receipt authority ({})",
                self.authority, parsed.authority
            )));
        }
        if self.input_micronoid != parsed.input_micronoid {
            return Err(ReceiptError::Integrity(format!(
                "archive input_micronoid ({}) does not match embedded receipt ({})",
                self.input_micronoid, parsed.input_micronoid
            )));
        }
        if self.fee_micronoid != parsed.fee_micronoid {
            return Err(ReceiptError::Integrity(format!(
                "archive fee_micronoid ({}) does not match embedded receipt ({})",
                self.fee_micronoid, parsed.fee_micronoid
            )));
        }
        let archive_payout = match (&self.payout_address, self.payout_micronoid) {
            (Some(address), Some(amount_micronoid)) => Some(ObjectPayout {
                address: address.clone(),
                amount_micronoid,
            }),
            (None, None) => None,
            _ => unreachable!("checked pairing above"),
        };
        if archive_payout != parsed.payout {
            return Err(ReceiptError::Integrity(
                "archive payout_address/payout_micronoid does not match embedded receipt payout"
                    .to_string(),
            ));
        }

        Ok(())
    }

    /// Cross-check every archive metadata field against an RPC [`ObjectReceiptVerification`].
    pub fn verify_against_response(
        &self,
        ver: &ObjectReceiptVerification,
    ) -> Result<(), ReceiptError> {
        let opening_matches = ver.original.opening_hex == self.opening_hex
            || ver
                .successor
                .as_ref()
                .is_some_and(|s| s.opening_hex == self.opening_hex);
        if !opening_matches {
            return Err(ReceiptError::Integrity(
                "verified response opening does not match portable archive opening_hex".to_string(),
            ));
        }
        let archive_payout = match (&self.payout_address, self.payout_micronoid) {
            (Some(address), Some(amount_micronoid)) => Some(ObjectPayout {
                address: address.clone(),
                amount_micronoid,
            }),
            (None, None) => None,
            _ => None,
        };
        if ver.txid != self.txid
            || ver.height != self.height
            || ver.terminal != self.terminal
            || ver.authority != self.authority
            || ver.input_micronoid != self.input_micronoid
            || ver.fee_micronoid != self.fee_micronoid
            || ver.payout != archive_payout
        {
            return Err(ReceiptError::Integrity(format!(
                "verified receipt response metadata does not match portable archive (txid={}, height={})",
                self.txid, self.height
            )));
        }
        Ok(())
    }

    /// Validate and atomically write the portable receipt archive to a NEW `0600` file at `path`,
    /// refusing to overwrite any existing file.
    pub fn save(&self, path: &Path) -> Result<(), ReceiptError> {
        self.save_with_force(path, false)
    }

    /// Validate and atomically write the portable receipt archive to `path` (`0600`).
    /// Refuses overwriting an existing file unless `force == true`.
    pub fn save_with_force(&self, path: &Path, force: bool) -> Result<(), ReceiptError> {
        self.validate()?;
        let bytes = serde_json::to_vec_pretty(self)
            .map_err(|e| ReceiptError::Json(format!("serialize portable receipt: {e}")))?;
        if force {
            atomic_write_0600(path, &bytes).map_err(ReceiptError::Io)
        } else {
            atomic_write_new_0600(path, &bytes).map_err(ReceiptError::Io)
        }
    }

    /// Read and strictly validate a portable receipt archive from `path` (bounded regular-file read,
    /// zero panics).
    pub fn load(path: &Path) -> Result<Self, ReceiptError> {
        let bytes = read_regular_file_bounded(path, MAX_PORTABLE_FILE_BYTES)
            .map_err(ReceiptError::Io)?;
        let archive: Self = serde_json::from_slice(&bytes)
            .map_err(|e| ReceiptError::Json(format!("{}: {e}", path.display())))?;
        archive.validate()?;
        Ok(archive)
    }
}
