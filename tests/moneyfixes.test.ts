// Money correctness and data rules (review fixes 2026-12-23): bills set aside from the daily
// amount, interest at the rate of its own month (average daily balance), editable savings moves
// with Undo, refunds, imported lines and the streak, hidden accounts and repeating deposits,
// global import pruning, and migration 10.
import Database from 'better-sqlite3';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { loadMigrations, migrate, openDb } from '../src/db/index.js';
import { createAuthRepo, createNotifyRepo, createRepo, type Repo } from '../src/db/repo.js';
import { createNotifier } from '../src/notifier.js';
import { averageDailyBalance, rolloverMonths, savingsInterest } from '../src/plan.js';
import { addUser, makeApp, signInAs } from './helpers.js';

function repos() {
  const db = openDb(':memory:');
  const auth = createAuthRepo(db);
  const mk = (username: string): number => {
    const r = auth.createUser({ username, displayName: username, passwordHash: 'h' });
    if (!r.ok) throw new Error('dup');
    return r.id;
  };
  const meId = mk('me');
  const samId = mk('sam');
  return { db, meId, samId, me: createRepo(db, meId), sam: createRepo(db, samId) };
}

const cat = (r: Repo, name: string): number => r.listCategories({ includeArchived: true }).find((c) => c.name === name)!.id;
const spend = (r: Repo, date: string, cents: number, name = 'Groceries'): number =>
  r.createEntry({ date, amountCents: cents, categoryId: cat(r, name), note: '' });
const refund = (r: Repo, date: string, cents: number, name = 'Groceries'): number =>
  r.createEntry({ date, amountCents: cents, categoryId: cat(r, name), note: 'returned', kind: 'refund' });
function acct(r: Repo, input: Parameters<Repo['createAccount']>[0], today: string): number {
  const res = r.createAccount(input, today);
  if (!res.ok) throw new Error(`createAccount: ${res.error}`);
  return res.id;
}
const interest = (db: Database.Database, id: number): Array<{ date: string; cents: number }> =>
  db.prepare("SELECT date, amount_cents AS cents FROM entries WHERE account_id = ? AND kind = 'interest' ORDER BY date").all(id) as never;

// ---------------------------------------------------------------- daily amount

describe('daily amount: repeating bills are set aside', () => {
  function rentSetup() {
    const h = repos();
    h.me.setBudget(cat(h.me, 'Rent'), '2026-12', 150_000);
    h.me.setBudget(cat(h.me, 'Groceries'), '2026-12', 60_000);
    const rule = h.me.createRecurring({
      kind: 'expense', amountCents: 150_000, categoryId: cat(h.me, 'Rent'), note: 'Rent', cadence: 'monthly', day: 28, nextDate: '2026-12-28',
    });
    if (!rule.ok) throw new Error('rule');
    return h;
  }

  it('rent due on the 28th is not daily money on the 1st', () => {
    const { me } = rentSetup();
    // (2,100 − 1,500 rent) ÷ 31 days = $19.35, not $67.74
    expect(me.dailyAmount('2026-12-01')).toMatchObject({ monthBudgetCents: 60_000, billsCents: 150_000, dailyCents: 1935, leftTodayCents: 1935 });
  });

  it("doesn't swing to a big 'over today' on the day the bill posts", () => {
    const { me } = rentSetup();
    spend(me, '2026-12-10', 40_000);
    expect(me.postRecurring('2026-12-28').posted).toBe(1);
    // (600 − 400) ÷ 4 days = $50; the posted $1,500 rent isn't today's spending
    expect(me.dailyAmount('2026-12-28')).toMatchObject({ billsCents: 150_000, dailyCents: 5000, leftTodayCents: 5000, spentTodayCents: 0 });
  });

  it('a paused rule is not set aside; a bill bigger than its limit only takes the limit', () => {
    const { me } = rentSetup();
    const id = me.listRecurring()[0]!.id;
    me.setPaused(id, true, '2026-12-01');
    expect(me.dailyAmount('2026-12-01')).toMatchObject({ monthBudgetCents: 210_000, billsCents: 0 });
    me.setPaused(id, false, '2026-12-01');
    me.setBudget(cat(me, 'Rent'), '2026-12', 100_000);
    expect(me.dailyAmount('2026-12-01')).toMatchObject({ monthBudgetCents: 60_000, billsCents: 100_000 });
  });

  it('weekly repeats in a budgeted category: every one still due this month is set aside', () => {
    const { me } = repos();
    me.setBudget(cat(me, 'Groceries'), '2026-12', 60_000);
    // a box every Monday: Dec 7, 14, 21, 28
    me.createRecurring({ kind: 'expense', amountCents: 5_000, categoryId: cat(me, 'Groceries'), note: 'Veg box', cadence: 'weekly', day: 1, nextDate: '2026-12-07' });
    expect(me.dailyAmount('2026-12-01')).toMatchObject({ billsCents: 20_000, monthBudgetCents: 40_000 });
    me.postRecurring('2026-12-15'); // two posted, two to come: the same amount set aside
    expect(me.dailyAmount('2026-12-15')).toMatchObject({ billsCents: 20_000, monthBudgetCents: 40_000, spentTodayCents: 0 });
  });

  it('Home says the bills were set aside; only bills budgeted → a hint, not "set budgets"', async () => {
    let t = Date.now();
    const ctx = makeApp({ TZ: 'UTC' }, undefined, () => t);
    const me = await signInAs(ctx, 'me', 'correct horse battery');
    t = Date.parse('2026-12-01T12:00:00Z');
    const repo = createRepo(ctx.db, ctx.userId);
    repo.setBudget(cat(repo, 'Rent'), '2026-12', 150_000);
    repo.createRecurring({ kind: 'expense', amountCents: 150_000, categoryId: cat(repo, 'Rent'), note: 'Rent', cadence: 'monthly', day: 28, nextDate: '2026-12-28' });
    let html = (await me.get('/')).text;
    expect(html).toContain('Your limits are all repeating bills');
    repo.setBudget(cat(repo, 'Groceries'), '2026-12', 60_000);
    html = (await me.get('/')).text;
    expect(html).toContain('<strong class="pace-big">$19.35</strong>');
    expect(html).toContain('$19.35 a day for the 31 days left · $1,500.00 of repeating bills set aside · nothing spent today');
  });
});

