/**
 * Reading form posts: the small helpers every route shares (one copy, so they can't drift).
 * Validation itself is zod, in each route.
 */
import type { Request } from 'express';
import { z } from 'zod';
import { parseRate } from '../money.js';

/** A message per form field ('form' for the whole form). */
export type FieldErrors = Partial<Record<string, string>>;

/** A form value as a string ('' when it's missing or not a string). */
export const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** A repeated form field (urlencoded: one value is a string, several an array), capped at 20. */
export const strs = (v: unknown): string[] => (Array.isArray(v) ? v.slice(0, 20).map(str) : typeof v === 'string' ? [v] : []);

/** The posted form (an empty one when there's no body). */
export const body = (req: Request): Record<string, unknown> => (req.body ?? {}) as Record<string, unknown>;

/**
 * The message for the first zod issue on each field, from `messages` (a field can be looked up
 * under another key with `rename`); 'Check this field.' when there's none.
 */
export function errorsFrom<M extends Record<string, string>>(
  messages: M,
  issues: Array<{ path: PropertyKey[] }>,
  rename: Record<string, keyof M> = {},
): FieldErrors {
  const errors: FieldErrors = {};
  for (const i of issues) {
    const f = String(i.path[0] ?? 'form');
    const key = rename[f] ?? f;
    if (!errors[f]) errors[f] = (messages as Record<PropertyKey, string | undefined>)[key] ?? 'Check this field.';
  }
  return errors;
}

/** A zod field that runs one of the money parsers (src/money.ts); `message` is the issue's text. */
export const moneyField = (parse: (s: string) => number | null, message = 'bad number') =>
  z.string().transform((s, ctx) => {
    const v = parse(s);
    if (v === null) {
      ctx.addIssue({ code: 'custom', message });
      return z.NEVER;
    }
    return v;
  });

/** The same, where an empty field means "none" (null). */
export const optionalMoneyField = (parse: (s: string) => number | null) =>
  z.string().transform((s, ctx): number | null => {
    if (s.trim() === '') return null;
    const v = parse(s);
    if (v === null) {
      ctx.addIssue({ code: 'custom', message: 'bad number' });
      return z.NEVER;
    }
    return v;
  });

/** A yearly rate (APR/APY) in basis points; an empty field means 0 % (no interest). */
export const rateField = z.string().transform((s, ctx) => {
  if (s.trim() === '') return 0;
  const v = parseRate(s);
  if (v === null) {
    ctx.addIssue({ code: 'custom', message: 'bad rate' });
    return z.NEVER;
  }
  return v;
});
