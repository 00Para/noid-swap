#![allow(dead_code)]

use std::collections::BTreeMap;

use sol_htlc::{
    compute_lock_id, encode_spl_mint, encode_spl_token_account, parse_spl_mint,
    parse_spl_token_account, process_instruction, sha256_slices, AccountMetaView, ClusterPolicy,
    HtlcError, HtlcEvent, HtlcInstruction, LockAccount, Pubkey, SolanaRuntime, SplAccountState,
    SplMintView, SplTokenAccountView, ESCROW_PDA_SEED, LOCK_ACCOUNT_SIZE, NATIVE_SOL_MINT,
    PDA_MARKER, SPL_MINT_SIZE, SPL_TOKEN_ACCOUNT_SIZE, SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID,
    VAULT_PDA_SEED,
};

pub const MAX_SEEDS: usize = 16;
pub const MAX_SEED_LEN: usize = 32;

/// Exact Solana rent-exemption formula: `(128 + data_len) * 3480 * 2` lamports.
pub fn solana_minimum_balance(data_len: usize) -> u64 {
    ((128 + data_len) as u64) * 3_480 * 2
}

/// Deterministic off-curve predicate (~50% of 32-byte hashes are off-curve, exercising real
/// multi-step bump search in `find_program_address` without external Ed25519 dependencies).
#[inline]
fn mock_is_off_curve(digest: &[u8; 32]) -> bool {
    (digest[31] & 1) == 0
}

/// Deterministic `create_program_address` matching Solana's exact SHA-256 preimage format:
/// `sha256(seeds[0] || ... || seeds[k-1] || program_id || b"ProgramDerivedAddress")`.
pub fn mock_create_program_address(
    program_id: &Pubkey,
    seeds: &[&[u8]],
) -> Result<Pubkey, HtlcError> {
    if seeds.len() > MAX_SEEDS {
        return Err(HtlcError::PdaDerivationFailed);
    }
    for s in seeds {
        if s.len() > MAX_SEED_LEN {
            return Err(HtlcError::PdaDerivationFailed);
        }
    }
    let mut slices: Vec<&[u8]> = Vec::with_capacity(seeds.len() + 2);
    slices.extend_from_slice(seeds);
    slices.push(program_id);
    slices.push(PDA_MARKER);
    let h = sha256_slices(&slices);
    if !mock_is_off_curve(&h) {
        return Err(HtlcError::PdaDerivationFailed);
    }
    Ok(h)
}

