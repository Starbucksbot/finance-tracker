// Cards & loans (migration 5, made reachable 2026-12-23): repo behaviour and the Money tab routes.
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/index.js';
import { createAuthRepo, createRepo, type Repo } from '../src/db/repo.js';
import { ordinal } from '../src/routes/debts.js';
import { addUser, makeApp, signInAs } from './helpers.js';

const TODAY = '2026-12-17';

function setup() {
  const db = openDb(':memory:');
  const auth = createAuthRepo(db);
  const mk = (username: string): number => {
    const r = auth.createUser({ username, displayName: username, passwordHash: 'h' });
    if (!r.ok) throw new Error('dup');
    return r.id;
  };
  return { db, me: createRepo(db, mk('me')), sam: createRepo(db, mk('sam')) };
}

const cat = (r: Repo, name: string): number => r.listCategories().find((c) => c.name === name)!.id;
function acct(r: Repo, input: Parameters<Repo['createAccount']>[0], today = TODAY): number {
  const res = r.createAccount(input, today);
  if (!res.ok) throw new Error(`createAccount: ${res.error}`);
  return res.id;
}
const bal = (r: Repo, id: number, today = TODAY): number => r.getAccount(id, today)!.balanceCents;
const interest = (db: ReturnType<typeof openDb>, id: number): Array<[string, number]> =>
  (db.prepare("SELECT date, amount_cents AS c FROM entries WHERE account_id = ? AND kind = 'interest' ORDER BY date").all(id) as Array<{ date: string; c: number }>)
    .map((r) => [r.date, r.c]);

describe('payments (repo)', () => {
  it('"I paid it" (from outside the app\'s accounts) lowers what is owed and nothing else', () => {
    const { me } = setup();
    const visa = acct(me, { name: 'Visa', kind: 'card', openingCents: 50_000 });
    const sav = acct(me, { name: 'HYSA', kind: 'savings', openingCents: 100_000 });
    const r = me.recordPayment({ fromId: null, toId: visa, amountCents: 20_000, date: TODAY }, TODAY);
    expect(r.ok).toBe(true);
    expect(bal(me, visa)).toBe(30_000);
    expect(bal(me, sav)).toBe(100_000);
    expect(me.monthTotals('2026-12')).toEqual({ incomeCents: 0, spentCents: 0, netCents: 0 }); // not spending
    expect(me.recordPayment({ fromId: null, toId: visa, amountCents: 30_001, date: TODAY }, TODAY)).toEqual({ ok: false, error: 'more_than_owed' });
    expect(me.recordPayment({ fromId: null, toId: sav, amountCents: 1, date: TODAY }, TODAY)).toEqual({ ok: false, error: 'wrong_kind' });
    expect(me.recordPayment({ fromId: null, toId: visa, amountCents: 100, date: '2026-02-30' }, TODAY)).toEqual({ ok: false, error: 'invalid' });
  });

  it('from savings: takes it out of savings, never below zero on any later day', () => {
    const { me } = setup();
    const visa = acct(me, { name: 'Visa', kind: 'card', openingCents: 90_000 });
    const sav = acct(me, { name: 'HYSA', kind: 'savings', openingCents: 50_000 });
    // a withdrawal already entered for later needs 30,000 of it
    expect(me.recordWithdrawal({ accountId: sav, amountCents: 30_000, date: '2026-12-20' }, TODAY).ok).toBe(true);
    expect(me.recordPayment({ fromId: sav, toId: visa, amountCents: 25_000, date: TODAY }, TODAY)).toEqual({ ok: false, error: 'more_than_balance' });
    expect(bal(me, sav)).toBe(50_000); // rolled back
    expect(me.recordPayment({ fromId: sav, toId: visa, amountCents: 20_000, date: TODAY }, TODAY).ok).toBe(true);
    expect(bal(me, sav)).toBe(30_000);
    expect(bal(me, visa)).toBe(70_000);
  });

  it('a back-dated payment works the loan\'s interest out again', () => {
    const { db, me } = setup();
    const loan = acct(me, { name: 'Car', kind: 'loan', openingCents: 100_000, aprBp: 1200 }, '2026-10-10');
    me.accrueInterest('2026-12-17');
    expect(interest(db, loan)).toEqual([['2026-11-01', 1000], ['2026-12-01', 1010]]);
    // paid $500 on Oct 20 but entered it only now: Nov and Dec interest were too high
    expect(me.recordPayment({ fromId: null, toId: loan, amountCents: 50_000, date: '2026-10-20' }, TODAY).ok).toBe(true);
    expect(interest(db, loan)).toEqual([['2026-11-01', 500], ['2026-12-01', 505]]);
    expect(bal(me, loan)).toBe(50_000 + 500 + 505);
  });

  it("can't pay someone else's card, or from someone else's savings", () => {
    const { me, sam } = setup();
    const visa = acct(me, { name: 'Visa', kind: 'card', openingCents: 10_000 });
    const samSav = acct(sam, { name: 'Sam savings', kind: 'savings', openingCents: 10_000 });
    expect(sam.recordPayment({ fromId: null, toId: visa, amountCents: 100, date: TODAY }, TODAY)).toEqual({ ok: false, error: 'not_found' });
    expect(me.recordPayment({ fromId: samSav, toId: visa, amountCents: 100, date: TODAY }, TODAY)).toEqual({ ok: false, error: 'not_found' });
    expect(bal(me, visa)).toBe(10_000);
  });
});

