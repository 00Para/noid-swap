//! The Solana Ed25519 swap key of one party (mirror of [`crate::ethkey`]): a fresh throwaway
//! Solana keypair per swap, sealed at rest with Argon2id + XChaCha20-Poly1305 under dedicated
//! associated-data domains so Solana key blobs are never interchangeable with ETH keys, NOID
//! wallets, or swap claim secrets.
//!
//! Zero external crypto crates are added: `swap-cli` validates the 32-byte Ed25519 seed (non-zero;
//! 64-hex or 64-byte Solana CLI JSON array) and Base58 pubkey (non-reserved), seals them, and
//! emits the seed ONLY over a pipe (`swap-cli sol solkey emit --swap FILE`).

use std::fmt;
use std::path::Path;

use sha2::{Digest as _, Sha256};
use sol_htlc::constants::{
    decode_base58_32, encode_base58_32, ASSOCIATED_TOKEN_PROGRAM_ID, BPF_LOADER_UPGRADEABLE_ID,
    COMPUTE_BUDGET_PROGRAM_ID, DEVNET_USDC_MINT, MAINNET_USDC_MINT, MAINNET_USDT_MINT,
    SPL_TOKEN_2022_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID,
};
use sol_htlc::crypto::ct_eq32;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::secret::Secret;
use crate::swapfile::{EncryptedSecret, KdfParams, Passphrase};

pub const SOL_KEY_FILE_VERSION: u32 = 1;

/// Associated-data label for a standalone Solana key file.
pub const AAD_LABEL_SOL_KEY_FILE: &[u8] = b"noid-swap/sol-key-file/v1";

/// Associated-data label for a Solana key record embedded inside a [`crate::sol_swapfile::SolSwapFile`].
pub const AAD_LABEL_SOL_KEY: &[u8] = b"noid-swap/swapfile/v1/sol-key";

/// Why a Solana key, pubkey, or key file was refused. NEVER carries seed bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SolKeyError {
    BadSeed(String),
    BadPubkey(String),
    Refused(String),
    File(String),
}

impl fmt::Display for SolKeyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SolKeyError::BadSeed(e)
            | SolKeyError::BadPubkey(e)
            | SolKeyError::Refused(e)
            | SolKeyError::File(e) => f.write_str(e),
        }
    }
}

impl std::error::Error for SolKeyError {}

/// Returns `true` if `pk` is a reserved Solana system/program/mint pubkey that must never be
/// used as a party wallet or swap account.
pub fn is_reserved_pubkey(pk: &[u8; 32]) -> bool {
    *pk == SYSTEM_PROGRAM_ID
        || *pk == SPL_TOKEN_PROGRAM_ID
        || *pk == SPL_TOKEN_2022_PROGRAM_ID
        || *pk == ASSOCIATED_TOKEN_PROGRAM_ID
        || *pk == COMPUTE_BUDGET_PROGRAM_ID
        || *pk == BPF_LOADER_UPGRADEABLE_ID
        || *pk == MAINNET_USDT_MINT
        || *pk == MAINNET_USDC_MINT
        || *pk == DEVNET_USDC_MINT
}

/// Parse a canonical Base58 32-byte Solana pubkey (trimming surrounding whitespace for CLI input),
/// rejecting reserved system/token/mint IDs.
pub fn parse_pubkey(text: &str) -> Result<[u8; 32], SolKeyError> {
    parse_pubkey_strict(text.trim())
}

/// Strictly parse a canonical Base58 32-byte Solana pubkey requiring `text.trim() == text`
/// (`LOW-4`: zero leading/trailing whitespace permitted in persisted swap/key files),
/// rejecting reserved system/token/mint IDs.
pub fn parse_pubkey_strict(text: &str) -> Result<[u8; 32], SolKeyError> {
    if text.trim() != text {
        return Err(SolKeyError::BadPubkey(
            "Solana pubkey must not contain leading or trailing whitespace".into(),
        ));
    }
    let pk = decode_base58_32(text)
        .map_err(|_| SolKeyError::BadPubkey("invalid canonical Base58 32-byte Solana pubkey".into()))?;
    if is_reserved_pubkey(&pk) {
        return Err(SolKeyError::BadPubkey(
            "reserved Solana system, token program, or pinned mint pubkey cannot be used as a party address"
                .into(),
        ));
    }
    Ok(pk)
}

