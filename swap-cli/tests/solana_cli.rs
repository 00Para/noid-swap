//! End-to-end subprocess integration tests for `swap-cli sol <subcommand>`.

mod common;

use std::io::Write as _;
use std::path::Path;
use std::process::{Command, Stdio};

use common::http_node::MockNode;
use serde_json::{json, Value};
use sol_htlc::constants::{
    encode_base58_32, BPF_LOADER_UPGRADEABLE_ID, ESCROW_PDA_SEED, NATIVE_SOL_MINT,
};
use sol_htlc::crypto::{compute_lock_id, find_program_address};
use sol_htlc::state::{LockAccount, LockStatus};
use swap_cli::client::raw::verify_intent_bytes;
use swap_cli::params::{RotationGuard, TRIAL_START_HEIGHT};
use swap_cli::sol_params::{
    SolProfileName, DEVNET_GENESIS_HASH, ESCROW_RENT_LAMPORTS, SOLANA_RENT_EXEMPT_ZERO_BYTES,
    VAULT_RENT_LAMPORTS,
};
use swap_cli::sol_swapfile::{SolPhase, SolSwapFile};
use swap_cli::solkey::pubkey_b58;
use swap_cli::watch::sol::encode_base64;
use swap_cli::watch::{NoidInstance, NoidInstanceStatus, NoidObservation, RpcError};

const BIN: &str = env!("CARGO_BIN_EXE_swap-cli");

fn write_pass_file_600(path: &Path, pass: &str) {
    std::fs::write(path, format!("{pass}\n")).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
}

fn run_cli(
    args: &[&str],
    stdin_data: Option<&[u8]>,
    env_extra: &[(&str, &str)],
    home_dir: &Path,
) -> (bool, String, String) {
    let mut cmd = Command::new(BIN);
    cmd.args(args);
    cmd.env("NOID_SWAP_HOME", home_dir);
    for (k, v) in env_extra {
        cmd.env(k, v);
    }
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    if stdin_data.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }
    let mut child = cmd.spawn().expect("spawn swap-cli");
    if let Some(data) = stdin_data {
        let _ = child.stdin.as_mut().unwrap().write_all(data);
    }
    let out = child.wait_with_output().unwrap();
    (
        out.status.success(),
        String::from_utf8_lossy(&out.stdout).to_string(),
        String::from_utf8_lossy(&out.stderr).to_string(),
    )
}

fn make_sol_fixture_json(
    program_id: &[u8; 32],
    pd_addr: &[u8; 32],
    escrow_pda: Option<&[u8; 32]>,
    lock: Option<(&LockAccount, u64)>,
    slot: u64,
    block_time: i64,
    receiver_balance: u64,
) -> Value {
    let mut prog_bytes = vec![0u8; 36];
    prog_bytes[0..4].copy_from_slice(&2u32.to_le_bytes());
    prog_bytes[4..36].copy_from_slice(pd_addr);

    let mut pd_bytes = vec![0u8; 64];
    pd_bytes[0..4].copy_from_slice(&3u32.to_le_bytes());
    pd_bytes[4..12].copy_from_slice(&10u64.to_le_bytes());
    pd_bytes[12] = 0; // immutable
    pd_bytes[45..49].copy_from_slice(&[0x7f, 0x45, 0x4c, 0x46]);

    let mut calls = vec![
        json!({"method": "getGenesisHash", "result": DEVNET_GENESIS_HASH}),
        json!({"method": "getSlot", "result": slot}),
        json!({"method": "getBlockTime", "result": block_time}),
        json!({
            "method": "getAccountInfo",
            "result": {
                "context": {"slot": slot},
                "value": {
                    "lamports": 1_000_000,
                    "owner": encode_base58_32(&BPF_LOADER_UPGRADEABLE_ID).as_str(),
                    "executable": true,
                    "data": [encode_base64(&prog_bytes), "base64"]
                }
            }
        }),
        json!({
            "method": "getAccountInfo",
            "result": {
                "context": {"slot": slot},
                "value": {
                    "lamports": 10_000_000,
                    "owner": encode_base58_32(&BPF_LOADER_UPGRADEABLE_ID).as_str(),
                    "executable": false,
                    "data": [encode_base64(&pd_bytes), "base64"]
                }
            }
        }),
    ];

    if escrow_pda.is_some() {
        let escrow_val = match lock {
            Some((acc, lamports)) => json!({
                "lamports": lamports,
                "owner": encode_base58_32(program_id).as_str(),
                "executable": false,
                "data": [encode_base64(&acc.to_bytes()), "base64"]
            }),
            None => Value::Null,
        };
        calls.push(json!({
            "method": "getAccountInfo",
            "result": {"context": {"slot": slot}, "value": escrow_val}
        }));
    }

    calls.push(json!({
        "method": "getBalance",
        "result": {"context": {"slot": slot}, "value": receiver_balance}
    }));
    calls.push(json!({
        "method": "getMinimumBalanceForRentExemption",
        "result": SOLANA_RENT_EXEMPT_ZERO_BYTES
    }));
    calls.push(json!({
        "method": "getMinimumBalanceForRentExemption",
        "result": VAULT_RENT_LAMPORTS
    }));
    calls.push(json!({
        "method": "getMinimumBalanceForRentExemption",
        "result": ESCROW_RENT_LAMPORTS
    }));

    json!({"description": "test sol fixture", "calls": calls})
}

#[test]
fn sol_gates_prints_exact_profiles_and_rejects_inapplicable_flags() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    for (profile, expected_cluster, expected_d_offset, expected_rhs, expected_immut) in [
        ("sol-mainnet", "mainnet", 548u64, 442u64, true),
        ("sol-devnet", "devnet", 150u64, 99u64, false),
        ("sol-rehearsal", "devnet", 122u64, 69u64, false), // MEDIUM-2: pinned to Devnet!
    ] {
        let (ok, stdout, stderr) = run_cli(&["sol", "gates", "--profile", profile], None, &[], &home);
        assert!(ok, "stderr: {stderr}");
        let v: Value = serde_json::from_str(&stdout).unwrap();
        assert_eq!(v["profile"], profile);
        assert_eq!(v["cluster"], expected_cluster);
        assert_eq!(v["d_offset"], expected_d_offset);
        assert_eq!(v["rhs_i1"], expected_rhs);
        assert_eq!(v["requires_immutable_program"], expected_immut);
        if profile == "sol-mainnet" {
            assert_eq!(v["pinned_program_id"], "28uXQfRZ6XRRMDbet4XCPKvikuigLwxyz4uKLNucL1TW");
        } else {
            assert_eq!(v["pinned_program_id"], Value::Null);
        }
    }

    // LOW-6: inapplicable flags fail loudly!
    let (ok_bad, _, stderr) = run_cli(&["sol", "gates", "--profile", "sol-devnet", "--write"], None, &[], &home);
    assert!(!ok_bad);
    assert!(stderr.contains("does not accept --write"), "{stderr}");
}

