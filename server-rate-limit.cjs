'use strict';

function createRateLimiter(options = {}) {
  const windowMs = Math.max(1000, Number(options.windowMs) || 60_000);
  const max = Math.max(1, Math.floor(Number(options.max) || 60));
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const keyGenerator = typeof options.keyGenerator === 'function'
    ? options.keyGenerator
    : (req) => {
        const ip = req.ip || req.socket?.remoteAddress || 'unknown';
        const path = String(req.originalUrl || req.path || '/').split('?')[0];
        return `${ip}:${req.method || 'GET'}:${path}`;
      };
  const buckets = new Map();
  let lastSweep = 0;

  return function rateLimit(req, res, next) {
    const stamp = now();
    const key = String(keyGenerator(req));
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= stamp) bucket = { count: 0, resetAt: stamp + windowMs };
    bucket.count += 1;
    buckets.set(key, bucket);

    if (stamp - lastSweep >= windowMs) {
      for (const [candidate, entry] of buckets) {
        if (entry.resetAt <= stamp) buckets.delete(candidate);
      }
      lastSweep = stamp;
    }

    const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - stamp) / 1000));
    res.setHeader?.('RateLimit-Limit', String(max));
    res.setHeader?.('RateLimit-Remaining', String(Math.max(0, max - bucket.count)));
    res.setHeader?.('RateLimit-Reset', String(retryAfter));
    if (bucket.count > max) {
      res.setHeader?.('Retry-After', String(retryAfter));
      return res.status(429).json({ error: 'Demasiadas solicitudes. Espera un momento e inténtalo de nuevo.' });
    }
    return next();
  };
}

module.exports = { createRateLimiter };
