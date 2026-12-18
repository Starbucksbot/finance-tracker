import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { loadMigrations, migrate, openDb } from '../src/db/index.js';
import { createAuthRepo, createRepo, type Repo } from '../src/db/repo.js';

const TODAY = '2026-12-17';

/** Two people with their own repos. */
function setup() {
  const db = openDb(':memory:');
  const auth = createAuthRepo(db);
  const mk = (username: string): number => {
    const r = auth.createUser({ username, displayName: username, passwordHash: 'h' });
    if (!r.ok) throw new Error('dup');
    return r.id;
  };
  const meId = mk('me');
  const samId = mk('sam');
  const me = createRepo(db, meId);
  const sam = createRepo(db, samId);
  return { db, auth, me, sam, meId, samId };
}

const cat = (r: Repo, name: string): number => {
  const c = r.listCategories().find((x) => x.name === name);
  if (!c) throw new Error(`no ${name}`);
  return c.id;
};

/** Create an account and return its id (throws on failure). */
function acct(r: Repo, input: Parameters<Repo['createAccount']>[0], today = TODAY): number {
  const res = r.createAccount(input, today);
  if (!res.ok) throw new Error(`createAccount: ${res.error}`);
  return res.id;
}

const bal = (r: Repo, id: number, today = TODAY): number => r.getAccount(id, today)!.balanceCents;

/** Checking $2,846.12, Savings $8,450, Visa owing $1,240.55 at 24.99 %. */
function household() {
  const h = setup();
  const chk = acct(h.me, { name: 'Checking', kind: 'checking', openingCents: 284612 });
  const sav = acct(h.me, { name: 'Savings', kind: 'savings', openingCents: 845000, color: '#5DCAA5' });
  const visa = acct(h.me, { name: 'Visa', kind: 'card', openingCents: 124055, aprBp: 2499, planCents: 30000, minCents: 3500, dueDay: 28, color: '#F09595' });
  const car = acct(h.me, { name: 'Car loan', kind: 'loan', openingCents: 981240, aprBp: 640, planCents: 34500, dueDay: 20 });
  return { ...h, chk, sav, visa, car };
}

describe('money accounts', () => {
  it('lists cash first, then cards and loans, with balances', () => {
    const h = household();
    const list = h.me.listAccounts(TODAY);
    expect(list.map((a) => [a.name, a.kind, a.balanceCents])).toEqual([
      ['Checking', 'checking', 284612],
      ['Savings', 'savings', 845000],
      ['Visa', 'card', 124055],
      ['Car loan', 'loan', 981240],
    ]);
    expect(list[0]!.plan).toBeNull();
    expect(list[2]!.plan).toMatchObject({ paymentCents: 30000, months: 5, interestCents: 2583 });
  });

  it('names are unique per person (any case), but two people can both have "Checking"', () => {
    const h = household();
    expect(h.me.createAccount({ name: 'checking', kind: 'savings', openingCents: 0 }, TODAY)).toEqual({ ok: false, error: 'duplicate' });
    expect(h.sam.createAccount({ name: 'Checking', kind: 'checking', openingCents: 0 }, TODAY).ok).toBe(true);
    expect(h.me.updateAccount(h.sav, { name: 'CHECKING' })).toEqual({ ok: false, error: 'duplicate' });
  });

  it('refuses nonsense: debt fields on cash, owing less than zero, bad colours, empty names', () => {
    const h = setup();
    const bad = [
      { name: 'A', kind: 'card', openingCents: -1 },
      { name: '', kind: 'checking', openingCents: 0 },
      { name: 'x'.repeat(41), kind: 'checking', openingCents: 0 },
      { name: 'C', kind: 'checking', openingCents: 0, color: 'red' },
      { name: 'D', kind: 'loan', openingCents: 100, aprBp: 10001 },
      { name: 'E', kind: 'loan', openingCents: 100, dueDay: 32 },
      { name: 'F', kind: 'card', openingCents: 100, planCents: 0 },
    ] as const;
    for (const input of bad) expect(h.me.createAccount(input, TODAY), JSON.stringify(input)).toEqual({ ok: false, error: 'invalid' });
    // debt fields given for cash are simply dropped, not stored
    const id = acct(h.me, { name: 'Chk', kind: 'checking', openingCents: -2500, aprBp: 2000, planCents: 100 });
    expect(h.me.getAccount(id, TODAY)).toMatchObject({ aprBp: 0, planCents: null, balanceCents: -2500 });
    expect(h.me.updateAccount(id, { aprBp: 500 })).toEqual({ ok: false, error: 'invalid' });
    expect(h.me.updateAccount(9999, { name: 'x' })).toEqual({ ok: false, error: 'not_found' });
  });

  it('can be archived (hidden, kept) but not deleted once used', () => {
    const h = household();
    h.me.createEntry({ date: TODAY, amountCents: 500, categoryId: cat(h.me, 'Groceries'), note: '', accountId: h.chk });
    expect(h.me.deleteAccount(h.chk)).toBe('has_entries');
    expect(h.me.setAccountArchived(h.chk, true)).toBe(true);
    expect(h.me.listAccounts(TODAY).map((a) => a.name)).not.toContain('Checking');
    expect(h.me.listAccounts(TODAY, { includeArchived: true }).map((a) => a.name)).toContain('Checking');
    expect(h.me.deleteAccount(h.sav)).toBe('ok');
    expect(h.me.getAccount(h.sav, TODAY)).toBeUndefined();
  });
});