describe('deleting a payment or statement interest (repo)', () => {
  it('puts the money back where it was and redoes savings interest', () => {
    const { db, me } = setup();
    const visa = acct(me, { name: 'Visa', kind: 'card', openingCents: 90_000 }, '2026-10-01');
    const sav = acct(me, { name: 'HYSA', kind: 'savings', openingCents: 100_000, aprBp: 1200 }, '2026-10-01');
    const p = me.recordPayment({ fromId: sav, toId: visa, amountCents: 50_000, date: '2026-10-01' }, '2026-10-01');
    if (!p.ok) throw new Error('pay');
    me.accrueInterest(TODAY);
    const lower = interest(db, sav);
    expect(me.getDebtEntry(p.id)).toMatchObject({ kind: 'payment', debtId: visa, fromId: sav, fromName: 'HYSA', amountCents: 50_000 });
    expect(me.deleteDebtEntry(p.id, TODAY)).toBe(true);
    expect(bal(me, visa)).toBe(90_000);
    const redone = interest(db, sav);
    expect(redone).toHaveLength(lower.length);
    expect(redone[0]![1]).toBeGreaterThan(lower[0]![1]); // interest on $1,000, not $500
    expect(me.deleteDebtEntry(p.id, TODAY)).toBe(false);
  });

  it('only payments and card statement interest; never automatic loan interest or spending', () => {
    const { db, me } = setup();
    const visa = acct(me, { name: 'Visa', kind: 'card', openingCents: 1_000 });
    const loan = acct(me, { name: 'Loan', kind: 'loan', openingCents: 100_000, aprBp: 1200 }, '2026-10-01');
    me.accrueInterest(TODAY);
    const loanInterest = (db.prepare("SELECT id FROM entries WHERE account_id = ? AND kind = 'interest'").pluck().get(loan)) as number;
    const spend = me.createEntry({ date: TODAY, amountCents: 500, categoryId: cat(me, 'Groceries'), note: '', accountId: visa });
    const ci = me.recordCardInterest({ accountId: visa, amountCents: 300, date: TODAY });
    expect(me.getDebtEntry(loanInterest)).toBeUndefined();
    expect(me.deleteDebtEntry(loanInterest, TODAY)).toBe(false);
    expect(me.deleteDebtEntry(spend, TODAY)).toBe(false);
    expect(me.deleteDebtEntry(ci.ok ? ci.id : 0, TODAY)).toBe(true);
    expect(bal(me, visa)).toBe(1_500);
  });
});

