const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { newToken, hashToken, TOKEN_RE } = require('../../server/utils/tokens');

describe('single-use link tokens', () => {
  it('are 256 random bits, URL-safe, and never repeat', () => {
    const tokens = Array.from({ length: 2000 }, newToken);
    assert.ok(tokens.every((t) => TOKEN_RE.test(t)), 'always 43 characters of [A-Za-z0-9_-]');
    assert.equal(new Set(tokens).size, 2000);
  });

  it('are stored as a SHA-256 hash that cannot be turned back into the token', () => {
    const token = newToken();
    const hash = hashToken(token);
    assert.match(hash, /^[0-9a-f]{64}$/);
    assert.equal(hash, crypto.createHash('sha256').update(token).digest('hex'));
    assert.notEqual(hash, token);
    assert.notEqual(hashToken(newToken()), hash);
    assert.equal(hashToken(token), hash, 'deterministic, so a presented token can be looked up');
  });

  it('format check rejects anything that is not exactly one of our tokens', () => {
    for (const bad of ['', 'short', `${'a'.repeat(42)}`, `${'a'.repeat(44)}`, `${'a'.repeat(42)}!`, `${'a'.repeat(42)} `, '../'.repeat(15)]) {
      assert.equal(TOKEN_RE.test(bad), false, JSON.stringify(bad));
    }
  });
});
