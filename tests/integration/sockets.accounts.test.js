const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { startTestApp, makeUser, loginAs, loginCookie, resetDb } = require('../helpers/testApp');
const { connectSocket, nextEvent, emitAck } = require('../helpers/sockets');
const EmailToken = require('../../server/models/EmailToken');
const { setMailer } = require('../../server/services/mailer');

describe('Socket.IO: sessions and limits', () => {
  let ctx;
  const open = [];
  before(async () => { ctx = await startTestApp({ sockets: true }); });
  after(async () => { await ctx.stop(); });
  beforeEach(async () => { await resetDb(); await EmailToken.deleteMany({}); });
  afterEach(() => open.splice(0).forEach((s) => s.disconnect()));

  it('closes open sockets when the password is reset, and a stale cookie cannot reconnect', async () => {
    await makeUser('alice');
    const sent = [];
    setMailer({ enabled: true, transport: 'fake', send: async (m) => { sent.push(m); } });
    const cookie = await loginCookie(ctx.app, 'alice');
    const socket = await connectSocket(ctx.url, cookie);
    open.push(socket);

    await request(ctx.app).post('/api/auth/forgot').send({ email: 'alice@example.com' }).expect(202);
    const end = Date.now() + 3000;
    while (!sent.length && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    const token = /#token=([A-Za-z0-9_-]{43})/.exec(sent[0].text)[1];

    const closed = nextEvent(socket, 'disconnect', 3000);
    await request(ctx.app).post('/api/auth/reset').send({ token, password: 'a-brand-new-password' }).expect(200);
    await closed;

    await assert.rejects(connectSocket(ctx.url, cookie), /unauthorized/);
  });

  it('limits chat messages to 20 per 10 seconds per user — and says so', async () => {
    await makeUser('alice');
    await makeUser('bob');
    const alice = await loginAs(ctx.app, 'alice');
    const chatId = (await alice.post('/api/chats/group').send({ name: 'G', usernames: ['bob'] }).expect(201)).body.id;
    const socket = await connectSocket(ctx.url, await loginCookie(ctx.app, 'alice'));
    open.push(socket);
    await emitAck(socket, 'join-chat', { chatId });

    process.env.RATE_LIMIT_DISABLED = 'false';
    try {
      const acks = [];
      for (let i = 0; i < 25; i += 1) acks.push(await emitAck(socket, 'send-message', { chatId, content: `message ${i}` }));
      assert.equal(acks.filter((a) => !a?.error).length, 20);
      const refused = acks.filter((a) => a?.error);
      assert.equal(refused.length, 5);
      assert.match(refused[0].error, /too fast/);
    } finally {
      process.env.RATE_LIMIT_DISABLED = 'true';
    }
  });
});
