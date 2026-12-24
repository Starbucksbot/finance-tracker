import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createRepo } from '../src/db/repo.js';
import { addUser, signIn } from './helpers.js';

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

describe('standing budgets (carry forward)', () => {
  it('a limit set in one month holds for the months after, not before', async () => {
    const { setLimit, get, repo, id, spend } = await setup();
    expect((await setLimit('Rent', '1,000', '2026-03')).status).toBe(303);
    const limit = (m: string) => repo.budgetProgress(m).find((r) => r.categoryId === id('Rent'))?.limitCents;
    expect(limit('2026-02')).toBeNull();
    expect(limit('2026-03')).toBe(100000);
    expect(limit('2026-07')).toBe(100000);
    expect(limit('2027-01')).toBe(100000); // across a year end
    spend('2026-05-03', 30000, 'Rent');
    const may = (await get('/budgets?month=2026-05')).text;
    expect(may).toContain('On track: $700.00 left');
    expect(may).not.toContain('No budgets for May 2026 yet');
    expect(may).not.toContain('Applies from'); // inherited, not set in May
    expect((await get('/budgets?month=2026-03')).text).toContain('Applies from March 2026 on');
  });

  it('a change applies from its month on; earlier months keep their own', async () => {
    const { setLimit, repo, id } = await setup();
    await setLimit('Rent', '1000', '2026-03');
    await setLimit('Rent', '1200', '2026-06');
    const limit = (m: string) => repo.budgetProgress(m).find((r) => r.categoryId === id('Rent'))?.limitCents;
    expect([limit('2026-03'), limit('2026-05'), limit('2026-06'), limit('2026-09')]).toEqual([100000, 100000, 120000, 120000]);
    // the same value as the one in force before: no duplicate row is stored
    await setLimit('Rent', '1000', '2026-06');
    expect(limit('2026-09')).toBe(100000);
    expect(repo.budgetProgress('2026-06').find((r) => r.categoryId === id('Rent'))?.limitFrom).toBe('2026-03');
  });

  it('"Applies from" shows only in the month a value starts, not in months that repeat it', async () => {
    const { get, repo, id, db } = await setup();
    const rent = id('Rent');
    // rows that repeat the value before them (e.g. kept from "Copy last month")
    const insert = db.prepare('INSERT INTO budgets (category_id, month, limit_cents) VALUES (?, ?, ?)');
    for (const m of ['2026-01', '2026-02', '2026-03']) insert.run(rent, m, 100000);
    const hint = async (m: string) => (await get(`/budgets?month=${m}`)).text.includes('Applies from');
    expect([await hint('2026-01'), await hint('2026-02'), await hint('2026-03')]).toEqual([true, false, false]);
    expect(repo.budgetProgress('2026-03').find((r) => r.categoryId === rent)?.limitFrom).toBe('2026-01');
    // January raised to match February's own row: February no longer starts anything
    repo.setBudget(rent, '2026-02', 200000);
    expect(await hint('2026-02')).toBe(true);
    repo.setBudget(rent, '2026-01', 200000);
    expect([await hint('2026-01'), await hint('2026-02')]).toEqual([true, false]);
  });

  it('Remove limit removes it from that month on (a NULL row), earlier months keep theirs', async () => {
    const { setLimit, post, get, repo, id, db } = await setup();
    await setLimit('Rent', '1000', '2026-03');
    const res = await post('/budgets', { categoryId: String(id('Rent')), month: '2026-05', action: 'clear' });
    expect(res.status).toBe(303);
    const limit = (m: string) => repo.budgetProgress(m).find((r) => r.categoryId === id('Rent'))?.limitCents;
    expect([limit('2026-04'), limit('2026-05'), limit('2026-12')]).toEqual([100000, null, null]);
    expect(db.prepare('SELECT month, limit_cents AS l FROM budgets ORDER BY month').all())
      .toEqual([{ month: '2026-03', l: 100000 }, { month: '2026-05', l: null }]);
    expect((await get('/budgets?month=2026-08')).text).toContain('No budgets for August 2026 yet');
    // setting it again later starts a new standing limit
    await setLimit('Rent', '900', '2026-10');
    expect([limit('2026-09'), limit('2026-10'), limit('2027-02')]).toEqual([null, 90000, 90000]);
  });

  it('archiving a category ends its standing limit after this month', async () => {
    const { setLimit, post, repo, id } = await setup();
    const rent = id('Rent');
    await setLimit('Rent', '1000', '2026-01');
    expect((await post(`/categories/${rent}/archive`, {})).status).toBeLessThan(400);
    expect(repo.getCategory(rent)?.archived).toBe(true);
    const limit = (m: string) => repo.budgetProgress(m).find((r) => r.categoryId === rent)?.limitCents ?? null;
    expect(limit('2026-01')).toBe(100000);
    expect(limit('2100-01')).toBeNull();
  });

  it('Copy last month is gone', async () => {
    const { post, get, repo, id } = await setup();
    repo.setBudget(id('Rent'), '2026-02', 100000);
    expect((await post('/budgets/copy', { month: '2026-03' }, true)).status).toBe(404);
    expect((await get('/budgets?month=2026-03')).text).not.toMatch(/Copy [A-Za-z]+'s budgets/);
  });

  it("another person's category can't be budgeted or rolled over", async () => {
    const s = await setup();
    const other = addUser(s.db, 'sam');
    const theirs = createRepo(s.db, other);
    const theirRent = theirs.listCategories().find((c) => c.name === 'Rent')!.id;
    const res = await s.post('/budgets', { categoryId: String(theirRent), month: '2026-03', limit: '5', rollover: '1' });
    expect(res.status).toBe(400);
    expect(s.db.prepare('SELECT COUNT(*) AS n FROM budgets').get()).toEqual({ n: 0 });
    expect(s.db.prepare('SELECT rollover_from AS r FROM categories WHERE id = ?').get(theirRent)).toEqual({ r: null });
    expect((await s.get(`/budgets/${theirRent}/edit?month=2026-03`, true)).status).toBe(404);
  });
});

describe('rollover', () => {
  it('the edit form has the toggle; ticking it turns rollover on from the shown month', async () => {
    const { get, post, repo, id, spend, db } = await setup();
    const form = (await get(`/budgets/${id('Groceries')}/edit?month=2026-03`, true)).text;
    expect(form).toContain('name="rollover" value="1"');
    expect(form).toContain("Roll over what's left");
    expect(form).toContain('Going over never lowers next month.');
    expect(form).not.toContain('value="1" checked');
    await post('/budgets', { categoryId: String(id('Groceries')), month: '2026-03', limit: '200', rollover: '1' });
    expect(db.prepare('SELECT rollover_from AS r FROM categories WHERE id = ?').get(id('Groceries'))).toEqual({ r: '2026-03' });
    spend('2026-03-10', 16500, 'Groceries'); // $35 left
    const april = (await get('/budgets?month=2026-04')).text;
    expect(april).toContain('Limit $200.00 + $35.00 from last month');
    expect(april).toContain('On track: $235.00 left');
    const row = repo.budgetProgress('2026-04').find((r) => r.categoryId === id('Groceries'));
    expect(row).toMatchObject({ limitCents: 20000, carryCents: 3500, availableCents: 23500, rolloverFrom: '2026-03' });
    expect((await get(`/budgets/${id('Groceries')}/edit?month=2026-04`, true)).text).toContain('value="1" checked');
    // March itself carries nothing in
    expect((await get('/budgets?month=2026-03')).text).not.toContain('from last month');
  });

  it('saving without the tick turns it off from that month on; status uses what is available', async () => {
    const { post, repo, id, spend, db } = await setup();
    await post('/budgets', { categoryId: String(id('Groceries')), month: '2026-03', limit: '100', rollover: '1' });
    spend('2026-04-02', 11000, 'Groceries'); // $110 of $100 + $100 carried
    expect(repo.budgetProgress('2026-04').find((r) => r.categoryId === id('Groceries'))).toMatchObject({ availableCents: 20000, status: 'ok' });
    await post('/budgets', { categoryId: String(id('Groceries')), month: '2026-04', limit: '100' });
    // ended from April on: the start stays, so earlier months keep what they carried
    expect(db.prepare('SELECT rollover_from AS r, rollover_until AS u FROM categories WHERE id = ?').get(id('Groceries')))
      .toEqual({ r: '2026-03', u: '2026-04' });
    expect(repo.budgetProgress('2026-04').find((r) => r.categoryId === id('Groceries'))).toMatchObject({ carryCents: 0, availableCents: 10000, status: 'over', rolloverOn: false });
    expect(repo.budgetProgress('2026-03').find((r) => r.categoryId === id('Groceries'))).toMatchObject({ rolloverOn: true });
  });

  it("unticking rollover in a later month keeps the carry of the months before it", async () => {
    const { post, get, repo, id, spend } = await setup();
    const g = id('Groceries');
    await post('/budgets', { categoryId: String(g), month: '2026-03', limit: '100', rollover: '1' });
    spend('2026-03-05', 6000, 'Groceries'); // $40 left → April
    spend('2026-04-05', 4000, 'Groceries'); // $100 left of $140 → May
    expect(repo.budgetProgress('2026-05').find((r) => r.categoryId === g)).toMatchObject({ carryCents: 10000, availableCents: 20000 });
    // the person goes to June and unticks the box there
    await post('/budgets', { categoryId: String(g), month: '2026-06', limit: '100' });
    expect(repo.budgetProgress('2026-04').find((r) => r.categoryId === g)).toMatchObject({ carryCents: 4000, availableCents: 14000 });
    expect(repo.budgetProgress('2026-05').find((r) => r.categoryId === g)).toMatchObject({ carryCents: 10000, availableCents: 20000 });
    expect(repo.budgetProgress('2026-06').find((r) => r.categoryId === g)).toMatchObject({ carryCents: 0, availableCents: 10000 });
    expect((await get(`/budgets/${g}/edit?month=2026-05`, true)).text).toContain('value="1" checked');
    expect((await get(`/budgets/${g}/edit?month=2026-06`, true)).text).not.toContain('value="1" checked');
    // saving May again with the box still ticked changes nothing
    await post('/budgets', { categoryId: String(g), month: '2026-05', limit: '100', rollover: '1' });
    expect(repo.budgetProgress('2026-06').find((r) => r.categoryId === g)).toMatchObject({ carryCents: 0 });
    // ticking it again in June picks the same stretch back up
    await post('/budgets', { categoryId: String(g), month: '2026-06', limit: '100', rollover: '1' });
    expect(repo.budgetProgress('2026-06').find((r) => r.categoryId === g)).toMatchObject({ carryCents: 20000 - 0 });
  });

  it('saving a limit in a month before rollover starts leaves the later rollover alone', async () => {
    const { post, get, repo, id, spend, db } = await setup();
    const g = id('Groceries');
    await post('/budgets', { categoryId: String(g), month: '2026-03', limit: '100', rollover: '1' });
    spend('2026-03-05', 6000, 'Groceries'); // $40 left, carried into April
    // the box shows unticked in February (rollover isn't on there yet) ...
    expect((await get(`/budgets/${g}/edit?month=2026-02`, true)).text).not.toContain('value="1" checked');
    // ... so saving February without the tick must not erase March's rollover
    expect((await post('/budgets', { categoryId: String(g), month: '2026-02', limit: '80' })).status).toBe(303);
    expect(db.prepare('SELECT rollover_from AS r FROM categories WHERE id = ?').get(g)).toEqual({ r: '2026-03' });
    expect(repo.budgetProgress('2026-04').find((r) => r.categoryId === g)).toMatchObject({ carryCents: 4000, availableCents: 14000 });
    // ticking it in an earlier month starts it from there
    await post('/budgets', { categoryId: String(g), month: '2026-02', limit: '80', rollover: '1' });
    expect(db.prepare('SELECT rollover_from AS r FROM categories WHERE id = ?').get(g)).toEqual({ r: '2026-02' });
    // ticked again in a later month: the earlier start is kept
    await post('/budgets', { categoryId: String(g), month: '2026-04', limit: '100', rollover: '1' });
    expect(db.prepare('SELECT rollover_from AS r FROM categories WHERE id = ?').get(g)).toEqual({ r: '2026-02' });
  });

  it('rollover value must be 1 or missing', async () => {
    const { post, id } = await setup();
    expect((await post('/budgets', { categoryId: String(id('Groceries')), month: '2026-03', limit: '100', rollover: 'yes' })).status).toBe(400);
  });
});
