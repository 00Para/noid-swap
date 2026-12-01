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
use swap_cli::params::{self, ContractVersion, ProfileName};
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
                     --h-create HEIGHT --eth-contract 0x.. --eth-chain-id N --eth-amount-wei N
                     --eth-receiver 0x.. --eth-sender 0x.. [--variant raw|stock]
                     [--eth-code-hash 0x..] [--profile production|rehearsal|sepolia] [--contract-version 1|2]
                     [--floor-seen MICRONOID] [--passphrase-env VAR] [--registry FILE] [--eth-lock-kind sha256|poseidon]
                     (the bundle printed on stdout carries a `bundle_check`; hand it to Bob as a file and compare the `bundle check:` line on stderr on both machines; the line `bundle digest: <64 hex>` after it is the whole digest, for a program)
                     (--eth-lock-kind: the Ethereum lock. sha256 (default) = HTLC.sol keyed on SHA-256(s), Bob needs the equivalence proof; poseidon =
                      HTLCPoseidonV2.sol keyed on A = Addr(s), the raw variant only, NO equivalence proof, the lock word is the NOID claim authority;
                      the bundle carries a non-default kind and Bob must ask for the same)
                     (--eth-code-hash is optional: the keccak256 of the HTLC runtime code is compiled into this tool; an ETH spend is refused
                      unless the contract on chain has exactly that code; a given value must equal it, no value pins another contract)
                     (contract version 1 = HashTimeLock, a close pays [5,800 .. max_fee], max_fee = max(50,000, 3 x --fee-estimate); 2 =
                      HashTimeLockV2, every close pays exactly max_fee = max(50,000, 5 x max(--fee-estimate, --floor-seen)); both at most
                      1 % of the amount; default 1; the bundle carries a non-default version and Bob must ask for the same;
                      --floor-seen = the highest relay floor you saw in the last 24 h, v2 only, ignored with a note for v1)
                     (rehearsal: short windows, at most 20 NOID and 0.01 ETH, Ethereum chain 31337 only; sepolia: the same caps, chain 11155111 only,
                      windows long enough for the real Sepolia finality; the bundle carries the profile)
  swap-cli new-bob --bundle FILE --out FILE --bob o1.. --amount MICRONOID --eth-chain-id N --eth-contract 0x..
                   --eth-amount-wei N --eth-sender 0x.. [--eth-code-hash 0x..] [--variant raw|stock]
                   [--profile production|rehearsal|sepolia] [--contract-version 1|2] [--pinned-image-id HEX] [--eth-lock-kind sha256|poseidon]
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
  swap-cli gates --d HEIGHT --h-now HEIGHT --t-now UNIX [--h-final HEIGHT] [--profile production|rehearsal|sepolia]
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
                         --program-id PK --alice-receiver PK --bob-sender PK --alice-noid ADDR --bob-noid ADDR
                         --amount-micronoid N --fee-estimate N --h-create N [--timelock N]
                         [--passphrase-file FILE | --passphrase-env VAR]
  swap-cli sol new-bob --bundle BUNDLE --out FILE [--passphrase-file FILE | --passphrase-env VAR]
  swap-cli sol solkey new|address|emit --swap FILE [--pubkey PK] [--seed-stdin] [--passphrase-file FILE | --passphrase-env VAR]
  swap-cli sol secret --swap FILE [--passphrase-file FILE | --passphrase-env VAR]
  swap-cli sol intent set|clear --swap FILE [--kind lock_sol|reveal_sol|refund_sol|close_sol --lock-id HEX --escrow-pda PK --timelock N --signature SIG]
  swap-cli sol tick --swap FILE --noid-fixture FILE --sol-fixture FILE [--sol-fixture-2 FILE] [--single-node-ok] [--write]
                    [--escrow-pda PK] [--vault-pda PK] [--receiver-ta PK] [--sender-ta PK] [--lock-id HEX]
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
    "noid-rpc2-is-remote",
    "eth-rpc2-is-remote",
    "seed-stdin",
    "write",
    "force",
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
    "alice-noid",
    "alice-receiver",
    "allow-plain-http",
    "allow-unchecked-bundle",
    "amount",
    "amount-micronoid",
    "apply",
    "asset",
    "bob",
    "bob-noid",
    "bob-sender",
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
    "eth-amount-wei",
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
    "expect",
    "fast-kdf",
    "fee-estimate",
    "flag",
    "floor-seen",
    "force",
    "h-create",
    "h-final",
    "h-now",
    "i-checked-the-wallet",
    "i-understand-this-is-the-key",
    "import-wallet-secret",
    "intent-out",
    "key",
    "key-stdin",
    "kind",
    "lock-id",
    "noid",
    "noid-fixture",
    "noid-rpc",
    "noid-rpc2-is-remote",
    "now",
    "observe-only",
    "out",
    "params-out",
    "passphrase-env",
    "passphrase-file",
    "payout",
    "pending-tx",
    "pinned-image-id",
    "profile",
    "program-id",
    "pubkey",
    "receipt",
    "receiver-ta",
    "record",
    "record-eth",
    "record-noid",
    "registry",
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
    "sol-key",
    "stdout",
    "submit",
    "submit-rpc",
    "swap",
    "t-now",
    "timelock",
    "transport",
    "variant",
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
    let (scheme, rest) = url.split_once("://").unwrap_or(("", url));
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    // Credentials in front of an `@` are not part of the address that is shown.
    let host = authority.rsplit('@').next().unwrap_or(authority);
    format!("{scheme}://{host}")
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
    let ((noid_rpc, noid_src), noid_second, mut source_notes) = chain_source(flags, "noid", &net)?;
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
    let noid = NoidWatcher::new(&noid_rpc, file.public.opening_hex.clone())
        .with_agreed_amount(agreed_amount)
        .with_tracked_slot(tracked_slot, allow_truncated)
        .observe(tracked.as_deref())
        .map_err(|e| format!("parano1d watcher: {e}"))?;
    // REVIEW-2 F5: a second Parano1d node, polled in the same tick. It answers a different question (do you agree?), so it
    // tracks no txid; if it fails, the first node's reading stands and the reason is attached for the engine to weigh.
    let mut noid = noid;
    let skip_second_mempool = noid.pending_calls.is_empty()
        && !noid.mempool_scan_truncated
        && !file.pending_intent.as_ref().is_some_and(|i| i.action == "refund_noid");
    if let Some((rpc2, _)) = &noid_second {
        match NoidWatcher::new(rpc2, file.public.opening_hex.clone())
            .with_agreed_amount(agreed_amount)
            .with_tracked_slot(tracked_slot, allow_truncated)
            .with_skip_mempool_scan(skip_second_mempool)
            .observe(None)
        {
            Ok(o) => noid.second = Some(Box::new(o)),
            Err(e) => noid.second_error = Some(format!("parano1d watcher (second node): {e}")),
        }
    }
    noid.single_node_ok = single_node_ok;
    // Display only (the note that the second node agreed): `scheme://host:port` of the second `--noid-rpc`, nothing from its path.
    noid.second_label = flags.get("noid-rpc").and_then(|v| v.get(1)).map(|u| redact(u));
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
    let eth = EthWatcher::new(&eth_rpc, p.contract, lock_id)
        .with_lock_kind(p.lock_kind)
        .with_discovery(LockDiscovery { sender: p.bob_sender, receiver: p.alice_receiver, hashlock: file.public.hashlock })
        .with_from_block(from_block)
        .with_pending_txs(pending.clone())
        .with_word_scan(word_scan)
        .with_reveal_tx(reveal_tx)
        .with_signer(signer)
        .observe()
        .map_err(|e| format!("eth watcher: {e}"))?;
    let mut eth = eth;
    if let Some((rpc2, _)) = &eth_second {
        let second = EthWatcher::new(rpc2, p.contract, lock_id)
            .with_lock_kind(p.lock_kind)
            .with_discovery(LockDiscovery { sender: p.bob_sender, receiver: p.alice_receiver, hashlock: file.public.hashlock })
            .with_from_block(from_block)
            .with_pending_txs(pending)
            .with_word_scan(word_scan)
            .with_reveal_tx(reveal_tx)
            .with_signer(signer)
            .observe();
        match second {
            Ok(o) => eth.second = Some(Box::new(o)),
            Err(e) => eth.second_error = Some(format!("eth watcher (second node): {e}")),
        }
    }
    eth.single_node_ok = single_node_ok;
    eth.second_label = flags.get("eth-rpc").and_then(|v| v.get(1)).map(|u| redact(u));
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
    let mut sources = sources(noid_src, noid_second.map(|s| s.1), eth_src, eth_second.map(|s| s.1));
    sources["eth_from_block"] = serde_json::json!(from_block);
    Ok(Observed { noid, eth, now, noid_rpc, sources, source_notes, eth_from_block_flag: from_block_flag })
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
    let v = serde_json::json!({
        "now": now,
        "sources": obs.sources,
        "noid": noid,
        "eth": eth,
        "events": decision.events,
        "closed_by": closed_json,
        "action": action_json,
        "notes": decision.notes,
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
            "eth": {
                "chain_id": file.public.params.eth.chain_id,
                "contract": format!("0x{}", hex::encode(file.public.params.eth.contract)),
                "code_hash": file.public.params.eth.code_hash.map(|h| format!("0x{}", hex::encode(h))),
                "lock_kind": file.public.params.eth.lock_kind,
                "bob_sender": format!("0x{}", hex::encode(file.public.params.eth.bob_sender)),
            },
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
    if !submit {
        // Dry run: pretend the tick's facts were recorded, then build, prove and self-verify. Nothing is sent or saved.
        let mut sim = file.clone();
        for e in &decision.events {
            sim.apply(e, obs.now).map_err(|e| e.to_string())?;
        }
        let executor = RawClaimExecutor::new(obs.noid_rpc, Vec::new());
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
    // Live: every URL given (the primary node first, then --submit-rpc) receives the intent.
    let net = net(flags)?;
    let mut urls = vec![flags["noid-rpc"][0].clone()];
    urls.extend(flags.get("submit-rpc").cloned().unwrap_or_default());
    let mut nodes: Vec<(String, Box<dyn IntentSubmitter>)> = Vec::new();
    for u in &urls {
        nodes.push((redact(u), Box::new(RpcSubmitter(open_url(&net, u)?))));
    }
    // REVIEW-3 F7: the log-scan start the claim used is kept for the next command.
    if file.eth_from_block != obs.eth_from_block_flag.or(file.eth_from_block) {
        store_eth_from_block(&mut file, obs.eth_from_block_flag, obs.now);
        file.save(&path).map_err(|e| e.to_string())?;
    }
    eprintln!("SUBMITTING Bob's claim to {} node(s): {}", nodes.len(), nodes.iter().map(|(n, _)| n.as_str()).collect::<Vec<_>>().join(", "));
    let mut runner = Runner { file, path, executor: RawClaimExecutor::new(obs.noid_rpc, nodes) };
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

/// Write `bytes` to a NEW file; an existing file is accepted only if it already holds exactly these bytes.
fn write_new(path: &Path, bytes: &[u8]) -> Res<()> {
    match std::fs::read(path) {
        Ok(existing) if existing == bytes => return Ok(()),
        Ok(_) => return Err(format!("{} already exists with different content; never overwritten", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("{}: {e}", path.display())),
    }
    std::fs::write(path, bytes).map_err(|e| format!("{}: {e}", path.display()))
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
/// (`params::HTLC_CODE_HASH`); given -> it must equal that constant, else refused (no override, no escape flag).
fn eth_code_hash_flag(flags: &HashMap<String, Vec<String>>, kind: LockKind) -> Res<[u8; 32]> {
    let pin = swap_cli::params::code_hash_for(kind);
    let Some(text) = flags.get("eth-code-hash").and_then(|v| v.first()) else {
        return Ok(pin);
    };
    let given = parse_hex32(text).map_err(|e| format!("--eth-code-hash: {e}"))?;
    if given != pin {
        return Err(format!("--eth-code-hash: {}", swap_cli::swapfile::other_contract_message_for(kind, "the given value", &given)));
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
    let lock_kind = parse_lock_kind(flags)?;
    if lock_kind == LockKind::Poseidon && variant != Variant::Raw {
        return Err(format!("--eth-lock-kind poseidon: {}", swap_cli::swapfile::poseidon_raw_only_message()));
    }
    let eth = EthParams {
        chain_id: required_u64(flags, "eth-chain-id", CHAIN_ID_WHY)?,
        contract: addr20(flag(flags, "eth-contract")?)?,
        code_hash: Some(eth_code_hash_flag(flags, lock_kind)?),
        lock_kind,
        amount_wei: flag(flags, "eth-amount-wei")?.parse::<u128>().map_err(|e| format!("--eth-amount-wei: {e}"))?,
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
        parse_profile(flags)?,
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
        eprintln!(
            "ethereum lock kind poseidon (HTLCPoseidonV2): the Ethereum lock word is your NOID address A = Addr(s); Bob needs NO equivalence proof; tell Bob to pass --eth-lock-kind poseidon. Your ETH reveal costs about 517,000 gas on Ethereum mainnet (run 8) and about 689,000 on Sepolia (runs 5 and 11), as measured live (docs/poseidon-leg.md section 5)"
        );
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
    let eth_code_hash = eth_code_hash_flag(flags, lock_kind)?;
    let eth_amount_wei = flag(flags, "eth-amount-wei")?.parse::<u128>().map_err(|e| format!("--eth-amount-wei: {e}"))?;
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
    let terms = BobTerms { variant, profile, contract_version, lock_kind, bob_noid, amount_micronoid, eth_chain_id, eth_contract, eth_code_hash, eth_amount_wei, bob_sender };
    // Bob names the lock kind himself (like the profile and the contract version); a bundle of another kind is refused before anything
    // that belongs to either kind (a receipt, a self-test) is looked at.
    if public.params.eth.lock_kind != lock_kind {
        return Err(format!(
            "bundle disagrees with your terms: the bundle locks the Ethereum leg as `{}`, you asked for `{}` (--eth-lock-kind); the two use different contracts, lock words and checks",
            public.params.eth.lock_kind, lock_kind
        ));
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
    if !profile.is_production() {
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
        "solkey" => sol_solkey_cmd(&positional[1..], flags),
        "secret" => sol_secret_cmd(&positional[1..], flags),
        "intent" => sol_intent_cmd(&positional[1..], flags),
        "selftest" | "self-test" => sol_selftest_cmd(flags),
        "tick" => sol_tick_cmd(flags),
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
    let alice_noid = Address::parse(flag(flags, "alice-noid")?).map_err(|e| format!("--alice-noid: {e}"))?;
    let bob_noid = Address::parse(flag(flags, "bob-noid")?).map_err(|e| format!("--bob-noid: {e}"))?;
    let amount_micronoid = flag_u64(flags, "amount-micronoid")?;
    let fee_estimate = flag_u64(flags, "fee-estimate")?;
    let h_create = flag_u64(flags, "h-create")?;

    let pass = sol_passphrase(flags)?;
    let kdf = kdf_params(flags)?;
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

fn sol_tick_cmd(flags: &HashMap<String, Vec<String>>) -> Res<()> {
    check_allowed_flags(
        "sol tick",
        flags,
        &[
            "swap",
            "noid-fixture",
            "sol-fixture",
            "sol-fixture-2",
            "lock-id",
            "escrow-pda",
            "vault-pda",
            "receiver-ta",
            "sender-ta",
            "closed-by",
            "single-node-ok",
            "write",
            "now",
        ],
    )?;
    let swap_path = PathBuf::from(flag(flags, "swap")?);
    let write = flags.contains_key("write");
    // HIGH-8: Acquire exclusive swap-file lock whenever persisting via `--write`.
    let _lock = if write { Some(lock_swap_file(&swap_path)?) } else { None };
    let mut file = swap_cli::sol_swapfile::SolSwapFile::load(&swap_path).map_err(|e| e.to_string())?;

    // HIGH-5: Optional `--closed-by TXID` passed to `NoidWatcher::observe(closed_by)`.
    let closed_by = match flags.get("closed-by").and_then(|v| v.first()) {
        Some(tx) => Some(normalize_txid(tx)?),
        None => None,
    };

    let single_node_ok = flags.contains_key("single-node-ok");

    // Parano1d observation (supports 1 or 2 distinct `--noid-fixture` paths).
    let noid_fixtures = flags
        .get("noid-fixture")
        .filter(|v| !v.is_empty())
        .ok_or_else(|| format!("missing --noid-fixture\n{USAGE}"))?;
    if noid_fixtures.len() > 2 {
        return Err("at most two --noid-fixture files are supported".into());
    }
    if noid_fixtures.len() == 2 {
        check_distinct_fixtures("noid", noid_fixtures)?;
    }
    let mut noid_obs = load_sol_noid_fixture(&noid_fixtures[0], &file, closed_by.as_deref(), false)?;
    if noid_fixtures.len() == 2 {
        match load_sol_noid_fixture(&noid_fixtures[1], &file, closed_by.as_deref(), true) {
            Ok(obs2) => noid_obs.second = Some(Box::new(obs2)),
            Err(e) => noid_obs.second_error = Some(e),
        }
    }
    noid_obs.single_node_ok = single_node_ok;

    // Wall clock: `--now UNIX_SECS` for deterministic recorded fixture replay, else real clock.
    let now = match flags.get("now").and_then(|v| v.first()) {
        Some(t) => {
            let t = t.replace('_', "").parse::<u64>().map_err(|e| format!("--now: {e}"))?;
            noid_obs.observed_at = Some(t);
            if let Some(s2) = noid_obs.second.as_mut() {
                s2.observed_at = Some(t);
            }
            t
        }
        None => now_unix(),
    };

    // Solana observation via FixtureRpc (primary + optional independent second fixture).
    let sol_fixture_1 = flag(flags, "sol-fixture")?.to_string();
    let sol_fixture_2 = flags.get("sol-fixture-2").and_then(|v| v.first()).cloned();
    if let Some(ref f2) = sol_fixture_2 {
        check_distinct_fixtures("sol", &[sol_fixture_1.clone(), f2.clone()])?;
    }
    let rpc1 = FixtureRpc::from_file(Path::new(&sol_fixture_1)).map_err(|e| e.to_string())?;
    let rpc2 = match &sol_fixture_2 {
        Some(f2) => Some(FixtureRpc::from_file(Path::new(f2)).map_err(|e| e.to_string())?),
        None => None,
    };

    let decode_b58 = |s: &str, name: &str| -> Res<[u8; 32]> {
        sol_htlc::decode_base58_32(s).map_err(|_| format!("{name}: invalid Base58 pubkey"))
    };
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
            if let Some(pl) = pending_lid {
                if parsed != pl {
                    return Err("--lock-id conflicts with swap file's pending_intent.lock_id_hex".into());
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
    let expected_lock_id = flag_lid.or(pending_lid).or(obs_lid);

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
    let pending_escrow = match &file.pending_intent {
        Some(i) => Some(decode_b58(&i.escrow_pda, "pending_intent.escrow_pda")?),
        None => None,
    };
    let obs_escrow = match &file.observed_escrow_pda {
        Some(s) => Some(decode_b58(s, "observed_escrow_pda")?),
        None => None,
    };
    let flag_escrow = match opt_b58("escrow-pda")? {
        Some(pk) => {
            if let Some(ce) = canonical_escrow {
                if pk != ce {
                    return Err(format!(
                        "--escrow-pda disagrees with canonical escrow PDA {}",
                        sol_htlc::encode_base58_32(&ce)
                    ));
                }
            }
            if let Some(pe) = pending_escrow {
                if pk != pe {
                    return Err("--escrow-pda conflicts with swap file's pending_intent.escrow_pda".into());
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

    let sol_obs = swap_cli::watch::sol::poll_sol_dual(
        &rpc1,
        rpc2.as_ref().map(|r| r as &dyn JsonRpc),
        &query,
        now,
        single_node_ok,
    )
    .map_err(|e| format!("solana watcher: {e}"))?;

    let decision = swap_cli::sol_engine::decide(&file, &noid_obs, &sol_obs, now);
    let gates = file.public.sol.profile.gates();
    let sol_dual_clean = sol_obs.dual_node_issues(gates).is_empty();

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
                    if params::noid_final(noid_obs.tip, fh) {
                        file.noid_funded_final = true;
                    }
                }
            }
        }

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
                "lock_sol" => file.observed_lock_id.as_deref() == Some(pi.lock_id_hex.as_str()),
                "reveal_sol" => matches!(
                    decision.next_phase,
                    swap_cli::sol_swapfile::SolPhase::SolClaimed
                        | swap_cli::sol_swapfile::SolPhase::Settled
                        | swap_cli::sol_swapfile::SolPhase::Refunded
                        | swap_cli::sol_swapfile::SolPhase::Aborted
                        | swap_cli::sol_swapfile::SolPhase::Lost
                ),
                "refund_sol" => {
                    sol_dual_clean
                        && sol_obs.primary.lock.as_ref().is_some_and(|l| {
                            l.account.status == sol_htlc::state::LockStatus::Refunded
                                && hex::encode(l.account.lock_id) == pi.lock_id_hex
                        })
                }
                "close_sol" => sol_dual_clean && sol_obs.primary.lock.is_none(),
                _ => false,
            },
        };
        if clear_intent
            || (decision.next_phase.is_terminal()
                && file
                    .pending_intent
                    .as_ref()
                    .is_some_and(|i| i.kind != "close_sol"))
        {
            file.clear_pending_intent();
        }

        file.save(&swap_path).map_err(|e| e.to_string())?;
    }

    let action_json = sol_printable_action(&decision.action, write)?;

    print_json(&serde_json::json!({
        "role": file.role.to_string(),
        "action": action_json,
        "next_phase": decision.next_phase.as_str(),
        "blockers": decision.blockers,
        "warnings": decision.warnings,
        "secret_learned": decision.learned_secret.is_some(),
        "written": write,
        "noid_tip": noid_obs.tip,
        "sol_slot": sol_obs.primary.slot,
        "sol_min_block_time": sol_obs.consensus_min_block_time(),
        "sol_max_block_time": sol_obs.consensus_max_block_time(),
        "program_immutable": sol_obs.primary.program_status.immutable,
    }))
}

fn now_unix() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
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
}