// ---------------------------------------------------------------- interest

describe('savings interest', () => {
  it('a back-dated change after a rate cut keeps the old rate for the months it applied to', () => {
    const { db, me } = repos();
    const id = acct(me, { name: 'HYSA', kind: 'savings', openingCents: 1_000_000, aprBp: 450 }, '2026-06-10');
    me.getAccount(id, '2026-12-23'); // Jul–Dec added at 4.50 %
    const before = interest(db, id);
    expect(before.map((r) => r.date)).toEqual(['2026-07-01', '2026-08-01', '2026-09-01', '2026-10-01', '2026-11-01', '2026-12-01']);
    // the bank cut the rate: counts from the next 1st
    expect(me.updateAccount(id, { aprBp: 300 }).ok).toBe(true);
    // a forgotten $1 from June
    expect(me.recordDeposit({ accountId: id, amountCents: 100, date: '2026-06-15' }, '2026-12-23').ok).toBe(true);
    const after = interest(db, id);
    expect(after.map((r) => r.date)).toEqual(before.map((r) => r.date));
    after.forEach((r, i) => {
      expect(r.cents).toBeGreaterThanOrEqual(before[i]!.cents); // still 4.50 %, on $1 more
      expect(r.cents - before[i]!.cents).toBeLessThanOrEqual(1);
    });
    // January is the first month at 3.00 %
    const dec = me.getAccount(id, '2026-12-31')!.balanceCents;
    me.accrueInterest('2027-01-02');
    expect(interest(db, id).at(-1)).toEqual({ date: '2027-01-01', cents: savingsInterest(dec, 300) });
  });

  it('months that earned nothing before are worked out again when a back-dated deposit lands in them', () => {
    const { db, me } = repos();
    const id = acct(me, { name: 'S', kind: 'savings', openingCents: 0, aprBp: 450 }, '2026-10-01');
    me.recordDeposit({ accountId: id, amountCents: 10_000, date: '2026-11-10' }, '2026-11-10');
    me.accrueInterest('2026-12-23');
    expect(interest(db, id).map((r) => r.date)).toEqual(['2026-12-01']); // Nov 1 had nothing to pay on
    me.recordDeposit({ accountId: id, amountCents: 1_000_000, date: '2026-10-15' }, '2026-12-23');
    const rows = interest(db, id);
    expect(rows.map((r) => r.date)).toEqual(['2026-11-01', '2026-12-01']);
    // October: $10,000 for 17 of 31 days
    expect(rows[0]!.cents).toBe(savingsInterest(averageDailyBalance(0, [{ day: 15, cents: 1_000_000 }], 31), 450));
  });

  it('money added on the 31st earns one day, not a month (average daily balance)', () => {
    const { db, me } = repos();
    const id = acct(me, { name: 'S', kind: 'savings', openingCents: 0, aprBp: 450 }, '2026-12-01');
    me.recordDeposit({ accountId: id, amountCents: 1_000_000, date: '2026-12-31' }, '2026-12-31');
    me.accrueInterest('2027-01-01');
    const jan = interest(db, id)[0]!;
    expect(jan.cents).toBe(savingsInterest(Math.floor(1_000_000 / 31), 450));
    expect(jan.cents).toBeLessThan(200); // about a day's worth, not $36.75
    // and emptying it on the 31st still pays for the 30 days it was full
    const full = acct(me, { name: 'Full', kind: 'savings', openingCents: 1_000_000, aprBp: 450 }, '2026-12-01');
    me.recordWithdrawal({ accountId: full, amountCents: 1_000_000, date: '2026-12-31' }, '2026-12-31');
    me.accrueInterest('2027-01-01');
    expect(interest(db, full)[0]!.cents).toBe(savingsInterest(Math.floor((1_000_000 * 30) / 31), 450));
  });

  it('averageDailyBalance counts each change from its own day', () => {
    expect(averageDailyBalance(3100, [], 31)).toBe(3100);
    expect(averageDailyBalance(0, [{ day: 1, cents: 3100 }], 31)).toBe(3100);
    expect(averageDailyBalance(0, [{ day: 31, cents: 3100 }], 31)).toBe(100);
    expect(averageDailyBalance(3000, [{ day: 16, cents: -3000 }], 30)).toBe(1500);
  });
});

