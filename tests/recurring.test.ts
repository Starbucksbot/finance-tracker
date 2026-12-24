import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/index.js';
import { createAuthRepo, createRepo, type Repo } from '../src/db/repo.js';
import {
  advance,
  catchUp,
  dayInMonth,
  daysInMonth,
  dueDates,
  firstOnOrAfter,
  runRecurring,
  scheduleFrom,
  scheduleLabel,
  weekdayOf,
  type Schedule,
} from '../src/recurring.js';
import { PASSWORD, addUser, makeApp, signInAs } from './helpers.js';

// ---------- date math ----------

describe('recurring date math', () => {
  it('knows month lengths, leap years included', () => {
    expect(daysInMonth('2026-01')).toBe(31);
    expect(daysInMonth('2026-02')).toBe(28);
    expect(daysInMonth('2028-02')).toBe(29);
    expect(daysInMonth('2100-02')).toBe(28); // not a leap year
    expect(daysInMonth('2000-02')).toBe(29);
    expect(daysInMonth('2026-04')).toBe(30);
  });

  it('clamps the day to the end of the month', () => {
    expect(dayInMonth('2026-02', 31)).toBe('2026-02-28');
    expect(dayInMonth('2028-02', 31)).toBe('2028-02-29');
    expect(dayInMonth('2026-04', 31)).toBe('2026-04-30');
    expect(dayInMonth('2026-03', 1)).toBe('2026-03-01');
  });

  it('monthly on the 31st: Jan 31 → Feb 28 → Mar 31 → Apr 30', () => {
    const s: Schedule = { cadence: 'monthly', day: 31 };
    const seen: string[] = [];
    let d = '2026-01-31';
    for (let i = 0; i < 4; i++) {
      seen.push(d);
      d = advance(s, d);
    }
    expect(seen).toEqual(['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30']);
    expect(advance(s, '2028-01-31')).toBe('2028-02-29');
    expect(advance({ cadence: 'monthly', day: 15 }, '2026-12-15')).toBe('2027-01-15'); // year end
  });

  it('weekly is +7 days and biweekly +14, across month and year ends', () => {
    expect(advance({ cadence: 'weekly', day: 1 }, '2026-12-28')).toBe('2027-01-04');
    expect(advance({ cadence: 'biweekly', day: 5 }, '2026-12-25')).toBe('2027-01-08');
    expect(advance({ cadence: 'weekly', day: 6 }, '2028-02-26')).toBe('2028-03-04'); // through Feb 29
  });

  it('works out a schedule from a first date', () => {
    expect(scheduleFrom('monthly', '2026-03-31')).toEqual({ cadence: 'monthly', day: 31 });
    expect(weekdayOf('2026-12-22')).toBe(2); // a Tuesday
    expect(scheduleFrom('weekly', '2026-12-22')).toEqual({ cadence: 'weekly', day: 2 });
  });

  it('finds the first matching date on or after a day', () => {
    expect(firstOnOrAfter({ cadence: 'monthly', day: 1 }, '2026-03-01')).toBe('2026-03-01');
    expect(firstOnOrAfter({ cadence: 'monthly', day: 1 }, '2026-03-02')).toBe('2026-04-01');
    expect(firstOnOrAfter({ cadence: 'monthly', day: 31 }, '2026-02-10')).toBe('2026-02-28');
    expect(firstOnOrAfter({ cadence: 'weekly', day: 2 }, '2026-12-22')).toBe('2026-12-22');
    expect(firstOnOrAfter({ cadence: 'weekly', day: 1 }, '2026-12-22')).toBe('2026-12-28');
  });

  it('catches up keeping the rhythm', () => {
    expect(catchUp({ cadence: 'biweekly', day: 5 }, '2026-01-02', '2026-01-20')).toBe('2026-01-30');
    expect(catchUp({ cadence: 'monthly', day: 31 }, '2026-01-31', '2026-03-05')).toBe('2026-03-31');
    expect(catchUp({ cadence: 'weekly', day: 5 }, '2026-02-06', '2026-01-01')).toBe('2026-02-06'); // already ahead
  });

  it('lists due dates up to today, capped', () => {
    expect(dueDates({ cadence: 'monthly', day: 31 }, '2026-01-31', '2026-04-29')).toEqual({
      dates: ['2026-01-31', '2026-02-28', '2026-03-31'],
      next: '2026-04-30',
    });
    expect(dueDates({ cadence: 'weekly', day: 1 }, '2026-01-05', '2026-01-04')).toEqual({ dates: [], next: '2026-01-05' });
    const capped = dueDates({ cadence: 'weekly', day: 1 }, '2000-01-03', '2026-01-01', 3);
    expect(capped).toEqual({ dates: ['2000-01-03', '2000-01-10', '2000-01-17'], next: '2000-01-24' });
  });

  it('labels schedules in words', () => {
    expect(scheduleLabel({ cadence: 'monthly', day: 1 })).toBe('Every month on the 1st');
    expect(scheduleLabel({ cadence: 'monthly', day: 2 })).toBe('Every month on the 2nd');
    expect(scheduleLabel({ cadence: 'monthly', day: 3 })).toBe('Every month on the 3rd');
    expect(scheduleLabel({ cadence: 'monthly', day: 11 })).toBe('Every month on the 11th');
    expect(scheduleLabel({ cadence: 'monthly', day: 22 })).toBe('Every month on the 22nd');
    expect(scheduleLabel({ cadence: 'monthly', day: 31 })).toBe('Every month on the last day');
    expect(scheduleLabel({ cadence: 'weekly', day: 1 })).toBe('Every week on Monday');
    expect(scheduleLabel({ cadence: 'biweekly', day: 5 })).toBe('Every 2 weeks on Friday');
  });
});

