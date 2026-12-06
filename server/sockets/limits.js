const rateLimit = require('../middleware/rateLimit');

// Per-user limits on socket events. They count in the same store as the HTTP
// limiters — so with REDIS_URL they hold across all instances — and are
// looked up per call, so they pick up Redis even though they're created at import.
function createSocketLimiter({ name, windowMs, max, store }) {
  return async function allow(userId) {
    if (process.env.RATE_LIMIT_DISABLED === 'true') return true;
    const entry = await (store || rateLimit.getDefaultStore()).hit(`socket-${name}:${userId}`, windowMs); // sync or async
    return entry.count <= max;
  };
}

module.exports = { createSocketLimiter };
