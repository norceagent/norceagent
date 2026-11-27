# Norce

Norce lets you build a trading agent without writing code. You describe the agent in one sentence, test it on past hourly prices, then run it on paper or with real money. It can also use paid AI models for chat and images at list price, with one wallet for everything.

- Site: https://norce-agent.netlify.app
- Docs: https://norce-agent.netlify.app/docs

This repository holds the public parts of Norce:
- the smart contracts that hold users' funds;
- their ABIs and deployed addresses;
- how to use the Norce API.

The site and the agent's server code are not in this repository.

## Contents

| Path | What it holds |
|---|---|
| `contracts/contracts/` | `NorceVault`, `NorceVaultFactory` and `NorceTreasury` (with its factory) |
| `contracts/contracts/elysium/` | `PoolTwapFeed`, `FixedUsdFeed` and `RamsesSwapAdapter`, which let the same vault run on Elysium |
| `contracts/config/` | The tokens, price feeds, pools and router on each chain, all checked on chain |
| `contracts/scripts/` | Deploy scripts for each chain |
| `contracts/test/`, `contracts/sim/` | Unit tests, tests against a local fork of mainnet, and a read-only simulation on Elysium |
| `abi/` | The contract ABIs as JSON |
| `deployments/` | Deployed addresses for each chain |

## How the vault works

Each user gets their own `NorceVault`. It can be owned by a wallet or by a `NorceTreasury`.

What the owner can do:
- Withdraw anything at any time, including while the vault is paused.
- Pause the vault, change its limits, change its operator, or turn off a token.
- The owner cannot add new tokens or pools.

What the operator (the Norce keeper) can do:
- Swap between the stablecoin and the tokens the vault allows. Swaps go through one fixed router, and each token trades through one pinned pool.
- Move idle stablecoin into one fixed ERC-4626 yield vault and back.

Limits on the operator:
- Every swap needs a minimum output. The vault computes it from its own price feed with the owner's slippage limit (at most 5%).
- Swaps are capped in USD per rolling 24 hours.
- The operator stops completely while the vault is worth more than the beta cap.

What the factory admin can do:
- Change the beta cap and the operator that new vaults start with. Nothing else.
- The admin can never touch funds, change an existing vault, or stop an owner from withdrawing.
- `transferAdmin(address(0))` gives up the admin role for good.

`NorceTreasury` holds a group's funds and has no admin:
- Owners propose actions, and an action runs once enough owners approve it.
- Payroll pays fixed amounts on a schedule.
- It can approve EIP-1271 signatures.

**Price feeds:**
- On Robinhood Chain the vault reads Chainlink feeds.
- Elysium has no Chainlink feeds yet. There, `PoolTwapFeed` gives a 30-minute average price from the pool in the same Chainlink format, and `RamsesSwapAdapter` sends the vault's swaps to Ramses V3, where the liquidity is. The vault contract is the same on both chains.
- A 30-minute pool average protects less than Chainlink does. Elysium also runs on a single sequencer.

**Beta:**
- The contracts have not had an independent security review yet.
- Until they do, the agent only trades in vaults worth up to $1,000.

## Deployments

| Chain | Contract | Address |
|---|---|---|
| Robinhood Chain (4663) | NorceVaultFactory | not deployed yet |
| Robinhood Chain (4663) | NorceTreasuryFactory | not deployed yet |
| Elysium (99901) | NorceVaultFactory | not deployed yet |
| Elysium (99901) | NorceTreasuryFactory | not deployed yet |
| Elysium (99901) | RamsesSwapAdapter | not deployed yet |

## Build and test

```
cd contracts
npm install
npm run build          # compile
npm test               # unit tests
npm run test:fork      # against a local fork of Robinhood Chain mainnet (read-only)
node sim/elysium-sim.mjs   # deploy, vault, buy and sell on Elysium mainnet state in one read-only eth_call
npm run abi            # writes ../abi/*.json
```

To deploy with your own key, copy `contracts/.env.example` to `contracts/.env` and fill it in. Never commit that file. Then run:

```
npx hardhat run scripts/deploy-robinhood.js --network robinhood
npx hardhat run scripts/deploy-elysium.js --network elysium
```

## API

Norce's API uses the OpenAI chat completions format. Create a key in the [Console](https://norce-agent.netlify.app/console). Calls are paid from the same prepaid balance you top up with USDG on Robinhood Chain or USDC on Elysium.

| | |
|---|---|
| Base URL | `https://norce-agent.netlify.app/api/v1` |
| Auth | `Authorization: Bearer norce_…` |
| Chat and images | `POST /chat/completions` |
| Models and prices | `GET /models` |

```python
from openai import OpenAI

client = OpenAI(base_url="https://norce-agent.netlify.app/api/v1", api_key="norce_…")
reply = client.chat.completions.create(
    model="anthropic/claude-sonnet-5.5",
    messages=[{"role": "user", "content": "Hello"}],
)
print(reply.choices[0].message.content)
```

The full reference is on the [API page](https://norce-agent.netlify.app/developers).

## Security

Please report vulnerabilities privately through GitHub's "Report a vulnerability" on this repository's Security tab. Do not open a public issue for them.

## License

MIT
