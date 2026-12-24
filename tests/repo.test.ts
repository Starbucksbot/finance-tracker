import { beforeEach, describe, expect, it } from 'vitest';
import { loadMigrations, openDb, type Db } from '../src/db/index.js';
import { budgetStatus, createRepo, type Repo } from '../src/db/repo.js';
import { addUser } from './helpers.js';

let db: Db;
let repo: Repo;
const cat = (name: string) => repo.listCategories({ includeArchived: true }).find((c) => c.name === name)!;
const add = (date: string, amountCents: number, name: string, note = '') =>
  repo.createEntry({ date, amountCents, categoryId: cat(name).id, note });

beforeEach(() => {
  db = openDb(':memory:');
  repo = createRepo(db, addUser(db, 'me'));
});

describe('db setup', () => {
  it('seeds categories once and sets user_version', () => {
    expect(repo.listCategories()).toHaveLength(10);
    expect(repo.listCategories({ kind: 'income' }).map((c) => c.name)).toEqual(['Other income', 'Salary']);
    expect(db.pragma('user_version', { simple: true })).toBe(loadMigrations().length);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  });
});

describe('totals', () => {
  it('splits income and spending for one month only', () => {
    add('2026-03-01', 300000, 'Salary');
    add('2026-03-15', 120000, 'Rent');
    add('2026-03-31', 5000, 'Groceries');
    add('2026-04-01', 99999, 'Groceries'); // next month
    add('2026-02-28', 88888, 'Groceries'); // previous month
    expect(repo.monthTotals('2026-03')).toEqual({ incomeCents: 300000, spentCents: 125000, netCents: 175000 });
    expect(repo.monthTotals('2025-01')).toEqual({ incomeCents: 0, spentCents: 0, netCents: 0 });
  });
  it('groups spending by category, biggest first, ignoring income', () => {
    add('2026-03-02', 1000, 'Groceries');
    add('2026-03-03', 2500, 'Groceries');
    add('2026-03-04', 9000, 'Rent');
    add('2026-03-05', 500000, 'Salary');
    const s = repo.spendingByCategory('2026-03');
    expect(s.map((x) => [x.name, x.cents])).toEqual([['Rent', 9000], ['Groceries', 3500]]);
  });
  it('12-month series includes zero months', () => {
    add('2026-03-02', 1000, 'Groceries');
    add('2025-04-10', 700, 'Transport');
    add('2025-03-31', 4242, 'Transport'); // outside window
    const s = repo.spendingSeries('2026-03');
    expect(s).toHaveLength(12);
    expect(s[0]).toEqual({ month: '2025-04', cents: 700 });
    expect(s[11]).toEqual({ month: '2026-03', cents: 1000 });
    expect(s.filter((x) => x.cents === 0)).toHaveLength(10);
  });
});

describe('entries', () => {
  it('lists newest first and supports edit/delete', () => {
    const a = add('2026-03-02', 100, 'Groceries', 'a');
    add('2026-03-09', 200, 'Groceries', 'b');
    expect(repo.listEntries('2026-03').map((e) => e.note)).toEqual(['b', 'a']);
    expect(repo.updateEntry(a, { date: '2026-03-20', amountCents: 150, categoryId: cat('Rent').id, note: 'x' })).toBe(true);
    expect(repo.getEntry(a)).toMatchObject({ date: '2026-03-20', amountCents: 150, categoryName: 'Rent' });
    expect(repo.deleteEntryForUndo(a)).toMatchObject({ id: a, amountCents: 150 });
    expect(repo.deleteEntryForUndo(a)).toBeUndefined();
  });
  it('database rejects bad rows', () => {
    const base = { date: '2026-03-02', amountCents: 100, categoryId: cat('Rent').id, note: '' };
    expect(() => repo.createEntry({ ...base, amountCents: 0 })).toThrow();
    expect(() => repo.createEntry({ ...base, amountCents: -5 })).toThrow();
    expect(() => repo.createEntry({ ...base, date: 'tomorrow' })).toThrow();
    expect(() => repo.createEntry({ ...base, categoryId: 9999 })).toThrow();
    expect(() => repo.createEntry({ ...base, note: 'x'.repeat(201) })).toThrow();
  });
});

