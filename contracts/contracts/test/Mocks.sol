// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ISwapRouter02} from "../NorceVault.sol";

contract MockToken is ERC20 {
    uint8 internal immutable _dec;

    constructor(string memory name_, uint8 decimals_) ERC20(name_, name_) {
        _dec = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _dec;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

contract MockFeed {
    uint8 public decimals = 8;
    int256 public answer;
    uint256 public updatedAt;

    constructor(int256 answer_) {
        set(answer_);
    }

    function set(int256 answer_) public {
        answer = answer_;
        updatedAt = block.timestamp;
    }

    function setUpdatedAt(uint256 t) external {
        updatedAt = t;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, answer, updatedAt, updatedAt, 1);
    }
}

/// @dev Pays out at `outPerIn` (18-decimal fixed point, in raw token units), minting tokenOut.
contract MockRouter is ISwapRouter02 {
    mapping(address => mapping(address => uint256)) public rate;
    uint24 public lastFee;
    address public lastRecipient;

    function setRate(address tokenIn, address tokenOut, uint256 outPerIn1e18) external {
        rate[tokenIn][tokenOut] = outPerIn1e18;
    }

    function exactInputSingle(ExactInputSingleParams calldata p) external payable returns (uint256 out) {
        IERC20(p.tokenIn).transferFrom(msg.sender, address(this), p.amountIn);
        out = (p.amountIn * rate[p.tokenIn][p.tokenOut]) / 1e18;
        require(out >= p.amountOutMinimum, "Too little received");
        lastFee = p.fee;
        lastRecipient = p.recipient;
        MockToken(p.tokenOut).mint(p.recipient, out);
    }
}

contract MockYieldVault is ERC4626 {
    constructor(IERC20 asset_) ERC4626(asset_) ERC20("Mock yield", "mY") {}
}

/// @dev Used to check that a treasury proposal can call out.
contract CallTarget {
    uint256 public value;

    function set(uint256 v) external {
        value = v;
    }
}
