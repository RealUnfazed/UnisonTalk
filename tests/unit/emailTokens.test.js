const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createEmailTokens } = require('../../server/services/emailTokens');
const { hashToken } = require('../../server/utils/tokens');

// A faithful stand-in for the Mongoose model: equality filters, `null` matching
// a missing/null field, $gt, and an update that is atomic (like findOneAndUpdate).
const matches = (doc, filter) =>
  Object.entries(filter).every(([key, want]) => {
    if (want && typeof want === 'object' && '$gt' in want) return doc[key] > want.$gt;
    if (want === null) return doc[key] === null || doc[key] === undefined;
    return String(doc[key]) === String(want);
  });
function fakeModel() {
  const docs = [];
  const calls = { findOneAndUpdate: 0 };
  return {
    docs, calls,
    async deleteMany(filter) { const keep = docs.filter((d) => !matches(d, filter)); const n = docs.length - keep.length; docs.splice(0, docs.length, ...keep); return { deletedCount: n }; },
    async create(doc) { const d = { usedAt: null, ...doc }; docs.push(d); return d; },
    async findOneAndUpdate(filter, update) { calls.findOneAndUpdate += 1; const d = docs.find((x) => matches(x, filter)); if (!d) return null; const before = { ...d }; Object.assign(d, update); return before; },
  };
}
const HOUR = 3_600_000;

describe('email token service', () => {
  it('stores only the HASH of the token it hands out', async () => {
    const model = fakeModel();
    const tokens = createEmailTokens({ model });
    const token = await tokens.issue({ userId: 'u1', purpose: 'reset', ttlMs: HOUR });
    assert.equal(model.docs.length, 1);
    assert.equal(model.docs[0].tokenHash, hashToken(token));
    assert.ok(!JSON.stringify(model.docs).includes(token), 'the raw token must not be in storage');
  });

  it('a token works once: the second use is refused', async () => {
    const tokens = createEmailTokens({ model: fakeModel() });
    const token = await tokens.issue({ userId: 'u1', purpose: 'reset', ttlMs: HOUR });
    assert.deepEqual(await tokens.consume({ token, purpose: 'reset' }), { userId: 'u1' });
    assert.equal(await tokens.consume({ token, purpose: 'reset' }), null);
  });

  it('two simultaneous uses of the same link cannot both succeed', async () => {
    const tokens = createEmailTokens({ model: fakeModel() });
    const token = await tokens.issue({ userId: 'u1', purpose: 'reset', ttlMs: HOUR });
    const results = await Promise.all([tokens.consume({ token, purpose: 'reset' }), tokens.consume({ token, purpose: 'reset' }), tokens.consume({ token, purpose: 'reset' })]);
    assert.equal(results.filter(Boolean).length, 1);
  });

  it('refuses an expired token, a token for another purpose, and an unknown token', async () => {
    const clock = { t: Date.parse('2026-01-01T00:00:00Z') };
    const tokens = createEmailTokens({ model: fakeModel(), now: () => new Date(clock.t) });
    const token = await tokens.issue({ userId: 'u1', purpose: 'reset', ttlMs: HOUR });
    assert.equal(await tokens.consume({ token, purpose: 'verify' }), null, 'a reset link cannot verify an email');
    assert.equal(await tokens.consume({ token: 'A'.repeat(43), purpose: 'reset' }), null);
    clock.t += HOUR + 1;
    assert.equal(await tokens.consume({ token, purpose: 'reset' }), null, 'expired');
  });

  it('is valid right up to the expiry', async () => {
    const clock = { t: Date.parse('2026-01-01T00:00:00Z') };
    const tokens = createEmailTokens({ model: fakeModel(), now: () => new Date(clock.t) });
    const token = await tokens.issue({ userId: 'u1', purpose: 'reset', ttlMs: HOUR });
    clock.t += HOUR - 1000;
    assert.ok(await tokens.consume({ token, purpose: 'reset' }));
  });

  it('rejects malformed tokens without even querying the database', async () => {
    const model = fakeModel();
    const tokens = createEmailTokens({ model });
    for (const bad of [undefined, null, '', 'x', 42, {}, { $ne: 1 }, ['a'], 'A'.repeat(43) + '!']) {
      assert.equal(await tokens.consume({ token: bad, purpose: 'reset' }), null);
    }
    assert.equal(model.calls.findOneAndUpdate, 0);
  });

  it('issuing again replaces the earlier unused link: only the newest works', async () => {
    const tokens = createEmailTokens({ model: fakeModel() });
    const first = await tokens.issue({ userId: 'u1', purpose: 'reset', ttlMs: HOUR });
    const second = await tokens.issue({ userId: 'u1', purpose: 'reset', ttlMs: HOUR });
    assert.equal(await tokens.consume({ token: first, purpose: 'reset' }), null);
    assert.ok(await tokens.consume({ token: second, purpose: 'reset' }));
  });

  it("issuing for one person or purpose leaves everyone else's links alone", async () => {
    const tokens = createEmailTokens({ model: fakeModel() });
    const mine = await tokens.issue({ userId: 'u1', purpose: 'reset', ttlMs: HOUR });
    const theirs = await tokens.issue({ userId: 'u2', purpose: 'reset', ttlMs: HOUR });
    const verify = await tokens.issue({ userId: 'u1', purpose: 'verify', ttlMs: HOUR });
    await tokens.issue({ userId: 'u1', purpose: 'reset', ttlMs: HOUR });
    assert.equal(await tokens.consume({ token: mine, purpose: 'reset' }), null);
    assert.ok(await tokens.consume({ token: theirs, purpose: 'reset' }));
    assert.ok(await tokens.consume({ token: verify, purpose: 'verify' }));
  });

  it('revokeAll kills outstanding links (by purpose, or all)', async () => {
    const tokens = createEmailTokens({ model: fakeModel() });
    const reset = await tokens.issue({ userId: 'u1', purpose: 'reset', ttlMs: HOUR });
    const verify = await tokens.issue({ userId: 'u1', purpose: 'verify', ttlMs: HOUR });
    await tokens.revokeAll({ userId: 'u1', purpose: 'reset' });
    assert.equal(await tokens.consume({ token: reset, purpose: 'reset' }), null);
    assert.ok(await tokens.consume({ token: verify, purpose: 'verify' }));
    const again = await tokens.issue({ userId: 'u1', purpose: 'reset', ttlMs: HOUR });
    await tokens.revokeAll({ userId: 'u1' });
    assert.equal(await tokens.consume({ token: again, purpose: 'reset' }), null);
  });
});