describe('categories: archive vs delete', () => {
  it('refuses to delete a category with entries; archiving hides it from pickers but keeps history', () => {
    const rent = cat('Rent');
    add('2026-03-01', 1000, 'Rent');
    expect(repo.deleteCategory(rent.id)).toBe('has_entries');
    expect(repo.setArchived(rent.id, true)).toBe(true);
    expect(repo.listCategories().some((c) => c.name === 'Rent')).toBe(false);
    expect(repo.listEntries('2026-03')[0]?.categoryName).toBe('Rent');
  });
  it('deletes an unused category and rejects case-insensitive duplicates', () => {
    const r = repo.createCategory({ name: 'Pets', kind: 'expense', color: '#112233' });
    expect(r.ok).toBe(true);
    expect(repo.createCategory({ name: 'pets', kind: 'expense', color: '#112233' })).toEqual({ ok: false, error: 'duplicate' });
    if (r.ok) expect(repo.deleteCategory(r.id)).toBe('ok');
    expect(repo.deleteCategory(99999)).toBe('not_found');
  });
  it('renames and recolours', () => {
    const id = cat('Other').id;
    expect(repo.updateCategory(id, { name: 'Misc', color: '#abcdef' })).toEqual({ ok: true, id });
    expect(repo.getCategory(id)).toMatchObject({ name: 'Misc', color: '#abcdef' });
    expect(repo.updateCategory(id, { name: 'Rent' })).toEqual({ ok: false, error: 'duplicate' });
  });
});

