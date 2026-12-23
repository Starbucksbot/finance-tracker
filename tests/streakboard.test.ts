import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/index.js';
import { createAuthRepo, createRepo, createStreakBoardRepo, type Repo } from '../src/db/repo.js';
import { addUser, makeApp, signInAs } from './helpers.js';

const cat = (r: Repo, name: string): number => {
  const c = r.listCategories({ includeArchived: true }).find((x) => x.name === name);
  if (!c) throw new Error(`no category ${name}`);
  return c.id;
};

function people() {
  const db = openDb(':memory:');
  const auth = createAuthRepo(db);
  const mk = (u: string, name: string, tz: string | null = null): number => {
    const res = auth.createUser({ username: u, displayName: name, passwordHash: 'h' });
    if (!res.ok) throw new Error('dup');
    if (tz) auth.setPreferences(res.id, { currency: 'USD', timeZone: tz });
    return res.id;
  };
  const ids = { ann: mk('ann', 'Ann'), ben: mk('ben', 'Ben', 'Pacific/Auckland'), cal: mk('cal', 'Cal') };
  return { db, ids, repo: (id: number) => createRepo(db, id), board: createStreakBoardRepo(db) };
}

describe('streak board (repo)', () => {
  it('empty for someone who has not opted in; only opted-in people; only names and numbers', () => {
    const { ids, repo, board } = people();
    const ann = repo(ids.ann);
    const ben = repo(ids.ben);
    const cal = repo(ids.cal);
    for (const d of ['2026-12-20', '2026-12-21', '2026-12-22']) ann.checkIn(d);
    ben.checkIn('2026-12-22');
    ben.checkIn('2026-12-23'); // already the 23rd in Auckland
    cal.checkIn('2026-12-22');
    const todayFor = (tz: string | null): string => (tz === 'Pacific/Auckland' ? '2026-12-23' : '2026-12-22');

    expect(board.board(ids.ann, todayFor)).toEqual([]); // nobody opted in
    ann.setShareStreak(true);
    expect(ann.sharesStreak()).toBe(true);
    expect(cal.sharesStreak()).toBe(false);
    expect(board.board(ids.cal, todayFor)).toEqual([]); // cal hasn't opted in: sees nothing
    expect(board.board(ids.ann, todayFor)).toEqual([{ name: 'Ann', current: 3, longest: 3, me: true }]);

    ben.setShareStreak(true);
    const rows = board.board(ids.ben, todayFor);
    expect(rows).toEqual([
      { name: 'Ann', current: 3, longest: 3, me: false },
      { name: 'Ben', current: 2, longest: 2, me: true }, // counted on Ben's own "today"
    ]);
    for (const r of rows) expect(Object.keys(r).sort()).toEqual(['current', 'longest', 'me', 'name']);

    ann.setShareStreak(false);
    expect(board.board(ids.ann, todayFor)).toEqual([]);
    expect(board.board(ids.ben, todayFor).map((r) => r.name)).toEqual(['Ben']);
  });

  it('asks for each person\'s today in their own zone (server default = null)', () => {
    const { ids, repo, board } = people();
    repo(ids.ann).setShareStreak(true);
    repo(ids.ben).setShareStreak(true);
    const asked: Array<string | null> = [];
    board.board(ids.ann, (tz) => {
      asked.push(tz);
      return '2026-12-22';
    });
    expect(asked).toEqual([null, 'Pacific/Auckland']);
    expect(board.board(9999, () => '2026-12-22')).toEqual([]); // nobody
  });
});

