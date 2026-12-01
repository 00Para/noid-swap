//! End-to-end subprocess integration tests for `swap-cli sol <subcommand>`.

use std::io::Write as _;
use std::path::Path;
use std::process::{Command, Stdio};

use serde_json::{json, Value};
use sol_htlc::constants::{
    encode_base58_32, BPF_LOADER_UPGRADEABLE_ID, ESCROW_PDA_SEED, NATIVE_SOL_MINT,
};
use sol_htlc::crypto::{compute_lock_id, find_program_address};
use sol_htlc::state::{LockAccount, LockStatus};
use swap_cli::params::TRIAL_START_HEIGHT;
use swap_cli::sol_params::{DEVNET_GENESIS_HASH, ESCROW_RENT_LAMPORTS};
use swap_cli::sol_swapfile::{SolPhase, SolSwapFile};
use swap_cli::solkey::pubkey_b58;
use swap_cli::watch::sol::encode_base64;
use swap_cli::watch::{NoidInstance, NoidInstanceStatus, NoidObservation};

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
        child.stdin.as_mut().unwrap().write_all(data).unwrap();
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
        assert_eq!(v["pinned_program_id"], Value::Null);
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
    assert!(stderr.contains("FAIL-CLOSED"), "{stderr}");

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
