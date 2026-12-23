import { describe, expect, it } from 'vitest';
import { createRepo, likeContains, type EntrySearch } from '../src/db/repo.js';
import { addUser, PASSWORD, signIn, signInAs } from './helpers.js';

const ANY: EntrySearch = { text: '', kind: null, categoryIds: [], minCents: null, maxCents: null, from: null, to: null };

async function setup() {
  const s = await signIn();
  const repo = createRepo(s.db, s.userId);
  const cat = (name: string) => repo.listCategories({ includeArchived: true }).find((c) => c.name === name)!;
  const add = (date: string, cents: number, category: string, note = '') =>
    repo.createEntry({ date, amountCents: cents, categoryId: cat(category).id, note });
  return { ...s, repo, cat, add };
}

const notes = (list: Array<{ note: string }>): string[] => list.map((e) => e.note);

describe('likeContains', () => {
  it('escapes % _ and \\ so they match literally', () => {
    expect(likeContains('abc')).toBe('%abc%');
    expect(likeContains('100%')).toBe('%100\\%%');
    expect(likeContains('a_b')).toBe('%a\\_b%');
    expect(likeContains('c:\\x')).toBe('%c:\\\\x%');
    expect(likeContains("O'Brien \"x\"")).toBe("%O'Brien \"x\"%"); // quotes are just bound text
  });
});

describe('repo.searchEntries', () => {
  it('text matches the note or the category name, case-insensitively, newest first', async () => {
    const { repo, add } = await setup();
    add('2026-03-01', 500, 'Groceries', 'Milk');
    add('2026-03-05', 900, 'Eating out', 'milkshake');
    add('2026-03-09', 1200, 'Transport', 'Bus');
    expect(notes(repo.searchEntries({ ...ANY, text: 'MILK' }, 50))).toEqual(['milkshake', 'Milk']);
    expect(notes(repo.searchEntries({ ...ANY, text: 'groc' }, 50))).toEqual(['Milk']);
    expect(notes(repo.searchEntries(ANY, 50))).toEqual(['Bus', 'milkshake', 'Milk']); // empty = recent
  });

  it('% _ \\ and quotes in the text are literal, never wildcards or SQL', async () => {
    const { repo, add } = await setup();
    add('2026-03-01', 500, 'Groceries', '100% juice');
    add('2026-03-02', 500, 'Groceries', '1000 juice');
    add('2026-03-03', 500, 'Groceries', 'a_b');
    add('2026-03-04', 500, 'Groceries', 'axb');
    add('2026-03-05', 500, 'Groceries', 'C:\\temp');
    add('2026-03-06', 500, 'Groceries', "O'Brien's \"deli\"");
    const q = (text: string) => notes(repo.searchEntries({ ...ANY, text }, 50));
    expect(q('%')).toEqual(['100% juice']);
    expect(q('0% j')).toEqual(['100% juice']);
    expect(q('_')).toEqual(['a_b']);
    expect(q('a_b')).toEqual(['a_b']);
    expect(q('\\')).toEqual(['C:\\temp']);
    expect(q("O'Brien's")).toEqual(["O'Brien's \"deli\""]);
    expect(q('"deli"')).toEqual(["O'Brien's \"deli\""]);
    expect(q("' OR '1'='1")).toEqual([]);
    expect(q('%%')).toEqual([]);
  });

  it('kind, categories, amount range and date range combine (bounds inclusive)', async () => {
    const { repo, add, cat } = await setup();
    add('2026-01-31', 1000, 'Groceries', 'a');
    add('2026-02-01', 2000, 'Groceries', 'b');
    add('2026-02-15', 3000, 'Shopping', 'c');
    add('2026-02-28', 4000, 'Health', 'd');
    add('2026-03-01', 5000, 'Salary', 'e');
    expect(notes(repo.searchEntries({ ...ANY, kind: 'income' }, 50))).toEqual(['e']);
    expect(notes(repo.searchEntries({ ...ANY, kind: 'expense' }, 50))).toEqual(['d', 'c', 'b', 'a']);
    expect(notes(repo.searchEntries({ ...ANY, categoryIds: [cat('Groceries').id, cat('Health').id] }, 50))).toEqual(['d', 'b', 'a']);
    expect(notes(repo.searchEntries({ ...ANY, minCents: 2000, maxCents: 4000 }, 50))).toEqual(['d', 'c', 'b']);
    expect(notes(repo.searchEntries({ ...ANY, from: '2026-02-01', to: '2026-02-28' }, 50))).toEqual(['d', 'c', 'b']);
    expect(notes(repo.searchEntries({ ...ANY, from: '2026-02-01', to: '2026-02-28', categoryIds: [cat('Groceries').id], maxCents: 2000 }, 50))).toEqual(['b']);
    expect(repo.searchSummary({ ...ANY, from: '2026-02-01' })).toEqual({ count: 4, spentCents: 9000, incomeCents: 5000 });
    expect(repo.searchSummary({ ...ANY, text: 'nothing like this' })).toEqual({ count: 0, spentCents: 0, incomeCents: 0 });
  });

  it('pages with limit/offset in a stable order', async () => {
    const { repo, add } = await setup();
    for (let i = 1; i <= 5; i++) add('2026-03-10', 100 * i, 'Groceries', `n${i}`);
    expect(notes(repo.searchEntries(ANY, 2, 0))).toEqual(['n5', 'n4']);
    expect(notes(repo.searchEntries(ANY, 2, 2))).toEqual(['n3', 'n2']);
    expect(notes(repo.searchEntries(ANY, 2, 4))).toEqual(['n1']);
  });

  it('never returns payments, transfers or other non-spending rows', async () => {
    const { repo, add } = await setup();
    add('2026-03-01', 500, 'Groceries', 'Milk');
    const card = repo.createAccount({ name: 'Visa', kind: 'card', openingCents: 10000 }, '2026-03-01');
    const cash = repo.createAccount({ name: 'Checking', kind: 'checking', openingCents: 10000 }, '2026-03-01');
    if (!card.ok || !cash.ok) throw new Error('accounts');
    expect(repo.recordPayment({ fromId: cash.id, toId: card.id, amountCents: 100, date: '2026-03-02', note: 'Milk money' }, '2026-03-02').ok).toBe(true);
    expect(notes(repo.searchEntries({ ...ANY, text: 'milk' }, 50))).toEqual(['Milk']);
    expect(repo.searchSummary(ANY).count).toBe(1);
  });

  it("is per person: another person's entries never match, not even by their category id", async () => {
    const { db, repo, add } = await setup();
    add('2026-03-01', 500, 'Groceries', 'Mine');
    const other = createRepo(db, addUser(db, 'sam'));
    const theirs = other.listCategories().find((c) => c.name === 'Groceries')!;
    other.createEntry({ date: '2026-03-01', amountCents: 700, categoryId: theirs.id, note: 'Theirs' });
    expect(notes(repo.searchEntries(ANY, 50))).toEqual(['Mine']);
    expect(notes(repo.searchEntries({ ...ANY, text: 'theirs' }, 50))).toEqual([]);
    expect(repo.searchEntries({ ...ANY, categoryIds: [theirs.id] }, 50)).toEqual([]);
    expect(repo.searchSummary(ANY)).toEqual({ count: 1, spentCents: 500, incomeCents: 0 });
  });
});

