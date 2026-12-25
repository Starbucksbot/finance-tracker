import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import { addVary, encode, pickEncoding } from './compress.js';

/**
 * Fingerprinted static files. Pages link `/app.css?v=<hash>` (from `res.locals.asset`); a
 * request whose v is the current hash is answered from memory, precompressed, and cacheable
 * for a year. Anything else (no v, an old v) falls through to the normal handlers with
 * today's caching, so sw.js and offline.html keep using the plain /app.css.
 */

/** A short content hash: 8 hex characters of SHA-256. */
export const shortHash = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex').slice(0, 8);

export const IMMUTABLE = 'public, max-age=31536000, immutable';

interface Asset {
  file: string;
  type: string;
  mtimeMs: number;
  hash: string;
  plain: Buffer;
  br: Buffer;
  gzip: Buffer;
}

export interface Assets {
  /** '/app.css' → '/app.css?v=1a2b3c4d'; paths that aren't fingerprinted come back unchanged. */
  url(path: string): string;
  /** Serves a request for a fingerprinted path with the current v; everything else → next(). */
  middleware(req: Request, res: Response, next: NextFunction): void;
}

/** Hashed + compressed copies by file, shared by every app in this process (tests make many). */
const loaded = new Map<string, Asset>();

export function loadAssets(rootDir: string, opts: { watch?: boolean } = {}): Assets {
  const files: Record<string, { file: string; type: string }> = {
    '/app.css': { file: join(rootDir, 'public/app.css'), type: 'text/css; charset=utf-8' },
    '/app.js': { file: join(rootDir, 'public/app.js'), type: 'text/javascript; charset=utf-8' },
    '/lib.js': { file: join(rootDir, 'public/lib.js'), type: 'text/javascript; charset=utf-8' },
    '/vendor/htmx.min.js': {
      file: join(rootDir, 'node_modules/htmx.org/dist/htmx.min.js'),
      type: 'text/javascript; charset=utf-8',
    },
  };
  const cache = new Map<string, Asset | null>();

  const read = (path: string): Asset | null => {
    const spec = files[path];
    if (!spec) return null;
    try {
      const mtimeMs = statSync(spec.file).mtimeMs;
      // In production files never change under a running app; in development (watch) a newer
      // file gets a new hash, so an edited app.css shows on the next page without a restart.
      const known = cache.get(path);
      if (known && !opts.watch) return known;
      const same = loaded.get(spec.file);
      if (same && same.mtimeMs === mtimeMs) {
        cache.set(path, same);
        return same;
      }
      const plain = readFileSync(spec.file);
      const asset: Asset = {
        ...spec,
        mtimeMs,
        hash: shortHash(plain),
        plain,
        br: encode(plain, 'br', true),
        gzip: encode(plain, 'gzip', true),
      };
      loaded.set(spec.file, asset);
      cache.set(path, asset);
      return asset;
    } catch {
      cache.set(path, null);
      return null;
    }
  };
  for (const path of Object.keys(files)) read(path); // precompress once at startup

  const current = (path: string): Asset | null => (opts.watch ? read(path) : (cache.get(path) ?? null));

  return {
    url(path) {
      const a = current(path);
      return a ? `${path}?v=${a.hash}` : path;
    },
    middleware(req, res, next) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      const a = Object.hasOwn(files, req.path) ? current(req.path) : null;
      const v = req.query['v'];
      if (!a || typeof v !== 'string' || v !== a.hash) return next();
      const encoding = pickEncoding(req.headers['accept-encoding']);
      const body = encoding === 'br' ? a.br : encoding === 'gzip' ? a.gzip : a.plain;
      const etag = `"${a.hash}${encoding ? `-${encoding}` : ''}"`;
      res.setHeader('Content-Type', a.type);
      res.setHeader('Cache-Control', IMMUTABLE);
      addVary(res, 'Accept-Encoding');
      res.setHeader('ETag', etag);
      const inm = req.headers['if-none-match'];
      if (typeof inm === 'string' && inm.split(',').some((t) => t.trim().replace(/^W\//, '') === etag)) {
        res.status(304).end();
        return;
      }
      if (encoding) res.setHeader('Content-Encoding', encoding);
      res.setHeader('Content-Length', body.length);
      if (req.method === 'HEAD') res.end();
      else res.end(body);
    },
  };
}
