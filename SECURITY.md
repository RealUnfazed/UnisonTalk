# Security Policy

## Supported Versions

UnisonTalk doesn't yet follow a formal versioning/release cycle. Security
fixes are applied to the `main` branch — please make sure you're running the
latest commit before reporting an issue.

## Reporting a Vulnerability

**Please don't open a public GitHub issue for security vulnerabilities.**

Instead, report it privately using one of these methods:

1. **Preferred:** open a [private security advisory](https://github.com/RealUnfazed/unisontalk/security/advisories/new) on GitHub.
2. Or contact the maintainer, Alireza Asakareh (RealUnfazed), directly through the contact details on the [GitHub profile](https://github.com/RealUnfazed).

Please include:

- A description of the vulnerability and its potential impact
- Steps to reproduce it (a minimal example is ideal)
- Any suggested fix, if you have one

You should expect an initial response within a few days. Once a fix is
available, it'll be released and you'll be credited in the release notes
unless you'd prefer otherwise.

## Hardening in place

Authentication and sessions: per-account and per-IP login throttling, registration throttling, session regeneration on every sign-in, secure cookies in production, uniform responses for unknown users vs. wrong passwords. Transport/headers: nosniff, framing and referrer policies, HSTS, and a CSP (report-only by default). Uploads: membership-checked, sandboxed, never served with a client-chosen type or extension; socket attachment metadata is validated and rebuilt. Stored files: attachments are encrypted at rest (AES-256-GCM, a key derived from `CLOUD_ENCRYPTION_KEY`, bound to each file's storage key so tampered or swapped files are refused) with either the local or the S3 driver; avatars must match their claimed image type and are stripped of EXIF/GPS metadata. Robustness: wrapped async handlers, a generic 500 that never leaks internals, strict input typing (including socket payloads that aren't objects), escaped search. Account recovery: password-reset links are single-use, expire in an hour, are stored only as hashes, travel in the URL fragment, and are requested through endpoints that answer identically (and equally fast) whether or not an address is registered; changing or resetting a password signs every other device out and closes their sockets; chat messages are rate limited per user. See "Security hardening" in the README for details and configuration.

**Known limits** (tracked for later phases): Secret Chats have no forward secrecy, and unless the two people compare safety numbers they trust the first key the server showed them; blocking is enforced on the server (messaging, search, new chats, group invites, presence in private chats) but can't hide presence/typing from a blocked person who shares a *group* with you, and a refused new chat reveals that a block exists; rate-limit counters are per process unless `REDIS_URL` is set (then they're shared across instances; if Redis goes down they fail OPEN to per-instance counters rather than locking everyone out); the CSP can't drop `style-src 'unsafe-inline'` or the CDN script host until Tailwind moves from the Play CDN to a build step; there is no `CLOUD_ENCRYPTION_KEY` rotation, and losing that key makes message text and attachment files unreadable; there is no account lockout, email verification or two-factor authentication yet; no `package-lock.json` is committed, so installs aren't fully reproducible.

## Scope notes

A few things worth knowing if you're evaluating this project for production use, since it started as a learning/reference implementation:

- **This app has two kinds of conversation with very different guarantees — Cloud Chats and Secret Chats.** See the "Cloud Chats vs. Secret Chats" and "Security model" sections in [README.md](./README.md) before assuming anything about what's protected. Cloud Chats (the default) are encrypted at rest with a server-held key (`CLOUD_ENCRYPTION_KEY` — see `server/utils/fieldCrypto.js`) but fully readable by the running application, same as Slack or Discord — that's expected, not a bug, and it's what makes cross-device sync work with no client-side key. Only Secret Chats are end-to-end encrypted, where the server has no key at all, and that comes with its own disclosed, honest list of limits (no forward secrecy, no safety-number verification, no multi-device sync, no group support). None of this is hidden — it's documented scope.
- **`CLOUD_ENCRYPTION_KEY` must be generated and kept safe before deploying with real data.** It's what makes a MongoDB dump alone insufficient to read Cloud Chat messages — but losing it, or committing it to source control alongside your database backups, defeats the purpose entirely. Keep it in a proper secrets manager for anything beyond local development, and back it up somewhere durable: losing the key makes existing Cloud Chat messages permanently unreadable, with no recovery path.
- For Secret Chats, encryption/decryption happen entirely client-side. The server (`server/`) and MongoDB never have the key for these at all — a database compromise or a subpoena for stored data does not expose Secret Chat contents, regardless of what else is compromised on the server. It also doesn't protect against a **compromised client** (malicious browser extension, XSS, a device someone already has physical access to), which exposes exactly what that user could already read, same as any E2EE app.
- **Secret Chat keys are pinned and can be verified.** A browser remembers the first public key it sees for each contact and blocks sending (and never encrypts to the new key) when the server later presents a different one, until the person reviews and accepts it; 60-digit safety numbers let two people confirm out-of-band that nobody substituted keys — which is the only defence against a malicious server at *first* contact. What this does not give you: forward secrecy (a compromised device key exposes every past message on any copy of the ciphertext), automatic verification, or protection if a client is compromised.
- Session cookies are configured for local development by default (see `.env.example` and `server/app.js`). Review the cookie `secure`/`sameSite` settings and set `ALLOWED_ORIGIN` before deploying publicly.
- Login, registration, SSO, uploads and search are rate limited (see "Hardening in place"); sending chat messages over the socket is not rate limited yet.
- **If Phasetime SSO is configured** (see README's "Phasetime SSO" section — it's optional), `PHASETIME_CLIENT_SECRET` deserves the same care as `SESSION_SECRET`/`CLOUD_ENCRYPTION_KEY`: it's what lets the server exchange an authorization code for an access token, and it never touches the browser. Treat it as a real credential — don't commit it, don't log it, keep it in a proper secrets manager beyond local development. Accounts created via SSO have no local password at all (by design — see `server/controllers/ssoController.js`), so anyone with access to a Phasetime identity that's linked to a UnisonTalk account can sign in as that account; this is the expected trust relationship of using SSO, not a bug, but it does mean the security of a linked account is only as strong as the Phasetime instance it's linked to.
- Attachment *files* are encrypted at rest by the app (see "File storage" in the README) before they reach local disk or S3, and are only served through an authenticated route to members of the chat that contains them. Whoever holds both `CLOUD_ENCRYPTION_KEY` and the storage can still read them, so for production prefer the S3 driver with a restrictive bucket policy, versioning and backups (and optionally `S3_SSE` for a second layer).
