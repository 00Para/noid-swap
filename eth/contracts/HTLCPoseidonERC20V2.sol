// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Poseidon2b} from "./Poseidon2b.sol";

/**
 * @title HTLCPoseidonERC20V2
 * @notice Multi-EVM hash-time-locked contract for allowlisted ERC-20 stablecoins (USDT, USDC) whose
 *         lock is a Parano1d ADDRESS: claim succeeds when Poseidon2b.addr(secret) == lockAddr.
 *         EVM half of a NOID <-> USDT/USDC atomic swap across Ethereum, Base, Optimism, Arbitrum,
 *         Polygon PoS, BNB Smart Chain, their canonical testnets, and local Hardhat networks.
 *
 * DESIGN PROPERTIES
 * -----------------
 *   1. Zero constructor args and zero immutable variables: runtime bytecode is identical across
 *      every EVM chain, so a single pinned runtime code hash (`HTLC_POSEIDON_ERC20_V2_CODE_HASH`)
 *      authenticates the deployment on every supported chain.
 *   2. Zero admin, pause, or upgrade keys; zero external library dependencies: minimal inline
 *      ERC-20 call helpers handle both standard bool-return tokens (USDC) and void-return tokens
 *      (USDT) while rejecting EOAs (`token.code.length == 0`) and keeping bytecode immune to
 *      upstream dependency drift.
 *   3. Compile-time token allowlist dispatched on `block.chainid` via `isAllowedToken(token)`.
 *      `address(0)` is never allowed on any chain. Unknown chains (including testnets without
 *      canonical stablecoin contracts) fail closed and return false. Non-allowlisted tokens revert
 *      with `TokenNotAllowed` before any external call.
 *   4. Inbound balance-delta check on `newLock()` rejects fee-on-transfer and lying tokens
 *      (`UnsupportedToken`). Outbound `claim()` / `refund()` intentionally do NOT re-check
 *      balance deltas: only vetted USDT/USDC tokens are allowlisted, and a reverted `claim()`
 *      would already have published the preimage in calldata.
 *   5. Non-payable, with no `receive()`, no `fallback()`, and NO view that computes `Addr(secret)`
 *      (preventing accidental secret disclosure via remote `eth_call`).
 *
 * ENCODING & TIMELOCK RULES (identical to HTLCPoseidonV2 & HTLCPoseidonERC20)
 * ---------------------------------------------------------------------------
 *   - secret   = exactly 32 raw bytes (`bytes32`); `claim()` enforces `msg.data.length == 68`.
 *   - lockAddr = 32-byte Parano1d raw address `Addr(s)` (bech32m `o1...` payload, big-endian).
 *   - claim()  only while `block.timestamp < timelock`; callable by anyone, always pays `receiver`.
 *   - refund() only when  `block.timestamp >= timelock`; callable by `sender` only.
 *   - lockId   = `keccak256(abi.encodePacked(sender, receiver, token, amount, lockAddr, timelock))`.
 *
 * COST AND GAS
 * ------------
 *   One Poseidon2b permutation (~430k gas) plus lock state writes plus a cold ERC-20 `transfer()`
 *   (including proxy delegatecall, pause/blacklist checks, and zero-to-nonzero receiver balance
 *   slot allocation). Send `claim()` with an explicit gas limit of at least
 *   `RECOMMENDED_CLAIM_GAS_LIMIT` (plus chain-specific L1 calldata gas on Arbitrum Nitro).
 */
