// A refund lowers its own category's spending, never below zero, in the same window budgets use
// (per category per month). Refund money beyond what that category spent that month is dropped:
// it never lowers another category's spending and never counts as income.
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/index.js';
import { createRepo, type Repo } from '../src/db/repo.js';
import { addUser } from './helpers.js';

function repo(): Repo {
  const db = openDb(':memory:');
  return createRepo(db, addUser(db, 'me'));
}
const cat = (r: Repo, name: string): number => r.listCategories({ includeArchived: true }).find((c) => c.name === name)!.id;
const spend = (r: Repo, date: string, cents: number, name: string): number =>
  r.createEntry({ date, amountCents: cents, categoryId: cat(r, name), note: '' });
const refund = (r: Repo, date: string, cents: number, name: string): number =>
  r.createEntry({ date, amountCents: cents, categoryId: cat(r, name), note: 'returned', kind: 'refund' });
const outOf = (r: Repo, month: `${number}-${number}`) =>
  Object.fromEntries(r.dailyTotals(month as never).map((d) => [d.date, d.outCents]));

describe('refund clamp is per category per month', () => {
  it("returning last month's TV doesn't wipe out this month's groceries", () => {
    const me = repo();
    spend(me, '2026-11-20', 50_000, 'Shopping'); // the TV
    refund(me, '2026-12-03', 50_000, 'Shopping'); // returned in December
    spend(me, '2026-12-05', 10_000, 'Groceries');
    expect(me.monthTotals('2026-12')).toEqual({ incomeCents: 0, spentCents: 10_000, netCents: -10_000 });
    expect(me.monthTotals('2026-11').spentCents).toBe(50_000);
    expect(me.spendingByCategory('2026-12')).toMatchObject([{ name: 'Groceries', cents: 10_000 }]);
    expect(me.spendingSeries('2026-12', 2)).toEqual([{ month: '2026-11', cents: 50_000 }, { month: '2026-12', cents: 10_000 }]);
    const y = me.yearMonths(2026);
    expect(y[11]).toMatchObject({ spentCents: 10_000, incomeCents: 0, entries: 2 });
    expect(y[10]).toMatchObject({ spentCents: 50_000 });
    // the TV is still November's spending in the year's top categories; the refund doesn't cancel it
    expect(me.spendingByCategoryBetween('2026-01-01', '2026-12-31')).toMatchObject([
      { name: 'Shopping', cents: 50_000 }, { name: 'Groceries', cents: 10_000 },
    ]);
    // Home chart: the refund day shows nothing out, groceries day the full 100
    expect(outOf(me, '2026-12')).toEqual({ '2026-12-03': 0, '2026-12-05': 10_000 });
    // matches budgets
    expect(me.budgetProgress('2026-12').find((b) => b.name === 'Groceries')).toMatchObject({ spentCents: 10_000 });
  });

  it('a same-month refund is fully counted', () => {
    const me = repo();
    spend(me, '2026-12-01', 30_000, 'Shopping');
    spend(me, '2026-12-02', 10_000, 'Groceries');
    refund(me, '2026-12-10', 12_000, 'Shopping');
    expect(me.monthTotals('2026-12').spentCents).toBe(28_000);
    expect(me.spendingSeries('2026-12', 1)).toEqual([{ month: '2026-12', cents: 28_000 }]);
    expect(me.yearMonths(2026)[11]).toMatchObject({ spentCents: 28_000, entries: 3 });
    expect(me.spendingByCategory('2026-12')).toMatchObject([{ name: 'Shopping', cents: 18_000 }, { name: 'Groceries', cents: 10_000 }]);
    expect(outOf(me, '2026-12')).toEqual({ '2026-12-01': 30_000, '2026-12-02': 10_000, '2026-12-10': -12_000 });
  });

  it("an over-refund is capped at that category's month spending; the days add up to the month", () => {
    const me = repo();
    refund(me, '2026-12-01', 5_000, 'Shopping'); // before anything was bought this month
    spend(me, '2026-12-04', 20_000, 'Shopping');
    spend(me, '2026-12-04', 7_000, 'Groceries');
    refund(me, '2026-12-08', 30_000, 'Shopping'); // more than is left in Shopping
    spend(me, '2026-12-09', 4_000, 'Shopping');
    // Shopping: -5,000 + 20,000 - 30,000 + 4,000 = -11,000 → 0; Groceries 7,000
    expect(me.monthTotals('2026-12').spentCents).toBe(7_000);
    expect(me.spendingSeries('2026-12', 1)[0]!.cents).toBe(7_000);
    expect(me.yearMonths(2026)[11]!.spentCents).toBe(7_000);
    const days = outOf(me, '2026-12');
    // running Shopping total, floored at 0: 0, 15,000, 0, 0
    expect(days).toEqual({ '2026-12-01': 0, '2026-12-04': 22_000, '2026-12-08': -15_000, '2026-12-09': 0 });
    expect(Object.values(days).reduce((a, b) => a + b, 0)).toBe(me.monthTotals('2026-12').spentCents);
  });

  it("a refund in one month doesn't lower the next month's spending in the year view either", () => {
    const me = repo();
    spend(me, '2026-03-01', 10_000, 'Shopping');
    refund(me, '2026-04-01', 10_000, 'Shopping');
    spend(me, '2026-04-02', 3_000, 'Groceries');
    expect(me.spendingByCategoryBetween('2026-03-01', '2026-04-30')).toMatchObject([
      { name: 'Shopping', cents: 10_000 }, { name: 'Groceries', cents: 3_000 },
    ]);
    // within one month the refund is counted
    spend(me, '2026-05-01', 10_000, 'Shopping');
    refund(me, '2026-05-02', 4_000, 'Shopping');
    expect(me.spendingByCategoryBetween('2026-05-01', '2026-05-31')).toMatchObject([{ name: 'Shopping', cents: 6_000 }]);
  });
});
