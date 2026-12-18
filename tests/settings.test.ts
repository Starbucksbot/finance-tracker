import request from 'supertest';
import { describe, expect, it } from 'vitest';
import type express from 'express';
import { createAuthRepo } from '../src/db/repo.js';
import { currencySymbol, formatCents, parseAmount } from '../src/money.js';
import { isTimeZone, timeZoneLabel } from '../src/months.js';
import { addUser, attempt, cookieOf, csrfFrom, makeApp, PASSWORD, USERNAME } from './helpers.js';

async function signIn(app: express.Express, username = USERNAME) {
  const { res } = await attempt(app, PASSWORD, undefined, username);
  expect(res.status).toBe(302);
  const cookie = (cookieOf(res) ?? '').split(';')[0] as string;
  const token = csrfFrom((await request(app).get('/more').set('Cookie', cookie)).text);
  const get = (url: string) => request(app).get(url).set('Cookie', cookie);
  const post = (url: string, body: Record<string, string>, csrf = token) =>
    request(app).post(url).set('Cookie', cookie).type('form').send({ _csrf: csrf, ...body });
  return { get, post };
}

const selected = (html: string, name: string): string[] => {
  const select = new RegExp(`<select[^>]*name="${name}"[\\s\\S]*?</select>`).exec(html)?.[0] ?? '';
  return [...select.matchAll(/<option value="([^"]+)" selected>/g)].map((m) => m[1] as string);
};

describe('settings: currency and time zone per person', () => {
  it('More links to it; it starts on the server defaults', async () => {
    const h = makeApp();
    const me = await signIn(h.app);
    expect((await me.get('/more')).text).toContain('href="/settings"');
    const page = await me.get('/settings');
    expect(page.status).toBe(200);
    expect(page.headers['cache-control']).toBe('no-store');
    expect(selected(page.text, 'currency')).toEqual(['USD']);
    expect(selected(page.text, 'timeZone')).toEqual(['America/New_York']);
    expect(page.text).toContain('CAD · Canadian dollar');
    expect(page.text).toContain('EUR · Euro');
  });

  it('saves currency and zone for that person only', async () => {
    const h = makeApp();
    addUser(h.db, 'sam');
    const me = await signIn(h.app);
    const sam = await signIn(h.app, 'sam');

    const save = await me.post('/settings', { currency: 'EUR', timeZone: 'Europe/Paris' });
    expect(save.status).toBe(303);
    expect(save.headers['location']).toBe('/settings?saved=1');
    const page = await me.get('/settings?saved=1');
    expect(page.text).toContain('Saved.');
    expect(selected(page.text, 'currency')).toEqual(['EUR']);
    expect(selected(page.text, 'timeZone')).toEqual(['Europe/Paris']);
    expect(createAuthRepo(h.db).getUser(h.userId)).toMatchObject({ currency: 'EUR', timeZone: 'Europe/Paris' });
    expect(h.logs.some((l) => l.includes('settings changed user=me currency=EUR tz=Europe/Paris'))).toBe(true);

    // Money shows in each person's own currency.
    expect((await me.get('/budgets')).text).toContain('€');
    const samBudgets = (await sam.get('/budgets')).text;
    expect(samBudgets).not.toContain('€');
    expect(samBudgets).toContain('$');
    expect(selected((await sam.get('/settings')).text, 'currency')).toEqual(['USD']);
  });

  it("the time zone decides what 'today' and 'this month' are", async () => {
    // 03:00 UTC on March 1st: still February 28th in New York, already March in Paris.
    const h = makeApp({}, undefined, () => Date.parse('2026-03-01T03:00:00Z'));
    const me = await signIn(h.app);
    expect((await me.get('/')).text).toContain('February 2026');
    await me.post('/settings', { currency: 'USD', timeZone: 'Europe/Paris' });
    const home = (await me.get('/')).text;
    expect(home).toContain('March 2026');
    expect(home).not.toContain('February 2026</');
  });

  it('refuses anything outside the lists and changes nothing', async () => {
    const h = makeApp();
    const me = await signIn(h.app);
    for (const body of [
      { currency: 'GBP', timeZone: 'Europe/London' },
      { currency: 'usd', timeZone: 'Europe/London' },
      { currency: 'EUR', timeZone: 'Mars/Base' },
      { currency: 'EUR', timeZone: '' },
      { currency: 'EUR' },
      {},
    ]) {
      const res = await me.post('/settings', body as Record<string, string>);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.text).toContain('Pick a currency and a time zone from the lists.');
    }
    expect(createAuthRepo(h.db).getUser(h.userId)).toMatchObject({ currency: null, timeZone: null });
  });

  it('needs the CSRF token and a sign-in', async () => {
    const h = makeApp();
    const me = await signIn(h.app);
    expect((await me.post('/settings', { currency: 'EUR', timeZone: 'Europe/Paris' }, 'f'.repeat(64))).status).toBe(403);
    expect((await request(h.app).get('/settings')).status).toBe(302);
    expect(createAuthRepo(h.db).getUser(h.userId)?.currency).toBeNull();
  });
});

describe('money and zones for settings', () => {
  it('formats each currency with its own short symbol', () => {
    expect(formatCents(123450, 'USD')).toBe('$1,234.50');
    expect(formatCents(123450, 'CAD')).toBe('$1,234.50');
    expect(formatCents(123450, 'EUR')).toBe('€1,234.50');
    expect(formatCents(-500, 'EUR')).toBe('-€5.00');
    expect(currencySymbol('USD')).toBe('$');
    expect(currencySymbol('CAD')).toBe('$');
    expect(currencySymbol('EUR')).toBe('€');
  });

  it('accepts a typed euro sign', () => {
    expect(parseAmount('€12,50')).toBe(1250);
    expect(parseAmount('€ 3')).toBe(300);
  });

  it('knows real time zones and names them plainly', () => {
    expect(isTimeZone('America/Toronto')).toBe(true);
    expect(isTimeZone('US/Eastern')).toBe(true);
    expect(isTimeZone('Mars/Base')).toBe(false);
    expect(isTimeZone('')).toBe(false);
    expect(timeZoneLabel('America/New_York')).toBe('New York · Eastern Time');
    expect(timeZoneLabel('America/St_Johns')).toContain("St Johns");
  });
});
