// Small in-memory rate limiter for login, password reset, sign-up and other public
// endpoints — enough for a single-instance app (one Render web service). Counts are
// per client IP (req.ip; server.js sets 'trust proxy' so this is the real visitor IP
// behind Render's proxy) and, when given, per submitted email/username too, so one
// account can't be hammered from many IPs either.
const buckets = new Map(); // key -> { count, resetAt }

function hit(key, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || b.resetAt <= now) {
    b = { count: 0, resetAt: now + windowMs };
    buckets.set(key, b);
  }
  b.count += 1;
  return b;
}

// Drop expired buckets so memory stays flat (the app runs under a tight memory cap).
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
}, 5 * 60 * 1000).unref();

// name: label for the bucket; max: requests allowed per window; windowMs: window size;
// bodyKey: optional req.body field (e.g. 'email', 'username') to also limit per account.
function rateLimit({ name, max, windowMs, bodyKey }) {
  return function rateLimitMiddleware(req, res, next) {
    const keys = [`${name}|ip|${req.ip}`];
    const acct = bodyKey && req.body && req.body[bodyKey];
    if (typeof acct === 'string' && acct.trim()) keys.push(`${name}|acct|${acct.trim().toLowerCase()}`);
    let blocked = null;
    for (const k of keys) {
      const b = hit(k, windowMs);
      if (b.count > max) blocked = b;
    }
    if (blocked) {
      res.setHeader('Retry-After', String(Math.ceil((blocked.resetAt - Date.now()) / 1000)));
      return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.' });
    }
    return next();
  };
}

const MIN = 60 * 1000;
const limits = {
  login: rateLimit({ name: 'login', max: 10, windowMs: 15 * MIN, bodyKey: 'username' }),
  // Requesting / checking emailed codes (login + password reset)
  sendCode: rateLimit({ name: 'send-code', max: 5, windowMs: 15 * MIN, bodyKey: 'email' }),
  verifyCode: rateLimit({ name: 'verify-code', max: 10, windowMs: 15 * MIN, bodyKey: 'email' }),
  signup: rateLimit({ name: 'signup', max: 5, windowMs: 60 * MIN }),
  publicPay: rateLimit({ name: 'pay', max: 60, windowMs: 15 * MIN }),
};

module.exports = { rateLimit, limits };
