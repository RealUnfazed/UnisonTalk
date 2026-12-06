const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, makeUser, loginAs, resetDb } = require('../helpers/testApp');
const User = require('../../server/models/User');
const Chat = require('../../server/models/Chat');

const KEY_A = Buffer.from('first public key').toString('base64');
const KEY_B = Buffer.from('second public key').toString('base64');

describe('Secret Chat public keys', () => {
  let ctx, alice, bob, aliceDoc, bobDoc;
  const toAlice = () => ctx.emitted.filter((e) => e.event === 'user-updated' && e.room === `user:${aliceDoc._id}`);
  before(async () => { ctx = await startTestApp(); });
  after(async () => { await ctx.stop(); });
  beforeEach(async () => {
    await resetDb();
    ctx.emitted.length = 0;
    aliceDoc = await makeUser('alice');
    bobDoc = await makeUser('bob');
    [alice, bob] = await Promise.all([loginAs(ctx.app, 'alice'), loginAs(ctx.app, 'bob')]);
    await Chat.create({ isGroup: false, isSecret: true, participants: [aliceDoc._id, bobDoc._id], admin: aliceDoc._id });
  });

  it('a first upload is quiet; the key is stored and exposed to others', async () => {
    const res = await bob.post('/api/auth/keys').send({ publicKey: KEY_A }).expect(200);
    assert.equal(res.body.user.publicKey, KEY_A);
    assert.equal(toAlice().length, 0, 'nothing to warn about yet');
    assert.equal((await User.findById(bobDoc._id)).publicKey, KEY_A);
  });

  it('re-uploading the SAME key stays quiet', async () => {
    await bob.post('/api/auth/keys').send({ publicKey: KEY_A }).expect(200);
    await bob.post('/api/auth/keys').send({ publicKey: KEY_A }).expect(200);
    assert.equal(toAlice().length, 0);
  });

  it('a DIFFERENT key tells everyone Bob chats with, immediately and with the new key', async () => {
    await bob.post('/api/auth/keys').send({ publicKey: KEY_A }).expect(200);
    await bob.post('/api/auth/keys').send({ publicKey: KEY_B }).expect(200);
    const events = toAlice();
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.publicKey, KEY_B);
    assert.equal(events[0].payload.username, 'bob');
    assert.ok(!ctx.emitted.some((e) => e.room === `user:${bobDoc._id}`), 'he is not told about his own change');
  });

  it('still rejects malformed keys', async () => {
    for (const publicKey of ['', 'not base64!', 'x'.repeat(2000), { $ne: 1 }, 42]) {
      await bob.post('/api/auth/keys').send({ publicKey }).expect(400);
    }
    assert.equal(alice !== undefined, true);
  });
});