describe('debtsOverview (repo)', () => {
  it('owed in total, paid off since added, paid this month, interest this year; hidden ones apart', () => {
    const { me } = setup();
    const visa = acct(me, { name: 'Visa', kind: 'card', openingCents: 100_000, aprBp: 2499, minCents: 3_500, dueDay: 15 }, '2026-11-01');
    const old = acct(me, { name: 'Old card', kind: 'card', openingCents: 0 }, '2026-11-01');
    acct(me, { name: 'HYSA', kind: 'savings', openingCents: 5_000 });
    me.recordPayment({ fromId: null, toId: visa, amountCents: 25_000, date: '2026-11-20' }, '2026-11-20');
    me.recordPayment({ fromId: null, toId: visa, amountCents: 10_000, date: '2026-12-05' }, TODAY);
    me.recordCardInterest({ accountId: visa, amountCents: 1_500, date: '2026-12-03' });
    me.createEntry({ date: '2026-12-10', amountCents: 4_000, categoryId: cat(me, 'Shopping'), note: '', accountId: visa });
    me.setAccountArchived(old, true);
    const o = me.debtsOverview(TODAY);
    expect(o.accounts.map((a) => a.name)).toEqual(['Visa']);
    expect(o.hidden.map((a) => a.name)).toEqual(['Old card']);
    const v = o.accounts[0]!;
    expect(v.balanceCents).toBe(100_000 - 25_000 - 10_000 + 1_500 + 4_000);
    expect(o.owedCents).toBe(v.balanceCents);
    expect(v.paidThisMonthCents).toBe(10_000);
    expect(v.interestThisYearCents).toBe(1_500);
    expect(v.paidOffPct).toBeCloseTo((100_000 - 70_500) / 100_000);
    expect(o.hidden[0]!.paidOffPct).toBeNull(); // nothing owed when added
    expect(me.debtPaymentsBetween('2026-12-01', '2026-12-31').map((p) => [p.date, p.amountCents, p.accountName])).toEqual([['2026-12-05', 10_000, 'Visa']]);
  });
});

describe('card spending (repo)', () => {
  it('an entry knows its card; a split on a card raises the card by the total', () => {
    const { me } = setup();
    const visa = acct(me, { name: 'Visa', kind: 'card', openingCents: 0 });
    const id = me.createEntry({ date: TODAY, amountCents: 1_200, categoryId: cat(me, 'Groceries'), note: 'milk', accountId: visa });
    expect(me.getEntry(id)).toMatchObject({ accountId: visa, accountName: 'Visa' });
    me.createSplit({ date: TODAY, note: 'store', accountId: visa, parts: [
      { categoryId: cat(me, 'Groceries'), amountCents: 3_000 }, { categoryId: cat(me, 'Shopping'), amountCents: 2_000 },
    ] });
    expect(bal(me, visa)).toBe(6_200);
    expect(me.monthTotals('2026-12').spentCents).toBe(6_200);
    const refund = me.createEntry({ date: TODAY, amountCents: 1_000, categoryId: cat(me, 'Shopping'), note: '', kind: 'refund', accountId: visa });
    expect(refund).toBeGreaterThan(0);
    expect(bal(me, visa)).toBe(5_200);
  });
});

describe('ordinal', () => {
  it('reads days the way people say them', () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 28].map(ordinal)).toEqual(['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '23rd', '28th']);
  });
});

/** An app at a fixed moment (UTC), two people signed in. */
async function app(at: string) {
  let t = Date.now(); // sign in on the real clock, then move the app's clock
  const ctx = makeApp({ TZ: 'UTC' }, undefined, () => t);
  addUser(ctx.db, 'sam', 'sam-password-1', 'Sam');
  const me = await signInAs(ctx, 'me', 'correct horse battery');
  const sam = await signInAs(ctx, 'sam', 'sam-password-1');
  t = Date.parse(at);
  return { ...ctx, me, sam, repo: createRepo(ctx.db, ctx.userId) };
}

const idOf = (r: Repo, name: string): number => r.listAccounts(TODAY, { includeArchived: true }).find((a) => a.name === name)!.id;

