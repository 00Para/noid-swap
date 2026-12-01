mod common;

use common::{escrow_rent, pk, secret_and_lock_addr, vault_rent, MockSolanaRuntime};
use sol_htlc::{
    ClusterPolicy, HtlcError, HtlcEvent, LockStatus, DEVNET_USDC_MINT, MAINNET_USDC_MINT,
    MAINNET_USDT_MINT, NATIVE_SOL_MINT, SYSTEM_PROGRAM_ID,
};

#[test]
fn native_sol_init_claim_close_full_lifecycle() {
    let program_id = pk(1);
    let bob = pk(10); // sender (locks SOL)
    let alice = pk(20); // receiver (reveals Parano1d secret, claims SOL)
    let (secret, lock_addr) = secret_and_lock_addr(1);

    let now = 1_750_000_000i64;
    let timelock = now + 3_600;
    let amount = 2_500_000_000u64; // 2.5 SOL
    let bob_start = 10_000_000_000u64;
    let alice_start = 1_000_000_000u64;

    let mut rt = MockSolanaRuntime::new(program_id, ClusterPolicy::Mainnet, now);
    rt.create_wallet(bob, bob_start);
    rt.create_wallet(alice, alice_start);

    // 1. Bob InitLock
    let (lock_id, escrow_pda) = rt
        .init_native_lock(bob, alice, lock_addr, amount, timelock)
        .expect("InitLock native SOL");

    let rent = escrow_rent();
    assert_eq!(rt.lamports(&bob), bob_start - amount - rent);
    assert_eq!(rt.lamports(&escrow_pda), amount + rent);

    let lock = rt.read_lock(&escrow_pda);
    assert_eq!(lock.status, LockStatus::Open);
    assert_eq!(lock.lock_id, lock_id);
    assert_eq!(lock.sender, bob);
    assert_eq!(lock.receiver, alice);
    assert_eq!(lock.mint, NATIVE_SOL_MINT);
    assert_eq!(lock.lock_addr, lock_addr);
    assert_eq!(lock.amount, amount);
    assert_eq!(lock.timelock, timelock);
    assert_eq!(lock.rent_lamports, rent);
    assert_eq!(lock.vault_bump, 0);
    assert_eq!(lock.revealed_secret, [0u8; 32]);

    assert_eq!(
        rt.events.last(),
        Some(&HtlcEvent::Locked {
            lock_id,
            sender: bob,
            receiver: alice,
            mint: NATIVE_SOL_MINT,
            amount,
            lock_addr,
            timelock,
        })
    );

    // 2. Alice Claims at `timelock - 1`
    rt.unix_timestamp = timelock - 1;
    rt.claim_native(alice, escrow_pda, lock_id, secret)
        .expect("Claim native SOL");

    assert_eq!(rt.lamports(&alice), alice_start + amount);
    assert_eq!(rt.lamports(&escrow_pda), rent);

    // Bob can read revealed_secret in ONE getAccountInfo(escrow_pda) call!
    let claimed = rt.read_lock(&escrow_pda);
    assert_eq!(claimed.status, LockStatus::Claimed);
    assert_eq!(claimed.revealed_secret, secret);
    assert_eq!(
        rt.events.last(),
        Some(&HtlcEvent::Claimed {
            lock_id,
            receiver: alice,
            secret,
        })
    );

    // 3. Bob Closes escrow_pda after reading secret and reclaims exact rent
    rt.close_escrow(bob, escrow_pda, lock_id)
        .expect("Close native SOL escrow");

    assert_eq!(rt.lamports(&bob), bob_start - amount);
    assert_eq!(rt.lamports(&alice), alice_start + amount);
    let closed_acc = rt.account(&escrow_pda);
    assert_eq!(closed_acc.lamports, 0);
    assert_eq!(closed_acc.owner, SYSTEM_PROGRAM_ID);
    assert!(closed_acc.data.is_empty());
    assert_eq!(
        rt.events.last(),
        Some(&HtlcEvent::Closed {
            lock_id,
            sender: bob,
            reclaimed_lamports: rent,
        })
    );
}

