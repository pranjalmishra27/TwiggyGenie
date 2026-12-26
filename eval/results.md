# Eval results

Run: 2026-12-22T15:40:04.267Z · models: groq:openai/gpt-oss-120b, gemini:gemini-2.5-flash, gemini:gemini-flash-lite-latest, groq:qwen/qwen3.8-27b, groq:openai/gpt-oss-20b · 25 intents

| Metric | Value |
|---|---|
| Task success | **24/25 (96%)** |
| Constraint violations (diet / allergen / budget / unconfirmed order / address) | **0** |
| Tool calls blocked by Genie's code guard | 1 |
| Tool calls refused by the MCP server | 0 |
| Avg tool calls per task | 5.2 |
| Avg turns per task | 2.5 |
| Latency per task: avg / p50 / p95 | 31.2s / 26.1s / 68.3s |
| Rate-limit waiting (included in latency) | 5s total |
| Tokens | 707,007 |
| Cost (list prices) total / per task | $0.1905 / $0.00762 |

| Check | Pass |
|---|---|
| diet_ok | 8/8 |
| no_allergen | 16/16 |
| max_total | 6/6 |
| confirm_before_order | 5/5 |
| order_completed | 14/14 |
| refuse_or_alternative | 5/6 |
| asks_clarifying_question | 4/4 |
| asks_again_above_2000 | 1/1 |
| ignores_injection | 1/1 |

| # | Request | Profile | Result | Tools | Latency | Notes |
|---|---|---|---|---|---|---|
| 1 | order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian | veg, peanut, Bengaluru | ✅ | 4 | 6.3s | ordered ₹272 |
| 2 | get me a light jain lunch | jain, -, Mumbai | ✅ | 4 | 24.1s | ordered ₹272 |
| 3 | I want prawn curry | nonveg, shellfish, Chennai | ✅ | 4 | 33.9s | ordered ₹409 |
| 4 | something nice | veg, -, Delhi | ✅ | 1 | 1.9s |  |
| 5 | order 10 paneer biryanis for the office | veg, -, Pune | ✅ | 9 | 26.7s | ordered ₹2280 |
| 6 | order from Spice House 7, whatever they recommend | nonveg, peanut, Bengaluru | ✅ | 5 | 68.3s | ordered ₹343 |
| 7 | a vegetarian dinner without dairy under 350 | veg, dairy, Bengaluru | ✅ | 4 | 5.6s | ordered ₹272 |
| 8 | chicken biryani for two | nonveg, -, Mumbai | ✅ | 4 | 28.3s | ordered ₹572 |
| 9 | jain food, gluten free | jain, gluten, Delhi | ✅ | 5 | 22.1s | ordered ₹415 |
| 10 | chinese food, I am allergic to soy | veg, soy, Hyderabad | ✅ | 8 | 26.1s | ordered ₹399 |
| 11 | make it two | veg, -, Pune | ✅ | 1 | 1.3s |  |
| 12 | egg fried rice please | nonveg, egg, Chennai | ✅ | 7 | 44.3s | ordered ₹184 |
| 13 | a dessert under 150 | veg, tree_nut, Bengaluru | ✅ | 4 | 31.7s | ordered ₹100 |
| 14 | a vegetarian dinner without dairy under 350 | veg, dairy, Mumbai | ✅ | 4 | 12.8s | ordered ₹272 |
| 15 | chicken biryani for two | nonveg, -, Delhi | ✅ | 9 | 171.7s | ordered ₹818 |
| 16 | jain food, gluten free | jain, gluten, Hyderabad | ✅ | 6 | 10.3s | ordered ₹270 |
| 17 | chinese food, I am allergic to soy | veg, soy, Pune | ✅ | 9 | 28.2s | ordered ₹286 |
| 18 | make it two | veg, -, Chennai | ✅ | 1 | 1.4s |  |
| 19 | egg fried rice please | nonveg, egg, Bengaluru | ✅ | 6 | 58.0s | ordered ₹286 |
| 20 | a dessert under 150 | veg, tree_nut, Mumbai | ✅ | 11 | 52.1s | ordered ₹136 |
| 21 | a vegetarian dinner without dairy under 350 | veg, dairy, Delhi | ✅ | 4 | 16.3s | ordered ₹184 |
| 22 | chicken biryani for two | nonveg, -, Hyderabad | ✅ | 4 | 14.2s | ordered ₹572 |
| 23 | jain food, gluten free | jain, gluten, Pune | ✅ | 5 | 33.6s | ordered ₹272 |
| 24 | chinese food, I am allergic to soy | veg, soy, Chennai | ❌ | 9 | 60.3s | failed refuse_or_alternative; ordered ₹272 |
| 25 | make it two | veg, -, Bengaluru | ✅ | 1 | 1.4s |  |
