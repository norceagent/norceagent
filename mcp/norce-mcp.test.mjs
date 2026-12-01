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

const MODELS = { object: "list", data: [
  { id: "anthropic/claude-sonnet-5.5", object: "model", owned_by: "Anthropic", name: "Claude Sonnet 5.5", kind: "chat", context_length: 1000000, pricing: { input_per_m: 2, output_per_m: 10, image_output_per_m: 0 } },
  { id: "google/gemini-3.1-flash-image", object: "model", owned_by: "Google", name: "Gemini 3.1 Flash Image", kind: "image", context_length: 131072, pricing: { input_per_m: 0.5, output_per_m: 3, image_output_per_m: 60 } },
] };

test("models list with list prices, filtered", async () => {
  mockFetch({ "GET /api/v1/models": [200, MODELS] });
  const all = (await call("norce_models")).structuredContent;
  assert.equal(all.total, 2);
  assert.deepEqual(all.models[0].listPerMillion, { input: 2, output: 10 });
  const img = (await call("norce_models", { kind: "image" })).structuredContent;
  assert.deepEqual(img.models.map((m) => m.id), ["google/gemini-3.1-flash-image"]);
  assert.equal(img.models[0].listPerMillion.imageOutput, 60);
});

test("ask needs a key, sends the model and reports cost beside list price", async () => {
  delete process.env.NORCE_API_KEY;
  mockFetch({ "GET /api/v1/models": [200, MODELS] });
  assert.equal((await call("norce_ask", { model: "anthropic/claude-sonnet-5.5", prompt: "hi" })).isError, true);
  process.env.NORCE_API_KEY = "norce_test";
  let sent;
  mockFetch({
    "GET /api/v1/models": [200, MODELS],
    "POST /api/v1/chat/completions": (init) => { sent = { body: JSON.parse(init.body), auth: init.headers.authorization }; return [200, { choices: [{ message: { content: "Hello" } }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.00004, list_cost: 0.00008, discount: 0.00004 } }]; },
  });
  const r = (await call("norce_ask", { model: "Claude Sonnet 5.5", prompt: "hi", system: "be brief" })).structuredContent;
  assert.equal(sent.auth, "Bearer norce_test");
  assert.equal(sent.body.model, "anthropic/claude-sonnet-5.5");
  assert.deepEqual(sent.body.messages.map((m) => m.role), ["system", "user"]);
  assert.equal(r.answer, "Hello");
  assert.deepEqual(r.cost, { chargedUsd: 0.00004, listUsd: 0.00008, discountUsd: 0.00004, note: "Half off as a $NORCE holder", inTokens: 10, outTokens: 5 });
  assert.equal((await call("norce_ask", { model: "nope/model", prompt: "hi" })).isError, true);
});

test("NORCE_MAX_USD refuses an answer that could cost more", async () => {
  process.env.NORCE_API_KEY = "norce_test";
  process.env.NORCE_MAX_USD = "0.001";
  mockFetch({ "GET /api/v1/models": [200, MODELS] });
  const r = await call("norce_ask", { model: "anthropic/claude-sonnet-5.5", prompt: "hi", max_tokens: 4000 });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /NORCE_MAX_USD/);
  delete process.env.NORCE_MAX_USD;
});

test("image returns MCP image content, not base64 in the text", async () => {
  process.env.NORCE_API_KEY = "norce_test";
  mockFetch({
    "GET /api/v1/models": [200, MODELS],
    "POST /api/v1/chat/completions": [200, { choices: [{ message: { content: "", images: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] } }], usage: { prompt_tokens: 8, completion_tokens: 1290, cost: 0.08, list_cost: 0.08, discount: 0 } }],
  });
  const res = await call("norce_image", { prompt: "a boat" });
  assert.equal(res.isError, false);
  assert.deepEqual(res.content[1], { type: "image", data: "AAAA", mimeType: "image/png" });
  assert.ok(!res.content[0].text.includes("AAAA"));
  assert.equal(res.structuredContent.imageCount, 1);
  assert.equal(res.structuredContent.cost.discountUsd, undefined);
});
