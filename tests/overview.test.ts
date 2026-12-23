import { describe, expect, it } from 'vitest';
import { createRepo } from '../src/db/repo.js';
import { signIn } from './helpers.js';

async function setup() {
  const s = await signIn();
  const repo = createRepo(s.db, s.userId);
  const id = (name: string) => repo.listCategories().find((c) => c.name === name)!.id;
  const add = (date: string, amountCents: number, name: string) =>
    repo.createEntry({ date, amountCents, categoryId: id(name), note: '' });
  return { ...s, repo, add };
}

describe('GET /', () => {
  it('shows income, spent and left over for the month', async () => {
    const { get, add } = await setup();
    add('2026-03-01', 320000, 'Salary');
    add('2026-03-05', 128450, 'Rent');
    add('2026-04-01', 99900, 'Rent'); // other month
    const html = (await get('/?month=2026-03')).text;
    expect(html).toContain('March 2026');
    expect(html).toContain('$3,200.00');
    expect(html).toContain('$1,284.50');
    expect(html).toContain('+$1,915.50');
    expect(html).toContain('href="/?month=2026-02"');
    expect(html).toContain('href="/?month=2026-04"');
  });

  it('shows a negative left-over in red without a plus', async () => {
    const { get, add } = await setup();
    add('2026-03-05', 5000, 'Rent');
    const html = (await get('/?month=2026-03')).text;
    expect(html).toMatch(/class="neg">-\$50\.00/);
  });

  it('lists categories with percentages and a bar each, biggest first, with no scripts', async () => {
    const { get, add, repo } = await setup();
    add('2026-03-02', 25000, 'Groceries');
    add('2026-03-03', 75000, 'Rent');
    const html = (await get('/?month=2026-03')).text;
    const rent = repo.listCategories().find((c) => c.name === 'Rent')!.id;
    expect(html.indexOf('<span>Rent</span>')).toBeLessThan(html.indexOf('<span>Groceries</span>'));
    expect(html).toContain('<em>75%</em>');
    expect(html).toContain('<em>25%</em>');
    expect(html).toContain(`<li class="cat-${rent}">`);
    expect(html).toMatch(/<progress class="share" max="100" value="75"/);
    expect(html).not.toContain('data-chart');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
    expect(html).not.toContain('chart');
  });

  it('last 12 months: newest first, linked, with a bar scaled to the biggest month', async () => {
    const { get, add } = await setup();
    add('2026-03-02', 120000, 'Rent');
    add('2025-09-10', 5000, 'Transport');
    const html = (await get('/?month=2026-03')).text;
    const rows = [...html.matchAll(/<a class="mrow( on)?" href="\/\?month=(\d{4}-\d{2})"(?: aria-current="page")?>\s*<span class="mlabel">([^<]+)<\/span>\s*<progress class="share" max="(\d+)" value="(\d+)"/g)]
      .map((m) => ({ on: Boolean(m[1]), month: m[2], label: m[3], max: m[4], value: m[5] }));
    expect(rows).toHaveLength(12);
    expect(rows[0]).toEqual({ on: true, month: '2026-03', label: 'Mar', max: '120000', value: '120000' });
    expect(rows[6]).toEqual({ on: false, month: '2025-09', label: 'Sep 2025', max: '120000', value: '5000' });
    expect(rows[11]!.month).toBe('2025-04');
    expect(html).toContain('aria-current="page"');
  });

  it('empty month: friendly message, months still listed (bars with max above zero)', async () => {
    const { get } = await setup();
    const html = (await get('/?month=2026-01')).text;
    expect(html).toContain('No spending yet in January 2026.');
    expect(html.match(/class="mrow/g)).toHaveLength(12);
    expect(html).toMatch(/<progress class="share" max="1" value="0"/);
  });

  it('a sliver of spending still gets a visible bar', async () => {
    const { get, add } = await setup();
    add('2026-03-02', 1_000_000, 'Rent');
    add('2026-03-03', 100, 'Groceries');
    const html = (await get('/?month=2026-03')).text;
    expect(html).toContain('<em>&lt;1%</em>');
    expect(html).toMatch(/<progress class="share" max="100" value="1"/);
  });

  it('bad month falls back to the current one; Add opens the quick-add form and comes back here', async () => {
    const { get } = await setup();
    const html = (await get('/?month=nope')).text;
    expect(html).toMatch(/<h1>\w+ \d{4}<\/h1>/);
    expect(html).toContain('href="/add?back=%2F%3Fmonth%3Dnope"');
  });

  it('Chart.js is gone', async () => {
    const { app } = await setup();
    const { default: request } = await import('supertest');
    expect((await request(app).get('/vendor/chart.umd.min.js')).status).not.toBe(200);
    expect((await request(app).get('/charts.js')).status).not.toBe(200);
  });
});