/// Encode a 32-byte Solana pubkey into canonical Base58.
pub fn pubkey_b58(pk: &[u8; 32]) -> String {
    encode_base58_32(pk).as_str().to_string()
}

#[derive(serde::Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(deny_unknown_fields)]
struct KeygenStdoutJson {
    address: String,
    #[serde(rename = "seedHex")]
    seed_hex: String,
}

fn parse_seed_hex_body(raw: &str) -> Result<Zeroizing<[u8; 32]>, ()> {
    let trimmed = raw.trim();
    let body = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    if body.len() != 64 {
        return Err(());
    }
    let decoded = Zeroizing::new(hex::decode(body).map_err(|_| ())?);
    if decoded.len() != 32 {
        return Err(());
    }
    let mut seed = Zeroizing::new([0u8; 32]);
    seed.copy_from_slice(&decoded);
    Ok(seed)
}

/// Parse a 32-byte Ed25519 seed bound to `expected_pubkey` (`MEDIUM-3`) from any of:
/// - (a) 64 hex characters (optional `0x`/`0X` prefix),
/// - (b) 64-byte Solana CLI JSON array `[seed32 || pubkey32]` — strictly verifying `arr[32..64] == expected_pubkey`,
/// - (c) `{"address": "<base58>", "seedHex": "<64hex>"}` JSON object from `live.js keygen --stdout` — strictly verifying `address == expected_pubkey`.
///
/// Refuses all-zero seeds, zeroizes all temporary buffers on drop, and NEVER echoes key text on error.
pub fn parse_seed_for_pubkey(text: &str, expected_pubkey: &[u8; 32]) -> Result<Secret, SolKeyError> {
    let bad = || {
        SolKeyError::BadSeed(
            "a Solana Ed25519 seed must be 64 hex characters (optional 0x), a 64-byte Solana CLI JSON array, or {\"address\",\"seedHex\"} JSON, and must be non-zero; its text is not shown"
                .into(),
        )
    };
    let trimmed = Zeroizing::new(text.trim().to_string());
    if trimmed.is_empty() {
        return Err(bad());
    }

    let seed = if trimmed.starts_with('[') {
        let arr = parse_solana_json_keypair_64(&trimmed).map_err(|_| bad())?;
        let mut embedded_pk = [0u8; 32];
        embedded_pk.copy_from_slice(&arr[32..64]);
        if !ct_eq32(&embedded_pk, expected_pubkey) {
            return Err(SolKeyError::BadPubkey(
                "Solana CLI JSON keypair public key bytes [32..64] do not match expected --pubkey; key text is not shown"
                    .into(),
            ));
        }
        let mut out = Zeroizing::new([0u8; 32]);
        out.copy_from_slice(&arr[..32]);
        out
    } else if trimmed.starts_with('{') {
        // Never surface serde_json error details, which could quote input tokens containing `seedHex`.
        let parsed: KeygenStdoutJson = serde_json::from_str(&trimmed).map_err(|_| bad())?;
        let addr_pk = parse_pubkey_strict(&parsed.address).map_err(|_| {
            SolKeyError::BadPubkey(
                "keygen JSON address is not a valid non-reserved canonical Base58 Solana pubkey; key text is not shown"
                    .into(),
            )
        })?;
        if !ct_eq32(&addr_pk, expected_pubkey) {
            return Err(SolKeyError::BadPubkey(
                "keygen JSON address does not match expected --pubkey; key text is not shown"
                    .into(),
            ));
        }
        parse_seed_hex_body(&parsed.seed_hex).map_err(|_| bad())?
    } else {
        parse_seed_hex_body(&trimmed).map_err(|_| bad())?
    };

    if !seed.iter().any(|&b| b != 0) {
        return Err(bad());
    }
    Ok(Secret::from_bytes(*seed))
}

