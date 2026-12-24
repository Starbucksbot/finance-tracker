import { describe, expect, it } from 'vitest';
import { createRepo } from '../src/db/repo.js';
import { categorySearchHref, datesLabel } from '../src/routes/search.js';
import { addUser, PASSWORD, signIn, signInAs } from './helpers.js';

/** Tap a category (Home, Budgets, Recap, Year in review) → its entries in the shown period. */

async function setup() {
  const s = await signIn();
  const repo = createRepo(s.db, s.userId);
  const cat = (name: string) => repo.listCategories({ includeArchived: true }).find((c) => c.name === name)!;
  const add = (date: string, cents: number, category: string, note = '', kind?: 'refund') =>
    repo.createEntry({ date, amountCents: cents, categoryId: cat(category).id, note, ...(kind ? { kind } : {}) });
  return { ...s, repo, cat, add };
}

const esc = (href: string): string => href.replace(/&/g, '&amp;');

/** The entry notes on a results page, in order (each row shows its note once). */
const has = (html: string, ...notes: string[]): void => { for (const n of notes) expect(html).toContain(n); };
const hasNot = (html: string, ...notes: string[]): void => { for (const n of notes) expect(html).not.toContain(n); };

describe('categorySearchHref / datesLabel', () => {
  it('builds the canonical search URL (no redirect)', () => {
    expect(categorySearchHref(7, '2026-03-01', '2026-03-31')).toBe('/entries/search?cat=7&from=2026-03-01&to=2026-03-31');
  });

  it('a whole month or year reads as just that; other ranges spell out the days', () => {
    expect(datesLabel('2026-02-01', '2026-02-28')).toBe('February 2026');
    expect(datesLabel('2024-02-01', '2024-02-29')).toBe('February 2024');
    expect(datesLabel('2025-01-01', '2025-12-31')).toBe('2025');
    expect(datesLabel('2026-03-03', '2026-04-09')).toBe('Mar 3 – Apr 9, 2026');
    expect(datesLabel('2025-12-20', '2026-01-05')).toBe('Dec 20, 2025 – Jan 5, 2026');
    expect(datesLabel('2026-03-03', '2026-03-03')).toBe('Mar 3, 2026');
    expect(datesLabel('2026-03-03', '')).toBe('From Mar 3, 2026');
    expect(datesLabel('', '2026-03-03')).toBe('Until Mar 3, 2026');
    expect(datesLabel('', '')).toBe('');
  });
});

