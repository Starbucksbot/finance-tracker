import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/index.js';
import { createAuthRepo, createRepo, type Repo } from '../src/db/repo.js';
import { niceStep, paceChart, type PaceInput } from '../src/pace.js';
import { addUser, makeApp, signInAs } from './helpers.js';

const zeros = (n: number): number[] => Array.from({ length: n }, () => 0);
const input = (over: Partial<PaceInput> & { n: number }): PaceInput => ({
  today: null,
  known: over.n,
  inDays: zeros(over.n),
  outDays: zeros(over.n),
  billOutDays: zeros(over.n),
  plan: null,
  futureIn: zeros(over.n),
  futureOut: zeros(over.n),
  ...over,
});
const put = (arr: number[], day: number, cents: number): number[] => { arr[day - 1] = cents; return arr; };

describe('paceChart (pure)', () => {
  it('a past month: running totals day by day, no today, no faint line', () => {
    const c = paceChart(input({ n: 30, inDays: put(zeros(30), 15, 200_000), outDays: put(put(zeros(30), 1, 120_000), 20, 5_000) }));
    expect(c.days.map((d) => d.inCents).slice(13, 16)).toEqual([0, 200_000, 200_000]);
    expect(c.days[0]!.outCents).toBe(120_000);
    expect(c.days[29]!.outCents).toBe(125_000);
    expect(c.days.some((d) => d.future)).toBe(false);
    expect(c.todayX).toBeNull();
    expect(c.projOut).toBeNull();
    expect(c.planLine).toBeNull();
    expect(c.days.every((d) => d.planCents === null)).toBe(true);
  });

  it('this month: the rest is drawn at today’s everyday pace plus the bills still to come', () => {
    const outDays = zeros(31);
    for (let d = 1; d <= 10; d++) outDays[d - 1] = 1_000;
    outDays[0] = 151_000; // rent on the 1st, a repeating bill
    const c = paceChart(input({
      n: 31, today: 10, known: 10, outDays,
      billOutDays: put(zeros(31), 1, 150_000),
      futureOut: put(zeros(31), 20, 5_000),
      futureIn: put(zeros(31), 15, 300_000),
    }));
    expect(c.days[9]!.outCents).toBe(160_000);
    expect(c.days[9]!.future).toBe(false);
    expect(c.days[10]!.future).toBe(true);
    // everyday pace: (160,000 − 150,000) / 10 days = 1,000 a day; rent isn't repeated
    expect(c.days[18]!.outCents).toBe(169_000);
    expect(c.days[19]!.outCents).toBe(175_000); // + the bill on the 20th
    expect(c.days[30]!.outCents).toBe(186_000);
    expect(c.days[13]!.inCents).toBe(0);
    expect(c.days[14]!.inCents).toBe(300_000); // repeating pay still to come
    expect(c.projOut).toMatch(/^M/);
    expect(c.projEnd).not.toBeNull();
    expect(c.todayX).toBeCloseTo(c.days[9]!.x);
  });

  it('the budget line: bills on their dates, everyday money spread evenly', () => {
    const c = paceChart(input({ n: 31, plan: { everydayCents: 31_000, billsByDay: put(zeros(31), 28, 150_000) } }));
    expect(c.days[0]!.planCents).toBe(1_000);
    expect(c.days[26]!.planCents).toBe(27_000);
    expect(c.days[27]!.planCents).toBe(178_000);
    expect(c.days[30]!.planCents).toBe(181_000);
    expect(c.planLine).toMatch(/^M/);
  });

  it('a refund bigger than the spending so far never draws below zero', () => {
    const c = paceChart(input({ n: 30, outDays: put(put(zeros(30), 2, -5_000), 5, 2_000) }));
    expect(c.days[1]!.outCents).toBe(0);
    expect(c.days[4]!.outCents).toBe(0);
    expect(c.days.every((d) => d.yOut <= c.base)).toBe(true);
  });

  it('a month still to come: nothing known, nothing drawn past the start', () => {
    const c = paceChart(input({ n: 31, known: 0 }));
    expect(c.end).toBeNull();
    expect(c.inArea).toBe('');
    expect(c.days.every((d) => d.inCents === 0 && d.outCents === 0)).toBe(true);
  });

  it('scale: a round step, at most four lines, everything inside the box', () => {
    expect(niceStep(1)).toBe(1_000);
    expect(niceStep(4_000)).toBe(1_000);
    expect(niceStep(4_001)).toBe(2_000);
    expect(niceStep(450_000)).toBe(200_000);
    const c = paceChart(input({ n: 31, inDays: put(zeros(31), 1, 523_400), outDays: put(zeros(31), 3, 401_000) }));
    expect(c.grid.length).toBeGreaterThan(0);
    expect(c.grid.length).toBeLessThanOrEqual(4);
    expect(c.ymax).toBeGreaterThanOrEqual(523_400);
    for (const d of c.days) {
      expect(d.yIn).toBeGreaterThanOrEqual(0);
      expect(d.yOut).toBeLessThanOrEqual(c.base);
    }
  });
});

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
const add = (r: Repo, date: string, cents: number, name = 'Groceries', kind?: 'refund'): number =>
  r.createEntry({ date, amountCents: cents, categoryId: cat(r, name), note: '', ...(kind ? { kind } : {}) });

