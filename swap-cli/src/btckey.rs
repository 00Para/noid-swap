//! Pure-Rust secp256k1 compressed pubkey validation, canonical Bitcoin P2WSH HTLC script & BIP-173
//! Bech32 witness-v0 codec, and sealed BTC key hygiene (zero external crypto dependencies).
//!
//! Matches `/Users/cash/noid-swap/btc/src/htlc.js` and `docs/protocol-design.md` section 3.1 byte-for-byte:
//!
//! ```text
//! OP_IF
//!   OP_SIZE 32 OP_EQUALVERIFY
//!   OP_SHA256 <H:32> OP_EQUALVERIFY <alice_pubkey:33>
//! OP_ELSE
//!   <minimal CScriptNum locktime> OP_CHECKLOCKTIMEVERIFY OP_DROP <bob_pubkey:33>
//! OP_ENDIF
//! OP_CHECKSIG
//! ```
//!
//! Serialized:
//! `63 82 01 20 88 a8 20 <H:32> 88 21 <alice:33> 67 <push T_b> b1 75 21 <bob:33> 68 ac`

use std::fmt;
use std::path::Path;

use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::btc_params::{BtcNetwork, BTC_MAX_LOCKTIME_HEIGHT};
use crate::ethkey::is_valid_secret;
use crate::secret::{sha256, Secret};
use crate::swapfile::{EncryptedSecret, KdfParams, Passphrase};

pub const BTC_KEY_FILE_VERSION: u32 = 1;
/// Associated-data domain for a BTC private key sealed inside a `BtcSwapFile`.
pub const AAD_LABEL_BTC_KEY: &[u8] = b"noid-swap/btc-key/v1";
/// Associated-data domain for a standalone `BtcKeyFile`.
pub const AAD_LABEL_BTC_KEY_FILE: &[u8] = b"noid-swap/btc-key-file/v1";

const MAX_KEY_FILE_BYTES: u64 = 64 * 1024;

// Bitcoin Script opcodes used in the HTLC template.
const OP_1: u8 = 0x51;
const OP_16: u8 = 0x60;
const OP_IF: u8 = 0x63;
const OP_ELSE: u8 = 0x67;
const OP_ENDIF: u8 = 0x68;
const OP_DROP: u8 = 0x75;
const OP_SIZE: u8 = 0x82;
const OP_EQUALVERIFY: u8 = 0x88;
const OP_SHA256: u8 = 0xa8;
const OP_CHECKSIG: u8 = 0xac;
const OP_CHECKLOCKTIMEVERIFY: u8 = 0xb1;
const PREIMAGE_LEN: u8 = 32;

// ---------------------------------------------------------------- errors

/// Why a Bitcoin key, pubkey, script, address, or key file was refused. Never echoes secret key bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BtcKeyError {
    BadPubkey(String),
    BadKey(String),
    BadScript(String),
    BadAddress(String),
    Refused(String),
    File(String),
}

impl fmt::Display for BtcKeyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            BtcKeyError::BadPubkey(e)
            | BtcKeyError::BadKey(e)
            | BtcKeyError::BadScript(e)
            | BtcKeyError::BadAddress(e)
            | BtcKeyError::Refused(e)
            | BtcKeyError::File(e) => f.write_str(e),
        }
    }
}

impl std::error::Error for BtcKeyError {}

// ---------------------------------------------------------------- pure-Rust secp256k1 F_p arithmetic

/// Secp256k1 field prime `p = 2^256 - 2^32 - 977`, in 4 little-endian `u64` limbs.
const SECP256K1_P: [u64; 4] = [
    0xFFFF_FFFE_FFFF_FC2F,
    0xFFFF_FFFF_FFFF_FFFF,
    0xFFFF_FFFF_FFFF_FFFF,
    0xFFFF_FFFF_FFFF_FFFF,
];

/// `(p + 1) / 4` in 4 little-endian `u64` limbs (`p == 3 (mod 4)`, so `a^((p+1)/4)` is a square root
/// candidate for any `a in F_p*`).
const SECP256K1_SQRT_EXP: [u64; 4] = [
    0xFFFF_FFFF_BFFF_FF0C,
    0xFFFF_FFFF_FFFF_FFFF,
    0xFFFF_FFFF_FFFF_FFFF,
    0x3FFF_FFFF_FFFF_FFFF,
];

/// `p - 2` in 4 little-endian `u64` limbs (Fermat multiplicative inverse exponent in `F_p*`).
const SECP256K1_P_MINUS_2: [u64; 4] = [
    0xFFFF_FFFE_FFFF_FC2D,
    0xFFFF_FFFF_FFFF_FFFF,
    0xFFFF_FFFF_FFFF_FFFF,
    0xFFFF_FFFF_FFFF_FFFF,
];

/// Secp256k1 generator `G` affine x-coordinate (`0x79BE667E...16F81798`), little-endian `u64` limbs.
const SECP256K1_GX: Fe = Fe([
    0x59F2_815B_16F8_1798,
    0x029B_FCDB_2DCE_28D9,
    0x55A0_6295_CE87_0B07,
    0x79BE_667E_F9DC_BBAC,
]);

/// Secp256k1 generator `G` affine y-coordinate (`0x483ADA77...FB10D4B8`), little-endian `u64` limbs.
const SECP256K1_GY: Fe = Fe([
    0x9C47_D08F_FB10_D4B8,
    0xFD17_B448_A685_5419,
    0x5DA4_FBFC_0E11_08A8,
    0x483A_DA77_26A3_C465,
]);

/// `2^256 mod p = 2^32 + 977`.
const SECP256K1_C: u128 = 0x1_0000_03D1;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Fe([u64; 4]);

impl Fe {
    const ZERO: Fe = Fe([0, 0, 0, 0]);
    const ONE: Fe = Fe([1, 0, 0, 0]);
    const SEVEN: Fe = Fe([7, 0, 0, 0]);

    fn is_zero(self) -> bool {
        self.0 == [0, 0, 0, 0]
    }

    fn is_odd(self) -> bool {
        (self.0[0] & 1) == 1
    }

    fn to_be_bytes(self) -> [u8; 32] {
        let mut out = [0u8; 32];
        out[0..8].copy_from_slice(&self.0[3].to_be_bytes());
        out[8..16].copy_from_slice(&self.0[2].to_be_bytes());
        out[16..24].copy_from_slice(&self.0[1].to_be_bytes());
        out[24..32].copy_from_slice(&self.0[0].to_be_bytes());
        out
    }

    fn ge_p(limbs: &[u64; 4]) -> bool {
        for i in (0..4).rev() {
            if limbs[i] != SECP256K1_P[i] {
                return limbs[i] > SECP256K1_P[i];
            }
        }
        true
    }

    fn sub_p(limbs: [u64; 4]) -> [u64; 4] {
        let mut out = [0u64; 4];
        let mut borrow = 0u128;
        for i in 0..4 {
            let a = u128::from(limbs[i]);
            let b = u128::from(SECP256K1_P[i]) + borrow;
            if a >= b {
                out[i] = (a - b) as u64;
                borrow = 0;
            } else {
                out[i] = ((1u128 << 64) + a - b) as u64;
                borrow = 1;
            }
        }
        out
    }

    fn from_be_bytes_checked(bytes: &[u8; 32]) -> Option<Fe> {
        let l3 = u64::from_be_bytes(bytes[0..8].try_into().ok()?);
        let l2 = u64::from_be_bytes(bytes[8..16].try_into().ok()?);
        let l1 = u64::from_be_bytes(bytes[16..24].try_into().ok()?);
        let l0 = u64::from_be_bytes(bytes[24..32].try_into().ok()?);
        let limbs = [l0, l1, l2, l3];
        if Self::ge_p(&limbs) {
            None
        } else {
            Some(Fe(limbs))
        }
    }

