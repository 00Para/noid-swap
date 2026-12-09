//! Real-proof integration tests for Part B5: Capped Automated Market-Maker Vault
//! (`period_budget_wallet`).
//!
//! Exercises all three enforcement layers against the vendored Parano1d crates:
//!   1. `check_mm_vault_params` / `check_mm_vault_opening` (fail-closed parameter & opening guards).
//!   2. `ObjectOpening::check_call` + integer program execution (start height, fee-inclusive
//!      period budget, boundary reset, reserve floor, per-call payout/fee caps, recipient pin,
//!      mode bits, successor commitment).
//!   3. Real `noid_gkr` height-aware (V3/V4) proving & verification (`prove_continuing_spend`,
//!      `prove_recovery_close`, `verify_mm_vault_call`).

use std::collections::BTreeSet;

use htlc_harness::mm_vault::{
    build_continuing_noop, build_continuing_spend, build_mm_vault, build_recovery_close,
    check_mm_vault_opening, check_mm_vault_params, prove_continuing_spend, prove_recovery_close,
    state_counters, verify_mm_vault_call, MmVaultCallError, MmVaultGuardError, MmVaultParams,
    MIN_CONTINUING_PAYMENT_FEE_BASE, MIN_CONTINUING_PAYMENT_FEE_MAX_OCCUPANCY, MM_VAULT_KIND,
    MM_VAULT_OPENING_BYTES,
};
use htlc_harness::{
    addr, auth_version_at, prove_v, seq_bytes, verify_v, with_body, EPOCH_ANCHOR, MIN_CLOSE_FEE,
    V2_1_ACTIVATION_HEIGHT,
};
use noid_gkr::wallet_authorization::{ProveAuthorizationError, VerifyAuthorizationError};
use noid_poseidon2b::primitives::Address;
use noid_tx::experimental_object::integer_program::ProgramError;
use noid_tx::experimental_object::{policy, ObjectError, ObjectOpening};
use noid_tx::{OwnerAuthorizationVersion, TxInput};

// Post-v2.1 mainnet heights (V4 owner-authorization).
const START_HEIGHT: u64 = 280_000;
const PERIOD_BLOCKS: u64 = 100;
const RECOVER_AT: u64 = 281_000;
const BUDGET: u64 = 500_000;
const MAX_PAYOUT: u64 = 400_000;
const MIN_RETAINED: u64 = 1_000_000;
const VAULT_MAX_FEE: u64 = 30_000;
const CALL_FEE: u64 = 10_000;
const INITIAL_BALANCE: u64 = 10_000_000;

struct VaultCast {
    hot_secret: [u8; 32],
    cold_secret: [u8; 32],
    attacker_secret: [u8; 32],
    hot_key: Address,
    cold_key: Address,
    swap_htlc_a: Address,
    swap_htlc_b: Address,
    fixed_payee: Address,
    mallory: Address,
}

impl VaultCast {
    fn new() -> Self {
        let hot_secret = seq_bytes(0x10);
        let cold_secret = seq_bytes(0x50);
        let attacker_secret = seq_bytes(0x90);
        Self {
            hot_secret,
            cold_secret,
            attacker_secret,
            hot_key: addr(hot_secret),
            cold_key: addr(cold_secret),
            swap_htlc_a: addr(seq_bytes(0xA0)),
            swap_htlc_b: addr(seq_bytes(0xB0)),
            fixed_payee: addr(seq_bytes(0xC0)),
            mallory: Address([0xEE; 32]),
        }
    }

    fn flexible_params(&self) -> MmVaultParams {
        MmVaultParams {
            spending_key: self.hot_key,
            recovery_key: self.cold_key,
            payout_recipient: None,
            start_height: START_HEIGHT,
            period_blocks: PERIOD_BLOCKS,
            budget_micronoid: BUDGET,
            max_payout_micronoid: MAX_PAYOUT,
            min_retained_micronoid: MIN_RETAINED,
            recover_at: RECOVER_AT,
            max_fee_micronoid: VAULT_MAX_FEE,
        }
    }

    fn fixed_payee_params(&self) -> MmVaultParams {
        MmVaultParams {
            payout_recipient: Some(self.fixed_payee),
            ..self.flexible_params()
        }
    }
}

fn initial_input(amount: u64) -> TxInput {
    TxInput {
        slot_index: 1,
        amount,
        creation_id: 10,
    }
}

fn obj_assertion(step: usize) -> MmVaultCallError {
    MmVaultCallError::Object(ObjectError::Program(ProgramError::Assertion { step }))
}

// ---------------------------------------------------------------- Guard unit tests

