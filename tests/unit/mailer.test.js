const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createMailer } = require('../../server/services/mailer');
const { resetPasswordEmail, passwordChangedEmail, escapeHtml } = require('../../server/services/mailTemplates');

describe('mailer transports', () => {
  before(() => { process.env.LOG_LEVEL = 'silent'; });
  after(() => { delete process.env.LOG_LEVEL; });

  it('defaults to "log" in development and "none" in production', () => {
    assert.equal(createMailer({}).transport, 'log');
    assert.equal(createMailer({ NODE_ENV: 'development' }).transport, 'log');
    assert.equal(createMailer({ NODE_ENV: 'production' }).transport, 'none');
    assert.equal(createMailer({ NODE_ENV: 'production', MAIL_TRANSPORT: 'none' }).enabled, false);
  });

  it('"none" is disabled and refuses to send', async () => {
    const mailer = createMailer({ MAIL_TRANSPORT: 'none' });
    assert.equal(mailer.enabled, false);
    await assert.rejects(mailer.send({ to: 'a@b.c', subject: 's', text: 't' }), /not configured/);
  });

  it('"log" writes the email (including its link) to the log instead of sending it', async () => {
    const saved = { level: process.env.LOG_LEVEL, format: process.env.LOG_FORMAT };
    process.env.LOG_LEVEL = 'info';
    process.env.LOG_FORMAT = 'json';
    const written = [];
    const original = process.stdout.write;
    process.stdout.write = (chunk) => { written.push(String(chunk)); return true; };
    try {
      await createMailer({ MAIL_TRANSPORT: 'log' }).send({ to: 'a@b.c', subject: 'Hi', text: 'click https://x.test/reset.html#token=abc' });
    } finally {
      process.stdout.write = original;
      process.env.LOG_LEVEL = saved.level ?? 'silent';
      if (saved.format === undefined) delete process.env.LOG_FORMAT; else process.env.LOG_FORMAT = saved.format;
    }
    const line = written.find((l) => l.includes('[mail]'));
    assert.ok(line && line.includes('to=a@b.c') && line.includes('reset.html#token=abc'));
  });

  it('"smtp" hands messages to nodemailer, from the configured sender, using SMTP_URL if given', async () => {
    const created = [];
    const sent = [];
    const nodemailer = { createTransport: (config) => { created.push(config); return { sendMail: async (m) => { sent.push(m); } }; } };
    const mailer = createMailer({ MAIL_TRANSPORT: 'smtp', SMTP_URL: 'smtps://u:p@smtp.example:465', MAIL_FROM: 'Chat <no-reply@chat.example>' }, { nodemailer });
    assert.equal(mailer.enabled, true);
    await mailer.send({ to: 'a@b.c', subject: 'S', text: 'T' });
    assert.equal(created[0], 'smtps://u:p@smtp.example:465');
    assert.deepEqual(sent[0], { from: 'Chat <no-reply@chat.example>', to: 'a@b.c', subject: 'S', text: 'T' });
  });

  it('"smtp" without a URL builds the connection from the individual settings', () => {
    const created = [];
    const nodemailer = { createTransport: (config) => { created.push(config); return { sendMail: async () => {} }; } };
    createMailer({ MAIL_TRANSPORT: 'smtp', SMTP_HOST: 'smtp.example', SMTP_PORT: '465', SMTP_SECURE: 'true', SMTP_USER: 'u', SMTP_PASS: 'p' }, { nodemailer });
    createMailer({ MAIL_TRANSPORT: 'smtp', SMTP_HOST: 'smtp.example' }, { nodemailer });
    assert.deepEqual(created[0], { host: 'smtp.example', port: 465, secure: true, auth: { user: 'u', pass: 'p' } });
    assert.deepEqual(created[1], { host: 'smtp.example', port: 587, secure: false });
  });

  it('does not load nodemailer unless SMTP is actually used', () => {
    const deps = { get nodemailer() { throw new Error('nodemailer must not be loaded'); } };
    assert.doesNotThrow(() => createMailer({ MAIL_TRANSPORT: 'log' }, deps));
    assert.doesNotThrow(() => createMailer({ MAIL_TRANSPORT: 'none' }, deps));
  });

  it('rejects an unknown transport', () => {
    assert.throws(() => createMailer({ MAIL_TRANSPORT: 'carrier-pigeon' }), /Unknown MAIL_TRANSPORT/);
  });
});

describe('email templates', () => {
  it('the reset email carries the link and its lifetime, in both text and HTML', () => {
    const mail = resetPasswordEmail({ url: 'https://chat.example/reset.html#token=abc', ttlMinutes: 60 });
    assert.match(mail.subject, /Reset your UnisonTalk password/);
    assert.ok(mail.text.includes('https://chat.example/reset.html#token=abc') && mail.text.includes('60 minutes'));
    assert.ok(mail.html.includes('href="https://chat.example/reset.html#token=abc"'));
    assert.match(mail.text, /ignore this email/);
  });

  it('HTML-escapes the link, so nothing can break out of the attribute', () => {
    const mail = resetPasswordEmail({ url: 'https://x.test/"><script>alert(1)</script>', ttlMinutes: 60 });
    assert.ok(!mail.html.includes('<script>'));
    assert.ok(mail.html.includes('&quot;&gt;&lt;script&gt;'));
    assert.equal(escapeHtml(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
  });

  it('the "password changed" email tells the person what to do if it was not them', () => {
    const mail = passwordChangedEmail();
    assert.match(mail.subject, /password was changed/);
    assert.match(mail.text, /every device was signed out/);
    assert.match(mail.text, /Forgot your password/);
  });
});
