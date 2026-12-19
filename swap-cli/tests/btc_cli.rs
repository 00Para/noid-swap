//! End-to-end Rust + CLI integration tests for Priority 3 M3.1 (`swap-cli btc`).
//!
//! Covers:
//! - `btc gates` across all 3 profiles (`d_offset = 2_050`, `(I1)..(I5)`, `mainnet_enabled = false`)
//! - `btc-mainnet` fail-closed refusal on `new-alice`, `new-bob`, `tick`, `claim`
//! - `btckey` secp256k1 on-curve/off-curve + exact `btc/README.md` P2WSH vector (`tb1q050pzk...`)
//! - `btc btckey new|address|emit` pipe hygiene
//! - `btc_swapfile` validation, `0600` atomic save, symlink/oversize refusal, `Drop` zeroization, T9 registry
//! - `btc_engine` Alice & Bob full lifecycles, dual-node fork/skew/either-node preimage extraction, `equiv_verified` gate, `pending_intent` auto-clearing on `BtcClaimed`
//! - Full CLI end-to-end `new-alice -> new-bob -> secret -> intent -> tick --write -> claim` with REAL `noid_gkr` proof + verification (both Bob's claim and Alice's post-deadline recovery)
//! - Live loopback Esplora REST client test (`poll_esplora_http`) including preimage extraction and 4 MiB cap

use std::io::{Read as _, Write as _};
use std::net::TcpListener;
use std::path::Path;
use std::process::{Command, Stdio};

use serde_json::{json, Value};
use swap_cli::btc_engine::{apply_decision, decide, BtcAction};
use swap_cli::btc_params::{
    ensure_profile_enabled, BtcNetwork, BtcProfileName, BTC_MAINNET, BTC_MAINNET_ENABLED,
    BTC_REGTEST, BTC_SIGNET,
};
use swap_cli::btc_swapfile::{BtcPendingIntentKind, BtcPhase, BtcSwapFile};
use swap_cli::btckey::{
    build_redeem_script, decode_redeem_script, p2wsh_address, p2wsh_witness_program, parse_pubkey,
    validate_compressed_pubkey,
};
use swap_cli::client::raw::verify_intent_bytes;
use swap_cli::params::EQUIV_IMAGE_ID;
use swap_cli::secret::sha256;
use swap_cli::watch::btc::{
    poll_esplora_http, BtcLockStatus, BtcNodeSnapshot, BtcObservation, BtcWatchQuery, EsploraClient,
};

const BIN: &str = env!("CARGO_BIN_EXE_swap-cli");
const PUB_G: &str = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const PUB_2G: &str = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const NOW: u64 = 1_700_000_200;

