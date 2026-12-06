const mongoose = require('mongoose');
const User = require('../models/User');

// Gives the person a brand-new session ID at the moment they authenticate.
// Reusing the pre-login session ID would allow session fixation (an
// attacker plants a known ID, the victim logs in, the attacker now holds a
// logged-in session). Used by password login, registration, SSO login and
// password change.
//
// `sessionVersion` is stored in the session as `sv`. Bumping the user's
// sessionVersion (password reset/change, account deletion) makes every
// existing session fail sessionIsCurrent() — i.e. signs the person out
// everywhere — without having to find and delete session rows.
function establishSession(req, userId, sessionVersion = 0) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err) => {
      if (err) return reject(err);
      req.session.userId = userId;
      req.session.sv = sessionVersion;
      req.session.save((saveErr) => (saveErr ? reject(saveErr) : resolve()));
    });
  });
}

// Is this session still valid for this account? Accounts from before
// versioning have no sessionVersion field, which counts as version 0, so the
// upgrade signs nobody out. A deleted account is never current.
async function sessionIsCurrent(userId, sv = 0) {
  if (!mongoose.isValidObjectId(userId)) return false;
  const version = sv === 0 ? { $or: [{ sessionVersion: 0 }, { sessionVersion: { $exists: false } }] } : { sessionVersion: sv };
  return Boolean(await User.exists({ _id: userId, isDeleted: { $ne: true }, ...version }));
}

// Closes every open socket of this user, on every server instance (with the
// Redis adapter): their next connection attempt must pass the new session check.
function disconnectUserSockets(io, userId) {
  if (io && io.in) io.in(`user:${userId}`).disconnectSockets(true);
}

module.exports = { establishSession, sessionIsCurrent, disconnectUserSockets };
