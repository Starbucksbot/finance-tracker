import { readFileSync } from 'node:fs';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { makeApp, signIn } from './helpers.js';

const sw = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

describe('/offline.html', () => {
  it('is served without signing in, with the security headers, and holds no data', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/offline.html');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/html/);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers['content-security-policy']).toContain("script-src 'self'");
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['set-cookie']).toBeUndefined(); // no session made for it
    expect(res.text).toContain("You're offline");
    expect(res.text).toContain("Your money will show again when you're back online.");
    expect(res.text).toMatch(/<button type="button"[^>]*data-retry[^>]*>Try again<\/button>/);
    // static: no amounts, no names, no session bits; nothing inline the CSP would block
    expect(res.text).not.toMatch(/[$€]\s?\d|\d[.,]\d\d\b/);
    expect(res.text).not.toMatch(/csrf|hx-headers|data-today/i);
    expect(res.text).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    expect(res.text).not.toMatch(/\son[a-z]+=|\sstyle=/i);
    expect(res.text).toContain('<link rel="stylesheet" href="/app.css">');
    expect(res.text).toContain('<script src="/offline.js" defer></script>');
  });

  it('its files are served without signing in', async () => {
    const { app } = makeApp();
    for (const path of ['/offline.js', '/app.css', '/favicon.svg', '/icon-192.png']) {
      expect((await request(app).get(path)).status, path).toBe(200);
    }
    const retry = (await request(app).get('/offline.js')).text;
    expect(retry).toContain("querySelector('[data-retry]')");
    expect(retry).toContain('window.location.reload()');
  });

  it('every signed-in page still says no-store (never something a worker could cache)', async () => {
    const me = await signIn();
    expect((await me.get('/')).headers['cache-control']).toBe('no-store');
    expect((await me.get('/push/key')).headers['cache-control']).toBe('no-store');
  });
});

