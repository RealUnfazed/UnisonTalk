const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const load = () => import(pathToFileURL(path.join(__dirname, '../../client/src/crypto/pinning.js')).href);

// An in-memory stand-in for the IndexedDB store, deliberately slow so that
// unsynchronised read-modify-write races would actually show up.
function memoryStore() {
  const data = new Map();
  const sleep = () => new Promise((r) => setTimeout(r, 4));
  return {
    data,
    load: async (id) => { await sleep(); return data.has(id) ? structuredClone(data.get(id)) : null; },
    save: async (record) => { await sleep(); data.set(record.id, structuredClone(record)); },
  };
}
const setup = async (clock = { t: 1000 }) => {
  const { createPeerTrust, ...rest } = await load();
  const store = memoryStore();
  return { trust: createPeerTrust({ load: store.load, save: store.save, now: () => clock.t }), store, clock, ...rest };
};

describe('key pinning (trust on first use)', () => {
  it('pins a contact\'s key the first time it is seen, unverified', async () => {
    const { trust } = await setup();
    const { status, record } = await trust.resolve('me', 'bob', 'KEY-1');
    assert.equal(status, 'new');
    assert.deepEqual(record.current, { publicKey: 'KEY-1', verified: false, pinnedAt: 1000 });
    assert.deepEqual(record.history, []);
    assert.equal((await trust.resolve('me', 'bob', 'KEY-1')).status, 'trusted');
  });

  it('reports a different key as CHANGED and never silently adopts it', async () => {
    const { trust } = await setup();
    await trust.resolve('me', 'bob', 'KEY-1');
    const { status, record } = await trust.resolve('me', 'bob', 'ATTACKER-KEY');
    assert.equal(status, 'changed');
    assert.equal(record.current.publicKey, 'KEY-1', 'the pinned key must stay in force');
    assert.equal((await trust.get('me', 'bob')).current.publicKey, 'KEY-1');
    assert.equal((await trust.resolve('me', 'bob', 'ATTACKER-KEY')).status, 'changed', 'and stays changed on every later check');
  });

  it('status() has no side effects (it must not pin anything)', async () => {
    const { trust, store } = await setup();
    assert.equal(await trust.status('me', 'bob', 'KEY-1'), 'new');
    assert.equal(store.data.size, 0);
    assert.equal(await trust.status('me', 'bob', null), 'unavailable');
    assert.equal(await trust.status('me', 'bob', undefined), 'unavailable');
  });

  it('accepting a change moves the old key to history and starts the new one UNVERIFIED', async () => {
    const clock = { t: 1000 };
    const { trust } = await setup(clock);
    await trust.resolve('me', 'bob', 'KEY-1');
    await trust.setVerified('me', 'bob', true);
    clock.t = 5000;
    const record = await trust.accept('me', 'bob', 'KEY-2');
    assert.deepEqual(record.current, { publicKey: 'KEY-2', verified: false, pinnedAt: 5000 });
    assert.deepEqual(record.history, [{ publicKey: 'KEY-1', replacedAt: 5000, wasVerified: true }]);
    assert.equal(await trust.status('me', 'bob', 'KEY-2'), 'trusted');
    assert.equal(await trust.status('me', 'bob', 'KEY-1'), 'changed', 'the old key is no longer current');
  });

  it('keeps history newest-first and capped', async () => {
    const { trust, HISTORY_LIMIT, trustedKeys } = await setup();
    await trust.resolve('me', 'bob', 'K0');
    for (let i = 1; i <= HISTORY_LIMIT + 3; i += 1) await trust.accept('me', 'bob', `K${i}`);
    const record = await trust.get('me', 'bob');
    assert.equal(record.history.length, HISTORY_LIMIT);
    assert.deepEqual(trustedKeys(record).slice(0, 3), [`K${HISTORY_LIMIT + 3}`, `K${HISTORY_LIMIT + 2}`, `K${HISTORY_LIMIT + 1}`]);
  });

  it('accepting the key that is already pinned changes nothing', async () => {
    const { trust } = await setup();
    const first = (await trust.resolve('me', 'bob', 'KEY-1')).record;
    assert.deepEqual(await trust.accept('me', 'bob', 'KEY-1'), first);
  });

  it('verification can be set and removed, and needs a pinned key', async () => {
    const { trust } = await setup();
    await assert.rejects(trust.setVerified('me', 'bob', true), /no pinned key/);
    await trust.resolve('me', 'bob', 'KEY-1');
    assert.equal((await trust.setVerified('me', 'bob', true)).current.verified, true);
    assert.equal((await trust.setVerified('me', 'bob', false)).current.verified, false);
  });

  it('lists every key whose messages can still be read, current first, without duplicates', async () => {
    const { trust, trustedKeys } = await setup();
    await trust.resolve('me', 'bob', 'A');
    await trust.accept('me', 'bob', 'B');
    await trust.accept('me', 'bob', 'A'); // the old key comes back
    assert.deepEqual(trustedKeys(await trust.get('me', 'bob')), ['A', 'B']);
  });

  it('keeps each (account, contact) pair separate — another account on the same browser shares nothing', async () => {
    const { trust } = await setup();
    await trust.resolve('me', 'bob', 'KEY-1');
    assert.equal(await trust.status('someone-else', 'bob', 'OTHER'), 'new');
    assert.equal(await trust.status('me', 'carol', 'OTHER'), 'new');
    assert.equal(await trust.status('me', 'bob', 'KEY-1'), 'trusted');
  });

  it('survives concurrent calls: two simultaneous first sightings pin once, interleaved accepts do not lose history', async () => {
    const { trust } = await setup();
    const [a, b] = await Promise.all([trust.resolve('me', 'bob', 'K1'), trust.resolve('me', 'bob', 'K1')]);
    assert.deepEqual([a.status, b.status].sort(), ['new', 'trusted']);

    await Promise.all([trust.accept('me', 'bob', 'K2'), trust.accept('me', 'bob', 'K3')]);
    const record = await trust.get('me', 'bob');
    assert.equal(record.history.length, 2, 'both rotations must be recorded');
    assert.ok(['K2', 'K3'].includes(record.current.publicKey));
  });
});