/// Parse a 32-byte Ed25519 seed from either:
/// - 64 hex characters (optional `0x`/`0X` prefix), OR
/// - a 64-byte Solana CLI JSON byte array `[b0, b1, ..., b63]` (extracting the first 32 seed bytes).
///
/// Refuses all-zero seeds, zeroizes all temporary buffers on drop, and NEVER echoes key text on error.
pub fn parse_seed(text: &str) -> Result<Secret, SolKeyError> {
    let bad = || {
        SolKeyError::BadSeed(
            "a Solana Ed25519 seed must be 64 hex characters (optional 0x) or a 64-byte Solana CLI JSON array, and must be non-zero; its text is not shown"
                .into(),
        )
    };
    let trimmed = Zeroizing::new(text.trim().to_string());
    if trimmed.is_empty() {
        return Err(bad());
    }

    let seed = if trimmed.starts_with('[') {
        let arr = parse_solana_json_keypair_64(&trimmed).map_err(|_| bad())?;
        let mut out = Zeroizing::new([0u8; 32]);
        out.copy_from_slice(&arr[..32]);
        out
    } else {
        parse_seed_hex_body(&trimmed).map_err(|_| bad())?
    };

    if !seed.iter().any(|&b| b != 0) {
        return Err(bad());
    }
    Ok(Secret::from_bytes(*seed))
}

/// Zero-heap-copy parser for a strict 64-element JSON array of `u8` (`[b0, ..., b63]`),
/// storing bytes directly into a `Zeroizing<[u8; 64]>` stack buffer.
fn parse_solana_json_keypair_64(text: &str) -> Result<Zeroizing<[u8; 64]>, ()> {
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;

    let skip_ws = |idx: &mut usize| {
        while *idx < len && matches!(bytes[*idx], b' ' | b'\t' | b'\n' | b'\r') {
            *idx += 1;
        }
    };

    skip_ws(&mut i);
    if i >= len || bytes[i] != b'[' {
        return Err(());
    }
    i += 1;

    let mut out = Zeroizing::new([0u8; 64]);
    let mut count = 0usize;

    loop {
        skip_ws(&mut i);
        if i >= len {
            return Err(());
        }
        if count >= 64 {
            return Err(());
        }
        // Parse strict base-10 non-negative integer in 0..=255 (no leading `+`/`-`, no leading zero on multi-digit).
        let start = i;
        let mut val: u16 = 0;
        while i < len && bytes[i].is_ascii_digit() {
            if i == start + 1 && bytes[start] == b'0' {
                return Err(());
            }
            val = val * 10 + (bytes[i] - b'0') as u16;
            if val > 255 {
                return Err(());
            }
            i += 1;
        }
        if i == start {
            return Err(());
        }
        out[count] = val as u8;
        count += 1;

        skip_ws(&mut i);
        if i >= len {
            return Err(());
        }
        if bytes[i] == b',' {
            i += 1;
            continue;
        }
        if bytes[i] == b']' {
            i += 1;
            break;
        }
        return Err(());
    }

    skip_ws(&mut i);
    if i != len || count != 64 {
        return Err(());
    }
    Ok(out)
}

/// A Solana Ed25519 swap key with its Base58 public key. Zeroized on drop; never printed.
pub struct SolKey {
    secret: Secret,
    pubkey: [u8; 32],
}

impl SolKey {
    /// Construct a validated `SolKey` (non-zero seed, non-reserved pubkey).
    pub fn new(secret: Secret, pubkey: [u8; 32]) -> Result<Self, SolKeyError> {
        if !secret.bytes().iter().any(|&b| b != 0) {
            return Err(SolKeyError::BadSeed("all-zero Solana Ed25519 seed refused".into()));
        }
        if is_reserved_pubkey(&pubkey) {
            return Err(SolKeyError::BadPubkey(
                "reserved Solana pubkey cannot be used as a swap account".into(),
            ));
        }
        Ok(Self { secret, pubkey })
    }

    pub fn pubkey(&self) -> [u8; 32] {
        self.pubkey
    }

    pub fn pubkey_b58(&self) -> String {
        pubkey_b58(&self.pubkey)
    }

    pub fn secret(&self) -> &Secret {
        &self.secret
    }

    /// 64 lowercase hex chars of the 32-byte Ed25519 seed (for piped `solkey emit` only).
    pub fn emit_hex(&self) -> Zeroizing<String> {
        Zeroizing::new(hex::encode(self.secret.bytes()))
    }
}