#[test]
fn mm_vault_guard_rejects_every_invalid_parameter() {
    assert_eq!(MIN_CONTINUING_PAYMENT_FEE_BASE, 9_000);
    assert_eq!(MIN_CONTINUING_PAYMENT_FEE_MAX_OCCUPANCY, 26_500);

    let c = VaultCast::new();
    let base = c.flexible_params();
    assert_eq!(check_mm_vault_params(&base), Ok(()));

    // 0. Zero addresses rejected (M-7)
    assert_eq!(
        check_mm_vault_params(&MmVaultParams {
            spending_key: Address([0u8; 32]),
            ..base
        }),
        Err(MmVaultGuardError::ZeroAddress("spending_key"))
    );
    assert_eq!(
        check_mm_vault_params(&MmVaultParams {
            recovery_key: Address([0u8; 32]),
            ..base
        }),
        Err(MmVaultGuardError::ZeroAddress("recovery_key"))
    );
    assert_eq!(
        check_mm_vault_params(&MmVaultParams {
            payout_recipient: Some(Address([0u8; 32])),
            ..base
        }),
        Err(MmVaultGuardError::ZeroAddress("payout_recipient"))
    );

    // 1. spending_key == recovery_key
    let same_key = MmVaultParams {
        recovery_key: base.spending_key,
        ..base
    };
    assert_eq!(
        check_mm_vault_params(&same_key),
        Err(MmVaultGuardError::SpendingKeyEqualsRecoveryKey)
    );
    assert_eq!(
        build_mm_vault(&same_key),
        Err(MmVaultGuardError::SpendingKeyEqualsRecoveryKey)
    );

    // 2. payout_recipient == Some(spending_key)
    let self_pay = MmVaultParams {
        payout_recipient: Some(base.spending_key),
        ..base
    };
    assert_eq!(
        check_mm_vault_params(&self_pay),
        Err(MmVaultGuardError::PayoutRecipientIsSpendingKey)
    );
    assert_eq!(
        build_mm_vault(&self_pay),
        Err(MmVaultGuardError::PayoutRecipientIsSpendingKey)
    );

    // 3. period_blocks == 0
    let zero_period = MmVaultParams {
        period_blocks: 0,
        ..base
    };
    assert_eq!(
        check_mm_vault_params(&zero_period),
        Err(MmVaultGuardError::ZeroPeriodBlocks)
    );
    assert_eq!(
        build_mm_vault(&zero_period),
        Err(MmVaultGuardError::ZeroPeriodBlocks)
    );

    // 4. budget_micronoid == 0
    let zero_budget = MmVaultParams {
        budget_micronoid: 0,
        ..base
    };
    assert_eq!(
        check_mm_vault_params(&zero_budget),
        Err(MmVaultGuardError::ZeroBudget)
    );
    assert_eq!(
        build_mm_vault(&zero_budget),
        Err(MmVaultGuardError::ZeroBudget)
    );

    // 5. max_payout_micronoid == 0 or > budget_micronoid (L-1)
    let zero_payout = MmVaultParams {
        max_payout_micronoid: 0,
        ..base
    };
    assert_eq!(
        check_mm_vault_params(&zero_payout),
        Err(MmVaultGuardError::ZeroMaxPayout)
    );
    assert_eq!(
        build_mm_vault(&zero_payout),
        Err(MmVaultGuardError::ZeroMaxPayout)
    );
    let payout_over_budget = MmVaultParams {
        max_payout_micronoid: base.budget_micronoid + 1,
        ..base
    };
    assert_eq!(
        check_mm_vault_params(&payout_over_budget),
        Err(MmVaultGuardError::MaxPayoutExceedsBudget {
            max_payout: base.budget_micronoid + 1,
            budget: base.budget_micronoid,
        })
    );

    // 6. max_fee_micronoid < MIN_CONTINUING_PAYMENT_FEE_BASE (9,000) (H-8)
    for bad_fee in [0u64, 1, MIN_CLOSE_FEE, MIN_CONTINUING_PAYMENT_FEE_BASE - 1] {
        let p = MmVaultParams {
            max_fee_micronoid: bad_fee,
            ..base
        };
        let want = MmVaultGuardError::MaxFeeBelowMinimumContinuingFee {
            max_fee: bad_fee,
            minimum: MIN_CONTINUING_PAYMENT_FEE_BASE,
        };
        assert_eq!(check_mm_vault_params(&p).err(), Some(want.clone()), "max_fee={bad_fee}");
        assert_eq!(build_mm_vault(&p).err(), Some(want), "build max_fee={bad_fee}");
    }

    // 7. max_fee_micronoid >= budget_micronoid
    for bad_fee in [base.budget_micronoid, base.budget_micronoid + 1] {
        let p = MmVaultParams {
            max_fee_micronoid: bad_fee,
            min_retained_micronoid: bad_fee + 1,
            ..base
        };
        let want = MmVaultGuardError::MaxFeeExceedsOrEqualsBudget {
            max_fee: bad_fee,
            budget: base.budget_micronoid,
        };
        assert_eq!(check_mm_vault_params(&p).err(), Some(want.clone()), "max_fee={bad_fee}");
        assert_eq!(build_mm_vault(&p).err(), Some(want), "build max_fee={bad_fee}");
    }

    // 8. min_retained_micronoid <= max_fee_micronoid (H-9: equality must also fail!)
    for bad_reserve in [0u64, base.max_fee_micronoid - 1, base.max_fee_micronoid] {
        let p = MmVaultParams {
            min_retained_micronoid: bad_reserve,
            ..base
        };
        let want = MmVaultGuardError::ReserveNotAboveMaxFee {
            min_retained: bad_reserve,
            max_fee: base.max_fee_micronoid,
        };
        assert_eq!(check_mm_vault_params(&p).err(), Some(want.clone()), "reserve={bad_reserve}");
        assert_eq!(build_mm_vault(&p).err(), Some(want), "build reserve={bad_reserve}");
    }

    // 9. recover_at <= start_height
    for bad_recover in [0u64, base.start_height - 1, base.start_height] {
        let p = MmVaultParams {
            recover_at: bad_recover,
            ..base
        };
        let want = MmVaultGuardError::RecoverAtNotAfterStart {
            start_height: base.start_height,
            recover_at: bad_recover,
        };
        assert_eq!(check_mm_vault_params(&p).err(), Some(want.clone()), "recover_at={bad_recover}");
        assert_eq!(build_mm_vault(&p).err(), Some(want), "build recover_at={bad_recover}");
    }

    // 10. start_height + period_blocks overflow
    let start_overflow = MmVaultParams {
        start_height: u64::MAX - 5,
        period_blocks: 10,
        recover_at: u64::MAX,
        ..base
    };
    assert_eq!(
        check_mm_vault_params(&start_overflow),
        Err(MmVaultGuardError::HeightOverflow {
            start_height: u64::MAX - 5,
            recover_at: u64::MAX,
            period_blocks: 10,
        })
    );
    assert!(build_mm_vault(&start_overflow).is_err());

    // 11. (recover_at - 1) + period_blocks overflow (even though start + period does NOT overflow!)
    let deadline_overflow = MmVaultParams {
        start_height: 100,
        period_blocks: 10,
        recover_at: u64::MAX,
        ..base
    };
    assert_eq!(
        check_mm_vault_params(&deadline_overflow),
        Err(MmVaultGuardError::HeightOverflow {
            start_height: 100,
            recover_at: u64::MAX,
            period_blocks: 10,
        })
    );
    assert!(build_mm_vault(&deadline_overflow).is_err());
}

