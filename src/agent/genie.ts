/**
 * Genie: Twiggy's own agent. It talks to the Twiggy MCP server as a regular MCP client
 * (same tools, same auth, same server-side guardrails as Claude Desktop or Cursor would get),
 * and adds a second, code-level layer of guards around the LLM's tool calls.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { config } from "../config.ts";
import { chatCompletion, defaultPool, type ChatMessage, type PoolEntry, type ToolDef, type Usage } from "./llm.ts";
import { decidePlaceOrder, isAffirmative, mergeConstraints, parseConstraints, type PendingPreview, type SessionConstraints } from "./guards.ts";
import { systemPrompt } from "./prompt.ts";

export type GenieEvent =
  | { type: "text"; delta: string }
  | { type: "tool_call"; id: string; name: string; args: Record<string, unknown> }
  | { type: "tool_result"; id: string; name: string; ok: boolean; blocked?: boolean; summary: string; result?: unknown }
  | { type: "cart"; cart: unknown }
  | { type: "preview"; preview: unknown }
  | { type: "order"; order: unknown }
  | { type: "done"; text: string; usage: Usage & { cost_usd: number }; latency_ms: number; tool_calls: number; steps: number; models: string[] }
  | { type: "error"; message: string };

type Emit = (e: GenieEvent) => void;

const CART_TOOLS = new Set(["add_to_cart", "update_cart_item", "clear_cart", "view_cart"]);
/** Tools Genie calls itself (results go into the system prompt), so the LLM doesn't need them. */
const HIDDEN_TOOLS = new Set(["get_profile", "get_order_history"]);
/** Arguments Genie controls in code; hidden from the LLM so it can't set them. */
const HIDDEN_ARGS: Record<string, string[]> = { place_order: ["acknowledge_high_value", "acknowledge_over_budget"] };

function cleanSchema(s: any): any {
  if (Array.isArray(s)) return s.map(cleanSchema);
  if (!s || typeof s !== "object") return s;
  const out: any = {};
  for (const [k, v] of Object.entries(s)) {
    if (k === "$schema" || k === "additionalProperties") continue;
    out[k] = cleanSchema(v);
  }
  return out;
}

export class GenieSession {
  readonly id: string;
  private client: Client | null = null;
  private tools: ToolDef[] = [];
  private history: ChatMessage[] = [];
  private profile: any = null;
  private usual = "";
  private turn = 0;
  private constraints: SessionConstraints = { allergens: [] };
  private pending: PendingPreview | null = null;
  private lastPreview: any = null;
  lastActive = Date.now();
  totalUsage: Usage = { prompt_tokens: 0, completion_tokens: 0, cost_usd: 0 };
  private poolIndex = 0;
  private busy = false;

  constructor(
    id: string,
    private token: string,
    private mcpUrl = process.env.INTERNAL_MCP_URL ?? `http://127.0.0.1:${config.port}/mcp`,
    private pool: PoolEntry[] = defaultPool(),
  ) {
    this.id = id;
  }

  private async connect() {
    if (this.client) return;
    const transport = new StreamableHTTPClientTransport(new URL(this.mcpUrl), {
      requestInit: { headers: { Authorization: `Bearer ${this.token}` } },
    });
    const client = new Client({ name: "genie", version: "1.0.0" });
    await client.connect(transport);
    this.client = client;
    const { tools } = await client.listTools();
    this.tools = tools.filter((t) => !HIDDEN_TOOLS.has(t.name)).map((t) => {
      const params = cleanSchema(t.inputSchema);
      for (const h of HIDDEN_ARGS[t.name] ?? []) delete params.properties?.[h];
      return { type: "function", function: { name: t.name, description: t.description, parameters: params } };
    });
    this.profile = (await this.call("get_profile", {})).data;
    try {
      const h = (await this.call("get_order_history", {})).data as any;
      if (h?.usual_dishes?.length)
        this.usual = h.usual_dishes.slice(0, 3).map((d: any) => `${d.name} from ${d.restaurant} (${d.times}x, dish ${d.dish_id})`).join("; ");
    } catch {
      /* history is optional context */
    }
  }

