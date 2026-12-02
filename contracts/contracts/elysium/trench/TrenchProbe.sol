// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ElysiumSwaps, IWHYPE} from "./ElysiumSwaps.sol";

/// @title TrenchProbe
/// @notice Never deployed: Norce runs it inside eth_call (its code and a HYPE balance put at a scratch address with a
///         state override) to quote a buy and test that the token can be sold back, with the very swap code the
///         vault uses. A token that cannot be sold, or that keeps too much on the way, is never bought.
contract TrenchProbe is ElysiumSwaps {
    struct Result {
        uint256 tokensOut;
        bool sellOk;
        uint256 hypeBack;
        bytes sellError;
    }

    receive() external payable {}

    function _hookAllowed(address) internal pure override returns (bool) {
        return true;
    }

    /// @notice Buy `hypeIn` worth of the token, then sell everything received straight back.
    function roundTrip(Route calldata r, uint256 hypeIn) external returns (Result memory res) {
        IWHYPE(WHYPE).deposit{value: hypeIn}();
        res.tokensOut = _swap(r, true, hypeIn, 0);
        try this.sellAll(r, res.tokensOut) returns (uint256 back) {
            res.sellOk = true;
            res.hypeBack = back;
        } catch (bytes memory err) {
            res.sellError = err;
        }
    }

    /// @notice Buy only (a quote for `hypeIn`).
    function quoteBuy(Route calldata r, uint256 hypeIn) external returns (uint256) {
        IWHYPE(WHYPE).deposit{value: hypeIn}();
        return _swap(r, true, hypeIn, 0);
    }

    function sellAll(Route calldata r, uint256 amount) external returns (uint256) {
        require(msg.sender == address(this), "self");
        uint256 bal = IERC20(r.token).balanceOf(address(this));
        return _swap(r, false, amount < bal ? amount : bal, 0);
    }
}