describe('budgets', () => {
  it('status thresholds: green < 80 %, amber 80–100 %, red > 100 %', () => {
    expect(budgetStatus(79, 100)).toBe('ok');
    expect(budgetStatus(80, 100)).toBe('warn');
    expect(budgetStatus(100, 100)).toBe('warn');
    expect(budgetStatus(101, 100)).toBe('over');
    expect(budgetStatus(5, null)).toBe('none');
  });
  it('reports progress per expense category', () => {
    const g = cat('Groceries').id;
    repo.setBudget(g, '2026-03', 50000);
    repo.setBudget(g, '2026-03', 40000); // upsert
    add('2026-03-02', 36000, 'Groceries');
    add('2026-03-03', 1234, 'Transport');
    const rows = repo.budgetProgress('2026-03');
    expect(rows.every((r) => r.name !== 'Salary')).toBe(true);
    expect(rows.find((r) => r.name === 'Groceries')).toMatchObject({ spentCents: 36000, limitCents: 40000, ratio: 0.9, status: 'warn' });
    expect(rows.find((r) => r.name === 'Transport')).toMatchObject({ spentCents: 1234, limitCents: null, ratio: null, status: 'none' });
    repo.clearBudget(g, '2026-03');
    expect(repo.budgetProgress('2026-03').find((r) => r.name === 'Groceries')?.limitCents).toBeNull();
  });
  it('carries a limit forward from its month; a later row takes over; earlier months have none', () => {
    const g = cat('Groceries').id;
    const lim = (m: string) => repo.budgetProgress(m).find((r) => r.categoryId === g)!;
    expect(repo.setBudget(g, '2026-03', 40000)).toBe(true);
    expect(lim('2026-02')).toMatchObject({ limitCents: null, limitFrom: null, status: 'none' });
    expect(lim('2026-03')).toMatchObject({ limitCents: 40000, limitFrom: '2026-03' });
    expect(lim('2026-11')).toMatchObject({ limitCents: 40000, limitFrom: '2026-03' });
    expect(lim('2027-02')).toMatchObject({ limitCents: 40000, limitFrom: '2026-03' }); // year end
    repo.setBudget(g, '2026-06', 50000);
    expect([lim('2026-05').limitCents, lim('2026-06').limitCents, lim('2030-01').limitCents]).toEqual([40000, 50000, 50000]);
    // status from the carried limit and that month's own spending
    add('2026-08-02', 45000, 'Groceries');
    expect(lim('2026-08')).toMatchObject({ spentCents: 45000, ratio: 0.9, status: 'warn' });
  });

  it('same value as inherited deletes the month row; updates an existing row; NULL rows are tombstones', () => {
    const g = cat('Groceries').id;
    const rows = () => db.prepare('SELECT month, limit_cents AS l FROM budgets ORDER BY month').all();
    repo.setBudget(g, '2026-03', 40000);
    repo.setBudget(g, '2026-05', 40000); // same as in force: nothing stored
    expect(rows()).toEqual([{ month: '2026-03', l: 40000 }]);
    repo.setBudget(g, '2026-05', 30000);
    repo.setBudget(g, '2026-05', 35000); // update
    expect(rows()).toEqual([{ month: '2026-03', l: 40000 }, { month: '2026-05', l: 35000 }]);
    repo.setBudget(g, '2026-05', 40000); // back to the inherited value: row goes
    expect(rows()).toEqual([{ month: '2026-03', l: 40000 }]);
    expect(repo.clearBudget(g, '2026-07')).toBe(true);
    expect(rows()).toEqual([{ month: '2026-03', l: 40000 }, { month: '2026-07', l: null }]);
    const lim = (m: string) => repo.budgetProgress(m).find((r) => r.categoryId === g)!.limitCents;
    expect([lim('2026-06'), lim('2026-07'), lim('2027-07')]).toEqual([40000, null, null]);
    repo.clearBudget(g, '2026-09'); // already none: nothing stored
    expect(rows()).toHaveLength(2);
    repo.clearBudget(g, '2026-03'); // nothing before March: the row simply goes
    expect(rows()).toEqual([{ month: '2026-07', l: null }]);
    expect(lim('2026-04')).toBeNull();
  });

  it('only expense categories the person owns', () => {
    const other = createRepo(db, addUser(db, 'sam'));
    const theirs = other.listCategories().find((c) => c.name === 'Rent')!.id;
    expect(repo.setBudget(theirs, '2026-03', 100)).toBe(false);
    expect(repo.clearBudget(theirs, '2026-03')).toBe(false);
    expect(repo.setRollover(theirs, '2026-03')).toBe(false);
    expect(repo.setBudget(cat('Salary').id, '2026-03', 100)).toBe(false);
    expect(repo.setRollover(cat('Salary').id, '2026-03')).toBe(false);
    expect(repo.setBudget(cat('Rent').id, '2026-13', 100)).toBe(false);
    expect(db.prepare('SELECT COUNT(*) AS n FROM budgets').get()).toEqual({ n: 0 });
    other.setBudget(theirs, '2026-03', 999);
    expect(repo.budgetProgress('2026-03').every((r) => r.limitCents === null)).toBe(true);
    expect(repo.monthBudgetCents('2026-03')).toBe(0);
    expect(other.monthBudgetCents('2026-05')).toBe(999);
  });

  it('archiving ends the standing limit after the given month; earlier months keep it', () => {
    const g = cat('Groceries').id;
    repo.setBudget(g, '2026-03', 40000);
    repo.setBudget(g, '2027-01', 45000); // a later month already set: ended too
    expect(repo.setArchived(g, true, '2026-07')).toBe(true);
    const lim = (m: string) => repo.budgetProgress(m).find((r) => r.categoryId === g)?.limitCents ?? null;
    expect([lim('2026-06'), lim('2026-07'), lim('2027-01')]).toEqual([40000, null, null]);
    expect(repo.budgetProgress('2026-09').some((r) => r.categoryId === g)).toBe(false); // archived, nothing to show
    expect(repo.setArchived(g, false)).toBe(true);
    expect(lim('2026-09')).toBeNull(); // restoring doesn't bring it back
  });

  it('rollover: carries what was left, never what was overspent, from the month it was turned on', () => {
    const g = cat('Groceries').id;
    repo.setBudget(g, '2026-01', 20000);
    add('2026-01-05', 5000, 'Groceries'); // before rollover: no carry from January
    expect(repo.setRollover(g, '2026-02')).toBe(true);
    add('2026-02-05', 16500, 'Groceries'); // $35 left
    add('2026-03-05', 30000, 'Groceries'); // over $235 by $65
    const row = (m: string) => repo.budgetProgress(m).find((r) => r.categoryId === g)!;
    expect(row('2026-02')).toMatchObject({ carryCents: 0, availableCents: 20000, rolloverFrom: '2026-02' });
    expect(row('2026-03')).toMatchObject({ carryCents: 3500, availableCents: 23500, status: 'over' });
    expect(row('2026-04')).toMatchObject({ carryCents: 0, availableCents: 20000 }); // overspending doesn't reduce April
    expect(row('2026-05')).toMatchObject({ carryCents: 20000, availableCents: 40000 }); // nothing spent in April
    expect(repo.monthBudgetCents('2026-05')).toBe(40000);
    // turning it on again keeps the earlier start; a later start is moved earlier
    repo.setRollover(g, '2026-04');
    expect(row('2026-03').rolloverFrom).toBe('2026-02');
    expect(repo.setRollover(g, null)).toBe(true);
    expect(row('2026-05')).toMatchObject({ carryCents: 0, availableCents: 20000, rolloverFrom: null });
    repo.setRollover(g, '2026-04');
    repo.setRollover(g, '2026-03');
    expect(row('2026-05').rolloverFrom).toBe('2026-03');
  });

  it('rollover chain resets after a month with no limit', () => {
    const g = cat('Groceries').id;
    repo.setBudget(g, '2026-01', 10000);
    repo.setRollover(g, '2026-01');
    repo.clearBudget(g, '2026-03');
    repo.setBudget(g, '2026-04', 10000);
    const row = (m: string) => repo.budgetProgress(m).find((r) => r.categoryId === g)!;
    expect(row('2026-02')).toMatchObject({ carryCents: 10000, availableCents: 20000 });
    expect(row('2026-03')).toMatchObject({ limitCents: null, carryCents: 0, availableCents: null });
    expect(row('2026-04')).toMatchObject({ carryCents: 0, availableCents: 10000 });
    expect(row('2026-05')).toMatchObject({ carryCents: 10000, availableCents: 20000 });
  });

  it('the daily allowance uses the carried-forward limit plus rollover', () => {
    repo.setBudget(cat('Groceries').id, '2026-11', 31000);
    repo.setRollover(cat('Groceries').id, '2026-11');
    repo.setBudget(cat('Rent').id, '2026-12', 31000);
    add('2026-11-03', 30000, 'Groceries'); // $10 carried into December
    add('2026-12-01', 1000, 'Groceries');
    const t = repo.dailyAmount('2026-12-02');
    expect(t.monthBudgetCents).toBe(31000 + 1000 + 31000);
    expect(t.daysLeft).toBe(30);
    expect(t.dailyCents).toBe(Math.floor((63000 - 1000) / 30));
  });
  it('deleting a category removes its budgets', () => {
    const r = repo.createCategory({ name: 'Pets', kind: 'expense', color: '#112233' });
    if (!r.ok) throw new Error('setup');
    repo.setBudget(r.id, '2026-03', 100);
    repo.setRollover(r.id, '2026-03');
    repo.deleteCategory(r.id);
    expect(db.prepare('SELECT COUNT(*) AS n FROM budgets').get()).toEqual({ n: 0 });
  });
});