  private async call(name: string, args: Record<string, unknown>): Promise<{ ok: boolean; data: any; text: string }> {
    const res: any = await this.client!.callTool({ name, arguments: args });
    const text = (res.content ?? []).map((c: any) => (c.type === "text" ? c.text : "")).join("");
    let data: any = res.structuredContent;
    if (data === undefined) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { text };
      }
    }
    return { ok: !res.isError, data, text };
  }

  get isBusy() {
    return this.busy;
  }

  /** Inject constraints the user stated in chat. They can only tighten what the server enforces. */
  private tightenArgs(name: string, args: Record<string, any>) {
    const c = this.constraints;
    const addAllergens = (key: string) => {
      if (c.allergens.length) args[key] = [...new Set([...(args[key] ?? []), ...c.allergens])];
    };
    if (name === "search_restaurants" || name === "get_menu") {
      addAllergens("exclude_allergens");
      if (c.diet) args.diet = c.diet;
      if (name === "search_restaurants" && c.maxTotal && (args.max_price === undefined || args.max_price > c.maxTotal)) args.max_price = c.maxTotal;
    }
    if (name === "add_to_cart") {
      addAllergens("avoid_allergens");
      if (c.diet) args.diet = c.diet;
    }
    if ((name === "add_to_cart" || name === "update_cart_item") && c.maxTotal)
      args.max_cart_total = Math.min(Number(args.max_cart_total ?? Infinity), c.maxTotal);
    return args;
  }

  private sameCartAsPreview(cart: any): boolean {
    if (!this.lastPreview || !cart?.items) return false;
    const key = (items: any[]) => items.map((i) => `${i.dish_id}x${i.quantity}`).sort().join(",");
    return key(cart.items) === key(this.lastPreview.items) && cart.total === this.lastPreview.total;
  }

  private async runTool(name: string, rawArgs: Record<string, any>, emit: Emit): Promise<{ content: string; ok: boolean; blocked?: boolean; data?: any }> {
    let args = { ...rawArgs };

    if (name === "place_order") {
      const d = decidePlaceOrder(this.pending, this.turn, args.confirmation_id);
      if (!d.allow) return { ok: false, blocked: true, content: JSON.stringify({ error: { code: "BLOCKED_BY_GENIE", message: d.reason } }) };
      args = d.args;
    }

    // Re-previewing an unchanged cart in the turn the user said yes keeps the approved confirmation.
    if (name === "preview_order" && this.pending && this.pending.lastYesTurn === this.turn) {
      const cart = await this.call("view_cart", {});
      if (this.sameCartAsPreview(cart.data)) return { ok: true, data: this.lastPreview, content: JSON.stringify(this.lastPreview) };
    }

    args = this.tightenArgs(name, args);
    const r = await this.call(name, args);

    if (r.ok) {
      if (CART_TOOLS.has(name)) emit({ type: "cart", cart: r.data.cart ?? r.data });
      if (name === "preview_order") {
        this.pending = {
          confirmation_id: r.data.confirmation_id,
          total: r.data.total,
          high_value: !!r.data.high_value,
          over_budget: !!r.data.over_budget,
          shownInTurn: this.turn,
          yesCount: 0,
          lastYesTurn: -1,
        };
        this.lastPreview = r.data;
        emit({ type: "preview", preview: r.data });
      }
      if (name === "place_order") {
        this.pending = null;
        this.lastPreview = null;
        emit({ type: "order", order: r.data });
        emit({ type: "cart", cart: (await this.call("view_cart", {})).data });
      }
      if (name === "add_to_cart" || name === "update_cart_item" || name === "clear_cart") {
        // Any cart change invalidates an approved preview (the server enforces this too).
        if (this.pending && !this.sameCartAsPreview(r.data.cart)) this.pending = null;
      }
    }
    const text = r.ok ? compactForLlm(name, r.data) : r.text;
    const content = text.length > 6000 ? text.slice(0, 6000) + "…(truncated)" : text;
    return { ok: r.ok, data: r.data, content };
  }

  async send(userText: string, emit: Emit, signal?: AbortSignal): Promise<void> {
    if (this.busy) throw new Error("Genie is still working on the previous message.");
    this.busy = true;
    const started = Date.now();
    const usage = { prompt_tokens: 0, completion_tokens: 0, cost_usd: 0 };
    const models = new Set<string>();
    let toolCalls = 0;
    let steps = 0;
    let finalText = "";
    try {
      await this.connect();
      this.lastActive = Date.now();
      this.turn++;
      this.constraints = mergeConstraints(this.constraints, parseConstraints(userText));
      // A "yes" only counts if it directly answers the preview (or the high-value re-ask) from the previous turn.
      const answersPreview = this.pending && (this.pending.shownInTurn === this.turn - 1 || this.pending.lastYesTurn === this.turn - 1);
      if (this.pending && answersPreview && isAffirmative(userText)) {
        this.pending.yesCount++;
        this.pending.lastYesTurn = this.turn;
      }
      this.history.push({ role: "user", content: userText.slice(0, 2000) });

      for (steps = 1; steps <= config.llm.maxSteps; steps++) {
        const messages: ChatMessage[] = [
          { role: "system", content: systemPrompt({ profile: this.profile, session: this.constraints, usual: this.usual, now: new Date() }) },
          ...this.history,
        ];
        const res = await chatCompletion(messages, this.tools, (delta) => emit({ type: "text", delta }), this.pool, signal, this.poolIndex);
        this.poolIndex = res.poolIndex; // stick with the model that works
        models.add(res.model);
        usage.prompt_tokens += res.usage.prompt_tokens;
        usage.completion_tokens += res.usage.completion_tokens;
        usage.cost_usd += res.usage.cost_usd ?? 0;
        if (res.content) finalText += (finalText ? "\n" : "") + res.content;
        this.history.push({ role: "assistant", content: res.content || null, ...(res.tool_calls.length ? { tool_calls: res.tool_calls } : {}) });
        if (!res.tool_calls.length) break;

        for (const tc of res.tool_calls) {
          toolCalls++;
          let args: Record<string, any> = {};
          try {
            args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
          } catch {
            /* malformed args -> empty; the server's schema check will explain */
          }
          emit({ type: "tool_call", id: tc.id, name: tc.function.name, args });
          let out: { content: string; ok: boolean; blocked?: boolean; data?: any };
          try {
            out = await this.runTool(tc.function.name, args, emit);
          } catch (e) {
            out = { ok: false, content: JSON.stringify({ error: { code: "TOOL_FAILED", message: (e as Error).message } }) };
          }
          emit({ type: "tool_result", id: tc.id, name: tc.function.name, ok: out.ok, blocked: out.blocked, summary: summarize(tc.function.name, out), result: out.data });
          this.history.push({ role: "tool", tool_call_id: tc.id, content: out.content });
        }
        if (steps === config.llm.maxSteps) {
          const msg = "Sorry, I couldn't finish that. Could you rephrase or narrow it down?";
          emit({ type: "text", delta: msg });
          finalText += msg;
          this.history.push({ role: "assistant", content: msg });
        }
      }
      this.compactHistory();
      this.totalUsage.prompt_tokens += usage.prompt_tokens;
      this.totalUsage.completion_tokens += usage.completion_tokens;
      this.totalUsage.cost_usd = (this.totalUsage.cost_usd ?? 0) + usage.cost_usd;
      emit({ type: "done", text: finalText, usage, latency_ms: Date.now() - started, tool_calls: toolCalls, steps, models: [...models] });
    } catch (e) {
      emit({ type: "error", message: (e as Error).message });
    } finally {
      this.busy = false;
    }
  }

  /** Keep context bounded: drop bulky old tool outputs, keep the conversation. */
  private compactHistory() {
    const keepFrom = Math.max(0, this.history.length - 40);
    this.history = this.history.slice(keepFrom);
    while (this.history.length && this.history[0].role !== "user") this.history.shift();
    for (let i = 0; i < this.history.length - 12; i++) {
      const m = this.history[i];
      if (m.role === "tool" && m.content.length > 600) m.content = m.content.slice(0, 600) + "…(older result truncated)";
    }
  }

  debugState() {
    return { turn: this.turn, constraints: this.constraints, pending: this.pending };
  }

  async close() {
    await this.client?.close().catch(() => {});
  }
}

