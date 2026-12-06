import { SOCKET_URL, SOCKET_TRANSPORTS } from './config.js';

// The classic Socket.IO client script (loaded via a plain <script> tag in
// each page, see client/public/*.html) attaches the `io` function to
// `window`. We wrap it here so the rest of the app can `import { connectSocket }`
// like any other module instead of reaching for a global.
export function connectSocket() {
  const socket = window.io(SOCKET_URL || undefined, { withCredentials: true, ...(SOCKET_TRANSPORTS && { transports: SOCKET_TRANSPORTS }) });
  // The server refuses a socket whose session is no longer valid (password
  // changed or reset on another device, account deleted): send the person to
  // log in again instead of leaving a page that silently stopped working.
  socket.on('connect_error', (err) => {
    if (err && err.message === 'unauthorized') window.location.href = '/login.html';
  });
  return socket;
}