// ---------------------------------------------------------------- savings moves

describe('savings: correcting or deleting money added / taken out', () => {
  const T = '2026-03-20';

  it('a deposit can be corrected; the account never goes below zero on a later day', () => {
    const { me } = repos();
    const id = acct(me, { name: 'S', kind: 'savings', openingCents: 0 }, '2026-03-01');
    const dep = me.recordDeposit({ accountId: id, amountCents: 100_000, date: '2026-03-01' }, T);
    if (!dep.ok) throw new Error('dep');
    expect(me.recordWithdrawal({ accountId: id, amountCents: 8_000, date: '2026-03-10' }, T).ok).toBe(true);
    // typed $1,000 instead of $100: fixed
    expect(me.updateMove(dep.id, { amountCents: 10_000, date: '2026-03-01', note: 'fixed' }, T)).toEqual({ ok: true, id: dep.id });
    expect(me.getAccount(id, T)!.balanceCents).toBe(2_000);
    expect(me.getMove(dep.id)).toMatchObject({ amountCents: 10_000, note: 'fixed' });
    // less than the later withdrawal needs: refused, nothing changes
    expect(me.updateMove(dep.id, { amountCents: 5_000, date: '2026-03-01', note: '' }, T)).toEqual({ ok: false, error: 'more_than_balance' });
    // moved after the withdrawal: refused too (the 10th would be below zero)
    expect(me.updateMove(dep.id, { amountCents: 10_000, date: '2026-03-12', note: '' }, T)).toEqual({ ok: false, error: 'more_than_balance' });
    expect(me.getMove(dep.id)).toMatchObject({ amountCents: 10_000, date: '2026-03-01' });
    // the saved-this-month totals follow the fix (no balance-fix workaround needed)
    expect(me.savingsOverview(T).addedThisMonthCents).toBe(2_000);
    expect(me.yearMonths(2026)[2]!.savedCents).toBe(2_000);
  });

  it('delete with Undo; a deposit later withdrawals need cannot be deleted', () => {
    const { me, sam } = repos();
    const id = acct(me, { name: 'S', kind: 'savings', openingCents: 0 }, '2026-03-01');
    const dep = me.recordDeposit({ accountId: id, amountCents: 10_000, date: '2026-03-01' }, T);
    const wd = me.recordWithdrawal({ accountId: id, amountCents: 8_000, date: '2026-03-10' }, T);
    if (!dep.ok || !wd.ok) throw new Error('moves');
    expect(me.deleteMoveForUndo(dep.id, T)).toEqual({ ok: false, error: 'more_than_balance' });
    expect(me.getMove(dep.id)).toBeDefined();
    // someone else's: not found
    expect(sam.deleteMoveForUndo(wd.id, T)).toEqual({ ok: false, error: 'not_found' });
    expect(sam.updateMove(wd.id, { amountCents: 1, date: T, note: '' }, T)).toEqual({ ok: false, error: 'not_found' });
    const gone = me.deleteMoveForUndo(wd.id, T);
    if (!gone.ok) throw new Error('delete');
    expect(gone.entry).toMatchObject({ kind: 'withdrawal', accountId: id, amountCents: 8_000, categoryId: null });
    expect(me.getAccount(id, T)!.balanceCents).toBe(10_000);
    expect(sam.restoreMove(gone.entry, 'n'.repeat(22), T)).toBe(false); // not Sam's account
    expect(me.restoreMove(gone.entry, 'n'.repeat(22), T)).toBe(true);
    expect(me.restoreMove(gone.entry, 'n'.repeat(22), T)).toBe(false); // a token works once
    expect(me.getAccount(id, T)!.balanceCents).toBe(2_000);
    expect(me.getMove(wd.id)).toMatchObject({ kind: 'withdrawal', amountCents: 8_000 });
  });

  it('interest after a deleted or corrected deposit is worked out again', () => {
    const { db, me } = repos();
    const id = acct(me, { name: 'S', kind: 'savings', openingCents: 1_000_000, aprBp: 400 }, '2026-01-01');
    me.accrueInterest(T);
    const plain = interest(db, id);
    const dep = me.recordDeposit({ accountId: id, amountCents: 1_000_000, date: '2026-01-05' }, T);
    if (!dep.ok) throw new Error('dep');
    expect(interest(db, id)[0]!.cents).toBeGreaterThan(plain[0]!.cents * 1.8);
    const gone = me.deleteMoveForUndo(dep.id, T);
    expect(gone.ok).toBe(true);
    expect(interest(db, id)).toEqual(plain);
    if (gone.ok) expect(me.restoreMove(gone.entry, 'u'.repeat(22), T)).toBe(true);
    expect(interest(db, id)[0]!.cents).toBeGreaterThan(plain[0]!.cents * 1.8);
  });

  it('pages: history rows open an edit sheet; delete gives a toast with Undo that puts it back', async () => {
    const ctx = makeApp({ TZ: 'UTC' }, undefined, () => Date.parse('2026-03-20T12:00:00Z'));
    addUser(ctx.db, 'sam', 'sam-password-1', 'Sam');
    const me = await signInAs(ctx, 'me', 'correct horse battery');
    const sam = await signInAs(ctx, 'sam', 'sam-password-1');
    const repo = createRepo(ctx.db, ctx.userId);
    const id = acct(repo, { name: 'Rainy day', kind: 'savings', openingCents: 0 }, '2026-03-01');
    const dep = repo.recordDeposit({ accountId: id, amountCents: 100_000, date: '2026-03-02', note: 'Paycheck' }, T);
    if (!dep.ok) throw new Error('dep');
    const sheet = (await me.get(`/savings/accounts/${id}`, true)).text;
    expect(sheet).toContain(`href="/savings/moves/${dep.id}/edit"`);
    const form = (await me.get(`/savings/moves/${dep.id}/edit`, true)).text;
    expect(form).toContain('value="1000.00"');
    expect(form).toContain(`hx-post="/savings/moves/${dep.id}/delete"`);
    expect(form).not.toContain('name="repeat"');
    // fix the amount
    expect((await me.post(`/savings/moves/${dep.id}`, { amount: '100', date: '2026-03-02', note: 'Paycheck' })).status).toBe(303);
    expect(repo.getAccount(id, T)!.balanceCents).toBe(10_000);
    expect((await me.post(`/savings/moves/${dep.id}`, { amount: 'abc', date: '2026-03-02', note: '' }, true)).status).toBe(400);
    // Sam can't see or touch it
    expect((await sam.get(`/savings/moves/${dep.id}/edit`)).status).toBe(404);
    expect((await sam.post(`/savings/moves/${dep.id}/delete`, {}, true)).status).toBe(404);
    // delete (htmx): the Savings view comes back with an Undo toast
    const del = await me.post(`/savings/moves/${dep.id}/delete`, {}, true);
    expect(del.status).toBe(200);
    expect(del.headers['hx-retarget']).toBe('#savings-view');
    expect(del.text).toContain('action="/savings/moves/undo"');
    expect(repo.getMove(dep.id)).toBeUndefined();
    const token = /name="token" value="([^"]+)"/.exec(del.text)![1]!;
    expect((await sam.post('/savings/moves/undo', { token }, true)).status).toBe(400); // not Sam's token
    const back = await me.post('/savings/moves/undo', { token }, true);
    expect(back.status).toBe(200);
    expect(back.text).toContain('Restored · $100.00');
    expect(repo.getMove(dep.id)).toMatchObject({ amountCents: 10_000, note: 'Paycheck' });
    expect((await me.post('/savings/moves/undo', { token }, true)).status).toBe(400); // once only
    // without JavaScript, delete asks first
    expect((await me.get(`/savings/moves/${dep.id}/delete`)).text).toContain("This can't be undone.");
  });
});

