import { describe, expect, it } from 'vitest';
import {
  dailyAllowance,
  debtPlan,
  monthlyInterest,
  monthsInclusive,
  monthsToPayoff,
  paymentFor,
  payoffProgress,
  rolloverMonths,
  saveProgress,
} from '../src/plan.js';

describe('debt payoff math', () => {
  it('monthly interest is balance × APR / 12, rounded to the cent', () => {
    expect(monthlyInterest(124055, 2499)).toBe(2583); // $1,240.55 at 24.99 % → $25.83
    expect(monthlyInterest(100000, 0)).toBe(0);
    expect(monthlyInterest(0, 2499)).toBe(0);
    expect(monthlyInterest(-500, 2499)).toBe(0);
  });

  it('months to payoff (the three debts from the design)', () => {
    expect(monthsToPayoff(124055, 2499, 30000)).toBe(5);
    expect(monthsToPayoff(981240, 640, 34500)).toBe(31);
    expect(monthsToPayoff(1842000, 499, 21000)).toBe(109);
  });

  it('nothing owed → 0 months; a payment that never covers the interest → null', () => {
    expect(monthsToPayoff(0, 2499, 1000)).toBe(0);
    expect(monthsToPayoff(1_000_000, 2400, 2000)).toBeNull(); // interest $200 > $20 payment
    expect(monthsToPayoff(1_000_000, 2400, 19000)).toBeNull(); // after paying, interest ($196.20) ≥ payment: never shrinks
    expect(monthsToPayoff(1_000_000, 2400, 20000)).toBe(199); // just enough to shrink, slowly
    expect(monthsToPayoff(1_000_000, 0, 0)).toBeNull();
    expect(monthsToPayoff(100_000_000, 100, 10_000)).toBeNull(); // over 50 years
  });

  it('no interest: plain division, rounded up', () => {
    expect(monthsToPayoff(100000, 0, 30000)).toBe(4);
    expect(paymentFor(100000, 0, 4)).toBe(25000);
    expect(paymentFor(100001, 0, 4)).toBe(25001);
  });

  it('paymentFor is the smallest payment that makes the date', () => {
    for (const [owed, apr, months] of [[124055, 2499, 5], [981240, 640, 24], [1842000, 499, 60], [5000, 2999, 1]] as const) {
      const p = paymentFor(owed, apr, months);
      expect(monthsToPayoff(owed, apr, p)).toBeLessThanOrEqual(months);
      expect(monthsToPayoff(owed, apr, p - 1) ?? Infinity).toBeGreaterThan(months);
    }
    expect(paymentFor(0, 2499, 5)).toBe(0);
  });

  it('works for long horizons (over 50 years) and huge balances, quickly', () => {
    expect(paymentFor(1_000_000, 0, 800)).toBe(1250);
    expect(payoffProgress(1_000_000, 1_000_000, 0, 1429, '2100-12', '2026-12').status).toBe('on_track');
    const t = performance.now();
    const p = paymentFor(100_000_000_000, 2499, 889);
    expect(performance.now() - t).toBeLessThan(500);
    expect(monthsToPayoff(100_000_000_000, 2499, p, 889)).not.toBeNull();
    expect(monthsToPayoff(100_000_000_000, 2499, p - 1, 889)).toBeNull();
  });

  it('agrees with a brute-force search on many inputs', () => {
    for (let i = 0; i < 300; i++) {
      const owed = 1 + ((i * 7919) % 500_000);
      const apr = (i * 131) % 3600;
      const n = 1 + ((i * 37) % 60);
      const p = paymentFor(owed, apr, n);
      expect(monthsToPayoff(owed, apr, p, n), `${owed} ${apr} ${n}`).not.toBeNull();
      if (p > 1) expect(monthsToPayoff(owed, apr, p - 1, n), `${owed} ${apr} ${n}`).toBeNull();
    }
  });

  it('debtPlan: uses the planned payment, else the minimum', () => {
    expect(debtPlan(124055, 2499, 30000, 3500, '2026-12')).toEqual({
      paymentCents: 30000, months: 5, doneBy: '2027-04', interestCents: 2583,
    });
    expect(debtPlan(124055, 2499, null, 3500, '2026-12').paymentCents).toBe(3500);
    expect(debtPlan(124055, 2499, null, null, '2026-12')).toMatchObject({ paymentCents: null, months: null, doneBy: null });
    expect(debtPlan(0, 2499, 30000, null, '2026-12')).toMatchObject({ months: 0, doneBy: '2026-12' });
  });

  it('monthsInclusive counts both ends', () => {
    expect(monthsInclusive('2026-12', '2027-05')).toBe(6);
    expect(monthsInclusive('2026-12', '2026-12')).toBe(1);
    expect(monthsInclusive('2026-12', '2026-01')).toBe(1);
  });
});

