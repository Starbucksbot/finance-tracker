import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createRepo } from '../src/db/repo.js';
import { signIn } from './helpers.js';

async function setup() {
  const s = await signIn();
  const repo = createRepo(s.db, s.userId);
  const id = (name: string) => repo.listCategories().find((c) => c.name === name)!.id;
  const spend = (date: string, cents: number, name: string) =>
    repo.createEntry({ date, amountCents: cents, categoryId: id(name), note: '' });
  const setLimit = (name: string, limit: string, month = '2026-03', htmx = false) =>
    s.post('/budgets', { categoryId: String(id(name)), month, limit }, htmx);
  return { ...s, repo, id, spend, setLimit };
}

describe('budgets page', () => {
  it('shows each status in words, with a native progress bar', async () => {
    const { get, repo, id, spend } = await setup();
    repo.setBudget(id('Rent'), '2026-03', 120000); spend('2026-03-01', 125000, 'Rent');       // over
    repo.setBudget(id('Groceries'), '2026-03', 35000); spend('2026-03-02', 31000, 'Groceries'); // 89 % → warn
    repo.setBudget(id('Transport'), '2026-03', 15000); spend('2026-03-03', 6100, 'Transport');  // ok
    spend('2026-03-04', 2780, 'Eating out');                                                    // no limit
    const html = (await get('/budgets?month=2026-03')).text;
    expect(html).toContain('Over by $50.00');
    expect(html).toContain('Almost there: $40.00 left');
    expect(html).toContain('On track: $89.00 left');
    expect(html).toContain('$27.80 spent, no limit');
    expect(html).toMatch(/<progress class="prog p-over" max="100" value="100"/);
    expect(html).toMatch(/<progress class="prog p-warn" max="100" value="89"/);
    expect(html).toMatch(/<progress class="prog p-ok" max="100" value="41"/);
    expect(html).toContain('Set a limit');
    expect(html).toContain('$1,621.00 of $1,700.00'); // spent 1250+310+61 of limits 1200+350+150
  });

  it('has a Budgets tab and month navigation', async () => {
    const { get } = await setup();
    const html = (await get('/budgets?month=2026-01')).text;
    expect(html).toContain('<span>Budgets</span>');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('href="/budgets?month=2025-12"');
    expect(html).toContain('January 2026');
    expect(html).not.toMatch(/\sstyle=/);
  });

  it('shows the edit form for ?edit=ID without JavaScript', async () => {
    const { get, id } = await setup();
    const html = (await get(`/budgets?month=2026-03&edit=${id('Rent')}`)).text;
    expect(html).toContain('name="limit"');
    expect(html).toContain('name="action" value="save"');
  });
});

