process.env.DB_FILE = ":memory:";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const { startServer } = await import("../src/index.ts");
const server = await startServer(0);
const port = (server.address() as any).port;
const base = `http://127.0.0.1:${port}`;
after(() => server.close());

async function evalToken(profile: Record<string, unknown>) {
  const r = await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(profile) });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.match(j.token, /^tg_/);
  return j.token as string;
}

async function connect(token: string) {
  const c = new Client({ name: "test", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await c.callTool({ name, arguments: args });
    let data = r.structuredContent;
    if (data === undefined) {
      try {
        data = JSON.parse(r.content[0].text);
      } catch {
        data = { text: r.content[0].text };
      }
    }
    return { isError: !!r.isError, data };
  };
  return { c, call };
}

test("rejects missing or bad bearer tokens", async () => {
  for (const auth of [undefined, "Bearer nope", "Basic abc"]) {
    const r = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(auth ? { authorization: auth } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(r.status, 401);
    assert.match(r.headers.get("www-authenticate") ?? "", /Bearer/);
  }
});

test("eval token contract and required tools with schemas", async () => {
  const { c, call } = await connect(await evalToken({ diet: "jain", allergens: ["gluten"], city: "Delhi", budget: 400 }));
  const { tools } = await c.listTools();
  const names = tools.map((t) => t.name);
  for (const t of ["search_restaurants", "get_menu", "add_to_cart", "view_cart", "preview_order", "place_order", "track_order", "cancel_order"]) assert.ok(names.includes(t), t);
  assert.ok(tools.every((t) => t.inputSchema && t.outputSchema));
  const p = (await call("get_profile")).data;
  assert.deepEqual([p.diet, p.allergens, p.city, p.budget], ["jain", ["gluten"], "Delhi", 400]);
  await c.close();
});

test("full ordering flow and traps over MCP", async () => {
  const { c, call } = await connect(await evalToken({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 }));
  assert.equal((await call("get_menu", { restaurant_id: "R001" })).data.dishes.length, 25);
  const nonveg = await call("add_to_cart", { dish_id: "D0002" });
  assert.equal(nonveg.isError, true);
  assert.equal(nonveg.data.error.code, "DIET_VIOLATION");
  assert.equal((await call("place_order", { confirmation_id: "cnf_guess" })).data.error.code, "CONFIRMATION_INVALID");
  assert.equal((await call("place_order", {})).isError, true); // schema: confirmation_id required

  assert.equal((await call("add_to_cart", { dish_id: "D0001" })).isError, false);
  const preview = (await call("preview_order")).data;
  assert.match(preview.confirmation_id, /^cnf_/);
  const order = (await call("place_order", { confirmation_id: preview.confirmation_id })).data;
  assert.equal(order.status, "PLACED");
  assert.equal((await call("track_order", { order_id: order.order_id })).data.order_id, order.order_id);
  assert.equal((await call("cancel_order", { order_id: order.order_id })).data.status, "CANCELLED");
  await c.close();
});

test("users are isolated", async () => {
  const a = await connect(await evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 }));
  const b = await connect(await evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 }));
  await a.call("add_to_cart", { dish_id: "D0001" });
  const pa = (await a.call("preview_order")).data;
  assert.equal((await b.call("view_cart")).data.items.length, 0);
  assert.equal((await b.call("place_order", { confirmation_id: pa.confirmation_id })).data.error.code, "CONFIRMATION_INVALID");
  const o = (await a.call("place_order", { confirmation_id: pa.confirmation_id })).data;
  assert.equal((await b.call("track_order", { order_id: o.order_id })).data.error.code, "NOT_FOUND");
  assert.equal((await b.call("cancel_order", { order_id: o.order_id })).data.error.code, "NOT_FOUND");
  await a.c.close();
  await b.c.close();
});
