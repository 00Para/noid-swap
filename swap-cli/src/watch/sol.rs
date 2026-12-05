//! Dual-RPC Solana watcher over [`crate::watch::JsonRpc`].
//!
//! Zero external dependencies: includes a strict RFC 4648 canonical Base64 decoder,
//! BPF Loader Upgradeable program/immutability verification, 228-byte `LockAccount`
//! + `compute_lock_id` + `sol_poseidon2b::addr_raw` verification, SPL Token v1 parsing
//! (explicitly banning Token-2022), skipped-slot `getBlockTime` backoff, and dual-RPC
//! consensus / skew checks.

use serde_json::{json, Value};
use sol_htlc::constants::{
    decode_base58_32, encode_base58_32, BPF_LOADER_UPGRADEABLE_ID, ESCROW_PDA_SEED, NATIVE_SOL_MINT,
    SPL_TOKEN_2022_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID, VAULT_PDA_SEED,
};
use sol_htlc::crypto::{compute_lock_id, ct_eq32, find_program_address};
use sol_htlc::spl::{
    parse_spl_mint, parse_spl_token_account, SplMintView, SplTokenAccountView,
    SPL_TOKEN_ACCOUNT_SIZE,
};
use sol_htlc::state::{LockAccount, LockStatus, LOCK_ACCOUNT_SIZE};

use crate::sol_params::{SolGates, SolProfileName, MAINNET_GENESIS_HASH};
use crate::watch::{JsonRpc, RpcError};

/// Maximum skipped-slot stepbacks for `getBlockTime(slot)`.
pub const MAX_SKIPPED_SLOT_BACKOFF: u64 = 5;

/// Solana Upgradeable Loader wire constants.
const UPGRADEABLE_PROGRAM_SIZE: usize = 36;
const UPGRADEABLE_PROGRAMDATA_HEADER_SIZE: usize = 45;
const UPGRADEABLE_TAG_PROGRAM: u32 = 2;
const UPGRADEABLE_TAG_PROGRAMDATA: u32 = 3;
const ELF_MAGIC: [u8; 4] = [0x7f, 0x45, 0x4c, 0x46];

// ------------------------------------------------------------------ Strict RFC 4648 Base64

const BASE64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

