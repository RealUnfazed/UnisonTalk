const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const request = require('supertest');
const { startTestApp, makeUser, loginAs, resetDb, PASSWORD } = require('../helpers/testApp');
const User = require('../../server/models/User');
const EmailToken = require('../../server/models/EmailToken');
const { setMailer } = require('../../server/services/mailer');

function fakeMailer() {
  const sent = [];
  return { enabled: true, transport: 'fake', sent, send: async (message) => { sent.push(message); } };
}
const waitFor = async (predicate, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out waiting for the condition');
};
const tokenIn = (mail) => /#token=([A-Za-z0-9_-]{43})/.exec(mail.text)[1];
const NEW_PASSWORD = 'a-brand-new-password';

describe('password reset & change', () => {
  let ctx, mailer;
  before(async () => { ctx = await startTestApp(); });
  after(async () => { await ctx.stop(); });
  beforeEach(async () => {
    await resetDb();
    await EmailToken.deleteMany({});
    mailer = fakeMailer();
    setMailer(mailer);
  });
  const forgot = (email) => request(ctx.app).post('/api/auth/forgot').send({ email });
  const reset = (token, password) => request(ctx.app).post('/api/auth/reset').send({ token, password });
  async function requestToken(email = 'alice@example.com') {
    const before = mailer.sent.length;
    await forgot(email).expect(202);
    await waitFor(() => mailer.sent.length > before);
    return tokenIn(mailer.sent[mailer.sent.length - 1]);
  }

  describe('forgot', () => {
    it('answers identically for known and unknown addresses, and only emails the real one', async () => {
      await makeUser('alice');
      const known = await forgot('alice@example.com').expect(202);
      const unknown = await forgot('nobody@example.com').expect(202);
      assert.deepEqual(known.body, unknown.body);
      await waitFor(() => mailer.sent.length === 1);
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(mailer.sent.length, 1);
      assert.equal(mailer.sent[0].to, 'alice@example.com');
    });

    it('emails a one-hour link in the URL fragment; the database holds only the token\'s hash', async () => {
      await makeUser('alice');
      const token = await requestToken();
      assert.match(mailer.sent[0].text, /\/reset\.html#token=/);
      const rows = await EmailToken.find().lean();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].tokenHash, crypto.createHash('sha256').update(token).digest('hex'));
      assert.ok(!JSON.stringify(rows).includes(token), 'the raw token must not be stored');
      const ttl = rows[0].expiresAt.getTime() - Date.now();
      assert.ok(ttl > 55 * 60_000 && ttl <= 60 * 60_000, `expires in about an hour (got ${ttl / 60_000} min)`);
    });

    it('only the newest link works', async () => {
      await makeUser('alice');
      const first = await requestToken();
      const second = await requestToken();
      await reset(first, NEW_PASSWORD).expect(400);
      await reset(second, NEW_PASSWORD).expect(200);
    });

    it('validates the address, and says plainly when email is not available', async () => {
      for (const email of ['', 'nope', 'a@b', { $ne: 1 }, 42, `${'x'.repeat(250)}@example.com`]) await forgot(email).expect(400);
      setMailer({ enabled: false, transport: 'none', send: async () => { throw new Error('off'); } });
      await forgot('alice@example.com').expect(503);
    });

    it('is rate limited per address — for known and unknown addresses alike', async () => {
      await makeUser('alice');
      process.env.RATE_LIMIT_DISABLED = 'false';
      try {
        for (const email of ['alice@example.com', 'ghost@example.com']) {
          const statuses = [];
          for (let i = 0; i < 4; i += 1) statuses.push((await forgot(email)).status);
          assert.deepEqual(statuses, [202, 202, 202, 429], email);
        }
      } finally {
        process.env.RATE_LIMIT_DISABLED = 'true';
      }
    });
  });

  describe('reset', () => {
    it('sets the new password, signs EVERY session out, and the link is single-use', async () => {
      await makeUser('alice');
      const phone = await loginAs(ctx.app, 'alice');
      const laptop = await loginAs(ctx.app, 'alice');
      await phone.get('/api/chats').expect(200);

      const token = await requestToken();
      await reset(token, NEW_PASSWORD).expect(200);

      for (const device of [phone, laptop]) {
        await device.get('/api/chats').expect(401);
        await device.get('/api/auth/me').expect(401);
      }
      await request(ctx.app).post('/api/auth/login').send({ username: 'alice', password: PASSWORD }).expect(401);
      await request(ctx.app).post('/api/auth/login').send({ username: 'alice', password: NEW_PASSWORD }).expect(200);
      await reset(token, 'another-password-1').expect(400);

      await waitFor(() => mailer.sent.some((m) => /password was changed/.test(m.subject)));
    });

    it('a weak or oversized password does not burn the link', async () => {
      await makeUser('alice');
      const token = await requestToken();
      await reset(token, '123').expect(400);
      await reset(token, 'x'.repeat(129)).expect(400);
      await reset(token, undefined).expect(400);
      await reset(token, NEW_PASSWORD).expect(200);
    });

    it('refuses expired, malformed and unknown links with one generic message', async () => {
      await makeUser('alice');
      const token = await requestToken();
      await EmailToken.updateMany({}, { expiresAt: new Date(Date.now() - 1000) });
      const messages = new Set();
      for (const bad of [token, '', 'short', { $ne: 1 }, 42, 'A'.repeat(43), `${'a'.repeat(42)}!`]) {
        const res = await reset(bad, NEW_PASSWORD).expect(400);
        messages.add(res.body.error);
      }
      assert.equal(messages.size, 1, 'the same answer whatever was wrong with the link');
    });

    it('works for an account that has no password yet (Phasetime-only)', async () => {
      await makeUser('ssoguy', { password: null, phasetimeId: 'pt_1' });
      const token = await requestToken('ssoguy@example.com');
      await reset(token, NEW_PASSWORD).expect(200);
      await request(ctx.app).post('/api/auth/login').send({ username: 'ssoguy', password: NEW_PASSWORD }).expect(200);
    });
  });

  describe('change password (logged in)', () => {
    const change = (agent, body) => agent.post('/api/auth/password').send(body);

    it('needs the right current password, a different new one, and a session', async () => {
      await makeUser('alice');
      const alice = await loginAs(ctx.app, 'alice');
      await change(alice, { currentPassword: 'wrong-password', newPassword: NEW_PASSWORD }).expect(403);
      await change(alice, { currentPassword: PASSWORD, newPassword: PASSWORD }).expect(400);
      await change(alice, { currentPassword: PASSWORD, newPassword: '123' }).expect(400);
      await change(alice, { newPassword: NEW_PASSWORD }).expect(403);
      await change(alice, { currentPassword: { $ne: 1 }, newPassword: NEW_PASSWORD }).expect(403);
      await request(ctx.app).post('/api/auth/password').send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD }).expect(401);
    });

    it('keeps THIS browser signed in and signs every other device out', async () => {
      await makeUser('alice');
      const here = await loginAs(ctx.app, 'alice');
      const elsewhere = await loginAs(ctx.app, 'alice');
      await change(here, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }).expect(200);

      await here.get('/api/chats').expect(200);
      await elsewhere.get('/api/chats').expect(401);
      await request(ctx.app).post('/api/auth/login').send({ username: 'alice', password: PASSWORD }).expect(401);
      await request(ctx.app).post('/api/auth/login').send({ username: 'alice', password: NEW_PASSWORD }).expect(200);
      await waitFor(() => mailer.sent.some((m) => /password was changed/.test(m.subject)));
    });
  });

  describe('session validity', () => {
    it('a session whose account no longer exists is refused', async () => {
      const doc = await makeUser('alice');
      const alice = await loginAs(ctx.app, 'alice');
      await alice.get('/api/chats').expect(200);
      await User.deleteOne({ _id: doc._id });
      await alice.get('/api/chats').expect(401);
    });

    it('accounts from before versioning (no sessionVersion field) keep their sessions', async () => {
      const doc = await makeUser('alice');
      const alice = await loginAs(ctx.app, 'alice');
      await User.collection.updateOne({ _id: doc._id }, { $unset: { sessionVersion: 1 } });
      await alice.get('/api/chats').expect(200);
      await alice.get('/api/auth/me').expect(200);
    });

    it('bumping the account\'s sessionVersion signs its sessions out', async () => {
      const doc = await makeUser('alice');
      const alice = await loginAs(ctx.app, 'alice');
      await User.updateOne({ _id: doc._id }, { $inc: { sessionVersion: 1 } });
      await alice.get('/api/chats').expect(401);
    });
  });
});