describe('sw.js: offline page', () => {
  it('caches only the static offline files at install, under a versioned name', () => {
    expect(sw).toMatch(/const CACHE = 'money-offline-v\d+';/);
    expect(sw).toContain("const OFFLINE_FILES = [OFFLINE, '/offline.js', '/app.css', '/favicon.svg', ICON];");
    expect(sw).toContain('cache.addAll(OFFLINE_FILES');
    expect(sw).toContain("cache: 'reload'");
    expect(sw).toContain('self.skipWaiting()');
    expect(sw).toContain('self.clients.claim()');
  });

  it('deletes old caches on activate', () => {
    expect(sw).toContain('caches.keys()');
    expect(sw).toContain('.filter((name) => name !== CACHE).map((name) => caches.delete(name))');
  });

  it('answers page loads from the network first, the offline page only when that fails', () => {
    expect(sw.match(/addEventListener\('fetch'/g)).toHaveLength(1);
    expect(sw).toContain("if (req.method !== 'GET') return;");
    expect(sw).toContain("if (req.mode === 'navigate') {");
    expect(sw).toMatch(/fetch\(req\)\.catch\(async \(\) => \(await fromCache\(OFFLINE\)\)/);
    // other requests: only the offline page's own files, same origin, exact path
    expect(sw).toContain('!OFFLINE_FILES.includes(url.pathname)) return;');
  });

  it('never writes a response into a cache', () => {
    expect(sw).not.toMatch(/\.put\(/);
    expect(sw.match(/\.add(All)?\(/g)).toEqual(['.addAll(']);
  });

  it('keeps push working as before', () => {
    expect(sw).toContain("addEventListener('push'");
    expect(sw).toContain("addEventListener('notificationclick'");
    expect(sw).toContain("addEventListener('pushsubscriptionchange'");
  });
});

/**
 * sw.js run for real in a small fake worker: stub `self`, an in-memory `caches` and a `fetch`
 * that works or fails (no connection) as each case needs. Events are dispatched as the browser
 * would; `fire` returns what respondWith got (undefined: left to the browser).
 */
function fakeWorker() {
  const ORIGIN = 'https://money.test';
  const listeners = new Map<string, (e: unknown) => void>();
  const store = new Map<string, Map<string, { from: string; path: string }>>();
  const fetched: string[] = [];
  const net = { online: true };
  const keyOf = (r: unknown): string => (typeof r === 'string' ? r : (r as { url: string }).url);
  const caches = {
    open: async (name: string) => {
      let c = store.get(name);
      if (!c) store.set(name, (c = new Map()));
      const cache = c;
      return {
        addAll: async (reqs: unknown[]) => { for (const r of reqs) cache.set(keyOf(r), { from: 'cache', path: keyOf(r) }); },
        match: async (r: unknown) => cache.get(keyOf(r)),
      };
    },
    keys: async () => [...store.keys()],
    delete: async (name: string) => store.delete(name),
  };
  const fetchFn = async (r: unknown) => {
    fetched.push(keyOf(r));
    if (!net.online) throw new TypeError('Failed to fetch');
    return { from: 'network', path: new URL(keyOf(r), ORIGIN).pathname };
  };
  class FakeRequest { url: string; cache: string; constructor(url: string, init: { cache?: string } = {}) { this.url = url; this.cache = init.cache ?? 'default'; } }
  const claimed = { n: 0 };
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, fn),
    skipWaiting: () => {},
    clients: { claim: async () => { claimed.n++; } },
    registration: {},
  };
  new Function('self', 'caches', 'fetch', 'Request', 'Response', sw)(self, caches, fetchFn, FakeRequest, { error: () => ({ from: 'error' }) });
  async function fire(type: string, request?: { url: string; method?: string; mode?: string }): Promise<unknown> {
    let waited: Promise<unknown> | undefined;
    let responded: Promise<unknown> | undefined;
    const req = request ? { method: 'GET', mode: 'cors', ...request, url: new URL(request.url, ORIGIN).href } : undefined;
    listeners.get(type)?.({ request: req, waitUntil: (p: Promise<unknown>) => { waited = p; }, respondWith: (p: Promise<unknown>) => { responded = p; } });
    await waited;
    return responded === undefined ? undefined : await responded;
  }
  return { store, fetched, net, claimed, fire };
}

describe('sw.js run in a fake worker', () => {
  async function installed() {
    const w = fakeWorker();
    w.store.set('money-offline-v0', new Map()); // an old version's cache
    await w.fire('install');
    await w.fire('activate');
    w.fetched.length = 0;
    return w;
  }

  it('install caches exactly the offline files; activate deletes old caches and takes over', async () => {
    const w = await installed();
    const cacheName = /const CACHE = '([^']+)'/.exec(sw)?.[1] as string;
    expect([...w.store.keys()]).toEqual([cacheName]);
    expect([...w.store.get(cacheName)!.keys()].sort()).toEqual(['/app.css', '/favicon.svg', '/icon-192.png', '/offline.html', '/offline.js']);
    expect(w.claimed.n).toBe(1);
  });

  it('a page load online passes the network response through untouched', async () => {
    const w = await installed();
    expect(await w.fire('fetch', { url: '/budgets?month=2026-03', mode: 'navigate' })).toEqual({ from: 'network', path: '/budgets' });
    expect(w.fetched).toEqual(['https://money.test/budgets?month=2026-03']);
  });

  it('a page load offline gets the cached offline page', async () => {
    const w = await installed();
    w.net.online = false;
    expect(await w.fire('fetch', { url: '/', mode: 'navigate' })).toEqual({ from: 'cache', path: '/offline.html' });
  });

  it('a page load offline before anything was cached is a plain network error', async () => {
    const w = fakeWorker();
    w.net.online = false;
    expect(await w.fire('fetch', { url: '/', mode: 'navigate' })).toEqual({ from: 'error' });
  });

  it('POSTs, htmx and JSON requests are left to the browser, online or not', async () => {
    const w = await installed();
    w.net.online = false;
    expect(await w.fire('fetch', { url: '/entries', method: 'POST', mode: 'navigate' })).toBeUndefined();
    expect(await w.fire('fetch', { url: '/entries?month=2026-03' })).toBeUndefined(); // htmx: not a navigation
    expect(await w.fire('fetch', { url: '/push/key' })).toBeUndefined();
    expect(w.fetched).toEqual([]);
  });

  it("the offline page's files: network first, the cached copy offline; a query string or another site is left alone", async () => {
    const w = await installed();
    expect(await w.fire('fetch', { url: '/app.css' })).toEqual({ from: 'network', path: '/app.css' });
    w.net.online = false;
    expect(await w.fire('fetch', { url: '/app.css' })).toEqual({ from: 'cache', path: '/app.css' });
    expect(await w.fire('fetch', { url: '/offline.js' })).toEqual({ from: 'cache', path: '/offline.js' });
    expect(await w.fire('fetch', { url: '/app.css?x=1' })).toBeUndefined();
    expect(await w.fire('fetch', { url: 'https://elsewhere.test/app.css' })).toBeUndefined();
    expect(await w.fire('fetch', { url: '/app.js' })).toBeUndefined(); // not one of the offline files
  });

  it('nothing fetched is ever written to the cache', async () => {
    const w = await installed();
    const before = JSON.stringify([...w.store].map(([k, v]) => [k, [...v.keys()]]));
    await w.fire('fetch', { url: '/', mode: 'navigate' });
    await w.fire('fetch', { url: '/app.css' });
    expect(JSON.stringify([...w.store].map(([k, v]) => [k, [...v.keys()]]))).toBe(before);
  });
});

describe('app.js: registers the worker on signed-in pages', () => {
  it('registers /sw.js at scope / when the page is a signed-in one', () => {
    const at = js.indexOf("document.body.hasAttribute('data-push-sync')\n  ) {");
    expect(at).toBeGreaterThan(-1);
    expect(js.slice(at, at + 200)).toContain("navigator.serviceWorker.register('/sw.js', { scope: '/' })");
  });

  it('signed-in pages carry the marker; the login page does not', async () => {
    const me = await signIn();
    expect((await me.get('/')).text).toMatch(/<body [^>]*data-push-sync[ >]/);
    expect((await request(me.app).get('/login')).text).not.toContain('data-push-sync');
  });
});
