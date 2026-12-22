import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.ts";
import type { VegType } from "./domain/rules.ts";

export interface RestaurantRow {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

export interface DishRow {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, city TEXT NOT NULL, cuisine TEXT NOT NULL,
  description TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL, rating REAL NOT NULL,
  open_hours TEXT NOT NULL, is_open INTEGER NOT NULL, price_band INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rest_city ON restaurants(city);

CREATE TABLE IF NOT EXISTS dishes (
  id TEXT PRIMARY KEY, restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  name TEXT NOT NULL, veg_type TEXT NOT NULL CHECK (veg_type IN ('veg','egg','nonveg')),
  jain_friendly INTEGER NOT NULL, spice_level INTEGER NOT NULL, allergens TEXT NOT NULL,
  price INTEGER NOT NULL, prep_minutes INTEGER NOT NULL, rating REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dish_rest ON dishes(restaurant_id);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT, name TEXT NOT NULL,
  diet TEXT NOT NULL, allergens TEXT NOT NULL, budget INTEGER NOT NULL, city TEXT NOT NULL,
  address_line TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL,
  is_eval INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tokens (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tokens_user ON tokens(user_id);

CREATE TABLE IF NOT EXISTS carts (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT REFERENCES restaurants(id), version INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cart_items (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dish_id TEXT NOT NULL REFERENCES dishes(id), quantity INTEGER NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (user_id, dish_id)
);

CREATE TABLE IF NOT EXISTS confirmations (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT NOT NULL, cart_version INTEGER NOT NULL, cart_hash TEXT NOT NULL,
  total INTEGER NOT NULL, snapshot TEXT NOT NULL, high_value INTEGER NOT NULL,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id), items TEXT NOT NULL,
  total INTEGER NOT NULL, address TEXT NOT NULL, eta_minutes INTEGER NOT NULL,
  status TEXT NOT NULL, history TEXT NOT NULL, confirmation_id TEXT NOT NULL UNIQUE,
  placed_at TEXT NOT NULL, status_changed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, placed_at);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
`;

function open(): DatabaseSync {
  const file = process.env.DB_FILE ?? path.join(config.dataDir, "twiggy.db");
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  seed(db);
  return db;
}

function seed(db: DatabaseSync) {
  const count = (db.prepare("SELECT COUNT(*) AS n FROM restaurants").get() as { n: number }).n;
  if (count > 0) return;
  const restaurants = JSON.parse(fs.readFileSync(path.join(config.seedDir, "restaurants.json"), "utf8")) as RestaurantRow[];
  const dishes = JSON.parse(fs.readFileSync(path.join(config.seedDir, "dishes.json"), "utf8")) as DishRow[];
  const insR = db.prepare("INSERT INTO restaurants VALUES (?,?,?,?,?,?,?,?,?,?,?)");
  const insD = db.prepare("INSERT INTO dishes VALUES (?,?,?,?,?,?,?,?,?,?)");
  db.exec("BEGIN");
  try {
    for (const r of restaurants)
      insR.run(r.id, r.name, r.city, r.cuisine, r.description, r.lat, r.lng, r.rating, r.open_hours, r.is_open ? 1 : 0, r.price_band);
    for (const d of dishes)
      insD.run(d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly ? 1 : 0, d.spice_level, JSON.stringify(d.allergens ?? []), d.price, d.prep_minutes, d.rating);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  console.log(`[db] seeded ${restaurants.length} restaurants, ${dishes.length} dishes`);
}

export const db = open();

export function tx<T>(fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const r = fn();
    db.exec("COMMIT");
    return r;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export const mapRestaurant = (r: any): RestaurantRow => ({ ...r, is_open: !!r.is_open });
export const mapDish = (d: any): DishRow => ({ ...d, jain_friendly: !!d.jain_friendly, allergens: JSON.parse(d.allergens) });

/** Catalogue is read-only after seeding, so cache it in memory for fast filtering. */
export const catalog = (() => {
  const restaurants = (db.prepare("SELECT * FROM restaurants").all() as any[]).map(mapRestaurant);
  const dishes = (db.prepare("SELECT * FROM dishes").all() as any[]).map(mapDish);
  const restaurantById = new Map(restaurants.map((r) => [r.id, r]));
  const dishById = new Map(dishes.map((d) => [d.id, d]));
  const dishesByRestaurant = new Map<string, DishRow[]>();
  for (const d of dishes) {
    const list = dishesByRestaurant.get(d.restaurant_id) ?? [];
    list.push(d);
    dishesByRestaurant.set(d.restaurant_id, list);
  }
  return { restaurants, dishes, restaurantById, dishById, dishesByRestaurant };
})();
