import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createRepo, type ImportRowRecord } from '../src/db/repo.js';
import { learnedRules } from '../src/routes/import.js';
import { addUser, makeApp, PASSWORD, signInAs, USERNAME } from './helpers.js';

// ---- real-looking bank exports ----

const CHASE = [
  'Details,Posting Date,Description,Amount,Type,Balance,Check or Slip #',
  'DEBIT,12/19/2026,"STARBUCKS STORE 12345 SEATTLE WA          12/18",-5.75,DEBIT_CARD,1234.25,,',
  'CREDIT,12/15/2026,"ACME CORP        PAYROLL                    PPD ID: 1234567890",2500.00,ACH_CREDIT,1240.00,,',
  'DEBIT,12/14/2026,"Online Transfer to SAV ...4455 transaction#: 1234567 12/14",-200.00,ACCT_XFER,-1260.00,,',
  'DEBIT,12/02/2026,"COMCAST CABLE COMM      800-COMCAST  CO            12/01",-89.99,DEBIT_CARD,-1060.00,,',
  'CHECK,12/01/2026,"CHECK 1042",-1200.00,CHECK_PAID,-970.01,1042,',
  '',
].join('\r\n');

const BOFA = [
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

const WELLS = [
  '"12/22/2026","-45.67","*","","PURCHASE AUTHORIZED ON 12/20 SAFEWAY #1234 SEATTLE WA S386354123456789 CARD 1234"',
  '"12/21/2026","1500.00","*","","ACME INC DIRECT DEP 122126 XXXXX1234"',
  '"12/20/2026","-120.00","*","1043","CHECK # 1043"',
  '"12/05/2026","-45.67","*","","PURCHASE AUTHORIZED ON 12/03 SAFEWAY #1234 SEATTLE WA S386354123400000 CARD 1234"',
].join('\r\n');

const CAPITAL_ONE = [
  'Transaction Date,Posted Date,Card No.,Description,Category,Debit,Credit',
  '2026-12-20,2026-12-21,1234,STARBUCKS STORE 00123,Dining,4.50,',
  '2026-12-19,2026-12-19,1234,CAPITAL ONE MOBILE PYMT,Payment/Credit,,250.00',
  '2026-12-18,2026-12-19,1234,AMAZON.COM,Merchandise,"1,020.00",',
  '2026-12-17,2026-12-18,1234,REFUND STORE,Merchandise,,12.00',
].join('\n');

const RBC = [
  '"Account Type","Account Number","Transaction Date","Cheque Number","Description 1","Description 2","CAD$","USD$"',
  'Chequing,01234-5678901,12/22/2026,,"PAYROLL DEPOSIT","ACME CORP",2500.00,,',
  'Chequing,01234-5678901,12/20/2026,,"Interac purchase - 1234","TIM HORTONS #44",-3.45,,',
  'Chequing,01234-5678901,12/1/2026,,"Online Banking transfer - 1234","WWW TRF DDA",-500.00,,',
].join('\n');

const GERMAN = '\uFEFF' + [
  '"Kontonummer:";"DE12 3456 7890 1234 5678 90";',
  '"Zeitraum:";"01.12.2026 - 22.12.2026";',
  '"Kontostand vom 22.12.2026:";"1.234,56 EUR";',
  '',
  '"Buchungstag";"Wertstellung";"Buchungstext";"Auftraggeber / Begünstigter";"Verwendungszweck";"Kontonummer";"BLZ";"Betrag (EUR)";"Gläubiger-ID";"Mandatsreferenz";"Kundenreferenz";',
  '"22.12.2026";"22.12.2026";"Lastschrift";"REWE Markt GmbH";"REWE SAGT DANKE 12345";"DE11";"";"-45,67";"";"";"";',
  '"15.12.2026";"15.12.2026";"Gutschrift";"ACME GmbH";"Gehalt Dezember";"DE22";"";"3.250,00";"";"";"";',
  '"01.12.2026";"01.12.2026";"Dauerauftrag";"Vermieter";"Miete Dezember";"DE33";"";"-1.100,00";"";"";"";',
].join('\r\n');

// 2026-12-22 15:00 UTC
const START = Date.UTC(2026, 11, 22, 15);

async function setup(currency: string | null = null) {
  const clock = { now: START };
  const app = makeApp({}, undefined, () => clock.now);
  if (currency) app.db.prepare('UPDATE users SET currency = ? WHERE id = ?').run(currency, app.userId);
  const s = await signInAs(app, USERNAME, PASSWORD);
  const repo = createRepo(s.db, s.userId);
  const cat = (name: string) => repo.listCategories({ includeArchived: true }).find((c) => c.name === name)!;
  const idOf = (res: request.Response): number => {
    const m = /^\/import\/(\d+)$/.exec(String(res.headers['location']));
    if (!m) throw new Error(`no batch in ${res.status} ${String(res.headers['location'])}: ${res.text.slice(0, 300)}`);
    return Number(m[1]);
  };
  const upload = async (csv: string, fileName = 'bank.csv'): Promise<number> => {
    const res = await s.post('/import', { csv, fileName });
    expect(res.status, res.text.slice(0, 500)).toBe(303);
    return idOf(res);
  };
  const rows = (id: number): ImportRowRecord[] => repo.importRows(id);
  /** What the preview form sends: a tick per included row and every row's category. */
  const form = (id: number, change: Record<number, { include?: boolean; categoryId?: number | null }> = {}): Record<string, string> => {
    const body: Record<string, string> = {};
    for (const r of rows(id)) {
      if (r.flag === 'error') continue;
      const c = change[r.rowNo] ?? {};
      if (c.include ?? r.include) body[`i${r.rowNo}`] = '1';
      const categoryId = c.categoryId === undefined ? r.categoryId : c.categoryId;
      body[`c${r.rowNo}`] = categoryId === null ? '' : String(categoryId);
    }
    return body;
  };
  /** The form with a category filled in for every included row that has none. */
  const filled = (id: number, change: Record<number, { include?: boolean; categoryId?: number | null }> = {}): Record<string, string> => {
    const body = form(id, change);
    for (const r of rows(id)) {
      if (body[`i${r.rowNo}`] && body[`c${r.rowNo}`] === '') {
        body[`c${r.rowNo}`] = String(cat(r.kind === 'income' ? 'Other income' : 'Other').id);
      }
    }
    return body;
  };
  const entries = () => s.db.prepare(
    `SELECT e.date, e.amount_cents AS cents, e.kind, c.name AS category, e.note, e.import_hash AS hash, e.recurring_id AS rid, e.account_id AS aid
     FROM entries e JOIN categories c ON c.id = e.category_id WHERE e.user_id = ? ORDER BY e.date, e.id`,
  ).all(s.userId) as Array<{ date: string; cents: number; kind: string; category: string; note: string; hash: string | null; rid: number | null; aid: number | null }>;
  const confirm = (id: number, body: Record<string, string>) => s.post(`/import/${id}/confirm`, body);
  return { ...s, clock, repo, cat, upload, rows, form, filled, entries, confirm, idOf };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** Upload, check the preview renders, import everything that's ticked; returns the batch id. */
async function importAll(t: Setup, csv: string): Promise<number> {
  const id = await t.upload(csv);
  const page = await t.get(`/import/${id}`);
  expect(page.status).toBe(200);
  expect(page.text).toContain('Check the import');
  const res = await t.confirm(id, t.filled(id));
  expect(res.status, res.text.slice(0, 800)).toBe(303);
  expect(res.headers['location']).toBe(`/import/${id}?done=1`);
  return id;
}

const brief = (list: Array<{ date: string; cents: number; kind: string }>) => list.map((e) => [e.date, e.cents, e.kind]);

describe('import: the pages', () => {
  it('More links to the import page; the upload page has the file picker and a paste box', async () => {
    const t = await setup();
    expect((await t.get('/more')).text).toContain('href="/import"');
    const page = await t.get('/import');
    expect(page.status).toBe(200);
    expect(page.text).toContain('data-import-file');
    expect(page.text).toContain('name="csv"');
    expect(page.text).toContain('data-max-bytes="2097152"');
    // without JavaScript the picker can't send a file: it starts hidden, the paste box open (app.js swaps them)
    expect(page.text).toContain('<div hidden data-import-picker>');
    expect(page.text).toContain('<details class="imp-paste" open data-import-paste>');
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.headers['content-security-policy']).toContain("script-src 'self'");
    expect(page.text).not.toMatch(/<script>|\sstyle=|\son[a-z]+=/i);
  });

  it('needs a sign-in', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/import');
    expect(res.status).toBe(302);
    expect(res.headers['location']).toBe('/login');
  });
});

