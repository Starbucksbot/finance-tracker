import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { loadMigrations, migrate, openDb } from '../src/db/index.js';
import { createAuthRepo, createRepo, type Repo } from '../src/db/repo.js';
import { formatRate, parseBalance, parseRate, rateToInput } from '../src/money.js';
import { savingsInterest } from '../src/plan.js';
import { addUser, makeApp, signInAs } from './helpers.js';

function setup() {
  const db = openDb(':memory:');
  const auth = createAuthRepo(db);
  const mk = (username: string): number => {
    const r = auth.createUser({ username, displayName: username, passwordHash: 'h' });
    if (!r.ok) throw new Error('dup');
    return r.id;
  };
  const me = createRepo(db, mk('me'));
  const sam = createRepo(db, mk('sam'));
  return { db, me, sam };
}

function acct(r: Repo, input: Parameters<Repo['createAccount']>[0], today: string): number {
  const res = r.createAccount(input, today);
  if (!res.ok) throw new Error(`createAccount: ${res.error}`);
  return res.id;
}

const bal = (r: Repo, id: number, today: string): number => r.getAccount(id, today)!.balanceCents;
const interestRows = (db: Database.Database, id: number): Array<{ date: string; amount_cents: number }> =>
  db.prepare("SELECT date, amount_cents FROM entries WHERE account_id = ? AND kind = 'interest' ORDER BY date").all(id) as never;

describe('rate and balance parsing', () => {
  it('reads APYs as basis points', () => {
    expect(parseRate('4.25')).toBe(425);
    expect(parseRate('4,25')).toBe(425);
    expect(parseRate('4.25 %')).toBe(425);
    expect(parseRate('5')).toBe(500);
    expect(parseRate('0')).toBe(0);
    expect(parseRate('100')).toBe(10_000);
    for (const bad of ['-1', 'abc', '4.255', '101', '', '1e2']) expect(parseRate(bad), bad).toBeNull();
    expect(formatRate(425)).toBe('4.25%');
    expect(rateToInput(400)).toBe('4.00');
    expect(rateToInput(0)).toBe('');
  });

  it('balances allow zero and large amounts', () => {
    expect(parseBalance('0')).toBe(0);
    expect(parseBalance('250,000.00')).toBe(25_000_000);
    expect(parseBalance('1000000000')).toBe(100_000_000_000);
    expect(parseBalance('1000000000.01')).toBeNull();
    expect(parseBalance('-5')).toBeNull();
  });
});

describe('APY compounding', () => {
  it('twelve monthly credits add up to the APY', () => {
    let b = 1_000_000; // $10,000
    for (let m = 0; m < 12; m++) b += savingsInterest(b, 400);
    expect(Math.abs(b - 1_040_000)).toBeLessThanOrEqual(2); // $10,400 within rounding
  });

  it('nothing on an empty or overdrawn account, or at 0 %', () => {
    expect(savingsInterest(0, 400)).toBe(0);
    expect(savingsInterest(-5000, 400)).toBe(0);
    expect(savingsInterest(100_000, 0)).toBe(0);
  });

  it('savings get interest on the 1st of each month, once, and compound', () => {
    const { db, me } = setup();
    const id = acct(me, { name: 'HYSA', kind: 'savings', openingCents: 1_000_000, aprBp: 400 }, '2026-01-15');
    me.accrueInterest('2027-01-20');
    me.accrueInterest('2027-01-20'); // idempotent
    const rows = interestRows(db, id);
    expect(rows.map((r) => r.date)).toEqual([
      '2026-02-01', '2026-03-01', '2026-04-01', '2026-05-01', '2026-06-01', '2026-07-01',
      '2026-08-01', '2026-09-01', '2026-10-01', '2026-11-01', '2026-12-01', '2027-01-01',
    ]);
    expect(rows[1]!.amount_cents).toBeGreaterThan(rows[0]!.amount_cents); // compounding
    expect(Math.abs(bal(me, id, '2027-01-20') - 1_040_000)).toBeLessThanOrEqual(2);
  });

  it('a new rate counts from the next 1st (no back-fill)', () => {
    const { db, me } = setup();
    const id = acct(me, { name: 'S', kind: 'savings', openingCents: 1_000_000 }, '2026-01-10');
    me.getAccount(id, '2026-06-10'); // months pass at 0 %
    expect(me.updateAccount(id, { aprBp: 500 }).ok).toBe(true);
    me.accrueInterest('2026-07-02');
    expect(interestRows(db, id).map((r) => r.date)).toEqual(['2026-07-01']);
  });

  it('hidden savings still earn; investments and checking never do', () => {
    const { db, me } = setup();
    const s = acct(me, { name: 'S', kind: 'savings', openingCents: 100_000, aprBp: 500 }, '2026-01-10');
    const inv = acct(me, { name: 'I', kind: 'investment', openingCents: 100_000, aprBp: 500 }, '2026-01-10');
    const chk = acct(me, { name: 'C', kind: 'checking', openingCents: 100_000, aprBp: 500 }, '2026-01-10');
    me.setAccountArchived(s, true);
    me.accrueInterest('2026-03-05');
    expect(interestRows(db, s)).toHaveLength(2);
    expect(interestRows(db, inv)).toHaveLength(0);
    expect(interestRows(db, chk)).toHaveLength(0);
    expect(me.getAccount(inv, '2026-03-05')!.aprBp).toBe(0);
    expect(me.updateAccount(inv, { aprBp: 300 })).toEqual({ ok: false, error: 'invalid' });
  });
});

