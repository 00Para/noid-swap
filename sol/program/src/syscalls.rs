//! Solana sBPF syscalls supporting both static syscalls (`--arch v3`, SIMD-0178 / SIMD-0500)
//! and dynamic symbol relocations (`--arch v0`..`v2`), plus a zero-overhead `SyscallBackend` trait
//! enabling full end-to-end host unit testing of `SbpfRuntime`.

use sol_htlc::Pubkey;

use crate::cpi::{RawClock, RawRent, SolAccountInfo, SolBytes, SolInstruction, SolSignerSeeds};

/// Standard Murmur3 32-bit hash (seed `0`) used by Solana sBPF to identify syscalls.
pub const fn murmur3_32(data: &[u8]) -> u64 {
    const C1: u32 = 0xcc9e_2d51;
    const C2: u32 = 0x1b87_3593;

    let mut h: u32 = 0;
    let n = data.len() / 4;
    let mut i = 0;
    while i < n {
        let j = i * 4;
        let mut k = u32::from_le_bytes([data[j], data[j + 1], data[j + 2], data[j + 3]]);
        k = k.wrapping_mul(C1).rotate_left(15).wrapping_mul(C2);
        h ^= k;
        h = h.rotate_left(13).wrapping_mul(5).wrapping_add(0xe654_6b64);
        i += 1;
    }

    let tail_start = n * 4;
    let rem = data.len() - tail_start;
    if rem > 0 {
        let mut k: u32 = 0;
        let mut t = 0;
        while t < rem {
            k |= (data[tail_start + t] as u32) << (8 * t);
            t += 1;
        }
        k = k.wrapping_mul(C1).rotate_left(15).wrapping_mul(C2);
        h ^= k;
    }

    h ^= data.len() as u32;
    h ^= h >> 16;
    h = h.wrapping_mul(0x85eb_ca6b);
    h ^= h >> 13;
    h = h.wrapping_mul(0xc2b2_ae35);
    h ^= h >> 16;
    h as u64
}

// Compile-time cross-check against `compiler-builtins/src/mem/mod.rs` hardcoded syscall hashes.
const _: () = {
    assert!(murmur3_32(b"sol_memcpy_") == 1904002211);
    assert!(murmur3_32(b"sol_memmove_") == 1128493560);
    assert!(murmur3_32(b"sol_memcmp_") == 1608310321);
    assert!(murmur3_32(b"sol_memset_") == 930151202);
};

/// Abstract syscall interface allowing `RealSyscalls` (zero-sized on sBPF) and host test mocks.
pub trait SyscallBackend {
    #[cfg(feature = "cu-check-syscall")]
    fn remaining_compute_units(&self) -> u64;
    fn get_clock_sysvar(&self, clock: &mut RawClock) -> u64;
    fn get_rent_sysvar(&self, rent: &mut RawRent) -> u64;
    fn sha256(&self, slices: &[SolBytes], out: &mut [u8; 32]) -> u64;
    fn try_find_program_address(
        &self,
        seeds: &[SolBytes],
        program_id: &Pubkey,
        out_pda: &mut Pubkey,
        out_bump: &mut u8,
    ) -> u64;
    fn create_program_address(
        &self,
        seeds: &[SolBytes],
        program_id: &Pubkey,
        out_pda: &mut Pubkey,
    ) -> u64;
    fn invoke_signed_c(
        &self,
        ix: &SolInstruction,
        account_infos: &[SolAccountInfo],
        signers_seeds: &[SolSignerSeeds],
    ) -> u64;
    fn log_data(&self, slice: &SolBytes);
}

#[cfg(target_os = "solana")]
mod sbpf {
    #[cfg(target_feature = "static-syscalls")]
    use super::murmur3_32;

