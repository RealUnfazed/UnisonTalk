const bcrypt = require('bcryptjs');

// Compared against whenever the account doesn't exist (or has no password,
// i.e. SSO-only), so a login attempt takes about as long either way —
// otherwise response time would reveal which usernames are registered.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);

async function verifyPassword(user, password) {
  if (user && user.password && password.length <= 128) return user.comparePassword(password);
  await bcrypt.compare(password.slice(0, 128), DUMMY_HASH);
  return false;
}

module.exports = { verifyPassword };
