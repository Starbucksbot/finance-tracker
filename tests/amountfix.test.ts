// Amount parser fixes (2026-12-25): a grouped number can't start with a 0 group ("0,001" is not
// a dime, "000,500" not 500), and for someone using euros a lone "12,345" is refused the way
// "1.234" is for everyone (they write decimals with a comma). One rule on the server and in lib.js.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createAuthRepo, createRepo } from '../src/db/repo.js';
import { MAX_BALANCE_CENTS, parseAmount, parseBalance } from '../src/money.js';
import { loadPage } from './fakedom.js';
import { makeApp, signInAs, USERNAME, PASSWORD } from './helpers.js';

const lib = loadPage(() => {}, true).window.moneyLib as unknown as {
  amountCents(s: string, max?: number, allowZero?: boolean, currency?: string): number | null;
};
const both = (s: string, currency?: string): [number | null, number | null] =>
  [parseAmount(s, currency), lib.amountCents(s, undefined, undefined, currency)];

describe('a grouped number never starts with a 0 group', () => {
  it.each(['0,001', '000,500', '0.001', '0 500', '00,500', '0,500,000', '01,234', '0.123.456', '0,123.45', '0.123,45'])(
    'refuses %j for everyone',
    (s) => {
      for (const c of [undefined, 'USD', 'CAD', 'EUR']) expect(both(s, c), `${s} ${c}`).toEqual([null, null]);
      expect(parseBalance(s)).toBeNull();
      expect(lib.amountCents(s, MAX_BALANCE_CENTS, true)).toBeNull();
    },
  );

  it.each([
    ['0,50', 50],
    ['0.5', 50],
    ['0,05', 5],
    ['0', null],
    ['00,50', 50], // plain digits before the decimal mark, as before
    ['10,500', 1_050_000], // a group of zeros after the first is fine
    ['1,000', 100_000],
    ['1 000,00', 100_000],
  ])('still reads %j as %j (dollars)', (s, cents) => expect(both(s)).toEqual([cents, cents]));

  it('a zero balance can still be typed', () => {
    expect(parseBalance('0')).toBe(0);
    expect(parseBalance('0,00')).toBe(0);
    expect(lib.amountCents('0', MAX_BALANCE_CENTS, true)).toBe(0);
  });
});

describe('euros: a lone comma group is ambiguous', () => {
  it.each(['12,345', '1,234', '€1,234', '1,234 €', '999,999'])('refuses %j for EUR', (s) => {
    expect(both(s, 'EUR')).toEqual([null, null]);
    expect(parseBalance(s, 'EUR')).toBeNull();
    expect(lib.amountCents(s, MAX_BALANCE_CENTS, true, 'EUR')).toBeNull();
  });

  it.each([
    ['12,34', 1234],
    ['12,5', 1250],
    ['1.234,56', 123_456],
    ['1 234,56', 123_456],
    ['1,234.56', 123_456], // both marks: unambiguous
    ['1,234,567', null], // over the entry limit, but read (several groups are not a decimal)
    ['1234', 123_400],
  ])('EUR still reads %j as %j', (s, cents) => expect(both(s, 'EUR')).toEqual([cents, cents]));

  it.each(['USD', 'CAD', undefined])('%s keeps "1,234" as a thousand', (c) => {
    expect(both('1,234', c)).toEqual([123_400, 123_400]);
    expect(both('12,345', c)).toEqual([1_234_500, 1_234_500]);
  });

  it('"1.234" stays refused in every currency', () => {
    for (const c of [undefined, 'USD', 'CAD', 'EUR']) expect(both('1.234', c)).toEqual([null, null]);
  });

  it('server and browser agree on generated inputs in every currency', () => {
    const pieces = ['1', '2', '12', '123', '0', '.', ',', ' ', '$', '€', '00', '45', '999', '1000', '000'];
    let seed = 11;
    const rnd = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let i = 0; i < 5000; i++) {
      const s = Array.from({ length: 1 + rnd(6) }, () => pieces[rnd(pieces.length)]).join('');
      for (const c of ['USD', 'CAD', 'EUR']) {
        expect(lib.amountCents(s, undefined, undefined, c), `${s} ${c}`).toBe(parseAmount(s, c));
        expect(lib.amountCents(s, MAX_BALANCE_CENTS, true, c), `${s} ${c}`).toBe(parseBalance(s, c));
      }
    }
  });
});

