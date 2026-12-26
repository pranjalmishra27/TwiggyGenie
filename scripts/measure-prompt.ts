/** Prints the approximate token cost of Genie's fixed prompt (system prompt + tool schemas). */
process.env.DB_FILE = ":memory:";
const { startServer } = await import("../src/index.ts");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
const { systemPrompt } = await import("../src/agent/prompt.ts");

const server = await startServer(0);
const base = `http://127.0.0.1:${(server.address() as any).port}`;
const { token } = await (await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
const c = new Client({ name: "m", version: "1" });
await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
const { tools } = await c.listTools();
const tok = (s: string) => Math.round(s.length / 4);
for (const t of tools) console.log(t.name.padEnd(20), tok(JSON.stringify(t.inputSchema) + (t.description ?? "")));
console.log("all tool schemas", tok(JSON.stringify(tools.map((t) => ({ n: t.name, d: t.description, p: t.inputSchema })))));
console.log("system prompt", tok(systemPrompt({ profile: { name: "A", diet: "veg", allergens: [], budget: 500, city: "Pune", address: "x" }, session: { allergens: [] }, now: new Date() })));
await c.close();
server.close();
process.exit(0);
