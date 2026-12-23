const crypto = require('crypto');
const express = require('express');
const { z } = require('zod');
const { loadConfig } = require('./config');
const { openDb } = require('./db');
const { AppError, E } = require('./errors');
const { signJwt, hashPassword, checkPassword, authenticate, requireRole } = require('./auth');
const { LocationStore } = require('./locations');
const { createJobs } = require('./jobs');
const { createOrders } = require('./orders');
const { createDispatcher } = require('./dispatch');
const { createPayments } = require('./payments');
const { createSupport } = require('./support');
const openapi = require('./openapi');

const bus = () => { const b = new (require('events'))(); b.setMaxListeners(0); return b; };

function createApp(overrides = {}) {
  const cfg = loadConfig(overrides);
  const db = openDb(cfg.dbPath);
  const events = bus();
  const locations = new LocationStore(db, cfg);
  const jobs = createJobs(db);
  const orders = createOrders({ db, cfg, bus: events, locations, jobs });
  const dispatcher = createDispatcher({ db, cfg, bus: events, locations, jobs, orders });
  const payments = createPayments({ db, cfg, orders });
  const support = createSupport({ db, cfg, locations, orders });
  const auth = authenticate(cfg);

  const insUser = db.prepare('INSERT INTO users(id,role,name,email,password_hash,lat,lng,capacity,created_at) VALUES (?,?,?,?,?,?,?,?,?)');
  const token = (u) => signJwt({ sub: u.id, role: u.role }, cfg.jwtSecret);

  if (cfg.adminPassword && !db.prepare('SELECT 1 FROM users WHERE email=?').get(cfg.adminEmail)) {
    insUser.run(crypto.randomUUID(), 'admin', 'Admin', cfg.adminEmail, hashPassword(cfg.adminPassword), null, null, null, Date.now());
  }

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

  // Bonus: fixed-window rate limiter per actor (hooks that tests/simulators hammer are exempt).
  const hits = new Map();
  const rlTimer = setInterval(() => { const n = Date.now(); for (const [k, v] of hits) if (v.reset < n) hits.delete(k); }, 30000);
  rlTimer.unref();
  app.use((req, res, next) => {
    if (!cfg.rateLimitPerMin || /^\/(docs|openapi|healthz|api\/eval|api\/payments\/webhook)/.test(req.path) || /\/location$/.test(req.path)) return next();
    const now = Date.now();
    // Keyed per bearer token (per actor), falling back to IP for anonymous calls, so a load test
    // from one IP is not throttled as one client.
    const key = req.get('authorization') || req.ip;
    let h = hits.get(key);
    if (!h || h.reset < now) { h = { n: 0, reset: now + 60000 }; hits.set(key, h); }
    h.n++;
    res.set('X-RateLimit-Limit', String(cfg.rateLimitPerMin));
    res.set('X-RateLimit-Remaining', String(Math.max(0, cfg.rateLimitPerMin - h.n)));
    if (h.n > cfg.rateLimitPerMin) {
      res.set('Retry-After', String(Math.ceil((h.reset - now) / 1000)));
      return next(new AppError(429, 'RATE_LIMITED', 'Too many requests'));
    }
    next();
  });

  const parse = (schema, body) => {
    const r = schema.safeParse(body ?? {});
    if (!r.success) throw E.validation('Invalid request', r.error.issues);
    return r.data;
  };

  // ---------- meta ----------
  app.get('/healthz', (_req, res) => res.json({ ok: true, riders_online: locations.onlineCount(), dispatch: dispatcher.stats }));
  app.get('/openapi.json', (_req, res) => res.json(openapi));
  app.get('/docs', (_req, res) => res.type('html').send(`<!doctype html><html><head><title>Tomato Live API</title><meta charset="utf-8">
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css"></head><body><div id="ui"></div>
<script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({url:'/openapi.json',dom_id:'#ui'})</script></body></html>`));

  // ---------- auth ----------
  const registerSchema = z.object({
    name: z.string().min(1).max(100), email: z.string().email().max(200), password: z.string().min(8).max(200),
    role: z.enum(['customer', 'restaurant', 'rider']),
    lat: z.number().min(-90).max(90).optional(), lng: z.number().min(-180).max(180).optional(),
    capacity: z.number().int().min(1).max(10).optional(),
  });
  app.post('/api/auth/register', (req, res) => {
    const b = parse(registerSchema, req.body);
    if (b.role === 'restaurant' && (b.lat == null || b.lng == null)) throw E.validation('restaurants need lat and lng');
    if (db.prepare('SELECT 1 FROM users WHERE email=?').get(b.email.toLowerCase())) throw E.conflict('EMAIL_TAKEN', 'Email already registered');
    const u = { id: crypto.randomUUID(), role: b.role };
    insUser.run(u.id, b.role, b.name, b.email.toLowerCase(), hashPassword(b.password), b.lat ?? null, b.lng ?? null, b.role === 'rider' ? (b.capacity ?? 2) : null, Date.now());
    res.status(201).json({ id: u.id, role: u.role, token: token(u) });
  });
  app.post('/api/auth/login', (req, res) => {
    const b = parse(z.object({ email: z.string().email(), password: z.string().min(1) }), req.body);
    const u = db.prepare('SELECT * FROM users WHERE email=?').get(b.email.toLowerCase());
    if (!u || !checkPassword(b.password, u.password_hash)) throw E.unauthorized('Invalid email or password');
    res.json({ id: u.id, role: u.role, token: token(u) });
  });

  // ---------- eval hook (flag-gated) ----------
  const actorsSchema = z.object({
    riders: z.number().int().min(0).max(2000).default(0),
    restaurants: z.number().int().min(0).max(2000).default(0),
    customers: z.number().int().min(0).max(5000).default(0),
    near: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).default({ lat: 12.9716, lng: 77.5946 }),
    rider_capacity: z.number().int().min(1).max(10).default(2),
  });
  app.post('/api/eval/actors', (req, res) => {
    if (!cfg.evalEnabled) throw E.notFound('Route');
    const b = parse(actorsSchema, req.body);
    const j = (spread) => (Math.random() * 2 - 1) * spread;
    const out = { riders: [], restaurants: [], customers: [] };
    db.transaction(() => {
      const mk = (role, i, spread, cap) => {
        const id = crypto.randomUUID();
        const lat = b.near.lat + j(spread); const lng = b.near.lng + j(spread);
        insUser.run(id, role, `${role}-${i + 1}`, null, null, lat, lng, cap, Date.now());
        return { id, lat, lng, token: signJwt({ sub: id, role }, cfg.jwtSecret, 7 * 86400) };
      };
      for (let i = 0; i < b.riders; i++) {
        const u = mk('rider', i, 0.01, b.rider_capacity);
        locations.update(u.id, u.lat, u.lng);
        out.riders.push({ id: u.id, token: u.token, capacity: b.rider_capacity });
      }
      for (let i = 0; i < b.restaurants; i++) { const u = mk('restaurant', i, 0.01, null); out.restaurants.push({ id: u.id, token: u.token }); }
      for (let i = 0; i < b.customers; i++) { const u = mk('customer', i, 0.02, null); out.customers.push({ id: u.id, token: u.token }); }
    })();
    locations.flush();
    res.json(out);
  });

  // ---------- orders ----------
  app.post('/api/orders', auth, requireRole('customer'), (req, res) => {
    const idem = req.get('Idempotency-Key') || undefined;
    const { row, created } = orders.create(req.user, req.body, idem);
    if (!created) res.set('Idempotent-Replayed', 'true');
    res.status(created ? 201 : 200).json(orders.toJson(row));
  });
  app.get('/api/orders', auth, (req, res) => res.json({ orders: orders.list(req.user).map(orders.toJson) }));
  app.get('/api/orders/:id', auth, (req, res) => res.json(orders.toJson(orders.get(req.params.id, req.user))));
  app.post('/api/orders/:id/status', auth, (req, res) => res.json(orders.toJson(orders.transition(req.params.id, req.user, req.body))));

  // ---------- realtime tracking (SSE) ----------
  app.get('/api/orders/:id/track', authenticate(cfg, { allowQueryToken: true }), (req, res) => {
    const o = orders.get(req.params.id, req.user);
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    send('snapshot', orders.snapshot(o));
    const chan = 'o:' + o.id;
    const onEvt = (e) => send(e.type, e.data);
    events.on(chan, onEvt);
    // ETA keeps ticking even if the rider is momentarily silent.
    const etaTimer = setInterval(() => { const cur = orders.row(o.id); if (cur) send('eta', orders.snapshot(cur)); }, 5000);
    const beat = setInterval(() => res.write(': keep-alive\n\n'), 15000);
    req.on('close', () => { events.off(chan, onEvt); clearInterval(etaTimer); clearInterval(beat); });
  });

  // ---------- riders ----------
  const locSchema = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });
  const ownRider = (req) => {
    if (!(req.user.role === 'admin' || (req.user.role === 'rider' && req.user.sub === req.params.id))) throw E.forbidden('You can only act as yourself');
  };
  app.post('/api/riders/:id/location', auth, (req, res) => {
    ownRider(req);
    const b = parse(locSchema, req.body);
    locations.update(req.params.id, b.lat, b.lng);
    orders.publishRiderLocation(req.params.id);
    res.status(202).json({ ok: true });
  });
  app.get('/api/riders/:id/offers', auth, (req, res) => res.json({ offers: dispatcher.offersFor(req.params.id, req.user) }));
  app.post('/api/riders/:id/offers/:offerId/accept', auth, (req, res) => res.json(dispatcher.accept(req.params.id, req.params.offerId, req.user)));

  // ---------- payments ----------
  app.post('/api/payments/webhook', (req, res) => res.json(payments.handleWebhook(req.rawBody, req.get('X-Signature'))));
  app.post('/api/payments/mock/charge', auth, requireRole('customer', 'admin'), (req, res) => {
    const b = parse(z.object({ order_id: z.string().min(1) }), req.body);
    res.json(payments.mockCharge(req.user, b.order_id));
  });

  // ---------- support + ops ----------
  app.post('/api/support/ask', auth, requireRole('customer', 'admin'), async (req, res) => res.json(await support.ask(req.user, req.body || {})));
  app.get('/api/admin/delay-report', auth, requireRole('admin'), (_req, res) => res.json(support.delayReport()));

  // ---------- errors ----------
  app.use((req, _res, next) => next(new AppError(404, 'NOT_FOUND', `No route ${req.method} ${req.path}`)));
  app.use((err, _req, res, _next) => {
    if (err instanceof AppError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
    }
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'INVALID_JSON', message: 'Malformed JSON body' } });
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Body too large' } });
    console.error(err);
    res.status(500).json({ error: { code: 'INTERNAL', message: 'Internal server error' } });
  });

  dispatcher.start();
  const close = () => { dispatcher.stop(); clearInterval(rlTimer); locations.close(); db.close(); };
  return { app, db, cfg, dispatcher, locations, close };
}
module.exports = { createApp };
