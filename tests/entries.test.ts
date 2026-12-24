import { describe, expect, it } from 'vitest';
import { createRepo } from '../src/db/repo.js';
import { signIn } from './helpers.js';

async function setup() {
  const s = await signIn();
  const repo = createRepo(s.db, s.userId);
  const cat = (name: string) => repo.listCategories({ includeArchived: true }).find((c) => c.name === name)!;
  const good = (over: Record<string, string> = {}) => ({
    type: 'expense', amount: '12.50', date: '2026-03-14', categoryId: String(cat('Groceries').id), note: 'Milk', month: '2026-03', ...over,
  });
  return { ...s, repo, cat, good };
}

describe('entries: add', () => {
  it('saves and redirects (no-JS path)', async () => {
    const { post, repo, good } = await setup();
    const res = await post('/entries', good());
    expect(res.status).toBe(303);
    expect(res.headers['location']).toBe('/entries?month=2026-03');
    expect(repo.listEntries('2026-03')).toMatchObject([{ amountCents: 1250, note: 'Milk', date: '2026-03-14' }]);
  });

  it('htmx: returns the refreshed list, closes the sheet, never stores history', async () => {
    const { post, good } = await setup();
    const res = await post('/entries', good(), true);
    expect(res.status).toBe(200);
    expect(res.headers['hx-trigger']).toBe('closeSheet');
    expect(res.headers['hx-replace-url']).toBe('/entries?month=2026-03');
    expect(res.text).toContain('id="entries-view"');
    expect(res.text).toContain('$12.50');
    expect(res.text).toContain('Milk');
  });

  it('accepts comma decimals and a $ sign', async () => {
    const { post, repo, good } = await setup();
    await post('/entries', good({ amount: '$1 234,5' }));
    expect(repo.listEntries('2026-03')[0]?.amountCents).toBe(123450);
  });

  it('adding to another month shows that month', async () => {
    const { post } = await setup();
    const res = await post('/entries', { type: 'expense', amount: '5', date: '2026-01-05', categoryId: '1', note: '', month: '2026-03' }, true);
    expect(res.headers['hx-replace-url']).toBe('/entries?month=2026-01');
  });
});

describe('entries: validation → 400', () => {
  const bad: Array<[string, Record<string, string>, string]> = [
    ['impossible date', { date: '2026-02-30' }, 'Pick a real date.'],
    ['garbage date', { date: 'tomorrow' }, 'Pick a real date.'],
    ['negative amount', { amount: '-5' }, 'Enter an amount'],
    ['zero amount', { amount: '0' }, 'Enter an amount'],
    ['text amount', { amount: 'abc' }, 'Enter an amount'],
    ['too big', { amount: '100000.01' }, 'Enter an amount'],
    ['unknown category', { categoryId: '9999' }, 'Pick a category.'],
    ['missing category', { categoryId: '' }, 'Pick a category.'],
    ['kind mismatch', { type: 'income' }, 'for expenses'],
    ['bad type', { type: 'gift' }, 'Choose Expense, Refund or Income.'],
    ['long note', { note: 'x'.repeat(201) }, 'under 200'],
  ];
  it.each(bad)('%s', async (_name, over, message) => {
    const { post, good, repo } = await setup();
    const res = await post('/entries', good(over));
    expect(res.status).toBe(400);
    expect(res.text).toContain(message);
    expect(repo.listEntries('2026-03')).toHaveLength(0);
  });

  it('htmx errors re-render the form in the sheet', async () => {
    const { post, good } = await setup();
    const res = await post('/entries', good({ amount: 'abc' }), true);
    expect(res.status).toBe(400);
    expect(res.headers['hx-retarget']).toBe('#sheet-body');
    expect(res.text).toContain('class="sheet-form"');
    expect(res.text).toContain('value="Milk"'); // keeps what was typed
  });

  it('escapes user text', async () => {
    const { post, good, get } = await setup();
    await post('/entries', good({ note: '<img src=x onerror=alert(1)>' }));
    const page = await get('/entries?month=2026-03');
    expect(page.text).not.toContain('<img src=x');
    expect(page.text).toContain('&lt;img src=x');
  });
});

