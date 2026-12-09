# Headless Linux maker: operator runbook

Runs the 24/7 self-custodial maker on a VPS: `maker-executor-cli.js` (the executor, one process) driving `swap-cli`
(proofs, vault, NOID side) and `eth/scripts/live.js` (ETH side). Packaging lives in `deploy/linux-maker/`:

| File | Purpose |
|---|---|
| `Dockerfile` (+ `Dockerfile.dockerignore`) | Reproducible image: Rust 1.96.0 build, contracts compiled from the lockfile, Node 22/24 runtime, non-root, `curl` included, no secrets |
| `no1d-maker.service` | Hardened systemd unit for the executor (dry-run by default) |
| `no1d-maker-quotes.service` | Hardened systemd unit for the quote producer `swap-cli maker run` (simulated quotes by default) |
| `maker-config.example.json` | Strict-allowlist executor config template: Sepolia soak, dry-run, tiny caps |

> [!IMPORTANT]
> Everything here is **dry-run until `--live` is on the command line**. `allowSimulatedQuotesInLive` is not configurable, and
> `--live` refuses to start without both outflow caps and a Nostr key. Do not skip the stages below.
> Real-CLI `MakerExecutor` execution is currently fail-closed gated to Ethereum (`eth`: ETH, USDT, USDC) — `sol` and `btc` quotes are skipped (`UNSUPPORTED_EXECUTOR_CHAIN`) and takes declined (`closed`) until their CLI adapters are completed and chaos-tested.

## 1. Install on the VPS (systemd route)

Any current Debian/Ubuntu with Node 22 or 24 and `curl`. Get `swap-cli` and the code out of the image you built
(`docker build -f deploy/linux-maker/Dockerfile -t no1d-maker:local .`):

```sh
id=$(docker create no1d-maker:local)
docker cp "$id":/usr/local/bin/swap-cli ./swap-cli && docker cp "$id":/opt/no1d-maker ./no1d-maker && docker rm "$id"
sudo install -m 0755 -o root -g root swap-cli /usr/local/bin/swap-cli
sudo cp -a no1d-maker /opt/no1d-maker && sudo chown -R root:root /opt/no1d-maker

sudo useradd --system --home-dir /var/lib/no1d-maker --shell /usr/sbin/nologin --user-group no1d-maker
sudo install -d -m 0750 -o root -g no1d-maker /etc/no1d-maker
sudo install -m 0644 deploy/linux-maker/no1d-maker.service deploy/linux-maker/no1d-maker-quotes.service /etc/systemd/system/
```

Host needs Node 22/24 only for the executor; the image's `/opt/no1d-maker` already carries `eth/artifacts/` (compiled contracts that `live.js` loads), `eth/node_modules/ethers`, `equiv/portable/src` and `sol/`, so copy the whole tree as above.

The unit's `StateDirectory=` creates `/var/lib/no1d-maker` (0700). Create the sub-directories as the service user:

```sh
sudo -u no1d-maker install -d -m 0700 /var/lib/no1d-maker/{state,sessions,quotes,vault}
```

## 2. Keys, vault and permissions

Every secret is a file the **service user** owns with mode `0600` (the executor and `swap-cli` refuse group/other
access, symlinks, hard links and foreign owners). Never put a secret on a command line.

| Path | Owner / mode | Content |
|---|---|---|
| `/etc/no1d-maker/maker-config.json` | `no1d-maker` 0600 | copy of `maker-config.example.json`, edited |
| `/etc/no1d-maker/eth.key` | `no1d-maker` 0600 | hot ETH key (`live.js keygen --out`) |
| `/etc/no1d-maker/nostr.key` | `no1d-maker` 0600 | maker Nostr signing key, 64 hex |
| `/etc/no1d-maker/maker.env` | `root` 0600 | `SWAP_PASSPHRASE=…` and `NO1D_MAKER_NOSTR_SECRET_FILE=/etc/no1d-maker/nostr.key` |
| `/etc/no1d-maker/quoter.json` | `no1d-maker` 0600 | quote-producer config from `swap-cli maker init` |
| `/etc/no1d-maker/quoter.env` | `root` 0600 | `NO1D_PRICE_URL`, `NO1D_NOID_RPC`, `NO1D_NOID_RPC_2`, `NO1D_ETH_RPC`, `NO1D_ETH_RPC_2` (URLs can carry API keys) |
| `/var/lib/no1d-maker/vault/mm-vault.json` (+ `.lock`, `.successors.jsonl`) | `no1d-maker` 0600 | mm-vault (hot spending side only) |

