const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const vectors = require('../fixtures/safety-vectors.json');

const load = (file) => import(pathToFileURL(path.join(__dirname, '../../client/src/crypto', file)).href);

describe('safety numbers (client/src/crypto/fingerprint.js)', () => {
  it('match an INDEPENDENT implementation (Python hashlib) bit for bit', async () => {
    const { fingerprintDigits, safetyNumber } = await load('fingerprint.js');
    assert.equal(await fingerprintDigits(vectors.keyA, vectors.idA), vectors.fingerprintA);
    assert.equal(await fingerprintDigits(vectors.keyB, vectors.idB), vectors.fingerprintB);
    assert.equal(await safetyNumber(vectors.keyA, vectors.idA, vectors.keyB, vectors.idB), vectors.safetyNumber);
  });

  it('are the same on both sides, whoever is "me"', async () => {
    const { safetyNumber } = await load('fingerprint.js');
    const mine = await safetyNumber(vectors.keyA, vectors.idA, vectors.keyB, vectors.idB);
    const theirs = await safetyNumber(vectors.keyB, vectors.idB, vectors.keyA, vectors.idA);
    assert.equal(mine, theirs);
    assert.match(mine, /^\d{60}$/);
  });

  it('are bound to the user id: the same key under another identity gives a different number', async () => {
    const { fingerprintDigits } = await load('fingerprint.js');
    assert.equal(vectors.fingerprintAWithOtherId.length, 30);
    assert.notEqual(await fingerprintDigits(vectors.keyA, 'user-z'), vectors.fingerprintA);
    assert.equal(await fingerprintDigits(vectors.keyA, 'user-z'), vectors.fingerprintAWithOtherId);
  });

  it('change when the key changes — which is exactly what exposes a swapped key', async () => {
    const { safetyNumber } = await load('fingerprint.js');
    const real = await safetyNumber(vectors.keyA, vectors.idA, vectors.keyB, vectors.idB);
    const withSubstitutedKey = await safetyNumber(vectors.keyA, vectors.idA, vectors.keyA, vectors.idB); // the server presents some other key as B's
    assert.notEqual(real, withSubstitutedKey);
  });

  it('work on real WebCrypto keys, and differ between two different key pairs', async () => {
    const { safetyNumber } = await load('fingerprint.js');
    const { generateIdentityKeyPair, exportPublicKeyB64 } = await load('webcrypto.js');
    const [a, b, c] = await Promise.all([generateIdentityKeyPair(), generateIdentityKeyPair(), generateIdentityKeyPair()]);
    const [ka, kb, kc] = await Promise.all([a, b, c].map((p) => exportPublicKeyB64(p.publicKey)));
    const ab = await safetyNumber(ka, 'alice', kb, 'bob');
    assert.match(ab, /^\d{60}$/);
    assert.equal(await safetyNumber(kb, 'bob', ka, 'alice'), ab);
    assert.notEqual(await safetyNumber(ka, 'alice', kc, 'bob'), ab);
  });

  it('format as twelve groups of five digits', async () => {
    const { formatSafetyNumber } = await load('fingerprint.js');
    const groups = formatSafetyNumber(vectors.safetyNumber);
    assert.equal(groups.length, 12);
    assert.ok(groups.every((g) => /^\d{5}$/.test(g)));
    assert.equal(groups.join(''), vectors.safetyNumber);
  });

  it('refuse input that is not a base64 key', async () => {
    const { fingerprintDigits } = await load('fingerprint.js');
    for (const bad of ['', 'not base64!', null, undefined, 42]) await assert.rejects(fingerprintDigits(bad, 'x'), /base64/);
  });
});