describe('balances follow what you log', () => {
  it('spending from checking lowers checking; income raises it', () => {
    const h = household();
    h.me.createEntry({ date: TODAY, amountCents: 6743, categoryId: cat(h.me, 'Groceries'), note: '', accountId: h.chk });
    h.me.createEntry({ date: TODAY, amountCents: 210000, categoryId: cat(h.me, 'Salary'), note: '', accountId: h.chk });
    expect(bal(h.me, h.chk)).toBe(284612 - 6743 + 210000);
  });

  it('spending on a card is spending AND raises what you owe on it', () => {
    const h = household();
    h.me.createEntry({ date: TODAY, amountCents: 4500, categoryId: cat(h.me, 'Eating out'), note: 'tacos', accountId: h.visa });
    expect(bal(h.me, h.visa)).toBe(124055 + 4500);
    expect(bal(h.me, h.chk)).toBe(284612);
    expect(h.me.monthTotals('2026-12').spentCents).toBe(4500);
    expect(h.me.spendingByCategory('2026-12')).toEqual([expect.objectContaining({ name: 'Eating out', cents: 4500 })]);
    expect(h.me.todaySummary(TODAY).spentTodayCents).toBe(4500);
  });

  it("income can't go onto a card or a loan, and spending can't come from a loan", () => {
    const h = household();
    expect(() => h.me.createEntry({ date: TODAY, amountCents: 100, categoryId: cat(h.me, 'Salary'), note: '', accountId: h.visa })).toThrow();
    expect(() => h.me.createEntry({ date: TODAY, amountCents: 100, categoryId: cat(h.me, 'Groceries'), note: '', accountId: h.car })).toThrow();
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM entries').get()).toEqual({ n: 0 });
  });

  it('entries without an account move no balance (old entries keep working)', () => {
    const h = household();
    h.me.createEntry({ date: TODAY, amountCents: 999, categoryId: cat(h.me, 'Rent'), note: '' });
    expect(h.me.listAccounts(TODAY).map((a) => a.balanceCents)).toEqual([284612, 845000, 124055, 981240]);
    expect(h.me.monthTotals('2026-12').spentCents).toBe(999);
  });

  it('a payment lowers the account it came from and the debt', () => {
    const h = household();
    const r = h.me.recordPayment({ fromId: h.chk, toId: h.visa, amountCents: 30000, date: TODAY }, TODAY);
    expect(r.ok).toBe(true);
    expect(bal(h.me, h.chk)).toBe(254612);
    expect(bal(h.me, h.visa)).toBe(94055);
    // a payment is not spending
    expect(h.me.monthTotals('2026-12').spentCents).toBe(0);
    expect(h.me.todaySummary(TODAY)).toMatchObject({ spentTodayCents: 0, paidTodayCents: 30000 });
  });

  it('payments: only from cash, only to a debt, never more than owed', () => {
    const h = household();
    const pay = (fromId: number, toId: number, amountCents: number) =>
      h.me.recordPayment({ fromId, toId, amountCents, date: TODAY }, TODAY);
    expect(pay(h.visa, h.car, 100)).toEqual({ ok: false, error: 'wrong_kind' });
    expect(pay(h.chk, h.sav, 100)).toEqual({ ok: false, error: 'wrong_kind' });
    expect(pay(h.chk, h.visa, 124056)).toEqual({ ok: false, error: 'more_than_owed' });
    expect(pay(h.chk, h.visa, 0)).toEqual({ ok: false, error: 'invalid' });
    expect(pay(h.chk, h.visa, 12.5)).toEqual({ ok: false, error: 'invalid' });
    expect(pay(h.chk, h.visa, 124055).ok).toBe(true); // paying it off exactly is fine
    expect(bal(h.me, h.visa)).toBe(0);
    expect(pay(h.chk, h.visa, 1)).toEqual({ ok: false, error: 'more_than_owed' });
  });

  it('moving money changes both accounts and is neither spending nor income', () => {
    const h = household();
    expect(h.me.recordTransfer({ fromId: h.sav, toId: h.chk, amountCents: 50000, date: TODAY }).ok).toBe(true);
    expect(bal(h.me, h.sav)).toBe(795000);
    expect(bal(h.me, h.chk)).toBe(334612);
    expect(h.me.monthTotals('2026-12')).toEqual({ incomeCents: 0, spentCents: 0, netCents: 0 });
    expect(h.me.recordTransfer({ fromId: h.chk, toId: h.chk, amountCents: 1, date: TODAY })).toEqual({ ok: false, error: 'same_account' });
    expect(h.me.recordTransfer({ fromId: h.chk, toId: h.visa, amountCents: 1, date: TODAY })).toEqual({ ok: false, error: 'wrong_kind' });
    // going below zero is allowed (overdraft); the bank says so, not us
    expect(h.me.recordTransfer({ fromId: h.chk, toId: h.sav, amountCents: 1_000_000, date: TODAY }).ok).toBe(true);
    expect(bal(h.me, h.chk)).toBe(334612 - 1_000_000);
  });

  it('"fix a balance" records the difference, either way, and never counts as spending', () => {
    const h = household();
    const r = h.me.setBalance({ accountId: h.chk, balanceCents: 280000, date: TODAY }, TODAY);
    expect(r.ok).toBe(true);
    expect(bal(h.me, h.chk)).toBe(280000);
    expect(h.me.setBalance({ accountId: h.chk, balanceCents: 290000, date: TODAY }, TODAY).ok).toBe(true);
    expect(bal(h.me, h.chk)).toBe(290000);
    expect(h.me.setBalance({ accountId: h.chk, balanceCents: 290000, date: TODAY }, TODAY)).toEqual({ ok: false, error: 'no_change' });
    expect(h.me.setBalance({ accountId: h.visa, balanceCents: 150000, date: TODAY }, TODAY).ok).toBe(true);
    expect(bal(h.me, h.visa)).toBe(150000);
    expect(h.me.setBalance({ accountId: h.visa, balanceCents: -1, date: TODAY }, TODAY)).toEqual({ ok: false, error: 'invalid' });
    expect(h.me.monthTotals('2026-12')).toEqual({ incomeCents: 0, spentCents: 0, netCents: 0 });
    const kinds = h.me.listDay(TODAY).map((a) => [a.kind, a.amountCents]);
    expect(kinds).toEqual([['adjust', 150000 - 124055], ['adjust', 10000], ['adjust', -4612]]);
  });

  it('undo = deleting the entry puts every balance back', () => {
    const h = household();
    const p = h.me.recordPayment({ fromId: h.chk, toId: h.visa, amountCents: 30000, date: TODAY }, TODAY);
    const t = h.me.recordTransfer({ fromId: h.sav, toId: h.chk, amountCents: 100, date: TODAY });
    const f = h.me.setBalance({ accountId: h.sav, balanceCents: 1, date: TODAY }, TODAY);
    const e = h.me.createEntry({ date: TODAY, amountCents: 700, categoryId: cat(h.me, 'Shopping'), note: '', accountId: h.visa });
    for (const id of [p.ok && p.id, t.ok && t.id, f.ok && f.id, e]) expect(h.me.deleteEntry(id as number)).toBe(true);
    expect(h.me.listAccounts(TODAY).map((a) => a.balanceCents)).toEqual([284612, 845000, 124055, 981240]);
  });

  it('editing an entry can move it to another account, or keep the one it had', () => {
    const h = household();
    const id = h.me.createEntry({ date: TODAY, amountCents: 1000, categoryId: cat(h.me, 'Groceries'), note: '', accountId: h.chk });
    expect(h.me.updateEntry(id, { date: TODAY, amountCents: 1500, categoryId: cat(h.me, 'Groceries'), note: '' })).toBe(true);
    expect(bal(h.me, h.chk)).toBe(284612 - 1500);
    expect(h.me.updateEntry(id, { date: TODAY, amountCents: 1500, categoryId: cat(h.me, 'Groceries'), note: '', accountId: h.visa })).toBe(true);
    expect(bal(h.me, h.chk)).toBe(284612);
    expect(bal(h.me, h.visa)).toBe(124055 + 1500);
    // can't turn card spending into income on the card
    expect(h.me.updateEntry(id, { date: TODAY, amountCents: 1500, categoryId: cat(h.me, 'Salary'), note: '' })).toBe(false);
    // an archived account it already uses is fine to keep; a newly picked one isn't
    h.me.setAccountArchived(h.visa, true);
    expect(h.me.updateEntry(id, { date: TODAY, amountCents: 1600, categoryId: cat(h.me, 'Groceries'), note: '' })).toBe(true);
    h.me.setAccountArchived(h.sav, true);
    expect(h.me.updateEntry(id, { date: TODAY, amountCents: 1600, categoryId: cat(h.me, 'Groceries'), note: '', accountId: h.sav })).toBe(false);
    // payments aren't edited through updateEntry
    const p = h.me.recordPayment({ fromId: h.chk, toId: h.car, amountCents: 100, date: TODAY }, TODAY);
    expect(p.ok).toBe(true);
    expect(h.me.updateEntry(p.ok ? p.id : 0, { date: TODAY, amountCents: 1, categoryId: cat(h.me, 'Groceries'), note: '' })).toBe(false);
  });

  it('archived accounts take no new payments, moves or fixes', () => {
    const h = household();
    h.me.setAccountArchived(h.visa, true);
    h.me.setAccountArchived(h.sav, true);
    expect(h.me.recordPayment({ fromId: h.chk, toId: h.visa, amountCents: 1, date: TODAY }, TODAY)).toEqual({ ok: false, error: 'not_found' });
    expect(h.me.recordTransfer({ fromId: h.chk, toId: h.sav, amountCents: 1, date: TODAY })).toEqual({ ok: false, error: 'not_found' });
    expect(h.me.setBalance({ accountId: h.sav, balanceCents: 1, date: TODAY }, TODAY)).toEqual({ ok: false, error: 'not_found' });
    expect(() => h.me.createEntry({ date: TODAY, amountCents: 1, categoryId: cat(h.me, 'Rent'), note: '', accountId: h.visa })).toThrow();
  });
});

