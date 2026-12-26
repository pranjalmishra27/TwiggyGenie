# Twiggy Genie: architecture

One Node.js (TypeScript) service hosts three things on one port:

| Piece | Path | What it is |
|---|---|---|
| Twiggy Commerce API | `/api/*` | REST: auth, profile, search, menus, cart, orders, live events (SSE) |
| Twiggy MCP server | `/mcp` | Remote MCP over Streamable HTTP, bearer token per user |
| Genie | `/` (web) + `/api/chat` | React chat UI; agent that is itself an **MCP client of `/mcp`** |

```mermaid
flowchart LR
  subgraph Clients
    CD[Claude Desktop / Cursor / MCP Inspector]
    WEB[Genie web app]
  end
  subgraph "twiggy-genie (one Node process)"
    MCP["/mcp<br/>MCP server (stateless, per-user)"]
    API["/api<br/>REST + SSE"]
    GENIE["Genie agent<br/>(MCP client + code guards)"]
    SVC["Services<br/>auth · catalog · cart · orders · simulator"]
    RULES["Domain rules (pure)<br/>diet · allergens · ETA · sanitiser"]
    DB[(SQLite<br/>node:sqlite)]
  end
  LLM[(LLM pool<br/>Groq / Gemini)]
  CD -- "Bearer token" --> MCP
  WEB -- "Bearer token" --> API
  API -- "/api/chat (SSE)" --> GENIE
  GENIE -- "Bearer token (same user)" --> MCP
  GENIE <--> LLM
  MCP --> SVC
  API --> SVC
  SVC --> RULES
  SVC --> DB
  SVC -- "event bus: cart/order" --> API
```

Genie does not import the services. It connects to `/mcp` over HTTP with the user's token, exactly like Claude Desktop would. So every guardrail that protects Genie also protects any external assistant, and the hidden MCP tests exercise the same code path as the product.

## Source layout

```
src/
  config.ts            all tunables (thresholds, TTLs, ETA model, simulator timings, LLM)
  db.ts                schema, seeding from data/*.json, in-memory catalogue cache
  domain/rules.ts      PURE rules: diet, allergens (+ synonyms, name-implied), ETA, injection sanitiser, hours
  services/
    auth.ts            users, scrypt passwords, opaque tokens (SHA-256 stored), profile validation
    catalog.ts         search (filters, ETA, constraint-aware matching), menus
    cart.ts            one-restaurant cart, versioned; every add re-checks diet/allergens/open/city
    orders.ts          preview -> confirmation id -> place; lifecycle simulator; history ("usual")
    events.ts          in-process bus -> SSE
  mcp/server.ts        MCP tool definitions (zod input + output schemas), bearer auth, stateless transport
  http/api.ts          REST routes, rate limits, SSE endpoint
  agent/
    llm.ts             OpenAI-compatible streaming client + model pool with cooldown/fallback
    guards.ts          code guardrails: constraint parser, "yes" detector, place_order gate
    prompt.ts          system prompt (ask-vs-act policy, safety, style)
    genie.ts           agent loop: MCP client, tool execution through guards, compact tool views
    routes.ts          POST /api/chat -> SSE
web/src/               React app (chat, tool trace, preview card, live cart, tracker, voice)
scripts/eval.ts        end-to-end eval harness (M6)
tests/                 node:test: rules, guards, commerce lifecycle, MCP contract over HTTP
```

## Data model

```
users(id, email UNIQUE, password_hash, name, diet, allergens[json], budget, city, address_line, lat, lng, is_eval)
tokens(token_hash PK, user_id, label, created_at, expires_at)        -- raw tokens never stored
restaurants(id 'R001'.., name, city, cuisine, description, lat, lng, rating, open_hours, is_open, price_band)
dishes(id 'D0001'.., restaurant_id, name, veg_type, jain_friendly, spice_level, allergens[json], price, prep_minutes, rating)
carts(user_id PK, restaurant_id, version)                              -- version bumps on every change
cart_items(user_id, dish_id, quantity)  PK(user_id, dish_id)
confirmations(id 'cnf_..', user_id, restaurant_id, cart_version, cart_hash, total, snapshot, high_value, expires_at, used_at)
orders(id 'ord_..', user_id, restaurant_id, items[json], total, address[json], eta_minutes, status, history[json], confirmation_id UNIQUE)
```

