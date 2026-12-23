import { describe, expect, it } from 'vitest';
import {
  analyse,
  cleanDescription,
  columnMappingSchema,
  detectDateOrder,
  detectDecimalComma,
  detectDelimiter,
  findHeader,
  headerSignature,
  isSalary,
  isTransfer,
  matchRule,
  MAX_IMPORT_ROWS,
  merchantKey,
  parseAmountCell,
  parseCsvText,
  parseDateCell,
  rowHash,
  type ImportRow,
} from '../src/csvimport.js';
import { MAX_CENTS } from '../src/money.js';

const ok = (rows: ImportRow[]): ImportRow[] => rows.filter((r) => !r.error);
const brief = (rows: ImportRow[]): [string | null, number | null, string][] =>
  rows.map((r) => [r.date, r.amountCents, r.kind]);

describe('parseCsvText', () => {
  it('splits plain rows', () => {
    expect(parseCsvText('a,b,c\n1,2,3\n').rows).toEqual([
      { line: 1, cells: ['a', 'b', 'c'] },
      { line: 2, cells: ['1', '2', '3'] },
    ]);
  });

  it('strips a BOM', () => {
    const p = parseCsvText('\uFEFFDate,Amount,Description\n');
    expect(p.rows[0]?.cells[0]).toBe('Date');
  });

  it('handles CRLF, LF and CR line ends and a missing final newline', () => {
    for (const nl of ['\r\n', '\n', '\r']) {
      const p = parseCsvText(`a,b${nl}c,d${nl}e,f`);
      expect(p.rows.map((r) => r.cells)).toEqual([
        ['a', 'b'],
        ['c', 'd'],
        ['e', 'f'],
      ]);
      expect(p.rows.map((r) => r.line)).toEqual([1, 2, 3]);
    }
  });

  it('reads quoted cells with commas, doubled quotes and line breaks', () => {
    const p = parseCsvText('x,y\r\n"a, b","say ""hi""",\r\n"multi\r\nline",z\r\nnext,1\r\n');
    expect(p.rows.map((r) => r.cells)).toEqual([
      ['x', 'y'],
      ['a, b', 'say "hi"', ''],
      ['multi\nline', 'z'],
      ['next', '1'],
    ]);
    // A row that spans two lines keeps its first line number; the next row's line is right.
    expect(p.rows.map((r) => r.line)).toEqual([1, 2, 3, 5]);
  });

  it('keeps an empty quoted last cell', () => {
    expect(parseCsvText('a,""').rows[0]?.cells).toEqual(['a', '']);
  });

  it('treats a quote in the middle of a cell as text', () => {
    expect(parseCsvText('12" pizza,5\n').rows[0]?.cells).toEqual(['12" pizza', '5']);
  });

  it('allows spaces before an opening quote', () => {
    expect(parseCsvText('a, "b,c"\n').rows[0]?.cells).toEqual(['a', 'b,c']);
  });

  it('reports an unterminated quote and keeps the rows before it', () => {
    const p = parseCsvText('a,b\n1,2\n"open,3\n4,5\n');
    expect(p.unterminatedQuoteLine).toBe(3);
    expect(p.rows.map((r) => r.cells)).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });

  it('uses a given delimiter', () => {
    expect(parseCsvText('a;b,c', ';').rows[0]?.cells).toEqual(['a', 'b,c']);
  });
});

describe('detectDelimiter', () => {
  it.each([
    ['Date,Description,Amount\n2026-12-01,Shop,-1.00\n', ','],
    ['Datum;Text;Betrag\n01.12.2026;Laden;-1,00\n02.12.2026;Bäcker;-2,50\n', ';'],
    ['Date\tDescription\tAmount\n2026-12-01\tShop, Inc\t-1.00\n', '\t'],
    ['', ','],
  ])('%j → %j', (text, d) => expect(detectDelimiter(text)).toBe(d));

  it('is not fooled by decimal commas in a semicolon file', () => {
    const text = 'Buchungstag;Verwendungszweck;Betrag\n' + '22.12.2026;REWE;-12,34\n'.repeat(20);
    expect(detectDelimiter(text)).toBe(';');
  });

  it('is not fooled by commas inside quotes', () => {
    const text = 'Date,Description,Amount\n"12/01/2026","A, B, C, D","-1,234.00"\n';
    expect(detectDelimiter(text)).toBe(',');
  });
});

describe('parseAmountCell', () => {
  it.each([
    ['12.50', 1250],
    ['-12.00', -1200],
    ['+7.5', 750],
    ['1,234.56', 123456],
    ['$1,234.56', 123456],
    ['-$1,234.56', -123456],
    ['$-12.00', -1200],
    ['(12.00)', -1200],
    ['($12.00)', -1200],
    ['1.234,56', 123456],
    ['-1.234,56', -123456],
    ['1 234,56', 123456],
    ['1\u00a0234,56', 123456],
    ['1\u2009234,56', 123456],
    ['1\u202f234,56 €', 123456],
    ['12,34 €', 1234],
    ['€12.34', 1234],
    ['EUR 12,34', 1234],
    ['12.34 USD', 1234],
    ['CA$5.00', 500],
    ['12,34-', -1234],
    ['\u221212.00', -1200],
    ['.50', 50],
    ['0.00', 0],
    ['12', 1200],
    ['1,234', 123400],
    ['12.3400', 1234],
    ["1'234.50", 123450],
    ['1,234,567.89', 123456789],
  ])('%j → %d', (input, cents) => expect(parseAmountCell(input)?.cents).toBe(cents));

  it.each([
    ['12.00 CR', 1200, 'CR'],
    ['12.00CR', 1200, 'CR'],
    ['12.00 DR', 1200, 'DR'],
    ['1.234,56 cr', 123456, 'CR'],
  ])('%j keeps its marker', (input, cents, marker) =>
    expect(parseAmountCell(input, input.includes(',')) ).toEqual({ cents, marker }),
  );

  it('reads "1.234" by the file’s decimal style', () => {
    expect(parseAmountCell('1.234', true)?.cents).toBe(123400);
    expect(parseAmountCell('1.234', false)).toBeNull();
    expect(parseAmountCell('1,234', true)).toBeNull();
    expect(parseAmountCell('1,234', false)?.cents).toBe(123400);
    // An unambiguous decimal wins over the file's style.
    expect(parseAmountCell('12.50', true)?.cents).toBe(1250);
    expect(parseAmountCell('12,50', false)?.cents).toBe(1250);
  });

  it.each(['', 'abc', '1e3', '--12', '-(12)', '12.5.0x', '1,23,4.00', '12.345', '$', '-', '()', 'N/A', '=1+2'])(
    'rejects %j',
    (input) => expect(parseAmountCell(input)).toBeNull(),
  );

  it('returns an over-the-limit value for huge numbers instead of overflowing', () => {
    expect(parseAmountCell('99999999999999999999999.00')!.cents).toBeGreaterThan(MAX_CENTS);
    expect(Number.isSafeInteger(parseAmountCell('99999999999999999999999.00')!.cents)).toBe(true);
  });
});

