import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { UndoEntry } from './db/repo.js';

/** How long an Undo stays good on the server (the toast shows Undo for about 10 s, longer while it is touched or focused). */
export const UNDO_TTL_MS = 10 * 60 * 1000;

const payloadSchema = z.object({
  v: z.literal(1),
  u: z.number().int().positive(),
  x: z.number().int().positive(),
  /** One-time id: the repo records it when the Undo is used, so a token works once. */
  n: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
  e: z.object({
    id: z.number().int().positive(),
    kind: z.enum(['expense', 'income', 'refund', 'deposit', 'withdrawal']),
    date: z.string().max(10),
    amountCents: z.number().int(),
    // null for money added to / taken out of savings (they have an account instead)
    categoryId: z.number().int().positive().nullable(),
    accountId: z.number().int().positive().nullable(),
    note: z.string().max(200),
    recurringId: z.number().int().positive().nullable(),
    // Left out by tokens made before splits existed (they stay good for their 10 minutes).
    splitId: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/).nullable().optional(),
    imported: z.boolean().optional(),
  }),
});

const b64 = (b: Buffer): string => b.toString('base64url');

/** A verified token: the entry to put back, and the one-time id to spend doing it. */
export interface UndoTicket {
  entry: UndoEntry;
  nonce: string;
}

/**
 * Signs a deleted entry so the browser can hand it back for Undo. The token carries the
 * values, the person's id and an expiry, under an HMAC-SHA256 with a key derived from
 * SESSION_SECRET (its own label, so it is never the session cookie's key). A token can't be
 * changed, used after it expires, or used by another account. Each token carries a random
 * one-time id (`n`); restoreEntry records it, so a token can't be used twice — not even after the
 * entry is deleted again.
 */
export function createUndoSigner(secret: string, now: () => number = Date.now) {
  const key = createHmac('sha256', secret).update('finance-undo-v1').digest();
  const mac = (data: string): Buffer => createHmac('sha256', key).update(data).digest();

  return {
    sign(userId: number, entry: UndoEntry): string {
      const data = b64(Buffer.from(JSON.stringify({ v: 1, u: userId, x: now() + UNDO_TTL_MS, n: b64(randomBytes(16)), e: entry })));
      return `${data}.${b64(mac(data))}`;
    },

    /** The entry and its one-time id, or null when the token is malformed, forged, expired or someone else's. */
    verify(token: unknown, userId: number): UndoTicket | null {
      if (typeof token !== 'string' || token.length > 2000) return null;
      const parts = token.split('.');
      if (parts.length !== 2) return null;
      const [data, sig] = parts as [string, string];
      const given = Buffer.from(sig, 'base64url');
      const want = mac(data);
      if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
      let json: unknown;
      try {
        json = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
      } catch {
        return null;
      }
      const p = payloadSchema.safeParse(json);
      if (!p.success || p.data.u !== userId || p.data.x < now()) return null;
      return { entry: p.data.e, nonce: p.data.n };
    },
  };
}

export type UndoSigner = ReturnType<typeof createUndoSigner>;