#[test]
fn native_sol_init_refund_close_full_lifecycle() {
    let program_id = pk(2);
    let bob = pk(11);
    let alice = pk(21);
    let (_secret, lock_addr) = secret_and_lock_addr(2);

    let now = 1_750_000_000i64;
    let timelock = now + 7_200;
    let amount = 5_000_000_000u64;
    let bob_start = 10_000_000_000u64;

    let mut rt = MockSolanaRuntime::new(program_id, ClusterPolicy::Mainnet, now);
    rt.create_wallet(bob, bob_start);
    rt.create_wallet(alice, 0);

    let (lock_id, escrow_pda) = rt
        .init_native_lock(bob, alice, lock_addr, amount, timelock)
        .expect("InitLock");

    // Advance clock to exact timelock boundary (`t == timelock`)
    rt.unix_timestamp = timelock;
    rt.refund_native(bob, escrow_pda, lock_id)
        .expect("Refund at exact timelock");

    let rent = escrow_rent();
    assert_eq!(rt.lamports(&bob), bob_start - rent);
    assert_eq!(rt.lamports(&escrow_pda), rent);
    let refunded = rt.read_lock(&escrow_pda);
    assert_eq!(refunded.status, LockStatus::Refunded);
    assert_eq!(refunded.revealed_secret, [0u8; 32]);
    assert_eq!(
        rt.events.last(),
        Some(&HtlcEvent::Refunded {
            lock_id,
            sender: bob,
        })
    );

    // Close and verify zero net lamport loss for Bob
    rt.close_escrow(bob, escrow_pda, lock_id)
        .expect("Close after refund");
    assert_eq!(rt.lamports(&bob), bob_start);
    assert_eq!(rt.lamports(&escrow_pda), 0);
}

#[test]
fn spl_mainnet_usdt_init_claim_close_full_lifecycle() {
    let program_id = pk(3);
    let bob = pk(12);
    let alice = pk(22);
    let bob_usdt_ata = pk(32);
    let alice_usdt_ata = pk(42);
    let (secret, lock_addr) = secret_and_lock_addr(3);

    let now = 1_750_000_000i64;
    let timelock = now + 10_800;
    let usdt_amount = 250_000_000u64; // 250 USDT (6 decimals)
    let bob_sol_start = 5_000_000_000u64;
    let alice_sol_start = 1_000_000_000u64;

    let mut rt = MockSolanaRuntime::new(program_id, ClusterPolicy::Mainnet, now);
    rt.create_wallet(bob, bob_sol_start);
    rt.create_wallet(alice, alice_sol_start);
    rt.create_spl_mint(MAINNET_USDT_MINT, 6, 10_000_000_000_000);
    rt.create_spl_token_account(bob_usdt_ata, MAINNET_USDT_MINT, bob, 1_000_000_000);
    rt.create_spl_token_account(alice_usdt_ata, MAINNET_USDT_MINT, alice, 50_000_000);

    // 1. Bob InitLock Mainnet USDT
    let (lock_id, escrow_pda, vault_pda) = rt
        .init_spl_lock(
            bob,
            alice,
            MAINNET_USDT_MINT,
            bob_usdt_ata,
            lock_addr,
            usdt_amount,
            timelock,
        )
        .expect("InitLock Mainnet USDT");

    let e_rent = escrow_rent();
    let v_rent = vault_rent();
    assert_eq!(rt.lamports(&bob), bob_sol_start - e_rent - v_rent);
    assert_eq!(rt.lamports(&escrow_pda), e_rent);
    assert_eq!(rt.lamports(&vault_pda), v_rent);
    assert_eq!(rt.token_balance(&bob_usdt_ata), 750_000_000);
    assert_eq!(rt.token_balance(&vault_pda), usdt_amount);

    let lock = rt.read_lock(&escrow_pda);
    assert_eq!(lock.status, LockStatus::Open);
    assert_eq!(lock.mint, MAINNET_USDT_MINT);
    assert_eq!(lock.amount, usdt_amount);
    assert_eq!(lock.revealed_secret, [0u8; 32]);

    // 2. Alice Claims USDT; vault_pda closes and transfers vault rent directly into escrow_pda!
    rt.claim_spl(
        alice,
        escrow_pda,
        vault_pda,
        alice_usdt_ata,
        lock_id,
        secret,
    )
    .expect("Claim Mainnet USDT");

    assert_eq!(rt.token_balance(&alice_usdt_ata), 50_000_000 + usdt_amount);
    assert_eq!(rt.lamports(&bob), bob_sol_start - e_rent - v_rent);
    assert_eq!(rt.lamports(&escrow_pda), e_rent + v_rent);
    assert_eq!(rt.lamports(&alice), alice_sol_start);
    let closed_vault = rt.account(&vault_pda);
    assert_eq!(closed_vault.lamports, 0);
    assert_eq!(closed_vault.owner, SYSTEM_PROGRAM_ID);
    assert!(closed_vault.data.is_empty());
    assert!(!rt.accounts.contains_key(&vault_pda));

    let claimed = rt.read_lock(&escrow_pda);
    assert_eq!(claimed.status, LockStatus::Claimed);
    assert_eq!(claimed.revealed_secret, secret);

    // 3. Bob Closes escrow_pda and gets 100% of BOTH rents (escrow_rent + vault_rent = 4,517,040) back!
    rt.close_escrow(bob, escrow_pda, lock_id)
        .expect("Close USDT escrow");
    assert_eq!(e_rent + v_rent, 4_517_040);
    assert_eq!(rt.lamports(&bob), bob_sol_start);
    assert_eq!(rt.lamports(&escrow_pda), 0);
    assert_eq!(
        rt.events.last(),
        Some(&HtlcEvent::Closed {
            lock_id,
            sender: bob,
            reclaimed_lamports: e_rent + v_rent,
        })
    );
}