describe('import: full flow per bank', () => {
  it('Chase checking: preview, flags, categories, then one entry per ticked row', async () => {
    const t = await setup();
    const id = await t.upload(CHASE, 'Chase1234_Activity_20261222.CSV');
    const page = await t.get(`/import/${id}`);
    expect(page.text).toContain('Chase1234_Activity_20261222.CSV');
    expect(page.text).toContain('STARBUCKS STORE 12345 SEATTLE WA 12/18');
    const rows = t.rows(id);
    expect(rows.map((r) => [r.date, r.amountCents, r.kind, r.flag, r.include])).toEqual([
      ['2026-12-19', 575, 'expense', null, true],
      ['2026-12-15', 250000, 'income', null, true],
      ['2026-12-14', 20000, 'expense', 'transfer', false],
      ['2026-12-02', 8999, 'expense', null, true],
      ['2026-12-01', 120000, 'expense', null, true],
    ]);
    // payroll → Salary; nothing known about the rest yet
    expect(rows[1]?.categoryId).toBe(t.cat('Salary').id);
    expect(rows[0]?.categoryId).toBeNull();
    // 4 ticked, 3 of them without a category
    expect(page.text).toMatch(/data-imp-count>4</);
    expect(page.text).toMatch(/data-imp-need>3</);
    expect(page.text).toContain('Import 4 entries');
    expect(page.text).toContain('Looks like a transfer');

    const res = await t.confirm(id, t.filled(id, { [rows[0]!.rowNo]: { categoryId: t.cat('Eating out').id } }));
    expect(res.status).toBe(303);
    const made = t.entries();
    expect(brief(made)).toEqual([
      ['2026-12-01', 120000, 'expense'],
      ['2026-12-02', 8999, 'expense'],
      ['2026-12-15', 250000, 'income'],
      ['2026-12-19', 575, 'expense'],
    ]);
    expect(made.map((e) => e.category)).toEqual(['Other', 'Other', 'Salary', 'Eating out']);
    expect(made[3]?.note).toBe('STARBUCKS STORE 12345 SEATTLE WA 12/18');
    expect(made.every((e) => e.hash !== null && /^[0-9a-f]{64}$/.test(e.hash) && e.rid === null && e.aid === null)).toBe(true);

    const done = await t.get(`/import/${id}?done=1`);
    expect(done.status).toBe(200);
    expect(done.text).toContain('Imported 4 entries');
    expect(done.text).toContain('class="toast-msg"');
    expect((await t.get(`/import/${id}`)).text).not.toContain('class="toast-msg"');
    // the file's text is gone once imported
    expect(t.repo.getImportBatch(id)).toMatchObject({ status: 'done', source: null });
  });

  it('Bank of America: skips the summary preamble and the balance line', async () => {
    const t = await setup();
    await importAll(t, BOFA);
    expect(brief(t.entries())).toEqual([
      ['2026-11-03', 250000, 'income'],
      ['2026-11-05', 120143, 'expense'],
    ]); // the "ONLINE PMT" card payment is a transfer: left out
    expect(t.entries()[0]?.category).toBe('Salary');
  });

  it('Wells Fargo: no header row', async () => {
    const t = await setup();
    await importAll(t, WELLS);
    expect(brief(t.entries())).toEqual([
      ['2026-12-05', 4567, 'expense'],
      ['2026-12-20', 12000, 'expense'],
      ['2026-12-21', 150000, 'income'],
      ['2026-12-22', 4567, 'expense'],
    ]);
  });

  it('Capital One: debit and credit columns', async () => {
    const t = await setup();
    await importAll(t, CAPITAL_ONE);
    expect(brief(t.entries())).toEqual([
      ['2026-12-17', 1200, 'income'],
      ['2026-12-18', 102000, 'expense'],
      ['2026-12-19', 25000, 'income'],
      ['2026-12-20', 450, 'expense'],
    ]);
  });

  it('RBC (Canada): CAD column, two description columns', async () => {
    const t = await setup('CAD');
    const id = await importAll(t, RBC);
    expect(brief(t.entries())).toEqual([
      ['2026-12-20', 345, 'expense'],
      ['2026-12-22', 250000, 'income'],
    ]); // the online banking transfer is left out
    expect(t.entries()[0]?.note).toBe('Interac purchase - 1234 TIM HORTONS #44');
    expect(t.entries()[1]?.category).toBe('Salary');
    expect((await t.get(`/import/${id}`)).text).toContain('Imported 2 entries');
  });

  it('German bank (EUR): semicolons, decimal commas, DD.MM.YYYY, account preamble', async () => {
    const t = await setup('EUR');
    const id = await t.upload(GERMAN);
    expect((await t.get(`/import/${id}`)).text).toContain('€45.67');
    await t.confirm(id, t.filled(id)).expect(303);
    expect(brief(t.entries())).toEqual([
      ['2026-12-01', 110000, 'expense'],
      ['2026-12-15', 325000, 'income'],
      ['2026-12-22', 4567, 'expense'],
    ]);
    expect(t.entries().map((e) => e.note)).toEqual(['Vermieter', 'ACME GmbH', 'REWE Markt GmbH']);
  });
});

