//! `sol-htlc-program`: Zero-dependency `#![no_std]` Solana sBPF entrypoint wrapping
//! [`sol_htlc::process_instruction`] via [`SbpfRuntime`].

#![no_std]
#![deny(unsafe_op_in_unsafe_fn)]

// On non-Solana host targets, `cdylib` + `cargo test` link against host `std` for unwind/panic
// runtime support; all Solana sBPF targets (`target_os = "solana"`) remain strictly `#![no_std]`.
#[cfg(not(target_os = "solana"))]
extern crate std;

pub mod abiv1;
pub mod cpi;
pub mod runtime;
pub mod syscalls;

use sol_htlc::{process_instruction, HtlcError};

pub use abiv1::{parse_input, parse_input_slice, ParsedAccount, ParsedInput};
pub use cpi::{
    compute_rent_minimum_balance, encode_event, encode_spl_close_account,
    encode_spl_initialize_account3, encode_spl_transfer, encode_system_allocate,
    encode_system_assign, encode_system_create_account, encode_system_transfer,
    parse_clock_unix_timestamp, RawClock, RawRent, SolAccountInfo, SolAccountMeta, SolBytes,
    SolInstruction, SolSignerSeed, SolSignerSeeds, EVENT_MAGIC, MAX_EVENT_BYTES,
};
pub use runtime::SbpfRuntime;
pub use syscalls::{murmur3_32, RealSyscalls, SyscallBackend};

/// Execute `sol_htlc::process_instruction` directly against a raw Solana ABI v1 input pointer,
/// returning `0` on success or `HtlcError::code() as u64` (`0x6001..`) on failure.
///
/// # Safety
/// `input` must point to a valid, 8-byte aligned Solana ABI v1 entrypoint input buffer.
#[inline(always)]
pub unsafe fn process_abiv1_entrypoint(input: *mut u8, backend: impl SyscallBackend) -> u64 {
    // SAFETY: upheld by Solana runtime (or caller contract).
    let parsed = match unsafe { abiv1::parse_input(input) } {
        Ok(p) => p,
        Err(err) => return err.code() as u64,
    };
    let mut rt = SbpfRuntime::from_parsed(&parsed, backend);
    match process_instruction(&mut rt, parsed.ix_data) {
        Ok(()) => 0,
        Err(err) => err.code() as u64,
    }
}

/// Bounds-checked entrypoint helper for host tests operating on an 8-byte aligned slice.
pub fn process_abiv1_slice(
    buf: &mut [u8],
    backend: impl SyscallBackend,
) -> Result<(), HtlcError> {
    let parsed = abiv1::parse_input_slice(buf)?;
    let mut rt = SbpfRuntime::from_parsed(&parsed, backend);
    process_instruction(&mut rt, parsed.ix_data)
}

/// Solana sBPF raw program entrypoint (`ABIv1`).
///
/// # Safety
/// Must only be invoked by the Solana sBPF runtime with a valid ABI v1 input buffer in `r1`.
#[cfg(all(target_os = "solana", not(test)))]
#[no_mangle]
pub unsafe extern "C" fn entrypoint(input: *mut u8) -> u64 {
    // SAFETY: Solana runtime guarantees `input` points to a valid ABI v1 serialized input region.
    unsafe { process_abiv1_entrypoint(input, RealSyscalls) }
}

#[cfg(all(target_os = "solana", not(test)))]
#[panic_handler]
fn panic(_info: &core::panic::PanicInfo<'_>) -> ! {
    syscalls::sol_abort()
}
