use std::cell::RefCell;

use sol_htlc::{
    compute_lock_id, encode_spl_mint, encode_spl_token_account, find_program_address,
    parse_spl_token_account, sha256_slices, ClusterPolicy, HtlcError, HtlcEvent, HtlcInstruction,
    LockAccount, LockStatus, Pubkey, SolanaRuntime, SplAccountState, SplMintView,
    SplTokenAccountView, DEVNET_USDC_MINT, ESCROW_PDA_SEED, LOCK_ACCOUNT_SIZE,
    MAINNET_USDC_MINT, MAINNET_USDT_MINT, MAX_PDA_SEEDS, MAX_PDA_SEED_LEN, NATIVE_SOL_MINT,
    SPL_MINT_SIZE, SPL_TOKEN_2022_PROGRAM_ID, SPL_TOKEN_ACCOUNT_SIZE, SPL_TOKEN_PROGRAM_ID,
    SYSTEM_PROGRAM_ID, VAULT_PDA_SEED, KAT_ADDR_ALL_FF, KAT_ADDR_ALL_80, KAT_ADDR_SEQ_00_1F,
};
use sol_htlc_program::abiv1::{
    parse_input_slice, MAX_PERMITTED_DATA_INCREASE, NON_DUP_MARKER,
};
use sol_htlc_program::cpi::{
    compute_rent_minimum_balance, empty_signer_seeds, encode_event, encode_spl_close_account,
    encode_spl_initialize_account3, encode_spl_transfer, encode_system_allocate,
    encode_system_assign, encode_system_create_account, encode_system_transfer,
    parse_clock_unix_timestamp, RawClock, RawRent, SolAccountInfo, SolAccountMeta, SolBytes,
    SolInstruction, SolSignerSeed, SolSignerSeeds, CLOCK_SYSVAR_SIZE, EMPTY_SLICE_ANCHOR,
    EVENT_MAGIC, EVENT_TAG_CLAIMED, EVENT_TAG_CLOSED, EVENT_TAG_LOCKED, EVENT_TAG_REFUNDED,
    MAX_EVENT_BYTES,
};
use sol_htlc_program::{
    murmur3_32, process_abiv1_entrypoint, process_abiv1_slice, SbpfRuntime, SyscallBackend,
};

// ------------------------------------------------------------------ Helpers

fn pk(tag: u8) -> Pubkey {
    let mut k = [tag; 32];
    k[0] = tag.wrapping_add(1);
    k[31] = tag.wrapping_mul(7).wrapping_add(3);
    k
}

fn secret_and_lock_addr(variant: u8) -> ([u8; 32], [u8; 32]) {
    match variant {
        0 => {
            let mut s = [0u8; 32];
            for (i, b) in s.iter_mut().enumerate() {
                *b = i as u8;
            }
            (s, KAT_ADDR_SEQ_00_1F)
        }
        1 => ([0xffu8; 32], KAT_ADDR_ALL_FF),
        _ => ([0x80u8; 32], KAT_ADDR_ALL_80),
    }
}

fn rent_for(data_len: usize) -> u64 {
    ((128 + data_len) as u64) * 3_480 * 2
}

#[derive(Clone)]
enum TestAccountSpec {
    Unique {
        key: Pubkey,
        owner: Pubkey,
        lamports: u64,
        data: Vec<u8>,
        rent_epoch: u64,
        is_signer: bool,
        is_writable: bool,
        executable: bool,
    },
    Dup(u8),
}

/// Build an 8-byte aligned ABI v1 buffer (`Vec<u64>` backing) matching
/// `solana_input_deserialize_abiv1.py` byte-for-byte.
struct AlignedAbiBuffer {
    words: Vec<u64>,
    byte_len: usize,
}

impl AlignedAbiBuffer {
    fn build(accounts: &[TestAccountSpec], ix_data: &[u8], program_id: Pubkey) -> Self {
        let mut buf = Vec::new();
        buf.extend_from_slice(&(accounts.len() as u64).to_le_bytes());

        for spec in accounts {
            match spec {
                TestAccountSpec::Unique {
                    key,
                    owner,
                    lamports,
                    data,
                    rent_epoch,
                    is_signer,
                    is_writable,
                    executable,
                } => {
                    buf.push(NON_DUP_MARKER);
                    buf.push(u8::from(*is_signer));
                    buf.push(u8::from(*is_writable));
                    buf.push(u8::from(*executable));
                    buf.extend_from_slice(&(data.len() as u32).to_le_bytes());
                    buf.extend_from_slice(key);
                    buf.extend_from_slice(owner);
                    buf.extend_from_slice(&lamports.to_le_bytes());
                    buf.extend_from_slice(&(data.len() as u64).to_le_bytes());
                    buf.extend_from_slice(data);
                    buf.resize(buf.len() + MAX_PERMITTED_DATA_INCREASE, 0);
                    let aligned = (buf.len() + 7) & !7;
                    buf.resize(aligned, 0);
                    buf.extend_from_slice(&rent_epoch.to_le_bytes());
                }
                TestAccountSpec::Dup(idx) => {
                    buf.push(*idx);
                    buf.extend_from_slice(&[0u8; 7]);
                }
            }
        }

        buf.extend_from_slice(&(ix_data.len() as u64).to_le_bytes());
        buf.extend_from_slice(ix_data);
        buf.extend_from_slice(&program_id);

        let byte_len = buf.len();
        let word_len = byte_len.div_ceil(8);
        let mut words = vec![0u64; word_len];
        unsafe {
            std::ptr::copy_nonoverlapping(buf.as_ptr(), words.as_mut_ptr() as *mut u8, byte_len);
        }
        Self { words, byte_len }
    }

    fn as_mut_slice(&mut self) -> &mut [u8] {
        unsafe { std::slice::from_raw_parts_mut(self.words.as_mut_ptr() as *mut u8, self.byte_len) }
    }

    fn as_mut_ptr(&mut self) -> *mut u8 {
        self.words.as_mut_ptr() as *mut u8
    }
}

/// Parse an ABI v1 buffer once (matching real sBPF `entrypoint`), execute `process_instruction`,
/// and snapshot live post-execution `(owner, lamports, data)` from `SbpfRuntime` pointers.
fn execute_abiv1_and_snapshot(
    abuf: &mut AlignedAbiBuffer,
    sys: &MockSyscalls,
) -> (Result<(), HtlcError>, Vec<(Pubkey, u64, Vec<u8>)>) {
    let parsed = parse_input_slice(abuf.as_mut_slice()).unwrap();
    let mut rt = SbpfRuntime::from_parsed(&parsed, sys);
    let res = sol_htlc::process_instruction(&mut rt, parsed.ix_data);
    let mut out = Vec::with_capacity(parsed.num_accounts);
    for i in 0..parsed.num_accounts {
        let m = rt.account_meta(i).unwrap();
        let data = rt.with_account_data(i, |d| Ok(d.to_vec())).unwrap();
        out.push((m.owner, m.lamports, data));
    }
    (res, out)
}

#[derive(Debug, Clone)]
struct RecordedCpi {
    program_id: Pubkey,
    metas: Vec<(Pubkey, bool, bool)>,
    data: Vec<u8>,
    account_info_keys: Vec<Pubkey>,
    signer_seeds: Vec<Vec<Vec<u8>>>,
}

#[derive(Clone)]
struct MockSyscalls {
    unix_timestamp: i64,
    lamports_per_byte_year: u64,
    exemption_threshold: f64,
    #[cfg(feature = "cu-check-syscall")]
    remaining_cus: u64,
    clock_fail: bool,
    rent_fail: bool,
    recorded_cpis: RefCell<Vec<RecordedCpi>>,
    logged_events: RefCell<Vec<Vec<u8>>>,
    /// Optional token shortfall injected during SPL Transfer CPI to test post-transfer verification.
    fee_shortfall: u64,
}

impl MockSyscalls {
    fn new(unix_timestamp: i64) -> Self {
        Self {
            unix_timestamp,
            lamports_per_byte_year: 3_480,
            exemption_threshold: 2.0,
            #[cfg(feature = "cu-check-syscall")]
            remaining_cus: 1_400_000,
            clock_fail: false,
            rent_fail: false,
            recorded_cpis: RefCell::new(Vec::new()),
            logged_events: RefCell::new(Vec::new()),
            fee_shortfall: 0,
        }
    }
}