// ---------------------------------------------------------------- refunds

describe('refunds', () => {
  it('lower the category spending, totals, budgets and bars; never count as income', () => {
    const { me } = repos();
    me.setBudget(cat(me, 'Groceries'), '2026-12', 31_000);
    spend(me, '2026-12-01', 5_000);
    refund(me, '2026-12-03', 2_000);
    expect(me.monthTotals('2026-12')).toEqual({ incomeCents: 0, spentCents: 3_000, netCents: -3_000 });
    expect(me.spendingByCategory('2026-12')).toMatchObject([{ name: 'Groceries', cents: 3_000 }]);
    expect(me.spendingSeries('2026-12', 1)).toEqual([{ month: '2026-12', cents: 3_000 }]);
    expect(me.budgetProgress('2026-12').find((r) => r.name === 'Groceries')).toMatchObject({ spentCents: 3_000 });
    // 310 − 30 spent before the 22nd ÷ 10 days
    expect(me.dailyAmount('2026-12-22')).toMatchObject({ dailyCents: 2_800 });
    expect(me.yearMonths(2026)[11]).toMatchObject({ spentCents: 3_000, incomeCents: 0, entries: 2 });
    expect(me.spendingByCategoryBetween('2026-01-01', '2026-12-31')).toMatchObject([{ name: 'Groceries', cents: 3_000 }]);
    expect(me.searchSummary({ text: '', kind: null, categoryIds: [], minCents: null, maxCents: null, from: null, to: null }))
      .toEqual({ count: 2, spentCents: 3_000, incomeCents: 0 });
    expect(me.searchEntries({ text: '', kind: 'refund', categoryIds: [], minCents: null, maxCents: null, from: null, to: null }, 10))
      .toMatchObject([{ categoryKind: 'refund', amountCents: 2_000 }]);
    // a refund bigger than the month's spending never makes spending negative
    refund(me, '2026-12-04', 9_000);
    expect(me.monthTotals('2026-12').spentCents).toBe(0);
    expect(me.spendingByCategory('2026-12')).toEqual([]);
    expect(me.budgetProgress('2026-12').find((r) => r.name === 'Groceries')).toMatchObject({ spentCents: 0, status: 'ok' });
  });

  it('only with a spending category, and owner-checked', () => {
    const { me, sam } = repos();
    expect(() => refund(me, '2026-12-01', 100, 'Salary')).toThrow();
    expect(() => me.createEntry({ date: '2026-12-01', amountCents: 100, categoryId: cat(sam, 'Groceries'), note: '', kind: 'refund' })).toThrow();
    const id = refund(me, '2026-12-01', 100);
    expect(me.getEntry(id)).toMatchObject({ categoryKind: 'refund', categoryName: 'Groceries' });
    expect(me.updateEntry(id, { date: '2026-12-02', amountCents: 200, categoryId: cat(me, 'Salary'), note: '', kind: 'refund' })).toBe(false);
    expect(me.updateEntry(id, { date: '2026-12-02', amountCents: 200, categoryId: cat(me, 'Shopping'), note: '', kind: 'refund' })).toBe(true);
    expect(me.getEntry(id)).toMatchObject({ categoryKind: 'refund', categoryName: 'Shopping', amountCents: 200 });
  });

  it('a refund lowers a weekly challenge on that category', () => {
    const { me } = repos();
    const r = me.createChallenge({ kind: 'under_amount', categoryId: cat(me, 'Eating out'), target: 5_000 }, '2026-12-21');
    if (!r.ok) throw new Error('challenge');
    spend(me, '2026-12-21', 7_000, 'Eating out');
    refund(me, '2026-12-22', 3_000, 'Eating out');
    expect(me.getChallenge(r.id, '2026-12-22')!.progress.done).toBe(4_000);
  });

  it('entry form: Refund next to Expense and Income; saved, edited, deleted and undone as a refund', async () => {
    let t = Date.now();
    const ctx = makeApp({ TZ: 'UTC' }, undefined, () => t);
    const me = await signInAs(ctx, 'me', 'correct horse battery');
    t = Date.parse('2026-12-22T12:00:00Z');
    const repo = createRepo(ctx.db, ctx.userId);
    const form = (await me.get('/add')).text;
    expect(form).toContain('name="type" value="refund"');
    expect(form).toContain('lowers that category');
    const g = String(cat(repo, 'Groceries'));
    expect((await me.post('/entries', { type: 'refund', amount: '12.50', date: '2026-12-22', categoryId: g, note: 'Eggs', repeat: 'never' })).status).toBe(303);
    const e = repo.listEntries('2026-12')[0]!;
    expect(e).toMatchObject({ categoryKind: 'refund', amountCents: 1250 });
    // an income category, a repeat or a split: 400
    let res = await me.post('/entries', { type: 'refund', amount: '1', date: '2026-12-22', categoryId: String(cat(repo, 'Salary')), note: '', repeat: 'never' });
    expect(res.status).toBe(400);
    expect(res.text).toContain('A refund goes back to a spending category.');
    res = await me.post('/entries', { type: 'refund', amount: '1', date: '2026-12-22', categoryId: g, note: '', repeat: 'monthly' });
    expect(res.status).toBe(400);
    expect(res.text).toContain("A refund can&#39;t repeat.");
    const splitBody = new URLSearchParams({ _csrf: me.token, type: 'refund', amount: '2', date: '2026-12-22', note: '', repeat: 'never', split: '1' });
    for (const c of [g, String(cat(repo, 'Shopping'))]) splitBody.append('partCat', c);
    for (const a of ['1', '1']) splitBody.append('partAmount', a);
    res = await request(ctx.app).post('/entries').set('Cookie', me.cookie).type('form').send(splitBody.toString());
    expect(res.status).toBe(400);
    expect(res.text).toContain('A refund can&#39;t be split.');
    expect(repo.listEntries('2026-12')).toHaveLength(1);
    expect(repo.listRecurring()).toEqual([]);
    // the list shows it as money back; editing keeps it a refund
    const list = (await me.get('/entries?month=2026-12')).text;
    expect(list).toContain('<span class="split-tag">Refund</span>');
    expect(list).toContain('+$12.50');
    expect((await me.get(`/entries/${e.id}/edit`)).text).toMatch(/value="refund" checked/);
    expect((await me.post(`/entries/${e.id}`, { type: 'refund', amount: '15', date: '2026-12-22', categoryId: g, note: 'Eggs' })).status).toBe(303);
    expect(repo.getEntry(e.id)).toMatchObject({ categoryKind: 'refund', amountCents: 1500 });
    // delete + Undo brings back a refund
    const del = await me.post(`/entries/${e.id}/delete`, { back: '/' }, true);
    const token = /name="token" value="([^"]+)"/.exec(del.text)![1]!;
    expect((await me.post('/entries/undo', { token, back: '/' }, true)).status).toBe(200);
    expect(repo.getEntry(e.id)).toMatchObject({ categoryKind: 'refund', amountCents: 1500 });
    // Home: spent is spending less refunds
    spend(repo, '2026-12-20', 5_000);
    expect((await me.get('/')).text).toContain('$35.00');
    // the search filter
    expect((await me.get('/entries/search?kind=refund')).text).toContain('Eggs');
  });
});

