// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";

/// @title V4PriceNudge
/// @notice Moves the price of an EMPTY Uniswap v4 pool to a target, so its first liquidity goes in at the market price.
/// With no liquidity a swap moves the price without exchanging any tokens; this contract refuses to run on a pool
/// that has liquidity and reverts if the swap would move any tokens. It holds nothing.
contract V4PriceNudge is IUnlockCallback {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    IPoolManager public immutable poolManager;

    error PoolHasLiquidity();
    error TokensMoved();
    error NotPoolManager();

    constructor(IPoolManager pm) {
        poolManager = pm;
    }

    function nudge(PoolKey calldata key, uint160 targetSqrtPriceX96) external {
        poolManager.unlock(abi.encode(key, targetSqrtPriceX96));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        (PoolKey memory key, uint160 target) = abi.decode(data, (PoolKey, uint160));
        PoolId id = key.toId();
        if (poolManager.getLiquidity(id) != 0) revert PoolHasLiquidity();
        (uint160 current, , , ) = poolManager.getSlot0(id);
        if (current == target) return "";
        BalanceDelta d = poolManager.swap(key, SwapParams({zeroForOne: target < current, amountSpecified: -1, sqrtPriceLimitX96: target}), "");
        if (d.amount0() != 0 || d.amount1() != 0) revert TokensMoved();
        return "";
    }
}
