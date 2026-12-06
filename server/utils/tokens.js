const crypto = require('node:crypto');

// Single-use links (password reset, email verification) carry a random
// 256-bit token. The DATABASE only ever stores its SHA-256 hash, so a leaked
// database (or backup, or log of a query) can't be turned into working links.
// Tokens are 32 random bytes in base64url: 43 characters of [A-Za-z0-9_-].
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const newToken = () => crypto.randomBytes(32).toString('base64url');
const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

module.exports = { newToken, hashToken, TOKEN_RE };