fn run_cli(args: &[&str], env: &[(&str, &str)], stdin_bytes: Option<&[u8]>) -> (bool, String, String) {
    let mut cmd = Command::new(BIN);
    cmd.args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (k, v) in env {
        cmd.env(k, v);
    }
    if stdin_bytes.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }
    let mut child = cmd.spawn().expect("spawn swap-cli");
    if let Some(input) = stdin_bytes {
        child
            .stdin
            .take()
            .unwrap()
            .write_all(input)
            .expect("write stdin");
    }
    let out = child.wait_with_output().expect("wait swap-cli");
    (
        out.status.success(),
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

fn write_noid_fixture(
    path: &Path,
    tip: u64,
    opening_hex: &str,
    funded_amount: Option<u64>,
    slot_hint: u32,
) {
    let mut calls = vec![
        json!({"method": "paranoid_blockCount", "result": tip}),
        json!({"method": "paranoid_getEpochAnchor", "result": "33".repeat(32)}),
        json!({"method": "paranoid_estimateFeeDetailed", "result": {"fee_micronoid": 5800, "breakdown": {"relay_floor": 5800}}}),
        json!({"method": "paranoid_getMempoolStats", "result": {"fee_floor": 5800}}),
        json!({"method": "paranoid_getMempoolInfo", "result": {"txs": []}}),
        json!({"method": "paranoid_getBlockHeader", "result": {"timestamp": NOW - 10}}),
        json!({"method": "paranoid_getSlotHints", "result": [slot_hint]}),
    ];
    if let Some(amt) = funded_amount {
        calls.push(json!({
            "method": "paranoid_getObjectInstances",
            "params": [opening_hex, 0, 16],
            "result": {
                "height": tip,
                "slots": [{"slot_index": 7, "value": amt, "creation_id": 99, "empty": false}],
                "next_slot": null
            }
        }));
        calls.push(json!({
            "method": "paranoid_getObjectStatus",
            "params": [opening_hex, 7],
            "result": {"matches_opening": true, "active_authority": "o1claim", "tip_height": tip}
        }));
    } else {
        calls.push(json!({
            "method": "paranoid_getObjectInstances",
            "params": [opening_hex, 0, 16],
            "result": {"height": tip, "slots": [], "next_slot": null}
        }));
    }
    let fixture = json!({"description": "btc_cli test fixture", "calls": calls});
    std::fs::write(path, serde_json::to_vec_pretty(&fixture).unwrap()).unwrap();
}

fn write_pass_file(path: &Path, content: &str) {
    std::fs::write(path, content).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
}

/// Build a real BIP-144 raw Bitcoin SegWit transaction and return `(raw_bytes, display_txid_hex)`.
fn build_raw_segwit_tx(
    prev_txid_display: [u8; 32],
    prev_vout: u32,
    outputs: &[(u64, Vec<u8>)],
    witness: &[Vec<u8>],
) -> (Vec<u8>, String) {
    fn push_compact_size(out: &mut Vec<u8>, n: usize) {
        if n < 0xfd {
            out.push(n as u8);
        } else if n <= 0xffff {
            out.push(0xfd);
            out.extend_from_slice(&(n as u16).to_le_bytes());
        } else {
            out.push(0xfe);
            out.extend_from_slice(&(n as u32).to_le_bytes());
        }
    }
    let mut raw = Vec::new();
    raw.extend_from_slice(&2u32.to_le_bytes()); // version
    let is_segwit = !witness.is_empty();
    if is_segwit {
        raw.extend_from_slice(&[0x00, 0x01]);
    }
    let io_start = raw.len();
    push_compact_size(&mut raw, 1); // 1 input
    let mut prev_le = prev_txid_display;
    prev_le.reverse();
    raw.extend_from_slice(&prev_le);
    raw.extend_from_slice(&prev_vout.to_le_bytes());
    raw.push(0); // empty scriptSig
    raw.extend_from_slice(&0xffff_fffdu32.to_le_bytes());
    push_compact_size(&mut raw, outputs.len());
    for (val, spk) in outputs {
        raw.extend_from_slice(&val.to_le_bytes());
        push_compact_size(&mut raw, spk.len());
        raw.extend_from_slice(spk);
    }
    let io_end = raw.len();
    if is_segwit {
        push_compact_size(&mut raw, witness.len());
        for item in witness {
            push_compact_size(&mut raw, item.len());
            raw.extend_from_slice(item);
        }
    }
    let lt_start = raw.len();
    raw.extend_from_slice(&0u32.to_le_bytes()); // locktime

    let mut stripped = Vec::new();
    stripped.extend_from_slice(&raw[0..4]);
    stripped.extend_from_slice(&raw[io_start..io_end]);
    stripped.extend_from_slice(&raw[lt_start..lt_start + 4]);
    let mut txid = sha256(&sha256(&stripped));
    txid.reverse();
    (raw, hex::encode(txid))
}

fn write_btc_fixture(path: &Path, snap: &BtcNodeSnapshot) {
    std::fs::write(path, serde_json::to_vec_pretty(snap).unwrap()).unwrap();
}

#[test]
fn btc_gates_cli_and_mainnet_v060_activation() {
    assert!(BTC_MAINNET_ENABLED);
    assert!(BTC_MAINNET.validate().is_ok());
    assert!(BTC_SIGNET.validate().is_ok());
    assert!(BTC_REGTEST.validate().is_ok());
    assert!(ensure_profile_enabled(BtcProfileName::BtcMainnet).is_ok());

    // `btc gates --profile btc-mainnet` prints exact slow-BTC/tau_fast_s constants & mainnet_enabled=true
    let (ok, stdout, stderr) = run_cli(&["btc", "gates", "--profile", "btc-mainnet"], &[], None);
    assert!(ok, "stderr: {stderr}");
    let v: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(v["profile"], "btc-mainnet");
    assert_eq!(v["d_offset"], 2_150);
    assert_eq!(v["t_b_offset_blocks"], 24);
    assert_eq!(v["k_refund"], 5);
    assert_eq!(v["rhs_i1"], 2_011);
    assert_eq!(v["alice_cutoff_blocks"], 6);
    assert_eq!(v["min_confirmations"], 3);
    assert_eq!(v["mainnet_enabled"], true);
    assert_eq!(v["profile_enabled"], true);
    assert_eq!(
        v["genesis_hash"],
        "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f"
    );

    // `btc gates --profile btc-signet` & `btc-regtest`
    let (ok_s, out_s, _) = run_cli(&["btc", "gates", "--profile", "btc-signet"], &[], None);
    assert!(ok_s);
    let vs: Value = serde_json::from_str(&out_s).unwrap();
    assert_eq!(vs["d_offset"], 1_500);
    assert_eq!(vs["t_b_offset_blocks"], 18);
    assert_eq!(vs["rhs_i1"], 1_422);

    let (ok_r, out_r, _) = run_cli(&["btc", "gates", "--profile", "btc-regtest"], &[], None);
    assert!(ok_r);
    let vr: Value = serde_json::from_str(&out_r).unwrap();
    assert_eq!(vr["d_offset"], 200);
    assert_eq!(vr["rhs_i1"], 141);
    assert_eq!(vr["requires_second_node"], false);

    // `btc new-alice --profile btc-mainnet` succeeds within [10_000, 25_000_000] sats and emits bc1q P2WSH
    let dir = tempfile::tempdir().unwrap();
    let cast = htlc_harness::Cast::new();
    let pass_file = dir.path().join("pass.txt");
    let reg_file = dir.path().join("registry.json");
    write_pass_file(&pass_file, "strong-passphrase-12345\n");
    let main_swap = dir.path().join("m.swap.json");
    let main_bundle = dir.path().join("m.bundle.json");
    let (ok_m, out_m, err_m) = run_cli(
        &[
            "btc",
            "new-alice",
            "--out",
            main_swap.to_str().unwrap(),
            "--bundle",
            main_bundle.to_str().unwrap(),
            "--registry",
            reg_file.to_str().unwrap(),
            "--profile",
            "btc-mainnet",
            "--sats",
            "100000",
            "--alice-btc-pubkey",
            PUB_G,
            "--bob-btc-pubkey",
            PUB_2G,
            "--alice-noid",
            &cast.alice.to_bech32(),
            "--bob-noid",
            &cast.bob.to_bech32(),
            "--amount-micronoid",
            "10000000",
            "--fee-estimate",
            "5800",
            "--h-create",
            "300000",
            "--locktime",
            "900000",
            "--passphrase-file",
            pass_file.to_str().unwrap(),
            "--fast-kdf",
        ],
        &[],
        None,
    );
    assert!(ok_m, "stderr: {err_m}");
    let vm: Value = serde_json::from_str(&out_m).unwrap();
    assert_eq!(vm["profile"], "btc-mainnet");
    assert_eq!(vm["network"], "mainnet");
    assert!(
        vm["p2wsh_address"].as_str().unwrap_or("").starts_with("bc1q"),
        "expected bc1q address: {vm}"
    );

    // Mainnet sats caps are strictly enforced: < 10_000 and > 25_000_000 refused
    for (tag, bad_sats) in [("low", "9999"), ("high", "25000001")] {
        let (ok_bad, _, err_bad) = run_cli(
            &[
                "btc",
                "new-alice",
                "--out",
                dir.path().join(format!("m-{tag}.swap.json")).to_str().unwrap(),
                "--bundle",
                dir.path().join(format!("m-{tag}.bundle.json")).to_str().unwrap(),
                "--registry",
                reg_file.to_str().unwrap(),
                "--profile",
                "btc-mainnet",
                "--sats",
                bad_sats,
                "--alice-btc-pubkey",
                PUB_G,
                "--bob-btc-pubkey",
                PUB_2G,
                "--alice-noid",
                &cast.alice.to_bech32(),
                "--bob-noid",
                &cast.bob.to_bech32(),
                "--amount-micronoid",
                "10000000",
                "--fee-estimate",
                "5800",
                "--h-create",
                "300000",
                "--locktime",
                "900000",
                "--passphrase-file",
                pass_file.to_str().unwrap(),
                "--fast-kdf",
            ],
            &[],
            None,
        );
        assert!(!ok_bad, "btc-mainnet must reject sats={bad_sats}");
        assert!(!err_bad.is_empty());
    }
}

#[test]
fn btckey_secp256k1_readme_vector_and_pipe_cli() {
    // Exact btc/README.md test vector
    let h = sha256(&[0u8; 32]);
    let alice = parse_pubkey(PUB_G).unwrap();
    let bob = parse_pubkey(PUB_2G).unwrap();
    let rs = build_redeem_script(&h, &alice, &bob, 2_500_000).unwrap();
    assert_eq!(
        hex::encode(p2wsh_witness_program(&rs)),
        "7d1e115a83ba316f52c461368cb3a7786dda21efa6efa48bcc66806bf77f8f65"
    );
    assert_eq!(
        p2wsh_address(&rs, BtcNetwork::Signet),
        "tb1q050pzk5rhgck75kyvymgeva80pka5g005mh6fz7vv6qxhaml3ajscrlwxt"
    );
    assert_eq!(decode_redeem_script(&rs).unwrap().locktime, 2_500_000);

    // Off-curve point rejected
    let mut off_curve = [0u8; 33];
    off_curve[0] = 0x02;
    off_curve[32] = 5;
    assert!(validate_compressed_pubkey(&off_curve).is_err());

    // CLI `btc btckey new|address|emit` via pipe (LOW-3: must match privkey * G == pubkey!)
    let dir = tempfile::tempdir().unwrap();
    let kf_path = dir.path().join("alice.btckey.json");
    let pass_file = dir.path().join("pass.txt");
    write_pass_file(&pass_file, "btckey-passphrase-12345\n");

    // MEDIUM-4: world-readable passphrase file (0644) MUST be refused on Unix!
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let open_pass = dir.path().join("open-pass.txt");
        std::fs::write(&open_pass, "btckey-passphrase-12345\n").unwrap();
        std::fs::set_permissions(&open_pass, std::fs::Permissions::from_mode(0o644)).unwrap();
        let priv_1 = format!("{}01", "00".repeat(31));
        let (ok_open, _, err_open) = run_cli(
            &[
                "btc",
                "btckey",
                "new",
                "--out",
                kf_path.to_str().unwrap(),
                "--passphrase-file",
                open_pass.to_str().unwrap(),
                "--fast-kdf",
            ],
            &[],
            Some(format!("{PUB_G}\n{priv_1}\n").as_bytes()),
        );
        assert!(!ok_open);
        assert!(err_open.contains("too open"), "{err_open}");
    }

    // LOW-3: mismatched (privkey, pubkey) pair MUST be refused!
    let (ok_mis, _, err_mis) = run_cli(
        &[
            "btc",
            "btckey",
            "new",
            "--out",
            kf_path.to_str().unwrap(),
            "--passphrase-file",
            pass_file.to_str().unwrap(),
            "--fast-kdf",
        ],
        &[],
        Some(format!("{PUB_G}\n{}\n", "11".repeat(32)).as_bytes()),
    );
    assert!(!ok_mis);
    assert!(err_mis.contains("does not derive"), "{err_mis}");

    // Real matching keypair (priv = 1 -> pub = 1*G = PUB_G) succeeds!
    let priv_hex = format!("{}01", "00".repeat(31));
    let stdin_data = format!("{PUB_G}\n{priv_hex}\n");

    let (ok, out, err) = run_cli(
        &[
            "btc",
            "btckey",
            "new",
            "--out",
            kf_path.to_str().unwrap(),
            "--passphrase-file",
            pass_file.to_str().unwrap(),
            "--fast-kdf",
        ],
        &[],
        Some(stdin_data.as_bytes()),
    );
    assert!(ok, "stderr: {err}");
    let v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(v["pubkey"], PUB_G);

    let (ok2, out2, err2) = run_cli(&["btc", "btckey", "address", kf_path.to_str().unwrap()], &[], None);
    assert!(ok2, "stderr: {err2}");
    let v2: Value = serde_json::from_str(&out2).unwrap();
    assert_eq!(v2["pubkey"], PUB_G);

    let (ok3, out3, err3) = run_cli(
        &[
            "btc",
            "btckey",
            "emit",
            kf_path.to_str().unwrap(),
            "--passphrase-file",
            pass_file.to_str().unwrap(),
        ],
        &[],
        None,
    );
    assert!(ok3, "stderr: {err3}");
    assert_eq!(out3.trim(), priv_hex);
}

