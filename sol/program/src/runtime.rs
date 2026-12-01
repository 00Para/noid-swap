//! `SolanaRuntime` implementation (`SbpfRuntime`) backed by Solana sBPF syscalls and
//! live ABI v1 account pointers.

use core::ptr;

use sol_htlc::{
    sha256_slices, AccountMetaView, ClusterPolicy, HtlcError, HtlcEvent, Pubkey, SolanaRuntime,
    MAX_PDA_SEEDS, MAX_PDA_SEED_LEN, SPL_TOKEN_2022_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID,
    SYSTEM_PROGRAM_ID,
};

use crate::abiv1::{ParsedAccount, ParsedInput, MAX_ACCOUNTS, MAX_PERMITTED_DATA_INCREASE};
use crate::cpi::{
    compute_rent_minimum_balance, encode_event, encode_spl_close_account,
    encode_spl_initialize_account3, encode_spl_transfer, encode_system_allocate,
    encode_system_assign, encode_system_create_account, encode_system_transfer, RawClock, RawRent,
    SolAccountInfo, SolAccountMeta, SolBytes, SolInstruction, SolSignerSeed, SolSignerSeeds,
    MAX_EVENT_BYTES,
};
use crate::syscalls::{RealSyscalls, SyscallBackend};

const MAX_SHA_SLICES: usize = 16;

/// Zero-heap `SolanaRuntime` adapter operating directly on parsed Solana ABI v1 account pointers.
pub struct SbpfRuntime<B: SyscallBackend = RealSyscalls> {
    accounts: [ParsedAccount; MAX_ACCOUNTS],
    num_accounts: usize,
    program_id: Pubkey,
    backend: B,
}

impl<B: SyscallBackend> SbpfRuntime<B> {
    /// Construct an `SbpfRuntime` from a deserialized ABI v1 buffer and syscall backend.
    #[inline]
    pub fn from_parsed(parsed: &ParsedInput<'_>, backend: B) -> Self {
        Self {
            accounts: parsed.accounts,
            num_accounts: parsed.num_accounts,
            program_id: parsed.program_id,
            backend,
        }
    }

    #[inline]
    fn account_ref(&self, idx: usize) -> Result<&ParsedAccount, HtlcError> {
        if idx >= self.num_accounts {
            return Err(HtlcError::InvalidAccountCount);
        }
        Ok(&self.accounts[idx])
    }

    #[inline(never)]
    fn invoke_cpi(
        &self,
        program_id: *const Pubkey,
        accounts: &[SolAccountMeta],
        data: &[u8],
        account_infos: &[SolAccountInfo],
        signer_seeds: Option<&[&[u8]]>,
    ) -> Result<(), HtlcError> {
        let mut seed_descs = [SolBytes::from_slice(&[]); MAX_PDA_SEEDS];
        let mut signer_list = [SolSignerSeeds {
            addr: ptr::null(),
            len: 0,
        }; 1];
        let signers_slice: &[SolSignerSeeds] = match signer_seeds {
            None => &[],
            Some(seeds) => {
                let count = build_seed_descriptors(seeds, MAX_PDA_SEEDS, &mut seed_descs)?;
                signer_list[0] = SolSignerSeeds {
                    addr: seed_descs.as_ptr() as *const SolSignerSeed,
                    len: count as u64,
                };
                &signer_list
            }
        };

        let ix = SolInstruction {
            program_id,
            accounts: accounts.as_ptr(),
            account_len: accounts.len() as u64,
            data: if data.is_empty() {
                crate::cpi::EMPTY_SLICE_ANCHOR.0.as_ptr()
            } else {
                data.as_ptr()
            },
            data_len: data.len() as u64,
        };

        let status = self
            .backend
            .invoke_signed_c(&ix, account_infos, signers_slice);
        if status != 0 {
            return Err(HtlcError::InvalidAccountOwner);
        }
        Ok(())
    }
}

#[inline]
fn check_token_program_key(key: &Pubkey) -> Result<(), HtlcError> {
    if *key == SPL_TOKEN_2022_PROGRAM_ID {
        return Err(HtlcError::Token2022NotSupported);
    }
    if *key != SPL_TOKEN_PROGRAM_ID {
        return Err(HtlcError::InvalidTokenProgram);
    }
    Ok(())
}