describe('detectDecimalComma', () => {
  it('follows the evidence', () => {
    expect(detectDecimalComma(['-12,34', '1.234,56'], 'USD')).toBe(true);
    expect(detectDecimalComma(['-12.34', '1,234.56'], 'EUR')).toBe(false);
  });
  it('falls back to the currency', () => {
    expect(detectDecimalComma(['12', '1.234'], 'EUR')).toBe(true);
    expect(detectDecimalComma(['12', '1,234'], 'USD')).toBe(false);
    expect(detectDecimalComma([], 'CAD')).toBe(false);
  });
});

describe('parseDateCell', () => {
  it.each([
    ['2026-12-22', 'MDY', '2026-12-22'],
    ['2026/12/22', 'DMY', '2026-12-22'],
    ['20261222', 'MDY', '2026-12-22'],
    ['2026-12-22T10:15:00Z', 'MDY', '2026-12-22'],
    ['2026-12-22 10:15', 'MDY', '2026-12-22'],
    ['12/22/2026', 'MDY', '2026-12-22'],
    ['22/12/2026', 'DMY', '2026-12-22'],
    ['1/2/2026', 'MDY', '2026-01-02'],
    ['1/2/2026', 'DMY', '2026-02-01'],
    ['1/2/26', 'MDY', '2026-01-02'],
    ['12-22-2026', 'MDY', '2026-12-22'],
    ['22.12.2026', 'MDY', '2026-12-22'],
    ['01.02.2026', 'MDY', '2026-02-01'],
    ['22.12.26', 'DMY', '2026-12-22'],
    ['Dec 22, 2026', 'DMY', '2026-12-22'],
    ['December 22, 2026', 'MDY', '2026-12-22'],
    ['dec 22 2026', 'MDY', '2026-12-22'],
    ['Sept 3rd, 2026', 'MDY', '2026-09-03'],
    ['22 Dec 2026', 'MDY', '2026-12-22'],
    ['22-Dec-26', 'MDY', '2026-12-22'],
    ['22. Dez. 2026', 'DMY', '2026-12-22'],
    ['3 mars 2026', 'DMY', '2026-03-03'],
    ['14 juil. 2026', 'DMY', '2026-07-14'],
    ['1 juin 2026', 'DMY', '2026-06-01'],
    ['5 févr. 2026', 'DMY', '2026-02-05'],
    ['5 mär 2026', 'DMY', '2026-03-05'],
    ['29/02/2028', 'DMY', '2028-02-29'],
    [' 2026-12-22 ', 'MDY', '2026-12-22'],
  ] as const)('%j (%s) → %s', (input, order, out) => expect(parseDateCell(input, order)).toBe(out));

  it.each([
    ['2026-02-30', 'MDY'],
    ['2026-13-01', 'MDY'],
    ['31/04/2026', 'DMY'],
    ['29/02/2027', 'DMY'],
    ['22/12/2026', 'MDY'],
    ['00/10/2026', 'MDY'],
    ['Foo 22, 2026', 'MDY'],
    ['22 Decembre 2026x', 'MDY'],
    ['12/22', 'MDY'],
    ['2026-12', 'MDY'],
    ['1/2/202', 'MDY'],
    ['1969-12-31', 'MDY'],
    ['', 'MDY'],
    ['Beginning balance as of 11/01/2026', 'MDY'],
  ] as const)('rejects %j (%s)', (input, order) => expect(parseDateCell(input, order)).toBeNull());
});

describe('detectDateOrder', () => {
  it('day first when a first part is over 12', () => {
    expect(detectDateOrder(['01/02/2026', '13/02/2026'], 'USD')).toEqual({ order: 'DMY', guessed: false });
  });
  it('month first when a second part is over 12', () => {
    expect(detectDateOrder(['01/02/2026', '02/13/2026'], 'EUR')).toEqual({ order: 'MDY', guessed: false });
  });
  it('falls back to the currency and says it guessed', () => {
    expect(detectDateOrder(['01/02/2026', '03/04/26'], 'USD')).toEqual({ order: 'MDY', guessed: true });
    expect(detectDateOrder(['01/02/2026'], 'CAD')).toEqual({ order: 'MDY', guessed: true });
    expect(detectDateOrder(['01/02/2026'], 'EUR')).toEqual({ order: 'DMY', guessed: true });
  });
  it('ISO dates settle nothing and need no question', () => {
    expect(detectDateOrder(['2026-12-01', '2026-12-13'], 'EUR')).toEqual({ order: 'DMY', guessed: false });
  });
});

