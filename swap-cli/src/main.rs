//! `swap-cli`: the command line of the two-role NOID <-> ETH swap tool.
//!
//! Chain reads come from recorded fixture files (`--*-fixture`) or from a live
//! JSON-RPC node (`--*-rpc URL`, over `--transport tcp|curl`). Reads are read-only
//! RPC methods. The only command that can send anything to a chain is
//! `claim ... --submit` (Bob's NOID claim, client R); everything else only decides,
//! prints and writes local files.
//!
//! Commands:
//!   new-alice     create Alice's swap file (secret sealed) and print the bundle for Bob
//!   new-bob       create Bob's swap file from Alice's bundle (byte-for-byte rebuild check)
//!   bundle        print a swap file's public section (what the counterparty needs)
//!   status        print role, phase, history and pending action (never the secret)
//!   tick          run the watchers (fixtures or live) and print the engine's decision
//!   claim         Bob: if the engine says ClaimNoid, build+prove+verify the claim; --submit sends it
//!   alice-params  print the contract parameters/definition Alice funds with the stock wallet
//!   gates         evaluate the section 4.2 gates for given heights and times
//!   wallet        the NOID swap wallet of one swap (Alice): new, address, balance, fund, recover, sweep, export
//!   ethkey        the Ethereum swap key of one party: new, address, emit (the key leaves only through a pipe)
//!
//! The passphrase that seals Alice's secret is read from the environment
//! variable named by `--passphrase-env` (default `SWAP_PASSPHRASE`), never from
//! the command line.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::exit;
use std::time::Duration;

use noid_poseidon2b::primitives::Address;
use swap_cli::client::raw::{client_r_selftest, RawClaimExecutor};
use swap_cli::bundle::{open_bundle, BundleStatus, CheckedBundle};
use swap_cli::client::{IntentSubmitter, RpcSubmitter};
use swap_cli::contract_params::{alice_commands, check_object_file, contract_params};
use swap_cli::engine::{
    cancel_intent_checked, check_external_close_phase, decide, expected_lock_id, external_close_event, normalize_txid, observe_only_refusal, tick_apply, tick_observe, Action, IntentStatus, Runner,
    INTENT_KINDS,
};
use swap_cli::equiv::{verify_receipt, ProcessRunner, VerifyRequest};
use swap_cli::params::{self, ContractVersion, EthAsset, ProfileName};
use swap_cli::secret::{parse_hex32, LockKind, Secret, Variant};
use swap_cli::state::{BobPhase, Phase, Role};
use swap_cli::wallet::flow::{self, FlowEnv, Outcome};
use swap_cli::wallet::key::WalletFile;
use swap_cli::wallet::WalletKey;
use swap_cli::swapfile::{AttestationSource, BobTerms, EquivalenceAttestation, EthParams, HashlockRegistry, KdfParams, Passphrase, SwapFile, SwapLock, SwapPublic};
use swap_cli::watch::eth::{EthWatcher, LockDiscovery};
use swap_cli::watch::exec::ExecJsonRpc;
use swap_cli::watch::http::{is_loopback_http, normalize_endpoint, HttpJsonRpc};
use swap_cli::watch::parano1d::NoidWatcher;
use swap_cli::watch::record::RecordingRpc;
use swap_cli::watch::{EthObservation, FixtureRpc, JsonRpc, NoidObservation};

const USAGE: &str = "usage:
  swap-cli new-alice --out FILE --alice o1.. --bob o1.. --amount MICRONOID --fee-estimate MICRONOID
                     --h-create HEIGHT --eth-contract 0x.. --eth-chain-id N (--eth-amount-wei N | --eth-amount-units N)
                     --eth-receiver 0x.. --eth-sender 0x.. [--variant raw|stock]
                     [--eth-asset eth|pol|bnb|usdt|usdc] [--eth-token 0x..]
                     [--eth-code-hash 0x..] [--profile production|rehearsal|sepolia|base|base-sepolia|optimism|optimism-sepolia|arbitrum|arbitrum-sepolia|polygon|polygon-amoy|bsc|bsc-testnet] [--contract-version 1|2]
                     [--floor-seen MICRONOID] [--passphrase-env VAR] [--registry FILE] [--eth-lock-kind sha256|poseidon]
                     (the bundle printed on stdout carries a `bundle_check`; hand it to Bob as a file and compare the `bundle check:` line on stderr on both machines; the line `bundle digest: <64 hex>` after it is the whole digest, for a program)
                     (--eth-asset: native chain asset eth|pol|bnb (18 decimals, --eth-amount-wei; or --eth-amount-units when --eth-asset is explicit) or an allowlisted ERC-20 stablecoin
                      usdt|usdc (6 decimals on ETH/L2/Polygon, 18 decimals on BSC; --eth-lock-kind poseidon, --variant raw, --eth-amount-units required, --eth-amount-wei refused;
                      --eth-token defaults to the profile's allowlisted token address and must match if given, refused for native assets))
                     (--eth-lock-kind: the Ethereum lock. sha256 (default) = HTLC.sol keyed on SHA-256(s), native assets only, Bob needs the equivalence proof; poseidon =
                      HTLCPoseidonV2.sol (native ETH/POL/BNB) or HTLCPoseidonERC20.sol / HTLCPoseidonERC20V2.sol (USDT/USDC) keyed on A = Addr(s), the raw variant only, NO equivalence proof, the lock word is the NOID claim authority;
                      the bundle carries a non-default kind and Bob must ask for the same)
                     (--eth-code-hash is optional: the keccak256 of the HTLC runtime code is compiled into this tool; an ETH spend is refused
                      unless the contract on chain has exactly that code; a given value must equal it, no value pins another contract)
                     (contract version 1 = HashTimeLock, a close pays [5,800 .. max_fee], max_fee = max(50,000, 3 x --fee-estimate); 2 =
                      HashTimeLockV2, every close pays exactly max_fee = max(50,000, 5 x max(--fee-estimate, --floor-seen)); both at most
                      1 % of the amount; default 1; the bundle carries a non-default version and Bob must ask for the same;
                      --floor-seen = the highest relay floor you saw in the last 24 h, v2 only, ignored with a note for v1)
                     (rehearsal: short windows, at most 20 NOID, 0.01 ETH, 25 USDT/USDC, Ethereum chain 31337 only; sepolia: the same caps, chain 11155111 only,
                      windows long enough for the real Sepolia finality; multi-EVM profiles pin their canonical chain IDs, finality/confirmation floors, and token allowlists; the bundle carries the profile)
  swap-cli new-bob --bundle FILE --out FILE --bob o1.. --amount MICRONOID --eth-chain-id N --eth-contract 0x..
                   (--eth-amount-wei N | --eth-amount-units N) --eth-sender 0x.. [--eth-asset eth|pol|bnb|usdt|usdc] [--eth-token 0x..]
                   [--eth-code-hash 0x..] [--variant raw|stock]
                   [--profile production|rehearsal|sepolia|base|base-sepolia|optimism|optimism-sepolia|arbitrum|arbitrum-sepolia|polygon|polygon-amoy|bsc|bsc-testnet] [--contract-version 1|2] [--pinned-image-id HEX] [--eth-lock-kind sha256|poseidon]
                   --receipt FILE --equiv-prove BIN [--registry FILE] [--allow-unchecked-bundle]
                   (new-bob verifies the bundle's `bundle_check` before anything else; a bundle without one is refused unless --allow-unchecked-bundle, for bundles made before the check existed)
                   (--eth-lock-kind poseidon: NO --receipt, --equiv-prove, --equiv-*, --pinned-image-id (refused); the tool runs the client R self-test
                    on this machine before it writes the file (a throwaway authorization, proved and verified); the lock word must be the claim
                    authority of the opening this tool rebuilds)
                   (this tool runs `BIN verify <variant> <H> <A> FILE` with H and A from the bundle and requires its
                    image id to equal the one compiled into this tool (the local build's until milestone M1.1);
                    --pinned-image-id is optional and, if given, must equal it; --variant defaults to the bundle's;
                    --profile and --contract-version must equal the bundle's)
  swap-cli new-bob ... --equiv-h 0x.. --equiv-a o1.. --equiv-image-id HEX      (REHEARSAL profile only)
                   (typed fallback without --receipt: refused under production and sepolia; with --receipt these three
                    become optional and must agree)
  swap-cli self-test FILE [--noid-rpc URL | --call-height N] [--transport tcp|curl] [--curl-path PATH] [--rpc-timeout SECS]
                (Bob, poseidon swaps: proves and verifies a throwaway owner authorization with client R on THIS machine and records it in the file;
                 the engine does not offer lock_eth without a passed self-test for the version of the next block. Nothing is sent.)
  swap-cli bundle FILE
  swap-cli status FILE
  swap-cli secret FILE [--passphrase-env VAR]   (Alice only: the 32-byte secret as 0x-hex, for equiv-prove and the Ethereum reveal)
  swap-cli tick FILE (--noid-fixture FILE | --noid-rpc URL) (--eth-fixture FILE | --eth-rpc URL)
                [--record-noid FILE] [--record-eth FILE] [--now UNIX (fixtures only)] [--pending-tx 0x..]... [--reveal-tx 0x..] [--apply]
                [--closed-by TXID] [--accept-producer-concentration] [--acknowledge-producer-share PERMILLE] [--single-node-ok] [--observe-only]
                (--observe-only, with --apply only: write the facts the observation shows (phase moves, instance gone, lock seen, reorgs, the stored --eth-from-block,
                 the producer-screen detections and other alerts) and NOTHING a decision records: no intent, no recorded abort, no spend parameters in the output (the action
                 prints as a read-only tick prints it). Refused when the file holds an intent or a pending action or its history shows an intent was ever decided (run a full --apply then), together with --closed-by,
                 and without --apply. For a watch that must not freeze a spend before the person has approved it)
                (--closed-by: record a close made OUTSIDE this tool, e.g. the wallet CLI's recovery close. Needs the transaction confirmed on the node and the
                 instance gone; writes only with --apply; refuses otherwise. Alice: recovery close at h >= D, Bob: claim at h < D)
                [--eth-from-block N] [--transport tcp|curl] [--curl-path PATH] [--rpc-timeout SECS]
                (--eth-from-block: given once on a live non-local chain; `tick --apply` / `claim --submit` store it in the file, later commands reuse it (REVIEW-3 F7))
  swap-cli intent FILE [--show]                  (the spending action `tick --apply` froze: lock id, amounts, T_reveal ...)
  swap-cli intent FILE --cancel (--noid-fixture FILE | --noid-rpc URL) (--eth-fixture FILE | --eth-rpc URL) [...tick flags]
                [--i-checked-the-wallet]
                (drop an intent that was never sent; refused if the chain already shows its effect. A fund_noid intent needs --i-checked-the-wallet:
                 the node cannot list a funding in its mempool, so you vouch that the wallet shows none pending (CHAOS F-15))
  swap-cli claim FILE (--noid-rpc URL | --noid-fixture FILE) (--eth-rpc URL | --eth-fixture FILE)
                 [--submit] [--submit-rpc URL]... [--intent-out FILE] [--now UNIX] [--pending-tx 0x..]... [--reveal-tx 0x..]
                 [--record-noid FILE] [--record-eth FILE] [--eth-from-block N]
                 [--transport tcp|curl] [--curl-path PATH] [--rpc-timeout SECS]
                 (Bob only; dry run unless --submit; --submit needs a live --noid-rpc)
  swap-cli alice-params FILE [--definition-out FILE] [--params-out FILE] [--check-object FILE]
  swap-cli gates --d HEIGHT --h-now HEIGHT --t-now UNIX [--h-final HEIGHT] [--profile production|rehearsal|sepolia|base|base-sepolia|optimism|optimism-sepolia|arbitrum|arbitrum-sepolia|polygon|polygon-amoy|bsc|bsc-testnet]
  swap-cli wallet new --out WALLETFILE [--passphrase-env VAR]
                (the NOID swap wallet, piece 2a: a fresh throwaway wallet for ONE swap. `new` makes the wallet (a random 32-byte master secret, sealed with the
                 passphrase) and prints its address; hand the file to `new-alice --wallet WALLETFILE [--payout o1..]`, which seals the secret into the swap file and
                 sets the swap's recovery address to the wallet's address. The address is the stock wallet's first address for that master secret, so
                 `wallet export` lets you import it into the stock wallet: you are never locked in)
  swap-cli wallet address FILE
  swap-cli wallet balance FILE --noid-rpc URL [--transport tcp|curl] [--curl-path PATH] [--rpc-timeout SECS]
                (plain NOID coins only; native-asset carriers are shown apart and never counted; the amount, the funding's fee and whether the deposit covers them)
  swap-cli wallet fund|recover|sweep FILE --noid-rpc URL [--submit-rpc URL]... [--dry-run | --submit] [--passphrase-env VAR] [--transport ..] [--curl-path ..] [--rpc-timeout ..]
                (fund: a plain payment of exactly the swap's amount to the contract's address, from the wallet. recover: the close at or after the deadline, which pays the
                 wallet. sweep: everything spendable minus the fee to the payout address stored in the swap file, only once the swap is over and the swap's own instance is
                 closed. Without --submit nothing is sent and nothing is written: the transaction is built, proved, verified and printed (--dry-run says the same).
                 With --submit the transaction's bytes and id are written beside the swap file (FILE.wallet-fund.json etc.) BEFORE they are sent; a run
                 that is interrupted or times out is finished by running the same command again, which sends the SAME bytes, never a second funding. A failed
                 send is reported as 'may have been sent' whenever it might have left. The funding is refused after the swap's last funding height.)
  swap-cli ethkey new --out KEYFILE [--passphrase-env VAR]     (stdin: the two lines `live.js keygen --stdout` writes, the address then the key)
                (the Ethereum swap key, piece 2b: a fresh throwaway key for ONE swap and one party. This tool has no secp256k1 code, so the key is made by
                 `node scripts/live.js keygen --stdout | swap-cli ethkey new --out KEYFILE`; this command checks the key is a valid secp256k1 secret, seals it with the
                 passphrase and prints only the address. Run `swap-cli ethkey emit KEYFILE | node scripts/live.js address --key-stdin --expect ADDRESS` once: that
                 recomputes the address from the key (this tool cannot). Hand the file to `new-alice --eth-key` or `new-bob --eth-key`; delete it once the swap file holds the key.)
  swap-cli ethkey address FILE          (the address, and for a swap file the payout address too; KEYFILE or a swap file)
  swap-cli ethkey emit FILE [--passphrase-env VAR]
                (writes the raw key, `0x` and 64 hex, on stdout for a PIPE only (it refuses a terminal): swap-cli ethkey emit FILE | node scripts/live.js ... --key-stdin.
                 KEYFILE or a swap file. Never on a command line, never in a log.)
  swap-cli new-alice|new-bob ... --eth-key KEYFILE --eth-payout 0x..
                (seal the Ethereum swap key into the swap file; the key's address must be --eth-receiver (Alice) or --eth-sender (Bob). --eth-payout is the user's own Ethereum
                 address `live.js sweep` sends what is left to: stored in the file, bound to the sealed key; both flags are given together)
  swap-cli wallet export FILE --i-understand-this-is-the-key [--passphrase-env VAR]
                (prints the wallet's master secret and the 699-byte opening ONCE, on stdout, for a backup. To use them without this tool: import the master secret into a
                 FRESH stock-wallet data folder with `parano1d --import-wallet-secret`; the first address that wallet shows is the swap wallet's.)
  swap-cli sol gates [--profile sol-mainnet|sol-devnet|sol-rehearsal]
  swap-cli sol new-alice --out FILE --bundle BUNDLE --profile ... --asset sol|usdt|usdc --sol-amount-units N
                         --program-id PK --alice-receiver PK --bob-sender PK [--alice-noid ADDR] --bob-noid ADDR
                         --amount-micronoid N --fee-estimate N --h-create N [--timelock N]
                         [--wallet WALLETFILE --payout ADDR] [--sol-key KEYFILE]
                         [--passphrase-file FILE | --passphrase-env VAR]
  swap-cli sol new-bob --bundle BUNDLE --out FILE [--passphrase-file FILE | --passphrase-env VAR]
  swap-cli sol bundle FILE [--json]
  swap-cli sol solkey new|address|emit --swap FILE [--pubkey PK] [--seed-stdin] [--passphrase-file FILE | --passphrase-env VAR]
  swap-cli sol wallet address --swap FILE [--json]
  swap-cli sol wallet balance --swap FILE --noid-rpc URL [--noid-rpc-2 URL] [--noid-rpc2-is-remote] [--single-node-ok]
                              [--passphrase-file FILE | --passphrase-env VAR] [--transport tcp|curl] [--curl-path PATH] [--rpc-timeout SECS] [--allow-plain-http] [--json]
  swap-cli sol wallet fund|recover|sweep --swap FILE --noid-rpc URL [--noid-rpc-2 URL] [--noid-rpc2-is-remote] [--submit-rpc URL]...
                                         [--single-node-ok] [--dry-run | --submit] [--passphrase-file FILE | --passphrase-env VAR]
                                         [--transport tcp|curl] [--curl-path PATH] [--rpc-timeout SECS] [--allow-plain-http] [--json]
  swap-cli sol wallet export --swap FILE --i-understand-this-is-the-key [--passphrase-file FILE | --passphrase-env VAR] [--json]
  swap-cli sol secret --swap FILE [--passphrase-file FILE | --passphrase-env VAR]
  swap-cli sol intent set|clear --swap FILE [--kind lock_sol|reveal_sol|refund_sol|close_sol --lock-id HEX --escrow-pda PK --timelock N --signature SIG]
  swap-cli sol tick --swap FILE (--noid-fixture FILE | --noid-rpc URL [--noid-rpc-2 URL])
                    (--sol-fixture FILE [--sol-fixture-2 FILE] | --sol-rpc URL [--sol-rpc-2 URL])
                    [--single-node-ok] [--write] [--closed-by TXID] [--now UNIX (fixtures only)]
                    [--escrow-pda PK] [--vault-pda PK] [--receiver-ta PK] [--sender-ta PK] [--lock-id HEX] [--sol-genesis-hash BASE58]
                    [--noid-rpc2-is-remote] [--sol-rpc2-is-remote] [--transport tcp|curl] [--curl-path PATH] [--rpc-timeout SECS] [--allow-plain-http]
  swap-cli sol claim --swap FILE (--noid-rpc URL [--noid-rpc-2 URL] [--noid-rpc2-is-remote] | --noid-fixture FILE) [--fee N] [--submit] [--submit-rpc URL]...
                     [--dry-run] [--intent-out FILE] [--passphrase-file FILE | --passphrase-env VAR]
                     [--wallet FILE] [--to ADDR] [--ignore-rotation-guard]
                     [--transport tcp|curl] [--curl-path PATH] [--rpc-timeout SECS] [--allow-plain-http]
  swap-cli noid-preflight (--noid-rpc URL | --noid-fixture FILE) [...]     (Parano1d contract protocol, v2.1 maturity, sync, P2P, and chain preflight; run with -h for flags)
  swap-cli noid-receipt watch|list|export|verify|import [...]              (portable Parano1d contract receipts and `.noid-receipt.json` archives; run with -h for flags)
  swap-cli proof-pool status|add|pop-check|prune [...]                     (encrypted pre-proved equivalence proof pool with T9 anti-reuse; run with -h for flags)
  swap-cli noid-mempool-diag [...]                                         (secondary non-authoritative contract mempool propagation diagnostic; run with -h for flags)
  swap-cli maker init|check|preflight|tick|run|status|halt [...]           (headless automated market maker daemon; dry-run by default; run with -h for flags)
  swap-cli mm-vault create|fund|sync|status|fund-htlc|recover [...]        (capped period_budget_wallet MM vault lifecycle; run with -h for flags)
  swap-cli btc gates|new-alice|new-bob|verify-equiv|btckey|secret|intent|tick|claim [...] (Bitcoin <-> NOID swaps; run with -h for flags)
  --transport tcp   built-in http:// client (default; no TLS)
  --transport curl  spawn curl (default /mnt/c/Windows/System32/curl.exe in WSL, else `curl`); also https://
  Plain http:// is accepted only to 127.0.0.1, localhost or [::1]; any other host needs https:// with --transport curl, or --allow-plain-http.
  A second, independent node: give --noid-rpc (or --noid-fixture) twice, and/or --eth-rpc (or --eth-fixture) twice (REVIEW-2 F5). Bob's lock needs
  the two Parano1d nodes to agree (same instance, tips within 2 blocks); Alice's reveal needs the two Ethereum nodes to agree (same lock, finalized
  heights within 64). Under the production and sepolia profiles a single node blocks those two steps unless --single-node-ok; rehearsal accepts one with a note. The second endpoint must differ from the first (REVIEW-3 G3); a second node that runs on another machine and is reached through a local port (an SSH tunnel) can be declared with --noid-rpc2-is-remote / --eth-rpc2-is-remote, which changes the text of the same-host note and nothing else. An unknown tip header time blocks every NOID-side spend (REVIEW-3 F5). The same applies to declaring a swap `lost` (REVIEW-4 R4-9). With two Ethereum nodes Bob reads the secret from either one, and while he waits for it every tick compares the Ethereum head time with the clock (REVIEW-4 R4-8).
  Producer concentration (threat T21, docs/bob-concentration-gate.md): before Bob locks, `tick` reads the Parano1d block headers from his own node (--noid-rpc, never a
  fixture), keeps them in FILE.producers, and counts who produced the last 2,880 and the last 720 blocks. Since 0.2.0 THE SHARE NEVER REFUSES: one address above 35 % (production)
  gets a warning, above 50 % a loud one (no time window protects Bob from a majority miner who is Alice), and a share that cannot be read (no headers, incomplete, stale) is
  reported as unknown with a warning; `lock_eth` is offered in every case. Under the production profile `lock_eth` is still not offered while the second Parano1d node disagrees
  or is missing (under production --single-node-ok does not relax the second-node part of this check) or after a remembered disagreement; under sepolia and rehearsal that check only warns.
  The two largest addresses together above 50 % always only warn. --accept-producer-concentration (tick) waives those production refusals: it
  prints a warning on every tick and writes one history entry; it is never implied by a profile. --acknowledge-producer-share PERMILLE (1 to 650; tick and the other commands that read the nodes) is kept for compatibility: production only,
  it waives 'no second Parano1d node' when the one --noid-rpc is a literal loopback node (127.0.0.1 or [::1], not localhost) and nothing about the share (the share part is a no-op since 0.2.0); it never waives a second node
  that disagrees, a remembered disagreement or the alert latch; the tick prints an ACKNOWLEDGED line and the history records producer_share_acknowledged. The tick JSON carries the structured `producer_screen` object (state, share_known, warning). A detection that cannot come from two honest nodes (another producer for a
  block with equal hashes, confirmed by a second ask; or another block below an anchor they agree on) is kept in FILE.producer-differs and, with `tick --apply`, in the history
  of FILE, and refuses the lock for the rest of that swap file under production: once a `tick --apply` has run, removing the marker does not clear it (the swap file's history keeps it); the ways on are the flag above or a new swap file.
  It is a screen, not a defence.";

/// Flags that never take a value, so `claim --submit FILE` cannot swallow FILE.
const BOOL_FLAGS: &[&str] = &[
    "passphrase-stdin",
    "dry-run",
    "i-understand-this-is-the-key",
    "apply",
    "observe-only",
    "submit",
    "fast-kdf",
    "cancel",
    "show",
    "single-node-ok",
    "accept-producer-concentration",
    "allow-plain-http",
    "i-checked-the-wallet",
    "allow-unchecked-bundle",
    "allow-low-occupancy-fee",
    "allow-hot-htlc-refund",
    "allow-zero-peers",
    "allow-testnet",
    "allow-pre-v2-1",
    "retry-pending",
    "noid-rpc2-is-remote",
    "eth-rpc2-is-remote",
    "sol-rpc2-is-remote",
    "ignore-rotation-guard",
    "seed-stdin",
    "write",
    "force",
    "json",
];

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Err(e) = run(&args) {
        eprintln!("error: {e}");
        exit(1);
    }
}

type Res<T> = Result<T, String>;

fn run(args: &[String]) -> Res<()> {
    let Some(cmd) = args.first() else {
        return Err(USAGE.into());
    };
    if let Some(res) = run_parano1d_ext(cmd, &args[1..]) {
        return res;
    }
    if cmd == "maker" {
        return swap_cli::maker::cli::run_maker_cmd(&args[1..]);
    }
    if cmd == "mm-vault" {
        return swap_cli::mm_vault_cli::run_mm_vault_cmd(&args[1..]);
    }
    if cmd == "btc" {
        return swap_cli::btc_cli::run(&args[1..]);
    }
    let (positional, flags) = parse_flags(&args[1..])?;
    match cmd.as_str() {
        "new-alice" => new_alice(&flags),
        "new-bob" => new_bob(&flags),
        "bundle" => bundle(positional.first().ok_or(USAGE)?),
        "status" => status(positional.first().ok_or(USAGE)?),
        "verify-sealed" => verify_sealed(positional.first().ok_or(USAGE)?, &flags),
        "secret" => secret(positional.first().ok_or(USAGE)?, &flags),
        "self-test" => self_test(positional.first().ok_or(USAGE)?, &flags),
        "tick" => tick(positional.first().ok_or(USAGE)?, &flags),
        "intent" => intent(positional.first().ok_or(USAGE)?, &flags),
        "claim" => claim(positional.first().ok_or(USAGE)?, &flags),
        "alice-params" => alice_params(positional.first().ok_or(USAGE)?, &flags),
        "gates" => gates(&flags),
        "wallet" => wallet_cmd(&positional, &flags),
        "ethkey" => ethkey_cmd(&positional, &flags),
        "sol" => sol_cmd(&positional, &flags),
        _ => Err(USAGE.into()),
    }
}

/// Every flag the commands read (the usage text names them all). An unknown one is refused: a mistyped safety flag must not be ignored.
const KNOWN_FLAGS: &[&str] = &[
    "accept-producer-concentration",
    "acknowledge-producer-share",
    "alice",
    "alice-bundle",
    "alice-noid",
    "alice-receiver",
    "allow-hot-htlc-refund",
    "allow-low-occupancy-fee",
    "allow-plain-http",
    "allow-pre-v2-1",
    "allow-testnet",
    "allow-unchecked-bundle",
    "allow-zero-peers",
    "amount",
    "amount-micronoid",
    "apply",
    "asset",
    "bob",
    "bob-noid",
    "bob-sender",
    "budget-micronoid",
    "bundle",
    "call-height",
    "cancel",
    "check-object",
    "closed-by",
    "contract-version",
    "curl-path",
    "d",
    "definition-out",
    "dry-run",
    "equiv",
    "equiv-a",
    "equiv-h",
    "equiv-image-id",
    "equiv-prove",
    "escrow-pda",
    "eth",
    "eth-amount-units",
    "eth-amount-wei",
    "eth-asset",
    "eth-chain-id",
    "eth-code-hash",
    "eth-contract",
    "eth-fixture",
    "eth-from-block",
    "eth-key",
    "eth-lock-kind",
    "eth-payout",
    "eth-receiver",
    "eth-rpc",
    "eth-rpc2-is-remote",
    "eth-sender",
    "eth-token",
    "expect",
    "expected-claim-fee-micronoid",
    "fast-kdf",
    "fee",
    "fee-estimate",
    "flag",
    "floor-seen",
    "force",
    "h-create",
    "h-final",
    "h-now",
    "i-checked-the-wallet",
    "i-understand-this-is-the-key",
    "ignore-rotation-guard",
    "import-wallet-secret",
    "intent-out",
    "json",
    "key",
    "key-stdin",
    "kind",
    "lock-id",
    "lock-timeout-secs",
    "max-fee-micronoid",
    "max-payout-micronoid",
    "min-retained-micronoid",
    "noid",
    "noid-fixture",
    "noid-rpc",
    "noid-rpc-2",
    "noid-rpc2-is-remote",
    "now",
    "observe-only",
    "out",
    "params-out",
    "passphrase-env",
    "passphrase-file",
    "payout",
    "payout-recipient",
    "pending-tx",
    "period-blocks",
    "pinned-image-id",
    "profile",
    "program-id",
    "pubkey",
    "receipt",
    "receiver-ta",
    "record",
    "record-eth",
    "record-noid",
    "recover-at",
    "recovery-key",
    "recovery-wallet",
    "registry",
    "retry-pending",
    "reveal-tx",
    "role",
    "rpc-timeout",
    "secret-stdin",
    "seed-stdin",
    "sender-ta",
    "show",
    "signature",
    "single-node-ok",
    "sol-amount-units",
    "sol-fixture",
    "sol-fixture-2",
    "sol-genesis-hash",
    "sol-key",
    "sol-rpc",
    "sol-rpc-2",
    "sol-rpc2-is-remote",
    "spending-key",
    "spending-wallet",
    "start-height",
    "stdout",
    "submit",
    "submit-rpc",
    "swap",
    "t-now",
    "timelock",
    "to",
    "transport",
    "variant",
    "vault",
    "vault-id",
    "vault-pda",
    "wallet",
    "write",
];

/// `--key value` and bare `--flag`; repeated keys accumulate. A flag that is not in [`KNOWN_FLAGS`] is refused, and a token that starts with
/// `-` is never taken as a flag's value (a mistyped or missing value must not swallow the next flag).
fn parse_flags(args: &[String]) -> Res<(Vec<String>, HashMap<String, Vec<String>>)> {
    let mut positional = Vec::new();
    let mut flags: HashMap<String, Vec<String>> = HashMap::new();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if let Some(key) = arg.strip_prefix("--") {
            if !KNOWN_FLAGS.contains(&key) && !BOOL_FLAGS.contains(&key) {
                return Err(format!("unknown flag --{key}\n{USAGE}"));
            }
            let value = if BOOL_FLAGS.contains(&key) { None } else { args.get(i + 1).filter(|v| !v.starts_with('-')).cloned() };
            match value {
                Some(v) => {
                    flags.entry(key.to_string()).or_default().push(v);
                    i += 2;
                }
                None => {
                    flags.entry(key.to_string()).or_default().push("true".into());
                    i += 1;
                }
            }
        } else if arg.len() > 1 && arg.starts_with('-') {
            return Err(format!("unknown option {arg}: flags are written with two dashes\n{USAGE}"));
        } else {
            positional.push(arg.clone());
            i += 1;
        }
    }
    Ok((positional, flags))
}
// ---------------------------------------------------------------- chain sources

/// Transport settings shared by every `--*-rpc`.
struct Net {
    curl: bool,
    curl_path: Option<String>,
    timeout: Duration,
    /// `--allow-plain-http`: accept `http://` to a host that is not the local machine (REVIEW-2 F5).
    allow_plain_http: bool,
}

fn net(flags: &HashMap<String, Vec<String>>) -> Res<Net> {
    let curl = match flag(flags, "transport").unwrap_or("tcp") {
        "tcp" => false,
        "curl" => true,
        other => return Err(format!("--transport: expected tcp or curl, got {other}")),
    };
    let secs = match flags.get("rpc-timeout").and_then(|v| v.first()) {
        Some(t) => t.parse::<u64>().ok().filter(|s| *s > 0).ok_or_else(|| format!("--rpc-timeout: expected seconds > 0, got {t}"))?,
        None => 30,
    };
    Ok(Net {
        curl,
        curl_path: flags.get("curl-path").and_then(|v| v.first()).cloned(),
        timeout: Duration::from_secs(secs),
        allow_plain_http: flags.contains_key("allow-plain-http"),
    })
}

/// `scheme://host:port` only: a URL may carry an API key in its path or query.
fn redact(url: &str) -> String {
    let url = url.trim();
    let (scheme, rest) = url.split_once("://").unwrap_or(("", url));
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    // Credentials in front of an `@` are not part of the address that is shown.
    let host = authority.rsplit('@').next().unwrap_or(authority);
    format!("{scheme}://{host}")
}

/// Scrub raw RPC URLs (plus embedded credentials, paths, and query strings) from runtime error text (`LOW-9`).
fn scrub_urls(msg: &str, urls: &[String]) -> String {
    let mut out = msg.to_string();
    for raw in urls {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let clean = redact(trimmed);
        out = out.replace(raw, &clean);
        if trimmed != raw {
            out = out.replace(trimmed, &clean);
        }
        if let Some((scheme, rest)) = trimmed.split_once("://") {
            let cut = rest.find(['/', '?', '#']).unwrap_or(rest.len());
            let (authority, suffix) = rest.split_at(cut);
            let host = authority.rsplit_once('@').map_or(authority, |(creds, host)| {
                if !creds.is_empty() {
                    out = out.replace(&format!("{creds}@"), "");
                }
                host
            });
            if !suffix.is_empty() {
                out = out.replace(&format!("{scheme}://{host}{suffix}"), &clean);
                if suffix != "/" {
                    out = out.replace(&format!("{authority}{suffix}"), host);
                    out = out.replace(&format!("{host}{suffix}"), host);
                }
                if let Some((_, q)) = suffix.split_once('?') {
                    if !q.is_empty() {
                        out = out.replace(&format!("?{q}"), "");
                    }
                }
            }
        }
    }
    out
}

fn endpoint_dedup_key(url: &str) -> String {
    normalize_endpoint(url)
        .map(|e| e.origin)
        .unwrap_or_else(|| url.trim().to_ascii_lowercase())
}

/// REVIEW-2 F5: plain `http://` leaves the local machine only with `--allow-plain-http`. `https://` (curl) and loopback are unchanged.
fn check_plain_http(net: &Net, url: &str) -> Res<()> {
    let lower = url.trim().to_ascii_lowercase();
    if lower.starts_with("http://") && !net.allow_plain_http && !is_loopback_http(url) {
        return Err(format!(
            "{}: plain HTTP to a non-loopback host can be tampered with in transit; use https:// with --transport curl, or --allow-plain-http",
            redact(url)
        ));
    }
    Ok(())
}

fn open_url(net: &Net, url: &str) -> Res<Box<dyn JsonRpc>> {
    if net.curl {
        // Only web URLs: curl would also read file:// or treat a leading '-' as an option.
        let lower = url.to_ascii_lowercase();
        if !(lower.starts_with("http://") || lower.starts_with("https://")) {
            return Err(format!("{}: with --transport curl the url must start with http:// or https://", redact(url)));
        }
        check_plain_http(net, url)?;
        Ok(Box::new(ExecJsonRpc::new(url, net.curl_path.as_deref()).with_timeout(net.timeout)))
    } else {
        check_plain_http(net, url)?;
        Ok(Box::new(HttpJsonRpc::new(url).map_err(|e| e.to_string())?.with_timeout(net.timeout)))
    }
}

/// One chain source: the transport and a label for the report.
type Source = (Box<dyn JsonRpc>, String);

/// REVIEW-3 G3: the second `--<kind>-rpc` must be another node. Identical endpoints (same scheme, host and port after
/// trimming, lower-casing and the default ports; the path, query and credentials do not count: one provider's two API keys
/// are one node) are refused. A different port on the same host passes with a note: a second node on the same machine
/// shares the first one's network view, so what "agreed" is worth is less.
///
/// `declared_remote` (`--<kind>-rpc2-is-remote`) is information only: the operator says the second node runs on another machine and
/// appears on this host through a local port (for example an SSH tunnel). The tool cannot verify that. It replaces the text of the note for
/// a second endpoint on the same host; it relaxes nothing (identical endpoints are still refused, and the two-node rule is unchanged).
fn check_distinct_endpoints(kind: &str, urls: &[String], declared_remote: bool) -> Res<Option<String>> {
    let [first, second] = urls else {
        return Ok(None);
    };
    match (normalize_endpoint(first), normalize_endpoint(second)) {
        (Some(a), Some(b)) if a.origin == b.origin => Err(format!(
            "--{kind}-rpc: the second node must be a different endpoint (both are {})",
            redact(first)
        )),
        (None, _) | (_, None) if first.trim().eq_ignore_ascii_case(second.trim()) => Err(format!(
            "--{kind}-rpc: the second node must be a different endpoint (both are {})",
            redact(first)
        )),
        (Some(a), Some(b)) if a.host == b.host && declared_remote => Ok(Some(format!(
            "--{kind}-rpc: both endpoints are on the host {} ({} and {}); --{kind}-rpc2-is-remote declares the second node remote, which the tool cannot verify, and two nodes on one network are a weaker check than two on separate networks (G3)",
            a.host,
            redact(first),
            redact(second)
        ))),
        (Some(a), Some(b)) if a.host == b.host => Ok(Some(format!(
            "--{kind}-rpc: both nodes are on the host {} ({} and {}): a second node on the same machine shares its network view, so their agreement is a weaker check (G3)",
            a.host,
            redact(first),
            redact(second)
        ))),
        _ => Ok(None),
    }
}

/// REVIEW-3 G3: the second `--<kind>-fixture` must be another file (the same path, or the same file by another path).
fn check_distinct_fixtures(kind: &str, files: &[String]) -> Res<()> {
    let [first, second] = files else {
        return Ok(());
    };
    let same_file = match (std::fs::canonicalize(first.trim()), std::fs::canonicalize(second.trim())) {
        (Ok(a), Ok(b)) => a == b,
        _ => first.trim() == second.trim(),
    };
    if same_file {
        return Err(format!("--{kind}-fixture: the second fixture must be a different file (both are {})", first.trim()));
    }
    Ok(())
}

/// One chain's data sources from `--<kind>-fixture` XOR `--<kind>-rpc`, optionally recorded. Each flag may be given twice:
/// the second is an independent node for the F5 cross-check (never recorded; both must be of the same kind).
fn chain_source(flags: &HashMap<String, Vec<String>>, kind: &str, net: &Net) -> Res<(Source, Option<Source>, Vec<String>)> {
    let list = |k: String| flags.get(&k).cloned().unwrap_or_default();
    let fixtures = list(format!("{kind}-fixture"));
    let urls = list(format!("{kind}-rpc"));
    let record = flags.get(&format!("record-{kind}")).and_then(|v| v.first()).cloned();
    if fixtures.is_empty() == urls.is_empty() {
        return Err(format!("give exactly one of --{kind}-fixture FILE or --{kind}-rpc URL"));
    }
    if fixtures.len().max(urls.len()) > 2 {
        return Err(format!("--{kind}-fixture / --{kind}-rpc: at most two (the second is an independent node for the F5 cross-check)"));
    }
    if urls.is_empty() {
        if record.is_some() {
            return Err(format!("--record-{kind} needs --{kind}-rpc URL: a fixture is already a recording"));
        }
        let open = |f: &String| -> Res<Source> {
            let rpc = FixtureRpc::from_file(Path::new(f)).map_err(|e| e.to_string())?;
            Ok((Box::new(rpc), format!("fixture {f}")))
        };
        check_distinct_fixtures(kind, &fixtures)?;
        return Ok((open(&fixtures[0])?, fixtures.get(1).map(open).transpose()?, Vec::new()));
    }
    let mut source_notes = Vec::new();
    source_notes.extend(check_distinct_endpoints(kind, &urls, flags.contains_key(&format!("{kind}-rpc2-is-remote")))?);
    let via = if net.curl { "curl" } else { "tcp" };
    let open = |u: &String| -> Res<(Box<dyn JsonRpc>, String)> { Ok((open_url(net, u)?, redact(u))) };
    let (rpc, label) = open(&urls[0])?;
    let first: Source = match record {
        Some(path) => {
            let rec = RecordingRpc::create(rpc, path.clone(), label.clone()).map_err(|e| e.to_string())?;
            (Box::new(rec), format!("{via} {label} (recording to {path})"))
        }
        None => (rpc, format!("{via} {label}")),
    };
    let second = match urls.get(1) {
        Some(u) => {
            let (rpc, label) = open(u)?;
            Some((rpc, format!("{via} {label}")))
        }
        None => None,
    };
    Ok((first, second, source_notes))
}

struct Observed {
    noid: NoidObservation,
    eth: EthObservation,
    now: u64,
    noid_rpc: Box<dyn JsonRpc>,
    /// P1-9 (`02:M4`): Second Parano1d RPC retained for Bob's urgent `claim` failover.
    noid_rpc_second: Option<Box<dyn JsonRpc>>,
    sources: serde_json::Value,
    /// REVIEW-3 G3: what the way the nodes were given says (e.g. both on one host); `tick` adds it to its notes.
    source_notes: Vec<String>,
    /// REVIEW-3 F7: the `--eth-from-block` the command line gave (the value in use may come from the swap file instead).
    eth_from_block_flag: Option<u64>,
}

/// Chain ids of local development chains (Hardhat, Ganache): a whole-chain log scan is cheap there.
const LOCAL_ETH_CHAINS: [u64; 2] = [31_337, 1_337];

/// REVIEW-3 F7: the block `eth_getLogs` starts from, and the flag value if one was given. `--eth-from-block N` wins; else the
/// swap file's stored value; else 0, but only on a local chain or with a recorded fixture (which never sends a range). A live
/// node on any other chain is refused: 0 makes a huge scan on a public node and a provider's range cap then hides the logs.
fn resolve_eth_from_block(file: &SwapFile, flags: &HashMap<String, Vec<String>>) -> Res<(u64, Option<u64>)> {
    let given = match flags.get("eth-from-block").and_then(|v| v.first()) {
        Some(b) => Some(b.replace('_', "").parse::<u64>().map_err(|e| format!("--eth-from-block: {e}"))?),
        None => None,
    };
    if let Some(n) = given.or(file.eth_from_block) {
        return Ok((n, given));
    }
    if !flags.contains_key("eth-rpc") || LOCAL_ETH_CHAINS.contains(&file.public.params.eth.chain_id) {
        return Ok((0, None));
    }
    Err("give --eth-from-block N once (the HTLC deployment block, or any block before your swap started); it is stored in the swap file on the next tick --apply".into())
}

/// REVIEW-3 F7: keep a `--eth-from-block` the command line gave in the swap file (history entry `eth_from_block_set:N`).
fn store_eth_from_block(file: &mut SwapFile, given: Option<u64>, now: u64) {
    if let Some(n) = given {
        file.set_eth_from_block(n, now);
    }
}

/// Run both watchers for `file` (the part `tick` and `claim` share).
fn observe(file: &SwapFile, flags: &HashMap<String, Vec<String>>) -> Res<Observed> {
    observe_tracking(None, file, flags, None)
}

/// [`observe`], additionally asking the node about `closed_by` (`tick --closed-by`) when the phase tracks no txid of its own.
/// `producer_cache`: the swap file's path when this command should read the producer headers (`tick` only); `None` reads none.
fn observe_tracking(producer_cache: Option<&Path>, file: &SwapFile, flags: &HashMap<String, Vec<String>>, closed_by: Option<&str>) -> Res<Observed> {
    // REVIEW-2 F12: `--now` rewrites both `observed_at` stamps, which switches the staleness rule off.
    // That is for replaying recorded fixtures only; a live RPC must be judged by the real clock.
    if flags.contains_key("now") && (flags.contains_key("noid-rpc") || flags.contains_key("eth-rpc")) {
        return Err("--now is for recorded fixtures only: it is refused together with --noid-rpc or --eth-rpc (it would disable the staleness check on a live node)".into());
    }
    let net = net(flags)?;
    let ((mut noid_rpc, noid_src), mut noid_second, mut source_notes) = chain_source(flags, "noid", &net)?;
    let ((eth_rpc, eth_src), eth_second, eth_notes) = chain_source(flags, "eth", &net)?;
    source_notes.extend(eth_notes);
    let single_node_ok = flags.contains_key("single-node-ok");
    // REVIEW-2 F6: the txid stays tracked after inclusion, until the close is final, so a rollback is noticed.
    let tracked = match &file.phase {
        Phase::Bob(BobPhase::ClaimSubmitted { txid, .. } | BobPhase::ClaimIncluded { txid, .. }) => Some(txid.clone()),
        Phase::Alice(swap_cli::state::AlicePhase::RefundSubmitted { txid, .. }) => txid.clone(),
        Phase::Alice(swap_cli::state::AlicePhase::RefundIncluded { txid, .. }) => Some(txid.clone()),
        _ => None,
    }
    .or_else(|| closed_by.map(str::to_string));
    // The funding record of a `funding_submitted` file names the slot its output created (no instance is recorded before it is seen).
    let funding_slot = match (&file.phase, producer_cache) {
        (Phase::Alice(swap_cli::state::AlicePhase::FundingSubmitted { .. }), Some(path)) => swap_cli::wallet::persist::SendRecord::load(
            &swap_cli::wallet::persist::record_path(path, swap_cli::wallet::persist::SendKind::Fund),
            &file.public.digest(),
        )
        .ok()
        .flatten()
        .and_then(|r| r.output_slot),
        _ => None,
    };
    let (tracked_slot, allow_truncated) = swap_cli::engine::noid_tracking(file, funding_slot);
    let agreed_amount = file.public.params.amount_micronoid;
    // P1-9 (`02:M4`): Poll primary and second Parano1d nodes independently so a failing primary
    // fails over to the healthy secondary (while attaching `second_error` so spends stay fail-closed).
    let primary_noid_res = NoidWatcher::new(&noid_rpc, file.public.opening_hex.clone())
        .with_agreed_amount(agreed_amount)
        .with_tracked_slot(tracked_slot, allow_truncated)
        .observe(tracked.as_deref());
    let mut noid = match primary_noid_res {
        Ok(mut obs) => {
            let skip_second_mempool = obs.pending_calls.is_empty()
                && !obs.mempool_scan_truncated
                && !file.pending_intent.as_ref().is_some_and(|i| i.action == "refund_noid");
            if let Some((rpc2, _)) = &noid_second {
                match NoidWatcher::new(rpc2, file.public.opening_hex.clone())
                    .with_agreed_amount(agreed_amount)
                    .with_tracked_slot(tracked_slot, allow_truncated)
                    .with_skip_mempool_scan(skip_second_mempool)
                    .observe(None)
                {
                    Ok(o) => obs.second = Some(Box::new(o)),
                    Err(e) => obs.second_error = Some(format!("parano1d watcher (second node): {e}")),
                }
            }
            obs.single_node_ok = single_node_ok;
            obs.second_label = flags.get("noid-rpc").and_then(|v| v.get(1)).map(|u| redact(u));
            obs
        }
        Err(e1) => {
            let Some((rpc2, label2)) = noid_second.take() else {
                return Err(format!("parano1d watcher: {e1}"));
            };
            match NoidWatcher::new(&rpc2, file.public.opening_hex.clone())
                .with_agreed_amount(agreed_amount)
                .with_tracked_slot(tracked_slot, allow_truncated)
                .observe(tracked.as_deref())
            {
                Ok(mut obs) => {
                    obs.second = None;
                    obs.second_error = Some(format!("primary Parano1d node failed: {e1}"));
                    obs.single_node_ok = false;
                    obs.second_label = None;
                    source_notes.push(format!(
                        "primary Parano1d node failed ({e1}); failed over to second node ({label2}) in degraded single-node mode"
                    ));
                    noid_rpc = rpc2;
                    obs
                }
                Err(e2) => {
                    return Err(format!(
                        "both Parano1d nodes failed: primary=({e1}); second=({e2})"
                    ));
                }
            }
        }
    };
    // T21: the operator accepts the producer-concentration risk (never implied by a profile).
    noid.accept_producer_concentration = flags.contains_key("accept-producer-concentration");
    // D2 / F-19: the narrow acknowledgement (production only; refused at parse time above 650 or below 1).
    // A loopback node is a single `--noid-rpc` whose host is a literal loopback IP (`127.0.0.1` or `[::1]`, never `localhost`).
    if let Some(v) = flags.get("acknowledge-producer-share") {
        noid.acknowledge_producer_share = Some(swap_cli::producer_gate::parse_ack_value(v.last().map(String::as_str).unwrap_or(""))?);
    }
    noid.single_node_loopback = match flags.get("noid-rpc") {
        Some(urls) if urls.len() == 1 => swap_cli::watch::http::is_literal_loopback_http(&urls[0]),
        _ => false,
    };
    // T21: who produced the recent blocks, from Bob's own node's headers. Bob only, before his lock, and only against a live node.
    if let (Some(path), true) = (producer_cache, swap_cli::engine::producer_scan_wanted(file)) {
        let mut detected: Option<(u64, swap_cli::producer_marker::MarkerKind)> = None;
        if let Some(urls) = flags.get("noid-rpc") {
            let producer_started = std::time::Instant::now();
            let summary = read_producers_for(path, file, &net, urls, &noid);
            // T21-13: evidence that cannot come from two honest nodes (equal hashes with different producers, the second node having named
            // another producer again when asked once more; or a different hash at a sampled height below an anchor block the second node named
            // again after the sample) is remembered, also on a read-only tick: in the marker file beside the swap file and, with `--apply`, in
            // the swap file's history (`tick` writes that from the marker state below). A record that cannot be written relaxes nothing: this
            // tick refuses on the summary itself, and the history entry is written anyway.
            if let Some((height, kind)) = swap_cli::producer_marker::remembered(&summary.second) {
                detected = Some((height, kind));
                if let Err(e) = swap_cli::producer_marker::record(path, height, now_unix(), kind) {
                    let seen = match kind {
                        swap_cli::producer_marker::MarkerKind::Producer => "the two nodes named different producers for one block",
                        swap_cli::producer_marker::MarkerKind::Hash => "the two nodes held different blocks below an anchor block they agreed on",
                    };
                    let history = if flags.contains_key("apply") {
                        "This tick writes the detection into the swap file's history, so later ticks still refuse even without the marker file"
                    } else {
                        "This is a read-only tick and nothing was saved to the swap file: run `tick --apply` (it writes the detection into the swap file's history, which keeps the screen closed) or fix the folder and tick again"
                    };
                    source_notes.push(if e.created {
                        format!(
                            "WARNING (T21): the record of what was seen at height {height} ({seen}) was created but its write or sync was not confirmed ({}); it exists, and an empty or partial record reads as unreadable, which counts as a detection, so later ticks still refuse. {history}",
                            e.what
                        )
                    } else {
                        format!(
                            "WARNING (T21): the record of what was seen at height {height} ({seen}) was not created ({}); this tick refuses. {history}",
                            e.what
                        )
                    });
                }
            }
            // L-05: if header sync took significant wall-clock time (e.g. cold producer cache up to 40 s),
            // refresh Parano1d observations so `noid.observed_at` does not age out against `MAX_OBSERVATION_AGE_S`.
            if producer_started.elapsed() >= Duration::from_secs(10) {
                let fresh = NoidWatcher::new(&noid_rpc, file.public.opening_hex.clone())
                    .with_agreed_amount(agreed_amount)
                    .with_tracked_slot(tracked_slot, allow_truncated)
                    .observe(tracked.as_deref())
                    .map_err(|e| format!("parano1d watcher: {e}"))?;
                let second_label = noid.second_label.take();
                let single_ok = noid.single_node_ok;
                let accept = noid.accept_producer_concentration;
                let ack = noid.acknowledge_producer_share;
                let loopback = noid.single_node_loopback;
                noid = fresh;
                let skip_second = noid.pending_calls.is_empty()
                    && !noid.mempool_scan_truncated
                    && !file.pending_intent.as_ref().is_some_and(|i| i.action == "refund_noid");
                if let Some((rpc2, _)) = &noid_second {
                    match NoidWatcher::new(rpc2, file.public.opening_hex.clone())
                        .with_agreed_amount(agreed_amount)
                        .with_tracked_slot(tracked_slot, allow_truncated)
                        .with_skip_mempool_scan(skip_second)
                        .observe(None)
                    {
                        Ok(o) => noid.second = Some(Box::new(o)),
                        Err(e) => noid.second_error = Some(format!("parano1d watcher (second node): {e}")),
                    }
                }
                noid.second_label = second_label;
                noid.single_node_ok = single_ok;
                noid.accept_producer_concentration = accept;
                noid.acknowledge_producer_share = ack;
                noid.single_node_loopback = loopback;
            }
            noid.producers = Some(summary);
        }
        // The remembered detection of an earlier tick (or of this one), read on every tick of Bob's file in the phases the screen applies to:
        // the marker file; or the detection of this very tick when the write left no file; or else the detection the swap file's own history
        // records (the marker file was removed, or the swap file was moved).
        noid.producer_marker = swap_cli::producer_marker::state_for_tick(file, swap_cli::producer_marker::read(path), detected, now_unix());
    }
    // Bob knows his lock id as soon as he chose T_reveal; Alice discovers Bob's
    // lock by the agreed parties and her hashlock until she has recorded it.
    let lock_id = expected_lock_id(file).unwrap_or([0u8; 32]);
    let pending: Vec<[u8; 32]> = flags
        .get("pending-tx")
        .map(|v| v.iter().map(|h| parse_hex32(h)).collect::<Result<_, _>>())
        .transpose()
        .map_err(|e| e.to_string())?
        .unwrap_or_default();
    let (from_block, from_block_flag) = resolve_eth_from_block(file, flags)?;
    let p = &file.public.params.eth;
    // REVIEW-3 F3: the nonces of the address this role signs with (Bob: lock and refund; Alice: the reveal), for `intent --cancel`.
    let signer = if file.role == Role::Bob { p.bob_sender } else { p.alice_receiver };
    // REVIEW-6 R6-3: a claim of Alice's that was mined and may have reverted (`live.js claim` prints its hash); both nodes check it.
    let reveal_tx: Option<[u8; 32]> = match flags.get("reveal-tx") {
        None => None,
        Some(v) if v.len() == 1 => Some(parse_hex32(&v[0]).map_err(|e| format!("--reveal-tx: {e}"))?),
        Some(_) => return Err("--reveal-tx takes exactly one transaction hash".into()),
    };
    // REVIEW-6 R6-1: the all-`Locked`-logs scan of the poseidon kind is asked only while Bob can still decide to lock (before his lock is
    // seen, and for the re-send of a dropped one). After that nothing he does depends on it, so it is not asked and cannot fail a poll.
    let word_scan = swap_cli::engine::word_scan_wanted(file);
    // P1-9 (`02:M4`): Poll primary and second Ethereum nodes independently so a failing primary
    // never blinds Bob to Alice's revealed secret on the secondary node (while `second_error` keeps
    // `LockEth`/`RevealEth`/`EthRefundFinal` strictly fail-closed!).
    let observe_eth = |rpc: &dyn JsonRpc| {
        EthWatcher::new(rpc, p.contract, lock_id)
            .with_lock_kind(p.lock_kind)
            .with_token(p.token)
            .with_discovery(LockDiscovery { sender: p.bob_sender, receiver: p.alice_receiver, hashlock: file.public.hashlock, token: p.token })
            .with_from_block(from_block)
            .with_pending_txs(pending.clone())
            .with_word_scan(word_scan)
            .with_reveal_tx(reveal_tx)
            .with_signer(signer)
            .observe()
    };
    let mut eth = match observe_eth(&*eth_rpc) {
        Ok(mut obs) => {
            if let Some((rpc2, _)) = &eth_second {
                match observe_eth(&**rpc2) {
                    Ok(o) => obs.second = Some(Box::new(o)),
                    Err(e) => obs.second_error = Some(format!("eth watcher (second node): {e}")),
                }
            }
            obs.single_node_ok = single_node_ok;
            obs.second_label = flags.get("eth-rpc").and_then(|v| v.get(1)).map(|u| redact(u));
            obs
        }
        Err(e1) => {
            let Some((rpc2, label2)) = &eth_second else {
                return Err(format!("eth watcher: {e1}"));
            };
            match observe_eth(&**rpc2) {
                Ok(mut obs) => {
                    obs.second = None;
                    obs.second_error = Some(format!("primary Ethereum node failed: {e1}"));
                    obs.single_node_ok = false;
                    obs.second_label = None;
                    source_notes.push(format!(
                        "primary Ethereum node failed ({e1}); failed over to second node ({label2}) in degraded single-node mode"
                    ));
                    obs
                }
                Err(e2) => {
                    return Err(format!(
                        "both Ethereum nodes failed: primary=({e1}); second=({e2})"
                    ));
                }
            }
        }
    };
    // `--now T` pins the clock for a replay of recorded fixtures: the recordings are then
    // taken to have been observed at T, or the engine would (rightly) call them stale.
    let now = match flags.get("now").and_then(|v| v.first()) {
        Some(t) => {
            let t = t.parse::<u64>().map_err(|e| e.to_string())?;
            noid.observed_at = Some(t);
            eth.observed_at = Some(t);
            if let Some(s) = noid.second.as_mut() {
                s.observed_at = Some(t);
            }
            if let Some(s) = eth.second.as_mut() {
                s.observed_at = Some(t);
            }
            t
        }
        None => now_unix(),
    };
    let (noid_rpc_second, noid_second_label) = match noid_second {
        Some((rpc2, label2)) => (Some(rpc2), Some(label2)),
        None => (None, None),
    };
    let mut sources = sources(noid_src, noid_second_label, eth_src, eth_second.map(|s| s.1));
    sources["eth_from_block"] = serde_json::json!(from_block);
    Ok(Observed {
        noid,
        eth,
        now,
        noid_rpc,
        noid_rpc_second,
        sources,
        source_notes,
        eth_from_block_flag: from_block_flag,
    })
}

/// T21: read the producer summary for Bob's file from his own node(s). Uses its own transports (never the recording ones, so no header or
/// miner address ends up in a recorded fixture) with a timeout no longer than the per-tick budget. The cache is `<swap file>.producers`.
/// Any failure is in the summary; this never fails the tick.
fn read_producers_for(path: &Path, file: &SwapFile, net: &Net, urls: &[String], noid: &NoidObservation) -> swap_cli::watch::producers::ProducerSummary {
    use swap_cli::watch::producers::{cache_path_for, read_producers, ProducerSummary, ReaderConfig, DEFAULT_BUDGET, PER_CALL_TIMEOUT};
    let g = file.public.params.profile.gates();
    let (long, short) = (g.producer_window_long, g.producer_window_short);
    let reader_net = Net { curl: net.curl, curl_path: net.curl_path.clone(), timeout: net.timeout.min(DEFAULT_BUDGET).min(PER_CALL_TIMEOUT), allow_plain_http: net.allow_plain_http };
    let first = match open_url(&reader_net, &urls[0]) {
        Ok(r) => r,
        Err(e) => return ProducerSummary::failed(noid.tip, long, short, now_unix(), format!("cannot open the node for the headers: {e}")),
    };
    let second = match urls.get(1) {
        Some(u) => match open_url(&reader_net, u) {
            Ok(r) => Some(r),
            Err(e) => return ProducerSummary::failed(noid.tip, long, short, now_unix(), format!("cannot open the second node for the headers: {e}")),
        },
        None => None,
    };
    let mut cfg = ReaderConfig::new(long, short);
    cfg.source = Some(redact(&urls[0]));
    // A second node whose whole poll failed (`second_error`) is left to the F5 rule, which holds the lock with its own reason; its headers are not asked for.
    let second_tip = noid.second.as_ref().map(|s| s.tip);
    let second = if noid.second_error.is_some() { None } else { second };
    read_producers(first.as_ref(), second.as_ref().map(|r| (r.as_ref(), second_tip)), &cache_path_for(path), noid.tip, &cfg)
}

/// The `sources` block of a report; a second node is listed only when there is one.
fn sources(noid: String, noid_second: Option<String>, eth: String, eth_second: Option<String>) -> serde_json::Value {
    let mut v = serde_json::json!({"noid": noid, "eth": eth});
    if let Some(s) = noid_second {
        v["noid_second"] = serde_json::json!(s);
    }
    if let Some(s) = eth_second {
        v["eth_second"] = serde_json::json!(s);
    }
    v
}

fn print_json(v: &serde_json::Value) -> Res<()> {
    println!("{}", serde_json::to_string_pretty(v).map_err(|e| e.to_string())?);
    Ok(())
}

/// How long a command waits for another `swap-cli` command that holds the swap file (REVIEW-2 F8).
const LOCK_WAIT: Duration = Duration::from_secs(10);

fn lock_swap_file(path: &Path) -> Res<SwapLock> {
    SwapLock::acquire(path, LOCK_WAIT).map_err(|e| e.to_string())
}

fn intent_json(status: &IntentStatus) -> serde_json::Value {
    let (name, intent) = match status {
        IntentStatus::None => ("none", None),
        IntentStatus::Recorded(i) => ("recorded", Some(i)),
        IntentStatus::Held(i) => ("held", Some(i)),
        IntentStatus::Resolved(i) => ("resolved", Some(i)),
    };
    serde_json::json!({"status": name, "intent": intent})
}

/// The action as printed. A spending action of the intent ledger ([`INTENT_KINDS`]) that no intent backs
/// (`backed == false`: a read-only command, or a tick that recorded none) prints its kind only (REVIEW-3 F3).
fn printable_action(action: &Action, backed: bool, observe_only: bool) -> Res<serde_json::Value> {
    if !backed && INTENT_KINDS.contains(&action.kind()) {
        return Ok(serde_json::json!({
            "kind": action.kind(),
            "parameters": "withheld",
            "note": if observe_only {
                "an observe-only tick records no intent; run a full tick --apply to record this intent and print its parameters"
            } else {
                "a read-only tick records nothing; run tick --apply to record this intent and print its parameters"
            },
        }));
    }
    serde_json::to_value(action).map_err(|e| e.to_string())
}

fn tick(path: &str, flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let path = PathBuf::from(path);
    let apply = flags.contains_key("apply");
    let observe_only = flags.contains_key("observe-only");
    if observe_only && !apply {
        return Err("--observe-only is a mode of --apply (it writes the facts of the observation and no intent): give --apply with it".into());
    }
    if observe_only && flags.contains_key("closed-by") {
        return Err("--observe-only cannot be combined with --closed-by: a close made outside the tool is recorded by a full `tick --apply --closed-by`".into());
    }
    // Only a command that saves needs the lock (REVIEW-2 F8); a read-only tick never writes.
    let _lock = if apply { Some(lock_swap_file(&path)?) } else { None };
    let file = SwapFile::load(&path).map_err(|e| e.to_string())?;
    // Before any node is asked and anything is written beside the file: a held intent needs the full `--apply`.
    if observe_only {
        if let Some(why) = observe_only_refusal(&file) {
            return Err(why);
        }
    }
    // M2.5d: `--closed-by TXID` records a close made outside this tool. The phase is checked first (no node needed).
    let closed_by = match flags.get("closed-by") {
        None => None,
        Some(v) => {
            let txid = normalize_txid(v.first().map(String::as_str).unwrap_or(""))?;
            check_external_close_phase(&file, &txid)?;
            Some(txid)
        }
    };
    let obs = observe_tracking(Some(&path), &file, flags, closed_by.as_deref())?;
    let (noid, eth, now) = (&obs.noid, &obs.eth, obs.now);
    // The whole `tick --apply` path is `tick_apply`: events, then the intent ledger (REVIEW-2 F3).
    // The file is saved BEFORE anything is printed, so a spending action the operator sees is
    // already on record.
    let mut work = file.clone();
    if apply {
        store_eth_from_block(&mut work, obs.eth_from_block_flag, now);
    }
    // T21-11: a reveal sidecar of this lock beside the file counts like a claim seen in the pool; read first, so this decision uses it.
    let mut sidecar_notes = swap_cli::reveal_sidecar::note_sidecar(&mut work, &path, now);
    // T21-13: a detection (a producer-differs marker beside Bob's file, readable or not, or one made on this tick) is recorded once in the
    // history (saved with `--apply`, in memory otherwise); once recorded it keeps the screen closed without the marker file.
    swap_cli::producer_marker::note_marker(&mut work, &noid.producer_marker, now);
    let mut closed_event = None;
    if let Some(txid) = &closed_by {
        // Every refusal returns here, before anything is saved.
        let event = external_close_event(&file, noid, txid)?;
        work.apply(&event, now).map_err(|e| e.to_string())?;
        closed_event = Some(event);
    }
    // Observe-only: the same events and facts as `--apply`, saved; no intent, no recorded abort (`tick_observe`).
    let outcome = if observe_only { tick_observe(&mut work, noid, eth, now)? } else { tick_apply(&mut work, noid, eth, now, apply).map_err(|e| e.to_string())? };
    // L-LOW-6: if this tick just advanced Alice into a phase that knows the lock id (e.g. FundingFinal -> LockSeen/LockFinal),
    // re-check the reveal sidecar post-apply so `REVEAL_SIDECAR_SEEN` is recorded on this very tick.
    if swap_cli::engine::alice_lock_id(&file).is_none() && swap_cli::engine::alice_lock_id(&work).is_some() {
        let post_notes = swap_cli::reveal_sidecar::note_sidecar(&mut work, &path, now);
        if !post_notes.is_empty() {
            sidecar_notes = post_notes;
        }
    }
    if apply {
        work.save(&path).map_err(|e| e.to_string())?;
    }
    let mut decision = outcome.decision;
    decision.notes.extend(obs.source_notes.iter().cloned());
    decision.notes.extend(sidecar_notes);
    let closed_height = match &closed_event {
        Some(
            swap_cli::state::Event::NoidClosedExternally { height, .. }
            | swap_cli::state::Event::NoidClosedAfterDeadline { height, .. }
            | swap_cli::state::Event::NoidClosedBeforeDeadline { height, .. },
        ) => Some(*height),
        _ => None,
    };
    let closed_before_d = matches!(&closed_event, Some(swap_cli::state::Event::NoidClosedBeforeDeadline { .. }));
    // CHAOS F-11: on Bob's file a close at or after D is the recovery branch (it paid Alice): his claim is lost, and that is what is recorded.
    let closed_after_d = matches!(&closed_event, Some(swap_cli::state::Event::NoidClosedAfterDeadline { .. }));
    let closed_json = closed_height.map(|height| {
        let (to, branch) = if closed_after_d {
            ("Alice (recovery close): Bob's NOID claim is lost", "recovery")
        } else if closed_before_d {
            ("Bob (claim): Alice's NOID is gone, her refund can no longer happen", "claim")
        } else if file.role == Role::Alice {
            ("Alice (refund)", "recovery")
        } else {
            ("Bob (claim)", "claim")
        };
        serde_json::json!({
            "txid": closed_by,
            "height": height,
            "deadline": file.public.params.deadline_height,
            "branch": branch,
            "payout_to": to,
            "payout_read_from_chain": false,
            "recorded": apply,
            "phase_before": file.phase.name(),
        })
    });
    if let Some(e) = closed_event.clone() {
        decision.events.insert(0, e);
        decision.notes.insert(0, format!(
            "{} the close {} (confirmed at height {}, the instance is gone) as {}. getTx exposes only the txid, height, block hash and position, never the outputs, so the payout is not read: it follows from the branch rule (h < D pays Bob, h >= D pays Alice). The tool cannot prove that this txid is the call that closed THIS instance; check it against your wallet's receipt.",
            if apply { "RECORDED" } else { "WOULD RECORD (add --apply to write it)" },
            closed_by.as_deref().unwrap_or(""),
            closed_height.unwrap_or(0),
            if closed_after_d {
                "a close at or after D, the recovery branch (it paid Alice, so it is no claim of Bob's: his NOID claim can no longer happen)"
            } else if closed_before_d {
                "a close before D, the claim branch (it paid Bob, so it is no recovery of Alice's: her NOID refund can no longer happen)"
            } else if file.role == Role::Alice {
                "Alice's recovery close"
            } else {
                "Bob's claim"
            },
        ));
    }
    // REVIEW-3 F3: a read-only tick records nothing, so it must not hand out the parameters of a spend. An operator who
    // acts on them and then acts again on the next tick's fresh ones sends twice (a double lock). A held intent never
    // reaches here as a spend (the ledger turned it into `wait`); `claim_noid` is not a ledger kind (`swap-cli claim`).
    let recorded = (apply && !observe_only) || !matches!(outcome.intent, IntentStatus::None | IntentStatus::Resolved(_));
    let action_json = printable_action(&decision.action, recorded, observe_only)?;
    if observe_only {
        decision.notes.push("observe-only: the facts above were written to the swap file; no intent was recorded and no spend parameters are printed; a full `tick --apply` decides and records the action".to_string());
    }
    let mut swap_terms_eth = serde_json::json!({
        "chain_id": file.public.params.eth.chain_id,
        "contract": format!("0x{}", hex::encode(file.public.params.eth.contract)),
        "code_hash": file.public.params.eth.code_hash.map(|h| format!("0x{}", hex::encode(h))),
        "lock_kind": file.public.params.eth.lock_kind,
        "bob_sender": format!("0x{}", hex::encode(file.public.params.eth.bob_sender)),
    });
    if !file.public.params.eth.asset.is_eth() {
        swap_terms_eth["asset"] = serde_json::json!(file.public.params.eth.asset.as_str());
        if let Some(tok) = file.public.params.eth.token {
            swap_terms_eth["token"] = serde_json::json!(format!("0x{}", hex::encode(tok)));
        }
    }
    let i5_load = file.public.check_i5_load_warning();
    let mut notes = decision.notes;
    if let Ok(Some(ref warning)) = i5_load {
        notes.push(warning.clone());
    }
    let i5_json = swap_cli::params::i5_load_status_json(&i5_load);
    let v = serde_json::json!({
        "now": now,
        "sources": obs.sources,
        "noid": noid,
        "eth": eth,
        "events": decision.events,
        "closed_by": closed_json,
        "action": action_json,
        "notes": notes,
        "i5": i5_json,
        // The screen as data (Bob, before his lock): never an address. `null` when the screen is not asked in this phase.
        "producer_screen": if swap_cli::engine::producer_scan_wanted(&file) {
            serde_json::to_value(swap_cli::producer_gate::report(file.public.params.profile.gates(), noid, now)).unwrap_or(serde_json::Value::Null)
        } else {
            serde_json::Value::Null
        },
        "intent": intent_json(&outcome.intent),
        // The terms of the swap that the lock is bound to, as THIS tick read them from the file (copies, nothing computed or decided): scripts/live/lock.sh
        // hashes them with the intent's parameters into the approval it hands to `live.js lock`, which recomputes the hash from what it is about to send
        // (the 2026-11-10 batch). Read-only: no decision reads this field. The amount and the receiver are NOT here: a read-only tick withholds a spend's
        // parameters (REVIEW-3 F3), and the held intent block already carries them where the tick may show them.
        "swap_terms": {
            "eth": swap_terms_eth,
            "hashlock": format!("0x{}", hex::encode(file.public.hashlock)),
        },
        "events_applied_to_file": apply,
        "observe_only": observe_only,
        "action_executed": false,
        "phase_after": if apply { work.phase.name() } else { file.phase.name() },
        "reveal_maybe_pending": work.history.iter().any(|h| h.event == swap_cli::engine::REVEAL_MAYBE_PENDING),
        "reveal_cutoff_passed": decision.reveal_cutoff_passed,
    });
    print_json(&v)
}

/// `intent FILE [--show | --cancel]` (REVIEW-2 F3): the spending action `tick --apply` froze, if any.
/// `--cancel` drops an intent that was never sent; it needs the same chain flags as `tick` because it
/// refuses when the chain already shows the effect.
fn intent(path: &str, flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let path = PathBuf::from(path);
    if flags.contains_key("cancel") && flags.contains_key("show") {
        return Err("give --show or --cancel, not both".into());
    }
    if !flags.contains_key("cancel") {
        let file = SwapFile::load(&path).map_err(|e| e.to_string())?;
        let log: Vec<_> = file.history.iter().filter(|h| h.event.starts_with("intent_")).collect();
        return print_json(&serde_json::json!({"pending_intent": file.pending_intent, "cancelled_intents": file.cancelled_intents, "intent_history": log}));
    }
    let _lock = lock_swap_file(&path)?;
    let mut file = SwapFile::load(&path).map_err(|e| e.to_string())?;
    let obs = observe(&file, flags)?;
    let cancelled = cancel_intent_checked(&mut file, &obs.noid, &obs.eth, obs.now, flags.contains_key("i-checked-the-wallet"))?;
    file.save(&path).map_err(|e| e.to_string())?;
    print_json(&serde_json::json!({"cancelled": cancelled, "pending_intent": file.pending_intent, "sources": obs.sources}))
}

/// P1-9 (`02:M4`): Pick primary vs secondary Parano1d RPC for Bob's urgent EVM claim.
/// Promotes `second` ahead of `primary` whenever `primary` claims `next_call_height >= D`,
/// hides Bob's funded instance, or lacks `epoch_anchor` while `second` is healthy.
fn select_bob_claim_rpcs(
    file: &SwapFile,
    noid: &NoidObservation,
    primary: Box<dyn JsonRpc>,
    second: Option<Box<dyn JsonRpc>>,
) -> (Box<dyn JsonRpc>, Option<Box<dyn JsonRpc>>) {
    let Some(rpc2) = second else {
        return (primary, None);
    };
    let Some(sec_obs) = noid.second.as_deref() else {
        return (primary, Some(rpc2));
    };
    let d = file.public.params.deadline_height;
    let primary_ahead = noid.next_call_height >= d && sec_obs.next_call_height < d;
    let recorded_inst = match &file.phase {
        Phase::Bob(p) => p.instance(),
        _ => None,
    };
    let primary_missing_instance = match recorded_inst {
        Some(i) => noid.find_instance(i).is_none() && sec_obs.find_instance(i).is_some(),
        None => noid.all_instances().is_empty() && !sec_obs.all_instances().is_empty(),
    };
    let primary_missing_anchor = noid.epoch_anchor.is_none() && sec_obs.epoch_anchor.is_some();
    if primary_ahead || primary_missing_instance || primary_missing_anchor {
        eprintln!(
            "warning: primary Parano1d node is unsuitable for Bob's claim (ahead={primary_ahead}, missing_instance={primary_missing_instance}, missing_anchor={primary_missing_anchor}); failing over proof RPC to second node (P1-9)"
        );
        (rpc2, Some(primary))
    } else {
        (primary, Some(rpc2))
    }
}

/// Bob's NOID claim (client R). Dry run unless `--submit`.
fn claim(path: &str, flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let path = PathBuf::from(path);
    // A submitting claim loads, proves for minutes, then saves: no other command may save in between (F8).
    let _lock = if flags.contains_key("submit") { Some(lock_swap_file(&path)?) } else { None };
    let mut file = SwapFile::load(&path).map_err(|e| e.to_string())?;
    if file.role != Role::Bob {
        return Err("claim is for Bob only: Alice never claims NOID (she reveals on Ethereum and refunds with the stock wallet)".into());
    }
    let submit = flags.contains_key("submit");
    if submit && !flags.contains_key("noid-rpc") {
        return Err("--submit needs --noid-rpc URL: a fixture cannot receive a transaction".into());
    }
    let obs = observe(&file, flags)?;
    let decision = decide(&file, &obs.noid, &obs.eth, obs.now);
    if !matches!(decision.action, Action::ClaimNoid { .. }) {
        return print_json(&serde_json::json!({
            "claim": "not attempted: the engine's action is not claim_noid",
            "sources": obs.sources,
            // Nothing is recorded here: a ledger spend's parameters stay withheld (REVIEW-3 F3).
            "action": printable_action(&decision.action, false, false)?,
            "events": decision.events,
            "notes": decision.notes,
            "submitted": false,
        }));
    }
    // P1-9 (`02:M4`): Select the healthiest Parano1d RPC for Bob's urgent claim, failing over to
    // the second node if primary is ahead (`next_call_height >= D`), hides the funded instance,
    // or lacks a valid `epoch_anchor`, while always wiring the other node as fallback!
    let (claim_rpc, claim_fallback_rpc) = select_bob_claim_rpcs(
        &file,
        &obs.noid,
        obs.noid_rpc,
        obs.noid_rpc_second,
    );
    if !submit {
        // Dry run: pretend the tick's facts were recorded, then build, prove and self-verify. Nothing is sent or saved.
        let mut sim = file.clone();
        for e in &decision.events {
            sim.apply(e, obs.now).map_err(|e| e.to_string())?;
        }
        let mut executor = RawClaimExecutor::new(claim_rpc, Vec::new());
        if let Some(fb) = claim_fallback_rpc {
            executor = executor.with_fallback_rpc(fb);
        }
        let plan = executor.plan(&sim, &decision.action).map_err(|e| e.to_string())?;
        if let Some(out) = flags.get("intent-out").and_then(|v| v.first()) {
            write_new(Path::new(out), plan.intent_hex().as_bytes())?;
        }
        return print_json(&serde_json::json!({
            "mode": "dry_run",
            "submitted": false,
            "sources": obs.sources,
            "action": decision.action,
            "plan": {
                "txid": plan.txid_hex(),
                "call_height": plan.call_height,
                "height_class": format!("{:?}", plan.height_class),
                "authorization_version": format!("{:?}", plan.version),
                "fee_micronoid": plan.fee_micronoid,
                "amount_out_micronoid": plan.amount_out,
                "recipient": plan.recipient.to_bech32(),
                "intent_bytes": plan.intent_bytes.len(),
                "self_verified": true,
            },
            "notes": decision.notes,
            "next": "re-run with --submit to send this claim",
        }));
    }
    // Live: every configured Parano1d URL (all `--noid-rpc` URLs plus `--submit-rpc`, deduplicated)
    // receives Bob's urgent claim intent (`P1-9`).
    let net = net(flags)?;
    let mut urls: Vec<String> = Vec::new();
    for u in flags["noid-rpc"].iter().chain(flags.get("submit-rpc").into_iter().flatten()) {
        if !urls.iter().any(|existing| existing == u) {
            urls.push(u.clone());
        }
    }
    let mut nodes: Vec<(String, Box<dyn IntentSubmitter>)> = Vec::new();
    for u in &urls {
        match open_url(&net, u) {
            Ok(rpc) => nodes.push((redact(u), Box::new(RpcSubmitter(rpc)))),
            Err(e) => eprintln!("warning: could not open Parano1d submit RPC {}: {e}", redact(u)),
        }
    }
    if nodes.is_empty() {
        return Err("no reachable Parano1d RPC URLs available to submit claim".into());
    }
    // REVIEW-3 F7: the log-scan start the claim used is kept for the next command.
    if file.eth_from_block != obs.eth_from_block_flag.or(file.eth_from_block) {
        store_eth_from_block(&mut file, obs.eth_from_block_flag, obs.now);
        file.save(&path).map_err(|e| e.to_string())?;
    }
    eprintln!("SUBMITTING Bob's claim to {} node(s): {}", nodes.len(), nodes.iter().map(|(n, _)| n.as_str()).collect::<Vec<_>>().join(", "));
    let mut executor = RawClaimExecutor::new(claim_rpc, nodes);
    if let Some(fb) = claim_fallback_rpc {
        executor = executor.with_fallback_rpc(fb);
    }
    let mut runner = Runner { file, path, executor };
    let report = runner.tick(&obs.noid, &obs.eth, obs.now).map_err(|e| e.to_string())?;
    let plan = runner.executor.last_plan.as_ref().map(|p| {
        serde_json::json!({"txid": p.txid_hex(), "call_height": p.call_height, "fee_micronoid": p.fee_micronoid, "amount_out_micronoid": p.amount_out, "recipient": p.recipient.to_bech32(), "intent_bytes": p.intent_bytes.len()})
    });
    let accepted = runner.executor.last_report.as_ref().map(|r| serde_json::json!({"accepted": r.accepted, "rejected": r.rejected}));
    let v = serde_json::json!({
        "mode": "submit",
        "sources": obs.sources,
        "events": report.events,
        "action": report.action,
        "attempt": report.attempt,
        "outcome": report.outcome,
        "exec_error": report.exec_error,
        "phase": report.phase,
        "notes": report.notes,
        "plan": plan,
        "nodes": accepted,
        "submitted": report.outcome.is_some(),
    });
    print_json(&v)?;
    match report.exec_error {
        Some(e) => Err(format!("claim not submitted: {e}")),
        None => Ok(()),
    }
}

/// Write `bytes` to a NEW file (mode 0600 on Unix, atomic/exclusive); an existing file is accepted
/// only if it already holds exactly these bytes (`LOW-8`).
fn write_new(path: &Path, bytes: &[u8]) -> Res<()> {
    use std::io::Write as _;
    let check_existing = || -> Res<()> {
        match std::fs::read(path) {
            Ok(existing) if existing == bytes => Ok(()),
            Ok(_) => Err(format!(
                "{} already exists with different content; never overwritten",
                path.display()
            )),
            Err(e) => Err(format!("{}: {e}", path.display())),
        }
    };
    let open_new = |p: &Path| -> std::io::Result<std::fs::File> {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            opts.mode(0o600);
        }
        opts.open(p)
    };
    match std::fs::read(path) {
        Ok(existing) if existing == bytes => return Ok(()),
        Ok(_) => {
            return Err(format!(
                "{} already exists with different content; never overwritten",
                path.display()
            ))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("{}: {e}", path.display())),
    }
    let mut rnd = [0u8; 4];
    if getrandom::getrandom(&mut rnd).is_ok() {
        let mut tmp_os = path.as_os_str().to_os_string();
        tmp_os.push(format!(".{}.{}.tmp", std::process::id(), hex::encode(rnd)));
        let tmp_path = PathBuf::from(tmp_os);
        let written = (|| -> std::io::Result<()> {
            let mut f = open_new(&tmp_path)?;
            f.write_all(bytes)?;
            f.sync_all()
        })();
        if let Err(e) = written {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!("{}: {e}", path.display()));
        }
        let linked = std::fs::hard_link(&tmp_path, path);
        let _ = std::fs::remove_file(&tmp_path);
        match linked {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return check_existing(),
            Err(_) => {}
        }
    }
    match open_new(path) {
        Ok(mut f) => {
            if let Err(e) = f.write_all(bytes).and_then(|()| f.sync_all()) {
                drop(f);
                let _ = std::fs::remove_file(path);
                return Err(format!("{}: {e}", path.display()));
            }
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => check_existing(),
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

fn alice_params(path: &str, flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let file = SwapFile::load(Path::new(path)).map_err(|e| e.to_string())?;
    let c = contract_params(&file.public).map_err(|e| e.to_string())?;
    let json_text = |v: &serde_json::Value| -> Res<Vec<u8>> {
        let mut t = serde_json::to_vec_pretty(v).map_err(|e| e.to_string())?;
        t.push(b'\n');
        Ok(t)
    };
    let get = |k: &str| flags.get(k).and_then(|v| v.first()).cloned();
    if let Some(p) = get("params-out") {
        write_new(Path::new(&p), &json_text(&c.pruv_params)?)?;
        eprintln!("pruv params written: {p}");
    }
    if let Some(p) = get("definition-out") {
        write_new(Path::new(&p), &json_text(&c.definition)?)?;
        eprintln!("contract definition written: {p}");
    }
    if let Some(p) = get("check-object") {
        let text = std::fs::read_to_string(&p).map_err(|e| format!("{p}: {e}"))?;
        let object: serde_json::Value = serde_json::from_str(&text).map_err(|e| format!("{p}: {e}"))?;
        let addr = check_object_file(&file.public, &object)?;
        eprintln!("object file OK: its opening is byte-for-byte the swap file's; fund exactly this address: {addr}");
    }
    eprintln!("{}", CheckedBundle::new(&file.public)?.line());
    eprintln!(
        "Before funding: the stock wallet's ACTIVE address at refund time must be {} (a different active address cannot do the recovery close).",
        c.recovery_authority
    );
    eprintln!(
        "Fund {} NOID (not before Bob has verified the bundle and the equivalence proof); Bob must lock on Ethereum by Parano1d height {}; deadline D = {}.",
        c.fund_amount_noid, c.lock_by_height, c.deadline_height
    );
    let def = get("definition-out").unwrap_or_else(|| "swap.def.json".into());
    let mut v = serde_json::to_value(&c).map_err(|e| e.to_string())?;
    v["role_of_file"] = serde_json::json!(file.role.to_string());
    v["commands"] = alice_commands(&c, path, &def, "swap.object.json");
    print_json(&v)
}

fn flag<'a>(flags: &'a HashMap<String, Vec<String>>, key: &str) -> Res<&'a str> {
    flags.get(key).and_then(|v| v.first()).map(String::as_str).ok_or_else(|| format!("missing --{key}\n{USAGE}"))
}

/// T9 / G5: record the hashlock of a new swap file so that no second file on this machine is made for it.
///
/// With `--registry FILE` that file alone is used (as before). Without it TWO files are used and a hit in either refuses: the
/// per-machine registry (`$NOID_SWAP_HOME/hashlocks.txt`, else `$HOME/.noid-swap/hashlocks.txt`; directory mode 700 and file mode 600 on
/// Unix; one line per swap file: the hashlock and the role, never a secret) and the run folder's `hashlocks.txt`
/// next to `--out`. Both are checked before either is written, so a refusal leaves both as they were. With no home the run folder's file is
/// used alone and a warning says so. A per-machine file that cannot be read or written refuses (fail closed); `--registry FILE` is the way
/// around. The registry is written BEFORE the swap file is saved (fail closed: no swap file without a registry line). There is no retry
/// allowance: any hit in either file refuses, even for the same output path, so a run that died after registering and before saving is
/// handled by the operator (`--registry FILE`, or removing the line).
/// The per-machine registry is only ever named on stderr as `$NOID_SWAP_HOME/hashlocks.txt` or `~/.noid-swap/hashlocks.txt`, never by its
/// expanded path (the user name would end up in log files).
fn register_hashlock(flags: &HashMap<String, Vec<String>>, out: &Path, hashlock: &[u8; 32], role: &str) -> Res<()> {
    if let Some(explicit) = flags.get("registry").and_then(|v| v.first()) {
        return HashlockRegistry::new(PathBuf::from(explicit)).register(hashlock).map_err(|e| e.to_string());
    }
    let folder = HashlockRegistry::new(out.parent().unwrap_or(Path::new(".")).join("hashlocks.txt"));
    let machine = swap_cli::swapfile::machine_registry_path().map(|p| HashlockRegistry::for_machine(p, role));
    if machine.is_none() {
        eprintln!(
            "warning: no home directory (HOME is unset), so the per-machine hashlock registry is not used; only {} guards against a second swap file on this hashlock (set HOME or NOID_SWAP_HOME, or pass --registry FILE)",
            folder.path().display()
        );
    }
    let shown = swap_cli::swapfile::machine_registry_display();
    let mut regs: Vec<&HashlockRegistry> = Vec::new();
    if let Some(m) = &machine {
        regs.push(m);
    }
    regs.push(&folder);
    // M-10: hold canonical-path-ordered SwapLocks across both registries while checking `contains()` and appending.
    if let Err((idx, err)) = HashlockRegistry::register_all(&regs, hashlock) {
        let reg = regs[idx];
        let name = if reg.is_machine() { shown.to_string() } else { reg.path().display().to_string() };
        return Err(match err {
            swap_cli::swapfile::SwapFileError::HashlockReused => format!(
                "hashlock already used by another swap (T9): it is in {name}; if an earlier run died before saving its swap file, pass --registry FILE or remove that line yourself"
            ),
            e => {
                let mut detail = e.to_string();
                if reg.is_machine() {
                    let raw = reg.path().to_string_lossy();
                    detail = detail.replace(raw.as_ref(), shown);
                }
                format!("the hashlock registry {name} cannot be accessed ({detail}); fix it or pass --registry FILE")
            }
        });
    }
    if machine.is_some() {
        eprintln!("hashlock registry: recorded in {shown} (per machine) and {} (this run folder)", folder.path().display());
    }
    Ok(())
}

fn flag_u64(flags: &HashMap<String, Vec<String>>, key: &str) -> Res<u64> {
    flag(flags, key)?.replace('_', "").parse::<u64>().map_err(|e| format!("--{key}: {e}"))
}

const CHAIN_ID_WHY: &str = "the Ethereum chain id this swap runs on (e.g. 11155111 for Sepolia); a spend is refused on any other chain";

/// A flag that must be given, with the reason in the error (no default, no escape flag).
fn required<'a>(flags: &'a HashMap<String, Vec<String>>, key: &str, why: &str) -> Res<&'a str> {
    flags.get(key).and_then(|v| v.first()).map(String::as_str).ok_or_else(|| format!("missing --{key}: {why}"))
}

fn required_u64(flags: &HashMap<String, Vec<String>>, key: &str, why: &str) -> Res<u64> {
    required(flags, key, why)?.replace('_', "").parse::<u64>().map_err(|e| format!("--{key}: {e}"))
}

/// REVIEW-3 F1: `--eth-code-hash` is optional. Omitted -> the code hash compiled into this build
/// for `(profile, kind, asset)`; given -> it must equal that constant, else refused (no override, no escape flag).
fn eth_code_hash_flag(flags: &HashMap<String, Vec<String>>, profile: ProfileName, kind: LockKind, asset: EthAsset) -> Res<[u8; 32]> {
    let pin = swap_cli::params::code_hash_for_profile_asset(profile, kind, asset)?;
    let Some(text) = flags.get("eth-code-hash").and_then(|v| v.first()) else {
        return Ok(pin);
    };
    let given = parse_hex32(text).map_err(|e| format!("--eth-code-hash: {e}"))?;
    if given != pin {
        return Err(format!(
            "--eth-code-hash: {}",
            swap_cli::swapfile::other_contract_message_for_profile(profile, kind, asset, "the given value", &given)
        ));
    }
    Ok(given)
}

/// `--eth-lock-kind sha256|poseidon`; `sha256` (`HTLC.sol`) when absent.
fn parse_lock_kind(flags: &HashMap<String, Vec<String>>) -> Res<LockKind> {
    match flags.get("eth-lock-kind").and_then(|v| v.first()) {
        None => Ok(LockKind::Sha256),
        Some(v) => v.parse::<LockKind>().map_err(|e| format!("--eth-lock-kind: {e}")),
    }
}

/// `--eth-asset eth|pol|bnb|usdt|usdc`; defaults to the profile's native asset (`eth`, `pol`, or `bnb`) when absent.
fn parse_eth_asset(flags: &HashMap<String, Vec<String>>, profile: ProfileName) -> Res<EthAsset> {
    match flags.get("eth-asset").and_then(|v| v.first()) {
        None => Ok(profile.native_asset()),
        Some(v) => v.parse::<EthAsset>().map_err(|e| format!("--eth-asset: {e}")),
    }
}

/// `--eth-token 0x..`: refused for native assets (`eth|pol|bnb`); defaults to `allowed_token_address(profile, asset)`
/// for `usdt|usdc` and refuses any mismatched address.
fn parse_eth_token(flags: &HashMap<String, Vec<String>>, profile: ProfileName, asset: EthAsset) -> Res<Option<[u8; 20]>> {
    let given = flags.get("eth-token").and_then(|v| v.first());
    match asset {
        EthAsset::Eth | EthAsset::Pol | EthAsset::Bnb => {
            asset.validate_for_profile(profile)?;
            if given.is_some() {
                return Err(format!(
                    "--eth-token cannot be used with --eth-asset {asset} (native {} has no token contract)",
                    asset.ticker()
                ));
            }
            Ok(None)
        }
        EthAsset::Usdt | EthAsset::Usdc => {
            let expected = params::allowed_token_address(profile, asset)
                .ok_or_else(|| format!("no allowlisted {} token for the {profile} profile", asset.ticker()))?;
            match given {
                None => Ok(Some(expected)),
                Some(text) => {
                    let parsed = addr20(text).map_err(|e| format!("--eth-token: {e}"))?;
                    if parsed != expected {
                        return Err(format!(
                            "--eth-token 0x{} is not the allowlisted {} token for the {profile} profile (expected 0x{})",
                            hex::encode(parsed),
                            asset.ticker(),
                            hex::encode(expected)
                        ));
                    }
                    Ok(Some(parsed))
                }
            }
        }
    }
}

/// Ethereum-side amount in base units (`10^-18` wei for native ETH/POL/BNB, `10^-6` for USDT/USDC on ETH/L2/Polygon,
/// `10^-18` for Binance-Peg USDT/USDC on BSC). Refuses passing both `--eth-amount-wei` and `--eth-amount-units`,
/// refuses `--eth-amount-wei` for ERC-20 assets, and refuses `--eth-amount-units` unless `--eth-asset` was explicitly
/// passed so forgetting `--eth-asset usdt` cannot silently create a native swap in wei.
fn parse_eth_amount(flags: &HashMap<String, Vec<String>>, profile: ProfileName, asset: EthAsset) -> Res<u128> {
    let wei = flags.get("eth-amount-wei").and_then(|v| v.first());
    let units = flags.get("eth-amount-units").and_then(|v| v.first());
    if wei.is_some() && units.is_some() {
        return Err("give either --eth-amount-wei or --eth-amount-units, not both".into());
    }
    if units.is_some() && !flags.contains_key("eth-asset") {
        return Err("--eth-amount-units requires an explicit --eth-asset (eth|pol|bnb|usdt|usdc) so forgetting --eth-asset cannot silently create a native swap in wei".into());
    }
    if asset.is_erc20() {
        let dec = asset.decimals_for_profile(profile);
        if wei.is_some() {
            return Err(format!(
                "--eth-amount-wei is for native assets (18 decimals) only; for --eth-asset {asset} ({dec} decimals on {profile}) pass --eth-amount-units instead"
            ));
        }
        let text = units.ok_or_else(|| {
            let one = 10u128.pow(u32::from(dec));
            format!(
                "missing --eth-amount-units: the {} amount in {dec}-decimal base units (e.g. {one} = 1 {})\n{USAGE}",
                asset.ticker(),
                asset.ticker()
            )
        })?;
        return text.parse::<u128>().map_err(|e| format!("--eth-amount-units: {e}"));
    }
    match (wei, units) {
        (Some(text), None) => text.parse::<u128>().map_err(|e| format!("--eth-amount-wei: {e}")),
        (None, Some(text)) => text.parse::<u128>().map_err(|e| format!("--eth-amount-units: {e}")),
        _ => Err(format!("missing --eth-amount-wei\n{USAGE}")),
    }
}

/// The strong KDF, or (test builds only) the fast one. REVIEW-2 F14: a release binary has no fast KDF.
fn kdf_params(flags: &HashMap<String, Vec<String>>) -> Res<KdfParams> {
    if flags.contains_key("fast-kdf") {
        #[cfg(any(test, feature = "dev"))]
        return Ok(KdfParams::fast_for_tests());
        #[cfg(not(any(test, feature = "dev")))]
        return Err("--fast-kdf is a test-only option and does not exist in this build".into());
    }
    Ok(KdfParams::default_strong())
}

fn addr20(text: &str) -> Res<[u8; 20]> {
    let t = text.strip_prefix("0x").unwrap_or(text);
    let v = hex::decode(t).map_err(|e| format!("{text}: {e}"))?;
    v.try_into().map_err(|_| format!("{text}: not 20 bytes"))
}

fn passphrase(flags: &HashMap<String, Vec<String>>) -> Res<Passphrase> {
    // [v0.8.0 E7] --passphrase-stdin: the in-app maker pipes the swap passphrase (one line), never through the environment.
    if flags.contains_key("passphrase-stdin") {
        if flags.contains_key("passphrase-env") {
            return Err("give at most one of --passphrase-env or --passphrase-stdin".into());
        }
        use std::io::{IsTerminal, Read};
        if std::io::stdin().is_terminal() {
            return Err("--passphrase-stdin reads a pipe only; stdin is a terminal".into());
        }
        let mut buf = zeroize::Zeroizing::new(Vec::with_capacity(128));
        std::io::stdin().take(4097).read_to_end(&mut buf).map_err(|e| format!("--passphrase-stdin: {e}"))?;
        if buf.len() > 4096 {
            return Err("--passphrase-stdin: more than 4096 bytes; refusing".into());
        }
        let text = std::str::from_utf8(&buf).map_err(|_| "--passphrase-stdin: not valid UTF-8".to_string())?;
        let first = text.split_once('\n').map_or(text, |(a, _)| a).trim_end_matches('\r');
        if first.len() < 12 {
            return Err("passphrase must be at least 12 characters".into());
        }
        return Ok(Passphrase::new(first));
    }
    let var = flag(flags, "passphrase-env").unwrap_or("SWAP_PASSPHRASE");
    let text = std::env::var(var).map_err(|_| format!("set the passphrase in the environment variable {var}"))?;
    if text.len() < 12 {
        return Err("passphrase must be at least 12 characters".into());
    }
    Ok(Passphrase::new(text))
}

fn new_alice(flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let out = PathBuf::from(flag(flags, "out")?);
    if out.exists() {
        return Err(format!("{} already exists; never overwrite a swap file", out.display()));
    }
    let variant = match flag(flags, "variant").unwrap_or("raw") {
        "raw" => Variant::Raw,
        "stock" => Variant::Stock,
        other => return Err(format!("unknown variant {other}")),
    };
    // The NOID swap wallet (piece 2a): `--wallet WALLETFILE` (made by `wallet new`) makes the wallet's address the swap's recovery address; `--payout` is
    // the user's own address for the sweep. Without `--wallet` this is the swap as it always was (`--alice` names the stock wallet's address).
    let pass = passphrase(flags)?;
    let kdf = kdf_params(flags)?;
    let wallet_key = match flags.get("wallet").and_then(|v| v.first()) {
        Some(path) => Some(WalletFile::load(Path::new(path)).and_then(|w| w.open(&pass)).map_err(|e| format!("--wallet: {e}"))?),
        None => None,
    };
    // The Ethereum swap key (piece 2b): `--eth-key KEYFILE --eth-payout 0x..`, opened now so a wrong passphrase or a key that is not --eth-receiver's refuses before anything is made.
    let eth_key = eth_key_flags(flags, "eth-receiver")?;
    let payout = match flags.get("payout").and_then(|v| v.first()) {
        Some(p) => {
            if wallet_key.is_none() {
                return Err("--payout belongs to a swap with a NOID swap wallet: give --wallet WALLETFILE too".into());
            }
            Some(Address::parse(p).map_err(|e| format!("--payout: {e}"))?)
        }
        None => None,
    };
    let alice = match (&wallet_key, flags.get("alice").and_then(|v| v.first())) {
        (Some(k), Some(a)) => {
            let given = Address::parse(a).map_err(|e| format!("--alice: {e}"))?;
            if given != k.address() {
                return Err("--alice is not the swap wallet's address: with --wallet the recovery address IS the wallet's; leave --alice out".into());
            }
            given
        }
        (Some(k), None) => k.address(),
        (None, _) => Address::parse(flag(flags, "alice")?).map_err(|e| format!("--alice: {e}"))?,
    };
    let bob = Address::parse(flag(flags, "bob")?).map_err(|e| format!("--bob: {e}"))?;
    let profile = parse_profile(flags)?;
    let lock_kind = parse_lock_kind(flags)?;
    let eth_asset = parse_eth_asset(flags, profile)?;
    if lock_kind == LockKind::Poseidon && variant != Variant::Raw {
        return Err(format!("--eth-lock-kind poseidon: {}", swap_cli::swapfile::poseidon_raw_only_message()));
    }
    let eth_code_hash = eth_code_hash_flag(flags, profile, lock_kind, eth_asset)?;
    let eth_token = parse_eth_token(flags, profile, eth_asset)?;
    let eth_amount = parse_eth_amount(flags, profile, eth_asset)?;
    let eth = EthParams {
        chain_id: required_u64(flags, "eth-chain-id", CHAIN_ID_WHY)?,
        contract: addr20(flag(flags, "eth-contract")?)?,
        code_hash: Some(eth_code_hash),
        lock_kind,
        asset: eth_asset,
        token: eth_token,
        amount_wei: eth_amount,
        alice_receiver: addr20(flag(flags, "eth-receiver")?)?,
        bob_sender: addr20(flag(flags, "eth-sender")?)?,
    };
    let secret = Secret::generate().map_err(|e| e.to_string())?;
    let contract_version = parse_contract_version(flags)?;
    // F_max input: v1 = the live estimate; v2 = max(estimate, --floor-seen) (docs/htlc-v2-fixed-fee.md section 5).
    let fee_estimate = flag_u64(flags, "fee-estimate")?;
    let floor_seen = if flags.contains_key("floor-seen") { Some(flag_u64(flags, "floor-seen")?) } else { None };
    if floor_seen.is_some() && !contract_version.is_fixed_fee() {
        eprintln!("note: --floor-seen is ignored for contract v1 (F_max = max(50,000, 3 x --fee-estimate)); it applies to --contract-version 2 only");
    }
    let fee_input = swap_cli::params::floor_seen_for(contract_version, fee_estimate, floor_seen);
    let public = SwapPublic::build_with_options(
        &secret,
        variant,
        profile,
        contract_version,
        &alice,
        &bob,
        flag_u64(flags, "amount")?,
        fee_input,
        flag_u64(flags, "h-create")?,
        eth,
    )
    .map_err(|e| e.to_string())?;
    let mut file = match &wallet_key {
        Some(k) => SwapFile::new_alice_with_wallet(public, &secret, k.master(), payout.as_ref(), &pass, &kdf, now_unix()),
        None => SwapFile::new_alice(public, &secret, &pass, &kdf, now_unix()),
    }
    .map_err(|e| e.to_string())?;
    if let Some((k, eth_payout)) = &eth_key {
        file = file.with_eth_key(k, eth_payout, &pass, &kdf).map_err(|e| format!("--eth-key: {e}"))?;
    }
    // T9: never two swaps under one hashlock on this machine (after the file is built, so a refused swap leaves no registry line).
    register_hashlock(flags, &out, &file.public.hashlock, "alice")?;
    file.save(&out).map_err(|e| e.to_string())?;
    eprintln!("swap file written: {} (phase created; nothing on chain)", out.display());
    if let Some((k, eth_payout)) = &eth_key {
        eprintln!(
            "Ethereum swap key: this swap's alice_receiver is the key's address, {}; it pays the reveal's fee and receives the ETH you buy, so fund it with the reserve `live.js reserve --role alice --swap FILE` prints BEFORE the NOID funding. What is left is swept to {} (stored in the swap file). The key file you made with `ethkey new` is a second copy of the key: delete it once this swap file is saved and backed up.",
            swap_cli::ethkey::address_hex(&k.address()),
            swap_cli::ethkey::address_hex(eth_payout)
        );
    }
    if let Some(k) = &wallet_key {
        eprintln!(
            "NOID swap wallet: the swap's recovery address is the wallet's, {}; deposit only this swap's coins there (the amount and the funding fee), payout address for the sweep: {}. The wallet file you made with `wallet new` is a second copy of the wallet secret: delete it once this swap file is saved and backed up.",
            k.address().to_bech32(),
            payout.as_ref().map(Address::to_bech32).unwrap_or_else(|| "none (the sweep is refused until the swap has one)".into())
        );
    }
    if let Some(fee) = file.public.params.fixed_close_fee() {
        eprintln!(
            "contract v2 (HashTimeLockV2): every close pays exactly {fee} micro-NOID; Bob receives {} micro-NOID; tell Bob to pass --contract-version 2",
            file.public.params.bob_payout_for_fee(fee)
        );
    }
    if file.public.params.eth.lock_kind == LockKind::Poseidon {
        if file.public.params.eth.asset.is_erc20() {
            let asset = file.public.params.eth.asset;
            let contract_name = if file.public.params.profile.uses_erc20_v2() {
                "HTLCPoseidonERC20V2"
            } else {
                "HTLCPoseidonERC20"
            };
            let tok = file.public.params.eth.token.map(|t| format!("0x{}", hex::encode(t))).unwrap_or_default();
            eprintln!(
                "ethereum lock kind poseidon, ERC-20 asset {asset} ({contract_name}, token {tok}): the Ethereum lock word is your NOID address A = Addr(s); Bob needs NO equivalence proof; tell Bob to pass --eth-lock-kind poseidon --eth-asset {asset}"
            );
        } else {
            eprintln!(
                "ethereum lock kind poseidon (HTLCPoseidonV2): the Ethereum lock word is your NOID address A = Addr(s); Bob needs NO equivalence proof; tell Bob to pass --eth-lock-kind poseidon. Your ETH reveal costs about 517,000 gas on Ethereum mainnet (run 8) and about 689,000 on Sepolia (runs 5 and 11), as measured live (docs/poseidon-leg.md section 5)"
            );
        }
    }
    let bundle = CheckedBundle::new(&file.public)?;
    eprintln!("{}", bundle.line());
    eprintln!("{}", bundle.digest_line());
    eprintln!("send Bob the bundle below as a file, not as pasted text (it contains no secret); Bob's new-bob prints the same `bundle check:` line:");
    println!("{}", bundle.to_pretty_json()?);
    Ok(())
}

fn new_bob(flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let out = PathBuf::from(flag(flags, "out")?);
    if out.exists() {
        return Err(format!("{} already exists; never overwrite a swap file", out.display()));
    }
    // Bob's own terms (design 6.3 item 2): never read from the bundle, and demanded before the bundle is read.
    let explicit_variant = flags.get("variant").and_then(|v| v.first()).map(|v| parse_variant(v)).transpose()?;
    let profile = parse_profile(flags)?;
    let contract_version = parse_contract_version(flags)?;
    let bob_noid = Address::parse(flag(flags, "bob")?).map_err(|e| format!("--bob: {e}"))?;
    let amount_micronoid = flag_u64(flags, "amount")?;
    let eth_chain_id = required_u64(flags, "eth-chain-id", CHAIN_ID_WHY)?;
    let eth_contract = addr20(flag(flags, "eth-contract")?)?;
    let lock_kind = parse_lock_kind(flags)?;
    let eth_asset = parse_eth_asset(flags, profile)?;
    let eth_token = parse_eth_token(flags, profile, eth_asset)?;
    let eth_code_hash = eth_code_hash_flag(flags, profile, lock_kind, eth_asset)?;
    let eth_amount_wei = parse_eth_amount(flags, profile, eth_asset)?;
    let bob_sender = addr20(flag(flags, "eth-sender")?)?;
    // The Ethereum swap key (piece 2b, amendment K: Bob's file may hold a sealed secret): opened now, and refused unless its address is --eth-sender.
    let eth_key = eth_key_flags(flags, "eth-sender")?;
    let text = std::fs::read_to_string(flag(flags, "bundle")?).map_err(|e| e.to_string())?;
    // The carrier check comes before any other use of the bundle: a copy damaged in transit is refused here, with that message.
    let (public, bundle_status) = open_bundle(&text, flags.contains_key("allow-unchecked-bundle"))?;
    eprintln!("{}", bundle_status.line());
    if let Some(line) = bundle_status.digest_line() {
        eprintln!("{line}");
    }
    if bundle_status == BundleStatus::Unchecked {
        eprintln!("(--allow-unchecked-bundle: every other check below still runs)");
    }
    let receipt = flags.get("receipt").and_then(|v| v.first()).cloned();
    // With `--receipt` the variant defaults to the bundle's (the receipt is verified for exactly that
    // variant); without it the historical default `raw` stays.
    let variant = match explicit_variant {
        Some(v) => v,
        None if receipt.is_some() => public.params.variant,
        None => Variant::Raw,
    };
    let terms = BobTerms { variant, profile, contract_version, lock_kind, eth_asset, eth_token, bob_noid, amount_micronoid, eth_chain_id, eth_contract, eth_code_hash, eth_amount_wei, bob_sender };
    // Bob names the lock kind and asset himself (like the profile and the contract version); a bundle of another kind or asset is refused
    // before anything that belongs to either kind (a receipt, a self-test) is looked at.
    if public.params.eth.lock_kind != lock_kind {
        return Err(format!(
            "bundle disagrees with your terms: the bundle locks the Ethereum leg as `{}`, you asked for `{}` (--eth-lock-kind); the two use different contracts, lock words and checks",
            public.params.eth.lock_kind, lock_kind
        ));
    }
    if public.params.eth.asset != eth_asset {
        return Err(format!(
            "bundle disagrees with your terms: the bundle locks Ethereum asset `{}`, you asked for `{}` (--eth-asset)",
            public.params.eth.asset, eth_asset
        ));
    }
    if public.params.eth.token != eth_token {
        return Err("bundle disagrees with your terms: eth.token (ERC-20 token contract address)".into());
    }
    // The poseidon kind has no equivalence proof: the attestation is ABSENT, not typed (a present one is refused), and every option that
    // belongs to the proof is refused with it.
    let equivalence = if lock_kind == LockKind::Poseidon {
        for f in ["receipt", "equiv-prove", "equiv-h", "equiv-a", "equiv-image-id", "pinned-image-id"] {
            if flags.contains_key(f) {
                return Err(format!(
                    "--{f} belongs to the equivalence proof, which a poseidon swap does not have: both locks carry the same A = Addr(s) (docs/poseidon-leg.md). Drop it, or use --eth-lock-kind sha256"
                ));
            }
        }
        None
    } else {
        Some(equivalence_attestation(flags, &public, terms.variant, receipt.as_deref())?)
    };
    // Design step 5: rebuild the opening byte-for-byte, run the guard and the gates,
    // compare with Bob's terms, and tie the verified proof (or, for poseidon, the lock word) to this bundle.
    let mut file = SwapFile::new_bob_with(public, &terms, equivalence.as_ref(), now_unix()).map_err(|e| e.to_string())?;
    // Sealed before the slow self-test, so a refusal costs nothing.
    if let Some((k, eth_payout)) = &eth_key {
        let pass = passphrase(flags)?;
        let kdf = kdf_params(flags)?;
        file = file.with_eth_key(k, eth_payout, &pass, &kdf).map_err(|e| format!("--eth-key: {e}"))?;
    }
    // Review V2-10: with a lock on A = Addr(s) only client R can claim; Bob sees it work on this machine before the file exists.
    let mut selftest_note = None;
    if lock_kind == LockKind::Poseidon {
        let call_height = file.public.params.deadline_height.saturating_sub(1);
        eprintln!("client R self-test (a throwaway authorization, proved and verified here; nothing is sent) ...");
        let rec = client_r_selftest(call_height, now_unix(), &file.public).map_err(|e| format!("the client R self-test failed, so no file is written and Bob must not lock: {e}"))?;
        selftest_note = Some(format!("{} ms, owner-authorization {}", rec.proof_ms, rec.auth_version));
        file.record_client_r_selftest(rec, now_unix()).map_err(|e| e.to_string())?;
    }
    register_hashlock(flags, &out, &file.public.hashlock, "bob")?;
    file.save(&out).map_err(|e| e.to_string())?;
    eprintln!("bundle checked: opening rebuilt byte-for-byte, tool guard and (I5) pass, your terms match,");
    if let Some(note) = &selftest_note {
        eprintln!("and the Ethereum lock word equals the claim authority A of the opening you rebuilt (poseidon lock: no equivalence proof exists or is needed).");
        eprintln!("client R self-test passed ({note}); re-run it with `swap-cli self-test FILE` if the owner-authorization version changes.");
    } else {
        eprintln!("and the equivalence proof you verified is for this bundle's (variant, H, A) and your pinned image id.");
    }
    match equivalence.as_ref().map(|e| e.source) {
        None => {}
        Some(AttestationSource::Receipt) => eprintln!("The receipt was verified by this tool (equiv-prove exited 0, its image id equals your pinned id); Alice's funding is checked every tick."),
        Some(AttestationSource::Typed) => {
            eprintln!("REHEARSAL ONLY: the typed form is refused under production and sepolia.");
            eprintln!("NOT checked here: the receipt itself (that is `equiv-prove verify`) and Alice's funding (checked every tick).");
            eprintln!("(You typed the proof values by hand; prefer `--receipt FILE --equiv-prove BIN`, which makes this tool run the verifier.)");
        }
    }
    eprintln!("The Ethereum contract code hash (compiled into this tool, per lock kind) and the chain id you gave are checked on every poll, before any ETH spend (lock, reveal, refund).");
    eprintln!("swap file written: {}", out.display());
    if let Some((k, eth_payout)) = &eth_key {
        eprintln!(
            "Ethereum swap key: this swap's bob_sender is the key's address, {}; it receives your deposit, sends the lock and receives the refund if the swap fails: fund it with the reserve `live.js reserve --role bob --swap FILE` prints BEFORE the lock. What is left is swept to {} (stored in the swap file). The key file you made with `ethkey new` is a second copy of the key: delete it once this swap file is saved and backed up.",
            swap_cli::ethkey::address_hex(&k.address()),
            swap_cli::ethkey::address_hex(eth_payout)
        );
    }
    println!("{}", summary_json(&file)?);
    Ok(())
}

fn parse_variant(text: &str) -> Res<Variant> {
    match text {
        "raw" => Ok(Variant::Raw),
        "stock" => Ok(Variant::Stock),
        other => Err(format!("unknown variant {other}")),
    }
}

/// `--contract-version 1|2`; 1 (`HashTimeLock`) when absent.
fn parse_contract_version(flags: &HashMap<String, Vec<String>>) -> Res<ContractVersion> {
    match flags.get("contract-version").and_then(|v| v.first()) {
        None => Ok(ContractVersion::V1),
        Some(v) => v.parse::<ContractVersion>().map_err(|e| format!("--contract-version: {e}")),
    }
}

/// `--profile production|rehearsal|sepolia`; production when absent.
fn parse_profile(flags: &HashMap<String, Vec<String>>) -> Res<ProfileName> {
    match flags.get("profile").and_then(|v| v.first()) {
        None => Ok(ProfileName::Production),
        Some(p) => p.parse::<ProfileName>().map_err(|e| format!("--profile: {e}")),
    }
}

/// Bob's equivalence attestation (REVIEW-2 F2).
///
/// With `--receipt FILE --equiv-prove BIN` this tool runs `BIN verify <variant> <H> <A> FILE` itself,
/// with H and A taken from the bundle, and takes the image id from its output; the typed flags
/// `--equiv-h`, `--equiv-a`, `--equiv-image-id` are then optional and, if given, must agree.
/// Without `--receipt` it is the typed fallback: all three are required and believed, and it is accepted under the
/// `rehearsal` profile only (REVIEW-3 F2): under `production` and `sepolia` the receipt must be verified by this tool.
/// `--pinned-image-id` is optional (REVIEW-3 F2): omitted, the image id compiled into this tool
/// (`params::EQUIV_IMAGE_ID`) is used; given, it must equal that constant, else refused (no override).
fn equivalence_attestation(
    flags: &HashMap<String, Vec<String>>,
    public: &SwapPublic,
    variant: Variant,
    receipt: Option<&str>,
) -> Res<EquivalenceAttestation> {
    let pinned = params::EQUIV_IMAGE_ID;
    if let Some(text) = flags.get("pinned-image-id").and_then(|v| v.first()) {
        let given = parse_hex32(text).map_err(|e| format!("--pinned-image-id: {e}"))?;
        if given != pinned {
            return Err(format!(
                "--pinned-image-id {} is not the equivalence-guest image id compiled into this tool ({}); there is no override (the id is replaced when the reproducible build, milestone M1.1, is done)",
                hex::encode(given),
                hex::encode(pinned)
            ));
        }
    }
    let typed_h = flags.get("equiv-h").and_then(|v| v.first());
    let typed_a = flags.get("equiv-a").and_then(|v| v.first());
    let typed_image = flags.get("equiv-image-id").and_then(|v| v.first());
    let parse_a = |text: &str| -> Res<[u8; 32]> {
        match Address::parse(text) {
            Ok(addr) => Ok(addr.0),
            Err(_) => parse_hex32(text).map_err(|e| format!("--equiv-a: {e}")),
        }
    };
    let Some(receipt) = receipt else {
        if flags.contains_key("equiv-prove") {
            return Err("--equiv-prove only makes sense with --receipt FILE".into());
        }
        if public.params.profile != ProfileName::Rehearsal {
            return Err(format!(
                "the typed equivalence form (--equiv-h/--equiv-a/--equiv-image-id) is accepted only under the rehearsal profile, not {}: the receipt must be verified by this tool (--receipt FILE --equiv-prove BIN)",
                public.params.profile
            ));
        }
        // The typed fallback: what `equiv-prove verify <variant> <H> <A> <receipt>` (equiv/README.md
        // section 5) checked, and the image id it printed, exactly as Bob supplies them.
        let h = parse_hex32(flag(flags, "equiv-h")?).map_err(|e| format!("--equiv-h: {e}"))?;
        let a = parse_a(flag(flags, "equiv-a")?)?;
        let mut journal = vec![variant.journal_byte()];
        journal.extend_from_slice(&h);
        journal.extend_from_slice(&a);
        let image_id = parse_hex32(flag(flags, "equiv-image-id")?).map_err(|e| format!("--equiv-image-id: {e}"))?;
        return Ok(EquivalenceAttestation::typed(journal, image_id, pinned));
    };
    let bin = required(flags, "equiv-prove", "the path of the `equiv-prove` binary that verifies the receipt (equiv/README.md section 5)")?;
    // The bundle must be sound before anything is spawned for it.
    public.check().map_err(|e| e.to_string())?;
    if let Some(h) = typed_h {
        if parse_hex32(h).map_err(|e| format!("--equiv-h: {e}"))? != public.hashlock {
            return Err("--equiv-h disagrees with the bundle's hashlock".into());
        }
    }
    if let Some(a) = typed_a {
        if parse_a(a)? != public.authority().map_err(|e| e.to_string())?.0 {
            return Err("--equiv-a disagrees with the bundle's claim authority".into());
        }
    }
    let req = VerifyRequest { bin: Path::new(bin), variant, receipt: Path::new(receipt) };
    let attestation = verify_receipt(&mut ProcessRunner, public, &req, now_unix()).map_err(|e| e.to_string())?;
    if let Some(id) = typed_image {
        if parse_hex32(id).map_err(|e| format!("--equiv-image-id: {e}"))? != attestation.image_id {
            return Err("--equiv-image-id disagrees with the image id the verifier printed".into());
        }
    }
    Ok(attestation)
}

fn bundle(path: &str) -> Res<()> {
    let file = SwapFile::load(Path::new(path)).map_err(|e| e.to_string())?;
    let bundle = CheckedBundle::new(&file.public)?;
    eprintln!("{}", bundle.line());
    eprintln!("{}", bundle.digest_line());
    println!("{}", bundle.to_pretty_json()?);
    Ok(())
}

fn summary_json(file: &SwapFile) -> Res<String> {
    let p = &file.public.params;
    let mut v = serde_json::json!({
        "role": file.role.to_string(),
        "phase": file.phase.name(),
        "phase_detail": file.phase,
        "pending_action": file.pending_action,
        "pending_intent": file.pending_intent.as_ref().map(|i| serde_json::json!({ "action": i.action, "decided_at": i.decided_at })),
        "history_count": file.history.len(),
        "history": file.history,
        "eth_chain_id": p.eth.chain_id,
        "hashlock": format!("0x{}", hex::encode(file.public.hashlock)),
        "claim_authority": file.public.claim_authority,
        "contract_root": file.public.contract_root,
        "variant": p.variant.to_string(),
        "profile": p.profile.as_str(),
        "contract_version": p.contract_version.number(),
        "amount_micronoid": p.amount_micronoid,
        "max_fee_micronoid": p.max_fee_micronoid,
        "h_create": p.h_create,
        "deadline_height": p.deadline_height,
        "lock_by_height": p.lock_by_height,
        "secret_sealed": file.secret.is_some(),
    });
    if p.eth.lock_kind == LockKind::Poseidon {
        v["eth_lock_kind"] = serde_json::json!(p.eth.lock_kind.as_str());
        v["eth_lock_word"] = serde_json::json!(format!("0x{}", hex::encode(file.public.hashlock)));
        v["client_r_selftest"] = serde_json::json!(file.client_r_selftest);
    }
    if !p.eth.asset.is_eth() {
        v["asset"] = serde_json::json!(p.eth.asset.as_str());
        if let Some(tok) = p.eth.token {
            v["token"] = serde_json::json!(format!("0x{}", hex::encode(tok)));
        }
    }
    if let Some(fee) = p.fixed_close_fee() {
        // Contract v2: every close pays exactly max_fee, so Bob's payout is known up front. v1 output is unchanged.
        v["close_fee_rule"] = serde_json::json!("fixed: every close (claim and recovery) pays exactly max_fee");
        v["fixed_close_fee_micronoid"] = serde_json::json!(fee);
        v["expected_bob_payout_micronoid"] = serde_json::json!(p.bob_payout_for_fee(fee));
    }
    serde_json::to_string_pretty(&v).map_err(|e| e.to_string())
}

fn status(path: &str) -> Res<()> {
    let file = SwapFile::load(Path::new(path)).map_err(|e| e.to_string())?;
    println!("{}", summary_json(&file)?);
    Ok(())
}

/// `verify-sealed FILE`: opens every sealed field present in the swap file with the passphrase from the environment
/// (never argv), proves binding to the public section (claim authority, wallet address, Ethereum account), prints
/// only which fields opened (never any secret bytes), and zeroizes on drop.
fn verify_sealed(path: &str, flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let file = SwapFile::load(Path::new(path)).map_err(|e| e.to_string())?;
    let pass = passphrase(flags)?;
    let mut opened: Vec<&'static str> = Vec::new();
    let mut wallet_address: Option<String> = None;
    let mut eth_address: Option<String> = None;

    if file.secret.is_some() {
        let s = file.decrypt_secret(&pass).map_err(|e| e.to_string())?;
        let auth = s.authority(file.public.params.variant).to_bech32();
        if auth != file.public.claim_authority {
            return Err("secret claim authority does not match the swap file".into());
        }
        drop(s);
        opened.push("secret");
    }
    if let Some(w) = &file.wallet {
        let m = file.decrypt_wallet(&pass).map_err(|e| e.to_string())?;
        let key = swap_cli::wallet::key::WalletKey::from_secret(m);
        let addr = key.address().to_bech32();
        if addr != w.address {
            return Err("wallet master secret does not derive the recorded wallet address".into());
        }
        wallet_address = Some(addr);
        drop(key);
        opened.push("wallet");
    }
    if file.eth_key.is_some() {
        let k = file.decrypt_eth_key(&pass).map_err(|e| e.to_string())?;
        eth_address = Some(swap_cli::ethkey::address_hex(&k.address()));
        drop(k);
        opened.push("eth_key");
    }

    let out = serde_json::json!({
        "ok": true,
        "role": file.role.to_string(),
        "phase": file.phase.name(),
        "opened": opened,
        "wallet_address": wallet_address,
        "eth_address": eth_address,
    });
    println!("{}", serde_json::to_string_pretty(&out).map_err(|e| e.to_string())?);
    Ok(())
}

/// Alice's secret as 0x-hex, piped into `equiv-prove prove raw --secret-stdin …` (the equivalence proof Bob
/// requires before locking) and for the Ethereum reveal (`HTLC.claim(lockId, preimage)`).
/// Stdout only; the passphrase comes from the environment like everywhere else. Bob's
/// file has no secret, so this fails for him.
fn secret(path: &str, flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let file = SwapFile::load(Path::new(path)).map_err(|e| e.to_string())?;
    let pass = passphrase(flags)?;
    let s = file.decrypt_secret(&pass).map_err(|e| e.to_string())?;
    if file.public.params.eth.lock_kind == LockKind::Poseidon {
        // REVIEW-6 R6-7: no equivalence proof exists for this kind, so the advice to pipe the secret into `equiv-prove` is not given.
        eprintln!("poseidon swap: there is no equivalence proof to make; this secret is for the Ethereum reveal only (live.js claim --swap FILE reads it on stdin). Never send it to a remote node before the reveal itself (no eth_call, no estimateGas).");
        eprintln!("WARNING: this is the swap secret. Whoever has it can trigger the Ethereum reveal; give it only to the reveal command. Pipe it, never paste it into a command line.");
    } else {
        eprintln!("WARNING: this is the swap secret. Whoever has it can trigger the Ethereum reveal; give it only to equiv-prove and the reveal command. Pipe it, never paste it into a command line: swap-cli secret FILE | equiv-prove prove raw --secret-stdin OUT.receipt");
    }
    // The text of the secret is wiped from memory once written (the secret itself is wiped when `s` drops).
    let mut hex = swap_cli::secret::hex32(s.bytes());
    let line = zeroize::Zeroizing::new(format!("{hex}\n"));
    zeroize::Zeroize::zeroize(&mut hex);
    use std::io::Write as _;
    let mut out = std::io::stdout().lock();
    out.write_all(line.as_bytes()).and_then(|()| out.flush()).map_err(|e| format!("stdout: {e}"))?;
    Ok(())
}

/// `self-test FILE`: Bob's check that client R works on this machine (review V2-10). Builds, proves and verifies an owner authorization for a
/// throwaway lock (nothing is sent, no real secret is read), and records the pass in the swap file. The engine requires the record, for the
/// owner-authorization version of the next block, before it offers `lock_eth` in a poseidon swap.
fn self_test(path: &str, flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let path = PathBuf::from(path);
    let _lock = lock_swap_file(&path)?;
    let mut file = SwapFile::load(&path).map_err(|e| e.to_string())?;
    if file.role != Role::Bob || file.public.params.eth.lock_kind != LockKind::Poseidon {
        return Err("self-test is for Bob's file of a poseidon swap (--eth-lock-kind poseidon): only there does Bob depend on client R alone".into());
    }
    // F-05: reject conflicting `--call-height` and `--noid-rpc`; when `--noid-rpc` is given, auto-select `curl`
    // for `https://` unless `--transport` was explicitly specified, and query lightweight `paranoid_blockCount`
    // instead of a full `NoidWatcher::observe(None)` (which is vulnerable to root/mempool floods).
    if flags.contains_key("call-height") && flags.contains_key("noid-rpc") {
        return Err("self-test: give at most one of --call-height or --noid-rpc, not both".into());
    }
    let (call_height, from) = if let Some(h) = flags.get("call-height").and_then(|v| v.first()) {
        (h.replace('_', "").parse::<u64>().map_err(|e| format!("--call-height: {e}"))?, "--call-height".to_string())
    } else if flags.contains_key("noid-rpc") {
        let mut net = net(flags)?;
        if !flags.contains_key("transport")
            && flags
                .get("noid-rpc")
                .is_some_and(|urls| urls.iter().any(|u| u.trim().to_ascii_lowercase().starts_with("https://")))
        {
            net.curl = true;
        }
        let ((rpc, label), _second, _notes) = chain_source(flags, "noid", &net)?;
        let tip_val = rpc.call("paranoid_blockCount", serde_json::json!([])).map_err(|e| format!("parano1d watcher: {e}"))?;
        let tip: u64 = serde_json::from_value(tip_val).map_err(|e| format!("parano1d watcher: decode: paranoid_blockCount: {e}"))?;
        let next = tip.checked_add(1).ok_or_else(|| "parano1d watcher: decode: paranoid_blockCount: height overflows u64".to_string())?;
        (next, format!("the tip of {label} + 1"))
    } else {
        (file.public.params.deadline_height.saturating_sub(1), "D - 1 (no node given)".to_string())
    };
    // REVIEW-7 R7-2: an earlier passing record is cleared and the file saved BEFORE anything is proved. The passing record is written only on
    // success, so a self-test that fails (or is interrupted) leaves no valid record: the engine would otherwise keep accepting a pass of up to
    // 24 hours ago for a client R the operator has just seen fail.
    if file.clear_client_r_selftest(now_unix()) {
        file.save(&path).map_err(|e| format!("could not clear the earlier self-test record before proving: {e}"))?;
        eprintln!("the earlier client R self-test record was cleared; a new pass must be recorded before Bob can lock");
    }
    eprintln!("client R self-test for height {call_height} ({from}): a throwaway authorization is built, proved and verified here; nothing is sent ...");
    let rec = match client_r_selftest(call_height, now_unix(), &file.public) {
        Ok(rec) => rec,
        Err(e) => {
            file.log("client_r_selftest_failed", now_unix());
            // Best effort: the record is already gone from the file; this only adds the failure to the history.
            let _ = file.save(&path);
            return Err(format!("the client R self-test FAILED, so Bob must not lock (no record is kept): {e}"));
        }
    };
    file.record_client_r_selftest(rec.clone(), now_unix()).map_err(|e| e.to_string())?;
    file.save(&path).map_err(|e| e.to_string())?;
    print_json(&serde_json::json!({
        "client_r_selftest": "passed",
        "auth_version": rec.auth_version,
        "call_height": rec.call_height,
        "proof_ms": rec.proof_ms,
        "recorded_in": path.display().to_string(),
    }))
}

fn gates(flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let d = flag_u64(flags, "d")?;
    let h_now = flag_u64(flags, "h-now")?;
    let t_now = flag_u64(flags, "t-now")?;
    let h_final = flag_u64(flags, "h-final").unwrap_or(h_now);
    let profile = parse_profile(flags)?;
    let g = profile.gates();
    let t_max = g.t_max_eth(d, h_now, t_now).map(|t| t.to_string()).unwrap_or_else(|e| e.to_string());
    let chosen = g.choose_t_reveal(d, h_now, t_now, h_final);
    let mut v = serde_json::json!({
        "D": d,
        "lock_by_full_window": g.bob_lock_by(d),
        "lock_by_min_window": g.bob_lock_by_min_window(d),
        "rhs_i1_full_window": g.rhs_i1_eth_for_window(g.w_a_s),
        "t_max": t_max,
        "t_reveal": chosen.as_ref().map(|t| t.to_string()).unwrap_or_else(|e| e.to_string()),
        "reveal_cutoff": chosen.as_ref().ok().map(|t| g.reveal_cutoff(*t)),
        "claim_target_height": d.saturating_sub(params::CLAIM_TARGET_MARGIN),
        "rotation_guard_next_call": format!("{:?}", g.rotation_guard(h_now + 1)),
        "i5": g.check_i5(h_now.min(d), d).map(|_| "ok".to_string()).unwrap_or_else(|e| e.to_string()),
    });
    if !profile.is_default() {
        // Production output is unchanged; any other profile says so and shows its D_offset.
        v["profile"] = serde_json::json!(profile.as_str());
        v["d_offset"] = serde_json::json!(g.d_offset);
    }
    println!("{}", serde_json::to_string_pretty(&v).map_err(|e| e.to_string())?);
    Ok(())
}

// ---------------------------------------------------------------- Ethereum swap key (swap wallet, piece 2b)

/// `--eth-key KEYFILE` and `--eth-payout 0x..`, given together or not at all: the opened key (it must be the address the terms flag `terms_flag` names:
/// `--eth-receiver` for Alice, `--eth-sender` for Bob) and the payout. The passphrase is asked for only when they are given.
fn eth_key_flags(flags: &HashMap<String, Vec<String>>, terms_flag: &str) -> Res<Option<(swap_cli::ethkey::EthKey, [u8; 20])>> {
    let key_path = flags.get("eth-key").and_then(|v| v.first());
    let payout = flags.get("eth-payout").and_then(|v| v.first());
    let (key_path, payout) = match (key_path, payout) {
        (None, None) => return Ok(None),
        (Some(k), Some(p)) => (k, p),
        _ => return Err("--eth-key and --eth-payout belong together: the swap file stores the key and the address the sweep goes to".into()),
    };
    let pass = passphrase(flags)?;
    let payout = swap_cli::ethkey::parse_address(payout).map_err(|e| format!("--eth-payout: {e}"))?;
    let key = swap_cli::ethkey::EthKeyFile::load(Path::new(key_path)).and_then(|f| f.open(&pass)).map_err(|e| format!("--eth-key: {e}"))?;
    let terms = addr20(flag(flags, terms_flag)?)?;
    if key.address() != terms {
        return Err(format!("--eth-key: the key file's address is not --{terms_flag}: with this role the swap's Ethereum account must be the key's own"));
    }
    Ok(Some((key, payout)))
}

fn ethkey_cmd(positional: &[String], flags: &HashMap<String, Vec<String>>) -> Res<()> {
    use std::io::IsTerminal as _;
    let sub = positional.first().ok_or(USAGE)?.as_str();
    match sub {
        "new" => {
            let out = PathBuf::from(flag(flags, "out")?);
            let pass = passphrase(flags)?;
            let kdf = kdf_params(flags)?;
            if std::io::stdin().is_terminal() {
                return Err("`ethkey new` reads the address and the key from a pipe (node scripts/live.js keygen --stdout | swap-cli ethkey new --out KEYFILE); stdin is a terminal, so the key would be typed in the clear".into());
            }
            let text = read_stdin_limited(4096)?;
            let key = swap_cli::ethkey::parse_keygen_output(&text).map_err(|e| e.to_string())?;
            swap_cli::ethkey::EthKeyFile::create(&key, &pass, &kdf).and_then(|f| f.save_new(&out)).map_err(|e| e.to_string())?;
            eprintln!("Ethereum key file written: {} (the key is sealed with the passphrase; nothing is on chain). This tool cannot recompute the address from the key: run `swap-cli ethkey emit KEYFILE | node scripts/live.js address --key-stdin --expect ADDRESS` once before you use the address. Give the file to `new-alice --eth-key` or `new-bob --eth-key`; delete it once the swap file holds the key.", out.display());
            print_json(&serde_json::json!({"address": swap_cli::ethkey::address_hex(&key.address()), "eth_key_file": out.display().to_string()}))
        }
        "address" => {
            let path = positional.get(1).ok_or(USAGE)?;
            let v = read_json_file(path)?;
            if v.get("public").is_some() {
                let file = SwapFile::load(Path::new(path)).map_err(|e| e.to_string())?;
                let k = file.eth_key.as_ref().ok_or("this swap file has no Ethereum swap key (it was made without --eth-key)")?;
                print_json(&serde_json::json!({"address": k.address, "payout": k.payout, "role": file.role.to_string()}))
            } else {
                let f = swap_cli::ethkey::EthKeyFile::load(Path::new(path)).map_err(|e| e.to_string())?;
                f.address().map_err(|e| e.to_string())?;
                print_json(&serde_json::json!({"address": f.address}))
            }
        }
        "emit" => {
            let path = positional.get(1).ok_or(USAGE)?;
            if std::io::stdout().is_terminal() {
                return Err("`ethkey emit` writes the raw Ethereum key: pipe it (swap-cli ethkey emit FILE | node scripts/live.js ... --key-stdin); stdout is a terminal, so the key would be shown on the screen".into());
            }
            let pass = passphrase(flags)?;
            let v = read_json_file(path)?;
            let key = if v.get("public").is_some() {
                SwapFile::load(Path::new(path)).map_err(|e| e.to_string())?.decrypt_eth_key(&pass).map_err(|e| e.to_string())?
            } else {
                swap_cli::ethkey::EthKeyFile::load(Path::new(path)).and_then(|f| f.open(&pass)).map_err(|e| e.to_string())?
            };
            use std::io::Write as _;
            let mut out = std::io::stdout().lock();
            out.write_all(key.emit_hex().as_bytes()).and_then(|()| out.write_all(b"\n")).and_then(|()| out.flush()).map_err(|e| format!("stdout: {e}"))
        }
        _ => Err(USAGE.into()),
    }
}

fn read_json_file(path: &str) -> Res<serde_json::Value> {
    let bytes = std::fs::read(path).map_err(|e| format!("{path}: {e}"))?;
    serde_json::from_slice(&bytes).map_err(|_| format!("{path}: not a JSON file"))
}

/// All of stdin, at most `max` bytes (more is refused, and nothing of it is shown).
fn read_stdin_limited(max: u64) -> Res<zeroize::Zeroizing<String>> {
    use std::io::Read as _;
    let mut buf = zeroize::Zeroizing::new(String::new());
    std::io::stdin().lock().take(max + 1).read_to_string(&mut buf).map_err(|e| format!("stdin: {e}"))?;
    if buf.len() as u64 > max {
        return Err(format!("stdin: more than {max} bytes; refusing"));
    }
    Ok(buf)
}

// ---------------------------------------------------------------- wallet (swap wallet, piece 2a)

fn wallet_cmd(positional: &[String], flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let sub = positional.first().ok_or(USAGE)?.as_str();
    if sub == "new" {
        return wallet_new(flags);
    }
    let path = positional.get(1).ok_or(USAGE)?.as_str();
    match sub {
        "address" => wallet_address(path),
        "balance" => wallet_balance(path, flags),
        "fund" => wallet_step(path, flags, WalletStep::Fund),
        "recover" => wallet_step(path, flags, WalletStep::Recover),
        "sweep" => wallet_step(path, flags, WalletStep::Sweep),
        "export" => wallet_export(path, flags),
        _ => Err(USAGE.into()),
    }
}

fn wallet_new(flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let out = PathBuf::from(flag(flags, "out")?);
    let pass = passphrase(flags)?;
    let kdf = kdf_params(flags)?;
    let key = WalletKey::generate().map_err(|e| e.to_string())?;
    WalletFile::create(&key, &pass, &kdf).and_then(|w| w.save_new(&out)).map_err(|e| e.to_string())?;
    eprintln!("wallet file written: {} (the master secret is sealed with the passphrase; nothing is on chain). Give it to `new-alice --wallet`; delete it once the swap file holds the wallet.", out.display());
    print_json(&serde_json::json!({"address": key.address().to_bech32(), "wallet_file": out.display().to_string()}))
}

fn load_alice_swap(path: &str) -> Res<SwapFile> {
    let file = SwapFile::load(Path::new(path)).map_err(|e| e.to_string())?;
    if file.wallet.is_none() {
        return Err("this swap file has no NOID swap wallet (it was made without `new-alice --wallet`)".into());
    }
    Ok(file)
}

fn wallet_address(path: &str) -> Res<()> {
    let file = load_alice_swap(path)?;
    let w = file.wallet.as_ref().ok_or("no wallet")?;
    print_json(&serde_json::json!({"address": w.address, "payout": w.payout, "contract_root": file.public.contract_root}))
}

fn wallet_balance(path: &str, flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let file = load_alice_swap(path)?;
    let pass = passphrase(flags)?;
    let key = WalletKey::from_secret(file.decrypt_wallet(&pass).map_err(|e| e.to_string())?);
    let net = net(flags)?;
    let url = flag(flags, "noid-rpc")?;
    let rpc = open_url(&net, url)?;
    let b = swap_cli::wallet::flow::balance(&file, &key, &*rpc).map_err(|e| e.to_string())?;
    print_json(&serde_json::json!({
        "address": b.address,
        "tip": b.tip,
        "plain_micronoid": b.plain_total,
        "plain_coins": b.plain_coins,
        "native_asset_carriers_not_counted": b.carriers,
        "swap_amount_micronoid": b.amount,
        "funding_fee_reserve_micronoid": b.fee_reserve,
        "needed_micronoid": b.need,
        "deposit_covers": b.covers,
    }))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum WalletStep {
    Fund,
    Recover,
    Sweep,
}

fn wallet_step(path: &str, flags: &HashMap<String, Vec<String>>, step: WalletStep) -> Res<()> {
    let submit = flags.contains_key("submit");
    if submit && flags.contains_key("dry-run") {
        return Err("--submit and --dry-run say opposite things; give one (no flag at all is a dry run)".into());
    }
    let path_buf = PathBuf::from(path);
    // A submitting step reads, builds, writes its record and sends: no other command may save the swap file's neighbours in between.
    let _lock = if submit { Some(lock_swap_file(&path_buf)?) } else { None };
    let file = load_alice_swap(path)?;
    let pass = passphrase(flags)?;
    let key = WalletKey::from_secret(file.decrypt_wallet(&pass).map_err(|e| e.to_string())?);
    let net = net(flags)?;
    let primary = flag(flags, "noid-rpc")?.to_string();
    let rpc = open_url(&net, &primary)?;
    let mut nodes: Vec<(String, Box<dyn IntentSubmitter>)> = Vec::new();
    if submit {
        let mut urls = vec![primary.clone()];
        urls.extend(flags.get("submit-rpc").cloned().unwrap_or_default());
        for u in &urls {
            nodes.push((redact(u), Box::new(RpcSubmitter(open_url(&net, u)?))));
        }
        eprintln!("SUBMITTING from the swap wallet to {} node(s): {}", nodes.len(), nodes.iter().map(|(n, _)| n.as_str()).collect::<Vec<_>>().join(", "));
    }
    let refs: Vec<(&str, &dyn IntentSubmitter)> = nodes.iter().map(|(n, s)| (n.as_str(), s.as_ref())).collect();
    let env = FlowEnv { swap_path: &path_buf, file: &file, key: &key, rpc: &*rpc, nodes: &refs, submit, now: now_unix() };
    let report = match step {
        WalletStep::Fund => flow::fund(&env),
        WalletStep::Recover => {
            let fee = flow::recovery_fee(&file, &swap_cli::wallet::chain::NodeReads::new(&*rpc)).map_err(|e| e.to_string())?;
            flow::recover(&env, fee)
        }
        WalletStep::Sweep => flow::sweep(&env),
    }
    .map_err(|e| e.to_string())?;
    print_json(&report.to_json())?;
    match report.outcome {
        Outcome::MaybeSent => Err("the transaction MAY HAVE BEEN SENT: do not build another; run the same command again to send the same bytes".into()),
        Outcome::NotSent => Err("the transaction was not sent".into()),
        _ => Ok(()),
    }
}

fn wallet_export(path: &str, flags: &HashMap<String, Vec<String>>) -> Res<()> {
    if !flags.contains_key("i-understand-this-is-the-key") {
        return Err("`wallet export` prints the wallet's master secret: whoever holds it can spend what is in the wallet. Add --i-understand-this-is-the-key to print it once, on stdout, and keep it off screens, logs and shared files".into());
    }
    let file = load_alice_swap(path)?;
    let pass = passphrase(flags)?;
    let e = flow::export(&file, &pass).map_err(|e| e.to_string())?;
    eprintln!("WARNING: the next lines hold the wallet's master secret. Whoever has it can spend the wallet. Write it down offline; do not paste it anywhere.");
    eprintln!("To use the wallet without this tool: start a FRESH stock-wallet data folder and run `parano1d --import-wallet-secret` with the master secret; the first address the wallet shows is {}. The opening below is what a contract call needs (`contract call` takes the opening from the object file); keep it with the secret.", e.address);
    print_json(&serde_json::json!({"address": e.address, "master_secret": e.master_secret_hex.as_str(), "contract_opening_hex": e.opening_hex}))
}

// ---------------------------------------------------------------- Solana (`swap-cli sol <subcommand>`)

/// LOW-6: Validate that every CLI flag passed to a `sol` subcommand is applicable to it so
/// mistyped or cross-mode flags (such as `--apply` on `sol tick`) fail loudly instead of being ignored.
fn check_allowed_flags(cmd: &str, flags: &HashMap<String, Vec<String>>, allowed: &[&str]) -> Res<()> {
    let mut bad: Vec<&str> = flags
        .keys()
        .map(String::as_str)
        .filter(|k| !allowed.contains(k))
        .collect();
    if !bad.is_empty() {
        bad.sort_unstable();
        let list = bad.iter().map(|k| format!("--{k}")).collect::<Vec<_>>().join(", ");
        return Err(format!("`swap-cli {cmd}` does not accept {list}"));
    }
    Ok(())
}

/// MEDIUM-4: Refuse printing sensitive secret material to a terminal OR to a regular file
/// (shell redirection to disk). Uses safe zero-unsafe POSIX `/dev/stdout` metadata inspection.
fn check_stdout_not_terminal_or_file(cmd: &str) -> Res<()> {
    use std::io::IsTerminal as _;
    if std::io::stdout().is_terminal() {
        return Err(format!(
            "`{cmd}` writes sensitive secret material: pipe it; refusing to print to a terminal"
        ));
    }
    #[cfg(unix)]
    {
        let meta = std::fs::metadata("/dev/stdout")
            .or_else(|_| std::fs::metadata("/dev/fd/1"))
            .map_err(|e| {
                format!(
                    "`{cmd}` writes sensitive secret material and stdout type could not be verified ({e}); refusing"
                )
            })?;
        if meta.file_type().is_file() {
            return Err(format!(
                "`{cmd}` writes sensitive secret material and stdout is a regular file; pipe it instead of redirecting to disk"
            ));
        }
    }
    Ok(())
}

fn sol_passphrase(flags: &HashMap<String, Vec<String>>) -> Res<Passphrase> {
    let has_file = flags.contains_key("passphrase-file");
    let has_env = flags.contains_key("passphrase-env");
    if has_file && has_env {
        return Err("give at most one of --passphrase-file or --passphrase-env, not both".into());
    }
    if let Some(p) = flags.get("passphrase-file").and_then(|v| v.first()) {
        // MEDIUM-6: refuse group/world-readable passphrase files on Unix.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let meta = std::fs::metadata(p).map_err(|e| format!("--passphrase-file {p}: {e}"))?;
            let mode = meta.permissions().mode() & 0o777;
            if mode & 0o077 != 0 {
                return Err(format!(
                    "--passphrase-file {p}: insecure permissions {mode:04o} (group/world-readable); run `chmod 600 {p}`"
                ));
            }
        }
        let raw = zeroize::Zeroizing::new(
            std::fs::read_to_string(p).map_err(|e| format!("--passphrase-file {p}: {e}"))?,
        );
        let trimmed = raw.trim_end_matches(&['\r', '\n'][..]);
        if trimmed.len() < 12 {
            return Err("passphrase must be at least 12 characters".into());
        }
        return Ok(Passphrase::new(trimmed.to_string()));
    }
    passphrase(flags)
}

fn sol_flag_i64(flags: &HashMap<String, Vec<String>>, key: &str) -> Res<i64> {
    flag(flags, key)?
        .replace('_', "")
        .parse::<i64>()
        .map_err(|e| format!("--{key}: {e}"))
}

fn sol_cmd(positional: &[String], flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let sub = positional.first().ok_or(USAGE)?.as_str();
    match sub {
        "gates" => sol_gates_cmd(flags),
        "new-alice" => sol_new_alice_cmd(flags),
        "new-bob" => sol_new_bob_cmd(flags),
        "bundle" => sol_bundle_cmd(&positional[1..], flags),
        "solkey" => sol_solkey_cmd(&positional[1..], flags),
        "wallet" => sol_wallet_cmd(&positional[1..], flags),
        "secret" => sol_secret_cmd(&positional[1..], flags),
        "intent" => sol_intent_cmd(&positional[1..], flags),
        "selftest" | "self-test" => sol_selftest_cmd(flags),
        "tick" => sol_tick_cmd(flags),
        "claim" => sol_claim_cmd(&positional[1..], flags),
        _ => Err(USAGE.into()),
    }
}

fn sol_gates_cmd(flags: &HashMap<String, Vec<String>>) -> Res<()> {
    check_allowed_flags("sol gates", flags, &["profile"])?;
    let profile: swap_cli::sol_params::SolProfileName = match flags.get("profile").and_then(|v| v.first()) {
        Some(p) => p.parse().map_err(|e: String| format!("--profile: {e}"))?,
        None => swap_cli::sol_params::SolProfileName::SolMainnet,
    };
    let g = profile.gates();
    g.validate().map_err(|e| e.to_string())?;
    print_json(&serde_json::json!({
        "profile": g.name.as_str(),
        "cluster": g.cluster.as_str(),
        "genesis_hash": g.cluster.genesis_hash(),
        "tau_fast_s": g.tau_fast_s,
        "w_a_s": g.w_a_s,
        "w_a_min_s": g.w_a_min_s,
        "m_a_s": g.m_a_s,
        "sol_finality_s": g.sol_finality_s,
        "de_s": g.de_s,
        "ra_s": g.ra_s,
        "delta_detect_s": g.delta_detect_s,
        "two_p_auth_s": g.two_p_auth_s,
        "b_epoch": g.b_epoch,
        "b_fee": g.b_fee,
        "b_final": g.b_final,
        "b_safety": g.b_safety,
        "b_post": g.b_post(),
        "rhs_i1": g.rhs_i1,
        "b_fund": g.b_fund,
        "b_bob": g.b_bob,
        "margin": g.margin,
        "d_offset": g.d_offset,
        "requires_second_node": g.requires_second_node,
        "requires_immutable_program": g.requires_immutable_program,
        "pinned_program_id": g.pinned_program_id.map(|pk| swap_cli::solkey::pubkey_b58(&pk)),
        "max_noid_micro": g.max_noid_micro,
        "max_sol_lamports": g.max_sol_lamports,
        "max_spl_units": g.max_spl_units,
        "min_native_sol_lamports": g.min_native_sol_lamports,
        "max_slot_skew": g.max_slot_skew,
        "max_time_skew_s": g.max_time_skew_s,
    }))
}

fn sol_new_alice_cmd(flags: &HashMap<String, Vec<String>>) -> Res<()> {
    check_allowed_flags(
        "sol new-alice",
        flags,
        &[
            "out",
            "bundle",
            "profile",
            "asset",
            "sol-amount-units",
            "program-id",
            "alice-receiver",
            "bob-sender",
            "timelock",
            "alice-noid",
            "bob-noid",
            "amount-micronoid",
            "fee-estimate",
            "h-create",
            "passphrase-file",
            "passphrase-env",
            "fast-kdf",
            "registry",
            "sol-key",
            "wallet",
            "payout",
        ],
    )?;
    let out = PathBuf::from(flag(flags, "out")?);
    let bundle_path = PathBuf::from(flag(flags, "bundle")?);
    if out.exists() {
        return Err(format!("{} already exists; never overwrite a Solana swap file", out.display()));
    }
    if bundle_path.exists() {
        return Err(format!("{} already exists; never overwrite a Solana bundle file", bundle_path.display()));
    }
    let has_wallet = flags.contains_key("wallet");
    let has_payout = flags.contains_key("payout");
    if has_wallet && !has_payout {
        return Err("--wallet requires --payout ADDR (your Parano1d address for sweeping leftover or refunded NOID)".into());
    }
    if !has_wallet && has_payout {
        return Err("--payout requires --wallet WALLETFILE".into());
    }
    let wallet_path = if has_wallet { Some(flag(flags, "wallet")?) } else { None };
    let payout_str = if has_payout { Some(flag(flags, "payout")?) } else { None };

    let profile: swap_cli::sol_params::SolProfileName =
        flag(flags, "profile")?.parse().map_err(|e: String| format!("--profile: {e}"))?;
    let asset: swap_cli::sol_params::SolAsset =
        flag(flags, "asset")?.parse().map_err(|e: String| format!("--asset: {e}"))?;
    let sol_amount_units = flag_u64(flags, "sol-amount-units")?;
    let program_id = flag(flags, "program-id")?;
    let alice_receiver = flag(flags, "alice-receiver")?;
    let bob_sender = flag(flags, "bob-sender")?;
    let timelock = if flags.contains_key("timelock") {
        Some(sol_flag_i64(flags, "timelock")?)
    } else {
        None
    };

    let pass = sol_passphrase(flags)?;
    let kdf = kdf_params(flags)?;
    let wallet_key = match wallet_path {
        Some(wp) => Some(
            WalletFile::load(Path::new(wp))
                .and_then(|w| w.open(&pass))
                .map_err(|e| format!("--wallet {wp}: {e}"))?,
        ),
        None => None,
    };

    let alice_noid = match (&wallet_key, flags.contains_key("alice-noid")) {
        (Some(wk), true) => {
            let given = Address::parse(flag(flags, "alice-noid")?).map_err(|e| format!("--alice-noid: {e}"))?;
            if given != wk.address() {
                return Err(format!(
                    "--alice-noid {} does not match --wallet address {}",
                    given.to_bech32(),
                    wk.address().to_bech32()
                ));
            }
            given
        }
        (Some(wk), false) => wk.address(),
        (None, _) => Address::parse(flag(flags, "alice-noid")?).map_err(|e| format!("--alice-noid: {e}"))?,
    };
    let bob_noid = Address::parse(flag(flags, "bob-noid")?).map_err(|e| format!("--bob-noid: {e}"))?;
    let amount_micronoid = flag_u64(flags, "amount-micronoid")?;
    let fee_estimate = flag_u64(flags, "fee-estimate")?;
    let h_create = flag_u64(flags, "h-create")?;

    let secret = Secret::generate().map_err(|e| e.to_string())?;

    let public = swap_cli::sol_swapfile::SolSwapPublic::build_alice(
        &secret,
        profile,
        asset,
        sol_amount_units,
        program_id,
        alice_receiver,
        bob_sender,
        timelock,
        &alice_noid,
        &bob_noid,
        amount_micronoid,
        fee_estimate,
        h_create,
    )
    .map_err(|e| e.to_string())?;

    let mut file = swap_cli::sol_swapfile::SolSwapFile::new_alice(
        public.clone(),
        &secret,
        &pass,
        &kdf,
        now_unix(),
    )
    .map_err(|e| e.to_string())?;

    // MEDIUM-3: optionally attach a pre-created standalone SolKeyFile on `sol new-alice --sol-key KEYFILE`.
    if let Some(key_path) = flags.get("sol-key").and_then(|v| v.first()) {
        let key = swap_cli::solkey::SolKeyFile::load(Path::new(key_path))
            .and_then(|kf| kf.open(&pass))
            .map_err(|e| format!("--sol-key {key_path}: {e}"))?;
        file.attach_sol_key(&key, &pass, &kdf).map_err(|e| e.to_string())?;
    }

    // Track 4A: optionally attach a managed Parano1d swap wallet (`--wallet WALLETFILE --payout ADDR`).
    if let (Some(wk), Some(payout)) = (&wallet_key, payout_str) {
        file.attach_noid_wallet(wk, payout, &pass, &kdf)
            .map_err(|e| format!("--wallet: {e}"))?;
    }
    drop(wallet_key);
    drop(secret);
    drop(pass);

    // HIGH-9 (T9): record hashlock in registry BEFORE writing the swap file!
    register_hashlock(flags, &out, &public.hashlock, "alice")?;

    let bundle_bytes = serde_json::to_vec_pretty(&public).map_err(|e| e.to_string())?;
    file.save_new(&out).map_err(|e| e.to_string())?;
    write_new(&bundle_path, &bundle_bytes)?;

    print_json(&serde_json::json!({
        "role": "alice",
        "chain": swap_cli::sol_swapfile::SOL_SWAPFILE_CHAIN,
        "phase": file.phase.as_str(),
        "out": out.display().to_string(),
        "bundle": bundle_path.display().to_string(),
        "profile": public.sol.profile.as_str(),
        "asset": public.sol.asset.as_str(),
        "mint": public.sol.mint,
        "sol_amount_units": public.sol.amount_units,
        "amount_micronoid": public.amount_micronoid,
        "max_fee_micronoid": public.max_fee_micronoid,
        "deadline_height": public.deadline_height,
        "lock_by_height": public.lock_by_height,
        "contract_root": public.contract_root,
        "claim_authority": public.claim_authority,
        "hashlock": format!("0x{}", hex::encode(public.hashlock)),
        "public_digest": format!("0x{}", hex::encode(public.digest())),
        "sol_key_attached": file.sol_key.is_some(),
        "noid_wallet_attached": file.wallet.is_some(),
        "noid_wallet_address": file.wallet.as_ref().map(|w| w.address.as_str()),
        "noid_payout": file.wallet.as_ref().and_then(|w| w.payout.as_deref()),
    }))
}

fn sol_new_bob_cmd(flags: &HashMap<String, Vec<String>>) -> Res<()> {
    check_allowed_flags(
        "sol new-bob",
        flags,
        &[
            "out",
            "bundle",
            "profile",
            "asset",
            "sol-amount-units",
            "amount-micronoid",
            "program-id",
            "bob-noid",
            "bob-sender",
            "alice-receiver",
            "timelock",
            "registry",
            "sol-key",
            "passphrase-file",
            "passphrase-env",
            "fast-kdf",
        ],
    )?;
    let out = PathBuf::from(flag(flags, "out")?);
    if out.exists() {
        return Err(format!("{} already exists; never overwrite a Solana swap file", out.display()));
    }
    let bundle_path = flag(flags, "bundle")?;
    let raw = std::fs::read(bundle_path).map_err(|e| format!("--bundle {bundle_path}: {e}"))?;
    let public: swap_cli::sol_swapfile::SolSwapPublic =
        serde_json::from_slice(&raw).map_err(|e| format!("--bundle {bundle_path}: invalid Solana bundle JSON: {e}"))?;

    // CRITICAL-5: Require Bob's off-chain agreed terms and verify Alice's bundle against `Some(&terms)`!
    let profile: swap_cli::sol_params::SolProfileName = required(
        flags,
        "profile",
        "Bob must specify the agreed Solana profile (sol-mainnet, sol-devnet, or sol-rehearsal)",
    )?
    .parse()
    .map_err(|e: String| format!("--profile: {e}"))?;
    let asset: swap_cli::sol_params::SolAsset = required(
        flags,
        "asset",
        "Bob must specify the agreed Solana asset (sol, usdt, or usdc)",
    )?
    .parse()
    .map_err(|e: String| format!("--asset: {e}"))?;
    let sol_amount_units = required_u64(
        flags,
        "sol-amount-units",
        "Bob must specify the agreed Solana leg amount in base units",
    )?;
    let amount_micronoid = required_u64(
        flags,
        "amount-micronoid",
        "Bob must specify the agreed Parano1d NOID amount in micro-NOID",
    )?;
    let prog_raw = required(
        flags,
        "program-id",
        "Bob must specify the agreed Solana HTLC program ID",
    )?;
    let prog_bytes = sol_htlc::decode_base58_32(prog_raw.trim())
        .map_err(|_| "--program-id: invalid canonical Base58 Solana pubkey".to_string())?;
    let bob_noid = Address::parse(required(
        flags,
        "bob-noid",
        "Bob must specify his own Parano1d recipient address",
    )?)
    .map_err(|e| format!("--bob-noid: {e}"))?;
    let bob_sender_pk = swap_cli::solkey::parse_pubkey(required(
        flags,
        "bob-sender",
        "Bob must specify his own Solana sender pubkey",
    )?)
    .map_err(|e| format!("--bob-sender: {e}"))?;
    let alice_receiver = match flags.get("alice-receiver").and_then(|v| v.first()) {
        Some(s) => {
            let pk = swap_cli::solkey::parse_pubkey(s)
                .map_err(|e| format!("--alice-receiver: {e}"))?;
            Some(swap_cli::solkey::pubkey_b58(&pk))
        }
        None => None,
    };
    let timelock = if flags.contains_key("timelock") {
        Some(sol_flag_i64(flags, "timelock")?)
    } else {
        None
    };

    let terms = swap_cli::sol_swapfile::SolBobTerms {
        profile,
        asset,
        amount_units: sol_amount_units,
        amount_micronoid,
        program_id: sol_htlc::encode_base58_32(&prog_bytes).as_str().to_string(),
        bob_noid,
        bob_sender: swap_cli::solkey::pubkey_b58(&bob_sender_pk),
        alice_receiver,
        timelock,
    };

    let mut file =
        swap_cli::sol_swapfile::SolSwapFile::new_bob(public.clone(), Some(&terms), now_unix())
            .map_err(|e| e.to_string())?;

    // MEDIUM-3: optionally attach a pre-created standalone SolKeyFile on `sol new-bob --sol-key KEYFILE`.
    if let Some(key_path) = flags.get("sol-key").and_then(|v| v.first()) {
        let pass = sol_passphrase(flags)?;
        let kdf = kdf_params(flags)?;
        let key = swap_cli::solkey::SolKeyFile::load(Path::new(key_path))
            .and_then(|kf| kf.open(&pass))
            .map_err(|e| format!("--sol-key {key_path}: {e}"))?;
        file.attach_sol_key(&key, &pass, &kdf).map_err(|e| e.to_string())?;
    }

    // HIGH-9 (T9): record hashlock in registry BEFORE writing the swap file!
    register_hashlock(flags, &out, &public.hashlock, "bob")?;

    file.save_new(&out).map_err(|e| e.to_string())?;

    print_json(&serde_json::json!({
        "role": "bob",
        "chain": swap_cli::sol_swapfile::SOL_SWAPFILE_CHAIN,
        "phase": file.phase.as_str(),
        "out": out.display().to_string(),
        "profile": public.sol.profile.as_str(),
        "asset": public.sol.asset.as_str(),
        "mint": public.sol.mint,
        "sol_amount_units": public.sol.amount_units,
        "amount_micronoid": public.amount_micronoid,
        "max_fee_micronoid": public.max_fee_micronoid,
        "deadline_height": public.deadline_height,
        "lock_by_height": public.lock_by_height,
        "contract_root": public.contract_root,
        "claim_authority": public.claim_authority,
        "hashlock": format!("0x{}", hex::encode(public.hashlock)),
        "public_digest": format!("0x{}", hex::encode(public.digest())),
        "sol_key_attached": file.sol_key.is_some(),
    }))
}

const MAX_SOL_BUNDLE_FILE_BYTES: u64 = 256 * 1024;

#[derive(serde::Deserialize)]
struct SolBundleFileProbe {
    #[serde(default)]
    public: Option<serde::de::IgnoredAny>,
    #[serde(default)]
    chain: Option<String>,
}

/// Read ONLY the verified public section (`SolSwapPublic`) from a Solana swap file (`.sol.json`)
/// or standalone bundle file (`.bundle.json`).
///
/// Read-only, requires NO passphrase, never decrypts secrets, zeroizes raw read bytes, and
/// sanitizes parse errors so secret fields can never leak into stderr.
fn read_sol_public_bounded(path: &Path) -> Res<swap_cli::sol_swapfile::SolSwapPublic> {
    use std::io::Read as _;
    let meta = std::fs::metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("{}: not a regular file", path.display()));
    }
    if meta.len() > MAX_SOL_BUNDLE_FILE_BYTES {
        return Err(format!(
            "{}: file exceeds maximum allowed {MAX_SOL_BUNDLE_FILE_BYTES} bytes",
            path.display()
        ));
    }
    let f = std::fs::File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut raw = zeroize::Zeroizing::new(Vec::with_capacity(meta.len() as usize));
    f.take(MAX_SOL_BUNDLE_FILE_BYTES + 1)
        .read_to_end(&mut raw)
        .map_err(|e| format!("{}: {e}", path.display()))?;
    if raw.len() as u64 > MAX_SOL_BUNDLE_FILE_BYTES {
        return Err(format!(
            "{}: file exceeds maximum allowed {MAX_SOL_BUNDLE_FILE_BYTES} bytes",
            path.display()
        ));
    }

    let probe: SolBundleFileProbe = serde_json::from_slice(&raw).map_err(|_| {
        format!(
            "{}: invalid JSON (expected a Solana swap file or bundle object; content not shown)",
            path.display()
        )
    })?;

    if probe.public.is_some() {
        match probe.chain.as_deref() {
            Some(c) if c == swap_cli::sol_swapfile::SOL_SWAPFILE_CHAIN => {}
            Some(_) => {
                return Err(format!(
                    "{}: not a Solana swap file (expected chain {:?})",
                    path.display(),
                    swap_cli::sol_swapfile::SOL_SWAPFILE_CHAIN
                ));
            }
            None => {
                return Err(format!(
                    "{}: missing chain field (expected a Solana swap file with chain {:?})",
                    path.display(),
                    swap_cli::sol_swapfile::SOL_SWAPFILE_CHAIN
                ));
            }
        }
        let file: swap_cli::sol_swapfile::SolSwapFile = serde_json::from_slice(&raw).map_err(|_| {
            format!(
                "{}: malformed Solana swap file JSON (duplicate keys or invalid fields; content not shown)",
                path.display()
            )
        })?;
        file.validate().map_err(|e| format!("{}: {e}", path.display()))?;
        Ok(file.public.clone())
    } else {
        let public: swap_cli::sol_swapfile::SolSwapPublic =
            serde_json::from_slice(&raw).map_err(|_| {
                format!(
                    "{}: malformed Solana bundle JSON (duplicate keys or invalid fields; content not shown)",
                    path.display()
                )
            })?;
        public
            .verify_terms()
            .map_err(|e| format!("{}: {e}", path.display()))?;
        Ok(public)
    }
}

fn sol_bundle_format(public: &swap_cli::sol_swapfile::SolSwapPublic, as_json: bool) -> Res<String> {
    let digest_hex = hex::encode(public.digest());
    let check_hex = &digest_hex[..16];
    let opening_hex_len = public.opening_hex.chars().count();
    if as_json {
        serde_json::to_string_pretty(&serde_json::json!({
            "chain": swap_cli::sol_swapfile::SOL_SWAPFILE_CHAIN,
            "bundle_digest": digest_hex,
            "bundle_check": check_hex,
            "opening_hex_len": opening_hex_len,
            "public": public,
        }))
        .map_err(|e| e.to_string())
    } else {
        Ok(format!(
            "bundle check: {check_hex} (opening_hex {opening_hex_len} characters)\nbundle digest: {digest_hex}"
        ))
    }
}

fn sol_bundle_target<'a>(
    positional: &'a [String],
    flags: &'a HashMap<String, Vec<String>>,
) -> Res<&'a str> {
    check_allowed_flags("sol bundle", flags, &["swap", "bundle", "json"])?;
    if positional.len() > 1 {
        return Err("`swap-cli sol bundle` accepts exactly one file path".into());
    }
    let mut sources: Vec<&'a str> = Vec::new();
    if let Some(p) = positional.first() {
        sources.push(p.as_str());
    }
    for flag_name in ["swap", "bundle"] {
        if let Some(vals) = flags.get(flag_name) {
            if vals.len() != 1 || vals[0] == "true" {
                return Err(format!("--{flag_name} requires exactly one file path"));
            }
            sources.push(vals[0].as_str());
        }
    }
    match sources.as_slice() {
        [only] => Ok(*only),
        [] => Err("`swap-cli sol bundle` requires a Solana swap file or bundle file path".into()),
        _ => Err("`swap-cli sol bundle` accepts exactly one file path (positional, --swap, or --bundle)".into()),
    }
}

fn sol_bundle_cmd(positional: &[String], flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let target = sol_bundle_target(positional, flags)?;
    let public = read_sol_public_bounded(Path::new(target))?;
    let as_json = flags.contains_key("json");
    let out = sol_bundle_format(&public, as_json)?;
    println!("{out}");
    Ok(())
}

fn sol_solkey_cmd(positional: &[String], flags: &HashMap<String, Vec<String>>) -> Res<()> {
    use std::io::{IsTerminal as _, Write as _};
    let sub = positional.first().ok_or(USAGE)?.as_str();
    match sub {
        "new" => {
            check_allowed_flags(
                "sol solkey new",
                flags,
                &[
                    "swap",
                    "out",
                    "pubkey",
                    "seed-stdin",
                    "passphrase-file",
                    "passphrase-env",
                    "fast-kdf",
                ],
            )?;
            let swap_opt = flags.get("swap").and_then(|v| v.first());
            let out_opt = flags.get("out").and_then(|v| v.first());
            if swap_opt.is_some() == out_opt.is_some() {
                return Err("`sol solkey new` requires exactly one of --swap FILE or --out KEYFILE".into());
            }
            if std::io::stdin().is_terminal() {
                return Err("`sol solkey new` reads the Ed25519 seed from a pipe (stdin is a terminal; refusing to read raw key interactively)".into());
            }
            let pk_str = flag(flags, "pubkey")?;
            let pk = swap_cli::solkey::parse_pubkey(pk_str).map_err(|e| format!("--pubkey: {e}"))?;
            let pass = sol_passphrase(flags)?;
            let kdf = kdf_params(flags)?;
            let seed_text = read_stdin_limited(4096)?;
            // MEDIUM-3: verify pubkey binding against 64-byte Solana CLI JSON [32..64] and `live.js keygen --stdout` JSON!
            let seed = swap_cli::solkey::parse_seed_for_pubkey(&seed_text, &pk)
                .map_err(|e| e.to_string())?;
            let key = swap_cli::solkey::SolKey::new(seed, pk).map_err(|e| e.to_string())?;

            if let Some(out_p) = out_opt {
                let out_path = PathBuf::from(out_p);
                swap_cli::solkey::SolKeyFile::create(&key, &pass, &kdf)
                    .and_then(|kf| kf.save_new(&out_path))
                    .map_err(|e| e.to_string())?;
                return print_json(&serde_json::json!({
                    "pubkey": key.pubkey_b58(),
                    "sol_key_file": out_path.display().to_string(),
                }));
            }

            let swap_path = PathBuf::from(swap_opt.unwrap());
            let _lock = lock_swap_file(&swap_path)?;
            let mut file = swap_cli::sol_swapfile::SolSwapFile::load(&swap_path).map_err(|e| e.to_string())?;
            file.attach_sol_key(&key, &pass, &kdf).map_err(|e| e.to_string())?;
            file.save(&swap_path).map_err(|e| e.to_string())?;

            print_json(&serde_json::json!({
                "pubkey": key.pubkey_b58(),
                "role": file.role.to_string(),
                "swap": swap_path.display().to_string(),
            }))
        }
        "address" => {
            check_allowed_flags("sol solkey address", flags, &["swap", "out"])?;
            let target = flags
                .get("swap")
                .or_else(|| flags.get("out"))
                .and_then(|v| v.first())
                .map(String::as_str)
                .or_else(|| positional.get(1).map(String::as_str))
                .ok_or(USAGE)?;
            let v = read_json_file(target)?;
            if v.get("public").is_some() {
                let file = swap_cli::sol_swapfile::SolSwapFile::load(Path::new(target))
                    .map_err(|e| e.to_string())?;
                print_json(&serde_json::json!({
                    "role": file.role.to_string(),
                    "pubkey": file.sol_key.as_ref().map(|k| k.pubkey.clone()),
                    "alice_receiver": file.public.sol.alice_receiver,
                    "bob_sender": file.public.sol.bob_sender,
                    "sealed": file.sol_key.is_some(),
                }))
            } else {
                let kf = swap_cli::solkey::SolKeyFile::load(Path::new(target))
                    .map_err(|e| e.to_string())?;
                kf.pubkey().map_err(|e| e.to_string())?;
                print_json(&serde_json::json!({
                    "pubkey": kf.pubkey,
                    "sealed": true,
                }))
            }
        }
        "emit" => {
            check_allowed_flags(
                "sol solkey emit",
                flags,
                &["swap", "passphrase-file", "passphrase-env"],
            )?;
            // MEDIUM-4: refuse terminal AND regular-file stdout!
            check_stdout_not_terminal_or_file("sol solkey emit")?;
            let target = match flags.get("swap").and_then(|v| v.first()) {
                Some(p) => p.as_str(),
                None => positional.get(1).map(String::as_str).ok_or(USAGE)?,
            };
            let pass = sol_passphrase(flags)?;
            let v = read_json_file(target)?;
            let key = if v.get("public").is_some() {
                swap_cli::sol_swapfile::SolSwapFile::load(Path::new(target))
                    .map_err(|e| e.to_string())?
                    .decrypt_sol_key(&pass)
                    .map_err(|e| e.to_string())?
            } else {
                swap_cli::solkey::SolKeyFile::load(Path::new(target))
                    .and_then(|kf| kf.open(&pass))
                    .map_err(|e| e.to_string())?
            };
            let hex = key.emit_hex();
            let line = zeroize::Zeroizing::new(format!("{}\n", hex.as_str()));
            let mut out = std::io::stdout().lock();
            out.write_all(line.as_bytes()).and_then(|()| out.flush()).map_err(|e| format!("stdout: {e}"))
        }
        _ => Err(USAGE.into()),
    }
}

fn sol_wallet_swap_path(positional: &[String], flags: &HashMap<String, Vec<String>>) -> Res<PathBuf> {
    if positional.len() > 2 {
        return Err(format!("unexpected extra positional argument\n{USAGE}"));
    }
    let from_flag = if flags.contains_key("swap") {
        Some(flag(flags, "swap")?)
    } else {
        None
    };
    match (from_flag, positional.get(1)) {
        (Some(_), Some(_)) => Err("give --swap FILE or positional FILE, not both".into()),
        (Some(p), None) => Ok(PathBuf::from(p)),
        (None, Some(p)) => Ok(PathBuf::from(p)),
        (None, None) => Err(format!("missing --swap\n{USAGE}")),
    }
}

fn load_alice_sol_swap(path: &Path) -> Res<swap_cli::sol_swapfile::SolSwapFile> {
    let file = swap_cli::sol_swapfile::SolSwapFile::load(path).map_err(|e| e.to_string())?;
    if file.role != Role::Alice {
        return Err("`sol wallet` belongs to Alice's Solana swap file only".into());
    }
    if file.wallet.is_none() {
        return Err(
            "this Solana swap file has no embedded Parano1d swap wallet (it was created without `sol new-alice --wallet --payout`)"
                .into(),
        );
    }
    Ok(file)
}

struct SolWalletRpcs {
    rpc1: Box<dyn JsonRpc>,
    rpc2: Option<Box<dyn JsonRpc>>,
    submit_nodes: Vec<(String, Box<dyn IntentSubmitter>)>,
    all_urls: Vec<String>,
    notes: Vec<String>,
}

/// Open and enforce Solana profile RPC rules for `sol wallet <balance|fund|recover|sweep>`:
/// - `sol-mainnet` requires dual distinct Parano1d RPCs (`--noid-rpc` + `--noid-rpc-2`) and
///   forbids `--single-node-ok` and `--allow-plain-http` (loopback `http://127.0.0.1` / `http://[::1]`
///   is permitted without `--allow-plain-http`, matching `sol tick` and ETH production).
/// - `sol-devnet` requires dual distinct Parano1d RPCs unless `--single-node-ok` is passed.
/// - `sol-rehearsal` accepts 1 or 2 Parano1d RPCs.
fn sol_wallet_open_rpcs(
    file: &swap_cli::sol_swapfile::SolSwapFile,
    flags: &HashMap<String, Vec<String>>,
    submit: bool,
) -> Res<SolWalletRpcs> {
    let profile = file.public.sol.profile;
    let gates = profile.gates();
    let single_node_ok = flags.contains_key("single-node-ok");

    if profile == swap_cli::sol_params::SolProfileName::SolMainnet {
        if single_node_ok {
            return Err(
                "sol-mainnet forbids --single-node-ok: two independent Parano1d RPCs (--noid-rpc and --noid-rpc-2) are mandatory on mainnet"
                    .into(),
            );
        }
        if flags.contains_key("allow-plain-http") {
            return Err(
                "sol-mainnet forbids --allow-plain-http: use https:// for remote Parano1d RPCs (local loopback http://127.0.0.1 or http://[::1] is allowed without --allow-plain-http)"
                    .into(),
            );
        }
    }

    let noid_rpcs = collect_sol_pair_urls(flags, "noid-rpc", "noid-rpc-2")?;
    if noid_rpcs.is_empty() {
        return Err("missing --noid-rpc URL".into());
    }
    if profile == swap_cli::sol_params::SolProfileName::SolMainnet && noid_rpcs.len() < 2 {
        return Err(
            "sol-mainnet requires two independent Parano1d RPCs (--noid-rpc and --noid-rpc-2)"
                .into(),
        );
    }
    if gates.requires_second_node && !single_node_ok && noid_rpcs.len() < 2 {
        return Err(format!(
            "{profile} requires two independent Parano1d RPCs (--noid-rpc and --noid-rpc-2), or pass --single-node-ok"
        ));
    }

    let extra_submit_rpcs = flags.get("submit-rpc").cloned().unwrap_or_default();
    let mut all_urls = Vec::with_capacity(noid_rpcs.len() + extra_submit_rpcs.len());
    all_urls.extend(noid_rpcs.iter().cloned());
    all_urls.extend(extra_submit_rpcs.iter().cloned());

    let net = net(flags)?;
    let explicit_transport = flags.contains_key("transport");

    let mut notes = Vec::new();
    if let Some(note) =
        sol_check_distinct_endpoints("noid", &noid_rpcs, flags.contains_key("noid-rpc2-is-remote"))?
    {
        notes.push(note);
    }

    let (rpc1, _) = sol_open_url(&net, explicit_transport, &noid_rpcs[0])?;
    let rpc2 = match noid_rpcs.get(1) {
        Some(u2) => Some(sol_open_url(&net, explicit_transport, u2)?.0),
        None => None,
    };

    let mut submit_nodes: Vec<(String, Box<dyn IntentSubmitter>)> = Vec::new();
    let mut seen_submit = std::collections::HashSet::new();
    seen_submit.insert(endpoint_dedup_key(&noid_rpcs[0]));
    for u in &extra_submit_rpcs {
        let (sub_rpc, _) = sol_open_url(&net, explicit_transport, u)?;
        if submit && seen_submit.insert(endpoint_dedup_key(u)) {
            submit_nodes.push((redact(u), Box::new(RpcSubmitter(sub_rpc))));
        }
    }
    if submit {
        let (primary_sub_rpc, _) = sol_open_url(&net, explicit_transport, &noid_rpcs[0])?;
        submit_nodes.insert(0, (redact(&noid_rpcs[0]), Box::new(RpcSubmitter(primary_sub_rpc))));
    }

    Ok(SolWalletRpcs {
        rpc1,
        rpc2,
        submit_nodes,
        all_urls,
        notes,
    })
}

fn sol_wallet_cmd(positional: &[String], flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let sub = positional.first().ok_or(USAGE)?.as_str();
    match sub {
        "address" => sol_wallet_address(positional, flags),
        "balance" => sol_wallet_balance(positional, flags),
        "fund" => sol_wallet_step(positional, flags, WalletStep::Fund),
        "recover" => sol_wallet_step(positional, flags, WalletStep::Recover),
        "sweep" => sol_wallet_step(positional, flags, WalletStep::Sweep),
        "export" => sol_wallet_export(positional, flags),
        _ => Err(USAGE.into()),
    }
}

fn sol_wallet_address(positional: &[String], flags: &HashMap<String, Vec<String>>) -> Res<()> {
    check_allowed_flags("sol wallet address", flags, &["swap", "json"])?;
    let swap_path = sol_wallet_swap_path(positional, flags)?;
    let file = load_alice_sol_swap(&swap_path)?;
    let w = file.wallet.as_ref().ok_or("no wallet")?;
    print_json(&serde_json::json!({
        "address": w.address,
        "payout": w.payout,
        "contract_root": file.public.contract_root,
        "alice_noid": file.public.alice_noid,
        "phase": file.phase.as_str(),
        "profile": file.public.sol.profile.as_str(),
    }))
}

fn sol_wallet_pending_record_flags(
    noid_funded_slot: Option<(u32, u64)>,
    tip: u64,
    contract_slot_open: bool,
    fund_rec: Option<&swap_cli::wallet::persist::SendRecord>,
    fund_unspent: bool,
    recover_rec: Option<&swap_cli::wallet::persist::SendRecord>,
    recover_unspent: bool,
    sweep_rec: Option<&swap_cli::wallet::persist::SendRecord>,
    sweep_unspent: bool,
) -> (bool, bool, bool) {
    let fund_pending = fund_rec.is_some_and(|r| {
        (noid_funded_slot.is_none() && !(fund_unspent && tip >= r.final_after_tip()))
            || (fund_unspent && tip < r.final_after_tip())
    });
    let recover_pending = recover_rec
        .is_some_and(|r| recover_unspent || contract_slot_open || tip < r.final_after_tip());
    let sweep_pending = sweep_rec.is_some_and(|r| sweep_unspent || tip < r.final_after_tip());
    (fund_pending, recover_pending, sweep_pending)
}

fn sol_wallet_balance(positional: &[String], flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let val = sol_wallet_balance_json(positional, flags)?;
    print_json(&val)
}

fn sol_wallet_balance_json(
    positional: &[String],
    flags: &HashMap<String, Vec<String>>,
) -> Res<serde_json::Value> {
    check_allowed_flags(
        "sol wallet balance",
        flags,
        &[
            "swap",
            "noid-rpc",
            "noid-rpc-2",
            "noid-rpc2-is-remote",
            "single-node-ok",
            "passphrase-file",
            "passphrase-env",
            "transport",
            "curl-path",
            "rpc-timeout",
            "allow-plain-http",
            "json",
        ],
    )?;
    let swap_path = sol_wallet_swap_path(positional, flags)?;
    let file = load_alice_sol_swap(&swap_path)?;
    let w = file.wallet.as_ref().ok_or("no wallet")?;

    let wallet_addr = if flags.contains_key("passphrase-file") || flags.contains_key("passphrase-env") {
        let pass = sol_passphrase(flags)?;
        let key = file.decrypt_noid_wallet(&pass).map_err(|e| e.to_string())?;
        let addr = key.address();
        drop(key);
        drop(pass);
        addr
    } else {
        Address::parse(&w.address).map_err(|e| format!("wallet.address: {e}"))?
    };

    let rpcs = sol_wallet_open_rpcs(&file, flags, false)?;
    let b = flow::balance_for_address(&file, &wallet_addr, &*rpcs.rpc1)
        .map_err(|e| scrub_urls(&e.to_string(), &rpcs.all_urls))?;

    let second_node_tip = if let Some(rpc2) = rpcs.rpc2.as_deref() {
        let tip2 = swap_cli::wallet::chain::NodeReads::new(rpc2)
            .tip()
            .map_err(|e| format!("second Parano1d RPC (--noid-rpc-2): {}", scrub_urls(&e.to_string(), &rpcs.all_urls)))?;
        if b.tip.abs_diff(tip2) > 2 {
            return Err(format!(
                "dual-RPC Parano1d tip height disagreement: --noid-rpc={} vs --noid-rpc-2={tip2} (diff > 2)",
                b.tip
            ));
        }
        Some(tip2)
    } else {
        None
    };

    let reads1 = swap_cli::wallet::chain::NodeReads::new(&*rpcs.rpc1);
    let digest = file.public.digest();
    let fund_rec = swap_cli::wallet::persist::SendRecord::load(
        &swap_cli::wallet::persist::record_path(&swap_path, swap_cli::wallet::persist::SendKind::Fund),
        &digest,
    )
    .map_err(|e| e.to_string())?;
    let recover_rec = swap_cli::wallet::persist::SendRecord::load(
        &swap_cli::wallet::persist::record_path(&swap_path, swap_cli::wallet::persist::SendKind::Recover),
        &digest,
    )
    .map_err(|e| e.to_string())?;
    let sweep_rec = swap_cli::wallet::persist::SendRecord::load(
        &swap_cli::wallet::persist::record_path(&swap_path, swap_cli::wallet::persist::SendKind::Sweep),
        &digest,
    )
    .map_err(|e| e.to_string())?;

    let tracked_slot = file
        .noid_funded_slot
        .map(|(s, _)| s)
        .or_else(|| fund_rec.as_ref().and_then(|r| r.output_slot));
    let (instances, _) = reads1
        .root_instances_for_slot(&file.public.opening_hex, tracked_slot)
        .map_err(|e| scrub_urls(&e.to_string(), &rpcs.all_urls))?;

    let contract_slot_open = match file.noid_funded_slot {
        Some((slot, cid)) => instances.iter().any(|i| i.slot_index == slot && i.creation_id == cid),
        None => !instances.is_empty(),
    };

    let view_for_records = if fund_rec.is_some() || sweep_rec.is_some() {
        Some(
            reads1
                .slots_by_owner(&wallet_addr)
                .map_err(|e| scrub_urls(&e.to_string(), &rpcs.all_urls))?,
        )
    } else {
        None
    };

    let summarize_send_rec = |rec: &swap_cli::wallet::persist::SendRecord, unspent: bool| {
        serde_json::json!({
            "txid": rec.txid,
            "target": rec.target,
            "amount_micronoid": rec.amount,
            "fee_micronoid": rec.fee,
            "child_height": rec.child_height,
            "anchor_height": rec.anchor_height,
            "last_valid_height": rec.last_valid_height(),
            "final_after_tip": rec.final_after_tip(),
            "all_inputs_unspent": unspent,
        })
    };

    let fund_unspent = fund_rec.as_ref().is_some_and(|r| {
        view_for_records
            .as_ref()
            .is_some_and(|v| swap_cli::wallet::persist::all_unspent(r, &v.plain))
    });
    let recover_unspent = recover_rec
        .as_ref()
        .is_some_and(|r| swap_cli::wallet::persist::instance_unspent(r, &instances));
    let sweep_unspent = sweep_rec.as_ref().is_some_and(|r| {
        view_for_records
            .as_ref()
            .is_some_and(|v| swap_cli::wallet::persist::all_unspent(r, &v.plain))
    });

    let fund_json = fund_rec.as_ref().map(|r| summarize_send_rec(r, fund_unspent));
    let recover_json = recover_rec.as_ref().map(|r| summarize_send_rec(r, recover_unspent));
    let sweep_json = sweep_rec.as_ref().map(|r| summarize_send_rec(r, sweep_unspent));

    let (fund_pending, recover_pending, sweep_pending) = sol_wallet_pending_record_flags(
        file.noid_funded_slot,
        b.tip,
        contract_slot_open,
        fund_rec.as_ref(),
        fund_unspent,
        recover_rec.as_ref(),
        recover_unspent,
        sweep_rec.as_ref(),
        sweep_unspent,
    );

    let deposit_first_seen_tip = if b.covers {
        flow::peek_deposit_first_seen(&swap_path)
    } else {
        None
    };
    let deposit_confirmations = deposit_first_seen_tip
        .map(|first| b.tip.saturating_sub(first))
        .unwrap_or(0);
    let deposit_confirmed = b.covers
        && deposit_first_seen_tip.is_some()
        && deposit_confirmations >= flow::DEPOSIT_CONFIRMATIONS;

    Ok(serde_json::json!({
        "address": b.address,
        "payout": w.payout,
        "contract_root": file.public.contract_root,
        "profile": file.public.sol.profile.as_str(),
        "phase": file.phase.as_str(),
        "tip": b.tip,
        "second_node_tip": second_node_tip,
        "plain_micronoid": b.plain_total,
        "plain_coins": b.plain_coins,
        "native_asset_carriers_not_counted": b.carriers,
        "swap_amount_micronoid": b.amount,
        "funding_fee_reserve_micronoid": b.fee_reserve,
        "needed_micronoid": b.need,
        "deposit_covers": b.covers,
        "deposit_confirmations_required": flow::DEPOSIT_CONFIRMATIONS,
        "deposit_first_seen_tip": deposit_first_seen_tip,
        "deposit_confirmations": deposit_confirmations,
        "deposit_confirmed": deposit_confirmed,
        "contract_instances": instances.len(),
        "contract_funded": !instances.is_empty(),
        "contract_slot_open": contract_slot_open,
        "has_pending_record": fund_pending || recover_pending || sweep_pending,
        "pending_records": {
            "fund": fund_json,
            "recover": recover_json,
            "sweep": sweep_json,
        },
        "warnings": rpcs.notes,
    }))
}

fn sol_wallet_step(
    positional: &[String],
    flags: &HashMap<String, Vec<String>>,
    step: WalletStep,
) -> Res<()> {
    let cmd_name = match step {
        WalletStep::Fund => "sol wallet fund",
        WalletStep::Recover => "sol wallet recover",
        WalletStep::Sweep => "sol wallet sweep",
    };
    check_allowed_flags(
        cmd_name,
        flags,
        &[
            "swap",
            "noid-rpc",
            "noid-rpc-2",
            "noid-rpc2-is-remote",
            "submit-rpc",
            "single-node-ok",
            "submit",
            "dry-run",
            "passphrase-file",
            "passphrase-env",
            "transport",
            "curl-path",
            "rpc-timeout",
            "allow-plain-http",
            "json",
        ],
    )?;

    let submit = flags.contains_key("submit");
    if submit && flags.contains_key("dry-run") {
        return Err("--submit and --dry-run say opposite things; give one (no flag at all is a dry run)".into());
    }
    let swap_path = sol_wallet_swap_path(positional, flags)?;
    let _lock = if submit { Some(lock_swap_file(&swap_path)?) } else { None };
    let file = load_alice_sol_swap(&swap_path)?;
    let rpcs = sol_wallet_open_rpcs(&file, flags, submit)?;

    let pass = sol_passphrase(flags)?;
    let key = file.decrypt_noid_wallet(&pass).map_err(|e| e.to_string())?;
    drop(pass);

    let now = now_unix();
    let reads1 = swap_cli::wallet::chain::NodeReads::new(&*rpcs.rpc1);
    let tip1 = reads1.tip().map_err(|e| scrub_urls(&e.to_string(), &rpcs.all_urls))?;

    // Primary tip header freshness (`MAX_NOID_TIP_LAG_S`) enforced fail-closed across Fund, Recover,
    // and Sweep so `Next::Rebuild` on a stale single-node `--noid-rpc` is always blocked cleanly.
    if let Some(why) = swap_cli::engine::noid_tip_time_blocker(reads1.tip_time(tip1), now) {
        return Err(format!("Parano1d RPC (--noid-rpc): {why}"));
    }

    // Dual-node consensus & freshness check when `--noid-rpc-2` is configured (mandatory on `sol-mainnet`).
    if let Some(rpc2) = rpcs.rpc2.as_deref() {
        let reads2 = swap_cli::wallet::chain::NodeReads::new(rpc2);
        let tip2 = reads2
            .tip()
            .map_err(|e| format!("second Parano1d RPC (--noid-rpc-2): {}", scrub_urls(&e.to_string(), &rpcs.all_urls)))?;
        if tip1.abs_diff(tip2) > 2 {
            return Err(format!(
                "dual-RPC Parano1d tip height disagreement: --noid-rpc={tip1} vs --noid-rpc-2={tip2} (diff > 2)"
            ));
        }
        let anchor1 = reads1
            .epoch_anchor()
            .map_err(|e| scrub_urls(&e.to_string(), &rpcs.all_urls))?;
        let anchor2 = reads2
            .epoch_anchor()
            .map_err(|e| format!("second Parano1d RPC (--noid-rpc-2): {}", scrub_urls(&e.to_string(), &rpcs.all_urls)))?;
        if anchor1 != anchor2 {
            return Err(
                "dual-RPC Parano1d epoch_anchor disagreement between --noid-rpc and --noid-rpc-2"
                    .into(),
            );
        }
        if let Some(why) = swap_cli::engine::noid_tip_time_blocker(reads2.tip_time(tip2), now) {
            return Err(format!("second Parano1d RPC (--noid-rpc-2): {why}"));
        }
    }

    if submit {
        eprintln!(
            "SUBMITTING from the Solana swap's Parano1d wallet to {} node(s): {}",
            rpcs.submit_nodes.len(),
            rpcs.submit_nodes
                .iter()
                .map(|(n, _)| n.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        );
    }

    let refs: Vec<(&str, &dyn IntentSubmitter)> = rpcs
        .submit_nodes
        .iter()
        .map(|(n, s)| (n.as_str(), s.as_ref()))
        .collect();
    let env = FlowEnv {
        swap_path: &swap_path,
        file: &file,
        key: &key,
        rpc: &*rpcs.rpc1,
        nodes: &refs,
        submit,
        now,
    };
    let mut report = match step {
        WalletStep::Fund => flow::fund(&env),
        WalletStep::Recover => {
            let fee = flow::recovery_fee(&file, &reads1)
                .map_err(|e| scrub_urls(&e.to_string(), &rpcs.all_urls))?;
            flow::recover(&env, fee)
        }
        WalletStep::Sweep => flow::sweep(&env),
    }
    .map_err(|e| scrub_urls(&e.to_string(), &rpcs.all_urls))?;
    drop(key);

    report.notes.extend(rpcs.notes);
    print_json(&report.to_json())?;
    match report.outcome {
        Outcome::MaybeSent => Err(
            "the transaction MAY HAVE BEEN SENT: do not build another; run the same command again to send the same bytes"
                .into(),
        ),
        Outcome::NotSent => Err("the transaction was not sent".into()),
        _ => Ok(()),
    }
}

fn sol_wallet_export(positional: &[String], flags: &HashMap<String, Vec<String>>) -> Res<()> {
    check_allowed_flags(
        "sol wallet export",
        flags,
        &[
            "swap",
            "i-understand-this-is-the-key",
            "passphrase-file",
            "passphrase-env",
            "json",
        ],
    )?;
    if !flags.contains_key("i-understand-this-is-the-key") {
        return Err("`sol wallet export` prints the Parano1d wallet's master secret: whoever holds it can spend what is in the wallet. Add --i-understand-this-is-the-key to print it once, on stdout, and keep it off screens, logs and shared files".into());
    }
    let swap_path = sol_wallet_swap_path(positional, flags)?;
    let file = load_alice_sol_swap(&swap_path)?;
    let pass = sol_passphrase(flags)?;
    let e = flow::export(&file, &pass).map_err(|e| e.to_string())?;
    drop(pass);
    eprintln!("WARNING: the next lines hold the Parano1d wallet's master secret. Whoever has it can spend the wallet. Write it down offline; do not paste it anywhere.");
    eprintln!(
        "To use the wallet without this tool: start a FRESH stock-wallet data folder and run `parano1d --import-wallet-secret` with the master secret; the first address the wallet shows is {}. The opening below is what a contract call needs (`contract call` takes the opening from the object file); keep it with the secret.",
        e.address
    );
    print_json(&serde_json::json!({
        "address": e.address,
        "payout": file.wallet.as_ref().and_then(|w| w.payout.as_deref()),
        "master_secret": e.master_secret_hex.as_str(),
        "contract_opening_hex": e.opening_hex,
    }))
}

fn sol_secret_cmd(positional: &[String], flags: &HashMap<String, Vec<String>>) -> Res<()> {
    use std::io::Write as _;
    check_allowed_flags(
        "sol secret",
        flags,
        &["swap", "passphrase-file", "passphrase-env"],
    )?;
    // MEDIUM-4: refuse terminal AND regular-file stdout!
    check_stdout_not_terminal_or_file("sol secret")?;
    let swap_path = match flags.get("swap").and_then(|v| v.first()) {
        Some(p) => PathBuf::from(p),
        None => PathBuf::from(positional.first().ok_or(USAGE)?),
    };
    let pass = sol_passphrase(flags)?;
    let file = swap_cli::sol_swapfile::SolSwapFile::load(&swap_path).map_err(|e| e.to_string())?;
    let secret = file.decrypt_secret(&pass).map_err(|e| e.to_string())?;
    // MEDIUM-4: wrap hex::encode in Zeroizing before formatting output line.
    let hex_secret = zeroize::Zeroizing::new(hex::encode(secret.bytes()));
    let line = zeroize::Zeroizing::new(format!("{}\n", hex_secret.as_str()));
    let mut out = std::io::stdout().lock();
    out.write_all(line.as_bytes()).and_then(|()| out.flush()).map_err(|e| format!("stdout: {e}"))
}

fn sol_intent_cmd(positional: &[String], flags: &HashMap<String, Vec<String>>) -> Res<()> {
    let sub = positional.first().ok_or(USAGE)?.as_str();
    match sub {
        "set" => {
            check_allowed_flags(
                "sol intent set",
                flags,
                &["swap", "kind", "lock-id", "escrow-pda", "timelock", "signature"],
            )?;
            let swap_path = PathBuf::from(flag(flags, "swap")?);
            let _lock = lock_swap_file(&swap_path)?;
            let mut file = swap_cli::sol_swapfile::SolSwapFile::load(&swap_path).map_err(|e| e.to_string())?;
            let kind = flag(flags, "kind")?.to_string();
            let lock_id_hex = flag(flags, "lock-id")?.to_string();
            let escrow_pda = flag(flags, "escrow-pda")?.to_string();
            let timelock = sol_flag_i64(flags, "timelock")?;
            let tx_signature = flags.get("signature").and_then(|v| v.first()).cloned();
            let intent = swap_cli::sol_swapfile::SolPendingIntent {
                kind,
                lock_id_hex,
                escrow_pda,
                timelock,
                created_at: now_unix(),
                tx_signature,
            };
            file.set_pending_intent(intent).map_err(|e| e.to_string())?;
            file.save(&swap_path).map_err(|e| e.to_string())?;
            print_json(&serde_json::json!({
                "swap": swap_path.display().to_string(),
                "pending_intent": file.pending_intent,
            }))
        }
        "clear" => {
            check_allowed_flags("sol intent clear", flags, &["swap", "force"])?;
            let swap_path = PathBuf::from(flag(flags, "swap")?);
            let _lock = lock_swap_file(&swap_path)?;
            let mut file = swap_cli::sol_swapfile::SolSwapFile::load(&swap_path).map_err(|e| e.to_string())?;
            // HIGH-9: refuse dropping an active `lock_sol` or `reveal_sol` intent unless `--force` is passed.
            if let Some(intent) = &file.pending_intent {
                if matches!(intent.kind.as_str(), "lock_sol" | "reveal_sol")
                    && !flags.contains_key("force")
                {
                    return Err(format!(
                        "refusing to clear active {:?} pending intent without --force: wait for chain confirmation via `swap-cli sol tick --write`, or pass --force only after verifying on-chain that the transaction was never broadcast (clearing an in-flight lock_sol risks double-locking)",
                        intent.kind
                    ));
                }
            }
            file.clear_pending_intent();
            file.save(&swap_path).map_err(|e| e.to_string())?;
            print_json(&serde_json::json!({
                "swap": swap_path.display().to_string(),
                "pending_intent": file.pending_intent,
            }))
        }
        _ => Err(USAGE.into()),
    }
}

/// MEDIUM-8: `swap-cli sol selftest --swap FILE [--call-height H | --noid-rpc URL]`.
/// Proves and verifies a throwaway Parano1d `HashTimeLockV2` claim via client R and persists the
/// build-bound record into Bob's Solana swap file (required before `LockSol` on Mainnet & Devnet).
fn sol_selftest_cmd(flags: &HashMap<String, Vec<String>>) -> Res<()> {
    check_allowed_flags(
        "sol selftest",
        flags,
        &[
            "swap",
            "call-height",
            "noid-rpc",
            "transport",
            "curl-path",
            "rpc-timeout",
            "allow-plain-http",
        ],
    )?;
    let swap_path = PathBuf::from(flag(flags, "swap")?);
    let _lock = lock_swap_file(&swap_path)?;
    let mut file = swap_cli::sol_swapfile::SolSwapFile::load(&swap_path).map_err(|e| e.to_string())?;
    if file.role != Role::Bob {
        return Err("`sol selftest` is for Bob's Solana swap file only".into());
    }
    if flags.contains_key("call-height") && flags.contains_key("noid-rpc") {
        return Err("sol selftest: give at most one of --call-height or --noid-rpc, not both".into());
    }
    let call_height = if let Some(h) = flags.get("call-height").and_then(|v| v.first()) {
        h.replace('_', "")
            .parse::<u64>()
            .map_err(|e| format!("--call-height: {e}"))?
    } else if flags.contains_key("noid-rpc") {
        let mut net = net(flags)?;
        if !flags.contains_key("transport")
            && flags
                .get("noid-rpc")
                .is_some_and(|urls| urls.iter().any(|u| u.trim().to_ascii_lowercase().starts_with("https://")))
        {
            net.curl = true;
        }
        let ((rpc, _label), _second, _notes) = chain_source(flags, "noid", &net)?;
        let tip_val = rpc
            .call("paranoid_blockCount", serde_json::json!([]))
            .map_err(|e| format!("parano1d watcher: {e}"))?;
        let tip: u64 = serde_json::from_value(tip_val)
            .map_err(|e| format!("parano1d watcher: decode: paranoid_blockCount: {e}"))?;
        tip.checked_add(1)
            .ok_or_else(|| "parano1d watcher: decode: paranoid_blockCount: height overflows u64".to_string())?
    } else {
        file.public.deadline_height.saturating_sub(1)
    };

    // Clear earlier record and persist BEFORE proving (mirroring REVIEW-7 R7-2).
    if file.clear_client_r_selftest() {
        file.save(&swap_path)
            .map_err(|e| format!("could not clear earlier self-test record before proving: {e}"))?;
    }

    let rec = swap_cli::client::raw::sol_client_r_selftest(call_height, now_unix(), &file.public)
        .map_err(|e| format!("client R self-test FAILED, so Bob must not lock Solana: {e}"))?;
    file.record_client_r_selftest(rec.clone()).map_err(|e| e.to_string())?;
    file.save(&swap_path).map_err(|e| e.to_string())?;

    print_json(&serde_json::json!({
        "client_r_selftest": "passed",
        "auth_version": rec.auth_version,
        "call_height": rec.call_height,
        "proof_ms": rec.proof_ms,
        "build_id": rec.build_id,
        "recorded_in": swap_path.display().to_string(),
    }))
}

/// LOW-5: Withhold spend-action parameters (`lock_id_hex`, `timelock`, etc.) on read-only
/// `sol tick` (without `--write`), matching ETH `tick` REVIEW-3 F3.
fn sol_printable_action(
    action: &swap_cli::sol_engine::SolAction,
    write: bool,
) -> Res<serde_json::Value> {
    use swap_cli::sol_engine::SolAction;
    if !write {
        let withheld_kind = match action {
            SolAction::LockSol { .. } => Some("lock_sol"),
            SolAction::RevealSol { .. } => Some("reveal_sol"),
            SolAction::RefundSol { .. } => Some("refund_sol"),
            SolAction::CloseSol { .. } => Some("close_sol"),
            _ => None,
        };
        if let Some(kind) = withheld_kind {
            return Ok(serde_json::json!({
                "kind": kind,
                "parameters": "withheld",
                "note": "a read-only `sol tick` records nothing; pass --write to persist state and print spend parameters",
            }));
        }
    }
    serde_json::to_value(action).map_err(|e| e.to_string())
}

fn load_sol_noid_fixture(
    path: &str,
    file: &swap_cli::sol_swapfile::SolSwapFile,
    closed_by: Option<&str>,
    skip_mempool_scan: bool,
) -> Res<NoidObservation> {
    let raw = read_json_file(path)?;
    if raw.get("calls").is_some() {
        let rpc = FixtureRpc::from_file(Path::new(path)).map_err(|e| e.to_string())?;
        NoidWatcher::new(&rpc, file.public.opening_hex.clone())
            .with_agreed_amount(file.public.amount_micronoid)
            .with_tracked_slot(
                file.noid_funded_slot.map(|(s, _)| s),
                file.noid_funded_final,
            )
            .with_skip_mempool_scan(skip_mempool_scan)
            .observe(closed_by)
            .map_err(|e| format!("parano1d watcher: {e}"))
    } else {
        let obs: NoidObservation =
            serde_json::from_value(raw).map_err(|e| format!("--noid-fixture {path}: {e}"))?;
        if let Some(cb) = closed_by {
            match &obs.confirmed_tx {
                Some(tx) if tx.txid.eq_ignore_ascii_case(cb) => {}
                Some(tx) => {
                    return Err(format!(
                        "--closed-by {cb} conflicts with confirmed_tx.txid {} in --noid-fixture {path}",
                        tx.txid
                    ));
                }
                None => {
                    return Err(format!(
                        "--closed-by {cb} requires a recorded Parano1d RPC fixture ({{\"calls\": [...]}}) or a fixture with matching confirmed_tx"
                    ));
                }
            }
        }
        Ok(obs)
    }
}

/// Open a live JSON-RPC endpoint for `sol tick` / `sol claim`.
/// Validates URL syntax/authority/port/no-credentials via `HttpUrl::parse_web` and enforces
/// `check_plain_http` before constructing any transport, rejects control characters,
/// and auto-selects `curl` for `https://` when `--transport` was not explicitly specified.
fn sol_open_url(net: &Net, explicit_transport: bool, url: &str) -> Res<Source> {
    if url.bytes().any(|b| b < 0x20 || b == 0x7f) || url.trim().bytes().any(|b| b <= 0x20 || b == 0x7f) {
        return Err(format!("{}: url contains whitespace or control bytes", redact(url)));
    }
    let trimmed = url.trim();
    let urls = [url.to_string(), trimmed.to_string()];
    swap_cli::watch::http::HttpUrl::parse_web(trimmed)
        .map_err(|e| scrub_urls(&e.to_string(), &urls))?;
    check_plain_http(net, trimmed)?;
    let lower = trimmed.to_ascii_lowercase();
    let use_curl = net.curl || (!explicit_transport && lower.starts_with("https://"));
    let via = if use_curl { "curl" } else { "tcp" };
    let rpc: Box<dyn JsonRpc> = if use_curl {
        Box::new(ExecJsonRpc::new(trimmed, net.curl_path.as_deref()).with_timeout(net.timeout))
    } else {
        Box::new(
            HttpJsonRpc::new(trimmed)
                .map_err(|e| scrub_urls(&e.to_string(), &urls))?
                .with_timeout(net.timeout),
        )
    };
    Ok((rpc, format!("{via} {}", redact(trimmed))))
}

/// Enforce distinct primary/secondary live RPC endpoints for Solana swaps:
/// - Reuses `check_distinct_endpoints` (normalizing case, default ports, trailing slashes,
///   paths, queries, credentials, and loopback variants so identical origins are always refused).
/// - Additionally refuses two URLs resolving to the SAME non-loopback host (even across different
///   ports or schemes), so a single remote host can never masquerade as two independent RPC providers.
fn sol_check_distinct_endpoints(kind: &str, urls: &[String], declared_remote: bool) -> Res<Option<String>> {
    let note = check_distinct_endpoints(kind, urls, declared_remote)?;
    if let [first, second] = urls {
        if let (Some(a), Some(b)) = (normalize_endpoint(first), normalize_endpoint(second)) {
            if a.host == b.host && a.host != "localhost" {
                return Err(format!(
                    "--{kind}-rpc: the second node must be on a different host (both point to {}; use two independent RPC providers)",
                    a.host
                ));
            }
        }
    }
    Ok(note)
}

/// Hard CLI gate for `SolMainnet`: mainnet NEVER permits `--single-node-ok` or missing secondary
/// Parano1d / Solana sources.
fn validate_sol_tick_profile_sources(
    profile: swap_cli::sol_params::SolProfileName,
    single_node_ok: bool,
    noid_count: usize,
    sol_count: usize,
) -> Res<()> {
    if profile == swap_cli::sol_params::SolProfileName::SolMainnet {
        if single_node_ok {
            return Err(
                "sol-mainnet forbids --single-node-ok: two independent Parano1d RPCs and two independent Solana RPCs are mandatory on mainnet"
                    .into(),
            );
        }
        if noid_count < 2 {
            return Err(
                "sol-mainnet requires two independent Parano1d sources (--noid-rpc and --noid-rpc-2)"
                    .into(),
            );
        }
        if sol_count < 2 {
            return Err(
                "sol-mainnet requires two independent Solana sources (--sol-rpc and --sol-rpc-2)"
                    .into(),
            );
        }
    }
    Ok(())
}

/// Validate and normalize `--sol-genesis-hash BASE58` before any network call.
/// Strictly forbidden on `SolMainnet` (`MAINNET_GENESIS_HASH` is immutable/pinned).
fn parse_sol_genesis_hash_override(
    flags: &HashMap<String, Vec<String>>,
    profile: swap_cli::sol_params::SolProfileName,
) -> Res<Option<String>> {
    match flags.get("sol-genesis-hash") {
        None => Ok(None),
        Some(vals) => {
            if vals.len() > 1 {
                return Err("give at most one --sol-genesis-hash".into());
            }
            if profile == swap_cli::sol_params::SolProfileName::SolMainnet {
                return Err(
                    "--sol-genesis-hash is forbidden on sol-mainnet: Mainnet genesis hash is strictly pinned"
                        .into(),
                );
            }
            let pk = sol_htlc::decode_base58_32(&vals[0])
                .map_err(|_| "--sol-genesis-hash: invalid Base58 pubkey".to_string())?;
            let normalized = sol_htlc::encode_base58_32(&pk).as_str().to_string();
            if normalized == swap_cli::sol_params::MAINNET_GENESIS_HASH {
                return Err(
                    "--sol-genesis-hash cannot be set to MAINNET_GENESIS_HASH on non-mainnet profiles (use sol-mainnet)"
                        .into(),
                );
            }
            Ok(Some(normalized))
        }
    }
}

/// Collect up to 2 RPC URLs from `--<primary>` (repeated up to twice) and optional `--<secondary>`.
fn collect_sol_pair_urls(
    flags: &HashMap<String, Vec<String>>,
    primary_key: &str,
    secondary_key: &str,
) -> Res<Vec<String>> {
    let mut urls = flags.get(primary_key).cloned().unwrap_or_default();
    let second = flags.get(secondary_key).cloned().unwrap_or_default();
    if second.len() > 1 {
        return Err(format!("give at most one --{secondary_key}"));
    }
    if !second.is_empty() && urls.is_empty() {
        return Err(format!("--{secondary_key} requires --{primary_key}"));
    }
    if !second.is_empty() && urls.len() > 1 {
        return Err(format!(
            "at most two URLs are supported (give --{primary_key} and --{secondary_key})"
        ));
    }
    urls.extend(second);
    if urls.len() > 2 {
        return Err(format!(
            "at most two URLs are supported (--{primary_key} and --{secondary_key})"
        ));
    }
    Ok(urls)
}

/// Collect up to 2 fixture paths from `--<primary>` and optional `--<secondary>`.
fn collect_sol_pair_fixtures(
    flags: &HashMap<String, Vec<String>>,
    primary_key: &str,
    secondary_key: Option<&str>,
) -> Res<Vec<String>> {
    let mut files = flags.get(primary_key).cloned().unwrap_or_default();
    if let Some(sec_key) = secondary_key {
        let second = flags.get(sec_key).cloned().unwrap_or_default();
        if second.len() > 1 {
            return Err(format!("give at most one --{sec_key}"));
        }
        if !second.is_empty() && files.is_empty() {
            return Err(format!("--{sec_key} requires --{primary_key}"));
        }
        if !second.is_empty() && files.len() > 1 {
            return Err(format!(
                "at most two fixture files are supported (--{primary_key} and --{sec_key})"
            ));
        }
        files.extend(second);
    }
    if files.len() > 2 {
        return Err(format!("at most two --{primary_key} files are supported"));
    }
    Ok(files)
}

fn sol_tick_cmd(flags: &HashMap<String, Vec<String>>) -> Res<()> {
    check_allowed_flags(
        "sol tick",
        flags,
        &[
            "swap",
            "noid-fixture",
            "noid-rpc",
            "noid-rpc-2",
            "noid-rpc2-is-remote",
            "sol-fixture",
            "sol-fixture-2",
            "sol-genesis-hash",
            "sol-rpc",
            "sol-rpc-2",
            "sol-rpc2-is-remote",
            "lock-id",
            "escrow-pda",
            "vault-pda",
            "receiver-ta",
            "sender-ta",
            "closed-by",
            "single-node-ok",
            "write",
            "now",
            "transport",
            "curl-path",
            "rpc-timeout",
            "allow-plain-http",
        ],
    )?;
    let swap_path = PathBuf::from(flag(flags, "swap")?);
    let write = flags.contains_key("write");
    // HIGH-8: Acquire exclusive swap-file lock whenever persisting via `--write`.
    let _lock = if write { Some(lock_swap_file(&swap_path)?) } else { None };
    let mut file = swap_cli::sol_swapfile::SolSwapFile::load(&swap_path).map_err(|e| e.to_string())?;

    let decode_b58 = |s: &str, name: &str| -> Res<[u8; 32]> {
        sol_htlc::decode_base58_32(s).map_err(|_| format!("{name}: invalid Base58 pubkey"))
    };
    let sol_genesis_override =
        parse_sol_genesis_hash_override(flags, file.public.sol.profile)?;

    // HIGH-5: Optional `--closed-by TXID` passed to `NoidWatcher::observe(closed_by)`.
    let closed_by = match flags.get("closed-by").and_then(|v| v.first()) {
        Some(tx) => Some(normalize_txid(tx)?),
        None => None,
    };

    let single_node_ok = flags.contains_key("single-node-ok");

    // Collect & mutually-exclude Parano1d and Solana sources BEFORE any network call.
    let noid_fixtures = collect_sol_pair_fixtures(flags, "noid-fixture", None)?;
    let noid_rpcs = collect_sol_pair_urls(flags, "noid-rpc", "noid-rpc-2")?;
    if noid_fixtures.is_empty() == noid_rpcs.is_empty() {
        return Err("give exactly one of --noid-fixture FILE or --noid-rpc URL".into());
    }

    let sol_fixtures = collect_sol_pair_fixtures(flags, "sol-fixture", Some("sol-fixture-2"))?;
    let sol_rpcs = collect_sol_pair_urls(flags, "sol-rpc", "sol-rpc-2")?;
    if sol_fixtures.is_empty() == sol_rpcs.is_empty() {
        return Err("give exactly one of --sol-fixture FILE or --sol-rpc URL".into());
    }

    // REVIEW-2 F12: `--now` rewrites observation stamps for deterministic fixture replay ONLY.
    let any_live_rpc = !noid_rpcs.is_empty() || !sol_rpcs.is_empty();
    let fixed_now = match flags.get("now").and_then(|v| v.first()) {
        Some(t) => {
            if any_live_rpc {
                return Err(
                    "--now is for recorded fixtures only: it is refused together with --noid-rpc or --sol-rpc (it would disable the staleness check on a live node)"
                        .into(),
                );
            }
            Some(t.replace('_', "").parse::<u64>().map_err(|e| format!("--now: {e}"))?)
        }
        None => None,
    };

    let noid_count = noid_fixtures.len().max(noid_rpcs.len());
    let sol_count = sol_fixtures.len().max(sol_rpcs.len());
    validate_sol_tick_profile_sources(file.public.sol.profile, single_node_ok, noid_count, sol_count)?;

    let net = net(flags)?;
    let explicit_transport = flags.contains_key("transport");
    let mut source_notes = Vec::new();

    // Validate & open ALL endpoints/fixtures before making any RPC calls on either chain.
    let (noid_live, noid_src_1, noid_src_2) = if !noid_rpcs.is_empty() {
        source_notes.extend(sol_check_distinct_endpoints(
            "noid",
            &noid_rpcs,
            flags.contains_key("noid-rpc2-is-remote"),
        )?);
        let (r1, l1) = sol_open_url(&net, explicit_transport, &noid_rpcs[0])?;
        let (r2, l2) = match noid_rpcs.get(1) {
            Some(u) => {
                let (r, l) = sol_open_url(&net, explicit_transport, u)?;
                (Some(r), Some(l))
            }
            None => (None, None),
        };
        (Some((r1, r2)), l1, l2)
    } else {
        if noid_fixtures.len() == 2 {
            check_distinct_fixtures("noid", &noid_fixtures)?;
        }
        (
            None,
            format!("fixture {}", noid_fixtures[0]),
            noid_fixtures.get(1).map(|f| format!("fixture {f}")),
        )
    };

    let (sol_rpc_1, sol_rpc_2, sol_src_1, sol_src_2): (
        Box<dyn JsonRpc>,
        Option<Box<dyn JsonRpc>>,
        String,
        Option<String>,
    ) = if !sol_rpcs.is_empty() {
        source_notes.extend(sol_check_distinct_endpoints(
            "sol",
            &sol_rpcs,
            flags.contains_key("sol-rpc2-is-remote"),
        )?);
        let (r1, l1) = sol_open_url(&net, explicit_transport, &sol_rpcs[0])?;
        let (r2, l2) = match sol_rpcs.get(1) {
            Some(u) => {
                let (r, l) = sol_open_url(&net, explicit_transport, u)?;
                (Some(r), Some(l))
            }
            None => (None, None),
        };
        (r1, r2, l1, l2)
    } else {
        if sol_fixtures.len() == 2 {
            check_distinct_fixtures("sol", &sol_fixtures)?;
        }
        let r1: Box<dyn JsonRpc> =
            Box::new(FixtureRpc::from_file(Path::new(&sol_fixtures[0])).map_err(|e| e.to_string())?);
        let r2: Option<Box<dyn JsonRpc>> = match sol_fixtures.get(1) {
            Some(f2) => Some(Box::new(
                FixtureRpc::from_file(Path::new(f2)).map_err(|e| e.to_string())?,
            )),
            None => None,
        };
        (
            r1,
            r2,
            format!("fixture {}", sol_fixtures[0]),
            sol_fixtures.get(1).map(|f| format!("fixture {f}")),
        )
    };

    // Poll Parano1d (live HTTP/HTTPS RPC with primary failover, or fixture).
    let mut noid_obs = if let Some((r1, r2)) = noid_live {
        let observe_node = |rpc: &dyn JsonRpc, skip_mempool: bool, tracked: Option<&str>| {
            NoidWatcher::new(rpc, file.public.opening_hex.clone())
                .with_agreed_amount(file.public.amount_micronoid)
                .with_tracked_slot(file.noid_funded_slot.map(|(s, _)| s), file.noid_funded_final)
                .with_skip_mempool_scan(skip_mempool)
                .observe(tracked)
        };
        match observe_node(&*r1, false, closed_by.as_deref()) {
            Ok(mut obs) => {
                if let Some(rpc2) = r2 {
                    match observe_node(&*rpc2, true, None) {
                        Ok(obs2) => obs.second = Some(Box::new(obs2)),
                        Err(e) => {
                            let scrubbed = scrub_urls(&e.to_string(), &noid_rpcs);
                            obs.second_error = Some(format!("parano1d watcher (second node): {scrubbed}"));
                        }
                    }
                    obs.second_label = noid_rpcs.get(1).map(|u| redact(u));
                }
                obs.single_node_ok = single_node_ok;
                obs
            }
            Err(e1) => {
                let e1_msg = scrub_urls(&e1.to_string(), &noid_rpcs);
                let Some(rpc2) = r2 else {
                    return Err(format!("parano1d watcher: {e1_msg}"));
                };
                match observe_node(&*rpc2, false, closed_by.as_deref()) {
                    Ok(mut obs) => {
                        obs.second = None;
                        obs.second_error = Some(format!("primary Parano1d RPC failed: {e1_msg}"));
                        obs.second_label = None;
                        obs.single_node_ok = false;
                        obs
                    }
                    Err(e2) => {
                        let e2_msg = scrub_urls(&e2.to_string(), &noid_rpcs);
                        return Err(format!(
                            "both Parano1d RPCs failed: primary=({e1_msg}); second=({e2_msg})"
                        ));
                    }
                }
            }
        }
    } else {
        let mut obs = load_sol_noid_fixture(&noid_fixtures[0], &file, closed_by.as_deref(), false)?;
        if noid_fixtures.len() == 2 {
            match load_sol_noid_fixture(&noid_fixtures[1], &file, closed_by.as_deref(), true) {
                Ok(obs2) => obs.second = Some(Box::new(obs2)),
                Err(e) => obs.second_error = Some(e),
            }
        }
        obs.single_node_ok = single_node_ok;
        obs
    };

    if let Some(t) = fixed_now {
        noid_obs.observed_at = Some(t);
        if let Some(s2) = noid_obs.second.as_mut() {
            s2.observed_at = Some(t);
        }
    }

    let opt_b58 = |key: &str| -> Res<Option<[u8; 32]>> {
        match flags.get(key).and_then(|v| v.first()) {
            Some(s) => Ok(Some(decode_b58(s, key)?)),
            None => Ok(None),
        }
    };

    let program_id = decode_b58(&file.public.sol.program_id, "sol.program_id")?;
    let mint = decode_b58(&file.public.sol.mint, "sol.mint")?;
    let alice_receiver = decode_b58(&file.public.sol.alice_receiver, "sol.alice_receiver")?;
    let bob_sender = decode_b58(&file.public.sol.bob_sender, "sol.bob_sender")?;

    // CRITICAL-2, HIGH-1, HIGH-8: Strict conflict checks against persisted state AND canonical PDA/ATA derivation!
    // Exception (`HIGH-1`): when `observed_lock_id` is None, `public.sol.timelock` is None, and the file only holds
    // an unconfirmed `lock_sol` intent for some `(L1, T1)`, an explicit `--lock-id L2` / `--escrow-pda E2` may
    // supersede it so Bob can still record a matching `(L2, T2)` lock (and reveal secret) without `file.save()` failing.
    let can_supersede_lock_intent = file.observed_lock_id.is_none()
        && file.public.sol.timelock.is_none()
        && file
            .pending_intent
            .as_ref()
            .is_some_and(|i| i.kind == "lock_sol");
    let pending_lid = match &file.pending_intent {
        Some(i) => Some(parse_hex32(&i.lock_id_hex).map_err(|e| format!("pending_intent.lock_id_hex: {e}"))?),
        None => None,
    };
    let obs_lid = match &file.observed_lock_id {
        Some(h) => Some(parse_hex32(h).map_err(|e| format!("observed_lock_id: {e}"))?),
        None => None,
    };
    let flag_lid = match flags.get("lock-id").and_then(|v| v.first()) {
        Some(h) => {
            let parsed = parse_hex32(h).map_err(|e| format!("--lock-id: {e}"))?;
            if !can_supersede_lock_intent {
                if let Some(pl) = pending_lid {
                    if parsed != pl {
                        return Err("--lock-id conflicts with swap file's pending_intent.lock_id_hex".into());
                    }
                }
            }
            if let Some(ol) = obs_lid {
                if parsed != ol {
                    return Err("--lock-id conflicts with swap file's observed_lock_id".into());
                }
            }
            Some(parsed)
        }
        None => None,
    };
    let flag_escrow_input = opt_b58("escrow-pda")?;
    let pending_escrow = match &file.pending_intent {
        Some(i) => Some(decode_b58(&i.escrow_pda, "pending_intent.escrow_pda")?),
        None => None,
    };
    let obs_escrow = match &file.observed_escrow_pda {
        Some(s) => Some(decode_b58(s, "observed_escrow_pda")?),
        None => None,
    };
    let expected_lock_id = flag_lid
        .or_else(|| {
            if can_supersede_lock_intent
                && flag_escrow_input.is_some_and(|pk| Some(pk) != pending_escrow)
            {
                None
            } else {
                pending_lid
            }
        })
        .or(obs_lid);

    // Derive canonical escrow_pda deterministically whenever lock_id is known (`CRITICAL-2`, `HIGH-1`).
    let canonical_escrow = match expected_lock_id {
        Some(lid) => Some(
            sol_htlc::crypto::find_program_address(
                &[sol_htlc::constants::ESCROW_PDA_SEED, &lid],
                &program_id,
            )
            .ok_or("failed to derive canonical escrow_pda")?
            .0,
        ),
        None => None,
    };
    let flag_escrow = match flag_escrow_input {
        Some(pk) => {
            if let Some(ce) = canonical_escrow {
                if pk != ce {
                    return Err(format!(
                        "--escrow-pda disagrees with canonical escrow PDA {}",
                        sol_htlc::encode_base58_32(&ce)
                    ));
                }
            }
            if !can_supersede_lock_intent {
                if let Some(pe) = pending_escrow {
                    if pk != pe {
                        return Err("--escrow-pda conflicts with swap file's pending_intent.escrow_pda".into());
                    }
                }
            }
            if let Some(oe) = obs_escrow {
                if pk != oe {
                    return Err("--escrow-pda conflicts with swap file's observed_escrow_pda".into());
                }
            }
            Some(pk)
        }
        None => None,
    };
    let escrow_pda = flag_escrow.or(canonical_escrow).or(pending_escrow).or(obs_escrow);

    // Canonical SPL accounts (`vault_pda`, `receiver_ta`, `sender_ta`) — `HIGH-1` & `HIGH-8`.
    let (vault_pda, receiver_ta, sender_ta) = if mint == sol_htlc::constants::NATIVE_SOL_MINT {
        if flags.contains_key("vault-pda")
            || flags.contains_key("receiver-ta")
            || flags.contains_key("sender-ta")
        {
            return Err(
                "--vault-pda, --receiver-ta, and --sender-ta are only valid for SPL token swaps, not native SOL"
                    .into(),
            );
        }
        (None, None, None)
    } else {
        let canonical_vault = match expected_lock_id {
            Some(lid) => Some(
                sol_htlc::crypto::find_program_address(
                    &[sol_htlc::constants::VAULT_PDA_SEED, &lid],
                    &program_id,
                )
                .ok_or("failed to derive canonical vault_pda")?
                .0,
            ),
            None => None,
        };
        let flag_vault = match opt_b58("vault-pda")? {
            Some(pk) => {
                if let Some(cv) = canonical_vault {
                    if pk != cv {
                        return Err(format!(
                            "--vault-pda disagrees with canonical vault PDA {}",
                            sol_htlc::encode_base58_32(&cv)
                        ));
                    }
                }
                Some(pk)
            }
            None => None,
        };
        let vault = flag_vault.or(canonical_vault);

        let canonical_rta = sol_htlc::crypto::find_associated_token_address(&alice_receiver, &mint)
            .ok_or("failed to derive canonical receiver ATA")?
            .0;
        if let Some(pk) = opt_b58("receiver-ta")? {
            if pk != canonical_rta {
                return Err(format!(
                    "--receiver-ta disagrees with canonical receiver ATA {}",
                    sol_htlc::encode_base58_32(&canonical_rta)
                ));
            }
        }
        let canonical_sta = sol_htlc::crypto::find_associated_token_address(&bob_sender, &mint)
            .ok_or("failed to derive canonical sender ATA")?
            .0;
        if let Some(pk) = opt_b58("sender-ta")? {
            if pk != canonical_sta {
                return Err(format!(
                    "--sender-ta disagrees with canonical sender ATA {}",
                    sol_htlc::encode_base58_32(&canonical_sta)
                ));
            }
        }
        (vault, Some(canonical_rta), Some(canonical_sta))
    };

    let query = swap_cli::watch::sol::SolWatchQuery {
        program_id,
        mint,
        receiver: alice_receiver,
        expected_lock_id,
        escrow_pda,
        vault_pda,
        receiver_ta,
        sender_ta,
    };

    let (mut sol_obs, now) = match fixed_now {
        Some(t) => {
            let obs = swap_cli::watch::sol::poll_sol_dual(
                sol_rpc_1.as_ref(),
                sol_rpc_2.as_deref(),
                &query,
                t,
                single_node_ok,
            )
            .map_err(|e| format!("solana watcher: {}", scrub_urls(&e.to_string(), &sol_rpcs)))?;
            (obs, t)
        }
        None => {
            let obs = swap_cli::watch::sol::poll_sol_dual_with_now(
                sol_rpc_1.as_ref(),
                sol_rpc_2.as_deref(),
                &query,
                now_unix,
                single_node_ok,
            )
            .map_err(|e| format!("solana watcher: {}", scrub_urls(&e.to_string(), &sol_rpcs)))?;
            // Compute decision wall clock AFTER both Solana RPC polls complete (`MED-5`).
            (obs, now_unix())
        }
    };
    if let Some(err) = sol_obs.second_error.as_mut() {
        *err = scrub_urls(err, &sol_rpcs);
    }

    let mut decision = swap_cli::sol_engine::decide_with_genesis_override(
        &file,
        &noid_obs,
        &sol_obs,
        now,
        sol_genesis_override.as_deref(),
    );
    if let Some(ref gh) = sol_genesis_override {
        decision.warnings.push(format!(
            "WARNING: overriding expected Devnet genesis hash with --sol-genesis-hash {gh} (local/devnet validator only)"
        ));
    }
    decision.warnings.extend(source_notes);
    let gates = file.public.sol.profile.gates();
    let sol_dual_clean = sol_obs
        .dual_node_issues_with_genesis(gates, sol_genesis_override.as_deref())
        .is_empty();

    if write {
        file.phase = decision.next_phase;

        // CRITICAL-3: track NOID funding slot & finality strictly; clear on Created; reset on slot/creation_id change!
        if decision.next_phase == swap_cli::sol_swapfile::SolPhase::Created {
            file.noid_funded_at_height = None;
            file.noid_funded_slot = None;
            file.noid_funded_final = false;
        } else {
            let matching_noid: Vec<_> = noid_obs
                .all_instances()
                .into_iter()
                .filter(|i| {
                    i.instance.amount_micronoid == file.public.amount_micronoid
                        && i.matches_opening == Some(true)
                })
                .collect();
            if matching_noid.len() == 1 {
                let new_id = (
                    matching_noid[0].instance.slot_index,
                    matching_noid[0].instance.creation_id,
                );
                if file.noid_funded_slot != Some(new_id) || file.noid_funded_at_height.is_none() {
                    file.noid_funded_at_height = Some(noid_obs.tip);
                    file.noid_funded_slot = Some(new_id);
                    file.noid_funded_final = false;
                } else if let Some(fh) = file.noid_funded_at_height {
                    let cons_tip = swap_cli::sol_engine::min_noid_tip(&noid_obs);
                    let second_agrees_slot = match noid_obs.second.as_deref() {
                        Some(s2) => {
                            let m2: Vec<_> = s2
                                .all_instances()
                                .into_iter()
                                .filter(|i| {
                                    i.instance.amount_micronoid == file.public.amount_micronoid
                                        && i.matches_opening == Some(true)
                                })
                                .collect();
                            m2.len() == 1
                                && (m2[0].instance.slot_index, m2[0].instance.creation_id) == new_id
                                && noid_obs.second_error.is_none()
                        }
                        None => {
                            noid_obs.second_error.is_none()
                                && (!gates.requires_second_node
                                    || (noid_obs.single_node_ok
                                        && gates.name != swap_cli::sol_params::SolProfileName::SolMainnet))
                        }
                    };
                    if second_agrees_slot && params::noid_final(cons_tip, fh) {
                        file.noid_funded_final = true;
                    }
                }
            }
        }

        // P1-4 (`02:M3`): Persist first observed NOID close height (and clear to None on reorg).
        file.noid_closed_at_height = decision.observed_noid_closed_height;

        // P0-1 (`03:C-1`, `03:M-1`): Always persist engine verdict on every `sol tick --write`,
        // even when phase doesn't change (e.g. `Wait` due to "Bob unsafe"), so UI/Autopilot never see stale Lock!
        file.last_verdict = Some(swap_cli::sol_engine::build_last_verdict(
            &decision,
            &noid_obs,
            &sol_obs,
            now,
        ));

        // CRITICAL-2 & HIGH-8: only persist observed_lock_id / observed_timelock / observed_escrow_pda
        // when `lock_matches_swap` passes AND (dual-RPC clean OR Bob verified revealed secret),
        // and NEVER overwrite an already-recorded differing lock ID!
        let verified_lock = sol_obs
            .primary
            .lock
            .as_ref()
            .filter(|l| {
                swap_cli::sol_engine::lock_matches_swap_for_file(&file, l).is_ok()
                    && (sol_dual_clean || (file.role == Role::Bob && l.revealed_secret_valid))
            })
            .or_else(|| {
                if file.role == Role::Bob {
                    sol_obs
                        .second
                        .as_ref()
                        .and_then(|s| s.lock.as_ref())
                        .filter(|l| {
                            l.revealed_secret_valid
                                && swap_cli::sol_engine::lock_matches_swap_for_file(&file, l).is_ok()
                        })
                } else {
                    None
                }
            });
        if let Some(l) = verified_lock {
            let lid_hex = hex::encode(l.account.lock_id);
            let pda_b58 = sol_htlc::encode_base58_32(&l.escrow_pda).as_str().to_string();
            let tl = l.account.timelock;
            let conflicts_existing = file
                .observed_lock_id
                .as_deref()
                .is_some_and(|prev| prev != lid_hex)
                || file.observed_timelock.is_some_and(|prev| prev != tl)
                || file
                    .observed_escrow_pda
                    .as_deref()
                    .is_some_and(|prev| prev != pda_b58);
            if conflicts_existing {
                return Err(
                    "refusing to overwrite already-recorded observed_lock_id / observed_escrow_pda with a different lock"
                        .into(),
                );
            }
            file.observed_lock_id = Some(lid_hex);
            file.observed_timelock = Some(tl);
            file.observed_escrow_pda = Some(pda_b58);
        }

        // CRITICAL-1: always persist Bob's verified learned secret immediately on `--write`.
        if file.role == Role::Bob {
            if let Some(secret) = decision.learned_secret {
                file.record_revealed_secret(&secret).map_err(|e| e.to_string())?;
            }
        }

        // Auto-resolve confirmed `pending_intent` once the chain confirms its effect.
        let clear_intent = match &file.pending_intent {
            None => false,
            Some(pi) => match pi.kind.as_str() {
                "lock_sol" => {
                    file.observed_lock_id.is_some()
                        || decision.next_phase == swap_cli::sol_swapfile::SolPhase::SolClaimed
                        || decision.learned_secret.is_some()
                }
                "reveal_sol" => matches!(
                    decision.next_phase,
                    swap_cli::sol_swapfile::SolPhase::SolClaimed
                        | swap_cli::sol_swapfile::SolPhase::Settled
                        | swap_cli::sol_swapfile::SolPhase::Refunded
                        | swap_cli::sol_swapfile::SolPhase::Aborted
                        | swap_cli::sol_swapfile::SolPhase::Lost
                ),
                "refund_sol" => {
                    decision.next_phase == swap_cli::sol_swapfile::SolPhase::SolClaimed
                        || decision.learned_secret.is_some()
                        || (sol_dual_clean
                            && sol_obs.primary.lock.as_ref().is_some_and(|l| {
                                l.account.status == sol_htlc::state::LockStatus::Refunded
                                    && hex::encode(l.account.lock_id) == pi.lock_id_hex
                            }))
                }
                "close_sol" => sol_dual_clean && sol_obs.primary.lock.is_none(),
                _ => false,
            },
        };
        if clear_intent
            || (decision.next_phase.is_terminal()
                && (file
                    .pending_intent
                    .as_ref()
                    .is_some_and(|i| i.kind != "close_sol")
                    || decision.next_phase == swap_cli::sol_swapfile::SolPhase::Aborted))
        {
            file.clear_pending_intent();
        }

        file.save(&swap_path).map_err(|e| e.to_string())?;
    }

    let action_json = sol_printable_action(&decision.action, write)?;
    let mut sources_json = serde_json::json!({
        "noid": noid_src_1,
        "sol": sol_src_1,
    });
    if let Some(s) = noid_src_2 {
        sources_json["noid_second"] = serde_json::json!(s);
    }
    if let Some(s) = sol_src_2 {
        sources_json["sol_second"] = serde_json::json!(s);
    }

    let i5_load = file.public.check_i5_load_warning();
    let mut warnings = decision.warnings;
    if let Ok(Some(ref warning)) = i5_load {
        warnings.push(warning.clone());
    }
    let i5_json = swap_cli::params::i5_load_status_json(&i5_load);

    print_json(&serde_json::json!({
        "role": file.role.to_string(),
        "action": action_json,
        "next_phase": decision.next_phase.as_str(),
        "blockers": decision.blockers,
        "warnings": warnings,
        "i5": i5_json,
        "secret_learned": decision.learned_secret.is_some(),
        "written": write,
        "noid_tip": noid_obs.tip,
        "sol_slot": sol_obs.primary.slot,
        "sol_min_block_time": sol_obs.consensus_min_block_time(),
        "sol_max_block_time": sol_obs.consensus_max_block_time(),
        "program_immutable": sol_obs.primary.program_status.immutable,
        "sources": sources_json,
    }))
}

/// Select the unique open matching Parano1d contract instance for `sol claim` (`HIGH-1`).
/// When `file.noid_funded_slot` is recorded, requires an exact `(slot_index, creation_id)` match
/// and fails closed if absent (never falling back to another matching instance).
fn select_open_noid_instance(
    file: &swap_cli::sol_swapfile::SolSwapFile,
    noid: &NoidObservation,
) -> Res<swap_cli::watch::NoidInstance> {
    let matches: Vec<swap_cli::watch::NoidInstanceStatus> = noid
        .all_instances()
        .into_iter()
        .filter(|i| {
            i.instance.amount_micronoid == file.public.amount_micronoid
                && i.matches_opening == Some(true)
        })
        .collect();
    if matches.is_empty() {
        return Err(
            "no open matching Parano1d HashTimeLockV2 contract instance found (already closed or not funded)"
                .into(),
        );
    }
    if let Some((slot, cid)) = file.noid_funded_slot {
        return matches
            .into_iter()
            .find(|m| m.instance.slot_index == slot && m.instance.creation_id == cid)
            .map(|m| m.instance)
            .ok_or_else(|| {
                format!(
                    "tracked Parano1d contract instance (slot={slot}, creation_id={cid}) is not open among observed matching instances; refusing to substitute another slot"
                )
            });
    }
    if matches.len() == 1 {
        return Ok(matches[0].instance.clone());
    }
    Err(format!(
        "multiple ({}) open matching Parano1d contract instances observed; cannot disambiguate which slot to close",
        matches.len()
    ))
}

/// Read an epoch-consistent `(tip, call_height, epoch_anchor)` triple from a live Parano1d RPC,
/// verifying `paranoid_blockCount` before and after `paranoid_getEpochAnchor` fall in the same
/// transaction epoch (retrying up to 3 times on boundary straddle).
fn sol_claim_live_height_and_anchor(rpc: &dyn JsonRpc) -> Res<(u64, u64, [u8; 32])> {
    let mut resolved = None;
    for _ in 0..3 {
        let before_val = rpc
            .call("paranoid_blockCount", serde_json::json!([]))
            .map_err(|e| format!("parano1d rpc: paranoid_blockCount: {e}"))?;
        let before: u64 = serde_json::from_value(before_val)
            .map_err(|e| format!("parano1d rpc: paranoid_blockCount decode: {e}"))?;
        let anchor = swap_cli::client::raw::fetch_epoch_anchor(rpc)
            .map_err(|e| format!("parano1d rpc: {e}"))?;
        let after_val = rpc
            .call("paranoid_blockCount", serde_json::json!([]))
            .map_err(|e| format!("parano1d rpc: paranoid_blockCount: {e}"))?;
        let after: u64 = serde_json::from_value(after_val)
            .map_err(|e| format!("parano1d rpc: paranoid_blockCount decode: {e}"))?;
        let c1 = before
            .checked_add(1)
            .ok_or_else(|| "parano1d tip height overflows u64".to_string())?;
        let c2 = after
            .checked_add(1)
            .ok_or_else(|| "parano1d tip height overflows u64".to_string())?;
        if params::epoch_anchor_height_for_child(c1) == params::epoch_anchor_height_for_child(c2) {
            resolved = Some((after, c2, anchor));
            break;
        }
    }
    let (tip, call_height, anchor) = resolved.ok_or_else(|| {
        "the Parano1d epoch anchor rotated while it was being read; run `swap-cli sol claim` again"
            .to_string()
    })?;
    if anchor == [0u8; 32] {
        return Err("Parano1d epoch anchor is all zero; refusing to build transaction".into());
    }
    Ok((tip, call_height, anchor))
}

/// Read an epoch-consistent `(tip, call_height, epoch_anchor)` triple from Parano1d.
fn sol_claim_height_and_anchor(
    rpc: &dyn JsonRpc,
    noid: &NoidObservation,
    is_live_rpc: bool,
) -> Res<(u64, u64, [u8; 32])> {
    if is_live_rpc {
        sol_claim_live_height_and_anchor(rpc)
    } else {
        let anchor = noid
            .epoch_anchor
            .ok_or_else(|| "Parano1d fixture did not supply an epoch_anchor".to_string())?;
        if anchor == [0u8; 32] {
            return Err("Parano1d epoch anchor is all zero; refusing to build transaction".into());
        }
        let call_h = noid
            .tip
            .checked_add(1)
            .ok_or_else(|| "parano1d tip height overflows u64".to_string())?;
        Ok((noid.tip, call_h, anchor))
    }
}

/// Verify Parano1d tip header freshness (`MED-4`), optional `--noid-rpc-2` consensus & freshness
/// (`MED-4`), and mempool/floor advisories (`INFO-11`) for `sol claim`.
#[allow(clippy::too_many_arguments)]
fn sol_claim_check_freshness_and_second_node(
    role: Role,
    noid: &NoidObservation,
    tip: u64,
    epoch_anchor: [u8; 32],
    fee: u64,
    is_live_rpc: bool,
    rpc2: Option<&dyn JsonRpc>,
    all_urls: &[String],
    warnings: &mut Vec<String>,
) -> Res<()> {
    let fail_on_freshness_or_r2_err = role == Role::Alice;
    if is_live_rpc {
        let now = now_unix();
        match noid.tip_time {
            Some(t) if t > 0 => {
                let lag = now.saturating_sub(t);
                if lag > swap_cli::sol_engine::MAX_NOID_TIP_LAG_S {
                    let msg = format!(
                        "Parano1d tip header timestamp trails wall clock by {lag}s (limit {}s)",
                        swap_cli::sol_engine::MAX_NOID_TIP_LAG_S
                    );
                    if fail_on_freshness_or_r2_err {
                        return Err(format!("{msg}; refusing Alice refund"));
                    }
                    warnings.push(msg);
                }
            }
            _ => {
                let msg = "Parano1d tip header timestamp is unavailable on live RPC";
                if fail_on_freshness_or_r2_err {
                    return Err(format!("{msg}; refusing Alice refund"));
                }
                warnings.push(format!("{msg}; cannot verify node clock freshness"));
            }
        }

        if let Some(r2) = rpc2 {
            match sol_claim_live_height_and_anchor(r2) {
                Err(e) => {
                    let scrubbed = scrub_urls(&e, all_urls);
                    let msg = format!("second Parano1d RPC (--noid-rpc-2) failed: {scrubbed}");
                    if fail_on_freshness_or_r2_err {
                        return Err(msg);
                    }
                    warnings.push(msg);
                }
                Ok((tip2, _call_h2, anchor2)) => {
                    // P1-9 (`02:M4`): Once Bob holds a verified secret, downgrade dual-RPC
                    // epoch_anchor and tip-height disagreements to warnings so a single hostile/lagging
                    // node cannot stop Bob's urgent NOID claim! Alice still fails closed.
                    if anchor2 != epoch_anchor {
                        let msg =
                            "dual-RPC Parano1d epoch_anchor disagreement between --noid-rpc and --noid-rpc-2"
                                .to_string();
                        if fail_on_freshness_or_r2_err {
                            return Err(msg);
                        }
                        warnings.push(msg);
                    }
                    if tip.abs_diff(tip2) > 2 {
                        let msg = format!(
                            "dual-RPC Parano1d tip height disagreement: --noid-rpc={tip} vs --noid-rpc-2={tip2} (diff > 2)"
                        );
                        if fail_on_freshness_or_r2_err {
                            return Err(msg);
                        }
                        warnings.push(msg);
                    }
                    let tip_time2_res = r2
                        .call("paranoid_getBlockHeader", serde_json::json!([tip2]))
                        .map_err(|e| scrub_urls(&e.to_string(), all_urls))
                        .and_then(|v| {
                            if v.is_null() {
                                Ok(None)
                            } else {
                                v.get("timestamp")
                                    .and_then(serde_json::Value::as_u64)
                                    .map(Some)
                                    .ok_or_else(|| {
                                        "paranoid_getBlockHeader: missing u64 timestamp".to_string()
                                    })
                            }
                        });
                    let now2 = now_unix();
                    match tip_time2_res {
                        Err(e) => {
                            let msg = format!(
                                "second Parano1d RPC (--noid-rpc-2) block header failed: {e}"
                            );
                            if fail_on_freshness_or_r2_err {
                                return Err(msg);
                            }
                            warnings.push(msg);
                        }
                        Ok(Some(t2)) if t2 > 0 => {
                            let lag2 = now2.saturating_sub(t2);
                            if lag2 > swap_cli::sol_engine::MAX_NOID_TIP_LAG_S {
                                let msg = format!(
                                    "second Parano1d RPC (--noid-rpc-2) tip header timestamp trails wall clock by {lag2}s (limit {}s)",
                                    swap_cli::sol_engine::MAX_NOID_TIP_LAG_S
                                );
                                if fail_on_freshness_or_r2_err {
                                    return Err(format!("{msg}; refusing Alice refund"));
                                }
                                warnings.push(msg);
                            }
                        }
                        Ok(_) => {
                            let msg =
                                "second Parano1d RPC (--noid-rpc-2) tip header timestamp is unavailable";
                            if fail_on_freshness_or_r2_err {
                                return Err(format!("{msg}; refusing Alice refund"));
                            }
                            warnings.push(format!(
                                "{msg}; cannot verify second node clock freshness"
                            ));
                        }
                    }
                }
            }
        }
    }

    if !noid.pending_calls.is_empty() {
        warnings.push(format!(
            "{} pending contract call(s) already in Parano1d mempool for this opening",
            noid.pending_calls.len()
        ));
    }
    if let Some(rf) = noid.relay_floor {
        if rf >= fee {
            warnings.push(format!(
                "Parano1d relay_floor ({rf}) >= claim fee ({fee}); node may refuse to relay transaction"
            ));
        }
    }
    if let Some(ff) = noid.fee_floor {
        if ff >= fee {
            warnings.push(format!(
                "Parano1d mempool fee_floor ({ff}) >= claim fee ({fee}); transaction may sit below mempool floor"
            ));
        }
    }
    Ok(())
}

struct SolBuiltClaimSummary {
    role_str: &'static str,
    action_str: &'static str,
    fail_prefix: &'static str,
    tx_hash: String,
    intent_hex: String,
    intent_bytes_len: usize,
    call_height: u64,
    height_class: Option<String>,
    auth_version: String,
    fee_micronoid: u64,
    payout_micronoid: u64,
    recipient: String,
    slot_index: u32,
    creation_id: u64,
    output_slot: u32,
}

fn sol_print_or_submit_claim(
    summary: &SolBuiltClaimSummary,
    submit: bool,
    submit_nodes: &[(String, Box<dyn IntentSubmitter>)],
    all_urls: &[String],
    mut warnings: Vec<String>,
    source_label: &str,
    second_source_label: Option<&str>,
) -> Res<()> {
    if !submit {
        let mut obj = serde_json::json!({
            "role": summary.role_str,
            "action": summary.action_str,
            "mode": "dry_run",
            "submitted": false,
            "tx_hash": summary.tx_hash,
            "call_height": summary.call_height,
            "authorization_version": summary.auth_version,
            "fee_micronoid": summary.fee_micronoid,
            "payout_micronoid": summary.payout_micronoid,
            "recipient": summary.recipient,
            "slot_index": summary.slot_index,
            "creation_id": summary.creation_id,
            "output_slot": summary.output_slot,
            "intent_bytes": summary.intent_bytes_len,
            "self_verified": true,
            "warnings": warnings,
            "source": source_label,
        });
        if let Some(hc) = &summary.height_class {
            obj["height_class"] = serde_json::json!(hc);
        }
        if let Some(sec) = second_source_label {
            obj["second_source"] = serde_json::json!(sec);
        }
        return print_json(&obj);
    }

    let refs: Vec<(&str, &dyn IntentSubmitter)> = submit_nodes
        .iter()
        .map(|(n, s)| (n.as_str(), s.as_ref()))
        .collect();
    eprintln!(
        "SUBMITTING {}'s Parano1d {} to {} node(s): {}",
        summary.role_str,
        if summary.role_str == "bob" { "claim" } else { "refund" },
        refs.len(),
        refs.iter().map(|(n, _)| *n).collect::<Vec<_>>().join(", ")
    );

    let scrub_pairs = |pairs: Vec<(String, String)>| -> Vec<(String, String)> {
        pairs
            .into_iter()
            .map(|(n, m)| (n, scrub_urls(&m, all_urls)))
            .collect()
    };

    match swap_cli::client::raw::submit_intent_hex(&summary.tx_hash, &summary.intent_hex, &refs) {
        Ok(report) if !report.has_txid_mismatch() => {
            let scrubbed_rejected = scrub_pairs(report.rejected);
            let mut obj = serde_json::json!({
                "role": summary.role_str,
                "action": summary.action_str,
                "mode": "submit",
                "submitted": true,
                "tx_hash": report.txid_hex,
                "call_height": summary.call_height,
                "authorization_version": summary.auth_version,
                "fee_micronoid": summary.fee_micronoid,
                "payout_micronoid": summary.payout_micronoid,
                "recipient": summary.recipient,
                "slot_index": summary.slot_index,
                "creation_id": summary.creation_id,
                "output_slot": summary.output_slot,
                "intent_bytes": summary.intent_bytes_len,
                "self_verified": true,
                "accepted": report.accepted,
                "already_pending": report.already_pending,
                "rejected": scrubbed_rejected,
                "maybe_sent": false,
                "warnings": warnings,
                "source": source_label,
            });
            if let Some(hc) = &summary.height_class {
                obj["height_class"] = serde_json::json!(hc);
            }
            if let Some(sec) = second_source_label {
                obj["second_source"] = serde_json::json!(sec);
            }
            print_json(&obj)
        }
        Ok(report) => {
            let scrubbed_rejected = scrub_pairs(report.rejected);
            warnings.push(
                "MAY HAVE BEEN SENT (post-write transport error; check node pool before re-salting)"
                    .into(),
            );
            let mut obj = serde_json::json!({
                "role": summary.role_str,
                "action": summary.action_str,
                "mode": "submit",
                "submitted": false,
                "tx_hash": summary.tx_hash,
                "call_height": summary.call_height,
                "fee_micronoid": summary.fee_micronoid,
                "payout_micronoid": summary.payout_micronoid,
                "recipient": summary.recipient,
                "slot_index": summary.slot_index,
                "creation_id": summary.creation_id,
                "self_verified": true,
                "accepted": [],
                "already_pending": report.already_pending,
                "rejected": scrubbed_rejected,
                "maybe_sent": true,
                "warnings": warnings,
                "source": source_label,
            });
            if let Some(sec) = second_source_label {
                obj["second_source"] = serde_json::json!(sec);
            }
            print_json(&obj)?;
            Err(format!(
                "{}: node returned conflicting txid",
                summary.fail_prefix
            ))
        }
        Err(e) => {
            let maybe_sent = e.is_maybe_sent();
            let rejected = match &e {
                swap_cli::client::raw::ClaimError::AllNodesRejected(r) => scrub_pairs(r.clone()),
                _ => vec![("submit".to_string(), scrub_urls(&e.to_string(), all_urls))],
            };
            if maybe_sent {
                warnings.push(
                    "MAY HAVE BEEN SENT (post-write transport error; check node pool before re-salting)"
                        .into(),
                );
            }
            let mut obj = serde_json::json!({
                "role": summary.role_str,
                "action": summary.action_str,
                "mode": "submit",
                "submitted": false,
                "tx_hash": summary.tx_hash,
                "call_height": summary.call_height,
                "fee_micronoid": summary.fee_micronoid,
                "payout_micronoid": summary.payout_micronoid,
                "recipient": summary.recipient,
                "slot_index": summary.slot_index,
                "creation_id": summary.creation_id,
                "self_verified": true,
                "accepted": [],
                "already_pending": [],
                "rejected": rejected,
                "maybe_sent": maybe_sent,
                "warnings": warnings,
                "source": source_label,
            });
            if let Some(sec) = second_source_label {
                obj["second_source"] = serde_json::json!(sec);
            }
            print_json(&obj)?;
            Err(format!(
                "{}: {}",
                summary.fail_prefix,
                scrub_urls(&e.to_string(), all_urls)
            ))
        }
    }
}

/// `swap-cli sol claim`: Parano1d `HashTimeLockV2` claim (Bob) and refund (Alice) executor.
/// Dry-run by default; NEVER broadcasts unless `--submit` is explicitly passed.
fn sol_claim_cmd(positional: &[String], flags: &HashMap<String, Vec<String>>) -> Res<()> {
    check_allowed_flags(
        "sol claim",
        flags,
        &[
            "swap",
            "noid-rpc",
            "noid-rpc-2",
            "noid-rpc2-is-remote",
            "noid-fixture",
            "fee",
            "submit",
            "submit-rpc",
            "dry-run",
            "intent-out",
            "passphrase-file",
            "passphrase-env",
            "wallet",
            "to",
            "ignore-rotation-guard",
            "transport",
            "curl-path",
            "rpc-timeout",
            "allow-plain-http",
        ],
    )?;

    let swap_path = match (flags.get("swap").and_then(|v| v.first()), positional.first()) {
        (Some(_), Some(_)) => {
            return Err("give --swap FILE or positional FILE, not both".into());
        }
        (Some(p), None) => PathBuf::from(p),
        (None, Some(p)) => PathBuf::from(p),
        (None, None) => return Err(format!("missing --swap\n{USAGE}")),
    };

    let submit = flags.contains_key("submit");
    if submit && flags.contains_key("dry-run") {
        return Err("--submit and --dry-run say opposite things; give one (no flag at all is a dry run)".into());
    }

    let noid_rpcs = flags.get("noid-rpc").cloned().unwrap_or_default();
    let noid_rpc_2s = flags.get("noid-rpc-2").cloned().unwrap_or_default();
    let noid_fixtures = flags.get("noid-fixture").cloned().unwrap_or_default();
    if noid_rpc_2s.len() > 1 {
        return Err("give at most one --noid-rpc-2".into());
    }
    if !noid_rpc_2s.is_empty() && noid_rpcs.is_empty() {
        return Err("--noid-rpc-2 requires --noid-rpc".into());
    }
    if noid_rpcs.is_empty() == noid_fixtures.is_empty() {
        return Err("give exactly one of --noid-rpc URL or --noid-fixture FILE".into());
    }
    if noid_rpcs.len() > 1 {
        return Err("give at most one --noid-rpc URL (use --noid-rpc-2 for a second watcher node or --submit-rpc for extra broadcast nodes)".into());
    }
    if noid_fixtures.len() > 1 {
        return Err("give at most one --noid-fixture FILE".into());
    }

    let is_live_rpc = !noid_rpcs.is_empty();
    if submit && !is_live_rpc {
        return Err("--submit needs --noid-rpc URL: a fixture cannot receive a transaction".into());
    }
    let extra_submit_rpcs = flags.get("submit-rpc").cloned().unwrap_or_default();
    if !extra_submit_rpcs.is_empty() && !is_live_rpc {
        return Err("--submit-rpc needs --noid-rpc URL".into());
    }

    let mut all_urls = Vec::with_capacity(noid_rpcs.len() + noid_rpc_2s.len() + extra_submit_rpcs.len());
    all_urls.extend(noid_rpcs.iter().cloned());
    all_urls.extend(noid_rpc_2s.iter().cloned());
    all_urls.extend(extra_submit_rpcs.iter().cloned());

    let net = net(flags)?;
    let explicit_transport = flags.contains_key("transport");

    // Open & validate ALL live RPC transports (including distinctness & plain-HTTP refusal) BEFORE locking or proving.
    let mut source_notes = Vec::new();
    let (rpc, rpc2, source_label, second_source_label): (
        Box<dyn JsonRpc>,
        Option<Box<dyn JsonRpc>>,
        String,
        Option<String>,
    ) = if is_live_rpc {
        let pair: Vec<String> = noid_rpcs
            .iter()
            .chain(noid_rpc_2s.iter())
            .cloned()
            .collect();
        source_notes.extend(sol_check_distinct_endpoints(
            "noid",
            &pair,
            flags.contains_key("noid-rpc2-is-remote"),
        )?);
        let (r1, l1) = sol_open_url(&net, explicit_transport, &noid_rpcs[0])?;
        let (r2, l2) = match noid_rpc_2s.first() {
            Some(u2) => {
                let (r, l) = sol_open_url(&net, explicit_transport, u2)?;
                (Some(r), Some(l))
            }
            None => (None, None),
        };
        (r1, r2, l1, l2)
    } else {
        let fx_path = &noid_fixtures[0];
        let raw = read_json_file(fx_path)?;
        if raw.get("calls").is_none() {
            return Err(format!(
                "--noid-fixture {fx_path}: `sol claim` requires a recorded Parano1d RPC fixture ({{\"calls\": [...]}})"
            ));
        }
        (
            Box::new(FixtureRpc::from_file(Path::new(fx_path)).map_err(|e| e.to_string())?),
            None,
            format!("fixture {fx_path}"),
            None,
        )
    };

    let mut submit_nodes: Vec<(String, Box<dyn IntentSubmitter>)> = Vec::new();
    let mut seen_submit = std::collections::HashSet::new();
    if is_live_rpc {
        seen_submit.insert(endpoint_dedup_key(&noid_rpcs[0]));
    }
    // P1-9 (`02:M4`): Include `--noid-rpc-2` in live submission targets (deduplicated) alongside
    // `--noid-rpc` and `--submit-rpc` so Bob's urgent claim reaches every reachable node!
    for u in noid_rpc_2s.iter().chain(extra_submit_rpcs.iter()) {
        let (sub_rpc, _) = sol_open_url(&net, explicit_transport, u)?;
        if submit && seen_submit.insert(endpoint_dedup_key(u)) {
            submit_nodes.push((redact(u), Box::new(RpcSubmitter(sub_rpc))));
        }
    }
    if submit {
        let (primary_sub_rpc, _) = sol_open_url(&net, explicit_transport, &noid_rpcs[0])?;
        submit_nodes.insert(0, (redact(&noid_rpcs[0]), Box::new(RpcSubmitter(primary_sub_rpc))));
    }

    // Acquire exclusive lock when submitting live.
    let _lock = if submit { Some(lock_swap_file(&swap_path)?) } else { None };
    let file = swap_cli::sol_swapfile::SolSwapFile::load(&swap_path).map_err(|e| e.to_string())?;
    if file.phase.is_terminal() {
        return Err(format!(
            "refusing `sol claim`: swap file is already in terminal phase `{}`",
            file.phase
        ));
    }
    if file.role == Role::Bob
        && matches!(
            file.phase,
            swap_cli::sol_swapfile::SolPhase::Created
                | swap_cli::sol_swapfile::SolPhase::NoidFunded
        )
    {
        return Err(format!(
            "refusing `sol claim`: Bob's swap is in phase `{}`; run `swap-cli sol tick --write` after locking Solana and observing Alice's claim first",
            file.phase
        ));
    }

    let opening = file.public.opening().map_err(|e| e.to_string())?;
    swap_cli::htlc_harness::check_opening(&opening).map_err(|e| format!("tool guard: {e}"))?;
    if swap_cli::swapfile::detect_contract_version(&opening) != Some(ContractVersion::V2)
        || file.public.contract_version != ContractVersion::V2
    {
        return Err("Solana swaps require Parano1d HashTimeLockV2 (contract_version 2)".into());
    }
    if opening.root().to_bech32() != file.public.contract_root {
        return Err("swap file contract_root disagrees with opening.root()".into());
    }

    // HashTimeLockV2 enforces exact fixed close fee == max_fee_micronoid.
    let fee = if flags.contains_key("fee") {
        flag_u64(flags, "fee")?
    } else {
        file.public.max_fee_micronoid
    };
    if fee != file.public.max_fee_micronoid {
        return Err(format!(
            "--fee {fee} does not match HashTimeLockV2 exact fixed close fee max_fee_micronoid {}",
            file.public.max_fee_micronoid
        ));
    }

    let ignore_rotation_guard = flags.contains_key("ignore-rotation-guard");
    let intent_out = flags.get("intent-out").and_then(|v| v.first()).cloned();
    let gates = file.public.sol.profile.gates();
    let mut warnings = source_notes;

    let (summary, intent_hex_to_write) = match file.role {
        Role::Bob => {
            if flags.contains_key("wallet") {
                return Err("--wallet is for Alice's Parano1d recovery path only; Bob claims using revealed_secret_hex".into());
            }
            if let Some(to_str) = flags.get("to").and_then(|v| v.first()) {
                let to_addr = Address::parse(to_str).map_err(|e| format!("--to: {e}"))?;
                if to_addr != opening.claim_recipient {
                    return Err(format!(
                        "--to {} disagrees with HashTimeLockV2 committed claim_recipient {}",
                        to_addr.to_bech32(),
                        opening.claim_recipient.to_bech32()
                    ));
                }
            }

            // Read & cryptographically re-verify revealed_secret_hex into Zeroizing<[u8; 32]>.
            let Some(hex_str) = file.revealed_secret_hex.as_deref() else {
                return Err(
                    "Bob's swap file has no revealed_secret_hex yet: run `swap-cli sol tick --write` after Alice claims on Solana"
                        .into(),
                );
            };
            let secret_bytes = zeroize::Zeroizing::new(
                parse_hex32(hex_str).map_err(|e| format!("revealed_secret_hex: {e}"))?,
            );
            if !sol_htlc::crypto::ct_eq32(
                &sol_poseidon2b::addr_raw(&secret_bytes),
                &file.public.hashlock,
            ) {
                return Err(
                    "revealed_secret_hex failed Poseidon2b addr_raw verification against swap hashlock"
                        .into(),
                );
            }
            let secret = Secret::from_bytes(*secret_bytes);
            if secret.authority(Variant::Raw) != opening.claim_authority {
                return Err(
                    "revealed_secret_hex claim authority disagrees with contract opening".into(),
                );
            }

            // P1-9 (`02:M4`): For Bob holding a verified secret, try primary Parano1d RPC first and
            // automatically fail over to `--noid-rpc-2` if primary fails, lacks the open instance, or
            // claims tip >= deadline_height while secondary shows the claim branch open!
            let probe_bob_node = |node_rpc: &dyn JsonRpc| -> Res<(NoidObservation, swap_cli::watch::NoidInstance, u64, u64, [u8; 32])> {
                let obs = NoidWatcher::new(node_rpc, file.public.opening_hex.clone())
                    .with_agreed_amount(file.public.amount_micronoid)
                    .with_tracked_slot(file.noid_funded_slot.map(|(s, _)| s), true)
                    .observe(None)
                    .map_err(|e| format!("parano1d watcher: {}", scrub_urls(&e.to_string(), &all_urls)))?;
                let inst = select_open_noid_instance(&file, &obs)?;
                let (t, ch, anc) = sol_claim_height_and_anchor(node_rpc, &obs, is_live_rpc)
                    .map_err(|e| scrub_urls(&e, &all_urls))?;
                if t >= file.public.deadline_height || ch >= file.public.deadline_height {
                    return Err(format!(
                        "claim branch closed: Parano1d tip {t} (next call height {ch}) >= deadline_height {}",
                        file.public.deadline_height
                    ));
                }
                Ok((obs, inst, t, ch, anc))
            };

            let (noid, instance, tip, call_height, epoch_anchor, active_rpc, peer_rpc): (
                NoidObservation,
                swap_cli::watch::NoidInstance,
                u64,
                u64,
                [u8; 32],
                &dyn JsonRpc,
                Option<&dyn JsonRpc>,
            ) = match probe_bob_node(&*rpc) {
                Ok((obs, inst, t, ch, anc)) => (obs, inst, t, ch, anc, &*rpc, rpc2.as_deref()),
                Err(e1) => match rpc2.as_deref() {
                    Some(r2) => match probe_bob_node(r2) {
                        Ok((obs, inst, t, ch, anc)) => {
                            warnings.push(format!(
                                "WARNING (urgent Bob claim): primary Parano1d RPC unavailable or expired ({e1}); failing over to --noid-rpc-2"
                            ));
                            (obs, inst, t, ch, anc, r2, None)
                        }
                        Err(e2) => {
                            return Err(format!(
                                "both Parano1d RPCs failed for Bob's claim: primary=({e1}); second=({e2})"
                            ));
                        }
                    },
                    None => return Err(e1),
                },
            };
            if fee >= instance.amount_micronoid {
                return Err(format!(
                    "fee {fee} must be strictly less than instance amount {}",
                    instance.amount_micronoid
                ));
            }

            sol_claim_check_freshness_and_second_node(
                Role::Bob,
                &noid,
                tip,
                epoch_anchor,
                fee,
                is_live_rpc,
                peer_rpc,
                &all_urls,
                &mut warnings,
            )?;

            let height_class = params::classify_claim_height(call_height, file.public.deadline_height);
            if let params::RotationGuard::WaitForBoundary { blocks } =
                gates.rotation_guard(call_height)
            {
                if !ignore_rotation_guard && height_class == params::ClaimHeight::OnTarget {
                    return Err(format!(
                        "T6 epoch rotation guard: Parano1d epoch anchor rotates in {blocks} block(s) (guard = {} blocks); wait across the rotation boundary before proving, or pass --ignore-rotation-guard",
                        gates.rotation_guard_blocks()
                    ));
                }
                if height_class != params::ClaimHeight::OnTarget {
                    warnings.push(format!(
                        "deadline imminent ({height_class:?}): bypassing T6 epoch rotation guard ({blocks} block(s) until rotation)"
                    ));
                } else {
                    warnings.push(format!(
                        "--ignore-rotation-guard: proving with {blocks} block(s) until epoch anchor rotation"
                    ));
                }
            }
            if let params::RotationGuard::WaitForBoundary { blocks } =
                gates.auth_boundary_guard(call_height)
            {
                if !ignore_rotation_guard && height_class == params::ClaimHeight::OnTarget {
                    return Err(format!(
                        "H-guard: Parano1d owner-authorization version boundary activates in {blocks} block(s) (guard = {} blocks); wait across the version boundary before proving, or pass --ignore-rotation-guard",
                        gates.rotation_guard_blocks()
                    ));
                }
                if height_class != params::ClaimHeight::OnTarget {
                    warnings.push(format!(
                        "deadline imminent ({height_class:?}): bypassing H-guard ({blocks} block(s) until owner-authorization version boundary)"
                    ));
                } else {
                    warnings.push(format!(
                        "--ignore-rotation-guard: proving with {blocks} block(s) until owner-authorization version boundary"
                    ));
                }
            }
            if height_class == params::ClaimHeight::LateButValid {
                warnings.push(format!(
                    "late claim: call_height {call_height} is within {} blocks of deadline_height {} (LateButValid)",
                    params::CLAIM_TARGET_MARGIN,
                    file.public.deadline_height
                ));
            }

            let output_slot = match swap_cli::client::raw::fetch_slot_hint(active_rpc, &opening.claim_recipient.0) {
                Ok(s) => s,
                Err(e1) => match peer_rpc {
                    Some(pr) => {
                        warnings.push(format!(
                            "WARNING: primary slot hint failed ({}); falling back to second Parano1d RPC",
                            scrub_urls(&e1.to_string(), &all_urls)
                        ));
                        swap_cli::client::raw::fetch_slot_hint(pr, &opening.claim_recipient.0)
                            .map_err(|e| format!("parano1d slot hint: {}", scrub_urls(&e.to_string(), &all_urls)))?
                    }
                    None => {
                        return Err(format!(
                            "parano1d slot hint: {}",
                            scrub_urls(&e1.to_string(), &all_urls)
                        ));
                    }
                },
            };

            let plan = swap_cli::client::raw::build_claim(swap_cli::client::raw::ClaimInputs {
                opening: &opening,
                instance: &instance,
                output_slot,
                fee_micronoid: fee,
                epoch_anchor,
                call_height,
                hashlock: file.public.hashlock,
                lock_kind: LockKind::Poseidon,
                variant: Variant::Raw,
                secret: &secret,
            })
            .map_err(|e| format!("claim build/prove failed: {e}"))?;
            // Zeroize & drop secret buffers immediately after proving (`LOW-8`).
            drop(secret);
            drop(secret_bytes);
            drop(file);

            // Locally re-decode & verify the serialized ObjectIntent wire bytes BEFORE returning or submitting!
            let (decoded, decoded_txid) =
                swap_cli::client::raw::verify_intent_bytes(&plan.intent_bytes, call_height)
                    .map_err(|e| format!("local intent self-verification failed: {e}"))?;
            if decoded_txid != plan.txid || decoded.opening != opening {
                return Err(
                    "local intent self-verification failed: re-decoded txid or opening mismatch"
                        .into(),
                );
            }

            let intent_hex = plan.intent_hex();
            let summary = SolBuiltClaimSummary {
                role_str: "bob",
                action_str: "claim_noid",
                fail_prefix: "claim not submitted",
                tx_hash: plan.txid_hex(),
                intent_hex: intent_hex.clone(),
                intent_bytes_len: plan.intent_bytes.len(),
                call_height: plan.call_height,
                height_class: Some(format!("{:?}", plan.height_class)),
                auth_version: format!("{:?}", plan.version),
                fee_micronoid: plan.fee_micronoid,
                payout_micronoid: plan.amount_out,
                recipient: plan.recipient.to_bech32(),
                slot_index: instance.slot_index,
                creation_id: instance.creation_id,
                output_slot,
            };
            (summary, intent_hex)
        }
        Role::Alice => {
            let wallet_path = if flags.contains_key("wallet") {
                Some(flag(flags, "wallet")?)
            } else {
                None
            };
            if let Some(to_str) = flags.get("to").and_then(|v| v.first()) {
                let to_addr = Address::parse(to_str).map_err(|e| format!("--to: {e}"))?;
                if to_addr != opening.recovery_recipient {
                    return Err(format!(
                        "--to {} disagrees with HashTimeLockV2 committed recovery_recipient {}",
                        to_addr.to_bech32(),
                        opening.recovery_recipient.to_bech32()
                    ));
                }
            }

            let pass = sol_passphrase(flags)?;
            let key = match wallet_path {
                Some(wp) => WalletFile::load(Path::new(wp))
                    .and_then(|w| w.open(&pass))
                    .map_err(|e| format!("--wallet {wp}: {e}"))?,
                None if file.wallet.is_some() => file
                    .decrypt_noid_wallet(&pass)
                    .map_err(|e| format!("embedded Parano1d swap wallet: {e}"))?,
                None => {
                    return Err(
                        "Alice's Parano1d refund requires --wallet WALLETFILE (this Solana swap file has no embedded Parano1d swap wallet)"
                            .into(),
                    );
                }
            };
            drop(pass);
            if key.address() != opening.recovery_authority {
                return Err(format!(
                    "--wallet address {} does not match swap recovery_authority {}",
                    key.address().to_bech32(),
                    opening.recovery_authority.to_bech32()
                ));
            }

            let noid = NoidWatcher::new(&*rpc, file.public.opening_hex.clone())
                .with_agreed_amount(file.public.amount_micronoid)
                .with_tracked_slot(file.noid_funded_slot.map(|(s, _)| s), true)
                .observe(None)
                .map_err(|e| format!("parano1d watcher: {}", scrub_urls(&e.to_string(), &all_urls)))?;
            let instance = select_open_noid_instance(&file, &noid)?;
            if fee >= instance.amount_micronoid {
                return Err(format!(
                    "fee {fee} must be strictly less than instance amount {}",
                    instance.amount_micronoid
                ));
            }
            let (tip, call_height, epoch_anchor) =
                sol_claim_height_and_anchor(&*rpc, &noid, is_live_rpc)
                    .map_err(|e| scrub_urls(&e, &all_urls))?;

            // `LOW-7`: Match `build_recovery`, `alice_refund_ready`, and `wallet/flow.rs:583` (`call_height < deadline`).
            if call_height < file.public.deadline_height {
                return Err(format!(
                    "refund branch is not open yet: next call height {call_height} (Parano1d tip {tip}) < deadline_height {}",
                    file.public.deadline_height
                ));
            }

            sol_claim_check_freshness_and_second_node(
                Role::Alice,
                &noid,
                tip,
                epoch_anchor,
                fee,
                is_live_rpc,
                rpc2.as_deref(),
                &all_urls,
                &mut warnings,
            )?;

            if let params::RotationGuard::WaitForBoundary { blocks } =
                gates.rotation_guard(call_height)
            {
                if !ignore_rotation_guard {
                    return Err(format!(
                        "T6 epoch rotation guard: Parano1d epoch anchor rotates in {blocks} block(s) (guard = {} blocks); wait across the rotation boundary before proving, or pass --ignore-rotation-guard",
                        gates.rotation_guard_blocks()
                    ));
                }
                warnings.push(format!(
                    "--ignore-rotation-guard: proving refund with {blocks} block(s) until epoch anchor rotation"
                ));
            }
            if let params::RotationGuard::WaitForBoundary { blocks } =
                gates.auth_boundary_guard(call_height)
            {
                if !ignore_rotation_guard {
                    return Err(format!(
                        "H-guard: Parano1d owner-authorization version boundary activates in {blocks} block(s) (guard = {} blocks); wait across the version boundary before proving, or pass --ignore-rotation-guard",
                        gates.rotation_guard_blocks()
                    ));
                }
                warnings.push(format!(
                    "--ignore-rotation-guard: proving refund with {blocks} block(s) until owner-authorization version boundary"
                ));
            }

            let output_slot =
                swap_cli::client::raw::fetch_slot_hint(&*rpc, &opening.recovery_recipient.0)
                    .map_err(|e| format!("parano1d slot hint: {}", scrub_urls(&e.to_string(), &all_urls)))?;

            let plan = swap_cli::wallet::contract::build_recovery(
                swap_cli::wallet::contract::RecoveryInputs {
                    opening: &opening,
                    instance: &instance,
                    key: &key,
                    output_slot,
                    fee,
                    epoch_anchor,
                    call_height,
                },
            )
            .map_err(|e| format!("refund build/prove failed: {e}"))?;
            // Zeroize & drop recovery wallet key immediately after proving (`LOW-8`).
            drop(key);
            drop(file);

            let intent_hex = plan.intent_hex();
            let summary = SolBuiltClaimSummary {
                role_str: "alice",
                action_str: "refund_noid",
                fail_prefix: "refund not submitted",
                tx_hash: plan.txid_hex(),
                intent_hex: intent_hex.clone(),
                intent_bytes_len: plan.intent_bytes.len(),
                call_height: plan.call_height,
                height_class: None,
                auth_version: format!("{:?}", plan.version),
                fee_micronoid: plan.fee,
                payout_micronoid: plan.amount_out,
                recipient: plan.recipient.to_bech32(),
                slot_index: instance.slot_index,
                creation_id: instance.creation_id,
                output_slot,
            };
            (summary, intent_hex)
        }
    };

    if let Some(out) = intent_out {
        write_new(Path::new(&out), intent_hex_to_write.as_bytes())?;
    }

    sol_print_or_submit_claim(
        &summary,
        submit,
        &submit_nodes,
        &all_urls,
        warnings,
        &source_label,
        second_source_label.as_deref(),
    )
}

fn now_unix() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

// ---------------------------------------------------------------- parano1d_ext subcommands

fn run_parano1d_ext(cmd: &str, rest: &[String]) -> Option<Res<()>> {
    swap_cli::parano1d_ext::cli::try_run(cmd, rest)
}

#[cfg(test)]
mod tests {
    #[test]
    fn parse_flags_refuses_an_unknown_flag_and_never_takes_a_flag_as_a_value() {
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let err = parse_flags(&a(&["f.json", "--dry-runn"])).unwrap_err();
        assert!(err.starts_with("unknown flag --dry-runn"), "{err}");
        let err = parse_flags(&a(&["f.json", "-apply"])).unwrap_err();
        assert!(err.contains("unknown option -apply"), "{err}");
        // a value-taking flag with no value does not swallow the next flag, in either spelling
        let (pos, flags) = parse_flags(&a(&["f.json", "--noid-rpc", "--apply"])).unwrap();
        assert_eq!(pos, vec!["f.json".to_string()]);
        assert_eq!(flags["noid-rpc"], vec!["true".to_string()]);
        assert!(flags.contains_key("apply"));
        let err = parse_flags(&a(&["f.json", "--noid-rpc", "-x"])).unwrap_err();
        assert!(err.contains("unknown option -x"), "{err}");
        // ordinary use
        let (pos, flags) = parse_flags(&a(&["f.json", "--noid-rpc", "http://127.0.0.1:9601", "--apply"])).unwrap();
        assert_eq!(pos, vec!["f.json".to_string()]);
        assert_eq!(flags["noid-rpc"], vec!["http://127.0.0.1:9601".to_string()]);
        // every flag the usage text names is known
        for line in USAGE.split_whitespace() {
            let key: String = line.trim_start_matches(|c: char| !c.is_alphanumeric() && c != '-').chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
            if let Some(k) = key.strip_prefix("--") {
                if k.len() > 1 && !k.ends_with('-') && k.chars().next().is_some_and(|c| c.is_ascii_lowercase()) {
                    assert!(KNOWN_FLAGS.contains(&k) || BOOL_FLAGS.contains(&k), "--{k} is in the usage text but not known");
                }
            }
        }
    }

    use super::*;

    fn net_with(curl: bool, allow: bool) -> Net {
        Net { curl, curl_path: None, timeout: Duration::from_secs(1), allow_plain_http: allow }
    }

    #[test]
    fn plain_http_leaves_the_machine_only_with_the_flag() {
        for curl in [false, true] {
            let strict = net_with(curl, false);
            for ok in ["http://127.0.0.1:9601", "http://localhost:8545/x", "http://[::1]:1", "https://node.example/KEY"] {
                assert!(check_plain_http(&strict, ok).is_ok(), "{ok}");
            }
            for bad in ["http://10.0.0.5:9601/KEY123", "http://example.org", "HTTP://Example.org:80", "http://127.0.0.1@example.org/"] {
                let err = check_plain_http(&strict, bad).unwrap_err();
                assert!(err.contains("plain HTTP to a non-loopback host can be tampered with in transit"), "{bad}: {err}");
                assert!(err.contains("use https:// with --transport curl, or --allow-plain-http"), "{err}");
                assert!(!err.contains("KEY123"), "{err}");
            }
            // With the flag every http:// url passes this check.
            let lax = net_with(curl, true);
            for url in ["http://10.0.0.5:9601", "http://example.org", "http://127.0.0.1@example.org/"] {
                assert!(check_plain_http(&lax, url).is_ok(), "{url}");
            }
        }
    }

    #[test]
    fn open_url_applies_the_plain_http_rule_to_both_transports_before_any_connection() {
        // The refusal happens while the transport is built: nothing is resolved or connected here.
        for curl in [false, true] {
            let err = open_url(&net_with(curl, false), "http://10.0.0.5:9601").err().expect("refused");
            assert!(err.contains("plain HTTP to a non-loopback host"), "{err}");
            assert!(open_url(&net_with(curl, false), "http://127.0.0.1:9601").is_ok());
        }
        // https:// is for curl; the built-in client still says so.
        assert!(open_url(&net_with(true, false), "https://node.example/KEY").is_ok());
        let err = open_url(&net_with(false, false), "https://node.example").err().expect("unsupported");
        assert!(err.contains("--transport curl") && !err.contains("plain HTTP"), "{err}");
    }

    #[test]
    fn the_second_node_must_be_another_endpoint_and_a_shared_host_is_noted() {
        let v = |a: &str, b: &str| vec![a.to_string(), b.to_string()];
        // The same node under other spellings is refused, naming it without path or key.
        for (a, b) in [
            ("http://127.0.0.1:9601", "http://127.0.0.1:9601"),
            ("http://127.0.0.1:9601", " HTTP://LOCALHOST:9601/rpc "),
            ("https://rpc.example.org/v3/KEY1", "https://RPC.example.org:443/v3/KEY2"),
        ] {
            let err = check_distinct_endpoints("noid", &v(a, b), false).unwrap_err();
            assert!(err.starts_with("--noid-rpc: the second node must be a different endpoint (both are "), "{err}");
            assert!(!err.contains("KEY"), "{err}");
        }
        let err = check_distinct_endpoints("eth", &v("https://rpc.example.org/v3/KEY1", "https://rpc.example.org/v3/KEY2"), false).unwrap_err();
        assert_eq!(err, "--eth-rpc: the second node must be a different endpoint (both are https://rpc.example.org)");
        // Not parseable and identical: still refused.
        assert!(check_distinct_endpoints("eth", &v("nonsense", " NONSENSE"), false).is_err());
        // Another port on one host passes, with a note naming the host.
        let note = check_distinct_endpoints("noid", &v("http://127.0.0.1:9601", "http://localhost:9602"), false).unwrap().unwrap();
        assert!(note.contains("both nodes are on the host localhost") && note.contains("shares its network view"), "{note}");
        // Two hosts, or only one url: nothing to say.
        assert_eq!(check_distinct_endpoints("noid", &v("https://a.example.org", "https://b.example.org"), false).unwrap(), None);
        assert_eq!(check_distinct_endpoints("noid", &["http://127.0.0.1:9601".to_string()], false).unwrap(), None);
        assert_eq!(check_distinct_endpoints("noid", &[], false).unwrap(), None);
    }

    #[test]
    fn a_declared_remote_second_node_changes_the_text_of_the_note_and_nothing_else() {
        let v = |a: &str, b: &str| vec![a.to_string(), b.to_string()];
        // Through a tunnel the second node appears on localhost: the note says what was declared, what cannot be verified, and what still holds.
        let note = check_distinct_endpoints("noid", &v("http://127.0.0.1:9601", "http://127.0.0.1:9602"), true).unwrap().unwrap();
        assert!(note.contains("--noid-rpc2-is-remote declares") && note.contains("second node remote") && note.contains("on the host localhost"), "{note}");
        assert!(note.contains("cannot verify") && note.contains("weaker check than two on separate networks"), "{note}");
        assert!(!note.contains("shares its network view"), "{note}");
        // One short sentence: no second full stop and about half the length it had.
        assert!(note.len() < 300 && !note.contains(". "), "{note}");
        let eth = check_distinct_endpoints("eth", &v("http://127.0.0.1:8545", "http://localhost:8546/key"), true).unwrap().unwrap();
        assert!(eth.starts_with("--eth-rpc: ") && eth.contains("--eth-rpc2-is-remote declares") && !eth.contains("key"), "{eth}");
        // Without the flag the old note is unchanged.
        let old = check_distinct_endpoints("noid", &v("http://127.0.0.1:9601", "http://127.0.0.1:9602"), false).unwrap().unwrap();
        assert!(old.contains("shares its network view") && !old.contains("declares"), "{old}");
        // Nothing is relaxed: identical endpoints are refused whatever is declared, and two hosts still have nothing to say.
        assert!(check_distinct_endpoints("noid", &v("http://127.0.0.1:9601", "http://localhost:9601"), true).is_err());
        assert_eq!(check_distinct_endpoints("noid", &v("https://a.example.org", "https://b.example.org"), true).unwrap(), None);
        assert_eq!(check_distinct_endpoints("noid", &["http://127.0.0.1:9601".to_string()], true).unwrap(), None);
    }

    #[test]
    fn the_declared_remote_note_is_produced_on_every_call_with_the_flag_and_names_the_host_whatever_it_is() {
        let args = |extra: &[&str]| -> HashMap<String, Vec<String>> {
            let mut a: Vec<String> = ["--noid-rpc", "http://127.0.0.1:9601", "--noid-rpc", "http://127.0.0.1:9602"].iter().map(|s| s.to_string()).collect();
            a.extend(extra.iter().map(|s| s.to_string()));
            parse_flags(&a).unwrap().1
        };
        let net_ = net(&args(&[])).unwrap();
        // With the flag the note is among the source notes of every call (a tick prints them all), not silenced.
        for _ in 0..2 {
            let (_, _, notes) = chain_source(&args(&["--noid-rpc2-is-remote"]), "noid", &net_).unwrap();
            assert_eq!(notes.len(), 1, "{notes:?}");
            assert!(notes[0].contains("--noid-rpc2-is-remote declares"), "{notes:?}");
        }
        // Without it the old note, as before.
        let (_, _, notes) = chain_source(&args(&[]), "noid", &net_).unwrap();
        assert_eq!(notes.len(), 1, "{notes:?}");
        assert!(notes[0].contains("shares its network view"), "{notes:?}");
        // Two ports on one host that is not a loopback address: the note must not say "local ports"; it names the host.
        let v = |a: &str, b: &str| vec![a.to_string(), b.to_string()];
        let note = check_distinct_endpoints("noid", &v("https://node.example.org:9601", "https://node.example.org:9602"), true).unwrap().unwrap();
        assert!(note.contains("both endpoints are on the host node.example.org") && !note.contains("local port"), "{note}");
        assert!(note.contains("--noid-rpc2-is-remote declares the second node remote, which the tool cannot verify"), "{note}");
    }

    #[test]
    fn the_remote_declarations_are_boolean_flags_and_the_label_has_no_credentials() {
        let args: Vec<String> = ["--noid-rpc2-is-remote", "file.json", "--eth-rpc2-is-remote", "--eth-rpc", "A"].iter().map(|s| s.to_string()).collect();
        let (positional, flags) = parse_flags(&args).unwrap();
        assert_eq!(positional, vec!["file.json".to_string()]);
        assert!(flags.contains_key("noid-rpc2-is-remote") && flags.contains_key("eth-rpc2-is-remote"));
        assert_eq!(redact("https://user:pw@rpc.example.org:8545/v3/KEY?x=1"), "https://rpc.example.org:8545");
        assert_eq!(redact("http://127.0.0.1:9602"), "http://127.0.0.1:9602");
        assert_eq!(redact("https://rpc.example.org:8545#KEY"), "https://rpc.example.org:8545");
    }

    #[test]
    fn the_second_fixture_must_be_another_file() {
        let dir = std::env::temp_dir().join(format!("swap-cli-g3-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (a, b) = (dir.join("a.json"), dir.join("b.json"));
        std::fs::write(&a, "{}").unwrap();
        std::fs::write(&b, "{}").unwrap();
        let s = |p: &Path| p.to_string_lossy().to_string();
        let via_dots = format!("{}/./a.json", s(&dir));
        let err = check_distinct_fixtures("noid", &[s(&a), s(&a)]).unwrap_err();
        assert!(err.starts_with("--noid-fixture: the second fixture must be a different file (both are "), "{err}");
        assert!(check_distinct_fixtures("eth", &[s(&a), via_dots]).is_err());
        assert!(check_distinct_fixtures("eth", &[s(&a), s(&b)]).is_ok());
        assert!(check_distinct_fixtures("eth", &[s(&a)]).is_ok());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_new_boolean_flags_take_no_value() {
        let args: Vec<String> = ["--single-node-ok", "file.json", "--allow-plain-http", "--noid-rpc", "A", "--noid-rpc", "B"].iter().map(|s| s.to_string()).collect();
        let (positional, flags) = parse_flags(&args).unwrap();
        assert_eq!(positional, vec!["file.json".to_string()]);
        assert!(flags.contains_key("single-node-ok") && flags.contains_key("allow-plain-http"));
        assert_eq!(flags["noid-rpc"], vec!["A".to_string(), "B".to_string()]);
    }

    #[test]
    fn sol_mainnet_forbids_single_node_ok_and_requires_dual_sources() {
        use swap_cli::sol_params::SolProfileName;
        // SolMainnet rejects --single-node-ok even when 2 sources are given
        let err = validate_sol_tick_profile_sources(SolProfileName::SolMainnet, true, 2, 2).unwrap_err();
        assert!(err.contains("--single-node-ok"), "{err}");
        // SolMainnet rejects missing second Parano1d source
        let err = validate_sol_tick_profile_sources(SolProfileName::SolMainnet, false, 1, 2).unwrap_err();
        assert!(err.contains("--noid-rpc-2"), "{err}");
        // SolMainnet rejects missing second Solana source
        let err = validate_sol_tick_profile_sources(SolProfileName::SolMainnet, false, 2, 1).unwrap_err();
        assert!(err.contains("--sol-rpc-2"), "{err}");
        // SolMainnet passes only with 2+2 and no --single-node-ok
        assert!(validate_sol_tick_profile_sources(SolProfileName::SolMainnet, false, 2, 2).is_ok());
        // Devnet & Rehearsal permit single-node at transport layer
        assert!(validate_sol_tick_profile_sources(SolProfileName::SolDevnet, true, 1, 1).is_ok());
        assert!(validate_sol_tick_profile_sources(SolProfileName::SolRehearsal, false, 1, 1).is_ok());
    }

    #[test]
    fn sol_distinct_endpoints_rejects_same_origin_and_same_non_loopback_host() {
        let v = |a: &str, b: &str| vec![a.to_string(), b.to_string()];
        // Identical origins (including trailing slashes, case, default ports, API key paths, loopback aliases)
        for (a, b) in [
            ("http://127.0.0.1:8899", "http://127.0.0.1:8899/"),
            ("http://127.0.0.1:8899", "HTTP://LOCALHOST:8899/rpc"),
            ("https://api.devnet.solana.com", "https://API.DEVNET.SOLANA.COM:443/"),
            ("https://rpc.example.com/v1/KEY1", "https://rpc.example.com/v1/KEY2"),
        ] {
            let err = sol_check_distinct_endpoints("sol", &v(a, b), false).unwrap_err();
            assert!(err.contains("different endpoint"), "{a} vs {b}: {err}");
            assert!(!err.contains("KEY1") && !err.contains("KEY2"), "{err}");
        }
        // Same non-loopback host on different ports or schemes is ALSO refused for Solana!
        let err = sol_check_distinct_endpoints(
            "sol",
            &v("https://rpc.example.com:443", "https://rpc.example.com:8443"),
            false,
        )
        .unwrap_err();
        assert!(err.contains("different host") && err.contains("rpc.example.com"), "{err}");
        // Distinct loopback ports are accepted (with same-host note) for local testing / tunnels
        let note = sol_check_distinct_endpoints(
            "sol",
            &v("http://127.0.0.1:8899", "http://127.0.0.1:8900"),
            false,
        )
        .unwrap()
        .unwrap();
        assert!(note.contains("both nodes are on the host localhost"), "{note}");
        // Distinct non-loopback hosts pass cleanly with no note
        assert_eq!(
            sol_check_distinct_endpoints(
                "sol",
                &v("https://a.example.com", "https://b.example.com"),
                false,
            )
            .unwrap(),
            None
        );
    }

    #[test]
    fn sol_open_url_enforces_plain_http_and_auto_curl_for_https() {
        let strict = net_with(false, false);
        let err = sol_open_url(&strict, false, "http://evil.example.com/SECRET").err().unwrap();
        assert!(err.contains("plain HTTP to a non-loopback host"), "{err}");
        assert!(!err.contains("SECRET"), "{err}");
        // Loopback plain HTTP works over tcp
        let (_, lbl) = sol_open_url(&strict, false, "http://127.0.0.1:8899").unwrap();
        assert_eq!(lbl, "tcp http://127.0.0.1:8899");
        // https:// auto-selects curl when --transport was not explicitly given
        let (_, lbl) = sol_open_url(&strict, false, "https://api.devnet.solana.com/KEY").unwrap();
        assert_eq!(lbl, "curl https://api.devnet.solana.com");
        // Explicit --transport tcp refuses https://
        let err = sol_open_url(&strict, true, "https://api.devnet.solana.com").err().unwrap();
        assert!(err.contains("--transport curl"), "{err}");
        // Boolean flags parse without swallowing positional args
        let args: Vec<String> = ["--ignore-rotation-guard", "swap.json", "--sol-rpc2-is-remote"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let (pos, flags) = parse_flags(&args).unwrap();
        assert_eq!(pos, vec!["swap.json".to_string()]);
        assert!(flags.contains_key("ignore-rotation-guard") && flags.contains_key("sol-rpc2-is-remote"));
    }

    #[test]
    fn sol_open_url_validates_https_before_curl_and_ipv4_mapped_ipv6_dedups() {
        let strict = net_with(false, false);
        for bad in [
            "https://user:pass@api.devnet.solana.com/SECRETKEY",
            "https://api.devnet.solana.com:0/SECRETKEY",
            "https://api.devnet.solana.com:99999/SECRETKEY",
            "https://[not-ipv6]/SECRETKEY",
            "https://api.devnet.solana.com#frag",
            "https:///SECRETKEY",
            "ftp://api.devnet.solana.com/SECRETKEY",
        ] {
            let err = sol_open_url(&strict, false, bad).err().unwrap();
            assert!(!err.contains("SECRETKEY") && !err.contains("user:pass"), "{bad}: {err}");
        }
        // IPv4-mapped IPv6 normalizes to canonical IPv4 (`LOW-9`), so sol_check_distinct_endpoints refuses both!
        let err = sol_check_distinct_endpoints(
            "sol",
            &[
                "https://192.0.2.1:443/KEY1".to_string(),
                "https://[::ffff:192.0.2.1]/KEY2".to_string(),
            ],
            false,
        )
        .unwrap_err();
        assert!(err.contains("different endpoint"), "{err}");
        assert!(!err.contains("KEY1") && !err.contains("KEY2"), "{err}");
    }

    #[test]
    fn scrub_urls_strips_urls_credentials_paths_and_queries() {
        let urls = vec![
            "https://alice:s3cr3t@rpc.example.com:8443/v1/APIKEY?tok=XYZ".to_string(),
        ];
        let scrubbed = scrub_urls(
            "curl error on https://alice:s3cr3t@rpc.example.com:8443/v1/APIKEY?tok=XYZ and https://rpc.example.com:8443/v1/APIKEY?tok=XYZ",
            &urls,
        );
        assert!(!scrubbed.contains("s3cr3t") && !scrubbed.contains("APIKEY") && !scrubbed.contains("XYZ"), "{scrubbed}");
        assert!(scrubbed.contains("https://rpc.example.com:8443"), "{scrubbed}");
    }

    #[test]
    fn write_new_is_atomic_mode_600_and_never_overwrites_different() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("intent.hex");
        write_new(&path, b"deadbeef").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        // Same bytes succeeds idempotently.
        write_new(&path, b"deadbeef").unwrap();
        // Different bytes fails closed without modifying file.
        let err = write_new(&path, b"cafebabe").unwrap_err();
        assert!(err.contains("never overwritten"), "{err}");
        assert_eq!(std::fs::read(&path).unwrap(), b"deadbeef");
    }

    #[test]
    fn select_open_noid_instance_fails_closed_when_tracked_slot_missing() {
        use swap_cli::secret::Secret;
        use swap_cli::sol_params::{SolAsset, SolProfileName};
        use swap_cli::sol_swapfile::{SolSwapFile, SolSwapPublic};
        use swap_cli::solkey::pubkey_b58;
        use swap_cli::swapfile::{KdfParams, Passphrase};
        use swap_cli::watch::{NoidInstance, NoidInstanceStatus};

        let secret = Secret::from_bytes([0x42u8; 32]);
        let public = SolSwapPublic::build_alice(
            &secret,
            SolProfileName::SolDevnet,
            SolAsset::Sol,
            5_000_000,
            &pubkey_b58(&[0x11; 32]),
            &pubkey_b58(&[0x22; 32]),
            &pubkey_b58(&[0x33; 32]),
            None,
            &htlc_harness::addr([0xaa; 32]),
            &htlc_harness::addr([0xbb; 32]),
            10_000_000,
            10_000,
            params::TRIAL_START_HEIGHT + 1_000,
        )
        .unwrap();
        let mut bob = SolSwapFile::new_bob(public, None, 1_700_000_000).unwrap();
        bob.noid_funded_slot = Some((7, 42));

        // Only a different (slot=9, cid=99) matching instance is present -> MUST fail closed!
        let only_other = NoidObservation {
            instances: vec![NoidInstanceStatus {
                instance: NoidInstance {
                    slot_index: 9,
                    creation_id: 99,
                    amount_micronoid: 10_000_000,
                },
                matches_opening: Some(true),
                active_authority: None,
            }],
            ..Default::default()
        };
        let err = select_open_noid_instance(&bob, &only_other).unwrap_err();
        assert!(err.contains("slot=7") && err.contains("creation_id=42"), "{err}");

        // Adding the exact tracked instance picks (7, 42) even alongside another matching slot!
        let both = NoidObservation {
            instances: vec![
                only_other.instances[0].clone(),
                NoidInstanceStatus {
                    instance: NoidInstance {
                        slot_index: 7,
                        creation_id: 42,
                        amount_micronoid: 10_000_000,
                    },
                    matches_opening: Some(true),
                    active_authority: None,
                },
            ],
            ..Default::default()
        };
        let picked = select_open_noid_instance(&bob, &both).unwrap();
        assert_eq!((picked.slot_index, picked.creation_id), (7, 42));

        // Only when `noid_funded_slot` is None does unique `matches.len() == 1` apply.
        let alice = SolSwapFile::new_alice(
            bob.public.clone(),
            &secret,
            &Passphrase::new("pw"),
            &KdfParams::fast_for_tests(),
            1_700_000_000,
        )
        .unwrap();
        assert_eq!(select_open_noid_instance(&alice, &only_other).unwrap().slot_index, 9);
        assert!(select_open_noid_instance(&alice, &both).is_err());
    }

    #[test]
    fn sol_genesis_hash_override_validation_and_mainnet_refusal() {
        use swap_cli::sol_params::SolProfileName;
        use swap_cli::solkey::pubkey_b58;

        let empty = HashMap::new();
        assert_eq!(parse_sol_genesis_hash_override(&empty, SolProfileName::SolMainnet).unwrap(), None);
        assert_eq!(parse_sol_genesis_hash_override(&empty, SolProfileName::SolDevnet).unwrap(), None);

        let custom = pubkey_b58(&[0xaa; 32]);
        let mut with_custom = HashMap::new();
        with_custom.insert("sol-genesis-hash".into(), vec![custom.clone()]);
        let err_main = parse_sol_genesis_hash_override(&with_custom, SolProfileName::SolMainnet).unwrap_err();
        assert!(
            err_main.contains("--sol-genesis-hash is forbidden on sol-mainnet: Mainnet genesis hash is strictly pinned"),
            "{err_main}"
        );
        assert_eq!(
            parse_sol_genesis_hash_override(&with_custom, SolProfileName::SolDevnet).unwrap(),
            Some(custom.clone())
        );
        assert_eq!(
            parse_sol_genesis_hash_override(&with_custom, SolProfileName::SolRehearsal).unwrap(),
            Some(custom.clone())
        );

        let mut with_mainnet = HashMap::new();
        with_mainnet.insert(
            "sol-genesis-hash".into(),
            vec![swap_cli::sol_params::MAINNET_GENESIS_HASH.into()],
        );
        for prof in [SolProfileName::SolDevnet, SolProfileName::SolRehearsal] {
            let err_mm = parse_sol_genesis_hash_override(&with_mainnet, prof).unwrap_err();
            assert!(
                err_mm.contains("cannot be set to MAINNET_GENESIS_HASH on non-mainnet profiles"),
                "{err_mm}"
            );
        }

        let mut dup = HashMap::new();
        dup.insert("sol-genesis-hash".into(), vec![custom.clone(), custom]);
        assert!(parse_sol_genesis_hash_override(&dup, SolProfileName::SolDevnet)
            .unwrap_err()
            .contains("at most one --sol-genesis-hash"));

        let mut bad = HashMap::new();
        bad.insert("sol-genesis-hash".into(), vec!["not-valid-b58!".into()]);
        assert!(parse_sol_genesis_hash_override(&bad, SolProfileName::SolDevnet)
            .unwrap_err()
            .contains("--sol-genesis-hash: invalid Base58"));
    }

    #[test]
    fn sol_bundle_reads_swapfile_and_bundle_deterministically_with_zero_secret_leakage() {
        use swap_cli::secret::Secret;
        use swap_cli::sol_params::{SolAsset, SolProfileName};
        use swap_cli::sol_swapfile::{SolSwapFile, SolSwapPublic};
        use swap_cli::solkey::{parse_seed, pubkey_b58, SolKey};
        use swap_cli::swapfile::{KdfParams, Passphrase};

        let dir = tempfile::tempdir().unwrap();
        let alice_path = dir.path().join("alice.sol.json");
        let bob_path = dir.path().join("bob.sol.json");
        let bundle_path = dir.path().join("alice.bundle.json");

        let claim_secret_bytes = [0x42u8; 32];
        let claim_secret_hex = hex::encode(claim_secret_bytes);
        let sol_seed_hex = "55".repeat(32);
        let pass_str = "super-secret-passphrase-never-leaked-99";
        let secret = Secret::from_bytes(claim_secret_bytes);
        let pass = Passphrase::new(pass_str);
        let kdf = KdfParams::fast_for_tests();

        let public = SolSwapPublic::build_alice(
            &secret,
            SolProfileName::SolDevnet,
            SolAsset::Usdc,
            5_000_000,
            &pubkey_b58(&[0x11; 32]),
            &pubkey_b58(&[0x22; 32]),
            &pubkey_b58(&[0x33; 32]),
            Some(1_750_003_600),
            &htlc_harness::addr([0xaa; 32]),
            &htlc_harness::addr([0xbb; 32]),
            10_000_000,
            10_000,
            params::TRIAL_START_HEIGHT + 1_000,
        )
        .unwrap();
        let expected_digest = hex::encode(public.digest());
        assert_eq!(expected_digest.len(), 64);
        assert!(expected_digest.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));

        let mut alice = SolSwapFile::new_alice(public.clone(), &secret, &pass, &kdf, 1_750_000_000).unwrap();
        let alice_key = SolKey::new(parse_seed(&sol_seed_hex).unwrap(), [0x22u8; 32]).unwrap();
        alice.attach_sol_key(&alice_key, &pass, &kdf).unwrap();
        let sealed_ct = alice.sealed_secret.as_ref().unwrap().ciphertext.clone();
        let solkey_ct = alice.sol_key.as_ref().unwrap().sealed.ciphertext.clone();
        alice.save_new(&alice_path).unwrap();

        let mut bob = SolSwapFile::new_bob(public.clone(), None, 1_750_000_010).unwrap();
        bob.record_revealed_secret(&claim_secret_bytes).unwrap();
        bob.save_new(&bob_path).unwrap();

        std::fs::write(&bundle_path, serde_json::to_vec_pretty(&public).unwrap()).unwrap();

        // All three inputs (Alice swap file, Bob swap file, standalone bundle) produce identical canonical digest & check line.
        let expected_plain = format!(
            "bundle check: {} (opening_hex {} characters)\nbundle digest: {}",
            &expected_digest[..16],
            public.opening_hex.chars().count(),
            expected_digest
        );
        for p in [&alice_path, &bob_path, &bundle_path] {
            let loaded = read_sol_public_bounded(p).unwrap();
            assert_eq!(loaded, public);
            let plain = sol_bundle_format(&loaded, false).unwrap();
            assert_eq!(plain, expected_plain);

            let lines: Vec<&str> = plain.lines().collect();
            assert_eq!(lines.len(), 2);
            assert!(lines[0].starts_with(&format!("bundle check: {} ", &expected_digest[..16])));
            assert_eq!(lines[1], format!("bundle digest: {expected_digest}"));

            let json_text = sol_bundle_format(&loaded, true).unwrap();
            let j: serde_json::Value = serde_json::from_str(&json_text).unwrap();
            assert_eq!(j["chain"], "solana");
            assert_eq!(j["bundle_digest"], expected_digest);
            assert_eq!(j["bundle_check"], &expected_digest[..16]);
            assert_eq!(j["opening_hex_len"], public.opening_hex.chars().count() as u64);

            // Zero secret/ciphertext/passphrase leakage in plain or JSON output.
            for out in [&plain, &json_text] {
                assert!(!out.contains(&claim_secret_hex), "claim secret leaked");
                assert!(!out.contains(&sol_seed_hex), "sol key seed leaked");
                assert!(!out.contains(&sealed_ct), "sealed_secret ciphertext leaked");
                assert!(!out.contains(&solkey_ct), "sol_key ciphertext leaked");
                assert!(!out.contains(pass_str), "passphrase leaked");
                assert!(!out.contains("sealed_secret"), "sealed_secret key leaked");
                assert!(!out.contains("revealed_secret_hex"), "revealed_secret_hex key leaked");
            }
        }

        // End-to-end `run()` CLI dispatch succeeds with NO passphrase env var for positional, --swap, --bundle, and --json.
        let s = |x: &str| x.to_string();
        let a_str = alice_path.to_str().unwrap();
        let b_str = bundle_path.to_str().unwrap();
        run(&[s("sol"), s("bundle"), s(a_str)]).unwrap();
        run(&[s("sol"), s("bundle"), s(b_str)]).unwrap();
        run(&[s("sol"), s("bundle"), s("--swap"), s(a_str)]).unwrap();
        run(&[s("sol"), s("bundle"), s("--bundle"), s(b_str), s("--json")]).unwrap();
    }

    #[test]
    fn sol_bundle_fails_closed_on_malformed_tampered_missing_and_detects_term_changes() {
        use swap_cli::secret::Secret;
        use swap_cli::sol_params::{SolAsset, SolProfileName};
        use swap_cli::sol_swapfile::{SolSwapFile, SolSwapPublic};
        use swap_cli::solkey::pubkey_b58;
        use swap_cli::swapfile::{KdfParams, Passphrase};

        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("does-not-exist.sol.json");
        assert!(read_sol_public_bounded(&missing).is_err());

        // Directory is refused.
        assert!(read_sol_public_bounded(dir.path()).unwrap_err().contains("not a regular file"));

        // Malformed JSON containing a canary secret fails closed and NEVER leaks the canary.
        let canary = "deadbeefcafebabe0123456789abcdefdeadbeefcafebabe0123456789abcdef";
        let malformed = dir.path().join("malformed.sol.json");
        std::fs::write(&malformed, format!("{{\"sealed_secret\":\"{canary}\", broken")).unwrap();
        let err = read_sol_public_bounded(&malformed).unwrap_err();
        assert!(err.contains("invalid JSON"), "{err}");
        assert!(!err.contains(canary), "secret canary leaked in parse error: {err}");

        // Non-object JSON fails closed.
        let arr_path = dir.path().join("array.json");
        std::fs::write(&arr_path, "[1, 2, 3]").unwrap();
        assert!(read_sol_public_bounded(&arr_path).is_err());

        // Malformed swapfile with wrong typed secret field fails closed without leaking secret canary.
        let bad_swap = dir.path().join("bad-swap.sol.json");
        std::fs::write(
            &bad_swap,
            format!("{{\"version\":1,\"chain\":\"solana\",\"role\":\"alice\",\"public\":{{}},\"revealed_secret_hex\":\"{canary}\"}}"),
        )
        .unwrap();
        let err = read_sol_public_bounded(&bad_swap).unwrap_err();
        assert!(!err.contains(canary), "secret canary leaked in swapfile error: {err}");

        // Non-Solana swap file (`chain: "ethereum"`) fails closed.
        let eth_like = dir.path().join("eth-like.json");
        std::fs::write(&eth_like, r#"{"version":1,"chain":"ethereum","public":{}}"#).unwrap();
        assert!(read_sol_public_bounded(&eth_like)
            .unwrap_err()
            .contains("not a Solana swap file"));

        // Build a valid Solana bundle & swap file to test tampering.
        let secret = Secret::from_bytes([0x43u8; 32]);
        let public = SolSwapPublic::build_alice(
            &secret,
            SolProfileName::SolDevnet,
            SolAsset::Sol,
            5_000_000,
            &pubkey_b58(&[0x11; 32]),
            &pubkey_b58(&[0x22; 32]),
            &pubkey_b58(&[0x33; 32]),
            None,
            &htlc_harness::addr([0xaa; 32]),
            &htlc_harness::addr([0xbb; 32]),
            10_000_000,
            10_000,
            params::TRIAL_START_HEIGHT + 1_000,
        )
        .unwrap();
        let orig_digest = hex::encode(public.digest());

        // 1) Tampered hashlock / opening breaks `verify_terms()` -> fails closed!
        let mut bad_hl = public.clone();
        bad_hl.hashlock[0] ^= 0x01;
        let bad_hl_path = dir.path().join("bad-hl.bundle.json");
        std::fs::write(&bad_hl_path, serde_json::to_vec_pretty(&bad_hl).unwrap()).unwrap();
        assert!(read_sol_public_bounded(&bad_hl_path).is_err());

        // 2) Tampered deadline_height or opening_hex without rebuilding opening breaks `verify_terms()` -> fails closed!
        let mut bad_deadline = public.clone();
        bad_deadline.deadline_height += 1;
        let bad_deadline_path = dir.path().join("bad-deadline.bundle.json");
        std::fs::write(&bad_deadline_path, serde_json::to_vec_pretty(&bad_deadline).unwrap()).unwrap();
        assert!(read_sol_public_bounded(&bad_deadline_path).is_err());

        let mut bad_opening = public.clone();
        bad_opening.opening_hex.replace_range(0..2, if bad_opening.opening_hex.starts_with("ff") { "00" } else { "ff" });
        let bad_opening_path = dir.path().join("bad-opening.bundle.json");
        std::fs::write(&bad_opening_path, serde_json::to_vec_pretty(&bad_opening).unwrap()).unwrap();
        assert!(read_sol_public_bounded(&bad_opening_path).is_err());

        // 3) Duplicate JSON key in bundle fails closed!
        let orig_bundle_text = serde_json::to_string_pretty(&public).unwrap();
        let dup_key_text = orig_bundle_text.replacen('{', "{\"amount_micronoid\": 1,", 1);
        let dup_path = dir.path().join("dup.bundle.json");
        std::fs::write(&dup_path, &dup_key_text).unwrap();
        assert!(read_sol_public_bounded(&dup_path).is_err());

        // 4) Valid term changes (`sol.amount_units` +1 or `amount_micronoid` +1) MUST change the digest and check line!
        for (tag, altered) in [
            ("sol-amt", {
                let mut p = public.clone();
                p.sol.amount_units += 1;
                p
            }),
            ("noid-amt", {
                let mut p = public.clone();
                p.amount_micronoid += 1;
                p
            }),
        ] {
            let altered_path = dir.path().join(format!("altered-{tag}.bundle.json"));
            std::fs::write(&altered_path, serde_json::to_vec_pretty(&altered).unwrap()).unwrap();
            let loaded_altered = read_sol_public_bounded(&altered_path).unwrap();
            let altered_digest = hex::encode(loaded_altered.digest());
            assert_ne!(altered_digest, orig_digest, "{tag}: digest must change");
            assert_ne!(&altered_digest[..16], &orig_digest[..16], "{tag}: check prefix must change");
            let altered_out = sol_bundle_format(&loaded_altered, false).unwrap();
            assert!(altered_out.contains(&format!("bundle digest: {altered_digest}")));
            assert!(altered_out.contains(&format!("bundle check: {} ", &altered_digest[..16])));
        }
        let altered_path = dir.path().join("altered-sol-amt.bundle.json");

        // 5) Tampered swapfile with invalid chain/terms fails closed without leaking secret.
        let pass = Passphrase::new("pw-test-bundle-123456");
        let mut alice = SolSwapFile::new_alice(
            public,
            &secret,
            &pass,
            &KdfParams::fast_for_tests(),
            1_750_000_000,
        )
        .unwrap();
        alice.public.sol.mint = pubkey_b58(&[0x99; 32]);
        let bad_mint_swap = dir.path().join("bad-mint.sol.json");
        std::fs::write(&bad_mint_swap, serde_json::to_vec_pretty(&alice).unwrap()).unwrap();
        assert!(read_sol_public_bounded(&bad_mint_swap).is_err());

        // 6) CLI flag discipline: disallowed flags & ambiguous targets fail closed.
        let s = |x: &str| x.to_string();
        let p = altered_path.to_str().unwrap();
        assert!(run(&[s("sol"), s("bundle")]).is_err());
        assert!(run(&[s("sol"), s("bundle"), s(p), s(p)]).is_err());
        assert!(run(&[s("sol"), s("bundle"), s(p), s("--swap"), s(p)]).is_err());
        assert!(run(&[s("sol"), s("bundle"), s(p), s("--passphrase-env"), s("SWAP_PASSPHRASE")]).is_err());
        assert!(run(&[s("sol"), s("bundle"), s(p), s("--write")]).is_err());
    }

    fn write_passphrase_file(dir: &Path, name: &str, text: &str) -> String {
        let p = dir.join(name);
        std::fs::write(&p, text).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        p.to_str().unwrap().to_string()
    }

    /// Tiny local loopback JSON-RPC HTTP server for testing `sol wallet` CLI end-to-end
    /// (including `sol-mainnet` dual-node rules, agreement, and disagreement).
    fn spawn_mock_noid_http_server(
        tip: u64,
        tip_time: u64,
        anchor: [u8; 32],
        wallet_addr: String,
        wallet_coins: Vec<(u32, u64, u64)>,
        contract_root: String,
        contract_instances: Vec<(u32, u64, u64)>,
    ) -> (String, std::sync::Arc<std::sync::atomic::AtomicBool>, std::thread::JoinHandle<()>) {
        use std::io::{Read as _, Write as _};
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_bg = Arc::clone(&stop);

        let handle = std::thread::spawn(move || {
            let anchor_hex = hex::encode(anchor);
            while !stop_bg.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                        let mut buf = Vec::new();
                        let mut tmp = [0u8; 4096];
                        let mut header_end = None;
                        let mut content_len = 0usize;
                        loop {
                            match stream.read(&mut tmp) {
                                Ok(0) => break,
                                Ok(n) => {
                                    buf.extend_from_slice(&tmp[..n]);
                                    if header_end.is_none() {
                                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                                            header_end = Some(pos + 4);
                                            let hdr = String::from_utf8_lossy(&buf[..pos]);
                                            for line in hdr.lines() {
                                                if let Some(v) = line
                                                    .to_ascii_lowercase()
                                                    .strip_prefix("content-length:")
                                                {
                                                    content_len = v.trim().parse().unwrap_or(0);
                                                }
                                            }
                                        }
                                    }
                                    if let Some(he) = header_end {
                                        if buf.len() >= he + content_len {
                                            break;
                                        }
                                    }
                                }
                                Err(_) => break,
                            }
                        }
                        let body = header_end
                            .map(|he| &buf[he..buf.len().min(he + content_len)])
                            .unwrap_or(&[]);
                        let req: serde_json::Value =
                            serde_json::from_slice(body).unwrap_or(serde_json::Value::Null);
                        let id = req.get("id").cloned().unwrap_or(serde_json::json!(1));
                        let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
                        let params = req.get("params").cloned().unwrap_or(serde_json::json!([]));
                        let result = match method {
                            "paranoid_blockCount" => serde_json::json!(tip),
                            "paranoid_getBlockHeader" => serde_json::json!({ "timestamp": tip_time }),
                            "paranoid_getEpochAnchor" => serde_json::json!(anchor_hex),
                            "paranoid_estimateFeeDetailed" => {
                                let n_out = params.get(1).and_then(|v| v.as_u64()).unwrap_or(1);
                                let fee = if n_out >= 2 { 12_000u64 } else { 10_000u64 };
                                serde_json::json!({ "fee_micronoid": fee })
                            }
                            "paranoid_getSlotHintsSalted" => {
                                let count = params.get(0).and_then(|v| v.as_u64()).unwrap_or(1) as u32;
                                let hints: Vec<u32> = (700..700 + count).collect();
                                serde_json::json!(hints)
                            }
                            "paranoid_getSlotsByOwner" => {
                                let owner = params.get(0).and_then(|v| v.as_str()).unwrap_or("");
                                let slots: Vec<serde_json::Value> = if owner == wallet_addr {
                                    wallet_coins
                                        .iter()
                                        .map(|(s, v, cid)| {
                                            serde_json::json!({
                                                "slot_index": s,
                                                "value": v,
                                                "creation_id": cid,
                                                "owner": wallet_addr,
                                                "empty": false,
                                            })
                                        })
                                        .collect()
                                } else {
                                    vec![]
                                };
                                serde_json::json!(slots)
                            }
                            "paranoid_getObjectInstances" => {
                                let slots: Vec<serde_json::Value> = contract_instances
                                    .iter()
                                    .map(|(s, v, cid)| {
                                        serde_json::json!({
                                            "slot_index": s,
                                            "value": v,
                                            "creation_id": cid,
                                            "owner": contract_root,
                                            "empty": false,
                                        })
                                    })
                                    .collect();
                                serde_json::json!({
                                    "height": tip,
                                    "slots": slots,
                                    "next_slot": serde_json::Value::Null,
                                })
                            }
                            "paranoid_getObjectStatus" => {
                                let req_slot = params.get(1).and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                                let slot_val = contract_instances
                                    .iter()
                                    .find(|(s, _, _)| *s == req_slot)
                                    .map(|(s, v, cid)| {
                                        serde_json::json!({
                                            "slot_index": s,
                                            "value": v,
                                            "creation_id": cid,
                                            "owner": contract_root,
                                            "empty": false,
                                        })
                                    });
                                serde_json::json!({
                                    "matches_opening": slot_val.is_some(),
                                    "active_authority": wallet_addr,
                                    "tip_height": tip,
                                    "slot": slot_val,
                                })
                            }
                            "paranoid_getMempoolStats" => {
                                serde_json::json!({ "fee_floor": 1000 })
                            }
                            "paranoid_getMempoolInfo" => {
                                serde_json::json!({ "txs": [] })
                            }
                            "paranoid_getPendingObjectCalls" => serde_json::json!([]),
                            "paranoid_submitTxIntent" => {
                                let intent_hex = params.get(0).and_then(|v| v.as_str()).unwrap_or("");
                                let bytes = hex::decode(intent_hex).unwrap_or_default();
                                let txid = if let Ok(p) = noid_tx::PagedSpendIntent::from_bytes(&bytes) {
                                    noid_tx::hash_paged_spend(&p.pages).unwrap()
                                } else {
                                    let obj = noid_tx::experimental_object::ObjectIntent::from_bytes(&bytes).unwrap();
                                    noid_tx::hash_paged_spend(&obj.spend.pages).unwrap()
                                };
                                serde_json::json!(hex::encode(txid.0))
                            }
                            _ => serde_json::Value::Null,
                        };
                        let resp_body = serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": result,
                        })
                        .to_string();
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            resp_body.len(),
                            resp_body
                        );
                        let _ = stream.write_all(resp.as_bytes());
                        let _ = stream.flush();
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });
        (format!("http://127.0.0.1:{}", addr.port()), stop, handle)
    }

    #[test]
    fn sol_new_alice_wallet_sol_claim_embedded_and_sol_wallet_cli_profile_rules() {
        use swap_cli::sol_swapfile::{SolPhase, SolSwapFile};
        use swap_cli::solkey::pubkey_b58;
        use swap_cli::wallet::key::WalletFile;

        let dir = tempfile::tempdir().unwrap();
        let s = |x: &str| x.to_string();
        let pass_file = write_passphrase_file(dir.path(), "pass.txt", "sol-cli-wallet-passphrase-12345\n");
        let pass = Passphrase::new("sol-cli-wallet-passphrase-12345");
        let kdf = KdfParams::fast_for_tests();

        // Create standalone WalletFile
        let wallet_key = WalletKey::from_secret(Secret::from_bytes([0x6au8; 32]));
        let wallet_file_path = dir.path().join("alice.wallet.json");
        WalletFile::create(&wallet_key, &pass, &kdf)
            .unwrap()
            .save_new(&wallet_file_path)
            .unwrap();
        let wf = wallet_file_path.to_str().unwrap();

        let bob_noid = swap_cli::htlc_harness::addr([0xbb; 32]).to_bech32();
        let payout_noid = swap_cli::htlc_harness::addr([0xcc; 32]).to_bech32();
        let prog_dev = pubkey_b58(&[0x11; 32]);
        let prog_main = pubkey_b58(&swap_cli::sol_params::SOL_MAINNET.pinned_program_id.unwrap());
        let alice_sol = pubkey_b58(&[0x22; 32]);
        let bob_sol = pubkey_b58(&[0x33; 32]);
        let h_create = ((params::TRIAL_START_HEIGHT / params::B_EPOCH) + 3) * params::B_EPOCH + 20;
        let h_str = h_create.to_string();
        let reg = dir.path().join("registry.json");
        let reg_str = reg.to_str().unwrap();

        // 1. Pairing rules on `sol new-alice`: --wallet without --payout and --payout without --wallet MUST fail
        let bad_out = dir.path().join("bad.sol.json");
        let bad_bundle = dir.path().join("bad.bundle.json");
        let err = run(&[
            s("sol"), s("new-alice"),
            s("--out"), s(bad_out.to_str().unwrap()),
            s("--bundle"), s(bad_bundle.to_str().unwrap()),
            s("--profile"), s("sol-devnet"),
            s("--asset"), s("sol"),
            s("--sol-amount-units"), s("5000000"),
            s("--program-id"), s(&prog_dev),
            s("--alice-receiver"), s(&alice_sol),
            s("--bob-sender"), s(&bob_sol),
            s("--bob-noid"), s(&bob_noid),
            s("--amount-micronoid"), s("10000000"),
            s("--fee-estimate"), s("10000"),
            s("--h-create"), s(&h_str),
            s("--wallet"), s(wf),
            s("--passphrase-file"), s(&pass_file),
            s("--fast-kdf"),
            s("--registry"), s(reg_str),
        ])
        .unwrap_err();
        assert!(err.contains("--wallet requires --payout"), "{err}");

        let err = run(&[
            s("sol"), s("new-alice"),
            s("--out"), s(bad_out.to_str().unwrap()),
            s("--bundle"), s(bad_bundle.to_str().unwrap()),
            s("--profile"), s("sol-devnet"),
            s("--asset"), s("sol"),
            s("--sol-amount-units"), s("5000000"),
            s("--program-id"), s(&prog_dev),
            s("--alice-receiver"), s(&alice_sol),
            s("--bob-sender"), s(&bob_sol),
            s("--alice-noid"), s(&wallet_key.address().to_bech32()),
            s("--bob-noid"), s(&bob_noid),
            s("--amount-micronoid"), s("10000000"),
            s("--fee-estimate"), s("10000"),
            s("--h-create"), s(&h_str),
            s("--payout"), s(&payout_noid),
            s("--passphrase-file"), s(&pass_file),
            s("--fast-kdf"),
            s("--registry"), s(reg_str),
        ])
        .unwrap_err();
        assert!(err.contains("--payout requires --wallet"), "{err}");

        // 2. Create Alice sol-devnet swap WITH `--wallet` + `--payout` (omitting `--alice-noid` auto-fills wallet address!)
        let dev_swap = dir.path().join("alice-dev.sol.json");
        let dev_bundle = dir.path().join("alice-dev.bundle.json");
        run(&[
            s("sol"), s("new-alice"),
            s("--out"), s(dev_swap.to_str().unwrap()),
            s("--bundle"), s(dev_bundle.to_str().unwrap()),
            s("--profile"), s("sol-devnet"),
            s("--asset"), s("sol"),
            s("--sol-amount-units"), s("5000000"),
            s("--program-id"), s(&prog_dev),
            s("--alice-receiver"), s(&alice_sol),
            s("--bob-sender"), s(&bob_sol),
            s("--bob-noid"), s(&bob_noid),
            s("--amount-micronoid"), s("10000000"),
            s("--fee-estimate"), s("10000"),
            s("--h-create"), s(&h_str),
            s("--wallet"), s(wf),
            s("--payout"), s(&payout_noid),
            s("--passphrase-file"), s(&pass_file),
            s("--fast-kdf"),
            s("--registry"), s(reg_str),
        ])
        .unwrap();

        let loaded_dev = SolSwapFile::load(&dev_swap).unwrap();
        assert_eq!(loaded_dev.public.alice_noid, wallet_key.address().to_bech32());
        assert_eq!(
            loaded_dev.wallet.as_ref().unwrap().payout.as_deref(),
            Some(payout_noid.as_str())
        );
        assert_eq!(
            loaded_dev.decrypt_noid_wallet(&pass).unwrap().master().bytes(),
            wallet_key.master().bytes()
        );

        // 3. `sol wallet address` & `sol wallet export`
        let dev_s = dev_swap.to_str().unwrap();
        run(&[s("sol"), s("wallet"), s("address"), s("--swap"), s(dev_s), s("--json")]).unwrap();
        assert!(run(&[
            s("sol"), s("wallet"), s("export"),
            s("--swap"), s(dev_s),
            s("--passphrase-file"), s(&pass_file),
        ])
        .is_err());
        run(&[
            s("sol"), s("wallet"), s("export"),
            s("--swap"), s(dev_s),
            s("--i-understand-this-is-the-key"),
            s("--passphrase-file"), s(&pass_file),
            s("--json"),
        ])
        .unwrap();

        // 4. `sol claim` (Alice branch) using embedded wallet WITHOUT `--wallet` flag!
        let mut refund_swap = loaded_dev.clone();
        refund_swap.phase = SolPhase::NoidFunded;
        refund_swap.noid_funded_slot = Some((19, 1234));
        let refund_path = dir.path().join("alice-refund.sol.json");
        refund_swap.save_new(&refund_path).unwrap();
        let d = refund_swap.public.deadline_height;
        let mut rec_tip = d - 1;
        while matches!(
            refund_swap.public.sol.profile.gates().rotation_guard(rec_tip + 1),
            swap_cli::params::RotationGuard::WaitForBoundary { .. }
        ) {
            rec_tip += 1;
        }
        let (srv_rec_url, srv_rec_stop, srv_rec_h) = spawn_mock_noid_http_server(
            rec_tip,
            now_unix().saturating_sub(10),
            [0x5au8; 32],
            wallet_key.address().to_bech32(),
            vec![(10, 12_000_000, 100)],
            refund_swap.public.contract_root.clone(),
            vec![(19, refund_swap.public.amount_micronoid, 1234)],
        );
        // `sol claim` Alice dry-run WITHOUT `--wallet` decrypts embedded wallet & proves refund!
        run(&[
            s("sol"), s("claim"),
            s("--swap"), s(refund_path.to_str().unwrap()),
            s("--noid-rpc"), s(&srv_rec_url),
            s("--passphrase-file"), s(&pass_file),
        ])
        .unwrap();
        // `sol wallet recover` dry-run with `--single-node-ok` on devnet
        run(&[
            s("sol"), s("wallet"), s("recover"),
            s("--swap"), s(refund_path.to_str().unwrap()),
            s("--noid-rpc"), s(&srv_rec_url),
            s("--single-node-ok"),
            s("--passphrase-file"), s(&pass_file),
            s("--json"),
        ])
        .unwrap();
        srv_rec_stop.store(true, std::sync::atomic::Ordering::Relaxed);
        let _ = srv_rec_h.join();

        // 5. `sol-mainnet` strict profile rules on `sol wallet`:
        let main_swap = dir.path().join("alice-main.sol.json");
        let main_bundle = dir.path().join("alice-main.bundle.json");
        run(&[
            s("sol"), s("new-alice"),
            s("--out"), s(main_swap.to_str().unwrap()),
            s("--bundle"), s(main_bundle.to_str().unwrap()),
            s("--profile"), s("sol-mainnet"),
            s("--asset"), s("sol"),
            s("--sol-amount-units"), s("5000000"),
            s("--program-id"), s(&prog_main),
            s("--alice-receiver"), s(&alice_sol),
            s("--bob-sender"), s(&bob_sol),
            s("--bob-noid"), s(&bob_noid),
            s("--amount-micronoid"), s("10000000"),
            s("--fee-estimate"), s("10000"),
            s("--h-create"), s(&h_str),
            s("--wallet"), s(wf),
            s("--payout"), s(&payout_noid),
            s("--passphrase-file"), s(&pass_file),
            s("--fast-kdf"),
            s("--registry"), s(reg_str),
        ])
        .unwrap();
        let main_s = main_swap.to_str().unwrap();
        let loaded_main = SolSwapFile::load(&main_swap).unwrap();

        // Mainnet refuses single node
        let err = run(&[
            s("sol"), s("wallet"), s("balance"),
            s("--swap"), s(main_s),
            s("--noid-rpc"), s("http://127.0.0.1:19991"),
        ])
        .unwrap_err();
        assert!(err.contains("sol-mainnet requires two independent Parano1d RPCs"), "{err}");

        // Mainnet forbids --single-node-ok
        let err = run(&[
            s("sol"), s("wallet"), s("balance"),
            s("--swap"), s(main_s),
            s("--noid-rpc"), s("http://127.0.0.1:19991"),
            s("--single-node-ok"),
        ])
        .unwrap_err();
        assert!(err.contains("sol-mainnet forbids --single-node-ok"), "{err}");

        // Mainnet forbids --allow-plain-http
        let err = run(&[
            s("sol"), s("wallet"), s("balance"),
            s("--swap"), s(main_s),
            s("--noid-rpc"), s("http://10.0.0.1:9601"),
            s("--noid-rpc-2"), s("http://10.0.0.2:9601"),
            s("--allow-plain-http"),
        ])
        .unwrap_err();
        assert!(err.contains("sol-mainnet forbids --allow-plain-http"), "{err}");

        // Mainnet refuses remote plain http:// without --allow-plain-http
        let err = run(&[
            s("sol"), s("wallet"), s("balance"),
            s("--swap"), s(main_s),
            s("--noid-rpc"), s("http://10.0.0.1:9601"),
            s("--noid-rpc-2"), s("http://10.0.0.2:9601"),
        ])
        .unwrap_err();
        assert!(err.contains("plain HTTP to a non-loopback host"), "{err}");

        // 6. Live loopback dual-RPC tests on `sol-mainnet`: agreement succeeds for balance + fund dry-run; disagreement fails closed!
        let now_s = now_unix().saturating_sub(10);
        let (u1, s1, h1) = spawn_mock_noid_http_server(
            h_create,
            now_s,
            [0x77u8; 32],
            wallet_key.address().to_bech32(),
            vec![(10, 12_000_000, 100)],
            loaded_main.public.contract_root.clone(),
            vec![],
        );
        let (u2_ok, s2_ok, h2_ok) = spawn_mock_noid_http_server(
            h_create + 1,
            now_s,
            [0x77u8; 32],
            wallet_key.address().to_bech32(),
            vec![(10, 12_000_000, 100)],
            loaded_main.public.contract_root.clone(),
            vec![],
        );
        let (u2_bad, s2_bad, h2_bad) = spawn_mock_noid_http_server(
            h_create + 10,
            now_s,
            [0x77u8; 32],
            wallet_key.address().to_bech32(),
            vec![(10, 12_000_000, 100)],
            loaded_main.public.contract_root.clone(),
            vec![],
        );

        // Dual loopback `sol-mainnet` balance (passphrase-free) + fund (dry-run) succeed!
        run(&[
            s("sol"), s("wallet"), s("balance"),
            s("--swap"), s(main_s),
            s("--noid-rpc"), s(&u1),
            s("--noid-rpc-2"), s(&u2_ok),
            s("--json"),
        ])
        .unwrap();
        run(&[
            s("sol"), s("wallet"), s("fund"),
            s("--swap"), s(main_s),
            s("--noid-rpc"), s(&u1),
            s("--noid-rpc-2"), s(&u2_ok),
            s("--passphrase-file"), s(&pass_file),
            s("--json"),
        ])
        .unwrap();

        // Dual-RPC tip height disagreement (> 2 blocks) fails closed!
        let err = run(&[
            s("sol"), s("wallet"), s("balance"),
            s("--swap"), s(main_s),
            s("--noid-rpc"), s(&u1),
            s("--noid-rpc-2"), s(&u2_bad),
        ])
        .unwrap_err();
        assert!(err.contains("dual-RPC Parano1d tip height disagreement"), "{err}");

        s1.store(true, std::sync::atomic::Ordering::Relaxed);
        s2_ok.store(true, std::sync::atomic::Ordering::Relaxed);
        s2_bad.store(true, std::sync::atomic::Ordering::Relaxed);
        let _ = h1.join();
        let _ = h2_ok.join();
        let _ = h2_bad.join();
    }

    #[test]
    fn sol_wallet_balance_has_pending_record_reflects_in_flight_vs_settled_records_and_stale_fund_blocks() {
        use swap_cli::sol_swapfile::{SolPhase, SolSwapFile};
        use swap_cli::solkey::pubkey_b58;
        use swap_cli::wallet::key::WalletFile;
        use swap_cli::wallet::persist::{record_path, SendKind, SendRecord};

        let dir = tempfile::tempdir().unwrap();
        let s = |x: &str| x.to_string();
        let pass_file = write_passphrase_file(dir.path(), "pass.txt", "sol-pending-record-passphrase-12345\n");
        let pass = Passphrase::new("sol-pending-record-passphrase-12345");
        let kdf = KdfParams::fast_for_tests();

        let wallet_key = WalletKey::from_secret(Secret::from_bytes([0x6bu8; 32]));
        let wallet_file_path = dir.path().join("alice.wallet.json");
        WalletFile::create(&wallet_key, &pass, &kdf)
            .unwrap()
            .save_new(&wallet_file_path)
            .unwrap();

        let bob_noid = swap_cli::htlc_harness::addr([0xbb; 32]).to_bech32();
        let payout_noid = swap_cli::htlc_harness::addr([0xcc; 32]).to_bech32();
        let prog_dev = pubkey_b58(&[0x11; 32]);
        let alice_sol = pubkey_b58(&[0x22; 32]);
        let bob_sol = pubkey_b58(&[0x33; 32]);
        let h_create = ((params::TRIAL_START_HEIGHT / params::B_EPOCH) + 3) * params::B_EPOCH + 20;
        let h_str = h_create.to_string();
        let reg = dir.path().join("registry.json");

        let swap_path = dir.path().join("alice-pending.sol.json");
        let bundle_path = dir.path().join("alice-pending.bundle.json");
        run(&[
            s("sol"), s("new-alice"),
            s("--out"), s(swap_path.to_str().unwrap()),
            s("--bundle"), s(bundle_path.to_str().unwrap()),
            s("--profile"), s("sol-devnet"),
            s("--asset"), s("sol"),
            s("--sol-amount-units"), s("5000000"),
            s("--program-id"), s(&prog_dev),
            s("--alice-receiver"), s(&alice_sol),
            s("--bob-sender"), s(&bob_sol),
            s("--bob-noid"), s(&bob_noid),
            s("--amount-micronoid"), s("10000000"),
            s("--fee-estimate"), s("10000"),
            s("--h-create"), s(&h_str),
            s("--wallet"), s(wallet_file_path.to_str().unwrap()),
            s("--payout"), s(&payout_noid),
            s("--passphrase-file"), s(&pass_file),
            s("--fast-kdf"),
            s("--registry"), s(reg.to_str().unwrap()),
        ])
        .unwrap();

        let mut file = SolSwapFile::load(&swap_path).unwrap();
        let swap_s = swap_path.to_str().unwrap();
        let now_fresh = now_unix().saturating_sub(10);

        let query_balance = |rpc_url: &str| -> serde_json::Value {
            let mut flags = HashMap::new();
            flags.insert("swap".to_string(), vec![swap_s.to_string()]);
            flags.insert("noid-rpc".to_string(), vec![rpc_url.to_string()]);
            flags.insert("single-node-ok".to_string(), vec![]);
            flags.insert("json".to_string(), vec![]);
            sol_wallet_balance_json(&[], &flags).unwrap()
        };

        // 1. Fresh swap with no SendRecords -> has_pending_record == false.
        let (u_init, stop_init, h_init) = spawn_mock_noid_http_server(
            h_create,
            now_fresh,
            [0x44u8; 32],
            wallet_key.address().to_bech32(),
            vec![(10, 12_000_000, 100)],
            file.public.contract_root.clone(),
            vec![],
        );
        let b_init = query_balance(&u_init);
        assert_eq!(b_init["has_pending_record"], serde_json::json!(false));

        // First `sol wallet fund --submit` records `.wallet-deposit.json` at `h_create`.
        run(&[
            s("sol"), s("wallet"), s("fund"),
            s("--swap"), s(swap_s),
            s("--noid-rpc"), s(&u_init),
            s("--single-node-ok"),
            s("--submit"),
            s("--passphrase-file"), s(&pass_file),
        ])
        .unwrap();
        stop_init.store(true, std::sync::atomic::Ordering::Relaxed);
        let _ = h_init.join();

        // Advance past DEPOSIT_CONFIRMATIONS and submit funding to create `.wallet-fund.json`.
        let (u_fund, stop_fund, h_fund) = spawn_mock_noid_http_server(
            h_create + flow::DEPOSIT_CONFIRMATIONS,
            now_fresh,
            [0x44u8; 32],
            wallet_key.address().to_bech32(),
            vec![(10, 12_000_000, 100)],
            file.public.contract_root.clone(),
            vec![],
        );
        run(&[
            s("sol"), s("wallet"), s("fund"),
            s("--swap"), s(swap_s),
            s("--noid-rpc"), s(&u_fund),
            s("--single-node-ok"),
            s("--submit"),
            s("--passphrase-file"), s(&pass_file),
        ])
        .unwrap();
        let fund_rec = SendRecord::load(&record_path(&swap_path, SendKind::Fund), &file.public.digest())
            .unwrap()
            .expect(".wallet-fund.json must exist");

        // 2. Active in-flight `.wallet-fund.json` -> has_pending_record == true!
        let b_inflight = query_balance(&u_fund);
        assert_eq!(
            b_inflight["has_pending_record"],
            serde_json::json!(true),
            "in-flight wallet-fund.json must report has_pending_record=true"
        );
        stop_fund.store(true, std::sync::atomic::Ordering::Relaxed);
        let _ = h_fund.join();

        // 3. MEDIUM-2: Stale single-node `--noid-rpc` MUST fail closed on `sol wallet fund`
        // even when `.wallet-fund.json` exists and is past `last_valid_height` (`Next::Rebuild`).
        let stale_ts = now_unix().saturating_sub(swap_cli::sol_engine::MAX_NOID_TIP_LAG_S + 120);
        let (u_stale, stop_stale, h_stale) = spawn_mock_noid_http_server(
            fund_rec.last_valid_height() + 1,
            stale_ts,
            [0x45u8; 32],
            wallet_key.address().to_bech32(),
            vec![(10, 12_000_000, 100)],
            file.public.contract_root.clone(),
            vec![],
        );
        let stale_err = run(&[
            s("sol"), s("wallet"), s("fund"),
            s("--swap"), s(swap_s),
            s("--noid-rpc"), s(&u_stale),
            s("--single-node-ok"),
            s("--passphrase-file"), s(&pass_file),
        ])
        .unwrap_err();
        assert!(
            stale_err.contains("Parano1d RPC (--noid-rpc):"),
            "expected fail-closed stale tip error on sol wallet fund, got: {stale_err}"
        );
        stop_stale.store(true, std::sync::atomic::Ordering::Relaxed);
        let _ = h_stale.join();

        // 4. Settled/refunded swap whose `.wallet-fund.json` still exists on disk (inputs spent,
        // `noid_funded_slot` recorded, tip >= `final_after_tip`) -> has_pending_record == false!
        file.phase = SolPhase::Settled;
        file.noid_funded_slot = Some((700, 1234));
        file.save(&swap_path).unwrap();

        let post_fund_tip = fund_rec.final_after_tip();
        let (u_settled, stop_settled, h_settled) = spawn_mock_noid_http_server(
            post_fund_tip,
            now_fresh,
            [0x46u8; 32],
            wallet_key.address().to_bech32(),
            vec![(701, 1_988_000, 101)], // change coin only; original funding input (10, _, 100) is spent!
            file.public.contract_root.clone(),
            vec![],
        );
        let b_settled = query_balance(&u_settled);
        assert_eq!(
            b_settled["has_pending_record"],
            serde_json::json!(false),
            "settled swap with spent wallet-fund.json past final_after_tip must report has_pending_record=false"
        );

        // 5. Submit sweep on the settled change coin -> active `.wallet-sweep.json` reports has_pending_record == true!
        let mut sweep_tip = post_fund_tip;
        while matches!(
            file.public.sol.profile.gates().rotation_guard(sweep_tip + 1),
            swap_cli::params::RotationGuard::WaitForBoundary { .. }
        ) {
            sweep_tip += 1;
        }
        stop_settled.store(true, std::sync::atomic::Ordering::Relaxed);
        let _ = h_settled.join();

        let (u_sweep, stop_sweep, h_sweep) = spawn_mock_noid_http_server(
            sweep_tip,
            now_fresh,
            [0x47u8; 32],
            wallet_key.address().to_bech32(),
            vec![(701, 1_988_000, 101)],
            file.public.contract_root.clone(),
            vec![],
        );
        run(&[
            s("sol"), s("wallet"), s("sweep"),
            s("--swap"), s(swap_s),
            s("--noid-rpc"), s(&u_sweep),
            s("--single-node-ok"),
            s("--submit"),
            s("--passphrase-file"), s(&pass_file),
        ])
        .unwrap();
        let sweep_rec = SendRecord::load(&record_path(&swap_path, SendKind::Sweep), &file.public.digest())
            .unwrap()
            .expect(".wallet-sweep.json must exist");

        // While sweep inputs are still unspent -> has_pending_record == true.
        let b_sweep_unspent = query_balance(&u_sweep);
        assert_eq!(
            b_sweep_unspent["has_pending_record"],
            serde_json::json!(true),
            "in-flight wallet-sweep.json must report has_pending_record=true"
        );
        stop_sweep.store(true, std::sync::atomic::Ordering::Relaxed);
        let _ = h_sweep.join();

        // Sweep inputs spent, but tip < sweep_rec.final_after_tip() -> still waiting for finality (true).
        let (u_sweep_wait, stop_sweep_wait, h_sweep_wait) = spawn_mock_noid_http_server(
            sweep_rec.final_after_tip() - 1,
            now_fresh,
            [0x48u8; 32],
            wallet_key.address().to_bech32(),
            vec![],
            file.public.contract_root.clone(),
            vec![],
        );
        let b_sweep_wait = query_balance(&u_sweep_wait);
        assert_eq!(
            b_sweep_wait["has_pending_record"],
            serde_json::json!(true),
            "spent wallet-sweep.json before final_after_tip must still report has_pending_record=true"
        );
        stop_sweep_wait.store(true, std::sync::atomic::Ordering::Relaxed);
        let _ = h_sweep_wait.join();

        // Sweep inputs spent AND tip >= sweep_rec.final_after_tip() -> has_pending_record == false!
        let (u_sweep_done, stop_sweep_done, h_sweep_done) = spawn_mock_noid_http_server(
            sweep_rec.final_after_tip(),
            now_fresh,
            [0x49u8; 32],
            wallet_key.address().to_bech32(),
            vec![],
            file.public.contract_root.clone(),
            vec![],
        );
        let b_sweep_done = query_balance(&u_sweep_done);
        assert_eq!(
            b_sweep_done["has_pending_record"],
            serde_json::json!(false),
            "spent wallet-sweep.json at/past final_after_tip must report has_pending_record=false"
        );
        stop_sweep_done.store(true, std::sync::atomic::Ordering::Relaxed);
        let _ = h_sweep_done.join();

        // 6. Direct matrix checks on `sol_wallet_pending_record_flags` for recover & fund edge cases.
        let mut fake_recover = fund_rec.clone();
        fake_recover.kind = SendKind::Recover;
        // Recover with instance still open -> true (even past final_after_tip).
        assert_eq!(
            sol_wallet_pending_record_flags(Some((700, 1234)), fake_recover.final_after_tip() + 5, true, None, false, Some(&fake_recover), true, None, false),
            (false, true, false)
        );
        // Recover with instance closed, before final_after_tip -> true.
        assert_eq!(
            sol_wallet_pending_record_flags(Some((700, 1234)), fake_recover.final_after_tip() - 1, false, None, false, Some(&fake_recover), false, None, false),
            (false, true, false)
        );
        // Recover with instance closed, at/past final_after_tip -> false.
        assert_eq!(
            sol_wallet_pending_record_flags(Some((700, 1234)), fake_recover.final_after_tip(), false, None, false, Some(&fake_recover), false, None, false),
            (false, false, false)
        );
        // Aborted/unrecorded fund expired with inputs still unspent past final_after_tip -> false.
        assert_eq!(
            sol_wallet_pending_record_flags(None, fund_rec.final_after_tip(), false, Some(&fund_rec), true, None, false, None, false),
            (false, false, false)
        );
        // Externally funded slot with local fund record still unspent inside validity window -> true.
        assert_eq!(
            sol_wallet_pending_record_flags(Some((700, 1234)), fund_rec.final_after_tip() - 1, false, Some(&fund_rec), true, None, false, None, false),
            (true, false, false)
        );
    }
}
