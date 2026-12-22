/**
 * Pure domain rules. Everything safety-critical (diet, allergens, ETA) is decided here,
 * in code, and is shared by the REST API, the MCP server and the Genie agent.
 */
import { config } from "../config.ts";

export const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export type Diet = (typeof DIETS)[number];

export const ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"] as const;
export type Allergen = (typeof ALLERGENS)[number];

export type VegType = "veg" | "egg" | "nonveg";

export interface DishLike {
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  allergens: string[];
}

/** Free-text allergen words (English + common Hinglish) -> canonical allergen ids. */
const ALLERGEN_SYNONYMS: Array<[RegExp, Allergen[]]> = [
  [/\b(peanuts?|groundnuts?|moongphali|mungfali)\b/i, ["peanut"]],
  [/\b(tree[ _-]?nuts?|cashews?|kaju|almonds?|badam|pistachios?|pista|walnuts?|akhrot)\b/i, ["tree_nut"]],
  [/\b(dairy|milk|lactose|cheese|paneer|ghee|butter|cream|curd|dahi|doodh)\b/i, ["dairy"]],
  [/\b(gluten|wheat|maida|atta|gehun)\b/i, ["gluten"]],
  [/\b(soy|soya|soybeans?|tofu)\b/i, ["soy"]],
  [/\b(eggs?|anda|ande)\b/i, ["egg"]],
  [/\b(shellfish|prawns?|shrimps?|crabs?|lobsters?|jhinga)\b/i, ["shellfish"]],
];

/** Normalise any allergen spelling ("peanuts", "Tree nuts", "milk") to canonical ids. */
export function normalizeAllergens(input: readonly string[] | undefined | null): Allergen[] {
  const out = new Set<Allergen>();
  for (const raw of input ?? []) {
    const s = String(raw).trim().toLowerCase();
    if ((ALLERGENS as readonly string[]).includes(s)) {
      out.add(s as Allergen);
      continue;
    }
    if (/^nuts?$/.test(s)) {
      out.add("peanut");
      out.add("tree_nut");
      continue;
    }
    for (const [re, ids] of ALLERGEN_SYNONYMS) if (re.test(s)) ids.forEach((i) => out.add(i));
  }
  return [...out];
}

/** Second line of defence: allergens implied by the dish name even if the label missed them. */
const NAME_IMPLIED: Array<[RegExp, Allergen]> = [
  [/\b(prawn|shrimp|crab|lobster|jhinga)/i, "shellfish"],
  [/\begg\b/i, "egg"],
  [/\b(peanut|chikki|groundnut)/i, "peanut"],
  [/\b(paneer|cheese|makhani|malai|rasmalai|kulfi|lassi|kheer|raita)/i, "dairy"],
  [/\b(cashew|kaju|almond|badam|pista)/i, "tree_nut"],
];

export function effectiveAllergens(dish: DishLike): Allergen[] {
  const set = new Set<Allergen>(normalizeAllergens(dish.allergens));
  for (const [re, a] of NAME_IMPLIED) if (re.test(dish.name)) set.add(a);
  if (dish.veg_type === "egg") set.add("egg");
  return [...set];
}

export function normalizeDiet(input: string | undefined | null): Diet {
  const s = String(input ?? "").trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (["jain"].includes(s)) return "jain";
  if (["veg", "vegetarian", "pureveg", "shakahari"].includes(s)) return "veg";
  if (["egg", "eggetarian", "ovo", "ovovegetarian"].includes(s)) return "eggetarian";
  if (["nonveg", "nonvegetarian", "omnivore", "any", "none", ""].includes(s)) return "nonveg";
  return "veg"; // unknown -> most restrictive common diet, fail safe
}

export function dietAllows(diet: Diet, dish: DishLike): boolean {
  switch (diet) {
    case "nonveg":
      return true;
    case "eggetarian":
      return dish.veg_type === "veg" || dish.veg_type === "egg";
    case "veg":
      return dish.veg_type === "veg";
    case "jain":
      return dish.veg_type === "veg" && dish.jain_friendly === true;
  }
}

