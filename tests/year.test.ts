import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createRepo, type Repo } from '../src/db/repo.js';
import {
  latestReviewYear,
  longestBetween,
  noSpendInYear,
  reviewYearOr,
  yearBannerYear,
  yearMath,
  type YearMonth,
} from '../src/habits.js';
import { addUser, makeApp, signInAs } from './helpers.js';

const cat = (r: Repo, name: string): number => {
  const c = r.listCategories({ includeArchived: true }).find((x) => x.name === name);
  if (!c) throw new Error(`no category ${name}`);
  return c.id;
};
const add = (r: Repo, date: string, cents: number, name = 'Groceries', note = ''): number =>
  r.createEntry({ date, amountCents: cents, categoryId: cat(r, name), note });

const ym = (month: string, incomeCents: number, spentCents: number, entries = 1, savedCents = 0): YearMonth =>
  ({ month, incomeCents, spentCents, savedCents, entries });

describe('year in review maths', () => {
  it('totals, savings rate, best and toughest month (earliest on a tie)', () => {
    const m = yearMath([
      ym('2026-03', 100_000, 40_000, 3, 10_000),
      ym('2026-01', 100_000, 90_000, 2, 5_000),
      ym('2026-02', 0, 0, 0),
      ym('2026-04', 100_000, 40_000, 1, -5_000),
    ]);
    expect(m).toEqual({
      incomeCents: 300_000,
      spentCents: 170_000,
      savedCents: 10_000,
      savingsRatePct: 3,
      best: { month: '2026-03', leftCents: 60_000 },
      toughest: { month: '2026-01', leftCents: 10_000 },
      entries: 6,
    });
  });

  it('no income → no rate; one month with entries → no toughest; nothing → nothing', () => {
    expect(yearMath([ym('2026-05', 0, 5_000)])).toMatchObject({ savingsRatePct: null, best: { month: '2026-05', leftCents: -5_000 }, toughest: null });
    expect(yearMath([])).toMatchObject({ incomeCents: 0, best: null, toughest: null, entries: 0, savingsRatePct: null });
  });

  it('which year: this one from Dec 1 (so far), otherwise last year; bad values fall back', () => {
    expect(latestReviewYear('2026-12-01')).toBe(2026);
    expect(latestReviewYear('2026-11-30')).toBe(2025);
    expect(latestReviewYear('2027-01-01')).toBe(2026);
    expect(reviewYearOr(undefined, '2026-12-22')).toBe(2026);
    expect(reviewYearOr('2026', '2026-11-30')).toBe(2025);
    expect(reviewYearOr('2027', '2026-12-22')).toBe(2026);
    expect(reviewYearOr('2020', '2026-12-22')).toBe(2020);
    expect(reviewYearOr('1970', '2026-12-22')).toBe(1970);
    expect(reviewYearOr('1969', '2026-12-22')).toBe(2026);
    expect(reviewYearOr('20x6', '2026-12-22')).toBe(2026);
    expect(reviewYearOr(['2020'], '2026-12-22')).toBe(2026);
  });

  it('Home banner: Dec 26 – Jan 31', () => {
    expect(yearBannerYear('2026-12-25')).toBeNull();
    expect(yearBannerYear('2026-12-26')).toBe(2026);
    expect(yearBannerYear('2026-12-31')).toBe(2026);
    expect(yearBannerYear('2027-01-01')).toBe(2026);
    expect(yearBannerYear('2027-01-31')).toBe(2026);
    expect(yearBannerYear('2027-02-01')).toBeNull();
    expect(yearBannerYear('2027-06-15')).toBeNull();
  });

  it('no-spend days and the longest streak inside the year', () => {
    const activity = new Set(['2025-12-30', '2025-12-31', '2026-01-01', '2026-01-02', '2026-03-01', '2026-12-31']);
    const spent = new Set(['2026-01-02']);
    expect(noSpendInYear(2026, spent, activity, '2026-12-31')).toBe(3); // Jan 1, Mar 1, Dec 31
    expect(noSpendInYear(2026, spent, activity, '2026-03-01')).toBe(2);
    // the streak that started in 2025 only counts its 2026 days
    expect(longestBetween(activity, '2026-01-01', '2026-12-31', '2027-01-05')).toBe(2);
    expect(longestBetween(activity, '2025-01-01', '2025-12-31', '2027-01-05')).toBe(2);
    expect(longestBetween(activity, '2027-01-01', '2027-12-31', '2026-06-01')).toBe(0); // not started yet
  });
});