describe('Money tab: cards & loans (routes)', () => {
  it('the tab is called Money and has both sections', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const html = (await h.me.get('/savings')).text;
    expect(html).toContain('<span>Money</span>');
    expect(html).toContain('<h1>Money</h1>');
    expect(html).toContain('Savings &amp; investments');
    expect(html).toContain('Cards &amp; loans');
    expect(html).toContain('href="/savings/debts/new?kind=loan"');
  });

  it('adds a card and a loan, lists what is owed, the payoff estimate and the due day', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    expect((await h.me.get('/savings/debts/new?kind=loan')).text).toContain('value="loan" checked');
    const add = await h.me.post('/savings/debts', {
      kind: 'loan', name: 'Car loan', owed: '9,812.40', rate: '6.4', minimum: '', plan: '345', dueDay: '20', color: '#5AA9E6',
    });
    expect(add.status).toBe(303);
    expect((await h.me.post('/savings/debts', { kind: 'card', name: 'Visa', owed: '1240.55', rate: '24.99', minimum: '35', plan: '', dueDay: '28', color: '#F09595' })).status).toBe(303);
    const html = (await h.me.get('/savings')).text;
    expect(html).toContain('Car loan');
    expect(html).toContain('$11,052.95'); // owed in total
    expect(html).toMatch(/Paid off in \d+ months \([A-Z][a-z]{2} 20\d\d\) at \$345\.00 a month\./);
    expect(html).toContain('6.40% APR');
    expect(html).toContain('<p class="debt-status">Due in 3 days</p>'); // the 20th, from the 17th
    expect(html).toContain('<p class="debt-status">Due on the 28th</p>');
    expect(html).toContain('minimum $35.00');
    const loan = h.repo.getAccount(idOf(h.repo, 'Car loan'), TODAY)!;
    expect(loan).toMatchObject({ kind: 'loan', openingCents: 981_240, aprBp: 640, planCents: 34_500, minCents: null, dueDay: 20, color: '#5AA9E6' });
  });

  it('checks every field', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const res = await h.me.post('/savings/debts', { kind: 'checking', name: '', owed: '-1', rate: '101', minimum: 'abc', plan: '0', dueDay: '29', color: 'red' });
    expect(res.status).toBe(400);
    for (const msg of ['Choose Card or Loan.', 'Enter a name', 'Enter what you owe now', 'yearly interest rate', 'Pick a day from 1 to 28', 'Pick a colour.']) {
      expect(res.text).toContain(msg);
    }
    expect(h.repo.listAccounts(TODAY)).toEqual([]);
    // the Savings forms still can't make a card
    expect((await h.me.post('/savings/accounts', { kind: 'card', name: 'X', balance: '1', rate: '' })).status).toBe(400);
  });

  it('records a payment (from outside or from savings), refuses more than owed', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 50_000, planCents: 20_000, dueDay: 28 });
    const sav = acct(h.repo, { name: 'HYSA', kind: 'savings', openingCents: 30_000 });
    const form = (await h.me.get(`/savings/debts/${visa}/pay`)).text;
    expect(form).toContain('value="200.00"'); // the planned payment, filled in
    expect(form).toContain('My bank account (not tracked here)');
    expect(form).toContain(`<option value="${sav}"`);
    expect((await h.me.post(`/savings/debts/${visa}/pay`, { amount: '200', date: '2026-12-17', from: '', note: '' })).status).toBe(303);
    expect(bal(h.repo, visa)).toBe(30_000);
    expect((await h.me.post(`/savings/debts/${visa}/pay`, { amount: '100', date: '2026-12-17', from: String(sav), note: 'from savings' })).status).toBe(303);
    expect([bal(h.repo, visa), bal(h.repo, sav)]).toEqual([20_000, 20_000]);
    const over = await h.me.post(`/savings/debts/${visa}/pay`, { amount: '200.01', date: '2026-12-17', from: '', note: '' });
    expect(over.status).toBe(400);
    expect(over.text).toContain('more than you owe');
    const noSav = await h.me.post(`/savings/debts/${visa}/pay`, { amount: '1', date: '2026-12-17', from: '999', note: '' });
    expect(noSav.status).toBe(400);
    expect(noSav.text).toContain('Pick where the money came from.');
    expect(h.repo.monthTotals('2026-12').spentCents).toBe(0);
  });

  it('card statement interest once a month; loans have no such form', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 50_000 });
    const loan = acct(h.repo, { name: 'Loan', kind: 'loan', openingCents: 50_000 });
    expect((await h.me.post(`/savings/debts/${visa}/interest`, { amount: '12.34', date: '2026-12-05', note: '' })).status).toBe(303);
    expect(bal(h.repo, visa)).toBe(51_234);
    const again = await h.me.post(`/savings/debts/${visa}/interest`, { amount: '1', date: '2026-12-20', note: '' });
    expect(again.status).toBe(400);
    expect(again.text).toContain('already entered');
    expect((await h.me.get(`/savings/debts/${loan}/interest`)).status).toBe(404);
    expect((await h.me.post(`/savings/debts/${loan}/interest`, { amount: '1', date: '2026-12-05', note: '' })).status).toBe(404);
  });

  it('card statement interest entered by mistake can be opened from the card and deleted, then entered again', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 50_000 });
    expect((await h.me.post(`/savings/debts/${visa}/interest`, { amount: '45', date: '2026-12-05', note: '' })).status).toBe(303);
    const id = h.db.prepare("SELECT id FROM entries WHERE account_id = ? AND kind = 'interest'").pluck().get(visa) as number;
    const sheet = (await h.me.get(`/savings/debts/${visa}`, true)).text;
    expect(sheet).toContain(`href="/savings/debt-entries/${id}/delete"`);
    expect(sheet).toContain('Statement interest');
    expect(sheet).toContain('Tap a payment or statement interest to delete it');
    const again = await h.me.post(`/savings/debts/${visa}/interest`, { amount: '54', date: '2026-12-06', note: '' });
    expect(again.status).toBe(400);
    expect(again.text).toContain('tap that interest in its history and delete it');
    expect((await h.me.get(`/savings/debt-entries/${id}/delete`, true)).text).toContain('Delete this interest?');
    expect((await h.me.post(`/savings/debt-entries/${id}/delete`, {})).status).toBe(303);
    expect((await h.me.post(`/savings/debts/${visa}/interest`, { amount: '54', date: '2026-12-06', note: '' })).status).toBe(303);
    expect(bal(h.repo, visa)).toBe(55_400);
    // a loan's automatic interest stays read-only
    const loan = acct(h.repo, { name: 'Car loan', kind: 'loan', openingCents: 100_000, aprBp: 1200 });
    h.db.prepare("UPDATE accounts SET interest_through = '2026-10' WHERE id = ?").run(loan);
    h.repo.listAccounts('2026-12-17');
    const loanSheet = (await h.me.get(`/savings/debts/${loan}`, true)).text;
    expect(loanSheet).toContain('Interest');
    expect(loanSheet).not.toContain('/savings/debt-entries/');
    expect(loanSheet).not.toContain('statement interest');
  });

  it('the sheet shows history; a payment can be deleted after asking', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 50_000 });
    h.repo.createEntry({ date: '2026-12-10', amountCents: 4_500, categoryId: cat(h.repo, 'Eating out'), note: 'tacos', accountId: visa });
    const p = h.repo.recordPayment({ fromId: null, toId: visa, amountCents: 10_000, date: '2026-12-12' }, TODAY);
    if (!p.ok) throw new Error('pay');
    const sheet = (await h.me.get(`/savings/debts/${visa}`)).text;
    expect(sheet).toContain('Eating out');
    expect(sheet).toContain(`href="/entries/`); // card spending opens the entry
    expect(sheet).toContain(`href="/savings/debt-entries/${p.id}/delete"`);
    expect(sheet).toContain('Add interest');
    expect(sheet).toContain('Hide it'); // has history: hide, not delete
    const ask = (await h.me.get(`/savings/debt-entries/${p.id}/delete`)).text;
    expect(ask).toContain('Delete this payment?');
    expect(bal(h.repo, visa)).toBe(44_500);
    expect((await h.me.post(`/savings/debt-entries/${p.id}/delete`, {})).status).toBe(303);
    expect(bal(h.repo, visa)).toBe(54_500);
    expect((await h.me.get(`/savings/debt-entries/${p.id}/delete`)).status).toBe(404);
  });

  it('edits the details; a new "owed now" is a balance fix for today, not a new starting point', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 50_000, aprBp: 2499 });
    const form = (await h.me.get(`/savings/debts/${visa}/edit`)).text;
    expect(form).toContain('value="500.00"');
    expect(form).toContain('value="24.99"');
    const res = await h.me.post(`/savings/debts/${visa}`, { name: 'Visa Gold', owed: '450', rate: '19.99', minimum: '25', plan: '100', dueDay: '3', color: '#7F77DD' });
    expect(res.status).toBe(303);
    expect(h.repo.getAccount(visa, TODAY)).toMatchObject({ name: 'Visa Gold', openingCents: 50_000, balanceCents: 45_000, aprBp: 1999, minCents: 2_500, planCents: 10_000, dueDay: 3 });
    // the kind can't change
    await h.me.post(`/savings/debts/${visa}`, { kind: 'loan', name: 'Visa Gold', owed: '450', rate: '19.99', minimum: '', plan: '', dueDay: '', color: '#7F77DD' });
    expect(h.repo.getAccount(visa, TODAY)).toMatchObject({ kind: 'card', minCents: null, planCents: null, dueDay: null });
  });

  it('hide and show again; delete only when nothing was recorded', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 0 });
    const loan = acct(h.repo, { name: 'Loan', kind: 'loan', openingCents: 1_000 });
    h.repo.recordPayment({ fromId: null, toId: loan, amountCents: 100, date: TODAY }, TODAY);
    expect((await h.me.get(`/savings/debts/${visa}/delete`)).text).toContain('Delete Visa?');
    expect((await h.me.post(`/savings/debts/${visa}/delete`, {})).status).toBe(303);
    expect(h.repo.getAccount(visa, TODAY)).toBeUndefined();
    expect((await h.me.post(`/savings/debts/${loan}/delete`, {})).status).toBe(303); // has history: hidden instead
    expect(h.repo.getAccount(loan, TODAY)).toMatchObject({ archived: true });
    expect((await h.me.get('/savings')).text).toContain('Hidden cards &amp; loans');
    expect((await h.me.get(`/savings/debts/${loan}/pay`)).status).toBe(404); // no payments to a hidden one
    expect((await h.me.post(`/savings/debts/${loan}/restore`, {})).status).toBe(303);
    expect(h.repo.getAccount(loan, TODAY)).toMatchObject({ archived: false });
  });

  it('payoff goal: set from the card, shows on track or what to pay, edit and delete', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 120_000, planCents: 10_000 });
    expect((await h.me.get(`/savings/debts/${visa}`)).text).toContain(`href="/savings/debts/${visa}/goal"`);
    expect((await h.me.post(`/savings/debts/${visa}/goal`, { name: '', byMonth: '2027-05' })).status).toBe(303);
    const sheet = (await h.me.get(`/savings/debts/${visa}`)).text;
    expect(sheet).toContain('By May 2027');
    expect(sheet).toContain('behind'); // $100 a month doesn't clear $1,200 by May
    expect(sheet).toMatch(/Pay \$200\.00 a month to make it/); // $1,200 over Dec–May
    expect((await h.me.get('/savings')).text).toContain('Goal: paid off by May 2027');
    expect((await h.me.post(`/savings/debts/${visa}/goal`, { name: 'Debt-free', byMonth: '2028-12' })).status).toBe(303);
    expect(h.repo.listGoals(TODAY)).toEqual([expect.objectContaining({ kind: 'payoff', name: 'Debt-free', byMonth: '2028-12' })]);
    expect((await h.me.post(`/savings/debts/${visa}/goal`, { name: '', byMonth: '2028-13' })).status).toBe(400);
    expect((await h.me.post(`/savings/debts/${visa}/goal/delete`, {})).status).toBe(303);
    expect(h.repo.listGoals(TODAY)).toEqual([]);
    // the Savings goal list stays for savings goals only
    expect((await h.me.get('/savings')).text).not.toContain('Debt-free');
  });

  it("someone else's cards and loans are 404 everywhere", async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 10_000 });
    const p = h.repo.recordPayment({ fromId: null, toId: visa, amountCents: 100, date: TODAY }, TODAY);
    if (!p.ok) throw new Error('pay');
    for (const url of [`/savings/debts/${visa}`, `/savings/debts/${visa}/edit`, `/savings/debts/${visa}/pay`, `/savings/debts/${visa}/interest`,
      `/savings/debts/${visa}/goal`, `/savings/debts/${visa}/delete`, `/savings/debt-entries/${p.id}/delete`]) {
      expect((await h.sam.get(url)).status, url).toBe(404);
    }
    for (const url of [`/savings/debts/${visa}`, `/savings/debts/${visa}/pay`, `/savings/debts/${visa}/archive`, `/savings/debts/${visa}/delete`,
      `/savings/debt-entries/${p.id}/delete`, `/savings/debts/${visa}/goal`]) {
      expect((await h.sam.post(url, { amount: '1', date: TODAY, from: '', note: '', name: 'x', owed: '0', rate: '', minimum: '', plan: '', dueDay: '', color: '#7F77DD', byMonth: '' })).status, url).toBe(404);
    }
    expect(h.repo.getAccount(visa, TODAY)).toMatchObject({ name: 'Visa', archived: false, balanceCents: 9_900 });
    // and a savings account isn't a card
    const sav = acct(h.repo, { name: 'HYSA', kind: 'savings', openingCents: 1 });
    expect((await h.me.get(`/savings/debts/${sav}`)).status).toBe(404);
  });
});

