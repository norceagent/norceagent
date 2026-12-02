// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";

/// @notice Uniswap V3 and Ramses V3 pools share swap, burn and the callbacks; mint and collect differ only by
///         Ramses' position index.
interface IV3Pool {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data)
        external
        returns (int256 amount0, int256 amount1);
}

interface IUniV3Pool {
    function mint(address recipient, int24 tickLower, int24 tickUpper, uint128 amount, bytes calldata data)
        external
        returns (uint256 amount0, uint256 amount1);
    function burn(int24 tickLower, int24 tickUpper, uint128 amount) external returns (uint256 amount0, uint256 amount1);
    function collect(address recipient, int24 tickLower, int24 tickUpper, uint128 amount0Requested, uint128 amount1Requested)
        external
        returns (uint128 amount0, uint128 amount1);
}

interface IRamsesPool {
    function mint(address recipient, uint256 index, int24 tickLower, int24 tickUpper, uint128 amount, bytes calldata data)
        external
        returns (uint256 amount0, uint256 amount1);
    function burn(uint256 index, int24 tickLower, int24 tickUpper, uint128 amount) external returns (uint256 amount0, uint256 amount1);
    function collect(address recipient, uint256 index, int24 tickLower, int24 tickUpper, uint128 amount0Requested, uint128 amount1Requested)
        external
        returns (uint128 amount0, uint128 amount1);
}

interface IUniV3Factory {
    function getPool(address a, address b, uint24 fee) external view returns (address);
}

interface IRamsesFactory {
    function getPool(address a, address b, int24 tickSpacing) external view returns (address);
}

interface IWHYPE {
    function deposit() external payable;
    function withdraw(uint256 amount) external;
}

