const env = process.env;

function loadConfig(o = {}) {
  return {
    port: +(env.PORT || 3000),
    jwtSecret: env.JWT_SECRET || 'dev-only-secret-change-me',
    dbPath: env.DB_PATH || './data/tomato.db',
    evalEnabled: env.EVAL_ENABLED === 'true',
    webhookSecret: env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
    webhookToleranceSec: +(env.WEBHOOK_TOLERANCE_SEC || 300),
    offerTtlMs: +(env.OFFER_TTL_MS || 30000),
    dispatchRadiusM: +(env.DISPATCH_RADIUS_M || 5000),
    riderOfflineMs: +(env.RIDER_OFFLINE_MS || 60000),
    dispatchRetryMs: +(env.DISPATCH_RETRY_MS || 2000),
    workerIntervalMs: +(env.WORKER_INTERVAL_MS || 200),
    avgSpeedMps: +(env.AVG_SPEED_MPS || 6.9), // ~25 km/h city riding
    slaMs: +(env.SLA_MS || 40 * 60 * 1000),
    rateLimitPerMin: +(env.RATE_LIMIT_PER_MIN || 1500),
    adminEmail: env.ADMIN_EMAIL || 'admin@tomato.test',
    adminPassword: env.ADMIN_PASSWORD || '',
    anthropicKey: env.ANTHROPIC_API_KEY || '',
    anthropicModel: env.ANTHROPIC_MODEL || 'claude-sonnet-5-5',
    ...o,
  };
}
module.exports = { loadConfig };
