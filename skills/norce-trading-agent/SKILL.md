---
name: norce-trading-agent
description: Build, backtest and run Norce trading agents (BTC, ETH, HYPE, stock and commodity perps, Elysium spot) through the Norce API. Use when the user wants to turn a trading idea into rules, backtest it on real hourly or 15-minute prices, launch a paper agent, or check, pause or resume their Norce agents.
---

# Norce trading agent

Norce turns a strategy written in one sentence into a trading agent that decides on every closed candle, every hour or
every 15 minutes. It trades spot on Elysium and perpetuals on Hyperliquid: crypto (BTC, ETH, HYPE and more) and stocks,
indices and commodities on Hyperliquid's XYZ dex. A perps agent can watch up to five Hyperliquid markets with the same
rules, holding one position at a time.
This skill drives it through the HTTP API at `https://norceagent.com`.

## Setup

- The user creates an API key at https://norceagent.com/console and gives it to you as `NORCE_API_KEY`.
- Send it on every call that touches their account: `Authorization: Bearer $NORCE_API_KEY`.
- Markets, backtests and the leaderboard work without a key.
- Never print the key, put it in a URL, or send it anywhere but norceagent.com.

## What you can and cannot do

| With an API key | Only the user, on norceagent.com |
|---|---|
| Backtest any strategy | Start a live agent (real money) |
| Launch, pause and resume paper agents | Resume a live agent |
| Read every agent, paper or live | Withdraw or move funds |
| Pause a live agent | |

Paper agents trade virtual money on live prices. Live agents trade the user's own vault, which only they can withdraw from.
When the user wants real money, send them to https://norceagent.com/app with the strategy sentence.

## Workflow

1. **Find the market** if the user names one loosely:
   ```
   GET /api/trading/markets
   ```
   Returns `spot` and `perps`. Market ids look like `spot:ETH`, `perp:BTC` or `perp:xyz:TSLA`.

2. **Backtest the idea** in plain English:
   ```
   POST /api/trading/backtest
   {"text": "Momentum on Tesla perps, 3x leverage, shorts allowed, 8% stop loss", "days": 30}
   ```
   - `days` is 7, 30, 90 or 180. Hyperliquid keeps about 52 days of 15-minute prices; a longer 15-minute run covers those
     days and says so in `notes`.
   - Sentences understand "every 15 minutes" (or "15m candles") and several coins ("Momentum on BTC, ETH and SOL perps").
   - The answer has `config` (the settings Norce read), `notes`, `errors` and `result`.
   - `result` gives `returnPct`, `holdPct` (simply holding), `vsHoldPct`, `maxDrawdownPct`, `winRatePct`, `trades`,
     `sharpe` and `profitFactor`.
   - To tweak a run, edit `config` and send `{"config": {...}, "days": 30}` instead of `text`.

3. **Show the user the result against holding**, including the drawdown and the number of trades. Say plainly when the
   strategy lost to holding. Past results do not predict live results.

4. **Launch a paper agent** once the user agrees:
   ```
   POST /api/agents            (key required)
   {"config": <config from the backtest>, "mode": "paper"}
   ```

5. **Watch and control it:**
   - `GET /api/agents`: all the user's agents, with mode, return, return against holding, position and last note.
   - `GET /api/agents/{id}`: one agent with its settings and log.
   - `PATCH /api/agents/{id}` with `{"action": "pause"}` or `{"action": "resume"}`. Resume works on paper agents only.
   - `GET /api/agents/leaderboard`: top public agents against holding.

## The config

| Field | Meaning |
|---|---|
| `market` | Market id, e.g. `perp:BTC` |
| `markets` | Perps only, optional: up to four more perp ids, e.g. `["perp:ETH", "perp:SOL"]`. One position at a time: when flat it opens on the first market, in order, whose rule fires, then follows only that market until it closes |
| `interval` | `"1h"` (default) or `"15m"`: decide on every closed hourly or 15-minute candle. Windows stay in hours. Stock tokens on spot are hourly only |
| `strategy` | `momentum`, `meanrev`, `rsi`, `dip`, `cross`, `dca`, `grid` (these two buy in lots, long only, one market) or `funding` (Hyperliquid perps, one market) |
| `params.window` | Hours: breakout window, average length, RSI length, slow average, time between DCA buys, the grid's recent-high window, or the hours of funding averaged |
| `params.fast` | Hours: fast average (cross) or look-back for the recent high (dip); for grid, the number of lots |
| `params.entryPct` | %: stretch under the average (meanrev), drop from the high (dip), equity per DCA buy, the grid step, or the yearly funding rate % that opens a funding trade |
| `params.oversold`, `params.overbought` | RSI levels |
| `params.trailingPct` | Trailing stop %, 0 = off |
| `positionPct` | % of equity per position (DCA and grid: the most held in the market) |
| `leverage` | 1 on spot; perps up to the market maximum |
| `allowShort` | Perps only: short on the opposite signal |
| `stopLossPct`, `takeProfitPct` | % on the position, leverage included; 0 = off |
| `maxDailyLossPct` | Pauses new trades for 24h after this fall from the day's equity high |
| `brain` | `{"model": "<model id>"}`: live agents ask this AI model before each trade and may skip it; `null` = rules only |

AI models are any chat model Norce serves (`GET /api/v1/models`). The user pays each review from their Norce balance.

## Also available as an MCP server

The same actions exist as MCP tools. Install:
```
npx -y github:norceagent/norceagent
```
with `NORCE_API_KEY` set. See https://github.com/norceagent/norceagent/tree/main/mcp.

## Rules for you

- Backtest before you launch, and show the comparison with holding.
- Launch paper agents only. Never claim an agent is live unless `mode` says so.
- Say what an agent will do in plain words before you launch it: market, entry, exit, size and leverage.
- If an answer has `errors`, fix the config or ask the user; do not launch it.
