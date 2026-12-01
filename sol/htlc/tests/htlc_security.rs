mod common;

use common::{
    escrow_rent, pk, secret_and_lock_addr, solana_minimum_balance, vault_rent, MockAccount,
    MockSolanaRuntime, TxAccountRef,
};
use sol_htlc::{
    compute_lock_id, encode_spl_mint, encode_spl_token_account, parse_spl_token_account,
    ClusterPolicy, HtlcError, HtlcInstruction, LockAccount, LockStatus, SplAccountState,
    SplMintView, DEVNET_USDC_MINT, MAINNET_USDC_MINT, MAINNET_USDT_MINT, NATIVE_SOL_MINT,
    SPL_MINT_SIZE, SPL_TOKEN_2022_PROGRAM_ID, SPL_TOKEN_ACCOUNT_SIZE, SPL_TOKEN_PROGRAM_ID,
    SYSTEM_PROGRAM_ID,
};

fn encode_ix(ix: HtlcInstruction) -> Vec<u8> {
    let (buf, len) = ix.encode_to_array();
    buf[..len].to_vec()
}

#[test]
fn reinit_blocked_on_open_claimed_and_refunded_escrow() {
    let program_id = pk(100);
    let bob = pk(101);
    let alice = pk(102);
    let (secret, lock_addr) = secret_and_lock_addr(10);
    let now = 1_750_000_000i64;
    let timelock = now + 3_600;
    let amount = 1_000_000_000u64;

    let mut rt = MockSolanaRuntime::new(program_id, ClusterPolicy::Mainnet, now);
    rt.create_wallet(bob, 20_000_000_000);
    rt.create_wallet(alice, 1_000_000_000);

    let (lock_id, escrow_pda) = rt
        .init_native_lock(bob, alice, lock_addr, amount, timelock)
        .unwrap();

    let reinit_ix = encode_ix(HtlcInstruction::InitLock {
        receiver: alice,
        mint: NATIVE_SOL_MINT,
        lock_addr,
        amount,
        timelock,
    });
    let reinit_metas = [
        TxAccountRef::signer_writable(bob),
        TxAccountRef::writable(escrow_pda),
        TxAccountRef::readonly(SYSTEM_PROGRAM_ID),
    ];

    // 1. Re-init while Open
    rt.assert_fails_atomically(&reinit_metas, &reinit_ix, HtlcError::AccountAlreadyInitialized);

    // 2. Re-init while Claimed
    let mut rt_claimed = rt.clone();
    rt_claimed
        .claim_native(alice, escrow_pda, lock_id, secret)
        .unwrap();
    rt_claimed.assert_fails_atomically(
        &reinit_metas,
        &reinit_ix,
        HtlcError::AccountAlreadyInitialized,
    );

    // 3. Re-init while Refunded (timelock moved forward then checked against another attempt;
    //    we test with clock reverted before timelock so timelock check passes and hits anti-reinit!)
    let mut rt_refunded = rt;
    rt_refunded.unix_timestamp = timelock;
    rt_refunded.refund_native(bob, escrow_pda, lock_id).unwrap();
    rt_refunded.unix_timestamp = now;
    rt_refunded.assert_fails_atomically(
        &reinit_metas,
        &reinit_ix,
        HtlcError::AccountAlreadyInitialized,
    );
}

#[test]
fn prefunded_lamport_griefing_before_init_succeeds_cleanly() {
    let program_id = pk(103);
    let bob = pk(104);
    let alice = pk(105);
    let bob_ata = pk(106);
    let alice_ata = pk(107);
    let (secret1, addr1) = secret_and_lock_addr(11);
    let (secret2, addr2) = secret_and_lock_addr(12);
    let (secret3, addr3) = secret_and_lock_addr(13);
    let now = 1_750_000_000i64;
    let timelock = now + 3_600;
    let amount = 1_000_000_000u64;

    let mut rt = MockSolanaRuntime::new(program_id, ClusterPolicy::Mainnet, now);
    rt.create_wallet(bob, 20_000_000_000);
    rt.create_wallet(alice, 0);
    rt.create_spl_mint(MAINNET_USDT_MINT, 6, 10_000_000_000);
    rt.create_spl_token_account(bob_ata, MAINNET_USDT_MINT, bob, 500_000_000);
    rt.create_spl_token_account(alice_ata, MAINNET_USDT_MINT, alice, 0);

    // Case A: Attacker sends 1 lamport to native SOL escrow_pda before InitLock
    let id1 = compute_lock_id(&bob, &alice, &NATIVE_SOL_MINT, amount, &addr1, timelock);
    let (pda1, _) = rt.derive_escrow_pda(&id1);
    rt.set_account(pda1, MockAccount::system(1));

    let bob_before = rt.lamports(&bob);
    let (_, got_pda1) = rt
        .init_native_lock(bob, alice, addr1, amount, timelock)
        .expect("pre-funded 1 lamport must NOT grief InitLock");
    assert_eq!(got_pda1, pda1);
    assert_eq!(rt.lamports(&pda1), amount + escrow_rent());
    assert_eq!(rt.lamports(&bob), bob_before - (amount + escrow_rent() - 1));
    rt.claim_native(alice, pda1, id1, secret1).unwrap();
    assert_eq!(rt.lamports(&alice), amount);
    rt.close_escrow(bob, pda1, id1).unwrap();
    assert_eq!(rt.lamports(&bob), bob_before - amount + 1); // Bob even captures attacker's 1 lamport!

    // Case B: Attacker sends `rent + 50_000` lamports before native SOL InitLock
    let id2 = compute_lock_id(&bob, &alice, &NATIVE_SOL_MINT, amount, &addr2, timelock);
    let (pda2, _) = rt.derive_escrow_pda(&id2);
    let overfund = escrow_rent() + 50_000;
    rt.set_account(pda2, MockAccount::system(overfund));

    let bob_before2 = rt.lamports(&bob);
    rt.init_native_lock(bob, alice, addr2, amount, timelock)
        .expect("over-funded PDA must NOT grief InitLock");
    // Bob pays exact `amount` (rent_topup == 0); PDA holds `overfund + amount`.
    assert_eq!(rt.lamports(&bob), bob_before2 - amount);
    assert_eq!(rt.lamports(&pda2), overfund + amount);
    rt.claim_native(alice, pda2, id2, secret2).unwrap();
    assert_eq!(rt.lamports(&alice), 2 * amount);
    rt.close_escrow(bob, pda2, id2).unwrap();
    assert_eq!(rt.lamports(&bob), bob_before2 - amount + overfund);

    // Case C: Attacker pre-funds BOTH escrow_pda and vault_pda before SPL InitLock
    let spl_amt = 100_000_000u64;
    let id3 = compute_lock_id(&bob, &alice, &MAINNET_USDT_MINT, spl_amt, &addr3, timelock);
    let (pda3, _) = rt.derive_escrow_pda(&id3);
    let (vault3, _) = rt.derive_vault_pda(&id3);
    rt.set_account(pda3, MockAccount::system(777));
    rt.set_account(vault3, MockAccount::system(999));

    rt.init_spl_lock(bob, alice, MAINNET_USDT_MINT, bob_ata, addr3, spl_amt, timelock)
        .expect("pre-funded escrow + vault PDAs must NOT grief SPL InitLock");
    rt.claim_spl(alice, pda3, vault3, alice_ata, id3, secret3)
        .unwrap();
    assert_eq!(rt.token_balance(&alice_ata), spl_amt);
    assert_eq!(rt.lamports(&vault3), 0);
    assert_eq!(rt.lamports(&pda3), escrow_rent() + vault_rent());
    rt.close_escrow(bob, pda3, id3).unwrap();
}