    macro_rules! define_syscall {
        (fn $name:ident($($arg:ident: $ty:ty),* $(,)?) $(-> $ret:ty)?) => {
            #[cfg(target_feature = "static-syscalls")]
            #[inline(always)]
            pub unsafe fn $name($($arg: $ty),*) $(-> $ret)? {
                const SYSCALL_ID: u64 = murmur3_32(stringify!($name).as_bytes());
                // SAFETY: sBPF `static-syscalls` resolves the immediate Murmur3-32 syscall ID directly.
                let func: unsafe extern "C" fn($($ty),*) $(-> $ret)? =
                    unsafe { core::mem::transmute(SYSCALL_ID) };
                // SAFETY: caller upholds exact C ABI pointer/length contracts for the syscall.
                unsafe { func($($arg),*) }
            }

            #[cfg(not(target_feature = "static-syscalls"))]
            #[inline(always)]
            pub unsafe fn $name($($arg: $ty),*) $(-> $ret)? {
                extern "C" {
                    fn $name($($arg: $ty),*) $(-> $ret)?;
                }
                // SAFETY: dynamic ELF symbol resolved by Solana rBPF loader; caller upholds arguments.
                unsafe { $name($($arg),*) }
            }
        };
    }

    define_syscall!(fn abort() -> !);
    #[cfg(feature = "cu-check-syscall")]
    define_syscall!(fn sol_remaining_compute_units() -> u64);
    define_syscall!(fn sol_get_clock_sysvar(addr: *mut u8) -> u64);
    define_syscall!(fn sol_get_rent_sysvar(addr: *mut u8) -> u64);
    define_syscall!(fn sol_sha256(vals: *const u8, val_len: u64, result: *mut u8) -> u64);
    define_syscall!(fn sol_try_find_program_address(
        seeds_addr: *const u8,
        seeds_len: u64,
        program_id_addr: *const u8,
        address_bytes_addr: *mut u8,
        bump_seed_addr: *mut u8,
    ) -> u64);
    define_syscall!(fn sol_create_program_address(
        seeds_addr: *const u8,
        seeds_len: u64,
        program_id_addr: *const u8,
        address_bytes_addr: *mut u8,
    ) -> u64);
    define_syscall!(fn sol_invoke_signed_c(
        instruction_addr: *const u8,
        account_infos_addr: *const u8,
        account_infos_len: u64,
        signers_seeds_addr: *const u8,
        signers_seeds_len: u64,
    ) -> u64);
    define_syscall!(fn sol_log_data(data: *const u8, data_len: u64));
}

/// Abort execution cleanly on sBPF panic without embedding `.rodata` format strings.
#[cfg(target_os = "solana")]
#[inline(always)]
pub fn sol_abort() -> ! {
    // SAFETY: `abort` is a standard zero-argument Solana sBPF terminating syscall.
    unsafe { sbpf::abort() }
}

/// Zero-sized production syscall backend bound directly to Solana sBPF syscalls.
#[derive(Clone, Copy, Default)]
pub struct RealSyscalls;

#[cfg(target_os = "solana")]
impl SyscallBackend for RealSyscalls {
    #[cfg(feature = "cu-check-syscall")]
    #[inline]
    fn remaining_compute_units(&self) -> u64 {
        // SAFETY: zero-argument read-only runtime query.
        unsafe { sbpf::sol_remaining_compute_units() }
    }

    #[inline]
    fn get_clock_sysvar(&self, clock: &mut RawClock) -> u64 {
        // SAFETY: `clock` is a valid, 8-byte aligned 40-byte stack `RawClock` buffer.
        unsafe { sbpf::sol_get_clock_sysvar((clock as *mut RawClock).cast::<u8>()) }
    }

    #[inline]
    fn get_rent_sysvar(&self, rent: &mut RawRent) -> u64 {
        // SAFETY: `rent` is a valid, 8-byte aligned 24-byte stack `RawRent` buffer.
        unsafe { sbpf::sol_get_rent_sysvar((rent as *mut RawRent).cast::<u8>()) }
    }

    #[inline]
    fn sha256(&self, slices: &[SolBytes], out: &mut [u8; 32]) -> u64 {
        // SAFETY: `slices` is a valid `SolBytes` array and `out` is a writable 32-byte array.
        unsafe {
            sbpf::sol_sha256(
                slices.as_ptr().cast::<u8>(),
                slices.len() as u64,
                out.as_mut_ptr(),
            )
        }
    }

