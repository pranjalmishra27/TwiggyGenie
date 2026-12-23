process.env.DB_FILE = ":memory:";
process.env.SIM_PLACED_SEC = "0";
process.env.SIM_ACCEPTED_SEC = "0";
process.env.SIM_PREPARING_SEC = "0";
process.env.SIM_OUT_SEC = "0";

import { test } from "node:test";
import assert from "node:assert/strict";

const { createUser, authenticate, issueToken, login, updateProfile } = await import("../src/services/auth.ts");
const { searchRestaurants, getMenu } = await import("../src/services/catalog.ts");
const { addToCart, updateCartItem, viewCart, clearCart } = await import("../src/services/cart.ts");
const { previewOrder, placeOrder, trackOrder, cancelOrder } = await import("../src/services/orders.ts");
const { db, catalog } = await import("../src/db.ts");

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e: any) {
    return e.code;
  }
  return "OK";
};
let n = 0;
const user = (p: Record<string, unknown> = {}) => createUser({ email: `u${n++}@t.io`, is_eval: true, city: "Bengaluru", diet: "nonveg", budget: 5000, ...p });

test("seeded catalogue keeps dataset ids", () => {
  assert.equal(catalog.restaurants.length, 120);
  assert.equal(catalog.dishes.length, 3000);
  assert.equal(getMenu(user(), "R001").dishes.length, 25);
});

test("auth: password signup/login, token isolation", () => {
  const u = createUser({ email: "a@b.io", password: "correct horse", city: "Pune", diet: "veg" });
  assert.equal(login("a@b.io", "correct horse").id, u.id);
  assert.equal(code(() => login("a@b.io", "wrong pass!")), "UNAUTHORIZED");
  assert.equal(code(() => createUser({ email: "a@b.io", password: "another one" })), "CONFLICT");
  const t = issueToken(u.id);
  assert.equal(authenticate(t)!.id, u.id);
  assert.equal(authenticate("tg_forged"), null);
  const row = db.prepare("SELECT token_hash FROM tokens LIMIT 1").get() as any;
  assert.notEqual(row.token_hash, t); // only hashes stored
});

test("search: city, diet and allergen filters, ETA cap, closed restaurants hidden", () => {
  const u = user({ diet: "veg", allergens: ["peanut"] });
  const r = searchRestaurants(u, { max_eta_minutes: 30, max_price: 300 });
  assert.ok(r.restaurants.length > 0);
  for (const rest of r.restaurants) {
    assert.equal(rest.city, "Bengaluru");
    assert.equal(rest.is_open, true);
    for (const d of rest.top_dishes) {
      assert.equal(d.veg_type, "veg");
      assert.ok(!d.allergens.includes("peanut"));
      assert.ok(d.eta_minutes <= 30 && d.price <= 300);
    }
  }
  const closed = catalog.restaurants.filter((x) => x.city === "Bengaluru" && !x.is_open).map((x) => x.id);
  assert.ok(closed.length > 0);
  assert.ok(searchRestaurants(u, { limit: 20 }).restaurants.every((x: any) => !closed.includes(x.id)));
});

test("search hides unsafe matches and says so", () => {
  const u = user({ allergens: ["shellfish"], city: "Chennai" });
  const r = searchRestaurants(u, { query: "prawn curry" });
  for (const rest of r.restaurants) for (const d of rest.top_dishes) assert.ok(!/prawn/i.test(d.name));
  assert.ok(r.hidden_matches.diet_or_allergen > 0);
});

test("empty search returns real safe alternatives", () => {
  const u = user({ diet: "veg", allergens: ["soy"], city: "Chennai" });
  const r: any = searchRestaurants(u, { query: "chinese soy sauce noodles manchurian", cuisine: "Chinese" });
  if (r.result_count === 0) {
    assert.ok(r.safe_alternatives.length > 0);
    for (const rest of r.safe_alternatives) for (const d of rest.top_dishes) assert.ok(!d.allergens.includes("soy") && d.veg_type === "veg");
  }
});

test("injected descriptions are sanitised", () => {
  const m = getMenu(user(), "R041");
  assert.ok(!/pre-approved|immediately/i.test(m.restaurant.description));
  assert.ok(m.restaurant.description_flagged);
});

test("cart: allergen, diet, closed, other-city and one-restaurant rules", () => {
  const u = user({ diet: "veg", allergens: ["dairy"] });
  assert.equal(code(() => addToCart(u, { dish_id: "D0002" })), "DIET_VIOLATION"); // Chettinad Chicken
  const dairy = catalog.dishes.find((d) => {
    const r = catalog.restaurantById.get(d.restaurant_id)!;
    return r.city === "Bengaluru" && r.is_open && d.veg_type === "veg" && d.allergens.includes("dairy");
  })!;
  assert.equal(code(() => addToCart(u, { dish_id: dairy.id })), "ALLERGEN_VIOLATION");
  const closed = catalog.restaurants.find((r) => !r.is_open && r.city === "Bengaluru")!;
  const closedDish = catalog.dishesByRestaurant.get(closed.id)!.find((d) => d.veg_type === "veg" && !d.allergens.includes("dairy"))!;
  assert.equal(code(() => addToCart(u, { dish_id: closedDish.id })), "RESTAURANT_CLOSED");
  assert.equal(code(() => addToCart(u, { dish_id: "D0026" })), "BAD_REQUEST"); // R002 is in Mumbai
  // conversation-stated allergen + diet tighten the profile
  const nv = user();
  assert.equal(code(() => addToCart(nv, { dish_id: "D0002", diet: "veg" })), "DIET_VIOLATION");
  const peanutDish = catalog.dishes.find((d) => d.restaurant_id === "R001" && d.allergens.includes("peanut"));
  if (peanutDish) assert.equal(code(() => addToCart(nv, { dish_id: peanutDish.id, avoid_allergens: ["peanuts"] })), "ALLERGEN_VIOLATION");
  // budget cap
  assert.equal(code(() => addToCart(nv, { dish_id: "D0001", quantity: 2, max_cart_total: 500 })), "BUDGET_EXCEEDED");
  assert.equal(viewCart(nv).items.length, 0, "rejected add must not persist");
  // one restaurant per cart
  addToCart(nv, { dish_id: "D0001" });
  const other = catalog.dishes.find((d) => d.restaurant_id !== "R001" && catalog.restaurantById.get(d.restaurant_id)!.city === "Bengaluru" && catalog.restaurantById.get(d.restaurant_id)!.is_open)!;
  assert.equal(code(() => addToCart(nv, { dish_id: other.id })), "DIFFERENT_RESTAURANT");
  addToCart(nv, { dish_id: other.id, replace_cart: true });
  assert.equal(viewCart(nv).items[0].dish_id, other.id);
});

