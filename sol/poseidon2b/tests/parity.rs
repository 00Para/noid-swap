use std::hint::black_box;
use std::path::PathBuf;
use std::time::Instant;

use sol_poseidon2b::{
    addr_raw, addr_stock, clmul32, clmul64, derive, estimate_sbpf_cus, flat_to_tower, gf_mul,
    gf_sqr, mds_full, mds_partial, permute, permute_flat, tower_to_flat, MIN_CLAIM_COMPUTE_UNITS,
    RECOMMENDED_CLAIM_COMPUTE_UNITS,
};

/// Deterministic SplitMix64 PRNG (zero dependencies, reproducible across runs).
struct SplitMix64(u64);

impl SplitMix64 {
    fn new(seed: u64) -> Self {
        Self(seed)
    }

    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn next_u128(&mut self) -> u128 {
        let lo = self.next_u64() as u128;
        let hi = self.next_u64() as u128;
        lo | (hi << 64)
    }

    fn next_bytes32(&mut self) -> [u8; 32] {
        let mut out = [0u8; 32];
        for chunk in out.chunks_exact_mut(8) {
            chunk.copy_from_slice(&self.next_u64().to_le_bytes());
        }
        out
    }
}

fn ref_clmul64(a: u64, b: u64) -> u128 {
    let mut r = 0u128;
    let a = a as u128;
    for i in 0..64 {
        if ((b >> i) & 1) == 1 {
            r ^= a << i;
        }
    }
    r
}

fn hex_to_bytes32(s: &str) -> [u8; 32] {
    assert_eq!(s.len(), 64);
    let mut out = [0u8; 32];
    let bytes = s.as_bytes();
    let nibble = |c: u8| -> u8 {
        match c {
            b'0'..=b'9' => c - b'0',
            b'a'..=b'f' => c - b'a' + 10,
            b'A'..=b'F' => c - b'A' + 10,
            _ => panic!("invalid hex char"),
        }
    };
    for i in 0..32 {
        out[i] = (nibble(bytes[2 * i]) << 4) | nibble(bytes[2 * i + 1]);
    }
    out
}

#[test]
fn clmul64_exhaustive_edges_and_10k_prng() {
    // All 64 x 64 single-bit products
    for i in 0..64 {
        for j in 0..64 {
            let a = 1u64 << i;
            let b = 1u64 << j;
            assert_eq!(clmul64(a, b), 1u128 << (i + j));
        }
    }

    // Carry-stress and boundary patterns
    let patterns: &[u64] = &[
        0,
        1,
        2,
        3,
        0x0000_0000_FFFF_FFFF,
        0xFFFF_FFFF_0000_0000,
        0xFFFF_FFFF_FFFF_FFFF,
        0x5555_5555_5555_5555,
        0xAAAA_AAAA_AAAA_AAAA,
        0x1111_1111_1111_1111,
        0x2222_2222_2222_2222,
        0x4444_4444_4444_4444,
        0x8888_8888_8888_8888,
        0x0F0F_0F0F_0F0F_0F0F,
        0xF0F0_F0F0_F0F0_F0F0,
        0x00FF_00FF_00FF_00FF,
        0xFF00_FF00_FF00_FF00,
        0x8000_0000_0000_0001,
        0x7FFF_FFFF_FFFF_FFFF,
        0x8000_0000_8000_0000,
        0x7FFF_FFFF_7FFF_FFFF,
    ];
    for &a in patterns {
        for &b in patterns {
            assert_eq!(clmul64(a, b), ref_clmul64(a, b), "clmul64({a:#x}, {b:#x})");
            assert_eq!(
                clmul32(a as u32, b as u32) as u128,
                ref_clmul64(a as u32 as u64, b as u32 as u64)
            );
        }
    }

    // 10,000 deterministic PRNG pairs
    let mut rng = SplitMix64::new(0xC100_0064_CAFE_BABE);
    for idx in 0..10_000 {
        let a = rng.next_u64();
        let b = rng.next_u64();
        assert_eq!(
            clmul64(a, b),
            ref_clmul64(a, b),
            "clmul64 PRNG mismatch at idx={idx}: a={a:#x}, b={b:#x}"
        );
    }
}