    #[inline]
    fn try_find_program_address(
        &self,
        seeds: &[SolBytes],
        program_id: &Pubkey,
        out_pda: &mut Pubkey,
        out_bump: &mut u8,
    ) -> u64 {
        let seeds_ptr = if seeds.is_empty() {
            crate::cpi::EMPTY_SLICE_ANCHOR.0.as_ptr()
        } else {
            seeds.as_ptr().cast::<u8>()
        };
        // SAFETY: `seeds_ptr` is valid VM memory, `program_id` is 32 readable bytes,
        // `out_pda` is 32 writable bytes, and `out_bump` is 1 writable byte.
        unsafe {
            sbpf::sol_try_find_program_address(
                seeds_ptr,
                seeds.len() as u64,
                program_id.as_ptr(),
                out_pda.as_mut_ptr(),
                out_bump as *mut u8,
            )
        }
    }

    #[inline]
    fn create_program_address(
        &self,
        seeds: &[SolBytes],
        program_id: &Pubkey,
        out_pda: &mut Pubkey,
    ) -> u64 {
        let seeds_ptr = if seeds.is_empty() {
            crate::cpi::EMPTY_SLICE_ANCHOR.0.as_ptr()
        } else {
            seeds.as_ptr().cast::<u8>()
        };
        // SAFETY: `seeds_ptr` is valid VM memory, `program_id` is 32 readable bytes,
        // and `out_pda` is 32 writable bytes.
        unsafe {
            sbpf::sol_create_program_address(
                seeds_ptr,
                seeds.len() as u64,
                program_id.as_ptr(),
                out_pda.as_mut_ptr(),
            )
        }
    }

    #[inline]
    fn invoke_signed_c(
        &self,
        ix: &SolInstruction,
        account_infos: &[SolAccountInfo],
        signers_seeds: &[SolSignerSeeds],
    ) -> u64 {
        let empty_anchor = crate::cpi::empty_signer_seeds();
        let seeds_ptr = if signers_seeds.is_empty() {
            (&empty_anchor as *const SolSignerSeeds).cast::<u8>()
        } else {
            signers_seeds.as_ptr().cast::<u8>()
        };
        // SAFETY: `ix`, `account_infos`, and `seeds_ptr` all point to live initialized C ABI
        // structures referencing valid ABI v1 account fields for the current invocation.
        unsafe {
            sbpf::sol_invoke_signed_c(
                (ix as *const SolInstruction).cast::<u8>(),
                account_infos.as_ptr().cast::<u8>(),
                account_infos.len() as u64,
                seeds_ptr,
                signers_seeds.len() as u64,
            )
        }
    }

    #[inline]
    fn log_data(&self, slice: &SolBytes) {
        // SAFETY: `slice` points to a 1-element `SolBytes` slice descriptor with valid data buffer.
        unsafe { sbpf::sol_log_data((slice as *const SolBytes).cast::<u8>(), 1) }
    }
}

#[cfg(not(target_os = "solana"))]
impl SyscallBackend for RealSyscalls {
    #[cfg(feature = "cu-check-syscall")]
    fn remaining_compute_units(&self) -> u64 {
        0
    }
    fn get_clock_sysvar(&self, _clock: &mut RawClock) -> u64 {
        1
    }
    fn get_rent_sysvar(&self, _rent: &mut RawRent) -> u64 {
        1
    }
    fn sha256(&self, _slices: &[SolBytes], _out: &mut [u8; 32]) -> u64 {
        1
    }
    fn try_find_program_address(
        &self,
        _seeds: &[SolBytes],
        _program_id: &Pubkey,
        _out_pda: &mut Pubkey,
        _out_bump: &mut u8,
    ) -> u64 {
        1
    }
    fn create_program_address(
        &self,
        _seeds: &[SolBytes],
        _program_id: &Pubkey,
        _out_pda: &mut Pubkey,
    ) -> u64 {
        1
    }
    fn invoke_signed_c(
        &self,
        _ix: &SolInstruction,
        _account_infos: &[SolAccountInfo],
        _signers_seeds: &[SolSignerSeeds],
    ) -> u64 {
        1
    }
    fn log_data(&self, _slice: &SolBytes) {}
}
