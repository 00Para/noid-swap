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
use swap_cli::sol_params::{SolProfileName, DEVNET_GENESIS_HASH, ESCROW_RENT_LAMPORTS};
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
        "getGenesisHash" => Ok(json!(DEVNET_GENESIS_HASH)),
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

    // 1. `sol claim` refuses when `revealed_secret_hex` is missing on Bob's swap file
    let (ok, _, stderr) = run_cli(
        &[
            "sol", "claim",
            "--swap", bob_swap.to_str().unwrap(),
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

    // 9. Populate Bob's verified secret and test fee mismatch, --to mismatch, expired deadline, and T6 rotation guard!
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
    bob_with_sec.record_revealed_secret(&secret_bytes).unwrap();
    bob_with_sec.save(&bob_swap).unwrap();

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