describe('dailyTotals and monthPlan (repo)', () => {
  it('per day: income, spending less refunds, and the repeating bills in it; own entries only', () => {
    const { me, sam } = repos();
    add(me, '2026-12-03', 4_000);
    add(me, '2026-12-03', 1_500, 'Groceries', 'refund');
    add(me, '2026-12-15', 250_000, 'Salary');
    add(sam, '2026-12-03', 99_999);
    const rule = me.createRecurring({ kind: 'expense', amountCents: 140_000, categoryId: cat(me, 'Rent'), note: '', cadence: 'monthly', day: 1, nextDate: '2026-12-01' });
    if (!rule.ok) throw new Error('rule');
    me.postRecurring('2026-12-01');
    expect(me.dailyTotals('2026-12')).toEqual([
      { date: '2026-12-01', inCents: 0, outCents: 140_000, billCents: 140_000 },
      { date: '2026-12-03', inCents: 0, outCents: 2_500, billCents: 0 },
      { date: '2026-12-15', inCents: 250_000, outCents: 0, billCents: 0 },
    ]);
    expect(sam.dailyTotals('2026-12')).toEqual([{ date: '2026-12-03', inCents: 0, outCents: 99_999, billCents: 0 }]);
    expect(me.dailyTotals('2026-11')).toEqual([]);
  });

  it('the budget line splits the month the way the daily amount does: bills on their dates, up to each limit', () => {
    const { me } = repos();
    expect(me.monthPlan('2026-12')).toBeNull();
    me.setBudget(cat(me, 'Rent'), '2026-12', 100_000); // less than the rent: only the limit is set aside
    me.setBudget(cat(me, 'Groceries'), '2026-12', 60_000);
    const rule = me.createRecurring({ kind: 'expense', amountCents: 150_000, categoryId: cat(me, 'Rent'), note: '', cadence: 'monthly', day: 28, nextDate: '2026-12-28' });
    if (!rule.ok) throw new Error('rule');
    const plan = me.monthPlan('2026-12');
    expect(plan).toEqual({ everydayCents: 60_000, bills: [{ date: '2026-12-28', cents: 100_000 }] });
    const a = me.dailyAmount('2026-12-05');
    expect(a.monthBudgetCents).toBe(plan!.everydayCents);
    expect(a.billsCents).toBe(100_000);
    // a month before the limits started has no budget line
    expect(me.monthPlan('2026-11')).toBeNull();
  });
});

