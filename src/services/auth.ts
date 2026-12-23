import crypto from "node:crypto";
import { db } from "../db.ts";
import { config, CITY_CENTERS } from "../config.ts";
import { normalizeAllergens, normalizeDiet, type Allergen, type Diet, DIETS } from "../domain/rules.ts";
import { fail } from "./errors.ts";

export interface User {
  id: string;
  email: string;
  name: string;
  diet: Diet;
  allergens: Allergen[];
  budget: number;
  city: string;
  address: { line: string; lat: number; lng: number };
  is_eval: boolean;
}

const CITY_ALIASES: Record<string, string> = {
  bangalore: "Bengaluru", bengaluru: "Bengaluru", blr: "Bengaluru",
  bombay: "Mumbai", mumbai: "Mumbai",
  delhi: "Delhi", "new delhi": "Delhi", ncr: "Delhi",
  hyderabad: "Hyderabad", hyd: "Hyderabad",
  chennai: "Chennai", madras: "Chennai",
  pune: "Pune", poona: "Pune",
};

export function normalizeCity(input: unknown): string {
  const c = CITY_ALIASES[String(input ?? "").trim().toLowerCase()];
  if (!c) fail("BAD_REQUEST", `Unsupported city "${input}". Twiggy delivers in: ${Object.keys(CITY_CENTERS).join(", ")}.`);
  return c!;
}

const now = () => new Date().toISOString();
const newId = (p: string) => `${p}_${crypto.randomBytes(9).toString("base64url")}`;
const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

function hashPassword(pw: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString("base64")}$${hash.toString("base64")}`;
}

function verifyPassword(pw: string, stored: string | null): boolean {
  if (!stored) return false;
  const [scheme, saltB64, hashB64] = stored.split("$");
  if (scheme !== "scrypt") return false;
  const expected = Buffer.from(hashB64, "base64");
  const actual = crypto.scryptSync(pw, Buffer.from(saltB64, "base64"), expected.length, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(expected, actual);
}

function mapUser(r: any): User {
  return {
    id: r.id,
    email: r.email,
    name: r.name,
    diet: r.diet,
    allergens: JSON.parse(r.allergens),
    budget: r.budget,
    city: r.city,
    address: { line: r.address_line, lat: r.lat, lng: r.lng },
    is_eval: !!r.is_eval,
  };
}

export interface ProfileInput {
  name?: string;
  diet?: string;
  allergens?: string[];
  budget?: number;
  city?: string;
  address_line?: string;
}

function validateProfile(p: ProfileInput, base?: User) {
  if (p.diet !== undefined && !(DIETS as readonly string[]).includes(normalizeDiet(p.diet))) fail("BAD_REQUEST", "Invalid diet");
  if (p.budget !== undefined && (!Number.isFinite(Number(p.budget)) || Number(p.budget) <= 0 || Number(p.budget) > 100000))
    fail("BAD_REQUEST", "budget must be a positive number of rupees");
  if (p.allergens !== undefined && !Array.isArray(p.allergens)) fail("BAD_REQUEST", "allergens must be an array");
  const city = p.city !== undefined ? normalizeCity(p.city) : base?.city ?? "Bengaluru";
  const center = CITY_CENTERS[city];
  const cityChanged = !base || city !== base.city;
  return {
    name: (p.name ?? base?.name ?? "Twiggy user").toString().slice(0, 80),
    diet: p.diet !== undefined ? normalizeDiet(p.diet) : base?.diet ?? "veg",
    allergens: p.allergens !== undefined ? normalizeAllergens(p.allergens) : base?.allergens ?? [],
    budget: p.budget !== undefined ? Math.round(Number(p.budget)) : base?.budget ?? 500,
    city,
    address_line: (p.address_line ?? (cityChanged ? center.area : base!.address.line)).toString().slice(0, 200),
    lat: cityChanged ? center.lat : base!.address.lat,
    lng: cityChanged ? center.lng : base!.address.lng,
  };
}

export function createUser(input: ProfileInput & { email: string; password?: string; is_eval?: boolean }): User {
  const email = String(input.email ?? "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail("BAD_REQUEST", "A valid email is required");
  if (!input.is_eval && (!input.password || input.password.length < 8)) fail("BAD_REQUEST", "Password must be at least 8 characters");
  if (db.prepare("SELECT 1 FROM users WHERE email = ?").get(email)) fail("CONFLICT", "An account with this email already exists");
  const p = validateProfile(input);
  const id = newId("usr");
  db.prepare(
    `INSERT INTO users (id,email,password_hash,name,diet,allergens,budget,city,address_line,lat,lng,is_eval,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(id, email, input.password ? hashPassword(input.password) : null, p.name, p.diet, JSON.stringify(p.allergens), p.budget, p.city, p.address_line, p.lat, p.lng, input.is_eval ? 1 : 0, now());
  return getUser(id)!;
}

export function login(email: string, password: string): User {
  const row = db.prepare("SELECT * FROM users WHERE email = ?").get(String(email ?? "").trim().toLowerCase()) as any;
  // Always run a hash comparison so response time doesn't reveal whether the email exists.
  const ok = verifyPassword(String(password ?? ""), row?.password_hash ?? "scrypt$AAAAAAAAAAAAAAAAAAAAAA==$" + "A".repeat(88));
  if (!row || !ok) fail("UNAUTHORIZED", "Invalid email or password");
  return mapUser(row);
}

export function updateProfile(userId: string, input: ProfileInput): User {
  const base = getUser(userId) ?? fail("NOT_FOUND", "User not found");
  const p = validateProfile(input, base);
  db.prepare("UPDATE users SET name=?, diet=?, allergens=?, budget=?, city=?, address_line=?, lat=?, lng=? WHERE id=?").run(
    p.name, p.diet, JSON.stringify(p.allergens), p.budget, p.city, p.address_line, p.lat, p.lng, userId,
  );
  return getUser(userId)!;
}

export function getUser(id: string): User | null {
  const r = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
  return r ? mapUser(r) : null;
}

/** Opaque bearer token. Only its SHA-256 is stored, so a DB leak doesn't leak tokens. */
export function issueToken(userId: string, label = "web"): string {
  const token = `tg_${crypto.randomBytes(32).toString("base64url")}`;
  const exp = new Date(Date.now() + config.tokenTtlDays * 86400_000).toISOString();
  db.prepare("INSERT INTO tokens (token_hash,user_id,label,created_at,expires_at) VALUES (?,?,?,?,?)").run(sha256(token), userId, label, now(), exp);
  return token;
}

export function revokeToken(token: string) {
  db.prepare("DELETE FROM tokens WHERE token_hash = ?").run(sha256(token));
}

export function authenticate(token: string | undefined | null): User | null {
  if (!token || !token.startsWith("tg_")) return null;
  const row = db.prepare("SELECT user_id, expires_at FROM tokens WHERE token_hash = ?").get(sha256(token)) as any;
  if (!row || row.expires_at < now()) return null;
  return getUser(row.user_id);
}

export function bearerFrom(header: string | undefined): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? "");
  return m ? m[1] : null;
}

export function publicProfile(u: User) {
  return {
    id: u.id,
    name: u.name,
    email: u.is_eval ? undefined : u.email,
    diet: u.diet,
    allergens: u.allergens,
    budget: u.budget,
    city: u.city,
    address: u.address.line,
  };
}