impl fmt::Debug for SolKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "SolKey({}, <redacted>)", pubkey_b58(&self.pubkey))
    }
}

// ------------------------------------------------------------------ Standalone Solana key file

/// Standalone sealed Solana swap key file (`0600` atomic write).
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct SolKeyFile {
    pub version: u32,
    pub pubkey: String,
    pub secret: EncryptedSecret,
}

fn key_file_digest(pubkey: &[u8; 32]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(AAD_LABEL_SOL_KEY_FILE);
    h.update(pubkey);
    h.finalize().into()
}

impl SolKeyFile {
    pub fn create(key: &SolKey, pass: &Passphrase, kdf: &KdfParams) -> Result<Self, SolKeyError> {
        let pubkey = key.pubkey();
        let secret = EncryptedSecret::seal_labeled(
            key.secret(),
            pass,
            kdf,
            key_file_digest(&pubkey),
            AAD_LABEL_SOL_KEY_FILE,
            &pubkey,
        )
        .map_err(|e| SolKeyError::File(e.to_string()))?;
        Ok(Self {
            version: SOL_KEY_FILE_VERSION,
            pubkey: pubkey_b58(&pubkey),
            secret,
        })
    }

    pub fn pubkey(&self) -> Result<[u8; 32], SolKeyError> {
        parse_pubkey_strict(&self.pubkey)
    }

    pub fn open(&self, pass: &Passphrase) -> Result<SolKey, SolKeyError> {
        if self.version != SOL_KEY_FILE_VERSION {
            return Err(SolKeyError::File(format!(
                "unsupported Solana key file version {}",
                self.version
            )));
        }
        self.secret
            .kdf
            .check_bounds()
            .map_err(|e| SolKeyError::File(e.to_string()))?;
        let pubkey = self.pubkey()?;
        let secret = self
            .secret
            .open_labeled(pass, key_file_digest(&pubkey), AAD_LABEL_SOL_KEY_FILE, &pubkey)
            .map_err(|e| SolKeyError::File(e.to_string()))?;
        SolKey::new(secret, pubkey)
    }

    /// Atomically write a NEW key file with mode `0600` on Unix (never overwrites).
    pub fn save_new(&self, path: &Path) -> Result<(), SolKeyError> {
        if path.exists() {
            return Err(SolKeyError::File(format!(
                "{} already exists; never overwrite a Solana key file",
                path.display()
            )));
        }
        let text = serde_json::to_vec_pretty(self).map_err(|e| SolKeyError::File(e.to_string()))?;
        crate::swapfile::atomic_write_new(path, &text)
            .map_err(|e| SolKeyError::File(e.to_string()))
    }

    pub fn load(path: &Path) -> Result<Self, SolKeyError> {
        let bytes =
            std::fs::read(path).map_err(|e| SolKeyError::File(format!("{}: {e}", path.display())))?;
        serde_json::from_slice(&bytes)
            .map_err(|e| SolKeyError::File(format!("{}: not a Solana key file: {e}", path.display())))
    }
}

// ------------------------------------------------------------------ Swapfile-embedded Solana key record

/// Solana swap key record embedded inside a [`crate::sol_swapfile::SolSwapFile`], sealed under
/// [`AAD_LABEL_SOL_KEY`] bound to BOTH `public_digest` AND `pubkey` bytes.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct SolKeyRecord {
    pub pubkey: String,
    pub sealed: EncryptedSecret,
}

impl SolKeyRecord {
    pub fn seal(
        key: &SolKey,
        pass: &Passphrase,
        kdf: &KdfParams,
        public_digest: [u8; 32],
    ) -> Result<Self, SolKeyError> {
        let pk = key.pubkey();
        let sealed = EncryptedSecret::seal_labeled(
            key.secret(),
            pass,
            kdf,
            public_digest,
            AAD_LABEL_SOL_KEY,
            &pk,
        )
        .map_err(|e| SolKeyError::File(e.to_string()))?;
        Ok(Self { pubkey: pubkey_b58(&pk), sealed })
    }

    pub fn pubkey_bytes(&self) -> Result<[u8; 32], SolKeyError> {
        parse_pubkey_strict(&self.pubkey)
    }

