import Database from 'better-sqlite3';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { loadMigrations, migrate, openDb } from '../src/db/index.js';
import { createAuthRepo, createRepo } from '../src/db/repo.js';
import { addUser, attempt, cookieOf, makeApp, signInAs } from './helpers.js';

/** One app, three people: "me" (from makeApp), sam and jo. */
async function household() {
  const ctx = makeApp();
  addUser(ctx.db, 'sam', 'sam-password-1', 'Sam');
  addUser(ctx.db, 'jo', 'jo-password-1', 'Jo');
  const me = await signInAs(ctx, 'me', 'correct horse battery');
  const sam = await signInAs(ctx, 'sam', 'sam-password-1');
  const jo = await signInAs(ctx, 'jo', 'jo-password-1');
  const catId = async (who: typeof me, name: string) => {
    const html = (await who.get('/entries/new?month=2026-03')).text;
    const m = new RegExp(`value="(\\d+)"[^>]*>\\s*<span><i class="dot"></i>${name}<`).exec(html);
    if (!m) throw new Error(`no ${name} chip`);
    return m[1] as string;
  };
  return { ...ctx, me, sam, jo, catId };
}

describe('accounts: each person sees only their own money', () => {
  it('every account starts with its own starter categories', async () => {
    const h = await household();
    const mine = await h.catId(h.me, 'Groceries');
    const sams = await h.catId(h.sam, 'Groceries');
    expect(mine).not.toBe(sams);
  });

  it("entries, totals, budgets and CSV never include anyone else's", async () => {
    const h = await household();
    const post = await h.sam.post('/entries', {
      type: 'expense', amount: '777.77', date: '2026-03-10', categoryId: await h.catId(h.sam, 'Rent'), note: 'sams-secret', month: '2026-03',
    });
    expect(post.status).toBe(303);
    expect((await h.sam.get('/entries?month=2026-03')).text).toContain('sams-secret');
    for (const who of [h.me, h.jo]) {
      for (const page of ['/entries?month=2026-03', '/?month=2026-03', '/budgets?month=2026-03', '/export.csv?from=2026-03&to=2026-03']) {
        const res = await who.get(page);
        expect(res.status, page).toBe(200);
        expect(res.text, page).not.toContain('sams-secret');
        expect(res.text, page).not.toContain('777.77');
      }
    }
  });

  it("can't open, edit or delete someone else's entry by its number", async () => {
    const h = await household();
    await h.sam.post('/entries', {
      type: 'expense', amount: '5', date: '2026-03-10', categoryId: await h.catId(h.sam, 'Rent'), note: 'x', month: '2026-03',
    });
    const id = (h.db.prepare('SELECT id FROM entries').get() as { id: number }).id;
    expect((await h.jo.get(`/entries/${id}/edit`)).status).toBe(404);
    expect((await h.jo.post(`/entries/${id}`, { type: 'expense', amount: '1', date: '2026-03-10', categoryId: await h.catId(h.jo, 'Rent'), month: '2026-03' })).status).toBe(404);
    expect((await h.jo.post(`/entries/${id}/delete`, { month: '2026-03' })).status).toBe(404);
    expect(h.db.prepare('SELECT amount_cents FROM entries WHERE id = ?').get(id)).toEqual({ amount_cents: 500 });
  });

  it("can't file an entry, budget or edit under someone else's category", async () => {
    const h = await household();
    const samsRent = await h.catId(h.sam, 'Rent');
    expect((await h.jo.post('/entries', { type: 'expense', amount: '5', date: '2026-03-10', categoryId: samsRent, month: '2026-03' })).status).toBe(400);
    expect((await h.jo.post('/budgets', { categoryId: samsRent, month: '2026-03', limit: '100' })).status).toBe(400);
    expect((await h.jo.post(`/categories/${samsRent}`, { name: 'Hacked', color: '#5DCAA5' })).status).toBe(404);
    expect((await h.jo.post(`/categories/${samsRent}/archive`, {})).status).toBe(404);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM entries').get()).toEqual({ n: 0 });
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM budgets').get()).toEqual({ n: 0 });
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM categories WHERE name = 'Hacked'").get()).toEqual({ n: 0 });
  });

  it('two people can each have a category with the same name', async () => {
    const h = await household();
    expect((await h.sam.post('/categories', { name: 'Dog', kind: 'expense', color: '#5DCAA5' })).status).toBe(303);
    expect((await h.jo.post('/categories', { name: 'dog', kind: 'expense', color: '#5DCAA5' })).status).toBe(303);
    expect((await h.jo.post('/categories', { name: 'DOG', kind: 'expense', color: '#5DCAA5' })).status).toBe(400);
  });

  it('the repo itself refuses cross-account writes (backstop under the routes)', () => {
    const db = openDb(':memory:');
    const a = addUser(db, 'aa');
    const b = addUser(db, 'bb');
    const ra = createRepo(db, a);
    const rb = createRepo(db, b);
    const aCat = ra.listCategories()[0]!.id;
    expect(() => rb.createEntry({ date: '2026-03-01', amountCents: 1, categoryId: aCat, note: '' })).toThrow();
    const e = ra.createEntry({ date: '2026-03-01', amountCents: 100, categoryId: aCat, note: '' });
    expect(rb.getEntry(e)).toBeUndefined();
    expect(rb.updateEntry(e, { date: '2026-03-01', amountCents: 1, categoryId: rb.listCategories()[0]!.id, note: '' })).toBe(false);
    expect(ra.updateEntry(e, { date: '2026-03-01', amountCents: 1, categoryId: rb.listCategories()[0]!.id, note: '' })).toBe(false);
    expect(rb.deleteEntryForUndo(e)).toBeUndefined();
    expect(ra.getEntry(e)).toBeDefined();
    rb.setBudget(aCat, '2026-03', 500);
    expect(db.prepare('SELECT COUNT(*) AS n FROM budgets').get()).toEqual({ n: 0 });
    expect(rb.setArchived(aCat, true)).toBe(false);
    expect(ra.getEntry(e)?.amountCents).toBe(100);
  });
});