describe('descriptions', () => {
  it('cleans descriptions to one line of at most 200 characters', () => {
    expect(cleanDescription('  a\n b\t\u0000c  ')).toBe('a b c');
    const long = '😀'.repeat(250);
    const cleaned = cleanDescription(long);
    expect(Array.from(cleaned)).toHaveLength(200);
    expect(cleaned).toBe('😀'.repeat(200)); // no split surrogate pairs
  });

  it.each([
    ['POS PURCHASE STARBUCKS STORE 12345 SEATTLE WA', 'starbucks store seattle wa'],
    ['PURCHASE AUTHORIZED ON 12/20 SAFEWAY #1234 SEATTLE WA S386354123456789 CARD 1234', 'safeway seattle wa'],
    ['CHECKCARD 1220 SHELL OIL 57444 CARD ENDING IN 4321', 'shell oil'],
    ['DEBIT CARD PURCHASE - TRADER JOE\'S #552', 'trader joes'],
    ['SQ *BLUE BOTTLE COFFEE', 'sq blue bottle coffee'],
    ['AMAZON.COM*AB12CD AMZN.COM/BILL WA', 'amazon com amzn com bill wa'],
    ['Interac purchase - 1234 TIM HORTONS #44', 'tim hortons'],
    ['Café Crème', 'cafe creme'],
    ['NETFLIX.COM', 'netflix com'],
    ['12345', ''],
    ['', ''],
    ['😀🍕', ''],
  ])('merchant key of %j is %j', (input, key) => expect(merchantKey(input)).toBe(key));

  it('the same merchant on different days gets the same key', () => {
    expect(merchantKey('POS 12/01 STARBUCKS #001 CARD 9999')).toBe(merchantKey('POS 12/19 STARBUCKS #742 CARD 9999'));
  });

  it('caps merchant keys at 60 characters', () => {
    expect(merchantKey('word '.repeat(40)).length).toBeLessThanOrEqual(60);
  });

  it.each([
    ['Online Banking transfer to CHK 1234', true],
    ['XFER TO SAV 4455', true],
    ['Payment Thank You - Web', true],
    ['AUTOPAY PAYMENT - THANK YOU', true],
    ['ONLINE PMT CITI CARD', true],
    ['CREDIT CARD PAYMENT', true],
    ['Transfer to savings', true],
    ['from savings', true],
    ['ZELLE TO MOM', false],
    ['TRANSFERWISE', false],
    ['STARBUCKS', false],
  ])('transfer %j → %s', (d, t) => expect(isTransfer(d)).toBe(t));

  it.each([
    ['ACME CORP PAYROLL', true],
    ['DIRECT DEP ACME', true],
    ['Salary December', true],
    ['PAYROLLS INC', false],
    ['Groceries', false],
  ])('salary %j → %s', (d, t) => expect(isSalary(d)).toBe(t));
});

describe('matchRule', () => {
  const rules = [
    { pattern: 'starbucks', categoryId: 1 },
    { pattern: 'starbucks reserve', categoryId: 2 },
    { pattern: 'shell oil', categoryId: 3 },
  ];
  it('prefers an exact key, then the longest contained pattern', () => {
    expect(matchRule('shell oil', rules)?.categoryId).toBe(3);
    expect(matchRule('starbucks reserve seattle', rules)?.categoryId).toBe(2);
    expect(matchRule('starbucks store', rules)?.categoryId).toBe(1);
    expect(matchRule('safeway', rules)).toBeNull();
    expect(matchRule('', rules)).toBeNull();
  });
});

describe('hashes and signatures', () => {
  it('row hash depends on the person and the base', () => {
    const a = rowHash(1, '2026-12-01|500|expense|shop|0');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(rowHash(1, '2026-12-01|500|expense|shop|0')).toBe(a);
    expect(rowHash(2, '2026-12-01|500|expense|shop|0')).not.toBe(a);
    expect(rowHash(1, '2026-12-01|500|expense|shop|1')).not.toBe(a);
  });

  it('header signature ignores case, spacing and trailing empty cells', () => {
    expect(headerSignature(['Date ', 'Description', 'AMOUNT', '', ''])).toBe('date|description|amount');
    expect(headerSignature(['date', ' description', 'amount'])).toBe('date|description|amount');
    expect(headerSignature(['Date', 'Amount', 'Description'])).not.toBe('date|description|amount');
  });
});

describe('columnMappingSchema', () => {
  it('accepts amount or debit/credit', () => {
    expect(columnMappingSchema.safeParse({ date: 0, description: 1, amount: 2 }).success).toBe(true);
    expect(columnMappingSchema.safeParse({ date: 0, description: 1, debit: 2, credit: 3 }).success).toBe(true);
    expect(columnMappingSchema.safeParse({ date: 0, description: 1, debit: 2 }).success).toBe(true);
  });
  it.each([
    [{ date: 0, description: 1 }],
    [{ date: 0, description: 1, amount: 2, debit: 3 }],
    [{ date: 0, description: 0, amount: 2 }],
    [{ date: -1, description: 1, amount: 2 }],
    [{ date: 0.5, description: 1, amount: 2 }],
    [{ date: 0, description: 1, amount: 500 }],
    [{ date: 0, description: 1, amount: 2, extra: 3 }],
    [{ date: '0', description: 1, amount: 2 }],
  ])('rejects %j', (m) => expect(columnMappingSchema.safeParse(m).success).toBe(false));
});

// ---------------------------------------------------------------------------------------------
// Realistic files

const CHASE_CHECKING = [
  'Details,Posting Date,Description,Amount,Type,Balance,Check or Slip #',
  'DEBIT,12/19/2026,"STARBUCKS STORE 12345 SEATTLE WA          12/18",-5.75,DEBIT_CARD,1234.25,,',
  'CREDIT,12/15/2026,"ACME CORP        PAYROLL                    PPD ID: 1234567890",2500.00,ACH_CREDIT,1240.00,,',
  'DEBIT,12/14/2026,"Online Transfer to SAV ...4455 transaction#: 1234567 12/14",-200.00,ACCT_XFER,-1260.00,,',
  'DEBIT,12/02/2026,"COMCAST CABLE COMM      800-COMCAST  CO            12/01",-89.99,DEBIT_CARD,-1060.00,,',
  'CHECK,12/01/2026,"CHECK 1042",-1200.00,CHECK_PAID,-970.01,1042,',
  '',
].join('\r\n');

describe('analyse: Chase checking', () => {
  const a = analyse(CHASE_CHECKING, { currency: 'USD' });

  it('finds the columns', () => {
    expect(a.needsMapping).toBe(false);
    expect(a.headerLine).toBe(1);
    expect(a.mapping).toMatchObject({ date: 1, description: 2, amount: 3 });
    expect(a.signature).toBe('details|posting date|description|amount|type|balance|check or slip #');
    expect(a.errors).toEqual([]);
  });

  it('reads negative as spending', () => {
    expect(a.spendingSign).toBe('negative');
    expect(a.askSign).toBe(false);
    expect(brief(a.rows)).toEqual([
      ['2026-12-19', 575, 'expense'],
      ['2026-12-15', 250000, 'income'],
      ['2026-12-14', 20000, 'expense'],
      ['2026-12-02', 8999, 'expense'],
      ['2026-12-01', 120000, 'expense'],
    ]);
    expect(a.rows.map((r) => r.rowNo)).toEqual([2, 3, 4, 5, 6]);
  });

  it('settles the date order from the data (day 19 > 12)', () => {
    expect(a.dateOrder).toBe('MDY');
    expect(a.dateOrderGuessed).toBe(false);
  });

  it('cleans descriptions and flags the transfer', () => {
    expect(a.rows[0]?.description).toBe('STARBUCKS STORE 12345 SEATTLE WA 12/18');
    expect(a.rows[0]?.merchantKey).toBe('starbucks store seattle wa');
    expect(a.rows.map((r) => r.transfer)).toEqual([false, false, true, false, false]);
    expect(isSalary(a.rows[1]?.description ?? '')).toBe(true);
  });

  it('gives each row a hash base', () => {
    expect(a.rows[0]?.hashBase).toBe('2026-12-19|575|expense|starbucks store 12345 seattle wa 12/18|0');
  });
});