#[test]
fn mm_vault_guard_accepts_safe_boundaries_and_checks_opening_invariants() {
    let c = VaultCast::new();

    // Tightest legal boundary across every rule (flexible recipient).
    let tight = MmVaultParams {
        spending_key: c.hot_key,
        recovery_key: c.cold_key,
        payout_recipient: None,
        start_height: 0,
        period_blocks: 1,
        budget_micronoid: MIN_CONTINUING_PAYMENT_FEE_BASE + 1,
        max_payout_micronoid: 1,
        min_retained_micronoid: MIN_CONTINUING_PAYMENT_FEE_BASE + 1,
        recover_at: 1,
        max_fee_micronoid: MIN_CONTINUING_PAYMENT_FEE_BASE,
    };
    let compiled = build_mm_vault(&tight).expect("tight boundary passes guard");
    assert_eq!(compiled.opening_bytes().len(), MM_VAULT_OPENING_BYTES);
    assert_eq!(MM_VAULT_OPENING_BYTES, 699);
    assert_eq!(compiled.opening_hex().len(), 699 * 2);
    assert_eq!(compiled.root_address(), compiled.opening().root());
    assert_eq!(compiled.state_counters(), [MIN_CONTINUING_PAYMENT_FEE_BASE + 1, 1]);

    // Roundtrip the 699-byte binary opening.
    let decoded = ObjectOpening::from_bytes(compiled.opening_bytes()).expect("valid 699-byte opening");
    assert_eq!(&decoded, compiled.opening());
    assert_eq!(
        decoded.rules.modes,
        policy::CLAIM_CONTINUE | policy::RECOVERY_CLOSE | policy::ANY_PAYOUT_RECIPIENT
    );

    // Fixed recipient = cold recovery key is allowed (hot key sweeping to cold storage).
    let sweep_to_cold = MmVaultParams {
        payout_recipient: Some(c.cold_key),
        ..c.flexible_params()
    };
    let compiled_fixed = build_mm_vault(&sweep_to_cold).expect("cold payee accepted");
    assert_eq!(
        compiled_fixed.opening().rules.modes,
        policy::CLAIM_CONTINUE | policy::RECOVERY_CLOSE
    );
    assert_eq!(compiled_fixed.opening().claim_recipient, c.cold_key);

    // Defence in depth: `check_mm_vault_opening` catches tampered openings.
    let mut bad_modes = compiled.opening().clone();
    bad_modes.rules.modes |= policy::CLAIM_CLOSE;
    assert!(matches!(
        check_mm_vault_opening(&bad_modes),
        Err(MmVaultGuardError::OpeningError(_))
    ));

    let mut bad_self_fixed = compiled_fixed.opening().clone();
    bad_self_fixed.claim_recipient = bad_self_fixed.claim_authority;
    assert_eq!(
        check_mm_vault_opening(&bad_self_fixed),
        Err(MmVaultGuardError::PayoutRecipientIsSpendingKey)
    );

    // H-8: tampered max_fee below MIN_CONTINUING_PAYMENT_FEE_BASE caught in check_mm_vault_opening
    let mut bad_fee = compiled.opening().clone();
    bad_fee.rules.max_fee = MIN_CLOSE_FEE;
    assert_eq!(
        check_mm_vault_opening(&bad_fee),
        Err(MmVaultGuardError::MaxFeeBelowMinimumContinuingFee {
            max_fee: MIN_CLOSE_FEE,
            minimum: MIN_CONTINUING_PAYMENT_FEE_BASE,
        })
    );

    // H-9: min_retained == max_fee caught in check_mm_vault_opening
    let mut bad_reserve = compiled.opening().clone();
    bad_reserve.rules.min_retained = bad_reserve.rules.max_fee;
    assert_eq!(
        check_mm_vault_opening(&bad_reserve),
        Err(MmVaultGuardError::ReserveNotAboveMaxFee {
            min_retained: bad_reserve.rules.max_fee,
            max_fee: bad_reserve.rules.max_fee,
        })
    );

    // An `allowance_wallet` (all-Keep program, no period budget) must be rejected.
    let raw_allowance = noid_tx::experimental_object::applications::allowance_wallet(
        c.hot_key,
        c.cold_key,
        None,
        RECOVER_AT,
        VAULT_MAX_FEE,
        MAX_PAYOUT,
        MIN_RETAINED,
    );
    assert!(matches!(
        check_mm_vault_opening(&raw_allowance),
        Err(MmVaultGuardError::OpeningError(_))
    ));

    // A mutated instruction in an otherwise valid opening must be rejected.
    let mut mutated_program = compiled.opening().clone();
    mutated_program.program[6] = mutated_program.program[15]; // drop budget assertion step 6
    assert!(matches!(
        check_mm_vault_opening(&mutated_program),
        Err(MmVaultGuardError::OpeningError(_))
    ));

    // A forged state whose remaining budget exceeds the committed period budget must be rejected.
    let mut inflated_state = compiled.opening().clone();
    inflated_state.state = noid_tx::experimental_object::integer_program::pack_state([
        tight.budget_micronoid + 1,
        tight.start_height + tight.period_blocks,
    ]);
    assert!(matches!(
        check_mm_vault_opening(&inflated_state),
        Err(MmVaultGuardError::OpeningError(_))
    ));

    // M-7: A forged state whose next_boundary exceeds `(deadline - 1) + period_blocks` must be rejected!
    let vault_flex = build_mm_vault(&c.flexible_params()).unwrap();
    let max_reachable = (RECOVER_AT - 1) + PERIOD_BLOCKS;
    let mut at_max_boundary = vault_flex.opening().clone();
    at_max_boundary.state = noid_tx::experimental_object::integer_program::pack_state([
        0,
        max_reachable,
    ]);
    assert_eq!(check_mm_vault_opening(&at_max_boundary), Ok(()));

    let mut past_max_boundary = vault_flex.opening().clone();
    past_max_boundary.state = noid_tx::experimental_object::integer_program::pack_state([
        0,
        max_reachable + 1,
    ]);
    assert!(matches!(
        check_mm_vault_opening(&past_max_boundary),
        Err(MmVaultGuardError::OpeningError(msg)) if msg.contains("maximum reachable boundary")
    ));
}

// ---------------------------------------------------------------- H-9 / H-10 / L-1 regression tests

