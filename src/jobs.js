/** Durable job queue (SQLite table). Producers insert rows; the dispatch worker drains them. */
function createJobs(db) {
  const api = { onEnqueue: null };
  const sel = db.prepare(`SELECT id, run_at FROM jobs WHERE type='dispatch' AND order_id=? AND status='queued'`);
  const upd = db.prepare(`UPDATE jobs SET run_at=? WHERE id=?`);
  const ins = db.prepare(`INSERT INTO jobs(type, order_id, offer_id, run_at) VALUES (?,?,?,?)`);
  const dueQ = db.prepare(`SELECT * FROM jobs WHERE status='queued' AND run_at<=? ORDER BY run_at, id LIMIT ?`);
  const doneQ = db.prepare(`UPDATE jobs SET status='done' WHERE id=?`);
  const gcQ = db.prepare(`DELETE FROM jobs WHERE status='done' AND run_at < ?`);

  api.enqueueDispatch = (orderId, runAt = Date.now()) => {
    const ex = sel.get(orderId); // coalesce: at most one queued dispatch job per order
    if (ex) { if (runAt < ex.run_at) upd.run(runAt, ex.id); }
    else ins.run('dispatch', orderId, null, runAt);
    if (runAt <= Date.now() + 5 && api.onEnqueue) api.onEnqueue();
  };
  api.enqueueOfferTimeout = (offerId, orderId, runAt) => ins.run('offer_timeout', orderId, offerId, runAt);
  api.due = (now, limit = 200) => dueQ.all(now, limit);
  api.done = (id) => doneQ.run(id);
  api.gc = (now) => gcQ.run(now - 10 * 60 * 1000);
  return api;
}
module.exports = { createJobs };
