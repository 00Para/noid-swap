//! `swap_cli`: the offline, test-driven skeleton of the two-role NOID <-> ETH
//! atomic-swap tool (design `docs/protocol-design.md` section 7 and section 10
//! M2; TASKS M2.3-M2.6).
//!
//! Chain interaction goes through
//! a trait (`watch::JsonRpc`, `client::IntentSubmitter`, `client::stock::CommandRunner`,
//! `engine::Executor`). `watch::JsonRpc` has fixture, scripted, live-HTTP (`watch::http`), curl
//! (`watch::exec`) and recording (`watch::record`) implementations; nothing in the library sends a
//! transaction unless the caller hands it a live `IntentSubmitter` (only `swap-cli claim --submit` does).
//!
//! Module map:
//! - `secret`   : the 32-byte swap secret, its SHA-256 hashlock and Parano1d authority.
//! - `params`   : the section 9.1 constants and the (I1)..(I5) gates, hard-coded.
//! - `bundle`   : the carrier check of the bundle Alice hands to Bob (`bundle_check`), written by `new-alice`, verified first by `new-bob`.
//! - `swapfile` : the persisted swap file (opening, parameters, secret encrypted at rest).
//! - `state`    : the swap state machine (phases, events, allowed transitions).
//! - `watch`    : Parano1d and Ethereum watchers producing `NoidObservation` / `EthObservation`.
//! - `child_env`: the environment allow-list of spawned children (REVIEW-3 F4).
//! - `equiv`    : runs the equivalence-proof verifier (`equiv-prove verify`) for `new-bob --receipt`.
//! - `producer_marker`: the file Bob's tick writes when two nodes name different producers for a block with equal hashes (T21-13), read on every tick.
//! - `reveal_sidecar`: the sidecar `live.js claim` writes before it broadcasts Alice's reveal (T21-11), read by `tick`.
//! - `engine`   : the automatic actions: decide from (role, swap file, observations, now).
//! - `contract_params` : the Parano1d contract definition/params of a swap, for the stock wallet.
//! - `client`   : client R (raw secret, `noid_gkr` + `ObjectIntent`) and client S (stock wallet script).
//! - `ethkey`   : the Ethereum swap key of one party (swap wallet, piece 2b): checked, sealed, handed to `live.js` through a pipe.
//! - `wallet`   : the NOID swap wallet (a fresh throwaway wallet per swap): key, node reads, the plain-payment builder, funding, recovery, sweep, and the record that makes a re-send safe.

pub mod btc_cli;
pub mod btc_engine;
pub mod btc_params;
pub mod btc_swapfile;
pub mod btckey;
pub mod bundle;
pub mod child_env;
pub mod client;
pub mod contract_params;
pub mod engine;
pub mod equiv;
pub mod ethkey;
pub mod maker;
pub mod mm_vault_cli;
pub mod mm_vault_store;
pub mod params;
pub mod parano1d_ext;
pub mod producer_gate;
pub mod producer_marker;
pub mod reveal_sidecar;
pub mod secret;
pub mod sol_engine;
pub mod sol_params;
pub mod sol_swapfile;
pub mod solkey;
pub mod state;
pub mod swapfile;
pub mod wallet;
pub mod watch;

pub use htlc_harness;

/// The running tool's build string, `swap-cli <crate version>[+<SWAP_CLI_BUILD_ID at compile time>]` (REVIEW-6 R6-4). A client R self-test
/// record carries it, and the engine accepts the record only from the same string, so a record made by another build (or copied from another
/// machine's tool) does not unlock `lock_eth`. Set `SWAP_CLI_BUILD_ID` (for example to the commit) when compiling a build you will use.
pub fn build_id() -> String {
    match option_env!("SWAP_CLI_BUILD_ID") {
        Some(b) if !b.is_empty() => format!("swap-cli {}+{b}", env!("CARGO_PKG_VERSION")),
        _ => format!("swap-cli {}", env!("CARGO_PKG_VERSION")),
    }
}
