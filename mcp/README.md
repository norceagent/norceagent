# Norce MCP server

Use Norce from Claude, Cursor or any MCP app: ask any Norce AI model at its list price, make pictures, find markets, backtest a strategy written in one sentence, launch a paper agent, and check or pause your agents without leaving the chat.

## Install

Create an API key at [norceagent.com/console](https://norceagent.com/console), then add the server.

**Claude Desktop, Cursor and other MCP apps** (`claude_desktop_config.json`, `.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "norce": {
      "command": "npx",
      "args": ["-y", "github:norceagent/norceagent"],
      "env": { "NORCE_API_KEY": "norce_…" }
    }
  }
}
```

**Claude Code:**

```
claude mcp add norce -e NORCE_API_KEY=norce_… -- npx -y github:norceagent/norceagent
```

Node 18 or later. No dependencies. The model list, markets, backtests and the leaderboard work without a key.

Optional: set `NORCE_MAX_USD` (for example `0.05`) and the server refuses any single answer whose worst case would cost more.

## Tools

| Tool | What it does | Key |
|---|---|---|
| `norce_models` | Every Norce AI model with its list price per 1M tokens | |
| `norce_ask` | Ask any model; the answer comes with what it cost next to the list price | yes |
| `norce_image` | A picture from an image model, with its cost | yes |
| `norce_markets` | Spot on Elysium, crypto perps and stock, index and commodity perps on Hyperliquid, with the ids strategies use | |
| `norce_backtest` | A strategy in one sentence (or a config), backtested on real hourly or 15-minute prices against holding | |
| `norce_launch_paper_agent` | Starts a paper agent with virtual money on your account | yes |
| `norce_my_agents` | Your agents: mode, return, return against holding, open position, last note | yes |
| `norce_agent` | One agent's settings, results and recent log | |
| `norce_pause_agent` | Stops new trades; an open position stays open | yes |
| `norce_resume_agent` | Resumes a paper agent | yes |
| `norce_leaderboard` | Top public agents against holding | |

## Models and privacy

Norce charges each maker's list price with no markup; wallets holding 1,000,000 $NORCE pay half, and the answer shows the discount. Answers are paid from your Norce balance, or per message from your wallet if you turned that on in the Console. The model's provider receives your question only: Norce removes your wallet, IP and device and sends it under its own key.

## Safety

The server never starts or resumes a live agent. Real money starts and restarts only on norceagent.com, where you sign with your own wallet. An API key can pause a live agent but cannot restart it, withdraw, or move funds. Revoke a key in the Console at any time.

Past results on historical prices do not predict live results.
