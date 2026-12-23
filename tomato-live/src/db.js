const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, role TEXT NOT NULL, name TEXT NOT NULL,
  email TEXT UNIQUE, password_hash TEXT,
  lat REAL, lng REAL, capacity INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, restaurant_id TEXT NOT NULL,
  items TEXT NOT NULL, total REAL NOT NULL,
  status TEXT NOT NULL, payment_status TEXT NOT NULL DEFAULT 'pending', rider_id TEXT,
  pickup_lat REAL NOT NULL, pickup_lng REAL NOT NULL, drop_lat REAL NOT NULL, drop_lng REAL NOT NULL,
  idem_key TEXT, idem_hash TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  paid_at INTEGER, accepted_at INTEGER, ready_at INTEGER, picked_up_at INTEGER,
  delivered_at INTEGER, cancelled_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_orders_idem ON orders(customer_id, idem_key) WHERE idem_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_orders_status ON orders(status, rider_id);
CREATE INDEX IF NOT EXISTS ix_orders_customer ON orders(customer_id, created_at);
CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT, ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_events_order ON order_events(order_id, id);
CREATE TABLE IF NOT EXISTS offers (
  id TEXT PRIMARY KEY, order_id TEXT NOT NULL, rider_id TEXT NOT NULL,
  status TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, resolved_at INTEGER
);
-- DB-level guards: one live offer per order, and at most one accepted offer per order.
CREATE UNIQUE INDEX IF NOT EXISTS ux_offer_one_pending ON offers(order_id) WHERE status = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS ux_offer_one_accepted ON offers(order_id) WHERE status = 'accepted';
CREATE INDEX IF NOT EXISTS ix_offers_rider ON offers(rider_id, status);
CREATE TABLE IF NOT EXISTS rider_locations (
  rider_id TEXT PRIMARY KEY, lat REAL NOT NULL, lng REAL NOT NULL, ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, order_id TEXT, offer_id TEXT,
  run_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'queued'
);
CREATE INDEX IF NOT EXISTS ix_jobs_due ON jobs(status, run_at);
CREATE TABLE IF NOT EXISTS payment_events (
  id TEXT PRIMARY KEY, order_id TEXT NOT NULL, amount REAL NOT NULL, received_at INTEGER NOT NULL
);
`;

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('busy_timeout = 5000');
  db.exec(SCHEMA);
  return db;
}
module.exports = { openDb };
