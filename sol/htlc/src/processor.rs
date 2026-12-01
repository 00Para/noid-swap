//! Complete Solana HTLC escrow processor supporting native SOL and SPL Token v1 (USDT/USDC).
//!
//! # Instruction Account Layouts (strictly enforced — exact account counts)
//!
//! - **`InitLock` (Native SOL, `mint == NATIVE_SOL_MINT`) — 3 accounts**:
//!   - `[0]` `sender` (signer, writable)
//!   - `[1]` `escrow_pda` (writable, PDA `[b"htlc_v1", lock_id]`)
//!   - `[2]` `system_program` (`SYSTEM_PROGRAM_ID`)
//!
//! - **`InitLock` (SPL Token v1, `mint != NATIVE_SOL_MINT`) — 7 accounts**:
//!   - `[0]` `sender` (signer, writable)
//!   - `[1]` `escrow_pda` (writable, PDA `[b"htlc_v1", lock_id]`)
//!   - `[2]` `vault_pda` (writable, PDA `[b"vault_v1", lock_id]`)
//!   - `[3]` `sender_token_account` (writable, SPL Token v1 account owned by `sender`)
//!   - `[4]` `mint_account` (readonly, SPL Token v1 mint `== mint`)
//!   - `[5]` `system_program` (`SYSTEM_PROGRAM_ID`)
//!   - `[6]` `token_program` (`SPL_TOKEN_PROGRAM_ID`; Token-2022 rejected)
//!   *(Uses SPL Token `InitializeAccount3`, requiring no Rent sysvar account.)*
//!
//! - **`Claim` (Native SOL) — 2 accounts**:
//!   - `[0]` `receiver` (signer, writable, `== lock.receiver`)
//!   - `[1]` `escrow_pda` (writable)
//!
//! - **`Claim` (SPL Token v1) — 5 accounts**:
//!   - `[0]` `receiver` (signer; readonly allowed, `== lock.receiver`)
//!   - `[1]` `escrow_pda` (writable; receives `vault_pda` close rent so `sender` reclaims both rents on `Close`)
//!   - `[2]` `vault_pda` (writable)
//!   - `[3]` `receiver_token_account` (writable, SPL Token v1 account owned by `receiver`)
//!   - `[4]` `token_program` (`SPL_TOKEN_PROGRAM_ID`; Token-2022 rejected)
//!
//! - **`Refund` (Native SOL) — 2 accounts**:
//!   - `[0]` `sender` (signer, writable, `== lock.sender`)
//!   - `[1]` `escrow_pda` (writable)
//!
//! - **`Refund` (SPL Token v1) — 5 accounts**:
//!   - `[0]` `sender` (signer, writable, `== lock.sender`)
//!   - `[1]` `escrow_pda` (writable)
//!   - `[2]` `vault_pda` (writable)
//!   - `[3]` `sender_token_account` (writable, SPL Token v1 account owned by `sender`)
//!   - `[4]` `token_program` (`SPL_TOKEN_PROGRAM_ID`; Token-2022 rejected)
//!
//! - **`Close` (Native SOL or SPL Token v1) — 2 accounts**:
//!   - `[0]` `sender` (signer, writable, `== lock.sender`)
//!   - `[1]` `escrow_pda` (writable; must be `Claimed` or `Refunded`)

use crate::constants::{
    Pubkey, ESCROW_PDA_SEED, NATIVE_SOL_MINT, SPL_TOKEN_2022_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID,
    SYSTEM_PROGRAM_ID, VAULT_PDA_SEED,
};
use crate::crypto::{compute_lock_id_with, ct_eq32};
use crate::error::HtlcError;
use crate::instruction::HtlcInstruction;
use crate::runtime::{HtlcEvent, SolanaRuntime};
use crate::spl::{
    parse_spl_mint, parse_spl_token_account, SplAccountState, SplTokenAccountView,
    SPL_TOKEN_ACCOUNT_SIZE,
};
use crate::state::{LockAccount, LockStatus, LOCK_ACCOUNT_SIZE};

