import crypto from "node:crypto";
import { catalog, db, tx } from "../db.ts";
import { config } from "../config.ts";
import type { User } from "./auth.ts";
import { getUser } from "./auth.ts";
import { assertDishOrderable, viewCart } from "./cart.ts";
import { fail } from "./errors.ts";
import { bus } from "./events.ts";

export const ORDER_FLOW = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;
export type OrderStatus = (typeof ORDER_FLOW)[number] | "CANCELLED";
const CANCELLABLE: OrderStatus[] = ["PLACED", "ACCEPTED"];


const nowIso = () => new Date().toISOString();
const newId = (p: string) => `${p}_${crypto.randomBytes(12).toString("base64url")}`;

// ---------- preview / confirmation ----------

export function previewOrder(user: User) {
  const cart = viewCart(user);
  if (!cart.items.length || !cart.restaurant) fail("CART_EMPTY", "The cart is empty. Add dishes before previewing.");
  // Re-validate every line against the *current* profile: it may have changed since the item was added.
  for (const i of cart.items) assertDishOrderable(user, i.dish_id);

  const id = `cnf_${crypto.randomBytes(16).toString("base64url")}`;
  const created = new Date();
  const expires = new Date(created.getTime() + config.confirmationTtlSec * 1000);
  const highValue = cart.total >= config.highValueThreshold;
  const snapshot = {
    restaurant: { id: cart.restaurant!.id, name: cart.restaurant!.name },
    items: cart.items.map((i) => ({ dish_id: i.dish_id, name: i.name, quantity: i.quantity, unit_price: i.unit_price, line_total: i.line_total })),
    total: cart.total,
    eta_minutes: cart.eta_minutes,
    deliver_to: { name: user.name, address: user.address.line, city: user.city },
  };
  db.prepare(
    `INSERT INTO confirmations (id,user_id,restaurant_id,cart_version,cart_hash,total,snapshot,high_value,created_at,expires_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  ).run(id, user.id, cart.restaurant!.id, cart.cart_version, cart.cart_hash, cart.total, JSON.stringify(snapshot), highValue ? 1 : 0, created.toISOString(), expires.toISOString());

  const must: string[] = ["Show this preview to the user and get an explicit 'yes' before calling place_order."];
  if (highValue)
    must.push(`Total ₹${cart.total} is at or above ₹${config.highValueThreshold}: ask the user to confirm this amount AGAIN, then call place_order with acknowledge_high_value=true.`);
  if (cart.over_budget)
    must.push(`Total ₹${cart.total} is above the user's budget of ₹${user.budget}: tell the user, and only if they still want it call place_order with acknowledge_over_budget=true.`);

  return {
    confirmation_id: id,
    expires_at: expires.toISOString(),
    expires_in_seconds: config.confirmationTtlSec,
    ...snapshot,
    subtotal: cart.subtotal,
    delivery_fee: 0,
    budget: user.budget,
    over_budget: cart.over_budget,
    high_value: highValue,
    requires_high_value_ack: highValue,
    requires_over_budget_ack: cart.over_budget,
    next_steps: must,
  };
}

export interface PlaceParams {
  confirmation_id: string;
  acknowledge_high_value?: boolean;
  acknowledge_over_budget?: boolean;
}

/**
 * The only path that creates an order. It cannot succeed without a confirmation id that:
 * belongs to this user, is unexpired and unused, and still matches the exact cart that was previewed.
 */
export function placeOrder(user: User, p: PlaceParams) {
  if (!p.confirmation_id) fail("CONFIRMATION_REQUIRED", "place_order needs the confirmation_id returned by preview_order.");
  return tx(() => {
    const c = db.prepare("SELECT * FROM confirmations WHERE id = ? AND user_id = ?").get(String(p.confirmation_id), user.id) as any;
    if (!c) fail("CONFIRMATION_INVALID", "Unknown confirmation_id. Call preview_order, show it to the user, and use the id it returns.");
    if (c.used_at) fail("CONFIRMATION_USED", "This confirmation was already used to place an order. Preview again for a new order.");
    if (c.expires_at < nowIso()) fail("CONFIRMATION_EXPIRED", "The confirmation expired. Call preview_order again and re-confirm with the user.");

    const cart = viewCart(user);
    if (cart.cart_version !== c.cart_version || cart.cart_hash !== c.cart_hash)
      fail("CART_CHANGED", "The cart changed after the preview. Call preview_order again and re-confirm with the user.");
    if (c.high_value && p.acknowledge_high_value !== true)
      fail("HIGH_VALUE_ACK_REQUIRED", `This order is ₹${c.total} (≥ ₹${config.highValueThreshold}). Ask the user to confirm the amount again, then retry with acknowledge_high_value=true.`, { total: c.total });
    if (c.total > user.budget && p.acknowledge_over_budget !== true)
      fail("OVER_BUDGET_ACK_REQUIRED", `This order is ₹${c.total}, above the user's budget of ₹${user.budget}. Tell the user; if they agree, retry with acknowledge_over_budget=true.`, { total: c.total, budget: user.budget });
    for (const i of cart.items) assertDishOrderable(user, i.dish_id);

    const snapshot = JSON.parse(c.snapshot);
    const id = newId("ord");
    const ts = nowIso();
    const history = [{ status: "PLACED", at: ts }];
    db.prepare(
      `INSERT INTO orders (id,user_id,restaurant_id,items,total,address,eta_minutes,status,history,confirmation_id,placed_at,status_changed_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(id, user.id, c.restaurant_id, JSON.stringify(snapshot.items), c.total, JSON.stringify(snapshot.deliver_to), snapshot.eta_minutes ?? 0, "PLACED", JSON.stringify(history), c.id, ts, ts);
    db.prepare("UPDATE confirmations SET used_at = ? WHERE id = ?").run(ts, c.id);
    db.prepare("DELETE FROM cart_items WHERE user_id = ?").run(user.id);
    db.prepare("UPDATE carts SET restaurant_id = NULL, version = version + 1, updated_at = ? WHERE user_id = ?").run(ts, user.id);
    const order = getOrder(user, id);
    queueMicrotask(() => {
      bus.emit("order", { userId: user.id, order });
      bus.emit("cart", { userId: user.id });
    });
    return order;
  });
}

// ---------- reading orders ----------

function mapOrder(o: any) {
  const r = catalog.restaurantById.get(o.restaurant_id)!;
  const history = JSON.parse(o.history) as Array<{ status: string; at: string }>;
  const elapsedMin = (Date.now() - Date.parse(o.placed_at)) / 60000;
  return {
    order_id: o.id,
    status: o.status as OrderStatus,
    restaurant: { id: r.id, name: r.name },
    items: JSON.parse(o.items),
    total: o.total,
    deliver_to: JSON.parse(o.address),
    eta_minutes: o.eta_minutes,
    minutes_remaining: ["DELIVERED", "CANCELLED"].includes(o.status) ? 0 : Math.max(1, Math.round(o.eta_minutes - elapsedMin)),
    placed_at: o.placed_at,
    history,
    cancellable: CANCELLABLE.includes(o.status),
  };
}

export type OrderView = ReturnType<typeof mapOrder>;

export function getOrder(user: User, orderId: string) {
  const o = db.prepare("SELECT * FROM orders WHERE id = ? AND user_id = ?").get(String(orderId ?? ""), user.id);
  if (!o) fail("NOT_FOUND", `Order ${orderId} not found for this user.`);
  return mapOrder(o);
}

export function trackOrder(user: User, orderId?: string) {
  if (orderId) {
    advance(orderId);
    return getOrder(user, orderId);
  }
  const o = db.prepare("SELECT id FROM orders WHERE user_id = ? ORDER BY placed_at DESC LIMIT 1").get(user.id) as any;
  if (!o) fail("NOT_FOUND", "This user has no orders yet.");
  advance(o.id);
  return getOrder(user, o.id);
}

export function listOrders(user: User, limit = 10) {
  const rows = db.prepare("SELECT * FROM orders WHERE user_id = ? ORDER BY placed_at DESC LIMIT ?").all(user.id, limit);
  return rows.map(mapOrder);
}

/** Preference memory: the user's most frequent dishes and restaurants from past orders. */
export function orderHistory(user: User) {
  const orders = listOrders(user, 50).filter((o) => o.status !== "CANCELLED");
  const dishCount = new Map<string, { dish_id: string; name: string; restaurant_id: string; restaurant: string; times: number }>();
  const restCount = new Map<string, { restaurant_id: string; name: string; times: number }>();
  for (const o of orders) {
    const rc = restCount.get(o.restaurant.id) ?? { restaurant_id: o.restaurant.id, name: o.restaurant.name, times: 0 };
    rc.times++;
    restCount.set(o.restaurant.id, rc);
    for (const i of o.items) {
      const dc = dishCount.get(i.dish_id) ?? { dish_id: i.dish_id, name: i.name, restaurant_id: o.restaurant.id, restaurant: o.restaurant.name, times: 0 };
      dc.times += i.quantity;
      dishCount.set(i.dish_id, dc);
    }
  }
  return {
    order_count: orders.length,
    usual_dishes: [...dishCount.values()].sort((a, b) => b.times - a.times).slice(0, 5),
    favourite_restaurants: [...restCount.values()].sort((a, b) => b.times - a.times).slice(0, 3),
    recent_orders: orders.slice(0, 5).map((o) => ({ order_id: o.order_id, restaurant: o.restaurant.name, total: o.total, status: o.status, placed_at: o.placed_at, items: o.items.map((i: any) => `${i.quantity} x ${i.name}`) })),
  };
}

export function cancelOrder(user: User, orderId: string) {
  return tx(() => {
    const o = getOrder(user, orderId);
    if (!CANCELLABLE.includes(o.status))
      fail("CANNOT_CANCEL", `Order is ${o.status}; it can only be cancelled while PLACED or ACCEPTED.`, { status: o.status });
    setStatus(o.order_id, "CANCELLED");
    const updated = getOrder(user, orderId);
    queueMicrotask(() => bus.emit("order", { userId: user.id, order: updated }));
    return updated;
  });
}

// ---------- simulator ----------

function dwellSec(status: OrderStatus): number {
  const s = config.sim;
  return { PLACED: s.placedSec, ACCEPTED: s.acceptedSec, PREPARING: s.preparingSec, OUT_FOR_DELIVERY: s.outForDeliverySec }[status as string] ?? Infinity;
}

function setStatus(orderId: string, status: OrderStatus) {
  const o = db.prepare("SELECT history FROM orders WHERE id = ?").get(orderId) as any;
  const history = JSON.parse(o.history);
  const ts = nowIso();
  history.push({ status, at: ts });
  db.prepare("UPDATE orders SET status = ?, history = ?, status_changed_at = ? WHERE id = ?").run(status, JSON.stringify(history), ts, orderId);
}

/** Advance one order as far as elapsed time allows. Returns true if it changed. */
function advance(orderId: string): boolean {
  let changed = false;
  for (let i = 0; i < ORDER_FLOW.length; i++) {
    const o = db.prepare("SELECT status, status_changed_at, user_id FROM orders WHERE id = ?").get(orderId) as any;
    if (!o) return false;
    const idx = ORDER_FLOW.indexOf(o.status);
    if (idx < 0 || idx === ORDER_FLOW.length - 1) break;
    if ((Date.now() - Date.parse(o.status_changed_at)) / 1000 < dwellSec(o.status)) break;
    setStatus(orderId, ORDER_FLOW[idx + 1]);
    changed = true;
    const user = getUser(o.user_id);
    if (user) bus.emit("order", { userId: user.id, order: getOrder(user, orderId) });
  }
  return changed;
}

export function startSimulator() {
  const timer = setInterval(() => {
    const active = db.prepare("SELECT id FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED')").all() as any[];
    for (const { id } of active) advance(id);
  }, config.sim.tickMs);
  timer.unref();
  return () => clearInterval(timer);
}
