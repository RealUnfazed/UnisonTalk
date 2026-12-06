// The Secret Chat key lifecycle end to end, with real WebCrypto keys:
// pinning, a contact changing device, a server substituting a key, and
// the safety numbers that expose it.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

if (!globalThis.crypto) globalThis.crypto = require('node:crypto').webcrypto;
const load = (file) => import(pathToFileURL(path.join(__dirname, '../../client/src/crypto', file)).href);

function memoryStore() {
  const data = new Map();
  return { load: async (id) => (data.has(id) ? structuredClone(data.get(id)) : null), save: async (r) => { data.set(r.id, structuredClone(r)); } };
}

async function world() {
  const [w, p, k, f] = await Promise.all([load('webcrypto.js'), load('pinning.js'), load('chatKeys.js'), load('fingerprint.js')]);
  const trust = p.createPeerTrust(memoryStore());
  k.configurePeerTrust(trust);
  const newPair = async () => {
    const pair = await w.generateIdentityKeyPair();
    return { pair, pub: await w.exportPublicKeyB64(pair.publicKey) };
  };
  const alice = await newPair();
  const bob = await newPair();
  // What Bob would use to talk to Alice, given Alice's real public key.
  const bobKeyToAlice = (bobPair) => w.deriveSharedAesKey(bobPair.privateKey, alice.pair.publicKey);
  const chatWith = (publicKey) => ({ id: 'chat-1', isSecret: true, isGroup: false, participants: [{ id: 'alice' }, { id: 'bob', username: 'bob', publicKey }] });
  return { w, p, k, f, trust, alice, bob, newPair, bobKeyToAlice, chatWith };
}

