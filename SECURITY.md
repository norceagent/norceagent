# Security

## Reporting a vulnerability

Report it privately through **Report a vulnerability** on this repository's [Security tab](https://github.com/norceagent/norceagent/security/advisories/new). Please do not open a public issue, post it anywhere else or test it against other people's vaults.

Include what you found, which contract and function, and the steps or a test that shows it.

## Scope

- `contracts/contracts/NorceVault.sol`
- `contracts/contracts/NorceVaultFactory.sol`
- `contracts/contracts/elysium/PoolTwapFeed.sol` (with `FixedUsdFeed`) and `contracts/contracts/elysium/RamsesSwapAdapter.sol`
- The deployed factory, feeds, adapter and the vaults the factory creates (see `deployments/`)

Out of scope: the third-party contracts the vault calls (the Ramses V3 router and pools, the USDC and WHYPE tokens), and attacks that need the owner's own key.

## What the contracts promise

- Only a vault's owner can move funds out of it, at any time, also while it is paused.
- The keeper can only swap between USDC and the tokens fixed at deployment, through one pinned pool each, at no worse than the feed price minus the owner's slippage limit, within a USD limit per rolling 24 hours.
- A token's feed price is the pinned pool's 30-minute time-weighted average; USDC is priced at $1.
- The swap adapter holds nothing between calls and sends every output back to the vault that called it.
- The factory admin can change the beta cap and the keeper for new vaults, and nothing else.

A way to break any of these is a vulnerability. So is a way to move a feed's price far from the market cheaply, within one transaction or block.

## Status

The contracts have not had an independent security review yet. While that is true, the keeper stops trading in any vault worth more than the factory's beta cap ($1,000).