describe('analyse: Chase credit card (spending positive)', () => {
  const text = [
    'Transaction Date,Post Date,Description,Category,Type,Amount,Memo',
    '12/20/2026,12/21/2026,TRADER JOE S #552,Groceries,Sale,54.21,',
    '12/18/2026,12/19/2026,SHELL OIL 57444,Gas,Sale,40.00,',
    '12/17/2026,12/17/2026,Payment Thank You-Mobile,,Payment,-500.00,',
    '12/15/2026,12/16/2026,AMAZON MKTPL*AB12CD,Shopping,Return,-19.99,',
    '12/10/2026,12/11/2026,NETFLIX.COM,Bills & Utilities,Sale,15.49,',
  ].join('\n');
  const a = analyse(text, { currency: 'USD' });

  it('uses the transaction date, not the post date', () => {
    expect(a.mapping).toMatchObject({ date: 0, description: 2, amount: 5 });
    expect(a.rows[0]?.date).toBe('2026-12-20');
  });

  it('works out that spending is positive', () => {
    expect(a.spendingSign).toBe('positive');
    expect(a.askSign).toBe(false);
    expect(brief(a.rows)).toEqual([
      ['2026-12-20', 5421, 'expense'],
      ['2026-12-18', 4000, 'expense'],
      ['2026-12-17', 50000, 'income'],
      ['2026-12-15', 1999, 'income'],
      ['2026-12-10', 1549, 'expense'],
    ]);
    expect(a.rows[2]?.transfer).toBe(true);
  });

  it('works it out without the Type column too', () => {
    const noType = text
      .split('\n')
      .map((l) => l.split(',').filter((_, i) => i !== 4).join(','))
      .join('\n');
    const b = analyse(noType, { currency: 'USD' });
    expect(b.spendingSign).toBe('positive');
    expect(brief(b.rows)).toEqual(brief(a.rows));
  });

  it('honours a sign the person picked', () => {
    const b = analyse(text, { currency: 'USD', spendingSign: 'negative' });
    expect(b.rows[0]?.kind).toBe('income');
    expect(b.rows[2]?.kind).toBe('expense');
  });
});

describe('analyse: Bank of America checking with a summary preamble', () => {
  const text = [
    'Description,,Summary Amt.',
    'Beginning balance as of 11/01/2026,,"1,234.56"',
    'Total credits,,"2,500.00"',
    'Total debits,,"-1,601.43"',
    'Ending balance as of 11/30/2026,,"2,133.13"',
    '',
    'Date,Description,Amount,Running Bal.',
    '11/01/2026,Beginning balance as of 11/01/2026,,"1,234.56"',
    '11/03/2026,"PAYROLL DIRECT DEP ACME","2,500.00","3,734.56"',
    '11/05/2026,"CHECKCARD 1104 WHOLE FOODS MKT 10234 AUSTIN TX","-1,201.43","2,533.13"',
    '11/28/2026,"BKOFAMERICA ONLINE PMT CITI CARD","-400.00","2,133.13"',
  ].join('\n');
  const a = analyse(text, { currency: 'USD' });

  it('skips the preamble and finds the real header', () => {
    expect(a.headerLine).toBe(7);
    expect(a.mapping).toMatchObject({ date: 0, description: 1, amount: 2 });
    expect(a.columns.map((c) => c.header)).toEqual(['Date', 'Description', 'Amount', 'Running Bal.']);
  });

  it('drops the beginning-balance line and reads the rest', () => {
    expect(brief(a.rows)).toEqual([
      ['2026-11-03', 250000, 'income'],
      ['2026-11-05', 120143, 'expense'],
      ['2026-11-28', 40000, 'expense'],
    ]);
    expect(a.rows.map((r) => r.rowNo)).toEqual([9, 10, 11]);
    expect(a.rows[1]?.merchantKey).toBe('whole foods mkt austin tx');
    expect(a.rows[2]?.transfer).toBe(true);
  });
});

describe('analyse: Wells Fargo (no header, 5 columns)', () => {
  const text = [
    '"12/22/2026","-45.67","*","","PURCHASE AUTHORIZED ON 12/20 SAFEWAY #1234 SEATTLE WA S386354123456789 CARD 1234"',
    '"12/21/2026","1500.00","*","","ACME INC DIRECT DEP 122126 XXXXX1234"',
    '"12/20/2026","-120.00","*","1043","CHECK # 1043"',
    '"12/05/2026","-45.67","*","","PURCHASE AUTHORIZED ON 12/03 SAFEWAY #1234 SEATTLE WA S386354123400000 CARD 1234"',
  ].join('\r\n');
  const a = analyse(text, { currency: 'USD' });

  it('has no header and finds columns from the data', () => {
    expect(a.headerLine).toBeNull();
    expect(a.signature).toBe('(no header)|5|,');
    expect(a.mapping).toMatchObject({ date: 0, amount: 1, description: 4 });
    expect(a.needsMapping).toBe(false);
  });

  it('reads every row', () => {
    expect(brief(a.rows)).toEqual([
      ['2026-12-22', 4567, 'expense'],
      ['2026-12-21', 150000, 'income'],
      ['2026-12-20', 12000, 'expense'],
      ['2026-12-05', 4567, 'expense'],
    ]);
    expect(a.rows[0]?.merchantKey).toBe('safeway seattle wa');
    expect(a.rows[0]?.merchantKey).toBe(a.rows[3]?.merchantKey);
  });
});