    fn add(self, rhs: Fe) -> Fe {
        let mut out = [0u64; 4];
        let mut carry = 0u128;
        for i in 0..4 {
            let sum = u128::from(self.0[i]) + u128::from(rhs.0[i]) + carry;
            out[i] = sum as u64;
            carry = sum >> 64;
        }
        if carry != 0 || Self::ge_p(&out) {
            out = Self::sub_p(out);
        }
        Fe(out)
    }

    fn neg(self) -> Fe {
        if self.is_zero() {
            return Fe::ZERO;
        }
        let mut out = [0u64; 4];
        let mut borrow = 0u128;
        for i in 0..4 {
            let a = u128::from(SECP256K1_P[i]);
            let b = u128::from(self.0[i]) + borrow;
            if a >= b {
                out[i] = (a - b) as u64;
                borrow = 0;
            } else {
                out[i] = ((1u128 << 64) + a - b) as u64;
                borrow = 1;
            }
        }
        Fe(out)
    }

    fn sub(self, rhs: Fe) -> Fe {
        self.add(rhs.neg())
    }

    fn double(self) -> Fe {
        self.add(self)
    }

    fn inv(self) -> Fe {
        self.pow(&SECP256K1_P_MINUS_2)
    }

    fn mul(self, rhs: Fe) -> Fe {
        // Schoolbook 4x4 -> 8-limb 512-bit product.
        let mut prod = [0u64; 8];
        for i in 0..4 {
            let mut carry = 0u128;
            for j in 0..4 {
                let acc = u128::from(self.0[i]) * u128::from(rhs.0[j])
                    + u128::from(prod[i + j])
                    + carry;
                prod[i + j] = acc as u64;
                carry = acc >> 64;
            }
            prod[i + 4] = carry as u64;
        }

        // First reduction: lo + hi * C (where C = 2^32 + 977 = 2^256 mod p).
        let mut s = [0u64; 5];
        let mut carry = 0u128;
        for i in 0..4 {
            let acc = u128::from(prod[i]) + u128::from(prod[i + 4]) * SECP256K1_C + carry;
            s[i] = acc as u64;
            carry = acc >> 64;
        }
        s[4] = carry as u64;

        // Second reduction: s[0..4] + s[4] * C. Since s[4] <= C, s[4]*C < 2^65,
        // so the carry out of limb 3 is at most 1.
        let mut u = [0u64; 4];
        let mut c = u128::from(s[4]) * SECP256K1_C;
        for i in 0..4 {
            let acc = u128::from(s[i]) + c;
            u[i] = acc as u64;
            c = acc >> 64;
        }

        // If limb 3 overflowed (c == 1), u < 2^65, so adding C cannot overflow again.
        if c != 0 {
            let mut c2 = c * SECP256K1_C;
            for limb in &mut u {
                let acc = u128::from(*limb) + c2;
                *limb = acc as u64;
                c2 = acc >> 64;
            }
            debug_assert_eq!(c2, 0);
        }

        if Self::ge_p(&u) {
            u = Self::sub_p(u);
        }
        Fe(u)
    }

    fn sq(self) -> Fe {
        self.mul(self)
    }

    fn pow(self, exp: &[u64; 4]) -> Fe {
        let mut res = Fe::ONE;
        let mut base = self;
        for &word in exp {
            for bit in 0..64 {
                if (word >> bit) & 1 == 1 {
                    res = res.mul(base);
                }
                base = base.sq();
            }
        }
        res
    }
}

/// Jacobian projective point `(X, Y, Z)` on secp256k1 (`a = 0, b = 7`).
#[derive(Clone, Copy, Debug)]
struct JacPoint {
    x: Fe,
    y: Fe,
    z: Fe,
    inf: bool,
}

impl JacPoint {
    const INF: JacPoint = JacPoint {
        x: Fe::ZERO,
        y: Fe::ONE,
        z: Fe::ZERO,
        inf: true,
    };

    fn from_affine(x: Fe, y: Fe) -> Self {
        Self {
            x,
            y,
            z: Fe::ONE,
            inf: false,
        }
    }

    /// `dbl-2009-l` Jacobian doubling for `a = 0`.
    fn double(self) -> Self {
        if self.inf || self.y.is_zero() {
            return Self::INF;
        }
        let a = self.x.sq();
        let b = self.y.sq();
        let c = b.sq();
        let d = self.x.add(b).sq().sub(a).sub(c).double();
        let e = a.double().add(a);
        let f = e.sq();
        let x3 = f.sub(d.double());
        let eight_c = c.double().double().double();
        let y3 = e.mul(d.sub(x3)).sub(eight_c);
        let z3 = self.y.mul(self.z).double();
        Self {
            x: x3,
            y: y3,
            z: z3,
            inf: false,
        }
    }

    /// Mixed addition (`Jacobian + Affine`) for secp256k1.
    fn add_affine(self, x2: Fe, y2: Fe) -> Self {
        if self.inf {
            return Self::from_affine(x2, y2);
        }
        let z1z1 = self.z.sq();
        let u2 = x2.mul(z1z1);
        let s2 = y2.mul(self.z).mul(z1z1);
        let h = u2.sub(self.x);
        let r = s2.sub(self.y);
        if h.is_zero() {
            return if r.is_zero() {
                self.double()
            } else {
                Self::INF
            };
        }
        let hh = h.sq();
        let hhh = h.mul(hh);
        let v = self.x.mul(hh);
        let x3 = r.sq().sub(hhh).sub(v.double());
        let y3 = r.mul(v.sub(x3)).sub(self.y.mul(hhh));
        let z3 = self.z.mul(h);
        Self {
            x: x3,
            y: y3,
            z: z3,
            inf: false,
        }
    }
}

/// Derive the 33-byte compressed secp256k1 public key `secret * G` using pure-Rust Jacobian arithmetic.
pub fn derive_compressed_pubkey(secret: &[u8; 32]) -> Result<[u8; 33], BtcKeyError> {
    if !is_valid_secret(secret) {
        return Err(BtcKeyError::BadKey(
            "not a valid secp256k1 private key (zero or >= group order)".into(),
        ));
    }
    let mut acc = JacPoint::INF;
    for &byte in secret {
        for bit in (0..8).rev() {
            acc = acc.double();
            if (byte >> bit) & 1 == 1 {
                acc = acc.add_affine(SECP256K1_GX, SECP256K1_GY);
            }
        }
    }
    if acc.inf || acc.z.is_zero() {
        return Err(BtcKeyError::BadKey("derived point at infinity".into()));
    }
    let z_inv = acc.z.inv();
    let z_inv2 = z_inv.sq();
    let z_inv3 = z_inv2.mul(z_inv);
    let x = acc.x.mul(z_inv2);
    let y = acc.y.mul(z_inv3);
    let mut out = [0u8; 33];
    out[0] = if y.is_odd() { 0x03 } else { 0x02 };
    out[1..33].copy_from_slice(&x.to_be_bytes());
    validate_compressed_pubkey(&out)?;
    Ok(out)
}

