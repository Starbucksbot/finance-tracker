import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/index.js';
import { createAuthRepo, createRepo, type Repo, type RequestScope, type ScopedUid } from '../src/db/repo.js';
import { attempt, cookieOf, makeApp, PASSWORD, signInAs } from './helpers.js';

// Repeated work taken off page views: badges are checked after saves (not on GETs), a page view
// sums account balances once, and a page view doesn't write the session row.

const DAY = 24 * 60 * 60 * 1000;
const cat = (r: Repo, name: string): number => {
  const c = r.listCategories({ includeArchived: true }).find((x) => x.name === name);
  if (!c) throw new Error(`no category ${name}`);
  return c.id;
};

/** Counts every statement prepared on `db` whose SQL contains one of the markers. */
function countSql(db: Db, markers: Record<string, string>) {
  const counts: Record<string, number> = Object.fromEntries(Object.keys(markers).map((k) => [k, 0]));
  const raw = db.prepare.bind(db);
  (db as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
    for (const [k, m] of Object.entries(markers)) if (sql.includes(m)) counts[k] = (counts[k] ?? 0) + 1;
    return raw(sql);
  };
  return {
    counts,
    reset: () => { for (const k of Object.keys(counts)) counts[k] = 0; },
  };
}
const CHECK_BADGES = 'SELECT MIN(b.month) FROM budgets b'; // only checkBadges runs this
const LIST_ACCOUNTS = 'FROM accounts a WHERE a.user_id = ? AND (? OR a.archived = 0)';

async function app(start = '2026-12-22T15:00:00Z') {
  let t = Date.parse(start);
  const ctx = makeApp({ TZ: 'UTC' }, undefined, () => t);
  const me = await signInAs(ctx, 'me', PASSWORD);
  return { ...ctx, me, repo: createRepo(ctx.db, ctx.userId), setNow: (iso: string) => { t = Date.parse(iso); } };
}
const badges = (db: Db, userId: number): string[] =>
  db.prepare('SELECT code FROM badges WHERE user_id = ? ORDER BY code').pluck().all(userId) as string[];

describe('badges: checked after saves, never on page views', () => {
  it('a deposit that reaches a goal step is celebrated on the next Home, once', async () => {
    const h = await app();
    const a = h.repo.createAccount({ name: 'Trip fund', kind: 'savings', openingCents: 0 }, '2026-12-01');
    if (!a.ok) throw new Error('acct');
    const g = h.repo.createGoal({ kind: 'save', accountId: a.id, name: 'Japan', targetCents: 100_000 }, '2026-12-01');
    if (!g.ok) throw new Error('goal');
    // a plain form post: a redirect, no page rendered with it
    const add = await h.me.post(`/savings/accounts/${a.id}/add`, { amount: '500', date: '2026-12-20', note: '' });
    expect(add.status).toBe(303);
    expect(badges(h.db, h.userId)).toEqual(expect.arrayContaining([`goal-${g.id}-25`, `goal-${g.id}-50`]));
    const home = (await h.me.get('/')).text;
    expect(home).toContain('class="celebrate"');
    expect(home).toContain('Japan · 50%');
    expect((await h.me.get('/')).text).not.toContain('class="celebrate"');
  });

  it('an htmx save that answers with the Savings list still celebrates in that answer', async () => {
    const h = await app();
    const a = h.repo.createAccount({ name: 'Trip fund', kind: 'savings', openingCents: 0 }, '2026-12-01');
    if (!a.ok) throw new Error('acct');
    h.repo.createGoal({ kind: 'save', accountId: a.id, name: 'Japan', targetCents: 100_000 }, '2026-12-01');
    const spy = countSql(h.db, { check: CHECK_BADGES });
    const add = await h.me.post(`/savings/accounts/${a.id}/add`, { amount: '750', date: '2026-12-20', note: '' }, true);
    expect(add.status).toBe(200);
    expect(add.text).toContain('Japan · 75%');
    expect(spy.counts['check']).toBe(1); // not again after it answered
  });

  it('an entry, a check-in: badges are up to date right after the answer', async () => {
    const h = await app();
    const res = await h.me.post('/entries', { type: 'expense', repeat: '', accountId: '', amount: '12.50', date: '2026-12-22', categoryId: String(cat(h.repo, 'Groceries')), note: '' });
    expect(res.status).toBeLessThan(400);
    expect(badges(h.db, h.userId)).toContain('first-entry');
    // a refused save checks nothing
    const spy = countSql(h.db, { check: CHECK_BADGES });
    const bad = await h.me.post('/entries', { type: 'expense', repeat: '', accountId: '', amount: '-1', date: '2026-12-22', categoryId: String(cat(h.repo, 'Groceries')), note: '' });
    expect(bad.status).toBe(400);
    expect(spy.counts['check']).toBe(0);
    for (const d of ['16', '17', '18', '19', '20', '21']) h.repo.checkIn(`2026-12-${d}`);
    expect(badges(h.db, h.userId)).not.toContain('streak-7');
    expect((await h.me.post('/checkin', {})).status).toBe(303);
    expect(badges(h.db, h.userId)).toContain('streak-7');
  });

  it('page views never call checkBadges', async () => {
    const h = await app();
    const a = h.repo.createAccount({ name: 'Trip fund', kind: 'savings', openingCents: 100_000 }, '2026-12-01');
    if (!a.ok) throw new Error('acct');
    h.repo.createGoal({ kind: 'save', accountId: a.id, name: 'Done', targetCents: 100_000 }, '2026-12-01');
    const spy = countSql(h.db, { check: CHECK_BADGES });
    for (const url of ['/', '/savings', '/progress', '/recap', '/year', '/entries', '/budgets']) {
      expect((await h.me.get(url)).status, url).toBe(200);
    }
    expect(spy.counts['check']).toBe(0);
    // so a milestone nobody saved toward waits for the notifier tick…
    expect((await h.me.get('/')).text).not.toContain('Done · reached');
    h.repo.checkBadges('2026-12-22'); // (what the tick does)
    expect((await h.me.get('/')).text).toContain('Done · reached');
  });

  it('push and failed writes leave badges alone', async () => {
    const h = await app();
    h.repo.createEntry({ date: '2026-12-22', amountCents: 100, categoryId: cat(h.repo, 'Groceries'), note: '' });
    const spy = countSql(h.db, { check: CHECK_BADGES });
    await request(h.app).post('/push/unsubscribe').set('Cookie', h.me.cookie).set('X-CSRF-Token', h.me.token)
      .send({ endpoint: 'https://fcm.googleapis.com/x' });
    expect(spy.counts['check']).toBe(0);
    expect(badges(h.db, h.userId)).toEqual([]);
  });
});

