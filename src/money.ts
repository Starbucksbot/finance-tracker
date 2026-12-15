export const MAX_CENTS = 10_000_000;

/**
 * Parse what a person types into integer cents. Accepts "12.50", "12,5", "1 234,56",
 * "1,234.56", "$12". Returns null for anything else (negative, zero, text, 3 decimals, too big).
 */
export function parseAmount(input: string): number | null {
  let s = input
    .normalize('NFKC')
    .trim()
    .replace(/^\$\s*/, '')
    .replace(/\s/g, '');
  if (/^[.,]\d{1,2}$/.test(s)) s = `0.${s.slice(1)}`; // ".50" typed on a phone keypad
  if (/^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(s)) s = s.replace(/,/g, '');
  else if (/^\d+,\d{1,2}$/.test(s)) s = s.replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [whole = '0', frac = ''] = s.split('.');
  const cents = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents <= 0 || cents > MAX_CENTS) return null;
  return cents;
}

/** "$1,234.50" — for display. */
export function formatCents(cents: number, currency = 'USD'): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(cents / 100);
}

/** "1234.50" — plain decimal for form fields and CSV. */
export function centsToInput(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}
