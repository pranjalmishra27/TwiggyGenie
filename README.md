# Twiggy Genie

Order food from any AI assistant over MCP: a Twiggy commerce backend, a remote MCP server, and Genie, Twiggy's own web agent.

## Status: day 3 (MCP server)

- Dataset (`data/`): 120 restaurants, 3,000 dishes, 40 sample intents.
- `src/domain/rules.ts`: pure domain rules: diet (veg / Jain / eggetarian / non-veg), allergens with synonyms and name-implied allergens, distance-based delivery ETA, opening hours, and a sanitiser that strips instruction-like text from restaurant descriptions (the dataset contains prompt injections).
- `src/db.ts`: SQLite schema (Node's built-in `node:sqlite`) and seeding with the dataset ids unchanged.

- Commerce API (`/api`): sign-up/login (scrypt passwords, hashed bearer tokens), profile (address, diet, allergens, budget), search with filters and ETA, menus, one-restaurant carts, preview → confirmation id → place order, and an order simulator `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`. Closed restaurants can't take orders.
- `POST /api/eval/token` creates a fresh user with a given profile and returns a bearer token.

- MCP server at `/mcp` (Streamable HTTP, stateless, bearer token per user): `search_restaurants`, `get_menu`, `add_to_cart`, `update_cart_item`, `view_cart`, `clear_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`, `get_profile`, `get_order_history`, all with typed input and output schemas. `place_order` never succeeds without a valid, unexpired confirmation id from `preview_order`.

```bash
npm install
npm start      # http://localhost:8787
npm test
```