describe('entries dated later', () => {
  it("count once their day comes, not before", () => {
    const h = household();
    h.me.createEntry({ date: '2027-01-01', amountCents: 100000, categoryId: cat(h.me, 'Rent'), note: '', accountId: h.chk });
    expect(bal(h.me, h.chk)).toBe(284612);
    expect(bal(h.me, h.chk, '2027-01-01')).toBe(184612);
  });

  it('"fix a balance" measures the difference on its own date, so later entries still land', () => {
    const h = household();
    h.me.createEntry({ date: '2027-01-01', amountCents: 100000, categoryId: cat(h.me, 'Rent'), note: '', accountId: h.chk });
    expect(h.me.setBalance({ accountId: h.chk, balanceCents: 300000, date: TODAY }, TODAY).ok).toBe(true);
    expect(bal(h.me, h.chk)).toBe(300000);
    expect(bal(h.me, h.chk, '2027-01-02')).toBe(200000);
  });

  it("a payment can't cover card spending that hasn't happened yet", () => {
    const h = household();
    h.me.createEntry({ date: '2027-01-05', amountCents: 50000, categoryId: cat(h.me, 'Shopping'), note: '', accountId: h.visa });
    expect(h.me.recordPayment({ fromId: h.chk, toId: h.visa, amountCents: 124056, date: TODAY }, TODAY)).toEqual({ ok: false, error: 'more_than_owed' });
    // dated on or after it, it can
    expect(h.me.recordPayment({ fromId: h.chk, toId: h.visa, amountCents: 174055, date: '2027-01-05' }, TODAY).ok).toBe(true);
  });
});

