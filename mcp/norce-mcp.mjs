#!/usr/bin/env node
// Norce MCP server: lets Claude, Cursor and other MCP apps find markets, backtest a strategy written in plain English,
// launch paper agents and watch or pause your agents on norceagent.com. No dependencies; speaks MCP over stdio.
//
//   NORCE_API_KEY  a key from norceagent.com/console (needed for your own agents; markets and backtests work without it)
//   NORCE_URL      defaults to https://norceagent.com
//
// It never starts a live agent and never resumes one: real money starts and restarts only on norceagent.com.
import { createInterface } from "node:readline";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const VERSION = "1.0.0";
const PROTOCOL = "2025-06-18";

const base = () => (process.env.NORCE_URL || "https://norceagent.com").replace(/\/+$/, "");
const key = () => (process.env.NORCE_API_KEY || "").trim();

async function api(path, { method = "GET", body, auth = false } = {}) {
  if (auth && !key()) throw new Error("Set NORCE_API_KEY to a key from norceagent.com/console to use your own agents.");
  const headers = { accept: "application/json" };
  if (body) headers["content-type"] = "application/json";
  if (key()) headers.authorization = `Bearer ${key()}`;
  const res = await fetch(base() + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Norce answered ${res.status}.`);
  return data;
}

const kindOf = (m) => (m.venue === "perp" ? (m.stock ? "stock_perp" : "crypto_perp") : "spot");
const marketRow = (m) => ({ id: m.id, symbol: m.symbol, name: m.name, kind: kindOf(m), maxLeverage: m.venue === "perp" ? m.maxLeverage : 1 });
const round = (n, d = 2) => (typeof n === "number" && Number.isFinite(n) ? Number(n.toFixed(d)) : n);

function summary(r) {
  if (!r) return null;
  return {
    from: new Date(r.from).toISOString(), to: new Date(r.to).toISOString(),
    returnPct: round(r.returnPct), holdPct: round(r.holdPct), vsHoldPct: round(r.vsHoldPct),
    maxDrawdownPct: round(r.maxDrawdownPct), winRatePct: round(r.winRatePct), trades: r.trades,
    sharpe: round(r.sharpe), profitFactor: round(r.profitFactor), avgHoldHours: round(r.avgHoldHours, 1),
    bestTradePct: round(r.bestTradePct), worstTradePct: round(r.worstTradePct), timeInMarketPct: round(r.timeInMarketPct, 1),
    startEquity: r.startEquity, finalEquity: round(r.finalEquity),
  };
}

function agentRow(a, logs = 0) {
  return {
    id: a.id, name: a.name, market: a.config?.market, strategy: a.config?.strategy, mode: a.mode, active: a.active,
    equity: round(a.equity), returnPct: round(a.returnPct), holdPct: round(a.holdPct), vsHoldPct: round(a.vsHoldPct),
    position: a.position ? { ...a.position, entry: round(a.position.entry, 6), sizeUsd: round(a.position.sizeUsd), pnlPct: round(a.position.pnlPct) } : null,
    trades: a.trades, winRatePct: round(a.winRatePct), lastNote: a.lastNote ?? null,
    lastRun: a.lastRun ? new Date(a.lastRun).toISOString() : null,
    url: `${base()}/portfolio`,
    ...(logs ? { config: a.config, log: (a.log ?? []).slice(0, logs).map((l) => ({ at: new Date(l.t).toISOString(), action: l.action, price: l.price, reason: l.reason, pnlUsd: round(l.pnlUsd) })) } : {}),
  };
}

const DAYS = [7, 30, 90, 180];

export const TOOLS = [
  {
    name: "norce_markets",
    description: "List the markets a Norce agent can trade: spot on Elysium, crypto perpetuals on Hyperliquid, and stock, index and commodity perpetuals on Hyperliquid's XYZ dex. Use the id in strategies (for example perp:BTC or perp:xyz:TSLA).",
    inputSchema: { type: "object", properties: {
      query: { type: "string", description: "Filter by symbol or name, e.g. 'tesla' or 'ETH'." },
      kind: { type: "string", enum: ["spot", "crypto_perp", "stock_perp"], description: "Only this kind of market." },
      limit: { type: "number", description: "Most rows to return (default 50, max 200)." },
    } },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run({ query = "", kind, limit = 50 }) {
      const { spot = [], perps = [] } = await api("/api/trading/markets");
      const q = String(query).toLowerCase();
      const rows = [...spot, ...perps].map(marketRow).filter((m) => (!kind || m.kind === kind) && (!q || `${m.symbol} ${m.name} ${m.id}`.toLowerCase().includes(q)));
      return { total: rows.length, markets: rows.slice(0, Math.min(Math.max(1, Number(limit) || 50), 200)) };
    },
  },
  {
    name: "norce_backtest",
    description: "Backtest a trading strategy on real hourly prices. Describe it in one sentence (e.g. 'Momentum on Tesla perps, 3x leverage, shorts allowed, 8% stop loss') or pass a config from an earlier answer. Returns the settings Norce read, notes, and the result against simply holding.",
    inputSchema: { type: "object", properties: {
      strategy: { type: "string", description: "The strategy in plain English." },
      config: { type: "object", description: "A config object returned by an earlier norce_backtest call, to replay or tweak." },
      days: { type: "number", enum: DAYS, description: "Look-back window in days (default 30)." },
    } },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run({ strategy, config, days = 30 }) {
      if (!strategy && !config) throw new Error("Give a strategy sentence or a config.");
      const r = await api("/api/trading/backtest", { method: "POST", body: { text: strategy, config, days: DAYS.includes(Number(days)) ? Number(days) : 30 } });
      return { config: r.config, notes: r.notes ?? [], errors: r.errors ?? [], days: r.days, priceSource: r.source ?? null, result: summary(r.result), disclaimer: "Past results on historical prices do not predict live results." };
    },
  },
  {
    name: "norce_launch_paper_agent",
    description: "Launch a paper-trading agent (virtual money, no real funds) on your Norce account from a strategy sentence or config. It runs on live hourly prices and shows up on norceagent.com. Live agents can only be started on the site. Needs NORCE_API_KEY.",
    inputSchema: { type: "object", properties: {
      strategy: { type: "string", description: "The strategy in plain English." },
      config: { type: "object", description: "A config returned by norce_backtest." },
      name: { type: "string", description: "Optional agent name." },
    } },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async run({ strategy, config, name }) {
      if (!key()) throw new Error("Set NORCE_API_KEY to a key from norceagent.com/console to launch agents.");
      let cfg = config;
      if (!cfg) {
        if (!strategy) throw new Error("Give a strategy sentence or a config.");
        const r = await api("/api/trading/backtest", { method: "POST", body: { text: strategy, days: 30 } });
        if (r.errors?.length) return { launched: false, errors: r.errors, notes: r.notes ?? [] };
        cfg = r.config;
      }
      if (name) cfg = { ...cfg, name: String(name).slice(0, 60) };
      const { agent } = await api("/api/agents", { method: "POST", auth: true, body: { config: cfg, mode: "paper" } });
      return { launched: true, agent: agentRow(agent) };
    },
  },
  {
    name: "norce_my_agents",
    description: "List your Norce agents (paper and live) with mode, return, return against holding, open position and last note. Needs NORCE_API_KEY.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run() {
      const { agents = [] } = await api("/api/agents", { auth: true });
      return { agents: agents.map((a) => agentRow(a)) };
    },
  },
  {
    name: "norce_agent",
    description: "Details of one Norce agent: its settings, position, results and the most recent log entries (trades, skips and notes).",
    inputSchema: { type: "object", required: ["id"], properties: {
      id: { type: "string", description: "Agent id." },
      logs: { type: "number", description: "How many recent log entries (default 20, max 150)." },
    } },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run({ id, logs = 20 }) {
      const { agent } = await api(`/api/agents/${encodeURIComponent(id)}`);
      return agentRow(agent, Math.min(Math.max(1, Number(logs) || 20), 150));
    },
  },
  {
    name: "norce_pause_agent",
    description: "Pause one of your agents so it opens no new trades. An open position stays open; close it on norceagent.com if you want out. Needs NORCE_API_KEY.",
    inputSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async run({ id }) {
      const { agent } = await api(`/api/agents/${encodeURIComponent(id)}`, { method: "PATCH", auth: true, body: { action: "pause" } });
      return agentRow(agent);
    },
  },
  {
    name: "norce_resume_agent",
    description: "Resume a paused paper agent. Live agents (real funds) can only be resumed on norceagent.com. Needs NORCE_API_KEY.",
    inputSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async run({ id }) {
      const { agent } = await api(`/api/agents/${encodeURIComponent(id)}`, { method: "PATCH", auth: true, body: { action: "resume" } });
      return agentRow(agent);
    },
  },
  {
    name: "norce_leaderboard",
    description: "The top public Norce agents ranked by return against simply holding the same market since they started.",
    inputSchema: { type: "object", properties: { limit: { type: "number", description: "Rows (default 10, max 50)." } } },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run({ limit = 10 }) {
      const { agents = [], total } = await api("/api/agents/leaderboard");
      return { total, agents: agents.slice(0, Math.min(Math.max(1, Number(limit) || 10), 50)).map((a) => { const { url, ...r } = agentRow(a); return r; }) };
    },
  },
];

/** Answers one JSON-RPC message; returns the reply, or null for notifications. */
export async function handle(msg) {
  const { id, method, params = {} } = msg ?? {};
  const reply = (result) => (id === undefined ? null : { jsonrpc: "2.0", id, result });
  const fail = (code, message) => (id === undefined ? null : { jsonrpc: "2.0", id, error: { code, message } });
  switch (method) {
    case "initialize":
      return reply({
        protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "norce", title: "Norce", version: VERSION },
        instructions: "Norce turns a one-sentence trading strategy into an agent. Use norce_markets to find market ids, norce_backtest before suggesting a strategy, and norce_launch_paper_agent to try it with virtual money. Live trading is started only by the user on norceagent.com.",
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS.map(({ run, ...t }) => t) });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) return fail(-32602, `Unknown tool: ${params.name}`);
      try {
        const out = await tool.run(params.arguments ?? {});
        return reply({ content: [{ type: "text", text: JSON.stringify(out, null, 2) }], structuredContent: out, isError: false });
      } catch (e) {
        return reply({ content: [{ type: "text", text: e.message || String(e) }], isError: true });
      }
    }
    default:
      if (typeof method === "string" && method.startsWith("notifications/")) return null;
      return fail(-32601, `Method not found: ${method}`);
  }
}

function main() {
  const send = (m) => m && process.stdout.write(JSON.stringify(m) + "\n");
  const rl = createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); }
    if (Array.isArray(msg)) { const out = (await Promise.all(msg.map(handle))).filter(Boolean); if (out.length) send(out); return; }
    send(await handle(msg));
  });
}

const entry = (() => { try { return pathToFileURL(realpathSync(process.argv[1] ?? "")).href; } catch { return ""; } })();
if (entry === pathToFileURL(realpathSync(new URL(import.meta.url))).href) main();
