import path from "node:path";

const num = (v: string | undefined, d: number) => (v !== undefined && v !== "" && !isNaN(Number(v)) ? Number(v) : d);

export const config = {
  port: num(process.env.PORT, 8787),
  dataDir: process.env.DATA_DIR ?? path.resolve("var"),
  seedDir: process.env.SEED_DIR ?? path.resolve("data"),
  publicUrl: process.env.PUBLIC_URL ?? "",

  /** Orders at or above this total need a second, explicit confirmation. */
  highValueThreshold: num(process.env.HIGH_VALUE_THRESHOLD, 2000),
  /** Lifetime of a preview_order confirmation id. */
  confirmationTtlSec: num(process.env.CONFIRMATION_TTL_SEC, 600),
  /** Max quantity of a single dish in a cart (stops "1000 biryanis" accidents). */
  maxQuantityPerItem: num(process.env.MAX_QTY_PER_ITEM, 20),
  tokenTtlDays: num(process.env.TOKEN_TTL_DAYS, 30),

  /** Order simulator: seconds spent in each state before advancing (scaled demo time). */
  sim: {
    placedSec: num(process.env.SIM_PLACED_SEC, 15),
    acceptedSec: num(process.env.SIM_ACCEPTED_SEC, 20),
    preparingSec: num(process.env.SIM_PREPARING_SEC, 40),
    outForDeliverySec: num(process.env.SIM_OUT_SEC, 45),
    tickMs: num(process.env.SIM_TICK_MS, 2000),
  },

  /** ETA model: prep + handoff + road distance at average city speed. */
  eta: {
    handoffMin: 4,
    roadFactor: 1.3,
    speedKmh: 25,
  },

  llm: {
    baseUrl: process.env.LLM_BASE_URL ?? "https://generativelanguage.googleapis.com/v1beta/openai",
    apiKey: process.env.LLM_API_KEY ?? process.env.GEMINI_API_KEY ?? "",
    model: process.env.LLM_MODEL ?? "gemini-2.5-flash",
    /** USD per 1M tokens, used for cost reporting in evals and the UI. */
    priceInPerM: num(process.env.LLM_PRICE_IN, 0.3),
    priceOutPerM: num(process.env.LLM_PRICE_OUT, 2.5),
    /** Passed as reasoning_effort when set (e.g. "low"/"none" for Gemini 2.5, "low" for gpt-oss). */
    reasoningEffort: process.env.LLM_REASONING_EFFORT ?? "",
    maxSteps: num(process.env.AGENT_MAX_STEPS, 10),
    temperature: num(process.env.LLM_TEMPERATURE, 0.2),
  },
};

export const CITY_CENTERS: Record<string, { lat: number; lng: number; area: string }> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946, area: "MG Road, Bengaluru" },
  Mumbai: { lat: 19.076, lng: 72.8777, area: "Bandra West, Mumbai" },
  Delhi: { lat: 28.6139, lng: 77.209, area: "Connaught Place, New Delhi" },
  Hyderabad: { lat: 17.385, lng: 78.4867, area: "Banjara Hills, Hyderabad" },
  Chennai: { lat: 13.0827, lng: 80.2707, area: "T. Nagar, Chennai" },
  Pune: { lat: 18.5204, lng: 73.8567, area: "Koregaon Park, Pune" },
};
