// One-request saves on Home (2026-12-25): a save in a sheet over Home sends Home's view back
// with its toast (no second GET of Home); cards and loans say what happened in a toast, on Home
// and on the Money tab.
import { describe, expect, it } from 'vitest';
import { createRepo, type Repo } from '../src/db/repo.js';
import { homeMonthOf } from '../src/routes/overview.js';
import { makeRouteCtx } from '../src/routes/ctx.js';
import { addUser, makeApp, signInAs } from './helpers.js';

const TODAY = '2026-12-17';

async function app() {
  let t = Date.now(); // sign in on the real clock, then move the app's clock
  const ctx = makeApp({ TZ: 'UTC' }, undefined, () => t);
  addUser(ctx.db, 'sam', 'sam-password-1', 'Sam');
  const me = await signInAs(ctx, 'me', 'correct horse battery');
  const sam = await signInAs(ctx, 'sam', 'sam-password-1');
  t = Date.parse(`${TODAY}T12:00:00Z`);
  const samId = (ctx.db.prepare("SELECT id FROM users WHERE username = 'sam'").get() as { id: number }).id;
  return { ...ctx, me, sam, repo: createRepo(ctx.db, ctx.userId), samRepo: createRepo(ctx.db, samId) };
}

const cat = (r: Repo, name: string): string => String(r.listCategories().find((c) => c.name === name)!.id);
function acct(r: Repo, input: Parameters<Repo['createAccount']>[0]): number {
  const res = r.createAccount(input, TODAY);
  if (!res.ok) throw new Error(`createAccount: ${res.error}`);
  return res.id;
}
const entry = (r: Repo, over: Record<string, string> = {}) => ({
  type: 'expense', amount: '12.50', date: TODAY, categoryId: cat(r, 'Groceries'), note: 'Milk', month: '2026-12', repeat: 'never', accountId: '', ...over,
});
const NO_INLINE = /\sstyle=|\son[a-z]+=|<script(?![^>]*\bsrc=)/;

describe('homeMonthOf', () => {
  const ctx = makeRouteCtx({ TZ: 'UTC', CURRENCY: 'USD' } as never, {} as never, () => Date.parse(`${TODAY}T12:00:00Z`));
  it.each([
    ['/', '2026-12'],
    ['/?month=2026-02', '2026-02'],
    ['/?month=bad', '2026-12'],
  ])('%s → %s', (back, month) => {
    expect(homeMonthOf(ctx, back)).toBe(month);
  });
  it.each([null, '/entries', '/budgets?month=2026-02', '/savings', '/progress'])('%s is not Home', (back) => {
    expect(homeMonthOf(ctx, back)).toBeNull();
  });
});