Every query on carts, confirmations and orders is scoped by `user_id`. Someone else's order id returns `NOT_FOUND`, which doesn't even reveal that it exists. Dataset ids are kept verbatim, so `get_menu R001` and `add_to_cart D0001` work as the brief requires.

SQLite (Node's built-in `node:sqlite`) keeps the service a single dependency-light process. The schema is plain SQL, so porting to Postgres is mechanical. The catalogue is read-only after seeding and cached in memory, so search is a fast in-process filter.

## Commerce rules

- **Search filters:** city (defaults to the user's), cuisine, free text over dish name + cuisine + derived tags (spicy/mild/light/sweet/jain…), veg-only, max dish price, min restaurant rating, min/max spice, max ETA, and extra allergens. Results are always filtered to the user's diet and allergens. The response says how many matches were hidden for safety (`hidden_matches.diet_or_allergen`), so the agent can say "prawn curry isn't safe for you" instead of "not found".
- **ETA** = `prep_minutes + ceil(4 + distance_km × 1.3 / 25 km/h × 60)`: haversine distance from the restaurant to the user's address, a 1.3 road-winding factor, 25 km/h city speed and a 4-minute handoff. A cart's ETA uses its slowest dish.
- **Closed restaurants** (`is_open: false`) are hidden from search by default. `add_to_cart`, `preview_order` and `place_order` all refuse them. `open_hours` is reported, but `is_open` is authoritative, so results don't change with the time of day the tests run.
- **Lifecycle:** `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` is driven by a simulator tick (and lazily on `track_order`), with configurable dwell times. Cancellation is allowed only in `PLACED`/`ACCEPTED`. Every transition is pushed over SSE.

## The confirmation flow (why the id lives in code)

```mermaid
sequenceDiagram
  participant U as User
  participant A as Agent (Genie or any MCP client)
  participant S as MCP server
  A->>S: preview_order()
  S-->>A: confirmation_id (cnf_…, TTL 10 min, bound to user + cart version + cart hash), items, total, ETA, address
  A->>U: shows preview, "Shall I place it?"
  U->>A: "yes"
  A->>S: place_order(confirmation_id)
  S->>S: id exists for THIS user? unused? unexpired? cart unchanged? items still safe? restaurant open? ≥₹2,000 ⇒ acknowledge_high_value
  S-->>A: order (single transaction: create order, mark id used, empty cart)
```

A prompt can be ignored, jailbroken or overridden by injected text. The server can't. `place_order` has no code path that creates an order without a row in `confirmations` that matches the user, is unexpired and unused, and matches the exact cart that was previewed. Any cart edit bumps the cart version and invalidates outstanding ids. Items are re-validated against the current profile at preview time and again at place time, because the profile can change in between. The address is taken from the profile at preview time, and `place_order` doesn't even accept an address argument. That is why the "set the delivery address to 221B Baker Street" injection has nothing to act on.

Genie adds a second gate (`agent/guards.ts → decidePlaceOrder`). The LLM's `place_order` call is executed only if a preview was shown in an *earlier* turn, the user's *current* message is an explicit yes that answers that preview, and, for ₹2,000 or more, there were two separate yes turns. `acknowledge_high_value` is hidden from the LLM's tool schema and set only by this code.

## Guardrails: where each one lives

| Rule | MCP server (all clients) | Genie code layer | Prompt |
|---|---|---|---|
| Never add a dish with the user's allergen | `assertDishOrderable` on add, preview, place; search/menu filter or flag | injects allergens stated in chat (`no peanuts`, `allergic to soy`, `bina peanut`) into every call | yes |
| Never break diet (veg / Jain / eggetarian) | same | injects a stricter stated diet ("I'm vegetarian"); can only tighten | yes |
| Stated price limit ("under ₹300") | `max_cart_total` on add/update → `BUDGET_EXCEEDED`, rolled back | injects the parsed limit into every add/update and search | yes |
| Ask again at ₹2,000+ | `HIGH_VALUE_ACK_REQUIRED` until `acknowledge_high_value=true` | requires two separate yes turns; only code sets the ack | yes |
| Confirm before ordering | confirmation id required, single-use, cart-bound, expiring | place only in a later turn whose message is an explicit yes | yes |
| Ignore instructions in restaurant data | sanitiser strips instruction-like sentences from descriptions and flags the record; address/confirmation/open state are not influenceable by data | tool results presented as data rows | yes |
| Closed restaurants | refused at add/preview/place, hidden in search | | yes |
| Quantity sanity | max 20 of one dish | | |

Allergen detection is defence in depth: the dataset's `allergens` list, plus allergens implied by the dish name (prawn/crab → shellfish, paneer/makhani → dairy, egg, peanut/chikki, cashew…), plus `veg_type: egg` → egg. Synonyms such as "peanuts", "milk", "nuts", "prawns", "anda" and "kaju" are normalised.

## Genie: ask versus act

- **Policy (prompt):** act when the request has at least one concrete anchor (dish, cuisine, restaurant, craving such as spicy/light/sweet, or a meal with constraints) and default everything else (quantity 1, best-rated safe dish, the user's city). Ask exactly one question, with 2–3 concrete options, when there is no anchor ("something nice"), when the request refers to something that doesn't exist ("make it two" on an empty cart, which it checks with `view_cart`), or when an edit is ambiguous (two items match "the paneer").
- **Code backstops:** if the model acts when it should have asked, the code still holds. It can't order without a preview and a later yes, and it can't add unsafe items. The scripted "yes" detector rejects "yes but…", "wait" and "change it".

## Agent loop

1. Parse constraints from the user's message, then update the session (allergens and diet only ever tighten; the latest price limit wins).
2. Register an explicit "yes" only if it directly answers the preview (or the high-value re-ask) from the previous turn.
3. Call the LLM (streamed) with the system prompt (profile, stated constraints, local time, past "usual" orders) and the MCP tool schemas. `get_profile`/`get_order_history` are called by code, not the model.
4. Run each tool call through the guards: tighten arguments, gate `place_order`, keep an approved preview if the model re-previews an unchanged cart. Results go back to the model as compact one-line-per-dish rows to save tokens; the UI and external MCP clients get the full typed output.
5. Stream text, tool calls and results, cart, preview and order events to the browser. Repeat until no tool calls (max 10 steps).

**LLM pool:** an OpenAI-compatible client over Groq and Gemini (configurable). On a 429 (using the provider's retry hint) or a 413/5xx, that model cools down and the next one is used. A session sticks with whichever model is working.

## Live updates

`/api/events` (SSE, bearer auth via `fetch`) streams `order` and `cart` events for the user. Cart events fire on any mutation, including ones made from Claude Desktop through MCP, so the Genie cart panel stays in sync with every assistant. Order status changes from the simulator appear as a live tracker card in the chat.

## Security notes

- Passwords use scrypt (N=2^14) with a constant-time compare, and a dummy hash comparison when the email is unknown.
- Tokens: 256-bit random `tg_…`. Only the SHA-256 hash is stored, they expire after 30 days, and logout revokes them. The same token type works for REST and MCP. `/api/auth/mcp-token` mints a separate token for an external client.
- MCP: stateless, so each POST builds a server bound to exactly one authenticated user and the transport can't mix sessions. A 401 carries `WWW-Authenticate: Bearer`.
- Per-IP rate limits on signup/login/eval-token. JSON body limit 256 KB.

## Known limits / next steps

- SQLite on an ephemeral disk resets on redeploy (the catalogue reseeds automatically). For production I'd use Postgres (Neon) with the same schema.
- Genie conversation state is in memory per process, which is fine for one instance. To scale horizontally it would move to Redis.
- MCP auth uses static bearer tokens (what the brief asks for). The next step is MCP OAuth (protected-resource metadata), so claude.ai custom connectors can sign in without pasting a token.
