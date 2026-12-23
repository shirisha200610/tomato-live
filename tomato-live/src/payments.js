const crypto = require('crypto');
const { z } = require('zod');
const { AppError, E } = require('./errors');

const eventSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1),
  data: z.object({ order_id: z.string().min(1), amount: z.number() }),
});

function signPayload(secret, t, raw) {
  return crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
}

/** Header: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>. Constant-time compare, timestamp tolerance. */
function verifySignature(cfg, header, raw, nowMs = Date.now()) {
  if (!header || typeof header !== 'string') return false;
  const parts = Object.fromEntries(header.split(',').map((p) => { const i = p.indexOf('='); return [p.slice(0, i).trim(), p.slice(i + 1).trim()]; }));
  const t = Number(parts.t);
  if (!parts.v1 || !Number.isFinite(t)) return false;
  if (Math.abs(nowMs / 1000 - t) > cfg.webhookToleranceSec) return false; // stale => replay of an old capture
  const expected = Buffer.from(signPayload(cfg.webhookSecret, parts.t, raw), 'hex');
  let given;
  try { given = Buffer.from(parts.v1, 'hex'); } catch { return false; }
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function createPayments({ db, cfg, orders }) {
  const q = {
    order: db.prepare('SELECT * FROM orders WHERE id=?'),
    seen: db.prepare('SELECT 1 FROM payment_events WHERE id=?'),
    ins: db.prepare('INSERT INTO payment_events(id,order_id,amount,received_at) VALUES (?,?,?,?)'),
    pay: db.prepare(`UPDATE orders SET payment_status='paid', paid_at=?, updated_at=? WHERE id=?`),
    payCancelled: db.prepare(`UPDATE orders SET payment_status='refund_pending', updated_at=? WHERE id=?`),
  };
  const svc = {};

  svc.handleWebhook = (rawBuf, sigHeader) => {
    const raw = rawBuf ? rawBuf.toString('utf8') : '';
    if (!verifySignature(cfg, sigHeader, raw)) throw new AppError(400, 'INVALID_SIGNATURE', 'Webhook signature invalid or timestamp outside tolerance');
    let evt;
    try { evt = eventSchema.parse(JSON.parse(raw)); } catch (e) { throw E.validation('Invalid webhook body', e.issues); }
    if (evt.type !== 'payment.succeeded') return { received: true, ignored: true };

    const tx = db.transaction(() => {
      if (q.seen.get(evt.id)) return { received: true, duplicate: true }; // idempotent: same event id processed once
      const o = q.order.get(evt.data.order_id);
      if (!o) throw E.notFound('Order');
      const amt = evt.data.amount;
      const okAmount = Math.abs(amt - o.total) < 0.005 || Math.abs(amt - Math.round(o.total * 100)) < 0.5; // major or minor units
      if (!okAmount) throw new AppError(422, 'AMOUNT_MISMATCH', 'Payment amount does not match order total', { expected: o.total, got: amt });
      const now = Date.now();
      q.ins.run(evt.id, o.id, amt, now);
      if (o.status === 'CANCELLED') q.payCancelled.run(now, o.id);
      else if (o.payment_status !== 'paid') q.pay.run(now, now, o.id);
      orders.recordEvent(o.id, 'payment_succeeded', { event_id: evt.id, amount: amt });
      return { received: true, duplicate: false, order_id: o.id };
    });
    const res = tx.immediate();
    if (res.order_id) orders.publish(q.order.get(res.order_id), 'payment');
    return res;
  };

  /** Mock provider: builds a correctly signed webhook for an order and delivers it to our own handler. */
  svc.mockCharge = (user, orderId) => {
    const o = orders.get(orderId, user);
    if (!(user.role === 'admin' || o.customer_id === user.sub)) throw E.forbidden('Only the customer can pay for this order');
    const body = JSON.stringify({ id: 'evt_' + crypto.randomUUID(), type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
    const t = Math.floor(Date.now() / 1000);
    const header = `t=${t},v1=${signPayload(cfg.webhookSecret, t, body)}`;
    return svc.handleWebhook(Buffer.from(body), header);
  };
  return svc;
}
module.exports = { createPayments, signPayload, verifySignature };