/// Validate a 33-byte compressed secp256k1 public key:
/// - prefix is `0x02` or `0x03`,
/// - `0 < x < p`,
/// - `y^2 = x^3 + 7 (mod p)` is non-zero and has a square root in `F_p` (`y = (y^2)^((p+1)/4) mod p`, `y^2 == x^3 + 7`).
pub fn validate_compressed_pubkey(bytes: &[u8; 33]) -> Result<(), BtcKeyError> {
    if bytes[0] != 0x02 && bytes[0] != 0x03 {
        return Err(BtcKeyError::BadPubkey(format!(
            "compressed secp256k1 pubkey must start with 0x02 or 0x03 (got 0x{:02x})",
            bytes[0]
        )));
    }
    let x_bytes: &[u8; 32] = bytes[1..33]
        .try_into()
        .expect("slice of length 32");
    let Some(x) = Fe::from_be_bytes_checked(x_bytes) else {
        return Err(BtcKeyError::BadPubkey(
            "compressed secp256k1 pubkey x-coordinate is >= field prime p".into(),
        ));
    };
    if x.is_zero() {
        return Err(BtcKeyError::BadPubkey(
            "compressed secp256k1 pubkey x-coordinate must be non-zero".into(),
        ));
    }
    let rhs = x.sq().mul(x).add(Fe::SEVEN);
    if rhs.is_zero() {
        return Err(BtcKeyError::BadPubkey(
            "compressed secp256k1 pubkey has y^2 == 0".into(),
        ));
    }
    let y = rhs.pow(&SECP256K1_SQRT_EXP);
    if y.is_zero() || y.sq() != rhs {
        return Err(BtcKeyError::BadPubkey(
            "compressed secp256k1 pubkey is not on the secp256k1 curve (x^3 + 7 is not a quadratic residue mod p)"
                .into(),
        ));
    }
    Ok(())
}

/// Parse 66 hex characters (optional `0x` prefix) as a validated 33-byte compressed secp256k1 pubkey.
pub fn parse_pubkey(text: &str) -> Result<[u8; 33], BtcKeyError> {
    let t = text.trim();
    let body = t
        .strip_prefix("0x")
        .or_else(|| t.strip_prefix("0X"))
        .unwrap_or(t);
    if body.len() != 66 {
        return Err(BtcKeyError::BadPubkey(format!(
            "compressed secp256k1 pubkey must be 66 hex characters (33 bytes), got {}",
            body.len()
        )));
    }
    let mut out = [0u8; 33];
    hex::decode_to_slice(body, &mut out)
        .map_err(|e| BtcKeyError::BadPubkey(format!("compressed pubkey is not valid hex: {e}")))?;
    validate_compressed_pubkey(&out)?;
    Ok(out)
}

/// Lowercase 66-char hex encoding of a 33-byte compressed pubkey.
pub fn pubkey_hex(pk: &[u8; 33]) -> String {
    hex::encode(pk)
}

// ---------------------------------------------------------------- P2WSH HTLC script codec

/// Minimal Bitcoin `CScriptNum` push for a block-height CLTV locktime (`1..=499_999_999`).
/// Matches `bitcoin.script.compile([bitcoin.script.number.encode(locktime)])` in `btc/src/htlc.js`.
pub fn encode_cscriptnum_push(locktime: u32) -> Result<Vec<u8>, BtcKeyError> {
    if locktime == 0 || locktime > BTC_MAX_LOCKTIME_HEIGHT {
        return Err(BtcKeyError::BadScript(format!(
            "locktime {locktime} must be a Bitcoin block height in 1..={BTC_MAX_LOCKTIME_HEIGHT}"
        )));
    }
    if locktime <= 16 {
        return Ok(vec![OP_1 + (locktime as u8 - 1)]);
    }
    let mut v = locktime;
    let mut num = Vec::with_capacity(4);
    while v > 0 {
        num.push((v & 0xff) as u8);
        v >>= 8;
    }
    if num.last().is_some_and(|b| b & 0x80 != 0) {
        num.push(0x00);
    }
    let mut out = Vec::with_capacity(1 + num.len());
    out.push(num.len() as u8);
    out.extend_from_slice(&num);
    Ok(out)
}

/// Decode a minimal `CScriptNum` push starting at `bytes[0]`, returning `(locktime, bytes_consumed)`.
fn decode_cscriptnum_push(bytes: &[u8]) -> Result<(u32, usize), BtcKeyError> {
    let &first = bytes
        .first()
        .ok_or_else(|| BtcKeyError::BadScript("truncated locktime push".into()))?;
    if (OP_1..=OP_16).contains(&first) {
        return Ok((u32::from(first - OP_1 + 1), 1));
    }
    let len = usize::from(first);
    if len == 0 || len > 4 {
        return Err(BtcKeyError::BadScript(format!(
            "invalid minimal locktime push length {len}"
        )));
    }
    if bytes.len() < 1 + len {
        return Err(BtcKeyError::BadScript("truncated locktime push bytes".into()));
    }
    let data = &bytes[1..1 + len];
    // Minimal CScriptNum checks (BIP-62 / Core MINIMALDATA):
    // - negative values refused (MSB of last byte must be 0)
    // - trailing 0x00 is allowed ONLY when the previous byte has MSB 0x80 set
    let last = data[len - 1];
    if last & 0x80 != 0 {
        return Err(BtcKeyError::BadScript("negative locktime in script".into()));
    }
    if last == 0x00 && (len == 1 || (data[len - 2] & 0x80) == 0) {
        return Err(BtcKeyError::BadScript("non-minimal locktime script number".into()));
    }
    let mut val = 0u32;
    for (i, &b) in data.iter().enumerate() {
        val |= u32::from(b) << (8 * i);
    }
    if val <= 16 {
        return Err(BtcKeyError::BadScript(
            "non-minimal locktime push (1..=16 must use OP_1..OP_16)".into(),
        ));
    }
    if val > BTC_MAX_LOCKTIME_HEIGHT {
        return Err(BtcKeyError::BadScript(format!(
            "locktime {val} is a timestamp (>= 500_000_000); only block-height CLTV is accepted"
        )));
    }
    Ok((val, 1 + len))
}

/// Decoded terms of a canonical Bitcoin P2WSH HTLC redeem script.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HtlcScriptTerms {
    pub hashlock: [u8; 32],
    pub alice_pubkey: [u8; 33],
    pub bob_pubkey: [u8; 33],
    pub locktime: u32,
}

/// Build the canonical P2WSH HTLC redeem script byte-for-byte identical to `btc/src/htlc.js::buildRedeemScript`.
pub fn build_redeem_script(
    hashlock: &[u8; 32],
    alice_pubkey: &[u8; 33],
    bob_pubkey: &[u8; 33],
    locktime: u32,
) -> Result<Vec<u8>, BtcKeyError> {
    validate_compressed_pubkey(alice_pubkey)?;
    validate_compressed_pubkey(bob_pubkey)?;
    if alice_pubkey == bob_pubkey {
        return Err(BtcKeyError::BadScript(
            "alice_pubkey and bob_pubkey must differ".into(),
        ));
    }
    let lock_push = encode_cscriptnum_push(locktime)?;
    let mut out = Vec::with_capacity(114 + lock_push.len());
    out.push(OP_IF);
    out.push(OP_SIZE);
    out.push(0x01);
    out.push(PREIMAGE_LEN);
    out.push(OP_EQUALVERIFY);
    out.push(OP_SHA256);
    out.push(0x20);
    out.extend_from_slice(hashlock);
    out.push(OP_EQUALVERIFY);
    out.push(0x21);
    out.extend_from_slice(alice_pubkey);
    out.push(OP_ELSE);
    out.extend_from_slice(&lock_push);
    out.push(OP_CHECKLOCKTIMEVERIFY);
    out.push(OP_DROP);
    out.push(0x21);
    out.extend_from_slice(bob_pubkey);
    out.push(OP_ENDIF);
    out.push(OP_CHECKSIG);
    Ok(out)
}

