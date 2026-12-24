import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createRepo, MAX_SPLIT_PARTS } from '../src/db/repo.js';
import { addUser, PASSWORD, signIn, signInAs } from './helpers.js';

async function setup() {
  const s = await signIn();
  const repo = createRepo(s.db, s.userId);
  const cat = (name: string) => repo.listCategories({ includeArchived: true }).find((c) => c.name === name)!;
  /** A split form post: total, then [category name, amount] rows. */
  const split = (amount: string, parts: Array<[string, string]>, over: Record<string, string | string[]> = {}) => ({
    type: 'expense', amount, date: '2026-03-14', note: 'Costco run', month: '2026-03', repeat: 'never', split: '1',
    partCat: parts.map(([n]) => (n ? String(cat(n).id) : '')),
    partAmount: parts.map(([, a]) => a),
    ...over,
  });
  /** POST with repeated fields (partCat=1&partCat=2), as a browser sends them. */
  const post = (url: string, body: Record<string, string | string[]>, htmx = false) => {
    const p = new URLSearchParams({ _csrf: s.token });
    for (const [k, v] of Object.entries(body)) for (const x of Array.isArray(v) ? v : [v]) p.append(k, x);
    const r = request(s.app).post(url).set('Cookie', s.cookie).type('form').send(p.toString());
    return htmx ? r.set('HX-Request', 'true') : r;
  };
  return { ...s, repo, cat, split, post };
}

const tokenOf = (html: string): string => /name="token" value="([^"]+)"/.exec(html)![1]!;
const splitRows = (db: import('../src/db/index.js').Db) =>
  db.prepare('SELECT id, kind, date, amount_cents, category_id, note, split_id FROM entries WHERE split_id IS NOT NULL ORDER BY id').all() as
    Array<{ id: number; kind: string; date: string; amount_cents: number; category_id: number; note: string; split_id: string }>;