describe('accounts: signing in', () => {
  it('each person signs in with their own name and password', async () => {
    const { app, db } = makeApp();
    addUser(db, 'sam', 'sam-password-1');
    expect((await attempt(app, 'sam-password-1', undefined, 'sam')).res.status).toBe(302);
    expect((await attempt(app, 'sam-password-1', undefined, 'SAM ')).res.status).toBe(302); // case and spaces forgiven
    expect((await attempt(app, 'sam-password-1', undefined, 'me')).res.status).toBe(401); // someone else's password
    expect((await attempt(app, 'sam-password-1', undefined, 'nobody')).res.status).toBe(401);
  });

  it('an unknown name gets the same answer as a wrong password', async () => {
    const { app } = makeApp();
    const a = (await attempt(app, 'whatever', undefined, 'me')).res;
    const b = (await attempt(app, 'whatever', undefined, 'ghost')).res;
    expect(a.status).toBe(b.status);
    const strip = (t: string) => t.replace(/[0-9a-f]{64,}/g, 'TOKEN').replace(/value="(me|ghost)"/, '');
    expect(strip(a.text)).toBe(strip(b.text));
  });

  it('More shows who is signed in', async () => {
    const h = await household();
    expect((await h.sam.get('/more')).text).toContain('Signed in as <strong>Sam</strong>');
  });

  it('a new password or removing the account signs that person out, nobody else', async () => {
    const h = await household();
    const auth = createAuthRepo(h.db);
    auth.setPasswordHash(auth.getUserByUsername('sam')!.id, 'x');
    expect((await h.sam.get('/')).status).toBe(302);
    expect((await h.jo.get('/')).status).toBe(200);
    auth.deleteUser(auth.getUserByUsername('jo')!.id);
    expect((await h.jo.get('/')).status).toBe(302);
    expect((await h.me.get('/')).status).toBe(200);
  });

  it('removing an account deletes all of its data and nothing else', async () => {
    const h = await household();
    await h.jo.post('/entries', { type: 'expense', amount: '5', date: '2026-03-10', categoryId: await h.catId(h.jo, 'Rent'), month: '2026-03' });
    await h.me.post('/entries', { type: 'expense', amount: '6', date: '2026-03-10', categoryId: await h.catId(h.me, 'Rent'), month: '2026-03' });
    await h.jo.post('/budgets', { categoryId: await h.catId(h.jo, 'Rent'), month: '2026-03', limit: '100' });
    const auth = createAuthRepo(h.db);
    expect(auth.deleteUser(auth.getUserByUsername('jo')!.id)).toBe(true);
    expect(h.db.prepare('SELECT amount_cents FROM entries').all()).toEqual([{ amount_cents: 600 }]);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM budgets').get()).toEqual({ n: 0 });
    expect(auth.listUsers().map((u) => u.username)).toEqual(['me', 'sam']);
  });

  it('a session from the old shared password no longer works', async () => {
    const { app, db } = makeApp();
    const { res } = await attempt(app, 'correct horse battery');
    const cookie = (cookieOf(res) ?? '').split(';')[0] as string;
    const sid = decodeURIComponent(cookie.split('=')[1] ?? '').slice(2).split('.')[0] as string;
    db.prepare('UPDATE sessions SET data = ? WHERE sid = ?').run(JSON.stringify({ cookie: { expires: null }, authed: true, csrf: 'a' }), sid);
    expect((await request(app).get('/').set('Cookie', cookie)).status).toBe(302);
  });
});