fn build_seed_descriptors(
    seeds: &[&[u8]],
    max_seeds: usize,
    out: &mut [SolBytes; MAX_PDA_SEEDS],
) -> Result<usize, HtlcError> {
    if seeds.len() > max_seeds {
        return Err(HtlcError::PdaDerivationFailed);
    }
    let mut i = 0;
    while i < seeds.len() {
        if seeds[i].len() > MAX_PDA_SEED_LEN {
            return Err(HtlcError::PdaDerivationFailed);
        }
        out[i] = SolBytes::from_slice(seeds[i]);
        i += 1;
    }
    Ok(seeds.len())
}

#[inline(never)]
fn emit_event_via<B: SyscallBackend>(backend: &B, event: HtlcEvent) {
    let mut buf = [0u8; MAX_EVENT_BYTES];
    let len = encode_event(event, &mut buf);
    let slice = SolBytes::from_slice(&buf[..len]);
    backend.log_data(&slice);
}

impl<B: SyscallBackend> SolanaRuntime for SbpfRuntime<B> {
    #[inline]
    fn program_id(&self) -> Pubkey {
        self.program_id
    }

    #[inline]
    fn cluster_policy(&self) -> ClusterPolicy {
        if cfg!(feature = "devnet") {
            ClusterPolicy::Devnet
        } else {
            ClusterPolicy::Mainnet
        }
    }

    #[inline(never)]
    fn unix_timestamp(&self) -> Result<i64, HtlcError> {
        let mut clock = RawClock::default();
        if self.backend.get_clock_sysvar(&mut clock) != 0 {
            return Err(HtlcError::SysvarUnavailable);
        }
        Ok(clock.unix_timestamp)
    }

    #[inline(never)]
    fn minimum_balance(&self, data_len: usize) -> Result<u64, HtlcError> {
        let mut rent = RawRent::default();
        if self.backend.get_rent_sysvar(&mut rent) != 0 {
            return Err(HtlcError::SysvarUnavailable);
        }
        compute_rent_minimum_balance(&rent, data_len)
    }

    #[inline]
    fn remaining_compute_units(&self) -> Option<u64> {
        #[cfg(feature = "cu-check-syscall")]
        {
            Some(self.backend.remaining_compute_units())
        }
        #[cfg(not(feature = "cu-check-syscall"))]
        {
            None
        }
    }

    #[inline]
    fn account_count(&self) -> usize {
        self.num_accounts
    }

    fn account_meta(&self, idx: usize) -> Result<AccountMetaView, HtlcError> {
        let acc = self.account_ref(idx)?;
        // SAFETY: `ParsedAccount` pointers reference live 8-byte aligned ABI v1 account slots.
        unsafe {
            let data_len = usize::try_from(*acc.data_len)
                .map_err(|_| HtlcError::InvalidAccountDataLength)?;
            Ok(AccountMetaView {
                key: *acc.key,
                owner: *acc.owner,
                lamports: *acc.lamports,
                data_len,
                is_signer: acc.is_signer,
                is_writable: acc.is_writable,
                executable: acc.executable,
            })
        }
    }

    fn with_account_data<R, F>(&self, idx: usize, f: F) -> Result<R, HtlcError>
    where
        F: FnOnce(&[u8]) -> Result<R, HtlcError>,
    {
        let acc = self.account_ref(idx)?;
        // SAFETY: `*acc.data_len` is the live runtime length for `acc.data`; empty slice uses `&[]`.
        let slice = unsafe {
            let len = usize::try_from(*acc.data_len)
                .map_err(|_| HtlcError::InvalidAccountDataLength)?;
            if len == 0 {
                &[]
            } else {
                core::slice::from_raw_parts(acc.data, len)
            }
        };
        f(slice)
    }

