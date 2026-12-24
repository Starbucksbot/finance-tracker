// Service worker: shows push notifications and opens the app when one is tapped, and shows a
// static "You're offline" page (offline.html) instead of the browser's error when a page can't
// load. Pages always come from the server: nothing the server sends is ever put in a cache.
// Only the offline page and the few static files it needs are cached, once, at install.

(() => {
  'use strict';

  const ICON = '/icon-192.png';
  // Android draws the status-bar badge from the alpha channel only: a white glyph on transparent.
  const BADGE = '/badge-96.png';

  // Only same-origin paths ("/add", "/progress?x=1"); anything else opens the home page.
  function safePath(value) {
    if (typeof value !== 'string' || value[0] !== '/' || value[1] === '/' || value[1] === '\\') return '/';
    try {
      const url = new URL(value, self.location.origin);
      if (url.origin !== self.location.origin) return '/';
      return url.pathname + url.search + url.hash;
    } catch {
      return '/';
    }
  }

  // Bump the version when offline.html, offline.js or what they need changes: the new worker
  // caches the new copies and activate deletes the old cache.
  const CACHE = 'money-offline-v1';
  const OFFLINE = '/offline.html';
  // No personal data in any of these (static files anyone can load without signing in).
  const OFFLINE_FILES = [OFFLINE, '/offline.js', '/app.css', '/favicon.svg', ICON];

  self.addEventListener('install', (event) => {
    self.skipWaiting();
    event.waitUntil(
      (async () => {
        const cache = await caches.open(CACHE);
        // 'reload': fresh copies from the server, not the browser's HTTP cache
        await cache.addAll(OFFLINE_FILES.map((path) => new Request(path, { cache: 'reload' })));
      })(),
    );
  });

  self.addEventListener('activate', (event) => {
    event.waitUntil(
      (async () => {
        const names = await caches.keys();
        await Promise.all(names.filter((name) => name !== CACHE).map((name) => caches.delete(name)));
        await self.clients.claim();
      })(),
    );
  });

  async function fromCache(path) {
    const cache = await caches.open(CACHE);
    return cache.match(path);
  }

  // Page loads only: straight to the network; when that fails (no connection), the cached
  // offline page. The offline page's own files (CSS, script, icon) are read back from the same
  // cache when the network fails. Every other request — data, htmx, JSON, POSTs — is left to
  // the browser untouched, and nothing is ever written to the cache here.
  self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;
    if (req.mode === 'navigate') {
      event.respondWith(
        fetch(req).catch(async () => (await fromCache(OFFLINE)) || Response.error()),
      );
      return;
    }
    const url = new URL(req.url);
    if (url.origin !== self.location.origin || url.search || !OFFLINE_FILES.includes(url.pathname)) return;
    event.respondWith(fetch(req).catch(async () => (await fromCache(url.pathname)) || Response.error()));
  });

  self.addEventListener('push', (event) => {
    let data;
    try {
      data = event.data ? event.data.json() : {};
    } catch {
      data = {};
    }
    if (!data || typeof data !== 'object') data = {};
    const title = typeof data.title === 'string' && data.title ? data.title : 'Finance';
    const options = {
      body: typeof data.body === 'string' ? data.body : '',
      icon: ICON,
      badge: BADGE,
      data: { url: safePath(data.url) },
    };
    if (typeof data.tag === 'string' && data.tag) options.tag = data.tag;
    event.waitUntil(self.registration.showNotification(title, options));
  });

  // The push service replaced or dropped the subscription: make a new one with the same key.
  // The worker can't tell the server (no session, no CSRF token); the app does on the next
  // signed-in page (app.js), and the server forgets the old endpoint when it reports 404/410.
  self.addEventListener('pushsubscriptionchange', (event) => {
    const old = event.oldSubscription;
    const key = old && old.options ? old.options.applicationServerKey : null;
    if (!key) return;
    event.waitUntil(
      self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }).catch(() => {}),
    );
  });

  self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    const path = safePath(event.notification.data && event.notification.data.url);
    const target = new URL(path, self.location.origin).href;
    event.waitUntil(
      (async () => {
        const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        const same = windows.filter((c) => new URL(c.url).origin === self.location.origin);
        const exact = same.find((c) => c.url === target);
        if (exact) return exact.focus();
        const open = same[0];
        if (open) {
          try {
            const focused = await open.focus();
            const navigated = await focused.navigate(target);
            if (navigated) return navigated;
          } catch {
            // navigate() fails for clients this worker doesn't control; open a new window instead.
          }
        }
        return self.clients.openWindow(path);
      })(),
    );
  });
})();