/// Top-level instruction dispatcher ready for direct invocation from a `pinocchio` or
/// `solana-program` sBPF entrypoint.
pub fn process_instruction<R: SolanaRuntime>(
    rt: &mut R,
    instruction_data: &[u8],
) -> Result<(), HtlcError> {
    match HtlcInstruction::decode(instruction_data)? {
        HtlcInstruction::InitLock {
            receiver,
            mint,
            lock_addr,
            amount,
            timelock,
        } => process_init_lock(rt, receiver, mint, lock_addr, amount, timelock),
        HtlcInstruction::Claim { lock_id, secret } => process_claim(rt, lock_id, secret),
        HtlcInstruction::Refund { lock_id } => process_refund(rt, lock_id),
        HtlcInstruction::Close { lock_id } => process_close(rt, lock_id),
    }
}

#[inline]
fn check_token_program(key: &Pubkey) -> Result<(), HtlcError> {
    if *key == SPL_TOKEN_2022_PROGRAM_ID {
        return Err(HtlcError::Token2022NotSupported);
    }
    if *key != SPL_TOKEN_PROGRAM_ID {
        return Err(HtlcError::InvalidTokenProgram);
    }
    Ok(())
}

#[inline]
fn check_spl_owner(owner: &Pubkey) -> Result<(), HtlcError> {
    if *owner == SPL_TOKEN_2022_PROGRAM_ID {
        return Err(HtlcError::Token2022NotSupported);
    }
    if *owner != SPL_TOKEN_PROGRAM_ID {
        return Err(HtlcError::InvalidAccountOwner);
    }
    Ok(())
}

fn read_initialized_token_account<R: SolanaRuntime>(
    rt: &R,
    idx: usize,
    expected_mint: &Pubkey,
    expected_owner: &Pubkey,
) -> Result<SplTokenAccountView, HtlcError> {
    let view = rt.with_account_data(idx, parse_spl_token_account)?;
    match view.state {
        SplAccountState::Initialized => {}
        SplAccountState::Frozen => return Err(HtlcError::TokenAccountFrozen),
        SplAccountState::Uninitialized => return Err(HtlcError::InvalidTokenAccountData),
    }
    if view.mint != *expected_mint {
        return Err(HtlcError::TokenAccountMintMismatch);
    }
    if view.owner != *expected_owner {
        return Err(HtlcError::TokenAccountOwnerMismatch);
    }
    Ok(view)
}

