---
name: norce-trench-agent
description: Run a Norce trench agent that trades Elysium memecoins through the Norce API. It screens trending and new tokens every minute, tests each can be sold back, checks who holds it (top 10, dev, snipers, bundlers, insiders), lets an AI model pick, and manages take profit, stop loss and trailing exits. Use when the user wants to trade or watch Elysium memecoins with an agent.
---

# Norce trench agent

A trench agent hunts new and trending memecoins on Elysium. Every minute it:

1. Reads trending and new HYPE pools (Uniswap V3, Ramses V3, Uniswap v4).
2. Screens each token with the strategy: age, market cap, liquidity, volume, swaps, sells per buy, saved wallets holding it.
3. For tokens that pass, simulates a buy and a sell back to catch honeypots, taxes and costly hooks.
4. Reads who holds the token from the chain: holders, top 10, dev, snipers, bundlers and insiders.
5. Sends the passing batch to the AI model the user chose. The model picks one token to buy, or none, with take profit
   and stop loss.
6. Manages open positions: take profit, stop loss, trailing take profit, partial take profit and maximum hold.

The API is at `https://norceagent.com`.

## Setup

- The user creates an API key at https://norceagent.com/console and gives it to you as `NORCE_API_KEY`.
- Send `Authorization: Bearer $NORCE_API_KEY` on every call.
- Never print the key, put it in a URL, or send it anywhere but norceagent.com.
- AI picks are paid from the user's Norce balance (top up on the site). The agent shows the model and cost of each pick.

## What you can and cannot do

| With an API key | Only the user, on norceagent.com |
|---|---|
| Create agents (always in paper mode) | Create and fund the vault |
| Change settings of a paper agent | Switch to confirm or live mode |
| Run now, pause, resume (paper), delete | Approve a buy in confirm mode |
| Close paper positions | Close live positions, resume a live agent |
| Read everything, paper or live | Withdraw |

Real money runs in the user's own NorceTrenchVault on Elysium. The Norce keeper can only swap HYPE for tokens and back
there, within the user's per-trade and daily limits, and only the user can withdraw. The contract is not audited.
For live trading, send the user to https://norceagent.com/trench.

## Endpoints

| Call | What it does |
|---|---|
| `GET /api/trench` | Presets, known hooks, the vault factory, the feed state and the user's agents |
| `POST /api/trench` | Create an agent (paper) |
| `GET /api/trench/{id}` | One agent: settings, candidates, AI picks, positions, log |
| `PATCH /api/trench/{id}` | An action, below |
| `DELETE /api/trench/{id}` | Delete (refused while live positions are open) |

Create:
```
POST /api/trench
{
  "kind": "trench",
  "name": "Sniper on Elysium",
  "preset": "sniper",
  "strategy": { "position_size_hype": 0.1, "max_top10_pct": 35 },
  "model": "anthropic/claude-haiku-5.5",
  "savedWallets": [{ "label": "whale", "address": "0x..." }],
  "allowedHooks": []
}
```
Only the fields you send in `strategy` change; the rest come from the preset. Models are any chat model from
`GET /api/v1/models`.

PATCH actions:
- `{"action": "run"}`: runs one minute now and returns the agent.
- `{"action": "pause"}`, `{"action": "resume"}`.
- `{"action": "settings", "strategy": {...}, "model": "...", "savedWallets": [...], "allowedHooks": [...]}`.
- `{"action": "close", "position": "<position id>"}`.
- `{"action": "learn"}`: the AI reads closed trades and writes lessons the next picks follow.
- `{"action": "reset-paper"}`: back to 10 HYPE of paper money (no open positions).

## Presets

| Preset | Enters | Size | Exits | AI |
|---|---|---|---|---|
| `sniper` | 2 signals, pool under 1h, mcap $7K to $200K | 0.25 HYPE | TP +50%, SL -25%, trailing 20% | yes, 50% |
| `dip_buy` | waits for 40% under the 24h high, pool under 24h | 0.12 HYPE | TP +30%, SL -20%, trailing 15% | yes, 60% |
| `smart_money` | a saved wallet holds it, 100+ swaps an hour | 0.25 HYPE | half at +100%, SL -25% | yes, 70% |
| `degen` | 1 signal, pool under 1h, mcap $5K to $100K | 0.12 HYPE | TP +30%, SL -15%, trailing 10% | rules only |

Signals are: trending, a new pool, and a saved wallet holding the token.

## Strategy fields

| Field | Meaning |
|---|---|
| `min_source_count` | Signals needed (1 to 3) |
| `require_saved_wallet`, `min_saved_wallet_holders` | Saved wallets that must hold it |
| `token_age_max_ms` | Oldest pool, ms (0 = any) |
| `min_mcap_usd`, `max_mcap_usd`, `min_liquidity_usd` | Size limits |
| `trending_min_volume_usd`, `trending_min_swaps`, `trending_max_sell_ratio` | Activity over the last hour |
| `max_ath_distance_pct` | Dip entry: how far under the 24h high (negative %, 0 = off) |
| `max_round_trip_loss_pct` | Most a buy-then-sell test may lose (fees, tax, hook) |
| `max_top10_pct`, `max_dev_pct`, `max_snipers_pct`, `max_bundlers_pct`, `max_insiders_pct` | Holder limits, % of supply (100 = off) |
| `min_holders` | Fewest holders (0 = off) |
| `position_size_hype`, `max_open_positions` | Size |
| `tp_percent`, `sl_percent`, `trailing_enabled`, `trailing_percent` | Exits |
| `partial_tp`, `partial_tp_at_percent`, `partial_tp_sell_percent` | Partial take profit |
| `max_hold_ms` | Close after this long (0 = never) |
| `use_llm`, `llm_min_confidence` | AI pick on or off, and the confidence it needs |

## Reading an agent

- `candidates`: each screened token with `metrics`, `route`, `safety` (sell-back test), `holders` and
  `filters.failures`, the reasons in words.
- `decisions`: AI picks with verdict, confidence, reason, risks, model and cost.
- `positions`: open and closed, with entry, exit reason and PnL in HYPE.
- `log`: everything the agent did, newest first.

## Hooks

Most new Elysium memecoins trade in Uniswap v4 pools with a hook, code that runs on every swap and can take a fee. The
agent prefers pools with no hook, and uses a hooked pool only if the user allows that hook. `GET /api/trench` lists the
known hooks with a plain note on each. Ask the user before allowing a hook.

## Rules for you

- Memecoins are high risk. Say so, and suggest small sizes.
- Report filter failures, the sell-back test and holder numbers as they are; never call a token safe.
- Never claim a buy happened unless it is in `positions` or the `log`.
- Keep the user in paper mode unless they choose live on the site themselves.
