//! The guest computation, factored out of the zkVM entrypoint so that it can be
//! unit-tested natively and `cargo check`ed without any zkVM toolchain.
//!
//! Private input : variant (u8, 0 = raw, 1 = stock wallet), m (32 bytes)
//! Public output : variant || H || A   (65 bytes), H = sha256(m),
//!                 A = Addr(m) if variant = 0, A = Addr(Derive(m, 0)) if variant = 1.
#![no_std]
#![forbid(unsafe_code)]

pub use equiv_portable::{PUBLIC_LEN, VARIANT_RAW, VARIANT_STOCK};

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    UnknownVariant(u8),
}

/// Compute the public values for secret `m` using a caller-supplied SHA-256 implementation
/// (e.g., RISC Zero's hardware-accelerated `risc0_zkvm::sha::Impl::hash_bytes` precompile inside
/// the zkVM guest, or `equiv_portable::sha256::sha256` on native/host targets).
///
/// Validates `variant` before invoking `sha256_fn`.
pub fn run_with_sha256<F>(variant: u8, m: &[u8; 32], sha256_fn: F) -> Result<[u8; PUBLIC_LEN], Error>
where
    F: FnOnce(&[u8; 32]) -> [u8; 32],
{
    let a = equiv_portable::addr_for_variant(variant, m).ok_or(Error::UnknownVariant(variant))?;
    let h = sha256_fn(m);
    Ok(equiv_portable::encode_public(variant, &h, &a))
}

/// Compute the public values for secret `m` using the dependency-free portable SHA-256.
/// Delegates to [`run_with_sha256`] so there is a single source of truth for journal encoding.
pub fn run(variant: u8, m: &[u8; 32]) -> Result<[u8; PUBLIC_LEN], Error> {
    run_with_sha256(variant, m, |msg| equiv_portable::sha256::sha256(msg))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn known_m() -> [u8; 32] {
        let mut m = [0u8; 32];
        for (i, b) in m.iter_mut().enumerate() {
            *b = i as u8;
        }
        m
    }

    #[test]
    fn raw_public_values() {
        let p = run(VARIANT_RAW, &known_m()).unwrap();
        assert_eq!(p.len(), PUBLIC_LEN);
        assert_eq!(p[0], 0);
        // Full 32-byte SHA-256 and Addr(m) for known vector m = 00 01 .. 1f.
        let expected_h: [u8; 32] = [
            0x63, 0x0d, 0xcd, 0x29, 0x66, 0xc4, 0x33, 0x66, 0x91, 0x12, 0x54, 0x48, 0xbb, 0xb2,
            0x5b, 0x4f, 0xf4, 0x12, 0xa4, 0x9c, 0x73, 0x2d, 0xb2, 0xc8, 0xab, 0xc1, 0xb8, 0x58,
            0x1b, 0xd7, 0x10, 0xdd,
        ];
        let expected_a: [u8; 32] = [
            0xf8, 0x18, 0x3d, 0xb2, 0x04, 0xff, 0xb7, 0x65, 0xc7, 0x01, 0x5d, 0x85, 0x1c, 0x17,
            0x54, 0xe4, 0x97, 0x4c, 0x67, 0x5b, 0x97, 0x5c, 0x67, 0x38, 0xd9, 0xf6, 0xd1, 0x38,
            0xeb, 0x72, 0x12, 0xcf,
        ];
        assert_eq!(&p[1..33], &expected_h);
        assert_eq!(&p[33..65], &expected_a);
    }

    #[test]
    fn stock_public_values() {
        let p = run(VARIANT_STOCK, &known_m()).unwrap();
        assert_eq!(p.len(), PUBLIC_LEN);
        assert_eq!(p[0], 1);
        assert_eq!(&p[1..5], &[0x63, 0x0d, 0xcd, 0x29]);
        assert_eq!(&p[33..37], &[0x55, 0x01, 0xd2, 0x31]); // bytes of o125qayv...
        assert_eq!(&p[63..65], &[0x8c, 0x93]);
        // Must share identical H with RAW for the same secret, while producing a distinct address A.
        let p_raw = run(VARIANT_RAW, &known_m()).unwrap();
        assert_eq!(&p[1..33], &p_raw[1..33]);
        assert_ne!(&p[33..65], &p_raw[33..65]);
    }

    #[test]
    fn bad_variant_rejected() {
        // Exhaustively reject every variant byte outside {0, 1}.
        let m = known_m();
        for v in 2u8..=u8::MAX {
            assert_eq!(run(v, &m), Err(Error::UnknownVariant(v)));
        }
    }

    #[test]
    fn edge_case_secrets_and_single_bit_sensitivity() {
        for m in [[0u8; 32], [0xffu8; 32], known_m()] {
            let raw = run(VARIANT_RAW, &m).unwrap();
            let stock = run(VARIANT_STOCK, &m).unwrap();
            assert_eq!(raw[0], VARIANT_RAW);
            assert_eq!(stock[0], VARIANT_STOCK);
            // Deterministic.
            assert_eq!(run(VARIANT_RAW, &m).unwrap(), raw);
            assert_eq!(run(VARIANT_STOCK, &m).unwrap(), stock);
            // Same SHA-256 hashlock H across variants; distinct Parano1d addresses.
            assert_eq!(&raw[1..33], &stock[1..33]);
            assert_ne!(&raw[33..65], &stock[33..65]);
            // Flipping bit 0 or bit 255 of secret m must change both H and A.
            for (byte_idx, mask) in [(0usize, 0x01u8), (15, 0x80), (31, 0x80)] {
                let mut m_flip = m;
                m_flip[byte_idx] ^= mask;
                let raw_flip = run(VARIANT_RAW, &m_flip).unwrap();
                let stock_flip = run(VARIANT_STOCK, &m_flip).unwrap();
                assert_ne!(&raw_flip[1..33], &raw[1..33]);
                assert_ne!(&raw_flip[33..65], &raw[33..65]);
                assert_ne!(&stock_flip[33..65], &stock[33..65]);
            }
        }
    }

    #[test]
    fn run_with_sha256_invokes_custom_hasher_and_skips_on_bad_variant() {
        let m = known_m();
        // Parity with `run` when supplied portable SHA-256.
        for variant in [VARIANT_RAW, VARIANT_STOCK] {
            let via_hook = run_with_sha256(variant, &m, |msg| equiv_portable::sha256::sha256(msg)).unwrap();
            assert_eq!(via_hook, run(variant, &m).unwrap());
        }

        // Custom hasher output is placed verbatim at bytes 1..33 while variant & A match `run`.
        let sentinel = [0xA5u8; 32];
        let mut called = false;
        let out = run_with_sha256(VARIANT_RAW, &m, |msg| {
            assert_eq!(msg, &m);
            called = true;
            sentinel
        })
        .unwrap();
        assert!(called);
        assert_eq!(out[0], VARIANT_RAW);
        assert_eq!(&out[1..33], &sentinel);
        assert_eq!(&out[33..65], &run(VARIANT_RAW, &m).unwrap()[33..65]);

        // Invalid variant fails BEFORE invoking the hasher callback.
        let mut invoked = false;
        let err = run_with_sha256(2, &m, |_| {
            invoked = true;
            sentinel
        });
        assert_eq!(err, Err(Error::UnknownVariant(2)));
        assert!(!invoked);
    }
}
