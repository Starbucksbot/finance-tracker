import { describe, expect, it } from 'vitest';
import { createRepo } from '../src/db/repo.js';
import { buildChartData } from '../src/routes/overview.js';
import { signIn } from './helpers.js';

const decode = (s: string): string =>
  s.replace(/&#34;/g, '"').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

function charts(html: string): Array<{ type: string; data: any }> {
  return [...html.matchAll(/data-chart="([^"]*)"/g)].map((m) => JSON.parse(decode(m[1] as string)));
}

async function setup() {
  const s = await signIn();
  const repo = createRepo(s.db, s.userId);
  const id = (name: string) => repo.listCategories().find((c) => c.name === name)!.id;
  const add = (date: string, amountCents: number, name: string) =>
    repo.createEntry({ date, amountCents, categoryId: id(name), note: '' });
  return { ...s, repo, add };
}

describe('chart data', () => {
  it('donut by category and a 12-month series with zero months', async () => {
    const { repo, add } = await setup();
    add('2026-03-02', 30000, 'Groceries');
    add('2026-03-03', 90000, 'Rent');
    add('2025-09-10', 5000, 'Transport');
    const d = buildChartData(repo, '2026-03');
    expect(d.donut.labels).toEqual(['Rent', 'Groceries']);
    expect(d.donut.values).toEqual([90000, 30000]);
    expect(d.donut.colors).toEqual(['#7F77DD', '#5DCAA5']);
    expect(d.bars.values).toHaveLength(12);
    expect(d.bars.labels[0]).toBe('Apr');
    expect(d.bars.labels[11]).toBe('Mar');
    expect(d.bars.months[11]).toBe('2026-03');
    expect(d.bars.values[5]).toBe(5000); // Sep
    expect(d.bars.values[11]).toBe(120000);
    expect(d.bars.current).toBe(11);
  });
});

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

  it('embeds chart JSON in data-chart attributes and lists categories with percentages', async () => {
    const { get, add } = await setup();
    add('2026-03-02', 25000, 'Groceries');
    add('2026-03-03', 75000, 'Rent');
    const html = (await get('/?month=2026-03')).text;
    const [donut, bars] = charts(html);
    expect(donut?.type).toBe('donut');
    expect(donut?.data.values).toEqual([75000, 25000]);
    expect(bars?.type).toBe('bars');
    expect(bars?.data.values).toHaveLength(12);
    expect(html).toContain('<em>75%</em>');
    expect(html).toContain('<em>25%</em>');
    expect(html).toMatch(/<script src="\/vendor\/chart\.umd\.min\.js"/);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
  });

  it('empty month: friendly message, no donut, bars still present', async () => {
    const { get } = await setup();
    const html = (await get('/?month=2026-01')).text;
    expect(html).toContain('No spending yet in January 2026.');
    expect(charts(html).map((c) => c.type)).toEqual(['bars']);
  });

  it('bad month falls back to the current one; Add links to the form', async () => {
    const { get } = await setup();
    const html = (await get('/?month=nope')).text;
    expect(html).toMatch(/<h1>\w+ \d{4}<\/h1>/);
    expect(html).toContain('href="/entries/new?month=');
  });

  it('serves Chart.js and charts.js locally', async () => {
    const { app } = await setup();
    const { default: request } = await import('supertest');
    const a = await request(app).get('/vendor/chart.umd.min.js');
    expect(a.status).toBe(200);
    expect(a.headers['content-type']).toMatch(/javascript/);
    expect((await request(app).get('/charts.js')).status).toBe(200);
  });
});
