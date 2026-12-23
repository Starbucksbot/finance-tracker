import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { buildCsv, csvFilename, guardFormula, quote } from '../src/csv.js';
import type { Entry } from '../src/db/repo.js';
import { createRepo } from '../src/db/repo.js';
import { makeApp, signIn } from './helpers.js';

const entry = (over: Partial<Entry> = {}): Entry => ({
  id: 1, date: '2026-03-14', amountCents: 1250, categoryId: 1, note: '',
  categoryName: 'Groceries', categoryKind: 'expense', categoryColor: '#5DCAA5', recurringId: null, splitId: null, ...over,
});

describe('csv building', () => {
  it('header row, CRLF line ends, plain decimal amount', () => {
    expect(buildCsv([entry({ note: 'Milk' })])).toBe('date,type,category,amount,note\r\n2026-03-14,expense,Groceries,12.50,Milk\r\n');
    expect(buildCsv([])).toBe('date,type,category,amount,note\r\n');
    expect(buildCsv([entry({ amountCents: 5 })])).toContain(',0.05,');
    expect(buildCsv([entry({ amountCents: 123456789 })])).toContain(',1234567.89,');
  });

  it('quotes commas, quotes and line breaks (RFC 4180)', () => {
    expect(quote('a,b')).toBe('"a,b"');
    expect(quote('say "hi"')).toBe('"say ""hi"""');
    expect(quote('two\nlines')).toBe('"two\nlines"');
    expect(quote('cr\rhere')).toBe('"cr\rhere"');
    expect(quote('plain')).toBe('plain');
    expect(buildCsv([entry({ note: 'milk, eggs "large"' })])).toContain(',"milk, eggs ""large"""\r\n');
  });

  it.each(['=1+1', '+SUM(A1)', '-2+3', '@cmd', '\tx', '\rx'])('guards formula start %j', (s) => {
    expect(guardFormula(s)).toBe(`'${s}`);
    expect(buildCsv([entry({ note: s })])).toContain(`'${s.replace(/"/g, '""')}`);
  });

  it('leaves normal text alone and guards category names too; amount stays numeric', () => {
    expect(guardFormula('Milk = good')).toBe('Milk = good');
    expect(guardFormula('')).toBe('');
    const csv = buildCsv([entry({ categoryName: '=HYPERLINK("x")', amountCents: 100 })]);
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
    expect(csv).toContain(',1.00,');
  });

  it('filename', () => expect(csvFilename('2026-01', '2026-03')).toBe('finance-2026-01_2026-03.csv'));
});

describe('GET /export.csv', () => {
  it('requires login', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/export.csv?from=2026-01&to=2026-03');
    expect(res.status).toBe(302);
    expect(res.headers['location']).toBe('/login');
  });

  it('downloads the range, oldest first, with the right headers', async () => {
    const s = await signIn();
    const repo = createRepo(s.db, s.userId);
    const id = (n: string) => repo.listCategories().find((c) => c.name === n)!.id;
    repo.createEntry({ date: '2026-03-02', amountCents: 2500, categoryId: id('Groceries'), note: 'b, "x"' });
    repo.createEntry({ date: '2026-01-15', amountCents: 320000, categoryId: id('Salary'), note: '=evil()' });
    repo.createEntry({ date: '2025-12-31', amountCents: 1, categoryId: id('Rent'), note: 'before' });
    repo.createEntry({ date: '2026-04-01', amountCents: 1, categoryId: id('Rent'), note: 'after' });
    const res = await s.get('/export.csv?from=2026-01&to=2026-03');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.headers['content-disposition']).toBe('attachment; filename="finance-2026-01_2026-03.csv"');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['content-security-policy']).toBeDefined();
    expect(res.text).toBe(
      'date,type,category,amount,note\r\n' +
        "2026-01-15,income,Salary,3200.00,'=evil()\r\n" +
        '2026-03-02,expense,Groceries,25.00,"b, ""x"""\r\n',
    );
  });

  it('single month works', async () => {
    const s = await signIn();
    const res = await s.get('/export.csv?from=2026-02&to=2026-02');
    expect(res.status).toBe(200);
    expect(res.text).toBe('date,type,category,amount,note\r\n');
  });

  it.each([
    ['missing', ''],
    ['bad format', '?from=2026-1&to=2026-03'],
    ['bad month number', '?from=2026-13&to=2026-14'],
    ['reversed', '?from=2026-05&to=2026-01'],
    ['only one side', '?from=2026-01'],
  ])('rejects %s with 400', async (_n, qs) => {
    const s = await signIn();
    const res = await s.get(`/export.csv${qs}`);
    expect(res.status).toBe(400);
    expect(res.headers['content-disposition']).toBeUndefined();
  });
});

describe('Export page', () => {
  it('shows pickers, quick picks and a live summary; More links to it', async () => {
    const s = await signIn();
    const repo = createRepo(s.db, s.userId);
    repo.createEntry({ date: '2026-03-02', amountCents: 100, categoryId: 1, note: '' });
    expect((await s.get('/more')).text).toContain('href="/export"');
    const html = (await s.get('/export?from=2026-01&to=2026-03')).text;
    expect(html).toContain('type="month" name="from" value="2026-01"');
    expect(html).toContain('type="month" name="to" value="2026-03"');
    expect(html).toContain('This month');
    expect(html).toContain('Last 3 months');
    expect(html).toContain('This year');
    expect(html).toContain('1 entry');
    expect(html).toContain('January to March 2026');
    expect(html).toContain('finance-2026-01_2026-03.csv');
    expect(html).toContain('action="/export.csv"');
    expect(html).not.toMatch(/\sstyle=/);
  });

  it('summary fragment: counts, wording, and a friendly range error', async () => {
    const s = await signIn();
    const repo = createRepo(s.db, s.userId);
    for (const d of ['2026-03-02', '2026-03-03', '2026-02-01']) repo.createEntry({ date: d, amountCents: 100, categoryId: 1, note: '' });
    const frag = await s.get('/export/summary?from=2026-03&to=2026-03', true);
    expect(frag.text).toContain('2 entries');
    expect(frag.text).toContain('March 2026');
    expect(frag.text).not.toContain('<html');
    expect((await s.get('/export/summary?from=2025-11&to=2026-02', true)).text).toContain('November 2025 to February 2026');
    expect((await s.get('/export/summary?from=2026-05&to=2026-01', true)).text).toContain('same as or before');
    expect((await s.get('/export/summary?from=2026-01&to=2026-03')).status).toBe(302); // plain browser → full page
  });

  it('with no params it defaults to the last 3 months, highlighted', async () => {
    const s = await signIn();
    const html = (await s.get('/export')).text;
    expect(html).toMatch(/range-chip on" data-range-from="[\d-]+" data-range-to="[\d-]+">Last 3 months/);
  });
});