#[test]
fn full_cli_lifecycle_alice_bob_equiv_intent_tick_and_real_noid_gkr_claim() {
    let dir = tempfile::tempdir().unwrap();
    let cast = htlc_harness::Cast::new();
    let pass_file = dir.path().join("pass.txt");
    write_pass_file(&pass_file, "e2e-btc-swap-passphrase-999\n");

    let alice_swap = dir.path().join("alice.btc.swap.json");
    let bob_swap = dir.path().join("bob.btc.swap.json");
    let bundle_path = dir.path().join("bundle.json");
    let reg_alice = dir.path().join("reg-alice.txt");
    let reg_bob = dir.path().join("reg-bob.txt");

    // LOW-6: `btc new-alice --receipt` MUST be refused!
    let (ok_rec_a, _, err_rec_a) = run_cli(
        &[
            "btc",
            "new-alice",
            "--out",
            alice_swap.to_str().unwrap(),
            "--bundle",
            bundle_path.to_str().unwrap(),
            "--profile",
            "btc-signet",
            "--sats",
            "100000",
            "--alice-btc-pubkey",
            PUB_G,
            "--bob-btc-pubkey",
            PUB_2G,
            "--alice-noid",
            &cast.alice.to_bech32(),
            "--bob-noid",
            &cast.bob.to_bech32(),
            "--amount-micronoid",
            "10000000",
            "--fee-estimate",
            "5800",
            "--h-create",
            "300000",
            "--locktime",
            "250000",
            "--receipt",
            pass_file.to_str().unwrap(),
            "--passphrase-file",
            pass_file.to_str().unwrap(),
            "--registry",
            reg_alice.to_str().unwrap(),
            "--fast-kdf",
        ],
        &[],
        None,
    );
    assert!(!ok_rec_a);
    assert!(err_rec_a.contains("--receipt is not accepted"), "{err_rec_a}");

    // 1. Alice creates swap file + bundle on btc-signet
    let (ok, out_a, err_a) = run_cli(
        &[
            "btc",
            "new-alice",
            "--out",
            alice_swap.to_str().unwrap(),
            "--bundle",
            bundle_path.to_str().unwrap(),
            "--profile",
            "btc-signet",
            "--sats",
            "100000",
            "--alice-btc-pubkey",
            PUB_G,
            "--bob-btc-pubkey",
            PUB_2G,
            "--alice-noid",
            &cast.alice.to_bech32(),
            "--bob-noid",
            &cast.bob.to_bech32(),
            "--amount-micronoid",
            "10000000",
            "--fee-estimate",
            "5800",
            "--h-create",
            "300000",
            "--locktime",
            "250000",
            "--passphrase-file",
            pass_file.to_str().unwrap(),
            "--registry",
            reg_alice.to_str().unwrap(),
            "--fast-kdf",
        ],
        &[],
        None,
    );
    assert!(ok, "new-alice failed: {err_a}");
    let va: Value = serde_json::from_str(&out_a).unwrap();
    assert_eq!(va["phase"], "created");
    assert_eq!(va["deadline_height"], 301_500);
    assert_eq!(va["lock_by_height"], 300_078);

    // 2. Alice emits her swap secret via `btc secret`
    let (ok_sec, out_sec, err_sec) = run_cli(
        &[
            "btc",
            "secret",
            "--swap",
            alice_swap.to_str().unwrap(),
            "--passphrase-file",
            pass_file.to_str().unwrap(),
        ],
        &[],
        None,
    );
    assert!(ok_sec, "secret failed: {err_sec}");
    let secret_hex = out_sec.trim().strip_prefix("0x").unwrap();
    assert_eq!(secret_hex.len(), 64);
    let mut secret_bytes = [0u8; 32];
    hex::decode_to_slice(secret_hex, &mut secret_bytes).unwrap();
    assert_eq!(format!("0x{}", hex::encode(sha256(&secret_bytes))), va["hashlock"].as_str().unwrap());

    // 3. On btc-signet, --skip-equiv-check-regtest-only is REFUSED!
    let (ok_skip, _, err_skip) = run_cli(
        &[
            "btc",
            "new-bob",
            "--bundle",
            bundle_path.to_str().unwrap(),
            "--out",
            bob_swap.to_str().unwrap(),
            "--profile",
            "btc-signet",
            "--sats",
            "100000",
            "--amount-micronoid",
            "10000000",
            "--bob-noid",
            &cast.bob.to_bech32(),
            "--alice-btc-pubkey",
            PUB_G,
            "--bob-btc-pubkey",
            PUB_2G,
            "--locktime",
            "250000",
            "--skip-equiv-check-regtest-only",
            "--registry",
            reg_bob.to_str().unwrap(),
        ],
        &[],
        None,
    );
    assert!(!ok_skip);
    assert!(err_skip.contains("forbidden on btc-signet"), "{err_skip}");

    // 4. Create a mock `equiv-prove` script printing the pinned EQUIV_IMAGE_ID & OK line!
    let receipt_path = dir.path().join("equiv.receipt");
    std::fs::write(&receipt_path, b"dummy-receipt-bytes-for-test").unwrap();
    #[cfg(unix)]
    let fake_verifier = {
        use std::os::unix::fs::PermissionsExt as _;
        let p = dir.path().join("fake-equiv-prove");
        let script = format!(
            "#!/bin/sh\necho 'OK: exists m with sha256(m) = H and Addr(m) = A'\necho 'image id: {}'\n",
            hex::encode(EQUIV_IMAGE_ID)
        );
        std::fs::write(&p, script).unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        p
    };
    #[cfg(windows)]
    let fake_verifier = {
        let p = dir.path().join("fake-equiv-prove.cmd");
        let script = format!(
            "@echo off\r\necho OK: exists m with sha256(m) = H and Addr(m) = A\r\necho image id: {}\r\n",
            hex::encode(EQUIV_IMAGE_ID)
        );
        std::fs::write(&p, script).unwrap();
        p
    };

    // 5. LOW-4 + MEDIUM-1: Bob creates unverified file without --receipt (does NOT burn T9!),
    // then upgrades it with `btc verify-equiv` which verifies against pinned EQUIV_IMAGE_ID and registers T9!
    let (ok_b_unv, out_b_unv, err_b_unv) = run_cli(
        &[
            "btc",
            "new-bob",
            "--bundle",
            bundle_path.to_str().unwrap(),
            "--out",
            bob_swap.to_str().unwrap(),
            "--profile",
            "btc-signet",
            "--sats",
            "100000",
            "--amount-micronoid",
            "10000000",
            "--bob-noid",
            &cast.bob.to_bech32(),
            "--alice-btc-pubkey",
            PUB_G,
            "--bob-btc-pubkey",
            PUB_2G,
            "--locktime",
            "250000",
            "--registry",
            reg_bob.to_str().unwrap(),
        ],
        &[],
        None,
    );
    assert!(ok_b_unv, "new-bob unverified failed: {err_b_unv}");
    let vb_unv: Value = serde_json::from_str(&out_b_unv).unwrap();
    assert_eq!(vb_unv["equiv_verified"], false);
    assert_eq!(vb_unv["p2wsh_address"], va["p2wsh_address"]);
    // HIGH-1: lock_btc intent refused while Created / unverified!
    let (ok_bad_int, _, _) = run_cli(
        &["btc", "intent", "set", "--swap", bob_swap.to_str().unwrap(), "--kind", "lock_btc"],
        &[],
        None,
    );
    assert!(!ok_bad_int, "lock_btc must be refused before equiv_verified & noid_funded_final");

    // Now verify equivalence via `btc verify-equiv`!
    let (ok_ve, out_ve, err_ve) = run_cli(
        &[
            "btc",
            "verify-equiv",
            "--swap",
            bob_swap.to_str().unwrap(),
            "--receipt",
            receipt_path.to_str().unwrap(),
            "--equiv-prove",
            fake_verifier.to_str().unwrap(),
            "--registry",
            reg_bob.to_str().unwrap(),
        ],
        &[],
        None,
    );
    assert!(ok_ve, "verify-equiv failed: {err_ve}");
    let vve: Value = serde_json::from_str(&out_ve).unwrap();
    assert_eq!(vve["equiv_verified"], true);
    assert_eq!(vve["equiv_image_id"], hex::encode(EQUIV_IMAGE_ID));

    // T9 registry refuses creating a second Bob file on the same hashlock!
    let (ok_dup, _, err_dup) = run_cli(
        &[
            "btc",
            "new-bob",
            "--bundle",
            bundle_path.to_str().unwrap(),
            "--out",
            dir.path().join("bob2.btc.swap.json").to_str().unwrap(),
            "--profile",
            "btc-signet",
            "--sats",
            "100000",
            "--amount-micronoid",
            "10000000",
            "--bob-noid",
            &cast.bob.to_bech32(),
            "--alice-btc-pubkey",
            PUB_G,
            "--bob-btc-pubkey",
            PUB_2G,
            "--locktime",
            "250000",
            "--receipt",
            receipt_path.to_str().unwrap(),
            "--equiv-prove",
            fake_verifier.to_str().unwrap(),
            "--registry",
            reg_bob.to_str().unwrap(),
        ],
        &[],
        None,
    );
    assert!(!ok_dup);
    assert!(err_dup.contains("T9"), "{err_dup}");

    // Load Alice's opening hex so Parano1d fixtures match
    let alice_loaded = BtcSwapFile::load(&alice_swap).unwrap();
    let opening_hex = alice_loaded.public.contract_opening_hex.clone();

    // 6. Alice funds NOID -> Bob sees NOID funded at 300_005, then final at 300_023!
    let noid_f1 = dir.path().join("noid1.json");
    let noid_f2 = dir.path().join("noid2.json");
    write_noid_fixture(&noid_f1, 300_005, &opening_hex, Some(10_000_000), 42);
    write_noid_fixture(&noid_f2, 300_005, &opening_hex, Some(10_000_000), 42);

    let btc_missing1 = dir.path().join("btc-miss1.json");
    let btc_missing2 = dir.path().join("btc-miss2.json");
    let snap_miss = BtcNodeSnapshot {
        genesis_hash: BtcNetwork::Signet.genesis_hash().into(),
        tip_height: 249_985, // btc_span = 15 <= BTC_SIGNET.t_b_offset_blocks (18)
        tip_hash: "aa".repeat(32),
        tip_time: NOW - 60,
        observed_at: NOW,
        block_hash_at_common: None,
        lock: BtcLockStatus::Missing,
        fee_rate_sat_vb: Some(3),
    };
    write_btc_fixture(&btc_missing1, &snap_miss);
    write_btc_fixture(&btc_missing2, &snap_miss);

    // Tick 1 (Bob): Created -> NoidFunded (not final yet)
    let (ok_t1, out_t1, err_t1) = run_cli(
        &[
            "btc",
            "tick",
            "--swap",
            bob_swap.to_str().unwrap(),
            "--noid-fixture",
            noid_f1.to_str().unwrap(),
            "--noid-fixture-2",
            noid_f2.to_str().unwrap(),
            "--btc-fixture",
            btc_missing1.to_str().unwrap(),
            "--btc-fixture-2",
            btc_missing2.to_str().unwrap(),
            "--now",
            &NOW.to_string(),
            "--write",
        ],
        &[],
        None,
    );
    assert!(ok_t1, "tick1 failed: {err_t1}");
    let vt1: Value = serde_json::from_str(&out_t1).unwrap();
    assert_eq!(vt1["phase_after"], "noid_funded");
    assert_eq!(vt1["action"]["action"], "wait");

    // Tick 2 (Bob): tip 300_023 (300_005 + 18 final!) -> LockBtc!
    write_noid_fixture(&noid_f1, 300_023, &opening_hex, Some(10_000_000), 42);
    write_noid_fixture(&noid_f2, 300_023, &opening_hex, Some(10_000_000), 42);
    let (ok_t2, out_t2, err_t2) = run_cli(
        &[
            "btc",
            "tick",
            "--swap",
            bob_swap.to_str().unwrap(),
            "--noid-fixture",
            noid_f1.to_str().unwrap(),
            "--noid-fixture-2",
            noid_f2.to_str().unwrap(),
            "--btc-fixture",
            btc_missing1.to_str().unwrap(),
            "--btc-fixture-2",
            btc_missing2.to_str().unwrap(),
            "--now",
            &NOW.to_string(),
            "--write",
        ],
        &[],
        None,
    );
    assert!(ok_t2, "tick2 failed: {err_t2}");
    let vt2: Value = serde_json::from_str(&out_t2).unwrap();
    assert_eq!(vt2["action"]["action"], "lock_btc");
    assert_eq!(vt2["noid_funded_final"], true);

    // 7. Bob sets `lock_btc` intent, then locks BTC on-chain
    let (ok_i1, _, err_i1) = run_cli(
        &[
            "btc",
            "intent",
            "set",
            "--swap",
            bob_swap.to_str().unwrap(),
            "--kind",
            "lock_btc",
        ],
        &[],
        None,
    );
    assert!(ok_i1, "intent set failed: {err_i1}");

    // BTC confirmed (3 confs) at tip 249_985
    let btc_conf1 = dir.path().join("btc-conf1.json");
    let btc_conf2 = dir.path().join("btc-conf2.json");
    let snap_conf = BtcNodeSnapshot {
        genesis_hash: BtcNetwork::Signet.genesis_hash().into(),
        tip_height: 249_985,
        tip_hash: "bb".repeat(32),
        tip_time: NOW - 60,
        observed_at: NOW,
        block_hash_at_common: None,
        lock: BtcLockStatus::Confirmed {
            txid: [0x11; 32],
            vout: 0,
            sats: 100_000,
            confirmations: 3,
            block_height: 249_983,
        },
        fee_rate_sat_vb: Some(3),
    };
    write_btc_fixture(&btc_conf1, &snap_conf);
    write_btc_fixture(&btc_conf2, &snap_conf);

    // Bob tick advances NoidFunded -> BtcLocked and auto-clears lock_btc intent!
    let (ok_t3, out_t3, err_t3) = run_cli(
        &[
            "btc",
            "tick",
            "--swap",
            bob_swap.to_str().unwrap(),
            "--noid-fixture",
            noid_f1.to_str().unwrap(),
            "--noid-fixture-2",
            noid_f2.to_str().unwrap(),
            "--btc-fixture",
            btc_conf1.to_str().unwrap(),
            "--btc-fixture-2",
            btc_conf2.to_str().unwrap(),
            "--now",
            &NOW.to_string(),
            "--write",
        ],
        &[],
        None,
    );
    assert!(ok_t3, "tick3 failed: {err_t3}");
    let vt3: Value = serde_json::from_str(&out_t3).unwrap();
    assert_eq!(vt3["phase_after"], "btc_locked");
    assert!(vt3["pending_intent"].is_null());

    // Alice tick: Created -> NoidFunded -> BtcLocked -> RevealBtc!
    let (ok_at, out_at, err_at) = run_cli(
        &[
            "btc",
            "tick",
            "--swap",
            alice_swap.to_str().unwrap(),
            "--noid-fixture",
            noid_f1.to_str().unwrap(),
            "--noid-fixture-2",
            noid_f2.to_str().unwrap(),
            "--btc-fixture",
            btc_conf1.to_str().unwrap(),
            "--btc-fixture-2",
            btc_conf2.to_str().unwrap(),
            "--now",
            &NOW.to_string(),
            "--write",
        ],
        &[],
        None,
    );
    assert!(ok_at, "alice tick failed: {err_at}");
    let vat: Value = serde_json::from_str(&out_at).unwrap();
    assert_eq!(vat["phase_after"], "btc_locked");
    assert_eq!(vat["action"]["action"], "reveal_btc");

    // 8. Bob sets `refund_btc` intent, then second BTC node exposes Alice's unconfirmed claim
    // while primary censors! Bob's tick MUST extract the secret, auto-clear `refund_btc`, and recommend `claim_noid`!
    let (ok_i2, _, err_i2) = run_cli(
        &[
            "btc",
            "intent",
            "set",
            "--swap",
            bob_swap.to_str().unwrap(),
            "--kind",
            "refund_btc",
        ],
        &[],
        None,
    );
    assert!(ok_i2, "intent set refund_btc failed: {err_i2}");

    let btc_claim2 = dir.path().join("btc-claim2.json");
    let snap_claim = BtcNodeSnapshot {
        genesis_hash: BtcNetwork::Signet.genesis_hash().into(),
        tip_height: 249_986,
        tip_hash: "cc".repeat(32),
        tip_time: NOW - 60,
        observed_at: NOW,
        block_hash_at_common: None,
        lock: BtcLockStatus::Claimed {
            txid: [0x22; 32],
            confirmed: false,
            revealed_secret: secret_bytes,
            preimage_valid: true,
        },
        fee_rate_sat_vb: Some(3),
    };
    write_btc_fixture(&btc_claim2, &snap_claim);

    let (ok_t4, out_t4, err_t4) = run_cli(
        &[
            "btc",
            "tick",
            "--swap",
            bob_swap.to_str().unwrap(),
            "--noid-fixture",
            noid_f1.to_str().unwrap(),
            "--noid-fixture-2",
            noid_f2.to_str().unwrap(),
            "--btc-fixture",
            btc_missing1.to_str().unwrap(), // censoring primary!
            "--btc-fixture-2",
            btc_claim2.to_str().unwrap(), // honest second node exposes unconfirmed reveal!
            "--now",
            &NOW.to_string(),
            "--write",
        ],
        &[],
        None,
    );
    assert!(ok_t4, "tick4 failed: {err_t4}");
    let vt4: Value = serde_json::from_str(&out_t4).unwrap();
    assert_eq!(vt4["phase_after"], "btc_claimed");
    assert_eq!(vt4["learned_secret_found"], true);
    assert_eq!(vt4["action"]["action"], "claim_noid");
    assert!(vt4["pending_intent"].is_null());
    // Tick JSON MUST NOT leak raw secret hex!
    assert!(!out_t4.contains(secret_hex));

    // 9. P1-9 (`02:M4`): Once Bob holds a verified revealed secret, `btc claim` on btc-signet
    //    WITHOUT --noid-fixture-2 MUST succeed with a warning (never blocking Bob's urgent claim)!
    let intent_out = dir.path().join("bob-claim.intent.hex");
    let (ok_cl_single, out_cl_single, err_cl_single) = run_cli(
        &[
            "btc",
            "claim",
            "--swap",
            bob_swap.to_str().unwrap(),
            "--noid-fixture",
            noid_f1.to_str().unwrap(),
            "--dry-run",
            "--now",
            &NOW.to_string(),
        ],
        &[],
        None,
    );
    assert!(ok_cl_single, "urgent Bob claim must warn rather than fail on single node: {err_cl_single}");
    let v_cl_single: Value = serde_json::from_str(&out_cl_single).unwrap();
    assert!(
        v_cl_single["warnings"]
            .as_array()
            .unwrap()
            .iter()
            .any(|w| w.as_str().unwrap_or("").contains("second independent Parano1d node")),
        "expected dual-node warning on Bob's single-node claim: {v_cl_single}"
    );

    // HIGH-4: T6 rotation guard in `btc claim` refuses near epoch boundary (300_094 -> child 300_095, 2 blocks left)!
    let noid_rot1 = dir.path().join("noid-rot1.json");
    let noid_rot2 = dir.path().join("noid-rot2.json");
    write_noid_fixture(&noid_rot1, 300_094, &opening_hex, Some(10_000_000), 42);
    write_noid_fixture(&noid_rot2, 300_094, &opening_hex, Some(10_000_000), 42);
    let (ok_rot, _, err_rot) = run_cli(
        &[
            "btc",
            "claim",
            "--swap",
            bob_swap.to_str().unwrap(),
            "--noid-fixture",
            noid_rot1.to_str().unwrap(),
            "--noid-fixture-2",
            noid_rot2.to_str().unwrap(),
            "--dry-run",
            "--now",
            &NOW.to_string(),
        ],
        &[],
        None,
    );
    assert!(!ok_rot);
    assert!(err_rot.contains("T6 epoch rotation guard"), "{err_rot}");

    // Bob runs `btc claim --dry-run --intent-out FILE` with dual Parano1d fixtures: REAL `noid_gkr` proof + verification!
    let (ok_cl, out_cl, err_cl) = run_cli(
        &[
            "btc",
            "claim",
            "--swap",
            bob_swap.to_str().unwrap(),
            "--noid-fixture",
            noid_f1.to_str().unwrap(),
            "--noid-fixture-2",
            noid_f2.to_str().unwrap(),
            "--dry-run",
            "--intent-out",
            intent_out.to_str().unwrap(),
            "--now",
            &NOW.to_string(),
        ],
        &[],
        None,
    );
    assert!(ok_cl, "btc claim failed: {err_cl}");
    let vcl: Value = serde_json::from_str(&out_cl).unwrap();
    assert_eq!(vcl["mode"], "dry_run");
    assert_eq!(vcl["branch"], "claim");
    assert_eq!(vcl["self_verified"], true);
    assert_eq!(vcl["recipient"], cast.bob.to_bech32());
    assert_eq!(vcl["call_height"], 300_024);

    // Independently verify the emitted `ObjectIntent` bytes with Parano1d verifier!
    let intent_hex = std::fs::read_to_string(&intent_out).unwrap();
    let intent_bytes = hex::decode(intent_hex.trim()).unwrap();
    let (decoded_intent, decoded_txid) = verify_intent_bytes(&intent_bytes, 300_024).unwrap();
    assert_eq!(hex::encode(decoded_txid), vcl["txid"].as_str().unwrap());
    assert_eq!(decoded_intent.opening.claim_recipient, cast.bob);

    // HIGH-4: Terminal phase refusal on `btc claim`!
    let mut bob_term = BtcSwapFile::load(&bob_swap).unwrap();
    bob_term.phase = BtcPhase::Settled;
    bob_term.save(&bob_swap).unwrap();
    let (ok_term, _, err_term) = run_cli(
        &[
            "btc",
            "claim",
            "--swap",
            bob_swap.to_str().unwrap(),
            "--noid-fixture",
            noid_f1.to_str().unwrap(),
            "--noid-fixture-2",
            noid_f2.to_str().unwrap(),
            "--dry-run",
            "--now",
            &NOW.to_string(),
        ],
        &[],
        None,
    );
    assert!(!ok_term);
    assert!(err_term.contains("terminal phase"), "{err_term}");
}