    fn write_account_data(&mut self, idx: usize, data: &[u8]) -> Result<(), HtlcError> {
        let acc = self.account_ref(idx)?;
        if !acc.is_writable {
            return Err(HtlcError::AccountNotWritable);
        }
        // SAFETY: `acc.owner` and `acc.data_len` point to live ABI v1 account fields.
        let (owner, data_len) = unsafe { (*acc.owner, *acc.data_len) };
        if owner != self.program_id {
            return Err(HtlcError::InvalidAccountOwner);
        }
        if data_len != data.len() as u64 {
            return Err(HtlcError::InvalidAccountDataLength);
        }
        if !data.is_empty() {
            // SAFETY: `data_len == data.len()` and `acc.is_writable` is true; `acc.data` is
            // disjoint from `data` (stack buffer).
            unsafe {
                ptr::copy_nonoverlapping(data.as_ptr(), acc.data, data.len());
            }
        }
        Ok(())
    }

    #[inline(never)]
    fn sha256(&self, slices: &[&[u8]]) -> [u8; 32] {
        if slices.is_empty() || slices.len() > MAX_SHA_SLICES {
            return sha256_slices(slices);
        }
        let mut descs = [SolBytes::from_slice(&[]); MAX_SHA_SLICES];
        let mut i = 0;
        while i < slices.len() {
            descs[i] = SolBytes::from_slice(slices[i]);
            i += 1;
        }
        let mut out = [0u8; 32];
        if self.backend.sha256(&descs[..slices.len()], &mut out) == 0 {
            out
        } else {
            sha256_slices(slices)
        }
    }

    #[inline(never)]
    fn find_program_address(&self, seeds: &[&[u8]]) -> Result<(Pubkey, u8), HtlcError> {
        let mut descs = [SolBytes::from_slice(&[]); MAX_PDA_SEEDS];
        let count = build_seed_descriptors(seeds, MAX_PDA_SEEDS - 1, &mut descs)?;
        let mut pda = [0u8; 32];
        let mut bump = 0u8;
        if self.backend.try_find_program_address(
            &descs[..count],
            &self.program_id,
            &mut pda,
            &mut bump,
        ) != 0
        {
            return Err(HtlcError::PdaDerivationFailed);
        }
        Ok((pda, bump))
    }

    #[inline(never)]
    fn create_program_address(&self, seeds: &[&[u8]]) -> Result<Pubkey, HtlcError> {
        let mut descs = [SolBytes::from_slice(&[]); MAX_PDA_SEEDS];
        let count = build_seed_descriptors(seeds, MAX_PDA_SEEDS, &mut descs)?;
        let mut pda = [0u8; 32];
        if self
            .backend
            .create_program_address(&descs[..count], &self.program_id, &mut pda)
            != 0
        {
            return Err(HtlcError::PdaDerivationFailed);
        }
        Ok(pda)
    }

