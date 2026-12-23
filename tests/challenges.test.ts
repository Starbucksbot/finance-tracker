import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/index.js';
import { createAuthRepo, createRepo, type Repo } from '../src/db/repo.js';
import {
  MAX_ACTIVE_CHALLENGES,
  badgeInfo,
  challengeProgress,
  challengeTargetOk,
  challengeTitle,
  challengeWindow,
  daysLeftInWeek,
  weekEndOf,
  weekStartOf,
  type ChallengeDef,
  type ChallengeFacts,
} from '../src/habits.js';
import { addUser, makeApp, signInAs } from './helpers.js';

const cat = (r: Repo, name: string): number => {
  const c = r.listCategories({ includeArchived: true }).find((x) => x.name === name);
  if (!c) throw new Error(`no category ${name}`);
  return c.id;
};
const spend = (r: Repo, date: string, cents = 1000, name = 'Groceries', note = ''): number =>
  r.createEntry({ date, amountCents: cents, categoryId: cat(r, name), note });

function repos() {
  const db = openDb(':memory:');
  const auth = createAuthRepo(db);
  const mk = (u: string): number => {
    const res = auth.createUser({ username: u, displayName: u, passwordHash: 'h' });
    if (!res.ok) throw new Error('dup');
    return res.id;
  };
  const meId = mk('me');
  const samId = mk('sam');
  return { db, meId, samId, me: createRepo(db, meId), sam: createRepo(db, samId) };
}

const facts = (f: Partial<ChallengeFacts> = {}): ChallengeFacts => ({
  categorySpentCents: 0,
  spentDates: new Set(),
  activity: new Set(),
  ...f,
});
const def = (d: Partial<ChallengeDef>): ChallengeDef => ({ kind: 'no_category', target: null, weekStart: '2026-12-21', startDate: null, ...d });

describe('weeks (Monday to Sunday)', () => {
  it('weekStartOf finds the Monday, across month, year and leap-day ends', () => {
    expect(weekStartOf('2026-12-21')).toBe('2026-12-21'); // a Monday
    expect(weekStartOf('2026-12-22')).toBe('2026-12-21');
    expect(weekStartOf('2026-12-27')).toBe('2026-12-21'); // Sunday is the last day
    expect(weekStartOf('2026-12-28')).toBe('2026-12-28');
    expect(weekStartOf('2027-01-01')).toBe('2026-12-28'); // across the year end
    expect(weekStartOf('2027-01-03')).toBe('2026-12-28');
    expect(weekStartOf('2026-12-01')).toBe('2026-11-30'); // across a month end
    expect(weekStartOf('2028-03-01')).toBe('2028-02-28'); // leap year
    expect(weekStartOf('2027-03-14')).toBe('2027-03-08'); // US DST starts on this Sunday: dates only
  });

  it('weekEndOf and daysLeftInWeek', () => {
    expect(weekEndOf('2026-12-21')).toBe('2026-12-27');
    expect(weekEndOf('2026-12-28')).toBe('2027-01-03');
    expect(weekEndOf('2028-02-28')).toBe('2028-03-05');
    expect(daysLeftInWeek('2026-12-21')).toBe(7);
    expect(daysLeftInWeek('2026-12-22')).toBe(6);
    expect(daysLeftInWeek('2026-12-26')).toBe(2);
    expect(daysLeftInWeek('2026-12-27')).toBe(1);
  });

  it('a challenge counts from the day it was started to Sunday', () => {
    expect(challengeWindow({ weekStart: '2026-12-21', startDate: null })).toEqual({ from: '2026-12-21', to: '2026-12-27' });
    expect(challengeWindow({ weekStart: '2026-12-21', startDate: '2026-12-23' })).toEqual({ from: '2026-12-23', to: '2026-12-27' });
    expect(challengeWindow({ weekStart: '2026-12-28', startDate: '2026-12-31' })).toEqual({ from: '2026-12-31', to: '2027-01-03' });
    // a start outside the week is ignored
    expect(challengeWindow({ weekStart: '2026-12-21', startDate: '2026-12-30' })).toEqual({ from: '2026-12-21', to: '2026-12-27' });
  });

  it('targets: days capped to the days left, amounts within limits', () => {
    expect(challengeTargetOk('no_spend_days', 6, '2026-12-22')).toBe(true);
    expect(challengeTargetOk('no_spend_days', 7, '2026-12-22')).toBe(false); // Tuesday: 6 days left
    expect(challengeTargetOk('no_spend_days', 7, '2026-12-21')).toBe(true);
    expect(challengeTargetOk('no_spend_days', 1, '2026-12-27')).toBe(true);
    expect(challengeTargetOk('no_spend_days', 2, '2026-12-27')).toBe(false);
    expect(challengeTargetOk('no_spend_days', 0, '2026-12-21')).toBe(false);
    expect(challengeTargetOk('no_spend_days', 1.5, '2026-12-21')).toBe(false);
    expect(challengeTargetOk('no_spend_days', null, '2026-12-21')).toBe(false);
    expect(challengeTargetOk('log_every_day', null, '2026-12-21')).toBe(true);
    expect(challengeTargetOk('log_every_day', 2, '2026-12-26')).toBe(true);
    expect(challengeTargetOk('log_every_day', 3, '2026-12-26')).toBe(false);
    expect(challengeTargetOk('under_amount', 1, '2026-12-21')).toBe(true);
    expect(challengeTargetOk('under_amount', 10_000_000, '2026-12-21')).toBe(true);
    expect(challengeTargetOk('under_amount', 10_000_001, '2026-12-21')).toBe(false);
    expect(challengeTargetOk('under_amount', 0, '2026-12-21')).toBe(false);
    expect(challengeTargetOk('under_amount', null, '2026-12-21')).toBe(false);
    expect(challengeTargetOk('no_category', null, '2026-12-21')).toBe(true);
    expect(challengeTargetOk('no_category', 5, '2026-12-21')).toBe(false);
  });
});

