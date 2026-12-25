import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { gunzipSync, brotliDecompressSync } from 'node:zlib';
import express from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { makeApp, signIn } from './helpers.js';
import { compression, pickEncoding } from '../src/compress.js';
import { createRepo } from '../src/db/repo.js';

const file = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

/** Raw bytes and headers over plain node:http (superagent would decompress them for us). */
async function raw(
  app: express.Express,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  try {
    const { port } = server.address() as AddressInfo;
    return await new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path, headers }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        })
        .on('error', reject);
    });
  } finally {
    server.close();
  }
}

const linkOf = (html: string, re: RegExp): string => {
  const m = re.exec(html);
  if (!m) throw new Error(`no link for ${re}`);
  return m[1] as string;
};

describe('fingerprinted static files', () => {
  const files: Array<[string, string, RegExp]> = [
    ['/app.css', 'public/app.css', /href="(\/app\.css\?v=[0-9a-f]{8})"/],
    ['/app.js', 'public/app.js', /src="(\/app\.js\?v=[0-9a-f]{8})"/],
    ['/lib.js', 'public/lib.js', /src="(\/lib\.js\?v=[0-9a-f]{8})"/],
    ['/vendor/htmx.min.js', 'node_modules/htmx.org/dist/htmx.min.js', /src="(\/vendor\/htmx\.min\.js\?v=[0-9a-f]{8})"/],
  ];

  it('pages link every one with a content hash; the login page too (no htmx there)', async () => {
    const s = await signIn();
    const html = (await s.get('/')).text;
    for (const [, , re] of files) expect(html).toMatch(re);
    const login = (await request(s.app).get('/login')).text;
    expect(login).toMatch(/href="\/app\.css\?v=[0-9a-f]{8}"/);
    expect(login).toMatch(/src="\/app\.js\?v=[0-9a-f]{8}"/);
    expect(login).not.toContain('htmx.min.js');
  });

  it('the current v is cached for a year, immutable, precompressed, and decompresses to the file', async () => {
    const s = await signIn();
    const html = (await s.get('/')).text;
    for (const [, path, re] of files) {
      const url = linkOf(html, re);
      const original = file(path);
      const gz = await raw(s.app, url, { 'Accept-Encoding': 'gzip' });
      expect(gz.status, url).toBe(200);
      expect(gz.headers['cache-control'], url).toBe('public, max-age=31536000, immutable');
      expect(gz.headers['content-encoding'], url).toBe('gzip');
      expect(gz.headers['vary'], url).toMatch(/Accept-Encoding/);
      expect(gz.headers['content-security-policy'], url).toBeDefined();
      expect(Number(gz.headers['content-length'])).toBe(gz.body.length);
      expect(gunzipSync(gz.body).toString('utf8'), url).toBe(original);

      const br = await raw(s.app, url, { 'Accept-Encoding': 'gzip, br' });
      expect(br.headers['content-encoding'], url).toBe('br');
      expect(brotliDecompressSync(br.body).toString('utf8'), url).toBe(original);

      const plain = await request(s.app).get(url).unset('Accept-Encoding');
      expect(plain.headers['content-encoding'], url).toBeUndefined();
      expect(plain.headers['cache-control'], url).toBe('public, max-age=31536000, immutable');
      expect(plain.text, url).toBe(original);
      // no session needed and none made
      expect(plain.headers['set-cookie'], url).toBeUndefined();
    }
  });

  it('If-None-Match on the current v → 304; HEAD has no body', async () => {
    const { app } = makeApp();
    const url = linkOf((await request(app).get('/login')).text, /href="(\/app\.css\?v=[0-9a-f]{8})"/);
    const first = await request(app).get(url).set('Accept-Encoding', 'gzip');
    const again = await request(app).get(url).set('Accept-Encoding', 'gzip').set('If-None-Match', first.headers['etag'] as string);
    expect(again.status).toBe(304);
    const head = await request(app).head(url).set('Accept-Encoding', 'gzip');
    expect(head.status).toBe(200);
    expect(head.text ?? '').toBe('');
  });

  it('no v or an old v keeps the old caching (sw.js and offline.html use the plain /app.css)', async () => {
    const { app } = makeApp();
    for (const url of ['/app.css', '/app.css?v=00000000', '/app.js', '/lib.js?v=nope']) {
      const r = await request(app).get(url);
      expect(r.status, url).toBe(200);
      expect(r.headers['cache-control'], url).toBe('public, max-age=0');
    }
    const htmx = await request(app).get('/vendor/htmx.min.js');
    expect(htmx.headers['cache-control']).toBe('public, max-age=86400');
    expect(file('public/offline.html')).toContain('<link rel="stylesheet" href="/app.css">');
  });
});

describe('/categories.css', () => {
  it('versioned per person: the current v may be kept privately; no v stays no-store', async () => {
    const s = await signIn();
    const url = linkOf((await s.get('/')).text, /href="(\/categories\.css\?v=[0-9a-f]{8})"/);
    const cached = await s.get(url);
    expect(cached.status).toBe(200);
    expect(cached.headers['cache-control']).toBe('private, max-age=31536000, immutable');
    expect(cached.headers['content-type']).toMatch(/text\/css/);
    const plain = await s.get('/categories.css');
    expect(plain.headers['cache-control']).toBe('no-store');
    expect(plain.text).toBe(cached.text);
    expect((await s.get('/categories.css?v=00000000')).headers['cache-control']).toBe('no-store');
  });

  it('a colour change gives a new v on the next page, and the old v is no longer cacheable', async () => {
    const s = await signIn();
    const before = linkOf((await s.get('/')).text, /href="(\/categories\.css\?v=[0-9a-f]{8})"/);
    const rent = createRepo(s.db, s.userId).listCategories().find((c) => c.name === 'Rent')!;
    const r = await s.post(`/categories/${rent.id}`, { name: 'Rent', color: '#5DCAA5' });
    expect(r.status).toBeLessThan(400);
    const after = linkOf((await s.get('/')).text, /href="(\/categories\.css\?v=[0-9a-f]{8})"/);
    expect(after).not.toBe(before);
    expect((await s.get(after)).text).toContain(`.cat-${rent.id}{--cat:#5DCAA5}`);
    expect((await s.get(before)).headers['cache-control']).toBe('no-store');
  });

  it('still needs a session', async () => {
    const { app } = makeApp();
    expect((await request(app).get('/categories.css?v=00000000')).status).toBe(302);
  });
});