describe('adding and taking out', () => {
  const T = '2026-03-20';

  it('deposits and withdrawals move the balance but are not spending or income', () => {
    const { me } = setup();
    const id = acct(me, { name: 'S', kind: 'savings', openingCents: 50_000 }, '2026-03-01');
    expect(me.recordDeposit({ accountId: id, amountCents: 20_000, date: '2026-03-10' }, T).ok).toBe(true);
    expect(me.recordWithdrawal({ accountId: id, amountCents: 5_000, date: '2026-03-12' }, T).ok).toBe(true);
    expect(bal(me, id, T)).toBe(65_000);
    expect(me.monthTotals('2026-03')).toEqual({ incomeCents: 0, spentCents: 0, netCents: 0 });
    const o = me.savingsOverview(T);
    expect(o).toMatchObject({ totalCents: 65_000, addedThisMonthCents: 15_000 });
  });

  it("can't take out more than it holds, then or later", () => {
    const { me } = setup();
    const id = acct(me, { name: 'S', kind: 'savings', openingCents: 0 }, '2026-03-01');
    me.recordDeposit({ accountId: id, amountCents: 10_000, date: '2026-03-10' }, T);
    me.recordWithdrawal({ accountId: id, amountCents: 8_000, date: '2026-03-15' }, T);
    expect(me.recordWithdrawal({ accountId: id, amountCents: 3_000, date: '2026-03-16' }, T)).toEqual({ ok: false, error: 'more_than_balance' });
    // before the deposit there was nothing in it
    expect(me.recordWithdrawal({ accountId: id, amountCents: 1_000, date: '2026-03-05' }, T)).toEqual({ ok: false, error: 'more_than_balance' });
    // dated between: 10,000 on the day, but only 2,000 is left once the later withdrawal counts
    expect(me.recordWithdrawal({ accountId: id, amountCents: 3_000, date: '2026-03-12' }, T)).toEqual({ ok: false, error: 'more_than_balance' });
    expect(me.recordWithdrawal({ accountId: id, amountCents: 2_000, date: '2026-03-12' }, T).ok).toBe(true);
    expect(bal(me, id, T)).toBe(0);
  });

  it('only into savings and investments, only your own, only open ones', () => {
    const { me, sam } = setup();
    const chk = acct(me, { name: 'C', kind: 'checking', openingCents: 0 }, T);
    const card = acct(me, { name: 'Visa', kind: 'card', openingCents: 0 }, T);
    const s = acct(me, { name: 'S', kind: 'savings', openingCents: 0 }, T);
    const d = { amountCents: 100, date: T };
    expect(me.recordDeposit({ ...d, accountId: chk }, T)).toEqual({ ok: false, error: 'wrong_kind' });
    expect(me.recordDeposit({ ...d, accountId: card }, T)).toEqual({ ok: false, error: 'wrong_kind' });
    expect(sam.recordDeposit({ ...d, accountId: s }, T)).toEqual({ ok: false, error: 'not_found' });
    me.setAccountArchived(s, true);
    expect(me.recordDeposit({ ...d, accountId: s }, T)).toEqual({ ok: false, error: 'not_found' });
  });

  it("an investment's value updates show as gain or loss since added", () => {
    const { me } = setup();
    const id = acct(me, { name: '401k', kind: 'investment', openingCents: 2_000_000 }, '2026-01-05');
    me.recordDeposit({ accountId: id, amountCents: 50_000, date: '2026-02-01' }, T);
    expect(me.setBalance({ accountId: id, balanceCents: 2_200_000, date: '2026-03-01' }, T).ok).toBe(true);
    expect(me.setBalance({ accountId: id, balanceCents: -1, date: '2026-03-02' }, T)).toEqual({ ok: false, error: 'invalid' });
    const a = me.savingsOverview(T).accounts.find((x) => x.id === id)!;
    expect(a.balanceCents).toBe(2_200_000);
    expect(a.changedCents).toBe(150_000); // 22,000 − 20,000 − 500 put in
  });
});