describe('analyse: Capital One (debit and credit columns)', () => {
  const text = [
    'Transaction Date,Posted Date,Card No.,Description,Category,Debit,Credit',
    '2026-12-20,2026-12-21,1234,STARBUCKS STORE 00123,Dining,4.50,',
    '2026-12-19,2026-12-19,1234,CAPITAL ONE MOBILE PYMT,Payment/Credit,,250.00',
    '2026-12-18,2026-12-19,1234,AMAZON.COM,Merchandise,"1,020.00",',
    '2026-12-17,2026-12-18,1234,REFUND STORE,Merchandise,,12.00',
  ].join('\n');
  const a = analyse(text, { currency: 'USD' });

  it('maps debit and credit', () => {
    expect(a.mapping).toEqual({ date: 0, description: 3, debit: 5, credit: 6 });
    expect(a.askSign).toBe(false);
  });

  it('debit is spending, credit is income', () => {
    expect(brief(a.rows)).toEqual([
      ['2026-12-20', 450, 'expense'],
      ['2026-12-19', 25000, 'income'],
      ['2026-12-18', 102000, 'expense'],
      ['2026-12-17', 1200, 'income'],
    ]);
  });

  it('a row with both or neither filled is a row error', () => {
    const b = analyse(text + '\n2026-12-16,2026-12-16,1234,ODD,X,1.00,2.00\n2026-12-15,2026-12-15,1234,EMPTY,X,,\n', {
      currency: 'USD',
    });
    expect(b.rows.slice(-2).map((r) => r.error)).toEqual(['Both debit and credit have an amount', 'No amount']);
    expect(b.rows.slice(-2).every((r) => r.date === null && r.amountCents === null && r.hashBase === null)).toBe(true);
  });

  it('takes debits written as negative numbers', () => {
    const b = analyse('Date,Description,Debit,Credit\n2026-12-01,Shop,-12.00,\n2026-12-02,Pay,,30.00\n', {
      currency: 'USD',
    });
    expect(brief(b.rows)).toEqual([
      ['2026-12-01', 1200, 'expense'],
      ['2026-12-02', 3000, 'income'],
    ]);
  });
});

describe('analyse: RBC (CAD$ and USD$ columns, two description columns)', () => {
  const text = [
    '"Account Type","Account Number","Transaction Date","Cheque Number","Description 1","Description 2","CAD$","USD$"',
    'Chequing,01234-5678901,12/22/2026,,"PAYROLL DEPOSIT","ACME CORP",2500.00,,',
    'Chequing,01234-5678901,12/20/2026,,"Interac purchase - 1234","TIM HORTONS #44",-3.45,,',
    'Chequing,01234-5678901,12/1/2026,,"Online Banking transfer - 1234","WWW TRF DDA",-500.00,,',
  ].join('\n');

  it('uses the CAD column for a CAD person and joins the descriptions', () => {
    const a = analyse(text, { currency: 'CAD' });
    expect(a.mapping).toMatchObject({ date: 2, description: 4, description2: 5, amount: 6 });
    expect(brief(a.rows)).toEqual([
      ['2026-12-22', 250000, 'income'],
      ['2026-12-20', 345, 'expense'],
      ['2026-12-01', 50000, 'expense'],
    ]);
    expect(a.rows[1]?.description).toBe('Interac purchase - 1234 TIM HORTONS #44');
    expect(a.rows[1]?.merchantKey).toBe('tim hortons');
    expect(a.rows[2]?.transfer).toBe(true);
  });

  it('uses the USD column for a USD person when it has amounts', () => {
    const usd = text.replace(/,(-?[\d.]+),,$/gm, ',,$1,');
    const a = analyse(usd, { currency: 'USD' });
    expect(a.mapping?.amount).toBe(7);
    expect(brief(a.rows)).toEqual(brief(analyse(text, { currency: 'CAD' }).rows));
  });

  it('falls back to the column that has amounts', () => {
    const a = analyse(text, { currency: 'USD' });
    expect(a.mapping?.amount).toBe(6);
    expect(ok(a.rows)).toHaveLength(3);
  });
});

describe('analyse: German EUR export (semicolons, decimal commas, DD.MM.YYYY)', () => {
  const text = [
    '"Kontonummer:";"DE12 3456 7890 1234 5678 90";',
    '"Zeitraum:";"01.12.2026 - 22.12.2026";',
    '"Kontostand vom 22.12.2026:";"1.234,56 EUR";',
    '',
    '"Buchungstag";"Wertstellung";"Buchungstext";"Auftraggeber / Begünstigter";"Verwendungszweck";"Kontonummer";"BLZ";"Betrag (EUR)";"Gläubiger-ID";"Mandatsreferenz";"Kundenreferenz";',
    '"22.12.2026";"22.12.2026";"Lastschrift";"REWE Markt GmbH";"REWE SAGT DANKE 12345";"DE11";"";"-45,67";"";"";"";',
    '"15.12.2026";"15.12.2026";"Gutschrift";"ACME GmbH";"Gehalt Dezember";"DE22";"";"3.250,00";"";"";"";',
    '"01.12.2026";"01.12.2026";"Dauerauftrag";"Vermieter";"Miete Dezember";"DE33";"";"-1.100,00";"";"";"";',
  ].join('\r\n');
  const a = analyse('\uFEFF' + text, { currency: 'EUR' });

  it('detects semicolons, the header after the preamble, and the columns', () => {
    expect(a.delimiter).toBe(';');
    expect(a.headerLine).toBe(5);
    expect(a.mapping).toMatchObject({ date: 0, description: 3, amount: 7 });
    expect(a.decimalComma).toBe(true);
  });

  it('reads decimal commas and dotted dates', () => {
    expect(brief(a.rows)).toEqual([
      ['2026-12-22', 4567, 'expense'],
      ['2026-12-15', 325000, 'income'],
      ['2026-12-01', 110000, 'expense'],
    ]);
    expect(a.rows[0]?.description).toBe('REWE Markt GmbH');
  });

  it('reads the same file for a USD person (comma decimals are evident)', () => {
    const b = analyse(text, { currency: 'USD' });
    expect(brief(b.rows)).toEqual(brief(a.rows));
  });
});

describe('analyse: French EUR export (Débit / Crédit, DD/MM/YYYY)', () => {
  const text = [
    'Date;Libellé;Débit euros;Crédit euros;',
    '22/12/2026;"PAIEMENT PAR CARTE X1234 CARREFOUR 21/12";45,67;;',
    '05/12/2026;"VIR SEPA ACME SALAIRE";;2 450,00;',
    '03/12/2026;"PRLV SEPA EDF";"1 012,30";;',
  ].join('\n');
  const a = analyse(text, { currency: 'EUR' });

  it('maps libellé, débit and crédit', () => {
    expect(a.mapping).toEqual({ date: 0, description: 1, debit: 2, credit: 3 });
    expect(a.dateOrder).toBe('DMY');
    expect(a.dateOrderGuessed).toBe(false);
    expect(brief(a.rows)).toEqual([
      ['2026-12-22', 4567, 'expense'],
      ['2026-12-05', 245000, 'income'],
      ['2026-12-03', 101230, 'expense'],
    ]);
  });
});

