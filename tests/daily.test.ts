import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/index.js';
import { createAuthRepo, createRepo, type Repo } from '../src/db/repo.js';
import { addUser, makeApp, signInAs } from './helpers.js';

function repos() {
  const db = openDb(':memory:');
  const auth = createAuthRepo(db);
  const mk = (u: string): number => {
    const r = auth.createUser({ username: u, displayName: u, passwordHash: 'h' });
    if (!r.ok) throw new Error('dup');
    return r.id;
  };
  return { db, me: createRepo(db, mk('me')), sam: createRepo(db, mk('sam')) };
}

const cat = (r: Repo, name: string): number => r.listCategories().find((c) => c.name === name)!.id;
const spend = (r: Repo, date: string, cents: number, name = 'Groceries'): void => {
  r.createEntry({ date, amountCents: cents, categoryId: cat(r, name), note: '' });
};

describe('dailyAmount (repo)', () => {
  it('no budgets: no month budget and no daily amount', () => {
    const { me } = repos();
    spend(me, '2026-12-01', 5000);
    expect(me.dailyAmount('2026-12-22')).toEqual({
      monthBudgetCents: 0, dailyCents: null, leftTodayCents: null, daysLeft: 10, spentTodayCents: 0,
    });
  });

  it('counts only spending in categories with a limit, before today and today', () => {
    const { me } = repos();
    me.setBudget(cat(me, 'Groceries'), '2026-12', 31_000);
    spend(me, '2026-12-01', 1_000);
    spend(me, '2026-12-22', 400);
    spend(me, '2026-12-05', 99_000, 'Rent'); // no limit: left out
    spend(me, '2026-12-22', 7_000, 'Rent'); // no limit: left out
    spend(me, '2026-12-23', 5_000); // later this month: not yet
    spend(me, '2026-11-30', 8_000); // last month
    me.createEntry({ date: '2026-12-22', amountCents: 50_000, categoryId: cat(me, 'Salary'), note: '' });
    const a = me.dailyAmount('2026-12-22');
    expect(a.monthBudgetCents).toBe(31_000);
    expect(a.daysLeft).toBe(10);
    expect(a.dailyCents).toBe(Math.floor((31_000 - 1_000) / 10));
    expect(a.spentTodayCents).toBe(400);
    expect(a.leftTodayCents).toBe(3_000 - 400);
  });

  it('uses the limit carried forward from an earlier month, plus rollover', () => {
    const { me } = repos();
    const g = cat(me, 'Groceries');
    me.setBudget(g, '2026-10', 20_000); // still in force in December
    me.setRollover(g, '2026-11');
    spend(me, '2026-11-10', 15_000); // $50 left in November → carried into December
    const a = me.dailyAmount('2026-12-01');
    expect(a.monthBudgetCents).toBe(25_000);
    expect(a.daysLeft).toBe(31);
    expect(a.dailyCents).toBe(Math.floor(25_000 / 31));
  });

  it('a "no limit from this month on" row takes the category out', () => {
    const { me } = repos();
    const g = cat(me, 'Groceries');
    me.setBudget(g, '2026-10', 20_000);
    me.setBudget(cat(me, 'Rent'), '2026-12', 10_000);
    me.clearBudget(g, '2026-12');
    spend(me, '2026-12-02', 9_000); // groceries: no limit now, left out
    expect(me.dailyAmount('2026-12-02')).toMatchObject({ monthBudgetCents: 10_000, spentTodayCents: 0, dailyCents: Math.floor(10_000 / 30) });
  });

  it('last day of the month: everything left is for today; Feb in a leap year', () => {
    const { me } = repos();
    me.setBudget(cat(me, 'Groceries'), '2026-12', 31_000);
    spend(me, '2026-12-10', 30_000);
    spend(me, '2026-12-31', 300);
    expect(me.dailyAmount('2026-12-31')).toMatchObject({ daysLeft: 1, dailyCents: 1_000, leftTodayCents: 700 });
    me.setBudget(cat(me, 'Groceries'), '2028-02', 29_000);
    expect(me.dailyAmount('2028-02-29')).toMatchObject({ daysLeft: 1, dailyCents: 29_000 });
    expect(me.dailyAmount('2028-02-01')).toMatchObject({ daysLeft: 29, dailyCents: 1_000 });
  });

  it('over budget: the daily amount is 0 and today shows as over', () => {
    const { me } = repos();
    me.setBudget(cat(me, 'Groceries'), '2026-12', 10_000);
    spend(me, '2026-12-03', 12_000);
    spend(me, '2026-12-22', 600);
    expect(me.dailyAmount('2026-12-22')).toMatchObject({ dailyCents: 0, leftTodayCents: -600 });
  });

  it("never sees another person's budgets or spending", () => {
    const { me, sam } = repos();
    sam.setBudget(cat(sam, 'Groceries'), '2026-12', 99_000);
    spend(sam, '2026-12-22', 5_000);
    expect(me.dailyAmount('2026-12-22').monthBudgetCents).toBe(0);
    me.setBudget(cat(me, 'Groceries'), '2026-12', 10_000);
    expect(me.dailyAmount('2026-12-22')).toMatchObject({ monthBudgetCents: 10_000, spentTodayCents: 0 });
    expect(sam.dailyAmount('2026-12-22')).toMatchObject({ monthBudgetCents: 99_000, spentTodayCents: 5_000 });
  });

  it('todaySummary uses the same allowance', () => {
    const { me } = repos();
    me.setBudget(cat(me, 'Groceries'), '2026-12', 31_000);
    spend(me, '2026-12-05', 7_000, 'Rent');
    spend(me, '2026-12-22', 200);
    const { monthBudgetCents, dailyCents, leftTodayCents, daysLeft } = me.todaySummary('2026-12-22');
    const a = me.dailyAmount('2026-12-22');
    expect({ monthBudgetCents, dailyCents, leftTodayCents, daysLeft }).toEqual({
      monthBudgetCents: a.monthBudgetCents, dailyCents: a.dailyCents, leftTodayCents: a.leftTodayCents, daysLeft: a.daysLeft,
    });
    expect(me.todaySummary('2026-12-22').spentThisMonthCents).toBe(7_200); // all spending still shown there
  });
});

