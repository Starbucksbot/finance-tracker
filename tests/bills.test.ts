import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createRepo, type Repo } from '../src/db/repo.js';
import { occurrencesBetween, type Schedule } from '../src/recurring.js';
import { soonLabel } from '../src/routes/bills.js';
import { addUser, makeApp, signInAs } from './helpers.js';

describe('occurrencesBetween (projection)', () => {
  it('weekly: every 7 days inside the window, across a month and year end', () => {
    const s: Schedule = { cadence: 'weekly', day: 5 }; // Fridays
    expect(occurrencesBetween(s, '2026-12-25', '2026-12-22', '2027-01-15')).toEqual(['2026-12-25', '2027-01-01', '2027-01-08', '2027-01-15']);
  });

  it('biweekly keeps its rhythm from the next date, even when the window starts later', () => {
    const s: Schedule = { cadence: 'biweekly', day: 5 };
    expect(occurrencesBetween(s, '2026-12-04', '2027-01-01', '2027-01-31')).toEqual(['2027-01-01', '2027-01-15', '2027-01-29']);
    expect(occurrencesBetween(s, '2026-12-11', '2027-01-01', '2027-01-31')).toEqual(['2027-01-08', '2027-01-22']);
  });

  it('monthly on the 31st clamps like posting does', () => {
    const s: Schedule = { cadence: 'monthly', day: 31 };
    expect(occurrencesBetween(s, '2027-01-31', '2027-02-01', '2027-04-30')).toEqual(['2027-02-28', '2027-03-31', '2027-04-30']);
  });

  it('nothing before the next date, nothing for an empty window, capped', () => {
    const s: Schedule = { cadence: 'weekly', day: 1 };
    expect(occurrencesBetween(s, '2027-02-01', '2027-01-01', '2027-01-31')).toEqual([]);
    expect(occurrencesBetween(s, '2027-01-04', '2027-01-31', '2027-01-01')).toEqual([]);
    expect(occurrencesBetween(s, '2027-01-04', '2027-01-01', '2027-12-31', 3)).toHaveLength(3);
  });

  it('matches what postRecurring actually posts', () => {
    const { me, db } = (() => {
      const ctx = makeApp();
      return { me: createRepo(ctx.db, ctx.userId), db: ctx.db };
    })();
    const s: Schedule = { cadence: 'biweekly', day: 3 };
    const r = me.createRecurring({ kind: 'expense', amountCents: 100, categoryId: cat(me, 'Rent'), note: '', cadence: s.cadence, day: s.day, nextDate: '2026-12-02' });
    if (!r.ok) throw new Error('rule');
    const projected = occurrencesBetween(s, '2026-12-02', '2026-12-01', '2027-03-31');
    me.postRecurring('2027-03-31');
    const posted = (db.prepare('SELECT date FROM entries WHERE recurring_id = ? ORDER BY date').all(r.id) as Array<{ date: string }>).map((e) => e.date);
    expect(posted).toEqual(projected);
  });
});

describe('soonLabel', () => {
  it('Today, Tomorrow, then the weekday', () => {
    expect(soonLabel('2026-12-22', '2026-12-22')).toBe('Today');
    expect(soonLabel('2026-12-23', '2026-12-22')).toBe('Tomorrow');
    expect(soonLabel('2026-12-25', '2026-12-22')).toBe('Fri');
    expect(soonLabel('2027-01-01', '2026-12-31')).toBe('Tomorrow');
  });
});

const cat = (r: Repo, name: string): number => r.listCategories().find((c) => c.name === name)!.id;

/** An app at a fixed moment (UTC), two people signed in. */
async function app(at: string) {
  let t = Date.now(); // sign in on the real clock, then move the app's clock
  const ctx = makeApp({ TZ: 'UTC' }, undefined, () => t);
  addUser(ctx.db, 'sam', 'sam-password-1', 'Sam');
  const me = await signInAs(ctx, 'me', 'correct horse battery');
  const sam = await signInAs(ctx, 'sam', 'sam-password-1');
  const samId = (ctx.db.prepare("SELECT id FROM users WHERE username = 'sam'").get() as { id: number }).id;
  t = Date.parse(at);
  return { ...ctx, me, sam, myRepo: createRepo(ctx.db, ctx.userId), samRepo: createRepo(ctx.db, samId) };
}

