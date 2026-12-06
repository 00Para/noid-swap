# Repository Surface Area: Live Mainnet vs. Experimental

This document draws a hard boundary between the code shipped in `v0.5.0` for live bridge-free atomic swaps across **7 mainnet networks** (Parano1d `NOID` ↔ **Ethereum L1**, **Base**, **Optimism**, **Arbitrum One**, **Polygon PoS**, **BNB Smart Chain**, and **Solana**) and prototype/legacy components kept in the repository.

> **Security notice:** No external third-party audit has been performed on these contracts, `swap-cli`, or the desktop application. All reviews in this repository are internal. Strict early mainnet per-swap caps are enforced fail-closed across every network (`20,000 NOID` / `1 ETH` / `5,000 POL` / `5 BNB` / `2,500 USDT or USDC` on EVM mainnets; `500 NOID` / `25 SOL` / `2,500 USDC` on Solana Mainnet).

## 1. Live Mainnet Swap Surface (`v0.5.0`)

| Path | Role |
|---|---|
| `eth/contracts/HTLCPoseidonV2.sol`, `eth/contracts/Poseidon2b.sol` | Immutable native-asset Poseidon2b HTLC (no admin keys, no `addrOf` view, pinned runtime code hash `0xf510d2a368c730339fa7cf5e023bcf2429d5732793f043e03025780bb7043ff3`). Deployed & pinned on **Ethereum L1** (`0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70`, Sourcify `exact_match`), **Sepolia** (`0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF`), and identically via dual-RPC verified deploys on **Base** (`8453`), **Optimism** (`10`), **Arbitrum One** (`42161`), **Polygon PoS** (`137`), and **BNB Smart Chain** (`56`) at `0xa37960E5Fc51A90CA397c5221BFB7422EBC77733`. |
| `eth/contracts/HTLCPoseidonERC20.sol` | Immutable Ethereum L1 / Sepolia ERC-20 Poseidon2b HTLC for allowlisted `USDT` & `USDC` (`v0.3.0+`, no admin keys, Glamsterdam claim gas floor `1,050,000`, recommended `1,250,000`, pinned runtime code hash `0xb9237752a1eaca85e0d07a24d9861a63522b74aceb0211268123de1f840dd624`). Deployed, pinned, and Sourcify `exact_match`-verified on **Ethereum L1** (`0x921f6A054D99cAf681D74Ca1508476B914F98507`, block `26,537,894`) and **Sepolia** (`0xDD5e29c87DA2465e0Ecf7cc7805a6fBFBf608B33`). |
| `eth/contracts/HTLCPoseidonERC20V2.sol`, `eth/scripts/evm-chains.js`, `eth/scripts/deploy-erc20.js` | Immutable multi-EVM ERC-20 Poseidon2b HTLC with compile-time chain-dispatched token allowlists (`v0.5.0+`, no admin keys, `MIN_CLAIM_GAS = 1,050,000`, pinned runtime code hash `0x3d9a5ca21933ca24ec323a6b46f5b6c5c061aa29d5addd3f518ae53326a36fb3`, required build-verified artifact in `desktop/scripts/codehash-check.js`). Deployed & dual-RPC verified identically at `0x7a39A989e423a34Fe9f000dbad90A66Da6A7afE8` on **Base** (`USDC`), **Optimism** (`USDT`/`USDC`), **Arbitrum One** (`USDT`/`USDC`), **Polygon PoS** (`USDT`/`USDC`), and **BNB Smart Chain** (18-dec Binance-Peg `USDT`/`USDC`). |
| `sol/program/`, `sol/scripts/live.js`, `sol/src/` | Immutable **Solana** mainnet HTLC program (`28uXQfRZ6XRRMDbet4XCPKvikuigLwxyz4uKLNucL1TW`, upgrade authority revoked, ELF pinned across dual RPCs) for native `SOL` and allowlisted SPL `USDC` (`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`), with dual-RPC transaction, deposit calculator, autopilot watcher, managed Parano1d swap-wallet parity, `.no1dbackup` support, and sweep helpers. |
| `parano1d/contracts/htlc.pruv`, `parano1d/harness/` | Parano1d contract definition, opening builder, and prover/verifier harness. |
| `swap-cli/` | Core swap state machine, dual-RPC watchers, fail-closed mainnet contract & code-hash pins, managed NOID swap wallets, EVM/Solana key sealing, and claims. |
| `eth/scripts/live.js`, `eth/scripts/evm-chains.js`, `eth/scripts/bounded-send.js`, `eth/scripts/poseidon/poseidon2b.js` | Multi-EVM transaction helper (EIP-1559, OP Stack L1 data-fee accounting, Arbitrum Nitro L1 gas accounting, Polygon tip floors, BSC Type-0 legacy gasPrice) packaged alongside `swap-cli` in desktop builds. |
| `ui/app/`, `desktop/` | Hardened Electron desktop shell (`v0.5.0`) and local operator UI: unified `Your swaps`, inline SVG deposit QR codes, live finality progress, Solana Autopilot + Deposit Calculator + Managed Parano1d Swap-Wallet + `.no1dbackup` parity, and one-click encrypted Nostr `kind 32872` offer-to-swap handover. |
| `vendor/parano1d/` | Unmodified upstream Parano1d crates pinned by diff check. |

## 2. Experimental / Quarantined (Not Shipped for Mainnet)

| Path | Status |
|---|---|
| `btc/` | Signet-only Bitcoin P2WSH prototype. Not packaged in desktop builds; not cleared for Bitcoin mainnet. |
| `equiv/` | RISC-Zero equivalence prover for the legacy SHA-256 `HTLC.sol` / BTC path. Not used by live `HTLCPoseidonV2` swaps. |
| `eth/contracts/HTLCPoseidon.sol` | Earlier prototype containing an `addrOf(bytes32)` view function; kept for reference/test compatibility only — never deploy for live swaps (use `HTLCPoseidonV2.sol`). |
| `eth/contracts/HTLC.sol`, `eth/contracts/HTLCERC20.sol` | Legacy SHA-256 / ERC-20 contracts; mainnet uses `HTLCPoseidonV2.sol` (native), `HTLCPoseidonERC20.sol` (Ethereum L1 USDT/USDC), and `HTLCPoseidonERC20V2.sol` (Base/Optimism/Arbitrum/Polygon/BSC USDT/USDC). |
| `scripts/live/` | Legacy shell wrapper scripts for terminal-only runs; desktop program mode is primary. |