    #[inline(never)]
    fn create_pda_account(
        &mut self,
        system_program_idx: usize,
        payer_idx: usize,
        pda_idx: usize,
        transfer_lamports: u64,
        space: usize,
        owner: &Pubkey,
        signer_seeds: &[&[u8]],
    ) -> Result<(), HtlcError> {
        let sys = *self.account_ref(system_program_idx)?;
        // SAFETY: `sys.key` points to 32-byte pubkey in ABI v1 input buffer.
        if unsafe { *sys.key } != SYSTEM_PROGRAM_ID {
            return Err(HtlcError::InvalidSystemProgram);
        }
        let payer = *self.account_ref(payer_idx)?;
        let pda = *self.account_ref(pda_idx)?;

        // SAFETY: `payer.key` and `pda.key` point to valid pubkeys in ABI v1 buffer.
        if unsafe { *payer.key == *pda.key } {
            return Err(HtlcError::DuplicateAccount);
        }
        if !payer.is_signer {
            return Err(HtlcError::MissingRequiredSignature);
        }
        if !payer.is_writable || !pda.is_writable {
            return Err(HtlcError::AccountNotWritable);
        }
        // SAFETY: `pda.owner` and `pda.data_len` point to live ABI v1 fields.
        let (pda_owner, pda_data_len, pda_lamports) =
            unsafe { (*pda.owner, *pda.data_len, *pda.lamports) };
        if pda_owner != SYSTEM_PROGRAM_ID || pda_data_len != 0 {
            return Err(HtlcError::AccountAlreadyInitialized);
        }
        if space > MAX_PERMITTED_DATA_INCREASE {
            return Err(HtlcError::InvalidAccountDataLength);
        }

        if pda_lamports == 0 {
            let ix_data = encode_system_create_account(transfer_lamports, space as u64, owner);
            let metas = [
                SolAccountMeta {
                    pubkey: payer.key,
                    is_writable: true,
                    is_signer: true,
                },
                SolAccountMeta {
                    pubkey: pda.key,
                    is_writable: true,
                    is_signer: true,
                },
            ];
            // SAFETY: all 3 handles reference live ABI v1 accounts.
            let infos = unsafe {
                [
                    payer.to_sol_account_info(),
                    pda.to_sol_account_info(),
                    sys.to_sol_account_info(),
                ]
            };
            self.invoke_cpi(sys.key, &metas, &ix_data, &infos, Some(signer_seeds))
        } else {
            if transfer_lamports > 0 {
                let tx_data = encode_system_transfer(transfer_lamports);
                let metas = [
                    SolAccountMeta {
                        pubkey: payer.key,
                        is_writable: true,
                        is_signer: true,
                    },
                    SolAccountMeta {
                        pubkey: pda.key,
                        is_writable: true,
                        is_signer: false,
                    },
                ];
                // SAFETY: all 3 handles reference live ABI v1 accounts.
                let infos = unsafe {
                    [
                        payer.to_sol_account_info(),
                        pda.to_sol_account_info(),
                        sys.to_sol_account_info(),
                    ]
                };
                self.invoke_cpi(sys.key, &metas, &tx_data, &infos, None)?;
            }

            let alloc_data = encode_system_allocate(space as u64);
            let alloc_metas = [SolAccountMeta {
                pubkey: pda.key,
                is_writable: true,
                is_signer: true,
            }];
            // SAFETY: live ABI v1 accounts.
            let alloc_infos = unsafe { [pda.to_sol_account_info(), sys.to_sol_account_info()] };
            self.invoke_cpi(
                sys.key,
                &alloc_metas,
                &alloc_data,
                &alloc_infos,
                Some(signer_seeds),
            )?;

            let assign_data = encode_system_assign(owner);
            let assign_metas = [SolAccountMeta {
                pubkey: pda.key,
                is_writable: true,
                is_signer: true,
            }];
            // SAFETY: fresh `to_sol_account_info()` observes live post-Allocate `*pda.data_len`.
            let assign_infos = unsafe { [pda.to_sol_account_info(), sys.to_sol_account_info()] };
            self.invoke_cpi(
                sys.key,
                &assign_metas,
                &assign_data,
                &assign_infos,
                Some(signer_seeds),
            )
        }
    }

    fn transfer_owned_lamports(
        &mut self,
        from_idx: usize,
        to_idx: usize,
        amount: u64,
    ) -> Result<(), HtlcError> {
        let from = *self.account_ref(from_idx)?;
        let to = *self.account_ref(to_idx)?;
        // SAFETY: `key` pointers reference valid pubkeys in ABI v1 buffer.
        if unsafe { *from.key == *to.key } {
            return Err(HtlcError::DuplicateAccount);
        }
        if !from.is_writable || !to.is_writable {
            return Err(HtlcError::AccountNotWritable);
        }
        // SAFETY: `from.owner` points to live ABI v1 owner field.
        if unsafe { *from.owner } != self.program_id {
            return Err(HtlcError::InvalidAccountOwner);
        }

        // SAFETY: keys are verified distinct, so `from.lamports` and `to.lamports` are disjoint.
        unsafe {
            let from_lam = *from.lamports;
            let to_lam = *to.lamports;
            let new_from = from_lam
                .checked_sub(amount)
                .ok_or(HtlcError::InsufficientFunds)?;
            let new_to = to_lam
                .checked_add(amount)
                .ok_or(HtlcError::ArithmeticOverflow)?;
            *from.lamports = new_from;
            *to.lamports = new_to;
        }
        Ok(())
    }