#[inline(never)]
fn process_init_lock<R: SolanaRuntime>(
    rt: &mut R,
    receiver: Pubkey,
    mint: Pubkey,
    lock_addr: [u8; 32],
    amount: u64,
    timelock: i64,
) -> Result<(), HtlcError> {
    let is_native = mint == NATIVE_SOL_MINT;
    let expected_accounts = if is_native { 3 } else { 7 };
    if rt.account_count() != expected_accounts {
        return Err(HtlcError::InvalidAccountCount);
    }

    let sender = rt.account_meta(0)?;
    let escrow_pda = rt.account_meta(1)?;
    let sys_idx = if is_native { 2 } else { 5 };
    let system_program = rt.account_meta(sys_idx)?;

    if !sender.is_signer {
        return Err(HtlcError::MissingRequiredSignature);
    }
    if !sender.is_writable || !escrow_pda.is_writable {
        return Err(HtlcError::AccountNotWritable);
    }
    if system_program.key != SYSTEM_PROGRAM_ID {
        return Err(HtlcError::InvalidSystemProgram);
    }

    // For SPL locks, reject Token-2022 or wrong token program early and explicitly.
    if !is_native {
        let token_program = rt.account_meta(6)?;
        check_token_program(&token_program.key)?;
    }

    // Parameter validation.
    if amount == 0 {
        return Err(HtlcError::ZeroAmount);
    }
    if ct_eq32(&lock_addr, &[0u8; 32]) {
        return Err(HtlcError::InvalidLockAddr);
    }
    if timelock <= 0 || timelock <= rt.unix_timestamp()? {
        return Err(HtlcError::TimelockNotInFuture);
    }

    let program_id = rt.program_id();
    if sender.key == SYSTEM_PROGRAM_ID
        || receiver == SYSTEM_PROGRAM_ID
        || sender.key == program_id
        || receiver == program_id
        || sender.key == SPL_TOKEN_PROGRAM_ID
        || receiver == SPL_TOKEN_PROGRAM_ID
        || sender.key == SPL_TOKEN_2022_PROGRAM_ID
        || receiver == SPL_TOKEN_2022_PROGRAM_ID
    {
        return Err(HtlcError::InvalidPartyPubkey);
    }
    if sender.key == receiver {
        return Err(HtlcError::SelfSwapNotAllowed);
    }
    if !rt.cluster_policy().is_mint_allowed(&mint) {
        return Err(HtlcError::MintNotAllowed);
    }
    if !is_native && (sender.key == mint || receiver == mint) {
        return Err(HtlcError::InvalidPartyPubkey);
    }

    // Deterministic lock_id and canonical escrow PDA verification.
    let lock_id = compute_lock_id_with(
        |slices| rt.sha256(slices),
        &sender.key,
        &receiver,
        &mint,
        amount,
        &lock_addr,
        timelock,
    );

    let (expected_escrow_pda, escrow_bump) =
        rt.find_program_address(&[ESCROW_PDA_SEED, &lock_id])?;
    if escrow_pda.key != expected_escrow_pda {
        return Err(HtlcError::InvalidPda);
    }
    if sender.key == expected_escrow_pda || receiver == expected_escrow_pda {
        return Err(HtlcError::DuplicateAccount);
    }

    // Anti-reinitialization check on escrow_pda (pre-funded lamports with owner==System and
    // data_len==0 are handled safely via allocate+assign+top-up in `create_pda_account`).
    if escrow_pda.owner == program_id {
        return Err(HtlcError::AccountAlreadyInitialized);
    }
    if escrow_pda.owner != SYSTEM_PROGRAM_ID {
        return Err(HtlcError::InvalidAccountOwner);
    }
    if escrow_pda.data_len != 0 {
        return Err(HtlcError::AccountAlreadyInitialized);
    }

    let rent_lamports = rt.minimum_balance(LOCK_ACCOUNT_SIZE)?;
    let escrow_bump_slice = [escrow_bump];
    let escrow_seeds: [&[u8]; 3] = [ESCROW_PDA_SEED, &lock_id, &escrow_bump_slice];

    let vault_bump = if is_native {
        let rent_topup = rent_lamports.saturating_sub(escrow_pda.lamports);
        let transfer_lamports = amount
            .checked_add(rent_topup)
            .ok_or(HtlcError::ArithmeticOverflow)?;
        let required_final = rent_lamports
            .checked_add(amount)
            .ok_or(HtlcError::ArithmeticOverflow)?;
        let expected_final = escrow_pda
            .lamports
            .checked_add(transfer_lamports)
            .ok_or(HtlcError::ArithmeticOverflow)?;
        if expected_final < required_final {
            return Err(HtlcError::InsufficientRentBalance);
        }
        if sender.lamports < transfer_lamports {
            return Err(HtlcError::InsufficientFunds);
        }

        rt.create_pda_account(
            sys_idx,
            0,
            1,
            transfer_lamports,
            LOCK_ACCOUNT_SIZE,
            &program_id,
            &escrow_seeds,
        )?;

        let escrow_after = rt.account_meta(1)?;
        if escrow_after.owner != program_id
            || escrow_after.data_len != LOCK_ACCOUNT_SIZE
            || escrow_after.lamports < required_final
        {
            return Err(HtlcError::InsufficientRentBalance);
        }
        0u8
    } else {
        let vault_pda = rt.account_meta(2)?;
        let sender_ta = rt.account_meta(3)?;
        let mint_acc = rt.account_meta(4)?;

        if !vault_pda.is_writable || !sender_ta.is_writable {
            return Err(HtlcError::AccountNotWritable);
        }

        // Validate SPL Token v1 mint account.
        if mint_acc.key != mint {
            return Err(HtlcError::InvalidMintAccount);
        }
        if mint_acc.owner == SPL_TOKEN_2022_PROGRAM_ID {
            return Err(HtlcError::Token2022NotSupported);
        }
        if mint_acc.owner != SPL_TOKEN_PROGRAM_ID {
            return Err(HtlcError::InvalidMintAccount);
        }
        let mint_view = rt.with_account_data(4, parse_spl_mint)?;
        if !mint_view.is_initialized {
            return Err(HtlcError::InvalidMintAccountData);
        }

        // Derive canonical vault PDA & check aliasing.
        let (expected_vault_pda, v_bump) = rt.find_program_address(&[VAULT_PDA_SEED, &lock_id])?;
        if vault_pda.key != expected_vault_pda {
            return Err(HtlcError::InvalidPda);
        }
        if vault_pda.key == escrow_pda.key
            || vault_pda.key == sender_ta.key
            || vault_pda.key == sender.key
            || vault_pda.key == receiver
            || vault_pda.key == mint
            || sender_ta.key == escrow_pda.key
            || sender_ta.key == sender.key
            || sender_ta.key == receiver
            || sender_ta.key == mint
        {
            return Err(HtlcError::DuplicateAccount);
        }

        // Anti-reinit check on vault_pda (also resilient to pre-funded lamport griefing).
        if vault_pda.owner == SPL_TOKEN_PROGRAM_ID {
            return Err(HtlcError::AccountAlreadyInitialized);
        }
        if vault_pda.owner != SYSTEM_PROGRAM_ID {
            return Err(HtlcError::InvalidAccountOwner);
        }
        if vault_pda.data_len != 0 {
            return Err(HtlcError::AccountAlreadyInitialized);
        }

        // Validate sender's SPL Token v1 source account.
        check_spl_owner(&sender_ta.owner)?;
        let sender_ta_view = read_initialized_token_account(rt, 3, &mint, &sender.key)?;
        if sender_ta_view.amount < amount {
            return Err(HtlcError::InsufficientFunds);
        }

        // Compute rent top-ups for escrow_pda and vault_pda.
        let escrow_topup = rent_lamports.saturating_sub(escrow_pda.lamports);
        let rent_vault = rt.minimum_balance(SPL_TOKEN_ACCOUNT_SIZE)?;
        let vault_topup = rent_vault.saturating_sub(vault_pda.lamports);
        let total_rent = escrow_topup
            .checked_add(vault_topup)
            .ok_or(HtlcError::ArithmeticOverflow)?;
        if sender.lamports < total_rent {
            return Err(HtlcError::InsufficientFunds);
        }

        // Create escrow_pda and vault_pda.
        rt.create_pda_account(
            sys_idx,
            0,
            1,
            escrow_topup,
            LOCK_ACCOUNT_SIZE,
            &program_id,
            &escrow_seeds,
        )?;

        let vault_bump_slice = [v_bump];
        let vault_seeds: [&[u8]; 3] = [VAULT_PDA_SEED, &lock_id, &vault_bump_slice];
        rt.create_pda_account(
            sys_idx,
            0,
            2,
            vault_topup,
            SPL_TOKEN_ACCOUNT_SIZE,
            &SPL_TOKEN_PROGRAM_ID,
            &vault_seeds,
        )?;

        // Initialize vault_pda as SPL Token v1 account with authority = escrow_pda.
        rt.spl_initialize_account(6, 2, 4, &expected_escrow_pda)?;

        // Verify vault post-init invariants: clean authority, no delegate/close/native, balance == 0.
        let vault_init = read_initialized_token_account(rt, 2, &mint, &expected_escrow_pda)?;
        if vault_init.amount != 0 {
            return Err(HtlcError::PostTransferBalanceMismatch);
        }
        if vault_init.delegate.is_some()
            || vault_init.close_authority.is_some()
            || vault_init.is_native.is_some()
        {
            return Err(HtlcError::UnexpectedTokenAccountAuthority);
        }

        // Transfer SPL tokens from sender_token_account into vault_pda (signed by sender).
        rt.spl_transfer(6, 3, 2, 0, amount, None)?;

        // Strict post-transfer balance & authority verification (defends against fee-on-transfer / hooks).
        let vault_after = read_initialized_token_account(rt, 2, &mint, &expected_escrow_pda)?;
        if vault_after.amount != amount {
            return Err(HtlcError::PostTransferBalanceMismatch);
        }
        if vault_after.delegate.is_some()
            || vault_after.close_authority.is_some()
            || vault_after.is_native.is_some()
        {
            return Err(HtlcError::UnexpectedTokenAccountAuthority);
        }

        v_bump
    };

    let lock = LockAccount {
        status: LockStatus::Open,
        escrow_bump,
        vault_bump,
        lock_id,
        sender: sender.key,
        receiver,
        mint,
        lock_addr,
        amount,
        timelock,
        rent_lamports,
        revealed_secret: [0u8; 32],
    };
    let mut encoded = [0u8; LOCK_ACCOUNT_SIZE];
    lock.encode(&mut encoded);
    rt.write_account_data(1, &encoded)?;

    rt.emit_event(HtlcEvent::Locked {
        lock_id,
        sender: sender.key,
        receiver,
        mint,
        amount,
        lock_addr,
        timelock,
    });
    Ok(())
}