/// Strictly decode a P2WSH HTLC redeem script.
/// Rejects legacy 113-byte scripts without `OP_SIZE 32 OP_EQUALVERIFY`, non-minimal pushes,
/// timestamp locktimes (`>= 500_000_000`), off-curve or identical pubkeys, and any trailing bytes.
pub fn decode_redeem_script(bytes: &[u8]) -> Result<HtlcScriptTerms, BtcKeyError> {
    if bytes.len() >= 2 && bytes[0] == OP_IF && bytes[1] == OP_SHA256 {
        return Err(BtcKeyError::BadScript(
            "not an HTLC script: legacy layout without OP_SIZE 32 OP_EQUALVERIFY".into(),
        ));
    }
    // Fixed prefix: 63 82 01 20 88 a8 20 <H:32> 88 21 <alice:33> 67  => 7 + 32 + 2 + 33 + 1 = 75 bytes
    const PREFIX_LEN: usize = 7 + 32 + 2 + 33 + 1;
    // Fixed suffix after locktime push: b1 75 21 <bob:33> 68 ac => 3 + 33 + 2 = 38 bytes
    const SUFFIX_LEN: usize = 3 + 33 + 2;

    if bytes.len() < PREFIX_LEN + 1 + SUFFIX_LEN {
        return Err(BtcKeyError::BadScript("not an HTLC script: too short".into()));
    }
    if bytes[0..7] != [OP_IF, OP_SIZE, 0x01, PREIMAGE_LEN, OP_EQUALVERIFY, OP_SHA256, 0x20] {
        return Err(BtcKeyError::BadScript(
            "not an HTLC script: claim branch prefix mismatch".into(),
        ));
    }
    let mut hashlock = [0u8; 32];
    hashlock.copy_from_slice(&bytes[7..39]);
    if bytes[39..41] != [OP_EQUALVERIFY, 0x21] {
        return Err(BtcKeyError::BadScript(
            "not an HTLC script: expected OP_EQUALVERIFY <push33 alice>".into(),
        ));
    }
    let mut alice_pubkey = [0u8; 33];
    alice_pubkey.copy_from_slice(&bytes[41..74]);
    if bytes[74] != OP_ELSE {
        return Err(BtcKeyError::BadScript(
            "not an HTLC script: expected OP_ELSE".into(),
        ));
    }
    let (locktime, consumed) = decode_cscriptnum_push(&bytes[75..])?;
    let rest_idx = 75 + consumed;
    if bytes.len() != rest_idx + SUFFIX_LEN {
        return Err(BtcKeyError::BadScript(
            "not an HTLC script: wrong length or trailing bytes".into(),
        ));
    }
    if bytes[rest_idx..rest_idx + 3] != [OP_CHECKLOCKTIMEVERIFY, OP_DROP, 0x21] {
        return Err(BtcKeyError::BadScript(
            "not an HTLC script: refund branch opcode mismatch".into(),
        ));
    }
    let mut bob_pubkey = [0u8; 33];
    bob_pubkey.copy_from_slice(&bytes[rest_idx + 3..rest_idx + 36]);
    if bytes[rest_idx + 36..rest_idx + 38] != [OP_ENDIF, OP_CHECKSIG] {
        return Err(BtcKeyError::BadScript(
            "not an HTLC script: expected OP_ENDIF OP_CHECKSIG".into(),
        ));
    }
    // Canonical round-trip check (also validates pubkeys on-curve and alice != bob).
    let rebuilt = build_redeem_script(&hashlock, &alice_pubkey, &bob_pubkey, locktime)?;
    if rebuilt.as_slice() != bytes {
        return Err(BtcKeyError::BadScript(
            "not an HTLC script: non-canonical encoding".into(),
        ));
    }
    Ok(HtlcScriptTerms {
        hashlock,
        alice_pubkey,
        bob_pubkey,
        locktime,
    })
}

// ---------------------------------------------------------------- BIP-173 Bech32 witness v0 P2WSH

const BECH32_CHARSET: &[u8; 32] = b"qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_CONST: u32 = 1;
const BECH32M_CONST: u32 = 0x2bc8_30a3;

fn bech32_polymod(values: &[u8]) -> u32 {
    const GEN: [u32; 5] = [0x3b6a_57b2, 0x2650_8e6d, 0x1ea1_19fa, 0x3d42_33dd, 0x2a14_62b3];
    let mut chk = 1u32;
    for &v in values {
        let top = chk >> 25;
        chk = ((chk & 0x01ff_ffff) << 5) ^ u32::from(v);
        for (i, &g) in GEN.iter().enumerate() {
            if (top >> i) & 1 == 1 {
                chk ^= g;
            }
        }
    }
    chk
}

fn bech32_hrp_expand(hrp: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(hrp.len() * 2 + 1);
    for b in hrp.bytes() {
        out.push(b >> 5);
    }
    out.push(0);
    for b in hrp.bytes() {
        out.push(b & 31);
    }
    out
}

fn convert_bits(data: &[u8], from_bits: u32, to_bits: u32, pad: bool) -> Result<Vec<u8>, BtcKeyError> {
    let mut acc: u32 = 0;
    let mut bits: u32 = 0;
    let mut ret = Vec::new();
    let maxv: u32 = (1 << to_bits) - 1;
    let max_acc: u32 = (1 << (from_bits + to_bits - 1)) - 1;
    for &val in data {
        let v = u32::from(val);
        if (v >> from_bits) != 0 {
            return Err(BtcKeyError::BadAddress("invalid Bech32 bit group".into()));
        }
        acc = ((acc << from_bits) | v) & max_acc;
        bits += from_bits;
        while bits >= to_bits {
            bits -= to_bits;
            ret.push(((acc >> bits) & maxv) as u8);
        }
    }
    if pad {
        if bits > 0 {
            ret.push(((acc << (to_bits - bits)) & maxv) as u8);
        }
    } else if bits >= from_bits || ((acc << (to_bits - bits)) & maxv) != 0 {
        return Err(BtcKeyError::BadAddress("non-zero Bech32 padding".into()));
    }
    Ok(ret)
}

/// 32-byte P2WSH witness program: `SHA-256(redeem_script)`.
pub fn p2wsh_witness_program(redeem_script: &[u8]) -> [u8; 32] {
    sha256(redeem_script)
}

/// 34-byte P2WSH `scriptPubKey`: `OP_0 (0x00) PUSH32 (0x20) <sha256(redeem_script)>`.
pub fn p2wsh_script_pubkey(redeem_script: &[u8]) -> [u8; 34] {
    let prog = p2wsh_witness_program(redeem_script);
    let mut spk = [0u8; 34];
    spk[0] = 0x00;
    spk[1] = 0x20;
    spk[2..34].copy_from_slice(&prog);
    spk
}

/// Encode a 32-byte witness-v0 P2WSH program as a BIP-173 Bech32 address (`bc1q` / `tb1q` / `bcrt1q`).
pub fn encode_p2wsh_address(witness_program: &[u8; 32], network: BtcNetwork) -> String {
    let hrp = network.bech32_hrp();
    let mut data = Vec::with_capacity(53);
    data.push(0u8); // witness version 0
    let groups = convert_bits(witness_program, 8, 5, true)
        .expect("8-to-5 padded conversion of 32 bytes cannot fail");
    data.extend_from_slice(&groups);

    let mut values = bech32_hrp_expand(hrp);
    values.extend_from_slice(&data);
    values.extend_from_slice(&[0u8; 6]);
    let polymod = bech32_polymod(&values) ^ BECH32_CONST;

    let mut out = String::with_capacity(hrp.len() + 1 + data.len() + 6);
    out.push_str(hrp);
    out.push('1');
    for d in data {
        out.push(BECH32_CHARSET[usize::from(d)] as char);
    }
    for i in 0..6 {
        let idx = ((polymod >> (5 * (5 - i))) & 31) as usize;
        out.push(BECH32_CHARSET[idx] as char);
    }
    out
}

