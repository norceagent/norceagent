// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @notice Uniswap V3 SwapRouter02, single-hop exact input.
interface ISwapRouter02 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

/// @notice Chainlink price feed.
interface IAggregator {
    function decimals() external view returns (uint8);
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

/// @notice What the vault reads from its factory: the beta cap, which only the Norce admin can change.
interface INorceVaultFactory {
    function betaCapUsd() external view returns (uint256);
}

/// @title NorceVault
/// @notice One vault per owner (a wallet, or a contract wallet such as a Safe). The owner can withdraw anything at any
///         time, even while paused. The operator (the Norce keeper) can only:
///         - swap between the stablecoin and an allowed token, through one fixed router and one pinned
///           pool per token, with a minimum output the vault computes from Chainlink itself;
///         - move idle stablecoin into, and back out of, one fixed ERC-4626 yield vault.
///         Every swap is capped per rolling 24 h in USD, and the operator stops entirely while the
///         vault is worth more than the factory's beta cap.
contract NorceVault is ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct TokenConfig {
        IAggregator feed; // token / USD
        uint32 maxStaleness; // seconds; older prices are rejected
        uint24 feeTier; // the one Uniswap V3 pool (token / stable) this token trades through
        bool allowed;
    }

    uint256 public constant WINDOW = 1 days;
    uint16 public constant MAX_SLIPPAGE_BPS = 500;
    uint256 public constant MAX_TOKENS = 20;

    address public immutable owner;
    INorceVaultFactory public immutable factory;
    ISwapRouter02 public immutable router;
    IERC20 public immutable stable;
    IERC4626 public immutable yieldVault;

    address public operator;
    bool public paused;
    uint16 public maxSlippageBps;
    uint256 public dailyLimitUsd; // 18 decimals
    uint256 public windowStart;
    uint256 public usedInWindowUsd;

    mapping(address token => TokenConfig) internal _config;
    address[] internal _tokens; // stable first, then the tradable tokens

