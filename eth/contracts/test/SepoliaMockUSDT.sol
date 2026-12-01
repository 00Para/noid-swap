// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title SepoliaMockUSDT
 * @notice TESTNET ONLY — DO NOT DEPLOY ON ETHEREUM MAINNET.
 *         Mainnet-USDT-faithful 6-decimal mock token for Sepolia end-to-end testing of
 *         `HTLCPoseidonERC20` (matching Tether USD `0xdAC17F958D2ee523a2206206994597C13D831ec7`
 *         quirks: void-return `transfer` / `transferFrom` / `approve` and strict
 *         zero-before-nonzero `approve` enforcement).
 */
contract SepoliaMockUSDT {
    string public constant name = "Mock Tether USD (No1d Sepolia)";
    string public constant symbol = "USDT";
    uint8 public constant decimals = 6;

    uint256 public totalSupply;
    address public immutable owner;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor() {
        owner = msg.sender;
    }

    /**
     * @notice Mainnet-Tether safety-view ABI parity: mock token is never paused.
     */
    function paused() external pure returns (bool) {
        return false;
    }

    /**
     * @notice Mainnet-Tether safety-view ABI parity: mock token never blacklists addresses.
     */
    function isBlackListed(address) external pure returns (bool) {
        return false;
    }

    /**
     * @notice Mint `amount` test USDT base units (6 decimals) to `to`. Owner-only.
     */
    function mint(address to, uint256 amount) external {
        require(msg.sender == owner, "USDT: caller is not owner");
        require(to != address(0), "USDT: mint to zero address");
        require(amount != 0, "USDT: mint amount is zero");

        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    /**
     * @notice Mainnet-USDT-faithful void-return approve with zero-before-nonzero quirk.
     *         Setting a non-zero allowance when the current allowance is already non-zero reverts.
     */
    function approve(address spender, uint256 value) external {
        require(spender != address(0), "USDT: approve to zero address");
        require(value == 0 || allowance[msg.sender][spender] == 0, "USDT: reset allowance to 0 first");

        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
    }

    /**
     * @notice Mainnet-USDT-faithful void-return transfer (returns zero bytes).
     */
    function transfer(address to, uint256 value) external {
        require(to != address(0), "USDT: transfer to zero address");
        uint256 fromBal = balanceOf[msg.sender];
        require(fromBal >= value, "USDT: insufficient balance");

        unchecked {
            balanceOf[msg.sender] = fromBal - value;
        }
        balanceOf[to] += value;
        emit Transfer(msg.sender, to, value);
    }

    /**
     * @notice Mainnet-USDT-faithful void-return transferFrom (returns zero bytes).
     */
    function transferFrom(address from, address to, uint256 value) external {
        require(from != address(0), "USDT: transfer from zero address");
        require(to != address(0), "USDT: transfer to zero address");

        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= value, "USDT: insufficient allowance");
        uint256 fromBal = balanceOf[from];
        require(fromBal >= value, "USDT: insufficient balance");

        if (allowed != type(uint256).max) {
            unchecked {
                allowance[from][msg.sender] = allowed - value;
            }
        }
        unchecked {
            balanceOf[from] = fromBal - value;
        }
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }
}
