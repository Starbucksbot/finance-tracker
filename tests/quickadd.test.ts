import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRepo, type Repo, type UndoEntry } from '../src/db/repo.js';
import { safeBack } from '../src/routes/ctx.js';
import { UNDO_TTL_MS, createUndoSigner } from '../src/undo.js';
import { PASSWORD, USERNAME, addUser, makeApp, signInAs } from './helpers.js';

// Quick add (global Add button, /add, Save & add another), favorites, category memory and
// delete-with-Undo (spec §3).

const T0 = Date.parse('2026-03-20T15:00:00Z'); // 2026-03-20 in America/New_York

async function twoPeople() {
  const clock = { t: T0 };
  const ctx = makeApp({}, undefined, () => clock.t);
  addUser(ctx.db, 'sam');
  const me = await signInAs(ctx, USERNAME, PASSWORD);
  const sam = await signInAs(ctx, 'sam', PASSWORD);
  const myRepo = createRepo(ctx.db, ctx.userId);
  const samId = (ctx.db.prepare("SELECT id FROM users WHERE username = 'sam'").get() as { id: number }).id;
  const samRepo = createRepo(ctx.db, samId);
  return { ...ctx, clock, me, sam, myRepo, samRepo, samId };
}

const cat = (r: Repo, name: string): number => r.listCategories({ includeArchived: true }).find((c) => c.name === name)!.id;

const entry = (r: Repo, name: string, cents: number, date: string, note = ''): number =>
  r.createEntry({ date, amountCents: cents, categoryId: cat(r, name), note });

const good = (r: Repo, over: Record<string, string> = {}) => ({
  type: 'expense', amount: '12.50', date: '2026-03-14', categoryId: String(cat(r, 'Groceries')), note: 'Milk', month: '2026-03', ...over,
});

describe('safeBack', () => {
  it.each(['/', '/budgets', '/budgets?month=2026-03', '/entries?month=2026-03', '/?month=2026-01', '/savings'])('accepts %s', (p) => {
    expect(safeBack(p)).toBe(p);
  });
  it.each([
    'https://evil.example/', 'http:/evil', '//evil.example', '///evil', '/\\evil.example', '\\\\evil', '/%2fevil', '/%5Cevil',
    'javascript:alert(1)', 'budgets', '', ' /budgets', '/a b', '/a\r\nLocation: x', '/' + 'a'.repeat(200), undefined, 42, ['/'],
  ])('rejects %j', (p) => {
    expect(safeBack(p)).toBeNull();
  });
});