describe('an entry saved over Home', () => {
  it('sends Home back with the toast in the same response (no entriesChanged, no second GET)', async () => {
    const h = await app();
    const res = await h.me.post('/entries', { ...entry(h.repo), back: '/' }, true);
    expect(res.status).toBe(200);
    expect(res.headers['hx-trigger']).toBe('closeSheet'); // not entriesChanged: nothing fetches Home again
    expect(res.headers['hx-retarget']).toBe('#home-view');
    expect(res.headers['hx-reswap']).toBe('outerHTML');
    expect(res.headers['hx-replace-url']).toBeUndefined();
    expect(res.text.trimStart().startsWith('<div id="home-view">')).toBe(true);
    expect(res.text).not.toContain('<html');
    expect(res.text).not.toContain('data-refresh'); // the refresher stays on the page, outside the view
    expect(res.text).toContain('data-pace="this"');
    expect(res.text).toContain('data-days="');
    expect(res.text).not.toContain('is-anim'); // the chart doesn't draw itself in again
    expect(res.text).toContain('<div id="toast" hx-swap-oob="innerHTML">');
    expect(res.text).toContain('Saved · $12.50 Groceries');
    // the new numbers are in it
    expect(res.text).toMatch(/Money out<\/small><strong>\$12\.50<\/strong>/);
    // "Nothing spent today" goes back to Home, not to the POST's own address
    expect(res.text).not.toContain('name="back" value="/entries"');
    expect(res.text).not.toMatch(NO_INLINE);
  });

  it('is the same view the page itself shows', async () => {
    const h = await app();
    const res = await h.me.post('/entries', { ...entry(h.repo), back: '/' }, true);
    const page = (await h.me.get('/')).text;
    const view = (html: string): string => html.slice(html.indexOf('<div id="home-view">'), html.indexOf('</main>')).trim();
    expect(view(res.text.slice(0, res.text.indexOf('<div id="toast"')))).toBe(view(page));
  });

  it('keeps the month Home was showing', async () => {
    const h = await app();
    const res = await h.me.post('/entries', { ...entry(h.repo, { date: '2026-11-03', month: '2026-11' }), back: '/?month=2026-11' }, true);
    expect(res.headers['hx-retarget']).toBe('#home-view');
    expect(res.text).toContain('<h1>November 2026</h1>');
    expect(res.text).toContain('Saved · $12.50 Groceries');
  });

  it('a delete from Home: Home comes back with Undo; Undo sends Home back again', async () => {
    const h = await app();
    const id = h.repo.createEntry({ date: TODAY, amountCents: 1_250, categoryId: Number(cat(h.repo, 'Groceries')), note: '' });
    const del = await h.me.post(`/entries/${id}/delete`, { month: '2026-12', back: '/' }, true);
    expect(del.headers['hx-retarget']).toBe('#home-view');
    expect(del.text).toContain('>Undo</button>');
    const token = /name="token" value="([^"]+)"/.exec(del.text)![1]!;
    const undo = await h.me.post('/entries/undo', { token, back: '/' }, true);
    expect(undo.headers['hx-retarget']).toBe('#home-view');
    expect(undo.text).toContain('Restored · $12.50 Groceries');
    expect(undo.text).toMatch(/Money out<\/small><strong>\$12\.50<\/strong>/);
  });

  it('other pages keep their own way: Entries swaps its list, Budgets reloads itself', async () => {
    const h = await app();
    const e = await h.me.post('/entries', { ...entry(h.repo), back: '/entries?month=2026-12' }, true);
    expect(e.headers['hx-retarget']).toBe('#entries-view');
    const b = await h.me.post('/entries', { ...entry(h.repo), back: '/budgets' }, true);
    expect(b.headers['hx-retarget']).toBe('#toast');
    expect(JSON.parse(b.headers['hx-trigger'] as string)).toEqual({ entriesChanged: true, closeSheet: true });
    // Home still has its refresher (coming back to the app reloads the numbers)
    expect((await h.me.get('/')).text).toContain('hx-trigger="entriesChanged from:body" hx-target="#home-view" hx-select="#home-view"');
  });

  it('without JavaScript it still goes back to Home (303)', async () => {
    const h = await app();
    const res = await h.me.post('/entries', { ...entry(h.repo), back: '/' });
    expect([res.status, res.headers['location']]).toEqual([303, '/']);
  });

  it('shows only the person\'s own numbers', async () => {
    const h = await app();
    h.samRepo.createEntry({ date: TODAY, amountCents: 987_654, categoryId: Number(cat(h.samRepo, 'Rent')), note: 'sam-secret' });
    const res = await h.me.post('/entries', { ...entry(h.repo), back: '/' }, true);
    expect(res.text).not.toContain('9,876.54');
    expect(res.text).not.toContain('sam-secret');
  });
});