describe('Secret Chat key lifecycle', () => {
  it('pins the contact on first use, and both sides derive the same key', async () => {
    const { w, k, trust, alice, bob, bobKeyToAlice, chatWith } = await world();
    const ring = await k.getSecretChatKey(chatWith(bob.pub), alice.pair, 'alice');
    assert.equal((await trust.status('alice', 'bob', bob.pub)), 'trusted');
    const fromAlice = await w.encryptText(ring, 'hello bob');
    assert.equal(await w.decryptText(await bobKeyToAlice(bob.pair), fromAlice.ciphertext, fromAlice.iv), 'hello bob');
  });

  it('a contact switching device: history stays readable, sending is BLOCKED until the new key is accepted', async () => {
    const { w, k, trust, alice, bob, newPair, bobKeyToAlice, chatWith } = await world();
    await k.getSecretChatKey(chatWith(bob.pub), alice.pair, 'alice'); // pins bob's first key
    const oldMessage = await w.encryptText(await bobKeyToAlice(bob.pair), 'sent from the old phone');

    const bob2 = await newPair(); // the contact logs in somewhere new: the server now presents a different key
    k.forgetChatKey('chat-1');
    const blocked = await k.getSecretChatKey(chatWith(bob2.pub), alice.pair, 'alice');
    assert.equal(await trust.status('alice', 'bob', bob2.pub), 'changed');

    await assert.rejects(w.encryptText(blocked, 'x'), (err) => err instanceof w.PeerKeyChangedError && /safety number changed/.test(err.message));
    assert.equal(await w.decryptText(blocked, oldMessage.ciphertext, oldMessage.iv), 'sent from the old phone', 'history is still readable');
    const newMessage = await w.encryptText(await bobKeyToAlice(bob2.pair), 'from the new phone');
    await assert.rejects(w.decryptText(blocked, newMessage.ciphertext, newMessage.iv), 'a message under the UNACCEPTED key must not be read');
  });

  it('after the person accepts: new messages work, old ones still do, and sending resumes', async () => {
    const { w, k, trust, alice, bob, newPair, bobKeyToAlice, chatWith } = await world();
    await k.getSecretChatKey(chatWith(bob.pub), alice.pair, 'alice');
    const oldMessage = await w.encryptText(await bobKeyToAlice(bob.pair), 'old');
    const bob2 = await newPair();
    const newMessage = await w.encryptText(await bobKeyToAlice(bob2.pair), 'new');

    await trust.accept('alice', 'bob', bob2.pub);
    k.forgetChatKey('chat-1');
    const ring = await k.getSecretChatKey(chatWith(bob2.pub), alice.pair, 'alice');
    assert.equal(await w.decryptText(ring, oldMessage.ciphertext, oldMessage.iv), 'old');
    assert.equal(await w.decryptText(ring, newMessage.ciphertext, newMessage.iv), 'new');
    const reply = await w.encryptText(ring, 'welcome back');
    assert.equal(await w.decryptText(await bobKeyToAlice(bob2.pair), reply.ciphertext, reply.iv), 'welcome back');
    assert.equal((await trust.get('alice', 'bob')).current.verified, false, 'an accepted key starts unverified again');
  });

  it('a server substituting a key AFTER first contact cannot make Alice encrypt to it', async () => {
    const { w, k, alice, bob, newPair, chatWith } = await world();
    await k.getSecretChatKey(chatWith(bob.pub), alice.pair, 'alice');
    const attacker = await newPair();
    k.forgetChatKey('chat-1');
    const ring = await k.getSecretChatKey(chatWith(attacker.pub), alice.pair, 'alice');
    await assert.rejects(w.encryptText(ring, 'secret'), w.PeerKeyChangedError);
    await assert.rejects(w.encryptBytes(ring, new Uint8Array([1]).buffer), w.PeerKeyChangedError);
  });

  it('a substitution at FIRST contact is invisible to pinning (trust on first use) — but the safety numbers differ, which is why they exist', async () => {
    const { w, k, f, alice, bob, newPair, chatWith } = await world();
    const attacker = await newPair();
    // The malicious server hands Alice the attacker's key instead of Bob's.
    const ring = await k.getSecretChatKey(chatWith(attacker.pub), alice.pair, 'alice');
    const toBob = await w.encryptText(ring, 'meet at noon');
    const attackerKey = await w.deriveSharedAesKey(attacker.pair.privateKey, alice.pair.publicKey);
    assert.equal(await w.decryptText(attackerKey, toBob.ciphertext, toBob.iv), 'meet at noon', 'the interception works...');

    // ...but compare what each person sees:
    const aliceSees = await f.safetyNumber(alice.pub, 'alice', attacker.pub, 'bob'); // key the server gave Alice for Bob
    const bobSees = await f.safetyNumber(bob.pub, 'bob', alice.pub, 'alice');        // Bob's real key and Alice's
    assert.notEqual(aliceSees, bobSees, 'the numbers do not match — the interception is exposed when they compare');
    const honestAlice = await f.safetyNumber(alice.pub, 'alice', bob.pub, 'bob');
    assert.equal(honestAlice, bobSees, 'with the real keys, both sides see the same number');
  });

  it('caches per chat until told to forget, and a new trust store resets everything', async () => {
    const { k, alice, bob, p, chatWith } = await world();
    const first = k.getSecretChatKey(chatWith(bob.pub), alice.pair, 'alice');
    assert.equal(k.getSecretChatKey(chatWith(bob.pub), alice.pair, 'alice'), first);
    k.forgetChatKey('chat-1');
    assert.notEqual(k.getSecretChatKey(chatWith(bob.pub), alice.pair, 'alice'), first);
    const cached = k.getSecretChatKey(chatWith(bob.pub), alice.pair, 'alice');
    k.configurePeerTrust(p.createPeerTrust(memoryStore()));
    assert.notEqual(k.getSecretChatKey(chatWith(bob.pub), alice.pair, 'alice'), cached);
  });

  it('keeps the existing errors: a contact with no key yet, and missing configuration', async () => {
    const { k, alice } = await world();
    await assert.rejects(k.getSecretChatKey({ id: 'c2', participants: [{ id: 'alice' }, { id: 'bob', username: 'bob' }] }, alice.pair, 'alice'), /hasn't opened a Secret Chat before/);
    k.configurePeerTrust(null);
    await assert.rejects(k.getSecretChatKey({ id: 'c3', participants: [{ id: 'alice' }, { id: 'bob', username: 'bob', publicKey: alice.pub }] }, alice.pair, 'alice'), /not configured/);
  });
});