describe('GET /entries/search', () => {
  it('shows matches with count and totals; the edit links come back to the search', async () => {
    const { get, add } = await setup();
    add('2026-03-01', 1250, 'Groceries', 'Milk');
    add('2026-03-02', 990, 'Groceries', 'Bread');
    add('2026-03-03', 100000, 'Salary', 'Milk money');
    const res = await get('/entries/search?q=milk');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).toContain('value="milk"');
    expect(res.text).toMatch(/Matches<\/small><strong>2</);
    expect(res.text).toContain('$12.50');
    expect(res.text).toContain('$1,000.00');
    expect(res.text).not.toContain('Bread');
    expect(res.text).toContain(`/edit?back=${encodeURIComponent('/entries/search?q=milk')}`);
  });

  it('no query = the most recent entries', async () => {
    const { get, add } = await setup();
    add('2026-03-01', 1250, 'Groceries', 'Milk');
    const res = await get('/entries/search');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Milk');
  });

  it('htmx: just the results, and the URL follows the query', async () => {
    const { get, add } = await setup();
    add('2026-03-01', 1250, 'Groceries', 'Milk');
    const res = await get('/entries/search?q=+milk+&kind=&min=&max=&from=&to=', true);
    expect(res.status).toBe(200);
    expect(res.text.startsWith('<div id="search-results" data-status="1 match">')).toBe(true);
    expect(res.text).not.toContain('<html');
    expect(res.headers['hx-replace-url']).toBe('/entries/search?q=milk');
  });

  it('a filters form with empty fields redirects to the tidy URL (Back keeps the query)', async () => {
    const { get, cat } = await setup();
    const g = cat('Groceries').id;
    const res = await get(`/entries/search?q=milk&kind=&cat=${g}&min=&max=20&from=&to=`);
    expect(res.status).toBe(302);
    expect(res.headers['location']).toBe(`/entries/search?q=milk&cat=${g}&max=20`);
    expect((await get(res.headers['location'] as string)).status).toBe(200);
  });

  it('filters by several categories, type, amount and dates from the URL', async () => {
    const { get, add, cat } = await setup();
    add('2026-02-01', 1000, 'Groceries', 'one');
    add('2026-02-10', 2000, 'Shopping', 'two');
    add('2026-02-20', 3000, 'Health', 'three');
    add('2026-02-21', 3000, 'Salary', 'four');
    const res = await get(`/entries/search?kind=expense&cat=${cat('Shopping').id}&cat=${cat('Health').id}&min=15&max=30.00&from=2026-02-01&to=2026-02-28`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('two');
    expect(res.text).toContain('three');
    expect(res.text).not.toContain('>one<');
    expect(res.text).not.toContain('four');
    expect(res.text).toContain('Filters · 4');
  });

  const bad: Array<[string, string, string]> = [
    ['text over 100 characters', `q=${'x'.repeat(101)}`, 'under 100 characters'],
    ['an impossible date', 'from=2026-02-30', 'Pick real dates.'],
    ['a junk date', 'to=yesterday', 'Pick real dates.'],
    ['start after end', 'from=2026-03-02&to=2026-03-01', 'start date is after the end date'],
    ['more than 20 years', 'from=2000-01-01&to=2020-01-02', 'at most 20 years apart'],
    ['a bad amount', 'min=abc', 'Enter amounts like 12.50.'],
    ['a negative amount', 'max=-5', 'Enter amounts like 12.50.'],
    ['min over max', 'min=20&max=10', 'smallest amount is bigger'],
    ['a bad type', 'kind=transfer', ''],
    ['a junk category', 'cat=1%20OR%201%3D1', ''],
  ];
  for (const [name, qs, msg] of bad) {
    it(`400 for ${name}`, async () => {
      const { get } = await setup();
      const res = await get(`/entries/search?${qs}`);
      expect(res.status).toBe(400);
      expect(res.text).toContain('msg-error');
      if (msg) expect(res.text).toContain(msg);
      const hx = await get(`/entries/search?${qs}`, true);
      expect(hx.status).toBe(400);
      expect(hx.text).toContain('id="search-results"');
    });
  }

  it('exactly 20 years apart is fine', async () => {
    const { get } = await setup();
    expect((await get('/entries/search?from=2000-01-01&to=2020-01-01')).status).toBe(200);
  });

  it('50 at a time; Show more appends the next page (htmx) without repeating the day heading', async () => {
    const { get, add } = await setup();
    for (let i = 0; i < 120; i++) add('2026-03-10', 100 + i, 'Groceries', `n${i}`);
    const first = await get('/entries/search');
    expect(first.text.match(/class="row"/g)?.length).toBe(50);
    expect(first.text).toMatch(/Matches<\/small><strong>120</);
    expect(first.text).toContain('href="/entries/search?page=2"');
    const second = await get('/entries/search?page=2', true);
    expect(second.status).toBe(200);
    expect(second.text.match(/class="row"/g)?.length).toBe(50);
    expect(second.text).not.toContain('class="day"'); // the day carries on from page 1
    expect(second.text).not.toContain('id="search-results"');
    expect(second.text).toContain('hx-get="/entries/search?page=3"');
    // the new page starts with a focus target (app.js moves focus there); page 1 has none
    expect(second.text).toContain('<p class="sr-only" tabindex="-1" data-more-start>More results</p>');
    expect(first.text).not.toContain('data-more-start');
    // the count is in a live region that stays on the page while the results are swapped
    expect(first.text).toContain('role="status" aria-live="polite" data-search-status');
    expect(first.text).toContain('data-status="120 matches"');
    const third = await get('/entries/search?page=3', true);
    expect(third.text.match(/class="row"/g)?.length).toBe(20);
    expect(third.text).not.toContain('Show more');
    // no JavaScript: page 2 is a page of its own, with its heading
    const plain = await get('/entries/search?page=2');
    expect(plain.text).toContain('class="day"');
  });

  it('a query and its next page keep every filter in the Show more link', async () => {
    const { get, add, cat } = await setup();
    for (let i = 0; i < 51; i++) add('2026-03-10', 100, 'Groceries', 'milk');
    const res = await get(`/entries/search?q=milk&cat=${cat('Groceries').id}`);
    expect(res.text).toContain(`/entries/search?q=milk&amp;cat=${cat('Groceries').id}&amp;page=2`);
  });

  it('escapes what was typed and what was stored', async () => {
    const { get, add } = await setup();
    add('2026-03-01', 100, 'Groceries', '<img src=x onerror=alert(1)>');
    const res = await get(`/entries/search?q=${encodeURIComponent('<img')}`);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('<img src=x');
    expect(res.text).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(res.text).toContain('value="&lt;img"');
  });

  it("another person's entries never show up", async () => {
    const s = await setup();
    s.add('2026-03-01', 100, 'Groceries', 'mine');
    const samId = addUser(s.db, 'sam', PASSWORD);
    const sam = createRepo(s.db, samId);
    sam.createEntry({ date: '2026-03-01', amountCents: 100, categoryId: sam.listCategories()[0]!.id, note: 'secret of sam' });
    const res = await s.get('/entries/search?q=secret');
    expect(res.text).not.toContain('secret of sam');
    expect(res.text).toMatch(/Matches<\/small><strong>0</);
    const samIn = await signInAs(s, 'sam', PASSWORD);
    const theirs = await samIn.get('/entries/search');
    expect(theirs.text).toContain('secret of sam');
    expect(theirs.text).not.toContain('mine');
  });

  it('needs sign-in', async () => {
    const { app } = await setup();
    const request = (await import('supertest')).default;
    const res = await request(app).get('/entries/search?q=x');
    expect(res.status).toBe(302);
    expect(res.headers['location']).toBe('/login');
  });

  it('split parts show their Split tag in results', async () => {
    const { get, repo, cat } = await setup();
    repo.createSplit({ date: '2026-03-01', note: 'Costco', parts: [{ categoryId: cat('Groceries').id, amountCents: 100 }, { categoryId: cat('Shopping').id, amountCents: 200 }] });
    const res = await get('/entries/search?q=costco');
    expect(res.text).toContain('class="split-group"');
    expect(res.text).toMatch(/Matches<\/small><strong>2</);
  });
});

