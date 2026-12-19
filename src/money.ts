export const MAX_CENTS = 10_000_000;

/** The most an account can hold or a balance can be set to: $1,000,000,000.00. */
export const MAX_BALANCE_CENTS = 100_000_000_000;

function parseCents(input: string, opts: { allowZero: boolean; max: number }): number | null {
  let s = input
    .normalize('NFKC')
    .trim()
    .replace(/^[$€]\s*/, '')
    .replace(/\s/g, '');
  if (/^[.,]\d{1,2}$/.test(s)) s = `0.${s.slice(1)}`; // ".50" typed on a phone keypad
  if (/^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(s)) s = s.replace(/,/g, '');
  else if (/^\d+,\d{1,2}$/.test(s)) s = s.replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [whole = '0', frac = ''] = s.split('.');
  const cents = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents < (opts.allowZero ? 0 : 1) || cents > opts.max) return null;
  return cents;
}

/**
 * Parse what a person types into integer cents. Accepts "12.50", "12,5", "1 234,56",
 * "1,234.56", "$12". Returns null for anything else (negative, zero, text, 3 decimals, too big).
 */
export const parseAmount = (input: string): number | null => parseCents(input, { allowZero: false, max: MAX_CENTS });

/** Like parseAmount, but for what an account holds: zero is fine, up to MAX_BALANCE_CENTS. */
export const parseBalance = (input: string): number | null =>
  parseCents(input, { allowZero: true, max: MAX_BALANCE_CENTS });

/**
 * A yearly rate typed as a percent ("4.25", "4,25", "4.25 %") → basis points (425).
 * 0 to 100 %, at most two decimals. null for anything else.
 */
export function parseRate(input: string): number | null {
  const s = input.normalize('NFKC').trim().replace(/\s*%$/, '').replace(',', '.');
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) return null;
  const [whole = '0', frac = ''] = s.split('.');
  const bp = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  return bp <= 10_000 ? bp : null;
}

/** 425 → "4.25%". */
export const formatRate = (bp: number): string => `${(bp / 100).toFixed(2)}%`;

/** 425 → "4.25", 0 → "" — for a rate field. */
export const rateToInput = (bp: number): string => (bp > 0 ? (bp / 100).toFixed(2) : '');

/** Currencies a person can pick in Settings. Changing it relabels amounts; nothing is converted. */
export const CURRENCIES = ['USD', 'CAD', 'EUR'] as const;
export type Currency = (typeof CURRENCIES)[number];
export const CURRENCY_NAMES: Record<Currency, string> = {
  USD: 'US dollar',
  CAD: 'Canadian dollar',
  EUR: 'Euro',
};

const formatters = new Map<string, Intl.NumberFormat>();
const formatter = (currency: string): Intl.NumberFormat => {
  let f = formatters.get(currency);
  if (!f) {
    // narrowSymbol: "$12.50" for CAD too, not "CA$12.50"; the person knows their own currency.
    f = new Intl.NumberFormat('en-US', { style: 'currency', currency, currencyDisplay: 'narrowSymbol' });
    formatters.set(currency, f);
  }
  return f;
};

/** "$1,234.50", "€1,234.50" — for display. */
export function formatCents(cents: number, currency = 'USD'): string {
  return formatter(currency).format(cents / 100);
}

/** "$", "€" — shown in front of amount fields. */
export const currencySymbol = (currency: string): string =>
  formatter(currency).formatToParts(0).find((p) => p.type === 'currency')?.value ?? currency;

/** "1234.50" — plain decimal for form fields and CSV. */
export function centsToInput(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}