describe('challengeProgress', () => {
  it('no category: clear days so far, missed at once when broken, decided after Sunday', () => {
    const c = def({ startDate: '2026-12-23' });
    expect(challengeProgress(c, facts(), '2026-12-25')).toEqual({ state: 'on_track', done: 3, goal: 5, daysAfterToday: 2 });
    expect(challengeProgress(c, facts({ categorySpentCents: 1 }), '2026-12-25')).toMatchObject({ state: 'missed', done: 0 });
    expect(challengeProgress(c, facts(), '2026-12-27')).toMatchObject({ state: 'on_track', done: 5, daysAfterToday: 0 });
    expect(challengeProgress(c, facts(), '2026-12-28')).toMatchObject({ state: 'won', done: 5 });
    expect(challengeProgress(c, facts({ categorySpentCents: 500 }), '2026-12-28')).toMatchObject({ state: 'lost' });
  });

  it('under an amount: at the limit is a win; a cent over is missed', () => {
    const c = def({ kind: 'under_amount', target: 10_000 });
    expect(challengeProgress(c, facts({ categorySpentCents: 8_000 }), '2026-12-24')).toMatchObject({ state: 'on_track', done: 8_000, goal: 10_000 });
    expect(challengeProgress(c, facts({ categorySpentCents: 10_001 }), '2026-12-24')).toMatchObject({ state: 'missed' });
    expect(challengeProgress(c, facts({ categorySpentCents: 10_000 }), '2026-12-28')).toMatchObject({ state: 'won' });
    expect(challengeProgress(c, facts({ categorySpentCents: 10_001 }), '2026-12-28')).toMatchObject({ state: 'lost' });
  });

  it('no-spend days: logged days without spending in the window; never missed early', () => {
    const c = def({ kind: 'no_spend_days', target: 3, startDate: '2026-12-23' });
    const activity = new Set(['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-26']);
    const spentDates = new Set(['2026-12-24']);
    // Monday and Tuesday were before the start: not counted
    expect(challengeProgress(c, facts({ activity, spentDates }), '2026-12-26')).toMatchObject({ state: 'on_track', done: 2, goal: 3 });
    expect(challengeProgress(c, facts({ activity, spentDates }), '2026-12-28')).toMatchObject({ state: 'lost', done: 2 });
    activity.add('2026-12-27');
    expect(challengeProgress(c, facts({ activity, spentDates }), '2026-12-28')).toMatchObject({ state: 'won', done: 3 });
    // a day with spending but nothing else logged isn't a no-spend day; neither is a blank one
    expect(challengeProgress(c, facts({ activity: new Set(), spentDates: new Set() }), '2026-12-28')).toMatchObject({ state: 'lost', done: 0 });
  });

  it('log every day: each day from the start to Sunday; filling in a day counts', () => {
    const c = def({ kind: 'log_every_day', target: 5, startDate: '2026-12-23' });
    const activity = new Set(['2026-12-23', '2026-12-24', '2026-12-26', '2026-12-27']);
    expect(challengeProgress(c, facts({ activity }), '2026-12-26')).toMatchObject({ state: 'on_track', done: 3, goal: 5 });
    expect(challengeProgress(c, facts({ activity }), '2026-12-28')).toMatchObject({ state: 'lost', done: 4 });
    activity.add('2026-12-25');
    expect(challengeProgress(c, facts({ activity }), '2026-12-28')).toMatchObject({ state: 'won', done: 5 });
    // no target stored: the whole window
    expect(challengeProgress(def({ kind: 'log_every_day' }), facts({ activity }), '2026-12-28')).toMatchObject({ goal: 7, state: 'lost' });
  });

  it('a week across the year end', () => {
    const c = def({ kind: 'log_every_day', target: 4, weekStart: '2026-12-28', startDate: '2026-12-31' });
    const activity = new Set(['2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03']);
    expect(challengeProgress(c, facts({ activity }), '2027-01-01')).toMatchObject({ state: 'on_track', done: 2, daysAfterToday: 2 });
    expect(challengeProgress(c, facts({ activity }), '2027-01-04')).toMatchObject({ state: 'won', done: 4 });
  });

  it('titles, with amounts only when asked', () => {
    const money = (c: number): string => `$${(c / 100).toFixed(2)}`;
    expect(challengeTitle({ kind: 'no_category', categoryName: 'Eating out', target: null })).toBe('No Eating out this week');
    expect(challengeTitle({ kind: 'under_amount', categoryName: 'Groceries', target: 10_000 }, money)).toBe('Groceries under $100.00 this week');
    expect(challengeTitle({ kind: 'under_amount', categoryName: 'Groceries', target: 10_000 })).toBe('Groceries under the limit this week');
    expect(challengeTitle({ kind: 'no_spend_days', categoryName: null, target: 1 })).toBe('1 no-spend day this week');
    expect(challengeTitle({ kind: 'no_spend_days', categoryName: null, target: 3 })).toBe('3 no-spend days this week');
    expect(challengeTitle({ kind: 'log_every_day', categoryName: null, target: 5 })).toBe('Log something every day this week');
    expect(badgeInfo('challenge-4', { challenges: new Map([[4, 'No Eating out this week']]) })?.name).toBe('Won: No Eating out this week');
    expect(badgeInfo('challenge-9')?.name).toBe('Won: a weekly challenge');
  });
});

