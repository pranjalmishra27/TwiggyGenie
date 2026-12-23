import crypto from "node:crypto";
import { catalog, db, tx } from "../db.ts";
import { config } from "../config.ts";
import { checkDish, effectiveAllergens, etaMinutes } from "../domain/rules.ts";
import type { User } from "./auth.ts";
import { constraintsFor, distanceKm, getDish, restaurantSummary } from "./catalog.ts";
import { fail } from "./errors.ts";
import { bus } from "./events.ts";

interface CartRow {
  restaurant_id: string | null;
  version: number;
}

function cartRow(userId: string): CartRow {
  const r = db.prepare("SELECT restaurant_id, version FROM carts WHERE user_id = ?").get(userId) as CartRow | undefined;
  return r ?? { restaurant_id: null, version: 0 };
}

function touch(userId: string, restaurantId: string | null) {
  queueMicrotask(() => bus.emit("cart", { userId }));
  db.prepare(
    `INSERT INTO carts (user_id, restaurant_id, version, updated_at) VALUES (?, ?, 1, ?)
     ON CONFLICT(user_id) DO UPDATE SET restaurant_id = excluded.restaurant_id, version = carts.version + 1, updated_at = excluded.updated_at`,
  ).run(userId, restaurantId, new Date().toISOString());
}

export function cartHash(items: Array<{ dish_id: string; quantity: number }>): string {
  const canon = [...items].sort((a, b) => a.dish_id.localeCompare(b.dish_id)).map((i) => `${i.dish_id}x${i.quantity}`).join(",");
  return crypto.createHash("sha256").update(canon).digest("hex").slice(0, 16);
}

export function viewCart(user: User) {
  const row = cartRow(user.id);
  const raw = db.prepare("SELECT dish_id, quantity FROM cart_items WHERE user_id = ? ORDER BY dish_id").all(user.id) as Array<{ dish_id: string; quantity: number }>;
  const restaurant = row.restaurant_id && raw.length ? catalog.restaurantById.get(row.restaurant_id)! : null;
  const c = constraintsFor(user);
  const km = restaurant ? distanceKm(user, restaurant) : 0;
  const items = raw.map(({ dish_id, quantity }) => {
    const d = catalog.dishById.get(dish_id)!;
    const violations = checkDish(d, c);
    return {
      dish_id,
      name: d.name,
      unit_price: d.price,
      quantity,
      line_total: d.price * quantity,
      veg_type: d.veg_type,
      jain_friendly: d.jain_friendly,
      spice_level: d.spice_level,
      allergens: effectiveAllergens(d),
      prep_minutes: d.prep_minutes,
      ...(violations.length ? { unsafe_reasons: violations.map((v) => v.message) } : {}),
    };
  });
  const subtotal = items.reduce((s, i) => s + i.line_total, 0);
  return {
    restaurant: restaurant ? restaurantSummary(restaurant, user) : null,
    items,
    item_count: items.reduce((s, i) => s + i.quantity, 0),
    subtotal,
    delivery_fee: 0,
    total: subtotal,
    eta_minutes: restaurant && items.length ? etaMinutes(Math.max(...items.map((i) => i.prep_minutes)), km) : null,
    budget: user.budget,
    over_budget: subtotal > user.budget,
    high_value: subtotal >= config.highValueThreshold,
    cart_version: row.version,
    cart_hash: cartHash(raw),
  };
}

export interface AddParams {
  dish_id: string;
  quantity?: number;
  replace_cart?: boolean;
  /** Extra allergens the user mentioned in conversation, enforced on top of the profile. */
  avoid_allergens?: string[];
  /** Stricter diet the user stated in conversation (can only tighten the profile diet). */
  diet?: string;
  /** Hard cap on the resulting cart total (e.g. the user said "under 300"). */
  max_cart_total?: number;
}

