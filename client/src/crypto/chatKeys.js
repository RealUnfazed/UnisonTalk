import { importPublicKeyB64, deriveSharedAesKey, KeyRing } from './webcrypto.js';
import { trustedKeys } from './pinning.js';

// In-memory cache only (chatId -> Promise<KeyRing>). Deliberately not
// persisted: re-deriving a Secret Chat's key is a few ECDH operations —
// cheap enough to redo per page load rather than adding another thing to
// keep in sync in IndexedDB.
const chatKeyCache = new Map();

// The pinned-contact-keys store (see crypto/pinning.js). ChatController
// installs the IndexedDB-backed one at startup; tests install an in-memory one.
let trust = null;
export function configurePeerTrust(peerTrust) {
  trust = peerTrust;
  chatKeyCache.clear();
}

// Resolves (and caches) the key ring used to encrypt/decrypt messages in a
// Secret Chat, given the current user's own identity key pair. Cloud Chats
// never call this at all.
export function getSecretChatKey(chat, myKeyPair, myUserId) {
  if (chatKeyCache.has(chat.id)) return chatKeyCache.get(chat.id);

  const promise = deriveDirectKey(chat, myKeyPair, myUserId);
  chatKeyCache.set(chat.id, promise);
  // If derivation fails, don't leave a rejected promise cached forever —
  // let the next attempt retry (e.g. once the other user has a public key).
  promise.catch(() => chatKeyCache.delete(chat.id));
  return promise;
}

export function forgetChatKey(chatId) {
  chatKeyCache.delete(chatId);
}

async function deriveDirectKey(chat, myKeyPair, myUserId) {
  const other = chat.participants.find((p) => p.id !== myUserId);
  if (!other || !other.publicKey) {
    throw new Error(`${other ? other.username : 'The other participant'} hasn't opened a Secret Chat before.`);
  }
  if (!trust) throw new Error('Secret Chat key pinning is not configured.');

  // The server SAYS what this contact's key is, but the key we TRUST is the
  // one pinned on this device: the first one we saw, or one the person later
  // accepted. A key the server changes behind our back is never used.
  const { status, record } = await trust.resolve(myUserId, other.id, other.publicKey);

  // One derived key per trusted public key (current first, then older), so
  // messages from before the contact changed device still decrypt.
  const keys = await Promise.all(
    trustedKeys(record).map(async (b64) => deriveSharedAesKey(myKeyPair.privateKey, await importPublicKeyB64(b64)))
  );
  return new KeyRing(keys, {
    sendBlockedReason:
      status === 'changed'
        ? `${other.username}'s safety number changed, so nothing can be sent until you review and accept their new key.`
        : null,
  });
}