#[inline(never)]
fn process_claim<R: SolanaRuntime>(
    rt: &mut R,
    lock_id: [u8; 32],
    secret: [u8; 32],
) -> Result<(), HtlcError> {
    let count = rt.account_count();
    if count != 2 && count != 5 {
        return Err(HtlcError::InvalidAccountCount);
    }

    let receiver = rt.account_meta(0)?;
    let escrow_pda = rt.account_meta(1)?;

    if !receiver.is_signer {
        return Err(HtlcError::MissingRequiredSignature);
    }
    if !escrow_pda.is_writable {
        return Err(HtlcError::AccountNotWritable);
    }
    if receiver.key == escrow_pda.key {
        return Err(HtlcError::DuplicateAccount);
    }
    if escrow_pda.owner != rt.program_id() {
        return Err(HtlcError::InvalidAccountOwner);
    }

    let mut lock = rt.with_account_data(1, LockAccount::decode)?;
    let is_native = lock.is_native();
    let expected_accounts = if is_native { 2 } else { 5 };
    if count != expected_accounts {
        return Err(HtlcError::InvalidAccountCount);
    }
    // Native SOL Claim credits lamports directly to `receiver`; SPL Claim allows readonly `receiver`
    // signer (supporting gasless/relayed fee-payer transactions).
    if is_native && !receiver.is_writable {
        return Err(HtlcError::AccountNotWritable);
    }

    if !ct_eq32(&lock.lock_id, &lock_id) {
        return Err(HtlcError::LockIdMismatch);
    }

    let escrow_bump_slice = [lock.escrow_bump];
    let escrow_seeds: [&[u8]; 3] = [ESCROW_PDA_SEED, &lock.lock_id, &escrow_bump_slice];
    rt.verify_pda(&escrow_seeds, &escrow_pda.key)?;

    match lock.status {
        LockStatus::Open => {}
        LockStatus::Claimed => return Err(HtlcError::LockAlreadyClaimed),
        LockStatus::Refunded => return Err(HtlcError::LockAlreadyRefunded),
    }

    if receiver.key != lock.receiver {
        return Err(HtlcError::UnauthorizedReceiver);
    }

    // Strict timelock boundary BEFORE Poseidon2b permutation:
    // Claim succeeds ONLY while `unix_timestamp < lock.timelock`.
    if rt.unix_timestamp()? >= lock.timelock {
        return Err(HtlcError::LockExpired);
    }

    // Pre-validate payout accounts & balances BEFORE paying for Poseidon2b or mutating state.
    let (receiver_ta_before_amount, claim_amt) = if is_native {
        let min_rent = rt.minimum_balance(LOCK_ACCOUNT_SIZE)?;
        let required = lock
            .amount
            .checked_add(min_rent)
            .ok_or(HtlcError::ArithmeticOverflow)?;
        if escrow_pda.lamports < required {
            return Err(HtlcError::InsufficientRentBalance);
        }
        receiver
            .lamports
            .checked_add(lock.amount)
            .ok_or(HtlcError::ArithmeticOverflow)?;
        (0u64, 0u64)
    } else {
        let vault_pda = rt.account_meta(2)?;
        let receiver_ta = rt.account_meta(3)?;
        let token_program = rt.account_meta(4)?;

        check_token_program(&token_program.key)?;
        if !vault_pda.is_writable || !receiver_ta.is_writable {
            return Err(HtlcError::AccountNotWritable);
        }

        let vault_bump_slice = [lock.vault_bump];
        let vault_seeds: [&[u8]; 3] = [VAULT_PDA_SEED, &lock.lock_id, &vault_bump_slice];
        rt.verify_pda(&vault_seeds, &vault_pda.key)?;

        if vault_pda.key == receiver_ta.key
            || vault_pda.key == escrow_pda.key
            || vault_pda.key == receiver.key
            || receiver_ta.key == escrow_pda.key
            || receiver_ta.key == receiver.key
        {
            return Err(HtlcError::DuplicateAccount);
        }

        check_spl_owner(&vault_pda.owner)?;
        let vault_view =
            read_initialized_token_account(rt, 2, &lock.mint, &escrow_pda.key)?;
        if vault_view.amount < lock.amount {
            return Err(HtlcError::InsufficientFunds);
        }

        check_spl_owner(&receiver_ta.owner)?;
        let rta_view = read_initialized_token_account(rt, 3, &lock.mint, &lock.receiver)?;

        // Sweep full `vault_view.amount` (>= `lock.amount`) so unsolicited SPL dust donated to
        // `vault_pda` can never strand vault rent or DoS `CloseAccount`.
        let sweep_amt = vault_view.amount;
        rta_view
            .amount
            .checked_add(sweep_amt)
            .ok_or(HtlcError::ArithmeticOverflow)?;
        escrow_pda
            .lamports
            .checked_add(vault_pda.lamports)
            .ok_or(HtlcError::ArithmeticOverflow)?;
        (rta_view.amount, sweep_amt)
    };

    // Fail-fast compute-unit guard before executing the expensive Poseidon2b permutation
    // (catches transactions missing `ComputeBudgetInstruction::set_compute_unit_limit >= 700_000`).
    if let Some(remaining) = rt.remaining_compute_units() {
        if remaining < u64::from(sol_poseidon2b::MIN_CLAIM_COMPUTE_UNITS) {
            return Err(HtlcError::InsufficientComputeUnits);
        }
    }

    // Poseidon2b / ADDRFIX_ preimage verification (constant-time equality).
    let derived = sol_poseidon2b::addr_raw(&secret);
    if !ct_eq32(&derived, &lock.lock_addr) {
        return Err(HtlcError::InvalidSecret);
    }

    // Checks-Effects-Interactions: persist Claimed state & revealed_secret BEFORE payout/CPI.
    lock.status = LockStatus::Claimed;
    lock.revealed_secret = secret;
    let mut encoded = [0u8; LOCK_ACCOUNT_SIZE];
    lock.encode(&mut encoded);
    rt.write_account_data(1, &encoded)?;

    if is_native {
        rt.transfer_owned_lamports(1, 0, lock.amount)?;
    } else {
        rt.spl_transfer(4, 2, 3, 1, claim_amt, Some(&escrow_seeds))?;

        let rta_after = read_initialized_token_account(rt, 3, &lock.mint, &lock.receiver)?;
        let expected_rta = receiver_ta_before_amount
            .checked_add(claim_amt)
            .ok_or(HtlcError::ArithmeticOverflow)?;
        if rta_after.amount != expected_rta {
            return Err(HtlcError::PostTransferBalanceMismatch);
        }

        let vault_after =
            read_initialized_token_account(rt, 2, &lock.mint, &escrow_pda.key)?;
        if vault_after.amount != 0 {
            return Err(HtlcError::PostTransferBalanceMismatch);
        }

        // Always close `vault_pda` rent lamports directly into `escrow_pda`:
        // - Zero vault rent is ever stranded (even if an attacker donated SPL dust to `vault_pda`).
        // - `sender` is not in SPL `Claim` accounts, eliminating sender-executable DoS.
        // - `sender` reclaims 100% of `escrow_pda` + `vault_pda` rent upon calling `Close`.
        rt.spl_close_account(4, 2, 1, 1, &escrow_seeds)?;
    }

    rt.emit_event(HtlcEvent::Claimed {
        lock_id: lock.lock_id,
        receiver: lock.receiver,
        secret,
    });
    Ok(())
}

