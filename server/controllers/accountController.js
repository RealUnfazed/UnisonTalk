const User = require('../models/User');
const logger = require('../utils/logger');
const { getMailer } = require('../services/mailer');
const { getEmailTokens } = require('../services/emailTokens');
const { resetPasswordEmail, passwordChangedEmail } = require('../services/mailTemplates');
const { establishSession, disconnectUserSockets } = require('../utils/session');
const { verifyPassword } = require('../utils/passwords');
const { appUrl } = require('../config/appUrl');

const RESET_TTL_MS = 60 * 60 * 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function checkNewPassword(password) {
  if (typeof password !== 'string' || password.length < 6) return 'Password must be at least 6 characters.';
  if (password.length > 128) return 'Password is too long (128 characters max).';
  return null;
}

// Fire-and-forget notification: a failed email must never fail the request it follows.
function notify(to, message) {
  getMailer().send({ to, ...message }).catch((err) => logger.error('[account] could not send an email:', err.message));
}

// POST /api/auth/forgot — always answers the same way, and answers FIRST,
// before any lookup: neither the response nor how long it takes can be used
// to discover which email addresses have accounts.
async function forgotPassword(req, res) {
  const mailer = getMailer();
  if (!mailer.enabled) return res.status(503).json({ error: 'Password reset by email is not available on this server.' });

  const { email } = req.body;
  if (typeof email !== 'string' || email.length > 254 || !EMAIL_RE.test(email.trim())) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }
  res.status(202).json({ ok: true, message: 'If an account exists for that address, a reset link is on its way.' });

  try {
    const user = await User.findOne({ email: email.trim().toLowerCase() }).select('_id email');
    if (!user) return;
    // The token goes in the URL FRAGMENT: browsers never send it to a server or
    // in a Referer header, so it stays out of access logs and analytics.
    const token = await getEmailTokens().issue({ userId: user._id, purpose: 'reset', ttlMs: RESET_TTL_MS });
    await mailer.send({ to: user.email, ...resetPasswordEmail({ url: `${appUrl()}/reset.html#token=${token}`, ttlMinutes: RESET_TTL_MS / 60000 }) });
  } catch (err) {
    logger.error('[account] could not send a password reset email:', err.message);
  }
}

// POST /api/auth/reset
async function resetPassword(req, res) {
  const { token, password } = req.body;
  // Checked BEFORE the link is spent, so a typo doesn't burn it.
  const problem = checkNewPassword(password);
  if (problem) return res.status(400).json({ error: problem });

  const invalid = () => res.status(400).json({ error: 'This reset link is invalid or has expired. Please request a new one.' });
  const consumed = await getEmailTokens().consume({ token, purpose: 'reset' });
  if (!consumed) return invalid();
  const user = await User.findById(consumed.userId);
  if (!user) return invalid();

  user.password = password; // hashed by the model's pre-save hook
  user.sessionVersion = (user.sessionVersion || 0) + 1; // signs out every device, everywhere
  await user.save();
  await getEmailTokens().revokeAll({ userId: user._id, purpose: 'reset' });
  disconnectUserSockets(req.app.get('io'), user._id.toString());
  logger.info('[account] password reset', { userId: user._id.toString() });
  notify(user.email, passwordChangedEmail());
  res.json({ ok: true });
}

// POST /api/auth/password (logged in)
async function changePassword(req, res) {
  const { currentPassword, newPassword } = req.body;
  const problem = checkNewPassword(newPassword);
  if (problem) return res.status(400).json({ error: problem });

  const user = await User.findById(req.session.userId);
  if (!user) return res.status(401).json({ error: 'Not authenticated' });

  // A Phasetime-only account has no password yet: it may set its first one without a "current" one.
  if (user.password) {
    if (typeof currentPassword !== 'string' || !(await verifyPassword(user, currentPassword))) {
      return res.status(403).json({ error: 'Your current password is incorrect.' });
    }
    if (currentPassword === newPassword) return res.status(400).json({ error: 'Choose a password different from your current one.' });
  }

  user.password = newPassword;
  user.sessionVersion = (user.sessionVersion || 0) + 1; // every OTHER device is signed out...
  await user.save();
  await establishSession(req, user._id.toString(), user.sessionVersion); // ...while this browser stays signed in
  logger.info('[account] password changed', { userId: user._id.toString() });
  notify(user.email, passwordChangedEmail());
  res.json({ ok: true });
  // Only now close the old sockets: the response carrying the new session cookie
  // is already on its way, so this browser's socket reconnects with it (reconnect
  // waits about a second) instead of presenting the stale one.
  disconnectUserSockets(req.app.get('io'), user._id.toString());
}

module.exports = { forgotPassword, resetPassword, changePassword };
