// The code-structure refactor (repo split into modules, typed res.locals, one copy of the form
// helpers): nothing may change for routes or people, so these pin the seams down.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Request, Response } from 'express';
import { describe, expect, it } from 'vitest';
import { prefsFor } from '../src/config.js';
import { signedInUser } from '../src/auth.js';
import { openDb } from '../src/db/index.js';
import { createRepo } from '../src/db/repo.js';
import { moneyMethods } from '../src/db/accounts.js';
import { budgetMethods } from '../src/db/budgets.js';
import { categoryMethods } from '../src/db/categories.js';
import { entryMethods } from '../src/db/entries.js';
import { habitMethods } from '../src/db/habits.js';
import { importMethods } from '../src/db/imports.js';
import { pushMethods } from '../src/db/notify.js';
import { recurringMethods } from '../src/db/recurring.js';
import { daysInMonth } from '../src/recurring.js';
import { lastDayOf, monthRange, sqlTime } from '../src/months.js';
import { parseAmount, parseBalance } from '../src/money.js';
import { makeRouteCtx } from '../src/routes/ctx.js';
import { body, errorsFrom, moneyField, optionalMoneyField, rateField, str, strs } from '../src/routes/form.js';
import { addUser } from './helpers.js';

const ROOT = join(import.meta.dirname, '..');
const tsFiles = (dir: string): string[] =>
  readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? tsFiles(join(dir, d.name)) : d.name.endsWith('.ts') ? [join(dir, d.name)] : []);