/// Compute the BIP-173 Bech32 P2WSH address for `redeem_script` on `network`.
pub fn p2wsh_address(redeem_script: &[u8], network: BtcNetwork) -> String {
    let prog = p2wsh_witness_program(redeem_script);
    encode_p2wsh_address(&prog, network)
}

/// Decode and strictly verify a BIP-173 witness-v0 P2WSH address (`bc1q` / `tb1q` / `bcrt1q`).
/// Refuses mixed case, invalid Bech32 checksum, wrong witness version, or wrong program length.
pub fn decode_p2wsh_address(addr: &str) -> Result<(BtcNetwork, [u8; 32]), BtcKeyError> {
    let s = addr.trim();
    if s.is_empty() || s.len() > 90 {
        return Err(BtcKeyError::BadAddress("Bech32 address length out of range".into()));
    }
    let has_lower = s.bytes().any(|b| b.is_ascii_lowercase());
    let has_upper = s.bytes().any(|b| b.is_ascii_uppercase());
    if has_lower && has_upper {
        return Err(BtcKeyError::BadAddress("Bech32 address mixes upper and lower case".into()));
    }
    let lower = s.to_ascii_lowercase();
    let Some(sep) = lower.rfind('1') else {
        return Err(BtcKeyError::BadAddress("Bech32 address missing separator '1'".into()));
    };
    let hrp = &lower[..sep];
    let data_part = &lower[sep + 1..];
    if hrp.is_empty() || data_part.len() < 7 {
        return Err(BtcKeyError::BadAddress("Bech32 address truncated".into()));
    }
    let network = match hrp {
        "bc" => BtcNetwork::Mainnet,
        "tb" => BtcNetwork::Signet,
        "bcrt" => BtcNetwork::Regtest,
        other => {
            return Err(BtcKeyError::BadAddress(format!(
                "unsupported Bech32 HRP {other:?} (expected bc, tb, or bcrt)"
            )))
        }
    };
    let mut data = Vec::with_capacity(data_part.len());
    for b in data_part.bytes() {
        let pos = BECH32_CHARSET
            .iter()
            .position(|&c| c == b)
            .ok_or_else(|| BtcKeyError::BadAddress("invalid Bech32 character".into()))?;
        data.push(pos as u8);
    }
    let mut check = bech32_hrp_expand(hrp);
    check.extend_from_slice(&data);
    if bech32_polymod(&check) != BECH32_CONST {
        return Err(BtcKeyError::BadAddress("invalid Bech32 checksum".into()));
    }
    let payload = &data[..data.len() - 6];
    if payload.first().copied() != Some(0) {
        return Err(BtcKeyError::BadAddress(
            "expected SegWit witness version 0 (P2WSH)".into(),
        ));
    }
    let raw = convert_bits(&payload[1..], 5, 8, false)?;
    let prog: [u8; 32] = raw.try_into().map_err(|v: Vec<u8>| {
        BtcKeyError::BadAddress(format!(
            "expected 32-byte P2WSH witness program, got {} bytes",
            v.len()
        ))
    })?;
    Ok((network, prog))
}

/// Encode a 20-byte witness-v0 P2WPKH program as a BIP-173 Bech32 address (`bc1q` / `tb1q` / `bcrt1q`).
pub fn encode_p2wpkh_address(witness_program: &[u8; 20], network: BtcNetwork) -> String {
    let hrp = network.bech32_hrp();
    let mut data = Vec::with_capacity(33);
    data.push(0u8); // witness version 0
    let groups = convert_bits(witness_program, 8, 5, true)
        .expect("8-to-5 padded conversion of 20 bytes cannot fail");
    data.extend_from_slice(&groups);

    let mut values = bech32_hrp_expand(hrp);
    values.extend_from_slice(&data);
    values.extend_from_slice(&[0u8; 6]);
    let polymod = bech32_polymod(&values) ^ BECH32_CONST;

    let mut out = String::with_capacity(hrp.len() + 1 + data.len() + 6);
    out.push_str(hrp);
    out.push('1');
    for d in data {
        out.push(BECH32_CHARSET[usize::from(d)] as char);
    }
    for i in 0..6 {
        let idx = ((polymod >> (5 * (5 - i))) & 31) as usize;
        out.push(BECH32_CHARSET[idx] as char);
    }
    out
}

/// Strictly decode a BIP-173 / BIP-350 Bitcoin SegWit Bech32/Bech32m address
/// (`bc1...`, `tb1...`, or `bcrt1...`), supporting witness v0 (P2WPKH 20-byte / P2WSH 32-byte,
/// Bech32 checksum) and witness v1..=16 (Taproot P2TR 32-byte / future v2..=16 2..=40-byte,
/// Bech32m checksum). Refuses whitespace/control chars, mixed case, legacy addresses,
/// invalid checksum, non-zero padding, and invalid program lengths.
pub fn decode_segwit_address(addr: &str) -> Result<(BtcNetwork, u8, Vec<u8>), BtcKeyError> {
    if addr.is_empty() {
        return Err(BtcKeyError::BadAddress(
            "Bitcoin address must not be empty".into(),
        ));
    }
    if addr.trim() != addr || addr.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(BtcKeyError::BadAddress(
            "Bitcoin address must not contain leading/trailing whitespace or control characters"
                .into(),
        ));
    }
    if addr.len() < 14 || addr.len() > 90 {
        return Err(BtcKeyError::BadAddress(
            "Bech32 address length out of range".into(),
        ));
    }
    if addr.starts_with(['1', '3', 'm', 'n', '2']) {
        return Err(BtcKeyError::BadAddress(
            "legacy Bitcoin addresses are not supported; use a SegWit Bech32/Bech32m address"
                .into(),
        ));
    }
    let has_lower = addr.bytes().any(|b| b.is_ascii_lowercase());
    let has_upper = addr.bytes().any(|b| b.is_ascii_uppercase());
    if has_lower && has_upper {
        return Err(BtcKeyError::BadAddress(
            "Bech32 address mixes upper and lower case".into(),
        ));
    }
    let lower = addr.to_ascii_lowercase();
    let Some(sep) = lower.rfind('1') else {
        return Err(BtcKeyError::BadAddress(
            "Bech32 address missing separator '1'".into(),
        ));
    };
    let hrp = &lower[..sep];
    let data_part = &lower[sep + 1..];
    if hrp.is_empty() || data_part.len() < 7 {
        return Err(BtcKeyError::BadAddress("Bech32 address truncated".into()));
    }
    let network = match hrp {
        "bc" => BtcNetwork::Mainnet,
        "tb" => BtcNetwork::Signet,
        "bcrt" => BtcNetwork::Regtest,
        other => {
            return Err(BtcKeyError::BadAddress(format!(
                "unsupported Bech32 HRP {other:?} (expected bc, tb, or bcrt)"
            )))
        }
    };
    let mut data = Vec::with_capacity(data_part.len());
    for b in data_part.bytes() {
        let pos = BECH32_CHARSET
            .iter()
            .position(|&c| c == b)
            .ok_or_else(|| BtcKeyError::BadAddress("invalid Bech32 character".into()))?;
        data.push(pos as u8);
    }
    let witness_version = data[0];
    if witness_version > 16 {
        return Err(BtcKeyError::BadAddress(format!(
            "invalid SegWit witness version {witness_version}"
        )));
    }
    let expected_const = if witness_version == 0 {
        BECH32_CONST
    } else {
        BECH32M_CONST
    };
    let mut check = bech32_hrp_expand(hrp);
    check.extend_from_slice(&data);
    if bech32_polymod(&check) != expected_const {
        return Err(BtcKeyError::BadAddress(if witness_version == 0 {
            "invalid Bech32 (BIP-173) checksum".into()
        } else {
            "invalid Bech32m (BIP-350) checksum".into()
        }));
    }
    let payload = &data[..data.len() - 6];
    let program = convert_bits(&payload[1..], 5, 8, false)?;
    if program.len() < 2 || program.len() > 40 {
        return Err(BtcKeyError::BadAddress(format!(
            "invalid SegWit witness program length ({} bytes)",
            program.len()
        )));
    }
    if witness_version == 0 && program.len() != 20 && program.len() != 32 {
        return Err(BtcKeyError::BadAddress(format!(
            "SegWit v0 witness program must be 20 bytes (P2WPKH) or 32 bytes (P2WSH), got {}",
            program.len()
        )));
    }
    if witness_version == 1 && program.len() != 32 {
        return Err(BtcKeyError::BadAddress(format!(
            "SegWit v1 Taproot witness program must be 32 bytes, got {}",
            program.len()
        )));
    }
    Ok((network, witness_version, program))
}