#[test]
fn spl_mainnet_usdc_init_refund_close_full_lifecycle() {
    let program_id = pk(4);
    let bob = pk(13);
    let alice = pk(23);
    let bob_usdc_ata = pk(33);
    let (_secret, lock_addr) = secret_and_lock_addr(4);

    let now = 1_750_000_000i64;
    let timelock = now + 3_600;
    let usdc_amount = 1_000_000_000u64; // 1,000 USDC
    let bob_sol_start = 5_000_000_000u64;

    let mut rt = MockSolanaRuntime::new(program_id, ClusterPolicy::Mainnet, now);
    rt.create_wallet(bob, bob_sol_start);
    rt.create_wallet(alice, 0);
    rt.create_spl_mint(MAINNET_USDC_MINT, 6, 50_000_000_000_000);
    rt.create_spl_token_account(bob_usdc_ata, MAINNET_USDC_MINT, bob, usdc_amount);

    let (lock_id, escrow_pda, vault_pda) = rt
        .init_spl_lock(
            bob,
            alice,
            MAINNET_USDC_MINT,
            bob_usdc_ata,
            lock_addr,
            usdc_amount,
            timelock,
        )
        .expect("InitLock Mainnet USDC");

    assert_eq!(rt.token_balance(&bob_usdc_ata), 0);
    assert_eq!(rt.token_balance(&vault_pda), usdc_amount);

    // Advance to timelock and Refund
    rt.unix_timestamp = timelock;
    rt.refund_spl(bob, escrow_pda, vault_pda, bob_usdc_ata, lock_id)
        .expect("Refund Mainnet USDC");

    assert_eq!(rt.token_balance(&bob_usdc_ata), usdc_amount);
    assert_eq!(rt.lamports(&vault_pda), 0);
    assert_eq!(rt.account(&vault_pda).owner, SYSTEM_PROGRAM_ID);
    assert_eq!(rt.lamports(&bob), bob_sol_start - escrow_rent());

    let refunded = rt.read_lock(&escrow_pda);
    assert_eq!(refunded.status, LockStatus::Refunded);
    assert_eq!(refunded.revealed_secret, [0u8; 32]);

    rt.close_escrow(bob, escrow_pda, lock_id)
        .expect("Close USDC escrow");
    assert_eq!(rt.lamports(&bob), bob_sol_start);
}

