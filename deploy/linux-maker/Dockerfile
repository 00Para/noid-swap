# No1d Swap headless Linux maker: swap-cli + maker-executor-cli.js.
#
# Build context = REPOSITORY ROOT (the sibling file Dockerfile.dockerignore is an allowlist, so key files, swap files,
# passphrases, target/ and node_modules/ can never enter the image):
#
#   docker build -f deploy/linux-maker/Dockerfile -t no1d-maker:local .
#
# No secret is baked in, none is taken as a build argument, and the image runs read-only (see docs/maker-linux.md).
#
# Reproducibility: pin the two base images by digest for a release build, e.g.
#   --build-arg RUST_IMAGE=rust:1.96.0-bookworm@sha256:<digest>
#   --build-arg NODE_IMAGE=node:24-bookworm-slim@sha256:<digest>
# Node 22 works too: --build-arg NODE_IMAGE=node:22-bookworm-slim. Both stages must stay on the same Debian release
# (bookworm), because the Rust binary is dynamically linked against the runtime's glibc.

# The build stage uses the FULL rust image (not -slim): it ships the C toolchain (cc, libc6-dev) the final link needs, and it is
# discarded, so it adds nothing to the runtime image.
ARG RUST_IMAGE=rust:1.96.0-bookworm
ARG NODE_IMAGE=node:24-bookworm-slim

# ---------------------------------------------------------------- stage 1: swap-cli (Rust 1.96.0, same as vendor/parano1d/rust-toolchain.toml)
FROM ${RUST_IMAGE} AS swap-cli-build
ENV CARGO_INCREMENTAL=0 \
    CARGO_TERM_COLOR=never \
    RUSTFLAGS="--remap-path-prefix=/src=/build --remap-path-prefix=/usr/local/cargo=/cargo"
WORKDIR /src
COPY swap-cli/ swap-cli/
COPY parano1d/ parano1d/
COPY vendor/ vendor/
COPY sol/htlc/ sol/htlc/
COPY sol/poseidon2b/ sol/poseidon2b/
COPY equiv/portable/ equiv/portable/
WORKDIR /src/swap-cli
# --locked: Cargo.lock is authoritative; the build fails instead of resolving newer crates.
RUN cargo build --release --locked --bin swap-cli \
 && strip target/release/swap-cli \
 && install -D -m 0755 target/release/swap-cli /out/swap-cli

# ---------------------------------------------------------------- stage 2: the only npm dependency of eth/scripts/live.js
FROM ${NODE_IMAGE} AS node-deps
# Keep equal to the "ethers" version in eth/package-lock.json (ui/app/test/linux-maker-packaging.test.js checks this).
# ethers 6 pins every one of its own dependencies exactly, so this install is deterministic.
ARG ETHERS_VERSION=6.17.0
WORKDIR /deps
RUN npm install --prefix /deps --omit=dev --ignore-scripts --no-audit --no-fund --no-package-lock "ethers@${ETHERS_VERSION}" \
 && npm cache clean --force

# ---------------------------------------------------------------- stage 3: contract artifacts eth/scripts/live.js loads at run time
# live.js reads eth/artifacts/contracts/<Name>.sol/<Name>.json (ABI + deployedBytecode, whose keccak is the code hash it pins).
# The artifacts are not in git (`npx hardhat compile` makes them), so they are compiled here from the lockfile-pinned toolchain.
# (hardhat.config.js falls back to the pure-JS solc 0.8.24 where no native compiler can be downloaded; output is identical.)
FROM ${NODE_IMAGE} AS eth-artifacts
ENV HARDHAT_DISABLE_TELEMETRY_PROMPT=true
WORKDIR /eth
COPY eth/package.json eth/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY eth/hardhat.config.js ./
COPY eth/contracts/ contracts/
RUN npx --no-install hardhat compile

# ---------------------------------------------------------------- stage 4: minimal runtime
FROM ${NODE_IMAGE} AS runtime
ARG MAKER_UID=10001
ARG MAKER_GID=10001

# curl: required by `--transport curl` (HTTPS RPC endpoints). ca-certificates: TLS roots for it.
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid "${MAKER_GID}" no1d-maker \
 && useradd --system --uid "${MAKER_UID}" --gid "${MAKER_GID}" --no-create-home \
        --home-dir /var/lib/no1d-maker --shell /usr/sbin/nologin no1d-maker \
 && install -d -m 0700 -o "${MAKER_UID}" -g "${MAKER_GID}" /var/lib/no1d-maker \
 && install -d -m 0755 /etc/no1d-maker

# Code is root-owned and read-only to the maker; the layout mirrors the repository, because the default
# eth/sol live-script paths and the poseidon spec directory are resolved relative to ui/app/lib.
COPY --from=swap-cli-build /out/swap-cli /usr/local/bin/swap-cli
COPY ui/app/lib/ /opt/no1d-maker/ui/app/lib/
COPY ui/app/vendor/ /opt/no1d-maker/ui/app/vendor/
COPY eth/scripts/ /opt/no1d-maker/eth/scripts/
COPY --from=node-deps /deps/node_modules/ /opt/no1d-maker/eth/node_modules/
COPY --from=eth-artifacts /eth/artifacts/contracts/HTLC.sol/HTLC.json /opt/no1d-maker/eth/artifacts/contracts/HTLC.sol/HTLC.json
COPY --from=eth-artifacts /eth/artifacts/contracts/HTLCPoseidonV2.sol/HTLCPoseidonV2.json /opt/no1d-maker/eth/artifacts/contracts/HTLCPoseidonV2.sol/HTLCPoseidonV2.json
COPY --from=eth-artifacts /eth/artifacts/contracts/HTLCPoseidonERC20.sol/HTLCPoseidonERC20.json /opt/no1d-maker/eth/artifacts/contracts/HTLCPoseidonERC20.sol/HTLCPoseidonERC20.json
COPY --from=eth-artifacts /eth/artifacts/contracts/HTLCPoseidonERC20V2.sol/HTLCPoseidonERC20V2.json /opt/no1d-maker/eth/artifacts/contracts/HTLCPoseidonERC20V2.sol/HTLCPoseidonERC20V2.json
COPY sol/scripts/ /opt/no1d-maker/sol/scripts/
COPY sol/src/ /opt/no1d-maker/sol/src/
COPY equiv/portable/src/ /opt/no1d-maker/equiv/portable/src/

# No secret of any kind is baked into the image. Config (0600), keys and passphrase arrive at run time.
ENV NODE_ENV=production \
    HOME=/var/lib/no1d-maker

# The ONLY writable path (state, vault, quotes file). Mount a volume owned by MAKER_UID:MAKER_GID.
# With --read-only also give the container a small tmpfs: --tmpfs /tmp:rw,noexec,nosuid,nodev,size=16m
VOLUME ["/var/lib/no1d-maker"]
WORKDIR /var/lib/no1d-maker
USER ${MAKER_UID}:${MAKER_GID}

STOPSIGNAL SIGTERM
# Dry-run unless `--live` is appended to the command. The config file must be 0600 and owned by MAKER_UID.
ENTRYPOINT ["node", "/opt/no1d-maker/ui/app/lib/maker-executor-cli.js"]
CMD ["--config", "/etc/no1d-maker/maker-config.json"]
