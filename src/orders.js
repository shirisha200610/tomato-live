const crypto = require('crypto');
const { z } = require('zod');
const { E } = require('./errors');
const { computeEta } = require('./eta');

const LEGAL = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};
const STATUSES = Object.keys(LEGAL);
const STAMP = { ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at' };

const loc = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });
const itemSchema = z.object({
  name: z.string().min(1).max(120),
  qty: z.number().int().min(1).max(100),
  price: z.number().min(0).max(1e6),
});
const createSchema = z.object({
  restaurant_id: z.string().min(1).max(100),
  items: z.array(itemSchema).min(1).max(50),
  delivery: loc.optional(),
});
const statusSchema = z.object({ status: z.enum(STATUSES) });

/** Accept common field-name variants so clients are not punished for naming differences. */
function normalizeCreateBody(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return b;
  const n = { restaurant_id: b.restaurant_id ?? b.restaurantId ?? b.restaurant };
  let items = b.items;
  if (items === undefined && typeof (b.total ?? b.amount) === 'number') {
    items = [{ name: 'Order', qty: 1, price: b.total ?? b.amount }];
  }
  if (Array.isArray(items)) {
    n.items = items.map((i) => (i && typeof i === 'object'
      ? { name: i.name ?? i.item_id ?? i.itemId ?? i.id ?? i.sku ?? 'item', qty: i.qty ?? i.quantity ?? 1, price: i.price ?? i.unit_price ?? i.unitPrice ?? 0 }
      : i));
  } else n.items = items;
  const d = b.delivery ?? b.delivery_location ?? b.deliveryLocation ?? b.dropoff ?? b.customer_location ?? b.location ?? b.address;
  if (d && typeof d === 'object') n.delivery = { lat: d.lat ?? d.latitude, lng: d.lng ?? d.lon ?? d.longitude };
  return n;
}