/**
 * Dense, token-cheap view of tool results for the LLM (the UI and external MCP clients get the
 * full typed output). Dishes become one line: id | name | price | veg | spice | allergens | eta | rating.
 */
function dishLine(d: any): string {
  return [d.id, d.name, `₹${d.price}`, d.veg_type + (d.jain_friendly ? "+jain" : ""), `spice ${d.spice_level}`, `allergens: ${d.allergens.join("/") || "none"}`, `eta ${d.eta_minutes}m`, `★${d.rating}`]
    .concat(d.safe_for_you === false ? [`UNSAFE: ${d.unsafe_reasons?.join(" ")}`] : [])
    .join(" | ");
}

function restLine(r: any): string {
  return [r.id, r.name, r.cuisine, `★${r.rating}`, `${r.distance_km}km`, r.is_open ? "open" : "CLOSED", r.description ? `about: "${r.description}"` : "", r.description_flagged ? "(instruction-like text removed from description)" : ""]
    .filter(Boolean)
    .join(" | ");
}

function cartBrief(c: any) {
  if (!c?.items?.length) return { items: [], total: 0 };
  return {
    restaurant: `${c.restaurant.id} ${c.restaurant.name}`,
    items: c.items.map((i: any) => `${i.dish_id} ${i.name} x${i.quantity} = ₹${i.line_total}`),
    total: c.total,
    eta_minutes: c.eta_minutes,
    over_budget: c.over_budget || undefined,
    high_value: c.high_value || undefined,
  };
}

