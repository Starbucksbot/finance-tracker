import { describe, expect, it } from 'vitest';
import { dayLabel, monthLabel, shortDate } from '../src/months.js';

describe('labels', () => {
  it('month label', () => expect(monthLabel('2026-03')).toBe('March 2026'));
  it('day labels', () => {
    expect(dayLabel('2026-03-14', '2026-03-14')).toBe('Today');
    expect(dayLabel('2026-03-13', '2026-03-14')).toBe('Yesterday');
    expect(dayLabel('2026-02-28', '2026-03-01')).toBe('Yesterday');
    expect(dayLabel('2026-03-06', '2026-03-14')).toBe('Fri, Mar 6');
  });
  it('short date', () => expect(shortDate('2026-03-14')).toBe('Mar 14'));
});