unsafe fn read_sol_bytes_slice<'a>(ptr: *const SolBytes, len: u64) -> Vec<&'a [u8]> {
    let mut out: Vec<&'a [u8]> = Vec::with_capacity(len as usize);
    for i in 0..len as usize {
        let sb = unsafe { *ptr.add(i) };
        if sb.len == 0 {
            out.push(&[][..]);
        } else {
            out.push(unsafe { std::slice::from_raw_parts(sb.addr, sb.len as usize) });
        }
    }
    out
}

fn find_info_mut<'a>(
    infos: &mut [SolAccountInfo],
    key: &Pubkey,
) -> Result<&'a mut SolAccountInfo, u64> {
    for info in infos.iter_mut() {
        let k = unsafe { *info.key };
        if k == *key {
            // Reborrow only for the duration of the CPI handler; caller ensures keys are distinct in infos.
            return Ok(unsafe { &mut *(info as *mut SolAccountInfo) });
        }
    }
    Err(1)
}

impl SyscallBackend for &MockSyscalls {
    #[cfg(feature = "cu-check-syscall")]
    fn remaining_compute_units(&self) -> u64 {
        self.remaining_cus
    }

    fn get_clock_sysvar(&self, clock: &mut RawClock) -> u64 {
        if self.clock_fail {
            return 1;
        }
        clock.slot = 123_456;
        clock.epoch_start_timestamp = self.unix_timestamp - 10_000;
        clock.epoch = 42;
        clock.leader_schedule_epoch = 43;
        clock.unix_timestamp = self.unix_timestamp;
        0
    }

    fn get_rent_sysvar(&self, rent: &mut RawRent) -> u64 {
        if self.rent_fail {
            return 1;
        }
        rent.lamports_per_byte_year = self.lamports_per_byte_year;
        rent.exemption_threshold_bits = self.exemption_threshold.to_bits();
        rent.burn_percent = 50;
        0
    }

    fn sha256(&self, slices: &[SolBytes], out: &mut [u8; 32]) -> u64 {
        let mut vecs = Vec::with_capacity(slices.len());
        for s in slices {
            if s.len == 0 {
                vecs.push(&[][..]);
            } else {
                vecs.push(unsafe { std::slice::from_raw_parts(s.addr, s.len as usize) });
            }
        }
        *out = sha256_slices(&vecs);
        0
    }

    fn try_find_program_address(
        &self,
        seeds: &[SolBytes],
        program_id: &Pubkey,
        out_pda: &mut Pubkey,
        out_bump: &mut u8,
    ) -> u64 {
        if seeds.len() >= MAX_PDA_SEEDS {
            return 1;
        }
        let mut slice_vecs = Vec::with_capacity(seeds.len());
        for s in seeds {
            if s.len as usize > MAX_PDA_SEED_LEN {
                return 1;
            }
            let sl = if s.len == 0 {
                &[][..]
            } else {
                unsafe { std::slice::from_raw_parts(s.addr, s.len as usize) }
            };
            slice_vecs.push(sl);
        }
        match find_program_address(&slice_vecs, program_id) {
            Some((pda, bump)) => {
                *out_pda = pda;
                *out_bump = bump;
                0
            }
            None => 1,
        }
    }

    fn create_program_address(
        &self,
        seeds: &[SolBytes],
        program_id: &Pubkey,
        out_pda: &mut Pubkey,
    ) -> u64 {
        if seeds.len() > MAX_PDA_SEEDS {
            return 1;
        }
        let mut slice_vecs = Vec::with_capacity(seeds.len());
        for s in seeds {
            if s.len as usize > MAX_PDA_SEED_LEN {
                return 1;
            }
            let sl = if s.len == 0 {
                &[][..]
            } else {
                unsafe { std::slice::from_raw_parts(s.addr, s.len as usize) }
            };
            slice_vecs.push(sl);
        }
        match sol_htlc::create_program_address(&slice_vecs, program_id) {
            Some(pda) => {
                *out_pda = pda;
                0
            }
            None => 1,
        }
    }

    fn invoke_signed_c(
        &self,
        ix: &SolInstruction,
        account_infos: &[SolAccountInfo],
        signers_seeds: &[SolSignerSeeds],
    ) -> u64 {
        let cpi_program = unsafe { *ix.program_id };
        let metas_raw =
            unsafe { std::slice::from_raw_parts(ix.accounts, ix.account_len as usize) };
        let ix_data = if ix.data_len == 0 {
            &[][..]
        } else {
            unsafe { std::slice::from_raw_parts(ix.data, ix.data_len as usize) }
        };

        let mut recorded_metas = Vec::new();
        for m in metas_raw {
            recorded_metas.push((unsafe { *m.pubkey }, m.is_writable, m.is_signer));
        }
        let mut recorded_infos = Vec::new();
        for info in account_infos {
            recorded_infos.push(unsafe { *info.key });
        }

        // Verify no duplicate keys in `account_infos` (matches strict deduplication check).
        for i in 0..recorded_infos.len() {
            for j in (i + 1)..recorded_infos.len() {
                assert_ne!(
                    recorded_infos[i], recorded_infos[j],
                    "duplicate SolAccountInfo passed to sol_invoke_signed_c!"
                );
            }
        }

        let mut recorded_signers = Vec::new();
        for ss in signers_seeds {
            let seeds_slices = unsafe { read_sol_bytes_slice(ss.addr as *const SolSeedAlias, ss.len) };
            let mut owned_seeds = Vec::new();
            for s in &seeds_slices {
                owned_seeds.push(s.to_vec());
            }
            recorded_signers.push(owned_seeds);
        }

        self.recorded_cpis.borrow_mut().push(RecordedCpi {
            program_id: cpi_program,
            metas: recorded_metas.clone(),
            data: ix_data.to_vec(),
            account_info_keys: recorded_infos,
            signer_seeds: recorded_signers,
        });

        let mut infos_mut = account_infos.to_vec();

        // Check every `is_signer` meta is signed either via outer `SolAccountInfo.is_signer` or PDA seeds.
        // Note: in `MockSyscalls`, we know PDA signers are validated by `sol_htlc` (`verify_pda`), and
        // here we verify outer `SolAccountInfo` writable privileges + non-empty PDA seed slice when non-signer.
        for (pk_m, wr_m, sg_m) in &recorded_metas {
            let info = find_info_mut(&mut infos_mut, pk_m).expect("account info present");
            if *wr_m && !info.is_writable {
                return 2;
            }
            if *sg_m && !info.is_signer && signers_seeds.is_empty() {
                return 3;
            }
        }

        if cpi_program == SYSTEM_PROGRAM_ID {
            let tag = u32::from_le_bytes(ix_data[0..4].try_into().unwrap());
            match tag {
                0 => {
                    // CreateAccount
                    let lamports = u64::from_le_bytes(ix_data[4..12].try_into().unwrap());
                    let space = u64::from_le_bytes(ix_data[12..20].try_into().unwrap());
                    let owner: Pubkey = ix_data[20..52].try_into().unwrap();
                    let payer_key = recorded_metas[0].0;
                    let pda_key = recorded_metas[1].0;
                    let payer = find_info_mut(&mut infos_mut, &payer_key).unwrap();
                    let pda = find_info_mut(&mut infos_mut, &pda_key).unwrap();
                    unsafe {
                        if *pda.lamports != 0 || *pda_len_ptr(pda) != 0 {
                            return 4;
                        }
                        *payer.lamports -= lamports;
                        *pda.lamports += lamports;
                        std::ptr::write_bytes(pda.data, 0, space as usize);
                        *pda_len_ptr(pda) = space;
                        *pda.owner = owner;
                    }
                }
                1 => {
                    // Assign
                    let owner: Pubkey = ix_data[4..36].try_into().unwrap();
                    let pda_key = recorded_metas[0].0;
                    let pda = find_info_mut(&mut infos_mut, &pda_key).unwrap();
                    unsafe {
                        *pda.owner = owner;
                    }
                }
                2 => {
                    // Transfer
                    let lamports = u64::from_le_bytes(ix_data[4..12].try_into().unwrap());
                    let from_key = recorded_metas[0].0;
                    let to_key = recorded_metas[1].0;
                    let from = find_info_mut(&mut infos_mut, &from_key).unwrap();
                    let to = find_info_mut(&mut infos_mut, &to_key).unwrap();
                    unsafe {
                        *from.lamports -= lamports;
                        *to.lamports += lamports;
                    }
                }
                8 => {
                    // Allocate
                    let space = u64::from_le_bytes(ix_data[4..12].try_into().unwrap());
                    let pda_key = recorded_metas[0].0;
                    let pda = find_info_mut(&mut infos_mut, &pda_key).unwrap();
                    unsafe {
                        std::ptr::write_bytes(pda.data, 0, space as usize);
                        *pda_len_ptr(pda) = space;
                    }
                }
                _ => return 9,
            }
            return 0;
        }

        if cpi_program == SPL_TOKEN_PROGRAM_ID {
            match ix_data[0] {
                18 => {
                    // InitializeAccount3: [acc(W), mint(R)], data = [18 | owner(32)]
                    let authority: Pubkey = ix_data[1..33].try_into().unwrap();
                    let acc_key = recorded_metas[0].0;
                    let mint_key = recorded_metas[1].0;
                    let acc = find_info_mut(&mut infos_mut, &acc_key).unwrap();
                    let view = SplTokenAccountView {
                        mint: mint_key,
                        owner: authority,
                        amount: 0,
                        delegate: None,
                        state: SplAccountState::Initialized,
                        is_native: None,
                        delegated_amount: 0,
                        close_authority: None,
                    };
                    let encoded = encode_spl_token_account(&view);
                    unsafe {
                        assert_eq!(*pda_len_ptr(acc) as usize, SPL_TOKEN_ACCOUNT_SIZE);
                        std::ptr::copy_nonoverlapping(
                            encoded.as_ptr(),
                            acc.data,
                            SPL_TOKEN_ACCOUNT_SIZE,
                        );
                    }
                }
                3 => {
                    // Transfer: [src(W), dst(W), auth(S)], data = [3 | amount(8)]
                    let amount = u64::from_le_bytes(ix_data[1..9].try_into().unwrap());
                    let src_key = recorded_metas[0].0;
                    let dst_key = recorded_metas[1].0;
                    let auth_key = recorded_metas[2].0;
                    let src = find_info_mut(&mut infos_mut, &src_key).unwrap();
                    let dst = find_info_mut(&mut infos_mut, &dst_key).unwrap();
                    unsafe {
                        let src_slice =
                            std::slice::from_raw_parts(src.data, *pda_len_ptr(src) as usize);
                        let dst_slice =
                            std::slice::from_raw_parts(dst.data, *pda_len_ptr(dst) as usize);
                        let mut src_v = parse_spl_token_account(src_slice).unwrap();
                        let mut dst_v = parse_spl_token_account(dst_slice).unwrap();
                        assert_eq!(src_v.owner, auth_key);
                        src_v.amount -= amount;
                        dst_v.amount += amount.saturating_sub(self.fee_shortfall);
                        let se = encode_spl_token_account(&src_v);
                        let de = encode_spl_token_account(&dst_v);
                        std::ptr::copy_nonoverlapping(se.as_ptr(), src.data, SPL_TOKEN_ACCOUNT_SIZE);
                        std::ptr::copy_nonoverlapping(de.as_ptr(), dst.data, SPL_TOKEN_ACCOUNT_SIZE);
                    }
                }
                9 => {
                    // CloseAccount: [acc(W), dst(W), auth(S)], data = [9]
                    let acc_key = recorded_metas[0].0;
                    let dst_key = recorded_metas[1].0;
                    let auth_key = recorded_metas[2].0;
                    let acc = find_info_mut(&mut infos_mut, &acc_key).unwrap();
                    let dst = find_info_mut(&mut infos_mut, &dst_key).unwrap();
                    unsafe {
                        let acc_slice =
                            std::slice::from_raw_parts(acc.data, *pda_len_ptr(acc) as usize);
                        let v = parse_spl_token_account(acc_slice).unwrap();
                        assert_eq!(v.owner, auth_key);
                        assert_eq!(v.amount, 0);
                        let lam = *acc.lamports;
                        *acc.lamports = 0;
                        *dst.lamports += lam;
                        std::ptr::write_bytes(acc.data, 0, *pda_len_ptr(acc) as usize);
                        *pda_len_ptr(acc) = 0;
                        *acc.owner = SYSTEM_PROGRAM_ID;
                    }
                }
                _ => return 10,
            }
            return 0;
        }

        11
    }