#[test]
fn unsolicited_lamports_and_spl_dust_after_init_never_dos_claim_or_refund() {
    let program_id = pk(108);
    let bob = pk(109);
    let alice = pk(110);
    let bob_ata = pk(111);
    let alice_ata = pk(112);
    let (s_sol, a_sol) = secret_and_lock_addr(14);
    let (s_spl_claim, a_spl_claim) = secret_and_lock_addr(15);
    let (_s_spl_ref, a_spl_ref) = secret_and_lock_addr(16);

    let now = 1_750_000_000i64;
    let timelock = now + 3_600;

    let mut rt = MockSolanaRuntime::new(program_id, ClusterPolicy::Mainnet, now);
    rt.create_wallet(bob, 20_000_000_000);
    rt.create_wallet(alice, 1_000_000_000);
    rt.create_spl_mint(MAINNET_USDT_MINT, 6, 10_000_000_000);
    rt.create_spl_token_account(bob_ata, MAINNET_USDT_MINT, bob, 1_000_000_000);
    rt.create_spl_token_account(alice_ata, MAINNET_USDT_MINT, alice, 0);

    // 1. Extra lamports donated to Native SOL escrow_pda AFTER InitLock
    let sol_amt = 1_000_000_000u64;
    let (id_sol, pda_sol) = rt
        .init_native_lock(bob, alice, a_sol, sol_amt, timelock)
        .unwrap();
    rt.accounts.get_mut(&pda_sol).unwrap().lamports += 123_456;

    rt.claim_native(alice, pda_sol, id_sol, s_sol).unwrap();
    assert_eq!(rt.lamports(&alice), 1_000_000_000 + sol_amt);
    let bob_pre_close = rt.lamports(&bob);
    rt.close_escrow(bob, pda_sol, id_sol).unwrap();
    // Bob reclaims rent + attacker's donated 123_456 lamports
    assert_eq!(rt.lamports(&bob), bob_pre_close + escrow_rent() + 123_456);

    // 2. Unsolicited SPL dust (1 micro-USDT) donated to vault_pda AFTER InitLock ->
    //    Claim sweeps dust, closes vault_pda into escrow_pda, and strands ZERO rent!
    let spl_amt = 200_000_000u64;
    let bob_sol_before_c = rt.lamports(&bob);
    let (id_c, pda_c, vault_c) = rt
        .init_spl_lock(
            bob,
            alice,
            MAINNET_USDT_MINT,
            bob_ata,
            a_spl_claim,
            spl_amt,
            timelock,
        )
        .unwrap();
    // Simulate attacker transferring 1 micro-USDT directly to vault_c
    {
        let vacc = rt.accounts.get_mut(&vault_c).unwrap();
        let mut view = parse_spl_token_account(&vacc.data).unwrap();
        view.amount += 1;
        vacc.data = encode_spl_token_account(&view).to_vec();
    }
    rt.claim_spl(alice, pda_c, vault_c, alice_ata, id_c, s_spl_claim)
        .expect("SPL dust donated to vault MUST NOT DoS Alice's Claim!");
    // Alice sweeps lock.amount + 1 micro-USDT; revealed_secret persisted; vault_c closed into pda_c!
    assert_eq!(rt.token_balance(&alice_ata), spl_amt + 1);
    assert_eq!(rt.read_lock(&pda_c).revealed_secret, s_spl_claim);
    assert_eq!(rt.lamports(&vault_c), 0);
    assert!(!rt.accounts.contains_key(&vault_c));
    assert_eq!(rt.lamports(&pda_c), escrow_rent() + vault_rent());
    rt.close_escrow(bob, pda_c, id_c).unwrap();
    // Bob reclaims 100% of escrow_rent + vault_rent (zero lamports stranded!)
    assert_eq!(rt.lamports(&bob), bob_sol_before_c);

    // 3. Unsolicited SPL dust donated to vault_pda AFTER InitLock -> Refund sweeps dust & closes vault!
    let (id_r, pda_r, vault_r) = rt
        .init_spl_lock(
            bob,
            alice,
            MAINNET_USDT_MINT,
            bob_ata,
            a_spl_ref,
            spl_amt,
            timelock,
        )
        .unwrap();
    {
        let vacc = rt.accounts.get_mut(&vault_r).unwrap();
        let mut view = parse_spl_token_account(&vacc.data).unwrap();
        view.amount += 7;
        vacc.data = encode_spl_token_account(&view).to_vec();
    }
    let bob_ta_before = rt.token_balance(&bob_ata);
    let bob_sol_before = rt.lamports(&bob);
    rt.unix_timestamp = timelock;
    rt.refund_spl(bob, pda_r, vault_r, bob_ata, id_r)
        .expect("SPL Refund sweeps dust and closes vault cleanly");
    assert_eq!(rt.token_balance(&bob_ata), bob_ta_before + spl_amt + 7);
    assert_eq!(rt.lamports(&vault_r), 0);
    assert_eq!(rt.lamports(&bob), bob_sol_before + vault_rent());
    rt.close_escrow(bob, pda_r, id_r).unwrap();
}

#[test]
fn wrong_preimage_rejected_atomically() {
    let program_id = pk(120);
    let bob = pk(121);
    let alice = pk(122);
    let (secret, lock_addr) = secret_and_lock_addr(20);
    let now = 1_750_000_000i64;
    let timelock = now + 3_600;

    let mut rt = MockSolanaRuntime::new(program_id, ClusterPolicy::Mainnet, now);
    rt.create_wallet(bob, 5_000_000_000);
    rt.create_wallet(alice, 0);
    let (lock_id, escrow_pda) = rt
        .init_native_lock(bob, alice, lock_addr, 1_000_000_000, timelock)
        .unwrap();

    let metas = [
        TxAccountRef::signer_writable(alice),
        TxAccountRef::writable(escrow_pda),
    ];

    // All-zero secret
    rt.assert_fails_atomically(
        &metas,
        &encode_ix(HtlcInstruction::Claim {
            lock_id,
            secret: [0u8; 32],
        }),
        HtlcError::InvalidSecret,
    );

    // 1-bit flip in first, middle, and last byte
    for byte_idx in [0usize, 15, 31] {
        let mut bad = secret;
        bad[byte_idx] ^= 1;
        rt.assert_fails_atomically(
            &metas,
            &encode_ix(HtlcInstruction::Claim {
                lock_id,
                secret: bad,
            }),
            HtlcError::InvalidSecret,
        );
    }

    // Valid secret still succeeds afterwards
    rt.claim_native(alice, escrow_pda, lock_id, secret).unwrap();
}

#[test]
fn strict_timelock_boundaries_and_state_machine_transitions() {
    let program_id = pk(130);
    let bob = pk(131);
    let alice = pk(132);
    let (secret, lock_addr) = secret_and_lock_addr(21);
    let now = 1_750_000_000i64;
    let timelock = now + 100;

    let mut rt = MockSolanaRuntime::new(program_id, ClusterPolicy::Mainnet, now);
    rt.create_wallet(bob, 10_000_000_000);
    rt.create_wallet(alice, 0);

    let (lock_id, escrow_pda) = rt
        .init_native_lock(bob, alice, lock_addr, 1_000_000_000, timelock)
        .unwrap();

    let claim_metas = [
        TxAccountRef::signer_writable(alice),
        TxAccountRef::writable(escrow_pda),
    ];
    let claim_ix = encode_ix(HtlcInstruction::Claim { lock_id, secret });
    let refund_metas = [
        TxAccountRef::signer_writable(bob),
        TxAccountRef::writable(escrow_pda),
    ];
    let refund_ix = encode_ix(HtlcInstruction::Refund { lock_id });

    // Refund at `t == timelock - 1` FAILS
    rt.unix_timestamp = timelock - 1;
    rt.assert_fails_atomically(&refund_metas, &refund_ix, HtlcError::TimelockNotReached);

    // Claim at `t == timelock` FAILS (LockExpired)
    rt.unix_timestamp = timelock;
    rt.assert_fails_atomically(&claim_metas, &claim_ix, HtlcError::LockExpired);

    // Claim at `t == timelock + 1` FAILS (LockExpired)
    rt.unix_timestamp = timelock + 1;
    rt.assert_fails_atomically(&claim_metas, &claim_ix, HtlcError::LockExpired);

    // Branch 1: Claim at `t == timelock - 1` SUCCEEDS, then double-claim & refund-after-claim FAIL
    let mut rt_claim = rt.clone();
    rt_claim.unix_timestamp = timelock - 1;
    rt_claim.execute(&claim_metas, &claim_ix).unwrap();
    rt_claim.assert_fails_atomically(&claim_metas, &claim_ix, HtlcError::LockAlreadyClaimed);
    rt_claim.unix_timestamp = timelock + 10;
    rt_claim.assert_fails_atomically(&refund_metas, &refund_ix, HtlcError::LockAlreadyClaimed);

    // Branch 2: Refund at `t == timelock` SUCCEEDS, then double-refund & claim-after-refund FAIL
    let mut rt_refund = rt;
    rt_refund.unix_timestamp = timelock;
    rt_refund.execute(&refund_metas, &refund_ix).unwrap();
    rt_refund.assert_fails_atomically(&refund_metas, &refund_ix, HtlcError::LockAlreadyRefunded);
    rt_refund.unix_timestamp = timelock - 1;
    rt_refund.assert_fails_atomically(&claim_metas, &claim_ix, HtlcError::LockAlreadyRefunded);
}

