const { newToken, hashToken, TOKEN_RE } = require('../utils/tokens');

// The model is injected so this logic is testable without a database.
function createEmailTokens({ model, now = () => new Date() }) {
  return {
    // Replaces any earlier unused link for this person and purpose: only the
    // newest one works, so a flood of requests doesn't leave many live links.
    async issue({ userId, purpose, ttlMs }) {
      await model.deleteMany({ user: userId, purpose, usedAt: null });
      const token = newToken();
      await model.create({ user: userId, purpose, tokenHash: hashToken(token), expiresAt: new Date(now().getTime() + ttlMs) });
      return token; // the only time the raw token exists server-side: it goes into the email
    },

    // Atomic and single-use: two simultaneous requests with the same link
    // cannot both succeed. Anything malformed is rejected without a query.
    async consume({ token, purpose }) {
      if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
      const doc = await model.findOneAndUpdate(
        { tokenHash: hashToken(token), purpose, usedAt: null, expiresAt: { $gt: now() } },
        { usedAt: now() }
      );
      return doc ? { userId: doc.user } : null;
    },

    revokeAll({ userId, purpose }) {
      return model.deleteMany({ user: userId, ...(purpose && { purpose }) });
    },
  };
}

let current = null;
// The real instance, created on first use so this module loads without Mongoose.
const getEmailTokens = () => current || (current = createEmailTokens({ model: require('../models/EmailToken') }));
const setEmailTokens = (tokens) => { current = tokens; };

module.exports = { createEmailTokens, getEmailTokens, setEmailTokens };
