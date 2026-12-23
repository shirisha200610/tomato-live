const { haversine } = require('./geo');

/**
 * Rider location store. Pings (every ~5s per rider) hit an in-memory map in O(1);
 * dirty entries are flushed to SQLite in ONE batched transaction per second
 * (write-behind), so DB write rate is bounded by the flush rate, not the ping rate.
 * Only the latest position per rider is kept (upsert), so storage is O(riders).
 */
class LocationStore {
  constructor(db, cfg) {
    this.db = db;
    this.cfg = cfg;
    this.map = new Map();
    this.dirty = new Set();
    for (const r of db.prepare('SELECT rider_id, lat, lng, ts FROM rider_locations').all()) {
      this.map.set(r.rider_id, { lat: r.lat, lng: r.lng, ts: r.ts });
    }
    this.upsert = db.prepare(
      `INSERT INTO rider_locations(rider_id, lat, lng, ts) VALUES (?,?,?,?)
       ON CONFLICT(rider_id) DO UPDATE SET lat=excluded.lat, lng=excluded.lng, ts=excluded.ts`
    );
    this.flushTx = db.transaction((ids) => {
      for (const id of ids) {
        const p = this.map.get(id);
        if (p) this.upsert.run(id, p.lat, p.lng, p.ts);
      }
    });
    this.timer = setInterval(() => this.flush(), 1000);
    this.timer.unref();
  }
  update(id, lat, lng, ts = Date.now()) {
    this.map.set(id, { lat, lng, ts });
    this.dirty.add(id);
  }
  get(id) { return this.map.get(id) || null; }
  isOnline(id, now = Date.now()) {
    const p = this.map.get(id);
    return !!p && now - p.ts <= this.cfg.riderOfflineMs;
  }
  flush() {
    if (!this.dirty.size) return;
    const ids = [...this.dirty];
    this.dirty.clear();
    try { this.flushTx(ids); } catch (e) { ids.forEach((i) => this.dirty.add(i)); console.error('location flush failed', e.message); }
  }
  /** Online riders within radius of a point, nearest first. */
  within(lat, lng, radiusM, now = Date.now()) {
    const dLat = radiusM / 111000;
    const dLng = radiusM / (111000 * Math.max(0.1, Math.cos((lat * Math.PI) / 180)));
    const out = [];
    for (const [id, p] of this.map) {
      if (now - p.ts > this.cfg.riderOfflineMs) continue; // offline: silent > 60s
      if (Math.abs(p.lat - lat) > dLat || Math.abs(p.lng - lng) > dLng) continue; // cheap bbox prefilter
      const dist = haversine(lat, lng, p.lat, p.lng);
      if (dist <= radiusM) out.push({ id, lat: p.lat, lng: p.lng, dist });
    }
    return out.sort((a, b) => a.dist - b.dist);
  }
  onlineCount(now = Date.now()) {
    let n = 0;
    for (const p of this.map.values()) if (now - p.ts <= this.cfg.riderOfflineMs) n++;
    return n;
  }
  close() { clearInterval(this.timer); this.flush(); }
}
module.exports = { LocationStore };