describe('import: flags', () => {
  it('the same file again: every line is already imported and unticked', async () => {
    const t = await setup();
    await importAll(t, CHASE);
    const before = t.entries().length;
    const id = await t.upload(CHASE);
    const rows = t.rows(id);
    expect(rows.filter((r) => r.flag !== 'transfer').every((r) => r.flag === 'already_imported' && !r.include)).toBe(true);
    // the transfer was never imported, so it's still just a transfer
    expect(rows.find((r) => r.amountCents === 20000)?.flag).toBe('transfer');
    expect((await t.get(`/import/${id}`)).text).toContain('Already imported');
    const res = await t.confirm(id, t.form(id));
    expect(res.status).toBe(400);
    expect(res.text).toContain('Tick at least one line');
    expect(t.entries()).toHaveLength(before);
  });

  it('a newer export overlapping the last one: only the new lines are ticked', async () => {
    const t = await setup();
    await importAll(t, CHASE);
    const newer = CHASE.replace('Check or Slip #\r\n', 'Check or Slip #\r\nDEBIT,12/21/2026,"SHELL OIL 57444",-40.00,DEBIT_CARD,1194.25,,\r\n');
    const id = await t.upload(newer);
    expect(t.rows(id).filter((r) => r.include).map((r) => r.description)).toEqual(['SHELL OIL 57444']);
  });

  it('ticking an already-imported line enters it again (the first copy keeps the hash)', async () => {
    const t = await setup();
    await importAll(t, 'Date,Description,Amount\n2026-12-01,COFFEE,-3.00\n');
    const id = await t.upload('Date,Description,Amount\n2026-12-01,COFFEE,-3.00\n');
    const [row] = t.rows(id);
    expect(row?.flag).toBe('already_imported');
    await t.confirm(id, t.filled(id, { [row!.rowNo]: { include: true } })).expect(303);
    const made = t.entries();
    expect(made).toHaveLength(2);
    expect(made.filter((e) => e.hash !== null)).toHaveLength(1);
  });

  it('an entry typed by hand (same type and amount within 3 days) makes the line a likely duplicate', async () => {
    const t = await setup();
    t.repo.createEntry({ date: '2026-12-17', amountCents: 575, categoryId: t.cat('Eating out').id, note: 'coffee' });
    t.repo.createEntry({ date: '2026-11-25', amountCents: 8999, categoryId: t.cat('Utilities').id, note: 'too early' });
    t.repo.createEntry({ date: '2026-12-15', amountCents: 250000, categoryId: t.cat('Groceries').id, note: 'other kind' });
    const id = await t.upload(CHASE);
    const flags = Object.fromEntries(t.rows(id).map((r) => [r.amountCents, r.flag]));
    expect(flags).toEqual({ 575: 'duplicate', 250000: null, 20000: 'transfer', 8999: null, 120000: null });
    expect(t.rows(id).find((r) => r.amountCents === 575)?.include).toBe(false);
    expect((await t.get(`/import/${id}`)).text).toContain('Looks like an entry you have');
  });

  it('duplicates are one to one: one hand entry matches one line only', async () => {
    const t = await setup();
    t.repo.createEntry({ date: '2026-12-02', amountCents: 300, categoryId: t.cat('Eating out').id, note: 'coffee' });
    const id = await t.upload('Date,Description,Amount\n2026-12-01,COFFEE,-3.00\n2026-12-02,COFFEE,-3.00\n2026-12-03,COFFEE,-3.00\n');
    const flagged = t.rows(id).filter((r) => r.flag === 'duplicate');
    expect(flagged.map((r) => r.date)).toEqual(['2026-12-02']); // the closest date
  });

  it('lines from this file imported before are not also counted as duplicates of other lines', async () => {
    const t = await setup();
    await importAll(t, 'Date,Description,Amount\n2026-12-01,COFFEE,-3.00\n');
    const id = await t.upload('Date,Description,Amount\n2026-12-01,COFFEE,-3.00\n2026-12-02,TEA HOUSE,-3.00\n');
    expect(t.rows(id).map((r) => r.flag)).toEqual([null, 'already_imported']);
  });

  it('lines that can’t be read are listed, never imported', async () => {
    const t = await setup();
    const id = await t.upload('Date,Description,Amount\n2026-02-30,Bad day,-1.00\n2026-02-28,Good day,-1.00\n,No date,-2.00\n');
    const page = await t.get(`/import/${id}`);
    expect(page.text).toContain('2 lines couldn\'t be read');
    expect(page.text).toContain('isn’t a real date');
    expect(page.text).not.toContain('name="i2"');
    // a forged tick for an error row is ignored (no such field is read)
    await t.confirm(id, { ...t.filled(id), i2: '1', c2: String(t.cat('Other').id) }).expect(303);
    expect(t.entries().map((e) => e.note)).toEqual(['Good day']);
  });
});