describe('goal progress', () => {
  it('payoff: on track when the plan clears it by the date', () => {
    const g = payoffProgress(310000, 124055, 2499, 30000, '2027-05', '2026-12');
    expect(g.status).toBe('on_track');
    expect(g.pct).toBeCloseTo((310000 - 124055) / 310000);
    expect(g.neededCents).toBe(paymentFor(124055, 2499, 6));
  });

  it('payoff: behind, with the payment that would make it', () => {
    const g = payoffProgress(1850000, 981240, 640, 34500, '2028-12', '2026-12');
    expect(g.status).toBe('behind');
    expect(g.neededCents).toBe(paymentFor(981240, 640, 25));
    expect(g.neededCents!).toBeGreaterThan(34500);
  });

  it('payoff: done at zero, no date, past date', () => {
    expect(payoffProgress(1000, 0, 2499, 100, '2027-01', '2026-12')).toEqual({ pct: 1, status: 'done', neededCents: null });
    expect(payoffProgress(1000, 500, 0, 100, null, '2026-12')).toEqual({ pct: 0.5, status: 'no_date', neededCents: null });
    expect(payoffProgress(1000, 500, 0, 100, '2026-06', '2026-12')).toEqual({ pct: 0.5, status: 'behind', neededCents: 500 });
    // paid more than it started at (spent on the card since): never below 0 %
    expect(payoffProgress(1000, 1500, 0, 100, null, '2026-12').pct).toBe(0);
  });

  it('save: percent, monthly amount needed, even-pace on-track check', () => {
    const g = saveProgress(1000000, 845000, '2027-06', '2026-06', '2026-12');
    expect(g.pct).toBeCloseTo(0.845);
    expect(g.neededCents).toBe(Math.ceil(155000 / 7));
    expect(g.status).toBe('on_track'); // 84.5 % saved, 6 of 13 months gone
    expect(saveProgress(1000000, 100000, '2027-06', '2026-06', '2026-12').status).toBe('behind');
    expect(saveProgress(1000000, 1000000, '2027-06', '2026-06', '2026-12')).toEqual({ pct: 1, status: 'done', neededCents: null });
    expect(saveProgress(1000000, 500000, null, '2026-06', '2026-12').status).toBe('no_date');
    expect(saveProgress(1000000, -5000, '2026-12', '2026-12', '2026-12')).toMatchObject({ pct: 0, neededCents: 1000000 });
  });
});

describe('daily allowance', () => {
  it('(budget left at the start of today ÷ days left including today) − spent today', () => {
    // $2,800 budget, $1,413.22 spent before Dec 17, 15 days left (17th..31st), $67.43 spent today
    const a = dailyAllowance(280000, 141322, 6743, '2026-12-17');
    expect(a.daysLeft).toBe(15);
    expect(a.dailyCents).toBe(Math.floor((280000 - 141322) / 15)); // $92.45
    expect(a.leftTodayCents).toBe(a.dailyCents! - 6743);
  });

  it('no budget → no allowance; over budget → 0 a day; overspent today → negative', () => {
    expect(dailyAllowance(0, 5000, 0, '2026-12-17')).toEqual({ monthBudgetCents: 0, dailyCents: null, leftTodayCents: null, daysLeft: 15 });
    expect(dailyAllowance(10000, 20000, 500, '2026-12-17')).toMatchObject({ dailyCents: 0, leftTodayCents: -500 });
    expect(dailyAllowance(31000, 0, 2000, '2026-12-01')).toMatchObject({ daysLeft: 31, dailyCents: 1000, leftTodayCents: -1000 });
  });

  it('knows month lengths, leap years included', () => {
    expect(dailyAllowance(100, 0, 0, '2028-02-29').daysLeft).toBe(1);
    expect(dailyAllowance(100, 0, 0, '2027-02-01').daysLeft).toBe(28);
    expect(dailyAllowance(100, 0, 0, '2026-12-31').daysLeft).toBe(1);
  });
});

describe('rolloverMonths', () => {
  const m = (month: string, limitCents: number | null, spentCents: number) => ({ month, limitCents, spentCents });
  const carry = (list: ReturnType<typeof rolloverMonths>) => list.map((x) => [x.carryCents, x.availableCents]);

  it('off: available is the limit, nothing carries', () => {
    const out = rolloverMonths([m('2026-01', 10000, 0), m('2026-02', 10000, 0)], null);
    expect(carry(out)).toEqual([[0, 10000], [0, 10000]]);
    expect(out[1]).toMatchObject({ month: '2026-02', limitCents: 10000, spentCents: 0 });
  });

  it('carries only unspent money, starting after the rollover month', () => {
    const out = rolloverMonths([
      m('2025-11', 10000, 0),     // before rollover: nothing carried out of it
      m('2025-12', 10000, 4000),  // rollover starts: carry 0, 6000 left
      m('2026-01', 10000, 20000), // 16000 available, over by 4000 (across the year end)
      m('2026-02', 10000, 2500),  // overspending never reduces: carry 0
      m('2026-03', 12000, 0),     // 7500 carried
    ], '2025-12');
    expect(carry(out)).toEqual([[0, 10000], [0, 10000], [6000, 16000], [0, 10000], [7500, 19500]]);
  });

  it('a month without a limit resets the chain', () => {
    const out = rolloverMonths([m('2026-01', 10000, 0), m('2026-02', null, 0), m('2026-03', 10000, 0), m('2026-04', 10000, 1000)], '2026-01');
    expect(carry(out)).toEqual([[0, 10000], [0, null], [0, 10000], [10000, 20000]]);
  });

  it('a gap in the months is a reset; empty list is fine', () => {
    expect(carry(rolloverMonths([m('2026-01', 10000, 0), m('2026-03', 10000, 0)], '2026-01'))).toEqual([[0, 10000], [0, 10000]]);
    expect(rolloverMonths([], '2026-01')).toEqual([]);
  });

  it('carry compounds while nothing is spent', () => {
    const months = ['2026-01', '2026-02', '2026-03', '2026-04'].map((x) => m(x, 5000, 0));
    expect(rolloverMonths(months, '2026-01').map((x) => x.availableCents)).toEqual([5000, 10000, 15000, 20000]);
  });
});
