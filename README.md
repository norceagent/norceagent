<h1 align="center">Norce</h1>

<p align="center"><b>Rules in a sentence. Limits in a contract.</b></p>

<p align="center">
A no-code trading agent on Robinhood Chain. You write the strategy in plain English;<br>
the agent trades it every hour from a vault that only you can withdraw from.
</p>

<p align="center">
<a href="https://norce-agent.netlify.app">Website</a> ·
<a href="https://norce-agent.netlify.app/app/paper/build">Build an agent</a> ·
<a href="https://norce-agent.netlify.app/docs">Docs</a> ·
<a href="#the-norce-api">API</a> ·
<a href="#eight-checks-on-every-swap">The checks</a> ·
<a href="#verify-it-yourself">Verify it yourself</a>
</p>

<p align="center">
<a href="https://github.com/norceagent/norceagent/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/norceagent/norceagent/actions/workflows/ci.yml/badge.svg"></a>
<img alt="License MIT" src="https://img.shields.io/badge/license-MIT-e8a54b">
<img alt="Solidity 0.8.24" src="https://img.shields.io/badge/solidity-0.8.24-363636">
<img alt="Robinhood Chain 4663" src="https://img.shields.io/badge/Robinhood%20Chain-4663-1f1c18">
<img alt="Audit: not yet" src="https://img.shields.io/badge/audit-not%20yet-a89f91">
</p>

<p align="center">
<a href="https://codespaces.new/norceagent/norceagent"><img alt="Open in GitHub Codespaces" src="https://github.com/codespaces/badge.svg"></a>
</p>

<p align="center"><img src="assets/banner.png" alt="Norce: you write the rule, the agent decides each hour, the vault checks every swap" width="100%"></p>

> [!IMPORTANT]
> **Beta.** The contracts have not had an independent security review yet. Until they do, the agent stops trading in any vault worth more than **$1,000**, and the factory deploys every vault with a $1,000 daily swap limit. Owners can always withdraw. Swaps on a blockchain cannot be undone, so start small.

<details>
<summary><b>Contents</b></summary>