describe('category rows link to their entries', () => {
  it('Home "Where your money went": each row links to that category for the shown month', async () => {
    const { get, add, cat } = await setup();
    add('2026-03-04', 5000, 'Groceries', 'Milk');
    add('2026-03-09', 120000, 'Rent', 'March rent');
    const res = await get('/?month=2026-03');
    expect(res.status).toBe(200);
    const g = categorySearchHref(cat('Groceries').id, '2026-03-01', '2026-03-31', 'home');
    expect(res.text).toContain(`<li class="cat-${cat('Rent').id}">`);
    expect(res.text).toContain('<span>Rent</span>');
    expect(res.text).toContain(`<a class="lhit" href="${esc(g)}">`);
    expect(res.text).toContain(`href="${esc(categorySearchHref(cat('Rent').id, '2026-03-01', '2026-03-31', 'home'))}"`);
  });

  it('following a Home link shows only that category in that month, with a clear heading', async () => {
    const { get, add, cat } = await setup();
    add('2026-02-28', 100, 'Groceries', 'Feb milk');
    add('2026-03-01', 200, 'Groceries', 'First of March');
    add('2026-03-31', 300, 'Groceries', 'Last of March');
    add('2026-04-01', 400, 'Groceries', 'April milk');
    add('2026-03-15', 500, 'Shopping', 'Shoes');
    const home = await get('/?month=2026-03');
    const href = categorySearchHref(cat('Groceries').id, '2026-03-01', '2026-03-31', 'home');
    expect(home.text).toContain(esc(href));
    const res = await get(href);
    expect(res.status).toBe(200); // canonical: no redirect
    expect(res.text).toContain('<h1 class="search-title">Groceries</h1>');
    expect(res.text).toContain('<p class="search-for muted">March 2026</p>');
    expect(res.text).toContain('<title>Groceries');
    expect(res.text).toMatch(/Matches<\/small><strong>2</);
    expect(res.text).toContain('$5.00');
    has(res.text, 'First of March', 'Last of March');
    hasNot(res.text, 'Feb milk', 'April milk', 'Shoes');
  });

  it("never shows another person's entries, even with their category id", async () => {
    const s = await setup();
    s.add('2026-03-02', 700, 'Groceries', 'Mine');
    const samId = addUser(s.db, 'sam', PASSWORD);
    const sam = createRepo(s.db, samId);
    const theirs = sam.listCategories().find((c) => c.name === 'Groceries')!;
    sam.createEntry({ date: '2026-03-03', amountCents: 900, categoryId: theirs.id, note: 'Sam secret' });

    const mine = await s.get(categorySearchHref(s.cat('Groceries').id, '2026-03-01', '2026-03-31'));
    has(mine.text, 'Mine');
    hasNot(mine.text, 'Sam secret');

    // Their category id in my URL: nothing, and their category name isn't revealed as the heading.
    const peek = await s.get(categorySearchHref(theirs.id, '2026-03-01', '2026-03-31'));
    expect(peek.status).toBe(200);
    expect(peek.text).toContain('<h1 class="search-title">Search</h1>');
    expect(peek.text).toMatch(/Matches<\/small><strong>0</);
    hasNot(peek.text, 'Sam secret');

    const samIn = await signInAs(s, 'sam', PASSWORD);
    const samHome = await samIn.get('/?month=2026-03');
    expect(samHome.text).toContain(esc(categorySearchHref(theirs.id, '2026-03-01', '2026-03-31', 'home')));
    const samRes = await samIn.get(categorySearchHref(theirs.id, '2026-03-01', '2026-03-31'));
    has(samRes.text, 'Sam secret');
    hasNot(samRes.text, 'Mine');
  });

  it('an archived category still links and its entries show, marked hidden', async () => {
    const { get, add, cat, repo } = await setup();
    add('2026-03-02', 800, 'Health', 'Pharmacy');
    repo.setArchived(cat('Health').id, true);
    const home = await get('/?month=2026-03');
    const href = categorySearchHref(cat('Health').id, '2026-03-01', '2026-03-31', 'home');
    expect(home.text).toContain(esc(href));
    const res = await get(href);
    expect(res.text).toContain('<h1 class="search-title">Health (hidden)</h1>');
    has(res.text, 'Pharmacy');
  });

  it('Budgets: the name links (not the limit button); a refund-only category works too', async () => {
    const { get, post, add, cat } = await setup();
    add('2026-03-10', 2500, 'Shopping', 'Returned jacket', 'refund');
    expect((await post('/budgets', { month: '2026-03', categoryId: String(cat('Groceries').id), limit: '400', action: 'save' })).status).toBeLessThan(400);
    const res = await get('/budgets?month=2026-03');
    expect(res.status).toBe(200);
    const g = categorySearchHref(cat('Groceries').id, '2026-03-01', '2026-03-31', 'budgets');
    const sh = categorySearchHref(cat('Shopping').id, '2026-03-01', '2026-03-31', 'budgets');
    expect(res.text).toContain(`<a class="blink" href="${esc(g)}"><i class="dot cat-${cat('Groceries').id}" aria-hidden="true"></i><strong>Groceries</strong>`);
    expect(res.text).toContain(`<a class="blink" href="${esc(sh)}">`);
    // The limit button is still its own link, outside the name link (no nesting).
    const row = res.text.slice(res.text.indexOf(`id="budget-${cat('Groceries').id}"`));
    const btop = row.slice(0, row.indexOf('</div>'));
    expect(btop).toMatch(/<a class="blink"[^>]*>(?:(?!<a ).)*<\/a>\s*<a class="limit-btn"/s);

    // The edit row keeps the name link and the limit form.
    const edit = await get(`/budgets/${cat('Groceries').id}/edit?month=2026-03`, true);
    expect(edit.text).toContain(`<a class="blink" href="${esc(g)}">`);
    expect(edit.text).toContain('name="limit"');

    const refunds = await get(sh);
    expect(refunds.status).toBe(200);
    expect(refunds.text).toContain('<h1 class="search-title">Shopping</h1>');
    has(refunds.text, 'Returned jacket');
  });

  it("Recap's biggest category links to that month", async () => {
    const { get, add, cat } = await setup();
    add('2026-03-05', 9000, 'Eating out', 'Dinner');
    const res = await get('/recap?month=2026-03');
    expect(res.status).toBe(200);
    expect(res.text).toContain(`<a href="${esc(categorySearchHref(cat('Eating out').id, '2026-03-01', '2026-03-31', 'recap'))}">`);
    expect(res.text).toContain('<strong>Eating out</strong>');
  });

  it("Year in review's top categories link to that year", async () => {
    const { get, add, cat } = await setup();
    add('2025-02-05', 9000, 'Transport', 'Train pass');
    add('2025-11-05', 1000, 'Transport', 'Bus');
    add('2026-01-05', 500, 'Transport', 'Next year bus');
    const res = await get('/year?year=2025');
    expect(res.status).toBe(200);
    const href = categorySearchHref(cat('Transport').id, '2025-01-01', '2025-12-31', 'year');
    expect(res.text).toContain(`<li class="cat-${cat('Transport').id}">`);
    expect(res.text).toContain(`<a class="lhit" href="${esc(href)}">`);
    const list = await get(href);
    expect(list.text).toContain('<p class="search-for muted">2025</p>');
    has(list.text, 'Train pass', 'Bus');
    hasNot(list.text, 'Next year bus');
  });

  it('several categories and a type read as a line under "Search"', async () => {
    const { get, cat } = await setup();
    const res = await get(`/entries/search?kind=expense&cat=${cat('Groceries').id}&cat=${cat('Rent').id}&from=2026-03-03&to=2026-04-09`);
    expect(res.text).toContain('<h1 class="search-title">Search</h1>');
    expect(res.text).toContain('<p class="search-for muted">Spending · Groceries, Rent · Mar 3 – Apr 9, 2026</p>');
  });
});