describe('analyse: type column and CR/DR markers', () => {
  it('uses a DR/CR type column when amounts have no sign', () => {
    const a = analyse('Date,Description,Amount,DR/CR\n2026-12-01,Shop,12.00,DR\n2026-12-02,Salary,900.00,CR\n', {
      currency: 'USD',
    });
    expect(a.mapping).toMatchObject({ amount: 2, type: 3 });
    expect(a.askSign).toBe(false);
    expect(brief(a.rows)).toEqual([
      ['2026-12-01', 1200, 'expense'],
      ['2026-12-02', 90000, 'income'],
    ]);
  });

  it('uses a Debit/Credit type column', () => {
    const a = analyse('Date,Description,Amount,Type\n2026-12-01,Shop,12.00,Debit\n2026-12-02,Pay,9.00,Credit\n', {
      currency: 'USD',
    });
    expect(a.rows.map((r) => r.kind)).toEqual(['expense', 'income']);
  });

  it('uses trailing CR / DR on amounts', () => {
    const a = analyse('Date,Description,Amount\n01/12/2026,Shop,12.00 DR\n02/12/2026,Refund,3.00 CR\n', {
      currency: 'CAD',
    });
    expect(a.askSign).toBe(false);
    expect(brief(a.rows)).toEqual([
      ['2026-01-12', 1200, 'expense'],
      ['2026-02-12', 300, 'income'],
    ]);
    expect(a.dateOrderGuessed).toBe(true);
  });
});

describe('analyse: sign question', () => {
  const allPositive = 'Date,Description,Amount\n2026-12-01,Shop,12.00\n2026-12-02,Cafe,3.50\n';

  it('asks when every amount is positive, and defaults to negative = spending', () => {
    const a = analyse(allPositive, { currency: 'USD' });
    expect(a.askSign).toBe(true);
    expect(a.spendingSign).toBe('negative');
    expect(a.rows.map((r) => r.kind)).toEqual(['income', 'income']);
  });

  it('follows the answer and keeps asking (so the person can change it)', () => {
    const a = analyse(allPositive, { currency: 'USD', spendingSign: 'positive' });
    expect(a.askSign).toBe(true);
    expect(a.rows.map((r) => r.kind)).toEqual(['expense', 'expense']);
  });

  it('does not ask when everything is negative', () => {
    const a = analyse('Date,Description,Amount\n2026-12-01,Shop,-12.00\n', { currency: 'USD' });
    expect(a.askSign).toBe(false);
    expect(a.rows[0]?.kind).toBe('expense');
  });
});

describe('analyse: date order', () => {
  const ambiguous = 'Date,Description,Amount\n01/02/2026,Shop,-1.00\n03/04/2026,Shop,-2.00\n';

  it('guesses from the currency and lets the person flip it', () => {
    const us = analyse(ambiguous, { currency: 'USD' });
    expect(us.dateOrder).toBe('MDY');
    expect(us.dateOrderGuessed).toBe(true);
    expect(us.rows.map((r) => r.date)).toEqual(['2026-01-02', '2026-03-04']);
    const eu = analyse(ambiguous, { currency: 'EUR' });
    expect(eu.rows.map((r) => r.date)).toEqual(['2026-02-01', '2026-04-03']);
    const flipped = analyse(ambiguous, { currency: 'USD', dateOrder: 'DMY' });
    expect(flipped.dateOrder).toBe('DMY');
    expect(flipped.rows.map((r) => r.date)).toEqual(['2026-02-01', '2026-04-03']);
  });

  it('a day over 12 anywhere settles day-first even for USD', () => {
    const a = analyse(ambiguous + '25/04/2026,Shop,-3.00\n', { currency: 'USD' });
    expect(a.dateOrder).toBe('DMY');
    expect(a.dateOrderGuessed).toBe(false);
  });

  it('impossible dates are row errors, not imported', () => {
    const a = analyse('Date,Description,Amount\n2026-02-30,Shop,-1.00\n2026-02-28,Shop,-1.00\n,Shop,-1.00\n', {
      currency: 'USD',
    });
    expect(a.rows.map((r) => r.error)).toEqual(['“2026-02-30” isn’t a real date', undefined, 'No date']);
    expect(ok(a.rows)).toHaveLength(1);
  });

  it('reads month-name dates with commas inside quotes', () => {
    const a = analyse('Date,Description,Amount\n"Dec 22, 2026",Shop,-1.00\n"Nov 3, 2026",Cafe,-2.00\n', {
      currency: 'USD',
    });
    expect(a.rows.map((r) => r.date)).toEqual(['2026-12-22', '2026-11-03']);
  });
});

describe('analyse: hashes', () => {
  it('numbers identical lines so both can be imported, and repeats are stable', () => {
    const text = 'Date,Description,Amount\n2026-12-01,COFFEE,-3.00\n2026-12-01,Coffee ,-3.00\n2026-12-01,COFFEE,-4.00\n';
    const a = analyse(text, { currency: 'USD' });
    expect(a.rows.map((r) => r.hashBase)).toEqual([
      '2026-12-01|300|expense|coffee|0',
      '2026-12-01|300|expense|coffee|1',
      '2026-12-01|400|expense|coffee|0',
    ]);
    expect(analyse(text, { currency: 'USD' }).rows.map((r) => r.hashBase)).toEqual(a.rows.map((r) => r.hashBase));
  });

  it('does not count error rows as occurrences', () => {
    const a = analyse('Date,Description,Amount\n2026-12-01,X,-1.00\nbad,X,-1.00\n2026-12-01,X,-1.00\n', {
      currency: 'USD',
    });
    expect(a.rows.map((r) => r.hashBase)).toEqual(['2026-12-01|100|expense|x|0', null, '2026-12-01|100|expense|x|1']);
  });
});