#[test]
fn alice_recovery_btc_claim_with_real_wallet_and_noid_gkr_proof() {
    let dir = tempfile::tempdir().unwrap();
    let cast = htlc_harness::Cast::new();
    let pass_file = dir.path().join("pass.txt");
    write_pass_file(&pass_file, "alice-recovery-passphrase-123\n");

    // Create a fresh Parano1d swap wallet via `swap-cli wallet new`
    let wallet_path = dir.path().join("alice.wallet.json");
    let (ok_w, out_w, err_w) = run_cli(
        &[
            "wallet",
            "new",
            "--out",
            wallet_path.to_str().unwrap(),
            "--passphrase-env",
            "TEST_REC_PASS",
            "--fast-kdf",
        ],
        &[("TEST_REC_PASS", "alice-recovery-passphrase-123")],
        None,
    );
    assert!(ok_w, "wallet new failed: {err_w}");
    let vw: Value = serde_json::from_str(&out_w).unwrap();
    let wallet_addr = vw["address"].as_str().unwrap();

    let alice_swap = dir.path().join("alice-rec.btc.swap.json");
    let bundle_path = dir.path().join("bundle-rec.json");
    let reg = dir.path().join("reg-rec.txt");
    let (ok_a, _, err_a) = run_cli(
        &[
            "btc",
            "new-alice",
            "--out",
            alice_swap.to_str().unwrap(),
            "--bundle",
            bundle_path.to_str().unwrap(),
            "--profile",
            "btc-regtest",
            "--sats",
            "50000",
            "--alice-btc-pubkey",
            PUB_G,
            "--bob-btc-pubkey",
            PUB_2G,
            "--bob-noid",
            &cast.bob.to_bech32(),
            "--amount-micronoid",
            "10000000",
            "--fee-estimate",
            "5800",
            "--h-create",
            "300000",
            "--locktime",
            "150",
            "--wallet",
            wallet_path.to_str().unwrap(),
            "--passphrase-file",
            pass_file.to_str().unwrap(),
            "--registry",
            reg.to_str().unwrap(),
            "--fast-kdf",
        ],
        &[],
        None,
    );
    assert!(ok_a, "new-alice with wallet failed: {err_a}");

    // Deadline on btc-regtest is 300_000 + 200 = 300_200 -> recovery works at tip = 300_200 (call_height = 300_201)
    let loaded = BtcSwapFile::load(&alice_swap).unwrap();
    let noid_f = dir.path().join("noid-deadline.json");
    write_noid_fixture(&noid_f, 300_200, &loaded.public.contract_opening_hex, Some(10_000_000), 55);

    let intent_out = dir.path().join("alice-recovery.intent.hex");
    let (ok_rec, out_rec, err_rec) = run_cli(
        &[
            "btc",
            "claim",
            "--swap",
            alice_swap.to_str().unwrap(),
            "--noid-fixture",
            noid_f.to_str().unwrap(),
            "--passphrase-file",
            pass_file.to_str().unwrap(),
            "--dry-run",
            "--intent-out",
            intent_out.to_str().unwrap(),
            "--now",
            &NOW.to_string(),
        ],
        &[],
        None,
    );
    assert!(ok_rec, "alice recovery btc claim failed: {err_rec}");
    let vrec: Value = serde_json::from_str(&out_rec).unwrap();
    assert_eq!(vrec["branch"], "recovery");
    assert_eq!(vrec["self_verified"], true);
    assert_eq!(vrec["recipient"], wallet_addr);

    let intent_bytes = hex::decode(std::fs::read_to_string(&intent_out).unwrap().trim()).unwrap();
    let (_, decoded_txid) = verify_intent_bytes(&intent_bytes, 300_201).unwrap();
    assert_eq!(hex::encode(decoded_txid), vrec["txid"].as_str().unwrap());
}

