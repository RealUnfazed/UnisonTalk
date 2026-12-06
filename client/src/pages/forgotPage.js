import { api } from '../api.js';
import { $ } from '../utils/dom.js';

const form = $('#forgot-form');
const errorEl = $('#form-error');
const doneEl = $('#form-done');

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  errorEl.classList.add('hidden');
  const submitBtn = form.querySelector('button[type="submit"]');
  submitBtn.disabled = true;

  try {
    const result = await api.post('/api/auth/forgot', { email: $('#email').value.trim() });
    // The server answers the same way whether or not the address has an account,
    // and so does this page: it never says which.
    form.classList.add('hidden');
    doneEl.textContent = result.message || 'If an account exists for that address, a reset link is on its way.';
    doneEl.classList.remove('hidden');
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.classList.remove('hidden');
    submitBtn.disabled = false;
  }
});