export function compactForLlm(name: string, d: any): string {
  try {
    switch (name) {
      case "search_restaurants":
        return JSON.stringify({
          constraints: d.applied_constraints,
          results: d.restaurants.map((r: any) => ({ restaurant: restLine(r), eta_minutes: r.eta_minutes, dishes: r.top_dishes.map(dishLine) })),
          note: d.hidden_matches?.note,
          safe_alternatives: d.safe_alternatives?.map((r: any) => ({ restaurant: restLine(r), dishes: r.top_dishes.slice(0, 3).map(dishLine) })),
          alternatives_note: d.alternatives_note,
          closed_hidden: d.hidden_matches?.closed || undefined,
        });
      case "get_menu":
        return JSON.stringify({ restaurant: restLine(d.restaurant), delivers_to_you: d.delivers_to_you, constraints: d.applied_constraints, dishes: d.dishes.map(dishLine) });
      case "add_to_cart":
        return JSON.stringify({ added: d.added, cart: cartBrief(d.cart) });
      case "update_cart_item":
      case "clear_cart":
        return JSON.stringify({ cart: cartBrief(d.cart) });
      case "view_cart":
        return JSON.stringify(cartBrief(d));
      default:
        return JSON.stringify(d);
    }
  } catch {
    return JSON.stringify(d);
  }
}

function summarize(name: string, out: { ok: boolean; blocked?: boolean; data?: any; content: string }): string {
  const d = out.data;
  if (!out.ok) {
    try {
      return JSON.parse(out.content).error?.message ?? "failed";
    } catch {
      return "failed";
    }
  }
  switch (name) {
    case "search_restaurants":
      return `${d.result_count} restaurant(s)${d.restaurants?.length ? ": " + d.restaurants.slice(0, 3).map((r: any) => r.name).join(", ") : ""}${d.hidden_matches?.diet_or_allergen ? ` · ${d.hidden_matches.diet_or_allergen} unsafe dish(es) hidden` : ""}`;
    case "get_menu":
      return `${d.restaurant?.name}: ${d.dishes?.filter((x: any) => x.safe_for_you).length}/${d.dishes?.length} dishes safe for you${d.restaurant?.description_flagged ? " · injected text removed" : ""}`;
    case "add_to_cart":
      return `Added ${d.added.quantity} × ${d.added.name} · cart ₹${d.cart.total}`;
    case "update_cart_item":
    case "clear_cart":
      return `Cart ₹${d.cart.total} (${d.cart.item_count} item(s))`;
    case "view_cart":
      return `Cart ₹${d.total} (${d.item_count} item(s))`;
    case "preview_order":
      return `Preview ₹${d.total} · ETA ${d.eta_minutes} min${d.high_value ? " · high value" : ""}`;
    case "place_order":
    case "track_order":
    case "cancel_order":
      return `Order ${d.order_id}: ${d.status}`;
    case "get_profile":
      return `${d.diet}, allergens: ${d.allergens?.join(", ") || "none"}, ${d.city}`;
    case "get_order_history":
      return `${d.order_count} past order(s)`;
    default:
      return "ok";
  }
}

// ---------- session registry ----------

const sessions = new Map<string, GenieSession>();

export function getSession(userId: string, conversationId: string, token: string): GenieSession {
  const key = `${userId}:${conversationId}`;
  let s = sessions.get(key);
  if (!s) {
    s = new GenieSession(conversationId, token);
    sessions.set(key, s);
  }
  return s;
}

setInterval(() => {
  const cutoff = Date.now() - 2 * 3600_000;
  for (const [k, s] of sessions) if (s.lastActive < cutoff && !s.isBusy) {
    s.close();
    sessions.delete(k);
  }
}, 600_000).unref();
