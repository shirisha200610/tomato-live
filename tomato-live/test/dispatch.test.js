const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, sleep, until, readyOrder } = require('./helpers');

const offersOf = async (t, r) => (await t.call('GET', `/api/riders/${r.id}/offers`, { token: r.token })).body.offers;

test('nearest rider is offered first; accept assigns; order moves to rider', async () => {
  const t = await boot({ offerTtlMs: 5000 }); const a = await t.actors(3, 1, 1);
  const rest = t.ctx.db.prepare('SELECT lat,lng FROM users WHERE id=?').get(a.restaurants[0].id);
  // place riders at known distances
  a.riders.forEach((r, i) => t.ctx.locations.update(r.id, rest.lat + 0.005 * (i + 1), rest.lng));
  const o = await readyOrder(t, a);
  const near = a.riders[0];
  const offs = await until(async () => { const x = await offersOf(t, near); return x.length ? x : null; });
  assert.equal(offs[0].order_id, o.id);
  assert.equal((await offersOf(t, a.riders[1])).length, 0, 'only one live offer per order');
  const acc = await t.call('POST', `/api/riders/${near.id}/offers/${offs[0].offer_id}/accept`, { token: near.token });
  assert.equal(acc.status, 200); assert.equal(acc.body.order.rider_id, near.id);
  assert.equal((await t.call('POST', `/api/orders/${o.id}/status`, { token: near.token, body: { status: 'PICKED_UP' } })).status, 200);
  assert.equal((await t.call('POST', `/api/orders/${o.id}/status`, { token: near.token, body: { status: 'DELIVERED' } })).status, 200);
  await t.stop();
});

test('offer times out and moves to next rider; late accept is rejected', async () => {
  const t = await boot({ offerTtlMs: 400 }); const a = await t.actors(2, 1, 1);
  const rest = t.ctx.db.prepare('SELECT lat,lng FROM users WHERE id=?').get(a.restaurants[0].id);
  t.ctx.locations.update(a.riders[0].id, rest.lat + 0.001, rest.lng);
  t.ctx.locations.update(a.riders[1].id, rest.lat + 0.01, rest.lng);
  const o = await readyOrder(t, a);
  const first = await until(async () => { const x = await offersOf(t, a.riders[0]); return x[0]; });
  await sleep(550); // let it expire (do not accept)
  const second = await until(async () => { const x = await offersOf(t, a.riders[1]); return x[0]; });
  assert.equal(second.order_id, o.id, 'moved to the next rider');
  const late = await t.call('POST', `/api/riders/${a.riders[0].id}/offers/${first.offer_id}/accept`, { token: a.riders[0].token });
  assert.equal(late.status, 409); assert.equal(late.body.error.code, 'OFFER_EXPIRED');
  const ok = await t.call('POST', `/api/riders/${a.riders[1].id}/offers/${second.offer_id}/accept`, { token: a.riders[1].token });
  assert.equal(ok.status, 200); assert.equal(ok.body.order.rider_id, a.riders[1].id);
  await t.stop();
});

test('RACE: many parallel accepts for one order -> exactly one winner', async () => {
  const t = await boot({ offerTtlMs: 5000 }); const a = await t.actors(1, 1, 1);
  await readyOrder(t, a);
  const offs = await until(async () => { const x = await offersOf(t, a.riders[0]); return x.length ? x : null; });
  const rs = await Promise.all(Array.from({ length: 25 }, () => t.call('POST', `/api/riders/${a.riders[0].id}/offers/${offs[0].offer_id}/accept`, { token: a.riders[0].token })));
  assert.ok(rs.every((r) => r.status === 200), 'accept is idempotent for the same rider');
  const n = t.ctx.db.prepare(`SELECT COUNT(*) c FROM offers WHERE status='accepted'`).get().c;
  assert.equal(n, 1);
  await t.stop();
});

test('RACE: 30 orders, 5 riders (cap 2), parallel accepts -> never over capacity, never double assigned', async () => {
  const t = await boot({ offerTtlMs: 5000 }); const a = await t.actors(5, 1, 6, 2);
  const orders = [];
  for (let i = 0; i < 30; i++) orders.push(await readyOrder(t, a, i));
  const stop = Date.now() + 6000;
  const accepted = new Map();
  const loop = async (r) => {
    while (Date.now() < stop) {
      const offs = await offersOf(t, r);
      await Promise.all(offs.map(async (o) => {
        const res = await t.call('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, { token: r.token });
        if (res.status === 200) accepted.set(o.order_id, r.id);
      }));
      // invariant check on every poll
      const loads = t.ctx.db.prepare(`SELECT rider_id, COUNT(*) c FROM orders WHERE rider_id IS NOT NULL AND status IN ('READY','PICKED_UP') GROUP BY rider_id`).all();
      for (const l of loads) assert.ok(l.c <= 2, `rider ${l.rider_id} has ${l.c} > capacity`);
      await sleep(15);
    }
  };
  await Promise.all(a.riders.map(loop));
  assert.equal(accepted.size, 10, 'capacity 2 x 5 riders = exactly 10 assignable');
  const dupes = t.ctx.db.prepare(`SELECT order_id, COUNT(*) c FROM offers WHERE status='accepted' GROUP BY order_id HAVING c>1`).all();
  assert.equal(dupes.length, 0);
  // finishing deliveries frees capacity so remaining orders get assigned
  for (const [oid, rid] of accepted) {
    const r = a.riders.find((x) => x.id === rid);
    await t.call('POST', `/api/orders/${oid}/status`, { token: r.token, body: { status: 'PICKED_UP' } });
    await t.call('POST', `/api/orders/${oid}/status`, { token: r.token, body: { status: 'DELIVERED' } });
  }
  await until(() => t.ctx.db.prepare(`SELECT COUNT(*) c FROM offers WHERE status='pending'`).get().c > 0, 5000);
  await t.stop();
});

test('riders silent for 60s go offline and receive no offers', async () => {
  const t = await boot({ riderOfflineMs: 300, offerTtlMs: 5000 }); const a = await t.actors(1, 1, 1);
  await sleep(450); // rider's initial ping is now stale
  assert.equal(t.ctx.locations.isOnline(a.riders[0].id), false);
  await readyOrder(t, a);
  await sleep(400);
  assert.equal((await offersOf(t, a.riders[0])).length, 0);
  const rest = t.ctx.db.prepare('SELECT lat,lng FROM users WHERE id=?').get(a.restaurants[0].id);
  assert.equal((await t.call('POST', `/api/riders/${a.riders[0].id}/location`, { token: a.riders[0].token, body: { lat: rest.lat, lng: rest.lng } })).status, 202);
  const o = await until(async () => { const x = await offersOf(t, a.riders[0]); return x[0]; });
  assert.ok(o.offer_id, 'back online => gets the waiting order');
  await t.stop();
});