describe('entries: list, edit, delete', () => {
  it('lists newest first with totals', async () => {
    const { post, get, good, cat } = await setup();
    await post('/entries', good({ date: '2026-03-02', note: 'Older one' }));
    await post('/entries', good({ date: '2026-03-20', note: 'Newer one', amount: '30' }));
    await post('/entries', { type: 'income', amount: '1000', date: '2026-03-01', categoryId: String(cat('Salary').id), note: '', month: '2026-03' });
    const html = (await get('/entries?month=2026-03')).text;
    expect(html.indexOf('Newer one')).toBeLessThan(html.indexOf('Older one'));
    expect(html).toContain('March 2026');
    expect(html).toContain('$42.50'); // spent
    expect(html).toContain('$1,000.00'); // income
    expect(html).toContain('+$1,000.00');
  });

  it('empty month has a friendly empty state; month navigation links work across years', async () => {
    const { get } = await setup();
    const html = (await get('/entries?month=2026-01')).text;
    expect(html).toContain('Nothing here yet');
    expect(html).toContain('href="/entries?month=2025-12"');
    expect(html).toContain('href="/entries?month=2026-02"');
  });

  it('edits an entry', async () => {
    const { post, get, repo, good, cat } = await setup();
    await post('/entries', good());
    const id = repo.listEntries('2026-03')[0]!.id;
    const form = await get(`/entries/${id}/edit?month=2026-03`, true);
    expect(form.text).toContain('value="12.50"');
    const res = await post(`/entries/${id}`, good({ amount: '20', categoryId: String(cat('Rent').id), note: 'changed' }), true);
    expect(res.status).toBe(200);
    expect(repo.getEntry(id)).toMatchObject({ amountCents: 2000, categoryName: 'Rent', note: 'changed' });
  });

  it('keeps an archived category selectable on its own entries only', async () => {
    const { post, get, repo, good, cat } = await setup();
    await post('/entries', good());
    const id = repo.listEntries('2026-03')[0]!.id;
    repo.setArchived(cat('Groceries').id, true);
    expect((await get(`/entries/${id}/edit`, true)).text).toContain('Groceries');
    expect((await get('/entries/new', true)).text).not.toContain('Groceries');
    expect((await post('/entries', good())).status).toBe(400); // can't add new ones
    expect((await post(`/entries/${id}`, good({ note: 'still fine' }))).status).toBe(303);
  });

  it('without JavaScript asks before deleting; with htmx deletes at once and offers Undo', async () => {
    const { post, get, repo, good } = await setup();
    await post('/entries', good());
    const id = repo.listEntries('2026-03')[0]!.id;
    const ask = await get(`/entries/${id}/delete?month=2026-03`);
    expect(ask.text).toContain('Delete this entry?');
    expect(ask.text).toContain("can't be undone");
    expect(repo.getEntry(id)).toBeDefined(); // GET never deletes
    // The edit sheet's Delete posts straight away (htmx); the link is the no-JS confirm page.
    const form = (await get(`/entries/${id}/edit?month=2026-03`, true)).text;
    expect(form).toContain(`href="/entries/${id}/delete?month=2026-03"`);
    expect(form).toContain(`hx-post="/entries/${id}/delete"`);
    const res = await post(`/entries/${id}/delete`, { month: '2026-03' }, true);
    expect(res.headers['hx-trigger']).toBe('closeSheet');
    expect(res.text).toContain('Deleted');
    expect(res.text).toContain('name="token"');
    expect(repo.getEntry(id)).toBeUndefined();
    const plain = await post(`/entries/${(await post('/entries', good()), repo.listEntries('2026-03')[0]!.id)}/delete`, { month: '2026-03' });
    expect(plain.status).toBe(303);
    expect(plain.headers['location']).toBe('/entries?month=2026-03');
  });

  it('unknown entry → 404', async () => {
    const { get, post } = await setup();
    expect((await get('/entries/999/edit')).status).toBe(404);
    expect((await post('/entries/999/delete', {})).status).toBe(404);
  });

  it('forms need a CSRF token', async () => {
    const { app, cookie, good } = await setup();
    const { default: request } = await import('supertest');
    const res = await request(app).post('/entries').set('Cookie', cookie).type('form').send(good());
    expect(res.status).toBe(403);
  });

  it('GET /entries/new gives a full page without htmx and a fragment with it', async () => {
    const { get } = await setup();
    expect((await get('/entries/new')).text).toContain('<nav class="tabbar"');
    const frag = (await get('/entries/new', true)).text;
    expect(frag).not.toContain('<html');
    expect(frag).toContain('name="amount"');
  });
});

