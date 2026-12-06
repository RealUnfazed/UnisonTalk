import { api } from '../api.js';
import { $ } from '../utils/dom.js';

const form = $('#reset-form');
const errorEl = $('#form-error');
const doneEl = $('#form-done');

// The token lives in the URL FRAGMENT (#token=...): browsers never send a
// fragment to any server, so it stays out of access logs and Referer headers.
// Read it once, then wipe it from the address bar and history.
const token = new URLSearchParams(window.location.hash.slice(1)).get('token');
window.history.replaceState(null, '', window.location.pathname);

if (!token) {
  form.classList.add('hidden');
  $('#reset-missing').classList.remove('hidden');
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  errorEl.classList.add('hidden');
  const password = $('#password').value;
  if (password !== $('#confirm').value) {
    errorEl.textContent = "The two passwords don't match.";
    errorEl.classList.remove('hidden');
    return;
  }

  const submitBtn = form.querySelector('button[type="submit"]');
  submitBtn.disabled = true;
  try {
    await api.post('/api/auth/reset', { token, password });
    form.classList.add('hidden');
    doneEl.classList.remove('hidden');
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.classList.remove('hidden');
    submitBtn.disabled = false;
  }
});