describe('a category search leads back to where it was opened', () => {
  const backLink = (html: string): string => /<a class="back" href="([^"]*)">[\s\S]*?<\/svg>([^<]*)<\/a>/.exec(html)?.slice(1).join(' | ') ?? '';
  const currentTab = (html: string): string => /<a href="([^"]*)" class="on" aria-current="page">/.exec(html)?.[1] ?? '';

  it('Home, Budgets, Recap and Year each get their own back link and tab', async () => {
    const { get, cat } = await setup();
    const g = cat('Groceries').id;
    const cases: Array<[Parameters<typeof categorySearchHref>[3], string, string, string, string]> = [
      ['home', '2026-03-01', '2026-03-31', '/?month=2026-03 | Home', '/'],
      ['budgets', '2026-03-01', '2026-03-31', '/budgets?month=2026-03 | Budgets', '/budgets'],
      ['recap', '2026-03-01', '2026-03-31', '/recap?month=2026-03 | Recap', '/more'],
      ['year', '2025-01-01', '2025-12-31', '/year?year=2025 | Year in review', '/more'],
      [undefined, '2026-03-01', '2026-03-31', '/entries | Entries', '/entries'],
    ];
    for (const [via, from, to, back, tab] of cases) {
      const res = await get(categorySearchHref(g, from, to, via));
      expect(res.status).toBe(200); // canonical with via: no redirect
      expect(backLink(res.text)).toBe(back);
      expect(currentTab(res.text)).toBe(tab);
    }
  });

  it('typing, Filters and Show more keep it; an unknown one is dropped', async () => {
    const { get, cat } = await setup();
    const href = categorySearchHref(cat('Groceries').id, '2026-03-01', '2026-03-31', 'budgets');
    const page = (await get(href)).text;
    expect(page).toContain('<input type="hidden" name="via" value="budgets">');
    expect(page).toContain(`/entries/search/filters?cat=${cat('Groceries').id}&amp;from=2026-03-01&amp;to=2026-03-31&amp;via=budgets`);
    const filters = (await get(`/entries/search/filters?cat=${cat('Groceries').id}&via=budgets`, true)).text;
    expect(filters).toContain('<input type="hidden" name="via" value="budgets">');
    const odd = await get(`/entries/search?cat=${cat('Groceries').id}&via=%2F%2Fevil.example`);
    expect(odd.status).toBe(302);
    expect(odd.headers['location']).toBe(`/entries/search?cat=${cat('Groceries').id}`);
  });
});