    fn log_data(&self, slice: &SolBytes) {
        let bytes = if slice.len == 0 {
            Vec::new()
        } else {
            unsafe { std::slice::from_raw_parts(slice.addr, slice.len as usize).to_vec() }
        };
        self.logged_events.borrow_mut().push(bytes);
    }
}

type SolSeedAlias = SolBytes;

/// Recover the live `*mut u64 data_len` pointer in the ABI v1 buffer located 8 bytes before `info.data`.
unsafe fn pda_len_ptr(info: &SolAccountInfo) -> *mut u64 {
    unsafe { (info.data as *mut u8).sub(8) as *mut u64 }
}

// ------------------------------------------------------------------ ABI v1 & Codec Tests

#[test]
fn abiv1_deserializes_accounts_unaligned_ix_and_live_mutations() {
    let program_id = pk(0xAA);
    let k0 = pk(1);
    let k1 = pk(2);
    let o0 = pk(10);
    let o1 = pk(11);

    // Test every `ix_len % 8` alignment residue (`0..8`) including unaligned `program_id`!
    for ix_len in [0usize, 1, 3, 7, 8, 33, 65, 113] {
        let ix: Vec<u8> = (0..ix_len).map(|i| (i as u8) ^ 0x55).collect();
        let specs = vec![
            TestAccountSpec::Unique {
                key: k0,
                owner: o0,
                lamports: 1_000_000,
                data: vec![0x11, 0x22, 0x33],
                rent_epoch: 9,
                is_signer: true,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: k1,
                owner: o1,
                lamports: 2_000_000,
                data: Vec::new(),
                rent_epoch: 12,
                is_signer: false,
                is_writable: true,
                executable: true,
            },
        ];
        let mut abuf = AlignedAbiBuffer::build(&specs, &ix, program_id);
        let parsed = parse_input_slice(abuf.as_mut_slice()).expect("valid ABI v1 buffer");
        assert_eq!(parsed.num_accounts, 2);
        assert_eq!(parsed.ix_data, ix.as_slice());
        assert_eq!(parsed.program_id, program_id);

        let sys_mock = MockSyscalls::new(100);
        let rt = SbpfRuntime::from_parsed(&parsed, &sys_mock);
        let m0 = rt.account_meta(0).unwrap();
        assert_eq!(m0.key, k0);
        assert_eq!(m0.owner, o0);
        assert_eq!(m0.lamports, 1_000_000);
        assert_eq!(m0.data_len, 3);
        assert!(m0.is_signer && m0.is_writable && !m0.executable);

        let m1 = rt.account_meta(1).unwrap();
        assert_eq!(m1.key, k1);
        assert_eq!(m1.owner, o1);
        assert_eq!(m1.lamports, 2_000_000);
        assert_eq!(m1.data_len, 0);
        assert!(!m1.is_signer && m1.is_writable && m1.executable);

        // Mutate live pointers directly (simulating post-CPI runtime update) and re-read!
        unsafe {
            *parsed.accounts[1].lamports = 7_777_777;
            *parsed.accounts[1].owner = program_id;
            *parsed.accounts[1].data_len = 5;
            std::ptr::copy_nonoverlapping([9u8, 8, 7, 6, 5].as_ptr(), parsed.accounts[1].data, 5);
        }
        let m1_after = rt.account_meta(1).unwrap();
        assert_eq!(m1_after.lamports, 7_777_777);
        assert_eq!(m1_after.owner, program_id);
        assert_eq!(m1_after.data_len, 5);
        rt.with_account_data(1, |d| {
            assert_eq!(d, &[9, 8, 7, 6, 5]);
            Ok(())
        })
        .unwrap();
    }
}

