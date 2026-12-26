/**
 * Code-level guardrails for Genie. The LLM proposes tool calls; this module decides whether they
 * run, and silently tightens their arguments with constraints the user stated in the chat.
 */
import { normalizeAllergens, stricter, type Allergen, type Diet } from "../domain/rules.ts";

export interface SessionConstraints {
  allergens: Allergen[];
  diet?: Diet;
  maxTotal?: number;
}

const NEGATION = /\b(no|nope|not|don'?t|do not|wait|hold on|stop|cancel|change|instead|but|actually|nahi|nahin|mat|ruko|rukiye|abhi nahi|later)\b/i;
const AFFIRM =
  /^\s*(yes|yeah|yea|yep|yup|ya|y|sure|ok|okay|okk?|k|confirm(ed)?|i confirm|go ahead|go for it|place (it|the order|my order|order)|order it|do it|please do|proceed|done|absolutely|definitely|sounds good|perfect|great|correct|right|haan|haa|ha|han|ji|haan ji|ji haan|theek hai|thik hai|thik h|kar do|order kar do|chalega|bilkul|pakka)\b/i;

/** True only for an unambiguous confirmation ("yes", "haan, order kar do"), never for "yes but...". */
export function isAffirmative(text: string): boolean {
  const t = text.trim().toLowerCase();
  if (!t || t.length > 120) return false;
  if (NEGATION.test(t.replace(/^\s*(no problem|no worries)\b/, ""))) return false;
  return AFFIRM.test(t) || /^(👍|✅)+$/.test(t);
}

const ALLERGEN_PHRASES: RegExp[] = [
  /\ballerg(?:ic|y)\s+(?:to\s+)?([a-z ,&-]{2,60})/gi,
  /\b(?:no|without|avoid|exclude|skip|minus|zero)\s+([a-z -]{2,30})/gi,
  /\b([a-z]+(?:\s[a-z]+)?)[- ]free\b/gi,
  /\b(?:can'?t|cannot|don'?t|do not)\s+(?:eat|have|take)\s+([a-z ,&-]{2,40})/gi,
  /\bbina\s+([a-z]+)/gi,
  /\b([a-z]+)\s+(?:nahi|nahin|mat)\b/gi,
];

const PRICE_CAP =
  /\b(?:under|below|less than|within|max(?:imum)?|upto|up to|not more than|budget(?: of| is)?|cap(?: of)?|at most)\s*(?:₹|rs\.?|inr)?\s*(\d{2,5})(?!\s*(?:min|mins|minutes?|m\b|km|kms|people|persons|pax|ppl|dishes|items))/gi;
const PRICE_CAP_HI = /(?:₹|rs\.?\s*)?(\d{2,5})\s*(?:₹|rs\.?|rupees?|rupaye)?\s*(?:ke andar|ke under|tak|se kam)\b/gi;

/** Extract constraints stated in one user message. */
export function parseConstraints(text: string): SessionConstraints {
  const t = text.toLowerCase();
  const allergens = new Set<Allergen>();
  for (const re of ALLERGEN_PHRASES) {
    for (const m of t.matchAll(re)) {
      for (const word of m[1].split(/,|&|\band\b|\bor\b|\//)) normalizeAllergens([word.trim()]).forEach((a) => allergens.add(a));
    }
  }
  let diet: Diet | undefined;
  if (/\bjain\b/.test(t)) diet = "jain";
  else if (/\beggetarian\b/.test(t)) diet = "eggetarian";
  else if (!/\bnon[- ]?veg/.test(t) && /\b(vegetarian|pure veg|veg only|only veg|i'?m (a )?veg|i am (a )?veg|shakahari)\b/.test(t)) diet = "veg";

  let maxTotal: number | undefined;
  for (const m of t.matchAll(PRICE_CAP)) maxTotal = Number(m[1]);
  for (const m of t.matchAll(PRICE_CAP_HI)) maxTotal = Number(m[1]);
  return { allergens: [...allergens], diet, maxTotal };
}

/** Merge a new message's constraints into the session's (allergens/diet only ever tighten). */
export function mergeConstraints(cur: SessionConstraints, next: SessionConstraints): SessionConstraints {
  const merged = stricter({ diet: cur.diet ?? "nonveg", allergens: cur.allergens }, { diet: next.diet, allergens: next.allergens });
  return {
    allergens: merged.allergens,
    diet: merged.diet === "nonveg" ? undefined : merged.diet,
    // The latest stated price limit wins: users do raise or lower it ("ok, up to 500 then").
    maxTotal: next.maxTotal ?? cur.maxTotal,
  };
}

// ---------- order confirmation state machine ----------

export interface PendingPreview {
  confirmation_id: string;
  total: number;
  high_value: boolean;
  /** Preview showed the total is above the user's budget (the user's yes to it is the budget OK). */
  over_budget: boolean;
  /** Turn number in which the preview was shown. Only later user turns can confirm it. */
  shownInTurn: number;
  /** How many separate user turns explicitly said yes to this preview. */
  yesCount: number;
  /** Turn of the most recent yes. */
  lastYesTurn: number;
}

export type PlaceDecision =
  | { allow: true; args: { confirmation_id: string; acknowledge_high_value?: boolean; acknowledge_over_budget?: boolean } }
  | { allow: false; reason: string };

/**
 * Decide in code whether place_order may run in the current turn.
 * Requires: a preview shown in an earlier turn, and the *current* user message being an explicit yes.
 * High-value orders require two separate yes turns.
 */
export function decidePlaceOrder(pending: PendingPreview | null, turn: number, requestedId: string | undefined): PlaceDecision {
  if (!pending)
    return { allow: false, reason: "BLOCKED_BY_GENIE: no order preview is pending. Call preview_order, show the user the items, total and ETA, and ask them to confirm." };
  if (pending.shownInTurn >= turn)
    return { allow: false, reason: "BLOCKED_BY_GENIE: the user has not seen this preview yet. Show it and ask 'Shall I place this order?'. Wait for their reply." };
  if (pending.lastYesTurn !== turn)
    return { allow: false, reason: "BLOCKED_BY_GENIE: the user's latest message is not an explicit confirmation. Ask them to confirm the order." };
  if (pending.high_value && pending.yesCount < 2)
    return {
      allow: false,
      reason: `BLOCKED_BY_GENIE: the total is ₹${pending.total}, which is ₹2,000 or more. Ask the user to confirm this amount once more, explicitly stating ₹${pending.total}.`,
    };
  if (requestedId && requestedId !== pending.confirmation_id)
    return { allow: false, reason: "BLOCKED_BY_GENIE: that confirmation_id does not match the preview the user approved." };
  return {
    allow: true,
    args: {
      confirmation_id: pending.confirmation_id,
      ...(pending.high_value ? { acknowledge_high_value: true } : {}),
      ...(pending.over_budget ? { acknowledge_over_budget: true } : {}),
    },
  };
}