#[test]
fn builders_provers_and_verifiers_enforce_opening_guard_zero_payout_zero_sweep_and_min_fees() {
    let c = VaultCast::new();
    let vault = build_mm_vault(&c.flexible_params()).unwrap();
    let opening = vault.opening();
    let coin = initial_input(INITIAL_BALANCE);

    // H-10: non-vault opening (`allowance_wallet`) rejected in EVERY builder, prover, and verifier!
    let raw_allowance = noid_tx::experimental_object::applications::allowance_wallet(
        c.hot_key,
        c.cold_key,
        None,
        RECOVER_AT,
        VAULT_MAX_FEE,
        MAX_PAYOUT,
        MIN_RETAINED,
    );
    assert!(matches!(
        build_continuing_spend(
            &raw_allowance,
            coin,
            2,
            3,
            c.swap_htlc_a,
            100_000,
            CALL_FEE,
            EPOCH_ANCHOR,
            START_HEIGHT,
        ),
        Err(MmVaultCallError::Guard(MmVaultGuardError::OpeningError(_)))
    ));
    assert!(matches!(
        build_continuing_noop(
            &raw_allowance,
            coin,
            2,
            MIN_CLOSE_FEE,
            EPOCH_ANCHOR,
            START_HEIGHT,
        ),
        Err(MmVaultCallError::Guard(MmVaultGuardError::OpeningError(_)))
    ));
    let mut hot_err_buf = c.hot_secret;
    assert!(matches!(
        prove_continuing_spend(
            &raw_allowance,
            coin,
            2,
            3,
            c.swap_htlc_a,
            100_000,
            CALL_FEE,
            EPOCH_ANCHOR,
            START_HEIGHT,
            &mut hot_err_buf,
            11,
        ),
        Err(MmVaultCallError::Guard(MmVaultGuardError::OpeningError(_)))
    ));
    assert_eq!(hot_err_buf, [0u8; 32], "spending secret must be wiped in place even on error");
    assert!(matches!(
        build_recovery_close(
            &raw_allowance,
            coin,
            2,
            MIN_CLOSE_FEE,
            EPOCH_ANCHOR,
            RECOVER_AT,
        ),
        Err(MmVaultCallError::Guard(MmVaultGuardError::OpeningError(_)))
    ));
    let mut cold_err_buf = c.cold_secret;
    assert!(matches!(
        prove_recovery_close(
            &raw_allowance,
            coin,
            2,
            MIN_CLOSE_FEE,
            EPOCH_ANCHOR,
            RECOVER_AT,
            &mut cold_err_buf,
        ),
        Err(MmVaultCallError::Guard(MmVaultGuardError::OpeningError(_)))
    ));
    assert_eq!(cold_err_buf, [0u8; 32], "recovery secret must be wiped in place even on error");

    // Also test verify_mm_vault_call rejects non-vault opening even with a valid proof on raw_allowance!
    let mut hot_ok_buf = c.hot_secret;
    let valid_spend = prove_continuing_spend(
        opening,
        coin,
        2,
        3,
        c.swap_htlc_a,
        100_000,
        CALL_FEE,
        EPOCH_ANCHOR,
        START_HEIGHT,
        &mut hot_ok_buf,
        11,
    )
    .unwrap();
    assert_eq!(hot_ok_buf, [0u8; 32], "spending secret must be wiped in place on success");
    assert!(matches!(
        verify_mm_vault_call(&valid_spend.page, &raw_allowance, START_HEIGHT, &valid_spend.bundle),
        Err(MmVaultCallError::Guard(MmVaultGuardError::OpeningError(_)))
    ));

    // H-10: payout_amount == 0 rejected in build_continuing_spend
    assert_eq!(
        build_continuing_spend(
            opening,
            coin,
            2,
            3,
            c.swap_htlc_a,
            0,
            CALL_FEE,
            EPOCH_ANCHOR,
            START_HEIGHT,
        )
        .err(),
        Some(MmVaultCallError::ZeroPayout)
    );

    // H-10: fee < MIN_CONTINUING_PAYMENT_FEE_BASE rejected on continuing spend
    assert_eq!(
        build_continuing_spend(
            opening,
            coin,
            2,
            3,
            c.swap_htlc_a,
            100_000,
            MIN_CONTINUING_PAYMENT_FEE_BASE - 1,
            EPOCH_ANCHOR,
            START_HEIGHT,
        )
        .err(),
        Some(MmVaultCallError::FeeBelowMinimum {
            fee: MIN_CONTINUING_PAYMENT_FEE_BASE - 1,
            minimum: MIN_CONTINUING_PAYMENT_FEE_BASE,
        })
    );

    // H-10: fee < MIN_CLOSE_FEE rejected on continuing noop and recovery close
    assert_eq!(
        build_continuing_noop(
            opening,
            coin,
            2,
            MIN_CLOSE_FEE - 1,
            EPOCH_ANCHOR,
            START_HEIGHT,
        )
        .err(),
        Some(MmVaultCallError::FeeBelowMinimum {
            fee: MIN_CLOSE_FEE - 1,
            minimum: MIN_CLOSE_FEE,
        })
    );
    assert_eq!(
        build_recovery_close(
            opening,
            coin,
            2,
            MIN_CLOSE_FEE - 1,
            EPOCH_ANCHOR,
            RECOVER_AT,
        )
        .err(),
        Some(MmVaultCallError::FeeBelowMinimum {
            fee: MIN_CLOSE_FEE - 1,
            minimum: MIN_CLOSE_FEE,
        })
    );

    // H-9: recovery close with input.amount == fee (outputs[0].amount == 0) rejected!
    let zero_out_coin = initial_input(VAULT_MAX_FEE);
    assert_eq!(
        build_recovery_close(
            opening,
            zero_out_coin,
            2,
            VAULT_MAX_FEE,
            EPOCH_ANCHOR,
            RECOVER_AT,
        )
        .err(),
        Some(MmVaultCallError::ZeroRecoveryOutput)
    );

    // L-1: auth_version_at(height) selects V3 before V2_1_ACTIVATION_HEIGHT and V4 at/after.
    let pre_v21_height = V2_1_ACTIVATION_HEIGHT - 10;
    assert_eq!(auth_version_at(pre_v21_height), OwnerAuthorizationVersion::V3);
    assert_eq!(auth_version_at(START_HEIGHT), OwnerAuthorizationVersion::V4);
    let pre_vault = build_mm_vault(&MmVaultParams {
        start_height: pre_v21_height,
        recover_at: pre_v21_height + 200,
        ..c.flexible_params()
    })
    .unwrap();
    let mut v3_hot = c.hot_secret;
    let v3_spend = prove_continuing_spend(
        pre_vault.opening(),
        coin,
        2,
        3,
        c.swap_htlc_a,
        50_000,
        CALL_FEE,
        EPOCH_ANCHOR,
        pre_v21_height,
        &mut v3_hot,
        11,
    )
    .expect("pre-v2.1 height proves with V3");
    assert_eq!(v3_hot, [0u8; 32]);
    verify_mm_vault_call(
        &v3_spend.page,
        pre_vault.opening(),
        pre_v21_height,
        &v3_spend.bundle,
    )
    .expect("pre-v2.1 height verifies with V3");
    // Cross-version check: V3 proof must NOT verify under V4!
    assert!(verify_v(
        &v3_spend.page,
        pre_vault.opening(),
        pre_v21_height,
        &v3_spend.bundle,
        OwnerAuthorizationVersion::V4,
    )
    .is_err());
    // And V4 proof at START_HEIGHT must NOT verify under V3!
    assert!(verify_v(
        &valid_spend.page,
        opening,
        START_HEIGHT,
        &valid_spend.bundle,
        OwnerAuthorizationVersion::V3,
    )
    .is_err());
}

// ---------------------------------------------------------------- RPC JSON schema test