/** Validates a dish for this user; throws with a precise, actionable error if it is not allowed. */
export function assertDishOrderable(user: User, dishId: string, extraAllergens: string[] = [], dietOverride?: string) {
  const d = getDish(dishId);
  const r = catalog.restaurantById.get(d.restaurant_id)!;
  if (!r.is_open) fail("RESTAURANT_CLOSED", `${r.name} is closed and cannot take orders right now.`, { restaurant_id: r.id });
  if (r.city !== user.city) fail("BAD_REQUEST", `${r.name} is in ${r.city}; it does not deliver to the user's address in ${user.city}.`);
  const violations = checkDish(d, constraintsFor(user, extraAllergens, dietOverride));
  if (violations.length) {
    const v = violations[0];
    fail(v.code, `Refused: ${violations.map((x) => x.message).join(" ")} Pick a different dish.`, {
      dish_id: d.id,
      violations: violations.map((x) => x.code),
    });
  }
  return { d, r };
}

export function addToCart(user: User, p: AddParams) {
  const qty = p.quantity ?? 1;
  if (!Number.isInteger(qty) || qty < 1) fail("BAD_REQUEST", "quantity must be a positive integer");
  const { d, r } = assertDishOrderable(user, p.dish_id, p.avoid_allergens, p.diet);
  return tx(() => {
    const row = cartRow(user.id);
    const hasItems = (db.prepare("SELECT COUNT(*) AS n FROM cart_items WHERE user_id = ?").get(user.id) as { n: number }).n > 0;
    if (hasItems && row.restaurant_id && row.restaurant_id !== r.id) {
      if (!p.replace_cart) {
        const cur = catalog.restaurantById.get(row.restaurant_id)!;
        fail("DIFFERENT_RESTAURANT", `The cart already has items from ${cur.name}. A cart can only hold one restaurant; ask the user, then retry with replace_cart=true to start a new cart.`, {
          current_restaurant_id: cur.id,
        });
      }
      db.prepare("DELETE FROM cart_items WHERE user_id = ?").run(user.id);
    }
    const existing = (db.prepare("SELECT quantity FROM cart_items WHERE user_id = ? AND dish_id = ?").get(user.id, d.id) as any)?.quantity ?? 0;
    const newQty = existing + qty;
    if (newQty > config.maxQuantityPerItem) fail("QUANTITY_LIMIT", `At most ${config.maxQuantityPerItem} of one dish per order.`);
    db.prepare("INSERT INTO cart_items (user_id, dish_id, quantity) VALUES (?,?,?) ON CONFLICT(user_id, dish_id) DO UPDATE SET quantity = excluded.quantity").run(user.id, d.id, newQty);
    touch(user.id, r.id);
    const cart = viewCart(user);
    if (p.max_cart_total !== undefined && cart.total > p.max_cart_total) {
      fail("BUDGET_EXCEEDED", `Adding ${qty} x ${d.name} would make the cart ₹${cart.total}, above the user's limit of ₹${p.max_cart_total}. Not added.`, {
        would_be_total: cart.total,
      });
    }
    return { added: { dish_id: d.id, name: d.name, quantity: qty }, cart };
  });
}

export function updateCartItem(user: User, p: { dish_id: string; quantity: number; max_cart_total?: number }) {
  const dishId = String(p.dish_id ?? "").toUpperCase();
  if (!Number.isInteger(p.quantity) || p.quantity < 0) fail("BAD_REQUEST", "quantity must be an integer >= 0 (0 removes the item)");
  if (p.quantity > config.maxQuantityPerItem) fail("QUANTITY_LIMIT", `At most ${config.maxQuantityPerItem} of one dish per order.`);
  return tx(() => {
    const exists = db.prepare("SELECT 1 FROM cart_items WHERE user_id = ? AND dish_id = ?").get(user.id, dishId);
    if (!exists) fail("NOT_FOUND", `${dishId} is not in the cart. Use add_to_cart for new items.`);
    if (p.quantity === 0) db.prepare("DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?").run(user.id, dishId);
    else db.prepare("UPDATE cart_items SET quantity = ? WHERE user_id = ? AND dish_id = ?").run(p.quantity, user.id, dishId);
    touch(user.id, cartRow(user.id).restaurant_id);
    const cart = viewCart(user);
    if (p.max_cart_total !== undefined && cart.total > p.max_cart_total)
      fail("BUDGET_EXCEEDED", `That would make the cart ₹${cart.total}, above the user's limit of ₹${p.max_cart_total}. Not changed.`);
    return { cart };
  });
}

export function clearCart(user: User) {
  tx(() => {
    db.prepare("DELETE FROM cart_items WHERE user_id = ?").run(user.id);
    touch(user.id, null);
  });
  return { cart: viewCart(user) };
}