describe('review fixes', () => {
  const T = '2026-03-20';

  it('a withdrawal already entered for a later date counts', () => {
    const { me } = setup();
    const id = acct(me, { name: 'S', kind: 'savings', openingCents: 10_000 }, '2026-03-01');
    expect(me.recordWithdrawal({ accountId: id, amountCents: 10_000, date: '2026-04-10' }, T).ok).toBe(true);
    expect(me.recordWithdrawal({ accountId: id, amountCents: 10_000, date: T }, T)).toEqual({ ok: false, error: 'more_than_balance' });
    // and a back-dated one that would dip below zero before a later deposit
    const s2 = acct(me, { name: 'S2', kind: 'savings', openingCents: 100 }, '2026-03-01');
    me.recordWithdrawal({ accountId: s2, amountCents: 80, date: '2026-03-05' }, T);
    me.recordDeposit({ accountId: s2, amountCents: 100, date: '2026-03-15' }, T);
    expect(me.recordWithdrawal({ accountId: s2, amountCents: 50, date: '2026-03-03' }, T)).toEqual({ ok: false, error: 'more_than_balance' });
    expect(bal(me, s2, T)).toBe(120); // the refused one left nothing behind
    expect(bal(me, id, '2026-05-01')).toBe(0);
  });

  it('a deposit dated before interest was added redoes that interest', () => {
    const { db, me } = setup();
    const id = acct(me, { name: 'S', kind: 'savings', openingCents: 1_000_000, aprBp: 400 }, '2026-01-10');
    me.accrueInterest(T); // Feb 1 and Mar 1
    const before = interestRows(db, id).map((r) => r.amount_cents);
    me.recordDeposit({ accountId: id, amountCents: 1_000_000, date: '2026-01-20' }, T);
    const after = interestRows(db, id);
    expect(after.map((r) => r.date)).toEqual(['2026-02-01', '2026-03-01']);
    // Feb 1 pays on January's average daily balance: the extra money was there 12 of 31 days
    expect(after[0]!.amount_cents).toBe(Math.round(before[0]! * (1 + 12 / 31)));
    expect(after[1]!.amount_cents).toBeGreaterThan(before[1]! * 1.9); // all of February on twice the balance
    // the same when a withdrawal is back-dated to the same day
    me.recordWithdrawal({ accountId: id, amountCents: 1_000_000, date: '2026-01-20' }, T);
    expect(interestRows(db, id).map((r) => r.amount_cents)).toEqual(before);
  });

  it("a value update can't be dated before a later one; huge differences are refused", () => {
    const { me } = setup();
    const id = acct(me, { name: '401k', kind: 'investment', openingCents: 100_000 }, '2026-01-05');
    expect(me.setBalance({ accountId: id, balanceCents: 110_000, date: '2026-03-01' }, T).ok).toBe(true);
    expect(me.setBalance({ accountId: id, balanceCents: 105_000, date: '2026-02-15' }, T)).toEqual({ ok: false, error: 'before_last_fix' });
    expect(me.setBalance({ accountId: id, balanceCents: 105_000, date: '2026-03-01' }, T).ok).toBe(true);
    expect(bal(me, id, T)).toBe(105_000);
    const big = acct(me, { name: 'Big', kind: 'savings', openingCents: 100_000_000_000 }, T);
    me.recordDeposit({ accountId: big, amountCents: 100, date: T }, T);
    expect(me.setBalance({ accountId: big, balanceCents: 0, date: T }, T)).toEqual({ ok: false, error: 'invalid' });
  });
});