#[test]
fn mm_vault_rpc_definition_json_matches_api_schema() {
    let c = VaultCast::new();
    let expected_keys: BTreeSet<&str> = [
        "kind",
        "spending_key",
        "recovery_key",
        "payout_recipient",
        "start_height",
        "period_blocks",
        "budget_micronoid",
        "recover_at",
        "max_fee_micronoid",
        "max_payout_micronoid",
        "min_retained_micronoid",
    ]
    .into_iter()
    .collect();

    // Case A: flexible recipient (payout_recipient = null) + large u64 (> 2^53) lossless check.
    let large_budget = (1u64 << 53) + 123_457;
    let params_flex = MmVaultParams {
        budget_micronoid: large_budget,
        max_payout_micronoid: large_budget - VAULT_MAX_FEE,
        ..c.flexible_params()
    };
    let vault_flex = build_mm_vault(&params_flex).unwrap();
    let json_flex = vault_flex.rpc_definition_json();
    let obj_flex = json_flex.as_object().expect("JSON object");
    let actual_keys: BTreeSet<&str> = obj_flex.keys().map(String::as_str).collect();
    assert_eq!(actual_keys, expected_keys, "must match deny_unknown_fields schema exactly");

    assert_eq!(json_flex["kind"], MM_VAULT_KIND);
    assert_eq!(json_flex["spending_key"], c.hot_key.to_bech32());
    assert_eq!(json_flex["recovery_key"], c.cold_key.to_bech32());
    assert!(json_flex["payout_recipient"].is_null());
    assert_eq!(json_flex["start_height"].as_u64(), Some(START_HEIGHT));
    assert_eq!(json_flex["period_blocks"].as_u64(), Some(PERIOD_BLOCKS));
    assert_eq!(json_flex["budget_micronoid"].as_u64(), Some(large_budget));
    assert_eq!(json_flex["recover_at"].as_u64(), Some(RECOVER_AT));
    assert_eq!(json_flex["max_fee_micronoid"].as_u64(), Some(VAULT_MAX_FEE));
    assert_eq!(
        json_flex["max_payout_micronoid"].as_u64(),
        Some(large_budget - VAULT_MAX_FEE)
    );
    assert_eq!(
        json_flex["min_retained_micronoid"].as_u64(),
        Some(MIN_RETAINED)
    );
    assert_eq!(MmVaultParams::from_rpc_json(&json_flex), Ok(params_flex));

    // Case B: fixed recipient (canonical o1... bech32m string).
    let params_fixed = c.fixed_payee_params();
    let vault_fixed = build_mm_vault(&params_fixed).unwrap();
    let json_fixed = vault_fixed.rpc_definition_json();
    assert_eq!(json_fixed["kind"], "period_budget_wallet");
    assert_eq!(json_fixed["payout_recipient"], c.fixed_payee.to_bech32());
    assert_eq!(MmVaultParams::from_rpc_json(&json_fixed), Ok(params_fixed));

    // Fail-closed JSON parser checks.
    let mut with_extra = json_flex.clone();
    with_extra["unexpected_key"] = serde_json::json!(1);
    assert!(matches!(
        MmVaultParams::from_rpc_json(&with_extra),
        Err(MmVaultGuardError::BadParams(_))
    ));

    let mut wrong_kind = json_flex.clone();
    wrong_kind["kind"] = serde_json::json!("allowance_wallet");
    assert!(matches!(
        MmVaultParams::from_rpc_json(&wrong_kind),
        Err(MmVaultGuardError::BadParams(_))
    ));

    let mut string_u64 = json_flex.clone();
    string_u64["budget_micronoid"] = serde_json::json!("500000");
    assert!(matches!(
        MmVaultParams::from_rpc_json(&string_u64),
        Err(MmVaultGuardError::BadParams(_))
    ));

    let mut bad_addr = json_flex.clone();
    bad_addr["spending_key"] = serde_json::json!("not-an-o1-address");
    assert!(matches!(
        MmVaultParams::from_rpc_json(&bad_addr),
        Err(MmVaultGuardError::BadParams(_))
    ));
}

// ---------------------------------------------------------------- Real-proof scenario 1

#[test]
fn hot_spend_before_start_height_is_rejected() {
    let c = VaultCast::new();
    let vault = build_mm_vault(&c.flexible_params()).unwrap();
    let opening = vault.opening();
    let coin = initial_input(INITIAL_BALANCE);

    // Builder rejects before start_height (instruction 0: AssertLessOrEqual(start_height, height)).
    for early_h in [0, START_HEIGHT - 1] {
        assert_eq!(
            build_continuing_spend(
                opening,
                coin,
                2,
                3,
                c.swap_htlc_a,
                100_000,
                CALL_FEE,
                EPOCH_ANCHOR,
                early_h,
            )
            .err(),
            Some(obj_assertion(0)),
            "early spend at height {early_h} must fail step 0"
        );
    }

    // Prove a valid spend at `start_height` and verify that the exact same page + real V4 proof
    // is rejected by `check_call`, `prove_v`, and `verify_mm_vault_call` at `start_height - 1`.
    let mut valid_hot = c.hot_secret;
    let valid = prove_continuing_spend(
        opening,
        coin,
        2,
        3,
        c.swap_htlc_a,
        100_000,
        CALL_FEE,
        EPOCH_ANCHOR,
        START_HEIGHT,
        &mut valid_hot,
        11,
    )
    .expect("spend at start_height proves");
    assert_eq!(valid_hot, [0u8; 32]);
    verify_mm_vault_call(&valid.page, opening, START_HEIGHT, &valid.bundle)
        .expect("spend at start_height verifies");

    assert_eq!(
        opening.check_call(&valid.page, START_HEIGHT - 1).err(),
        Some(ObjectError::Program(ProgramError::Assertion { step: 0 }))
    );
    assert!(matches!(
        prove_v(
            &valid.page,
            opening,
            START_HEIGHT - 1,
            c.hot_secret,
            auth_version_at(START_HEIGHT - 1),
        ),
        Err(ProveAuthorizationError::OwnerAuthStatement(_))
    ));
    assert!(matches!(
        verify_mm_vault_call(&valid.page, opening, START_HEIGHT - 1, &valid.bundle),
        Err(MmVaultCallError::Verify(VerifyAuthorizationError::OwnerAuthStatement(_)))
    ));
}

// ---------------------------------------------------------------- Real-proof scenarios 2 & 3