#[inline(never)]
fn process_refund<R: SolanaRuntime>(
    rt: &mut R,
    lock_id: [u8; 32],
) -> Result<(), HtlcError> {
    let count = rt.account_count();
    if count != 2 && count != 5 {
        return Err(HtlcError::InvalidAccountCount);
    }

    let sender = rt.account_meta(0)?;
    let escrow_pda = rt.account_meta(1)?;

    if !sender.is_signer {
        return Err(HtlcError::MissingRequiredSignature);
    }
    if !sender.is_writable || !escrow_pda.is_writable {
        return Err(HtlcError::AccountNotWritable);
    }
    if sender.key == escrow_pda.key {
        return Err(HtlcError::DuplicateAccount);
    }
    if escrow_pda.owner != rt.program_id() {
        return Err(HtlcError::InvalidAccountOwner);
    }

    let mut lock = rt.with_account_data(1, LockAccount::decode)?;
    let is_native = lock.is_native();
    let expected_accounts = if is_native { 2 } else { 5 };
    if count != expected_accounts {
        return Err(HtlcError::InvalidAccountCount);
    }

    if !ct_eq32(&lock.lock_id, &lock_id) {
        return Err(HtlcError::LockIdMismatch);
    }

    let escrow_bump_slice = [lock.escrow_bump];
    let escrow_seeds: [&[u8]; 3] = [ESCROW_PDA_SEED, &lock.lock_id, &escrow_bump_slice];
    rt.verify_pda(&escrow_seeds, &escrow_pda.key)?;

    match lock.status {
        LockStatus::Open => {}
        LockStatus::Claimed => return Err(HtlcError::LockAlreadyClaimed),
        LockStatus::Refunded => return Err(HtlcError::LockAlreadyRefunded),
    }

    if sender.key != lock.sender {
        return Err(HtlcError::UnauthorizedSender);
    }

    // Strict timelock boundary: Refund succeeds ONLY when `unix_timestamp >= lock.timelock`.
    if rt.unix_timestamp()? < lock.timelock {
        return Err(HtlcError::TimelockNotReached);
    }

    let (sender_ta_before_amount, refund_token_amount) = if is_native {
        let min_rent = rt.minimum_balance(LOCK_ACCOUNT_SIZE)?;
        let required = lock
            .amount
            .checked_add(min_rent)
            .ok_or(HtlcError::ArithmeticOverflow)?;
        if escrow_pda.lamports < required {
            return Err(HtlcError::InsufficientRentBalance);
        }
        sender
            .lamports
            .checked_add(lock.amount)
            .ok_or(HtlcError::ArithmeticOverflow)?;
        (0u64, 0u64)
    } else {
        let vault_pda = rt.account_meta(2)?;
        let sender_ta = rt.account_meta(3)?;
        let token_program = rt.account_meta(4)?;

        check_token_program(&token_program.key)?;
        if !vault_pda.is_writable || !sender_ta.is_writable {
            return Err(HtlcError::AccountNotWritable);
        }

        let vault_bump_slice = [lock.vault_bump];
        let vault_seeds: [&[u8]; 3] = [VAULT_PDA_SEED, &lock.lock_id, &vault_bump_slice];
        rt.verify_pda(&vault_seeds, &vault_pda.key)?;

        if vault_pda.key == sender_ta.key
            || vault_pda.key == escrow_pda.key
            || vault_pda.key == sender.key
            || sender_ta.key == escrow_pda.key
            || sender_ta.key == sender.key
        {
            return Err(HtlcError::DuplicateAccount);
        }

        check_spl_owner(&vault_pda.owner)?;
        let vault_view =
            read_initialized_token_account(rt, 2, &lock.mint, &escrow_pda.key)?;
        if vault_view.amount < lock.amount {
            return Err(HtlcError::InsufficientFunds);
        }

        check_spl_owner(&sender_ta.owner)?;
        let sta_view = read_initialized_token_account(rt, 3, &lock.mint, &lock.sender)?;

        // Return full `vault_view.amount` (principal + any donated dust) when it fits in `u64`,
        // guaranteeing `vault_after.amount == 0` so `spl_close_account` always reclaims vault rent.
        let refund_amt = if sta_view.amount.checked_add(vault_view.amount).is_some() {
            vault_view.amount
        } else {
            sta_view
                .amount
                .checked_add(lock.amount)
                .ok_or(HtlcError::ArithmeticOverflow)?;
            lock.amount
        };
        (sta_view.amount, refund_amt)
    };

    // Checks-Effects-Interactions: persist Refunded state BEFORE payout/CPI.
    lock.status = LockStatus::Refunded;
    let mut encoded = [0u8; LOCK_ACCOUNT_SIZE];
    lock.encode(&mut encoded);
    rt.write_account_data(1, &encoded)?;

    if is_native {
        rt.transfer_owned_lamports(1, 0, lock.amount)?;
    } else {
        rt.spl_transfer(4, 2, 3, 1, refund_token_amount, Some(&escrow_seeds))?;

        let sta_after = read_initialized_token_account(rt, 3, &lock.mint, &lock.sender)?;
        let expected_sta = sender_ta_before_amount
            .checked_add(refund_token_amount)
            .ok_or(HtlcError::ArithmeticOverflow)?;
        if sta_after.amount != expected_sta {
            return Err(HtlcError::PostTransferBalanceMismatch);
        }

        let vault_after =
            read_initialized_token_account(rt, 2, &lock.mint, &escrow_pda.key)?;
        if vault_after.amount == 0 {
            rt.spl_close_account(4, 2, 0, 1, &escrow_seeds)?;
        }
    }

    rt.emit_event(HtlcEvent::Refunded {
        lock_id: lock.lock_id,
        sender: lock.sender,
    });
    Ok(())
}