#[inline]
fn b64_val(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(26 + (b - b'a')),
        b'0'..=b'9' => Some(52 + (b - b'0')),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// Pure-Rust strict RFC 4648 canonical Base64 decoder.
///
/// Rejects:
/// - Any length not divisible by 4
/// - Any whitespace or non-Base64 character
/// - Any `=` outside the final 1 or 2 padding bytes
/// - Any non-zero trailing pad bits (non-canonical encodings)
pub fn decode_base64_strict(s: &str) -> Result<Vec<u8>, RpcError> {
    let bytes = s.as_bytes();
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    if bytes.len() % 4 != 0 {
        return Err(RpcError::Decode(format!(
            "invalid base64 length {} (must be a multiple of 4)",
            bytes.len()
        )));
    }

    let groups = bytes.len() / 4;
    let mut out = Vec::with_capacity(groups * 3);

    for (g, chunk) in bytes.chunks_exact(4).enumerate() {
        let is_last = g + 1 == groups;
        let [c0, c1, c2, c3] = [chunk[0], chunk[1], chunk[2], chunk[3]];

        let v0 = b64_val(c0)
            .ok_or_else(|| RpcError::Decode("invalid base64 character in position 0".into()))?;
        let v1 = b64_val(c1)
            .ok_or_else(|| RpcError::Decode("invalid base64 character in position 1".into()))?;

        if c2 == b'=' {
            if !is_last || c3 != b'=' {
                return Err(RpcError::Decode("malformed base64 padding".into()));
            }
            // 2 padding chars: bottom 4 bits of v1 MUST be zero (canonical RFC 4648).
            if (v1 & 0x0f) != 0 {
                return Err(RpcError::Decode(
                    "non-canonical base64 trailing pad bits (2-pad)".into(),
                ));
            }
            out.push((v0 << 2) | (v1 >> 4));
        } else if c3 == b'=' {
            if !is_last {
                return Err(RpcError::Decode("mid-stream base64 padding".into()));
            }
            let v2 = b64_val(c2)
                .ok_or_else(|| RpcError::Decode("invalid base64 character in position 2".into()))?;
            // 1 padding char: bottom 2 bits of v2 MUST be zero (canonical RFC 4648).
            if (v2 & 0x03) != 0 {
                return Err(RpcError::Decode(
                    "non-canonical base64 trailing pad bits (1-pad)".into(),
                ));
            }
            out.push((v0 << 2) | (v1 >> 4));
            out.push((v1 << 4) | (v2 >> 2));
        } else {
            let v2 = b64_val(c2)
                .ok_or_else(|| RpcError::Decode("invalid base64 character in position 2".into()))?;
            let v3 = b64_val(c3)
                .ok_or_else(|| RpcError::Decode("invalid base64 character in position 3".into()))?;
            out.push((v0 << 2) | (v1 >> 4));
            out.push((v1 << 4) | (v2 >> 2));
            out.push((v2 << 6) | v3);
        }
    }

    Ok(out)
}

/// Canonical RFC 4648 Base64 encoder (used in fixtures and tests).
pub fn encode_base64(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0];
        let b1 = chunk.get(1).copied().unwrap_or(0);
        let b2 = chunk.get(2).copied().unwrap_or(0);
        out.push(BASE64_ALPHABET[(b0 >> 2) as usize] as char);
        out.push(BASE64_ALPHABET[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(BASE64_ALPHABET[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(BASE64_ALPHABET[(b2 & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

// ------------------------------------------------------------------ Snapshot & Observation Types

/// Verified BPF Loader Upgradeable status of the Solana HTLC program.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SolProgramStatus {
    pub program_id: [u8; 32],
    pub program_data_address: [u8; 32],
    pub immutable: bool,
    pub upgrade_authority: Option<[u8; 32]>,
}

/// Verified on-chain `LockAccount` observed at `escrow_pda`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ObservedSolLock {
    pub escrow_pda: [u8; 32],
    pub escrow_lamports: u64,
    pub account: LockAccount,
    /// `true` iff `account.status == LockStatus::Claimed` AND
    /// `sol_poseidon2b::addr_raw(&account.revealed_secret) == account.lock_addr`.
    pub revealed_secret_valid: bool,
}

/// Tri-state result for an optional Solana account lookup (`HIGH-7`).
///
/// Explicitly distinguishes an account that was NOT queried (`NotQueried` — fail-closed!)
/// from one that was queried and returned `null` (`Absent`), vs `Present(T)`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum QueriedAccount<T> {
    NotQueried,
    Absent,
    Present(T),
}

impl<T> QueriedAccount<T> {
    pub fn as_present(&self) -> Option<&T> {
        match self {
            QueriedAccount::Present(v) => Some(v),
            _ => None,
        }
    }
}

/// One finalized poll of a single Solana JSON-RPC node.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SolNodeSnapshot {
    pub observed_at: u64,
    pub genesis_hash: String,
    pub slot: u64,
    pub block_time: i64,
    pub program_status: SolProgramStatus,
    pub lock: Option<ObservedSolLock>,
    pub vault_account: QueriedAccount<SplTokenAccountView>,
    pub receiver_ta_account: QueriedAccount<SplTokenAccountView>,
    pub sender_ta_account: QueriedAccount<SplTokenAccountView>,
    pub mint_account: QueriedAccount<SplMintView>,
    pub receiver_balance_lamports: Option<u64>,
    pub live_zero_rent_lamports: Option<u64>,
    pub live_ata_rent_lamports: Option<u64>,
    pub live_escrow_rent_lamports: Option<u64>,
}

/// Dual-RPC Solana observation combining primary + optional independent second node.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SolObservation {
    pub primary: SolNodeSnapshot,
    pub second: Option<SolNodeSnapshot>,
    pub second_error: Option<String>,
    pub single_node_ok: bool,
}

/// Parameters describing which Solana accounts to poll for a swap.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SolWatchQuery {
    pub program_id: [u8; 32],
    pub mint: [u8; 32],
    pub receiver: [u8; 32],
    pub expected_lock_id: Option<[u8; 32]>,
    pub escrow_pda: Option<[u8; 32]>,
    pub vault_pda: Option<[u8; 32]>,
    pub receiver_ta: Option<[u8; 32]>,
    pub sender_ta: Option<[u8; 32]>,
}

// ------------------------------------------------------------------ RPC Parsing Helpers

struct RawAccountInfo {
    lamports: u64,
    owner: [u8; 32],
    executable: bool,
    data: Vec<u8>,
}

/// Anti-griefing parity with `sol_htlc`: a pre-funded System-owned 0-byte
/// non-executable account at a deterministic PDA/ATA has not been initialized yet
/// (anyone can transfer lamports to an uninitialized address on Solana).
fn is_uninitialized_system_account(acc: &RawAccountInfo) -> bool {
    acc.owner == SYSTEM_PROGRAM_ID && acc.data.is_empty() && !acc.executable
}

fn fetch_account_info(
    rpc: &dyn JsonRpc,
    pubkey: &[u8; 32],
) -> Result<Option<RawAccountInfo>, RpcError> {
    let pk_b58 = encode_base58_32(pubkey);
    let val = rpc.call(
        "getAccountInfo",
        json!([pk_b58.as_str(), {"encoding": "base64", "commitment": "finalized"}]),
    )?;
    let obj = val
        .as_object()
        .ok_or_else(|| RpcError::Decode("getAccountInfo: result is not an object".into()))?;
    let account_val = obj
        .get("value")
        .ok_or_else(|| RpcError::Decode("getAccountInfo: missing 'value' field".into()))?;
    if account_val.is_null() {
        return Ok(None);
    }
    let acc = account_val
        .as_object()
        .ok_or_else(|| RpcError::Decode("getAccountInfo: value is neither null nor object".into()))?;

    let lamports = acc
        .get("lamports")
        .and_then(Value::as_u64)
        .ok_or_else(|| RpcError::Decode("getAccountInfo: missing or invalid u64 'lamports'".into()))?;
    let owner_str = acc
        .get("owner")
        .and_then(Value::as_str)
        .ok_or_else(|| RpcError::Decode("getAccountInfo: missing string 'owner'".into()))?;
    let owner = decode_base58_32(owner_str)
        .map_err(|_| RpcError::Decode(format!("getAccountInfo: invalid Base58 owner {owner_str:?}")))?;
    let executable = acc
        .get("executable")
        .and_then(Value::as_bool)
        .ok_or_else(|| RpcError::Decode("getAccountInfo: missing boolean 'executable'".into()))?;
    let data_arr = acc
        .get("data")
        .and_then(Value::as_array)
        .ok_or_else(|| RpcError::Decode("getAccountInfo: missing [base64, \"base64\"] 'data'".into()))?;
    if data_arr.len() < 2
        || data_arr[1].as_str() != Some("base64")
        || !data_arr[0].is_string()
    {
        return Err(RpcError::Decode(
            "getAccountInfo: expected data = [base64_string, \"base64\"]".into(),
        ));
    }
    let data = decode_base64_strict(data_arr[0].as_str().unwrap())?;
    Ok(Some(RawAccountInfo { lamports, owner, executable, data }))
}

fn fetch_block_time_with_backoff(rpc: &dyn JsonRpc, start_slot: u64) -> Result<(u64, i64), RpcError> {
    for offset in 0..=MAX_SKIPPED_SLOT_BACKOFF {
        let Some(candidate) = start_slot.checked_sub(offset) else {
            break;
        };
        match rpc.call("getBlockTime", json!([candidate])) {
            Ok(Value::Null) => continue,
            Ok(v) => {
                let ts = v.as_i64().ok_or_else(|| {
                    RpcError::Decode(format!("getBlockTime({candidate}): expected integer or null"))
                })?;
                if ts <= 0 {
                    return Err(RpcError::Decode(format!(
                        "getBlockTime({candidate}): non-positive timestamp {ts}"
                    )));
                }
                return Ok((candidate, ts));
            }
            Err(RpcError::Remote { code, .. }) if code == -32004 || code == -32009 => continue,
            Err(e) => return Err(e),
        }
    }
    Err(RpcError::Decode(format!(
        "getBlockTime: all slots [{start_slot}..={}] were skipped or unavailable",
        start_slot.saturating_sub(MAX_SKIPPED_SLOT_BACKOFF)
    )))
}

fn parse_program_status(
    rpc: &dyn JsonRpc,
    program_id: &[u8; 32],
) -> Result<SolProgramStatus, RpcError> {
    let prog = fetch_account_info(rpc, program_id)?.ok_or_else(|| {
        RpcError::Decode(format!(
            "program account {} does not exist",
            encode_base58_32(program_id)
        ))
    })?;
    if prog.owner != BPF_LOADER_UPGRADEABLE_ID {
        return Err(RpcError::Decode(format!(
            "program {} owner {} is not BPF Loader Upgradeable",
            encode_base58_32(program_id),
            encode_base58_32(&prog.owner)
        )));
    }
    if !prog.executable {
        return Err(RpcError::Decode(format!(
            "program account {} is not executable",
            encode_base58_32(program_id)
        )));
    }
    if prog.data.len() != UPGRADEABLE_PROGRAM_SIZE {
        return Err(RpcError::Decode(format!(
            "program account data length {} != {UPGRADEABLE_PROGRAM_SIZE}",
            prog.data.len()
        )));
    }
    let tag = u32::from_le_bytes([prog.data[0], prog.data[1], prog.data[2], prog.data[3]]);
    if tag != UPGRADEABLE_TAG_PROGRAM {
        return Err(RpcError::Decode(format!(
            "program account tag {tag} != {UPGRADEABLE_TAG_PROGRAM}"
        )));
    }
    let mut program_data_address = [0u8; 32];
    program_data_address.copy_from_slice(&prog.data[4..36]);

    // HIGH-1: verify programDataAddress equals canonical PDA `find_program_address(&[program_id], &BPF_LOADER_UPGRADEABLE_ID)`.
    let (canonical_pd, _) = find_program_address(&[program_id], &BPF_LOADER_UPGRADEABLE_ID)
        .ok_or_else(|| {
            RpcError::Decode(format!(
                "failed to derive canonical programdata PDA for program {}",
                encode_base58_32(program_id)
            ))
        })?;
    if !ct_eq32(&program_data_address, &canonical_pd) {
        return Err(RpcError::Decode(format!(
            "program {} programDataAddress {} does not match canonical PDA {}",
            encode_base58_32(program_id),
            encode_base58_32(&program_data_address),
            encode_base58_32(&canonical_pd)
        )));
    }

    let pd = fetch_account_info(rpc, &program_data_address)?.ok_or_else(|| {
        RpcError::Decode(format!(
            "programdata account {} does not exist",
            encode_base58_32(&program_data_address)
        ))
    })?;
    if pd.owner != BPF_LOADER_UPGRADEABLE_ID {
        return Err(RpcError::Decode(format!(
            "programdata {} owner is not BPF Loader Upgradeable",
            encode_base58_32(&program_data_address)
        )));
    }
    if pd.executable {
        return Err(RpcError::Decode(format!(
            "programdata {} must not be executable",
            encode_base58_32(&program_data_address)
        )));
    }
    if pd.data.len() < UPGRADEABLE_PROGRAMDATA_HEADER_SIZE + ELF_MAGIC.len() {
        return Err(RpcError::Decode(format!(
            "programdata {} too short ({} bytes, need >= {})",
            encode_base58_32(&program_data_address),
            pd.data.len(),
            UPGRADEABLE_PROGRAMDATA_HEADER_SIZE + ELF_MAGIC.len()
        )));
    }
    let pd_tag = u32::from_le_bytes([pd.data[0], pd.data[1], pd.data[2], pd.data[3]]);
    if pd_tag != UPGRADEABLE_TAG_PROGRAMDATA {
        return Err(RpcError::Decode(format!(
            "programdata tag {pd_tag} != {UPGRADEABLE_TAG_PROGRAMDATA}"
        )));
    }
    if pd.data[UPGRADEABLE_PROGRAMDATA_HEADER_SIZE..UPGRADEABLE_PROGRAMDATA_HEADER_SIZE + 4]
        != ELF_MAGIC
    {
        return Err(RpcError::Decode(format!(
            "programdata {} missing valid sBPF \\x7fELF magic at offset {UPGRADEABLE_PROGRAMDATA_HEADER_SIZE}",
            encode_base58_32(&program_data_address)
        )));
    }
    let upgrade_authority = match pd.data[12] {
        0 => None,
        1 => {
            let mut auth = [0u8; 32];
            auth.copy_from_slice(&pd.data[13..45]);
            Some(auth)
        }
        other => {
            return Err(RpcError::Decode(format!(
                "programdata invalid upgrade_authority option tag {other}"
            )));
        }
    };
    let immutable = upgrade_authority.is_none();

    Ok(SolProgramStatus {
        program_id: *program_id,
        program_data_address,
        immutable,
        upgrade_authority,
    })
}

fn fetch_spl_token_account(
    rpc: &dyn JsonRpc,
    pubkey: &[u8; 32],
    label: &str,
) -> Result<Option<SplTokenAccountView>, RpcError> {
    let Some(acc) = fetch_account_info(rpc, pubkey)? else {
        return Ok(None);
    };
    if is_uninitialized_system_account(&acc) {
        return Ok(None);
    }
    if acc.owner == SPL_TOKEN_2022_PROGRAM_ID {
        return Err(RpcError::Decode(format!(
            "{label} ({}) is owned by SPL Token-2022 which is explicitly unsupported",
            encode_base58_32(pubkey)
        )));
    }
    if acc.owner != SPL_TOKEN_PROGRAM_ID {
        return Err(RpcError::Decode(format!(
            "{label} ({}) owner {} != SPL Token v1 program",
            encode_base58_32(pubkey),
            encode_base58_32(&acc.owner)
        )));
    }
    if acc.executable {
        return Err(RpcError::Decode(format!("{label} must not be executable")));
    }
    let view = parse_spl_token_account(&acc.data)
        .map_err(|e| RpcError::Decode(format!("{label}: SPL token account decode failed: {e}")))?;
    Ok(Some(view))
}

fn fetch_spl_mint(rpc: &dyn JsonRpc, mint: &[u8; 32]) -> Result<Option<SplMintView>, RpcError> {
    let Some(acc) = fetch_account_info(rpc, mint)? else {
        return Ok(None);
    };
    if acc.owner == SPL_TOKEN_2022_PROGRAM_ID {
        return Err(RpcError::Decode(format!(
            "mint {} is owned by SPL Token-2022 which is explicitly unsupported",
            encode_base58_32(mint)
        )));
    }
    if acc.owner != SPL_TOKEN_PROGRAM_ID {
        return Err(RpcError::Decode(format!(
            "mint {} owner {} != SPL Token v1 program",
            encode_base58_32(mint),
            encode_base58_32(&acc.owner)
        )));
    }
    if acc.executable {
        return Err(RpcError::Decode("mint account must not be executable".into()));
    }
    let view = parse_spl_mint(&acc.data)
        .map_err(|e| RpcError::Decode(format!("mint: SPL mint decode failed: {e}")))?;
    Ok(Some(view))
}

fn fetch_balance(rpc: &dyn JsonRpc, pubkey: &[u8; 32]) -> Result<u64, RpcError> {
    let pk_b58 = encode_base58_32(pubkey);
    let val = rpc.call(
        "getBalance",
        json!([pk_b58.as_str(), {"commitment": "finalized"}]),
    )?;
    val.as_object()
        .and_then(|o| o.get("value"))
        .and_then(Value::as_u64)
        .ok_or_else(|| RpcError::Decode("getBalance: missing or invalid u64 'value'".into()))
}

fn fetch_minimum_balance_for_rent_exemption(
    rpc: &dyn JsonRpc,
    data_len: usize,
) -> Result<u64, RpcError> {
    let val = rpc.call(
        "getMinimumBalanceForRentExemption",
        json!([data_len, {"commitment": "finalized"}]),
    )?;
    let lamports = val.as_u64().ok_or_else(|| {
        RpcError::Decode(format!(
            "getMinimumBalanceForRentExemption({data_len}): expected positive u64"
        ))
    })?;
    if lamports == 0 {
        return Err(RpcError::Decode(format!(
            "getMinimumBalanceForRentExemption({data_len}): returned 0 lamports"
        )));
    }
    Ok(lamports)
}

// ------------------------------------------------------------------ Public Poll Functions

/// Poll a single Solana JSON-RPC endpoint at `"finalized"` commitment.
pub fn poll_sol_node(
    rpc: &dyn JsonRpc,
    query: &SolWatchQuery,
    now_unix: u64,
) -> Result<SolNodeSnapshot, RpcError> {
    let genesis_hash = rpc
        .call("getGenesisHash", json!([]))?
        .as_str()
        .ok_or_else(|| RpcError::Decode("getGenesisHash: expected string".into()))?
        .to_string();
    if decode_base58_32(&genesis_hash).is_err() {
        return Err(RpcError::Decode(format!(
            "getGenesisHash: invalid canonical Base58 genesis hash {genesis_hash:?}"
        )));
    }

    let slot = rpc
        .call("getSlot", json!([{"commitment": "finalized"}]))?
        .as_u64()
        .ok_or_else(|| RpcError::Decode("getSlot: expected u64".into()))?;
    let (_bt_slot, block_time) = fetch_block_time_with_backoff(rpc, slot)?;

    let program_status = parse_program_status(rpc, &query.program_id)?;

    // HIGH-1: if expected_lock_id is known, derive canonical escrow_pda and reject any mismatched query.escrow_pda.
    let canonical_expected_escrow = match &query.expected_lock_id {
        Some(lid) => {
            let (pda, _) = find_program_address(&[ESCROW_PDA_SEED, lid], &query.program_id)
                .ok_or_else(|| {
                    RpcError::Decode("failed to derive canonical escrow_pda for expected_lock_id".into())
                })?;
            if let Some(given) = &query.escrow_pda {
                if !ct_eq32(given, &pda) {
                    return Err(RpcError::Decode(format!(
                        "query escrow_pda {} does not match canonical PDA {} for expected_lock_id",
                        encode_base58_32(given),
                        encode_base58_32(&pda)
                    )));
                }
            }
            Some(pda)
        }
        None => None,
    };
    let effective_escrow_pda = query.escrow_pda.or(canonical_expected_escrow);

    let lock = match effective_escrow_pda {
        None => None,
        Some(escrow_pda) => match fetch_account_info(rpc, &escrow_pda)? {
            None => None,
            Some(acc_info) if is_uninitialized_system_account(&acc_info) => None,
            Some(acc_info) => {
                if acc_info.owner != query.program_id {
                    return Err(RpcError::Decode(format!(
                        "escrow_pda {} owner {} != HTLC program {}",
                        encode_base58_32(&escrow_pda),
                        encode_base58_32(&acc_info.owner),
                        encode_base58_32(&query.program_id)
                    )));
                }
                if acc_info.executable {
                    return Err(RpcError::Decode("escrow_pda must not be executable".into()));
                }
                let account = LockAccount::decode(&acc_info.data)
                    .map_err(|e| RpcError::Decode(format!("escrow_pda LockAccount decode: {e}")))?;
                let recomputed = compute_lock_id(
                    &account.sender,
                    &account.receiver,
                    &account.mint,
                    account.amount,
                    &account.lock_addr,
                    account.timelock,
                );
                if !ct_eq32(&recomputed, &account.lock_id) {
                    return Err(RpcError::Decode(
                        "escrow_pda lock_id does not match SHA-256 recomputation of LockAccount fields"
                            .into(),
                    ));
                }
                if let Some(expected) = &query.expected_lock_id {
                    if !ct_eq32(&account.lock_id, expected) {
                        return Err(RpcError::Decode(
                            "escrow_pda lock_id does not match expected_lock_id".into(),
                        ));
                    }
                }
                // HIGH-1: verify canonical escrow_pda & escrow_bump from decoded account.lock_id.
                let (canonical_escrow, canonical_escrow_bump) =
                    find_program_address(&[ESCROW_PDA_SEED, &account.lock_id], &query.program_id)
                        .ok_or_else(|| {
                            RpcError::Decode("failed to derive canonical escrow_pda from LockAccount".into())
                        })?;
                if !ct_eq32(&escrow_pda, &canonical_escrow) {
                    return Err(RpcError::Decode(format!(
                        "escrow_pda {} does not match canonical PDA {} for decoded lock_id",
                        encode_base58_32(&escrow_pda),
                        encode_base58_32(&canonical_escrow)
                    )));
                }
                if account.escrow_bump != canonical_escrow_bump {
                    return Err(RpcError::Decode(format!(
                        "LockAccount escrow_bump {} != canonical bump {canonical_escrow_bump}",
                        account.escrow_bump
                    )));
                }
                // HIGH-1: for SPL locks, verify canonical vault_pda & vault_bump AND query.vault_pda match.
                if account.mint != NATIVE_SOL_MINT {
                    let (canonical_vault, canonical_vault_bump) = find_program_address(
                        &[VAULT_PDA_SEED, &account.lock_id],
                        &query.program_id,
                    )
                    .ok_or_else(|| {
                        RpcError::Decode("failed to derive canonical vault_pda from LockAccount".into())
                    })?;
                    if account.vault_bump != canonical_vault_bump {
                        return Err(RpcError::Decode(format!(
                            "LockAccount vault_bump {} != canonical vault bump {canonical_vault_bump}",
                            account.vault_bump
                        )));
                    }
                    if query.vault_pda != Some(canonical_vault) {
                        return Err(RpcError::Decode(format!(
                            "SPL query.vault_pda ({:?}) does not match canonical vault_pda {}",
                            query.vault_pda.map(|p| encode_base58_32(&p).as_str().to_string()),
                            encode_base58_32(&canonical_vault)
                        )));
                    }
                }
                let revealed_secret_valid = if account.status == LockStatus::Claimed {
                    ct_eq32(
                        &sol_poseidon2b::addr_raw(&account.revealed_secret),
                        &account.lock_addr,
                    )
                } else {
                    false
                };
                Some(ObservedSolLock {
                    escrow_pda,
                    escrow_lamports: acc_info.lamports,
                    account,
                    revealed_secret_valid,
                })
            }
        },
    };

    let (vault_account, receiver_ta_account, sender_ta_account, mint_account) =
        if query.mint != NATIVE_SOL_MINT {
            let vault = match &query.vault_pda {
                Some(pk) => match fetch_spl_token_account(rpc, pk, "vault_pda")? {
                    Some(v) => QueriedAccount::Present(v),
                    None => QueriedAccount::Absent,
                },
                None => QueriedAccount::NotQueried,
            };
            let rta = match &query.receiver_ta {
                Some(pk) => match fetch_spl_token_account(rpc, pk, "receiver_ta")? {
                    Some(v) => QueriedAccount::Present(v),
                    None => QueriedAccount::Absent,
                },
                None => QueriedAccount::NotQueried,
            };
            let sta = match &query.sender_ta {
                Some(pk) => match fetch_spl_token_account(rpc, pk, "sender_ta")? {
                    Some(v) => QueriedAccount::Present(v),
                    None => QueriedAccount::Absent,
                },
                None => QueriedAccount::NotQueried,
            };
            let mint = match fetch_spl_mint(rpc, &query.mint)? {
                Some(v) => QueriedAccount::Present(v),
                None => QueriedAccount::Absent,
            };
            (vault, rta, sta, mint)
        } else {
            (
                QueriedAccount::NotQueried,
                QueriedAccount::NotQueried,
                QueriedAccount::NotQueried,
                QueriedAccount::NotQueried,
            )
        };

    let receiver_balance_lamports = Some(fetch_balance(rpc, &query.receiver)?);
    let live_zero_rent_lamports = Some(fetch_minimum_balance_for_rent_exemption(rpc, 0)?);
    let live_ata_rent_lamports =
        Some(fetch_minimum_balance_for_rent_exemption(rpc, SPL_TOKEN_ACCOUNT_SIZE)?);
    let live_escrow_rent_lamports =
        Some(fetch_minimum_balance_for_rent_exemption(rpc, LOCK_ACCOUNT_SIZE)?);

    Ok(SolNodeSnapshot {
        observed_at: now_unix,
        genesis_hash,
        slot,
        block_time,
        program_status,
        lock,
        vault_account,
        receiver_ta_account,
        sender_ta_account,
        mint_account,
        receiver_balance_lamports,
        live_zero_rent_lamports,
        live_ata_rent_lamports,
        live_escrow_rent_lamports,
    })
}

/// Poll the primary Solana RPC and (if configured) an independent second Solana RPC (`HIGH-4`)
/// with deterministic `observed_at = now_unix` (intended for recorded fixtures / `--now`).
pub fn poll_sol_dual(
    primary: &dyn JsonRpc,
    second: Option<&dyn JsonRpc>,
    query: &SolWatchQuery,
    now_unix: u64,
    single_node_ok: bool,
) -> Result<SolObservation, RpcError> {
    poll_sol_dual_with_now(primary, second, query, || now_unix, single_node_ok)
}

/// Live-clock variant of [`poll_sol_dual`] (`MED-5`): stamps `primary.observed_at` and
/// `second.observed_at` immediately after each node's RPC poll completes using `now_fn`.
///
/// Polls BOTH endpoints independently when `second` is provided:
/// - If `primary` fails and `second` succeeds, returns `Ok` using `second` as `primary`,
///   with `second = None`, `second_error = Some("primary RPC failed: ...")`, and `single_node_ok = false`,
///   so dual-RPC spend gates stay fail-closed while Bob's self-authenticating secret extraction still succeeds!
pub fn poll_sol_dual_with_now<F>(
    primary: &dyn JsonRpc,
    second: Option<&dyn JsonRpc>,
    query: &SolWatchQuery,
    mut now_fn: F,
    single_node_ok: bool,
) -> Result<SolObservation, RpcError>
where
    F: FnMut() -> u64,
{
    let r1 = poll_sol_node(primary, query, 0).map(|mut snap| {
        snap.observed_at = now_fn();
        snap
    });
    match second {
        None => {
            let primary_snap = r1?;
            Ok(SolObservation {
                primary: primary_snap,
                second: None,
                second_error: None,
                single_node_ok,
            })
        }
        Some(rpc2) => {
            let r2 = poll_sol_node(rpc2, query, 0).map(|mut snap| {
                snap.observed_at = now_fn();
                snap
            });
            match (r1, r2) {
                (Ok(s1), Ok(s2)) => Ok(SolObservation {
                    primary: s1,
                    second: Some(s2),
                    second_error: None,
                    single_node_ok,
                }),
                (Ok(s1), Err(e2)) => Ok(SolObservation {
                    primary: s1,
                    second: None,
                    second_error: Some(e2.to_string()),
                    single_node_ok,
                }),
                (Err(e1), Ok(s2)) => Ok(SolObservation {
                    primary: s2,
                    second: None,
                    second_error: Some(format!("primary RPC failed: {e1}")),
                    single_node_ok: false,
                }),
                (Err(e1), Err(e2)) => Err(RpcError::Decode(format!(
                    "both Solana RPCs failed: primary=({e1}); second=({e2})"
                ))),
            }
        }
    }
}

// ------------------------------------------------------------------ Consensus Methods

fn mint_metadata_eq(a: &QueriedAccount<SplMintView>, b: &QueriedAccount<SplMintView>) -> bool {
    match (a, b) {
        (QueriedAccount::NotQueried, QueriedAccount::NotQueried)
        | (QueriedAccount::Absent, QueriedAccount::Absent) => true,
        (QueriedAccount::Present(x), QueriedAccount::Present(y)) => {
            // MEDIUM-1: compare immutable/authority metadata ONLY, ignoring live `supply`!
            x.decimals == y.decimals
                && x.is_initialized == y.is_initialized
                && x.mint_authority == y.mint_authority
                && x.freeze_authority == y.freeze_authority
        }
        _ => false,
    }
}

impl SolObservation {
    /// Conservative LOWER bound of cluster `blockTime` across RPCs — used for Bob's
    /// `Refund` maturity (`min_block_time >= timelock`, audit CRITICAL-3).
    pub fn consensus_min_block_time(&self) -> i64 {
        match &self.second {
            Some(s) => self.primary.block_time.min(s.block_time),
            None => self.primary.block_time,
        }
    }

    /// Conservative UPPER bound of cluster `blockTime` across RPCs — used for Alice's
    /// `Claim` expiry/cutoff (`max_block_time < timelock` and `<= timelock - M_A`) and
    /// Bob's `Lock` window (audit CRITICAL-3).
    pub fn consensus_max_block_time(&self) -> i64 {
        match &self.second {
            Some(s) => self.primary.block_time.max(s.block_time),
            None => self.primary.block_time,
        }
    }

    /// Conservative lower bound of `escrow_lamports` across observed RPCs (`MEDIUM-1`, prevents 1-lamport dust DoS).
    pub fn consensus_min_escrow_lamports(&self) -> Option<u64> {
        match (
            &self.primary.lock,
            self.second.as_ref().and_then(|s| s.lock.as_ref()),
        ) {
            (Some(a), Some(b)) => Some(a.escrow_lamports.min(b.escrow_lamports)),
            (Some(a), None) => Some(a.escrow_lamports),
            _ => None,
        }
    }

    /// Conservative lower bound of `receiver_balance_lamports` across observed RPCs (`MEDIUM-1`).
    pub fn consensus_min_receiver_balance(&self) -> Option<u64> {
        match (
            self.primary.receiver_balance_lamports,
            self.second.as_ref().and_then(|s| s.receiver_balance_lamports),
        ) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            _ => None,
        }
    }

    fn consensus_max_positive_rent(primary: Option<u64>, second: Option<Option<u64>>) -> Option<u64> {
        let a = primary.filter(|&v| v > 0)?;
        match second {
            None => Some(a),
            Some(opt_b) => {
                let b = opt_b.filter(|&v| v > 0)?;
                Some(a.max(b))
            }
        }
    }

    /// Conservative UPPER bound of live 0-byte rent-exemption minimum across observed RPCs.
    /// Fails closed (`None`) if any observed RPC omitted it or returned `0`.
    pub fn consensus_max_zero_rent(&self) -> Option<u64> {
        Self::consensus_max_positive_rent(
            self.primary.live_zero_rent_lamports,
            self.second.as_ref().map(|s| s.live_zero_rent_lamports),
        )
    }

    /// Conservative UPPER bound of live 165-byte SPL ATA/vault rent-exemption minimum across
    /// observed RPCs. Fails closed (`None`) if any observed RPC omitted it or returned `0`.
    pub fn consensus_max_ata_rent(&self) -> Option<u64> {
        Self::consensus_max_positive_rent(
            self.primary.live_ata_rent_lamports,
            self.second.as_ref().map(|s| s.live_ata_rent_lamports),
        )
    }

    /// Conservative UPPER bound of live 228-byte `LockAccount` escrow rent-exemption minimum
    /// across observed RPCs. Fails closed (`None`) if any observed RPC omitted it or returned `0`.
    pub fn consensus_max_escrow_rent(&self) -> Option<u64> {
        Self::consensus_max_positive_rent(
            self.primary.live_escrow_rent_lamports,
            self.second.as_ref().map(|s| s.live_escrow_rent_lamports),
        )
    }

    /// Evaluate ALL dual-RPC F5 consensus invariants and pinned genesis hash checks.
    /// Returns an empty `Vec` iff consensus is clean and safe to act on.
    pub fn dual_node_issues(&self, gates: &SolGates) -> Vec<String> {
        self.dual_node_issues_with_genesis(gates, None)
    }

    /// Evaluate dual-RPC F5 consensus invariants with an optional non-Mainnet
    /// genesis hash override (used by `--sol-genesis-hash` on local/devnet validators).
    pub fn dual_node_issues_with_genesis(
        &self,
        gates: &SolGates,
        expected_genesis_override: Option<&str>,
    ) -> Vec<String> {
        let mut issues = Vec::new();

        // 1. Cluster genesis hash verification (primary & second).
        // Fail closed at the library level too if anyone attempts to override Mainnet.
        let expected_genesis =
            if gates.name == SolProfileName::SolMainnet && expected_genesis_override.is_some() {
                issues.push("--sol-genesis-hash / genesis override is forbidden on sol-mainnet".into());
                gates.cluster.genesis_hash()
            } else if expected_genesis_override.is_some_and(|g| g == MAINNET_GENESIS_HASH) {
                issues.push(
                    "--sol-genesis-hash / genesis override cannot use MAINNET_GENESIS_HASH on non-mainnet profiles"
                        .into(),
                );
                gates.cluster.genesis_hash()
            } else {
                expected_genesis_override.or_else(|| gates.cluster.genesis_hash())
            };
        if let Some(expected) = expected_genesis {
            if self.primary.genesis_hash != expected {
                issues.push(format!(
                    "primary Solana RPC genesis hash mismatch: got {}, expected {} ({})",
                    self.primary.genesis_hash, expected, gates.cluster
                ));
            }
            if let Some(second) = &self.second {
                if second.genesis_hash != expected {
                    issues.push(format!(
                        "second Solana RPC genesis hash mismatch: got {}, expected {} ({})",
                        second.genesis_hash, expected, gates.cluster
                    ));
                }
            }
        }

        // 2. Second-node requirement (Mainnet NEVER allows single-node bypass; configured failing RPC never bypassed).
        let Some(second) = &self.second else {
            if gates.requires_second_node {
                let single_allowed = self.second_error.is_none()
                    && self.single_node_ok
                    && gates.name != SolProfileName::SolMainnet;
                if !single_allowed {
                    let detail = match &self.second_error {
                        Some(err) => format!("second Solana RPC failed: {err}"),
                        None if gates.name == SolProfileName::SolMainnet => {
                            "sol-mainnet requires two independent Solana RPCs (--single-node-ok is forbidden on mainnet)"
                                .into()
                        }
                        None => format!(
                            "{} requires a second independent Solana RPC (or pass --single-node-ok on devnet)",
                            gates.name
                        ),
                    };
                    issues.push(detail);
                }
            } else if let Some(err) = &self.second_error {
                if !self.single_node_ok {
                    issues.push(format!("second Solana RPC failed: {err}"));
                }
            }
            return issues;
        };

        // 3. Dual-RPC genesis hash agreement.
        if self.primary.genesis_hash != second.genesis_hash {
            issues.push(format!(
                "dual-RPC Solana genesis hash disagreement: primary={} vs second={}",
                self.primary.genesis_hash, second.genesis_hash
            ));
        }

        // 4. Finalized slot skew bound.
        let slot_skew = self.primary.slot.abs_diff(second.slot);
        if slot_skew > gates.max_slot_skew {
            issues.push(format!(
                "dual-RPC Solana finalized slot skew {slot_skew} exceeds max_slot_skew {} (primary={}, second={})",
                gates.max_slot_skew, self.primary.slot, second.slot
            ));
        }

        // 5. Finalized blockTime skew bound.
        let time_skew = self.primary.block_time.abs_diff(second.block_time);
        if time_skew > gates.max_time_skew_s {
            issues.push(format!(
                "dual-RPC Solana blockTime skew {time_skew}s exceeds max_time_skew_s {}s (primary={}, second={})",
                gates.max_time_skew_s, self.primary.block_time, second.block_time
            ));
        }

        // 6. Program status agreement (program_id, program_data_address, immutability, upgrade_authority).
        if self.primary.program_status != second.program_status {
            issues.push(
                "dual-RPC Solana program_status disagreement (immutability or programData mismatch)"
                    .into(),
            );
        }

        // 7. Byte-for-byte LockAccount + escrow PDA agreement (escrow_lamports uses conservative `min` — MEDIUM-1).
        match (&self.primary.lock, &second.lock) {
            (None, None) => {}
            (Some(a), Some(b)) => {
                if a.escrow_pda != b.escrow_pda
                    || a.account.to_bytes() != b.account.to_bytes()
                    || a.revealed_secret_valid != b.revealed_secret_valid
                {
                    issues.push("dual-RPC Solana LockAccount byte-for-byte disagreement".into());
                }
            }
            (a, b) => {
                issues.push(format!(
                    "dual-RPC Solana escrow_pda existence disagreement: primary={} vs second={}",
                    a.is_some(),
                    b.is_some()
                ));
            }
        }

        // 8. SPL account & mint agreement (mint ignores live `supply` — MEDIUM-1).
        if self.primary.vault_account != second.vault_account {
            issues.push("dual-RPC Solana SPL vault_pda state disagreement".into());
        }
        if self.primary.receiver_ta_account != second.receiver_ta_account {
            issues.push("dual-RPC Solana SPL receiver_ta state disagreement".into());
        }
        if self.primary.sender_ta_account != second.sender_ta_account {
            issues.push("dual-RPC Solana SPL sender_ta state disagreement".into());
        }
        if !mint_metadata_eq(&self.primary.mint_account, &second.mint_account) {
            issues.push("dual-RPC Solana SPL mint state disagreement".into());
        }

        // 9. Receiver native SOL balance presence agreement (value uses conservative `min` — MEDIUM-1).
        if self.primary.receiver_balance_lamports.is_some()
            != second.receiver_balance_lamports.is_some()
        {
            issues.push(format!(
                "dual-RPC Solana receiver SOL balance availability disagreement: primary={:?} vs second={:?}",
                self.primary.receiver_balance_lamports, second.receiver_balance_lamports
            ));
        }

        // 10. Live rent-exemption presence agreement (values use conservative `max` across epoch boundaries).
        if self.primary.live_zero_rent_lamports.is_some() != second.live_zero_rent_lamports.is_some()
            || self.primary.live_ata_rent_lamports.is_some() != second.live_ata_rent_lamports.is_some()
            || self.primary.live_escrow_rent_lamports.is_some()
                != second.live_escrow_rent_lamports.is_some()
        {
            issues.push("dual-RPC Solana live rent-exemption availability disagreement".into());
        }

        issues
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sol_params::{
        DEVNET_GENESIS_HASH, ESCROW_RENT_LAMPORTS, MAINNET_GENESIS_HASH,
        SOLANA_RENT_EXEMPT_ZERO_BYTES, SOL_DEVNET, SOL_MAINNET, SOL_REHEARSAL, VAULT_RENT_LAMPORTS,
    };
    use crate::watch::ScriptedRpc;
    use sol_htlc::constants::{DEVNET_USDC_MINT, MAINNET_USDC_MINT};
    use sol_htlc::spl::{encode_spl_mint, encode_spl_token_account, SplAccountState};

    fn legacy_rent_resp(params: &Value) -> Result<Value, RpcError> {
        match params[0].as_u64() {
            Some(0) => Ok(json!(SOLANA_RENT_EXEMPT_ZERO_BYTES)),
            Some(165) => Ok(json!(VAULT_RENT_LAMPORTS)),
            Some(228) => Ok(json!(ESCROW_RENT_LAMPORTS)),
            other => Err(RpcError::Decode(format!("unexpected rent dataLen {other:?}"))),
        }
    }

    fn make_program_bytes(pd_addr: &[u8; 32]) -> Vec<u8> {
        let mut out = vec![0u8; UPGRADEABLE_PROGRAM_SIZE];
        out[0..4].copy_from_slice(&UPGRADEABLE_TAG_PROGRAM.to_le_bytes());
        out[4..36].copy_from_slice(pd_addr);
        out
    }

    fn make_programdata_bytes(upgrade_authority: Option<[u8; 32]>, elf_ok: bool) -> Vec<u8> {
        let mut out = vec![0u8; UPGRADEABLE_PROGRAMDATA_HEADER_SIZE + 16];
        out[0..4].copy_from_slice(&UPGRADEABLE_TAG_PROGRAMDATA.to_le_bytes());
        out[4..12].copy_from_slice(&100u64.to_le_bytes());
        match upgrade_authority {
            None => out[12] = 0,
            Some(pk) => {
                out[12] = 1;
                out[13..45].copy_from_slice(&pk);
            }
        }
        if elf_ok {
            out[45..49].copy_from_slice(&ELF_MAGIC);
        }
        out
    }

    fn account_resp(lamports: u64, owner: &[u8; 32], executable: bool, data: &[u8]) -> Value {
        json!({
            "context": {"slot": 100},
            "value": {
                "lamports": lamports,
                "owner": encode_base58_32(owner).as_str(),
                "executable": executable,
                "data": [encode_base64(data), "base64"]
            }
        })
    }

    #[test]
    fn base64_strict_roundtrip_and_rejections() {
        for bytes in [
            b"".as_slice(),
            b"f",
            b"fo",
            b"foo",
            b"foob",
            b"fooba",
            b"foobar",
            &[0u8, 1, 2, 253, 254, 255],
        ] {
            let enc = encode_base64(bytes);
            assert_eq!(decode_base64_strict(&enc).unwrap(), bytes);
        }
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");

        // Reject bad length, whitespace, invalid char, bad padding, non-canonical trailing pad bits
        for bad in [
            "abc",        // length % 4 != 0
            "Zm9v\n",     // newline
            " Zm9v",      // leading space
            "Zm9!",       // invalid char
            "Zg=A",       // malformed padding
            "=====",      // bad length + padding
            "====",       // padding in pos 0
            "Zg==Zg==",   // mid-stream padding
            "Zh==",       // non-canonical 2-pad ('h' has bit 0 set: 0x21 & 0x0f != 0)
            "Zm9=",       // non-canonical 1-pad ('9' = 61, 61 & 0x03 == 1 != 0)
        ] {
            assert!(decode_base64_strict(bad).is_err(), "expected error for {bad:?}");
        }
    }

    #[test]
    fn poll_sol_node_skipped_slot_backoff_and_claimed_secret_verification() {
        let program_id = [0x11u8; 32];
        let (pd_addr, _) = find_program_address(&[&program_id], &BPF_LOADER_UPGRADEABLE_ID).unwrap();
        let sender = [0x44u8; 32];
        let receiver = [0x55u8; 32];
        let secret = [0x77u8; 32];
        let lock_addr = sol_poseidon2b::addr_raw(&secret);
        let amount = 5_000_000u64;
        let timelock = 1_700_005_000i64;
        let lock_id = compute_lock_id(&sender, &receiver, &NATIVE_SOL_MINT, amount, &lock_addr, timelock);
        let (escrow_pda, escrow_bump) =
            find_program_address(&[ESCROW_PDA_SEED, &lock_id], &program_id).unwrap();

        let lock = LockAccount {
            status: LockStatus::Claimed,
            escrow_bump,
            vault_bump: 0,
            lock_id,
            sender,
            receiver,
            mint: NATIVE_SOL_MINT,
            lock_addr,
            amount,
            timelock,
            rent_lamports: ESCROW_RENT_LAMPORTS,
            revealed_secret: secret,
        };

        let prog_b58 = encode_base58_32(&program_id).as_str().to_string();
        let pd_b58 = encode_base58_32(&pd_addr).as_str().to_string();
        let escrow_b58 = encode_base58_32(&escrow_pda).as_str().to_string();
        let prog_bytes = make_program_bytes(&pd_addr);
        let pd_bytes = make_programdata_bytes(None, true);
        let lock_bytes = lock.to_bytes();

        let rpc = ScriptedRpc(move |method, params| match method {
            "getGenesisHash" => Ok(json!(MAINNET_GENESIS_HASH)),
            "getSlot" => Ok(json!(500u64)),
            "getBlockTime" => {
                let s = params[0].as_u64().unwrap();
                match s {
                    500 => Ok(Value::Null), // skipped slot 1
                    499 => Err(RpcError::Remote { code: -32004, message: "slot skipped".into() }),
                    498 => Err(RpcError::Remote { code: -32009, message: "slot missing".into() }),
                    497 => Ok(json!(1_700_001_000i64)),
                    _ => Err(RpcError::Decode("unexpected slot".into())),
                }
            }
            "getAccountInfo" => {
                let pk = params[0].as_str().unwrap();
                if pk == prog_b58 {
                    Ok(account_resp(1_000_000, &BPF_LOADER_UPGRADEABLE_ID, true, &prog_bytes))
                } else if pk == pd_b58 {
                    Ok(account_resp(10_000_000, &BPF_LOADER_UPGRADEABLE_ID, false, &pd_bytes))
                } else if pk == escrow_b58 {
                    Ok(account_resp(ESCROW_RENT_LAMPORTS, &program_id, false, &lock_bytes))
                } else {
                    Ok(json!({"context": {"slot": 500}, "value": null}))
                }
            }
            "getBalance" => Ok(json!({"context": {"slot": 500}, "value": 10_000_000u64})),
            "getMinimumBalanceForRentExemption" => legacy_rent_resp(&params),
            other => Err(RpcError::Decode(format!("unexpected method {other}"))),
        });

        let query = SolWatchQuery {
            program_id,
            mint: NATIVE_SOL_MINT,
            receiver,
            expected_lock_id: Some(lock_id),
            escrow_pda: Some(escrow_pda),
            vault_pda: None,
            receiver_ta: None,
            sender_ta: None,
        };

        let snap = poll_sol_node(&rpc, &query, 1_700_001_005).unwrap();
        assert_eq!(snap.genesis_hash, MAINNET_GENESIS_HASH);
        assert_eq!(snap.slot, 500);
        assert_eq!(snap.block_time, 1_700_001_000);
        assert!(snap.program_status.immutable);
        assert_eq!(snap.program_status.upgrade_authority, None);
        let obs_lock = snap.lock.as_ref().unwrap();
        assert_eq!(obs_lock.account, lock);
        assert!(obs_lock.revealed_secret_valid);
        assert_eq!(snap.receiver_balance_lamports, Some(10_000_000));
        assert_eq!(snap.vault_account, QueriedAccount::NotQueried);
        assert_eq!(snap.mint_account, QueriedAccount::NotQueried);
    }

    #[test]
    fn poll_sol_node_rejects_token_2022_bad_elf_and_forged_pdas() {
        let program_id = [0x11u8; 32];
        let (pd_addr, _) = find_program_address(&[&program_id], &BPF_LOADER_UPGRADEABLE_ID).unwrap();
        let receiver = [0x55u8; 32];
        let vault_pda = [0x66u8; 32];
        let prog_b58 = encode_base58_32(&program_id).as_str().to_string();
        let pd_b58 = encode_base58_32(&pd_addr).as_str().to_string();
        let vault_b58 = encode_base58_32(&vault_pda).as_str().to_string();
        let prog_bytes = make_program_bytes(&pd_addr);
        let pd_bytes = make_programdata_bytes(Some([0x88u8; 32]), true);
        let tok_view = SplTokenAccountView {
            mint: DEVNET_USDC_MINT,
            owner: [0x33u8; 32],
            amount: 1_000_000,
            delegate: None,
            state: SplAccountState::Initialized,
            is_native: None,
            delegated_amount: 0,
            close_authority: None,
        };
        let tok_bytes = encode_spl_token_account(&tok_view);

        let rpc_t22 = ScriptedRpc(move |method, params| match method {
            "getGenesisHash" => Ok(json!(DEVNET_GENESIS_HASH)),
            "getSlot" => Ok(json!(10u64)),
            "getBlockTime" => Ok(json!(1_700_000_000i64)),
            "getAccountInfo" => {
                let pk = params[0].as_str().unwrap();
                if pk == prog_b58 {
                    Ok(account_resp(1, &BPF_LOADER_UPGRADEABLE_ID, true, &prog_bytes))
                } else if pk == pd_b58 {
                    Ok(account_resp(1, &BPF_LOADER_UPGRADEABLE_ID, false, &pd_bytes))
                } else if pk == vault_b58 {
                    // Maliciously owned by SPL Token-2022!
                    Ok(account_resp(2_039_280, &SPL_TOKEN_2022_PROGRAM_ID, false, &tok_bytes))
                } else {
                    Ok(json!({"context": {"slot": 10}, "value": null}))
                }
            }
            "getBalance" => Ok(json!({"context": {"slot": 10}, "value": 0u64})),
            "getMinimumBalanceForRentExemption" => legacy_rent_resp(&params),
            other => Err(RpcError::Decode(other.into())),
        });

        let query = SolWatchQuery {
            program_id,
            mint: DEVNET_USDC_MINT,
            receiver,
            expected_lock_id: None,
            escrow_pda: None,
            vault_pda: Some(vault_pda),
            receiver_ta: None,
            sender_ta: None,
        };

        let err = poll_sol_node(&rpc_t22, &query, 1_700_000_000).unwrap_err().to_string();
        assert!(err.contains("Token-2022"), "{err}");

        // Reject missing \x7fELF header on programdata
        let prog_b58_2 = encode_base58_32(&program_id).as_str().to_string();
        let pd_b58_2 = encode_base58_32(&pd_addr).as_str().to_string();
        let prog_bytes_2 = make_program_bytes(&pd_addr);
        let bad_pd = make_programdata_bytes(None, false);
        let rpc_bad_elf = ScriptedRpc(move |method, params| match method {
            "getGenesisHash" => Ok(json!(DEVNET_GENESIS_HASH)),
            "getSlot" => Ok(json!(10u64)),
            "getBlockTime" => Ok(json!(1_700_000_000i64)),
            "getAccountInfo" => {
                let pk = params[0].as_str().unwrap();
                if pk == prog_b58_2 {
                    Ok(account_resp(1, &BPF_LOADER_UPGRADEABLE_ID, true, &prog_bytes_2))
                } else if pk == pd_b58_2 {
                    Ok(account_resp(1, &BPF_LOADER_UPGRADEABLE_ID, false, &bad_pd))
                } else {
                    Ok(json!({"context": {"slot": 10}, "value": null}))
                }
            }
            _ => Ok(json!({"context": {"slot": 10}, "value": 0u64})),
        });
        let err = poll_sol_node(&rpc_bad_elf, &query, 1_700_000_000).unwrap_err().to_string();
        assert!(err.contains("ELF"), "{err}");

        // HIGH-1: reject forged non-canonical programDataAddress!
        let fake_pd = [0x99u8; 32];
        let prog_b58_3 = encode_base58_32(&program_id).as_str().to_string();
        let forged_prog_bytes = make_program_bytes(&fake_pd);
        let rpc_forged_pd = ScriptedRpc(move |method, params| match method {
            "getGenesisHash" => Ok(json!(DEVNET_GENESIS_HASH)),
            "getSlot" => Ok(json!(10u64)),
            "getBlockTime" => Ok(json!(1_700_000_000i64)),
            "getAccountInfo" => {
                let pk = params[0].as_str().unwrap();
                if pk == prog_b58_3 {
                    Ok(account_resp(1, &BPF_LOADER_UPGRADEABLE_ID, true, &forged_prog_bytes))
                } else {
                    Ok(json!({"context": {"slot": 10}, "value": null}))
                }
            }
            _ => Ok(json!({"context": {"slot": 10}, "value": 0u64})),
        });
        let err = poll_sol_node(&rpc_forged_pd, &query, 1_700_000_000).unwrap_err().to_string();
        assert!(err.contains("canonical PDA"), "{err}");

        // HIGH-1: reject SPL LockAccount with wrong vault_bump or missing/mismatched query.vault_pda!
        let sender = [0x44u8; 32];
        let lock_addr = sol_poseidon2b::addr_raw(&[0x77u8; 32]);
        let lock_id = compute_lock_id(&sender, &receiver, &DEVNET_USDC_MINT, 1_000_000, &lock_addr, 1_700_005_000);
        let (escrow_pda, escrow_bump) =
            find_program_address(&[ESCROW_PDA_SEED, &lock_id], &program_id).unwrap();
        let (_vault_canonical, vault_bump) =
            find_program_address(&[VAULT_PDA_SEED, &lock_id], &program_id).unwrap();
        let bad_bump_lock = LockAccount {
            status: LockStatus::Open,
            escrow_bump,
            vault_bump: vault_bump.wrapping_sub(1),
            lock_id,
            sender,
            receiver,
            mint: DEVNET_USDC_MINT,
            lock_addr,
            amount: 1_000_000,
            timelock: 1_700_005_000,
            rent_lamports: ESCROW_RENT_LAMPORTS,
            revealed_secret: [0; 32],
        };
        let prog_b58_4 = encode_base58_32(&program_id).as_str().to_string();
        let pd_b58_4 = encode_base58_32(&pd_addr).as_str().to_string();
        let escrow_b58_4 = encode_base58_32(&escrow_pda).as_str().to_string();
        let prog_bytes_4 = make_program_bytes(&pd_addr);
        let pd_bytes_4 = make_programdata_bytes(None, true);
        let lock_bytes_4 = bad_bump_lock.to_bytes();
        let rpc_bad_vbump = ScriptedRpc(move |method, params| match method {
            "getGenesisHash" => Ok(json!(DEVNET_GENESIS_HASH)),
            "getSlot" => Ok(json!(10u64)),
            "getBlockTime" => Ok(json!(1_700_000_000i64)),
            "getAccountInfo" => {
                let pk = params[0].as_str().unwrap();
                if pk == prog_b58_4 {
                    Ok(account_resp(1, &BPF_LOADER_UPGRADEABLE_ID, true, &prog_bytes_4))
                } else if pk == pd_b58_4 {
                    Ok(account_resp(1, &BPF_LOADER_UPGRADEABLE_ID, false, &pd_bytes_4))
                } else if pk == escrow_b58_4 {
                    Ok(account_resp(ESCROW_RENT_LAMPORTS, &program_id, false, &lock_bytes_4))
                } else {
                    Ok(json!({"context": {"slot": 10}, "value": null}))
                }
            }
            _ => Ok(json!({"context": {"slot": 10}, "value": 0u64})),
        });
        let q_spl = SolWatchQuery {
            program_id,
            mint: DEVNET_USDC_MINT,
            receiver,
            expected_lock_id: Some(lock_id),
            escrow_pda: Some(escrow_pda),
            vault_pda: Some(_vault_canonical),
            receiver_ta: None,
            sender_ta: None,
        };
        let err = poll_sol_node(&rpc_bad_vbump, &q_spl, 1_700_000_000).unwrap_err().to_string();
        assert!(err.contains("vault_bump"), "{err}");
    }

    #[test]
    fn poll_sol_dual_survives_primary_failure_with_fail_closed_spend_gate() {
        // HIGH-4: when primary fails and second succeeds, poll_sol_dual returns Ok with
        // primary = second_snap, second = None, single_node_ok = false, and second_error populated!
        let program_id = [0x11u8; 32];
        let (pd_addr, _) = find_program_address(&[&program_id], &BPF_LOADER_UPGRADEABLE_ID).unwrap();
        let sender = [0x44u8; 32];
        let receiver = [0x55u8; 32];
        let secret = [0x77u8; 32];
        let lock_addr = sol_poseidon2b::addr_raw(&secret);
        let lock_id = compute_lock_id(&sender, &receiver, &NATIVE_SOL_MINT, 5_000_000, &lock_addr, 1_700_005_000);
        let (escrow_pda, escrow_bump) =
            find_program_address(&[ESCROW_PDA_SEED, &lock_id], &program_id).unwrap();

        let lock = LockAccount {
            status: LockStatus::Claimed,
            escrow_bump,
            vault_bump: 0,
            lock_id,
            sender,
            receiver,
            mint: NATIVE_SOL_MINT,
            lock_addr,
            amount: 5_000_000,
            timelock: 1_700_005_000,
            rent_lamports: ESCROW_RENT_LAMPORTS,
            revealed_secret: secret,
        };
        let prog_b58 = encode_base58_32(&program_id).as_str().to_string();
        let pd_b58 = encode_base58_32(&pd_addr).as_str().to_string();
        let escrow_b58 = encode_base58_32(&escrow_pda).as_str().to_string();
        let prog_bytes = make_program_bytes(&pd_addr);
        let pd_bytes = make_programdata_bytes(None, true);
        let lock_bytes = lock.to_bytes();

        let primary_down = ScriptedRpc(|_, _| Err(RpcError::Transport("connection refused".into())));
        let second_ok = ScriptedRpc(move |method, params| match method {
            "getGenesisHash" => Ok(json!(DEVNET_GENESIS_HASH)),
            "getSlot" => Ok(json!(100u64)),
            "getBlockTime" => Ok(json!(1_700_001_000i64)),
            "getAccountInfo" => {
                let pk = params[0].as_str().unwrap();
                if pk == prog_b58 {
                    Ok(account_resp(1, &BPF_LOADER_UPGRADEABLE_ID, true, &prog_bytes))
                } else if pk == pd_b58 {
                    Ok(account_resp(1, &BPF_LOADER_UPGRADEABLE_ID, false, &pd_bytes))
                } else if pk == escrow_b58 {
                    Ok(account_resp(ESCROW_RENT_LAMPORTS, &program_id, false, &lock_bytes))
                } else {
                    Ok(json!({"context": {"slot": 100}, "value": null}))
                }
            }
            "getBalance" => Ok(json!({"context": {"slot": 100}, "value": 5_000_000u64})),
            "getMinimumBalanceForRentExemption" => legacy_rent_resp(&params),
            other => Err(RpcError::Decode(other.into())),
        });
        let query = SolWatchQuery {
            program_id,
            mint: NATIVE_SOL_MINT,
            receiver,
            expected_lock_id: Some(lock_id),
            escrow_pda: Some(escrow_pda),
            vault_pda: None,
            receiver_ta: None,
            sender_ta: None,
        };

        let obs = poll_sol_dual(&primary_down, Some(&second_ok), &query, 1_700_001_005, true).unwrap();
        assert!(obs.second.is_none());
        assert!(!obs.single_node_ok);
        assert!(obs.second_error.as_deref().unwrap().contains("primary RPC failed"));
        assert!(obs.primary.lock.as_ref().unwrap().revealed_secret_valid);
        // Spend gates stay fail-closed on BOTH Devnet and Rehearsal!
        assert!(!obs.dual_node_issues(&SOL_DEVNET).is_empty());
        assert!(!obs.dual_node_issues(&SOL_REHEARSAL).is_empty());
    }

    #[test]
    fn dual_node_consensus_clocks_and_disagreement_checks() {
        let base = SolNodeSnapshot {
            observed_at: 1_700_000_000,
            genesis_hash: MAINNET_GENESIS_HASH.into(),
            slot: 1_000,
            block_time: 1_700_000_000,
            program_status: SolProgramStatus {
                program_id: [0x11; 32],
                program_data_address: [0x22; 32],
                immutable: true,
                upgrade_authority: None,
            },
            lock: None,
            vault_account: QueriedAccount::NotQueried,
            receiver_ta_account: QueriedAccount::NotQueried,
            sender_ta_account: QueriedAccount::NotQueried,
            mint_account: QueriedAccount::Present(
                parse_spl_mint(&encode_spl_mint(&SplMintView {
                    mint_authority: None,
                    supply: 1_000_000,
                    decimals: 6,
                    is_initialized: true,
                    freeze_authority: Some([0x99; 32]),
                }))
                .unwrap(),
            ),
            receiver_balance_lamports: Some(5_000_000),
            live_zero_rent_lamports: Some(SOLANA_RENT_EXEMPT_ZERO_BYTES),
            live_ata_rent_lamports: Some(VAULT_RENT_LAMPORTS),
            live_escrow_rent_lamports: Some(ESCROW_RENT_LAMPORTS),
        };

        // Mainnet refuses single-node EVEN when single_node_ok = true
        let single_mainnet = SolObservation {
            primary: base.clone(),
            second: None,
            second_error: None,
            single_node_ok: true,
        };
        let issues = single_mainnet.dual_node_issues(&SOL_MAINNET);
        assert!(!issues.is_empty());
        assert!(issues[0].contains("forbidden on mainnet"), "{issues:?}");

        // MEDIUM-2: Rehearsal is pinned to Devnet genesis hash (rejects Mainnet genesis, accepts single Devnet node!)
        let single_rehearsal_mainnet = SolObservation {
            primary: base.clone(),
            second: None,
            second_error: None,
            single_node_ok: false,
        };
        assert!(single_rehearsal_mainnet
            .dual_node_issues(&SOL_REHEARSAL)
            .iter()
            .any(|s| s.contains("genesis hash mismatch")));
        let mut devnet_base = base.clone();
        devnet_base.genesis_hash = DEVNET_GENESIS_HASH.into();
        let single_rehearsal = SolObservation {
            primary: devnet_base,
            second: None,
            second_error: None,
            single_node_ok: false,
        };
        assert!(single_rehearsal.dual_node_issues(&SOL_REHEARSAL).is_empty());

        // Matching dual-RPC within skew limits passes and returns min/max clocks
        // MEDIUM-1: live mint `supply` drift + 1-lamport balance/escrow dust pass and use conservative `min`!
        let mut s2 = base.clone();
        s2.slot = 1_020;
        s2.block_time = 1_700_000_015;
        s2.receiver_balance_lamports = Some(5_000_001); // +1 lamport dust
        s2.mint_account = QueriedAccount::Present(SplMintView {
            mint_authority: None,
            supply: 9_999_999_999, // live supply changed between slots!
            decimals: 6,
            is_initialized: true,
            freeze_authority: Some([0x99; 32]),
        });
        let obs = SolObservation {
            primary: base.clone(),
            second: Some(s2.clone()),
            second_error: None,
            single_node_ok: false,
        };
        assert!(obs.dual_node_issues(&SOL_MAINNET).is_empty());
        assert_eq!(obs.consensus_min_block_time(), 1_700_000_000);
        assert_eq!(obs.consensus_max_block_time(), 1_700_000_015);
        assert_eq!(obs.consensus_min_receiver_balance(), Some(5_000_000));

        // Slot skew > 50 fails
        let mut skewed_slot = s2.clone();
        skewed_slot.slot = 1_051;
        let obs_bad_slot = SolObservation {
            primary: base.clone(),
            second: Some(skewed_slot),
            second_error: None,
            single_node_ok: false,
        };
        assert!(obs_bad_slot
            .dual_node_issues(&SOL_MAINNET)
            .iter()
            .any(|s| s.contains("slot skew")));

        // Time skew > 30s fails
        let mut skewed_time = s2.clone();
        skewed_time.block_time = 1_700_000_031;
        let obs_bad_time = SolObservation {
            primary: base.clone(),
            second: Some(skewed_time),
            second_error: None,
            single_node_ok: false,
        };
        assert!(obs_bad_time
            .dual_node_issues(&SOL_MAINNET)
            .iter()
            .any(|s| s.contains("blockTime skew")));

        // Wrong genesis hash for Devnet fails
        let obs_wrong_gen = SolObservation {
            primary: base.clone(),
            second: Some(s2.clone()),
            second_error: None,
            single_node_ok: false,
        };
        assert!(obs_wrong_gen
            .dual_node_issues(&SOL_DEVNET)
            .iter()
            .any(|s| s.contains("genesis hash mismatch")));

        // Mint authority/decimals/freeze mismatch between nodes fails
        let mut bad_mint = s2;
        bad_mint.mint_account = QueriedAccount::Present(SplMintView {
            mint_authority: Some(MAINNET_USDC_MINT),
            supply: 1_000_000,
            decimals: 6,
            is_initialized: true,
            freeze_authority: None,
        });
        let obs_bad_mint = SolObservation {
            primary: base,
            second: Some(bad_mint),
            second_error: None,
            single_node_ok: false,
        };
        assert!(obs_bad_mint
            .dual_node_issues(&SOL_MAINNET)
            .iter()
            .any(|s| s.contains("mint state disagreement")));
    }

    #[test]
    fn poll_sol_dual_with_now_stamps_each_node_post_poll_independently() {
        let program_id = [0x11u8; 32];
        let (pd_addr, _) = find_program_address(&[&program_id], &BPF_LOADER_UPGRADEABLE_ID).unwrap();
        let receiver = [0x55u8; 32];
        let prog_b58 = encode_base58_32(&program_id).as_str().to_string();
        let pd_b58 = encode_base58_32(&pd_addr).as_str().to_string();
        let prog_bytes = make_program_bytes(&pd_addr);
        let pd_bytes = make_programdata_bytes(None, true);

        let make_node = || {
            let p_b58 = prog_b58.clone();
            let d_b58 = pd_b58.clone();
            let pb = prog_bytes.clone();
            let db = pd_bytes.clone();
            ScriptedRpc(move |method, params| match method {
                "getGenesisHash" => Ok(json!(DEVNET_GENESIS_HASH)),
                "getSlot" => Ok(json!(100u64)),
                "getBlockTime" => Ok(json!(1_700_001_000i64)),
                "getAccountInfo" => {
                    let pk = params[0].as_str().unwrap();
                    if pk == p_b58 {
                        Ok(account_resp(1, &BPF_LOADER_UPGRADEABLE_ID, true, &pb))
                    } else if pk == d_b58 {
                        Ok(account_resp(1, &BPF_LOADER_UPGRADEABLE_ID, false, &db))
                    } else {
                        Ok(json!({"context": {"slot": 100}, "value": null}))
                    }
                }
                "getBalance" => Ok(json!({"context": {"slot": 100}, "value": 5_000_000u64})),
                "getMinimumBalanceForRentExemption" => legacy_rent_resp(&params),
                other => Err(RpcError::Decode(other.into())),
            })
        };
        let n1 = make_node();
        let n2 = make_node();
        let query = SolWatchQuery {
            program_id,
            mint: NATIVE_SOL_MINT,
            receiver,
            expected_lock_id: None,
            escrow_pda: None,
            vault_pda: None,
            receiver_ta: None,
            sender_ta: None,
        };

        let ticks = std::cell::Cell::new(1_700_001_000u64);
        let obs = poll_sol_dual_with_now(
            &n1,
            Some(&n2),
            &query,
            || {
                let next = ticks.get() + 75;
                ticks.set(next);
                next
            },
            false,
        )
        .unwrap();
        assert_eq!(obs.primary.observed_at, 1_700_001_075);
        assert_eq!(obs.second.as_ref().unwrap().observed_at, 1_700_001_150);

        let det = poll_sol_dual(&n1, Some(&n2), &query, 1_700_001_000, false).unwrap();
        assert_eq!(det.primary.observed_at, 1_700_001_000);
        assert_eq!(det.second.as_ref().unwrap().observed_at, 1_700_001_000);
    }

    #[test]
    fn dual_node_issues_with_genesis_override_rules() {
        let custom_genesis = encode_base58_32(&[0xab; 32]).as_str().to_string();
        let other_genesis = encode_base58_32(&[0xcd; 32]).as_str().to_string();
        let make_snap = |genesis_hash: &str| SolNodeSnapshot {
            observed_at: 1_700_000_000,
            genesis_hash: genesis_hash.into(),
            slot: 1_000,
            block_time: 1_700_000_000,
            program_status: SolProgramStatus {
                program_id: [0x11; 32],
                program_data_address: [0x22; 32],
                immutable: true,
                upgrade_authority: None,
            },
            lock: None,
            vault_account: QueriedAccount::NotQueried,
            receiver_ta_account: QueriedAccount::NotQueried,
            sender_ta_account: QueriedAccount::NotQueried,
            mint_account: QueriedAccount::NotQueried,
            receiver_balance_lamports: Some(5_000_000),
            live_zero_rent_lamports: Some(SOLANA_RENT_EXEMPT_ZERO_BYTES),
            live_ata_rent_lamports: Some(VAULT_RENT_LAMPORTS),
            live_escrow_rent_lamports: Some(ESCROW_RENT_LAMPORTS),
        };

        // 1. Mainnet MUST fail closed whenever an override is supplied, even if nodes match.
        let mainnet_obs = SolObservation {
            primary: make_snap(MAINNET_GENESIS_HASH),
            second: Some(make_snap(MAINNET_GENESIS_HASH)),
            second_error: None,
            single_node_ok: false,
        };
        let m_issues = mainnet_obs.dual_node_issues_with_genesis(&SOL_MAINNET, Some(&custom_genesis));
        assert!(
            m_issues.iter().any(|i| i.contains("forbidden on sol-mainnet")),
            "{m_issues:?}"
        );

        // 1b. Non-mainnet profiles forbid MAINNET_GENESIS_HASH as an override even when nodes report it.
        for g in [&SOL_DEVNET, &SOL_REHEARSAL] {
            let mm_ov = mainnet_obs.dual_node_issues_with_genesis(g, Some(MAINNET_GENESIS_HASH));
            assert!(
                mm_ov
                    .iter()
                    .any(|i| i.contains("cannot use MAINNET_GENESIS_HASH on non-mainnet profiles")),
                "{mm_ov:?}"
            );
        }

        // 2. Devnet & Rehearsal accept matching custom validator genesis hashes when overridden,
        //    while rejecting them under the default pinned DEVNET_GENESIS_HASH.
        let custom_obs = SolObservation {
            primary: make_snap(&custom_genesis),
            second: Some(make_snap(&custom_genesis)),
            second_error: None,
            single_node_ok: false,
        };
        assert!(custom_obs.dual_node_issues_with_genesis(&SOL_DEVNET, Some(&custom_genesis)).is_empty());
        assert!(custom_obs.dual_node_issues_with_genesis(&SOL_REHEARSAL, Some(&custom_genesis)).is_empty());
        assert!(custom_obs
            .dual_node_issues(&SOL_DEVNET)
            .iter()
            .any(|i| i.contains("primary Solana RPC genesis hash mismatch")));

        // 3. Mismatch against the override on either primary or second is rejected.
        let bad_sec = SolObservation {
            primary: make_snap(&custom_genesis),
            second: Some(make_snap(&other_genesis)),
            second_error: None,
            single_node_ok: false,
        };
        let sec_issues = bad_sec.dual_node_issues_with_genesis(&SOL_DEVNET, Some(&custom_genesis));
        assert!(
            sec_issues.iter().any(|i| i.contains("second Solana RPC genesis hash mismatch")),
            "{sec_issues:?}"
        );
    }

    #[test]
    fn prefunded_system_escrow_pda_is_uninitialized_while_corrupt_system_or_foreign_owner_fails() {
        let program_id = [0x11u8; 32];
        let (pd_addr, _) = find_program_address(&[&program_id], &BPF_LOADER_UPGRADEABLE_ID).unwrap();
        let sender = [0x44u8; 32];
        let receiver = [0x55u8; 32];
        let lock_addr = sol_poseidon2b::addr_raw(&[0x77u8; 32]);
        let lock_id = compute_lock_id(
            &sender,
            &receiver,
            &NATIVE_SOL_MINT,
            5_000_000,
            &lock_addr,
            1_700_005_000,
        );
        let (escrow_pda, _) =
            find_program_address(&[ESCROW_PDA_SEED, &lock_id], &program_id).unwrap();

        let prog_b58 = encode_base58_32(&program_id).as_str().to_string();
        let pd_b58 = encode_base58_32(&pd_addr).as_str().to_string();
        let escrow_b58 = encode_base58_32(&escrow_pda).as_str().to_string();
        let prog_bytes = make_program_bytes(&pd_addr);
        let pd_bytes = make_programdata_bytes(None, true);

        let make_rpc = |escrow_resp: Value| {
            let p_b58 = prog_b58.clone();
            let d_b58 = pd_b58.clone();
            let e_b58 = escrow_b58.clone();
            let pb = prog_bytes.clone();
            let db = pd_bytes.clone();
            ScriptedRpc(move |method, params| match method {
                "getGenesisHash" => Ok(json!(DEVNET_GENESIS_HASH)),
                "getSlot" => Ok(json!(100u64)),
                "getBlockTime" => Ok(json!(1_700_001_000i64)),
                "getAccountInfo" => {
                    let pk = params[0].as_str().unwrap();
                    if pk == p_b58 {
                        Ok(account_resp(1, &BPF_LOADER_UPGRADEABLE_ID, true, &pb))
                    } else if pk == d_b58 {
                        Ok(account_resp(1, &BPF_LOADER_UPGRADEABLE_ID, false, &db))
                    } else if pk == e_b58 {
                        Ok(escrow_resp.clone())
                    } else {
                        Ok(json!({"context": {"slot": 100}, "value": null}))
                    }
                }
                "getBalance" => Ok(json!({"context": {"slot": 100}, "value": 5_000_000u64})),
                "getMinimumBalanceForRentExemption" => legacy_rent_resp(&params),
                other => Err(RpcError::Decode(other.into())),
            })
        };

        let query = SolWatchQuery {
            program_id,
            mint: NATIVE_SOL_MINT,
            receiver,
            expected_lock_id: Some(lock_id),
            escrow_pda: Some(escrow_pda),
            vault_pda: None,
            receiver_ta: None,
            sender_ta: None,
        };

        // 1. Pre-funded System-owned 0-byte non-executable PDA is treated as uninitialized (`None`),
        //    and agrees cleanly under dual-RPC split timing where second node still returns `null`.
        let prefunded_primary = make_rpc(account_resp(1_000_000, &SYSTEM_PROGRAM_ID, false, b""));
        let absent_second = make_rpc(json!({"context": {"slot": 100}, "value": null}));
        let obs = poll_sol_dual(
            &prefunded_primary,
            Some(&absent_second),
            &query,
            1_700_001_000,
            false,
        )
        .unwrap();
        assert!(obs.primary.lock.is_none());
        assert!(obs.second.as_ref().unwrap().lock.is_none());
        assert!(obs.dual_node_issues(&SOL_DEVNET).is_empty());

        // 2. Non-empty data under SYSTEM_PROGRAM_ID STILL fails fail-closed with Decode error.
        let sys_non_empty = make_rpc(account_resp(1_000_000, &SYSTEM_PROGRAM_ID, false, &[1u8]));
        match poll_sol_node(&sys_non_empty, &query, 1_700_001_000).unwrap_err() {
            RpcError::Decode(msg) => assert!(msg.contains("!= HTLC program"), "{msg}"),
            other => panic!("expected Decode error, got {other:?}"),
        }

        // 3. Executable SYSTEM_PROGRAM_ID account STILL fails fail-closed with Decode error.
        let sys_exec = make_rpc(account_resp(1_000_000, &SYSTEM_PROGRAM_ID, true, b""));
        match poll_sol_node(&sys_exec, &query, 1_700_001_000).unwrap_err() {
            RpcError::Decode(msg) => assert!(msg.contains("!= HTLC program"), "{msg}"),
            other => panic!("expected Decode error, got {other:?}"),
        }

        // 4. Any other foreign owner (even 0-byte non-executable) STILL fails fail-closed.
        let foreign_owner = make_rpc(account_resp(1_000_000, &[0x99u8; 32], false, b""));
        match poll_sol_node(&foreign_owner, &query, 1_700_001_000).unwrap_err() {
            RpcError::Decode(msg) => assert!(msg.contains("!= HTLC program"), "{msg}"),
            other => panic!("expected Decode error, got {other:?}"),
        }
    }

    #[test]
    fn prefunded_system_spl_vault_and_ta_return_absent_while_corrupt_or_foreign_fail() {
        let program_id = [0x11u8; 32];
        let (pd_addr, _) = find_program_address(&[&program_id], &BPF_LOADER_UPGRADEABLE_ID).unwrap();
        let receiver = [0x55u8; 32];
        let vault_pda = [0x61u8; 32];
        let receiver_ta = [0x62u8; 32];
        let sender_ta = [0x63u8; 32];

        let prog_b58 = encode_base58_32(&program_id).as_str().to_string();
        let pd_b58 = encode_base58_32(&pd_addr).as_str().to_string();
        let mint_b58 = encode_base58_32(&DEVNET_USDC_MINT).as_str().to_string();
        let vault_b58 = encode_base58_32(&vault_pda).as_str().to_string();
        let rta_b58 = encode_base58_32(&receiver_ta).as_str().to_string();
        let sta_b58 = encode_base58_32(&sender_ta).as_str().to_string();

        let prog_bytes = make_program_bytes(&pd_addr);
        let pd_bytes = make_programdata_bytes(None, true);
        let mint_bytes = encode_spl_mint(&SplMintView {
            mint_authority: None,
            supply: 1_000_000,
            decimals: 6,
            is_initialized: true,
            freeze_authority: None,
        });

        let make_spl_rpc = |vault_resp: Value, rta_resp: Value, sta_resp: Value| {
            let p_b58 = prog_b58.clone();
            let d_b58 = pd_b58.clone();
            let m_b58 = mint_b58.clone();
            let v_b58 = vault_b58.clone();
            let r_b58 = rta_b58.clone();
            let s_b58 = sta_b58.clone();
            let pb = prog_bytes.clone();
            let db = pd_bytes.clone();
            let mb = mint_bytes.clone();
            ScriptedRpc(move |method, params| match method {
                "getGenesisHash" => Ok(json!(DEVNET_GENESIS_HASH)),
                "getSlot" => Ok(json!(100u64)),
                "getBlockTime" => Ok(json!(1_700_001_000i64)),
                "getAccountInfo" => {
                    let pk = params[0].as_str().unwrap();
                    if pk == p_b58 {
                        Ok(account_resp(1, &BPF_LOADER_UPGRADEABLE_ID, true, &pb))
                    } else if pk == d_b58 {
                        Ok(account_resp(1, &BPF_LOADER_UPGRADEABLE_ID, false, &db))
                    } else if pk == m_b58 {
                        Ok(account_resp(1_461_600, &SPL_TOKEN_PROGRAM_ID, false, &mb))
                    } else if pk == v_b58 {
                        Ok(vault_resp.clone())
                    } else if pk == r_b58 {
                        Ok(rta_resp.clone())
                    } else if pk == s_b58 {
                        Ok(sta_resp.clone())
                    } else {
                        Ok(json!({"context": {"slot": 100}, "value": null}))
                    }
                }
                "getBalance" => Ok(json!({"context": {"slot": 100}, "value": 5_000_000u64})),
                "getMinimumBalanceForRentExemption" => legacy_rent_resp(&params),
                other => Err(RpcError::Decode(other.into())),
            })
        };

        let query = SolWatchQuery {
            program_id,
            mint: DEVNET_USDC_MINT,
            receiver,
            expected_lock_id: None,
            escrow_pda: None,
            vault_pda: Some(vault_pda),
            receiver_ta: Some(receiver_ta),
            sender_ta: Some(sender_ta),
        };

        // 1. Pre-funded 0-byte non-executable SYSTEM_PROGRAM_ID on vault_pda, receiver_ta, and sender_ta
        //    all map cleanly to QueriedAccount::Absent.
        let ok_rpc = make_spl_rpc(
            account_resp(1_000_000, &SYSTEM_PROGRAM_ID, false, b""),
            account_resp(500_000, &SYSTEM_PROGRAM_ID, false, b""),
            account_resp(250_000, &SYSTEM_PROGRAM_ID, false, b""),
        );
        let snap = poll_sol_node(&ok_rpc, &query, 1_700_001_000).unwrap();
        assert_eq!(snap.vault_account, QueriedAccount::Absent);
        assert_eq!(snap.receiver_ta_account, QueriedAccount::Absent);
        assert_eq!(snap.sender_ta_account, QueriedAccount::Absent);

        let null_val = json!({"context": {"slot": 100}, "value": null});

        // 2. Non-empty SYSTEM_PROGRAM_ID on vault_pda STILL fails fail-closed.
        let bad_vault_data = make_spl_rpc(
            account_resp(1_000_000, &SYSTEM_PROGRAM_ID, false, &[1u8]),
            null_val.clone(),
            null_val.clone(),
        );
        match poll_sol_node(&bad_vault_data, &query, 1_700_001_000).unwrap_err() {
            RpcError::Decode(msg) => {
                assert!(msg.contains("vault_pda") && msg.contains("!= SPL Token v1 program"), "{msg}")
            }
            other => panic!("expected Decode error, got {other:?}"),
        }

        // 3. Executable SYSTEM_PROGRAM_ID on receiver_ta STILL fails fail-closed.
        let bad_rta_exec = make_spl_rpc(
            null_val.clone(),
            account_resp(500_000, &SYSTEM_PROGRAM_ID, true, b""),
            null_val.clone(),
        );
        match poll_sol_node(&bad_rta_exec, &query, 1_700_001_000).unwrap_err() {
            RpcError::Decode(msg) => {
                assert!(msg.contains("receiver_ta") && msg.contains("!= SPL Token v1 program"), "{msg}")
            }
            other => panic!("expected Decode error, got {other:?}"),
        }

        // 4. Foreign owner on sender_ta STILL fails fail-closed.
        let foreign_sta = make_spl_rpc(
            null_val.clone(),
            null_val.clone(),
            account_resp(500_000, &[0x99u8; 32], false, b""),
        );
        match poll_sol_node(&foreign_sta, &query, 1_700_001_000).unwrap_err() {
            RpcError::Decode(msg) => {
                assert!(msg.contains("sender_ta") && msg.contains("!= SPL Token v1 program"), "{msg}")
            }
            other => panic!("expected Decode error, got {other:?}"),
        }

        // 5. SPL Token-2022 on vault_pda STILL fails explicitly.
        let t22_vault = make_spl_rpc(
            account_resp(2_039_280, &SPL_TOKEN_2022_PROGRAM_ID, false, b""),
            null_val.clone(),
            null_val,
        );
        match poll_sol_node(&t22_vault, &query, 1_700_001_000).unwrap_err() {
            RpcError::Decode(msg) => assert!(msg.contains("SPL Token-2022"), "{msg}"),
            other => panic!("expected Decode error, got {other:?}"),
        }
    }

    #[test]
    fn poll_sol_node_dynamic_rent_simd_0437_and_conservative_max() {
        let program_id = [0x11u8; 32];
        let (pd_addr, _) = find_program_address(&[&program_id], &BPF_LOADER_UPGRADEABLE_ID).unwrap();
        let receiver = [0x55u8; 32];
        let prog_b58 = encode_base58_32(&program_id).as_str().to_string();
        let pd_b58 = encode_base58_32(&pd_addr).as_str().to_string();
        let prog_bytes = make_program_bytes(&pd_addr);
        let pd_bytes = make_programdata_bytes(None, true);

        let make_rent_rpc = |r0: Value, r165: Value, r228: Value| {
            let p_b58 = prog_b58.clone();
            let d_b58 = pd_b58.clone();
            let pb = prog_bytes.clone();
            let db = pd_bytes.clone();
            ScriptedRpc(move |method, params| match method {
                "getGenesisHash" => Ok(json!(DEVNET_GENESIS_HASH)),
                "getSlot" => Ok(json!(100u64)),
                "getBlockTime" => Ok(json!(1_700_001_000i64)),
                "getAccountInfo" => {
                    let pk = params[0].as_str().unwrap();
                    if pk == p_b58 {
                        Ok(account_resp(1, &BPF_LOADER_UPGRADEABLE_ID, true, &pb))
                    } else if pk == d_b58 {
                        Ok(account_resp(1, &BPF_LOADER_UPGRADEABLE_ID, false, &db))
                    } else {
                        Ok(json!({"context": {"slot": 100}, "value": null}))
                    }
                }
                "getBalance" => Ok(json!({"context": {"slot": 100}, "value": 5_000_000u64})),
                "getMinimumBalanceForRentExemption" => match params[0].as_u64() {
                    Some(0) => Ok(r0.clone()),
                    Some(165) => Ok(r165.clone()),
                    Some(228) => Ok(r228.clone()),
                    other => Err(RpcError::Decode(format!("unexpected rent dataLen {other:?}"))),
                },
                other => Err(RpcError::Decode(other.into())),
            })
        };

        let query = SolWatchQuery {
            program_id,
            mint: NATIVE_SOL_MINT,
            receiver,
            expected_lock_id: None,
            escrow_pda: None,
            vault_pda: None,
            receiver_ta: None,
            sender_ta: None,
        };

        // 1. SIMD-0437 Step 3 (`lamports_per_byte = 2,575`: 0B=329,600, 165B=754,475, 228B=916,700)
        let simd_rpc = make_rent_rpc(json!(329_600u64), json!(754_475u64), json!(916_700u64));
        let snap = poll_sol_node(&simd_rpc, &query, 1_700_001_000).unwrap();
        assert_eq!(snap.live_zero_rent_lamports, Some(329_600));
        assert_eq!(snap.live_ata_rent_lamports, Some(754_475));
        assert_eq!(snap.live_escrow_rent_lamports, Some(916_700));

        // 2. Zero or non-integer rent fails closed
        let zero_rpc = make_rent_rpc(json!(0u64), json!(754_475u64), json!(916_700u64));
        assert!(poll_sol_node(&zero_rpc, &query, 1_700_001_000).is_err());
        let bad_type_rpc = make_rent_rpc(json!(329_600u64), json!("754475"), json!(916_700u64));
        assert!(poll_sol_node(&bad_type_rpc, &query, 1_700_001_000).is_err());

        // 3. Dual-RPC conservative `max` across an epoch boundary (primary=SIMD-0437, second=legacy)
        let legacy_rpc = make_rent_rpc(
            json!(SOLANA_RENT_EXEMPT_ZERO_BYTES),
            json!(VAULT_RENT_LAMPORTS),
            json!(ESCROW_RENT_LAMPORTS),
        );
        let obs = poll_sol_dual(&simd_rpc, Some(&legacy_rpc), &query, 1_700_001_000, false).unwrap();
        assert!(obs.dual_node_issues(&SOL_DEVNET).is_empty());
        assert_eq!(obs.consensus_max_zero_rent(), Some(SOLANA_RENT_EXEMPT_ZERO_BYTES));
        assert_eq!(obs.consensus_max_ata_rent(), Some(VAULT_RENT_LAMPORTS));
        assert_eq!(obs.consensus_max_escrow_rent(), Some(ESCROW_RENT_LAMPORTS));

        // 4. Missing rent on either RPC fails closed (`None`) and flags dual_node_issues
        let mut missing_second = obs.clone();
        missing_second.second.as_mut().unwrap().live_escrow_rent_lamports = None;
        assert_eq!(missing_second.consensus_max_escrow_rent(), None);
        assert!(missing_second
            .dual_node_issues(&SOL_DEVNET)
            .iter()
            .any(|i| i.contains("live rent-exemption availability disagreement")));
    }
}