describe('challenges (repo)', () => {
  it('start, list with progress, at most 3 active, no duplicates, cancel', () => {
    const { me } = repos();
    const today = '2026-12-23'; // Wednesday
    const a = me.createChallenge({ kind: 'no_category', categoryId: cat(me, 'Eating out'), target: null }, today);
    expect(a.ok).toBe(true);
    expect(me.createChallenge({ kind: 'no_category', categoryId: cat(me, 'Eating out'), target: null }, today)).toEqual({ ok: false, error: 'duplicate' });
    expect(me.createChallenge({ kind: 'under_amount', categoryId: cat(me, 'Groceries'), target: 10_000 }, today).ok).toBe(true);
    const c = me.createChallenge({ kind: 'log_every_day', categoryId: null, target: 1 }, today);
    expect(c.ok).toBe(true);
    expect(MAX_ACTIVE_CHALLENGES).toBe(3);
    expect(me.createChallenge({ kind: 'no_spend_days', categoryId: null, target: 2 }, today)).toEqual({ ok: false, error: 'too_many' });

    spend(me, '2026-12-22', 900, 'Groceries'); // before the start: not counted
    spend(me, '2026-12-23', 4_000, 'Groceries');
    const { active, lastWeek } = me.weekChallenges('2026-12-24');
    expect(lastWeek).toEqual([]);
    expect(active.map((x) => [x.kind, x.weekStart, x.startDate, x.target, x.progress.state, x.progress.done])).toEqual([
      ['no_category', '2026-12-21', '2026-12-23', null, 'on_track', 2],
      ['under_amount', '2026-12-21', '2026-12-23', 10_000, 'on_track', 4_000],
      ['log_every_day', '2026-12-21', '2026-12-23', 5, 'on_track', 1], // target: the 5 days left, whatever was sent
    ]);

    if (!c.ok) throw new Error('c');
    expect(me.cancelChallenge(c.id)).toBe(true);
    expect(me.cancelChallenge(c.id)).toBe(false); // only active ones
    expect(me.getChallenge(c.id, today)?.status).toBe('cancelled');
    expect(me.createChallenge({ kind: 'no_spend_days', categoryId: null, target: 2 }, today).ok).toBe(true); // a free place again
  });

  it('refuses bad input and categories that are not usable', () => {
    const { me, sam } = repos();
    const today = '2026-12-22'; // Tuesday: 6 days left
    expect(me.createChallenge({ kind: 'no_spend_days', categoryId: null, target: 7 }, today)).toEqual({ ok: false, error: 'invalid' });
    expect(me.createChallenge({ kind: 'no_spend_days', categoryId: cat(me, 'Groceries'), target: 2 }, today)).toEqual({ ok: false, error: 'invalid' });
    expect(me.createChallenge({ kind: 'no_category', categoryId: null, target: null }, today)).toEqual({ ok: false, error: 'invalid' });
    expect(me.createChallenge({ kind: 'under_amount', categoryId: cat(me, 'Groceries'), target: 0 }, today)).toEqual({ ok: false, error: 'invalid' });
    expect(me.createChallenge({ kind: 'nope' as never, categoryId: null, target: null }, today)).toEqual({ ok: false, error: 'invalid' });
    expect(me.createChallenge({ kind: 'log_every_day', categoryId: null, target: null }, '2026-02-30')).toEqual({ ok: false, error: 'invalid' });
    // someone else's category, an income category, an archived one
    expect(me.createChallenge({ kind: 'no_category', categoryId: cat(sam, 'Groceries'), target: null }, today)).toEqual({ ok: false, error: 'not_found' });
    expect(me.createChallenge({ kind: 'no_category', categoryId: cat(me, 'Salary'), target: null }, today)).toEqual({ ok: false, error: 'not_found' });
    me.setArchived(cat(me, 'Shopping'), true);
    expect(me.createChallenge({ kind: 'no_category', categoryId: cat(me, 'Shopping'), target: null }, today)).toEqual({ ok: false, error: 'not_found' });
  });

  it('decided lazily once Sunday is over: a win earns a badge once; nothing twice', () => {
    const { db, me, meId } = repos();
    const won = me.createChallenge({ kind: 'no_category', categoryId: cat(me, 'Eating out'), target: null }, '2026-12-23');
    const lost = me.createChallenge({ kind: 'under_amount', categoryId: cat(me, 'Groceries'), target: 1_000 }, '2026-12-23');
    if (!won.ok || !lost.ok) throw new Error('create');
    spend(me, '2026-12-26', 1_500, 'Groceries');
    expect(me.checkBadges('2026-12-27')).not.toContain(`challenge-${won.id}`); // Sunday isn't over
    expect(me.getChallenge(lost.id, '2026-12-27')?.progress.state).toBe('missed'); // shown as missed already
    expect(me.getChallenge(lost.id, '2026-12-27')?.status).toBe('active');

    const fresh = me.checkBadges('2026-12-28');
    expect(fresh).toContain(`challenge-${won.id}`);
    expect(fresh).not.toContain(`challenge-${lost.id}`);
    expect(me.getChallenge(won.id, '2026-12-28')?.status).toBe('won');
    expect(me.getChallenge(lost.id, '2026-12-28')?.status).toBe('lost');
    expect(me.checkBadges('2026-12-28')).toEqual([]);
    expect(me.checkBadges('2027-01-05')).toEqual([]);
    // later entries in that week don't change a decided challenge
    spend(me, '2026-12-24', 100, 'Eating out');
    me.checkBadges('2027-01-06');
    expect(me.getChallenge(won.id, '2027-01-06')?.status).toBe('won');
    expect(db.prepare("SELECT COUNT(*) AS n FROM badges WHERE user_id = ? AND code GLOB 'challenge-*'").get(meId)).toEqual({ n: 1 });
    expect(me.badgeNames().challenges?.get(lost.id)).toBe('Groceries under the limit this week');
    expect(badgeInfo(`challenge-${won.id}`, me.badgeNames())?.name).toBe('Won: No Eating out this week');

    // last week's results are listed next to this week's
    const w = me.weekChallenges('2026-12-29');
    expect(w.active).toEqual([]);
    expect(w.lastWeek.map((x) => x.status)).toEqual(['won', 'lost']);
    expect(me.weekChallenges('2027-01-05').lastWeek).toEqual([]);
    expect(me.challengesWonBetween('2026-01-01', '2026-12-31')).toBe(1);
    expect(me.challengesWonBetween('2027-01-01', '2027-12-31')).toBe(0);
  });

  it('a finished week makes room before the place count is checked', () => {
    const { me } = repos();
    for (const kind of ['log_every_day', 'no_spend_days'] as const) {
      expect(me.createChallenge({ kind, categoryId: null, target: kind === 'no_spend_days' ? 1 : null }, '2026-12-27').ok).toBe(true);
    }
    expect(me.createChallenge({ kind: 'no_category', categoryId: cat(me, 'Rent'), target: null }, '2026-12-27').ok).toBe(true);
    expect(me.createChallenge({ kind: 'no_category', categoryId: cat(me, 'Health'), target: null }, '2026-12-27')).toEqual({ ok: false, error: 'too_many' });
    // Monday of the next week (across the year end): the three are decided first
    const r = me.createChallenge({ kind: 'no_category', categoryId: cat(me, 'Health'), target: null }, '2026-12-28');
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('r');
    expect(me.getChallenge(r.id, '2026-12-28')).toMatchObject({ weekStart: '2026-12-28', startDate: '2026-12-28' });
    expect(me.weekChallenges('2026-12-28').active).toHaveLength(1);
  });

  it('one person never sees or changes another\'s challenges', () => {
    const { me, sam } = repos();
    const r = me.createChallenge({ kind: 'log_every_day', categoryId: null, target: null }, '2026-12-23');
    if (!r.ok) throw new Error('r');
    expect(sam.getChallenge(r.id, '2026-12-23')).toBeUndefined();
    expect(sam.cancelChallenge(r.id)).toBe(false);
    expect(sam.weekChallenges('2026-12-23').active).toEqual([]);
    expect(sam.badgeNames().challenges?.size).toBe(0);
    expect(me.getChallenge(r.id, '2026-12-23')?.status).toBe('active');
    // sam's activity doesn't count for me
    sam.checkIn('2026-12-24');
    expect(me.getChallenge(r.id, '2026-12-24')?.progress.done).toBe(0);
  });
});