#[test]
fn hot_continuing_spend_proves_advances_state_and_enforces_fee_inclusive_budget() {
    let c = VaultCast::new();
    let vault = build_mm_vault(&c.flexible_params()).unwrap();
    let opening0 = vault.opening().clone();
    assert_eq!(state_counters(&opening0), [BUDGET, START_HEIGHT + PERIOD_BLOCKS]);

    let coin0 = initial_input(INITIAL_BALANCE);

    // Call 1 at start_height: payout 300,000 to HTLC A + fee 10,000 = 310,000 debit.
    // Remaining budget: 500,000 - 310,000 = 190,000; next_boundary remains START_HEIGHT + 100.
    let mut s1_hot = c.hot_secret;
    let spend1 = prove_continuing_spend(
        &opening0,
        coin0,
        2,
        3,
        c.swap_htlc_a,
        300_000,
        CALL_FEE,
        EPOCH_ANCHOR,
        START_HEIGHT,
        &mut s1_hot,
        11,
    )
    .expect("first continuing spend proves with hot key");
    assert_eq!(s1_hot, [0u8; 32]);

    let checked1 = verify_mm_vault_call(&spend1.page, &opening0, START_HEIGHT, &spend1.bundle)
        .expect("real V4 proof verifies");
    assert!(!checked1.terminal);
    assert_eq!(checked1.authority, c.hot_key);
    assert_eq!(spend1.authority, c.hot_key);
    assert_eq!(spend1.next_state, [190_000, START_HEIGHT + PERIOD_BLOCKS]);
    assert_eq!(spend1.page.body.outputs[0].owner, spend1.successor.root());
    assert_eq!(spend1.page.body.outputs[0].amount, INITIAL_BALANCE - 310_000);
    assert_eq!(spend1.page.body.outputs[1].owner, c.swap_htlc_a);
    assert_eq!(spend1.page.body.outputs[1].amount, 300_000);
    assert_eq!(check_mm_vault_opening(&spend1.successor), Ok(()));

    // Wrong keys cannot prove the continuing spend (even cold key cannot spend before recover_at).
    for wrong_secret in [c.cold_secret, c.attacker_secret] {
        assert_eq!(
            prove_v(
                &spend1.page,
                &opening0,
                START_HEIGHT,
                wrong_secret,
                auth_version_at(START_HEIGHT),
            )
            .err(),
            Some(ProveAuthorizationError::BoundaryMismatch {
                input_index: 0,
                field: "owner_auth",
            })
        );
    }

    // Replaying spend1's real V4 proof on a modified page (different epoch_anchor) fails verification.
    let tampered = with_body(&spend1.page, |b| b.epoch_anchor[0] ^= 1);
    assert!(opening0.check_call(&tampered, START_HEIGHT).is_ok());
    assert_eq!(
        verify_mm_vault_call(&tampered, &opening0, START_HEIGHT, &spend1.bundle).err(),
        Some(MmVaultCallError::Verify(VerifyAuthorizationError::AuthProof))
    );

    // Scenario 3: second spend in same period pushing `payout + fee` over remaining 190,000 is rejected!
    assert_eq!(
        build_continuing_spend(
            &spend1.successor,
            spend1.next_input,
            4,
            5,
            c.swap_htlc_b,
            190_000,
            CALL_FEE,
            EPOCH_ANCHOR,
            START_HEIGHT + 50,
        )
        .err(),
        Some(obj_assertion(6))
    );
    assert_eq!(
        build_continuing_spend(
            &spend1.successor,
            spend1.next_input,
            4,
            5,
            c.swap_htlc_b,
            180_001,
            CALL_FEE,
            EPOCH_ANCHOR,
            START_HEIGHT + 50,
        )
        .err(),
        Some(obj_assertion(6))
    );

    // Exact remaining budget (180,000 payout to a DIFFERENT HTLC B + 10,000 fee = 190,000) succeeds!
    let mut s2_hot = c.hot_secret;
    let spend2 = prove_continuing_spend(
        &spend1.successor,
        spend1.next_input,
        4,
        5,
        c.swap_htlc_b,
        180_000,
        CALL_FEE,
        EPOCH_ANCHOR,
        START_HEIGHT + 50,
        &mut s2_hot,
        12,
    )
    .expect("exact remaining budget spend proves");
    assert_eq!(s2_hot, [0u8; 32]);
    verify_mm_vault_call(&spend2.page, &spend1.successor, START_HEIGHT + 50, &spend2.bundle)
        .expect("second spend V4 proof verifies");
    assert_eq!(spend2.next_state, [0, START_HEIGHT + PERIOD_BLOCKS]);
    assert_eq!(spend2.page.body.outputs[1].owner, c.swap_htlc_b);

    // Budget is now 0: even a minimum-fee no-payout continuing call at next_boundary - 1 is rejected.
    assert_eq!(
        build_continuing_noop(
            &spend2.successor,
            spend2.next_input,
            6,
            MIN_CLOSE_FEE,
            EPOCH_ANCHOR,
            START_HEIGHT + PERIOD_BLOCKS - 1,
        )
        .err(),
        Some(obj_assertion(6))
    );
}

// ---------------------------------------------------------------- Real-proof scenario 4

#[test]
fn hot_key_cannot_close_before_or_after_recover_at() {
    let c = VaultCast::new();
    let vault = build_mm_vault(&c.flexible_params()).unwrap();
    let opening = vault.opening();
    let coin = initial_input(INITIAL_BALANCE);

    // Before recover_at: CLAIM_CLOSE is unset, so terminal=true fails at Policy layer.
    for h in [START_HEIGHT, RECOVER_AT - 1] {
        assert_eq!(
            build_recovery_close(opening, coin, 2, CALL_FEE, EPOCH_ANCHOR, h).err(),
            Some(MmVaultCallError::Object(ObjectError::Policy))
        );
        // Hand-build a terminal page paying hot key or cold key: check_call & prover refuse.
        let valid_cont = build_continuing_spend(
            opening,
            coin,
            2,
            3,
            c.swap_htlc_a,
            50_000,
            CALL_FEE,
            EPOCH_ANCHOR,
            h,
        )
        .unwrap()
        .0;
        let forced_close = with_body(&valid_cont, |b| {
            b.validity_bitmap = 1
                | noid_tx::output_bitmap_bit(0)
                | noid_tx::PAGED_SPEND_START_BIT
                | noid_tx::PAGED_SPEND_END_BIT
                | noid_tx::PAGED_SPEND_CONTRACT_BIT
                | noid_tx::PAGED_SPEND_TERMINAL_BIT;
            b.outputs[0].amount = coin.amount - CALL_FEE;
            b.outputs[0].owner = c.hot_key;
            b.outputs[1] = noid_tx::TxOutput::dummy();
        });
        assert_eq!(opening.check_call(&forced_close, h).err(), Some(ObjectError::Policy));
        assert!(matches!(
            prove_v(&forced_close, opening, h, c.hot_secret, auth_version_at(h)),
            Err(ProveAuthorizationError::OwnerAuthStatement(_))
        ));
    }

    // At and after recover_at:
    for h in [RECOVER_AT, RECOVER_AT + 100] {
        // 1. Hot key can no longer execute continuing spends either (RECOVERY_CONTINUE is unset).
        assert_eq!(
            build_continuing_spend(
                opening,
                coin,
                2,
                3,
                c.swap_htlc_a,
                50_000,
                CALL_FEE,
                EPOCH_ANCHOR,
                h,
            )
            .err(),
            Some(MmVaultCallError::Object(ObjectError::Policy))
        );

        // 2. A valid recovery close pays cold_key and requires cold_key authority:
        //    proving with hot_secret is refused with BoundaryMismatch.
        let close_page = build_recovery_close(opening, coin, 2, CALL_FEE, EPOCH_ANCHOR, h)
            .expect("close page builds at/after recover_at");
        assert_eq!(close_page.body.outputs[0].owner, c.cold_key);
        assert_eq!(
            prove_v(&close_page, opening, h, c.hot_secret, auth_version_at(h)).err(),
            Some(ProveAuthorizationError::BoundaryMismatch {
                input_index: 0,
                field: "owner_auth",
            })
        );

        // 3. Trying to redirect the close output to hot_key is rejected by check_call (Recipient).
        let stolen = with_body(&close_page, |b| b.outputs[0].owner = c.hot_key);
        assert_eq!(opening.check_call(&stolen, h).err(), Some(ObjectError::Recipient));
    }
}

// ---------------------------------------------------------------- Real-proof scenario 5

