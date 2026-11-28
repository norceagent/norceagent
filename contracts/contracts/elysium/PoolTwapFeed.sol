// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {TickMath} from "./TickMath.sol";

/// @notice The observe() part of a Uniswap V3 style pool (Uniswap, Ramses V3 and other forks).
interface IV3PoolObserve {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function observe(uint32[] calldata secondsAgos)
        external
        view
        returns (int56[] memory tickCumulatives, uint160[] memory secondsPerLiquidityCumulativeX128s);
}

/// @notice Chainlink-style price feed (AggregatorV3 shape, 8 decimals) built from a pool's
///         time-weighted average tick. Used where a chain has no Chainlink feeds yet (Elysium),
///         so NorceVault keeps its oracle-based minimum-out check unchanged.
///
///         price(base) in USD = TWAP(base in quote) * price(quote in USD),
///         where price(quote) comes from `quoteFeed`, or is exactly 1 USD when quoteFeed is zero.
///
///         A time-weighted average over `window` seconds cannot be moved by one trade or one block;
///         moving it needs capital held against arbitrage for the whole window.
contract PoolTwapFeed {
    IV3PoolObserve public immutable pool;
    address public immutable base;
    address public immutable quote;
    uint32 public immutable window;
    PoolTwapFeed public immutable quoteFeed;
    bool private immutable baseIsToken0;
    uint8 private immutable baseDecimals;
    uint8 private immutable quoteDecimals;
    string public description;

    uint8 public constant decimals = 8;

    error BadPool();
    error BadWindow();

    constructor(address pool_, address base_, uint32 window_, address quoteFeed_, string memory description_) {
        if (window_ < 300) revert BadWindow(); // at least 5 minutes
        address t0 = IV3PoolObserve(pool_).token0();
        address t1 = IV3PoolObserve(pool_).token1();
        if (base_ != t0 && base_ != t1) revert BadPool();
        pool = IV3PoolObserve(pool_);
        base = base_;
        quote = base_ == t0 ? t1 : t0;
        baseIsToken0 = base_ == t0;
        window = window_;
        quoteFeed = PoolTwapFeed(quoteFeed_);
        baseDecimals = IERC20Metadata(base_).decimals();
        quoteDecimals = IERC20Metadata(quote).decimals();
        description = description_;
        // Fails here if the pool cannot answer for the whole window yet.
        latestRoundData();
    }

    /// @notice Average tick over the window, rounded toward negative infinity (as Uniswap's OracleLibrary).
    function averageTick() public view returns (int24 tick) {
        uint32[] memory ago = new uint32[](2);
        ago[0] = window;
        ago[1] = 0;
        (int56[] memory cum, ) = pool.observe(ago);
        int56 delta = cum[1] - cum[0];
        int56 w = int56(uint56(window));
        tick = int24(delta / w);
        if (delta < 0 && (delta % w != 0)) tick--;
    }

    /// @notice Price of one whole base token in USD, 8 decimals.
    function latestAnswer() public view returns (int256) {
        uint256 oneBase = 10 ** baseDecimals;
        uint256 quoteAmount = _quoteAtTick(averageTick(), oneBase); // in quote's smallest units
        uint256 inQuote8 = Math.mulDiv(quoteAmount, 1e8, 10 ** quoteDecimals);
        if (address(quoteFeed) == address(0)) return int256(inQuote8);
        (, int256 q, , , ) = quoteFeed.latestRoundData();
        return int256(Math.mulDiv(inQuote8, uint256(q), 1e8));
    }

    /// @notice Same shape as Chainlink's AggregatorV3. The average is computed now, so it is never stale.
    function latestRoundData() public view returns (uint80, int256, uint256, uint256, uint80) {
        int256 answer = latestAnswer();
        return (1, answer, block.timestamp, block.timestamp, 1);
    }

    /// @dev Uniswap OracleLibrary.getQuoteAtTick: how much quote `baseAmount` of base is worth at `tick`.
    function _quoteAtTick(int24 tick, uint256 baseAmount) internal view returns (uint256) {
        uint160 sqrtRatioX96 = TickMath.getSqrtRatioAtTick(tick);
        // The pool's tick prices token0 in token1.
        if (sqrtRatioX96 <= type(uint128).max) {
            uint256 ratioX192 = uint256(sqrtRatioX96) * sqrtRatioX96;
            return baseIsToken0 ? Math.mulDiv(ratioX192, baseAmount, 1 << 192) : Math.mulDiv(1 << 192, baseAmount, ratioX192);
        }
        uint256 ratioX128 = Math.mulDiv(sqrtRatioX96, sqrtRatioX96, 1 << 64);
        return baseIsToken0 ? Math.mulDiv(ratioX128, baseAmount, 1 << 128) : Math.mulDiv(1 << 128, baseAmount, ratioX128);
    }
}

/// @notice A fixed 1 USD feed (8 decimals) for the vault's own stablecoin where no feed exists.
contract FixedUsdFeed {
    uint8 public constant decimals = 8;
    string public description;

    constructor(string memory description_) {
        description = description_;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, 1e8, block.timestamp, block.timestamp, 1);
    }
}
