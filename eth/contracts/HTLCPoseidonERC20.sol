// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Poseidon2b} from "./Poseidon2b.sol";

/**
 * @title HTLCPoseidonERC20
 * @notice Hash-time-locked contract for allowlisted ERC-20 stablecoins (USDT, USDC) whose lock is
 *         a Parano1d ADDRESS: claim succeeds when Poseidon2b.addr(secret) == lockAddr. Ethereum
 *         half of a NOID <-> USDT/USDC atomic swap in which the ERC-20 leg is locked on
 *         A = Addr(s), the same 32 bytes that are the claim authority of the Parano1d lock.
 *
 * DESIGN PROPERTIES
 * -----------------
 *   1. Zero constructor args and zero immutable variables: runtime bytecode is identical across
 *      Ethereum mainnet, Sepolia, and local Hardhat networks, so a single pinned runtime code
 *      hash (`HTLC_POSEIDON_ERC20_CODE_HASH`) authenticates the deployment on every chain.
 *   2. Zero external library dependencies (no OpenZeppelin import): minimal inline ERC-20 call
 *      helpers handle both standard bool-return tokens (USDC) and void-return tokens (USDT)
 *      while rejecting EOAs (`token.code.length == 0`) and keeping bytecode immune to upstream
 *      dependency drift.
 *   3. Compile-time token allowlist dispatched on `block.chainid` via `isAllowedToken(token)`.
 *      `address(0)` is never allowed on any chain. Non-allowlisted tokens revert with
 *      `TokenNotAllowed` before any external call.
 *   4. Inbound balance-delta check on `newLock()` rejects fee-on-transfer and lying tokens
 *      (`UnsupportedToken`). Outbound `claim()` / `refund()` intentionally do NOT re-check
 *      balance deltas: only vetted USDT/USDC tokens are allowlisted, and a reverted `claim()`
 *      would already have published the preimage in calldata.
 *   5. Non-payable, with no `receive()`, no `fallback()`, and NO view that computes `Addr(secret)`
 *      (preventing accidental secret disclosure via remote `eth_call`).
 *
 * ENCODING & TIMELOCK RULES (identical to HTLCPoseidonV2)
 * -------------------------------------------------------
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
 *   slot allocation for mainnet USDC/USDT). Send `claim()` with an explicit gas limit of at least
 *   `RECOMMENDED_CLAIM_GAS_LIMIT`.
 */
contract HTLCPoseidonERC20 {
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

    /// @notice Canonical Ethereum Mainnet Tether USD (USDT, 6 decimals, void-return ERC-20).
    address public constant MAINNET_USDT = 0xdAC17F958D2ee523a2206206994597C13D831ec7;
    /// @notice Canonical Ethereum Mainnet Circle USD Coin (USDC, 6 decimals, FiatTokenProxy).
    address public constant MAINNET_USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;

    /// @notice Canonical Sepolia Circle USD Coin (USDC).
    address public constant SEPOLIA_USDC = 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238;
    /// @notice Deployed Sepolia Mock Tether USD (USDT, 6 decimals, void-return ERC-20).
    address public constant SEPOLIA_USDT = 0x1adE36a1905c705CE492c4889c0509D4F2e64467;

    /// @notice Local Hardhat / rehearsal USDT (Hardhat Account #0, nonce 0).
    address public constant LOCAL_USDT = 0x5FbDB2315678afecb367f032d93F642f64180aa3;
    /// @notice Local Hardhat / rehearsal USDC (Hardhat Account #0, nonce 1).
    address public constant LOCAL_USDC = 0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512;

    /// @notice Minimum gas that must remain when claim() reaches the Poseidon2b permutation
    ///         (checked after the cheap validations). Covers the permutation, storage writes and
    ///         event (including EIP-8037 state-creation repricing on `l.preimage`), and a cold
    ///         proxied ERC-20 transfer to a zero-balance receiver (~811k-827k measured on Sepolia
    ///         under EIP-8037 with direct USDT; ~900k-1.0M worst-case with proxied USDC/USDT) plus
    ///         63/64 subcall forwarding margin so claim() fails fast with InsufficientGas() instead
    ///         of reverting inside _safeTransfer after publishing the secret in calldata.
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