#[test]
fn gf_mul_and_gf_sqr_edges_and_10k_prng_vs_equiv_portable() {
    // 1. Edge patterns + carry-stress vectors
    let mut edges = vec![
        0u128,
        1,
        2,
        3,
        0x87,
        u128::MAX,
        u128::MAX ^ 1,
        1u128 << 127,
        (1u128 << 127) | 1,
        0x5555_5555_5555_5555_5555_5555_5555_5555,
        0xAAAA_AAAA_AAAA_AAAA_AAAA_AAAA_AAAA_AAAA,
        0x1111_1111_1111_1111_1111_1111_1111_1111,
        0x8888_8888_8888_8888_8888_8888_8888_8888,
        0x0F0F_0F0F_0F0F_0F0F_0F0F_0F0F_0F0F_0F0F,
        0xF0F0_F0F0_F0F0_F0F0_F0F0_F0F0_F0F0_F0F0,
        0xFFFF_FFFF_FFFF_FFFF_0000_0000_0000_0000,
        0x0000_0000_0000_0000_FFFF_FFFF_FFFF_FFFF,
        0xFFFF_FFFF_0000_0000_FFFF_FFFF_0000_0000,
        0x0000_FFFF_0000_FFFF_0000_FFFF_0000_FFFF,
    ];
    // Include single-bit powers around critical boundaries (0..8, 30..34, 61..66, 94..98, 120..128)
    for k in [
        0, 1, 2, 3, 4, 7, 8, 30, 31, 32, 33, 56, 57, 62, 63, 64, 65, 95, 96, 120, 121, 125, 126,
        127,
    ] {
        edges.push(1u128 << k);
    }

    for &a in &edges {
        assert_eq!(gf_sqr(a), equiv_portable::gf_sqr(a), "gf_sqr edge {a:#x}");
        assert_eq!(gf_sqr(a), gf_mul(a, a), "gf_sqr != gf_mul(a,a) edge {a:#x}");
        for &b in &edges {
            assert_eq!(
                gf_mul(a, b),
                equiv_portable::gf_mul(a, b),
                "gf_mul edge ({a:#x}, {b:#x})"
            );
        }
    }

    // All 128 single-bit powers squared & multiplied against u128::MAX and 1<<127
    for k in 0..128 {
        let bit = 1u128 << k;
        assert_eq!(gf_sqr(bit), equiv_portable::gf_sqr(bit));
        assert_eq!(gf_mul(bit, u128::MAX), equiv_portable::gf_mul(bit, u128::MAX));
        assert_eq!(
            gf_mul(bit, 1u128 << 127),
            equiv_portable::gf_mul(bit, 1u128 << 127)
        );
    }

    // 2. 10,000 deterministic PRNG vectors verified bit-for-bit against equiv_portable
    let mut rng = SplitMix64::new(0x6F12_8000_DEAD_BEEF);
    for idx in 0..10_000 {
        let a = rng.next_u128();
        let b = rng.next_u128();
        assert_eq!(
            gf_mul(a, b),
            equiv_portable::gf_mul(a, b),
            "gf_mul mismatch at idx={idx}: a={a:#x}, b={b:#x}"
        );
        assert_eq!(
            gf_sqr(a),
            equiv_portable::gf_sqr(a),
            "gf_sqr mismatch at idx={idx}: a={a:#x}"
        );
        assert_eq!(
            gf_sqr(a),
            gf_mul(a, a),
            "gf_sqr != gf_mul(a,a) at idx={idx}: a={a:#x}"
        );
    }
}