describe('analyse: mapping', () => {
  const odd = 'When;What;How much\n2026-12-01;Shop;-1,00\n2026-12-02;Cafe;-2,50\n';

  it('finds columns from the data when the header names are unknown', () => {
    const a = analyse(odd, { currency: 'EUR' });
    expect(a.needsMapping).toBe(false);
    expect(a.mapping).toMatchObject({ date: 0, description: 1, amount: 2 });
    expect(a.rows.map((r) => r.amountCents)).toEqual([100, 250]);
  });

  it('asks for a mapping when it can’t tell', () => {
    const a = analyse('A,B,C\nx,y,z\np,q,r\n', { currency: 'USD' });
    expect(a.needsMapping).toBe(true);
    expect(a.rows).toEqual([]);
    expect(a.columns.map((c) => c.index)).toEqual([0, 1, 2]);
    // No header found, so the first line is data too.
    expect(a.headerLine).toBeNull();
    expect(a.columns[0]?.samples).toEqual(['A', 'x', 'p']);
    expect(a.errors).toEqual(['Couldn’t tell which columns are which.']);
  });

  it('uses a given mapping', () => {
    const text = 'Col1,Col2,Col3,Col4\nShop,ignored,2026-12-01,-5.00\n';
    const a = analyse(text, { currency: 'USD', mapping: { date: 2, description: 0, amount: 3 } });
    expect(a.needsMapping).toBe(false);
    expect(brief(a.rows)).toEqual([['2026-12-01', 500, 'expense']]);
  });

  it('refuses a mapping that doesn’t fit the file', () => {
    const text = 'Date,Description,Amount\n2026-12-01,Shop,-5.00\n';
    for (const mapping of [
      { date: 0, description: 1, amount: 9 },
      { date: 0, description: 0, amount: 2 },
    ]) {
      const a = analyse(text, { currency: 'USD', mapping });
      expect(a.needsMapping).toBe(true);
      expect(a.rows).toEqual([]);
    }
  });

  it('the signature is the same for the same bank’s next file', () => {
    const one = analyse(CHASE_CHECKING, { currency: 'USD' });
    const two = analyse(CHASE_CHECKING.replace(/12\/19\/2026/g, '01/19/2027'), { currency: 'USD' });
    expect(two.signature).toBe(one.signature);
  });
});

describe('analyse: nasty input', () => {
  it('empty file', () => {
    for (const text of ['', '\uFEFF', '\n\n\r\n', ' , , \n']) {
      const a = analyse(text, { currency: 'USD' });
      expect(a.rows).toEqual([]);
      expect(a.errors).toEqual(['The file is empty.']);
    }
  });

  it('only a header', () => {
    const a = analyse('Date,Description,Amount\r\n', { currency: 'USD' });
    expect(a.rows).toEqual([]);
    expect(a.errors).toEqual(['The file has no transactions.']);
    expect(a.signature).toBe('date|description|amount');
  });

  it('ragged rows: short rows are row errors, extra cells ignored', () => {
    const a = analyse('Date,Description,Amount\n2026-12-01,Shop\n2026-12-02,Cafe,-2.00,extra,more\n', {
      currency: 'USD',
    });
    expect(a.rows.map((r) => [r.error, r.amountCents])).toEqual([
      ['No amount', null],
      [undefined, 200],
    ]);
  });

  it('unterminated quote: reads up to it and says so', () => {
    const a = analyse('Date,Description,Amount\n2026-12-01,Shop,-1.00\n2026-12-02,"Broken,-2.00\n2026-12-03,Cafe,-3.00\n', {
      currency: 'USD',
    });
    expect(a.rows).toHaveLength(1);
    expect(a.errors).toEqual(['Line 3 opens a quote that never closes, so the file was read only up to there.']);
  });

  it('bad amounts and amounts over the limit are row errors', () => {
    const a = analyse(
      'Date,Description,Amount\n2026-12-01,A,abc\n2026-12-01,B,-100000.01\n2026-12-01,C,-100000.00\n2026-12-01,D,0.00\n',
      { currency: 'USD' },
    );
    expect(a.rows.map((r) => r.error)).toEqual([
      '“abc” isn’t an amount',
      'The amount is over 100,000.00',
      undefined,
      'The amount is zero',
    ]);
    expect(a.rows[2]?.amountCents).toBe(MAX_CENTS);
  });

  it('formula-looking descriptions are kept as text, untouched', () => {
    const a = analyse('Date,Description,Amount\n2026-12-01,"=HYPERLINK(""http://x"",""y"")",-1.00\n2026-12-02,@SUM(A1),-2.00\n', {
      currency: 'USD',
    });
    expect(a.rows.map((r) => r.description)).toEqual(['=HYPERLINK("http://x","y")', '@SUM(A1)']);
    expect(a.rows.map((r) => r.amountCents)).toEqual([100, 200]);
  });

  it('HTML in descriptions is returned as plain text (the view escapes it)', () => {
    const a = analyse('Date,Description,Amount\n2026-12-01,<script>alert(1)</script>,-1.00\n', { currency: 'USD' });
    expect(a.rows[0]?.description).toBe('<script>alert(1)</script>');
  });

  it('emoji and long descriptions', () => {
    const long = '🍕'.repeat(300);
    const a = analyse(`Date,Description,Amount\n2026-12-01,Pizza 🍕 night,-12.00\n2026-12-02,${long},-1.00\n`, {
      currency: 'USD',
    });
    expect(a.rows[0]?.description).toBe('Pizza 🍕 night');
    expect(a.rows[0]?.merchantKey).toBe('pizza night');
    expect(Array.from(a.rows[1]?.description ?? '')).toHaveLength(200);
  });

  it('multi-line quoted descriptions become one line', () => {
    const a = analyse('Date,Description,Amount\r\n2026-12-01,"Line one\r\nLine two",-1.00\r\n2026-12-02,Next,-2.00\r\n', {
      currency: 'USD',
    });
    expect(a.rows.map((r) => [r.rowNo, r.description])).toEqual([
      [2, 'Line one Line two'],
      [4, 'Next'],
    ]);
  });

  it('5000 rows is fine', () => {
    const body = Array.from({ length: MAX_IMPORT_ROWS }, (_, i) => `2026-12-01,Shop ${i},-1.00`).join('\n');
    const a = analyse(`Date,Description,Amount\n${body}\n`, { currency: 'USD' });
    expect(a.errors).toEqual([]);
    expect(a.rows).toHaveLength(MAX_IMPORT_ROWS);
  });

  it('10,000 rows is refused', () => {
    const body = Array.from({ length: 10_000 }, (_, i) => `2026-12-01,Shop ${i},-1.00`).join('\n');
    const started = Date.now();
    const a = analyse(`Date,Description,Amount\n${body}\n`, { currency: 'USD' });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(a.rows).toEqual([]);
    expect(a.errors).toEqual(['The file has 10000 rows; 5000 at most. Export a shorter date range.']);
  });

  it('a very wide line stays fast', () => {
    const started = Date.now();
    const a = analyse(`Date,Description,Amount${',x'.repeat(500_000)}\n2026-12-01,Shop,-1.00\n`, { currency: 'USD' });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(a.columns.length).toBeLessThanOrEqual(200);
    expect(brief(a.rows)).toEqual([['2026-12-01', 100, 'expense']]);
  });

  it('refuses text over the size limit before parsing', () => {
    const a = analyse('x'.repeat(3_000_001), { currency: 'USD' });
    expect(a.errors).toEqual(['The file is too big (2 MB at most).']);
  });

  it('a file that is not a CSV at all', () => {
    const a = analyse('%PDF-1.7\n\u0000\u0001binary junk\n', { currency: 'USD' });
    expect(a.rows).toEqual([]);
    expect(a.needsMapping).toBe(true);
  });

  it('is pure: same input, same output', () => {
    expect(analyse(CHASE_CHECKING, { currency: 'USD' })).toEqual(analyse(CHASE_CHECKING, { currency: 'USD' }));
  });
});

