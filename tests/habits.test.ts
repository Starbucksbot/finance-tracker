import { describe, expect, it } from 'vitest';
import {
  FREEZES_PER_MONTH,
  badgeInfo,
  countNoSpend,
  earnedCodes,
  isMilestone,
  longestInMonth,
  monthCalendar,
  nextBadges,
  recapBannerMonth,
  recapMath,
  recapMonthOr,
  streakInfo,
  type BadgeFacts,
} from '../src/habits.js';
import { shiftDay, todayIn } from '../src/months.js';

/** `n` days in a row starting at `from`. */
const run = (from: string, n: number): string[] => Array.from({ length: n }, (_, i) => shiftDay(from, i));
/** Every day from `from` to `to` except the ones listed. */
const between = (from: string, to: string, except: string[] = []): string[] => {
  const out: string[] = [];
  for (let d = from; d <= to; d = shiftDay(d, 1)) if (!except.includes(d)) out.push(d);
  return out;
};

describe('streaks', () => {
  it('is empty with no activity', () => {
    expect(streakInfo([], '2026-12-22')).toEqual({ current: 0, longest: 0, freezesLeft: FREEZES_PER_MONTH, todayDone: false, frozen: [] });
  });

  it('counts consecutive days ending today', () => {
    const s = streakInfo(run('2026-12-18', 5), '2026-12-22');
    expect(s).toMatchObject({ current: 5, longest: 5, todayDone: true, freezesLeft: 2, frozen: [] });
  });

  it('keeps yesterday\'s streak while today has nothing yet', () => {
    const s = streakInfo(run('2026-12-17', 5), '2026-12-22'); // 17–21
    expect(s).toMatchObject({ current: 5, todayDone: false, freezesLeft: 2 });
  });

  it('bridges a missed yesterday while today is still open (uses a freeze)', () => {
    const s = streakInfo(run('2026-12-16', 5), '2026-12-22'); // 16–20, 21 missed, today open
    expect(s).toMatchObject({ current: 5, todayDone: false, freezesLeft: 1, frozen: ['2026-12-21'] });
  });

  it('two missed days in a row always break it', () => {
    expect(streakInfo(run('2026-12-15', 5), '2026-12-22').current).toBe(0); // 15–19; 20, 21 missed
    const s = streakInfo([...run('2026-12-01', 3), ...run('2026-12-06', 2)], '2026-12-07'); // 4 and 5 missed
    expect(s).toMatchObject({ current: 2, longest: 3, freezesLeft: 2 });
  });

  it('bridges a single missed day without counting it', () => {
    const s = streakInfo(between('2026-12-01', '2026-12-07', ['2026-12-04']), '2026-12-07');
    expect(s).toMatchObject({ current: 6, longest: 6, freezesLeft: 1, frozen: ['2026-12-04'] });
  });

  it('bridges at most two single missed days per calendar month', () => {
    const two = streakInfo(between('2026-12-01', '2026-12-10', ['2026-12-03', '2026-12-06']), '2026-12-10');
    expect(two).toMatchObject({ current: 8, freezesLeft: 0, frozen: ['2026-12-03', '2026-12-06'] });
    const three = streakInfo(between('2026-12-01', '2026-12-10', ['2026-12-02', '2026-12-05', '2026-12-08']), '2026-12-10');
    // 1, (2), 3, 4, (5), 6, 7 = 5 days; 8 breaks it; 9–10 start again
    expect(three).toMatchObject({ current: 2, longest: 5, freezesLeft: 0 });
  });

  it('gives fresh freezes each calendar month (by the month of the missed day)', () => {
    const days = between('2026-11-01', '2026-12-10', ['2026-11-10', '2026-11-20', '2026-11-30', '2026-12-05']);
    // Nov 10 and 20 bridged, Nov 30 is the third in November → breaks; Dec 1 starts again, Dec 5 bridged
    const s = streakInfo(days, '2026-12-10');
    expect(s.current).toBe(9); // Dec 1–4, 6–10
    expect(s.freezesLeft).toBe(1);
    expect(s.frozen).toEqual(['2026-11-10', '2026-11-20', '2026-12-05']);
    // without the third November gap, the streak runs from Nov 1
    const t = streakInfo(between('2026-11-01', '2026-12-10', ['2026-11-10', '2026-11-30']), '2026-12-10');
    expect(t.current).toBe(38); // 40 days − 2 bridged
  });

  it('a missed day before the first activity uses no freeze', () => {
    const s = streakInfo(run('2026-12-20', 3), '2026-12-22');
    expect(s).toMatchObject({ current: 3, freezesLeft: 2, frozen: [] });
  });

  it('keeps the longest streak ever', () => {
    const s = streakInfo([...run('2026-01-01', 40), ...run('2026-12-20', 3)], '2026-12-22');
    expect(s).toMatchObject({ current: 3, longest: 40 });
  });

  it('ignores dates after today and duplicates', () => {
    const s = streakInfo(['2026-12-21', '2026-12-21', '2026-12-22', '2026-12-23', '2027-01-01'], '2026-12-22');
    expect(s).toMatchObject({ current: 2, longest: 2, todayDone: true });
  });

  it('works across a year end and in any order', () => {
    const days = run('2026-12-29', 6).reverse(); // Dec 29 – Jan 3
    expect(streakInfo(days, '2027-01-03')).toMatchObject({ current: 6, todayDone: true });
  });

  it('follows the person\'s time zone for "today" (the caller passes todayIn)', () => {
    const now = new Date('2026-12-22T03:00:00Z'); // Dec 21, 22:00 in New York
    const days = run('2026-12-18', 4); // 18–21
    const ny = streakInfo(days, todayIn('America/New_York', now));
    const tokyo = streakInfo(days, todayIn('Asia/Tokyo', now)); // Dec 22 there
    expect(ny).toMatchObject({ current: 4, todayDone: true });
    expect(tokyo).toMatchObject({ current: 4, todayDone: false });
  });

  it('longest within one month uses only that month\'s days', () => {
    const days = [...run('2026-10-25', 10), ...run('2026-11-10', 3)]; // Oct 25 – Nov 3, Nov 10–12
    expect(longestInMonth(days, '2026-11', '2026-12-22')).toBe(3);
    expect(longestInMonth(days, '2026-10', '2026-12-22')).toBe(7);
    expect(longestInMonth(days, '2027-01', '2026-12-22')).toBe(0);
  });
});

