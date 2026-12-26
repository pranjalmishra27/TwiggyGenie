import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, getToken, readSse, setToken, streamChat, type Profile } from "./api.ts";

// ---------------------------------------------------------------- types

type ToolTrace = { id: string; name: string; args: Record<string, unknown>; ok?: boolean; blocked?: boolean; summary?: string; result?: any };
type Msg =
  | { kind: "user"; text: string }
  | { kind: "assistant"; text: string; tools: ToolTrace[]; preview?: any; order?: any; meta?: any; error?: string; pending?: boolean }
  | { kind: "tracker"; orderId: string };

const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];
const DIETS: Array<[string, string]> = [["veg", "Vegetarian"], ["jain", "Jain"], ["eggetarian", "Eggetarian"], ["nonveg", "Non-veg"]];
const ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"];
const STEPS = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
const TOOL_ICON: Record<string, string> = {
  get_profile: "👤", search_restaurants: "🔎", get_menu: "📜", add_to_cart: "➕", update_cart_item: "✏️", view_cart: "🛒",
  clear_cart: "🗑️", preview_order: "🧾", place_order: "✅", track_order: "🛵", cancel_order: "✖️", get_order_history: "🕘",
};

const CUISINE_COLOR: Record<string, string> = {
  "South Indian": "#16a34a", "North Indian": "#ea580c", Chinese: "#dc2626", Biryani: "#a16207",
  "Street Food": "#db2777", Healthy: "#0d9488", Seafood: "#2563eb", Desserts: "#9333ea",
};
const DISH_EMOJI: Array<[RegExp, string]> = [
  [/biryani|pulao/i, "🍛"], [/dosa|uttapam/i, "🥞"], [/idli|vada|upma/i, "🍘"], [/noodle|hakka/i, "🍜"], [/fried rice|rice|khichdi/i, "🍚"],
  [/manchurian|kung pao|chilli/i, "🥡"], [/paneer|dal|makhani|thali|kadai/i, "🍲"], [/chicken|mutton|rogan|tikka/i, "🍗"],
  [/prawn|crab|fish/i, "🦐"], [/paratha|bhature|naan|roti/i, "🫓"], [/pav|vada pav|dabeli/i, "🍔"], [/puri|bhel|chaat/i, "🥙"],
  [/roll/i, "🌯"], [/salad|bowl|quinoa|sprouts/i, "🥗"], [/brownie|cake/i, "🍫"], [/jamun|rasmalai|custard|kheer|chikki/i, "🍮"], [/egg/i, "🍳"],
];
const dishEmoji = (name: string) => DISH_EMOJI.find(([re]) => re.test(name))?.[1] ?? "🍽️";

/** Lets panels outside the chat (e.g. the cart) hand a message to Genie. */
const askGenie = (text: string) => window.dispatchEvent(new CustomEvent("genie:send", { detail: text }));

const CUISINE_TILES: Array<[string, string, string]> = [
  ["🍛", "Biryani", "Show me the best biryani near me"],
  ["🥞", "South Indian", "Show me South Indian dishes"],
  ["🍲", "North Indian", "Show me North Indian dishes"],
  ["🥡", "Chinese", "Show me Chinese food"],
  ["🌯", "Street Food", "Show me street food"],
  ["🥗", "Healthy", "Something healthy and light"],
  ["🦐", "Seafood", "Show me seafood"],
  ["🍮", "Desserts", "Show me desserts"],
];

function greeting() {
  const h = new Date().getHours();
  return h < 5 ? "Late-night cravings" : h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
}

