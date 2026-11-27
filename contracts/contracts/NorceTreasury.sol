// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title NorceTreasury
/// @notice Shared funds for a team or community.
///         - Owners propose actions; an action runs once `threshold` owners have approved it.
///           Any call is possible this way (pay someone, create and run a NorceVault, change owners).
///         - Payroll pays fixed amounts in one token on a schedule. Anyone may trigger a payment that is
///           due, but only to the people and amounts the owners approved. Nobody can pay early or extra.
///         There is no admin: Norce has no special rights over a treasury.
contract NorceTreasury is ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Proposal {
        address target;
        uint256 value;
        bytes data;
        uint64 expiresAt;
        uint32 approvals;
        bool executed;
        bool cancelled;
    }

    struct Payee {
        address to;
        uint128 amount; // per period, in payrollToken units
        uint32 period; // seconds
        uint64 nextPayAt;
        bool active;
    }

    uint32 public constant MIN_PERIOD = 1 days;
    uint256 public constant MAX_OWNERS = 20;

    string public name;
    IERC20 public immutable payrollToken;
    uint256 public threshold;
    address[] internal _owners;
    mapping(address => bool) public isOwner;

    Proposal[] internal _proposals;
    mapping(uint256 id => mapping(address owner => bool)) public approved;
    Payee[] internal _payees;
    /// @notice Message hashes the owners approved (EIP-1271), e.g. "run this strategy for our vault".
    mapping(bytes32 hash => bool) public approvedHashes;

    event Proposed(uint256 indexed id, address indexed by, address target, uint256 value, bytes data, string note);
    event Approved(uint256 indexed id, address indexed by, uint32 approvals);
    event Revoked(uint256 indexed id, address indexed by, uint32 approvals);
    event Executed(uint256 indexed id, bytes result);
    event Cancelled(uint256 indexed id);
    event OwnersChanged(address[] owners, uint256 threshold);
    event PayeeSet(uint256 indexed index, address to, uint128 amount, uint32 period, uint64 nextPayAt, bool active);
    event Paid(uint256 indexed index, address indexed to, uint256 amount, uint64 nextPayAt);
    event Received(address indexed from, uint256 amount);
    event HashApproved(bytes32 indexed hash, bool approved);

    error NotOwner();
    error NotSelf();
    error BadOwners();
    error BadProposal();
    error AlreadyApproved();
    error NotApproved();
    error NotReady();
    error CallFailed(bytes reason);
    error BadPayee();
    error NotDue(uint64 nextPayAt);

    modifier onlyOwner() {
        if (!isOwner[msg.sender]) revert NotOwner();
        _;
    }

    /// @dev Owner and payroll changes go through a proposal that calls the treasury itself.
    modifier onlySelf() {
        if (msg.sender != address(this)) revert NotSelf();
        _;
    }

    constructor(string memory name_, address[] memory owners_, uint256 threshold_, address payrollToken_) {
        name = name_;
        payrollToken = IERC20(payrollToken_);
        _setOwners(owners_, threshold_);
    }

    receive() external payable {
        emit Received(msg.sender, msg.value);
    }

    // ------------------------------------------------------------------ proposals

    /// @notice Proposes a call and counts the proposer's approval. `note` is shown to other owners.
    function propose(address target, uint256 value, bytes calldata data, uint64 ttl, string calldata note)
        external
        onlyOwner
        returns (uint256 id)
    {
        if (target == address(0) || ttl == 0 || ttl > 30 days) revert BadProposal();
        id = _proposals.length;
        _proposals.push(Proposal(target, value, data, uint64(block.timestamp) + ttl, 0, false, false));
        emit Proposed(id, msg.sender, target, value, data, note);
        _approve(id);
    }

    function approve(uint256 id) external onlyOwner {
        _approve(id);
    }

    function revoke(uint256 id) external onlyOwner {
        Proposal storage p = _live(id);
        if (!approved[id][msg.sender]) revert NotApproved();
        approved[id][msg.sender] = false;
        p.approvals -= 1;
        emit Revoked(id, msg.sender, p.approvals);
    }

    /// @notice Any owner can cancel a pending proposal.
    function cancel(uint256 id) external onlyOwner {
        _live(id).cancelled = true;
        emit Cancelled(id);
    }

    /// @notice Runs a proposal once enough owners approved it. Approvals are recounted against
    ///         the current owners, so removed owners' approvals no longer count.
    function execute(uint256 id) external onlyOwner nonReentrant returns (bytes memory result) {
        Proposal storage p = _live(id);
        if (_currentApprovals(id) < threshold) revert NotReady();
        p.executed = true;
        bool ok;
        (ok, result) = p.target.call{value: p.value}(p.data);
        if (!ok) revert CallFailed(result);
        emit Executed(id, result);
    }

    // ------------------------------------------------------------------ self-calls (via proposals)

    function setOwners(address[] calldata owners_, uint256 threshold_) external onlySelf {
        _setOwners(owners_, threshold_);
    }

    /// @notice Adds (index = payeeCount) or updates a payee. Set active=false to stop paying them.
    function setPayee(uint256 index, address to, uint128 amount, uint32 period, uint64 firstPayAt, bool active)
        external
        onlySelf
    {
        if (to == address(0) || amount == 0 || period < MIN_PERIOD) revert BadPayee();
        uint64 next = firstPayAt == 0 ? uint64(block.timestamp) : firstPayAt;
        if (index == _payees.length) _payees.push(Payee(to, amount, period, next, active));
        else if (index < _payees.length) _payees[index] = Payee(to, amount, period, next, active);
        else revert BadPayee();
        emit PayeeSet(index, to, amount, period, next, active);
    }

    /// @notice Lets the treasury "sign" an off-chain message (EIP-1271) once owners approved it by proposal.
    function setApprovedHash(bytes32 hash, bool ok) external onlySelf {
        approvedHashes[hash] = ok;
        emit HashApproved(hash, ok);
    }

    /// @notice EIP-1271: valid for any hash the owners approved through a proposal.
    function isValidSignature(bytes32 hash, bytes calldata) external view returns (bytes4) {
        return approvedHashes[hash] ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }

    // ------------------------------------------------------------------ payroll (anyone)

    /// @notice Pays one period to a payee whose payment is due. Callable by anyone (the Norce keeper does it).
    function pay(uint256 index) external nonReentrant {
        if (index >= _payees.length) revert BadPayee();
        Payee storage p = _payees[index];
        if (!p.active) revert BadPayee();
        if (block.timestamp < p.nextPayAt) revert NotDue(p.nextPayAt);
        p.nextPayAt += p.period;
        payrollToken.safeTransfer(p.to, p.amount);
        emit Paid(index, p.to, p.amount, p.nextPayAt);
    }

    // ------------------------------------------------------------------ views

    function owners() external view returns (address[] memory) {
        return _owners;
    }

    function proposalCount() external view returns (uint256) {
        return _proposals.length;
    }

    function proposal(uint256 id) external view returns (Proposal memory p, uint256 currentApprovals) {
        p = _proposals[id];
        currentApprovals = _currentApprovals(id);
    }

    function payeeCount() external view returns (uint256) {
        return _payees.length;
    }

    function payee(uint256 index) external view returns (Payee memory) {
        return _payees[index];
    }

    /// @notice Indexes of payees that can be paid right now.
    function duePayees() external view returns (uint256[] memory due) {
        uint256 n;
        uint256[] memory tmp = new uint256[](_payees.length);
        for (uint256 i; i < _payees.length; ++i) {
            if (_payees[i].active && block.timestamp >= _payees[i].nextPayAt) tmp[n++] = i;
        }
        due = new uint256[](n);
        for (uint256 i; i < n; ++i) due[i] = tmp[i];
    }

    // ------------------------------------------------------------------ internal

    function _approve(uint256 id) internal {
        Proposal storage p = _live(id);
        if (approved[id][msg.sender]) revert AlreadyApproved();
        approved[id][msg.sender] = true;
        p.approvals += 1;
        emit Approved(id, msg.sender, p.approvals);
    }

    function _live(uint256 id) internal view returns (Proposal storage p) {
        if (id >= _proposals.length) revert BadProposal();
        p = _proposals[id];
        if (p.executed || p.cancelled || block.timestamp > p.expiresAt) revert BadProposal();
    }

    function _currentApprovals(uint256 id) internal view returns (uint256 n) {
        for (uint256 i; i < _owners.length; ++i) if (approved[id][_owners[i]]) ++n;
    }

    function _setOwners(address[] memory owners_, uint256 threshold_) internal {
        if (owners_.length == 0 || owners_.length > MAX_OWNERS || threshold_ == 0 || threshold_ > owners_.length) {
            revert BadOwners();
        }
        for (uint256 i; i < _owners.length; ++i) isOwner[_owners[i]] = false;
        delete _owners;
        for (uint256 i; i < owners_.length; ++i) {
            address o = owners_[i];
            if (o == address(0) || isOwner[o]) revert BadOwners();
            isOwner[o] = true;
            _owners.push(o);
        }
        threshold = threshold_;
        emit OwnersChanged(owners_, threshold_);
    }
}

/// @notice Creates treasuries and remembers which ones each owner belongs to (at creation).
contract NorceTreasuryFactory {
    address public immutable payrollToken;
    address[] public allTreasuries;
    mapping(address owner => address[]) internal _byOwner;

    event TreasuryCreated(address indexed treasury, string name, address[] owners, uint256 threshold);

    constructor(address payrollToken_) {
        payrollToken = payrollToken_;
    }

    function create(string calldata name, address[] calldata owners, uint256 threshold) external returns (address t) {
        t = address(new NorceTreasury(name, owners, threshold, payrollToken));
        allTreasuries.push(t);
        for (uint256 i; i < owners.length; ++i) _byOwner[owners[i]].push(t);
        emit TreasuryCreated(t, name, owners, threshold);
    }

    function treasuriesOf(address owner) external view returns (address[] memory) {
        return _byOwner[owner];
    }

    function treasuryCount() external view returns (uint256) {
        return allTreasuries.length;
    }
}
