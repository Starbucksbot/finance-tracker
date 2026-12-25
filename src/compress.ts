import { brotliCompressSync, constants as zc, gzipSync } from 'node:zlib';
import type { NextFunction, Request, Response } from 'express';

/**
 * gzip / brotli for text responses, on node:zlib only (no extra dependency).
 *
 * HTML is compressed too. BREACH-style attacks need an attacker to make the victim's browser
 * send requests that carry the victim's session while reflecting attacker-chosen text next to
 * a secret; the session cookie is SameSite=Strict, so cross-site requests carry no session and
 * there is nothing secret in what they get back.
 */

export type Encoding = 'br' | 'gzip';

/** The encoding to use for this Accept-Encoding header (br preferred), or null for none. */
export function pickEncoding(header: string | undefined): Encoding | null {
  if (!header) return null;
  const q = new Map<string, number>();
  for (const part of header.split(',')) {
    const [rawName, ...params] = part.trim().split(';');
    const name = (rawName ?? '').trim().toLowerCase();
    if (!name) continue;
    let weight = 1;
    for (const p of params) {
      const m = /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(p);
      if (m) weight = Number(m[1]);
    }
    q.set(name, Number.isFinite(weight) ? weight : 0);
  }
  const ok = (name: string): boolean => {
    const v = q.get(name) ?? q.get('*');
    return v !== undefined && v > 0;
  };
  if (ok('br')) return 'br';
  if (ok('gzip')) return 'gzip';
  return null;
}

const COMPRESSIBLE =
  /^(text\/(html|css|csv|plain|javascript)|application\/(json|manifest\+json|javascript)|image\/svg\+xml)\b/i;

export const isCompressibleType = (type: unknown): boolean =>
  typeof type === 'string' && COMPRESSIBLE.test(type);

/** Smaller bodies go out as they are (the headers would cost more than the saving). */
export const MIN_BYTES = 1024;

export function encode(body: Buffer, encoding: Encoding, best = false): Buffer {
  return encoding === 'br'
    ? brotliCompressSync(body, {
        params: {
          [zc.BROTLI_PARAM_QUALITY]: best ? zc.BROTLI_MAX_QUALITY : 4,
          [zc.BROTLI_PARAM_SIZE_HINT]: body.length,
        },
      })
    : gzipSync(body, { level: best ? 9 : 6 });
}

/** Add a token to Vary without duplicating it. */
export function addVary(res: Response, token: string): void {
  const current = res.getHeader('Vary');
  const list = (Array.isArray(current) ? current.join(',') : String(current ?? ''))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.includes('*') || list.some((v) => v.toLowerCase() === token.toLowerCase())) return;
  list.push(token);
  res.setHeader('Vary', list.join(', '));
}

const toBuffer = (chunk: unknown, enc?: BufferEncoding): Buffer =>
  Buffer.isBuffer(chunk) ? chunk : chunk instanceof Uint8Array ? Buffer.from(chunk) : Buffer.from(String(chunk), enc);

/**
 * Compress text responses over MIN_BYTES for clients that accept it. Bodies are buffered (at
 * this app's sizes that's a few hundred KB at most) and compressed in one go with sync zlib.
 * Left alone: HEAD, 204/304/206, responses that already have a Content-Encoding, no-transform,
 * headers already sent, and anything that isn't text.
 */
export function compression() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const encoding = pickEncoding(req.headers['accept-encoding']);
    const origWrite = res.write.bind(res) as (...args: unknown[]) => boolean;
    const origEnd = res.end.bind(res) as (...args: unknown[]) => Response;
    let decided: boolean | null = null; // true = buffer and maybe compress
    const chunks: Buffer[] = [];

    const decide = (): boolean => {
      if (decided !== null) return decided;
      decided = false;
      if (res.headersSent) return false;
      if (!isCompressibleType(res.getHeader('Content-Type'))) return false;
      addVary(res, 'Accept-Encoding'); // the answer depends on it, even when this one is plain
      if (encoding === null || req.method === 'HEAD') return false;
      if (res.statusCode === 204 || res.statusCode === 304 || res.statusCode === 206) return false;
      if (res.getHeader('Content-Encoding') !== undefined || res.getHeader('Content-Range') !== undefined) return false;
      if (/\bno-transform\b/i.test(String(res.getHeader('Cache-Control') ?? ''))) return false;
      decided = true;
      return true;
    };

    res.write = function write(this: Response, chunk: unknown, a?: unknown, b?: unknown): boolean {
      if (!decide()) return origWrite(chunk, a, b);
      const enc = typeof a === 'string' ? (a as BufferEncoding) : undefined;
      const cb = typeof a === 'function' ? a : typeof b === 'function' ? b : undefined;
      if (chunk !== undefined && chunk !== null) chunks.push(toBuffer(chunk, enc));
      if (cb) process.nextTick(cb as () => void);
      return true;
    } as Response['write'];

    res.end = function end(this: Response, chunk?: unknown, a?: unknown, b?: unknown): Response {
      const fn = typeof chunk === 'function' ? chunk : typeof a === 'function' ? a : typeof b === 'function' ? b : undefined;
      const data = typeof chunk === 'function' ? undefined : chunk;
      const enc = typeof a === 'string' ? (a as BufferEncoding) : undefined;
      if (!decide()) return origEnd(chunk, a, b);
      if (data !== undefined && data !== null) chunks.push(toBuffer(data, enc));
      const body = Buffer.concat(chunks);
      if (body.length < MIN_BYTES) {
        res.setHeader('Content-Length', body.length);
        return fn ? origEnd(body, fn) : origEnd(body);
      }
      const out = encode(body, encoding as Encoding);
      res.setHeader('Content-Encoding', encoding as Encoding);
      res.setHeader('Content-Length', out.length);
      res.removeHeader('Accept-Ranges'); // byte ranges of the plain file don't apply to this body
      // Same weak validator for every encoding of the same content (RFC 9110 weak comparison).
      const etag = res.getHeader('ETag');
      if (typeof etag === 'string' && !etag.startsWith('W/')) res.setHeader('ETag', `W/${etag}`);
      return fn ? origEnd(out, fn) : origEnd(out);
    } as Response['end'];

    next();
  };
}
