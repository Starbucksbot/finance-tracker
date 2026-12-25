/**
 * Bank CSV import: the pure part. Reads the text of a bank's CSV export and turns it into rows the
 * import preview can show — no database, no Express, no outside service.
 *
 * What it handles:
 * - BOM; delimiter `,` `;` or tab (detected); RFC 4180 quotes incl. doubled quotes and line breaks
 *   inside quotes; CRLF, LF and CR line ends.
 * - Preamble lines before the header (BofA summary block, German account details); files without a
 *   header row (Wells Fargo).
 * - Columns: date, description (+ an optional second description column), one signed amount column
 *   OR debit + credit columns, optional type column (DR/CR, Debit/Credit).
 * - Amounts: "1,234.56", "$1,234.56", "-12.00", "(12.00)", "12.00 CR", "12.00 DR", "1.234,56",
 *   "1 234,56" (NBSP or thin spaces too), "12,34 €", "EUR 12.34", "12.34-".
 * - Dates: YYYY-MM-DD, YYYYMMDD, MM/DD/YYYY, DD/MM/YYYY, M/D/YY, DD.MM.YYYY, "Dec 22, 2026",
 *   "22 Dec 2026", "22-Dec-26" (English, German and French month names). Two-digit years are 20xx.
 *   Every date must be a real calendar date (months.ts `isDate`).
 *
 * The route stores rows, flags duplicates against the database and picks categories; this file only
 * gives each row its date, amount, kind, cleaned description, merchant key, transfer hint and the
 * base of its import hash.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { MAX_CENTS } from './money.js';
import { isDate } from './months.js';

/** At most this many data rows per file (the client checks too). */
export const MAX_IMPORT_ROWS = 5000;
/**
 * Anything longer than this many characters (~3 MB of plain text) is refused before parsing. The
 * phone stops files over 2 MB first; this is the server's own limit.
 */
export const MAX_IMPORT_CHARS = 3_000_000;
/**
 * The size limit as people read it. The phone refuses files over 2 MB (MAX_FILE_BYTES in
 * routes/import.ts) and every message says so; the extra character room above only covers text
 * that grew when it was decoded, so it is not a second, larger limit to tell anyone about.
 */
export const MAX_IMPORT_LABEL = '2 MB';
/** Descriptions are stored as entry notes, which hold at most 200 characters. */
export const MAX_DESCRIPTION = 200;
/** category_rules.pattern is 1–60 characters. */
export const MAX_MERCHANT_KEY = 60;
/** Highest column index a mapping may name. */
export const MAX_COLUMNS = 200;
/**
 * No real amount or date cell is longer than this ("-1,234,567.89 CAD", "Tuesday, December 22,
 * 2026 12:00:00 PM UTC+01:00"); longer cells are not read at all, which also keeps every regex
 * below working on short strings only.
 */
export const MAX_AMOUNT_CELL = 40;
export const MAX_DATE_CELL = 64;

export type Delimiter = ',' | ';' | '\t';
export type DateOrder = 'MDY' | 'DMY';
/** Which sign a single amount column uses for money going out. */
export type SpendingSign = 'negative' | 'positive';
export type ImportKind = 'expense' | 'income';

export interface CsvRow {
  /** 1-based line in the file where the row starts. */
  line: number;
  cells: string[];
}

export interface ParsedCsv {
  delimiter: Delimiter;
  rows: CsvRow[];
  /** Line where a quote opened and never closed; rows from there on were not read. */
  unterminatedQuoteLine: number | null;
}

// ---------------------------------------------------------------------------------------------
// CSV text

const stripBom = (text: string): string => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

const QUOTE = 0x22;
const CR = 0x0d;
const LF = 0x0a;
const SPACE = 0x20;

/**
 * RFC 4180 split. Runs of ordinary characters are copied with one `slice` each (never one
 * character at a time: a 2 MB file built char by char costs tens of MB of heap).
 */
function parse(src: string, delimiter: Delimiter, maxRows = Infinity): ParsedCsv {
  const rows: CsvRow[] = [];
  const delim = delimiter.charCodeAt(0);
  let cells: string[] = [];
  let cell = '';
  let blank = true; // cell holds only spaces (a quote may still open the field)
  let line = 1;
  let rowLine = 1;
  let inQuotes = false;
  let quoted = false; // this field had a quoted part; a later quote is literal
  let quoteLine = 0;
  const n = src.length;
  let i = 0;
  while (i < n && rows.length < maxRows) {
    const c = src.charCodeAt(i);
    if (inQuotes) {
      if (c === QUOTE) {
        if (src.charCodeAt(i + 1) === QUOTE) {
          cell += '"';
          i += 2;
        } else {
          inQuotes = false;
          i++;
        }
      } else if (c === CR || c === LF) {
        if (c === CR && src.charCodeAt(i + 1) === LF) i++;
        cell += '\n';
        line++;
        i++;
      } else {
        let j = i + 1;
        while (j < n) {
          const d = src.charCodeAt(j);
          if (d === QUOTE || d === CR || d === LF) break;
          j++;
        }
        cell += src.slice(i, j);
        i = j;
      }
      continue;
    }
    if (c === QUOTE && !quoted && blank) {
      cell = '';
      inQuotes = true;
      quoted = true;
      blank = false;
      quoteLine = line;
      i++;
    } else if (c === delim) {
      cells.push(cell);
      cell = '';
      blank = true;
      quoted = false;
      i++;
    } else if (c === CR || c === LF) {
      if (c === CR && src.charCodeAt(i + 1) === LF) i++;
      i++;
      cells.push(cell);
      rows.push({ line: rowLine, cells });
      cells = [];
      cell = '';
      blank = true;
      quoted = false;
      line++;
      rowLine = line;
    } else {
      // a literal run up to the next delimiter, quote or line end
      let j = i + 1;
      while (j < n) {
        const d = src.charCodeAt(j);
        if (d === delim || d === QUOTE || d === CR || d === LF) break;
        j++;
      }
      if (blank) {
        for (let k = i; k < j; k++) {
          if (src.charCodeAt(k) !== SPACE) {
            blank = false;
            break;
          }
        }
      }
      cell += src.slice(i, j);
      i = j;
    }
  }
  if (inQuotes) return { delimiter, rows, unterminatedQuoteLine: quoteLine };
  if (rows.length < maxRows && (cell !== '' || cells.length > 0 || quoted)) {
    cells.push(cell);
    rows.push({ line: rowLine, cells });
  }
  return { delimiter, rows, unterminatedQuoteLine: null };
}