// ---------------------------------------------------------------- sealed BTC key hygiene

/// Parse a 32-byte secp256k1 private key as 64 hex characters (optional `0x` prefix).
/// Never echoes the input text in error messages.
pub fn parse_privkey_hex(text: &str) -> Result<Secret, BtcKeyError> {
    let bad = || {
        BtcKeyError::BadKey(
            "a Bitcoin private key must be 64 hex characters (optional 0x) representing a valid secp256k1 scalar (1 <= k < n); its text is not shown"
                .into(),
        )
    };
    let trimmed = Zeroizing::new(text.trim().to_string());
    let body = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(&trimmed);
    if body.len() != 64 {
        return Err(bad());
    }
    let decoded = Zeroizing::new(hex::decode(body).map_err(|_| bad())?);
    let bytes: [u8; 32] = decoded.as_slice().try_into().map_err(|_| bad())?;
    let bytes = Zeroizing::new(bytes);
    if !is_valid_secret(&bytes) {
        return Err(bad());
    }
    Ok(Secret::from_bytes(*bytes))
}

/// A Bitcoin swap private key paired with its validated 33-byte compressed pubkey.
/// Zeroized on drop; never displays secret material in `Debug`.
pub struct BtcKey {
    secret: Secret,
    pubkey: [u8; 33],
}

impl BtcKey {
    pub fn new(secret: Secret, pubkey: [u8; 33]) -> Result<Self, BtcKeyError> {
        if !is_valid_secret(secret.bytes()) {
            return Err(BtcKeyError::BadKey(
                "not a valid secp256k1 private key (zero or >= group order)".into(),
            ));
        }
        validate_compressed_pubkey(&pubkey)?;
        let derived = derive_compressed_pubkey(secret.bytes())?;
        if derived != pubkey {
            return Err(BtcKeyError::BadKey(
                "secp256k1 private key does not derive the given compressed public key".into(),
            ));
        }
        Ok(Self { secret, pubkey })
    }

    pub fn pubkey(&self) -> [u8; 33] {
        self.pubkey
    }

    pub fn secret(&self) -> &Secret {
        &self.secret
    }

    /// Lowercase 64-char raw hex for pipe-only `btckey emit`.
    pub fn emit_hex(&self) -> Zeroizing<String> {
        self.secret.stock_import_hex()
    }
}

impl fmt::Debug for BtcKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "BtcKey({}, <redacted>)", pubkey_hex(&self.pubkey))
    }
}

/// Parse two lines from stdin (`<compressed_pubkey_hex>\n<privkey_hex>\n`). Never echoes key text.
pub fn parse_keygen_output(text: &str) -> Result<BtcKey, BtcKeyError> {
    let text = Zeroizing::new(text.to_string());
    let body = text
        .strip_suffix('\n')
        .map(|t| t.strip_suffix('\r').unwrap_or(t))
        .unwrap_or(&text);
    let lines: Vec<&str> = body
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    if lines.len() != 2 || lines.iter().any(|l| l.trim().is_empty()) {
        return Err(BtcKeyError::Refused(
            "stdin must be exactly two non-empty lines: the 33-byte compressed pubkey hex, then the 32-byte private key hex".into(),
        ));
    }
    let pubkey = parse_pubkey(lines[0])?;
    let secret = parse_privkey_hex(lines[1])?;
    BtcKey::new(secret, pubkey)
}

/// Seal a Bitcoin key into a `BtcSwapFile` using dedicated domain `AAD_LABEL_BTC_KEY`.
pub fn seal_btc_key_for_swap(
    key: &BtcKey,
    pass: &Passphrase,
    kdf: &KdfParams,
    public_digest: [u8; 32],
) -> Result<EncryptedSecret, BtcKeyError> {
    let pk = key.pubkey();
    EncryptedSecret::seal_labeled(
        key.secret(),
        pass,
        kdf,
        public_digest,
        AAD_LABEL_BTC_KEY,
        &pk,
    )
    .map_err(|e| BtcKeyError::File(e.to_string()))
}

/// Open a Bitcoin key sealed inside a `BtcSwapFile` under `AAD_LABEL_BTC_KEY`.
pub fn open_btc_key_for_swap(
    sealed: &EncryptedSecret,
    expected_pubkey: &[u8; 33],
    pass: &Passphrase,
    public_digest: [u8; 32],
) -> Result<BtcKey, BtcKeyError> {
    validate_compressed_pubkey(expected_pubkey)?;
    sealed
        .kdf
        .check_bounds()
        .map_err(|e| BtcKeyError::File(e.to_string()))?;
    let secret = sealed
        .open_labeled(pass, public_digest, AAD_LABEL_BTC_KEY, expected_pubkey)
        .map_err(|e| BtcKeyError::File(e.to_string()))?;
    BtcKey::new(secret, *expected_pubkey)
}

fn key_file_digest(pubkey: &[u8; 33]) -> [u8; 32] {
    let mut data = Vec::with_capacity(AAD_LABEL_BTC_KEY_FILE.len() + 33);
    data.extend_from_slice(AAD_LABEL_BTC_KEY_FILE);
    data.extend_from_slice(pubkey);
    sha256(&data)
}

/// Standalone sealed Bitcoin key file (`swap-cli btc btckey new --out FILE`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BtcKeyFile {
    pub version: u32,
    /// Lowercase 66-char compressed secp256k1 pubkey hex.
    pub pubkey: String,
    pub secret: EncryptedSecret,
}

impl BtcKeyFile {
    pub fn create(key: &BtcKey, pass: &Passphrase, kdf: &KdfParams) -> Result<Self, BtcKeyError> {
        let pk = key.pubkey();
        let secret = EncryptedSecret::seal_labeled(
            key.secret(),
            pass,
            kdf,
            key_file_digest(&pk),
            AAD_LABEL_BTC_KEY_FILE,
            &pk,
        )
        .map_err(|e| BtcKeyError::File(e.to_string()))?;
        Ok(Self {
            version: BTC_KEY_FILE_VERSION,
            pubkey: pubkey_hex(&pk),
            secret,
        })
    }

    pub fn pubkey_bytes(&self) -> Result<[u8; 33], BtcKeyError> {
        parse_pubkey(&self.pubkey)
    }

