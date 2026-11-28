// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {NorceVault} from "./NorceVault.sol";

/// @title NorceVaultFactory
/// @notice Creates one NorceVault per owner with a fixed list of tokens, Chainlink feeds and pools.
///         The admin can only (1) set the beta cap that pauses agent activity in vaults worth more than it,
///         and (2) choose the operator that *new* vaults start with. The admin can never touch funds,
///         change an existing vault's tokens, operator or limits, or stop an owner from withdrawing.
contract NorceVaultFactory {
    struct TokenInit {
        address token;
        address feed;
        uint32 maxStaleness;
        uint24 feeTier;
    }

    address public admin;
    address public defaultOperator;
    uint256 public betaCapUsd; // 18 decimals; 0 = no cap

    address public immutable router;
    address public immutable stable;
    address public immutable stableFeed;
    uint32 public immutable stableStaleness;
    address public immutable yieldVault;
    uint16 public immutable defaultSlippageBps;
    uint256 public immutable defaultDailyLimitUsd;

    TokenInit[] internal _tokens;
    mapping(address owner => address vault) public vaultOf;
    address[] public allVaults;

    event VaultCreated(address indexed owner, address vault);
    event BetaCapSet(uint256 capUsd);
    event DefaultOperatorSet(address operator);
    event AdminTransferred(address indexed from, address indexed to);

    error NotAdmin();
    error AlreadyHasVault(address vault);

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    constructor(
        address router_,
        address stable_,
        address stableFeed_,
        uint32 stableStaleness_,
        address yieldVault_,
        TokenInit[] memory tokens_,
        address defaultOperator_,
        uint16 defaultSlippageBps_,
        uint256 defaultDailyLimitUsd_,
        uint256 betaCapUsd_
    ) {
        admin = msg.sender;
        router = router_;
        stable = stable_;
        stableFeed = stableFeed_;
        stableStaleness = stableStaleness_;
        yieldVault = yieldVault_;
        defaultOperator = defaultOperator_;
        defaultSlippageBps = defaultSlippageBps_;
        defaultDailyLimitUsd = defaultDailyLimitUsd_;
        betaCapUsd = betaCapUsd_;
        for (uint256 i; i < tokens_.length; ++i) _tokens.push(tokens_[i]);
        emit BetaCapSet(betaCapUsd_);
        emit DefaultOperatorSet(defaultOperator_);
    }

    /// @notice Creates the caller's vault. A contract wallet such as a Safe can call this to get a vault it owns.
    function createVault() external returns (address vault) {
        if (vaultOf[msg.sender] != address(0)) revert AlreadyHasVault(vaultOf[msg.sender]);
        uint256 n = _tokens.length;
        address[] memory t = new address[](n);
        address[] memory f = new address[](n);
        uint32[] memory s = new uint32[](n);
        uint24[] memory fee = new uint24[](n);
        for (uint256 i; i < n; ++i) {
            TokenInit memory x = _tokens[i];
            (t[i], f[i], s[i], fee[i]) = (x.token, x.feed, x.maxStaleness, x.feeTier);
        }
        vault = address(
            new NorceVault(
                NorceVault.Init({
                    owner: msg.sender,
                    operator: defaultOperator,
                    router: router,
                    stable: stable,
                    stableFeed: stableFeed,
                    stableStaleness: stableStaleness,
                    yieldVault: yieldVault,
                    tokens: t,
                    feeds: f,
                    staleness: s,
                    feeTiers: fee,
                    maxSlippageBps: defaultSlippageBps,
                    dailyLimitUsd: defaultDailyLimitUsd
                })
            )
        );
        vaultOf[msg.sender] = vault;
        allVaults.push(vault);
        emit VaultCreated(msg.sender, vault);
    }

    function tokens() external view returns (TokenInit[] memory) {
        return _tokens;
    }

    function vaultCount() external view returns (uint256) {
        return allVaults.length;
    }

    // ------------------------------------------------------------------ admin (no access to funds)

    function setBetaCap(uint256 capUsd) external onlyAdmin {
        betaCapUsd = capUsd;
        emit BetaCapSet(capUsd);
    }

    function setDefaultOperator(address operator) external onlyAdmin {
        defaultOperator = operator;
        emit DefaultOperatorSet(operator);
    }

    /// @notice Pass address(0) to give up admin for good (no cap changes after that).
    function transferAdmin(address to) external onlyAdmin {
        emit AdminTransferred(admin, to);
        admin = to;
    }
}
