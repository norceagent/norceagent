import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { handle, TOOLS } from "./norce-mcp.mjs";

const calls = [];
function mockFetch(routes) {
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url, init });
    const path = new URL(url).pathname;
    const hit = routes[`${init.method ?? "GET"} ${path}`];
    if (!hit) return new Response(JSON.stringify({ error: "nope" }), { status: 404 });
    const [status, body] = typeof hit === "function" ? hit(init) : hit;
    return new Response(JSON.stringify(body), { status });
  };
}
const call = async (name, args = {}) => (await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).result;

const MARKETS = { spot: [{ id: "elysium:HYPE", symbol: "HYPE", name: "Hyperliquid", venue: "spot" }], perps: [
  { id: "perp:BTC", symbol: "BTC", name: "Bitcoin perpetual", venue: "perp", stock: false, maxLeverage: 40 },
  { id: "perp:xyz:TSLA", symbol: "TSLA", name: "Tesla perpetual", venue: "perp", stock: true, maxLeverage: 10 },
] };
const AGENT = { id: "a1", name: "Tesla momentum", config: { market: "perp:xyz:TSLA", strategy: "momentum" }, mode: "paper", active: true, equity: 10123.456, returnPct: 1.23456, holdPct: 0.5, vsHoldPct: 0.73456, position: null, trades: 3, winRatePct: 66.666, lastRun: 1764547200000, log: [{ t: 1764547200000, action: "long", price: 400, reason: "Breakout" }] };

test("initialize, list and unknown methods", async () => {
  const init = await handle({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.equal(init.result.serverInfo.name, "norce");
  assert.equal(await handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  const list = await handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.deepEqual(list.result.tools.map((t) => t.name), TOOLS.map((t) => t.name));
  assert.ok(list.result.tools.every((t) => t.inputSchema && !t.run));
  assert.equal((await handle({ jsonrpc: "2.0", id: 3, method: "nope" })).error.code, -32601);
});

test("markets filter by kind and query", async () => {
  mockFetch({ "GET /api/trading/markets": [200, MARKETS] });
  const stocks = (await call("norce_markets", { kind: "stock_perp" })).structuredContent;
  assert.deepEqual(stocks.markets, [{ id: "perp:xyz:TSLA", symbol: "TSLA", name: "Tesla perpetual", kind: "stock_perp", maxLeverage: 10 }]);
  const q = (await call("norce_markets", { query: "hyper" })).structuredContent;
  assert.equal(q.markets[0].kind, "spot");
});

test("backtest sends the sentence and trims the result", async () => {
  mockFetch({ "POST /api/trading/backtest": (init) => {
    assert.deepEqual(JSON.parse(init.body), { text: "Momentum on Tesla perps", days: 90 });
    return [200, { config: { market: "perp:xyz:TSLA" }, notes: ["n"], errors: [], days: 90, source: "Hyperliquid", result: { from: 0, to: 3600000, returnPct: 4.567, holdPct: 1, vsHoldPct: 3.567, curve: [1, 2], events: [{}] } }];
  } });
  const out = (await call("norce_backtest", { strategy: "Momentum on Tesla perps", days: 90 })).structuredContent;
  assert.equal(out.result.returnPct, 4.57);
  assert.equal(out.result.curve, undefined);
  assert.equal(out.priceSource, "Hyperliquid");
});

test("agent tools need a key and send it", async () => {
  delete process.env.NORCE_API_KEY;
  const no = await call("norce_my_agents");
  assert.equal(no.isError, true);
  assert.match(no.content[0].text, /NORCE_API_KEY/);
  process.env.NORCE_API_KEY = "norce_test";
  mockFetch({ "GET /api/agents": [200, { agents: [AGENT] }], "PATCH /api/agents/a1": (init) => [200, { agent: { ...AGENT, active: JSON.parse(init.body).action === "resume" } }] });
  const mine = (await call("norce_my_agents")).structuredContent;
  assert.equal(mine.agents[0].returnPct, 1.23);
  assert.equal(calls.at(-1).init.headers.authorization, "Bearer norce_test");
  assert.equal((await call("norce_pause_agent", { id: "a1" })).structuredContent.active, false);
});

test("launch reads the sentence, then starts a paper agent only", async () => {
  process.env.NORCE_API_KEY = "norce_test";
  mockFetch({
    "POST /api/trading/backtest": [200, { config: { market: "perp:BTC", name: "x" }, errors: [] }],
    "POST /api/agents": (init) => { const b = JSON.parse(init.body); assert.equal(b.mode, "paper"); assert.equal(b.config.name, "My BTC"); return [200, { agent: AGENT }]; },
  });
  const out = (await call("norce_launch_paper_agent", { strategy: "Momentum on BTC", name: "My BTC" })).structuredContent;
  assert.equal(out.launched, true);
});

test("server errors come back as tool errors", async () => {
  mockFetch({ "PATCH /api/agents/a2": [403, { error: "Resume a live agent from norceagent.com." }] });
  const r = await call("norce_resume_agent", { id: "a2" });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /norceagent\.com/);
});

test("speaks JSON-RPC over stdio", async () => {
  const p = spawn(process.execPath, [new URL("./norce-mcp.mjs", import.meta.url).pathname.replace(/^\/(\w:)/, "$1")]);
  const out = await new Promise((resolve, reject) => {
    let buf = "";
    p.stdout.on("data", (d) => { buf += d; if (buf.includes("\n")) { p.kill(); resolve(buf.split("\n")[0]); } });
    p.on("error", reject);
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }) + "\n");
  });
  assert.deepEqual(JSON.parse(out), { jsonrpc: "2.0", id: 7, result: {} });
});