describe('import: categories and learning', () => {
  it('a changed category is learned as a rule and picked for that shop next time', async () => {
    const t = await setup();
    const id = await t.upload(CHASE);
    const star = t.rows(id).find((r) => r.amountCents === 575)!;
    await t.confirm(id, t.filled(id, { [star.rowNo]: { categoryId: t.cat('Eating out').id } })).expect(303);
    const rules = t.db.prepare('SELECT pattern, category_id AS c FROM category_rules WHERE user_id = ? ORDER BY pattern').all(t.userId);
    expect(rules).toContainEqual({ pattern: 'starbucks store seattle wa', c: t.cat('Eating out').id });
    // the Salary row kept the app's pick: no rule for it
    expect(rules.some((r) => (r as { pattern: string }).pattern.includes('payroll'))).toBe(false);

    const next = await t.upload('Date,Description,Amount\n2026-12-21,STARBUCKS STORE 99999 SEATTLE WA 12/20,-6.10\n');
    expect(t.rows(next)[0]?.categoryId).toBe(t.cat('Eating out').id);
  });

  it('a rule matches when the merchant contains its pattern, the longest pattern winning', async () => {
    const t = await setup();
    const ins = t.db.prepare('INSERT INTO category_rules (user_id, pattern, category_id) VALUES (?, ?, ?)');
    ins.run(t.userId, 'amazon', t.cat('Shopping').id);
    ins.run(t.userId, 'amazon fresh', t.cat('Groceries').id);
    const id = await t.upload('Date,Description,Amount\n2026-12-01,AMAZON FRESH ORDER,-30.00\n2026-12-02,AMAZON MKTPL,-5.00\n');
    expect(t.rows(id).map((r) => r.categoryId)).toEqual([t.cat('Shopping').id, t.cat('Groceries').id]);
  });

  it('no rule: the category last used with that merchant as a note', async () => {
    const t = await setup();
    t.repo.createEntry({ date: '2026-10-01', amountCents: 999, categoryId: t.cat('Shopping').id, note: 'Corner Shop' });
    t.repo.createEntry({ date: '2026-11-01', amountCents: 999, categoryId: t.cat('Groceries').id, note: 'CORNER SHOP #12' });
    const id = await t.upload('Date,Description,Amount\n2026-12-01,Corner Shop 0042,-12.00\n');
    expect(t.rows(id)[0]?.categoryId).toBe(t.cat('Groceries').id); // the most recent use
  });

  it('order: rule → past note → salary keywords; only active categories of the right type', async () => {
    const t = await setup();
    t.repo.createEntry({ date: '2026-11-01', amountCents: 999, categoryId: t.cat('Shopping').id, note: 'Corner Shop' });
    t.db.prepare('INSERT INTO category_rules (user_id, pattern, category_id) VALUES (?, ?, ?)').run(t.userId, 'corner shop', t.cat('Health').id);
    // a rule for an income category never applies to spending; a hidden category's rule is ignored
    t.db.prepare('INSERT INTO category_rules (user_id, pattern, category_id) VALUES (?, ?, ?)').run(t.userId, 'payroll', t.cat('Other income').id);
    t.repo.createCategory({ name: 'Old', kind: 'expense', color: '#123456' });
    t.db.prepare('INSERT INTO category_rules (user_id, pattern, category_id) VALUES (?, ?, ?)').run(t.userId, 'bakery', t.cat('Old').id);
    t.repo.setArchived(t.cat('Old').id, true);
    const id = await t.upload('Date,Description,Amount\n2026-12-01,Corner Shop,-12.00\n2026-12-02,ACME PAYROLL,900.00\n2026-12-03,PAYROLL REFUND,-5.00\n2026-12-04,BAKERY,-4.00\n2026-12-05,DIRECT DEPOSIT ACME,100.00\n');
    const byDesc = Object.fromEntries(t.rows(id).map((r) => [r.description, r.categoryId]));
    expect(byDesc).toEqual({
      'Corner Shop': t.cat('Health').id,
      'ACME PAYROLL': t.cat('Other income').id,
      'PAYROLL REFUND': null,
      BAKERY: null,
      'DIRECT DEPOSIT ACME': t.cat('Salary').id,
    });
  });

  it('learnedRules: changed, ticked rows only; latest date wins per merchant', () => {
    const row = (over: Partial<ImportRowRecord>): ImportRowRecord => ({
      rowNo: 1, date: '2026-12-01', amountCents: 100, kind: 'expense', description: 'SHOP 12', categoryId: 5, suggestedId: null,
      include: true, flag: null, error: null, hash: 'h', ...over,
    });
    expect(learnedRules([
      row({}),
      row({ rowNo: 2, date: '2026-12-03', categoryId: 6 }),
      row({ rowNo: 3, date: '2026-12-02', categoryId: 7 }),
      row({ rowNo: 4, description: 'KEPT', categoryId: 3, suggestedId: 3 }),
      row({ rowNo: 5, description: 'UNTICKED', include: false }),
      row({ rowNo: 6, description: '1234 5678', categoryId: 2 }),
    ])).toEqual([{ pattern: 'shop', categoryId: 6 }]);
  });
});