describe('balances: summed once per page view', () => {
  it('Home and Savings read the account list once; a save reads it fresh', async () => {
    const h = await app();
    const chk = h.repo.createAccount({ name: 'Checking', kind: 'checking', openingCents: 50_000 }, '2026-12-01');
    const sav = h.repo.createAccount({ name: 'HYSA', kind: 'savings', openingCents: 100_000, aprBp: 400 }, '2026-12-01');
    const card = h.repo.createAccount({ name: 'Visa', kind: 'card', openingCents: 20_000, aprBp: 2499 }, '2026-12-01');
    if (!chk.ok || !sav.ok || !card.ok) throw new Error('acct');
    h.repo.createGoal({ kind: 'save', accountId: sav.id, name: 'Trip', targetCents: 500_000 }, '2026-12-01');
    const spy = countSql(h.db, { list: LIST_ACCOUNTS });
    const before = (await h.me.get('/savings')).text;
    expect(spy.counts['list']).toBe(1);
    spy.reset();
    expect((await h.me.get('/')).status).toBe(200);
    expect(spy.counts['list']).toBe(1);
    // a deposit then a page view: the new balance, never a remembered one
    expect((await h.me.post(`/savings/accounts/${sav.id}/add`, { amount: '25', date: '2026-12-22', note: '' })).status).toBe(303);
    const after = (await h.me.get('/savings')).text;
    expect(before).toContain('$1,000.00');
    expect(after).toContain('$1,025.00');
  });

  it('the memo gives exactly what the query gives, archived ones included or not', () => {
    const db = openDb(':memory:');
    const r = createAuthRepo(db).createUser({ username: 'me', displayName: 'Me', passwordHash: 'h' });
    if (!r.ok) throw new Error('dup');
    const plain = createRepo(db, r.id);
    const ids = ['Zed', 'alpha', 'Beta'].map((name, i) => {
      const a = plain.createAccount({ name, kind: i === 1 ? 'loan' : 'savings', openingCents: 10_000 * (i + 1), aprBp: 500 }, '2026-10-01');
      if (!a.ok) throw new Error('acct');
      return a.id;
    });
    plain.setAccountArchived(ids[2] as number, true);
    db.prepare("UPDATE accounts SET interest_through = '2026-10'").run();
    let scope: RequestScope | undefined = { reads: new Map(), badgesChecked: false };
    const uid: ScopedUid = Object.assign(() => r.id, { scope: () => scope });
    const memo = createRepo(db, uid);
    const spy = countSql(db, { list: LIST_ACCOUNTS });
    const open1 = memo.listAccounts('2026-12-22'); // interest for Nov and Dec is added first
    const all1 = memo.listAccounts('2026-12-22', { includeArchived: true });
    expect(spy.counts['list']).toBe(1);
    expect(db.prepare("SELECT COUNT(*) FROM entries WHERE kind = 'interest'").pluck().get()).toBeGreaterThan(0);
    expect(open1).toEqual(plain.listAccounts('2026-12-22'));
    expect(all1).toEqual(plain.listAccounts('2026-12-22', { includeArchived: true }));
    expect(open1.map((a) => a.name)).toEqual(['Zed', 'alpha']);
    expect(all1.map((a) => a.name)).toEqual(['Beta', 'Zed', 'alpha']);
    // fresh objects each time
    (open1[0] as { balanceCents: number }).balanceCents = 1;
    expect(memo.listAccounts('2026-12-22')[0]?.balanceCents).not.toBe(1);
    // another day is read again; a write scope (reads: null) or no request never remembers
    spy.reset();
    memo.listAccounts('2026-12-23');
    expect(spy.counts['list']).toBe(1);
    scope = { reads: null, badgesChecked: false };
    memo.listAccounts('2026-12-22');
    memo.listAccounts('2026-12-22');
    scope = undefined;
    memo.listAccounts('2026-12-22');
    expect(spy.counts['list']).toBe(4);
  });
});