    pub fn open(&self, pass: &Passphrase, public_digest: [u8; 32]) -> Result<SolKey, SolKeyError> {
        self.sealed
            .kdf
            .check_bounds()
            .map_err(|e| SolKeyError::File(e.to_string()))?;
        let pk = self.pubkey_bytes()?;
        let secret = self
            .sealed
            .open_labeled(pass, public_digest, AAD_LABEL_SOL_KEY, &pk)
            .map_err(|e| SolKeyError::File(e.to_string()))?;
        SolKey::new(secret, pk)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_pubkey_rejects_reserved_and_malformed() {
        let valid = [0x11u8; 32];
        let b58 = pubkey_b58(&valid);
        assert_eq!(parse_pubkey(&b58).unwrap(), valid);

        for reserved in [
            SYSTEM_PROGRAM_ID,
            SPL_TOKEN_PROGRAM_ID,
            SPL_TOKEN_2022_PROGRAM_ID,
            MAINNET_USDT_MINT,
            MAINNET_USDC_MINT,
            DEVNET_USDC_MINT,
            ASSOCIATED_TOKEN_PROGRAM_ID,
            COMPUTE_BUDGET_PROGRAM_ID,
            BPF_LOADER_UPGRADEABLE_ID,
        ] {
            let s = pubkey_b58(&reserved);
            assert!(
                matches!(parse_pubkey(&s), Err(SolKeyError::BadPubkey(_))),
                "reserved pubkey {s} must be rejected"
            );
        }

        for bad in ["", "0OIl", "11111", "short"] {
            assert!(matches!(parse_pubkey(bad), Err(SolKeyError::BadPubkey(_))));
        }
    }

    #[test]
    fn parse_seed_accepts_hex_and_solana_json_and_never_echoes_secret() {
        let hex_plain = "22".repeat(32);
        let hex_0x = format!("0x{}", "33".repeat(32));
        assert_eq!(parse_seed(&hex_plain).unwrap().bytes(), &[0x22u8; 32]);
        assert_eq!(parse_seed(&hex_0x).unwrap().bytes(), &[0x33u8; 32]);

        // 64-byte Solana CLI JSON array: seed in [0..32], pubkey in [32..64]
        let mut arr = Vec::with_capacity(64);
        for i in 0..32u8 {
            arr.push((i + 1).to_string());
        }
        for _ in 32..64 {
            arr.push("255".to_string());
        }
        let json_arr = format!("[{}]", arr.join(", "));
        let parsed = parse_seed(&json_arr).unwrap();
        let expected: [u8; 32] = core::array::from_fn(|i| (i + 1) as u8);
        assert_eq!(parsed.bytes(), &expected);

        // Reject zero seeds, short/long arrays, malformed hex, and never echo input
        let zero_json = format!("[{}]", vec!["0"; 64].join(","));
        let bad_secret_marker = "deadbeefcafe0123456789abcdef0123456789abcdef0123456789abcdef00";
        for bad in [
            String::new(),
            "00".repeat(32),
            format!("0x{}", "00".repeat(32)),
            zero_json,
            "[1,2,3]".to_string(),
            format!("[{}]", vec!["256"; 64].join(",")),
            format!("[{}]", vec!["1"; 63].join(",")),
            format!("[{}]", vec!["1"; 65].join(",")),
            bad_secret_marker.to_string(),
        ] {
            let err = parse_seed(&bad).unwrap_err().to_string();
            assert!(err.contains("text is not shown"), "{err}");
            assert!(!err.contains("deadbeefcafe"), "{err}");
        }
    }

    #[test]
    fn key_file_and_record_roundtrip_and_aad_isolation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("alice.solkey.json");
        let pass = Passphrase::new("correct-horse-battery-staple");
        let wrong = Passphrase::new("wrong-horse-battery-staple");
        let kdf = KdfParams::fast_for_tests();

        let seed = parse_seed(&"ab".repeat(32)).unwrap();
        let pk = [0x44u8; 32];
        let key = SolKey::new(seed, pk).unwrap();
        assert!(!format!("{key:?}").contains("abab"));
        assert!(format!("{key:?}").contains("redacted"));

        let kf = SolKeyFile::create(&key, &pass, &kdf).unwrap();
        kf.save_new(&path).unwrap();
        // Never overwrite existing file
        assert!(kf.save_new(&path).is_err());

        let loaded = SolKeyFile::load(&path).unwrap();
        let opened = loaded.open(&pass).unwrap();
        assert_eq!(opened.pubkey(), pk);
        assert_eq!(opened.secret().bytes(), &[0xabu8; 32]);
        assert!(loaded.open(&wrong).is_err());

        // Swapfile-bound SolKeyRecord rejects tampered digest or tampered pubkey
        let digest = [0x99u8; 32];
        let mut rec = SolKeyRecord::seal(&key, &pass, &kdf, digest).unwrap();
        assert_eq!(rec.open(&pass, digest).unwrap().secret().bytes(), &[0xabu8; 32]);
        assert!(rec.open(&pass, [0x98u8; 32]).is_err());
        assert!(rec.open(&wrong, digest).is_err());

        // Cross-domain isolation: SolKeyFile blob cannot open as SolKeyRecord
        let cross = SolKeyRecord { pubkey: loaded.pubkey.clone(), sealed: loaded.secret.clone() };
        assert!(cross.open(&pass, key_file_digest(&pk)).is_err());

        // Tampering pubkey field breaks AAD
        rec.pubkey = pubkey_b58(&[0x55u8; 32]);
        assert!(rec.open(&pass, digest).is_err());

        // LOW-4: leading/trailing whitespace in SolKeyRecord / SolKeyFile pubkey rejected
        rec.pubkey = format!(" {} ", pubkey_b58(&pk));
        assert!(matches!(rec.pubkey_bytes(), Err(SolKeyError::BadPubkey(_))));
    }