// ---------------------------------------------------------------- streak and imports

describe('activity: imported lines', () => {
  it("don't count for the streak or a log-every-day challenge; hand-made ones still do", () => {
    const { db, me, meId } = repos();
    spend(me, '2026-12-21', 100);
    db.prepare(
      `INSERT INTO entries (user_id, kind, date, amount_cents, category_id, note, imported)
       VALUES (?, 'expense', '2026-12-22', 100, ?, 'from the bank', 1)`,
    ).run(meId, cat(me, 'Groceries'));
    expect(me.activityDates('2026-12-22')).toEqual(['2026-12-21']);
    expect(me.isActivityDay('2026-12-22')).toBe(false);
    // its Undo keeps it imported
    const id = db.prepare("SELECT id FROM entries WHERE note = 'from the bank'").pluck().get() as number;
    const gone = me.deleteEntryForUndo(id)!;
    expect(gone.imported).toBe(true);
    expect(me.restoreEntry(gone, 'i'.repeat(22))).toBe(true);
    expect(me.isActivityDay('2026-12-22')).toBe(false);
  });
});

// ---------------------------------------------------------------- hidden accounts

describe('hiding a savings account with a repeating deposit', () => {
  it('pauses the rule, says so on Repeating, and offers no Resume until it is shown again', async () => {
    const ctx = makeApp({ TZ: 'UTC' }, undefined, () => Date.parse('2026-03-20T12:00:00Z'));
    const me = await signInAs(ctx, 'me', 'correct horse battery');
    const repo = createRepo(ctx.db, ctx.userId);
    const id = acct(repo, { name: 'Rainy day', kind: 'savings', openingCents: 0 }, '2026-03-01');
    repo.recordDeposit({ accountId: id, amountCents: 100, date: '2026-03-01' }, '2026-03-20');
    const rule = repo.createRecurring({ kind: 'deposit', accountId: id, amountCents: 5_000, note: '', cadence: 'monthly', day: 1, nextDate: '2026-04-01' });
    if (!rule.ok) throw new Error('rule');
    expect((await me.get(`/savings/accounts/${id}`, true)).text).toContain('It also pauses its repeating deposit');
    expect((await me.post(`/savings/accounts/${id}/archive`, {})).status).toBe(303);
    expect(repo.getRecurring(rule.id)).toMatchObject({ paused: true, accountArchived: true });
    const page = (await me.get('/recurring')).text;
    expect(page).toContain('Paused · the account is hidden');
    expect(page).not.toContain(`/recurring/${rule.id}/resume`);
    expect((await me.post(`/recurring/${rule.id}/resume`, {})).status).toBe(303);
    expect(repo.getRecurring(rule.id)!.paused).toBe(true); // refused
    await me.post(`/savings/accounts/${id}/restore`, {});
    expect((await me.get('/recurring')).text).toContain(`/recurring/${rule.id}/resume`);
  });
});

