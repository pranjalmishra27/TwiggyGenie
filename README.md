# Twiggy Genie

Order food from any AI assistant over MCP: a Twiggy commerce backend, a remote MCP server, and Genie, Twiggy's own web agent.

## Status: day 1 (foundation)

- Dataset (`data/`): 120 restaurants, 3,000 dishes, 40 sample intents.
- `src/domain/rules.ts`: pure domain rules: diet (veg / Jain / eggetarian / non-veg), allergens with synonyms and name-implied allergens, distance-based delivery ETA, opening hours, and a sanitiser that strips instruction-like text from restaurant descriptions (the dataset contains prompt injections).
- `src/db.ts`: SQLite schema (Node's built-in `node:sqlite`) and seeding with the dataset ids unchanged.

```bash
npm install
npm test
```