describe('import: columns, date order, sign, saved bank profile', () => {
  const NO_DECIMALS = 'Date,Payee,Sum\n2026-12-01,Corner Shop,5\n2026-12-02,Cafe Luna,12\n';

  it('asks for the columns when it can’t tell, then remembers them (and the sign) for that bank', async () => {
    const t = await setup();
    const id = await t.upload(NO_DECIMALS);
    const page = await t.get(`/import/${id}`);
    expect(page.text).toContain('Pick the columns');
    expect(page.text).toContain('Column 3: Sum');
    expect(t.rows(id)).toEqual([]);

    // bad mappings
    const bads: Array<Record<string, string>> = [
      { date: '', description: '1', amount: '2' },
      { date: '0', description: '1', amount: '2', debit: '2' },
      { date: '0', description: '1' },
      { date: '0', description: '0', amount: '2' },
      { date: '0', description: '1', amount: '9' },
      { date: 'x', description: '1', amount: '2' },
    ];
    for (const bad of bads) {
      const res = await t.post(`/import/${id}/columns`, bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    await t.post(`/import/${id}/columns`, { date: '0', description: '1', amount: '2', description2: '', debit: '', credit: '', type: '' }).expect(303);
    const preview = await t.get(`/import/${id}`);
    expect(preview.text).toContain('Every amount in this file is positive');
    expect(t.rows(id).map((r) => r.kind)).toEqual(['income', 'income']);

    // spending shows as positive; the category picked so far survives the re-read
    const shop = t.rows(id).find((r) => r.description === 'Corner Shop')!;
    await t.post(`/import/${id}/options`, { ...t.form(id, { [shop.rowNo]: { categoryId: t.cat('Other income').id } }), spendingSign: 'positive' }).expect(303);
    expect(t.rows(id).map((r) => [r.kind, r.amountCents])).toEqual([['expense', 1200], ['expense', 500]]);
    expect(t.rows(id).find((r) => r.description === 'Corner Shop')?.categoryId).toBeNull(); // income category: dropped (type changed)

    await t.confirm(id, t.filled(id, { [shop.rowNo]: { categoryId: t.cat('Groceries').id } })).expect(303);
    const profile = t.db.prepare('SELECT signature, mapping FROM import_profiles WHERE user_id = ?').get(t.userId) as { signature: string; mapping: string };
    expect(profile.signature).toBe('date|payee|sum');
    expect(JSON.parse(profile.mapping)).toEqual({ mapping: { date: 0, description: 1, amount: 2 }, spendingSign: 'positive' });

    // the same bank's next file: straight to the preview, read the same way, shop remembered
    const next = await t.upload('Date,Payee,Sum\n2026-12-10,Corner Shop,7\n');
    expect((await t.get(`/import/${next}`)).text).toContain('Check the import');
    expect(t.rows(next).map((r) => [r.kind, r.amountCents, r.categoryId])).toEqual([['expense', 700, t.cat('Groceries').id]]);
  });

  it('a broken saved profile is ignored, not trusted', async () => {
    const t = await setup();
    t.db.prepare("INSERT INTO import_profiles (user_id, signature, mapping) VALUES (?, 'date|description|amount', ?)")
      .run(t.userId, JSON.stringify({ mapping: { date: 0, description: 0, amount: 99 } }));
    const id = await t.upload('Date,Description,Amount\n2026-12-01,Shop,-1.00\n');
    expect(t.rows(id).map((r) => r.amountCents)).toEqual([100]);
  });

  it('dates the file doesn’t settle can be flipped; the choice is saved for the bank', async () => {
    const t = await setup();
    const csv = 'Date,Description,Amount\n01/02/2026,Shop,-1.00\n03/04/2026,Cafe,-2.00\n';
    const id = await t.upload(csv);
    const page = await t.get(`/import/${id}`);
    expect(page.text).toContain('Dates month first');
    expect(t.rows(id).map((r) => r.date)).toEqual(['2026-03-04', '2026-01-02']);
    await t.post(`/import/${id}/options`, { ...t.form(id), dateOrder: 'DMY' }).expect(303);
    expect(t.rows(id).map((r) => r.date)).toEqual(['2026-04-03', '2026-02-01']);
    expect((await t.get(`/import/${id}`)).text).toContain('Dates day first');
    await t.post(`/import/${id}/options`, { ...t.form(id), dateOrder: 'sideways' }).expect(400);
    await t.confirm(id, t.filled(id)).expect(303);
    expect(t.entries().map((e) => e.date)).toEqual(['2026-02-01', '2026-04-03']);
    const next = await t.upload('Date,Description,Amount\n05/06/2026,Shop,-1.00\n');
    expect(t.rows(next)[0]?.date).toBe('2026-06-05');
  });

  it('dates the file settles offer no flip', async () => {
    const t = await setup();
    const id = await t.upload(CHASE);
    expect((await t.get(`/import/${id}`)).text).not.toContain('name="dateOrder"');
  });
});

describe('import: confirm checks', () => {
  it('a ticked row without a category stops the import (nothing written, picks kept)', async () => {
    const t = await setup();
    const id = await t.upload(CHASE);
    const star = t.rows(id).find((r) => r.amountCents === 575)!;
    const body = t.form(id, { [star.rowNo]: { categoryId: t.cat('Eating out').id } });
    const res = await t.confirm(id, body);
    expect(res.status).toBe(400);
    expect(res.text).toContain('Pick a category for the 2 ticked rows that have none');
    expect(t.entries()).toEqual([]);
    expect(t.db.prepare('SELECT COUNT(*) AS n FROM category_rules').get()).toEqual({ n: 0 });
    expect(t.rows(id).find((r) => r.rowNo === star.rowNo)?.categoryId).toBe(t.cat('Eating out').id);
    expect(t.repo.getImportBatch(id)?.status).toBe('preview');
  });

  it('refuses categories of the other type, hidden ones, other people’s and junk (400, nothing saved)', async () => {
    const t = await setup();
    const otherId = addUser(t.db, 'sam');
    const theirs = createRepo(t.db, otherId).listCategories().find((c) => c.kind === 'expense')!;
    t.repo.createCategory({ name: 'Hidden', kind: 'expense', color: '#123456' });
    t.repo.setArchived(t.cat('Hidden').id, true);
    const id = await t.upload(CHASE);
    const star = t.rows(id).find((r) => r.amountCents === 575)!;
    for (const value of [String(t.cat('Salary').id), String(t.cat('Hidden').id), String(theirs.id), 'abc', '-1', '99999999999']) {
      const res = await t.confirm(id, { ...t.filled(id), [`c${star.rowNo}`]: value });
      expect(res.status, value).toBe(400);
    }
    const twice = await request(t.app).post(`/import/${id}/confirm`).set('Cookie', t.cookie).type('form')
      .send(`_csrf=${t.token}&i${star.rowNo}=1&i${star.rowNo}=1`);
    expect(twice.status).toBe(400);
    expect(t.entries()).toEqual([]);
  });

  it('a batch can only be confirmed once', async () => {
    const t = await setup();
    const id = await importAll(t, CAPITAL_ONE);
    const n = t.entries().length;
    expect((await t.confirm(id, {})).status).toBe(404);
    expect((await t.post(`/import/${id}/options`, { dateOrder: 'DMY' })).status).toBe(404);
    expect((await t.post(`/import/${id}/cancel`, {})).status).toBe(404);
    expect(t.entries()).toHaveLength(n);
  });

  it("imported entries don't count for the streak (owner decision 2026-12-23), even re-imported ones", async () => {
    const t = await setup();
    await importAll(t, 'Date,Description,Amount\n2026-12-21,Shop,-1.00\n2026-12-22,Shop,-2.00\n');
    expect(t.entries().length).toBeGreaterThanOrEqual(2);
    expect(t.repo.activityDates('2026-12-22')).toEqual([]);
    expect(t.repo.isActivityDay('2026-12-22')).toBe(false);
    // an entry typed in by hand still counts
    const cat = t.repo.listCategories({ kind: 'expense' })[0]!;
    t.repo.createEntry({ date: '2026-12-22', amountCents: 100, categoryId: cat.id, note: '' });
    expect(t.repo.activityDates('2026-12-22')).toEqual(['2026-12-22']);
  });

  it('descriptions are shown escaped and exported with the formula guard', async () => {
    const t = await setup();
    const id = await t.upload('Date,Description,Amount\n2026-12-01,"<img src=x onerror=alert(1)>",-1.00\n2026-12-02,"=HYPERLINK(""http://x"")",-2.00\n');
    const page = await t.get(`/import/${id}`);
    expect(page.text).not.toContain('<img src=x');
    expect(page.text).toContain('&lt;img src=x onerror=alert(1)&gt;');
    await t.confirm(id, t.filled(id)).expect(303);
    const csv = await t.get('/export.csv?from=2026-12&to=2026-12');
    expect(csv.text).toContain(`"'=HYPERLINK(""http://x"")"`);
  });
});

describe('import: cancel and clean-up', () => {
  it('cancel drops the batch and its rows', async () => {
    const t = await setup();
    const id = await t.upload(CHASE);
    const res = await t.post(`/import/${id}/cancel`, {});
    expect(res.status).toBe(303);
    expect(res.headers['location']).toBe('/import?cancelled=1');
    expect((await t.get('/import?cancelled=1')).text).toContain('Import cancelled');
    expect(t.repo.getImportBatch(id)).toBeUndefined();
    expect(t.db.prepare('SELECT COUNT(*) AS n FROM import_rows').get()).toEqual({ n: 0 });
    expect((await t.get(`/import/${id}`)).status).toBe(404);
    expect(t.entries()).toEqual([]);
  });

  it('a preview left for over 24 hours is deleted', async () => {
    const t = await setup();
    const old = await t.upload(CHASE);
    t.clock.now = START + 23 * 3600_000;
    const fresh = await t.upload(BOFA);
    expect((await t.get(`/import/${old}`)).status).toBe(200);
    t.clock.now = START + 24 * 3600_000 + 1000;
    expect((await t.get('/import')).status).toBe(200);
    expect(t.repo.getImportBatch(old)).toBeUndefined();
    expect(t.repo.getImportBatch(fresh)).toBeDefined();
    expect((await t.get(`/import/${old}`)).status).toBe(404);
  });

  it('keeps at most 5 imports waiting per person', async () => {
    const t = await setup();
    const ids: number[] = [];
    for (let i = 0; i < 7; i++) {
      t.clock.now = START + i * 1000;
      ids.push(await t.upload(CHASE));
    }
    expect(ids.map((id) => t.repo.getImportBatch(id) !== undefined)).toEqual([false, false, true, true, true, true, true]);
  });
});

describe('import: isolation', () => {
  it('another person can’t see, change, confirm or cancel a batch (404), nor reuse its rows', async () => {
    const t = await setup();
    const samId = addUser(t.db, 'sam');
    const sam = await signInAs(t, 'sam', PASSWORD);
    const id = await t.upload(CHASE);
    const body = t.filled(id);
    for (const url of [`/import/${id}`, `/import/${id}/columns`]) {
      expect((await sam.get(url)).status, url).toBe(404);
    }
    for (const [url, b] of [
      [`/import/${id}/confirm`, body],
      [`/import/${id}/options`, { ...body, dateOrder: 'DMY' }],
      [`/import/${id}/columns`, { date: '1', description: '2', amount: '3' }],
      [`/import/${id}/cancel`, {}],
    ] as const) {
      expect((await sam.post(url, b)).status, url).toBe(404);
    }
    expect(t.repo.getImportBatch(id)?.status).toBe('preview');
    expect(t.db.prepare('SELECT COUNT(*) AS n FROM entries').get()).toEqual({ n: 0 });
    // their own imports don't see my entries or rules either
    await t.confirm(id, t.filled(id, { [t.rows(id)[0]!.rowNo]: { categoryId: t.cat('Eating out').id } })).expect(303);
    const samRepo = createRepo(t.db, samId);
    const res = await sam.post('/import', { csv: CHASE, fileName: 'x.csv' });
    expect(res.status).toBe(303);
    const samBatch = Number(/\/import\/(\d+)/.exec(String(res.headers['location']))![1]);
    expect(samRepo.importRows(samBatch).every((r) => r.flag !== 'already_imported' && r.flag !== 'duplicate')).toBe(true);
    expect(samRepo.importRows(samBatch)[0]?.categoryId).toBeNull(); // my learned rule isn't theirs
    expect(t.repo.importRows(samBatch)).toEqual([]);
    expect(t.repo.getImportBatch(samBatch)).toBeUndefined();
  });

  it('nonsense ids are 404s', async () => {
    const t = await setup();
    for (const id of ['abc', '0', '-1', '1e3', '99999999999999999999']) {
      expect((await t.get(`/import/${id}`)).status, id).toBe(404);
    }
  });
});

describe('import: CSRF and limits', () => {
  it('every POST needs the CSRF token', async () => {
    const t = await setup();
    const id = await t.upload(CHASE);
    for (const url of ['/import', `/import/${id}/confirm`, `/import/${id}/options`, `/import/${id}/columns`, `/import/${id}/cancel`]) {
      const none = await request(t.app).post(url).set('Cookie', t.cookie).type('form').send({ csv: CHASE });
      expect(none.status, url).toBe(403);
      const wrong = await request(t.app).post(url).set('Cookie', t.cookie).type('form').send({ _csrf: 'f'.repeat(64), csv: CHASE });
      expect(wrong.status, url).toBe(403);
    }
    expect(t.repo.getImportBatch(id)?.status).toBe('preview');
  });

  it('an empty upload, a file with no transactions and one with too many rows get a friendly 400', async () => {
    const t = await setup();
    const empty = await t.post('/import', { csv: '  ', fileName: 'x.csv' });
    expect(empty.status).toBe(400);
    expect(empty.text).toContain('Choose your bank’s CSV file first');
    const header = await t.post('/import', { csv: 'Date,Description,Amount\n' });
    expect(header.status).toBe(400);
    expect(header.text).toContain('no transactions');
    const lines = ['Date,Description,Amount'];
    for (let i = 0; i < 5001; i++) lines.push(`2026-12-01,Shop ${i},-1.00`);
    const many = await t.post('/import', { csv: lines.join('\n') });
    expect(many.status).toBe(400);
    expect(many.text).toContain('5000 at most');
  });

  it('5000 rows import fine', async () => {
    const t = await setup();
    const lines = ['Date,Description,Amount'];
    for (let i = 0; i < 5000; i++) lines.push(`2026-${String((i % 12) + 1).padStart(2, '0')}-01,Shop ${i % 7},-${(i % 90) + 1}.25`);
    const id = await t.upload(lines.join('\n'));
    expect(t.rows(id)).toHaveLength(5000);
    await t.confirm(id, t.filled(id)).expect(303);
    expect(t.entries()).toHaveLength(5000);
  });

  it('oversize: text over the limit → 413 with a friendly message; a body over 3 MB → 413 page', async () => {
    const t = await setup();
    const over = await t.post('/import', { csv: 'a'.repeat(3_000_001) });
    expect(over.status).toBe(413);
    expect(over.text).toContain('too big to import in one go');
    const huge = await t.post('/import', { csv: 'a'.repeat(3_300_000) });
    expect(huge.status).toBe(413);
    expect(huge.text).toContain('File too big');
    expect(huge.text).toContain('href="/import"');
  });

  it('the bigger body limit is for /import only, and only when signed in', async () => {
    const t = await setup();
    const big = 'x'.repeat(20_000);
    expect((await t.post('/entries', { note: big })).status).toBe(413);
    expect((await t.post('/settings', { currency: big })).status).toBe(413);
    const anon = await request(t.app).post('/import').type('form').send({ csv: big });
    expect(anon.status).toBe(413);
  });
});

describe('import: review fixes', () => {
  it('two open previews of the same file: the second confirm is refused and its lines unticked', async () => {
    const t = await setup();
    const csv = 'Date,Description,Amount\n2026-12-20,GROCER,-50.00\n2026-12-21,COFFEE,-4.50\n';
    const a = await t.upload(csv);
    const b = await t.upload(csv);
    await t.confirm(a, t.filled(a)).expect(303);
    expect(t.rows(b).every((r) => r.flag === null && r.include)).toBe(true); // read before a was imported
    const res = await t.confirm(b, t.filled(b));
    expect(res.status).toBe(409);
    expect(res.text).toContain('2 ticked lines were imported meanwhile');
    expect(t.entries()).toHaveLength(2);
    expect(t.rows(b).map((r) => [r.flag, r.include])).toEqual([['already_imported', false], ['already_imported', false]]);
    // ticking one on purpose now enters it again, as for any already-imported line
    const coffee = t.rows(b).find((r) => r.description === 'COFFEE')!;
    await t.confirm(b, t.filled(b, { [coffee.rowNo]: { include: true } })).expect(303);
    expect(t.entries().filter((e) => e.note === 'COFFEE')).toHaveLength(2);
  });

  it("a sign chosen for an all-positive file isn't applied to a file whose amounts settle it", async () => {
    const t = await setup();
    const cc = await t.upload('Date,Description,Amount\n2026-12-01,UBER TRIP,23.45\n2026-12-02,WHOLE FOODS,88.10\n');
    await t.post(`/import/${cc}/options`, { ...t.form(cc), spendingSign: 'positive' }).expect(303);
    await t.confirm(cc, t.filled(cc)).expect(303);
    expect(t.entries().map((e) => e.kind)).toEqual(['expense', 'expense']);
    const profile = JSON.parse((t.db.prepare('SELECT mapping FROM import_profiles WHERE user_id = ?').get(t.userId) as { mapping: string }).mapping);
    expect(profile.spendingSign).toBe('positive');
    // a checking file with the same header: spending clearly negative
    const chk = await t.upload('Date,Description,Amount\n2026-12-10,GROCER,-50.00\n2026-12-11,GAS,-40.00\n2026-12-12,ACME PAYROLL,2000.00\n2026-12-13,PHARMACY,-12.00\n');
    expect(t.rows(chk).map((r) => [r.description, r.kind])).toEqual(expect.arrayContaining([
      ['GROCER', 'expense'], ['GAS', 'expense'], ['ACME PAYROLL', 'income'], ['PHARMACY', 'expense'],
    ]));
    // the next all-positive file still uses the saved answer
    const cc2 = await t.upload('Date,Description,Amount\n2026-12-15,UBER TRIP,9.00\n');
    expect(t.rows(cc2).map((r) => r.kind)).toEqual(['expense']);
    expect((await t.get(`/import/${cc2}`)).text).not.toContain('Answer the question at the top first');
  });

  it('a sign picked for a file that settles it is not saved for the bank', async () => {
    const t = await setup();
    const id = await t.upload('Date,Description,Amount\n2026-12-10,GROCER,-50.00\n2026-12-12,PAYROLL,2000.00\n');
    await t.post(`/import/${id}/options`, { ...t.form(id), spendingSign: 'positive' }).expect(303);
    await t.confirm(id, t.filled(id)).expect(303);
    const profile = JSON.parse((t.db.prepare('SELECT mapping FROM import_profiles WHERE user_id = ?').get(t.userId) as { mapping: string }).mapping);
    expect(profile.spendingSign).toBeUndefined();
  });

  it('all-positive file: nothing is picked and Import is refused until the person answers', async () => {
    const t = await setup();
    const id = await t.upload('Date,Description,Amount\n2026-12-01,UBER TRIP,23.45\n2026-12-02,WHOLE FOODS,88.10\n');
    const page = (await t.get(`/import/${id}`)).text;
    expect(page).toContain('Are these lines spending or money coming in?');
    expect(page).not.toContain('aria-pressed="true"');
    expect(page).toMatch(/data-imp-submit disabled/);
    const res = await t.confirm(id, t.filled(id));
    expect(res.status).toBe(400);
    expect(res.text).toContain('First answer the question at the top');
    expect(t.entries()).toEqual([]);
    await t.post(`/import/${id}/options`, { ...t.form(id), spendingSign: 'positive' }).expect(303);
    const after = (await t.get(`/import/${id}`)).text;
    expect(after).toContain('aria-pressed="true"');
    expect(after).not.toMatch(/data-imp-submit disabled/);
    await t.confirm(id, t.filled(id)).expect(303);
    expect(t.entries().map((e) => e.kind)).toEqual(['expense', 'expense']);
  });

  it('the date order and sign buttons keep the ticks the person changed', async () => {
    const t = await setup();
    const id = await t.upload('Date,Description,Amount\n03/04/2026,SHOP A,-5.00\n03/05/2026,SHOP B,-6.00\n03/06/2026,SHOP C,-7.00\n');
    const b = t.rows(id).find((r) => r.description === 'SHOP B')!;
    await t.post(`/import/${id}/options`, { ...t.form(id, { [b.rowNo]: { include: false } }), dateOrder: 'DMY' }).expect(303);
    expect(t.rows(id).map((r) => [r.description, r.include]).sort()).toEqual([['SHOP A', true], ['SHOP B', false], ['SHOP C', true]]);
    await t.post(`/import/${id}/options`, { ...t.form(id), spendingSign: 'negative' }).expect(303);
    expect(t.rows(id).find((r) => r.description === 'SHOP B')?.include).toBe(false);
  });

  it('a learned rule matches whole words only', async () => {
    const t = await setup();
    const ins = t.db.prepare('INSERT INTO category_rules (user_id, pattern, category_id) VALUES (?, ?, ?)');
    ins.run(t.userId, 'rent', t.cat('Rent').id);
    ins.run(t.userId, 'shell', t.cat('Transport').id);
    const id = await t.upload([
      'Date,Description,Amount',
      '2026-12-01,CURRENT ENERGY CO,-30.00', '2026-12-02,PARENT TEACHER ASSOC,-5.00',
      '2026-12-03,SHELLFISH SHACK,-20.00', '2026-12-04,RENT DECEMBER,-1000.00', '2026-12-05,SHELL STATION,-40.00',
    ].join('\n'));
    const byDesc = Object.fromEntries(t.rows(id).map((r) => [r.description, r.categoryId]));
    expect(byDesc).toEqual({
      'CURRENT ENERGY CO': null, 'PARENT TEACHER ASSOC': null, 'SHELLFISH SHACK': null,
      'RENT DECEMBER': t.cat('Rent').id, 'SHELL STATION': t.cat('Transport').id,
    });
  });

  it('TD-style headerless file (date, description, debit, credit, balance) reads debit and credit, not the balance', async () => {
    const t = await setup('CAD');
    const id = await t.upload('12/20/2026,TIM HORTONS #123,3.45,,1000.00\n12/19/2026,PAYROLL,,2000.00,3000.00\n12/18/2026,LOBLAWS,50.00,,1003.45\n');
    expect(t.rows(id).map((r) => [r.description, r.amountCents, r.kind])).toEqual([
      ['TIM HORTONS #123', 345, 'expense'], ['PAYROLL', 200000, 'income'], ['LOBLAWS', 5000, 'expense'],
    ]);
  });

  it('a status column: reverted lines are never imported, pending ones are left unticked', async () => {
    const t = await setup('EUR');
    const id = await t.upload([
      'Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance',
      'CARD_PAYMENT,Current,2026-12-20 10:00:00,2026-12-20 11:00:00,Cafe,-4.00,0.00,EUR,COMPLETED,96.00',
      'CARD_PAYMENT,Current,2026-12-18 10:00:00,,Shop,-5.00,0.00,EUR,REVERTED,',
      'CARD_PAYMENT,Current,2026-12-21 10:00:00,,Uber,-9.00,0.00,EUR,PENDING,',
    ].join('\n'));
    const byDesc = Object.fromEntries(t.rows(id).map((r) => [r.description, [r.flag, r.include]]));
    expect(byDesc).toEqual({ Cafe: [null, true], Shop: ['error', false], Uber: ['pending', false] });
    expect((await t.get(`/import/${id}`)).text).toContain('Still pending at the bank');
  });

  it('a preamble line with a date and an amount doesn’t hide the real header', async () => {
    const t = await setup();
    const id = await t.upload('Opening balance,12/01/2026,"$1,234.56"\n\nDate,Description,Amount\n12/02/2026,COFFEE,-4.50\n12/03/2026,PAYROLL,100.00\n');
    expect((await t.get(`/import/${id}`)).text).toContain('Check the import');
    expect(t.rows(id).map((r) => [r.description, r.flag])).toEqual([['PAYROLL', null], ['COFFEE', null]]);
  });
});