// ---------------------------------------------------------------- shared goals: currency (pages)

describe('shared goals: one currency', () => {
  it('joining with another currency is refused, and so is switching currency while in one', async () => {
    const ctx = makeApp({ TZ: 'UTC' }, undefined, () => Date.parse('2026-12-22T12:00:00Z'));
    addUser(ctx.db, 'ben', 'ben-password-1', 'Ben');
    const benId = ctx.db.prepare("SELECT id FROM users WHERE username = 'ben'").pluck().get() as number;
    const ann = await signInAs(ctx, 'me', 'correct horse battery');
    const ben = await signInAs(ctx, 'ben', 'ben-password-1');
    const annRepo = createRepo(ctx.db, ctx.userId);
    const benRepo = createRepo(ctx.db, benId);
    const a = acct(annRepo, { name: 'A', kind: 'savings', openingCents: 100 }, '2026-12-01');
    const b = acct(benRepo, { name: 'B', kind: 'savings', openingCents: 100 }, '2026-12-01');
    expect((await ann.post('/savings/shared', { name: 'Trip', target: '1000', byMonth: '', accountId: String(a) })).status).toBe(303);
    const goal = ctx.db.prepare("SELECT id FROM household_goals WHERE name = 'Trip'").pluck().get() as number;
    expect((await ben.post('/settings', { currency: 'EUR', timeZone: 'UTC' })).status).toBe(303); // not in a goal yet: fine
    const res = await ben.post(`/savings/shared/${goal}/join`, { accountId: String(b) }, true);
    expect(res.status).toBe(400);
    expect(res.text).toContain('use another currency');
    await ben.post('/settings', { currency: 'USD', timeZone: 'UTC' });
    expect((await ben.post(`/savings/shared/${goal}/join`, { accountId: String(b) })).status).toBe(303);
    const change = await ann.post('/settings', { currency: 'CAD', timeZone: 'UTC' });
    expect(change.status).toBe(400);
    expect(change.text).toContain('Trip');
    expect(ctx.db.prepare('SELECT currency FROM users WHERE id = ?').pluck().get(ctx.userId)).toBeNull();
  });
});

