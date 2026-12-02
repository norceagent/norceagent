// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ElysiumSwaps, IWHYPE} from "./ElysiumSwaps.sol";

/// @title NorceTrenchVault
/// @notice One wallet's trench agent on Elysium: the Norce keeper (operator) buys and sells trending tokens for HYPE
///         and opens one-sided HYPE liquidity positions, inside limits the owner sets. Funds leave only to the owner.
///
/// What the operator can do, and nothing else:
///  - `buy`: spend WHYPE on a token, at most `maxTradeHype` per buy and `maxDailyHype` per rolling day (buys and
///    liquidity together), in an official pool (Uniswap V3 / Ramses V3 from their factories, or Uniswap v4 with no
///    hook or an owner-allowed hook);
///  - `sell`: swap a token back to WHYPE in such a pool (never limited, so exits always work);
///  - `openLp` / `closeLp` / `claimLp`: one-sided HYPE liquidity (the range must be on HYPE's side of the price, so no
///    token is ever spent), at most `maxTradeHype` per position, counted in the daily limit; closing and claiming
///    bring everything back into the vault.
/// Every swap checks a minimum output measured from balances. Swaps only go HYPE <-> token, so the operator can never
/// turn one token into another, and it can never send anything out of the vault.
///
/// The owner can pause, change the limits, the operator and the allowed hooks, close positions, and withdraw any
/// token or HYPE at any time, paused or not.
contract NorceTrenchVault is ElysiumSwaps {
    using SafeERC20 for IERC20;

    uint256 public constant DAY = 1 days;
    uint256 public constant MAX_POSITIONS = 20;

    address public immutable owner;
    address public operator;
    bool public paused;

    /// @notice Most WHYPE one buy or one liquidity position may use.
    uint256 public maxTradeHype;
    /// @notice Most WHYPE buys and new positions may use together in a rolling day.
    uint256 public maxDailyHype;
    uint256 public dayStart;
    uint256 public spentToday;

    mapping(address => bool) public hookAllowed;

    struct Position {
        Route route;
        int24 lower;
        int24 upper;
        uint128 liquidity;
        bool open;
    }

    /// @notice Liquidity positions by id (ids start at 1). The id is also the Ramses index and the v4 salt.
    mapping(uint256 => Position) public positions;
    uint256 public positionCount;
    uint256 public openPositions;

    uint256 private _lock = 1;

    event Bought(address indexed token, uint8 venue, uint256 hypeIn, uint256 tokensOut, bytes32 reason);
    event Sold(address indexed token, uint8 venue, uint256 tokensIn, uint256 hypeOut, bytes32 reason);
    event LpOpened(uint256 indexed id, address indexed token, uint8 venue, int24 lower, int24 upper, uint128 liquidity, uint256 hypeIn, bytes32 reason);
    event LpClosed(uint256 indexed id, address indexed token, bytes32 reason);
    event LpClaimed(uint256 indexed id, address indexed token);
    event Deposited(address indexed from, uint256 amount);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);
    event LimitsChanged(uint256 maxTradeHype, uint256 maxDailyHype);
    event OperatorChanged(address indexed operator);
    event PausedChanged(bool paused);
    event HookAllowed(address indexed hooks, bool allowed);

    error NotOwner();
    error NotOperator();
    error IsPaused();
    error Reentrant();
    error OverTradeLimit(uint256 amount, uint256 limit);
    error OverDailyLimit(uint256 amount, uint256 left);
    error BadPosition();
    error TooManyPositions();
    error ZeroAddress();
    error TransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyOperator() {
        if (msg.sender != operator) revert NotOperator();
        if (paused) revert IsPaused();
        _;
    }

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrant();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address owner_, address operator_, uint256 maxTradeHype_, uint256 maxDailyHype_) {
        if (owner_ == address(0)) revert ZeroAddress();
        owner = owner_;
        operator = operator_;
        maxTradeHype = maxTradeHype_;
        maxDailyHype = maxDailyHype_;
        dayStart = block.timestamp;
        emit OperatorChanged(operator_);
        emit LimitsChanged(maxTradeHype_, maxDailyHype_);
    }

    /// @dev Native HYPE: from WHYPE unwraps and the PoolManager during v4 swaps, or a plain deposit (wrapped below).
    receive() external payable {
        if (msg.sender != WHYPE && msg.sender != address(POOL_MANAGER)) {
            IWHYPE(WHYPE).deposit{value: msg.value}();
            emit Deposited(msg.sender, msg.value);
        }
    }

    /// @notice Deposit native HYPE; it is kept as WHYPE.
    function deposit() external payable {
        IWHYPE(WHYPE).deposit{value: msg.value}();
        emit Deposited(msg.sender, msg.value);
    }

    // ------------------------------------------------------------------ operator

    function buy(Route calldata r, uint256 hypeIn, uint256 minOut, bytes32 reason) external onlyOperator nonReentrant returns (uint256 out) {
        _spend(hypeIn);
        out = _swap(r, true, hypeIn, minOut);
        emit Bought(r.token, uint8(r.venue), hypeIn, out, reason);
    }

    function sell(Route calldata r, uint256 tokensIn, uint256 minOut, bytes32 reason) external onlyOperator nonReentrant returns (uint256 out) {
        out = _swap(r, false, tokensIn, minOut);
        emit Sold(r.token, uint8(r.venue), tokensIn, out, reason);
    }

    function openLp(Route calldata r, int24 lower, int24 upper, uint128 liquidity, uint256 maxHype, bytes32 reason)
        external
        onlyOperator
        nonReentrant
        returns (uint256 id)
    {
        if (liquidity == 0 || lower >= upper) revert BadPosition();
        if (openPositions >= MAX_POSITIONS) revert TooManyPositions();
        id = ++positionCount;
        uint256 spent = _addLiquidity(r, id, lower, upper, liquidity);
        if (spent > maxHype) revert OverTradeLimit(spent, maxHype);
        _spend(spent);
        positions[id] = Position({route: r, lower: lower, upper: upper, liquidity: liquidity, open: true});
        openPositions++;
        emit LpOpened(id, r.token, uint8(r.venue), lower, upper, liquidity, spent, reason);
    }

    function closeLp(uint256 id, bytes32 reason) external onlyOperator nonReentrant {
        _close(id, reason);
    }

    function claimLp(uint256 id) external onlyOperator nonReentrant {
        Position storage p = positions[id];
        if (!p.open) revert BadPosition();
        _removeLiquidity(p.route, id, p.lower, p.upper, 0);
        emit LpClaimed(id, p.route.token);
    }

    // ------------------------------------------------------------------ owner

    /// @notice Close a liquidity position into the vault, even while paused.
    function ownerCloseLp(uint256 id) external onlyOwner nonReentrant {
        _close(id, "owner");
    }

    /// @notice Sell a token back to WHYPE in an official pool, even while paused.
    function ownerSell(Route calldata r, uint256 tokensIn, uint256 minOut) external onlyOwner nonReentrant returns (uint256 out) {
        out = _swap(r, false, tokensIn, minOut);
        emit Sold(r.token, uint8(r.venue), tokensIn, out, "owner");
    }

    /// @notice Withdraw any token (WHYPE included); `token == address(0)` sends WHYPE unwrapped as native HYPE.
    function withdraw(address token, uint256 amount, address to) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (token == address(0)) {
            IWHYPE(WHYPE).withdraw(amount);
            (bool ok, ) = to.call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else {
            IERC20(token).safeTransfer(to, amount);
        }
        emit Withdrawn(token, to, amount);
    }

    function setLimits(uint256 maxTradeHype_, uint256 maxDailyHype_) external onlyOwner {
        maxTradeHype = maxTradeHype_;
        maxDailyHype = maxDailyHype_;
        emit LimitsChanged(maxTradeHype_, maxDailyHype_);
    }

    function setOperator(address operator_) external onlyOwner {
        operator = operator_;
        emit OperatorChanged(operator_);
    }

    function setPaused(bool p) external onlyOwner {
        paused = p;
        emit PausedChanged(p);
    }

    /// @notice Allow (or stop allowing) a Uniswap v4 hook. Pools with no hook are always allowed.
    function setHookAllowed(address hooks, bool allowed) external onlyOwner {
        if (hooks == address(0)) revert ZeroAddress();
        hookAllowed[hooks] = allowed;
        emit HookAllowed(hooks, allowed);
    }

    // ------------------------------------------------------------------ views

    function hypeBalance() external view returns (uint256) {
        return IERC20(WHYPE).balanceOf(address(this));
    }

    /// @notice WHYPE the operator may still use today.
    function dailyLeft() external view returns (uint256) {
        if (block.timestamp >= dayStart + DAY) return maxDailyHype;
        return spentToday >= maxDailyHype ? 0 : maxDailyHype - spentToday;
    }

    function positionOf(uint256 id) external view returns (Position memory) {
        return positions[id];
    }

    // ------------------------------------------------------------------ internal

    function _hookAllowed(address hooks) internal view override returns (bool) {
        return hooks == address(0) || hookAllowed[hooks];
    }

    function _spend(uint256 amount) internal {
        if (amount > maxTradeHype) revert OverTradeLimit(amount, maxTradeHype);
        if (block.timestamp >= dayStart + DAY) {
            dayStart = block.timestamp;
            spentToday = 0;
        }
        uint256 left = spentToday >= maxDailyHype ? 0 : maxDailyHype - spentToday;
        if (amount > left) revert OverDailyLimit(amount, left);
        spentToday += amount;
    }

    function _close(uint256 id, bytes32 reason) internal {
        Position storage p = positions[id];
        if (!p.open) revert BadPosition();
        p.open = false;
        openPositions--;
        _removeLiquidity(p.route, id, p.lower, p.upper, p.liquidity);
        emit LpClosed(id, p.route.token, reason);
    }
}
