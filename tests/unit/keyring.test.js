const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

if (!globalThis.crypto) globalThis.crypto = require('node:crypto').webcrypto;
const load = () => import(pathToFileURL(path.join(__dirname, '../../client/src/crypto/webcrypto.js')).href);

async function keys(n = 2) {
  const w = await load();
  const me = await w.generateIdentityKeyPair();
  const derived = [];
  for (let i = 0; i < n; i += 1) {
    const peer = await w.generateIdentityKeyPair();
    derived.push(await w.deriveSharedAesKey(me.privateKey, peer.publicKey));
  }
  return { w, derived };
}

describe('KeyRing (messages stay readable after a contact changes keys)', () => {
  it('a plain CryptoKey still works exactly as before', async () => {
    const { w, derived } = await keys(1);
    const enc = await w.encryptText(derived[0], 'hello');
    assert.equal(await w.decryptText(derived[0], enc.ciphertext, enc.iv), 'hello');
    const bytes = await w.encryptBytes(derived[0], new TextEncoder().encode('bin').buffer);
    assert.equal(new TextDecoder().decode(await w.decryptBytes(derived[0], bytes.ciphertext, bytes.iv)), 'bin');
  });

  it('decrypts messages made under ANY key in the ring — newest or oldest', async () => {
    const { w, derived: [current, older] } = await keys(2);
    const underOld = await w.encryptText(older, 'sent before they changed device');
    const underNew = await w.encryptText(current, 'sent after');
    const ring = new w.KeyRing([current, older]);
    assert.equal(await w.decryptText(ring, underOld.ciphertext, underOld.iv), 'sent before they changed device');
    assert.equal(await w.decryptText(ring, underNew.ciphertext, underNew.iv), 'sent after');
  });

  it('encrypts with the CURRENT key only', async () => {
    const { w, derived: [current, older] } = await keys(2);
    const enc = await w.encryptText(new w.KeyRing([current, older]), 'to the new key');
    assert.equal(await w.decryptText(current, enc.ciphertext, enc.iv), 'to the new key');
    await assert.rejects(w.decryptText(older, enc.ciphertext, enc.iv), 'the old key must not be able to read it');
  });

  it('works for binary attachments too', async () => {
    const { w, derived: [current, older] } = await keys(2);
    const payload = Uint8Array.from([1, 2, 3, 250, 251]);
    const old = await w.encryptBytes(older, payload.buffer);
    const ring = new w.KeyRing([current, older]);
    assert.deepEqual(new Uint8Array(await w.decryptBytes(ring, old.ciphertext, old.iv)), payload);
    const fresh = await w.encryptBytes(ring, payload.buffer);
    assert.deepEqual(new Uint8Array(await w.decryptBytes(current, fresh.ciphertext, fresh.iv)), payload);
  });

  it('fails when NO key in the ring matches (wrong keys never produce plaintext)', async () => {
    const { w, derived: [a, b, stranger] } = await keys(3);
    const enc = await w.encryptText(stranger, 'not for you');
    await assert.rejects(w.decryptText(new w.KeyRing([a, b]), enc.ciphertext, enc.iv));
    const bytes = await w.encryptBytes(stranger, new Uint8Array([9]).buffer);
    await assert.rejects(w.decryptBytes(new w.KeyRing([a, b]), bytes.ciphertext, bytes.iv));
  });

  it('a send-blocked ring (contact\'s key changed, not yet accepted) refuses to encrypt anything — but still reads history', async () => {
    const { w, derived: [pinned] } = await keys(1);
    const history = await w.encryptText(pinned, 'earlier message');
    const blocked = new w.KeyRing([pinned], { sendBlockedReason: "Bob's safety number changed." });
    await assert.rejects(w.encryptText(blocked, 'x'), (err) => err instanceof w.PeerKeyChangedError && /safety number changed/.test(err.message));
    await assert.rejects(w.encryptBytes(blocked, new Uint8Array([1]).buffer), w.PeerKeyChangedError);
    assert.equal(await w.decryptText(blocked, history.ciphertext, history.iv), 'earlier message');
  });

  it('cannot be built empty', async () => {
    const { w } = await keys(1);
    assert.throws(() => new w.KeyRing([]), /at least one key/);
    assert.throws(() => new w.KeyRing(null), /at least one key/);
  });
});