describe('routes use the person\'s own currency', () => {
  async function setup(currency: 'USD' | 'EUR') {
    const t = await signInAs(makeApp(), USERNAME, PASSWORD);
    createAuthRepo(t.db).setPreferences(t.userId, { currency, timeZone: 'UTC' });
    const r = createRepo(t.db, t.userId);
    const categoryId = String(r.listCategories().find((c) => c.name === 'Groceries')!.id);
    const today = new Date().toISOString().slice(0, 10);
    const add = (amount: string) => t.post('/entries', { type: 'expense', amount, categoryId, date: today, note: '' });
    return { t, add, categoryId };
  }
  const saved = (t: { db: ReturnType<typeof makeApp>['db'] }) =>
    t.db.prepare('SELECT amount_cents FROM entries ORDER BY id').pluck().all();

  it('a euro user typing "12,345" gets the normal amount error and nothing is saved', async () => {
    const { t, add } = await setup('EUR');
    expect((await add('12,345')).status).toBe(400);
    expect((await add('0,001')).status).toBe(400);
    expect(saved(t)).toEqual([]);
    expect((await add('12,34')).status).toBe(303);
    expect((await add('1.234,50')).status).toBe(303);
    expect(saved(t)).toEqual([1234, 123_450]);
  });

  it('a dollar user typing "12,345" still saves twelve thousand', async () => {
    const { t, add } = await setup('USD');
    expect((await add('12,345')).status).toBe(303);
    expect((await add('000,500')).status).toBe(400);
    expect(saved(t)).toEqual([1_234_500]);
  });

  it('a euro budget limit of "1,234" is refused', async () => {
    const { t, categoryId } = await setup('EUR');
    const month = new Date().toISOString().slice(0, 7);
    const bad = await t.post('/budgets', { categoryId, month, action: 'save', limit: '1,234' });
    expect(bad.status).toBe(400);
    expect(t.db.prepare('SELECT COUNT(*) FROM budgets').pluck().get()).toBe(0);
    const ok = await t.post('/budgets', { categoryId, month, action: 'save', limit: '1234' });
    expect(ok.status).toBeLessThan(400);
    expect(t.db.prepare('SELECT limit_cents FROM budgets').pluck().get()).toBe(123_400);
  });

  it('a euro search for "12,345" is refused, not read as 12,345.00', async () => {
    const { t } = await setup('EUR');
    const res = await t.get('/entries/search?min=12%2C345');
    expect(res.text).toContain('Enter amounts like 12.50.');
  });

  it('every signed-in page tells lib.js the currency', async () => {
    const { t } = await setup('EUR');
    expect((await t.get('/entries/new')).text).toMatch(/<body [^>]*data-currency="EUR"/);
    const usd = await setup('USD');
    expect((await usd.t.get('/')).text).toMatch(/<body [^>]*data-currency="USD"/);
  });

  it('every typed-amount call site passes the currency', () => {
    for (const f of ['budgets', 'debts', 'entries', 'progress', 'recurring', 'savings', 'search']) {
      const src = readFileSync(new URL(`../src/routes/${f}.ts`, import.meta.url), 'utf8');
      // no bare parser handed over or called with the text alone
      expect(src, f).not.toMatch(/moneyField\(parse(Amount|Balance)\b/);
      expect(src, f).not.toMatch(/parse(Amount|Balance)\([^,()]*\)/);
    }
  });
});
