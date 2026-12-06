const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const rateLimit = require('../../server/middleware/rateLimit');
const { createSocketLimiter } = require('../../server/sockets/limits');

describe('socket event limits', () => {
  beforeEach(() => { delete process.env.RATE_LIMIT_DISABLED; });

  it('allow up to max per window, then refuse', async () => {
    const allow = createSocketLimiter({ name: 't1', windowMs: 60_000, max: 3, store: new rateLimit.MemoryStore() });
    assert.deepEqual([await allow('u1'), await allow('u1'), await allow('u1'), await allow('u1'), await allow('u1')], [true, true, true, false, false]);
  });

  it('count each user separately, and each limiter name separately', async () => {
    const store = new rateLimit.MemoryStore();
    const sends = createSocketLimiter({ name: 'send', windowMs: 60_000, max: 1, store });
    const reads = createSocketLimiter({ name: 'read', windowMs: 60_000, max: 1, store });
    assert.equal(await sends('u1'), true);
    assert.equal(await sends('u1'), false);
    assert.equal(await sends('u2'), true);
    assert.equal(await reads('u1'), true, 'a different event type has its own budget');
  });

  it('start a fresh window once the old one has passed', async () => {
    const allow = createSocketLimiter({ name: 't2', windowMs: 30, max: 1, store: new rateLimit.MemoryStore() });
    assert.equal(await allow('u1'), true);
    assert.equal(await allow('u1'), false);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(await allow('u1'), true);
  });

  it('can be switched off (as the test suite does)', async () => {
    process.env.RATE_LIMIT_DISABLED = 'true';
    const allow = createSocketLimiter({ name: 't3', windowMs: 60_000, max: 1, store: new rateLimit.MemoryStore() });
    for (let i = 0; i < 10; i += 1) assert.equal(await allow('u1'), true);
  });

  it('use whatever default store is installed at CALL time (so Redis takes over once connected)', async () => {
    const allow = createSocketLimiter({ name: 't4', windowMs: 1000, max: 1 }); // created before the store is swapped in
    const original = rateLimit.getDefaultStore();
    const keys = [];
    rateLimit.setDefaultStore({ hit: async (key) => { keys.push(key); return { count: 1, resetAt: Date.now() + 1000 }; }, refund() {}, reset() {} });
    try {
      assert.equal(await allow('u9'), true);
      assert.deepEqual(keys, ['socket-t4:u9']);
    } finally {
      rateLimit.setDefaultStore(original);
    }
  });

  it('work with a store that answers asynchronously and honour its count', async () => {
    const store = { hit: async () => ({ count: 99, resetAt: Date.now() + 1000 }), refund() {}, reset() {} };
    assert.equal(await createSocketLimiter({ name: 't5', windowMs: 1000, max: 5, store })('u1'), false);
  });
});