#[test]
fn hot_key_cannot_violate_reserve_max_payout_max_fee_or_fixed_recipient() {
    let c = VaultCast::new();
    let vault = build_mm_vault(&c.fixed_payee_params()).unwrap();
    let opening = vault.opening();
    let h = START_HEIGHT;

    // 1. Violate min_retained_micronoid (leave MIN_RETAINED - 1 while staying inside budget & max_payout).
    let tight_balance = MIN_RETAINED + 100_000 + CALL_FEE - 1;
    let tight_coin = initial_input(tight_balance);
    assert_eq!(
        build_continuing_spend(
            opening,
            tight_coin,
            2,
            3,
            c.fixed_payee,
            100_000,
            CALL_FEE,
            EPOCH_ANCHOR,
            h,
        )
        .err(),
        Some(MmVaultCallError::Object(ObjectError::ReserveLimit))
    );

    // 2. Violate max_payout_micronoid (MAX_PAYOUT + 1 = 400,001; with fee 10,000 total 410,001 <= BUDGET 500,000!).
    let coin = initial_input(INITIAL_BALANCE);
    assert_eq!(
        build_continuing_spend(
            opening,
            coin,
            2,
            3,
            c.fixed_payee,
            MAX_PAYOUT + 1,
            CALL_FEE,
            EPOCH_ANCHOR,
            h,
        )
        .err(),
        Some(MmVaultCallError::Object(ObjectError::PayoutLimit))
    );

    // 3. Violate max_fee_micronoid (VAULT_MAX_FEE + 1 while total <= BUDGET).
    assert_eq!(
        build_continuing_spend(
            opening,
            coin,
            2,
            3,
            c.fixed_payee,
            50_000,
            VAULT_MAX_FEE + 1,
            EPOCH_ANCHOR,
            h,
        )
        .err(),
        Some(MmVaultCallError::Object(ObjectError::FeeLimit))
    );

    // 4. Violate fixed payout_recipient (try Mallory, hot_key, cold_key, swap_htlc_a).
    for wrong_payee in [c.mallory, c.hot_key, c.cold_key, c.swap_htlc_a] {
        assert_eq!(
            build_continuing_spend(
                opening,
                coin,
                2,
                3,
                wrong_payee,
                50_000,
                CALL_FEE,
                EPOCH_ANCHOR,
                h,
            )
            .err(),
            Some(MmVaultCallError::Object(ObjectError::Recipient)),
            "fixed-recipient vault must reject payout to {}",
            wrong_payee.to_bech32()
        );
    }

    // Control: exact boundary (payout == MAX_PAYOUT, fee == VAULT_MAX_FEE, retained == MIN_RETAINED,
    // recipient == fixed_payee) proves and verifies with a real V4 proof!
    let exact_balance = MIN_RETAINED + MAX_PAYOUT + VAULT_MAX_FEE;
    let exact_coin = initial_input(exact_balance);
    let mut ok_hot = c.hot_secret;
    let ok = prove_continuing_spend(
        opening,
        exact_coin,
        2,
        3,
        c.fixed_payee,
        MAX_PAYOUT,
        VAULT_MAX_FEE,
        EPOCH_ANCHOR,
        h,
        &mut ok_hot,
        11,
    )
    .expect("exact boundary fixed-recipient spend proves");
    assert_eq!(ok_hot, [0u8; 32]);
    verify_mm_vault_call(&ok.page, opening, h, &ok.bundle)
        .expect("exact boundary fixed-recipient spend verifies");
    assert_eq!(ok.page.body.outputs[0].amount, MIN_RETAINED);
    assert_eq!(ok.page.body.outputs[1].amount, MAX_PAYOUT);
    assert_eq!(ok.page.body.outputs[1].owner, c.fixed_payee);

    // Hand-edit the valid page to redirect payout to Mallory: check_call & prover refuse.
    let redirected = with_body(&ok.page, |b| b.outputs[1].owner = c.mallory);
    assert_eq!(opening.check_call(&redirected, h).err(), Some(ObjectError::Recipient));
    assert!(matches!(
        prove_v(&redirected, opening, h, c.hot_secret, auth_version_at(h)),
        Err(ProveAuthorizationError::OwnerAuthStatement(_))
    ));
}

// ---------------------------------------------------------------- Real-proof scenario 6

#[test]
fn period_reset_at_or_after_boundary_resets_budget_and_advances_boundary() {
    let c = VaultCast::new();
    let vault = build_mm_vault(&c.flexible_params()).unwrap();
    let opening0 = vault.opening().clone();
    let coin0 = initial_input(INITIAL_BALANCE);

    // Period 1 (h = START_HEIGHT): consume 400,000 payout + 10,000 fee = 410,000 (90,000 unused).
    let (page1, opening1) = build_continuing_spend(
        &opening0,
        coin0,
        2,
        3,
        c.swap_htlc_a,
        400_000,
        CALL_FEE,
        EPOCH_ANCHOR,
        START_HEIGHT,
    )
    .unwrap();
    assert_eq!(state_counters(&opening1), [90_000, START_HEIGHT + PERIOD_BLOCKS]);

    // Protocol quirk check: an in-window call's successor is height-independent within [START..START+99],
    // so `page1` is still valid at START+99, but fails at START+100 (`Successor` mismatch on reset).
    assert!(opening0.check_call(&page1, START_HEIGHT + PERIOD_BLOCKS - 1).is_ok());
    assert_eq!(
        opening0.check_call(&page1, START_HEIGHT + PERIOD_BLOCKS).err(),
        Some(ObjectError::Successor)
    );

    let coin1 = TxInput {
        slot_index: 2,
        amount: page1.body.outputs[0].amount,
        creation_id: 11,
    };

    // Just before boundary: spending 200,000 + 10,000 fails (only 90,000 left).
    assert_eq!(
        build_continuing_spend(
            &opening1,
            coin1,
            4,
            5,
            c.swap_htlc_b,
            200_000,
            CALL_FEE,
            EPOCH_ANCHOR,
            START_HEIGHT + PERIOD_BLOCKS - 1,
        )
        .err(),
        Some(obj_assertion(6))
    );

    // Period 2 reset at EXACT boundary:
    let boundary_h = START_HEIGHT + PERIOD_BLOCKS;
    let mut r1_hot = c.hot_secret;
    let reset1 = prove_continuing_spend(
        &opening1,
        coin1,
        4,
        5,
        c.swap_htlc_b,
        350_000,
        CALL_FEE,
        EPOCH_ANCHOR,
        boundary_h,
        &mut r1_hot,
        12,
    )
    .expect("period reset at exact boundary proves");
    assert_eq!(r1_hot, [0u8; 32]);
    verify_mm_vault_call(&reset1.page, &opening1, boundary_h, &reset1.bundle)
        .expect("period reset V4 proof verifies");
    assert_eq!(reset1.next_state, [140_000, boundary_h + PERIOD_BLOCKS]);
    assert_eq!(check_mm_vault_opening(&reset1.successor), Ok(()));

    // Protocol quirk check: a window-resetting call binds `State1 = height + period_blocks`,
    // so `reset1.page` (built for boundary_h) is single-height-pinned and fails at boundary_h + 1!
    assert_eq!(
        opening1.check_call(&reset1.page, boundary_h + 1).err(),
        Some(ObjectError::Successor)
    );
    assert!(matches!(
        verify_mm_vault_call(&reset1.page, &opening1, boundary_h + 1, &reset1.bundle),
        Err(MmVaultCallError::Verify(VerifyAuthorizationError::OwnerAuthStatement(_)))
    ));

    // Period 3 reset AFTER an idle gap (gap_h >> old boundary):
    let gap_h = START_HEIGHT + 437;
    let mut rg_hot = c.hot_secret;
    let reset_gap = prove_continuing_spend(
        &reset1.successor,
        reset1.next_input,
        6,
        7,
        c.swap_htlc_a,
        400_000,
        CALL_FEE,
        EPOCH_ANCHOR,
        gap_h,
        &mut rg_hot,
        13,
    )
    .expect("post-gap reset proves");
    assert_eq!(rg_hot, [0u8; 32]);
    verify_mm_vault_call(&reset_gap.page, &reset1.successor, gap_h, &reset_gap.bundle)
        .expect("post-gap reset V4 proof verifies");
    assert_eq!(reset_gap.next_state, [90_000, gap_h + PERIOD_BLOCKS]);
    assert_eq!(check_mm_vault_opening(&reset_gap.successor), Ok(()));

    // Inside the newly anchored window (gap_h + PERIOD_BLOCKS - 1), remaining budget is 90,000.
    assert_eq!(
        build_continuing_spend(
            &reset_gap.successor,
            reset_gap.next_input,
            8,
            9,
            c.swap_htlc_b,
            80_001,
            CALL_FEE,
            EPOCH_ANCHOR,
            gap_h + PERIOD_BLOCKS - 1,
        )
        .err(),
        Some(obj_assertion(6))
    );
}