/** An app whose clock can be moved, with two people signed in. */
async function two(start: string) {
  // Sign in near the real clock (session expiry uses it), then move the app's clock.
  let t = Date.now();
  const ctx = makeApp({ TZ: 'UTC' }, undefined, () => t);
  addUser(ctx.db, 'sam', 'sam-password-1', 'Sam');
  const me = await signInAs(ctx, 'me', 'correct horse battery');
  const sam = await signInAs(ctx, 'sam', 'sam-password-1');
  const samId = (ctx.db.prepare("SELECT id FROM users WHERE username = 'sam'").get() as { id: number }).id;
  t = Date.parse(start);
  return {
    ...ctx,
    me,
    sam,
    myRepo: createRepo(ctx.db, ctx.userId),
    samRepo: createRepo(ctx.db, samId),
    setNow: (iso: string) => { t = Date.parse(iso); },
  };
}

describe('challenges (pages)', () => {
  it('start from the sheet, see it on Progress and Home, stop it', async () => {
    const h = await two('2026-12-23T15:00:00Z'); // Wednesday
    const page = (await h.me.get('/progress')).text;
    expect(page).toContain("This week's challenges");
    expect(page).toContain('href="/challenges/new"');
    expect(page).toContain('id="sheet-body"');

    const form = await h.me.get('/challenges/new', true);
    expect(form.status).toBe(200);
    expect(form.text).toContain('action="/challenges"');
    expect(form.text).toContain('<option value="5">5 days</option>'); // Wed–Sun
    expect(form.text).not.toContain('6 days</option>');

    const eating = cat(h.myRepo, 'Eating out');
    const saved = await h.me.post('/challenges', { kind: 'no_category', categoryId: String(eating) }, true);
    expect(saved.status).toBe(200);
    expect(saved.headers['hx-trigger']).toBe('closeSheet');
    expect(saved.text).toContain('id="challenges-view"');
    expect(saved.text).toContain('No Eating out this week');
    expect(saved.text).toContain('1 of 5 days clear');

    const plain = await h.me.post('/challenges', { kind: 'under_amount', categoryId: String(cat(h.myRepo, 'Groceries')), amount: '100' });
    expect(plain.status).toBe(303);
    expect(plain.headers['location']).toBe('/progress');
    expect((await h.me.get('/progress')).text).toContain('Groceries under $100.00 this week');

    const home = (await h.me.get('/')).text;
    expect(home).toContain("This week's challenges");
    expect(home).toContain('No Eating out this week');
    expect((await h.me.get('/?month=2026-11')).text).not.toContain("This week's challenges"); // current month only

    const id = h.myRepo.weekChallenges('2026-12-23').active[0]!.id;
    const sheet = await h.me.get(`/challenges/${id}`, true);
    expect(sheet.status).toBe(200);
    expect(sheet.text).toContain('Stop this challenge');
    const stopped = await h.me.post(`/challenges/${id}/cancel`, {}, true);
    expect(stopped.status).toBe(200);
    expect(stopped.text).not.toContain('No Eating out this week');
    expect(h.myRepo.getChallenge(id, '2026-12-23')?.status).toBe('cancelled');
    const again = await h.me.get(`/challenges/${id}`, true);
    expect(again.text).not.toContain('Stop this challenge');
  });

  it('every challenge sheet also opens as a plain page (no htmx, new tab, reload)', async () => {
    const h = await two('2026-12-23T15:00:00Z');
    const form = await h.me.get('/challenges/new');
    expect(form.status).toBe(200);
    expect(form.text).toContain('action="/challenges"');
    expect(form.text).toContain('class="tabbar"');
    const bad = await h.me.post('/challenges', { kind: 'under_amount', categoryId: String(cat(h.myRepo, 'Groceries')), amount: 'abc' });
    expect(bad.status).toBe(400);
    expect(bad.text).toContain('action="/challenges"');
    h.myRepo.createChallenge({ kind: 'no_spend_days', categoryId: null, target: 2 }, '2026-12-23');
    const id = h.myRepo.weekChallenges('2026-12-23').active[0]!.id;
    const sheet = await h.me.get(`/challenges/${id}`);
    expect(sheet.status).toBe(200);
    expect(sheet.text).toContain('Stop this challenge');
    // Home doesn't say "no-spend days" twice on one line
    const home = (await h.me.get('/')).text;
    expect(home).toContain('2 no-spend days this week');
    expect(home).toMatch(/st-on_track">0 of 2 so far</);
    expect(home).not.toContain('of 2 no-spend days');
  });

  it('shows missed at once and decides after Sunday, in the person\'s time zone', async () => {
    const h = await two('2026-12-23T15:00:00Z');
    createAuthRepo(h.db).setPreferences(h.userId, { currency: 'USD', timeZone: 'America/New_York' });
    await h.me.post('/challenges', { kind: 'no_category', categoryId: String(cat(h.myRepo, 'Eating out')) }, true);
    const id = h.myRepo.weekChallenges('2026-12-23').active[0]!.id;
    spend(h.myRepo, '2026-12-23', 1_250, 'Eating out');
    const p = (await h.me.get('/progress')).text;
    expect(p).toContain('Missed');
    expect(p).toContain('Spent on Eating out');
    expect(h.myRepo.getChallenge(id, '2026-12-23')?.status).toBe('active'); // decided after Sunday
    h.setNow('2026-12-28T04:30:00Z'); // 23:30 on Sunday in New York
    await h.me.get('/progress');
    expect(h.myRepo.getChallenge(id, '2026-12-27')?.status).toBe('active');
    h.setNow('2026-12-28T05:30:00Z'); // 00:30 on Monday in New York
    const after = (await h.me.get('/progress')).text;
    expect(h.myRepo.getChallenge(id, '2026-12-28')?.status).toBe('lost');
    expect(after).toContain('Last week');
    expect(after).toContain('Lost');
  });

  it('400s with messages for bad input', async () => {
    const h = await two('2026-12-22T15:00:00Z'); // Tuesday
    const groceries = String(cat(h.myRepo, 'Groceries'));
    const cases: Array<[Record<string, string>, string]> = [
      [{ kind: 'spend_less' }, 'Pick a challenge.'],
      [{}, 'Pick a challenge.'],
      [{ kind: 'under_amount', categoryId: groceries, amount: '' }, 'Enter an amount like 100 or 100.00.'],
      [{ kind: 'under_amount', categoryId: groceries, amount: '-5' }, 'Enter an amount like 100 or 100.00.'],
      [{ kind: 'under_amount', categoryId: groceries, amount: '100001' }, 'Enter an amount like 100 or 100.00.'],
      [{ kind: 'no_spend_days', days: '7' }, 'Pick how many days.'],
      [{ kind: 'no_spend_days', days: '0' }, 'Pick how many days.'],
      [{ kind: 'no_spend_days', days: 'x' }, 'Pick how many days.'],
      [{ kind: 'no_category', categoryId: 'abc' }, 'Pick a category.'],
      [{ kind: 'no_category', categoryId: String(cat(h.samRepo, 'Groceries')) }, 'Pick a category.'], // someone else's
      [{ kind: 'no_category', categoryId: String(cat(h.myRepo, 'Salary')) }, 'Pick a category.'],
      [{ kind: 'no_category', categoryId: '1'.repeat(20) }, 'Pick a challenge.'],
    ];
    for (const [body, msg] of cases) {
      const r = await h.me.post('/challenges', body, true);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.text, JSON.stringify(body)).toContain(msg);
      expect(r.headers['hx-retarget']).toBe('#sheet-body');
    }
    expect(h.myRepo.weekChallenges('2026-12-22').active).toEqual([]);

    for (const kind of ['log_every_day', 'no_spend_days'] as const) await h.me.post('/challenges', { kind, days: '2' }, true);
    await h.me.post('/challenges', { kind: 'no_category', categoryId: groceries }, true);
    const full = await h.me.post('/challenges', { kind: 'no_category', categoryId: String(cat(h.myRepo, 'Rent')) }, true);
    expect(full.status).toBe(400);
    expect(full.text).toContain('You already have 3 challenges going');
    const dup = (await h.me.get('/progress')).text;
    expect(dup).not.toContain('href="/challenges/new"');
    expect(dup).toContain('Up to 3 at a time');
  });

  it('CSRF and someone else\'s challenge', async () => {
    const h = await two('2026-12-23T15:00:00Z');
    const r = h.myRepo.createChallenge({ kind: 'log_every_day', categoryId: null, target: null }, '2026-12-23');
    if (!r.ok) throw new Error('r');
    const noToken = await request(h.app).post('/challenges').set('Cookie', h.me.cookie).type('form').send({ kind: 'log_every_day' });
    expect(noToken.status).toBe(403);
    const noTokenCancel = await request(h.app).post(`/challenges/${r.id}/cancel`).set('Cookie', h.me.cookie).type('form').send({});
    expect(noTokenCancel.status).toBe(403);
    expect((await h.sam.get(`/challenges/${r.id}`)).status).toBe(404);
    expect((await h.sam.post(`/challenges/${r.id}/cancel`, {})).status).toBe(404);
    expect((await h.me.get('/challenges/999999')).status).toBe(404);
    expect((await h.me.get('/challenges/abc')).status).toBe(404);
    expect(h.myRepo.getChallenge(r.id, '2026-12-23')?.status).toBe('active');
    expect((await h.sam.get('/progress')).text).not.toContain('Log something every day this week');
    expect((await request(h.app).get('/challenges/new')).status).toBe(302);
  });
});

describe('challenges table (migration 9)', () => {
  it('start_date lies inside its week; ids are never handed out twice', () => {
    const { db, meId } = repos();
    const ins = (week: string, start: string | null) => db.prepare(
      "INSERT INTO challenges (user_id, kind, target, week_start, start_date) VALUES (?, 'log_every_day', NULL, ?, ?)",
    ).run(meId, week, start);
    expect(() => ins('2026-12-21', '2026-12-23')).not.toThrow();
    expect(() => ins('2026-12-21', null)).not.toThrow();
    expect(() => ins('2026-12-21', '2026-12-27')).not.toThrow(); // Sunday
    expect(() => ins('2026-12-28', '2027-01-03')).not.toThrow(); // across the year end
    for (const bad of ['2026-12-20', '2026-12-28', '2026-12-2x', '2026-02-30']) {
      expect(() => ins('2026-12-21', bad), bad).toThrow(/CHECK/);
    }
    const last = Number(ins('2026-12-21', null).lastInsertRowid);
    db.prepare('DELETE FROM challenges WHERE id = ?').run(last);
    expect(Number(ins('2026-12-21', null).lastInsertRowid)).toBe(last + 1); // AUTOINCREMENT: a deleted id isn't reused
  });
});
