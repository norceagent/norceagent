// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {NorceVault} from "../NorceVault.sol";
import {NorceVaultFactory} from "../NorceVaultFactory.sol";
import {PoolTwapFeed, FixedUsdFeed} from "../elysium/PoolTwapFeed.sol";
import {RamsesSwapAdapter} from "../elysium/RamsesSwapAdapter.sol";

/// @notice Test only, never deployed. sim/elysium-sim.mjs runs this constructor inside an eth_call
///         on Elysium mainnet state (with this contract's USDC balance set by a state override):
///         it deploys the Elysium setup, opens a vault, buys and sells HYPE through Ramses, checks the
///         guards, and returns the numbers as the call's output. Nothing is ever sent to the chain.
contract ElysiumSim {
    struct Result {
        uint256 hypeUsd; // vault price of HYPE, 18 decimals
        uint256 stableUsd;
        uint256 boughtHype;
        uint256 soldBackUsdc;
        bool floorReverted;
        bool strangerBlocked;
        uint256 adapterLeftUsdc;
        uint256 adapterLeftHype;
        uint256 withdrawn;
    }

    constructor(address usdc, address whype, address pool, address ramsesRouter, uint32 twapWindow, uint24 tickSpacing) {
        FixedUsdFeed usdFeed = new FixedUsdFeed("USDC / USD (fixed 1.00)");
        PoolTwapFeed hypeFeed = new PoolTwapFeed(pool, whype, twapWindow, address(0), "HYPE / USD (30m TWAP)");
        RamsesSwapAdapter adapter = new RamsesSwapAdapter(ramsesRouter);

        NorceVaultFactory.TokenInit[] memory toks = new NorceVaultFactory.TokenInit[](1);
        toks[0] = NorceVaultFactory.TokenInit(whype, address(hypeFeed), 3600, tickSpacing);
        NorceVaultFactory factory = new NorceVaultFactory(
            address(adapter), usdc, address(usdFeed), 3600, address(0), toks, address(this), 100, 1000e18, 1000e18
        );
        NorceVault vault = NorceVault(factory.createVault());

        Result memory r;
        IERC20(usdc).transfer(address(vault), 500e6);
        r.hypeUsd = vault.priceUsd(whype);
        r.stableUsd = vault.priceUsd(usdc);

        bytes32 why = keccak256("elysium sim");
        r.boughtHype = vault.swap(usdc, whype, 200e6, 0, why);
        uint256 usdcBefore = IERC20(usdc).balanceOf(address(vault));
        vault.swap(whype, usdc, r.boughtHype, 0, why);
        r.soldBackUsdc = IERC20(usdc).balanceOf(address(vault)) - usdcBefore;

        // The operator's own floor above what the pool can give must fail.
        try vault.swap(usdc, whype, 50e6, 1000e18, why) {} catch {
            r.floorReverted = true;
        }
        // Someone who is not the operator cannot trade the vault.
        Stranger s = new Stranger();
        r.strangerBlocked = !s.trySwap(vault, usdc, whype);

        r.adapterLeftUsdc = IERC20(usdc).balanceOf(address(adapter));
        r.adapterLeftHype = IERC20(whype).balanceOf(address(adapter));

        uint256 bal = IERC20(usdc).balanceOf(address(vault));
        vault.withdraw(usdc, bal, address(this));
        r.withdrawn = bal;

        bytes memory out = abi.encode(r);
        assembly {
            return(add(out, 32), mload(out))
        }
    }
}

contract Stranger {
    function trySwap(NorceVault vault, address usdc, address whype) external returns (bool ok) {
        try vault.swap(usdc, whype, 1e6, 0, bytes32(0)) {
            ok = true;
        } catch {
            ok = false;
        }
    }
}
