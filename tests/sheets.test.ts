import { describe, expect, it } from 'vitest';
import { createRepo } from '../src/db/repo.js';
import { signIn } from './helpers.js';

// The add/edit sheets talk to htmx through response headers. These pin them exactly, for the
// entry and category sheets, in both htmx and plain-browser form.

async function setup() {
  const s = await signIn();
  const repo = createRepo(s.db, s.userId);
  const cat = (name: string) => repo.listCategories().find((c) => c.name === name)!.id;
  return { ...s, repo, cat };
}

describe('sheet responses', () => {
  it('a bad entry re-renders the form inside the sheet (htmx) or as a page (plain), with 400', async () => {
    const { post } = await setup();
    const hx = await post('/entries', { type: 'expense', amount: 'abc', date: '2026-03-01', categoryId: '1', month: '2026-03' }, true);
    expect(hx.status).toBe(400);
    expect(hx.headers['hx-retarget']).toBe('#sheet-body');
    expect(hx.headers['hx-reswap']).toBe('innerHTML');
    expect(hx.text).not.toContain('<html');
    const plain = await post('/entries', { type: 'expense', amount: 'abc', date: '2026-03-01', categoryId: '1', month: '2026-03' });
    expect(plain.status).toBe(400);
    expect(plain.headers['hx-retarget']).toBeUndefined();
    expect(plain.text).toContain('<html');
  });

  it('a saved entry closes the sheet and points the address bar at its month', async () => {
    const { post, cat } = await setup();
    const body = { type: 'expense', amount: '5', date: '2026-03-04', categoryId: String(cat('Groceries')), month: '2026-02' };
    const hx = await post('/entries', body, true);
    expect(hx.status).toBe(200);
    expect(hx.headers['hx-trigger']).toBe('closeSheet');
    expect(hx.headers['hx-replace-url']).toBe('/entries?month=2026-03');
    const plain = await post('/entries', body);
    expect(plain.status).toBe(303);
    expect(plain.headers['location']).toBe('/entries?month=2026-03');
  });

  it('category sheet: bad → 400 in the sheet; saved → close, no address change; plain → 303', async () => {
    const { post } = await setup();
    const bad = await post('/categories', { name: '', kind: 'expense', color: '#5DCAA5' }, true);
    expect(bad.status).toBe(400);
    expect(bad.headers['hx-retarget']).toBe('#sheet-body');
    const ok = await post('/categories', { name: 'Pets', kind: 'expense', color: '#5DCAA5' }, true);
    expect(ok.status).toBe(200);
    expect(ok.headers['hx-trigger']).toBe('closeSheet');
    expect(ok.headers['hx-replace-url']).toBeUndefined();
    const plain = await post('/categories', { name: 'Garden', kind: 'expense', color: '#5DCAA5' });
    expect(plain.status).toBe(303);
    expect(plain.headers['location']).toBe('/categories');
  });

  it('missing things are a 404 page that still knows you are signed in', async () => {
    const { get } = await setup();
    for (const [url, what] of [['/entries/999/edit', 'entry'], ['/categories/999/edit', 'category']] as const) {
      const res = await get(url);
      expect(res.status, url).toBe(404);
      expect(res.text).toContain(`We couldn&#39;t find that ${what}.`);
      expect(res.text).toContain('href="/"'); // "Go back" goes home, not to the login page
    }
  });

  it('a bad ?month= falls back to this month on every page instead of erroring', async () => {
    const { get } = await setup();
    for (const url of ['/?month=2026-13', '/entries?month=x', '/budgets?month=0000-01']) {
      expect((await get(url)).status, url).toBe(200);
    }
  });
});