/** An app at a fixed moment (UTC), two people signed in. */
async function app(at: string) {
  let t = Date.now();
  const ctx = makeApp({ TZ: 'UTC' }, undefined, () => t);
  addUser(ctx.db, 'sam', 'sam-password-1', 'Sam');
  const me = await signInAs(ctx, 'me', 'correct horse battery');
  const sam = await signInAs(ctx, 'sam', 'sam-password-1');
  const samId = (ctx.db.prepare("SELECT id FROM users WHERE username = 'sam'").get() as { id: number }).id;
  t = Date.parse(at);
  return { ...ctx, me, sam, myRepo: createRepo(ctx.db, ctx.userId), samRepo: createRepo(ctx.db, samId) };
}

const unescape = (s: string): string =>
  s.replace(/&#34;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
interface DayJson { t: string; i: string; o: string; s: string; bl: string; bs: string; bc: string; bt: string; f: boolean; x: number; yp: number | null }
function chartDays(html: string, key: string): DayJson[] {
  const m = html.match(new RegExp(`data-pace="${key}" data-days="([^"]*)"`));
  if (!m) throw new Error(`no ${key} chart`);
  return JSON.parse(unescape(m[1]!)) as DayJson[];
}

describe('Home chart (page)', () => {
  it('this month and last, day by day: today, the budget, and the rest at this pace', async () => {
    const h = await app('2026-12-22T12:00:00Z');
    h.myRepo.setBudget(cat(h.myRepo, 'Groceries'), '2026-12', 31_000);
    add(h.myRepo, '2026-12-01', 1_000);
    add(h.myRepo, '2026-12-22', 400);
    add(h.myRepo, '2026-12-15', 250_000, 'Salary');
    add(h.myRepo, '2026-11-10', 7_777);
    const html = (await h.me.get('/')).text;
    const days = chartDays(html, 'this');
    expect(days).toHaveLength(31);
    expect(days[21]).toMatchObject({ t: 'Today, Dec 22', i: '$2,500.00', o: '$14.00', s: 'so far', f: false, bl: 'Under budget', bs: '$206.00', bc: 't-ok' });
    expect(days[0]!.t).toBe('Tue, Dec 1');
    expect(days[22]).toMatchObject({ t: 'Dec 23, at this pace', s: 'by then', f: true });
    expect(days[30]!.o).toBe('$19.73'); // $14.00 + 14/22 a day × 9 days
    expect(html).toContain('<span class="pace-badge t-ok">$206.00 under budget this month</span>');
    expect(html).toMatch(/<li data-legend="plan">/);
    expect(html).toMatch(/<li data-legend="pace">/);
    expect(html).toContain('class="pace-proj-out');
    expect(html).toContain('class="pace-plan');
    expect(html).toContain('>Today</text>');
    const last = chartDays(html, 'last');
    expect(last).toHaveLength(30);
    expect(last[29]).toMatchObject({ t: 'Mon, Nov 30', o: '$77.77', f: false, bl: '' });
    expect(html).toMatch(/data-pace="last"[^>]* hidden>/);
    expect(html).toContain('data-pace-show="this" aria-pressed="true">This month</button>');
    expect(html).toContain('data-pace-show="last" aria-pressed="false">Last month</button>');
    expect(html).toContain('<p class="pace-ro-t" data-ro="t">Today, Dec 22</p>');
  });

  it('no budgets: no budget line, its legend and readout hidden; nothing inline (strict CSP)', async () => {
    const h = await app('2026-12-22T12:00:00Z');
    add(h.myRepo, '2026-12-05', 2_000);
    const html = (await h.me.get('/')).text;
    expect(html).not.toContain('class="pace-plan');
    expect(html).toMatch(/<li data-legend="plan" hidden>/);
    expect(html).toContain('data-ro-budget hidden');
    expect(html).toContain('data-has-plan="0"');
    expect(html).not.toMatch(/\sstyle=/);
    expect(html).not.toMatch(/\son[a-z]+=/);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
  });

  it('a past month: what was left over, the whole month, no today and no faint line; month names on the switch', async () => {
    const h = await app('2026-12-22T12:00:00Z');
    add(h.myRepo, '2026-11-10', 5_000);
    add(h.myRepo, '2026-11-15', 20_000, 'Salary');
    const html = (await h.me.get('/?month=2026-11')).text;
    expect(html).toContain('<div class="month-card">');
    expect(html).toContain('<h2 id="h-left" class="pace-lab">Left over in November</h2>');
    expect(html).toContain('<strong class="pace-big">+$150.00</strong>');
    expect(html).not.toContain('class="pace-proj-out');
    expect(html).not.toContain('>Today</text>');
    expect(chartDays(html, 'this').every((d) => !d.f && !d.t.startsWith('Today'))).toBe(true);
    expect(html).toContain('>November</button>');
    expect(html).toContain('>October</button>');
    expect(html).toContain('<h2 id="h-nums" class="home-h">November</h2>');
    expect(html).not.toContain('class="heads"'); // heads up, cards and savings are about today
  });

  it("only the person's own numbers, on the chart too", async () => {
    const h = await app('2026-12-22T12:00:00Z');
    add(h.samRepo, '2026-12-10', 123_456);
    const html = (await h.me.get('/')).text;
    expect(html).not.toContain('1,234.56');
    expect(chartDays(html, 'this')[21]!.o).toBe('$0.00');
    expect(chartDays((await h.sam.get('/')).text, 'this')[21]!.o).toBe('$1,234.56');
  });
});

describe('Home heads up, cards & loans, savings', () => {
  it('one strip: streak, challenge, "Nothing spent today"', async () => {
    const h = await app('2026-12-23T15:00:00Z');
    const html = (await h.me.get('/')).text;
    expect(html).toContain('<section class="heads" aria-label="Heads up">');
    expect(html).toContain('aria-label="Start a streak"');
    expect(html).toContain('aria-label="Nothing spent today"');
    expect(html).toContain('action="/checkin"');
  });

  it('cards and loans with what is owed, and savings with the goal, this month only; own only', async () => {
    const h = await app('2026-12-22T12:00:00Z');
    const visa = h.myRepo.createAccount({ name: 'Visa', kind: 'card', openingCents: 120_000, minCents: 3_500, dueDay: 20 }, '2026-12-22');
    const car = h.myRepo.createAccount({ name: 'Car loan', kind: 'loan', openingCents: 900_000, aprBp: 499, planCents: 30_000, dueDay: 5 }, '2026-12-22');
    const save = h.myRepo.createAccount({ name: 'Rainy day', kind: 'savings', openingCents: 50_000 }, '2026-12-22');
    if (!visa.ok || !car.ok || !save.ok) throw new Error('account');
    h.myRepo.createGoal({ kind: 'save', accountId: save.id, name: 'Emergency fund', targetCents: 200_000 }, '2026-12-22');
    h.samRepo.createAccount({ name: 'Sam card', kind: 'card', openingCents: 77_700 }, '2026-12-22');
    const html = (await h.me.get('/')).text;
    expect(html).toContain('<h2 id="h-debts" class="home-h">Cards &amp; loans</h2>');
    expect(html).toContain('$10,200.00 owed');
    expect(html).toMatch(/Visa<\/span><b>\$1,200\.00<\/b>/);
    expect(html).toContain('<span class="t-warn">Due date passed</span>'); // the 20th, nothing paid this month
    expect(html).toMatch(/Car loan<\/span><b>\$9,000\.00<\/b>/);
    expect(html).not.toContain('Sam card');
    expect(html).toContain('<h2 id="h-save" class="home-h">Savings</h2>');
    expect(html).toContain('Emergency fund');
    expect(html).toContain('$500.00 of $2,000.00');
    expect(html).toContain('<progress class="prog" max="100" value="25"');
    const past = (await h.me.get('/?month=2026-11')).text;
    expect(past).not.toContain('id="h-debts"');
    expect(past).not.toContain('id="h-save"');
    expect((await h.sam.get('/')).text).toMatch(/Sam card<\/span><b>\$777\.00<\/b>/);
  });
});