describe('loan interest (automatic)', () => {
  it('is added on the 1st of each month, once, in order, compounding', () => {
    const h = setup();
    const card = acct(h.me, { name: 'Card', kind: 'loan', openingCents: 100000, aprBp: 2400 }, '2026-10-15');
    expect(h.me.accrueInterest('2026-10-31')).toBe(0); // nothing until Nov 1
    expect(h.me.accrueInterest('2026-12-17')).toBe(2); // Nov 1 and Dec 1
    expect(h.me.accrueInterest('2026-12-17')).toBe(0); // never twice
    expect(h.me.listDay('2026-11-01').map((a) => [a.kind, a.amountCents])).toEqual([['interest', 2000]]);
    expect(h.me.listDay('2026-12-01').map((a) => [a.kind, a.amountCents])).toEqual([['interest', 2040]]);
    expect(bal(h.me, card, '2026-12-17')).toBe(104040);
  });

  it('uses the balance before the 1st: payments in the month lower next month\'s interest', () => {
    const h = setup();
    const chk = acct(h.me, { name: 'Chk', kind: 'checking', openingCents: 1_000_000 }, '2026-10-15');
    const card = acct(h.me, { name: 'Card', kind: 'loan', openingCents: 100000, aprBp: 2400 }, '2026-10-15');
    h.me.recordPayment({ fromId: chk, toId: card, amountCents: 50000, date: '2026-10-20' }, '2026-10-20');
    h.me.recordPayment({ fromId: chk, toId: card, amountCents: 10000, date: '2026-11-01' }, '2026-10-20'); // dated on the 1st: next month
    h.me.accrueInterest('2026-11-05');
    expect(h.me.listDay('2026-11-01').find((a) => a.kind === 'interest')?.amountCents).toBe(1000); // 2 % of $500
  });

  it('nothing owed or no APR: no interest', () => {
    const h = setup();
    const zero = acct(h.me, { name: 'Zero', kind: 'loan', openingCents: 0, aprBp: 2400 }, '2026-10-01');
    const free = acct(h.me, { name: 'Free', kind: 'loan', openingCents: 50000, aprBp: 0 }, '2026-10-01');
    expect(h.me.accrueInterest('2027-03-01')).toBe(0);
    expect([bal(h.me, zero, '2027-03-01'), bal(h.me, free, '2027-03-01')]).toEqual([0, 50000]);
  });

  it('an archived debt still grows: hiding it does not stop the interest', () => {
    const h = setup();
    const old = acct(h.me, { name: 'Old', kind: 'loan', openingCents: 100000, aprBp: 2400 }, '2026-10-01');
    h.me.setAccountArchived(old, true);
    expect(h.me.accrueInterest('2026-12-02')).toBe(2);
    h.me.setAccountArchived(old, false);
    expect(h.me.accrueInterest('2026-12-17')).toBe(0);
    expect(bal(h.me, old, '2026-12-17')).toBe(104040);
  });

  it("raising the APR later doesn't charge past months", () => {
    const h = setup();
    const loan = acct(h.me, { name: 'Loan', kind: 'loan', openingCents: 120000 }, '2026-06-10');
    h.me.accrueInterest('2026-12-17');
    h.me.updateAccount(loan, { aprBp: 1200 });
    expect(h.me.accrueInterest('2026-12-31')).toBe(0);
    expect(h.me.accrueInterest('2027-01-01')).toBe(1);
    expect(bal(h.me, loan, '2027-01-01')).toBe(121200);
  });

  it('a card paid down to a credit balance earns nothing', () => {
    const h = setup();
    const card = acct(h.me, { name: 'Card', kind: 'loan', openingCents: 1000, aprBp: 2400 }, '2026-10-01');
    h.me.setBalance({ accountId: card, balanceCents: 0, date: '2026-10-05' }, '2026-10-05');
    expect(h.me.accrueInterest('2027-02-01')).toBe(0);
  });

  it('the database refuses a second interest entry for the same month', () => {
    const h = setup();
    const card = acct(h.me, { name: 'Card', kind: 'loan', openingCents: 100000, aprBp: 2400 }, '2026-10-15');
    h.me.accrueInterest('2026-11-02');
    expect(() =>
      h.db.prepare("INSERT INTO entries (user_id, kind, date, amount_cents, account_id) VALUES (?, 'interest', '2026-11-20', 5, ?)").run(h.meId, card),
    ).toThrow(/UNIQUE/);
  });

  it('listing accounts adds what is due first', () => {
    const h = setup();
    const card = acct(h.me, { name: 'Card', kind: 'loan', openingCents: 100000, aprBp: 2400 }, '2026-10-15');
    expect(h.me.listAccounts('2026-11-01').find((a) => a.id === card)?.balanceCents).toBe(102000);
  });
});

