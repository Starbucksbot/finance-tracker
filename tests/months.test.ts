import { describe, expect, it } from 'vitest';
import {
  currentMonth, isDate, isMonth, lastMonths, monthEnd, monthRange, nextMonth, prevMonth, todayIn,
} from '../src/months.js';

describe('months', () => {
  it('prev/next across year ends', () => {
    expect(prevMonth('2026-01')).toBe('2025-12');
    expect(nextMonth('2025-12')).toBe('2026-01');
    expect(nextMonth('2026-05')).toBe('2026-06');
  });
  it('12-month range ending at a month', () => {
    const r = lastMonths('2026-03');
    expect(r).toHaveLength(12);
    expect(r[0]).toBe('2025-04');
    expect(r[11]).toBe('2026-03');
  });
  it('monthRange is inclusive and empty when reversed', () => {
    expect(monthRange('2025-11', '2026-02')).toEqual(['2025-11', '2025-12', '2026-01', '2026-02']);
    expect(monthRange('2026-02', '2025-11')).toEqual([]);
  });
  it('validates formats', () => {
    expect(isMonth('2026-12')).toBe(true);
    expect(isMonth('2026-13')).toBe(false);
    expect(isDate('2024-02-29')).toBe(true);
    expect(isDate('2025-02-29')).toBe(false);
    expect(isDate('2025-04-31')).toBe(false);
    expect(monthEnd('2025-12')).toBe('2026-01-01');
  });
  it("uses today's date in the given zone", () => {
    const now = new Date('2026-03-01T02:30:00Z'); // still Feb 28 evening in New York
    expect(todayIn('America/New_York', now)).toBe('2026-02-28');
    expect(todayIn('UTC', now)).toBe('2026-03-01');
    expect(currentMonth('America/New_York', now)).toBe('2026-02');
  });
});