describe('the Add button', () => {
  it('is on Home, Entries, Budgets and Savings, each listening to refresh its numbers; not on More', async () => {
    const h = await twoPeople();
    for (const [url, view] of [['/?month=2026-02', 'home-view'], ['/entries?month=2026-02', 'entries-view'], ['/budgets', 'budgets-view'], ['/savings', 'savings-view']] as const) {
      const html = (await h.me.get(url)).text;
      const back = encodeURIComponent(url);
      expect(html, url).toContain(`href="/add?back=${back}" hx-get="/add?back=${back}" hx-target="#sheet-body"`);
      expect(html, url).toContain(`hx-trigger="entriesChanged from:body" hx-target="#${view}" hx-select="#${view}"`);
      expect(html, url).toContain(`id="${view}"`);
      expect(html, url).toContain('id="toast" class="toast" role="status" aria-live="polite"');
      expect(html, url).not.toMatch(/\sstyle=|\son[a-z]+=|<script(?![^>]*\bsrc=)/);
    }
    expect((await h.me.get('/more')).text).not.toContain('href="/add');
  });

  it('/add is a full page without htmx and a sheet with it; amount first and focused, no category picked', async () => {
    const h = await twoPeople();
    const page = await h.me.get('/add?back=%2Fbudgets');
    expect(page.status).toBe(200);
    expect(page.text).toContain('<nav class="tabbar"');
    expect(page.text).toContain('name="back" value="/budgets"');
    expect(page.text).toContain('href="/budgets" data-close-sheet');
    const frag = (await h.me.get('/add?back=%2Fbudgets', true)).text;
    expect(frag).not.toContain('<html');
    expect(frag.indexOf('name="amount"')).toBeLessThan(frag.indexOf('name="type"'));
    expect(frag).toMatch(/name="amount"[^>]*autofocus/);
    expect(frag).not.toMatch(/name="categoryId" value="\d+" checked/);
    expect(frag).toContain('value="2026-03-20"'); // today, in the person's zone
    expect(frag).toContain('Save &amp; add another');
  });

  it('a bad back path is dropped, never echoed or followed', async () => {
    const h = await twoPeople();
    for (const evil of ['https://evil.example', '//evil.example', '/\\evil.example']) {
      const html = (await h.me.get(`/add?back=${encodeURIComponent(evil)}`)).text;
      expect(html).not.toContain('evil.example');
      expect(html).not.toContain('name="back"');
      const res = await h.me.post('/entries', { ...good(h.myRepo), back: evil });
      expect(res.status).toBe(303);
      expect(res.headers['location']).toBe('/entries?month=2026-03');
    }
  });

  it('saving from another page: stays there, refreshes it, closes the sheet, shows a toast', async () => {
    const h = await twoPeople();
    const res = await h.me.post('/entries', { ...good(h.myRepo), back: '/budgets?month=2026-03' }, true);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.headers['hx-trigger'] as string)).toEqual({ entriesChanged: true, closeSheet: true });
    expect(res.headers['hx-retarget']).toBe('#toast');
    expect(res.headers['hx-reswap']).toBe('innerHTML');
    expect(res.headers['hx-replace-url']).toBeUndefined();
    expect(res.text).toContain('Saved · $12.50 Groceries');
    expect(res.text).not.toContain('<html');
    expect(h.myRepo.listEntries('2026-03')).toHaveLength(1);
    // The refresh the page then makes is a normal GET of itself.
    const refresh = await h.me.get('/budgets?month=2026-03', true);
    expect(refresh.text).toContain('id="budgets-view"');
    expect(refresh.text).toContain('$12.50');
  });

  it('without JavaScript a save goes back to the page it came from (303)', async () => {
    const h = await twoPeople();
    const res = await h.me.post('/entries', { ...good(h.myRepo), back: '/savings' });
    expect(res.status).toBe(303);
    expect(res.headers['location']).toBe('/savings');
  });

  it('on the Entries page a save swaps the list for that month and still shows the toast', async () => {
    const h = await twoPeople();
    const res = await h.me.post('/entries', { ...good(h.myRepo, { date: '2026-01-05' }), back: '/entries?month=2026-03' }, true);
    expect(res.headers['hx-trigger']).toBe('closeSheet');
    expect(res.headers['hx-retarget']).toBe('#entries-view');
    expect(res.headers['hx-replace-url']).toBe('/entries?month=2026-01');
    expect(res.text).toContain('id="entries-view"');
    expect(res.text).toContain('hx-get="/entries?month=2026-01" hx-trigger="entriesChanged from:body"');
    expect(res.text).toContain('<div id="toast" hx-swap-oob="innerHTML">');
    expect(res.text).toContain('Saved · $12.50 Groceries');
  });

  it('a bad entry stays in the sheet (400) and keeps the back path', async () => {
    const h = await twoPeople();
    const res = await h.me.post('/entries', { ...good(h.myRepo, { amount: 'x' }), back: '/budgets' }, true);
    expect(res.status).toBe(400);
    expect(res.headers['hx-retarget']).toBe('#sheet-body');
    expect(res.text).toContain('name="back" value="/budgets"');
  });

  it('Save & add another keeps type and date, clears amount and note, shows the last save', async () => {
    const h = await twoPeople();
    const salary = String(cat(h.myRepo, 'Salary'));
    const res = await h.me.post('/entries', {
      ...good(h.myRepo, { type: 'income', categoryId: salary, amount: '900', date: '2026-03-02', note: 'March pay' }), back: '/', another: '1',
    }, true);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.headers['hx-trigger'] as string)).toEqual({ entriesChanged: true }); // the sheet stays open
    expect(res.headers['hx-retarget']).toBeUndefined(); // the form's own target: the sheet
    expect(res.text).toContain('Saved · $900.00 Salary');
    expect(res.text).toMatch(/value="income" checked/);
    expect(res.text).toContain('value="2026-03-02"');
    expect(res.text).toMatch(/name="amount"[^>]*value=""/);
    expect(res.text).toMatch(/id="entry-note"[^>]*value=""/);
    expect(res.text).not.toMatch(/name="categoryId" value="\d+" checked/);
    expect(res.text).toContain('name="back" value="/"');
    const plain = await h.me.post('/entries', { ...good(h.myRepo), back: '/budgets', another: '1' });
    expect(plain.status).toBe(303);
    const savedId = h.myRepo.listEntries('2026-03').find((e) => e.note === 'Milk')!.id;
    expect(plain.headers['location']).toBe(`/add?type=expense&date=2026-03-14&saved=${savedId}&back=%2Fbudgets`);
    const again = (await h.me.get(plain.headers['location'] as string)).text;
    expect(again).toContain('value="2026-03-14"');
    expect(again).toContain('Saved · $12.50 Groceries'); // without JavaScript too
    expect(h.myRepo.listEntries('2026-03')).toHaveLength(2);
  });

  it('?saved= only ever shows your own entry', async () => {
    const h = await twoPeople();
    const samsId = entry(h.samRepo, 'Rent', 98_765, '2026-03-01', 'Sams rent');
    for (const q of [`saved=${samsId}`, 'saved=abc', 'saved=-1', 'saved=99999999']) {
      const html = (await h.me.get(`/add?${q}`)).text;
      expect(html, q).not.toContain('987.65');
      expect(html, q).not.toContain('class="notice"');
    }
  });

  it('a category already chosen (editing, or a failed save) is marked so category memory leaves it alone', async () => {
    const h = await twoPeople();
    expect((await h.me.get('/add', true)).text).not.toContain('data-cat-picked');
    const id = entry(h.myRepo, 'Eating out', 450, '2026-03-14', 'Coffee');
    const edit = (await h.me.get(`/entries/${id}/edit`, true)).text;
    expect(edit).toMatch(/<form [^>]*class="sheet-form" data-cat-picked="1">/);
    const failed = await h.me.post('/entries', good(h.myRepo, { amount: 'abc', categoryId: String(cat(h.myRepo, 'Rent')) }), true);
    expect(failed.status).toBe(400);
    expect(failed.text).toMatch(/<form [^>]*class="sheet-form" data-cat-picked="1">/);
    // and app.js honours it
    const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
    expect(js).toContain("form.dataset.catPicked === '1') return;");
  });

  it('/add ignores a bad type or date', async () => {
    const h = await twoPeople();
    const html = (await h.me.get('/add?type=gift&date=2026-02-30', true)).text;
    expect(html).toMatch(/value="expense" checked/);
    expect(html).toContain('value="2026-03-20"');
  });

  it('the home-screen shortcuts are in the manifest', () => {
    const m = JSON.parse(readFileSync('public/manifest.webmanifest', 'utf8')) as { shortcuts: Array<{ name: string; url: string }> };
    expect(m.shortcuts.map((s) => [s.name, s.url])).toEqual([['Add expense', '/add'], ['Nothing spent today', '/progress']]);
  });
});

