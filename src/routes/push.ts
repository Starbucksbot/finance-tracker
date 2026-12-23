import express, { Router, type Request } from 'express';
import { rateLimit } from 'express-rate-limit';
import { createPublicKey } from 'node:crypto';
import { z } from 'zod';
import type { Notifier } from '../notifier.js';
import { b64url, isAllowedEndpoint } from '../webpush.js';
import type { RouteCtx } from './ctx.js';

/** Only these routes take JSON, and only this much. */
const json = express.json({ limit: '4kb', type: 'application/json' });

const B64URL = /^[A-Za-z0-9_-]+$/;

/** A real P-256 point (65 bytes, uncompressed) — what the browser gives as p256dh. */
function isP256Point(s: string): boolean {
  const buf = b64url.decode(s);
  if (buf.length !== 65 || buf[0] !== 0x04) return false;
  try {
    createPublicKey({
      format: 'jwk',
      key: { kty: 'EC', crv: 'P-256', x: b64url.encode(buf.subarray(1, 33)), y: b64url.encode(buf.subarray(33)) },
    });
    return true;
  } catch {
    return false;
  }
}

// The endpoint column holds at most 1000 characters; real ones are well under that.
const endpoint = z.string().max(1000).refine(isAllowedEndpoint);

const subscribeSchema = z.object({
  endpoint,
  expirationTime: z.number().nullable().optional(),
  keys: z.object({
    p256dh: z.string().max(200).regex(B64URL).refine(isP256Point),
    auth: z.string().max(100).regex(B64URL).refine((s) => b64url.decode(s).length === 16),
  }),
});

const unsubscribeSchema = z.object({ endpoint });

/** Test pushes per person: each one goes straight to the push service for every device. */
export const TEST_PUSH_LIMIT = 5;
export const TEST_PUSH_WINDOW_MS = 10 * 60 * 1000;

/** The site's own https origin, as the phone reached it (behind Funnel: X-Forwarded-Proto). */
function originOf(req: Request): string | null {
  const host = req.get('host');
  return req.protocol === 'https' && host ? `https://${host}` : null;
}

/**
 * Web Push for the signed-in person's own devices: the public key to subscribe with, saving and
 * removing this browser's subscription, and a test push.
 */
export function pushRouter(ctx: RouteCtx, notifier: Notifier, log: (msg: string) => void): Router {
  const router = Router();
  const { repo } = ctx;

  router.get('/push/key', (_req, res) => {
    res.json({ key: notifier.publicKey() });
  });

  router.post('/push/subscribe', json, (req, res) => {
    const parsed = subscribeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "That push subscription isn't one this app accepts." });
      return;
    }
    const origin = originOf(req);
    if (origin) notifier.recordOrigin(origin);
    repo.savePushSubscription({ endpoint: parsed.data.endpoint, p256dh: parsed.data.keys.p256dh, auth: parsed.data.keys.auth });
    req.session.pushEndpoint = parsed.data.endpoint; // removed again on sign-out
    log(`push: subscribed user=${ctx.userId()} host=${new URL(parsed.data.endpoint).hostname}`);
    res.status(201).json({ ok: true });
  });

  router.post('/push/unsubscribe', json, (req, res) => {
    const parsed = unsubscribeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "That isn't a push subscription." });
      return;
    }
    // Only the person's own subscription is removed; the answer is the same either way.
    repo.removePushSubscription(parsed.data.endpoint);
    if (req.session.pushEndpoint === parsed.data.endpoint) delete req.session.pushEndpoint;
    res.json({ ok: true });
  });

  const testLimiter = rateLimit({
    windowMs: TEST_PUSH_WINDOW_MS,
    limit: TEST_PUSH_LIMIT,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: () => `user:${ctx.userId()}`,
    handler: (_req, res) => {
      res.status(429).json({ error: 'Too many test notifications. Try again in a few minutes.' });
    },
  });

  router.post('/push/test', testLimiter, async (_req, res, next) => {
    try {
      const r = await notifier.sendTest(ctx.userId());
      res.json(r);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