describe('cards and loans say what happened', () => {
  it('a payment from Home: "Paid $45.00 to Visa · $1,797.50 still owed" and Home in one response', async () => {
    const h = await app();
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 184_250 });
    const res = await h.me.post(`/savings/debts/${visa}/pay?from=home`, { amount: '45', date: TODAY, from: '', note: '' }, true);
    expect(res.status).toBe(200);
    expect([res.headers['hx-trigger'], res.headers['hx-retarget'], res.headers['hx-reswap']]).toEqual(['closeSheet', '#home-view', 'outerHTML']);
    expect(res.text).toContain('Paid $45.00 to Visa · $1,797.50 still owed');
    expect(res.text).toMatch(/Visa<\/span><b>\$1,797\.50<\/b>/);
    expect(res.text).not.toMatch(NO_INLINE);
  });

  it('a payment that clears it says so', async () => {
    const h = await app();
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 4_500 });
    const res = await h.me.post(`/savings/debts/${visa}/pay`, { amount: '45', date: TODAY, from: '', note: '' }, true);
    expect(res.text).toContain('Paid $45.00 to Visa · paid off');
  });

  it('on the Money tab: the Money view and the toast together, as before plus the toast', async () => {
    const h = await app();
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 184_250 });
    const pay = await h.me.post(`/savings/debts/${visa}/pay`, { amount: '45', date: TODAY, from: '', note: '' }, true);
    expect(pay.headers['hx-trigger']).toBe('closeSheet');
    expect(pay.headers['hx-retarget']).toBeUndefined(); // the form's own target, #savings-view
    expect(pay.text).toContain('<div id="savings-view">');
    expect(pay.text).toContain('<div id="toast" hx-swap-oob="innerHTML">');
    expect(pay.text).toContain('Paid $45.00 to Visa · $1,797.50 still owed');
    const interest = await h.me.post(`/savings/debts/${visa}/interest`, { amount: '12.34', date: '2026-12-05', note: '' }, true);
    expect(interest.text).toContain('Interest added · Visa');
    const edit = await h.me.post(`/savings/debts/${visa}`, { name: 'Visa Gold', owed: '1809.84', rate: '', minimum: '', plan: '', dueDay: '', color: '#F09595' }, true);
    expect(edit.text).toContain('Saved · Visa Gold');
    const goal = await h.me.post(`/savings/debts/${visa}/goal`, { name: '', byMonth: '' }, true);
    expect(goal.text).toContain('Goal saved · Visa Gold');
  });

  it('the same toasts from Home', async () => {
    const h = await app();
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 50_000 });
    const interest = await h.me.post(`/savings/debts/${visa}/interest?from=home`, { amount: '12.34', date: '2026-12-05', note: '' }, true);
    expect(interest.headers['hx-retarget']).toBe('#home-view');
    expect(interest.text).toContain('Interest added · Visa');
    const goal = await h.me.post(`/savings/debts/${visa}/goal?from=home`, { name: '', byMonth: '' }, true);
    expect(goal.text).toContain('Goal saved · Visa');
  });

  it('a name is escaped in the toast', async () => {
    const h = await app();
    const visa = acct(h.repo, { name: '<b>Visa</b>', kind: 'card', openingCents: 50_000 });
    const res = await h.me.post(`/savings/debts/${visa}/pay`, { amount: '1', date: TODAY, from: '', note: '' }, true);
    expect(res.text).toContain('to &lt;b&gt;Visa&lt;/b&gt;');
  });
});

describe('the triggers that open a sheet name it', () => {
  it('the Add button, entry rows and card rows carry data-sheet-title', async () => {
    const h = await app();
    acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 50_000 });
    h.repo.createEntry({ date: TODAY, amountCents: 1_250, categoryId: Number(cat(h.repo, 'Groceries')), note: '' });
    const home = (await h.me.get('/')).text;
    expect(home).toMatch(/class="fab"[^>]*data-sheet-title="Add entry"/);
    expect(home).toMatch(/hx-get="\/savings\/debts\/\d+\?from=home" hx-target="#sheet-body" data-sheet-title="Visa"/);
    const entries = (await h.me.get('/entries')).text;
    expect(entries).toMatch(/hx-get="\/entries\/\d+\/edit[^"]*" hx-target="#sheet-body" data-sheet-title="Edit entry"/);
    const money = (await h.me.get('/savings')).text;
    expect(money).toMatch(/hx-get="\/savings\/debts\/\d+" hx-target="#sheet-body" data-sheet-title="Visa"/);
    expect(money).toMatch(/hx-get="\/savings\/debts\/\d+\/pay" hx-target="#sheet-body" data-sheet-title="Pay Visa"/);
  });
});
