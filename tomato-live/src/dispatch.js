const crypto = require('crypto');
const { E, AppError } = require('./errors');

/**
 * Dispatch worker. Driven by the durable `jobs` queue; HTTP handlers only enqueue.
 *
 * Double-assignment protection (defence in depth):
 *  1. Every state-changing step runs in a SQLite `BEGIN IMMEDIATE` transaction (serialised writers).
 *  2. Unique partial index: at most ONE pending and ONE accepted offer per order.
 *  3. `UPDATE orders SET rider_id=? WHERE id=? AND rider_id IS NULL AND status='READY'` is a compare-and-set.
 *  4. Capacity = assigned orders + live pending offers (reservation) must stay < capacity when offering,
 *     and assigned < capacity is re-checked at accept time.
 */
function createDispatcher({ db, cfg, bus, locations, jobs, orders }) {
  const q = {
    order: db.prepare('SELECT * FROM orders WHERE id=?'),
    pendingOffer: db.prepare(`SELECT id FROM offers WHERE order_id=? AND status='pending' AND expires_at>?`),
    loads: db.prepare(`
      SELECT rider_id, COUNT(*) c FROM (
        SELECT rider_id FROM orders WHERE rider_id IS NOT NULL AND status IN ('READY','PICKED_UP')
        UNION ALL
        SELECT rider_id FROM offers WHERE status='pending' AND expires_at > ?
      ) GROUP BY rider_id`),
    offerCounts: db.prepare('SELECT rider_id, COUNT(*) c FROM offers WHERE order_id=? GROUP BY rider_id'),
    capacity: db.prepare(`SELECT capacity FROM users WHERE id=? AND role='rider'`),
    insOffer: db.prepare(`INSERT INTO offers(id,order_id,rider_id,status,created_at,expires_at) VALUES (?,?,?, 'pending',?,?)`),
    getOffer: db.prepare('SELECT * FROM offers WHERE id=?'),
    setOffer: db.prepare('UPDATE offers SET status=?, resolved_at=? WHERE id=?'),
    expireIfPending: db.prepare(`UPDATE offers SET status='expired', resolved_at=? WHERE id=? AND status='pending'`),
    cancelOthers: db.prepare(`UPDATE offers SET status='cancelled', resolved_at=? WHERE order_id=? AND status='pending' AND id<>?`),
    assign: db.prepare(`UPDATE orders SET rider_id=?, updated_at=? WHERE id=? AND rider_id IS NULL AND status='READY'`),
    assignedCount: db.prepare(`SELECT COUNT(*) c FROM orders WHERE rider_id=? AND status IN ('READY','PICKED_UP')`),
    riderOffers: db.prepare(`
      SELECT o.id offer_id, o.order_id, o.expires_at, ord.pickup_lat, ord.pickup_lng, ord.drop_lat, ord.drop_lng, ord.total, ord.restaurant_id
      FROM offers o JOIN orders ord ON ord.id=o.order_id
      WHERE o.rider_id=? AND o.status='pending' AND o.expires_at>? ORDER BY o.created_at`),
  };

  const d = { stats: { offers: 0, expired: 0, accepted: 0, late_accepts: 0 } };

  function dispatchOrder(orderId) {
    const now = Date.now();
    const o = q.order.get(orderId);
    if (!o || o.status !== 'READY' || o.rider_id) return; // nothing to do (assigned/cancelled/etc.)
    if (q.pendingOffer.get(orderId, now)) return; // live offer: its timeout job drives the next step

    const near = locations.within(o.pickup_lat, o.pickup_lng, cfg.dispatchRadiusM, now);
    let chosen = null;
    if (near.length) {
      const loads = new Map(q.loads.all(now).map((r) => [r.rider_id, r.c]));
      const tried = new Map(q.offerCounts.all(orderId).map((r) => [r.rider_id, r.c]));
      const cands = [];
      for (const r of near) {
        const row = q.capacity.get(r.id);
        if (!row || !row.capacity) continue;
        if ((loads.get(r.id) || 0) >= row.capacity) continue; // at capacity incl. reserved offers
        cands.push({ ...r, tried: tried.get(r.id) || 0 });
      }
      // Riders not yet offered this order come first; within a tier, nearest wins.
      cands.sort((a, b) => a.tried - b.tried || a.dist - b.dist);
      chosen = cands[0];
    }
    if (!chosen) { jobs.enqueueDispatch(orderId, now + cfg.dispatchRetryMs); return; }

    const offerId = crypto.randomUUID();
    const expires = now + cfg.offerTtlMs;
    q.insOffer.run(offerId, orderId, chosen.id, now, expires);
    jobs.enqueueOfferTimeout(offerId, orderId, expires);
    orders.recordEvent(orderId, 'offer_created', { offer_id: offerId, rider_id: chosen.id, distance_m: Math.round(chosen.dist) });
    d.stats.offers++;
  }

  function expireOffer(offerId) {
    const now = Date.now();
    const r = q.expireIfPending.run(now, offerId);
    if (r.changes) {
      const off = q.getOffer.get(offerId);
      orders.recordEvent(off.order_id, 'offer_expired', { offer_id: offerId, rider_id: off.rider_id });
      d.stats.expired++;
      jobs.enqueueDispatch(off.order_id, now); // move to the next rider immediately
    }
  }

  const runDispatch = db.transaction(dispatchOrder).immediate;
  const runExpire = db.transaction(expireOffer).immediate;

  let running = false;
  let lastGc = 0;
  d.tick = () => {
    if (running) return;
    running = true;
    try {
      const now = Date.now();
      for (const j of jobs.due(now)) {
        jobs.done(j.id);
        try {
          if (j.type === 'dispatch') runDispatch(j.order_id);
          else if (j.type === 'offer_timeout') runExpire(j.offer_id);
        } catch (e) { console.error('job failed', j.type, e.message); }
      }
      if (now - lastGc > 60000) { lastGc = now; jobs.gc(now); }
    } finally { running = false; }
  };

  let wakeScheduled = false;
  d.wake = () => {
    if (wakeScheduled) return;
    wakeScheduled = true;
    setImmediate(() => { wakeScheduled = false; d.tick(); });
  };
  d.start = () => { d.timer = setInterval(d.tick, cfg.workerIntervalMs); jobs.onEnqueue = d.wake; };
  d.stop = () => clearInterval(d.timer);

  d.offersFor = (riderId, user) => {
    if (!(user.role === 'admin' || (user.role === 'rider' && user.sub === riderId))) throw E.forbidden('Riders can only read their own offers');
    return q.riderOffers.all(riderId, Date.now()).map((r) => ({
      offer_id: r.offer_id,
      order_id: r.order_id,
      expires_at: new Date(r.expires_at).toISOString(),
      expires_in_ms: Math.max(0, r.expires_at - Date.now()),
      restaurant_id: r.restaurant_id,
      pickup: { lat: r.pickup_lat, lng: r.pickup_lng },
      dropoff: { lat: r.drop_lat, lng: r.drop_lng },
      total: r.total,
    }));
  };

  /** Rider accepts an offer. Atomic. Late accepts (after 30s) are rejected and the order moves on. */
  d.accept = (riderId, offerId, user) => {
    if (!(user.role === 'admin' || (user.role === 'rider' && user.sub === riderId))) throw E.forbidden('Riders can only accept their own offers');
    const tx = db.transaction(() => {
      const now = Date.now();
      const off = q.getOffer.get(offerId);
      if (!off || off.rider_id !== riderId) return { err: E.notFound('Offer') };
      if (off.status === 'accepted') return { ok: true, off, replay: true };
      if (off.status !== 'pending') {
        return { err: new AppError(409, off.status === 'expired' ? 'OFFER_EXPIRED' : 'OFFER_UNAVAILABLE', `Offer is ${off.status}`) };
      }
      if (off.expires_at <= now) { // accepted after the timeout, before the timeout job ran
        q.setOffer.run('expired', now, offerId);
        orders.recordEvent(off.order_id, 'offer_expired', { offer_id: offerId, rider_id: riderId, late_accept: true });
        jobs.enqueueDispatch(off.order_id, now);
        d.stats.late_accepts++; d.stats.expired++;
        return { err: new AppError(409, 'OFFER_EXPIRED', 'Offer expired before it was accepted') };
      }
      const ord = q.order.get(off.order_id);
      if (!ord || ord.status !== 'READY' || ord.rider_id) {
        q.setOffer.run('cancelled', now, offerId);
        return { err: new AppError(409, 'ORDER_UNAVAILABLE', 'Order is no longer available for assignment') };
      }
      const cap = (q.capacity.get(riderId) || {}).capacity || 0;
      if (q.assignedCount.get(riderId).c >= cap) {
        q.setOffer.run('cancelled', now, offerId);
        jobs.enqueueDispatch(off.order_id, now);
        return { err: new AppError(409, 'CAPACITY_EXCEEDED', 'Rider is at capacity') };
      }
      if (q.assign.run(riderId, now, off.order_id).changes !== 1) {
        q.setOffer.run('cancelled', now, offerId);
        return { err: new AppError(409, 'ORDER_UNAVAILABLE', 'Order was assigned to someone else') };
      }
      q.setOffer.run('accepted', now, offerId);
      q.cancelOthers.run(now, off.order_id, offerId);
      orders.recordEvent(off.order_id, 'rider_assigned', { rider_id: riderId, offer_id: offerId });
      d.stats.accepted++;
      return { ok: true, off };
    });
    const res = tx.immediate();
    if (res.err) { d.wake(); throw res.err; }
    const row = q.order.get(res.off.order_id);
    orders.publish(row, 'rider_assigned');
    return { order: orders.toJson(row), offer_id: offerId, status: 'accepted', replay: !!res.replay };
  };

  return d;
}
module.exports = { createDispatcher };