/** An app at a fixed moment (UTC), two people signed in. */
async function app(at: string) {
  // Sign in near the real clock (session expiry uses it), then move the app's clock.
  let t = Date.now();
  const ctx = makeApp({ TZ: 'UTC' }, undefined, () => t);
  addUser(ctx.db, 'sam', 'sam-password-1', 'Sam');
  const me = await signInAs(ctx, 'me', 'correct horse battery');
  const sam = await signInAs(ctx, 'sam', 'sam-password-1');
  const samId = (ctx.db.prepare("SELECT id FROM users WHERE username = 'sam'").get() as { id: number }).id;
  t = Date.parse(at);
  return { ...ctx, me, sam, myRepo: createRepo(ctx.db, ctx.userId), samRepo: createRepo(ctx.db, samId) };
}

describe('Home daily card', () => {
  it('shows what is left today, per day and spent today, for the current month', async () => {
    const h = await app('2026-12-22T12:00:00Z');
    h.myRepo.setBudget(cat(h.myRepo, 'Groceries'), '2026-12', 31_000);
    spend(h.myRepo, '2026-12-01', 1_000);
    spend(h.myRepo, '2026-12-22', 400);
    const html = (await h.me.get('/')).text;
    expect(html).toMatch(/<div class="day-card">\s*<strong>\$26\.00 left today<\/strong>\s*<small>\$30\.00 a day for the 10 days left · \$4\.00 spent today<\/small>/);
    expect(html).not.toContain('Set budgets to see a daily amount');
  });

  it('over for today: in the warning style', async () => {
    const h = await app('2026-12-22T12:00:00Z');
    h.myRepo.setBudget(cat(h.myRepo, 'Groceries'), '2026-12', 10_000);
    spend(h.myRepo, '2026-12-01', 9_900);
    spend(h.myRepo, '2026-12-22', 610);
    const html = (await h.me.get('/')).text;
    expect(html).toMatch(/<div class="day-card over">\s*<strong>\$6\.00 over today<\/strong>/);
    expect(html).toContain('$0.10 a day for the 10 days left');
  });

  it('nothing spent today and the last day of the month read naturally', async () => {
    const h = await app('2026-12-31T08:00:00Z');
    h.myRepo.setBudget(cat(h.myRepo, 'Groceries'), '2026-12', 5_000);
    const html = (await h.me.get('/')).text;
    expect(html).toContain('$50.00 left today');
    expect(html).toContain('$50.00 for the last day of the month · nothing spent today');
  });

  it('includes rollover from last month', async () => {
    const h = await app('2026-12-01T12:00:00Z');
    const g = cat(h.myRepo, 'Groceries');
    h.myRepo.setBudget(g, '2026-11', 15_500);
    h.myRepo.setRollover(g, '2026-11');
    spend(h.myRepo, '2026-11-10', 100); // $154 left → carried
    const html = (await h.me.get('/')).text;
    // (15,500 + 15,400) / 31 days = 996.77… → $9.96
    expect(html).toContain('$9.96 left today');
  });

  it('no budgets: a link to set them instead', async () => {
    const h = await app('2026-12-22T12:00:00Z');
    const html = (await h.me.get('/')).text;
    expect(html).toContain('<a class="text-link" href="/budgets">Set budgets to see a daily amount</a>');
    expect(html).not.toContain('class="day-card');
  });

  it('past and future months show neither the card nor the link', async () => {
    const h = await app('2026-12-22T12:00:00Z');
    h.myRepo.setBudget(cat(h.myRepo, 'Groceries'), '2026-11', 31_000);
    for (const m of ['2026-11', '2027-01']) {
      const html = (await h.me.get(`/?month=${m}`)).text;
      expect(html).not.toContain('day-card');
      expect(html).not.toContain('Set budgets to see a daily amount');
    }
    expect((await h.me.get('/?month=2026-12')).text).toContain('day-card');
  });

  it("uses the person's own time zone for today", async () => {
    const h = await app('2027-01-01T03:00:00Z'); // still Dec 31 in New York
    h.myRepo.setBudget(cat(h.myRepo, 'Groceries'), '2026-12', 31_000);
    h.db.prepare("UPDATE users SET time_zone = 'America/New_York' WHERE id = ?").run(h.userId);
    const html = (await h.me.get('/')).text;
    expect(html).toContain('December 2026');
    expect(html).toContain('for the last day of the month');
  });

  it("each person sees only their own amount", async () => {
    const h = await app('2026-12-22T12:00:00Z');
    h.samRepo.setBudget(cat(h.samRepo, 'Groceries'), '2026-12', 50_000);
    spend(h.samRepo, '2026-12-22', 1_234);
    const mine = (await h.me.get('/')).text;
    expect(mine).toContain('Set budgets to see a daily amount');
    expect(mine).not.toContain('$12.34');
    expect((await h.sam.get('/')).text).toContain('$12.34 spent today');
  });
});
