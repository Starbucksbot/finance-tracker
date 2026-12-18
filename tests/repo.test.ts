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
    expect(repo.deleteEntry(a)).toBe(true);
    expect(repo.deleteEntry(a)).toBe(false);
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
  it('copies last month only where missing', () => {
    const g = cat('Groceries').id;
    const r = cat('Rent').id;
    repo.setBudget(g, '2026-02', 100);
    repo.setBudget(r, '2026-02', 200);
    repo.setBudget(r, '2026-03', 999);
    expect(repo.copyBudgetsFromPrevious('2026-03')).toBe(1);
    const rows = repo.budgetProgress('2026-03');
    expect(rows.find((x) => x.name === 'Groceries')?.limitCents).toBe(100);
    expect(rows.find((x) => x.name === 'Rent')?.limitCents).toBe(999);
  });
  it('deleting a category removes its budgets', () => {
    const r = repo.createCategory({ name: 'Pets', kind: 'expense', color: '#112233' });
    if (!r.ok) throw new Error('setup');
    repo.setBudget(r.id, '2026-03', 100);
    repo.deleteCategory(r.id);
    expect(db.prepare('SELECT COUNT(*) AS n FROM budgets').get()).toEqual({ n: 0 });
  });
});