    fn close_owned_account(
        &mut self,
        account_idx: usize,
        dest_idx: usize,
    ) -> Result<u64, HtlcError> {
        let acc = *self.account_ref(account_idx)?;
        let dest = *self.account_ref(dest_idx)?;
        // SAFETY: `key` pointers reference valid pubkeys in ABI v1 buffer.
        if unsafe { *acc.key == *dest.key } {
            return Err(HtlcError::DuplicateAccount);
        }
        if !acc.is_writable || !dest.is_writable {
            return Err(HtlcError::AccountNotWritable);
        }
        // SAFETY: `acc.owner` points to live ABI v1 owner field.
        if unsafe { *acc.owner } != self.program_id {
            return Err(HtlcError::InvalidAccountOwner);
        }

        // SAFETY: keys are distinct; reads/writes target disjoint live ABI v1 account fields.
        unsafe {
            let reclaimed = *acc.lamports;
            let dest_lam = *dest.lamports;
            let new_dest = dest_lam
                .checked_add(reclaimed)
                .ok_or(HtlcError::ArithmeticOverflow)?;

            // Close order: zero data bytes -> drain lamports -> resize to 0 -> assign SYSTEM_PROGRAM_ID.
            let len = usize::try_from(*acc.data_len)
                .map_err(|_| HtlcError::InvalidAccountDataLength)?;
            if len > 0 {
                ptr::write_bytes(acc.data, 0, len);
            }
            *acc.lamports = 0;
            *dest.lamports = new_dest;
            *acc.data_len = 0;
            *acc.owner = SYSTEM_PROGRAM_ID;
            Ok(reclaimed)
        }
    }

    #[inline(never)]
    fn spl_initialize_account(
        &mut self,
        token_program_idx: usize,
        account_idx: usize,
        mint_idx: usize,
        authority: &Pubkey,
    ) -> Result<(), HtlcError> {
        let tp = *self.account_ref(token_program_idx)?;
        // SAFETY: `tp.key` references a valid pubkey in ABI v1 buffer.
        check_token_program_key(unsafe { &*tp.key })?;

        let acc = *self.account_ref(account_idx)?;
        let mint = *self.account_ref(mint_idx)?;
        if !acc.is_writable {
            return Err(HtlcError::AccountNotWritable);
        }
        // SAFETY: `acc.key` and `mint.key` reference valid pubkeys in ABI v1 buffer.
        if unsafe { *acc.key == *mint.key } {
            return Err(HtlcError::DuplicateAccount);
        }

        let ix_data = encode_spl_initialize_account3(authority);
        let metas = [
            SolAccountMeta {
                pubkey: acc.key,
                is_writable: true,
                is_signer: false,
            },
            SolAccountMeta {
                pubkey: mint.key,
                is_writable: false,
                is_signer: false,
            },
        ];
        // SAFETY: live ABI v1 accounts.
        let infos = unsafe {
            [
                acc.to_sol_account_info(),
                mint.to_sol_account_info(),
                tp.to_sol_account_info(),
            ]
        };
        self.invoke_cpi(tp.key, &metas, &ix_data, &infos, None)
    }

