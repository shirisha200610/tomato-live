const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, until, readyOrder } = require('./helpers');

test('SSE tracking streams snapshot, assignment, location (with ETA) and status', async () => {
  const t = await boot({ offerTtlMs: 5000 }); const a = await t.actors(1, 1, 1);
  const o = await readyOrder(t, a); const r = a.riders[0]; const c = a.customers[0];
  const ac = new AbortController();
  const res = await fetch(`${t.base}/api/orders/${o.id}/track?token=${c.token}`, { signal: ac.signal });
  assert.equal(res.status, 200); assert.match(res.headers.get('content-type'), /event-stream/);
  const seen = []; let buf = '';
  (async () => {
    const dec = new TextDecoder();
    try { for await (const chunk of res.body) { buf += dec.decode(chunk); let i; while ((i = buf.indexOf('\n\n')) >= 0) { const f = buf.slice(0, i); buf = buf.slice(i + 2); const m = /event: (\w+)\ndata: (.*)/s.exec(f); if (m) seen.push({ type: m[1], data: JSON.parse(m[2]) }); } } } catch {}
  })();
  const offs = await until(async () => { const x = (await t.call('GET', `/api/riders/${r.id}/offers`, { token: r.token })).body.offers; return x.length ? x : null; });
  await t.call('POST', `/api/riders/${r.id}/offers/${offs[0].offer_id}/accept`, { token: r.token });
  await t.call('POST', `/api/riders/${r.id}/location`, { token: r.token, body: { lat: 12.9701, lng: 77.5901 } });
  await t.call('POST', `/api/orders/${o.id}/status`, { token: r.token, body: { status: 'PICKED_UP' } });
  await t.call('POST', `/api/riders/${r.id}/location`, { token: r.token, body: { lat: 12.9711, lng: 77.5911 } });
  await until(() => seen.filter((e) => e.type === 'location').length >= 2);
  ac.abort();
  const types = seen.map((e) => e.type);
  for (const k of ['snapshot', 'rider_assigned', 'location', 'status']) assert.ok(types.includes(k), `missing ${k}: ${types}`);
  const locs = seen.filter((e) => e.type === 'location');
  assert.ok(locs[0].data.rider_location && Number.isFinite(locs[0].data.eta.eta_seconds));
  assert.ok(locs[1].data.eta.eta_seconds !== locs[0].data.eta.eta_seconds || locs[1].data.status === 'PICKED_UP');
  assert.equal(seen.find((e) => e.type === 'status').data.status, 'PICKED_UP');
  // other customers cannot subscribe
  const other = (await t.actors(0, 0, 1)).customers[0];
  assert.equal((await fetch(`${t.base}/api/orders/${o.id}/track?token=${other.token}`)).status, 403);
  assert.equal((await fetch(`${t.base}/api/orders/${o.id}/track`)).status, 401);
  await t.stop();
});

test('AI support is grounded in order data and never invents a status', async () => {
  const t = await boot({ offerTtlMs: 5000 }); const a = await t.actors(1, 1, 1);
  const c = a.customers[0];
  const ask = (body) => t.call('POST', '/api/support/ask', { token: c.token, body });
  let r = await ask({ question: 'where is my order?' });
  assert.equal(r.status, 200); assert.equal(r.body.order_id, null); assert.match(r.body.answer, /couldn't find any order/i);
  const o = (await t.call('POST', '/api/orders', { token: c.token, body: { restaurant_id: a.restaurants[0].id, items: [{ name: 'x', qty: 1, price: 10 }] } })).body;
  r = await ask({ question: 'Where is my order?' });
  assert.equal(r.body.status, 'PLACED'); assert.match(r.body.answer, /PLACED/); assert.match(r.body.answer, /payment/i);
  assert.ok(r.body.tool_calls.some((x) => x.name === 'get_order'));
  r = await ask({ question: 'why is it late?', order_id: o.id });
  assert.equal(r.body.delay_reason, 'PAYMENT_PENDING'); assert.equal(r.body.intent, 'why_late');
  await t.call('POST', '/api/payments/mock/charge', { token: c.token, body: { order_id: o.id } });
  r = await ask({ question: 'where is my order?', order_id: o.id });
  assert.match(r.body.answer, /waiting for the restaurant/i);
  const other = (await t.actors(0, 0, 1)).customers[0];
  assert.equal((await t.call('POST', '/api/support/ask', { token: other.token, body: { question: 'where?', order_id: o.id } })).status, 403);
  assert.equal((await t.call('POST', '/api/support/ask', { token: c.token, body: { question: '' } })).status, 400);
  await t.stop();
});