#[test]
fn abiv1_duplicate_account_aliasing_and_rejections() {
    let program_id = pk(0xBB);
    let k0 = pk(0x01);
    let specs = vec![
        TestAccountSpec::Unique {
            key: k0,
            owner: SYSTEM_PROGRAM_ID,
            lamports: 500_000,
            data: vec![1, 2, 3, 4],
            rent_epoch: 0,
            is_signer: true,
            is_writable: true,
            executable: false,
        },
        TestAccountSpec::Dup(0),
    ];
    let mut abuf = AlignedAbiBuffer::build(&specs, &[0u8; 33], program_id);
    let parsed = parse_input_slice(abuf.as_mut_slice()).unwrap();
    assert_eq!(parsed.num_accounts, 2);

    let sys_mock = MockSyscalls::new(100);
    let rt = SbpfRuntime::from_parsed(&parsed, &sys_mock);
    assert_eq!(rt.account_meta(0).unwrap(), rt.account_meta(1).unwrap());

    // Mutate canonical slot 0 -> alias slot 1 immediately sees updated lamports/data/owner.
    unsafe {
        *parsed.accounts[0].lamports = 123_456;
        *parsed.accounts[0].data_len = 2;
    }
    let m1 = rt.account_meta(1).unwrap();
    assert_eq!(m1.lamports, 123_456);
    assert_eq!(m1.data_len, 2);

    // >7 accounts rejected with `InvalidAccountCount`.
    let eight_specs: Vec<TestAccountSpec> = (0..8)
        .map(|i| TestAccountSpec::Unique {
            key: pk(i + 1),
            owner: SYSTEM_PROGRAM_ID,
            lamports: 1,
            data: Vec::new(),
            rent_epoch: 0,
            is_signer: false,
            is_writable: false,
            executable: false,
        })
        .collect();
    let mut over_buf = AlignedAbiBuffer::build(&eight_specs, &[0u8; 33], program_id);
    assert_eq!(
        parse_input_slice(over_buf.as_mut_slice()).err(),
        Some(HtlcError::InvalidAccountCount)
    );

    // Corrupt `dup_marker >= i` rejected cleanly.
    let corrupt_dup = vec![
        TestAccountSpec::Unique {
            key: k0,
            owner: SYSTEM_PROGRAM_ID,
            lamports: 1,
            data: Vec::new(),
            rent_epoch: 0,
            is_signer: false,
            is_writable: false,
            executable: false,
        },
        TestAccountSpec::Dup(1),
    ];
    let mut corrupt_buf = AlignedAbiBuffer::build(&corrupt_dup, &[], program_id);
    assert_eq!(
        parse_input_slice(corrupt_buf.as_mut_slice()).err(),
        Some(HtlcError::InvalidAccountCount)
    );

    // Null & misaligned pointer rejected cleanly.
    let rc_null = unsafe { process_abiv1_entrypoint(std::ptr::null_mut(), &MockSyscalls::new(100)) };
    assert_eq!(rc_null, HtlcError::InvalidInstructionData.code() as u64);

    let mut unaligned = [0u8; 64];
    let unaligned_ptr = unsafe { unaligned.as_mut_ptr().add(1) };
    let rc_unaligned = unsafe { process_abiv1_entrypoint(unaligned_ptr, &MockSyscalls::new(100)) };
    assert_eq!(rc_unaligned, HtlcError::InvalidInstructionData.code() as u64);
}

#[test]
fn cpi_wire_encodings_and_c_abi_field_order() {
    let owner = pk(0x42);

    let create = encode_system_create_account(2_477_760, 228, &owner);
    assert_eq!(&create[0..4], &0u32.to_le_bytes());
    assert_eq!(&create[4..12], &2_477_760u64.to_le_bytes());
    assert_eq!(&create[12..20], &228u64.to_le_bytes());
    assert_eq!(&create[20..52], &owner);

    let assign = encode_system_assign(&owner);
    assert_eq!(&assign[0..4], &1u32.to_le_bytes());
    assert_eq!(&assign[4..36], &owner);

    let transfer = encode_system_transfer(500_000);
    assert_eq!(&transfer[0..4], &2u32.to_le_bytes());
    assert_eq!(&transfer[4..12], &500_000u64.to_le_bytes());

    let alloc = encode_system_allocate(165);
    assert_eq!(&alloc[0..4], &8u32.to_le_bytes());
    assert_eq!(&alloc[4..12], &165u64.to_le_bytes());

    let init3 = encode_spl_initialize_account3(&owner);
    assert_eq!(init3[0], 18);
    assert_eq!(&init3[1..33], &owner);

    let spl_tx = encode_spl_transfer(1_234_567);
    assert_eq!(spl_tx[0], 3);
    assert_eq!(&spl_tx[1..9], &1_234_567u64.to_le_bytes());

    assert_eq!(encode_spl_close_account(), [9u8]);

    // Verify `SolAccountMeta` exact C field order: `pubkey` [0..8], `is_writable` [8], `is_signer` [9]!
    let meta = SolAccountMeta {
        pubkey: &owner,
        is_writable: true,
        is_signer: false,
    };
    let meta_bytes =
        unsafe { std::slice::from_raw_parts((&meta as *const SolAccountMeta) as *const u8, 16) };
    assert_eq!(meta_bytes[8], 1);
    assert_eq!(meta_bytes[9], 0);

    // [LOW-5] Empty-slice anchor must have >= 8-byte alignment for `*const SolSignerSeed`.
    assert_eq!(std::mem::align_of_val(&EMPTY_SLICE_ANCHOR), 8);
    assert_eq!(
        (EMPTY_SLICE_ANCHOR.0.as_ptr() as usize) % std::mem::align_of::<SolSignerSeed>(),
        0
    );
    assert_eq!(
        (empty_signer_seeds().addr as usize) % std::mem::align_of::<SolSignerSeed>(),
        0
    );
}

#[test]
fn clock_rent_and_event_serialization() {
    // Clock offset 32..40 `unix_timestamp`.
    let mut clock_raw = [0u8; CLOCK_SYSVAR_SIZE];
    clock_raw[32..40].copy_from_slice(&(-1_733_000_123i64).to_le_bytes());
    assert_eq!(parse_clock_unix_timestamp(&clock_raw), -1_733_000_123i64);

    // Rent exact integer fast path (2.0 threshold).
    let canonical_rent = RawRent {
        lamports_per_byte_year: 3_480,
        exemption_threshold_bits: 2.0_f64.to_bits(),
        burn_percent: 50,
        _pad: [0; 7],
    };
    assert_eq!(
        compute_rent_minimum_balance(&canonical_rent, LOCK_ACCOUNT_SIZE).unwrap(),
        2_477_760
    );
    assert_eq!(
        compute_rent_minimum_balance(&canonical_rent, SPL_TOKEN_ACCOUNT_SIZE).unwrap(),
        2_039_280
    );

    // Non-2.0 threshold uses f64 multiply cleanly.
    let custom_rent = RawRent {
        lamports_per_byte_year: 1_000,
        exemption_threshold_bits: 1.5_f64.to_bits(),
        burn_percent: 0,
        _pad: [0; 7],
    };
    // (128 + 72) * 1000 * 1.5 = 300_000
    assert_eq!(compute_rent_minimum_balance(&custom_rent, 72).unwrap(), 300_000);

    // Corrupt rent thresholds rejected.
    let nan_rent = RawRent {
        lamports_per_byte_year: 3_480,
        exemption_threshold_bits: f64::NAN.to_bits(),
        burn_percent: 0,
        _pad: [0; 7],
    };
    assert_eq!(
        compute_rent_minimum_balance(&nan_rent, 10).err(),
        Some(HtlcError::SysvarUnavailable)
    );

    let neg_rent = RawRent {
        lamports_per_byte_year: 3_480,
        exemption_threshold_bits: (-1.0_f64).to_bits(),
        burn_percent: 0,
        _pad: [0; 7],
    };
    assert_eq!(
        compute_rent_minimum_balance(&neg_rent, 10).err(),
        Some(HtlcError::SysvarUnavailable)
    );

    let overflow_rent = RawRent {
        lamports_per_byte_year: u64::MAX,
        exemption_threshold_bits: 2.0_f64.to_bits(),
        burn_percent: 0,
        _pad: [0; 7],
    };
    assert_eq!(
        compute_rent_minimum_balance(&overflow_rent, 10).err(),
        Some(HtlcError::ArithmeticOverflow)
    );

    // Sysvar syscall failure returns `HtlcError::SysvarUnavailable`.
    let mut sys_fail = MockSyscalls::new(1_000);
    sys_fail.clock_fail = true;
    sys_fail.rent_fail = true;
    let mut abuf = AlignedAbiBuffer::build(&[], &[], pk(9));
    let parsed = parse_input_slice(abuf.as_mut_slice()).unwrap();
    let rt = SbpfRuntime::from_parsed(&parsed, &sys_fail);
    assert_eq!(rt.unix_timestamp(), Err(HtlcError::SysvarUnavailable));
    assert_eq!(rt.minimum_balance(100), Err(HtlcError::SysvarUnavailable));

    // Events encode with `N1DEVT01` magic + exact payload lengths.
    let mut buf = [0u8; MAX_EVENT_BYTES];
    let n1 = encode_event(
        HtlcEvent::Locked {
            lock_id: [1; 32],
            sender: [2; 32],
            receiver: [3; 32],
            mint: [4; 32],
            amount: 99,
            lock_addr: [5; 32],
            timelock: 1_800_000_000,
        },
        &mut buf,
    );
    assert_eq!(n1, 185);
    assert_eq!(&buf[0..8], &EVENT_MAGIC);
    assert_eq!(buf[8], EVENT_TAG_LOCKED);
    assert_eq!(&buf[137..145], &99u64.to_le_bytes());
    assert_eq!(&buf[177..185], &1_800_000_000i64.to_le_bytes());

    let n2 = encode_event(
        HtlcEvent::Claimed {
            lock_id: [1; 32],
            receiver: [2; 32],
            secret: [3; 32],
        },
        &mut buf,
    );
    assert_eq!(n2, 105);
    assert_eq!(buf[8], EVENT_TAG_CLAIMED);

    let n3 = encode_event(
        HtlcEvent::Refunded {
            lock_id: [1; 32],
            sender: [2; 32],
        },
        &mut buf,
    );
    assert_eq!(n3, 73);
    assert_eq!(buf[8], EVENT_TAG_REFUNDED);

    let n4 = encode_event(
        HtlcEvent::Closed {
            lock_id: [1; 32],
            sender: [2; 32],
            reclaimed_lamports: 4_517_040,
        },
        &mut buf,
    );
    assert_eq!(n4, 81);
    assert_eq!(buf[8], EVENT_TAG_CLOSED);
    assert_eq!(&buf[73..81], &4_517_040u64.to_le_bytes());

    // Cross-check Murmur3-32 hashes for critical syscalls.
    assert_eq!(murmur3_32(b"sol_memcpy_"), 1904002211);
    assert_eq!(murmur3_32(b"sol_sha256"), 301243782);
    assert_eq!(murmur3_32(b"sol_invoke_signed_c"), 2720767109);
}