describe('category chips', () => {
  it('are ordered by use in the last 90 days, then by name; only hand-made entries count', async () => {
    const h = await twoPeople();
    const r = h.myRepo;
    for (let i = 0; i < 3; i++) entry(r, 'Transport', 100, '2026-03-01');
    entry(r, 'Rent', 100, '2026-03-01');
    entry(r, 'Rent', 100, '2026-03-02');
    for (let i = 0; i < 9; i++) entry(r, 'Shopping', 100, '2025-11-01'); // > 90 days ago
    // Repeating entries don't count.
    const rule = r.createRecurring({ kind: 'expense', amountCents: 100, categoryId: cat(r, 'Health'), note: '', cadence: 'weekly', day: 0, nextDate: '2026-01-04' });
    expect(rule.ok).toBe(true);
    r.postRecurring('2026-03-20');
    // Sam's habits are his own.
    for (let i = 0; i < 5; i++) entry(h.samRepo, 'Utilities', 100, '2026-03-01');
    const html = (await h.me.get('/add', true)).text;
    const order = [...html.matchAll(/data-kind="expense"[\s\S]*?<\/i>([^<]+)<\/span>/g)].map((m) => m[1]);
    expect(order.slice(0, 3)).toEqual(['Transport', 'Rent', 'Eating out']);
    expect(order).toHaveLength(8);
  });
});