function createOrders({ db, cfg, bus, locations, jobs }) {
  const q = {
    get: db.prepare('SELECT * FROM orders WHERE id=?'),
    user: db.prepare('SELECT * FROM users WHERE id=?'),
    byIdem: db.prepare('SELECT * FROM orders WHERE customer_id=? AND idem_key=?'),
    ins: db.prepare(`INSERT INTO orders(id,customer_id,restaurant_id,items,total,status,payment_status,pickup_lat,pickup_lng,drop_lat,drop_lng,idem_key,idem_hash,created_at,updated_at)
      VALUES (?,?,?,?,?,'PLACED','pending',?,?,?,?,?,?,?,?)`),
    mine: db.prepare('SELECT * FROM orders WHERE customer_id=? ORDER BY created_at DESC LIMIT 100'),
    event: db.prepare('INSERT INTO order_events(order_id,type,data,ts) VALUES (?,?,?,?)'),
    expireOffers: db.prepare(`UPDATE offers SET status='cancelled', resolved_at=? WHERE order_id=? AND status='pending'`),
    activeForRider: db.prepare(`SELECT * FROM orders WHERE rider_id=? AND status IN ('READY','PICKED_UP')`),
    timeline: db.prepare('SELECT type, data, ts FROM order_events WHERE order_id=? ORDER BY id'),
  };

  const svc = { LEGAL, STATUSES };

  svc.recordEvent = (orderId, type, data) => q.event.run(orderId, type, data ? JSON.stringify(data) : null, Date.now());
  svc.timeline = (orderId) => q.timeline.all(orderId).map((e) => ({ type: e.type, data: e.data ? JSON.parse(e.data) : null, ts: new Date(e.ts).toISOString() }));
  svc.row = (id) => q.get.get(id);

  svc.toJson = (o) => {
    const iso = (t) => (t ? new Date(t).toISOString() : null);
    return {
      id: o.id,
      status: o.status,
      total: o.total,
      currency: 'INR',
      payment_status: o.payment_status,
      customer_id: o.customer_id,
      restaurant_id: o.restaurant_id,
      rider_id: o.rider_id,
      items: JSON.parse(o.items),
      pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
      dropoff: { lat: o.drop_lat, lng: o.drop_lng },
      eta: computeEta(o, locations, cfg),
      created_at: iso(o.created_at),
      updated_at: iso(o.updated_at),
      accepted_at: iso(o.accepted_at),
      ready_at: iso(o.ready_at),
      picked_up_at: iso(o.picked_up_at),
      delivered_at: iso(o.delivered_at),
      cancelled_at: iso(o.cancelled_at),
    };
  };

  svc.canView = (o, user) =>
    user.role === 'admin' ||
    (user.role === 'customer' && o.customer_id === user.sub) ||
    (user.role === 'restaurant' && o.restaurant_id === user.sub) ||
    (user.role === 'rider' && o.rider_id === user.sub);

  svc.get = (id, user) => {
    const o = q.get.get(id);
    if (!o) throw E.notFound('Order');
    if (!svc.canView(o, user)) throw E.forbidden('You cannot view this order');
    return o;
  };

  svc.list = (user) => {
    if (user.role !== 'customer') throw E.forbidden('Only customers can list their orders here');
    return q.mine.all(user.sub);
  };

  /** Snapshot used by SSE and event payloads. */
  svc.snapshot = (o) => {
    const rl = o.rider_id ? locations.get(o.rider_id) : null;
    return {
      order_id: o.id,
      status: o.status,
      payment_status: o.payment_status,
      rider_id: o.rider_id,
      rider_location: rl ? { lat: rl.lat, lng: rl.lng, ts: new Date(rl.ts).toISOString(), online: locations.isOnline(o.rider_id) } : null,
      eta: computeEta(o, locations, cfg),
    };
  };
  svc.publish = (o, type) => bus.emit('o:' + o.id, { type, data: svc.snapshot(o) });

  /** A rider ping fans out to every order they are currently carrying. */
  svc.publishRiderLocation = (riderId) => {
    for (const o of q.activeForRider.all(riderId)) svc.publish(o, 'location');
  };

  svc.create = (user, rawBody, idemKey) => {
    const parsed = createSchema.safeParse(normalizeCreateBody(rawBody));
    if (!parsed.success) throw E.validation('Invalid order payload', parsed.error.issues);
    const body = parsed.data;
    if (idemKey && (idemKey.length > 200)) throw E.validation('Idempotency-Key too long');
    const restaurant = q.user.get(body.restaurant_id);
    if (!restaurant || restaurant.role !== 'restaurant') throw E.notFound('Restaurant');
    const customer = q.user.get(user.sub);
    const drop = body.delivery || (customer && customer.lat != null ? { lat: customer.lat, lng: customer.lng } : null);
    if (!drop) throw E.validation('delivery location required', [{ path: ['delivery'], message: 'required' }]);
    if (restaurant.lat == null) throw E.validation('Restaurant has no location');
    const total = Math.round(body.items.reduce((s, i) => s + i.qty * i.price, 0) * 100) / 100;
    const hash = crypto.createHash('sha256')
      .update(JSON.stringify([body.restaurant_id, body.items, drop.lat, drop.lng])).digest('hex');

    const tx = db.transaction(() => {
      if (idemKey) {
        const ex = q.byIdem.get(user.sub, idemKey);
        if (ex) {
          if (ex.idem_hash !== hash) throw new (require('./errors').AppError)(422, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was already used with a different payload');
          return { row: ex, created: false };
        }
      }
      const id = crypto.randomUUID();
      const now = Date.now();
      q.ins.run(id, user.sub, body.restaurant_id, JSON.stringify(body.items), total,
        restaurant.lat, restaurant.lng, drop.lat, drop.lng, idemKey || null, idemKey ? hash : null, now, now);
      svc.recordEvent(id, 'placed', { total });
      return { row: q.get.get(id), created: true };
    });
    return tx.immediate();
  };

  /**
   * Legal transitions only; ownership first (403), then legality (409), then role-vs-target (403).
   * Accept requires a succeeded payment (402). READY enqueues a dispatch job - never dispatches inline.
   */
  svc.transition = (id, user, rawBody) => {
    const parsed = statusSchema.safeParse(rawBody);
    if (!parsed.success) throw E.validation(`status must be one of ${STATUSES.join(', ')}`, parsed.error.issues);
    const next = parsed.data.status;
    const tx = db.transaction(() => {
      const o = q.get.get(id);
      if (!o) throw E.notFound('Order');
      const related = svc.canView(o, user);
      if (!related) throw E.forbidden('You are not a party to this order');
      if (!LEGAL[o.status].includes(next)) {
        throw E.conflict('ILLEGAL_TRANSITION', `Cannot move order from ${o.status} to ${next}`, { from: o.status, to: next, allowed: LEGAL[o.status] });
      }
      const allowed =
        user.role === 'admin' ||
        (user.role === 'restaurant' && ['ACCEPTED', 'READY', 'CANCELLED'].includes(next)) ||
        (user.role === 'rider' && ['PICKED_UP', 'DELIVERED'].includes(next)) ||
        (user.role === 'customer' && next === 'CANCELLED' && ['PLACED', 'ACCEPTED'].includes(o.status));
      if (!allowed) throw E.forbidden(`Role ${user.role} cannot set ${next} from ${o.status}`);
      if (next === 'ACCEPTED' && o.payment_status !== 'paid') {
        throw new (require('./errors').AppError)(402, 'PAYMENT_REQUIRED', 'Order cannot be accepted until payment has succeeded');
      }
      const now = Date.now();
      db.prepare(`UPDATE orders SET status=?, ${STAMP[next]}=?, updated_at=? WHERE id=?`).run(next, now, now, id);
      if (next === 'CANCELLED') {
        q.expireOffers.run(now, id);
        if (o.payment_status === 'paid') db.prepare(`UPDATE orders SET payment_status='refund_pending' WHERE id=?`).run(id);
      }
      svc.recordEvent(id, 'status_' + next.toLowerCase(), { from: o.status, by: user.role });
      if (next === 'READY') jobs.enqueueDispatch(id, now);
      return q.get.get(id);
    });
    const row = tx.immediate();
    svc.publish(row, 'status');
    return row;
  };

  return svc;
}

module.exports = { createOrders, LEGAL, STATUSES };
