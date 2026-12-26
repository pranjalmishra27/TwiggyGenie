/**
 * Minimal OpenAI-compatible chat-completions client with streaming + tool calls, and a
 * model pool: on 429/5xx it puts that model on cooldown (honouring retry hints) and falls
 * through to the next one. Works with Gemini (OpenAI endpoint), Groq, OpenRouter, OpenAI.
 *
 * LLM_POOL="groq:openai/gpt-oss-120b@low,gemini:gemini-3-flash-preview@low,gemini:gemini-2.5-flash@none"
 */
import { config } from "../config.ts";

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  [extra: string]: unknown; // provider extras (Gemini thought signatures) are echoed back
}

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ToolDef {
  type: "function";
  function: { name: string; description?: string; parameters: Record<string, unknown> };
}

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  cost_usd?: number;
}

export interface CompletionResult {
  content: string;
  tool_calls: ToolCall[];
  usage: Usage;
  finish_reason: string | null;
  model: string;
}

interface Provider {
  baseUrl: string;
  key: () => string;
}

const PROVIDERS: Record<string, Provider> = {
  gemini: { baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", key: () => process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY ?? "" },
  groq: { baseUrl: "https://api.groq.com/openai/v1", key: () => process.env.GROQ_API_KEY ?? "" },
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", key: () => process.env.OPENROUTER_API_KEY ?? "" },
  openai: { baseUrl: "https://api.openai.com/v1", key: () => process.env.OPENAI_API_KEY ?? "" },
  custom: { baseUrl: config.llm.baseUrl, key: () => config.llm.apiKey },
};

/** Approximate list prices, USD per 1M tokens (input, output). Used for cost reporting only. */
const PRICES: Array<[RegExp, number, number]> = [
  [/gpt-oss-120b/, 0.15, 0.6],
  [/gpt-oss-20b/, 0.075, 0.3],
  [/qwen/, 0.29, 0.59],
  [/gemini-3.*flash-lite|flash-lite/, 0.1, 0.4],
  [/gemini-3.*flash|gemini-flash-latest/, 0.5, 3.0],
  [/gemini-2\.5-flash/, 0.3, 2.5],
  [/pro/, 2.0, 12.0],
];

export interface PoolEntry {
  provider: string;
  model: string;
  effort?: string;
  label: string;
}

export function parsePool(spec: string): PoolEntry[] {
  return spec
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const [pm, effort] = s.split("@");
      const i = pm.indexOf(":");
      const provider = i > 0 ? pm.slice(0, i) : "custom";
      const model = i > 0 ? pm.slice(i + 1) : pm;
      return { provider, model, effort: effort || undefined, label: `${provider}:${model}` };
    })
    .filter((e) => PROVIDERS[e.provider] && PROVIDERS[e.provider].key());
}

export function defaultPool(): PoolEntry[] {
  const spec =
    process.env.LLM_POOL ??
    (process.env.LLM_MODEL
      ? `custom:${process.env.LLM_MODEL}${config.llm.reasoningEffort ? "@" + config.llm.reasoningEffort : ""}`
      : "groq:openai/gpt-oss-120b@low,gemini:gemini-3-flash-preview@low,gemini:gemini-flash-lite-latest,groq:qwen/qwen3.8-27b@none,gemini:gemini-2.5-flash@none");
  return parsePool(spec);
}

export function priceFor(model: string): [number, number] {
  for (const [re, i, o] of PRICES) if (re.test(model)) return [i, o];
  return [config.llm.priceInPerM, config.llm.priceOutPerM];
}

export function costUsd(u: Usage, model: string): number {
  const [i, o] = priceFor(model);
  return (u.prompt_tokens * i + u.completion_tokens * o) / 1_000_000;
}

/** Global cooldowns per model, shared by all sessions in this process. */
const cooldownUntil = new Map<string, number>();
export const llmStats = { rateLimited: 0, fallbacks: 0, waitedMs: 0 };

const estimateTokens = (s: string) => Math.ceil(s.length / 4);

function retryAfterMs(res: Response, body: string): number {
  const h = Number(res.headers.get("retry-after"));
  if (Number.isFinite(h) && h > 0) return h * 1000;
  const m = /try again in ([\d.]+)\s*(ms|s)/i.exec(body) ?? /"retryDelay":\s*"([\d.]+)(s)"/.exec(body);
  if (m) return Number(m[1]) * (m[2] === "ms" ? 1 : 1000);
  return 20_000;
}

/** Adapt history to a provider: Gemini 3 needs thought signatures on tool calls; others reject unknown fields. */
function adaptMessages(messages: ChatMessage[], provider: string): ChatMessage[] {
  return messages.map((m) => {
    if (m.role !== "assistant" || !m.tool_calls?.length) return m;
    const tool_calls = m.tool_calls.map((tc) => {
      const { id, type, function: fn, extra_content } = tc as any;
      if (provider === "gemini")
        return { id, type, function: fn, extra_content: extra_content ?? { google: { thought_signature: "skip_thought_signature_validator" } } };
      return { id, type, function: fn };
    });
    return { ...m, tool_calls };
  });
}