describe('findHeader', () => {
  it('ignores a two-cell preamble line that mentions a date', () => {
    const rows = parseCsvText('Statement date,12/22/2026\nDate,Description,Amount\n2026-12-01,Shop,-1.00\n').rows;
    expect(findHeader(rows)).toBe(1);
  });
  it('accepts a header followed by date rows even without a money name', () => {
    const rows = parseCsvText('Date,Payee,Value€\n2026-12-01,Shop,-1.00\n').rows;
    expect(findHeader(rows)).toBe(0);
  });
});

describe('review fixes', () => {
  it('long crafted cells are read in linear time (no regex blow-up)', () => {
    const n = 80_000;
    const head = 'Date,Description,Amount\n2024-01-02,Coffee,-4.50\n';
    for (const line of [`2024-01-03,Tea,${'1'.repeat(n)}x`, `a${' '.repeat(n)}a,Tea,-1.00`, `2024-01-03,${'x '.repeat(n)},-1.00`]) {
      const t0 = performance.now();
      const a = analyse(`${head}${line}\n`, { currency: 'USD' });
      expect(performance.now() - t0).toBeLessThan(250);
      expect(a.rows.length).toBe(2);
    }
    expect(parseAmountCell('1'.repeat(n))).toBeNull();
    expect(parseDateCell(`2026-12-01${' '.repeat(n)}`, 'MDY')).toBeNull();
    // real cells still read
    expect(parseAmountCell('-$1,234,567.89 CAD')?.cents).toBe(-123456789);
    expect(parseDateCell('2026-12-22T10:00:00.000+01:00', 'MDY')).toBe('2026-12-22');
    expect(cleanDescription(`${'ab'.repeat(5000)}`)).toHaveLength(200);
  });

  it('matchRule: whole words only', () => {
    const rules = [{ pattern: 'rent', categoryId: 1 }, { pattern: 'shell', categoryId: 2 }, { pattern: 'tim hortons', categoryId: 3 }];
    expect(matchRule('current energy co', rules)).toBeNull();
    expect(matchRule('parent teacher assoc', rules)).toBeNull();
    expect(matchRule('shellfish shack', rules)).toBeNull();
    expect(matchRule('rent december', rules)?.categoryId).toBe(1);
    expect(matchRule('monthly rent', rules)?.categoryId).toBe(1);
    expect(matchRule('shell', rules)?.categoryId).toBe(2);
    expect(matchRule('cafe tim hortons downtown', rules)?.categoryId).toBe(3);
  });

  it('findHeader: a dated amount in the preamble doesn’t stop the search for the header', () => {
    const rows = parseCsvText('Opening balance,12/01/2026,"$1,234.56"\nDate,Description,Amount\n12/02/2026,Shop,-1.00\n').rows;
    expect(findHeader(rows)).toBe(1);
    // a file without a header still has none
    expect(findHeader(parseCsvText('12/02/2026,Shop,-1.00\n12/03/2026,Cafe,-2.00\n').rows)).toBeNull();
  });

  it('headerless debit / credit / balance columns', () => {
    const a = analyse('12/20/2026,TIM HORTONS #123,3.45,,1000.00\n12/19/2026,PAYROLL,,2000.00,3000.00\n12/18/2026,LOBLAWS,50.00,,1003.45\n', { currency: 'CAD' });
    expect(a.mapping).toEqual({ date: 0, description: 1, debit: 2, credit: 3 });
    expect(brief(a.rows)).toEqual([['2026-12-20', 345, 'expense'], ['2026-12-19', 200000, 'income'], ['2026-12-18', 5000, 'expense']]);
    // a signed amount column next to an empty one is not a pair
    const b = analyse('12/20/2026,SHOP,-3.45,\n12/19/2026,PAY,20.00,\n', { currency: 'USD' });
    expect(b.mapping).toMatchObject({ amount: 2 });
  });

  it('headerless amount next to a mostly empty fee column is not a debit / credit pair', () => {
    const fee = [
      '12/01/2026,Shop,45.20,',
      '12/02/2026,Wire,100.00,15.00',
      '12/03/2026,Coffee,4.50,',
      '12/04/2026,Gas,30.00,',
      '12/05/2026,Gas,31.00,',
      '12/06/2026,Gas,32.00,',
    ].join('\n');
    const a = analyse(fee, { currency: 'USD' });
    expect(a.mapping).toMatchObject({ date: 0, description: 1, amount: 2 });
    expect(a.mapping?.debit).toBeUndefined();
    expect(a.mapping?.credit).toBeUndefined();
    expect(a.askSign).toBe(true);
    expect(a.rows.every((r) => !r.error)).toBe(true);
    expect(a.rows.map((r) => r.amountCents)).toEqual([4520, 10000, 450, 3000, 3100, 3200]);
  });

  it('status column: void lines are errors, pending lines are marked', () => {
    const a = analyse([
      'Date,Description,Amount,Status',
      '2026-12-01,Cafe,-4.00,Cleared',
      '2026-12-02,Shop,-5.00,Declined',
      '2026-12-03,Uber,-9.00,Pending',
    ].join('\n'), { currency: 'USD' });
    expect(a.rows.map((r) => [r.description, r.error ?? null, r.pending ?? false])).toEqual([
      ['Cafe', null, false],
      ['Shop', 'The bank marked this line as reverted, declined or cancelled', false],
      ['Uber', null, true],
    ]);
  });
});