describe('favorites', () => {
  it('are combos used 3+ times in 90 days, most used first, at most 6, one tap fills the form', async () => {
    const h = await twoPeople();
    const r = h.myRepo;
    for (let i = 0; i < 4; i++) entry(r, 'Eating out', 450, '2026-03-0' + (i + 1), 'Coffee');
    entry(r, 'Eating out', 450, '2026-03-09', ' coffee '); // same combo (case and spaces)
    for (let i = 0; i < 3; i++) entry(r, 'Transport', 275, '2026-03-1' + i, 'Bus');
    for (let i = 0; i < 2; i++) entry(r, 'Groceries', 1000, '2026-03-1' + i, 'Milk'); // only twice
    for (let i = 0; i < 3; i++) entry(r, 'Rent', 99, '2025-10-0' + (i + 1), 'Old'); // too long ago
    const html = (await h.me.get('/add', true)).text;
    const favs = [...html.matchAll(/data-fav-type="(\w+)" data-fav-cat="(\d+)"\s+data-fav-amount="([^"]*)" data-fav-note="([^"]*)"/g)]
      .map((m) => [m[1], Number(m[2]), m[3], m[4]]);
    expect(favs).toEqual([
      ['expense', cat(r, 'Eating out'), '4.50', expect.stringMatching(/^ ?[Cc]offee ?$/)],
      ['expense', cat(r, 'Transport'), '2.75', 'Bus'],
    ]);
    expect(html).toContain('Bus · $2.75');
    // None on the edit form, none for Sam.
    expect((await h.me.get(`/entries/${entry(r, 'Rent', 1, '2026-03-01')}/edit`, true)).text).not.toContain('data-fav-cat');
    expect((await h.sam.get('/add', true)).text).not.toContain('data-fav-cat');
  });

  it('skip repeating entries and hidden categories; cap at 6', async () => {
    const h = await twoPeople();
    const r = h.myRepo;
    const rule = r.createRecurring({ kind: 'expense', amountCents: 5000, categoryId: cat(r, 'Utilities'), note: 'Power', cadence: 'weekly', day: 0, nextDate: '2026-01-04' });
    expect(rule.ok).toBe(true);
    r.postRecurring('2026-03-20');
    for (let i = 0; i < 3; i++) entry(r, 'Health', 100, '2026-03-01', 'Pills');
    r.setArchived(cat(r, 'Health'), true);
    let html = (await h.me.get('/add', true)).text;
    expect(html).not.toContain('data-fav-cat');
    for (let k = 1; k <= 8; k++) for (let i = 0; i < 3; i++) entry(r, 'Shopping', k * 100, '2026-03-01');
    html = (await h.me.get('/add', true)).text;
    expect(html.match(/data-fav-cat=/g)).toHaveLength(6);
  });
});

describe('category memory', () => {
  it('lists recent notes with the category each was last used with, per type', async () => {
    const h = await twoPeople();
    const r = h.myRepo;
    entry(r, 'Groceries', 100, '2026-03-01', 'Costco');
    entry(r, 'Shopping', 100, '2026-03-02', 'costco '); // the latest use wins
    entry(r, 'Other income', 100, '2026-03-03', 'Costco'); // income remembers its own
    entry(r, 'Health', 100, '2026-03-03', 'Pharmacy');
    r.setArchived(cat(r, 'Health'), true); // hidden since: no fill
    entry(h.samRepo, 'Rent', 100, '2026-03-01', 'Sams secret note');
    const html = (await h.me.get('/add', true)).text;
    expect(html).toContain('list="entry-notes"');
    expect(html).toContain(`<option value="Costco" data-expense="${cat(r, 'Shopping')}" data-income="${cat(r, 'Other income')}"></option>`);
    expect(html).toContain('<option value="Pharmacy" data-expense="" data-income=""></option>');
    expect(html).not.toContain('Sams secret note');
  });

  it('escapes notes in the datalist and favorites', async () => {
    const h = await twoPeople();
    for (let i = 0; i < 3; i++) entry(h.myRepo, 'Groceries', 100, '2026-03-01', '"><img src=x onerror=alert(1)>');
    const html = (await h.me.get('/add', true)).text;
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&#34;&gt;&lt;img src=x');
  });
});

