// Safety numbers: a short number two people compare out-of-band (in person,
// on a call) to confirm they hold each other's REAL public keys — not keys
// a compromised server swapped in. Same construction as Signal's numeric
// fingerprints:
//
//   fingerprint(key, id) = SHA-512 iterated 5200 times over (version | key | id),
//                          first 30 bytes, each 5 bytes read as a number mod 100000
//                          -> six groups of five digits (30 digits)
//   safety number        = both people's fingerprints, in sorted order (so both
//                          sides compute the identical 60 digits)
//
// The iteration makes it expensive to grind for a key whose number collides
// with a target; binding the user id stops a key from being passed off as
// someone else's.
const ITERATIONS = 5200;
const VERSION = Uint8Array.of(0, 0);

const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const sha512 = async (bytes) => new Uint8Array(await globalThis.crypto.subtle.digest('SHA-512', bytes));

function b64Bytes(b64) {
  if (typeof b64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new Error('a base64 public key is required');
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

// 30 digits for one person.
export async function fingerprintDigits(publicKeyB64, userId) {
  const key = b64Bytes(publicKeyB64);
  let hash = await sha512(concat(VERSION, key, new TextEncoder().encode(String(userId))));
  for (let i = 0; i < ITERATIONS; i += 1) hash = await sha512(concat(hash, key));

  let digits = '';
  for (let i = 0; i < 6; i += 1) {
    let n = 0;
    for (let j = 0; j < 5; j += 1) n = n * 256 + hash[i * 5 + j]; // 5 bytes -> up to 2^40, exact in a double
    digits += String(n % 100000).padStart(5, '0');
  }
  return digits;
}

// 60 digits, identical on both sides regardless of who is "me".
export async function safetyNumber(myKeyB64, myUserId, theirKeyB64, theirUserId) {
  const parts = await Promise.all([fingerprintDigits(myKeyB64, myUserId), fingerprintDigits(theirKeyB64, theirUserId)]);
  return parts.sort().join('');
}

// "12345 67890 ..." as twelve groups of five, for display.
export function formatSafetyNumber(digits) {
  return digits.match(/.{1,5}/g) || [];
}