contract HTLCPoseidonERC20V2 {
    struct Lock {
        address sender;
        address receiver;
        address token;
        uint256 amount;
        bytes32 lockAddr;
        uint256 timelock;
        bool claimed;
        bool refunded;
        bytes32 preimage; // zero until claimed
    }

    // --- Compile-time chain-dispatched token allowlist (zero immutables) ---

    /// @notice Ethereum Mainnet (chainId 1): Tether USD (USDT, 6 dec, void-return) & Circle USDC (6 dec).
    address public constant MAINNET_USDT = 0xdAC17F958D2ee523a2206206994597C13D831ec7;
    address public constant MAINNET_USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;

    /// @notice Ethereum Sepolia (chainId 11155111): Circle testnet USDC & deployed Sepolia Mock USDT.
    address public constant SEPOLIA_USDC = 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238;
    address public constant SEPOLIA_USDT = 0x1adE36a1905c705CE492c4889c0509D4F2e64467;

    /// @notice Base Mainnet (chainId 8453): native Circle USDC (6 dec).
    address public constant BASE_USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    /// @notice Base Sepolia (chainId 84532): Circle testnet USDC (6 dec).
    address public constant BASE_SEPOLIA_USDC = 0x036CbD53842c5426634e7929541eC2318f3dCF7e;

    /// @notice Optimism Mainnet (chainId 10): native Circle USDC (6 dec) & canonical USDT (6 dec).
    address public constant OPTIMISM_USDC = 0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85;
    address public constant OPTIMISM_USDT = 0x94b008aA00579c1307B0EF2c499aD98a8ce58e58;
    /// @notice Optimism Sepolia (chainId 11155420): Circle testnet USDC (6 dec).
    address public constant OPTIMISM_SEPOLIA_USDC = 0x5fd84259d66Cd46123540766Be93DFE6D43130D7;

    /// @notice Arbitrum One (chainId 42161): native Circle USDC (6 dec) & canonical USDT (6 dec).
    address public constant ARBITRUM_USDC = 0xaf88d065e77c8cC2239327C5EDb3A432268e5831;
    address public constant ARBITRUM_USDT = 0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9;
    /// @notice Arbitrum Sepolia (chainId 421614): Circle testnet USDC (6 dec).
    address public constant ARBITRUM_SEPOLIA_USDC = 0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d;

    /// @notice Polygon PoS (chainId 137): native Circle USDC (6 dec) & PoS USDT (6 dec).
    address public constant POLYGON_USDC = 0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359;
    address public constant POLYGON_USDT = 0xc2132D05D31c914a87C6611C10748AEb04B58e8F;
    /// @notice Polygon Amoy (chainId 80002): Circle testnet USDC (6 dec).
    address public constant POLYGON_AMOY_USDC = 0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582;

    /// @notice BNB Smart Chain (chainId 56): Binance-Peg USDT (18 dec) & Binance-Peg USDC (18 dec).
    address public constant BSC_USDT = 0x55d398326f99059fF775485246999027B3197955;
    address public constant BSC_USDC = 0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d;

    /// @notice Local Hardhat / rehearsal USDT (Hardhat Account #0, nonce 0) & USDC (nonce 1).
    address public constant LOCAL_USDT = 0x5FbDB2315678afecb367f032d93F642f64180aa3;
    address public constant LOCAL_USDC = 0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512;

    /// @notice Minimum gas that must remain when claim() reaches the Poseidon2b permutation
    ///         (checked after the cheap validations). Covers the permutation, storage writes and
    ///         event (including EIP-8037 state-creation repricing on `l.preimage`), and a cold
    ///         proxied ERC-20 transfer to a zero-balance receiver plus 63/64 subcall forwarding
    ///         margin so claim() fails fast with InsufficientGas() instead of reverting inside
    ///         _safeTransfer after publishing the secret in calldata.
    uint256 public constant MIN_CLAIM_GAS = 1_050_000;

    /// @notice Recommended transaction gas limit for claim(): MIN_CLAIM_GAS plus intrinsic cost,
    ///         worst-case 0xff calldata, cold lock/reentrancy storage reads (~40k), plus margin.
    uint256 public constant RECOMMENDED_CLAIM_GAS_LIMIT = 1_250_000;

    mapping(bytes32 => Lock) private _locks;

    event Locked(
        bytes32 indexed lockId,
        address indexed sender,
        address indexed receiver,
        address token,
        uint256 amount,
        bytes32 lockAddr,
        uint256 timelock
    );
    event Claimed(bytes32 indexed lockId, bytes32 preimage);
    event Refunded(bytes32 indexed lockId);

    error ZeroAmount();
    error ZeroReceiver();
    error InvalidReceiver();
    error TokenNotAllowed();
    error UnsupportedToken();
    error TimelockNotInFuture();
    error LockAlreadyExists();
    error LockNotFound();
    error InvalidPreimage();
    error TimelockExpired();
    error TimelockNotExpired();
    error AlreadyClaimed();
    error AlreadyRefunded();
    error NotSender();
    error TransferFailed();
    error Reentrancy();
    error BadCalldataLength();
    error InsufficientGas();

    uint256 private _status = 1; // 1 = not entered, 2 = entered

    modifier nonReentrant() {
        if (_status == 2) revert Reentrancy();
        _status = 2;
        _;
        _status = 1;
    }

    /// @notice Returns true iff `token` is allowlisted on the current `block.chainid`.
    function isAllowedToken(address token) public view returns (bool) {
        if (token == address(0)) return false;
        uint256 cid = block.chainid;
        if (cid == 1) {
            return token == MAINNET_USDT || token == MAINNET_USDC;
        }
        if (cid == 11155111) {
            return token == SEPOLIA_USDT || token == SEPOLIA_USDC;
        }
        if (cid == 8453) {
            return token == BASE_USDC;
        }
        if (cid == 84532) {
            return token == BASE_SEPOLIA_USDC;
        }
        if (cid == 10) {
            return token == OPTIMISM_USDC || token == OPTIMISM_USDT;
        }
        if (cid == 11155420) {
            return token == OPTIMISM_SEPOLIA_USDC;
        }
        if (cid == 42161) {
            return token == ARBITRUM_USDC || token == ARBITRUM_USDT;
        }
        if (cid == 421614) {
            return token == ARBITRUM_SEPOLIA_USDC;
        }
        if (cid == 137) {
            return token == POLYGON_USDC || token == POLYGON_USDT;
        }
        if (cid == 80002) {
            return token == POLYGON_AMOY_USDC;
        }
        if (cid == 56) {
            return token == BSC_USDT || token == BSC_USDC;
        }
        if (cid == 31337 || cid == 1337) {
            return token == LOCAL_USDT || token == LOCAL_USDC;
        }
        return false;
    }

    /// @notice Compute the deterministic id a lock with these parameters will have.
    function computeLockId(
        address sender,
        address receiver,
        address token,
        uint256 amount,
        bytes32 lockAddr,
        uint256 timelock
    ) public pure returns (bytes32) {
        return keccak256(abi.encodePacked(sender, receiver, token, amount, lockAddr, timelock));
    }

    /**
     * @notice Lock `amount` of an allowlisted ERC-20 `token` for `receiver` under `lockAddr`
     *         until `timelock`. Caller must approve this contract for at least `amount` first.
     * @param lockAddr Parano1d address Addr(s) of the 32-byte secret.
     * @param timelock Absolute Unix timestamp; must be strictly in the future.
     * @param receiver Fixed payee on claim (cannot be zero, this contract, or the token).
     * @param token    Allowlisted ERC-20 token address for the current chain.
     * @param amount   Token amount in smallest units (must be > 0).
     * @return lockId  Identifier of the new lock.
     */
    function newLock(
        bytes32 lockAddr,
        uint256 timelock,
        address receiver,
        address token,
        uint256 amount
    ) external nonReentrant returns (bytes32 lockId) {
        if (amount == 0) revert ZeroAmount();
        if (receiver == address(0)) revert ZeroReceiver();
        if (receiver == address(this)) revert InvalidReceiver();
        if (!isAllowedToken(token)) revert TokenNotAllowed();
        if (receiver == token) revert InvalidReceiver();
        if (timelock <= block.timestamp) revert TimelockNotInFuture();

        lockId = computeLockId(msg.sender, receiver, token, amount, lockAddr, timelock);
        if (_locks[lockId].sender != address(0)) revert LockAlreadyExists();

        // effects before external calls (CEI + nonReentrant)
        _locks[lockId] = Lock({
            sender: msg.sender,
            receiver: receiver,
            token: token,
            amount: amount,
            lockAddr: lockAddr,
            timelock: timelock,
            claimed: false,
            refunded: false,
            preimage: bytes32(0)
        });

        // interaction + inbound balance-delta verification
        uint256 beforeBal = _balanceOf(token, address(this));
        _safeTransferFrom(token, msg.sender, address(this), amount);
        uint256 afterBal = _balanceOf(token, address(this));
        if (afterBal < beforeBal || afterBal - beforeBal != amount) revert UnsupportedToken();

        emit Locked(lockId, msg.sender, receiver, token, amount, lockAddr, timelock);
    }

    /**
     * @notice Reveal the secret and transfer the locked ERC-20 tokens to `receiver`. Callable by
     *         anyone; funds always go to the lock's fixed receiver. Send with a gas limit of at
     *         least `RECOMMENDED_CLAIM_GAS_LIMIT`.
     */
    function claim(bytes32 lockId, bytes32 preimage) external nonReentrant {
        // selector (4) + lockId (32) + preimage (32): the secret is exactly 32 bytes, no tail
        if (msg.data.length != 68) revert BadCalldataLength();

        Lock storage l = _locks[lockId];
        if (l.sender == address(0)) revert LockNotFound();
        if (l.claimed) revert AlreadyClaimed();
        if (l.refunded) revert AlreadyRefunded();
        if (block.timestamp >= l.timelock) revert TimelockExpired();
        if (gasleft() < MIN_CLAIM_GAS) revert InsufficientGas();
        if (Poseidon2b.addr(preimage) != l.lockAddr) revert InvalidPreimage();

        // effects
        l.claimed = true;
        l.preimage = preimage;
        address token = l.token;
        address receiver = l.receiver;
        uint256 amount = l.amount;

        emit Claimed(lockId, preimage);

        // interaction
        _safeTransfer(token, receiver, amount);
    }

    /// @notice Return the locked ERC-20 tokens to the sender after the timelock, if unclaimed.
    function refund(bytes32 lockId) external nonReentrant {
        Lock storage l = _locks[lockId];
        if (l.sender == address(0)) revert LockNotFound();
        if (msg.sender != l.sender) revert NotSender();
        if (l.claimed) revert AlreadyClaimed();
        if (l.refunded) revert AlreadyRefunded();
        if (block.timestamp < l.timelock) revert TimelockNotExpired();

        // effects
        l.refunded = true;
        address token = l.token;
        address sender = l.sender;
        uint256 amount = l.amount;

        emit Refunded(lockId);

        // interaction
        _safeTransfer(token, sender, amount);
    }

    /// @notice Full lock record. Reverts if the lock does not exist.
    function getLock(bytes32 lockId) external view returns (Lock memory) {
        Lock memory l = _locks[lockId];
        if (l.sender == address(0)) revert LockNotFound();
        return l;
    }

    // --- Minimal zero-dependency ERC-20 helpers (supports void-return USDT & bool-return USDC) ---

    function _safeTransfer(address token, address to, uint256 amount) private {
        if (token.code.length == 0) revert TransferFailed();
        // transfer(address,uint256) = 0xa9059cbb
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        if (!ok || (ret.length != 0 && (ret.length != 32 || abi.decode(ret, (uint256)) != 1))) {
            revert TransferFailed();
        }
    }

    function _safeTransferFrom(address token, address from, address to, uint256 amount) private {
        if (token.code.length == 0) revert TransferFailed();
        // transferFrom(address,address,uint256) = 0x23b872dd
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0x23b872dd, from, to, amount));
        if (!ok || (ret.length != 0 && (ret.length != 32 || abi.decode(ret, (uint256)) != 1))) {
            revert TransferFailed();
        }
    }

    function _balanceOf(address token, address account) private view returns (uint256) {
        if (token.code.length == 0) revert TransferFailed();
        // balanceOf(address) = 0x70a08231
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSelector(0x70a08231, account));
        if (!ok || ret.length != 32) revert TransferFailed();
        return abi.decode(ret, (uint256));
    }
}