describe('accounts: upgrading a database from before accounts', () => {
  it('keeps every row, and the first account takes over the old data', () => {
    const db = new Database(':memory:');
    // Build a version-2 database the way the previous release did.
    migrate(db, loadMigrations().slice(0, 2));
    db.prepare("INSERT INTO categories (name, kind) VALUES ('Groceries', 'expense'), ('Salary', 'income')").run();
    db.prepare("INSERT INTO entries (date, amount_cents, category_id, note) VALUES ('2026-03-01', 1234, 1, 'old')").run();
    db.prepare("INSERT INTO budgets (category_id, month, limit_cents) VALUES (1, '2026-03', 5000)").run();
    db.prepare("INSERT INTO sessions VALUES ('s', '{\"authed\":true}', 9999999999999)").run();
    db.pragma('foreign_keys = ON');

    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(loadMigrations().length);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 });
    expect(db.pragma('foreign_key_check')).toEqual([]);

    const auth = createAuthRepo(db);
    const first = auth.createUser({ username: 'me', displayName: 'Me', passwordHash: 'h' });
    expect(first).toMatchObject({ ok: true, adoptedExisting: true });
    const second = auth.createUser({ username: 'sam', displayName: 'Sam', passwordHash: 'h' });
    expect(second).toMatchObject({ ok: true, adoptedExisting: false });

    const mine = createRepo(db, (first as { id: number }).id);
    expect(mine.listCategories().map((c) => c.name).sort()).toEqual(['Groceries', 'Salary']);
    expect(mine.listEntries('2026-03').map((e) => e.note)).toEqual(['old']);
    // the old entry now belongs to the first account through its own user_id too
    const oldId = mine.listEntries('2026-03')[0]!.id;
    expect(mine.getEntry(oldId)?.note).toBe('old');
    expect(db.prepare('SELECT user_id FROM entries WHERE id = ?').get(oldId)).toEqual({ user_id: (first as { id: number }).id });
    expect(mine.budgetProgress('2026-03').find((b) => b.name === 'Groceries')?.limitCents).toBe(5000);
    const sams = createRepo(db, (second as { id: number }).id);
    expect(sams.listCategories()).toHaveLength(10);
    expect(sams.listEntries('2026-03')).toEqual([]);
  });
});