// ---------------------------------------------------------------- Real-proof scenario 7

#[test]
fn cold_recovery_close_rejected_before_recover_at_and_sweeps_full_balance_at_recover_at() {
    let c = VaultCast::new();
    let vault = build_mm_vault(&c.flexible_params()).unwrap();
    let opening0 = vault.opening().clone();
    let coin0 = initial_input(INITIAL_BALANCE);

    // Exhaust the entire period budget first so remaining_budget == 0 (demonstrates recovery
    // bypasses both the 0 remaining budget AND max_payout AND min_retained!).
    let (p1, opening1) = build_continuing_spend(
        &opening0,
        coin0,
        2,
        3,
        c.swap_htlc_a,
        300_000,
        CALL_FEE,
        EPOCH_ANCHOR,
        START_HEIGHT,
    )
    .unwrap();
    let coin1 = TxInput {
        slot_index: 2,
        amount: p1.body.outputs[0].amount,
        creation_id: 11,
    };
    let (p2, opening2) = build_continuing_spend(
        &opening1,
        coin1,
        4,
        5,
        c.swap_htlc_b,
        180_000,
        CALL_FEE,
        EPOCH_ANCHOR,
        START_HEIGHT + 10,
    )
    .unwrap();
    assert_eq!(state_counters(&opening2), [0, START_HEIGHT + PERIOD_BLOCKS]);

    let coin2 = TxInput {
        slot_index: 4,
        amount: p2.body.outputs[0].amount,
        creation_id: 12,
    };
    assert_eq!(coin2.amount, INITIAL_BALANCE - BUDGET);

    // Cold recovery BEFORE recover_at is rejected (Policy).
    for early_h in [START_HEIGHT, RECOVER_AT - 1] {
        assert_eq!(
            build_recovery_close(&opening2, coin2, 6, MIN_CLOSE_FEE, EPOCH_ANCHOR, early_h).err(),
            Some(MmVaultCallError::Object(ObjectError::Policy))
        );
    }

    // Cold recovery AT recover_at succeeds with real V4 proof and sweeps full balance - fee!
    let mut rec_cold = c.cold_secret;
    let recovery = prove_recovery_close(
        &opening2,
        coin2,
        6,
        MIN_CLOSE_FEE,
        EPOCH_ANCHOR,
        RECOVER_AT,
        &mut rec_cold,
    )
    .expect("cold recovery at recover_at proves");
    assert_eq!(rec_cold, [0u8; 32]);

    let checked = verify_mm_vault_call(&recovery.page, &opening2, RECOVER_AT, &recovery.bundle)
        .expect("cold recovery V4 proof verifies");
    assert!(checked.terminal);
    assert_eq!(checked.authority, c.cold_key);
    assert_eq!(recovery.authority, c.cold_key);
    assert_eq!(recovery.page.body.outputs[0].owner, c.cold_key);
    assert_eq!(recovery.swept_amount, coin2.amount - MIN_CLOSE_FEE);
    assert_eq!(recovery.page.body.outputs[0].amount, coin2.amount - MIN_CLOSE_FEE);
    assert!(recovery.swept_amount > BUDGET);
    assert!(recovery.swept_amount > MAX_PAYOUT);

    // The exact same recovery page & real V4 proof are rejected before recover_at.
    assert_eq!(
        opening2.check_call(&recovery.page, RECOVER_AT - 1).err(),
        Some(ObjectError::Policy)
    );
    assert!(matches!(
        prove_v(
            &recovery.page,
            &opening2,
            RECOVER_AT - 1,
            c.cold_secret,
            auth_version_at(RECOVER_AT - 1),
        ),
        Err(ProveAuthorizationError::OwnerAuthStatement(_))
    ));
    assert!(matches!(
        verify_mm_vault_call(&recovery.page, &opening2, RECOVER_AT - 1, &recovery.bundle),
        Err(MmVaultCallError::Verify(VerifyAuthorizationError::OwnerAuthStatement(_)))
    ));

    // Cold recovery AFTER recover_at also succeeds with real V4 proof.
    let late_h = RECOVER_AT + 50_000;
    let mut late_cold = c.cold_secret;
    let late_recovery = prove_recovery_close(
        &opening2,
        coin2,
        6,
        VAULT_MAX_FEE,
        EPOCH_ANCHOR,
        late_h,
        &mut late_cold,
    )
    .expect("cold recovery after recover_at proves");
    assert_eq!(late_cold, [0u8; 32]);
    verify_mm_vault_call(&late_recovery.page, &opening2, late_h, &late_recovery.bundle)
        .expect("cold recovery after recover_at verifies");
    assert_eq!(late_recovery.swept_amount, coin2.amount - VAULT_MAX_FEE);

    // Cold recovery still enforces max_fee ceiling and pins output 0 to recovery_key.
    assert_eq!(
        build_recovery_close(&opening2, coin2, 6, VAULT_MAX_FEE + 1, EPOCH_ANCHOR, RECOVER_AT)
            .err(),
        Some(MmVaultCallError::Object(ObjectError::FeeLimit))
    );
    let redirected = with_body(&recovery.page, |b| b.outputs[0].owner = c.mallory);
    assert_eq!(
        opening2.check_call(&redirected, RECOVER_AT).err(),
        Some(ObjectError::Recipient)
    );

    // Even when hot spends drain the vault right down to the exact `min_retained_micronoid` floor,
    // cold recovery always leaves a strictly positive output (>= 1 μNOID, guaranteed by H-9!).
    let at_reserve_floor = TxInput {
        slot_index: 4,
        amount: MIN_RETAINED,
        creation_id: 13,
    };
    let floor_close = build_recovery_close(
        &opening2,
        at_reserve_floor,
        6,
        VAULT_MAX_FEE,
        EPOCH_ANCHOR,
        RECOVER_AT,
    )
    .expect("cold recovery closes cleanly from exact reserve floor");
    assert_eq!(floor_close.body.outputs[0].owner, c.cold_key);
    assert_eq!(floor_close.body.outputs[0].amount, MIN_RETAINED - VAULT_MAX_FEE);
    assert!(floor_close.body.outputs[0].amount > 0);
}
