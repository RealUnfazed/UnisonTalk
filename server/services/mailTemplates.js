const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function resetPasswordEmail({ url, ttlMinutes }) {
  return {
    subject: 'Reset your UnisonTalk password',
    text:
      `Someone asked to reset the password for your UnisonTalk account.\n\n` +
      `To choose a new password, open this link (it works once and expires in ${ttlMinutes} minutes):\n\n${url}\n\n` +
      `If this wasn't you, you can ignore this email — your password stays the same.`,
    html:
      `<p>Someone asked to reset the password for your UnisonTalk account.</p>` +
      `<p><a href="${escapeHtml(url)}">Choose a new password</a><br>(the link works once and expires in ${Number(ttlMinutes)} minutes)</p>` +
      `<p>If this wasn't you, you can ignore this email — your password stays the same.</p>`,
  };
}

function passwordChangedEmail() {
  return {
    subject: 'Your UnisonTalk password was changed',
    text:
      `The password for your UnisonTalk account was just changed, and every device was signed out.\n\n` +
      `If you did this, nothing more is needed. If you didn't, reset your password straight away from the log-in page ("Forgot your password?") and check your email account's security.`,
    html:
      `<p>The password for your UnisonTalk account was just changed, and every device was signed out.</p>` +
      `<p>If you did this, nothing more is needed. If you didn't, reset your password straight away from the log-in page and check your email account's security.</p>`,
  };
}

module.exports = { resetPasswordEmail, passwordChangedEmail, escapeHtml };