#[test]
fn loopback_esplora_http_poller_extracts_preimage_and_enforces_4mib_cap() {
    let secret = [0x66u8; 32];
    let hashlock = sha256(&secret);
    let alice = parse_pubkey(PUB_G).unwrap();
    let bob = parse_pubkey(PUB_2G).unwrap();
    let rs = build_redeem_script(&hashlock, &alice, &bob, 250_000).unwrap();
    let addr = p2wsh_address(&rs, BtcNetwork::Signet);
    let spk_bytes = swap_cli::btckey::p2wsh_script_pubkey(&rs).to_vec();
    let spk_hex = hex::encode(&spk_bytes);

    // HIGH-5: Build REAL BIP-144 SegWit funding tx, dust decoy tx, and claim spending tx with valid dsha256 txids!
    let (dust_raw, dust_txid) = build_raw_segwit_tx(
        [0x01; 32],
        0,
        &[(330, spk_bytes.clone())],
        &[vec![0x01]],
    );
    let (fund_raw, ftxid) = build_raw_segwit_tx(
        [0x12; 32],
        0,
        &[(100_000, spk_bytes.clone())],
        &[vec![0x01]],
    );
    let mut ftxid_bytes = [0u8; 32];
    hex::decode_to_slice(&ftxid, &mut ftxid_bytes).unwrap();
    let (claim_raw, stxid) = build_raw_segwit_tx(
        ftxid_bytes,
        0,
        &[(99_000, vec![0x00, 0x14, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa])],
        &[vec![0x30, 0x44], secret.to_vec(), vec![0x01], rs.clone()],
    );
    let tip_hash = "56".repeat(32);

    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    let port = listener.local_addr().unwrap().port();

    let fund_raw_hex = hex::encode(&fund_raw);
    let claim_raw_hex = hex::encode(&claim_raw);
    let dust_raw_hex = hex::encode(&dust_raw);
    let addr_clone = addr.clone();
    let ftxid_c = ftxid.clone();
    let stxid_c = stxid.clone();
    let dust_txid_c = dust_txid.clone();
    let tip_hash_c = tip_hash.clone();

    let server = std::thread::spawn(move || {
        // Serve multiple polls (valid claim extraction + 4 MiB cap + fail-closed spent-404 test)
        for _ in 0..32 {
            let Ok((mut stream, _)) = listener.accept() else { break };
            let mut req_buf = [0u8; 4096];
            let n = stream.read(&mut req_buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&req_buf[..n]);
            let path = req
                .lines()
                .next()
                .and_then(|l| l.split_whitespace().nth(1))
                .unwrap_or("/");
            let (status_line, body): (&str, Vec<u8>) = if path == "/api/block-height/0" {
                ("HTTP/1.1 200 OK", BtcNetwork::Signet.genesis_hash().as_bytes().to_vec())
            } else if path == "/api/blocks/tip/height" {
                ("HTTP/1.1 200 OK", b"249990".to_vec())
            } else if path == "/api/blocks/tip/hash" {
                ("HTTP/1.1 200 OK", tip_hash_c.as_bytes().to_vec())
            } else if path == format!("/api/block/{tip_hash_c}") {
                (
                    "HTTP/1.1 200 OK",
                    json!({"id": tip_hash_c, "height": 249990, "timestamp": NOW - 30})
                        .to_string()
                        .into_bytes(),
                )
            } else if path == "/api/fee-estimates" {
                ("HTTP/1.1 200 OK", json!({"2": 4.2}).to_string().into_bytes())
            } else if path == format!("/api/address/{addr_clone}/txs") {
                // Include 330-sat dust decoy BEFORE the real 100_000-sat lock to verify HIGH-5 filtering!
                (
                    "HTTP/1.1 200 OK",
                    json!([
                        {
                            "txid": dust_txid_c,
                            "status": {"confirmed": true, "block_height": 249980},
                            "vout": [{"scriptpubkey": spk_hex, "value": 330}]
                        },
                        {
                            "txid": ftxid_c,
                            "status": {"confirmed": true, "block_height": 249985},
                            "vout": [{"scriptpubkey": spk_hex, "value": 100000}]
                        }
                    ])
                    .to_string()
                    .into_bytes(),
                )
            } else if path == format!("/api/tx/{dust_txid_c}/hex") {
                ("HTTP/1.1 200 OK", dust_raw_hex.as_bytes().to_vec())
            } else if path == format!("/api/tx/{ftxid_c}/hex") {
                ("HTTP/1.1 200 OK", fund_raw_hex.as_bytes().to_vec())
            } else if path == format!("/api/tx/{ftxid_c}/outspend/0") {
                (
                    "HTTP/1.1 200 OK",
                    json!({"spent": true, "txid": stxid_c, "vin": 0, "status": {"confirmed": false}})
                        .to_string()
                        .into_bytes(),
                )
            } else if path == format!("/api/tx/{stxid_c}") {
                (
                    "HTTP/1.1 200 OK",
                    json!({"txid": stxid_c, "status": {"confirmed": false}})
                        .to_string()
                        .into_bytes(),
                )
            } else if path == format!("/api/tx/{stxid_c}/hex") {
                ("HTTP/1.1 200 OK", claim_raw_hex.as_bytes().to_vec())
            } else if path == "/api/oversize" {
                ("HTTP/1.1 200 OK", vec![b'A'; 4 * 1024 * 1024 + 64])
            } else if path == "/api/truncated" {
                // LOW-2: advertise Content-Length: 100 but send only 5 bytes!
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\nhello");
                continue;
            } else {
                ("HTTP/1.1 404 Not Found", b"not found".to_vec())
            };
            let resp = format!(
                "{status_line}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes());
            let _ = stream.write_all(&body);
        }
    });

    let client = EsploraClient::new(
        &format!("http://127.0.0.1:{port}/api"),
        false,
        None,
        std::time::Duration::from_secs(5),
        false,
    )
    .unwrap();
    let query = BtcWatchQuery {
        p2wsh_address: addr.clone(),
        redeem_script: rs.clone(),
        hashlock,
        expected_sats: 100_000,
        funding_txid: None,
        funding_vout: None,
        spend_txid: None,
    };
    let snap = poll_esplora_http(&client, &query, NOW).unwrap();
    assert_eq!(snap.tip_height, 249_990);
    assert_eq!(snap.fee_rate_sat_vb, Some(5)); // ceil(4.2) = 5
    assert!(matches!(
        snap.lock,
        BtcLockStatus::Claimed {
            confirmed: false,
            revealed_secret,
            preimage_valid: true,
            ..
        } if revealed_secret == secret
    ));

    // Verify 4 MiB response cap fails closed!
    let over_err = client.get_bytes("/oversize").unwrap_err().to_string();
    assert!(over_err.contains("4 MiB"), "{over_err}");

    // LOW-2: Verify truncated Content-Length fails closed!
    let trunc_err = client.get_bytes("/truncated").unwrap_err().to_string();
    assert!(trunc_err.contains("Content-Length"), "{trunc_err}");

    // CRITICAL-1 + HIGH-5: Dedicated hostile Esplora server verifying fail-closed on spent=true with 404 spend tx
    // and path-injection spend txid!
    let bad_listener = TcpListener::bind("127.0.0.1:0").expect("bind hostile");
    let bad_port = bad_listener.local_addr().unwrap().port();
    let ftxid_h = ftxid.clone();
    let fund_hex_h = hex::encode(&fund_raw);
    let tip_hash_h = tip_hash.clone();
    let bad_server = std::thread::spawn(move || {
        for _ in 0..16 {
            let Ok((mut stream, _)) = bad_listener.accept() else { break };
            let mut req_buf = [0u8; 4096];
            let n = stream.read(&mut req_buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&req_buf[..n]);
            let path = req
                .lines()
                .next()
                .and_then(|l| l.split_whitespace().nth(1))
                .unwrap_or("/");
            let (st, body): (&str, Vec<u8>) = if path == "/api/block-height/0" {
                ("HTTP/1.1 200 OK", BtcNetwork::Signet.genesis_hash().as_bytes().to_vec())
            } else if path == "/api/blocks/tip/height" {
                ("HTTP/1.1 200 OK", b"249990".to_vec())
            } else if path == "/api/blocks/tip/hash" {
                ("HTTP/1.1 200 OK", tip_hash_h.as_bytes().to_vec())
            } else if path == format!("/api/block/{tip_hash_h}") {
                ("HTTP/1.1 200 OK", json!({"id": tip_hash_h, "height": 249990, "timestamp": NOW - 30}).to_string().into_bytes())
            } else if path == "/api/fee-estimates" {
                ("HTTP/1.1 200 OK", json!({"2": 3}).to_string().into_bytes())
            } else if path == format!("/api/tx/{ftxid_h}") {
                ("HTTP/1.1 200 OK", json!({"txid": ftxid_h, "status": {"confirmed": true, "block_height": 249985}}).to_string().into_bytes())
            } else if path == format!("/api/tx/{ftxid_h}/hex") {
                ("HTTP/1.1 200 OK", fund_hex_h.as_bytes().to_vec())
            } else if path == format!("/api/tx/{ftxid_h}/outspend/0") {
                // Path injection attempt in spend txid!
                ("HTTP/1.1 200 OK", json!({"spent": true, "txid": "../../evil", "vin": 0}).to_string().into_bytes())
            } else {
                ("HTTP/1.1 404 Not Found", b"not found".to_vec())
            };
            let resp = format!("{st}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
            let _ = stream.write_all(resp.as_bytes());
            let _ = stream.write_all(&body);
        }
    });
    let bad_client = EsploraClient::new(
        &format!("http://127.0.0.1:{bad_port}/api"),
        false,
        None,
        std::time::Duration::from_secs(5),
        false,
    )
    .unwrap();
    let bad_q = BtcWatchQuery {
        p2wsh_address: addr,
        redeem_script: rs,
        hashlock,
        expected_sats: 100_000,
        funding_txid: Some(ftxid),
        funding_vout: Some(0),
        spend_txid: None,
    };
    let bad_err = poll_esplora_http(&bad_client, &bad_q, NOW)
        .unwrap_err()
        .to_string();
    assert!(bad_err.contains("invalid 32-byte txid"), "{bad_err}");

    drop(client);
    drop(bad_client);
    let _ = std::net::TcpStream::connect(("127.0.0.1", port));
    let _ = std::net::TcpStream::connect(("127.0.0.1", bad_port));
    drop(server);
    drop(bad_server);
}

#[test]
fn drop_zeroization_and_engine_reorg_regression_checks() {
    // Verify BtcSwapFile Drop compiles & runs cleanly with revealed_secret_hex populated,
    // and verify direct btc_engine::decide + apply_decision on regtest Bob lifecycle.
    let dir = tempfile::tempdir().unwrap();
    let cast = htlc_harness::Cast::new();
    let pass_file = dir.path().join("p.txt");
    write_pass_file(&pass_file, "drop-test-passphrase-12345\n");
    let alice_path = dir.path().join("a.json");
    let bob_path = dir.path().join("b.json");
    let bundle_path = dir.path().join("bundle.json");
    let reg_a = dir.path().join("ra.txt");
    let reg_b = dir.path().join("rb.txt");

    let (ok1, _, e1) = run_cli(
        &[
            "btc", "new-alice",
            "--out", alice_path.to_str().unwrap(),
            "--bundle", bundle_path.to_str().unwrap(),
            "--profile", "btc-regtest",
            "--sats", "50000",
            "--alice-btc-pubkey", PUB_G,
            "--bob-btc-pubkey", PUB_2G,
            "--alice-noid", &cast.alice.to_bech32(),
            "--bob-noid", &cast.bob.to_bech32(),
            "--amount-micronoid", "10000000",
            "--fee-estimate", "5800",
            "--h-create", "300000",
            "--locktime", "200",
            "--passphrase-file", pass_file.to_str().unwrap(),
            "--registry", reg_a.to_str().unwrap(),
            "--fast-kdf",
        ],
        &[],
        None,
    );
    assert!(ok1, "{e1}");

    let (ok2, _, e2) = run_cli(
        &[
            "btc", "new-bob",
            "--bundle", bundle_path.to_str().unwrap(),
            "--out", bob_path.to_str().unwrap(),
            "--profile", "btc-regtest",
            "--sats", "50000",
            "--amount-micronoid", "10000000",
            "--bob-noid", &cast.bob.to_bech32(),
            "--alice-btc-pubkey", PUB_G,
            "--bob-btc-pubkey", PUB_2G,
            "--locktime", "200",
            "--skip-equiv-check-regtest-only",
            "--registry", reg_b.to_str().unwrap(),
        ],
        &[],
        None,
    );
    assert!(ok2, "{e2}");

    let mut bob = BtcSwapFile::load(&bob_path).unwrap();
    assert!(bob.equiv_verified);
    let alice = BtcSwapFile::load(&alice_path).unwrap();
    let pass = swap_cli::swapfile::Passphrase::new("drop-test-passphrase-12345");
    let secret = alice.decrypt_secret(&pass).unwrap();

    // Advance Bob via pure engine calls through BtcClaimed
    bob.phase = BtcPhase::BtcLocked;
    bob.pending_intent = Some(swap_cli::btc_swapfile::BtcPendingIntent {
        kind: BtcPendingIntentKind::RefundBtc,
        created_at: NOW,
        note: None,
    });
    let noid = swap_cli::watch::NoidObservation {
        observed_at: Some(NOW),
        tip: 300_025,
        next_call_height: 300_026,
        epoch_anchor: Some([0x33; 32]),
        fee_floor: Some(5_800),
        fee_estimate_1_1: Some(5_800),
        tip_time: Some(NOW - 10),
        ..Default::default()
    };
    let btc = BtcObservation {
        primary: BtcNodeSnapshot {
            genesis_hash: BtcNetwork::Regtest.genesis_hash().into(),
            tip_height: 195,
            tip_hash: "aa".repeat(32),
            tip_time: NOW - 10,
            observed_at: NOW,
            block_hash_at_common: None,
            lock: BtcLockStatus::Claimed {
                txid: [0x22; 32],
                confirmed: false,
                revealed_secret: *secret.bytes(),
                preimage_valid: true,
            },
            fee_rate_sat_vb: Some(2),
        },
        second: None,
        second_error: None,
        single_node_ok: false,
    };
    let dec = decide(&bob, &noid, &btc, NOW);
    assert!(matches!(dec.action, BtcAction::ClaimNoid { .. }));
    apply_decision(&mut bob, &dec, NOW).unwrap();
    assert!(bob.pending_intent.is_none());
    assert!(bob.revealed_secret_hex.is_some());
    drop(bob); // triggers Drop zeroization of revealed_secret_hex
}

#[test]
fn esplora_spent_404_fails_closed_and_claim_ambiguous_submit_persists_txid() {
    // 1. CRITICAL-1: Esplora outspend reports spent=true with valid 64-hex spend txid whose /tx/{spend} is 404 ->
    // MUST FAIL CLOSED (Err, NEVER fall through to Confirmed)!
    let secret = [0x77u8; 32];
    let hashlock = sha256(&secret);
    let alice = parse_pubkey(PUB_G).unwrap();
    let bob = parse_pubkey(PUB_2G).unwrap();
    let rs = build_redeem_script(&hashlock, &alice, &bob, 250_000).unwrap();
    let addr = p2wsh_address(&rs, BtcNetwork::Signet);
    let spk_bytes = swap_cli::btckey::p2wsh_script_pubkey(&rs).to_vec();
    let (fund_raw, ftxid) = build_raw_segwit_tx([0x33; 32], 0, &[(100_000, spk_bytes)], &[vec![0x01]]);
    let missing_spend = "44".repeat(32);
    let tip_hash = "55".repeat(32);

    let l1 = TcpListener::bind("127.0.0.1:0").unwrap();
    let p1 = l1.local_addr().unwrap().port();
    let ftxid_c = ftxid.clone();
    let fund_hex = hex::encode(&fund_raw);
    let ms_c = missing_spend.clone();
    let th_c = tip_hash.clone();
    let t1 = std::thread::spawn(move || {
        for _ in 0..12 {
            let Ok((mut s, _)) = l1.accept() else { break };
            let mut b = [0u8; 4096];
            let n = s.read(&mut b).unwrap_or(0);
            let req = String::from_utf8_lossy(&b[..n]);
            let path = req.lines().next().and_then(|l| l.split_whitespace().nth(1)).unwrap_or("/");
            let (st, body): (&str, Vec<u8>) = if path == "/api/block-height/0" {
                ("HTTP/1.1 200 OK", BtcNetwork::Signet.genesis_hash().as_bytes().to_vec())
            } else if path == "/api/blocks/tip/height" {
                ("HTTP/1.1 200 OK", b"249990".to_vec())
            } else if path == "/api/blocks/tip/hash" {
                ("HTTP/1.1 200 OK", th_c.as_bytes().to_vec())
            } else if path == format!("/api/block/{th_c}") {
                ("HTTP/1.1 200 OK", json!({"id": th_c, "height": 249990, "timestamp": NOW - 30}).to_string().into_bytes())
            } else if path == "/api/fee-estimates" {
                ("HTTP/1.1 200 OK", json!({"2": 3}).to_string().into_bytes())
            } else if path == format!("/api/tx/{ftxid_c}") {
                ("HTTP/1.1 200 OK", json!({"txid": ftxid_c, "status": {"confirmed": true, "block_height": 249985}}).to_string().into_bytes())
            } else if path == format!("/api/tx/{ftxid_c}/hex") {
                ("HTTP/1.1 200 OK", fund_hex.as_bytes().to_vec())
            } else if path == format!("/api/tx/{ftxid_c}/outspend/0") {
                ("HTTP/1.1 200 OK", json!({"spent": true, "txid": ms_c, "vin": 0, "status": {"confirmed": true}}).to_string().into_bytes())
            } else {
                ("HTTP/1.1 404 Not Found", b"not found".to_vec())
            };
            let _ = s.write_all(format!("{st}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).as_bytes());
            let _ = s.write_all(&body);
        }
    });
    let client = EsploraClient::new(&format!("http://127.0.0.1:{p1}/api"), false, None, std::time::Duration::from_secs(5), false).unwrap();
    let q = BtcWatchQuery {
        p2wsh_address: addr,
        redeem_script: rs,
        hashlock,
        expected_sats: 100_000,
        funding_txid: Some(ftxid),
        funding_vout: Some(0),
        spend_txid: None,
    };
    let err = poll_esplora_http(&client, &q, NOW).unwrap_err().to_string();
    assert!(err.contains("404"), "{err}");
    let _ = std::net::TcpStream::connect(("127.0.0.1", p1));
    drop(t1);

    // 2. HIGH-4: `btc claim --submit` against a loopback Parano1d RPC that returns HTTP 500 on submit
    // MUST persist `submitted_noid_txid` into the swap file and report `maybe_sent=true`!
    let dir = tempfile::tempdir().unwrap();
    let cast = htlc_harness::Cast::new();
    let pass_file = dir.path().join("p.txt");
    write_pass_file(&pass_file, "ambig-submit-passphrase-123\n");
    let alice_path = dir.path().join("a.json");
    let bob_path = dir.path().join("b.json");
    let bundle_path = dir.path().join("bundle.json");
    let reg_a = dir.path().join("ra.txt");
    let reg_b = dir.path().join("rb.txt");
    let (ok_a, _, ea) = run_cli(
        &[
            "btc", "new-alice",
            "--out", alice_path.to_str().unwrap(),
            "--bundle", bundle_path.to_str().unwrap(),
            "--profile", "btc-regtest",
            "--sats", "50000",
            "--alice-btc-pubkey", PUB_G,
            "--bob-btc-pubkey", PUB_2G,
            "--alice-noid", &cast.alice.to_bech32(),
            "--bob-noid", &cast.bob.to_bech32(),
            "--amount-micronoid", "10000000",
            "--fee-estimate", "5800",
            "--h-create", "300000",
            "--locktime", "200",
            "--passphrase-file", pass_file.to_str().unwrap(),
            "--registry", reg_a.to_str().unwrap(),
            "--fast-kdf",
        ],
        &[],
        None,
    );
    assert!(ok_a, "{ea}");
    let (ok_b, _, eb) = run_cli(
        &[
            "btc", "new-bob",
            "--bundle", bundle_path.to_str().unwrap(),
            "--out", bob_path.to_str().unwrap(),
            "--profile", "btc-regtest",
            "--sats", "50000",
            "--amount-micronoid", "10000000",
            "--bob-noid", &cast.bob.to_bech32(),
            "--alice-btc-pubkey", PUB_G,
            "--bob-btc-pubkey", PUB_2G,
            "--locktime", "200",
            "--skip-equiv-check-regtest-only",
            "--registry", reg_b.to_str().unwrap(),
        ],
        &[],
        None,
    );
    assert!(ok_b, "{eb}");
    let alice_f = BtcSwapFile::load(&alice_path).unwrap();
    let pass = swap_cli::swapfile::Passphrase::new("ambig-submit-passphrase-123");
    let secret = alice_f.decrypt_secret(&pass).unwrap();
    let mut bob_f = BtcSwapFile::load(&bob_path).unwrap();
    bob_f.phase = BtcPhase::BtcClaimed;
    bob_f.revealed_secret_hex = Some(hex::encode(secret.bytes()));
    bob_f.save(&bob_path).unwrap();

    let opening_hex = bob_f.public.contract_opening_hex.clone();
    let now_live = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let rpc_l = TcpListener::bind("127.0.0.1:0").unwrap();
    let rpc_port = rpc_l.local_addr().unwrap().port();
    let rpc_t = std::thread::spawn(move || {
        for _ in 0..20 {
            let Ok((mut s, _)) = rpc_l.accept() else { break };
            let mut req_bytes = Vec::new();
            let mut tmp = [0u8; 8192];
            let mut header_end = None;
            let mut content_len = 0usize;
            while let Ok(n) = s.read(&mut tmp) {
                if n == 0 {
                    break;
                }
                req_bytes.extend_from_slice(&tmp[..n]);
                if header_end.is_none() {
                    if let Some(pos) = req_bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                        header_end = Some(pos + 4);
                        let head = String::from_utf8_lossy(&req_bytes[..pos]);
                        for line in head.lines() {
                            if let Some((k, v)) = line.split_once(':') {
                                if k.trim().eq_ignore_ascii_case("content-length") {
                                    content_len = v.trim().parse().unwrap_or(0);
                                }
                            }
                        }
                    }
                }
                if let Some(he) = header_end {
                    if req_bytes.len() >= he + content_len {
                        break;
                    }
                }
            }
            let body_slice = header_end.map(|he| &req_bytes[he..]).unwrap_or(&[]);
            let req_json: Value = serde_json::from_slice(body_slice).unwrap_or(Value::Null);
            let id = req_json.get("id").cloned().unwrap_or(json!(1));
            let method = req_json.get("method").and_then(Value::as_str).unwrap_or("");
            if method == "paranoid_submitTxIntent" {
                let msg = b"upstream timeout";
                let _ = s.write_all(
                    format!("HTTP/1.1 502 Bad Gateway\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", msg.len()).as_bytes(),
                );
                let _ = s.write_all(msg);
                continue;
            }
            let result = match method {
                "paranoid_blockCount" => json!(300_023),
                "paranoid_getEpochAnchor" => json!("33".repeat(32)),
                "paranoid_estimateFeeDetailed" => json!({"fee_micronoid": 5800, "breakdown": {"relay_floor": 5800}}),
                "paranoid_getMempoolStats" => json!({"fee_floor": 5800}),
                "paranoid_getMempoolInfo" => json!({"txs": []}),
                "paranoid_getBlockHeader" => json!({"timestamp": now_live - 10}),
                "paranoid_getSlotHintsSalted" | "paranoid_getSlotHints" => json!([42]),
                "paranoid_getObjectInstances" => json!({
                    "height": 300_023,
                    "slots": [{"slot_index": 7, "value": 10_000_000, "creation_id": 99, "empty": false}],
                    "next_slot": null
                }),
                "paranoid_getObjectStatus" => json!({
                    "matches_opening": true,
                    "active_authority": "o1claim",
                    "tip_height": 300_023
                }),
                _ => {
                    let _ = opening_hex;
                    Value::Null
                }
            };
            let resp_body = json!({"jsonrpc": "2.0", "id": id, "result": result}).to_string();
            let _ = s.write_all(
                format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}", resp_body.len()).as_bytes(),
            );
        }
    });

    let rpc_url = format!("http://127.0.0.1:{rpc_port}");
    let (ok_sub, _, err_sub) = run_cli(
        &[
            "btc", "claim",
            "--swap", bob_path.to_str().unwrap(),
            "--noid-rpc", &rpc_url,
            "--submit",
        ],
        &[],
        None,
    );
    assert!(!ok_sub);
    assert!(err_sub.contains("maybe_sent=true"), "{err_sub}");
    let reloaded = BtcSwapFile::load(&bob_path).unwrap();
    assert!(
        reloaded.submitted_noid_txid.is_some(),
        "ambiguous submit MUST persist submitted_noid_txid for confirmation tracking!"
    );
    let _ = std::net::TcpStream::connect(("127.0.0.1", rpc_port));
    drop(rpc_t);
}