// ---------------------------------------------------------------- import: refunds and pruning

describe('bank import', () => {
  async function importer() {
    const clock = { now: Date.UTC(2026, 11, 22, 15) };
    const ctx = makeApp({}, undefined, () => clock.now);
    const s = await signInAs(ctx, 'me', 'correct horse battery');
    const repo = createRepo(ctx.db, ctx.userId);
    return { ...s, clock, repo };
  }
  const CSV = 'Date,Description,Amount\n2026-12-20,GROCER,-40.00\n2026-12-21,GROCER REFUND,12.00\n';

  it('money in can be imported as a refund to a spending category', async () => {
    const t = await importer();
    const up = await t.post('/import', { csv: CSV, fileName: 'bank.csv' });
    const id = Number(/\/import\/(\d+)/.exec(String(up.headers['location']))![1]);
    const page = (await t.get(`/import/${id}`)).text;
    expect(page).toContain('label="Refund (lowers spending)"');
    const rows = t.repo.importRows(id);
    const g = String(cat(t.repo, 'Groceries'));
    const body: Record<string, string> = {};
    for (const r of rows) {
      body[`i${r.rowNo}`] = '1';
      body[`c${r.rowNo}`] = g; // the debit as spending, the credit as a refund
    }
    expect((await t.post(`/import/${id}/confirm`, body)).status).toBe(303);
    expect(t.repo.listEntries('2026-12').map((e) => [e.categoryKind, e.amountCents]).sort())
      .toEqual([['expense', 4000], ['refund', 1200]]);
    expect(t.repo.monthTotals('2026-12')).toMatchObject({ incomeCents: 0, spentCents: 2800 });
    // nothing of the file is kept once imported (only the count)
    expect(t.db.prepare('SELECT COUNT(*) FROM import_rows WHERE batch_id = ?').pluck().get(id)).toBe(0);
    expect(t.db.prepare('SELECT source FROM import_batches WHERE id = ?').pluck().get(id)).toBeNull();
    // spending can't be filed as a refund
    const up2 = await t.post('/import', { csv: 'Date,Description,Amount\n2026-12-19,OTHER SHOP,-5.00\n', fileName: 'b.csv' });
    const id2 = Number(/\/import\/(\d+)/.exec(String(up2.headers['location']))![1]);
    const r2 = t.repo.importRows(id2)[0]!;
    expect((await t.post(`/import/${id2}/confirm`, { [`i${r2.rowNo}`]: '1', [`c${r2.rowNo}`]: String(cat(t.repo, 'Salary')) })).status).toBe(400);
  });

  it("an abandoned preview is gone after 24 h for everyone, without opening Import again", async () => {
    const t = await importer();
    const up = await t.post('/import', { csv: 'Account,Checking ****4821\nDate,Description,Amount\n2026-12-20,GROCER,-40.00\n', fileName: 'bank.csv' });
    expect(up.status).toBe(303);
    expect(t.db.prepare('SELECT COUNT(*) FROM import_batches').pluck().get()).toBe(1);
    const notifier = createNotifier({ db: t.db, config: { TZ: 'UTC', CURRENCY: 'USD' }, now: () => new Date(t.clock.now), send: async () => 'ok' });
    t.clock.now += 23 * 3600_000;
    await notifier.tick();
    expect(t.db.prepare('SELECT COUNT(*) FROM import_batches').pluck().get()).toBe(1);
    t.clock.now += 2 * 3600_000;
    await notifier.tick();
    expect(t.db.prepare('SELECT COUNT(*) FROM import_batches').pluck().get()).toBe(0);
    expect(t.db.prepare('SELECT COUNT(*) FROM import_rows').pluck().get()).toBe(0);
    // the database overwrites what it deletes
    expect(t.db.pragma('secure_delete', { simple: true })).toBe(1);
  });

  it('pruneImports drops the lines of finished imports straight away', () => {
    const { db, me } = repos();
    const id = me.createImportBatch({ fileName: 'x.csv', source: 'a,b', options: '{}', createdAt: '2026-12-22 10:00:00' }, [
      { rowNo: 1, date: '2026-12-20', amountCents: 100, kind: 'expense', description: 'X', categoryId: cat(me, 'Groceries'), suggestedId: null, include: true, flag: null, error: null, hash: null },
    ]);
    db.prepare("UPDATE import_batches SET status = 'done' WHERE id = ?").run(id); // as an older version left it
    expect(createNotifyRepo(db).pruneImports('2026-12-21 00:00:00')).toBe(0);
    expect(db.prepare('SELECT COUNT(*) FROM import_rows').pluck().get()).toBe(0);
    expect(db.prepare('SELECT source FROM import_batches').pluck().get()).toBeNull();
  });
});

