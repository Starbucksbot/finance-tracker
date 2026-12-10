import type { Entry } from './db/repo.js';
import { centsToInput } from './money.js';

export const CSV_HEADER = ['date', 'type', 'category', 'amount', 'note'] as const;

/**
 * Spreadsheets run text that starts with = + - @ tab or CR as a formula. Prefix those cells
 * with an apostrophe so they stay text. (Not used on the numeric amount column.)
 */
export function guardFormula(text: string): string {
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
}

/** RFC 4180: quote when the cell holds a comma, quote, CR or LF; double inner quotes. */
export function quote(text: string): string {
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const textCell = (text: string): string => quote(guardFormula(text));

export function buildCsv(entries: Entry[]): string {
  const lines: string[] = [CSV_HEADER.join(',')];
  for (const e of entries) {
    lines.push(
      [
        textCell(e.date),
        textCell(e.categoryKind),
        textCell(e.categoryName),
        centsToInput(e.amountCents),
        textCell(e.note),
      ].join(','),
    );
  }
  return lines.join('\r\n') + '\r\n';
}

export const csvFilename = (from: string, to: string): string => `finance-${from}_${to}.csv`;