    pub fn open(&self, pass: &Passphrase) -> Result<BtcKey, BtcKeyError> {
        if self.version != BTC_KEY_FILE_VERSION {
            return Err(BtcKeyError::File(format!(
                "unsupported Bitcoin key file version {}",
                self.version
            )));
        }
        self.secret
            .kdf
            .check_bounds()
            .map_err(|e| BtcKeyError::File(e.to_string()))?;
        let pk = self.pubkey_bytes()?;
        let secret = self
            .secret
            .open_labeled(pass, key_file_digest(&pk), AAD_LABEL_BTC_KEY_FILE, &pk)
            .map_err(|e| BtcKeyError::File(e.to_string()))?;
        BtcKey::new(secret, pk)
    }

    /// Write a NEW key file atomically (`0600` + `fsync`, never overwriting).
    pub fn save_new(&self, path: &Path) -> Result<(), BtcKeyError> {
        if path.exists() {
            return Err(BtcKeyError::File(format!(
                "{} already exists; never overwrite a key file",
                path.display()
            )));
        }
        let bytes =
            serde_json::to_vec_pretty(self).map_err(|e| BtcKeyError::File(e.to_string()))?;
        crate::swapfile::atomic_write_new(path, &bytes)
            .map_err(|e| BtcKeyError::File(e.to_string()))
    }