const isBlankRow = (cells: string[]): boolean => cells.every((c) => c.trim() === '');

/**
 * Pick the delimiter that splits the first lines into the most rows of the same width (> 1 cell).
 * Ties go to the wider split, then to comma.
 */
export function detectDelimiter(text: string): Delimiter {
  const src = stripBom(text).slice(0, 65_536);
  let best: Delimiter = ',';
  let bestScore = 0;
  let bestWidth = 0;
  for (const d of [',', ';', '\t'] as const) {
    const sample = parse(src, d, 50).rows.filter((r) => !isBlankRow(r.cells));
    const counts = new Map<number, number>();
    for (const r of sample) counts.set(r.cells.length, (counts.get(r.cells.length) ?? 0) + 1);
    let score = 0;
    let width = 0;
    for (const [w, count] of counts) {
      if (w > 1 && (count > score || (count === score && w > width))) {
        score = count;
        width = w;
      }
    }
    if (score > bestScore || (score === bestScore && score > 0 && width > bestWidth)) {
      best = d;
      bestScore = score;
      bestWidth = width;
    }
  }
  return best;
}

/** Split CSV text into rows of cells (RFC 4180). Line breaks inside quotes become "\n". */
export function parseCsvText(text: string, delimiter?: Delimiter): ParsedCsv {
  const src = stripBom(text);
  return parse(src, delimiter ?? detectDelimiter(src));
}

// ---------------------------------------------------------------------------------------------
// Amounts

export interface AmountCell {
  /** Signed cents as written (the sign convention is applied later). May exceed MAX_CENTS. */
  cents: number;
  /** A trailing CR / DR marker. */
  marker: 'CR' | 'DR' | null;
}

const CURRENCY_TOKEN = /^(?:usd|cad|eur|gbp|chf|aud|ca\$|us\$|c\$|a\$|[$€£¥])/i;
const CURRENCY_TOKEN_END = /(?:usd|cad|eur|gbp|chf|aud|[$€£¥])$/i;

