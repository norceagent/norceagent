// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {TickMath} from "./TickMath.sol";

/// @notice The parts of a Ramses V3 pool (Uniswap V3 with a position index) the LP vault uses.
interface IRamsesV3Pool {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function tickSpacing() external view returns (int24);
    function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory, uint160[] memory);
    function mint(address recipient, uint256 index, int24 tickLower, int24 tickUpper, uint128 amount, bytes calldata data)
        external
        returns (uint256 amount0, uint256 amount1);
    function burn(uint256 index, int24 tickLower, int24 tickUpper, uint128 amount) external returns (uint256 amount0, uint256 amount1);
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data)
        external
        returns (int256 amount0, int256 amount1);
    function collect(address recipient, uint256 index, int24 tickLower, int24 tickUpper, uint128 amount0Requested, uint128 amount1Requested)
        external
        returns (uint128 amount0, uint128 amount1);
}

interface IWrappedNative {
    function deposit() external payable;
    function withdraw(uint256 amount) external;
}

/// @title NorceLPVault
/// @notice One wallet's liquidity position in one Ramses V3 pool, kept in range by the Norce keeper.
///
/// The keeper (operator) can only call `rebalance`: it takes the whole position out and puts everything
/// the vault holds back in, in a new range. Tokens leave the vault only through the owner.
/// Every rebalance is checked on-chain:
///  - the pool's tick must be within `maxDeviationTicks` of its own 30-minute average (no rebalancing
///    into a price someone just pushed),
///  - the current tick must lie inside the new range, and the range width must be within [minWidth, maxWidth],
///  - the keeper may move the range at most once per `minInterval` (at least 15 minutes).
/// The owner can exit (take all liquidity back into the vault) and withdraw at any time, even while paused.
contract NorceLPVault {
    using SafeERC20 for IERC20;

    uint32 public constant TWAP_WINDOW = 30 minutes;
    uint32 public constant MIN_INTERVAL = 15 minutes;
    uint24 public constant MAX_DEVIATION_CAP_TICKS = 1000; // about 10%
    uint256 internal constant INDEX = 0;

    IRamsesV3Pool public immutable pool;
    address public immutable owner;
    address public immutable token0;
    address public immutable token1;
    address public immutable wrappedNative; // token0 or token1, or zero
    int24 public immutable tickSpacing;

    address public operator;
    bool public paused;
    uint24 public minWidth; // ticks
    uint24 public maxWidth; // ticks
    uint32 public minInterval; // seconds between keeper moves
    uint24 public maxDeviationTicks; // spot tick vs 30-minute average tick

    int24 public tickLower;
    int24 public tickUpper;
    uint128 public liquidity;
    uint64 public lastRebalance;
    /// @notice Pool fees collected for the owner since the vault was created.
    uint256 public feesEarned0;
    uint256 public feesEarned1;

    uint256 private _lock = 1;
    bool private _minting;
    bool private _swapping;
    uint160 internal constant MIN_SQRT_RATIO = 4295128739;
    uint160 internal constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;

    event Rebalanced(int24 tickLower, int24 tickUpper, uint128 liquidity, int24 tick, uint256 fees0, uint256 fees1, address by);
    event Exited(uint256 fees0, uint256 fees1);
    event Swapped(bool zeroForOne, uint256 amountIn, uint256 amountOut);
    event Deposited(uint256 amount0, uint256 amount1);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);
    event OperatorChanged(address indexed operator);
    event ParamsChanged(uint24 minWidth, uint24 maxWidth, uint32 minInterval, uint24 maxDeviationTicks);
    event PausedChanged(bool paused);

    error NotOwner();
    error NotAllowed();
    error NotPool();
    error IsPaused();
    error TooSoon();
    error BadRange();
    error BadParams();
    error PriceOffAverage(int24 tick, int24 averageTick);
    error NoNative();
    error Reentrant();
    error TransferFailed();
    error InsufficientOutput(uint256 received, uint256 minimum);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrant();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(
        IRamsesV3Pool pool_,
        address owner_,
        address operator_,
        address wrappedNative_,
        uint24 minWidth_,
        uint24 maxWidth_,
        uint32 minInterval_,
        uint24 maxDeviationTicks_
    ) {
        pool = pool_;
        owner = owner_;
        operator = operator_;
        token0 = pool_.token0();
        token1 = pool_.token1();
        if (wrappedNative_ != address(0) && wrappedNative_ != token0 && wrappedNative_ != token1) revert BadParams();
        wrappedNative = wrappedNative_;
        tickSpacing = pool_.tickSpacing();
        _setParams(minWidth_, maxWidth_, minInterval_, maxDeviationTicks_);
        emit OperatorChanged(operator_);
    }

    /// @notice Native coin sent here (HYPE) is wrapped and stays in the vault.
    receive() external payable {
        if (msg.sender == wrappedNative) return; // unwrapping for withdrawNative
        if (wrappedNative == address(0)) revert NoNative();
        IWrappedNative(wrappedNative).deposit{value: msg.value}();
    }

    // ------------------------------------------------------------------ keeper + owner

    /// @notice Move the whole position to [lower, upper). Callable by the operator (rate-limited) or the owner.
    function rebalance(int24 lower, int24 upper) external nonReentrant {
        bool isOwner = msg.sender == owner;
        if (!isOwner && msg.sender != operator) revert NotAllowed();
        if (paused && !isOwner) revert IsPaused();
        if (!isOwner && block.timestamp < uint256(lastRebalance) + minInterval) revert TooSoon();
        _rebalance(lower, upper);
    }

    // ------------------------------------------------------------------ owner

    /// @notice Add tokens (and native coin, wrapped) from the owner's wallet, optionally swap part of the vault's
    ///         balance in the pool so both sides fit the range, then put everything in [lower, upper).
    ///         Needs an allowance for amount0 / amount1. swapAmount = 0 skips the swap; the swap reverts if it pays
    ///         less than minOut. Pass lower == upper to deposit without opening a position.
    function depositAndRebalance(
        uint256 amount0,
        uint256 amount1,
        bool swapZeroForOne,
        uint256 swapAmount,
        uint256 minOut,
        int24 lower,
        int24 upper
    ) external payable onlyOwner nonReentrant {
        if (amount0 > 0) IERC20(token0).safeTransferFrom(msg.sender, address(this), amount0);
        if (amount1 > 0) IERC20(token1).safeTransferFrom(msg.sender, address(this), amount1);
        if (msg.value > 0) {
            if (wrappedNative == address(0)) revert NoNative();
            IWrappedNative(wrappedNative).deposit{value: msg.value}();
        }
        emit Deposited(amount0 + (wrappedNative == token0 ? msg.value : 0), amount1 + (wrappedNative == token1 ? msg.value : 0));
        if (swapAmount > 0) _swap(swapZeroForOne, swapAmount, minOut);
        if (lower != upper) _rebalance(lower, upper);
    }

    /// @notice Take all liquidity (and fees) back into the vault. No price checks: the owner can always get out.
    function exit() external onlyOwner nonReentrant {
        (uint256 f0, uint256 f1) = _removeAll();
        emit Exited(f0, f1);
    }

    /// @notice Withdraw idle tokens (call `exit` first to include the position). `type(uint256).max` = everything.
    function withdraw(address token, uint256 amount, address to) external onlyOwner nonReentrant {
        if (to == address(0)) revert BadParams();
        if (amount == type(uint256).max) amount = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransfer(to, amount);
        emit Withdrawn(token, to, amount);
    }

    /// @notice Withdraw wrapped native as the native coin.
    function withdrawNative(uint256 amount, address payable to) external onlyOwner nonReentrant {
        if (wrappedNative == address(0)) revert NoNative();
        if (to == address(0)) revert BadParams();
        if (amount == type(uint256).max) amount = IERC20(wrappedNative).balanceOf(address(this));
        IWrappedNative(wrappedNative).withdraw(amount);
        (bool ok, ) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit Withdrawn(address(0), to, amount);
    }

    function setOperator(address operator_) external onlyOwner {
        operator = operator_;
        emit OperatorChanged(operator_);
    }

    function setPaused(bool p) external onlyOwner {
        paused = p;
        emit PausedChanged(p);
    }

    function setParams(uint24 minWidth_, uint24 maxWidth_, uint32 minInterval_, uint24 maxDeviationTicks_) external onlyOwner {
        _setParams(minWidth_, maxWidth_, minInterval_, maxDeviationTicks_);
    }

    // ------------------------------------------------------------------ views

    /// @notice The pool's current tick and its 30-minute average.
    function ticks() public view returns (int24 tick, int24 averageTick) {
        (, tick) = _slot0();
        averageTick = _averageTick();
    }

    /// @notice Token amounts in the position now (excluding fees not yet collected).
    function positionAmounts() external view returns (uint256 amount0, uint256 amount1) {
        if (liquidity == 0) return (0, 0);
        (uint160 sqrtP, ) = _slot0();
        return _amountsForLiquidity(sqrtP, TickMath.getSqrtRatioAtTick(tickLower), TickMath.getSqrtRatioAtTick(tickUpper), liquidity);
    }

    /// @notice Tokens sitting in the vault outside the position.
    function idle() external view returns (uint256 amount0, uint256 amount1) {
        return (IERC20(token0).balanceOf(address(this)), IERC20(token1).balanceOf(address(this)));
    }

    // ------------------------------------------------------------------ pool callback

    function uniswapV3MintCallback(uint256 owed0, uint256 owed1, bytes calldata) external {
        if (msg.sender != address(pool) || !_minting) revert NotPool();
        if (owed0 > 0) IERC20(token0).safeTransfer(msg.sender, owed0);
        if (owed1 > 0) IERC20(token1).safeTransfer(msg.sender, owed1);
    }

    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        if (msg.sender != address(pool) || !_swapping) revert NotPool();
        if (amount0Delta > 0) IERC20(token0).safeTransfer(msg.sender, uint256(amount0Delta));
        if (amount1Delta > 0) IERC20(token1).safeTransfer(msg.sender, uint256(amount1Delta));
    }

    // ------------------------------------------------------------------ internal

    /// @dev Owner-only exact-input swap straight in the pinned pool, with a minimum output.
    function _swap(bool zeroForOne, uint256 amountIn, uint256 minOut) internal {
        address tout = zeroForOne ? token1 : token0;
        uint256 before = IERC20(tout).balanceOf(address(this));
        _swapping = true;
        pool.swap(address(this), zeroForOne, int256(amountIn), zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1, "");
        _swapping = false;
        uint256 got = IERC20(tout).balanceOf(address(this)) - before;
        if (got < minOut) revert InsufficientOutput(got, minOut);
        emit Swapped(zeroForOne, amountIn, got);
    }


    function _rebalance(int24 lower, int24 upper) internal {
        (uint160 sqrtP, int24 tick) = _slot0();
        int24 sp = tickSpacing;
        if (lower >= upper || lower % sp != 0 || upper % sp != 0) revert BadRange();
        uint256 width = uint256(int256(upper) - int256(lower));
        if (width < minWidth || width > maxWidth) revert BadRange();
        if (lower < TickMath.MIN_TICK || upper > TickMath.MAX_TICK || tick < lower || tick >= upper) revert BadRange();
        int24 avg = _averageTick();
        int256 dev = int256(tick) - int256(avg);
        if (dev < 0) dev = -dev;
        if (uint256(dev) > maxDeviationTicks) revert PriceOffAverage(tick, avg);

        lastRebalance = uint64(block.timestamp);
        (uint256 f0, uint256 f1) = _removeAll();

        uint256 b0 = IERC20(token0).balanceOf(address(this));
        uint256 b1 = IERC20(token1).balanceOf(address(this));
        // leave 1 wei of each as rounding headroom (the pool rounds amounts owed up)
        uint128 liq = _liquidityForAmounts(
            sqrtP, TickMath.getSqrtRatioAtTick(lower), TickMath.getSqrtRatioAtTick(upper), b0 > 0 ? b0 - 1 : 0, b1 > 0 ? b1 - 1 : 0
        );
        if (liq > 0) {
            _minting = true;
            pool.mint(address(this), INDEX, lower, upper, liq, "");
            _minting = false;
        }
        tickLower = lower;
        tickUpper = upper;
        liquidity = liq;
        emit Rebalanced(lower, upper, liq, tick, f0, f1, msg.sender);
    }

    /// @dev Burns the whole position and collects everything owed. Fees = collected minus principal.
    function _removeAll() internal returns (uint256 fees0, uint256 fees1) {
        uint128 liq = liquidity;
        if (liq == 0) return (0, 0);
        (uint256 p0, uint256 p1) = pool.burn(INDEX, tickLower, tickUpper, liq);
        (uint128 c0, uint128 c1) = pool.collect(address(this), INDEX, tickLower, tickUpper, type(uint128).max, type(uint128).max);
        liquidity = 0;
        fees0 = c0 > p0 ? c0 - p0 : 0;
        fees1 = c1 > p1 ? c1 - p1 : 0;
        feesEarned0 += fees0;
        feesEarned1 += fees1;
    }

    /// @dev Ramses slot0 packs more fields than Uniswap's (and a wider fee field), so read only the first two words.
    function _slot0() internal view returns (uint160 sqrtP, int24 tick) {
        (bool ok, bytes memory r) = address(pool).staticcall(abi.encodeWithSignature("slot0()"));
        if (!ok || r.length < 64) revert NotPool();
        uint256 w0;
        uint256 w1;
        assembly {
            w0 := mload(add(r, 32))
            w1 := mload(add(r, 64))
        }
        sqrtP = uint160(w0);
        tick = int24(int256(w1));
    }

    function _averageTick() internal view returns (int24 tick) {
        uint32[] memory ago = new uint32[](2);
        ago[0] = TWAP_WINDOW;
        (int56[] memory cum, ) = pool.observe(ago);
        int56 delta = cum[1] - cum[0];
        int56 w = int56(uint56(TWAP_WINDOW));
        tick = int24(delta / w);
        if (delta < 0 && (delta % w != 0)) tick--;
    }

    function _liquidityForAmounts(uint160 sqrtP, uint160 sqrtA, uint160 sqrtB, uint256 amount0, uint256 amount1)
        internal
        pure
        returns (uint128)
    {
        uint256 liq;
        if (sqrtP <= sqrtA) {
            liq = _liq0(sqrtA, sqrtB, amount0);
        } else if (sqrtP < sqrtB) {
            uint256 l0 = _liq0(sqrtP, sqrtB, amount0);
            uint256 l1 = _liq1(sqrtA, sqrtP, amount1);
            liq = l0 < l1 ? l0 : l1;
        } else {
            liq = _liq1(sqrtA, sqrtB, amount1);
        }
        return liq > type(uint128).max ? type(uint128).max : uint128(liq);
    }

    function _liq0(uint160 a, uint160 b, uint256 amount0) internal pure returns (uint256) {
        uint256 intermediate = Math.mulDiv(a, b, 1 << 96);
        return Math.mulDiv(amount0, intermediate, b - a);
    }

    function _liq1(uint160 a, uint160 b, uint256 amount1) internal pure returns (uint256) {
        return Math.mulDiv(amount1, 1 << 96, b - a);
    }

    function _amountsForLiquidity(uint160 sqrtP, uint160 sqrtA, uint160 sqrtB, uint128 liq)
        internal
        pure
        returns (uint256 amount0, uint256 amount1)
    {
        if (sqrtP <= sqrtA) {
            amount0 = _amt0(sqrtA, sqrtB, liq);
        } else if (sqrtP < sqrtB) {
            amount0 = _amt0(sqrtP, sqrtB, liq);
            amount1 = _amt1(sqrtA, sqrtP, liq);
        } else {
            amount1 = _amt1(sqrtA, sqrtB, liq);
        }
    }

    function _amt0(uint160 a, uint160 b, uint128 liq) internal pure returns (uint256) {
        return Math.mulDiv(uint256(liq) << 96, b - a, b) / a;
    }

    function _amt1(uint160 a, uint160 b, uint128 liq) internal pure returns (uint256) {
        return Math.mulDiv(liq, b - a, 1 << 96);
    }

    function _setParams(uint24 minWidth_, uint24 maxWidth_, uint32 minInterval_, uint24 maxDeviationTicks_) internal {
        if (
            minWidth_ == 0 || minWidth_ > maxWidth_ || maxDeviationTicks_ == 0 || maxDeviationTicks_ > MAX_DEVIATION_CAP_TICKS
                || minInterval_ < MIN_INTERVAL
        ) revert BadParams();
        minWidth = minWidth_;
        maxWidth = maxWidth_;
        minInterval = minInterval_;
        maxDeviationTicks = maxDeviationTicks_;
        emit ParamsChanged(minWidth_, maxWidth_, minInterval_, maxDeviationTicks_);
    }
}

