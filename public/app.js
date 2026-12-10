// Show/hide password. No inline scripts allowed by CSP, so this lives here.
document.addEventListener('click', (e) => {
  const btn = e.target instanceof Element ? e.target.closest('[data-toggle-password]') : null;
  if (!btn) return;
  const input = document.getElementById(btn.getAttribute('data-toggle-password'));
  if (!(input instanceof HTMLInputElement)) return;
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  btn.setAttribute('aria-pressed', String(show));
  btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
});
