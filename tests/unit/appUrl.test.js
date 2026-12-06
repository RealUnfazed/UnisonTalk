const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { appUrl } = require('../../server/config/appUrl');
const { validateEnv } = require('../../server/config/validateEnv');

describe('appUrl (base of the links in emails)', () => {
  it('uses APP_URL without trailing slashes, else localhost on the configured port', () => {
    assert.equal(appUrl({ APP_URL: 'https://chat.example.com/' }), 'https://chat.example.com');
    assert.equal(appUrl({ APP_URL: 'https://chat.example.com///' }), 'https://chat.example.com');
    assert.equal(appUrl({ PORT: '4000' }), 'http://localhost:4000');
    assert.equal(appUrl({}), 'http://localhost:3000');
  });
});

describe('validateEnv — email', () => {
  const base = { SESSION_SECRET: 'a'.repeat(48) };
  const prod = { ...base, NODE_ENV: 'production', TRUST_PROXY: '1', ALLOWED_ORIGIN: 'https://x' };

  it('accepts the three transports and nothing else', () => {
    for (const MAIL_TRANSPORT of ['none', 'log', 'smtp']) {
      const errors = validateEnv({ ...base, MAIL_TRANSPORT, SMTP_URL: 'smtps://u:p@h:465' }).errors;
      assert.deepEqual(errors, [], MAIL_TRANSPORT);
    }
    assert.equal(validateEnv({ ...base, MAIL_TRANSPORT: 'pigeon' }).errors.length, 1);
  });

  it('smtp needs somewhere to connect', () => {
    assert.equal(validateEnv({ ...base, MAIL_TRANSPORT: 'smtp' }).errors.length, 1);
    assert.deepEqual(validateEnv({ ...base, MAIL_TRANSPORT: 'smtp', SMTP_HOST: 'smtp.example' }).errors, []);
  });

  it('REFUSES the log transport in production — it would write live reset links into the logs', () => {
    const { errors } = validateEnv({ ...prod, MAIL_TRANSPORT: 'log' });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /live links|reset links/);
    assert.deepEqual(validateEnv({ ...prod, MAIL_TRANSPORT: 'none' }).errors, []);
  });

  it('production email needs APP_URL, and APP_URL must be a real URL', () => {
    assert.equal(validateEnv({ ...prod, MAIL_TRANSPORT: 'smtp', SMTP_HOST: 'h' }).errors.length, 1);
    assert.deepEqual(validateEnv({ ...prod, MAIL_TRANSPORT: 'smtp', SMTP_HOST: 'h', APP_URL: 'https://chat.example.com' }).errors, []);
    for (const APP_URL of ['chat.example.com', 'ftp://x', 'https://', 'https://a b']) assert.equal(validateEnv({ ...base, APP_URL }).errors.length, 1, APP_URL);
  });

  it('warns that production without a transport has no password reset', () => {
    assert.ok(validateEnv(prod).warnings.some((w) => /MAIL_TRANSPORT/.test(w)));
    assert.ok(!validateEnv({ ...prod, MAIL_TRANSPORT: 'none' }).warnings.some((w) => /MAIL_TRANSPORT/.test(w)));
  });
});