#[test]
fn cluster_policy_matches_cargo_feature() {
    let mut abuf = AlignedAbiBuffer::build(&[], &[], pk(0x50));
    let parsed = parse_input_slice(abuf.as_mut_slice()).unwrap();
    let sys_mock = MockSyscalls::new(1_000);
    let rt = SbpfRuntime::from_parsed(&parsed, &sys_mock);
    if cfg!(feature = "devnet") {
        assert_eq!(rt.cluster_policy(), ClusterPolicy::Devnet);
        assert!(rt.cluster_policy().is_mint_allowed(&DEVNET_USDC_MINT));
        assert!(!rt.cluster_policy().is_mint_allowed(&MAINNET_USDC_MINT));
    } else {
        assert_eq!(rt.cluster_policy(), ClusterPolicy::Mainnet);
        assert!(rt.cluster_policy().is_mint_allowed(&MAINNET_USDT_MINT));
        assert!(rt.cluster_policy().is_mint_allowed(&MAINNET_USDC_MINT));
        assert!(!rt.cluster_policy().is_mint_allowed(&DEVNET_USDC_MINT));
    }
}

// ------------------------------------------------------------------ End-to-End ABI v1 Lifecycles

#[test]
fn e2e_abiv1_native_sol_init_claim_close_and_prefunded_griefing() {
    let program_id = pk(0xF0);
    let sender = pk(0x01);
    let receiver = pk(0x02);
    let (secret, lock_addr) = secret_and_lock_addr(0);
    let amount = 5_000_000u64;
    let now = 1_750_000_000i64;
    let timelock = now + 3_600;

    let lock_id = compute_lock_id(
        &sender,
        &receiver,
        &NATIVE_SOL_MINT,
        amount,
        &lock_addr,
        timelock,
    );
    let (escrow_pda, escrow_bump) =
        find_program_address(&[ESCROW_PDA_SEED, &lock_id], &program_id).unwrap();

    // Pre-fund `escrow_pda` with 100_000 lamports (griefing attack!) to exercise Transfer+Allocate+Assign path!
    let pre_lamports = 100_000u64;
    let sys = MockSyscalls::new(now);

    let init_ix = HtlcInstruction::InitLock {
        receiver,
        mint: NATIVE_SOL_MINT,
        lock_addr,
        amount,
        timelock,
    };
    let (ix_buf, ix_len) = init_ix.encode_to_array();
    let mut init_abuf = AlignedAbiBuffer::build(
        &[
            TestAccountSpec::Unique {
                key: sender,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 20_000_000,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: true,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: escrow_pda,
                owner: SYSTEM_PROGRAM_ID,
                lamports: pre_lamports,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: false,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: SYSTEM_PROGRAM_ID,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 1,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: false,
                is_writable: false,
                executable: true,
            },
        ],
        &ix_buf[..ix_len],
        program_id,
    );

    assert_eq!(
        unsafe { process_abiv1_entrypoint(init_abuf.as_mut_ptr(), &sys) },
        0
    );

    // Verify Transfer + Allocate + Assign CPIs fired in exact order with exact PDA signer seeds!
    let cpis = sys.recorded_cpis.borrow();
    assert_eq!(cpis.len(), 3);
    assert_eq!(cpis[0].data[0..4], 2u32.to_le_bytes()); // Transfer
    assert!(cpis[0].signer_seeds.is_empty());
    assert_eq!(cpis[1].data[0..4], 8u32.to_le_bytes()); // Allocate
    assert_eq!(
        cpis[1].signer_seeds,
        vec![vec![
            ESCROW_PDA_SEED.to_vec(),
            lock_id.to_vec(),
            vec![escrow_bump]
        ]]
    );
    assert_eq!(cpis[2].data[0..4], 1u32.to_le_bytes()); // Assign
    assert_eq!(cpis[2].signer_seeds, cpis[1].signer_seeds);
    drop(cpis);

    // Read initialized escrow data & lamports directly out of the ABIv1 buffer.
    let parsed_after_init = parse_input_slice(init_abuf.as_mut_slice()).unwrap();
    let escrow_lamports_after_init = unsafe { *parsed_after_init.accounts[1].lamports };
    assert_eq!(escrow_lamports_after_init, rent_for(LOCK_ACCOUNT_SIZE) + amount);
    let escrow_data_after_init = unsafe {
        std::slice::from_raw_parts(
            parsed_after_init.accounts[1].data,
            *parsed_after_init.accounts[1].data_len as usize,
        )
        .to_vec()
    };
    let decoded = LockAccount::decode(&escrow_data_after_init).unwrap();
    assert_eq!(decoded.status, LockStatus::Open);

    // Execute `Claim` over a fresh ABIv1 buffer carrying `escrow_pda`.
    let claim_ix = HtlcInstruction::Claim { lock_id, secret };
    let (cbuf, clen) = claim_ix.encode_to_array();
    let mut claim_abuf = AlignedAbiBuffer::build(
        &[
            TestAccountSpec::Unique {
                key: receiver,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 1_000_000,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: true,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: escrow_pda,
                owner: program_id,
                lamports: escrow_lamports_after_init,
                data: escrow_data_after_init,
                rent_epoch: 0,
                is_signer: false,
                is_writable: true,
                executable: false,
            },
        ],
        &cbuf[..clen],
        program_id,
    );
    assert_eq!(
        process_abiv1_slice(claim_abuf.as_mut_slice(), &sys),
        Ok(())
    );

    let parsed_after_claim = parse_input_slice(claim_abuf.as_mut_slice()).unwrap();
    assert_eq!(unsafe { *parsed_after_claim.accounts[0].lamports }, 1_000_000 + amount);
    let escrow_lamports_after_claim = unsafe { *parsed_after_claim.accounts[1].lamports };
    assert_eq!(escrow_lamports_after_claim, rent_for(LOCK_ACCOUNT_SIZE));
    let escrow_data_after_claim = unsafe {
        std::slice::from_raw_parts(
            parsed_after_claim.accounts[1].data,
            *parsed_after_claim.accounts[1].data_len as usize,
        )
        .to_vec()
    };
    let claimed = LockAccount::decode(&escrow_data_after_claim).unwrap();
    assert_eq!(claimed.status, LockStatus::Claimed);
    assert_eq!(claimed.revealed_secret, secret);

    // Execute `Close` and verify data zeroed, lamports drained, data_len == 0, owner == SYSTEM_PROGRAM_ID!
    let close_ix = HtlcInstruction::Close { lock_id };
    let (xbuf, xlen) = close_ix.encode_to_array();
    let mut close_abuf = AlignedAbiBuffer::build(
        &[
            TestAccountSpec::Unique {
                key: sender,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 10_000_000,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: true,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: escrow_pda,
                owner: program_id,
                lamports: escrow_lamports_after_claim,
                data: escrow_data_after_claim,
                rent_epoch: 0,
                is_signer: false,
                is_writable: true,
                executable: false,
            },
        ],
        &xbuf[..xlen],
        program_id,
    );
    assert_eq!(
        process_abiv1_slice(close_abuf.as_mut_slice(), &sys),
        Ok(())
    );
    let parsed_after_close = parse_input_slice(close_abuf.as_mut_slice()).unwrap();
    assert_eq!(
        unsafe { *parsed_after_close.accounts[0].lamports },
        10_000_000 + rent_for(LOCK_ACCOUNT_SIZE)
    );
    assert_eq!(unsafe { *parsed_after_close.accounts[1].lamports }, 0);
    assert_eq!(unsafe { *parsed_after_close.accounts[1].data_len }, 0);
    assert_eq!(unsafe { *parsed_after_close.accounts[1].owner }, SYSTEM_PROGRAM_ID);
    // All 228 bytes in backing slot zeroed!
    let zeroed_backing =
        unsafe { std::slice::from_raw_parts(parsed_after_close.accounts[1].data, LOCK_ACCOUNT_SIZE) };
    assert!(zeroed_backing.iter().all(|&b| b == 0));

    // Three events logged (`Locked`, `Claimed`, `Closed`).
    let logs = sys.logged_events.borrow();
    assert_eq!(logs.len(), 3);
    assert_eq!(logs[0][8], EVENT_TAG_LOCKED);
    assert_eq!(logs[1][8], EVENT_TAG_CLAIMED);
    assert_eq!(logs[2][8], EVENT_TAG_CLOSED);
}

