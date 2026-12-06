// This server is a pure JSON + WebSocket API now — the client is a fully
// separate static app — so every response here is JSON, including 401s.
// There's no server-side page to redirect to anymore; the client's
// controllers decide what to do when a request comes back unauthenticated.
const { sessionIsCurrent } = require('../utils/session');

// A session is valid only while its account's sessionVersion still matches:
// changing or resetting the password (or deleting the account) signs every
// other device out on its very next request. One indexed lookup per request.
async function requireAuth(req, res, next) {
  try {
    const userId = req.session && req.session.userId;
    if (!userId) return res.status(401).json({ error: 'Not authenticated' });
    if (!(await sessionIsCurrent(userId, req.session.sv || 0))) {
      return req.session.destroy(() => res.status(401).json({ error: 'Not authenticated' }));
    }
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = { requireAuth };