```sh
sudo install -m 0600 -o no1d-maker -g no1d-maker deploy/linux-maker/maker-config.example.json /etc/no1d-maker/maker-config.json
sudo -u no1d-maker sh -c 'umask 077; node /opt/no1d-maker/eth/scripts/live.js keygen --out /etc/no1d-maker/eth.key'   # prints the address only
sudo -u no1d-maker sh -c 'umask 077; openssl rand -hex 32 > /etc/no1d-maker/nostr.key'
sudo install -m 0600 -o root -g root /dev/null /etc/no1d-maker/maker.env
sudoedit /etc/no1d-maker/maker.env   # two lines: SWAP_PASSPHRASE=<long random passphrase> and NO1D_MAKER_NOSTR_SECRET_FILE=/etc/no1d-maker/nostr.key
sudo -u no1d-maker swap-cli mm-vault create --help   # create the vault; the RECOVERY key stays offline, only its address goes here
sudo -u no1d-maker find /etc/no1d-maker /var/lib/no1d-maker -type f -perm /077   # must print nothing
```

> [!CAUTION]
> The vault's `--recovery-key` must be a **cold** key that never touches this server. A hot-key compromise is then bounded by
> the vault budget and the executor caps; the cold key is what gets funds back.

Edit `maker-config.json`: replace the `REPLACE_WITH_…` addresses and the `*.example.invalid` RPC URLs (two independent
providers per chain: `noidRpc`/`noidRpc2` and `ethRpc`/`ethRpc2`; `requireDualNode` makes a single node a hard error).
`transport: "curl"` is what makes `https://` RPCs work (the image and the host both need `curl`).
Keep `allowStaleReclaim: true`: after a crash or reboot the daemon reclaims the lockfile only when the old holder is provably dead.

### Quote producer (`no1d-maker-quotes.service`)

The executor only consumes quotes; `swap-cli maker run` produces them into `/var/lib/no1d-maker/quotes/quotes.json`.

```sh
sudo -u no1d-maker swap-cli maker init --help     # create /etc/no1d-maker/quoter.json (public keys only; pick --chain eth-sepolia first)
sudo install -m 0600 -o root -g root /dev/null /etc/no1d-maker/quoter.env
sudoedit /etc/no1d-maker/quoter.env               # NO1D_PRICE_URL=… NO1D_NOID_RPC=… NO1D_NOID_RPC_2=… NO1D_ETH_RPC=… NO1D_ETH_RPC_2=… (two distinct providers per chain)
sudo systemctl enable --now no1d-maker-quotes
```

It starts with **simulated** quotes, which the executor accepts only in dry-run. Going live is `NO1D_QUOTER_EXTRA_ARGS=--live --i-understand-live-maker`
in `quoter.env`, at the same time as the executor's `--live`. `maker run` exits **0** on purpose when the kill-switch file appears or after
`max_consecutive_errors`, after writing a halted snapshot, so `Restart=on-failure` does not bring it back: look at why, then `systemctl start` it.
The unit's `ExecStart` is derived from `swap-cli maker --help`; it is validated here only statically.
Note that `no1d-maker-quotes.service` passes `--price-url`, `--noid-rpc`, and `--eth-rpc` in `swap-cli maker run` `argv`. If any of those URLs embed API keys or provider tokens, run on a dedicated single-tenant VPS or mount `/proc` with `hidepid=2` so other local users cannot inspect `/proc/<pid>/cmdline`.

## 3. Stage 1: dry-run check

```sh
sudo -u no1d-maker node /opt/no1d-maker/ui/app/lib/maker-executor-cli.js --config /etc/no1d-maker/maker-config.json --once --json
sudo -u no1d-maker swap-cli mm-vault status --vault /var/lib/no1d-maker/vault/mm-vault.json --noid-rpc <url> --noid-rpc-2 <url2> --transport curl
sudo systemctl daemon-reload && sudo systemctl enable --now no1d-maker no1d-maker-quotes
journalctl -u no1d-maker -f          # expect "[maker-executor dry-run] started", then "would_*" actions, no live txs
```

Exit when: config loads, the vault status is healthy against both NOID nodes, quotes are read, and a day passes with no `executor error`.

## 4. Stage 2: Sepolia soak

1. Fund the Sepolia address of `eth.key` with Sepolia ETH, and the vault with a **small** NOID budget (or point `noidRpc*` at a Parano1d testnet and add `"allowTestnet": true`).
2. Keep `allowProduction: false` and the example caps. Go live with a drop-in:

