// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @notice Ramses V3 SwapRouter: pools are keyed by tick spacing, and the params carry a deadline.
interface IRamsesSwapRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        int24 tickSpacing;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

/// @notice Speaks Uniswap SwapRouter02's exactInputSingle so NorceVault works unchanged on a chain
///         whose liquidity sits in Ramses V3 (Elysium). The vault's `feeTier` for a token is read
///         here as the Ramses pool's tick spacing.
///
///         Stateless and ownerless: it only moves tokens the caller approved, sends the output
///         straight to the caller's recipient, and returns anything not spent to the caller.
contract RamsesSwapAdapter {
    using SafeERC20 for IERC20;

    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    IRamsesSwapRouter public immutable ramses;

    error ZeroAddress();

    constructor(address ramsesRouter) {
        if (ramsesRouter == address(0)) revert ZeroAddress();
        ramses = IRamsesSwapRouter(ramsesRouter);
    }

    function exactInputSingle(ExactInputSingleParams calldata p) external payable returns (uint256 amountOut) {
        IERC20 tokenIn = IERC20(p.tokenIn);
        uint256 before = tokenIn.balanceOf(address(this));
        tokenIn.safeTransferFrom(msg.sender, address(this), p.amountIn);
        tokenIn.forceApprove(address(ramses), p.amountIn);
        amountOut = ramses.exactInputSingle(
            IRamsesSwapRouter.ExactInputSingleParams({
                tokenIn: p.tokenIn,
                tokenOut: p.tokenOut,
                tickSpacing: int24(p.fee),
                recipient: p.recipient,
                deadline: block.timestamp,
                amountIn: p.amountIn,
                amountOutMinimum: p.amountOutMinimum,
                sqrtPriceLimitX96: p.sqrtPriceLimitX96
            })
        );
        tokenIn.forceApprove(address(ramses), 0);
        uint256 left = tokenIn.balanceOf(address(this)) - before;
        if (left > 0) tokenIn.safeTransfer(msg.sender, left);
    }
}
