import { describe, expect, it } from 'vitest';
import {
  analyse,
  MAX_IMPORT_CHARS,
  MAX_IMPORT_LABEL,
  parseCsvText,
  parseImport,
  type CsvRow,
  type Delimiter,
  type ParsedCsv,
} from '../src/csvimport.js';
import { readFile } from '../src/routes/import.js';

/**
 * The plain reference: one character at a time, the rules written out as they read.
 * - a quote opens a quoted part only at the start of a field (spaces before it are dropped) and
 *   only once per field; any other quote is an ordinary character;
 * - inside quotes "" is one quote, and CRLF, LF or a lone CR become "\n";
 * - outside quotes CRLF, LF or a lone CR end the row;
 * - a quote that never closes drops the row it is in and everything after it;
 * - the last row needs no line end; a file ending in a line end has no empty last row.
 */
function reference(text: string, delimiter: Delimiter): ParsedCsv {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: CsvRow[] = [];
  let cells: string[] = [];
  let chars: string[] = [];
  let line = 1;
  let rowLine = 1;
  let state: 'field' | 'quoted' = 'field';
  let hadQuotes = false;
  let openedAt = 0;
  const endCell = (): void => {
    cells.push(chars.join(''));
    chars = [];
    hadQuotes = false;
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    const next = src[i + 1];
    if (state === 'quoted') {
      if (c === '"' && next === '"') {
        chars.push('"');
        i++;
      } else if (c === '"') {
        state = 'field';
      } else if (c === '\r' || c === '\n') {
        if (c === '\r' && next === '\n') i++;
        chars.push('\n');
        line++;
      } else {
        chars.push(c);
      }
      continue;
    }
    if (c === '"' && !hadQuotes && chars.every((x) => x === ' ')) {
      chars = [];
      state = 'quoted';
      hadQuotes = true;
      openedAt = line;
    } else if (c === delimiter) {
      endCell();
    } else if (c === '\r' || c === '\n') {
      if (c === '\r' && next === '\n') i++;
      endCell();
      rows.push({ line: rowLine, cells });
      cells = [];
      line++;
      rowLine = line;
    } else {
      chars.push(c);
    }
  }
  if (state === 'quoted') return { delimiter, rows, unterminatedQuoteLine: openedAt };
  if (chars.length > 0 || cells.length > 0 || hadQuotes) {
    endCell();
    rows.push({ line: rowLine, cells });
  }
  return { delimiter, rows, unterminatedQuoteLine: null };
}