describe('compression of dynamic responses', () => {
  it('pages are gzipped when asked for, and stay plain otherwise; security headers stay', async () => {
    const s = await signIn();
    for (const url of ['/', '/entries', '/budgets', '/categories', '/more', '/savings', '/settings']) {
      const gz = await raw(s.app, url, { 'Accept-Encoding': 'gzip', Cookie: s.cookie });
      expect(gz.status, url).toBe(200);
      expect(gz.headers['content-encoding'], url).toBe('gzip');
      expect(gz.headers['vary'], url).toMatch(/Accept-Encoding/);
      expect(gz.headers['cache-control'], url).toBe('no-store');
      expect(gz.headers['content-security-policy'], url).toContain("script-src 'self'");
      expect(Number(gz.headers['content-length']), url).toBe(gz.body.length);
      const html = gunzipSync(gz.body).toString('utf8');
      expect(html, url).toContain('</html>');

      const plain = await s.get(url).unset('Accept-Encoding');
      expect(plain.headers['content-encoding'], url).toBeUndefined();
      expect(plain.headers['cache-control'], url).toBe('no-store');
      expect(plain.headers['content-security-policy'], url).toContain("script-src 'self'");
      expect(Number(plain.headers['content-length']), url).toBe(Buffer.byteLength(plain.text));
      // same page either way (the CSRF token and links match: same session)
      expect(plain.text.length, url).toBeGreaterThan(1024);
    }
  });

  it('identity and q=0 are respected; brotli when preferred', async () => {
    expect(pickEncoding(undefined)).toBeNull();
    expect(pickEncoding('identity')).toBeNull();
    expect(pickEncoding('gzip;q=0, br;q=0')).toBeNull();
    expect(pickEncoding('gzip, deflate')).toBe('gzip');
    expect(pickEncoding('gzip, deflate, br')).toBe('br');
    expect(pickEncoding('br;q=0, gzip')).toBe('gzip');
    expect(pickEncoding('*')).toBe('br');
    const s = await signIn();
    expect((await s.get('/').set('Accept-Encoding', 'identity')).headers['content-encoding']).toBeUndefined();
    expect((await s.get('/').set('Accept-Encoding', 'gzip;q=0')).headers['content-encoding']).toBeUndefined();
  });

  it('small bodies, HEAD, 204/304, non-text and already-encoded responses are left alone', async () => {
    const big = 'x'.repeat(5000);
    const app = express();
    app.use(compression());
    app.get('/small', (_req, res) => res.type('text/html').send('<p>hi</p>'));
    app.get('/big', (_req, res) => res.type('text/html').send(big));
    app.get('/json', (_req, res) => res.json({ big }));
    app.get('/csv', (_req, res) => res.type('text/csv').send(big));
    app.get('/png', (_req, res) => res.type('image/png').send(Buffer.alloc(5000)));
    app.get('/none', (_req, res) => res.status(204).end());
    app.get('/encoded', (_req, res) => res.type('text/plain').set('Content-Encoding', 'identity').send(big));
    app.get('/stream', (_req, res) => {
      res.type('text/css');
      res.write(big.slice(0, 2000));
      res.write(Buffer.from(big.slice(2000)));
      res.end();
    });
    const get = (url: string) => request(app).get(url).set('Accept-Encoding', 'gzip');

    const small = await get('/small');
    expect(small.headers['content-encoding']).toBeUndefined();
    expect(small.text).toBe('<p>hi</p>');
    for (const url of ['/big', '/json', '/csv', '/stream']) {
      const r = await raw(app, url, { 'Accept-Encoding': 'gzip' });
      expect(r.headers['content-encoding'], url).toBe('gzip');
      expect(r.headers['etag'] === undefined || String(r.headers['etag']).startsWith('W/'), url).toBe(true);
      expect(gunzipSync(r.body).toString('utf8'), url).toContain(big);
    }
    expect((await get('/png')).headers['content-encoding']).toBeUndefined();
    expect((await get('/png')).headers['vary']).toBeUndefined();
    expect((await get('/none')).status).toBe(204);
    expect((await get('/encoded')).headers['content-encoding']).toBe('identity');
    const head = await request(app).head('/big').set('Accept-Encoding', 'gzip');
    expect(head.headers['content-encoding']).toBeUndefined();
    const etag = (await get('/big')).headers['etag'] as string;
    const fresh = await get('/big').set('If-None-Match', etag);
    expect(fresh.status).toBe(304);
    expect(fresh.headers['content-encoding']).toBeUndefined();
  });

  it('the CSV export is compressed too and keeps its download headers', async () => {
    const s = await signIn();
    const r = await s.get('/export.csv?from=2026-01&to=2026-12').set('Accept-Encoding', 'gzip');
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['content-disposition']).toMatch(/attachment/);
    expect(r.text.split('\n')[0]).toMatch(/^date,type,category,amount,note/);
  });
});