describe('delete with Undo', () => {
  async function deleted(h: Awaited<ReturnType<typeof twoPeople>>) {
    const r = h.myRepo;
    const acct = r.createAccount({ name: 'Visa', kind: 'card', openingCents: 0 }, '2026-03-01');
    if (!acct.ok) throw new Error('account');
    const rule = r.createRecurring({ kind: 'expense', amountCents: 1999, categoryId: cat(r, 'Shopping'), note: 'Gym', cadence: 'monthly', day: 1, nextDate: '2026-03-01' });
    if (!rule.ok) throw new Error('rule');
    r.postRecurring('2026-03-20');
    const posted = r.listEntries('2026-03').find((e) => e.recurringId === rule.id)!;
    const id = r.createEntry({ date: '2026-03-14', amountCents: 1250, categoryId: cat(r, 'Groceries'), note: 'Milk', accountId: acct.id });
    return { id, accountId: acct.id, posted, ruleId: rule.id };
  }
  const tokenOf = (html: string): string => /name="token" value="([^"]+)"/.exec(html)![1]!;
  const row = (h: { db: import('../src/db/index.js').Db }, id: number) =>
    h.db.prepare('SELECT id, user_id, kind, date, amount_cents, category_id, account_id, note, recurring_id FROM entries WHERE id = ?').get(id);

  it('deletes at once, shows "Deleted · Undo", and Undo puts it back exactly (same id, account, note)', async () => {
    const h = await twoPeople();
    const { id } = await deleted(h);
    const before = row(h, id);
    const del = await h.me.post(`/entries/${id}/delete`, { month: '2026-03', back: '/' }, true);
    expect(del.status).toBe(200);
    // from Home: Home's view comes back with the toast (one round trip)
    expect(del.headers['hx-trigger']).toBe('closeSheet');
    expect(del.headers['hx-retarget']).toBe('#home-view');
    expect(del.text).toContain('<div id="toast" hx-swap-oob="innerHTML">');
    expect(del.text).toContain('Deleted');
    expect(del.text).toContain('>Undo</button>');
    expect(del.text).toContain('name="back" value="/"');
    expect(row(h, id)).toBeUndefined();
    const undo = await h.me.post('/entries/undo', { token: tokenOf(del.text), back: '/' }, true);
    expect(undo.status).toBe(200);
    expect(undo.headers['hx-retarget']).toBe('#home-view');
    expect(undo.text).toContain('Restored · $12.50 Groceries');
    expect(row(h, id)).toEqual(before);
  });

  it('keeps the repeating-rule link, and drops it if the rule was deleted since', async () => {
    const h = await twoPeople();
    const { posted, ruleId } = await deleted(h);
    const t1 = tokenOf((await h.me.post(`/entries/${posted.id}/delete`, { month: '2026-03' }, true)).text);
    expect((await h.me.post('/entries/undo', { token: t1 }, true)).status).toBe(200);
    expect(h.myRepo.getEntry(posted.id)?.recurringId).toBe(ruleId);
    const t2 = tokenOf((await h.me.post(`/entries/${posted.id}/delete`, { month: '2026-03' }, true)).text);
    h.myRepo.deleteRecurring(ruleId);
    expect((await h.me.post('/entries/undo', { token: t2 }, true)).status).toBe(200);
    expect(h.myRepo.getEntry(posted.id)?.recurringId).toBeNull();
  });

  it('on the Entries page the toast comes out-of-band with the refreshed list', async () => {
    const h = await twoPeople();
    const { id } = await deleted(h);
    const del = await h.me.post(`/entries/${id}/delete`, { month: '2026-03' }, true);
    expect(del.headers['hx-retarget']).toBe('#entries-view');
    expect(del.text).toContain('<div id="toast" hx-swap-oob="innerHTML">');
    expect(del.text).toContain('>Undo</button>');
    const undo = await h.me.post('/entries/undo', { token: tokenOf(del.text) }, true);
    expect(undo.headers['hx-retarget']).toBe('#entries-view');
    expect(undo.text).toContain('Restored');
  });

  it('a second Undo with the same token does nothing (no duplicate)', async () => {
    const h = await twoPeople();
    const { id } = await deleted(h);
    const token = tokenOf((await h.me.post(`/entries/${id}/delete`, { month: '2026-03', back: '/' }, true)).text);
    expect((await h.me.post('/entries/undo', { token, back: '/' }, true)).status).toBe(200);
    const again = await h.me.post('/entries/undo', { token, back: '/' }, true);
    expect(again.status).toBe(400);
    expect(again.headers['hx-retarget']).toBe('#toast');
    expect(again.text).toContain('Couldn&#39;t undo');
    expect(h.myRepo.listEntries('2026-03').filter((e) => e.note === 'Milk')).toHaveLength(1);
  });

  it('a token is spent once: deleting the restored entry again does not revive the old token', async () => {
    const h = await twoPeople();
    const { id } = await deleted(h);
    const first = tokenOf((await h.me.post(`/entries/${id}/delete`, { month: '2026-03' }, true)).text);
    expect((await h.me.post('/entries/undo', { token: first }, true)).status).toBe(200);
    const restored = h.myRepo.listEntries('2026-03').find((e) => e.note === 'Milk')!;
    const second = tokenOf((await h.me.post(`/entries/${restored.id}/delete`, { month: '2026-03' }, true)).text);
    const replay = await h.me.post('/entries/undo', { token: first }, true);
    expect(replay.status).toBe(400);
    expect(h.myRepo.listEntries('2026-03').filter((e) => e.note === 'Milk')).toHaveLength(0);
    // the newer token still works
    expect((await h.me.post('/entries/undo', { token: second }, true)).status).toBe(200);
    expect(h.myRepo.listEntries('2026-03').filter((e) => e.note === 'Milk')).toHaveLength(1);
  });

  it('Undo works even when the deleted id was taken by a newer entry (anyone\'s)', async () => {
    const h = await twoPeople();
    const { id } = await deleted(h);
    const token = tokenOf((await h.me.post(`/entries/${id}/delete`, { month: '2026-03' }, true)).text);
    // the highest id was freed: SQLite hands it to the next entry, here Sam's
    const sams = createRepo(h.db, h.samId);
    const samEntry = sams.createEntry({ date: '2026-03-15', amountCents: 300, categoryId: cat(sams, 'Groceries'), note: 'Sam' });
    expect(samEntry).toBe(id);
    expect((await h.me.post('/entries/undo', { token }, true)).status).toBe(200);
    const back = h.myRepo.listEntries('2026-03').find((e) => e.note === 'Milk')!;
    expect(back).toMatchObject({ amountCents: 1250, date: '2026-03-14' });
    expect(back.id).not.toBe(id);
    expect(sams.getEntry(id)?.note).toBe('Sam'); // Sam's entry untouched
  });

  it('refuses a forged or edited token', async () => {
    const h = await twoPeople();
    const { id } = await deleted(h);
    const token = tokenOf((await h.me.post(`/entries/${id}/delete`, { month: '2026-03' }, true)).text);
    const [data, sig] = token.split('.') as [string, string];
    const payload = JSON.parse(Buffer.from(data, 'base64url').toString()) as { e: UndoEntry };
    payload.e.amountCents = 99_999;
    const edited = `${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${sig}`;
    const forged = createUndoSigner('x'.repeat(40), () => T0).sign(h.userId, payload.e);
    for (const t of [edited, forged, `${data}.`, data, 'garbage', '']) {
      expect((await h.me.post('/entries/undo', { token: t })).status, t).toBe(400);
    }
    expect(row(h, id)).toBeUndefined();
  });

  it("refuses another person's token (it can't be replayed into their account)", async () => {
    const h = await twoPeople();
    const { id } = await deleted(h);
    const token = tokenOf((await h.me.post(`/entries/${id}/delete`, { month: '2026-03' }, true)).text);
    expect((await h.sam.post('/entries/undo', { token }, true)).status).toBe(400);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM entries WHERE user_id = ?').get(h.samId)).toEqual({ n: 0 });
    expect(row(h, id)).toBeUndefined();
    // …and the owner can still use it.
    expect((await h.me.post('/entries/undo', { token }, true)).status).toBe(200);
  });

  it('refuses an expired token (after 10 minutes)', async () => {
    const h = await twoPeople();
    const { id } = await deleted(h);
    const token = tokenOf((await h.me.post(`/entries/${id}/delete`, { month: '2026-03' }, true)).text);
    h.clock.t += UNDO_TTL_MS + 1000;
    const res = await h.me.post('/entries/undo', { token });
    expect(res.status).toBe(400);
    expect(res.text).toContain('expired');
    expect(row(h, id)).toBeUndefined();
  });

  it("Sam can't delete my entry, and Undo needs a CSRF token", async () => {
    const h = await twoPeople();
    const { id } = await deleted(h);
    expect((await h.sam.post(`/entries/${id}/delete`, {}, true)).status).toBe(404);
    expect(row(h, id)).toBeDefined();
    const token = tokenOf((await h.me.post(`/entries/${id}/delete`, { month: '2026-03' }, true)).text);
    const res = await request(h.app).post('/entries/undo').set('Cookie', h.me.cookie).type('form').send({ token });
    expect(res.status).toBe(403);
    expect(row(h, id)).toBeUndefined();
  });

  it('a plain browser is sent back after Undo', async () => {
    const h = await twoPeople();
    const { id } = await deleted(h);
    const token = tokenOf((await h.me.post(`/entries/${id}/delete`, { month: '2026-03', back: '/budgets' }, true)).text);
    const res = await h.me.post('/entries/undo', { token, back: '/budgets' });
    expect(res.status).toBe(303);
    expect(res.headers['location']).toBe('/budgets');
  });
});