#[test]
fn sol_cli_full_lifecycle_alice_bob_keys_secret_intent_and_tick() {
    let dir = tempfile::tempdir().unwrap();
    let alice_dir = dir.path().join("alice");
    let bob_dir = dir.path().join("bob");
    let alice_home = dir.path().join("home_alice");
    let bob_home = dir.path().join("home_bob");
    std::fs::create_dir_all(&alice_dir).unwrap();
    std::fs::create_dir_all(&bob_dir).unwrap();

    let pass_file = dir.path().join("pass.txt");
    write_pass_file_600(&pass_file, "super-secret-solana-passphrase");

    let alice_swap = alice_dir.join("alice.sol.swap.json");
    let bob_swap = bob_dir.join("bob.sol.swap.json");
    let bundle_file = alice_dir.join("bundle.sol.json");

    let prog = [0x11u8; 32];
    let (pd, _) = find_program_address(&[&prog], &BPF_LOADER_UPGRADEABLE_ID).unwrap();
    let alice_sol = [0x22u8; 32];
    let bob_sol = [0x33u8; 32];

    let prog_b58 = pubkey_b58(&prog);
    let alice_sol_b58 = pubkey_b58(&alice_sol);
    let bob_sol_b58 = pubkey_b58(&bob_sol);
    let alice_noid = swap_cli::htlc_harness::addr([0xaa; 32]).to_bech32();
    let bob_noid = swap_cli::htlc_harness::addr([0xbb; 32]).to_bech32();
    let h_create = (TRIAL_START_HEIGHT + 2_000).to_string();

    // 1. Mainnet fails closed (unpinned program ID)
    let bad_mainnet = alice_dir.join("mainnet.swap.json");
    let bad_bundle = alice_dir.join("mainnet.bundle.json");
    let (ok, _, stderr) = run_cli(
        &[
            "sol", "new-alice",
            "--out", bad_mainnet.to_str().unwrap(),
            "--bundle", bad_bundle.to_str().unwrap(),
            "--profile", "sol-mainnet",
            "--asset", "sol",
            "--sol-amount-units", "5000000",
            "--program-id", &prog_b58,
            "--alice-receiver", &alice_sol_b58,
            "--bob-sender", &bob_sol_b58,
            "--alice-noid", &alice_noid,
            "--bob-noid", &bob_noid,
            "--amount-micronoid", "10000000",
            "--fee-estimate", "10000",
            "--h-create", &h_create,
            "--passphrase-file", pass_file.to_str().unwrap(),
            "--fast-kdf",
        ],
        None,
        &[],
        &alice_home,
    );
    assert!(!ok);
    assert!(stderr.contains("does not match pinned Solana HTLC program ID"), "{stderr}");

    // 2. Devnet USDT fails closed
    let (ok, _, stderr) = run_cli(
        &[
            "sol", "new-alice",
            "--out", bad_mainnet.to_str().unwrap(),
            "--bundle", bad_bundle.to_str().unwrap(),
            "--profile", "sol-devnet",
            "--asset", "usdt",
            "--sol-amount-units", "5000000",
            "--program-id", &prog_b58,
            "--alice-receiver", &alice_sol_b58,
            "--bob-sender", &bob_sol_b58,
            "--alice-noid", &alice_noid,
            "--bob-noid", &bob_noid,
            "--amount-micronoid", "10000000",
            "--fee-estimate", "10000",
            "--h-create", &h_create,
            "--passphrase-file", pass_file.to_str().unwrap(),
            "--fast-kdf",
        ],
        None,
        &[],
        &alice_home,
    );
    assert!(!ok);
    assert!(stderr.contains("not allowlisted"), "{stderr}");

    // 3. Create Alice Devnet SOL swap + bundle
    let (ok, stdout, stderr) = run_cli(
        &[
            "sol", "new-alice",
            "--out", alice_swap.to_str().unwrap(),
            "--bundle", bundle_file.to_str().unwrap(),
            "--profile", "sol-devnet",
            "--asset", "sol",
            "--sol-amount-units", "5000000",
            "--program-id", &prog_b58,
            "--alice-receiver", &alice_sol_b58,
            "--bob-sender", &bob_sol_b58,
            "--alice-noid", &alice_noid,
            "--bob-noid", &bob_noid,
            "--amount-micronoid", "10000000",
            "--fee-estimate", "10000",
            "--h-create", &h_create,
            "--passphrase-file", pass_file.to_str().unwrap(),
            "--fast-kdf",
        ],
        None,
        &[],
        &alice_home,
    );
    assert!(ok, "stderr: {stderr}");
    let created: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(created["role"], "alice");
    assert_eq!(created["chain"], "solana");
    assert_eq!(created["asset"], "sol");

    // 4a. CRITICAL-5: `sol new-bob` refuses missing required off-chain term flags!
    let (ok_missing, _, stderr) = run_cli(
        &[
            "sol", "new-bob",
            "--bundle", bundle_file.to_str().unwrap(),
            "--out", bob_swap.to_str().unwrap(),
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(!ok_missing);
    assert!(stderr.contains("missing --profile"), "{stderr}");

    // 4b. CRITICAL-5: `sol new-bob` refuses bundle disagreeing with Bob's agreed terms!
    let (ok_mismatch, _, stderr) = run_cli(
        &[
            "sol", "new-bob",
            "--bundle", bundle_file.to_str().unwrap(),
            "--out", bob_swap.to_str().unwrap(),
            "--profile", "sol-devnet",
            "--asset", "sol",
            "--sol-amount-units", "9999999",
            "--amount-micronoid", "10000000",
            "--program-id", &prog_b58,
            "--bob-noid", &bob_noid,
            "--bob-sender", &bob_sol_b58,
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(!ok_mismatch);
    assert!(stderr.contains("disagrees with Bob's terms"), "{stderr}");

    // 4c. Valid `sol new-bob` with matching off-chain terms succeeds
    let (ok, stdout, stderr) = run_cli(
        &[
            "sol", "new-bob",
            "--bundle", bundle_file.to_str().unwrap(),
            "--out", bob_swap.to_str().unwrap(),
            "--profile", "sol-devnet",
            "--asset", "sol",
            "--sol-amount-units", "5000000",
            "--amount-micronoid", "10000000",
            "--program-id", &prog_b58,
            "--bob-noid", &bob_noid,
            "--bob-sender", &bob_sol_b58,
            "--alice-receiver", &alice_sol_b58,
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(ok, "stderr: {stderr}");
    let bob_created: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(bob_created["role"], "bob");
    assert_eq!(bob_created["hashlock"], created["hashlock"]);

    // 4d. HIGH-9 (T9): HashlockRegistry refuses creating a second Bob swap file with the same hashlock!
    let bob_swap_dup = bob_dir.join("bob_dup.sol.swap.json");
    let (ok_t9, _, stderr) = run_cli(
        &[
            "sol", "new-bob",
            "--bundle", bundle_file.to_str().unwrap(),
            "--out", bob_swap_dup.to_str().unwrap(),
            "--profile", "sol-devnet",
            "--asset", "sol",
            "--sol-amount-units", "5000000",
            "--amount-micronoid", "10000000",
            "--program-id", &prog_b58,
            "--bob-noid", &bob_noid,
            "--bob-sender", &bob_sol_b58,
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(!ok_t9);
    assert!(stderr.contains("hashlock already used"), "{stderr}");

    // 5. Attach Solana key to Alice (hex via stdin) & emit on pipe
    let alice_seed_hex = "7c".repeat(32);
    let (ok, stdout, stderr) = run_cli(
        &[
            "sol", "solkey", "new",
            "--swap", alice_swap.to_str().unwrap(),
            "--pubkey", &alice_sol_b58,
            "--seed-stdin",
            "--passphrase-file", pass_file.to_str().unwrap(),
            "--fast-kdf",
        ],
        Some(format!("{alice_seed_hex}\n").as_bytes()),
        &[],
        &alice_home,
    );
    assert!(ok, "stderr: {stderr}");
    assert!(!stdout.contains(&alice_seed_hex));

    // MEDIUM-3: refuses overwriting existing sol_key
    let (ok_ow, _, stderr) = run_cli(
        &[
            "sol", "solkey", "new",
            "--swap", alice_swap.to_str().unwrap(),
            "--pubkey", &alice_sol_b58,
            "--seed-stdin",
            "--passphrase-file", pass_file.to_str().unwrap(),
            "--fast-kdf",
        ],
        Some(format!("{}\n", "7d".repeat(32)).as_bytes()),
        &[],
        &alice_home,
    );
    assert!(!ok_ow);
    assert!(stderr.contains("refusing to overwrite"), "{stderr}");

    let (ok, stdout, stderr) = run_cli(
        &["sol", "solkey", "address", "--swap", alice_swap.to_str().unwrap()],
        None,
        &[],
        &alice_home,
    );
    assert!(ok, "stderr: {stderr}");
    let addr_v: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(addr_v["pubkey"], alice_sol_b58);
    assert_eq!(addr_v["sealed"], true);

    let (ok, stdout, stderr) = run_cli(
        &[
            "sol", "solkey", "emit",
            "--swap", alice_swap.to_str().unwrap(),
            "--passphrase-file", pass_file.to_str().unwrap(),
        ],
        None,
        &[],
        &alice_home,
    );
    assert!(ok, "stderr: {stderr}");
    assert_eq!(stdout.trim(), alice_seed_hex);

    // 6. Emit Alice's claim secret on pipe & verify Poseidon2b parity; Bob refuses `sol secret`
    let (ok, secret_out, stderr) = run_cli(
        &[
            "sol", "secret",
            "--swap", alice_swap.to_str().unwrap(),
            "--passphrase-file", pass_file.to_str().unwrap(),
        ],
        None,
        &[],
        &alice_home,
    );
    assert!(ok, "stderr: {stderr}");
    let secret_hex = secret_out.trim();
    assert_eq!(secret_hex.len(), 64);
    let secret_bytes: [u8; 32] = hex::decode(secret_hex).unwrap().try_into().unwrap();
    let expected_hashlock = format!("0x{}", hex::encode(sol_poseidon2b::addr_raw(&secret_bytes)));
    assert_eq!(created["hashlock"].as_str().unwrap(), expected_hashlock);

    let (ok_bob_sec, _, _) = run_cli(
        &[
            "sol", "secret",
            "--swap", bob_swap.to_str().unwrap(),
            "--passphrase-file", pass_file.to_str().unwrap(),
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(!ok_bob_sec);

    // 7. Intent set & clear (with canonical escrow PDA + `--force` guard!)
    let timelock = 1_700_001_200i64;
    let lock_addr = sol_poseidon2b::addr_raw(&secret_bytes);
    let lock_id = compute_lock_id(&bob_sol, &alice_sol, &NATIVE_SOL_MINT, 5_000_000, &lock_addr, timelock);
    let lock_id_hex = hex::encode(lock_id);
    let (escrow_pda, escrow_bump) = find_program_address(&[ESCROW_PDA_SEED, &lock_id], &prog).unwrap();
    let escrow_b58 = pubkey_b58(&escrow_pda);

    let (ok, stdout, stderr) = run_cli(
        &[
            "sol", "intent", "set",
            "--swap", bob_swap.to_str().unwrap(),
            "--kind", "lock_sol",
            "--lock-id", &lock_id_hex,
            "--escrow-pda", &escrow_b58,
            "--timelock", &timelock.to_string(),
            "--signature", "5fakeSig1111",
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(ok, "stderr: {stderr}");
    let iv: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(iv["pending_intent"]["kind"], "lock_sol");

    // HIGH-9: `sol intent clear` refuses dropping active `lock_sol` without `--force`!
    let (ok_no_force, _, stderr) = run_cli(
        &["sol", "intent", "clear", "--swap", bob_swap.to_str().unwrap()],
        None,
        &[],
        &bob_home,
    );
    assert!(!ok_no_force);
    assert!(stderr.contains("--force"), "{stderr}");

    // Succeeds with `--force`!
    let (ok, stdout, stderr) = run_cli(
        &["sol", "intent", "clear", "--swap", bob_swap.to_str().unwrap(), "--force"],
        None,
        &[],
        &bob_home,
    );
    assert!(ok, "stderr: {stderr}");
    let iv2: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(iv2["pending_intent"], Value::Null);

    // 8. Dual-RPC `sol tick --write`: Bob observes Claimed escrow_pda -> ClaimNoid + secret_learned (never printed!)
    let h_funded = TRIAL_START_HEIGHT + 2_025;
    let noid_obs = NoidObservation {
        observed_at: Some(1_700_000_200),
        tip: h_funded,
        next_call_height: h_funded + 1,
        instances: vec![NoidInstanceStatus {
            instance: NoidInstance { slot_index: 0, creation_id: 1, amount_micronoid: 10_000_000 },
            matches_opening: Some(true),
            active_authority: None,
        }],
        ..Default::default()
    };
    let noid_fix = dir.path().join("noid.obs.json");
    std::fs::write(&noid_fix, serde_json::to_vec_pretty(&noid_obs).unwrap()).unwrap();

    let claimed_acc = LockAccount {
        status: LockStatus::Claimed,
        escrow_bump,
        vault_bump: 0,
        lock_id,
        sender: bob_sol,
        receiver: alice_sol,
        mint: NATIVE_SOL_MINT,
        lock_addr,
        amount: 5_000_000,
        timelock,
        rent_lamports: ESCROW_RENT_LAMPORTS,
        revealed_secret: secret_bytes,
    };
    let sol_fix_1 = dir.path().join("sol1.fixture.json");
    let sol_fix_2 = dir.path().join("sol2.fixture.json");
    std::fs::write(
        &sol_fix_1,
        serde_json::to_vec_pretty(&make_sol_fixture_json(
            &prog,
            &pd,
            Some(&escrow_pda),
            Some((&claimed_acc, ESCROW_RENT_LAMPORTS)),
            500,
            1_700_000_200,
            6_000_000,
        ))
        .unwrap(),
    )
    .unwrap();
    std::fs::write(
        &sol_fix_2,
        serde_json::to_vec_pretty(&make_sol_fixture_json(
            &prog,
            &pd,
            Some(&escrow_pda),
            Some((&claimed_acc, ESCROW_RENT_LAMPORTS)),
            502,
            1_700_000_205,
            6_000_000,
        ))
        .unwrap(),
    )
    .unwrap();

    // HIGH-8: Passing mismatched `--escrow-pda` against `--lock-id` is refused!
    let wrong_pda_b58 = pubkey_b58(&[0x99u8; 32]);
    let (ok_bad_pda, _, stderr) = run_cli(
        &[
            "sol", "tick",
            "--swap", bob_swap.to_str().unwrap(),
            "--noid-fixture", noid_fix.to_str().unwrap(),
            "--sol-fixture", sol_fix_1.to_str().unwrap(),
            "--sol-fixture-2", sol_fix_2.to_str().unwrap(),
            "--escrow-pda", &wrong_pda_b58,
            "--lock-id", &lock_id_hex,
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(!ok_bad_pda);
    assert!(stderr.contains("canonical escrow PDA"), "{stderr}");

    // LOW-6: Passing inapplicable `--apply` to `sol tick` fails loudly!
    let (ok_apply, _, stderr) = run_cli(
        &[
            "sol", "tick",
            "--swap", bob_swap.to_str().unwrap(),
            "--noid-fixture", noid_fix.to_str().unwrap(),
            "--sol-fixture", sol_fix_1.to_str().unwrap(),
            "--apply",
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(!ok_apply);
    assert!(stderr.contains("does not accept --apply"), "{stderr}");

    // Valid dual-RPC `sol tick --write` (notice `--escrow-pda` is even auto-derived from `--lock-id`!)
    let (ok, stdout, stderr) = run_cli(
        &[
            "sol", "tick",
            "--swap", bob_swap.to_str().unwrap(),
            "--noid-fixture", noid_fix.to_str().unwrap(),
            "--sol-fixture", sol_fix_1.to_str().unwrap(),
            "--sol-fixture-2", sol_fix_2.to_str().unwrap(),
            "--lock-id", &lock_id_hex,
            "--write",
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(ok, "stderr: {stderr}");
    // Secret MUST NEVER appear in stdout JSON!
    assert!(!stdout.contains(secret_hex), "secret leaked to stdout: {stdout}");
    let tv: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(tv["action"]["kind"], "claim_noid");
    assert_eq!(tv["action"]["secret_hex_redacted"], true);
    assert_eq!(tv["next_phase"], "sol_claimed");
    assert_eq!(tv["secret_learned"], true);
    assert_eq!(tv["written"], true);

    // Persisted Bob swapfile now holds SolClaimed, verified revealed_secret_hex, AND observed_escrow_pda!
    let bob_reloaded = SolSwapFile::load(&bob_swap).unwrap();
    assert_eq!(bob_reloaded.phase, SolPhase::SolClaimed);
    assert_eq!(bob_reloaded.observed_lock_id.as_deref(), Some(lock_id_hex.as_str()));
    assert_eq!(bob_reloaded.observed_escrow_pda.as_deref(), Some(escrow_b58.as_str()));
    assert_eq!(bob_reloaded.observed_timelock, Some(timelock));
    assert_eq!(bob_reloaded.noid_funded_slot, Some((0, 1)));
    assert_eq!(bob_reloaded.verified_revealed_secret().unwrap(), Some(secret_bytes));
}

#[test]
fn sol_cli_json_keypair_usdc_tamper_and_duplicate_fixture_rejection() {
    let dir = tempfile::tempdir().unwrap();
    let alice_dir = dir.path().join("alice");
    let bob_dir = dir.path().join("bob");
    let alice_home = dir.path().join("home_alice");
    let bob_home = dir.path().join("home_bob");
    std::fs::create_dir_all(&alice_dir).unwrap();
    std::fs::create_dir_all(&bob_dir).unwrap();

    let alice_swap = alice_dir.join("alice_usdc.sol.swap.json");
    let bob_swap = bob_dir.join("bob_usdc.sol.swap.json");
    let bundle_file = alice_dir.join("bundle_usdc.sol.json");
    let tampered_bundle = bob_dir.join("tampered.sol.json");

    let prog = [0x11u8; 32];
    let (pd, _) = find_program_address(&[&prog], &BPF_LOADER_UPGRADEABLE_ID).unwrap();
    let alice_sol = [0x22u8; 32];
    let bob_sol = [0x33u8; 32];
    let prog_b58 = pubkey_b58(&prog);
    let alice_sol_b58 = pubkey_b58(&alice_sol);
    let bob_sol_b58 = pubkey_b58(&bob_sol);
    let alice_noid = swap_cli::htlc_harness::addr([0xaa; 32]).to_bech32();
    let bob_noid = swap_cli::htlc_harness::addr([0xbb; 32]).to_bech32();
    let h_create = (TRIAL_START_HEIGHT + 2_000).to_string();
    let env = [("SOL_TEST_PASS", "devnet-usdc-passphrase-999")];

    // 1. Create Devnet USDC swap using --passphrase-env
    let (ok, stdout, stderr) = run_cli(
        &[
            "sol", "new-alice",
            "--out", alice_swap.to_str().unwrap(),
            "--bundle", bundle_file.to_str().unwrap(),
            "--profile", "sol-devnet",
            "--asset", "usdc",
            "--sol-amount-units", "5000000",
            "--program-id", &prog_b58,
            "--alice-receiver", &alice_sol_b58,
            "--bob-sender", &bob_sol_b58,
            "--alice-noid", &alice_noid,
            "--bob-noid", &bob_noid,
            "--amount-micronoid", "10000000",
            "--fee-estimate", "10000",
            "--h-create", &h_create,
            "--passphrase-env", "SOL_TEST_PASS",
            "--fast-kdf",
        ],
        None,
        &env,
        &alice_home,
    );
    assert!(ok, "stderr: {stderr}");
    let created: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(created["asset"], "usdc");
    assert_eq!(created["mint"], "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");

    // 2. Tampered bundle (wrong mint) is refused by `sol new-bob`
    let mut b_json: Value =
        serde_json::from_slice(&std::fs::read(&bundle_file).unwrap()).unwrap();
    b_json["sol"]["mint"] = json!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"); // Mainnet USDC on Devnet!
    std::fs::write(&tampered_bundle, serde_json::to_vec_pretty(&b_json).unwrap()).unwrap();
    let (ok_tamper, _, stderr) = run_cli(
        &[
            "sol", "new-bob",
            "--bundle", tampered_bundle.to_str().unwrap(),
            "--out", bob_swap.to_str().unwrap(),
            "--profile", "sol-devnet",
            "--asset", "usdc",
            "--sol-amount-units", "5000000",
            "--amount-micronoid", "10000000",
            "--program-id", &prog_b58,
            "--bob-noid", &bob_noid,
            "--bob-sender", &bob_sol_b58,
        ],
        None,
        &env,
        &bob_home,
    );
    assert!(!ok_tamper);
    assert!(stderr.contains("mint"), "{stderr}");

    // 3. Valid `new-bob` + 64-byte Solana CLI JSON keypair array piped to `solkey new`
    let (ok, _, stderr) = run_cli(
        &[
            "sol", "new-bob",
            "--bundle", bundle_file.to_str().unwrap(),
            "--out", bob_swap.to_str().unwrap(),
            "--profile", "sol-devnet",
            "--asset", "usdc",
            "--sol-amount-units", "5000000",
            "--amount-micronoid", "10000000",
            "--program-id", &prog_b58,
            "--bob-noid", &bob_noid,
            "--bob-sender", &bob_sol_b58,
        ],
        None,
        &env,
        &bob_home,
    );
    assert!(ok, "stderr: {stderr}");

    // MEDIUM-3: 64-byte JSON array with mismatched pubkey [32..64] is REFUSED!
    let mut bad_arr = Vec::with_capacity(64);
    for i in 0..32u8 {
        bad_arr.push((i + 10).to_string());
    }
    for &b in &alice_sol {
        bad_arr.push(b.to_string()); // Alice's pubkey instead of Bob's!
    }
    let bad_kp_json = format!("[{}]", bad_arr.join(","));
    let (ok_bad_kp, _, stderr) = run_cli(
        &[
            "sol", "solkey", "new",
            "--swap", bob_swap.to_str().unwrap(),
            "--pubkey", &bob_sol_b58,
            "--seed-stdin",
            "--passphrase-env", "SOL_TEST_PASS",
            "--fast-kdf",
        ],
        Some(bad_kp_json.as_bytes()),
        &env,
        &bob_home,
    );
    assert!(!ok_bad_kp);
    assert!(stderr.contains("do not match expected --pubkey"), "{stderr}");

    // Matching 64-byte JSON array succeeds
    let mut arr = Vec::with_capacity(64);
    for i in 0..32u8 {
        arr.push((i + 10).to_string());
    }
    for &b in &bob_sol {
        arr.push(b.to_string());
    }
    let kp_json = format!("[{}]", arr.join(","));
    let (ok, _, stderr) = run_cli(
        &[
            "sol", "solkey", "new",
            "--swap", bob_swap.to_str().unwrap(),
            "--pubkey", &bob_sol_b58,
            "--seed-stdin",
            "--passphrase-env", "SOL_TEST_PASS",
            "--fast-kdf",
        ],
        Some(kp_json.as_bytes()),
        &env,
        &bob_home,
    );
    assert!(ok, "stderr: {stderr}");

    let (ok, emit_out, stderr) = run_cli(
        &[
            "sol", "solkey", "emit",
            "--swap", bob_swap.to_str().unwrap(),
            "--passphrase-env", "SOL_TEST_PASS",
        ],
        None,
        &env,
        &bob_home,
    );
    assert!(ok, "stderr: {stderr}");
    let expected_seed: [u8; 32] = core::array::from_fn(|i| (i + 10) as u8);
    assert_eq!(emit_out.trim(), hex::encode(expected_seed));

    // 4. Duplicate --sol-fixture and --sol-fixture-2 is refused!
    let noid_obs = NoidObservation {
        observed_at: Some(1_700_000_000),
        tip: TRIAL_START_HEIGHT + 2_005,
        next_call_height: TRIAL_START_HEIGHT + 2_006,
        ..Default::default()
    };
    let noid_fix = dir.path().join("noid2.obs.json");
    std::fs::write(&noid_fix, serde_json::to_vec_pretty(&noid_obs).unwrap()).unwrap();
    let sol_fix = dir.path().join("sol_dup.fixture.json");
    std::fs::write(
        &sol_fix,
        serde_json::to_vec_pretty(&make_sol_fixture_json(
            &prog,
            &pd,
            None,
            None,
            100,
            1_700_000_000,
            1_000_000,
        ))
        .unwrap(),
    )
    .unwrap();

    let (ok_dup, _, stderr) = run_cli(
        &[
            "sol", "tick",
            "--swap", alice_swap.to_str().unwrap(),
            "--noid-fixture", noid_fix.to_str().unwrap(),
            "--sol-fixture", sol_fix.to_str().unwrap(),
            "--sol-fixture-2", sol_fix.to_str().unwrap(),
        ],
        None,
        &env,
        &alice_home,
    );
    assert!(!ok_dup);
    assert!(stderr.contains("different file"), "{stderr}");
}

#[test]
fn sol_cli_audit_guards_standalone_solkey_file_stdout_passperms_selftest_and_readonly_withhold() {
    let dir = tempfile::tempdir().unwrap();
    let alice_dir = dir.path().join("alice");
    let bob_dir = dir.path().join("bob");
    let alice_home = dir.path().join("home_alice");
    let bob_home = dir.path().join("home_bob");
    std::fs::create_dir_all(&alice_dir).unwrap();
    std::fs::create_dir_all(&bob_dir).unwrap();

    let prog = [0x11u8; 32];
    let (pd, _) = find_program_address(&[&prog], &BPF_LOADER_UPGRADEABLE_ID).unwrap();
    let alice_sol = [0x22u8; 32];
    let bob_sol = [0x33u8; 32];
    let prog_b58 = pubkey_b58(&prog);
    let alice_sol_b58 = pubkey_b58(&alice_sol);
    let bob_sol_b58 = pubkey_b58(&bob_sol);
    let alice_noid = swap_cli::htlc_harness::addr([0xaa; 32]).to_bech32();
    let bob_noid = swap_cli::htlc_harness::addr([0xbb; 32]).to_bech32();
    let h_create_u64 = TRIAL_START_HEIGHT + 2_000;
    let h_create = h_create_u64.to_string();

    let pass_file = dir.path().join("pass.txt");
    write_pass_file_600(&pass_file, "audit-guards-passphrase-2026");

    // 1. MEDIUM-6: group/world-readable passphrase file is refused with chmod 600 hint!
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let loose_pass = dir.path().join("loose.txt");
        std::fs::write(&loose_pass, "audit-guards-passphrase-2026\n").unwrap();
        std::fs::set_permissions(&loose_pass, std::fs::Permissions::from_mode(0o644)).unwrap();
        let tmp_kf = dir.path().join("loose_kf.json");
        let (ok, _, stderr) = run_cli(
            &[
                "sol", "solkey", "new",
                "--out", tmp_kf.to_str().unwrap(),
                "--pubkey", &alice_sol_b58,
                "--seed-stdin",
                "--passphrase-file", loose_pass.to_str().unwrap(),
                "--fast-kdf",
            ],
            Some(format!("{}\n", "88".repeat(32)).as_bytes()),
            &[],
            &alice_home,
        );
        assert!(!ok);
        assert!(stderr.contains("chmod 600"), "{stderr}");
    }

    // 2. MEDIUM-3: standalone `sol solkey new --out KEYFILE` accepting `live.js keygen --stdout` JSON
    //    AND passing `--sol-key KEYFILE` directly to `sol new-alice` & `sol new-bob`!
    let alice_kf = alice_dir.join("alice.solkey.json");
    let alice_seed_hex = "91".repeat(32);
    let kg_json = format!(r#"{{"address":"{alice_sol_b58}","seedHex":"{alice_seed_hex}"}}"#);
    let (ok, stdout, stderr) = run_cli(
        &[
            "sol", "solkey", "new",
            "--out", alice_kf.to_str().unwrap(),
            "--pubkey", &alice_sol_b58,
            "--seed-stdin",
            "--passphrase-file", pass_file.to_str().unwrap(),
            "--fast-kdf",
        ],
        Some(kg_json.as_bytes()),
        &[],
        &alice_home,
    );
    assert!(ok, "stderr: {stderr}");
    assert_eq!(serde_json::from_str::<Value>(&stdout).unwrap()["pubkey"], alice_sol_b58);

    let alice_swap = alice_dir.join("alice.swap.json");
    let bundle_file = alice_dir.join("alice.bundle.json");
    let (ok, stdout, stderr) = run_cli(
        &[
            "sol", "new-alice",
            "--out", alice_swap.to_str().unwrap(),
            "--bundle", bundle_file.to_str().unwrap(),
            "--profile", "sol-rehearsal",
            "--asset", "sol",
            "--sol-amount-units", "5000000",
            "--program-id", &prog_b58,
            "--alice-receiver", &alice_sol_b58,
            "--bob-sender", &bob_sol_b58,
            "--alice-noid", &alice_noid,
            "--bob-noid", &bob_noid,
            "--amount-micronoid", "10000000",
            "--fee-estimate", "10000",
            "--h-create", &h_create,
            "--sol-key", alice_kf.to_str().unwrap(),
            "--passphrase-file", pass_file.to_str().unwrap(),
            "--fast-kdf",
        ],
        None,
        &[],
        &alice_home,
    );
    assert!(ok, "stderr: {stderr}");
    assert_eq!(serde_json::from_str::<Value>(&stdout).unwrap()["sol_key_attached"], true);

    // 3. MEDIUM-4: `sol secret` and `sol solkey emit` REFUSE regular-file stdout redirection!
    #[cfg(unix)]
    {
        let disk_leak = dir.path().join("leaked_secret.txt");
        let f_out = std::fs::File::create(&disk_leak).unwrap();
        let status = Command::new(BIN)
            .args([
                "sol", "secret",
                "--swap", alice_swap.to_str().unwrap(),
                "--passphrase-file", pass_file.to_str().unwrap(),
            ])
            .env("NOID_SWAP_HOME", &alice_home)
            .stdout(Stdio::from(f_out))
            .stderr(Stdio::piped())
            .output()
            .unwrap();
        assert!(!status.status.success(), "sol secret MUST refuse regular-file stdout");
        let stderr = String::from_utf8_lossy(&status.stderr);
        assert!(stderr.contains("regular file"), "{stderr}");
        assert!(std::fs::read(&disk_leak).unwrap().is_empty());

        let disk_leak_key = dir.path().join("leaked_key.txt");
        let f_out2 = std::fs::File::create(&disk_leak_key).unwrap();
        let status2 = Command::new(BIN)
            .args([
                "sol", "solkey", "emit",
                "--swap", alice_swap.to_str().unwrap(),
                "--passphrase-file", pass_file.to_str().unwrap(),
            ])
            .env("NOID_SWAP_HOME", &alice_home)
            .stdout(Stdio::from(f_out2))
            .stderr(Stdio::piped())
            .output()
            .unwrap();
        assert!(!status2.status.success(), "sol solkey emit MUST refuse regular-file stdout");
        let stderr2 = String::from_utf8_lossy(&status2.stderr);
        assert!(stderr2.contains("regular file"), "{stderr2}");
        assert!(std::fs::read(&disk_leak_key).unwrap().is_empty());
    }

    // 4. Create Bob swapfile (sol-rehearsal) + run real `sol selftest` (`MEDIUM-8`)!
    let bob_swap = bob_dir.join("bob.swap.json");
    let (ok, _, stderr) = run_cli(
        &[
            "sol", "new-bob",
            "--bundle", bundle_file.to_str().unwrap(),
            "--out", bob_swap.to_str().unwrap(),
            "--profile", "sol-rehearsal",
            "--asset", "sol",
            "--sol-amount-units", "5000000",
            "--amount-micronoid", "10000000",
            "--program-id", &prog_b58,
            "--bob-noid", &bob_noid,
            "--bob-sender", &bob_sol_b58,
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(ok, "stderr: {stderr}");

    let (ok, st_out, stderr) = run_cli(
        &[
            "sol", "selftest",
            "--swap", bob_swap.to_str().unwrap(),
            "--call-height", &(h_create_u64 + 21).to_string(),
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(ok, "stderr: {stderr}");
    let st_v: Value = serde_json::from_str(&st_out).unwrap();
    assert_eq!(st_v["client_r_selftest"], "passed");
    assert_eq!(st_v["build_id"], swap_cli::build_id());
    let bob_after_st = SolSwapFile::load(&bob_swap).unwrap();
    assert!(bob_after_st.client_r_selftest.is_some());

    // 5. LOW-5 & CRITICAL-3:
    //    First tick (`--write`) records `noid_funded_at_height` and `noid_funded_slot` -> Wait.
    //    Second tick 18 blocks later WITHOUT `--write` -> `lock_sol` parameters MUST be withheld (`LOW-5`)!
    //    Third tick WITH `--write` -> prints `lock_id_hex` and `timelock` AND marks `noid_funded_final = true`!
    let t0 = 1_750_000_000i64;
    let noid1 = NoidObservation {
        observed_at: Some(t0 as u64),
        tip: h_create_u64 + 1,
        tip_time: Some(t0 as u64),
        next_call_height: h_create_u64 + 2,
        instances: vec![NoidInstanceStatus {
            instance: NoidInstance { slot_index: 3, creation_id: 77, amount_micronoid: 10_000_000 },
            matches_opening: Some(true),
            active_authority: None,
        }],
        ..Default::default()
    };
    let noid1_path = dir.path().join("noid1.obs.json");
    std::fs::write(&noid1_path, serde_json::to_vec_pretty(&noid1).unwrap()).unwrap();

    let noid2 = NoidObservation {
        observed_at: Some(t0 as u64),
        tip: h_create_u64 + 19, // +18 blocks on same (slot=3, cid=77) -> final!
        tip_time: Some(t0 as u64),
        next_call_height: h_create_u64 + 20,
        instances: vec![NoidInstanceStatus {
            instance: NoidInstance { slot_index: 3, creation_id: 77, amount_micronoid: 10_000_000 },
            matches_opening: Some(true),
            active_authority: None,
        }],
        ..Default::default()
    };
    let noid2_path = dir.path().join("noid2.obs.json");
    std::fs::write(&noid2_path, serde_json::to_vec_pretty(&noid2).unwrap()).unwrap();

    let sol_empty = dir.path().join("sol_empty.fixture.json");
    std::fs::write(
        &sol_empty,
        serde_json::to_vec_pretty(&make_sol_fixture_json(
            &prog,
            &pd,
            None,
            None,
            200,
            t0,
            1_000_000,
        ))
        .unwrap(),
    )
    .unwrap();

    let (ok, out1, stderr) = run_cli(
        &[
            "sol", "tick",
            "--swap", bob_swap.to_str().unwrap(),
            "--noid-fixture", noid1_path.to_str().unwrap(),
            "--sol-fixture", sol_empty.to_str().unwrap(),
            "--now", &t0.to_string(),
            "--write",
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(ok, "stderr: {stderr}");
    assert_eq!(serde_json::from_str::<Value>(&out1).unwrap()["action"]["kind"], "wait");
    let bob_f1 = SolSwapFile::load(&bob_swap).unwrap();
    assert_eq!(bob_f1.noid_funded_at_height, Some(h_create_u64 + 1));
    assert_eq!(bob_f1.noid_funded_slot, Some((3, 77)));
    assert!(!bob_f1.noid_funded_final);

    // Read-only tick (no `--write`): spend parameters withheld (`LOW-5`)!
    let (ok, ro_out, stderr) = run_cli(
        &[
            "sol", "tick",
            "--swap", bob_swap.to_str().unwrap(),
            "--noid-fixture", noid2_path.to_str().unwrap(),
            "--sol-fixture", sol_empty.to_str().unwrap(),
            "--now", &t0.to_string(),
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(ok, "stderr: {stderr}");
    let ro_v: Value = serde_json::from_str(&ro_out).unwrap();
    assert_eq!(ro_v["action"]["kind"], "lock_sol");
    assert_eq!(ro_v["action"]["parameters"], "withheld");
    assert!(ro_v["action"].get("lock_id_hex").is_none());
    assert!(ro_v["action"].get("timelock").is_none());

    // Write tick (`--write`): prints lock_id_hex + timelock AND sets noid_funded_final = true!
    let (ok, w_out, stderr) = run_cli(
        &[
            "sol", "tick",
            "--swap", bob_swap.to_str().unwrap(),
            "--noid-fixture", noid2_path.to_str().unwrap(),
            "--sol-fixture", sol_empty.to_str().unwrap(),
            "--now", &t0.to_string(),
            "--write",
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(ok, "stderr: {stderr}");
    let w_v: Value = serde_json::from_str(&w_out).unwrap();
    assert_eq!(w_v["action"]["kind"], "lock_sol");
    assert!(w_v["action"]["lock_id_hex"].as_str().unwrap().len() == 64);
    assert_eq!(w_v["action"]["timelock"], t0 + 600);
    let bob_f2 = SolSwapFile::load(&bob_swap).unwrap();
    assert!(bob_f2.noid_funded_final);
}

// ------------------------------------------------------------------ Live Local 127.0.0.1 HTTP JSON-RPC Tests

fn now_unix_s() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

/// Spawn a real local `127.0.0.1` TCP HTTP JSON-RPC mock Solana node (100% offline).
fn spawn_sol_http_node(
    program_id: [u8; 32],
    pd_addr: [u8; 32],
    escrow_pda: Option<[u8; 32]>,
    lock: Option<(LockAccount, u64)>,
    slot: u64,
    block_time: i64,
    receiver_balance: u64,
) -> MockNode {
    spawn_sol_http_node_with_genesis(
        program_id,
        pd_addr,
        escrow_pda,
        lock,
        slot,
        block_time,
        receiver_balance,
        DEVNET_GENESIS_HASH,
    )
}

fn spawn_sol_http_node_with_genesis(
    program_id: [u8; 32],
    pd_addr: [u8; 32],
    escrow_pda: Option<[u8; 32]>,
    lock: Option<(LockAccount, u64)>,
    slot: u64,
    block_time: i64,
    receiver_balance: u64,
    genesis_hash: &str,
) -> MockNode {
    let genesis_hash = genesis_hash.to_string();
    let mut prog_bytes = vec![0u8; 36];
    prog_bytes[0..4].copy_from_slice(&2u32.to_le_bytes());
    prog_bytes[4..36].copy_from_slice(&pd_addr);

    let mut pd_bytes = vec![0u8; 64];
    pd_bytes[0..4].copy_from_slice(&3u32.to_le_bytes());
    pd_bytes[4..12].copy_from_slice(&10u64.to_le_bytes());
    pd_bytes[12] = 0; // immutable (no upgrade authority)
    pd_bytes[45..49].copy_from_slice(&[0x7f, 0x45, 0x4c, 0x46]);

    let prog_b58 = encode_base58_32(&program_id).as_str().to_string();
    let pd_b58 = encode_base58_32(&pd_addr).as_str().to_string();
    let escrow_b58 = escrow_pda.map(|p| encode_base58_32(&p).as_str().to_string());
    let loader_b58 = encode_base58_32(&BPF_LOADER_UPGRADEABLE_ID).as_str().to_string();
    let prog_b64 = encode_base64(&prog_bytes);
    let pd_b64 = encode_base64(&pd_bytes);
    let lock_payload = lock.map(|(acc, lamp)| (encode_base64(&acc.to_bytes()), lamp));

    MockNode::spawn(move |method, params| match method {
        "getGenesisHash" => Ok(json!(genesis_hash)),
        "getSlot" => Ok(json!(slot)),
        "getBlockTime" => Ok(json!(block_time)),
        "getAccountInfo" => {
            let pk = params[0].as_str().unwrap_or("");
            if pk == prog_b58 {
                Ok(json!({
                    "context": {"slot": slot},
                    "value": {
                        "lamports": 1_000_000,
                        "owner": loader_b58,
                        "executable": true,
                        "data": [prog_b64, "base64"]
                    }
                }))
            } else if pk == pd_b58 {
                Ok(json!({
                    "context": {"slot": slot},
                    "value": {
                        "lamports": 10_000_000,
                        "owner": loader_b58,
                        "executable": false,
                        "data": [pd_b64, "base64"]
                    }
                }))
            } else if escrow_b58.as_deref() == Some(pk) {
                let val = match &lock_payload {
                    Some((b64, lamp)) => json!({
                        "lamports": lamp,
                        "owner": prog_b58,
                        "executable": false,
                        "data": [b64, "base64"]
                    }),
                    None => Value::Null,
                };
                Ok(json!({"context": {"slot": slot}, "value": val}))
            } else {
                Ok(json!({"context": {"slot": slot}, "value": null}))
            }
        }
        "getBalance" => Ok(json!({"context": {"slot": slot}, "value": receiver_balance})),
        "getMinimumBalanceForRentExemption" => match params[0].as_u64() {
            Some(0) => Ok(json!(SOLANA_RENT_EXEMPT_ZERO_BYTES)),
            Some(165) => Ok(json!(VAULT_RENT_LAMPORTS)),
            Some(228) => Ok(json!(ESCROW_RENT_LAMPORTS)),
            other => Err(RpcError::Decode(format!("unexpected rent dataLen {other:?}"))),
        },
        other => Err(RpcError::Remote {
            code: -32601,
            message: format!("Method not found: {other}"),
        }),
    })
}

/// Spawn a real local `127.0.0.1` TCP HTTP JSON-RPC mock Parano1d node that verifies
/// submitted `noid_gkr` `ObjectIntent` proofs via `verify_intent_bytes` (100% offline).
fn spawn_noid_http_node(
    opening_hex: String,
    active_authority: String,
    instance: Option<NoidInstance>,
    tip: u64,
    output_slot_hint: u32,
) -> MockNode {
    let anchor = hex::encode([0x42u8; 32]);
    let mempool: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);
    MockNode::spawn(move |method, params| match method {
        "paranoid_blockCount" => Ok(json!(tip)),
        "paranoid_getEpochAnchor" => Ok(json!(anchor)),
        "paranoid_estimateFeeDetailed" => Ok(json!({"fee_micronoid": 6_000})),
        "paranoid_getMempoolStats" => Ok(json!({"fee_floor": 5_800})),
        "paranoid_getBlockHeader" => Ok(json!({"height": tip, "timestamp": now_unix_s()})),
        "paranoid_getObjectInstances" => {
            assert_eq!(params[0], json!(opening_hex), "watcher must query our opening");
            let slots: Vec<Value> = match &instance {
                Some(inst) => vec![json!({
                    "slot_index": inst.slot_index,
                    "value": inst.amount_micronoid,
                    "creation_id": inst.creation_id,
                    "owner": "",
                    "empty": false
                })],
                None => vec![],
            };
            Ok(json!({"height": tip, "slots": slots, "next_slot": null}))
        }
        "paranoid_getObjectStatus" => {
            let slot_json = instance.as_ref().map(|inst| {
                json!({
                    "slot_index": inst.slot_index,
                    "value": inst.amount_micronoid,
                    "creation_id": inst.creation_id,
                    "owner": "",
                    "empty": false
                })
            });
            Ok(json!({
                "matches_opening": true,
                "active_authority": active_authority,
                "tip_height": tip,
                "slot": slot_json
            }))
        }
        "paranoid_getMempoolInfo" => {
            let txs: Vec<Value> = mempool
                .lock()
                .unwrap()
                .iter()
                .map(|t| json!({"tx_hash": t, "page_count": 1}))
                .collect();
            Ok(json!({"txs": txs}))
        }
        "paranoid_getMempoolEntry" => Ok(match mempool.lock().unwrap().as_deref() {
            Some(t) if params[0] == json!(t) => json!({
                "tx_hash": t,
                "fee_micronoid": 50_000,
                "admitted_height": tip,
                "contract_opening_hex": opening_hex
            }),
            _ => Value::Null,
        }),
        "paranoid_getTx" => Ok(Value::Null),
        "paranoid_getSlotHintsSalted" => {
            assert_eq!(params[0], json!(1));
            assert_eq!(params[1].as_str().unwrap().len(), 96, "32-byte recipient + 16-byte random salt");
            Ok(json!([output_slot_hint]))
        }
        "paranoid_submitTxIntent" => {
            let bytes = hex::decode(params[0].as_str().unwrap()).unwrap();
            let (_, txid) = verify_intent_bytes(&bytes, tip + 1).map_err(|e| RpcError::Remote {
                code: -32000,
                message: e.to_string(),
            })?;
            let txid_hex = hex::encode(txid);
            *mempool.lock().unwrap() = Some(txid_hex.clone());
            Ok(json!(txid_hex))
        }
        other => Err(RpcError::Remote {
            code: -32601,
            message: format!("Method not found: {other}"),
        }),
    })
}

fn find_safe_tip_away_from_rotation(start: u64, profile: SolProfileName) -> u64 {
    let gates = profile.gates();
    let mut tip = start;
    while matches!(gates.rotation_guard(tip + 1), RotationGuard::WaitForBoundary { .. }) {
        tip += 1;
    }
    tip
}

#[test]
fn sol_live_http_tick_extracts_secret_and_sol_claim_proves_and_verifies_real_noid_gkr() {
    let dir = tempfile::tempdir().unwrap();
    let alice_dir = dir.path().join("alice");
    let bob_dir = dir.path().join("bob");
    let alice_home = dir.path().join("home_alice");
    let bob_home = dir.path().join("home_bob");
    std::fs::create_dir_all(&alice_dir).unwrap();
    std::fs::create_dir_all(&bob_dir).unwrap();

    let pass_file = dir.path().join("pass.txt");
    write_pass_file_600(&pass_file, "live-http-sol-claim-passphrase-2026");
    let wallet_env = [("SWAP_PASSPHRASE", "live-http-sol-claim-passphrase-2026")];

    // 1. Create Alice's Parano1d NOID recovery wallet so we can test BOTH Bob's claim AND Alice's refund!
    let alice_wallet = alice_dir.join("alice.wallet.json");
    let (ok, w_out, stderr) = run_cli(
        &[
            "wallet", "new",
            "--out", alice_wallet.to_str().unwrap(),
            "--fast-kdf",
        ],
        None,
        &wallet_env,
        &alice_home,
    );
    assert!(ok, "wallet new failed: {stderr}");
    let alice_noid = serde_json::from_str::<Value>(&w_out).unwrap()["address"]
        .as_str()
        .unwrap()
        .to_string();
    let bob_noid = swap_cli::htlc_harness::addr([0xbb; 32]).to_bech32();

    let prog = [0x11u8; 32];
    let (pd, _) = find_program_address(&[&prog], &BPF_LOADER_UPGRADEABLE_ID).unwrap();
    let alice_sol = [0x22u8; 32];
    let bob_sol = [0x33u8; 32];
    let prog_b58 = pubkey_b58(&prog);
    let alice_sol_b58 = pubkey_b58(&alice_sol);
    let bob_sol_b58 = pubkey_b58(&bob_sol);

    let h_create_u64 = TRIAL_START_HEIGHT + 2_000;
    let alice_swap = alice_dir.join("alice.sol.swap.json");
    let bob_swap = bob_dir.join("bob.sol.swap.json");
    let bundle_file = alice_dir.join("bundle.sol.json");

    let (ok, _, stderr) = run_cli(
        &[
            "sol", "new-alice",
            "--out", alice_swap.to_str().unwrap(),
            "--bundle", bundle_file.to_str().unwrap(),
            "--profile", "sol-devnet",
            "--asset", "sol",
            "--sol-amount-units", "5000000",
            "--program-id", &prog_b58,
            "--alice-receiver", &alice_sol_b58,
            "--bob-sender", &bob_sol_b58,
            "--alice-noid", &alice_noid,
            "--bob-noid", &bob_noid,
            "--amount-micronoid", "10000000",
            "--fee-estimate", "10000",
            "--h-create", &h_create_u64.to_string(),
            "--passphrase-file", pass_file.to_str().unwrap(),
            "--fast-kdf",
        ],
        None,
        &[],
        &alice_home,
    );
    assert!(ok, "sol new-alice failed: {stderr}");

    let (ok, _, stderr) = run_cli(
        &[
            "sol", "new-bob",
            "--bundle", bundle_file.to_str().unwrap(),
            "--out", bob_swap.to_str().unwrap(),
            "--profile", "sol-devnet",
            "--asset", "sol",
            "--sol-amount-units", "5000000",
            "--amount-micronoid", "10000000",
            "--program-id", &prog_b58,
            "--bob-noid", &bob_noid,
            "--bob-sender", &bob_sol_b58,
            "--alice-receiver", &alice_sol_b58,
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(ok, "sol new-bob failed: {stderr}");

    // Read Alice's real claim secret via pipe (simulating Alice revealing it on Solana).
    let (ok, secret_out, stderr) = run_cli(
        &[
            "sol", "secret",
            "--swap", alice_swap.to_str().unwrap(),
            "--passphrase-file", pass_file.to_str().unwrap(),
        ],
        None,
        &[],
        &alice_home,
    );
    assert!(ok, "sol secret failed: {stderr}");
    let secret_hex = secret_out.trim().to_string();
    let secret_bytes: [u8; 32] = hex::decode(&secret_hex).unwrap().try_into().unwrap();
    let lock_addr = sol_poseidon2b::addr_raw(&secret_bytes);

    let bob_initial = SolSwapFile::load(&bob_swap).unwrap();
    let deadline = bob_initial.public.deadline_height;
    let max_fee = bob_initial.public.max_fee_micronoid;
    assert_eq!(max_fee, 50_000);

    let now_s = now_unix_s() as i64;
    let timelock = now_s + 1_200;
    let lock_id = compute_lock_id(&bob_sol, &alice_sol, &NATIVE_SOL_MINT, 5_000_000, &lock_addr, timelock);
    let lock_id_hex = hex::encode(lock_id);
    let (escrow_pda, escrow_bump) = find_program_address(&[ESCROW_PDA_SEED, &lock_id], &prog).unwrap();

    let claimed_acc = LockAccount {
        status: LockStatus::Claimed,
        escrow_bump,
        vault_bump: 0,
        lock_id,
        sender: bob_sol,
        receiver: alice_sol,
        mint: NATIVE_SOL_MINT,
        lock_addr,
        amount: 5_000_000,
        timelock,
        rent_lamports: ESCROW_RENT_LAMPORTS,
        revealed_secret: secret_bytes,
    };

    let claim_tip = find_safe_tip_away_from_rotation(h_create_u64 + 25, SolProfileName::SolDevnet);
    assert!(claim_tip + 25 < deadline, "claim_tip {claim_tip} must leave OnTarget room before D {deadline}");

    let inst = NoidInstance {
        slot_index: 7,
        creation_id: 42,
        amount_micronoid: 10_000_000,
    };
    let noid_node_1 = spawn_noid_http_node(
        bob_initial.public.opening_hex.clone(),
        bob_initial.public.claim_authority.clone(),
        Some(inst.clone()),
        claim_tip,
        19,
    );
    let noid_node_2 = spawn_noid_http_node(
        bob_initial.public.opening_hex.clone(),
        bob_initial.public.claim_authority.clone(),
        Some(inst.clone()),
        claim_tip,
        19,
    );
    let sol_node_1 = spawn_sol_http_node(
        prog,
        pd,
        Some(escrow_pda),
        Some((claimed_acc.clone(), ESCROW_RENT_LAMPORTS)),
        500,
        now_s,
        6_000_000,
    );
    let sol_node_2 = spawn_sol_http_node(
        prog,
        pd,
        Some(escrow_pda),
        Some((claimed_acc, ESCROW_RENT_LAMPORTS)),
        502,
        now_s + 2,
        6_000_000,
    );

    // 2. End-to-end LIVE HTTP `sol tick --write` extracts Alice's verified secret into bob.swap.json!
    let (ok, tick_out, stderr) = run_cli(
        &[
            "sol", "tick",
            "--swap", bob_swap.to_str().unwrap(),
            "--noid-rpc", &noid_node_1.url,
            "--sol-rpc", &sol_node_1.url,
            "--sol-rpc-2", &sol_node_2.url,
            "--lock-id", &lock_id_hex,
            "--write",
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(ok, "live HTTP sol tick failed: {stderr}");
    assert!(!tick_out.contains(&secret_hex), "secret leaked to tick stdout: {tick_out}");
    assert!(!stderr.contains(&secret_hex), "secret leaked to tick stderr: {stderr}");
    let tv: Value = serde_json::from_str(&tick_out).unwrap();
    assert_eq!(tv["action"]["kind"], "claim_noid");
    assert_eq!(tv["action"]["secret_hex_redacted"], true);
    assert_eq!(tv["next_phase"], "sol_claimed");
    assert_eq!(tv["secret_learned"], true);
    assert_eq!(tv["written"], true);
    assert!(tv["sources"]["noid"].as_str().unwrap().starts_with("tcp http://127.0.0.1:"));
    assert!(tv["sources"]["sol"].as_str().unwrap().starts_with("tcp http://127.0.0.1:"));
    assert!(tv["sources"]["sol_second"].as_str().unwrap().starts_with("tcp http://127.0.0.1:"));
    assert!(noid_node_1.count("paranoid_blockCount") >= 1);
    assert_eq!(sol_node_1.count("getGenesisHash"), 1);
    assert_eq!(sol_node_2.count("getGenesisHash"), 1);
    assert!(sol_node_1.count("getAccountInfo") >= 3);
    assert!(sol_node_2.count("getAccountInfo") >= 3);

    let bob_after_tick = SolSwapFile::load(&bob_swap).unwrap();
    assert_eq!(bob_after_tick.phase, SolPhase::SolClaimed);
    assert_eq!(bob_after_tick.noid_funded_slot, Some((7, 42)));
    assert_eq!(bob_after_tick.verified_revealed_secret().unwrap(), Some(secret_bytes));

    // Also verify `--noid-rpc-2` polls the second Parano1d HTTP server cleanly!
    let (ok, tick2_out, stderr) = run_cli(
        &[
            "sol", "tick",
            "--swap", bob_swap.to_str().unwrap(),
            "--noid-rpc", &noid_node_1.url,
            "--noid-rpc-2", &noid_node_2.url,
            "--sol-rpc", &sol_node_1.url,
            "--sol-rpc-2", &sol_node_2.url,
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(ok, "dual noid-rpc sol tick failed: {stderr}");
    let tv2: Value = serde_json::from_str(&tick2_out).unwrap();
    assert!(tv2["sources"]["noid_second"].as_str().unwrap().starts_with("tcp http://127.0.0.1:"));
    assert_eq!(noid_node_2.count("paranoid_blockCount"), 1);

    // 3. Bob `sol claim` DRY-RUN over REAL HTTP JSON-RPC: builds + locally verifies REAL noid_gkr proof!
    let bob_intent_file = bob_dir.join("bob_claim.intent.hex");
    let (ok, dry_out, stderr) = run_cli(
        &[
            "sol", "claim",
            "--swap", bob_swap.to_str().unwrap(),
            "--noid-rpc", &noid_node_1.url,
            "--to", &bob_noid,
            "--fee", "50000",
            "--intent-out", bob_intent_file.to_str().unwrap(),
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(ok, "sol claim dry-run failed: {stderr}");
    assert!(!dry_out.contains(&secret_hex), "secret leaked to sol claim stdout: {dry_out}");
    assert!(!stderr.contains(&secret_hex), "secret leaked to sol claim stderr: {stderr}");
    let cv: Value = serde_json::from_str(&dry_out).unwrap();
    assert_eq!(cv["role"], "bob");
    assert_eq!(cv["action"], "claim_noid");
    assert_eq!(cv["mode"], "dry_run");
    assert_eq!(cv["submitted"], false);
    assert_eq!(cv["self_verified"], true);
    assert_eq!(cv["fee_micronoid"], 50_000);
    assert_eq!(cv["payout_micronoid"], 9_950_000);
    assert_eq!(cv["recipient"], bob_noid);
    assert_eq!(cv["slot_index"], 7);
    assert_eq!(cv["creation_id"], 42);
    assert_eq!(cv["output_slot"], 19);
    let dry_tx_hash = cv["tx_hash"].as_str().unwrap().to_string();
    assert_eq!(dry_tx_hash.len(), 64);
    assert_eq!(noid_node_1.count("paranoid_submitTxIntent"), 0, "dry-run must NEVER submit");

    // Independently verify the emitted wire ObjectIntent proof with `verify_intent_bytes`!
    let intent_bytes = hex::decode(std::fs::read_to_string(&bob_intent_file).unwrap()).unwrap();
    let (_, verified_txid) = verify_intent_bytes(&intent_bytes, claim_tip + 1).unwrap();
    assert_eq!(hex::encode(verified_txid), dry_tx_hash);

    // 4. Bob `sol claim --submit` broadcasts the real proved intent & node verifies it!
    let (ok, sub_out, stderr) = run_cli(
        &[
            "sol", "claim",
            "--swap", bob_swap.to_str().unwrap(),
            "--noid-rpc", &noid_node_1.url,
            "--submit",
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(ok, "sol claim --submit failed: {stderr}");
    assert!(!sub_out.contains(&secret_hex), "secret leaked on submit stdout: {sub_out}");
    assert!(!stderr.contains(&secret_hex), "secret leaked on submit stderr: {stderr}");
    let sv: Value = serde_json::from_str(&sub_out).unwrap();
    assert_eq!(sv["role"], "bob");
    assert_eq!(sv["action"], "claim_noid");
    assert_eq!(sv["mode"], "submit");
    assert_eq!(sv["submitted"], true);
    assert_eq!(sv["tx_hash"], dry_tx_hash);
    assert_eq!(sv["fee_micronoid"], 50_000);
    assert_eq!(sv["payout_micronoid"], 9_950_000);
    assert_eq!(sv["slot_index"], 7);
    assert_eq!(sv["creation_id"], 42);
    assert_eq!(noid_node_1.count("paranoid_submitTxIntent"), 1);

    // 5. Alice `sol claim` refund path: refused before deadline; succeeds (dry-run + --submit) at tip >= deadline!
    let (ok_early, _, stderr) = run_cli(
        &[
            "sol", "claim",
            "--swap", alice_swap.to_str().unwrap(),
            "--wallet", alice_wallet.to_str().unwrap(),
            "--passphrase-file", pass_file.to_str().unwrap(),
            "--noid-rpc", &noid_node_1.url,
        ],
        None,
        &[],
        &alice_home,
    );
    assert!(!ok_early, "Alice refund must fail before deadline");
    assert!(stderr.contains("refund branch is not open yet"), "{stderr}");

    let refund_tip = find_safe_tip_away_from_rotation(deadline + 5, SolProfileName::SolDevnet);
    let noid_refund_node = spawn_noid_http_node(
        bob_initial.public.opening_hex.clone(),
        alice_noid.clone(),
        Some(inst),
        refund_tip,
        23,
    );
    let alice_refund_file = alice_dir.join("alice_refund.intent.hex");
    let (ok, ref_dry_out, stderr) = run_cli(
        &[
            "sol", "claim",
            "--swap", alice_swap.to_str().unwrap(),
            "--wallet", alice_wallet.to_str().unwrap(),
            "--passphrase-file", pass_file.to_str().unwrap(),
            "--to", &alice_noid,
            "--noid-rpc", &noid_refund_node.url,
            "--intent-out", alice_refund_file.to_str().unwrap(),
        ],
        None,
        &[],
        &alice_home,
    );
    assert!(ok, "Alice sol claim refund dry-run failed: {stderr}");
    let rdv: Value = serde_json::from_str(&ref_dry_out).unwrap();
    assert_eq!(rdv["role"], "alice");
    assert_eq!(rdv["action"], "refund_noid");
    assert_eq!(rdv["mode"], "dry_run");
    assert_eq!(rdv["submitted"], false);
    assert_eq!(rdv["self_verified"], true);
    assert_eq!(rdv["fee_micronoid"], 50_000);
    assert_eq!(rdv["payout_micronoid"], 9_950_000);
    assert_eq!(rdv["recipient"], alice_noid);
    assert_eq!(rdv["slot_index"], 7);
    assert_eq!(rdv["creation_id"], 42);
    assert_eq!(noid_refund_node.count("paranoid_submitTxIntent"), 0);
    let refund_bytes = hex::decode(std::fs::read_to_string(&alice_refund_file).unwrap()).unwrap();
    let (_, verified_refund_txid) = verify_intent_bytes(&refund_bytes, refund_tip + 1).unwrap();
    assert_eq!(hex::encode(verified_refund_txid), rdv["tx_hash"].as_str().unwrap());

    let (ok, ref_sub_out, stderr) = run_cli(
        &[
            "sol", "claim",
            "--swap", alice_swap.to_str().unwrap(),
            "--wallet", alice_wallet.to_str().unwrap(),
            "--passphrase-file", pass_file.to_str().unwrap(),
            "--noid-rpc", &noid_refund_node.url,
            "--submit",
        ],
        None,
        &[],
        &alice_home,
    );
    assert!(ok, "Alice sol claim refund --submit failed: {stderr}");
    let rsv: Value = serde_json::from_str(&ref_sub_out).unwrap();
    assert_eq!(rsv["role"], "alice");
    assert_eq!(rsv["action"], "refund_noid");
    assert_eq!(rsv["submitted"], true);
    assert_eq!(rsv["tx_hash"], rdv["tx_hash"]);
    assert_eq!(noid_refund_node.count("paranoid_submitTxIntent"), 1);
}

#[test]
fn sol_live_rpc_and_claim_negative_security_guards() {
    let dir = tempfile::tempdir().unwrap();
    let alice_dir = dir.path().join("alice");
    let bob_dir = dir.path().join("bob");
    let alice_home = dir.path().join("home_alice");
    let bob_home = dir.path().join("home_bob");
    std::fs::create_dir_all(&alice_dir).unwrap();
    std::fs::create_dir_all(&bob_dir).unwrap();

    let pass_file = dir.path().join("pass.txt");
    write_pass_file_600(&pass_file, "negative-guards-passphrase-2026");

    let prog = [0x11u8; 32];
    let (pd, _) = find_program_address(&[&prog], &BPF_LOADER_UPGRADEABLE_ID).unwrap();
    let alice_sol = [0x22u8; 32];
    let bob_sol = [0x33u8; 32];
    let prog_b58 = pubkey_b58(&prog);
    let alice_sol_b58 = pubkey_b58(&alice_sol);
    let bob_sol_b58 = pubkey_b58(&bob_sol);
    let alice_noid = swap_cli::htlc_harness::addr([0xaa; 32]).to_bech32();
    let bob_noid = swap_cli::htlc_harness::addr([0xbb; 32]).to_bech32();
    let h_create_u64 = TRIAL_START_HEIGHT + 2_000;

    let alice_swap = alice_dir.join("alice.swap.json");
    let bob_swap = bob_dir.join("bob.swap.json");
    let bundle_file = alice_dir.join("bundle.json");

    let (ok, _, stderr) = run_cli(
        &[
            "sol", "new-alice",
            "--out", alice_swap.to_str().unwrap(),
            "--bundle", bundle_file.to_str().unwrap(),
            "--profile", "sol-devnet",
            "--asset", "sol",
            "--sol-amount-units", "5000000",
            "--program-id", &prog_b58,
            "--alice-receiver", &alice_sol_b58,
            "--bob-sender", &bob_sol_b58,
            "--alice-noid", &alice_noid,
            "--bob-noid", &bob_noid,
            "--amount-micronoid", "10000000",
            "--fee-estimate", "10000",
            "--h-create", &h_create_u64.to_string(),
            "--passphrase-file", pass_file.to_str().unwrap(),
            "--fast-kdf",
        ],
        None,
        &[],
        &alice_home,
    );
    assert!(ok, "{stderr}");

    let (ok, _, stderr) = run_cli(
        &[
            "sol", "new-bob",
            "--bundle", bundle_file.to_str().unwrap(),
            "--out", bob_swap.to_str().unwrap(),
            "--profile", "sol-devnet",
            "--asset", "sol",
            "--sol-amount-units", "5000000",
            "--amount-micronoid", "10000000",
            "--program-id", &prog_b58,
            "--bob-noid", &bob_noid,
            "--bob-sender", &bob_sol_b58,
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(ok, "{stderr}");

    let bob_file = SolSwapFile::load(&bob_swap).unwrap();
    let deadline = bob_file.public.deadline_height;
    let tip = find_safe_tip_away_from_rotation(h_create_u64 + 25, SolProfileName::SolDevnet);
    let inst = NoidInstance {
        slot_index: 5,
        creation_id: 9,
        amount_micronoid: 10_000_000,
    };
    let noid_node = spawn_noid_http_node(
        bob_file.public.opening_hex.clone(),
        bob_file.public.claim_authority.clone(),
        Some(inst.clone()),
        tip,
        12,
    );
    let sol_node = spawn_sol_http_node(prog, pd, None, None, 100, now_unix_s() as i64, 1_000_000);

    // Dummy fixture paths for mutual-exclusivity & `--submit` refusal tests
    let noid_fix = dir.path().join("noid.fx.json");
    std::fs::write(&noid_fix, json!({"calls": []}).to_string()).unwrap();
    let sol_fix = dir.path().join("sol.fx.json");
    std::fs::write(&sol_fix, json!({"calls": []}).to_string()).unwrap();

    // 1. MED-3: `sol claim` refuses Bob in `Created` and `NoidFunded` (even if revealed_secret_hex were set),
    //    and in `SolLocked` refuses when `revealed_secret_hex` is missing (`paranoid_blockCount == 0` for all).
    let (ok_created, _, stderr) = run_cli(
        &[
            "sol", "claim",
            "--swap", bob_swap.to_str().unwrap(),
            "--noid-rpc", &noid_node.url,
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(!ok_created);
    assert!(stderr.contains("phase `created`"), "{stderr}");
    assert_eq!(noid_node.count("paranoid_blockCount"), 0, "must refuse before querying RPC");

    let bob_funded = bob_dir.join("bob_funded.swap.json");
    {
        let mut f = SolSwapFile::load(&bob_swap).unwrap();
        f.phase = SolPhase::NoidFunded;
        f.save(&bob_funded).unwrap();
    }
    let (ok_funded, _, stderr) = run_cli(
        &[
            "sol", "claim",
            "--swap", bob_funded.to_str().unwrap(),
            "--noid-rpc", &noid_node.url,
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(!ok_funded);
    assert!(stderr.contains("phase `noid_funded`"), "{stderr}");
    assert_eq!(noid_node.count("paranoid_blockCount"), 0, "must refuse before querying RPC");

    let bob_locked_no_sec = bob_dir.join("bob_locked_no_sec.swap.json");
    {
        let mut f = SolSwapFile::load(&bob_swap).unwrap();
        f.phase = SolPhase::SolLocked;
        f.save(&bob_locked_no_sec).unwrap();
    }
    let (ok, _, stderr) = run_cli(
        &[
            "sol", "claim",
            "--swap", bob_locked_no_sec.to_str().unwrap(),
            "--noid-rpc", &noid_node.url,
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(!ok);
    assert!(stderr.contains("no revealed_secret_hex"), "{stderr}");
    assert_eq!(noid_node.count("paranoid_blockCount"), 0, "must refuse before querying RPC");

    // 2. `sol claim` refuses `--submit` with `--noid-fixture`
    let (ok, _, stderr) = run_cli(
        &[
            "sol", "claim",
            "--swap", bob_swap.to_str().unwrap(),
            "--noid-fixture", noid_fix.to_str().unwrap(),
            "--submit",
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(!ok);
    assert!(stderr.contains("--submit needs --noid-rpc"), "{stderr}");

    // 3. `sol claim` refuses plain HTTP to non-loopback `http://evil.example.com` (and redacts path/key)
    let (ok, _, stderr) = run_cli(
        &[
            "sol", "claim",
            "--swap", bob_swap.to_str().unwrap(),
            "--noid-rpc", "http://evil.example.com/APIKEY999",
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(!ok);
    assert!(stderr.contains("plain HTTP to a non-loopback host"), "{stderr}");
    assert!(!stderr.contains("APIKEY999"), "{stderr}");

    // 4. `sol claim` refuses disallowed flag `--write` (LOW-6)
    let (ok, _, stderr) = run_cli(
        &[
            "sol", "claim",
            "--swap", bob_swap.to_str().unwrap(),
            "--noid-rpc", &noid_node.url,
            "--write",
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(!ok);
    assert!(stderr.contains("does not accept --write"), "{stderr}");

    // 5. `sol tick` refuses duplicate `--sol-rpc` == `--sol-rpc-2` (exact, trailing slash + localhost alias, and same non-loopback host)
    let sol_alias = sol_node.url.replace("127.0.0.1", "LOCALHOST").replace("http://", "HTTP://") + "/";
    for (u1, u2, want) in [
        (sol_node.url.as_str(), sol_node.url.as_str(), "different endpoint"),
        (sol_node.url.as_str(), sol_alias.as_str(), "different endpoint"),
        ("https://rpc.example.com/KEY1", "https://RPC.EXAMPLE.COM:443/KEY2/", "different endpoint"),
        ("https://rpc.example.com:443", "https://rpc.example.com:8443", "different host"),
    ] {
        let (ok, _, stderr) = run_cli(
            &[
                "sol", "tick",
                "--swap", bob_swap.to_str().unwrap(),
                "--noid-rpc", &noid_node.url,
                "--sol-rpc", u1,
                "--sol-rpc-2", u2,
            ],
            None,
            &[],
            &bob_home,
        );
        assert!(!ok, "expected refusal for {u1} vs {u2}");
        assert!(stderr.contains(want), "{u1} vs {u2}: {stderr}");
        assert!(!stderr.contains("KEY1") && !stderr.contains("KEY2"), "{stderr}");
    }
    assert_eq!(noid_node.count("paranoid_blockCount"), 0, "refused sol tick must not contact noid node");
    assert_eq!(sol_node.count("getGenesisHash"), 0, "refused sol tick must not contact sol node");

    // 6. `sol tick` refuses duplicate `--noid-rpc` == `--noid-rpc-2`
    let (ok, _, stderr) = run_cli(
        &[
            "sol", "tick",
            "--swap", bob_swap.to_str().unwrap(),
            "--noid-rpc", &noid_node.url,
            "--noid-rpc-2", &format!("{}/", noid_node.url),
            "--sol-rpc", &sol_node.url,
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(!ok);
    assert!(stderr.contains("different endpoint"), "{stderr}");

    // 7. `sol tick` refuses non-loopback plain HTTP `http://evil.example.com` on primary & secondary URLs
    for bad_args in [
        vec!["--noid-rpc", &noid_node.url, "--sol-rpc", "http://evil.example.com/SOLKEY"],
        vec!["--noid-rpc", &noid_node.url, "--sol-rpc", &sol_node.url, "--sol-rpc-2", "http://evil.example.com/SOLKEY"],
        vec!["--noid-rpc", "http://evil.example.com/NOIDKEY", "--sol-rpc", &sol_node.url],
        vec!["--noid-rpc", &noid_node.url, "--noid-rpc-2", "http://evil.example.com/NOIDKEY", "--sol-rpc", &sol_node.url],
    ] {
        let mut full = vec!["sol", "tick", "--swap", bob_swap.to_str().unwrap()];
        full.extend(bad_args);
        let (ok, _, stderr) = run_cli(&full, None, &[], &bob_home);
        assert!(!ok);
        assert!(stderr.contains("plain HTTP to a non-loopback host"), "{stderr}");
        assert!(!stderr.contains("SOLKEY") && !stderr.contains("NOIDKEY"), "{stderr}");
    }
    assert_eq!(noid_node.count("paranoid_blockCount"), 0);
    assert_eq!(sol_node.count("getGenesisHash"), 0);

    // 8. `sol tick` enforces mutual exclusivity (`--noid-rpc` vs `--noid-fixture`, `--sol-rpc` vs `--sol-fixture`) and refuses `--now` with live RPC
    let (ok, _, stderr) = run_cli(
        &[
            "sol", "tick",
            "--swap", bob_swap.to_str().unwrap(),
            "--noid-rpc", &noid_node.url,
            "--noid-fixture", noid_fix.to_str().unwrap(),
            "--sol-rpc", &sol_node.url,
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(!ok);
    assert!(stderr.contains("exactly one of --noid-fixture FILE or --noid-rpc URL"), "{stderr}");

    let (ok, _, stderr) = run_cli(
        &[
            "sol", "tick",
            "--swap", bob_swap.to_str().unwrap(),
            "--noid-rpc", &noid_node.url,
            "--sol-rpc", &sol_node.url,
            "--sol-fixture", sol_fix.to_str().unwrap(),
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(!ok);
    assert!(stderr.contains("exactly one of --sol-fixture FILE or --sol-rpc URL"), "{stderr}");

    let (ok, _, stderr) = run_cli(
        &[
            "sol", "tick",
            "--swap", bob_swap.to_str().unwrap(),
            "--noid-rpc", &noid_node.url,
            "--sol-rpc", &sol_node.url,
            "--now", "1750000000",
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(!ok);
    assert!(stderr.contains("--now is for recorded fixtures only"), "{stderr}");

    // 9. Populate Bob's verified secret (with SolClaimed phase) and test fee mismatch, --to mismatch,
    //    expired deadline, T6 rotation guard, terminal phases (`MED-3`), and missing tracked slot (`HIGH-1`)!
    let (ok, secret_out, stderr) = run_cli(
        &[
            "sol", "secret",
            "--swap", alice_swap.to_str().unwrap(),
            "--passphrase-file", pass_file.to_str().unwrap(),
        ],
        None,
        &[],
        &alice_home,
    );
    assert!(ok, "{stderr}");
    let secret_bytes: [u8; 32] = hex::decode(secret_out.trim()).unwrap().try_into().unwrap();
    let mut bob_with_sec = SolSwapFile::load(&bob_swap).unwrap();
    bob_with_sec.phase = SolPhase::SolClaimed;
    bob_with_sec.record_revealed_secret(&secret_bytes).unwrap();
    bob_with_sec.save(&bob_swap).unwrap();

    // MED-3: Terminal phases (`settled`, `refunded`, `aborted`, `lost`) are refused for BOTH Alice and Bob!
    for term in [SolPhase::Settled, SolPhase::Refunded, SolPhase::Aborted, SolPhase::Lost] {
        let bob_term = bob_dir.join(format!("bob_{}.swap.json", term));
        let mut bf = SolSwapFile::load(&bob_swap).unwrap();
        bf.phase = term;
        bf.save(&bob_term).unwrap();
        let (ok_b, _, err_b) = run_cli(
            &[
                "sol", "claim",
                "--swap", bob_term.to_str().unwrap(),
                "--noid-rpc", &noid_node.url,
            ],
            None,
            &[],
            &bob_home,
        );
        assert!(!ok_b, "Bob terminal phase {term} must be refused");
        assert!(err_b.contains("terminal phase") && err_b.contains(term.as_str()), "{err_b}");

        let alice_term = alice_dir.join(format!("alice_{}.swap.json", term));
        let mut af = SolSwapFile::load(&alice_swap).unwrap();
        af.phase = term;
        af.save(&alice_term).unwrap();
        let (ok_a, _, err_a) = run_cli(
            &[
                "sol", "claim",
                "--swap", alice_term.to_str().unwrap(),
                "--noid-rpc", &noid_node.url,
            ],
            None,
            &[],
            &alice_home,
        );
        assert!(!ok_a, "Alice terminal phase {term} must be refused");
        assert!(err_a.contains("terminal phase") && err_a.contains(term.as_str()), "{err_a}");
    }

    // HIGH-1: When `noid_funded_slot` is recorded as (7, 42) and node only shows (5, 9),
    // `sol claim` MUST fail closed instead of falling back to unique `matches.len() == 1`!
    let bob_tracked = bob_dir.join("bob_tracked_mismatch.swap.json");
    {
        let mut bf = SolSwapFile::load(&bob_swap).unwrap();
        bf.noid_funded_slot = Some((7, 42));
        bf.noid_funded_final = true;
        bf.save(&bob_tracked).unwrap();
    }
    let (ok_mis, _, err_mis) = run_cli(
        &[
            "sol", "claim",
            "--swap", bob_tracked.to_str().unwrap(),
            "--noid-rpc", &noid_node.url,
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(!ok_mis, "mismatched tracked slot MUST fail closed");
    assert!(
        err_mis.contains("slot=7") && err_mis.contains("creation_id=42"),
        "{err_mis}"
    );

    // Wrong --fee (HashTimeLockV2 requires exact max_fee_micronoid = 50_000)
    let (ok, _, stderr) = run_cli(
        &[
            "sol", "claim",
            "--swap", bob_swap.to_str().unwrap(),
            "--noid-rpc", &noid_node.url,
            "--fee", "49999",
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(!ok);
    assert!(stderr.contains("max_fee_micronoid"), "{stderr}");

    // Wrong --to (must match committed claim_recipient = bob_noid)
    let (ok, _, stderr) = run_cli(
        &[
            "sol", "claim",
            "--swap", bob_swap.to_str().unwrap(),
            "--noid-rpc", &noid_node.url,
            "--to", &alice_noid,
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(!ok);
    assert!(stderr.contains("claim_recipient"), "{stderr}");

    // Expired Bob claim (tip == deadline - 1 => call_height == deadline >= deadline_height)
    let expired_node = spawn_noid_http_node(
        bob_file.public.opening_hex.clone(),
        bob_file.public.claim_authority.clone(),
        Some(inst.clone()),
        deadline - 1,
        12,
    );
    let (ok, _, stderr) = run_cli(
        &[
            "sol", "claim",
            "--swap", bob_swap.to_str().unwrap(),
            "--noid-rpc", &expired_node.url,
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(!ok);
    assert!(stderr.contains("claim branch closed"), "{stderr}");

    // T6 epoch rotation guard blocks Bob when OnTarget & inside rotation_guard_blocks,
    // unless --ignore-rotation-guard is explicitly passed (or deadline is imminent: LateButValid)!
    let gates = SolProfileName::SolDevnet.gates();
    let mut rot_tip = h_create_u64 + 1;
    while !matches!(gates.rotation_guard(rot_tip + 1), RotationGuard::WaitForBoundary { .. }) {
        rot_tip += 1;
    }
    assert_eq!(
        swap_cli::params::classify_claim_height(rot_tip + 1, deadline),
        swap_cli::params::ClaimHeight::OnTarget,
        "rot_tip {rot_tip} must be OnTarget before D {deadline}"
    );
    let rot_node = spawn_noid_http_node(
        bob_file.public.opening_hex.clone(),
        bob_file.public.claim_authority.clone(),
        Some(inst.clone()),
        rot_tip,
        14,
    );
    let (ok, _, stderr) = run_cli(
        &[
            "sol", "claim",
            "--swap", bob_swap.to_str().unwrap(),
            "--noid-rpc", &rot_node.url,
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(!ok);
    assert!(stderr.contains("T6 epoch rotation guard"), "{stderr}");

    let (ok, rot_out, stderr) = run_cli(
        &[
            "sol", "claim",
            "--swap", bob_swap.to_str().unwrap(),
            "--noid-rpc", &rot_node.url,
            "--ignore-rotation-guard",
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(ok, "expected --ignore-rotation-guard to succeed: {stderr}");
    assert!(!rot_out.contains(secret_out.trim()));
    let rv: Value = serde_json::from_str(&rot_out).unwrap();
    assert_eq!(rv["role"], "bob");
    assert_eq!(rv["action"], "claim_noid");
    assert_eq!(rv["submitted"], false);
    assert_eq!(rv["self_verified"], true);

    // When deadline is imminent (LateButValid) inside the T6 rotation window, Bob proceeds without --ignore-rotation-guard!
    let late_rot_tip = rot_tip + 3; // call_height = 281520: blocks_until_rotation = 1 AND D - 18 (LateButValid)
    assert!(matches!(gates.rotation_guard(late_rot_tip + 1), RotationGuard::WaitForBoundary { .. }));
    assert_eq!(
        swap_cli::params::classify_claim_height(late_rot_tip + 1, deadline),
        swap_cli::params::ClaimHeight::LateButValid
    );
    let late_node = spawn_noid_http_node(
        bob_file.public.opening_hex.clone(),
        bob_file.public.claim_authority.clone(),
        Some(inst),
        late_rot_tip,
        15,
    );
    let (ok, late_out, stderr) = run_cli(
        &[
            "sol", "claim",
            "--swap", bob_swap.to_str().unwrap(),
            "--noid-rpc", &late_node.url,
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(ok, "expected LateButValid deadline-imminent bypass to succeed: {stderr}");
    let lv: Value = serde_json::from_str(&late_out).unwrap();
    assert_eq!(lv["height_class"], "LateButValid");
    assert_eq!(lv["self_verified"], true);
    assert!(
        lv["warnings"].as_array().unwrap().iter().any(|w| w.as_str().unwrap_or("").contains("deadline imminent")),
        "{}",
        lv["warnings"]
    );
}

/// Shared helper to bootstrap an Alice+Bob `sol-devnet` pair + Alice recovery wallet + extracted secret.
struct SolSwapFixturePair {
    _dir: tempfile::TempDir,
    alice_home: std::path::PathBuf,
    bob_home: std::path::PathBuf,
    alice_swap: std::path::PathBuf,
    bob_swap: std::path::PathBuf,
    alice_wallet: std::path::PathBuf,
    pass_file: std::path::PathBuf,
    alice_noid: String,
    bob_noid: String,
    prog: [u8; 32],
    pd: [u8; 32],
    alice_sol: [u8; 32],
    bob_sol: [u8; 32],
    h_create: u64,
    secret_bytes: [u8; 32],
    secret_hex: String,
    bob_file: SolSwapFile,
}

fn setup_devnet_pair() -> SolSwapFixturePair {
    let dir = tempfile::tempdir().unwrap();
    let alice_dir = dir.path().join("alice");
    let bob_dir = dir.path().join("bob");
    let alice_home = dir.path().join("home_alice");
    let bob_home = dir.path().join("home_bob");
    std::fs::create_dir_all(&alice_dir).unwrap();
    std::fs::create_dir_all(&bob_dir).unwrap();

    let pass_file = dir.path().join("pass.txt");
    write_pass_file_600(&pass_file, "regression-test-passphrase-2026");
    let wallet_env = [("SWAP_PASSPHRASE", "regression-test-passphrase-2026")];

    let alice_wallet = alice_dir.join("alice.wallet.json");
    let (ok, w_out, stderr) = run_cli(
        &[
            "wallet", "new",
            "--out", alice_wallet.to_str().unwrap(),
            "--fast-kdf",
        ],
        None,
        &wallet_env,
        &alice_home,
    );
    assert!(ok, "wallet new failed: {stderr}");
    let alice_noid = serde_json::from_str::<Value>(&w_out).unwrap()["address"]
        .as_str()
        .unwrap()
        .to_string();
    let bob_noid = swap_cli::htlc_harness::addr([0xbb; 32]).to_bech32();

    let prog = [0x11u8; 32];
    let (pd, _) = find_program_address(&[&prog], &BPF_LOADER_UPGRADEABLE_ID).unwrap();
    let alice_sol = [0x22u8; 32];
    let bob_sol = [0x33u8; 32];
    let prog_b58 = pubkey_b58(&prog);
    let alice_sol_b58 = pubkey_b58(&alice_sol);
    let bob_sol_b58 = pubkey_b58(&bob_sol);

    let h_create = TRIAL_START_HEIGHT + 2_000;
    let alice_swap = alice_dir.join("alice.sol.swap.json");
    let bob_swap = bob_dir.join("bob.sol.swap.json");
    let bundle_file = alice_dir.join("bundle.sol.json");

    let (ok, _, stderr) = run_cli(
        &[
            "sol", "new-alice",
            "--out", alice_swap.to_str().unwrap(),
            "--bundle", bundle_file.to_str().unwrap(),
            "--profile", "sol-devnet",
            "--asset", "sol",
            "--sol-amount-units", "5000000",
            "--program-id", &prog_b58,
            "--alice-receiver", &alice_sol_b58,
            "--bob-sender", &bob_sol_b58,
            "--alice-noid", &alice_noid,
            "--bob-noid", &bob_noid,
            "--amount-micronoid", "10000000",
            "--fee-estimate", "10000",
            "--h-create", &h_create.to_string(),
            "--passphrase-file", pass_file.to_str().unwrap(),
            "--fast-kdf",
        ],
        None,
        &[],
        &alice_home,
    );
    assert!(ok, "new-alice failed: {stderr}");

    let (ok, _, stderr) = run_cli(
        &[
            "sol", "new-bob",
            "--bundle", bundle_file.to_str().unwrap(),
            "--out", bob_swap.to_str().unwrap(),
            "--profile", "sol-devnet",
            "--asset", "sol",
            "--sol-amount-units", "5000000",
            "--amount-micronoid", "10000000",
            "--program-id", &prog_b58,
            "--bob-noid", &bob_noid,
            "--bob-sender", &bob_sol_b58,
            "--alice-receiver", &alice_sol_b58,
        ],
        None,
        &[],
        &bob_home,
    );
    assert!(ok, "new-bob failed: {stderr}");

    let (ok, secret_out, stderr) = run_cli(
        &[
            "sol", "secret",
            "--swap", alice_swap.to_str().unwrap(),
            "--passphrase-file", pass_file.to_str().unwrap(),
        ],
        None,
        &[],
        &alice_home,
    );
    assert!(ok, "sol secret failed: {stderr}");
    let secret_hex = secret_out.trim().to_string();
    let secret_bytes: [u8; 32] = hex::decode(&secret_hex).unwrap().try_into().unwrap();
    let bob_file = SolSwapFile::load(&bob_swap).unwrap();

    SolSwapFixturePair {
        _dir: dir,
        alice_home,
        bob_home,
        alice_swap,
        bob_swap,
        alice_wallet,
        pass_file,
        alice_noid,
        bob_noid,
        prog,
        pd,
        alice_sol,
        bob_sol,
        h_create,
        secret_bytes,
        secret_hex,
        bob_file,
    }
}

#[test]
fn sol_tick_primary_failover_url_scrubbing_and_mainnet_fail_closed_checks() {
    let fx = setup_devnet_pair();
    let now_s = now_unix_s() as i64;
    let timelock = now_s + 1_200;
    let lock_addr = sol_poseidon2b::addr_raw(&fx.secret_bytes);
    let lock_id = compute_lock_id(&fx.bob_sol, &fx.alice_sol, &NATIVE_SOL_MINT, 5_000_000, &lock_addr, timelock);
    let lock_id_hex = hex::encode(lock_id);
    let (escrow_pda, escrow_bump) = find_program_address(&[ESCROW_PDA_SEED, &lock_id], &fx.prog).unwrap();
    let claimed_acc = LockAccount {
        status: LockStatus::Claimed,
        escrow_bump,
        vault_bump: 0,
        lock_id,
        sender: fx.bob_sol,
        receiver: fx.alice_sol,
        mint: NATIVE_SOL_MINT,
        lock_addr,
        amount: 5_000_000,
        timelock,
        rent_lamports: ESCROW_RENT_LAMPORTS,
        revealed_secret: fx.secret_bytes,
    };

    let claim_tip = find_safe_tip_away_from_rotation(fx.h_create + 25, SolProfileName::SolDevnet);
    let inst = NoidInstance { slot_index: 7, creation_id: 42, amount_micronoid: 10_000_000 };
    let noid_ok = spawn_noid_http_node(
        fx.bob_file.public.opening_hex.clone(),
        fx.bob_file.public.claim_authority.clone(),
        Some(inst),
        claim_tip,
        19,
    );
    let sol_ok = spawn_sol_http_node(
        fx.prog,
        fx.pd,
        Some(escrow_pda),
        Some((claimed_acc.clone(), ESCROW_RENT_LAMPORTS)),
        500,
        now_s,
        6_000_000,
    );

    // Reserve two unused local ports that immediately refuse TCP connections.
    let dead_port_1 = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let dead_port_2 = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let dead_noid_url = format!("http://127.0.0.1:{dead_port_1}/v1/NOID_SECRET_TOKEN?apiKey=SECRET_Q1");
    let dead_sol_url = format!("http://127.0.0.1:{dead_port_2}/v1/SOL_SECRET_TOKEN?apiKey=SECRET_Q2");

    // 1. HIGH-2: Parano1d primary fails + --noid-rpc-2 succeeds, EVEN WITH --single-node-ok!
    //    First verify spend gates (LockSol) remain fail-closed when primary Parano1d failed (`single_node_ok` forced false).
    let bob_prelock = fx._dir.path().join("bob_prelock.swap.json");
    {
        let mut bf = SolSwapFile::load(&fx.bob_swap).unwrap();
        bf.phase = SolPhase::NoidFunded;
        bf.noid_funded_at_height = Some(fx.h_create + 1);
        bf.noid_funded_slot = Some((7, 42));
        bf.noid_funded_final = true;
        bf.save(&bob_prelock).unwrap();
    }
    let sol_empty = spawn_sol_http_node(fx.prog, fx.pd, None, None, 500, now_s, 1_000_000);
    let (ok, lock_out, stderr) = run_cli(
        &[
            "sol", "tick",
            "--swap", bob_prelock.to_str().unwrap(),
            "--noid-rpc", &dead_noid_url,
            "--noid-rpc-2", &noid_ok.url,
            "--sol-rpc", &sol_ok.url,
            "--sol-rpc-2", &sol_empty.url,
            "--single-node-ok",
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok, "stderr: {stderr}");
    assert!(!lock_out.contains("NOID_SECRET_TOKEN") && !lock_out.contains("SECRET_Q1"), "{lock_out}");
    let lv: Value = serde_json::from_str(&lock_out).unwrap();
    assert_eq!(lv["action"]["kind"], "wait");
    assert!(
        lv["blockers"].as_array().unwrap().iter().any(|b| b.as_str().unwrap_or("").contains("primary Parano1d RPC failed")),
        "{}",
        lv["blockers"]
    );

    // 2. HIGH-2: Now with Claimed Solana lock, primary Parano1d failover STILL extracts `revealed_secret` (`--write`)!
    let bob_failover = fx._dir.path().join("bob_failover.swap.json");
    std::fs::copy(&fx.bob_swap, &bob_failover).unwrap();
    let (ok, fo_out, stderr) = run_cli(
        &[
            "sol", "tick",
            "--swap", bob_failover.to_str().unwrap(),
            "--noid-rpc", &dead_noid_url,
            "--noid-rpc-2", &noid_ok.url,
            "--sol-rpc", &dead_sol_url,
            "--sol-rpc-2", &sol_ok.url,
            "--lock-id", &lock_id_hex,
            "--single-node-ok",
            "--write",
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok, "primary failover tick failed: {stderr}");
    assert!(!fo_out.contains(&fx.secret_hex), "secret leaked: {fo_out}");
    assert!(!fo_out.contains("NOID_SECRET_TOKEN") && !fo_out.contains("SECRET_Q1"), "{fo_out}");
    assert!(!fo_out.contains("SOL_SECRET_TOKEN") && !fo_out.contains("SECRET_Q2"), "{fo_out}");
    let fv: Value = serde_json::from_str(&fo_out).unwrap();
    assert_eq!(fv["secret_learned"], true);
    assert_eq!(fv["next_phase"], "sol_claimed");
    assert_eq!(fv["action"]["kind"], "claim_noid");
    let reloaded = SolSwapFile::load(&bob_failover).unwrap();
    assert_eq!(reloaded.verified_revealed_secret().unwrap(), Some(fx.secret_bytes));

    // 3. LOW-9: Both Parano1d RPCs fail (and single primary fails) -> fails closed with scrubbed URLs!
    for args in [
        vec!["--noid-rpc", &dead_noid_url, "--sol-rpc", &sol_ok.url],
        vec!["--noid-rpc", &dead_noid_url, "--noid-rpc-2", &format!("http://127.0.0.1:{dead_port_2}/OTHER_KEY?tok=Z"), "--sol-rpc", &sol_ok.url],
    ] {
        let mut full = vec!["sol", "tick", "--swap", fx.bob_swap.to_str().unwrap()];
        full.extend(args);
        let (ok_fail, _, err_fail) = run_cli(&full, None, &[], &fx.bob_home);
        assert!(!ok_fail);
        assert!(
            !err_fail.contains("NOID_SECRET_TOKEN")
                && !err_fail.contains("SECRET_Q1")
                && !err_fail.contains("OTHER_KEY")
                && !err_fail.contains("tok=Z"),
            "{err_fail}"
        );
    }

    // 4. LOW-9: `sol tick` validates https:// credentials/ports BEFORE opening curl and normalizes IPv4-mapped IPv6!
    let (ok_creds, _, err_creds) = run_cli(
        &[
            "sol", "tick",
            "--swap", fx.bob_swap.to_str().unwrap(),
            "--noid-rpc", &noid_ok.url,
            "--sol-rpc", "https://user:s3cr3t@rpc.example.com/APIKEY_HIDDEN",
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(!ok_creds);
    assert!(!err_creds.contains("s3cr3t") && !err_creds.contains("APIKEY_HIDDEN"), "{err_creds}");
    assert!(err_creds.contains("credentials"), "{err_creds}");

    let (ok_v6, _, err_v6) = run_cli(
        &[
            "sol", "tick",
            "--swap", fx.bob_swap.to_str().unwrap(),
            "--noid-rpc", &noid_ok.url,
            "--sol-rpc", "https://192.0.2.1/K1",
            "--sol-rpc-2", "https://[::ffff:192.0.2.1]:443/K2",
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(!ok_v6);
    assert!(err_v6.contains("different endpoint"), "{err_v6}");
    assert!(!err_v6.contains("K1") && !err_v6.contains("K2"), "{err_v6}");

    // 5. SolMainnet: `sol tick` / `SolSwapFile` fails closed while Mainnet program ID is unpinned,
    //    AND `sol_engine::decide` on `SolProfileName::SolMainnet` verifies primary failover keeps
    //    LockSol fail-closed while still extracting Bob's `learned_secret` (`HIGH-2` + `SolMainnet`)!
    let mut mainnet_bob = fx.bob_file.clone();
    let m_gates = SolProfileName::SolMainnet.gates();
    let m_deadline = fx.h_create + m_gates.d_offset;
    let orig_opening = mainnet_bob.public.opening().unwrap();
    let m_opening = swap_cli::htlc_harness::try_compile_htlc_v2(
        orig_opening.claim_authority,
        orig_opening.claim_recipient,
        orig_opening.recovery_authority,
        m_deadline,
        mainnet_bob.public.max_fee_micronoid,
    )
    .unwrap();
    mainnet_bob.public.sol.profile = SolProfileName::SolMainnet;
    mainnet_bob.public.deadline_height = m_deadline;
    mainnet_bob.public.w_a_s = m_gates.w_a_s;
    mainnet_bob.public.lock_by_height = m_gates.lock_by_height(m_deadline, m_gates.w_a_s);
    mainnet_bob.public.opening_hex = hex::encode(m_opening.to_bytes().unwrap());
    mainnet_bob.public.contract_root = m_opening.root().to_bech32();
    let mainnet_path = fx._dir.path().join("mainnet_bob.swap.json");
    std::fs::write(&mainnet_path, serde_json::to_vec_pretty(&mainnet_bob).unwrap()).unwrap();
    let (ok_mn, _, err_mn) = run_cli(
        &[
            "sol", "tick",
            "--swap", mainnet_path.to_str().unwrap(),
            "--noid-rpc", &noid_ok.url,
            "--noid-rpc-2", &sol_ok.url,
            "--sol-rpc", &sol_ok.url,
            "--sol-rpc-2", &sol_empty.url,
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(!ok_mn);
    assert!(err_mn.contains("does not match pinned Solana HTLC program ID"), "{err_mn}");

    // Engine-level SolMainnet verification with `primary Parano1d RPC failed` + `single_node_ok: false`
    mainnet_bob.phase = SolPhase::NoidFunded;
    mainnet_bob.noid_funded_at_height = Some(fx.h_create + 1);
    mainnet_bob.noid_funded_slot = Some((7, 42));
    mainnet_bob.noid_funded_final = true;
    let main_noid_failover = NoidObservation {
        observed_at: Some(now_s as u64),
        tip: claim_tip,
        next_call_height: claim_tip + 1,
        tip_time: Some(now_s as u64),
        instances: vec![NoidInstanceStatus {
            instance: NoidInstance { slot_index: 7, creation_id: 42, amount_micronoid: 10_000_000 },
            matches_opening: Some(true),
            active_authority: None,
        }],
        second: None,
        second_error: Some("primary Parano1d RPC failed: connect error".into()),
        single_node_ok: false,
        ..Default::default()
    };
    let main_sol_claimed = swap_cli::watch::sol::SolObservation {
        primary: swap_cli::watch::sol::SolNodeSnapshot {
            observed_at: now_s as u64,
            genesis_hash: swap_cli::sol_params::MAINNET_GENESIS_HASH.into(),
            slot: 500,
            block_time: now_s,
            program_status: swap_cli::watch::sol::SolProgramStatus {
                program_id: fx.prog,
                program_data_address: fx.pd,
                immutable: true,
                upgrade_authority: None,
            },
            lock: Some(swap_cli::watch::sol::ObservedSolLock {
                escrow_pda,
                escrow_lamports: ESCROW_RENT_LAMPORTS,
                account: claimed_acc,
                revealed_secret_valid: true,
            }),
            vault_account: swap_cli::watch::sol::QueriedAccount::NotQueried,
            receiver_ta_account: swap_cli::watch::sol::QueriedAccount::NotQueried,
            sender_ta_account: swap_cli::watch::sol::QueriedAccount::NotQueried,
            mint_account: swap_cli::watch::sol::QueriedAccount::NotQueried,
            receiver_balance_lamports: Some(6_000_000),
            live_zero_rent_lamports: Some(SOLANA_RENT_EXEMPT_ZERO_BYTES),
            live_ata_rent_lamports: Some(VAULT_RENT_LAMPORTS),
            live_escrow_rent_lamports: Some(ESCROW_RENT_LAMPORTS),
        },
        second: None,
        second_error: Some("primary RPC failed: connect error".into()),
        single_node_ok: false,
    };
    let dec_claim = swap_cli::sol_engine::decide(&mainnet_bob, &main_noid_failover, &main_sol_claimed, now_s as u64);
    assert_eq!(dec_claim.learned_secret, Some(fx.secret_bytes));
    assert_eq!(dec_claim.next_phase, SolPhase::SolClaimed);
    assert!(matches!(dec_claim.action, swap_cli::sol_engine::SolAction::ClaimNoid { .. }));

    // Without Claimed lock, SolMainnet LockSol stays fail-closed on failover!
    let mut main_sol_empty = main_sol_claimed;
    main_sol_empty.primary.lock = None;
    let dec_wait = swap_cli::sol_engine::decide(&mainnet_bob, &main_noid_failover, &main_sol_empty, now_s as u64);
    assert!(matches!(dec_wait.action, swap_cli::sol_engine::SolAction::Wait { .. }));
    assert!(dec_wait.blockers.iter().any(|b| b.contains("primary Parano1d RPC failed")));
}

#[test]
fn sol_live_http_tick_catches_stale_block_time_and_dual_node_skew() {
    let fx = setup_devnet_pair();
    let now_s = now_unix_s() as i64;
    let timelock = now_s + 1_200;
    let lock_addr = sol_poseidon2b::addr_raw(&fx.secret_bytes);
    let lock_id = compute_lock_id(&fx.bob_sol, &fx.alice_sol, &NATIVE_SOL_MINT, 5_000_000, &lock_addr, timelock);
    let lock_id_hex = hex::encode(lock_id);
    let (escrow_pda, escrow_bump) = find_program_address(&[ESCROW_PDA_SEED, &lock_id], &fx.prog).unwrap();

    let open_acc = LockAccount {
        status: LockStatus::Open,
        escrow_bump,
        vault_bump: 0,
        lock_id,
        sender: fx.bob_sol,
        receiver: fx.alice_sol,
        mint: NATIVE_SOL_MINT,
        lock_addr,
        amount: 5_000_000,
        timelock,
        rent_lamports: ESCROW_RENT_LAMPORTS,
        revealed_secret: [0u8; 32],
    };

    let tip = find_safe_tip_away_from_rotation(fx.h_create + 25, SolProfileName::SolDevnet);
    let inst = NoidInstance { slot_index: 2, creation_id: 11, amount_micronoid: 10_000_000 };
    let noid_fresh = spawn_noid_http_node(
        fx.bob_file.public.opening_hex.clone(),
        fx.bob_file.public.claim_authority.clone(),
        Some(inst.clone()),
        tip,
        12,
    );

    let noid_fresh_2 = spawn_noid_http_node(
        fx.bob_file.public.opening_hex.clone(),
        fx.bob_file.public.claim_authority.clone(),
        Some(inst),
        tip,
        12,
    );

    // 1. Live Solana block_time stale (> MAX_CHAIN_LAG_S = 180s) blocks Alice's RevealSol!
    let sol_stale_1 = spawn_sol_http_node(
        fx.prog,
        fx.pd,
        Some(escrow_pda),
        Some((open_acc.clone(), 5_000_000 + ESCROW_RENT_LAMPORTS)),
        500,
        now_s - 250,
        6_000_000,
    );
    let sol_stale_2 = spawn_sol_http_node(
        fx.prog,
        fx.pd,
        Some(escrow_pda),
        Some((open_acc.clone(), 5_000_000 + ESCROW_RENT_LAMPORTS)),
        500,
        now_s - 245,
        6_000_000,
    );
    let (ok_same, _, err_same) = run_cli(
        &[
            "sol", "tick",
            "--swap", fx.alice_swap.to_str().unwrap(),
            "--noid-rpc", &noid_fresh.url,
            "--noid-rpc-2", &noid_fresh.url.replace("127.0.0.1", "localhost"),
            "--sol-rpc", &sol_stale_1.url,
            "--sol-rpc-2", &sol_stale_2.url,
        ],
        None,
        &[],
        &fx.alice_home,
    );
    assert!(!ok_same, "same-origin noid-rpc-2 must be refused: {err_same}");
    assert!(err_same.contains("different endpoint"), "{err_same}");

    let (ok, out, stderr) = run_cli(
        &[
            "sol", "tick",
            "--swap", fx.alice_swap.to_str().unwrap(),
            "--noid-rpc", &noid_fresh.url,
            "--noid-rpc-2", &noid_fresh_2.url,
            "--sol-rpc", &sol_stale_1.url,
            "--sol-rpc-2", &sol_stale_2.url,
            "--lock-id", &lock_id_hex,
        ],
        None,
        &[],
        &fx.alice_home,
    );
    assert!(ok, "stderr: {stderr}");
    let v1: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(v1["action"]["kind"], "wait");
    assert!(
        v1["blockers"].as_array().unwrap().iter().any(|b| b.as_str().unwrap_or("").contains("lags wall clock")),
        "{}",
        v1["blockers"]
    );

    // 2. Live dual-RPC Solana blockTime skew (> 30s) blocks Alice's RevealSol!
    let sol_fast = spawn_sol_http_node(
        fx.prog,
        fx.pd,
        Some(escrow_pda),
        Some((open_acc.clone(), 5_000_000 + ESCROW_RENT_LAMPORTS)),
        500,
        now_s,
        6_000_000,
    );
    let sol_skewed = spawn_sol_http_node(
        fx.prog,
        fx.pd,
        Some(escrow_pda),
        Some((open_acc, 5_000_000 + ESCROW_RENT_LAMPORTS)),
        502,
        now_s - 45,
        6_000_000,
    );
    let (ok, out2, stderr) = run_cli(
        &[
            "sol", "tick",
            "--swap", fx.alice_swap.to_str().unwrap(),
            "--noid-rpc", &noid_fresh.url,
            "--noid-rpc-2", &noid_fresh_2.url,
            "--sol-rpc", &sol_fast.url,
            "--sol-rpc-2", &sol_skewed.url,
            "--lock-id", &lock_id_hex,
        ],
        None,
        &[],
        &fx.alice_home,
    );
    assert!(ok, "stderr: {stderr}");
    let v2: Value = serde_json::from_str(&out2).unwrap();
    assert_eq!(v2["action"]["kind"], "wait");
    assert!(
        v2["blockers"].as_array().unwrap().iter().any(|b| b.as_str().unwrap_or("").contains("blockTime skew")),
        "{}",
        v2["blockers"]
    );

    // 3. Stale Parano1d `tip_time` (> MAX_NOID_TIP_LAG_S = 300s) blocks Bob's `LockSol` over live HTTP!
    let bob_prelock = fx._dir.path().join("bob_stale_noid.swap.json");
    {
        let mut bf = SolSwapFile::load(&fx.bob_swap).unwrap();
        bf.phase = SolPhase::NoidFunded;
        bf.noid_funded_at_height = Some(fx.h_create + 1);
        bf.noid_funded_slot = Some((2, 11));
        bf.noid_funded_final = true;
        bf.save(&bob_prelock).unwrap();
    }
    let stale_noid = MockNode::spawn({
        let auth = fx.bob_file.public.claim_authority.clone();
        move |method, _params| match method {
            "paranoid_blockCount" => Ok(json!(tip)),
            "paranoid_getEpochAnchor" => Ok(json!(hex::encode([0x42u8; 32]))),
            "paranoid_estimateFeeDetailed" => Ok(json!({"fee_micronoid": 6_000})),
            "paranoid_getMempoolStats" => Ok(json!({"fee_floor": 5_800})),
            "paranoid_getBlockHeader" => Ok(json!({"height": tip, "timestamp": now_unix_s() - 400})),
            "paranoid_getObjectInstances" => Ok(json!({
                "height": tip,
                "slots": [{"slot_index": 2, "value": 10_000_000, "creation_id": 11, "owner": "", "empty": false}],
                "next_slot": null
            })),
            "paranoid_getObjectStatus" => Ok(json!({
                "matches_opening": true,
                "active_authority": auth,
                "tip_height": tip,
                "slot": {"slot_index": 2, "value": 10_000_000, "creation_id": 11, "owner": "", "empty": false}
            })),
            "paranoid_getMempoolInfo" => Ok(json!({"txs": []})),
            other => Err(RpcError::Remote { code: -32601, message: format!("Method not found: {other}") }),
        }
    });
    let sol_empty_1 = spawn_sol_http_node(fx.prog, fx.pd, None, None, 500, now_s, 1_000_000);
    let sol_empty_2 = spawn_sol_http_node(fx.prog, fx.pd, None, None, 501, now_s, 1_000_000);
    let (ok, out3, stderr) = run_cli(
        &[
            "sol", "tick",
            "--swap", bob_prelock.to_str().unwrap(),
            "--noid-rpc", &stale_noid.url,
            "--noid-rpc-2", &noid_fresh_2.url,
            "--sol-rpc", &sol_empty_1.url,
            "--sol-rpc-2", &sol_empty_2.url,
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok, "stderr: {stderr}");
    let v3: Value = serde_json::from_str(&out3).unwrap();
    assert_eq!(v3["action"]["kind"], "wait");
    assert!(
        v3["blockers"].as_array().unwrap().iter().any(|b| b.as_str().unwrap_or("").contains("tip header time trails wall clock")),
        "{}",
        v3["blockers"]
    );
}

#[test]
fn sol_claim_submit_multinode_dedup_0x_already_admitted_maybe_sent_and_floors() {
    let fx = setup_devnet_pair();
    let tip = find_safe_tip_away_from_rotation(fx.h_create + 25, SolProfileName::SolDevnet);
    let inst = NoidInstance { slot_index: 7, creation_id: 42, amount_micronoid: 10_000_000 };

    let mut bob_claimed = fx.bob_file.clone();
    bob_claimed.phase = SolPhase::SolClaimed;
    bob_claimed.noid_funded_slot = Some((7, 42));
    bob_claimed.noid_funded_final = true;
    bob_claimed.record_revealed_secret(&fx.secret_bytes).unwrap();
    bob_claimed.save(&fx.bob_swap).unwrap();

    // Helper: spawn a customizable Parano1d submit node.
    let spawn_custom_noid = |mode: &'static str, relay_floor: Option<u64>, fee_floor: u64| {
        let active_auth = fx.bob_file.public.claim_authority.clone();
        let anchor = format!("0X{}", hex::encode([0x42u8; 32]).to_uppercase()); // INFO-12 uppercase 0X!
        let inst_c = inst.clone();
        MockNode::spawn(move |method, params| match method {
            "paranoid_blockCount" => Ok(json!(tip)),
            "paranoid_getEpochAnchor" => Ok(json!(anchor)),
            "paranoid_estimateFeeDetailed" => Ok(match relay_floor {
                Some(rf) => json!({"fee_micronoid": 6_000, "breakdown": {"relay_floor": rf}}),
                None => json!({"fee_micronoid": 6_000}),
            }),
            "paranoid_getMempoolStats" => Ok(json!({"fee_floor": fee_floor})),
            "paranoid_getBlockHeader" => Ok(json!({"height": tip, "timestamp": now_unix_s()})),
            "paranoid_getObjectInstances" => Ok(json!({
                "height": tip,
                "slots": [{
                    "slot_index": inst_c.slot_index,
                    "value": inst_c.amount_micronoid,
                    "creation_id": inst_c.creation_id,
                    "owner": "",
                    "empty": false
                }],
                "next_slot": null
            })),
            "paranoid_getObjectStatus" => Ok(json!({
                "matches_opening": true,
                "active_authority": active_auth,
                "tip_height": tip,
                "slot": {
                    "slot_index": inst_c.slot_index,
                    "value": inst_c.amount_micronoid,
                    "creation_id": inst_c.creation_id,
                    "owner": "",
                    "empty": false
                }
            })),
            "paranoid_getMempoolInfo" => Ok(json!({"txs": []})),
            "paranoid_getTx" => Ok(Value::Null),
            "paranoid_getSlotHintsSalted" => Ok(json!([21])),
            "paranoid_submitTxIntent" => match mode {
                "ok_0x" => {
                    let bytes = hex::decode(params[0].as_str().unwrap()).unwrap();
                    let (_, txid) = verify_intent_bytes(&bytes, tip + 1).unwrap();
                    Ok(json!(format!("  0X{}  ", hex::encode(txid).to_uppercase())))
                }
                "already_admitted" => Err(RpcError::Remote {
                    code: -32000,
                    message: "Already Admitted: TxBodyHash(abc)".into(),
                }),
                "wrong_txid" => Ok(json!(format!("0x{}", "00".repeat(32)))),
                _ => unreachable!(),
            },
            other => Err(RpcError::Remote { code: -32601, message: format!("Method not found: {other}") }),
        })
    };

    // 1. Multi-node deduplication + 0X txid reply + already_admitted + INFO-11 floor warnings + LOW-8 mode 0600!
    let primary_node = spawn_custom_noid("ok_0x", Some(50_000), 50_000);
    let secondary_node = spawn_custom_noid("already_admitted", None, 5_800);
    let dup_primary = primary_node.url.replace("127.0.0.1", "LOCALHOST") + "/dup1?k=SEC1";
    let dup_secondary = secondary_node.url.replace("127.0.0.1", "localhost") + "/dup2?k=SEC2";
    let intent_path = fx._dir.path().join("bob_intent.hex");

    let (ok, out, stderr) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.bob_swap.to_str().unwrap(),
            "--noid-rpc", &primary_node.url,
            "--submit-rpc", &dup_primary,
            "--submit-rpc", &secondary_node.url,
            "--submit-rpc", &dup_secondary,
            "--intent-out", intent_path.to_str().unwrap(),
            "--submit",
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok, "stderr: {stderr}");
    assert_eq!(primary_node.count("paranoid_submitTxIntent"), 1, "primary must only be submitted once");
    assert_eq!(secondary_node.count("paranoid_submitTxIntent"), 1, "secondary must only be submitted once");
    let v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(v["submitted"], true);
    assert_eq!(v["maybe_sent"], false);
    assert_eq!(v["accepted"].as_array().unwrap().len(), 1);
    assert_eq!(v["already_pending"].as_array().unwrap().len(), 1);
    assert!(v["rejected"].as_array().unwrap().is_empty());
    let warns = v["warnings"].as_array().unwrap();
    assert!(warns.iter().any(|w| w.as_str().unwrap_or("").contains("relay_floor")), "{warns:?}");
    assert!(warns.iter().any(|w| w.as_str().unwrap_or("").contains("fee_floor")), "{warns:?}");

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = std::fs::metadata(&intent_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "--intent-out must be created with mode 0600");
    }

    // 2. Retry when ALL reachable submit nodes respond `"already admitted"` succeeds cleanly!
    let retry_primary = spawn_custom_noid("already_admitted", None, 5_800);
    let (ok_retry, out_retry, stderr) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.bob_swap.to_str().unwrap(),
            "--noid-rpc", &retry_primary.url,
            "--submit",
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok_retry, "already admitted retry must succeed: {stderr}");
    let vr: Value = serde_json::from_str(&out_retry).unwrap();
    assert_eq!(vr["submitted"], true);
    assert_eq!(vr["maybe_sent"], false);
    assert_eq!(vr["already_pending"].as_array().unwrap().len(), 1);

    // 3. `"already admitted"` + conflicting txid from another node MUST fail with `maybe_sent: true`!
    let liar_node = spawn_custom_noid("wrong_txid", None, 5_800);
    let (ok_liar, out_liar, _) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.bob_swap.to_str().unwrap(),
            "--noid-rpc", &retry_primary.url,
            "--submit-rpc", &liar_node.url,
            "--submit",
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(!ok_liar);
    let vl: Value = serde_json::from_str(&out_liar).unwrap();
    assert_eq!(vl["submitted"], false);
    assert_eq!(vl["maybe_sent"], true);
    assert!(
        vl["warnings"].as_array().unwrap().iter().any(|w| w.as_str().unwrap_or("").contains("MAY HAVE BEEN SENT")),
        "{}",
        vl["warnings"]
    );

    // 4. Post-write HTTP 502 transport error on submit -> fails with `maybe_sent: true` + MAY HAVE BEEN SENT warning,
    //    and scrubs any API key / query string from the URL!
    let dead_port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let dead_url = format!("http://127.0.0.1:{dead_port}/dead/KEY_DEAD");
    let watcher_ok = spawn_custom_noid("ok_0x", None, 5_800);
    // Test connect-refused (`maybe_sent == false`) vs HTTP 502 (`maybe_sent == true`) via a raw TCP proxy/responder:
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let bad_submit_url = format!("http://{}/v1/KEY_PW?k=9", listener.local_addr().unwrap());
    let watcher_addr: std::net::SocketAddr = watcher_ok.url.strip_prefix("http://").unwrap().parse().unwrap();
    let proxy = std::thread::spawn(move || {
        use std::io::{Read as _, Write as _};
        loop {
            let (mut client, _) = match listener.accept() {
                Ok(c) => c,
                Err(_) => break,
            };
            let mut req_buf = Vec::new();
            let mut tmp = [0u8; 4096];
            loop {
                let n = client.read(&mut tmp).unwrap_or(0);
                if n == 0 {
                    break;
                }
                req_buf.extend_from_slice(&tmp[..n]);
                if let Some(pos) = req_buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    let head = String::from_utf8_lossy(&req_buf[..pos]).to_ascii_lowercase();
                    let clen: usize = head
                        .lines()
                        .find_map(|l| l.strip_prefix("content-length:"))
                        .and_then(|v| v.trim().parse().ok())
                        .unwrap_or(0);
                    if req_buf.len() >= pos + 4 + clen {
                        break;
                    }
                }
            }
            let body_str = String::from_utf8_lossy(&req_buf);
            if body_str.contains("paranoid_submitTxIntent") {
                let _ = client.write_all(b"HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
                break;
            }
            let mut upstream = std::net::TcpStream::connect(watcher_addr).unwrap();
            upstream.write_all(&req_buf).unwrap();
            let mut resp = Vec::new();
            upstream.read_to_end(&mut resp).unwrap();
            let _ = client.write_all(&resp);
        }
    });
    let (ok_pw, out_pw, err_pw) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.bob_swap.to_str().unwrap(),
            "--noid-rpc", &bad_submit_url,
            "--submit-rpc", &dead_url,
            "--submit",
        ],
        None,
        &[],
        &fx.bob_home,
    );
    let _ = proxy.join();
    assert!(!ok_pw);
    assert!(!err_pw.contains("KEY_PW") && !err_pw.contains("k=9") && !err_pw.contains("KEY_DEAD"), "{err_pw}");
    assert!(!out_pw.contains("KEY_PW") && !out_pw.contains("KEY_DEAD"), "{out_pw}");
    let vpw: Value = serde_json::from_str(&out_pw).unwrap();
    assert_eq!(vpw["submitted"], false);
    assert_eq!(vpw["maybe_sent"], true);
    assert!(
        vpw["warnings"].as_array().unwrap().iter().any(|w| w.as_str().unwrap_or("").contains("MAY HAVE BEEN SENT")),
        "{}",
        vpw["warnings"]
    );
}

#[test]
fn sol_claim_noid_fixture_salted_unsalted_and_epoch_straddle_retry() {
    let fx = setup_devnet_pair();
    let tip = find_safe_tip_away_from_rotation(fx.h_create + 25, SolProfileName::SolDevnet);
    let anchor = hex::encode([0x42u8; 32]);
    let bob_recip_bytes = fx.bob_file.public.opening().unwrap().claim_recipient.0;

    let mut bob_claimed = fx.bob_file.clone();
    bob_claimed.phase = SolPhase::SolClaimed;
    bob_claimed.noid_funded_slot = Some((7, 42));
    bob_claimed.noid_funded_final = true;
    bob_claimed.record_revealed_secret(&fx.secret_bytes).unwrap();
    bob_claimed.save(&fx.bob_swap).unwrap();

    let base_calls = |slot_call: Value, anchor_val: &str| {
        json!({
            "description": "recorded sol claim fixture",
            "calls": [
                {"method": "paranoid_blockCount", "result": tip},
                {"method": "paranoid_getEpochAnchor", "result": anchor_val},
                {"method": "paranoid_estimateFeeDetailed", "result": {"fee_micronoid": 6_000}},
                {"method": "paranoid_getMempoolStats", "result": {"fee_floor": 5_800}},
                {"method": "paranoid_getObjectInstances", "result": {
                    "height": tip,
                    "slots": [{
                        "slot_index": 7,
                        "value": 10_000_000,
                        "creation_id": 42,
                        "owner": "",
                        "empty": false
                    }],
                    "next_slot": null
                }},
                {"method": "paranoid_getObjectStatus", "result": {
                    "matches_opening": true,
                    "active_authority": fx.bob_file.public.claim_authority,
                    "tip_height": tip,
                    "slot": {
                        "slot_index": 7,
                        "value": 10_000_000,
                        "creation_id": 42,
                        "owner": "",
                        "empty": false
                    }
                }},
                {"method": "paranoid_getMempoolInfo", "result": {"txs": []}},
                {"method": "paranoid_getBlockHeader", "result": {"height": tip, "timestamp": now_unix_s()}},
                slot_call
            ]
        })
    };

    // 1. Salted fixture WITHOUT params pin (`LOW-10`)
    let fx_salted_unpinned = fx._dir.path().join("fx_salted_unpinned.json");
    std::fs::write(
        &fx_salted_unpinned,
        serde_json::to_vec_pretty(&base_calls(
            json!({"method": "paranoid_getSlotHintsSalted", "result": [31]}),
            &anchor,
        ))
        .unwrap(),
    )
    .unwrap();
    let (ok, out1, stderr) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.bob_swap.to_str().unwrap(),
            "--noid-fixture", fx_salted_unpinned.to_str().unwrap(),
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok, "salted unpinned fixture failed: {stderr}");
    assert_eq!(serde_json::from_str::<Value>(&out1).unwrap()["output_slot"], 31);

    // 2. Recorded salted fixture WITH pinned `[1, recipient_32B + old_salt_16B]` (`LOW-10`)
    let fx_salted_pinned = fx._dir.path().join("fx_salted_pinned.json");
    let pinned_salt = format!("{}{}", hex::encode(bob_recip_bytes), "aa".repeat(16));
    std::fs::write(
        &fx_salted_pinned,
        serde_json::to_vec_pretty(&base_calls(
            json!({"method": "paranoid_getSlotHintsSalted", "params": [1, pinned_salt], "result": [32]}),
            &anchor,
        ))
        .unwrap(),
    )
    .unwrap();
    let (ok, out2, stderr) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.bob_swap.to_str().unwrap(),
            "--noid-fixture", fx_salted_pinned.to_str().unwrap(),
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok, "salted pinned fixture failed: {stderr}");
    assert_eq!(serde_json::from_str::<Value>(&out2).unwrap()["output_slot"], 32);

    // 3. Legacy unsalted `paranoid_getSlotHints` fallback fixture (`LOW-10`)
    let fx_unsalted = fx._dir.path().join("fx_unsalted.json");
    std::fs::write(
        &fx_unsalted,
        serde_json::to_vec_pretty(&base_calls(
            json!({"method": "paranoid_getSlotHints", "result": [33]}),
            &anchor,
        ))
        .unwrap(),
    )
    .unwrap();
    let (ok, out3, stderr) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.bob_swap.to_str().unwrap(),
            "--noid-fixture", fx_unsalted.to_str().unwrap(),
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok, "unsalted fallback fixture failed: {stderr}");
    assert_eq!(serde_json::from_str::<Value>(&out3).unwrap()["output_slot"], 33);

    // 4. All-zero epoch_anchor in fixture MUST fail closed
    let fx_zero_anchor = fx._dir.path().join("fx_zero_anchor.json");
    std::fs::write(
        &fx_zero_anchor,
        serde_json::to_vec_pretty(&base_calls(
            json!({"method": "paranoid_getSlotHints", "result": [33]}),
            &"00".repeat(32),
        ))
        .unwrap(),
    )
    .unwrap();
    let (ok_zero, _, err_zero) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.bob_swap.to_str().unwrap(),
            "--noid-fixture", fx_zero_anchor.to_str().unwrap(),
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(!ok_zero);
    assert!(err_zero.contains("all zero"), "{err_zero}");

    // 5. Live HTTP epoch-straddle retry (`sol_claim_height_and_anchor`)!
    let k_safe = (fx.h_create + 1).div_ceil(swap_cli::params::B_EPOCH);
    let active_b_tip = k_safe * swap_cli::params::B_EPOCH;
    assert!(
        active_b_tip < fx.bob_file.public.deadline_height,
        "b_tip={active_b_tip} D={}",
        fx.bob_file.public.deadline_height
    );
    let seq = std::sync::atomic::AtomicUsize::new(0);
    let opening_hex = fx.bob_file.public.opening_hex.clone();
    let active_auth = fx.bob_file.public.claim_authority.clone();
    let straddle_node = MockNode::spawn(move |method, _params| match method {
        "paranoid_blockCount" => {
            let call_idx = seq.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            // Call 0: NoidWatcher tip = active_b_tip - 1
            // Call 1 (before1): active_b_tip - 1 -> child = k*B_EPOCH (epoch k-1)
            // Call 2 (after1):  active_b_tip     -> child = k*B_EPOCH + 1 (epoch k) -> STRADDLE!
            // Call 3 (before2): active_b_tip     -> child = k*B_EPOCH + 1 (epoch k)
            // Call 4 (after2):  active_b_tip     -> child = k*B_EPOCH + 1 (epoch k) -> MATCH!
            let h = if call_idx <= 1 { active_b_tip - 1 } else { active_b_tip };
            Ok(json!(h))
        }
        "paranoid_getEpochAnchor" => Ok(json!(anchor)),
        "paranoid_estimateFeeDetailed" => Ok(json!({"fee_micronoid": 6_000})),
        "paranoid_getMempoolStats" => Ok(json!({"fee_floor": 5_800})),
        "paranoid_getBlockHeader" => Ok(json!({"height": active_b_tip, "timestamp": now_unix_s()})),
        "paranoid_getObjectInstances" => Ok(json!({
            "height": active_b_tip,
            "slots": [{
                "slot_index": 7,
                "value": 10_000_000,
                "creation_id": 42,
                "owner": "",
                "empty": false
            }],
            "next_slot": null
        })),
        "paranoid_getObjectStatus" => Ok(json!({
            "matches_opening": true,
            "active_authority": active_auth,
            "tip_height": active_b_tip,
            "slot": {
                "slot_index": 7,
                "value": 10_000_000,
                "creation_id": 42,
                "owner": "",
                "empty": false
            }
        })),
        "paranoid_getMempoolInfo" => Ok(json!({"txs": []})),
        "paranoid_getSlotHintsSalted" => Ok(json!([35])),
        _ => Err(RpcError::Remote { code: -32601, message: format!("unexpected call for {opening_hex}") }),
    });
    // Note: if active_b_tip+1 falls inside rotation_guard_blocks, pass --ignore-rotation-guard cleanly!
    let (ok_straddle, out_straddle, err_straddle) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.bob_swap.to_str().unwrap(),
            "--noid-rpc", &straddle_node.url,
            "--ignore-rotation-guard",
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok_straddle, "epoch-straddle retry must succeed: {err_straddle}");
    let vs: Value = serde_json::from_str(&out_straddle).unwrap();
    assert_eq!(vs["call_height"], active_b_tip + 1);
    assert!(straddle_node.count("paranoid_blockCount") >= 5);
}

#[test]
fn sol_claim_tip_time_noid_rpc_2_and_alice_recovery_boundary_guards() {
    let fx = setup_devnet_pair();
    let deadline = fx.bob_file.public.deadline_height;
    let inst = NoidInstance { slot_index: 7, creation_id: 42, amount_micronoid: 10_000_000 };

    let mut bob_claimed = fx.bob_file.clone();
    bob_claimed.phase = SolPhase::SolClaimed;
    bob_claimed.noid_funded_slot = Some((7, 42));
    bob_claimed.noid_funded_final = true;
    bob_claimed.record_revealed_secret(&fx.secret_bytes).unwrap();
    bob_claimed.save(&fx.bob_swap).unwrap();

    let spawn_node_with_header = |tip: u64, anchor_byte: u8, tip_time_val: Value, active_auth: String| {
        let anchor = hex::encode([anchor_byte; 32]);
        let inst_c = inst.clone();
        MockNode::spawn(move |method, _params| match method {
            "paranoid_blockCount" => Ok(json!(tip)),
            "paranoid_getEpochAnchor" => Ok(json!(anchor)),
            "paranoid_estimateFeeDetailed" => Ok(json!({"fee_micronoid": 6_000})),
            "paranoid_getMempoolStats" => Ok(json!({"fee_floor": 5_800})),
            "paranoid_getBlockHeader" => Ok(tip_time_val.clone()),
            "paranoid_getObjectInstances" => Ok(json!({
                "height": tip,
                "slots": [{
                    "slot_index": inst_c.slot_index,
                    "value": inst_c.amount_micronoid,
                    "creation_id": inst_c.creation_id,
                    "owner": "",
                    "empty": false
                }],
                "next_slot": null
            })),
            "paranoid_getObjectStatus" => Ok(json!({
                "matches_opening": true,
                "active_authority": active_auth,
                "tip_height": tip,
                "slot": {
                    "slot_index": inst_c.slot_index,
                    "value": inst_c.amount_micronoid,
                    "creation_id": inst_c.creation_id,
                    "owner": "",
                    "empty": false
                }
            })),
            "paranoid_getMempoolInfo" => Ok(json!({"txs": []})),
            "paranoid_getSlotHintsSalted" => Ok(json!([41])),
            other => Err(RpcError::Remote { code: -32601, message: format!("Method not found: {other}") }),
        })
    };

    // 1. LOW-7: Alice 1-block dead zone fix at `tip == deadline - 1` (`call_height == deadline`)!
    let alice_too_early = spawn_node_with_header(
        deadline - 2,
        0x42,
        json!({"height": deadline - 2, "timestamp": now_unix_s()}),
        fx.alice_noid.clone(),
    );
    let (ok_early, _, err_early) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.alice_swap.to_str().unwrap(),
            "--wallet", fx.alice_wallet.to_str().unwrap(),
            "--passphrase-file", fx.pass_file.to_str().unwrap(),
            "--noid-rpc", &alice_too_early.url,
        ],
        None,
        &[],
        &fx.alice_home,
    );
    assert!(!ok_early);
    assert!(err_early.contains("refund branch is not open yet"), "{err_early}");

    let alice_exact_d = spawn_node_with_header(
        deadline - 1,
        0x42,
        json!({"height": deadline - 1, "timestamp": now_unix_s()}),
        fx.alice_noid.clone(),
    );
    let (ok_exact, out_exact, err_exact) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.alice_swap.to_str().unwrap(),
            "--wallet", fx.alice_wallet.to_str().unwrap(),
            "--passphrase-file", fx.pass_file.to_str().unwrap(),
            "--noid-rpc", &alice_exact_d.url,
            "--ignore-rotation-guard",
        ],
        None,
        &[],
        &fx.alice_home,
    );
    assert!(ok_exact, "Alice MUST succeed at tip == deadline - 1 (call_height == deadline): {err_exact}");
    assert_eq!(serde_json::from_str::<Value>(&out_exact).unwrap()["call_height"], deadline);

    // 2. Alice negative guards: wrong wallet, wrong --to, wrong passphrase, wrong --fee, T6 rotation guard
    let wrong_wallet = fx._dir.path().join("wrong.wallet.json");
    let (ok_w, _, _) = run_cli(
        &["wallet", "new", "--out", wrong_wallet.to_str().unwrap(), "--fast-kdf"],
        None,
        &[("SWAP_PASSPHRASE", "regression-test-passphrase-2026")],
        &fx.alice_home,
    );
    assert!(ok_w);
    let refund_tip = find_safe_tip_away_from_rotation(deadline + 5, SolProfileName::SolDevnet);
    let alice_fresh = spawn_node_with_header(
        refund_tip,
        0x42,
        json!({"height": refund_tip, "timestamp": now_unix_s()}),
        fx.alice_noid.clone(),
    );
    let (ok_ww, _, err_ww) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.alice_swap.to_str().unwrap(),
            "--wallet", wrong_wallet.to_str().unwrap(),
            "--passphrase-file", fx.pass_file.to_str().unwrap(),
            "--noid-rpc", &alice_fresh.url,
        ],
        None,
        &[],
        &fx.alice_home,
    );
    assert!(!ok_ww);
    assert!(err_ww.contains("recovery_authority"), "{err_ww}");

    let (ok_wt, _, err_wt) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.alice_swap.to_str().unwrap(),
            "--wallet", fx.alice_wallet.to_str().unwrap(),
            "--passphrase-file", fx.pass_file.to_str().unwrap(),
            "--to", &fx.bob_noid,
            "--noid-rpc", &alice_fresh.url,
        ],
        None,
        &[],
        &fx.alice_home,
    );
    assert!(!ok_wt);
    assert!(err_wt.contains("recovery_recipient"), "{err_wt}");

    let (ok_wp, _, err_wp) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.alice_swap.to_str().unwrap(),
            "--wallet", fx.alice_wallet.to_str().unwrap(),
            "--passphrase-env", "BAD_PASS_ENV",
            "--noid-rpc", &alice_fresh.url,
        ],
        None,
        &[("BAD_PASS_ENV", "wrong-passphrase")],
        &fx.alice_home,
    );
    assert!(!ok_wp);
    assert!(err_wp.contains("--wallet"), "{err_wp}");

    let (ok_wf, _, err_wf) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.alice_swap.to_str().unwrap(),
            "--wallet", fx.alice_wallet.to_str().unwrap(),
            "--passphrase-file", fx.pass_file.to_str().unwrap(),
            "--fee", "49999",
            "--noid-rpc", &alice_fresh.url,
        ],
        None,
        &[],
        &fx.alice_home,
    );
    assert!(!ok_wf);
    assert!(err_wf.contains("max_fee_micronoid"), "{err_wf}");

    // 3. MED-4 `tip_time` checks: Alice fails closed on missing/0/stale tip_time; Bob warns!
    let claim_tip = find_safe_tip_away_from_rotation(fx.h_create + 25, SolProfileName::SolDevnet);
    for bad_hdr in [
        Value::Null,
        json!({"height": refund_tip, "timestamp": 0}),
        json!({"height": refund_tip, "timestamp": now_unix_s() - 400}),
    ] {
        let n_alice = spawn_node_with_header(refund_tip, 0x42, bad_hdr.clone(), fx.alice_noid.clone());
        let (ok_a, _, err_a) = run_cli(
            &[
                "sol", "claim",
                "--swap", fx.alice_swap.to_str().unwrap(),
                "--wallet", fx.alice_wallet.to_str().unwrap(),
                "--passphrase-file", fx.pass_file.to_str().unwrap(),
                "--noid-rpc", &n_alice.url,
            ],
            None,
            &[],
            &fx.alice_home,
        );
        assert!(!ok_a, "Alice must fail closed on bad tip_time {bad_hdr}");
        assert!(err_a.contains("tip header timestamp"), "{err_a}");

        let n_bob = spawn_node_with_header(claim_tip, 0x42, bad_hdr.clone(), fx.bob_file.public.claim_authority.clone());
        let (ok_b, out_b, err_b) = run_cli(
            &[
                "sol", "claim",
                "--swap", fx.bob_swap.to_str().unwrap(),
                "--noid-rpc", &n_bob.url,
            ],
            None,
            &[],
            &fx.bob_home,
        );
        assert!(ok_b, "Bob should warn rather than fail on tip_time {bad_hdr}: {err_b}");
        let vb: Value = serde_json::from_str(&out_b).unwrap();
        assert!(
            vb["warnings"].as_array().unwrap().iter().any(|w| w.as_str().unwrap_or("").contains("tip header timestamp")),
            "{}",
            vb["warnings"]
        );
    }

    // 4. MED-4 `--noid-rpc-2` in `sol claim` (both roles):
    //    - Rejects same origin
    let bob_r1 = spawn_node_with_header(claim_tip, 0x42, json!({"height": claim_tip, "timestamp": now_unix_s()}), fx.bob_file.public.claim_authority.clone());
    let (ok_dup, _, err_dup) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.bob_swap.to_str().unwrap(),
            "--noid-rpc", &bob_r1.url,
            "--noid-rpc-2", &bob_r1.url.replace("127.0.0.1", "LOCALHOST"),
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(!ok_dup);
    assert!(err_dup.contains("different endpoint"), "{err_dup}");

    //    - Agreeing r2 (diff <= 2) succeeds cleanly for BOTH Bob and Alice!
    let bob_r2_ok = spawn_node_with_header(claim_tip + 2, 0x42, json!({"height": claim_tip + 2, "timestamp": now_unix_s()}), fx.bob_file.public.claim_authority.clone());
    let (ok_b2, out_b2, err_b2) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.bob_swap.to_str().unwrap(),
            "--noid-rpc", &bob_r1.url,
            "--noid-rpc-2", &bob_r2_ok.url,
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok_b2, "Bob dual noid-rpc-2 failed: {err_b2}");
    let vb2: Value = serde_json::from_str(&out_b2).unwrap();
    assert!(vb2["second_source"].as_str().unwrap().starts_with("tcp http://127.0.0.1:"));

    let alice_r2_ok = spawn_node_with_header(refund_tip + 1, 0x42, json!({"height": refund_tip + 1, "timestamp": now_unix_s()}), fx.alice_noid.clone());
    let (ok_a2, out_a2, err_a2) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.alice_swap.to_str().unwrap(),
            "--wallet", fx.alice_wallet.to_str().unwrap(),
            "--passphrase-file", fx.pass_file.to_str().unwrap(),
            "--noid-rpc", &alice_fresh.url,
            "--noid-rpc-2", &alice_r2_ok.url,
        ],
        None,
        &[],
        &fx.alice_home,
    );
    assert!(ok_a2, "Alice dual noid-rpc-2 failed: {err_a2}");
    assert!(serde_json::from_str::<Value>(&out_a2).unwrap()["second_source"].is_string());

    //    - P1-9 (`02:M4`): Disagreement on epoch_anchor or tip diff > 2 still fails closed for Alice,
    //      while Bob (holding verified secret) downgrades to a warning so a hostile/lagging node cannot block his urgent claim!
    let bob_bad_anchor = spawn_node_with_header(claim_tip, 0x99, json!({"height": claim_tip, "timestamp": now_unix_s()}), fx.bob_file.public.claim_authority.clone());
    let (ok_ba, out_ba, err_ba) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.bob_swap.to_str().unwrap(),
            "--noid-rpc", &bob_r1.url,
            "--noid-rpc-2", &bob_bad_anchor.url,
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok_ba, "Bob urgent claim must warn rather than fail on epoch_anchor disagreement: {err_ba}");
    let vba: Value = serde_json::from_str(&out_ba).unwrap();
    assert!(
        vba["warnings"].as_array().unwrap().iter().any(|w| w.as_str().unwrap_or("").contains("epoch_anchor disagreement")),
        "{}",
        vba["warnings"]
    );

    let alice_bad_anchor = spawn_node_with_header(refund_tip, 0x99, json!({"height": refund_tip, "timestamp": now_unix_s()}), fx.alice_noid.clone());
    let (ok_aa, _, err_aa) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.alice_swap.to_str().unwrap(),
            "--wallet", fx.alice_wallet.to_str().unwrap(),
            "--passphrase-file", fx.pass_file.to_str().unwrap(),
            "--noid-rpc", &alice_fresh.url,
            "--noid-rpc-2", &alice_bad_anchor.url,
        ],
        None,
        &[],
        &fx.alice_home,
    );
    assert!(!ok_aa);
    assert!(err_aa.contains("epoch_anchor disagreement"), "{err_aa}");

    let bob_far_tip = spawn_node_with_header(claim_tip + 3, 0x42, json!({"height": claim_tip + 3, "timestamp": now_unix_s()}), fx.bob_file.public.claim_authority.clone());
    let (ok_bt, out_bt, err_bt) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.bob_swap.to_str().unwrap(),
            "--noid-rpc", &bob_r1.url,
            "--noid-rpc-2", &bob_far_tip.url,
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok_bt, "Bob urgent claim must warn rather than fail on tip height disagreement: {err_bt}");
    let vbt: Value = serde_json::from_str(&out_bt).unwrap();
    assert!(
        vbt["warnings"].as_array().unwrap().iter().any(|w| w.as_str().unwrap_or("").contains("tip height disagreement")),
        "{}",
        vbt["warnings"]
    );

    //    - Unreachable or stale r2: Alice FAILS CLOSED (and URLs scrubbed); Bob WARNS!
    let dead_port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let dead_r2_url = format!("http://127.0.0.1:{dead_port}/r2/SECRET_R2?tok=R2TOK");
    let (ok_ad, _, err_ad) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.alice_swap.to_str().unwrap(),
            "--wallet", fx.alice_wallet.to_str().unwrap(),
            "--passphrase-file", fx.pass_file.to_str().unwrap(),
            "--noid-rpc", &alice_fresh.url,
            "--noid-rpc-2", &dead_r2_url,
        ],
        None,
        &[],
        &fx.alice_home,
    );
    assert!(!ok_ad);
    assert!(err_ad.contains("--noid-rpc-2"), "{err_ad}");
    assert!(!err_ad.contains("SECRET_R2") && !err_ad.contains("R2TOK"), "{err_ad}");

    let (ok_bd, out_bd, err_bd) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.bob_swap.to_str().unwrap(),
            "--noid-rpc", &bob_r1.url,
            "--noid-rpc-2", &dead_r2_url,
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok_bd, "Bob should warn when --noid-rpc-2 is unreachable: {err_bd}");
    assert!(!out_bd.contains("SECRET_R2") && !out_bd.contains("R2TOK"), "{out_bd}");
    let vbd: Value = serde_json::from_str(&out_bd).unwrap();
    assert!(
        vbd["warnings"].as_array().unwrap().iter().any(|w| w.as_str().unwrap_or("").contains("--noid-rpc-2")),
        "{}",
        vbd["warnings"]
    );

    //    - Stale tip_time on r2: Alice FAILS CLOSED; Bob WARNS (`MED-4`)!
    let r2_stale_alice = spawn_node_with_header(
        refund_tip,
        0x42,
        json!({"height": refund_tip, "timestamp": now_unix_s() - 400}),
        fx.alice_noid.clone(),
    );
    let (ok_as2, _, err_as2) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.alice_swap.to_str().unwrap(),
            "--wallet", fx.alice_wallet.to_str().unwrap(),
            "--passphrase-file", fx.pass_file.to_str().unwrap(),
            "--noid-rpc", &alice_fresh.url,
            "--noid-rpc-2", &r2_stale_alice.url,
        ],
        None,
        &[],
        &fx.alice_home,
    );
    assert!(!ok_as2, "Alice must fail closed when --noid-rpc-2 tip_time is stale");
    assert!(err_as2.contains("--noid-rpc-2") && err_as2.contains("trails wall clock"), "{err_as2}");

    let r2_stale_bob = spawn_node_with_header(
        claim_tip,
        0x42,
        json!({"height": claim_tip, "timestamp": now_unix_s() - 400}),
        fx.bob_file.public.claim_authority.clone(),
    );
    let (ok_bs2, out_bs2, err_bs2) = run_cli(
        &[
            "sol", "claim",
            "--swap", fx.bob_swap.to_str().unwrap(),
            "--noid-rpc", &bob_r1.url,
            "--noid-rpc-2", &r2_stale_bob.url,
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok_bs2, "Bob should warn when --noid-rpc-2 tip_time is stale: {err_bs2}");
    let vbs2: Value = serde_json::from_str(&out_bs2).unwrap();
    assert!(
        vbs2["warnings"].as_array().unwrap().iter().any(|w| w.as_str().unwrap_or("").contains("--noid-rpc-2") && w.as_str().unwrap_or("").contains("trails wall clock")),
        "{}",
        vbs2["warnings"]
    );
}

#[test]
fn sol_tick_pending_lock_sol_dual_issue_stays_noid_funded_and_genesis_hash_override() {
    let fx = setup_devnet_pair();
    let now_s = now_unix_s() as i64;
    let inst = NoidInstance { slot_index: 7, creation_id: 42, amount_micronoid: 10_000_000 };

    // Attach valid client_r_selftest for SolDevnet LockSol path.
    let (ok_st, _, err_st) = run_cli(
        &[
            "sol", "selftest",
            "--swap", fx.bob_swap.to_str().unwrap(),
            "--call-height", &(fx.h_create + 21).to_string(),
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok_st, "selftest failed: {err_st}");

    let noid_f1 = spawn_noid_http_node(
        fx.bob_file.public.opening_hex.clone(),
        fx.bob_file.public.claim_authority.clone(),
        Some(inst.clone()),
        fx.h_create + 1,
        19,
    );
    let noid_f2 = spawn_noid_http_node(
        fx.bob_file.public.opening_hex.clone(),
        fx.bob_file.public.claim_authority.clone(),
        Some(inst.clone()),
        fx.h_create + 1,
        19,
    );
    let sol_e1 = spawn_sol_http_node(fx.prog, fx.pd, None, None, 400, now_s, 1_000_000);
    let sol_e2 = spawn_sol_http_node(fx.prog, fx.pd, None, None, 400, now_s, 1_000_000);

    // Tick 1: fund observed -> NoidFunded.
    let (ok_t1, _, err_t1) = run_cli(
        &[
            "sol", "tick",
            "--swap", fx.bob_swap.to_str().unwrap(),
            "--noid-rpc", &noid_f1.url,
            "--noid-rpc-2", &noid_f2.url,
            "--sol-rpc", &sol_e1.url,
            "--sol-rpc-2", &sol_e2.url,
            "--write",
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok_t1, "tick 1 failed: {err_t1}");

    // Tick 2 after NOID finality (+18 blocks): LockSol ready!
    let tip_final = find_safe_tip_away_from_rotation(fx.h_create + 25, SolProfileName::SolDevnet);
    let noid_final_1 = spawn_noid_http_node(
        fx.bob_file.public.opening_hex.clone(),
        fx.bob_file.public.claim_authority.clone(),
        Some(inst.clone()),
        tip_final,
        19,
    );
    let noid_final_2 = spawn_noid_http_node(
        fx.bob_file.public.opening_hex.clone(),
        fx.bob_file.public.claim_authority.clone(),
        Some(inst),
        tip_final,
        19,
    );
    let (ok_t2, out_t2, err_t2) = run_cli(
        &[
            "sol", "tick",
            "--swap", fx.bob_swap.to_str().unwrap(),
            "--noid-rpc", &noid_final_1.url,
            "--noid-rpc-2", &noid_final_2.url,
            "--sol-rpc", &sol_e1.url,
            "--sol-rpc-2", &sol_e2.url,
            "--write",
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok_t2, "tick 2 failed: {err_t2}");
    let vt2: Value = serde_json::from_str(&out_t2).unwrap();
    assert_eq!(vt2["action"]["kind"], "lock_sol", "{out_t2}");
    let lock_id_hex = vt2["action"]["lock_id_hex"].as_str().unwrap().to_string();
    let timelock = vt2["action"]["timelock"].as_i64().unwrap();
    let lock_id: [u8; 32] = hex::decode(&lock_id_hex).unwrap().try_into().unwrap();
    let (escrow_pda, escrow_bump) = find_program_address(&[ESCROW_PDA_SEED, &lock_id], &fx.prog).unwrap();
    let escrow_b58 = pubkey_b58(&escrow_pda);

    // Clone pre-intent finalized NoidFunded file for Issue 2 tests below.
    let bob_preintent_swap = fx._dir.path().join("bob_preintent.swap.json");
    std::fs::copy(&fx.bob_swap, &bob_preintent_swap).unwrap();

    // Persist pending lock_sol intent before broadcasting init_lock.
    let (ok_int, _, err_int) = run_cli(
        &[
            "sol", "intent", "set",
            "--swap", fx.bob_swap.to_str().unwrap(),
            "--kind", "lock_sol",
            "--lock-id", &lock_id_hex,
            "--escrow-pda", &escrow_b58,
            "--timelock", &timelock.to_string(),
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok_int, "intent set failed: {err_int}");

    let open_lock = LockAccount {
        status: LockStatus::Open,
        escrow_bump,
        vault_bump: 0,
        lock_id,
        sender: fx.bob_sol,
        receiver: fx.alice_sol,
        mint: NATIVE_SOL_MINT,
        lock_addr: sol_poseidon2b::addr_raw(&fx.secret_bytes),
        amount: 5_000_000,
        timelock,
        rent_lamports: ESCROW_RENT_LAMPORTS,
        revealed_secret: [0u8; 32],
    };
    let sol_open_1 = spawn_sol_http_node(
        fx.prog,
        fx.pd,
        Some(escrow_pda),
        Some((open_lock.clone(), 5_000_000 + ESCROW_RENT_LAMPORTS)),
        510,
        now_s,
        1_000_000,
    );
    // Second RPC still returns null for escrow_pda (not caught up -> dual_node_issues non-empty).
    let sol_lagging_2 = spawn_sol_http_node(fx.prog, fx.pd, Some(escrow_pda), None, 505, now_s, 1_000_000);

    // Issue 1 regression: `sol tick --write` MUST NOT enter SolLocked or crash file.save()!
    let (ok_lag, out_lag, err_lag) = run_cli(
        &[
            "sol", "tick",
            "--swap", fx.bob_swap.to_str().unwrap(),
            "--noid-rpc", &noid_final_1.url,
            "--noid-rpc-2", &noid_final_2.url,
            "--sol-rpc", &sol_open_1.url,
            "--sol-rpc-2", &sol_lagging_2.url,
            "--write",
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok_lag, "sol tick --write crashed with lagging r2: {err_lag}");
    let v_lag: Value = serde_json::from_str(&out_lag).unwrap();
    assert_eq!(v_lag["action"]["kind"], "wait", "{out_lag}");
    assert_eq!(v_lag["next_phase"], "noid_funded", "{out_lag}");
    let bob_after_lag = SolSwapFile::load(&fx.bob_swap).unwrap();
    assert_eq!(bob_after_lag.phase, SolPhase::NoidFunded);
    assert_eq!(bob_after_lag.observed_lock_id, None);
    assert_eq!(bob_after_lag.pending_intent.as_ref().unwrap().kind, "lock_sol");

    // Once r2 catches up with the Open lock, `sol tick --write` promotes to SolLocked cleanly & clears lock_sol.
    let sol_open_2 = spawn_sol_http_node(
        fx.prog,
        fx.pd,
        Some(escrow_pda),
        Some((open_lock, 5_000_000 + ESCROW_RENT_LAMPORTS)),
        511,
        now_s,
        1_000_000,
    );
    let (ok_sync, out_sync, err_sync) = run_cli(
        &[
            "sol", "tick",
            "--swap", fx.bob_swap.to_str().unwrap(),
            "--noid-rpc", &noid_final_1.url,
            "--noid-rpc-2", &noid_final_2.url,
            "--sol-rpc", &sol_open_1.url,
            "--sol-rpc-2", &sol_open_2.url,
            "--write",
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok_sync, "synced sol tick --write failed: {err_sync}");
    let v_sync: Value = serde_json::from_str(&out_sync).unwrap();
    assert_eq!(v_sync["next_phase"], "sol_locked", "{out_sync}");
    let bob_after_sync = SolSwapFile::load(&fx.bob_swap).unwrap();
    assert_eq!(bob_after_sync.phase, SolPhase::SolLocked);
    assert_eq!(bob_after_sync.observed_lock_id.as_deref(), Some(lock_id_hex.as_str()));
    assert!(bob_after_sync.pending_intent.is_none());

    // Issue 2 regression: `--sol-genesis-hash` CLI validation & consensus checks.
    let custom_genesis = pubkey_b58(&[0xaa; 32]);
    let other_genesis = pubkey_b58(&[0xbb; 32]);

    // 2a. Forbidden on SolMainnet BEFORE any network calls.
    let mut mainnet_bob = fx.bob_file.clone();
    let m_gates = SolProfileName::SolMainnet.gates();
    let m_deadline = fx.h_create + m_gates.d_offset;
    let orig_opening = mainnet_bob.public.opening().unwrap();
    let m_opening = swap_cli::htlc_harness::try_compile_htlc_v2(
        orig_opening.claim_authority,
        orig_opening.claim_recipient,
        orig_opening.recovery_authority,
        m_deadline,
        mainnet_bob.public.max_fee_micronoid,
    )
    .unwrap();
    mainnet_bob.public.sol.profile = SolProfileName::SolMainnet;
    mainnet_bob.public.deadline_height = m_deadline;
    mainnet_bob.public.sol.program_id = "28uXQfRZ6XRRMDbet4XCPKvikuigLwxyz4uKLNucL1TW".into();
    mainnet_bob.public.w_a_s = m_gates.w_a_s;
    mainnet_bob.public.lock_by_height = m_gates.lock_by_height(m_deadline, m_gates.w_a_s);
    mainnet_bob.public.opening_hex = hex::encode(m_opening.to_bytes().unwrap());
    mainnet_bob.public.contract_root = m_opening.root().to_bech32();
    let mainnet_path = fx._dir.path().join("mainnet_genesis_test.swap.json");
    std::fs::write(&mainnet_path, serde_json::to_vec_pretty(&mainnet_bob).unwrap()).unwrap();
    let dead_port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let dead_url = format!("http://127.0.0.1:{dead_port}");
    let (ok_m_gh, _, err_m_gh) = run_cli(
        &[
            "sol", "tick",
            "--swap", mainnet_path.to_str().unwrap(),
            "--noid-rpc", &dead_url,
            "--noid-rpc-2", &dead_url,
            "--sol-rpc", &dead_url,
            "--sol-rpc-2", &dead_url,
            "--sol-genesis-hash", &custom_genesis,
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(!ok_m_gh);
    assert!(
        !err_m_gh.contains("127.0.0.1")
            && err_m_gh.contains(
                "--sol-genesis-hash is forbidden on sol-mainnet: Mainnet genesis hash is strictly pinned",
            ),
        "{err_m_gh}"
    );

    // 2b. Rejects invalid Base58 and duplicate --sol-genesis-hash before RPC calls.
    let (ok_bad, _, err_bad) = run_cli(
        &[
            "sol", "tick",
            "--swap", bob_preintent_swap.to_str().unwrap(),
            "--noid-rpc", &dead_url,
            "--sol-rpc", &dead_url,
            "--sol-genesis-hash", "not-valid-base58!",
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(!ok_bad);
    assert!(err_bad.contains("--sol-genesis-hash: invalid Base58"), "{err_bad}");

    let (ok_dup, _, err_dup) = run_cli(
        &[
            "sol", "tick",
            "--swap", bob_preintent_swap.to_str().unwrap(),
            "--noid-rpc", &dead_url,
            "--sol-rpc", &dead_url,
            "--sol-genesis-hash", &custom_genesis,
            "--sol-genesis-hash", &custom_genesis,
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(!ok_dup);
    assert!(err_dup.contains("at most one --sol-genesis-hash"), "{err_dup}");

    // 2c. Custom validator genesis hash: fails without flag, succeeds with explicit warning when matching,
    //     and blocks when second RPC disagrees on the overridden genesis hash.
    let sol_custom_1 = spawn_sol_http_node_with_genesis(
        fx.prog, fx.pd, None, None, 520, now_s, 1_000_000, &custom_genesis,
    );
    let sol_custom_2 = spawn_sol_http_node_with_genesis(
        fx.prog, fx.pd, None, None, 521, now_s, 1_000_000, &custom_genesis,
    );
    let sol_other_2 = spawn_sol_http_node_with_genesis(
        fx.prog, fx.pd, None, None, 521, now_s, 1_000_000, &other_genesis,
    );

    let (ok_no_gh, out_no_gh, err_no_gh) = run_cli(
        &[
            "sol", "tick",
            "--swap", bob_preintent_swap.to_str().unwrap(),
            "--noid-rpc", &noid_final_1.url,
            "--noid-rpc-2", &noid_final_2.url,
            "--sol-rpc", &sol_custom_1.url,
            "--sol-rpc-2", &sol_custom_2.url,
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok_no_gh, "{err_no_gh}");
    let v_no_gh: Value = serde_json::from_str(&out_no_gh).unwrap();
    assert_eq!(v_no_gh["action"]["kind"], "wait");
    assert!(
        v_no_gh["blockers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b.as_str().unwrap_or("").contains("genesis hash mismatch")),
        "{}",
        v_no_gh["blockers"]
    );

    let (ok_gh, out_gh, err_gh) = run_cli(
        &[
            "sol", "tick",
            "--swap", bob_preintent_swap.to_str().unwrap(),
            "--noid-rpc", &noid_final_1.url,
            "--noid-rpc-2", &noid_final_2.url,
            "--sol-rpc", &sol_custom_1.url,
            "--sol-rpc-2", &sol_custom_2.url,
            "--sol-genesis-hash", &custom_genesis,
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok_gh, "{err_gh}");
    let v_gh: Value = serde_json::from_str(&out_gh).unwrap();
    assert_eq!(v_gh["action"]["kind"], "lock_sol", "{out_gh}");
    assert!(
        v_gh["warnings"].as_array().unwrap().iter().any(|w| {
            let s = w.as_str().unwrap_or("");
            s.contains("overriding expected Devnet genesis hash with --sol-genesis-hash")
                && s.contains(&custom_genesis)
        }),
        "{}",
        v_gh["warnings"]
    );

    let (ok_mis_gh, out_mis_gh, err_mis_gh) = run_cli(
        &[
            "sol", "tick",
            "--swap", bob_preintent_swap.to_str().unwrap(),
            "--noid-rpc", &noid_final_1.url,
            "--noid-rpc-2", &noid_final_2.url,
            "--sol-rpc", &sol_custom_1.url,
            "--sol-rpc-2", &sol_other_2.url,
            "--sol-genesis-hash", &custom_genesis,
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok_mis_gh, "{err_mis_gh}");
    let v_mis_gh: Value = serde_json::from_str(&out_mis_gh).unwrap();
    assert_eq!(v_mis_gh["action"]["kind"], "wait", "{out_mis_gh}");
    assert!(
        v_mis_gh["blockers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b.as_str().unwrap_or("").contains("second Solana RPC genesis hash mismatch")),
        "{}",
        v_mis_gh["blockers"]
    );
}

#[test]
fn high_1_pending_intent_clearing_lost_close_sol_and_genesis_low7_guards() {
    let fx = setup_devnet_pair();
    let now_s = now_unix_s() as i64;
    let deadline = fx.bob_file.public.deadline_height;
    let lock_addr = sol_poseidon2b::addr_raw(&fx.secret_bytes);

    // ------------------------------------------------------------------
    // HIGH-1 Scenario 1: Bob in SolLocked holding `pending_intent = refund_sol`
    // -> Alice claims on Solana -> `sol tick --write` MUST clear `refund_sol`,
    //    transition to `SolClaimed`, and persist verified `revealed_secret_hex`!
    // ------------------------------------------------------------------
    let t1 = now_s + 1_200;
    let l1 = compute_lock_id(&fx.bob_sol, &fx.alice_sol, &NATIVE_SOL_MINT, 5_000_000, &lock_addr, t1);
    let l1_hex = hex::encode(l1);
    let (e1, e1_bump) = find_program_address(&[ESCROW_PDA_SEED, &l1], &fx.prog).unwrap();
    let e1_b58 = pubkey_b58(&e1);

    let bob_refund_intent_swap = fx._dir.path().join("bob_refund_intent.swap.json");
    {
        let mut bf = SolSwapFile::load(&fx.bob_swap).unwrap();
        bf.phase = SolPhase::SolLocked;
        bf.noid_funded_at_height = Some(fx.h_create + 1);
        bf.noid_funded_slot = Some((7, 42));
        bf.noid_funded_final = true;
        bf.observed_lock_id = Some(l1_hex.clone());
        bf.observed_timelock = Some(t1);
        bf.observed_escrow_pda = Some(e1_b58.clone());
        bf.set_pending_intent(swap_cli::sol_swapfile::SolPendingIntent {
            kind: "refund_sol".into(),
            lock_id_hex: l1_hex.clone(),
            escrow_pda: e1_b58.clone(),
            timelock: t1,
            created_at: now_s as u64,
            tx_signature: None,
        })
        .unwrap();
        bf.save(&bob_refund_intent_swap).unwrap();
    }

    let claim_tip = find_safe_tip_away_from_rotation(fx.h_create + 25, SolProfileName::SolDevnet);
    let inst = NoidInstance { slot_index: 7, creation_id: 42, amount_micronoid: 10_000_000 };
    let noid_open_1 = spawn_noid_http_node(
        fx.bob_file.public.opening_hex.clone(),
        fx.bob_file.public.claim_authority.clone(),
        Some(inst.clone()),
        claim_tip,
        19,
    );
    let noid_open_2 = spawn_noid_http_node(
        fx.bob_file.public.opening_hex.clone(),
        fx.bob_file.public.claim_authority.clone(),
        Some(inst.clone()),
        claim_tip,
        19,
    );

    let l1_claimed = LockAccount {
        status: LockStatus::Claimed,
        escrow_bump: e1_bump,
        vault_bump: 0,
        lock_id: l1,
        sender: fx.bob_sol,
        receiver: fx.alice_sol,
        mint: NATIVE_SOL_MINT,
        lock_addr,
        amount: 5_000_000,
        timelock: t1,
        rent_lamports: ESCROW_RENT_LAMPORTS,
        revealed_secret: fx.secret_bytes,
    };
    let sol_l1_claimed_1 = spawn_sol_http_node(
        fx.prog,
        fx.pd,
        Some(e1),
        Some((l1_claimed.clone(), ESCROW_RENT_LAMPORTS)),
        600,
        now_s,
        6_000_000,
    );
    let sol_l1_claimed_2 = spawn_sol_http_node(
        fx.prog,
        fx.pd,
        Some(e1),
        Some((l1_claimed, ESCROW_RENT_LAMPORTS)),
        601,
        now_s,
        6_000_000,
    );

    let (ok_r1, out_r1, err_r1) = run_cli(
        &[
            "sol", "tick",
            "--swap", bob_refund_intent_swap.to_str().unwrap(),
            "--noid-rpc", &noid_open_1.url,
            "--noid-rpc-2", &noid_open_2.url,
            "--sol-rpc", &sol_l1_claimed_1.url,
            "--sol-rpc-2", &sol_l1_claimed_2.url,
            "--write",
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok_r1, "SolLocked+refund_sol -> SolClaimed tick failed: {err_r1}");
    let vr1: Value = serde_json::from_str(&out_r1).unwrap();
    assert_eq!(vr1["next_phase"], "sol_claimed", "{out_r1}");
    assert_eq!(vr1["secret_learned"], true, "{out_r1}");
    let bob_after_r1 = SolSwapFile::load(&bob_refund_intent_swap).unwrap();
    assert_eq!(bob_after_r1.phase, SolPhase::SolClaimed);
    assert!(bob_after_r1.pending_intent.is_none());
    assert_eq!(
        bob_after_r1.verified_revealed_secret().unwrap(),
        Some(fx.secret_bytes)
    );

    // ------------------------------------------------------------------
    // HIGH-1 Scenario 2: Bob in SolClaimed holding `pending_intent = close_sol`
    // -> NOID refunded by Alice past deadline -> `sol tick --write` succeeds,
    //    transitions to `Lost`, and preserves `close_sol` for rent reclaim!
    // ------------------------------------------------------------------
    let (ok_cs, _, err_cs) = run_cli(
        &[
            "sol", "intent", "set",
            "--swap", bob_refund_intent_swap.to_str().unwrap(),
            "--kind", "close_sol",
            "--lock-id", &l1_hex,
            "--escrow-pda", &e1_b58,
            "--timelock", &t1.to_string(),
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok_cs, "close_sol intent set failed: {err_cs}");

    let noid_lost_obs = NoidObservation {
        observed_at: Some(now_s as u64),
        tip: deadline + 25,
        next_call_height: deadline + 26,
        tip_time: Some(now_s as u64),
        confirmed_tx: Some(swap_cli::watch::ConfirmedTx {
            txid: "dd".repeat(32),
            height: deadline,
        }),
        ..Default::default()
    };
    let noid_lost_1 = fx._dir.path().join("noid_lost_1.json");
    let noid_lost_2 = fx._dir.path().join("noid_lost_2.json");
    std::fs::write(&noid_lost_1, serde_json::to_vec_pretty(&noid_lost_obs).unwrap()).unwrap();
    std::fs::write(&noid_lost_2, serde_json::to_vec_pretty(&noid_lost_obs).unwrap()).unwrap();

    let (ok_lost, out_lost, err_lost) = run_cli(
        &[
            "sol", "tick",
            "--swap", bob_refund_intent_swap.to_str().unwrap(),
            "--noid-fixture", noid_lost_1.to_str().unwrap(),
            "--noid-fixture", noid_lost_2.to_str().unwrap(),
            "--sol-rpc", &sol_l1_claimed_1.url,
            "--sol-rpc-2", &sol_l1_claimed_2.url,
            "--write",
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok_lost, "SolClaimed+close_sol -> Lost tick failed: {err_lost}");
    let v_lost: Value = serde_json::from_str(&out_lost).unwrap();
    assert_eq!(v_lost["next_phase"], "lost", "{out_lost}");
    assert_eq!(v_lost["action"]["kind"], "lost", "{out_lost}");
    let bob_lost = SolSwapFile::load(&bob_refund_intent_swap).unwrap();
    assert_eq!(bob_lost.phase, SolPhase::Lost);
    assert_eq!(bob_lost.pending_intent.as_ref().unwrap().kind, "close_sol");

    // ------------------------------------------------------------------
    // HIGH-1 Scenario 3: Bob in NoidFunded (`public.sol.timelock == None`) holding
    // `pending_intent = lock_sol` for `(L1, T1)` -> matching `(L2, T2)` claimed on Solana
    // -> `sol tick --lock-id L2 --write` clears `lock_sol`, transitions to `SolClaimed`,
    //    records `(L2, T2)`, and persists `revealed_secret_hex`!
    // ------------------------------------------------------------------
    let t2 = t1 + 60;
    let l2 = compute_lock_id(&fx.bob_sol, &fx.alice_sol, &NATIVE_SOL_MINT, 5_000_000, &lock_addr, t2);
    let l2_hex = hex::encode(l2);
    assert_ne!(l1, l2);
    let (e2, e2_bump) = find_program_address(&[ESCROW_PDA_SEED, &l2], &fx.prog).unwrap();
    let e2_b58 = pubkey_b58(&e2);

    let bob_superseded_swap = fx._dir.path().join("bob_superseded_lock.swap.json");
    {
        let mut bf = SolSwapFile::load(&fx.bob_swap).unwrap();
        assert_eq!(bf.public.sol.timelock, None);
        bf.phase = SolPhase::NoidFunded;
        bf.noid_funded_at_height = Some(fx.h_create + 1);
        bf.noid_funded_slot = Some((7, 42));
        bf.noid_funded_final = true;
        bf.set_pending_intent(swap_cli::sol_swapfile::SolPendingIntent {
            kind: "lock_sol".into(),
            lock_id_hex: l1_hex,
            escrow_pda: e1_b58,
            timelock: t1,
            created_at: now_s as u64,
            tx_signature: None,
        })
        .unwrap();
        bf.save(&bob_superseded_swap).unwrap();
    }

    let l2_claimed = LockAccount {
        status: LockStatus::Claimed,
        escrow_bump: e2_bump,
        vault_bump: 0,
        lock_id: l2,
        sender: fx.bob_sol,
        receiver: fx.alice_sol,
        mint: NATIVE_SOL_MINT,
        lock_addr,
        amount: 5_000_000,
        timelock: t2,
        rent_lamports: ESCROW_RENT_LAMPORTS,
        revealed_secret: fx.secret_bytes,
    };
    let sol_l2_claimed_1 = spawn_sol_http_node(
        fx.prog,
        fx.pd,
        Some(e2),
        Some((l2_claimed.clone(), ESCROW_RENT_LAMPORTS)),
        610,
        now_s,
        6_000_000,
    );
    let sol_l2_claimed_2 = spawn_sol_http_node(
        fx.prog,
        fx.pd,
        Some(e2),
        Some((l2_claimed, ESCROW_RENT_LAMPORTS)),
        611,
        now_s,
        6_000_000,
    );

    let (ok_sup, out_sup, err_sup) = run_cli(
        &[
            "sol", "tick",
            "--swap", bob_superseded_swap.to_str().unwrap(),
            "--noid-rpc", &noid_open_1.url,
            "--noid-rpc-2", &noid_open_2.url,
            "--sol-rpc", &sol_l2_claimed_1.url,
            "--sol-rpc-2", &sol_l2_claimed_2.url,
            "--lock-id", &l2_hex,
            "--write",
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(ok_sup, "superseded lock_sol -> SolClaimed tick failed: {err_sup}");
    let v_sup: Value = serde_json::from_str(&out_sup).unwrap();
    assert_eq!(v_sup["next_phase"], "sol_claimed", "{out_sup}");
    assert_eq!(v_sup["secret_learned"], true, "{out_sup}");
    let bob_after_sup = SolSwapFile::load(&bob_superseded_swap).unwrap();
    assert_eq!(bob_after_sup.phase, SolPhase::SolClaimed);
    assert!(bob_after_sup.pending_intent.is_none());
    assert_eq!(bob_after_sup.observed_lock_id.as_deref(), Some(l2_hex.as_str()));
    assert_eq!(bob_after_sup.observed_timelock, Some(t2));
    assert_eq!(bob_after_sup.observed_escrow_pda.as_deref(), Some(e2_b58.as_str()));
    assert_eq!(
        bob_after_sup.verified_revealed_secret().unwrap(),
        Some(fx.secret_bytes)
    );

    // ------------------------------------------------------------------
    // MEDIUM-3 CLI: MAINNET_GENESIS_HASH forbidden on non-mainnet `--sol-genesis-hash` before RPC!
    // ------------------------------------------------------------------
    let dead_port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let dead_url = format!("http://127.0.0.1:{dead_port}");
    let (ok_mm, _, err_mm) = run_cli(
        &[
            "sol", "tick",
            "--swap", fx.bob_swap.to_str().unwrap(),
            "--noid-rpc", &dead_url,
            "--sol-rpc", &dead_url,
            "--sol-genesis-hash", swap_cli::sol_params::MAINNET_GENESIS_HASH,
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(!ok_mm);
    assert!(
        err_mm.contains("--sol-genesis-hash cannot be set to MAINNET_GENESIS_HASH on non-mainnet profiles"),
        "{err_mm}"
    );

    // ------------------------------------------------------------------
    // LOW-7 CLI: 1 honest rejection + 1 spoofed `"already admitted"` on `sol claim --submit`
    // MUST fail (`submitted: false`) with `maybe_sent: true` and `MAY HAVE BEEN SENT` warning!
    // ------------------------------------------------------------------
    let inst_c = NoidInstance { slot_index: 7, creation_id: 42, amount_micronoid: 10_000_000 };
    let active_auth = fx.bob_file.public.claim_authority.clone();
    let spawn_submit_node = |reject_mode: bool| {
        let auth_c = active_auth.clone();
        let inst_inner = inst_c.clone();
        let anchor = hex::encode([0x42u8; 32]);
        MockNode::spawn(move |method, _| match method {
            "paranoid_blockCount" => Ok(json!(claim_tip)),
            "paranoid_getEpochAnchor" => Ok(json!(anchor)),
            "paranoid_estimateFeeDetailed" => Ok(json!({"fee_micronoid": 6_000})),
            "paranoid_getMempoolStats" => Ok(json!({"fee_floor": 5_800})),
            "paranoid_getBlockHeader" => Ok(json!({"height": claim_tip, "timestamp": now_unix_s()})),
            "paranoid_getObjectInstances" => Ok(json!({
                "height": claim_tip,
                "slots": [{
                    "slot_index": inst_inner.slot_index,
                    "value": inst_inner.amount_micronoid,
                    "creation_id": inst_inner.creation_id,
                    "owner": "",
                    "empty": false
                }],
                "next_slot": null
            })),
            "paranoid_getObjectStatus" => Ok(json!({
                "matches_opening": true,
                "active_authority": auth_c,
                "tip_height": claim_tip,
                "slot": {
                    "slot_index": inst_inner.slot_index,
                    "value": inst_inner.amount_micronoid,
                    "creation_id": inst_inner.creation_id,
                    "owner": "",
                    "empty": false
                }
            })),
            "paranoid_getMempoolInfo" => Ok(json!({"txs": []})),
            "paranoid_getTx" => Ok(Value::Null),
            "paranoid_getSlotHintsSalted" => Ok(json!([21])),
            "paranoid_submitTxIntent" => {
                if reject_mode {
                    Err(RpcError::Remote {
                        code: -32000,
                        message: "SlotConflict".into(),
                    })
                } else {
                    Err(RpcError::Remote {
                        code: -32000,
                        message: "Already Admitted: TxBodyHash(spoof)".into(),
                    })
                }
            }
            other => Err(RpcError::Remote {
                code: -32601,
                message: format!("Method not found: {other}"),
            }),
        })
    };
    let honest_reject_node = spawn_submit_node(true);
    let spoof_admitted_node = spawn_submit_node(false);

    let (ok_low7, out_low7, _) = run_cli(
        &[
            "sol", "claim",
            "--swap", bob_superseded_swap.to_str().unwrap(),
            "--noid-rpc", &honest_reject_node.url,
            "--submit-rpc", &spoof_admitted_node.url,
            "--submit",
        ],
        None,
        &[],
        &fx.bob_home,
    );
    assert!(!ok_low7, "spoofed already admitted + honest rejection must fail closed");
    let v_low7: Value = serde_json::from_str(&out_low7).unwrap();
    assert_eq!(v_low7["submitted"], false, "{out_low7}");
    assert_eq!(v_low7["maybe_sent"], true, "{out_low7}");
    assert!(
        v_low7["warnings"]
            .as_array()
            .unwrap()
            .iter()
            .any(|w| w.as_str().unwrap_or("").contains("MAY HAVE BEEN SENT")),
        "{}",
        v_low7["warnings"]
    );
}
