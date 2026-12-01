//! RISC Zero guest: proves  exists m: sha256(m) = H  and  A = Addr(m) | Addr(Derive(m, 0)).
//! `m` never leaves the guest; only `variant || H || A` is committed to the journal.
//!
//! A std guest (plain `fn main`, no `no_main`/`entry!`), so it also type-checks as a normal
//! crate on the host: `cargo check` in this directory.
#![forbid(unsafe_code)]

use risc0_zkvm::guest::env;
use risc0_zkvm::sha::{Impl as ShaImpl, Sha256 as _};

fn main() {
    let variant: u8 = env::read();
    let m: [u8; 32] = env::read();
    // Uses RISC Zero's hardware-accelerated SHA-256 precompile (`sys_sha_buffer`) on the zkVM
    // target and native CPU SHA-256 during host `cargo check`.
    let public = equiv_guest_core::run_with_sha256(variant, &m, |msg| {
        <[u8; 32]>::from(*ShaImpl::hash_bytes(msg))
    })
    .expect("unknown variant");
    // raw bytes, no framing: journal == variant(1) || H(32) || A(32)
    env::commit_slice(&public);
}