    #[inline(never)]
    fn spl_transfer(
        &mut self,
        token_program_idx: usize,
        source_idx: usize,
        dest_idx: usize,
        authority_idx: usize,
        amount: u64,
        authority_signer_seeds: Option<&[&[u8]]>,
    ) -> Result<(), HtlcError> {
        let tp = *self.account_ref(token_program_idx)?;
        // SAFETY: `tp.key` references a valid pubkey in ABI v1 buffer.
        check_token_program_key(unsafe { &*tp.key })?;

        let src = *self.account_ref(source_idx)?;
        let dst = *self.account_ref(dest_idx)?;
        let auth = *self.account_ref(authority_idx)?;
        if !src.is_writable || !dst.is_writable {
            return Err(HtlcError::AccountNotWritable);
        }
        // SAFETY: `src.key` and `dst.key` reference valid pubkeys in ABI v1 buffer.
        if unsafe { *src.key == *dst.key } {
            return Err(HtlcError::DuplicateAccount);
        }
        if authority_signer_seeds.is_none() && !auth.is_signer {
            return Err(HtlcError::MissingRequiredSignature);
        }

        let ix_data = encode_spl_transfer(amount);
        let metas = [
            SolAccountMeta {
                pubkey: src.key,
                is_writable: true,
                is_signer: false,
            },
            SolAccountMeta {
                pubkey: dst.key,
                is_writable: true,
                is_signer: false,
            },
            SolAccountMeta {
                pubkey: auth.key,
                is_writable: false,
                is_signer: true,
            },
        ];

        // SAFETY: `auth.key`, `src.key`, and `dst.key` reference valid pubkeys in ABI v1 buffer.
        let auth_is_distinct = unsafe { *auth.key != *src.key && *auth.key != *dst.key };
        if auth_is_distinct {
            // SAFETY: live ABI v1 accounts.
            let infos = unsafe {
                [
                    src.to_sol_account_info(),
                    dst.to_sol_account_info(),
                    auth.to_sol_account_info(),
                    tp.to_sol_account_info(),
                ]
            };
            self.invoke_cpi(tp.key, &metas, &ix_data, &infos, authority_signer_seeds)
        } else {
            // SAFETY: live ABI v1 accounts without duplicate `SolAccountInfo`.
            let infos = unsafe {
                [
                    src.to_sol_account_info(),
                    dst.to_sol_account_info(),
                    tp.to_sol_account_info(),
                ]
            };
            self.invoke_cpi(tp.key, &metas, &ix_data, &infos, authority_signer_seeds)
        }
    }

    #[inline(never)]
    fn spl_close_account(
        &mut self,
        token_program_idx: usize,
        account_idx: usize,
        dest_idx: usize,
        authority_idx: usize,
        authority_signer_seeds: &[&[u8]],
    ) -> Result<(), HtlcError> {
        let tp = *self.account_ref(token_program_idx)?;
        // SAFETY: `tp.key` references a valid pubkey in ABI v1 buffer.
        check_token_program_key(unsafe { &*tp.key })?;

        let acc = *self.account_ref(account_idx)?;
        let dst = *self.account_ref(dest_idx)?;
        let auth = *self.account_ref(authority_idx)?;
        if !acc.is_writable || !dst.is_writable {
            return Err(HtlcError::AccountNotWritable);
        }
        // SAFETY: `acc.key` and `dst.key` reference valid pubkeys in ABI v1 buffer.
        if unsafe { *acc.key == *dst.key } {
            return Err(HtlcError::DuplicateAccount);
        }

        let ix_data = encode_spl_close_account();
        let metas = [
            SolAccountMeta {
                pubkey: acc.key,
                is_writable: true,
                is_signer: false,
            },
            SolAccountMeta {
                pubkey: dst.key,
                is_writable: true,
                is_signer: false,
            },
            SolAccountMeta {
                pubkey: auth.key,
                is_writable: false,
                is_signer: true,
            },
        ];

        // Note: in SPL `Claim`, `dest_idx == authority_idx` (`escrow_pda`); avoid passing duplicate
        // `SolAccountInfo` entries for the same pubkey.
        // SAFETY: `auth.key`, `acc.key`, `dst.key` reference valid pubkeys in ABI v1 buffer.
        let auth_is_distinct = unsafe { *auth.key != *acc.key && *auth.key != *dst.key };
        if auth_is_distinct {
            // SAFETY: live ABI v1 accounts.
            let infos = unsafe {
                [
                    acc.to_sol_account_info(),
                    dst.to_sol_account_info(),
                    auth.to_sol_account_info(),
                    tp.to_sol_account_info(),
                ]
            };
            self.invoke_cpi(
                tp.key,
                &metas,
                &ix_data,
                &infos,
                Some(authority_signer_seeds),
            )
        } else {
            // SAFETY: live ABI v1 accounts without duplicate `SolAccountInfo`.
            let infos = unsafe {
                [
                    acc.to_sol_account_info(),
                    dst.to_sol_account_info(),
                    tp.to_sol_account_info(),
                ]
            };
            self.invoke_cpi(
                tp.key,
                &metas,
                &ix_data,
                &infos,
                Some(authority_signer_seeds),
            )
        }
    }

    #[inline]
    fn emit_event(&mut self, event: HtlcEvent) {
        emit_event_via(&self.backend, event);
    }
}