describe('card interest comes from the statement', () => {
  it('cards never grow on their own, even with an APR (paid in full = no interest)', () => {
    const h = setup();
    const chk = acct(h.me, { name: 'Chk', kind: 'checking', openingCents: 1_000_000 }, '2026-10-15');
    const card = acct(h.me, { name: 'Card', kind: 'card', openingCents: 0, aprBp: 2499 }, '2026-10-15');
    h.me.createEntry({ date: '2026-10-20', amountCents: 100000, categoryId: cat(h.me, 'Shopping'), note: '', accountId: card });
    h.me.recordPayment({ fromId: chk, toId: card, amountCents: 100000, date: '2026-11-10' }, '2026-11-10');
    expect(h.me.accrueInterest('2027-02-01')).toBe(0);
    expect(bal(h.me, card, '2027-02-01')).toBe(0);
    // the projection still uses the APR
    expect(h.me.getAccount(card, '2027-02-01')!.aprBp).toBe(2499);
  });

  it('statement interest raises what is owed, once per card per month', () => {
    const h = household();
    const r = h.me.recordCardInterest({ accountId: h.visa, amountCents: 2583, date: '2026-12-05' });
    expect(r.ok).toBe(true);
    expect(bal(h.me, h.visa)).toBe(124055 + 2583);
    expect(h.me.monthTotals('2026-12').spentCents).toBe(0); // not spending
    expect(h.me.recordCardInterest({ accountId: h.visa, amountCents: 100, date: '2026-12-28' })).toEqual({ ok: false, error: 'duplicate' });
    expect(h.me.recordCardInterest({ accountId: h.visa, amountCents: 100, date: '2027-01-05' }).ok).toBe(true);
    // undo works like any entry
    expect(h.me.deleteEntry(r.ok ? r.id : 0)).toBe(true);
  });

  it('only on cards, only your own, only sensible amounts', () => {
    const h = household();
    expect(h.me.recordCardInterest({ accountId: h.car, amountCents: 100, date: TODAY })).toEqual({ ok: false, error: 'wrong_kind' });
    expect(h.me.recordCardInterest({ accountId: h.chk, amountCents: 100, date: TODAY })).toEqual({ ok: false, error: 'wrong_kind' });
    expect(h.me.recordCardInterest({ accountId: h.visa, amountCents: 0, date: TODAY })).toEqual({ ok: false, error: 'invalid' });
    expect(h.sam.recordCardInterest({ accountId: h.visa, amountCents: 100, date: TODAY })).toEqual({ ok: false, error: 'not_found' });
    h.me.setAccountArchived(h.visa, true);
    expect(h.me.recordCardInterest({ accountId: h.visa, amountCents: 100, date: TODAY })).toEqual({ ok: false, error: 'not_found' });
  });
});

describe('today', () => {
  it('spent, earned, paid today and the daily allowance (one rule)', () => {
    const h = household();
    h.me.setBudget(cat(h.me, 'Groceries'), '2026-12', 200000);
    h.me.setBudget(cat(h.me, 'Eating out'), '2026-12', 80000);
    h.me.setBudget(cat(h.me, 'Eating out'), '2026-11', 99999); // other month: ignored
    h.me.createEntry({ date: '2026-12-03', amountCents: 141322, categoryId: cat(h.me, 'Groceries'), note: '', accountId: h.chk });
    h.me.createEntry({ date: TODAY, amountCents: 6743, categoryId: cat(h.me, 'Groceries'), note: '', accountId: h.visa });
    h.me.createEntry({ date: TODAY, amountCents: 210000, categoryId: cat(h.me, 'Salary'), note: '', accountId: h.chk });
    h.me.createEntry({ date: '2026-11-30', amountCents: 50000, categoryId: cat(h.me, 'Rent'), note: '' });
    h.me.recordPayment({ fromId: h.chk, toId: h.visa, amountCents: 30000, date: TODAY }, TODAY);
    const t = h.me.todaySummary(TODAY);
    expect(t).toEqual({
      spentTodayCents: 6743,
      earnedTodayCents: 210000,
      paidTodayCents: 30000,
      spentThisMonthCents: 141322 + 6743,
      monthBudgetCents: 280000,
      daysLeft: 15,
      dailyCents: Math.floor((280000 - 141322) / 15),
      leftTodayCents: Math.floor((280000 - 141322) / 15) - 6743,
    });
  });

  it('listDay shows every kind of entry with names', () => {
    const h = household();
    h.me.createEntry({ date: TODAY, amountCents: 500, categoryId: cat(h.me, 'Groceries'), note: 'milk', accountId: h.visa });
    h.me.recordPayment({ fromId: h.chk, toId: h.visa, amountCents: 1000, date: TODAY }, TODAY);
    h.me.recordTransfer({ fromId: h.chk, toId: h.sav, amountCents: 2000, date: TODAY });
    const day = h.me.listDay(TODAY);
    expect(day.map((a) => [a.kind, a.categoryName, a.accountName, a.toAccountName])).toEqual([
      ['transfer', null, 'Checking', 'Savings'],
      ['payment', null, 'Checking', 'Visa'],
      ['expense', 'Groceries', 'Visa', null],
    ]);
    expect(h.me.listDay('2026-12-16')).toEqual([]);
  });
});