    #[test]
    fn parse_seed_for_pubkey_verifies_solana_json_and_keygen_stdout_json() {
        let pk = [0x44u8; 32];
        let other_pk = [0x55u8; 32];
        let pk_b58 = pubkey_b58(&pk);
        let other_b58 = pubkey_b58(&other_pk);
        let seed_hex = "7a".repeat(32);

        // (a) 64-hex seed accepted
        assert_eq!(parse_seed_for_pubkey(&seed_hex, &pk).unwrap().bytes(), &[0x7au8; 32]);

        // (b) 64-byte Solana CLI JSON array: matching pubkey [32..64] accepted, mismatched rejected!
        let mut good_arr = Vec::with_capacity(64);
        for i in 0..32u8 {
            good_arr.push((i + 1).to_string());
        }
        for &b in &pk {
            good_arr.push(b.to_string());
        }
        let good_json_arr = format!("[{}]", good_arr.join(","));
        let parsed = parse_seed_for_pubkey(&good_json_arr, &pk).unwrap();
        let expected: [u8; 32] = core::array::from_fn(|i| (i + 1) as u8);
        assert_eq!(parsed.bytes(), &expected);

        let err_mismatch = parse_seed_for_pubkey(&good_json_arr, &other_pk).unwrap_err();
        assert!(matches!(err_mismatch, SolKeyError::BadPubkey(_)));
        assert!(err_mismatch.to_string().contains("text is not shown"));

        // (c) `live.js keygen --stdout` JSON `{"address": "...", "seedHex": "..."}`:
        let kg_good = format!(r#"{{"address":"{pk_b58}","seedHex":"{seed_hex}"}}"#);
        assert_eq!(parse_seed_for_pubkey(&kg_good, &pk).unwrap().bytes(), &[0x7au8; 32]);

        let kg_wrong_addr = format!(r#"{{"address":"{other_b58}","seedHex":"{seed_hex}"}}"#);
        let err = parse_seed_for_pubkey(&kg_wrong_addr, &pk).unwrap_err();
        assert!(matches!(err, SolKeyError::BadPubkey(_)));
        assert!(!err.to_string().contains(&seed_hex));

        // Unknown fields / malformed JSON never echo secret bytes
        let kg_extra = format!(r#"{{"address":"{pk_b58}","seedHex":"{seed_hex}","extra":1}}"#);
        let err = parse_seed_for_pubkey(&kg_extra, &pk).unwrap_err();
        assert!(!err.to_string().contains(&seed_hex));
        assert!(err.to_string().contains("text is not shown"));
    }
}
