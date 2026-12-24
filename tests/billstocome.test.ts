import { describe, expect, it } from 'vitest';
import { createRepo, type Repo } from '../src/db/repo.js';
import { addUser, makeApp, signInAs } from './helpers.js';

// Thursday 10 December 2026, noon UTC
const NOW = Date.UTC(2026, 11, 10, 12);
const cat = (r: Repo, name: string): number => r.listCategories().find((c) => c.name === name)!.id;
const rule = (r: Repo, name: string, cents: number, note: string, day: number, nextDate: string, cadence: 'monthly' | 'weekly' = 'monthly') => {
  const res = r.createRecurring({ kind: 'expense', amountCents: cents, categoryId: cat(r, name), note, cadence, day, nextDate });
  if (!res.ok) throw new Error('rule not made');
  return res.id;
};

async function setup() {
  const ctx = makeApp({ TZ: 'UTC', CURRENCY: 'USD' }, undefined, () => NOW);
  const samId = addUser(ctx.db, 'sam', 'sam-password-1');
  const me = createRepo(ctx.db, ctx.userId);
  const sam = createRepo(ctx.db, samId);
  return { me, sam, web: await signInAs(ctx, 'me', 'correct horse battery'), samWeb: await signInAs(ctx, 'sam', 'sam-password-1') };
}

/** The text of one category's row on the Budgets page. */
const rowOf = (html: string, id: number): string => {
  const m = new RegExp(`<li class="bitem" id="budget-${id}">([\\s\\S]*?)</li>`).exec(html);
  if (!m) throw new Error(`no row ${id}`);
  return (m[1] as string).replace(/&#39;/g, "'");
};

describe('Budgets: repeating bills still to come', () => {
  it('one bill: the amount, its name and date, and the everyday money left', async () => {
    const { me, web } = await setup();
    me.setBudget(cat(me, 'Utilities'), '2026-12', 30_000);
    rule(me, 'Utilities', 15_000, 'Phone', 28, '2026-12-28');
    const row = rowOf((await web.get('/budgets')).text, cat(me, 'Utilities'));
    expect(row).toContain('$150.00 of it is still to come: Phone on the 28th');
    expect(row).toContain('Everyday money left: $150.00');
    // the same bill Home's daily amount sets aside
    expect(me.dailyAmount('2026-12-10').billsCents).toBe(15_000);
  });

  it('a bill without a note is named by its category', async () => {
    const { me, web } = await setup();
    me.setBudget(cat(me, 'Utilities'), '2026-12', 30_000);
    rule(me, 'Utilities', 4_000, '', 21, '2026-12-21');
    expect(rowOf((await web.get('/budgets')).text, cat(me, 'Utilities'))).toContain('$40.00 of it is still to come: Utilities on the 21st');
  });

  it('several bills: the total and how many; more than what is left says so', async () => {
    const { me, web } = await setup();
    const g = cat(me, 'Groceries');
    me.setBudget(g, '2026-12', 10_000);
    me.createEntry({ date: '2026-12-02', amountCents: 2_000, categoryId: g, note: '' });
    rule(me, 'Groceries', 14_000, 'Veg box', 5, '2026-12-11', 'weekly'); // Fridays: 11th, 18th, 25th
    const row = rowOf((await web.get('/budgets')).text, g);
    expect(row).toContain('$420.00 still to come in 3 bills');
    expect(row).toContain("Bills still to come are more than what's left");
    expect(row).not.toContain('Everyday money left');
  });

  it('a paused rule is left out', async () => {
    const { me, web } = await setup();
    me.setBudget(cat(me, 'Utilities'), '2026-12', 30_000);
    const r = rule(me, 'Utilities', 15_000, 'Phone', 28, '2026-12-28');
    expect(me.setPaused(r, true, '2026-12-10')).toBe(true);
    expect(rowOf((await web.get('/budgets')).text, cat(me, 'Utilities'))).not.toContain('still to come');
  });

  it('a bill already entered this month is spending, not still to come', async () => {
    const { me, web } = await setup();
    const u = cat(me, 'Utilities');
    me.setBudget(u, '2026-12', 30_000);
    rule(me, 'Utilities', 5_000, 'Water', 3, '2026-12-03'); // posted on this request
    rule(me, 'Utilities', 15_000, 'Phone', 28, '2026-12-28');
    const row = rowOf((await web.get('/budgets')).text, u);
    expect(row).toContain('$50.00 spent');
    expect(row).toContain('$150.00 of it is still to come: Phone on the 28th');
    expect(row).toContain('Everyday money left: $100.00');
  });

  it('a category without a limit is unchanged', async () => {
    const { me, web } = await setup();
    rule(me, 'Rent', 120_000, 'Rent', 30, '2026-12-30');
    const row = rowOf((await web.get('/budgets')).text, cat(me, 'Rent'));
    expect(row).not.toContain('still to come');
    expect(row).not.toContain('Everyday money');
  });

  it('other months are unchanged', async () => {
    const { me, web } = await setup();
    me.setBudget(cat(me, 'Utilities'), '2026-11', 30_000);
    rule(me, 'Utilities', 15_000, 'Phone', 28, '2026-12-28');
    for (const m of ['2026-11', '2027-01']) {
      const html = (await web.get(`/budgets?month=${m}`)).text;
      expect(html).not.toContain('still to come');
      expect(html).not.toContain('Everyday money left');
    }
  });

  it('the htmx row fragment shows the line too', async () => {
    const { me, web } = await setup();
    const u = cat(me, 'Utilities');
    me.setBudget(u, '2026-12', 30_000);
    rule(me, 'Utilities', 15_000, 'Phone', 28, '2026-12-28');
    expect((await web.get(`/budgets/${u}/row?month=2026-12`, true)).text).toContain('of it is still to come: Phone on the 28th');
    expect((await web.get(`/budgets/${u}/row?month=2027-01`, true)).text).not.toContain('still to come');
  });

  it("only the person's own rules", async () => {
    const { me, sam, web, samWeb } = await setup();
    me.setBudget(cat(me, 'Utilities'), '2026-12', 30_000);
    sam.setBudget(cat(sam, 'Utilities'), '2026-12', 30_000);
    rule(sam, 'Utilities', 9_900, 'Sam phone', 28, '2026-12-28');
    const mine = (await web.get('/budgets')).text;
    expect(mine).not.toContain('Sam phone');
    expect(mine).not.toContain('still to come');
    expect(me.billsToCome('2026-12').size).toBe(0);
    expect(rowOf((await samWeb.get('/budgets')).text, cat(sam, 'Utilities'))).toContain('$99.00 of it is still to come: Sam phone on the 28th');
  });
});
