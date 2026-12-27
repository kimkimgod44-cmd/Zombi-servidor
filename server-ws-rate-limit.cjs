'use strict';

function createSocketRateLimiter({ now = Date.now, maxBuckets = 10000 } = {}) {
  const buckets = new Map();

  function allow(key, limit, windowMs) {
    const id = String(key || '').slice(0, 160);
    const max = Math.max(1, Math.floor(Number(limit) || 1));
    const duration = Math.max(1000, Number(windowMs) || 60_000);
    const stamp = now();
    let bucket = buckets.get(id);
    if (!bucket || bucket.resetAt <= stamp) bucket = { count: 0, resetAt: stamp + duration };
    bucket.count += 1;
    buckets.set(id, bucket);

    if (buckets.size > maxBuckets) {
      for (const [candidate, entry] of buckets) {
        if (entry.resetAt <= stamp) buckets.delete(candidate);
      }
      while (buckets.size > maxBuckets) buckets.delete(buckets.keys().next().value);
    }
    return bucket.count <= max;
  }

  return { allow };
}

module.exports = { createSocketRateLimiter };