#[test]
fn close_access_control_and_double_close_protection() {
    let program_id = pk(140);
    let bob = pk(141);
    let alice = pk(142);
    let attacker = pk(143);
    let (secret, lock_addr) = secret_and_lock_addr(22);
    let now = 1_750_000_000i64;
    let timelock = now + 3_600;

    let mut rt = MockSolanaRuntime::new(program_id, ClusterPolicy::Mainnet, now);
    rt.create_wallet(bob, 5_000_000_000);
    rt.create_wallet(alice, 0);
    rt.create_wallet(attacker, 0);

    let (lock_id, escrow_pda) = rt
        .init_native_lock(bob, alice, lock_addr, 1_000_000_000, timelock)
        .unwrap();
    let close_ix = encode_ix(HtlcInstruction::Close { lock_id });

    // Close while Open MUST FAIL
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(bob),
            TxAccountRef::writable(escrow_pda),
        ],
        &close_ix,
        HtlcError::LockStillOpen,
    );

    // Alice claims
    rt.claim_native(alice, escrow_pda, lock_id, secret).unwrap();

    // Alice (receiver) CANNOT close (protects revealed_secret until Bob reads it!)
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(alice),
            TxAccountRef::writable(escrow_pda),
        ],
        &close_ix,
        HtlcError::UnauthorizedSender,
    );

    // Third-party attacker CANNOT close
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(attacker),
            TxAccountRef::writable(escrow_pda),
        ],
        &close_ix,
        HtlcError::UnauthorizedSender,
    );

    // Missing signer flag on Bob fails
    rt.assert_fails_atomically(
        &[
            TxAccountRef::writable(bob),
            TxAccountRef::writable(escrow_pda),
        ],
        &close_ix,
        HtlcError::MissingRequiredSignature,
    );

    // Bob closes once -> succeeds
    rt.close_escrow(bob, escrow_pda, lock_id).unwrap();

    // Bob closing twice MUST FAIL
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(bob),
            TxAccountRef::writable(escrow_pda),
        ],
        &close_ix,
        HtlcError::InvalidAccountOwner,
    );
}

#[test]
fn signer_writable_and_account_substitution_attacks() {
    let program_id = pk(150);
    let evil_program = pk(151);
    let bob = pk(152);
    let alice = pk(153);
    let attacker = pk(154);
    let bob_ata = pk(155);
    let alice_ata = pk(156);
    let attacker_ata = pk(157);
    let alice_usdc_ata = pk(158);
    let (secret, lock_addr) = secret_and_lock_addr(23);
    let now = 1_750_000_000i64;
    let timelock = now + 3_600;
    let amount = 50_000_000u64;

    let mut rt = MockSolanaRuntime::new(program_id, ClusterPolicy::Mainnet, now);
    rt.create_wallet(bob, 10_000_000_000);
    rt.create_wallet(alice, 1_000_000_000);
    rt.create_wallet(attacker, 1_000_000_000);
    rt.create_spl_mint(MAINNET_USDT_MINT, 6, 10_000_000_000);
    rt.create_spl_mint(MAINNET_USDC_MINT, 6, 10_000_000_000);
    rt.create_spl_token_account(bob_ata, MAINNET_USDT_MINT, bob, 500_000_000);
    rt.create_spl_token_account(alice_ata, MAINNET_USDT_MINT, alice, 0);
    rt.create_spl_token_account(attacker_ata, MAINNET_USDT_MINT, attacker, 0);
    rt.create_spl_token_account(alice_usdc_ata, MAINNET_USDC_MINT, alice, 0);

    let lock_id = compute_lock_id(&bob, &alice, &MAINNET_USDT_MINT, amount, &lock_addr, timelock);
    let (escrow_pda, escrow_bump) = rt.derive_escrow_pda(&lock_id);
    let (vault_pda, vault_bump) = rt.derive_vault_pda(&lock_id);
    let wrong_pda = pk(199);

    let init_ix = encode_ix(HtlcInstruction::InitLock {
        receiver: alice,
        mint: MAINNET_USDT_MINT,
        lock_addr,
        amount,
        timelock,
    });

    // InitLock without sender signature
    rt.assert_fails_atomically(
        &[
            TxAccountRef::writable(bob),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(bob_ata),
            TxAccountRef::readonly(MAINNET_USDT_MINT),
            TxAccountRef::readonly(SYSTEM_PROGRAM_ID),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &init_ix,
        HtlcError::MissingRequiredSignature,
    );

    // InitLock with readonly escrow_pda
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(bob),
            TxAccountRef::readonly(escrow_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(bob_ata),
            TxAccountRef::readonly(MAINNET_USDT_MINT),
            TxAccountRef::readonly(SYSTEM_PROGRAM_ID),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &init_ix,
        HtlcError::AccountNotWritable,
    );

    // InitLock with wrong system_program
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(bob),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(bob_ata),
            TxAccountRef::readonly(MAINNET_USDT_MINT),
            TxAccountRef::readonly(evil_program),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &init_ix,
        HtlcError::InvalidSystemProgram,
    );

    // InitLock with wrong escrow_pda
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(bob),
            TxAccountRef::writable(wrong_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(bob_ata),
            TxAccountRef::readonly(MAINNET_USDT_MINT),
            TxAccountRef::readonly(SYSTEM_PROGRAM_ID),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &init_ix,
        HtlcError::InvalidPda,
    );

    // InitLock with wrong vault_pda
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(bob),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(wrong_pda),
            TxAccountRef::writable(bob_ata),
            TxAccountRef::readonly(MAINNET_USDT_MINT),
            TxAccountRef::readonly(SYSTEM_PROGRAM_ID),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &init_ix,
        HtlcError::InvalidPda,
    );

    // Legitimately initialize the SPL USDT lock
    rt.init_spl_lock(
        bob,
        alice,
        MAINNET_USDT_MINT,
        bob_ata,
        lock_addr,
        amount,
        timelock,
    )
    .unwrap();

    let claim_ix = encode_ix(HtlcInstruction::Claim { lock_id, secret });

    // Claim without receiver signer
    rt.assert_fails_atomically(
        &[
            TxAccountRef::readonly(alice),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(alice_ata),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &claim_ix,
        HtlcError::MissingRequiredSignature,
    );

    // Claim signed by sender (Bob) or attacker
    for bad_signer in [bob, attacker] {
        rt.assert_fails_atomically(
            &[
                TxAccountRef::signer_readonly(bad_signer),
                TxAccountRef::writable(escrow_pda),
                TxAccountRef::writable(vault_pda),
                TxAccountRef::writable(alice_ata),
                TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
            ],
            &claim_ix,
            HtlcError::UnauthorizedReceiver,
        );
    }

    // Legacy 6-account SPL Claim (extra account / spoofed close-rent destination) rejected
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_readonly(alice),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(alice_ata),
            TxAccountRef::writable(attacker),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &claim_ix,
        HtlcError::InvalidAccountCount,
    );

    // Claim with receiver_token_account owned by attacker
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_readonly(alice),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(attacker_ata),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &claim_ix,
        HtlcError::TokenAccountOwnerMismatch,
    );

    // Claim with receiver_token_account of wrong mint (USDC instead of USDT)
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_readonly(alice),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(alice_usdc_ata),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &claim_ix,
        HtlcError::TokenAccountMintMismatch,
    );

    // Claim with receiver_token_account aliased to vault_pda
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_readonly(alice),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &claim_ix,
        HtlcError::DuplicateAccount,
    );

    // Claim with wrong vault_pda
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_readonly(alice),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(wrong_pda),
            TxAccountRef::writable(alice_ata),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &claim_ix,
        HtlcError::InvalidPda,
    );

    // Claim with wrong lock_id in instruction vs LockAccount
    let mut bad_lock_id = lock_id;
    bad_lock_id[0] ^= 1;
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_readonly(alice),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(alice_ata),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &encode_ix(HtlcInstruction::Claim {
            lock_id: bad_lock_id,
            secret,
        }),
        HtlcError::LockIdMismatch,
    );

    // Fake escrow_pda owned by evil_program containing forged valid `N1DHTLC1` bytes!
    let fake_escrow = pk(188);
    let forged = LockAccount {
        status: LockStatus::Open,
        escrow_bump,
        vault_bump,
        lock_id,
        sender: bob,
        receiver: alice,
        mint: MAINNET_USDT_MINT,
        lock_addr,
        amount,
        timelock,
        rent_lamports: escrow_rent(),
        revealed_secret: [0u8; 32],
    };
    rt.set_account(
        fake_escrow,
        MockAccount {
            owner: evil_program,
            lamports: escrow_rent(),
            data: forged.to_bytes().to_vec(),
            executable: false,
        },
    );
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_readonly(alice),
            TxAccountRef::writable(fake_escrow),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(alice_ata),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &claim_ix,
        HtlcError::InvalidAccountOwner,
    );

    // Refund signed by Alice or attacker fails
    rt.unix_timestamp = timelock;
    let refund_ix = encode_ix(HtlcInstruction::Refund { lock_id });
    for bad_sender in [alice, attacker] {
        rt.assert_fails_atomically(
            &[
                TxAccountRef::signer_writable(bad_sender),
                TxAccountRef::writable(escrow_pda),
                TxAccountRef::writable(vault_pda),
                TxAccountRef::writable(bob_ata),
                TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
            ],
            &refund_ix,
            HtlcError::UnauthorizedSender,
        );
    }
}