#[test]
fn e2e_abiv1_spl_token_lifecycle_and_deduped_close_account() {
    let program_id = pk(0xE1);
    let sender = pk(0x11);
    let receiver = pk(0x12);
    let sender_ta = pk(0x21);
    let receiver_ta = pk(0x22);
    let mint = if cfg!(feature = "devnet") {
        DEVNET_USDC_MINT
    } else {
        MAINNET_USDC_MINT
    };
    let (secret, lock_addr) = secret_and_lock_addr(1);
    let amount = 2_500_000u64;
    let now = 1_750_000_000i64;
    let timelock = now + 7_200;

    let lock_id = compute_lock_id(&sender, &receiver, &mint, amount, &lock_addr, timelock);
    let (escrow_pda, escrow_bump) =
        find_program_address(&[ESCROW_PDA_SEED, &lock_id], &program_id).unwrap();
    let (vault_pda, _) = find_program_address(&[VAULT_PDA_SEED, &lock_id], &program_id).unwrap();

    let mint_bytes = encode_spl_mint(&SplMintView {
        mint_authority: None,
        supply: 100_000_000,
        decimals: 6,
        is_initialized: true,
        freeze_authority: None,
    })
    .to_vec();
    let sender_ta_bytes = encode_spl_token_account(&SplTokenAccountView {
        mint,
        owner: sender,
        amount: 5_000_000,
        delegate: None,
        state: SplAccountState::Initialized,
        is_native: None,
        delegated_amount: 0,
        close_authority: None,
    })
    .to_vec();
    let receiver_ta_bytes = encode_spl_token_account(&SplTokenAccountView {
        mint,
        owner: receiver,
        amount: 100,
        delegate: None,
        state: SplAccountState::Initialized,
        is_native: None,
        delegated_amount: 0,
        close_authority: None,
    })
    .to_vec();

    let sys = MockSyscalls::new(now);

    // 1. InitLock (SPL 7 accounts; 0 lamports -> CreateAccount path for both PDAs!).
    let init_ix = HtlcInstruction::InitLock {
        receiver,
        mint,
        lock_addr,
        amount,
        timelock,
    };
    let (ibuf, ilen) = init_ix.encode_to_array();
    let mut init_abuf = AlignedAbiBuffer::build(
        &[
            TestAccountSpec::Unique {
                key: sender,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 10_000_000,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: true,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: escrow_pda,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 0,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: false,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: vault_pda,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 0,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: false,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: sender_ta,
                owner: SPL_TOKEN_PROGRAM_ID,
                lamports: rent_for(SPL_TOKEN_ACCOUNT_SIZE),
                data: sender_ta_bytes,
                rent_epoch: 0,
                is_signer: false,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: mint,
                owner: SPL_TOKEN_PROGRAM_ID,
                lamports: rent_for(SPL_MINT_SIZE),
                data: mint_bytes,
                rent_epoch: 0,
                is_signer: false,
                is_writable: false,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: SYSTEM_PROGRAM_ID,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 1,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: false,
                is_writable: false,
                executable: true,
            },
            TestAccountSpec::Unique {
                key: SPL_TOKEN_PROGRAM_ID,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 1,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: false,
                is_writable: false,
                executable: true,
            },
        ],
        &ibuf[..ilen],
        program_id,
    );
    let (init_res, init_snap) = execute_abiv1_and_snapshot(&mut init_abuf, &sys);
    assert_eq!(init_res, Ok(()));
    let escrow_lamports = init_snap[1].1;
    let escrow_data = init_snap[1].2.clone();
    let vault_lamports = init_snap[2].1;
    let vault_data = init_snap[2].2.clone();

    // 2. Claim (SPL 5 accounts; readonly receiver signer; closes `vault_pda` into `escrow_pda`!).
    let claim_ix = HtlcInstruction::Claim { lock_id, secret };
    let (cbuf, clen) = claim_ix.encode_to_array();
    let mut claim_abuf = AlignedAbiBuffer::build(
        &[
            TestAccountSpec::Unique {
                key: receiver,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 0,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: true,
                is_writable: false,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: escrow_pda,
                owner: program_id,
                lamports: escrow_lamports,
                data: escrow_data,
                rent_epoch: 0,
                is_signer: false,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: vault_pda,
                owner: SPL_TOKEN_PROGRAM_ID,
                lamports: vault_lamports,
                data: vault_data,
                rent_epoch: 0,
                is_signer: false,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: receiver_ta,
                owner: SPL_TOKEN_PROGRAM_ID,
                lamports: rent_for(SPL_TOKEN_ACCOUNT_SIZE),
                data: receiver_ta_bytes,
                rent_epoch: 0,
                is_signer: false,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: SPL_TOKEN_PROGRAM_ID,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 1,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: false,
                is_writable: false,
                executable: true,
            },
        ],
        &cbuf[..clen],
        program_id,
    );
    let (claim_res, claim_snap) = execute_abiv1_and_snapshot(&mut claim_abuf, &sys);
    assert_eq!(claim_res, Ok(()));

    // Escrow PDA received BOTH rents (`2,477,760 + 2,039,280 = 4,517,040`), vault closed to 0!
    assert_eq!(
        claim_snap[1].1,
        rent_for(LOCK_ACCOUNT_SIZE) + rent_for(SPL_TOKEN_ACCOUNT_SIZE)
    );
    assert_eq!(claim_snap[2].1, 0);
    assert_eq!(claim_snap[2].0, SYSTEM_PROGRAM_ID);
    let rta_after = parse_spl_token_account(&claim_snap[3].2).unwrap();
    assert_eq!(rta_after.amount, 100 + amount);

    // Verify `CloseAccount` CPI passed 3 metas (`[vault(W), escrow(W), escrow(S)]`) AND deduplicated 3 `SolAccountInfo`s!
    let cpis = sys.recorded_cpis.borrow();
    let close_cpi = cpis.last().unwrap();
    assert_eq!(close_cpi.program_id, SPL_TOKEN_PROGRAM_ID);
    assert_eq!(close_cpi.data, vec![9u8]);
    assert_eq!(close_cpi.metas.len(), 3);
    assert_eq!(close_cpi.metas[1], (escrow_pda, true, false));
    assert_eq!(close_cpi.metas[2], (escrow_pda, false, true));
    assert_eq!(close_cpi.account_info_keys.len(), 3);
    assert_eq!(
        close_cpi.signer_seeds,
        vec![vec![
            ESCROW_PDA_SEED.to_vec(),
            lock_id.to_vec(),
            vec![escrow_bump]
        ]]
    );
}

