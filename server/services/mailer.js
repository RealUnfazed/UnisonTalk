const logger = require('../utils/logger');

// MAIL_TRANSPORT:
//   smtp  - send through an SMTP server (SMTP_URL, or SMTP_HOST/PORT/USER/PASS), via the optional `nodemailer` package
//   log   - write emails to the log instead of sending them: a development convenience.
//           Refused in production (config/validateEnv.js) because the emails contain live links.
//   none  - email is off; features that need it (password reset) answer 503
// Unset: "log" in development, "none" in production.
function createMailer(env = process.env, deps = {}) {
  const transport = String(env.MAIL_TRANSPORT || (env.NODE_ENV === 'production' ? 'none' : 'log')).toLowerCase();

  if (transport === 'none') {
    return { transport, enabled: false, send: async () => { throw new Error('Email is not configured on this server.'); } };
  }
  if (transport === 'log') {
    return { transport, enabled: true, send: async ({ to, subject, text }) => { logger.info(`[mail] (log transport — not actually sent) to=${to} subject="${subject}"\n${text}`); } };
  }
  if (transport === 'smtp') {
    const nodemailer = deps.nodemailer || require('nodemailer'); // optional dependency: only loaded when SMTP is used
    const smtp = nodemailer.createTransport(
      env.SMTP_URL || {
        host: env.SMTP_HOST,
        port: Number(env.SMTP_PORT || 587),
        secure: env.SMTP_SECURE === 'true',
        ...(env.SMTP_USER && { auth: { user: env.SMTP_USER, pass: env.SMTP_PASS } }),
      }
    );
    const from = env.MAIL_FROM || 'UnisonTalk <no-reply@localhost>';
    return { transport, enabled: true, send: (message) => smtp.sendMail({ from, ...message }) };
  }
  throw new Error(`Unknown MAIL_TRANSPORT "${env.MAIL_TRANSPORT}" (expected "smtp", "log" or "none")`);
}

let current = null;
const getMailer = () => current || (current = createMailer());
const setMailer = (mailer) => { current = mailer; };

module.exports = { createMailer, getMailer, setMailer };
