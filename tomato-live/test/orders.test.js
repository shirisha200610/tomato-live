const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, sign } = require('./helpers');

test('auth, validation and error format', async () => {
  const t = await boot(); const a = await t.actors(0, 1, 1);
  let r = await t.call('POST', '/api/orders', { body: {} });
  assert.equal(r.status, 401); assert.equal(r.body.error.code, 'UNAUTHORIZED');
  r = await t.call('POST', '/api/orders', { token: a.customers[0].token, body: { restaurant_id: a.restaurants[0].id, items: [] } });
  assert.equal(r.status, 400); assert.equal(r.body.error.code, 'VALIDATION_ERROR');
  r = await t.call('POST', '/api/orders', { token: a.restaurants[0].token, body: {} });
  assert.equal(r.status, 403); assert.equal(r.body.error.code, 'FORBIDDEN');
  r = await t.call('POST', '/api/orders', { token: a.customers[0].token, raw: '{bad', headers: { 'content-type': 'application/json' } });
  assert.equal(r.status, 400); assert.equal(r.body.error.code, 'INVALID_JSON');
  r = await t.call('GET', '/api/nope'); assert.equal(r.status, 404); assert.ok(r.body.error.code);
  const reg = await t.call('POST', '/api/auth/register', { body: { name: 'A', email: 'a@x.io', password: 'password1', role: 'customer' } });
  assert.equal(reg.status, 201);
  const login = await t.call('POST', '/api/auth/login', { body: { email: 'a@x.io', password: 'password1' } });
  assert.equal(login.status, 200); assert.ok(login.body.token);
  assert.equal((await t.call('POST', '/api/auth/login', { body: { email: 'a@x.io', password: 'wrong-pass' } })).status, 401);
  await t.stop();
});

test('idempotent order creation + state machine + payment gate', async () => {
  const t = await boot(); const a = await t.actors(1, 1, 1);
  const c = a.customers[0]; const rs = a.restaurants[0];
  const body = { restaurant_id: rs.id, items: [{ name: 'Idli', qty: 3, price: 40 }] };
  const h = { 'Idempotency-Key': 'k-1' };
  const [o1, o2, o3] = await Promise.all([1, 2, 3].map(() => t.call('POST', '/api/orders', { token: c.token, body, headers: h })));
  assert.equal(new Set([o1, o2, o3].map((x) => x.body.id)).size, 1, 'same key => one order');
  assert.equal(o1.body.total, 120); assert.equal(o1.body.status, 'PLACED');
  const diff = await t.call('POST', '/api/orders', { token: c.token, headers: h, body: { ...body, items: [{ name: 'Idli', qty: 9, price: 40 }] } });
  assert.equal(diff.status, 422); assert.equal(diff.body.error.code, 'IDEMPOTENCY_KEY_REUSED');
  const id = o1.body.id;
  const st = (tok, s) => t.call('POST', `/api/orders/${id}/status`, { token: tok, body: { status: s } });
  assert.equal((await st(rs.token, 'ACCEPTED')).status, 402, 'cannot accept before payment');
  assert.equal((await st(rs.token, 'READY')).status, 409, 'PLACED -> READY illegal');
  assert.equal((await st(rs.token, 'BOGUS')).status, 400);
  assert.equal((await t.call('POST', '/api/payments/mock/charge', { token: c.token, body: { order_id: id } })).status, 200);
  assert.equal((await st(rs.token, 'ACCEPTED')).status, 200);
  assert.equal((await st(rs.token, 'ACCEPTED')).status, 409, 'repeat is illegal');
  assert.equal((await st(c.token, 'ACCEPTED')).status, 409);
  assert.equal((await st(a.riders[0].token, 'PICKED_UP')).status, 403, 'unassigned rider is not a party');
  assert.equal((await st(rs.token, 'READY')).status, 200);
  assert.equal((await st(c.token, 'CANCELLED')).status, 403, 'customer cannot cancel after READY');
  assert.equal((await st(rs.token, 'CANCELLED')).status, 200);
  assert.equal((await st(rs.token, 'READY')).status, 409, 'terminal');
  const g = await t.call('GET', `/api/orders/${id}`, { token: c.token });
  assert.equal(g.body.status, 'CANCELLED'); assert.equal(g.body.payment_status, 'refund_pending');
  const other = (await t.actors(0, 0, 1)).customers[0];
  assert.equal((await t.call('GET', `/api/orders/${id}`, { token: other.token })).status, 403);
  await t.stop();
});

test('payment webhook: forged, stale/replayed, duplicate, wrong amount', async () => {
  const t = await boot(); const a = await t.actors(0, 1, 1);
  const o = (await t.call('POST', '/api/orders', { token: a.customers[0].token, body: { restaurant_id: a.restaurants[0].id, items: [{ name: 'x', qty: 1, price: 50 }] } })).body;
  const secret = t.ctx.cfg.webhookSecret;
  const evt = (id, amount = 50) => JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: o.id, amount } });
  const post = (body, sig) => t.call('POST', '/api/payments/webhook', { raw: body, headers: { 'content-type': 'application/json', 'X-Signature': sig } });
  const paid = async () => (await t.call('GET', `/api/orders/${o.id}`, { token: a.customers[0].token })).body.payment_status;

  let b = evt('e1');
  assert.equal((await post(b, sign('wrong-secret', b))).status, 400, 'forged');
  assert.equal((await post(b, 'garbage')).status, 400);
  assert.equal((await post(b, sign(secret, b, Math.floor(Date.now() / 1000) - 3600))).status, 400, 'stale timestamp (replay of old capture)');
  assert.equal((await post(b + ' ', sign(secret, b))).status, 400, 'tampered body');
  assert.equal(await paid(), 'pending');
  const bad = evt('e2', 49);
  assert.equal((await post(bad, sign(secret, bad))).status, 422);
  assert.equal(await paid(), 'pending');
  const ok = await post(b, sign(secret, b)); assert.equal(ok.status, 200); assert.equal(ok.body.duplicate, false);
  assert.equal(await paid(), 'paid');
  const dup = await post(b, sign(secret, b)); assert.equal(dup.status, 200); assert.equal(dup.body.duplicate, true);
  assert.equal(t.ctx.db.prepare('SELECT COUNT(*) c FROM payment_events').get().c, 1);
  await t.stop();
});
