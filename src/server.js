const { createApp } = require('./app');

const ctx = createApp();
if (ctx.cfg.jwtSecret === 'dev-only-secret-change-me') console.warn('WARNING: set JWT_SECRET in production');
const server = ctx.app.listen(ctx.cfg.port, '0.0.0.0', () =>
  console.log(`Tomato Live listening on :${ctx.cfg.port} (eval hooks ${ctx.cfg.evalEnabled ? 'ON' : 'off'}, docs at /docs)`));
const stop = () => server.close(() => { ctx.close(); process.exit(0); });
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