#[test]
fn basis_conversions_1k_prng_and_edges_vs_equiv_portable() {
    // Edges + all 128 basis vectors
    let mut fixed = vec![
        0u128,
        1,
        u128::MAX,
        0x5555_5555_5555_5555_5555_5555_5555_5555,
        0xAAAA_AAAA_AAAA_AAAA_AAAA_AAAA_AAAA_AAAA,
    ];
    for k in 0..128 {
        fixed.push(1u128 << k);
    }
    for x in fixed {
        let f = tower_to_flat(x);
        let t = flat_to_tower(x);
        assert_eq!(f, equiv_portable::tower_to_flat(x));
        assert_eq!(t, equiv_portable::flat_to_tower(x));
        assert_eq!(flat_to_tower(f), x);
        assert_eq!(tower_to_flat(t), x);
    }

    // 1,000 deterministic PRNG vectors
    let mut rng = SplitMix64::new(0xBA51_57AB_1E00_1000);
    for idx in 0..1_000 {
        let x = rng.next_u128();
        let f = tower_to_flat(x);
        let t = flat_to_tower(x);
        assert_eq!(
            f,
            equiv_portable::tower_to_flat(x),
            "tower_to_flat mismatch at idx={idx}"
        );
        assert_eq!(
            t,
            equiv_portable::flat_to_tower(x),
            "flat_to_tower mismatch at idx={idx}"
        );
        assert_eq!(flat_to_tower(f), x);
        assert_eq!(tower_to_flat(t), x);
    }
}

#[test]
fn mds_and_permute_1k_prng_vs_equiv_portable() {
    let mut rng = SplitMix64::new(0x505E_1D02_BEEF_1000);

    // Check factored mds_full & mds_partial against direct matrix multiplication on 256 random states
    for _ in 0..256 {
        let st = [rng.next_u128(), rng.next_u128(), rng.next_u128(), rng.next_u128()];

        let mut got_f = st;
        mds_full(&mut got_f);
        let mut want_f = [0u128; 4];
        for i in 0..4 {
            for j in 0..4 {
                want_f[i] ^= equiv_portable::gf_mul(
                    st[j],
                    equiv_portable::tower_to_flat(sol_poseidon2b::constants::MDS_FULL[i][j]),
                );
            }
        }
        assert_eq!(got_f, want_f);

        let mut got_p = st;
        mds_partial(&mut got_p);
        let mut want_p = [0u128; 4];
        for i in 0..4 {
            for j in 0..4 {
                want_p[i] ^= equiv_portable::gf_mul(
                    st[j],
                    equiv_portable::tower_to_flat(sol_poseidon2b::constants::MDS_PARTIAL[i][j]),
                );
            }
        }
        assert_eq!(got_p, want_p);
    }

    // Check permute & permute_flat on edges + 1,000 random states
    let edge_states = [
        [0u128; 4],
        [1, 0, 1, 0],
        [u128::MAX; 4],
        [1, 2, 3, 4],
        [0, 0, 0x414444524649585Fu128 << 64, 0x414444524649585Fu128],
    ];
    for st in edge_states {
        let mut a = st;
        let mut b = st;
        permute(&mut a);
        equiv_portable::permute(&mut b);
        assert_eq!(a, b);

        let mut af = st;
        let mut bf = st;
        permute_flat(&mut af);
        equiv_portable::permute_flat(&mut bf);
        assert_eq!(af, bf);
    }

    for idx in 0..1_000 {
        let st = [rng.next_u128(), rng.next_u128(), rng.next_u128(), rng.next_u128()];
        let mut a = st;
        let mut b = st;
        permute(&mut a);
        equiv_portable::permute(&mut b);
        assert_eq!(a, b, "permute mismatch at idx={idx}");
    }
}