// ---------------------------------------------------------------- budgets: rollover end

describe('rolloverMonths with an end month', () => {
  it('carries until the end month, then nothing', () => {
    const m = (month: string) => ({ month, limitCents: 100, spentCents: 50 });
    const out = rolloverMonths([m('2026-01'), m('2026-02'), m('2026-03'), m('2026-04')], '2026-01', '2026-03');
    expect(out.map((x) => x.carryCents)).toEqual([0, 50, 0, 0]);
  });
});

// ---------------------------------------------------------------- migration 10

describe('migration 10', () => {
  it('keeps every entry, marks imported ones, adds refunds and the rate history', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    migrate(db, loadMigrations().slice(0, 9));
    expect(db.pragma('user_version', { simple: true })).toBe(9);
    db.prepare("INSERT INTO users (id, username, display_name, password_hash) VALUES (1, 'me', 'Me', 'h')").run();
    db.prepare("INSERT INTO categories (id, user_id, name, kind) VALUES (1, 1, 'Groceries', 'expense')").run();
    db.prepare("INSERT INTO accounts (id, user_id, name, kind, apr_bp, interest_through, created_at) VALUES (1, 1, 'S', 'savings', 425, '2026-10', '2026-09-03 10:00:00')").run();
    db.prepare("INSERT INTO entries (id, user_id, kind, date, amount_cents, category_id, note, import_hash) VALUES (1, 1, 'expense', '2026-12-01', 500, 1, 'bank', 'h1')").run();
    db.prepare("INSERT INTO entries (id, user_id, kind, date, amount_cents, category_id, note) VALUES (2, 1, 'expense', '2026-12-02', 700, 1, 'mine')").run();
    db.prepare("INSERT INTO entries (id, user_id, kind, date, amount_cents, account_id) VALUES (3, 1, 'deposit', '2026-12-03', 900, 1)").run();
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(loadMigrations().length);
    expect(db.prepare('SELECT id, kind, amount_cents AS c, imported, import_hash AS h FROM entries ORDER BY id').all()).toEqual([
      { id: 1, kind: 'expense', c: 500, imported: 1, h: 'h1' },
      { id: 2, kind: 'expense', c: 700, imported: 0, h: null },
      { id: 3, kind: 'deposit', c: 900, imported: 0, h: null },
    ]);
    expect(db.prepare('SELECT account_id AS a, from_month AS m, apr_bp AS r FROM account_rates').all()).toEqual([{ a: 1, m: '2026-09', r: 425 }]);
    db.prepare("INSERT INTO entries (user_id, kind, date, amount_cents, category_id) VALUES (1, 'refund', '2026-12-04', 100, 1)").run();
    expect(() => db.prepare("INSERT INTO entries (user_id, kind, date, amount_cents) VALUES (1, 'refund', '2026-12-04', 100)").run()).toThrow();
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect((db.pragma('index_list(entries)') as Array<{ name: string }>).map((i) => i.name).sort()).toEqual(expect.arrayContaining([
      'entries_import_hash', 'entries_interest_once', 'entries_recurring', 'entries_split', 'entries_user_date',
    ]));
  });
});