describe('migration 7', () => {
  it('keeps accounts, entries and goals from version 6', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    const all = loadMigrations();
    migrate(db, all.slice(0, 6));
    db.prepare("INSERT INTO users (username, display_name, password_hash) VALUES ('me', 'Me', 'h')").run();
    db.prepare(`INSERT INTO accounts (user_id, name, kind, opening_cents, apr_bp, interest_through)
                VALUES (1, 'Car', 'loan', 500000, 699, '2026-01'), (1, 'Rainy day', 'savings', 1000, 0, '2026-01')`).run();
    db.prepare("INSERT INTO entries (user_id, kind, date, amount_cents, account_id) VALUES (1, 'interest', '2026-02-01', 2913, 1)").run();
    db.prepare("INSERT INTO goals (user_id, kind, account_id, target_cents, start_cents) VALUES (1, 'save', 2, 5000, 1000)").run();
    migrate(db, all);
    expect(db.pragma('user_version', { simple: true })).toBe(all.length);
    expect(db.prepare('SELECT name, kind, apr_bp FROM accounts ORDER BY id').all()).toEqual([
      { name: 'Car', kind: 'loan', apr_bp: 699 },
      { name: 'Rainy day', kind: 'savings', apr_bp: 0 },
    ]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM entries').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT account_id FROM goals').get()).toEqual({ account_id: 2 });
    expect(db.pragma('foreign_key_check')).toEqual([]);
    // still at most one interest entry per account per month
    expect(() => db.prepare("INSERT INTO entries (user_id, kind, date, amount_cents, account_id) VALUES (1, 'interest', '2026-02-15', 1, 1)").run()).toThrow(/UNIQUE/);
  });
});