#[inline(never)]
fn process_close<R: SolanaRuntime>(
    rt: &mut R,
    lock_id: [u8; 32],
) -> Result<(), HtlcError> {
    if rt.account_count() != 2 {
        return Err(HtlcError::InvalidAccountCount);
    }

    let sender = rt.account_meta(0)?;
    let escrow_pda = rt.account_meta(1)?;

    if !sender.is_signer {
        return Err(HtlcError::MissingRequiredSignature);
    }
    if !sender.is_writable || !escrow_pda.is_writable {
        return Err(HtlcError::AccountNotWritable);
    }
    if sender.key == escrow_pda.key {
        return Err(HtlcError::DuplicateAccount);
    }
    if escrow_pda.owner != rt.program_id() {
        return Err(HtlcError::InvalidAccountOwner);
    }

    let lock = rt.with_account_data(1, LockAccount::decode)?;
    if !ct_eq32(&lock.lock_id, &lock_id) {
        return Err(HtlcError::LockIdMismatch);
    }

    let escrow_bump_slice = [lock.escrow_bump];
    let escrow_seeds: [&[u8]; 3] = [ESCROW_PDA_SEED, &lock.lock_id, &escrow_bump_slice];
    rt.verify_pda(&escrow_seeds, &escrow_pda.key)?;

    if sender.key != lock.sender {
        return Err(HtlcError::UnauthorizedSender);
    }

    match lock.status {
        LockStatus::Open => return Err(HtlcError::LockStillOpen),
        LockStatus::Claimed | LockStatus::Refunded => {}
    }

    sender
        .lamports
        .checked_add(escrow_pda.lamports)
        .ok_or(HtlcError::ArithmeticOverflow)?;

    let reclaimed_lamports = rt.close_owned_account(1, 0)?;

    rt.emit_event(HtlcEvent::Closed {
        lock_id: lock.lock_id,
        sender: lock.sender,
        reclaimed_lamports,
    });
    Ok(())
}
