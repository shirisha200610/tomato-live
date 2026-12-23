const { haversine } = require('./geo');

/** ETA in seconds from live rider position + order stage. Never throws; null when not applicable. */
function computeEta(o, locations, cfg, now = Date.now()) {
  if (o.status === 'DELIVERED') return { eta_seconds: 0, eta_at: new Date(o.delivered_at || now).toISOString(), basis: 'delivered' };
  if (o.status === 'CANCELLED') return { eta_seconds: null, eta_at: null, basis: 'cancelled' };
  const sp = cfg.avgSpeedMps;
  const leg2 = haversine(o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng) / sp;
  const rl = o.rider_id ? locations.get(o.rider_id) : null;
  let secs; let basis;
  if (o.status === 'PICKED_UP' && rl) {
    secs = haversine(rl.lat, rl.lng, o.drop_lat, o.drop_lng) / sp; basis = 'rider_to_customer';
  } else if (o.status === 'PICKED_UP') {
    secs = leg2; basis = 'restaurant_to_customer';
  } else if (o.status === 'READY' && o.rider_id && rl) {
    secs = haversine(rl.lat, rl.lng, o.pickup_lat, o.pickup_lng) / sp + 60 + leg2; basis = 'rider_to_restaurant_then_customer';
  } else if (o.status === 'READY') {
    secs = 120 + 300 + leg2; basis = 'awaiting_rider';
  } else if (o.status === 'ACCEPTED') {
    const prep = Math.max(0, 600 - (now - (o.accepted_at || now)) / 1000);
    secs = prep + 120 + 300 + leg2; basis = 'preparing';
  } else {
    secs = 300 + 600 + 120 + 300 + leg2; basis = 'awaiting_restaurant';
  }
  secs = Math.max(0, Math.round(secs));
  return { eta_seconds: secs, eta_at: new Date(now + secs * 1000).toISOString(), basis };
}
module.exports = { computeEta };
