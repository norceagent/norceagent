# Security

## Reporting a vulnerability

Report it privately through **Report a vulnerability** on this repository's [Security tab](https://github.com/norceagent/norceagent/security/advisories/new). Please do not open a public issue, post it anywhere else or test it against other people's vaults.

Include what you found, which contract and function, and the steps or a test that shows it.

## Scope

- `contracts/contracts/NorceVault.sol`
- `contracts/contracts/NorceVaultFactory.sol`
- The deployed factory and the vaults it creates (see `deployments/`)

Out of scope: the third-party contracts the vault calls (Chainlink feeds, Uniswap V3, the Morpho vault, the USDG token), and attacks that need the owner's own key.

## What the contracts promise

- Only a vault's owner can move funds out of it, at any time, also while it is paused.
- The keeper can only swap between the stablecoin and the tokens fixed at deployment, through one pinned pool each, at no worse than the Chainlink price minus the owner's slippage limit, within a USD limit per rolling 24 hours.
- The factory admin can change the beta cap and the keeper for new vaults, and nothing else.

A way to break any of these is a vulnerability.

## Status

The contracts have not had an independent security review yet. While that is true, the keeper stops trading in any vault worth more than the factory's beta cap ($1,000).