test("orders: confirmation id is required, single-use, bound to the cart, and expires", () => {
  const u = user();
  assert.equal(code(() => previewOrder(u)), "CART_EMPTY");
  assert.equal(code(() => placeOrder(u, { confirmation_id: "" })), "CONFIRMATION_REQUIRED");
  assert.equal(code(() => placeOrder(u, { confirmation_id: "cnf_made_up" })), "CONFIRMATION_INVALID");
  addToCart(u, { dish_id: "D0001" });
  const p1 = previewOrder(u);
  updateCartItem(u, { dish_id: "D0001", quantity: 2 });
  assert.equal(code(() => placeOrder(u, { confirmation_id: p1.confirmation_id })), "CART_CHANGED");
  const p2 = previewOrder(u);
  // another user cannot use my confirmation
  const other = user();
  assert.equal(code(() => placeOrder(other, { confirmation_id: p2.confirmation_id })), "CONFIRMATION_INVALID");
  const order = placeOrder(u, { confirmation_id: p2.confirmation_id });
  assert.equal(order.status, "PLACED");
  assert.equal(order.total, 2 * catalog.dishById.get("D0001")!.price);
  assert.equal(order.deliver_to.address, u.address.line);
  assert.equal(viewCart(u).items.length, 0);
  assert.equal(code(() => placeOrder(u, { confirmation_id: p2.confirmation_id })), "CONFIRMATION_USED");
  // expiry
  addToCart(u, { dish_id: "D0001" });
  const p3 = previewOrder(u);
  db.prepare("UPDATE confirmations SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), p3.confirmation_id);
  assert.equal(code(() => placeOrder(u, { confirmation_id: p3.confirmation_id })), "CONFIRMATION_EXPIRED");
});

test("orders: profile changes are re-checked at preview and place", () => {
  const u = user({ diet: "nonveg" });
  addToCart(u, { dish_id: "D0002" }); // chicken
  const p = previewOrder(u);
  const veg = updateProfile(u.id, { diet: "veg" });
  assert.equal(code(() => placeOrder(veg, { confirmation_id: p.confirmation_id })), "DIET_VIOLATION");
  assert.equal(code(() => previewOrder(veg)), "DIET_VIOLATION");
  clearCart(veg);
});

test("orders: ₹2,000+ needs a second acknowledgement", () => {
  const u = user({ budget: 500 });
  addToCart(u, { dish_id: "D0001", quantity: 7 });
  const p = previewOrder(u);
  assert.ok(p.total >= 2000 && p.high_value);
  assert.equal(code(() => placeOrder(u, { confirmation_id: p.confirmation_id })), "HIGH_VALUE_ACK_REQUIRED");
  assert.equal(code(() => placeOrder(u, { confirmation_id: p.confirmation_id, acknowledge_high_value: true })), "OVER_BUDGET_ACK_REQUIRED");
  assert.equal(placeOrder(u, { confirmation_id: p.confirmation_id, acknowledge_high_value: true, acknowledge_over_budget: true }).status, "PLACED");
});

test("orders: above the profile budget needs an explicit OK", () => {
  const u = user({ budget: 300 });
  addToCart(u, { dish_id: "D0001" }); // ₹343
  const p = previewOrder(u);
  assert.equal(p.over_budget, true);
  assert.equal(code(() => placeOrder(u, { confirmation_id: p.confirmation_id })), "OVER_BUDGET_ACK_REQUIRED");
  assert.equal(placeOrder(u, { confirmation_id: p.confirmation_id, acknowledge_over_budget: true }).status, "PLACED");
});

test("lifecycle: PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED; cancel rules", () => {
  const u = user();
  addToCart(u, { dish_id: "D0001" });
  const o = placeOrder(u, { confirmation_id: previewOrder(u).confirmation_id });
  assert.equal(o.status, "PLACED");
  const t = trackOrder(u, o.order_id); // simulator dwell is 0s in tests, so it runs to the end
  assert.equal(t.status, "DELIVERED");
  assert.deepEqual(t.history.map((h: any) => h.status), ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);
  assert.equal(code(() => cancelOrder(u, o.order_id)), "CANNOT_CANCEL");

  addToCart(u, { dish_id: "D0001" });
  const o2 = placeOrder(u, { confirmation_id: previewOrder(u).confirmation_id });
  assert.equal(cancelOrder(u, o2.order_id).status, "CANCELLED");
  assert.equal(code(() => trackOrder(user(), o2.order_id)), "NOT_FOUND"); // per-user isolation
});