class RetryableError extends Error {
  constructor(message: string, public waitMs: number) {
    super(message);
  }
}

async function completeOnce(
  entry: PoolEntry,
  messages: ChatMessage[],
  tools: ToolDef[],
  onText: (delta: string) => void,
  signal?: AbortSignal,
): Promise<CompletionResult> {
  const p = PROVIDERS[entry.provider];
  const body: Record<string, unknown> = {
    model: entry.model,
    messages: adaptMessages(messages, entry.provider),
    tools: tools.length ? tools : undefined,
    tool_choice: tools.length ? "auto" : undefined,
    temperature: config.llm.temperature,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (entry.effort) body.reasoning_effort = entry.effort;

  const res = await fetch(`${p.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${p.key()}` },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90_000)]) : AbortSignal.timeout(90_000),
  });
  if (!res.ok) {
    const text = await res.text();
    // 413 = request bigger than this model's per-minute token budget: skip to the next model for a while.
    if ([413, 429, 500, 502, 503, 504].includes(res.status))
      throw new RetryableError(`${entry.label} HTTP ${res.status}`, res.status === 429 ? retryAfterMs(res, text) : res.status === 413 ? 60_000 : 15_000);
    throw new Error(`${entry.label} HTTP ${res.status}: ${text.slice(0, 400)}`);
  }

  let content = "";
  let finish: string | null = null;
  let usage: Usage | null = null;
  const calls: ToolCall[] = [];
  const decoder = new TextDecoder();
  let buf = "";

  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      let json: any;
      try {
        json = JSON.parse(data);
      } catch {
        continue;
      }
      if (json.error) throw new RetryableError(`${entry.label} stream error: ${JSON.stringify(json.error).slice(0, 200)}`, 10_000);
      if (json.usage) usage = { prompt_tokens: json.usage.prompt_tokens ?? 0, completion_tokens: json.usage.completion_tokens ?? 0 };
      const choice = json.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finish = choice.finish_reason;
      const delta = choice.delta ?? {};
      if (typeof delta.content === "string" && delta.content) {
        content += delta.content;
        onText(delta.content);
      }
      for (const tc of delta.tool_calls ?? []) {
        const idx = tc.index ?? calls.length;
        const { index: _i, function: fn, id, type: _t, ...extra } = tc;
        if (!calls[idx]) calls[idx] = { id: id || `call_${idx}_${Date.now()}`, type: "function", function: { name: "", arguments: "" } };
        const cur = calls[idx];
        if (id) cur.id = id;
        if (fn?.name) cur.function.name += fn.name;
        if (fn?.arguments) cur.function.arguments += fn.arguments;
        Object.assign(cur, extra);
      }
    }
  }
  const tool_calls = calls.filter(Boolean);
  const u = usage ?? {
    prompt_tokens: estimateTokens(JSON.stringify(messages) + JSON.stringify(tools)),
    completion_tokens: estimateTokens(content + JSON.stringify(tool_calls)),
  };
  return { content, tool_calls, finish_reason: finish, model: entry.label, usage: { ...u, cost_usd: costUsd(u, entry.model) } };
}

/**
 * Run one completion on the pool, starting at `preferred`. Text is only streamed from the
 * attempt that succeeds (a failed attempt fails before streaming any tokens in practice).
 */
export async function chatCompletion(
  messages: ChatMessage[],
  tools: ToolDef[],
  onText: (delta: string) => void,
  pool: PoolEntry[] = defaultPool(),
  signal?: AbortSignal,
  preferred = 0,
): Promise<CompletionResult & { poolIndex: number }> {
  if (!pool.length) throw new Error("No LLM configured: set GROQ_API_KEY or GEMINI_API_KEY (or LLM_POOL).");
  const deadline = Date.now() + 240_000;
  let lastErr: Error | null = null;
  while (Date.now() < deadline) {
    for (let k = 0; k < pool.length; k++) {
      const idx = (preferred + k) % pool.length;
      const entry = pool[idx];
      if ((cooldownUntil.get(entry.label) ?? 0) > Date.now()) continue;
      try {
        const r = await completeOnce(entry, messages, tools, onText, signal);
        if (k > 0) llmStats.fallbacks++;
        return { ...r, poolIndex: idx };
      } catch (e) {
        if (signal?.aborted) throw e;
        lastErr = e as Error;
        if (e instanceof RetryableError) {
          llmStats.rateLimited++;
          cooldownUntil.set(entry.label, Date.now() + Math.min(e.waitMs, 3_600_000)); // daily quotas report long waits
          console.warn(`[llm] ${e.message}; cooling down ${Math.round(e.waitMs / 1000)}s`);
          continue;
        }
        throw e;
      }
    }
    // Everything is cooling down: wait for the soonest model to come back.
    const soonest = Math.min(...pool.map((e) => cooldownUntil.get(e.label) ?? 0));
    const wait = Math.max(500, Math.min(soonest - Date.now(), deadline - Date.now()));
    llmStats.waitedMs += wait;
    await new Promise((r) => setTimeout(r, wait));
  }
  throw lastErr ?? new Error("LLM pool exhausted");
}