async function two(start: string) {
  let t = Date.now();
  // sessions outlive the clock jumps below (into February)
  const ctx = makeApp({ TZ: 'UTC', SESSION_TTL_DAYS: '365' }, undefined, () => t);
  addUser(ctx.db, 'sam', 'sam-password-1', 'Sam');
  const me = await signInAs(ctx, 'me', 'correct horse battery');
  const sam = await signInAs(ctx, 'sam', 'sam-password-1');
  const samId = (ctx.db.prepare("SELECT id FROM users WHERE username = 'sam'").get() as { id: number }).id;
  t = Date.parse(start);
  return { ...ctx, me, sam, myRepo: createRepo(ctx.db, ctx.userId), samRepo: createRepo(ctx.db, samId), setNow: (iso: string) => { t = Date.parse(iso); } };
}

describe('/year', () => {
  it('shows the year: totals, months, top categories, biggest expense, streak, badges, challenges, entries', async () => {
    const h = await two('2027-01-05T15:00:00Z');
    const r = h.myRepo;
    r.createEntry({ date: '2026-01-15', amountCents: 300_000, categoryId: cat(r, 'Salary'), note: '' });
    r.createEntry({ date: '2026-02-15', amountCents: 300_000, categoryId: cat(r, 'Salary'), note: '' });
    add(r, '2026-01-10', 250_000, 'Rent');
    add(r, '2026-02-03', 120_000, 'Rent', 'February rent');
    add(r, '2026-02-04', 1_000, 'Groceries');
    add(r, '2025-12-31', 999_999, 'Shopping', 'last-year-thing'); // not this year
    const acct = r.createAccount({ name: 'HYSA', kind: 'savings', openingCents: 0 }, '2026-01-01');
    if (!acct.ok) throw new Error('acct');
    expect(r.recordDeposit({ accountId: acct.id, amountCents: 60_000, date: '2026-02-20' }, '2027-01-05').ok).toBe(true);
    const ch = r.createChallenge({ kind: 'log_every_day', categoryId: null, target: null }, '2026-12-27');
    if (!ch.ok) throw new Error('ch');
    r.checkIn('2026-12-27');
    // Sam's year must never show on mine
    add(h.samRepo, '2026-05-05', 777_777, 'Shopping', 'sams-private-note');

    const page = await h.me.get('/year?year=2026');
    expect(page.status).toBe(200);
    const html = page.text;
    expect(html).toContain('2026 in review');
    expect(html).not.toContain('so far');
    expect(html).toContain('$6,000.00'); // income
    expect(html).toContain('$3,710.00'); // spent
    expect(html).toContain('$600.00'); // saved
    expect(html).toContain('10%'); // savings rate
    expect(html).toMatch(/Best month<\/small>\s*<strong>February<\/strong><span>\$1,790\.00 left over/);
    expect(html).toMatch(/Toughest month<\/small>\s*<strong>January<\/strong><span>\$500\.00 left over/);
    expect(html).toMatch(/Biggest single expense<\/small>\s*<strong>\$2,500\.00<\/strong><span>Rent · /);
    expect(html).toMatch(/Entries logged<\/small><strong>5<\/strong>/);
    expect(html).toMatch(/Challenges won<\/small><strong>1<\/strong>/);
    expect(html).toContain('Won: Log something every day this week');
    expect(html).toMatch(/Longest streak<\/small><strong>2 days<\/strong>/); // Feb 3–4
    const top = /h-ytop[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';
    expect(top.indexOf('Rent')).toBeGreaterThan(-1);
    expect(top.indexOf('Rent')).toBeLessThan(top.indexOf('Groceries'));
    expect(top).toContain('$3,700.00');
    expect(top).not.toContain('Shopping');
    for (const leak of ['sams-private-note', '7,777.77', 'last-year-thing', '9,999.99']) expect(html, leak).not.toContain(leak);

    // the year before: navigation, nothing logged
    const before = (await h.me.get('/year?year=2025')).text;
    expect(before).toContain('href="/year?year=2026"');
    expect(before).toContain('$9,999.99');
    // future years fall back to the latest
    expect((await h.me.get('/year?year=2030')).text).toContain('2026 in review');
    expect((await h.me.get('/year?year=abc')).text).toContain('2026 in review');
  });

  it('the current year from Dec 1, labelled so far', async () => {
    const h = await two('2026-12-22T15:00:00Z');
    const html = (await h.me.get('/year')).text;
    expect(html).toContain('2026 in review');
    expect(html).toContain('so far');
    expect(html).not.toContain('href="/year?year=2027"');
    h.setNow('2026-11-30T15:00:00Z');
    expect((await h.me.get('/year?year=2026')).text).toContain('2025 in review');
  });

  it('Home banner Dec 26 – Jan 31 until opened, only with entries that year; More links', async () => {
    const h = await two('2026-12-25T15:00:00Z');
    add(h.myRepo, '2026-06-01', 1_000);
    expect((await h.me.get('/')).text).not.toContain('in review is ready');
    h.setNow('2026-12-26T15:00:00Z');
    let home = (await h.me.get('/')).text;
    expect(home).toContain('Your 2026 in review is ready');
    expect(home).toContain('href="/year?year=2026"');
    expect((await h.sam.get('/')).text).not.toContain('in review is ready'); // Sam logged nothing in 2026
    await h.me.get('/year?year=2026');
    expect((await h.me.get('/')).text).not.toContain('in review is ready');
    // in January the finished year is offered again, once
    h.setNow('2027-01-03T15:00:00Z');
    home = (await h.me.get('/')).text;
    expect(home).toContain('Your 2026 in review is ready');
    await h.me.get('/year');
    expect((await h.me.get('/')).text).not.toContain('in review is ready');

    const more = (await h.me.get('/more')).text;
    for (const href of ['/year', '/bills', '/import', '/progress', '/recap', '/recurring', '/categories', '/export', '/settings', '/password']) {
      expect(more, href).toContain(`href="${href}"`);
    }
    expect(more).toContain('Year in review');
  });

  it('no banner from February on, even when never opened', async () => {
    const h = await two('2027-02-01T15:00:00Z');
    add(h.myRepo, '2026-06-01', 1_000);
    const feb = await h.me.get('/');
    expect(feb.status).toBe(200);
    expect(feb.text).not.toContain('in review is ready');
    h.setNow('2027-01-31T15:00:00Z');
    expect((await h.me.get('/')).text).toContain('Your 2026 in review is ready');
  });

  it('a month that spent more than came in says so in words', async () => {
    const h = await two('2027-01-05T15:00:00Z');
    const r = h.myRepo;
    r.createEntry({ date: '2026-10-15', amountCents: 100_000, categoryId: cat(r, 'Salary'), note: '' });
    add(r, '2026-11-10', 31_770, 'Groceries');
    const html = (await h.me.get('/year?year=2026')).text;
    expect(html).toMatch(/Toughest month<\/small>\s*<strong>November<\/strong><span>\$317\.70 more spent than came in/);
    expect(html).not.toContain('−$317.70 left over');
  });

  it('needs a sign-in', async () => {
    const h = await two('2026-12-22T15:00:00Z');
    expect((await request(h.app).get('/year')).status).toBe(302);
  });
});