/// @title ElysiumSwaps
/// @notice HYPE <-> token swaps and one-sided HYPE liquidity on Elysium, straight in the pools, with no router.
///
/// Every pool is looked up from the official factory (Uniswap V3, Ramses V3) or is a Uniswap v4 pool in the official
/// PoolManager, so a caller cannot route through a pool it deployed itself. A v4 pool's hook must pass `_hookAllowed`.
/// The HYPE side is always WHYPE held by this contract; v4 pools quoted in native HYPE are unwrapped and wrapped
/// around the swap. Amounts received are measured from balances, never taken from the pool's word.
abstract contract ElysiumSwaps is IUnlockCallback {
    using SafeERC20 for IERC20;

    // Official deployments on Elysium (chain 99901): github.com/Uniswap/contracts deployments/json/99901.json
    // and Ramses V3's factory (the pool factory of the HYPE pairs Norce already trades).
    address internal constant WHYPE = 0xbA876237B0F021A6c6D852d6c26E107997cC5E81;
    IPoolManager internal constant POOL_MANAGER = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    address internal constant UNI_V3_FACTORY = 0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f;
    address internal constant RAMSES_FACTORY = 0x29cd8852FF040CfE74fb20277A121eD1293AFb41;

    uint160 internal constant MIN_SQRT = 4295128739 + 1;
    uint160 internal constant MAX_SQRT = 1461446703485210103287273052203988822378723970342 - 1;

    enum Venue {
        UniV3,
        Ramses,
        UniV4
    }

    /// @notice A HYPE / token pool. `fee` is the Uniswap fee tier (V3, v4); `tickSpacing` is Ramses' pool key and
    ///         the v4 tick spacing; `hooks` and `native` are for v4 only (native: the pool holds native HYPE).
    struct Route {
        Venue venue;
        address token;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
        bool native;
    }

    error BadRoute();
    error HookNotAllowed(address hooks);
    error NotPool();
    error NotPoolManager();
    error InsufficientOutput(uint256 got, uint256 minOut);

    /// @dev Pool allowed to call back during the current V3 swap or mint (cleared after).
    address private _expectedPool;

    function _hookAllowed(address hooks) internal view virtual returns (bool);

    // ------------------------------------------------------------------ pools

    function _sorted(address a, address b) internal pure returns (address, address) {
        return a < b ? (a, b) : (b, a);
    }

    /// @notice The V3 pool behind a route, from the official factory. Reverts if there is none.
    function _v3Pool(Route memory r) internal view returns (address pool) {
        if (r.token == address(0) || r.token == WHYPE) revert BadRoute();
        (address a, address b) = _sorted(r.token, WHYPE);
        if (r.venue == Venue.UniV3) pool = IUniV3Factory(UNI_V3_FACTORY).getPool(a, b, r.fee);
        else if (r.venue == Venue.Ramses) pool = IRamsesFactory(RAMSES_FACTORY).getPool(a, b, r.tickSpacing);
        else revert BadRoute();
        if (pool == address(0)) revert BadRoute();
    }

    /// @notice The v4 pool key behind a route. The HYPE side is native (address 0) or WHYPE.
    function _v4Key(Route memory r) internal view returns (PoolKey memory key) {
        if (r.venue != Venue.UniV4 || r.token == address(0) || r.token == WHYPE) revert BadRoute();
        if (!_hookAllowed(r.hooks)) revert HookNotAllowed(r.hooks);
        address hype = r.native ? address(0) : WHYPE;
        (address c0, address c1) = _sorted(hype, r.token);
        key = PoolKey({
            currency0: Currency.wrap(c0),
            currency1: Currency.wrap(c1),
            fee: r.fee,
            tickSpacing: r.tickSpacing,
            hooks: IHooks(r.hooks)
        });
    }

    // ------------------------------------------------------------------ swaps

    /// @notice Exact-input swap between WHYPE (held here) and `r.token`. Returns what this contract received.
    function _swap(Route memory r, bool buy, uint256 amountIn, uint256 minOut) internal returns (uint256 got) {
        address tokenOut = buy ? r.token : WHYPE;
        uint256 before = IERC20(tokenOut).balanceOf(address(this));
        if (r.venue == Venue.UniV4) {
            POOL_MANAGER.unlock(abi.encode(uint8(0), abi.encode(r, buy, amountIn)));
        } else {
            address pool = _v3Pool(r);
            bool zeroForOne = (buy ? WHYPE : r.token) < tokenOut;
            _expectedPool = pool;
            IV3Pool(pool).swap(address(this), zeroForOne, int256(amountIn), zeroForOne ? MIN_SQRT : MAX_SQRT, "");
            _expectedPool = address(0);
        }
        got = IERC20(tokenOut).balanceOf(address(this)) - before;
        if (got < minOut) revert InsufficientOutput(got, minOut);
    }

    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        _payPool(amount0Delta > 0 ? uint256(amount0Delta) : 0, amount1Delta > 0 ? uint256(amount1Delta) : 0);
    }

    function uniswapV3MintCallback(uint256 owed0, uint256 owed1, bytes calldata) external {
        _payPool(owed0, owed1);
    }

    function _payPool(uint256 owed0, uint256 owed1) private {
        address pool = msg.sender;
        if (pool == address(0) || pool != _expectedPool) revert NotPool();
        if (owed0 > 0) IERC20(IV3Pool(pool).token0()).safeTransfer(pool, owed0);
        if (owed1 > 0) IERC20(IV3Pool(pool).token1()).safeTransfer(pool, owed1);
    }

    // ------------------------------------------------------------------ one-sided HYPE liquidity

    /// @notice Adds `liquidity` in [lower, upper) with HYPE only: the range must sit entirely on HYPE's side of the
    ///         price, which is checked by requiring that no token left this contract. Returns the HYPE spent.
    function _addLiquidity(Route memory r, uint256 index, int24 lower, int24 upper, uint128 liquidity) internal returns (uint256 spent) {
        uint256 hypeBefore = IERC20(WHYPE).balanceOf(address(this));
        uint256 tokenBefore = IERC20(r.token).balanceOf(address(this));
        if (r.venue == Venue.UniV4) {
            POOL_MANAGER.unlock(abi.encode(uint8(1), abi.encode(r, index, lower, upper, int256(uint256(liquidity)))));
        } else {
            address pool = _v3Pool(r);
            _expectedPool = pool;
            if (r.venue == Venue.UniV3) IUniV3Pool(pool).mint(address(this), lower, upper, liquidity, "");
            else IRamsesPool(pool).mint(address(this), index, lower, upper, liquidity, "");
            _expectedPool = address(0);
        }
        if (IERC20(r.token).balanceOf(address(this)) < tokenBefore) revert BadRoute();
        spent = hypeBefore - IERC20(WHYPE).balanceOf(address(this));
    }

    /// @notice Removes `liquidity` (0 = only collect fees) and collects everything owed back to this contract.
    function _removeLiquidity(Route memory r, uint256 index, int24 lower, int24 upper, uint128 liquidity) internal {
        if (r.venue == Venue.UniV4) {
            POOL_MANAGER.unlock(abi.encode(uint8(1), abi.encode(r, index, lower, upper, -int256(uint256(liquidity)))));
            return;
        }
        address pool = _v3Pool(r);
        if (r.venue == Venue.UniV3) {
            IUniV3Pool(pool).burn(lower, upper, liquidity);
            IUniV3Pool(pool).collect(address(this), lower, upper, type(uint128).max, type(uint128).max);
        } else {
            IRamsesPool(pool).burn(index, lower, upper, liquidity);
            IRamsesPool(pool).collect(address(this), index, lower, upper, type(uint128).max, type(uint128).max);
        }
    }

    // ------------------------------------------------------------------ v4

    function unlockCallback(bytes calldata raw) external returns (bytes memory) {
        if (msg.sender != address(POOL_MANAGER)) revert NotPoolManager();
        (uint8 action, bytes memory data) = abi.decode(raw, (uint8, bytes));
        if (action == 0) {
            (Route memory r, bool buy, uint256 amountIn) = abi.decode(data, (Route, bool, uint256));
            PoolKey memory key = _v4Key(r);
            Currency hype = r.native ? Currency.wrap(address(0)) : Currency.wrap(WHYPE);
            Currency cin = buy ? hype : Currency.wrap(r.token);
            bool zeroForOne = Currency.unwrap(cin) == Currency.unwrap(key.currency0);
            BalanceDelta d = POOL_MANAGER.swap(
                key,
                SwapParams({zeroForOne: zeroForOne, amountSpecified: -int256(amountIn), sqrtPriceLimitX96: zeroForOne ? MIN_SQRT : MAX_SQRT}),
                ""
            );
            _settleOrTake(key.currency0, d.amount0());
            _settleOrTake(key.currency1, d.amount1());
        } else {
            (Route memory r, uint256 index, int24 lower, int24 upper, int256 liq) = abi.decode(data, (Route, uint256, int24, int24, int256));
            PoolKey memory key = _v4Key(r);
            (BalanceDelta d, ) = POOL_MANAGER.modifyLiquidity(
                key, ModifyLiquidityParams({tickLower: lower, tickUpper: upper, liquidityDelta: liq, salt: bytes32(index)}), ""
            );
            _settleOrTake(key.currency0, d.amount0());
            _settleOrTake(key.currency1, d.amount1());
        }
        return "";
    }

    /// @dev Pays what this contract owes the PoolManager, takes what it is owed. Native HYPE is paid from WHYPE and
    ///      received native HYPE is wrapped, so the vault only ever holds WHYPE.
    function _settleOrTake(Currency c, int128 amount) private {
        address token = Currency.unwrap(c);
        if (amount < 0) {
            uint256 owe = uint256(uint128(-amount));
            if (token == address(0)) {
                IWHYPE(WHYPE).withdraw(owe);
                POOL_MANAGER.settle{value: owe}();
            } else {
                POOL_MANAGER.sync(c);
                IERC20(token).safeTransfer(address(POOL_MANAGER), owe);
                POOL_MANAGER.settle();
            }
        } else if (amount > 0) {
            uint256 owed = uint256(uint128(amount));
            POOL_MANAGER.take(c, address(this), owed);
            if (token == address(0)) IWHYPE(WHYPE).deposit{value: owed}();
        }
    }
}
