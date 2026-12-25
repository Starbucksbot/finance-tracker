import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/index.js';
import { createAuthRepo, createRepo, type Repo } from '../src/db/repo.js';
import { addUser, makeApp, signInAs } from './helpers.js';

const cat = (r: Repo, name: string): number => {
  const c = r.listCategories({ includeArchived: true }).find((x) => x.name === name);
  if (!c) throw new Error(`no category ${name}`);
  return c.id;
};
const spend = (r: Repo, date: string, cents = 1000, name = 'Groceries'): number =>
  r.createEntry({ date, amountCents: cents, categoryId: cat(r, name), note: '' });

function repos() {
  const db = openDb(':memory:');
  const auth = createAuthRepo(db);
  const mk = (u: string): number => {
    const res = auth.createUser({ username: u, displayName: u, passwordHash: 'h' });
    if (!res.ok) throw new Error('dup');
    return res.id;
  };
  return { db, me: createRepo(db, mk('me')), sam: createRepo(db, mk('sam')) };
}

/** An app whose clock can be moved, with two people signed in. */
async function two(start: string) {
  let t = Date.parse(start);
  const ctx = makeApp({ TZ: 'UTC' }, undefined, () => t);
  addUser(ctx.db, 'sam', 'sam-password-1', 'Sam');
  const me = await signInAs(ctx, 'me', 'correct horse battery');
  const sam = await signInAs(ctx, 'sam', 'sam-password-1');
  const samId = (ctx.db.prepare("SELECT id FROM users WHERE username = 'sam'").get() as { id: number }).id;
  return {
    ...ctx,
    me,
    sam,
    myRepo: createRepo(ctx.db, ctx.userId),
    samRepo: createRepo(ctx.db, samId),
    setNow: (iso: string) => { t = Date.parse(iso); },
  };
}

const badgeCodes = (db: Db, userId: number): string[] =>
  (db.prepare('SELECT code FROM badges WHERE user_id = ? ORDER BY code').all(userId) as Array<{ code: string }>).map((r) => r.code);

describe('activity days (repo)', () => {
  it('counts entries the person made and check-ins, not repeating entries or other people', () => {
    const { me, sam } = repos();
    spend(me, '2026-12-01');
    me.createEntry({ date: '2026-12-02', amountCents: 500, categoryId: cat(me, 'Salary'), note: '' });
    me.checkIn('2026-12-03');
    const rule = me.createRecurring({ kind: 'expense', amountCents: 9_00, categoryId: cat(me, 'Rent'), note: '', cadence: 'weekly', day: 5, nextDate: '2026-12-04' });
    expect(rule.ok).toBe(true);
    me.postRecurring('2026-12-20'); // Dec 4, 11, 18: not activity
    spend(sam, '2026-12-05');
    sam.checkIn('2026-12-06');
    expect(me.activityDates('2026-12-22')).toEqual(['2026-12-01', '2026-12-02', '2026-12-03']);
    expect(me.isActivityDay('2026-12-04')).toBe(false);
    expect(me.isActivityDay('2026-12-03')).toBe(true);
    // repeating spending still counts as spending on the calendar
    expect(me.spentDates('2026-12-01', '2026-12-31')).toEqual(['2026-12-01', '2026-12-04', '2026-12-11', '2026-12-18']);
    expect(sam.activityDates('2026-12-22')).toEqual(['2026-12-05', '2026-12-06']);
  });

  it('deposits and withdrawals are activity; a check-in twice is one', () => {
    const { me } = repos();
    const acct = me.createAccount({ name: 'HYSA', kind: 'savings', openingCents: 100_000 }, '2026-12-01');
    if (!acct.ok) throw new Error('acct');
    expect(me.recordDeposit({ accountId: acct.id, amountCents: 5000, date: '2026-12-02' }, '2026-12-22').ok).toBe(true);
    expect(me.recordWithdrawal({ accountId: acct.id, amountCents: 2000, date: '2026-12-09' }, '2026-12-22').ok).toBe(true);
    expect(me.checkIn('2026-12-10')).toBe(true);
    expect(me.checkIn('2026-12-10')).toBe(false);
    expect(me.checkIn('2026-02-30')).toBe(false);
    expect(me.activityDates('2026-12-22')).toEqual(['2026-12-02', '2026-12-09', '2026-12-10']);
    expect(me.savedInMonth('2026-12')).toBe(3000);
    expect(me.savedInMonth('2026-11')).toBe(0);
  });
});

