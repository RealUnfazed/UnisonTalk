// The public base URL of the app, used for links in emails (APP_URL, e.g.
// https://chat.example.com). In development it falls back to localhost.
function appUrl(env = process.env) {
  return (env.APP_URL || `http://localhost:${env.PORT || 3000}`).replace(/\/+$/, '');
}

module.exports = { appUrl };
