const crypto = require('crypto');
const { createApp } = require('../src/app');

async function boot(over = {}) {
  const ctx = createApp({ dbPath: ':memory:', evalEnabled: true, workerIntervalMs: 20, dispatchRetryMs: 100, rateLimitPerMin: 0, ...over });
  const server = await new Promise((r) => { const s = ctx.app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { token, body, headers = {}, raw } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(raw ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: raw ?? (body ? JSON.stringify(body) : undefined),
    });
    let json = null; try { json = await res.json(); } catch {}
    return { status: res.status, body: json, headers: res.headers };
  };
  const actors = async (riders = 0, restaurants = 1, customers = 1, cap = 2) =>
    (await call('POST', '/api/eval/actors', { body: { riders, restaurants, customers, near: { lat: 12.97, lng: 77.59 }, rider_capacity: cap } })).body;
  const stop = () => new Promise((r) => { server.close(); ctx.close(); r(); });
  return { ctx, base, call, actors, stop };
}

const sign = (secret, body, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000, step = 25) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timeout waiting for condition'); await sleep(step); }
}

/** place + pay + restaurant accept + ready. Returns order json. */
async function readyOrder(t, a, i = 0, idem = crypto.randomUUID()) {
  const c = a.customers[i % a.customers.length]; const r = a.restaurants[0];
  const o = await t.call('POST', '/api/orders', { token: c.token, headers: { 'Idempotency-Key': idem }, body: { restaurant_id: r.id, items: [{ name: 'Dosa', qty: 2, price: 120 }] } });
  if (o.status !== 201) throw new Error('create failed ' + JSON.stringify(o.body));
  const pay = await t.call('POST', '/api/payments/mock/charge', { token: c.token, body: { order_id: o.body.id } });
  if (pay.status !== 200) throw new Error('pay failed ' + JSON.stringify(pay.body));
  for (const s of ['ACCEPTED', 'READY']) {
    const x = await t.call('POST', `/api/orders/${o.body.id}/status`, { token: r.token, body: { status: s } });
    if (x.status !== 200) throw new Error(`${s} failed ` + JSON.stringify(x.body));
  }
  return o.body;
}
module.exports = { boot, sign, sleep, until, readyOrder };
