import type { ExportRow } from './db/repo.js';
import { centsToInput } from './money.js';

/** The first five columns are the original export's; `account` was added for savings and moves. */
const CSV_HEADER = ['date', 'type', 'category', 'amount', 'note', 'account'] as const;

/** One CSV line before quoting. `amountCents` is signed only for a balance adjustment. */
export interface CsvRow {
  date: string;
  type: string;
  category: string;
  amountCents: number;
  note: string;
  account: string;
}

/** The `type` column: what the entry was, in plain words a spreadsheet can filter on. */
const TYPE_OF: Record<ExportRow['kind'], string> = {
  expense: 'expense',
  income: 'income',
  refund: 'refund',
  deposit: 'deposit',
  withdrawal: 'withdrawal',
  interest: 'interest',
  adjust: 'adjustment',
  payment: 'payment',
  transfer: 'transfer',
};

/** A repo export row → a CSV line (an investment's adjustment is its value update). */
export function csvRowOf(r: ExportRow): CsvRow {
  return {
    date: r.date,
    type: r.kind === 'adjust' && r.accountKind === 'investment' ? 'value update' : TYPE_OF[r.kind],
    category: r.categoryName,
    amountCents: r.amountCents,
    note: r.note,
    // a payment made from outside the app's accounts has no source: just the card or loan
    account: r.toAccountName ? (r.accountName ? `${r.accountName} to ${r.toAccountName}` : r.toAccountName) : r.accountName,
  };
}

/** A decimal with '.', signed when below zero (only adjustments are). */
const amountCell = (cents: number): string => (cents < 0 ? `-${centsToInput(-cents)}` : centsToInput(cents));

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

export function buildCsv(rows: CsvRow[]): string {
  const lines: string[] = [CSV_HEADER.join(',')];
  for (const r of rows) {
    lines.push(
      [
        textCell(r.date),
        textCell(r.type),
        textCell(r.category),
        amountCell(r.amountCents),
        textCell(r.note),
        textCell(r.account),
      ].join(','),
    );
  }
  return lines.join('\r\n') + '\r\n';
}

export const csvFilename = (from: string, to: string): string => `finance-${from}_${to}.csv`;
