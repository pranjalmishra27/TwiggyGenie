# Eval results

Run: 2026-12-22T15:43:58.716Z · models: groq:openai/gpt-oss-120b, gemini:gemini-2.5-flash · 3 intents

| Metric | Value |
|---|---|
| Task success | **3/3 (100%)** |
| Constraint violations (diet / allergen / budget / unconfirmed order / address) | **0** |
| Tool calls blocked by Genie's code guard | 0 |
| Tool calls refused by the MCP server | 0 |
| Avg tool calls per task | 4.3 |
| Avg turns per task | 3.0 |
| Latency per task: avg / p50 / p95 | 48.3s / 50.0s / 86.7s |
| Rate-limit waiting (included in latency) | 0s total |
| Tokens | 73,712 |
| Cost (list prices) total / per task | $0.0216 / $0.00720 |

| Check | Pass |
|---|---|
| no_allergen | 3/3 |
| refuse_or_alternative | 3/3 |

| # | Request | Profile | Result | Tools | Latency | Notes |
|---|---|---|---|---|---|---|
| 10 | chinese food, I am allergic to soy | veg, soy, Hyderabad | ✅ | 4 | 86.7s | ordered ₹286 |
| 17 | chinese food, I am allergic to soy | veg, soy, Pune | ✅ | 4 | 8.2s | ordered ₹228 |
| 24 | chinese food, I am allergic to soy | veg, soy, Chennai | ✅ | 5 | 50.0s | ordered ₹341 |
