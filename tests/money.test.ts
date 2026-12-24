import { describe, expect, it } from 'vitest';
import { centsToInput, formatCents, MAX_CENTS, parseAmount } from '../src/money.js';

describe('parseAmount', () => {
  it.each([
    ['12.50', 1250],
    ['12,5', 1250],
    ['0.01', 1],
    ['1 234,56', 123456],
    ['1,234.56', 123456],
    ['1.234,56', 123456], // euro style (2026-12-23)
    ['12,50 €', 1250],
    ['$12', 1200],
    ['  7 ', 700],
    ['100000.00', MAX_CENTS],
  ])('parses %s', (input, cents) => expect(parseAmount(input)).toBe(cents));

  // "1.234" stays refused: a thousand in euros, three decimals in dollars (see phone.test.ts).
  it.each(['-1', '0', '0.00', 'abc', '', '1.234', '1,2345', '100000.01', '1e3', '12.5.0', '99999999999999999999', '1.234.56', '12 50'])(
    'rejects %j',
    (input) => expect(parseAmount(input)).toBeNull(),
  );
});

describe('formatting', () => {
  it('formats USD', () => {
    expect(formatCents(123456)).toBe('$1,234.56');
    expect(formatCents(5)).toBe('$0.05');
    expect(formatCents(-500)).toBe('-$5.00');
  });
  it('round-trips through parseAmount', () => {
    for (const c of [1, 99, 100, 1250, 123456, MAX_CENTS]) {
      expect(parseAmount(centsToInput(c))).toBe(c);
      expect(parseAmount(formatCents(c))).toBe(c);
    }
  });
});