describe('entry form: "Paid with"', () => {
  it('only shows when the person has a card', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    expect((await h.me.get('/add')).text).not.toContain('Paid with');
    acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 0 });
    const form = (await h.me.get('/add')).text;
    expect(form).toContain('Paid with');
    expect(form).toContain('<option value="">Cash or debit</option>');
  });

  it('card spending raises the card; editing moves it off; someone else\'s card is refused', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 0 });
    const groceries = String(cat(h.repo, 'Groceries'));
    expect((await h.me.post('/entries', { type: 'expense', amount: '45', date: TODAY, categoryId: groceries, note: '', repeat: 'never', accountId: String(visa) })).status).toBe(303);
    expect(bal(h.repo, visa)).toBe(4_500);
    const e = h.repo.listEntries('2026-12')[0]!;
    expect(e).toMatchObject({ accountId: visa, accountName: 'Visa' });
    expect((await h.me.get('/entries?month=2026-12')).text).toContain('Visa');
    expect((await h.me.get(`/entries/${e.id}/edit`)).text).toContain(`<option value="${visa}" selected>`);
    expect((await h.me.post(`/entries/${e.id}`, { type: 'expense', amount: '45', date: TODAY, categoryId: groceries, note: '', month: '2026-12', accountId: '' })).status).toBe(303);
    expect(bal(h.repo, visa)).toBe(0);
    // Sam can't put his spending on my card
    const samCat = String(h.db.prepare("SELECT c.id FROM categories c JOIN users u ON u.id = c.user_id WHERE u.username = 'sam' AND c.name = 'Groceries'").pluck().get() as number);
    const bad = await h.sam.post('/entries', { type: 'expense', amount: '1', date: TODAY, categoryId: samCat, note: '', repeat: 'never', accountId: String(visa) });
    expect(bad.status).toBe(400);
    expect(bad.text).toContain('Pick one of your cards');
    expect(bal(h.repo, visa)).toBe(0);
  });

  it("a hidden card or a loan can't be picked for new spending; a repeating entry can't be on a card", async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 0 });
    const loan = acct(h.repo, { name: 'Loan', kind: 'loan', openingCents: 0 });
    const groceries = String(cat(h.repo, 'Groceries'));
    const post = (accountId: number, repeat = 'never') =>
      h.me.post('/entries', { type: 'expense', amount: '1', date: TODAY, categoryId: groceries, note: '', repeat, accountId: String(accountId) });
    expect((await post(loan)).status).toBe(400);
    const rep = await post(visa, 'monthly');
    expect(rep.status).toBe(400);
    expect(rep.text).toContain('t be on a card yet');
    h.repo.setAccountArchived(visa, true);
    expect((await post(visa)).status).toBe(400);
    expect(h.repo.listEntries('2026-12')).toEqual([]);
  });

  it('a split can go on a card', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 0 });
    const p = new URLSearchParams({ _csrf: h.me.token, type: 'expense', amount: '50', date: TODAY, note: 'Target', repeat: 'never', split: '1', accountId: String(visa) });
    for (const [c, a] of [['Groceries', '30'], ['Shopping', '20']] as const) {
      p.append('partCat', String(cat(h.repo, c)));
      p.append('partAmount', a);
    }
    const res = await request(h.app).post('/entries').set('Cookie', h.me.cookie).type('form').send(p.toString());
    expect(res.status).toBe(303);
    expect(bal(h.repo, visa)).toBe(5_000);
  });
});