- [Why a vault](#why-a-vault)
- [Who can do what](#who-can-do-what)
- [The life of one trade](#the-life-of-one-trade)
- [Eight checks on every swap](#eight-checks-on-every-swap)
- [What the app does](#what-the-app-does)
- [Screenshots](#screenshots)
- [Markets and price feeds](#markets-and-price-feeds)
- [Deployments](#deployments)
- [Verify it yourself](#verify-it-yourself)
- [Quick start](#quick-start)
- [Deploy your own factory](#deploy-your-own-factory)
- [The Norce API](#the-norce-api)
- [Repository map](#repository-map)
- [Roadmap](#roadmap)
- [FAQ](#faq)
- [Security](#security)
- [License](#license)

</details>

## Why a vault

A trading agent has to sign trades while you sleep. The usual ways to let it do that both hand it too much:

| | Give the bot your private key | Deposit on a platform | **Norce vault** |
|---|---|---|---|
| Who holds the funds | Whoever has the key | The platform | **A contract only you can withdraw from** |
| What the bot can buy | Anything, anywhere | Whatever the platform lists | **A fixed list of tokens, each through one pinned pool** |
| Price it accepts | Whatever it signs | The platform's fill | **Never worse than Chainlink minus your slippage limit** |
| How much per day | Everything | Platform limits | **A USD cap per rolling 24 hours** |
| Turning it off | Move the funds in time | Ask the platform | **Pause, or revoke the agent, in one transaction** |
| Who enforces it | The bot's own code | The platform's terms | **The contract, on every call** |

The strategy itself stays off-chain, where it is cheap to change and to backtest. The contract does not judge whether a trade is a good idea. It decides whether the trade is **allowed**.

## Who can do what

Each user deploys one `NorceVault` through the `NorceVaultFactory`. The **owner** is your wallet, or a contract wallet such as a Safe. The **keeper** is the Norce agent's signing key. The **admin** is the factory's deployer.

| Action | Owner | Keeper | Factory admin | Anyone else |
|---|:---:|:---:|:---:|:---:|
| Withdraw any token, any time (also while paused) | ✅ | ❌ | ❌ | ❌ |
| Pause or unpause the vault | ✅ | ❌ | ❌ | ❌ |
| Replace or remove the keeper | ✅ | ❌ | ❌ | ❌ |
| Set slippage (max 5%) and the daily USD limit | ✅ | ❌ | ❌ | ❌ |
| Stop a token from being traded | ✅ | ❌ | ❌ | ❌ |
| Add a new token, pool or router | ❌ | ❌ | ❌ | ❌ |
| Swap stablecoin ⇄ a listed token, inside the limits | ❌ | ✅ | ❌ | ❌ |
| Move idle USDG into the yield vault and back | ✅ (out) | ✅ | ❌ | ❌ |
| Set the beta cap that stops the keeper in large vaults | ❌ | ❌ | ✅ | ❌ |
| Choose the keeper that *new* vaults start with | ❌ | ❌ | ✅ | ❌ |
| Give up the admin role for good (`transferAdmin(0)`) | ❌ | ❌ | ✅ | ❌ |

Nobody can add tokens after deployment: the list, the price feeds, the pool for each token, the router and the yield vault are fixed when the factory is deployed. The vault has no proxy and no upgrade path, and the contract takes no fee.

## The life of one trade

```mermaid
sequenceDiagram
    autonumber
    participant S as Strategy (off-chain)
    participant K as Keeper
    participant AI as AI review (optional)
    participant V as NorceVault
    participant O as Chainlink feeds
    participant U as Uniswap V3 pool
    S->>K: hourly close: signal to buy NVDA with 40% of equity
    K->>AI: order, market and equity
    AI-->>K: go, or skip this hour (the reason is logged)
    K->>V: swap(USDG, NVDA, amount, floor, reasonHash)
    V->>O: USDG/USD and NVDA/USD, fresh?
    O-->>V: prices
    V->>V: limits, caps, minimum out
    V->>U: exactInputSingle through the pinned pool
    U-->>V: NVDA
    V->>V: compare balances before and after
    V-->>K: Swapped event, tagged with reasonHash
```

`reasonHash` is the keccak256 of the decision-log entry that explains the trade, so every on-chain swap points to the reason the agent gave for it. AI review is only ever asked before *opening* a position. Exits and stop losses always run.

## Eight checks on every swap

Each check is in [`NorceVault.swap`](contracts/contracts/NorceVault.sol). If one fails, the whole transaction reverts and nothing moves.

| # | Check | Reverts with |
|---|---|---|
| 1 | The caller is the vault's keeper, and the vault is not paused | `NotOperator`, `IsPaused` |
| 2 | Exactly one side is the stablecoin, and the token is listed and enabled | `PairNotAllowed`, `TokenNotAllowed` |
| 3 | The swap goes through the one pool pinned for that token (fixed router and fee tier) | built in |
| 4 | Both prices are positive and younger than the feed's staleness limit | `BadOraclePrice`, `StaleOraclePrice` |
| 5 | The vault's total value is under the factory's beta cap | `AboveBetaCap` |
| 6 | The swap fits in what is left of the rolling 24-hour USD limit | `DailyLimitExceeded` |
| 7 | The output is at least the oracle value minus the slippage limit (or the keeper's own floor, if higher) | `InsufficientOutput` |
| 8 | The vault's own balances moved by exactly the amounts claimed | `BadBalanceChange` |

The keeper cannot lower the minimum in check 7: the vault computes it from Chainlink and only accepts a *higher* floor from the keeper. Stock tokens only trade while their feed is fresh, which in practice means US market days.

## What the app does

The website and the keeper are not in this repository; this is what they do with the contracts.

```mermaid
flowchart LR
    A["You write a sentence<br/>RSI reversal on NVDA, 40% per trade, 8% stop"] --> B["Builder turns it into settings<br/>every word is editable"]
    B --> C["Backtest on real hourly prices<br/>7, 30, 90 or 180 days"]
    C --> D{"Run it"}
    D -->|paper| E["$10,000 of virtual money<br/>leaderboard vs. just holding"]
    D -->|live spot| F["Your NorceVault<br/>on Robinhood Chain"]
    D -->|live perps| G["Your own Hyperliquid account<br/>approved agent key, no withdrawals"]
```

- **Five strategies:** Momentum, Mean reversion, RSI reversal, Buy the dip and MA crossover, each with position size, stop loss, profit target, trailing stop and a daily loss pause.
- **Strategy showdown:** under every backtest, all five strategies at a faster, the default and a slower speed, replayed on the same market and period with your sizing and risk rules. "Steady" marks the ones that traded and beat just holding in both halves of the period.
- **Share an agent** as a link. The settings ride in the URL; nothing is stored.
- **AI copilot and AI review** with any of the models in the catalog, paid per message at the maker's list price.
- **Paper, live spot and live perps** from the same builder.

## Screenshots

| Home | Builder |
|---|---|
| <img src="assets/home.png" alt="Norce home page" width="100%"> | <img src="assets/builder.png" alt="Agent builder with a 30-day backtest" width="100%"> |

<p align="center"><img src="assets/showdown.png" alt="Other strategies, same market: every strategy at three speeds, ranked" width="85%"></p>

## Markets and price feeds

Every token the vault can trade on Robinhood Chain, against **USDG**. Read from [`contracts/config/robinhood.json`](contracts/config/robinhood.json); every address was checked on chain.

| Token | Name | Token address | Chainlink feed | Pool fee | Stale after |
|---|---|---|---|---:|---:|
| **USDG** | Stablecoin | [`0x5fc5…d168`](https://robinhoodchain.blockscout.com/address/0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168) | [`0x61B7…9aD2`](https://robinhoodchain.blockscout.com/address/0x61B7e5650328764B076A108EFF5fa7282a1B9aD2) | – | 27 h |
| **ETH** | Wrapped Ether | [`0x0bd7…ad73`](https://robinhoodchain.blockscout.com/address/0x0bd7d308f8e1639fab988df18a8011f41eacad73) | [`0x78F3…d3A9`](https://robinhoodchain.blockscout.com/address/0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9) | 0.01% | 25 h |
| **BTC** | Coinbase Wrapped BTC | [`0xcec1…0be4`](https://robinhoodchain.blockscout.com/address/0xcec185eb182c47d1ba1efc84e6959e18cd620be4) | [`0x0009…a21a`](https://robinhoodchain.blockscout.com/address/0x0009cD492adf8167f9eEBf1293556A673530a21a) | 0.05% | 25 h |
| **AAPL** | Apple (stock token) | [`0xaf3d…93f9`](https://robinhoodchain.blockscout.com/address/0xaf3d76f1834a1d425780943c99ea8a608f8a93f9) | [`0x6B22…2cD0`](https://robinhoodchain.blockscout.com/address/0x6B22A786bAa607d76728168703a39Ea9C99f2cD0) | 0.05% | 25 h |
| **NVDA** | NVIDIA (stock token) | [`0xd060…9eec`](https://robinhoodchain.blockscout.com/address/0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec) | [`0x379E…9F15`](https://robinhoodchain.blockscout.com/address/0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15) | 0.05% | 25 h |
| **TSLA** | Tesla (stock token) | [`0x322f…3b2d`](https://robinhoodchain.blockscout.com/address/0x322f0929c4625ed5bad873c95208d54e1c003b2d) | [`0x4A11…7C38`](https://robinhoodchain.blockscout.com/address/0x4A1166a659A55625345e9515b32adECea5547C38) | 0.3% | 25 h |
| **MSFT** | Microsoft (stock token) | [`0xe932…2e74`](https://robinhoodchain.blockscout.com/address/0xe93237c50d904957cf27e7b1133b510c669c2e74) | [`0x45C3…Af2E`](https://robinhoodchain.blockscout.com/address/0x45C3C877C15E6BA2EBB19eA114Ea508d14C1Af2E) | 0.3% | 25 h |
| **AMZN** | Amazon (stock token) | [`0x12f1…bf54`](https://robinhoodchain.blockscout.com/address/0x12f190a9f9d7d37a250758b26824b97ce941bf54) | [`0xD5a1…651C`](https://robinhoodchain.blockscout.com/address/0xD5a1508ceD74c084eBf3cBe853e2C968fB2a651C) | 0.3% | 25 h |
| **GOOGL** | Alphabet (stock token) | [`0x2e08…4fe3`](https://robinhoodchain.blockscout.com/address/0x2e0847e8910a9732eb3fb1bb4b70a580adad4fe3) | [`0xF6f3…638b`](https://robinhoodchain.blockscout.com/address/0xF6f373a037c30F0e5010d854385cA89185AE638b) | 0.05% | 25 h |
| **META** | Meta (stock token) | [`0xc0d6…2f35`](https://robinhoodchain.blockscout.com/address/0xc0d6457c16cc70d6790dd43521c899c87ce02f35) | [`0x7C38…71b1`](https://robinhoodchain.blockscout.com/address/0x7C38C00C30BEe9378381E7B6135d7283356D71b1) | 0.3% | 25 h |
| **SPY** | S&P 500 ETF (stock token) | [`0x117c…4c0c`](https://robinhoodchain.blockscout.com/address/0x117cc2133c37b721f49de2a7a74833232b3b4c0c) | [`0x3197…9f6A`](https://robinhoodchain.blockscout.com/address/0x319724394D3A0e3669269846abE664Cd621f9f6A) | 0.05% | 25 h |
| **QQQ** | Nasdaq-100 ETF (stock token) | [`0xd5f3…de68`](https://robinhoodchain.blockscout.com/address/0xd5f3879160bc7c32ebb4dc785f8a4f505888de68) | [`0x8090…C2ae`](https://robinhoodchain.blockscout.com/address/0x80901d846d5D7B030F26B480776EE3b29374C2ae) | 0.05% | 25 h |
| **COIN** | Coinbase (stock token) | [`0x6330…450b`](https://robinhoodchain.blockscout.com/address/0x6330d8c3178a418788df01a47479c0ce7ccf450b) | [`0xA3a4…8Ef2`](https://robinhoodchain.blockscout.com/address/0xA3a468A452940B7D6b69991207B508c609a98Ef2) | 0.05% | 25 h |

Idle USDG can be parked in the [Steakhouse USDG (Morpho Vault V2)](https://robinhoodchain.blockscout.com/address/0xBeEff033F34C046626B8D0A041844C5d1A5409dd) vault, an ERC-4626 vault the keeper can supply to and redeem from; its shares stay in your vault.

## Deployments

| Chain | Contract | Address |
|---|---|---|
| Robinhood Chain (4663) | NorceVaultFactory | not deployed yet |

## Verify it yourself

You do not have to trust this README.

1. **Read the rules in the source.** [`NorceVault.sol`](contracts/contracts/NorceVault.sol) is one file of about 370 lines with no inheritance beyond OpenZeppelin's `ReentrancyGuard`. Search it for `onlyOperator`: three functions, all of them swaps or yield moves.
2. **Run the tests.** `npm test` runs the unit tests against mock tokens, feeds and router. `npm run test:fork` runs the same flows against a local copy of Robinhood Chain mainnet with the real Chainlink feeds, Uniswap pools and Morpho vault.
3. **Read your vault on the explorer.** Once deployed, open your vault on Blockscout and call `owner()`, `operator()`, `paused()`, `maxSlippageBps()`, `remainingDailyUsd()`, `totalValueUsd()` and `tokenConfig(token)`.
4. **Match trades to reasons.** Every `Swapped` event carries the `reasonHash` of the agent's log entry for it.

What the tests cover:

| Unit tests (`test/NorceVault.test.js`) | Fork tests on mainnet state (`test/fork.test.js`) |
|---|---|
| Buys at a fair price through the pinned pool and checks balances | Reads every Chainlink feed through the vault |
| Enforces the oracle minimum even if the keeper asks for less | Buys and sells ETH through the real pool within 1% of Chainlink |
| Only allows stablecoin pairs and listed tokens | Buys a stock token (AAPL) when its feed is fresh |
| Rejects stale or broken prices | Parks USDG in the Morpho Steakhouse vault and redeems it |
| Caps total swap value per rolling 24 hours | Stops the agent above the $1,000 beta cap; the owner still withdraws |
| Stops the agent above the beta cap, never the owner | |
| Owner withdraws anything, even while paused; nobody else can | |
| Only the keeper trades; the owner can revoke it or disable a token | |
| Caps slippage at 5%, one vault per owner, admin powers limited | |

## Quick start

**In the browser:** press **Open in GitHub Codespaces** above. The container installs Node.js 22 and the dependencies and compiles the contracts. Then run `npm test` in `contracts/`.

**On your computer** (Node.js 22 or newer):

```bash
git clone https://github.com/norceagent/norceagent.git norce
cd norce/contracts
npm ci
npm run build          # compile
npm test               # unit tests
npm run test:fork      # against a local fork of Robinhood Chain mainnet (read-only)
npm run abi            # writes ../abi/*.json
```

## Deploy your own factory

Copy `contracts/.env.example` to `contracts/.env` and fill it in with your own keys. Never commit that file.

| Variable | Meaning |
|---|---|
| `ROBINHOOD_DEPLOYER_KEY` | Deploys the factory and becomes its admin. Needs a little ETH on Robinhood Chain for gas |
| `KEEPER_ADDRESS` | The keeper that new vaults start with |
| `ROBINHOOD_RPC_URL` | Optional. Your own RPC; the default is a public endpoint |

```bash
npx hardhat run scripts/deploy-robinhood.js --network robinhood
```

The script deploys `NorceVaultFactory` with the tokens, feeds, pools and limits from `config/robinhood.json`, reads them back to check them and writes the address to `deployments/robinhood.json`.

## The Norce API

Norce's API uses the OpenAI chat completions format. Create a key in the [Console](https://norce-agent.netlify.app/console). Calls are paid from the same prepaid balance you top up with USDG on Robinhood Chain.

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

## Repository map

| Path | What it holds |
|---|---|
| `contracts/contracts/` | `NorceVault` and `NorceVaultFactory` |
| `contracts/config/` | The tokens, price feeds, pools and router on each supported chain, all checked on chain |
| `contracts/scripts/` | Deploy scripts and the ABI export |
| `contracts/test/` | Unit tests and tests against a local fork of mainnet |
| `abi/` | The contract ABIs as JSON |
| `deployments/` | Deployed addresses for each supported chain |
| `assets/` | Images for this README |
| `.devcontainer/`, `.github/` | Codespaces setup and CI |

The website, the keeper and the agent's server code are not in this repository.

## Roadmap

- [x] Vault and factory with fixed tokens, pinned pools, Chainlink minimums and a daily USD limit
- [x] Unit tests and fork tests on Robinhood Chain mainnet state
- [ ] Deploy the factory on Robinhood Chain and publish verified source on Blockscout
- [ ] Independent security review
- [ ] Raise or remove the $1,000 beta cap after the review

## FAQ

<details>
<summary><b>Can Norce take my funds?</b></summary>

No. Only the vault's owner can call `withdraw`. The keeper can only swap between USDG and listed tokens, or move USDG into the fixed yield vault, and every result stays in your vault. The factory admin has no function that touches a vault's funds.
</details>

<details>
<summary><b>What if Norce goes offline?</b></summary>

Nothing trades, and nothing is stuck. You can withdraw, pause or replace the keeper directly on the contract from any wallet or block explorer.
</details>

<details>
<summary><b>Can the keeper trade a token I did not choose?</b></summary>

Only tokens fixed at deployment can be traded, each through one pool. You can switch any of them off with `disableToken`, and nobody can switch one back on or add a new one.
</details>

<details>
<summary><b>What happens when a stock's market is closed?</b></summary>

Its Chainlink feed stops updating, so after the staleness limit swaps in that token revert with `StaleOraclePrice`. The vault's value skips prices it cannot trust instead of guessing.
</details>

<details>
<summary><b>Does the vault take a fee?</b></summary>

No. The contract has no fee logic. You pay network gas for your own transactions, and the keeper pays gas for the swaps it sends.
</details>

<details>
<summary><b>Why is there a beta cap?</b></summary>

Because the contracts are not audited yet. Above the cap the keeper stops, so a bug cannot cost more than a small vault holds. The owner is never stopped.
</details>

## Security

Please report vulnerabilities privately through **Report a vulnerability** on this repository's [Security tab](https://github.com/norceagent/norceagent/security). Do not open a public issue for them. See [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