#[test]
fn token_2022_rejected_on_init_claim_and_refund() {
    let program_id = pk(160);
    let bob = pk(161);
    let alice = pk(162);
    let bob_ata = pk(163);
    let alice_ata = pk(164);
    let (secret, lock_addr) = secret_and_lock_addr(24);
    let now = 1_750_000_000i64;
    let timelock = now + 3_600;
    let amount = 10_000_000u64;

    let mut rt = MockSolanaRuntime::new(program_id, ClusterPolicy::Mainnet, now);
    rt.create_wallet(bob, 10_000_000_000);
    rt.create_wallet(alice, 1_000_000_000);
    rt.create_spl_mint(MAINNET_USDT_MINT, 6, 10_000_000_000);
    rt.create_spl_token_account(bob_ata, MAINNET_USDT_MINT, bob, 100_000_000);
    rt.create_spl_token_account(alice_ata, MAINNET_USDT_MINT, alice, 0);

    let lock_id = compute_lock_id(&bob, &alice, &MAINNET_USDT_MINT, amount, &lock_addr, timelock);
    let (escrow_pda, _) = rt.derive_escrow_pda(&lock_id);
    let (vault_pda, _) = rt.derive_vault_pda(&lock_id);

    // 1. Token-2022 passed as token_program on InitLock -> Token2022NotSupported
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(bob),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(bob_ata),
            TxAccountRef::readonly(MAINNET_USDT_MINT),
            TxAccountRef::readonly(SYSTEM_PROGRAM_ID),
            TxAccountRef::readonly(SPL_TOKEN_2022_PROGRAM_ID),
        ],
        &encode_ix(HtlcInstruction::InitLock {
            receiver: alice,
            mint: MAINNET_USDT_MINT,
            lock_addr,
            amount,
            timelock,
        }),
        HtlcError::Token2022NotSupported,
    );

    // Arbitrary fake token_program on InitLock -> InvalidTokenProgram
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(bob),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(bob_ata),
            TxAccountRef::readonly(MAINNET_USDT_MINT),
            TxAccountRef::readonly(SYSTEM_PROGRAM_ID),
            TxAccountRef::readonly(pk(250)),
        ],
        &encode_ix(HtlcInstruction::InitLock {
            receiver: alice,
            mint: MAINNET_USDT_MINT,
            lock_addr,
            amount,
            timelock,
        }),
        HtlcError::InvalidTokenProgram,
    );

    // Legitimately init lock using SPL Token v1
    rt.init_spl_lock(
        bob,
        alice,
        MAINNET_USDT_MINT,
        bob_ata,
        lock_addr,
        amount,
        timelock,
    )
    .unwrap();

    // 2. Token-2022 passed as token_program on Claim -> Token2022NotSupported
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_readonly(alice),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(alice_ata),
            TxAccountRef::readonly(SPL_TOKEN_2022_PROGRAM_ID),
        ],
        &encode_ix(HtlcInstruction::Claim { lock_id, secret }),
        HtlcError::Token2022NotSupported,
    );

    // 3. Token-2022 passed as token_program on Refund -> Token2022NotSupported
    rt.unix_timestamp = timelock;
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(bob),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(bob_ata),
            TxAccountRef::readonly(SPL_TOKEN_2022_PROGRAM_ID),
        ],
        &encode_ix(HtlcInstruction::Refund { lock_id }),
        HtlcError::Token2022NotSupported,
    );

    // 4. Token-2022 owned mint rejected even under Custom policy
    let t22_mint = pk(169);
    let mut rt_custom = MockSolanaRuntime::new(
        program_id,
        ClusterPolicy::Custom {
            extra_allowed_mint: Some(t22_mint),
        },
        now,
    );
    rt_custom.create_wallet(bob, 10_000_000_000);
    rt_custom.set_account(
        t22_mint,
        MockAccount {
            owner: SPL_TOKEN_2022_PROGRAM_ID,
            lamports: solana_minimum_balance(SPL_MINT_SIZE),
            data: encode_spl_mint(&SplMintView {
                mint_authority: None,
                supply: 1_000_000,
                decimals: 6,
                is_initialized: true,
                freeze_authority: None,
            })
            .to_vec(),
            executable: false,
        },
    );
    rt_custom.create_spl_token_account(bob_ata, t22_mint, bob, amount);
    let t22_id = compute_lock_id(&bob, &alice, &t22_mint, amount, &lock_addr, timelock);
    let (t22_escrow, _) = rt_custom.derive_escrow_pda(&t22_id);
    let (t22_vault, _) = rt_custom.derive_vault_pda(&t22_id);
    rt_custom.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(bob),
            TxAccountRef::writable(t22_escrow),
            TxAccountRef::writable(t22_vault),
            TxAccountRef::writable(bob_ata),
            TxAccountRef::readonly(t22_mint),
            TxAccountRef::readonly(SYSTEM_PROGRAM_ID),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &encode_ix(HtlcInstruction::InitLock {
            receiver: alice,
            mint: t22_mint,
            lock_addr,
            amount,
            timelock,
        }),
        HtlcError::Token2022NotSupported,
    );
}

#[test]
fn frozen_token_accounts_rejected_across_init_claim_and_refund() {
    let program_id = pk(170);
    let bob = pk(171);
    let alice = pk(172);
    let bob_ata = pk(173);
    let alice_ata = pk(174);
    let (secret, lock_addr) = secret_and_lock_addr(25);
    let now = 1_750_000_000i64;
    let timelock = now + 3_600;
    let amount = 25_000_000u64;

    let mut rt = MockSolanaRuntime::new(program_id, ClusterPolicy::Mainnet, now);
    rt.create_wallet(bob, 10_000_000_000);
    rt.create_wallet(alice, 1_000_000_000);
    rt.create_spl_mint(MAINNET_USDT_MINT, 6, 10_000_000_000);
    rt.create_spl_token_account_with_state(
        bob_ata,
        MAINNET_USDT_MINT,
        bob,
        100_000_000,
        SplAccountState::Frozen,
    );
    rt.create_spl_token_account(alice_ata, MAINNET_USDT_MINT, alice, 0);

    let lock_id = compute_lock_id(&bob, &alice, &MAINNET_USDT_MINT, amount, &lock_addr, timelock);
    let (escrow_pda, _) = rt.derive_escrow_pda(&lock_id);
    let (vault_pda, _) = rt.derive_vault_pda(&lock_id);

    // 1. Frozen sender_token_account on InitLock
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(bob),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(bob_ata),
            TxAccountRef::readonly(MAINNET_USDT_MINT),
            TxAccountRef::readonly(SYSTEM_PROGRAM_ID),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &encode_ix(HtlcInstruction::InitLock {
            receiver: alice,
            mint: MAINNET_USDT_MINT,
            lock_addr,
            amount,
            timelock,
        }),
        HtlcError::TokenAccountFrozen,
    );

    // Unfreeze Bob's ATA and initialize lock
    rt.create_spl_token_account(bob_ata, MAINNET_USDT_MINT, bob, 100_000_000);
    rt.init_spl_lock(
        bob,
        alice,
        MAINNET_USDT_MINT,
        bob_ata,
        lock_addr,
        amount,
        timelock,
    )
    .unwrap();

    // 2. Frozen receiver_token_account on Claim
    let mut rt_frozen_rta = rt.clone();
    rt_frozen_rta.create_spl_token_account_with_state(
        alice_ata,
        MAINNET_USDT_MINT,
        alice,
        0,
        SplAccountState::Frozen,
    );
    rt_frozen_rta.assert_fails_atomically(
        &[
            TxAccountRef::signer_readonly(alice),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(alice_ata),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &encode_ix(HtlcInstruction::Claim { lock_id, secret }),
        HtlcError::TokenAccountFrozen,
    );

    // 3. Frozen vault_pda on Claim
    let mut rt_frozen_vault = rt.clone();
    {
        let vacc = rt_frozen_vault.accounts.get_mut(&vault_pda).unwrap();
        let mut view = parse_spl_token_account(&vacc.data).unwrap();
        view.state = SplAccountState::Frozen;
        vacc.data = encode_spl_token_account(&view).to_vec();
    }
    rt_frozen_vault.assert_fails_atomically(
        &[
            TxAccountRef::signer_readonly(alice),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(alice_ata),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &encode_ix(HtlcInstruction::Claim { lock_id, secret }),
        HtlcError::TokenAccountFrozen,
    );

    // 4. Frozen sender_token_account on Refund
    let mut rt_frozen_sta = rt;
    rt_frozen_sta.unix_timestamp = timelock;
    rt_frozen_sta.create_spl_token_account_with_state(
        bob_ata,
        MAINNET_USDT_MINT,
        bob,
        75_000_000,
        SplAccountState::Frozen,
    );
    rt_frozen_sta.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(bob),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(bob_ata),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &encode_ix(HtlcInstruction::Refund { lock_id }),
        HtlcError::TokenAccountFrozen,
    );
}

