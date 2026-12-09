# Remote Parano1d nodes ("Two public HTTPS nodes")

An opt-in for people who do not run a Parano1d node (a first-time Bob who sells ETH, POL, BNB, USDT, or USDC and wants NOID). **Local node (recommended)** stays the default: the node of the Parano1d wallet app on `127.0.0.1` or `[::1]`, full limits, nothing sent to anyone else.

## What changes, and what does not

| | Local node (default) | Two public HTTPS nodes (opt-in) |
|---|---|---|
| Where | `noid_rpc`, loopback `http://` only | `noid_remote_rpc` and `noid_remote_rpc2`, `https://` only |
| Nodes | one is enough | **two, on two different host names, always.** A single remote node is refused; there is no single-node switch |
| Node check | tip, pinned checkpoint, header age | on **both**: `synced == true`, the pinned checkpoint (height 279,370), header age; then the two **agree** (tips at most 2 blocks apart, the same block hash at the lower tip) |
| Per-swap caps | full per-chain mainnet caps | **2,000 NOID, 0.1 ETH, 500 POL, 0.4 BNB, 1.5 SOL, 0.005 BTC, 250 USDT or USDC** (both 6-decimal and BSC 18-decimal stablecoins; lower test-network caps still apply; unknown assets fail closed) |
| Approval | as before | one more statement for both roles (`remote_noid_nodes`) |
| Sent to Parano1d nodes | read-only queries | read-only queries and the locally proved `paranoid_submitTxIntent`; **no secret, key, passphrase or seed**, to any node |

The mode never switches by itself. With the mode on `local` the stored remote addresses are never contacted, and a remote setup that breaks a rule sends nothing and never falls back to the local node or to one remote node.

## Settings

`settings.json` gets four keys (a file written before them loads as the local node):

- `noid_mode`: `"local"` (default) or `"remote"`.
- `noid_remote_rpc`, `noid_remote_rpc2`: public `https://` addresses, `null` by default (local mode never contacts remote nodes). In Settings you can either enter two public nodes of two different operators yourself, or click **"Use No1d public nodes (rpc1 + rpc2)"** to prefill `https://rpc1.no1dwallet.tech` and `https://rpc2.no1dwallet.tech` (two `00`-operated mainnet nodes on separate European providers — uptime redundancy for zero-sync onboarding, not independent-operator trust; `REMOTE_CAPS` stay enforced, either URL can be replaced anytime, and the disclosure checkbox is never auto-ticked).
- `noid_remote_ack`: the ticked notice (below). Remote mode is refused without it.

Rules for each address (`ui/app/lib/noidremote.js`, one module used by the settings, run.json, the swap form and the node check): `https://` only; no user name or password; no fragment; no IP literal; no `localhost`, `.local`, `.lan`, `.internal` or similar name; a port from 1 to 65535; at most 2048 characters. A path or query (a provider's API key often sits there) is allowed and is **never shown**: the page and every message show `https://host/…` at most, and the node check's status holds only states and numbers. The pair must have two different normalized host names (case, a trailing dot, another port or another path do not make another operator).

## The notice (settings, new-swap form, and each approval)

> Two public nodes will see this computer's IP address and which swap queries you make. If the two nodes work together they can lie about the Parano1d chain, and the program cannot tell. Run your own local Parano1d node for higher security.

## What a swap does with them

A new swap copies the pair into its `run.json` as `noid_rpc`, `noid_rpc2`, `noid_rpc2_remote: true` and `single_node_ok: false`. The schema repeats the rules for a **new** swap (never when a file is only loaded: a tighter load would block a refund or a sweep). swap-cli then gets, for every tick and claim:

```
--transport curl --noid-rpc <node 1> ... --noid-rpc <node 2> --noid-rpc2-is-remote
```

swap-cli's curl transport (`swap-cli/src/watch/exec.rs`) disables `.curlrc` (`-q`), follows no redirect, limits the protocols to `http` and `https`, passes both the RPC URL and the JSON-RPC body on stdin (`-K -`) so URLs/API keys never appear in `argv` / `/proc/<pid>/cmdline`, rejects control bytes in URLs before spawning `curl`, and scrubs sensitive URLs from `curl` stderr and error messages (`scheme://host:port` only). The wallet commands (balance, fund, sweep) use the first node with the same transport.

## Smoke CLI

Verify a pair of public Parano1d nodes read-only from the terminal before saving them in Settings:

```
node scripts/smoke-remote-noid.js --noid-rpc https://node-a.example.com/KEY --noid-rpc https://node-b.example.org/KEY [--timeout-ms 8000]
```

## Limits, said plainly

- Two public nodes are only as independent as their operators. They can see your IP address and the addresses you query; if they collude, they can show you a false chain. The pinned checkpoint, the freshness check and the two-node agreement catch a node that is stale, on another chain or wrong alone; they do not catch two nodes that lie together.
- The per-swap caps are the program's choice, not a protocol limit. Change `REMOTE_CAPS` in `noidremote.js` to move them. Unknown assets or unexpected decimals always fail closed (`0n`).
- Restoring a mainnet Bob with a hand-typed Parano1d address override still requires a loopback address (`lib/restore.js`); any remote Parano1d override is validated via `runsettings.urlProblem` + `noidremote.pairProblem` (dual public HTTPS pair, `noid_rpc2_remote = true`, `single_node_ok = false`).
- Solana (`sol-ops.js`, `sol-panel.js`), Bitcoin (`btc-ops.js`, `btc-panel.js`), and orderbook handover (`server.js`) all honor `programsettings.effectiveNoid(ps)`, enforce `REMOTE_CAPS`, require `remote_noid_nodes` acknowledgment, enforce `pairProblem`, and cross-check dual-node `h_create` (`|tip1 - tip2| <= 2`, `Math.min(tip1, tip2)`) whenever remote Parano1d mode is active.

## Tests

`desktop/test/nodecheck-remote.test.js` (node check: refusals, checkpoint on node 2, tip skew, argv-independent URL scrubbing, redirects, the default unchanged), `ui/app/test/noid-remote-mode.test.js` (settings, run.json rules and 8-chain fail-closed caps, the swap form, swap-cli argv, the approval statement, and a static guard that swap-cli calls only read-only Parano1d methods plus `paranoid_submitTxIntent`, with wallet-scoped methods confined to the receipts tool), and `ui/app/test/smoke-remote-noid.test.js` (smoke CLI offline tests).
