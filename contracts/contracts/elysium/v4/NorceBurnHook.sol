// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {SafeCast} from "@uniswap/v4-core/src/libraries/SafeCast.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {Currency, CurrencyLibrary} from "@uniswap/v4-core/src/types/Currency.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";

/// @title NorceBurnHook
/// @notice Uniswap v4 hook for one pool: native HYPE / NORCE on Elysium.
///
/// Every swap pays a burn fee of `burnBps` on its unspecified side, on top of the pool's LP fee:
///  - when that side is NORCE (most buys), the fee goes straight to the burn address in the same swap;
///  - when that side is HYPE (most sells), the fee waits in this contract until the keeper calls
///    `buyAndBurn`, which swaps it for NORCE in this pool (fee-free) and sends the NORCE to the burn address.
///
/// The HYPE held here can only be spent on buy-and-burn: nobody, the owner included, can withdraw it.
/// `burnBps` is fixed at deployment. The owner can add and remove the protocol's own liquidity
/// (seeded from the creator fee) until it calls `lockLiquidity`, after which that liquidity can never leave.
contract NorceBurnHook is IHooks, IUnlockCallback {
    using SafeCast for uint256;
    using SafeCast for int128;
    using SafeCast for int256;
    using CurrencyLibrary for Currency;

    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 public constant MAX_BURN_BPS = 200; // 2%
    bytes32 public constant POL_SALT = keccak256("norce.pol");

    IPoolManager public immutable poolManager;
    Currency public immutable norce;
    uint24 public immutable lpFee;
    uint256 public immutable burnBps;

    address public owner;
    address public keeper;
    bool public liquidityLocked;
    bool public poolSet;
    PoolKey internal _key;

    uint256 public totalBurnedDirect; // NORCE sent to DEAD inside swaps
    uint256 public totalBurnedBought; // NORCE bought with collected HYPE and sent to DEAD
    uint256 public totalHypeSpent;
    /// HYPE collected from sells and waiting for buyAndBurn. Only this much stays in the contract between calls.
    uint256 public pendingHype;

    enum Action { BuyBurn, Liquidity, Swap }

    event Burned(uint256 hypeSpent, uint256 norceBurned, bool bought);
    event PolChanged(int256 liquidityDelta, int24 tickLower, int24 tickUpper);
    event LiquidityLocked();
    event KeeperChanged(address keeper);
    event OwnerChanged(address owner);

    error NotPoolManager();
    error NotOwner();
    error NotKeeper();
    error WrongPool();
    error PoolAlreadySet();
    error Locked();
    error Slippage(uint256 out, uint256 minOut);
    error NothingToBurn();
    error HookNotImplemented();
    error BadParams();

    modifier onlyPoolManager() {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        _;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(IPoolManager pm, address norce_, uint24 lpFee_, uint256 burnBps_, address owner_, address keeper_) {
        if (burnBps_ == 0 || burnBps_ > MAX_BURN_BPS || norce_ == address(0) || owner_ == address(0)) revert BadParams();
        poolManager = pm;
        norce = Currency.wrap(norce_);
        lpFee = lpFee_;
        burnBps = burnBps_;
        owner = owner_;
        keeper = keeper_;
        Hooks.validateHookPermissions(IHooks(address(this)), getHookPermissions());
    }

    function getHookPermissions() public pure returns (Hooks.Permissions memory p) {
        p.beforeInitialize = true;
        p.afterSwap = true;
        p.afterSwapReturnDelta = true;
    }

    function poolKey() external view returns (PoolKey memory) {
        return _key;
    }

    // ------------------------------------------------------------------ hooks

    /// Only one pool: native HYPE / NORCE with this contract's LP fee.
    function beforeInitialize(address, PoolKey calldata key, uint160) external onlyPoolManager returns (bytes4) {
        if (poolSet) revert PoolAlreadySet();
        if (!key.currency0.isAddressZero() || Currency.unwrap(key.currency1) != Currency.unwrap(norce) || key.fee != lpFee || address(key.hooks) != address(this)) {
            revert WrongPool();
        }
        _key = key;
        poolSet = true;
        return IHooks.beforeInitialize.selector;
    }

    function afterSwap(address sender, PoolKey calldata key, SwapParams calldata params, BalanceDelta delta, bytes calldata)
        external
        onlyPoolManager
        returns (bytes4, int128)
    {
        // The PoolManager never calls a hook for swaps the hook itself makes (swap() and buyAndBurn below),
        // so this runs only for swaps from routers; swap() takes the same burn fee itself.
        sender;
        bool specifiedIs0 = (params.amountSpecified < 0) == params.zeroForOne;
        (Currency feeCurrency, int128 amount) = specifiedIs0 ? (key.currency1, delta.amount1()) : (key.currency0, delta.amount0());
        if (amount < 0) amount = -amount;
        uint256 fee = uint256(uint128(amount)) * burnBps / 10_000;
        if (fee == 0) return (IHooks.afterSwap.selector, 0);

        _takeBurnFee(feeCurrency, fee);
        return (IHooks.afterSwap.selector, fee.toInt128());
    }

    /// NORCE goes straight to the burn address; HYPE stays here for buyAndBurn.
    function _takeBurnFee(Currency c, uint256 fee) internal {
        if (Currency.unwrap(c) == Currency.unwrap(norce)) {
            poolManager.take(c, DEAD, fee);
            totalBurnedDirect += fee;
            emit Burned(0, fee, false);
        } else {
            poolManager.take(c, address(this), fee);
            pendingHype += fee;
        }
    }

    // ------------------------------------------------------------------ keeper

    /// Swaps up to `hypeIn` of the collected HYPE (0 = all) for NORCE in this pool and burns it.
    /// `minNorceOut` guards against a pushed price; the keeper reads it from an independent price.
    function buyAndBurn(uint256 hypeIn, uint256 minNorceOut) external returns (uint256 burned) {
        if (msg.sender != keeper && msg.sender != owner) revert NotKeeper();
        uint256 bal = pendingHype;
        if (hypeIn == 0 || hypeIn > bal) hypeIn = bal;
        if (hypeIn == 0) revert NothingToBurn();
        pendingHype = bal - hypeIn;
        burned = abi.decode(poolManager.unlock(abi.encode(Action.BuyBurn, abi.encode(hypeIn))), (uint256));
        if (burned < minNorceOut) revert Slippage(burned, minNorceOut);
        totalBurnedBought += burned;
        totalHypeSpent += hypeIn;
        emit Burned(hypeIn, burned, true);
    }

    // ------------------------------------------------------------------ swaps

    /// Exact-input swap in this pool, burn fee included. HYPE in: send it as value. NORCE in: approve this contract.
    /// Pays out to `to`; reverts below `minOut`. Unused HYPE is returned.
    function swap(bool hypeForNorce, uint256 amountIn, uint256 minOut, address to) external payable returns (uint256 out) {
        if (!poolSet || amountIn == 0 || to == address(0)) revert BadParams();
        if (hypeForNorce ? msg.value != amountIn : msg.value != 0) revert BadParams();
        out = abi.decode(poolManager.unlock(abi.encode(Action.Swap, abi.encode(hypeForNorce, amountIn, to, msg.sender))), (uint256));
        if (out < minOut) revert Slippage(out, minOut);
        _refund(msg.sender);
    }

    // ------------------------------------------------------------------ protocol liquidity

    /// Adds (positive) or removes (negative) the protocol's own liquidity in [tickLower, tickUpper].
    /// HYPE is sent with the call; NORCE is pulled from the owner (approve this contract first).
    /// Leftover HYPE and removed tokens go back to the owner.
    function modifyProtocolLiquidity(int24 tickLower, int24 tickUpper, int256 liquidityDelta) external payable onlyOwner {
        if (!poolSet || liquidityDelta == 0) revert BadParams();
        if (liquidityDelta < 0 && liquidityLocked) revert Locked();
        poolManager.unlock(abi.encode(Action.Liquidity, abi.encode(tickLower, tickUpper, liquidityDelta, msg.sender)));
        _refund(msg.sender);
        emit PolChanged(liquidityDelta, tickLower, tickUpper);
    }

    /// One-way: after this, the protocol's liquidity can never be removed.
    function lockLiquidity() external onlyOwner {
        liquidityLocked = true;
        emit LiquidityLocked();
    }

    function setKeeper(address k) external onlyOwner {
        keeper = k;
        emit KeeperChanged(k);
    }

    function setOwner(address o) external onlyOwner {
        if (o == address(0)) revert BadParams();
        owner = o;
        emit OwnerChanged(o);
    }

    // ------------------------------------------------------------------ unlock

    function unlockCallback(bytes calldata raw) external onlyPoolManager returns (bytes memory) {
        (Action action, bytes memory data) = abi.decode(raw, (Action, bytes));
        if (action == Action.BuyBurn) {
            uint256 hypeIn = abi.decode(data, (uint256));
            BalanceDelta d = poolManager.swap(
                _key,
                SwapParams({zeroForOne: true, amountSpecified: -hypeIn.toInt256(), sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1}),
                ""
            );
            uint256 paid = uint256(uint128(-d.amount0()));
            uint256 out = uint256(uint128(d.amount1()));
            poolManager.settle{value: paid}();
            poolManager.take(norce, DEAD, out);
            return abi.encode(out);
        }
        if (action == Action.Swap) {
            (bool hypeForNorce, uint256 amountIn, address to, address payer) = abi.decode(data, (bool, uint256, address, address));
            BalanceDelta d = poolManager.swap(
                _key,
                SwapParams({
                    zeroForOne: hypeForNorce,
                    amountSpecified: -amountIn.toInt256(),
                    sqrtPriceLimitX96: hypeForNorce ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
                }),
                ""
            );
            (int128 inAmt, int128 outAmt) = hypeForNorce ? (d.amount0(), d.amount1()) : (d.amount1(), d.amount0());
            _settleOrTake(hypeForNorce ? _key.currency0 : norce, inAmt, payer);
            // Same burn fee as afterSwap: a share of the output.
            Currency outC = hypeForNorce ? norce : _key.currency0;
            uint256 gross = uint256(uint128(outAmt));
            uint256 fee = gross * burnBps / 10_000;
            if (fee > 0) _takeBurnFee(outC, fee);
            uint256 out = gross - fee;
            poolManager.take(outC, to, out);
            return abi.encode(out);
        }

        (int24 lower, int24 upper, int256 liq, address to) = abi.decode(data, (int24, int24, int256, address));
        (BalanceDelta d, ) = poolManager.modifyLiquidity(
            _key, ModifyLiquidityParams({tickLower: lower, tickUpper: upper, liquidityDelta: liq, salt: POL_SALT}), ""
        );
        // d already includes the fees the position earned
        _settleOrTake(_key.currency0, d.amount0(), to);
        _settleOrTake(norce, d.amount1(), to);
        return "";
    }

    function _settleOrTake(Currency c, int128 amount, address to) internal {
        if (amount < 0) {
            uint256 owe = uint256(uint128(-amount));
            if (c.isAddressZero()) {
                poolManager.settle{value: owe}();
            } else {
                poolManager.sync(c);
                // pull NORCE from the owner straight into the pool manager
                (bool ok, bytes memory ret) = Currency.unwrap(c).call(abi.encodeWithSignature("transferFrom(address,address,uint256)", to, address(poolManager), owe));
                require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "NORCE transfer failed");
                poolManager.settle();
            }
        } else if (amount > 0) {
            poolManager.take(c, to, uint256(uint128(amount)));
        }
    }

    /// Sends back this call's unused HYPE: everything above pendingHype. Collected burn HYPE is never sent out.
    function _refund(address to) internal {
        uint256 extra = address(this).balance - pendingHype;
        if (extra > 0) {
            (bool ok, ) = to.call{value: extra}("");
            require(ok, "refund failed");
        }
    }

    receive() external payable {}

    // ------------------------------------------------------------------ unused hooks

    function afterInitialize(address, PoolKey calldata, uint160, int24) external pure returns (bytes4) { revert HookNotImplemented(); }
    function beforeAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata) external pure returns (bytes4) { revert HookNotImplemented(); }
    function afterAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, BalanceDelta, BalanceDelta, bytes calldata) external pure returns (bytes4, BalanceDelta) { revert HookNotImplemented(); }
    function beforeRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata) external pure returns (bytes4) { revert HookNotImplemented(); }
    function afterRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, BalanceDelta, BalanceDelta, bytes calldata) external pure returns (bytes4, BalanceDelta) { revert HookNotImplemented(); }
    function beforeSwap(address, PoolKey calldata, SwapParams calldata, bytes calldata) external pure returns (bytes4, BeforeSwapDelta, uint24) { revert HookNotImplemented(); }
    function beforeDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure returns (bytes4) { revert HookNotImplemented(); }
    function afterDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure returns (bytes4) { revert HookNotImplemented(); }
}
