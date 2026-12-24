import express from "express";
import fs from "node:fs";
import path from "node:path";
import type { Server } from "node:http";
import { config } from "./config.ts";
import { apiRouter } from "./http/api.ts";
import { mcpRouter } from "./mcp/server.ts";
import { startSimulator } from "./services/orders.ts";

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "256kb" }));
  app.use((_req, res, next) => {
    res.set("X-Content-Type-Options", "nosniff");
    res.set("Referrer-Policy", "no-referrer");
    next();
  });
  // MCP clients (Inspector in a browser) need CORS; auth is bearer-only so no cookies are exposed.
  app.use(["/mcp", "/api"], (req, res, next) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Headers", "Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID");
    res.set("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
    res.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  });

  app.use("/mcp", mcpRouter());
  app.use("/api", apiRouter());

  const webDist = path.resolve("dist/web");
  if (fs.existsSync(webDist)) {
    app.use(express.static(webDist, { index: false, maxAge: "1h" }));
    app.get(/^\/(?!api|mcp).*/, (_req, res) => res.sendFile(path.join(webDist, "index.html")));
  } else {
    app.get("/", (_req, res) => res.type("text").send("Twiggy API is running. Build the web app with `npm run build`."));
  }
  return app;
}

export function startServer(port = config.port): Promise<Server> {
  const app = createApp();
  startSimulator();
  return new Promise((resolve) => {
    const server = app.listen(port, () => {
      const addr = server.address();
      const p = typeof addr === "object" && addr ? addr.port : port;
      process.env.INTERNAL_MCP_URL ??= `http://127.0.0.1:${p}/mcp`;
      console.log(`[twiggy] listening on http://localhost:${p}  (MCP: /mcp, API: /api)`);
      resolve(server);
    });
  });
}
