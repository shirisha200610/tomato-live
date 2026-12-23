const { E } = require('./errors');
const { computeEta } = require('./eta');
const { haversine } = require('./geo');

const ACTIVE = `('PLACED','ACCEPTED','READY','PICKED_UP')`;

function createSupport({ db, cfg, locations, orders }) {
  const q = {
    latest: db.prepare('SELECT * FROM orders WHERE customer_id=? ORDER BY created_at DESC LIMIT 1'),
    offers: db.prepare('SELECT status, COUNT(*) c FROM offers WHERE order_id=? GROUP BY status'),
    active: db.prepare(`SELECT * FROM orders WHERE status IN ${ACTIVE}`),
  };
  const mins = (ms) => Math.round(ms / 60000);

  /** Deterministic delay classification used by the support bot AND the ops report. */
  function classifyDelay(o, now = Date.now()) {
    const age = now - o.created_at;
    const base = { order_id: o.id, status: o.status, age_minutes: mins(age) };
    if (o.status === 'DELIVERED' || o.status === 'CANCELLED') return { ...base, reason: 'NONE', blocking: false, detail: `Order is ${o.status.toLowerCase()}.` };
    const rl = o.rider_id ? locations.get(o.rider_id) : null;
    let reason; let blocking = false; let detail;
    if (o.status === 'PLACED' && o.payment_status !== 'paid') {
      reason = 'PAYMENT_PENDING'; blocking = age > 5 * 60000; detail = 'Payment has not been confirmed yet, so the restaurant cannot accept the order.';
    } else if (o.status === 'PLACED') {
      const w = now - (o.paid_at || o.created_at);
      reason = 'AWAITING_RESTAURANT_ACCEPT'; blocking = w > 5 * 60000; detail = `Paid and waiting for the restaurant to accept (${mins(w)} min).`;
    } else if (o.status === 'ACCEPTED') {
      const w = now - (o.accepted_at || o.created_at);
      reason = 'RESTAURANT_PREPARING'; blocking = w > 25 * 60000; detail = `The restaurant accepted the order ${mins(w)} min ago and is still preparing it.`;
    } else if (o.status === 'READY' && !o.rider_id) {
      const c = Object.fromEntries(q.offers.all(o.id).map((r) => [r.status, r.c]));
      const expired = c.expired || 0;
      const w = now - (o.ready_at || o.created_at);
      if (expired > 0) { reason = 'RIDERS_NOT_ACCEPTING'; detail = `Food is ready; ${expired} rider offer(s) timed out without acceptance. Re-offering to the next rider.`; }
      else if (c.pending) { reason = 'RIDER_OFFER_PENDING'; detail = 'Food is ready and an offer is pending with a nearby rider.'; }
      else { reason = 'NO_RIDER_AVAILABLE'; detail = 'Food is ready but no rider with free capacity is currently in range.'; }
      blocking = w > 3 * 60000;
    } else if (o.status === 'READY') {
      const stale = !locations.isOnline(o.rider_id, now);
      if (stale) { reason = 'RIDER_OFFLINE'; blocking = true; detail = 'The assigned rider has not sent a location update for over 60 seconds.'; }
      else { reason = 'RIDER_HEADING_TO_RESTAURANT'; blocking = now - (o.ready_at || now) > 15 * 60000; detail = 'A rider has been assigned and is heading to the restaurant.'; }
    } else { // PICKED_UP
      const stale = !locations.isOnline(o.rider_id, now);
      if (stale) { reason = 'RIDER_OFFLINE'; blocking = true; detail = 'The rider has not sent a location update for over 60 seconds.'; }
      else { reason = 'RIDER_EN_ROUTE'; blocking = false; detail = 'Your order has been picked up and the rider is on the way.'; }
    }
    const eta = computeEta(o, locations, cfg, now);
    const overSla = age > cfg.slaMs;
    return { ...base, reason, blocking, is_late: blocking || overSla, over_sla: overSla, detail, eta_seconds: eta.eta_seconds, rider_last_seen_s: rl ? Math.round((now - rl.ts) / 1000) : null };
  }

  // ---- Tools (the only way answers get facts) ----
  const tools = {
    get_order: ({ order_id }, user) => {
      const o = orders.get(order_id, user);
      const j = orders.toJson(o);
      return { order_id: j.id, status: j.status, payment_status: j.payment_status, total: j.total, rider_assigned: !!j.rider_id,
        created_at: j.created_at, accepted_at: j.accepted_at, ready_at: j.ready_at, picked_up_at: j.picked_up_at, delivered_at: j.delivered_at, cancelled_at: j.cancelled_at };
    },
    get_tracking: ({ order_id }, user) => {
      const o = orders.get(order_id, user);
      const rl = o.rider_id ? locations.get(o.rider_id) : null;
      const eta = computeEta(o, locations, cfg);
      return {
        order_id, status: o.status, rider_assigned: !!o.rider_id,
        rider_location: rl ? { lat: rl.lat, lng: rl.lng, last_seen_seconds_ago: Math.round((Date.now() - rl.ts) / 1000), online: locations.isOnline(o.rider_id) } : null,
        distance_to_customer_m: rl ? Math.round(haversine(rl.lat, rl.lng, o.drop_lat, o.drop_lng)) : null,
        eta_minutes: eta.eta_seconds == null ? null : Math.ceil(eta.eta_seconds / 60), eta_basis: eta.basis,
      };
    },
    get_order_timeline: ({ order_id }, user) => {
      const o = orders.get(order_id, user);
      return { order_id, events: orders.timeline(o.id).filter((e) => !e.type.startsWith('offer_')).map((e) => ({ type: e.type, at: e.ts })) };
    },
    classify_delay: ({ order_id }, user) => classifyDelay(orders.get(order_id, user)),
    get_latest_order: (_in, user) => {
      const o = user.role === 'customer' ? q.latest.get(user.sub) : null;
      return o ? { order_id: o.id, status: o.status } : { order_id: null, note: 'No orders found for this customer.' };
    },
  };

  const toolDefs = [
    { name: 'get_latest_order', description: "Get the id and status of the signed-in customer's most recent order. Use when the question names no order.", input_schema: { type: 'object', properties: {}, required: [] } },
    { name: 'get_order', description: 'Get status, payment status and key timestamps of an order.', input_schema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } },
    { name: 'get_tracking', description: 'Get live rider position freshness, distance and ETA for an order.', input_schema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } },
    { name: 'get_order_timeline', description: 'Get the chronological list of status events for an order.', input_schema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } },
    { name: 'classify_delay', description: 'Classify why an order is delayed or what it is currently waiting on.', input_schema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } },
  ];

  function runTool(name, input, user, calls) {
    calls.push({ name, input });
    if (!tools[name]) return { error: 'unknown tool' };
    try { return tools[name](input || {}, user); } catch (e) { return { error: e.message }; }
  }

  // ---- Rule-based answerer (also the fallback when no LLM key / LLM fails). Uses the same tools. ----
  function ruleAnswer(question, orderId, user, calls) {
    if (!orderId) {
      const l = runTool('get_latest_order', {}, user, calls);
      orderId = l.order_id;
      if (!orderId) return { answer: "I couldn't find any order on your account, so I can't tell you where it is. Place an order or give me an order id.", intent: 'unknown' };
    }
    const order = runTool('get_order', { order_id: orderId }, user, calls);
    if (order.error) return { answer: `I couldn't look up that order (${order.error}).`, intent: 'unknown', order_id: orderId };
    const late = /late|delay|slow|why|taking|long|stuck|still/i.test(question);
    const short = orderId.slice(0, 8);
    if (late) {
      const c = runTool('classify_delay', { order_id: orderId }, user, calls);
      const t = runTool('get_tracking', { order_id: orderId }, user, calls);
      const eta = t.eta_minutes != null && !['DELIVERED', 'CANCELLED'].includes(order.status) ? ` Current estimate: about ${t.eta_minutes} min.` : '';
      const lateTxt = c.is_late ? `Yes, order ${short} is running late.` : `Order ${short} is not delayed right now.`;
      return { answer: `${lateTxt} Status is ${order.status}. ${c.detail}${eta}`, intent: 'why_late', order_id: orderId, delay: c };
    }
    const t = runTool('get_tracking', { order_id: orderId }, user, calls);
    const eta = t.eta_minutes != null ? ` Estimated arrival in about ${t.eta_minutes} min.` : '';
    let msg;
    switch (order.status) {
      case 'PLACED': msg = order.payment_status === 'paid' ? 'is paid and waiting for the restaurant to accept it' : 'is placed and waiting for payment confirmation'; break;
      case 'ACCEPTED': msg = 'has been accepted and the restaurant is preparing it'; break;
      case 'READY': msg = order.rider_assigned ? 'is ready and a rider is heading to the restaurant to collect it' : 'is ready and we are finding a rider'; break;
      case 'PICKED_UP': msg = t.rider_location ? `is on its way; the rider is about ${t.distance_to_customer_m} m from you (last update ${t.rider_location.last_seen_seconds_ago}s ago)` : 'is on its way'; break;
      case 'DELIVERED': msg = `was delivered at ${order.delivered_at}`; break;
      default: msg = 'was cancelled';
    }
    return { answer: `Order ${short} ${msg}. Status: ${order.status}.${eta}`, intent: 'where_is_my_order', order_id: orderId };
  }

  // ---- LLM answerer with tool use ----
  async function llmAnswer(question, orderId, user, calls) {
    const system = 'You are Tomato support. Answer ONLY using results from the provided tools. Never guess or invent an order status, ETA, rider detail or reason. ' +
      'If tool results do not contain the answer, say you do not have that information. State the exact status value from the tool. Keep answers to 2-4 sentences. ' +
      (orderId ? `The customer is asking about order ${orderId}.` : 'No order id was given; call get_latest_order first.');
    const messages = [{ role: 'user', content: question }];
    for (let i = 0; i < 6; i++) {
      const r = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': cfg.anthropicKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: cfg.anthropicModel, max_tokens: 500, system, tools: toolDefs, messages }),
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) throw new Error('llm http ' + r.status);
      const j = await r.json();
      messages.push({ role: 'assistant', content: j.content });
      const uses = j.content.filter((b) => b.type === 'tool_use');
      if (j.stop_reason !== 'tool_use' || !uses.length) {
        const text = j.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
        if (!text) throw new Error('empty llm answer');
        return text;
      }
      messages.push({ role: 'user', content: uses.map((u) => ({ type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(runTool(u.name, u.input, user, calls)) })) });
    }
    throw new Error('llm tool loop exceeded');
  }

  const svc = { classifyDelay };

  svc.ask = async (user, { question, order_id }) => {
    if (typeof question !== 'string' || question.trim().length < 2 || question.length > 1000) throw E.validation('question (2-1000 chars) is required');
    const calls = [];
    if (order_id) { orders.get(order_id, user); } // 404/403 before anything else
    const rule = ruleAnswer(question, order_id, user, []); // deterministic facts for the structured fields
    let answer = rule.answer; let source = 'rules';
    if (cfg.anthropicKey) {
      try { answer = await llmAnswer(question, order_id, user, calls); source = 'llm'; }
      catch (e) { calls.length = 0; ruleAnswer(question, order_id, user, calls); }
    } else { ruleAnswer(question, order_id, user, calls); }
    const resolved = rule.order_id || order_id || null;
    return {
      answer, source, intent: rule.intent, order_id: resolved,
      status: resolved ? (orders.row(resolved) || {}).status || null : null,
      delay_reason: rule.delay ? rule.delay.reason : (resolved && orders.row(resolved) ? classifyDelay(orders.row(resolved)).reason : null),
      tool_calls: calls,
    };
  };

  svc.delayReport = () => {
    const now = Date.now();
    const items = q.active.all().map((o) => classifyDelay(o, now));
    const summary = {};
    for (const i of items) if (i.blocking || i.is_late) summary[i.reason] = (summary[i.reason] || 0) + 1;
    return { generated_at: new Date(now).toISOString(), active_orders: items.length, late_orders: items.filter((i) => i.is_late).length, by_reason: summary, orders: items.filter((i) => i.is_late) };
  };
  return svc;
}
module.exports = { createSupport };