#[test]
fn devnet_usdc_allowed_on_devnet_and_rejected_on_mainnet() {
    let program_id = pk(5);
    let bob = pk(14);
    let alice = pk(24);
    let bob_ata = pk(34);
    let alice_ata = pk(44);
    let (secret, lock_addr) = secret_and_lock_addr(5);
    let now = 1_750_000_000i64;
    let timelock = now + 3_600;
    let amount = 10_000_000u64;

    // 1. Rejected under ClusterPolicy::Mainnet
    let mut mainnet = MockSolanaRuntime::new(program_id, ClusterPolicy::Mainnet, now);
    mainnet.create_wallet(bob, 5_000_000_000);
    mainnet.create_spl_mint(DEVNET_USDC_MINT, 6, 1_000_000_000);
    mainnet.create_spl_token_account(bob_ata, DEVNET_USDC_MINT, bob, amount);
    assert_eq!(
        mainnet.init_spl_lock(
            bob,
            alice,
            DEVNET_USDC_MINT,
            bob_ata,
            lock_addr,
            amount,
            timelock
        ),
        Err(HtlcError::MintNotAllowed)
    );

    // 2. Full lifecycle succeeds under ClusterPolicy::Devnet
    let mut devnet = MockSolanaRuntime::new(program_id, ClusterPolicy::Devnet, now);
    devnet.create_wallet(bob, 5_000_000_000);
    devnet.create_wallet(alice, 1_000_000_000);
    devnet.create_spl_mint(DEVNET_USDC_MINT, 6, 1_000_000_000);
    devnet.create_spl_token_account(bob_ata, DEVNET_USDC_MINT, bob, amount);
    devnet.create_spl_token_account(alice_ata, DEVNET_USDC_MINT, alice, 0);

    let (lock_id, escrow_pda, vault_pda) = devnet
        .init_spl_lock(
            bob,
            alice,
            DEVNET_USDC_MINT,
            bob_ata,
            lock_addr,
            amount,
            timelock,
        )
        .expect("InitLock Devnet USDC");

    devnet
        .claim_spl(alice, escrow_pda, vault_pda, alice_ata, lock_id, secret)
        .expect("Claim Devnet USDC");
    assert_eq!(devnet.token_balance(&alice_ata), amount);
    assert_eq!(devnet.lamports(&vault_pda), 0);
    assert_eq!(devnet.lamports(&escrow_pda), escrow_rent() + vault_rent());

    devnet
        .close_escrow(bob, escrow_pda, lock_id)
        .expect("Close Devnet USDC escrow");
    assert_eq!(devnet.lamports(&bob), 5_000_000_000);
}

#[test]
fn custom_policy_and_multiple_concurrent_locks() {
    let program_id = pk(6);
    let test_mint = pk(99);
    let bob = pk(15);
    let alice = pk(25);
    let bob_ata = pk(35);
    let alice_ata = pk(45);
    let (s1, a1) = secret_and_lock_addr(6);
    let (s2, a2) = secret_and_lock_addr(7);

    let now = 1_750_000_000i64;
    let mut rt = MockSolanaRuntime::new(
        program_id,
        ClusterPolicy::Custom {
            extra_allowed_mint: Some(test_mint),
        },
        now,
    );
    rt.create_wallet(bob, 10_000_000_000);
    rt.create_wallet(alice, 1_000_000_000);
    rt.create_spl_mint(test_mint, 6, 1_000_000_000);
    rt.create_spl_token_account(bob_ata, test_mint, bob, 500_000);
    rt.create_spl_token_account(alice_ata, test_mint, alice, 0);

    let (id_sol, pda_sol) = rt
        .init_native_lock(bob, alice, a1, 1_000_000_000, now + 1000)
        .expect("lock 1");
    let (id_spl, pda_spl, vault_spl) = rt
        .init_spl_lock(bob, alice, test_mint, bob_ata, a2, 500_000, now + 2000)
        .expect("lock 2");

    assert_ne!(id_sol, id_spl);
    assert_ne!(pda_sol, pda_spl);

    rt.claim_native(alice, pda_sol, id_sol, s1)
        .expect("claim 1");
    rt.claim_spl(alice, pda_spl, vault_spl, alice_ata, id_spl, s2)
        .expect("claim 2");

    assert_eq!(rt.read_lock(&pda_sol).revealed_secret, s1);
    assert_eq!(rt.read_lock(&pda_spl).revealed_secret, s2);
    assert_eq!(rt.token_balance(&alice_ata), 500_000);
}