describe('search: filters sheet and the Entries page', () => {
  it('the filters sheet keeps the current query and lists the categories as checkboxes', async () => {
    const { get, cat } = await setup();
    const g = cat('Groceries').id;
    const res = await get(`/entries/search/filters?q=milk&kind=expense&cat=${g}&min=5`, true);
    expect(res.status).toBe(200);
    expect(res.text).toContain('<form method="get" action="/entries/search"');
    expect(res.text).toContain('name="q" value="milk"');
    expect(res.text).toMatch(/name="kind" value="expense" checked/);
    expect(res.text).toContain(`name="cat" value="${g}" checked`);
    expect(res.text).toContain('name="min" inputmode="decimal" autocomplete="off" placeholder="At least" aria-label="Smallest amount" value="5.00"');
    expect(res.text).toContain('href="/entries/search?q=milk">Clear filters');
  });

  it('without JavaScript the filters sheet is a page of its own', async () => {
    const { get } = await setup();
    const res = await get('/entries/search/filters');
    expect(res.status).toBe(200);
    expect(res.text).toContain('<!doctype html>');
  });

  it('the Entries page has the search box and a Filters button', async () => {
    const { get } = await setup();
    const res = await get('/entries?month=2026-03');
    expect(res.text).toContain('action="/entries/search" role="search"');
    expect(res.text).toContain('hx-get="/entries/search/filters"');
  });

  it('saving an edit opened from the search goes back to the search (no JavaScript)', async () => {
    const { post, add, cat } = await setup();
    const id = add('2026-03-01', 1250, 'Groceries', 'Milk');
    const res = await post(`/entries/${id}`, {
      type: 'expense', amount: '13', date: '2026-03-01', categoryId: String(cat('Groceries').id), note: 'Milk', month: '2026-03', back: '/entries/search?q=milk',
    });
    expect(res.status).toBe(303);
    expect(res.headers['location']).toBe('/entries/search?q=milk');
  });
});