// ---------- repo ----------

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

const cat = (r: Repo, name: string): number => r.listCategories().find((c) => c.name === name)!.id;

function rule(r: Repo, over: Partial<Parameters<Repo['createRecurring']>[0]> = {}): number {
  const res = r.createRecurring({
    kind: 'expense', amountCents: 150_000, categoryId: cat(r, 'Rent'), note: 'Rent', cadence: 'monthly', day: 1, nextDate: '2026-01-01', ...over,
  });
  if (!res.ok) throw new Error(`createRecurring: ${res.error}`);
  return res.id;
}

const posted = (db: ReturnType<typeof openDb>, ruleId: number): Array<{ date: string; kind: string; amount_cents: number }> =>
  db.prepare('SELECT date, kind, amount_cents FROM entries WHERE recurring_id = ? ORDER BY date, id').all(ruleId) as never;

describe('repeating rules in the repo', () => {
  it('posts each due date, moves next_date on, and is idempotent', () => {
    const { db, me } = setup();
    const id = rule(me);
    expect(me.postRecurring('2026-03-15')).toEqual({ posted: 3, skipped: [] });
    expect(posted(db, id).map((e) => e.date)).toEqual(['2026-01-01', '2026-02-01', '2026-03-01']);
    expect(me.getRecurring(id)!.nextDate).toBe('2026-04-01');
    expect(me.postRecurring('2026-03-15')).toEqual({ posted: 0, skipped: [] });
    expect(me.postRecurring('2026-03-31')).toEqual({ posted: 0, skipped: [] });
    expect(posted(db, id)).toHaveLength(3);
    // They are ordinary spending in the month views.
    expect(me.monthTotals('2026-02').spentCents).toBe(150_000);
    expect(me.listEntries('2026-02')[0]!.recurringId).toBe(id);
  });

  it('nothing before the next date; income rules post income', () => {
    const { db, me } = setup();
    const id = rule(me, { kind: 'income', categoryId: cat(me, 'Salary'), cadence: 'biweekly', day: 5, nextDate: '2026-01-02' });
    expect(me.postRecurring('2026-01-01').posted).toBe(0);
    me.postRecurring('2026-01-30');
    expect(posted(db, id).map((e) => [e.date, e.kind])).toEqual([['2026-01-02', 'income'], ['2026-01-16', 'income'], ['2026-01-30', 'income']]);
  });

  it('catches up after a long gap, month ends clamped', () => {
    const { db, me } = setup();
    const id = rule(me, { day: 31, nextDate: '2027-01-31' });
    me.postRecurring('2028-12-31');
    const dates = posted(db, id).map((e) => e.date);
    expect(dates).toHaveLength(24);
    expect(dates.slice(0, 4)).toEqual(['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30']);
    expect(dates).toContain('2028-02-29');
    expect(me.getRecurring(id)!.nextDate).toBe('2029-01-31');
  });

  it('at most 400 per rule per call; the rest come next time', () => {
    const { db, me } = setup();
    const id = rule(me, { cadence: 'weekly', day: 1, nextDate: '2010-01-04', amountCents: 100 });
    expect(me.postRecurring('2026-12-22').posted).toBe(400);
    expect(me.getRecurring(id)!.nextDate).toBe(advance({ cadence: 'weekly', day: 1 }, posted(db, id).at(-1)!.date));
    let total = 400;
    for (let n = me.postRecurring('2026-12-22').posted; n > 0; n = me.postRecurring('2026-12-22').posted) {
      expect(n).toBeLessThanOrEqual(400);
      total += n;
    }
    expect(total).toBeGreaterThan(800); // ~17 years of weeks took three calls
    expect(posted(db, id)).toHaveLength(total);
    expect(new Set(posted(db, id).map((e) => e.date)).size).toBe(total); // no date twice
    expect(posted(db, id).at(-1)!.date).toBe('2026-12-21');
  });

  it('deposits go into savings; a refused one is skipped and reported, never thrown', () => {
    const { db, me } = setup();
    const acc = me.createAccount({ name: 'Rainy day', kind: 'savings', openingCents: 0 }, '2026-01-01');
    if (!acc.ok) throw new Error('acct');
    const id = rule(me, { kind: 'deposit', categoryId: null, accountId: acc.id, amountCents: 20_000, note: 'Save', day: 5, nextDate: '2026-01-05' });
    me.postRecurring('2026-02-10');
    expect(posted(db, id).map((e) => [e.date, e.kind])).toEqual([['2026-01-05', 'deposit'], ['2026-02-05', 'deposit']]);
    expect(me.getAccount(acc.id, '2026-02-10')!.balanceCents).toBe(40_000);
    // Hiding the account pauses the rule (it shows as paused, nothing is skipped silently).
    me.setAccountArchived(acc.id, true);
    expect(me.getRecurring(id)).toMatchObject({ paused: true, accountArchived: true, nextDate: '2026-03-05' });
    const logs: string[] = [];
    expect(runRecurring(me, '2026-03-10', (m) => logs.push(m))).toEqual({ posted: 0, skipped: [] });
    // it can't resume while the account is hidden …
    expect(me.setPaused(id, false, '2026-03-10')).toBe(false);
    expect(me.getRecurring(id)!.paused).toBe(true);
    // … and does once it's shown again (from the next date on, like any resume)
    me.setAccountArchived(acc.id, false);
    expect(me.getRecurring(id)!.paused).toBe(true); // showing it doesn't resume by itself
    expect(me.setPaused(id, false, '2026-03-10')).toBe(true);
    expect(me.getRecurring(id)).toMatchObject({ paused: false, nextDate: '2026-04-05' });
  });

  it('a deposit refused while posting pauses the rule at that date instead of dropping it', () => {
    const { db, me } = setup();
    const acc = me.createAccount({ name: 'Rainy day', kind: 'savings', openingCents: 0 }, '2026-01-01');
    if (!acc.ok) throw new Error('acct');
    const id = rule(me, { kind: 'deposit', categoryId: null, accountId: acc.id, amountCents: 20_000, note: 'Save', day: 5, nextDate: '2026-01-05' });
    // hidden behind the rule's back (an older version, or the SQL directly): the post is refused
    db.prepare('UPDATE accounts SET archived = 1 WHERE id = ?').run(acc.id);
    const logs: string[] = [];
    const r = runRecurring(me, '2026-03-10', (m) => logs.push(m));
    expect(r.posted).toBe(0);
    expect(r.skipped).toEqual([{ ruleId: id, date: '2026-01-05', error: 'not_found' }]);
    expect(logs[0]).toContain(`skipped rule ${id} on 2026-01-05`);
    expect(me.getRecurring(id)).toMatchObject({ paused: true, nextDate: '2026-01-05', accountArchived: true });
    expect(runRecurring(me, '2026-03-10', (m) => logs.push(m))).toEqual({ posted: 0, skipped: [] }); // paused, not retried
    expect(posted(db, id)).toEqual([]);
  });

  it('runRecurring never throws', () => {
    const logs: string[] = [];
    const broken = { postRecurring: (): never => { throw new Error('boom'); } };
    expect(runRecurring(broken, '2026-01-01', (m) => logs.push(m))).toEqual({ posted: 0, skipped: [] });
    expect(logs[0]).toContain('boom');
  });

  it('pausing stops it; resuming skips the paused dates and keeps the rhythm', () => {
    const { db, me } = setup();
    const id = rule(me, { cadence: 'biweekly', day: 5, nextDate: '2026-01-02' });
    expect(me.setPaused(id, true, '2026-01-01')).toBe(true);
    expect(me.postRecurring('2026-03-01').posted).toBe(0);
    me.setPaused(id, false, '2026-03-01');
    const r = me.getRecurring(id)!;
    expect(r.paused).toBe(false);
    expect(r.nextDate).toBe('2026-03-13'); // Jan 2 + 14k, first on/after Mar 1
    expect(me.postRecurring('2026-03-01').posted).toBe(0);
    expect(posted(db, id)).toHaveLength(0);
  });

  it('deleting a rule keeps its entries (unlinked)', () => {
    const { db, me } = setup();
    const id = rule(me);
    me.postRecurring('2026-02-01');
    expect(me.deleteRecurring(id)).toBe(true);
    expect(me.getRecurring(id)).toBeUndefined();
    expect(me.listEntries('2026-01').map((e) => e.recurringId)).toEqual([null]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM entries').get()).toEqual({ n: 2 });
  });

  it('a category used by a rule can be hidden but not deleted', () => {
    const { me } = setup();
    const c = me.createCategory({ name: 'Gym', kind: 'expense', color: '#7F77DD' });
    if (!c.ok) throw new Error('cat');
    rule(me, { categoryId: c.id, nextDate: '2030-01-01' });
    expect(me.deleteCategory(c.id)).toBe('has_entries');
  });

  it('validates rules', () => {
    const { me } = setup();
    const base = { kind: 'expense' as const, amountCents: 100, categoryId: cat(me, 'Rent'), note: '', cadence: 'monthly' as const, day: 1, nextDate: '2026-01-01' };
    expect(me.createRecurring({ ...base, amountCents: 0 })).toEqual({ ok: false, error: 'invalid' });
    expect(me.createRecurring({ ...base, amountCents: 10_000_001 })).toEqual({ ok: false, error: 'invalid' });
    expect(me.createRecurring({ ...base, day: 32 })).toEqual({ ok: false, error: 'invalid' });
    expect(me.createRecurring({ ...base, cadence: 'weekly', day: 7 })).toEqual({ ok: false, error: 'invalid' });
    expect(me.createRecurring({ ...base, nextDate: '2026-02-30' })).toEqual({ ok: false, error: 'invalid' });
    expect(me.createRecurring({ ...base, note: 'x'.repeat(201) })).toEqual({ ok: false, error: 'invalid' });
    expect(me.createRecurring({ ...base, kind: 'income' })).toEqual({ ok: false, error: 'not_found' }); // Rent is spending
    expect(me.createRecurring({ ...base, kind: 'deposit', categoryId: null, accountId: 999 })).toEqual({ ok: false, error: 'not_found' });
    // A checking account can't take a deposit rule.
    const chk = me.createAccount({ name: 'Checking', kind: 'checking', openingCents: 0 }, '2026-01-01');
    if (!chk.ok) throw new Error('acct');
    expect(me.createRecurring({ ...base, kind: 'deposit', categoryId: null, accountId: chk.id })).toEqual({ ok: false, error: 'not_found' });
  });

  it("keeps people apart: no reading, changing, posting or pointing at another person's data", () => {
    const { db, me, sam } = setup();
    const mine = rule(me, { nextDate: '2026-01-01' });
    const samsSavings = sam.createAccount({ name: 'Sam saves', kind: 'savings', openingCents: 0 }, '2026-01-01');
    if (!samsSavings.ok) throw new Error('acct');
    // sam can't see, edit, pause or delete my rule
    expect(sam.listRecurring()).toEqual([]);
    expect(sam.getRecurring(mine)).toBeUndefined();
    expect(sam.updateRecurring(mine, { amountCents: 1, note: '', cadence: 'monthly', day: 1, nextDate: '2026-01-01' })).toEqual({ ok: false, error: 'not_found' });
    expect(sam.setPaused(mine, true, '2026-01-01')).toBe(false);
    expect(sam.deleteRecurring(mine)).toBe(false);
    // I can't point a rule at sam's category or account
    expect(me.createRecurring({ kind: 'expense', amountCents: 100, categoryId: cat(sam, 'Rent'), note: '', cadence: 'monthly', day: 1, nextDate: '2026-01-01' }))
      .toEqual({ ok: false, error: 'not_found' });
    expect(me.createRecurring({ kind: 'deposit', amountCents: 100, accountId: samsSavings.id, note: '', cadence: 'monthly', day: 1, nextDate: '2026-01-01' }))
      .toEqual({ ok: false, error: 'not_found' });
    expect(me.updateRecurring(mine, { amountCents: 1, categoryId: cat(sam, 'Rent'), note: '', cadence: 'monthly', day: 1, nextDate: '2026-01-01' }))
      .toEqual({ ok: false, error: 'not_found' });
    // sam's postRecurring posts nothing of mine; mine posts only into my account
    expect(sam.postRecurring('2026-03-01').posted).toBe(0);
    expect(posted(db, mine)).toHaveLength(0);
    me.postRecurring('2026-03-01');
    expect(sam.listEntries('2026-01')).toEqual([]);
    expect(me.listEntries('2026-01')).toHaveLength(1);
  });
});

// ---------- pages ----------

const NOW = Date.UTC(2026, 2, 15, 17, 0, 0); // 2026-03-15 in New York

async function twoPeople() {
  const ctx = makeApp({}, undefined, () => NOW);
  const samId = addUser(ctx.db, 'sam');
  const me = await signInAs(ctx, 'me', PASSWORD);
  const sam = await signInAs(ctx, 'sam', PASSWORD);
  const myRepo = createRepo(ctx.db, ctx.userId);
  return { ...ctx, me, sam, myRepo, samRepo: createRepo(ctx.db, samId) };
}

describe('repeating entries in the app', () => {
  it('Repeat on a new entry saves the entry and a rule starting at the next date', async () => {
    const h = await twoPeople();
    const res = await h.me.post('/entries', { type: 'expense', amount: '1500', date: '2026-01-31', categoryId: String(cat(h.myRepo, 'Rent')), note: 'Rent', repeat: 'monthly' });
    expect(res.status).toBe(303);
    // Occurrences already due are posted right away (Feb 28; Mar 31 is still ahead).
    expect(h.myRepo.listEntries('2026-02')).toHaveLength(1);
    const page = await h.me.get('/entries?month=2026-02');
    expect(page.text).toContain('class="rep"');
    const rules = h.myRepo.listRecurring();
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ kind: 'expense', amountCents: 150_000, cadence: 'monthly', day: 31, nextDate: '2026-03-31', note: 'Rent' });
    const jan = h.myRepo.listEntries('2026-01');
    expect(jan.map((e) => e.recurringId)).toEqual([null]); // the one typed in counts as typed in
    expect(h.myRepo.listEntries('2026-02').map((e) => [e.date, e.recurringId])).toEqual([['2026-02-28', rules[0]!.id]]);
  });

  it('Never (or no select, as on the edit form) makes no rule; a bad value is a 400', async () => {
    const h = await twoPeople();
    const c = String(cat(h.myRepo, 'Groceries'));
    expect((await h.me.post('/entries', { type: 'expense', amount: '5', date: '2026-03-15', categoryId: c, note: '', repeat: 'never' })).status).toBe(303);
    expect((await h.me.post('/entries', { type: 'expense', amount: '5', date: '2026-03-15', categoryId: c, note: '' })).status).toBe(303);
    const bad = await h.me.post('/entries', { type: 'expense', amount: '5', date: '2026-03-15', categoryId: c, note: '', repeat: 'daily' }, true);
    expect(bad.status).toBe(400);
    expect(bad.text).toContain('Pick how often it repeats.');
    expect(h.myRepo.listRecurring()).toEqual([]);
    // The new-entry form offers it; the edit form doesn't.
    expect((await h.me.get('/entries/new', true)).text).toContain('name="repeat"');
    const id = h.myRepo.listEntries('2026-03')[0]!.id;
    expect((await h.me.get(`/entries/${id}/edit`, true)).text).not.toContain('name="repeat"');
  });

  it('Add money can repeat (a deposit rule)', async () => {
    const h = await twoPeople();
    const acc = h.myRepo.createAccount({ name: 'Rainy day', kind: 'savings', openingCents: 0 }, '2026-03-01');
    if (!acc.ok) throw new Error('acct');
    expect((await h.me.get(`/savings/accounts/${acc.id}/add`, true)).text).toContain('name="repeat"');
    expect((await h.me.get(`/savings/accounts/${acc.id}/take`, true)).text).not.toContain('name="repeat"');
    const res = await h.me.post(`/savings/accounts/${acc.id}/add`, { amount: '200', date: '2026-03-06', note: 'Payday', repeat: 'biweekly' });
    expect(res.status).toBe(303);
    expect(h.myRepo.listRecurring()[0]).toMatchObject({ kind: 'deposit', accountId: acc.id, cadence: 'biweekly', day: 5, nextDate: '2026-03-20' });
    const bad = await h.me.post(`/savings/accounts/${acc.id}/add`, { amount: '200', date: '2026-03-06', note: '', repeat: 'hourly' }, true);
    expect(bad.status).toBe(400);
    expect(h.myRepo.listRecurring()).toHaveLength(1);
  });

  it('posts lazily on any signed-in request, once', async () => {
    const h = await twoPeople();
    rule(h.myRepo, { nextDate: '2026-01-01' });
    await h.me.get('/more');
    await h.me.get('/');
    expect(h.myRepo.listEntries('2026-01')).toHaveLength(1);
    expect(h.myRepo.listEntries('2026-03')).toHaveLength(1);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM entries').get()).toEqual({ n: 3 });
    // sam's requests post nothing of mine and nothing for sam
    await h.sam.get('/');
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM entries').get()).toEqual({ n: 3 });
  });

  it('More links to the page; it lists rules in words', async () => {
    const h = await twoPeople();
    expect((await h.me.get('/more')).text).toContain('href="/recurring"');
    expect((await h.me.get('/recurring')).text).toContain('Nothing repeats yet');
    rule(h.myRepo, { nextDate: '2026-04-01' });
    const page = await h.me.get('/recurring');
    expect(page.status).toBe(200);
    expect(page.text).toContain('Every month on the 1st');
    expect(page.text).toContain('Next: Apr 1');
    expect(page.text).toContain('Rent');
    expect(page.headers['cache-control']).toBe('no-store');
    // sam sees none of it
    expect((await h.sam.get('/recurring')).text).toContain('Nothing repeats yet');
  });

  it('edit, pause, resume and delete through the sheets', async () => {
    const h = await twoPeople();
    const id = rule(h.myRepo, { nextDate: '2026-04-01' });
    expect((await h.me.get(`/recurring/${id}/edit`, true)).text).toContain('value="1500.00"');

    const ok = await h.me.post(`/recurring/${id}`, { amount: '1600', categoryId: String(cat(h.myRepo, 'Utilities')), note: 'New', cadence: 'weekly', nextDate: '2026-03-20' }, true);
    expect(ok.status).toBe(200);
    expect(ok.headers['hx-trigger']).toBe('closeSheet');
    expect(ok.text).toContain('Every week on Friday');
    expect(h.myRepo.getRecurring(id)).toMatchObject({ amountCents: 160_000, categoryName: 'Utilities', note: 'New', cadence: 'weekly', day: 5, nextDate: '2026-03-20' });

    expect((await h.me.post(`/recurring/${id}/pause`, {})).status).toBe(303);
    expect(h.myRepo.getRecurring(id)!.paused).toBe(true);
    expect((await h.me.get('/recurring')).text).toContain('Resume');
    expect((await h.me.post(`/recurring/${id}/resume`, {}, true)).status).toBe(200);
    expect(h.myRepo.getRecurring(id)!.paused).toBe(false);

    expect((await h.me.get(`/recurring/${id}/delete`)).text).toContain('Stop repeating?');
    expect((await h.me.post(`/recurring/${id}/delete`, {})).status).toBe(303);
    expect(h.myRepo.getRecurring(id)).toBeUndefined();
  });

  it('edit keeps the 31st when only the amount changes', async () => {
    const h = await twoPeople();
    const id = rule(h.myRepo, { day: 31, nextDate: '2026-04-30' });
    await h.me.post(`/recurring/${id}`, { amount: '10', categoryId: String(cat(h.myRepo, 'Rent')), note: '', cadence: 'monthly', nextDate: '2026-04-30' });
    expect(h.myRepo.getRecurring(id)).toMatchObject({ amountCents: 1000, day: 31 });
  });

  it('a paused rule whose date has passed can still be edited without touching the date', async () => {
    const h = await twoPeople();
    const id = rule(h.myRepo, { nextDate: '2026-04-01' });
    h.myRepo.setPaused(id, true, '2026-03-15');
    // as if it was paused weeks ago: the stored date is now in the past
    h.db.prepare("UPDATE recurring SET next_date = '2026-03-01' WHERE id = ?").run(id);
    const rent = String(cat(h.myRepo, 'Rent'));
    const same = await h.me.post(`/recurring/${id}`, { amount: '1700', categoryId: rent, note: 'Rent', cadence: 'monthly', nextDate: '2026-03-01' }, true);
    expect(same.status).toBe(200);
    expect(h.myRepo.getRecurring(id)).toMatchObject({ amountCents: 170_000, nextDate: '2026-03-01', paused: true });
    expect(h.myRepo.listEntries('2026-03')).toHaveLength(0); // nothing posted
    // another past date is still refused
    const other = await h.me.post(`/recurring/${id}`, { amount: '1700', categoryId: rent, note: 'Rent', cadence: 'monthly', nextDate: '2026-03-02' }, true);
    expect(other.status).toBe(400);
    expect(other.text).toContain('Pick today or a later date.');
  });

  it('bad edits are 400s with messages, and nothing changes', async () => {
    const h = await twoPeople();
    const id = rule(h.myRepo, { nextDate: '2026-04-01' });
    const rent = String(cat(h.myRepo, 'Rent'));
    const good = { amount: '10', categoryId: rent, note: '', cadence: 'monthly', nextDate: '2026-04-01' };
    const cases: Array<[Record<string, string>, string]> = [
      [{ ...good, amount: '0' }, 'Enter an amount'],
      [{ ...good, amount: 'abc' }, 'Enter an amount'],
      [{ ...good, cadence: 'yearly' }, 'Pick how often it repeats.'],
      [{ ...good, nextDate: '2026-02-30' }, 'Pick a real date.'],
      [{ ...good, nextDate: '2026-03-14' }, 'Pick today or a later date.'],
      [{ ...good, categoryId: String(cat(h.myRepo, 'Salary')) }, 'Pick a category.'], // wrong kind
      [{ ...good, categoryId: String(h.samRepo.listCategories()[0]!.id) }, 'Pick a category.'], // sam's
      [{ ...good, categoryId: 'x' }, 'Pick a category.'],
      [{ ...good, note: 'n'.repeat(201) }, 'Keep the note under 200'],
    ];
    for (const [body, msg] of cases) {
      const res = await h.me.post(`/recurring/${id}`, body, true);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.text).toContain(msg);
    }
    expect(h.myRepo.getRecurring(id)).toMatchObject({ amountCents: 150_000, nextDate: '2026-04-01' });
  });

  it("another person's rule is a 404 everywhere", async () => {
    const h = await twoPeople();
    const id = rule(h.myRepo, { nextDate: '2026-04-01' });
    expect((await h.sam.get(`/recurring/${id}/edit`)).status).toBe(404);
    expect((await h.sam.get(`/recurring/${id}/delete`)).status).toBe(404);
    expect((await h.sam.post(`/recurring/${id}`, { amount: '1', categoryId: '1', note: '', cadence: 'monthly', nextDate: '2026-04-01' })).status).toBe(404);
    expect((await h.sam.post(`/recurring/${id}/pause`, {})).status).toBe(404);
    expect((await h.sam.post(`/recurring/${id}/delete`, {})).status).toBe(404);
    expect((await h.me.get('/recurring/nope/edit')).status).toBe(404);
    expect(h.myRepo.getRecurring(id)).toMatchObject({ paused: false, amountCents: 150_000 });
  });

  it('every POST needs the CSRF token', async () => {
    const h = await twoPeople();
    const id = rule(h.myRepo, { nextDate: '2026-04-01' });
    for (const url of [`/recurring/${id}`, `/recurring/${id}/pause`, `/recurring/${id}/resume`, `/recurring/${id}/delete`]) {
      const res = await request(h.app).post(url).set('Cookie', h.me.cookie).type('form').send({ amount: '1' });
      expect(res.status, url).toBe(403);
      const wrong = await request(h.app).post(url).set('Cookie', h.me.cookie).type('form').send({ _csrf: 'f'.repeat(64) });
      expect(wrong.status, url).toBe(403);
    }
    expect(h.myRepo.getRecurring(id)).toBeDefined();
  });

  it('signed out: the page sends you to sign in', async () => {
    const h = await twoPeople();
    const res = await request(h.app).get('/recurring');
    expect(res.status).toBe(302);
    expect(res.headers['location']).toBe('/login');
  });
});
