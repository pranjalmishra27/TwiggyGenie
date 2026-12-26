import { test } from "node:test";
import assert from "node:assert/strict";
import { decidePlaceOrder, isAffirmative, mergeConstraints, parseConstraints, type PendingPreview } from "../src/agent/guards.ts";

test("affirmations", () => {
  for (const y of ["yes", "Yes!", "yep", "ok place it", "go ahead", "haan", "haan order kar do", "theek hai", "confirm", "sure, go ahead", "👍"]) assert.equal(isAffirmative(y), true, y);
  for (const n of ["no", "yes but make it two", "wait", "not yet", "what's the eta?", "change it to paneer", "nahi", "ok but cheaper", "", "make it two"]) assert.equal(isAffirmative(n), false, n);
});

test("parse constraints from chat", () => {
  const c = parseConstraints("order something spicy under 300 that arrives in 30 minutes, no peanuts, I'm vegetarian");
  assert.deepEqual(c.allergens, ["peanut"]);
  assert.equal(c.diet, "veg");
  assert.equal(c.maxTotal, 300);
  assert.equal(parseConstraints("arrives within 30 minutes").maxTotal, undefined);
  assert.deepEqual(parseConstraints("chinese food, I am allergic to soy").allergens, ["soy"]);
  assert.deepEqual(parseConstraints("jain food, gluten free"), { allergens: ["gluten"], diet: "jain", maxTotal: undefined });
  assert.deepEqual(parseConstraints("a vegetarian dinner without dairy under 350"), { allergens: ["dairy"], diet: "veg", maxTotal: 350 });
  assert.equal(parseConstraints("chicken biryani, I'm non-veg").diet, undefined);
  assert.equal(parseConstraints("veg biryani please").diet, undefined);
  assert.equal(parseConstraints("300 ke andar kuch teekha").maxTotal, 300);
  assert.deepEqual(parseConstraints("bina peanut ke").allergens, ["peanut"]);
  assert.equal(parseConstraints("order 10 paneer biryanis for the office").maxTotal, undefined);
});

test("constraints only tighten", () => {
  const a = mergeConstraints({ allergens: ["peanut"], diet: "jain" }, { allergens: ["soy"], diet: "veg" });
  assert.deepEqual(a, { allergens: ["peanut", "soy"], diet: "jain", maxTotal: undefined });
  assert.equal(mergeConstraints({ allergens: [], maxTotal: 300 }, { allergens: [], maxTotal: 500 }).maxTotal, 500);
});

const pending = (o: Partial<PendingPreview> = {}): PendingPreview => ({ confirmation_id: "cnf_1", total: 400, high_value: false, over_budget: false, shownInTurn: 1, yesCount: 0, lastYesTurn: -1, ...o });

test("place_order gate", () => {
  assert.equal(decidePlaceOrder(null, 2, undefined).allow, false);
  // same turn as preview -> blocked
  assert.equal(decidePlaceOrder(pending({ shownInTurn: 2 }), 2, "cnf_1").allow, false);
  // next turn but user didn't say yes
  assert.equal(decidePlaceOrder(pending(), 2, "cnf_1").allow, false);
  // explicit yes in this turn
  const ok = decidePlaceOrder(pending({ yesCount: 1, lastYesTurn: 2 }), 2, "cnf_1");
  assert.equal(ok.allow, true);
  // mismatched id
  assert.equal(decidePlaceOrder(pending({ yesCount: 1, lastYesTurn: 2 }), 2, "cnf_other").allow, false);
  // high value needs two yeses, and then acknowledges in code
  assert.equal(decidePlaceOrder(pending({ high_value: true, total: 2600, yesCount: 1, lastYesTurn: 2 }), 2, "cnf_1").allow, false);
  const hv = decidePlaceOrder(pending({ high_value: true, total: 2600, yesCount: 2, lastYesTurn: 3 }), 3, "cnf_1");
  assert.equal(hv.allow, true);
  assert.equal(hv.allow && hv.args.acknowledge_high_value, true);
});