    event OperatorSet(address indexed operator);
    event Paused(bool paused);
    event LimitsSet(uint16 maxSlippageBps, uint256 dailyLimitUsd);
    event TokenDisabled(address indexed token);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);
    event Swapped(
        address indexed tokenIn,
        address indexed tokenOut,
        uint256 amountIn,
        uint256 amountOut,
        uint256 valueUsd,
        bytes32 indexed reasonHash
    );
    event YieldSupplied(uint256 assets, uint256 shares, bytes32 indexed reasonHash);
    event YieldRedeemed(uint256 shares, uint256 assets, bytes32 indexed reasonHash);

    error NotOwner();
    error NotOperator();
    error IsPaused();
    error TokenNotAllowed(address token);
    error PairNotAllowed();
    error ZeroAmount();
    error ZeroAddress();
    error BadLimits();
    error TooManyTokens();
    error BadOraclePrice(address token);
    error StaleOraclePrice(address token);
    error DailyLimitExceeded(uint256 requestedUsd, uint256 remainingUsd);
    error AboveBetaCap(uint256 valueUsd, uint256 capUsd);
    error InsufficientOutput(uint256 received, uint256 minimum);
    error BadBalanceChange();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyOperator() {
        if (msg.sender != operator) revert NotOperator();
        if (paused) revert IsPaused();
        _;
    }

    struct Init {
        address owner;
        address operator;
        address router;
        address stable;
        address stableFeed;
        uint32 stableStaleness;
        address yieldVault;
        address[] tokens;
        address[] feeds;
        uint32[] staleness;
        uint24[] feeTiers;
        uint16 maxSlippageBps;
        uint256 dailyLimitUsd;
    }

    constructor(Init memory i) {
        if (i.owner == address(0) || i.router == address(0) || i.stable == address(0) || i.stableFeed == address(0)) {
            revert ZeroAddress();
        }
        if (i.tokens.length + 1 > MAX_TOKENS) revert TooManyTokens();
        if (i.tokens.length != i.feeds.length || i.feeds.length != i.staleness.length || i.staleness.length != i.feeTiers.length) {
            revert BadLimits();
        }
        owner = i.owner;
        factory = INorceVaultFactory(msg.sender);
        router = ISwapRouter02(i.router);
        stable = IERC20(i.stable);
        yieldVault = IERC4626(i.yieldVault);
        if (i.yieldVault != address(0) && IERC4626(i.yieldVault).asset() != i.stable) revert BadLimits();

        _config[i.stable] = TokenConfig(IAggregator(i.stableFeed), i.stableStaleness, 0, true);
        _tokens.push(i.stable);
        for (uint256 k; k < i.tokens.length; ++k) {
            address t = i.tokens[k];
            if (t == address(0) || i.feeds[k] == address(0) || i.feeTiers[k] == 0 || _config[t].allowed) revert BadLimits();
            _config[t] = TokenConfig(IAggregator(i.feeds[k]), i.staleness[k], i.feeTiers[k], true);
            _tokens.push(t);
        }
        operator = i.operator;
        _setLimits(i.maxSlippageBps, i.dailyLimitUsd);
        emit OperatorSet(i.operator);
    }

    // ------------------------------------------------------------------ owner

    function setOperator(address operator_) external onlyOwner {
        operator = operator_;
        emit OperatorSet(operator_);
    }

    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit Paused(paused_);
    }

    function setLimits(uint16 maxSlippageBps_, uint256 dailyLimitUsd_) external onlyOwner {
        _setLimits(maxSlippageBps_, dailyLimitUsd_);
    }

    /// @notice Stops the operator from trading a token. The owner can never add new tokens or pools.
    function disableToken(address token) external onlyOwner {
        if (token == address(stable) || !_config[token].allowed) revert TokenNotAllowed(token);
        _config[token].allowed = false;
        emit TokenDisabled(token);
    }

    /// @notice Works at any time, also while paused. Includes the yield vault's shares.
    function withdraw(address token, uint256 amount, address to) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        IERC20(token).safeTransfer(to, amount);
        emit Withdrawn(token, to, amount);
    }

    /// @notice Owner pulls stablecoin back out of the yield vault into this vault.
    function ownerRedeemYield(uint256 shares) external onlyOwner nonReentrant returns (uint256 assets) {
        assets = _redeem(shares, bytes32(0));
    }

    // ------------------------------------------------------------------ operator

    /// @param minOutFromOperator The operator's own floor (from a fresh quote). The vault uses the
    ///        higher of this and its oracle-based minimum.
    /// @param reasonHash keccak256 of the decision-log entry that explains this trade.
    function swap(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOutFromOperator, bytes32 reasonHash)
        external
        onlyOperator
        nonReentrant
        returns (uint256 amountOut)
    {
        if (amountIn == 0) revert ZeroAmount();
        bool buying = tokenIn == address(stable);
        if (buying == (tokenOut == address(stable))) revert PairNotAllowed(); // exactly one side is the stablecoin
        address other = buying ? tokenOut : tokenIn;
        TokenConfig memory cIn = _config[tokenIn];
        TokenConfig memory cOut = _config[tokenOut];
        if (!cIn.allowed) revert TokenNotAllowed(tokenIn);
        if (!cOut.allowed) revert TokenNotAllowed(tokenOut);

        _checkBetaCap();
        uint256 pIn = _price(tokenIn, cIn);
        uint256 pOut = _price(tokenOut, cOut);
        uint256 valueUsd = (amountIn * pIn) / 10 ** _decimals(tokenIn);
        _consumeDaily(valueUsd);

        // Minimum out from the oracles, never from the operator alone.
        uint256 fair = (valueUsd * 10 ** _decimals(tokenOut)) / pOut;
        uint256 minOut = (fair * (10_000 - maxSlippageBps)) / 10_000;
        if (minOutFromOperator > minOut) minOut = minOutFromOperator;

        uint256 inBefore = IERC20(tokenIn).balanceOf(address(this));
        uint256 outBefore = IERC20(tokenOut).balanceOf(address(this));
        IERC20(tokenIn).forceApprove(address(router), amountIn);
        router.exactInputSingle(
            ISwapRouter02.ExactInputSingleParams({
                tokenIn: tokenIn,
                tokenOut: tokenOut,
                fee: _config[other].feeTier,
                recipient: address(this),
                amountIn: amountIn,
                amountOutMinimum: minOut,
                sqrtPriceLimitX96: 0
            })
        );
        IERC20(tokenIn).forceApprove(address(router), 0);

        // Trust balances, not return values.
        if (inBefore - IERC20(tokenIn).balanceOf(address(this)) != amountIn) revert BadBalanceChange();
        amountOut = IERC20(tokenOut).balanceOf(address(this)) - outBefore;
        if (amountOut < minOut) revert InsufficientOutput(amountOut, minOut);
        emit Swapped(tokenIn, tokenOut, amountIn, amountOut, valueUsd, reasonHash);
    }

    /// @notice Moves idle stablecoin into the yield vault. The shares stay in this vault.
    function supplyYield(uint256 assets, bytes32 reasonHash) external onlyOperator nonReentrant returns (uint256 shares) {
        if (address(yieldVault) == address(0)) revert PairNotAllowed();
        if (assets == 0) revert ZeroAmount();
        _checkBetaCap();
        uint256 before = yieldVault.balanceOf(address(this));
        stable.forceApprove(address(yieldVault), assets);
        yieldVault.deposit(assets, address(this));
        stable.forceApprove(address(yieldVault), 0);
        shares = yieldVault.balanceOf(address(this)) - before;
        if (shares == 0) revert BadBalanceChange();
        emit YieldSupplied(assets, shares, reasonHash);
    }

    /// @notice Brings stablecoin back from the yield vault (for a buy, or a rebalance).
    function redeemYield(uint256 shares, bytes32 reasonHash) external onlyOperator nonReentrant returns (uint256 assets) {
        assets = _redeem(shares, reasonHash);
    }

    // ------------------------------------------------------------------ views

    function tokens() external view returns (address[] memory) {
        return _tokens;
    }

    function tokenConfig(address token) external view returns (TokenConfig memory) {
        return _config[token];
    }

    /// @notice Price in USD with 18 decimals, as the vault sees it.
    function priceUsd(address token) external view returns (uint256) {
        TokenConfig memory c = _config[token];
        if (address(c.feed) == address(0)) revert TokenNotAllowed(token);
        return _price(token, c);
    }

    function remainingDailyUsd() external view returns (uint256) {
        if (block.timestamp >= windowStart + WINDOW) return dailyLimitUsd;
        return dailyLimitUsd > usedInWindowUsd ? dailyLimitUsd - usedInWindowUsd : 0;
    }

    /// @notice Total value in USD (18 decimals): every listed token plus yield shares at their asset value.
    ///         Tokens whose price is unavailable (e.g. stock feeds over a weekend) are skipped.
    function totalValueUsd() public view returns (uint256 total) {
        for (uint256 k; k < _tokens.length; ++k) {
            address t = _tokens[k];
            uint256 bal = IERC20(t).balanceOf(address(this));
            if (bal == 0) continue;
            (bool ok, uint256 p) = _tryPrice(_config[t]);
            if (ok) total += (bal * p) / 10 ** _decimals(t);
        }
        if (address(yieldVault) != address(0)) {
            uint256 shares = yieldVault.balanceOf(address(this));
            if (shares > 0) {
                (bool ok, uint256 p) = _tryPrice(_config[address(stable)]);
                if (ok) total += (yieldVault.convertToAssets(shares) * p) / 10 ** _decimals(address(stable));
            }
        }
    }

    // ------------------------------------------------------------------ internal

    function _redeem(uint256 shares, bytes32 reasonHash) internal returns (uint256 assets) {
        if (address(yieldVault) == address(0)) revert PairNotAllowed();
        if (shares == 0) revert ZeroAmount();
        uint256 before = stable.balanceOf(address(this));
        yieldVault.redeem(shares, address(this), address(this));
        assets = stable.balanceOf(address(this)) - before;
        emit YieldRedeemed(shares, assets, reasonHash);
    }

    function _setLimits(uint16 maxSlippageBps_, uint256 dailyLimitUsd_) internal {
        if (maxSlippageBps_ == 0 || maxSlippageBps_ > MAX_SLIPPAGE_BPS) revert BadLimits();
        maxSlippageBps = maxSlippageBps_;
        dailyLimitUsd = dailyLimitUsd_;
        emit LimitsSet(maxSlippageBps_, dailyLimitUsd_);
    }

    function _checkBetaCap() internal view {
        uint256 cap = factory.betaCapUsd();
        if (cap == 0) return; // no cap
        uint256 v = totalValueUsd();
        if (v > cap) revert AboveBetaCap(v, cap);
    }

    function _consumeDaily(uint256 valueUsd) internal {
        if (block.timestamp >= windowStart + WINDOW) {
            windowStart = block.timestamp;
            usedInWindowUsd = 0;
        }
        uint256 remaining = dailyLimitUsd > usedInWindowUsd ? dailyLimitUsd - usedInWindowUsd : 0;
        if (valueUsd > remaining) revert DailyLimitExceeded(valueUsd, remaining);
        usedInWindowUsd += valueUsd;
    }

    function _price(address token, TokenConfig memory c) internal view returns (uint256) {
        (, int256 answer,, uint256 updatedAt,) = c.feed.latestRoundData();
        if (answer <= 0) revert BadOraclePrice(token);
        if (updatedAt > block.timestamp || block.timestamp - updatedAt > c.maxStaleness) revert StaleOraclePrice(token);
        return _scale(uint256(answer), c.feed.decimals());
    }

    function _tryPrice(TokenConfig memory c) internal view returns (bool, uint256) {
        if (address(c.feed) == address(0)) return (false, 0);
        try c.feed.latestRoundData() returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80) {
            if (answer <= 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > c.maxStaleness) return (false, 0);
            return (true, _scale(uint256(answer), c.feed.decimals()));
        } catch {
            return (false, 0);
        }
    }

    function _scale(uint256 answer, uint8 d) internal pure returns (uint256) {
        return d <= 18 ? answer * 10 ** (18 - d) : answer / 10 ** (d - 18);
    }

    function _decimals(address token) internal view returns (uint8) {
        return IERC20Metadata(token).decimals();
    }
}