```sh
sudo systemctl edit no1d-maker
#   [Service]
#   ExecStart=
#   ExecStart=/usr/bin/node /opt/no1d-maker/ui/app/lib/maker-executor-cli.js --config /etc/no1d-maker/maker-config.json --live
sudo systemctl restart no1d-maker
```

   Then set `NO1D_QUOTER_EXTRA_ARGS=--live --i-understand-live-maker` in `/etc/no1d-maker/quoter.env` and `sudo systemctl restart no1d-maker-quotes`
   (the executor refuses simulated quotes once it is live).

3. Soak for several days. Exit only after: a completed sell-noid and buy-noid swap, one swap that times out and refunds,
   a `kill -9` and a reboot mid-swap that resume cleanly, a cap refusal (`*_OUTFLOW_EXCEEDED`) seen on purpose, and **no halt**.

## 5. Stage 3: mainnet checklist

- [ ] Stage 2 passed, no `executor error` or `ALERT` in `journalctl -u no1d-maker`, no parked swap (section 7).
- [ ] Cold recovery key is offline and `swap-cli mm-vault recover --dry-run` was rehearsed with it.
- [ ] Both outflow caps and `buyCapConfig` set to what you can lose this week; vault budget and hot ETH balance no larger than that.
- [ ] Two independent RPC providers per chain; `requireDualNode: true`; `ethMaxFeeGwei` set (mainnet refuses to run without it).
- [ ] Backups and alert forwarding working (sections 6 and 7); `find … -perm /077` prints nothing.
- [ ] Change the config as below, `sudo systemctl restart no1d-maker`, then watch the first swap end to end.

Replace these keys (illustrative first-week caps; ETH amounts are wei, NOID amounts micro-NOID, 1 NOID = 1 000 000):

<!-- mainnet-overrides -->
```json
{
  "allowProduction": true,
  "addresses": {
    "makerNoid": "REPLACE_WITH_YOUR_NOID_PAYOUT_ADDRESS",
    "quoteAddresses": { "eth:mainnet": "REPLACE_WITH_YOUR_MAINNET_ETH_ADDRESS" }
  },
  "limits": {
    "maxSwapNoidMicro": "10000000",
    "maxSwapQuoteUnitsByAsset": { "ETH": "10000000000000000" },
    "maxHourlyNoidOutflowMicro": "10000000",
    "maxDailyNoidOutflowMicro": "30000000",
    "maxHourlyQuoteOutflowByAsset": { "ETH": "20000000000000000" },
    "maxDailyQuoteOutflowByAsset": { "ETH": "50000000000000000" },
    "maxConcurrentSwaps": 1,
    "maxConsecutiveErrors": 3
  },
  "buyCapConfig": {
    "maxSingleBuyNoidMicro": "10000000",
    "maxDailyBuyNoidMicro": "30000000",
    "windowS": 86400
  },
  "cli": {
    "noidRpc": "https://REPLACE-mainnet-noid-a",
    "noidRpc2": "https://REPLACE-mainnet-noid-b",
    "ethRpc": "https://REPLACE-mainnet-eth-a",
    "ethRpc2": "https://REPLACE-mainnet-eth-b",
    "ethMaxFeeGwei": "30"
  }
}
```

The `cli` block above lists only the keys that change: keep `swapCliBin`, `transport`, `curlPath`, `requireDualNode`, `ethKeyFile`, etc. from the example.

## 6. Backups

The vault writes `<vault>.successors.jsonl` (`/var/lib/no1d-maker/vault/mm-vault.json.successors.jsonl`) **before** it
persists or sends each transaction: it is the durable record you recover from if the vault file is lost or rolled back.
It is append-only: never edit or truncate it. `swap-cli` refuses to append past 64 MiB; archive it beside the vault when it nears that.

Copy off the host at least daily and after every funding, **encrypted**, with the service stopped or no swap funding in flight:
`mm-vault.json`, `mm-vault.json.successors.jsonl`, `state/maker-executor-state.json` (the anti-double-fund tombstones and outflow ledger). Never back up the cold key together with them.

## 7. Recovery and alerts

**Halt (`--clear-halt`).** After a circuit breaker trips the executor halts and stays halted across restarts. Find out why first
(`journalctl -u no1d-maker`, `haltReasons` in the state file), fix the cause, then:

```sh
sudo systemctl stop no1d-maker
sudo -u no1d-maker node /opt/no1d-maker/ui/app/lib/maker-executor-cli.js --config /etc/no1d-maker/maker-config.json \
  --state-dir /var/lib/no1d-maker/state --clear-halt
sudo systemctl start no1d-maker
```