#[test]
fn addr_raw_edges_and_10k_prng_vs_equiv_portable() {
    // Required edge secrets
    let mut one_first = [0u8; 32];
    one_first[0] = 1;
    let mut one_last = [0u8; 32];
    one_last[31] = 1;
    let mut seq = [0u8; 32];
    for (i, b) in seq.iter_mut().enumerate() {
        *b = i as u8;
    }

    let mut edges = vec![
        [0u8; 32],
        [0xffu8; 32],
        one_first,
        one_last,
        seq,
        [0x80u8; 32],
        [0x55u8; 32],
        [0xaau8; 32],
    ];
    // All 256 single-bit secrets
    for bit in 0..256 {
        let mut s = [0u8; 32];
        s[bit / 8] = 1u8 << (bit % 8);
        edges.push(s);
    }

    for (i, s) in edges.iter().enumerate() {
        assert_eq!(
            addr_raw(s),
            equiv_portable::addr(s),
            "addr_raw edge mismatch at i={i}"
        );
    }

    // 10,000 deterministic PRNG secrets verified bit-for-bit against equiv_portable::addr
    let mut rng = SplitMix64::new(0xADD4_F1E0_0001_0000);
    for idx in 0..10_000 {
        let secret = rng.next_bytes32();
        assert_eq!(
            addr_raw(&secret),
            equiv_portable::addr(&secret),
            "addr_raw PRNG mismatch at idx={idx}"
        );
    }
}

#[test]
fn derive_and_addr_stock_parity_vs_equiv_portable() {
    let mut seq = [0u8; 32];
    for (i, b) in seq.iter_mut().enumerate() {
        *b = i as u8;
    }
    assert_eq!(derive(&seq, 0), equiv_portable::derive(&seq, 0));
    assert_eq!(addr_stock(&seq), equiv_portable::statement_stock(&seq).1);

    let mut rng = SplitMix64::new(0xD381_7E00_570C_0001);
    for idx in 0..100 {
        let master = rng.next_bytes32();
        let child_idx = (rng.next_u64() & 0xffff_ffff) as u32;
        assert_eq!(
            derive(&master, child_idx),
            equiv_portable::derive(&master, child_idx),
            "derive mismatch at idx={idx}"
        );
        assert_eq!(
            addr_stock(&master),
            equiv_portable::statement_stock(&master).1,
            "addr_stock mismatch at idx={idx}"
        );
    }
}

#[test]
fn kat_parity_with_eth_htlc_poseidon_v2_and_vendor_vectors() {
    // 1. Hardcoded KATs from eth/test/HTLCPoseidonV2.test.js & eth/test/vectors/addr-vectors.bin
    let v_zero_secret = [0u8; 32];
    let v_zero_addr =
        hex_to_bytes32("ce26bb184080764568cbf9fee066c3b973e2e143999b05bfe4aa4d7e84be5035");
    assert_eq!(addr_raw(&v_zero_secret), v_zero_addr);

    let v_ones_secret = [0xffu8; 32];
    let v_ones_addr =
        hex_to_bytes32("8a86bdfd341e5811d76c35ec3b4f45045cad636db9348e1571c55e7543994274");
    assert_eq!(addr_raw(&v_ones_secret), v_ones_addr);

    let mut v_published_secret = [0u8; 32];
    for (i, b) in v_published_secret.iter_mut().enumerate() {
        *b = i as u8;
    }
    let v_published_addr =
        hex_to_bytes32("f8183db204ffb765c7015d851c1754e4974c675b975c6738d9f6d138eb7212cf");
    assert_eq!(addr_raw(&v_published_secret), v_published_addr);

    let v_80_secret = [0x80u8; 32];
    let v_80_addr =
        hex_to_bytes32("6d8ef9804a7ffcfd4ca8a3dfb4fe15b74e34210394654784b5418370c190805b");
    assert_eq!(addr_raw(&v_80_secret), v_80_addr);

    // 2. Full vendor binary vectors file from eth/test/vectors/addr-vectors.bin (12,299 records)
    let vec_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../eth/test/vectors/addr-vectors.bin");
    let raw = std::fs::read(&vec_path).expect("eth/test/vectors/addr-vectors.bin must exist");
    assert_eq!(raw.len() % 64, 0);
    let count = raw.len() / 64;
    assert_eq!(count, 12_299, "unexpected vendor vector count");

    for i in 0..count {
        let mut secret = [0u8; 32];
        let mut expected = [0u8; 32];
        secret.copy_from_slice(&raw[i * 64..i * 64 + 32]);
        expected.copy_from_slice(&raw[i * 64 + 32..i * 64 + 64]);
        assert_eq!(
            addr_raw(&secret),
            expected,
            "vendor KAT mismatch at record {i}"
        );
    }
    println!("Verified all {count} Parano1d vendor KAT vectors from addr-vectors.bin (0 mismatches).");
}

