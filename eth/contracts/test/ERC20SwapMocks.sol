// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// TEST ONLY. Helpers for HTLCPoseidonERC20 unit & gas tests.

/// @notice Malicious ERC-20 that attempts to re-enter an HTLC during transferFrom / transfer,
///         capturing the exact revert payload from the re-entrant call.
contract ReentrantERC20 {
    uint256[8] private __gap; // isolate storage from prior MockERC20 slots when using hardhat_setCode
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    address public targetHtlc;
    bytes public reentryCalldata;
    bool public reenterOnTransferFrom;
    bool public reenterOnTransfer;
    bool public bubbleRevert;

    uint256 public attempts;
    uint256 public successes;
    bytes public lastRevertData;

    function mint(address to, uint256 v) external {
        balanceOf[to] += v;
    }

    function approve(address s, uint256 v) external returns (bool) {
        allowance[msg.sender][s] = v;
        return true;
    }

    function arm(
        address _htlc,
        bytes calldata _data,
        bool _onTransferFrom,
        bool _onTransfer,
        bool _bubble
    ) external {
        targetHtlc = _htlc;
        reentryCalldata = _data;
        reenterOnTransferFrom = _onTransferFrom;
        reenterOnTransfer = _onTransfer;
        bubbleRevert = _bubble;
        attempts = 0;
        successes = 0;
        delete lastRevertData;
    }

    function _doReenter() internal {
        attempts++;
        (bool ok, bytes memory ret) = targetHtlc.call(reentryCalldata);
        if (ok) {
            successes++;
        } else {
            lastRevertData = ret;
            if (bubbleRevert) {
                assembly {
                    revert(add(ret, 32), mload(ret))
                }
            }
        }
    }

    function transfer(address to, uint256 v) external returns (bool) {
        if (reenterOnTransfer) _doReenter();
        balanceOf[msg.sender] -= v;
        balanceOf[to] += v;
        return true;
    }

    function transferFrom(address from, address to, uint256 v) external returns (bool) {
        if (reenterOnTransferFrom) _doReenter();
        allowance[from][msg.sender] -= v;
        balanceOf[from] -= v;
        balanceOf[to] += v;
        return true;
    }
}

/// @notice ERC-20 that returns configurable invalid return values or shrinks balance.
contract WeirdReturnToken {
    uint256[8] private __gap; // isolate storage from prior MockERC20 slots when using hardhat_setCode
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    /// 0 = normal true, 1 = return false, 2 = return uint256(2), 3 = return 1 byte,
    /// 4 = shrink recipient balance (tests afterBal < beforeBal), 5 = return true without moving
    uint8 public mode;

    function mint(address to, uint256 v) external {
        balanceOf[to] += v;
    }

    function approve(address s, uint256 v) external returns (bool) {
        allowance[msg.sender][s] = v;
        return true;
    }

    function setMode(uint8 m) external {
        mode = m;
    }

    function transfer(address to, uint256 v) external {
        uint8 m = mode;
        if (m == 1) {
            assembly {
                mstore(0, 0)
                return(0, 32)
            }
        }
        if (m == 2) {
            assembly {
                mstore(0, 2)
                return(0, 32)
            }
        }
        if (m == 3) {
            assembly {
                mstore8(0, 1)
                return(0, 1)
            }
        }
        balanceOf[msg.sender] -= v;
        balanceOf[to] += v;
        assembly {
            mstore(0, 1)
            return(0, 32)
        }
    }

    function transferFrom(address from, address to, uint256 v) external {
        uint8 m = mode;
        if (m == 1) {
            assembly {
                mstore(0, 0)
                return(0, 32)
            }
        }
        if (m == 2) {
            assembly {
                mstore(0, 2)
                return(0, 32)
            }
        }
        if (m == 3) {
            assembly {
                mstore8(0, 1)
                return(0, 1)
            }
        }
        if (m == 4) {
            // Shrink recipient balance if possible (or keep 0 if 0 -> still != v)
            if (balanceOf[to] > 0) balanceOf[to] -= 1;
            assembly {
                mstore(0, 1)
                return(0, 32)
            }
        }
        if (m == 5) {
            // Lie: return true without moving anything
            assembly {
                mstore(0, 1)
                return(0, 32)
            }
        }
        allowance[from][msg.sender] -= v;
        balanceOf[from] -= v;
        balanceOf[to] += v;
        assembly {
            mstore(0, 1)
            return(0, 32)
        }
    }
}

/// @notice Realistic mainnet USDC/USDT-like implementation (pause + blacklist + fee-config reads
///         + Transfer event) designed to sit behind MinimalERC1967Proxy for worst-case gas tests.
contract ProxyMockUSDCImpl {
    uint256[8] private __gap; // isolate storage from prior MockERC20 slots when using hardhat_setCode
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    mapping(address => bool) public blacklisted;
    bool public paused;
    uint256 public basisPointsRate; // mirrors USDT's extra cold storage read on transfer
    uint256 public maximumFee;      // mirrors USDT's extra cold storage read on transfer

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    function mint(address to, uint256 v) external {
        balanceOf[to] += v;
        emit Transfer(address(0), to, v);
    }

    function setPaused(bool p) external {
        paused = p;
    }

    function setBlacklisted(address a, bool b) external {
        blacklisted[a] = b;
    }

    function approve(address s, uint256 v) external returns (bool) {
        allowance[msg.sender][s] = v;
        emit Approval(msg.sender, s, v);
        return true;
    }

    function transfer(address to, uint256 v) external returns (bool) {
        require(!paused, "paused");
        require(!blacklisted[msg.sender], "sender blacklisted");
        require(!blacklisted[to], "receiver blacklisted");
        require(to != address(0), "zero recipient");
        uint256 fee = (v * basisPointsRate) / 10000;
        if (fee > maximumFee) fee = maximumFee;
        balanceOf[msg.sender] -= v;
        balanceOf[to] += (v - fee);
        emit Transfer(msg.sender, to, v - fee);
        return true;
    }

    function transferFrom(address from, address to, uint256 v) external returns (bool) {
        require(!paused, "paused");
        require(!blacklisted[msg.sender], "caller blacklisted");
        require(!blacklisted[from], "from blacklisted");
        require(!blacklisted[to], "to blacklisted");
        require(to != address(0), "zero recipient");
        allowance[from][msg.sender] -= v;
        balanceOf[from] -= v;
        balanceOf[to] += v;
        emit Transfer(from, to, v);
        return true;
    }
}

/// @notice Minimal EIP-1967 proxy with zero constructor immutables (compatible with hardhat_setCode).
contract MinimalERC1967Proxy {
    // bytes32(uint256(keccak256('eip1967.proxy.implementation')) - 1)
    bytes32 private constant IMPL_SLOT =
        0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    function setImplementation(address impl) external {
        assembly {
            sstore(IMPL_SLOT, impl)
        }
    }

    fallback() external {
        assembly {
            let impl := sload(IMPL_SLOT)
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), impl, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            switch ok
            case 0 {
                revert(0, returndatasize())
            }
            default {
                return(0, returndatasize())
            }
        }
    }
}

/// @notice Non-allowlisted token probe that reverts with a distinct custom error if ever called.
contract NonAllowlistedProbe {
    error ShouldNeverBeCalled();

    fallback() external {
        revert ShouldNeverBeCalled();
    }
}
