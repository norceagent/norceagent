---
name: norce-lp-agent
description: Run a Norce LP agent through the Norce API. It follows wallets the user saves, and when enough of them add HYPE liquidity to the same Elysium memecoin pool, an AI model reviews the pool and the agent adds its own one-sided HYPE range under the price, earns swap fees, and closes by rules. Use when the user wants to provide liquidity on Elysium by following smart wallets.
---

# Norce LP agent

An LP agent copies liquidity providers the user trusts. Every minute it:

1. Reads liquidity added on Elysium (Uniswap V3, Ramses V3, Uniswap v4) by the saved wallets. Rebalances are ignored.
2. Waits until enough distinct saved wallets add HYPE to the same token inside a short window. The default is 2 wallets
   within 120 seconds, each adding at least 0.2 HYPE.
3. Screens the pool: TVL, 1h volume, market cap, fees per TVL, age, and how far the price moved since the signal.
4. Asks the AI model the user chose (on by default). The model reads the pool, its holders and the owner's lessons, then
   enters or skips and picks how deep the range goes.
5. Adds a one-sided HYPE range under the price. It earns fees while traders sell into it, and ends up holding the token
   if the price falls through the range.
6. Claims fees, and closes on rules: stop loss, take profit, trailing take profit, the price running above the range,
   too long out of range, or fees too low. A token that keeps leaving the range goes on cooldown.

The API is at `https://norceagent.com`.

## Setup

- The user creates an API key at https://norceagent.com/console and gives it to you as `NORCE_API_KEY`.
- Send `Authorization: Bearer $NORCE_API_KEY` on every call.
- Never print the key, put it in a URL, or send it anywhere but norceagent.com.
- AI decisions are paid from the user's Norce balance. If the balance runs out, the agent follows the rules and says so
  in its log.

## What you can and cannot do

| With an API key | Only the user, on norceagent.com |
|---|---|
| Create agents (always in paper mode) | Create and fund the vault |
| Change settings of a paper agent | Switch to live mode |
| Run now, pause, resume (paper), delete | Close live positions, resume a live agent |
| Close paper positions | Withdraw |
| Read everything, paper or live | |

Real money runs in the user's own NorceTrenchVault on Elysium. The keeper may only add and remove one-sided HYPE
liquidity and sell tokens back for HYPE within the user's limits; only the user can withdraw. The contract is not audited.
For live mode, send the user to https://norceagent.com/trench.

## Endpoints

| Call | What it does |
|---|---|
| `GET /api/trench` | Defaults (`lpDefaults`), known hooks and the user's agents |
| `POST /api/trench` | Create an agent (paper) |
| `GET /api/trench/{id}` | One agent: settings, wallet signals, AI decisions, LP positions, log |
| `PATCH /api/trench/{id}` | `run`, `pause`, `resume`, `settings`, `close`, `learn`, `reset-paper` |
| `DELETE /api/trench/{id}` | Delete (refused while live positions are open) |

Create:
```
POST /api/trench
{
  "kind": "lp",
  "name": "Follow LP whales",
  "savedWallets": [
    { "label": "lp-whale-1", "address": "0x..." },
    { "label": "lp-whale-2", "address": "0x..." }
  ],
  "lp": { "walletThreshold": 2, "deployHype": 0.5, "maxDeployHype": 2 },
  "model": "anthropic/claude-haiku-5.5"
}
```
At least one saved wallet is required. Only the `lp` fields you send change; the rest come from `lpDefaults`.

Change settings: `{"action": "settings", "lp": {...}, "model": "...", "savedWallets": [...]}`.
Close: `{"action": "close", "position": "<position id>"}`.

## Settings (`lp`)

| Field | Default | Meaning |
|---|---|---|
| `walletThreshold`, `walletWindowSec`, `minDepositHype` | 2, 120, 0.2 | Wallets that must add liquidity, inside the window, each at least this much HYPE |
| `maxEntryPriceMovePct` | 5 | Skip if the price moved more since the signal |
| `maxPositions` | 3 | Open positions at most |
| `deployHype`, `maxDeployHype`, `positionSizePct`, `gasReserveHype` | 1, 20, 0.35, 0.05 | Size: a share of the balance, kept between the two, leaving gas |
| `minTvlUsd`, `maxTvlUsd`, `minVolume1hUsd`, `minMcapUsd`, `maxMcapUsd`, `minFeeTvlPct1h` | | Pool screen |
| `minDepthPct`, `maxDepthPct` | 30, 50 | How far under the price the HYPE range reaches |
| `stopLossPct`, `takeProfitPct` | -50, 5 | Close on value change |
| `trailingTakeProfit`, `trailingTriggerPct`, `trailingDropPct` | on, 3, 1.5 | Trailing take profit |
| `outOfRangePctToClose`, `outOfRangeWaitMinutes` | 10, 30 | Close when the price runs above the range |
| `oorCooldownTriggerCount`, `oorCooldownHours` | 3, 12 | Cooldown for a token that keeps leaving the range |
| `minFeePerTvl24hPct` | 7 | Close when daily fees fall under this share |
| `minClaimUsd` | 5 | Claim fees from this amount |
| `useAi`, `aiMinConfidence` | on, 60 | AI decides each entry and the depth |

## Reading an agent

- `lpSignals`: liquidity adds by saved wallets, grouped by token, with status: `new`, `screening`, `entered`,
  `rejected` or `cooldown`, and a note.
- `decisions`: the AI's ENTER or SKIP with confidence, depth, reason, risks, model and cost.
- `lpPositions`: range, deposit, fees, value, PnL, time out of range, exit reason.
- `log`: everything the agent did, newest first.

## Rules for you

- One-sided liquidity can turn into the token if the price falls. Explain this before the user starts.
- Help the user choose wallets to follow, but never invent wallet addresses.
- Never claim a position opened unless it is in `lpPositions` or the `log`.
- Keep the user in paper mode unless they choose live on the site themselves.