describe('no-spend days and the calendar', () => {
  it('marks each day: spent, no spending (logged), nothing logged, or to come', () => {
    const cal = monthCalendar('2026-12', '2026-12-04', new Set(['2026-12-02']), new Set(['2026-12-02', '2026-12-03']));
    expect(cal.lead).toBe(2); // Dec 1 2026 is a Tuesday
    expect(cal.days).toHaveLength(31);
    // Dec 1: nothing logged (before they started), 2 spent, 3 checked in, 4 today with nothing yet
    expect(cal.days.slice(0, 5).map((d) => d.state)).toEqual(['blank', 'spent', 'nospend', 'blank', 'future']);
    expect(cal.days.slice(0, 5).map((d) => d.logged)).toEqual([false, true, true, false, false]);
    expect(cal.days[3]?.today).toBe(true);
    expect(monthCalendar('2028-02', '2028-03-01', new Set(), new Set()).days).toHaveLength(29);
  });

  it('counts only logged days without spending, up to a date', () => {
    const spent = new Set(['2026-12-02', '2026-12-05']);
    const logged = new Set(['2026-12-01', '2026-12-02', '2026-12-04', '2026-12-06', '2026-12-09']);
    expect(countNoSpend('2026-12', spent, logged, '2026-12-07')).toBe(3); // 1, 4, 6
    expect(countNoSpend('2026-12', spent, logged, '2026-12-31')).toBe(4); // + 9
    expect(countNoSpend('2026-12', spent, new Set(), '2026-12-07')).toBe(0);
    expect(countNoSpend('2026-11', spent, logged, '2026-12-07')).toBe(0); // before they started
  });

  it('agrees with the calendar for any month', () => {
    const spent = new Set(['2026-12-02']);
    const logged = new Set(['2026-12-02', '2026-12-03', '2026-12-10']);
    const cal = monthCalendar('2026-12', '2026-12-22', spent, logged);
    expect(cal.days.filter((d) => d.state === 'nospend')).toHaveLength(countNoSpend('2026-12', spent, logged, '2026-12-22'));
  });

  it('logging once and then stopping earns no no-spend badges', () => {
    const codes = earnedCodes({
      today: '2026-12-22', activity: ['2026-12-01'], hasEntry: true, spentDates: ['2026-12-01'], budgets: [], goals: [], household: [],
    });
    expect(codes.filter((c) => c.startsWith('no-spend'))).toEqual([]);
  });
});