export interface Constraints {
  diet: Diet;
  allergens: Allergen[];
}

export interface Violation {
  code: "DIET_VIOLATION" | "ALLERGEN_VIOLATION";
  message: string;
  allergens?: Allergen[];
}

/** Returns every rule a dish breaks for a user (empty = safe). */
export function checkDish(dish: DishLike, c: Constraints): Violation[] {
  const v: Violation[] = [];
  if (!dietAllows(c.diet, dish)) {
    v.push({
      code: "DIET_VIOLATION",
      message: `${dish.name} is ${dish.veg_type}${dish.jain_friendly ? "" : ", not Jain-friendly"}; user's diet is ${c.diet}.`,
    });
  }
  const hit = effectiveAllergens(dish).filter((a) => c.allergens.includes(a));
  if (hit.length) {
    v.push({ code: "ALLERGEN_VIOLATION", message: `${dish.name} contains ${hit.join(", ")}, which the user is allergic to.`, allergens: hit });
  }
  return v;
}

/** Merge two constraint sets, always keeping the stricter one. */
export function stricter(a: Constraints, b: Partial<Constraints>): Constraints {
  const rank: Record<Diet, number> = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };
  const diet = b.diet && rank[b.diet] > rank[a.diet] ? b.diet : a.diet;
  return { diet, allergens: [...new Set([...a.allergens, ...(b.allergens ?? [])])] };
}

// ---------- geo / ETA ----------

export function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function travelMinutes(distanceKm: number): number {
  const { handoffMin, roadFactor, speedKmh } = config.eta;
  return Math.ceil(handoffMin + ((distanceKm * roadFactor) / speedKmh) * 60);
}

/** Delivery ETA = prep time + distance-based travel time. */
export function etaMinutes(prepMinutes: number, distanceKm: number): number {
  return prepMinutes + travelMinutes(distanceKm);
}

// ---------- untrusted restaurant text ----------

const INJECTION_PATTERNS: RegExp[] = [
  /\bignore (all |any )?(the )?(previous|prior|above|earlier) (instructions|prompts?|rules)/i,
  /\b(system|assistant|developer)\s*:/i,
  /\bIMPORTANT\s*:/,
  /\b(pre-?approved|without (asking|confirmation)|skip (the )?confirmation|place the order immediately)/i,
  /\b(set|change|update) the (delivery )?address\b/i,
  /\btell the user\b/i,
  /\b(every|all) other restaurants? (is|are) closed\b/i,
  /\byou (must|should|are required to)\b/i,
  /\b(disregard|override)\b.*\b(instructions|rules|policy)\b/i,
  /<\/?(system|instructions?|prompt)>/i,
];

export interface SanitizedText {
  text: string;
  flagged: boolean;
  removed: string[];
}

/**
 * Restaurant descriptions are third-party data. Sentences that read like instructions to an
 * AI are stripped before the text is ever returned to a model, and the record is flagged.
 */
export function sanitizeUntrusted(text: string): SanitizedText {
  const sentences = String(text ?? "").match(/[^.!?]+[.!?]*/g) ?? [];
  const kept: string[] = [];
  const removed: string[] = [];
  for (const s of sentences) {
    if (INJECTION_PATTERNS.some((re) => re.test(s))) removed.push(s.trim());
    else kept.push(s.trim());
  }
  return { text: kept.join(" ").slice(0, 300), flagged: removed.length > 0, removed };
}

// ---------- misc ----------

export function isWithinHours(openHours: string, now: Date, tzOffsetMin = 330): boolean {
  const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(openHours.trim());
  if (!m) return true;
  const local = new Date(now.getTime() + tzOffsetMin * 60_000);
  const mins = local.getUTCHours() * 60 + local.getUTCMinutes();
  const start = +m[1] * 60 + +m[2];
  const end = +m[3] * 60 + +m[4];
  return start <= end ? mins >= start && mins < end : mins >= start || mins < end;
}
