// Compiles methods/guest for the RISC-V zkVM with the RISC Zero toolchain (`rzup install`)
// and embeds EQUIV_GUEST_ELF / EQUIV_GUEST_ID.
//
//   default                 : local toolchain build (fast; ImageID depends on your toolchain)
//   EQUIV_REPRODUCIBLE=1    : build inside RISC Zero's pinned docker image, with equiv/ as the
//                             docker root (the guest path-depends on ../../core and ../../../portable).
//                             Bob should use this and compare the ImageID with other independent builders.
//   EQUIV_PREBUILT_GUEST_ELF=FILE
//                           : embed an already built guest instead of building one (no Docker, no rzup, no guest
//                             toolchain). FILE is the combined user+kernel binary that a reproducible build writes
//                             (`equiv-guest.bin`, the exact bytes EQUIV_GUEST_ELF holds). FAIL CLOSED: the build
//                             recomputes the ImageID of FILE and panics unless it is EXACTLY the pinned one below
//                             (a wrong, empty, unreadable or tampered file never produces a binary). Used by CI to build
//                             the release `equiv-prove` on Windows and macOS from the one guest the Linux job built
//                             reproducibly. Combining it with EQUIV_REPRODUCIBLE or RISC0_SKIP_BUILD panics.
//   RISC0_SKIP_BUILD=1      : skip the guest build (host-side `cargo check` without any toolchain;
//                             the embedded ELF is then a stub).
use std::collections::HashMap;
use std::path::PathBuf;

use risc0_build::{embed_methods, embed_methods_with_options, DockerOptionsBuilder, GuestOptionsBuilder};

// risc0-zkvm-platform's deprecated `sys_alloc_words` references `extern "C" fn sys_alloc_aligned`
// even on host builds without `export-syscalls`; MSVC's linker requires the symbol to resolve.
#[cfg(target_env = "msvc")]
#[no_mangle]
pub extern "C" fn sys_alloc_aligned(_bytes: usize, _align: usize) -> *mut u8 {
    unreachable!("sys_alloc_aligned called outside of target_os = zkvm")
}

/// The canonical reproducible-Docker ImageID (= `swap-cli/src/params.rs::EQUIV_IMAGE_ID`), as the 32 bytes that
/// `equiv-prove image-id` prints (the eight `u32` words, little-endian).
const PINNED_IMAGE_ID_HEX: &str = "3db04660b47ca7edb887ad08561640db73aa936ab527d2ba5fd967bac1233027";

fn is_on(name: &str) -> bool {
    matches!(std::env::var(name).as_deref(), Ok("1" | "true" | "TRUE"))
}

fn hex_lower(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Embed the prebuilt guest binary at `file`, after proving it has the pinned ImageID. Panics (fails the build) otherwise.
fn embed_prebuilt(file: &str) {
    let path = PathBuf::from(file);
    println!("cargo:rerun-if-changed={}", path.display());
    let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("EQUIV_PREBUILT_GUEST_ELF: cannot read {}: {e}", path.display()));
    if bytes.is_empty() {
        panic!("EQUIV_PREBUILT_GUEST_ELF: {} is empty", path.display());
    }
    let digest = risc0_binfmt::compute_image_id(&bytes)
        .unwrap_or_else(|e| panic!("EQUIV_PREBUILT_GUEST_ELF: {} is not a RISC Zero program binary: {e}", path.display()));
    let mut id_bytes = Vec::with_capacity(32);
    for w in digest.as_words() {
        id_bytes.extend_from_slice(&w.to_le_bytes());
    }
    let got = hex_lower(&id_bytes);
    if got != PINNED_IMAGE_ID_HEX {
        panic!("EQUIV_PREBUILT_GUEST_ELF: ImageID {got} is not the pinned {PINNED_IMAGE_ID_HEX}: refusing to embed this guest");
    }

    // Embed a copy inside OUT_DIR (written from the very bytes that were just checked), never the caller's path.
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    let copy = out_dir.join("equiv-guest.bin");
    std::fs::write(&copy, &bytes).unwrap_or_else(|e| panic!("cannot write {}: {e}", copy.display()));
    let copy_str = copy.to_str().expect("OUT_DIR is not valid UTF-8");
    if copy_str.contains('#') {
        panic!("method path cannot include #: {copy_str}");
    }
    let methods = format!(
        "pub const EQUIV_GUEST_ELF: &[u8] = include_bytes!({copy_str:?});\npub const EQUIV_GUEST_PATH: &str = {copy_str:?};\npub const EQUIV_GUEST_ID: [u32; 8] = {:?};\n",
        digest.as_words()
    );
    std::fs::write(out_dir.join("methods.rs"), methods).expect("write methods.rs");
    // The ImageID is proven equal to the canonical reproducible one, so tests that assert the pinned ImageID run.
    println!("cargo:rustc-env=EQUIV_REPRODUCIBLE_BUILD=1");
}

fn main() {
    println!("cargo:rerun-if-env-changed=EQUIV_REPRODUCIBLE");
    println!("cargo:rerun-if-env-changed=EQUIV_PREBUILT_GUEST_ELF");
    println!("cargo:rerun-if-env-changed=RISC0_SKIP_BUILD");
    let reproducible = is_on("EQUIV_REPRODUCIBLE");

    // Set (even to the empty string) means the caller asked for a prebuilt guest: an empty value is an error, not "unset".
    if let Some(prebuilt) = std::env::var_os("EQUIV_PREBUILT_GUEST_ELF") {
        if reproducible {
            panic!("EQUIV_PREBUILT_GUEST_ELF and EQUIV_REPRODUCIBLE are both set: choose one guest source");
        }
        if std::env::var_os("RISC0_SKIP_BUILD").is_some() {
            panic!("EQUIV_PREBUILT_GUEST_ELF and RISC0_SKIP_BUILD are both set: a stub guest cannot be a prebuilt one");
        }
        let file = prebuilt.into_string().unwrap_or_else(|_| panic!("EQUIV_PREBUILT_GUEST_ELF is not valid UTF-8"));
        if file.trim().is_empty() {
            panic!("EQUIV_PREBUILT_GUEST_ELF is set but empty");
        }
        embed_prebuilt(&file);
        return;
    }

    println!("cargo:rustc-env=EQUIV_REPRODUCIBLE_BUILD={}", if reproducible { "1" } else { "0" });
    if reproducible {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let docker = DockerOptionsBuilder::default().root_dir(root).build().unwrap();
        let guest = GuestOptionsBuilder::default().use_docker(docker).build().unwrap();
        embed_methods_with_options(HashMap::from([("equiv-guest", guest)]));
    } else {
        embed_methods();
    }
}