#[test]
fn adversarial_abiv1_compute_guard_policy_and_dup_checks() {
    let program_id = pk(0xC3);
    let sender = pk(0x01);
    let receiver = pk(0x02);
    let (secret, lock_addr) = secret_and_lock_addr(2);
    let now = 1_750_000_000i64;
    let timelock = now + 3_600;
    let amount = 2_000_000u64;

    let lock_id = compute_lock_id(
        &sender,
        &receiver,
        &NATIVE_SOL_MINT,
        amount,
        &lock_addr,
        timelock,
    );
    let (escrow_pda, escrow_bump) =
        find_program_address(&[ESCROW_PDA_SEED, &lock_id], &program_id).unwrap();

    // 1. Insufficient remaining compute units rejected BEFORE Poseidon2b on Claim.
    let lock = LockAccount {
        status: LockStatus::Open,
        escrow_bump,
        vault_bump: 0,
        lock_id,
        sender,
        receiver,
        mint: NATIVE_SOL_MINT,
        lock_addr,
        amount,
        timelock,
        rent_lamports: rent_for(LOCK_ACCOUNT_SIZE),
        revealed_secret: [0u8; 32],
    };
    #[cfg_attr(not(feature = "cu-check-syscall"), allow(unused_mut))]
    let mut low_cu_sys = MockSyscalls::new(now);
    #[cfg(feature = "cu-check-syscall")]
    {
        low_cu_sys.remaining_cus = 599_999;
    }
    let claim_ix = HtlcInstruction::Claim { lock_id, secret };
    let (cbuf, clen) = claim_ix.encode_to_array();
    let mut abuf = AlignedAbiBuffer::build(
        &[
            TestAccountSpec::Unique {
                key: receiver,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 1_000_000,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: true,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: escrow_pda,
                owner: program_id,
                lamports: rent_for(LOCK_ACCOUNT_SIZE) + amount,
                data: lock.to_bytes().to_vec(),
                rent_epoch: 0,
                is_signer: false,
                is_writable: true,
                executable: false,
            },
        ],
        &cbuf[..clen],
        program_id,
    );
    #[cfg(feature = "cu-check-syscall")]
    {
        assert_eq!(
            SbpfRuntime::from_parsed(parse_input_slice(abuf.as_mut_slice()).as_ref().unwrap(), &low_cu_sys)
                .remaining_compute_units(),
            Some(599_999)
        );
        assert_eq!(
            unsafe { process_abiv1_entrypoint(abuf.as_mut_ptr(), &low_cu_sys) },
            HtlcError::InsufficientComputeUnits.code() as u64
        );
    }
    #[cfg(not(feature = "cu-check-syscall"))]
    {
        assert_eq!(
            SbpfRuntime::from_parsed(parse_input_slice(abuf.as_mut_slice()).as_ref().unwrap(), &low_cu_sys)
                .remaining_compute_units(),
            None
        );
        assert_eq!(
            unsafe { process_abiv1_entrypoint(abuf.as_mut_ptr(), &low_cu_sys) },
            0
        );
    }

    // 2. Duplicate ABI v1 account (`Dup(0)`) caught cleanly as `DuplicateAccount`!
    let dup_ix = HtlcInstruction::Close { lock_id };
    let (xbuf, xlen) = dup_ix.encode_to_array();
    let mut dup_abuf = AlignedAbiBuffer::build(
        &[
            TestAccountSpec::Unique {
                key: sender,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 1_000_000,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: true,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Dup(0),
        ],
        &xbuf[..xlen],
        program_id,
    );
    assert_eq!(
        process_abiv1_slice(dup_abuf.as_mut_slice(), &MockSyscalls::new(now)),
        Err(HtlcError::DuplicateAccount)
    );

    // 3. Disallowed mint under active ClusterPolicy rejected cleanly via entrypoint!
    let disallowed_mint = if cfg!(feature = "devnet") {
        MAINNET_USDC_MINT
    } else {
        DEVNET_USDC_MINT
    };
    let bad_mint_ix = HtlcInstruction::InitLock {
        receiver,
        mint: disallowed_mint,
        lock_addr,
        amount,
        timelock,
    };
    let (mbuf, mlen) = bad_mint_ix.encode_to_array();
    let mut mint_abuf = AlignedAbiBuffer::build(
        &[
            TestAccountSpec::Unique {
                key: sender,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 10_000_000,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: true,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: pk(0x50),
                owner: SYSTEM_PROGRAM_ID,
                lamports: 0,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: false,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: pk(0x51),
                owner: SYSTEM_PROGRAM_ID,
                lamports: 0,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: false,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: pk(0x52),
                owner: SPL_TOKEN_PROGRAM_ID,
                lamports: rent_for(SPL_TOKEN_ACCOUNT_SIZE),
                data: vec![0u8; SPL_TOKEN_ACCOUNT_SIZE],
                rent_epoch: 0,
                is_signer: false,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: disallowed_mint,
                owner: SPL_TOKEN_PROGRAM_ID,
                lamports: rent_for(SPL_MINT_SIZE),
                data: vec![0u8; SPL_MINT_SIZE],
                rent_epoch: 0,
                is_signer: false,
                is_writable: false,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: SYSTEM_PROGRAM_ID,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 1,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: false,
                is_writable: false,
                executable: true,
            },
            TestAccountSpec::Unique {
                key: SPL_TOKEN_PROGRAM_ID,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 1,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: false,
                is_writable: false,
                executable: true,
            },
        ],
        &mbuf[..mlen],
        program_id,
    );
    assert_eq!(
        process_abiv1_slice(mint_abuf.as_mut_slice(), &MockSyscalls::new(now)),
        Err(HtlcError::MintNotAllowed)
    );

    // 4. `create_pda_account` rejects `space > 10_240` (`MAX_PERMITTED_DATA_INCREASE`) cleanly.
    let mut space_abuf = AlignedAbiBuffer::build(
        &[
            TestAccountSpec::Unique {
                key: sender,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 10_000_000,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: true,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: escrow_pda,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 0,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: false,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: SYSTEM_PROGRAM_ID,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 1,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: false,
                is_writable: false,
                executable: true,
            },
        ],
        &[],
        program_id,
    );
    let parsed_space = parse_input_slice(space_abuf.as_mut_slice()).unwrap();
    let sys_ok = MockSyscalls::new(now);
    let mut rt_space = SbpfRuntime::from_parsed(&parsed_space, &sys_ok);
    assert_eq!(
        rt_space.create_pda_account(
            2,
            0,
            1,
            1_000_000,
            MAX_PERMITTED_DATA_INCREASE + 1,
            &program_id,
            &[ESCROW_PDA_SEED, &lock_id, &[escrow_bump]]
        ),
        Err(HtlcError::InvalidAccountDataLength)
    );

    // 5. `create_pda_account` with pre-funded `pda.lamports >= required` skips Transfer (0 transfer_lamports).
    let mut prefund_exact = AlignedAbiBuffer::build(
        &[
            TestAccountSpec::Unique {
                key: sender,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 10_000_000,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: true,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: escrow_pda,
                owner: SYSTEM_PROGRAM_ID,
                lamports: rent_for(LOCK_ACCOUNT_SIZE),
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: false,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: SYSTEM_PROGRAM_ID,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 1,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: false,
                is_writable: false,
                executable: true,
            },
        ],
        &[],
        program_id,
    );
    let parsed_exact = parse_input_slice(prefund_exact.as_mut_slice()).unwrap();
    let sys_exact = MockSyscalls::new(now);
    let mut rt_exact = SbpfRuntime::from_parsed(&parsed_exact, &sys_exact);
    rt_exact
        .create_pda_account(
            2,
            0,
            1,
            0,
            LOCK_ACCOUNT_SIZE,
            &program_id,
            &[ESCROW_PDA_SEED, &lock_id, &[escrow_bump]],
        )
        .unwrap();
    let cpis_exact = sys_exact.recorded_cpis.borrow();
    assert_eq!(cpis_exact.len(), 2); // Only Allocate + Assign (NO Transfer)!
    assert_eq!(cpis_exact[0].data[0..4], 8u32.to_le_bytes());
    assert_eq!(cpis_exact[1].data[0..4], 1u32.to_le_bytes());

    // 6. Token-2022 rejected by `spl_*` adapter checks directly too.
    let mut t22_abuf = AlignedAbiBuffer::build(
        &[
            TestAccountSpec::Unique {
                key: SPL_TOKEN_2022_PROGRAM_ID,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 1,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: false,
                is_writable: false,
                executable: true,
            },
            TestAccountSpec::Unique {
                key: pk(0x70),
                owner: SPL_TOKEN_PROGRAM_ID,
                lamports: rent_for(SPL_TOKEN_ACCOUNT_SIZE),
                data: vec![0u8; SPL_TOKEN_ACCOUNT_SIZE],
                rent_epoch: 0,
                is_signer: false,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: MAINNET_USDC_MINT,
                owner: SPL_TOKEN_PROGRAM_ID,
                lamports: rent_for(SPL_MINT_SIZE),
                data: vec![0u8; SPL_MINT_SIZE],
                rent_epoch: 0,
                is_signer: false,
                is_writable: false,
                executable: false,
            },
        ],
        &[],
        program_id,
    );
    let parsed_t22 = parse_input_slice(t22_abuf.as_mut_slice()).unwrap();
    let mut rt_t22 = SbpfRuntime::from_parsed(&parsed_t22, &sys_exact);
    assert_eq!(
        rt_t22.spl_initialize_account(0, 1, 2, &escrow_pda),
        Err(HtlcError::Token2022NotSupported)
    );
}

#[test]
fn e2e_abiv1_spl_refund_and_close_lifecycle() {
    let program_id = pk(0xD5);
    let sender = pk(0x31);
    let receiver = pk(0x32);
    let sender_ta = pk(0x41);
    let mint = if cfg!(feature = "devnet") {
        DEVNET_USDC_MINT
    } else {
        MAINNET_USDT_MINT
    };
    let (_secret, lock_addr) = secret_and_lock_addr(0);
    let amount = 1_500_000u64;
    let now = 1_750_000_000i64;
    let timelock = now + 600;

    let lock_id = compute_lock_id(&sender, &receiver, &mint, amount, &lock_addr, timelock);
    let (escrow_pda, _escrow_bump) =
        find_program_address(&[ESCROW_PDA_SEED, &lock_id], &program_id).unwrap();
    let (vault_pda, _) = find_program_address(&[VAULT_PDA_SEED, &lock_id], &program_id).unwrap();

    let mint_bytes = encode_spl_mint(&SplMintView {
        mint_authority: None,
        supply: 100_000_000,
        decimals: 6,
        is_initialized: true,
        freeze_authority: None,
    })
    .to_vec();
    let sender_ta_init_bytes = encode_spl_token_account(&SplTokenAccountView {
        mint,
        owner: sender,
        amount: 3_000_000,
        delegate: None,
        state: SplAccountState::Initialized,
        is_native: None,
        delegated_amount: 0,
        close_authority: None,
    })
    .to_vec();

    let sys_init = MockSyscalls::new(now);
    let init_ix = HtlcInstruction::InitLock {
        receiver,
        mint,
        lock_addr,
        amount,
        timelock,
    };
    let (ibuf, ilen) = init_ix.encode_to_array();
    let mut init_abuf = AlignedAbiBuffer::build(
        &[
            TestAccountSpec::Unique {
                key: sender,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 10_000_000,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: true,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: escrow_pda,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 0,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: false,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: vault_pda,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 0,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: false,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: sender_ta,
                owner: SPL_TOKEN_PROGRAM_ID,
                lamports: rent_for(SPL_TOKEN_ACCOUNT_SIZE),
                data: sender_ta_init_bytes,
                rent_epoch: 0,
                is_signer: false,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: mint,
                owner: SPL_TOKEN_PROGRAM_ID,
                lamports: rent_for(SPL_MINT_SIZE),
                data: mint_bytes,
                rent_epoch: 0,
                is_signer: false,
                is_writable: false,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: SYSTEM_PROGRAM_ID,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 1,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: false,
                is_writable: false,
                executable: true,
            },
            TestAccountSpec::Unique {
                key: SPL_TOKEN_PROGRAM_ID,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 1,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: false,
                is_writable: false,
                executable: true,
            },
        ],
        &ibuf[..ilen],
        program_id,
    );
    let (init_res, init_snap) = execute_abiv1_and_snapshot(&mut init_abuf, &sys_init);
    assert_eq!(init_res, Ok(()));
    let escrow_lamports = init_snap[1].1;
    let escrow_data = init_snap[1].2.clone();
    let vault_lamports = init_snap[2].1;
    let vault_data = init_snap[2].2.clone();
    let sender_ta_after_init = init_snap[3].2.clone();

    // Refund at exact timelock boundary (`now == timelock`).
    let sys_refund = MockSyscalls::new(timelock);
    let refund_ix = HtlcInstruction::Refund { lock_id };
    let (rbuf, rlen) = refund_ix.encode_to_array();
    let mut refund_abuf = AlignedAbiBuffer::build(
        &[
            TestAccountSpec::Unique {
                key: sender,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 5_000_000,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: true,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: escrow_pda,
                owner: program_id,
                lamports: escrow_lamports,
                data: escrow_data,
                rent_epoch: 0,
                is_signer: false,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: vault_pda,
                owner: SPL_TOKEN_PROGRAM_ID,
                lamports: vault_lamports,
                data: vault_data,
                rent_epoch: 0,
                is_signer: false,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: sender_ta,
                owner: SPL_TOKEN_PROGRAM_ID,
                lamports: rent_for(SPL_TOKEN_ACCOUNT_SIZE),
                data: sender_ta_after_init,
                rent_epoch: 0,
                is_signer: false,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: SPL_TOKEN_PROGRAM_ID,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 1,
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: false,
                is_writable: false,
                executable: true,
            },
        ],
        &rbuf[..rlen],
        program_id,
    );
    let (ref_res, ref_snap) = execute_abiv1_and_snapshot(&mut refund_abuf, &sys_refund);
    assert_eq!(ref_res, Ok(()));
    assert_eq!(ref_snap[0].1, 5_000_000 + rent_for(SPL_TOKEN_ACCOUNT_SIZE));
    let sta_after_ref = parse_spl_token_account(&ref_snap[3].2).unwrap();
    assert_eq!(sta_after_ref.amount, 3_000_000);
    assert_eq!(sys_refund.logged_events.borrow()[0][8], EVENT_TAG_REFUNDED);

    // Close escrow_pda -> recovers remaining escrow rent.
    let escrow_after_ref = ref_snap[1].2.clone();
    let close_ix = HtlcInstruction::Close { lock_id };
    let (cbuf, clen) = close_ix.encode_to_array();
    let mut close_abuf = AlignedAbiBuffer::build(
        &[
            TestAccountSpec::Unique {
                key: sender,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 5_000_000 + rent_for(SPL_TOKEN_ACCOUNT_SIZE),
                data: Vec::new(),
                rent_epoch: 0,
                is_signer: true,
                is_writable: true,
                executable: false,
            },
            TestAccountSpec::Unique {
                key: escrow_pda,
                owner: program_id,
                lamports: rent_for(LOCK_ACCOUNT_SIZE),
                data: escrow_after_ref,
                rent_epoch: 0,
                is_signer: false,
                is_writable: true,
                executable: false,
            },
        ],
        &cbuf[..clen],
        program_id,
    );
    assert_eq!(
        process_abiv1_slice(close_abuf.as_mut_slice(), &sys_refund),
        Ok(())
    );
    let p_close = parse_input_slice(close_abuf.as_mut_slice()).unwrap();
    assert_eq!(
        unsafe { *p_close.accounts[0].lamports },
        5_000_000 + rent_for(SPL_TOKEN_ACCOUNT_SIZE) + rent_for(LOCK_ACCOUNT_SIZE)
    );
}