describe('undo tokens', () => {
  const e: UndoEntry = { id: 7, kind: 'expense', date: '2026-03-01', amountCents: 500, categoryId: 3, accountId: null, note: 'x', recurringId: null };

  it('round-trip for the same person before expiry only', () => {
    let t = 1_000_000;
    const s = createUndoSigner('k'.repeat(40), () => t);
    const tok = s.sign(1, e);
    const ticket = s.verify(tok, 1);
    expect(ticket?.entry).toEqual(e);
    expect(ticket?.nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(s.verify(s.sign(1, e), 1)?.nonce).not.toBe(ticket?.nonce); // a fresh one-time id per token
    expect(s.verify(tok, 2)).toBeNull();
    t += UNDO_TTL_MS - 1;
    expect(s.verify(tok, 1)?.entry).toEqual(e);
    t += 2;
    expect(s.verify(tok, 1)).toBeNull();
  });

  it('a different secret, a flipped bit or junk is refused', () => {
    const s = createUndoSigner('k'.repeat(40), () => 0);
    const tok = s.sign(1, e);
    expect(createUndoSigner('j'.repeat(40), () => 0).verify(tok, 1)).toBeNull();
    const flipped = tok.slice(0, -2) + (tok.at(-2) === 'A' ? 'B' : 'A') + tok.at(-1);
    expect(s.verify(flipped, 1)).toBeNull();
    for (const junk of [null, 1, '', '.', 'a.b.c', 'x'.repeat(3000)]) expect(s.verify(junk, 1)).toBeNull();
  });

  it('a validly signed but malformed payload is refused', () => {
    const s = createUndoSigner('k'.repeat(40), () => 0);
    const bad = s.sign(1, { ...e, kind: 'transfer' as never });
    expect(s.verify(bad, 1)).toBeNull();
  });
});