#[test]
fn fee_on_transfer_balance_mismatch_rejected_atomically() {
    let program_id = pk(180);
    let bob = pk(181);
    let alice = pk(182);
    let bob_ata = pk(183);
    let alice_ata = pk(184);
    let (secret, lock_addr) = secret_and_lock_addr(26);
    let now = 1_750_000_000i64;
    let timelock = now + 3_600;
    let amount = 50_000_000u64;

    let mut rt = MockSolanaRuntime::new(program_id, ClusterPolicy::Mainnet, now);
    rt.create_wallet(bob, 10_000_000_000);
    rt.create_wallet(alice, 1_000_000_000);
    rt.create_spl_mint(MAINNET_USDT_MINT, 6, 10_000_000_000);
    rt.create_spl_token_account(bob_ata, MAINNET_USDT_MINT, bob, 200_000_000);
    rt.create_spl_token_account(alice_ata, MAINNET_USDT_MINT, alice, 0);

    let lock_id = compute_lock_id(&bob, &alice, &MAINNET_USDT_MINT, amount, &lock_addr, timelock);
    let (escrow_pda, _) = rt.derive_escrow_pda(&lock_id);
    let (vault_pda, _) = rt.derive_vault_pda(&lock_id);

    // 1. Shortfall on InitLock rejected & rolled back atomically
    rt.fee_on_transfer_shortfall = 1;
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(bob),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(bob_ata),
            TxAccountRef::readonly(MAINNET_USDT_MINT),
            TxAccountRef::readonly(SYSTEM_PROGRAM_ID),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &encode_ix(HtlcInstruction::InitLock {
            receiver: alice,
            mint: MAINNET_USDT_MINT,
            lock_addr,
            amount,
            timelock,
        }),
        HtlcError::PostTransferBalanceMismatch,
    );

    // Turn off shortfall, InitLock cleanly
    rt.fee_on_transfer_shortfall = 0;
    rt.init_spl_lock(
        bob,
        alice,
        MAINNET_USDT_MINT,
        bob_ata,
        lock_addr,
        amount,
        timelock,
    )
    .unwrap();

    // 2. Shortfall on Claim rejected & rolled back atomically
    rt.fee_on_transfer_shortfall = 1;
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_readonly(alice),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(alice_ata),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &encode_ix(HtlcInstruction::Claim { lock_id, secret }),
        HtlcError::PostTransferBalanceMismatch,
    );

    // 3. Shortfall on Refund rejected & rolled back atomically
    rt.unix_timestamp = timelock;
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(bob),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(bob_ata),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &encode_ix(HtlcInstruction::Refund { lock_id }),
        HtlcError::PostTransferBalanceMismatch,
    );
}

#[test]
fn invalid_parameters_mints_and_exact_account_counts() {
    let program_id = pk(190);
    let bob = pk(191);
    let alice = pk(192);
    let bob_ata = pk(193);
    let alice_ata = pk(194);
    let unknown_mint = pk(195);
    let (secret, lock_addr) = secret_and_lock_addr(27);
    let now = 1_750_000_000i64;
    let timelock = now + 3_600;

    let mut rt = MockSolanaRuntime::new(program_id, ClusterPolicy::Mainnet, now);
    rt.create_wallet(bob, 10_000_000_000);
    rt.create_wallet(alice, 1_000_000_000);
    rt.create_spl_mint(MAINNET_USDT_MINT, 6, 10_000_000_000);
    rt.create_spl_mint(unknown_mint, 6, 10_000_000_000);
    rt.create_spl_token_account(bob_ata, MAINNET_USDT_MINT, bob, 100_000_000);
    rt.create_spl_token_account(alice_ata, MAINNET_USDT_MINT, alice, 0);

    // Zero amount
    assert_eq!(
        rt.init_native_lock(bob, alice, lock_addr, 0, timelock),
        Err(HtlcError::ZeroAmount)
    );
    // Zero lock_addr
    assert_eq!(
        rt.init_native_lock(bob, alice, [0u8; 32], 1_000, timelock),
        Err(HtlcError::InvalidLockAddr)
    );
    // Self-swap
    assert_eq!(
        rt.init_native_lock(bob, bob, lock_addr, 1_000, timelock),
        Err(HtlcError::SelfSwapNotAllowed)
    );
    // Reserved pubkeys (SYSTEM_PROGRAM_ID, program_id, mint)
    assert_eq!(
        rt.init_native_lock(bob, SYSTEM_PROGRAM_ID, lock_addr, 1_000, timelock),
        Err(HtlcError::InvalidPartyPubkey)
    );
    assert_eq!(
        rt.init_native_lock(bob, program_id, lock_addr, 1_000, timelock),
        Err(HtlcError::InvalidPartyPubkey)
    );
    assert_eq!(
        rt.init_spl_lock(
            bob,
            MAINNET_USDT_MINT,
            MAINNET_USDT_MINT,
            bob_ata,
            lock_addr,
            1_000,
            timelock
        ),
        Err(HtlcError::InvalidPartyPubkey)
    );
    // Timelock <= now or <= 0
    assert_eq!(
        rt.init_native_lock(bob, alice, lock_addr, 1_000, now),
        Err(HtlcError::TimelockNotInFuture)
    );
    assert_eq!(
        rt.init_native_lock(bob, alice, lock_addr, 1_000, now - 1),
        Err(HtlcError::TimelockNotInFuture)
    );
    assert_eq!(
        rt.init_native_lock(bob, alice, lock_addr, 1_000, 0),
        Err(HtlcError::TimelockNotInFuture)
    );
    let mut neg_clock = rt.clone();
    neg_clock.unix_timestamp = -200;
    assert_eq!(
        neg_clock.init_native_lock(bob, alice, lock_addr, 1_000, -100),
        Err(HtlcError::TimelockNotInFuture)
    );

    // Unallowlisted SPL mint under Mainnet policy
    assert_eq!(
        rt.init_spl_lock(bob, alice, unknown_mint, bob_ata, lock_addr, 1_000, timelock),
        Err(HtlcError::MintNotAllowed)
    );
    assert_eq!(
        rt.init_spl_lock(
            bob,
            alice,
            DEVNET_USDC_MINT,
            bob_ata,
            lock_addr,
            1_000,
            timelock
        ),
        Err(HtlcError::MintNotAllowed)
    );

    // Insufficient SOL / SPL funds
    assert_eq!(
        rt.init_native_lock(bob, alice, lock_addr, 99_000_000_000, timelock),
        Err(HtlcError::InsufficientFunds)
    );
    assert_eq!(
        rt.init_spl_lock(
            bob,
            alice,
            MAINNET_USDT_MINT,
            bob_ata,
            lock_addr,
            999_000_000,
            timelock
        ),
        Err(HtlcError::InsufficientFunds)
    );

    // Exact account count rejections (too few & too many across all 4 instructions)
    let (id_sol, pda_sol) = rt
        .init_native_lock(bob, alice, lock_addr, 1_000_000, timelock)
        .unwrap();
    let (id_spl, pda_spl, vault_spl) = rt
        .init_spl_lock(
            bob,
            alice,
            MAINNET_USDT_MINT,
            bob_ata,
            lock_addr,
            1_000_000,
            timelock,
        )
        .unwrap();

    // Native InitLock with 2 or 4 accounts
    let init_sol_ix = encode_ix(HtlcInstruction::InitLock {
        receiver: alice,
        mint: NATIVE_SOL_MINT,
        lock_addr,
        amount: 500,
        timelock,
    });
    rt.assert_fails_atomically(
        &[TxAccountRef::signer_writable(bob), TxAccountRef::writable(pda_sol)],
        &init_sol_ix,
        HtlcError::InvalidAccountCount,
    );
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(bob),
            TxAccountRef::writable(pda_sol),
            TxAccountRef::readonly(SYSTEM_PROGRAM_ID),
            TxAccountRef::readonly(alice),
        ],
        &init_sol_ix,
        HtlcError::InvalidAccountCount,
    );

    // SPL InitLock with 6 or 8 accounts
    let init_spl_ix = encode_ix(HtlcInstruction::InitLock {
        receiver: alice,
        mint: MAINNET_USDT_MINT,
        lock_addr,
        amount: 500,
        timelock,
    });
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(bob),
            TxAccountRef::writable(pda_spl),
            TxAccountRef::writable(vault_spl),
            TxAccountRef::writable(bob_ata),
            TxAccountRef::readonly(MAINNET_USDT_MINT),
            TxAccountRef::readonly(SYSTEM_PROGRAM_ID),
        ],
        &init_spl_ix,
        HtlcError::InvalidAccountCount,
    );
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(bob),
            TxAccountRef::writable(pda_spl),
            TxAccountRef::writable(vault_spl),
            TxAccountRef::writable(bob_ata),
            TxAccountRef::readonly(MAINNET_USDT_MINT),
            TxAccountRef::readonly(SYSTEM_PROGRAM_ID),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
            TxAccountRef::readonly(alice),
        ],
        &init_spl_ix,
        HtlcError::InvalidAccountCount,
    );

    // Claim: Native SOL passed 5 accounts (SPL layout), 6 accounts (legacy), 1 or 3 -> InvalidAccountCount
    let claim_sol_ix = encode_ix(HtlcInstruction::Claim {
        lock_id: id_sol,
        secret,
    });
    rt.assert_fails_atomically(
        &[TxAccountRef::signer_writable(alice)],
        &claim_sol_ix,
        HtlcError::InvalidAccountCount,
    );
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(alice),
            TxAccountRef::writable(pda_sol),
            TxAccountRef::readonly(SYSTEM_PROGRAM_ID),
        ],
        &claim_sol_ix,
        HtlcError::InvalidAccountCount,
    );
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(alice),
            TxAccountRef::writable(pda_sol),
            TxAccountRef::writable(vault_spl),
            TxAccountRef::writable(alice_ata),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &claim_sol_ix,
        HtlcError::InvalidAccountCount,
    );
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(alice),
            TxAccountRef::writable(pda_sol),
            TxAccountRef::writable(vault_spl),
            TxAccountRef::writable(alice_ata),
            TxAccountRef::writable(bob),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &claim_sol_ix,
        HtlcError::InvalidAccountCount,
    );

    // Claim: SPL passed 2 accounts (Native layout) or 6 accounts (legacy) -> InvalidAccountCount
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(alice),
            TxAccountRef::writable(pda_spl),
        ],
        &encode_ix(HtlcInstruction::Claim {
            lock_id: id_spl,
            secret,
        }),
        HtlcError::InvalidAccountCount,
    );
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_readonly(alice),
            TxAccountRef::writable(pda_spl),
            TxAccountRef::writable(vault_spl),
            TxAccountRef::writable(alice_ata),
            TxAccountRef::writable(bob),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &encode_ix(HtlcInstruction::Claim {
            lock_id: id_spl,
            secret,
        }),
        HtlcError::InvalidAccountCount,
    );

    // Refund: Native passed 5 accounts, SPL passed 2 accounts -> InvalidAccountCount
    rt.unix_timestamp = timelock;
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(bob),
            TxAccountRef::writable(pda_sol),
            TxAccountRef::writable(vault_spl),
            TxAccountRef::writable(bob_ata),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &encode_ix(HtlcInstruction::Refund { lock_id: id_sol }),
        HtlcError::InvalidAccountCount,
    );
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(bob),
            TxAccountRef::writable(pda_spl),
        ],
        &encode_ix(HtlcInstruction::Refund { lock_id: id_spl }),
        HtlcError::InvalidAccountCount,
    );

    // Close: 1 or 3 accounts -> InvalidAccountCount
    let close_ix = encode_ix(HtlcInstruction::Close { lock_id: id_sol });
    rt.assert_fails_atomically(
        &[TxAccountRef::signer_writable(bob)],
        &close_ix,
        HtlcError::InvalidAccountCount,
    );
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(bob),
            TxAccountRef::writable(pda_sol),
            TxAccountRef::readonly(SYSTEM_PROGRAM_ID),
        ],
        &close_ix,
        HtlcError::InvalidAccountCount,
    );

    // Uninitialized SPL Mint account rejected on InitLock
    let mut rt_bad_mint = MockSolanaRuntime::new(program_id, ClusterPolicy::Mainnet, now);
    rt_bad_mint.create_wallet(bob, 10_000_000_000);
    rt_bad_mint.set_account(
        MAINNET_USDT_MINT,
        MockAccount {
            owner: SPL_TOKEN_PROGRAM_ID,
            lamports: solana_minimum_balance(SPL_MINT_SIZE),
            data: encode_spl_mint(&SplMintView {
                mint_authority: None,
                supply: 0,
                decimals: 6,
                is_initialized: false,
                freeze_authority: None,
            })
            .to_vec(),
            executable: false,
        },
    );
    rt_bad_mint.create_spl_token_account(bob_ata, MAINNET_USDT_MINT, bob, 10_000);
    assert_eq!(
        rt_bad_mint.init_spl_lock(
            bob,
            alice,
            MAINNET_USDT_MINT,
            bob_ata,
            lock_addr,
            1_000,
            timelock
        ),
        Err(HtlcError::InvalidMintAccountData)
    );
    // Sanity check rent constant matches exact Solana rent formula
    assert_eq!(escrow_rent(), (128 + 228) * 3480 * 2);
    assert_eq!(vault_rent(), (128 + SPL_TOKEN_ACCOUNT_SIZE as u64) * 3480 * 2);
}

