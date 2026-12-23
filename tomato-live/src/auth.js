const crypto = require('crypto');
const { E } = require('./errors');

const b64u = (x) => Buffer.from(x).toString('base64url');

function signJwt(payload, secret, ttlSec = 7 * 86400) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64u(JSON.stringify({ ...payload, iat: now, exp: now + ttlSec }));
  const sig = crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

function verifyJwt(token, secret) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const expected = crypto.createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest();
  let given;
  try { given = Buffer.from(parts[2], 'base64url'); } catch { return null; }
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    if (!p.exp || p.exp < Math.floor(Date.now() / 1000)) return null;
    return p;
  } catch { return null; }
}

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
}
function checkPassword(pw, stored) {
  if (!stored) return false;
  const [salt, hash] = stored.split(':');
  const h = crypto.scryptSync(pw, salt, 64);
  const s = Buffer.from(hash, 'hex');
  return s.length === h.length && crypto.timingSafeEqual(s, h);
}

function authenticate(cfg, { allowQueryToken = false } = {}) {
  return (req, _res, next) => {
    let token = null;
    const h = req.headers.authorization || '';
    if (h.toLowerCase().startsWith('bearer ')) token = h.slice(7).trim();
    else if (allowQueryToken && req.query.token) token = String(req.query.token);
    if (!token) return next(E.unauthorized());
    const p = verifyJwt(token, cfg.jwtSecret);
    if (!p) return next(E.unauthorized('Invalid or expired token'));
    req.user = { sub: p.sub, role: p.role };
    next();
  };
}
const requireRole = (...roles) => (req, _res, next) =>
  roles.includes(req.user.role) ? next() : next(E.forbidden(`Requires role: ${roles.join(' or ')}`));

module.exports = { signJwt, verifyJwt, hashPassword, checkPassword, authenticate, requireRole };