describe('goals', () => {
  it('payoff: progress from where it started, on track at the planned payment', () => {
    const h = household();
    const g = h.me.createGoal({ kind: 'payoff', accountId: h.visa, byMonth: '2027-05' }, TODAY);
    expect(g.ok).toBe(true);
    h.me.recordPayment({ fromId: h.chk, toId: h.visa, amountCents: 30000, date: TODAY }, TODAY);
    const [goal] = h.me.listGoals(TODAY);
    expect(goal).toMatchObject({ kind: 'payoff', accountName: 'Visa', startCents: 124055, currentCents: 94055 });
    expect(goal!.progress.status).toBe('on_track');
    expect(goal!.progress.pct).toBeCloseTo(30000 / 124055);
    expect(goal!.plan).toMatchObject({ paymentCents: 30000 });
  });

  it('save: target and percent from the savings balance', () => {
    const h = household();
    expect(h.me.createGoal({ kind: 'save', accountId: h.sav, name: 'Emergency fund', targetCents: 1_000_000, byMonth: '2027-06' }, TODAY).ok).toBe(true);
    const [goal] = h.me.listGoals(TODAY);
    expect(goal).toMatchObject({ name: 'Emergency fund', targetCents: 1_000_000, currentCents: 845000 });
    expect(goal!.progress.pct).toBeCloseTo(0.845);
    expect(goal!.progress.neededCents).toBe(Math.ceil(155000 / 7));
  });

  it('wrong account kinds, nothing owed, missing target: refused', () => {
    const h = household();
    expect(h.me.createGoal({ kind: 'payoff', accountId: h.chk }, TODAY)).toEqual({ ok: false, error: 'wrong_kind' });
    expect(h.me.createGoal({ kind: 'save', accountId: h.visa, targetCents: 1 }, TODAY)).toEqual({ ok: false, error: 'wrong_kind' });
    expect(h.me.createGoal({ kind: 'save', accountId: h.sav }, TODAY)).toEqual({ ok: false, error: 'invalid' });
    expect(h.me.createGoal({ kind: 'save', accountId: h.sav, targetCents: 100, byMonth: '2027-13' }, TODAY)).toEqual({ ok: false, error: 'invalid' });
    expect(h.me.updateGoal(1, { byMonth: '2027-00' })).toEqual({ ok: false, error: 'not_found' });
    h.me.setBalance({ accountId: h.visa, balanceCents: 0, date: TODAY }, TODAY);
    expect(h.me.createGoal({ kind: 'payoff', accountId: h.visa }, TODAY)).toEqual({ ok: false, error: 'nothing_owed' });
  });

  it('can be edited and deleted; deleting an unused account takes its goals', () => {
    const h = household();
    const g = h.me.createGoal({ kind: 'save', accountId: h.sav, targetCents: 1_000_000 }, TODAY);
    const id = g.ok ? g.id : 0;
    expect(h.me.updateGoal(id, { targetCents: 900_000, byMonth: '2027-03', name: 'Fund' }).ok).toBe(true);
    expect(h.me.listGoals(TODAY)[0]).toMatchObject({ targetCents: 900_000, byMonth: '2027-03', name: 'Fund' });
    expect(h.me.updateGoal(id, { byMonth: null }).ok).toBe(true);
    expect(h.me.listGoals(TODAY)[0]!.byMonth).toBeNull();
    expect(h.me.deleteAccount(h.sav)).toBe('ok');
    expect(h.me.listGoals(TODAY)).toEqual([]);
    const g2 = h.me.createGoal({ kind: 'payoff', accountId: h.car }, TODAY);
    expect(h.me.deleteGoal(g2.ok ? g2.id : 0)).toBe(true);
    expect(h.me.deleteGoal(g2.ok ? g2.id : 0)).toBe(false);
  });
});

