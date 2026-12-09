"use strict";
/*
 * A real local Hardhat node for the Wave 4 E2E: `hardhat node` on an ephemeral loopback port (chain id 31337, the chain the
 * `rehearsal` swap profile is pinned to), the REAL `eth/scripts/live.js` deploying the REAL HTLCPoseidonV2 artifact, and a few
 * Hardhat test-RPC helpers (manual mining, time travel). Loopback only.
 */

const cp = require("node:child_process");
const net = require("node:net");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const ETH_DIR = path.join(REPO_ROOT, "eth");
const LIVE_JS = path.join(ETH_DIR, "scripts/live.js");
const HARDHAT_CLI = path.join(ETH_DIR, "node_modules/hardhat/internal/cli/cli.js");

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

async function rpc(url, method, params = []) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

function execAsync(bin, args, { env = {}, cwd = undefined, timeout = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    cp.execFile(
      bin,
      args,
      { encoding: "utf8", cwd, timeout, maxBuffer: 8 * 1024 * 1024, env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, ...env } },
      (err, stdout, stderr) => (err ? reject(new Error(`${path.basename(bin)} ${args.slice(0, 2).join(" ")}: ${stderr || stdout || err.message}`)) : resolve({ stdout, stderr })),
    );
  });
}

async function startHardhat() {
  const port = await freePort();
  const child = cp.spawn(process.execPath, [HARDHAT_CLI, "node", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: ETH_DIR,
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 90_000;
  for (;;) {
    try {
      await rpc(url, "eth_chainId");
      break;
    } catch {
      if (child.exitCode !== null) throw new Error(`hardhat node exited early: ${log.slice(-500)}`);
      if (Date.now() > deadline) throw new Error("hardhat node did not start in time");
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  return {
    url,
    rpc: (m, p) => rpc(url, m, p),
    async fund(address, ethWeiHex = "0x56BC75E2D63100000") {
      await rpc(url, "hardhat_setBalance", [address, ethWeiHex]);
    },
    async stop() {
      child.kill("SIGTERM");
      await new Promise((r) => {
        const t = setTimeout(r, 3000);
        child.once("exit", () => {
          clearTimeout(t);
          r();
        });
      });
    },
  };
}

/** A fresh keyfile + its address, funded on the node. */
async function newFundedKey(node, keyFile) {
  await execAsync(process.execPath, [LIVE_JS, "keygen", "--out", keyFile]);
  const out = await execAsync(process.execPath, [LIVE_JS, "address", "--key-file", keyFile]);
  const address = JSON.parse(out.stdout).address;
  await node.fund(address);
  return address;
}

/** Deploy the REAL HTLCPoseidonV2 with `live.js deploy` and return its address. */
async function deployPoseidon(node, deployerKeyFile) {
  const out = await execAsync(process.execPath, [LIVE_JS, "deploy", "--contract-kind", "poseidon", "--key-file", deployerKeyFile], {
    env: { ETH_RPC_URL: node.url },
  });
  const json = JSON.parse(out.stdout.slice(out.stdout.indexOf("{")));
  return json.contract;
}

module.exports = { startHardhat, newFundedKey, deployPoseidon, execAsync, LIVE_JS };