#[test]
fn spl_timelock_boundaries_wrong_secret_and_close_forgeries() {
    let program_id = pk(210);
    let evil_program = pk(211);
    let bob = pk(212);
    let alice = pk(213);
    let bob_ata = pk(214);
    let alice_ata = pk(215);
    let (secret, lock_addr) = secret_and_lock_addr(30);
    let now = 1_750_000_000i64;
    let timelock = now + 500;
    let amount = 100_000_000u64;

    let mut rt = MockSolanaRuntime::new(program_id, ClusterPolicy::Mainnet, now);
    rt.create_wallet(bob, 10_000_000_000);
    rt.create_wallet(alice, 1_000_000_000);
    rt.create_spl_mint(MAINNET_USDC_MINT, 6, 10_000_000_000);
    rt.create_spl_token_account(bob_ata, MAINNET_USDC_MINT, bob, 500_000_000);
    rt.create_spl_token_account(alice_ata, MAINNET_USDC_MINT, alice, 0);

    let (lock_id, escrow_pda, vault_pda) = rt
        .init_spl_lock(
            bob,
            alice,
            MAINNET_USDC_MINT,
            bob_ata,
            lock_addr,
            amount,
            timelock,
        )
        .unwrap();

    let claim_metas = [
        TxAccountRef::signer_readonly(alice),
        TxAccountRef::writable(escrow_pda),
        TxAccountRef::writable(vault_pda),
        TxAccountRef::writable(alice_ata),
        TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
    ];
    let refund_metas = [
        TxAccountRef::signer_writable(bob),
        TxAccountRef::writable(escrow_pda),
        TxAccountRef::writable(vault_pda),
        TxAccountRef::writable(bob_ata),
        TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
    ];

    // Wrong preimage on SPL Claim -> InvalidSecret
    let mut bad_secret = secret;
    bad_secret[16] ^= 0x80;
    rt.assert_fails_atomically(
        &claim_metas,
        &encode_ix(HtlcInstruction::Claim {
            lock_id,
            secret: bad_secret,
        }),
        HtlcError::InvalidSecret,
    );

    // SPL Refund at `t == timelock - 1` -> TimelockNotReached
    rt.unix_timestamp = timelock - 1;
    rt.assert_fails_atomically(
        &refund_metas,
        &encode_ix(HtlcInstruction::Refund { lock_id }),
        HtlcError::TimelockNotReached,
    );

    // SPL Claim at `t == timelock` -> LockExpired (even with valid secret!)
    rt.unix_timestamp = timelock;
    rt.assert_fails_atomically(
        &claim_metas,
        &encode_ix(HtlcInstruction::Claim { lock_id, secret }),
        HtlcError::LockExpired,
    );

    // SPL Refund aliased sender_token_account == vault_pda -> DuplicateAccount
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(bob),
            TxAccountRef::writable(escrow_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::writable(vault_pda),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &encode_ix(HtlcInstruction::Refund { lock_id }),
        HtlcError::DuplicateAccount,
    );

    // SPL Claim at `t == timelock - 1` succeeds; double-claim & refund-after-claim fail
    let mut rt_claim = rt.clone();
    rt_claim.unix_timestamp = timelock - 1;
    rt_claim
        .claim_spl(alice, escrow_pda, vault_pda, alice_ata, lock_id, secret)
        .unwrap();
    rt_claim.assert_fails_atomically(
        &claim_metas,
        &encode_ix(HtlcInstruction::Claim { lock_id, secret }),
        HtlcError::LockAlreadyClaimed,
    );
    rt_claim.unix_timestamp = timelock;
    rt_claim.assert_fails_atomically(
        &refund_metas,
        &encode_ix(HtlcInstruction::Refund { lock_id }),
        HtlcError::LockAlreadyClaimed,
    );

    // Close with wrong lock_id -> LockIdMismatch
    let mut wrong_id = lock_id;
    wrong_id[31] ^= 1;
    rt_claim.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(bob),
            TxAccountRef::writable(escrow_pda),
        ],
        &encode_ix(HtlcInstruction::Close { lock_id: wrong_id }),
        HtlcError::LockIdMismatch,
    );

    // Close with forged escrow owned by evil_program -> InvalidAccountOwner
    let fake_escrow = pk(219);
    let mut fake_data = rt_claim.account(&escrow_pda).data;
    rt_claim.set_account(
        fake_escrow,
        MockAccount {
            owner: evil_program,
            lamports: escrow_rent(),
            data: std::mem::take(&mut fake_data),
            executable: false,
        },
    );
    rt_claim.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(bob),
            TxAccountRef::writable(fake_escrow),
        ],
        &encode_ix(HtlcInstruction::Close { lock_id }),
        HtlcError::InvalidAccountOwner,
    );

    // SPL Refund at `t == timelock` succeeds; double-refund & claim-after-refund fail
    let mut rt_ref = rt;
    rt_ref.unix_timestamp = timelock;
    rt_ref
        .refund_spl(bob, escrow_pda, vault_pda, bob_ata, lock_id)
        .unwrap();
    rt_ref.assert_fails_atomically(
        &refund_metas,
        &encode_ix(HtlcInstruction::Refund { lock_id }),
        HtlcError::LockAlreadyRefunded,
    );
    rt_ref.unix_timestamp = timelock - 1;
    rt_ref.assert_fails_atomically(
        &claim_metas,
        &encode_ix(HtlcInstruction::Claim { lock_id, secret }),
        HtlcError::LockAlreadyRefunded,
    );
}

