// The offline page (offline.html): Try again reloads the page that couldn't load, and so does
// coming back online. The CSP forbids inline scripts and handlers, so this is its own file.

(() => {
  'use strict';

  const retry = () => window.location.reload();
  const btn = document.querySelector('[data-retry]');
  if (btn) btn.addEventListener('click', retry);
  window.addEventListener('online', retry);
})();
