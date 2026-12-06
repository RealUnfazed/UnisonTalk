// Key pinning ("trust on first use") for Secret Chat peers.
//
// The server hands out every user's public key. Without memory of what it
// said before, a compromised server could swap Bob's key for its own and
// Alice's browser would never know. So the first key seen for a contact is
// PINNED on this device, and any later, different key is treated as a
// CHANGE that needs the person's explicit acceptance — until then it's never
// used to send anything.
//
// This module is only decision logic over an injected load/save, so it runs
// (and is tested) anywhere; crypto/keyStore.js supplies the IndexedDB storage.
//
// A pinned record, per (my account, contact):
//   { id, myUserId, peerId,
//     current: { publicKey, verified, pinnedAt },
//     history: [{ publicKey, replacedAt, wasVerified }, ...] }   // newest first, capped
//
// The history exists so messages encrypted under a contact's PREVIOUS keys
// stay readable after they legitimately change device (see KeyRing in
// crypto/webcrypto.js).
const HISTORY_LIMIT = 10;
const idFor = (myUserId, peerId) => `${myUserId}:${peerId}`;

// 'unavailable' (contact has no key yet) | 'new' | 'trusted' | 'changed'
export function evaluatePeerKey(record, presentedKey) {
  if (!presentedKey) return 'unavailable';
  if (!record) return 'new';
  return record.current.publicKey === presentedKey ? 'trusted' : 'changed';
}

// Every key whose messages we can still read: the pinned one first, then the older ones.
export function trustedKeys(record) {
  return [...new Set([record.current.publicKey, ...record.history.map((h) => h.publicKey)])];
}

export function createPeerTrust({ load, save, now = () => Date.now() }) {
  // Read-modify-write operations on one contact never interleave, so two
  // quick calls can't overwrite each other's change.
  const tails = new Map();
  const serialized = (id, work) => {
    const run = (tails.get(id) || Promise.resolve()).catch(() => {}).then(work);
    tails.set(id, run);
    const cleanup = () => { if (tails.get(id) === run) tails.delete(id); };
    run.then(cleanup, cleanup);
    return run;
  };

  const pinNew = async (id, myUserId, peerId, publicKey) => {
    const record = { id, myUserId, peerId, current: { publicKey, verified: false, pinnedAt: now() }, history: [] };
    await save(record);
    return record;
  };

  return {
    get: (myUserId, peerId) => load(idFor(myUserId, peerId)),

    // Read-only: what would happen if this key were used? No side effects.
    async status(myUserId, peerId, presentedKey) {
      return evaluatePeerKey(await load(idFor(myUserId, peerId)), presentedKey);
    },

    // Called whenever a chat key is needed: pins the key on first sight, and
    // otherwise reports (never silently adopts) a change.
    resolve(myUserId, peerId, presentedKey) {
      const id = idFor(myUserId, peerId);
      return serialized(id, async () => {
        const record = await load(id);
        const status = evaluatePeerKey(record, presentedKey);
        if (status === 'new') return { status, record: await pinNew(id, myUserId, peerId, presentedKey) };
        return { status, record };
      });
    },

    // The person reviewed the change and accepts the new key: the old one moves
    // to history (still able to decrypt old messages) and the new one starts
    // UNVERIFIED again.
    accept(myUserId, peerId, presentedKey) {
      const id = idFor(myUserId, peerId);
      return serialized(id, async () => {
        const record = await load(id);
        if (!record) return pinNew(id, myUserId, peerId, presentedKey);
        if (record.current.publicKey === presentedKey) return record;
        const updated = {
          ...record,
          current: { publicKey: presentedKey, verified: false, pinnedAt: now() },
          history: [{ publicKey: record.current.publicKey, replacedAt: now(), wasVerified: record.current.verified }, ...record.history].slice(0, HISTORY_LIMIT),
        };
        await save(updated);
        return updated;
      });
    },

    // "I compared the safety numbers and they match."
    setVerified(myUserId, peerId, verified) {
      const id = idFor(myUserId, peerId);
      return serialized(id, async () => {
        const record = await load(id);
        if (!record) throw new Error('There is no pinned key to verify yet.');
        const updated = { ...record, current: { ...record.current, verified: Boolean(verified) } };
        await save(updated);
        return updated;
      });
    },
  };
}

export { HISTORY_LIMIT };