// ------------------------------------------------------------------ Audit regression tests (HIGH-1..LOW-4)

#[test]
fn spl_dust_griefing_on_claim_sweeps_all_tokens_and_strands_zero_rent() {
    let program_id = pk(220);
    let bob = pk(221);
    let alice = pk(222);
    let bob_ata = pk(223);
    let alice_ata = pk(224);
    let (secret, lock_addr) = secret_and_lock_addr(41);
    let now = 1_750_000_000i64;
    let timelock = now + 3_600;
    let amount = 100_000_000u64; // 100 USDT
    let bob_sol_start = 10_000_000_000u64;

    let mut rt = MockSolanaRuntime::new(program_id, ClusterPolicy::Mainnet, now);
    rt.create_wallet(bob, bob_sol_start);
    rt.create_wallet(alice, 1_000_000_000);
    rt.create_spl_mint(MAINNET_USDT_MINT, 6, 10_000_000_000);
    rt.create_spl_token_account(bob_ata, MAINNET_USDT_MINT, bob, 500_000_000);
    rt.create_spl_token_account(alice_ata, MAINNET_USDT_MINT, alice, 10_000);

    let (lock_id, escrow_pda, vault_pda) = rt
        .init_spl_lock(
            bob,
            alice,
            MAINNET_USDT_MINT,
            bob_ata,
            lock_addr,
            amount,
            timelock,
        )
        .unwrap();

    // Attacker donates 7 micro-USDT directly to vault_pda after InitLock.
    {
        let vacc = rt.accounts.get_mut(&vault_pda).unwrap();
        let mut view = parse_spl_token_account(&vacc.data).unwrap();
        view.amount += 7;
        vacc.data = encode_spl_token_account(&view).to_vec();
    }
    assert_eq!(rt.token_balance(&vault_pda), amount + 7);

    // Alice's Claim sweeps `lock.amount + 7` to receiver_ta and closes vault_pda into escrow_pda.
    rt.claim_spl(alice, escrow_pda, vault_pda, alice_ata, lock_id, secret)
        .expect("SPL Claim must sweep donated dust and close vault_pda into escrow_pda");

    assert_eq!(rt.token_balance(&alice_ata), 10_000 + amount + 7);
    assert_eq!(rt.lamports(&vault_pda), 0);
    assert!(!rt.accounts.contains_key(&vault_pda));
    assert_eq!(rt.lamports(&escrow_pda), escrow_rent() + vault_rent());
    assert_eq!(rt.read_lock(&escrow_pda).revealed_secret, secret);

    // Bob calls Close and recovers 100% of `escrow_rent + vault_rent` (4,517,040 lamports; 0 stranded!).
    rt.close_escrow(bob, escrow_pda, lock_id)
        .expect("Bob closes escrow_pda and recovers both rents");
    assert_eq!(escrow_rent() + vault_rent(), 4_517_040);
    assert_eq!(rt.lamports(&bob), bob_sol_start);
    assert_eq!(rt.lamports(&escrow_pda), 0);
}

#[test]
fn malicious_sender_upgraded_to_executable_cannot_dos_spl_claim() {
    let program_id = pk(225);
    let bob = pk(226);
    let alice = pk(227);
    let bob_ata = pk(228);
    let alice_ata = pk(229);
    let (secret, lock_addr) = secret_and_lock_addr(42);
    let now = 1_750_000_000i64;
    let timelock = now + 3_600;
    let amount = 50_000_000u64;

    let mut rt = MockSolanaRuntime::new(program_id, ClusterPolicy::Mainnet, now);
    rt.create_wallet(bob, 10_000_000_000);
    rt.create_wallet(alice, 1_000_000_000);
    rt.create_spl_mint(MAINNET_USDC_MINT, 6, 10_000_000_000);
    rt.create_spl_token_account(bob_ata, MAINNET_USDC_MINT, bob, 200_000_000);
    rt.create_spl_token_account(alice_ata, MAINNET_USDC_MINT, alice, 0);

    let (lock_id, escrow_pda, vault_pda) = rt
        .init_spl_lock(
            bob,
            alice,
            MAINNET_USDC_MINT,
            bob_ata,
            lock_addr,
            amount,
            timelock,
        )
        .unwrap();

    // Malicious sender upgrades their own address to an executable program account!
    rt.set_executable(bob, true);

    // Sanity check: our Solana runtime sanitizer rejects any tx trying to mark `bob` writable.
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(bob),
            TxAccountRef::writable(escrow_pda),
        ],
        &encode_ix(HtlcInstruction::Close { lock_id }),
        HtlcError::AccountNotWritable,
    );

    // Alice's SPL Claim DOES NOT reference `sender`, so it succeeds completely unhindered!
    rt.claim_spl(alice, escrow_pda, vault_pda, alice_ata, lock_id, secret)
        .expect("SPL Claim must succeed even if sender became executable");
    assert_eq!(rt.token_balance(&alice_ata), amount);
    assert_eq!(rt.lamports(&vault_pda), 0);
    assert!(!rt.accounts.contains_key(&vault_pda));
    assert_eq!(rt.lamports(&escrow_pda), escrow_rent() + vault_rent());
    assert_eq!(rt.read_lock(&escrow_pda).status, LockStatus::Claimed);
    assert_eq!(rt.read_lock(&escrow_pda).revealed_secret, secret);
}