/// Deterministic canonical `find_program_address` searching bump from `255` down to `0`.
pub fn mock_find_program_address(
    program_id: &Pubkey,
    seeds: &[&[u8]],
) -> Result<(Pubkey, u8), HtlcError> {
    for bump in (0u8..=255u8).rev() {
        let bump_slice = [bump];
        let mut full_seeds: Vec<&[u8]> = Vec::with_capacity(seeds.len() + 1);
        full_seeds.extend_from_slice(seeds);
        full_seeds.push(&bump_slice);
        if let Ok(pda) = mock_create_program_address(program_id, &full_seeds) {
            return Ok((pda, bump));
        }
    }
    Err(HtlcError::PdaDerivationFailed)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MockAccount {
    pub owner: Pubkey,
    pub lamports: u64,
    pub data: Vec<u8>,
    pub executable: bool,
}

impl MockAccount {
    pub fn system(lamports: u64) -> Self {
        Self {
            owner: SYSTEM_PROGRAM_ID,
            lamports,
            data: Vec::new(),
            executable: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TxAccountRef {
    pub key: Pubkey,
    pub is_signer: bool,
    pub is_writable: bool,
}

impl TxAccountRef {
    pub fn signer_writable(key: Pubkey) -> Self {
        Self {
            key,
            is_signer: true,
            is_writable: true,
        }
    }

    pub fn writable(key: Pubkey) -> Self {
        Self {
            key,
            is_signer: false,
            is_writable: true,
        }
    }

    pub fn readonly(key: Pubkey) -> Self {
        Self {
            key,
            is_signer: false,
            is_writable: false,
        }
    }

    pub fn signer_readonly(key: Pubkey) -> Self {
        Self {
            key,
            is_signer: true,
            is_writable: false,
        }
    }
}

/// Realistic offline Solana ledger + execution harness with atomic transaction rollback,
/// exact lamport conservation assertions, post-tx rent-exemption & executable-writable
/// enforcement, compute-unit metering, SPL Token v1 emulation, and optional fault injection.
#[derive(Debug, Clone)]
pub struct MockSolanaRuntime {
    pub program_id: Pubkey,
    pub cluster_policy: ClusterPolicy,
    pub unix_timestamp: i64,
    pub accounts: BTreeMap<Pubkey, MockAccount>,
    pub events: Vec<HtlcEvent>,
    /// Optional fault injection: amount withheld by a malicious fee-on-transfer token on `spl_transfer`.
    pub fee_on_transfer_shortfall: u64,
    /// Optional remaining compute units reported via `SolanaRuntime::remaining_compute_units()`.
    pub remaining_compute_units: Option<u64>,
    /// Optional fault injection: simulate unavailable `Clock` sysvar.
    pub clock_sysvar_unavailable: bool,
    /// Optional fault injection: simulate unavailable `Rent` sysvar.
    pub rent_sysvar_unavailable: bool,
}

impl MockSolanaRuntime {
    pub fn new(program_id: Pubkey, cluster_policy: ClusterPolicy, unix_timestamp: i64) -> Self {
        Self {
            program_id,
            cluster_policy,
            unix_timestamp,
            accounts: BTreeMap::new(),
            events: Vec::new(),
            fee_on_transfer_shortfall: 0,
            remaining_compute_units: Some(1_400_000),
            clock_sysvar_unavailable: false,
            rent_sysvar_unavailable: false,
        }
    }

    pub fn set_executable(&mut self, key: Pubkey, executable: bool) {
        self.accounts
            .entry(key)
            .or_insert_with(|| MockAccount::system(0))
            .executable = executable;
    }

    pub fn total_lamports(&self) -> u128 {
        self.accounts.values().map(|a| a.lamports as u128).sum()
    }

    pub fn set_account(&mut self, key: Pubkey, account: MockAccount) {
        self.accounts.insert(key, account);
    }

    pub fn create_wallet(&mut self, key: Pubkey, lamports: u64) {
        self.set_account(key, MockAccount::system(lamports));
    }

    pub fn create_spl_mint(&mut self, mint: Pubkey, decimals: u8, supply: u64) {
        let view = SplMintView {
            mint_authority: None,
            supply,
            decimals,
            is_initialized: true,
            freeze_authority: None,
        };
        self.set_account(
            mint,
            MockAccount {
                owner: SPL_TOKEN_PROGRAM_ID,
                lamports: solana_minimum_balance(SPL_MINT_SIZE),
                data: encode_spl_mint(&view).to_vec(),
                executable: false,
            },
        );
    }

    pub fn create_spl_token_account(
        &mut self,
        account_key: Pubkey,
        mint: Pubkey,
        owner: Pubkey,
        amount: u64,
    ) {
        self.create_spl_token_account_with_state(
            account_key,
            mint,
            owner,
            amount,
            SplAccountState::Initialized,
        );
    }

    pub fn create_spl_token_account_with_state(
        &mut self,
        account_key: Pubkey,
        mint: Pubkey,
        owner: Pubkey,
        amount: u64,
        state: SplAccountState,
    ) {
        let view = SplTokenAccountView {
            mint,
            owner,
            amount,
            delegate: None,
            state,
            is_native: None,
            delegated_amount: 0,
            close_authority: None,
        };
        self.set_account(
            account_key,
            MockAccount {
                owner: SPL_TOKEN_PROGRAM_ID,
                lamports: solana_minimum_balance(SPL_TOKEN_ACCOUNT_SIZE),
                data: encode_spl_token_account(&view).to_vec(),
                executable: false,
            },
        );
    }

    pub fn account(&self, key: &Pubkey) -> MockAccount {
        self.accounts
            .get(key)
            .cloned()
            .unwrap_or_else(|| MockAccount::system(0))
    }

    pub fn lamports(&self, key: &Pubkey) -> u64 {
        self.accounts.get(key).map(|a| a.lamports).unwrap_or(0)
    }

    pub fn token_balance(&self, key: &Pubkey) -> u64 {
        let acc = self
            .accounts
            .get(key)
            .expect("expected SPL token account to exist");
        parse_spl_token_account(&acc.data)
            .expect("valid SPL token account")
            .amount
    }

    pub fn read_lock(&self, escrow_pda: &Pubkey) -> LockAccount {
        let acc = self
            .accounts
            .get(escrow_pda)
            .expect("expected escrow_pda to exist");
        assert_eq!(acc.owner, self.program_id);
        LockAccount::decode(&acc.data).expect("valid LockAccount")
    }

    pub fn derive_escrow_pda(&self, lock_id: &[u8; 32]) -> (Pubkey, u8) {
        mock_find_program_address(&self.program_id, &[ESCROW_PDA_SEED, lock_id])
            .expect("canonical escrow PDA")
    }

    pub fn derive_vault_pda(&self, lock_id: &[u8; 32]) -> (Pubkey, u8) {
        mock_find_program_address(&self.program_id, &[VAULT_PDA_SEED, lock_id])
            .expect("canonical vault PDA")
    }

    /// Execute a single instruction atomically:
    /// - Enforces Solana's runtime sanitizer (`executable == true` accounts cannot be writable).
    /// - Commits on `Ok(())`, enforcing Solana's post-tx rent-exemption rule
    ///   (`lamports == 0 || lamports >= solana_minimum_balance(data.len())`) and exact global
    ///   lamport conservation.
    /// - Rolls back ALL account & event mutations on `Err(_)`.
    pub fn execute(&mut self, metas: &[TxAccountRef], ix_data: &[u8]) -> Result<(), HtlcError> {
        let snapshot_accounts = self.accounts.clone();
        let snapshot_events = self.events.clone();
        let lamports_before = self.total_lamports();

        // Ensure all referenced accounts exist in the working map during execution.
        for m in metas {
            self.accounts
                .entry(m.key)
                .or_insert_with(|| MockAccount::system(0));
        }

        // Solana runtime sanitizer: passing `is_writable: true` on an `executable: true` account
        // is rejected before program execution.
        for m in metas {
            if m.is_writable {
                if let Some(acc) = self.accounts.get(&m.key) {
                    if acc.executable {
                        self.accounts = snapshot_accounts;
                        self.events = snapshot_events;
                        return Err(HtlcError::AccountNotWritable);
                    }
                }
            }
        }

        let res = {
            let mut ctx = MockTxContext {
                rt: self,
                metas,
            };
            process_instruction(&mut ctx, ix_data)
        };

        match res {
            Ok(()) => {
                // Real Solana post-transaction rent-exemption enforcement on every account in the tx:
                // every account must be either 0 lamports (reaped, with empty data) or rent-exempt.
                for m in metas {
                    if let Some(acc) = self.accounts.get(&m.key) {
                        if acc.lamports == 0 {
                            if !acc.data.is_empty() {
                                self.accounts = snapshot_accounts;
                                self.events = snapshot_events;
                                return Err(HtlcError::InsufficientFunds);
                            }
                        } else if acc.lamports < solana_minimum_balance(acc.data.len()) {
                            self.accounts = snapshot_accounts;
                            self.events = snapshot_events;
                            return Err(HtlcError::InsufficientFunds);
                        }
                    }
                }

                // Garbage-collect zero-lamport empty system accounts (matches Solana runtime).
                self.accounts
                    .retain(|_, acc| !(acc.lamports == 0 && acc.data.is_empty() && acc.owner == SYSTEM_PROGRAM_ID));
                let lamports_after = self.total_lamports();
                assert_eq!(
                    lamports_before, lamports_after,
                    "Solana lamport conservation violated!"
                );
                Ok(())
            }
            Err(e) => {
                self.accounts = snapshot_accounts;
                self.events = snapshot_events;
                Err(e)
            }
        }
    }

    /// Execute an instruction and assert it fails with `expected_err` with ZERO state or event mutation.
    pub fn assert_fails_atomically(
        &mut self,
        metas: &[TxAccountRef],
        ix_data: &[u8],
        expected_err: HtlcError,
    ) {
        let before_accounts = self.accounts.clone();
        let before_events = self.events.clone();
        let got = self.execute(metas, ix_data);
        assert_eq!(
            got,
            Err(expected_err),
            "expected {expected_err:?}, got {got:?}"
        );
        assert_eq!(
            self.accounts, before_accounts,
            "failed instruction mutated accounts!"
        );
        assert_eq!(
            self.events, before_events,
            "failed instruction emitted events!"
        );
    }

    // --- High-level convenience builders for tests ---

    pub fn init_native_lock(
        &mut self,
        sender: Pubkey,
        receiver: Pubkey,
        lock_addr: [u8; 32],
        amount: u64,
        timelock: i64,
    ) -> Result<([u8; 32], Pubkey), HtlcError> {
        let lock_id = compute_lock_id(
            &sender,
            &receiver,
            &NATIVE_SOL_MINT,
            amount,
            &lock_addr,
            timelock,
        );
        let (escrow_pda, _) = self.derive_escrow_pda(&lock_id);
        let ix = HtlcInstruction::InitLock {
            receiver,
            mint: NATIVE_SOL_MINT,
            lock_addr,
            amount,
            timelock,
        };
        let (buf, len) = ix.encode_to_array();
        let metas = [
            TxAccountRef::signer_writable(sender),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::readonly(SYSTEM_PROGRAM_ID),
        ];
        self.execute(&metas, &buf[..len])?;
        Ok((lock_id, escrow_pda))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn init_spl_lock(
        &mut self,
        sender: Pubkey,
        receiver: Pubkey,
        mint: Pubkey,
        sender_ta: Pubkey,
        lock_addr: [u8; 32],
        amount: u64,
        timelock: i64,
    ) -> Result<([u8; 32], Pubkey, Pubkey), HtlcError> {
        let lock_id = compute_lock_id(&sender, &receiver, &mint, amount, &lock_addr, timelock);
        let (escrow_pda, _) = self.derive_escrow_pda(&lock_id);
        let (vault_pda, _) = self.derive_vault_pda(&lock_id);
        let ix = HtlcInstruction::InitLock {
            receiver,
            mint,
            lock_addr,
            amount,
            timelock,
        };
        let (buf, len) = ix.encode_to_array();
        let metas = [
            TxAccountRef::signer_writable(sender),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(sender_ta),
            TxAccountRef::readonly(mint),
            TxAccountRef::readonly(SYSTEM_PROGRAM_ID),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ];
        self.execute(&metas, &buf[..len])?;
        Ok((lock_id, escrow_pda, vault_pda))
    }

    pub fn claim_native(
        &mut self,
        receiver: Pubkey,
        escrow_pda: Pubkey,
        lock_id: [u8; 32],
        secret: [u8; 32],
    ) -> Result<(), HtlcError> {
        let ix = HtlcInstruction::Claim { lock_id, secret };
        let (buf, len) = ix.encode_to_array();
        let metas = [
            TxAccountRef::signer_writable(receiver),
            TxAccountRef::writable(escrow_pda),
        ];
        self.execute(&metas, &buf[..len])
    }

    #[allow(clippy::too_many_arguments)]
    pub fn claim_spl(
        &mut self,
        receiver: Pubkey,
        escrow_pda: Pubkey,
        vault_pda: Pubkey,
        receiver_ta: Pubkey,
        lock_id: [u8; 32],
        secret: [u8; 32],
    ) -> Result<(), HtlcError> {
        let ix = HtlcInstruction::Claim { lock_id, secret };
        let (buf, len) = ix.encode_to_array();
        let metas = [
            TxAccountRef::signer_readonly(receiver),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(receiver_ta),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ];
        self.execute(&metas, &buf[..len])
    }

    pub fn refund_native(
        &mut self,
        sender: Pubkey,
        escrow_pda: Pubkey,
        lock_id: [u8; 32],
    ) -> Result<(), HtlcError> {
        let ix = HtlcInstruction::Refund { lock_id };
        let (buf, len) = ix.encode_to_array();
        let metas = [
            TxAccountRef::signer_writable(sender),
            TxAccountRef::writable(escrow_pda),
        ];
        self.execute(&metas, &buf[..len])
    }

    pub fn refund_spl(
        &mut self,
        sender: Pubkey,
        escrow_pda: Pubkey,
        vault_pda: Pubkey,
        sender_ta: Pubkey,
        lock_id: [u8; 32],
    ) -> Result<(), HtlcError> {
        let ix = HtlcInstruction::Refund { lock_id };
        let (buf, len) = ix.encode_to_array();
        let metas = [
            TxAccountRef::signer_writable(sender),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(sender_ta),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ];
        self.execute(&metas, &buf[..len])
    }

    pub fn close_escrow(
        &mut self,
        sender: Pubkey,
        escrow_pda: Pubkey,
        lock_id: [u8; 32],
    ) -> Result<(), HtlcError> {
        let ix = HtlcInstruction::Close { lock_id };
        let (buf, len) = ix.encode_to_array();
        let metas = [
            TxAccountRef::signer_writable(sender),
            TxAccountRef::writable(escrow_pda),
        ];
        self.execute(&metas, &buf[..len])
    }
}

struct MockTxContext<'a> {
    rt: &'a mut MockSolanaRuntime,
    metas: &'a [TxAccountRef],
}

impl<'a> MockTxContext<'a> {
    fn meta(&self, idx: usize) -> Result<TxAccountRef, HtlcError> {
        self.metas
            .get(idx)
            .copied()
            .ok_or(HtlcError::InvalidAccountCount)
    }
}

impl<'a> SolanaRuntime for MockTxContext<'a> {
    fn program_id(&self) -> Pubkey {
        self.rt.program_id
    }

    fn cluster_policy(&self) -> ClusterPolicy {
        self.rt.cluster_policy
    }

    fn unix_timestamp(&self) -> Result<i64, HtlcError> {
        if self.rt.clock_sysvar_unavailable {
            return Err(HtlcError::SysvarUnavailable);
        }
        Ok(self.rt.unix_timestamp)
    }

    fn minimum_balance(&self, data_len: usize) -> Result<u64, HtlcError> {
        if self.rt.rent_sysvar_unavailable {
            return Err(HtlcError::SysvarUnavailable);
        }
        Ok(solana_minimum_balance(data_len))
    }

    fn remaining_compute_units(&self) -> Option<u64> {
        self.rt.remaining_compute_units
    }

    fn account_count(&self) -> usize {
        self.metas.len()
    }

    fn account_meta(&self, idx: usize) -> Result<AccountMetaView, HtlcError> {
        let m = self.meta(idx)?;
        let acc = self
            .rt
            .accounts
            .get(&m.key)
            .ok_or(HtlcError::InvalidAccountCount)?;
        Ok(AccountMetaView {
            key: m.key,
            owner: acc.owner,
            lamports: acc.lamports,
            data_len: acc.data.len(),
            is_signer: m.is_signer,
            is_writable: m.is_writable,
            executable: acc.executable,
        })
    }

    fn with_account_data<R, F>(&self, idx: usize, f: F) -> Result<R, HtlcError>
    where
        F: FnOnce(&[u8]) -> Result<R, HtlcError>,
    {
        let m = self.meta(idx)?;
        let acc = self
            .rt
            .accounts
            .get(&m.key)
            .ok_or(HtlcError::InvalidAccountCount)?;
        f(&acc.data)
    }

    fn write_account_data(&mut self, idx: usize, data: &[u8]) -> Result<(), HtlcError> {
        let m = self.meta(idx)?;
        if !m.is_writable {
            return Err(HtlcError::AccountNotWritable);
        }
        let acc = self
            .rt
            .accounts
            .get_mut(&m.key)
            .ok_or(HtlcError::InvalidAccountCount)?;
        if acc.owner != self.rt.program_id {
            return Err(HtlcError::InvalidAccountOwner);
        }
        if acc.data.len() != data.len() {
            return Err(HtlcError::InvalidAccountDataLength);
        }
        acc.data.copy_from_slice(data);
        Ok(())
    }

    fn find_program_address(&self, seeds: &[&[u8]]) -> Result<(Pubkey, u8), HtlcError> {
        mock_find_program_address(&self.rt.program_id, seeds)
    }

    fn create_program_address(&self, seeds: &[&[u8]]) -> Result<Pubkey, HtlcError> {
        mock_create_program_address(&self.rt.program_id, seeds)
    }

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
        let sys_meta = self.meta(system_program_idx)?;
        if sys_meta.key != SYSTEM_PROGRAM_ID {
            return Err(HtlcError::InvalidSystemProgram);
        }
        let payer_meta = self.meta(payer_idx)?;
        let pda_meta = self.meta(pda_idx)?;
        if !payer_meta.is_signer {
            return Err(HtlcError::MissingRequiredSignature);
        }
        if !payer_meta.is_writable || !pda_meta.is_writable {
            return Err(HtlcError::AccountNotWritable);
        }
        if payer_meta.key == pda_meta.key {
            return Err(HtlcError::DuplicateAccount);
        }

        // Verify PDA signer authority matches `pda_meta.key`.
        let derived = self.create_program_address(signer_seeds)?;
        if derived != pda_meta.key {
            return Err(HtlcError::InvalidPda);
        }

        // Verify target PDA is uninitialized system account (both 0-lamport and pre-funded paths).
        let (pda_owner, pda_data_len, pda_pre_lamports) = {
            let pda = self
                .rt
                .accounts
                .get(&pda_meta.key)
                .ok_or(HtlcError::InvalidAccountCount)?;
            (pda.owner, pda.data.len(), pda.lamports)
        };
        if pda_owner != SYSTEM_PROGRAM_ID || pda_data_len != 0 {
            return Err(HtlcError::AccountAlreadyInitialized);
        }

        // Transfer top-up / funding lamports from payer to PDA (System Program requires
        // payer to be system-owned with empty data).
        if transfer_lamports > 0 {
            let (payer_owner, payer_data_len, payer_lamports) = {
                let payer = self
                    .rt
                    .accounts
                    .get(&payer_meta.key)
                    .ok_or(HtlcError::InvalidAccountCount)?;
                (payer.owner, payer.data.len(), payer.lamports)
            };
            if payer_owner != SYSTEM_PROGRAM_ID || payer_data_len != 0 {
                return Err(HtlcError::InvalidAccountOwner);
            }
            if payer_lamports < transfer_lamports {
                return Err(HtlcError::InsufficientFunds);
            }
            let new_pda_lamports = pda_pre_lamports
                .checked_add(transfer_lamports)
                .ok_or(HtlcError::ArithmeticOverflow)?;
            self.rt
                .accounts
                .get_mut(&payer_meta.key)
                .unwrap()
                .lamports = payer_lamports - transfer_lamports;
            self.rt
                .accounts
                .get_mut(&pda_meta.key)
                .unwrap()
                .lamports = new_pda_lamports;
        }

        // Allocate space and assign owner (mirrors CreateAccount when pre==0 or Allocate+Assign when pre>0).
        let pda = self.rt.accounts.get_mut(&pda_meta.key).unwrap();
        pda.data = vec![0u8; space];
        pda.owner = *owner;
        Ok(())
    }

    fn transfer_owned_lamports(
        &mut self,
        from_idx: usize,
        to_idx: usize,
        amount: u64,
    ) -> Result<(), HtlcError> {
        let from_meta = self.meta(from_idx)?;
        let to_meta = self.meta(to_idx)?;
        if from_meta.key == to_meta.key {
            return Err(HtlcError::DuplicateAccount);
        }
        if !from_meta.is_writable || !to_meta.is_writable {
            return Err(HtlcError::AccountNotWritable);
        }

        let (from_owner, from_lamports) = {
            let acc = self
                .rt
                .accounts
                .get(&from_meta.key)
                .ok_or(HtlcError::InvalidAccountCount)?;
            (acc.owner, acc.lamports)
        };
        if from_owner != self.rt.program_id {
            return Err(HtlcError::InvalidAccountOwner);
        }
        if from_lamports < amount {
            return Err(HtlcError::InsufficientFunds);
        }
        let to_lamports = self
            .rt
            .accounts
            .get(&to_meta.key)
            .ok_or(HtlcError::InvalidAccountCount)?
            .lamports;
        let new_to = to_lamports
            .checked_add(amount)
            .ok_or(HtlcError::ArithmeticOverflow)?;

        self.rt
            .accounts
            .get_mut(&from_meta.key)
            .unwrap()
            .lamports = from_lamports - amount;
        self.rt
            .accounts
            .get_mut(&to_meta.key)
            .unwrap()
            .lamports = new_to;
        Ok(())
    }

    fn close_owned_account(
        &mut self,
        account_idx: usize,
        dest_idx: usize,
    ) -> Result<u64, HtlcError> {
        let acc_meta = self.meta(account_idx)?;
        let dest_meta = self.meta(dest_idx)?;
        if acc_meta.key == dest_meta.key {
            return Err(HtlcError::DuplicateAccount);
        }
        if !acc_meta.is_writable || !dest_meta.is_writable {
            return Err(HtlcError::AccountNotWritable);
        }

        let (owner, reclaimed) = {
            let acc = self
                .rt
                .accounts
                .get(&acc_meta.key)
                .ok_or(HtlcError::InvalidAccountCount)?;
            (acc.owner, acc.lamports)
        };
        if owner != self.rt.program_id {
            return Err(HtlcError::InvalidAccountOwner);
        }

        let dest_lamports = self
            .rt
            .accounts
            .get(&dest_meta.key)
            .ok_or(HtlcError::InvalidAccountCount)?
            .lamports;
        let new_dest = dest_lamports
            .checked_add(reclaimed)
            .ok_or(HtlcError::ArithmeticOverflow)?;

        // Zero all data bytes, drain lamports, resize to 0, reassign to SYSTEM_PROGRAM_ID.
        {
            let acc = self.rt.accounts.get_mut(&acc_meta.key).unwrap();
            acc.data.fill(0);
            acc.data.clear();
            acc.lamports = 0;
            acc.owner = SYSTEM_PROGRAM_ID;
        }
        self.rt
            .accounts
            .get_mut(&dest_meta.key)
            .unwrap()
            .lamports = new_dest;

        Ok(reclaimed)
    }

    fn spl_initialize_account(
        &mut self,
        token_program_idx: usize,
        account_idx: usize,
        mint_idx: usize,
        authority: &Pubkey,
    ) -> Result<(), HtlcError> {
        let tp_meta = self.meta(token_program_idx)?;
        if tp_meta.key != SPL_TOKEN_PROGRAM_ID {
            return Err(HtlcError::InvalidTokenProgram);
        }
        let acc_meta = self.meta(account_idx)?;
        let mint_meta = self.meta(mint_idx)?;
        if !acc_meta.is_writable {
            return Err(HtlcError::AccountNotWritable);
        }

        // Validate mint.
        {
            let mint_acc = self
                .rt
                .accounts
                .get(&mint_meta.key)
                .ok_or(HtlcError::InvalidAccountCount)?;
            if mint_acc.owner != SPL_TOKEN_PROGRAM_ID {
                return Err(HtlcError::InvalidMintAccount);
            }
            let mint_view = parse_spl_mint(&mint_acc.data)?;
            if !mint_view.is_initialized {
                return Err(HtlcError::InvalidMintAccountData);
            }
        }

        let acc = self
            .rt
            .accounts
            .get_mut(&acc_meta.key)
            .ok_or(HtlcError::InvalidAccountCount)?;
        if acc.owner != SPL_TOKEN_PROGRAM_ID || acc.data.len() != SPL_TOKEN_ACCOUNT_SIZE {
            return Err(HtlcError::InvalidTokenAccountData);
        }
        if acc.lamports < solana_minimum_balance(SPL_TOKEN_ACCOUNT_SIZE) {
            return Err(HtlcError::InsufficientRentBalance);
        }
        let existing = parse_spl_token_account(&acc.data)?;
        if existing.state != SplAccountState::Uninitialized {
            return Err(HtlcError::AccountAlreadyInitialized);
        }

        let initialized = SplTokenAccountView {
            mint: mint_meta.key,
            owner: *authority,
            amount: 0,
            delegate: None,
            state: SplAccountState::Initialized,
            is_native: None,
            delegated_amount: 0,
            close_authority: None,
        };
        acc.data.copy_from_slice(&encode_spl_token_account(&initialized));
        Ok(())
    }

    fn spl_transfer(
        &mut self,
        token_program_idx: usize,
        source_idx: usize,
        dest_idx: usize,
        authority_idx: usize,
        amount: u64,
        authority_signer_seeds: Option<&[&[u8]]>,
    ) -> Result<(), HtlcError> {
        let tp_meta = self.meta(token_program_idx)?;
        if tp_meta.key != SPL_TOKEN_PROGRAM_ID {
            return Err(HtlcError::InvalidTokenProgram);
        }
        let src_meta = self.meta(source_idx)?;
        let dst_meta = self.meta(dest_idx)?;
        let auth_meta = self.meta(authority_idx)?;
        if !src_meta.is_writable || !dst_meta.is_writable {
            return Err(HtlcError::AccountNotWritable);
        }
        if src_meta.key == dst_meta.key {
            return Err(HtlcError::DuplicateAccount);
        }

        // Verify authority signature (tx signer OR PDA invoke_signed).
        match authority_signer_seeds {
            None => {
                if !auth_meta.is_signer {
                    return Err(HtlcError::MissingRequiredSignature);
                }
            }
            Some(seeds) => {
                let derived = self.create_program_address(seeds)?;
                if derived != auth_meta.key {
                    return Err(HtlcError::InvalidPda);
                }
            }
        }

        let mut src_view = {
            let src = self
                .rt
                .accounts
                .get(&src_meta.key)
                .ok_or(HtlcError::InvalidAccountCount)?;
            if src.owner != SPL_TOKEN_PROGRAM_ID {
                return Err(HtlcError::InvalidAccountOwner);
            }
            parse_spl_token_account(&src.data)?
        };
        let mut dst_view = {
            let dst = self
                .rt
                .accounts
                .get(&dst_meta.key)
                .ok_or(HtlcError::InvalidAccountCount)?;
            if dst.owner != SPL_TOKEN_PROGRAM_ID {
                return Err(HtlcError::InvalidAccountOwner);
            }
            parse_spl_token_account(&dst.data)?
        };

        if src_view.state == SplAccountState::Frozen || dst_view.state == SplAccountState::Frozen {
            return Err(HtlcError::TokenAccountFrozen);
        }
        if src_view.state != SplAccountState::Initialized
            || dst_view.state != SplAccountState::Initialized
        {
            return Err(HtlcError::InvalidTokenAccountData);
        }
        if src_view.mint != dst_view.mint {
            return Err(HtlcError::TokenAccountMintMismatch);
        }
        if src_view.owner != auth_meta.key {
            return Err(HtlcError::TokenAccountOwnerMismatch);
        }
        if src_view.amount < amount {
            return Err(HtlcError::InsufficientFunds);
        }

        let credited = amount.saturating_sub(self.rt.fee_on_transfer_shortfall);
        src_view.amount -= amount;
        dst_view.amount = dst_view
            .amount
            .checked_add(credited)
            .ok_or(HtlcError::ArithmeticOverflow)?;

        self.rt
            .accounts
            .get_mut(&src_meta.key)
            .unwrap()
            .data
            .copy_from_slice(&encode_spl_token_account(&src_view));
        self.rt
            .accounts
            .get_mut(&dst_meta.key)
            .unwrap()
            .data
            .copy_from_slice(&encode_spl_token_account(&dst_view));
        Ok(())
    }

    fn spl_close_account(
        &mut self,
        token_program_idx: usize,
        account_idx: usize,
        dest_idx: usize,
        authority_idx: usize,
        authority_signer_seeds: &[&[u8]],
    ) -> Result<(), HtlcError> {
        let tp_meta = self.meta(token_program_idx)?;
        if tp_meta.key != SPL_TOKEN_PROGRAM_ID {
            return Err(HtlcError::InvalidTokenProgram);
        }
        let acc_meta = self.meta(account_idx)?;
        let dst_meta = self.meta(dest_idx)?;
        let auth_meta = self.meta(authority_idx)?;
        if !acc_meta.is_writable || !dst_meta.is_writable {
            return Err(HtlcError::AccountNotWritable);
        }
        if acc_meta.key == dst_meta.key {
            return Err(HtlcError::DuplicateAccount);
        }

        let derived = self.create_program_address(authority_signer_seeds)?;
        if derived != auth_meta.key {
            return Err(HtlcError::InvalidPda);
        }

        let (view, acc_lamports) = {
            let acc = self
                .rt
                .accounts
                .get(&acc_meta.key)
                .ok_or(HtlcError::InvalidAccountCount)?;
            if acc.owner != SPL_TOKEN_PROGRAM_ID {
                return Err(HtlcError::InvalidAccountOwner);
            }
            (parse_spl_token_account(&acc.data)?, acc.lamports)
        };

        if view.state == SplAccountState::Uninitialized {
            return Err(HtlcError::InvalidTokenAccountData);
        }
        let expected_auth = view.close_authority.unwrap_or(view.owner);
        if expected_auth != auth_meta.key {
            return Err(HtlcError::TokenAccountOwnerMismatch);
        }
        // Official SPL Token CloseAccount rejects any non-zero token balance!
        if view.amount != 0 {
            return Err(HtlcError::PostTransferBalanceMismatch);
        }

        let dst_lamports = self
            .rt
            .accounts
            .get(&dst_meta.key)
            .ok_or(HtlcError::InvalidAccountCount)?
            .lamports;
        let new_dst = dst_lamports
            .checked_add(acc_lamports)
            .ok_or(HtlcError::ArithmeticOverflow)?;

        {
            let acc = self.rt.accounts.get_mut(&acc_meta.key).unwrap();
            acc.data.fill(0);
            acc.data.clear();
            acc.lamports = 0;
            acc.owner = SYSTEM_PROGRAM_ID;
        }
        self.rt
            .accounts
            .get_mut(&dst_meta.key)
            .unwrap()
            .lamports = new_dst;
        Ok(())
    }

    fn emit_event(&mut self, event: HtlcEvent) {
        self.rt.events.push(event);
    }
}

/// Deterministic non-zero test pubkey helper.
pub fn pk(tag: u8) -> Pubkey {
    let mut k = [tag; 32];
    k[0] = tag.wrapping_add(1);
    k[31] = tag.wrapping_mul(3).wrapping_add(7);
    k
}

/// Deterministic test secret + Poseidon2b `lock_addr`, cross-checked against `equiv_portable::addr`.
pub fn secret_and_lock_addr(seed: u8) -> ([u8; 32], [u8; 32]) {
    let mut secret = [0u8; 32];
    for (i, b) in secret.iter_mut().enumerate() {
        *b = seed.wrapping_mul(37).wrapping_add((i as u8).wrapping_mul(13)).wrapping_add(0x5a);
    }
    let addr_sol = sol_poseidon2b::addr_raw(&secret);
    let addr_ref = equiv_portable::addr(&secret);
    assert_eq!(
        addr_sol, addr_ref,
        "sol_poseidon2b::addr_raw diverged from equiv_portable::addr!"
    );
    (secret, addr_sol)
}

pub fn escrow_rent() -> u64 {
    solana_minimum_balance(LOCK_ACCOUNT_SIZE)
}

pub fn vault_rent() -> u64 {
    solana_minimum_balance(SPL_TOKEN_ACCOUNT_SIZE)
}