/// @title NorceLPVaultFactory
/// @notice One LP vault per wallet for one pinned pool. New vaults get the current keeper; owners control their own.
contract NorceLPVaultFactory {
    IRamsesV3Pool public immutable pool;
    address public immutable wrappedNative;
    address public admin;
    address public pendingAdmin;
    address public defaultOperator;
    mapping(address owner => address) public vaultOf;
    address[] private _all;

    event VaultCreated(address indexed owner, address vault);
    event DefaultOperatorChanged(address operator);
    event AdminTransferStarted(address indexed pendingAdmin);
    event AdminTransferred(address indexed admin);

    error NotAdmin();
    error VaultExists(address vault);

    constructor(IRamsesV3Pool pool_, address wrappedNative_, address operator_) {
        pool = pool_;
        wrappedNative = wrappedNative_;
        admin = msg.sender;
        defaultOperator = operator_;
        emit DefaultOperatorChanged(operator_);
    }

    function createVault(uint24 minWidth, uint24 maxWidth, uint32 minInterval, uint24 maxDeviationTicks) external returns (address vault) {
        if (vaultOf[msg.sender] != address(0)) revert VaultExists(vaultOf[msg.sender]);
        vault = address(
            new NorceLPVault(pool, msg.sender, defaultOperator, wrappedNative, minWidth, maxWidth, minInterval, maxDeviationTicks)
        );
        vaultOf[msg.sender] = vault;
        _all.push(vault);
        emit VaultCreated(msg.sender, vault);
    }

    function vaultCount() external view returns (uint256) {
        return _all.length;
    }

    /// @notice Page through all vaults (used by the keeper).
    function vaults(uint256 start, uint256 count) external view returns (address[] memory out) {
        uint256 n = _all.length;
        if (start >= n) return out;
        if (count > n - start) count = n - start;
        out = new address[](count);
        for (uint256 i; i < count; ++i) out[i] = _all[start + i];
    }

    /// @notice Only affects vaults created afterwards; each owner controls their own vault's operator.
    function setDefaultOperator(address operator_) external {
        if (msg.sender != admin) revert NotAdmin();
        defaultOperator = operator_;
        emit DefaultOperatorChanged(operator_);
    }

    function transferAdmin(address next) external {
        if (msg.sender != admin) revert NotAdmin();
        pendingAdmin = next;
        emit AdminTransferStarted(next);
    }

    function acceptAdmin() external {
        if (msg.sender != pendingAdmin || pendingAdmin == address(0)) revert NotAdmin();
        admin = pendingAdmin;
        pendingAdmin = address(0);
        emit AdminTransferred(admin);
    }
}
