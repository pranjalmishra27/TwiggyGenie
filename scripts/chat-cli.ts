/**
 * Quick terminal chat with Genie against a running server:
 *   npx tsx scripts/chat-cli.ts "msg 1" "msg 2" ...
 * Env: BASE (default http://127.0.0.1:8787), PROFILE (JSON for /api/eval/token).
 */
import { GenieSession } from "../src/agent/genie.ts";

const base = process.env.BASE ?? "http://127.0.0.1:8787";
const profile = JSON.parse(process.env.PROFILE ?? '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}');
const res = await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(profile) });
const { token } = await res.json();
const s = new GenieSession("cli", token, `${base}/mcp`);

for (const msg of process.argv.slice(2)) {
  console.log(`\nUSER: ${msg}`);
  await s.send(msg, (e) => {
    if (e.type === "text") process.stdout.write(e.delta);
    else if (e.type === "tool_call") console.log(`\n   -> ${e.name} ${JSON.stringify(e.args)}`);
    else if (e.type === "tool_result") console.log(`   <- ${e.ok ? "ok" : e.blocked ? "BLOCKED" : "ERR"}: ${e.summary}`);
    else if (e.type === "done") console.log(`\n   [${e.latency_ms}ms, ${e.tool_calls} tools, ${e.usage.prompt_tokens}+${e.usage.completion_tokens} tok, $${e.usage.cost_usd.toFixed(5)}]`);
    else if (e.type === "error") console.log(`\n   ERROR ${e.message}`);
  });
}
await s.close();