describe('Bills calendar and Coming up: card and loan payments', () => {
  it('shows each due day at the planned payment, and payments made', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const loan = acct(h.repo, { name: 'Car loan', kind: 'loan', openingCents: 100_000, planCents: 34_500, dueDay: 20 });
    acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 5_000, minCents: 3_500, dueDay: 28 });
    acct(h.repo, { name: 'No day', kind: 'card', openingCents: 5_000, minCents: 3_500 });
    acct(h.repo, { name: 'Paid off', kind: 'card', openingCents: 0, minCents: 3_500, dueDay: 2 });
    h.repo.recordPayment({ fromId: null, toId: loan, amountCents: 1_000, date: '2026-12-02' }, TODAY);
    const dec = (await h.me.get('/bills?month=2026-12')).text;
    expect(dec).toContain('Car loan payment');
    expect(dec).toContain('Visa payment');
    expect(dec).not.toContain('No day payment');
    expect(dec).not.toContain('Paid off payment');
    // paid on the 2nd already: December's due one is left out, the made one shows as Paid
    expect(dec).toMatch(/<small>Paid<\/small>/);
    expect(dec.match(/Car loan payment/g)).toHaveLength(1);
    expect(dec).toContain('$35.00');
    const jan = (await h.me.get('/bills?month=2027-01')).text;
    expect(jan).toContain('$345.00');
    expect(jan).toMatch(/<small>Due<\/small>/);
  });

  it('stops once it would be paid off, and never asks for more than is owed', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    acct(h.repo, { name: 'Small', kind: 'card', openingCents: 5_000, planCents: 3_000, dueDay: 20 });
    expect((await h.me.get('/bills?month=2026-12')).text).toContain('$30.00');
    expect((await h.me.get('/bills?month=2027-01')).text).toContain('$20.00'); // only what's left
    expect((await h.me.get('/bills?month=2027-02')).text).not.toContain('Small payment');
  });

  it('a payment missed this month (due day passed, nothing paid) is not counted as paid in later months', async () => {
    const h = await app('2026-12-20T12:00:00Z');
    // owes $300, plans $200 a month, due on the 5th; nothing paid in December
    acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 30_000, planCents: 20_000, dueDay: 5 }, '2026-11-01');
    const jan = (await h.me.get('/bills?month=2027-01')).text;
    expect(jan).toContain('$200.00'); // the full plan, not $100 left after a phantom December payment
    const feb = (await h.me.get('/bills?month=2027-02')).text;
    expect(feb).toContain('Visa payment'); // still owed after January
    expect(feb).toContain('$100.00');
    // the missed one isn't shown as due in the past either
    expect((await h.me.get('/bills?month=2026-12')).text).not.toContain('Visa payment');
  });

  it('paid early in the month before (Dec 30 for Jan 3): January\'s is not shown as still due', async () => {
    const h = await app('2026-12-31T12:00:00Z');
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 50_000, planCents: 10_000, dueDay: 3 }, '2026-11-01');
    h.repo.recordPayment({ fromId: null, toId: visa, amountCents: 10_000, date: '2026-12-02' }, '2026-12-02');
    h.repo.recordPayment({ fromId: null, toId: visa, amountCents: 10_000, date: '2026-12-30' }, '2026-12-30');
    expect((await h.me.get('/bills?month=2027-01')).text).not.toContain('Visa payment');
    expect((await h.me.get('/bills?month=2027-02')).text).toContain('Visa payment');
    expect((await h.me.get('/savings')).text).toContain('<p class="debt-status t-ok">Next payment made</p>');
  });

  it('Home "Coming up" includes a payment due this week, without a plus sign', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 50_000, minCents: 3_500, dueDay: 20 });
    const home = (await h.me.get('/')).text;
    expect(home).toMatch(/Visa payment \$35\.00 · Sun/);
  });
});