describe('streak board (pages)', () => {
  async function three() {
    let t = Date.now();
    const ctx = makeApp({ TZ: 'UTC' }, undefined, () => t);
    addUser(ctx.db, 'sam', 'sam-password-1', 'Sam Lee');
    addUser(ctx.db, 'kim', 'kim-password-1', 'Kim Park');
    const me = await signInAs(ctx, 'me', 'correct horse battery');
    const sam = await signInAs(ctx, 'sam', 'sam-password-1');
    const kim = await signInAs(ctx, 'kim', 'kim-password-1');
    const id = (u: string): number => (ctx.db.prepare('SELECT id FROM users WHERE username = ?').get(u) as { id: number }).id;
    t = Date.parse('2026-12-22T15:00:00Z');
    return { ...ctx, me, sam, kim, myRepo: createRepo(ctx.db, ctx.userId), samRepo: createRepo(ctx.db, id('sam')), kimRepo: createRepo(ctx.db, id('kim')) };
  }

  it('opt in from Settings; Progress shows the board only to people who opted in; nothing else leaks', async () => {
    const h = await three();
    // Sam has private data that must never show on anyone else's page
    h.samRepo.createCategory({ name: 'Zzhidden', kind: 'expense', color: '#123456' });
    h.samRepo.createEntry({ date: '2026-12-21', amountCents: 98_765, categoryId: cat(h.samRepo, 'Zzhidden'), note: 'secret-note-xyz' });
    h.samRepo.createEntry({ date: '2026-12-22', amountCents: 4_321, categoryId: cat(h.samRepo, 'Groceries'), note: 'other-note' });
    h.kimRepo.checkIn('2026-12-22');
    for (const d of ['2026-12-18', '2026-12-19', '2026-12-20', '2026-12-21', '2026-12-22']) h.myRepo.checkIn(d);

    // not opted in: no board, only the hint
    let page = (await h.me.get('/progress')).text;
    expect(page).not.toContain('Household streaks');
    expect(page).toContain('href="/settings#streaks"');
    expect(page).not.toContain('Sam Lee');

    const settings = (await h.sam.get('/settings')).text;
    expect(settings).toContain('Show my streak to the others');
    expect(settings).toMatch(/name="share" value="1">/); // unchecked
    const on = await h.sam.post('/settings/streak', { share: '1' });
    expect(on.status).toBe(303);
    expect(on.headers['location']).toBe('/settings?saved=streak#streaks');
    expect((await h.sam.get('/settings?saved=streak')).text).toMatch(/name="share" value="1" checked>/);

    // Sam opted in, I didn't: still nothing for me
    page = (await h.me.get('/progress')).text;
    expect(page).not.toContain('Sam Lee');
    expect(page).not.toContain('Household streaks');

    await h.me.post('/settings/streak', { share: '1' });
    page = (await h.me.get('/progress')).text;
    expect(page).toContain('Household streaks');
    const board = /<ul class="board">([\s\S]*?)<\/ul>/.exec(page)?.[1] ?? '';
    expect(board).toContain('Sam Lee');
    expect(board).toContain('(you)');
    expect(board).not.toContain('Kim Park'); // never opted in
    expect(page).not.toContain('Kim Park');
    // only the names and the two numbers per person
    const rows = [...board.matchAll(/<li class="board-row( me)?">([\s\S]*?)<\/li>/g)].map((m) => m[2]!.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    expect(rows).toEqual(['me (you) 5 now 5 best', 'Sam Lee 2 now 2 best']);
    for (const leak of ['Zzhidden', 'secret-note-xyz', 'other-note', '987.65', '43.21']) {
      expect(page, leak).not.toContain(leak);
    }
    const section = /<section class="panel" aria-labelledby="h-board">([\s\S]*?)<\/section>/.exec(page)?.[1] ?? '';
    expect(section).toContain('Sam Lee');
    for (const leak of ['2026-12', 'Dec ', '$', 'Groceries']) expect(section, leak).not.toContain(leak); // no dates, amounts, categories

    // Sam turns it off: gone from my board, and Sam no longer sees the board
    await h.sam.post('/settings/streak', {});
    page = (await h.me.get('/progress')).text;
    expect(page).not.toContain('Sam Lee');
    expect((await h.sam.get('/progress')).text).not.toContain('Household streaks');
  });

  it('CSRF and validation on the toggle', async () => {
    const h = await three();
    const noToken = await request(h.app).post('/settings/streak').set('Cookie', h.me.cookie).type('form').send({ share: '1' });
    expect(noToken.status).toBe(403);
    const bad = await h.me.post('/settings/streak', { share: 'yes' });
    expect(bad.status).toBe(400);
    expect(h.myRepo.sharesStreak()).toBe(false);
    expect((await request(h.app).post('/settings/streak').type('form').send({ share: '1' })).status).toBe(403);
  });
});