#[test]
fn readonly_receiver_signer_allowed_on_spl_claim_and_rejected_on_native_claim() {
    let program_id = pk(230);
    let bob = pk(231);
    let alice = pk(232);
    let bob_ata = pk(233);
    let alice_ata = pk(234);
    let (s_sol, a_sol) = secret_and_lock_addr(43);
    let (s_spl1, a_spl1) = secret_and_lock_addr(44);
    let (s_spl2, a_spl2) = secret_and_lock_addr(45);
    let now = 1_750_000_000i64;
    let timelock = now + 3_600;

    let mut rt = MockSolanaRuntime::new(program_id, ClusterPolicy::Mainnet, now);
    rt.create_wallet(bob, 10_000_000_000);
    rt.create_wallet(alice, 1_000_000_000);
    rt.create_spl_mint(MAINNET_USDT_MINT, 6, 10_000_000_000);
    rt.create_spl_token_account(bob_ata, MAINNET_USDT_MINT, bob, 500_000_000);
    rt.create_spl_token_account(alice_ata, MAINNET_USDT_MINT, alice, 0);

    // 1. Native SOL Claim with readonly receiver signer MUST FAIL with AccountNotWritable
    let (id_sol, pda_sol) = rt
        .init_native_lock(bob, alice, a_sol, 1_000_000_000, timelock)
        .unwrap();
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_readonly(alice),
            TxAccountRef::writable(pda_sol),
        ],
        &encode_ix(HtlcInstruction::Claim {
            lock_id: id_sol,
            secret: s_sol,
        }),
        HtlcError::AccountNotWritable,
    );
    // Writable receiver signer succeeds on Native SOL Claim
    rt.claim_native(alice, pda_sol, id_sol, s_sol).unwrap();

    // 2. SPL Claim with readonly receiver signer (gasless/relayed fee-payer tx) SUCCEEDS
    let (id_spl1, pda_spl1, vault_spl1) = rt
        .init_spl_lock(bob, alice, MAINNET_USDT_MINT, bob_ata, a_spl1, 10_000_000, timelock)
        .unwrap();
    rt.execute(
        &[
            TxAccountRef::signer_readonly(alice),
            TxAccountRef::writable(pda_spl1),
            TxAccountRef::writable(vault_spl1),
            TxAccountRef::writable(alice_ata),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &encode_ix(HtlcInstruction::Claim {
            lock_id: id_spl1,
            secret: s_spl1,
        }),
    )
    .expect("SPL Claim with readonly receiver signer must succeed");
    assert_eq!(rt.token_balance(&alice_ata), 10_000_000);

    // 3. SPL Claim with writable receiver signer (receiver is also fee payer) ALSO SUCCEEDS
    let (id_spl2, pda_spl2, vault_spl2) = rt
        .init_spl_lock(bob, alice, MAINNET_USDT_MINT, bob_ata, a_spl2, 20_000_000, timelock)
        .unwrap();
    rt.execute(
        &[
            TxAccountRef::signer_writable(alice),
            TxAccountRef::writable(pda_spl2),
            TxAccountRef::writable(vault_spl2),
            TxAccountRef::writable(alice_ata),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &encode_ix(HtlcInstruction::Claim {
            lock_id: id_spl2,
            secret: s_spl2,
        }),
    )
    .expect("SPL Claim with writable receiver signer must also succeed");
    assert_eq!(rt.token_balance(&alice_ata), 30_000_000);
}

#[test]
fn claim_fail_fast_insufficient_compute_units_guard() {
    let program_id = pk(235);
    let bob = pk(236);
    let alice = pk(237);
    let bob_ata = pk(238);
    let alice_ata = pk(239);
    let (s_sol, a_sol) = secret_and_lock_addr(46);
    let (s_spl, a_spl) = secret_and_lock_addr(47);
    let now = 1_750_000_000i64;
    let timelock = now + 3_600;

    let mut rt = MockSolanaRuntime::new(program_id, ClusterPolicy::Mainnet, now);
    rt.create_wallet(bob, 10_000_000_000);
    rt.create_wallet(alice, 1_000_000_000);
    rt.create_spl_mint(MAINNET_USDC_MINT, 6, 10_000_000_000);
    rt.create_spl_token_account(bob_ata, MAINNET_USDC_MINT, bob, 100_000_000);
    rt.create_spl_token_account(alice_ata, MAINNET_USDC_MINT, alice, 0);

    let (id_sol, pda_sol) = rt
        .init_native_lock(bob, alice, a_sol, 1_000_000_000, timelock)
        .unwrap();
    let (id_spl, pda_spl, vault_spl) = rt
        .init_spl_lock(bob, alice, MAINNET_USDC_MINT, bob_ata, a_spl, 50_000_000, timelock)
        .unwrap();

    // Below MIN_CLAIM_COMPUTE_UNITS (600_000): fail fast with InsufficientComputeUnits (0x6056)
    rt.remaining_compute_units = Some(u64::from(sol_poseidon2b::MIN_CLAIM_COMPUTE_UNITS) - 1);
    assert_eq!(rt.remaining_compute_units, Some(599_999));

    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(alice),
            TxAccountRef::writable(pda_sol),
        ],
        &encode_ix(HtlcInstruction::Claim {
            lock_id: id_sol,
            secret: s_sol,
        }),
        HtlcError::InsufficientComputeUnits,
    );
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_readonly(alice),
            TxAccountRef::writable(pda_spl),
            TxAccountRef::writable(vault_spl),
            TxAccountRef::writable(alice_ata),
            TxAccountRef::readonly(SPL_TOKEN_PROGRAM_ID),
        ],
        &encode_ix(HtlcInstruction::Claim {
            lock_id: id_spl,
            secret: s_spl,
        }),
        HtlcError::InsufficientComputeUnits,
    );

    // At exact MIN_CLAIM_COMPUTE_UNITS (600_000): both Native SOL and SPL Claims succeed!
    rt.remaining_compute_units = Some(u64::from(sol_poseidon2b::MIN_CLAIM_COMPUTE_UNITS));
    assert_eq!(rt.remaining_compute_units, Some(600_000));
    rt.claim_native(alice, pda_sol, id_sol, s_sol)
        .expect("Native SOL Claim at 600_000 CUs must succeed");
    rt.claim_spl(alice, pda_spl, vault_spl, alice_ata, id_spl, s_spl)
        .expect("SPL Claim at 600_000 CUs must succeed");
}

#[test]
fn native_sol_claim_enforces_rent_exemption_floor_for_zero_lamport_receiver() {
    let program_id = pk(240);
    let bob = pk(241);
    let fresh_alice_low = pk(242);
    let fresh_alice_ok = pk(243);
    let (s_low, a_low) = secret_and_lock_addr(48);
    let (s_ok, a_ok) = secret_and_lock_addr(49);
    let now = 1_750_000_000i64;
    let timelock = now + 3_600;
    let min_zero_byte_rent = solana_minimum_balance(0);
    assert_eq!(min_zero_byte_rent, 890_880);

    let mut rt = MockSolanaRuntime::new(program_id, ClusterPolicy::Mainnet, now);
    rt.create_wallet(bob, 10_000_000_000);
    // fresh_alice_low and fresh_alice_ok start with 0 lamports!

    // 1. Lock of 890_879 lamports (< 890_880) to a fresh 0-lamport receiver:
    //    InitLock succeeds (escrow_pda is rent-exempt), but Claim fails Solana's post-tx
    //    rent-exemption check atomically!
    let (id_low, pda_low) = rt
        .init_native_lock(bob, fresh_alice_low, a_low, min_zero_byte_rent - 1, timelock)
        .unwrap();
    rt.assert_fails_atomically(
        &[
            TxAccountRef::signer_writable(fresh_alice_low),
            TxAccountRef::writable(pda_low),
        ],
        &encode_ix(HtlcInstruction::Claim {
            lock_id: id_low,
            secret: s_low,
        }),
        HtlcError::InsufficientFunds,
    );

    // 2. Lock of exactly 890_880 lamports (== solana_minimum_balance(0)) to a fresh 0-lamport
    //    receiver succeeds cleanly!
    let (id_ok, pda_ok) = rt
        .init_native_lock(bob, fresh_alice_ok, a_ok, min_zero_byte_rent, timelock)
        .unwrap();
    rt.claim_native(fresh_alice_ok, pda_ok, id_ok, s_ok)
        .expect("Claim of >= 890_880 lamports to 0-lamport receiver must satisfy rent floor");
    assert_eq!(rt.lamports(&fresh_alice_ok), min_zero_byte_rent);
}

#[test]
fn sysvar_unavailable_propagates_cleanly() {
    let program_id = pk(244);
    let bob = pk(245);
    let alice = pk(246);
    let (secret, lock_addr) = secret_and_lock_addr(50);
    let now = 1_750_000_000i64;
    let timelock = now + 3_600;

    let mut rt = MockSolanaRuntime::new(program_id, ClusterPolicy::Mainnet, now);
    rt.create_wallet(bob, 10_000_000_000);
    rt.create_wallet(alice, 1_000_000_000);

    // Clock sysvar unavailable on InitLock
    rt.clock_sysvar_unavailable = true;
    assert_eq!(
        rt.init_native_lock(bob, alice, lock_addr, 1_000_000_000, timelock),
        Err(HtlcError::SysvarUnavailable)
    );
    rt.clock_sysvar_unavailable = false;

    // Rent sysvar unavailable on InitLock
    rt.rent_sysvar_unavailable = true;
    assert_eq!(
        rt.init_native_lock(bob, alice, lock_addr, 1_000_000_000, timelock),
        Err(HtlcError::SysvarUnavailable)
    );
    rt.rent_sysvar_unavailable = false;

    // Initialize lock, then verify Clock & Rent sysvar failures on Claim and Refund
    let (lock_id, escrow_pda) = rt
        .init_native_lock(bob, alice, lock_addr, 1_000_000_000, timelock)
        .unwrap();

    rt.clock_sysvar_unavailable = true;
    assert_eq!(
        rt.claim_native(alice, escrow_pda, lock_id, secret),
        Err(HtlcError::SysvarUnavailable)
    );
    assert_eq!(
        rt.refund_native(bob, escrow_pda, lock_id),
        Err(HtlcError::SysvarUnavailable)
    );
    rt.clock_sysvar_unavailable = false;

    rt.rent_sysvar_unavailable = true;
    assert_eq!(
        rt.claim_native(alice, escrow_pda, lock_id, secret),
        Err(HtlcError::SysvarUnavailable)
    );
    rt.unix_timestamp = timelock;
    assert_eq!(
        rt.refund_native(bob, escrow_pda, lock_id),
        Err(HtlcError::SysvarUnavailable)
    );
}