describe('split: create', () => {
  it('makes one entry per part with the same date, note and split id (no-JS redirect)', async () => {
    const { post, db, cat, split, repo } = await setup();
    const res = await post('/entries', split('85.00', [['Groceries', '60'], ['Shopping', '20.5'], ['Health', '4.50']]));
    expect(res.status).toBe(303);
    expect(res.headers['location']).toBe('/entries?month=2026-03');
    const rows = splitRows(db);
    expect(rows.map((r) => [r.category_id, r.amount_cents])).toEqual([
      [cat('Groceries').id, 6000], [cat('Shopping').id, 2050], [cat('Health').id, 450],
    ]);
    expect(new Set(rows.map((r) => r.split_id)).size).toBe(1);
    expect(rows[0]!.split_id).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(rows.every((r) => r.date === '2026-03-14' && r.note === 'Costco run' && r.kind === 'expense')).toBe(true);
    expect(repo.monthTotals('2026-03').spentCents).toBe(8500);
    expect(repo.splitTotal(rows[0]!.split_id)).toEqual({ parts: 3, totalCents: 8500 });
  });

  it('htmx: the list comes back grouped under one "Split" heading with the total, and a toast', async () => {
    const { post, split } = await setup();
    const res = await post('/entries', split('85', [['Groceries', '60'], ['Shopping', '25']]), true);
    expect(res.status).toBe(200);
    expect(res.headers['hx-trigger']).toBe('closeSheet');
    expect(res.text).toContain('Saved · $85.00 split 2 ways');
    expect(res.text).toContain('class="split-group"');
    expect(res.text).toMatch(/split-head"><span class="split-tag">Split<\/span><span>Costco run<\/span><span class="amt">\$85\.00/);
    expect(res.text.match(/hx-get="\/entries\/\d+\/edit\?month=2026-03"/g)?.length).toBe(2); // each part opens on its own
  });

  it('an empty last part takes what the others leave (its box shows that amount as a hint)', async () => {
    const { post, db, cat, split } = await setup();
    expect((await post('/entries', split('85', [['Groceries', '60'], ['Shopping', '']]), true)).status).toBe(200);
    expect(splitRows(db).map((r) => [r.category_id, r.amount_cents])).toEqual([[cat('Groceries').id, 6000], [cat('Shopping').id, 2500]]);
    // only the last one: an empty part in the middle is still a mistake
    const mid = await post('/entries', split('85', [['Groceries', '60'], ['Health', ''], ['Shopping', '5']]), true);
    expect(mid.status).toBe(400);
    expect(mid.text).toContain('Part 2: enter an amount');
  });

  it('two splits a moment apart get different split ids', async () => {
    const { post, db, split } = await setup();
    await post('/entries', split('10', [['Groceries', '5'], ['Shopping', '5']]));
    await post('/entries', split('10', [['Groceries', '5'], ['Shopping', '5']]));
    expect(new Set(splitRows(db).map((r) => r.split_id)).size).toBe(2);
  });

  it('blank rows are skipped (the form always sends six)', async () => {
    const { post, db, split } = await setup();
    const res = await post('/entries', split('30', [['Groceries', '10'], ['', ''], ['Shopping', '20'], ['', ''], ['', ''], ['', '']]));
    expect(res.status).toBe(303);
    expect(splitRows(db)).toHaveLength(2);
  });

  it('income can be split too (all parts income)', async () => {
    const { post, repo, split } = await setup();
    const res = await post('/entries', split('1000', [['Salary', '900'], ['Other income', '100']], { type: 'income' }));
    expect(res.status).toBe(303);
    expect(repo.monthTotals('2026-03').incomeCents).toBe(100000);
  });

  it('Save & add another keeps going with a fresh form (htmx) and says what was split', async () => {
    const { post, split, repo } = await setup();
    const res = await post('/entries', split('20', [['Groceries', '10'], ['Shopping', '10']], { another: '1' }), true);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Saved · $20.00 split 2 ways');
    expect(res.text).toMatch(/data-split data-symbol="\$" hidden/); // the next one starts unsplit
    expect(repo.listEntries('2026-03')).toHaveLength(2);
  });

  it('Save & add another without JavaScript: /add shows the split that was saved', async () => {
    const { post, get, split } = await setup();
    const res = await post('/entries', split('20', [['Groceries', '10'], ['Shopping', '10']], { another: '1' }));
    expect(res.status).toBe(303);
    const page = await get(res.headers['location'] as string);
    expect(page.text).toContain('Saved · $20.00 split 2 ways');
  });
});

describe('split: rejected (400, nothing saved)', () => {
  const cases: Array<[string, (s: Awaited<ReturnType<typeof setup>>) => Record<string, string | string[]>, string]> = [
    ['parts short of the total', (s) => s.split('85', [['Groceries', '60'], ['Shopping', '20']]), 'The parts add up to $80.00, not $85.00. $5.00 is left.'],
    ['parts over the total', (s) => s.split('85', [['Groceries', '60'], ['Shopping', '25.01']]), 'too much'],
    ['off by one cent', (s) => s.split('0.03', [['Groceries', '0.01'], ['Shopping', '0.01']]), 'add up to $0.02'],
    ['one part', (s) => s.split('85', [['Groceries', '85']]), 'Split it into 2 to 6 parts'],
    ['seven parts', (s) => s.split('7', Array.from({ length: 7 }, () => ['Groceries', '1'] as [string, string])), 'Split it into 2 to 6 parts'],
    ['no parts', (s) => s.split('7', []), 'Split it into 2 to 6 parts'],
    ['mixed kinds', (s) => s.split('85', [['Groceries', '60'], ['Salary', '25']]), 'Part 2: That category is for income.'],
    ['an expense part in an income split', (s) => s.split('85', [['Salary', '60'], ['Groceries', '25']], { type: 'income' }), 'Part 2: That category is for expenses.'],
    ['a part without a category', (s) => s.split('85', [['Groceries', '60'], ['', '25']]), 'Part 2: pick a category.'],
    ['a part without an amount', (s) => s.split('85', [['Groceries', '85'], ['Shopping', '']]), 'Part 2: enter an amount'],
    ['a zero part', (s) => s.split('85', [['Groceries', '85'], ['Shopping', '0']]), 'Part 2: enter an amount'],
    ['a negative part', (s) => s.split('85', [['Groceries', '90'], ['Shopping', '-5']]), 'Part 2: enter an amount'],
    ['a junk category id', (s) => ({ ...s.split('2', [['Groceries', '1'], ['Shopping', '1']]), partCat: [String(s.cat('Groceries').id), '1 OR 1=1'] }), 'Part 2: pick a category.'],
    ['a repeating split', (s) => s.split('20', [['Groceries', '10'], ['Shopping', '10']], { repeat: 'monthly' }), "A split can't repeat."],
    ['a bad total', (s) => s.split('abc', [['Groceries', '10'], ['Shopping', '10']]), 'Enter an amount like 12.50'],
    ['a bad date', (s) => s.split('20', [['Groceries', '10'], ['Shopping', '10']], { date: '2026-02-30' }), 'Pick a real date.'],
  ];
  for (const [name, body, msg] of cases) {
    it(name, async () => {
      const s = await setup();
      const res = await s.post('/entries', body(s), true);
      expect(res.status).toBe(400);
      expect(res.headers['hx-retarget']).toBe('#sheet-body');
      expect(res.text).toContain(msg.replace(/'/g, '&#39;'));
      expect(res.text).toContain('name="split" value="1"'); // the rows stay open with what was typed
      expect(s.db.prepare('SELECT COUNT(*) FROM entries').pluck().get()).toBe(0);
    });
  }

  it("another person's category or a hidden one can't be a part", async () => {
    const s = await setup();
    const otherId = addUser(s.db, 'sam');
    const theirs = createRepo(s.db, otherId).listCategories().find((c) => c.name === 'Shopping')!;
    let res = await s.post('/entries', { ...s.split('2', [['Groceries', '1'], ['Shopping', '1']]), partCat: [String(s.cat('Groceries').id), String(theirs.id)] });
    expect(res.status).toBe(400);
    expect(res.text).toContain('Part 2: pick a category.');
    s.repo.setArchived(s.cat('Shopping').id, true);
    res = await s.post('/entries', s.split('2', [['Groceries', '1'], ['Shopping', '1']]));
    expect(res.status).toBe(400);
    expect(s.db.prepare('SELECT COUNT(*) FROM entries').pluck().get()).toBe(0);
  });

  it('needs the CSRF token', async () => {
    const s = await setup();
    const res = await request(s.app).post('/entries').set('Cookie', s.cookie).type('form')
      .send(new URLSearchParams({ type: 'expense', amount: '2', date: '2026-03-14', split: '1' }).toString());
    expect(res.status).toBe(403);
  });
});

describe('split: the form', () => {
  it('the add form has a Split link and hidden rows; the edit form has neither', async () => {
    const { get, post, good } = await signIn().then(async (s) => {
      const repo = createRepo(s.db, s.userId);
      const g = repo.listCategories().find((c) => c.name === 'Groceries')!;
      return { ...s, good: { type: 'expense', amount: '5', date: '2026-03-14', categoryId: String(g.id), note: '', month: '2026-03', repeat: 'never' } };
    });
    const add = await get('/add', true);
    expect(add.text).toContain('data-split-open');
    expect(add.text).toContain('href="/add?type=expense&amp;split=1');
    expect(add.text).toMatch(/data-split data-symbol="\$" hidden/);
    expect(add.text.match(/name="partAmount"/g)?.length).toBe(MAX_SPLIT_PARTS);
    expect(add.text.match(/data-split-row hidden/g)?.length).toBe(MAX_SPLIT_PARTS - 2);
    await post('/entries', good);
    const edit = await get('/entries/1/edit', true);
    expect(edit.text).not.toContain('data-split-open');
    expect(edit.text).not.toContain('name="split"');
    expect(edit.text).not.toContain('name="partCat"');
    expect(edit.text).not.toContain('Part of a split');
  });

  it('/add?split=1 opens with the rows showing (no JavaScript)', async () => {
    const { get } = await setup();
    const res = await get('/add?split=1&type=expense');
    expect(res.status).toBe(200);
    expect(res.text).toContain('name="split" value="1"');
    expect(res.text).toMatch(/data-split data-symbol="\$">/);
    expect(res.text).toContain('<div data-split-single hidden>');
    expect(res.text).toContain("Don't split");
  });

  it('only the chosen type’s categories can be picked for a part', async () => {
    const { get } = await setup();
    const res = await get('/add?split=1&type=income');
    expect(res.text).toContain('<optgroup label="Expense" data-kind="expense" disabled>');
    expect(res.text).toContain('<optgroup label="Income" data-kind="income">');
  });

  it('"Add a part" without JavaScript shows one more row and saves nothing', async () => {
    const { post, split, db } = await setup();
    const res = await post('/entries', split('30', [['Groceries', '10'], ['Shopping', '20']], { addPart: '1' }));
    expect(res.status).toBe(200);
    expect(res.text.match(/data-split-row hidden/g)?.length).toBe(MAX_SPLIT_PARTS - 3);
    expect(res.text).toContain('value="20"');
    expect(db.prepare('SELECT COUNT(*) FROM entries').pluck().get()).toBe(0);
  });
});

describe('split: parts afterwards', () => {
  async function withSplit() {
    const s = await setup();
    await s.post('/entries', s.split('85', [['Groceries', '60'], ['Shopping', '25']]));
    const [a, b] = splitRows(s.db);
    return { ...s, a: a!, b: b! };
  }

  it('the edit sheet says which split it belongs to', async () => {
    const { get, a } = await withSplit();
    const res = await get(`/entries/${a.id}/edit?month=2026-03`, true);
    expect(res.text).toContain('Part of a split of $85.00. Changes here are to this part only.');
  });

  it('editing a part changes that part only and keeps it in the split', async () => {
    const { post, db, a, b, cat } = await withSplit();
    const res = await post(`/entries/${a.id}`, { type: 'expense', amount: '50', date: '2026-03-15', categoryId: String(cat('Health').id), note: 'Pharmacy', month: '2026-03' });
    expect(res.status).toBe(303);
    const rows = splitRows(db);
    expect(rows.find((r) => r.id === a.id)).toMatchObject({ amount_cents: 5000, category_id: cat('Health').id, note: 'Pharmacy', date: '2026-03-15', split_id: a.split_id });
    expect(rows.find((r) => r.id === b.id)).toMatchObject({ amount_cents: 2500, note: 'Costco run', date: '2026-03-14' });
  });

  it("a part can't switch to income", async () => {
    const { post, db, a, cat } = await withSplit();
    const res = await post(`/entries/${a.id}`, { type: 'income', amount: '60', date: '2026-03-14', categoryId: String(cat('Salary').id), note: '', month: '2026-03' }, true);
    expect(res.status).toBe(400);
    expect(res.text).toContain('it stays Expense');
    expect(splitRows(db).find((r) => r.id === a.id)?.kind).toBe('expense');
  });

  it('deleting a part leaves the others; Undo puts it back in the same split', async () => {
    const { post, db, a, b, repo } = await withSplit();
    const del = await post(`/entries/${a.id}/delete`, { month: '2026-03' }, true);
    expect(del.status).toBe(200);
    expect(splitRows(db).map((r) => r.id)).toEqual([b.id]);
    expect(repo.splitTotal(a.split_id)).toEqual({ parts: 1, totalCents: 2500 });
    const undo = await post('/entries/undo', { token: tokenOf(del.text) }, true);
    expect(undo.status).toBe(200);
    expect(splitRows(db)).toEqual([a, b]);
    expect(repo.splitTotal(a.split_id)).toEqual({ parts: 2, totalCents: 8500 });
  });

  it('a part left on its own shows a Split tag in the list', async () => {
    const { post, get, a } = await withSplit();
    await post(`/entries/${a.id}/delete`, { month: '2026-03' });
    const html = (await get('/entries?month=2026-03')).text;
    expect(html).not.toContain('class="split-group"');
    expect(html).toContain('<span class="split-tag">Split</span>');
  });

  it('CSV export has one row per part', async () => {
    const { get } = await withSplit();
    const csv = (await get('/export.csv?from=2026-03&to=2026-03')).text;
    expect(csv).toBe('date,type,category,amount,note,account\r\n2026-03-14,expense,Groceries,60.00,Costco run,\r\n2026-03-14,expense,Shopping,25.00,Costco run,\r\n');
  });

  it('counts as activity for the streak like any entry', async () => {
    const { repo } = await withSplit();
    expect(repo.isActivityDay('2026-03-14')).toBe(true);
  });

  it('favorites and category memory leave split parts out (the note was for the whole split)', async () => {
    const s = await setup();
    for (let i = 0; i < 4; i++) await s.post('/entries', s.split('85', [['Groceries', '60'], ['Shopping', '25']], { date: '2026-03-1' + i }));
    expect(s.repo.favorites('2026-01-01')).toEqual([]);
    expect(s.repo.noteMemory()).toEqual([]);
    // ordinary entries with that note still count
    for (let i = 0; i < 3; i++) s.repo.createEntry({ date: '2026-03-20', amountCents: 500, categoryId: s.cat('Groceries').id, note: 'Costco run' });
    expect(s.repo.favorites('2026-01-01')).toMatchObject([{ categoryId: s.cat('Groceries').id, amountCents: 500, uses: 3 }]);
    expect(s.repo.noteMemory()).toEqual([{ note: 'Costco run', expense: s.cat('Groceries').id, income: null }]);
  });

  it("another person can't see, edit or delete a part", async () => {
    const s = await withSplit();
    const samId = addUser(s.db, 'sam', PASSWORD);
    const sam = await signInAs(s, 'sam', PASSWORD);
    expect((await sam.get(`/entries/${s.a.id}/edit`)).status).toBe(404);
    expect((await sam.post(`/entries/${s.a.id}/delete`, {})).status).toBe(404);
    expect((await sam.get('/entries?month=2026-03')).text).not.toContain('Costco run');
    expect(createRepo(s.db, samId).splitTotal(s.a.split_id)).toBeUndefined();
    expect(splitRows(s.db)).toHaveLength(2);
  });
});

describe('repo.createSplit backstops', () => {
  it('refuses 1 or 7 parts, mixed kinds, bad amounts and categories that are not yours', () => {
    return setup().then((s) => {
      const g = s.cat('Groceries').id;
      const sh = s.cat('Shopping').id;
      const base = { date: '2026-03-14', note: '' };
      expect(() => s.repo.createSplit({ ...base, parts: [{ categoryId: g, amountCents: 100 }] })).toThrow();
      expect(() => s.repo.createSplit({ ...base, parts: Array.from({ length: 7 }, () => ({ categoryId: g, amountCents: 100 })) })).toThrow();
      expect(() => s.repo.createSplit({ ...base, parts: [{ categoryId: g, amountCents: 100 }, { categoryId: s.cat('Salary').id, amountCents: 100 }] })).toThrow();
      expect(() => s.repo.createSplit({ ...base, parts: [{ categoryId: g, amountCents: 100 }, { categoryId: sh, amountCents: 0 }] })).toThrow();
      expect(() => s.repo.createSplit({ ...base, date: '2026-02-30', parts: [{ categoryId: g, amountCents: 1 }, { categoryId: sh, amountCents: 1 }] })).toThrow();
      const other = addUser(s.db, 'sam');
      const theirs = createRepo(s.db, other).listCategories()[0]!.id;
      expect(() => s.repo.createSplit({ ...base, parts: [{ categoryId: g, amountCents: 100 }, { categoryId: theirs, amountCents: 100 }] })).toThrow();
      expect(s.db.prepare('SELECT COUNT(*) FROM entries').pluck().get()).toBe(0);
      const ok = s.repo.createSplit({ ...base, parts: [{ categoryId: g, amountCents: 100 }, { categoryId: sh, amountCents: 250 }] });
      expect(ok.ids).toHaveLength(2);
    });
  });

  it('a forged undo split id is refused', async () => {
    const s = await setup();
    const g = s.cat('Groceries').id;
    const e = { id: 99, kind: 'expense' as const, date: '2026-03-14', amountCents: 100, categoryId: g, accountId: null, note: '', recurringId: null };
    expect(s.repo.restoreEntry({ ...e, splitId: "x' OR 1=1" }, 'n'.repeat(22))).toBe(false);
    expect(s.repo.restoreEntry({ ...e, splitId: 'a'.repeat(16) }, 'm'.repeat(22))).toBe(true);
  });
});
