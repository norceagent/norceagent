// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {NorceTrenchVault} from "./NorceTrenchVault.sol";

/// @title NorceTrenchFactory
/// @notice Makes one NorceTrenchVault per wallet, with the Norce keeper as its operator. The caller is the owner;
///         nobody can make a vault for someone else. The admin can only change the keeper given to new vaults.
contract NorceTrenchFactory {
    address public admin;
    address public pendingAdmin;
    address public keeper;

    mapping(address => address) public vaultOf;
    address[] public allVaults;

    event VaultCreated(address indexed owner, address vault, uint256 maxTradeHype, uint256 maxDailyHype);
    event KeeperChanged(address indexed keeper);
    event AdminTransferStarted(address indexed pendingAdmin);
    event AdminTransferred(address indexed admin);

    error NotAdmin();
    error AlreadyHasVault(address vault);
    error ZeroAddress();

    constructor(address admin_, address keeper_) {
        if (admin_ == address(0) || keeper_ == address(0)) revert ZeroAddress();
        admin = admin_;
        keeper = keeper_;
        emit KeeperChanged(keeper_);
    }

    /// @notice Create the caller's vault with its limits (in WHYPE wei). Send HYPE along to fund it.
    function createVault(uint256 maxTradeHype, uint256 maxDailyHype) external payable returns (address vault) {
        if (vaultOf[msg.sender] != address(0)) revert AlreadyHasVault(vaultOf[msg.sender]);
        NorceTrenchVault v = new NorceTrenchVault(msg.sender, keeper, maxTradeHype, maxDailyHype);
        vault = address(v);
        vaultOf[msg.sender] = vault;
        allVaults.push(vault);
        if (msg.value > 0) v.deposit{value: msg.value}();
        emit VaultCreated(msg.sender, vault, maxTradeHype, maxDailyHype);
    }

    function vaultCount() external view returns (uint256) {
        return allVaults.length;
    }

    function setKeeper(address keeper_) external {
        if (msg.sender != admin) revert NotAdmin();
        if (keeper_ == address(0)) revert ZeroAddress();
        keeper = keeper_;
        emit KeeperChanged(keeper_);
    }

    function transferAdmin(address next) external {
        if (msg.sender != admin) revert NotAdmin();
        pendingAdmin = next;
        emit AdminTransferStarted(next);
    }

    function acceptAdmin() external {
        if (msg.sender != pendingAdmin) revert NotAdmin();
        admin = pendingAdmin;
        pendingAdmin = address(0);
        emit AdminTransferred(admin);
    }
}