function rule(r: Repo, over: Partial<Parameters<Repo['createRecurring']>[0]> = {}): number {
  const res = r.createRecurring({
    kind: 'expense', amountCents: 140_000, categoryId: cat(r, 'Rent'), note: '', cadence: 'monthly', day: 1, nextDate: '2027-01-01', ...over,
  });
  if (!res.ok) throw new Error(`createRecurring: ${res.error}`);
  return res.id;
}

/** "Rent|+$10.00|Entered" rows in page order. */
const billRows = (html: string): string[] =>
  [...html.matchAll(/<li class="row bill( posted)?">[\s\S]*?<strong>([^<]+)<\/strong>\s*<small>([^<]*)<\/small>[\s\S]*?<span class="amt[^"]*">([^<]+)<\/span>/g)]
    .map((m) => `${m[2]}|${m[4]}|${m[3]}`);

const dayCell = (html: string, day: number): string => {
  const cells = [...html.matchAll(/<li class="cal-day bday[^"]*">[\s\S]*?<\/li>/g)].map((m) => m[0]);
  return cells[day - 1] ?? '';
};

describe('GET /bills', () => {
  it('projects weekly, biweekly and monthly rules into the month with totals', async () => {
    const h = await app('2026-12-22T12:00:00Z');
    rule(h.myRepo, { nextDate: '2027-01-01' });
    rule(h.myRepo, { kind: 'income', categoryId: cat(h.myRepo, 'Salary'), amountCents: 200_000, cadence: 'biweekly', day: 5, nextDate: '2027-01-08' });
    rule(h.myRepo, { categoryId: cat(h.myRepo, 'Transport'), amountCents: 1_000, cadence: 'weekly', day: 1, nextDate: '2026-12-28' });
    const html = (await h.me.get('/bills?month=2027-01')).text;
    expect(html).toContain('January 2027');
    expect(billRows(html)).toEqual([
      'Rent|$1,400.00|Coming up',
      'Transport|$10.00|Coming up', // Jan 4
      'Salary|+$2,000.00|Coming up', // Jan 8
      'Transport|$10.00|Coming up', // Jan 11
      'Transport|$10.00|Coming up', // Jan 18
      'Salary|+$2,000.00|Coming up', // Jan 22
      'Transport|$10.00|Coming up', // Jan 25
    ]);
    expect(html).toMatch(/<small>Going out<\/small><strong>\$1,440\.00<\/strong>/);
    expect(html).toMatch(/<small>Coming in<\/small><strong class="inc">\+?\$4,000\.00<\/strong>/);
    expect(html).not.toContain('To savings</small>');
    expect(dayCell(html, 1)).toContain('b-out');
    expect(dayCell(html, 8)).toContain('b-in');
    expect(dayCell(html, 8)).not.toContain('b-out');
    expect(dayCell(html, 2)).not.toContain('bdots');
    expect(html).toContain('href="/bills?month=2026-12"');
    expect(html).toContain('href="/bills?month=2027-02"');
  });

  it('past days show what was posted; future days the projection; no double counting today', async () => {
    const h = await app('2026-12-22T12:00:00Z');
    const id = rule(h.myRepo, { categoryId: cat(h.myRepo, 'Transport'), amountCents: 1_000, cadence: 'weekly', day: 2, nextDate: '2026-12-01' });
    const html = (await h.me.get('/bills')).text; // this request posts Dec 1, 8, 15, 22
    expect(h.myRepo.getRecurring(id)!.nextDate).toBe('2026-12-29');
    expect(billRows(html)).toEqual([
      'Transport|$10.00|Entered',
      'Transport|$10.00|Entered',
      'Transport|$10.00|Entered',
      'Transport|$10.00|Entered',
      'Transport|$10.00|Coming up',
    ]);
    expect(dayCell(html, 1)).toContain('bday past');
    expect(dayCell(html, 22)).toContain('today');
    expect(html).toMatch(/<small>Going out<\/small><strong>\$50\.00<\/strong>/);
  });

  it('a past month shows only what was posted, even after the rule changed', async () => {
    const h = await app('2026-12-22T12:00:00Z');
    const id = rule(h.myRepo, { amountCents: 100_000, nextDate: '2026-11-01' });
    h.myRepo.postRecurring('2026-12-22');
    h.myRepo.updateRecurring(id, { amountCents: 150_000, note: '', cadence: 'monthly', day: 1, nextDate: '2027-01-01' });
    expect(billRows((await h.me.get('/bills?month=2026-11')).text)).toEqual(['Rent|$1,000.00|Entered']);
    expect(billRows((await h.me.get('/bills?month=2027-01')).text)).toEqual(['Rent|$1,500.00|Coming up']);
  });

  it('paused rules are left out; deposits show in the accent with a To savings total', async () => {
    const h = await app('2026-12-22T12:00:00Z');
    const paused = rule(h.myRepo);
    h.myRepo.setPaused(paused, true, '2026-12-22');
    const acc = h.myRepo.createAccount({ name: 'Rainy day', kind: 'savings', openingCents: 0 }, '2026-12-01');
    if (!acc.ok) throw new Error('acct');
    rule(h.myRepo, { kind: 'deposit', categoryId: null, accountId: acc.id, amountCents: 5_000, day: 15, nextDate: '2027-01-15' });
    const html = (await h.me.get('/bills?month=2027-01')).text;
    expect(billRows(html)).toEqual(['Add to Rainy day|+$50.00|Coming up']);
    expect(html).toContain('amt b-save-t');
    expect(dayCell(html, 15)).toContain('b-save');
    expect(html).toMatch(/<small>To savings<\/small><strong>\$50\.00<\/strong>/);
  });

  it('goes up to 12 months ahead; further is clamped; a bad month falls back to this one', async () => {
    const h = await app('2026-12-22T12:00:00Z');
    rule(h.myRepo, { nextDate: '2027-01-01' });
    const last = (await h.me.get('/bills?month=2027-12')).text;
    expect(last).toContain('December 2027');
    expect(last).not.toContain('href="/bills?month=2028-01"');
    expect(billRows(last)).toEqual(['Rent|$1,400.00|Coming up']);
    expect((await h.me.get('/bills?month=2031-05')).text).toContain('December 2027');
    expect((await h.me.get('/bills?month=nope')).text).toContain('December 2026');
    expect((await h.me.get('/bills?month=1990-01')).text).toContain('Nothing repeats in January 1990');
  });

  it('empty: a friendly message', async () => {
    const h = await app('2026-12-22T12:00:00Z');
    const html = (await h.me.get('/bills')).text;
    expect(html).toContain('Nothing repeats in December 2026');
    expect(html).toContain('Set Repeat on an entry');
  });

  it("never shows another person's rules or posted entries", async () => {
    const h = await app('2026-12-22T12:00:00Z');
    rule(h.samRepo, { note: 'sam secret', amountCents: 77_700, nextDate: '2026-12-01' });
    h.samRepo.postRecurring('2026-12-22');
    rule(h.samRepo, { note: 'sam future', amountCents: 88_800, nextDate: '2027-01-01' });
    for (const m of ['2026-12', '2027-01']) {
      const html = (await h.me.get(`/bills?month=${m}`)).text;
      expect(billRows(html)).toEqual([]);
      expect(html).not.toContain('sam secret');
      expect(html).not.toContain('sam future');
      expect(html).not.toContain('$777.00');
      expect(html).not.toContain('$888.00');
    }
    expect(h.myRepo.recurringPostedBetween('2026-01-01', '2027-12-31')).toEqual([]);
    expect(h.samRepo.recurringPostedBetween('2026-01-01', '2027-12-31')).toHaveLength(1);
    expect(billRows((await h.sam.get('/bills?month=2027-01')).text).sort()).toEqual(['sam future|$888.00|Coming up · Rent', 'sam secret|$777.00|Coming up · Rent']);
  });

  it('linked from More and from Repeating; signed out goes to sign in', async () => {
    const h = await app('2026-12-22T12:00:00Z');
    const more = (await h.me.get('/more')).text;
    expect(more).toContain('href="/bills"');
    // two rows that don't sound like the same thing
    expect(more).toContain('<strong>Repeating entries</strong>');
    expect(more).toContain('<strong>Bills calendar</strong>');
    expect(more).not.toContain('Bills &amp; repeats');
    rule(h.myRepo);
    expect((await h.me.get('/recurring')).text).toContain('href="/bills?from=recurring"');
    const res = await request(h.app).get('/bills');
    expect(res.status).toBe(302);
    expect(res.headers['location']).toBe('/login');
  });
});

describe('Home "Coming up"', () => {
  it('the next 7 days, at most 3, with +N more, linked to /bills', async () => {
    const h = await app('2026-12-22T12:00:00Z'); // a Tuesday
    rule(h.myRepo, { categoryId: cat(h.myRepo, 'Transport'), amountCents: 1_000, cadence: 'weekly', day: 3, nextDate: '2026-12-23' }); // Wed 23
    rule(h.myRepo, { amountCents: 140_000, cadence: 'monthly', day: 25, nextDate: '2026-12-25' }); // Fri 25
    rule(h.myRepo, { kind: 'income', categoryId: cat(h.myRepo, 'Salary'), amountCents: 200_000, cadence: 'biweekly', day: 1, nextDate: '2026-12-28' }); // Mon 28
    rule(h.myRepo, { categoryId: cat(h.myRepo, 'Utilities'), amountCents: 5_000, cadence: 'monthly', day: 29, nextDate: '2026-12-29' }); // Tue 29: day 8, out
    rule(h.myRepo, { categoryId: cat(h.myRepo, 'Health'), amountCents: 2_000, cadence: 'monthly', day: 28, nextDate: '2026-12-28' }); // Mon 28
    const html = (await h.me.get('/')).text;
    expect(html).toContain('<a class="coming-up" href="/bills?from=home">');
    const items = [...html.matchAll(/<span class="cu-item">([^<]+)<\/span>/g)].map((m) => m[1]);
    expect(items).toEqual(['Transport $10.00 · Tomorrow', 'Rent $1,400.00 · Fri', 'Health $20.00 · Mon']);
    expect(html).toContain('+1 more');
    expect(html).not.toContain('Utilities $50.00');
  });

  it("names each by its note (Netflix), falling back to the category; Bills shows the category under it", async () => {
    const h = await app('2026-12-22T12:00:00Z');
    rule(h.myRepo, { categoryId: cat(h.myRepo, 'Shopping'), amountCents: 1_599, note: 'Netflix', cadence: 'monthly', day: 24, nextDate: '2026-12-24' });
    rule(h.myRepo, { categoryId: cat(h.myRepo, 'Utilities'), amountCents: 5_000, cadence: 'monthly', day: 23, nextDate: '2026-12-23' });
    const html = (await h.me.get('/')).text;
    const items = [...html.matchAll(/<span class="cu-item">([^<]+)<\/span>/g)].map((m) => m[1]);
    expect(items).toEqual(['Utilities $50.00 · Tomorrow', 'Netflix $15.99 · Thu']);
    expect(billRows((await h.me.get('/bills?month=2026-12')).text)).toEqual(['Utilities|$50.00|Coming up', 'Netflix|$15.99|Coming up · Shopping']);
  });

  it('hidden when nothing is coming, for paused rules, and on other months', async () => {
    const h = await app('2026-12-22T12:00:00Z');
    expect((await h.me.get('/')).text).not.toContain('coming-up');
    const id = rule(h.myRepo, { nextDate: '2026-12-24', day: 24 });
    expect((await h.me.get('/')).text).toContain('Rent $1,400.00 · Thu');
    expect((await h.me.get('/?month=2026-11')).text).not.toContain('coming-up');
    expect((await h.me.get('/?month=2027-01')).text).not.toContain('coming-up');
    h.myRepo.setPaused(id, true, '2026-12-22');
    expect((await h.me.get('/')).text).not.toContain('coming-up');
  });

  it("only the person's own rules", async () => {
    const h = await app('2026-12-22T12:00:00Z');
    rule(h.samRepo, { nextDate: '2026-12-24', day: 24 });
    expect((await h.me.get('/')).text).not.toContain('coming-up');
    expect((await h.sam.get('/')).text).toContain('coming-up');
  });
});