describe('categories', () => {
  it('creates, rejects duplicates, renames, hides, restores', async () => {
    const { post, get, repo } = await setup();
    expect((await post('/categories', { name: 'Pets', kind: 'expense', color: '#5DCAA5' })).status).toBe(303);
    const dup = await post('/categories', { name: 'pets', kind: 'expense', color: '#5DCAA5' });
    expect(dup.status).toBe(400);
    expect(dup.text).toContain('already have a category');
    const pets = repo.listCategories().find((c) => c.name === 'Pets')!;
    expect((await post(`/categories/${pets.id}`, { name: 'Pets & vet', color: '#E86FA8' })).status).toBe(303);
    expect(repo.getCategory(pets.id)).toMatchObject({ name: 'Pets & vet', color: '#E86FA8' });
    await post(`/categories/${pets.id}/archive`, {});
    expect(repo.listCategories().some((c) => c.id === pets.id)).toBe(false);
    expect((await get('/categories')).text).toContain('Hidden');
    await post(`/categories/${pets.id}/restore`, {});
    expect(repo.getCategory(pets.id)?.archived).toBe(false);
  });

  it('validates name, kind and colour', async () => {
    const { post } = await setup();
    expect((await post('/categories', { name: '', kind: 'expense', color: '#5DCAA5' })).status).toBe(400);
    expect((await post('/categories', { name: 'x'.repeat(41), kind: 'expense', color: '#5DCAA5' })).status).toBe(400);
    expect((await post('/categories', { name: 'A', kind: 'both', color: '#5DCAA5' })).status).toBe(400);
    expect((await post('/categories', { name: 'A', kind: 'expense', color: 'red; background:url(x)' })).status).toBe(400);
  });

  it('serves colours as CSS classes (the CSP forbids inline styles)', async () => {
    const { get, repo } = await setup();
    const css = await get('/categories.css');
    expect(css.headers['content-type']).toMatch(/text\/css/);
    const rent = repo.listCategories().find((c) => c.name === 'Rent')!;
    expect(css.text).toContain(`.cat-${rent.id}{--cat:#7F77DD}`);
    expect(css.text).toContain('.pc-0{--cat:#5DCAA5}');
  });

  it('never uses inline styles or scripts in pages', async () => {
    const { get } = await setup();
    for (const url of ['/entries', '/entries/new', '/categories', '/categories/new', '/more', '/']) {
      const html = (await get(url)).text;
      expect(html, url).not.toMatch(/\sstyle=/);
      expect(html, url).not.toMatch(/<script(?![^>]*\bsrc=)/);
      expect(html, url).not.toMatch(/\son[a-z]+=/);
    }
  });

  it('serves htmx locally', async () => {
    const { app } = await setup();
    const { default: request } = await import('supertest');
    const res = await request(app).get('/vendor/htmx.min.js');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/javascript/);
  });
});

describe('editing an entry tied to a card', () => {
  it('turning card spending into income takes it off the card (income never goes on a card)', async () => {
    const s = await signIn();
    const repo = createRepo(s.db, s.userId);
    const c = (n: string) => repo.listCategories().find((x) => x.name === n)!.id;
    const card = repo.createAccount({ name: 'Visa', kind: 'card', openingCents: 0 }, '2026-03-01');
    if (!card.ok) throw new Error('card');
    const id = repo.createEntry({ date: '2026-03-02', amountCents: 300, categoryId: c('Groceries'), note: '', accountId: card.id });
    // the (hidden) picker still says Visa: ignored for income
    const res = await s.post(`/entries/${id}`, { type: 'income', amount: '3', date: '2026-03-02', categoryId: String(c('Salary')), month: '2026-03', accountId: String(card.id) });
    expect(res.status).toBe(303);
    expect(repo.getEntry(id)).toMatchObject({ categoryKind: 'income', accountId: null });
    expect(repo.getAccount(card.id, '2026-03-05')!.balanceCents).toBe(0);
  });
});
