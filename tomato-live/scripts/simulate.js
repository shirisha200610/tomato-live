#!/usr/bin/env node
/**
 * Load simulator: N orders over DURATION_S seconds, R riders pinging every 5s and racing for offers.
 * Usage: BASE_URL=http://localhost:3000 ORDERS=200 RIDERS=100 DURATION_S=120 node scripts/simulate.js
 * Needs the server started with EVAL_ENABLED=true (and WEBHOOK_SECRET matching, default whsec_aiopen_r2_test).
 */
const crypto = require('crypto');
const BASE = process.env.BASE_URL || 'http://localhost:3000';
const ORDERS = +(process.env.ORDERS || 200);
const RIDERS = +(process.env.RIDERS || 100);
const DURATION = +(process.env.DURATION_S || 120);
const SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const CAP = +(process.env.RIDER_CAPACITY || 2);
const HANDLE_MS = +(process.env.HANDLE_MS || 4000); // simulated pickup+delivery time per order
const near = { lat: 12.9716, lng: 77.5946 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(method, path, token, body, headers = {}) {
  const r = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  let j = null; try { j = await r.json(); } catch {}
  return { status: r.status, body: j };
}
function signedWebhook(orderId, amount) {
  const body = JSON.stringify({ id: 'evt_' + crypto.randomUUID(), type: 'payment.succeeded', data: { order_id: orderId, amount } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', SECRET).update(`${t}.${body}`).digest('hex');
  return fetch(BASE + '/api/payments/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'X-Signature': `t=${t},v1=${v1}` }, body });
}

(async () => {
  const actors = (await api('POST', '/api/eval/actors', null, { riders: RIDERS, restaurants: 5, customers: 20, near, rider_capacity: CAP })).body;
  if (!actors || !actors.riders) throw new Error('eval hook unavailable (start server with EVAL_ENABLED=true)');
  console.log(`actors ready: ${actors.riders.length} riders, ${actors.restaurants.length} restaurants, ${actors.customers.length} customers`);

  const assignedBy = new Map(); // order -> rider (detects double assignment)
  const violations = []; const load = new Map(); let maxLoad = 0; let delivered = 0; let lateAcceptsRejected = 0;
  let running = true;

  async function riderAgent(r, idx) {
    let lat = near.lat + (Math.random() - 0.5) * 0.02; let lng = near.lng + (Math.random() - 0.5) * 0.02;
    let lastPing = 0;
    while (running) {
      if (Date.now() - lastPing >= 5000) { // location ping every 5s with drift
        lat += (Math.random() - 0.5) * 0.001; lng += (Math.random() - 0.5) * 0.001; lastPing = Date.now();
        api('POST', `/api/riders/${r.id}/location`, r.token, { lat, lng });
      }
      const offs = (await api('GET', `/api/riders/${r.id}/offers`, r.token)).body?.offers || [];
      for (const o of offs) {
        const res = await api('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token);
        if (res.status === 200 && !res.body.replay) {
          const prev = assignedBy.get(o.order_id);
          if (prev && prev !== r.id) violations.push(`order ${o.order_id} assigned to ${prev} AND ${r.id}`);
          assignedBy.set(o.order_id, r.id);
          const n = (load.get(r.id) || 0) + 1; load.set(r.id, n); maxLoad = Math.max(maxLoad, n);
          if (n > CAP) violations.push(`rider ${r.id} load ${n} > ${CAP}`);
          (async () => { // carry out the delivery
            await sleep(HANDLE_MS / 2);
            await api('POST', `/api/orders/${o.order_id}/status`, r.token, { status: 'PICKED_UP' });
            await sleep(HANDLE_MS / 2);
            await api('POST', `/api/orders/${o.order_id}/status`, r.token, { status: 'DELIVERED' });
            load.set(r.id, load.get(r.id) - 1); delivered++;
          })();
        } else if (res.status === 409 && res.body?.error?.code === 'OFFER_EXPIRED') lateAcceptsRejected++;
      }
      await sleep(400 + Math.random() * 200);
    }
  }
  const agents = actors.riders.map((r, i) => riderAgent(r, i));

  const t0 = Date.now(); let created = 0; let failed = 0;
  const orderIds = [];
  async function placeOrder(i) {
    const c = actors.customers[i % actors.customers.length]; const rs = actors.restaurants[i % actors.restaurants.length];
    const o = await api('POST', '/api/orders', c.token, { restaurant_id: rs.id, items: [{ name: 'Biryani', qty: 1 + (i % 3), price: 150 }] }, { 'Idempotency-Key': crypto.randomUUID() });
    if (o.status !== 201) { failed++; return; }
    created++; orderIds.push(o.body.id);
    await signedWebhook(o.body.id, o.body.total);
    await api('POST', `/api/orders/${o.body.id}/status`, rs.token, { status: 'ACCEPTED' });
    await sleep(1000 + Math.random() * 2000); // prep time
    await api('POST', `/api/orders/${o.body.id}/status`, rs.token, { status: 'READY' });
  }
  const gap = (DURATION * 1000) / ORDERS;
  const placing = [];
  for (let i = 0; i < ORDERS; i++) { placing.push(placeOrder(i)); await sleep(gap); }
  await Promise.all(placing);
  console.log(`placed ${created}/${ORDERS} orders in ${((Date.now() - t0) / 1000).toFixed(1)}s (${failed} failed)`);

  const deadline = Date.now() + 90000;
  while (delivered < created && Date.now() < deadline) await sleep(500);
  running = false; await Promise.all(agents);

  console.log(JSON.stringify({ created, delivered, undelivered: created - delivered, distinct_orders_assigned: assignedBy.size, max_rider_load: maxLoad, capacity: CAP, late_accepts_rejected: lateAcceptsRejected, violations: violations.length }, null, 2));
  if (violations.length) { console.error(violations.slice(0, 10).join('\n')); process.exit(1); }
  console.log('OK: zero double assignment, zero capacity violations');
})().catch((e) => { console.error(e); process.exit(1); });