/** Remove spaces (all kinds), currency, signs and markers; what's left is digits and separators. */
function splitAmount(raw: string): { core: string; negative: boolean; marker: 'CR' | 'DR' | null } | null {
  if (raw.length > MAX_AMOUNT_CELL) return null;
  let s = raw.normalize('NFKC').replace(/\s/g, '').replace(/\u2212/g, '-');
  if (s === '') return null;
  let marker: 'CR' | 'DR' | null = null;
  const m = /(cr|dr)\.?$/i.exec(s);
  if (m) {
    marker = m[1]?.toUpperCase() === 'CR' ? 'CR' : 'DR';
    s = s.slice(0, m.index);
  }
  let signs = 0;
  if (/^\(.*\)$/.test(s)) {
    signs++;
    s = s.slice(1, -1);
  }
  for (let guard = 0; guard < 4; guard++) {
    const before = s;
    if (s.startsWith('-')) {
      signs++;
      s = s.slice(1);
    } else if (s.startsWith('+')) {
      s = s.slice(1);
    }
    s = s.replace(CURRENCY_TOKEN, '');
    if (s.endsWith('-')) {
      signs++;
      s = s.slice(0, -1);
    }
    s = s.replace(CURRENCY_TOKEN_END, '');
    if (s === before) break;
  }
  if (signs > 1 || !/^[\d.,']+$/.test(s) || !/\d/.test(s)) return null;
  return { core: s.replace(/(?<=\d)'(?=\d)/g, ''), negative: signs === 1, marker };
}

/** Digits with separators → unsigned cents, or null. */
function parseCore(s: string, decimalComma: boolean): number | null {
  if (!/^[\d.,]+$/.test(s)) return null;
  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  let dec: '.' | ',' | null;
  if (lastDot >= 0 && lastComma >= 0) dec = lastDot > lastComma ? '.' : ',';
  else if (lastDot < 0 && lastComma < 0) dec = null;
  else {
    const sep = lastDot >= 0 ? '.' : ',';
    const at = Math.max(lastDot, lastComma);
    if (s.indexOf(sep) !== at) dec = null; // the separator repeats: thousands
    else if (s.length - at - 1 === 3) dec = (decimalComma ? ',' : '.') === sep ? sep : null; // "1.234"
    else dec = sep;
  }
  const intPart = dec ? s.slice(0, s.lastIndexOf(dec)) : s;
  const frac = dec ? s.slice(s.lastIndexOf(dec) + 1) : '';
  const thousands = dec === '.' ? ',' : dec === ',' ? '.' : s.includes(',') ? ',' : '.';
  if (dec && !/^\d+$/.test(frac)) return null;
  if (frac.length > 2 && !/^0+$/.test(frac.slice(2))) return null;
  const t = thousands === '.' ? '\\.' : ',';
  if (intPart !== '' && !new RegExp(`^(\\d+|\\d{1,3}(${t}\\d{3})+)$`).test(intPart)) return null;
  if (intPart === '' && !dec) return null;
  const digits = intPart.split(thousands).join('').replace(/^0+(?=\d)/, '');
  if (digits.length > 12) return MAX_CENTS + 1; // absurdly big: over the limit either way
  return Number(digits || '0') * 100 + Number(frac.slice(0, 2).padEnd(2, '0'));
}

/**
 * One amount cell → signed cents. `decimalComma` decides only the ambiguous "1.234" / "1,234"
 * (a single separator followed by exactly three digits); otherwise the last separator followed
 * by one or two digits is the decimal point. Null when it isn't an amount.
 */
export function parseAmountCell(raw: string, decimalComma = false): AmountCell | null {
  const parts = splitAmount(raw);
  if (!parts) return null;
  const abs = parseCore(parts.core, decimalComma);
  if (abs === null) return null;
  return { cents: parts.negative && abs !== 0 ? -abs : abs, marker: parts.marker };
}

/**
 * Does the file write decimals with a comma? Counts cells that end in ",d" / ",dd" against cells
 * that end in ".d" / ".dd"; with no evidence either way EUR means comma, anything else dot.
 */
export function detectDecimalComma(cells: string[], currency: string): boolean {
  let comma = 0;
  let dot = 0;
  for (const raw of cells) {
    const parts = splitAmount(raw);
    if (!parts) continue;
    if (/,\d{1,2}$/.test(parts.core)) comma++;
    else if (/\.\d{1,2}$/.test(parts.core)) dot++;
  }
  if (comma === 0 && dot === 0) return currency === 'EUR';
  return comma > dot;
}

// ---------------------------------------------------------------------------------------------
// Dates

const MONTH_ABBR: Record<string, number> = {
  jan: 1, feb: 2, fev: 2, mar: 3, mrz: 3, apr: 4, avr: 4, may: 5, mai: 5, jun: 6, jul: 7,
  aug: 8, aou: 8, sep: 9, oct: 10, okt: 10, nov: 11, dec: 12, dez: 12,
};

const stripAccents = (s: string): string => s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');

function monthFromName(word: string): number | null {
  const w = stripAccents(word).replace(/\.$/, '');
  if (w.length < 3 || w.length > 9 || !/^[a-z]+$/.test(w)) return null;
  if (w.startsWith('juin')) return 6;
  if (w.startsWith('juil')) return 7;
  return MONTH_ABBR[w.slice(0, 3)] ?? null;
}

const fullYear = (y: string): number => (y.length === 2 ? 2000 + Number(y) : Number(y));

function ymd(y: number, m: number, d: number): string | null {
  const s = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return isDate(s) ? s : null;
}

const TIME_SUFFIX = /(?:t|\s+)\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*[ap]\.?m\.?)?(?:\s*(?:z|utc|[+-]\d{2}:?\d{2}))?$/;

/** One date cell → 'YYYY-MM-DD', or null. Dot-separated dates are always day first. */
export function parseDateCell(raw: string, order: DateOrder): string | null {
  if (raw.length > MAX_DATE_CELL) return null;
  const s = raw.normalize('NFKC').trim().toLowerCase().replace(TIME_SUFFIX, '').trim();
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
  if (m) return ymd(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (m) return ymd(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{2}|\d{4})$/.exec(s);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[3]);
    const y = fullYear(m[4] ?? '');
    return m[2] === '.' || order === 'DMY' ? ymd(y, b, a) : ymd(y, a, b);
  }
  m = /^(\d{1,2})[\s.-]*([a-z\u00c0-\u024f]+\.?)[\s.,-]*(\d{2}|\d{4})$/.exec(s);
  if (m) {
    const month = monthFromName(m[2] ?? '');
    return month ? ymd(fullYear(m[3] ?? ''), month, Number(m[1])) : null;
  }
  m = /^([a-z\u00c0-\u024f]+\.?)[\s-]*(\d{1,2})(?:st|nd|rd|th)?[\s,.-]+(\d{2}|\d{4})$/.exec(s);
  if (m) {
    const month = monthFromName(m[1] ?? '');
    return month ? ymd(fullYear(m[3] ?? ''), month, Number(m[2])) : null;
  }
  return null;
}

const looksLikeDate = (cell: string): boolean =>
  parseDateCell(cell, 'MDY') !== null || parseDateCell(cell, 'DMY') !== null;

/** Default order for slash dates when the file doesn't settle it. */
export const defaultDateOrder = (currency: string): DateOrder => (currency === 'EUR' ? 'DMY' : 'MDY');

/**
 * Day or month first? Any "13/.." → day first; any "../13/.." → month first; otherwise the
 * currency's habit (`guessed: true`, so the preview offers to flip it).
 */
export function detectDateOrder(cells: string[], currency: string): { order: DateOrder; guessed: boolean } {
  let ambiguous = false;
  let monthFirst = false;
  for (const raw of cells) {
    const m = /^(\d{1,2})[-/](\d{1,2})[-/](\d{2}|\d{4})\b/.exec(raw.trim());
    if (!m) continue;
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (a > 12 && b <= 12) return { order: 'DMY', guessed: false };
    if (b > 12 && a <= 12) monthFirst = true;
    else ambiguous = true;
  }
  if (monthFirst) return { order: 'MDY', guessed: false };
  return { order: defaultDateOrder(currency), guessed: ambiguous };
}

// ---------------------------------------------------------------------------------------------
// Descriptions

/** Trimmed, one line, control characters gone, at most 200 characters (code points). */
export function cleanDescription(raw: string): string {
  // far more than 200 characters can't survive the cut below: drop the rest before the work
  const s = raw.slice(0, MAX_DESCRIPTION * 8).replace(/[\ud800-\udbff]$/, '').normalize('NFC').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(s);
  return chars.length > MAX_DESCRIPTION ? chars.slice(0, MAX_DESCRIPTION).join('').trim() : s;
}

const LEADING_NOISE =
  /^(?:(?:pos|debit|dbt|purchase|checkcard|check card|card|visa|interac|contactless|recurring|preauthorized|pre authorized|authorized on|purchase authorized on)\b\s*)+/;

/**
 * Description → merchant key for matching categories: lowercase, no accents, no words with digits
 * (store numbers, card refs, dates), no "#…", no POS / DEBIT / PURCHASE / CHECKCARD prefixes, no
 * "card ending in", single spaces, at most 60 characters. '' when nothing is left.
 */
export function merchantKey(description: string): string {
  let s = stripAccents(description.normalize('NFKC').toLowerCase());
  s = s.replace(/\bcard\s*(?:ending\s*(?:in)?\s*)?[x*#]*\d+/g, ' ');
  s = s.replace(/#\S*/g, ' ').replace(/'/g, '');
  s = s
    .replace(/[^a-z0-9&]+/g, ' ')
    .split(' ')
    .filter((w) => w !== '' && !/\d/.test(w))
    .join(' ');
  s = s.replace(LEADING_NOISE, '').trim();
  return s.slice(0, MAX_MERCHANT_KEY).trim();
}

/** Lowercase, single-spaced text for the import hash. */
const hashDescription = (description: string): string =>
  description.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

const TRANSFER_WORDS =
  /\b(?:transfer|xfer|payment thank you|autopay|online pmt|credit card payment|to savings|from savings)\b/;

/** Looks like money moving between the person's own accounts (keyword list only). */
export function isTransfer(description: string): boolean {
  const s = stripAccents(description.toLowerCase()).replace(/[^a-z0-9]+/g, ' ');
  return TRANSFER_WORDS.test(s);
}

/** Payroll, direct deposit, salary → the person's Salary category. */
export function isSalary(description: string): boolean {
  const s = stripAccents(description.toLowerCase()).replace(/[^a-z0-9]+/g, ' ');
  return /\b(?:payroll|direct dep|direct deposit|salary)\b/.test(s);
}

export interface CategoryRule {
  pattern: string;
  categoryId: number;
}

/**
 * category_rules match: the exact key first, else the longest pattern the key contains as whole
 * words ("rent" matches "rent apr" but not "current energy" or "parent teacher").
 */
export function matchRule(key: string, rules: readonly CategoryRule[]): CategoryRule | null {
  if (key === '') return null;
  const padded = ` ${key} `;
  let best: CategoryRule | null = null;
  for (const r of rules) {
    if (r.pattern === key) return r;
    if (r.pattern !== '' && padded.includes(` ${r.pattern} `) && (!best || r.pattern.length > best.pattern.length)) best = r;
  }
  return best;
}

/** The stored import hash: one person + one row's base. */
export const rowHash = (userId: number, hashBase: string): string =>
  createHash('sha256').update(`${userId}\n${hashBase}`).digest('hex');

// ---------------------------------------------------------------------------------------------
// Columns

const normHeader = (cell: string): string =>
  stripAccents(cell.normalize('NFKC').toLowerCase())
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/** The header row as a key for import_profiles: normalised names, trailing empty cells dropped. */
export function headerSignature(cells: readonly string[]): string {
  const names = cells.map((c) => c.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim());
  while (names.length > 0 && names[names.length - 1] === '') names.pop();
  return names.join('|').slice(0, 1000);
}

const headerlessSignature = (columns: number, delimiter: Delimiter): string =>
  `(no header)|${columns}|${delimiter === '\t' ? 'tab' : delimiter}`;

type Role = 'date' | 'description' | 'amount' | 'debit' | 'credit';

/** Header names per role, best first (weight = position). Matched as whole names or whole words. */
const ROLE_NAMES: Record<Role, string[]> = {
  date: [
    'transaction date', 'trans date', 'date', 'posting date', 'posted date', 'post date', 'booking date',
    'buchungstag', 'buchungsdatum', 'datum', 'date operation', 'date de l operation', 'fecha',
    'value date', 'wertstellung', 'valuta', 'date valeur', 'date de valeur',
  ],
  description: [
    'description', 'description 1', 'transaction description', 'payee', 'merchant', 'merchant name',
    'name', 'beguenstigter zahlungspflichtiger', 'auftraggeber begunstigter', 'begunstigter', 'empfanger',
    'auftraggeber', 'libelle', 'libelle operation', 'narrative', 'verwendungszweck', 'memo', 'details',
    'buchungstext', 'transaction', 'reference',
  ],
  amount: ['amount', 'transaction amount', 'amt', 'betrag', 'umsatz', 'montant', 'value', 'cad', 'usd', 'eur'],
  debit: ['debit', 'debits', 'debit amount', 'withdrawal', 'withdrawals', 'money out', 'paid out', 'outflow', 'soll', 'ausgang'],
  credit: ['credit', 'credits', 'credit amount', 'deposit', 'deposits', 'money in', 'paid in', 'inflow', 'haben', 'eingang'],
};

const NOT_MONEY = /\b(?:balance|bal|saldo|solde|kontostand|number|no|nr|id|card)\b/;

const ROLE_PATTERNS = Object.fromEntries(
  Object.entries(ROLE_NAMES).map(([role, names]) => [
    role,
    names.map((name, i) => ({ name, weight: names.length - i, re: new RegExp(`(?:^| )${name}(?: |$)`) })),
  ]),
) as Record<Role, { name: string; weight: number; re: RegExp }[]>;

function roleScore(header: string, role: Role): number {
  if (header === '') return 0;
  if (role !== 'date' && role !== 'description' && NOT_MONEY.test(header)) return 0;
  let best = 0;
  for (const { name, weight, re } of ROLE_PATTERNS[role]) {
    if (header === name) best = Math.max(best, 1000 + weight);
    else if (re.test(header)) best = Math.max(best, weight);
  }
  return best;
}

const isDateHeader = (cell: string): boolean => roleScore(normHeader(cell), 'date') > 0;
const isMoneyHeader = (cell: string): boolean =>
  (['amount', 'debit', 'credit'] as const).some((r) => roleScore(normHeader(cell), r) > 0);

/** Column numbers (0-based) for each field. Either `amount`, or `debit` and/or `credit`. */
export const columnMappingSchema = z
  .object({
    date: z.number().int().min(0).max(MAX_COLUMNS - 1),
    description: z.number().int().min(0).max(MAX_COLUMNS - 1),
    description2: z.number().int().min(0).max(MAX_COLUMNS - 1).optional(),
    amount: z.number().int().min(0).max(MAX_COLUMNS - 1).optional(),
    debit: z.number().int().min(0).max(MAX_COLUMNS - 1).optional(),
    credit: z.number().int().min(0).max(MAX_COLUMNS - 1).optional(),
    type: z.number().int().min(0).max(MAX_COLUMNS - 1).optional(),
  })
  .strict()
  .refine((m) => (m.amount !== undefined) !== (m.debit !== undefined || m.credit !== undefined), {
    message: 'Pick an amount column, or debit and credit columns',
  })
  .refine(
    (m) => {
      const used = Object.values(m).filter((v): v is number => v !== undefined);
      return new Set(used).size === used.length;
    },
    { message: 'Each column can be used once' },
  );
export type ColumnMapping = z.infer<typeof columnMappingSchema>;

const TYPE_VALUES = new Set(['debit', 'credit', 'dr', 'cr', 'db']);
const typeOf = (cell: string): ImportKind | null => {
  const v = normHeader(cell);
  if (v === 'debit' || v === 'dr' || v === 'db') return 'expense';
  if (v === 'credit' || v === 'cr') return 'income';
  return null;
};

const cellAt = (cells: readonly string[], i: number | undefined): string =>
  i === undefined ? '' : (cells[i] ?? '').trim();

/** Share of rows where `test` holds for column i (blank cells count against it). */
function share(rows: readonly CsvRow[], i: number, test: (cell: string) => boolean): number {
  if (rows.length === 0) return 0;
  let hits = 0;
  for (const r of rows) if (test(cellAt(r.cells, i))) hits++;
  return hits / rows.length;
}

const looksLikeMoney = (cell: string): boolean => {
  const p = splitAmount(cell);
  return p !== null && (p.negative || p.marker !== null || /[.,]\d{1,2}$/.test(p.core) || /[$€£]/.test(cell));
};
const letters = (cell: string): number => (cell.match(/\p{L}/gu) ?? []).length;

function detectTypeColumn(rows: readonly CsvRow[], width: number, used: Set<number>): number | undefined {
  for (let i = 0; i < width; i++) {
    if (used.has(i)) continue;
    let filled = 0;
    let typed = 0;
    for (const r of rows) {
      const c = cellAt(r.cells, i);
      if (c === '') continue;
      filled++;
      if (TYPE_VALUES.has(normHeader(c))) typed++;
    }
    if (filled > 0 && typed / filled >= 0.8) return i;
  }
  return undefined;
}

/**
 * Two neighbouring columns that look like debit and credit (TD and other headerless exports:
 * Date, Description, Debit, Credit, Balance): on almost every row exactly one of them holds an
 * amount, each of them on some row, none is negative, and no row has money in both (that is an
 * amount next to a fee or similar, not a pair). A running balance next to them is
 * filled on every row, so it never pairs up. Left one = debit (money out), as banks lay them out.
 */
function debitCreditPair(rows: readonly CsvRow[], width: number, used: Set<number>): [number, number] | undefined {
  if (rows.length === 0) return undefined;
  let best: [number, number] | undefined;
  let bestShare = 0.8;
  for (let i = 0; i + 1 < width; i++) {
    if (used.has(i) || used.has(i + 1)) continue;
    let one = 0;
    let left = 0;
    let right = 0;
    let bad = false;
    for (const r of rows) {
      const a = cellAt(r.cells, i);
      const b = cellAt(r.cells, i + 1);
      let nonZero = 0;
      for (const c of [a, b]) {
        if (c === '') continue;
        const v = parseAmountCell(c);
        if (!v || v.cents < 0 || !looksLikeMoney(c)) bad = true;
        else if (v.cents > 0) nonZero++;
      }
      // A real debit/credit pair never has money in both on one line; an amount + fee pair does.
      if (nonZero === 2) bad = true;
      if (bad) break;
      if ((a === '') !== (b === '')) one++;
      if (a !== '') left++;
      if (b !== '') right++;
    }
    if (bad || left === 0 || right === 0) continue;
    const s = one / rows.length;
    if (s > bestShare) {
      best = [i, i + 1];
      bestShare = s;
    }
  }
  return best;
}

/**
 * Find the columns: header names first, then what the data looks like for anything still missing.
 * Null when date, description or an amount can't be found.
 */
export function detectMapping(
  header: readonly string[] | null,
  rows: readonly CsvRow[],
  currency: string,
): ColumnMapping | null {
  const sample = rows.slice(0, 200);
  const width = Math.min(MAX_COLUMNS, Math.max(header?.length ?? 0, ...sample.map((r) => r.cells.length), 0));
  const names = Array.from({ length: width }, (_, i) => normHeader(header?.[i] ?? ''));
  const used = new Set<number>();
  const hasMoney = (i: number): boolean => sample.length === 0 || share(sample, i, (c) => parseAmountCell(c) !== null) > 0;

  const pick = (role: Role, ok: (i: number) => boolean = () => true): number | undefined => {
    let best: number | undefined;
    let bestScore = 0;
    for (let i = 0; i < width; i++) {
      if (used.has(i) || !ok(i)) continue;
      let score = roleScore(names[i] ?? '', role);
      if (score > 0 && role === 'amount' && names[i] === currency.toLowerCase()) score += 2000;
      if (score > bestScore) {
        best = i;
        bestScore = score;
      }
    }
    if (best !== undefined) used.add(best);
    return best;
  };

  const typeCol = detectTypeColumn(sample, width, used);
  if (typeCol !== undefined) used.add(typeCol);

  let date = header ? pick('date', (i) => sample.length === 0 || share(sample, i, looksLikeDate) > 0) : undefined;
  let amount = header ? pick('amount', hasMoney) : undefined;
  let debit: number | undefined;
  let credit: number | undefined;
  if (amount === undefined && header) {
    debit = pick('debit', hasMoney);
    credit = pick('credit', hasMoney);
  }
  let description = header ? pick('description') : undefined;
  let description2: number | undefined;
  if (description !== undefined && names[description] === 'description 1') {
    const second = names.findIndex((n, i) => !used.has(i) && n === 'description 2');
    if (second >= 0) {
      description2 = second;
      used.add(second);
    }
  }

  // What the data looks like, for anything the header didn't name.
  const bestBy = (score: (i: number) => number, min: number): number | undefined => {
    let best: number | undefined;
    let bestScore = min;
    for (let i = 0; i < width; i++) {
      if (used.has(i)) continue;
      const s = score(i);
      if (s > bestScore) {
        best = i;
        bestScore = s;
      }
    }
    if (best !== undefined) used.add(best);
    return best;
  };
  if (sample.length > 0) {
    date ??= bestBy((i) => share(sample, i, looksLikeDate), 0.6);
    if (amount === undefined && debit === undefined && credit === undefined) {
      const pair = debitCreditPair(sample, width, used);
      if (pair) {
        [debit, credit] = pair;
        used.add(debit).add(credit);
      } else amount = bestBy((i) => share(sample, i, looksLikeMoney), 0.5);
    }
    description ??= bestBy((i) => {
      let total = 0;
      for (const r of sample) total += letters(cellAt(r.cells, i));
      return total / sample.length;
    }, 0);
  }

  if (date === undefined || description === undefined) return null;
  if (amount === undefined && debit === undefined && credit === undefined) return null;
  const mapping: ColumnMapping = { date, description };
  if (description2 !== undefined) mapping.description2 = description2;
  if (amount !== undefined) mapping.amount = amount;
  if (debit !== undefined) mapping.debit = debit;
  if (credit !== undefined) mapping.credit = credit;
  if (typeCol !== undefined && amount !== undefined) mapping.type = typeCol;
  return mapping;
}

// ---------------------------------------------------------------------------------------------
// Header / preamble

const SEARCH_ROWS = 50;

/**
 * Index (into `rows`) of the header row, or null for a file without one. The header is the first
 * row with ≥ 3 cells and no dates that names a date column next to an amount column, or that is
 * followed by a row with a date in it. After a row with a date and an amount, only a row that
 * names both a date and a money column counts (within the first 50 rows); none = no header.
 */
export function findHeader(rows: readonly CsvRow[]): number | null {
  const limit = Math.min(rows.length, SEARCH_ROWS);
  let sawData = false;
  for (let i = 0; i < limit; i++) {
    const cells = (rows[i]?.cells ?? []).slice(0, MAX_COLUMNS);
    if (cells.length < 3 || isBlankRow(cells)) continue;
    const filled = cells.filter((c) => c.trim() !== '');
    if (filled.length < 2) continue;
    const hasDate = filled.some((c) => looksLikeDate(c.trim()));
    if (hasDate) {
      // a dated amount: data (a file without a header), or a preamble line such as
      // "Opening balance,12/01/2026,$1,234.56" above the real header, so keep looking for one
      if (filled.some((c) => !looksLikeDate(c.trim()) && looksLikeMoney(c))) sawData = true;
      continue;
    }
    if (filled.some(isDateHeader) && filled.some(isMoneyHeader)) return i;
    if (sawData) continue; // after data, only a row naming date and money columns is a header
    let j = i + 1;
    while (j < rows.length && isBlankRow(rows[j]?.cells ?? [])) j++;
    const next = (rows[j]?.cells ?? []).slice(0, MAX_COLUMNS);
    if (next.length >= 3 && next.some((c) => looksLikeDate(c.trim())) && filled.some(isDateHeader)) return i;
  }
  return null;
}

/** Index of the first data row when there is no header: the first row with a date and an amount. */
function firstDataRow(rows: readonly CsvRow[]): number {
  const limit = Math.min(rows.length, SEARCH_ROWS);
  for (let i = 0; i < limit; i++) {
    const filled = (rows[i]?.cells ?? []).slice(0, MAX_COLUMNS).filter((c) => c.trim() !== '');
    if (filled.some((c) => looksLikeDate(c.trim())) && filled.some((c) => !looksLikeDate(c.trim()) && looksLikeMoney(c))) {
      return i;
    }
  }
  return 0;
}

// ---------------------------------------------------------------------------------------------
// The whole file

export interface ImportRow {
  /** Line in the file (1-based) where the row starts; unique per file. */
  rowNo: number;
  /** 'YYYY-MM-DD'; null on a row error. */
  date: string | null;
  /** > 0 and ≤ MAX_CENTS; null on a row error. */
  amountCents: number | null;
  kind: ImportKind;
  /** Cleaned, ≤ 200 characters. Not escaped: render with <%= %>. */
  description: string;
  merchantKey: string;
  /** Keyword match: probably money moving between the person's own accounts. */
  transfer: boolean;
  /** The file's status column says the bank hasn't settled this line yet. */
  pending?: boolean;
  /** date|amount|kind|description|occurrence — hash with rowHash(userId, hashBase). Null on a row error. */
  hashBase: string | null;
  /** Why this row can't be imported. */
  error?: string;
}

export interface ColumnInfo {
  index: number;
  header: string;
  samples: string[];
}

export interface AnalyseOptions {
  /** The person's currency: decides "1.234" and the slash-date default. */
  currency: string;
  mapping?: ColumnMapping | undefined;
  dateOrder?: DateOrder | undefined;
  spendingSign?: SpendingSign | undefined;
}

export interface Analysis {
  delimiter: Delimiter;
  /** Line of the header row; null when the file has none. */
  headerLine: number | null;
  /** Key for import_profiles. */
  signature: string;
  /** Every column with its header and a few sample values, for the mapping step. */
  columns: ColumnInfo[];
  mapping: ColumnMapping | null;
  /** Columns couldn't be found (or the given mapping doesn't fit): ask the person. */
  needsMapping: boolean;
  dateOrder: DateOrder;
  /** The order came from the currency, not the data: offer to flip it. */
  dateOrderGuessed: boolean;
  decimalComma: boolean;
  spendingSign: SpendingSign;
  /** Every signed amount is positive: ask "Spending shows as: negative / positive". */
  askSign: boolean;
  rows: ImportRow[];
  /** Problems with the whole file (row problems are on the rows). */
  errors: string[];
}

const SALE_VALUES = new Set(['sale', 'purchase']);

/** Status / state column values (Revolut State, Citi Status …): money never moved, or not yet. */
const STATUS_VOID = new Set(['reverted', 'declined', 'cancelled', 'canceled', 'failed', 'rejected', 'void', 'voided', 'refused']);
const STATUS_PENDING = new Set(['pending', 'authorised', 'authorized', 'authorisation', 'authorization', 'on hold', 'hold', 'processing']);
const STATUS_DONE = new Set(['completed', 'complete', 'cleared', 'posted', 'settled', 'booked', 'done', 'success', 'successful']);
const STATUS_HEADERS = new Set(['status', 'state', 'transaction status', 'transaction state', 'posting status']);
const statusValue = (cell: string): string => normHeader(cell);
const isStatusValue = (v: string): boolean => STATUS_VOID.has(v) || STATUS_PENDING.has(v) || STATUS_DONE.has(v);

/**
 * A status column outside the mapping: named Status / State, or (no such header) one where at
 * least 80 % of the filled cells are status words. Undefined when there is none.
 */
function detectStatusColumn(header: readonly string[] | null, rows: readonly CsvRow[], width: number, used: ReadonlySet<number>): number | undefined {
  const sample = rows.slice(0, 200);
  for (let i = 0; i < width; i++) {
    if (!used.has(i) && header && STATUS_HEADERS.has(normHeader(header[i] ?? ''))) return i;
  }
  for (let i = 0; i < width; i++) {
    if (used.has(i)) continue;
    let filled = 0;
    let hits = 0;
    for (const r of sample) {
      const c = cellAt(r.cells, i);
      if (c === '') continue;
      filled++;
      if (isStatusValue(statusValue(c))) hits++;
    }
    if (filled > 0 && hits / filled >= 0.8) return i;
  }
  return undefined;
}
const INCOME_HINT = /\b(?:payroll|salary|direct dep|deposit|payment thank you|autopay|refund|return|interest)\b/;

interface Raw {
  rowNo: number;
  description: string;
  /** From the status column: 'void' (reverted, declined …) or 'pending'. */
  status: 'void' | 'pending' | null;
  date: string | null;
  dateError?: string;
  /** Signed cents and how the kind is decided. */
  cents: number | null;
  amountError?: string;
  decided: ImportKind | null;
  sale: boolean;
  skip: boolean;
}

function fail(base: Omit<Analysis, 'rows' | 'errors' | 'needsMapping'>, error: string, needsMapping = false): Analysis {
  return { ...base, needsMapping, rows: [], errors: [error] };
}

/**
 * The file split into rows, once per request: pass the result to `analyse` (and `readFile` in the
 * route) so a file is not parsed again for every reading. Null when the text is over the limit.
 */
export function parseImport(text: string): ParsedCsv | null {
  return text.length > MAX_IMPORT_CHARS ? null : parseCsvText(text);
}

/**
 * Read a bank CSV export into importable rows. Pure: same input, same output. `parsed` is
 * `parseImport(text)` when the caller already has it (it must come from this same text).
 */
export function analyse(text: string, opts: AnalyseOptions, parsed?: ParsedCsv): Analysis {
  const empty = {
    delimiter: ',' as Delimiter,
    headerLine: null,
    signature: '',
    columns: [],
    mapping: null,
    dateOrder: opts.dateOrder ?? defaultDateOrder(opts.currency),
    dateOrderGuessed: false,
    decimalComma: opts.currency === 'EUR',
    spendingSign: opts.spendingSign ?? ('negative' as SpendingSign),
    askSign: false,
  };
  if (text.length > MAX_IMPORT_CHARS) return fail(empty, `The file is too big (${MAX_IMPORT_LABEL} at most).`);

  parsed ??= parseCsvText(text);
  const errors: string[] = [];
  if (parsed.unterminatedQuoteLine !== null) {
    errors.push(
      `Line ${parsed.unterminatedQuoteLine} opens a quote that never closes, so the file was read only up to there.`,
    );
  }
  const all = parsed.rows.filter((r) => !isBlankRow(r.cells));
  const base = { ...empty, delimiter: parsed.delimiter };
  if (all.length === 0) return { ...base, needsMapping: false, rows: [], errors: [...errors, 'The file is empty.'] };

  const headerAt = findHeader(all);
  const header = headerAt === null ? null : (all[headerAt]?.cells ?? null);
  const data = headerAt === null ? all.slice(firstDataRow(all)) : all.slice(headerAt + 1);
  const width = Math.max(header?.length ?? 0, ...data.slice(0, 200).map((r) => r.cells.length));
  const columns: ColumnInfo[] = Array.from({ length: Math.min(width, MAX_COLUMNS) }, (_, i) => ({
    index: i,
    header: cleanDescription(header?.[i] ?? '').slice(0, 60),
    samples: data
      .slice(0, 3)
      .map((r) => cleanDescription(r.cells[i] ?? '').slice(0, 40)),
  }));
  const withCols = {
    ...base,
    headerLine: headerAt === null ? null : (all[headerAt]?.line ?? null),
    signature: header ? headerSignature(header) : headerlessSignature(width, parsed.delimiter),
    columns,
  };
  if (data.length === 0) return { ...withCols, needsMapping: false, rows: [], errors: [...errors, 'The file has no transactions.'] };
  if (data.length > MAX_IMPORT_ROWS) {
    return fail(withCols, `The file has ${data.length} rows; ${MAX_IMPORT_ROWS} at most. Export a shorter date range.`);
  }

  let mapping: ColumnMapping | null;
  if (opts.mapping) {
    const ok = columnMappingSchema.safeParse(opts.mapping);
    const fits = ok.success && Object.values(ok.data).every((v) => v === undefined || v < width);
    if (!ok.success || !fits) {
      return { ...withCols, needsMapping: true, rows: [], errors: [...errors, 'Those columns don’t fit this file.'] };
    }
    mapping = ok.data;
  } else {
    mapping = detectMapping(header, data, opts.currency);
  }
  if (!mapping) {
    return { ...withCols, needsMapping: true, rows: [], errors: [...errors, 'Couldn’t tell which columns are which.'] };
  }
  const m = mapping;

  const moneyCells: string[] = [];
  for (const r of data) for (const i of [m.amount, m.debit, m.credit]) if (i !== undefined) moneyCells.push(cellAt(r.cells, i));
  const decimalComma = detectDecimalComma(moneyCells, opts.currency);
  const detectedOrder = detectDateOrder(data.map((r) => cellAt(r.cells, m.date)), opts.currency);
  const dateOrder = opts.dateOrder ?? detectedOrder.order;
  const statusCol = detectStatusColumn(
    header,
    data,
    Math.min(width, MAX_COLUMNS),
    new Set(Object.values(m).filter((v): v is number => v !== undefined)),
  );
  const saleCols = Array.from({ length: Math.min(width, MAX_COLUMNS) }, (_, i) => i).filter(
    (i) => !Object.values(m).includes(i) && data.some((r) => SALE_VALUES.has(normHeader(cellAt(r.cells, i)))),
  );

  const raws: Raw[] = [];
  for (const r of data) {
    const description = cleanDescription(
      [cellAt(r.cells, m.description), cellAt(r.cells, m.description2)].filter((s) => s !== '').join(' '),
    );
    const dateCell = cellAt(r.cells, m.date);
    const date = dateCell === '' ? null : parseDateCell(dateCell, dateOrder);
    const status = statusCol === undefined ? '' : statusValue(cellAt(r.cells, statusCol));
    const raw: Raw = {
      rowNo: r.line,
      description,
      status: STATUS_VOID.has(status) ? 'void' : STATUS_PENDING.has(status) ? 'pending' : null,
      date,
      cents: null,
      decided: null,
      sale: saleCols.some((i) => SALE_VALUES.has(normHeader(cellAt(r.cells, i)))),
      skip: false,
    };
    if (dateCell === '') raw.dateError = 'No date';
    else if (date === null) raw.dateError = `“${dateCell.slice(0, 30)}” isn’t a real date`;

    if (m.amount !== undefined) {
      const cell = cellAt(r.cells, m.amount);
      const a = cell === '' ? null : parseAmountCell(cell, decimalComma);
      if (cell === '') raw.amountError = 'No amount';
      else if (!a) raw.amountError = `“${cell.slice(0, 30)}” isn’t an amount`;
      else {
        raw.cents = a.cents;
        if (a.marker) raw.decided = a.marker === 'DR' ? 'expense' : 'income';
      }
    } else {
      const dc = cellAt(r.cells, m.debit);
      const cc = cellAt(r.cells, m.credit);
      const d = dc === '' ? null : parseAmountCell(dc, decimalComma);
      const c = cc === '' ? null : parseAmountCell(cc, decimalComma);
      if ((dc !== '' && !d) || (cc !== '' && !c)) {
        raw.amountError = `“${(dc !== '' && !d ? dc : cc).slice(0, 30)}” isn’t an amount`;
      } else if (d && d.cents !== 0 && c && c.cents !== 0) {
        raw.amountError = 'Both debit and credit have an amount';
      } else if (d && d.cents !== 0) {
        raw.cents = Math.abs(d.cents);
        raw.decided = 'expense';
      } else if (c && c.cents !== 0) {
        raw.cents = Math.abs(c.cents);
        raw.decided = 'income';
      } else if (d || c) {
        raw.cents = 0;
        raw.decided = 'expense';
      } else raw.amountError = 'No amount';
    }
    // A "Beginning balance" line inside the data (BofA) isn't a transaction.
    if (raw.amountError === 'No amount' && /\bbalance\b/i.test(description)) raw.skip = true;
    raws.push(raw);
  }

  // A type column (DR/CR) decides rows only when the amounts carry no sign of their own.
  const signed = raws.filter((r) => r.cents !== null && r.decided === null);
  if (m.type !== undefined && signed.every((r) => (r.cents ?? 0) >= 0)) {
    raws.forEach((r, k) => {
      if (r.cents !== null && r.decided === null) r.decided = typeOf(cellAt(data[k]?.cells ?? [], m.type));
    });
  }

  const bySign = raws.filter((r) => !r.skip && r.cents !== null && r.cents !== 0 && r.decided === null);
  const askSign = bySign.length > 0 && bySign.every((r) => (r.cents ?? 0) > 0);
  let spendingSign: SpendingSign;
  if (opts.spendingSign) spendingSign = opts.spendingSign;
  else if (askSign) spendingSign = 'negative';
  else {
    const majority = (list: Raw[]): SpendingSign | null => {
      if (list.length === 0) return null;
      const neg = list.filter((r) => (r.cents ?? 0) < 0).length;
      return neg >= list.length - neg ? 'negative' : 'positive';
    };
    const sales = bySign.filter((r) => r.sale);
    const plain = bySign.filter((r) => !INCOME_HINT.test(r.description.toLowerCase()));
    const incomeLike = majority(bySign.filter((r) => INCOME_HINT.test(r.description.toLowerCase())));
    spendingSign =
      majority(sales) ??
      majority(plain) ??
      (incomeLike === 'negative' ? 'positive' : incomeLike === 'positive' ? 'negative' : 'negative');
  }

  const seen = new Map<string, number>();
  const rows: ImportRow[] = [];
  for (const r of raws) {
    if (r.skip) continue;
    let kind: ImportKind = r.decided ?? 'expense';
    if (r.decided === null && r.cents !== null) {
      const out = spendingSign === 'negative' ? r.cents < 0 : r.cents > 0;
      kind = out ? 'expense' : 'income';
    }
    const abs = r.cents === null ? null : Math.abs(r.cents);
    let error = r.dateError ?? r.amountError;
    if (!error && r.status === 'void') error = 'The bank marked this line as reverted, declined or cancelled';
    if (!error && abs === 0) error = 'The amount is zero';
    if (!error && abs !== null && abs > MAX_CENTS) error = 'The amount is over 100,000.00';
    const row: ImportRow = {
      rowNo: r.rowNo,
      date: error ? null : r.date,
      amountCents: error ? null : abs,
      kind,
      description: r.description,
      merchantKey: merchantKey(r.description),
      transfer: isTransfer(r.description),
      hashBase: null,
    };
    if (error) row.error = error;
    else {
      if (r.status === 'pending') row.pending = true;
      const key = `${r.date}|${abs}|${kind}|${hashDescription(r.description)}`;
      const n = seen.get(key) ?? 0;
      seen.set(key, n + 1);
      row.hashBase = `${key}|${n}`;
    }
    rows.push(row);
  }

  return {
    ...withCols,
    mapping: m,
    needsMapping: false,
    dateOrder,
    dateOrderGuessed: opts.dateOrder ? false : detectedOrder.guessed,
    decimalComma,
    spendingSign,
    askSign,
    rows,
    errors,
  };
}