describe('Savings tab', () => {
  async function two() {
    const ctx = makeApp({}, undefined, () => Date.parse('2026-03-20T15:00:00Z'));
    addUser(ctx.db, 'sam', 'sam-password-1', 'Sam');
    const me = await signInAs(ctx, 'me', 'correct horse battery');
    const sam = await signInAs(ctx, 'sam', 'sam-password-1');
    return { ...ctx, me, sam };
  }
  const lastAccountId = (db: Database.Database): string =>
    String((db.prepare('SELECT MAX(id) AS id FROM accounts').get() as { id: number }).id);

  it('is in the tab bar and starts empty', async () => {
    const { me } = await two();
    const res = await me.get('/savings');
    expect(res.status).toBe(200);
    expect(res.text).toContain('href="/savings" class="on" aria-current="page"');
    expect(res.text).toContain("Track what you're saving");
    expect(res.headers['cache-control']).toContain('no-store');
  });

  it('adds a savings account with an APY, then money, and shows it all', async () => {
    const { me, db } = await two();
    const add = await me.post('/savings/accounts', { kind: 'savings', name: 'Ally HYSA', balance: '10,000', rate: '4.2' }, true);
    expect(add.status).toBe(200);
    expect(add.headers['hx-trigger']).toBe('closeSheet');
    expect(add.text).toContain('Ally HYSA');
    expect(add.text).toContain('4.20% interest a year');
    const id = lastAccountId(db);
    expect((await me.post(`/savings/accounts/${id}/add`, { amount: '250', date: '2026-03-18', note: 'paycheck' })).status).toBe(303);
    const page = (await me.get('/savings')).text;
    expect(page).toContain('$10,250.00');
    expect(page).toMatch(/Added in March<\/small><strong>\$250\.00/);
    const detail = (await me.get(`/savings/accounts/${id}`, true)).text;
    expect(detail).toContain('paycheck');
    expect(detail).toContain('Take out');
  });

  it('adds an investment and records a value update as a gain', async () => {
    const { me, db } = await two();
    await me.post('/savings/accounts', { kind: 'investment', name: '401k', balance: '20000', rate: '9' });
    const id = lastAccountId(db);
    expect((db.prepare('SELECT apr_bp FROM accounts WHERE id = ?').get(id) as { apr_bp: number }).apr_bp).toBe(0);
    expect((await me.post(`/savings/accounts/${id}/balance`, { balance: '21,500', date: '2026-03-19', note: '' })).status).toBe(303);
    expect((await me.get('/savings')).text).toContain('Up $1,500.00 since added');
  });

  it('rejects bad input with a 400 and saves nothing', async () => {
    const { me, db } = await two();
    const res = await me.post('/savings/accounts', { kind: 'savings', name: 'S', balance: '100', rate: '4.255' }, true);
    expect(res.status).toBe(400);
    expect(res.text).toContain('Enter the yearly interest rate as a percent');
    expect((await me.post('/savings/accounts', { kind: 'checking', name: 'S', balance: '100', rate: '' })).status).toBe(400);
    expect((await me.post('/savings/accounts', { kind: 'savings', name: '', balance: '100', rate: '' })).status).toBe(400);
    expect(db.prepare('SELECT COUNT(*) AS n FROM accounts').get()).toEqual({ n: 0 });
    await me.post('/savings/accounts', { kind: 'savings', name: 'S', balance: '100', rate: '' });
    const id = lastAccountId(db);
    const take = await me.post(`/savings/accounts/${id}/take`, { amount: '500', date: '2026-03-19', note: '' });
    expect(take.status).toBe(400);
    expect(take.text).toContain("more than the account holds");
    expect((await me.post(`/savings/accounts/${id}/add`, { amount: '-5', date: '2026-03-19', note: '' })).status).toBe(400);
    expect((await me.post(`/savings/accounts/${id}/add`, { amount: '5', date: '2026-02-30', note: '' })).status).toBe(400);
  });

  it("someone else's account is a 404 everywhere, and cards/loans aren't savings", async () => {
    const { me, sam, db } = await two();
    await me.post('/savings/accounts', { kind: 'savings', name: 'Mine', balance: '777.77', rate: '' });
    const id = lastAccountId(db);
    for (const url of [`/savings/accounts/${id}`, `/savings/accounts/${id}/edit`, `/savings/accounts/${id}/add`, `/savings/accounts/${id}/balance`]) {
      expect((await sam.get(url)).status, url).toBe(404);
    }
    for (const url of [`/savings/accounts/${id}`, `/savings/accounts/${id}/add`, `/savings/accounts/${id}/take`, `/savings/accounts/${id}/archive`, `/savings/accounts/${id}/delete`]) {
      expect((await sam.post(url, { name: 'x', amount: '1', date: '2026-03-19', note: '', rate: '' })).status, url).toBe(404);
    }
    const page = (await sam.get('/savings')).text;
    expect(page).not.toContain('Mine');
    expect(page).not.toContain('777.77');
    const repo = createRepo(db, 1);
    const loan = repo.createAccount({ name: 'Car', kind: 'loan', openingCents: 100 }, '2026-03-20');
    expect((await me.get(`/savings/accounts/${loan.ok ? loan.id : 0}`)).status).toBe(404);
    expect(db.prepare("SELECT COUNT(*) AS n FROM entries WHERE kind IN ('deposit','withdrawal')").get()).toEqual({ n: 0 });
  });

  it('asks before deleting and names the goals that go with it; labels and past dates read right', async () => {
    const { me, db } = await two();
    await me.post('/savings/accounts', { kind: 'savings', name: 'Trip fund', balance: '100', rate: '' });
    const id = lastAccountId(db);
    db.prepare("INSERT INTO goals (user_id, kind, account_id, name, target_cents, by_month, start_cents) VALUES (1, 'save', ?, 'Japan', 500000, '2026-01', 10000)").run(id);
    const confirm = await me.get(`/savings/accounts/${id}/delete`, true);
    expect(confirm.text).toContain('Japan');
    expect(confirm.text).toContain("can't be undone");
    const page = (await me.get('/savings')).text;
    expect(page).toContain('The date has passed');
    expect(page).not.toContain('a month to make it');
    const goalId = String((db.prepare('SELECT id FROM goals').get() as { id: number }).id);
    expect((await me.get(`/savings/goals/${goalId}/edit`, true)).text).not.toContain('min=');
    await me.post(`/savings/accounts/${id}/balance`, { balance: '90', date: '2026-03-19', note: '' });
    expect((await me.get(`/savings/accounts/${id}`, true)).text).toContain('Balance fix');
    const early = await me.post(`/savings/accounts/${id}/balance`, { balance: '80', date: '2026-03-10', note: '' });
    expect(early.status).toBe(400);
    expect(early.text).toContain('later date');
  });

  it('needs the CSRF token', async () => {
    const { me } = await two();
    const res = await me.post('/savings/accounts', { _csrf: 'bad', kind: 'savings', name: 'S', balance: '1', rate: '' });
    expect(res.status).toBe(403);
  });

  it('edits the APY and name; hides an account with history, deletes an empty one', async () => {
    const { me, db } = await two();
    await me.post('/savings/accounts', { kind: 'savings', name: 'A', balance: '100', rate: '1' });
    const a = lastAccountId(db);
    await me.post('/savings/accounts', { kind: 'savings', name: 'B', balance: '0', rate: '' });
    const b = lastAccountId(db);
    expect((await me.post(`/savings/accounts/${a}`, { name: 'A2', rate: '3.5' })).status).toBe(303);
    expect(db.prepare('SELECT name, apr_bp FROM accounts WHERE id = ?').get(a)).toEqual({ name: 'A2', apr_bp: 350 });
    expect((await me.post(`/savings/accounts/${b}`, { name: 'A2', rate: '' })).status).toBe(400); // duplicate name
    await me.post(`/savings/accounts/${a}/add`, { amount: '1', date: '2026-03-19', note: '' });
    await me.post(`/savings/accounts/${a}/delete`, {});
    expect(db.prepare('SELECT archived FROM accounts WHERE id = ?').get(a)).toEqual({ archived: 1 });
    await me.post(`/savings/accounts/${b}/delete`, {});
    expect(db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE id = ?').get(b)).toEqual({ n: 0 });
    const page = (await me.get('/savings')).text;
    expect(page).toContain('Hidden');
    expect((await me.post(`/savings/accounts/${a}/restore`, {})).status).toBe(303);
  });

  it('sets, edits and deletes a goal', async () => {
    const { me, sam, db } = await two();
    await me.post('/savings/accounts', { kind: 'savings', name: 'Rainy day', balance: '3,200', rate: '' });
    const acctId = lastAccountId(db);
    expect((await me.post('/savings/goals', { name: 'Emergency fund', accountId: acctId, target: '5,000', byMonth: '2026-08' })).status).toBe(303);
    let page = (await me.get('/savings')).text;
    expect(page).toContain('Emergency fund');
    expect(page).toContain('$3,200.00 of $5,000.00');
    expect(page).toContain('Put in $300.00 a month'); // $1,800 over Mar–Aug (6 months)
    const goalId = String((db.prepare('SELECT id FROM goals').get() as { id: number }).id);
    expect((await sam.get(`/savings/goals/${goalId}/edit`)).status).toBe(404);
    expect((await sam.post('/savings/goals', { name: 'x', accountId: acctId, target: '5', byMonth: '' })).status).toBe(400);
    expect((await me.post(`/savings/goals/${goalId}`, { name: 'EF', target: '6000', byMonth: '' })).status).toBe(303);
    page = (await me.get('/savings')).text;
    expect(page).toContain('$3,200.00 of $6,000.00');
    expect((await me.post('/savings/goals', { name: '', accountId: acctId, target: '0', byMonth: '' })).status).toBe(400);
    expect((await me.post('/savings/goals', { name: '', accountId: acctId, target: '10', byMonth: '2026-13' })).status).toBe(400);
    expect((await me.post(`/savings/goals/${goalId}/delete`, {})).status).toBe(303);
    expect(db.prepare('SELECT COUNT(*) AS n FROM goals').get()).toEqual({ n: 0 });
  });
});