describe('checkBadges (repo)', () => {
  it('is idempotent and never takes a badge back', () => {
    const { db, me } = repos();
    const id = spend(me, '2026-12-20');
    expect(me.checkBadges('2026-12-22')).toEqual(['first-entry']);
    expect(me.checkBadges('2026-12-22')).toEqual([]);
    me.deleteEntryForUndo(id);
    expect(me.checkBadges('2026-12-23')).toEqual([]);
    expect(me.listBadges()).toEqual([{ code: 'first-entry', earnedOn: '2026-12-22', seen: false }]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM badges').get()).toEqual({ n: 1 });
  });

  it('streaks, under-budget and no-spend from real data; only for the person', () => {
    const { db, me, sam } = repos();
    for (let d = 1; d <= 30; d++) me.checkIn(`2026-11-${String(d).padStart(2, '0')}`);
    me.setBudget(cat(me, 'Groceries'), '2026-11', 10_000);
    spend(me, '2026-11-15', 9_000);
    const codes = me.checkBadges('2026-12-02');
    expect(codes).toEqual(expect.arrayContaining(['streak-7', 'streak-30', 'month-logged', 'under-budget-2026-11', 'no-spend-5-2026-11', 'no-spend-10-2026-11', 'first-entry']));
    expect(sam.checkBadges('2026-12-02')).toEqual([]);
    expect(badgeCodes(db, 2)).toEqual([]);
  });

  it('deleting a category forgets its 3-months badges (a reused id starts fresh)', () => {
    const { db, me } = repos();
    const made = me.createCategory({ name: 'Hobbies', kind: 'expense', color: '#7F77DD' });
    if (!made.ok) throw new Error('category');
    for (const m of ['2026-09', '2026-10', '2026-11']) me.setBudget(made.id, m, 5_000);
    me.checkIn('2026-12-01');
    expect(me.checkBadges('2026-12-02')).toContain(`under-budget-3-${made.id}-2026-11`);
    db.prepare("INSERT INTO notify_log (user_id, key) VALUES (1, ?)").run(`badge:under-budget-3-${made.id}-2026-11`);
    expect(me.deleteCategory(made.id)).toBe('ok');
    expect(me.listBadges().some((b) => b.code.startsWith('under-budget-3-'))).toBe(false);
    expect(db.prepare("SELECT COUNT(*) FROM notify_log WHERE key GLOB 'badge:under-budget-3-*'").pluck().get()).toBe(0);
    expect(me.listBadges().some((b) => b.code === 'under-budget-2026-11')).toBe(true); // other badges stay
  });

  it('badges count limits carried forward, and measure against what was available', () => {
    const { me } = repos();
    const g = cat(me, 'Groceries');
    me.setBudget(g, '2026-08', 10_000); // one row: holds for September–November too
    me.checkIn('2026-12-01');
    spend(me, '2026-09-10', 5_000);
    const codes = me.checkBadges('2026-12-02');
    expect(codes).toEqual(expect.arrayContaining(['under-budget-2026-08', 'under-budget-2026-11', `under-budget-3-${g}-2026-10`]));
    expect(codes).not.toContain('under-budget-2026-07'); // before the limit was set
    expect(codes).not.toContain('under-budget-2026-12'); // this month isn't over

    // rollover: $150 spent against $100 + $50 left from the month before is still within
    const r = cat(me, 'Rent');
    me.setBudget(r, '2026-05', 10_000);
    me.setRollover(r, '2026-05');
    spend(me, '2026-05-10', 5_000, 'Rent');
    spend(me, '2026-06-10', 15_000, 'Rent');
    me.clearBudget(r, '2026-07');
    expect(me.checkBadges('2026-12-03')).toEqual(expect.arrayContaining(['under-budget-2026-05', 'under-budget-2026-06']));
  });

  it('no badge for months after a limit was removed', () => {
    const { me } = repos();
    me.setBudget(cat(me, 'Groceries'), '2026-08', 10_000);
    me.clearBudget(cat(me, 'Groceries'), '2026-10');
    me.checkIn('2026-12-01');
    const codes = me.checkBadges('2026-12-02');
    expect(codes).toContain('under-budget-2026-09');
    expect(codes).not.toContain('under-budget-2026-10');
    expect(codes).not.toContain('under-budget-2026-11');
  });

  it('a budget over its limit earns no under-budget badge', () => {
    const { me } = repos();
    me.setBudget(cat(me, 'Groceries'), '2026-11', 10_000);
    me.setBudget(cat(me, 'Rent'), '2026-11', 10_000);
    spend(me, '2026-11-15', 10_001);
    expect(me.checkBadges('2026-12-02')).not.toContain('under-budget-2026-11');
  });

  it('save-goal milestones, celebrated once', () => {
    const { me } = repos();
    const a = me.createAccount({ name: 'Trip fund', kind: 'savings', openingCents: 0 }, '2026-12-01');
    if (!a.ok) throw new Error('acct');
    const g = me.createGoal({ kind: 'save', accountId: a.id, name: 'Japan', targetCents: 100_000 }, '2026-12-01');
    if (!g.ok) throw new Error('goal');
    me.recordDeposit({ accountId: a.id, amountCents: 50_000, date: '2026-12-10' }, '2026-12-22');
    expect(me.checkBadges('2026-12-22')).toEqual(expect.arrayContaining([`goal-${g.id}-25`, `goal-${g.id}-50`]));
    expect(me.takeMilestones()).toEqual([`goal-${g.id}-25`, `goal-${g.id}-50`]);
    expect(me.takeMilestones()).toEqual([]);
    expect(me.badgeNames().goals?.get(g.id)).toBe('Japan');
  });

  it('shared-goal milestones for a member, from everyone\'s linked accounts', () => {
    const { db, me, sam } = repos();
    const mine = me.createAccount({ name: 'Mine', kind: 'savings', openingCents: 30_000 }, '2026-12-01');
    const sams = sam.createAccount({ name: 'Sams', kind: 'investment', openingCents: 30_000 }, '2026-12-01');
    if (!mine.ok || !sams.ok) throw new Error('acct');
    const goal = Number(db.prepare("INSERT INTO household_goals (name, target_cents, created_by) VALUES ('Roof', 100000, 1)").run().lastInsertRowid);
    db.prepare('INSERT INTO household_members (goal_id, user_id, account_id) VALUES (?, 1, ?), (?, 2, ?)').run(goal, mine.id, goal, sams.id);
    // two people in it: the total is hidden from both, so no milestones (they'd give it away)
    expect(me.checkBadges('2026-12-22')).toEqual([]);
    // a third person joins: the total shows, and so do the milestones
    const cyId = (createAuthRepo(db).createUser({ username: 'cy', displayName: 'cy', passwordHash: 'h' }) as { id: number }).id;
    const cys = createRepo(db, cyId).createAccount({ name: 'Cys', kind: 'savings', openingCents: 0 }, '2026-12-01');
    if (!cys.ok) throw new Error('acct');
    db.prepare('INSERT INTO household_members (goal_id, user_id, account_id) VALUES (?, ?, ?)').run(goal, cyId, cys.id);
    expect(me.checkBadges('2026-12-22')).toEqual([`hh-${goal}-25`, `hh-${goal}-50`]);
    expect(me.badgeNames().household?.get(goal)).toBe('Roof');
    // someone not in the goal earns nothing from it
    db.prepare('DELETE FROM household_members WHERE user_id = 2').run();
    expect(sam.checkBadges('2026-12-22')).toEqual([]);
  });
});

describe('progress pages', () => {
  it('Home: streak chip and "Nothing spent today" until today is logged', async () => {
    const h = await two('2026-12-22T15:00:00Z');
    h.myRepo.checkIn('2026-12-20');
    spend(h.myRepo, '2026-12-21');
    let home = (await h.me.get('/')).text;
    expect(home).toContain('2-day streak');
    expect(home).toContain('href="/progress"');
    expect(home).toContain('Nothing spent today');
    const res = await h.me.post('/checkin', { back: '/?month=2026-12' });
    expect(res.status).toBe(303);
    expect(res.headers['location']).toBe('/?month=2026-12');
    home = (await h.me.get('/')).text;
    expect(home).toContain('3-day streak');
    expect(home).not.toContain('Nothing spent today');
    // Sam's Home is untouched
    const samHome = (await h.sam.get('/')).text;
    expect(samHome).toContain('Start a streak');
    expect(samHome).toContain('Nothing spent today');
  });

  it('check-in: idempotent, CSRF-protected, never an open redirect', async () => {
    const h = await two('2026-12-22T15:00:00Z');
    expect((await h.me.post('/checkin', {})).headers['location']).toBe('/progress');
    expect((await h.me.post('/checkin', { back: '//evil.example' })).headers['location']).toBe('/progress');
    expect((await h.me.post('/checkin', { back: 'https://evil.example/' })).headers['location']).toBe('/progress');
    expect(h.db.prepare('SELECT user_id, date FROM checkins').all()).toEqual([{ user_id: h.userId, date: '2026-12-22' }]);
    const forged = await request(h.app).post('/checkin').set('Cookie', h.me.cookie).type('form').send({ _csrf: 'nope' });
    expect(forged.status).toBe(403);
    const anon = await request(h.app).post('/checkin').type('form').send({});
    expect(anon.status).toBe(403);
  });

  it('"today" follows the person\'s time zone', async () => {
    const h = await two('2026-12-22T03:00:00Z'); // Dec 21, 22:00 in New York; Dec 22 in UTC
    createAuthRepo(h.db).setPreferences(h.userId, { currency: 'USD', timeZone: 'America/New_York' });
    await h.me.post('/checkin', {});
    expect(h.db.prepare('SELECT date FROM checkins').all()).toEqual([{ date: '2026-12-21' }]);
    await h.sam.post('/checkin', {});
    expect(h.db.prepare('SELECT date FROM checkins ORDER BY date').all()).toEqual([{ date: '2026-12-21' }, { date: '2026-12-22' }]);
  });

  it('/progress: streak, freezes, calendar and badges', async () => {
    const h = await two('2026-12-10T15:00:00Z');
    for (const d of ['01', '02', '03', '05', '06', '07', '08', '09']) h.myRepo.checkIn(`2026-12-${d}`);
    spend(h.myRepo, '2026-12-02');
    h.myRepo.checkBadges('2026-12-10'); // what a save (app.ts) or the notifier tick does; page views don't
    const page = await h.me.get('/progress');
    expect(page.status).toBe(200);
    expect(page.headers['cache-control']).toContain('no-store');
    const text = page.text;
    expect(text).toContain('8 days'); // Dec 4 bridged
    expect(text).toContain('1 of 2'); // freezes left
    expect(text).toContain('Nothing spent today');
    expect(text).toContain('cal-day s-spent logged');
    expect(text).toContain('cal-day s-nospend logged');
    expect(text).toContain('cal-day s-blank today'); // nothing logged yet today
    expect(text).toMatch(/cal-day s-blank">\s*<span aria-hidden="true">4<\/span>/); // Dec 4: missed, not a no-spend day
    expect(text).toContain('cal-day s-future');
    expect(text).toMatch(/<strong>7<\/strong> no-spend days/); // Dec 1, 3, 5–9: logged and nothing spent
    expect(text).toContain('7-day streak');
    expect(text).toContain('Kept your records going 7 days in a row.');
    expect(text).toContain('First entry');
    expect(text).toContain('Up next');
    expect(text).toContain('30-day streak');
    // future months show this month; Sam sees none of it
    expect((await h.me.get('/progress?month=2027-05')).text).toContain('December 2026');
    const sams = (await h.sam.get('/progress')).text;
    expect(sams).toContain('0 days');
    expect(sams).not.toContain('in a row.'); // no streak badge earned
    expect(sams).toContain('None yet.');
    expect(badgeCodes(h.db, h.userId)).toContain('streak-7');
  });

  it('/recap: last month by default, past months only, the numbers right', async () => {
    const h = await two('2026-12-03T15:00:00Z');
    const r = h.myRepo;
    r.createEntry({ date: '2026-11-01', amountCents: 400_000, categoryId: cat(r, 'Salary'), note: '' });
    spend(r, '2026-11-02', 150_000, 'Rent');
    spend(r, '2026-11-03', 50_000);
    spend(r, '2026-10-05', 160_000, 'Rent');
    const a = r.createAccount({ name: 'HYSA', kind: 'savings', openingCents: 0 }, '2026-10-01');
    if (!a.ok) throw new Error('acct');
    r.recordDeposit({ accountId: a.id, amountCents: 100_000, date: '2026-11-10' }, '2026-12-03');
    r.recordWithdrawal({ accountId: a.id, amountCents: 20_000, date: '2026-11-20' }, '2026-12-03');
    r.recordDeposit({ accountId: a.id, amountCents: 99_900, date: '2026-12-01' }, '2026-12-03'); // not November
    spend(h.samRepo, '2026-11-04', 12_345_00);

    // Home offers it on days 1–7, until it's opened
    expect((await h.me.get('/')).text).toContain('Your November recap is ready');
    expect((await h.sam.get('/')).text).toContain('Your November recap is ready');
    const page = await h.me.get('/recap');
    expect(page.status).toBe(200);
    const t = page.text;
    expect(t).toContain('November 2026');
    expect(t).toContain('$4,000.00'); // income
    expect(t).toContain('$2,000.00'); // spent
    expect(t).toContain('$800.00'); // saved: 1,000 − 200
    expect(t).toContain('20%'); // savings rate 800 / 4,000
    expect(t).toContain('+$400.00 (+25%)'); // vs October's 1,600
    expect(t).toContain('Rent');
    expect(t).not.toContain('12,345');
    expect((await h.me.get('/')).text).not.toContain('recap is ready');
    expect((await h.sam.get('/')).text).toContain('Your November recap is ready');

    // this month and later months aren't over: last month is shown instead
    expect((await h.me.get('/recap?month=2026-12')).text).toContain('November 2026');
    expect((await h.me.get('/recap?month=2030-01')).text).toContain('November 2026');
    expect((await h.me.get('/recap?month=junk')).text).toContain('November 2026');
    const oct = (await h.me.get('/recap?month=2026-10')).text;
    expect(oct).toContain('October 2026');
    expect(oct).toContain('$1,600.00');

    // after day 7 there's no banner
    h.setNow('2026-12-08T15:00:00Z');
    expect((await h.sam.get('/')).text).not.toContain('recap is ready');
  });

  it('no banner when last month had nothing', async () => {
    const h = await two('2026-12-03T15:00:00Z');
    expect((await h.me.get('/')).text).not.toContain('recap is ready');
  });

  it('Savings celebrates a goal milestone once', async () => {
    const h = await two('2026-12-22T15:00:00Z');
    const r = h.myRepo;
    const a = r.createAccount({ name: 'Trip fund', kind: 'savings', openingCents: 0 }, '2026-12-01');
    if (!a.ok) throw new Error('acct');
    const g = r.createGoal({ kind: 'save', accountId: a.id, name: 'Japan', targetCents: 100_000 }, '2026-12-01');
    if (!g.ok) throw new Error('goal');
    const add = await h.me.post(`/savings/accounts/${a.id}/add`, { amount: '750', date: '2026-12-20', note: '' }, true);
    expect(add.status).toBe(200);
    expect(add.text).toContain('class="celebrate"');
    expect(add.text).toContain('Japan · 75%');
    const again = (await h.me.get('/savings')).text;
    expect(again).not.toContain('class="celebrate"');
    expect((await h.me.get('/')).text).not.toContain('class="celebrate"');
    expect((await h.sam.get('/savings')).text).not.toContain('Japan');
  });

  it('Home celebrates a milestone reached elsewhere', async () => {
    const h = await two('2026-12-22T15:00:00Z');
    const r = h.myRepo;
    const a = r.createAccount({ name: 'Trip fund', kind: 'savings', openingCents: 100_000 }, '2026-12-01');
    if (!a.ok) throw new Error('acct');
    r.createGoal({ kind: 'save', accountId: a.id, name: 'Done already', targetCents: 100_000 }, '2026-12-01');
    r.checkBadges('2026-12-22'); // what a save (app.ts) or the notifier tick does; page views don't
    const home = (await h.me.get('/')).text;
    expect(home).toContain('Done already · reached');
    expect((await h.me.get('/')).text).not.toContain('Done already · reached');
  });

  it('More links to Progress and the recap', async () => {
    const h = await two('2026-12-22T15:00:00Z');
    const more = (await h.me.get('/more')).text;
    expect(more).toContain('href="/progress"');
    expect(more).toContain('href="/recap"');
  });

  it('needs a sign-in', async () => {
    const h = await two('2026-12-22T15:00:00Z');
    for (const url of ['/progress', '/recap']) {
      const res = await request(h.app).get(url);
      expect(res.status).toBe(302);
      expect(res.headers['location']).toBe('/login');
    }
  });
});