/** Small seeded PRNG (mulberry32) so a failure can be replayed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = [',', ';', '\t', '"', '""', '\r', '\n', '\r\n', ' ', '  ', 'a', 'b', 'xyz', '12.50', 'é', '€', '\uFEFF', '"a,b"', ' "q"'];

function generate(next: () => number): string {
  const len = Math.floor(next() * 40);
  let s = next() < 0.1 ? '\uFEFF' : '';
  for (let k = 0; k < len; k++) s += PIECES[Math.floor(next() * PIECES.length)];
  return s;
}

describe('csv parse: same output as the reference parser', () => {
  it('on 6000 generated tricky inputs, for every delimiter', () => {
    const next = rng(20261225);
    for (let n = 0; n < 2000; n++) {
      const text = generate(next);
      for (const d of [',', ';', '\t'] as const) {
        const got = parseCsvText(text, d);
        const want = reference(text, d);
        if (JSON.stringify(got) !== JSON.stringify(want)) {
          // show the input that failed
          expect({ text, d, got }).toEqual({ text, d, got: want });
        }
      }
    }
  });

  it('on hand-picked edge cases', () => {
    const cases = [
      '',
      '"',
      '""',
      '"""',
      'a',
      'a,',
      ',',
      '\n',
      '\r',
      '\r\n',
      '\n\n',
      '\r\r\n',
      'a\rb\nc\r\nd',
      '"a""b",c',
      '"a\r\nb",c\r\n',
      '"a\rb"',
      '  "x" ,y',
      ' x "y",z',
      '"a"b"c",d',
      '"a" "b"',
      'a"b,c',
      '"unterminated\nnext,row',
      'ok,row\n"open',
      '"",""\n',
      ' "" ,\t"\t"',
      '\uFEFF"a",b',
      '\uFEFF',
    ];
    for (const text of cases) {
      for (const d of [',', ';', '\t'] as const) {
        expect({ text, d, got: parseCsvText(text, d) }).toEqual({ text, d, got: reference(text, d) });
      }
    }
  });

  it('reads long runs and long quoted fields whole', () => {
    const long = 'x'.repeat(100_000);
    const text = `${long},"${long}""${long}"\r\n"${long}\n${long}",${long}`;
    const got = parseCsvText(text, ',');
    expect(got).toEqual(reference(text, ','));
    expect(got.rows[0]?.cells[1]).toBe(`${long}"${long}`);
    expect(got.rows[1]?.line).toBe(2);
  });

  it('a field of many spaces before a quote opens the quote; many quotes after text stay literal', () => {
    const text = `${' '.repeat(50_000)}"q",x${'"'.repeat(50_000)}\n`;
    const got = parseCsvText(text, ',');
    expect(got.rows[0]?.cells).toEqual(['q', `x${'"'.repeat(50_000)}`]);
    expect(got).toEqual(reference(text, ','));
  });

  it('a ~2.5 MB bank file parses quickly and matches the reference', () => {
    const lines = ['Date,Description,Amount'];
    let size = 0;
    for (let n = 0; size < 2_500_000; n++) {
      const l = `2026-12-${String(1 + (n % 28)).padStart(2, '0')},"SHOP ""${n}"", MAIN ST ${'y'.repeat(60)}",-${(n % 900) + 1}.25`;
      lines.push(l);
      size += l.length + 2;
    }
    const text = `${lines.join('\r\n')}\r\n`;
    const started = Date.now();
    const got = parseCsvText(text, ',');
    expect(Date.now() - started).toBeLessThan(2000);
    expect(got.rows).toHaveLength(lines.length);
    expect(got).toEqual(reference(text, ','));
  });
});

describe('csv parse once per request', () => {
  const csv = 'Date,Description,Amount\n03/04/2026,GROCER,50.00\n04/05/2026,PAYROLL,1200.00\n';

  it('analyse with the parsed rows gives the same answer as analyse on the text', () => {
    const parsed = parseImport(csv);
    expect(parsed).not.toBeNull();
    for (const opts of [
      { currency: 'USD' },
      { currency: 'EUR', dateOrder: 'DMY' as const },
      { currency: 'USD', spendingSign: 'positive' as const },
      { currency: 'USD', mapping: { date: 0, description: 1, amount: 2 } },
    ]) {
      expect(analyse(csv, opts, parsed ?? undefined)).toEqual(analyse(csv, opts));
    }
  });

  it('readFile with the parsed rows gives the same answer as readFile on the text', () => {
    const parsed = parseImport(csv);
    for (const choices of [{}, { dateOrder: 'DMY' as const, spendingSign: 'positive' as const }]) {
      expect(readFile(csv, 'USD', choices, parsed)).toEqual(readFile(csv, 'USD', choices));
    }
  });

  it('over the limit: parseImport refuses, and the message names the phone 2 MB limit', () => {
    const big = 'x'.repeat(MAX_IMPORT_CHARS + 1);
    expect(parseImport(big)).toBeNull();
    expect(MAX_IMPORT_LABEL).toBe('2 MB');
    expect(analyse(big, { currency: 'USD' }).errors).toEqual(['The file is too big (2 MB at most).']);
    expect(readFile(big, 'USD', {}).analysis.errors).toEqual(['The file is too big (2 MB at most).']);
  });
});
