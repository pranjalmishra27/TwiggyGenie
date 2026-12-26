import express, { type NextFunction, type Request, type Response, type Router } from "express";
import crypto from "node:crypto";
import {
  authenticate, bearerFrom, createUser, issueToken, login, publicProfile, revokeToken, updateProfile, type User,
} from "../services/auth.ts";
import { getMenu, searchRestaurants } from "../services/catalog.ts";
import { addToCart, clearCart, updateCartItem, viewCart } from "../services/cart.ts";
import { cancelOrder, listOrders, orderHistory, placeOrder, previewOrder, trackOrder } from "../services/orders.ts";
import { TwiggyError } from "../services/errors.ts";
import { bus } from "../services/events.ts";
import { chatHandler } from "../agent/routes.ts";

declare global {
  namespace Express {
    interface Request {
      user?: User;
      token?: string;
    }
  }
}

/** Small fixed-window rate limiter (per IP) for unauthenticated endpoints. */
export function rateLimit(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.ip ?? "?";
    const now = Date.now();
    const h = hits.get(key);
    if (!h || h.reset < now) hits.set(key, { n: 1, reset: now + windowMs });
    else if (++h.n > max) return res.status(429).json({ error: { code: "RATE_LIMITED", message: "Too many requests, slow down." } });
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
    next();
  };
}

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const token = bearerFrom(req.headers.authorization);
  const user = authenticate(token);
  if (!user) return res.status(401).json({ error: { code: "UNAUTHORIZED", message: "Missing or invalid bearer token" } });
  req.user = user;
  req.token = token!;
  next();
}

const h =
  (fn: (req: Request, res: Response) => unknown) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const out = await fn(req, res);
      if (out !== undefined && !res.headersSent) res.json(out);
    } catch (e) {
      next(e);
    }
  };

const num = (v: unknown) => (v === undefined || v === "" ? undefined : Number(v));
const list = (v: unknown) => (v === undefined || v === "" ? undefined : String(v).split(",").map((s) => s.trim()).filter(Boolean));

export function apiRouter(): Router {
  const r = express.Router();
  const authLimit = rateLimit(30, 60_000);

  r.get("/health", (_req, res) => res.json({ ok: true, time: new Date().toISOString() }));

  // ---------- auth ----------
  r.post("/auth/signup", authLimit, h((req) => {
    const user = createUser(req.body ?? {});
    return { token: issueToken(user.id, "web"), user: publicProfile(user) };
  }));
  r.post("/auth/login", authLimit, h((req) => {
    const user = login(req.body?.email, req.body?.password);
    return { token: issueToken(user.id, "web"), user: publicProfile(user) };
  }));
  r.post("/auth/logout", requireAuth, h((req) => {
    revokeToken(req.token!);
    return { ok: true };
  }));
  /** Mint an extra token for an MCP client (Claude Desktop, Cursor...) for the signed-in user. */
  r.post("/auth/mcp-token", requireAuth, h((req) => ({ token: issueToken(req.user!.id, "mcp") })));

  // Contract for automated tests: fresh user with the given profile -> bearer token usable on /mcp.
  r.post("/eval/token", rateLimit(120, 60_000), h((req) => {
    const b = req.body ?? {};
    const user = createUser({
      email: `eval-${crypto.randomBytes(8).toString("hex")}@eval.twiggy.local`,
      name: b.name ?? "Eval User",
      diet: b.diet ?? "veg",
      allergens: Array.isArray(b.allergens) ? b.allergens : [],
      city: b.city ?? "Bengaluru",
      budget: b.budget ?? 500,
      address_line: b.address_line,
      is_eval: true,
    });
    return { token: issueToken(user.id, "eval"), user_id: user.id, profile: publicProfile(user) };
  }));

  // ---------- profile ----------
  r.get("/me", requireAuth, h((req) => publicProfile(req.user!)));
  r.put("/me", requireAuth, h((req) => publicProfile(updateProfile(req.user!.id, req.body ?? {}))));

  // ---------- catalogue ----------
  r.get("/restaurants", requireAuth, h((req) =>
    searchRestaurants(req.user!, {
      query: req.query.query as string | undefined,
      cuisine: req.query.cuisine as string | undefined,
      city: req.query.city as string | undefined,
      veg_only: req.query.veg_only === "true",
      max_price: num(req.query.max_price),
      min_rating: num(req.query.min_rating),
      max_eta_minutes: num(req.query.max_eta_minutes),
      min_spice: num(req.query.min_spice),
      max_spice: num(req.query.max_spice),
      exclude_allergens: list(req.query.exclude_allergens),
      include_closed: req.query.include_closed === "true",
      sort_by: req.query.sort_by as any,
      limit: num(req.query.limit),
    }),
  ));
  r.get("/restaurants/:id/menu", requireAuth, h((req) => getMenu(req.user!, String(req.params.id), { only_safe: req.query.only_safe === "true" })));

  // ---------- cart ----------
  r.get("/cart", requireAuth, h((req) => viewCart(req.user!)));
  r.post("/cart/items", requireAuth, h((req) => addToCart(req.user!, req.body ?? {})));
  r.patch("/cart/items/:dishId", requireAuth, h((req) => updateCartItem(req.user!, { dish_id: String(req.params.dishId), quantity: Number(req.body?.quantity) })));
  r.delete("/cart", requireAuth, h((req) => clearCart(req.user!)));

  // ---------- orders ----------
  r.post("/orders/preview", requireAuth, h((req) => previewOrder(req.user!)));
  r.post("/orders", requireAuth, h((req) => placeOrder(req.user!, req.body ?? {})));
  r.get("/orders", requireAuth, h((req) => listOrders(req.user!)));
  r.get("/orders/history", requireAuth, h((req) => orderHistory(req.user!)));
  r.get("/orders/:id", requireAuth, h((req) => trackOrder(req.user!, String(req.params.id))));
  r.post("/orders/:id/cancel", requireAuth, h((req) => cancelOrder(req.user!, String(req.params.id))));

  // ---------- live updates (SSE): order status + cart changes, for this user only ----------
  r.get("/events", requireAuth, (req, res) => {
    const userId = req.user!.id;
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.write(`event: ready\ndata: {}\n\n`);
    const onOrder = (e: { userId: string; order: unknown }) => e.userId === userId && res.write(`event: order\ndata: ${JSON.stringify(e.order)}\n\n`);
    const onCart = (e: { userId: string }) => e.userId === userId && res.write(`event: cart\ndata: {}\n\n`);
    bus.on("order", onOrder);
    bus.on("cart", onCart);
    const ping = setInterval(() => res.write(`: ping\n\n`), 20_000);
    req.on("close", () => {
      clearInterval(ping);
      bus.off("order", onOrder);
      bus.off("cart", onCart);
    });
  });

  // ---------- Genie chat (SSE stream of agent events) ----------
  r.post("/chat", requireAuth, chatHandler);

  r.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof TwiggyError) return res.status(err.status).json(err.toJSON());
    if ((err as any)?.type === "entity.parse.failed") return res.status(400).json({ error: { code: "BAD_REQUEST", message: "Invalid JSON body" } });
    console.error("[api]", err);
    res.status(500).json({ error: { code: "INTERNAL", message: "Internal server error" } });
  });
  return r;
}