describe('debtsOverview: only this year is joined', () => {
  it('interest this year and paid this month are unchanged by older entries', () => {
    const db = openDb(':memory:');
    const u = createAuthRepo(db).createUser({ username: 'me', displayName: 'Me', passwordHash: 'h' });
    if (!u.ok) throw new Error('dup');
    const r = createRepo(db, u.id);
    const chk = r.createAccount({ name: 'Checking', kind: 'checking', openingCents: 1_000_000 }, '2025-01-01');
    const card = r.createAccount({ name: 'Visa', kind: 'card', openingCents: 100_000, aprBp: 2000 }, '2025-01-01');
    const old = r.createAccount({ name: 'Old card', kind: 'card', openingCents: 5_000 }, '2025-01-01');
    if (!chk.ok || !card.ok || !old.ok) throw new Error('acct');
    const pay = (to: number, cents: number, date: string): void => {
      const res = r.recordPayment({ fromId: chk.id, toId: to, amountCents: cents, date }, '2026-12-22');
      if (!res.ok) throw new Error(res.error);
    };
    pay(card.id, 1_000, '2025-12-31'); // last year
    pay(card.id, 2_000, '2026-11-30'); // last month
    pay(card.id, 3_000, '2026-12-01');
    pay(card.id, 4_000, '2026-12-22');
    pay(old.id, 500, '2025-06-01'); // nothing this year at all
    expect(r.recordCardInterest({ accountId: card.id, amountCents: 700, date: '2025-12-01' }).ok).toBe(true);
    expect(r.recordCardInterest({ accountId: card.id, amountCents: 800, date: '2026-01-01' }).ok).toBe(true);
    expect(r.recordCardInterest({ accountId: card.id, amountCents: 900, date: '2026-12-22' }).ok).toBe(true);
    const o = r.debtsOverview('2026-12-22');
    const visa = o.accounts.find((a) => a.id === card.id);
    expect(visa?.interestThisYearCents).toBe(1_700);
    expect(visa?.paidThisMonthCents).toBe(7_000);
    const gone = o.accounts.find((a) => a.id === old.id);
    expect(gone?.interestThisYearCents).toBe(0);
    expect(gone?.paidThisMonthCents).toBe(0);
    expect(gone?.balanceCents).toBe(4_500);
  });
});

describe('sessions: page views are pure reads', () => {
  it('the stored expiry is written only when it moves by more than a day; the cookie rolls every time', async () => {
    let t = Date.parse('2026-12-01T12:00:00Z');
    const { app: a, db } = makeApp({}, undefined, () => t);
    const { res } = await attempt(a, PASSWORD);
    const cookie = (cookieOf(res) ?? '').split(';')[0] as string;
    const stored = () => db.prepare('SELECT expires FROM sessions').pluck().get() as number;
    const signedInAt = stored();
    expect(signedInAt).toBe(t + 30 * DAY);
    const spy = countSql(db, { touch: 'UPDATE sessions SET expires' });
    t += 6 * 60 * 60 * 1000; // 6 h later
    const visit = await request(a).get('/').set('Cookie', cookie);
    expect(visit.status).toBe(200);
    expect(cookieOf(visit)).toMatch(/Expires=/); // the cookie still rolls
    const rolled = new Date(/Expires=([^;]+)/.exec(cookieOf(visit) ?? '')?.[1] as string).getTime();
    expect(rolled - Date.now()).toBeGreaterThan(29 * DAY); // (express-session's own clock)
    expect(stored()).toBe(signedInAt); // not written
    expect(spy.counts['touch']).toBe(1); // tried, conditionally
    t += 19 * 60 * 60 * 1000; // 25 h after signing in
    expect((await request(a).get('/').set('Cookie', cookie)).status).toBe(200);
    expect(stored()).toBe(t + 30 * DAY); // written
  });
});
