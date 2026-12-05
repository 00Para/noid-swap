use sol_htlc::{
    compute_lock_id, create_program_address, ct_eq32, decode_base58_32, encode_base58_32,
    encode_spl_mint, encode_spl_token_account, find_associated_token_address, find_program_address,
    is_on_ed25519_curve, is_public_test_vector_lock_addr, parse_spl_mint, parse_spl_token_account,
    sha256, sha256_slices, ClusterPolicy, HtlcError, HtlcInstruction, LockAccount, LockStatus,
    SplAccountState, SplMintView, SplTokenAccountView, ASSOCIATED_TOKEN_PROGRAM_ID,
    BPF_LOADER_UPGRADEABLE_ID, COMPUTE_BUDGET_PROGRAM_ID, DEVNET_USDC_MINT, KAT_ADDR_ALL_80,
    KAT_ADDR_ALL_FF, KAT_ADDR_ALL_ZERO, KAT_ADDR_SEQ_00_1F, LOCK_ACCOUNT_MAGIC, LOCK_ACCOUNT_SIZE,
    LOCK_ACCOUNT_VERSION, LOCK_ID_DOMAIN, MAINNET_USDC_MINT, MAINNET_USDT_MINT, NATIVE_SOL_MINT,
    PDA_MARKER, SPL_MINT_SIZE, SPL_TOKEN_2022_PROGRAM_ID, SPL_TOKEN_ACCOUNT_SIZE,
    SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID,
};

fn hex_to_32(hex: &str) -> [u8; 32] {
    assert_eq!(hex.len(), 64);
    let mut out = [0u8; 32];
    for i in 0..32 {
        out[i] = u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap();
    }
    out
}