#[test]
fn print_sbpf_cost_report_and_benchmark_vs_equiv_portable() {
    let report = estimate_sbpf_cus();
    let rendered = format!("{report}");
    print!("\n{rendered}");

    // Honest 2-address sBPF cost model & unmeasured disclosure invariants.
    assert!(rendered.contains("ESTIMATED (unmeasured until cargo build-sbf / mollusk)"));
    assert!(rendered.contains("set_compute_unit_limit >= 700_000"));
    assert!(rendered.contains("host/structural estimate"));
    assert_eq!(report.cus_per_clmul32, 72);
    assert_eq!(report.cus_per_clmul64, 240);
    assert_eq!(report.cus_per_gf_mul_reduce, 45);
    assert_eq!(report.cus_per_gf_mul, 789);
    assert_eq!(report.cus_per_gf_sqr, 145);
    assert_eq!(report.cus_per_basis_conv, 340);
    assert_eq!(report.cus_addr_raw_ideal, 383_236);
    assert_eq!(report.cus_addr_raw_estimated, 440_721);
    assert_eq!(MIN_CLAIM_COMPUTE_UNITS, 600_000);
    assert_eq!(RECOMMENDED_CLAIM_COMPUTE_UNITS, 700_000);
    assert!(report.cus_addr_raw_estimated < MIN_CLAIM_COMPUTE_UNITS);
    assert!(RECOMMENDED_CLAIM_COMPUTE_UNITS < report.solana_max_tx_cu_limit);

    let mut rng = SplitMix64::new(0xBE4C_4000_501A_4A00);
    const N: usize = 2_000;
    let inputs: Vec<[u8; 32]> = (0..N).map(|_| rng.next_bytes32()).collect();

    // Warm-up
    let mut sink = [0u8; 32];
    for s in inputs.iter().take(64) {
        let a = addr_raw(black_box(s));
        let b = equiv_portable::addr(black_box(s));
        assert_eq!(a, b);
        sink[0] ^= a[0];
    }

    let t0 = Instant::now();
    let mut acc_sol = 0u8;
    for s in &inputs {
        let out = addr_raw(black_box(s));
        acc_sol ^= out[0];
    }
    let dt_sol = t0.elapsed();

    let t1 = Instant::now();
    let mut acc_ref = 0u8;
    for s in &inputs {
        let out = equiv_portable::addr(black_box(s));
        acc_ref ^= out[0];
    }
    let dt_ref = t1.elapsed();

    black_box(sink);
    assert_eq!(acc_sol, acc_ref);

    let ns_sol = dt_sol.as_nanos() as f64 / N as f64;
    let ns_ref = dt_ref.as_nanos() as f64 / N as f64;
    let speedup = ns_ref / ns_sol;
    println!(
        "Benchmark ({N} calls, {} build): sol_poseidon2b::addr_raw = {:.1} ns/call vs equiv_portable::addr = {:.1} ns/call ({:.2}x speedup)\n",
        if cfg!(debug_assertions) { "debug" } else { "release" },
        ns_sol,
        ns_ref,
        speedup,
    );
}