    /// Load a standalone key file, refusing symlinks and oversize files.
    pub fn load(path: &Path) -> Result<Self, BtcKeyError> {
        let meta = std::fs::symlink_metadata(path)
            .map_err(|e| BtcKeyError::File(format!("{}: {e}", path.display())))?;
        if meta.file_type().is_symlink() {
            return Err(BtcKeyError::File(format!(
                "{}: refusing symlink",
                path.display()
            )));
        }
        if !meta.file_type().is_file() {
            return Err(BtcKeyError::File(format!(
                "{}: not a regular file",
                path.display()
            )));
        }
        if meta.len() > MAX_KEY_FILE_BYTES {
            return Err(BtcKeyError::File(format!(
                "{}: file exceeds {MAX_KEY_FILE_BYTES} bytes",
                path.display()
            )));
        }
        let bytes = std::fs::read(path)
            .map_err(|e| BtcKeyError::File(format!("{}: {e}", path.display())))?;
        let f: Self = serde_json::from_slice(&bytes)
            .map_err(|e| BtcKeyError::File(format!("{}: not a Bitcoin key file: {e}", path.display())))?;
        if f.version != BTC_KEY_FILE_VERSION {
            return Err(BtcKeyError::File(format!(
                "unsupported Bitcoin key file version {}",
                f.version
            )));
        }
        f.secret
            .kdf
            .check_bounds()
            .map_err(|e| BtcKeyError::File(e.to_string()))?;
        f.pubkey_bytes()?;
        Ok(f)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Secp256k1 generator G (compressed).
    const PUB_G: &str = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
    /// Secp256k1 2*G (compressed).
    const PUB_2G: &str = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
    /// Secp256k1 3*G (compressed, prefix 0x02) and -G (prefix 0x03).
    const PUB_NEG_G: &str = "0379be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";

    #[test]
    fn sqrt_exponent_satisfies_four_e_minus_one_equals_p() {
        let mut prod = [0u64; 4];
        let mut carry = 0u128;
        for i in 0..4 {
            let v = u128::from(SECP256K1_SQRT_EXP[i]) * 4 + carry;
            prod[i] = v as u64;
            carry = v >> 64;
        }
        assert_eq!(carry, 0);
        // Subtract 1 from prod -> must equal SECP256K1_P
        assert_eq!(prod[0] - 1, SECP256K1_P[0]);
        assert_eq!(prod[1..], SECP256K1_P[1..]);
    }

    #[test]
    fn compressed_pubkey_validation_accepts_on_curve_and_rejects_invalid() {
        assert!(parse_pubkey(PUB_G).is_ok());
        assert!(parse_pubkey(PUB_2G).is_ok());
        assert!(parse_pubkey(PUB_NEG_G).is_ok());

        // All-zero, wrong prefix (0x04 / 0x00 / 0x01), x = 0, x = p, x = 2^256 - 1
        assert!(validate_compressed_pubkey(&[0u8; 33]).is_err());
        let mut zero_x = [0u8; 33];
        zero_x[0] = 0x02;
        assert!(validate_compressed_pubkey(&zero_x).is_err());

        let mut bad_prefix = parse_pubkey(PUB_G).unwrap();
        bad_prefix[0] = 0x04;
        assert!(validate_compressed_pubkey(&bad_prefix).is_err());

        // x = p (not reduced mod p)
        let mut x_eq_p = [0xffu8; 33];
        x_eq_p[0] = 0x02;
        x_eq_p[28] = 0xfe;
        x_eq_p[29] = 0xff;
        x_eq_p[30] = 0xff;
        x_eq_p[31] = 0xfc;
        x_eq_p[32] = 0x2f;
        assert!(validate_compressed_pubkey(&x_eq_p).is_err());

        // x > p (all 0xff)
        let mut x_gt_p = [0xffu8; 33];
        x_gt_p[0] = 0x02;
        assert!(validate_compressed_pubkey(&x_gt_p).is_err());

        // Off-curve x: x = 5 -> 5^3 + 7 = 132. Check x = 5 is NOT on secp256k1!
        let mut x5 = [0u8; 33];
        x5[0] = 0x02;
        x5[32] = 5;
        assert!(validate_compressed_pubkey(&x5).is_err());

        // x = 1 -> 1^3 + 7 = 8 IS on secp256k1 (known secp256k1 curve point with x=1!)
        let mut x1 = [0u8; 33];
        x1[0] = 0x02;
        x1[32] = 1;
        assert!(validate_compressed_pubkey(&x1).is_ok());
    }

    #[test]
    fn readme_test_vector_matches_btc_htlc_js_byte_for_byte() {
        let h = sha256(&[0u8; 32]);
        assert_eq!(
            hex::encode(h),
            "66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925"
        );
        let alice = parse_pubkey(PUB_G).unwrap();
        let bob = parse_pubkey(PUB_2G).unwrap();
        let locktime = 2_500_000u32;

        let rs = build_redeem_script(&h, &alice, &bob, locktime).unwrap();
        assert_eq!(rs.len(), 117);
        assert_eq!(
            hex::encode(&rs),
            "6382012088a82066687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f292588210279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f817986703a02526b1752102c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee568ac"
        );

        let prog = p2wsh_witness_program(&rs);
        assert_eq!(
            hex::encode(prog),
            "7d1e115a83ba316f52c461368cb3a7786dda21efa6efa48bcc66806bf77f8f65"
        );
        let spk = p2wsh_script_pubkey(&rs);
        assert_eq!(
            hex::encode(spk),
            "00207d1e115a83ba316f52c461368cb3a7786dda21efa6efa48bcc66806bf77f8f65"
        );

        let signet_addr = p2wsh_address(&rs, BtcNetwork::Signet);
        assert_eq!(
            signet_addr,
            "tb1q050pzk5rhgck75kyvymgeva80pka5g005mh6fz7vv6qxhaml3ajscrlwxt"
        );
        let (net, dec_prog) = decode_p2wsh_address(&signet_addr).unwrap();
        assert_eq!(net, BtcNetwork::Signet);
        assert_eq!(dec_prog, prog);

        // Mainnet and regtest prefixes also round-trip cleanly.
        let main_addr = p2wsh_address(&rs, BtcNetwork::Mainnet);
        assert!(main_addr.starts_with("bc1q"));
        assert_eq!(decode_p2wsh_address(&main_addr).unwrap(), (BtcNetwork::Mainnet, prog));
        let reg_addr = p2wsh_address(&rs, BtcNetwork::Regtest);
        assert!(reg_addr.starts_with("bcrt1q"));
        assert_eq!(decode_p2wsh_address(&reg_addr).unwrap(), (BtcNetwork::Regtest, prog));

        // Strict decode round-trips.
        let decoded = decode_redeem_script(&rs).unwrap();
        assert_eq!(
            decoded,
            HtlcScriptTerms {
                hashlock: h,
                alice_pubkey: alice,
                bob_pubkey: bob,
                locktime,
            }
        );
    }

    #[test]
    fn cscriptnum_encoding_and_strict_decode_reject_legacy_and_non_minimal() {
        let h = sha256(&[1u8; 32]);
        let alice = parse_pubkey(PUB_G).unwrap();
        let bob = parse_pubkey(PUB_2G).unwrap();

        // Edge locktimes: OP_1..OP_16, 17, 127, 128 (sign byte), 32768, 499_999_999.
        for lt in [1u32, 16, 17, 127, 128, 255, 256, 32_767, 32_768, 2_500_000, BTC_MAX_LOCKTIME_HEIGHT] {
            let rs = build_redeem_script(&h, &alice, &bob, lt).unwrap();
            let d = decode_redeem_script(&rs).unwrap();
            assert_eq!(d.locktime, lt);
        }
        assert_eq!(encode_cscriptnum_push(1).unwrap(), vec![0x51]);
        assert_eq!(encode_cscriptnum_push(16).unwrap(), vec![0x60]);
        assert_eq!(encode_cscriptnum_push(17).unwrap(), vec![0x01, 0x11]);
        assert_eq!(encode_cscriptnum_push(127).unwrap(), vec![0x01, 0x7f]);
        assert_eq!(encode_cscriptnum_push(128).unwrap(), vec![0x02, 0x80, 0x00]);

        // Timestamp locktime and 0 refused
        assert!(build_redeem_script(&h, &alice, &bob, 0).is_err());
        assert!(build_redeem_script(&h, &alice, &bob, 500_000_000).is_err());
        // Identical pubkeys refused
        assert!(build_redeem_script(&h, &alice, &alice, 100).is_err());

        // Legacy 113-byte script (no OP_SIZE 32 OP_EQUALVERIFY) explicitly refused
        let mut legacy = vec![OP_IF, OP_SHA256, 0x20];
        legacy.extend_from_slice(&h);
        legacy.extend_from_slice(&[OP_EQUALVERIFY, 0x21]);
        legacy.extend_from_slice(&alice);
        legacy.extend_from_slice(&[OP_ELSE, 0x03, 0xa0, 0x25, 0x26, OP_CHECKLOCKTIMEVERIFY, OP_DROP, 0x21]);
        legacy.extend_from_slice(&bob);
        legacy.extend_from_slice(&[OP_ENDIF, OP_CHECKSIG]);
        assert_eq!(legacy.len(), 113);
        let err = decode_redeem_script(&legacy).unwrap_err().to_string();
        assert!(err.contains("legacy layout"), "{err}");

        // Trailing byte refused
        let mut trailing = build_redeem_script(&h, &alice, &bob, 100).unwrap();
        trailing.push(0x61); // OP_NOP
        assert!(decode_redeem_script(&trailing).is_err());

        // Non-minimal locktime push (01 05 instead of OP_5) refused
        let mut non_min = build_redeem_script(&h, &alice, &bob, 100).unwrap();
        non_min[76] = 0x05;
        assert!(decode_redeem_script(&non_min).is_err());
    }

    #[test]
    fn sealed_btc_key_file_and_domain_isolation() {
        // LOW-3: verify scalar multiplication against known secp256k1 vectors 1*G, 2*G, 3*G!
        let mut s1 = [0u8; 32];
        s1[31] = 1;
        assert_eq!(pubkey_hex(&derive_compressed_pubkey(&s1).unwrap()), PUB_G);
        let mut s2 = [0u8; 32];
        s2[31] = 2;
        assert_eq!(pubkey_hex(&derive_compressed_pubkey(&s2).unwrap()), PUB_2G);
        let mut s3 = [0u8; 32];
        s3[31] = 3;
        assert_eq!(
            pubkey_hex(&derive_compressed_pubkey(&s3).unwrap()),
            "02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9"
        );

        let sk = parse_privkey_hex(&"11".repeat(32)).unwrap();
        let pk = derive_compressed_pubkey(sk.bytes()).unwrap();
        // Mismatched (sk, PUB_G) MUST be rejected!
        assert!(BtcKey::new(parse_privkey_hex(&"11".repeat(32)).unwrap(), parse_pubkey(PUB_G).unwrap()).is_err());

        let key = BtcKey::new(sk, pk).unwrap();
        assert!(format!("{key:?}").contains("redacted"));
        assert!(!format!("{key:?}").contains("1111"));

        let pass = Passphrase::new("test-passphrase-12345");
        let kdf = KdfParams::fast_for_tests();
        let kf = BtcKeyFile::create(&key, &pass, &kdf).unwrap();
        let opened = kf.open(&pass).unwrap();
        assert_eq!(opened.pubkey(), pk);
        assert_eq!(opened.secret().bytes(), &[0x11u8; 32]);

        // Wrong passphrase fails
        assert!(kf.open(&Passphrase::new("wrong-passphrase-12345")).is_err());

        // Cross-domain AAD isolation: swap-sealed blob cannot open as key file or eth key
        let digest = sha256(b"btc-swap-public");
        let swap_blob = seal_btc_key_for_swap(&key, &pass, &kdf, digest).unwrap();
        let opened_swap = open_btc_key_for_swap(&swap_blob, &pk, &pass, digest).unwrap();
        assert_eq!(opened_swap.secret().bytes(), &[0x11u8; 32]);

        // Wrong pubkey context fails AAD
        let pk2 = parse_pubkey(PUB_2G).unwrap();
        assert!(open_btc_key_for_swap(&swap_blob, &pk2, &pass, digest).is_err());
        // Opening under AAD_LABEL_BTC_KEY_FILE fails
        assert!(swap_blob
            .open_labeled(&pass, digest, AAD_LABEL_BTC_KEY_FILE, &pk)
            .is_err());
    }

    #[test]
    fn decode_segwit_address_validates_bech32_and_bech32m_strictly() {
        let p2wpkh_sig = encode_p2wpkh_address(&[0x42; 20], BtcNetwork::Signet);
        assert_eq!(
            decode_segwit_address(&p2wpkh_sig).unwrap(),
            (BtcNetwork::Signet, 0, vec![0x42; 20])
        );
        let p2wsh_main = encode_p2wsh_address(&[0x33; 32], BtcNetwork::Mainnet);
        assert_eq!(
            decode_segwit_address(&p2wsh_main).unwrap(),
            (BtcNetwork::Mainnet, 0, vec![0x33; 32])
        );
        // BIP-350 official mainnet P2TR test vector
        let p2tr = "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0";
        let (net, ver, prog) = decode_segwit_address(p2tr).unwrap();
        assert_eq!(net, BtcNetwork::Mainnet);
        assert_eq!(ver, 1);
        assert_eq!(prog.len(), 32);

        // Reject mixed case, whitespace, legacy, bad checksum
        assert!(decode_segwit_address(&format!(" {p2wpkh_sig}")).is_err());
        assert!(decode_segwit_address("Tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx").is_err());
        assert!(decode_segwit_address("1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa").is_err());
        let mut tampered = p2wpkh_sig;
        let last = tampered.pop().unwrap();
        tampered.push(if last == 'q' { 'p' } else { 'q' });
        assert!(decode_segwit_address(&tampered).is_err());
    }
}