`--clear-halt` clears only the halt latch and error counters; funding tombstones, the outflow ledger and quarantined swaps are kept. It takes the executor lock, so stop the service first (a live holder is never reclaimed) and cannot be combined with `--live`/`--once`.

**Cold-recovery alert.** `executor error: ALERT COLD_RECOVERY_REQUIRED swap <id>: …` (repeated hourly as `ATTENTION_REMINDER`) means a swap's NOID refund
is paid to the **cold recovery key**, not the hot wallet, so the executor cannot and will not move it. The swap is parked: it holds no concurrency slot and is no longer dispatched. To handle it:

1. Pull the alert lines: `journalctl -u no1d-maker | grep -E 'ALERT|ATTENTION'`. Note the swap id.
2. Check the HTLC on chain. If the taker claimed it, the NOID is spent and there is nothing to recover; otherwise wait for the refund height.
3. Recover with the offline cold key and confirm the funds arrived at the cold address.
4. Close the parked swap so the hourly reminder stops (the alert prints the first 12 hex characters of the id; a unique prefix of 12 to 64 is accepted):

```sh
sudo systemctl stop no1d-maker
sudo -u no1d-maker node /opt/no1d-maker/ui/app/lib/maker-executor-cli.js --config /etc/no1d-maker/maker-config.json \
  --state-dir /var/lib/no1d-maker/state --ack-attention <swap-id>
sudo systemctl start no1d-maker
```

   `--ack-attention` takes the executor lock (stop the daemon first), closes that one swap as `recovered` and frees its taker-guard slot; it touches nothing else
   (funding tombstones, the outflow ledger and the halt latch are unchanged). It **refuses** a swap that is not parked: a flagged-but-unparked swap is still being
   claimed or refunded automatically and must not be closed by hand. Run it only after step 3 confirmed the funds. Never delete state files to silence the reminder.

Wire the alert grep into whatever pages you (cron, `journalctl -f` forwarder); the unit does not notify anyone by itself.

## 8. Container route

```sh
docker run -d --name no1d-maker --restart on-failure:5 \
  --read-only --tmpfs /tmp:rw,noexec,nosuid,nodev,size=16m \
  --cap-drop ALL --security-opt no-new-privileges --stop-timeout 60 \
  -v no1d-maker-data:/var/lib/no1d-maker \
  -v /etc/no1d-maker:/etc/no1d-maker:ro \
  --env-file /etc/no1d-maker/maker.env \
  no1d-maker:local            # add --live as the last argument only after Stage 1
```

The image user is UID/GID 10001 (build args `MAKER_UID`/`MAKER_GID`): `/etc/no1d-maker/maker-config.json`, `eth.key` and `nostr.key` must be owned by that UID with mode `0600`
(`chown 10001:10001`), and `NO1D_MAKER_NOSTR_SECRET_FILE` must point at the in-container path. The container needs outbound network only.

The quote producer runs from the same image: `docker run --entrypoint swap-cli … no1d-maker:local maker run <the flags of no1d-maker-quotes.service>` (pass the URLs as arguments; the image has no shell to expand `${…}`), sharing the `/var/lib/no1d-maker` volume. Maintenance flags (`--clear-halt`, `--ack-attention <swap-id>`) are extra arguments to a one-off `docker run` of the executor image, with the daemon container stopped.

## A damaged successor log, and the chaos suite

`<vault>.successors.jsonl` is the append-only record of every vault transaction's successor opening, written before the transaction is sent. If a
crash or an edit leaves it with a torn last line (no closing newline) or a line that is not a record, `mm-vault fund-htlc` and every mutating
`mm-vault sync` (which the executor runs at each start and tick) refuse with an error that starts `successor log <path> is damaged`: nothing is
persisted, sent or appended, and the executor halts after its error budget. Do not delete or truncate the file by hand to make the error go
away: restore it from a backup (or, for a torn last line you have confirmed is not a transaction that landed, repair it and keep a copy), then
clear the halt (`--clear-halt`) and restart. A swap that was waiting for funding meanwhile may be aborted by its taker; that is the protocol, not a fault.

`ui/app/test/maker-chaos-soak.test.js` (opt-in, about 2 minutes: `NOID_CHAOS=1 node --test ui/app/test/maker-chaos-soak.test.js`) kills the real maker
with SIGKILL at the worst moments (after the vault persisted a funding, after an Ethereum lock was mined), corrupts the log, and soaks eight
interleaved swaps on the real `swap-cli`, `live.js`, Hardhat and a loopback Parano1d node. Run it before a release that touches the executor or the vault.