const rupee = (n: number) => `₹${Math.round(n).toLocaleString("en-IN")}`;
const newConversationId = () => `c_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

/** Tiny, safe markdown: escape first, then bold / bullets / line breaks. */
function md(text: string): string {
  const esc = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const lines = esc.split("\n");
  let html = "";
  let inList = false;
  for (const raw of lines) {
    const line = raw.replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/(^|\s)_(.+?)_(?=\s|$)/g, "$1<em>$2</em>");
    const li = /^\s*(?:[-*•]|\d+\.)\s+(.*)$/.exec(line);
    if (li) {
      if (!inList) html += "<ul>";
      inList = true;
      html += `<li>${li[1]}</li>`;
      continue;
    }
    if (inList) html += "</ul>";
    inList = false;
    html += line.trim() ? `<p>${line}</p>` : "";
  }
  return html + (inList ? "</ul>" : "");
}

function suggestions(): string[] {
  const h = new Date().getHours();
  const meal = h < 11 ? "breakfast" : h < 16 ? "lunch" : h < 19 ? "snack" : "dinner";
  return [
    `Something spicy under ₹300 that arrives in 30 minutes`,
    `A light ${meal}, nothing too oily`,
    `Biryani for two`,
    `Kuch meetha bhejo, 200 ke andar`,
    `What did I order last time?`,
  ];
}

// ---------------------------------------------------------------- app

export function App() {
  const [me, setMe] = useState<Profile | null>(null);
  const [booting, setBooting] = useState(true);

  useEffect(() => {
    if (!getToken()) return setBooting(false);
    api<Profile>("/me")
      .then(setMe)
      .catch(() => setToken(null))
      .finally(() => setBooting(false));
  }, []);

  if (booting) return <div className="center muted">Loading…</div>;
  if (!me) return <AuthScreen onAuthed={setMe} />;
  return (
    <Shell
      me={me}
      onProfile={setMe}
      onLogout={async () => {
        await api("/auth/logout", { method: "POST" }).catch(() => {});
        setToken(null);
        setMe(null);
      }}
    />
  );
}

// ---------------------------------------------------------------- auth

function ProfileFields({ v, set }: { v: any; set: (p: any) => void }) {
  const toggle = (a: string) => set({ ...v, allergens: v.allergens.includes(a) ? v.allergens.filter((x: string) => x !== a) : [...v.allergens, a] });
  return (
    <>
      <div className="row2">
        <label>
          City
          <select value={v.city} onChange={(e) => set({ ...v, city: e.target.value })}>
            {CITIES.map((c) => <option key={c}>{c}</option>)}
          </select>
        </label>
        <label>
          Usual budget (₹)
          <input type="number" min={50} value={v.budget} onChange={(e) => set({ ...v, budget: Number(e.target.value) })} />
        </label>
      </div>
      <label>
        Delivery address
        <input value={v.address_line ?? ""} placeholder="Leave blank for a central address in your city" onChange={(e) => set({ ...v, address_line: e.target.value })} />
      </label>
      <div className="field-label">Diet</div>
      <div className="chips">
        {DIETS.map(([k, label]) => (
          <button type="button" key={k} className={`chip ${v.diet === k ? "on" : ""}`} onClick={() => set({ ...v, diet: k })}>{label}</button>
        ))}
      </div>
      <div className="field-label">Allergies</div>
      <div className="chips">
        {ALLERGENS.map((a) => (
          <button type="button" key={a} className={`chip ${v.allergens.includes(a) ? "on warn" : ""}`} onClick={() => toggle(a)}>{a.replace("_", " ")}</button>
        ))}
      </div>
    </>
  );
}

function AuthScreen({ onAuthed }: { onAuthed: (p: Profile) => void }) {
  const [mode, setMode] = useState<"login" | "signup">("signup");
  const [f, setF] = useState<any>({ name: "", email: "", password: "", city: "Bengaluru", diet: "veg", allergens: [], budget: 500, address_line: "" });
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      const body = mode === "login" ? { email: f.email, password: f.password } : { ...f, address_line: f.address_line || undefined };
      const r = await api<{ token: string; user: Profile }>(`/auth/${mode}`, { body });
      setToken(r.token);
      onAuthed(r.user);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const demo = async () => {
    setBusy(true);
    try {
      const r = await api<{ token: string; profile: Profile }>("/eval/token", { body: { diet: f.diet, allergens: f.allergens, city: f.city, budget: f.budget, name: "Demo user" } });
      setToken(r.token);
      onAuthed(r.profile);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth">
      <div className="auth-hero">
        <div className="logo">🧞 Twiggy <span>Genie</span></div>
        <div className="hero-genie">🧞</div>
        <h1>Tell Genie what you're <span className="grad">craving.</span></h1>
        <p className="hero-quote">"Something spicy under ₹300 in 30 minutes, no peanuts, I'm vegetarian."</p>
        <p>Genie finds it across 120 restaurants in 6 cities, checks it against your diet and allergies, shows you the cart, and only orders when you say yes.</p>
        <div className="features">
          <div className="feature"><span>🛡️</span><strong>Safe by design</strong><small>Allergen, diet and budget rules enforced in code, not just in the prompt.</small></div>
          <div className="feature"><span>🤖</span><strong>Any AI assistant</strong><small>Order from Claude, Cursor or any MCP client with the same account.</small></div>
          <div className="feature"><span>🛵</span><strong>Live tracking</strong><small>Watch your order go from kitchen to door, right in the chat.</small></div>
        </div>
        <div className="how">
          {["Ask in plain words", "Genie picks safe dishes", "You say yes", "Track it live"].map((t, i) => (
            <div key={t} className="how-step"><b>{i + 1}</b>{t}</div>
          ))}
        </div>
      </div>
      <form className="card auth-card" onSubmit={submit}>
        <div className="tabs">
          <button type="button" className={mode === "signup" ? "on" : ""} onClick={() => setMode("signup")}>Sign up</button>
          <button type="button" className={mode === "login" ? "on" : ""} onClick={() => setMode("login")}>Log in</button>
        </div>
        {mode === "signup" && (
          <label>
            Name
            <input required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          </label>
        )}
        <label>
          Email
          <input type="email" required value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
        </label>
        <label>
          Password
          <input type="password" required minLength={8} value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />
        </label>
        {mode === "signup" && <ProfileFields v={f} set={setF} />}
        {err && <div className="error">{err}</div>}
        <button className="primary" disabled={busy}>{mode === "signup" ? "Create account" : "Log in"}</button>
        {mode === "signup" && (
          <button type="button" className="ghost" disabled={busy} onClick={demo}>
            Skip: try a demo account with this profile
          </button>
        )}
      </form>
    </div>
  );
}

// ---------------------------------------------------------------- main shell

function Shell({ me, onProfile, onLogout }: { me: Profile; onProfile: (p: Profile) => void; onLogout: () => void }) {
  const [cart, setCart] = useState<any>(null);
  const [orders, setOrders] = useState<Record<string, any>>({});
  const [tab, setTab] = useState<"cart" | "profile" | "connect">("cart");

  const refreshCart = useCallback(() => api("/cart").then(setCart).catch(() => {}), []);

  useEffect(() => {
    refreshCart();
    api<any[]>("/orders").then((list) => setOrders(Object.fromEntries(list.map((o) => [o.order_id, o])))).catch(() => {});
    // Live updates: order status + cart changes (also from external MCP clients like Claude Desktop).
    const ctrl = new AbortController();
    let retry: ReturnType<typeof setTimeout>;
    const connect = async () => {
      try {
        const res = await fetch("/api/events", { headers: { Authorization: `Bearer ${getToken()}` }, signal: ctrl.signal });
        await readSse(res, (type, data) => {
          if (type === "order") setOrders((o) => ({ ...o, [data.order_id]: data }));
          if (type === "cart") refreshCart();
        }, ctrl.signal);
      } catch {
        /* reconnect below */
      }
      if (!ctrl.signal.aborted) retry = setTimeout(connect, 3000);
    };
    connect();
    return () => {
      ctrl.abort();
      clearTimeout(retry);
    };
  }, [refreshCart]);

  return (
    <div className="shell">
      <header className="topbar">
        <div className="logo">🧞 Twiggy <span>Genie</span></div>
        <div className="who">
          <span className="loc">📍 {me.address}</span>
          <span className="pill">{me.diet === "nonveg" ? "🍗" : "🥦"} {DIETS.find((d) => d[0] === me.diet)?.[1]}</span>
          {me.allergens.map((a) => <span key={a} className="pill warn">🚫 {a.replace("_", " ")}</span>)}
          <span className="pill soft">💰 {rupee(me.budget)}</span>
          <span className="avatar" title={me.name}>{me.name.trim().charAt(0).toUpperCase()}</span>
          <button className="link" onClick={onLogout}>Log out</button>
        </div>
      </header>
      <main className="grid">
        <Chat me={me} orders={orders} setCart={setCart} onOrder={(o) => setOrders((x) => ({ ...x, [o.order_id]: o }))} />
        <aside className="side">
          <div className="tabs">
            <button className={tab === "cart" ? "on" : ""} onClick={() => setTab("cart")}>Cart{cart?.item_count ? <span key={cart.item_count} className="badge">{cart.item_count}</span> : null}</button>
            <button className={tab === "profile" ? "on" : ""} onClick={() => setTab("profile")}>Profile</button>
            <button className={tab === "connect" ? "on" : ""} onClick={() => setTab("connect")}>Connect AI</button>
          </div>
          {tab === "cart" && <CartPanel cart={cart} orders={orders} onChange={refreshCart} />}
          {tab === "profile" && <ProfilePanel me={me} onSaved={onProfile} />}
          {tab === "connect" && <ConnectPanel />}
        </aside>
      </main>
    </div>
  );
}

// ---------------------------------------------------------------- chat

function Chat({ me, orders, setCart, onOrder }: { me: Profile; orders: Record<string, any>; setCart: (c: any) => void; onOrder: (o: any) => void }) {
  const [convId, setConvId] = useState(newConversationId);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [voiceOut, setVoiceOut] = useState(false);
  const [listening, setListening] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [msgs]);

  const patchLast = (fn: (m: Extract<Msg, { kind: "assistant" }>) => void) =>
    setMsgs((list) => {
      const copy = [...list];
      for (let i = copy.length - 1; i >= 0; i--) {
        const m = copy[i];
        if (m.kind === "assistant") {
          const clone = { ...m, tools: [...m.tools] };
          fn(clone);
          copy[i] = clone;
          break;
        }
      }
      return copy;
    });

  const speak = (text: string) => {
    if (!voiceOut || !("speechSynthesis" in window)) return;
    const u = new SpeechSynthesisUtterance(text.replace(/[*_#•]/g, "").replace(/₹/g, "rupees ").slice(0, 600));
    u.lang = /[\u0900-\u097F]|\b(hai|kya|aap|kar|nahi)\b/i.test(text) ? "hi-IN" : "en-IN";
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  };

  const send = async (text: string) => {
    text = text.trim();
    if (!text || busy) return;
    setInput("");
    setBusy(true);
    setMsgs((m) => [...m, { kind: "user", text }, { kind: "assistant", text: "", tools: [], pending: true }]);
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      await streamChat(convId, text, (type, e) => {
        if (type === "text") patchLast((m) => void (m.text += e.delta));
        else if (type === "tool_call") patchLast((m) => void m.tools.push({ id: e.id, name: e.name, args: e.args }));
        else if (type === "tool_result")
          patchLast((m) => {
            const t = m.tools.find((x) => x.id === e.id && x.ok === undefined);
            if (t) Object.assign(t, { ok: e.ok, blocked: e.blocked, summary: e.summary, result: e.result });
          });
        else if (type === "cart") setCart(e.cart);
        else if (type === "preview") patchLast((m) => void (m.preview = e.preview));
        else if (type === "order") {
          onOrder(e.order);
          patchLast((m) => void (m.order = e.order));
          setMsgs((list) => [...list, { kind: "tracker", orderId: e.order.order_id }]);
        } else if (type === "done") {
          patchLast((m) => {
            m.meta = e;
            m.pending = false;
          });
          speak(e.text);
        } else if (type === "error") patchLast((m) => void ((m.error = e.message), (m.pending = false)));
      }, ctrl.signal);
    } catch (e) {
      patchLast((m) => void ((m.error = e instanceof ApiError ? e.message : "Connection lost"), (m.pending = false)));
    } finally {
      setBusy(false);
    }
  };

  const listen = () => {
    const SR = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;
    if (!SR) return alert("Voice input isn't supported in this browser. Try Chrome.");
    const rec = new SR();
    rec.lang = "en-IN";
    rec.interimResults = true;
    rec.onresult = (ev: any) => {
      const t = Array.from(ev.results).map((r: any) => r[0].transcript).join("");
      setInput(t);
      if (ev.results[ev.results.length - 1].isFinal) {
        setListening(false);
        setVoiceOut(true);
        send(t);
      }
    };
    rec.onend = () => setListening(false);
    rec.onerror = () => setListening(false);
    setListening(true);
    rec.start();
  };

  const reset = () => {
    abortRef.current?.abort();
    setMsgs([]);
    setConvId(newConversationId());
  };

  const tips = useMemo(suggestions, []);
  const sendRef = useRef(send);
  sendRef.current = send;
  useEffect(() => {
    const onAsk = (e: Event) => sendRef.current((e as CustomEvent<string>).detail);
    window.addEventListener("genie:send", onAsk);
    return () => window.removeEventListener("genie:send", onAsk);
  }, []);

  return (
    <section className="chat card">
      <div className="chat-head">
        <div>
          <strong>Genie</strong> <span className="muted">· orders only after you say yes</span>
        </div>
        <div className="chat-actions">
          <button className={`icon ${voiceOut ? "on" : ""}`} title="Read replies aloud" onClick={() => setVoiceOut((v) => !v)}>{voiceOut ? "🔊" : "🔈"}</button>
          <button className="link" onClick={reset}>New chat</button>
        </div>
      </div>
      <div className="msgs">
        {msgs.length === 0 && (
          <div className="empty">
            <div className="genie">🧞</div>
            <h2>{greeting()}, {me.name.split(" ")[0]}!</h2>
            <p className="muted">Tell Genie what you feel like eating, or pick a cuisine to start. Genie only orders after you say yes.</p>
            <div className="tiles">
              {CUISINE_TILES.map(([emoji, label, prompt]) => (
                <button key={label} className="tile" onClick={() => send(prompt)}>
                  <span>{emoji}</span>
                  {label}
                </button>
              ))}
            </div>
            <div className="field-label">Or try asking</div>
            <div className="chips centered">
              {tips.map((t) => <button key={t} className="chip" onClick={() => send(t)}>💬 {t}</button>)}
            </div>
          </div>
        )}
        {msgs.map((m, i) =>
          m.kind === "user" ? (
            <div key={i} className="bubble user">{m.text}</div>
          ) : m.kind === "tracker" ? (
            <Tracker key={i} order={orders[m.orderId]} />
          ) : (
            <AssistantMsg key={i} m={m} canAct={i === msgs.length - 1 && !busy} onSend={send} onYes={() => send("Yes, place the order")} onNo={() => send("Not yet, I want to change something")} />
          ),
        )}
        <div ref={endRef} />
      </div>
      <form className="composer" onSubmit={(e) => { e.preventDefault(); send(input); }}>
        <button type="button" className={`icon mic ${listening ? "on" : ""}`} title="Speak" onClick={listen}>🎙️</button>
        <input value={input} disabled={busy} placeholder={busy ? "Genie is working…" : "e.g. paneer something, not too spicy, under ₹250"} onChange={(e) => setInput(e.target.value)} />
        <button className="primary" disabled={busy || !input.trim()}>Send</button>
      </form>
    </section>
  );
}

function AssistantMsg({ m, canAct, onSend, onYes, onNo }: { m: Extract<Msg, { kind: "assistant" }>; canAct: boolean; onSend: (t: string) => void; onYes: () => void; onNo: () => void }) {
  const [open, setOpen] = useState(false);
  // Show what Genie found as food cards, unless it already moved on to a preview or an order.
  const lastSearch = [...m.tools].reverse().find((t) => t.name === "search_restaurants" && t.ok && t.result)?.result;
  const found = lastSearch ? (lastSearch.restaurants?.length ? lastSearch.restaurants : lastSearch.safe_alternatives ?? []) : [];
  return (
    <div className="assistant">
      {m.tools.length > 0 && (
        <div className="trace">
          <button className="trace-toggle" onClick={() => setOpen((o) => !o)}>
            {m.pending && m.tools.some((t) => t.ok === undefined) ? <span className="spinner" /> : "⚙️"} {m.tools.length} tool call{m.tools.length > 1 ? "s" : ""}
            {m.tools.some((t) => t.blocked) && <span className="pill warn">guard blocked a call</span>}
            <span className="muted"> {open ? "▲" : "▼"}</span>
          </button>
          <ol className={`trace-list ${open ? "open" : ""}`}>
            {m.tools.map((t) => (
              <li key={t.id} className={t.ok === undefined ? "running" : t.blocked ? "blocked" : t.ok ? "ok" : "err"}>
                <span className="tool-name">{TOOL_ICON[t.name] ?? "🔧"} {t.name}</span>
                {open && Object.keys(t.args).length > 0 && <code>{JSON.stringify(t.args)}</code>}
                <span className="tool-sum">{t.ok === undefined ? "running…" : t.summary}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
      {(m.text || m.pending) && (
        <div className="bot-row">
        <span className="bot-avatar">🧞</span>
        <div className="bubble bot">
          {m.text ? <div dangerouslySetInnerHTML={{ __html: md(m.text) }} /> : <span className="typing"><i /><i /><i /></span>}
        </div>
        </div>
      )}
      {!m.pending && !m.preview && !m.order && found.length > 0 && (
        <FoodCards restaurants={found.slice(0, 3)} canAct={canAct} onPick={(r, d) => onSend(`Add 1 × ${d.name} (${d.id}) from ${r.name}`)} />
      )}
      {m.preview && !m.order && (
        <div className="preview card">
          <div className="preview-head">
            <strong>{m.preview.restaurant.name}</strong>
            <span className="muted">ETA {m.preview.eta_minutes} min</span>
          </div>
          {m.preview.items.map((i: any) => (
            <div key={i.dish_id} className="line"><span>{i.quantity} × {i.name}</span><span>{rupee(i.line_total)}</span></div>
          ))}
          <div className="line total"><span>Total</span><span>{rupee(m.preview.total)}</span></div>
          <div className="muted small">Deliver to {m.preview.deliver_to.address}</div>
          {m.preview.high_value && <div className="warnbox">Above ₹2,000: Genie will ask you to confirm twice.</div>}
          {m.preview.over_budget && <div className="warnbox soft">Above your usual budget of {rupee(m.preview.budget)}.</div>}
          {canAct && (
            <div className="row-btns">
              <button className="primary" onClick={onYes}>Yes, place order</button>
              <button className="ghost" onClick={onNo}>Change something</button>
            </div>
          )}
        </div>
      )}
      {m.error && <div className="error">⚠️ {m.error}</div>}
      {m.meta && (
        <div className="meta">
          {(m.meta.latency_ms / 1000).toFixed(1)}s · {m.meta.tool_calls} tools · {m.meta.usage.prompt_tokens + m.meta.usage.completion_tokens} tokens · ${m.meta.usage.cost_usd.toFixed(4)} · {m.meta.models?.join(", ")}
        </div>
      )}
    </div>
  );
}

function FoodCards({ restaurants, canAct, onPick }: { restaurants: any[]; canAct: boolean; onPick: (r: any, d: any) => void }) {
  return (
    <div className="food-cards">
      {restaurants.map((r) => (
        <div key={r.id} className="food-card card" style={{ "--accent": CUISINE_COLOR[r.cuisine] ?? "var(--brand)" } as React.CSSProperties}>
          <div className="food-head">
            <div>
              <strong>{r.name}</strong>
              <div className="muted small">{r.cuisine} · {r.distance_km} km</div>
            </div>
            <div className="food-badges">
              <span className="badge-rating">★ {r.rating}</span>
              {r.eta_minutes && <span className="badge-eta">{r.eta_minutes} min</span>}
            </div>
          </div>
          {(r.top_dishes ?? []).slice(0, 3).map((d: any) => (
            <div key={d.id} className="food-dish">
              <span className="dish-emoji">{dishEmoji(d.name)}</span>
              <div className="grow">
                <div className="dish-name"><span className={`dot ${d.veg_type}`} /> {d.name}</div>
                <div className="muted small">{"🌶".repeat(d.spice_level)} · {d.eta_minutes} min{d.allergens.length ? ` · ${d.allergens.join(", ")}` : ""}</div>
              </div>
              <div className="dish-buy">
                <strong>{rupee(d.price)}</strong>
                {canAct && <button className="add-btn" onClick={() => onPick(r, d)}>ADD</button>}
              </div>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

function useNow(ms = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

const STEP_LABEL: Record<string, string> = { PLACED: "Placed", ACCEPTED: "Accepted", PREPARING: "Cooking", OUT_FOR_DELIVERY: "On the way", DELIVERED: "Delivered" };

function Tracker({ order }: { order: any }) {
  const now = useNow();
  if (!order) return null;
  const idx = STEPS.indexOf(order.status);
  const cancelled = order.status === "CANCELLED";
  const delivered = order.status === "DELIVERED";
  const leftSec = Math.max(0, Math.round(order.eta_minutes * 60 - (now - Date.parse(order.placed_at)) / 1000));
  const clock = `${Math.floor(leftSec / 60)}:${String(leftSec % 60).padStart(2, "0")}`;
  const pct = (Math.max(idx, 0) / (STEPS.length - 1)) * 100;
  return (
    <div className={`tracker card ${cancelled ? "cancelled" : ""} ${delivered ? "delivered" : ""}`}>
      <div className="preview-head">
        <strong>Order #{order.order_id.slice(-6)} · {order.restaurant.name}</strong>
        <span className={`countdown ${delivered ? "done" : ""}`}>{cancelled ? "Cancelled" : delivered ? "Delivered 🎉" : clock}</span>
      </div>
      {!cancelled && (
        <>
          <div className="road">
            <div className="road-fill" style={{ width: `${pct}%` }} />
            <span className={`scooter ${delivered ? "" : "moving"}`} style={{ left: `${pct}%` }}>{delivered ? "🏠" : "🛵"}</span>
          </div>
          <div className="steps">
            {STEPS.map((s, i) => (
              <div key={s} className={`step ${i <= idx ? "done" : ""} ${i === idx ? "now" : ""}`}>
                <span>{STEP_LABEL[s]}</span>
              </div>
            ))}
          </div>
          {!delivered && <div className="muted small">ETA {order.eta_minutes} min · {order.items.map((i: any) => `${i.quantity}× ${i.name}`).join(", ")}</div>}
        </>
      )}
      {order.cancellable && (
        <button className="link danger" onClick={() => api(`/orders/${order.order_id}/cancel`, { method: "POST" }).catch((e) => alert(e.message))}>Cancel order</button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- side panels

function CartPanel({ cart, orders, onChange }: { cart: any; orders: Record<string, any>; onChange: () => void }) {
  const setQty = async (dish: string, q: number) => {
    await api(`/cart/items/${dish}`, { method: "PATCH", body: { quantity: q } }).catch((e) => alert(e.message));
    onChange();
  };
  const recent = Object.values(orders).sort((a: any, b: any) => b.placed_at.localeCompare(a.placed_at)).slice(0, 4);
  return (
    <div className="panel">
      {!cart?.items?.length ? (
        <div className="empty-cart">
          <div className="empty-cart-icon">🛒</div>
          <strong>Your cart is empty</strong>
          <p className="muted small">Ask Genie for something tasty, or pick a cuisine on the left.</p>
          <button className="ghost" onClick={() => askGenie("Surprise me with something good under my budget")}>✨ Surprise me</button>
        </div>
      ) : (
        <>
          <div className="cart-rest" style={{ "--accent": CUISINE_COLOR[cart.restaurant.cuisine] ?? "var(--brand)" } as React.CSSProperties}>
            <span className="dish-emoji">{dishEmoji(cart.items[0]?.name ?? "")}</span>
            <div>
              <strong>{cart.restaurant.name}</strong>
              <div className="muted small">{cart.restaurant.cuisine} · ★ {cart.restaurant.rating} · {cart.restaurant.distance_km} km</div>
            </div>
          </div>
          {cart.items.map((i: any) => (
            <div key={`${i.dish_id}-${i.quantity}`} className="cart-line flash">
              <span className={`dot ${i.veg_type}`} title={i.veg_type} />
              <div className="grow">
                <div>{i.name}</div>
                <div className="muted small">{rupee(i.unit_price)} · spice {"🌶".repeat(i.spice_level)}{i.allergens.length ? ` · ${i.allergens.join(", ")}` : ""}</div>
              </div>
              <div className="qty">
                <button onClick={() => setQty(i.dish_id, i.quantity - 1)}>−</button>
                <span>{i.quantity}</span>
                <button onClick={() => setQty(i.dish_id, i.quantity + 1)}>+</button>
              </div>
            </div>
          ))}
          <div className="line total"><span>Total</span><span>{rupee(cart.total)}</span></div>
          <div className="muted small">ETA ~{cart.eta_minutes} min{cart.over_budget ? ` · above your ${rupee(cart.budget)} budget` : ""}</div>
          <button className="primary checkout" onClick={() => askGenie("Please preview my order so I can confirm it")}>
            Checkout with Genie · {rupee(cart.total)}
          </button>
          <p className="muted small center-text">Genie shows a final preview and waits for your yes.</p>
        </>
      )}
      {recent.length > 0 && (
        <>
          <h4>Recent orders</h4>
          {recent.map((o: any) => (
            <div key={o.order_id} className="recent">
              <span>{o.restaurant.name}</span>
              <span className={`status s-${o.status}`}>{o.status.replace(/_/g, " ").toLowerCase()}</span>
              <span>{rupee(o.total)}</span>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

function ProfilePanel({ me, onSaved }: { me: Profile; onSaved: (p: Profile) => void }) {
  const [v, setV] = useState<any>({ name: me.name, city: me.city, diet: me.diet, allergens: me.allergens, budget: me.budget, address_line: me.address });
  const [msg, setMsg] = useState("");
  const save = async () => {
    try {
      onSaved(await api<Profile>("/me", { method: "PUT", body: v }));
      setMsg("Saved. Genie and your MCP clients use this profile from now on.");
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  return (
    <div className="panel">
      <label>
        Name
        <input value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} />
      </label>
      <ProfileFields v={v} set={setV} />
      <button className="primary" onClick={save}>Save profile</button>
      {msg && <p className="muted small">{msg}</p>}
    </div>
  );
}

function ConnectPanel() {
  const [token, setTok] = useState("");
  const url = `${location.origin}/mcp`;
  const mint = async () => setTok((await api<{ token: string }>("/auth/mcp-token", { method: "POST" })).token);
  const desktop = JSON.stringify({ mcpServers: { twiggy: { command: "npx", args: ["-y", "mcp-remote", url, "--header", `Authorization: Bearer ${token || "<token>"}`] } } }, null, 2);
  const cursor = JSON.stringify({ mcpServers: { twiggy: { url, headers: { Authorization: `Bearer ${token || "<token>"}` } } } }, null, 2);
  return (
    <div className="panel">
      <p>Order from Claude Desktop, Cursor or MCP Inspector with the same account, cart and guardrails.</p>
      <div className="kv"><span>MCP URL</span><code>{url}</code></div>
      <button className="primary" onClick={mint}>{token ? "Generate another token" : "Generate MCP token"}</button>
      {token && <div className="kv"><span>Token</span><code className="wrap">{token}</code></div>}
      <h4>Claude Desktop (claude_desktop_config.json)</h4>
      <pre>{desktop}</pre>
      <h4>Cursor (.cursor/mcp.json)</h4>
      <pre>{cursor}</pre>
      <p className="muted small">Cart changes made from those clients show up here live.</p>
    </div>
  );
}