#[test]
fn sha256_nist_fips_180_4_kats_and_multislice() {
    // 1. Empty string
    assert_eq!(
        sha256(b""),
        hex_to_32("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
    );
    // 2. "abc"
    assert_eq!(
        sha256(b"abc"),
        hex_to_32("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    );
    // 3. 56-byte NIST boundary vector (exact padding rollover)
    assert_eq!(
        sha256(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
        hex_to_32("248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1")
    );
    // 4. 64-byte exact single block & 55-byte pre-rollover & 112-byte 2-block
    let msg55 = [0x42u8; 55];
    assert_eq!(sha256(&msg55), equiv_portable::sha256::sha256(&msg55));
    let msg64 = [0x7fu8; 64];
    assert_eq!(sha256(&msg64), equiv_portable::sha256::sha256(&msg64));
    let msg112 = b"abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu";
    assert_eq!(
        sha256(msg112),
        hex_to_32("cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1")
    );
    // 5. 1,000,000 'a's NIST long vector (streamed in chunks without allocating 1MB if desired)
    let block = [b'a'; 1_000];
    let slices: Vec<&[u8]> = (0..1_000).map(|_| &block[..]).collect();
    assert_eq!(
        sha256_slices(&slices),
        hex_to_32("cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0")
    );

    // 6. Multi-slice invariance across arbitrary chunk boundaries
    let mut full = Vec::new();
    for i in 0u8..=250 {
        full.push(i.wrapping_mul(17).wrapping_add(3));
    }
    let expected = equiv_portable::sha256::sha256(&full);
    assert_eq!(sha256(&full), expected);
    // Byte-by-byte slices with empty slices interleaved
    let mut tiny_slices: Vec<&[u8]> = Vec::new();
    tiny_slices.push(&[]);
    for i in 0..full.len() {
        tiny_slices.push(&full[i..i + 1]);
        if i % 7 == 0 {
            tiny_slices.push(&[]);
        }
    }
    assert_eq!(sha256_slices(&tiny_slices), expected);
    // Split around 63/64/65 block edges
    assert_eq!(
        sha256_slices(&[&full[..63], &full[63..65], &full[65..129], &full[129..]]),
        expected
    );
}

#[test]
fn lock_id_exact_160_byte_preimage() {
    let sender = [0x11u8; 32];
    let receiver = [0x22u8; 32];
    let mint = MAINNET_USDT_MINT;
    let amount: u64 = 1_234_567_890;
    let lock_addr = [0x33u8; 32];
    let timelock: i64 = 1_800_000_000;

    let mut preimage = Vec::with_capacity(160);
    preimage.extend_from_slice(LOCK_ID_DOMAIN);
    preimage.extend_from_slice(&sender);
    preimage.extend_from_slice(&receiver);
    preimage.extend_from_slice(&mint);
    preimage.extend_from_slice(&amount.to_le_bytes());
    preimage.extend_from_slice(&lock_addr);
    preimage.extend_from_slice(&timelock.to_le_bytes());
    assert_eq!(preimage.len(), 160);

    let got = compute_lock_id(&sender, &receiver, &mint, amount, &lock_addr, timelock);
    let want = equiv_portable::sha256::sha256(&preimage);
    assert_eq!(got, want);
}

#[test]
fn base58_pinned_solana_ids_and_roundtrips() {
    assert_eq!(SYSTEM_PROGRAM_ID, [0u8; 32]);
    assert_eq!(
        encode_base58_32(&SYSTEM_PROGRAM_ID),
        "11111111111111111111111111111111"
    );

    // Exact canonical byte vectors for SPL Token & SPL Token-2022
    assert_eq!(
        SPL_TOKEN_PROGRAM_ID,
        hex_to_32("06ddf6e1d765a193d9cbe146ceeb79ac1cb485ed5f5b37913a8cf5857eff00a9")
    );
    assert_eq!(
        encode_base58_32(&SPL_TOKEN_PROGRAM_ID),
        "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
    );

    assert_eq!(
        SPL_TOKEN_2022_PROGRAM_ID,
        hex_to_32("06ddf6e1ee758fde18425dbce46ccddab61afc4d83b90d27febdf928d8a18bfc")
    );
    assert_eq!(
        encode_base58_32(&SPL_TOKEN_2022_PROGRAM_ID),
        "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
    );

    // Mainnet USDT, Mainnet USDC, Devnet USDC exact round-trip checks
    assert_eq!(
        encode_base58_32(&MAINNET_USDT_MINT),
        "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"
    );
    assert_eq!(
        decode_base58_32("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"),
        Ok(MAINNET_USDT_MINT)
    );
    assert_eq!(
        encode_base58_32(&MAINNET_USDC_MINT),
        "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
    );
    assert_eq!(
        decode_base58_32("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
        Ok(MAINNET_USDC_MINT)
    );
    assert_eq!(
        encode_base58_32(&DEVNET_USDC_MINT),
        "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU"
    );
    assert_eq!(
        decode_base58_32("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU"),
        Ok(DEVNET_USDC_MINT)
    );

    // Edge keys
    assert_eq!(
        encode_base58_32(&[0xffu8; 32]),
        "JEKNVnkbo3jma5nREBBJCDoXFVeKkD56V3xKrvRmWxFG"
    );
    assert_eq!(
        decode_base58_32("JEKNVnkbo3jma5nREBBJCDoXFVeKkD56V3xKrvRmWxFG"),
        Ok([0xffu8; 32])
    );

    let mut lsb1 = [0u8; 32];
    lsb1[31] = 1;
    let lsb1_b58 = encode_base58_32(&lsb1);
    assert_eq!(lsb1_b58, "11111111111111111111111111111112");
    assert_eq!(decode_base58_32(lsb1_b58.as_str()), Ok(lsb1));

    // Leading-zero sweep across 0..=32 leading zero bytes + pseudorandom payloads
    for leading_zeros in 0..=32 {
        let mut key = [0u8; 32];
        for i in leading_zeros..32 {
            key[i] = ((i * 37 + leading_zeros * 11 + 1) & 0xff) as u8;
            if i == leading_zeros && key[i] == 0 {
                key[i] = 1;
            }
        }
        let encoded = encode_base58_32(&key);
        let decoded = decode_base58_32(encoded.as_str()).expect("round-trip decode");
        assert_eq!(decoded, key);
    }
}

#[test]
fn base58_rejects_malformed_inputs() {
    let invalid_cases = [
        "",
        "1",
        "2",
        "1111111111111111111111111111111",    // 31 '1's (31 zero bytes)
        "111111111111111111111111111111111",  // 33 '1's (33 zero bytes)
        "1111111111111111111111111111112",    // 31 bytes (30 zeros + 1)
        "111111111111111111111111111111112",  // 33 bytes (32 zeros + 1)
        "JEKNVnkbo3jma5nREBBJCDoXFVeKkD56V3xKrvRmWxFH", // 2^256 overflow!
        "1Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // 33 bytes (extra leading '1')
        "0s9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // invalid '0'
        "Os9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // invalid 'O'
        "Is9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // invalid 'I'
        "ls9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // invalid 'l'
        "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNY ", // trailing space
        "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwN",  // 42 chars (< 2^248 => only 31 bytes)
        "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYBB", // > 44 chars
    ];
    for s in invalid_cases {
        assert_eq!(
            decode_base58_32(s),
            Err(HtlcError::InvalidBase58),
            "expected InvalidBase58 for {s:?}"
        );
    }
}

#[test]
fn cluster_policy_and_public_test_vector_checks() {
    assert_eq!(ClusterPolicy::default(), ClusterPolicy::Mainnet);

    let arbitrary = [0x99u8; 32];
    assert!(ClusterPolicy::Mainnet.is_mint_allowed(&NATIVE_SOL_MINT));
    assert!(ClusterPolicy::Mainnet.is_mint_allowed(&MAINNET_USDT_MINT));
    assert!(ClusterPolicy::Mainnet.is_mint_allowed(&MAINNET_USDC_MINT));
    assert!(!ClusterPolicy::Mainnet.is_mint_allowed(&DEVNET_USDC_MINT));
    assert!(!ClusterPolicy::Mainnet.is_mint_allowed(&arbitrary));

    assert!(ClusterPolicy::Devnet.is_mint_allowed(&NATIVE_SOL_MINT));
    assert!(ClusterPolicy::Devnet.is_mint_allowed(&DEVNET_USDC_MINT));
    assert!(!ClusterPolicy::Devnet.is_mint_allowed(&MAINNET_USDT_MINT));
    assert!(!ClusterPolicy::Devnet.is_mint_allowed(&MAINNET_USDC_MINT));
    assert!(!ClusterPolicy::Devnet.is_mint_allowed(&arbitrary));

    let custom = ClusterPolicy::Custom {
        extra_allowed_mint: Some(arbitrary),
    };
    assert!(custom.is_mint_allowed(&NATIVE_SOL_MINT));
    assert!(custom.is_mint_allowed(&arbitrary));
    assert!(!custom.is_mint_allowed(&MAINNET_USDT_MINT));

    let sol_only = ClusterPolicy::Custom {
        extra_allowed_mint: None,
    };
    assert!(sol_only.is_mint_allowed(&NATIVE_SOL_MINT));
    assert!(!sol_only.is_mint_allowed(&arbitrary));

    // Public test-vector gate
    assert!(is_public_test_vector_lock_addr(&[0u8; 32]));
    let zero_addr = sol_poseidon2b::addr_raw(&[0u8; 32]);
    assert_eq!(zero_addr, equiv_portable::addr(&[0u8; 32]));
    assert!(is_public_test_vector_lock_addr(&zero_addr));

    let mut seq = [0u8; 32];
    for (i, b) in seq.iter_mut().enumerate() {
        *b = i as u8;
    }
    let seq_addr = sol_poseidon2b::addr_raw(&seq);
    assert_eq!(seq_addr, equiv_portable::addr(&seq));
    assert!(is_public_test_vector_lock_addr(&seq_addr));

    let safe_secret = [0x42u8; 32];
    let safe_addr = sol_poseidon2b::addr_raw(&safe_secret);
    assert_eq!(safe_addr, equiv_portable::addr(&safe_secret));
    assert!(!is_public_test_vector_lock_addr(&safe_addr));

    // Constant-time equality helper
    assert!(ct_eq32(&safe_addr, &safe_addr));
    let mut flipped = safe_addr;
    flipped[31] ^= 1;
    assert!(!ct_eq32(&safe_addr, &flipped));
}

#[test]
fn precomputed_kat_constants_match_poseidon2b_and_equiv_portable_bit_for_bit() {
    let mut seq = [0u8; 32];
    for (i, b) in seq.iter_mut().enumerate() {
        *b = i as u8;
    }

    let cases: [(&str, [u8; 32], [u8; 32]); 4] = [
        ("all_zero", [0x00u8; 32], KAT_ADDR_ALL_ZERO),
        ("seq_00_1f", seq, KAT_ADDR_SEQ_00_1F),
        ("all_ff", [0xffu8; 32], KAT_ADDR_ALL_FF),
        ("all_80", [0x80u8; 32], KAT_ADDR_ALL_80),
    ];

    assert!(is_public_test_vector_lock_addr(&[0u8; 32]));
    for (label, secret, constant_digest) in cases {
        let sol_digest = sol_poseidon2b::addr_raw(&secret);
        let ref_digest = equiv_portable::addr(&secret);
        assert_eq!(
            constant_digest, sol_digest,
            "KAT constant {label} diverged from sol_poseidon2b::addr_raw"
        );
        assert_eq!(
            constant_digest, ref_digest,
            "KAT constant {label} diverged from equiv_portable::addr"
        );
        assert!(
            is_public_test_vector_lock_addr(&constant_digest),
            "is_public_test_vector_lock_addr missed {label}"
        );

        // Single-bit flip must NOT be falsely flagged.
        let mut flipped = constant_digest;
        flipped[0] ^= 1;
        assert!(
            !is_public_test_vector_lock_addr(&flipped),
            "1-bit flipped {label} falsely flagged"
        );
    }
}

#[test]
fn spl_token_account_and_mint_binary_views() {
    let ta = SplTokenAccountView {
        mint: MAINNET_USDT_MINT,
        owner: [0x11u8; 32],
        amount: 42_000_000,
        delegate: Some([0x22u8; 32]),
        state: SplAccountState::Initialized,
        is_native: Some(2_039_280),
        delegated_amount: 10_000,
        close_authority: Some([0x33u8; 32]),
    };
    let raw = encode_spl_token_account(&ta);
    assert_eq!(raw.len(), SPL_TOKEN_ACCOUNT_SIZE);
    assert_eq!(parse_spl_token_account(&raw), Ok(ta));

    // Corrupt length (truncated & Token-2022 extension trailer)
    assert_eq!(
        parse_spl_token_account(&raw[..164]),
        Err(HtlcError::InvalidTokenAccountData)
    );
    let mut extended = raw.to_vec();
    extended.push(0);
    assert_eq!(
        parse_spl_token_account(&extended),
        Err(HtlcError::InvalidTokenAccountData)
    );

    // Corrupt COption tags and AccountState
    for tag_offset in [72usize, 109, 129] {
        let mut bad = raw;
        bad[tag_offset..tag_offset + 4].copy_from_slice(&2u32.to_le_bytes());
        assert_eq!(
            parse_spl_token_account(&bad),
            Err(HtlcError::InvalidTokenAccountData)
        );
    }
    let mut bad_state = raw;
    bad_state[108] = 3;
    assert_eq!(
        parse_spl_token_account(&bad_state),
        Err(HtlcError::InvalidTokenAccountData)
    );

    // Mint view
    let mint = SplMintView {
        mint_authority: Some([0x44u8; 32]),
        supply: 99_999_999_999,
        decimals: 6,
        is_initialized: true,
        freeze_authority: Some([0x55u8; 32]),
    };
    let raw_mint = encode_spl_mint(&mint);
    assert_eq!(raw_mint.len(), SPL_MINT_SIZE);
    assert_eq!(parse_spl_mint(&raw_mint), Ok(mint));

    assert_eq!(
        parse_spl_mint(&raw_mint[..81]),
        Err(HtlcError::InvalidMintAccountData)
    );
    let mut bad_init = raw_mint;
    bad_init[45] = 2;
    assert_eq!(
        parse_spl_mint(&bad_init),
        Err(HtlcError::InvalidMintAccountData)
    );
    let mut bad_freeze_opt = raw_mint;
    bad_freeze_opt[46..50].copy_from_slice(&99u32.to_le_bytes());
    assert_eq!(
        parse_spl_mint(&bad_freeze_opt),
        Err(HtlcError::InvalidMintAccountData)
    );
}

#[test]
fn lock_account_and_instruction_wire_codecs() {
    let lock = LockAccount {
        status: LockStatus::Claimed,
        escrow_bump: 253,
        vault_bump: 251,
        lock_id: [0x12u8; 32],
        sender: [0x34u8; 32],
        receiver: [0x56u8; 32],
        mint: MAINNET_USDC_MINT,
        lock_addr: [0x78u8; 32],
        amount: 500_000_000,
        timelock: 1_900_000_000,
        rent_lamports: 2_477_760,
        revealed_secret: [0x9au8; 32],
    };
    let raw = lock.to_bytes();
    assert_eq!(raw.len(), LOCK_ACCOUNT_SIZE);
    assert_eq!(&raw[0..8], &LOCK_ACCOUNT_MAGIC);
    assert_eq!(raw[8], LOCK_ACCOUNT_VERSION);
    assert_eq!(raw[9], LockStatus::Claimed as u8);
    assert_eq!(raw[10], 253);
    assert_eq!(raw[11], 251);
    assert_eq!(LockAccount::decode(&raw), Ok(lock));

    // Reject wrong length, magic, version, status, and non-zero secret while Open/Refunded
    assert_eq!(
        LockAccount::decode(&raw[..227]),
        Err(HtlcError::InvalidAccountDataLength)
    );
    let mut long = raw.to_vec();
    long.push(0);
    assert_eq!(
        LockAccount::decode(&long),
        Err(HtlcError::InvalidAccountDataLength)
    );

    let mut bad_magic = raw;
    bad_magic[7] ^= 1;
    assert_eq!(
        LockAccount::decode(&bad_magic),
        Err(HtlcError::InvalidAccountMagic)
    );

    let mut bad_ver = raw;
    bad_ver[8] = 2;
    assert_eq!(
        LockAccount::decode(&bad_ver),
        Err(HtlcError::UnsupportedAccountVersion)
    );

    let mut bad_status = raw;
    bad_status[9] = 0;
    assert_eq!(
        LockAccount::decode(&bad_status),
        Err(HtlcError::InvalidLockStatus)
    );

    // Open with non-zero secret -> CorruptAccountState
    let mut corrupt_open = raw;
    corrupt_open[9] = LockStatus::Open as u8;
    assert_eq!(
        LockAccount::decode(&corrupt_open),
        Err(HtlcError::CorruptAccountState)
    );

    // Refunded with non-zero secret -> CorruptAccountState
    let mut corrupt_refunded = raw;
    corrupt_refunded[9] = LockStatus::Refunded as u8;
    assert_eq!(
        LockAccount::decode(&corrupt_refunded),
        Err(HtlcError::CorruptAccountState)
    );

    // Native SOL with non-zero vault_bump -> CorruptAccountState
    let mut corrupt_native_bump = LockAccount {
        status: LockStatus::Open,
        escrow_bump: 254,
        vault_bump: 1,
        lock_id: [0x12u8; 32],
        sender: [0x34u8; 32],
        receiver: [0x56u8; 32],
        mint: NATIVE_SOL_MINT,
        lock_addr: [0x78u8; 32],
        amount: 100,
        timelock: 1_900_000_000,
        rent_lamports: 2_477_760,
        revealed_secret: [0u8; 32],
    }
    .to_bytes();
    assert_eq!(
        LockAccount::decode(&corrupt_native_bump),
        Err(HtlcError::CorruptAccountState)
    );
    corrupt_native_bump[11] = 0;
    assert!(LockAccount::decode(&corrupt_native_bump).is_ok());

    // Zero amount / zero timelock / zero lock_addr in account bytes -> CorruptAccountState
    let mut zero_amt = corrupt_native_bump;
    zero_amt[172..180].fill(0);
    assert_eq!(
        LockAccount::decode(&zero_amt),
        Err(HtlcError::CorruptAccountState)
    );
    let mut zero_tl = corrupt_native_bump;
    zero_tl[180..188].fill(0);
    assert_eq!(
        LockAccount::decode(&zero_tl),
        Err(HtlcError::CorruptAccountState)
    );
    let mut zero_addr = corrupt_native_bump;
    zero_addr[140..172].fill(0);
    assert_eq!(
        LockAccount::decode(&zero_addr),
        Err(HtlcError::CorruptAccountState)
    );

    // Instruction codec exact lengths + truncation/trailing rejection
    let ixs = [
        (
            HtlcInstruction::InitLock {
                receiver: [0x11u8; 32],
                mint: MAINNET_USDT_MINT,
                lock_addr: [0x22u8; 32],
                amount: 123_456,
                timelock: 1_800_000_000,
            },
            113usize,
        ),
        (
            HtlcInstruction::Claim {
                lock_id: [0x33u8; 32],
                secret: [0x44u8; 32],
            },
            65usize,
        ),
        (
            HtlcInstruction::Refund {
                lock_id: [0x55u8; 32],
            },
            33usize,
        ),
        (
            HtlcInstruction::Close {
                lock_id: [0x66u8; 32],
            },
            33usize,
        ),
    ];

    assert_eq!(
        HtlcInstruction::decode(&[]),
        Err(HtlcError::InvalidInstructionData)
    );
    assert_eq!(
        HtlcInstruction::decode(&[4u8; 33]),
        Err(HtlcError::UnknownInstructionTag)
    );

    for (ix, expected_len) in ixs {
        let (buf, len) = ix.encode_to_array();
        assert_eq!(len, expected_len);
        assert_eq!(HtlcInstruction::decode(&buf[..len]), Ok(ix));

        // 1 byte truncated
        assert_eq!(
            HtlcInstruction::decode(&buf[..len - 1]),
            Err(HtlcError::InvalidInstructionLength)
        );
        // 1 trailing byte
        let mut with_tail = buf[..len].to_vec();
        with_tail.push(0);
        assert_eq!(
            HtlcInstruction::decode(&with_tail),
            Err(HtlcError::InvalidInstructionLength)
        );
        // Small output buffer
        let mut tiny = [0u8; 4];
        assert_eq!(ix.encode(&mut tiny), Err(HtlcError::BufferTooSmall));
    }
}

#[test]
fn htlc_error_codes_are_unique_and_stable() {
    use std::collections::BTreeSet;
    let all = [
        HtlcError::InvalidInstructionData,
        HtlcError::UnknownInstructionTag,
        HtlcError::InvalidInstructionLength,
        HtlcError::InvalidAccountCount,
        HtlcError::MissingRequiredSignature,
        HtlcError::AccountNotWritable,
        HtlcError::InvalidAccountOwner,
        HtlcError::InvalidSystemProgram,
        HtlcError::InvalidTokenProgram,
        HtlcError::Token2022NotSupported,
        HtlcError::InvalidPda,
        HtlcError::AccountAlreadyInitialized,
        HtlcError::DuplicateAccount,
        HtlcError::InvalidAccountDataLength,
        HtlcError::InvalidAccountMagic,
        HtlcError::UnsupportedAccountVersion,
        HtlcError::InvalidLockStatus,
        HtlcError::CorruptAccountState,
        HtlcError::LockIdMismatch,
        HtlcError::ZeroAmount,
        HtlcError::InvalidLockAddr,
        HtlcError::InvalidPartyPubkey,
        HtlcError::SelfSwapNotAllowed,
        HtlcError::MintNotAllowed,
        HtlcError::TimelockNotInFuture,
        HtlcError::LockExpired,
        HtlcError::TimelockNotReached,
        HtlcError::InvalidSecret,
        HtlcError::UnauthorizedSender,
        HtlcError::UnauthorizedReceiver,
        HtlcError::LockAlreadyClaimed,
        HtlcError::LockAlreadyRefunded,
        HtlcError::LockStillOpen,
        HtlcError::InvalidMintAccount,
        HtlcError::InvalidMintAccountData,
        HtlcError::InvalidTokenAccountData,
        HtlcError::TokenAccountFrozen,
        HtlcError::TokenAccountMintMismatch,
        HtlcError::TokenAccountOwnerMismatch,
        HtlcError::UnexpectedTokenAccountAuthority,
        HtlcError::PostTransferBalanceMismatch,
        HtlcError::InsufficientFunds,
        HtlcError::InsufficientRentBalance,
        HtlcError::ArithmeticOverflow,
        HtlcError::InvalidBase58,
        HtlcError::BufferTooSmall,
        HtlcError::PdaDerivationFailed,
        HtlcError::InsufficientComputeUnits,
        HtlcError::SysvarUnavailable,
    ];
    let mut codes = BTreeSet::new();
    for e in all {
        assert!(e.code() >= 0x6001 && e.code() <= 0x60ff);
        assert!(codes.insert(e.code()), "duplicate error code for {e:?}");
        let formatted = format!("{e}");
        assert!(formatted.contains("0x60"));
    }
    assert_eq!(codes.len(), all.len());
}

#[test]
fn ed25519_curve_and_official_solana_sdk_pda_vectors() {
    // Exported pinned Solana program IDs round-trip cleanly.
    assert_eq!(
        encode_base58_32(&BPF_LOADER_UPGRADEABLE_ID),
        "BPFLoaderUpgradeab1e11111111111111111111111"
    );
    assert_eq!(
        encode_base58_32(&ASSOCIATED_TOKEN_PROGRAM_ID),
        "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
    );
    assert_eq!(
        encode_base58_32(&COMPUTE_BUDGET_PROGRAM_ID),
        "ComputeBudget111111111111111111111111111111"
    );

    // Known Ed25519 curve points & non-curve edge cases:
    // Identity (0, 1): y = 1 => u = 0 => on curve (both sign bits).
    let mut id_pos = [0u8; 32];
    id_pos[0] = 1;
    let mut id_neg = id_pos;
    id_neg[31] = 0x80;
    assert!(is_on_ed25519_curve(&id_pos));
    assert!(is_on_ed25519_curve(&id_neg));
    // y = 0: u = -1, v = 1, x^2 = -1 has square root in F_p => on curve.
    assert!(is_on_ed25519_curve(&[0u8; 32]));
    // Ed25519 basepoint B (y = 4/5 mod p): 58666666...66666666 in LE.
    let basepoint_b = hex_to_32("5866666666666666666666666666666666666666666666666666666666666666");
    assert!(is_on_ed25519_curve(&basepoint_b));
    // Non-canonical y = p (= 2^255 - 19 -> reduces to 0 mod p -> on curve).
    let mut y_eq_p = [0xffu8; 32];
    y_eq_p[0] = 0xed;
    y_eq_p[31] = 0x7f;
    assert!(is_on_ed25519_curve(&y_eq_p));
    // Non-canonical y = p + 1 (= 2^255 - 18 -> reduces to 1 mod p -> on curve).
    let mut y_eq_p1 = [0xffu8; 32];
    y_eq_p1[0] = 0xee;
    y_eq_p1[31] = 0x7f;
    assert!(is_on_ed25519_curve(&y_eq_p1));

    // Exact curve parity bitmask for y = 0..32 (verified against curve25519-dalek & sol/src/ed25519.js),
    // including sign-bit (bit 255) invariance and non-canonical y = p + k reduction!
    let expected_y_0_31 = b"11011110011000111011010111111110";
    for (i, &ch) in expected_y_0_31.iter().enumerate() {
        let want = ch == b'1';
        let mut pt = [0u8; 32];
        pt[0] = i as u8;
        assert_eq!(is_on_ed25519_curve(&pt), want, "y={i} curve parity mismatch");
        pt[31] = 0x80; // flip sign bit
        assert_eq!(is_on_ed25519_curve(&pt), want, "y={i} (neg) curve parity mismatch");
    }
    // Non-canonical y = p + 2 (= 2^255 - 17 -> reduces to 2 mod p -> OFF curve) vs p + 3 (ON curve).
    let mut y_eq_p2 = [0xffu8; 32];
    y_eq_p2[0] = 0xef;
    y_eq_p2[31] = 0x7f;
    assert!(!is_on_ed25519_curve(&y_eq_p2));
    y_eq_p2[0] = 0xf0;
    assert!(is_on_ed25519_curve(&y_eq_p2));

    // Official `solana-sdk` PDA test vectors (`agave/sdk/pubkey/src/lib.rs::tests::test_create_program_address`).
    let bpf_loader = decode_base58_32("BPFLoader1111111111111111111111111111111111").unwrap();

    // `[b"", &[0]]` hashes onto the Ed25519 curve -> MUST be rejected (`None`)!
    assert_eq!(create_program_address(&[b"", &[0u8]], &bpf_loader), None);
    let on_curve_hash = sha256_slices(&[b"", &[0u8], &bpf_loader, PDA_MARKER]);
    assert!(is_on_ed25519_curve(&on_curve_hash));

    // Exact official off-curve vectors:
    let pda1 = create_program_address(&[b"", &[1u8]], &bpf_loader).expect("off-curve PDA 1");
    assert_eq!(
        encode_base58_32(&pda1),
        "3gF2KMe9KiC6FNVBmfg9i267aMPvK37FewCip4eGBFcT"
    );
    assert!(!is_on_ed25519_curve(&pda1));

    let pda2 = create_program_address(&["☉".as_bytes()], &bpf_loader).expect("off-curve PDA 2");
    assert_eq!(
        encode_base58_32(&pda2),
        "7ytmC1nT1xY4RfxCV2ZgyA7UakC93do5ZdyhdF3EtPj7"
    );
    assert!(!is_on_ed25519_curve(&pda2));

    let pda3 = create_program_address(&[b"Talking", b"Squirrels"], &bpf_loader)
        .expect("off-curve PDA 3");
    assert_eq!(
        encode_base58_32(&pda3),
        "HwRVBufQ4haG5XSgpspwKtNd3PC9GM9m1196uJW36vds"
    );
    assert!(!is_on_ed25519_curve(&pda3));

    // Seed limit enforcement:
    assert_eq!(create_program_address(&[&[0u8; 33]], &bpf_loader), None);
    let seventeen: [&[u8]; 17] = [b"a"; 17];
    assert_eq!(create_program_address(&seventeen, &bpf_loader), None);
    let sixteen: [&[u8]; 16] = [b"a"; 16];
    assert_eq!(find_program_address(&sixteen, &bpf_loader), None);

    // `find_program_address` finds the highest off-curve bump and skips only on-curve bumps.
    let mut saw_255 = false;
    let mut saw_lower = false;
    for i in 0u8..30 {
        let seed = format!("htlc_v1_test_{i}");
        let (pda, bump) = find_program_address(&[seed.as_bytes()], &bpf_loader).unwrap();
        if bump == 255 {
            saw_255 = true;
        } else {
            saw_lower = true;
        }
        assert_eq!(
            create_program_address(&[seed.as_bytes(), &[bump]], &bpf_loader),
            Some(pda)
        );
        assert!(!is_on_ed25519_curve(&pda));
        for higher in (bump as u16 + 1)..=255 {
            let hb = higher as u8;
            assert_eq!(
                create_program_address(&[seed.as_bytes(), &[hb]], &bpf_loader),
                None
            );
            let h = sha256_slices(&[seed.as_bytes(), &[hb], &bpf_loader, PDA_MARKER]);
            assert!(is_on_ed25519_curve(&h));
        }
    }
    assert!(saw_255 && saw_lower);

    // `find_associated_token_address` matches standard ATA derivation and is off-curve.
    let owner = [0x22u8; 32];
    let (ata, ata_bump) = find_associated_token_address(&owner, &MAINNET_USDC_MINT).unwrap();
    assert!(!is_on_ed25519_curve(&ata));
    assert_eq!(
        find_program_address(
            &[&owner, &SPL_TOKEN_PROGRAM_ID, &MAINNET_USDC_MINT],
            &ASSOCIATED_TOKEN_PROGRAM_ID
        ),
        Some((ata, ata_bump))
    );
}