describe('badges', () => {
  const facts = (over: Partial<BadgeFacts> = {}): BadgeFacts => ({
    today: '2026-12-22',
    activity: [],
    hasEntry: false,
    spentDates: [],
    budgets: [],
    goals: [],
    household: [],
    ...over,
  });

  it('earns nothing from nothing', () => {
    expect(earnedCodes(facts())).toEqual([]);
  });

  it('first entry', () => {
    expect(earnedCodes(facts({ hasEntry: true }))).toContain('first-entry');
  });

  it('streak badges from the longest streak (kept after it breaks)', () => {
    const codes = earnedCodes(facts({ activity: run('2026-01-01', 35) }));
    expect(codes).toEqual(expect.arrayContaining(['streak-7', 'streak-30']));
    expect(codes).not.toContain('streak-100');
    expect(earnedCodes(facts({ activity: run('2026-12-16', 6) }))).not.toContain('streak-7');
  });

  it('a whole past month logged, never the month still running', () => {
    expect(earnedCodes(facts({ activity: between('2026-11-01', '2026-11-30') }))).toContain('month-logged');
    expect(earnedCodes(facts({ activity: between('2026-11-01', '2026-11-30', ['2026-11-15']) }))).not.toContain('month-logged');
    expect(earnedCodes(facts({ activity: between('2026-12-01', '2026-12-22') }))).not.toContain('month-logged');
  });

  it('under budget: a past month where every budgeted category stayed within its limit', () => {
    const budgets = [
      { month: '2026-11', categoryId: 1, limitCents: 100, spentCents: 100 },
      { month: '2026-11', categoryId: 2, limitCents: 100, spentCents: 0 },
      { month: '2026-10', categoryId: 1, limitCents: 100, spentCents: 101 },
      { month: '2026-10', categoryId: 2, limitCents: 100, spentCents: 50 },
      { month: '2026-12', categoryId: 1, limitCents: 100, spentCents: 0 }, // this month: not yet
    ];
    const codes = earnedCodes(facts({ budgets }));
    expect(codes).toContain('under-budget-2026-11');
    expect(codes).not.toContain('under-budget-2026-10');
    expect(codes).not.toContain('under-budget-2026-12');
  });

  it('one category within its limit three months running (a badge per three)', () => {
    const ok = (month: string, cat = 7, spent = 10) => ({ month, categoryId: cat, limitCents: 100, spentCents: spent });
    const codes = earnedCodes(facts({
      budgets: [ok('2026-03'), ok('2026-04'), ok('2026-05'), ok('2026-06'), ok('2026-07'), ok('2026-08'), ok('2026-09', 7, 500), ok('2026-10'), ok('2026-11')],
    }));
    expect(codes.filter((c) => c.startsWith('under-budget-3-'))).toEqual(['under-budget-3-7-2026-05', 'under-budget-3-7-2026-08']);
    // a month without a budget breaks the run
    const gap = earnedCodes(facts({ budgets: [ok('2026-08'), ok('2026-10'), ok('2026-11')] }));
    expect(gap.some((c) => c.startsWith('under-budget-3-'))).toBe(false);
  });

  it('no-spend days: 5 and 10 in a month, counting finished days that were logged', () => {
    const activity = between('2026-12-01', '2026-12-21');
    const spentDates = between('2026-12-01', '2026-12-22', ['2026-12-03', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-22']);
    // no-spend so far: 3, 8, 9, 10, 11 (today, the 22nd, is still open)
    const codes = earnedCodes(facts({ activity, spentDates }));
    expect(codes).toContain('no-spend-5-2026-12');
    expect(codes).not.toContain('no-spend-10-2026-12');
    // days without anything logged don't count
    expect(earnedCodes(facts({ activity: ['2026-12-21'], spentDates: [] })).filter((c) => c.startsWith('no-spend'))).toEqual([]);
    expect(earnedCodes(facts({ activity: ['2026-11-01'], spentDates: [] })).filter((c) => c.startsWith('no-spend'))).toEqual([]);
    // a long quiet month with a check-in every day earns both
    const quiet = earnedCodes(facts({ activity: between('2026-11-01', '2026-12-21'), spentDates: [] }));
    expect(quiet).toEqual(expect.arrayContaining(['no-spend-5-2026-11', 'no-spend-10-2026-11', 'no-spend-10-2026-12']));
  });

  it('goal and shared-goal milestones at 25/50/75/100 %', () => {
    const codes = earnedCodes(facts({ goals: [{ id: 3, pct: 0.5 }, { id: 4, pct: 1 }], household: [{ id: 9, pct: 0.74 }] }));
    expect(codes).toEqual(['goal-3-25', 'goal-3-50', 'goal-4-25', 'goal-4-50', 'goal-4-75', 'goal-4-100', 'hh-9-25', 'hh-9-50']);
  });

  it('every code has a name and description; unknown codes have none', () => {
    const names = { goals: new Map([[3, 'Trip']]), household: new Map([[9, 'New roof']]), categories: new Map([[7, 'Groceries']]) };
    expect(badgeInfo('streak-30')?.name).toBe('30-day streak');
    expect(badgeInfo('first-entry')?.name).toBe('First entry');
    expect(badgeInfo('month-logged')?.name).toBe('Every day counts');
    expect(badgeInfo('under-budget-2026-11')?.name).toBe('Under budget · November 2026');
    expect(badgeInfo('under-budget-3-7-2026-11', names)?.name).toBe('3 months on budget · Groceries');
    expect(badgeInfo('no-spend-5-2026-12')?.name).toBe('5 no-spend days · December 2026');
    expect(badgeInfo('goal-3-50', names)).toMatchObject({ name: 'Trip · 50%', milestone: true });
    expect(badgeInfo('goal-3-100', names)?.name).toBe('Trip · reached');
    expect(badgeInfo('hh-9-75', names)).toMatchObject({ name: 'New roof · 75%', milestone: true });
    expect(badgeInfo('streak-7')?.milestone).toBe(false);
    expect(badgeInfo('nonsense')).toBeNull();
    expect(isMilestone('goal-1-25')).toBe(true);
    expect(isMilestone('hh-1-100')).toBe(true);
    expect(isMilestone('streak-7')).toBe(false);
  });

  it('lists the next badges to earn', () => {
    const streak = streakInfo(run('2026-12-20', 3), '2026-12-22');
    const next = nextBadges(
      { today: '2026-12-22', streak, noSpendThisMonth: 2, hasBudgetThisMonth: true, goals: [{ id: 3, name: 'Trip', pct: 0.3 }] },
      new Set(['first-entry', 'streak-7', 'goal-3-25']),
    );
    expect(next).toEqual([
      { name: '30-day streak', progress: '3 of 30 days' },
      { name: '5 no-spend days this month', progress: '2 of 5 days' },
      { name: 'Under budget · December 2026', progress: 'Keep every budget within its limit to the end of the month' },
      { name: 'Every day counts', progress: 'Log something every day of a month' },
      { name: 'Trip · 50%', progress: '30% saved so far' },
    ]);
  });
});

describe('monthly recap math', () => {
  it('savings rate and the month before', () => {
    expect(recapMath({ incomeCents: 400_000, spentCents: 250_000, savedCents: 60_000, prevSpentCents: 200_000 })).toEqual({
      savingsRatePct: 15,
      vsPrevCents: 50_000,
      vsPrevPct: 25,
    });
    expect(recapMath({ incomeCents: 100_000, spentCents: 150_000, savedCents: -20_000, prevSpentCents: 300_000 })).toEqual({
      savingsRatePct: -20,
      vsPrevCents: -150_000,
      vsPrevPct: -50,
    });
  });

  it('no income → no rate; nothing spent the month before → no percent', () => {
    expect(recapMath({ incomeCents: 0, spentCents: 100, savedCents: 50, prevSpentCents: 0 })).toEqual({
      savingsRatePct: null,
      vsPrevCents: 100,
      vsPrevPct: null,
    });
  });

  it('only past months; the default is last month', () => {
    expect(recapMonthOr(undefined, '2026-12-22')).toBe('2026-11');
    expect(recapMonthOr('2026-09', '2026-12-22')).toBe('2026-09');
    expect(recapMonthOr('2026-12', '2026-12-22')).toBe('2026-11'); // this month isn't over
    expect(recapMonthOr('2027-03', '2026-12-22')).toBe('2026-11');
    expect(recapMonthOr('2026-13', '2026-12-22')).toBe('2026-11');
    expect(recapMonthOr(['2026-09'], '2026-12-22')).toBe('2026-11');
    expect(recapMonthOr('2026-12', '2027-01-01')).toBe('2026-12'); // year end
  });

  it('Home offers the recap on days 1–7 only', () => {
    expect(recapBannerMonth('2027-01-01')).toBe('2026-12');
    expect(recapBannerMonth('2026-12-07')).toBe('2026-11');
    expect(recapBannerMonth('2026-12-08')).toBeNull();
  });
});