describe('privacy: nobody can see or touch another person\'s money', () => {
  it("someone else's accounts, entries and goals are invisible", () => {
    const h = household();
    h.me.createGoal({ kind: 'payoff', accountId: h.visa }, TODAY);
    h.me.createEntry({ date: TODAY, amountCents: 500, categoryId: cat(h.me, 'Groceries'), note: 'mine', accountId: h.chk });
    h.me.recordPayment({ fromId: h.chk, toId: h.visa, amountCents: 100, date: TODAY }, TODAY);
    expect(h.sam.listAccounts(TODAY, { includeArchived: true })).toEqual([]);
    expect(h.sam.getAccount(h.chk, TODAY)).toBeUndefined();
    expect(h.sam.listGoals(TODAY)).toEqual([]);
    expect(h.sam.listDay(TODAY)).toEqual([]);
    expect(h.sam.todaySummary(TODAY)).toMatchObject({ spentTodayCents: 0, paidTodayCents: 0 });
  });

  it("can't pay, move, fix, spend from, edit, archive, delete or set goals on them", () => {
    const h = household();
    const samChk = acct(h.sam, { name: 'Sam checking', kind: 'checking', openingCents: 100000 });
    const samCard = acct(h.sam, { name: 'Sam card', kind: 'card', openingCents: 5000 });
    expect(h.sam.recordPayment({ fromId: h.chk, toId: samCard, amountCents: 100, date: TODAY }, TODAY)).toEqual({ ok: false, error: 'not_found' });
    expect(h.sam.recordPayment({ fromId: samChk, toId: h.visa, amountCents: 100, date: TODAY }, TODAY)).toEqual({ ok: false, error: 'not_found' });
    expect(h.sam.recordTransfer({ fromId: samChk, toId: h.sav, amountCents: 100, date: TODAY })).toEqual({ ok: false, error: 'not_found' });
    expect(h.sam.recordTransfer({ fromId: h.sav, toId: samChk, amountCents: 100, date: TODAY })).toEqual({ ok: false, error: 'not_found' });
    expect(h.sam.setBalance({ accountId: h.chk, balanceCents: 0, date: TODAY }, TODAY)).toEqual({ ok: false, error: 'not_found' });
    expect(() => h.sam.createEntry({ date: TODAY, amountCents: 1, categoryId: cat(h.sam, 'Rent'), note: '', accountId: h.visa })).toThrow();
    expect(h.sam.updateAccount(h.chk, { name: 'mine now' })).toEqual({ ok: false, error: 'not_found' });
    expect(h.sam.setAccountArchived(h.chk, true)).toBe(false);
    expect(h.sam.deleteAccount(h.sav)).toBe('not_found');
    expect(h.sam.createGoal({ kind: 'payoff', accountId: h.visa }, TODAY)).toEqual({ ok: false, error: 'not_found' });
    expect(h.me.listAccounts(TODAY).map((a) => [a.name, a.balanceCents, a.archived])).toEqual([
      ['Checking', 284612, false], ['Savings', 845000, false], ['Visa', 124055, false], ['Car loan', 981240, false],
    ]);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM entries').get()).toEqual({ n: 0 });
  });

  it("can't undo, edit or delete someone else's entries or goals", () => {
    const h = household();
    const p = h.me.recordPayment({ fromId: h.chk, toId: h.visa, amountCents: 100, date: TODAY }, TODAY);
    const e = h.me.createEntry({ date: TODAY, amountCents: 500, categoryId: cat(h.me, 'Groceries'), note: '', accountId: h.chk });
    const g = h.me.createGoal({ kind: 'payoff', accountId: h.visa }, TODAY);
    expect([p.ok, g.ok]).toEqual([true, true]);
    expect(h.sam.deleteEntry(p.ok ? p.id : 0)).toBe(false);
    expect(h.sam.deleteEntry(e)).toBe(false);
    expect(h.sam.updateEntry(e, { date: TODAY, amountCents: 1, categoryId: cat(h.sam, 'Groceries'), note: '' })).toBe(false);
    expect(h.sam.deleteGoal(g.ok ? g.id : 0)).toBe(false);
    expect(h.sam.updateGoal(g.ok ? g.id : 0, { name: 'x' })).toEqual({ ok: false, error: 'not_found' });
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM entries').get()).toEqual({ n: 2 });
  });

  it("one person's interest run never touches another's debts", () => {
    const h = setup();
    const mine = acct(h.me, { name: 'Card', kind: 'loan', openingCents: 100000, aprBp: 2400 }, '2026-10-15');
    const sams = acct(h.sam, { name: 'Card', kind: 'loan', openingCents: 100000, aprBp: 2400 }, '2026-10-15');
    expect(h.me.accrueInterest('2026-12-17')).toBe(2);
    expect(bal(h.me, mine, '2026-12-17')).toBe(104040);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM entries WHERE account_id = ?').get(sams)).toEqual({ n: 0 });
  });

  it('removing a person removes all their money data, nobody else\'s', () => {
    const h = household();
    const samChk = acct(h.sam, { name: 'Sam checking', kind: 'checking', openingCents: 100000 });
    h.sam.createEntry({ date: TODAY, amountCents: 100, categoryId: cat(h.sam, 'Rent'), note: '', accountId: samChk });
    h.me.recordPayment({ fromId: h.chk, toId: h.visa, amountCents: 100, date: TODAY }, TODAY);
    h.me.createEntry({ date: TODAY, amountCents: 100, categoryId: cat(h.me, 'Rent'), note: '', accountId: h.chk });
    h.me.createGoal({ kind: 'payoff', accountId: h.visa }, TODAY);
    expect(h.auth.deleteUser(h.meId)).toBe(true);
    for (const t of ['accounts', 'goals']) expect(h.db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id = ?`).get(h.meId)).toEqual({ n: 0 });
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM entries').get()).toEqual({ n: 1 });
    expect(h.sam.listAccounts(TODAY)[0]!.balanceCents).toBe(99900);
    expect(h.auth.listUsers().map((u) => [u.username, u.entries])).toEqual([['sam', 1]]);
  });
});

describe('migration 5', () => {
  it('keeps every old entry, gives it an owner and kind, and old totals stay the same', () => {
    const db = new Database(':memory:');
    const all = loadMigrations();
    migrate(db, all.slice(0, 4));
    // A version-4 database as the previous release left it.
    const uid = Number(db.prepare("INSERT INTO users (username, display_name, password_hash) VALUES ('me', 'Me', 'h')").run().lastInsertRowid);
    const addCat = db.prepare('INSERT INTO categories (user_id, name, kind) VALUES (?, ?, ?)');
    const groceries = Number(addCat.run(uid, 'Groceries', 'expense').lastInsertRowid);
    const salary = Number(addCat.run(uid, 'Salary', 'income').lastInsertRowid);
    const ins = db.prepare('INSERT INTO entries (date, amount_cents, category_id, note) VALUES (?, ?, ?, ?)');
    ins.run('2026-03-01', 1234, groceries, 'old spend');
    ins.run('2026-03-02', 500000, salary, 'old pay');
    db.pragma('foreign_keys = ON');

    migrate(db);
    db.pragma('foreign_keys = ON');
    expect(db.pragma('user_version', { simple: true })).toBe(loadMigrations().length);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.prepare('SELECT user_id, kind, account_id, note FROM entries ORDER BY id').all()).toEqual([
      { user_id: uid, kind: 'expense', account_id: null, note: 'old spend' },
      { user_id: uid, kind: 'income', account_id: null, note: 'old pay' },
    ]);
    const repo = createRepo(db, uid);
    expect(repo.monthTotals('2026-03')).toEqual({ incomeCents: 500000, spentCents: 1234, netCents: 498766 });
    expect(repo.listEntries('2026-03').map((e) => e.note)).toEqual(['old pay', 'old spend']);
  });

  it('the database itself refuses broken entries', () => {
    const { db, meId, me } = household();
    const run = (sql: string) => () => db.prepare(sql).run();
    const g = cat(me, 'Groceries');
    expect(run(`INSERT INTO entries (user_id, kind, date, amount_cents) VALUES (${meId}, 'expense', '2026-12-01', 5)`)).toThrow(/CHECK/); // no category
    // only the "no category on a payment / interest / fix" rule is broken in these three
    expect(run(`INSERT INTO entries (user_id, kind, date, amount_cents, category_id, account_id, to_account_id) VALUES (${meId}, 'payment', '2026-12-01', 5, ${g}, 1, 3)`)).toThrow(/CHECK/);
    expect(run(`INSERT INTO entries (user_id, kind, date, amount_cents, category_id, account_id) VALUES (${meId}, 'interest', '2026-12-01', 5, ${g}, 3)`)).toThrow(/CHECK/);
    expect(run(`INSERT INTO entries (user_id, kind, date, amount_cents, category_id, account_id) VALUES (${meId}, 'adjust', '2026-12-01', 5, ${g}, 1)`)).toThrow(/CHECK/);
    expect(run(`INSERT INTO entries (user_id, kind, date, amount_cents, account_id, to_account_id) VALUES (${meId}, 'payment', '2026-12-01', 5, 1, 3)`)).not.toThrow();
    expect(run(`INSERT INTO entries (user_id, kind, date, amount_cents, account_id) VALUES (${meId}, 'payment', '2026-12-01', 5, 1)`)).toThrow(/CHECK/); // no to-account
    expect(run(`INSERT INTO entries (user_id, kind, date, amount_cents, account_id, to_account_id) VALUES (${meId}, 'transfer', '2026-12-01', 5, 1, 1)`)).toThrow(/CHECK/);
    expect(run(`INSERT INTO entries (user_id, kind, date, amount_cents, account_id) VALUES (${meId}, 'interest', '2026-12-01', -5, 1)`)).toThrow(/CHECK/);
    expect(run(`INSERT INTO entries (user_id, kind, date, amount_cents, account_id) VALUES (${meId}, 'adjust', '2026-12-01', 0, 1)`)).toThrow(/CHECK/);
    expect(run(`INSERT INTO entries (user_id, kind, date, amount_cents, account_id) VALUES (${meId}, 'adjust', '2026-12-01', -5, 1)`)).not.toThrow();
  });
});

describe('one ownership rule', () => {
  it('payments, moves, fixes and interest never show up as spending, income or entries', () => {
    const h = household();
    h.me.createEntry({ date: TODAY, amountCents: 1000, categoryId: cat(h.me, 'Groceries'), note: 'real', accountId: h.chk });
    h.me.recordPayment({ fromId: h.chk, toId: h.visa, amountCents: 5000, date: TODAY }, TODAY);
    h.me.recordTransfer({ fromId: h.sav, toId: h.chk, amountCents: 7000, date: TODAY });
    h.me.setBalance({ accountId: h.sav, balanceCents: 1, date: TODAY }, TODAY);
    h.me.recordCardInterest({ accountId: h.visa, amountCents: 300, date: TODAY });
    expect(h.me.monthTotals('2026-12')).toEqual({ incomeCents: 0, spentCents: 1000, netCents: -1000 });
    expect(h.me.spendingByCategory('2026-12').map((s) => s.cents)).toEqual([1000]);
    expect(h.me.spendingSeries('2026-12', 1)).toEqual([{ month: '2026-12', cents: 1000 }]);
    expect(h.me.listEntries('2026-12').map((e) => e.note)).toEqual(['real']);
    expect(h.me.listEntriesBetween('2026-12', '2026-12')).toHaveLength(1);
    expect(h.me.countEntriesBetween('2026-12', '2026-12')).toBe(1);
    // and "spent this month" agrees between the overview and today's line
    expect(h.me.todaySummary(TODAY).spentThisMonthCents).toBe(h.me.monthTotals('2026-12').spentCents);
  });
});