describe('set and clear', () => {
  it('sets a limit (no-JS redirect) and replaces it later', async () => {
    const { setLimit, repo, id } = await setup();
    const res = await setLimit('Rent', '1,200');
    expect(res.status).toBe(303);
    expect(res.headers['location']).toBe('/budgets?month=2026-03');
    expect(repo.budgetProgress('2026-03').find((r) => r.categoryId === id('Rent'))?.limitCents).toBe(120000);
    await setLimit('Rent', '1300,50');
    expect(repo.budgetProgress('2026-03').find((r) => r.categoryId === id('Rent'))?.limitCents).toBe(130050);
  });

  it('htmx returns the whole refreshed view', async () => {
    const { setLimit } = await setup();
    const res = await setLimit('Rent', '800', '2026-03', true);
    expect(res.status).toBe(200);
    expect(res.text).toContain('id="budgets-view"');
    expect(res.text).toContain('$0.00 of $800.00');
  });

  it('removes a limit', async () => {
    const { post, repo, id, setLimit } = await setup();
    await setLimit('Rent', '800');
    await post('/budgets', { categoryId: String(id('Rent')), month: '2026-03', action: 'clear' });
    expect(repo.budgetProgress('2026-03').find((r) => r.categoryId === id('Rent'))?.limitCents).toBeNull();
  });

  it.each([['abc'], ['0'], ['-5'], [''], ['100000.01']])('rejects limit %j with a message', async (limit) => {
    const { setLimit, repo } = await setup();
    const res = await setLimit('Rent', limit);
    expect(res.status).toBe(400);
    expect(res.text).toContain('Enter an amount like 400');
    expect(repo.budgetProgress('2026-03').every((r) => r.limitCents === null)).toBe(true);
  });

  it('htmx errors re-render just that row, keeping what was typed', async () => {
    const { setLimit, id } = await setup();
    const res = await setLimit('Rent', 'oops', '2026-03', true);
    expect(res.status).toBe(400);
    expect(res.headers['hx-retarget']).toBe(`#budget-${id('Rent')}`);
    expect(res.text).toContain('value="oops"');
    expect(res.text).not.toContain('id="budgets-view"');
  });

  it('refuses income categories, unknown categories and bad months', async () => {
    const { post, id } = await setup();
    expect((await post('/budgets', { categoryId: String(id('Salary')), month: '2026-03', limit: '5' })).status).toBe(400);
    expect((await post('/budgets', { categoryId: '9999', month: '2026-03', limit: '5' })).status).toBe(400);
    expect((await post('/budgets', { categoryId: String(id('Rent')), month: '2026-13', limit: '5' })).status).toBe(400);
  });

  it('needs a CSRF token', async () => {
    const { app, cookie } = await setup();
    const res = await request(app).post('/budgets').set('Cookie', cookie).type('form').send({ categoryId: '1', month: '2026-03', limit: '5' });
    expect(res.status).toBe(403);
  });

  it('row fragments for inline editing', async () => {
    const { get, id, setLimit } = await setup();
    await setLimit('Rent', '800');
    const edit = await get(`/budgets/${id('Rent')}/edit?month=2026-03`, true);
    expect(edit.text).toContain('value="800.00"');
    expect(edit.text).toContain('Remove limit');
    expect(edit.text).not.toContain('<html');
    const row = await get(`/budgets/${id('Rent')}/row?month=2026-03`, true);
    expect(row.text).toContain('class="limit-btn"');
    expect((await get(`/budgets/${id('Rent')}/edit?month=2026-03`)).status).toBe(302); // plain browser → page
    expect((await get('/budgets/9999/edit?month=2026-03', true)).status).toBe(404);
  });
});

describe('copy last month', () => {
  it('copies only missing limits and says how many', async () => {
    const { post, repo, id } = await setup();
    repo.setBudget(id('Rent'), '2026-02', 100000);
    repo.setBudget(id('Groceries'), '2026-02', 30000);
    repo.setBudget(id('Rent'), '2026-03', 111111);
    const res = await post('/budgets/copy', { month: '2026-03' }, true);
    expect(res.text).toContain('Copied 1 limit from February.');
    const rows = repo.budgetProgress('2026-03');
    expect(rows.find((r) => r.categoryId === id('Rent'))?.limitCents).toBe(111111);
    expect(rows.find((r) => r.categoryId === id('Groceries'))?.limitCents).toBe(30000);
    const again = await post('/budgets/copy', { month: '2026-03' }, true);
    expect(again.text).toContain('Nothing new to copy from February.');
  });

  it('no-JS copy redirects with a notice', async () => {
    const { post, get, repo, id } = await setup();
    repo.setBudget(id('Rent'), '2026-02', 100000);
    const res = await post('/budgets/copy', { month: '2026-03' });
    expect(res.headers['location']).toBe('/budgets?month=2026-03&copied=1');
    expect((await get('/budgets?month=2026-03&copied=1')).text).toContain('Copied 1 limit from February.');
  });

  it('empty month: big copy button only when last month has budgets', async () => {
    const { get, repo, id } = await setup();
    expect((await get('/budgets?month=2026-03')).text).not.toContain("Copy February's budgets");
    repo.setBudget(id('Rent'), '2026-02', 100000);
    const html = (await get('/budgets?month=2026-03')).text;
    expect(html).toContain('No budgets for March 2026 yet');
    expect(html).toContain("Copy February's budgets");
  });

  it('copies across a year boundary', async () => {
    const { post, repo, id } = await setup();
    repo.setBudget(id('Rent'), '2025-12', 100000);
    expect((await post('/budgets/copy', { month: '2026-01' }, true)).text).toContain('Copied 1 limit from December.');
  });
});