describe('the data layer split', () => {
  it("createRepo is exactly its modules' methods, none of them defined twice", () => {
    const db = openDb(':memory:');
    const id = addUser(db, 'ann');
    const uid = (): number => id;
    const money = moneyMethods(db, uid);
    const budgets = budgetMethods(db, uid);
    const parts = {
      money,
      imports: importMethods(db, uid),
      categories: categoryMethods(db, uid, budgets),
      entries: entryMethods(db, uid),
      budgets,
      habits: habitMethods(db, uid, money),
      push: pushMethods(db, uid),
      recurring: recurringMethods(db, uid, money),
    };
    const seen = new Map<string, string>();
    for (const [part, methods] of Object.entries(parts)) {
      for (const k of Object.keys(methods)) {
        expect(seen.get(k), `${k} is in both ${seen.get(k)} and ${part}`).toBeUndefined();
        seen.set(k, part);
      }
    }
    expect(Object.keys(createRepo(db, id)).sort()).toEqual([...seen.keys()].sort());
  });

  it('methods that call each other across modules still work (archiving a category ends its budget)', () => {
    const db = openDb(':memory:');
    const repo = createRepo(db, addUser(db, 'ann'));
    const food = repo.listCategories({ kind: 'expense' })[0]!;
    expect(repo.setBudget(food.id, '2026-01', 30000)).toBe(true);
    expect(repo.setArchived(food.id, true, '2026-03')).toBe(true);
    const limit = (m: string) => repo.budgetProgress(m).find((r) => r.categoryId === food.id)?.limitCents ?? null;
    expect(limit('2026-02')).toBe(30000);
    expect(limit('2026-03')).toBeNull();
  });

  it('keeps every SQL statement under src/db/', () => {
    const outside = [...tsFiles('src'), ...tsFiles('tools')]
      .filter((f) => !f.startsWith(join('src', 'db')))
      .filter((f) => /\.prepare\(|\.exec\(\s*['"`]\s*(SELECT|INSERT|UPDATE|DELETE|CREATE)/i.test(readFileSync(join(ROOT, f), 'utf8')));
    // app.ts has the /healthz "SELECT 1" (no data); nothing else reaches the database directly
    expect(outside).toEqual([join('src', 'app.ts')]);
    expect(readFileSync(join(ROOT, 'src/app.ts'), 'utf8').match(/\.prepare\(/g)).toHaveLength(1);
  });
});

describe('form helpers (src/routes/form.ts)', () => {
  it('reads strings, repeated fields and an empty body', () => {
    expect(str('x')).toBe('x');
    expect(str(['x'])).toBe('');
    expect(str(undefined)).toBe('');
    expect(strs('a')).toEqual(['a']);
    expect(strs(['a', 3, 'b'])).toEqual(['a', '', 'b']);
    expect(strs(Array.from({ length: 30 }, () => 'z'))).toHaveLength(20);
    expect(strs(undefined)).toEqual([]);
    expect(body({ body: undefined } as Request)).toEqual({});
    expect(body({ body: { a: '1' } } as unknown as Request)).toEqual({ a: '1' });
  });

  it('errorsFrom keeps the first issue per field, renames lookups and falls back', () => {
    const MSG = { amount: 'Enter an amount.', goalName: 'Keep the name short.' };
    const errors = errorsFrom(MSG, [
      { path: ['amount'] },
      { path: ['amount', 1] },
      { path: ['name'] },
      { path: ['date'] },
      { path: [] },
    ], { name: 'goalName' });
    expect(errors).toEqual({ amount: 'Enter an amount.', name: 'Keep the name short.', date: 'Check this field.', form: 'Check this field.' });
  });

  it('money and rate fields parse like the money parsers and fail with an issue', () => {
    expect(moneyField(parseAmount).parse('12,50')).toBe(1250);
    const bad = moneyField(parseAmount, 'bad amount').safeParse('abc');
    expect(bad.success).toBe(false);
    expect(bad.error?.issues[0]?.message).toBe('bad amount');
    expect(moneyField(parseBalance).safeParse('abc').error?.issues[0]?.message).toBe('bad number');
    expect(optionalMoneyField(parseAmount).parse('  ')).toBeNull();
    expect(optionalMoneyField(parseAmount).parse('3')).toBe(300);
    expect(optionalMoneyField(parseAmount).safeParse('x').success).toBe(false);
    expect(rateField.parse('')).toBe(0);
    expect(rateField.parse('4.5')).toBe(450);
    expect(rateField.safeParse('lots').success).toBe(false);
  });
});

describe('month and time helpers moved into src/months.ts', () => {
  it('lastDayOf matches the old days-in-month version for every month, leap years too', () => {
    for (const m of monthRange('2023-01', '2028-12')) {
      expect(lastDayOf(m)).toBe(`${m}-${String(daysInMonth(m)).padStart(2, '0')}`);
    }
    expect(lastDayOf('2028-02')).toBe('2028-02-29');
  });

  it('sqlTime writes UTC like SQLite, from a Date or from ms', () => {
    const at = Date.UTC(2026, 11, 23, 4, 5, 6, 789);
    expect(sqlTime(at)).toBe('2026-12-23 04:05:06');
    expect(sqlTime(new Date(at))).toBe('2026-12-23 04:05:06');
  });
});

describe('signed-in person and preferences', () => {
  it('prefsFor fills in the server defaults only where nothing was chosen', () => {
    const config = { CURRENCY: 'USD', TZ: 'America/New_York' };
    expect(prefsFor({ currency: null, timeZone: null }, config)).toEqual({ currency: 'USD', timeZone: 'America/New_York' });
    expect(prefsFor({ currency: 'EUR', timeZone: 'Europe/Paris' }, config)).toEqual({ currency: 'EUR', timeZone: 'Europe/Paris' });
  });

  it('signedInUser returns res.locals.user and throws when no one is signed in', () => {
    const user = { id: 1, username: 'ann', displayName: 'Ann', mustChangePassword: false, currency: null, timeZone: null };
    expect(signedInUser({ locals: { user } } as unknown as Response)).toBe(user);
    expect(() => signedInUser({ locals: {} } as unknown as Response)).toThrow('no one is signed in');
  });

  it("ctx.prefs() is the request's own currency and zone (the server's by default)", () => {
    const db = openDb(':memory:');
    const config = { CURRENCY: 'CAD', TZ: 'America/Toronto' } as Parameters<typeof makeRouteCtx>[0];
    const repo = createRepo(db, 1);
    expect(makeRouteCtx(config, repo, Date.now).prefs()).toEqual({ currency: 'CAD', timeZone: 'America/Toronto' });
    const ctx = makeRouteCtx(config, repo, Date.now, () => ({ id: 7, currency: 'EUR', timeZone: 'Europe/Paris' }));
    expect(ctx.prefs()).toEqual({ currency: 'EUR', timeZone: 'Europe/Paris' });
  });
});
